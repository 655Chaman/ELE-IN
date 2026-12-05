import logging
import time
import threading
from typing import Optional, Dict, Any, List
from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field

from core.backend.api.auth_dep import get_current_workspace, get_service_client, require_workspace_permission
from core.backend.services.credit_service import check_tier_access, get_credit_balance, check_overdraft_allowance
from campaigns.backend.services.waterfall_enrichment_service import (
    execute_waterfall_enrichment,
    list_waterfall_runs,
    get_vendor_configs,
    get_waterfall_telemetry
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/waterfall", tags=["waterfall_enrichment"])


# Pydantic Models
class EnrichSinglePayload(BaseModel):
    lead_name: str = Field(..., description="Lead full name")
    company_domain: str = Field(..., description="Company domain or website URL")
    custom_sequence: Optional[List[str]] = None


class LeadItem(BaseModel):
    name: str
    domain: str


class EnrichBatchPayload(BaseModel):
    leads: List[LeadItem]
    custom_sequence: Optional[List[str]] = None


_ALLOWED_VENDORS = ("internal_cache", "apollo", "hunter", "smtp_handshake")


def _validate_custom_sequence(custom_sequence: Optional[List[str]]) -> Optional[List[str]]:
    if custom_sequence is None:
        return None
    if not isinstance(custom_sequence, list) or len(custom_sequence) == 0:
        raise HTTPException(status_code=400, detail="custom_sequence must be a non-empty list of valid vendors")
    if len(custom_sequence) > len(_ALLOWED_VENDORS):
        raise HTTPException(
            status_code=400,
            detail=f"custom_sequence exceeds maximum allowed vendor steps ({len(_ALLOWED_VENDORS)})",
        )
    deduped: List[str] = []
    for raw_v in custom_sequence:
        slug = str(raw_v or "").strip().lower()
        if slug not in _ALLOWED_VENDORS:
            raise HTTPException(
                status_code=400,
                detail=f"Unsupported enrichment vendor '{raw_v}'. Allowed: {', '.join(_ALLOWED_VENDORS)}",
            )
        if slug not in deduped:
            deduped.append(slug)
    return deduped


def _require_enrichment_tier(workspace_id: str, supabase: Any) -> None:
    if not check_tier_access(workspace_id, "enrichment", supabase_client=supabase):
        raise HTTPException(
            status_code=403,
            detail="Waterfall enrichment requires a Pro or Enterprise plan. Please upgrade your subscription."
        )


@router.post("/enrich-single", dependencies=[Depends(require_workspace_permission("lead:edit"))])
def enrich_single_endpoint(
    payload: EnrichSinglePayload,
    workspace_id: str = Depends(get_current_workspace),
    supabase=Depends(get_service_client)
):
    """
    Executes a multi-vendor waterfall cascade for a single prospect.
    """
    # Paranoia Layer 0 & 2: Tier Gate (Pro/Enterprise requirement)
    _require_enrichment_tier(workspace_id, supabase)

    if not payload.lead_name or not payload.lead_name.strip():
        raise HTTPException(status_code=400, detail="lead_name is required and cannot be empty")
    if not payload.company_domain or not payload.company_domain.strip():
        raise HTTPException(status_code=400, detail="company_domain is required and cannot be empty")
    validated_seq = _validate_custom_sequence(payload.custom_sequence)

    # Paranoia Layer 0 & 1: Credit Preflight Check (aligned with tier-aware -500 overdraft buffer)
    balance = get_credit_balance(workspace_id, supabase_client=supabase)
    allowed, _, _ = check_overdraft_allowance(workspace_id, cost=5, supabase_client=supabase)
    if not allowed or balance < -495:
        raise HTTPException(
            status_code=402,
            detail="Insufficient credit balance for waterfall enrichment. Please top up your credits in Billing."
        )

    try:
        run = execute_waterfall_enrichment(
            lead_name=payload.lead_name,
            company_domain=payload.company_domain,
            workspace_id=workspace_id,
            custom_sequence=validated_seq,
            supabase=supabase
        )
        return {
            "success": True,
            "data": run
        }
    except HTTPException:
        raise
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))
    except Exception as e:
        logger.exception("Failed to execute single waterfall enrichment: %s", e)
        raise HTTPException(status_code=500, detail="Failed to execute waterfall enrichment.")


_batch_rate_limit_lock = threading.Lock()
_workspace_last_batch_times: Dict[str, List[float]] = {}
MAX_BATCHES_PER_MINUTE = 10
_MAX_RATE_LIMIT_WORKSPACES = 5000

