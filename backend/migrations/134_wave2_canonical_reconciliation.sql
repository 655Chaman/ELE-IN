-- ============================================================================
-- Migration 134: Wave 2 Canonical Database & Security Reconciliation
-- Governance: Three-Layer Logic Architecture (Paranoia Framework L0, L1, L2)
-- ============================================================================
-- Reconciles:
-- 1. Partition split-brain: Drains partitioned rows dynamically using column
--    intersection and consolidates campaign_execution_states and action_log as
--    canonical unpartitioned tables. Drops claim_execution_states_v3 and
--    orphaned _partitioned tables.
-- 2. Adds campaign_events_default partition and relaxes node_id to TEXT.
-- 3. Adds missing runtime columns across workspaces, accounts, campaign_enrollments,
--    campaign_execution_states, email_sender_inboxes, displacement_runs, outbox_events.
-- 4. Reconciles RPCs: Creates prune_stale_telemetry_and_events; single canonical
--    deduct_credits_safely (5-arg JSONB); single canonical try_consume_daily_action
--    (4-arg BOOLEAN); hardens get_account_action_limit (fail-closed 0 + search_path);
--    hardens increment_account_daily_scrape (workspace authorization check);
--    re-establishes loop-based dequeue_due_leads_v2 (service_role ONLY, no 0A000 CTE).
-- 5. RLS Lockdown: Unifies my_workspace_ids() & get_user_workspace_ids() with
--    agency access; eradicates all 20 FOR ALL USING (true) policies; fixes
--    TEXT = UUID (42883) mismatches; closes 105 zero-policy gaps; locks down
--    campaign_roi_certificates public anon exposure.
-- ============================================================================

BEGIN;

-- ============================================================================
-- PART 1: PARTITION RECONCILIATION & SPLIT-BRAIN ELIMINATION
-- ============================================================================

-- 1.1 Drain any stray rows dynamically using column intersection + safe type casting
-- Handles node_id <-> current_node_id mapping and text <-> uuid/jsonb casts to prevent 42703 / 42804 / 22P02
DO $$
DECLARE
    v_src_exists BOOLEAN;
    v_dst_exists BOOLEAN;
    v_cols TEXT;
    v_select_cols TEXT;
BEGIN
    SELECT EXISTS (
        SELECT 1 FROM information_schema.tables 
        WHERE table_schema = 'public' AND table_name = 'campaign_execution_states_partitioned'
    ) INTO v_src_exists;

    SELECT EXISTS (
        SELECT 1 FROM information_schema.tables 
        WHERE table_schema = 'public' AND table_name = 'campaign_execution_states'
    ) INTO v_dst_exists;

    IF v_src_exists AND v_dst_exists THEN
        SELECT 
            string_agg(quote_ident(c_dst.column_name), ', ' ORDER BY c_dst.ordinal_position),
            string_agg(
                CASE
                    WHEN c_dst.udt_name = c_src.udt_name THEN
                        quote_ident(c_src.column_name)
                    WHEN c_dst.udt_name = 'uuid' AND c_src.udt_name IN ('text', 'varchar', 'bpchar') THEN
                        CASE
                            WHEN c_dst.is_nullable = 'YES' THEN
                                format(
                                    'CASE WHEN %I::text ~* ''^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'' THEN %I::text::uuid ELSE NULL END',
                                    c_src.column_name, c_src.column_name
                                )
                            ELSE
                                format('%I::text::uuid', c_src.column_name)
                        END
                    WHEN c_dst.udt_name IN ('text', 'varchar') THEN
                        format('%I::text', c_src.column_name)
                    ELSE
                        format('%I::%s', c_src.column_name, c_dst.udt_name)
                END,
                ', ' ORDER BY c_dst.ordinal_position
            )
        INTO v_cols, v_select_cols
        FROM information_schema.columns c_dst
        JOIN information_schema.columns c_src
          ON c_src.table_schema = 'public'
         AND c_src.table_name = 'campaign_execution_states_partitioned'
         AND (
             c_src.column_name = c_dst.column_name
             OR (
                 c_dst.column_name = 'current_node_id'
                 AND c_src.column_name = 'node_id'
                 AND NOT EXISTS (
                     SELECT 1 FROM information_schema.columns x
                     WHERE x.table_schema = 'public'
                       AND x.table_name = 'campaign_execution_states_partitioned'
                       AND x.column_name = 'current_node_id'
                 )
             )
             OR (
                 c_dst.column_name = 'node_id'
                 AND c_src.column_name = 'current_node_id'
                 AND NOT EXISTS (
                     SELECT 1 FROM information_schema.columns x
                     WHERE x.table_schema = 'public'
                       AND x.table_name = 'campaign_execution_states_partitioned'
                       AND x.column_name = 'node_id'
                 )
             )
         )
        WHERE c_dst.table_schema = 'public' 
          AND c_dst.table_name = 'campaign_execution_states';

        IF v_cols IS NOT NULL AND v_cols != '' AND v_cols ~ '(^|, )"?id"?(,|$)' THEN
            EXECUTE format(
                'INSERT INTO public.campaign_execution_states (%s) SELECT %s FROM public.campaign_execution_states_partitioned ON CONFLICT (id) DO NOTHING;',
                v_cols, v_select_cols
            );
        END IF;
    END IF;
END $$;

-- 1.2 Drain any stray rows dynamically using column intersection + safe type casting
DO $$
DECLARE
    v_src_exists BOOLEAN;
    v_dst_exists BOOLEAN;
    v_cols TEXT;
    v_select_cols TEXT;
