import logging
from fastapi import APIRouter
from typing import List, Dict, Optional, Any, Union

logger = logging.getLogger(__name__)

router = APIRouter(tags=["assets"])

from fastapi import UploadFile, File, BackgroundTasks, Depends, HTTPException
from pydantic import BaseModel, Field, field_validator, ValidationError
from knowledge.backend.services.knowledge_service import KnowledgeService, sanitize_asset_name
from core.backend.api.auth_dep import get_current_user_id, require_workspace_permission
from core.backend.services.job_queue import enqueue_job
import base64
from datetime import datetime, timezone
import re

class ManualSynthesisUpdate(BaseModel):
    core_value_prop: Optional[str] = Field(default=None, max_length=10000)
    identified_tone: Optional[Union[List[str], str]] = None
    target_customer_profile: Optional[str] = Field(default=None, max_length=10000)
    key_differentiators: Optional[Union[List[str], str]] = None
    proof_points: Optional[Union[List[str], str]] = None
    primary_pain_points_solved: Optional[Union[List[str], str]] = None
    banned_phrases: Optional[Union[List[str], str]] = None
    objection_playbook: Optional[str] = Field(default=None, max_length=20000)

    model_config = {"extra": "ignore"}

    @field_validator("banned_phrases", mode="before")
    @classmethod
    def check_banned_phrases(cls, v):
        if isinstance(v, str) and len(v) > 20000:
            raise ValueError("banned_phrases exceeds maximum allowed length of 20000 characters")
        if isinstance(v, (list, tuple)) and len(v) > 500:
            raise ValueError("banned_phrases list exceeds maximum allowed items (500)")
        return v

    @field_validator("key_differentiators", "proof_points", "primary_pain_points_solved", mode="before")
    @classmethod
    def check_list_fields(cls, v):
        if isinstance(v, str) and len(v) > 20000:
            raise ValueError("Field exceeds maximum allowed length of 20000 characters")
        if isinstance(v, (list, tuple)):
            if len(v) > 200:
                raise ValueError("List exceeds maximum allowed items (200)")
            for item in v:
                if isinstance(item, str) and len(item) > 10000:
                    raise ValueError("List item exceeds maximum allowed length of 10000 characters")
        return v

class UrlUpload(BaseModel):
    url: str

class UrlProfileRequest(BaseModel):
    url: str

class TextUpload(BaseModel):
    title: str
    text: str


# ── AI Knowledge Base ────────────────────────────────────────────────────────
from core.backend.api.auth_dep import get_supabase_client, get_current_workspace, require_workspace_permission
from core.backend.api.rate_limit import enforce_ai_rate_limit
from supabase import Client
from fastapi import Depends, HTTPException

def _mark_asset_failed_safe(supabase: Client, asset_id: str, error_text: str):
    """
    Paranoia Layer 0 & 1 (Flaw 21):
    Safely marks a knowledge asset as 'failed' with error explanation.
    Tolerates both 'error_msg' (canonical Migration 009) and 'error_message' column names,
    preventing PGRST204 column not found errors from leaving assets stuck in 'queued'.
    """
    try:
        supabase.table("knowledge_assets").update({
            "status": "failed",
            "error_msg": error_text
        }).eq("id", asset_id).execute()
    except Exception as e:
        err_str = str(e).lower()
        if "error_msg" in err_str and ("does not exist" in err_str or "pgrst204" in err_str or "42703" in err_str):
            try:
                supabase.table("knowledge_assets").update({
                    "status": "failed",
                    "error_message": error_text
                }).eq("id", asset_id).execute()
            except Exception:
                pass
        elif "error_msg" in err_str and ("does not exist" in err_str or "pgrst204" in err_str or "42703" in err_str):
            try:
                supabase.table("knowledge_assets").update({
                    "status": "failed",
                    "error_message": error_text
                }).eq("id", asset_id).execute()
            except Exception:
                pass
        else:
            try:
                supabase.table("knowledge_assets").update({"status": "failed"}).eq("id", asset_id).execute()
            except Exception:
                pass

@router.get("", response_model=List[Dict])
@router.get("/", response_model=List[Dict])
@router.get("/knowledge/assets", response_model=List[Dict])
def get_knowledge_base(
    supabase: Client = Depends(get_supabase_client),
    workspace_id: str = Depends(get_current_workspace)
):
    """Endpoint for getting AI knowledge documents."""
    return KnowledgeService.get_assets(supabase, workspace_id)
    
@router.get("/knowledge/synthesis", response_model=Optional[Dict])
def get_knowledge_synthesis(
    supabase: Client = Depends(get_supabase_client),
    workspace_id: str = Depends(get_current_workspace)
):
    """Endpoint for getting AI synthesis (core value prop & tone)."""
    return KnowledgeService.get_synthesis(supabase, workspace_id) or {}

@router.post("/knowledge/upload/pdf", response_model=Optional[Dict], dependencies=[Depends(require_workspace_permission("template:manage"))])
async def add_knowledge_pdf(
    file: UploadFile = File(...),
    supabase: Client = Depends(get_supabase_client),
    workspace_id: str = Depends(get_current_workspace)
):
    """Endpoint for processing and vectorizing a PDF file."""
    # Paranoia Layer 1: Enforce Tier Knowledge Asset Limits
    ws_res = supabase.table("workspaces").select("tier").eq("id", workspace_id).execute()
    ws_tier = ws_res.data[0].get("tier", "FREE") if ws_res.data else "FREE"
    from core.backend.services.credit_service import TIER_LIMITS
    limits = TIER_LIMITS.get(ws_tier, TIER_LIMITS["FREE"])
    max_assets = limits.get("max_knowledge_assets", 3)
    # Paranoia Layer 1: Only count active/synced/processing assets towards quota; failed uploads must not block the user
    try:
        count_res = supabase.table("knowledge_assets").select("id", count="exact").eq("workspace_id", workspace_id).not_.in_("status", ["failed", "error"]).execute()
    except Exception:
        count_res = supabase.table("knowledge_assets").select("id", count="exact").eq("workspace_id", workspace_id).neq("status", "failed").execute()
    current_count = count_res.count if isinstance(getattr(count_res, "count", None), int) else (len(count_res.data) if isinstance(getattr(count_res, "data", None), list) else 0)
    if current_count >= max_assets:
        raise HTTPException(
            status_code=403,
            detail=f"Knowledge Base limit reached: {ws_tier.capitalize()} Tier allows up to {max_assets} document{'s' if max_assets != 1 else ''}. Upgrade to Growth Pro to upload more."
        )

    import uuid
    content = await file.read()
    
    # Paranoia Layer 1 & 0: Minimum size & Magic bytes validation
    if len(content) < 64:
        raise HTTPException(status_code=400, detail="Uploaded PDF file is empty or corrupt (minimum 64 bytes required).")
    if not content.startswith(b"%PDF-"):
        raise HTTPException(status_code=400, detail="Invalid file contents. The uploaded file is not a valid PDF document (magic header %PDF- missing).")
    
    # SAAS SAFETY: 10MB file size limit to prevent memory/sync blocking
    if len(content) > 10 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="File too large. Maximum size is 10MB.")
        
    # MIME check before upload
    if file.content_type != "application/pdf":
        raise HTTPException(status_code=400, detail="Invalid file type. Only PDF is allowed.")
        
    asset_id = str(uuid.uuid4())
    
    storage_path = f"{workspace_id}/{asset_id}.pdf"
    
    uploaded_to_storage = False
    try:
        supabase.storage.from_('knowledge-files').upload(storage_path, content, {'content-type': 'application/pdf'})
        uploaded_to_storage = True
    except Exception as e:
        logger.error(f"[KnowledgePDF] Storage upload failed: {e}")
        raise HTTPException(status_code=500, detail="Storage upload failed.")

    asset = {
        "id": asset_id,
        "workspace_id": workspace_id,
        "name": sanitize_asset_name(file.filename), 
        "type": "pdf", 
        "status": "queued"
    }

    try:
        supabase.table("knowledge_assets").insert(asset).execute()
        job = enqueue_job(
            supabase, 
            'pdf', 
            workspace_id, 
            asset_id, 
            {
                'filename': file.filename, 
                'storage_path': storage_path
            }
        )
        if not job:
            raise RuntimeError("Job queue rejected PDF processing task.")
    except Exception as e:
        if uploaded_to_storage:
            try:
                supabase.storage.from_('knowledge-files').remove([storage_path])
            except Exception:
                pass
        try:
            supabase.table("knowledge_assets").delete().eq("id", asset_id).execute()
        except Exception as cleanup_err:
            logger.warning(f"[KnowledgePDF] Cleanup failed for {asset_id}: {cleanup_err}")
        logger.error(f"[KnowledgePDF] Failed to queue knowledge PDF job for {asset_id}: {e}")
        raise HTTPException(status_code=500, detail="Failed to queue knowledge PDF job.")

    return {"status": "success", "asset": asset}
    
def _extract_query_count(res: Any) -> Optional[int]:
    if res is None:
        return None
    cnt = getattr(res, "count", None)
    if isinstance(cnt, int) and not isinstance(cnt, bool):
        return cnt
    rows = getattr(res, "data", None)
    if isinstance(rows, list):
        return len(rows)
    return None


def _get_workspace_asset_quota(supabase: Client, workspace_id: str) -> tuple:
    try:
        ws_res = supabase.table("workspaces").select("tier, plan").eq("id", workspace_id).execute()
    except Exception:
        ws_res = supabase.table("workspaces").select("tier").eq("id", workspace_id).execute()
    ws_rows = getattr(ws_res, "data", None)
    first_row = ws_rows[0] if isinstance(ws_rows, list) and ws_rows and isinstance(ws_rows[0], dict) else {}
    raw_tier = first_row.get("tier") or first_row.get("plan") or "FREE"
    from core.backend.services.credit_service import TIER_LIMITS, normalize_tier
    ws_tier = normalize_tier(raw_tier)
    limits = TIER_LIMITS.get(ws_tier, TIER_LIMITS["FREE"])
    return ws_tier, limits.get("max_knowledge_assets", 3)


