-- Migration 136: Knowledge Storage RLS & Bayesian ICP RPC Tenant Hardening
-- Safe, idempotent migration for workspace-scoped knowledge-files storage objects
-- and tenant-isolated record_bayesian_icp_outcome execution.

DO $$
BEGIN
    INSERT INTO storage.buckets (id, name, public)
    VALUES ('knowledge-files', 'knowledge-files', false)
    ON CONFLICT (id) DO NOTHING;

    DROP POLICY IF EXISTS knowledge_files_workspace_select ON storage.objects;
    DROP POLICY IF EXISTS knowledge_files_workspace_insert ON storage.objects;
    DROP POLICY IF EXISTS knowledge_files_workspace_update ON storage.objects;
    DROP POLICY IF EXISTS knowledge_files_workspace_delete ON storage.objects;

    CREATE POLICY knowledge_files_workspace_select ON storage.objects
        FOR SELECT TO authenticated
        USING (
            bucket_id = 'knowledge-files'
            AND split_part(name, '/', 1)::text IN (SELECT id::text FROM public.my_workspace_ids() AS id)
        );

    CREATE POLICY knowledge_files_workspace_insert ON storage.objects
        FOR INSERT TO authenticated
        WITH CHECK (
            bucket_id = 'knowledge-files'
            AND split_part(name, '/', 1)::text IN (SELECT id::text FROM public.my_workspace_ids() AS id)
        );

    CREATE POLICY knowledge_files_workspace_update ON storage.objects
        FOR UPDATE TO authenticated
        USING (
            bucket_id = 'knowledge-files'
            AND split_part(name, '/', 1)::text IN (SELECT id::text FROM public.my_workspace_ids() AS id)
        );

    CREATE POLICY knowledge_files_workspace_delete ON storage.objects
        FOR DELETE TO authenticated
        USING (
            bucket_id = 'knowledge-files'
            AND split_part(name, '/', 1)::text IN (SELECT id::text FROM public.my_workspace_ids() AS id)
        );
END $$;

DROP FUNCTION IF EXISTS public.record_bayesian_icp_outcome(UUID, TEXT, TEXT);
CREATE OR REPLACE FUNCTION public.record_bayesian_icp_outcome(
    p_workspace_id UUID,
    p_signal_name TEXT,
    p_outcome TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_alpha INT;
    v_beta INT;
    v_frozen BOOLEAN;
    v_clean_signal TEXT;
BEGIN
    IF auth.role() <> 'service_role' AND NOT (p_workspace_id::text IN (SELECT id::text FROM public.my_workspace_ids() AS id)) THEN
        RAISE EXCEPTION 'Unauthorized workspace access for record_bayesian_icp_outcome';
    END IF;

    v_clean_signal := lower(regexp_replace(coalesce(p_signal_name, ''), '[^a-zA-Z0-9_\-]', '', 'g'));
    IF v_clean_signal = '' THEN
        RETURN;
    END IF;

    SELECT prior_alpha, prior_beta, coalesce(is_frozen, false)
    INTO v_alpha, v_beta, v_frozen
    FROM public.icp_signal_weights
    WHERE workspace_id = p_workspace_id AND signal_name = v_clean_signal
    FOR UPDATE;

    IF FOUND THEN
        IF v_frozen THEN
            RETURN;
        END IF;
        IF (coalesce(v_alpha, 2) + coalesce(v_beta, 2)) >= 200 THEN
            v_alpha := greatest(2, (coalesce(v_alpha, 2) / 2));
            v_beta := greatest(2, (coalesce(v_beta, 2) / 2));
        END IF;
        UPDATE public.icp_signal_weights
        SET
            prior_alpha = coalesce(v_alpha, 2) + CASE WHEN lower(p_outcome) = 'won' THEN 1 ELSE 0 END,
            prior_beta = coalesce(v_beta, 2) + CASE WHEN lower(p_outcome) = 'lost' THEN 1 ELSE 0 END,
            updated_at = now()
        WHERE workspace_id = p_workspace_id AND signal_name = v_clean_signal;
    ELSE
        INSERT INTO public.icp_signal_weights (workspace_id, signal_name, prior_alpha, prior_beta)
        VALUES (
            p_workspace_id,
            v_clean_signal,
            CASE WHEN lower(p_outcome) = 'won' THEN 3 ELSE 2 END,
            CASE WHEN lower(p_outcome) = 'lost' THEN 3 ELSE 2 END
        )
        ON CONFLICT (workspace_id, signal_name) DO UPDATE
        SET
            prior_alpha = public.icp_signal_weights.prior_alpha + CASE WHEN lower(p_outcome) = 'won' THEN 1 ELSE 0 END,
            prior_beta = public.icp_signal_weights.prior_beta + CASE WHEN lower(p_outcome) = 'lost' THEN 1 ELSE 0 END,
            updated_at = now()
        WHERE coalesce(public.icp_signal_weights.is_frozen, false) = false;
    END IF;
END;
$$;
