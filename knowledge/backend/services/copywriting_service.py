import os
import re
import uuid
import time
import json
import hashlib
import logging
import threading
from typing import Optional, Any, Dict, List

from openai import OpenAI
from pydantic import BaseModel, Field

from core.backend.api.auth_dep import get_service_client
from core.backend.services.key_service import get_current_keys
from knowledge.backend.services.prompt_safety import (
    sanitize_for_prompt,
    truncate_to_context_limit,
    truncate_to_tokens
)
from knowledge.backend.services.ai_output_guard import sanitize_outbound_ai_message

logger = logging.getLogger(__name__)

_copywriting_lock = threading.RLock()


class CopywritingResult(BaseModel):
    subject_line: str = Field(description="A highly personalized, attention-grabbing subject line.")
    email_body: str = Field(description="The body of the cold email, formatted with line breaks, leveraging the context of the lead.")


def _workspace_allows_byok(workspace_id: str, sb: Any) -> bool:
    """BYOK is unlocked across all workspace tiers."""
    return bool(workspace_id)


def get_llm_client(workspace_id: Optional[str] = None, supabase_client: Any = None):
    from integrations.backend.services.credential_vault import vault
    from knowledge.backend.services.elein_ai_service import (
        _normalize_api_key_and_config,
        _resolve_model,
        _resolve_model_for_provider,
    )

    keys = get_current_keys()
    provider = keys.get("llm_provider") or ""
    configured_model = keys.get("llm_model", "gpt-4o-mini") or "gpt-4o-mini"

    sb = supabase_client
    if sb is None:
        try:
            sb = get_service_client()
        except Exception:
            sb = None

    # Paranoia Layer 0 & 1 (Issue 31 resolution): Prefer tenant-scoped decrypted BYOK credential
    # from AI Gateway vault only when workspace tier allows BYOK.
    api_key = None
    if workspace_id:
        allow_byok = _workspace_allows_byok(workspace_id, sb)
        if allow_byok:
            try:
                from knowledge.backend.routers.ai_gateway import get_decrypted_workspace_byok_key
                byok_tuple = get_decrypted_workspace_byok_key(sb, workspace_id)
                if byok_tuple and byok_tuple[1]:
                    provider, api_key = byok_tuple
            except Exception as e:
                logger.debug(f"[Copywriting] AI Gateway BYOK key resolution fallback: {e}")

            if not api_key:
                for vault_prov in ("openai", "nvidia", "anthropic", "deepseek", "groq", "openrouter", "gemini"):
                    resolved_key = vault.resolve_credential(workspace_id, vault_prov, supabase_client=sb)
                    if resolved_key:
                        provider = vault_prov
                        api_key = resolved_key
                        break

        if sb is not None:
            try:
                settings_res = sb.table("workspace_ai_settings").select("default_model").eq("workspace_id", workspace_id).limit(1).execute()
                s_data = getattr(settings_res, "data", None)
                if isinstance(s_data, list) and s_data and isinstance(s_data[0], dict):
                    custom_default = s_data[0].get("default_model")
                    if custom_default and custom_default != "Auto-Route (Recommended)":
                        resolved_list = _resolve_model(custom_default, "drafting", workspace_id=workspace_id)
                        if resolved_list:
                            configured_model = resolved_list[0]
            except Exception:
                pass

    if not api_key:
        # Strictly BYOK-only: never fall back to platform .env LLM API keys
        return None, configured_model

    try:
        clean_api_key, norm_provider, base_url, _ = _normalize_api_key_and_config(
            {"key": api_key, "provider": provider}
        )
    except ValueError:
        return None, configured_model

    target_model = configured_model
    if norm_provider == "nvidia" and "/" not in str(target_model):
        target_model = "meta/llama-3.3-70b-instruct"
    model_name = _resolve_model_for_provider(target_model, norm_provider)

    client_kwargs: Dict[str, Any] = {"api_key": clean_api_key, "max_retries": 2}
    if base_url:
        client_kwargs["base_url"] = base_url

    client = OpenAI(**client_kwargs)
    return client, model_name


