-- ============================================================================
-- Migration 143: Phase 3 Full-Architecture Security Lockdown
-- Fixes direct PostgREST/RLS/RPC bypasses discovered during full-stack audit:
--   1. Prevent self-granting credits/tier/is_platform_owner on public.workspaces
--   2. Lock public.system_api_keys strictly to service_role (fix anon leak)
--   3. Harden SECURITY DEFINER agency/credit RPCs + revoke queue RPCs
--   4. Drop dangling 4-arg bulk_import_leads_atomic & 7-arg release_and_reschedule
--   5. Block owner INSERT escalation on workspace_members
--   6. Drop lingering permissive policies on api_keys/workspace_settings/
--      workspace_invites/email_sender_inboxes/workspace_audit_logs + proxies anon
--   7. Enable RLS on warmup_swarm_exchanges, gdpr_deletion_requests,
--      daily_workspace_stats, daily_rollup_log, location_timezone_cache
--   8. Clamp try_consume_daily_action limit & pin pg_temp search_path
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Prevent authenticated privilege/credit/tier tampering on public.workspaces
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.trg_guard_workspaces_sensitive_columns()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF COALESCE(auth.role(), '') <> 'service_role' THEN
        IF (
            NEW.data_cleaning_credits IS DISTINCT FROM OLD.data_cleaning_credits
            OR NEW.credits IS DISTINCT FROM OLD.credits
            OR NEW.allocated_credit_budget IS DISTINCT FROM OLD.allocated_credit_budget
            OR NEW.tier IS DISTINCT FROM OLD.tier
            OR NEW.plan IS DISTINCT FROM OLD.plan
            OR NEW.plan_tier IS DISTINCT FROM OLD.plan_tier
            OR NEW.is_platform_owner IS DISTINCT FROM OLD.is_platform_owner
            OR NEW.status IS DISTINCT FROM OLD.status
            OR NEW.owner_id IS DISTINCT FROM OLD.owner_id
            OR NEW.stripe_customer_id IS DISTINCT FROM OLD.stripe_customer_id
        ) THEN
            RAISE EXCEPTION 'Security violation: privileged workspace billing/tier/owner fields can only be modified by service_role'
                USING ERRCODE = '42501';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'workspaces') THEN
        DROP TRIGGER IF EXISTS trg_protect_workspaces_sensitive_columns ON public.workspaces;
        CREATE TRIGGER trg_protect_workspaces_sensitive_columns
            BEFORE UPDATE ON public.workspaces
            FOR EACH ROW EXECUTE FUNCTION public.trg_guard_workspaces_sensitive_columns();
    END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 2. Lock public.system_api_keys strictly to service_role (fix anon leak)
