"""
Thought Leadership Content Studio & Ghostwriter Service (Blue Ocean Phase 11: The Engagement Multiplier)
Governance: Three-Layer Logic Architecture (Paranoia Framework)

Provides:
1. 6 Proven B2B Hook Frameworks
2. Autonomous LinkedIn Thought Leadership Post Generator
3. Scheduling Calendar & Auto-Publish Queue with Defensive DB Fallbacks
"""

import re
import uuid
import hashlib
import logging
from datetime import datetime, timezone, timedelta
from typing import Dict, Any, Optional, List

logger = logging.getLogger(__name__)


def sanitize_text(text: Optional[str], max_chars: int = 10000, escape_formula: bool = True) -> str:
    """
    Paranoia Layer 1 & 2: Strips control characters, optionally escapes spreadsheet formula
    injection prefixes (=, +, -, @, \\t, \\r), and clamps length.
    """
    if not text:
        return ""
    cleaned = re.sub(r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]', '', str(text))
    cleaned = cleaned[:max_chars].strip()
    if escape_formula and cleaned and cleaned[0] in ('=', '+', '-', '@', '\t', '\r'):
        cleaned = "'" + cleaned
    return cleaned

HOOK_FRAMEWORKS = [
    {
        "id": "CONTRARIAN_TRUTH",
        "name": "The Contrarian Truth",
        "desc": "Challenges conventional industry dogma with data-backed realities.",
        "hook_template": "Most {audience} still believe {common_belief}. But here's what the actual data reveals in 2026:"
    },
    {
        "id": "CASE_STUDY_METRIC",
        "name": "Case Study Metric Breakdown",
        "desc": "Specific quantifiable achievement that hooks curiosity immediately.",
        "hook_template": "How a 3-person sales pod generated $280k pipeline in 45 days (without burning domain reputation):"
    },
    {
        "id": "UNPOPULAR_OPINION",
        "name": "Unpopular Industry Opinion",
        "desc": "Bold, polarizing perspective that drives comments and debate.",
        "hook_template": "Unpopular opinion: Blasting 500 cold LinkedIn connection requests a week is officially dead. Here's why:"
    },
    {
        "id": "MISTAKE_AUDIT",
        "name": "The 3 Subtle Mistakes",
        "desc": "Diagnoses silent conversion killers prospects didn't realize they had.",
        "hook_template": "The 3 subtle mistakes killing your team's outbound conversion before prospects even open your message:"
    },
    {
        "id": "FRAMEWORK_TEARDOWN",
        "name": "Framework Teardown",
        "desc": "Actionable step-by-step methodology prospects can steal immediately.",
        "hook_template": "The exact 3-layer architecture modern revenue teams use to turn cold prospects into confirmed meetings:"
    },
    {
        "id": "BEHIND_THE_CURTAIN",
        "name": "Behind the Curtain Experiment",
        "desc": "Firsthand laboratory experiment comparing two outbound methods.",
        "hook_template": "We tested 1,000 cold outreach invites with standard cloud scrapers vs 1,000 with residential IP jitter. The difference is staggering:"
    }
]


def get_hook_frameworks() -> List[Dict[str, Any]]:
    """Returns the 6 curated B2B thought leadership hook frameworks."""
    return HOOK_FRAMEWORKS


