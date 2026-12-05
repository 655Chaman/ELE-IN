import os
import base64
import threading
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import padding
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.exceptions import InvalidTag

# PARANOIA LAYER 2: DECRYPTION ISOLATION
# The Web API must NEVER have the COOKIE_PRIVATE_KEY. 
# If you are tempted to add it to the Web API .env to "fix" an endpoint that wants to spin up Playwright, STOP.
# All Playwright tasks MUST be pushed to the processing_jobs queue.
# Giving the Web API the private key compromises the entire security model.

_public_key = None
_private_key = None
_crypto_lock = threading.Lock()

def _get_public_key():
    global _public_key
    if _public_key is not None:
        return _public_key
    with _crypto_lock:
        if _public_key is not None:
            return _public_key
        pub_key_b64 = os.environ.get('COOKIE_PUBLIC_KEY')
        if not pub_key_b64:
            raise RuntimeError("COOKIE_PUBLIC_KEY environment variable is missing")
        pub_key_bytes = base64.b64decode(pub_key_b64)
        _public_key = serialization.load_pem_public_key(pub_key_bytes)
        return _public_key

def _get_private_key():
    global _private_key
    if _private_key is not None:
        return _private_key
    with _crypto_lock:
        if _private_key is not None:
            return _private_key
        priv_key_b64 = os.environ.get('COOKIE_PRIVATE_KEY')
        if not priv_key_b64:
            raise RuntimeError("Decryption is physically impossible on this node: Private key missing.")
        priv_key_bytes = base64.b64decode(priv_key_b64)
        _private_key = serialization.load_pem_private_key(priv_key_bytes, password=None)
        return _private_key

class SecureMemoryWrapper:
    def __init__(self, value: str):
        self._value = value
        
    def __str__(self):
        return "<REDACTED_SECRET>"
        
    def __repr__(self):
        return "<REDACTED_SECRET>"

class VaultDecryptionError(Exception):
    pass

def generate_dek() -> str:
    return base64.b64encode(os.urandom(32)).decode('utf-8')

def encrypt_bytes(plaintext: bytes, dek: bytes = None) -> bytes:
    aes_key = dek if dek else os.urandom(32)
    aesgcm = AESGCM(aes_key)
    nonce = os.urandom(12)
    ciphertext = aesgcm.encrypt(nonce, plaintext, None)
    
    if dek:
        enc_key_len = (0).to_bytes(2, 'big')
        return enc_key_len + nonce + ciphertext
    else:
        public_key = _get_public_key()
        enc_key = public_key.encrypt(
            aes_key,
            padding.OAEP(
                mgf=padding.MGF1(algorithm=hashes.SHA256()),
                algorithm=hashes.SHA256(),
                label=None
            )
        )
        enc_key_len = len(enc_key).to_bytes(2, 'big')
        return enc_key_len + enc_key + nonce + ciphertext

def decrypt_bytes(ciphertext: bytes, dek: bytes = None) -> bytes:
    """
    Sovereign Paranoia Layer 0, 1, 2 & 3:
    Authenticated AES-256-GCM decryption supporting both symmetric DEK (enc_key_len == 0)
    and hybrid RSA-OAEP + AES-GCM payloads.
    - Strictly validates ciphertext bounds and DEK length before slicing.
    - Catches InvalidTag, ValueError, KeyError, TypeError, and IndexError so corrupted
      or tampered payloads NEVER crash caller threads with unhandled exceptions.
    """
    if not isinstance(ciphertext, (bytes, bytearray, memoryview)):
        raise VaultDecryptionError("Ciphertext must be a bytes-like object.")
    raw = bytes(ciphertext)
    # Minimum frame: 2-byte key length + 12-byte nonce + 16-byte GCM auth tag = 30 bytes
    if len(raw) < 30:
        raise VaultDecryptionError("Ciphertext payload is truncated or malformed.")

    try:
        enc_key_len = int.from_bytes(raw[:2], 'big')

        # Paranoia Layer 1: Format-aware key resolution (Eradicates FLAW-11)
        if enc_key_len == 0:
            # Payload was encrypted with a symmetric DEK
            if not dek:
                raise VaultDecryptionError("Ciphertext was encrypted with a DEK, but no DEK was provided.")
            if not isinstance(dek, (bytes, bytearray)) or len(dek) not in (16, 24, 32):
                raise VaultDecryptionError("Provided DEK has invalid key length for AES-GCM.")
            aes_key = bytes(dek)
            nonce = raw[2 : 14]
            ct = raw[14:]
        else:
            # Payload was encrypted with asymmetric RSA keypair
            min_rsa_frame = 2 + enc_key_len + 12 + 16
            if len(raw) < min_rsa_frame:
                raise VaultDecryptionError("Asymmetric ciphertext frame is truncated or malformed.")
            private_key = _get_private_key()
            enc_key = raw[2 : 2 + enc_key_len]
            nonce = raw[2 + enc_key_len : 2 + enc_key_len + 12]
            ct = raw[2 + enc_key_len + 12:]

            aes_key = private_key.decrypt(
                enc_key,
                padding.OAEP(
                    mgf=padding.MGF1(algorithm=hashes.SHA256()),
                    algorithm=hashes.SHA256(),
                    label=None
                )
            )

        aesgcm = AESGCM(aes_key)
        return aesgcm.decrypt(nonce, ct, None)
    except VaultDecryptionError:
        raise
    except (InvalidTag, ValueError, KeyError, TypeError, IndexError) as e:
        raise VaultDecryptionError(f"Decryption failed: invalid authentication tag or corrupted payload.") from e

def pg_hex_to_bytes(hex_str: str) -> bytes:
    if hex_str.startswith(r"\x"):
        return bytes.fromhex(hex_str[2:])
    return hex_str.encode("utf-8")

def bytes_to_pg_hex(b: bytes) -> str:
    return "\\x" + b.hex()


# =============================================================================
# PILLAR 7: ENVELOPE ENCRYPTION WITH WORKSPACE DEK EXPORTS
# =============================================================================
from core.backend.services.envelope_encryption import (
    encrypt_envelope,
    decrypt_envelope,
    get_or_provision_workspace_dek,
    clear_dek_cache_for_workspace,
    mask_secret,
    log_encryption_audit,
)

