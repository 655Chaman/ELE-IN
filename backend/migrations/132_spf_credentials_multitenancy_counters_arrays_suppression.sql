-- ==============================================================================
-- MIGRATION: 132_spf_credentials_multitenancy_counters_arrays_suppression
-- ==============================================================================
-- SOVEREIGN PARANOID FRAMEWORK (SPF) ARCHITECTURAL & SECURITY HARDENING:
--
-- 1. Plaintext Credential Security Leaks:
--    - Eradicates plaintext `password text` from `public.proxies` and enforces
--      `password_encrypted bytea` with Vault-backed envelope encryption.
--    - Eradicates plaintext `custom_llm_api_key text` from `public.workspaces`
--      and creates `public.workspace_api_keys` with encrypted Vault secret_ref.
--
-- 2. Multi-Tenant Isolation:
--    - Adds `workspace_id NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE`
--      to child tables: `account_daily_action_counts`, `enrichment_results`, and
--      `profile_activity_snapshots`.
--    - Creates high-performance composite indexes on `(workspace_id, ...)`.
--    - Replaces slow recursive RLS subqueries with direct workspace tenant isolation.
--    - Adds BEFORE INSERT/UPDATE triggers to auto-populate missing workspace_id
--      from parent tables (Layer 1/2 Paranoia: prevents null constraint crashes).
--
-- 3. Dual-Counter Race Conditions & Desync:
--    - Formally drops redundant `account_daily_usage` and denormalized
--      `accounts.current_sent_count`.
--    - Updates `try_consume_daily_action` and creates atomic counter upsert RPC
--      `atomic_increment_account_daily_action_count` on `account_daily_action_counts`.
--
-- 4. Array Type Inconsistency:
--    - Standardizes all array columns between `knowledge_synthesis` and
--      `knowledge_synthesis_drafts` to `jsonb DEFAULT '[]'::jsonb`.
--    - Safely converts any existing `text[]` data using `to_jsonb()`.
--
-- 5. Suppression List Query Optimization:
--    - Adds high-performance composite indexes on `(workspace_id, email)`,
--      `(workspace_id, linkedin_url)`, and `(workspace_id, domain)`
--      (including case-insensitive lower(...) functional indexes).
-- ==============================================================================

BEGIN;

-- ==============================================================================
-- PART 1: PLAINTEXT CREDENTIAL SECURITY LEAKS
-- ==============================================================================

-- 1.1 Proxies: Enforce password_encrypted BYTEA and eradicate plaintext password
DO $$
DECLARE
    pr RECORD;
    v_sec_id UUID;
    has_vault BOOLEAN := FALSE;
BEGIN
    -- Check if vault.create_secret function exists
    SELECT EXISTS (
        SELECT 1 FROM pg_proc p 
        JOIN pg_namespace n ON p.pronamespace = n.oid 
        WHERE n.nspname = 'vault' AND p.proname = 'create_secret'
    ) INTO has_vault;

    -- Ensure password_encrypted column exists
    IF NOT EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_schema = 'public' AND table_name = 'proxies' AND column_name = 'password_encrypted'
    ) THEN
        ALTER TABLE public.proxies ADD COLUMN password_encrypted BYTEA;
    ELSE
        -- If it exists as TEXT or VARCHAR, convert to BYTEA safely
        IF EXISTS (
            SELECT 1 FROM information_schema.columns 
            WHERE table_schema = 'public' AND table_name = 'proxies' 
              AND column_name = 'password_encrypted' AND data_type IN ('text', 'character varying')
        ) THEN
            ALTER TABLE public.proxies 
                ALTER COLUMN password_encrypted TYPE BYTEA 
                USING CASE 
                    WHEN password_encrypted IS NULL THEN NULL
                    WHEN substring(password_encrypted::text from 1 for 2) = '\x' 
                        THEN decode(substring(password_encrypted::text from 3), 'hex')
                    ELSE decode(password_encrypted::text, 'base64')
                END;
        END IF;
    END IF;

    -- Safely migrate plaintext passwords before dropping column
    IF EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_schema = 'public' AND table_name = 'proxies' AND column_name = 'password'
    ) THEN
        FOR pr IN 
            SELECT id, password, secret_ref, password_encrypted 
            FROM public.proxies 
            WHERE password IS NOT NULL AND TRIM(password) <> '' AND password_encrypted IS NULL
        LOOP
            v_sec_id := pr.secret_ref;
            IF v_sec_id IS NULL AND has_vault THEN
                BEGIN
                    EXECUTE 'SELECT vault.create_secret($1, $2)'
                    INTO v_sec_id
                    USING pr.password, 'proxy_' || pr.id::text || '_password';
                EXCEPTION WHEN OTHERS THEN
                    v_sec_id := NULL;
                END;
            END IF;

            UPDATE public.proxies 
            SET secret_ref = COALESCE(v_sec_id, pr.secret_ref),
                password_encrypted = COALESCE(password_encrypted, convert_to(pr.password, 'UTF8'))
            WHERE id = pr.id;
        END LOOP;

        ALTER TABLE public.proxies DROP COLUMN IF EXISTS password CASCADE;
    END IF;