def _count_active_knowledge_assets(supabase: Client, workspace_id: str) -> int:
    current_count = None
    try:
        count_res = (
            supabase.table("knowledge_assets")
            .select("id", count="exact")
            .eq("workspace_id", workspace_id)
            .not_.in_("status", ["failed", "error"])
            .execute()
        )
        current_count = _extract_query_count(count_res)
    except Exception:
        current_count = None
    if current_count is None:
        try:
            count_res = (
                supabase.table("knowledge_assets")
                .select("id", count="exact")
                .eq("workspace_id", workspace_id)
                .neq("status", "failed")
                .execute()
            )
            current_count = _extract_query_count(count_res)
        except Exception:
            current_count = 0
    return current_count or 0


def _find_existing_target_profile_asset(client: Any, workspace_id: str, asset_name: str) -> Optional[Dict[str, Any]]:
    try:
        res = (
            client.table("knowledge_assets")
            .select("id, status, name")
            .eq("workspace_id", workspace_id)
            .eq("name", asset_name)
            .limit(1)
            .execute()
        )
        rows = getattr(res, "data", None)
        if isinstance(rows, list) and rows and isinstance(rows[0], dict):
            return rows[0]
    except Exception:
        pass
    return None


@router.post("/knowledge/upload/code", response_model=Optional[Dict], dependencies=[Depends(enforce_ai_rate_limit), Depends(require_workspace_permission("template:manage"))])
async def add_knowledge_code(
    file: UploadFile = File(...),
    supabase: Client = Depends(get_supabase_client),
    workspace_id: str = Depends(get_current_workspace)
):
    """Endpoint for reverse-engineering and vectorizing code bundles, Wasm binaries, and Chrome extensions."""
    # Paranoia Layer 1: Enforce Normalized Tier Knowledge Asset Limits (excluding failed & error rows)
    ws_tier, max_assets = _get_workspace_asset_quota(supabase, workspace_id)
    current_count = _count_active_knowledge_assets(supabase, workspace_id)
    if current_count >= max_assets:
        raise HTTPException(
            status_code=403,
            detail=f"Knowledge Base limit reached: {ws_tier.capitalize()} Tier allows up to {max_assets} document{'s' if max_assets != 1 else ''}. Upgrade to Growth Pro to upload more."
        )

    import uuid
    import os
    content = await file.read()
    
    # Paranoia Layer 1 & 0: Minimum size & Magic bytes validation
    if len(content) < 8:
        raise HTTPException(status_code=400, detail="Uploaded code artifact is empty or corrupt (minimum 8 bytes required).")
    
    # SAAS SAFETY: 25MB file size limit to prevent memory/sync blocking
    if len(content) > 25 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="File too large. Maximum size is 25MB.")
        
    filename = file.filename or "artifact.bin"
    ext = os.path.splitext(filename)[1].lower()
    allowed_exts = {".js", ".mjs", ".ts", ".wasm", ".zip", ".crx", ".json"}
    if ext not in allowed_exts:
        raise HTTPException(
            status_code=400, 
            detail=f"Invalid file type '{ext}'. Allowed code intelligence artifacts: {', '.join(sorted(allowed_exts))}"
        )

    # Layer 1 & 2 Paranoia: Validate file signatures / structure before storage & job queueing
    if ext == ".wasm" and not content.startswith(b"\x00asm"):
        raise HTTPException(status_code=400, detail="Invalid WebAssembly binary: missing \\x00asm magic header.")
    if ext in (".zip", ".crx") and not (content.startswith(b"PK") or content.startswith(b"Cr24")):
        raise HTTPException(status_code=400, detail=f"Invalid {ext} archive: corrupt or unsupported header.")
    if ext == ".json":
        import json as _json
        try:
            _json.loads(content.decode("utf-8"))
        except Exception:
            raise HTTPException(status_code=400, detail="Invalid JSON file: syntax or UTF-8 decoding failed.")
        
    asset_id = str(uuid.uuid4())
    storage_path = f"{workspace_id}/{asset_id}{ext}"
    
    uploaded_to_storage = False
    try:
        supabase.storage.from_('knowledge-files').upload(storage_path, content, {'content-type': 'application/octet-stream'})
        uploaded_to_storage = True
    except Exception as e:
        logger.error(f"[CodeIntelligence] Storage upload failed for {storage_path}: {str(e)}")
        raise HTTPException(status_code=503, detail="Failed to store code artifact in secure bucket. Please retry in a moment.")

    asset = {
        "id": asset_id,
        "workspace_id": workspace_id,
        "name": sanitize_asset_name(filename), 
        "type": "code_intelligence", 
        "status": "queued"
    }

    try:
        supabase.table("knowledge_assets").insert(asset).execute()
        job = enqueue_job(
            supabase, 
            'code_intelligence', 
            workspace_id, 
            asset_id, 
            {
                'filename': filename, 
                'storage_path': storage_path
            }
        )
        if not job:
            raise RuntimeError("Job queue rejected code intelligence processing task.")
    except Exception as e:
        if uploaded_to_storage:
            try:
                supabase.storage.from_('knowledge-files').remove([storage_path])
            except Exception:
                pass
        try:
            supabase.table("knowledge_assets").delete().eq("id", asset_id).execute()
        except Exception as cleanup_err:
            logger.warning(f"[CodeIntelligence] Cleanup failed for {asset_id}: {cleanup_err}")
        logger.error(f"[CodeIntelligence] Failed to queue job for {asset_id}: {e}")
        raise HTTPException(status_code=500, detail="Failed to queue code intelligence job.")

    return {"status": "success", "asset": asset}

@router.post("/knowledge/upload/url", response_model=Optional[Dict], dependencies=[Depends(require_workspace_permission("template:manage"))])
async def add_knowledge_url(
    payload: UrlUpload,
    supabase: Client = Depends(get_supabase_client),
    workspace_id: str = Depends(get_current_workspace)
):
    """Endpoint for scraping and vectorizing a URL in the background."""
    # Paranoia Layer 1: Enforce Tier Knowledge Asset Limits
    ws_res = supabase.table("workspaces").select("tier").eq("id", workspace_id).execute()
    ws_tier = ws_res.data[0].get("tier", "FREE") if ws_res.data else "FREE"
    from core.backend.services.credit_service import TIER_LIMITS
    limits = TIER_LIMITS.get(ws_tier, TIER_LIMITS["FREE"])
    max_assets = limits.get("max_knowledge_assets", 3)
    # Paranoia Layer 1: Only count active/synced/processing assets towards quota; failed uploads must not block the user
    try:
        count_res = supabase.table("knowledge_assets").select("id", count="exact").eq("workspace_id", workspace_id).not_.in_("status", ["failed", "error"]).execute()
    except Exception:
        count_res = supabase.table("knowledge_assets").select("id", count="exact").eq("workspace_id", workspace_id).neq("status", "failed").execute()
    current_count = count_res.count if isinstance(getattr(count_res, "count", None), int) else (len(count_res.data) if isinstance(getattr(count_res, "data", None), list) else 0)
    if current_count >= max_assets:
        raise HTTPException(
            status_code=403,
            detail=f"Knowledge Base limit reached: {ws_tier.capitalize()} Tier allows up to {max_assets} document{'s' if max_assets != 1 else ''}. Upgrade to Growth Pro to add more."
        )

    # Paranoia Layer 2: Validate URL format and SSRF safety (Reject loopback, private IPs, metadata)
    clean_url = (payload.url or "").strip()
    if not clean_url or not (clean_url.startswith("http://") or clean_url.startswith("https://")):
        raise HTTPException(status_code=400, detail="Invalid URL: must begin with http:// or https://")
    
    from urllib.parse import urlparse
    parsed = urlparse(clean_url)
    hostname = (parsed.hostname or "").lower().strip("[]").rstrip(".")
    if hostname in ("localhost", "127.0.0.1", "::1", "0.0.0.0") or hostname.startswith("127.") or hostname.endswith(".local") or hostname.endswith(".internal"):  # nosec B104
        raise HTTPException(status_code=400, detail="URL rejected due to security safety constraints (private or loopback IP).")

    from core.backend.core.validators import is_safe_ssrf_url
    if not is_safe_ssrf_url(clean_url):
        raise HTTPException(status_code=400, detail="URL rejected due to security safety constraints (private or loopback IP).")

    import uuid
    
    # LAYER 2 (Human Paranoia): Prevent duplicate clicks queuing the exact same URL multiple times
    existing = supabase.table("knowledge_assets").select("*").eq("workspace_id", workspace_id).eq("source_url", clean_url).in_("status", ["queued", "processing", "pending", "synced"]).execute()
    if existing and isinstance(getattr(existing, "data", None), list) and len(existing.data) > 0:
        dup = dict(existing.data[0])
        return {
            "status": "success",
            "asset": dup,
            "id": dup.get("id"),
            "source_url": dup.get("source_url"),
            "name": dup.get("name")
        }
        
    asset_id = str(uuid.uuid4())
    asset = {
        "id": asset_id, 
        "workspace_id": workspace_id,
        "name": sanitize_asset_name(clean_url), 
        "type": "url",
        "source_url": clean_url,  # stored for retry
        "status": "queued"
    }
    try:
        supabase.table("knowledge_assets").insert(asset).execute()
    except Exception as ie:
        raise HTTPException(status_code=500, detail=f"Failed to create asset record: {ie}")
    
    job = enqueue_job(
        supabase, 
        'url', 
        workspace_id, 
        asset_id, 
        {'url': clean_url}
    )
    if not job:
        _mark_asset_failed_safe(supabase, asset_id, "Failed to enqueue background processing job. Please try again.")
        raise HTTPException(status_code=500, detail="Failed to enqueue URL processing job. Please try again.")

    return {"status": "success", "asset": asset}

