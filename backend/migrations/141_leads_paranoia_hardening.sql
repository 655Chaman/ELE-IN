-- ============================================================================
-- Migration 141: Leads Paranoia Hardening (Tenant Isolation & Atomic RPC)
-- Safe, idempotent migration.
-- ============================================================================

-- Ensure bulk_import_leads_atomic verifies p_list_id belongs to p_workspace_id
-- and scopes UPDATEs strictly by workspace_id.
DROP FUNCTION IF EXISTS public.bulk_import_leads_atomic(UUID, UUID, JSONB, TEXT, TEXT);

CREATE OR REPLACE FUNCTION public.bulk_import_leads_atomic(
    p_workspace_id UUID,
    p_list_id UUID,
    p_leads JSONB,
    p_location TEXT DEFAULT NULL,
    p_timezone TEXT DEFAULT 'UTC'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_item JSONB;
    v_lead_id UUID;
    v_inserted INTEGER := 0;
    v_updated INTEGER := 0;
    v_email TEXT;
    v_linkedin TEXT;
BEGIN
    -- Layer 1 Paranoia: Advisory transaction lock on list to serialize concurrent ingestions
    PERFORM pg_advisory_xact_lock(hashtext(p_list_id::text));

    IF NOT EXISTS (
        SELECT 1 FROM public.lead_lists
        WHERE id = p_list_id AND workspace_id = p_workspace_id
    ) THEN
        RAISE EXCEPTION 'Lead list % not found for workspace %', p_list_id, p_workspace_id
            USING ERRCODE = '42501';
    END IF;

    FOR v_item IN SELECT * FROM jsonb_array_elements(COALESCE(p_leads, '[]'::jsonb))
    LOOP
        v_email := NULLIF(LOWER(TRIM(v_item->>'email')), '');
        v_linkedin := NULLIF(LOWER(TRIM(v_item->>'linkedin_url')), '');
        v_lead_id := NULL;

        IF v_linkedin IS NOT NULL THEN
            SELECT id INTO v_lead_id FROM public.leads
            WHERE workspace_id = p_workspace_id AND LOWER(TRIM(linkedin_url)) = v_linkedin
            LIMIT 1;
        END IF;

        IF v_lead_id IS NULL AND v_email IS NOT NULL THEN
            SELECT id INTO v_lead_id FROM public.leads
            WHERE workspace_id = p_workspace_id AND LOWER(TRIM(email)) = v_email
            LIMIT 1;
        END IF;

        IF v_lead_id IS NOT NULL THEN
            UPDATE public.leads SET
                first_name = COALESCE(NULLIF(v_item->>'first_name', ''), first_name),
                last_name = COALESCE(NULLIF(v_item->>'last_name', ''), last_name),
                company_name = COALESCE(NULLIF(v_item->>'company_name', ''), company_name),
                job_title = COALESCE(NULLIF(v_item->>'job_title', ''), job_title),
                location = COALESCE(NULLIF(v_item->>'location', ''), NULLIF(p_location, ''), location),
                email = COALESCE(v_email, email),
                phone = COALESCE(NULLIF(v_item->>'phone', ''), phone),
                domain = COALESCE(NULLIF(v_item->>'domain', ''), domain),
                timezone = COALESCE(NULLIF(v_item->>'timezone', ''), timezone, p_timezone),
                is_open_profile = COALESCE((v_item->>'is_open_profile')::boolean, is_open_profile),
                quarantine_reason = COALESCE(NULLIF(v_item->>'quarantine_reason', ''), quarantine_reason),
                email_classification = COALESCE(NULLIF(v_item->>'email_classification', ''), email_classification),
                is_role_based = COALESCE((v_item->>'is_role_based')::boolean, is_role_based),
                is_disposable = COALESCE((v_item->>'is_disposable')::boolean, is_disposable),
                deliverability_risk = COALESCE(NULLIF(v_item->>'deliverability_risk', ''), deliverability_risk),
                metadata = CASE
                    WHEN v_item ? 'metadata' AND jsonb_typeof(v_item->'metadata') = 'object'
                    THEN COALESCE(metadata, '{}'::jsonb) || (v_item->'metadata')
                    ELSE metadata
                END,
                updated_at = NOW()
            WHERE id = v_lead_id AND workspace_id = p_workspace_id;
            v_updated := v_updated + 1;
        ELSE
            v_lead_id := gen_random_uuid();
            INSERT INTO public.leads (
                id, workspace_id, first_name, last_name, linkedin_url, company_name, email,
                phone, domain, job_title, location, timezone, is_open_profile,
                quarantine_reason, email_classification, is_role_based, is_disposable, deliverability_risk,
                metadata, status
            ) VALUES (
                v_lead_id, p_workspace_id,
                v_item->>'first_name', v_item->>'last_name', v_linkedin, v_item->>'company_name',
                v_email, NULLIF(v_item->>'phone', ''), v_item->>'domain', v_item->>'job_title',
                COALESCE(NULLIF(v_item->>'location', ''), p_location),
                COALESCE(v_item->>'timezone', p_timezone),
                COALESCE((v_item->>'is_open_profile')::boolean, false),
                v_item->>'quarantine_reason',
                COALESCE(v_item->>'email_classification', 'CORPORATE'),
                COALESCE((v_item->>'is_role_based')::boolean, false),
                COALESCE((v_item->>'is_disposable')::boolean, false),
                COALESCE(v_item->>'deliverability_risk', 'SAFE'),
                COALESCE(v_item->'metadata', '{}'::jsonb),
                COALESCE(v_item->>'status', 'extracted')
            );
            v_inserted := v_inserted + 1;
        END IF;

        BEGIN
            INSERT INTO public.list_members (id, workspace_id, list_id, opportunity_id)
            VALUES (gen_random_uuid(), p_workspace_id, p_list_id, v_lead_id)
            ON CONFLICT (list_id, opportunity_id) DO NOTHING;
        EXCEPTION WHEN SQLSTATE 'U0001' THEN
            NULL;
        END;
    END LOOP;

    UPDATE public.lead_lists
    SET row_count = (
            SELECT COUNT(*) FROM public.list_members
            WHERE list_id = p_list_id AND workspace_id = p_workspace_id
        ),
        updated_at = NOW()
    WHERE id = p_list_id AND workspace_id = p_workspace_id;

    RETURN jsonb_build_object(
        'success', true,
        'inserted_count', v_inserted,
        'updated_count', v_updated,
        'total_processed', v_inserted + v_updated
    );
END;
$$;
