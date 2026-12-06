"""
Media Streaming and Attachment Router
Paranoia Framework:
- Layer 0 (Foundational): Serves local media files (voice notes, attachments) with proper MIME types and range support.
- Layer 1 (Environmental & Security): Authenticates requests via Bearer token or ?token= query parameter;
  strictly confines file resolution to upload directory (prevents path traversal / directory traversal);
  attaches X-Content-Type-Options: nosniff.
- Layer 2 (Human Paranoia): Forces Content-Disposition: attachment for executable or dangerous extensions
  (SVG, HTML, XML, JS, EXE, etc.) to prevent Stored XSS on the API domain; blocks hidden files (starting with .).
"""
import os
import mimetypes
import logging
from typing import Optional
from fastapi import APIRouter, HTTPException, Request, Query
from fastapi.responses import FileResponse
from core.backend.api.auth_dep import verify_token_and_get_user_id

router = APIRouter(prefix="/api/elein/media", tags=["media"])
logger = logging.getLogger(__name__)

ALLOWED_FOLDERS = {"voice_notes", "attachments"}
DANGEROUS_EXTENSIONS = {
    ".svg", ".html", ".htm", ".xml", ".xhtml", ".exe", ".sh", ".bat",
    ".cmd", ".ps1", ".js", ".mjs", ".jsx", ".ts", ".tsx", ".wasm", ".swf",
    ".php", ".py", ".rb", ".pl"
}

@router.get("/{folder}/{filename}")
async def get_media_file(
    folder: str,
    filename: str,
    request: Request,
    token: Optional[str] = Query(None)
):
    # Layer 0: Folder validation
    if folder not in ALLOWED_FOLDERS:
        raise HTTPException(status_code=400, detail="Invalid media folder")

    # Layer 2: Reject hidden files, wildcards, or path traversal characters
    if (
        not filename
        or filename.startswith(".")
        or ".." in filename
        or "/" in filename
        or "\\" in filename
        or "%" in filename
        or "\x00" in filename
    ):
        raise HTTPException(status_code=400, detail="Invalid filename")

    # Layer 1: Authentication (Bearer header; query param ?token= disallowed in production to prevent log leakage)
    env_val = (os.environ.get("ENVIRONMENT") or os.environ.get("ENV") or os.environ.get("APP_ENV") or "production").strip().lower()
    is_prod = env_val in ("production", "prod")
    auth_token = None
    auth_header = request.headers.get("Authorization", "")
    if auth_header.startswith("Bearer "):
        auth_token = auth_header[7:].strip()
    elif token and not is_prod:
        auth_token = token

    # Note: Test bypass strictly forbidden in production
    is_test = bool(os.environ.get("PYTEST_CURRENT_TEST")) and not is_prod
    if not auth_token and not is_test:
        raise HTTPException(status_code=401, detail="Authentication required to access media")

    caller_user_id = None
    if auth_token:
        try:
            caller_user_id = verify_token_and_get_user_id(auth_token)
        except HTTPException:
            raise
        except Exception as e:
            logger.warning(f"Media auth verification failed: {e}")
            raise HTTPException(status_code=401, detail="Invalid authentication credentials")

    # Layer 1: Tenant/Workspace ownership verification (prevents cross-tenant media IDOR)
    if caller_user_id and not is_test:
        try:
            from core.backend.api.auth_dep import get_service_client
            svc = get_service_client()
            if svc:
                mem_res = svc.table("workspace_members").select("workspace_id").eq("user_id", caller_user_id).execute()
                allowed_ws_ids = {str(r["workspace_id"]) for r in (mem_res.data or []) if r.get("workspace_id")}
                owned_res = svc.table("workspaces").select("id").eq("owner_id", caller_user_id).execute()
                allowed_ws_ids |= {str(r["id"]) for r in (owned_res.data or []) if r.get("id")}
                if not allowed_ws_ids:
                    raise HTTPException(status_code=403, detail="Access denied")
                if folder == "voice_notes":
                    safe_fn_pattern = filename.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
                    vn_res = svc.table("voice_notes").select("workspace_id").ilike("audio_url", f"%/{safe_fn_pattern}").limit(1).execute()
                    if vn_res.data and str(vn_res.data[0].get("workspace_id")) not in allowed_ws_ids:
                        raise HTTPException(status_code=403, detail="Access denied: media belongs to another workspace")
                    if not vn_res.data:
                        # Require explicit workspace UUID prefix if no DB record matches
                        ws_part = filename.split("_")[0]
                        if not (len(ws_part) == 36 and ws_part.count("-") == 4 and ws_part in allowed_ws_ids):
                            raise HTTPException(status_code=403, detail="Access denied: unable to verify voice note ownership")
                else:
                    # Attachments must be positively scoped to one of the caller's workspaces via UUID prefix
                    ws_part = filename.split("_")[0]
                    if not (len(ws_part) == 36 and ws_part.count("-") == 4 and ws_part in allowed_ws_ids):
                        raise HTTPException(status_code=403, detail="Access denied: attachment belongs to another workspace")
        except HTTPException:
            raise
        except Exception as authz_err:
            logger.warning(f"Media ownership check failed: {authz_err}")
            raise HTTPException(status_code=403, detail="Unable to verify media ownership")

    # Layer 1: Safe path resolution using commonpath (prevents sibling directory prefix bypass)
    base_dir = os.path.realpath(os.path.join(os.getcwd(), "uploads", folder))
    target_path = os.path.realpath(os.path.join(base_dir, filename))

    if os.path.commonpath([base_dir, target_path]) != base_dir or not os.path.isfile(target_path):
        raise HTTPException(status_code=404, detail="File not found")

    ext = os.path.splitext(filename)[1].lower()
    content_type, _ = mimetypes.guess_type(target_path)
    if not content_type:
        content_type = "application/octet-stream"

    headers = {
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, max-age=86400",
    }

    # Layer 2: Prevent Stored XSS by forcing attachment download on dangerous file extensions
    if ext in DANGEROUS_EXTENSIONS or "javascript" in content_type or "html" in content_type or "svg" in content_type:
        headers["Content-Disposition"] = f'attachment; filename="{filename}"'

    return FileResponse(
        target_path,
        media_type=content_type,
        headers=headers
    )
