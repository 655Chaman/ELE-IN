from dotenv import load_dotenv
load_dotenv()
import os
import uuid
import time
import hmac
import hashlib
import ipaddress
import logging
import threading
import asyncio
import httpx
from datetime import datetime, timezone
from typing import Optional, Dict, Tuple, Any, List, Set
from fastapi import Request, HTTPException, Depends
from supabase import create_client, Client, ClientOptions, create_async_client, AsyncClient, AsyncClientOptions

try:
    import jwt
    HAS_PYJWT = True
except ImportError:
    HAS_PYJWT = False

logger = logging.getLogger(__name__)

SUPABASE_URL = os.environ.get("SUPABASE_URL")
SUPABASE_KEY = os.environ.get("SUPABASE_KEY")
SUPABASE_JWT_SECRET = os.environ.get("SUPABASE_JWT_SECRET")

# Layer 2: Module-level check. Note that the application FAILS TO START if SUPABASE_JWT_SECRET is missing.
if not SUPABASE_JWT_SECRET:
    logger.critical("SECURITY FATAL: SUPABASE_JWT_SECRET is not configured.")
    if (os.environ.get("ENVIRONMENT") or os.environ.get("ENV") or os.environ.get("APP_ENV") or "").strip().lower() in ("production", "prod") and not os.environ.get("PYTEST_CURRENT_TEST"):
        raise RuntimeError("SECURITY FATAL: SUPABASE_JWT_SECRET must be configured in production.")

_jwks_client: Optional[Any] = None
_jwks_client_lock = threading.Lock()

def get_jwks_client():
    global _jwks_client
    if _jwks_client is None and HAS_PYJWT and SUPABASE_URL:
        with _jwks_client_lock:
            if _jwks_client is None:
                try:
                    jwks_url = f"{SUPABASE_URL.rstrip('/')}/auth/v1/.well-known/jwks.json"
                    _jwks_client = jwt.PyJWKClient(jwks_url, cache_keys=True, max_cached_keys=16)
                except Exception as e:
                    logger.warning(f"Could not initialize PyJWKClient: {e}")
    return _jwks_client


class SessionActivityTracker:
    """
    Three-Layer Paranoia Session Activity Tracker:
      - Layer 0: Tracks last active timestamp and device fingerprint for (workspace_id, user_id).
      - Layer 1: Automatically expires sessions when idle time exceeds workspace security policy timeout;
                 uses Redis when REDIS_URL is configured so state synchronizes across all replicas.
      - Layer 2: Blocks session hijacking when enforce_device_fingerprint is enabled if client User-Agent hash changes.
    """
    def __init__(self, max_entries: int = 10000):
        self._lock = threading.Lock()
        self._activity: Dict[str, Tuple[float, str]] = {}  # key -> (last_active_ts, fingerprint_hash)
        self._max_entries = max_entries
        self._redis_client = None
        self._redis_init_attempted = False

    def _get_redis(self):
        if os.environ.get("PYTEST_CURRENT_TEST"):
            return None
        if self._redis_init_attempted:
            return self._redis_client
        redis_url = (os.environ.get("REDIS_URL") or "").strip()
        if not redis_url:
            self._redis_init_attempted = True
            return None
        with self._lock:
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
                    logger.warning(f"[SessionTracker] Redis init failed, using in-memory fallback: {exc}")
                    self._redis_client = None
        return self._redis_client

    def record_and_verify(
        self,
        workspace_id: str,
        user_id: str,
        timeout_minutes: Optional[int],
        enforce_fingerprint: bool = False,
        user_agent: Optional[str] = None
    ) -> None:
        if not timeout_minutes or timeout_minutes <= 0:
            return
        
        now = time.time()
        client_fp = hashlib.sha256((user_agent or "default_client").encode("utf-8")).hexdigest()[:16]
        key = f"{workspace_id}:{user_id}"

        # Distributed Redis fast-path when REDIS_URL is configured
        r_client = self._get_redis()
        if r_client is not None:
            import json as _json
            redis_key = f"elein:sess_act:{key}"
            try:
                raw_prev = r_client.get(redis_key)
                if raw_prev:
                    prev_obj = _json.loads(raw_prev)
                    last_active = float(prev_obj.get("ts", now))
                    prev_fp = str(prev_obj.get("fp", ""))
                    if ((now - last_active) / 60.0) > timeout_minutes:
                        r_client.delete(redis_key)
                        raise HTTPException(
                            status_code=401,
                            detail="Session expired due to inactivity. Please log in again."
                        )
                    if enforce_fingerprint and prev_fp and prev_fp != client_fp:
                        r_client.delete(redis_key)
                        raise HTTPException(
                            status_code=401,
                            detail="Session invalidated due to device fingerprint mismatch."
                        )
                ttl_sec = max(int(timeout_minutes * 60) * 4, 86400)
                r_client.setex(redis_key, ttl_sec, _json.dumps({"ts": now, "fp": client_fp}))
                return
            except HTTPException:
                raise
            except Exception as r_err:
                logger.debug(f"[SessionTracker] Redis error, falling back to in-memory: {r_err}")

        with self._lock:
            # Bound memory size to prevent OOM
            if len(self._activity) > self._max_entries:
                sorted_keys = sorted(self._activity.keys(), key=lambda k: self._activity[k][0])
                for k in sorted_keys[:int(self._max_entries * 0.2)]:
                    del self._activity[k]

            if key in self._activity:
                last_active, prev_fp = self._activity[key]
                elapsed_minutes = (now - last_active) / 60.0
                if elapsed_minutes > timeout_minutes:
                    del self._activity[key]
                    raise HTTPException(
                        status_code=401,
                        detail="Session expired due to inactivity. Please log in again."
                    )
                if enforce_fingerprint and prev_fp and prev_fp != client_fp:
                    del self._activity[key]
                    raise HTTPException(
                        status_code=401,
                        detail="Session invalidated due to device fingerprint mismatch."
                    )
            
            # Update last active timestamp and device fingerprint
            self._activity[key] = (now, client_fp)

session_tracker = SessionActivityTracker()


def _extract_ip_token(raw: str) -> Optional[str]:
    candidate = (raw or "").strip()
    if not candidate:
        return None
    if candidate.startswith("[") and "]" in candidate:
        clean_ip = candidate[1:candidate.index("]")]
    elif candidate.count(":") == 1 and "." in candidate:
        clean_ip = candidate.split(":", 1)[0]
    else:
        clean_ip = candidate
    try:
        return str(ipaddress.ip_address(clean_ip))
    except ValueError:
        return None


def _extract_client_ip(request: Request) -> str:
    """Extracts client IP safely using the right-most untrusted XFF hop when behind a trusted proxy."""
    try:
        from core.backend.api.rate_limit import get_client_ip
        return get_client_ip(request)
    except Exception:
        raw_peer = request.client.host if getattr(request, "client", None) and request.client.host else "127.0.0.1"
        peer_ip = _extract_ip_token(raw_peer) or "127.0.0.1"
        xff = request.headers.get("x-forwarded-for") or request.headers.get("X-Forwarded-For")
        if xff and peer_ip in ("127.0.0.1", "::1"):
            parts = [_extract_ip_token(p) for p in str(xff).split(",")]
            valid = [p for p in parts if p]
            for candidate in reversed(valid):
                if candidate not in ("127.0.0.1", "::1"):
                    return candidate
            if valid:
                return valid[-1]
        return peer_ip


def _verify_workspace_ip_allowlist(request: Request, workspace_metadata: Optional[dict]) -> None:
    """Enforces workspace metadata.ip_allowlist when enforce_ip_allowlist/enabled is true."""
    if not isinstance(workspace_metadata, dict):
        return
    allowlist = workspace_metadata.get("ip_allowlist") or {}
    if not isinstance(allowlist, dict):
        return
    is_enforced = bool(allowlist.get("enforce_ip_allowlist", allowlist.get("enabled", False)))
    allowed_cidrs = allowlist.get("allowed_cidrs") or []
    if not is_enforced or not allowed_cidrs:
        return

    client_ip = _extract_client_ip(request)
    try:
        caller_obj = ipaddress.ip_address(client_ip)
    except ValueError:
        raise HTTPException(
            status_code=403,
            detail={"code": "IP_NOT_ALLOWLISTED", "message": "Access denied: unable to verify client IP against workspace allowlist."}
        )

    for cidr in allowed_cidrs:
        try:
            if caller_obj in ipaddress.ip_network(str(cidr).strip(), strict=False):
                return
        except ValueError:
            continue

    raise HTTPException(
        status_code=403,
        detail={
            "code": "IP_NOT_ALLOWLISTED",
            "message": f"Access denied: IP {client_ip} is not permitted by this workspace's IP allowlist."
        }
    )


def _extract_developer_api_key(request: Request) -> Optional[str]:
    """Extracts a sk_live_ developer API key from X-API-Key or Authorization: Bearer headers."""
    x_key = (request.headers.get("X-API-Key") or request.headers.get("x-api-key") or "").strip()
    if x_key.startswith("sk_live_"):
        return x_key
    auth_header = (request.headers.get("Authorization") or "").strip()
    if auth_header.startswith("Bearer "):
        candidate = auth_header[7:].strip()
        if candidate.startswith("sk_live_"):
            return candidate
    return None