BEGIN
    SELECT EXISTS (
        SELECT 1 FROM information_schema.tables 
        WHERE table_schema = 'public' AND table_name = 'action_log_partitioned'
    ) INTO v_src_exists;

    SELECT EXISTS (
        SELECT 1 FROM information_schema.tables 
        WHERE table_schema = 'public' AND table_name = 'action_log'
    ) INTO v_dst_exists;

    IF v_src_exists AND v_dst_exists THEN
        SELECT 
            string_agg(quote_ident(c_dst.column_name), ', ' ORDER BY c_dst.ordinal_position),
            string_agg(
                CASE
                    WHEN c_dst.udt_name = c_src.udt_name THEN
                        quote_ident(c_src.column_name)
                    WHEN c_dst.udt_name = 'uuid' AND c_src.udt_name IN ('text', 'varchar', 'bpchar') THEN
                        CASE
                            WHEN c_dst.is_nullable = 'YES' THEN
                                format(
                                    'CASE WHEN %I::text ~* ''^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'' THEN %I::text::uuid ELSE NULL END',
                                    c_src.column_name, c_src.column_name
                                )
                            ELSE
                                format('%I::text::uuid', c_src.column_name)
                        END
                    WHEN c_dst.udt_name IN ('text', 'varchar') THEN
                        format('%I::text', c_src.column_name)
                    ELSE
                        format('%I::%s', c_src.column_name, c_dst.udt_name)
                END,
                ', ' ORDER BY c_dst.ordinal_position
            )
        INTO v_cols, v_select_cols
        FROM information_schema.columns c_dst
        JOIN information_schema.columns c_src
          ON c_src.table_schema = 'public'
         AND c_src.table_name = 'action_log_partitioned'
         AND c_src.column_name = c_dst.column_name
        WHERE c_dst.table_schema = 'public' 
          AND c_dst.table_name = 'action_log';

        IF v_cols IS NOT NULL AND v_cols != '' AND v_cols ~ '(^|, )"?id"?(,|$)' THEN
            EXECUTE format(
                'INSERT INTO public.action_log (%s) SELECT %s FROM public.action_log_partitioned ON CONFLICT (id) DO NOTHING;',
                v_cols, v_select_cols
            );
        END IF;
    END IF;
END $$;

-- 1.3 Drop partitioned helper functions and orphaned partitioned tables
DROP FUNCTION IF EXISTS public.claim_execution_states_v3(INT, INT, UUID, UUID);
DROP FUNCTION IF EXISTS public.claim_execution_states_v3(INT, INT);
DROP FUNCTION IF EXISTS public.release_and_reschedule_execution_state(UUID, TEXT, TIMESTAMPTZ, TEXT, INT);
DROP TABLE IF EXISTS public.campaign_execution_states_partitioned CASCADE;
DROP TABLE IF EXISTS public.action_log_partitioned CASCADE;

-- 1.4 Ensure campaign_events default partition exists & relax node_id to TEXT
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.tables 
        WHERE table_schema = 'public' AND table_name = 'campaign_events'
    ) THEN
        IF NOT EXISTS (
            SELECT 1 FROM information_schema.tables 
            WHERE table_schema = 'public' AND table_name = 'campaign_events_default'
        ) THEN
            BEGIN
                CREATE TABLE IF NOT EXISTS public.campaign_events_default 
                    PARTITION OF public.campaign_events DEFAULT;
            EXCEPTION WHEN OTHERS THEN
                NULL;
            END;
        END IF;

        BEGIN
            ALTER TABLE public.campaign_events ALTER COLUMN node_id TYPE TEXT;
        EXCEPTION WHEN OTHERS THEN
            NULL;
        END;
    END IF;
END $$;

-- 1.5 Ensure campaign_execution_states runtime columns and composite indexes
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.tables 
        WHERE table_schema = 'public' AND table_name = 'campaign_execution_states'
    ) THEN
        ALTER TABLE public.campaign_execution_states ADD COLUMN IF NOT EXISTS campaign_id UUID;
        ALTER TABLE public.campaign_execution_states ADD COLUMN IF NOT EXISTS account_id UUID;

        CREATE INDEX IF NOT EXISTS idx_ces_campaign_status_next_run 
            ON public.campaign_execution_states(campaign_id, status, next_run_at);

        CREATE INDEX IF NOT EXISTS idx_ces_account_status 
            ON public.campaign_execution_states(account_id, status);
    END IF;
END $$;

-- ============================================================================
-- PART 2: RECONCILE MISSING RUNTIME COLUMNS ACROSS ALL SCHEMAS
-- ============================================================================

-- 2.1 workspaces
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.tables 
        WHERE table_schema = 'public' AND table_name = 'workspaces'
    ) THEN
        ALTER TABLE public.workspaces ADD COLUMN IF NOT EXISTS metadata JSONB DEFAULT '{}'::jsonb;
        ALTER TABLE public.workspaces ADD COLUMN IF NOT EXISTS default_connection_limit INT DEFAULT 20;
        ALTER TABLE public.workspaces ADD COLUMN IF NOT EXISTS default_message_limit INT DEFAULT 50;
    END IF;
END $$;

-- 2.2 accounts
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.tables 
        WHERE table_schema = 'public' AND table_name = 'accounts'
    ) THEN
        ALTER TABLE public.accounts ADD COLUMN IF NOT EXISTS daily_scrape_count INT DEFAULT 0;
        ALTER TABLE public.accounts ADD COLUMN IF NOT EXISTS last_scrape_date DATE DEFAULT CURRENT_DATE;
        ALTER TABLE public.accounts ADD COLUMN IF NOT EXISTS timezone TEXT DEFAULT 'UTC';
        ALTER TABLE public.accounts ADD COLUMN IF NOT EXISTS execution_channel TEXT DEFAULT 'linkedin';
        ALTER TABLE public.accounts ADD COLUMN IF NOT EXISTS daily_inmail_limit INT DEFAULT 10;
        ALTER TABLE public.accounts ADD COLUMN IF NOT EXISTS warmup_max_inmails INT DEFAULT 10;
        ALTER TABLE public.accounts ADD COLUMN IF NOT EXISTS cooling_until TIMESTAMPTZ;
        ALTER TABLE public.accounts ADD COLUMN IF NOT EXISTS cooling_reason TEXT;
    END IF;
END $$;

-- 2.3 campaign_enrollments
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.tables 
        WHERE table_schema = 'public' AND table_name = 'campaign_enrollments'
    ) THEN
        ALTER TABLE public.campaign_enrollments ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ;
        ALTER TABLE public.campaign_enrollments ADD COLUMN IF NOT EXISTS paused_reason TEXT;
        ALTER TABLE public.campaign_enrollments ADD COLUMN IF NOT EXISTS exit_reason TEXT;
    END IF;
END $$;

-- 2.4 email_sender_inboxes
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.tables 
        WHERE table_schema = 'public' AND table_name = 'email_sender_inboxes'
    ) THEN
        ALTER TABLE public.email_sender_inboxes ADD COLUMN IF NOT EXISTS emergency_paused BOOLEAN DEFAULT FALSE;
    END IF;
END $$;

-- 2.5 displacement_runs
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.tables 
        WHERE table_schema = 'public' AND table_name = 'displacement_runs'
    ) THEN
        ALTER TABLE public.displacement_runs ADD COLUMN IF NOT EXISTS displacement_id UUID;
        ALTER TABLE public.displacement_runs ADD COLUMN IF NOT EXISTS campaign_id UUID;
    END IF;
END $$;

