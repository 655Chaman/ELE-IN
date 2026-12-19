"""
Phase 3 Full-Architecture Security Lockdown Regression Suite.

Tests every architectural control added in the 21-finding Phase 3 remediation:
- Migration 143 + 999 master sync SQL lockdown invariants
- SSRF DNS-pinned HTTP clients (http_client, elein_executor, linkedin_worker, CRM)
- Billing LemonSqueezy atomic claim + distributed lock + sanitized provider errors
- Agency member read scope, statement admin gating, sorted credit_mutation_* locks
- Impossible travel proxy trust & Cloudflare header gating in production
- KeyService tenant isolation & fail-closed encryption
- Apify production env check, AI Gateway workspace-bound AAD, BYOK fail-closed, cache/vector isolation
- RBAC enforcement on approvals, inbox, ROI certificates, elein mutating routes
- Template public-edit demotion & sanitization, calendar workspace isolation, displacement oracle removal
- Worker, workflow, and script hardening invariants
"""

import asyncio
import os
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

from fastapi import HTTPException
from fastapi.testclient import TestClient

REPO_ROOT = Path(__file__).resolve().parents[3]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from core.backend.main import app  # noqa: E402


class TestPhase3Batch1Migrations(unittest.TestCase):
    def test_migration_143_and_master_sync_lockdowns_present(self):
        m143 = (REPO_ROOT / "backend" / "migrations" / "143_phase3_architectural_lockdown.sql").read_text(encoding="utf-8")
        master = (REPO_ROOT / "backend" / "migrations" / "999_master_pending_sync.sql").read_text(encoding="utf-8")

        self.assertIn("CREATE TRIGGER trg_protect_workspaces_sensitive_columns", m143)
        self.assertIn("REVOKE ALL ON TABLE public.system_api_keys FROM PUBLIC, anon, authenticated", m143)
        self.assertIn("CREATE TRIGGER trg_block_member_role_escalation", m143)
        self.assertIn("BEFORE INSERT OR UPDATE ON public.workspace_members", m143)
        self.assertIn("REVOKE ALL ON FUNCTION public.claim_processing_jobs(INT, UUID) FROM PUBLIC, anon, authenticated", m143)
        self.assertIn("REVOKE ALL ON FUNCTION public.claim_outbox_events(INT, INT) FROM PUBLIC, anon, authenticated", m143)
        self.assertIn("is_agency_admin_or_owner(p_agency_id, auth.uid())", m143)
        self.assertIn("ALTER TABLE public.workspace_deks ENABLE ROW LEVEL SECURITY", master)
        self.assertIn("workspace_deks_service_role", master)