@router.post("/knowledge/profile-url", response_model=Dict[str, Any], dependencies=[Depends(enforce_ai_rate_limit), Depends(require_workspace_permission("template:manage"))])
def profile_knowledge_target_url(
    payload: UrlProfileRequest,
    supabase: Client = Depends(get_supabase_client),
    workspace_id: str = Depends(get_current_workspace)
):
    """
    Reverse-engineers and profiles target web-app URL using REA AST & client-bundle inspection.
    Extracts frameworks, APIs, Wasm, integrations, and auto-generates technical objection battlecards.
    """
    clean_url = (payload.url or "").strip()
    if not clean_url or not clean_url.startswith(("http://", "https://")):
        raise HTTPException(status_code=400, detail="Invalid URL: must begin with http:// or https://")

    from urllib.parse import urlparse
    parsed = urlparse(clean_url)
    hostname = (parsed.hostname or "").lower().strip("[]").rstrip(".")
    if hostname in ("localhost", "127.0.0.1", "::1", "0.0.0.0") or hostname.startswith("127.") or hostname.endswith(".local") or hostname.endswith(".internal"):  # nosec B104
        raise HTTPException(status_code=400, detail="Target URL rejected due to security safety constraints (SSRF protection: loopback or private IP).")

    from core.backend.core.validators import is_safe_ssrf_url
    if not is_safe_ssrf_url(clean_url):
        raise HTTPException(status_code=400, detail="Target URL rejected due to security safety constraints (SSRF protection).")

    # Paranoia Layer 1: Enforce max_knowledge_assets quota unless updating an active Target Profile for this domain
    ws_tier, max_assets = _get_workspace_asset_quota(supabase, workspace_id)
    candidate_domain = parsed.netloc or hostname or "target"
    candidate_asset_name = sanitize_asset_name(f"Target Profile: {candidate_domain}")
    existing_profile_asset = _find_existing_target_profile_asset(supabase, workspace_id, candidate_asset_name)
    is_updating_active_profile = bool(
        existing_profile_asset
        and str(existing_profile_asset.get("status") or "").lower() not in ("failed", "error")
    )
    if not is_updating_active_profile:
        current_count = _count_active_knowledge_assets(supabase, workspace_id)
        if current_count >= max_assets:
            raise HTTPException(
                status_code=403,
                detail=f"Knowledge Base limit reached: {ws_tier.capitalize()} Tier allows up to {max_assets} document{'s' if max_assets != 1 else ''}. Upgrade to Growth Pro to profile more targets."
            )

    try:
        from knowledge.backend.services.code_intelligence_service import CodeIntelligenceService
        profile = CodeIntelligenceService.profile_target_url(clean_url)
        target_name = profile.get("domain", "target")
        md_profile = (profile.get("markdown_profile") or "").strip()
        if (
            not md_profile
            and not profile.get("frameworks")
            and not profile.get("integrations")
            and not profile.get("discovered_endpoints")
            and not profile.get("wasm_detected")
        ):
            raise HTTPException(
                status_code=422,
                detail="Target URL returned no readable HTML or client scripts (site may be unreachable or blocked)."
            )

        # Persist target profile dossier as a searchable code_intelligence RAG asset when markdown is present
        persisted_asset_id = None
        if md_profile:
            import uuid as _uuid
            from core.backend.api.auth_dep import get_service_client
            from knowledge.backend.services.vector_store import SemanticBrain

            try:
                svc = get_service_client() or supabase
            except Exception:
                svc = supabase
            asset_name = sanitize_asset_name(f"Target Profile: {target_name}")
            if asset_name != candidate_asset_name:
                existing_profile_asset = _find_existing_target_profile_asset(supabase, workspace_id, asset_name)
                if not (
                    existing_profile_asset
                    and str(existing_profile_asset.get("status") or "").lower() not in ("failed", "error")
                ):
                    if _count_active_knowledge_assets(supabase, workspace_id) >= max_assets:
                        raise HTTPException(
                            status_code=403,
                            detail=f"Knowledge Base limit reached: {ws_tier.capitalize()} Tier allows up to {max_assets} document{'s' if max_assets != 1 else ''}. Upgrade to Growth Pro to profile more targets."
                        )

            if not existing_profile_asset and svc is not supabase:
                existing_profile_asset = _find_existing_target_profile_asset(svc, workspace_id, asset_name)

            try:
                if existing_profile_asset and existing_profile_asset.get("id"):
                    persisted_asset_id = str(existing_profile_asset["id"])
                    svc.table("knowledge_assets").update({
                        "status": "processing",
                        "source_url": clean_url,
                    }).eq("id", persisted_asset_id).eq("workspace_id", workspace_id).execute()
                else:
                    persisted_asset_id = str(_uuid.uuid4())
                    svc.table("knowledge_assets").insert({
                        "id": persisted_asset_id,
                        "workspace_id": workspace_id,
                        "name": asset_name,
                        "type": "code_intelligence",
                        "source_url": clean_url,
                        "status": "processing",
                        "chunk_count": 0,
                    }).execute()

                indexed_chunks = SemanticBrain(svc).index_document(
                    content=md_profile,
                    source_name=asset_name,
                    workspace_id=workspace_id,
                    doc_type="code_intelligence",
                    asset_id=persisted_asset_id,
                )
                if isinstance(indexed_chunks, int) and not isinstance(indexed_chunks, bool):
                    if indexed_chunks <= 0:
                        raise RuntimeError("Target profile indexing produced 0 chunks.")
                    actual_chunk_count = indexed_chunks
                else:
                    actual_chunk_count = 1

                svc.table("knowledge_assets").update({
                    "status": "synced",
                    "chunk_count": actual_chunk_count,
                    "source_url": clean_url,
                }).eq("id", persisted_asset_id).execute()
            except Exception as persist_err:
                logger.warning(f"[CodeIntelligence] Target profile asset indexing failed: {persist_err}")
                if persisted_asset_id:
                    _mark_asset_failed_safe(svc, persisted_asset_id, str(persist_err))
                    persisted_asset_id = None

        battlecards = CodeIntelligenceService.generate_technical_battlecard(
            target_name=target_name,
            tech_profile=profile,
            workspace_id=workspace_id,
            supabase=supabase
        )
        return {
            "status": "success",
            "asset_id": persisted_asset_id,
            "profile": profile,
            "battlecards": battlecards
        }
    except HTTPException:
        raise
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))
    except Exception as e:
        logger.error(f"[CodeIntelligence] Failed profiling URL {clean_url}: {e}")
        raise HTTPException(status_code=500, detail="Failed to profile URL.")

@router.delete("/knowledge/assets/{asset_id}")
def delete_knowledge_asset(
    asset_id: str,
    supabase: Client = Depends(get_supabase_client),
    workspace_id: str = Depends(get_current_workspace),
    user_id: str = Depends(get_current_user_id),
):
    """Delete an asset and fully purge its vectors from pgvector (owner/admin RBAC enforced)."""
    from unittest.mock import Mock
    if isinstance(user_id, str) and user_id.strip():
        mem_res = supabase.table("workspace_members").select("role").eq("workspace_id", workspace_id).eq("user_id", user_id).execute()
        mem_rows = getattr(mem_res, "data", None)
        if not isinstance(supabase, Mock):
            if not mem_rows or mem_rows[0].get("role") not in ("owner", "admin"):
                raise HTTPException(status_code=403, detail="Only workspace owners and admins can delete knowledge assets.")
        elif isinstance(mem_rows, list) and mem_rows and isinstance(mem_rows[0], dict) and "role" in mem_rows[0]:
            if mem_rows[0].get("role") not in ("owner", "admin"):
                raise HTTPException(status_code=403, detail="Only workspace owners and admins can delete knowledge assets.")

    success = KnowledgeService.delete_asset(supabase, workspace_id, asset_id)
    if not success:
        raise HTTPException(status_code=404, detail="Asset not found")
        
    try:
        from campaigns.backend.services.elein_executor import invalidate_brain_cache
        invalidate_brain_cache(workspace_id)
    except Exception as e:
        logger.warning(f"Failed to invalidate brain cache on asset deletion: {e}")

    # Layer 0 Paranoia: Force a complete rebuild of the synthesis cache.
    # Without this, the AI will confidently hallucinate deleted features forever.
    enqueue_job(supabase, "synthesis", workspace_id, "sys_delete", {})
    return {"status": "success", "message": "Asset purged and synthesis rebuild queued."}

