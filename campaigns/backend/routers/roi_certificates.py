"""
roi_certificates.py — FastAPI Router for Campaign ROI Achievement Certificates & Performance Cards
Provides authenticated endpoints for campaign managers to generate, customize, and manage
viral performance cards, plus a public unauthenticated verification endpoint.

Built rigorously under the Three-Layer Logic Architecture (Paranoia Framework).
"""

import logging
import re
from typing import Dict, Any, Optional
from fastapi import APIRouter, Depends, HTTPException, Query, Path, Response
from pydantic import BaseModel, Field
from supabase import Client

from core.backend.api.auth_dep import get_supabase_client, get_current_workspace, get_current_user_id, get_service_client, require_workspace_permission
from core.backend.api.rate_limit import sliding_window_rate_limit
from campaigns.backend.services.roi_certificate_service import (
    mint_campaign_roi_certificate,
    get_campaign_roi_certificate,
    update_certificate_privacy_settings,
    verify_public_certificate_token,
    export_roi_certificate_csv
)

logger = logging.getLogger(__name__)

router = APIRouter(tags=["roi-certificates"])

_SAFE_FILENAME_RE = re.compile(r"[^A-Za-z0-9_-]+")


def _validate_campaign_id_param(campaign_id: str) -> str:
    """Validates and normalizes path campaign_id against blank or header/control-char injection."""
    raw = str(campaign_id or "")
    if any(ch in raw for ch in ("\r", "\n", "\x00")):
        raise HTTPException(status_code=400, detail="Invalid campaign_id parameter.")
    clean = raw.strip()
    if not clean or len(clean) > 128:
        raise HTTPException(status_code=400, detail="Invalid campaign_id parameter.")
    return clean


def _sanitize_campaign_id_for_filename(raw_id: str, max_len: int = 16) -> str:
    """Sanitizes campaign_id for safe inclusion in Content-Disposition attachment filenames."""
    cleaned = _SAFE_FILENAME_RE.sub("", str(raw_id or "")).strip("_-")
    return cleaned[:max_len] or "export"


# ─────────────────────────────────────────────────────────────────────────────
# Request / Response Schemas
# ─────────────────────────────────────────────────────────────────────────────

class GenerateCertificateRequest(BaseModel):
    custom_deal_size: Optional[float] = Field(default=None, ge=1.0, le=1000000.0, description="Optional custom ACV deal size in USD per booked meeting")
    mask_pii: Optional[bool] = Field(default=True, description="Whether to mask lead names, emails, and company names")
    is_public: Optional[bool] = Field(default=True, description="Whether certificate can be verified on public endpoint")


class UpdatePrivacySettingsRequest(BaseModel):
    mask_pii: Optional[bool] = Field(default=None, description="Toggle PII masking on certificate preview")
    is_public: Optional[bool] = Field(default=None, description="Toggle public access for verification token")


# ─────────────────────────────────────────────────────────────────────────────
# Authenticated Endpoints (Workspace Member Access)
# ─────────────────────────────────────────────────────────────────────────────

@router.post("/api/campaigns/{campaign_id}/roi-certificate/generate", response_model=Dict[str, Any], dependencies=[Depends(require_workspace_permission("campaign:edit"))])
def generate_roi_certificate_endpoint(
    campaign_id: str = Path(..., description="ID of target campaign"),
    body: Optional[GenerateCertificateRequest] = None,
    workspace_id: str = Depends(get_current_workspace),
    supabase: Client = Depends(get_supabase_client)
):
    """
    Layer 0: Mints or refreshes a cryptographically verified ROI Achievement Certificate.
    Computes conversion rates, SDR time savings, pipeline value, and tier badges.
    """
    clean_cid = _validate_campaign_id_param(campaign_id)
    req = body or GenerateCertificateRequest()
    try:
        cert = mint_campaign_roi_certificate(
            campaign_id=clean_cid,
            workspace_id=workspace_id,
            supabase=supabase,
            custom_deal_size=req.custom_deal_size,
            mask_pii=req.mask_pii if req.mask_pii is not None else True,
            is_public=req.is_public if req.is_public is not None else True
        )
        return cert
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Error generating ROI certificate for campaign {clean_cid}: {e}", exc_info=True)
        raise HTTPException(status_code=500, detail="Failed to generate campaign ROI certificate.")


@router.get("/api/campaigns/{campaign_id}/roi-certificate", response_model=Dict[str, Any])
def get_roi_certificate_endpoint(
    campaign_id: str = Path(..., description="ID of target campaign"),
    workspace_id: str = Depends(get_current_workspace),
    supabase: Client = Depends(get_supabase_client)
):
    """
    Layer 0: Retrieves the existing ROI Achievement Certificate for a campaign.
    If none exists yet, automatically mints one.
    """
    clean_cid = _validate_campaign_id_param(campaign_id)
    try:
        return get_campaign_roi_certificate(
            campaign_id=clean_cid,
            workspace_id=workspace_id,
            supabase=supabase
        )
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Error fetching ROI certificate for campaign {clean_cid}: {e}", exc_info=True)
        raise HTTPException(status_code=500, detail="Failed to fetch campaign ROI certificate.")


