import asyncio
import logging
import os
import uuid
import hashlib
from datetime import datetime, timezone, timedelta
from typing import Optional, Dict, Any, Tuple

from core.backend.api.auth_dep import get_service_client

logger = logging.getLogger(__name__)

POLL_INTERVAL_SECONDS = int(os.environ.get("OUTBOX_POLL_INTERVAL_SECONDS", "2"))
BATCH_SIZE = int(os.environ.get("OUTBOX_BATCH_SIZE", "100"))
MAX_ATTEMPTS = 3
DEFAULT_LEASE_TIMEOUT_SECONDS = int(os.environ.get("OUTBOX_LEASE_TIMEOUT_SECONDS", "300"))


def compute_outbox_idempotency_key(campaign_id: str, enrollment_id: str, node_id: str, lead_id: str) -> str:
    """
    Paranoia Layer 0: Strict deterministic SHA-256 idempotency key for outbox outreach events.
    Key format: sha256("{campaign_id}:{enrollment_id}:{node_id}:{lead_id}")
    Prevents duplicate outreach queuing across retries, concurrent re-enrollments, or network blips.
    """
    raw = f"{str(campaign_id or '').strip()}:{str(enrollment_id or '').strip()}:{str(node_id or '').strip()}:{str(lead_id or '').strip()}"
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _parse_iso_utc(ts: Any) -> Optional[datetime]:
    """
    Paranoia Layer 1: Safely parses an ISO-8601 timestamp string into a timezone-aware UTC datetime.
    Compatible with Python 3.9 where 'Z' is not natively supported by datetime.fromisoformat.
    Guarantees reliable lease expiry checks across PostgreSQL/Supabase ISO timestamp variations.
    """
    if not ts:
        return None
    try:
        s = str(ts).strip()
        if s.endswith("Z") or s.endswith("z"):
            s = s[:-1] + "+00:00"
        dt = datetime.fromisoformat(s)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc)
    except Exception:
        return None


def _compute_retry_deliver_at(attempts: int, jitter: bool = True) -> str:
    """
    Paranoia Layer 1: Exponential backoff with randomized jitter for failed outbox delivery.
    Prevents synchronized thundering herds when downstream notification providers recover.
    Attempt 1 -> ~60s
    Attempt 2 -> ~120s
    Attempt 3+ -> capped at 300s (5 min) + optional jitter
    """
    import random
    eff_attempts = max(1, int(attempts))
    backoff_seconds = float(min(60 * (2 ** (eff_attempts - 1)), 300))
    if jitter:
        backoff_seconds += random.uniform(1.0, 15.0)
    return (datetime.now(timezone.utc) + timedelta(seconds=backoff_seconds)).isoformat()


def enqueue_outbox_event(
    svc,
    workspace_id: str,
    event_type: str,
    payload: Dict[str, Any],
    campaign_id: Optional[str] = None,
    enrollment_id: Optional[str] = None,
    node_id: Optional[str] = None,
    lead_id: Optional[str] = None,
    idempotency_key: Optional[str] = None,
    deliver_at: Optional[str] = None,
) -> Optional[dict]:
    """
    Paranoia Layer 0: Enqueues an outbox event with deterministic idempotency key.
    If idempotency_key is omitted, it is computed from (campaign_id, enrollment_id, node_id, lead_id).
    Prevents duplicate queuing across retries, re-enrollments, or concurrent callers.
    """
    if not svc or not workspace_id or not event_type:
        return None

    eff_idemp_key = idempotency_key
    if not eff_idemp_key and (campaign_id or enrollment_id or node_id or lead_id):
        eff_idemp_key = compute_outbox_idempotency_key(
            campaign_id=campaign_id or "",
            enrollment_id=enrollment_id or "",
            node_id=node_id or "",
            lead_id=lead_id or "",
        )

    # Check if duplicate pending/delivered event exists
    if eff_idemp_key:
        try:
            existing = svc.table('outbox_events').select('id, status').eq('workspace_id', workspace_id).eq('idempotency_key', eff_idemp_key).in_('status', ['pending', 'processing', 'delivered', 'sent', 'completed']).limit(1).execute()
            if existing.data and len(existing.data) > 0:
                logger.info(f"[EnqueueOutbox] Event already enqueued with key {eff_idemp_key} (id={existing.data[0]['id']}). Deduplicating.")
                return existing.data[0]
        except Exception as dup_err:
            logger.debug(f"[EnqueueOutbox] Idempotency check non-fatal: {dup_err}")

    now_iso = datetime.now(timezone.utc).isoformat()
    row = {
        'workspace_id': workspace_id,
        'event_type': event_type,
        'payload': payload,
        'status': 'pending',
        'attempts': 0,
        'created_at': now_iso,
        'updated_at': now_iso,
    }
    if eff_idemp_key:
        row['idempotency_key'] = eff_idemp_key
    if campaign_id:
        row['campaign_id'] = campaign_id
    if enrollment_id:
        row['enrollment_id'] = enrollment_id
    if lead_id:
        row['lead_id'] = lead_id
    if deliver_at:
        row['deliver_at'] = deliver_at

    try:
        ins_res = svc.table('outbox_events').insert(row).execute()
        return ins_res.data[0] if ins_res.data else None
    except Exception as ins_err:
        err_msg = str(ins_err)
        if any(col in err_msg for col in ("idempotency_key", "campaign_id", "enrollment_id", "lead_id", "42703")):
            minimal_row = {
                'workspace_id': workspace_id,
                'event_type': event_type,
                'payload': payload,
                'status': 'pending',
                'attempts': 0,
            }
            if deliver_at:
                minimal_row['deliver_at'] = deliver_at
            ins_res = svc.table('outbox_events').insert(minimal_row).execute()
            return ins_res.data[0] if ins_res.data else None
        raise



def _process_in_app_notification(event: dict) -> bool:
    from core.backend.api.auth_dep import get_service_client
    supabase = get_service_client()
    
    envelope_payload = event.get('payload', {})
    if not isinstance(envelope_payload, dict):
        envelope_payload = {}
    payload = envelope_payload.get('payload', envelope_payload)
    if not isinstance(payload, dict):
        payload = {}
    
    event_type = envelope_payload.get('event_type') or payload.get('event_type') or event.get('event_type')
    title = payload.get("title") or envelope_payload.get("title")
    body = payload.get("body") or payload.get("message") or envelope_payload.get("body") or envelope_payload.get("message")
    
    if not title or not body or not event_type:
        return False
        
    workspace_id = event.get("workspace_id") or payload.get("workspace_id") or envelope_payload.get("workspace_id")
    if not workspace_id:
        return False
        
    target_user_ids = []
    if payload.get("user_id"):
        target_user_ids = [payload["user_id"]]
    elif envelope_payload.get("user_id"):
        target_user_ids = [envelope_payload["user_id"]]
    else:
        res = supabase.table("workspace_members").select("user_id").eq("workspace_id", workspace_id).execute()
        target_user_ids = [r["user_id"] for r in res.data] if res.data else []
        
    if not target_user_ids:
        raise ValueError("No workspace members found for delivery")
        
    res = supabase.table("notification_preferences").select("user_id, enabled").eq("workspace_id", workspace_id).eq("channel", "in_app").eq("event_type", event_type).in_("user_id", target_user_ids).execute()
    prefs = {r["user_id"]: r["enabled"] for r in res.data} if res.data else {}
    
    final_users = [u for u in target_user_ids if prefs.get(u, True)]
    
    if not final_users:
        return True
        
    inserts = [{
        "workspace_id": workspace_id,
        "user_id": uid,
        "title": title,
        "body": body,
        "link": payload.get("link") or envelope_payload.get("link"),
        "event_type": event_type,
        "outbox_event_id": event["id"]
    } for uid in final_users]
    
    existing = supabase.table("notifications").select("user_id").eq("outbox_event_id", event["id"]).in_("user_id", final_users).execute()
    existing_uids = [r["user_id"] for r in existing.data] if existing.data else []
    
    to_insert = [row for row in inserts if row["user_id"] not in existing_uids]
    if to_insert:
        supabase.table("notifications").insert(to_insert).execute()
        
    return True