def _api_key_allows_scope(scopes: Any, required_scope: str) -> bool:
    """Checks whether developer API key scopes cover required_scope (fail-closed)."""
    if not required_scope:
        return True
    if not isinstance(scopes, (list, tuple, set)):
        return False
    norm_scopes = {str(s).strip().lower() for s in scopes if isinstance(s, str) and s.strip()}
    if not norm_scopes:
        return False
    req = str(required_scope).strip().lower()
    if "*" in norm_scopes or "all" in norm_scopes or req in norm_scopes:
        return True
    # Match domain wildcard like "campaigns:*" or "campaign:*"
    sep = ":" if ":" in req else None
    if sep:
        domain, action = req.split(":", 1)
        domain_variants = {domain}
        if not domain.endswith("s"):
            domain_variants.add(domain + "s")
        elif domain.endswith("s"):
            domain_variants.add(domain[:-1])
        action_aliases = {action}
        if action in ("view", "view_own", "read", "list", "get"):
            action_aliases.update({"read", "view", "write", "*"})
        elif action in ("create", "edit", "update", "delete", "pause", "resume", "import", "export", "assign", "connect", "reconnect", "update_cookies", "manage", "manage_assigned", "write"):
            action_aliases.update({"write", "*"})
        for d in domain_variants:
            for a in action_aliases:
                if f"{d}:{a}" in norm_scopes:
                    return True
        if action in ("view", "view_own", "read", "list", "get") and "read" in norm_scopes:
            return True
        if action in ("create", "edit", "update", "delete", "pause", "resume", "import", "export", "assign", "connect", "reconnect", "update_cookies", "manage", "manage_assigned", "write") and "write" in norm_scopes:
            return True
    return False


def _infer_required_scope_for_request(request: Request) -> str:
    """Maps HTTP method and path to a canonical API key scope requirement."""
    method = (getattr(request, "method", "GET") or "GET").upper()
    path = (getattr(getattr(request, "url", None), "path", "") or "").lower()
    is_read = method in ("GET", "HEAD", "OPTIONS")

    # Sensitive workspace admin / RBAC / API key / billing / agency / settings endpoints require explicit admin scope
    if any(seg in path for seg in ("/api-keys", "/members", "/invites", "/audit-trail", "/security", "/billing", "/credits", "/request-deletion", "/cancel-deletion", "/workspaces", "/agencies", "/settings", "/ip-allowlist", "/webhooks")):
        if "/webhooks" in path and not any(s in path for s in ("/workspaces", "/settings", "/admin")):
            return "webhooks:read" if is_read else "webhooks:write"
        return "admin:read" if is_read else "admin:write"
    if "/master-view" in path or "/analytics" in path or "/dashboard" in path:
        return "analytics:read" if is_read else "campaigns:read"
    if "/leads" in path:
        return "leads:read" if is_read else "leads:write"
    if "/accounts" in path or "/proxies" in path or "/sender-pods" in path:
        return "accounts:read" if is_read else "accounts:write"
    return "campaigns:read" if is_read else "campaigns:write"


def _is_api_key_record_active(rec: dict) -> bool:
    """Rejects revoked, disabled, or expired developer API key records."""
    if rec.get("revoked") is True or rec.get("revoked_at"):
        return False
    if rec.get("is_active") is False:
        return False
    expires_at = rec.get("expires_at")
    if expires_at:
        try:
            exp_str = str(expires_at).strip().replace("Z", "+00:00")
            exp_dt = datetime.fromisoformat(exp_str)
            if exp_dt.tzinfo is None:
                exp_dt = exp_dt.replace(tzinfo=timezone.utc)
            if exp_dt <= datetime.now(timezone.utc):
                return False
        except Exception:
            return False
    return True


def verify_developer_api_key(
    raw_key: str,
    requested_workspace_id: Optional[str] = None,
    required_scope: Optional[str] = None,
) -> Tuple[str, dict, dict]:
    """
    Validates a sk_live_ workspace developer API key against workspaces.metadata.developer_api_keys.
    Uses constant-time SHA-256 hash comparison. Returns (workspace_id, key_record, workspace_row).
    """
    if not raw_key or not raw_key.startswith("sk_live_"):
        raise HTTPException(status_code=401, detail="Invalid API key format.")

    target_hash = hashlib.sha256(raw_key.encode("utf-8")).hexdigest()
    svc = get_service_client()
    if not svc:
        raise HTTPException(status_code=503, detail="Authentication service unavailable.")

    try:
        query = svc.table("workspaces").select("id, status, require_2fa, owner_id, agency_id, metadata")
        if requested_workspace_id:
            query = query.eq("id", requested_workspace_id)
        else:
            # Avoid full-table scan across all workspaces: filter via JSONB containment on key_hash
            query = query.contains("metadata", {"developer_api_keys": [{"key_hash": target_hash}]}).limit(5)
        ws_res = query.execute()
        candidates = ws_res.data or []
    except Exception as exc:
        logger.error(f"Database error verifying developer API key: {exc}")
        raise HTTPException(status_code=503, detail="Unable to verify API key.")

    for ws in candidates:
        meta = ws.get("metadata") or {}
        if not isinstance(meta, dict):
            continue
        keys = meta.get("developer_api_keys") or []
        if not isinstance(keys, list):
            continue
        for rec in keys:
            if not isinstance(rec, dict):
                continue
            stored_hash = str(rec.get("key_hash") or "")
            if stored_hash and hmac.compare_digest(stored_hash, target_hash):
                if not _is_api_key_record_active(rec):
                    raise HTTPException(status_code=401, detail="API key has been revoked or expired.")
                if required_scope and not _api_key_allows_scope(rec.get("scopes"), required_scope):
                    raise HTTPException(
                        status_code=403,
                        detail=f"API key lacks required scope '{required_scope}'."
                    )
                # Do NOT overwrite workspaces.metadata JSONB here to avoid clobbering concurrent metadata edits.
                return str(ws["id"]), rec, ws

    raise HTTPException(status_code=401, detail="Invalid or revoked API key.")


def _resolve_developer_api_key_for_request(
    request: Request,
    requested_workspace_id: Optional[str] = None,
) -> Optional[Tuple[str, dict, dict]]:
    """Verifies a sk_live_ key at most once per request, caching result on request.state."""
    dev_api_key = _extract_developer_api_key(request)
    if not dev_api_key:
        return None
    cached = getattr(getattr(request, "state", None), "_verified_dev_api_key", None)
    if cached is not None:
        ws_id, key_rec, ws_row = cached
        if requested_workspace_id and str(ws_id) != str(requested_workspace_id):
            raise HTTPException(status_code=403, detail="API key does not belong to the requested workspace.")
        return cached
    raw_ws = requested_workspace_id or request.headers.get("X-Workspace-Id") or request.query_params.get("workspace_id") or request.query_params.get("ws")
    clean_ws = raw_ws.strip() if raw_ws and raw_ws.strip().lower() not in ("undefined", "null", "none", "") else None
    result = verify_developer_api_key(dev_api_key, requested_workspace_id=clean_ws)
    if getattr(request, "state", None) is not None:
        request.state._verified_dev_api_key = result
        request.state.is_api_key_auth = True
        request.state.api_key_id = result[1].get("id")
        request.state.api_key_scopes = result[1].get("scopes") or []
        request.state.api_key_record = result[1]
    return result


from pydantic import BaseModel
class AuthUser(BaseModel):
    id: str
    workspace_id: str
    email: str

def verify_jwt(token: str) -> AuthUser:
    if not token or not isinstance(token, str):
        raise HTTPException(status_code=401, detail="Invalid token")
    if not HAS_PYJWT:
        raise HTTPException(status_code=401, detail="Missing PyJWT or JWT secret")
    decoded = None
    if SUPABASE_JWT_SECRET:
        try:
            decoded = jwt.decode(
                token, 
                SUPABASE_JWT_SECRET, 
                algorithms=["HS256"], 
                options={"verify_exp": True},
                audience="authenticated"
            )
        except jwt.ExpiredSignatureError:
            raise HTTPException(status_code=401, detail="Token has expired.")
        except jwt.PyJWTError as jwt_err:
            logger.debug(f"verify_jwt HS256 fallback to JWKS: {type(jwt_err).__name__}")

    if not decoded:
        jwks = get_jwks_client()
        if jwks:
            try:
                signing_key = jwks.get_signing_key_from_jwt(token)
                decoded = jwt.decode(
                    token,
                    signing_key.key,
                    algorithms=["ES256", "RS256"],
                    options={"verify_exp": True},
                    audience="authenticated"
                )
            except jwt.ExpiredSignatureError:
                raise HTTPException(status_code=401, detail="Token has expired.")
            except Exception as jwks_err:
                logger.debug(f"verify_jwt JWKS verification failed: {type(jwks_err).__name__}")

    if not decoded:
        raise HTTPException(status_code=401, detail="Invalid token signature.")

    sub = decoded.get("sub", "")
    if not sub:
        raise HTTPException(status_code=401, detail="Invalid token payload: missing sub")
    return AuthUser(
        id=str(sub),
        workspace_id=decoded.get("user_metadata", {}).get("workspace_id", ""),
        email=decoded.get("email", "")
    )