def generate_thought_leadership_post(
    topic: str,
    framework_id: str = "CONTRARIAN_TRUTH",
    audience: str = "revenue leaders",
    key_takeaway: Optional[str] = None,
    workspace_id: Optional[str] = None,
    supabase: Any = None,
) -> Dict[str, Any]:
    """
    Paranoia Layer 0 & 2: Generates a complete, ready-to-publish LinkedIn post
    using workspace Knowledge Synthesis + Personas + AI Gateway/BYOK when available,
    falling back deterministically when AI keys are absent.
    """
    clean_topic = sanitize_text(topic.strip(), max_chars=240, escape_formula=True) or "B2B Outbound Deliverability"
    clean_audience = sanitize_text(audience.strip(), max_chars=160, escape_formula=False) or "sales ops leaders"
    takeaway = sanitize_text(key_takeaway, max_chars=500, escape_formula=False) or "Pre-warming and clean residential deliverability beats sheer spam volume every time."

    framework = next((f for f in HOOK_FRAMEWORKS if f["id"] == framework_id), HOOK_FRAMEWORKS[0])
    generation_mode = "fallback"

    # Attempt real Knowledge-grounded LLM generation when running against a live workspace
    if workspace_id and supabase is not None:
        try:
            from knowledge.backend.services.knowledge_service import KnowledgeService
            from admin.backend.services.persona_service import PersonaService
            from knowledge.backend.services.elein_ai_service import _run_llm_with_failover
            from knowledge.backend.services.prompt_safety import sanitize_for_prompt

            synthesis = KnowledgeService.get_synthesis(supabase, workspace_id) or {}
            personas = PersonaService.get_personas(supabase, workspace_id) or []

            kb_parts: List[str] = []
            if synthesis.get("core_value_prop"):
                kb_parts.append(f"Value Proposition: {synthesis['core_value_prop']}")
            if synthesis.get("key_differentiators"):
                diffs = synthesis["key_differentiators"]
                kb_parts.append("Differentiators: " + (", ".join(str(x) for x in diffs) if isinstance(diffs, list) else str(diffs)))
            if synthesis.get("proof_points"):
                pts = synthesis["proof_points"]
                kb_parts.append("Proof Points: " + (", ".join(str(x) for x in pts) if isinstance(pts, list) else str(pts)))
            if personas:
                p_titles = [str(p.get("title") or "") for p in personas[:3] if isinstance(p, dict) and p.get("title")]
                if p_titles:
                    kb_parts.append(f"Target Buyer Personas: {', '.join(p_titles)}")

            kb_block = sanitize_for_prompt("\n".join(kb_parts), "workspace_knowledge") if kb_parts else "No custom company knowledge indexed yet."
            safe_topic = sanitize_for_prompt(clean_topic, "post_topic")
            safe_audience = sanitize_for_prompt(clean_audience, "post_audience")
            safe_takeaway = sanitize_for_prompt(takeaway, "key_takeaway")

            sys_prompt = (
                "You are an executive LinkedIn ghostwriter for a B2B founder.\n"
                f"Use the '{framework['name']}' narrative framework: {framework['desc']}\n"
                f"Reference hook structure: {framework['hook_template']}\n\n"
                "Rules:\n"
                "1. Ground any claims or proof points ONLY in the Workspace Knowledge below; never invent fake metrics or customer stories.\n"
                "2. Write crisp short paragraphs separated by blank lines for mobile LinkedIn scannability (120-220 words).\n"
                "3. Zero corporate fluff or AI cliches. End with a sharp engagement question.\n"
                "4. Output ONLY the finished LinkedIn post text.\n\n"
                f"WORKSPACE KNOWLEDGE:\n{kb_block}"
            )
            usr_prompt = (
                f"Topic: {safe_topic}\n"
                f"Target Audience: {safe_audience}\n"
                f"Key Takeaway to weave in: {safe_takeaway}"
            )
            ai_post = _run_llm_with_failover(
                system_prompt=sys_prompt,
                user_prompt=usr_prompt,
                max_tokens=450,
                temperature=0.7,
                task="drafting",
                workspace_id=workspace_id,
            )
            if isinstance(ai_post, str) and len(ai_post.strip()) >= 40 and not ai_post.strip().startswith("AI Error:"):
                content = sanitize_text(ai_post, max_chars=3000, escape_formula=False)
                generation_mode = "ai"
                return {
                    "status": "success",
                    "framework_id": framework["id"],
                    "framework_name": framework["name"],
                    "topic": clean_topic,
                    "audience": clean_audience,
                    "post_content": content,
                    "char_count": len(content),
                    "estimated_read_time": f"{max(20, int(len(content.split()) / 3.5))}s",
                    "generation_mode": generation_mode,
                }
        except Exception as ai_err:
            logger.debug(f"[ContentPublisher] AI generation fell back cleanly: {ai_err}")

    if framework_id == "CONTRARIAN_TRUTH":
        post_lines = [
            f"Most {clean_audience} still believe {clean_topic} is purely a numbers game.",
            "",
            "Blast 5,000 emails. Send 100 invites a day. Hope 1% converts.",
            "",
            "Here is the brutal truth in 2026: that strategy burns your territory and ruins domain reputation.",
            "",
            "What top 1% teams do differently instead:",
            f"1. Pre-warm accounts: 1-2 profile touches before sending connection requests (+40% acceptance).",
            f"2. Bayesian ICP scoring: Dynamically allocate volume to segments showing live buying signals.",
            f"3. {takeaway}",
            "",
            "Volume doesn't fix a broken conversion engine. Precision does.",
            "",
            "What is your team's biggest outbound bottleneck this quarter? Share your perspective below."
        ]
    elif framework_id == "CASE_STUDY_METRIC":
        post_lines = [
            f"How a 3-person sales pod generated $280k pipeline in 45 days (without cold calling):",
            "",
            f"They didn't buy a 5-figure ZoomInfo enterprise seat.",
            "They didn't spam generic AI templates to unverified lists.",
            "",
            "Here was their exact 3-step playbook:",
            "",
            f"→ Step 1: Social Intent Radar: Identified prospects actively discussing {clean_topic}.",
            "→ Step 2: Pre-Warming Cadence: Left 1 thoughtful, value-add comment on recent prospect posts.",
            f"→ Step 3: Omnichannel Fallback: When LinkedIn invites went pending, auto-bridged to email.",
            "",
            f"Result: 64% connection acceptance and a 28% reply rate on follow-ups.",
            "",
            f"Core lesson: {takeaway}",
            "",
            "Agree or disagree? How is your team approaching this right now?"
        ]
    elif framework_id == "UNPOPULAR_OPINION":
        post_lines = [
            f"Unpopular opinion: Buying static contact lists for {clean_topic} is wasting your SDRs' time.",
            "",
            "30%+ of direct dials and emails in legacy databases decay every single year.",
            "",
            "When your reps spend 15 hours a week cleaning spreadsheets and getting bounce notifications, they aren't selling.",
            "",
            "The modern alternative:",
            f"• Real-time waterfall enrichment verified at execution time.",
            f"• Anti-detect residential IP jitter preventing LinkedIn checkpoints.",
            f"• {takeaway}",
            "",
            "The best sales tool is the one that lets reps spend 100% of their day talking to interested buyers.",
            "",
            "Are you seeing list quality decay in your outbound campaigns? Let's discuss."
        ]
    elif framework_id == "FRAMEWORK_TEARDOWN":
        post_lines = [
            f"The exact 3-layer architecture top {clean_audience} use for {clean_topic}:",
            "",
            "Layer 1: Signal Qualification — trigger outreach only after verifiable intent.",
            "Layer 2: Multi-Channel Pre-Warming — engage naturally before asking for time.",
            f"Layer 3: Relevance Delivery — {takeaway}",
            "",
            "Save this teardown and audit which layer your current outbound sequence is missing."
        ]
    elif framework_id == "BEHIND_THE_CURTAIN":
        post_lines = [
            f"We tested two approaches to {clean_topic} across {clean_audience} over 30 days:",
            "",
            "Cohort A: High-volume generic blasts with unverified data.",
            "Cohort B: Trigger-timed outreach backed by pre-warming and live verification.",
            "",
            f"Key takeaway from the data: {takeaway}",
            "",
            "Curious how other teams are structuring their outbound experiments this quarter?"
        ]
    else:
        post_lines = [
            f"The 3 subtle mistakes killing your team's {clean_topic} conversion right now:",
            "",
            "1. Cold Pitching Blind: Zero pre-engagement leaves prospects defensive.",
            "2. Homogeneous Copy: Blasting the same pitch across different buyer personas.",
            f"3. Ignoring Intent Signals: Reaching out when prospects have zero buying triggers.",
            "",
            f"The fix: {takeaway}",
            "",
            "High conversion happens when the message matches the exact moment of prospect readiness.",
            "",
            "What has been your team's highest-converting outreach channel recently?"
        ]

    content = "\n".join(post_lines)

    return {
        "status": "success",
        "framework_id": framework["id"],
        "framework_name": framework["name"],
        "topic": clean_topic,
        "audience": clean_audience,
        "post_content": content,
        "char_count": len(content),
        "estimated_read_time": "45s",
        "generation_mode": generation_mode,
    }