-- ----------------------------------------------------------------------------
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'system_api_keys') THEN
        ALTER TABLE public.system_api_keys ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS system_api_keys_isolation ON public.system_api_keys;
        DROP POLICY IF EXISTS system_api_keys_service_role ON public.system_api_keys;
        REVOKE ALL ON TABLE public.system_api_keys FROM PUBLIC, anon, authenticated;
        CREATE POLICY system_api_keys_service_role ON public.system_api_keys
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 3. Harden transfer_agency_credits_safely, get_credit_balance, get_agency_clients_overview
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.transfer_agency_credits_safely(UUID, UUID, UUID, INT, TEXT, UUID, TEXT);
CREATE OR REPLACE FUNCTION public.transfer_agency_credits_safely(
    p_agency_id UUID,
    p_from_workspace_id UUID,
    p_to_workspace_id UUID,
    p_amount INT,
    p_action_type TEXT,
    p_allocated_by UUID,
    p_note TEXT DEFAULT NULL
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_from_balance INT;
    v_to_balance INT;
    v_new_from_balance INT;
    v_new_to_balance INT;
    v_master_ws UUID;
    v_from_agency UUID;
    v_to_agency UUID;
BEGIN
    IF COALESCE(auth.role(), '') <> 'service_role' THEN
        IF NOT public.is_agency_admin_or_owner(p_agency_id, auth.uid()) THEN
            RAISE EXCEPTION 'Access denied: agency owner/admin authorization required' USING ERRCODE = '42501';
        END IF;
        IF p_allocated_by IS DISTINCT FROM auth.uid() THEN
            RAISE EXCEPTION 'Access denied: allocated_by must match authenticated user' USING ERRCODE = '42501';
        END IF;
    END IF;

    IF p_amount IS NULL OR p_amount <= 0 THEN
        RETURN jsonb_build_object('success', false, 'reason', 'invalid_amount');
    END IF;

    SELECT master_workspace_id INTO v_master_ws FROM public.agencies WHERE id = p_agency_id;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'reason', 'agency_not_found');
    END IF;

    -- Verify both workspaces belong to p_agency_id (or are its master workspace)
    IF p_from_workspace_id IS DISTINCT FROM v_master_ws THEN
        SELECT agency_id INTO v_from_agency FROM public.workspaces WHERE id = p_from_workspace_id;
        IF v_from_agency IS DISTINCT FROM p_agency_id THEN
            RETURN jsonb_build_object('success', false, 'reason', 'unauthorized_source_workspace');
        END IF;
    END IF;
    IF p_to_workspace_id IS DISTINCT FROM v_master_ws THEN
        SELECT agency_id INTO v_to_agency FROM public.workspaces WHERE id = p_to_workspace_id;
        IF v_to_agency IS DISTINCT FROM p_agency_id THEN
            RETURN jsonb_build_object('success', false, 'reason', 'unauthorized_target_workspace');
        END IF;
    END IF;

    -- Deterministic lock order to prevent deadlocks
    IF p_from_workspace_id < p_to_workspace_id THEN
        SELECT data_cleaning_credits INTO v_from_balance FROM public.workspaces WHERE id = p_from_workspace_id FOR UPDATE;
        SELECT data_cleaning_credits INTO v_to_balance FROM public.workspaces WHERE id = p_to_workspace_id FOR UPDATE;
    ELSE
        SELECT data_cleaning_credits INTO v_to_balance FROM public.workspaces WHERE id = p_to_workspace_id FOR UPDATE;
        SELECT data_cleaning_credits INTO v_from_balance FROM public.workspaces WHERE id = p_from_workspace_id FOR UPDATE;
    END IF;

    IF v_from_balance IS NULL OR v_to_balance IS NULL THEN
        RETURN jsonb_build_object('success', false, 'reason', 'workspace_not_found');
    END IF;

    IF v_from_balance < p_amount THEN
        RETURN jsonb_build_object('success', false, 'reason', 'insufficient_balance', 'available', v_from_balance);
    END IF;

    v_new_from_balance := v_from_balance - p_amount;
    v_new_to_balance := v_to_balance + p_amount;

    UPDATE public.workspaces SET data_cleaning_credits = v_new_from_balance WHERE id = p_from_workspace_id;
    UPDATE public.workspaces SET data_cleaning_credits = v_new_to_balance WHERE id = p_to_workspace_id;

    IF p_action_type = 'manual_allocation' OR p_action_type = 'monthly_recurring' THEN
        UPDATE public.workspaces
        SET allocated_credit_budget = allocated_credit_budget + p_amount
        WHERE id = p_to_workspace_id;
    ELSIF p_action_type = 'reclaim' THEN
        UPDATE public.workspaces
        SET allocated_credit_budget = GREATEST(0, allocated_credit_budget - p_amount)
        WHERE id = p_from_workspace_id;
    END IF;

    INSERT INTO public.agency_credit_allocations (
        agency_id, client_workspace_id, from_workspace_id, amount, action_type, allocated_by, note
    ) VALUES (
        p_agency_id,
        CASE WHEN p_action_type = 'reclaim' THEN p_from_workspace_id ELSE p_to_workspace_id END,
        p_from_workspace_id,
        CASE WHEN p_action_type = 'reclaim' THEN -p_amount ELSE p_amount END,
        p_action_type,
        p_allocated_by,
        p_note
    );

    RETURN jsonb_build_object(
        'success', true,
        'from_balance', v_new_from_balance,
        'to_balance', v_new_to_balance
    );