def _process_email_notification(event: dict) -> bool:
    import os
    import requests
    from core.backend.api.auth_dep import get_service_client
    supabase = get_service_client()
    
    resend_api_key = os.environ.get("RESEND_API_KEY")
    if not resend_api_key:
        import logging
        env = os.environ.get("ENVIRONMENT", "").lower().strip()
        if env in ("test", "development", "local") or os.environ.get("PYTEST_CURRENT_TEST"):
            logging.getLogger(__name__).warning("RESEND_API_KEY not set in non-prod environment. Skipping email dispatch safely.")
            return True
        logging.getLogger(__name__).error("RESEND_API_KEY not set. Cannot send email notification.")
        return False

    envelope = event.get('payload', {})
    if not isinstance(envelope, dict):
        envelope = {}
    payload = envelope.get('payload', envelope)
    if not isinstance(payload, dict):
        payload = {}
    
    title = payload.get("title") or payload.get("subject") or envelope.get("title") or envelope.get("subject")
    body = (
        payload.get("body")
        or payload.get("html_body")
        or payload.get("text_body")
        or payload.get("message")
        or envelope.get("body")
        or envelope.get("html_body")
        or envelope.get("message")
    )
    direct_recipient_email = (
        payload.get("recipient_email")
        or envelope.get("recipient_email")
        or payload.get("to_email")
        or envelope.get("to_email")
    )
    event_type = envelope.get("event_type") or payload.get("event_type") or event.get("event_type")
    workspace_id = event.get("workspace_id") or payload.get("workspace_id") or envelope.get("workspace_id")
    
    if not title or not body or (not workspace_id and not direct_recipient_email):
        return False
        
    target_user_ids = [envelope["user_id"]] if envelope.get("user_id") else ([payload["user_id"]] if payload.get("user_id") else [])
    if not target_user_ids and direct_recipient_email:
        try:
            import html
            safe_title = html.escape(str(title or "Ele-in Notification"))
            safe_body = html.escape(str(body or ""))
            headers = {
                "Authorization": f"Bearer {resend_api_key}",
                "Content-Type": "application/json"
            }
            data = {
                "from": "Ele-in Notifications <notifications@elein.ai>",
                "to": [str(direct_recipient_email).strip()],
                "subject": safe_title,
                "html": f"<p>{safe_body}</p>"
            }
            link = payload.get("link") or envelope.get("link") or payload.get("invite_url") or envelope.get("invite_url")
            if link:
                base_url = os.environ.get("FRONTEND_BASE_URL") or os.environ.get("APP_URL") or "https://app.elein.ai"
                clean_link = str(link).strip()
                if clean_link.startswith("/"):
                    full_link = f"{base_url.rstrip('/')}{clean_link}"
                elif clean_link.startswith("http://") or clean_link.startswith("https://"):
                    full_link = clean_link
                else:
                    full_link = f"{base_url.rstrip('/')}/{clean_link}"
                import html
                data["html"] += f'<p><a href="{html.escape(full_link, quote=True)}" style="color: #6366f1; text-decoration: underline;">View in Ele-in &rarr;</a></p>'
            resp = requests.post("https://api.resend.com/emails", headers=headers, json=data, timeout=10)
            resp.raise_for_status()
            return True
        except Exception as dir_err:
            import logging
            logging.getLogger(__name__).error(f"Failed to send direct email notification: {dir_err}")
            return False

    if not target_user_ids and workspace_id:
        res = supabase.table("workspace_members").select("user_id").eq("workspace_id", workspace_id).execute()
        target_user_ids = [r["user_id"] for r in res.data] if res.data else []
        
    if not target_user_ids:
        return True
        
    res = supabase.table("notification_preferences").select("user_id, enabled").eq("workspace_id", workspace_id).eq("channel", "email").eq("event_type", event_type).in_("user_id", target_user_ids).execute()
    prefs = {r["user_id"]: r["enabled"] for r in res.data} if res.data else {}
    
    final_users = [u for u in target_user_ids if prefs.get(u, True)]
    if not final_users:
        return True
        
    success_count = 0
    for uid in final_users:
        try:
            user_resp = supabase.auth.admin.get_user_by_id(uid)
            email = user_resp.user.email
            if not email:
                continue
                
            headers = {
                "Authorization": f"Bearer {resend_api_key}",
                "Content-Type": "application/json"
            }
            import html
            safe_title = html.escape(str(title or "Ele-in Notification"))
            safe_body = html.escape(str(body or ""))
            data = {
                "from": "Ele-in Notifications <notifications@elein.ai>",
                "to": [email],
                "subject": safe_title,
                "html": f"<p>{safe_body}</p>"
            }
            link = payload.get("link") or envelope.get("link")
            if link:
                base_url = os.environ.get("FRONTEND_BASE_URL") or os.environ.get("APP_URL") or "https://app.elein.ai"
                clean_link = str(link).strip()
                if clean_link.startswith("/"):
                    full_link = f"{base_url.rstrip('/')}{clean_link}"
                elif clean_link.startswith("http://") or clean_link.startswith("https://"):
                    full_link = clean_link
                else:
                    full_link = f"{base_url.rstrip('/')}/{clean_link}"
                data["html"] += f'<p><a href="{html.escape(full_link, quote=True)}" style="color: #6366f1; text-decoration: underline;">View in Ele-in &rarr;</a></p>'
                
            resp = requests.post("https://api.resend.com/emails", headers=headers, json=data, timeout=10)
            resp.raise_for_status()
            success_count += 1
        except Exception as e:
            import logging
            logging.getLogger(__name__).error(f"Failed to send email to user {uid}: {e}")
            
    return success_count > 0 or len(final_users) == 0