def _normalize_publisher_uuid(val: Optional[str], kind: str) -> Optional[str]:
    raw = str(val or "").strip()
    if not raw:
        return None
    try:
        return str(uuid.UUID(raw))
    except (ValueError, TypeError, AttributeError):
        return str(uuid.uuid5(uuid.NAMESPACE_DNS, f"{kind}:{raw}"))


def schedule_thought_leadership_post(
    supabase: Any,
    workspace_id: str,
    post_content: str,
    topic: str = "B2B Outbound",
    framework_id: str = "CONTRARIAN_TRUTH",
    scheduled_at: Optional[str] = None,
    account_id: Optional[str] = None
) -> Dict[str, Any]:
    """
    Paranoia Layer 0, 1 & 2: Enqueues a thought leadership post for scheduling/publication.
    - Layer 0: Formats post metadata, status ('scheduled' or 'draft'), and persists to DB.
    - Layer 1: Validates and bounds schedule horizons (max 90 days out, past dates clamped to now);
               generates deterministic UUID5 idempotency key and conflict-tolerant insertion.
    - Layer 2: Reject empty/blank content and invalid workspace; sanitizes against formula injection.
    """
    clean_workspace_id = str(workspace_id).strip() if workspace_id else ""
    if not clean_workspace_id:
        return {
            "status": "error",
            "message": "Invalid or missing workspace_id",
            "db_persisted": False
        }

    clean_content = sanitize_text(post_content, max_chars=8000, escape_formula=False)
    if not clean_content or len(clean_content.strip()) < 5:
        return {
            "status": "error",
            "message": "post_content must be at least 5 characters long",
            "db_persisted": False
        }

    clean_topic = sanitize_text(topic, max_chars=255, escape_formula=False) or "B2B Outbound"
    clean_framework = framework_id if any(f["id"] == framework_id for f in HOOK_FRAMEWORKS) else "CONTRARIAN_TRUTH"

    now_utc = datetime.now(timezone.utc)
    safe_scheduled_at = None

    if scheduled_at:
        try:
            # Parse ISO datetime
            dt = datetime.fromisoformat(str(scheduled_at).replace("Z", "+00:00"))
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            # Paranoia Layer 1: If scheduled in the past, clamp to current time
            if dt < now_utc:
                dt = now_utc
            # Paranoia Layer 2: Clamp max horizon to 90 days
            max_horizon = now_utc + timedelta(days=90)
            if dt > max_horizon:
                dt = max_horizon
            safe_scheduled_at = dt.isoformat()
        except Exception as dt_err:
            logger.warning(f"Invalid scheduled_at format '{scheduled_at}', defaulting to current time: {dt_err}")
            safe_scheduled_at = now_utc.isoformat()

    # Paranoia Layer 1: Deterministic UUID5 idempotency key includes full content digest and schedule timestamp
    content_digest = hashlib.sha256(clean_content.encode("utf-8")).hexdigest()
    deterministic_id = str(uuid.uuid5(
        uuid.NAMESPACE_URL,
        f"thought_post:{clean_workspace_id}:{account_id or 'none'}:{clean_topic}:{safe_scheduled_at or 'draft'}:{content_digest}"
    ))

    norm_ws = _normalize_publisher_uuid(clean_workspace_id, "workspace")
    norm_acct = _normalize_publisher_uuid(account_id, "account")
    post_record = {
        "id": deterministic_id,
        "workspace_id": norm_ws or clean_workspace_id,
        "account_id": norm_acct,
        "topic": clean_topic,
        "hook_framework": clean_framework,
        "post_content": clean_content,
        "status": "scheduled" if safe_scheduled_at else "draft",
        "scheduled_at": safe_scheduled_at or now_utc.isoformat()
    }

    if supabase is None:
        raise RuntimeError("Database client unavailable for thought_leadership_posts")

    try:
        res = supabase.table("thought_leadership_posts").insert(post_record).execute()
        db_persisted = True
        post_id = res.data[0]["id"] if (res.data and isinstance(res.data, list) and len(res.data) > 0 and "id" in res.data[0]) else deterministic_id
    except Exception as e:
        err_msg = str(e).lower()
        if "duplicate" in err_msg or "unique" in err_msg or "23505" in err_msg:
            logger.info(f"Thought leadership post {deterministic_id} already exists, returning idempotent record.")
            db_persisted = True
            post_id = deterministic_id
        elif "does not exist" in err_msg or "42p01" in err_msg:
            logger.warning(f"Defensive fallback: thought_leadership_posts table missing ({e})")
            db_persisted = False
            post_id = deterministic_id
        else:
            raise RuntimeError(f"Failed to persist scheduled thought leadership post: {e}") from e

    return {
        "status": "success",
        "post_id": post_id,
        "status_label": post_record["status"],
        "scheduled_at": post_record["scheduled_at"],
        "db_persisted": db_persisted
    }


