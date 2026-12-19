"""
rate_limit.py
Multi-Tenant Rate Limiting & Sliding Window Burst Protection (Step 24).
Provides thread-safe in-memory sliding window rate limiting, identity resolvers,
tier-aware capacity multipliers, memory leak defense, and 100% backward compatibility
for token-bucket rate limiters.
"""

import os
import time
import ipaddress
import threading
from collections import deque, OrderedDict
from typing import Callable, Optional, Tuple, Dict, Any
from fastapi import Request, HTTPException, Depends
from supabase import Client
from core.backend.api.auth_dep import get_service_client
import logging

logger = logging.getLogger(__name__)


_REDIS_SLIDING_WINDOW_LUA = """
local key = KEYS[1]
local now = tonumber(ARGV[1])
local window_start = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local cost = tonumber(ARGV[4])
local ttl_ms = tonumber(ARGV[5])
local member_prefix = ARGV[6]

redis.call('ZREMRANGEBYSCORE', key, '-inf', window_start)
local current = redis.call('ZCARD', key)
if current + cost > limit then
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local oldest_ts = now
  if oldest and #oldest >= 2 then
    oldest_ts = tonumber(oldest[2])
  end
  return {0, current, oldest_ts}
end
for i = 1, cost do
  redis.call('ZADD', key, now, member_prefix .. ':' .. tostring(i))
end
redis.call('PEXPIRE', key, ttl_ms)
return {1, current + cost, now}
"""


class SlidingWindowRateLimiter:
    """
    Distributed Redis-backed sliding window rate limiter (when REDIS_URL is set)
    with automatic thread-safe in-memory LRU fallback (max 25,000 buckets).
    """
    def __init__(self, max_buckets: int = 25000):
        self.max_buckets = max_buckets
        self.lock = threading.Lock()
        # key -> deque of timestamps
        self.windows: OrderedDict[str, deque] = OrderedDict()
        # key -> (tokens, last_refill_ts) for fallback quota enforcement
        self.token_buckets: OrderedDict[str, Tuple[float, float]] = OrderedDict()
        self.last_reap = time.time()
        self._redis_client = None
        self._redis_init_attempted = False

    def consume_token_bucket(self, key: str, cost: int, capacity: int, refill_rate: float) -> bool:
        """Thread-safe in-memory token bucket fallback when DB quota RPC is absent."""
        now = time.time()
        with self.lock:
            while len(self.token_buckets) > self.max_buckets:
                self.token_buckets.popitem(last=False)
            if key in self.token_buckets:
                tokens, last_ts = self.token_buckets[key]
                elapsed = max(0.0, now - last_ts)
                tokens = min(float(capacity), tokens + elapsed * refill_rate)
                self.token_buckets.move_to_end(key)
            else:
                tokens = float(capacity)
            if tokens < cost:
                self.token_buckets[key] = (tokens, now)
                return False
            self.token_buckets[key] = (tokens - cost, now)
            return True

    def _get_redis(self):
        if os.environ.get("PYTEST_CURRENT_TEST"):
            return None
        if self._redis_init_attempted:
            return self._redis_client
        redis_url = (os.environ.get("REDIS_URL") or "").strip()
        if not redis_url:
            self._redis_init_attempted = True
            return None
        with self.lock:
            if not self._redis_init_attempted:
                self._redis_init_attempted = True
                try:
                    import redis
                    self._redis_client = redis.Redis.from_url(
                        redis_url,
                        socket_connect_timeout=1.0,
                        socket_timeout=1.0,
                        decode_responses=True,
                    )
                except Exception as exc:
                    logger.warning(f"[RateLimit] Redis init failed, using in-memory fallback: {exc}")
                    self._redis_client = None
        return self._redis_client

    def check_redis(self, limiter_key: str, now: float, window_seconds: int, limit: int, cost: int) -> Optional[Tuple[bool, float]]:
        """Returns (allowed, oldest_ts) if Redis handled the check, or None to fall back to in-memory."""
        client = self._get_redis()
        if client is None:
            return None
        try:
            import uuid as _uuid
            res = client.eval(
                _REDIS_SLIDING_WINDOW_LUA,
                1,
                f"elein:rl:{limiter_key}",
                str(now),
                str(now - window_seconds),
                str(limit),
                str(cost),
                str((window_seconds + 5) * 1000),
                _uuid.uuid4().hex,
            )
            if isinstance(res, (list, tuple)) and len(res) >= 3:
                return (int(res[0]) == 1, float(res[2]))
        except Exception as exc:
            logger.debug(f"[RateLimit] Redis check error, falling back to in-memory: {exc}")
        return None

