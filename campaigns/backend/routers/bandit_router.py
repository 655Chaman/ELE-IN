import os
import logging
from typing import Optional, Dict, Any, List
from fastapi import APIRouter, Depends, HTTPException, Query, Response
from pydantic import BaseModel, Field

from core.backend.api.auth_dep import get_current_workspace, get_service_client, require_workspace_permission
from campaigns.backend.services.bandit_service import (
    get_or_create_experiment,
    select_variant_thompson_sampling,
    record_variant_feedback,
    mutate_self_healing_variant,
    add_custom_variant,
    archive_variant,
    export_bandit_telemetry_csv
)
from campaigns.backend.services.trigger_radar_service import (
    get_trigger_radar_events,
    enroll_lead_from_trigger,
    dismiss_trigger_event,
    generate_trigger_icebreaker,
    export_trigger_radar_csv,
    ingest_trigger_radar_signal,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/bandit", tags=["bandit_optimizer"])


# Pydantic Schemas
class SelectVariantPayload(BaseModel):
    campaign_id: Optional[str] = None
    node_id: Optional[str] = None
    lead_id: Optional[str] = None


class RecordFeedbackPayload(BaseModel):
    variant_id: str
    outcome: str = Field(..., description="positive_reply | meeting_booked | objection | unsubscribe | no_reply")
    decay_factor: Optional[float] = 1.0


class MutateVariantPayload(BaseModel):
    parent_variant_id: str
    mutation_theme: Optional[str] = "social_proof_metric"
    channel: Optional[str] = "linkedin"
    touchpoint_id: Optional[str] = None
    retire_parent: Optional[bool] = False
    banned_phrases: Optional[str] = None
    use_ai: Optional[bool] = False
    ai_model: Optional[str] = None


class EnrollTriggerPayload(BaseModel):
    trigger_event_id: str
    campaign_id: str
    custom_icebreaker: Optional[str] = None


class DismissTriggerPayload(BaseModel):
    trigger_event_id: str


class IngestTriggerSignalPayload(BaseModel):
    prospect_name: str = Field(..., max_length=160)
    company_name: str = Field(..., max_length=160)
    event_type: str = Field("NEW_ROLE", description="NEW_ROLE | FUNDING_ROUND | PROMOTION | HIRING_SURGE")
    event_data: Optional[Dict[str, Any]] = None
    lead_id: Optional[str] = None
    linkedin_url: Optional[str] = None
    detected_at: Optional[str] = None
    auto_enroll_campaign_id: Optional[str] = None
    max_signal_age_days: Optional[int] = 90


class AddVariantPayload(BaseModel):
    campaign_id: Optional[str] = None
    name: str = Field(..., max_length=120, description="Descriptive angle name")
    template_text: Optional[str] = Field(default="", max_length=2000, description="Outreach template copy")
    arm_type: Optional[str] = "full_message"
    banned_phrases: Optional[str] = None
    use_ai: Optional[bool] = False
    ai_model: Optional[str] = None
    channel: Optional[str] = "linkedin"


def _check_workspace_tier_permission(workspace_id: str, permission_flag: str, supabase: Optional[Any] = None):
    """
    Paranoia Layer 0 & 1: Verifies workspace has the required tier feature enabled.
    Normalizes tier casing/synonyms (including AGENCY), gates test bypasses strictly behind
    PYTEST_CURRENT_TEST, and fails closed (503/402) on DB unavailability.
    """
    if not workspace_id or not str(workspace_id).strip():
        raise HTTPException(status_code=401, detail="Workspace context required")

    clean_ws = str(workspace_id).strip()
    is_pytest = bool(os.environ.get("PYTEST_CURRENT_TEST"))
    is_free_test_ws = clean_ws.endswith("-free") or "-free" in clean_ws
    if is_pytest and not is_free_test_ws and (
        clean_ws in ("ws-test", "test-workspace", "ws-default", "ws-test-bandit")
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
    db_error: Optional[Exception] = None
    verified_source = False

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
        logger.warning("Bandit tier check query error for %s: %s", clean_ws, e)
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
    tier_perm = TIER_LIMITS.get(tier, {}).get(permission_flag, False)
    if not tier_perm:
        raise HTTPException(
            status_code=402,
            detail={
                "error": "FEATURE_TIER_GATED",
                "message": f"This action requires a Pro, Agency, or Enterprise subscription ({permission_flag}).",
                "required_tier": "PRO",
                "current_tier": tier,
            },
        )


@router.get("/experiments")
def get_experiment_stats(
    campaign_id: Optional[str] = None,
    workspace_id: str = Depends(get_current_workspace),
    supabase=Depends(get_service_client)
):
    """
    Paranoia Layer 0 & 1: Retrieves bandit experiment with Bayesian posteriors,
    win probabilities, and arm degradation states.
    """
    _check_workspace_tier_permission(workspace_id, "can_use_bandit_optimizer", supabase)
    try:
        data = select_variant_thompson_sampling(
            workspace_id,
            campaign_id,
            supabase=supabase,
            compute_win_probs=True,
        )
        return {
            "status": "success",
            "data": data
        }
    except HTTPException:
        raise
    except PermissionError as pe:
        raise HTTPException(status_code=403, detail=str(pe))
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))
    except Exception as e:
        logger.error(f"Error fetching bandit experiment: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/select-variant", dependencies=[Depends(require_workspace_permission("campaign:edit"))])