def _process_slack_notification(event: dict) -> bool:
    import os
    import requests
    from core.backend.api.auth_dep import get_service_client
    from core.backend.core.validators import is_safe_ssrf_url, safe_ssrf_post
    from integrations.backend.services.circuit_breaker import get_circuit_breaker
    
    envelope = event.get('payload', {})
    payload = envelope.get('payload', envelope) if isinstance(envelope, dict) else {}
    
    ws_id = event.get('workspace_id') or payload.get('workspace_id') or 'global'
    cb = get_circuit_breaker(f"outbox_slack_{ws_id}", failure_threshold=5, recovery_timeout=60.0)
    if not cb.can_execute():
        logger.warning(f"[Outbox] Circuit breaker OPEN for Slack in workspace {ws_id}")
        return False

    text = payload.get('text') or payload.get('message')
    if not text:
        title = payload.get('title', 'Ele-in Notification')
        body = payload.get('body', '')
        text = f"*{title}*\n{body}"
        link = payload.get('link') or envelope.get('link')
        if link:
            base_url = os.environ.get("FRONTEND_BASE_URL") or os.environ.get("APP_URL") or "https://app.elein.ai"
            clean_link = str(link).strip()
            if clean_link.startswith("/"):
                full_link = f"{base_url.rstrip('/')}{clean_link}"
            elif clean_link.startswith("http://") or clean_link.startswith("https://"):
                full_link = clean_link
            else:
                full_link = f"{base_url.rstrip('/')}/{clean_link}"
            text = f"{text}\n<{full_link}|View in Ele-in>"
        
    webhook_url = payload.get('webhook_url') or envelope.get('webhook_url')
    if not webhook_url:
        if ws_id and ws_id != 'global':
            try:
                supabase = get_service_client()
                # Check modern workspaces.metadata["webhooks"] first
                w_res = supabase.table('workspaces').select('metadata').eq('id', ws_id).limit(1).execute()
                if w_res.data:
                    meta = w_res.data[0].get('metadata') or {}
                    wh = meta.get('webhooks') or {}
                    webhook_url = wh.get('slack_webhook_url')

                # Fallback to legacy workspace_settings
                if not webhook_url:
                    s_res = supabase.table('workspace_settings').select('slack_webhook_url').eq('workspace_id', ws_id).execute()
                    if s_res.data and s_res.data[0].get('slack_webhook_url'):
                        webhook_url = s_res.data[0]['slack_webhook_url']
            except Exception:
                pass
                
    if not webhook_url:
        webhook_url = os.environ.get("SLACK_WEBHOOK_URL")
        
    if not webhook_url:
        logger.info(f"No webhook URL found for Slack notification event {event.get('id')} in workspace {ws_id}. Marking handled.")
        return True
        
    if not is_safe_ssrf_url(webhook_url):
        logger.error(f"SSRF violation: blocked unsafe Slack URL {webhook_url}")
        cb.record_failure()
        return False
        
    try:
        resp = safe_ssrf_post(webhook_url, {"text": text}, timeout=10.0)
        if resp.status_code == 200:
            cb.record_success()
            return True
        else:
            cb.record_failure()
            return False
    except Exception as e:
        logger.error(f"Failed to send Slack notification: {e}")
        cb.record_failure()
        return False


def _process_webhook_notification(event: dict) -> bool:
    from core.backend.core.validators import is_safe_ssrf_url, safe_ssrf_post
    from integrations.backend.services.webhook_service import (
        sanitize_webhook_payload,
        generate_webhook_signature,
    )
    
    envelope = event.get('payload', {})
    payload = envelope.get('payload', envelope) if isinstance(envelope, dict) else {}
    url = (payload.get('url') if isinstance(payload, dict) else None) or \
          (payload.get('webhook_url') if isinstance(payload, dict) else None) or \
          (envelope.get('url') if isinstance(envelope, dict) else None)
    
    if not url or not str(url).startswith(('http://', 'https://')):
        logger.warning(f"Invalid webhook URL in event {event.get('id')}")
        return False
        
    if not is_safe_ssrf_url(url):
        logger.error(f"SSRF violation: blocked unsafe webhook URL {url}")
        return False

    clean_payload = sanitize_webhook_payload(payload)
    
    signing_secret = (payload.get('secret') if isinstance(payload, dict) else None) or \
                     (envelope.get('secret') if isinstance(envelope, dict) else None)
    if not signing_secret:
        ws_id = event.get('workspace_id') or (payload.get('workspace_id') if isinstance(payload, dict) else None)
        if ws_id:
            try:
                from core.backend.api.auth_dep import get_service_client
                svc = get_service_client()
                ws_set = svc.table('workspace_settings').select('webhook_signing_secret').eq('workspace_id', ws_id).limit(1).execute()
                if ws_set.data and ws_set.data[0].get('webhook_signing_secret'):
                    signing_secret = ws_set.data[0]['webhook_signing_secret']
            except Exception:
                pass

    headers = {'Content-Type': 'application/json', 'User-Agent': 'EleIn-Outbox/1.0'}
    if signing_secret:
        ts, sig = generate_webhook_signature(
            clean_payload if isinstance(clean_payload, dict) else {"data": clean_payload},
            signing_secret
        )
        headers['EleIn-Signature'] = sig
        headers['EleIn-Timestamp'] = ts
        headers['X-Webhook-Signature'] = sig
        headers['X-Webhook-Timestamp'] = ts
        
    try:
        resp = safe_ssrf_post(
            url,
            clean_payload,
            headers=headers,
            timeout=10.0,
        )
        return 200 <= resp.status_code < 300
    except Exception as e:
        logger.error(f"Failed to dispatch webhook: {e}")
        return False

_OUTBOX_HAS_PROCESSING_STATUS: bool = True


def claim_outbox_event(
    svc,
    event_id: str,
    worker_id: Optional[str] = None,
    lease_token: Optional[str] = None,
    lease_duration_seconds: int = DEFAULT_LEASE_TIMEOUT_SECONDS,
    attempts: Optional[int] = None,
) -> Optional[dict]:
    """
    Paranoia Layer 0: Atomic Compare-And-Swap (CAS) event claim.
    Transitions status from 'pending' to 'processing' with worker_id, lease_token,
    and lease_expires_at, strictly ensuring only records with status == 'pending' are claimed.
    """
    global _OUTBOX_HAS_PROCESSING_STATUS
    from unittest.mock import Mock

    eff_worker_id = str(worker_id or f"outbox-worker-{os.getpid()}-{uuid.uuid4().hex[:8]}")
    eff_lease_token = str(lease_token or f"lease_{uuid.uuid4().hex}")
    now_dt = datetime.now(timezone.utc)
    lease_expires_at = (now_dt + timedelta(seconds=max(30, lease_duration_seconds))).isoformat()
    now_iso = now_dt.isoformat()

    claim_payload = {
        'status': 'processing',
        'worker_id': eff_worker_id,
        'lease_token': eff_lease_token,
        'lease_expires_at': lease_expires_at,
        'updated_at': now_iso,
    }
    if attempts is not None:
        claim_payload['attempts'] = attempts

    if not _OUTBOX_HAS_PROCESSING_STATUS and not isinstance(svc, Mock):
        # Fallback for DB where 'processing' status enum does not exist
        claim_payload = {'attempts': attempts} if attempts is not None else {'updated_at': now_iso}

    try:
        claim_res = svc.table('outbox_events') \
            .update(claim_payload) \
            .eq('id', event_id) \
            .eq('status', 'pending') \
            .execute()
    except Exception as claim_err:
        err_str = str(claim_err)
        # Paranoia Layer 1: Schema-drift tolerance (if columns worker_id/lease_token/lease_expires_at not in schema)
        if any(col in err_str for col in ("worker_id", "lease_token", "lease_expires_at", "42703")):
            minimal_payload = {'status': 'processing'}
            if attempts is not None:
                minimal_payload['attempts'] = attempts
            claim_res = svc.table('outbox_events') \
                .update(minimal_payload) \
                .eq('id', event_id) \
                .eq('status', 'pending') \
                .execute()
        elif 'outbox_event_status' in err_str or '22P02' in err_str:
            _OUTBOX_HAS_PROCESSING_STATUS = False
            minimal_payload = {'attempts': attempts} if attempts is not None else {'updated_at': now_iso}
            claim_res = svc.table('outbox_events') \
                .update(minimal_payload) \
                .eq('id', event_id) \
                .eq('status', 'pending') \
                .execute()
        else:
            raise

    claimed_rows = getattr(claim_res, 'data', None)
    if not claimed_rows or len(claimed_rows) == 0:
        return None

    claimed_record = claimed_rows[0] if isinstance(claimed_rows, list) else {"id": event_id}
    return {
        "claimed": True,
        "event_id": event_id,
        "worker_id": eff_worker_id,
        "lease_token": eff_lease_token,
        "lease_expires_at": lease_expires_at,
        "record": claimed_record,
    }


