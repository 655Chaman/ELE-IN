from fastapi import APIRouter, HTTPException, Depends
from typing import List, Dict, Any, Optional
import re
from pydantic import BaseModel, Field
from supabase import Client
from admin.backend.services.persona_service import PersonaService
from knowledge.backend.services.knowledge_service import KnowledgeService
from core.backend.api.auth_dep import get_supabase_client, get_current_workspace, require_workspace_permission
from core.backend.api.rate_limit import enforce_ai_rate_limit
from core.backend.services.credit_service import normalize_tier, TIER_LIMITS

router = APIRouter(tags=["personas"])

_PERSONA_INJECTION_RE = re.compile(
    r"(?:ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions|system\s+prompt\s*:|<\s*/?\s*system\s*>|\[/?INST\]|<<SYS>>)",
    re.IGNORECASE,
)


def _check_persona_safety(payload_dict: Dict[str, Any]) -> None:
    for key in ("title", "valueProp", "value_prop", "toneTweaks", "tone_tweaks"):
        val = payload_dict.get(key)
        if isinstance(val, str) and _PERSONA_INJECTION_RE.search(val):
            raise HTTPException(status_code=400, detail=f"Persona field '{key}' contains disallowed instruction override patterns.")
    for key in ("painPoints", "pain_points", "targetTitles", "target_titles"):
        items = payload_dict.get(key)
        if isinstance(items, list):
            for item in items:
                if isinstance(item, str) and _PERSONA_INJECTION_RE.search(item):
                    raise HTTPException(status_code=400, detail=f"Persona field '{key}' contains disallowed instruction override patterns.")


class PersonaCreate(BaseModel):
    title: str = Field(default="New Persona", min_length=1, max_length=255)
    painPoints: Optional[List[str]] = None
    pain_points: Optional[List[str]] = None
    valueProp: Optional[str] = Field(default=None, max_length=5000)
    value_prop: Optional[str] = Field(default="", max_length=5000)
    targetTitles: Optional[List[str]] = None
    target_titles: Optional[List[str]] = []
    toneTweaks: Optional[str] = Field(default=None, max_length=5000)
    tone_tweaks: Optional[str] = Field(default="", max_length=5000)


class PersonaUpdate(BaseModel):
    title: Optional[str] = Field(default=None, min_length=1, max_length=255)
    painPoints: Optional[List[str]] = None
    pain_points: Optional[List[str]] = None
    valueProp: Optional[str] = Field(default=None, max_length=5000)
    value_prop: Optional[str] = Field(default=None, max_length=5000)
    targetTitles: Optional[List[str]] = None
    target_titles: Optional[List[str]] = None
    toneTweaks: Optional[str] = Field(default=None, max_length=5000)
    tone_tweaks: Optional[str] = Field(default=None, max_length=5000)


class TestDriveRequest(BaseModel):
    message: Optional[str] = Field(default=None, max_length=2000)
    objection: Optional[str] = Field(default=None, max_length=2000)
    persona_title: Optional[str] = Field(default=None, max_length=255)
    lead_title: Optional[str] = Field(default=None, max_length=255)


# --- Docs API ---
@router.post("/test-drive", dependencies=[Depends(enforce_ai_rate_limit), Depends(require_workspace_permission("template:manage"))])
@router.post("/test-objection", dependencies=[Depends(enforce_ai_rate_limit), Depends(require_workspace_permission("template:manage"))])
async def test_drive_ai(
    payload: TestDriveRequest,
    supabase: Client = Depends(get_supabase_client),
    workspace_id: str = Depends(get_current_workspace)
):
    """
    Simulates how the AI will respond to a specific prospect message or objection
    using the current Knowledge Base, Personas, and Objections.
    """
    input_text = (payload.message or payload.objection or "").strip()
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

    result = await generate_test_drive_response(
        supabase,
        workspace_id,
        message=input_text,
        persona_title=payload.persona_title or payload.lead_title or "",
        return_metadata=True
    )
    if isinstance(result, dict):
        response_text = result.get("reply", "")
        return {
            "response": response_text,
            "reply": response_text,
            "matched_strategy": result.get("matched_strategy"),
            "matched_persona": result.get("matched_persona")
        }
    return {
        "response": result,
        "reply": result,
        "matched_strategy": None,
        "matched_persona": None
    }

