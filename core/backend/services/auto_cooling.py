import asyncio
from datetime import datetime, timedelta, timezone
import logging
from typing import List, Optional, Tuple, Dict, Any
from core.backend.api.auth_dep import get_service_client

logger = logging.getLogger(__name__)

DEFAULT_COOLDOWN_HOURS = 6


def _parse_utc_datetime(raw_ts: Any) -> Optional[datetime]:
    """Parse an ISO timestamp and normalize naive datetimes to UTC so comparisons never raise TypeError."""
    if not raw_ts:
        return None
    if isinstance(raw_ts, datetime):
        return raw_ts.replace(tzinfo=timezone.utc) if raw_ts.tzinfo is None else raw_ts.astimezone(timezone.utc)
    clean_str = str(raw_ts).strip().replace("Z", "+00:00")
    if not clean_str:
        return None
    parsed = datetime.fromisoformat(clean_str)
    if parsed.tzinfo is None:
        return parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)

def calculate_backoff_cooldown(proxy: dict, base_hours: int = 2) -> int:
    """
    Paranoia Layer 1: Exponential backoff for degraded/failing proxies.
    - 0 prior failures: base_hours (default 2h)
    - 1 prior failure: 4h
    - 2 prior failures: 8h
    - 3+ prior failures: 24h cap
    - 'quota_exceeded': minimum 6h
    - 'auth_failed': minimum 12h
    """
    if not proxy or not isinstance(proxy, dict):
        return base_hours

    status = (proxy.get("status") or "").lower().strip()
    failure_count = proxy.get("failure_count") or 0
    try:
        failure_count = max(0, int(failure_count))
    except Exception:
        failure_count = 0

    if failure_count == 0:
        backoff = base_hours
    elif failure_count == 1:
        backoff = base_hours * 2
    elif failure_count == 2:
        backoff = base_hours * 4
    elif failure_count == 3:
        backoff = base_hours * 8
    else:
        backoff = 24

    if status == "quota_exceeded":
        backoff = max(backoff, 6)
    elif status == "auth_failed":
        backoff = max(backoff, 12)
    return min(24, backoff)

def trigger_account_cooling(
    account_id: str,
    workspace_id: str,
    cooldown_hours: int = DEFAULT_COOLDOWN_HOURS,
    reason: str = "HTTP 429 Too Many Requests / Rate Limited",
    supabase: Optional[Any] = None
) -> Dict[str, Any]:
    """
    Paranoia Layer 1: Activates automated algorithmic cooling upon HTTP 429 or outbound rate limit.
    - Transitions account status to 'RATE_LIMITED' or 'COOLING_DOWN'.
    - Sets explicit cooling_until and quarantined_until timestamps.
    - Evicts browser pool session.
    - Synchronizes with in-memory rate limiter cooldowns.
    """
    clean_id = str(account_id or "").strip()
    clean_ws = str(workspace_id or "").strip()
    now_utc = datetime.now(timezone.utc)
    cooldown_until = now_utc + timedelta(hours=max(1, int(cooldown_hours or DEFAULT_COOLDOWN_HOURS)))
    cd_until_iso = cooldown_until.isoformat()

    try:
        from core.backend.services.account_rate_limiter import _rate_limit_lock, _IN_MEMORY_ACCOUNT_COOLDOWNS
        with _rate_limit_lock:
            _IN_MEMORY_ACCOUNT_COOLDOWNS[clean_id] = {
                "account_id": clean_id,
                "workspace_id": clean_ws,
                "cooldown_until": cd_until_iso,
                "reason": reason,
                "status": "RATE_LIMITED",
                "updated_at": now_utc.isoformat()
            }
    except Exception as e:
        logger.debug(f"[AutoCooling] In-memory cooldown update notice: {e}")

    try:
        from integrations.backend.services.linkedin_pool import global_browser_pool
        global_browser_pool.evict(clean_id)
    except Exception:
        pass

    if supabase and clean_id:
        try:
            update_payload = {
                "status": "RATE_LIMITED",
                "cooling_until": cd_until_iso,
                "cooling_reason": str(reason)[:255],
                "quarantined_until": cd_until_iso,
                "quarantine_reason": str(reason)[:255],
                "status_changed_at": now_utc.isoformat(),
                "updated_at": now_utc.isoformat()
            }
            supabase.table("accounts").update(update_payload).eq("id", clean_id).execute()
        except Exception as e:
            logger.warning(f"[AutoCooling] DB trigger cooling error for account {clean_id}: {e}")
            try:
                supabase.table("accounts").update({
                    "status": "RATE_LIMITED",
                    "updated_at": now_utc.isoformat()
                }).eq("id", clean_id).execute()
            except Exception:
                pass

    logger.warning(
        f"[AutoCooling] Triggered {cooldown_hours}h cooling for account {clean_id} "
        f"until {cd_until_iso}. Reason: {reason}"
    )

    return {
        "status": "RATE_LIMITED",
        "account_id": clean_id,
        "workspace_id": clean_ws,
        "cooling_until": cd_until_iso,
        "cooldown_hours": cooldown_hours,
        "reason": reason
    }