def _compute_safe_token_cache_ttl(decoded_payload: Optional[dict], now: float) -> float:
    """Computes token cache TTL bounded strictly below exp (raises 401 if expired)."""
    if isinstance(decoded_payload, dict) and decoded_payload.get("exp") is not None:
        try:
            exp_time = float(decoded_payload["exp"])
            remaining = exp_time - now
            if remaining <= 0:
                raise HTTPException(status_code=401, detail="Token has expired. Please sign in again.")
            if remaining <= 5:
                return 0.0
            return min(remaining - 2.0, 300.0)
        except HTTPException:
            raise
        except (TypeError, ValueError):
            pass
    # Unknown exp (e.g. GoTrue fallback without decoded payload): cap short TTL
    return 30.0


_revoked_user_before: Dict[str, float] = {}
_revoked_user_lock = threading.Lock()


def revoke_user_tokens(user_id: str, revoked_at: Optional[float] = None) -> None:
    """Invalidates cached/prior tokens for user_id across memory (and Redis when configured)."""
    if not user_id:
        return
    cutoff = float(revoked_at if revoked_at is not None else time.time())
    with _revoked_user_lock:
        if len(_revoked_user_before) >= 2048:
            oldest_u = min(_revoked_user_before.keys(), key=lambda u: _revoked_user_before[u])
            _revoked_user_before.pop(oldest_u, None)
        _revoked_user_before[str(user_id)] = cutoff

    with _token_verification_lock:
        stale_hashes = [k for k, (uid, _, _, _) in _token_verification_cache.items() if str(uid) == str(user_id)]
        for k in stale_hashes:
            _token_verification_cache.pop(k, None)

    try:
        r_client = session_tracker._get_redis()
        if r_client is not None:
            r_client.setex(f"elein:revoked_before:{user_id}", 86400, str(cutoff))
    except Exception as rev_err:
        logger.debug(f"[Auth] Redis revocation marker failed: {rev_err}")


def _is_token_revoked_for_user(user_id: str, payload: Optional[dict]) -> bool:
    if not user_id:
        return False
    iat_raw = payload.get("iat") if isinstance(payload, dict) else None
    with _revoked_user_lock:
        cutoff = _revoked_user_before.get(str(user_id))
    if cutoff is None:
        try:
            r_client = session_tracker._get_redis()
            if r_client is not None:
                raw = r_client.get(f"elein:revoked_before:{user_id}")
                if raw:
                    cutoff = float(raw)
        except Exception:
            cutoff = None
    if cutoff is None:
        return False
    if iat_raw is None:
        return True
    try:
        return float(iat_raw) <= cutoff
    except (TypeError, ValueError):
        return True


def verify_token_and_get_user_id(token: str) -> str:
    if not token or not isinstance(token, str):
        raise HTTPException(status_code=401, detail="Invalid token")
    
    token_hash = _hash_token(token)
    now = time.time()
    with _token_verification_lock:
        if token_hash in _token_verification_cache:
            uid, _, uload, expires_at = _token_verification_cache[token_hash]
            if now < expires_at and not _is_token_revoked_for_user(uid, uload):
                return uid
            del _token_verification_cache[token_hash]

    decoded = None
    if HAS_PYJWT and SUPABASE_JWT_SECRET:
        try:
            decoded = jwt.decode(
                token, 
                SUPABASE_JWT_SECRET, 
                algorithms=["HS256"], 
                options={"verify_exp": True},
                audience="authenticated"
            )
            sub = decoded.get("sub")
            if not sub:
                if decoded.get("aud") or decoded.get("exp") or decoded.get("iss"):
                    raise HTTPException(status_code=401, detail="Invalid token payload: missing sub")
                decoded = None
            else:
                sub_str = str(sub)
                if _is_token_revoked_for_user(sub_str, decoded):
                    raise HTTPException(status_code=401, detail="Session has been revoked. Please sign in again.")
                cache_ttl = _compute_safe_token_cache_ttl(decoded, now)
                if cache_ttl > 0:
                    with _token_verification_lock:
                        if len(_token_verification_cache) >= 500:
                            oldest_key = min(_token_verification_cache.keys(), key=lambda k: _token_verification_cache[k][3])
                            _token_verification_cache.pop(oldest_key, None)
                        _token_verification_cache[token_hash] = (sub_str, "aal1", decoded, now + cache_ttl)
                return sub_str
        except jwt.ExpiredSignatureError:
            raise HTTPException(status_code=401, detail="Token has expired. Please sign in again.")
        except jwt.InvalidAudienceError:
            raise HTTPException(status_code=401, detail="Invalid token audience.")
        except jwt.InvalidSignatureError:
            try:
                hdr = jwt.get_unverified_header(token)
                if str(hdr.get("alg", "")).upper().startswith("HS"):
                    raise HTTPException(status_code=401, detail="Invalid token signature.")
            except HTTPException:
                raise
            except Exception:
                pass
        except HTTPException:
            raise
        except jwt.PyJWTError as e:
            logger.debug(f"Local PyJWT HS256 validation failed ({type(e).__name__}). Trying JWKS for asymmetric tokens.")

    # Try local JWKS for asymmetric tokens (ES256 / RS256)
    if HAS_PYJWT:
        jwks = get_jwks_client()
        if jwks:
            try:
                signing_key = jwks.get_signing_key_from_jwt(token)
                decoded = jwt.decode(
                    token,
                    signing_key.key,
                    algorithms=["ES256", "RS256"],
                    options={"verify_exp": True},
                    audience="authenticated"
                )
                sub = decoded.get("sub")
                if not sub:
                    if decoded.get("aud") or decoded.get("exp") or decoded.get("iss"):
                        raise HTTPException(status_code=401, detail="Invalid token payload: missing sub")
                    decoded = None
                else:
                    sub_str = str(sub)
                    if _is_token_revoked_for_user(sub_str, decoded):
                        raise HTTPException(status_code=401, detail="Session has been revoked. Please sign in again.")
                    cache_ttl = _compute_safe_token_cache_ttl(decoded, now)
                    if cache_ttl > 0:
                        with _token_verification_lock:
                            _token_verification_cache[token_hash] = (sub_str, decoded.get("aal", "aal1"), decoded, now + cache_ttl)
                    return sub_str
            except jwt.ExpiredSignatureError:
                raise HTTPException(status_code=401, detail="Token has expired. Please sign in again.")
            except HTTPException:
                raise
            except Exception as jwks_err:
                logger.debug(f"PyJWKClient verification failed: {jwks_err}")

    # Check unverified exp before network call to fail fast
    unverified_payload: Optional[dict] = None
    if HAS_PYJWT:
        try:
            unverified_payload = jwt.decode(token, options={"verify_signature": False})
            if unverified_payload.get("exp") and float(unverified_payload["exp"]) <= now:
                raise HTTPException(status_code=401, detail="Token has expired. Please sign in again.")
        except jwt.ExpiredSignatureError:
            raise HTTPException(status_code=401, detail="Token has expired. Please sign in again.")
        except HTTPException:
            raise
        except Exception:
            unverified_payload = None

    # Fallback: Use Supabase API for ES256/RS256 tokens or if PyJWT is missing
    temp_client = None
    try:
        url = os.environ.get("SUPABASE_URL") or SUPABASE_URL
        anon_key = os.environ.get("SUPABASE_KEY") or SUPABASE_KEY
        if not url or not anon_key:
            raise HTTPException(status_code=503, detail="Authentication service unavailable.")
        temp_client = create_client(url, anon_key)
        user_res = temp_client.auth.get_user(token)
        if user_res and user_res.user and user_res.user.id:
            uid = str(user_res.user.id)
            if _is_token_revoked_for_user(uid, unverified_payload):
                raise HTTPException(status_code=401, detail="Session has been revoked. Please sign in again.")
            cache_ttl = min(_compute_safe_token_cache_ttl(unverified_payload, now), 30.0)
            if cache_ttl > 0:
                with _token_verification_lock:
                    _token_verification_cache[token_hash] = (uid, "aal1", unverified_payload, now + cache_ttl)
            return uid
    except HTTPException:
        raise
    except Exception as e:
        err_str = str(e).lower()
        logger.warning(f"Supabase auth fallback failed: {type(e).__name__}")
        if 'expired' in err_str or 'exp' in err_str:
            raise HTTPException(status_code=401, detail="Token has expired. Please sign in again.")
        raise HTTPException(status_code=401, detail="Authentication failed.")
    finally:
        if temp_client is not None:
            _safe_close_sync_client(temp_client)
        
    logger.warning('Supabase auth fallback: user_res was empty. Token may be invalid.')
    raise HTTPException(status_code=401, detail="Authentication failed.")

# ─── CONNECTION POOL & TOKEN-CLIENT CACHING (FLAW-API-13 / 10K-CUSTOMER SCALE) ───
_CLIENT_CACHE_TTL_SECONDS = 300
_CLIENT_CACHE_MAX_ENTRIES = 1024

_sync_user_clients: Dict[str, Tuple[Client, float]] = {}
_sync_user_clients_lock = threading.Lock()

_async_user_clients: Dict[str, Tuple[AsyncClient, float]] = {}
_async_user_clients_lock = threading.Lock()