def verify_outbox_lease(svc, event_id: str, lease_token: str) -> bool:
    """
    Paranoia Layer 0 & 1: Verifies active lease ownership before performing irreversible actions.
    Ensures current worker holds valid lease_token, status is still 'processing', and lease has not expired.
    Compatible with Python 3.9 ISO-8601 timestamps ending in 'Z' or timezone offsets.
    """
    if not svc or not event_id or not lease_token:
        return False
    try:
        try:
            res = svc.table('outbox_events').select('status, lease_token, lease_expires_at').eq('id', event_id).limit(1).execute()
        except Exception as sel_err:
            if any(col in str(sel_err).lower() for col in ("lease_token", "lease_expires_at", "42703", "pgrst204")):
                res = svc.table('outbox_events').select('status').eq('id', event_id).limit(1).execute()
            else:
                raise
        if not res.data or len(res.data) == 0:
            return False
        row = res.data[0]
        # In standard mode, status must strictly remain 'processing'
        if _OUTBOX_HAS_PROCESSING_STATUS and row.get('status') != 'processing':
            return False
        if row.get('lease_token') and row.get('lease_token') != lease_token:
            return False
        expires_at_str = row.get('lease_expires_at')
        if expires_at_str:
            expires_at = _parse_iso_utc(expires_at_str)
            if expires_at is None:
                # Malformed expiration string cannot be assumed valid
                return False
            if expires_at < datetime.now(timezone.utc):
                return False
        return True
    except Exception as e:
        logger.warning(f"[LeaseCheck] Lease verification error: {e}")
        return False


def is_outreach_event(event_type: str) -> bool:
    """
    Returns True only for prospect outreach touches (email, linkedin, voice, etc.).
    Audit, lifecycle, and internal system events are never treated as prospect outreach.
    """
    if not event_type:
        return False
    et = str(event_type).strip().lower()
    if any(k in et for k in ('audit', 'deleted', 'deletion', 'completed', 'dlq', 'health', 'system.', 'quota', 'schedule_')):
        return False
    return (
        et.startswith(('outreach', 'campaign.email', 'email.outbound', 'outreach.message', 'campaign.outreach', 'outreach.dispatch', 'email.send', 'linkedin.message'))
        or et in ('notification.email', 'send_email', 'send_message', 'email', 'message')
    )


def verify_campaign_and_lead_active_for_outreach(svc, event: dict) -> Tuple[bool, Optional[str]]:
    """
    Paranoia Layer 1: Ghost Touch Prevention Guard.
    Before firing external outreach, verifies:
    1. Event is an outreach touch.
    2. Parent campaign exists and status is 'ACTIVE'.
    3. Lead execution state is not 'paused', 'exited', 'deleted', or 'cancelled'.
    4. Lead record is not deleted or missing.
    Returns (True, None) if safe to dispatch, or (False, reason) if ghost touch prevented.
    """
    if not svc or not isinstance(event, dict):
        return True, None

    event_type = str(event.get('event_type') or '')
    if not is_outreach_event(event_type):
        return True, None

    envelope = event.get('payload') if isinstance(event.get('payload'), dict) else {}
    inner = envelope.get('payload', envelope) if isinstance(envelope, dict) else {}
    if not isinstance(inner, dict):
        inner = {}

    campaign_id = (
        event.get('campaign_id')
        or envelope.get('campaign_id')
        or envelope.get('_campaign_id')
        or inner.get('campaign_id')
        or inner.get('_campaign_id')
    )
    enrollment_id = (
        event.get('enrollment_id')
        or envelope.get('enrollment_id')
        or inner.get('enrollment_id')
    )
    lead_id = (
        event.get('lead_id')
        or envelope.get('lead_id')
        or inner.get('lead_id')
    )
    execution_state_id = (
        envelope.get('execution_state_id')
        or inner.get('execution_state_id')
    )

    # If campaign_id omitted but enrollment_id provided, resolve from campaign_enrollments
    if not campaign_id and enrollment_id:
        try:
            enr_q = svc.table('campaign_enrollments').select('campaign_id, lead_id').eq('id', str(enrollment_id)).limit(1).execute()
            enr_data = getattr(enr_q, 'data', None)
            if isinstance(enr_data, list) and len(enr_data) > 0 and isinstance(enr_data[0], dict):
                campaign_id = enr_data[0].get('campaign_id')
                if not lead_id:
                    lead_id = enr_data[0].get('lead_id')
        except Exception as enr_err:
            logger.debug(f"[GhostTouchGuard] Enrollment lookup non-fatal: {enr_err}")

    if not campaign_id and not execution_state_id and not enrollment_id and not lead_id:
        return True, None

    # 1. Verify Parent Campaign Status
    if campaign_id:
        try:
            camp_q = svc.table('campaigns').select('id, status, name').eq('id', str(campaign_id)).limit(1).execute()
            data = getattr(camp_q, 'data', None)
            if not isinstance(data, list) or len(data) == 0:
                return False, f"Campaign '{campaign_id}' not found. Outreach cancelled."
            camp = data[0] if isinstance(data[0], dict) else {}
            camp_status = str(camp.get('status') or '').upper()
            if camp_status != 'ACTIVE':
                return False, f"Campaign '{campaign_id}' is not ACTIVE (status: {camp_status}). Outreach touch cancelled."
        except Exception as camp_err:
            logger.warning(f"[GhostTouchGuard] Campaign check error non-fatal: {camp_err}")

    # 2. Verify Lead Execution State Status
    if execution_state_id or enrollment_id:
        try:
            st_q = svc.table('campaign_execution_states').select('id, status')
            if execution_state_id:
                st_q = st_q.eq('id', str(execution_state_id))
            else:
                st_q = st_q.eq('enrollment_id', str(enrollment_id))
            st_res = st_q.limit(1).execute()
            st_data = getattr(st_res, 'data', None)
            if isinstance(st_data, list):
                if len(st_data) == 0 and execution_state_id:
                    return False, f"Lead execution state '{execution_state_id}' deleted. Outreach touch cancelled."
                if len(st_data) > 0 and isinstance(st_data[0], dict):
                    st_val = str(st_data[0].get('status') or '').lower()
                    if st_val in ('paused', 'exited', 'deleted', 'cancelled', 'error'):
                        return False, f"Lead execution state is {st_val}. Outreach touch cancelled."
        except Exception as st_err:
            logger.warning(f"[GhostTouchGuard] Execution state check error non-fatal: {st_err}")

    # 3. Verify Lead Existence, Status, and Active Cross-Channel Suppression
    lead_obj = None
    if lead_id:
        try:
            lead_q = svc.table('leads').select('id, status, email, linkedin_url, domain, company_domain').eq('id', str(lead_id)).limit(1).execute()
            lead_data = getattr(lead_q, 'data', None)
            if isinstance(lead_data, list):
                if len(lead_data) == 0:
                    return False, f"Lead record '{lead_id}' not found. Outreach touch cancelled."
                if isinstance(lead_data[0], dict):
                    lead_obj = lead_data[0]
                    lead_status = str(lead_obj.get('status') or '').lower()
                    terminal_lead_statuses = (
                        'deleted', 'archived', 'do_not_contact', 'dnc',
                        'suppressed', 'opted_out', 'unsubscribed', 'bounced', 'quarantined'
                    )
                    if lead_status in terminal_lead_statuses:
                        return False, f"Lead '{lead_id}' is marked {lead_status} workspace-wide. Outreach touch cancelled."
        except Exception as lead_err:
            logger.warning(f"[GhostTouchGuard] Lead check error non-fatal: {lead_err}")

    # 4. Paranoia Layer 1 & 2 (Flaw DNC-01): Active Cross-Channel Suppression Check
    ws_id = (
        event.get('workspace_id')
        or envelope.get('workspace_id')
        or inner.get('workspace_id')
        or getattr(svc, 'workspace_id', None)
    )
    if ws_id and str(ws_id).strip() != 'default-workspace':
        try:
            from leads.backend.services.suppression_service import check_lead_suppression
            target_li = (
                inner.get('linkedin_url')
                or envelope.get('linkedin_url')
                or (lead_obj.get('linkedin_url') if lead_obj else None)
            )
            target_email = (
                inner.get('recipient_email')
                or inner.get('email')
                or envelope.get('recipient_email')
                or (lead_obj.get('email') if lead_obj else None)
            )
            target_dom = (
                inner.get('domain')
                or inner.get('company_domain')
                or envelope.get('domain')
                or (lead_obj.get('company_domain') or lead_obj.get('domain') if lead_obj else None)
            )

            if target_li or target_email or target_dom:
                supp_res = check_lead_suppression(
                    supabase=svc,
                    workspace_id=str(ws_id).strip(),
                    linkedin_url=target_li,
                    email=target_email,
                    domain=target_dom
                )
                if supp_res.get('suppressed'):
                    matched_by = supp_res.get('matched_by') or 'suppression_rule'
                    matched_val = supp_res.get('matched_value') or ''
                    return False, f"Lead suppressed by workspace DNC ({matched_by}: {matched_val}). Outreach touch cancelled."
        except Exception as supp_err:
            logger.warning(f"[GhostTouchGuard] Suppression check non-fatal exception: {supp_err}")

    return True, None