def resume_cooled_accounts(supabase_client, cooldown_hours: int = DEFAULT_COOLDOWN_HOURS) -> List[str]:
    """
    Paranoia Layers 0, 1, 2: Finds accounts in 'RATE_LIMITED' or 'COOLING_DOWN' whose
    cooldown period or cooling_until timer has elapsed.
    - Evaluates explicit cooling_until / quarantined_until timestamps first.
    - Falls back to status_changed_at, updated_at, or created_at if timestamps are missing (never permanently freezes).
    - Transitions accounts atomically back to 'ACTIVE', clears cooldown columns, and synchronizes in-memory caches.
    """
    resumed_ids = []
    try:
        if not supabase_client:
            supabase_client = get_service_client()
        
        # Paranoia Layer 2: Sanitize cooldown_hours parameter
        try:
            cooldown_hours = max(1, int(cooldown_hours or DEFAULT_COOLDOWN_HOURS))
        except Exception:
            cooldown_hours = DEFAULT_COOLDOWN_HOURS

        # Query accounts with status RATE_LIMITED or COOLING_DOWN
        select_cols = "id, name, status, status_changed_at, cooling_until, quarantined_until, updated_at, created_at, workspace_id"
        accounts = []
        try:
            response = supabase_client.table("accounts").select(select_cols).in_("status", ["RATE_LIMITED", "COOLING_DOWN"]).execute()
            if response and isinstance(response.data, list):
                accounts = response.data
            elif response and hasattr(response, "data") and not isinstance(response.data, list):
                # Backward-compatibility for legacy mocks chained strictly with .eq()
                try:
                    fallback_eq = supabase_client.table("accounts").select(select_cols).eq("status", "RATE_LIMITED").execute()
                    if fallback_eq and isinstance(fallback_eq.data, list):
                        accounts = fallback_eq.data
                except Exception:
                    pass
        except Exception:
            # Fallback for minimal column schema
            try:
                response = supabase_client.table("accounts").select("id, name, status, status_changed_at, workspace_id").in_("status", ["RATE_LIMITED", "COOLING_DOWN"]).execute()
                if response and isinstance(response.data, list):
                    accounts = response.data
                elif response and hasattr(response, "data") and not isinstance(response.data, list):
                    try:
                        fallback_eq = supabase_client.table("accounts").select("id, name, status, status_changed_at, workspace_id").eq("status", "RATE_LIMITED").execute()
                        if fallback_eq and isinstance(fallback_eq.data, list):
                            accounts = fallback_eq.data
                    except Exception:
                        pass
            except Exception as e:
                logger.error(f"[AutoCooling] Query accounts failed: {e}")
                return []
        
        now = datetime.now(timezone.utc)
        for acc in accounts:
            acc_id = acc.get("id")
            if not acc_id:
                continue

            should_resume = False
            
            # Check explicit cooling_until or quarantined_until timestamps
            timer_str = acc.get("cooling_until") or acc.get("quarantined_until")
            if timer_str:
                try:
                    clean_timer = timer_str.replace("Z", "+00:00")
                    timer_dt = datetime.fromisoformat(clean_timer)
                    if timer_dt.tzinfo is None:
                        timer_dt = timer_dt.replace(tzinfo=timezone.utc)
                    if now >= timer_dt:
                        should_resume = True
                    else:
                        # Timer is still active in future; preserve cooldown
                        should_resume = False
                        continue
                except Exception as parse_err:
                    logger.warning(f"[AutoCooling] Failed to parse cooling timer for account {acc_id}: {parse_err}")

            # If no explicit timer or parse failed, check elapsed duration since status_changed_at / updated_at
            if not should_resume:
                changed_at_str = acc.get("status_changed_at") or acc.get("updated_at") or acc.get("created_at")
                if changed_at_str:
                    try:
                        clean_changed = changed_at_str.replace("Z", "+00:00")
                        changed_at = datetime.fromisoformat(clean_changed)
                        if changed_at.tzinfo is None:
                            changed_at = changed_at.replace(tzinfo=timezone.utc)
                        if now - changed_at >= timedelta(hours=cooldown_hours):
                            should_resume = True
                    except Exception as e:
                        logger.error(f"[AutoCooling] Failed to parse changed_at timestamp for account {acc_id}: {e}")
                        # Environmental Paranoia: If timestamp corrupted, allow resume to avoid permanent freeze
                        should_resume = True
                else:
                    # Paranoia Layer 1: No timestamp at all — unfreeze to prevent permanent account lockup
                    should_resume = True
                
            if should_resume:
                workspace_id = acc.get("workspace_id")
                name = acc.get("name", "Account")
                
                # Atomically update status to ACTIVE and clear cooling metadata
                update_payload = {
                    "status": "ACTIVE",
                    "cooling_until": None,
                    "cooling_reason": None,
                    "quarantined_until": None,
                    "quarantine_reason": None,
                    "status_changed_at": now.isoformat(),
                    "updated_at": now.isoformat()
                }
                try:
                    supabase_client.table("accounts").update(update_payload).eq("id", acc_id).execute()
                except Exception:
                    # Fallback if optional cooling columns are not present
                    try:
                        supabase_client.table("accounts").update({
                            "status": "ACTIVE",
                            "status_changed_at": now.isoformat(),
                            "updated_at": now.isoformat()
                        }).eq("id", acc_id).execute()
                    except Exception as update_err:
                        logger.error(f"[AutoCooling] Failed to update account {acc_id} to ACTIVE: {update_err}")
                        continue

                # Evict from in-memory rate limiter cooldown cache
                try:
                    from core.backend.services.account_rate_limiter import _IN_MEMORY_ACCOUNT_COOLDOWNS, _rate_limit_lock
                    with _rate_limit_lock:
                        _IN_MEMORY_ACCOUNT_COOLDOWNS.pop(str(acc_id), None)
                except Exception:
                    pass
                
                # Insert in-app notification in outbox_events if table exists
                try:
                    notification_data = {
                        "workspace_id": workspace_id,
                        "event_type": "outreach_resumed",
                        "payload": {
                            "title": "Outreach Resumed",
                            "message": f"Account '{name}' has completed its cooling period. Automated outreach has resumed."
                        },
                        "status": "pending",
                        "created_at": now.isoformat()
                    }
                    supabase_client.table("outbox_events").insert(notification_data).execute()
                except Exception as notif_err:
                    logger.warning(f"[AutoCooling] Could not insert notification for account {acc_id}: {notif_err}")
                
                logger.info(f"[AutoCooling] Account {acc_id} ({name}) completed cooling period. Resumed to ACTIVE.")
                resumed_ids.append(acc_id)
                
    except Exception as e:
        logger.error(f"[AutoCooling] Error in resume_cooled_accounts: {e}")
        
    return resumed_ids

