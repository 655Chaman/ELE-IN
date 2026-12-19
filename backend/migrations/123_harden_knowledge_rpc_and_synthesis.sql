-- ==============================================================================
-- MIGRATION: 123_harden_knowledge_rpc_and_synthesis
-- ==============================================================================
-- THREE-LAYER LOGIC ARCHITECTURE (PARANOIA FRAMEWORK):
-- Layer 0: Hardened match_knowledge RPC function, chunk_count trigger on knowledge_chunks,
--          RLS on icp_signal_weights, chunk_index column on knowledge_chunks.
-- Layer 1: Environmental Failure Defense - drop legacy overloads (vector 1536) to prevent PostgREST PGRST203,
--          prevent trigger failure on non-existent knowledge_vectors table, bound match_count.
-- Layer 2: Human / Cross-Tenant Abuse Defense - mandatory p_workspace_id (no DEFAULT NULL),
--          strict workspace membership validation (public.my_workspace_ids()), search_path hijacking defense,
--          revocation of public execution privileges.
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 1. Ensure required columns exist on knowledge tables
-- ------------------------------------------------------------------------------
ALTER TABLE public.knowledge_chunks 
ADD COLUMN IF NOT EXISTS chunk_index INTEGER DEFAULT 0;

ALTER TABLE public.knowledge_assets 
ADD COLUMN IF NOT EXISTS chunk_count INTEGER DEFAULT 0;

-- ------------------------------------------------------------------------------
-- 2. Drop legacy overloads of match_knowledge to prevent PostgREST PGRST203 ambiguity
-- ------------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.match_knowledge(vector, float, int, uuid);
DROP FUNCTION IF EXISTS public.match_knowledge(vector, double precision, integer, uuid);
DROP FUNCTION IF EXISTS public.match_knowledge(vector(1536), float, int, uuid);
DROP FUNCTION IF EXISTS public.match_knowledge(vector(1536), double precision, integer, uuid);
DROP FUNCTION IF EXISTS public.match_knowledge(vector(2048), float, int, uuid);
DROP FUNCTION IF EXISTS public.match_knowledge(vector(2048), double precision, integer, uuid);