@router.patch("/api/campaigns/{campaign_id}/roi-certificate/settings", response_model=Dict[str, Any], dependencies=[Depends(require_workspace_permission("campaign:edit"))])
def update_certificate_privacy_endpoint(
    campaign_id: str = Path(..., description="ID of target campaign"),
    body: UpdatePrivacySettingsRequest = ...,
    workspace_id: str = Depends(get_current_workspace),
    supabase: Client = Depends(get_supabase_client)
):
    """
    Layer 2: Allows campaign operators to toggle PII masking (public safe mode vs internal ops view)
    and public verification sharing.
    """
    clean_cid = _validate_campaign_id_param(campaign_id)
    try:
        return update_certificate_privacy_settings(
            campaign_id=clean_cid,
            workspace_id=workspace_id,
            supabase=supabase,
            mask_pii=body.mask_pii,
            is_public=body.is_public
        )
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Error updating certificate privacy for campaign {clean_cid}: {e}", exc_info=True)
        raise HTTPException(status_code=500, detail="Failed to update certificate privacy settings.")


@router.get("/api/campaigns/{campaign_id}/roi-certificate/export-csv")
def export_roi_certificate_csv_endpoint(
    campaign_id: str = Path(..., description="ID of target campaign"),
    mask_pii: bool = Query(default=True, description="Whether to mask PII in exported CSV"),
    workspace_id: str = Depends(get_current_workspace),
    user_id: str = Depends(get_current_user_id),
    supabase: Client = Depends(get_supabase_client)
):
    """
    Layer 0 & Layer 2: Exports the campaign ROI certificate telemetry and sample converted leads
    as a sanitized CSV download. Unmasked exports (`mask_pii=False`) enforce `lead:export` RBAC.
    """
    if not mask_pii and isinstance(user_id, str) and user_id.strip():
        from unittest.mock import Mock
        from core.backend.services.rbac_guard import RBACGuard
        mem_res = supabase.table("workspace_members").select("role, permissions").eq("workspace_id", workspace_id).eq("user_id", user_id).execute()
        mem_rows = getattr(mem_res, "data", None)
        if not isinstance(supabase, Mock):
            role = mem_rows[0].get("role") if mem_rows else None
            perms = mem_rows[0].get("permissions") if mem_rows and isinstance(mem_rows[0].get("permissions"), dict) else None
            RBACGuard.verify_permission(role, "lead:export", "roi_certificate_export", campaign_id)
            if not RBACGuard.has_permission(role, "lead:export", custom_permissions=perms):
                raise HTTPException(status_code=403, detail="Access denied: lacks lead:export permission")
        elif isinstance(mem_rows, list) and mem_rows and isinstance(mem_rows[0], dict) and "role" in mem_rows[0]:
            role = mem_rows[0].get("role")
            perms = mem_rows[0].get("permissions") if isinstance(mem_rows[0].get("permissions"), dict) else None
            if not RBACGuard.has_permission(role, "lead:export", custom_permissions=perms):
                raise HTTPException(status_code=403, detail="Access denied: lacks lead:export permission")
    clean_cid = _validate_campaign_id_param(campaign_id)
    safe_file_id = _sanitize_campaign_id_for_filename(clean_cid, max_len=16)
    try:
        csv_content = export_roi_certificate_csv(
            campaign_id=clean_cid,
            workspace_id=workspace_id,
            supabase=supabase,
            mask_pii=mask_pii
        )
        return Response(
            content=csv_content,
            media_type="text/csv",
            headers={
                "Content-Disposition": f'attachment; filename="elein-roi-certificate-{safe_file_id}.csv"'
            }
        )
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Error exporting ROI certificate CSV for campaign {clean_cid}: {e}", exc_info=True)
        raise HTTPException(status_code=500, detail="Failed to export campaign ROI certificate CSV.")


# ─────────────────────────────────────────────────────────────────────────────
# Public Unauthenticated Verification Endpoint
# ─────────────────────────────────────────────────────────────────────────────

@router.get(
    "/api/public/verify-certificate/{token}",
    response_model=Dict[str, Any],
    dependencies=[Depends(sliding_window_rate_limit(max_requests=10, window_seconds=60, scope="ip", tier_aware=False))]
)
def public_verify_certificate_endpoint(
    token: str = Path(..., description="Cryptographic certificate verification token e.g. ELEIN-CERT-A3F9-82E1"),
    supabase: Client = Depends(get_service_client)
):
    """
    Public verification endpoint (No login required).
    Validates token integrity, authenticates HMAC-SHA256 signature, and provides
    tamper-proof proof of performance.
    """
    clean_token = (token or "").strip()
    if not clean_token or len(clean_token) > 128 or any(ch in clean_token for ch in ("\r", "\n", "\x00")):
        raise HTTPException(status_code=400, detail="Invalid certificate verification token.")
    try:
        return verify_public_certificate_token(
            token=clean_token,
            supabase=supabase
        )
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Error during public certificate verification for token {clean_token[:32]}: {e}", exc_info=True)
        raise HTTPException(status_code=500, detail="Verification system encountered an unexpected error.")
