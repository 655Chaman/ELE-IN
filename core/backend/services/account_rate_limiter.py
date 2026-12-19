"""
account_rate_limiter.py — Strict Account Rate Limiting & Algorithmic Cooldown Matrix
Pillar 7 (Phase 7.4) — Master Platform Hardening & Execution Plan

Rigorously designed under the Three-Layer Logic Architecture (Paranoia Framework):
  - Layer 0 (Foundational):
      * Strict ceilings: 50 connection requests / 100 messages per rolling day.
      * Hourly pacing: 10 connection requests / 20 messages per rolling hour.
      * Atomic action accounting per (account_id, period_date, period_hour).
  - Layer 1 (Environmental Failure Analysis — Algorithmic Cooling):
      * 48-hour automated account cooldown when LinkedIn returns HTTP 429, 999, CAPTCHA, or checkpoint challenge.
      * Automatic cascade: reschedules in-flight campaign jobs for cooling account by 48 hours.
  - Layer 2 (Human Paranoia — Attempt 51 Deferral & Burst Dampening):
      * Preflight check: attempt 51 is cleanly deferred without hitting external servers or consuming credits.
      * Transparent fallback: maintains thread-safe in-memory rate limit records if DB is offline.
"""

import logging
import threading
from datetime import datetime, date, timedelta, timezone
from typing import Optional, Dict, Any, Tuple, List

from core.backend.services.limits import get_effective_usage_date

logger = logging.getLogger(__name__)


def _parse_rpc_allowed(raw_data: Any) -> bool:
    """Safely extracts boolean authorization from Supabase RPC responses (dict, list, or bool), failing closed otherwise."""
    if isinstance(raw_data, list):
        if not raw_data:
            return False
        raw_data = raw_data[0]
    if isinstance(raw_data, dict):
        if "allowed" in raw_data:
            return bool(raw_data["allowed"])
        return bool(raw_data.get("success", False))
    if isinstance(raw_data, bool):
        return raw_data
    return False

# Standard Hard Ceilings
DAILY_CONNECTION_LIMIT = 50
DAILY_MESSAGE_LIMIT = 100
HOURLY_CONNECTION_LIMIT = 10
HOURLY_MESSAGE_LIMIT = 20
DEFAULT_CHECKPOINT_COOLDOWN_HOURS = 48

_rate_limit_lock = threading.Lock()
# account_id -> { "cooldown_until": iso_str, "status": str, "reason": str, ... }
_IN_MEMORY_ACCOUNT_COOLDOWNS: Dict[str, Dict[str, Any]] = {}
# (account_id, date_str, hour_int) -> { "conn_daily": int, "msg_daily": int, "conn_hourly": int, "msg_hourly": int }
_IN_MEMORY_ACCOUNT_COUNTERS: Dict[Tuple[str, str, int], Dict[str, int]] = {}