def select_variant_endpoint(
    payload: SelectVariantPayload,
    workspace_id: str = Depends(get_current_workspace),
    supabase=Depends(get_service_client)
):
    """
    Paranoia Layer 0 & 1: Executes Thompson Sampling draw for a live lead outreach send.
    """
    _check_workspace_tier_permission(workspace_id, "can_use_bandit_optimizer", supabase)
    try:
        result = select_variant_thompson_sampling(workspace_id, payload.campaign_id, supabase=supabase)
        return {
            "status": "success",
            "selected_variant_id": result["selected_variant_id"],
            "selected_variant": result["selected_variant"],
            "template_text": result["template_text"],
            "all_arms": result["all_arms"]
        }
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Error selecting variant via Thompson Sampling: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/feedback", dependencies=[Depends(require_workspace_permission("campaign:edit"))])
def record_feedback_endpoint(
    payload: RecordFeedbackPayload,
    workspace_id: str = Depends(get_current_workspace),
    supabase=Depends(get_service_client)
):
    """
    Paranoia Layer 0 & 2: Ingests lead response feedback and updates Beta parameters.
    """
    _check_workspace_tier_permission(workspace_id, "can_use_bandit_optimizer", supabase)
    try:
        result = record_variant_feedback(
            variant_id=payload.variant_id,
            outcome=payload.outcome,
            workspace_id=workspace_id,
            decay_factor=payload.decay_factor if payload.decay_factor is not None else 1.0,
            supabase=supabase
        )
        return result
    except PermissionError as pe:
        raise HTTPException(status_code=403, detail=str(pe))
    except LookupError as le:
        raise HTTPException(status_code=404, detail=str(le))
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Error recording variant feedback: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/mutate-variant", dependencies=[Depends(require_workspace_permission("campaign:edit"))])
def mutate_variant_endpoint(
    payload: MutateVariantPayload,
    workspace_id: str = Depends(get_current_workspace),
    supabase=Depends(get_service_client)
):
    """
    Paranoia Layer 0 & 2: Spawns next-generation mutated challenger variant from parent arm.
    """
    _check_workspace_tier_permission(workspace_id, "can_use_bandit_optimizer", supabase)
    try:
        result = mutate_self_healing_variant(
            parent_variant_id=payload.parent_variant_id,
            workspace_id=workspace_id,
            mutation_theme=payload.mutation_theme or "social_proof_metric",
            channel=payload.channel or "linkedin",
            touchpoint_id=payload.touchpoint_id,
            retire_parent=bool(payload.retire_parent),
            supabase=supabase,
            banned_phrases=payload.banned_phrases,
            use_ai=bool(payload.use_ai),
            ai_model=payload.ai_model,
        )
        return result
    except PermissionError as pe:
        raise HTTPException(status_code=403, detail=str(pe))
    except LookupError as le:
        raise HTTPException(status_code=404, detail=str(le))
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Error mutating self-healing variant: {e}")
        raise HTTPException(status_code=500, detail=str(e))