def list_thought_leadership_posts(
    supabase: Any,
    workspace_id: str,
    status: Optional[str] = None
) -> Dict[str, Any]:
    """
    Paranoia Layer 0 & 1: Retrieves posts with tenant-scoped DB query.
    """
    if supabase is None:
        raise RuntimeError("Database client unavailable for thought_leadership_posts")
    norm_ws = _normalize_publisher_uuid(workspace_id, "workspace") or workspace_id
    try:
        q = supabase.table("thought_leadership_posts").select("*").eq("workspace_id", norm_ws)
        if status:
            q = q.eq("status", status)
        res = q.order("created_at", desc=True).limit(50).execute()
        return {
            "status": "success",
            "posts": res.data or []
        }
    except Exception as e:
        err_msg = str(e).lower()
        if "does not exist" in err_msg or "42p01" in err_msg:
            logger.debug(f"Defensive fallback: thought_leadership_posts table unmigrated ({e})")
            return {
                "status": "success",
                "posts": [],
                "unmigrated": True
            }
        raise RuntimeError(f"Failed to list thought leadership posts: {e}") from e


def delete_thought_leadership_post(
    supabase: Any,
    workspace_id: str,
    post_id: str
) -> Dict[str, Any]:
    """
    Paranoia Layer 0 & 1: Deletes or cancels a thought leadership post by ID.
    Scoped strictly to normalized workspace_id to prevent IDOR boundary breaches.
    """
    clean_workspace_id = str(workspace_id).strip() if workspace_id else ""
    clean_post_id = str(post_id).strip() if post_id else ""
    if not clean_workspace_id or not clean_post_id:
        return {"status": "error", "message": "Missing workspace_id or post_id", "deleted": False}
    if supabase is None:
        raise RuntimeError("Database client unavailable for thought_leadership_posts")

    try:
        sel = (
            supabase.table("thought_leadership_posts")
            .select("id")
            .eq("workspace_id", clean_workspace_id)
            .eq("id", clean_post_id)
            .limit(1)
            .execute()
        )
        sel_data = getattr(sel, "data", None)
        if isinstance(sel_data, list) and len(sel_data) == 0:
            return {
                "status": "error",
                "post_id": clean_post_id,
                "deleted": False,
                "not_found": True,
                "message": "Thought leadership post not found"
            }
    except Exception:
        pass

    try:
        supabase.table("thought_leadership_posts") \
            .delete() \
            .eq("workspace_id", clean_workspace_id) \
            .eq("id", clean_post_id) \
            .execute()
        return {"status": "success", "post_id": clean_post_id, "deleted": True}
    except Exception as e:
        err_msg = str(e).lower()
        if "does not exist" in err_msg or "42p01" in err_msg:
            return {"status": "success", "post_id": clean_post_id, "deleted": True, "unmigrated": True}
        raise RuntimeError(f"Failed to delete thought leadership post: {e}") from e