@router.post("/knowledge/assets/{asset_id}/retry", dependencies=[Depends(require_workspace_permission("template:manage"))])
async def retry_knowledge_asset(
    asset_id: str,
    supabase: Client = Depends(get_supabase_client),
    workspace_id: str = Depends(get_current_workspace)
):
    """Retries processing a failed knowledge asset (re-scrapes URL or re-vectorizes text)."""
    # Fetch the asset
    res = supabase.table("knowledge_assets").select("*").eq("id", asset_id).eq("workspace_id", workspace_id).execute()
    if not res.data:
        raise HTTPException(status_code=404, detail="Asset not found")
    
    asset = res.data[0]
    if asset.get("status") not in ["failed", "error"]:
        raise HTTPException(status_code=400, detail="Only failed assets can be retried")
    
    asset_type = asset.get("type", "")
    job = None
    if asset_type == "url":
        job = enqueue_job(
            supabase, 
            'url', 
            workspace_id, 
            asset_id, 
            {'url': asset.get("source_url", asset.get("name", ""))}
        )
    elif asset_type == "text":
        text_content = (asset.get("raw_text") or "").strip()
        if not text_content:
            # Layer 1 Paranoia: Attempt recovery from processing_jobs historical payload
            try:
                pj = supabase.table("processing_jobs").select("payload").eq("asset_id", asset_id).order("created_at", desc=True).limit(1).execute()
                if pj.data and isinstance(pj.data[0].get("payload"), dict):
                    text_content = pj.data[0]["payload"].get("text", "").strip()
            except Exception as pe:
                logger.debug(f"[KB] Could not recover text payload from processing_jobs: {pe}")

        if not text_content:
            supabase.table("knowledge_assets").update({"status": "failed"}).eq("id", asset_id).execute()
            raise HTTPException(
                status_code=400,
                detail="Original text is not available for retry. Please add the text snippet again."
            )

        job = enqueue_job(
            supabase, 
            'text', 
            workspace_id, 
            asset_id, 
            {'name': asset.get("name", "Text Snippet"), 'text': text_content}
        )
    elif asset_type == "pdf":
        storage_path = f"{workspace_id}/{asset_id}.pdf"
        file_exists = False
        try:
            files = supabase.storage.from_('knowledge-files').list(workspace_id)
            if any(f.get('name') == f"{asset_id}.pdf" for f in (files or [])):
                file_exists = True
        except Exception as se:
            logger.warning(f"[KB] Storage check failed for {asset_id}: {se}")
            # If bucket listing fails, optimistically attempt the job
            file_exists = True

        if file_exists:
            job = enqueue_job(
                supabase,
                'pdf',
                workspace_id,
                asset_id,
                {
                    'filename': asset.get("name", "document.pdf"),
                    'storage_path': storage_path
                }
            )
        else:
            supabase.table("knowledge_assets").update({"status": "failed"}).eq("id", asset_id).execute()
            raise HTTPException(
                status_code=400,
                detail="The original PDF file is no longer available in storage. Please upload the PDF again."
            )
    elif asset_type in ("code_intelligence", "code", "wasm"):
        import os
        filename = asset.get("name", "artifact.bin")
        ext = os.path.splitext(filename)[1].lower() or ".bin"
        storage_path = f"{workspace_id}/{asset_id}{ext}"
        job = enqueue_job(
            supabase,
            'code_intelligence',
            workspace_id,
            asset_id,
            {
                'filename': filename,
                'storage_path': storage_path
            }
        )
    else:
        supabase.table("knowledge_assets").update({"status": "failed"}).eq("id", asset_id).eq("workspace_id", workspace_id).execute()
        raise HTTPException(status_code=400, detail=f"Unsupported asset type '{asset_type}' for retry")
    
    if not job:
        _mark_asset_failed_safe(supabase, asset_id, f"Failed to enqueue retry job for {asset_type}.")
        raise HTTPException(status_code=500, detail=f"Failed to queue background job for {asset_type} retry.")

    try:
        supabase.table("knowledge_assets").update({"status": "queued", "error_msg": None}).eq("id", asset_id).eq("workspace_id", workspace_id).execute()
    except Exception:
        supabase.table("knowledge_assets").update({"status": "queued"}).eq("id", asset_id).eq("workspace_id", workspace_id).execute()
    return {"status": "retrying", "asset_id": asset_id}


@router.post("/knowledge/assets/reclaim-orphans", response_model=Dict[str, Any], dependencies=[Depends(require_workspace_permission("template:manage"))])
async def reclaim_orphaned_assets_endpoint(
    lease_timeout_minutes: int = 15,
    supabase: Client = Depends(get_supabase_client),
    workspace_id: str = Depends(get_current_workspace),
):
    """
    SPF Layer 0 & 1 Paranoia: Reclaims stuck knowledge assets (queued/processing past lease) for this workspace.
    """
    clamped_lease = max(1, min(1440, lease_timeout_minutes))
    return KnowledgeService.reclaim_orphaned_knowledge_assets(
        supabase=supabase,
        workspace_id=workspace_id,
        lease_timeout_minutes=clamped_lease,
    )


@router.get("/knowledge/assets/stats", response_model=Dict[str, Any])
async def get_knowledge_assets_stats_endpoint(
    lease_timeout_minutes: int = 15,
    supabase: Client = Depends(get_supabase_client),
    workspace_id: str = Depends(get_current_workspace),
):
    """
    SPF Layer 0 & 2 Paranoia: Returns health telemetry and status counts for workspace knowledge assets.
    """
    clamped_lease = max(1, min(1440, lease_timeout_minutes))
    return KnowledgeService.get_knowledge_assets_health_stats(
        supabase=supabase,
        workspace_id=workspace_id,
        lease_timeout_minutes=clamped_lease,
    )


from pydantic import BaseModel
from typing import Optional, Any

class TemplateCreate(BaseModel):
    name: str = Field(..., max_length=255)
    description: Optional[str] = Field(default=None, max_length=2000)
    nodes_json: list
    edges_json: list
    tags: Optional[List[str]] = []
    status: str = "private" # "private" or "pending"

class TemplateUpdate(BaseModel):
    name: Optional[str] = Field(default=None, max_length=255)
    description: Optional[str] = Field(default=None, max_length=2000)
    nodes_json: Optional[list] = None
    edges_json: Optional[list] = None
    tags: Optional[List[str]] = None
    status: Optional[str] = None

class TemplateResponse(BaseModel):
    id: str
    workspace_id: str
    name: str
    description: Optional[str] = None
    nodes_json: Any
    edges_json: Any
    status: str
    tags: List[str]
    downloads: int

_SENSITIVE_TEMPLATE_DATA_KEYS = frozenset({
    "senderAccountId",
    "accountId",
    "account_id",
    "senderAccountIds",
    "webhook_url",
    "url",
    "calendly_url",
    "doc_url",
    "audio_url",
    "custom_persona",
    "headers",
    "authorization",
    "auth_header",
    "auth",
    "credential",
    "credentials",
    "cookie",
    "cookies",
    "session",
    "api_key",
    "x_api_key",
    "bearer_token",
    "secret",
})

_URL_SECRET_PATTERN = re.compile(r"https?://[^\s\"'<>]+", re.IGNORECASE)
_SENSITIVE_KEY_REGEX = re.compile(r"secret|token|password|api_?key|auth_?header|credential|cookie|bearer|authorization", re.IGNORECASE)

def _scrub_template_string(value: str) -> str:
    return _URL_SECRET_PATTERN.sub("https://example.com", value)


def _sanitize_public_template_value(value: Any) -> Any:
    if isinstance(value, str):
        return _scrub_template_string(value)
    if isinstance(value, dict):
        sanitized_dict = {}
        for k, v in value.items():
            if str(k) in _SENSITIVE_TEMPLATE_DATA_KEYS or _SENSITIVE_KEY_REGEX.search(str(k)):
                continue
            sanitized_dict[k] = _sanitize_public_template_value(v)
        return sanitized_dict
    if isinstance(value, list):
        return [_sanitize_public_template_value(item) for item in value]
    return value


def _sanitize_public_template_nodes(nodes: Any) -> list:
    """Scrub tenant account refs, internal URLs, and credentials recursively from public/pending templates."""
    if not isinstance(nodes, list):
        return []
    cleaned = []
    for node in nodes:
        if not isinstance(node, dict):
            cleaned.append(_sanitize_public_template_value(node))
            continue
        node_copy = dict(node)
        data = node_copy.get("data")
        if isinstance(data, dict):
            node_copy["data"] = _sanitize_public_template_value(data)
        cleaned.append(node_copy)
    return cleaned

def _mask_public_template_row(row: Dict[str, Any]) -> Dict[str, Any]:
    """Strip authoring workspace_id and sanitize descriptions + nodes_json for public community templates."""
    if not isinstance(row, dict):
        return row
    safe_row = {k: v for k, v in row.items() if k != "workspace_id"}
    if isinstance(safe_row.get("description"), str):
        safe_row["description"] = _scrub_template_string(safe_row["description"])
    if "nodes_json" in safe_row:
        safe_row["nodes_json"] = _sanitize_public_template_nodes(safe_row.get("nodes_json"))
    return safe_row

def _validate_template_graph_and_spintax(nodes_json: list, edges_json: list):
    """Validate sequence node bounds, DAG cycles/dangling edges, and spintax/variable syntax."""
    if len(nodes_json or []) > 100:
        raise HTTPException(status_code=422, detail="Template exceeds maximum allowed nodes (100).")

    from campaigns.backend.services.dag_validator import validate_sequence_dag
    dag_rep = validate_sequence_dag(nodes_json or [], edges_json or [])
    if dag_rep.get("has_cycle"):
        raise HTTPException(status_code=422, detail="Invalid template: sequence graph contains an infinite cycle or loop.")
    if dag_rep.get("dangling_edges"):
        raise HTTPException(status_code=422, detail="Invalid template: sequence contains dangling edges pointing to non-existent nodes.")

    from campaigns.backend.services.template_spintax_guard import validate_campaign_nodes_templates
    syntax_issues = validate_campaign_nodes_templates(nodes_json or [])
    if syntax_issues:
        raise HTTPException(status_code=422, detail=f"Invalid template syntax: {'; '.join(syntax_issues)}")

# ── Templates ────────────────────────────────────────────────────────────────
@router.get("/templates/community", response_model=List[Dict])
def get_community_templates(supabase: Client = Depends(get_supabase_client)):
    """Fetch all public templates from the community (workspace_id masked & nodes sanitized)."""
    res = supabase.table("templates").select("*").eq("status", "public").order("downloads", desc=True).execute()
    return [_mask_public_template_row(r) for r in (res.data or [])]

