import os
import pytest
from unittest.mock import MagicMock, patch
from fastapi import HTTPException

from core.backend.core.crypto import (
    encrypt_bytes,
    decrypt_bytes,
    VaultDecryptionError,
)
from core.backend.api.routers.proxies import create_proxy, ProxyCreate


MIGRATION_126_PATH = os.path.join(
    os.path.dirname(__file__),
    "..", "..", "..",
    "backend", "migrations",
    "126_vault_rls_and_audit_immutability.sql",
)


# ==============================================================================
# VERIFICATION PASS 1: LAYER 0 - DETERMINISTIC CORE
# ==============================================================================

class TestPass1Layer0Crypto040607Core:

    def test_decrypt_bytes_catches_invalid_tag_and_wraps_in_vault_decryption_error(self):
        """Pass 1.1 (FLAW-CRYPTO-06): Tampered ciphertext & wrong DEK raise VaultDecryptionError, NOT raw InvalidTag."""
        dek = os.urandom(32)
        wrong_dek = os.urandom(32)
        plaintext = b"super-secret-proxy-password-2026"
        ct = encrypt_bytes(plaintext, dek=dek)

        # Valid decrypt works
        assert decrypt_bytes(ct, dek=dek) == plaintext

        # Wrong DEK -> AESGCM raises InvalidTag -> must convert cleanly to VaultDecryptionError
        with pytest.raises(VaultDecryptionError) as exc1:
            decrypt_bytes(ct, dek=wrong_dek)
        assert "super-secret-proxy-password-2026" not in str(exc1.value)

        # Bit-flipped auth tag -> must convert cleanly to VaultDecryptionError
        tampered = bytearray(ct)
        tampered[-1] ^= 0xFF
        with pytest.raises(VaultDecryptionError):
            decrypt_bytes(bytes(tampered), dek=dek)

    def test_migration_126_locks_workspace_deks_and_audit_log(self):
        """Pass 1.2 (FLAW-CRYPTO-04): workspace_deks restricted to service_role; audit log immutable."""
        assert os.path.exists(MIGRATION_126_PATH)
        with open(MIGRATION_126_PATH, "r", encoding="utf-8") as f:
            sql = f.read()

        assert "ALTER TABLE IF EXISTS public.workspace_deks FORCE ROW LEVEL SECURITY;" in sql
        assert "DROP POLICY IF EXISTS workspace_deks_tenant_isolation ON public.workspace_deks;" in sql
        assert "REVOKE ALL ON TABLE public.workspace_deks FROM PUBLIC, anon, authenticated;" in sql
        assert "GRANT ALL ON TABLE public.workspace_deks TO service_role;" in sql
        assert "CREATE POLICY workspace_deks_service_role_only ON public.workspace_deks" in sql

        # Audit log must be strictly SELECT-only for authenticated users
        assert "REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE public.encryption_audit_log FROM PUBLIC, anon, authenticated;" in sql
        assert "FOR SELECT\n    TO authenticated" in sql

    def test_create_proxy_uses_service_client_for_vault_rpc_not_authenticated_client(self):
        """Pass 1.3 (FLAW-CRYPTO-07): Authenticated proxy creation uses service_role for store_account_secret."""
        class FakeAuthenticatedSupabaseClient:
            """Non-Mock client simulating a real authenticated PostgREST client."""
            def __init__(self):
                self.rpc_called = False
                self.inserted_payload = None

            def rpc(self, fn_name, params):
                self.rpc_called = True
                raise PermissionError("42501 permission denied for function store_account_secret")

            def table(self, name):
                parent = self
                tbl = MagicMock()
                if name == "workspaces":
                    tbl.select.return_value.eq.return_value.execute.return_value.data = [{"tier": "ENTERPRISE"}]
                elif name == "proxies":
                    tbl.select.return_value.eq.return_value.eq.return_value.eq.return_value.execute.return_value.data = []

                    def _capture_insert(data):
                        parent.inserted_payload = data
                        m = MagicMock()
                        m.execute.return_value.data = [{**data, "country_code": "US"}]
                        return m

                    tbl.insert.side_effect = _capture_insert
                return tbl

        auth_client = FakeAuthenticatedSupabaseClient()
        service_client = MagicMock()
        service_client.rpc.return_value.execute.return_value.data = "vault-secret-uuid-999"

        payload = ProxyCreate(
            host="45.33.32.156",
            port=8080,
            protocol="http",
            username="proxyuser",
            password="MySecretPassword!@#",
            provider="custom",
        )

        with patch("core.backend.api.auth_dep.get_service_client", return_value=service_client):
            resp = create_proxy(payload=payload, supabase=auth_client, workspace_id="ws-pro-01")

        # Authenticated client's RPC must NEVER have been invoked
        assert auth_client.rpc_called is False
        # Service client MUST have stored the DEK via store_account_secret
        service_client.rpc.assert_called_once()
        assert service_client.rpc.call_args[0][0] == "store_account_secret"
        assert resp["host"] == "45.33.32.156"
        assert auth_client.inserted_payload["secret_ref"] == "vault-secret-uuid-999"
        assert auth_client.inserted_payload["password_encrypted"].startswith("\\x")