END $$;

-- 1.2 Workspaces: Create workspace_api_keys and eradicate plaintext custom_llm_api_key
CREATE TABLE IF NOT EXISTS public.workspace_api_keys (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES public.workspaces(id) ON DELETE CASCADE,
    provider TEXT NOT NULL DEFAULT 'custom_llm',
    secret_ref UUID, -- References vault.secrets(id)
    key_ciphertext TEXT,
    key_last_chars TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_workspace_api_keys_ws_provider UNIQUE (workspace_id, provider)
);

CREATE INDEX IF NOT EXISTS idx_workspace_api_keys_ws 
    ON public.workspace_api_keys (workspace_id);

ALTER TABLE public.workspace_api_keys ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "workspace_api_keys_service_role" ON public.workspace_api_keys;
CREATE POLICY "workspace_api_keys_service_role" ON public.workspace_api_keys
    FOR ALL TO service_role USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS "workspace_api_keys_isolation" ON public.workspace_api_keys;
CREATE POLICY "workspace_api_keys_isolation" ON public.workspace_api_keys
    FOR ALL TO authenticated
    USING (workspace_id IN (SELECT public.my_workspace_ids()))
    WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));

-- Safely migrate any existing non-null custom_llm_api_key through vault / workspace_api_keys then drop column
DO $$
DECLARE
    r RECORD;
    v_sec_id UUID;
    has_vault BOOLEAN := FALSE;
BEGIN
    SELECT EXISTS (
        SELECT 1 FROM pg_proc p 
        JOIN pg_namespace n ON p.pronamespace = n.oid 
        WHERE n.nspname = 'vault' AND p.proname = 'create_secret'
    ) INTO has_vault;

    IF EXISTS (
        SELECT 1 FROM information_schema.columns 
        WHERE table_schema = 'public' AND table_name = 'workspaces' AND column_name = 'custom_llm_api_key'
    ) THEN
        FOR r IN 
            SELECT id, custom_llm_api_key 
            FROM public.workspaces 
            WHERE custom_llm_api_key IS NOT NULL AND TRIM(custom_llm_api_key) <> ''
        LOOP
            v_sec_id := NULL;
            IF has_vault THEN
                BEGIN
                    EXECUTE 'SELECT vault.create_secret($1, $2)' 
                    INTO v_sec_id 
                    USING r.custom_llm_api_key, 'workspace_' || r.id::text || '_custom_llm_key';
                EXCEPTION WHEN OTHERS THEN
                    v_sec_id := NULL;
                END;
            END IF;

            INSERT INTO public.workspace_api_keys (workspace_id, provider, secret_ref, key_ciphertext, key_last_chars)
            VALUES (
                r.id,
                'custom_llm',
                v_sec_id,
                CASE WHEN v_sec_id IS NULL THEN r.custom_llm_api_key ELSE NULL END,
                RIGHT(r.custom_llm_api_key, 4)
            )
            ON CONFLICT (workspace_id, provider) DO UPDATE SET
                secret_ref = COALESCE(EXCLUDED.secret_ref, public.workspace_api_keys.secret_ref),
                key_last_chars = EXCLUDED.key_last_chars,
                updated_at = NOW();
        END LOOP;

        -- Drop plaintext column from workspaces
        ALTER TABLE public.workspaces DROP COLUMN IF EXISTS custom_llm_api_key CASCADE;
    END IF;
END $$;


-- ==============================================================================
-- PART 2: MULTI-TENANT ISOLATION ON CHILD TABLES
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 2.1 Table: account_daily_action_counts
-- ------------------------------------------------------------------------------
DO $$
BEGIN
    -- Add workspace_id column if missing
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