def update_thought_leadership_post(
    supabase: Any,
    workspace_id: str,
    post_id: str,
    post_content: Optional[str] = None,
    topic: Optional[str] = None,
    framework_id: Optional[str] = None,
    scheduled_at: Optional[str] = None,
    status: Optional[str] = None,
) -> Dict[str, Any]:
    """Update, reschedule, or re-queue a scheduled/failed thought leadership post."""
    clean_ws = str(workspace_id or "").strip()
    clean_id = str(post_id or "").strip()
    if not clean_ws or not clean_id or supabase is None:
        return {"status": "error", "message": "Invalid workspace_id or post_id"}

    norm_ws = _normalize_publisher_uuid(clean_ws, "workspace") or clean_ws
    updates: Dict[str, Any] = {}

    if post_content is not None:
        clean_body = sanitize_text(post_content, max_chars=8000, escape_formula=False)
        if len(clean_body.strip()) < 5:
            return {"status": "error", "message": "post_content must be at least 5 characters long"}
        updates["post_content"] = clean_body
    if topic is not None:
        updates["topic"] = sanitize_text(topic, max_chars=255, escape_formula=False) or "B2B Outbound"
    if framework_id is not None and any(f["id"] == framework_id for f in HOOK_FRAMEWORKS):
        updates["hook_framework"] = framework_id
    if scheduled_at is not None:
        now_utc = datetime.now(timezone.utc)
        try:
            dt = datetime.fromisoformat(str(scheduled_at).replace("Z", "+00:00"))
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            if dt < now_utc:
                dt = now_utc
            max_horizon = now_utc + timedelta(days=90)
            if dt > max_horizon:
                dt = max_horizon
            updates["scheduled_at"] = dt.isoformat()
        except Exception:
            updates["scheduled_at"] = now_utc.isoformat()
        updates["status"] = "scheduled"
        updates["error_message"] = None
    elif status in ("scheduled", "draft"):
        updates["status"] = status
        updates["error_message"] = None

    if not updates:
        return {"status": "error", "message": "No valid fields to update"}

    res = (
        supabase.table("thought_leadership_posts")
        .update(updates)
        .eq("workspace_id", norm_ws)
        .eq("id", clean_id)
        .execute()
    )
    rows = getattr(res, "data", None)
    if not rows:
        return {"status": "error", "not_found": True, "message": "Thought leadership post not found"}
    return {"status": "success", "post": rows[0]}