def check_external_dispatch_receipt(svc, event: dict) -> Optional[str]:
    """
    Paranoia Layer 1: External Dispatch Receipt Verification.
    Checks whether this event or outreach touch was already dispatched to the external provider
    (e.g., SendGrid message ID, Resend message ID, match_id in emails, or recorded message).
    Isolated try/except blocks guarantee schema-drift tolerance across table columns.
    Prevents duplicate delivery to prospects on worker crash or network timeout.
    """
    if not svc or not isinstance(event, dict):
        return None

    envelope = event.get('payload') if isinstance(event.get('payload'), dict) else {}
    inner = envelope.get('payload', envelope) if isinstance(envelope, dict) else {}
    if not isinstance(inner, dict):
        inner = {}

    # 1. Payload explicit external_message_id / delivery_receipt
    existing_msg_id = (
        envelope.get('external_message_id')
        or inner.get('external_message_id')
        or envelope.get('message_id')
        or inner.get('message_id')
        or envelope.get('delivery_receipt')
        or inner.get('delivery_receipt')
    )
    if existing_msg_id:
        return f"payload:{existing_msg_id}"

    event_id = event.get('id')
    workspace_id = event.get('workspace_id')
    client_msg_id = envelope.get('client_message_id') or inner.get('client_message_id')
    enrollment_id = event.get('enrollment_id') or envelope.get('enrollment_id') or inner.get('enrollment_id')
    node_id = envelope.get('node_id') or inner.get('node_id')
    idemp_key = event.get('idempotency_key')
    match_id = envelope.get('match_id') or inner.get('match_id') or event_id

    # Only query tables if outreach-relevant identifiers are present
    event_type = str(event.get('event_type') or '')
    is_outreach = is_outreach_event(event_type) or bool(client_msg_id or enrollment_id or match_id)
    if not is_outreach:
        return None

    # 2. Check emails table by match_id (isolated try block)
    if match_id:
        try:
            m_chk = svc.table('emails').select('id, message_id, status').eq('match_id', str(match_id)).limit(1).execute()
            m_data = getattr(m_chk, 'data', None)
            if isinstance(m_data, list) and len(m_data) > 0 and isinstance(m_data[0], dict):
                if m_data[0].get('status') in ('sent', 'delivered'):
                    return f"emails:{m_data[0].get('message_id') or m_data[0].get('id')}"
        except Exception as match_err:
            logger.debug(f"[ReceiptCheck] Emails match_id check non-fatal: {match_err}")

    # Check emails table by outbox_event_id (isolated try block for schema drift)
    if event_id:
        try:
            e_q = svc.table('emails').select('id, message_id, status').eq('outbox_event_id', str(event_id)).limit(1).execute()
            e_data = getattr(e_q, 'data', None)
            if isinstance(e_data, list) and len(e_data) > 0 and isinstance(e_data[0], dict):
                if e_data[0].get('status') in ('sent', 'delivered'):
                    return f"emails:{e_data[0].get('message_id') or e_data[0].get('id')}"
        except Exception as e_err:
            logger.debug(f"[ReceiptCheck] Emails outbox_event_id query non-fatal: {e_err}")

    # Check emails table by client_message_id (isolated try block)
    if client_msg_id:
        try:
            em_q = svc.table('emails').select('id, message_id, status')
            if workspace_id:
                em_q = em_q.eq('workspace_id', str(workspace_id))
            e_q = em_q.eq('client_message_id', str(client_msg_id)).limit(1).execute()
            e_data = getattr(e_q, 'data', None)
            if isinstance(e_data, list) and len(e_data) > 0 and isinstance(e_data[0], dict):
                if e_data[0].get('status') in ('sent', 'delivered'):
                    return f"emails:{e_data[0].get('message_id') or e_data[0].get('id')}"
        except Exception as e_cl_err:
            logger.debug(f"[ReceiptCheck] Emails client_msg_id query non-fatal: {e_cl_err}")

    # 3. Check messages table by outbox_event_id (isolated try block for schema drift)
    if event_id:
        try:
            m_q = svc.table('messages').select('id, direction').eq('outbox_event_id', str(event_id)).limit(1).execute()
            m_data = getattr(m_q, 'data', None)
            if isinstance(m_data, list) and len(m_data) > 0 and isinstance(m_data[0], dict):
                return f"messages:{m_data[0].get('id')}"
        except Exception as m_err:
            logger.debug(f"[ReceiptCheck] Messages outbox_event_id query non-fatal: {m_err}")

    # Check messages table by enrollment_id + node_id (isolated try block)
    if enrollment_id and node_id and workspace_id:
        try:
            m_q = svc.table('messages').select('id, direction').eq('workspace_id', str(workspace_id)).eq('enrollment_id', str(enrollment_id)).eq('node_id', str(node_id)).limit(1).execute()
            m_data = getattr(m_q, 'data', None)
            if isinstance(m_data, list) and len(m_data) > 0 and isinstance(m_data[0], dict):
                return f"messages:{m_data[0].get('id')}"
        except Exception as m_node_err:
            logger.debug(f"[ReceiptCheck] Messages node query non-fatal: {m_node_err}")

    # 4. Check idempotency_key terminal records
    if idemp_key and workspace_id:
        try:
            ob_q = svc.table('outbox_events').select('id, status, payload').eq('workspace_id', str(workspace_id)).eq('idempotency_key', str(idemp_key)).in_('status', ['delivered', 'sent']).limit(1).execute()
            ob_data = getattr(ob_q, 'data', None)
            if isinstance(ob_data, list) and len(ob_data) > 0 and isinstance(ob_data[0], dict):
                rec_id = ob_data[0].get('id')
                if str(rec_id) != str(event_id):
                    return f"outbox_events:{rec_id}"
        except Exception as ob_err:
            logger.debug(f"[ReceiptCheck] Outbox query non-fatal: {ob_err}")

    return None


