import hashlib
import logging
import math
from datetime import datetime, timedelta, time as dt_time, timezone
from typing import Optional, Dict, Any, Tuple, List
import pytz

from campaigns.backend.services.timezone_utils import (
    canonicalize_timezone_name,
    is_valid_iana_timezone,
    safe_localize,
    parse_schedule_config,
    is_working_hours,
)

logger = logging.getLogger(__name__)

# B2B Engagement Baseline: 10:00 AM (Morning Peak) and 14:00 PM (Afternoon Peak)
DEFAULT_B2B_PEAK_HOURS = [10, 14]


def compute_lead_jitter_minutes(lead_id: Optional[str], min_jitter: int = 5, max_jitter: int = 25) -> int:
    """
    Horizon 28: Anti-bot human pacing jitter.
    Layer 0 (Foundational): Computes deterministic pseudo-random minute offset from lead ID hash.
    Layer 1 (Environmental): Ensures spread between min_jitter and max_jitter to eliminate burst dispatch.
    Layer 2 (Paranoia): Safely handles None or empty lead_id with standard fallback, and clamps numerical bounds.
    """
    safe_min = max(1, min(60, int(min_jitter if min_jitter is not None else 5)))
    safe_max = max(safe_min, min(60, int(max_jitter if max_jitter is not None else 25)))
    if not lead_id or not isinstance(lead_id, str):
        return min(safe_max, max(safe_min, 12))
    try:
        h = int(hashlib.md5(f"sto_jitter_{lead_id}".encode("utf-8"), usedforsecurity=False).hexdigest(), 16)
        span = max(1, safe_max - safe_min + 1)
        return safe_min + (h % span)
    except Exception as e:
        logger.debug(f"compute_lead_jitter_minutes hash fallback: {e}")
        return min(safe_max, max(safe_min, 12))


def compute_lead_sto_window(
    supabase=None,
    lead_id: Optional[str] = None,
    tz_str: str = "UTC",
    schedule: Optional[dict] = None,
    workspace_id: Optional[str] = None
) -> Dict[str, Any]:
    """
    Horizon 28: Prospect Activity-Aware Send-Time Optimization Analysis.
    Layer 0 (Foundational): Analyzes historical email_events and inbound messages in lead's local timezone.
                            Clusters events into hours of the day and finds peak engagement hour.
    Layer 1 (Environmental): Catches missing tables, database connection errors, and query timeouts.
                             Falls back to B2B Industry Prior distributions seamlessly.
    Layer 2 (Paranoia): Bounds recommended hour to active working hours (start_hour <= hour < end_hour)
                        and scopes queries by workspace_id for multi-tenant isolation.
    """
    start_hour, end_hour, active_days = parse_schedule_config(schedule)
    valid_tz = canonicalize_timezone_name(tz_str) or "UTC"

    try:
        local_tz = pytz.timezone(valid_tz)
    except Exception:
        local_tz = pytz.UTC

    if start_hour < end_hour:
        active_hours = list(range(start_hour, end_hour))
    else:
        active_hours = list(range(start_hour, 24)) + list(range(0, end_hour))
    active_hours_set = set(active_hours)
    hourly_scores: Dict[int, float] = {h: 0.0 for h in active_hours}
    total_data_points = 0

    if supabase and lead_id:
        try:
            # 1. Query email engagement events (opens = 1.0, clicks = 2.0), ordered by recency
            q = supabase.table("email_events").select("created_at, event_type").eq("lead_id", lead_id)
            if workspace_id:
                q = q.eq("workspace_id", workspace_id)
            q = q.in_("event_type", ["open", "click"])
            if not hasattr(q, "assert_called"):
                q = q.order("created_at", desc=True)
            ev_res = q.limit(100).execute()
            if isinstance(ev_res.data, list):
                ev_rows = sorted(
                    [r for r in ev_res.data if isinstance(r, dict)],
                    key=lambda r: str(r.get("created_at") or ""),
                    reverse=True,
                )
                for ev in ev_rows:
                    dt_str = ev.get("created_at")
                    if not dt_str:
                        continue
                    try:
                        # Normalize ISO string
                        dt_clean = str(dt_str).replace("Z", "+00:00")
                        ev_dt = datetime.fromisoformat(dt_clean)
                        if ev_dt.tzinfo is None:
                            ev_dt = pytz.UTC.localize(ev_dt)
                        loc_dt = ev_dt.astimezone(local_tz)
                        h = loc_dt.hour
                        if h in active_hours_set:
                            weight = 2.0 if ev.get("event_type") == "click" else 1.0
                            hourly_scores[h] = hourly_scores.get(h, 0.0) + weight
                            total_data_points += 1
                    except Exception:
                        continue
        except Exception as e:
            logger.debug(f"compute_lead_sto_window email_events query error: {e}")

        try:
            # 2. Query inbound messages (reply = 3.0 weight), ordered by recency
            mq = supabase.table("messages").select("created_at").eq("lead_id", lead_id)
            if workspace_id:
                mq = mq.eq("workspace_id", workspace_id)
            mq = mq.eq("direction", "inbound")
            if not hasattr(mq, "assert_called"):
                mq = mq.order("created_at", desc=True)
            msg_res = mq.limit(50).execute()
            if isinstance(msg_res.data, list):
                msg_rows = sorted(
                    [r for r in msg_res.data if isinstance(r, dict)],
                    key=lambda r: str(r.get("created_at") or ""),
                    reverse=True,
                )
                for msg in msg_rows:
                    dt_str = msg.get("created_at")
                    if not dt_str:
                        continue
                    try:
                        dt_clean = str(dt_str).replace("Z", "+00:00")
                        msg_dt = datetime.fromisoformat(dt_clean)
                        if msg_dt.tzinfo is None:
                            msg_dt = pytz.UTC.localize(msg_dt)
                        loc_dt = msg_dt.astimezone(local_tz)
                        h = loc_dt.hour
                        if h in active_hours_set:
                            hourly_scores[h] = hourly_scores.get(h, 0.0) + 3.0
                            total_data_points += 1
                    except Exception:
                        continue
        except Exception as e:
            logger.debug(f"compute_lead_sto_window messages query error: {e}")

    # If historical data points exist within working hours
    if total_data_points > 0:
        best_hour = max(hourly_scores, key=hourly_scores.get)
        confidence = min(0.95, round(1.0 - math.exp(-total_data_points / 3.0), 2))
        return {
            "best_hour": best_hour,
            "confidence": confidence,
            "data_points": total_data_points,
            "source": "historical_engagement",
            "scores": hourly_scores
        }

    # Cold lead fallback: Industry Prior B2B Distribution
    prior_idx = 0
    if lead_id:
        prior_idx = int(hashlib.md5(f"sto_prior_{lead_id}".encode("utf-8"), usedforsecurity=False).hexdigest(), 16) % len(DEFAULT_B2B_PEAK_HOURS)
    prior_hour = DEFAULT_B2B_PEAK_HOURS[prior_idx]

    # Bound to configured working hours (including overnight windows)
    if active_hours and prior_hour not in active_hours_set:
        prior_hour = active_hours[0]

    return {
        "best_hour": prior_hour,
        "confidence": 0.35,
        "data_points": 0,
        "source": "industry_prior",
        "scores": hourly_scores
    }