END;
$$;

REVOKE ALL ON FUNCTION public.transfer_agency_credits_safely(UUID, UUID, UUID, INT, TEXT, UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.transfer_agency_credits_safely(UUID, UUID, UUID, INT, TEXT, UUID, TEXT) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.get_credit_balance(
    p_workspace_id UUID
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_balance INT;
    v_tier TEXT;
    v_usage JSONB;
BEGIN
    IF COALESCE(auth.role(), '') <> 'service_role' THEN
        IF NOT (p_workspace_id IN (SELECT public.my_workspace_ids())) THEN
            RAISE EXCEPTION 'Access denied: workspace membership required' USING ERRCODE = '42501';
        END IF;
    END IF;

    SELECT data_cleaning_credits, tier::TEXT INTO v_balance, v_tier
    FROM public.workspaces WHERE id = p_workspace_id;

    v_balance := COALESCE(v_balance, 0);

    SELECT COALESCE(jsonb_object_agg(action_type, total_amount), '{}'::jsonb) INTO v_usage
    FROM (
        SELECT action_type, SUM(amount) AS total_amount
        FROM public.credit_deductions
        WHERE workspace_id = p_workspace_id
          AND date_trunc('month', created_at) = date_trunc('month', NOW())
        GROUP BY action_type
    ) sub;

    RETURN jsonb_build_object(
        'balance', v_balance,
        'tier', COALESCE(v_tier, 'free'),
        'usage_this_month', v_usage
    );
END;
$$;

REVOKE ALL ON FUNCTION public.get_credit_balance(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_credit_balance(UUID) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.get_agency_clients_overview(p_agency_id UUID)
RETURNS TABLE (
    id UUID,
    name TEXT,
    created_at TIMESTAMPTZ,
    campaigns_count BIGINT,
    active_campaigns_count BIGINT,
    leads_count BIGINT,
    senders_count BIGINT
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF COALESCE(auth.role(), '') <> 'service_role' THEN
        IF NOT public.is_agency_admin_or_owner(p_agency_id, auth.uid()) THEN
            RAISE EXCEPTION 'Access denied: agency owner/admin authorization required' USING ERRCODE = '42501';
        END IF;
    END IF;

    RETURN QUERY
    SELECT
        w.id,
        w.name,
        w.created_at,
        COALESCE(c.camp_count, 0)::BIGINT AS campaigns_count,
        COALESCE(c.active_camp_count, 0)::BIGINT AS active_campaigns_count,
        COALESCE(l.lead_count, 0)::BIGINT AS leads_count,
        COALESCE(a.acc_count, 0)::BIGINT AS senders_count
    FROM public.workspaces w
    LEFT JOIN (
        SELECT workspace_id, COUNT(*) AS camp_count, COUNT(*) FILTER (WHERE status = 'active') AS active_camp_count
        FROM public.campaigns
        GROUP BY workspace_id
    ) c ON c.workspace_id = w.id
    LEFT JOIN (
        SELECT workspace_id, COUNT(*) AS lead_count
        FROM public.leads
        GROUP BY workspace_id
    ) l ON l.workspace_id = w.id
    LEFT JOIN (
        SELECT workspace_id, COUNT(*) AS acc_count
        FROM public.accounts
        WHERE status IN ('connected', 'active', 'valid')
        GROUP BY workspace_id
    ) a ON a.workspace_id = w.id
    WHERE w.agency_id = p_agency_id
    ORDER BY w.created_at DESC;
END;
$$;

REVOKE ALL ON FUNCTION public.get_agency_clients_overview(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_agency_clients_overview(UUID) TO authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 4. Drop dangling unhardened overloads & revoke queue claim RPCs from authenticated
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.bulk_import_leads_atomic(UUID, UUID, JSONB, TEXT);
DROP FUNCTION IF EXISTS public.release_and_reschedule_execution_state(UUID, UUID, UUID, TEXT, TIMESTAMPTZ, JSONB, TEXT);

DO $$
BEGIN
    REVOKE ALL ON FUNCTION public.claim_processing_jobs(INT, UUID) FROM PUBLIC, anon, authenticated;
    GRANT EXECUTE ON FUNCTION public.claim_processing_jobs(INT, UUID) TO service_role;
    ALTER FUNCTION public.claim_processing_jobs(INT, UUID) SET search_path = public, pg_temp;
EXCEPTION WHEN undefined_function THEN NULL;
END $$;

DO $$
BEGIN
    REVOKE ALL ON FUNCTION public.claim_outbox_events(INT, INT) FROM PUBLIC, anon, authenticated;
    GRANT EXECUTE ON FUNCTION public.claim_outbox_events(INT, INT) TO service_role;
    ALTER FUNCTION public.claim_outbox_events(INT, INT) SET search_path = public, pg_temp;
EXCEPTION WHEN undefined_function THEN NULL;
END $$;

-- ----------------------------------------------------------------------------
-- 5. Fix atomic rollback in deduct_credits_safely & clamp try_consume_daily_action
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.deduct_credits_safely(UUID, INT, TEXT, TEXT, JSONB);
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
    v_idem_key TEXT := NULLIF(TRIM(COALESCE(p_metadata->>'idempotency_key', '')), '');
BEGIN
    IF COALESCE(auth.role(), '') != 'service_role' THEN
        IF NOT (p_workspace_id IN (SELECT public.my_workspace_ids())) THEN
            RETURN jsonb_build_object('success', false, 'error', 'Unauthorized: workspace access denied');
        END IF;
    END IF;

    IF p_amount IS NULL OR p_amount <= 0 THEN
        RETURN jsonb_build_object('success', false, 'error', 'Deduction amount must be positive');
    END IF;

    SELECT data_cleaning_credits INTO v_current_credits
    FROM public.workspaces
    WHERE id = p_workspace_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN jsonb_build_object('success', false, 'error', 'Workspace not found');
    END IF;

    v_current_credits := COALESCE(v_current_credits, 0);

    IF v_idem_key IS NOT NULL AND EXISTS (
        SELECT 1 FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'credit_deductions' AND column_name = 'idempotency_key'
    ) THEN
        IF EXISTS (
            SELECT 1 FROM public.credit_deductions
            WHERE workspace_id = p_workspace_id AND idempotency_key = v_idem_key
        ) THEN
            RETURN jsonb_build_object(
                'success', true,
                'already_processed', true,
                'reason', 'already_processed',
                'remaining_credits', v_current_credits
            );
        END IF;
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

    -- Wrap balance update + ledger insert in the same subtransaction so unique_violation rolls back both
    BEGIN
        UPDATE public.workspaces
        SET data_cleaning_credits = v_new_credits,
            updated_at = now()
        WHERE id = p_workspace_id;

        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'credit_deductions') THEN
            IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'credit_deductions' AND column_name = 'action_type') THEN
                INSERT INTO public.credit_deductions (
                    workspace_id, amount, action_type, balance_after, idempotency_key, metadata, created_at
                ) VALUES (
                    p_workspace_id, p_amount, COALESCE(p_service_type, 'service'), v_new_credits,
                    COALESCE(v_idem_key, gen_random_uuid()::text), COALESCE(p_metadata, '{}'::jsonb), now()
                );
            ELSE
                INSERT INTO public.credit_deductions (
                    workspace_id, amount, metadata, created_at
                ) VALUES (
                    p_workspace_id, p_amount, COALESCE(p_metadata, '{}'::jsonb), now()
                );
            END IF;
        END IF;
    EXCEPTION WHEN unique_violation THEN
        RETURN jsonb_build_object(
            'success', true,
            'already_processed', true,
            'reason', 'already_processed',
            'remaining_credits', v_current_credits
        );
    END;

    RETURN jsonb_build_object(
        'success', true,
        'deducted', p_amount,
        'remaining_credits', v_new_credits
    );
END;
$$;

REVOKE ALL ON FUNCTION public.deduct_credits_safely(UUID, INT, TEXT, TEXT, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.deduct_credits_safely(UUID, INT, TEXT, TEXT, JSONB) TO authenticated, service_role;

DROP FUNCTION IF EXISTS public.try_consume_daily_action(UUID, TEXT, DATE, INTEGER);
CREATE OR REPLACE FUNCTION public.try_consume_daily_action(
    p_account_id UUID,
    p_action_type TEXT,
    p_usage_date DATE,
    p_daily_limit INTEGER DEFAULT 50
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_current_count INTEGER := 0;
    v_effective_limit INTEGER := LEAST(250, GREATEST(1, COALESCE(p_daily_limit, 50)));
    v_norm_action TEXT := LOWER(TRIM(p_action_type));
    v_ws_id UUID;
    v_conn_limit INTEGER;
    v_msg_limit INTEGER;
BEGIN
    SELECT workspace_id, daily_connection_limit, daily_message_limit
    INTO v_ws_id, v_conn_limit, v_msg_limit
    FROM public.accounts
    WHERE id = p_account_id;

    IF NOT FOUND THEN
        RETURN FALSE;
    END IF;

    IF COALESCE(auth.role(), '') <> 'service_role' THEN
        IF NOT (v_ws_id IN (SELECT public.my_workspace_ids())) THEN
            RETURN FALSE;
        END IF;
        -- Non-service callers cannot bypass stored account ceilings or future-date counters
        IF p_usage_date IS NULL OR p_usage_date > CURRENT_DATE + 1 THEN
            RETURN FALSE;
        END IF;
        IF v_norm_action IN ('connection_request', 'connect') AND v_conn_limit IS NOT NULL AND v_conn_limit > 0 THEN
            v_effective_limit := LEAST(v_effective_limit, v_conn_limit);
        ELSIF v_norm_action IN ('message', 'send_message') AND v_msg_limit IS NOT NULL AND v_msg_limit > 0 THEN
            v_effective_limit := LEAST(v_effective_limit, v_msg_limit);
        END IF;
    ELSE
        v_effective_limit := GREATEST(1, COALESCE(p_daily_limit, 50));
    END IF;

    INSERT INTO public.account_daily_action_counts (workspace_id, account_id, action_type, usage_date, count)
    VALUES (v_ws_id, p_account_id, v_norm_action, p_usage_date, 1)
    ON CONFLICT (account_id, action_type, usage_date)
    DO UPDATE SET count = CASE
        WHEN public.account_daily_action_counts.count < v_effective_limit
        THEN public.account_daily_action_counts.count + 1
        ELSE public.account_daily_action_counts.count
    END,
    workspace_id = COALESCE(public.account_daily_action_counts.workspace_id, EXCLUDED.workspace_id)
    RETURNING count INTO v_current_count;

    RETURN v_current_count <= v_effective_limit;
END;
$$;

REVOKE ALL ON FUNCTION public.try_consume_daily_action(UUID, TEXT, DATE, INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.try_consume_daily_action(UUID, TEXT, DATE, INTEGER) TO authenticated, service_role;

DO $$
BEGIN
    REVOKE ALL ON FUNCTION public.increment_account_daily_scrape(UUID) FROM PUBLIC, anon, authenticated;
    GRANT EXECUTE ON FUNCTION public.increment_account_daily_scrape(UUID) TO service_role;
EXCEPTION WHEN undefined_function THEN NULL;
END $$;

-- ----------------------------------------------------------------------------
-- 6. Prevent owner INSERT privilege escalation on public.workspace_members
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.trg_guard_member_role_escalation()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_target_ws UUID := CASE WHEN TG_OP = 'INSERT' THEN NEW.workspace_id ELSE OLD.workspace_id END;
BEGIN
    IF (TG_OP = 'INSERT' AND LOWER(COALESCE(NEW.role, '')) = 'owner')
       OR (TG_OP = 'UPDATE' AND OLD.role IS DISTINCT FROM NEW.role) THEN
        IF NOT EXISTS (
            SELECT 1 FROM public.workspaces
            WHERE id = v_target_ws AND owner_id = auth.uid()
        ) AND NOT EXISTS (
            SELECT 1 FROM public.workspace_members
            WHERE workspace_id = v_target_ws AND user_id = auth.uid() AND role = 'owner'
        ) AND (COALESCE(auth.role(), '') <> 'service_role') THEN
            RAISE EXCEPTION 'Privilege escalation blocked: Only workspace owners can assign or change member roles'
                USING ERRCODE = '42501';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_block_member_role_escalation ON public.workspace_members;
CREATE TRIGGER trg_block_member_role_escalation
    BEFORE INSERT OR UPDATE ON public.workspace_members
    FOR EACH ROW EXECUTE FUNCTION public.trg_guard_member_role_escalation();

-- ----------------------------------------------------------------------------
-- 7. Drop lingering permissive RLS policies & lock secret/audit tables
-- ----------------------------------------------------------------------------
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'api_keys') THEN
        DROP POLICY IF EXISTS "api_keys_workspace_isolation" ON public.api_keys;
    END IF;
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'workspace_settings') THEN
        DROP POLICY IF EXISTS workspace_settings_select ON public.workspace_settings;
        DROP POLICY IF EXISTS workspace_settings_modify ON public.workspace_settings;
    END IF;
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'workspace_invites') THEN
        DROP POLICY IF EXISTS workspace_invites_select ON public.workspace_invites;
        DROP POLICY IF EXISTS workspace_invites_admin ON public.workspace_invites;
    END IF;
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'email_sender_inboxes') THEN
        DROP POLICY IF EXISTS email_sender_inboxes_tenant_isolation ON public.email_sender_inboxes;
        REVOKE ALL ON TABLE public.email_sender_inboxes FROM PUBLIC, anon, authenticated;
    END IF;
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'workspace_audit_logs') THEN
        DROP POLICY IF EXISTS "Members can insert workspace audit logs" ON public.workspace_audit_logs;
        DROP POLICY IF EXISTS tenant_member_read_workspace_audit_logs ON public.workspace_audit_logs;
    END IF;
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'proxies') THEN
        DROP POLICY IF EXISTS "proxies_system_read_policy" ON public.proxies;
        CREATE POLICY "proxies_system_read_policy" ON public.proxies
            FOR SELECT TO authenticated
            USING (workspace_id IS NULL);
    END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 8. Enable RLS on tables missing RLS in ordered migrations