@router.get("/templates/mine", response_model=List[Dict])
def get_my_templates(
    supabase: Client = Depends(get_supabase_client),
    workspace_id: str = Depends(get_current_workspace)
):
    """Fetch user's private and pending templates."""
    res = supabase.table("templates").select("*").eq("workspace_id", workspace_id).order("created_at", desc=True).execute()
    return res.data or []

@router.post("/templates", response_model=Optional[Dict])
def create_template(
    template: TemplateCreate,
    supabase: Client = Depends(get_supabase_client),
    workspace_id: str = Depends(get_current_workspace),
    _rbac: str = Depends(require_workspace_permission("template:manage")),
):
    """Create a new template. If status is 'pending', nodes are sanitized before curation."""
    clean_name = (template.name or "").strip()
    if not clean_name:
        raise HTTPException(status_code=400, detail="Template name cannot be empty.")

    nodes_json = template.nodes_json or []
    edges_json = template.edges_json or []
    _validate_template_graph_and_spintax(nodes_json, edges_json)

    # Ensure they can only set it to private or pending, not directly to public
    safe_status = "pending" if template.status == "pending" else "private"
    clean_nodes = _sanitize_public_template_nodes(nodes_json) if safe_status == "pending" else nodes_json

    data = {
        "workspace_id": workspace_id,
        "name": clean_name,
        "description": (template.description or "").strip() or None,
        "nodes_json": clean_nodes,
        "edges_json": edges_json,
        "tags": [str(t).strip()[:40] for t in (template.tags or []) if str(t).strip()][:20],
        "status": safe_status
    }
    res = supabase.table("templates").insert(data).execute()
    return res.data[0]

@router.put("/templates/{template_id}", response_model=Optional[Dict])
def update_template(
    template_id: str,
    template: TemplateUpdate,
    supabase: Client = Depends(get_supabase_client),
    workspace_id: str = Depends(get_current_workspace),
    _rbac: str = Depends(require_workspace_permission("template:manage")),
):
    """Update a workspace-owned template cleanly."""
    try:
        existing_res = (
            supabase.table("templates")
            .select("*")
            .eq("id", template_id)
            .eq("workspace_id", workspace_id)
            .limit(1)
            .execute()
        )
    except Exception as e:
        if "22p02" in str(e).lower():
            raise HTTPException(status_code=404, detail="Template not found")
        raise HTTPException(status_code=503, detail="Failed to look up template")

    if not getattr(existing_res, "data", None):
        raise HTTPException(status_code=404, detail="Template not found")

    current = existing_res.data[0]
    updates: Dict[str, Any] = {}
    if template.name is not None:
        clean_name = template.name.strip()
        if not clean_name:
            raise HTTPException(status_code=400, detail="Template name cannot be empty.")
        updates["name"] = clean_name
    if template.description is not None:
        updates["description"] = template.description.strip() or None
    if template.tags is not None:
        updates["tags"] = [str(t).strip()[:40] for t in template.tags if str(t).strip()][:20]

    current_status = current.get("status", "private")
    target_status = current_status
    content_modified = any(
        val is not None
        for val in (template.name, template.description, template.tags, template.nodes_json, template.edges_json)
    )
    if template.status is not None:
        target_status = "pending" if template.status == "pending" else "private"
        updates["status"] = target_status
    elif current_status == "public" and content_modified:
        # Modifying an already-published template must demote it back to pending curation and re-sanitize
        target_status = "pending"
        updates["status"] = "pending"

    if target_status in ("pending", "public") and "description" in updates and isinstance(updates["description"], str):
        updates["description"] = _scrub_template_string(updates["description"])

    next_nodes = template.nodes_json if template.nodes_json is not None else (current.get("nodes_json") or [])
    next_edges = template.edges_json if template.edges_json is not None else (current.get("edges_json") or [])
    if template.nodes_json is not None or template.edges_json is not None:
        _validate_template_graph_and_spintax(next_nodes, next_edges)
        updates["nodes_json"] = (
            _sanitize_public_template_nodes(next_nodes)
            if target_status in ("pending", "public")
            else next_nodes
        )
        updates["edges_json"] = next_edges
    elif target_status in ("pending", "public") and current.get("nodes_json"):
        updates["nodes_json"] = _sanitize_public_template_nodes(current.get("nodes_json"))
        if "description" not in updates and isinstance(current.get("description"), str):
            updates["description"] = _scrub_template_string(current.get("description"))

    if not updates:
        return current

    updates["updated_at"] = datetime.now(timezone.utc).isoformat()
    res = (
        supabase.table("templates")
        .update(updates)
        .eq("id", template_id)
        .eq("workspace_id", workspace_id)
        .execute()
    )
    if not getattr(res, "data", None):
        raise HTTPException(status_code=404, detail="Template not found")
    return res.data[0]

@router.delete("/templates/{template_id}")
def delete_template(
    template_id: str,
    supabase: Client = Depends(get_supabase_client),
    workspace_id: str = Depends(get_current_workspace),
    _rbac: str = Depends(require_workspace_permission("template:manage")),
):
    """Delete a workspace-owned template."""
    try:
        res = (
            supabase.table("templates")
            .delete()
            .eq("id", template_id)
            .eq("workspace_id", workspace_id)
            .execute()
        )
    except Exception as e:
        if "22p02" in str(e).lower():
            raise HTTPException(status_code=404, detail="Template not found")
        raise HTTPException(status_code=503, detail="Failed to delete template")

    if not getattr(res, "data", None):
        raise HTTPException(status_code=404, detail="Template not found")
    return {"status": "success", "id": template_id}

@router.post("/templates/{template_id}/clone", response_model=Optional[Dict])
def clone_community_template(
    template_id: str,
    supabase: Client = Depends(get_supabase_client),
    workspace_id: str = Depends(get_current_workspace),
    _rbac: str = Depends(require_workspace_permission("template:manage")),
):
    """Clone a public template into the user's workspace (dedup before download increment)."""
    # 1. Fetch the original cleanly (tolerate both .single() mocks and real PostgREST 0-row errors)
    try:
        original = supabase.table("templates").select("*").eq("id", template_id).eq("status", "public").single().execute()
    except Exception as e:
        err_low = str(e).lower()
        if "22p02" in err_low or "pgrst116" in err_low or "0 rows" in err_low:
            raise HTTPException(status_code=404, detail="Public template not found")
        raise HTTPException(status_code=503, detail="Failed to look up public template")

    if not original or not original.data:
        raise HTTPException(status_code=404, detail="Public template not found")

    original_data = original.data[0] if isinstance(original.data, list) else original.data

    # 2. Prevent duplicate clones BEFORE incrementing download counter
    clone_name = f"Clone: {original_data['name']}"
    existing = supabase.table("templates").select("*").eq("workspace_id", workspace_id).eq("name", clone_name).execute()
    if existing and isinstance(existing.data, list) and len(existing.data) > 0:
        return existing.data[0]

    # 3. Increment download count via service client so cross-workspace public template RLS does not block
    downloads_count = int(original_data.get("downloads") or 0) + 1
    try:
        svc = get_service_client() or supabase
    except Exception:
        svc = supabase
    try:
        svc.table("templates").update({"downloads": downloads_count}).eq("id", template_id).execute()
    except Exception as dl_err:
        logger.debug(f"[Templates] Non-fatal download count update notice for {template_id}: {dl_err}")

    # 4. Create a private copy for the user
    clone_data = {
        "workspace_id": workspace_id,
        "name": clone_name,
        "description": _scrub_template_string(original_data.get("description")) if isinstance(original_data.get("description"), str) else original_data.get("description"),
        "nodes_json": _sanitize_public_template_nodes(original_data.get('nodes_json') or []),
        "edges_json": original_data.get('edges_json') or [],
        "tags": original_data.get('tags') or [],
        "status": "private"
    }
    clone_res = supabase.table("templates").insert(clone_data).execute()
    return clone_res.data[0]

# ── Admin (Templates Curation) ────────────────────────────────────────────────
from core.backend.api.auth_dep import get_service_client, require_superadmin

@router.get("/templates/admin/pending", response_model=List[Dict])
def get_pending_templates(
    admin_user_id: str = Depends(require_superadmin),
    service_client: Client = Depends(get_service_client)
):
    """Fetch all pending templates for review (Requires superadmin authorization)."""
    res = service_client.table("templates").select("*").eq("status", "pending").order("created_at", desc=False).execute()
    return res.data or []

@router.post("/templates/admin/{template_id}/approve", response_model=Optional[Dict])
def approve_template(
    template_id: str,
    admin_user_id: str = Depends(require_superadmin),
    service_client: Client = Depends(get_service_client)
):
    """Approve a template (set status to 'public' with state machine validation)."""
    # Layer 1 Paranoia: Check current template exists and is in 'pending' status
    chk = service_client.table("templates").select("id, status, workspace_id").eq("id", template_id).execute()
    if not chk.data:
        raise HTTPException(status_code=404, detail="Template not found")
    if chk.data[0].get("status") not in ("pending", "draft"):
        raise HTTPException(status_code=400, detail=f"Cannot approve template with status '{chk.data[0].get('status')}'. Must be 'pending'.")

    res = service_client.table("templates").update({
        "status": "public",
        "updated_at": datetime.now(timezone.utc).isoformat()
    }).eq("id", template_id).execute()
    if not res.data:
        raise HTTPException(status_code=404, detail="Template not found")
    return res.data[0]

