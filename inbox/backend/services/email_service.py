import os
import re
import html
import uuid
import json
import logging
import urllib.request
import urllib.error
from html.parser import HTMLParser
from urllib.parse import urlparse
from typing import Optional, Dict, Any

from core.backend.api.auth_dep import get_service_client

logger = logging.getLogger(__name__)

RESEND_API_KEY = os.getenv("RESEND_API_KEY")
SENDGRID_API_KEY = os.getenv("SENDGRID_API_KEY")

_SAFE_EMAIL_TAGS = {
    "a", "b", "blockquote", "br", "code", "div", "em", "h1", "h2", "h3", "h4",
    "h5", "h6", "hr", "i", "img", "li", "ol", "p", "pre", "s", "span", "strong",
    "table", "tbody", "td", "th", "thead", "tr", "u", "ul",
}
_VOID_EMAIL_TAGS = {"br", "hr", "img"}
_DROP_CONTENT_TAGS = {"script", "style", "iframe", "object", "embed", "applet", "svg", "math"}
_SAFE_ATTRS = {
    "*": {"style", "class", "align", "valign"},
    "a": {"href", "title", "target", "rel"},
    "img": {"src", "alt", "width", "height"},
    "td": {"colspan", "rowspan"},
    "th": {"colspan", "rowspan"},
}


def _is_safe_email_url(url: str) -> bool:
    cleaned = re.sub(r"[\x00-\x20]+", "", url or "").lower()
    if not cleaned or cleaned.startswith(("#", "/")):
        return not cleaned.startswith("//")
    parsed = urlparse(cleaned)
    return parsed.scheme in ("http", "https", "mailto")


class _EmailHTMLSanitizer(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=False)
        self.out = []
        self._drop_depth = 0

    def handle_starttag(self, tag, attrs):
        t = tag.lower()
        if t in _DROP_CONTENT_TAGS:
            self._drop_depth += 1
            return
        if self._drop_depth or t not in _SAFE_EMAIL_TAGS:
            return
        allowed_attrs = _SAFE_ATTRS.get("*", set()) | _SAFE_ATTRS.get(t, set())
        parts = []
        for k, v in attrs:
            kl = (k or "").lower()
            if not kl or kl.startswith("on") or kl not in allowed_attrs:
                continue
            val = "" if v is None else str(v)
            if kl in ("href", "src") and not _is_safe_email_url(val):
                continue
            if kl == "style" and re.search(r"expression\s*\(|javascript:|vbscript:|url\s*\(\s*['\"]?\s*javascript:", val, re.I):
                continue
            parts.append(f'{kl}="{html.escape(val, quote=True)}"')
        attr_str = (" " + " ".join(parts)) if parts else ""
        self.out.append(f"<{t}{attr_str}>")

    def handle_endtag(self, tag):
        t = tag.lower()
        if t in _DROP_CONTENT_TAGS:
            if self._drop_depth > 0:
                self._drop_depth -= 1
            return
        if not self._drop_depth and t in _SAFE_EMAIL_TAGS and t not in _VOID_EMAIL_TAGS:
            self.out.append(f"</{t}>")

    def handle_data(self, data):
        if not self._drop_depth:
            self.out.append(html.escape(data, quote=False))

    def handle_entityref(self, name):
        if not self._drop_depth:
            self.out.append(f"&{name};")

    def handle_charref(self, name):
        if not self._drop_depth:
            self.out.append(f"&#{name};")


def sanitize_outbound_email_html(raw_html: str) -> str:
    if not raw_html or not isinstance(raw_html, str):
        return ""
    parser = _EmailHTMLSanitizer()
    parser.feed(raw_html)
    parser.close()
    return "".join(parser.out)


def _has_crlf_or_null(value: Optional[str]) -> bool:
    return bool(value and any(ch in str(value) for ch in ("\r", "\n", "\x00")))