def _safe_close_sync_client(client: Any) -> None:
    """Closes all underlying httpx transports to prevent EMFILE socket leaks under 10k tenants."""
    if not client:
        return
    try:
        pg = getattr(client, "postgrest", None)
        if pg:
            sess = getattr(pg, "session", None) or getattr(pg, "_client", None)
            if sess and hasattr(sess, "close"):
                sess.close()
    except Exception:
        pass

    try:
        auth = getattr(client, "auth", None)
        if auth:
            http_c = getattr(auth, "_http_client", None) or getattr(auth, "_client", None)
            if http_c and hasattr(http_c, "close"):
                http_c.close()
    except Exception:
        pass

    try:
        storage = getattr(client, "storage", None)
        if storage:
            storage_c = getattr(storage, "_client", None) or getattr(storage, "session", None)
            if storage_c and hasattr(storage_c, "close"):
                storage_c.close()
    except Exception:
        pass

async def _safe_close_async_client(client: Any) -> None:
    """Closes all underlying async httpx transports to prevent EMFILE socket leaks under 10k tenants."""
    if not client:
        return
    try:
        pg = getattr(client, "postgrest", None)
        if pg:
            sess = getattr(pg, "session", None) or getattr(pg, "_client", None)
            if sess and hasattr(sess, "aclose"):
                await sess.aclose()
            elif sess and hasattr(sess, "close"):
                sess.close()
    except Exception:
        pass

    try:
        auth = getattr(client, "auth", None)
        if auth:
            http_c = getattr(auth, "_http_client", None) or getattr(auth, "_client", None)
            if http_c and hasattr(http_c, "aclose"):
                await http_c.aclose()
            elif http_c and hasattr(http_c, "close"):
                http_c.close()
    except Exception:
        pass

    try:
        storage = getattr(client, "storage", None)
        if storage:
            storage_c = getattr(storage, "_client", None) or getattr(storage, "session", None)
            if storage_c and hasattr(storage_c, "aclose"):
                await storage_c.aclose()
            elif storage_c and hasattr(storage_c, "close"):
                storage_c.close()
    except Exception:
        pass

def _hash_token(token: str) -> str:
    import hashlib
    return hashlib.sha256(token.encode("utf-8")).hexdigest()

_token_verification_cache: Dict[str, Tuple[str, str, Optional[dict], float]] = {}
_token_verification_lock = threading.Lock()

async def _verify_token_cached(token: str, supabase: AsyncClient) -> Tuple[str, str, Optional[dict]]:
    token_hash = _hash_token(token)
    now = time.time()
    
    with _token_verification_lock:
        if token_hash in _token_verification_cache:
            uid, uaal, uload, expires_at = _token_verification_cache[token_hash]
            if now < expires_at and not _is_token_revoked_for_user(uid, uload):
                return uid, uaal, uload
            del _token_verification_cache[token_hash]
            
    # Local JWT fast-path
    user_id = None
    user_aal = "aal1"
    decoded_payload = None
    jwt_secret = os.environ.get("SUPABASE_JWT_SECRET")
    if jwt_secret and HAS_PYJWT:
        try:
            verified_payload = jwt.decode(token, jwt_secret, algorithms=["HS256"], audience="authenticated")
            raw_sub = verified_payload.get("sub") or verified_payload.get("id")
            if not raw_sub:
                if verified_payload.get("aud") or verified_payload.get("exp") or verified_payload.get("iss"):
                    raise HTTPException(status_code=401, detail="Invalid token payload: missing sub")
                user_id = None
            else:
                user_id = str(raw_sub)
                user_aal = verified_payload.get("aal", "aal1")
                decoded_payload = verified_payload
        except jwt.ExpiredSignatureError:
            raise HTTPException(status_code=401, detail="Token has expired. Please sign in again.")
        except jwt.InvalidAudienceError:
            raise HTTPException(status_code=401, detail="Invalid token audience.")
        except jwt.InvalidSignatureError:
            try:
                hdr = jwt.get_unverified_header(token)
                if str(hdr.get("alg", "")).upper().startswith("HS"):
                    raise HTTPException(status_code=401, detail="Invalid token signature.")
            except HTTPException:
                raise
            except Exception:
                pass
            user_id = None
        except HTTPException:
            raise
        except Exception:
            user_id = None

    if not user_id and HAS_PYJWT:
        jwks = get_jwks_client()
        if jwks:
            try:
                signing_key = jwks.get_signing_key_from_jwt(token)
                decoded_payload = jwt.decode(
                    token,
                    signing_key.key,
                    algorithms=["ES256", "RS256"],
                    options={"verify_exp": True},
                    audience="authenticated"
                )
                raw_sub = decoded_payload.get("sub") or decoded_payload.get("id")
                if not raw_sub:
                    if decoded_payload.get("aud") or decoded_payload.get("exp") or decoded_payload.get("iss"):
                        raise HTTPException(status_code=401, detail="Invalid token payload: missing sub")
                    user_id = None
                else:
                    user_id = str(raw_sub)
                    user_aal = decoded_payload.get("aal", "aal1")
            except jwt.ExpiredSignatureError:
                raise HTTPException(status_code=401, detail="Token has expired. Please sign in again.")
            except Exception as jwks_err:
                logger.debug(f"PyJWKClient cached verification failed: {jwks_err}")
                user_id = None

    if not user_id and HAS_PYJWT:
        try:
            decoded_payload = jwt.decode(token, options={"verify_signature": False})
            if decoded_payload.get("exp") and decoded_payload["exp"] < now:
                raise HTTPException(status_code=401, detail="Token has expired. Please sign in again.")
        except jwt.ExpiredSignatureError:
            raise HTTPException(status_code=401, detail="Token has expired. Please sign in again.")
        except HTTPException:
            raise
        except Exception:
            pass

    if not user_id:
        try:
            user_response = await supabase.auth.get_user(token)
            if not user_response or not user_response.user or not user_response.user.id:
                raise HTTPException(status_code=401, detail="Authentication failed.")
            user_id = str(user_response.user.id)
            if decoded_payload:
                user_aal = decoded_payload.get("aal", "aal1")
            else:
                user_aal = "aal1"
        except HTTPException:
            raise
        except Exception as e:
            err_str = str(e).lower()
            if 'expired' in err_str or 'exp' in err_str:
                raise HTTPException(status_code=401, detail="Token has expired. Please sign in again.")
            if any(sig in err_str for sig in ('connect', 'timeout', 'timed out', 'connection refused', 'temporarily unavailable', '502', '503', '504', 'network error')):
                logger.warning(f"[Auth] Supabase GoTrue connectivity failure: {e}")
                raise HTTPException(status_code=503, detail="Authentication service temporarily unavailable. Please retry.")
            raise HTTPException(status_code=401, detail="Authentication failed.")

    if _is_token_revoked_for_user(user_id, decoded_payload):
        raise HTTPException(status_code=401, detail="Session has been revoked. Please sign in again.")

    # Cache successful verification strictly before exp
    cache_ttl = _compute_safe_token_cache_ttl(decoded_payload, now)
    if cache_ttl > 0:
        with _token_verification_lock:
            if len(_token_verification_cache) >= 500:
                oldest_key = min(_token_verification_cache.keys(), key=lambda k: _token_verification_cache[k][3])
                _token_verification_cache.pop(oldest_key, None)
            _token_verification_cache[token_hash] = (user_id, user_aal, decoded_payload, now + cache_ttl)

    return user_id, user_aal, decoded_payload

def clear_client_pool_caches() -> None:
    """Clears in-memory cached sync and async user clients for test isolation."""
    with _sync_user_clients_lock:
        for c, _ in list(_sync_user_clients.values()):
            _safe_close_sync_client(c)
        _sync_user_clients.clear()
    with _async_user_clients_lock:
        async_vals = list(_async_user_clients.values())
        _async_user_clients.clear()
    for c, _ in async_vals:
        try:
            loop = asyncio.get_running_loop()
            loop.create_task(_safe_close_async_client(c))
        except RuntimeError:
            _safe_close_sync_client(c)
    with _token_verification_lock:
        _token_verification_cache.clear()


_PROVISION_EXACT_PATHS = frozenset({
    "/api/elein/workspaces/provision",
    "/api/workspaces/provision",
})


def _classify_public_or_provision_path(request: Request) -> Tuple[bool, bool, bool]:
    """Return (is_public_webhook, is_unsubscribe, is_provision) using exact allowlists."""
    try:
        path = str(getattr(getattr(request, "url", None), "path", "") or "")
        clean_path = path.lower().split("?")[0].rstrip("/")
        is_public_webhook = (
            clean_path.startswith("/api/webhooks/esp/")
            or clean_path.startswith("/api/elein/webhooks/esp/")
        ) and ("/simulate" not in clean_path)
        is_unsubscribe = (
            clean_path.startswith("/api/elein/unsubscribe")
            or clean_path.startswith("/api/unsubscribe")
            or clean_path.startswith("/unsubscribe")
        )
        is_provision = clean_path in _PROVISION_EXACT_PATHS
        return is_public_webhook, is_unsubscribe, is_provision
    except Exception as path_err:
        logger.debug(f"Public webhook path inspection skipped: {path_err}")
        return False, False, False


