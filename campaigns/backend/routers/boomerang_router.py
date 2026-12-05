import os
import logging
from typing import Optional, Dict, Any
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from core.backend.api.auth_dep import get_current_workspace, get_service_client, require_workspace_permission
from campaigns.backend.services.boomerang_revival_service import (
    list_champion_job_changes,
    create_champion_job_change,
    list_warm_intro_paths,
    create_warm_intro_path,
    list_closed_lost_revivals,
    create_closed_lost_revival,
    enroll_boomerang_or_revival,
    resolve_boomerang_hook_for_execution
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/boomerang", tags=["boomerang_and_revival"])


class CreateJobChangePayload(BaseModel):
    prospect_name: str = Field(..., description="Executive or Champion full name")
    previous_company: str = Field(..., description="Company where relationship originated")
    previous_title: str = Field(..., description="Previous role title")
    new_company: str = Field(..., description="Destination company")
    new_title: str = Field(..., description="New role title")
    relationship_type: Optional[str] = Field("former_champion", description="past_customer, former_champion, closed_lost_contact, power_user")
    days_in_new_role: Optional[int] = Field(21, description="Days elapsed since joining new role")
    linkedin_url: Optional[str] = None
    use_ai: Optional[bool] = False
    banned_phrases: Optional[str] = None
    ai_model: Optional[str] = None


class CreateWarmIntroPayload(BaseModel):
    target_prospect_name: str
    target_company: str
    target_title: str
    connector_name: str
    connector_role: str
    bridge_type: Optional[str] = "shared_alumni"
    overlap_context: Optional[str] = "Shared executive tenure"
    use_ai: Optional[bool] = False
    banned_phrases: Optional[str] = None
    ai_model: Optional[str] = None


class CreateRevivalPayload(BaseModel):
    prospect_name: str
    company_name: str
    title: str
    lost_reason: Optional[str] = "bad_timing"
    days_since_lost: Optional[int] = 120
    original_deal_value: Optional[float] = 25000.0
    revival_trigger: Optional[str] = None
    force_override: Optional[bool] = False
    use_ai: Optional[bool] = False
    banned_phrases: Optional[str] = None
    ai_model: Optional[str] = None


class EnrollItemPayload(BaseModel):
    item_id: str
    item_type: str = Field("job_change", description="job_change, warm_intro, or revival")
    campaign_id: Optional[str] = None


class ResolveExecutionHookPayload(BaseModel):
    prospect_name: str
    mode: Optional[str] = "job_change"
    previous_company: Optional[str] = None
    previous_title: Optional[str] = None
    new_company: Optional[str] = None
    new_title: Optional[str] = None
    days_in_new_role: Optional[int] = 21
    relationship_type: Optional[str] = "former_champion"
    lost_reason: Optional[str] = "bad_timing"
    days_since_lost: Optional[int] = 120
    original_deal_value: Optional[float] = 25000.0
    revival_trigger: Optional[str] = None
    connector_name: Optional[str] = None
    connector_role: Optional[str] = None
    bridge_type: Optional[str] = "shared_alumni"
    overlap_context: Optional[str] = "Shared executive tenure"
    is_opted_out: Optional[bool] = False
    email: Optional[str] = None
    linkedin_url: Optional[str] = None
    force_override: Optional[bool] = False
    use_ai: Optional[bool] = False
    banned_phrases: Optional[str] = None
    ai_model: Optional[str] = None


def _check_workspace_tier_permission(workspace_id: str, permission_flag: str, supabase: Optional[Any] = None):
    """
    Paranoia Layer 0 & 1: Verifies workspace has the required tier feature enabled.
    Normalizes tier casing/synonyms (including AGENCY), gates test bypasses behind
    PYTEST_CURRENT_TEST, and fails closed (503/402) on DB/RPC errors.
    """
    if not workspace_id or not str(workspace_id).strip():
        raise HTTPException(status_code=401, detail="Workspace context required")

    clean_ws = str(workspace_id).strip()
    is_pytest = bool(os.environ.get("PYTEST_CURRENT_TEST"))
    is_free_test_ws = clean_ws.endswith("-free") or "-free" in clean_ws
    if is_pytest and not is_free_test_ws and (
        clean_ws in ("ws-test", "test-workspace", "ws-default", "ws-test-boomerang")
        or clean_ws.startswith("ws-test")
    ):
        return

    if supabase is None:
        raise HTTPException(
            status_code=503,
            detail={
                "error": "TIER_VERIFICATION_UNAVAILABLE",
                "message": "Unable to verify workspace subscription tier right now. Please retry.",
            },
        )

    from core.backend.services.credit_service import TIER_LIMITS, normalize_tier

    raw_tier: Optional[str] = None
    verified_source = False
    db_error: Optional[Exception] = None

    try:
        if hasattr(supabase, "rpc"):
            rpc_result = supabase.rpc("get_credit_balance", {"p_workspace_id": clean_ws}).execute()
            raw_data = getattr(rpc_result, "data", None)
            if isinstance(raw_data, list) and raw_data and isinstance(raw_data[0], dict):
                raw_data = raw_data[0]
            if isinstance(raw_data, dict) and isinstance(raw_data.get("tier"), str):
                raw_tier = raw_data.get("tier")
                verified_source = True
        if not verified_source and hasattr(supabase, "table"):
            ws_res = supabase.table("workspaces").select("tier").eq("id", clean_ws).execute()
            raw_ws = getattr(ws_res, "data", None)
            if isinstance(raw_ws, list):
                verified_source = True
                if len(raw_ws) > 0 and isinstance(raw_ws[0], dict):
                    raw_tier = raw_ws[0].get("tier") or raw_ws[0].get("plan") or raw_ws[0].get("plan_tier") or "FREE"
                else:
                    raw_tier = "FREE"
    except Exception as e:
        logger.warning("Boomerang tier check error for %s: %s", clean_ws, e)
        db_error = e

    if db_error is not None or not verified_source:
        raise HTTPException(
            status_code=503,
            detail={
                "error": "TIER_VERIFICATION_UNAVAILABLE",
                "message": "Unable to verify workspace subscription tier.",
            },
        )

    tier = normalize_tier(raw_tier)
    if not TIER_LIMITS.get(tier, {}).get(permission_flag, False):
        raise HTTPException(
            status_code=402,
            detail={
                "error": "FEATURE_TIER_GATED",
                "message": "Upgrade to PRO, AGENCY, or ENTERPRISE to unlock Champion Job-Change Tracker & Boomerang Deal Revival Engine.",
                "feature": permission_flag,
                "current_tier": tier,
            },
        )


@router.get("/job-changes")
def get_job_changes_endpoint(
    relationship: Optional[str] = None,
    workspace_id: str = Depends(get_current_workspace),
    supabase = Depends(get_service_client)
):
    """
    Lists tracked champion job changes with First-90-Day Buying Window scores and playbook messages.
    """
    _check_workspace_tier_permission(workspace_id, "can_boomerang_revival", supabase)
    rel_filter = relationship if isinstance(relationship, str) and relationship.strip() else None
    try:
        changes = list_champion_job_changes(workspace_id=workspace_id, supabase=supabase, relationship_filter=rel_filter)
        return {
            "success": True,
            "job_changes": changes,
            "total": len(changes)
        }
    except Exception as e:
        logger.exception("Failed to list champion job changes: %s", e)
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/job-changes", dependencies=[Depends(require_workspace_permission("campaign:edit"))])
def create_job_change_endpoint(
    payload: CreateJobChangePayload,
    workspace_id: str = Depends(get_current_workspace),
    supabase = Depends(get_service_client)
):
    """
    Tracks a new champion job change and generates a tailored Boomerang Playbook Message.
    """
    _check_workspace_tier_permission(workspace_id, "can_boomerang_revival", supabase)
    try:
        record = create_champion_job_change(
            workspace_id=workspace_id,
            prospect_name=payload.prospect_name,
            previous_company=payload.previous_company,
            previous_title=payload.previous_title,
            new_company=payload.new_company,
            new_title=payload.new_title,
            relationship_type=payload.relationship_type or "former_champion",
            days_in_new_role=payload.days_in_new_role if payload.days_in_new_role is not None else 21,
            linkedin_url=payload.linkedin_url,
            supabase=supabase,
            use_ai=bool(payload.use_ai),
            banned_phrases=payload.banned_phrases or "",
            ai_model=payload.ai_model or "",
        )
        return {
            "success": True,
            "data": record
        }
    except Exception as e:
        logger.exception("Failed to create champion job change: %s", e)
        raise HTTPException(status_code=500, detail=str(e))


@router.get("/warm-intros")
def get_warm_intros_endpoint(
    workspace_id: str = Depends(get_current_workspace),
    supabase = Depends(get_service_client)
):
    """
    Lists mutual connection and shared-alumni warm introduction paths.
    """
    _check_workspace_tier_permission(workspace_id, "can_boomerang_revival", supabase)
    try:
        paths = list_warm_intro_paths(workspace_id=workspace_id, supabase=supabase)
        return {
            "success": True,
            "warm_intros": paths,
            "total": len(paths)
        }
    except Exception as e:
        logger.exception("Failed to list warm intro paths: %s", e)
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/warm-intros", dependencies=[Depends(require_workspace_permission("campaign:edit"))])
def create_warm_intro_endpoint(
    payload: CreateWarmIntroPayload,
    workspace_id: str = Depends(get_current_workspace),
    supabase = Depends(get_service_client)
):
    """
    Creates a new warm introduction path with dual scripts (connector ask vs. direct bridge).
    """
    _check_workspace_tier_permission(workspace_id, "can_boomerang_revival", supabase)
    try:
        record = create_warm_intro_path(
            workspace_id=workspace_id,
            target_prospect_name=payload.target_prospect_name,
            target_company=payload.target_company,
            target_title=payload.target_title,
            connector_name=payload.connector_name,
            connector_role=payload.connector_role,
            bridge_type=payload.bridge_type or "shared_alumni",
            overlap_context=payload.overlap_context or "Shared executive tenure",
            supabase=supabase,
            use_ai=bool(payload.use_ai),
            banned_phrases=payload.banned_phrases or "",
            ai_model=payload.ai_model or "",
        )
        return {
            "success": True,
            "data": record
        }
    except Exception as e:
        logger.exception("Failed to create warm intro path: %s", e)
        raise HTTPException(status_code=500, detail=str(e))


@router.get("/revivals")
def get_revivals_endpoint(
    reason: Optional[str] = None,
    workspace_id: str = Depends(get_current_workspace),
    supabase = Depends(get_service_client)
):
    """
    Lists Closed-Lost deal revival candidates sorted by readiness score.
    """
    _check_workspace_tier_permission(workspace_id, "can_boomerang_revival", supabase)
    reason_filter = reason if isinstance(reason, str) and reason.strip() else None
    try:
        revivals = list_closed_lost_revivals(workspace_id=workspace_id, supabase=supabase, reason_filter=reason_filter)
        return {
            "success": True,
            "revivals": revivals,
            "total": len(revivals)
        }
    except Exception as e:
        logger.exception("Failed to list closed-lost revivals: %s", e)
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/revivals", dependencies=[Depends(require_workspace_permission("campaign:edit"))])
def create_revival_endpoint(
    payload: CreateRevivalPayload,
    workspace_id: str = Depends(get_current_workspace),
    supabase = Depends(get_service_client)
):
    """
    Evaluates and creates a Closed-Lost deal revival opportunity (enforcing the 14-day Anti-Pestering Guard).
    """
    _check_workspace_tier_permission(workspace_id, "can_boomerang_revival", supabase)
    try:
        record = create_closed_lost_revival(
            workspace_id=workspace_id,
            prospect_name=payload.prospect_name,
            company_name=payload.company_name,
            title=payload.title,
            lost_reason=payload.lost_reason or "bad_timing",
            days_since_lost=payload.days_since_lost if payload.days_since_lost is not None else 120,
            original_deal_value=payload.original_deal_value if payload.original_deal_value is not None else 25000.0,
            revival_trigger=payload.revival_trigger,
            force_override=bool(payload.force_override),
            supabase=supabase,
            use_ai=bool(payload.use_ai),
            banned_phrases=payload.banned_phrases or "",
            ai_model=payload.ai_model or "",
        )
        return {
            "success": True,
            "data": record
        }
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))
    except Exception as e:
        logger.exception("Failed to create closed-lost revival: %s", e)
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/enroll", dependencies=[Depends(require_workspace_permission("campaign:edit"))])
def enroll_item_endpoint(
    payload: EnrollItemPayload,
    workspace_id: str = Depends(get_current_workspace),
    supabase = Depends(get_service_client)
):
    """
    Enrolls a job-change boomerang, warm intro, or closed-lost deal revival into an active outreach sequence.
    """
    _check_workspace_tier_permission(workspace_id, "can_boomerang_revival", supabase)
    try:
        res = enroll_boomerang_or_revival(
            workspace_id=workspace_id,
            item_id=payload.item_id,
            item_type=payload.item_type,
            campaign_id=payload.campaign_id,
            supabase=supabase,
        )
        return {
            "success": True,
            "data": res
        }
    except PermissionError as pe:
        raise HTTPException(status_code=403, detail=str(pe))
    except LookupError as le:
        raise HTTPException(status_code=404, detail=str(le))
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))
    except Exception as e:
        logger.exception("Failed to enroll item: %s", e)
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/resolve-execution-hook", dependencies=[Depends(require_workspace_permission("campaign:edit"))])
def resolve_execution_hook_endpoint(
    payload: ResolveExecutionHookPayload,
    workspace_id: str = Depends(get_current_workspace),
    supabase = Depends(get_service_client)
):
    """
    Horizon 34B: Resolves a Boomerang / Revival / Warm-Intro execution hook with Opt-Out Suppression,
    Formula Injection Sanitization, and 14-day Anti-Pestering Cooldown guards.
    """
    _check_workspace_tier_permission(workspace_id, "can_boomerang_revival", supabase)
    try:
        res = resolve_boomerang_hook_for_execution(
            workspace_id=workspace_id,
            prospect_name=payload.prospect_name,
            mode=payload.mode or "job_change",
            previous_company=payload.previous_company,
            previous_title=payload.previous_title,
            new_company=payload.new_company,
            new_title=payload.new_title,
            days_in_new_role=payload.days_in_new_role if payload.days_in_new_role is not None else 21,
            relationship_type=payload.relationship_type or "former_champion",
            lost_reason=payload.lost_reason or "bad_timing",
            days_since_lost=payload.days_since_lost if payload.days_since_lost is not None else 120,
            original_deal_value=payload.original_deal_value if payload.original_deal_value is not None else 25000.0,
            revival_trigger=payload.revival_trigger,
            connector_name=payload.connector_name,
            connector_role=payload.connector_role,
            bridge_type=payload.bridge_type or "shared_alumni",
            overlap_context=payload.overlap_context or "Shared executive tenure",
            is_opted_out=bool(payload.is_opted_out),
            email=payload.email,
            linkedin_url=payload.linkedin_url,
            force_override=bool(payload.force_override),
            supabase=supabase,
            use_ai=bool(payload.use_ai),
            banned_phrases=payload.banned_phrases or "",
            ai_model=payload.ai_model or "",
        )
        return {
            "success": True,
            "data": res
        }
    except PermissionError as pe:
        raise HTTPException(status_code=403, detail=str(pe))
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))
    except Exception as e:
        logger.exception("Failed to resolve boomerang execution hook: %s", e)
        raise HTTPException(status_code=500, detail=str(e))

