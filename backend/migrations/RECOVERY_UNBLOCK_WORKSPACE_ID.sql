-- ==============================================================================
-- ELE-IN: ZERO-DOWNTIME EMERGENCY RECOVERY SCRIPT FOR SUPABASE SQL EDITOR
-- ==============================================================================
-- Error Resolved: ERROR: 42703: column "workspace_id" does not exist
--
-- Instructions:
-- 1. Open your Supabase Dashboard -> SQL Editor (https://supabase.com/dashboard/project/_/sql)
-- 2. Paste this entire script into the SQL Editor.
-- 3. Click 'Run' (or press Cmd+Enter / Ctrl+Enter).
-- 4. Re-run backend/migrations/CAPTAIN_SINGLE_CLICK_SUPABASE_DEPLOYMENT.sql.
-- ==============================================================================

BEGIN;

-- 0. Ensure helper function public.my_workspace_ids exists
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'my_workspace_ids') THEN
        CREATE FUNCTION public.my_workspace_ids()
        RETURNS SETOF UUID LANGUAGE sql STABLE SECURITY DEFINER AS $body$
            SELECT workspace_id FROM public.workspace_members WHERE user_id = auth.uid();
        $body$;
    END IF;
END $$;

-- ------------------------------------------------------------------------------
-- 1. Table: account_daily_action_counts
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.account_daily_action_counts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
    action_type TEXT NOT NULL,
    usage_date DATE NOT NULL DEFAULT CURRENT_DATE,
    count INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT uq_account_daily_action_counts UNIQUE (account_id, action_type, usage_date)
);

-- Ensure workspace_id column exists
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_schema = 'public' AND table_name = 'account_daily_action_counts' AND column_name = 'workspace_id'
    ) THEN
        ALTER TABLE public.account_daily_action_counts 
            ADD COLUMN workspace_id UUID REFERENCES public.workspaces(id) ON DELETE CASCADE;
    END IF;
END $$;

-- Backfill workspace_id from accounts
UPDATE public.account_daily_action_counts c
SET workspace_id = a.workspace_id
FROM public.accounts a
WHERE c.account_id = a.id AND c.workspace_id IS NULL;

-- Prune orphaned rows without workspace_id
DELETE FROM public.account_daily_action_counts WHERE workspace_id IS NULL;

-- Enforce NOT NULL constraint safely
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_schema = 'public' AND table_name = 'account_daily_action_counts' 
          AND column_name = 'workspace_id' AND is_nullable = 'YES'
    ) THEN
        ALTER TABLE public.account_daily_action_counts ALTER COLUMN workspace_id SET NOT NULL;
    END IF;
END $$;

-- High-performance composite indexes
CREATE INDEX IF NOT EXISTS idx_adac_ws_account_date 
    ON public.account_daily_action_counts (workspace_id, account_id, usage_date);

CREATE INDEX IF NOT EXISTS idx_adac_ws_date 
    ON public.account_daily_action_counts (workspace_id, usage_date);

-- Direct tenant isolation RLS
ALTER TABLE public.account_daily_action_counts ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS account_daily_action_counts_service_role ON public.account_daily_action_counts;
DROP POLICY IF EXISTS account_daily_action_counts_tenant_isolation ON public.account_daily_action_counts;
DROP POLICY IF EXISTS account_daily_action_counts_ws ON public.account_daily_action_counts;
DROP POLICY IF EXISTS account_daily_action_counts_ws_select ON public.account_daily_action_counts;
DROP POLICY IF EXISTS account_daily_action_counts_ws_all ON public.account_daily_action_counts;

CREATE POLICY account_daily_action_counts_service_role ON public.account_daily_action_counts
    FOR ALL TO service_role USING (true) WITH CHECK (true);

CREATE POLICY account_daily_action_counts_tenant_isolation ON public.account_daily_action_counts
    FOR ALL TO authenticated
    USING (workspace_id IN (SELECT public.my_workspace_ids()))
    WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));

-- Auto-population and cross-tenant guard trigger
CREATE OR REPLACE FUNCTION public.trg_set_account_daily_action_counts_workspace()
RETURNS TRIGGER AS $$
DECLARE
    v_actual_ws UUID;
