import os
import base64
import hashlib
import hmac
import logging
import threading
from typing import Optional, List, Dict
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.exceptions import InvalidTag

logger = logging.getLogger(__name__)

CIPHER_PREFIX = "v1:gcm:"
NONCE_LENGTH = 12  # 96-bit nonce standard for AES-GCM

# Sovereign Paranoia KDF Parameters (OWASP 2023+ compliant PBKDF2-HMAC-SHA256)
BYOK_PBKDF2_ITERATIONS = 600_000
BYOK_PBKDF2_SALT = b"elein:byok:vault:pbkdf2:v2:"
MIN_BYOK_SECRET_LENGTH = 16
MAX_BYOK_SECRET_LENGTH = 4096
MAX_BYOK_KDF_CACHE_ENTRIES = 32

_FORBIDDEN_WEAK_BYOK_SECRETS = frozenset({
    "elein_default_byok_vault_seed_2026_dev_only",
    "elein_master_envelope_kek_seed_2026_dev_only",
    "elein-super-secure-hardcoded-dev-key-32b!",
    "changeme",
    "secret",
    "password",
    "default",
    "development",
    "dev_only",
    "your-secret-here",
    "replace-me",
    "0000000000000000",
    "1234567890123456",
})

_byok_kdf_lock = threading.Lock()
_BYOK_KDF_CACHE: Dict[bytes, bytearray] = {}


class VaultDecryptionError(Exception):
    """Raised when decrypting a BYOK API key fails due to corruption or tampering."""
    pass


class VaultKeyMissingError(VaultDecryptionError):
    """Raised when BYOK_VAULT_SECRET is missing, blank, or weak."""
    pass


class InvalidKeyFormatError(Exception):
    """Raised when an API key format or mask validation fails."""
    pass


def _is_forbidden_weak_byok_secret(secret_str: str) -> bool:
    """Constant-time check against known dev seeds and trivial placeholder strings."""
    lowered = secret_str.lower()
    matched = False
    for bad in _FORBIDDEN_WEAK_BYOK_SECRETS:
        if hmac.compare_digest(lowered, bad):
            matched = True
    if len(set(secret_str)) <= 2:
        matched = True
    return matched


def _validate_byok_vault_secret(raw_secret: Optional[str], var_name: str = "BYOK_VAULT_SECRET") -> str:
    """Sovereign Paranoia Layer 2 & 3: Validates BYOK_VAULT_SECRET before key derivation."""
    if not raw_secret or not isinstance(raw_secret, str):
        raise VaultKeyMissingError(
            f"{var_name} environment variable is required. Hardcoded fallback seeds are strictly prohibited."
        )
    cleaned = raw_secret.strip()
    if len(cleaned) < MIN_BYOK_SECRET_LENGTH:
        raise VaultKeyMissingError(
            f"{var_name} is too short (minimum {MIN_BYOK_SECRET_LENGTH} characters required)."
        )
    if len(cleaned.encode("utf-8")) > MAX_BYOK_SECRET_LENGTH:
        raise VaultKeyMissingError(
            f"{var_name} exceeds maximum permitted length ({MAX_BYOK_SECRET_LENGTH} bytes)."
        )
    if _is_forbidden_weak_byok_secret(cleaned):
        raise VaultKeyMissingError(
            f"{var_name} uses a forbidden weak placeholder or retired dev seed. Provision a unique cryptographic secret."
        )
    return cleaned