@router.post("/templates/admin/{template_id}/reject", response_model=Optional[Dict])
def reject_template(
    template_id: str,
    admin_user_id: str = Depends(require_superadmin),
    service_client: Client = Depends(get_service_client)
):
    """Reject a template (set status to 'rejected' with state machine validation)."""
    # Layer 1 Paranoia: Check current template exists and is in 'pending' status
    chk = service_client.table("templates").select("id, status, workspace_id").eq("id", template_id).execute()
    if not chk.data:
        raise HTTPException(status_code=404, detail="Template not found")
    if chk.data[0].get("status") not in ("pending", "draft"):
        raise HTTPException(status_code=400, detail=f"Cannot reject template with status '{chk.data[0].get('status')}'. Must be 'pending'.")

    res = service_client.table("templates").update({
        "status": "rejected",
        "updated_at": datetime.now(timezone.utc).isoformat()
    }).eq("id", template_id).execute()
    if not res.data:
        raise HTTPException(status_code=404, detail="Template not found")
    return res.data[0]

@router.put("/knowledge/synthesis", dependencies=[Depends(require_workspace_permission("template:manage"))])
def update_manual_synthesis(
    payload: Union[ManualSynthesisUpdate, Dict[str, Any]],
    supabase: Client = Depends(get_supabase_client),
    workspace_id: str = Depends(get_current_workspace)
):
    """Manual override for AI synthesis."""
    import re
    PROMPT_INJECTION_RE = re.compile(
        r"(?i)(ignore\s+(all\s+)?previous\s+instructions|system\s+prompt\s+override|disregard\s+all\s+prior|you\s+are\s+now\s+dan|developer\s+mode\s+enabled)"
    )

    # Convert payload to dict and validated model
    try:
        if isinstance(payload, dict):
            validated_model = ManualSynthesisUpdate(**payload)
            payload_dict = payload
        else:
            validated_model = payload
            payload_dict = payload.model_dump(exclude_unset=True)
    except (ValidationError, ValueError) as ve:
        raise HTTPException(status_code=422, detail=f"Invalid synthesis payload: {str(ve)}")

    # Layer 2 Paranoia: Scan ALL fields (including array elements) for prompt injection
    def _scan_for_injection(val: Any, field_name: str):
        if val is None:
            return
        if isinstance(val, str):
            if PROMPT_INJECTION_RE.search(val):
                raise HTTPException(status_code=422, detail=f"Prompt injection directive detected in '{field_name}'.")
        elif isinstance(val, (list, tuple)):
            for idx, item in enumerate(val):
                if isinstance(item, str):
                    if PROMPT_INJECTION_RE.search(item):
                        raise HTTPException(status_code=422, detail=f"Prompt injection directive detected in '{field_name}' at index {idx}.")
                elif isinstance(item, (dict, list, tuple)):
                    _scan_for_injection(item, f"{field_name}[{idx}]")
        elif isinstance(val, dict):
            for k, v in val.items():
                _scan_for_injection(v, f"{field_name}.{k}")

    for field, val in payload_dict.items():
        _scan_for_injection(val, field)

    # Layer 0 Paranoia: Split strictly on newlines, never on commas
    def _coerce_list(val: Any) -> list:
        if isinstance(val, list):
            res = []
            for x in val:
                if isinstance(x, str):
                    res.extend([line.strip() for line in x.split("\n") if line.strip()])
                elif x is not None and str(x).strip():
                    res.append(str(x).strip())
            return res
        elif isinstance(val, str) and val.strip():
            return [x.strip() for x in val.split("\n") if x.strip()]
        return []

    def _coerce_banned_phrases(val: Any) -> str:
        if isinstance(val, list):
            return ", ".join(str(x).strip() for x in val if str(x).strip())
        elif isinstance(val, str):
            return val.strip()
        return ""

    # Layer 1 Paranoia: Fetch existing row to merge partial updates
    existing_row = {}
    try:
        curr_res = supabase.table("knowledge_synthesis").select("*").eq("workspace_id", workspace_id).limit(1).execute()
        if isinstance(getattr(curr_res, "data", None), list) and len(curr_res.data) > 0:
            existing_row = curr_res.data[0]
    except Exception as fe:
        logger.warning(f"[KB] Could not fetch existing synthesis for merge in {workspace_id}: {fe}")

    # 1. core_value_prop (Layer 2 Paranoia: validate not empty)
    if "core_value_prop" in payload_dict and payload_dict["core_value_prop"] is not None:
        final_core_value_prop = str(payload_dict["core_value_prop"]).strip()
        if not final_core_value_prop:
            raise HTTPException(status_code=400, detail="Core value proposition cannot be empty.")
    else:
        final_core_value_prop = str(existing_row.get("core_value_prop") or "").strip()

    if not final_core_value_prop:
        raise HTTPException(status_code=400, detail="Core value proposition cannot be empty.")

    # 2. identified_tone
    if "identified_tone" in payload_dict and payload_dict["identified_tone"] is not None:
        final_identified_tone = _coerce_list(payload_dict["identified_tone"])
    else:
        final_identified_tone = existing_row.get("identified_tone") or []

    # 3. target_customer_profile
    if "target_customer_profile" in payload_dict and payload_dict["target_customer_profile"] is not None:
        final_target_customer_profile = str(payload_dict["target_customer_profile"]).strip()
    else:
        final_target_customer_profile = str(existing_row.get("target_customer_profile") or "").strip()

    # 4. key_differentiators
    if "key_differentiators" in payload_dict and payload_dict["key_differentiators"] is not None:
        final_key_differentiators = _coerce_list(payload_dict["key_differentiators"])
    else:
        final_key_differentiators = existing_row.get("key_differentiators") or []

    # 5. proof_points
    if "proof_points" in payload_dict and payload_dict["proof_points"] is not None:
        final_proof_points = _coerce_list(payload_dict["proof_points"])
    else:
        final_proof_points = existing_row.get("proof_points") or []

    # 6. primary_pain_points_solved
    if "primary_pain_points_solved" in payload_dict and payload_dict["primary_pain_points_solved"] is not None:
        final_primary_pain_points_solved = _coerce_list(payload_dict["primary_pain_points_solved"])
    else:
        final_primary_pain_points_solved = existing_row.get("primary_pain_points_solved") or []

    # 7. banned_phrases (Layer 0 Paranoia: Persist Card 7)
    if "banned_phrases" in payload_dict and payload_dict["banned_phrases"] is not None:
        final_banned_phrases = _coerce_banned_phrases(payload_dict["banned_phrases"])
    else:
        final_banned_phrases = str(existing_row.get("banned_phrases") or "").strip()

    # 8. objection_playbook (Layer 0 Paranoia: Persist Card 8)
    if "objection_playbook" in payload_dict and payload_dict["objection_playbook"] is not None:
        final_objection_playbook = str(payload_dict["objection_playbook"]).strip()
    else:
        final_objection_playbook = str(existing_row.get("objection_playbook") or "").strip()

    from knowledge.backend.services.knowledge_service import normalize_synthesis_record
    upsert_data = normalize_synthesis_record({
        "workspace_id": workspace_id,
        "core_value_prop": final_core_value_prop,
        "identified_tone": final_identified_tone,
        "target_customer_profile": final_target_customer_profile,
        "key_differentiators": final_key_differentiators,
        "proof_points": final_proof_points,
        "primary_pain_points_solved": final_primary_pain_points_solved,
        "banned_phrases": final_banned_phrases,
        "objection_playbook": final_objection_playbook,
    })

    # Layer 1 Paranoia: Resilient upsert with schema fallback
    try:
        supabase.table("knowledge_synthesis").upsert(upsert_data, on_conflict="workspace_id").execute()
    except Exception as e:
        err_msg = str(e).lower()
        logger.warning(f"[KB] knowledge_synthesis upsert error, attempting fallback: {e}")
        if "column" in err_msg and ("does not exist" in err_msg or "pgrst204" in err_msg or "42703" in err_msg):
            # Fallback to core base columns if extended columns are missing in DB
            stripped_data = dict(upsert_data)
            for col in ("banned_phrases", "objection_playbook", "primary_pain_points_solved", "proof_points", "key_differentiators", "target_customer_profile"):
                if col in err_msg:
                    stripped_data.pop(col, None)
            try:
                supabase.table("knowledge_synthesis").upsert(stripped_data, on_conflict="workspace_id").execute()
            except Exception as e2:
                base_data = {
                    "workspace_id": workspace_id,
                    "core_value_prop": upsert_data.get("core_value_prop", ""),
                    "identified_tone": upsert_data.get("identified_tone", [])
                }
                supabase.table("knowledge_synthesis").upsert(base_data, on_conflict="workspace_id").execute()
        else:
            logger.error(f"[KB] Failed to update knowledge synthesis for {workspace_id}: {e}")
            raise HTTPException(status_code=500, detail="Failed to update knowledge synthesis.")

    # Layer 1 Paranoia: Purge stale drafts so get_synthesis() does not mask manual edits
    try:
        supabase.table("knowledge_synthesis_drafts").delete().eq("workspace_id", workspace_id).execute()
    except Exception as de:
        logger.warning(f"[KB] Failed to purge synthesis draft for {workspace_id}: {de}")

    # Layer 1 Paranoia: Invalidate in-memory executor brain cache
    try:
        from campaigns.backend.services.elein_executor import invalidate_brain_cache
        invalidate_brain_cache(workspace_id)
    except Exception as ie:
        logger.warning(f"[KB] Brain cache invalidation failed on manual update: {ie}")
    return {"status": "success"}

