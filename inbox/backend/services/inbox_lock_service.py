"""
inbox_lock_service.py - Thread Reply Concurrency Lock & Lease Management.
Hardened under the Three-Layer Logic Architecture (Paranoia Framework).

Supports distributed Redis locks (SET NX PX + atomic Lua compare-and-delete)
when REDIS_URL is configured, with a thread-safe in-memory fallback for single-node dev.
"""

import os
import time
import logging
import threading
from typing import Tuple, Optional, Dict, Any

logger = logging.getLogger(__name__)

# In-memory fallback storage: (workspace_id, thread_key) -> { "operator_id": str, "expires_at": float, "acquired_at": float }
_REPLY_LEASES: Dict[Tuple[str, str], Dict[str, Any]] = {}
_LEASES_LOCK = threading.Lock()

_redis_client = None
_redis_checked = False
_redis_last_attempt_ts = 0.0
_REDIS_RETRY_COOLDOWN_SECONDS = 30.0

DEFAULT_LEASE_TTL_SECONDS = 15
MIN_LEASE_TTL_SECONDS = 5
MAX_LEASE_TTL_SECONDS = 60

_LUA_RELEASE = """
if redis.call("get", KEYS[1]) == ARGV[1] then
    return redis.call("del", KEYS[1])
else
    return 0
end
"""


def _get_redis():
    global _redis_client, _redis_checked, _redis_last_attempt_ts
    now = time.time()
    if not _redis_checked or (_redis_client is None and (now - _redis_last_attempt_ts) >= _REDIS_RETRY_COOLDOWN_SECONDS):
        _redis_checked = True
        _redis_last_attempt_ts = now
        redis_url = os.getenv("REDIS_URL")
        if redis_url:
            try:
                import redis
                client = redis.Redis.from_url(redis_url, decode_responses=True, socket_timeout=2.0)
                client.ping()
                _redis_client = client
            except Exception as exc:
                logger.warning(f"[InboxLock] Redis unavailable, falling back to in-memory lock: {exc}")
                _redis_client = None
    return _redis_client


def _normalize_key(workspace_id: str, thread_key: str) -> Tuple[str, str]:
    return (str(workspace_id or "").strip(), str(thread_key or "").strip().lower())


def _redis_key(workspace_id: str, thread_key: str) -> str:
    ws, tk = _normalize_key(workspace_id, thread_key)
    return f"lock:inbox:reply:{ws}:{tk}"


def _prune_expired_leases_locked(now: float) -> int:
    expired_keys = [k for k, v in _REPLY_LEASES.items() if now >= v["expires_at"]]
    for k in expired_keys:
        del _REPLY_LEASES[k]
    return len(expired_keys)


def acquire_thread_reply_lease(
    workspace_id: str,
    thread_key: str,
    operator_id: str,
    ttl_seconds: int = DEFAULT_LEASE_TTL_SECONDS,
) -> Tuple[bool, Optional[str], float]:
    if not workspace_id or not thread_key or not operator_id:
        return (False, "invalid_arguments", 0.0)

    op_clean = str(operator_id).strip()
    ttl = max(MIN_LEASE_TTL_SECONDS, min(MAX_LEASE_TTL_SECONDS, int(ttl_seconds)))

    r = _get_redis()
    if r is not None:
        rkey = _redis_key(workspace_id, thread_key)
        try:
            acquired = r.set(rkey, op_clean, nx=True, ex=ttl)
            if acquired:
                return (True, op_clean, float(ttl))
            owner = r.get(rkey)
            if owner == op_clean:
                r.expire(rkey, ttl)
                return (True, op_clean, float(ttl))
            rem = max(0.1, float(r.ttl(rkey) or 1))
            return (False, owner, rem)
        except Exception as exc:
            logger.warning(f"[InboxLock] Redis acquire error, falling back to local lock: {exc}")

    key = _normalize_key(workspace_id, thread_key)
    now = time.time()
    with _LEASES_LOCK:
        _prune_expired_leases_locked(now)
        current = _REPLY_LEASES.get(key)
        if current:
            if current["operator_id"] == op_clean:
                current["expires_at"] = now + ttl
                return (True, op_clean, float(ttl))
            remaining = max(0.1, round(current["expires_at"] - now, 1))
            return (False, current["operator_id"], remaining)

        _REPLY_LEASES[key] = {
            "operator_id": op_clean,
            "expires_at": now + ttl,
            "acquired_at": now,
        }
        return (True, op_clean, float(ttl))


def release_thread_reply_lease(
    workspace_id: str,
    thread_key: str,
    operator_id: str,
    force: bool = False,
) -> bool:
    if not workspace_id or not thread_key:
        return False

    op_clean = str(operator_id or "").strip()

    r = _get_redis()
    if r is not None:
        rkey = _redis_key(workspace_id, thread_key)
        try:
            if force:
                r.delete(rkey)
                return True
            res = r.eval(_LUA_RELEASE, 1, rkey, op_clean)
            return bool(res) or (r.get(rkey) is None)
        except Exception as exc:
            logger.warning(f"[InboxLock] Redis release error: {exc}")
            return False

    key = _normalize_key(workspace_id, thread_key)
    with _LEASES_LOCK:
        current = _REPLY_LEASES.get(key)
        if not current:
            return True
        if force or current["operator_id"] == op_clean:
            del _REPLY_LEASES[key]
            return True
        return False


def is_thread_reply_locked(
    workspace_id: str,
    thread_key: str,
) -> Tuple[bool, Optional[str], float]:
    if not workspace_id or not thread_key:
        return (False, None, 0.0)

    r = _get_redis()
    if r is not None:
        rkey = _redis_key(workspace_id, thread_key)
        try:
            owner = r.get(rkey)
            if not owner:
                return (False, None, 0.0)
            rem = max(0.1, float(r.ttl(rkey) or 1))
            return (True, owner, rem)
        except Exception as exc:
            logger.warning(f"[InboxLock] Redis status check error: {exc}")

    key = _normalize_key(workspace_id, thread_key)
    now = time.time()
    with _LEASES_LOCK:
        current = _REPLY_LEASES.get(key)
        if not current:
            return (False, None, 0.0)
        if now >= current["expires_at"]:
            del _REPLY_LEASES[key]
            return (False, None, 0.0)
        remaining = max(0.1, round(current["expires_at"] - now, 1))
        return (True, current["operator_id"], remaining)


def clear_all_reply_leases() -> None:
    with _LEASES_LOCK:
        _REPLY_LEASES.clear()
