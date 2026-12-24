-- ====================================================================
-- Migration 148: Secure Public Waitlist Submit RPC
-- ====================================================================
-- Problem:
--   Migration 139 locked public.waitlist to service_role only (dropping
--   both SELECT and INSERT policies for anon/authenticated) to stop
--   public PII scraping and unlimited referral-score inflation.
--   Because https://ele-in.com is hosted statically on GitHub Pages
--   (no /api/waitlist backend), every browser signup started failing
--   with HTTP 401 (42501) and silently falling back to localStorage.
--
-- Fix:
--   Keep public.waitlist 100% locked to service_role (zero anon SELECT,
--   INSERT, UPDATE, or DELETE). Expose one narrow SECURITY DEFINER RPC
--   `public.submit_waitlist_entry(...)` that:
--     1. Validates & normalizes email, name, URLs, and field lengths.
--     2. Computes work-email status & priority_score server-side.
--     3. Handles duplicate emails atomically without exposing existing PII
--        (returns only caller's email, referral_code, and counts).
--     4. Validates & credits non-self referrals atomically inside the tx
--        (only on brand-new inserts, never on duplicate re-submissions).
--     5. Uses built-in gen_random_uuid() for ELE-XXXXXXXX codes (zero
--        external extension dependency).
-- ====================================================================

BEGIN;

-- Ensure table stays locked strictly to service_role
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = 'waitlist'
    ) THEN
        ALTER TABLE public.waitlist ENABLE ROW LEVEL SECURITY;
        DROP POLICY IF EXISTS "Allow public read own waitlist entry" ON public.waitlist;
        DROP POLICY IF EXISTS "Allow public insert into waitlist" ON public.waitlist;
        DROP POLICY IF EXISTS waitlist_service_role_all ON public.waitlist;
        CREATE POLICY waitlist_service_role_all ON public.waitlist
            FOR ALL TO service_role
            USING (true)
            WITH CHECK (true);
    END IF;
END $$;

-- Drop previous signature if re-running
DROP FUNCTION IF EXISTS public.submit_waitlist_entry(
    TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT
);