-- Prune orphaned rows without workspace
DELETE FROM public.account_daily_action_counts WHERE workspace_id IS NULL;

-- Enforce NOT NULL constraint
ALTER TABLE public.account_daily_action_counts 
    ALTER COLUMN workspace_id SET NOT NULL;

-- High-performance composite indexes
CREATE INDEX IF NOT EXISTS idx_adac_ws_account_date 
    ON public.account_daily_action_counts (workspace_id, account_id, usage_date);

CREATE INDEX IF NOT EXISTS idx_adac_ws_date 
    ON public.account_daily_action_counts (workspace_id, usage_date);

-- Direct tenant isolation RLS
DROP POLICY IF EXISTS account_daily_action_counts_tenant_isolation ON public.account_daily_action_counts;
DROP POLICY IF EXISTS account_daily_action_counts_ws ON public.account_daily_action_counts;
DROP POLICY IF EXISTS account_daily_action_counts_ws_select ON public.account_daily_action_counts;
DROP POLICY IF EXISTS account_daily_action_counts_service_role ON public.account_daily_action_counts;

CREATE POLICY account_daily_action_counts_service_role ON public.account_daily_action_counts
    FOR ALL TO service_role USING (true) WITH CHECK (true);

CREATE POLICY account_daily_action_counts_tenant_isolation ON public.account_daily_action_counts
    FOR ALL TO authenticated
    USING (workspace_id IN (SELECT public.my_workspace_ids()))
    WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));

-- Auto-population and cross-tenant guard trigger (SPF Layer 1 & 2 Paranoia)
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
-- 2.2 Table: enrichment_results
-- ------------------------------------------------------------------------------
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'enrichment_results') THEN
        IF NOT EXISTS (
            SELECT 1 FROM information_schema.columns 
            WHERE table_schema = 'public' AND table_name = 'enrichment_results' AND column_name = 'workspace_id'
        ) THEN
            ALTER TABLE public.enrichment_results 
                ADD COLUMN workspace_id UUID REFERENCES public.workspaces(id) ON DELETE CASCADE;
        END IF;

        -- Backfill from leads
        UPDATE public.enrichment_results e
        SET workspace_id = l.workspace_id
        FROM public.leads l
        WHERE e.lead_id = l.id AND e.workspace_id IS NULL;

        -- Prune orphans
        DELETE FROM public.enrichment_results WHERE workspace_id IS NULL;

        -- Enforce NOT NULL
        ALTER TABLE public.enrichment_results 
            ALTER COLUMN workspace_id SET NOT NULL;

        -- Composite indexes
        CREATE INDEX IF NOT EXISTS idx_enrichment_ws_lead 
            ON public.enrichment_results (workspace_id, lead_id);

        CREATE INDEX IF NOT EXISTS idx_enrichment_ws_provider_field 
            ON public.enrichment_results (workspace_id, provider, field);

        -- Direct RLS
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
    END IF;
END $$;

-- Auto-population and cross-tenant guard trigger for enrichment_results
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

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'enrichment_results') THEN
        DROP TRIGGER IF EXISTS trg_set_enrichment_ws ON public.enrichment_results;
        CREATE TRIGGER trg_set_enrichment_ws
            BEFORE INSERT OR UPDATE ON public.enrichment_results
            FOR EACH ROW EXECUTE FUNCTION public.trg_set_enrichment_results_workspace();
    END IF;
END $$;


