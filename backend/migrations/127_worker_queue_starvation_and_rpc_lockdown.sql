-- ============================================================================
-- Migration 127: Eliminate CTE Window Starvation in dequeue_due_leads_v2
--                & Revoke Authenticated/Public Access to Queue & Lock RPCs
-- ============================================================================
-- Remediates:
--   - FLAW-WK-01: Eliminates horizontal worker starvation caused by pre-locking
--                 ROW_NUMBER() window CTEs in dequeue_due_leads_v2.
--   - FLAW-WK-02: Revokes PUBLIC/anon/authenticated EXECUTE privileges from
--                 dequeue_due_leads_v2, try_acquire_distributed_lock,
--                 release_distributed_lock, and claim_processing_jobs; locks
--                 public.processing_locks table strictly to service_role.
--   - CWE-426:    Enforces SET search_path = public, pg_temp on all SECURITY
--                 DEFINER worker queue and lock RPCs.

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Lock-Aware Per-Campaign Fair Dequeue (Zero CTE Window Starvation)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.dequeue_due_leads_v2(
    p_batch_size INT DEFAULT 500,
    p_max_per_campaign INT DEFAULT 10,
    p_lease_seconds INT DEFAULT 300
) RETURNS SETOF public.campaign_execution_states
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
    -- Sovereign Paranoia Layer 4: Iterate active campaigns with due work and
    -- apply FOR UPDATE OF ces SKIP LOCKED per campaign so concurrent workers
    -- immediately claim rows 11..20, 21..30, etc. with ZERO starvation and
    -- ZERO PostgreSQL 0A000 window-function locking errors.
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

-- ----------------------------------------------------------------------------
-- 2. Harden Distributed Workspace Locks (service_role ONLY + RLS on table)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.processing_locks (
    lock_name TEXT PRIMARY KEY,
    locked_until TIMESTAMPTZ NOT NULL DEFAULT '1970-01-01 00:00:00+00'
);

ALTER TABLE public.processing_locks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.processing_locks FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS processing_locks_service_role_only ON public.processing_locks;
REVOKE ALL ON TABLE public.processing_locks FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.processing_locks TO service_role;

CREATE POLICY processing_locks_service_role_only ON public.processing_locks
    FOR ALL
    TO service_role
    USING (true)
    WITH CHECK (true);

CREATE OR REPLACE FUNCTION public.try_acquire_distributed_lock(
    p_lock_name TEXT,
    p_ttl_seconds INT DEFAULT 60
) RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_acquired BOOLEAN := FALSE;
    v_ttl INT := GREATEST(1, LEAST(COALESCE(p_ttl_seconds, 60), 86400));
BEGIN
    IF p_lock_name IS NULL OR length(trim(p_lock_name)) = 0 THEN
        RETURN FALSE;
    END IF;

    INSERT INTO public.processing_locks (lock_name, locked_until)
    VALUES (trim(p_lock_name), now() + make_interval(secs => v_ttl))
    ON CONFLICT (lock_name) DO UPDATE
    SET locked_until = now() + make_interval(secs => v_ttl)
    WHERE public.processing_locks.locked_until <= now()
    RETURNING true INTO v_acquired;

    RETURN COALESCE(v_acquired, false);
END;
$$;

CREATE OR REPLACE FUNCTION public.release_distributed_lock(
    p_lock_name TEXT
) RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
    IF p_lock_name IS NULL OR length(trim(p_lock_name)) = 0 THEN
        RETURN;
    END IF;

    UPDATE public.processing_locks
    SET locked_until = '1970-01-01 00:00:00+00'
    WHERE lock_name = trim(p_lock_name);
END;
$$;

REVOKE ALL ON FUNCTION public.try_acquire_distributed_lock(TEXT, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.try_acquire_distributed_lock(TEXT, INT) TO service_role;

REVOKE ALL ON FUNCTION public.release_distributed_lock(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.release_distributed_lock(TEXT) TO service_role;

-- ----------------------------------------------------------------------------
-- 3. Harden claim_processing_jobs (service_role ONLY + search_path + bounds)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.claim_processing_jobs(claim_limit INT)
RETURNS TABLE (
    id UUID,
    workspace_id UUID,
    asset_id UUID,
    job_type TEXT,
    payload JSONB,
    status TEXT,
    created_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_limit INT := GREATEST(1, LEAST(COALESCE(claim_limit, 10), 1000));
BEGIN
    RETURN QUERY
    WITH claimed AS (
        SELECT pj.id
        FROM public.processing_jobs pj
        WHERE pj.status = 'pending'
        ORDER BY pj.created_at ASC
        LIMIT v_limit
        FOR UPDATE SKIP LOCKED
    )
    UPDATE public.processing_jobs pj_upd
    SET status = 'running',
        updated_at = NOW()
    FROM claimed c
    WHERE pj_upd.id = c.id
    RETURNING
        pj_upd.id,
        pj_upd.workspace_id,
        pj_upd.asset_id,
        pj_upd.job_type,
        pj_upd.payload,
        pj_upd.status,
        pj_upd.created_at,
        pj_upd.updated_at;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_processing_jobs(INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_processing_jobs(INT) TO service_role;

COMMIT;