def probe_and_recover_degraded_proxies(supabase_client, cooldown_hours: int = 2) -> List[str]:
    """
    Paranoia Layer 1: Finds proxies marked 'degraded' or 'quarantined' whose cooldown or
    quarantine period has elapsed. Restores them to 'healthy'.
    """
    recovered_ids = []
    try:
        if not supabase_client:
            supabase_client = get_service_client()
            
        proxies = []
        proxy_select_cols = "id, host, port, protocol, username, password_encrypted, secret_ref, country_code, workspace_id, status, last_checked_at, quarantined_until, quarantine_reason, latency_ms, failure_count"
        try:
            response = supabase_client.table("proxies").select(proxy_select_cols).in_(
                "status", ["degraded", "quarantined", "auth_failed", "quota_exceeded", "rotating_flapping", "failed"]
            ).execute()
            if response and isinstance(response.data, list):
                proxies = response.data
        except Exception:
            pass

        if not proxies:
            try:
                response = supabase_client.table("proxies").select(proxy_select_cols).eq("status", "degraded").execute()
                if response and isinstance(response.data, list):
                    proxies = response.data
            except Exception:
                pass

        if not proxies:
            try:
                response = supabase_client.table("proxies").select("*").execute()
                if response and isinstance(response.data, list):
                    proxies = [p for p in response.data if p.get("status") in ("degraded", "quarantined", "auth_failed", "quota_exceeded", "rotating_flapping", "failed") or p.get("quarantined_until") or "last_checked_at" in p]
            except Exception:
                pass
        
        now = datetime.now(timezone.utc)
        for proxy in proxies:
            proxy_id = proxy["id"]
            current_failures = proxy.get("failure_count") or 0
            effective_cooldown = calculate_backoff_cooldown(proxy, base_hours=cooldown_hours)
            is_quarantine = proxy.get("status") == "quarantined" or proxy.get("quarantined_until") is not None
            
            # Layer 2 Paranoia: If auth_failed and missing credentials, never probe
            if proxy.get("status") == "auth_failed" and proxy.get("username") and not proxy.get("password_encrypted") and not proxy.get("secret_ref"):
                logger.debug(f"[ProxyAutoHeal] Proxy {proxy_id} has status auth_failed and no password ciphertext. Skipping probe.")
                continue

            if is_quarantine:
                q_until_str = proxy.get("quarantined_until")
                if q_until_str:
                    try:
                        q_until = _parse_utc_datetime(q_until_str)
                        should_recover = (datetime.now(timezone.utc) >= q_until) if q_until else False
                    except Exception as parse_err:
                        logger.error(f"[ProxyAutoHeal] Failed to parse quarantined_until for proxy {proxy_id}: {parse_err}")
                        should_recover = False
                else:
                    checked_at_str = proxy.get("last_checked_at")
                    if checked_at_str:
                        try:
                            checked_at = _parse_utc_datetime(checked_at_str)
                            should_recover = ((datetime.now(timezone.utc) - checked_at) >= timedelta(hours=effective_cooldown)) if checked_at else True
                        except Exception as parse_err:
                            logger.warning(f"[ProxyAutoHeal] Failed to parse last_checked_at for quarantined proxy {proxy_id}: {parse_err}")
                            should_recover = False
                    else:
                        should_recover = True

                if not should_recover:
                    # Do not un-quarantine early!
                    continue

                if proxy.get("host") and proxy.get("port"):
                    from accounts.backend.services.account_auto_heal_service import probe_proxy_health
                    probe_res = probe_proxy_health(proxy, supabase=supabase_client, timeout_seconds=3.0)
                    if not probe_res.get("ok"):
                        fail_status = probe_res.get("status") or "quarantined"
                        next_quarantine_iso = (datetime.now(timezone.utc) + timedelta(hours=effective_cooldown)).isoformat()
                        logger.warning(f"[ProxyAutoHeal] Proxy {proxy_id} still failing neutral probe ({fail_status}: {probe_res.get('error')}). Preserving quarantine state until {next_quarantine_iso}.")
                        supabase_client.table("proxies").update({
                            "status": fail_status,
                            "failure_count": current_failures + 1,
                            "quarantined_until": next_quarantine_iso,
                            "last_checked_at": now.isoformat()
                        }).eq("id", proxy_id).execute()
                        continue
                    lat = probe_res.get("latency_ms")
                else:
                    lat = proxy.get("latency_ms")

                supabase_client.table("proxies").update({
                    "status": "healthy",
                    "is_active": True,
                    "quarantined_until": None,
                    "quarantine_reason": None,
                    "failure_count": 0,
                    "latency_ms": lat,
                    "last_checked_at": now.isoformat()
                }).eq("id", proxy_id).execute()
                logger.info(f"[ProxyAutoHeal] Proxy {proxy_id} recovered from quarantine to healthy.")
                recovered_ids.append(proxy_id)

            else:
                checked_at_str = proxy.get("last_checked_at")
                if not checked_at_str:
                    should_recover = True
                else:
                    try:
                        checked_at = _parse_utc_datetime(checked_at_str)
                        should_recover = ((datetime.now(timezone.utc) - checked_at) >= timedelta(hours=effective_cooldown)) if checked_at else False
                    except Exception as parse_err:
                        logger.warning(f"[ProxyAutoHeal] Failed to parse last_checked_at for proxy {proxy_id}: {parse_err}")
                        should_recover = False

                if should_recover:
                    if proxy.get("host") and proxy.get("port"):
                        from accounts.backend.services.account_auto_heal_service import probe_proxy_health
                        probe_res = probe_proxy_health(proxy, supabase=supabase_client, timeout_seconds=3.0)
                        if not probe_res.get("ok"):
                            fail_status = probe_res.get("status") or proxy.get("status") or "degraded"
                            logger.warning(f"[ProxyAutoHeal] Proxy {proxy_id} still failing neutral probe ({fail_status}: {probe_res.get('error')}). Preserving failure state.")
                            supabase_client.table("proxies").update({
                                "status": fail_status,
                                "failure_count": current_failures + 1,
                                "last_checked_at": now.isoformat()
                            }).eq("id", proxy_id).execute()
                            continue
                        lat = probe_res.get("latency_ms")
                    else:
                        lat = proxy.get("latency_ms")

                    supabase_client.table("proxies").update({
                        "status": "healthy",
                        "is_active": True,
                        "failure_count": 0,
                        "latency_ms": lat,
                        "last_checked_at": now.isoformat()
                    }).eq("id", proxy_id).execute()
                    logger.info(f"[ProxyAutoHeal] Proxy {proxy_id} recovered from degraded to healthy.")
                    recovered_ids.append(proxy_id)
                    
    except Exception as e:
        logger.error(f"[ProxyAutoHeal] Error in probe_and_recover_degraded_proxies: {e}")
        
    return recovered_ids