def is_account_in_cooldown(
    account_id: str,
    supabase: Optional[Any] = None
) -> Tuple[bool, Optional[str], Optional[datetime]]:
    """
    Paranoia Layer 0 & 1: Checks whether an account is currently in security cooldown.
    Returns (is_cooling, reason, cooldown_until_dt).
    """
    clean_id = str(account_id or "").strip()
    if not clean_id:
        return False, None, None

    now_utc = datetime.now(timezone.utc)

    # 1. Check in-memory store
    with _rate_limit_lock:
        if clean_id in _IN_MEMORY_ACCOUNT_COOLDOWNS:
            entry = _IN_MEMORY_ACCOUNT_COOLDOWNS[clean_id]
            cd_until_str = entry.get("cooldown_until")
            if cd_until_str:
                try:
                    cd_dt = datetime.fromisoformat(cd_until_str.replace("Z", "+00:00"))
                    if cd_dt.tzinfo is None:
                        cd_dt = cd_dt.replace(tzinfo=timezone.utc)
                    if cd_dt > now_utc:
                        return True, entry.get("cooldown_reason") or entry.get("reason", "SECURITY_COOLDOWN_ACTIVE"), cd_dt
                    else:
                        del _IN_MEMORY_ACCOUNT_COOLDOWNS[clean_id]
                except Exception:
                    pass

    # 2. Check Supabase account_rate_limits or accounts table
    if supabase:
        try:
            res = (
                supabase.table("account_rate_limits")
                .select("cooldown_until, cooldown_reason, status")
                .eq("account_id", clean_id)
                .order("updated_at", desc=True)
                .limit(1)
                .execute()
            )
            rows = getattr(res, "data", []) or []
            if rows and isinstance(rows[0], dict):
                cd_until_str = rows[0].get("cooldown_until")
                if cd_until_str:
                    cd_dt = datetime.fromisoformat(cd_until_str.replace("Z", "+00:00"))
                    if cd_dt.tzinfo is None:
                        cd_dt = cd_dt.replace(tzinfo=timezone.utc)
                    if cd_dt > now_utc:
                        with _rate_limit_lock:
                            _IN_MEMORY_ACCOUNT_COOLDOWNS[clean_id] = {
                                "cooldown_until": cd_until_str,
                                "reason": rows[0].get("cooldown_reason"),
                                "status": rows[0].get("status", "cooling_challenge")
                            }
                        return True, rows[0].get("cooldown_reason", "SECURITY_COOLDOWN_ACTIVE"), cd_dt
        except Exception as e:
            logger.debug(f"[AccountRateLimiter] DB cooldown check notice: {e}")

        try:
            acc_res = (
                supabase.table("accounts")
                .select("cooling_until, cooling_reason, quarantined_until, quarantine_reason, status")
                .eq("id", clean_id)
                .limit(1)
                .execute()
            )
            acc_rows = getattr(acc_res, "data", []) or []
            if acc_rows and isinstance(acc_rows[0], dict):
                row = acc_rows[0]
                status = str(row.get("status") or "").upper().strip()
                # Hard security/suspension stops never auto-clear solely because an old timestamp elapsed
                if status in ("CHALLENGE_REQUIRED", "BANNED", "SUSPENDED", "DISCONNECTED", "RESTRICTED", "DISABLED"):
                    reason = row.get("cooling_reason") or row.get("quarantine_reason") or f"Account in {status}"
                    return True, reason, None
                c_until = row.get("cooling_until") or row.get("quarantined_until")
                if c_until:
                    c_dt = datetime.fromisoformat(str(c_until).replace("Z", "+00:00"))
                    if c_dt.tzinfo is None:
                        c_dt = c_dt.replace(tzinfo=timezone.utc)
                    if c_dt > now_utc:
                        reason = row.get("cooling_reason") or row.get("quarantine_reason") or f"Account in {status}"
                        with _rate_limit_lock:
                            _IN_MEMORY_ACCOUNT_COOLDOWNS[clean_id] = {
                                "cooldown_until": str(c_until),
                                "reason": reason,
                                "status": status
                            }
                        return True, reason, c_dt
                    if status == "QUARANTINED":
                        return True, row.get("quarantine_reason") or "Account in QUARANTINED", None
                elif status in ("RATE_LIMITED", "COOLING_DOWN", "COOLING", "QUARANTINED"):
                    return True, f"Account in {status}", None
        except Exception as e:
            logger.debug(f"[AccountRateLimiter] DB accounts cooldown check notice: {e}")

    return False, None, None