-- 2.6 campaign_nodes
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.tables 
        WHERE table_schema = 'public' AND table_name = 'campaign_nodes'
    ) THEN
        ALTER TABLE public.campaign_nodes ADD COLUMN IF NOT EXISTS data JSONB DEFAULT '{}'::jsonb;
    END IF;
END $$;

-- 2.7 outbox_events enum status expansion
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM pg_type WHERE typname = 'outbox_event_status'
    ) THEN
        BEGIN
            ALTER TYPE outbox_event_status ADD VALUE IF NOT EXISTS 'processing';
        EXCEPTION WHEN duplicate_object THEN
            NULL;
        END;
        BEGIN
            ALTER TYPE outbox_event_status ADD VALUE IF NOT EXISTS 'cancelled';
        EXCEPTION WHEN duplicate_object THEN
            NULL;
        END;
    END IF;
END $$;

-- ============================================================================
-- PART 3: RPC RECONCILIATIONS, SECURITY & CONCURRENCY
-- ============================================================================

-- 3.1 Telemetry & Event Maintenance Pruning RPC
DROP FUNCTION IF EXISTS public.prune_stale_telemetry_and_events(INT);
CREATE OR REPLACE FUNCTION public.prune_stale_telemetry_and_events(
    p_retention_days INT DEFAULT 90
)
RETURNS TABLE (
    deleted_events BIGINT,
    deleted_logs BIGINT,
    deleted_notifications BIGINT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_cutoff TIMESTAMPTZ := now() - (GREATEST(1, p_retention_days) || ' days')::INTERVAL;
    v_events BIGINT := 0;
    v_logs BIGINT := 0;
    v_notifications BIGINT := 0;
    v_count BIGINT := 0;
BEGIN
    IF auth.role() != 'service_role' THEN
        RAISE EXCEPTION 'Access denied: service_role required for maintenance pruning';
    END IF;

    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'campaign_events') THEN
        DELETE FROM public.campaign_events WHERE created_at < v_cutoff;
        GET DIAGNOSTICS v_count = ROW_COUNT;
        v_events := v_count;
    END IF;

    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'action_log') THEN
        DELETE FROM public.action_log WHERE executed_at < v_cutoff;
        GET DIAGNOSTICS v_count = ROW_COUNT;
        v_logs := v_count;
    END IF;

    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'notifications') THEN
        IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'notifications' AND column_name = 'is_read') THEN
            EXECUTE 'DELETE FROM public.notifications WHERE created_at < $1 AND is_read = TRUE' USING v_cutoff;
        ELSIF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'notifications' AND column_name = 'read_at') THEN
            EXECUTE 'DELETE FROM public.notifications WHERE created_at < $1 AND read_at IS NOT NULL' USING v_cutoff;
        ELSE
            EXECUTE 'DELETE FROM public.notifications WHERE created_at < $1' USING v_cutoff;
        END IF;
        GET DIAGNOSTICS v_count = ROW_COUNT;
        v_notifications := v_count;
    END IF;

    RETURN QUERY SELECT v_events, v_logs, v_notifications;
END;
$$;

REVOKE ALL ON FUNCTION public.prune_stale_telemetry_and_events(INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.prune_stale_telemetry_and_events(INT) TO service_role;

-- 3.2 Canonical Single deduct_credits_safely (5-arg JSONB)
DROP FUNCTION IF EXISTS public.deduct_credits_safely(UUID, INTEGER, TEXT, TEXT);
DROP FUNCTION IF EXISTS public.deduct_credits_safely(UUID, INTEGER, TEXT, TEXT, JSONB);

CREATE OR REPLACE FUNCTION public.deduct_credits_safely(
    p_workspace_id UUID,
    p_amount INT,
    p_service_type TEXT,
    p_description TEXT,
    p_metadata JSONB DEFAULT '{}'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_current_credits INT;
    v_new_credits INT;
BEGIN
    IF auth.role() != 'service_role' THEN
        IF NOT (p_workspace_id IN (SELECT public.my_workspace_ids())) THEN
            RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: workspace access denied');
        END IF;
    END IF;

    IF p_amount <= 0 THEN
        RETURN jsonb_build_object('success', false, 'error', 'Deduction amount must be positive');
    END IF;

    SELECT data_cleaning_credits INTO v_current_credits
    FROM public.workspaces
    WHERE id = p_workspace_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'error', 'Workspace not found');
    END IF;

    IF v_current_credits < p_amount THEN
        RETURN jsonb_build_object(
            'success', false, 
            'error', 'Insufficient credits',
            'available', v_current_credits,
            'required', p_amount
        );
    END IF;

    v_new_credits := v_current_credits - p_amount;

    UPDATE public.workspaces
    SET data_cleaning_credits = v_new_credits,
        updated_at = now()
    WHERE id = p_workspace_id;

    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'credit_deductions') THEN
        BEGIN
            IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'credit_deductions' AND column_name = 'action_type') THEN
                INSERT INTO public.credit_deductions (
                    workspace_id, amount, action_type, balance_after, idempotency_key, metadata, created_at
                ) VALUES (
                    p_workspace_id, p_amount, COALESCE(p_service_type, 'service'), v_new_credits, 
                    COALESCE(p_metadata->>'idempotency_key', gen_random_uuid()::text), COALESCE(p_metadata, '{}'::jsonb), now()
                );
            ELSE
                INSERT INTO public.credit_deductions (
                    workspace_id, amount, metadata, created_at
                ) VALUES (
                    p_workspace_id, p_amount, COALESCE(p_metadata, '{}'::jsonb), now()
                );
            END IF;
        EXCEPTION WHEN OTHERS THEN
            NULL;
        END;
    END IF;

    RETURN jsonb_build_object(
        'success', true,
        'deducted', p_amount,
        'remaining_credits', v_new_credits
    );
END;
$$;