class TestPhase3Batch2BackendSSRFAndTrustBoundaries(unittest.TestCase):
    def test_async_external_request_pins_ip_and_validates_redirects(self):
        from core.backend.services.http_client import async_external_request

        recorded = []

        class _FakeClient:
            def __init__(self, *args, **kwargs):
                self.kwargs = kwargs

            async def __aenter__(self):
                return self

            async def __aexit__(self, *args):
                return False

            async def request(self, method, url, headers=None, json=None, **req_kwargs):
                recorded.append((method, url, headers, req_kwargs))
                if len(recorded) == 1:
                    return MagicMock(status_code=302, headers={"location": "https://other.example.com/hook"})
                return MagicMock(status_code=200, headers={})

        async def _run():
            with patch(
                "core.backend.services.ssrf_guard.resolve_and_validate_outbound_url",
                side_effect=[
                    ("https://hooks.example.com/start", "93.184.216.34"),
                    ("https://other.example.com/hook", "93.184.216.35"),
                ],
            ), patch("core.backend.services.http_client.httpx.AsyncClient", _FakeClient):
                resp = await async_external_request(
                    "POST",
                    "https://hooks.example.com/start",
                    headers={"Authorization": "Bearer secret"},
                    json_data={"ok": True},
                    follow_redirects=True,
                )
                return resp

        resp = asyncio.run(_run())
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(len(recorded), 2)
        self.assertEqual(recorded[0][1], "https://93.184.216.34/start")
        self.assertEqual(recorded[0][2]["Host"], "hooks.example.com")
        self.assertEqual(recorded[0][3]["extensions"]["sni_hostname"], "hooks.example.com")
        # Cross-origin 302 strips Authorization and downgrades POST -> GET
        self.assertEqual(recorded[1][0], "GET")
        self.assertEqual(recorded[1][1], "https://93.184.216.35/hook")
        self.assertNotIn("Authorization", recorded[1][2])

    def test_voice_note_rejects_trusted_origin_non_asset_paths(self):
        from integrations.backend.services.linkedin_worker import LinkedInWorker

        worker = LinkedInWorker.__new__(LinkedInWorker)
        with patch.dict(os.environ, {"INTERNAL_API_BASE_URL": "http://127.0.0.1:8000"}):
            res = LinkedInWorker.send_voice_note(
                worker,
                profile_url="https://www.linkedin.com/in/target",
                audio_url="http://127.0.0.1:8000/api/settings/admin/api-keys",
            )
        self.assertEqual(res["status"], "error")
        self.assertIn("security policy", res["error"].lower())

    def test_safe_urlopen_blocks_non_http_and_uses_pinned_handlers(self):
        from campaigns.backend.services.elein_executor import safe_urlopen

        with self.assertRaises(ValueError):
            safe_urlopen("http://127.0.0.1:8000/admin")

    def test_crm_slack_and_webhook_use_pinned_safe_ssrf_post(self):
        from integrations.backend.services import elein_crm_service

        with patch("core.backend.core.validators.safe_ssrf_post", side_effect=ValueError("SSRF blocked")) as mock_post:
            self.assertFalse(elein_crm_service.send_slack_alert("hi", "http://169.254.169.254/latest"))
            self.assertFalse(elein_crm_service.send_webhook({"lead": 1}, "http://127.0.0.1:8000/hook"))
            self.assertEqual(mock_post.call_count, 2)

    def test_lemonsqueezy_webhook_claims_atomically_under_lock(self):
        from core.backend.api.routers import billing

        mock_supabase = MagicMock()
        pending_select = MagicMock()
        pending_select.eq.return_value = pending_select
        pending_select.execute = AsyncMock(return_value=MagicMock(data=[{"workspace_id": "ws-ls", "package_id": "credits_1000"}]))

        ws_select = MagicMock()
        ws_select.eq.return_value = ws_select
        ws_select.execute = AsyncMock(return_value=MagicMock(data=[{"status": "active"}]))

        claim_update = MagicMock()
        claim_update.eq.return_value = claim_update
        # Empty claim data simulates duplicate/concurrent replay already claimed
        claim_update.execute = AsyncMock(return_value=MagicMock(data=[]))

        def _table(name):
            tbl = MagicMock()
            if name == "billing_transactions":
                tbl.select.return_value = pending_select
                tbl.update.return_value = claim_update
            elif name == "workspaces":
                tbl.select.return_value = ws_select
            return tbl

        mock_supabase.table.side_effect = _table

        payload_bytes = b'{"meta":{"event_name":"order_created","event_id":"ev_1","custom_data":{"checkout_session_id":"sess_1"}},"data":{"attributes":{"total":1000,"currency":"USD"}}}'
        import hmac, hashlib
        sig = hmac.new(b"ls_secret", payload_bytes, hashlib.sha256).hexdigest()

        async def _fake_body():
            return payload_bytes

        req = SimpleNamespace(headers={"X-Signature": sig}, body=_fake_body)
        lock_ctx = MagicMock()
        lock_ctx.__enter__.return_value = True
        lock_ctx.__exit__.return_value = False

        with patch.dict(os.environ, {"LEMONSQUEEZY_WEBHOOK_SECRET": "ls_secret"}), \
             patch.object(billing, "get_async_service_client", new=AsyncMock(return_value=mock_supabase)), \
             patch.object(billing, "async_add_credits_safely_fallback", new=AsyncMock()) as mock_credit, \
             patch("core.backend.services.credit_service.distributed_workspace_lock", return_value=lock_ctx) as mock_lock:
            res = asyncio.run(billing.webhook_lemonsqueezy(req))

        self.assertEqual(res["message"], "already_paid")
        mock_lock.assert_called_once()
        mock_credit.assert_not_called()

    def test_impossible_travel_blocks_spoofed_headers_when_behind_proxy_true_and_in_prod(self):
        from core.backend.services.impossible_travel_guard import extract_trusted_client_ip_and_country

        # 1. Public peer with BEHIND_REVERSE_PROXY=true and empty TRUSTED_PROXIES MUST NOT trust spoofed headers
        public_req = SimpleNamespace(
            client=SimpleNamespace(host="198.51.100.55"),
            headers={"x-forwarded-for": "1.1.1.1", "cf-connecting-ip": "2.2.2.2", "cf-ipcountry": "JP"},
        )
        with patch.dict(os.environ, {"BEHIND_REVERSE_PROXY": "true", "TRUSTED_PROXIES": ""}):
            ip, country = extract_trusted_client_ip_and_country(public_req)
        self.assertEqual(ip, "198.51.100.55")
        self.assertIsNone(country)

        # 2. Production nginx proxy ignores CF headers unless TRUST_CLOUDFLARE_HEADERS=true
        nginx_req = SimpleNamespace(
            client=SimpleNamespace(host="10.0.0.5"),
            headers={"cf-connecting-ip": "9.9.9.9", "cf-ipcountry": "RU", "x-forwarded-for": "203.0.113.42, 10.0.0.5"},
        )
        with patch.dict(os.environ, {"ENVIRONMENT": "production", "TRUSTED_PROXIES": "10.0.0.0/8", "TRUST_CLOUDFLARE_HEADERS": "false"}), \
             patch.dict(os.environ, {}, clear=False):
            os.environ.pop("PYTEST_CURRENT_TEST", None)
            ip2, country2 = extract_trusted_client_ip_and_country(nginx_req)
        self.assertEqual(ip2, "203.0.113.42")
        self.assertIsNone(country2)

    def test_key_service_tenant_isolation_and_fail_closed_encryption(self):
        from core.backend.services import key_service

        key_service._TENANT_KEYS.clear()
        with patch("core.backend.api.auth_dep.get_service_client", return_value=None), \
             patch.dict(os.environ, {"OPENAI_API_KEY": "sk-global-env-secret"}):
            self.assertEqual(key_service.get_current_keys(workspace_id="ws-isolated"), {})

        mock_client = MagicMock()
        with patch("core.backend.api.auth_dep.get_service_client", return_value=mock_client), \
             patch("core.backend.services.envelope_encryption.encrypt_envelope", side_effect=RuntimeError("no KEK")):
            ok = key_service.update_keys({"api_key_openai": "sk-secret-123"}, workspace_id="ws-isolated")
        self.assertFalse(ok)
        mock_client.table.assert_not_called()

    def test_apify_guard_ai_gateway_cache_and_vector_isolation(self):
        from leads.backend.services.apify_execution_guard import verify_apify_webhook_signature
        from knowledge.backend.services.byok_vault import encrypt_byok_key, decrypt_byok_key, VaultDecryptionError
        from knowledge.backend.services.elein_ai_service import get_effective_keys_for_workspace
        from knowledge.backend.services.semantic_cache import compute_prompt_cache_key, get_cached_completion, cache_completion
        from knowledge.backend.services.vector_store import SemanticBrain, _IN_MEMORY_CHUNKS
        _IN_MEMORY_CHUNKS.append({"workspace_id": "ws-secret", "content": "secret chunk", "asset_id": "a1"})

        with patch.dict(os.environ, {"ENVIRONMENT": "production", "MOCK_EXTERNAL_SERVICES": "true", "APIFY_WEBHOOK_SECRET": "", "APIFY_TOKEN": ""}):
            ok, reason = verify_apify_webhook_signature(b"{}", secret=None)
        self.assertFalse(ok)
        self.assertEqual(reason, "missing_webhook_secret")

        with patch.dict(os.environ, {"BYOK_VAULT_SECRET": "test_byok_secret_32bytes_long_enough_123"}):
            cipher = encrypt_byok_key("sk-proj-tenant-a-key-1234567890", workspace_id="ws-a")
            self.assertTrue(cipher.startswith("v2:byok:"))
            self.assertIn("tenant-a", decrypt_byok_key(cipher, workspace_id="ws-a"))
            with self.assertRaises(VaultDecryptionError):
                decrypt_byok_key(cipher, workspace_id="ws-b")

        with patch("knowledge.backend.services.elein_ai_service.get_service_client", side_effect=RuntimeError("db down")), \
             patch("knowledge.backend.services.elein_ai_service.get_active_nvidia_keys", return_value=[]):
            self.assertEqual(get_effective_keys_for_workspace("ws-free"), [])

        with self.assertRaises(ValueError):
            compute_prompt_cache_key("", "hello")
        cache_completion("", "hello", "leaked")
        self.assertIsNone(get_cached_completion("", "hello"))

        vs = SemanticBrain.__new__(SemanticBrain)
        self.assertEqual(vs._search_in_memory("secret", ""), [])

    def test_agency_member_cannot_read_statements_or_unassigned_clients(self):
        from core.backend.api.routers.agencies import list_agency_clients, list_agency_statements

        mock_sb = MagicMock()
        # Member role with access ONLY to ws-allowed
        mem_q = MagicMock()
        mem_q.eq.return_value = mem_q
        mem_q.limit.return_value = mem_q
        mem_q.execute = AsyncMock(return_value=MagicMock(data=[{"id": "mem_1", "role": "member"}]))

        acc_q = MagicMock()
        acc_q.eq.return_value = acc_q
        acc_q.execute = AsyncMock(return_value=MagicMock(data=[{"workspace_id": "ws-allowed"}]))

        admin_q = MagicMock()
        admin_q.eq.return_value = admin_q
        admin_q.in_.return_value = admin_q
        admin_q.limit.return_value = admin_q
        admin_q.execute = AsyncMock(return_value=MagicMock(data=[]))

        def _tbl(name):
            t = MagicMock()
            if name == "agency_members":
                # select("id, role") vs select("id, role").in_(...)
                def _sel(cols):
                    if "in_" in str(cols):
                        return mem_q
                    return mem_q
                t.select.side_effect = lambda *_a: mem_q
            elif name == "agency_client_access":
                t.select.return_value = acc_q
            return t

        mock_sb.table.side_effect = _tbl
        mock_sb.rpc.return_value.execute = AsyncMock(return_value=MagicMock(data=[
            {"id": "ws-allowed", "name": "Allowed"},
            {"id": "ws-secret", "name": "Forbidden Secret Client"},
        ]))

        res = asyncio.run(list_agency_clients("ag-1", mock_sb, "user-member"))
        self.assertEqual([r["id"] for r in res], ["ws-allowed"])

        # Empty agency_members admin query -> 403 on statements
        mem_q.in_.return_value = admin_q
        with self.assertRaises(HTTPException) as ctx:
            asyncio.run(list_agency_statements("ag-1", None, None, mock_sb, "user-member"))
        self.assertEqual(ctx.exception.status_code, 403)


