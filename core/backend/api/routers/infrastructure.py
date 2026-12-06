import os
import hmac
import hashlib
import base64
import json
import time
import uuid
import asyncio
import logging
from datetime import datetime, timezone, timedelta
from typing import List, Dict, Any, Optional
from urllib.parse import urlencode
from fastapi import APIRouter, Depends, HTTPException, WebSocket, WebSocketDisconnect
from core.backend.api.auth_dep import get_service_client, get_current_workspace, require_superadmin

logger = logging.getLogger(__name__)
router = APIRouter(tags=["infrastructure"])
ws_router = APIRouter(tags=["infrastructure-ws"])
_DEEPGRAM_WS_ACTIVE: Dict[str, int] = {}
_MAX_DEEPGRAM_WS_PER_WORKSPACE = 3
_MAX_DEEPGRAM_WS_SECONDS = 600

# ── Health Check ─────────────────────────────────────────────────────────────
@router.get("/health")
def get_system_health():
    """Liveness probe for backend infrastructure."""
    return {
        "status": "ok",
        "service": "ele-in-backend",
        "timestamp": datetime.now(timezone.utc).isoformat()
    }

# ── Worker Heartbeat & Queue Monitoring ──────────────────────────────────────
@router.get("/workers")
def get_worker_status(_admin=Depends(require_superadmin)):
    """
    Returns the real-time heartbeat and liveness status of all backend worker daemons.
    Classifies daemons as active, stale (>120s since last beat), or errored.
    """
    svc = get_service_client()
    now_utc = datetime.now(timezone.utc)
    stale_threshold = now_utc - timedelta(seconds=120)

    try:
        res = svc.table("worker_heartbeat").select("*").execute()
        heartbeats = res.data or []
    except Exception as e:
        logger.error(f"Error querying worker heartbeats: {e}")
        return {"status": "degraded", "workers": [], "error": str(e)}

    worker_statuses = []
    for hb in heartbeats:
        worker_id = hb.get("worker_id", "unknown")
        raw_last_beat = hb.get("last_beat_at")
        hb_status = hb.get("status", "unknown")
        
        is_stale = False
        if raw_last_beat:
            try:
                beat_dt = datetime.fromisoformat(raw_last_beat.replace("Z", "+00:00"))
                if beat_dt.tzinfo is None:
                    beat_dt = beat_dt.replace(tzinfo=timezone.utc)
                if beat_dt < stale_threshold:
                    is_stale = True
            except Exception:
                is_stale = True

        effective_state = "stale" if is_stale else hb_status
        worker_statuses.append({
            "worker_id": worker_id,
            "status": effective_state,
            "raw_status": hb_status,
            "last_beat_at": raw_last_beat,
            "is_alive": not is_stale and hb_status in ("alive", "ticking"),
            "last_tick_duration_ms": hb.get("last_tick_duration_ms"),
            "last_tick_leads_processed": hb.get("last_tick_leads_processed"),
        })

    return {
        "status": "healthy" if any(w["is_alive"] for w in worker_statuses) else ("idle" if not worker_statuses else "stale"),
        "timestamp": now_utc.isoformat(),
        "workers": worker_statuses
    }

# ── Integrations ─────────────────────────────────────────────────────────────
@router.get("/integrations", response_model=List[Dict])
def get_integrations(workspace_id: Optional[str] = Depends(get_current_workspace)):
    """Returns real workspace-level connection summary (never hardcoded Salesforce mocks)."""
    if not workspace_id:
        return []
    try:
        svc = get_service_client()
        if not svc:
            return []
        ws_res = svc.table("workspaces").select("hubspot_token").eq("id", workspace_id).limit(1).execute()
        hs_connected = bool(ws_res.data and ws_res.data[0].get("hubspot_token"))
        wh_res = svc.table("webhook_endpoints").select("id").eq("workspace_id", workspace_id).eq("is_active", True).limit(1).execute()
        wh_connected = bool(wh_res.data)
        key_res = svc.table("api_keys").select("id").eq("workspace_id", workspace_id).eq("is_active", True).limit(1).execute()
        key_connected = bool(key_res.data)
        return [
            {"id": "hubspot", "provider": "hubspot", "status": "connected" if hs_connected else "disconnected"},
            {"id": "webhooks", "provider": "webhooks", "status": "connected" if wh_connected else "disconnected"},
            {"id": "api_keys", "provider": "api_keys", "status": "connected" if key_connected else "disconnected"},
        ]
    except Exception:
        return []