def _parse_ip(raw: str) -> Optional[str]:
    candidate = (raw or "").strip()
    if not candidate:
        return None
    if candidate.startswith("[") and "]" in candidate:
        clean_ip = candidate[1:candidate.index("]")]
    elif candidate.count(":") == 1 and "." in candidate:
        # IPv4:port format (leave unbracketed IPv6 intact)
        clean_ip = candidate.split(":", 1)[0]
    else:
        clean_ip = candidate
    try:
        return str(ipaddress.ip_address(clean_ip))
    except ValueError:
        return None

_TRUSTED_PROXY_NETWORKS = (
    ipaddress.ip_network("10.0.0.0/8"),
    ipaddress.ip_network("172.16.0.0/12"),
    ipaddress.ip_network("192.168.0.0/16"),
    ipaddress.ip_network("100.64.0.0/10"),
    ipaddress.ip_network("127.0.0.0/8"),
    ipaddress.ip_network("169.254.0.0/16"),
    ipaddress.ip_network("::1/128"),
    ipaddress.ip_network("fc00::/7"),
    ipaddress.ip_network("fe80::/10"),
)

def _iter_explicit_trusted_proxy_networks():
    raw_cidrs = (os.environ.get("TRUSTED_PROXY_CIDRS") or "").strip()
    if not raw_cidrs:
        return
    for cidr in raw_cidrs.split(","):
        c = cidr.strip()
        if not c:
            continue
        try:
            yield ipaddress.ip_network(c, strict=False)
        except ValueError:
            continue

def _is_trusted_proxy_peer(peer_ip: Optional[str]) -> bool:
    if not peer_ip:
        return False
    try:
        ip_obj = ipaddress.ip_address(peer_ip)
        return any(ip_obj in net for net in _TRUSTED_PROXY_NETWORKS) or any(
            ip_obj in net for net in _iter_explicit_trusted_proxy_networks()
        )
    except ValueError:
        return False


def _is_explicit_trusted_cf_peer(peer_ip: Optional[str]) -> bool:
    """Only trust CF-Connecting-IP when peer_ip matches explicitly configured TRUSTED_PROXY_CIDRS."""
    if not peer_ip:
        return False
    try:
        ip_obj = ipaddress.ip_address(peer_ip)
        return any(ip_obj in net for net in _iter_explicit_trusted_proxy_networks())
    except ValueError:
        return False


def get_client_ip(request: Request) -> str:
    """
    Resolves client IP with spoofing defense.
    Only trusts forwarded headers when the direct peer is a private/reverse-proxy hop,
    and picks the right-most untrusted hop from X-Forwarded-For to prevent client header forgery.
    CF-Connecting-IP is only trusted when peer_ip is explicitly allowlisted via TRUSTED_PROXY_CIDRS.
    """
    peer_ip = _parse_ip(request.client.host) if (request.client and request.client.host) else None
    trust_proxy_headers = _is_trusted_proxy_peer(peer_ip) or os.environ.get("TRUST_PROXY_HEADERS", "").lower() in ("1", "true", "yes")

    if trust_proxy_headers:
        if os.environ.get("TRUST_CLOUDFLARE_HEADERS", "").lower() in ("1", "true", "yes") and _is_explicit_trusted_cf_peer(peer_ip):
            cf_ip = _parse_ip(request.headers.get("CF-Connecting-IP") or request.headers.get("cf-connecting-ip") or "")
            if cf_ip:
                return cf_ip

        fwd_for = request.headers.get("X-Forwarded-For") or request.headers.get("x-forwarded-for") or ""
        if fwd_for:
            parts = [_parse_ip(p) for p in fwd_for.split(",")]
            valid_parts = [p for p in parts if p]
            for candidate in reversed(valid_parts):
                if not _is_trusted_proxy_peer(candidate):
                    return candidate
            if valid_parts:
                return valid_parts[-1]

        real_ip = _parse_ip(request.headers.get("X-Real-IP") or request.headers.get("x-real-ip") or "")
        if real_ip:
            return real_ip

    return peer_ip or "127.0.0.1"


def get_client_workspace(request: Request) -> Optional[str]:
    """
    Resolves ONLY server-verified workspace ID from request.state.workspace_id.
    Never trusts unauthenticated X-Workspace-ID headers, query params, or path params
    to prevent attacker bucket spoofing and 10x tier-multiplier bypasses.
    """
    state = getattr(request, "state", None)
    if state is None:
        return None
    ws_id = getattr(state, "workspace_id", None)
    if isinstance(ws_id, str):
        cleaned = ws_id.strip()
        if cleaned and cleaned.lower() not in ("undefined", "null", "none"):
            return cleaned
    return None


