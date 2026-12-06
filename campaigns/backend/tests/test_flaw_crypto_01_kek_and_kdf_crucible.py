import os
import time
import base64
import hashlib
import pytest
from unittest.mock import patch
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from core.backend.services.envelope_encryption import (
    encrypt_envelope,
    decrypt_envelope,
    get_active_master_kek,
    get_master_kek_candidates,
    _derive_kek_from_secret,
    _derive_legacy_sha256_kek,
    _wrap_dek,
    _unwrap_dek,
    clear_dek_cache_for_workspace,
    clear_kdf_cache,
    validate_envelope_crypto_configuration,
    MasterKeyMissingError,
    VaultDecryptionError,
    KEK_PBKDF2_ITERATIONS,
    KEK_PBKDF2_SALT,
    MAX_KDF_CACHE_ENTRIES,
    _DEK_CACHE,
    _IN_MEMORY_WORKSPACE_DEKS,
    _IN_MEMORY_ENCRYPTION_AUDIT,
    _KDF_CACHE,
    _dek_lock,
    _kdf_lock,
)
from knowledge.backend.services.byok_vault import (
    encrypt_byok_key,
    decrypt_byok_key,
    get_vault_encryption_key,
    get_vault_candidate_keys,
    _derive_key_from_secret,
    _derive_legacy_sha256_byok_key,
    clear_byok_kdf_cache,
    VaultKeyMissingError,
    BYOK_PBKDF2_ITERATIONS,
    BYOK_PBKDF2_SALT,
    CIPHER_PREFIX,
)


@pytest.fixture(autouse=True)
def reset_crypto_state():
    with _dek_lock:
        _DEK_CACHE.clear()
        _IN_MEMORY_WORKSPACE_DEKS.clear()
        _IN_MEMORY_ENCRYPTION_AUDIT.clear()
    clear_kdf_cache()
    clear_byok_kdf_cache()
    yield
    with _dek_lock:
        _DEK_CACHE.clear()
        _IN_MEMORY_WORKSPACE_DEKS.clear()
        _IN_MEMORY_ENCRYPTION_AUDIT.clear()
    clear_kdf_cache()
    clear_byok_kdf_cache()


# ==============================================================================
# VERIFICATION PASS 1: LAYER 0 - DETERMINISTIC CORE (FAIL-CLOSED & PBKDF2 KDF)
# ==============================================================================

class TestPass1Layer0CryptoCore:

    def test_envelope_fails_closed_when_master_kek_missing_even_with_other_secrets(self):
        """Pass 1.1: Zero hardcoded fallback and zero key-separation fallback."""
        env = {
            "BYOK_VAULT_SECRET": "byok_valid_secret_material_2026_xyz",
            "SUPABASE_JWT_SECRET": "supabase_jwt_secret_material_2026_xyz",
            "SUPABASE_SERVICE_KEY": "supabase_service_key_material_2026_xyz",
            "SUPABASE_KEY": "supabase_anon_key_material_2026_xyz",
        }
        with patch.dict(os.environ, env, clear=True):
            assert get_master_kek_candidates() == []
            with pytest.raises(MasterKeyMissingError):
                get_active_master_kek()
            with pytest.raises(MasterKeyMissingError):
                encrypt_envelope("secret_cookie_value", workspace_id="ws-no-kek")

    def test_byok_vault_fails_closed_when_byok_secret_missing_even_with_other_secrets(self):
        """Pass 1.2: BYOK vault refuses to fall back to SUPABASE_KEY, JWT, or dev seed."""
        env = {
            "MASTER_KEK": "master_kek_valid_secret_material_2026",
            "SUPABASE_JWT_SECRET": "supabase_jwt_secret_material_2026_xyz",
            "SUPABASE_KEY": "supabase_public_anon_key_2026_xyz",
        }
        with patch.dict(os.environ, env, clear=True):
            assert get_vault_candidate_keys() == []
            with pytest.raises(VaultKeyMissingError):
                get_vault_encryption_key()
            with pytest.raises(VaultKeyMissingError):
                encrypt_byok_key("sk-proj-1234567890abcdef1234567890")

    def test_kdf_matches_owasp_pbkdf2_hmac_sha256_600k_and_not_legacy_sha256(self):
        """Pass 1.3: Verifies 600,000-iteration PBKDF2-HMAC-SHA256 exact vector."""
        secret = "enterprise_kms_high_entropy_key_2026_alpha"
        derived_kek = _derive_kek_from_secret(secret)
        expected_kek = hashlib.pbkdf2_hmac(
            "sha256",
            secret.encode("utf-8"),
            KEK_PBKDF2_SALT,
            KEK_PBKDF2_ITERATIONS,
            dklen=32,
        )
        assert KEK_PBKDF2_ITERATIONS >= 600_000
        assert len(derived_kek) == 32
        assert derived_kek == expected_kek
        assert derived_kek != _derive_legacy_sha256_kek(secret)

        derived_byok = _derive_key_from_secret(secret)
        expected_byok = hashlib.pbkdf2_hmac(
            "sha256",
            secret.encode("utf-8"),
            BYOK_PBKDF2_SALT,
            BYOK_PBKDF2_ITERATIONS,
            dklen=32,
        )
        assert BYOK_PBKDF2_ITERATIONS >= 600_000
        assert derived_byok == expected_byok
        assert derived_byok != _derive_legacy_sha256_byok_key(secret)

        # Cryptographic domain separation: same input string -> completely independent keys
        assert derived_kek != derived_byok