# ── Billing ──────────────────────────────────────────────────────────────────
@router.get("/billing", response_model=Dict)
def get_billing(workspace_id: Optional[str] = Depends(get_current_workspace)):
    """Returns real workspace tier and credits instead of mock billing figures."""
    if not workspace_id:
        return {"plan": "FREE", "credits_remaining": 0}
    try:
        svc = get_service_client()
        if not svc:
            return {"plan": "FREE", "credits_remaining": 0}
        ws_res = svc.table("workspaces").select("tier, plan, credits").eq("id", workspace_id).limit(1).execute()
        if ws_res.data:
            row = ws_res.data[0]
            return {
                "plan": row.get("tier") or row.get("plan") or "FREE",
                "credits_remaining": row.get("credits") or 0,
            }
    except Exception:
        pass
    return {"plan": "FREE", "credits_remaining": 0}

# ── Workspace Settings ───────────────────────────────────────────────────────
@router.get("/workspace", response_model=Dict)
def get_workspace_settings(workspace_id: Optional[str] = Depends(get_current_workspace)):
    """Returns real workspace identity and timezone."""
    if not workspace_id:
        return {"name": "Workspace", "timezone": "UTC"}
    try:
        svc = get_service_client()
        if not svc:
            return {"name": "Workspace", "timezone": "UTC"}
        ws_res = svc.table("workspaces").select("id, name, timezone").eq("id", workspace_id).limit(1).execute()
        if ws_res.data:
            row = ws_res.data[0]
            return {
                "id": row.get("id"),
                "name": row.get("name") or "Workspace",
                "timezone": row.get("timezone") or "UTC",
            }
    except Exception:
        pass
    return {"name": "Workspace", "timezone": "UTC"}

# ── System Keys & Deepgram Authenticated WebSocket Proxy ─────────────────────
def _get_deepgram_ws_secret() -> str:
    secret = (
        os.environ.get("DEEPGRAM_WS_TICKET_SECRET")
        or os.environ.get("SUPABASE_JWT_SECRET")
        or ""
    ).strip()
    if not secret:
        env_val = (
            os.environ.get("ENVIRONMENT")
            or os.environ.get("ENV")
            or os.environ.get("APP_ENV")
            or "production"
        ).strip().lower()
        is_dev_or_test = env_val in ("development", "dev", "local", "test") or bool(os.environ.get("PYTEST_CURRENT_TEST"))
        if not is_dev_or_test:
            raise HTTPException(status_code=503, detail="Deepgram session signing secret is not configured.")
        return "dev-deepgram-ws-secret"
    return secret


def _mint_deepgram_ws_ticket(workspace_id: Optional[str], ttl_seconds: int = 60) -> str:
    payload = {
        "ws": str(workspace_id or ""),
        "purpose": "deepgram_ws",
        "exp": int(time.time()) + max(15, int(ttl_seconds)),
        "jti": uuid.uuid4().hex[:12],
    }
    raw = json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8")
    b64 = base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")
    sig = hmac.new(_get_deepgram_ws_secret().encode("utf-8"), b64.encode("ascii"), hashlib.sha256).hexdigest()
    return f"{b64}.{sig}"