# Trigger Radar Endpoints
@router.get("/triggers/radar")
def get_trigger_radar_endpoint(
    status: Optional[str] = None,
    event_type: Optional[str] = None,
    workspace_id: str = Depends(get_current_workspace),
    supabase=Depends(get_service_client)
):
    """
    Paranoia Layer 0 & 1: Live feed of detected career moves, promotions, and funding rounds.
    """
    _check_workspace_tier_permission(workspace_id, "can_use_trigger_radar", supabase)
    try:
        events = get_trigger_radar_events(
            workspace_id=workspace_id,
            status_filter=status,
            event_type_filter=event_type,
            supabase=supabase
        )
        return {
            "status": "success",
            "count": len(events),
            "events": events
        }
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Error fetching trigger radar: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/triggers/ingest", dependencies=[Depends(require_workspace_permission("campaign:edit"))])
def ingest_trigger_signal_endpoint(
    payload: IngestTriggerSignalPayload,
    workspace_id: str = Depends(get_current_workspace),
    supabase=Depends(get_service_client),
):
    """
    Horizon 32: Ingests a live career-move, funding-round, promotion, or hiring-surge signal,
    with stale-signal expiration guards, deduplication, and optional 1-step auto-enrollment.
    """
    _check_workspace_tier_permission(workspace_id, "can_use_trigger_radar", supabase)
    try:
        result = ingest_trigger_radar_signal(
            workspace_id=workspace_id,
            prospect_name=payload.prospect_name,
            company_name=payload.company_name,
            event_type=payload.event_type,
            event_data=payload.event_data,
            lead_id=payload.lead_id,
            linkedin_url=payload.linkedin_url,
            detected_at=payload.detected_at,
            auto_enroll_campaign_id=payload.auto_enroll_campaign_id,
            max_signal_age_days=payload.max_signal_age_days if payload.max_signal_age_days is not None else 90,
            supabase=supabase,
        )
        return result
    except HTTPException:
        raise
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))
    except Exception as e:
        logger.error(f"Error ingesting trigger signal: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/triggers/enroll", dependencies=[Depends(require_workspace_permission("campaign:edit"))])
def enroll_trigger_endpoint(
    payload: EnrollTriggerPayload,
    workspace_id: str = Depends(get_current_workspace),
    supabase=Depends(get_service_client)
):
    """
    Paranoia Layer 0 & 2: 1-click enroll lead from trigger radar into target campaign.
    """
    _check_workspace_tier_permission(workspace_id, "can_use_trigger_radar", supabase)
    try:
        result = enroll_lead_from_trigger(
            trigger_event_id=payload.trigger_event_id,
            campaign_id=payload.campaign_id,
            workspace_id=workspace_id,
            custom_icebreaker=payload.custom_icebreaker,
            supabase=supabase
        )
        return result
    except PermissionError as pe:
        raise HTTPException(status_code=403, detail=str(pe))
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Error enrolling trigger lead: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/triggers/dismiss", dependencies=[Depends(require_workspace_permission("campaign:edit"))])
def dismiss_trigger_endpoint(
    payload: DismissTriggerPayload,
    workspace_id: str = Depends(get_current_workspace),
    supabase=Depends(get_service_client)
):
    """
    Paranoia Layer 0 & 2: Dismisses an irrelevant trigger event.
    """
    _check_workspace_tier_permission(workspace_id, "can_use_trigger_radar", supabase)
    try:
        result = dismiss_trigger_event(
            trigger_event_id=payload.trigger_event_id,
            workspace_id=workspace_id,
            supabase=supabase
        )
        return result
    except PermissionError as pe:
        raise HTTPException(status_code=403, detail=str(pe))
    except LookupError as le:
        raise HTTPException(status_code=404, detail=str(le))
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Error dismissing trigger event: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/variants", dependencies=[Depends(require_workspace_permission("campaign:edit"))])
def add_custom_variant_endpoint(
    payload: AddVariantPayload,
    workspace_id: str = Depends(get_current_workspace),
    supabase=Depends(get_service_client)
):
    """
    Paranoia Layer 0 & 2: Registers an operator-authored copy variant into the Thompson Bandit pool.
    """
    _check_workspace_tier_permission(workspace_id, "can_use_bandit_optimizer", supabase)
    try:
        result = add_custom_variant(
            workspace_id=workspace_id,
            campaign_id=payload.campaign_id,
            name=payload.name,
            template_text=payload.template_text or "",
            arm_type=payload.arm_type or "full_message",
            supabase=supabase,
            banned_phrases=payload.banned_phrases,
            use_ai=bool(payload.use_ai),
            ai_model=payload.ai_model,
            channel=payload.channel or "linkedin",
        )
        return result
    except HTTPException:
        raise
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))
    except Exception as e:
        logger.error(f"Error adding custom copy variant: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/variants/{variant_id}/archive", dependencies=[Depends(require_workspace_permission("campaign:edit"))])