REVOKE ALL ON FUNCTION public.deduct_credits_safely(UUID, INT, TEXT, TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.deduct_credits_safely(UUID, INT, TEXT, TEXT, JSONB) TO authenticated, service_role;

-- 3.3 Canonical Single try_consume_daily_action (4-arg BOOLEAN)
DROP FUNCTION IF EXISTS public.try_consume_daily_action(UUID, TEXT);
DROP FUNCTION IF EXISTS public.try_consume_daily_action(UUID, TEXT, DATE);
DROP FUNCTION IF EXISTS public.try_consume_daily_action(UUID, TEXT, INTEGER);
DROP FUNCTION IF EXISTS public.try_consume_daily_action(UUID, TEXT, DATE, INTEGER);

CREATE TABLE IF NOT EXISTS public.account_daily_action_counts (
    account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
    action_type TEXT NOT NULL,
    action_date DATE NOT NULL,
    count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (account_id, action_type, action_date)
);

CREATE OR REPLACE FUNCTION public.try_consume_daily_action(
    p_account_id UUID,
    p_action_type TEXT,
    p_date DATE,
    p_limit INTEGER DEFAULT 50
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_current_count INTEGER := 0;
    v_effective_limit INTEGER := GREATEST(1, COALESCE(p_limit, 50));
    v_norm_action TEXT := LOWER(TRIM(p_action_type));
    v_ws_id UUID;
BEGIN
    SELECT workspace_id INTO v_ws_id
    FROM public.accounts
    WHERE id = p_account_id;

    IF NOT FOUND THEN
        RETURN FALSE;
    END IF;

    IF auth.role() != 'service_role' THEN
        IF NOT (v_ws_id IN (SELECT public.my_workspace_ids())) THEN
            RETURN FALSE;
        END IF;
    END IF;

    INSERT INTO public.account_daily_action_counts (account_id, action_type, action_date, count)
    VALUES (p_account_id, v_norm_action, p_date, 1)
    ON CONFLICT (account_id, action_type, action_date)
    DO UPDATE SET count = CASE 
        WHEN account_daily_action_counts.count < v_effective_limit 
        THEN account_daily_action_counts.count + 1 
        ELSE account_daily_action_counts.count 
    END
    RETURNING count INTO v_current_count;

    IF v_current_count <= v_effective_limit THEN
        RETURN TRUE;
    ELSE
        RETURN FALSE;
    END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.try_consume_daily_action(UUID, TEXT, DATE, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.try_consume_daily_action(UUID, TEXT, DATE, INTEGER) TO authenticated, service_role;

-- 3.4 Fail-Closed get_account_action_limit
DROP FUNCTION IF EXISTS public.get_account_action_limit(UUID, TEXT);
CREATE OR REPLACE FUNCTION public.get_account_action_limit(
    p_account_id UUID,
    p_action_type TEXT
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_limit INTEGER := 0;
    v_ws_id UUID;
    v_norm_action TEXT := LOWER(TRIM(p_action_type));
BEGIN
    SELECT workspace_id INTO v_ws_id
    FROM public.accounts
    WHERE id = p_account_id;

    IF NOT FOUND THEN
        RETURN 0;
    END IF;

    IF auth.role() != 'service_role' THEN
        IF NOT (v_ws_id IN (SELECT public.my_workspace_ids())) THEN
            RETURN 0;
        END IF;
    END IF;

    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'account_limit_overrides') THEN
        SELECT daily_limit INTO v_limit
        FROM public.account_limit_overrides
        WHERE account_id = p_account_id AND LOWER(TRIM(action_type)) = v_norm_action;
        
        IF FOUND AND v_limit IS NOT NULL THEN
            RETURN GREATEST(0, v_limit);
        END IF;
    END IF;

    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'action_type_limits') THEN
        SELECT default_daily_limit INTO v_limit
        FROM public.action_type_limits
        WHERE LOWER(TRIM(action_type)) = v_norm_action;

        IF FOUND AND v_limit IS NOT NULL THEN
            RETURN GREATEST(0, v_limit);
        END IF;
    END IF;

    RETURN CASE 
        WHEN v_norm_action IN ('connection_request', 'connect') THEN 20
        WHEN v_norm_action IN ('message', 'send_message') THEN 50
        WHEN v_norm_action IN ('inmail', 'send_inmail') THEN 10
        WHEN v_norm_action IN ('email', 'send_email') THEN 100
        ELSE 20
    END;
END;
$$;

REVOKE ALL ON FUNCTION public.get_account_action_limit(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_account_action_limit(UUID, TEXT) TO authenticated, service_role;

-- 3.5 Secure increment_account_daily_scrape
DROP FUNCTION IF EXISTS public.increment_account_daily_scrape(UUID);
CREATE OR REPLACE FUNCTION public.increment_account_daily_scrape(
    p_account_id UUID
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_ws_id UUID;
    v_count INTEGER;
BEGIN
    SELECT workspace_id INTO v_ws_id
    FROM public.accounts
    WHERE id = p_account_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Account % not found', p_account_id;
    END IF;

    IF auth.role() != 'service_role' THEN
        IF NOT (v_ws_id IN (SELECT public.my_workspace_ids())) THEN
            RAISE EXCEPTION 'Unauthorized: account does not belong to user workspace';
        END IF;
    END IF;

    UPDATE public.accounts
    SET daily_scrape_count = CASE 
            WHEN last_scrape_date = CURRENT_DATE THEN COALESCE(daily_scrape_count, 0) + 1
            ELSE 1
        END,
        last_scrape_date = CURRENT_DATE
    WHERE id = p_account_id
    RETURNING daily_scrape_count INTO v_count;

    RETURN v_count;
END;
$$;

REVOKE ALL ON FUNCTION public.increment_account_daily_scrape(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.increment_account_daily_scrape(UUID) TO authenticated, service_role;

-- 3.6 Loop-Based dequeue_due_leads_v2 (service_role ONLY, no 0A000 CTE error)
DROP FUNCTION IF EXISTS public.dequeue_due_leads_v2(INT, INT, INT);
CREATE OR REPLACE FUNCTION public.dequeue_due_leads_v2(
    p_batch_size INT DEFAULT 500,
    p_max_per_campaign INT DEFAULT 10,
    p_lease_seconds INT DEFAULT 300
)
RETURNS SETOF public.campaign_execution_states
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_token UUID := gen_random_uuid();
    v_batch_size INT := GREATEST(1, LEAST(COALESCE(p_batch_size, 500), 2000));
    v_max_per_campaign INT := GREATEST(1, LEAST(COALESCE(p_max_per_campaign, 10), v_batch_size));
    v_lease_secs INT := GREATEST(5, LEAST(COALESCE(p_lease_seconds, 300), 86400));
    v_expires TIMESTAMPTZ := now() + make_interval(secs => v_lease_secs);
    v_remaining INT := v_batch_size;
    v_camp_id UUID;
    v_take INT;
    v_claimed INT;
BEGIN
    IF auth.role() != 'service_role' THEN
        RAISE EXCEPTION 'Access denied: dequeue_due_leads_v2 requires service_role';
    END IF;

    FOR v_camp_id IN
        SELECT ce.campaign_id
        FROM public.campaign_execution_states ces
        JOIN public.campaign_enrollments ce ON ce.id = ces.enrollment_id
        JOIN public.campaigns c ON c.id = ce.campaign_id
        WHERE ces.status = 'pending'
          AND (ces.next_run_at IS NULL OR ces.next_run_at <= now())
          AND UPPER(c.status::text) = 'ACTIVE'
        GROUP BY ce.campaign_id
        ORDER BY MIN(ces.next_run_at) ASC NULLS FIRST
    LOOP
        EXIT WHEN v_remaining <= 0;
        v_take := LEAST(v_max_per_campaign, v_remaining);

        RETURN QUERY
        WITH picked AS (
            SELECT ces.id
            FROM public.campaign_execution_states ces
            JOIN public.campaign_enrollments ce ON ce.id = ces.enrollment_id
            WHERE ce.campaign_id = v_camp_id
              AND ces.status = 'pending'
              AND (ces.next_run_at IS NULL OR ces.next_run_at <= now())
            ORDER BY ces.next_run_at ASC NULLS FIRST
            LIMIT v_take
            FOR UPDATE OF ces SKIP LOCKED
        )
        UPDATE public.campaign_execution_states u
        SET status = 'running',
            lease_token = v_token,
            lease_expires_at = v_expires,
            updated_at = now()
        FROM picked p
        WHERE u.id = p.id
        RETURNING u.*;

        GET DIAGNOSTICS v_claimed = ROW_COUNT;
        v_remaining := v_remaining - COALESCE(v_claimed, 0);
    END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION public.dequeue_due_leads_v2(INT, INT, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.dequeue_due_leads_v2(INT, INT, INT) TO service_role;

-- 3.7 Lock Distributed Lock & Worker RPCs Strictly to service_role
CREATE TABLE IF NOT EXISTS public.processing_locks (
    lock_name TEXT PRIMARY KEY,
    locked_until TIMESTAMPTZ NOT NULL DEFAULT '1970-01-01 00:00:00+00'
);

ALTER TABLE public.processing_locks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.processing_locks FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS processing_locks_service_role_only ON public.processing_locks;
CREATE POLICY processing_locks_service_role_only ON public.processing_locks
FOR ALL TO service_role USING (true) WITH CHECK (true);

REVOKE ALL ON TABLE public.processing_locks FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.processing_locks TO service_role;

DROP FUNCTION IF EXISTS public.try_acquire_distributed_lock(TEXT, INT);
CREATE OR REPLACE FUNCTION public.try_acquire_distributed_lock(
    p_lock_name TEXT,
    p_duration_seconds INT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_locked BOOLEAN := FALSE;
    v_now TIMESTAMPTZ := now();
    v_duration INT := GREATEST(1, LEAST(COALESCE(p_duration_seconds, 60), 3600));
    v_until TIMESTAMPTZ := v_now + make_interval(secs => v_duration);
BEGIN
    IF auth.role() != 'service_role' THEN
        RAISE EXCEPTION 'Access denied: try_acquire_distributed_lock requires service_role';
    END IF;

    INSERT INTO public.processing_locks (lock_name, locked_until)
    VALUES (p_lock_name, v_until)
    ON CONFLICT (lock_name)
    DO UPDATE SET locked_until = v_until
    WHERE processing_locks.locked_until < v_now;

    IF FOUND THEN
        v_locked := TRUE;
    END IF;

    RETURN v_locked;
END;
$$;

DROP FUNCTION IF EXISTS public.release_distributed_lock(TEXT);
CREATE OR REPLACE FUNCTION public.release_distributed_lock(
    p_lock_name TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF auth.role() != 'service_role' THEN
        RAISE EXCEPTION 'Access denied: release_distributed_lock requires service_role';
    END IF;

    UPDATE public.processing_locks
    SET locked_until = '1970-01-01 00:00:00+00'
    WHERE lock_name = p_lock_name;
END;
$$;

REVOKE ALL ON FUNCTION public.try_acquire_distributed_lock(TEXT, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.try_acquire_distributed_lock(TEXT, INT) TO service_role;

REVOKE ALL ON FUNCTION public.release_distributed_lock(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_distributed_lock(TEXT) TO service_role;

-- ============================================================================
-- PART 4: MULTI-TENANT RLS LOCKDOWN & AGENCY INTEGRATION
-- ============================================================================

-- 4.1 Unify my_workspace_ids() & get_user_workspace_ids() with Agency Support
CREATE OR REPLACE FUNCTION public.my_workspace_ids()
RETURNS SETOF UUID
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    -- Direct workspace membership
    SELECT workspace_id 
    FROM public.workspace_members 
    WHERE user_id = auth.uid()

    UNION

    -- Workspace ownership
    SELECT id 
    FROM public.workspaces 
    WHERE owner_id = auth.uid()

    UNION

    -- Agency inheritance (full access for agency owners and admins)
    SELECT w.id
    FROM public.workspaces w
    JOIN public.agency_members am ON w.agency_id = am.agency_id
    WHERE am.user_id = auth.uid()
      AND am.role IN ('owner', 'admin')

    UNION

    -- Explicit client access (for agency 'member' role)
    SELECT aca.workspace_id
    FROM public.agency_client_access aca
    JOIN public.agency_members am ON aca.agency_member_id = am.id
    WHERE am.user_id = auth.uid();
$$;

CREATE OR REPLACE FUNCTION public.get_user_workspace_ids()
RETURNS SETOF UUID
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
    SELECT public.my_workspace_ids();
$$;

GRANT EXECUTE ON FUNCTION public.my_workspace_ids() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_user_workspace_ids() TO authenticated, service_role;

-- 4.2 Eradicate ALL 20 FOR ALL USING (true) Permissive Policies
-- Replaces wide-open policies with strict tenant isolation + service_role bypass

-- 1. workspace_auto_recharge_settings
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'workspace_auto_recharge_settings') THEN
        ALTER TABLE public.workspace_auto_recharge_settings ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS workspace_auto_recharge_settings_isolation ON public.workspace_auto_recharge_settings;
        CREATE POLICY workspace_auto_recharge_settings_isolation ON public.workspace_auto_recharge_settings
            FOR ALL TO authenticated
            USING (workspace_id IN (SELECT public.my_workspace_ids()))
            WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));
        DROP POLICY IF EXISTS workspace_auto_recharge_settings_service_role ON public.workspace_auto_recharge_settings;
        CREATE POLICY workspace_auto_recharge_settings_service_role ON public.workspace_auto_recharge_settings
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 2. agency_credit_allocations
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'agency_credit_allocations') THEN
        ALTER TABLE public.agency_credit_allocations ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS agency_credit_allocations_isolation ON public.agency_credit_allocations;
        CREATE POLICY agency_credit_allocations_isolation ON public.agency_credit_allocations
            FOR ALL TO authenticated
            USING (agency_id IN (SELECT agency_id FROM public.agency_members WHERE user_id = auth.uid()))
            WITH CHECK (agency_id IN (SELECT agency_id FROM public.agency_members WHERE user_id = auth.uid()));
        DROP POLICY IF EXISTS agency_credit_allocations_service_role ON public.agency_credit_allocations;
        CREATE POLICY agency_credit_allocations_service_role ON public.agency_credit_allocations
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 3. sender_pod_audit_logs
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'sender_pod_audit_logs') THEN
        ALTER TABLE public.sender_pod_audit_logs ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS sender_pod_audit_isolation ON public.sender_pod_audit_logs;
        CREATE POLICY sender_pod_audit_isolation ON public.sender_pod_audit_logs
            FOR ALL TO authenticated
            USING (workspace_id IN (SELECT public.my_workspace_ids()))
            WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));
        DROP POLICY IF EXISTS sender_pod_audit_service_role ON public.sender_pod_audit_logs;
        CREATE POLICY sender_pod_audit_service_role ON public.sender_pod_audit_logs
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 4. agency_billing_statements
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'agency_billing_statements') THEN
        ALTER TABLE public.agency_billing_statements ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS agency_billing_statements_isolation ON public.agency_billing_statements;
        CREATE POLICY agency_billing_statements_isolation ON public.agency_billing_statements
            FOR ALL TO authenticated
            USING (agency_id IN (SELECT agency_id FROM public.agency_members WHERE user_id = auth.uid()))
            WITH CHECK (agency_id IN (SELECT agency_id FROM public.agency_members WHERE user_id = auth.uid()));
        DROP POLICY IF EXISTS agency_billing_statements_service_role ON public.agency_billing_statements;
        CREATE POLICY agency_billing_statements_service_role ON public.agency_billing_statements
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 5. lead_social_posts
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'lead_social_posts') THEN
        ALTER TABLE public.lead_social_posts ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS lead_social_posts_isolation ON public.lead_social_posts;
        CREATE POLICY lead_social_posts_isolation ON public.lead_social_posts
            FOR ALL TO authenticated
            USING (workspace_id IN (SELECT public.my_workspace_ids()))
            WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));
        DROP POLICY IF EXISTS lead_social_posts_service_role ON public.lead_social_posts;
        CREATE POLICY lead_social_posts_service_role ON public.lead_social_posts
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 6. lead_social_signals
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'lead_social_signals') THEN
        ALTER TABLE public.lead_social_signals ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS lead_social_signals_isolation ON public.lead_social_signals;
        CREATE POLICY lead_social_signals_isolation ON public.lead_social_signals
            FOR ALL TO authenticated
            USING (workspace_id IN (SELECT public.my_workspace_ids()))
            WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));
        DROP POLICY IF EXISTS lead_social_signals_service_role ON public.lead_social_signals;
        CREATE POLICY lead_social_signals_service_role ON public.lead_social_signals
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 7. icp_feedback_events
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'icp_feedback_events') THEN
        ALTER TABLE public.icp_feedback_events ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS icp_feedback_events_isolation ON public.icp_feedback_events;
        CREATE POLICY icp_feedback_events_isolation ON public.icp_feedback_events
            FOR ALL TO authenticated
            USING (workspace_id IN (SELECT public.my_workspace_ids()))
            WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));
        DROP POLICY IF EXISTS icp_feedback_events_service_role ON public.icp_feedback_events;
        CREATE POLICY icp_feedback_events_service_role ON public.icp_feedback_events
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 8. lead_objections
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'lead_objections') THEN
        ALTER TABLE public.lead_objections ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS lead_objections_isolation ON public.lead_objections;
        CREATE POLICY lead_objections_isolation ON public.lead_objections
            FOR ALL TO authenticated
            USING (workspace_id IN (SELECT public.my_workspace_ids()))
            WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));
        DROP POLICY IF EXISTS lead_objections_service_role ON public.lead_objections;
        CREATE POLICY lead_objections_service_role ON public.lead_objections
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 9. lead_prewarm_events
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'lead_prewarm_events') THEN
        ALTER TABLE public.lead_prewarm_events ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS lead_prewarm_events_isolation ON public.lead_prewarm_events;
        CREATE POLICY lead_prewarm_events_isolation ON public.lead_prewarm_events
            FOR ALL TO authenticated
            USING (workspace_id IN (SELECT public.my_workspace_ids()))
            WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));
        DROP POLICY IF EXISTS lead_prewarm_events_service_role ON public.lead_prewarm_events;
        CREATE POLICY lead_prewarm_events_service_role ON public.lead_prewarm_events
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 10. omnichannel_fallback_configs
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'omnichannel_fallback_configs') THEN
        ALTER TABLE public.omnichannel_fallback_configs ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS omnichannel_fallback_configs_isolation ON public.omnichannel_fallback_configs;
        CREATE POLICY omnichannel_fallback_configs_isolation ON public.omnichannel_fallback_configs
            FOR ALL TO authenticated
            USING (workspace_id IN (SELECT public.my_workspace_ids()))
            WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));
        DROP POLICY IF EXISTS omnichannel_fallback_configs_service_role ON public.omnichannel_fallback_configs;
        CREATE POLICY omnichannel_fallback_configs_service_role ON public.omnichannel_fallback_configs
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 11. omnichannel_cascade_logs
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'omnichannel_cascade_logs') THEN
        ALTER TABLE public.omnichannel_cascade_logs ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS omnichannel_cascade_logs_isolation ON public.omnichannel_cascade_logs;
        CREATE POLICY omnichannel_cascade_logs_isolation ON public.omnichannel_cascade_logs
            FOR ALL TO authenticated
            USING (workspace_id IN (SELECT public.my_workspace_ids()))
            WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));
        DROP POLICY IF EXISTS omnichannel_cascade_logs_service_role ON public.omnichannel_cascade_logs;
        CREATE POLICY omnichannel_cascade_logs_service_role ON public.omnichannel_cascade_logs
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 12. thought_leadership_posts
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'thought_leadership_posts') THEN
        ALTER TABLE public.thought_leadership_posts ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS thought_leadership_posts_isolation ON public.thought_leadership_posts;
        CREATE POLICY thought_leadership_posts_isolation ON public.thought_leadership_posts
            FOR ALL TO authenticated
            USING (workspace_id IN (SELECT public.my_workspace_ids()))
            WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));
        DROP POLICY IF EXISTS thought_leadership_posts_service_role ON public.thought_leadership_posts;
        CREATE POLICY thought_leadership_posts_service_role ON public.thought_leadership_posts
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 13. bandit_experiments
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'bandit_experiments') THEN
        ALTER TABLE public.bandit_experiments ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS bandit_experiments_ws_policy ON public.bandit_experiments;
        CREATE POLICY bandit_experiments_ws_policy ON public.bandit_experiments
            FOR ALL TO authenticated
            USING (workspace_id IN (SELECT public.my_workspace_ids()))
            WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));
        DROP POLICY IF EXISTS bandit_experiments_service_role ON public.bandit_experiments;
        CREATE POLICY bandit_experiments_service_role ON public.bandit_experiments
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 14. copy_variants
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'copy_variants') THEN
        ALTER TABLE public.copy_variants ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS copy_variants_ws_policy ON public.copy_variants;
        CREATE POLICY copy_variants_ws_policy ON public.copy_variants
            FOR ALL TO authenticated
            USING (workspace_id IN (SELECT public.my_workspace_ids()))
            WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));
        DROP POLICY IF EXISTS copy_variants_service_role ON public.copy_variants;
        CREATE POLICY copy_variants_service_role ON public.copy_variants
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 15. trigger_events
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'trigger_events') THEN
        ALTER TABLE public.trigger_events ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS trigger_events_ws_policy ON public.trigger_events;
        CREATE POLICY trigger_events_ws_policy ON public.trigger_events
            FOR ALL TO authenticated
            USING (workspace_id IN (SELECT public.my_workspace_ids()))
            WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));
        DROP POLICY IF EXISTS trigger_events_service_role ON public.trigger_events;
        CREATE POLICY trigger_events_service_role ON public.trigger_events
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 16. harvested_events
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'harvested_events') THEN
        ALTER TABLE public.harvested_events ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS harvested_events_ws_policy ON public.harvested_events;
        CREATE POLICY harvested_events_ws_policy ON public.harvested_events
            FOR ALL TO authenticated
            USING (workspace_id IN (SELECT public.my_workspace_ids()))
            WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));
        DROP POLICY IF EXISTS harvested_events_service_role ON public.harvested_events;
        CREATE POLICY harvested_events_service_role ON public.harvested_events
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 17. event_attendees
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'event_attendees') THEN
        ALTER TABLE public.event_attendees ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS event_attendees_ws_policy ON public.event_attendees;
        CREATE POLICY event_attendees_ws_policy ON public.event_attendees
            FOR ALL TO authenticated
            USING (workspace_id IN (SELECT public.my_workspace_ids()))
            WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));
        DROP POLICY IF EXISTS event_attendees_service_role ON public.event_attendees;
        CREATE POLICY event_attendees_service_role ON public.event_attendees
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 18. multimodal_assets
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'multimodal_assets') THEN
        ALTER TABLE public.multimodal_assets ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS multimodal_assets_ws_policy ON public.multimodal_assets;
        CREATE POLICY multimodal_assets_ws_policy ON public.multimodal_assets
            FOR ALL TO authenticated
            USING (workspace_id IN (SELECT public.my_workspace_ids()))
            WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));
        DROP POLICY IF EXISTS multimodal_assets_service_role ON public.multimodal_assets;
        CREATE POLICY multimodal_assets_service_role ON public.multimodal_assets
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 19. esp_webhook_events (service_role ONLY)
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'esp_webhook_events') THEN
        ALTER TABLE public.esp_webhook_events ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS esp_webhook_events_policy ON public.esp_webhook_events;
        CREATE POLICY esp_webhook_events_policy ON public.esp_webhook_events
            FOR ALL TO service_role USING (true) WITH CHECK (true);
        REVOKE ALL ON TABLE public.esp_webhook_events FROM PUBLIC, anon, authenticated;
        GRANT ALL ON TABLE public.esp_webhook_events TO service_role;
    END IF;