BEGIN
    SELECT workspace_id INTO v_actual_ws FROM public.accounts WHERE id = NEW.account_id;
    IF v_actual_ws IS NULL THEN
        RAISE EXCEPTION 'Cannot insert into account_daily_action_counts: parent account % does not exist or has no workspace_id', NEW.account_id;
    END IF;
    IF NEW.workspace_id IS NOT NULL AND NEW.workspace_id <> v_actual_ws THEN
        RAISE EXCEPTION 'Cross-tenant isolation violation: workspace_id % does not match parent account workspace %', NEW.workspace_id, v_actual_ws;
    END IF;
    NEW.workspace_id := v_actual_ws;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_set_adac_ws ON public.account_daily_action_counts;
CREATE TRIGGER trg_set_adac_ws
    BEFORE INSERT OR UPDATE ON public.account_daily_action_counts
    FOR EACH ROW EXECUTE FUNCTION public.trg_set_account_daily_action_counts_workspace();


-- ------------------------------------------------------------------------------
-- 2. Table: enrichment_results
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.enrichment_results (
    id           UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID          NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    lead_id      UUID          NOT NULL REFERENCES public.leads(id) ON DELETE CASCADE,
    provider     TEXT          NOT NULL,
    field        TEXT          NOT NULL,
    value        TEXT,
    cost         NUMERIC(10,6),
    fetched_at   TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_enrichment_lead_provider_field UNIQUE (lead_id, provider, field)
);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_schema = 'public' AND table_name = 'enrichment_results' AND column_name = 'workspace_id'
    ) THEN
        ALTER TABLE public.enrichment_results 
            ADD COLUMN workspace_id UUID REFERENCES public.workspaces(id) ON DELETE CASCADE;
    END IF;
END $$;

UPDATE public.enrichment_results e
SET workspace_id = l.workspace_id
FROM public.leads l
WHERE e.lead_id = l.id AND e.workspace_id IS NULL;

DELETE FROM public.enrichment_results WHERE workspace_id IS NULL;

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_schema = 'public' AND table_name = 'enrichment_results' 
          AND column_name = 'workspace_id' AND is_nullable = 'YES'
    ) THEN
        ALTER TABLE public.enrichment_results ALTER COLUMN workspace_id SET NOT NULL;
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_enrichment_ws_lead 
    ON public.enrichment_results (workspace_id, lead_id);

CREATE INDEX IF NOT EXISTS idx_enrichment_ws_provider_field 
    ON public.enrichment_results (workspace_id, provider, field);

ALTER TABLE public.enrichment_results ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS enrichment_results_ws_select ON public.enrichment_results;
DROP POLICY IF EXISTS enrichment_results_ws_all ON public.enrichment_results;
DROP POLICY IF EXISTS enrichment_results_tenant_isolation ON public.enrichment_results;
DROP POLICY IF EXISTS enrichment_results_service_role ON public.enrichment_results;

CREATE POLICY enrichment_results_service_role ON public.enrichment_results
    FOR ALL TO service_role USING (true) WITH CHECK (true);

CREATE POLICY enrichment_results_tenant_isolation ON public.enrichment_results
    FOR ALL TO authenticated
    USING (workspace_id IN (SELECT public.my_workspace_ids()))
    WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));

CREATE OR REPLACE FUNCTION public.trg_set_enrichment_results_workspace()
RETURNS TRIGGER AS $$
DECLARE
    v_actual_ws UUID;
BEGIN
    SELECT workspace_id INTO v_actual_ws FROM public.leads WHERE id = NEW.lead_id;
    IF v_actual_ws IS NULL THEN
        RAISE EXCEPTION 'Cannot insert into enrichment_results: parent lead % does not exist or has no workspace_id', NEW.lead_id;
    END IF;
    IF NEW.workspace_id IS NOT NULL AND NEW.workspace_id <> v_actual_ws THEN
        RAISE EXCEPTION 'Cross-tenant isolation violation: workspace_id % does not match parent lead workspace %', NEW.workspace_id, v_actual_ws;
    END IF;
    NEW.workspace_id := v_actual_ws;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_set_enrichment_ws ON public.enrichment_results;
CREATE TRIGGER trg_set_enrichment_ws
    BEFORE INSERT OR UPDATE ON public.enrichment_results
    FOR EACH ROW EXECUTE FUNCTION public.trg_set_enrichment_results_workspace();