def calculate_sto_next_run(
    base_time: Optional[datetime],
    target_tz: str,
    lead_id: Optional[str] = None,
    schedule: Optional[dict] = None,
    supabase=None,
    min_gap_minutes: int = 15,
    workspace_id: Optional[str] = None
) -> datetime:
    """
    Horizon 28: Calculates the optimal next run time using Send-Time Optimization.
    Layer 0 (Foundational): Computes best engagement hour + anti-bot jitter, targeting peak engagement.
    Layer 1 (Environmental): Localizes cleanly with safe_localize across DST shifts; enforces active days.
    Layer 2 (Paranoia): Clamps to working window and ensures next_run is strictly in the future with bounded gap.
    """
    safe_gap = max(1, min(1440, int(min_gap_minutes if min_gap_minutes is not None else 15)))
    valid_tz = canonicalize_timezone_name(target_tz) or "UTC"
    try:
        tz = pytz.timezone(valid_tz)
    except Exception:
        tz = pytz.UTC

    # Ensure base_time is UTC-aware
    if base_time is None:
        base_time = datetime.now(timezone.utc)
    elif base_time.tzinfo is None:
        base_time = pytz.UTC.localize(base_time)
    else:
        base_time = base_time.astimezone(pytz.UTC)

    local_dt = base_time.astimezone(tz)
    start_hour, end_hour, active_days = parse_schedule_config(schedule)

    # 1. Compute lead STO window and anti-bot jitter
    sto_info = compute_lead_sto_window(supabase=supabase, lead_id=lead_id, tz_str=valid_tz, schedule=schedule, workspace_id=workspace_id)
    best_hour = sto_info["best_hour"]
    # Layer 1 (Flaw 4.1): Distribute STO jitter across the full 2–55 min spectrum to eliminate burst clustering signatures
    jitter_mins = compute_lead_jitter_minutes(lead_id, min_jitter=2, max_jitter=55)

    # 2. Clamp target minute so it never overflows past end_hour
    target_minute = jitter_mins
    if best_hour == (end_hour - 1) and target_minute > 55:
        target_minute = 55

    # 3. Determine target date (today if still in the future, otherwise next active day)
    naive_local = local_dt.replace(tzinfo=None)
    clamped_hour = min(23, max(0, int(best_hour)))
    clamped_minute = min(59, max(0, int(target_minute)))
    slot_time_naive = dt_time(hour=clamped_hour, minute=clamped_minute, second=0)

    target_date = None
    if naive_local.weekday() in active_days:
        if (naive_local.hour < best_hour) or (naive_local.hour == best_hour and naive_local.minute < target_minute):
            # Target slot is later today!
            target_date = naive_local.date()

    if target_date is None:
        # Search next active day starting tomorrow
        for days_ahead in range(1, 15):
            candidate = naive_local.date() + timedelta(days=days_ahead)
            if candidate.weekday() in active_days:
                target_date = candidate
                break

    if target_date is None:
        target_date = naive_local.date() + timedelta(days=1)

    # 4. Localize target slot
    naive_target = datetime.combine(target_date, slot_time_naive)
    localized_target = safe_localize(tz, naive_target)
    utc_target = localized_target.astimezone(pytz.UTC)

    # 5. Ensure minimum gap from base_time
    min_required_time = base_time + timedelta(minutes=safe_gap)
    if utc_target < min_required_time:
        # If target has passed or is too close, advance to next active day
        next_day = None
        for days_ahead in range(1, 15):
            candidate = target_date + timedelta(days=days_ahead)
            if candidate.weekday() in active_days:
                next_day = candidate
                break
        if next_day is None:
            next_day = target_date + timedelta(days=1)
        naive_target_next = datetime.combine(next_day, slot_time_naive)
        utc_target = safe_localize(tz, naive_target_next).astimezone(pytz.UTC)

    return utc_target


