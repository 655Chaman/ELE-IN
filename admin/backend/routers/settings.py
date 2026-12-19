import json
import os
import uuid
from fastapi import APIRouter, Request, Depends, HTTPException
from pydantic import BaseModel
from typing import List, Dict, Any, Optional
from core.backend.core.security import limiter
from core.backend.api.auth_dep import get_service_client, get_current_user_id, require_superadmin

router = APIRouter(prefix="", tags=["settings"])


# Shared platform AI Key Pool removed: Ele-in is strictly BYOK-only (per-workspace vault in /api/knowledge/ai).

# -------- Legacy Non-AI Settings --------

SETTINGS_FILE = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), "app_settings.json")

class APISettings(BaseModel):
    api_key_apify: str = ""
    api_key_mailsso: str = ""

def _load_settings() -> dict:
    if not os.path.exists(SETTINGS_FILE):
        return {}
    try:
        with open(SETTINGS_FILE) as f:
            return json.load(f)
    except Exception:
        return {}

def _save_settings(data: dict):
    with open(SETTINGS_FILE, "w") as f:
        json.dump(data, f, indent=2)

@router.get("/")
@limiter.limit("100/minute")
async def get_settings(request: Request, _auth: str = Depends(require_superadmin)):
    settings = _load_settings()
    masked_settings = {}
    for key, value in settings.items():
        if value is not None and value != "":
            str_val = str(value)
            masked_settings[key] = f"****{str_val[-4:]}" if len(str_val) > 4 else "****"
        else:
            masked_settings[key] = ""
    return masked_settings

@router.post("/")
@limiter.limit("100/minute")
async def save_settings(request: Request, payload: APISettings, _auth: str = Depends(require_superadmin)):
    settings = _load_settings()
    update_data = payload.dict()
    for key, value in update_data.items():
        if value and not value.startswith("****"):
            settings[key] = value
            
    _save_settings(settings)
    return {"success": True, "message": "Settings saved successfully"}