END $$;

-- 20. impossible_travel_logs (service_role ALL + authenticated SELECT scoped via account workspace)
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'impossible_travel_logs') THEN
        ALTER TABLE public.impossible_travel_logs ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS impossible_travel_logs_policy ON public.impossible_travel_logs;
        DROP POLICY IF EXISTS impossible_travel_logs_authenticated_select ON public.impossible_travel_logs;
        CREATE POLICY impossible_travel_logs_authenticated_select ON public.impossible_travel_logs
            FOR SELECT TO authenticated
            USING (account_id::text IN (
                SELECT id::text FROM public.accounts WHERE workspace_id IN (SELECT public.my_workspace_ids())
            ));
        DROP POLICY IF EXISTS impossible_travel_logs_service_role ON public.impossible_travel_logs;
        CREATE POLICY impossible_travel_logs_service_role ON public.impossible_travel_logs
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 4.3 Fix Fail-Open GUC & TEXT = UUID (42883) Policy Mismatches

-- Fix campaign_lead_sender_locks
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'campaign_lead_sender_locks') THEN
        ALTER TABLE public.campaign_lead_sender_locks ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS campaign_lead_sender_locks_workspace_isolation ON public.campaign_lead_sender_locks;
        DROP POLICY IF EXISTS campaign_lead_sender_locks_isolation ON public.campaign_lead_sender_locks;
        CREATE POLICY campaign_lead_sender_locks_isolation ON public.campaign_lead_sender_locks
            FOR ALL TO authenticated
            USING (workspace_id::text IN (SELECT id::text FROM public.my_workspace_ids() AS id))
            WITH CHECK (workspace_id::text IN (SELECT id::text FROM public.my_workspace_ids() AS id));
        DROP POLICY IF EXISTS campaign_lead_sender_locks_service_role ON public.campaign_lead_sender_locks;
        CREATE POLICY campaign_lead_sender_locks_service_role ON public.campaign_lead_sender_locks
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- Fix encryption_audit_log
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'encryption_audit_log') THEN
        ALTER TABLE public.encryption_audit_log ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS encryption_audit_log_tenant_isolation ON public.encryption_audit_log;
        DROP POLICY IF EXISTS encryption_audit_log_isolation ON public.encryption_audit_log;
        CREATE POLICY encryption_audit_log_isolation ON public.encryption_audit_log
            FOR SELECT TO authenticated
            USING (workspace_id::text IN (SELECT id::text FROM public.my_workspace_ids() AS id));
        DROP POLICY IF EXISTS encryption_audit_log_service_role ON public.encryption_audit_log;
        CREATE POLICY encryption_audit_log_service_role ON public.encryption_audit_log
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- Fix account_rate_limits
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'account_rate_limits') THEN
        ALTER TABLE public.account_rate_limits ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS account_rate_limits_tenant_isolation ON public.account_rate_limits;
        DROP POLICY IF EXISTS account_rate_limits_isolation ON public.account_rate_limits;
        CREATE POLICY account_rate_limits_isolation ON public.account_rate_limits
            FOR ALL TO authenticated
            USING (account_id::text IN (SELECT id::text FROM public.accounts WHERE workspace_id IN (SELECT public.my_workspace_ids())))
            WITH CHECK (account_id::text IN (SELECT id::text FROM public.accounts WHERE workspace_id IN (SELECT public.my_workspace_ids())));
        DROP POLICY IF EXISTS account_rate_limits_service_role ON public.account_rate_limits;
        CREATE POLICY account_rate_limits_service_role ON public.account_rate_limits
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 4.4 Close Migration 105 Zero-Policy RLS Gaps & Public Anon Expirations