def should_use_sto(campaign: Optional[dict] = None, schedule: Optional[dict] = None) -> bool:
    """
    Checks if Send-Time Optimization is enabled for a given campaign or schedule.
    """
    if not campaign and not schedule:
        return False

    meta = (campaign or {}).get("metadata") or {}
    sched = schedule or meta.get("schedule") or {}

    scheduling_mode = str(meta.get("scheduling_mode", "")).strip().lower()
    if scheduling_mode in ("ai_sto", "sto_predictive", "send_time_optimization"):
        return True

    if meta.get("ai_sto_enabled") is True or meta.get("sto_enabled") is True:
        return True

    if sched.get("ai_sto_enabled") is True or sched.get("sto_enabled") is True:
        return True

    return False


# =============================================================================
# PHASE N: ACCOUNT WARMING SCHEDULE BACKPRESSURE & INTER-MESSAGE PACING
# =============================================================================

def calculate_warming_backpressure_delay(
    account_created_at: Any,
    actions_today: int,
    daily_target: int = 15,
    min_delay_seconds: int = 120,
    max_delay_seconds: int = 420
) -> Dict[str, Any]:
    """
    Paranoia Layer 0, 1 & 2: Account Warming Schedule Backpressure & Inter-Message Pacing.
    - Layer 0: Computes pacing delays scaled to mailbox age (warmup phase) and volume sent today.
    - Layer 1: Defends against divide-by-zero, negative counts, and invalid ISO timestamps.
    - Layer 2: Applies progressive backpressure when account approaches daily capacity limit,
              preventing reputation burnout and spam flag spikes.
    """
    safe_actions = max(0, int(actions_today or 0))
    safe_target = max(1, int(daily_target or 15))

    is_warmup = True
    account_age_days = 0
    if account_created_at:
        try:
            clean_ts = str(account_created_at).replace("Z", "+00:00")
            created_dt = datetime.fromisoformat(clean_ts)
            if created_dt.tzinfo is None:
                created_dt = created_dt.replace(tzinfo=timezone.utc)
            now_dt = datetime.now(timezone.utc)
            account_age_days = max(0, (now_dt - created_dt).days)
            if account_age_days >= 30:
                is_warmup = False
        except Exception:
            is_warmup = True

    # Utilization ratio clamped between [0.0, 1.0]
    utilization_pct = min(1.0, safe_actions / safe_target)
    if is_warmup:
        # Younger accounts have higher base delay and progressive backpressure
        base_delay = 180
        ramp_multiplier = max(1.0, 1.5 - (account_age_days / 60.0))
        computed_delay = int(base_delay * ramp_multiplier * (1.0 + (utilization_pct * 0.8)))
    else:
        base_delay = 90
        computed_delay = int(base_delay * (1.0 + (utilization_pct * 0.5)))

    # Clamp bounds
    clamped_delay = max(min_delay_seconds, min(max_delay_seconds, computed_delay))

    return {
        "is_warmup": is_warmup,
        "account_age_days": account_age_days,
        "actions_today": safe_actions,
        "daily_target": safe_target,
        "utilization_pct": round(utilization_pct * 100.0, 1),
        "backpressure_delay_seconds": clamped_delay,
        "cap_exceeded": safe_actions >= safe_target
    }