def _derive_key_from_secret(secret_str: str) -> bytes:
    """
    Sovereign Paranoia Layer 0 & 4:
    Derives a 256-bit (32-byte) AES-GCM key using PBKDF2-HMAC-SHA256 (600,000 iterations)
    with a BYOK-specific domain-separated salt and bounded zeroable memoization cache.
    """
    if not secret_str or not isinstance(secret_str, str):
        raise VaultKeyMissingError("Cannot derive BYOK vault key from empty secret.")
    secret_bytes = secret_str.encode("utf-8")
    if len(secret_bytes) > MAX_BYOK_SECRET_LENGTH:
        raise VaultKeyMissingError("BYOK vault secret exceeds maximum permitted length.")

    cache_key = hashlib.sha256(BYOK_PBKDF2_SALT + secret_bytes).digest()
    with _byok_kdf_lock:
        cached = _BYOK_KDF_CACHE.get(cache_key)
        if cached is not None and len(cached) == 32:
            return bytes(cached)

    derived = hashlib.pbkdf2_hmac(
        "sha256",
        secret_bytes,
        BYOK_PBKDF2_SALT,
        BYOK_PBKDF2_ITERATIONS,
        dklen=32,
    )
    if len(derived) != 32:
        raise VaultKeyMissingError("Derived BYOK vault key failed 256-bit length invariant.")

    with _byok_kdf_lock:
        if cache_key in _BYOK_KDF_CACHE:
            # Key was already derived and cached by another thread during stampede
            return bytes(_BYOK_KDF_CACHE[cache_key])
        if len(_BYOK_KDF_CACHE) >= MAX_BYOK_KDF_CACHE_ENTRIES:
            oldest_key = next(iter(_BYOK_KDF_CACHE))
            old_buf = _BYOK_KDF_CACHE.pop(oldest_key)
            old_buf[:] = b"\x00" * len(old_buf)
        _BYOK_KDF_CACHE[cache_key] = bytearray(derived)

    return derived


def _derive_legacy_sha256_byok_key(secret_str: str) -> bytes:
    """Legacy single-pass SHA-256 derivation, permitted ONLY for opt-in unwrap migration."""
    return hashlib.sha256(f"elein:byok:vault:{secret_str}".encode("utf-8")).digest()


def clear_byok_kdf_cache() -> None:
    """Securely zeroes and clears the bounded BYOK KDF cache."""
    with _byok_kdf_lock:
        for buf in _BYOK_KDF_CACHE.values():
            buf[:] = b"\x00" * len(buf)
        _BYOK_KDF_CACHE.clear()


def get_vault_encryption_key() -> bytes:
    """
    Derives the active primary 256-bit AES-GCM key strictly from BYOK_VAULT_SECRET.
    Fails closed with VaultKeyMissingError if unset, blank, or weak.
    Never falls back to SUPABASE_KEY, SUPABASE_JWT_SECRET, or hardcoded dev seeds.
    """
    cleaned = _validate_byok_vault_secret(os.environ.get("BYOK_VAULT_SECRET"), var_name="BYOK_VAULT_SECRET")
    return _derive_key_from_secret(cleaned)


def get_vault_candidate_keys() -> List[bytes]:
    """
    Sovereign Paranoia Layer 1 & 2: Gathers candidate BYOK vault keys in priority order.
    Strictly enforces key separation: ONLY reads BYOK_VAULT_SECRET and BYOK_PREVIOUS_VAULT_SECRETS.
    """
    raw_candidates: List[str] = []

    # 1. Primary explicit secret
    primary_raw = os.environ.get("BYOK_VAULT_SECRET")
    if primary_raw is not None and primary_raw.strip():
        raw_candidates.append(_validate_byok_vault_secret(primary_raw, var_name="BYOK_VAULT_SECRET"))

    # 2. Historical/rotated secrets list (comma-separated)
    previous_secrets = os.environ.get("BYOK_PREVIOUS_VAULT_SECRETS", "")
    if previous_secrets:
        for idx, s in enumerate(previous_secrets.split(",")):
            cleaned_prev = s.strip()
            if not cleaned_prev:
                continue
            if len(cleaned_prev) < MIN_BYOK_SECRET_LENGTH or len(cleaned_prev.encode("utf-8")) > MAX_BYOK_SECRET_LENGTH:
                logger.warning(f"[BYOK Vault] Ignoring malformed BYOK_PREVIOUS_VAULT_SECRETS entry #{idx}.")
                continue
            if _is_forbidden_weak_byok_secret(cleaned_prev):
                logger.warning(f"[BYOK Vault] Ignoring forbidden weak BYOK_PREVIOUS_VAULT_SECRETS entry #{idx}.")
                continue
            raw_candidates.append(cleaned_prev)

    # Deduplicate derived keys while preserving priority order
    seen = set()
    derived_keys: List[bytes] = []
    for c in raw_candidates:
        k = _derive_key_from_secret(c)
        if k not in seen:
            seen.add(k)
            derived_keys.append(k)

    # Optional migration-only fallback for pre-upgrade SHA-256 ciphertexts
    if os.environ.get("ELEIN_ALLOW_LEGACY_SHA256_BYOK_UNWRAP") == "1":
        for c in raw_candidates:
            k_legacy = _derive_legacy_sha256_byok_key(c)
            if k_legacy not in seen:
                seen.add(k_legacy)
                derived_keys.append(k_legacy)

    return derived_keys