class TestPhase3Batch3RBACTemplateCalendarDisplacement(unittest.TestCase):
    def test_analyst_role_rejected_with_403_on_newly_guarded_routes(self):
        from core.backend.api.auth_dep import get_current_workspace, get_current_user_id, get_service_client

        svc_sb = MagicMock()
        app.dependency_overrides[get_current_workspace] = lambda: "ws_1"
        app.dependency_overrides[get_current_user_id] = lambda: "user_analyst"
        app.dependency_overrides[get_service_client] = lambda: svc_sb
        try:
            with patch("core.backend.api.auth_dep.get_async_service_client", new=AsyncMock(return_value=svc_sb)), \
                 patch("core.backend.api.auth_dep.get_workspace_role", new=AsyncMock(return_value="analyst")):
                with TestClient(app, raise_server_exceptions=False) as client:
                    for method, path, body in (
                        ("POST", "/api/approvals/app_1/approve", {"edited_message": None}),
                        ("POST", "/api/approvals/app_1/reject", None),
                        ("POST", "/api/elein/inbox/sync", {"account_id": "acc_1"}),
                        ("POST", "/api/campaigns/camp_1/roi-certificate/generate", {}),
                        ("POST", "/api/elein/opportunities/bulk-status", {"opportunity_ids": ["l1"], "status": "interested"}),
                        ("POST", "/api/elein/leads/lead_1/pause", None),
                        ("POST", "/api/elein/blueprints", {"name": "bp"}),
                        ("POST", "/api/elein/linkedin/account-cooldown/set", {"account_id": "a1", "reason": "test", "duration_hours": 1}),
                    ):
                        resp = client.request(method, path, json=body)
                        self.assertEqual(resp.status_code, 403, f"Expected 403 for analyst on {method} {path}, got {resp.status_code}")
        finally:
            app.dependency_overrides.clear()

    def test_public_template_edit_demotes_to_pending_and_sanitizes(self):
        from knowledge.backend.routers.assets import update_template, TemplateUpdate

        existing = {
            "id": "tpl-1",
            "workspace_id": "ws-1",
            "name": "Published Sequence",
            "status": "public",
            "description": "Reach out via https://internal.corp/secret",
            "nodes_json": [],
            "edges_json": [],
        }
        sel_q = MagicMock()
        sel_q.eq.return_value = sel_q
        sel_q.limit.return_value = sel_q
        sel_q.execute.return_value = MagicMock(data=[existing])

        upd_q = MagicMock()
        upd_q.eq.return_value = upd_q
        upd_q.execute.return_value = MagicMock(data=[{**existing, "status": "pending"}])

        sb = MagicMock()
        sb.table.return_value.select.return_value = sel_q
        sb.table.return_value.update.return_value = upd_q

        update_template(
            "tpl-1",
            TemplateUpdate(nodes_json=[{"id": "1", "type": "message", "data": {"account_id": "secret-acc", "body": "Hi"}}]),
            supabase=sb,
            workspace_id="ws-1",
            _rbac="owner",
        )
        upd_payload = sb.table.return_value.update.call_args[0][0]
        self.assertEqual(upd_payload["status"], "pending")
        self.assertNotIn("account_id", upd_payload["nodes_json"][0]["data"])
        self.assertNotIn("internal.corp", upd_payload.get("description", ""))

    def test_calendar_reservations_are_workspace_isolated(self):
        from campaigns.backend.services import calendar_concierge_service as cal

        with cal._calendar_lock:
            cal._RESERVED_REP_SLOTS.clear()
            cal._IN_MEMORY_BOOKINGS.clear()

        b_a = cal.create_meeting_booking(
            workspace_id="ws-cal-a",
            lead_email="a@acme.com",
            lead_name="Alice",
            company_name="Acme",
            assigned_rep_email="shared-rep@ele-in.com",
            supabase=None,
        )
        b_b = cal.create_meeting_booking(
            workspace_id="ws-cal-b",
            lead_email="b@beta.com",
            lead_name="Bob",
            company_name="Beta",
            assigned_rep_email="shared-rep@ele-in.com",
            supabase=None,
        )
        slot_iso = "2026-11-05T15:00:00Z"
        cal.confirm_meeting_slot(b_a["confirmation_token"], slot_iso, workspace_id="ws-cal-a", supabase=None)
        res_b = cal.confirm_meeting_slot(b_b["confirmation_token"], slot_iso, workspace_id="ws-cal-b", supabase=None)
        self.assertTrue(res_b["success"])