# ==============================================================================
# VERIFICATION PASS 2: LAYER 1 - CORRUPTION & FAILURE MODE PARANOIA
# ==============================================================================

class TestPass2Layer1CorruptionAndFailureModes:

    @pytest.mark.parametrize("bad_ct", [
        b"",
        b"\x00",
        b"\x00\x00",
        b"\x00\x00" + b"x" * 27,              # 29 bytes (< 30 minimum)
        (256).to_bytes(2, "big") + b"x" * 40,  # Truncated RSA frame
        None,
        "not-bytes",
        12345,
    ])
    def test_decrypt_bytes_rejects_all_truncated_and_invalid_frames(self, bad_ct):
        """Pass 2.1: Truncated, empty, and non-bytes inputs always raise VaultDecryptionError."""
        dek = os.urandom(32)
        with pytest.raises(VaultDecryptionError):
            decrypt_bytes(bad_ct, dek=dek)

    def test_decrypt_bytes_rejects_invalid_dek_lengths_and_missing_dek(self):
        """Pass 2.2: Missing or wrong-length DEK fails cleanly with VaultDecryptionError."""
        dek = os.urandom(32)
        ct = encrypt_bytes(b"hello", dek=dek)

        with pytest.raises(VaultDecryptionError):
            decrypt_bytes(ct, dek=None)

        with pytest.raises(VaultDecryptionError):
            decrypt_bytes(ct, dek=b"too-short")

    def test_create_proxy_aborts_if_vault_returns_null_secret_ref(self):
        """Pass 2.3 (Layer 6): Never inserts proxy with password_encrypted if Vault ref is empty."""
        mock_sb = MagicMock()
        mock_sb.table.return_value.select.return_value.eq.return_value.execute.return_value.data = [{"tier": "ENTERPRISE"}]
        mock_sb.table.return_value.select.return_value.eq.return_value.eq.return_value.eq.return_value.execute.return_value.data = []
        mock_sb.rpc.return_value.execute.return_value.data = None

        payload = ProxyCreate(
            host="45.33.32.157",
            port=8080,
            protocol="http",
            username="u",
            password="p",
            provider="custom",
        )
        with pytest.raises(HTTPException) as exc:
            create_proxy(payload=payload, supabase=mock_sb, workspace_id="ws-fail-vault")
        assert exc.value.status_code == 500
        mock_sb.table("proxies").insert.assert_not_called()


# ==============================================================================
# VERIFICATION PASS 3: LAYER 2 & 3 - ADVERSARIAL TAMPERING PARANOIA
# ==============================================================================

class TestPass3Layer2And3AdversarialTampering:

    def test_decrypt_bytes_detects_single_bit_flip_anywhere_in_nonce_or_ciphertext(self):
        """Pass 3.1: Flipping ANY bit in nonce, ciphertext, or tag raises VaultDecryptionError."""
        dek = os.urandom(32)
        ct = encrypt_bytes(b"sensitive-cookie-payload", dek=dek)

        # Test flipping bytes across nonce (2..13), ciphertext, and auth tag
        for offset in [2, 7, 13, 14, len(ct) // 2, len(ct) - 16, len(ct) - 1]:
            mutated = bytearray(ct)
            mutated[offset] ^= 0x01
            with pytest.raises(VaultDecryptionError):
                decrypt_bytes(bytes(mutated), dek=dek)