def get_supabase_client(request: Request) -> Client:
    is_public_webhook, is_unsubscribe, is_provision = _classify_public_or_provision_path(request)
    if is_public_webhook or is_unsubscribe or is_provision:
        try:
            return get_service_client()
        except Exception as svc_err:
            logger.warning(f"Public webhook service client init failed: {svc_err}")
            return None

    if _resolve_developer_api_key_for_request(request):
        return get_service_client()

    auth_header = request.headers.get("Authorization")
    
    if not auth_header or not auth_header.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Missing or invalid Authorization header")
    
    parts = auth_header.split(" ")
    if len(parts) < 2 or not parts[1].strip():
        raise HTTPException(status_code=401, detail="Missing token in Authorization header")
    
    token = parts[1].strip()
    token_hash = _hash_token(token)
    now = time.time()

    expired_sync_client = None
    with _sync_user_clients_lock:
        if token_hash in _sync_user_clients:
            cached_client, expires_at = _sync_user_clients[token_hash]
            if now < expires_at:
                return cached_client
            del _sync_user_clients[token_hash]
            expired_sync_client = cached_client
    if expired_sync_client:
        _safe_close_sync_client(expired_sync_client)
    
    sync_http_client = httpx.Client(
        http2=False,
        timeout=httpx.Timeout(60.0, connect=10.0),
        limits=httpx.Limits(max_connections=100, max_keepalive_connections=20),
    )
    try:
        client: Client = create_client(
            SUPABASE_URL,
            SUPABASE_KEY,
            options=ClientOptions(
                headers={"Authorization": f"Bearer {token}"},
                httpx_client=sync_http_client,
            ),
        )
        evicted_sync_client = None
        with _sync_user_clients_lock:
            if len(_sync_user_clients) >= _CLIENT_CACHE_MAX_ENTRIES:
                oldest_key = min(_sync_user_clients.keys(), key=lambda k: _sync_user_clients[k][1])
                evicted_sync_client, _ = _sync_user_clients.pop(oldest_key)
            _sync_user_clients[token_hash] = (client, now + _CLIENT_CACHE_TTL_SECONDS)
        if evicted_sync_client:
            _safe_close_sync_client(evicted_sync_client)
        return client
    except Exception:
        try:
            sync_http_client.close()
        except Exception:
            pass
        raise HTTPException(status_code=401, detail="Invalid token")

async def get_async_supabase_client(request: Request) -> AsyncClient:
    is_public_webhook, is_unsubscribe, is_provision = _classify_public_or_provision_path(request)
    if is_public_webhook or is_unsubscribe or is_provision:
        try:
            return await get_async_service_client()
        except Exception as svc_err:
            logger.warning(f"Async public webhook service client init failed: {svc_err}")
            return None

    if _resolve_developer_api_key_for_request(request):
        return await get_async_service_client()

    auth_header = request.headers.get("Authorization")
    if not auth_header or not auth_header.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Missing or invalid Authorization header")
    
    parts = auth_header.split(" ")
    if len(parts) < 2 or not parts[1].strip():
        raise HTTPException(status_code=401, detail="Missing token in Authorization header")
    
    token = parts[1].strip()
    token_hash = _hash_token(token)
    now = time.time()

    expired_async_client = None
    with _async_user_clients_lock:
        if token_hash in _async_user_clients:
            cached_client, expires_at = _async_user_clients[token_hash]
            if now < expires_at:
                return cached_client
            del _async_user_clients[token_hash]
            expired_async_client = cached_client
    if expired_async_client:
        await _safe_close_async_client(expired_async_client)
    
    async_http_client = httpx.AsyncClient(
        http2=False,
        timeout=httpx.Timeout(60.0, connect=10.0),
        limits=httpx.Limits(max_connections=100, max_keepalive_connections=20),
    )
    try:
        client: AsyncClient = await create_async_client(
            SUPABASE_URL,
            SUPABASE_KEY,
            options=AsyncClientOptions(
                headers={"Authorization": f"Bearer {token}"},
                httpx_client=async_http_client,
            ),
        )
        evicted_async_client = None
        with _async_user_clients_lock:
            if len(_async_user_clients) >= _CLIENT_CACHE_MAX_ENTRIES:
                oldest_key = min(_async_user_clients.keys(), key=lambda k: _async_user_clients[k][1])
                evicted_async_client, _ = _async_user_clients.pop(oldest_key)
            _async_user_clients[token_hash] = (client, now + _CLIENT_CACHE_TTL_SECONDS)
        if evicted_async_client:
            await _safe_close_async_client(evicted_async_client)
        return client
    except HTTPException:
        try:
            await async_http_client.aclose()
        except Exception:
            pass
        raise
    except Exception:
        try:
            await async_http_client.aclose()
        except Exception:
            pass
        raise HTTPException(status_code=401, detail="Invalid token")

# =========================================================================
# Supabase Client Singletons & Concurrency Controls (Three-Layer Paranoia)
# =========================================================================
# Layer 0 & 1: Module-level singletons and thread/async locks
_service_client: Optional[Client] = None
_service_client_lock = threading.Lock()

_async_service_client: Optional[AsyncClient] = None
_async_service_client_loop: Optional[asyncio.AbstractEventLoop] = None
_async_service_client_lock: Optional[asyncio.Lock] = None
_async_lock_init_lock = threading.Lock()


def _get_async_lock() -> asyncio.Lock:
    """
    Retrieve or create an asyncio.Lock bound to the current running event loop.
    Prevents 'Future attached to a different loop' errors when loops are recycled.
    """
    global _async_service_client_lock
    try:
        current_loop = asyncio.get_running_loop()
    except RuntimeError:
        current_loop = None

    if _async_service_client_lock is None:
        with _async_lock_init_lock:
            if _async_service_client_lock is None:
                _async_service_client_lock = asyncio.Lock()
    elif current_loop is not None:
        lock_loop = getattr(_async_service_client_lock, "_loop", None)
        if lock_loop is not None and (lock_loop.is_closed() or lock_loop != current_loop):
            with _async_lock_init_lock:
                _async_service_client_lock = asyncio.Lock()

    return _async_service_client_lock


def reset_client_singletons() -> None:
    """
    Layer 1 & Layer 2: Resets the cached Supabase client singletons and locks.
    Enables connection drop resilience and prevents cross-test state leakage
    when tests mock client creation or modify environment variables.
    """
    global _service_client, _async_service_client, _async_service_client_loop, _async_service_client_lock
    with _service_client_lock:
        with _async_lock_init_lock:
            _service_client = None
            _async_service_client = None
            _async_service_client_loop = None
            _async_service_client_lock = None


def _force_http1_sync_client(client) -> None:
    """Force HTTP/1.1 transport on real httpx clients to prevent macOS HTTP/2 [Errno 35] socket exhaustion."""
    try:
        for obj in (
            getattr(getattr(client, "postgrest", None), "session", None),
            getattr(getattr(client, "auth", None), "_http_client", None),
        ):
            if isinstance(obj, httpx.Client):
                old_transport = getattr(obj, "_transport", None)
                obj._transport = httpx.HTTPTransport(
                    http2=False,
                    limits=httpx.Limits(max_connections=100, max_keepalive_connections=20),
                )
                if old_transport is not None and hasattr(old_transport, "close"):
                    try:
                        old_transport.close()
                    except Exception:
                        pass
    except Exception as exc:
        logger.debug(f"HTTP/1.1 sync transport hardening skipped: {exc}")


async def _force_http1_async_client(client) -> None:
    """Force HTTP/1.1 transport on real async httpx clients to prevent HTTP/2 socket exhaustion."""
    try:
        for obj in (
            getattr(getattr(client, "postgrest", None), "session", None),
            getattr(getattr(client, "auth", None), "_http_client", None),
        ):
            if isinstance(obj, httpx.AsyncClient):
                old_transport = getattr(obj, "_transport", None)
                obj._transport = httpx.AsyncHTTPTransport(
                    http2=False,
                    limits=httpx.Limits(max_connections=100, max_keepalive_connections=20),
                )
                if old_transport is not None and hasattr(old_transport, "aclose"):
                    try:
                        await old_transport.aclose()
                    except Exception:
                        pass
    except Exception as exc:
        logger.debug(f"HTTP/1.1 async transport hardening skipped: {exc}")


def _resolve_service_client_credentials() -> Tuple[str, str]:
    url = os.environ.get("SUPABASE_URL") or SUPABASE_URL
    service_key = os.environ.get("SUPABASE_SERVICE_KEY")
    if not service_key:
        is_prod = (
            (os.environ.get("ENVIRONMENT") or os.environ.get("ENV") or os.environ.get("APP_ENV") or "").strip().lower() in ("production", "prod")
            and not os.environ.get("PYTEST_CURRENT_TEST")
        )
        if is_prod:
            logger.critical("SECURITY FATAL: SUPABASE_SERVICE_KEY missing in production; refusing anon key fallback.")
            raise HTTPException(status_code=503, detail="Database service unavailable.")
        service_key = os.environ.get("SUPABASE_KEY") or SUPABASE_KEY
        if service_key:
            logger.warning("SUPABASE_SERVICE_KEY unset outside production; falling back to SUPABASE_KEY.")
    if not url or not service_key:
        raise HTTPException(status_code=503, detail="Database service unavailable.")
    return url, service_key