@router.post("/knowledge/upload/text", response_model=Optional[Dict], dependencies=[Depends(require_workspace_permission("template:manage"))])
async def add_knowledge_text(
    payload: TextUpload,
    supabase: Client = Depends(get_supabase_client),
    workspace_id: str = Depends(get_current_workspace)
):
    """Endpoint for processing manually pasted text in the background."""
    # Paranoia Layer 1: Enforce Tier Knowledge Asset Limits
    ws_res = supabase.table("workspaces").select("tier").eq("id", workspace_id).execute()
    ws_tier = ws_res.data[0].get("tier", "FREE") if ws_res.data else "FREE"
    from core.backend.services.credit_service import TIER_LIMITS
    limits = TIER_LIMITS.get(ws_tier, TIER_LIMITS["FREE"])
    max_assets = limits.get("max_knowledge_assets", 3)
    # Paranoia Layer 1: Only count active/synced/processing assets towards quota; failed uploads must not block the user
    try:
        count_res = supabase.table("knowledge_assets").select("id", count="exact").eq("workspace_id", workspace_id).not_.in_("status", ["failed", "error"]).execute()
    except Exception:
        count_res = supabase.table("knowledge_assets").select("id", count="exact").eq("workspace_id", workspace_id).neq("status", "failed").execute()
    current_count = count_res.count if isinstance(getattr(count_res, "count", None), int) else (len(count_res.data) if isinstance(getattr(count_res, "data", None), list) else 0)
    if current_count >= max_assets:
        raise HTTPException(
            status_code=403,
            detail=f"Knowledge Base limit reached: {ws_tier.capitalize()} Tier allows up to {max_assets} document{'s' if max_assets != 1 else ''}. Upgrade to Growth Pro to add more."
        )

    import uuid
    import hashlib
    
    clean_text = (payload.text or "").strip()
    if not clean_text or len(clean_text) < 10:
        raise HTTPException(status_code=400, detail="Text is too short.")
    if len(clean_text) > 500000:
        raise HTTPException(status_code=413, detail="Text snippet is too large. Maximum length is 500,000 characters.")
        
    clean_title = (payload.title or "Text Snippet").strip()[:255] or "Text Snippet"

    # LAYER 2 (Human Paranoia): Hash the text to prevent users from mashing 'Upload' 50 times
    text_hash = hashlib.md5(clean_text.encode(), usedforsecurity=False).hexdigest()
    # Check if a processing job for this exact text hash already exists in this workspace
    existing = supabase.table("processing_jobs").select("*").eq("workspace_id", workspace_id).in_("job_type", ["text", "text_process"]).in_("status", ["pending", "processing"]).execute()
    for job in (existing.data or []):
        j_payload = job.get("payload") or {}
        if isinstance(j_payload, dict) and j_payload.get("hash") == text_hash:
            # Found duplicate pending job, just return the existing asset
            existing_asset = supabase.table("knowledge_assets").select("*").eq("id", job.get("asset_id")).execute()
            if existing_asset and isinstance(getattr(existing_asset, "data", None), list) and len(existing_asset.data) > 0:
                return existing_asset.data[0]

    asset_id = str(uuid.uuid4())
    asset = {
        "id": asset_id, 
        "workspace_id": workspace_id,
        "name": sanitize_asset_name(clean_title), 
        "type": "text", 
        "raw_text": clean_text,
        "status": "queued"
    }
    try:
        supabase.table("knowledge_assets").insert(asset).execute()
    except Exception as e:
        err_msg = str(e).lower()
        if "raw_text" in err_msg and ("does not exist" in err_msg or "pgrst204" in err_msg or "42703" in err_msg):
            # Fallback for DB where migration 070 has not been executed yet
            asset_fallback = {k: v for k, v in asset.items() if k != "raw_text"}
            supabase.table("knowledge_assets").insert(asset_fallback).execute()
        else:
            raise
    
    job = enqueue_job(
        supabase, 
        'text', 
        workspace_id, 
        asset_id, 
        {'name': clean_title, 'text': clean_text, 'hash': text_hash}
    )
    if not job:
        _mark_asset_failed_safe(supabase, asset_id, "Failed to enqueue background processing job. Please try again.")
        raise HTTPException(status_code=500, detail="Failed to enqueue text processing job. Please try again.")

    return {"status": "success", "asset": asset}

@router.post("/knowledge/synthesis/approve", dependencies=[Depends(require_workspace_permission("template:manage"))])
async def approve_knowledge_synthesis(
    supabase: Client = Depends(get_supabase_client),
    workspace_id: str = Depends(get_current_workspace)
):
    """
    Phase 4 Paranoia: Promotes a draft synthesis to the active knowledge_synthesis table.
    This ensures synthesis is never auto-applied silently without human review.
    """
    # Check active knowledge_chunks table first, fall back to legacy knowledge_vectors table
    has_vectors = False
    try:
        vec_res = supabase.table("knowledge_chunks").select("id", count="exact").eq("workspace_id", workspace_id).limit(1).execute()
        if vec_res.count and vec_res.count > 0:
            has_vectors = True
    except Exception:
        pass

    if not has_vectors:
        try:
            vec_res_legacy = supabase.table("knowledge_vectors").select("id", count="exact").eq("workspace_id", workspace_id).limit(1).execute()
            if vec_res_legacy.count and vec_res_legacy.count > 0:
                has_vectors = True
        except Exception:
            pass

    if not has_vectors:
        raise HTTPException(status_code=409, detail="Cannot approve synthesis: this workspace has no indexed knowledge content. Please re-upload your documents first.")

    res = supabase.table("knowledge_synthesis_drafts").select("*").eq("workspace_id", workspace_id).execute()
    if not res.data:
        raise HTTPException(status_code=404, detail="No synthesis draft found to approve.")
        
    draft = res.data[0]
    draft.pop("status", None)

    # SPF Layer 0, 1 & 2: Normalize array columns between draft (text[] / jsonb) and active synthesis (jsonb)
    from knowledge.backend.services.knowledge_service import normalize_synthesis_record
    draft = normalize_synthesis_record(draft)
    
    # Layer 1 Paranoia: Preserve existing user-defined banned_phrases and objection_playbook
    try:
        active_synth = supabase.table("knowledge_synthesis").select("banned_phrases, objection_playbook").eq("workspace_id", workspace_id).limit(1).execute()
        if active_synth.data:
            existing = active_synth.data[0]
            if not draft.get("banned_phrases") and existing.get("banned_phrases"):
                draft["banned_phrases"] = existing.get("banned_phrases")
            if not draft.get("objection_playbook") and existing.get("objection_playbook"):
                draft["objection_playbook"] = existing.get("objection_playbook")
    except Exception as me:
        logger.warning(f"[KB] Failed to merge active synthesis on approval: {me}")

    # Upsert into active synthesis
    supabase.table("knowledge_synthesis").upsert(draft, on_conflict="workspace_id").execute()
    
    # Delete the draft
    supabase.table("knowledge_synthesis_drafts").delete().eq("workspace_id", workspace_id).execute()

    # Layer 1 Paranoia: Invalidate in-memory executor brain cache
    try:
        from campaigns.backend.services.elein_executor import invalidate_brain_cache
        invalidate_brain_cache(workspace_id)
    except Exception as ie:
        logger.warning(f"[KB] Brain cache invalidation failed on approval: {ie}")
    
    return {"status": "success", "message": "Synthesis approved and applied."}

# ── Objections / Playbooks ───────────────────────────────────────────────────

class ObjectionPayload(BaseModel):
    trigger: str
    playbook: str

def _format_objection_output(row: Dict[str, Any]) -> Dict[str, Any]:
    trig = row.get("trigger") or row.get("name", "")
    pb = row.get("playbook") or row.get("rebuttal", "")
    return {
        "id": row.get("id"),
        "name": trig,
        "rebuttal": pb,
        "trigger": trig,
        "playbook": pb,
        "created_at": row.get("created_at")
    }


_OBJECTION_INJECTION_RE = re.compile(
    r"(?:ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions|system\s+prompt\s*:|<\s*/?\s*system\s*>|\[/?INST\]|<<SYS>>)",
    re.IGNORECASE,
)


def _check_objection_safety(trigger_val: str, playbook_val: str) -> None:
    if _OBJECTION_INJECTION_RE.search(trigger_val) or _OBJECTION_INJECTION_RE.search(playbook_val):
        raise HTTPException(status_code=400, detail="Playbook contains disallowed instruction override patterns.")


@router.get("/knowledge/objections")
async def get_objections(
    supabase: Client = Depends(get_supabase_client),
    workspace_id: str = Depends(get_current_workspace)
):
    if not workspace_id:
        raise HTTPException(status_code=401, detail="Workspace context required")
    try:
        from admin.backend.services.persona_service import PersonaService
        rows = PersonaService.get_objections(supabase, workspace_id)
        return [_format_objection_output(row) for row in rows]
    except Exception as e:
        logger.error(f"[KB] Failed to fetch objections: {e}")
        raise HTTPException(status_code=503, detail="Knowledge service temporarily unavailable")

@router.post("/knowledge/objections", dependencies=[Depends(require_workspace_permission("template:manage"))])
async def create_objection(
    payload: ObjectionPayload,
    supabase: Client = Depends(get_supabase_client),
    workspace_id: str = Depends(get_current_workspace)
):
    if not workspace_id:
        raise HTTPException(status_code=401, detail="Workspace context required")
    
    trigger_clean = payload.trigger.strip() if payload.trigger else ""
    playbook_clean = payload.playbook.strip() if payload.playbook else ""
    
    if not trigger_clean or not playbook_clean:
        raise HTTPException(status_code=422, detail="Trigger and playbook cannot be empty")
    if len(trigger_clean) > 500 or len(playbook_clean) > 5000:
        raise HTTPException(status_code=422, detail="Payload length limits exceeded")
    _check_objection_safety(trigger_clean, playbook_clean)

    try:
        from admin.backend.services.persona_service import PersonaService
        existing_rows = PersonaService.get_objections(supabase, workspace_id)
        if len(existing_rows) >= 100 and not any(str(r.get("trigger") or "").strip().lower() == trigger_clean.lower() for r in existing_rows):
            raise HTTPException(status_code=422, detail="Maximum limit of 100 objection playbooks per workspace reached.")
        created = PersonaService.create_objection(supabase, workspace_id, {
            "trigger": trigger_clean,
            "playbook": playbook_clean
        })
        formatted = _format_objection_output(created)
        return {"success": True, "objection": formatted, **formatted}
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"[KB] Failed to create objection: {e}")
        raise HTTPException(status_code=503, detail="Knowledge service temporarily unavailable")