-- ----------------------------------------------------------------------------
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'warmup_swarm_exchanges') THEN
        ALTER TABLE public.warmup_swarm_exchanges ENABLE ROW LEVEL SECURITY;
        REVOKE ALL ON TABLE public.warmup_swarm_exchanges FROM PUBLIC, anon, authenticated;
        DROP POLICY IF EXISTS warmup_swarm_exchanges_service_role ON public.warmup_swarm_exchanges;
        CREATE POLICY warmup_swarm_exchanges_service_role ON public.warmup_swarm_exchanges
            FOR ALL TO service_role USING (true) WITH CHECK (true);
        DROP POLICY IF EXISTS warmup_swarm_exchanges_tenant_read ON public.warmup_swarm_exchanges;
        CREATE POLICY warmup_swarm_exchanges_tenant_read ON public.warmup_swarm_exchanges
            FOR SELECT TO authenticated USING (workspace_id IN (SELECT public.my_workspace_ids()));
    END IF;

    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'gdpr_deletion_requests') THEN
        ALTER TABLE public.gdpr_deletion_requests ENABLE ROW LEVEL SECURITY;
        REVOKE ALL ON TABLE public.gdpr_deletion_requests FROM PUBLIC, anon, authenticated;
        DROP POLICY IF EXISTS gdpr_deletion_requests_service_role ON public.gdpr_deletion_requests;
        CREATE POLICY gdpr_deletion_requests_service_role ON public.gdpr_deletion_requests
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;

    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'daily_workspace_stats') THEN
        ALTER TABLE public.daily_workspace_stats ENABLE ROW LEVEL SECURITY;
        REVOKE ALL ON TABLE public.daily_workspace_stats FROM PUBLIC, anon, authenticated;
        DROP POLICY IF EXISTS daily_workspace_stats_service_role ON public.daily_workspace_stats;
        CREATE POLICY daily_workspace_stats_service_role ON public.daily_workspace_stats
            FOR ALL TO service_role USING (true) WITH CHECK (true);
        DROP POLICY IF EXISTS daily_workspace_stats_tenant_read ON public.daily_workspace_stats;
        CREATE POLICY daily_workspace_stats_tenant_read ON public.daily_workspace_stats
            FOR SELECT TO authenticated USING (workspace_id IN (SELECT public.my_workspace_ids()));
    END IF;

    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'daily_rollup_log') THEN
        ALTER TABLE public.daily_rollup_log ENABLE ROW LEVEL SECURITY;
        REVOKE ALL ON TABLE public.daily_rollup_log FROM PUBLIC, anon, authenticated;
        DROP POLICY IF EXISTS daily_rollup_log_service_role ON public.daily_rollup_log;
        CREATE POLICY daily_rollup_log_service_role ON public.daily_rollup_log
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;

    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'location_timezone_cache') THEN
        ALTER TABLE public.location_timezone_cache ENABLE ROW LEVEL SECURITY;
        REVOKE ALL ON TABLE public.location_timezone_cache FROM PUBLIC, anon, authenticated;
        DROP POLICY IF EXISTS location_timezone_cache_service_role ON public.location_timezone_cache;
        CREATE POLICY location_timezone_cache_service_role ON public.location_timezone_cache
            FOR ALL TO service_role USING (true) WITH CHECK (true);
    END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 9. Pin pg_temp search_path & REVOKE PUBLIC/anon on surviving SECURITY DEFINER RPCs