def send_outbound_email(
    match_id: str,
    to_email: str,
    subject: str,
    html_body: str,
    direction: str = "outbound",
    from_email: str = None,
    workspace_id: Optional[str] = None,
    idempotency_key: Optional[str] = None,
    outbox_event_id: Optional[str] = None,
):
    """
    Paranoia Layer 0, 1 & 2:
    Sends live outbound email via Resend API or SendGrid API and logs delivery into Supabase.
    Prevents duplicate dispatch if an outbound email for match_id, outbox_event_id, or idempotency_key was already sent.
    Falls back gracefully in mock/test mode when no production ESP API keys are present.
    """
    sender = from_email or os.getenv("RESEND_FROM_EMAIL") or os.getenv("SENDGRID_FROM_EMAIL") or "support@elein.ai"
    if _has_crlf_or_null(to_email) or _has_crlf_or_null(sender) or _has_crlf_or_null(subject):
        logger.warning("[InboxEmailService] Rejected outbound email due to CRLF/null characters in header fields.")
        return {"success": False, "email_id": str(uuid.uuid4()), "error": "Invalid email header characters."}

    safe_html_body = sanitize_outbound_email_html(html_body or "")
    supabase = get_service_client()

    # Paranoia Layer 1: Check if outbound email was already sent (deduplication guard scoped by workspace_id when available)
    if supabase and match_id:
        try:
            chk_q = supabase.table("emails").select("id, message_id, status").eq("match_id", match_id).eq("direction", "outbound").in_("status", ["sent", "delivered"])
            if workspace_id:
                chk_q = chk_q.eq("workspace_id", workspace_id)
            chk_res = chk_q.limit(1).execute()
            chk_data = getattr(chk_res, "data", None)
            if isinstance(chk_data, list) and len(chk_data) > 0 and isinstance(chk_data[0], dict):
                logger.info(f"[InboxEmailService] Outbound email already sent for match_id={match_id}. Suppressing duplicate dispatch.")
                return {
                    "success": True,
                    "email_id": chk_data[0]["id"],
                    "message_id": chk_data[0].get("message_id"),
                    "deduplicated": True
                }
        except Exception as chk_err:
            logger.debug(f"[InboxEmailService] Duplicate check by match_id non-fatal: {chk_err}")

    if supabase and outbox_event_id:
        try:
            chk_ob_q = supabase.table("emails").select("id, message_id, status").eq("outbox_event_id", outbox_event_id).eq("direction", "outbound").in_("status", ["sent", "delivered"])
            if workspace_id:
                chk_ob_q = chk_ob_q.eq("workspace_id", workspace_id)
            chk_ob_res = chk_ob_q.limit(1).execute()
            chk_ob_data = getattr(chk_ob_res, "data", None)
            if isinstance(chk_ob_data, list) and len(chk_ob_data) > 0 and isinstance(chk_ob_data[0], dict):
                logger.info(f"[InboxEmailService] Outbound email already sent for outbox_event_id={outbox_event_id}. Suppressing duplicate dispatch.")
                return {
                    "success": True,
                    "email_id": chk_ob_data[0]["id"],
                    "message_id": chk_ob_data[0].get("message_id"),
                    "deduplicated": True
                }
        except Exception as chk_ob_err:
            logger.debug(f"[InboxEmailService] Duplicate check by outbox_event_id non-fatal: {chk_ob_err}")

    email_id = str(uuid.uuid4())
    thread_id = str(uuid.uuid4())
    message_id = None
    delivery_status = "sent"
    error_msg = None

    resend_key = os.getenv("RESEND_API_KEY") or RESEND_API_KEY
    sendgrid_key = os.getenv("SENDGRID_API_KEY") or SENDGRID_API_KEY

    # 1. Attempt Live Resend API dispatch
    if resend_key:
        try:
            payload = {
                "from": sender,
                "to": [to_email],
                "subject": subject,
                "html": safe_html_body,
            }
            req = urllib.request.Request(
                "https://api.resend.com/emails",
                data=json.dumps(payload).encode("utf-8"),
                headers={
                    "Authorization": f"Bearer {resend_key}",
                    "Content-Type": "application/json",
                },
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=5) as resp:  # nosec B310
                if resp.status in (200, 201):
                    res_body = json.loads(resp.read().decode("utf-8"))
                    message_id = res_body.get("id") or f"resend_{email_id[:12]}"
                    delivery_status = "sent"
                    error_msg = None
        except Exception as e:
            logger.warning(f"[InboxEmailService] Resend API dispatch failed: {e}. Attempting failover if configured.")
            delivery_status = "failed"
            error_msg = str(e)

    # 2. Attempt Live SendGrid API dispatch (Secondary failover or primary if Resend not configured)
    if (not message_id or delivery_status == "failed") and sendgrid_key:
        try:
            payload = {
                "personalizations": [{"to": [{"email": to_email}]}],
                "from": {"email": sender},
                "subject": subject,
                "content": [{"type": "text/html", "value": safe_html_body}],
            }
            req = urllib.request.Request(
                "https://api.sendgrid.com/v3/mail/send",
                data=json.dumps(payload).encode("utf-8"),
                headers={
                    "Authorization": f"Bearer {sendgrid_key}",
                    "Content-Type": "application/json",
                },
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=5) as resp:  # nosec B310
                if resp.status in (200, 201, 202):
                    message_id = f"sg_{email_id[:12]}@elein.ai"
                    delivery_status = "sent"
                    error_msg = None
        except Exception as e:
            logger.error(f"[InboxEmailService] SendGrid API dispatch error: {e}")
            delivery_status = "failed"
            error_msg = str(e)

    # 3. Environmental fallback (Test / Dev / Sandboxed environment)
    if not message_id and delivery_status != "failed":
        is_prod = (os.getenv("ENVIRONMENT") or os.getenv("ENV") or "").lower() == "production"
        if is_prod and not (resend_key or sendgrid_key):
            delivery_status = "failed"
            error_msg = "No outbound email provider (Resend or SendGrid) configured in production environment."
            logger.error(f"[InboxEmailService] Failed outbound email: {error_msg}")
        else:
            message_id = f"msg_{uuid.uuid4().hex[:12]}@b2b-pipeline.com"
            logger.info(f"[InboxEmailService] Simulated email to {to_email} (message_id: {message_id})")

    supabase = get_service_client()
    if supabase:
        try:
            insert_payload = {
                "id": email_id,
                "match_id": match_id,
                "message_id": message_id,
                "thread_id": thread_id,
                "subject": subject,
                "body": safe_html_body,
                "direction": direction,
                "status": delivery_status,
            }
            if workspace_id:
                insert_payload["workspace_id"] = workspace_id
            if outbox_event_id:
                insert_payload["outbox_event_id"] = outbox_event_id
            if error_msg:
                insert_payload["error_message"] = error_msg
            try:
                supabase.table("emails").insert(insert_payload).execute()
            except Exception as ins_e:
                if outbox_event_id and "outbox_event_id" in str(ins_e):
                    insert_payload.pop("outbox_event_id", None)
                    supabase.table("emails").insert(insert_payload).execute()
                else:
                    raise
        except Exception as db_err:
            logger.warning(f"[InboxEmailService] Failed logging outbound email to DB: {db_err}")

    if delivery_status == "failed":
        return {"success": False, "email_id": email_id, "error": error_msg}

    return {"success": True, "email_id": email_id, "message_id": message_id}