def mask_api_key(key: Optional[str]) -> str:
    """
    Paranoia Layer 2: Formats an API key for safe presentation and audit logging.
    Exposes only the first 4 and last 4 characters separated by 8 bullet masks.
    Guarantees no raw unencrypted secret is ever written to logs or telemetry.
    """
    if not key or not isinstance(key, str):
        return ""
    clean = key.strip()
    if len(clean) <= 8:
        return "••••••••"
    return f"{clean[:4]}••••••••{clean[-4:]}"


def encrypt_byok_key(plaintext_key: str, workspace_id: Optional[str] = None) -> str:
    """
    Layer 0: Encrypts a plaintext BYOK API key using AES-256-GCM.
    Layer 1: Generates a cryptographically random 12-byte IV for every encryption call,
             preventing replay and rainbow-table attacks.
    Layer 2: Binds workspace_id into AES-GCM AAD (`v2:byok:`) when workspace_id is provided
             to prevent cross-tenant ciphertext swapping.
    """
    if not plaintext_key:
        raise InvalidKeyFormatError("Cannot encrypt empty or null API key.")
    
    clean = plaintext_key.strip().strip("'\"").strip()
    if clean.lower().startswith("bearer "):
        clean = clean[7:].strip().strip("'\"").strip()

    if clean.startswith("•") or clean.startswith("*"):
        raise InvalidKeyFormatError("Cannot encrypt masked key. Please provide the full API key.")

    key_bytes = get_vault_encryption_key()
    aesgcm = AESGCM(key_bytes)
    nonce = os.urandom(NONCE_LENGTH)
    clean_ws = str(workspace_id).strip() if workspace_id else None
    aad = f"byok:{clean_ws}".encode("utf-8") if clean_ws else None
    prefix = "v2:byok:" if clean_ws else CIPHER_PREFIX
    
    # AES-GCM encrypt produces ciphertext + 16-byte authentication tag
    ciphertext = aesgcm.encrypt(nonce, clean.encode("utf-8"), aad)
    payload_b64 = base64.b64encode(nonce + ciphertext).decode("utf-8")
    return f"{prefix}{payload_b64}"


def decrypt_byok_key(stored_value: Optional[str], workspace_id: Optional[str] = None) -> Optional[str]:
    """
    Layer 0: Decrypts an AES-256-GCM encrypted BYOK key (supports `v2:byok:` workspace-AAD & legacy `v1:gcm:`).
    Layer 1: Gracefully supports legacy plaintext keys if unmigrated rows exist,
             logging an advisory without crashing. Authenticates ciphertext tag.
    Layer 2: Multi-key fallback waterfall across candidate secrets to ensure zero
             downtime during secret rotation.
    """
    if not stored_value:
        return None

    stored = stored_value.strip()
    if stored.startswith("v2:byok:"):
        active_prefix = "v2:byok:"
        clean_ws = str(workspace_id).strip() if workspace_id else None
        if not clean_ws:
            raise VaultDecryptionError("Workspace ID required to decrypt workspace-bound v2:byok key.")
        aad = f"byok:{clean_ws}".encode("utf-8")
    elif stored.startswith(CIPHER_PREFIX):
        active_prefix = CIPHER_PREFIX
        aad = None
    else:
        # Legacy fallback: Return plaintext directly if not yet encrypted
        logger.warning("[BYOK Vault] Stored BYOK key is in legacy plaintext format; migration recommended.")
        return stored

    payload_b64 = stored[len(active_prefix):]
    try:
        combined = base64.b64decode(payload_b64)
    except Exception as b64_err:
        logger.error(f"[BYOK Vault] Base64 decoding failed: {b64_err}")
        raise VaultDecryptionError(f"Ciphertext payload is not valid Base64: {b64_err}") from b64_err

    if len(combined) <= NONCE_LENGTH + 16:
        raise VaultDecryptionError("Ciphertext payload is truncated or corrupted.")
    
    nonce = combined[:NONCE_LENGTH]
    ciphertext = combined[NONCE_LENGTH:]

    candidate_keys = get_vault_candidate_keys()
    if not candidate_keys:
        raise VaultKeyMissingError(
            "No valid BYOK_VAULT_SECRET or BYOK_PREVIOUS_VAULT_SECRETS configured for decryption."
        )
    last_err = None

    for idx, key_bytes in enumerate(candidate_keys):
        try:
            aesgcm = AESGCM(key_bytes)
            plaintext_bytes = aesgcm.decrypt(nonce, ciphertext, aad)
            if idx > 0:
                logger.info(f"[BYOK Vault] Successfully decrypted key using rotation candidate #{idx}.")
            return plaintext_bytes.decode("utf-8")
        except (InvalidTag, ValueError) as tag_err:
            last_err = tag_err
            continue
        except Exception as decrypt_err:
            last_err = decrypt_err
            continue

    logger.error(f"[BYOK Vault] All {len(candidate_keys)} candidate keys failed decryption: {last_err}")
    raise VaultDecryptionError(f"Failed to decrypt BYOK key: corrupted ciphertext, tampered payload, or invalid key.") from last_err


