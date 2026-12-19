-- Migration 128: Unify daily action counters and resolve try_consume_daily_action overload
-- Sovereign Paranoia Architecture: Eliminates table drift, drops conflicting overloads,
-- ensures atomic lock-free increment under rate limit, and enforces search_path isolation.

BEGIN;

-- 1. Ensure canonical table public.account_daily_action_counts exists with full integrity constraints
CREATE TABLE IF NOT EXISTS public.account_daily_action_counts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    account_id UUID NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
    action_type TEXT NOT NULL,
    usage_date DATE NOT NULL DEFAULT CURRENT_DATE,
    count INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT uq_account_daily_action_counts UNIQUE (account_id, action_type, usage_date)
);

CREATE INDEX IF NOT EXISTS idx_adac_account_usage_date 
    ON public.account_daily_action_counts (account_id, usage_date);

CREATE INDEX IF NOT EXISTS idx_adac_account_action_usage 
    ON public.account_daily_action_counts (account_id, action_type, usage_date);

-- 2. Migrate legacy data from drifting account_daily_action_counters if it exists, then drop it
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.tables 
        WHERE table_schema = 'public' AND table_name = 'account_daily_action_counters'
    ) THEN
        INSERT INTO public.account_daily_action_counts (account_id, action_type, usage_date, count)
        SELECT account_id, action_type, counter_date, count
        FROM public.account_daily_action_counters
        ON CONFLICT (account_id, action_type, usage_date)
        DO UPDATE SET count = GREATEST(public.account_daily_action_counts.count, EXCLUDED.count);

        DROP TABLE public.account_daily_action_counters CASCADE;
    END IF;
END $$;

-- 3. Drop all previous conflicting overloads of try_consume_daily_action
DROP FUNCTION IF EXISTS public.try_consume_daily_action(UUID, TEXT);
DROP FUNCTION IF EXISTS public.try_consume_daily_action(UUID, TEXT, DATE);
DROP FUNCTION IF EXISTS public.try_consume_daily_action(UUID, TEXT, INTEGER);
DROP FUNCTION IF EXISTS public.try_consume_daily_action(UUID, TEXT, DATE, INTEGER);

-- 4. Create the unified, authoritative try_consume_daily_action function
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
BEGIN
    v_date := COALESCE(p_usage_date, CURRENT_DATE);
    
    -- Determine effective limit:
    -- If p_daily_limit is explicitly passed as positive integer, use it;
    -- otherwise lookup get_account_action_limit(p_account_id, p_action_type).
    IF p_daily_limit IS NOT NULL AND p_daily_limit > 0 THEN
        v_limit := p_daily_limit;
    ELSE
        BEGIN
            v_limit := public.get_account_action_limit(p_account_id, p_action_type);
        EXCEPTION WHEN undefined_function THEN
            v_limit := 20; -- Safe fallback if get_account_action_limit not yet defined
        END;
    END IF;

    -- Paranoia Layer 0: Fail-closed if limit is null, zero, or negative
    IF v_limit IS NULL OR v_limit <= 0 THEN
        RETURN FALSE;
    END IF;

    -- Step 1: Ensure row exists (starts at 0)
    INSERT INTO public.account_daily_action_counts (account_id, action_type, usage_date, count)
    VALUES (p_account_id, p_action_type, v_date, 0)
    ON CONFLICT (account_id, action_type, usage_date) DO NOTHING;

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

-- 5. Drop and recreate release_consumed_daily_action with search_path protection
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
    v_date DATE;
BEGIN
    v_date := COALESCE(p_usage_date, CURRENT_DATE);
    UPDATE public.account_daily_action_counts
    SET count = GREATEST(0, count - 1)
    WHERE account_id = p_account_id
      AND action_type = p_action_type
      AND usage_date = v_date;
    RETURN TRUE;
END;
$$;

-- 6. Lock down permissions
REVOKE EXECUTE ON FUNCTION public.try_consume_daily_action(UUID, TEXT, DATE, INTEGER) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.try_consume_daily_action(UUID, TEXT, DATE, INTEGER) TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.release_consumed_daily_action(UUID, TEXT, DATE) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.release_consumed_daily_action(UUID, TEXT, DATE) TO authenticated, service_role;

-- 7. RLS on account_daily_action_counts
ALTER TABLE public.account_daily_action_counts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS account_daily_action_counts_service_role ON public.account_daily_action_counts;
CREATE POLICY account_daily_action_counts_service_role ON public.account_daily_action_counts
    FOR ALL
    TO service_role
    USING (true)
    WITH CHECK (true);

DROP POLICY IF EXISTS account_daily_action_counts_tenant_isolation ON public.account_daily_action_counts;
CREATE POLICY account_daily_action_counts_tenant_isolation ON public.account_daily_action_counts
    FOR ALL
    TO authenticated
    USING (
        account_id IN (
            SELECT id FROM public.accounts 
            WHERE workspace_id IN (SELECT public.my_workspace_ids())
        )
    )
    WITH CHECK (
        account_id IN (
            SELECT id FROM public.accounts 
            WHERE workspace_id IN (SELECT public.my_workspace_ids())
        )
    );

COMMIT;