def _get_optional_service_client() -> Optional[Client]:
    """Safely acquires service client when configured, returning None instead of breaking IP rate limits."""
    try:
        return get_service_client()
    except Exception:
        return None


def get_client_user(request: Request) -> Optional[str]:
    """
    Resolves verified user ID or API key ID from request.state.
    """
    state = getattr(request, "state", None)
    if state is None:
        return None
    user_id = getattr(state, "user_id", None)
    if isinstance(user_id, str) and user_id.strip():
        return user_id.strip()

    api_key_id = getattr(state, "api_key_id", None)
    if isinstance(api_key_id, str) and api_key_id.strip():
        return api_key_id.strip()

    return None


# Global singleton limiter instance
_global_limiter = SlidingWindowRateLimiter()


def sliding_window_rate_limit(
    max_requests: int = 60,
    window_seconds: int = 60,
    scope: str = "auto",  # "auto", "workspace", "ip", "user", "api_key"
    cost: int = 1,
    tier_aware: bool = True
) -> Callable:
    """
    Dependency to enforce sliding window rate limiting with burst protection,
    tier-aware multipliers, internal healthcheck/localhost bypass, and memory leak defense.
    """
    safe_max = max(1, int(max_requests))
    safe_window = max(1, int(window_seconds))
    safe_cost = max(1, int(cost))

    def _limiter_dep(
        request: Request,
        supabase: Optional[Client] = Depends(_get_optional_service_client)
    ):
        # Layer 2: Internal healthcheck & localhost whitelist bypass (disabled in production to prevent header bypass)
        client_ip = get_client_ip(request)
        env_val = (os.environ.get("ENVIRONMENT") or os.environ.get("ENV") or os.environ.get("APP_ENV") or "production").strip().lower()
        is_prod = env_val in ("production", "prod")
        if not is_prod and client_ip in ("127.0.0.1", "::1", "localhost"):
            return True

        path = request.url.path.lower()
        bypass_paths = ("/health", "/ready", "/api/health", "/metrics", "/api/system/health")
        if any(path.startswith(bp) for bp in bypass_paths):
            return True

        # Resolve identity based on scope
        workspace_id = get_client_workspace(request)
        user_id = get_client_user(request)
        api_key_id = getattr(request.state, "api_key_id", None)

        key_prefix = "ip"
        key_id = client_ip

        if scope == "workspace" or (scope == "auto" and workspace_id):
            if workspace_id:
                key_prefix = "ws"
                key_id = workspace_id
        elif scope == "user" or (scope == "auto" and user_id and not workspace_id):
            if user_id:
                key_prefix = "usr"
                key_id = user_id
        elif scope == "api_key" or (scope == "auto" and api_key_id):
            if api_key_id:
                key_prefix = "key"
                key_id = str(api_key_id)

        limiter_key = f"{key_prefix}:{key_id}:{window_seconds}"

        # Tier-aware capacity multiplication (only when workspace_id is server-verified)
        effective_max = safe_max
        if tier_aware and workspace_id and supabase is not None:
            try:
                from core.backend.services.credit_service import normalize_tier
                ws_res = supabase.table("workspaces").select("tier").eq("id", workspace_id).execute()
                if ws_res.data:
                    tier = normalize_tier(ws_res.data[0].get("tier") or "FREE")
                    if tier == "PRO":
                        effective_max = safe_max * 3
                    elif tier in ("ENTERPRISE", "AGENCY"):
                        effective_max = safe_max * 10
            except Exception as tier_err:
                logger.debug(f"Could not fetch workspace tier for rate limit multiplier: {tier_err}")

        now = time.time()
        window_start = now - safe_window

        # Distributed Redis fast-path when REDIS_URL is configured
        redis_res = _global_limiter.check_redis(limiter_key, now, safe_window, effective_max, safe_cost)
        if redis_res is not None:
            allowed, oldest_ts = redis_res
            if not allowed:
                retry_after = max(1, int(math_ceil((oldest_ts + safe_window) - now)))
                reset_epoch = int(now + safe_window)
                raise HTTPException(
                    status_code=429,
                    detail=f"Rate limit exceeded ({scope}). Limit is {effective_max} requests per {window_seconds}s. Please retry in {retry_after}s.",
                    headers={
                        "Retry-After": str(retry_after),
                        "X-RateLimit-Limit": str(effective_max),
                        "X-RateLimit-Remaining": "0",
                        "X-RateLimit-Reset": str(reset_epoch),
                        "X-RateLimit-Scope": scope
                    }
                )
            return True

        with _global_limiter.lock:
            # Memory leak defense: periodic reaping every 60s or when buckets > max_buckets
            if len(_global_limiter.windows) > _global_limiter.max_buckets or (now - _global_limiter.last_reap) > 60:
                expired_keys = []
                for k, dq in _global_limiter.windows.items():
                    while dq and dq[0] < now - 120:  # prune older than 2 mins
                        dq.popleft()
                    if not dq:
                        expired_keys.append(k)
                for k in expired_keys:
                    _global_limiter.windows.pop(k, None)
                _global_limiter.last_reap = now

                # If still over max_buckets, evict oldest LRU
                while len(_global_limiter.windows) > _global_limiter.max_buckets:
                    _global_limiter.windows.popitem(last=False)

            if limiter_key not in _global_limiter.windows:
                _global_limiter.windows[limiter_key] = deque()
            else:
                # Move to end for LRU tracking
                _global_limiter.windows.move_to_end(limiter_key)

            dq = _global_limiter.windows[limiter_key]

            # Prune timestamps outside current sliding window
            while dq and dq[0] <= window_start:
                dq.popleft()

            current_count = len(dq)
            remaining = max(0, effective_max - current_count)

            if current_count + safe_cost > effective_max:
                # Rate limit exceeded
                oldest_ts = dq[0] if dq else now
                retry_after = max(1, int(math_ceil((oldest_ts + safe_window) - now))) if dq else safe_window
                reset_epoch = int(now + safe_window)

                raise HTTPException(
                    status_code=429,
                    detail=f"Rate limit exceeded ({scope}). Limit is {effective_max} requests per {window_seconds}s. Please retry in {retry_after}s.",
                    headers={
                        "Retry-After": str(retry_after),
                        "X-RateLimit-Limit": str(effective_max),
                        "X-RateLimit-Remaining": "0",
                        "X-RateLimit-Reset": str(reset_epoch),
                        "X-RateLimit-Scope": scope
                    }
                )

            # Record request timestamp(s) based on cost
            for _ in range(safe_cost):
                dq.append(now)

            remaining = max(0, effective_max - len(dq))
            reset_epoch = int(now + safe_window)

        return True

    return _limiter_dep