def archive_variant_endpoint(
    variant_id: str,
    workspace_id: str = Depends(get_current_workspace),
    supabase=Depends(get_service_client)
):
    """
    Paranoia Layer 0, 1 & 2 (Flaw M-01): Soft-archives a copy variant arm (tombstoning).
    Removes it from the active Thompson Sampling pool for new touches while preserving historical attribution.
    """
    _check_workspace_tier_permission(workspace_id, "can_use_bandit_optimizer", supabase)
    try:
        result = archive_variant(variant_id=variant_id, workspace_id=workspace_id, supabase=supabase)
        return result
    except PermissionError as pe:
        raise HTTPException(status_code=403, detail=str(pe))
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Error archiving variant: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.get("/experiments/export-csv", dependencies=[Depends(require_workspace_permission("lead:export"))])
def export_bandit_csv_endpoint(
    campaign_id: Optional[str] = None,
    workspace_id: str = Depends(get_current_workspace),
    supabase=Depends(get_service_client)
):
    """
    Paranoia Layer 0 & 2: Exports sanitized Bayesian Bandit arms and credible intervals as CSV.
    """
    _check_workspace_tier_permission(workspace_id, "can_use_bandit_optimizer", supabase)
    try:
        csv_data = export_bandit_telemetry_csv(
            workspace_id=workspace_id,
            campaign_id=campaign_id,
            supabase=supabase
        )
        return Response(
            content=csv_data,
            media_type="text/csv",
            headers={"Content-Disposition": f"attachment; filename=bandit_arms_{workspace_id[:8]}.csv"}
        )
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Error exporting bandit telemetry CSV: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.get("/triggers/export-csv", dependencies=[Depends(require_workspace_permission("lead:export"))])
def export_triggers_csv_endpoint(
    status: Optional[str] = None,
    event_type: Optional[str] = None,
    workspace_id: str = Depends(get_current_workspace),
    supabase=Depends(get_service_client)
):
    """
    Paranoia Layer 0 & 2: Exports sanitized career and funding trigger radar events as CSV.
    """
    _check_workspace_tier_permission(workspace_id, "can_use_trigger_radar", supabase)
    try:
        csv_data = export_trigger_radar_csv(
            workspace_id=workspace_id,
            status_filter=status,
            event_type_filter=event_type,
            supabase=supabase
        )
        return Response(
            content=csv_data,
            media_type="text/csv",
            headers={"Content-Disposition": f"attachment; filename=trigger_radar_{workspace_id[:8]}.csv"}
        )
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Error exporting trigger radar CSV: {e}")
        raise HTTPException(status_code=500, detail=str(e))