# ==============================================================================
# VERIFICATION PASS 2: LAYER 1 - ENVIRONMENTAL & ROTATION PARANOIA
# ==============================================================================

class TestPass2Layer1CryptoEnvironment:

    def test_zero_downtime_rotation_waterfall_for_kek_and_byok(self):
        """Pass 2.1: Rotating MASTER_KEK / BYOK_VAULT_SECRET decrypts cleanly via PREVIOUS list."""
        ws_id = "ws-rot-crucible"
        secret_v1 = "enterprise_rotation_key_v1_2026_alpha"
        secret_v2 = "enterprise_rotation_key_v2_2026_bravo"

        with patch.dict(os.environ, {"MASTER_KEK": secret_v1}, clear=True):
            env_ct = encrypt_envelope("li_at=secret_session_value", workspace_id=ws_id)

        with patch.dict(
            os.environ,
            {"MASTER_KEK": secret_v2, "MASTER_PREVIOUS_KEKS": secret_v1},
            clear=True,
        ):
            clear_dek_cache_for_workspace(ws_id)
            assert decrypt_envelope(env_ct, workspace_id=ws_id) == "li_at=secret_session_value"

        # Same for BYOK vault
        byok_v1 = "byok_rotation_key_v1_2026_alpha"
        byok_v2 = "byok_rotation_key_v2_2026_bravo"
        with patch.dict(os.environ, {"BYOK_VAULT_SECRET": byok_v1}, clear=True):
            byok_ct = encrypt_byok_key("sk-proj-rotation-valid-key-999888777")

        with patch.dict(
            os.environ,
            {"BYOK_VAULT_SECRET": byok_v2, "BYOK_PREVIOUS_VAULT_SECRETS": byok_v1},
            clear=True,
        ):
            assert decrypt_byok_key(byok_ct) == "sk-proj-rotation-valid-key-999888777"

    def test_opt_in_legacy_sha256_migration_unwrap_is_gated(self):
        """Pass 2.2: Legacy SHA-256 wrapped DEK fails by default; succeeds only with explicit migration flag."""
        legacy_secret = "production_pre_upgrade_kek_secret_2026"
        dek = os.urandom(32)
        legacy_kek = _derive_legacy_sha256_kek(legacy_secret)
        wrapped_legacy = _wrap_dek(dek, legacy_kek)

        # Default (flag OFF): must NOT accept weak legacy SHA-256 derivation
        with patch.dict(os.environ, {"MASTER_KEK": legacy_secret}, clear=True):
            with pytest.raises(VaultDecryptionError):
                _unwrap_dek(wrapped_legacy)

        # Explicit migration flag ON: unwraps cleanly so operator can re-wrap
        with patch.dict(
            os.environ,
            {"MASTER_KEK": legacy_secret, "ELEIN_ALLOW_LEGACY_SHA256_KEK_UNWRAP": "1"},
            clear=True,
        ):
            assert _unwrap_dek(wrapped_legacy) == dek

    def test_kdf_cache_bounded_and_fast_on_repeat_calls(self):
        """Pass 2.3: KDF cache makes repeat calls sub-millisecond and enforces max entry bound."""
        secret = "cached_high_entropy_secret_key_2026"
        k1 = _derive_kek_from_secret(secret)

        t0 = time.perf_counter()
        k2 = _derive_kek_from_secret(secret)
        elapsed_ms = (time.perf_counter() - t0) * 1000.0

        assert k1 == k2
        assert elapsed_ms < 5.0  # Cached lookup must be sub-millisecond, not 160ms

        with _kdf_lock:
            assert len(_KDF_CACHE) <= MAX_KDF_CACHE_ENTRIES

        clear_kdf_cache()
        with _kdf_lock:
            assert len(_KDF_CACHE) == 0

    def test_missing_kek_logs_epistemic_audit_denial(self):
        """Pass 2.4 (Layer 6): Missing KEK emits an auditable denied_missing_kek trail."""
        with patch.dict(os.environ, {}, clear=True):
            with pytest.raises(MasterKeyMissingError):
                encrypt_envelope("payload", workspace_id="ws-audit-deny")

        with _dek_lock:
            assert any(
                e["workspace_id"] == "ws-audit-deny" and e["status"] == "denied_missing_kek"
                for e in _IN_MEMORY_ENCRYPTION_AUDIT
            )