def is_encrypted_byok_key(val: Optional[str]) -> bool:
    """Checks whether a stored value has the vault encryption envelope using constant-time prefix check."""
    if not val:
        return False
    clean = str(val).strip()
    for pfx in (CIPHER_PREFIX, "v2:byok:"):
        if len(clean) >= len(pfx) and hmac.compare_digest(clean[:len(pfx)], pfx):
            return True
    return False


def reencrypt_byok_key(stored_value: Optional[str], workspace_id: Optional[str] = None) -> Optional[str]:
    """
    Paranoia Layer 1: Zero-Downtime Secret Rotation Re-Encryption.
    Decrypts a ciphertext with whichever candidate/historical key matches,
    then re-encrypts it using the current active primary encryption key.
    Ensures long-term migration of tenant keys to modern secrets without outage.
    """
    if not stored_value:
        return None
    decrypted = decrypt_byok_key(stored_value, workspace_id=workspace_id)
    if not decrypted:
        return None
    return encrypt_byok_key(decrypted, workspace_id=workspace_id)


def validate_byok_key(provider: str, key: str) -> str:
    """
    Layer 2 Human Paranoia: Validates provider and formatting before encryption.
    Prevents accidental submission of masks, short snippets, or mismatched provider keys.
    Automatically strips accidental wrapping quotes and Bearer prefixes pasted from cURL.
    """
    if not key or not isinstance(key, str) or not key.strip():
        raise InvalidKeyFormatError("API key cannot be blank.")
    
    clean = key.strip().strip("'\"").strip()
    if clean.lower().startswith("bearer "):
        clean = clean[7:].strip().strip("'\"").strip()

    if clean.startswith("•") or clean.startswith("*"):
        raise InvalidKeyFormatError("Cannot submit masked key. Please provide the full API key or leave blank to keep existing key.")

    if len(clean) < 8:
        raise InvalidKeyFormatError("API key is too short. Please enter a valid API key.")

    prov = (provider or "openai").lower()
    if prov == "openai" and not (clean.startswith("sk-") and len(clean) >= 20):
        raise InvalidKeyFormatError("Invalid OpenAI key format. OpenAI keys must start with 'sk-'.")
    elif prov == "anthropic" and not (clean.startswith("sk-ant-") and len(clean) >= 25):
        raise InvalidKeyFormatError("Invalid Anthropic key format. Anthropic keys must start with 'sk-ant-'.")
    elif prov == "deepseek" and not (clean.startswith("sk-") and len(clean) >= 15):
        raise InvalidKeyFormatError("Invalid DeepSeek key format. DeepSeek keys must start with 'sk-'.")
    elif prov == "groq" and not (clean.startswith("gsk_") and len(clean) >= 20):
        raise InvalidKeyFormatError("Invalid Groq key format. Groq keys must start with 'gsk_'.")
    elif prov == "openrouter" and not (clean.startswith("sk-or-") and len(clean) >= 20):
        raise InvalidKeyFormatError("Invalid OpenRouter key format. OpenRouter keys must start with 'sk-or-'.")
    elif prov == "nvidia" and not (clean.startswith("nvapi-") and len(clean) >= 25):
        raise InvalidKeyFormatError("Invalid NVIDIA key format. NVIDIA keys must start with 'nvapi-'.")
    elif prov == "gemini" and not (clean.startswith("AIza") and len(clean) >= 25):
        raise InvalidKeyFormatError("Invalid Gemini key format. Gemini keys must start with 'AIza'.")

    return clean
