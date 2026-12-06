import json
import os
import threading
from typing import Optional, Dict

import structlog
from dotenv import set_key

logger = structlog.get_logger()

# Storing API keys in a local JSON to survive restarts (global/system scope)
KEYS_FILE = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "api_keys.json")
ENV_FILE = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), ".env")

_tenant_keys_lock = threading.Lock()
_TENANT_KEYS: Dict[str, Dict[str, str]] = {}


def get_current_keys(workspace_id: Optional[str] = None) -> dict[str, str]:
    """
    Paranoia Layer 0, 1 & 2: Tenant-scoped API key retrieval with global fallback.
    Prevents cross-tenant key leakage or overwrites.
    """
    if workspace_id:
        clean_ws = str(workspace_id).strip()
        with _tenant_keys_lock:
            if clean_ws in _TENANT_KEYS and _TENANT_KEYS[clean_ws]:
                return dict(_TENANT_KEYS[clean_ws])

        # Try database system_api_keys table
        try:
            from core.backend.api.auth_dep import get_service_client
            client = get_service_client()
            if client and hasattr(client, "table"):
                res = client.table("system_api_keys").select("provider, api_key, service").eq("workspace_id", clean_ws).eq("status", "active").execute()
                if getattr(res, "data", None):
                    ws_keys: dict[str, str] = {}
                    for row in res.data:
                        prov = row.get("provider", "openai")
                        key_val = row.get("api_key")
                        if key_val:
                            if str(key_val).startswith(("v2:env:", "v1:gcm:", "v2:byok:")):
                                try:
                                    from core.backend.services.envelope_encryption import decrypt_envelope
                                    key_val = decrypt_envelope(str(key_val), workspace_id=clean_ws)
                                except Exception as dec_err:
                                    logger.warning(f"[KeyService] Failed to decrypt key for {clean_ws}/{prov}: {dec_err}")
                                    continue
                            ws_keys[f"api_key_{prov}"] = key_val
                    if ws_keys:
                        with _tenant_keys_lock:
                            _TENANT_KEYS[clean_ws] = ws_keys
                        return dict(ws_keys)
        except Exception as e:
            logger.debug(f"[KeyService] Notice querying system_api_keys for workspace {clean_ws}: {e}")
        return {}

    keys: dict[str, str] = {}
    if not workspace_id and os.path.exists(KEYS_FILE):
        try:
            with open(KEYS_FILE) as f:
                loaded = json.load(f)
                if isinstance(loaded, dict):
                    keys = dict(loaded)
        except Exception as e:
            logger.error("api_keys_read_error", error=str(e))

    # Paranoia Layer 1: Environment variable fallback for missing or unconfigured keys
    env_mappings = {
        "api_key_openai": ["OPENAI_API_KEY"],
        "api_key_nvidia": ["NVIDIA_API_KEY"],
        "api_key_anthropic": ["ANTHROPIC_API_KEY"],
        "api_key_gemini": ["GEMINI_API_KEY"],
        "api_key_openrouter": ["OPENROUTER_API_KEY"],
        "api_key_apify": ["APIFY_TOKEN", "APIFY_API_KEY"],
        "api_key_mailsso": ["MAILSSO_KEY", "MAILSSO_API_KEY"],
        "llm_provider": ["LLM_PROVIDER"],
        "llm_model": ["LLM_MODEL"],
    }

    for key_name, env_vars in env_mappings.items():
        if not keys.get(key_name):
            for var in env_vars:
                val = os.getenv(var)
                if val:
                    keys[key_name] = val.strip()
                    break

    # If api_key_llm is missing, resolve it from the active provider's key
    if not keys.get("api_key_llm"):
        provider = (keys.get("llm_provider") or "openai").lower()
        provider_key_map = {
            "openai": "api_key_openai",
            "nvidia": "api_key_nvidia",
            "anthropic": "api_key_anthropic",
            "gemini": "api_key_gemini",
            "openrouter": "api_key_openrouter",
        }
        active_key_attr = provider_key_map.get(provider, "api_key_openai")
        if keys.get(active_key_attr):
            keys["api_key_llm"] = keys[active_key_attr]

    return keys


def update_keys(keys_data: dict[str, str], workspace_id: Optional[str] = None) -> bool:
    """
    Paranoia Layer 1 & 2: Updates keys scoped by workspace_id.
    Never overwrites global .env with a specific tenant's private API keys.
    """
    if workspace_id:
        clean_ws = str(workspace_id).strip()
        if not clean_ws:
            return False
        try:
            from core.backend.api.auth_dep import get_service_client
            from core.backend.services.envelope_encryption import encrypt_envelope
            client = get_service_client()
            if not client or not hasattr(client, "table"):
                logger.error(f"[KeyService] Cannot persist tenant keys for {clean_ws}: database client unavailable.")
                return False
            for k, v in keys_data.items():
                if k.startswith("api_key_") and v:
                    prov = k.replace("api_key_", "")
                    stored_val = str(v)
                    if not stored_val.startswith(("v2:env:", "v1:gcm:", "v2:byok:")):
                        try:
                            stored_val = encrypt_envelope(stored_val, workspace_id=clean_ws)
                        except Exception as enc_err:
                            logger.error(f"[KeyService] Refusing plaintext fallback; envelope encryption failed for {clean_ws}: {enc_err}")
                            return False
                    client.table("system_api_keys").upsert({
                        "workspace_id": clean_ws,
                        "provider": prov,
                        "api_key": stored_val,
                        "service": "ai",
                        "status": "active"
                    }).execute()
        except Exception as e:
            logger.error(f"[KeyService] Failed upserting tenant keys to system_api_keys for {clean_ws}: {e}")
            return False
        with _tenant_keys_lock:
            _TENANT_KEYS[clean_ws] = dict(keys_data)
        return True

    try:
        with open(KEYS_FILE, "w") as f:
            json.dump(keys_data, f, indent=2)
            
        # Also sync specific keys directly to the .env file so the scraper subprocesses can read them natively
        if keys_data.get("api_key_mailsso"):
            set_key(ENV_FILE, "MAILSSO_KEY", keys_data["api_key_mailsso"])
        
        if keys_data.get("api_key_apify"):
            set_key(ENV_FILE, "APIFY_TOKEN", keys_data["api_key_apify"])
            
        # Sync LLM Keys based on selected provider
        provider = keys_data.get("llm_provider", "openai")
        llm_key = keys_data.get("api_key_llm") or keys_data.get("api_key_openai", "")
        
        if provider:
            set_key(ENV_FILE, "LLM_PROVIDER", provider)
        if "llm_model" in keys_data:
            set_key(ENV_FILE, "LLM_MODEL", keys_data["llm_model"])

        if llm_key:
            if provider == "nvidia":
                set_key(ENV_FILE, "NVIDIA_API_KEY", llm_key)
            elif provider == "openrouter":
                set_key(ENV_FILE, "OPENROUTER_API_KEY", llm_key)
            elif provider == "anthropic":
                set_key(ENV_FILE, "ANTHROPIC_API_KEY", llm_key)
            elif provider == "gemini":
                set_key(ENV_FILE, "GEMINI_API_KEY", llm_key)
            else:
                set_key(ENV_FILE, "OPENAI_API_KEY", llm_key)
                
        return True
    except Exception as e:
        logger.error("api_keys_write_error", error=str(e))
        return False