-- 1. displacement_runs
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'displacement_runs') THEN
        ALTER TABLE public.displacement_runs ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS displacement_runs_tenant_isolation ON public.displacement_runs;
        CREATE POLICY displacement_runs_tenant_isolation ON public.displacement_runs
            FOR ALL TO authenticated
            USING (workspace_id IN (SELECT public.my_workspace_ids()))
            WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));
        DROP POLICY IF EXISTS displacement_runs_service_role ON public.displacement_runs;
        CREATE POLICY displacement_runs_service_role ON public.displacement_runs
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 2. crm_deals
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'crm_deals') THEN
        ALTER TABLE public.crm_deals ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS crm_deals_tenant_isolation ON public.crm_deals;
        CREATE POLICY crm_deals_tenant_isolation ON public.crm_deals
            FOR ALL TO authenticated
            USING (workspace_id IN (SELECT public.my_workspace_ids()))
            WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));
        DROP POLICY IF EXISTS crm_deals_service_role ON public.crm_deals;
        CREATE POLICY crm_deals_service_role ON public.crm_deals
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 3. agency_whitelabel
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'agency_whitelabel') THEN
        ALTER TABLE public.agency_whitelabel ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS agency_whitelabel_isolation ON public.agency_whitelabel;
        CREATE POLICY agency_whitelabel_isolation ON public.agency_whitelabel
            FOR ALL TO authenticated
            USING (agency_id IN (SELECT agency_id FROM public.agency_members WHERE user_id = auth.uid()))
            WITH CHECK (agency_id IN (SELECT agency_id FROM public.agency_members WHERE user_id = auth.uid()));
        DROP POLICY IF EXISTS agency_whitelabel_service_role ON public.agency_whitelabel;
        CREATE POLICY agency_whitelabel_service_role ON public.agency_whitelabel
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 4. account_limit_overrides
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'account_limit_overrides') THEN
        ALTER TABLE public.account_limit_overrides ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS account_limit_overrides_isolation ON public.account_limit_overrides;
        CREATE POLICY account_limit_overrides_isolation ON public.account_limit_overrides
            FOR ALL TO authenticated
            USING (account_id::text IN (SELECT id::text FROM public.accounts WHERE workspace_id IN (SELECT public.my_workspace_ids())))
            WITH CHECK (account_id::text IN (SELECT id::text FROM public.accounts WHERE workspace_id IN (SELECT public.my_workspace_ids())));
        DROP POLICY IF EXISTS account_limit_overrides_service_role ON public.account_limit_overrides;
        CREATE POLICY account_limit_overrides_service_role ON public.account_limit_overrides
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 5. action_type_limits
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'action_type_limits') THEN
        ALTER TABLE public.action_type_limits ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS action_type_limits_select ON public.action_type_limits;
        CREATE POLICY action_type_limits_select ON public.action_type_limits
            FOR SELECT TO authenticated
            USING (true);
        DROP POLICY IF EXISTS action_type_limits_service_role ON public.action_type_limits;
        CREATE POLICY action_type_limits_service_role ON public.action_type_limits
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 6. list_members
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'list_members') THEN
        ALTER TABLE public.list_members ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS list_members_tenant_isolation ON public.list_members;
        CREATE POLICY list_members_tenant_isolation ON public.list_members
            FOR ALL TO authenticated
            USING (list_id IN (SELECT id FROM public.lead_lists WHERE workspace_id IN (SELECT public.my_workspace_ids())))
            WITH CHECK (list_id IN (SELECT id FROM public.lead_lists WHERE workspace_id IN (SELECT public.my_workspace_ids())));
        DROP POLICY IF EXISTS list_members_service_role ON public.list_members;
        CREATE POLICY list_members_service_role ON public.list_members
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 7. daily_campaign_stats
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'daily_campaign_stats') THEN
        ALTER TABLE public.daily_campaign_stats ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS daily_campaign_stats_tenant_isolation ON public.daily_campaign_stats;
        CREATE POLICY daily_campaign_stats_tenant_isolation ON public.daily_campaign_stats
            FOR ALL TO authenticated
            USING (campaign_id IN (SELECT id FROM public.campaigns WHERE workspace_id IN (SELECT public.my_workspace_ids())))
            WITH CHECK (campaign_id IN (SELECT id FROM public.campaigns WHERE workspace_id IN (SELECT public.my_workspace_ids())));
        DROP POLICY IF EXISTS daily_campaign_stats_service_role ON public.daily_campaign_stats;
        CREATE POLICY daily_campaign_stats_service_role ON public.daily_campaign_stats
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- 8. campaign_roi_certificates (lock down direct anon listing)
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'campaign_roi_certificates') THEN
        ALTER TABLE public.campaign_roi_certificates ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS roi_certificates_public_select ON public.campaign_roi_certificates;
        DROP POLICY IF EXISTS campaign_roi_certificates_public_verify ON public.campaign_roi_certificates;
        DROP POLICY IF EXISTS roi_certificates_tenant_isolation ON public.campaign_roi_certificates;
        CREATE POLICY roi_certificates_tenant_isolation ON public.campaign_roi_certificates
            FOR ALL TO authenticated
            USING (workspace_id IN (SELECT public.my_workspace_ids()))
            WITH CHECK (workspace_id IN (SELECT public.my_workspace_ids()));
        DROP POLICY IF EXISTS roi_certificates_service_role ON public.campaign_roi_certificates;
        CREATE POLICY roi_certificates_service_role ON public.campaign_roi_certificates
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

COMMIT;