def get_service_client() -> Client:
    """
    Layer 0 & Layer 1: Synchronous Supabase service client singleton.
    Thread-safe double-checked locking prevents connection pool/SSL context thrashing.
    Fails closed with HTTP 503 if Supabase is unconfigured or initialization fails.
    """
    global _service_client
    if _service_client is None:
        with _service_client_lock:
            if _service_client is None:
                url, service_key = _resolve_service_client_credentials()
                try:
                    _service_client = create_client(url, service_key)
                    _force_http1_sync_client(_service_client)
                except Exception as exc:
                    logger.warning(f"get_service_client failed to initialize: {exc}")
                    _service_client = None
                    raise HTTPException(status_code=503, detail="Database service unavailable.")
    if _service_client is None:
        raise HTTPException(status_code=503, detail="Database service unavailable.")
    return _service_client


async def get_async_service_client() -> AsyncClient:
    """
    Layer 0 & Layer 1: Asynchronous Supabase service client singleton.
    Async single-flight locking with loop-lifecycle awareness avoids duplicate
    connection pools and handles event-loop transitions cleanly.
    Fails closed with HTTP 503 if Supabase is unconfigured or initialization fails.
    """
    global _async_service_client, _async_service_client_loop
    try:
        current_loop = asyncio.get_running_loop()
    except RuntimeError:
        current_loop = None

    # Fast-path: singleton already initialized for this event loop
    if _async_service_client is not None:
        if current_loop is None or (
            _async_service_client_loop is not None
            and not _async_service_client_loop.is_closed()
            and _async_service_client_loop == current_loop
        ):
            return _async_service_client

    lock = _get_async_lock()
    async with lock:
        # Re-check inside lock
        if _async_service_client is not None:
            if current_loop is not None and _async_service_client_loop is not None:
                if _async_service_client_loop.is_closed() or _async_service_client_loop != current_loop:
                    _async_service_client = None
                    _async_service_client_loop = None

        if _async_service_client is None:
            url, service_key = _resolve_service_client_credentials()
            try:
                _async_service_client = await create_async_client(url, service_key)
                await _force_http1_async_client(_async_service_client)
                _async_service_client_loop = current_loop
            except Exception as exc:
                logger.warning(f"get_async_service_client failed to initialize: {exc}")
                _async_service_client = None
                raise HTTPException(status_code=503, detail="Database service unavailable.")

    if _async_service_client is None:
        raise HTTPException(status_code=503, detail="Database service unavailable.")
    return _async_service_client

_TRANSIENT_DB_TOKENS = (
    "handshake",
    "ssl",
    "timed out",
    "timeout",
    "readerror",
    "connecterror",
    "remoteprotocolerror",
    "errno 35",
    "temporarily unavailable",
    "connection reset",
)


def _is_transient_db_error(err: Exception) -> bool:
    err_msg = str(err).lower()
    return not err_msg or any(tok in err_msg for tok in _TRANSIENT_DB_TOKENS)


def _safe_execute_sync_resilient(build_query_fn):
    """Execute a synchronous Supabase query once with a single quick retry on transient socket/SSL glitches."""
    last_err = None
    for attempt in range(2):
        try:
            return build_query_fn().execute()
        except HTTPException:
            raise
        except Exception as err:
            last_err = err
            if attempt == 0 and _is_transient_db_error(err):
                time.sleep(0.08)
                continue
            raise
    if last_err is not None:
        raise last_err


async def _safe_execute(query_builder):
    res = query_builder.execute()
    if asyncio.iscoroutine(res) or hasattr(res, "__await__"):
        return await res
    return res


async def _safe_execute_resilient(build_query_fn):
    """Execute a Supabase query once with a single quick retry on transient SSL/socket glitches."""
    last_err = None
    for attempt in range(2):
        try:
            return await _safe_execute(build_query_fn())
        except HTTPException:
            raise
        except Exception as err:
            last_err = err
            if attempt == 0 and _is_transient_db_error(err):
                await asyncio.sleep(0.08)
                continue
            raise
    if last_err is not None:
        raise last_err