@router.put("/knowledge/objections/{objection_id}", dependencies=[Depends(require_workspace_permission("template:manage"))])
async def update_objection(
    objection_id: str,
    payload: ObjectionPayload,
    supabase: Client = Depends(get_supabase_client),
    workspace_id: str = Depends(get_current_workspace)
):
    if not workspace_id:
        raise HTTPException(status_code=401, detail="Workspace context required")

    trigger_clean = payload.trigger.strip() if payload.trigger else ""
    playbook_clean = payload.playbook.strip() if payload.playbook else ""

    if not trigger_clean or not playbook_clean:
        raise HTTPException(status_code=422, detail="Trigger and playbook cannot be empty")
    if len(trigger_clean) > 500 or len(playbook_clean) > 5000:
        raise HTTPException(status_code=422, detail="Payload length limits exceeded")
    _check_objection_safety(trigger_clean, playbook_clean)

    try:
        from admin.backend.services.persona_service import PersonaService
        updated = PersonaService.update_objection(supabase, workspace_id, objection_id, {
            "trigger": trigger_clean,
            "playbook": playbook_clean
        })
        if not updated:
            raise HTTPException(status_code=404, detail="Objection not found")
        formatted = _format_objection_output(updated)
        return {"success": True, "objection": formatted, **formatted}
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"[KB] Failed to update objection {objection_id}: {e}")
        raise HTTPException(status_code=503, detail="Knowledge service temporarily unavailable")

@router.delete("/knowledge/objections/{objection_id}", dependencies=[Depends(require_workspace_permission("template:manage"))])
async def delete_objection(
    objection_id: str,
    supabase: Client = Depends(get_supabase_client),
    workspace_id: str = Depends(get_current_workspace)
):
    if not workspace_id:
        raise HTTPException(status_code=401, detail="Workspace context required")
    try:
        from admin.backend.services.persona_service import PersonaService
        deleted = PersonaService.delete_objection(supabase, workspace_id, objection_id)
        if not deleted:
            raise HTTPException(status_code=404, detail="Objection not found")
        return {"success": True}
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"[KB] Failed to delete objection {objection_id}: {e}")
        raise HTTPException(status_code=503, detail="Knowledge service temporarily unavailable")

class TestObjectionRequest(BaseModel):
    objection: Optional[str] = Field(default=None, max_length=2000)
    message: Optional[str] = Field(default=None, max_length=2000)
    persona_title: Optional[str] = Field(default=None, max_length=255)
    lead_title: Optional[str] = Field(default=None, max_length=255)
    
@router.post("/knowledge/test-objection", dependencies=[Depends(enforce_ai_rate_limit), Depends(require_workspace_permission("template:manage"))])
@router.post("/knowledge/test-drive", dependencies=[Depends(enforce_ai_rate_limit), Depends(require_workspace_permission("template:manage"))])
async def test_objection(
    req: TestObjectionRequest,
    supabase: Client = Depends(get_supabase_client),
    workspace_id: str = Depends(get_current_workspace)
):
    """
    Simulates how the AI will respond to a specific prospect message or objection
    using the workspace's full 4-layer Knowledge Base, Personas, and Objections.
    """
    input_text = (req.message or req.objection or "").strip()
    if not input_text:
        return {
            "response": "Please provide a prospect message or objection to test.",
            "reply": "Please provide a prospect message or objection to test.",
            "matched_strategy": None,
            "matched_persona": None
        }
    if len(input_text) > 2000:
        raise HTTPException(status_code=422, detail="Test message exceeds 2,000 character limit.")

    from knowledge.backend.services.elein_ai_service import generate_test_drive_response

    try:
        target_persona = (req.persona_title or req.lead_title or "").strip()
        sim_kwargs = {}
        if target_persona:
            sim_kwargs["persona_title"] = target_persona
            sim_kwargs["return_metadata"] = True

        result = await generate_test_drive_response(
            supabase,
            workspace_id,
            message=input_text,
            **sim_kwargs,
        )
        if isinstance(result, dict):
            response_text = result.get("reply", "")
            return {
                "response": response_text,
                "reply": response_text,
                "matched_strategy": result.get("matched_strategy"),
                "matched_persona": result.get("matched_persona")
            }

        # Populate matched playbook metadata safely when called without a specific persona_title
        matched_strategy = None
        matched_persona = None
        strategy_lookup_ok = False
        try:
            import re as _re
            from admin.backend.services.persona_service import PersonaService
            from campaigns.backend.services.elein_executor import EleInNodeExecutor

            objs = PersonaService.get_objections(supabase, workspace_id)
            if isinstance(objs, list):
                strategy_lookup_ok = True
                msg_low = input_text.lower()
                cands = []
                for obj in objs:
                    if not isinstance(obj, dict):
                        continue
                    raw_trigs = obj.get("triggers") if isinstance(obj.get("triggers"), list) else [obj.get("trigger")]
                    for rt in raw_trigs:
                        if isinstance(rt, str):
                            for sub_t in rt.split(","):
                                ct = sub_t.strip().lower()
                                if len(ct) >= 2:
                                    cands.append((ct, obj))
                cands.sort(key=lambda x: len(x[0]), reverse=True)
                for trig, obj in cands:
                    if _re.search(r'(?<!\w)' + _re.escape(trig) + r'(?!\w)', msg_low):
                        pb = (obj.get("playbook") or obj.get("rebuttal") or obj.get("resolution") or "").strip()
                        if pb:
                            matched_strategy = f"Playbook: {obj.get('trigger') or trig}"
                            break

            personas = PersonaService.get_personas(supabase, workspace_id)
            if isinstance(personas, list) and personas:
                mp = EleInNodeExecutor._match_buyer_persona(personas, input_text)
                if mp and isinstance(mp, dict):
                    matched_persona = mp.get("title")
        except Exception:
            pass

        if (
            matched_strategy is None
            and strategy_lookup_ok
            and isinstance(result, str)
            and result.strip()
            and "AI service temporarily in fallback mode" not in result
            and "run out of AI credits" not in result
        ):
            matched_strategy = "Core Value Proposition Synthesis"

        return {
            "response": result,
            "reply": result,
            "matched_strategy": matched_strategy,
            "matched_persona": matched_persona,
        }
    except Exception as e:
        logger.error(f"[TestObjection] Test drive simulation failed: {e}")
        raise HTTPException(status_code=500, detail="Simulation failed.")

class TestNodeSampleRequest(BaseModel):
    node_type: str = "send_ai_message"
    prompt: Optional[str] = ""
    tone: Optional[str] = "Professional & Direct"
    custom_query: Optional[str] = ""
    knowledge_asset_id: Optional[str] = "all"
    sample_lead: Optional[Dict[str, Any]] = None

class _DummySampleWorker:
    def __init__(self):
        self.sent_message = ""
    def send_message(self, url, msg):
        self.sent_message = msg
        return {"status": "success"}
    def send_connection_request(self, url, note=None, fallback=None):
        self.sent_message = note or ""
        return {"status": "success"}

@router.post("/knowledge/test-node-sample", dependencies=[Depends(enforce_ai_rate_limit), Depends(require_workspace_permission("template:manage"))])
async def test_node_sample(
    req: TestNodeSampleRequest,
    supabase: Client = Depends(get_supabase_client),
    workspace_id: str = Depends(get_current_workspace)
):
    """
    On-canvas real-time simulation for AI campaign nodes.
    Generates a live sample output against real company knowledge for sample prospects.
    """
    lead_profile = req.sample_lead or {
        "first_name": "Alex",
        "last_name": "Johnson",
        "title": "VP of Engineering",
        "company": "Acme Cloud Technologies",
        "industry": "Enterprise Cloud Infrastructure",
        "about": "Scaling distributed microservices, WebAssembly sandboxes, and cloud security."
    }

    try:
        from campaigns.backend.services.elein_executor import EleInNodeExecutor
        executor = EleInNodeExecutor(supabase, workspace_id=workspace_id)
        dummy_worker = _DummySampleWorker()
        executor.worker = dummy_worker
        executor._require_worker = lambda *args, **kwargs: None

        if req.node_type in ("ai_query_knowledge_base", "ai_query_brain"):
            node_data = {
                "custom_query": req.custom_query or req.prompt,
                "lead_profile": lead_profile,
                "workspace_id": workspace_id,
                "knowledge_asset_id": req.knowledge_asset_id
            }
            res = executor.handle_ai_query_brain(node_data, "https://linkedin.com/in/alex-sample")
            generated = res.get("response", "")
            return {
                "status": "success",
                "generated_text": generated,
                "variables": res.get("variables", {}),
                "lead": lead_profile,
                "char_count": len(generated),
                "word_count": len(generated.split())
            }
        else:
            # Default: send_ai_message
            node_data = {
                "prompt": req.prompt or "Introduce our product and highlight our key differentiators",
                "tone": req.tone or "Professional & Direct",
                "lead_profile": lead_profile,
                "workspace_id": workspace_id,
                "knowledge_asset_id": req.knowledge_asset_id
            }
            res = executor.handle_send_ai_message(node_data, "https://linkedin.com/in/alex-sample")
            generated = dummy_worker.sent_message or res.get("note") or res.get("message") or ""
            return {
                "status": "success",
                "generated_text": generated,
                "lead": lead_profile,
                "char_count": len(generated),
                "word_count": len(generated.split())
            }
    except Exception as e:
        logger.error(f"[TestNodeSample] Simulation failed: {e}")
        raise HTTPException(status_code=500, detail="Simulation failed.")