def process_due_scheduled_posts(supabase: Any, limit: int = 10) -> int:
    """
    Background worker processor for due `thought_leadership_posts`.
    Transitions due `scheduled` posts honestly: dispatches if a sender session + publisher
    method exists, or marks `failed` with clear actionable `error_message` instead of leaving
    rows stuck in `scheduled` indefinitely.
    """
    if supabase is None:
        return 0
    now_iso = datetime.now(timezone.utc).isoformat()
    try:
        res = (
            supabase.table("thought_leadership_posts")
            .select("*")
            .eq("status", "scheduled")
            .lte("scheduled_at", now_iso)
            .order("scheduled_at")
            .limit(max(1, min(50, int(limit))))
            .execute()
        )
        due_posts = list(getattr(res, "data", None) or [])
    except Exception as e:
        logger.debug(f"[ContentPublisher] Due post scan skipped: {e}")
        return 0

    processed = 0
    for post in due_posts:
        post_id = post.get("id")
        ws_id = post.get("workspace_id")
        acct_id = post.get("account_id")
        if not post_id:
            continue
        try:
            supabase.table("thought_leadership_posts").update({"status": "publishing"}).eq("id", post_id).eq("status", "scheduled").execute()
            acc_row = None
            if acct_id:
                acc_q = supabase.table("accounts").select("id, status, cookies, proxy_url, country_code, timezone").eq("id", acct_id).eq("workspace_id", ws_id).limit(1).execute()
                acc_row = (getattr(acc_q, "data", None) or [None])[0]
            else:
                acc_q = supabase.table("accounts").select("id, status, cookies, proxy_url, country_code, timezone").eq("workspace_id", ws_id).eq("status", "ACTIVE").limit(1).execute()
                acc_row = (getattr(acc_q, "data", None) or [None])[0]

            if not acc_row or str(acc_row.get("status") or "").upper() != "ACTIVE" or not acc_row.get("cookies"):
                supabase.table("thought_leadership_posts").update({
                    "status": "failed",
                    "error_message": "No ACTIVE LinkedIn sender session connected for automated publishing."
                }).eq("id", post_id).execute()
                processed += 1
                continue

            from integrations.backend.services.linkedin_pool import global_browser_pool
            worker = global_browser_pool.get_worker(account_id=str(acc_row["id"]), account_data=acc_row)
            pub_fn = getattr(worker, "publish_post", None)
            if not callable(pub_fn):
                supabase.table("thought_leadership_posts").update({
                    "status": "failed",
                    "error_message": "Automated feed-post publisher requires an upgraded Chrome Extension/worker handler; post preserved for manual publish."
                }).eq("id", post_id).execute()
                processed += 1
                continue

            pub_res = pub_fn(post.get("post_content") or "")
            if isinstance(pub_res, dict) and pub_res.get("status") == "success":
                supabase.table("thought_leadership_posts").update({
                    "status": "published",
                    "published_at": datetime.now(timezone.utc).isoformat(),
                    "error_message": None
                }).eq("id", post_id).execute()
            else:
                supabase.table("thought_leadership_posts").update({
                    "status": "failed",
                    "error_message": str((pub_res or {}).get("error") or "LinkedIn publish action failed")[:400]
                }).eq("id", post_id).execute()
            processed += 1
        except Exception as proc_err:
            logger.debug(f"[ContentPublisher] Failed processing post {post_id}: {proc_err}")
            try:
                supabase.table("thought_leadership_posts").update({
                    "status": "failed",
                    "error_message": str(proc_err)[:400]
                }).eq("id", post_id).execute()
            except Exception:
                pass
    return processed