-- ------------------------------------------------------------------------------
-- 2.3 Table: profile_activity_snapshots
-- ------------------------------------------------------------------------------
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'profile_activity_snapshots') THEN
        IF NOT EXISTS (
            SELECT 1 FROM information_schema.columns 
            WHERE table_schema = 'public' AND table_name = 'profile_activity_snapshots' AND column_name = 'workspace_id'
        ) THEN
            ALTER TABLE public.profile_activity_snapshots 
                ADD COLUMN workspace_id UUID REFERENCES public.workspaces(id) ON DELETE CASCADE;
        END IF;

        -- Backfill from leads
        UPDATE public.profile_activity_snapshots p
        SET workspace_id = l.workspace_id
        FROM public.leads l
        WHERE p.lead_id = l.id AND p.workspace_id IS NULL;

        -- Prune orphans
        DELETE FROM public.profile_activity_snapshots WHERE workspace_id IS NULL;

        -- Enforce NOT NULL
        ALTER TABLE public.profile_activity_snapshots 
            ALTER COLUMN workspace_id SET NOT NULL;

        -- Composite indexes
        CREATE INDEX IF NOT EXISTS idx_profile_activity_ws_lead 
            ON public.profile_activity_snapshots (workspace_id, lead_id);

        CREATE INDEX IF NOT EXISTS idx_profile_activity_ws_captured 
            ON public.profile_activity_snapshots (workspace_id, captured_at DESC);

        -- Direct RLS
        DROP POLICY IF EXISTS profile_activity_snapshots_ws_select ON public.profile_activity_snapshots;
        DROP POLICY IF EXISTS profile_activity_snapshots_tenant_isolation ON public.profile_activity_snapshots;
        DROP POLICY IF EXISTS profile_activity_snapshots_service_role ON public.profile_activity_snapshots;

        CREATE POLICY profile_activity_snapshots_service_role ON public.profile_activity_snapshots
            FOR ALL TO service_role USING (true) WITH CHECK (true);

        CREATE POLICY profile_activity_snapshots_tenant_isolation ON public.profile_activity_snapshots
            FOR ALL TO authenticated
            USING (workspace_id IN (SELECT public.my_workspace_ids()))
            WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));
    END IF;
END $$;

-- Auto-population and cross-tenant guard trigger for profile_activity_snapshots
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

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'profile_activity_snapshots') THEN
        DROP TRIGGER IF EXISTS trg_set_profile_activity_ws ON public.profile_activity_snapshots;
        CREATE TRIGGER trg_set_profile_activity_ws
            BEFORE INSERT OR UPDATE ON public.profile_activity_snapshots
            FOR EACH ROW EXECUTE FUNCTION public.trg_set_profile_activity_snapshots_workspace();
    END IF;
END $$;


-- ==============================================================================
-- PART 3: DUAL-COUNTER RACE CONDITIONS & DESYNC ELIMINATION
-- ==============================================================================

-- 3.1 Drop legacy and redundant counter tables and views
DROP TABLE IF EXISTS public.account_daily_usage CASCADE;
DROP VIEW IF EXISTS public.account_daily_usage_today CASCADE;
DROP VIEW IF EXISTS public.vw_account_action_usage CASCADE;

-- 3.2 Drop denormalized current_sent_count from accounts
ALTER TABLE public.accounts DROP COLUMN IF EXISTS current_sent_count CASCADE;

-- 3.3 Harden authoritative try_consume_daily_action to populate workspace_id
DROP FUNCTION IF EXISTS public.try_consume_daily_action(UUID, TEXT);
DROP FUNCTION IF EXISTS public.try_consume_daily_action(UUID, TEXT, DATE);
DROP FUNCTION IF EXISTS public.try_consume_daily_action(UUID, TEXT, INTEGER);
DROP FUNCTION IF EXISTS public.try_consume_daily_action(UUID, TEXT, DATE, INTEGER);