-- ----------------------------------------------------------------------------
DO $$
DECLARE
    fn_sig TEXT;
    sigs TEXT[] := ARRAY[
        'public.record_bayesian_icp_outcome(uuid, text, text)',
        'public.create_campaign_atomic(uuid, text, jsonb, jsonb, jsonb, jsonb)',
        'public.enroll_leads_chunk_atomic(uuid, uuid, uuid[], uuid[])',
        'public.cleanup_vault_secret()',
        'public.cleanup_proxy_vault_secret()',
        'public.get_credit_cost(text)',
        'public.trg_seed_workspace_credits_before()',
        'public.get_user_id_by_email(text)',
        'public.is_agency_admin_or_owner(uuid, uuid)',
        'public.is_workspace_member(uuid)',
        'public.is_workspace_member(uuid, uuid)',
        'public.my_workspace_ids()',
        'public.dequeue_due_leads(integer, uuid[], integer)',
        'public.recover_stale_leases(integer)',
        'public.advance_reply_waiting_leads(uuid, uuid)'
    ];
BEGIN
    FOREACH fn_sig IN ARRAY sigs LOOP
        BEGIN
            EXECUTE format('ALTER FUNCTION %s SET search_path = public, pg_temp', fn_sig);
            EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon', fn_sig);
        EXCEPTION WHEN undefined_function THEN
            NULL;
        END;
    END LOOP;
END $$;

COMMIT;
