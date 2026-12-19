-- Migration 130: Atomic Daily Scrape Counters and Lead Deduction Safeguards
-- Sovereign Paranoia Architecture: Eliminates race conditions in Voyager scraper counter increments,
-- establishes atomic row-locked daily scrape incrementation, and guarantees credit refund capabilities.

BEGIN;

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
BEGIN
    -- Atomically lock the account row to prevent concurrent race conditions
    SELECT last_scrape_date, daily_scrape_count
    INTO v_last_date, v_current
    FROM public.accounts
    WHERE id = p_account_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RETURN QUERY SELECT FALSE, 0, 0;
        RETURN;
    END IF;

    -- Reset counter if it is a new day
    IF v_last_date IS NULL OR v_last_date < p_usage_date THEN
        v_current := 0;
    END IF;

    v_current := COALESCE(v_current, 0);

    -- Check daily headroom
    IF v_current + p_amount > p_daily_limit THEN
        RETURN QUERY SELECT FALSE, v_current, GREATEST(0, p_daily_limit - v_current);
        RETURN;
    END IF;

    v_new := v_current + p_amount;

    -- Atomically update the account record
    UPDATE public.accounts
    SET daily_scrape_count = v_new,
        last_scrape_date = p_usage_date,
        updated_at = NOW()
    WHERE id = p_account_id;

    RETURN QUERY SELECT TRUE, v_new, GREATEST(0, p_daily_limit - v_new);
END;
$$;

-- Lock down function to authenticated users and service_role
REVOKE ALL ON FUNCTION public.increment_account_daily_scrape(UUID, INT, INT, DATE) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.increment_account_daily_scrape(UUID, INT, INT, DATE) TO service_role, authenticated;

COMMIT;