# ==============================================================================
# VERIFICATION PASS 3: LAYER 2 & 3 - HUMAN & ADVERSARIAL PARANOIA
# ==============================================================================

class TestPass3Layer2And3HumanAndAdversarialParanoia:

    @pytest.mark.parametrize("bad_secret", [
        "",
        "   ",
        "                ",
        "short123",
        "aaaaaaaaaaaaaaaa",
        "abababababababab",
        "elein_master_envelope_kek_seed_2026_dev_only",
        "ELEIN_MASTER_ENVELOPE_KEK_SEED_2026_DEV_ONLY",
        "elein_default_byok_vault_seed_2026_dev_only",
        "elein-super-secure-hardcoded-dev-key-32b!",
        "changeme",
        "0000000000000000",
        "1234567890123456",
    ])
    def test_rejects_all_forbidden_weak_and_retired_dev_seeds(self, bad_secret):
        """Pass 3.1: Human pasting retired dev seed or weak placeholder is physically blocked."""
        with patch.dict(os.environ, {"MASTER_KEK": bad_secret}, clear=True):
            with pytest.raises(MasterKeyMissingError) as exc_info:
                get_active_master_kek()
            # Never leak raw secret in exception message
            if len(bad_secret.strip()) >= 8:
                assert bad_secret.strip() not in str(exc_info.value)

        with patch.dict(os.environ, {"BYOK_VAULT_SECRET": bad_secret}, clear=True):
            with pytest.raises(VaultKeyMissingError) as exc_info:
                get_vault_encryption_key()
            if len(bad_secret.strip()) >= 8:
                assert bad_secret.strip() not in str(exc_info.value)

    def test_rejects_oversized_dos_secret_before_pbkdf2(self):
        """Pass 3.2 (Layer 3): Rejects >4096-byte secret payload before KDF computation."""
        dos_secret = "X" * 5000 + "Y" * 100
        with patch.dict(os.environ, {"MASTER_KEK": dos_secret}, clear=True):
            t0 = time.perf_counter()
            with pytest.raises(MasterKeyMissingError):
                get_active_master_kek()
            assert (time.perf_counter() - t0) < 0.05

        with patch.dict(os.environ, {"BYOK_VAULT_SECRET": dos_secret}, clear=True):
            t0 = time.perf_counter()
            with pytest.raises(VaultKeyMissingError):
                get_vault_encryption_key()
            assert (time.perf_counter() - t0) < 0.05

    def test_boot_validator_detects_key_separation_violation(self):
        """Pass 3.3: Boot validator flags when a developer reuses SUPABASE_JWT_SECRET as MASTER_KEK."""
        shared = "shared_bad_practice_secret_value_2026"
        with patch.dict(
            os.environ,
            {"MASTER_KEK": shared, "SUPABASE_JWT_SECRET": shared},
            clear=True,
        ):
            res = validate_envelope_crypto_configuration()
            assert res["ok"] is False
            assert any("SUPABASE_JWT_SECRET" in w for w in res["warnings"])
            # Must never echo raw secret in warnings
            assert shared not in str(res["warnings"])

        # Distinct secrets pass cleanly
        with patch.dict(
            os.environ,
            {
                "MASTER_KEK": "distinct_master_kek_secret_value_2026_A",
                "BYOK_VAULT_SECRET": "distinct_byok_vault_secret_value_2026_B",
                "SUPABASE_JWT_SECRET": "distinct_jwt_secret_value_2026_C",
            },
            clear=True,
        ):
            res = validate_envelope_crypto_configuration()
            assert res["ok"] is True
            assert res["warnings"] == []