def trigger_account_security_cooldown(
    account_id: str,
    workspace_id: str,
    trigger_reason: str,
    cooldown_hours: int = DEFAULT_CHECKPOINT_COOLDOWN_HOURS,
    supabase: Optional[Any] = None
) -> Dict[str, Any]:
    """
    Paranoia Layer 1: Activates automated 48-hour algorithmic cooldown upon security challenge.
    - Halts all outbound dispatch for this account.
    - Sets account status to 'cooling_challenge'.
    - Automatically reschedules queued campaign jobs for this account by 48 hours.
    """
    clean_id = str(account_id or "").strip()
    clean_ws = str(workspace_id or "").strip()
    now_utc = datetime.now(timezone.utc)
    cooldown_until = now_utc + timedelta(hours=cooldown_hours)
    cd_until_iso = cooldown_until.isoformat()

    record = {
        "account_id": clean_id,
        "workspace_id": clean_ws,
        "cooldown_until": cd_until_iso,
        "cooldown_reason": str(trigger_reason)[:255],
        "status": "cooling_challenge",
        "updated_at": now_utc.isoformat()
    }

    with _rate_limit_lock:
        _IN_MEMORY_ACCOUNT_COOLDOWNS[clean_id] = record

    if supabase:
        try:
            # Update account_rate_limits
            today = now_utc.date().isoformat()
            hour = now_utc.hour
            supabase.table("account_rate_limits").upsert({
                "account_id": clean_id,
                "workspace_id": clean_ws,
                "period_date": today,
                "period_hour": hour,
                "cooldown_until": cd_until_iso,
                "cooldown_reason": record["cooldown_reason"],
                "status": "cooling_challenge",
                "updated_at": now_utc.isoformat()
            }, on_conflict="account_id,period_date,period_hour").execute()

            # Update accounts table status with strict Postgres enum and valid columns
            acc_update = {
                "status": "CHALLENGE_REQUIRED",
                "cooling_until": cd_until_iso,
                "cooling_reason": record["cooldown_reason"],
                "quarantined_until": cd_until_iso,
                "quarantine_reason": record["cooldown_reason"],
                "status_changed_at": now_utc.isoformat(),
                "updated_at": now_utc.isoformat()
            }
            try:
                supabase.table("accounts").update(acc_update).eq("id", clean_id).execute()
            except Exception:
                # Fallback if optional cooling_until columns are not yet applied in target DB
                try:
                    supabase.table("accounts").update({
                        "status": "CHALLENGE_REQUIRED",
                        "quarantined_until": cd_until_iso,
                        "quarantine_reason": record["cooldown_reason"],
                        "updated_at": now_utc.isoformat()
                    }).eq("id", clean_id).execute()
                except Exception:
                    supabase.table("accounts").update({
                        "status": "CHALLENGE_REQUIRED",
                        "updated_at": now_utc.isoformat()
                    }).eq("id", clean_id).execute()

            # Cascade: Reschedule active queued campaign jobs for this account by 48 hours
            try:
                supabase.table("campaign_execution_states").update({
                    "next_run_at": cd_until_iso,
                    "lease_token": None,
                    "lease_expires_at": None,
                    "updated_at": now_utc.isoformat()
                }).eq("account_id", clean_id).in_("status", ["pending", "waiting_for_reply", "running"]).execute()
            except Exception:
                # Fallback when account_id is normalized onto campaign_enrollments
                enr_res = supabase.table("campaign_enrollments").select("id").eq("account_id", clean_id).execute()
                enr_ids = [r["id"] for r in (getattr(enr_res, "data", None) or []) if isinstance(r, dict) and r.get("id")]
                if enr_ids:
                    supabase.table("campaign_execution_states").update({
                        "next_run_at": cd_until_iso,
                        "lease_token": None,
                        "lease_expires_at": None,
                        "updated_at": now_utc.isoformat()
                    }).in_("enrollment_id", enr_ids).in_("status", ["pending", "waiting_for_reply", "running"]).execute()

        except Exception as e:
            logger.warning(f"[AccountRateLimiter] DB trigger cooldown error: {e}")

    logger.warning(
        f"[AccountRateLimiter] Triggered {cooldown_hours}h cooldown for account {clean_id} "
        f"until {cd_until_iso}. Reason: {trigger_reason}"
    )

    return {
        "status": "cooling_challenge",
        "account_id": clean_id,
        "workspace_id": clean_ws,
        "cooldown_until": cd_until_iso,
        "cooldown_hours": cooldown_hours,
        "reason": record["cooldown_reason"]
    }