-- ------------------------------------------------------------------------------
-- 3. Table: profile_activity_snapshots
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.profile_activity_snapshots (
    id                  UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id        UUID        NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    lead_id             UUID        NOT NULL REFERENCES public.leads(id) ON DELETE CASCADE,
    follower_count      INTEGER,
    mutual_connections  INTEGER,
    has_recent_posts    BOOLEAN,
    last_post_date      TIMESTAMPTZ,
    is_recently_active  BOOLEAN,
    is_open_profile     BOOLEAN,
    is_premium          BOOLEAN,
    raw_json            JSONB,
    captured_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_schema = 'public' AND table_name = 'profile_activity_snapshots' AND column_name = 'workspace_id'
    ) THEN
        ALTER TABLE public.profile_activity_snapshots 
            ADD COLUMN workspace_id UUID REFERENCES public.workspaces(id) ON DELETE CASCADE;
    END IF;
END $$;

UPDATE public.profile_activity_snapshots p
SET workspace_id = l.workspace_id
FROM public.leads l
WHERE p.lead_id = l.id AND p.workspace_id IS NULL;

DELETE FROM public.profile_activity_snapshots WHERE workspace_id IS NULL;

DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_schema = 'public' AND table_name = 'profile_activity_snapshots' 
          AND column_name = 'workspace_id' AND is_nullable = 'YES'
    ) THEN
        ALTER TABLE public.profile_activity_snapshots ALTER COLUMN workspace_id SET NOT NULL;
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_profile_activity_ws_lead 
    ON public.profile_activity_snapshots (workspace_id, lead_id);

CREATE INDEX IF NOT EXISTS idx_profile_activity_ws_captured 
    ON public.profile_activity_snapshots (workspace_id, captured_at DESC);

ALTER TABLE public.profile_activity_snapshots ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS profile_activity_snapshots_ws_select ON public.profile_activity_snapshots;
DROP POLICY IF EXISTS profile_activity_snapshots_tenant_isolation ON public.profile_activity_snapshots;
DROP POLICY IF EXISTS profile_activity_snapshots_service_role ON public.profile_activity_snapshots;

CREATE POLICY profile_activity_snapshots_service_role ON public.profile_activity_snapshots
    FOR ALL TO service_role USING (true) WITH CHECK (true);

CREATE POLICY profile_activity_snapshots_tenant_isolation ON public.profile_activity_snapshots
    FOR ALL TO authenticated
    USING (workspace_id IN (SELECT public.my_workspace_ids()))
    WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));

CREATE OR REPLACE FUNCTION public.trg_set_profile_activity_snapshots_workspace()
RETURNS TRIGGER AS $$
DECLARE
    v_actual_ws UUID;
BEGIN
    SELECT workspace_id INTO v_actual_ws FROM public.leads WHERE id = NEW.lead_id;
    IF v_actual_ws IS NULL THEN
        RAISE EXCEPTION 'Cannot insert into profile_activity_snapshots: parent lead % does not exist or has no workspace_id', NEW.lead_id;
    END IF;
    IF NEW.workspace_id IS NOT NULL AND NEW.workspace_id <> v_actual_ws THEN
        RAISE EXCEPTION 'Cross-tenant isolation violation: workspace_id % does not match parent lead workspace %', NEW.workspace_id, v_actual_ws;
    END IF;
    NEW.workspace_id := v_actual_ws;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_set_profile_activity_ws ON public.profile_activity_snapshots;
CREATE TRIGGER trg_set_profile_activity_ws
    BEFORE INSERT OR UPDATE ON public.profile_activity_snapshots
    FOR EACH ROW EXECUTE FUNCTION public.trg_set_profile_activity_snapshots_workspace();

-- ------------------------------------------------------------------------------
-- 4. Table: messages (preventive self-healing for legacy schemas)
-- ------------------------------------------------------------------------------
ALTER TABLE IF EXISTS public.messages
    ADD COLUMN IF NOT EXISTS workspace_id UUID REFERENCES public.workspaces(id) ON DELETE CASCADE;

UPDATE public.messages m
SET workspace_id = a.workspace_id
FROM public.accounts a
WHERE m.account_id = a.id AND m.workspace_id IS NULL;

UPDATE public.messages m
SET workspace_id = l.workspace_id
FROM public.leads l
WHERE m.lead_id = l.id AND m.workspace_id IS NULL;

CREATE INDEX IF NOT EXISTS idx_messages_ws_created 
    ON public.messages (workspace_id, created_at DESC);

COMMIT;

-- Verification output
SELECT 
    table_name, 
    column_name, 
    data_type, 
    is_nullable 
FROM information_schema.columns 
WHERE table_schema = 'public' 
  AND table_name IN ('account_daily_action_counts', 'enrichment_results', 'profile_activity_snapshots', 'messages')
  AND column_name = 'workspace_id'
ORDER BY table_name;