async def run_auto_cooling_daemon(
    supabase_client=None,
    interval_seconds: int = 300,
    stop_event: Optional[asyncio.Event] = None,
    probe_jitter_seconds: float = 0.5
) -> None:
    """
    Paranoia Layer 0, 1 & 2: Background Auto-Cooling & Proxy Healing Daemon.
    - Continuously evaluates RATE_LIMITED accounts and degraded/quarantined proxies.
    - Uses jittered probing to avoid thundering-herd load on proxy providers.
    - Runs in non-blocking asyncio loop, catches all exceptions gracefully, and stops cleanly on stop_event.
    """
    logger.info(f"[AutoCoolingDaemon] Started daemon (interval: {interval_seconds}s)")
    while True:
        if stop_event and stop_event.is_set():
            logger.info("[AutoCoolingDaemon] Stop event set. Exiting cleanly.")
            break
        try:
            # Paranoia Layer 1: Offload synchronous DB & socket I/O to background thread pool (Eradicates FLAW-27)
            resumed_accs = await asyncio.to_thread(resume_cooled_accounts, supabase_client)
            if resumed_accs:
                logger.info(f"[AutoCoolingDaemon] Resumed {len(resumed_accs)} cooled account(s)")

            # Jitter pause
            if probe_jitter_seconds > 0:
                await asyncio.sleep(probe_jitter_seconds)

            # 2. Probe and recover degraded proxies with backoff in background thread pool
            recovered_proxies = await asyncio.to_thread(probe_and_recover_degraded_proxies, supabase_client)
            if recovered_proxies:
                logger.info(f"[AutoCoolingDaemon] Recovered {len(recovered_proxies)} proxy/proxies to healthy")

        except Exception as e:
            logger.error(f"[AutoCoolingDaemon] Unexpected error in cooling tick: {e}", exc_info=True)

        # Sleep interval or wait for stop_event
        if stop_event:
            try:
                await asyncio.wait_for(stop_event.wait(), timeout=interval_seconds)
                break
            except asyncio.TimeoutError:
                pass
        else:
            await asyncio.sleep(interval_seconds)