CREATE OR REPLACE FUNCTION public.submit_waitlist_entry(
    p_email TEXT,
    p_full_name TEXT,
    p_company TEXT DEFAULT NULL,
    p_role TEXT DEFAULT NULL,
    p_linkedin_url TEXT DEFAULT NULL,
    p_team_size TEXT DEFAULT NULL,
    p_monthly_outbound_volume TEXT DEFAULT NULL,
    p_primary_channel TEXT DEFAULT NULL,
    p_referred_by_code TEXT DEFAULT NULL,
    p_utm_source TEXT DEFAULT NULL,
    p_utm_medium TEXT DEFAULT NULL,
    p_utm_campaign TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_email TEXT;
    v_domain TEXT;
    v_full_name TEXT;
    v_company TEXT;
    v_role TEXT;
    v_linkedin_url TEXT;
    v_team_size TEXT;
    v_volume TEXT;
    v_channel TEXT;
    v_ref_by TEXT;
    v_utm_source TEXT;
    v_utm_medium TEXT;
    v_utm_campaign TEXT;
    v_is_business BOOLEAN;
    v_priority_score INTEGER;
    v_new_code TEXT;
    v_existing RECORD;
    v_inserted RECORD;
    v_did_insert BOOLEAN := FALSE;
    v_referrer_id UUID;
    v_attempt INTEGER := 0;
    v_discount JSONB := jsonb_build_object(
        'code', 'EARLY30',
        'percent', 30,
        'duration_months', 12,
        'duration_label', 'Entire 1st Year (12 Months)',
        'description', '30% off all monthly and annual plans for your first 12 months.'
    );
    v_free_domains CONSTANT TEXT[] := ARRAY[
        'gmail.com', 'googlemail.com', 'yahoo.com', 'yahoo.co.uk', 'yahoo.co.in',
        'hotmail.com', 'hotmail.co.uk', 'outlook.com', 'live.com', 'msn.com',
        'icloud.com', 'me.com', 'mac.com', 'proton.me', 'protonmail.com',
        'mail.com', 'aol.com', 'zoho.com', 'yandex.com', 'gmx.com', 'gmx.net',
        'fastmail.com', 'tutanota.com', 'inbox.com'
    ];
BEGIN
    -- 1. Normalize and validate required fields
    v_email := LOWER(BTRIM(COALESCE(p_email, '')));
    IF v_email = '' OR LENGTH(v_email) > 254 OR v_email !~ '^[a-z0-9_.+-]+@[a-z0-9-]+(\.[a-z0-9-]+)+$' THEN
        RAISE EXCEPTION 'A valid email address is required.' USING ERRCODE = '22023';
    END IF;

    v_full_name := BTRIM(REGEXP_REPLACE(COALESCE(p_full_name, ''), E'[\\x00-\\x1F\\x7F]', '', 'g'));
    IF v_full_name = '' THEN
        RAISE EXCEPTION 'Full name is required.' USING ERRCODE = '22023';
    END IF;
    v_full_name := LEFT(v_full_name, 120);

    -- 2. Validate & cap optional fields
    v_company := NULLIF(LEFT(BTRIM(REGEXP_REPLACE(COALESCE(p_company, ''), E'[\\x00-\\x1F\\x7F]', '', 'g')), 120), '');
    v_role := NULLIF(LEFT(BTRIM(REGEXP_REPLACE(COALESCE(p_role, ''), E'[\\x00-\\x1F\\x7F]', '', 'g')), 100), '');
    v_team_size := NULLIF(LEFT(BTRIM(COALESCE(p_team_size, '')), 50), '');
    v_volume := NULLIF(LEFT(BTRIM(COALESCE(p_monthly_outbound_volume, '')), 50), '');
    v_channel := NULLIF(LEFT(BTRIM(COALESCE(p_primary_channel, '')), 80), '');
    v_ref_by := NULLIF(UPPER(LEFT(BTRIM(COALESCE(p_referred_by_code, '')), 30)), '');
    v_utm_source := NULLIF(LEFT(BTRIM(COALESCE(p_utm_source, '')), 100), '');
    v_utm_medium := NULLIF(LEFT(BTRIM(COALESCE(p_utm_medium, '')), 100), '');
    v_utm_campaign := NULLIF(LEFT(BTRIM(COALESCE(p_utm_campaign, '')), 100), '');

    v_linkedin_url := NULLIF(BTRIM(REGEXP_REPLACE(COALESCE(p_linkedin_url, ''), E'[\\x00-\\x1F\\x7F]', '', 'g')), '');
    IF v_linkedin_url IS NOT NULL THEN
        IF v_linkedin_url ~* '^(https?://)' THEN
            v_linkedin_url := LEFT(v_linkedin_url, 250);
        ELSIF v_linkedin_url ~* '^[a-z][a-z0-9+.-]*:' OR v_linkedin_url LIKE '//%' THEN
            RAISE EXCEPTION 'Invalid LinkedIn URL: only http:// and https:// URLs are permitted.' USING ERRCODE = '22023';
        ELSE
            v_linkedin_url := LEFT('https://' || v_linkedin_url, 250);
        END IF;
    END IF;

    -- 3. Server-side work-email classification (cannot be spoofed by client)
    v_domain := SPLIT_PART(v_email, '@', 2);
    v_is_business := (v_domain <> '' AND NOT (v_domain = ANY(v_free_domains)));
    v_priority_score := CASE WHEN v_is_business THEN 5 ELSE 0 END;

    -- 4. Existing-registration fast path (returns zero other-user PII)
    SELECT email, referral_code, referrals_count, priority_score
    INTO v_existing
    FROM public.waitlist
    WHERE email = v_email
    LIMIT 1;

    IF FOUND THEN
        RETURN jsonb_build_object(
            'status', 'already_registered',
            'message', 'You are already on the waitlist.',
            'email', v_existing.email,
            'full_name', '',
            'is_business_customer', v_is_business,
            'position', 0,
            'referral_code', v_existing.referral_code,
            'referrals_count', COALESCE(v_existing.referrals_count, 0),
            'priority_score', COALESCE(v_existing.priority_score, 0),
            'discount', v_discount,
            'is_new', FALSE
        );
    END IF;

    -- 5. Resolve valid referrer (only credited after confirmed new insert)
    IF v_ref_by IS NOT NULL THEN
        SELECT id INTO v_referrer_id
        FROM public.waitlist
        WHERE referral_code = v_ref_by
        LIMIT 1;
        IF v_referrer_id IS NULL THEN
            v_ref_by := NULL;
        END IF;
    END IF;

    -- 6. Generate unique ELE-XXXXXXXX code & insert atomically
    LOOP
        v_attempt := v_attempt + 1;
        v_new_code := 'ELE-' || UPPER(SUBSTRING(REPLACE(gen_random_uuid()::TEXT, '-', ''), 1, 8));

        BEGIN
            INSERT INTO public.waitlist (
                email,
                full_name,
                company,
                role,
                linkedin_url,
                team_size,
                monthly_outbound_volume,
                primary_channel,
                referral_code,
                referred_by_code,
                referrals_count,
                priority_score,
                status,
                discount_code,
                discount_percent,
                discount_duration,
                utm_source,
                utm_medium,
                utm_campaign
            )
            VALUES (
                v_email,
                v_full_name,
                v_company,
                v_role,
                v_linkedin_url,
                v_team_size,
                v_volume,
                v_channel,
                v_new_code,
                CASE WHEN v_ref_by IS NOT NULL AND v_ref_by <> v_new_code THEN v_ref_by ELSE NULL END,
                0,
                v_priority_score,
                'pending',
                'EARLY30',
                30,
                'first_year',
                COALESCE(v_utm_source, 'website'),
                v_utm_medium,
                v_utm_campaign
            )
            ON CONFLICT (email) DO NOTHING
            RETURNING * INTO v_inserted;
            v_did_insert := FOUND;

            EXIT;
        EXCEPTION
            WHEN unique_violation THEN
                IF v_attempt >= 5 THEN
                    RAISE;
                END IF;
        END;
    END LOOP;

    -- Handle concurrent duplicate signup race
    IF NOT v_did_insert THEN
        SELECT email, referral_code, referrals_count, priority_score
        INTO v_existing
        FROM public.waitlist
        WHERE email = v_email
        LIMIT 1;

        RETURN jsonb_build_object(
            'status', 'already_registered',
            'message', 'You are already on the waitlist.',
            'email', COALESCE(v_existing.email, v_email),
            'full_name', '',
            'is_business_customer', v_is_business,
            'position', 0,
            'referral_code', COALESCE(v_existing.referral_code, ''),
            'referrals_count', COALESCE(v_existing.referrals_count, 0),
            'priority_score', COALESCE(v_existing.priority_score, 0),
            'discount', v_discount,
            'is_new', FALSE
        );
    END IF;

    -- 7. Credit verified non-self referrer atomically
    IF v_referrer_id IS NOT NULL AND v_referrer_id <> v_inserted.id THEN
        UPDATE public.waitlist
        SET
            referrals_count = referrals_count + 1,
            priority_score = priority_score + 10,
            updated_at = timezone('utc'::text, now())
        WHERE id = v_referrer_id;
    END IF;

    RETURN jsonb_build_object(
        'status', 'success',
        'message', 'You are on the waitlist.',
        'email', v_inserted.email,
        'full_name', v_inserted.full_name,
        'company', v_inserted.company,
        'is_business_customer', v_is_business,
        'position', 0,
        'referral_code', v_inserted.referral_code,
        'referrals_count', 0,
        'priority_score', v_inserted.priority_score,
        'discount', v_discount,
        'is_new', TRUE
    );
END;
$$;

REVOKE ALL ON FUNCTION public.submit_waitlist_entry(
    TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.submit_waitlist_entry(
    TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT
) TO anon, authenticated, service_role;

-- Keep increment_waitlist_referral restricted to service_role
REVOKE ALL ON FUNCTION public.increment_waitlist_referral(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_waitlist_referral(TEXT) TO service_role;

COMMIT;