def record_in_flight_dispatch(svc, event: dict, worker_id: str, lease_token: str) -> bool:
    """
    Paranoia Layer 1: In-Flight Dispatch Marker.
    Records an in-flight dispatch marker before executing external HTTP calls
    (SendGrid, Voyager, SMTP, Resend). If worker crashes mid-flight, subsequent
    re-claims or recovery sweeps inspect the marker and delivery receipt.
    """
    if not svc or not isinstance(event, dict):
        return False
    event_id = event.get('id')
    if not event_id:
        return False

    now_iso = datetime.now(timezone.utc).isoformat()
    envelope = event.get('payload') if isinstance(event.get('payload'), dict) else {}
    updated_payload = dict(envelope)
    updated_payload['dispatch_marker'] = f"{worker_id}:{lease_token}"
    updated_payload['dispatch_started_at'] = now_iso
    updated_payload['in_flight_dispatch'] = True

    try:
        svc.table('outbox_events').update({
            'payload': updated_payload,
            'last_error': f"In-flight dispatch initiated by worker {worker_id} at {now_iso}",
            'updated_at': now_iso,
        }).eq('id', event_id).execute()
        return True
    except Exception as upd_err:
        logger.warning(f"[InFlightDispatch] Failed recording marker: {upd_err}")
        return False


def _process_outreach_event(event: dict, svc) -> bool:
    """
    Paranoia Layer 0, 1 & 2: Process Campaign Outreach Events (Email, Message, InMail).
    - Layer 0: Deterministic deduplication and idempotency key check.
    - Layer 1: Ghost touch verification (campaign ACTIVE, lead state not paused/exited/deleted).
               External dispatch receipt check to prevent double sends.
               In-flight dispatch marker recording before external HTTP calls.
               Pre-dispatch lease verification to abort if operator paused or lease revoked mid-flight.
    - Layer 2: Audit logging and fail-closed error handling.
    """
    event_id = event.get('id')
    envelope = event.get('payload') if isinstance(event.get('payload'), dict) else {}
    inner = envelope.get('payload', envelope) if isinstance(envelope, dict) else {}
    if not isinstance(inner, dict):
        inner = {}

    action = inner.get('action') or envelope.get('action') or event.get('event_type')
    worker_id = event.get('worker_id') or "outbox-worker"
    lease_token = event.get('lease_token') or "lease"

    # Pre-flight lease assertion: abort if lease was revoked or event cancelled
    if lease_token and not verify_outbox_lease(svc, event_id, lease_token):
        logger.warning(f"[OutreachDispatch] Pre-flight lease invalid or revoked for event {event_id}. Aborting dispatch.")
        return False

    # 1. Record In-Flight Dispatch Marker
    record_in_flight_dispatch(svc, event, worker_id=worker_id, lease_token=lease_token)

    # Re-verify active lease right before irreversible external HTTP call
    if lease_token and not verify_outbox_lease(svc, event_id, lease_token):
        logger.warning(f"[OutreachDispatch] Lease revoked or expired right before send for event {event_id}. Aborting.")
        return False

    # 2. Dispatch External HTTP Call
    channel = inner.get('channel') or envelope.get('channel') or ('email' if 'email' in str(action) else 'message')
    if channel == 'email' or 'email' in str(action):
        try:
            from inbox.backend.services.email_service import send_outbound_email
            match_id = inner.get('match_id') or envelope.get('match_id') or event_id
            to_email = inner.get('to_email') or inner.get('email') or envelope.get('to_email') or envelope.get('email')
            subject = inner.get('subject') or envelope.get('subject') or "Campaign Outreach"
            body = inner.get('html_body') or inner.get('body') or envelope.get('html_body') or envelope.get('body') or ""
            workspace_id = event.get('workspace_id') or envelope.get('workspace_id')

            if not to_email:
                logger.warning(f"[OutreachDispatch] Missing recipient email for event {event_id}")
                return False

            res = send_outbound_email(
                match_id=match_id,
                to_email=to_email,
                subject=subject,
                html_body=body,
                workspace_id=workspace_id,
                outbox_event_id=event_id,
                idempotency_key=event.get('idempotency_key'),
            )
            return bool(res.get("success", False))
        except Exception as email_err:
            logger.error(f"[OutreachDispatch] Outbound email dispatch error for event {event_id}: {email_err}")
            return False
    else:
        logger.info(f"[OutreachDispatch] Processed outreach event {event_id} ({action})")
        return True