def _verify_deepgram_ws_ticket(ticket: str) -> Optional[dict]:
    if not ticket or "." not in ticket:
        return None
    b64, sig = ticket.split(".", 1)
    expected = hmac.new(_get_deepgram_ws_secret().encode("utf-8"), b64.encode("ascii"), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(expected, sig):
        return None
    try:
        padded = b64 + ("=" * ((4 - len(b64) % 4) % 4))
        payload = json.loads(base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8"))
        if payload.get("purpose") != "deepgram_ws":
            return None
        if int(payload.get("exp") or 0) < int(time.time()):
            return None
        return payload
    except Exception:
        return None


@router.get("/keys", response_model=Dict)
def get_system_keys(workspace_id: Optional[str] = Depends(get_current_workspace)):
    """
    Paranoia Layer 0, 1 & 2: Authenticated Speech Session Ticket Provider.
    Requires verified active workspace context.
    NEVER exposes raw platform DEEPGRAM_API_KEY to clients; issues a short-lived signed WS proxy ticket instead.
    """
    if workspace_id:
        try:
            svc = get_service_client()
            if svc:
                ws_res = svc.table("workspaces").select("id, status").eq("id", workspace_id).limit(1).execute()
                if ws_res and ws_res.data:
                    status = str(ws_res.data[0].get("status") or "active").lower()
                    if status in ("suspended", "pending_deletion"):
                        raise HTTPException(status_code=403, detail="Workspace is suspended")
        except HTTPException:
            raise
        except Exception as db_e:
            logger.warning(f"Error checking workspace status in /keys: {db_e}")

    raw_key = os.environ.get("DEEPGRAM_API_KEY", "")
    key = raw_key.strip() if raw_key else ""
    if key in ("your_deepgram_api_key_here", "undefined", "null", "none"):
        logger.warning("DEEPGRAM_API_KEY contains placeholder value.")
        key = ""
    elif not key:
        logger.warning("DEEPGRAM_API_KEY is not configured in backend/.env")

    if not key:
        return {
            "deepgram_configured": False,
            "ws_ticket": None,
            "ws_path": "/api/system/deepgram/ws",
        }

    return {
        "deepgram_configured": True,
        "ws_ticket": _mint_deepgram_ws_ticket(workspace_id),
        "ws_path": "/api/system/deepgram/ws",
    }


@ws_router.websocket("/deepgram/ws")
async def deepgram_websocket_proxy(websocket: WebSocket):
    """
    Authenticated server-side Deepgram WebSocket proxy.
    Validates short-lived HMAC ticket and keeps DEEPGRAM_API_KEY strictly server-side.
    """
    ticket = websocket.query_params.get("ticket", "")
    claims = _verify_deepgram_ws_ticket(ticket)
    if not claims or not claims.get("ws"):
        await websocket.close(code=4401, reason="Invalid or expired transcription ticket")
        return

    raw_key = (os.environ.get("DEEPGRAM_API_KEY") or "").strip()
    if not raw_key or raw_key in ("your_deepgram_api_key_here", "undefined", "null", "none"):
        await websocket.close(code=4503, reason="Transcription service not configured")
        return

    ws_id = str(claims.get("ws") or "").strip()
    if not ws_id or _DEEPGRAM_WS_ACTIVE.get(ws_id, 0) >= _MAX_DEEPGRAM_WS_PER_WORKSPACE:
        await websocket.close(code=4429, reason="Too many active transcription streams for workspace")
        return

    allowed_params = {}
    for k in ("model", "language", "smart_format", "interim_results", "endpointing", "encoding", "sample_rate"):
        val = websocket.query_params.get(k)
        if val is not None and len(val) <= 64:
            allowed_params[k] = val
    upstream_url = f"wss://api.deepgram.com/v1/listen?{urlencode(allowed_params)}"

    await websocket.accept()
    _DEEPGRAM_WS_ACTIVE[ws_id] = _DEEPGRAM_WS_ACTIVE.get(ws_id, 0) + 1
    try:
        import websockets
        headers = {"Authorization": f"Token {raw_key}"}
        connect_kwargs: Dict[str, Any] = {}
        try:
            import inspect
            sig = inspect.signature(websockets.connect)
            if "additional_headers" in sig.parameters:
                connect_kwargs["additional_headers"] = headers
            else:
                connect_kwargs["extra_headers"] = headers
        except Exception:
            connect_kwargs["extra_headers"] = headers

        async with websockets.connect(upstream_url, **connect_kwargs) as dg_ws:
            async def _client_to_dg():
                try:
                    while True:
                        msg = await websocket.receive()
                        if msg.get("type") == "websocket.disconnect":
                            break
                        if msg.get("bytes") is not None:
                            await dg_ws.send(msg["bytes"])
                        elif msg.get("text") is not None:
                            await dg_ws.send(msg["text"])
                except WebSocketDisconnect:
                    pass

            async def _dg_to_client():
                async for message in dg_ws:
                    if isinstance(message, bytes):
                        await websocket.send_bytes(message)
                    else:
                        await websocket.send_text(message)

            t1 = asyncio.create_task(_client_to_dg())
            t2 = asyncio.create_task(_dg_to_client())
            try:
                done, pending = await asyncio.wait(
                    {t1, t2},
                    timeout=_MAX_DEEPGRAM_WS_SECONDS,
                    return_when=asyncio.FIRST_COMPLETED,
                )
            finally:
                for task_ref in (t1, t2):
                    if not task_ref.done():
                        task_ref.cancel()
    except WebSocketDisconnect:
        pass
    except Exception as exc:
        logger.warning(f"[DeepgramWSProxy] Proxy session closed: {exc}")
        try:
            await websocket.close(code=1011)
        except Exception:
            pass
    finally:
        cur_active = _DEEPGRAM_WS_ACTIVE.get(ws_id, 0)
        if cur_active <= 1:
            _DEEPGRAM_WS_ACTIVE.pop(ws_id, None)
        else:
            _DEEPGRAM_WS_ACTIVE[ws_id] = cur_active - 1