async def get_current_workspace(request: Request, supabase: AsyncClient = Depends(get_async_supabase_client)) -> str:
    is_public_webhook, is_unsubscribe, is_provision = _classify_public_or_provision_path(request)
    if is_public_webhook or is_unsubscribe:
        return "public_webhook"
    if is_provision:
        return "provisioning"

    # Developer API key fast-path (X-API-Key or Authorization: Bearer sk_live_...)
    resolved_key = _resolve_developer_api_key_for_request(request)
    if resolved_key:
        ws_id, key_rec, ws_row = resolved_key
        if request.method in ("POST", "PUT", "PATCH", "DELETE") and ws_row.get("status") == "pending_deletion":
            raise HTTPException(status_code=423, detail="This workspace is scheduled for deletion.")
        ws_meta = ws_row.get("metadata") if isinstance(ws_row.get("metadata"), dict) else {}
        sec_policies = ws_meta.get("security_policies") if isinstance(ws_meta.get("security_policies"), dict) else {}
        if ws_row.get("require_2fa", False) and not key_rec.get("mfa_verified", False) and not sec_policies.get("allow_api_keys_bypass_2fa", False):
            raise HTTPException(
                status_code=403,
                detail={
                    "code": "MFA_REQUIRED",
                    "message": "2FA is required for this workspace. Developer API keys cannot bypass workspace 2FA enforcement unless MFA-verified.",
                },
            )
        req_scope = _infer_required_scope_for_request(request)
        if not _api_key_allows_scope(key_rec.get("scopes"), req_scope):
            raise HTTPException(
                status_code=403,
                detail=f"API key lacks required scope '{req_scope}' for {request.method} {request.url.path}.",
            )
        _verify_workspace_ip_allowlist(request, ws_meta)
        if getattr(request, "state", None) is not None:
            request.state.workspace_id = ws_id
        return ws_id

    auth_header = request.headers.get("Authorization")
    if not auth_header or not auth_header.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Missing or invalid Authorization header")
    parts = auth_header.split(" ")
    if len(parts) < 2 or not parts[1].strip():
        raise HTTPException(status_code=401, detail="Missing token in Authorization header")
    token = parts[1].strip()
    
    # Extract user_id and AAL from the JWT using cached verification
    user_id, user_aal, decoded_payload = await _verify_token_cached(token, supabase)
    
    # Layer 2 Paranoia: Normalize JavaScript/client uninitialized values
    raw_requested_ws = request.headers.get("X-Workspace-Id") or request.query_params.get("workspace_id") or request.query_params.get("ws")
    requested_workspace_id = None
    if raw_requested_ws:
        stripped = raw_requested_ws.strip()
        if stripped.lower() not in ("undefined", "null", "none", ""):
            requested_workspace_id = stripped

    db = supabase or (await get_async_service_client())
    workspace_data = None
    if requested_workspace_id:
        # Layer 2 Paranoia: Validate UUID format to prevent malformed queries in production
        if not os.environ.get("PYTEST_CURRENT_TEST"):
            try:
                uuid.UUID(str(requested_workspace_id))
            except ValueError:
                raise HTTPException(status_code=400, detail="Invalid X-Workspace-Id format (must be a valid UUID)")

        # Layer 1 Paranoia: Prevent Cross-Tenant Impersonation / IDOR
        try:
            res = await _safe_execute_resilient(
                lambda: db.table("workspaces").select("id, status, require_2fa, owner_id, agency_id, metadata").eq("id", requested_workspace_id)
            )
        except Exception as e:
            logger.error(f"Database error retrieving requested workspace {requested_workspace_id}: {e}")
            raise HTTPException(
                status_code=503 if _is_transient_db_error(e) else 500,
                detail="Database error retrieving workspace",
            )

        if not res.data:
            # Workspace does not exist
            raise HTTPException(status_code=404, detail="Workspace not found")

        candidate_ws = res.data[0]
        # Verify caller is a member (either owner or listed in workspace_members)
        is_owner = candidate_ws.get("owner_id") == user_id
        if not is_owner:
            try:
                mem_res = await _safe_execute_resilient(
                    lambda: db.table("workspace_members").select("role").eq("workspace_id", requested_workspace_id).eq("user_id", user_id)
                )
                if not mem_res.data:
                    # Paranoia Layer 1: Check if workspace belongs to an agency where caller is owner/admin or delegated
                    agency_id = candidate_ws.get("agency_id")
                    is_agency_authorized = False
                    if agency_id:
                        try:
                            # 1. Check if user is owner or admin in agency_members
                            agency_mem = await _safe_execute_resilient(
                                lambda: db.table("agency_members").select("id, role").eq("agency_id", agency_id).eq("user_id", user_id)
                            )
                            if agency_mem.data:
                                m = agency_mem.data[0]
                                if m.get("role") in ("owner", "admin"):
                                    is_agency_authorized = True
                                else:
                                    # 2. Check delegated client access
                                    acc = await _safe_execute_resilient(
                                        lambda: db.table("agency_client_access").select("id").eq("agency_member_id", m["id"]).eq("workspace_id", requested_workspace_id)
                                    )
                                    if acc.data:
                                        is_agency_authorized = True
                        except Exception as agency_err:
                            logger.warning(f"Error checking agency client authorization: {agency_err}")

                    if not is_agency_authorized:
                        raise HTTPException(status_code=403, detail="Not a member of this workspace")
            except HTTPException:
                raise
            except Exception as e:
                logger.error(f"Database error verifying membership in workspace {requested_workspace_id}: {e}")
                raise HTTPException(
                    status_code=503 if _is_transient_db_error(e) else 500,
                    detail="Database error verifying workspace membership",
                )

        workspace_data = candidate_ws
    else:
        # Security Hardening (VULN-20 & API-24 - Paranoia Framework):
        # Layer 1 & 2: For mutating requests (POST, PUT, PATCH, DELETE), if user belongs to >1 workspace,
        # never guess or silently default to workspace 1 — fail closed to prevent cross-workspace contamination.
        # Diagnostic validation and probe endpoints (e.g. /accounts/validate, /proxies/test) are non-mutating.
        try:
            mem_res = await _safe_execute_resilient(
                lambda: db.table("workspace_members").select("workspace_id").eq("user_id", user_id).order("created_at", desc=False).limit(2)
            )
            member_workspaces = mem_res.data or []
            
            is_non_mutating_probe = any(p in request.url.path for p in ["/accounts/validate", "/proxies/test", "/accounts/test"])
            if request.method in ("POST", "PUT", "PATCH", "DELETE") and len(member_workspaces) > 1 and not is_non_mutating_probe:
                # User belongs to multiple workspaces but omitted X-Workspace-Id on a mutating operation
                raise HTTPException(
                    status_code=400,
                    detail="Explicit 'X-Workspace-Id' header is required for this operation because your account has access to multiple workspaces. Please specify the active workspace."
                )

            if request.method in ("POST", "PUT", "PATCH", "DELETE") and len(member_workspaces) == 1 and not is_non_mutating_probe:
                owned_extra = await _safe_execute_resilient(
                    lambda: db.table("workspaces").select("id").eq("owner_id", user_id).limit(2)
                )
                owned_ids = {str(r.get("id")) for r in (owned_extra.data or []) if r.get("id")}
                mem_ids = {str(r.get("workspace_id")) for r in member_workspaces if r.get("workspace_id")}
                if len(owned_ids | mem_ids) > 1:
                    raise HTTPException(
                        status_code=400,
                        detail="Explicit 'X-Workspace-Id' header is required for this operation because your account has access to multiple workspaces. Please specify the active workspace."
                    )

            default_ws_id = member_workspaces[0]["workspace_id"] if member_workspaces else None
            
            if default_ws_id:
                ws_res = await _safe_execute_resilient(
                    lambda: db.table("workspaces").select("id, status, require_2fa, owner_id, agency_id, metadata").eq("id", default_ws_id)
                )
                if ws_res.data:
                    workspace_data = ws_res.data[0]
            else:
                # Fallback: check if user owns any workspace directly
                owned_res = await _safe_execute_resilient(
                    lambda: db.table("workspaces").select("id, status, require_2fa, owner_id, agency_id, metadata").eq("owner_id", user_id).order("created_at", desc=False).limit(2)
                )
                owned_workspaces = owned_res.data or []
                if request.method in ("POST", "PUT", "PATCH", "DELETE") and len(owned_workspaces) > 1:
                    raise HTTPException(
                        status_code=400,
                        detail="Explicit 'X-Workspace-Id' header is required for this operation because your account owns multiple workspaces."
                    )
                if owned_workspaces:
                    workspace_data = owned_workspaces[0]
        except HTTPException:
            raise
        except Exception as e:
            logger.error(f"Database error retrieving default workspace for user {user_id}: {e}")
            raise HTTPException(
                status_code=503 if _is_transient_db_error(e) else 500,
                detail="Database error retrieving workspace",
            )

        if not workspace_data:
            raise HTTPException(status_code=404, detail="No workspace found. Please complete onboarding first.")

    workspace_id = str(workspace_data["id"])

    # Block mutations on pending_deletion workspaces
    exempt_paths = ["/request-deletion", "/cancel-deletion"]
    request_path = request.url.path.rstrip("/")
    if request.method in ("POST", "PUT", "PATCH", "DELETE") and not any(request_path.endswith(p.rstrip("/")) for p in exempt_paths):
        ws_status = workspace_data.get("status")
        if ws_status == "pending_deletion":
            raise HTTPException(
                status_code=423,
                detail="This workspace is scheduled for deletion. All modifications are locked during the 14-day grace period."
            )

    # --- 2FA enforcement ---
    require_2fa = workspace_data.get("require_2fa", False)
    if require_2fa and user_aal != 'aal2':
        raise HTTPException(
            status_code=403,
            detail={
                'code': 'MFA_REQUIRED',
                'message': '2FA is required for this workspace. Please enable 2FA in your account security settings before continuing.'
            }
        )

    # --- Enterprise IP Allowlist Enforcement ---
    _verify_workspace_ip_allowlist(request, workspace_data.get("metadata"))

    # --- Session Inactivity and Hardware Fingerprint Enforcement ---
    sec_policies = (workspace_data.get("metadata") or {}).get("security_policies") or {}
    timeout_min = sec_policies.get("session_inactivity_timeout_minutes")
    enforce_fp = bool(sec_policies.get("enforce_device_fingerprint"))
    ua = request.headers.get("user-agent")
    session_tracker.record_and_verify(
        workspace_id=workspace_id,
        user_id=user_id,
        timeout_minutes=timeout_min,
        enforce_fingerprint=enforce_fp,
        user_agent=ua
    )

    if getattr(request, "state", None) is not None:
        request.state.workspace_id = workspace_id
        request.state.user_id = user_id

    return workspace_id


async def get_current_user_id_with_2fa(
    request: Request,
    workspace_id: Optional[str] = None,
    supabase: AsyncClient = Depends(get_async_supabase_client)
) -> str:
    effective_ws = workspace_id
    if not effective_ws:
        path_params = getattr(request, "path_params", None) or {}
        raw_ws = path_params.get("workspace_id") or request.headers.get("X-Workspace-Id")
        if isinstance(raw_ws, str) and raw_ws.strip().lower() not in ("undefined", "null", "none", ""):
            effective_ws = raw_ws.strip()

    resolved_key = _resolve_developer_api_key_for_request(request, requested_workspace_id=effective_ws)
    if resolved_key:
        _ws_id, key_rec, ws_row = resolved_key
        if request.method in ("POST", "PUT", "PATCH", "DELETE") and ws_row.get("status") == "pending_deletion":
            raise HTTPException(
                status_code=423,
                detail="This workspace is scheduled for deletion. All modifications are locked during the 14-day grace period.",
            )
        ws_meta = ws_row.get("metadata") if isinstance(ws_row.get("metadata"), dict) else {}
        sec_policies = ws_meta.get("security_policies") if isinstance(ws_meta.get("security_policies"), dict) else {}
        if ws_row.get("require_2fa", False) and not key_rec.get("mfa_verified", False) and not sec_policies.get("allow_api_keys_bypass_2fa", False):
            raise HTTPException(
                status_code=403,
                detail={
                    "code": "MFA_REQUIRED",
                    "message": "2FA is required for this workspace. Developer API keys cannot bypass workspace 2FA enforcement.",
                },
            )
        req_scope = _infer_required_scope_for_request(request)
        if not _api_key_allows_scope(key_rec.get("scopes"), req_scope):
            raise HTTPException(
                status_code=403,
                detail=f"API key lacks required scope '{req_scope}' for {request.method} {request.url.path}.",
            )
        _verify_workspace_ip_allowlist(request, ws_meta)
        return str(key_rec.get("created_by") or f"apikey:{key_rec.get('id', 'unknown')}")

    auth_header = request.headers.get("Authorization")
    if not auth_header or not auth_header.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Missing or invalid Authorization header")
    parts = auth_header.split(" ")
    if len(parts) < 2 or not parts[1].strip():
        raise HTTPException(status_code=401, detail="Missing token in Authorization header")
    token = parts[1].strip()
    
    user_id, user_aal, decoded_payload = await _verify_token_cached(token, supabase)
        
    # Determine workspace_id if not explicitly provided as path param
    if not workspace_id:
        workspace_id = request.path_params.get("workspace_id") or request.headers.get("X-Workspace-Id")
        if workspace_id:
            workspace_id = workspace_id.strip()
            if workspace_id.lower() in ("undefined", "null", "none", ""):
                workspace_id = None

    if workspace_id:
        db = supabase or (await get_async_service_client())
        try:
            ws_res = await db.table("workspaces").select("require_2fa, metadata").eq("id", workspace_id).single().execute()
            workspace_row = ws_res.data or {}
        except Exception as e:
            logger.error(f"DB error fetching require_2fa for {workspace_id}: {e}")
            # Paranoia Layer 1: Fail closed rather than open on security check errors
            raise HTTPException(
                status_code=503,
                detail="Security verification temporarily unavailable. Please retry in a few moments."
            )

        if workspace_row.get('require_2fa', False) and user_aal != 'aal2':
            raise HTTPException(
                status_code=403,
                detail={
                    'code': 'MFA_REQUIRED',
                    'message': '2FA is required for this workspace. Please enable 2FA in your account security settings before continuing.'
                }
            )

        # --- Enterprise IP Allowlist Enforcement ---
        _verify_workspace_ip_allowlist(request, workspace_row.get("metadata"))

        # --- Session Inactivity and Hardware Fingerprint Enforcement ---
        sec_policies = (workspace_row.get("metadata") or {}).get("security_policies") or {}
        timeout_min = sec_policies.get("session_inactivity_timeout_minutes")
        enforce_fp = bool(sec_policies.get("enforce_device_fingerprint"))
        ua = request.headers.get("user-agent")
        session_tracker.record_and_verify(
            workspace_id=workspace_id,
            user_id=user_id,
            timeout_minutes=timeout_min,
            enforce_fingerprint=enforce_fp,
            user_agent=ua
        )

    return user_id