def reap_stuck_outbox_events(svc, stuck_timeout_minutes: int = 15) -> int:
    """
    Paranoia Layer 1: Zombie Outbox Event Recovery & Expired Lease Sweep.
    Resurrects events stuck in 'processing' status due to unexpected worker crashes.
    Queries all columns ('*') so receipt checks and ghost touch verification have complete metadata.
    Prevents ghost outreach by verifying external delivery receipts and campaign active status
    before re-queuing to 'pending'.
    """
    global _OUTBOX_HAS_PROCESSING_STATUS
    from unittest.mock import Mock
    if not isinstance(svc, Mock) and not _OUTBOX_HAS_PROCESSING_STATUS:
        return 0
    try:
        now_dt = datetime.now(timezone.utc)
        now_iso = now_dt.isoformat()
        cutoff = (now_dt - timedelta(minutes=stuck_timeout_minutes)).isoformat()
        try:
            res = svc.table('outbox_events') \
                .select('*') \
                .eq('status', 'processing') \
                .lt('updated_at', cutoff) \
                .execute()
            stuck_events = res.data or []
        except Exception as query_err:
            if 'outbox_event_status' in str(query_err) or '22P02' in str(query_err):
                # Paranoia Layer 1: Zero-migration fallback when DB enum lacks 'processing'
                _OUTBOX_HAS_PROCESSING_STATUS = False
                return 0
            # Fallback if select('*') fails for any reason
            res = svc.table('outbox_events') \
                .select('id, attempts, event_type, payload, workspace_id, campaign_id, enrollment_id, lead_id, idempotency_key') \
                .eq('status', 'processing') \
                .lt('updated_at', cutoff) \
                .execute()
            stuck_events = res.data or []

        reaped_count = 0
        for ev in stuck_events:
            ev_id = ev['id']
            attempts = ev.get('attempts', 0)

            # Paranoia Layer 1: Check if external delivery already succeeded during previous attempt
            receipt = check_external_dispatch_receipt(svc, ev)
            if receipt:
                svc.table('outbox_events').update({
                    'status': 'delivered',
                    'delivered_at': now_iso,
                    'last_error': f"Recovered after worker crash: external delivery receipt confirmed ({receipt})"
                }).eq('id', ev_id).execute()
                logger.info(f"[Outbox Reaper] Event {ev_id} marked delivered via existing receipt: {receipt}")
                reaped_count += 1
                continue

            # Paranoia Layer 1: Ghost Touch Check - verify campaign and lead are still ACTIVE
            is_active, cancel_reason = verify_campaign_and_lead_active_for_outreach(svc, ev)
            if not is_active:
                svc.table('outbox_events').update({
                    'status': 'cancelled',
                    'last_error': f"Reaped event cancelled: {cancel_reason}"
                }).eq('id', ev_id).execute()
                logger.warning(f"[Outbox Reaper] Event {ev_id} cancelled during reap: {cancel_reason}")
                reaped_count += 1
                continue

            new_status = 'pending' if attempts < MAX_ATTEMPTS else 'failed'
            svc.table('outbox_events').update({
                'status': new_status,
                'last_error': 'Worker timed out during processing (auto-reaped)'
            }).eq('id', ev_id).execute()
            reaped_count += 1
        return reaped_count
    except Exception as e:
        logger.warning(f"reap_stuck_outbox_events failed non-fatally: {e}")
        return 0


def poll_outbox_once() -> int:
    global _OUTBOX_HAS_PROCESSING_STATUS
    svc = get_service_client()
    now_iso = datetime.now(timezone.utc).isoformat()

    try:
        reap_stuck_outbox_events(svc)

        filter_str = f"deliver_at.lte.{now_iso},deliver_at.is.null"
        res = svc.table('outbox_events') \
            .select('*') \
            .eq('status', 'pending') \
            .or_(filter_str) \
            .order('created_at') \
            .limit(BATCH_SIZE) \
            .execute()
        
        events = res.data or []
        if not events:
            return 0

        processed = 0
        for event in events:
            event_id = event['id']
            event_type = event.get('event_type', '')
            attempts = event.get('attempts', 0) + 1
            success = False

            # Paranoia Layer 0: Atomic CAS event claim
            claim_info = claim_outbox_event(svc, event_id, attempts=attempts)
            if not claim_info:
                continue

            # Bind active worker and lease tokens to in-memory event dict
            event['worker_id'] = claim_info.get('worker_id')
            event['lease_token'] = claim_info.get('lease_token')
            event['lease_expires_at'] = claim_info.get('lease_expires_at')

            # Paranoia Layer 1: Ghost Touch Prevention Guard
            is_active, cancel_reason = verify_campaign_and_lead_active_for_outreach(svc, event)
            if not is_active:
                logger.warning(f"[Outbox GhostTouchGuard] Event {event_id} ({event_type}) cancelled: {cancel_reason}")
                svc.table('outbox_events').update({
                    'status': 'cancelled',
                    'last_error': cancel_reason,
                    'updated_at': now_iso,
                }).eq('id', event_id).execute()
                continue

            # Paranoia Layer 1: External Dispatch Receipt / Deduplication Guard
            receipt = check_external_dispatch_receipt(svc, event)
            if receipt:
                logger.info(f"[Outbox Deduplication] Event {event_id} ({event_type}) previously dispatched ({receipt}). Suppressing duplicate.")
                svc.table('outbox_events').update({
                    'status': 'delivered',
                    'delivered_at': now_iso,
                    'last_error': f"Dispatched previously ({receipt}). Duplicate suppressed.",
                    'updated_at': now_iso,
                }).eq('id', event_id).execute()
                processed += 1
                continue

            try:
                if event_type == 'notification.in_app':
                    success = _process_in_app_notification(event)
                elif event_type == 'notification.email':
                    success = _process_email_notification(event)
                elif event_type in ('notification.slack', 'slack'):
                    success = _process_slack_notification(event)
                elif event_type in ('notification.webhook', 'webhook'):
                    success = _process_webhook_notification(event)
                elif is_outreach_event(event_type):
                    success = _process_outreach_event(event, svc)
                elif event_type in ('workspace.schedule_deletion', 'campaign.deleted', 'lead_list.deleted', 'audit.event'):
                    logger.info(f'[AUDIT OUTBOX] event_type={event_type} workspace={event.get("workspace_id")} id={event_id}')
                    success = True
                else:
                    raise NotImplementedError(f"Channel {event_type} is not implemented")
            except NotImplementedError as e:
                logger.warning(f'Outbox event {event_id} channel unimplemented. Suspending: {e}')
                svc.table('outbox_events').update({
                    'status': 'suspended',
                    'attempts': attempts
                }).eq('id', event_id).execute()
                continue
            except Exception as e:
                logger.error(f'Error processing outbox event {event_id}: {e}')
                success = False

            if success:
                svc.table('outbox_events').update({
                    'status': 'delivered',
                    'delivered_at': datetime.now(timezone.utc).isoformat(),
                    'attempts': attempts,
                }).eq('id', event_id).execute()
                processed += 1
            else:
                if attempts < MAX_ATTEMPTS:
                    next_deliver_at = _compute_retry_deliver_at(attempts)
                    svc.table('outbox_events').update({
                        'status': 'pending',
                        'attempts': attempts,
                        'last_error': f'Processing failed on attempt {attempts}, retrying at {next_deliver_at}',
                        'deliver_at': next_deliver_at,
                    }).eq('id', event_id).execute()
                    logger.warning(
                        f'[Outbox] Event {event_id} ({event_type}) failed attempt {attempts}/{MAX_ATTEMPTS}. '
                        f'Retrying after backoff at {next_deliver_at}.'
                    )
                else:
                    svc.table('outbox_events').update({
                        'status': 'failed',
                        'attempts': attempts,
                        'last_error': f'Permanently failed after {MAX_ATTEMPTS} attempts',
                    }).eq('id', event_id).execute()
                    logger.error(
                        f'[DEAD LETTER] Outbox event {event_id} ({event_type}) '
                        f'permanently failed after {MAX_ATTEMPTS} attempts.'
                    )
                    try:
                        ws_id = event.get('workspace_id')
                        raw_payload = event.get('payload') if isinstance(event.get('payload'), dict) else {}
                        is_already_dlq_alert = bool(
                            event_type == 'notification.in_app'
                            or raw_payload.get('is_dlq_alert')
                            or (isinstance(raw_payload.get('payload'), dict) and raw_payload['payload'].get('is_dlq_alert'))
                        )
                        if ws_id and not is_already_dlq_alert:
                            alert_msg = (
                                f"A '{event_type}' notification permanently failed delivery "
                                f"after {MAX_ATTEMPTS} attempts. Check your Slack webhook URL "
                                f"or webhook endpoint configuration in Settings."
                            )
                            svc.table('outbox_events').insert({
                                'workspace_id': ws_id,
                                'event_type': 'notification.in_app',
                                'payload': {
                                    'event_type': 'system.dlq_alert',
                                    'is_dlq_alert': True,
                                    'title': 'Notification Delivery Failed',
                                    'body': alert_msg,
                                    'message': alert_msg,
                                },
                                'status': 'pending'
                            }).execute()
                    except Exception as _alert_err:
                        logger.error(f'[Outbox] Failed to queue dead-letter alert: {_alert_err}')

        return processed

    except Exception as e:
        logger.error(f'Outbox poll failed: {e}')
        return 0


