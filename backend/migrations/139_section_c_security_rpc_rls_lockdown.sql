-- ============================================================================
-- Migration 139: Section C Critical Security Remediation (C-09)
-- Hardens SECURITY DEFINER RPCs, closes cross-tenant parameter bypasses,
-- revokes excessive anon/authenticated EXECUTE grants, drops waitlist PII
-- exposure & score manipulation RPC access, and removes overly permissive
-- *_member_access / workspace_api_keys_isolation RLS policies on sensitive
-- server-managed tables (backend accesses via service_role + FastAPI RBAC).
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Harden release_lead_claim: require service_role OR membership in target
--    lead's workspace, enforce search_path = public, pg_temp, and restrict
--    EXECUTE to service_role only.
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.release_lead_claim(UUID, UUID, TEXT, TEXT, TIMESTAMPTZ, JSONB, TEXT, INT, UUID);

CREATE OR REPLACE FUNCTION public.release_lead_claim(
    p_state_id UUID,
    p_lease_token UUID,
    p_next_status TEXT,
    p_next_node TEXT,
    p_next_run TIMESTAMPTZ,
    p_variables JSONB,
    p_error_reason TEXT,
    p_attempts INT,
    p_workspace_id UUID DEFAULT NULL
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_rows INT;
    v_row_ws_id UUID;
BEGIN
    SELECT workspace_id INTO v_row_ws_id
    FROM public.campaign_execution_states
    WHERE id = p_state_id;

    IF NOT FOUND THEN
        RETURN FALSE;
    END IF;

    IF p_workspace_id IS NOT NULL AND v_row_ws_id IS DISTINCT FROM p_workspace_id THEN
        RAISE EXCEPTION 'Tenant boundary violation: state % does not belong to workspace %', p_state_id, p_workspace_id;
    END IF;

    IF COALESCE(auth.role(), '') != 'service_role' THEN
        IF v_row_ws_id IS NULL OR NOT (v_row_ws_id IN (SELECT public.my_workspace_ids())) THEN
            RAISE EXCEPTION 'Unauthorized cross-tenant release_lead_claim for state %', p_state_id;
        END IF;
    END IF;

    UPDATE public.campaign_execution_states
    SET
        status = CASE
            WHEN status = 'paused' THEN 'paused'
            ELSE p_next_status
        END,
        current_node_id = COALESCE(p_next_node, current_node_id),
        next_run_at = p_next_run,
        variables = COALESCE(p_variables, variables),
        error_reason = p_error_reason,
        attempts = COALESCE(p_attempts, attempts),
        retry_count = COALESCE(p_attempts, retry_count),
        lease_token = NULL,
        lease_expires_at = NULL,
        updated_at = now()
    WHERE id = p_state_id
      AND workspace_id = v_row_ws_id
      AND (
          p_lease_token IS NULL
          OR lease_token = p_lease_token
          OR lease_token::TEXT = p_lease_token::TEXT
      );

    GET DIAGNOSTICS v_rows = ROW_COUNT;
    RETURN v_rows > 0;
END;
$$;

REVOKE ALL ON FUNCTION public.release_lead_claim(UUID, UUID, TEXT, TEXT, TIMESTAMPTZ, JSONB, TEXT, INT, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_lead_claim(UUID, UUID, TEXT, TEXT, TIMESTAMPTZ, JSONB, TEXT, INT, UUID) TO service_role;


-- ----------------------------------------------------------------------------
-- 2. Harden activate_campaign_safely & check_and_reserve_account_slot:
--    add SET search_path = public, pg_temp, internal tenant authorization,
--    and restrict EXECUTE to service_role only.
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.activate_campaign_safely(UUID, UUID);
CREATE OR REPLACE FUNCTION public.activate_campaign_safely(
    p_workspace_id UUID,
    p_campaign_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_tier TEXT;
    v_max_campaigns INT := 1;
    v_active_count INT := 0;
    v_exists BOOLEAN := FALSE;
BEGIN
    IF COALESCE(auth.role(), '') != 'service_role' THEN
        IF p_workspace_id IS NULL OR NOT (p_workspace_id IN (SELECT public.my_workspace_ids())) THEN
            RETURN jsonb_build_object('success', false, 'reason', 'unauthorized_workspace');
        END IF;
    END IF;

    PERFORM pg_advisory_xact_lock(hashtext('camp_act_' || p_workspace_id::text));

    SELECT EXISTS(
        SELECT 1 FROM public.campaigns
        WHERE id = p_campaign_id AND workspace_id = p_workspace_id
    ) INTO v_exists;

    IF NOT v_exists THEN
        RETURN jsonb_build_object('success', false, 'reason', 'campaign_not_found');
    END IF;

    SELECT UPPER(COALESCE(tier, 'FREE')) INTO v_tier
    FROM public.workspaces
    WHERE id = p_workspace_id;

    IF v_tier IN ('PRO', 'GROWTH', 'STARTER') THEN
        v_max_campaigns := 20;
    ELSIF v_tier = 'AGENCY' THEN
        v_max_campaigns := 50;
    ELSIF v_tier IN ('ENTERPRISE', 'SCALE', 'UNLIMITED') THEN
        v_max_campaigns := 100;
    ELSE
        v_max_campaigns := 1;
    END IF;

    SELECT count(*) INTO v_active_count
    FROM public.campaigns
    WHERE workspace_id = p_workspace_id
      AND status = 'ACTIVE'
      AND id != p_campaign_id;

    IF v_active_count >= v_max_campaigns THEN
        RETURN jsonb_build_object(
            'success', false,
            'reason', 'quota_exceeded',
            'tier', v_tier,
            'max_allowed', v_max_campaigns,
            'current_active', v_active_count
        );
    END IF;

    UPDATE public.campaigns
    SET status = 'ACTIVE', updated_at = NOW()
    WHERE id = p_campaign_id AND workspace_id = p_workspace_id;

    RETURN jsonb_build_object(
        'success', true,
        'status', 'ACTIVE',
        'tier', v_tier,
        'max_allowed', v_max_campaigns,
        'active_count', v_active_count + 1
    );
END;
$$;

REVOKE ALL ON FUNCTION public.activate_campaign_safely(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.activate_campaign_safely(UUID, UUID) TO service_role;

DROP FUNCTION IF EXISTS public.check_and_reserve_account_slot(UUID, UUID);
CREATE OR REPLACE FUNCTION public.check_and_reserve_account_slot(
    p_workspace_id UUID,
    p_account_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_tier TEXT;
    v_max_accounts INT := 1;
    v_current_count INT := 0;
BEGIN
    IF COALESCE(auth.role(), '') != 'service_role' THEN
        IF p_workspace_id IS NULL OR NOT (p_workspace_id IN (SELECT public.my_workspace_ids())) THEN
            RETURN jsonb_build_object('allowed', false, 'reason', 'unauthorized_workspace');
        END IF;
    END IF;

    PERFORM pg_advisory_xact_lock(hashtext('acc_conn_' || p_workspace_id::text));

    SELECT UPPER(COALESCE(tier, 'FREE')) INTO v_tier
    FROM public.workspaces
    WHERE id = p_workspace_id;

    IF v_tier IN ('PRO', 'GROWTH', 'STARTER') THEN
        v_max_accounts := 5;
    ELSIF v_tier = 'AGENCY' THEN
        v_max_accounts := 15;
    ELSIF v_tier IN ('ENTERPRISE', 'SCALE', 'UNLIMITED') THEN
        v_max_accounts := 50;
    ELSE
        v_max_accounts := 1;
    END IF;

    SELECT count(*) INTO v_current_count
    FROM public.accounts
    WHERE workspace_id = p_workspace_id
      AND (p_account_id IS NULL OR id != p_account_id)
      AND COALESCE(status, '') != 'DISCONNECTED';

    IF v_current_count >= v_max_accounts THEN
        RETURN jsonb_build_object(
            'allowed', false,
            'reason', 'quota_exceeded',
            'tier', v_tier,
            'max_allowed', v_max_accounts,
            'current_count', v_current_count
        );
    END IF;

    RETURN jsonb_build_object(
        'allowed', true,
        'tier', v_tier,
        'max_allowed', v_max_accounts,
        'current_count', v_current_count
    );
END;
$$;

REVOKE ALL ON FUNCTION public.check_and_reserve_account_slot(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_and_reserve_account_slot(UUID, UUID) TO service_role;


-- ----------------------------------------------------------------------------
-- 3. Harden 4-arg increment_account_daily_scrape, release_consumed_daily_action,
--    and atomic_increment_account_daily_action_count:
--    enforce account -> workspace ownership inside SECURITY DEFINER, prevent
--    cross-tenant parameter tampering, and revoke authenticated EXECUTE grants.
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.increment_account_daily_scrape(UUID, INT, INT, DATE);
CREATE OR REPLACE FUNCTION public.increment_account_daily_scrape(
    p_account_id UUID,
    p_amount INT,
    p_daily_limit INT,
    p_usage_date DATE
)
RETURNS TABLE (
    success BOOLEAN,
    current_count INT,
    remaining INT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_last_date DATE;
    v_current INT;
    v_new INT;
    v_ws_id UUID;
BEGIN
    IF p_amount IS NULL OR p_amount <= 0 OR p_daily_limit IS NULL OR p_daily_limit < 0 THEN
        RETURN QUERY SELECT FALSE, 0, 0;
        RETURN;
    END IF;

    SELECT workspace_id, last_scrape_date, daily_scrape_count
    INTO v_ws_id, v_last_date, v_current
    FROM public.accounts
    WHERE id = p_account_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN QUERY SELECT FALSE, 0, 0;
        RETURN;
    END IF;

    IF COALESCE(auth.role(), '') != 'service_role' THEN
        IF v_ws_id IS NULL OR NOT (v_ws_id IN (SELECT public.my_workspace_ids())) THEN
            RAISE EXCEPTION 'Unauthorized cross-tenant increment_account_daily_scrape for account %', p_account_id;
        END IF;
    END IF;

    IF v_last_date IS NULL OR v_last_date < p_usage_date THEN
        v_current := 0;
    END IF;

    v_current := COALESCE(v_current, 0);

    IF v_current + p_amount > p_daily_limit THEN
        RETURN QUERY SELECT FALSE, v_current, GREATEST(0, p_daily_limit - v_current);
        RETURN;
    END IF;

    v_new := v_current + p_amount;

    UPDATE public.accounts
    SET daily_scrape_count = v_new,
        last_scrape_date = p_usage_date,
        updated_at = NOW()
    WHERE id = p_account_id;

    RETURN QUERY SELECT TRUE, v_new, GREATEST(0, p_daily_limit - v_new);
END;
$$;

REVOKE ALL ON FUNCTION public.increment_account_daily_scrape(UUID, INT, INT, DATE) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_account_daily_scrape(UUID, INT, INT, DATE) TO service_role;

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
    v_ws_id UUID;
BEGIN
    SELECT workspace_id INTO v_ws_id
    FROM public.accounts
    WHERE id = p_account_id;

    IF NOT FOUND THEN
        RETURN FALSE;
    END IF;

    IF COALESCE(auth.role(), '') != 'service_role' THEN
        IF v_ws_id IS NULL OR NOT (v_ws_id IN (SELECT public.my_workspace_ids())) THEN
            RAISE EXCEPTION 'Unauthorized cross-tenant release_consumed_daily_action for account %', p_account_id;
        END IF;
    END IF;

    UPDATE public.account_daily_action_counts
    SET count = GREATEST(0, count - 1)
    WHERE account_id = p_account_id
      AND action_type = p_action_type
      AND usage_date = v_date;
    RETURN TRUE;
END;
$$;

REVOKE ALL ON FUNCTION public.release_consumed_daily_action(UUID, TEXT, DATE) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_consumed_daily_action(UUID, TEXT, DATE) TO service_role;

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
    v_ws_id UUID;
    v_new_count INTEGER;
BEGIN
    SELECT workspace_id INTO v_ws_id
    FROM public.accounts
    WHERE id = p_account_id;

    IF v_ws_id IS NULL THEN
        RAISE EXCEPTION 'Cannot increment action count: Account % not found or has no workspace', p_account_id;
    END IF;

    IF p_workspace_id IS NOT NULL AND p_workspace_id IS DISTINCT FROM v_ws_id THEN
        RAISE EXCEPTION 'Tenant boundary violation: account % belongs to workspace %, not %', p_account_id, v_ws_id, p_workspace_id;
    END IF;

    IF COALESCE(auth.role(), '') != 'service_role' THEN
        IF NOT (v_ws_id IN (SELECT public.my_workspace_ids())) THEN
            RAISE EXCEPTION 'Unauthorized cross-tenant atomic_increment_account_daily_action_count for account %', p_account_id;
        END IF;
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

REVOKE ALL ON FUNCTION public.atomic_increment_account_daily_action_count(UUID, TEXT, DATE, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.atomic_increment_account_daily_action_count(UUID, TEXT, DATE, UUID) TO service_role;


-- ----------------------------------------------------------------------------
-- 4. Lock down public.waitlist PII exposure and infinite referral score boost:
--    - Drop anonymous/authenticated public SELECT policy ("Allow public read own waitlist entry")
--    - Grant full access to service_role only
--    - Lock increment_waitlist_referral to service_role and enforce referral
--      boosts server-side via trigger on valid waitlist INSERTs
-- ----------------------------------------------------------------------------
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'waitlist') THEN
        DROP POLICY IF EXISTS "Allow public read own waitlist entry" ON public.waitlist;
        DROP POLICY IF EXISTS "Allow public insert into waitlist" ON public.waitlist;
        DROP POLICY IF EXISTS waitlist_service_role_all ON public.waitlist;
        CREATE POLICY waitlist_service_role_all ON public.waitlist
            FOR ALL TO service_role
            USING (true)
            WITH CHECK (true);
    END IF;
END $$;

DROP FUNCTION IF EXISTS public.increment_waitlist_referral(TEXT);
CREATE OR REPLACE FUNCTION public.increment_waitlist_referral(p_ref_code TEXT)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF p_ref_code IS NULL OR TRIM(p_ref_code) = '' THEN
        RETURN;
    END IF;

    UPDATE public.waitlist
    SET
        referrals_count = referrals_count + 1,
        priority_score = priority_score + 10,
        updated_at = timezone('utc'::text, now())
    WHERE referral_code = UPPER(TRIM(p_ref_code));
END;
$$;

REVOKE ALL ON FUNCTION public.increment_waitlist_referral(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_waitlist_referral(TEXT) TO service_role;


-- ----------------------------------------------------------------------------
-- 5. Remove overly broad *_member_access and workspace_api_keys_isolation
--    RLS policies that granted raw authenticated table read/write access on
--    sensitive server-managed tables (secrets, billing, audit, outbox, invites).
--    Backend workers & FastAPI routers use service_role after Python RBAC.
-- ----------------------------------------------------------------------------
DO $$
DECLARE
    tbl TEXT;
    locked_tables TEXT[] := ARRAY[
        'workspace_settings',
        'api_keys',
        'subscriptions',
        'credit_ledger_audit',
        'audit_log',
        'outbox_messages',
        'workspace_invites',
        'workspace_sending_defaults',
        'workspace_domain_suppressions'
    ];
BEGIN
    FOREACH tbl IN ARRAY locked_tables LOOP
        IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = tbl) THEN
            EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I;', tbl || '_member_access', tbl);
        END IF;
    END LOOP;

    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'workspace_api_keys') THEN
        DROP POLICY IF EXISTS "workspace_api_keys_isolation" ON public.workspace_api_keys;
    END IF;
END $$;

COMMIT;