@router.post("/enrich-batch", dependencies=[Depends(require_workspace_permission("lead:edit"))])
def enrich_batch_endpoint(
    payload: EnrichBatchPayload,
    workspace_id: str = Depends(get_current_workspace),
    supabase=Depends(get_service_client)
):
    """
    Batch multi-vendor waterfall enrichment across multiple target prospects.
    Paranoia Layer 0 & 1: Strict credit escrow and Token Bucket rate limiting.
    """
    # Paranoia Layer 0 & 2: Tier Gate
    _require_enrichment_tier(workspace_id, supabase)

    # Paranoia Layer 2: Empty payload handling
    if not payload.leads:
        return {
            "success": True,
            "results": [],
            "total_processed": 0,
            "matched_count": 0,
            "stopped_early": False
        }

    validated_seq = _validate_custom_sequence(payload.custom_sequence)

    # Paranoia Layer 1 & 2: Token Bucket Rate Limiting (10 batches/min per workspace, bounded registry)
    now_t = time.time()
    with _batch_rate_limit_lock:
        if len(_workspace_last_batch_times) > _MAX_RATE_LIMIT_WORKSPACES:
            stale_keys = [
                ws for ws, ts_list in _workspace_last_batch_times.items()
                if not any(now_t - t < 60.0 for t in ts_list)
            ]
            for sk in stale_keys:
                _workspace_last_batch_times.pop(sk, None)
            if len(_workspace_last_batch_times) > _MAX_RATE_LIMIT_WORKSPACES:
                for sk in list(_workspace_last_batch_times.keys())[:1000]:
                    _workspace_last_batch_times.pop(sk, None)
        timestamps = _workspace_last_batch_times.setdefault(workspace_id, [])
        _workspace_last_batch_times[workspace_id] = [t for t in timestamps if now_t - t < 60.0]
        if len(_workspace_last_batch_times[workspace_id]) >= MAX_BATCHES_PER_MINUTE:
            raise HTTPException(
                status_code=429,
                detail="Waterfall enrichment batch rate limit exceeded (max 10 batches/minute per workspace). Please stagger requests."
            )
        _workspace_last_batch_times[workspace_id].append(now_t)

    # Paranoia Layer 0 & 1: Strict Pre-Execution Credit Escrow
    balance = get_credit_balance(workspace_id, supabase_client=supabase)
    min_cost_to_start = 5
    if balance < min_cost_to_start:
        raise HTTPException(
            status_code=402,
            detail=f"Insufficient credit balance ({balance} credits). Waterfall enrichment requires at least {min_cost_to_start} positive credits to start. Please top up in Billing."
        )

    try:
        results = []
        stopped_early = False
        leads_to_process = payload.leads[:50]  # Limit 50 per batch

        for l in leads_to_process:
            # Paranoia Layer 1 & 2: Check balance mid-batch to halt before overdraft limit breach
            curr_balance = get_credit_balance(workspace_id, supabase_client=supabase)
            if curr_balance < min_cost_to_start:
                logger.warning(f"Batch enrichment halted mid-run for workspace {workspace_id} due to credit depletion (balance={curr_balance}).")
                stopped_early = True
                break

            r = execute_waterfall_enrichment(
                lead_name=l.name,
                company_domain=l.domain,
                workspace_id=workspace_id,
                custom_sequence=validated_seq,
                supabase=supabase
            )
            results.append(r)

        return {
            "success": True,
            "results": results,
            "total_processed": len(results),
            "matched_count": sum(1 for r in results if r.get("resolved_email")),
            "stopped_early": stopped_early
        }
    except HTTPException:
        raise
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))
    except Exception as e:
        logger.exception("Failed to execute batch waterfall enrichment: %s", e)
        raise HTTPException(status_code=500, detail="Failed to execute batch waterfall enrichment.")


@router.get("/runs")
def get_runs_endpoint(
    status: Optional[str] = None,
    workspace_id: str = Depends(get_current_workspace),
    supabase=Depends(get_service_client)
):
    """
    Lists historical waterfall runs with deliverability status filtering.
    """
    _require_enrichment_tier(workspace_id, supabase)
    try:
        runs = list_waterfall_runs(workspace_id=workspace_id, supabase=supabase, status_filter=status)
        return {
            "success": True,
            "runs": runs,
            "total": len(runs)
        }
    except Exception as e:
        logger.exception("Failed to retrieve waterfall runs: %s", e)
        raise HTTPException(status_code=500, detail="Failed to retrieve waterfall runs.")


@router.get("/configs")
def get_configs_endpoint(
    workspace_id: str = Depends(get_current_workspace),
    supabase=Depends(get_service_client)
):
    """
    Returns available enrichment providers, priority orders, and cost per lookup.
    """
    _require_enrichment_tier(workspace_id, supabase)
    try:
        configs = get_vendor_configs(workspace_id=workspace_id, supabase=supabase)
        return {
            "success": True,
            "configs": configs
        }
    except Exception as e:
        logger.exception("Failed to retrieve vendor configs: %s", e)
        raise HTTPException(status_code=500, detail="Failed to retrieve vendor configs.")


@router.get("/telemetry")
def get_telemetry_endpoint(
    workspace_id: str = Depends(get_current_workspace),
    supabase=Depends(get_service_client)
):
    """
    Aggregates overall match rate, lift % over single-vendor, and credits saved.
    """
    _require_enrichment_tier(workspace_id, supabase)
    try:
        telemetry = get_waterfall_telemetry(workspace_id=workspace_id, supabase=supabase)
        return {
            "success": True,
            "telemetry": telemetry
        }
    except Exception as e:
        logger.exception("Failed to retrieve waterfall telemetry: %s", e)
        raise HTTPException(status_code=500, detail="Failed to retrieve waterfall telemetry.")
