-- ============================================================================
-- Migration 125: Vault RPC Strict Tenant Isolation, PGRST203 Overload
--                Elimination & SECURITY DEFINER Search-Path Hardening
-- ============================================================================
-- Remediates:
--   - FLAW-CRYPTO-02: Eliminates NULL workspace_id tenant isolation bypass in
--                     get_decrypted_account_payload & get_decrypted_proxy_payload.
--   - FLAW-CRYPTO-03: Drops legacy 1-argument function overloads to permanently
--                     eliminate PostgREST PGRST203 ambiguity and bypasses.
--   - FLAW-CRYPTO-05: Locks SET search_path = public, vault, pg_temp on all
--                     SECURITY DEFINER Vault RPCs (CWE-426 defense).

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. Drop ALL legacy & overloaded signatures (Eradicates PGRST203 forever)
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.get_decrypted_account_payload(uuid);
DROP FUNCTION IF EXISTS public.get_decrypted_account_payload(uuid, uuid);
DROP FUNCTION IF EXISTS public.get_decrypted_proxy_payload(uuid);
DROP FUNCTION IF EXISTS public.get_decrypted_proxy_payload(uuid, uuid);

-- ----------------------------------------------------------------------------
-- 2. Strict 2-argument get_decrypted_account_payload (NO DEFAULT NULL!)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_decrypted_account_payload(
    p_account_id uuid,
    p_workspace_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, vault, pg_temp
AS $$
DECLARE
    v_cookie_secret_ref uuid;
    v_session_cookies_encrypted bytea;
    v_dek text := null;
BEGIN
    -- Sovereign Paranoia Layer 0 & 3: Fail closed if tenant context is omitted
    IF p_account_id IS NULL OR p_workspace_id IS NULL THEN
        RAISE EXCEPTION 'TENANT_ISOLATION_VIOLATION: p_account_id and p_workspace_id are strictly required'
            USING ERRCODE = '22023';
    END IF;

    SELECT cookie_secret_ref, session_cookies_encrypted
    INTO v_cookie_secret_ref, v_session_cookies_encrypted
    FROM public.accounts
    WHERE id = p_account_id
      AND workspace_id = p_workspace_id;

    IF NOT FOUND THEN
        RETURN NULL;
    END IF;

    IF v_cookie_secret_ref IS NOT NULL THEN
        SELECT decrypted_secret INTO v_dek
        FROM vault.decrypted_secrets
        WHERE id = v_cookie_secret_ref;
    END IF;

    RETURN jsonb_build_object(
        'cookie_secret_ref', v_cookie_secret_ref,
        'dek', v_dek,
        'session_cookies_encrypted', encode(v_session_cookies_encrypted, 'base64')
    );
END;
$$;

REVOKE ALL ON FUNCTION public.get_decrypted_account_payload(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_decrypted_account_payload(uuid, uuid) TO service_role;

-- ----------------------------------------------------------------------------
-- 3. Strict 2-argument get_decrypted_proxy_payload (NO NULL bypass on private proxies!)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_decrypted_proxy_payload(
    p_proxy_id uuid,
    p_workspace_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, vault, pg_temp
AS $$
DECLARE
    v_secret_ref uuid;
    v_password_encrypted bytea;
    v_dek text := null;
BEGIN
    IF p_proxy_id IS NULL THEN
        RAISE EXCEPTION 'INVALID_ARGUMENT: p_proxy_id is strictly required'
            USING ERRCODE = '22023';
    END IF;

    -- Sovereign Paranoia Truth Table:
    --   - Private proxy (workspace_id = ws_A): ONLY decrypted when p_workspace_id = ws_A.
    --     Passing p_workspace_id = NULL or ws_B strictly returns NULL.
    --   - Shared system proxy (workspace_id IS NULL): Accessible to authenticated tenant
    --     contexts (p_workspace_id = ws_A) and system health probes (p_workspace_id = NULL).
    SELECT secret_ref, password_encrypted
    INTO v_secret_ref, v_password_encrypted
    FROM public.proxies
    WHERE id = p_proxy_id
      AND (
          workspace_id IS NULL
          OR (p_workspace_id IS NOT NULL AND workspace_id = p_workspace_id)
      );

    IF NOT FOUND THEN
        RETURN NULL;
    END IF;

    IF v_secret_ref IS NOT NULL THEN
        SELECT decrypted_secret INTO v_dek
        FROM vault.decrypted_secrets
        WHERE id = v_secret_ref;
    END IF;

    RETURN jsonb_build_object(
        'secret_ref', v_secret_ref,
        'dek', v_dek,
        'password_encrypted', encode(v_password_encrypted, 'base64')
    );
END;
$$;

REVOKE ALL ON FUNCTION public.get_decrypted_proxy_payload(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_decrypted_proxy_payload(uuid, uuid) TO service_role;

-- ----------------------------------------------------------------------------
-- 4. Harden store_account_secret with fixed search_path (CWE-426)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.store_account_secret(p_secret text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, vault, pg_temp
AS $$
DECLARE
    v_secret_id uuid;
BEGIN
    IF p_secret IS NULL OR length(trim(p_secret)) = 0 THEN
        RAISE EXCEPTION 'INVALID_ARGUMENT: p_secret cannot be null or empty'
            USING ERRCODE = '22023';
    END IF;
    SELECT vault.create_secret(p_secret) INTO v_secret_id;
    RETURN v_secret_id;
END;
$$;

REVOKE ALL ON FUNCTION public.store_account_secret(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.store_account_secret(text) TO service_role;

COMMIT;