def check_and_increment_account_action(
    account_id: str,
    workspace_id: str,
    action_type: str,  # 'connection_request' or 'message'
    supabase: Optional[Any] = None,
    account_tz: Optional[str] = None,
    skip_daily_db_increment: bool = False,
    custom_daily_limit: Optional[int] = None,
    custom_hourly_limit: Optional[int] = None,
) -> Dict[str, Any]:
    """
    Paranoia Layer 0, 1 & 2 (Flaw CTR-01):
    Pre-flight ceiling check & atomic increment across database RPC and in-memory caches.
    - If in cooldown, rejects immediately with deferred_cooldown.
    - If daily connection >= 50 or daily message >= 100, rejects cleanly as attempt 51 deferral.
    - If hourly connection >= 10 or hourly message >= 20, rejects cleanly as hourly pacing deferral.
    - When supabase is provided: executes atomic CAS increments via try_consume_daily_action
      for both hourly and daily partitions, preventing multi-worker over-quota bursting.
    - Preserves thread-safe in-memory rate limiting under _rate_limit_lock for offline/mock fallback.
    - Bounded parameter clamping and proactive near-exhaustion alerts.
    """
    clean_id = str(account_id or "").strip()
    if not clean_id:
        return {
            "allowed": False,
            "account_id": "",
            "status": "error",
            "reason": "invalid_account_id",
            "message": "Account ID is missing or invalid."
        }

    clean_ws = str(workspace_id or "").strip()
    clean_action = str(action_type or "message").strip().lower()

    if clean_action in ("connection_request", "invite", "invitation"):
        norm_action = "connection_request"
        default_daily = DAILY_CONNECTION_LIMIT
        default_hourly = HOURLY_CONNECTION_LIMIT
    elif clean_action in ("inmail", "paid_inmail", "send_inmail"):
        norm_action = "inmail"
        default_daily = 15
        default_hourly = 5
    else:
        norm_action = "message"
        default_daily = DAILY_MESSAGE_LIMIT
        default_hourly = HOURLY_MESSAGE_LIMIT

    daily_ceiling = custom_daily_limit if custom_daily_limit is not None else default_daily
    hourly_ceiling = custom_hourly_limit if custom_hourly_limit is not None else default_hourly

    # Paranoia Layer 2: Parameter Bounds Clamping
    daily_ceiling = max(1, min(int(daily_ceiling), 200))
    hourly_ceiling = max(1, min(int(hourly_ceiling), 50))

    # 1. Check active cooldown
    is_cooling, cd_reason, cd_until = is_account_in_cooldown(clean_id, supabase=supabase)
    if is_cooling:
        return {
            "allowed": False,
            "account_id": clean_id,
            "status": "deferred_cooldown",
            "reason": cd_reason,
            "cooldown_until": cd_until.isoformat() if cd_until else None,
            "message": f"Account is cooling until {cd_until}. Outreach deferred for safety."
        }

    # 2. Timezone & Account Metadata Lookup
    resolved_tz = account_tz
    if not resolved_tz and supabase:
        try:
            acc_res = supabase.table("accounts").select(
                "timezone, tz_str, is_warmup, warmup_max_connections, warmup_max_messages, daily_connection_limit, daily_message_limit"
            ).eq("id", clean_id).limit(1).execute()
            if acc_res.data and len(acc_res.data) > 0:
                acc_row = acc_res.data[0]
                resolved_tz = acc_row.get("timezone") or acc_row.get("tz_str")
                if custom_daily_limit is None:
                    if acc_row.get("is_warmup"):
                        if norm_action == "connection_request":
                            daily_ceiling = min(daily_ceiling, acc_row.get("warmup_max_connections") or 20)
                        elif norm_action == "message":
                            daily_ceiling = min(daily_ceiling, acc_row.get("warmup_max_messages") or 40)
                    else:
                        if norm_action == "connection_request" and acc_row.get("daily_connection_limit") is not None:
                            daily_ceiling = min(daily_ceiling, int(acc_row.get("daily_connection_limit")))
                        elif norm_action == "message" and acc_row.get("daily_message_limit") is not None:
                            daily_ceiling = min(daily_ceiling, int(acc_row.get("daily_message_limit")))
        except Exception as tz_err:
            logger.debug(f"[AccountRateLimiter] Account limits lookup notice: {tz_err}")

    now_utc = datetime.now(timezone.utc)
    today_str = get_effective_usage_date(resolved_tz or "UTC")
    hour_int = now_utc.hour
    counter_key = (clean_id, today_str, hour_int)
    hourly_action_type = f"{norm_action}:hour:{hour_int}"

    # 3. Database Atomic CAS Increment (if supabase is available)
    db_gate_failed = False
    hourly_db_ok = False
    if supabase:
        # 3a. Hourly rate limit CAS (isolated so absent hourly FK key does not abort daily atomic CAS)
        try:
            try:
                h_res = supabase.rpc("try_consume_daily_action", {
                    "p_account_id": clean_id,
                    "p_action_type": hourly_action_type,
                    "p_usage_date": today_str,
                    "p_daily_limit": hourly_ceiling
                }).execute()
            except Exception as h_sig_err:
                if "PGRST202" in str(h_sig_err) or "could not find the function" in str(h_sig_err).lower():
                    h_res = supabase.rpc("try_consume_daily_action", {
                        "p_account_id": clean_id,
                        "p_action_type": hourly_action_type,
                        "p_date": today_str,
                        "p_limit": hourly_ceiling
                    }).execute()
                else:
                    raise
            hourly_db_ok = True
            h_data = getattr(h_res, "data", None)
            h_allowed = _parse_rpc_allowed(h_data)
            if not h_allowed:
                next_hour_iso = (now_utc.replace(minute=0, second=0, microsecond=0) + timedelta(hours=1)).isoformat()
                action_label = "connection" if norm_action == "connection_request" else norm_action
                return {
                    "allowed": False,
                    "account_id": clean_id,
                    "status": "deferred_hourly_limit",
                    "reason": f"Hourly {action_label} rate limit reached ({hourly_ceiling}/hour). Attempt paced.",
                    "cooldown_until": next_hour_iso
                }
        except Exception as h_err:
            logger.debug(f"[AccountRateLimiter] Hourly RPC fallback to process memory ({h_err}).")

        # 3b. Daily rate limit CAS (unless already reserved upstream)
        if not skip_daily_db_increment:
            try:
                try:
                    d_res = supabase.rpc("try_consume_daily_action", {
                        "p_account_id": clean_id,
                        "p_action_type": norm_action,
                        "p_usage_date": today_str,
                        "p_daily_limit": daily_ceiling
                    }).execute()
                except Exception as d_sig_err:
                    if "PGRST202" in str(d_sig_err) or "could not find the function" in str(d_sig_err).lower():
                        d_res = supabase.rpc("try_consume_daily_action", {
                            "p_account_id": clean_id,
                            "p_action_type": norm_action,
                            "p_date": today_str,
                            "p_limit": daily_ceiling
                        }).execute()
                    else:
                        raise
                d_data = getattr(d_res, "data", None)
                d_allowed = _parse_rpc_allowed(d_data)
                if not d_allowed:
                    if hourly_db_ok:
                        try:
                            supabase.rpc("release_consumed_daily_action", {
                                "p_account_id": clean_id,
                                "p_action_type": hourly_action_type,
                                "p_usage_date": today_str
                            }).execute()
                        except Exception:
                            pass
                    next_day_iso = (datetime.combine(now_utc.date() + timedelta(days=1), datetime.min.time(), tzinfo=timezone.utc)).isoformat()
                    action_label = "connection" if norm_action == "connection_request" else norm_action
                    return {
                        "allowed": False,
                        "account_id": clean_id,
                        "status": "deferred_daily_limit",
                        "reason": f"Daily {action_label} limit reached ({daily_ceiling}/day). Attempt deferred.",
                        "cooldown_until": next_day_iso
                    }
            except Exception as db_err:
                db_gate_failed = True
                logger.warning(f"[AccountRateLimiter] Database daily rate limit RPC failed ({db_err}). Enforcing in-memory ceiling fallback.")

    # 4. Check and increment atomic counters under lock (In-Memory Synchronization)
    with _rate_limit_lock:
        if len(_IN_MEMORY_ACCOUNT_COUNTERS) > 5000:
            # Prune only entries older than 2 UTC days so active accounts across UTC-12..UTC+14 are preserved
            prune_cutoff = (now_utc.date() - timedelta(days=2)).isoformat()
            stale_keys = [k for k in _IN_MEMORY_ACCOUNT_COUNTERS if k[1] < prune_cutoff]
            for k in stale_keys:
                _IN_MEMORY_ACCOUNT_COUNTERS.pop(k, None)

        if counter_key not in _IN_MEMORY_ACCOUNT_COUNTERS:
            existing_daily_conn = max(
                sum(val.get("conn_hourly", 0) for (a_id, d_str, h), val in _IN_MEMORY_ACCOUNT_COUNTERS.items() if a_id == clean_id and d_str == today_str),
                max((val.get("conn_daily", 0) for (a_id, d_str, h), val in _IN_MEMORY_ACCOUNT_COUNTERS.items() if a_id == clean_id and d_str == today_str), default=0)
            )
            existing_daily_msg = max(
                sum(val.get("msg_hourly", 0) for (a_id, d_str, h), val in _IN_MEMORY_ACCOUNT_COUNTERS.items() if a_id == clean_id and d_str == today_str),
                max((val.get("msg_daily", 0) for (a_id, d_str, h), val in _IN_MEMORY_ACCOUNT_COUNTERS.items() if a_id == clean_id and d_str == today_str), default=0)
            )
            existing_daily_inmail = max(
                sum(val.get("inmail_hourly", 0) for (a_id, d_str, h), val in _IN_MEMORY_ACCOUNT_COUNTERS.items() if a_id == clean_id and d_str == today_str),
                max((val.get("inmail_daily", 0) for (a_id, d_str, h), val in _IN_MEMORY_ACCOUNT_COUNTERS.items() if a_id == clean_id and d_str == today_str), default=0)
            )
            _IN_MEMORY_ACCOUNT_COUNTERS[counter_key] = {
                "conn_daily": existing_daily_conn,
                "msg_daily": existing_daily_msg,
                "inmail_daily": existing_daily_inmail,
                "conn_hourly": 0,
                "msg_hourly": 0,
                "inmail_hourly": 0,
            }

        counts = _IN_MEMORY_ACCOUNT_COUNTERS[counter_key]

        # In-memory ceiling enforcement (Active when supabase was not used OR DB gate failed)
        if not supabase or db_gate_failed:
            if norm_action == "connection_request":
                if counts.get("conn_daily", 0) >= daily_ceiling:
                    next_day_iso = (datetime.combine(now_utc.date() + timedelta(days=1), datetime.min.time(), tzinfo=timezone.utc)).isoformat()
                    return {
                        "allowed": False,
                        "account_id": clean_id,
                        "status": "deferred_daily_limit",
                        "reason": f"Daily connection limit reached ({daily_ceiling}/day). Attempt deferred.",
                        "cooldown_until": next_day_iso
                    }
                if counts.get("conn_hourly", 0) >= hourly_ceiling:
                    next_hour_iso = (now_utc.replace(minute=0, second=0, microsecond=0) + timedelta(hours=1)).isoformat()
                    return {
                        "allowed": False,
                        "account_id": clean_id,
                        "status": "deferred_hourly_limit",
                        "reason": f"Hourly connection rate limit reached ({hourly_ceiling}/hour). Attempt paced.",
                        "cooldown_until": next_hour_iso
                    }
            elif norm_action == "inmail":
                if counts.get("inmail_daily", 0) >= daily_ceiling:
                    next_day_iso = (datetime.combine(now_utc.date() + timedelta(days=1), datetime.min.time(), tzinfo=timezone.utc)).isoformat()
                    return {
                        "allowed": False,
                        "account_id": clean_id,
                        "status": "deferred_daily_limit",
                        "reason": f"Daily inmail limit reached ({daily_ceiling}/day). Attempt deferred.",
                        "cooldown_until": next_day_iso
                    }
                if counts.get("inmail_hourly", 0) >= hourly_ceiling:
                    next_hour_iso = (now_utc.replace(minute=0, second=0, microsecond=0) + timedelta(hours=1)).isoformat()
                    return {
                        "allowed": False,
                        "account_id": clean_id,
                        "status": "deferred_hourly_limit",
                        "reason": f"Hourly inmail rate limit reached ({hourly_ceiling}/hour). Attempt paced.",
                        "cooldown_until": next_hour_iso
                    }
            else:
                if counts.get("msg_daily", 0) >= daily_ceiling:
                    next_day_iso = (datetime.combine(now_utc.date() + timedelta(days=1), datetime.min.time(), tzinfo=timezone.utc)).isoformat()
                    return {
                        "allowed": False,
                        "account_id": clean_id,
                        "status": "deferred_daily_limit",
                        "reason": f"Daily message limit reached ({daily_ceiling}/day). Attempt deferred.",
                        "cooldown_until": next_day_iso
                    }
                if counts.get("msg_hourly", 0) >= hourly_ceiling:
                    next_hour_iso = (now_utc.replace(minute=0, second=0, microsecond=0) + timedelta(hours=1)).isoformat()
                    return {
                        "allowed": False,
                        "account_id": clean_id,
                        "status": "deferred_hourly_limit",
                        "reason": f"Hourly message rate limit reached ({hourly_ceiling}/hour). Attempt paced.",
                        "cooldown_until": next_hour_iso
                    }

        # Increment in-memory counters
        if norm_action == "connection_request":
            counts["conn_daily"] = counts.get("conn_daily", 0) + 1
            counts["conn_hourly"] = counts.get("conn_hourly", 0) + 1
            new_daily = counts["conn_daily"]
            remaining_daily = max(0, daily_ceiling - counts["conn_daily"])
            remaining_hourly = max(0, hourly_ceiling - counts["conn_hourly"])
        elif norm_action == "inmail":
            counts["inmail_daily"] = counts.get("inmail_daily", 0) + 1
            counts["inmail_hourly"] = counts.get("inmail_hourly", 0) + 1
            new_daily = counts["inmail_daily"]
            remaining_daily = max(0, daily_ceiling - counts["inmail_daily"])
            remaining_hourly = max(0, hourly_ceiling - counts["inmail_hourly"])
        else:
            counts["msg_daily"] = counts.get("msg_daily", 0) + 1
            counts["msg_hourly"] = counts.get("msg_hourly", 0) + 1
            new_daily = counts["msg_daily"]
            remaining_daily = max(0, daily_ceiling - counts["msg_daily"])
            remaining_hourly = max(0, hourly_ceiling - counts["msg_hourly"])

        # Sync daily total to all existing entries for this account on today's date
        for (a_id, d_str, h), val in _IN_MEMORY_ACCOUNT_COUNTERS.items():
            if a_id == clean_id and d_str == today_str:
                if norm_action == "connection_request":
                    val["conn_daily"] = new_daily
                elif norm_action == "inmail":
                    val["inmail_daily"] = new_daily
                else:
                    val["msg_daily"] = new_daily

        # Paranoia Layer 2: Near-Exhaustion Alert Telemetry
        if remaining_daily <= 5 or (new_daily / daily_ceiling) >= 0.8:
            logger.warning(
                f"[RateLimiter] Account {clean_id} near daily {norm_action} limit: "
                f"{new_daily}/{daily_ceiling} (remaining={remaining_daily})"
            )

    return {
        "allowed": True,
        "account_id": clean_id,
        "workspace_id": clean_ws,
        "action_type": clean_action,
        "remaining_daily": remaining_daily,
        "remaining_hourly": remaining_hourly,
        "status": "dispatched"
    }