-- ------------------------------------------------------------------------------
-- 3. Install Canonical, Hardened match_knowledge RPC
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.match_knowledge(
    query_embedding vector(2048),
    match_threshold float,
    match_count int,
    p_workspace_id uuid -- Mandatory parameter: NO DEFAULT NULL to prevent cross-tenant exfiltration
)
RETURNS TABLE (
    id uuid,
    asset_id uuid,
    content text,
    similarity float
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_bounded_count INT;
BEGIN
    -- Layer 2 Paranoia: Mandatory workspace_id validation
    IF p_workspace_id IS NULL THEN
        RAISE EXCEPTION 'p_workspace_id is required';
    END IF;

    -- Layer 2 Paranoia: Enforce strict tenant boundary
    IF auth.role() <> 'service_role' AND p_workspace_id NOT IN (SELECT public.my_workspace_ids()) THEN
        RAISE EXCEPTION 'Unauthorized workspace access: user does not belong to workspace %', p_workspace_id;
    END IF;

    -- Layer 1 Paranoia: Bound match_count to prevent buffer overflow / OOM DoS
    v_bounded_count := LEAST(GREATEST(COALESCE(match_count, 10), 1), 100);

    RETURN QUERY
    SELECT
        kc.id,
        kc.asset_id,
        kc.content,
        1 - ((kc.embedding::halfvec(2048)) <=> (query_embedding::halfvec(2048))) AS similarity
    FROM public.knowledge_chunks kc
    WHERE kc.workspace_id = p_workspace_id
      AND kc.embedding IS NOT NULL
      AND 1 - ((kc.embedding::halfvec(2048)) <=> (query_embedding::halfvec(2048))) > match_threshold
    ORDER BY (kc.embedding::halfvec(2048)) <=> (query_embedding::halfvec(2048))
    LIMIT v_bounded_count;
END;
$$;

-- Secure function permissions
REVOKE ALL ON FUNCTION public.match_knowledge(vector(2048), float, int, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.match_knowledge(vector(2048), float, int, uuid) TO authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 4. Retarget chunk_count trigger from ghost table to public.knowledge_chunks
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.update_asset_chunk_count()
RETURNS TRIGGER AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        UPDATE public.knowledge_assets
        SET chunk_count = COALESCE(chunk_count, 0) + 1
        WHERE id = NEW.asset_id;
        RETURN NEW;
    ELSIF TG_OP = 'DELETE' THEN
        UPDATE public.knowledge_assets
        SET chunk_count = GREATEST(0, COALESCE(chunk_count, 1) - 1)
        WHERE id = OLD.asset_id;
        RETURN OLD;
    END IF;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp;

-- Safely drop old trigger if it was placed on public.knowledge_vectors
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'knowledge_vectors') THEN
        DROP TRIGGER IF EXISTS trg_update_asset_chunk_count ON public.knowledge_vectors;
    END IF;
END $$;

-- Drop and recreate trigger on the canonical active table public.knowledge_chunks
DROP TRIGGER IF EXISTS trg_update_asset_chunk_count ON public.knowledge_chunks;
CREATE TRIGGER trg_update_asset_chunk_count
AFTER INSERT OR DELETE ON public.knowledge_chunks
FOR EACH ROW EXECUTE FUNCTION public.update_asset_chunk_count();

-- Backfill / reconcile chunk_count for all existing assets
UPDATE public.knowledge_assets ka
SET chunk_count = (
    SELECT COUNT(*) FROM public.knowledge_chunks kc WHERE kc.asset_id = ka.id
);

-- ------------------------------------------------------------------------------
-- 5. Enable and Harden Row Level Security on icp_signal_weights
-- ------------------------------------------------------------------------------
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'icp_signal_weights') THEN
        ALTER TABLE public.icp_signal_weights ENABLE ROW LEVEL SECURITY;

        DROP POLICY IF EXISTS icp_signal_weights_service_bypass ON public.icp_signal_weights;
        CREATE POLICY icp_signal_weights_service_bypass ON public.icp_signal_weights
            USING (auth.role() = 'service_role');

        DROP POLICY IF EXISTS icp_signal_weights_workspace_isolation ON public.icp_signal_weights;
        CREATE POLICY icp_signal_weights_workspace_isolation ON public.icp_signal_weights
            FOR ALL
            USING (workspace_id IN (SELECT public.my_workspace_ids()))
            WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));
    END IF;
END $$;

-- ------------------------------------------------------------------------------
-- 6. Ensure knowledge_synthesis_drafts has complete RLS coverage
-- ------------------------------------------------------------------------------
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = 'public' AND tablename = 'knowledge_synthesis_drafts') THEN
        ALTER TABLE public.knowledge_synthesis_drafts ENABLE ROW LEVEL SECURITY;

        DROP POLICY IF EXISTS "knowledge_synthesis_drafts_service_bypass" ON public.knowledge_synthesis_drafts;
        CREATE POLICY "knowledge_synthesis_drafts_service_bypass" ON public.knowledge_synthesis_drafts
            USING (auth.role() = 'service_role');

        DROP POLICY IF EXISTS "Users can view synthesis drafts in their workspaces" ON public.knowledge_synthesis_drafts;
        DROP POLICY IF EXISTS "knowledge_synthesis_drafts_workspace_isolation" ON public.knowledge_synthesis_drafts;
        CREATE POLICY "knowledge_synthesis_drafts_workspace_isolation" ON public.knowledge_synthesis_drafts
            FOR ALL
            USING (workspace_id IN (SELECT public.my_workspace_ids()))
            WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));
    END IF;
END $$;

COMMIT;
