-- ============================================================================
-- Migration 126: Restrict workspace_deks to service_role & Enforce
--                Append-Only Immutability on encryption_audit_log
-- ============================================================================
-- Remediates FLAW-CRYPTO-04:
--   - Prevents authenticated workspace users from issuing DELETE/UPDATE on
--     workspace_deks via PostgREST (which would permanently brick all tenant
--     encrypted cookies, proxy passwords, and BYOK secrets).
--   - Prevents authenticated workspace users from deleting or tampering with
--     encryption_audit_log entries (read-only tenant visibility, service_role writes).

BEGIN;

-- 1. Lock down public.workspace_deks strictly to service_role
ALTER TABLE IF EXISTS public.workspace_deks ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.workspace_deks FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS workspace_deks_tenant_isolation ON public.workspace_deks;
DROP POLICY IF EXISTS workspace_deks_service_role_only ON public.workspace_deks;

REVOKE ALL ON TABLE public.workspace_deks FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.workspace_deks TO service_role;

CREATE POLICY workspace_deks_service_role_only ON public.workspace_deks
    FOR ALL
    TO service_role
    USING (true)
    WITH CHECK (true);

-- 2. Make public.encryption_audit_log immutable to authenticated users (SELECT-only)
ALTER TABLE IF EXISTS public.encryption_audit_log ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS encryption_audit_tenant_isolation ON public.encryption_audit_log;
DROP POLICY IF EXISTS encryption_audit_tenant_read_only ON public.encryption_audit_log;
DROP POLICY IF EXISTS encryption_audit_service_role_all ON public.encryption_audit_log;

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE public.encryption_audit_log FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.encryption_audit_log TO authenticated;
GRANT ALL ON TABLE public.encryption_audit_log TO service_role;

CREATE POLICY encryption_audit_tenant_read_only ON public.encryption_audit_log
    FOR SELECT
    TO authenticated
    USING (workspace_id IN (SELECT get_user_workspace_ids()));

CREATE POLICY encryption_audit_service_role_all ON public.encryption_audit_log
    FOR ALL
    TO service_role
    USING (true)
    WITH CHECK (true);

COMMIT;