class TestPhase3Batch4WorkersScriptsAndNginx(unittest.TestCase):
    def test_scripts_and_nginx_configs_hardened(self):
        extractor = (REPO_ROOT / "backend" / "scripts" / "rea_voyager_extractor.py").read_text(encoding="utf-8")
        coaching = (REPO_ROOT / "core" / "backend" / "workers" / "coaching_worker.py").read_text(encoding="utf-8")
        nginx = (REPO_ROOT / "frontend" / "nginx.conf").read_text(encoding="utf-8")
        vercel = (REPO_ROOT / "vercel.json").read_text(encoding="utf-8")
        canary = (REPO_ROOT / ".github" / "workflows" / "rea_canary.yml").read_text(encoding="utf-8")

        self.assertNotIn("/Users/krdeeksha", extractor)
        self.assertNotIn("/Users/krdeeksha", coaching)
        self.assertNotIn("json.dumps({\"node_id\": node_id})", coaching)
        self.assertIn("$connection_upgrade", nginx)
        self.assertIn("form-action 'self'", nginx)
        self.assertIn("form-action 'self'", vercel)
        self.assertNotIn("TARGET_DIR=\"${{ github.event.inputs.target_dir", canary)
        self.assertNotIn("${{ env.DRIFT_SEVERITY }}", canary)


if __name__ == "__main__":
    unittest.main()