def get_current_user_id(request: Request) -> str:
    path_params = getattr(request, "path_params", None) or {}
    raw_ws = path_params.get("workspace_id")
    effective_ws = raw_ws.strip() if isinstance(raw_ws, str) and raw_ws.strip().lower() not in ("undefined", "null", "none", "") else None

    resolved_key = _resolve_developer_api_key_for_request(request, requested_workspace_id=effective_ws)
    if resolved_key:
        _ws_id, key_rec, ws_row = resolved_key
        if request.method in ("POST", "PUT", "PATCH", "DELETE") and ws_row.get("status") == "pending_deletion":
            raise HTTPException(
                status_code=423,
                detail="This workspace is scheduled for deletion. All modifications are locked during the 14-day grace period.",
            )
        ws_meta = ws_row.get("metadata") if isinstance(ws_row.get("metadata"), dict) else {}
        sec_policies = ws_meta.get("security_policies") if isinstance(ws_meta.get("security_policies"), dict) else {}
        if getattr(getattr(request, "state", None), "is_api_key_auth", False) or "scopes" in key_rec:
            if ws_row.get("require_2fa", False) and not key_rec.get("mfa_verified", False) and not sec_policies.get("allow_api_keys_bypass_2fa", False):
                raise HTTPException(
                    status_code=403,
                    detail={
                        "code": "MFA_REQUIRED",
                        "message": "2FA is required for this workspace. Developer API keys cannot bypass workspace 2FA enforcement.",
                    },
                )
            req_scope = _infer_required_scope_for_request(request)
            if not _api_key_allows_scope(key_rec.get("scopes"), req_scope):
                raise HTTPException(
                    status_code=403,
                    detail=f"API key lacks required scope '{req_scope}' for {request.method} {request.url.path}.",
                )
        _verify_workspace_ip_allowlist(request, ws_meta)
        return str(key_rec.get("created_by") or f"apikey:{key_rec.get('id', 'unknown')}")

    auth_header = request.headers.get("Authorization")
    if not auth_header or not auth_header.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Missing or invalid Authorization header")
    parts = auth_header.split(" ")
    if len(parts) < 2 or not parts[1].strip():
        raise HTTPException(status_code=401, detail="Missing token in Authorization header")
    token = parts[1].strip()
    return verify_token_and_get_user_id(token)


def require_human_user_id(
    request: Request,
    current_user_id: str = Depends(get_current_user_id),
) -> str:
    """Rejects developer API keys on user-identity, cross-workspace, agency, and admin endpoints."""
    if getattr(getattr(request, "state", None), "is_api_key_auth", False) or _extract_developer_api_key(request):
        raise HTTPException(
            status_code=403,
            detail="Developer API keys cannot access user-scoped, agency, or platform admin endpoints. Use a human session token.",
        )
    if str(current_user_id).startswith("apikey:"):
        raise HTTPException(
            status_code=403,
            detail="Developer API keys cannot access user-scoped, agency, or platform admin endpoints.",
        )
    return current_user_id

async def get_workspace_role(
    workspace_id: str,
    user_id: str,
    supabase: Optional[AsyncClient] = None
) -> Optional[str]:
    """
    Returns the role of user_id in workspace_id ('owner', 'admin', 'manager', 'member', 'analyst', 'sender'),
    or None if the user is not a member (including agency admins/delegates aligned with get_current_workspace).
    """
    if not user_id or str(user_id).startswith("apikey:"):
        return None
    if not supabase:
        supabase = await get_async_service_client()
    try:
        # 1. Check direct workspace_members
        res = await _safe_execute(supabase.table("workspace_members").select("role").eq("workspace_id", workspace_id).eq("user_id", user_id))
        if getattr(res, "data", None):
            return res.data[0].get("role")
        # 2. Check owner_id or agency membership in workspaces table
        ws_res = await _safe_execute(supabase.table("workspaces").select("owner_id, agency_id").eq("id", workspace_id))
        if getattr(ws_res, "data", None):
            ws_row = ws_res.data[0]
            if ws_row.get("owner_id") == user_id:
                return "owner"
            agency_id = ws_row.get("agency_id")
            if agency_id:
                ag_mem = await _safe_execute(
                    supabase.table("agency_members").select("id, role").eq("agency_id", agency_id).eq("user_id", user_id)
                )
                if getattr(ag_mem, "data", None):
                    m = ag_mem.data[0]
                    ag_role = str(m.get("role") or "").lower()
                    if ag_role in ("owner", "admin"):
                        return "admin"
                    acc_res = await _safe_execute(
                        supabase.table("agency_client_access").select("id").eq("agency_member_id", m["id"]).eq("workspace_id", workspace_id)
                    )
                    if getattr(acc_res, "data", None):
                        return "member"
    except Exception as e:
        logger.error(f"Error checking workspace role: {e}")
    return None

def require_workspace_role(allowed_roles: list[str]):
    """
    RBAC dependency factory that validates the calling user has one of the allowed_roles
    in the active workspace. Developer API keys never gain owner/admin role unless wildcard-scoped.
    """
    async def _role_checker(
        workspace_id: str = Depends(get_current_workspace),
        user_id: str = Depends(get_current_user_id),
        request: Request = None,
    ) -> str:
        state = getattr(request, "state", None)
        if getattr(state, "is_api_key_auth", False):
            scopes = getattr(state, "api_key_scopes", [])
            if not _api_key_allows_scope(scopes, "admin:write"):
                raise HTTPException(
                    status_code=403,
                    detail="Developer API key lacks administrative privileges required for this role-gated action."
                )
        supabase = await get_async_service_client()
        role = await get_workspace_role(workspace_id, user_id, supabase)
        if not role or role not in allowed_roles:
            raise HTTPException(
                status_code=403,
                detail=f"Action requires one of the following roles: {', '.join(allowed_roles)}"
            )
        return role
    return _role_checker

def require_workspace_permission(permission: str):
    """
    Granular RBAC dependency factory (Phase T) that validates the calling user has the
    required permission in the active workspace according to RBACGuard policy,
    and checks explicit API key scopes when authenticated via sk_live_ keys.
    """
    async def _perm_checker(
        workspace_id: str = Depends(get_current_workspace),
        user_id: str = Depends(get_current_user_id),
        request: Request = None,
    ) -> str:
        from core.backend.services.rbac_guard import RBACGuard
        state = getattr(request, "state", None)
        if getattr(state, "is_api_key_auth", False):
            scopes = getattr(state, "api_key_scopes", [])
            if not _api_key_allows_scope(scopes, permission):
                raise HTTPException(
                    status_code=403,
                    detail=f"Developer API key lacks required permission scope '{permission}'."
                )
            # If the key lacks a creator user_id, scope validation above is its ceiling (no blind owner escalation)
            if str(user_id).startswith("apikey:"):
                return "api_key"
        supabase = await get_async_service_client()
        role = await get_workspace_role(workspace_id, user_id, supabase)
        custom_perms = None
        if role and role not in ("owner", "admin") and not str(user_id).startswith("apikey:") and supabase:
            try:
                perm_res = await _safe_execute(
                    supabase.table("workspace_members").select("permissions").eq("workspace_id", workspace_id).eq("user_id", user_id)
                )
                rows = getattr(perm_res, "data", None)
                if isinstance(rows, list) and rows and isinstance(rows[0], dict):
                    raw_perms = rows[0].get("permissions")
                    if isinstance(raw_perms, dict):
                        custom_perms = raw_perms
            except Exception:
                custom_perms = None
        if not role or not RBACGuard.has_permission(role, permission, custom_permissions=custom_perms):
            raise HTTPException(
                status_code=403,
                detail=f"Access denied: role '{role or 'unauthorized'}' lacks required permission '{permission}'."
            )
        return role
    return _perm_checker

def require_superadmin(
    request: Request = None,
    current_user_id: str = Depends(get_current_user_id),
):
    if request is not None and (
        getattr(getattr(request, "state", None), "is_api_key_auth", False)
        or _extract_developer_api_key(request)
    ):
        raise HTTPException(
            status_code=403,
            detail="Superadmin access requires human session authentication; API keys are prohibited.",
        )
    if str(current_user_id).startswith("apikey:"):
        raise HTTPException(
            status_code=403,
            detail="Superadmin access requires human session authentication; API keys are prohibited.",
        )
    supabase = get_service_client()
    try:
        res = supabase.table("admin_grants").select("id").eq("user_id", current_user_id).is_("revoked_at", "null").execute()
        if not res.data:
            raise HTTPException(status_code=403, detail="Superadmin access required")
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(status_code=403, detail="Superadmin access required")
    return current_user_id