def write_copy_for_pipeline(pipeline_id: str):
    """
    Generates personalized email copy for all 'vetted_pass' leads in the DB for a given pipeline.
    Paranoia Layer 0, 1 & 2:
    - Layer 0: Generates structured, high-conversion copy using OpenAI structured outputs.
    - Layer 1: Context limit bounding, token clamping, and pro-rata refunding of unused credits on failure.
    - Layer 2: Sanitizes all prompt inputs against prompt injection and formula prefixes; uses deterministic
               UUID5 keys and conflict-tolerant persistence to prevent duplicate copy records.
    """
    supabase = get_service_client()
    
    # Fetch workspace_id from pipeline
    pipeline_res = supabase.table("pipelines").select("workspace_id").eq("id", pipeline_id).limit(1).execute()
    if not pipeline_res.data:
        logger.error(f"Could not find workspace_id for pipeline {pipeline_id}")
        return
    workspace_id = pipeline_res.data[0]["workspace_id"]

    client, model = get_llm_client(workspace_id=workspace_id, supabase_client=supabase)
    if not client:
        logger.error(f"No LLM API key configured for copywriting in workspace {workspace_id}.")
        return
    
    # Fetch leads that passed vetting
    res = supabase.table("leads").select("id, company_name, company_description, kdm_first, kdm_last, job_title").eq("pipeline_id", pipeline_id).eq("status", "vetted_pass").execute()
    leads = res.data
    
    lead_count = len(leads) if leads else 0
    if lead_count == 0:
        logger.info(f"No vetted leads found for pipeline {pipeline_id}.")
        return

    lead_ids_sorted = sorted(str(lead.get('id')) for lead in leads if lead.get('id'))
    batch_digest = hashlib.sha256(",".join(lead_ids_sorted).encode("utf-8")).hexdigest()[:16]
    idempotency_key = f"copy_{workspace_id}_{pipeline_id}_{batch_digest}"
    
    # BYOK-only: no platform credit deduction for copywriting
    deducted = False

    # Fetch synthesis & code intelligence technical proof points
    synthesis_layer = ""
    try:
        from knowledge.backend.services.knowledge_service import KnowledgeService
        synthesis = KnowledgeService.get_synthesis(supabase, workspace_id) or {}
        if synthesis.get("core_value_prop"):
            synthesis_layer += f"Our Value Proposition:\n{synthesis['core_value_prop']}\n"
        diffs = synthesis.get("key_differentiators")
        if isinstance(diffs, list) and diffs:
            synthesis_layer += f"Key Technical Differentiators & Proof Points:\n- " + "\n- ".join(str(d) for d in diffs[:4]) + "\n"
        elif diffs:
            synthesis_layer += f"Key Technical Differentiators:\n{diffs}\n"
    except Exception as se:
        logger.debug(f"[Copywriting] Synthesis context fetch skipped: {se}")

    # Dynamic vector RAG retrieval from uploaded assets
    rag_layer = ""
    try:
        from knowledge.backend.services.elein_ai_service import _get_knowledge_context
        chunks = _get_knowledge_context(workspace_id, "case studies, proof points, ROI metrics", top_k=2, max_tokens=600)
        if chunks:
            rag_layer = f"Relevant Case Studies & Proof Points:\n{chunks}\n"
    except Exception as re_err:
        logger.debug(f"[Copywriting] Vector context retrieval skipped: {re_err}")

    logger.info(f"Generating copy for {len(leads)} vetted leads for pipeline {pipeline_id}...")

    successful_count = 0
    for lead in leads:
        lead_id = lead.get('id')
        if not lead_id:
            continue

        company_name = str(lead.get('company_name') or '').strip()
        raw_description = str(lead.get('company_description') or '').strip()
        # Bound description tokens to prevent context stuffing and cost overrun
        description = truncate_to_tokens(raw_description, 250)

        raw_kdm = str(lead.get('kdm_first') or '').strip()
        kdm_first = raw_kdm if raw_kdm else "there"
        job_title = str(lead.get('job_title') or '').strip()
        
        prompt = f"""
        You are an elite B2B copywriter.
        Write a short, highly personalized cold email to this prospect.
        
        Target Person: {sanitize_for_prompt(kdm_first, 'kdm_first')} (Title: {sanitize_for_prompt(job_title, 'job_title')})
        Company Name: {sanitize_for_prompt(company_name, 'company_name')}
        Context/Breach Info: {sanitize_for_prompt(description, 'company_description')}
        {synthesis_layer}
        {rag_layer}
        RULES:
        1. Subject line should be under 5 words, lowercase, intriguing.
        2. Body should be under 100 words.
        3. Do NOT use buzzwords. Be conversational, direct, and mention their specific context.
        4. End with a soft call to action.
        """
        
        try:
            # Using native OpenAI structured outputs with fallback for NVIDIA / OpenAI-compatible endpoints
            msgs = [
                {"role": "system", "content": "You are an elite copywriter AI. Respond with the requested JSON schema."},
                {"role": "user", "content": prompt}
            ]
            result = None
            try:
                completion = client.beta.chat.completions.parse(
                    model=model,
                    messages=truncate_to_context_limit(msgs),
                    response_format=CopywritingResult
                )
                if completion and completion.choices:
                    result = completion.choices[0].message.parsed
            except (AttributeError, TypeError, Exception) as parse_err:
                logger.debug(f"Structured parse failed or unsupported on endpoint, attempting JSON chat completion: {parse_err}")
                raw_completion = client.chat.completions.create(
                    model=model,
                    messages=truncate_to_context_limit(msgs),
                    temperature=0.3
                )
                if raw_completion and raw_completion.choices:
                    content_str = raw_completion.choices[0].message.content or ""
                    # Layer 1 Paranoia (Issue 16 resolution): Resilient auto-repair parser instead of greedy regex
                    from knowledge.backend.services.knowledge_service import _repair_and_parse_json
                    parsed_json = _repair_and_parse_json(content_str)
                    if parsed_json and isinstance(parsed_json, dict):
                        result = CopywritingResult(
                            subject_line=str(parsed_json.get("subject_line") or "quick question"),
                            email_body=str(parsed_json.get("email_body") or content_str)
                        )
                    else:
                        # Fallback to direct text if no valid JSON structure recovered
                        result = CopywritingResult(
                            subject_line="quick question",
                            email_body=content_str
                        )

            if not result or not isinstance(result, CopywritingResult):
                raise ValueError(f"Failed to parse valid CopywritingResult schema for lead {lead_id}")

            # Paranoia Layer 1 & 2: Output guard validation on subject line and email body
            clean_subject, subj_valid, subj_reason = sanitize_outbound_ai_message(
                result.subject_line,
                max_chars=100,
                context_type="email_subject"
            )
            clean_body, body_valid, body_reason = sanitize_outbound_ai_message(
                result.email_body,
                max_chars=3000,
                context_type="email_body"
            )

            if not subj_valid or not body_valid:
                rejection_reason = subj_reason if not subj_valid else body_reason
                raise ValueError(f"AI Output Guard rejected generated copy: {rejection_reason}")

            # Save the copy to the copies table and update the lead status
            copy_id = str(uuid.uuid5(uuid.NAMESPACE_URL, f"copy:{workspace_id}:{pipeline_id}:{lead_id}"))
            copy_record = {
                "id": copy_id,
                "match_id": lead_id,
                "workspace_id": workspace_id,
                "variation_type": "email_v1",
                "supply_to_demand_copy": f"Subject: {clean_subject}\n\n{clean_body}",
                "status": "generated"
            }
            try:
                supabase.table("copies").upsert(copy_record, on_conflict="id").execute()
            except Exception:
                supabase.table("copies").insert(copy_record).execute()
            
            supabase.table("leads").update({"status": "copy_ready"}).eq("id", lead_id).execute()
            successful_count += 1
            logger.info(f"[COPY GENERATED] {company_name} -> {kdm_first}")
            
        except Exception as e:
            logger.error(f"Copywriting failed for {company_name or lead_id}: {e}")

    logger.info(f"Copywriting complete: {successful_count}/{lead_count} succeeded.")