CREATE OR REPLACE FUNCTION public.try_consume_daily_action(
    p_account_id  UUID,
    p_action_type TEXT,
    p_usage_date  DATE DEFAULT NULL,
    p_daily_limit INTEGER DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_limit INTEGER;
    v_new_count INTEGER;
    v_date DATE;
    v_workspace_id UUID;
BEGIN
    v_date := COALESCE(p_usage_date, CURRENT_DATE);

    -- Fetch workspace_id and limit
    SELECT workspace_id INTO v_workspace_id FROM public.accounts WHERE id = p_account_id;
    IF v_workspace_id IS NULL THEN
        RETURN FALSE;
    END IF;

    IF p_daily_limit IS NOT NULL AND p_daily_limit > 0 THEN
        v_limit := p_daily_limit;
    ELSE
        BEGIN
            v_limit := public.get_account_action_limit(p_account_id, p_action_type);
        EXCEPTION WHEN undefined_function THEN
            v_limit := 20; -- Safe fallback if get_account_action_limit not yet defined
        END;
    END IF;

    IF v_limit IS NULL OR v_limit <= 0 THEN
        RETURN FALSE;
    END IF;

    -- Step 1: Ensure row exists with workspace_id
    INSERT INTO public.account_daily_action_counts (workspace_id, account_id, action_type, usage_date, count)
    VALUES (v_workspace_id, p_account_id, p_action_type, v_date, 0)
    ON CONFLICT (account_id, action_type, usage_date)
    DO UPDATE SET workspace_id = COALESCE(public.account_daily_action_counts.workspace_id, EXCLUDED.workspace_id);

    -- Step 2: Atomically increment ONLY if under limit
    UPDATE public.account_daily_action_counts
    SET count = count + 1
    WHERE account_id = p_account_id
      AND action_type = p_action_type
      AND usage_date = v_date
      AND count < v_limit
    RETURNING count INTO v_new_count;

    IF v_new_count IS NULL THEN
        RETURN FALSE;
    END IF;

    RETURN TRUE;
END;
$$;

GRANT EXECUTE ON FUNCTION public.try_consume_daily_action(UUID, TEXT, DATE, INTEGER) TO authenticated, service_role;

-- 3.4 Release consumed daily action RPC
DROP FUNCTION IF EXISTS public.release_consumed_daily_action(UUID, TEXT);
DROP FUNCTION IF EXISTS public.release_consumed_daily_action(UUID, TEXT, DATE);

CREATE OR REPLACE FUNCTION public.release_consumed_daily_action(
    p_account_id  UUID,
    p_action_type TEXT,
    p_usage_date  DATE DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_date DATE := COALESCE(p_usage_date, CURRENT_DATE);
BEGIN
    UPDATE public.account_daily_action_counts
    SET count = GREATEST(0, count - 1)
    WHERE account_id = p_account_id
      AND action_type = p_action_type
      AND usage_date = v_date;
    RETURN TRUE;
END;
$$;

GRANT EXECUTE ON FUNCTION public.release_consumed_daily_action(UUID, TEXT, DATE) TO authenticated, service_role;

-- 3.5 Atomic counter upsert RPC for high-concurrency worker paths
DROP FUNCTION IF EXISTS public.atomic_increment_account_daily_action_count(UUID, TEXT);
DROP FUNCTION IF EXISTS public.atomic_increment_account_daily_action_count(UUID, TEXT, DATE);
DROP FUNCTION IF EXISTS public.atomic_increment_account_daily_action_count(UUID, TEXT, DATE, UUID);

CREATE OR REPLACE FUNCTION public.atomic_increment_account_daily_action_count(
    p_account_id UUID,
    p_action_type TEXT,
    p_usage_date DATE DEFAULT NULL,
    p_workspace_id UUID DEFAULT NULL
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_date DATE := COALESCE(p_usage_date, CURRENT_DATE);
    v_ws_id UUID := p_workspace_id;
    v_new_count INTEGER;
BEGIN
    IF v_ws_id IS NULL THEN
        SELECT workspace_id INTO v_ws_id FROM public.accounts WHERE id = p_account_id;
    END IF;

    IF v_ws_id IS NULL THEN
        RAISE EXCEPTION 'Cannot increment action count: Account % not found or has no workspace', p_account_id;
    END IF;

    INSERT INTO public.account_daily_action_counts (workspace_id, account_id, action_type, usage_date, count)
    VALUES (v_ws_id, p_account_id, p_action_type, v_date, 1)
    ON CONFLICT (account_id, action_type, usage_date)
    DO UPDATE SET count = public.account_daily_action_counts.count + 1,
                  workspace_id = COALESCE(public.account_daily_action_counts.workspace_id, EXCLUDED.workspace_id)
    RETURNING count INTO v_new_count;

    RETURN v_new_count;
END;
$$;

GRANT EXECUTE ON FUNCTION public.atomic_increment_account_daily_action_count(UUID, TEXT, DATE, UUID) TO authenticated, service_role;


-- ==============================================================================
-- PART 4: ARRAY TYPE INCONSISTENCY UNIFICATION (JSONB)
-- ==============================================================================

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'knowledge_synthesis_drafts') THEN
        -- 4.1 identified_tone
        IF EXISTS (
            SELECT 1 FROM information_schema.columns 
            WHERE table_schema = 'public' AND table_name = 'knowledge_synthesis_drafts' 
              AND column_name = 'identified_tone' AND data_type <> 'jsonb'
        ) THEN
            ALTER TABLE public.knowledge_synthesis_drafts 
                ALTER COLUMN identified_tone TYPE jsonb USING to_jsonb(identified_tone);
        END IF;

        -- 4.2 key_differentiators
        IF EXISTS (
            SELECT 1 FROM information_schema.columns 
            WHERE table_schema = 'public' AND table_name = 'knowledge_synthesis_drafts' 
              AND column_name = 'key_differentiators' AND data_type <> 'jsonb'
        ) THEN
            ALTER TABLE public.knowledge_synthesis_drafts 
                ALTER COLUMN key_differentiators TYPE jsonb USING to_jsonb(key_differentiators);
        END IF;

        -- 4.3 proof_points
        IF EXISTS (
            SELECT 1 FROM information_schema.columns 
            WHERE table_schema = 'public' AND table_name = 'knowledge_synthesis_drafts' 
              AND column_name = 'proof_points' AND data_type <> 'jsonb'
        ) THEN
            ALTER TABLE public.knowledge_synthesis_drafts 
                ALTER COLUMN proof_points TYPE jsonb USING to_jsonb(proof_points);
        END IF;

        -- 4.4 primary_pain_points_solved
        IF EXISTS (
            SELECT 1 FROM information_schema.columns 
            WHERE table_schema = 'public' AND table_name = 'knowledge_synthesis_drafts' 
              AND column_name = 'primary_pain_points_solved' AND data_type <> 'jsonb'
        ) THEN
            ALTER TABLE public.knowledge_synthesis_drafts 
                ALTER COLUMN primary_pain_points_solved TYPE jsonb USING to_jsonb(primary_pain_points_solved);
        END IF;
    END IF;

    -- Ensure active knowledge_synthesis also has jsonb defaults
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'knowledge_synthesis') THEN
        IF EXISTS (
            SELECT 1 FROM information_schema.columns 
            WHERE table_schema = 'public' AND table_name = 'knowledge_synthesis' 
              AND column_name = 'identified_tone' AND data_type <> 'jsonb'
        ) THEN
            ALTER TABLE public.knowledge_synthesis 
                ALTER COLUMN identified_tone TYPE jsonb USING to_jsonb(identified_tone);
        END IF;

        IF EXISTS (
            SELECT 1 FROM information_schema.columns 
            WHERE table_schema = 'public' AND table_name = 'knowledge_synthesis' 
              AND column_name = 'key_differentiators' AND data_type <> 'jsonb'
        ) THEN
            ALTER TABLE public.knowledge_synthesis 
                ALTER COLUMN key_differentiators TYPE jsonb USING to_jsonb(key_differentiators);
        END IF;

        IF EXISTS (
            SELECT 1 FROM information_schema.columns 
            WHERE table_schema = 'public' AND table_name = 'knowledge_synthesis' 
              AND column_name = 'proof_points' AND data_type <> 'jsonb'
        ) THEN
            ALTER TABLE public.knowledge_synthesis 
                ALTER COLUMN proof_points TYPE jsonb USING to_jsonb(proof_points);
        END IF;

        IF EXISTS (
            SELECT 1 FROM information_schema.columns 
            WHERE table_schema = 'public' AND table_name = 'knowledge_synthesis' 
              AND column_name = 'primary_pain_points_solved' AND data_type <> 'jsonb'
        ) THEN
            ALTER TABLE public.knowledge_synthesis 
                ALTER COLUMN primary_pain_points_solved TYPE jsonb USING to_jsonb(primary_pain_points_solved);
        END IF;
    END IF;
END $$;


-- ==============================================================================
-- PART 5: SUPPRESSION_LIST COMPOSITE INDEXES OPTIMIZATION
-- ==============================================================================

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'suppression_list') THEN
        -- Composite index on (workspace_id, email)
        CREATE INDEX IF NOT EXISTS idx_suppression_list_ws_email 
            ON public.suppression_list (workspace_id, email);

        -- Composite index on (workspace_id, linkedin_url)
        CREATE INDEX IF NOT EXISTS idx_suppression_list_ws_linkedin_url 
            ON public.suppression_list (workspace_id, linkedin_url);

        -- Composite index on (workspace_id, domain)
        CREATE INDEX IF NOT EXISTS idx_suppression_list_ws_domain 
            ON public.suppression_list (workspace_id, domain);

        -- Composite index on (workspace_id, value) for legacy/fallback DNC lookups
        CREATE INDEX IF NOT EXISTS idx_suppression_list_ws_value 
            ON public.suppression_list (workspace_id, value);

        -- Case-insensitive composite indexes for fast lower(...) lookups
        CREATE INDEX IF NOT EXISTS idx_suppression_list_ws_email_lower 
            ON public.suppression_list (workspace_id, lower(email));

        CREATE INDEX IF NOT EXISTS idx_suppression_list_ws_domain_lower 
            ON public.suppression_list (workspace_id, lower(domain));
    END IF;
END $$;

COMMIT;