@router.get("/campaign-context")
async def get_campaign_context(
    supabase: Client = Depends(get_supabase_client),
    workspace_id: str = Depends(get_current_workspace)
):
    """
    BRIDGE TO CAMPAIGNS MODULE
    """
    from knowledge.backend.services.knowledge_service import KnowledgeService
    
    assets = KnowledgeService.get_assets(supabase, workspace_id)
    synthesis = KnowledgeService.get_synthesis(supabase, workspace_id)
    personas = PersonaService.get_personas(supabase, workspace_id)
    objections = PersonaService.get_objections(supabase, workspace_id)
    
    return {
        "is_ready": len(assets) > 0 and len(personas) > 0,
        "brain": {
            "synthesis": synthesis,
            "assets_count": len(assets),
            "personas": personas,
            "objection_playbook": objections
        }
    }

# --- Personas API ---

@router.get("/personas", response_model=List[Dict])
def get_personas(
    supabase: Client = Depends(get_supabase_client),
    workspace_id: str = Depends(get_current_workspace)
):
    return PersonaService.get_personas(supabase, workspace_id)

@router.post("/personas", response_model=Dict, dependencies=[Depends(require_workspace_permission("template:manage"))])
def create_persona(
    payload: PersonaCreate,
    supabase: Client = Depends(get_supabase_client),
    workspace_id: str = Depends(get_current_workspace)
):
    payload_data = payload.model_dump(exclude_unset=True) if hasattr(payload, "model_dump") else payload.dict(exclude_unset=True)
    _check_persona_safety(payload_data)

    # Paranoia Layer 1: Enforce Normalized Tier Buyer Persona Limits
    try:
        ws_res = supabase.table("workspaces").select("tier, plan").eq("id", workspace_id).execute()
    except Exception:
        ws_res = supabase.table("workspaces").select("tier").eq("id", workspace_id).execute()
    raw_tier = (ws_res.data[0].get("tier") or ws_res.data[0].get("plan") or "FREE") if ws_res.data else "FREE"
    ws_tier = normalize_tier(raw_tier)
    limits = TIER_LIMITS.get(ws_tier, TIER_LIMITS["FREE"])
    max_personas = limits.get("max_personas", 1)
    
    current_count = supabase.table("personas").select("id", count="exact").eq("workspace_id", workspace_id).execute().count or 0
    if current_count >= max_personas:
        raise HTTPException(
            status_code=403,
            detail=f"Persona limit reached: {ws_tier.capitalize()} Tier allows up to {max_personas} buyer persona{'s' if max_personas != 1 else ''}. Upgrade to Growth Pro to define up to 10 personas."
        )

    return PersonaService.create_persona(supabase, workspace_id, payload_data)

@router.put("/personas/{persona_id}", response_model=Dict, dependencies=[Depends(require_workspace_permission("template:manage"))])
def update_persona(
    persona_id: str, 
    payload: PersonaUpdate,
    supabase: Client = Depends(get_supabase_client),
    workspace_id: str = Depends(get_current_workspace)
):
    payload_data = payload.model_dump(exclude_unset=True) if hasattr(payload, "model_dump") else payload.dict(exclude_unset=True)
    _check_persona_safety(payload_data)
    updated = PersonaService.update_persona(supabase, workspace_id, persona_id, payload_data)
    if not updated:
        raise HTTPException(status_code=404, detail="Persona not found")
    return updated

@router.delete("/personas/{persona_id}", dependencies=[Depends(require_workspace_permission("template:manage"))])
def delete_persona(
    persona_id: str,
    supabase: Client = Depends(get_supabase_client),
    workspace_id: str = Depends(get_current_workspace)
):
    success = PersonaService.delete_persona(supabase, workspace_id, persona_id)
    if not success:
        raise HTTPException(status_code=404, detail="Persona not found")
    return {"status": "success"}

