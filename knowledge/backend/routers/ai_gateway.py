from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from typing import Dict, Any, Optional, List, Tuple
import logging
import re
from datetime import datetime, timezone

from core.backend.api.auth_dep import get_supabase_client, get_current_workspace, get_service_client, require_workspace_role, require_workspace_permission
from supabase import Client
from core.backend.services.credit_service import check_tier_access, TIER_LIMITS, normalize_tier
from knowledge.backend.services.byok_vault import (
    encrypt_byok_key,
    decrypt_byok_key,
    validate_byok_key,
    InvalidKeyFormatError,
    VaultDecryptionError
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/knowledge/ai", tags=["AI Gateway & BYOK"])

# Catalog of available LLM routing choices
AVAILABLE_AI_MODELS = [
    {
        "id": "Auto-Route (Recommended)",
        "name": "Task-Adaptive Auto-Route",
        "provider": "Your BYOK Provider",
        "description": "Dynamic routing to optimal model on your connected BYOK provider per subtask (synthesis, scoring, drafting).",
        "is_pro": False,
        "cost_in": "$0.10 - $0.35",
        "cost_out": "$0.10 - $0.35",
        "latency": "< 800ms",
        "context_window": "32K",
    },
    {
        "id": "DeepSeek-R1",
        "name": "DeepSeek-R1 Reasoning",
        "provider": "DeepSeek",
        "description": "Chain-of-thought reasoning for objection handling and ICP angle discovery.",
        "is_pro": True,
        "cost_in": "$0.55",
        "cost_out": "$2.19",
        "latency": "1.2s - 2.5s",
        "context_window": "64K",
    },
    {
        "id": "Nemotron-4 340B",
        "name": "NVIDIA Nemotron-4 340B",
        "provider": "NVIDIA",
        "description": "High-parameter enterprise sales synthesis, persona alignment, and executive tone.",
        "is_pro": True,
        "cost_in": "$4.20",
        "cost_out": "$4.20",
        "latency": "900ms - 1.8s",
        "context_window": "128K",
    },
    {
        "id": "Llama 3.2 11B",
        "name": "Meta Llama 3.2 11B",
        "provider": "Meta",
        "description": "Low-latency outreach generation and fast personalization for active campaigns.",
        "is_pro": True,
        "cost_in": "$0.16",
        "cost_out": "$0.16",
        "latency": "< 450ms",
        "context_window": "128K",
    },
    {
        "id": "GPT-4o Mini (BYOK)",
        "name": "GPT-4o Mini (BYOK / NIM)",
        "provider": "OpenAI / NIM",
        "description": "Structured JSON extraction, intent classification, and multi-step workflow routing.",
        "is_pro": True,
        "cost_in": "$0.15",
        "cost_out": "$0.60",
        "latency": "600ms - 1.2s",
        "context_window": "128K",
    },
    {
        "id": "Kimi 32K",
        "name": "Moonshot Kimi 32K",
        "provider": "Moonshot / NIM",
        "description": "Long-context digestion for whitepapers, proposals, and technical collateral.",
        "is_pro": True,
        "cost_in": "$0.30",
        "cost_out": "$0.30",
        "latency": "1.0s - 2.0s",
        "context_window": "32K",
    },
]

SUPPORTED_BYOK_PROVIDERS = ["openai", "anthropic", "deepseek", "groq", "openrouter", "nvidia", "gemini"]

# Layer 1 Environmental Fallback in-memory map
_FALLBACK_AI_SETTINGS: Dict[str, Dict[str, Any]] = {}


def _get_workspace_tier(supabase: Client, workspace_id: str) -> str:
    """Helper to fetch verified normalized workspace subscription tier."""
    try:
        try:
            ws_res = supabase.table("workspaces").select("tier, plan").eq("id", workspace_id).limit(1).execute()
        except Exception:
            ws_res = supabase.table("workspaces").select("tier").eq("id", workspace_id).limit(1).execute()
        if ws_res.data:
            raw = ws_res.data[0].get("tier") or ws_res.data[0].get("plan")
            if raw:
                return normalize_tier(raw)
    except Exception:
        pass
    return "FREE"


class AISettingsUpdateRequest(BaseModel):
    default_model: Optional[str] = None
    byok_provider: Optional[str] = None
    byok_key: Optional[str] = None
    remove_byok: Optional[bool] = False
    temperature: Optional[float] = Field(default=None, ge=0.0, le=2.0)


class TestKeyRequest(BaseModel):
    provider: str
    api_key: str
    live_check: bool = False


@router.get("/settings")
def get_ai_settings(
    supabase: Client = Depends(get_supabase_client),
    workspace_id: str = Depends(get_current_workspace)
):
    """
    Retrieve current workspace AI configuration:
    Selected default model, BYOK connection state, token limits, and available models catalog.
    """
    tier = _get_workspace_tier(supabase, workspace_id)
    can_models = check_tier_access(workspace_id, "ai_models")
    can_byok = True  # BYOK is unlocked on all tiers
    can_telemetry = check_tier_access(workspace_id, "ai_telemetry")

    settings_row = None
    try:
        res = supabase.table("workspace_ai_settings").select(
            "default_model, byok_provider, byok_key_last_chars, temperature, max_tokens_budget, updated_at"
        ).eq("workspace_id", workspace_id).limit(1).execute()
        if res.data:
            settings_row = res.data[0]
    except Exception as e:
        logger.debug(f"[AIGateway] workspace_ai_settings query fallback: {e}")
        settings_row = _FALLBACK_AI_SETTINGS.get(workspace_id)

    if not settings_row:
        settings_row = {
            "default_model": "Auto-Route (Recommended)",
            "byok_provider": None,
            "byok_key_last_chars": None,
            "temperature": 0.7,
            "max_tokens_budget": 2000000,
        }

    last_chars = settings_row.get("byok_key_last_chars")
    has_byok = bool(last_chars and settings_row.get("byok_provider"))
    masked_key = f"••••••••••••{last_chars}" if last_chars else None

    return {
        "status": "success",
        "workspace_id": workspace_id,
        "tier": tier,
        "can_choose_ai_models": can_models,
        "can_byok_ai_keys": can_byok,
        "can_view_token_telemetry": can_telemetry,
        "default_model": settings_row.get("default_model", "Auto-Route (Recommended)"),
        "byok_provider": settings_row.get("byok_provider"),
        "byok_key_masked": masked_key,
        "has_byok": has_byok,
        "temperature": settings_row.get("temperature", 0.7),
        "max_tokens_budget": settings_row.get("max_tokens_budget", 2000000),
        "available_models": AVAILABLE_AI_MODELS,
    }


@router.put("/settings", dependencies=[Depends(require_workspace_role(["owner", "admin"]))])
def update_ai_settings(
    payload: AISettingsUpdateRequest,
    supabase: Client = Depends(get_supabase_client),
    workspace_id: str = Depends(get_current_workspace)
):
    """
    Update workspace default AI model, BYOK credentials, and inference parameters.
    Layer 0: Core update.
    Layer 1: Environmental DB failure fallback.
    Layer 2: Human paranoia tier gating and credential safety.
    """
    can_models = check_tier_access(workspace_id, "ai_models")

    # Layer 2: Model choice entitlement check
    if payload.default_model and payload.default_model != "Auto-Route (Recommended)" and not can_models:
        raise HTTPException(
            status_code=403,
            detail="Advanced AI model selection is exclusive to Growth Pro and Enterprise workspaces. Please upgrade to select specialized reasoning engines."
        )

    update_dict: Dict[str, Any] = {
        "updated_at": datetime.now(timezone.utc).isoformat()
    }

    if payload.default_model is not None:
        valid_model_ids = [m["id"] for m in AVAILABLE_AI_MODELS]
        if payload.default_model not in valid_model_ids:
            raise HTTPException(status_code=400, detail=f"Invalid AI model selected: {payload.default_model}")
        update_dict["default_model"] = payload.default_model

    if payload.temperature is not None:
        update_dict["temperature"] = payload.temperature

    if payload.remove_byok:
        update_dict["byok_provider"] = None
        update_dict["byok_key_ciphertext"] = None
        update_dict["byok_key_last_chars"] = None
    elif payload.byok_key:
        provider = (payload.byok_provider or "openai").lower()
        if provider not in SUPPORTED_BYOK_PROVIDERS:
            raise HTTPException(status_code=400, detail=f"Unsupported provider: {provider}. Supported: {', '.join(SUPPORTED_BYOK_PROVIDERS)}")

        try:
            clean_key = validate_byok_key(provider, payload.byok_key)
            encrypted_key = encrypt_byok_key(clean_key, workspace_id=workspace_id)
        except InvalidKeyFormatError as ike:
            raise HTTPException(status_code=400, detail=str(ike))
        except Exception as err:
            logger.error(f"[AIGateway] Failed to encrypt BYOK key: {err}")
            raise HTTPException(status_code=500, detail="Internal error encrypting BYOK credentials.")

        update_dict["byok_provider"] = provider
        update_dict["byok_key_ciphertext"] = encrypted_key
        update_dict["byok_key_last_chars"] = clean_key[-4:]

    # Fetch existing row first so partial updates preserve BYOK & default_model state in response
    existing_row: Dict[str, Any] = {}
    try:
        existing_res = supabase.table("workspace_ai_settings").select(
            "default_model, byok_provider, byok_key_last_chars, temperature, max_tokens_budget"
        ).eq("workspace_id", workspace_id).limit(1).execute()
        if existing_res and isinstance(getattr(existing_res, "data", None), list) and existing_res.data:
            existing_row = dict(existing_res.data[0])
    except Exception:
        existing_row = dict(_FALLBACK_AI_SETTINGS.get(workspace_id, {}))

    # Layer 1: Attempt upsert into DB; if table missing, fall back to memory
    persisted_ok = False
    try:
        check = supabase.table("workspace_ai_settings").select("workspace_id").eq("workspace_id", workspace_id).execute()
        if check.data:
            supabase.table("workspace_ai_settings").update(update_dict).eq("workspace_id", workspace_id).execute()
        else:
            insert_data = {"workspace_id": workspace_id, **update_dict}
            supabase.table("workspace_ai_settings").insert(insert_data).execute()
        persisted_ok = True
        _FALLBACK_AI_SETTINGS.pop(workspace_id, None)
    except Exception as e:
        logger.warning(f"[AIGateway] Failed DB upsert, falling back to memory: {e}")
        current = _FALLBACK_AI_SETTINGS.get(workspace_id, {
            "default_model": "Auto-Route (Recommended)",
            "byok_provider": None,
            "byok_key_last_chars": None,
            "temperature": 0.7,
            "max_tokens_budget": 2000000,
        })
        current.update(update_dict)
        _FALLBACK_AI_SETTINGS[workspace_id] = current

    if payload.remove_byok or payload.byok_key:
        try:
            from knowledge.backend.services.elein_ai_service import invalidate_byok_client_cache
            invalidate_byok_client_cache()
        except Exception:
            pass

    # Merge existing & updated fields cleanly so partial updates never mask active BYOK state
    if payload.remove_byok:
        effective_provider = None
        last_chars = None
    elif payload.byok_key:
        effective_provider = update_dict.get("byok_provider")
        last_chars = update_dict.get("byok_key_last_chars")
    else:
        effective_provider = existing_row.get("byok_provider")
        last_chars = existing_row.get("byok_key_last_chars")

    masked_key = f"••••••••••••{last_chars}" if (last_chars and effective_provider) else None
    effective_model = update_dict.get(
        "default_model",
        payload.default_model or existing_row.get("default_model") or "Auto-Route (Recommended)",
    )

    return {
        "status": "success",
        "persisted": persisted_ok,
        "default_model": effective_model,
        "byok_provider": effective_provider,
        "byok_key_masked": masked_key,
        "has_byok": bool(masked_key),
    }


def get_decrypted_workspace_byok_key(supabase: Client, workspace_id: str) -> Optional[Tuple[str, str]]:
    """
    Retrieves and decrypts the active BYOK API key for a workspace.
    Returns (provider, decrypted_api_key) or None if no active key exists.
    """
    row = None
    try:
        res = supabase.table("workspace_ai_settings").select(
            "byok_provider, byok_key_ciphertext"
        ).eq("workspace_id", workspace_id).limit(1).execute()
        if res.data:
            row = res.data[0]
    except Exception as e:
        logger.debug(f"[AIGateway] Error fetching workspace_ai_settings for decryption: {e}")
        row = _FALLBACK_AI_SETTINGS.get(workspace_id)

    if not row:
        return None

    provider = row.get("byok_provider")
    ciphertext = row.get("byok_key_ciphertext")
    if not provider or not ciphertext:
        return None

    try:
        decrypted = decrypt_byok_key(ciphertext, workspace_id=workspace_id)
        if decrypted:
            return provider, decrypted
    except Exception as e:
        logger.error(f"[AIGateway] Failed to decrypt BYOK key for workspace {workspace_id}: {e}")
        return None

    return None


@router.post("/test-key", dependencies=[Depends(require_workspace_role(["owner", "admin"]))])
def test_byok_key(
    payload: TestKeyRequest,
    supabase: Client = Depends(get_supabase_client),
    workspace_id: str = Depends(get_current_workspace)
):
    """
    Validate provider API key format and signature.
    """
    provider = payload.provider.lower()
    if provider not in SUPPORTED_BYOK_PROVIDERS:
        raise HTTPException(status_code=400, detail=f"Unsupported provider: {provider}")

    try:
        clean_key = validate_byok_key(provider, payload.api_key)
    except InvalidKeyFormatError as ike:
        raise HTTPException(status_code=400, detail=str(ike))

    live_verified = False
    if payload.live_check:
        # Layer 1 & 2 (Flaw 4.5): Perform real lightweight handshake with provider
        try:
            if provider == "openai":
                from openai import OpenAI
                client = OpenAI(api_key=clean_key, timeout=5.0)
                client.models.list()
                live_verified = True
            elif provider == "deepseek":
                from openai import OpenAI
                client = OpenAI(api_key=clean_key, base_url="https://api.deepseek.com", timeout=5.0)
                client.models.list()
                live_verified = True
            elif provider == "anthropic":
                import urllib.request
                req = urllib.request.Request(
                    "https://api.anthropic.com/v1/models",
                    headers={"x-api-key": clean_key, "anthropic-version": "2023-06-01"}
                )
                with urllib.request.urlopen(req, timeout=5.0) as resp:  # nosec B310
                    if resp.status == 200:
                        live_verified = True
            elif provider == "groq":
                import urllib.request
                req = urllib.request.Request(
                    "https://api.groq.com/openai/v1/models",
                    headers={"Authorization": f"Bearer {clean_key}", "User-Agent": "Ele-in-Gateway/1.0"}
                )
                with urllib.request.urlopen(req, timeout=5.0) as resp:  # nosec B310
                    if resp.status == 200:
                        live_verified = True
            elif provider == "openrouter":
                import urllib.request
                req = urllib.request.Request(
                    "https://openrouter.ai/api/v1/key",
                    headers={"Authorization": f"Bearer {clean_key}", "User-Agent": "Ele-in-Gateway/1.0"}
                )
                with urllib.request.urlopen(req, timeout=5.0) as resp:  # nosec B310
                    if resp.status == 200:
                        live_verified = True
            elif provider == "nvidia":
                import json as _json
                import urllib.request
                models_req = urllib.request.Request(
                    "https://integrate.api.nvidia.com/v1/models",
                    headers={"User-Agent": "Ele-in-Gateway/1.0"}
                )
                probe_model = None
                with urllib.request.urlopen(models_req, timeout=5.0) as mresp:  # nosec B310
                    mdata = _json.loads(mresp.read().decode("utf-8", "ignore"))
                    all_ids = [
                        m.get("id") for m in (mdata.get("data") or [])
                        if isinstance(m, dict) and m.get("id")
                    ]
                    preferred = [
                        mid for mid in all_ids
                        if any(k in mid.lower() for k in ("llama", "nemotron", "deepseek", "qwen", "mistral"))
                        and not any(s in mid.lower() for s in ("embed", "rerank", "parse", "ocr", "reward", "retriever", "vl-"))
                    ]
                    candidates = preferred or all_ids
                    if candidates:
                        probe_model = candidates[0]
                if probe_model:
                    req = urllib.request.Request(
                        "https://integrate.api.nvidia.com/v1/chat/completions",
                        data=_json.dumps({
                            "model": probe_model,
                            "messages": [{"role": "user", "content": "ping"}],
                            "max_tokens": 1,
                        }).encode("utf-8"),
                        headers={
                            "Authorization": f"Bearer {clean_key}",
                            "Content-Type": "application/json",
                            "User-Agent": "Ele-in-Gateway/1.0",
                        },
                        method="POST",
                    )
                    with urllib.request.urlopen(req, timeout=5.0) as resp:  # nosec B310
                        if resp.status == 200:
                            live_verified = True
            elif provider == "gemini":
                import urllib.request
                req = urllib.request.Request(
                    "https://generativelanguage.googleapis.com/v1beta/models",
                    headers={"x-goog-api-key": clean_key, "User-Agent": "Ele-in-Gateway/1.0"}
                )
                with urllib.request.urlopen(req, timeout=5.0) as resp:  # nosec B310
                    if resp.status == 200:
                        live_verified = True
        except Exception as conn_err:
            err_msg = str(conn_err)
            err_body = ""
            if hasattr(conn_err, "read"):
                try:
                    err_body = conn_err.read().decode("utf-8", "ignore")[:500]
                except Exception:
                    err_body = ""
            combined = f"{err_msg} {err_body}".lower()
            if any(tok in combined for tok in (
                "401", "403", "auth", "unauthorized", "authorization failed",
                "invalid_api_key", "api_key_invalid", "api key not valid", "invalid x-api-key",
            )):
                raise HTTPException(status_code=400, detail=f"Live validation failed: Invalid or inactive {provider.capitalize()} API key.")
            logger.warning(f"[AIGateway] Live check skipped due to network/timeout: {conn_err}")

    return {
        "status": "success",
        "valid": True,
        "live_verified": live_verified,
        "provider": provider,
        "last_chars": clean_key[-4:],
        "message": f"Successfully validated {provider.capitalize()} API key format." + (" (Live provider verified)" if live_verified else "")
    }


@router.get("/telemetry", dependencies=[Depends(require_workspace_permission("analytics:view"))])
def get_ai_token_telemetry(
    supabase: Client = Depends(get_supabase_client),
    workspace_id: str = Depends(get_current_workspace)
):
    """
    Aggregates granular AI token telemetry, compute expenditure ($),
    model usage breakdown, and recent generation audit trail.
    """
    can_telemetry = check_tier_access(workspace_id, "ai_telemetry")
    tier = _get_workspace_tier(supabase, workspace_id)

    if not can_telemetry:
        # Layer 2: Return locked state with authentic empty metrics
        return {
            "status": "success",
            "is_locked": True,
            "tier": tier,
            "total_tokens": 0,
            "total_cost": 0.0,
            "total_calls": 0,
            "monthly_token_budget": 500000,
            "model_breakdown": [],
            "recent_generations": [],
            "upgrade_required": True,
            "message": "AI Token Cost Telemetry is locked on the Free tier. Upgrade to Growth Pro to access real-time inference telemetry and cost accounting."
        }

    try:
        res = supabase.table("ai_generations").select(
            "id, model, tokens_used, cost, created_at, prompt, output"
        ).eq("workspace_id", workspace_id).order("created_at", desc=True).limit(200).execute()
        
        rows = res.data or []
    except Exception as e:
        logger.warning(f"[AIGateway] Failed querying ai_generations: {e}")
        rows = []

    total_tokens = sum(int(r.get("tokens_used") or 0) for r in rows)
    total_cost = sum(float(r.get("cost") or 0.0) for r in rows)
    total_calls = len(rows)

    # Calculate model breakdown
    models_dict: Dict[str, Dict[str, Any]] = {}
    for r in rows:
        m = r.get("model") or "unknown"
        if m not in models_dict:
            models_dict[m] = {"model": m, "count": 0, "tokens": 0, "cost": 0.0}
        models_dict[m]["count"] += 1
        models_dict[m]["tokens"] += int(r.get("tokens_used") or 0)
        models_dict[m]["cost"] += float(r.get("cost") or 0.0)

    model_breakdown = sorted(
        [
            {
                "model": v["model"],
                "count": v["count"],
                "tokens": v["tokens"],
                "cost": round(v["cost"], 4),
            }
            for v in models_dict.values()
        ],
        key=lambda x: x["tokens"],
        reverse=True
    )

    recent_generations = [
        {
            "id": r.get("id"),
            "model": r.get("model", "unknown"),
            "tokens_used": int(r.get("tokens_used") or 0),
            "cost": round(float(r.get("cost") or 0.0), 5),
            "prompt_preview": (r.get("prompt") or "")[:120],
            "output_preview": (r.get("output") or "")[:120],
            "created_at": r.get("created_at"),
        }
        for r in rows[:15]
    ]

    configured_budget = None
    try:
        s_res = supabase.table("workspace_ai_settings").select("max_tokens_budget").eq("workspace_id", workspace_id).limit(1).execute()
        if s_res.data and s_res.data[0].get("max_tokens_budget"):
            configured_budget = int(s_res.data[0]["max_tokens_budget"])
    except Exception:
        pass
    default_budget = 5000000 if tier in ("ENTERPRISE", "SCALE", "UNLIMITED") else (3000000 if tier == "AGENCY" else 2000000)

    return {
        "status": "success",
        "is_locked": False,
        "tier": tier,
        "total_tokens": total_tokens,
        "total_cost": round(total_cost, 4),
        "total_calls": total_calls,
        "monthly_token_budget": configured_budget or default_budget,
        "model_breakdown": model_breakdown,
        "recent_generations": recent_generations,
    }