def math_ceil(val: float) -> int:
    import math
    return math.ceil(val)


# ── Backward Compatibility: Legacy Token Bucket Rate Limiter ───────────────────
def rate_limit(cost: int = 1, capacity: int = 100, refill_rate_per_second: float = 1.0):
    """
    Legacy token-bucket rate limiter dependency for API keys (maintains 100% test compatibility).
    """
    def _rate_limit_dep(
        request: Request,
        supabase: Client = Depends(get_service_client)
    ):
        api_key_id = getattr(request.state, "api_key_id", None)
        if not api_key_id:
            return True
            
        safe_cost = max(1, int(cost))
        safe_capacity = max(1, int(capacity))
        safe_refill = max(0.01, float(refill_rate_per_second))

        try:
            res = supabase.rpc("consume_api_quota", {
                "p_key_id": api_key_id,
                "p_cost": safe_cost,
                "p_capacity": safe_capacity,
                "p_refill_rate_per_second": safe_refill
            }).execute()
            
            allowed = res.data
            if not allowed:
                raise HTTPException(
                    status_code=429, 
                    detail="Too Many Requests. API quota exhausted."
                )
            return True
        except Exception as e:
            if isinstance(e, HTTPException):
                raise
            err_str = str(e).lower()
            if "could not find the function" in err_str or "consume_api_quota" in err_str or "pgrst202" in err_str:
                logger.warning(f"consume_api_quota RPC not found in database; enforcing in-memory token bucket fallback: {e}")
                if not _global_limiter.consume_token_bucket(f"quota:{api_key_id}", safe_cost, safe_capacity, safe_refill):
                    raise HTTPException(
                        status_code=429,
                        detail="Too Many Requests. API quota exhausted.",
                    )
                return True
            raise HTTPException(status_code=503, detail="Service Unavailable. Rate limit check failed.")
            
    return _rate_limit_dep


# Dedicated limiters
enforce_ai_rate_limit = sliding_window_rate_limit(max_requests=30, window_seconds=60, scope="auto", tier_aware=True)
enforce_upload_rate_limit = sliding_window_rate_limit(max_requests=10, window_seconds=60, scope="workspace")
enforce_webhook_rate_limit = sliding_window_rate_limit(max_requests=120, window_seconds=60, scope="ip")