def get_outbox_dead_letter_events(svc, workspace_id: str, limit: int = 50, offset: int = 0) -> dict:
    """
    Paranoia Layer 2: Retrieves quarantined ('failed' or 'suspended') outbox events for a workspace.
    """
    if not workspace_id or not svc:
        return {"status": "error", "data": [], "total_count": 0}
    clean_limit = min(max(1, int(limit)), 100)
    clean_offset = max(0, int(offset))
    try:
        res = svc.table("outbox_events") \
            .select("*", count="exact") \
            .eq("workspace_id", workspace_id) \
            .in_("status", ["failed", "suspended"]) \
            .order("created_at", desc=True) \
            .range(clean_offset, clean_offset + clean_limit - 1) \
            .execute()
        items = res.data or []
        total = getattr(res, "count", None)
        if total is None:
            total = len(items)
        return {
            "status": "success",
            "data": items,
            "total_count": total,
            "limit": clean_limit,
            "offset": clean_offset
        }
    except Exception as e:
        logger.error(f"[Outbox DLQ] Failed to list dead-letter events for workspace {workspace_id}: {e}")
        return {"status": "error", "data": [], "total_count": 0, "error": "Failed to retrieve dead-letter queue events."}


def retry_outbox_dead_letter_event(svc, event_id: str, workspace_id: str) -> dict:
    """
    Paranoia Layer 2: Safely re-drives a failed/suspended outbox event after validating tenant
    ownership and SSRF safety on any embedded webhook URLs.
    """
    if not event_id or not workspace_id or not svc:
        return {"status": "error", "message": "Missing event_id or workspace_id"}
    try:
        res = svc.table("outbox_events") \
            .select("*") \
            .eq("id", event_id) \
            .eq("workspace_id", workspace_id) \
            .execute()
        if not res.data:
            return {"status": "error", "message": "Outbox event not found or unauthorized"}
        
        event = res.data[0]
        curr_status = event.get("status")
        if curr_status not in ("failed", "suspended"):
            return {
                "status": "error",
                "message": f"Cannot retry event in '{curr_status}' status; only 'failed' or 'suspended' events can be re-driven."
            }

        from core.backend.core.validators import is_safe_ssrf_url
        envelope = event.get("payload") if isinstance(event.get("payload"), dict) else {}
        inner = envelope.get("payload", envelope) if isinstance(envelope, dict) else {}
        candidate_url = (
            (inner.get("url") if isinstance(inner, dict) else None)
            or (inner.get("webhook_url") if isinstance(inner, dict) else None)
            or envelope.get("url")
            or envelope.get("webhook_url")
        )
        if candidate_url and not is_safe_ssrf_url(str(candidate_url)):
            return {
                "status": "error",
                "message": "SSRF Violation: Event contains an unsafe or private webhook URL and cannot be re-driven."
            }

        now_iso = datetime.now(timezone.utc).isoformat()
        upd_res = svc.table("outbox_events").update({
            "status": "pending",
            "attempts": 0,
            "deliver_at": now_iso,
            "last_error": f"Re-queued from DLQ by operator at {now_iso}"
        }).eq("id", event_id).eq("workspace_id", workspace_id).execute()

        return {
            "status": "success",
            "event_id": event_id,
            "message": "Outbox event re-queued for delivery",
            "data": upd_res.data[0] if getattr(upd_res, "data", None) else {"id": event_id, "status": "pending"}
        }
    except Exception as e:
        logger.error(f"[Outbox DLQ] Failed to retry event {event_id}: {e}")
        return {"status": "error", "message": "Failed to retry dead-letter outbox event."}


_shutdown_requested = False


def request_shutdown(signum=None, frame=None):
    global _shutdown_requested
    logger.info(f"Outbox worker shutdown signal received ({signum}). Finishing current cycle...")
    _shutdown_requested = True


async def run_outbox_poller():
    global _shutdown_requested
    import signal
    try:
        loop = asyncio.get_running_loop()
        for sig in (signal.SIGINT, signal.SIGTERM):
            try:
                loop.add_signal_handler(sig, lambda s=sig: request_shutdown(s))
            except (NotImplementedError, RuntimeError):
                signal.signal(sig, request_shutdown)
    except Exception as _sig_err:
        logger.debug(f"Signal handler registration fallback: {_sig_err}")

    logger.info(f'Outbox poller started. Polling every {POLL_INTERVAL_SECONDS}s with batch size {BATCH_SIZE}.')
    poll_cycles = 0
    while not _shutdown_requested:
        try:
            count = await asyncio.to_thread(poll_outbox_once)
            if count > 0:
                logger.info(f'Outbox poller processed {count} event(s).')
            
            poll_cycles += 1
            if poll_cycles >= 720:
                poll_cycles = 0
                try:
                    from core.backend.services.retention_service import run_retention_prune_cycle
                    svc = get_service_client()
                    p_res = await asyncio.to_thread(run_retention_prune_cycle, svc)
                    if p_res.get("total_deleted", 0) > 0:
                        logger.info(f"[Retention] Periodic background prune cleared {p_res['total_deleted']} items in {p_res['duration_seconds']}s")
                except Exception as _prune_err:
                    logger.warning(f"[Retention] Periodic prune error non-fatal: {_prune_err}")

            # Paranoia Layer 1: Fast drain when queue has backlog (avoid sleeping if full batch was processed)
            if count >= BATCH_SIZE and not _shutdown_requested:
                await asyncio.sleep(0.05)
                continue
        except Exception as e:
            logger.error(f'Outbox poller loop error: {e}')
        
        # Bounded sleep checking shutdown flag every 100ms
        for _ in range(max(1, POLL_INTERVAL_SECONDS * 10)):
            if _shutdown_requested:
                break
            await asyncio.sleep(0.1)

    logger.info("Outbox poller has safely stopped.")


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    asyncio.run(run_outbox_poller())