def release_account_action(
    account_id: str,
    workspace_id: str,
    action_type: str,
    supabase: Optional[Any] = None,
    account_tz: Optional[str] = None,
    usage_date: Optional[str] = None,
    release_daily: bool = True,
    release_hourly: bool = True
) -> bool:
    """
    Paranoia Layer 0 & 1 (Flaw CTR-01): Atomically releases/refunds an account action count
    in both database and thread-safe in-memory stores upon worker failure, suppression,
    or early deferral.
    """
    clean_id = str(account_id or "").strip()
    clean_ws = str(workspace_id or "").strip()
    clean_action = str(action_type or "message").strip().lower()
    if not clean_id:
        return False

    if clean_action in ("connection_request", "invite", "invitation"):
        norm_action = "connection_request"
    elif clean_action in ("inmail", "paid_inmail", "send_inmail"):
        norm_action = "inmail"
    else:
        norm_action = "message"

    target_date = usage_date or get_effective_usage_date(account_tz or "UTC")
    now_utc = datetime.now(timezone.utc)
    hour_int = now_utc.hour
    counter_key = (clean_id, target_date, hour_int)
    hourly_action_type = f"{norm_action}:hour:{hour_int}"

    # 1. Rollback in-memory counters under lock
    with _rate_limit_lock:
        if counter_key in _IN_MEMORY_ACCOUNT_COUNTERS:
            counts = _IN_MEMORY_ACCOUNT_COUNTERS[counter_key]
            if norm_action == "connection_request":
                if release_daily:
                    counts["conn_daily"] = max(0, counts.get("conn_daily", 0) - 1)
                if release_hourly:
                    counts["conn_hourly"] = max(0, counts.get("conn_hourly", 0) - 1)
                new_daily = counts["conn_daily"]
            elif norm_action == "inmail":
                if release_daily:
                    counts["inmail_daily"] = max(0, counts.get("inmail_daily", 0) - 1)
                if release_hourly:
                    counts["inmail_hourly"] = max(0, counts.get("inmail_hourly", 0) - 1)
                new_daily = counts["inmail_daily"]
            else:
                if release_daily:
                    counts["msg_daily"] = max(0, counts.get("msg_daily", 0) - 1)
                if release_hourly:
                    counts["msg_hourly"] = max(0, counts.get("msg_hourly", 0) - 1)
                new_daily = counts["msg_daily"]

            # Sync daily count across all hours of that date
            if release_daily:
                for (a_id, d_str, h), val in _IN_MEMORY_ACCOUNT_COUNTERS.items():
                    if a_id == clean_id and d_str == target_date:
                        if norm_action == "connection_request":
                            val["conn_daily"] = new_daily
                        elif norm_action == "inmail":
                            val["inmail_daily"] = new_daily
                        else:
                            val["msg_daily"] = new_daily

    # 2. Rollback Supabase / Postgres counters
    if supabase:
        if release_hourly:
            try:
                supabase.rpc("release_consumed_daily_action", {
                    "p_account_id": clean_id,
                    "p_action_type": hourly_action_type,
                    "p_usage_date": target_date
                }).execute()
            except Exception as h_rel_err:
                logger.debug(f"[AccountRateLimiter] Database hourly release RPC notice: {h_rel_err}")
        if release_daily:
            try:
                supabase.rpc("release_consumed_daily_action", {
                    "p_account_id": clean_id,
                    "p_action_type": norm_action,
                    "p_usage_date": target_date
                }).execute()
            except Exception as d_rel_err:
                logger.debug(f"[AccountRateLimiter] Database daily release RPC notice: {d_rel_err}")

    logger.info(f"[AccountRateLimiter] Released action '{norm_action}' for account {clean_id} on {target_date}")
    return True


def reset_account_rate_limiter_state() -> None:
    """Convenience helper to reset internal in-memory state during tests."""
    with _rate_limit_lock:
        _IN_MEMORY_ACCOUNT_COOLDOWNS.clear()
        _IN_MEMORY_ACCOUNT_COUNTERS.clear()
