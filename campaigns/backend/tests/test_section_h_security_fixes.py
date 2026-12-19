"""
Section H & Strix Adversarial Remediation Verification Suite (H-01 through H-12).
Verifies every production security fix across auth/RBAC/tenant isolation, extension bridge,
PostgREST injection, upload MIME/magic spoofing, billing/webhook fail-closed checks,
SSRF pinning, template credential scrubbing, archive zip-bomb/symlink defense, and OpenAPI/infra lockdown.
"""
import io
import json
import os
import socket
import sys
import time
import unittest
import zipfile
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

from fastapi import HTTPException
from fastapi.testclient import TestClient

REPO_ROOT = Path(__file__).resolve().parents[3]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from core.backend.main import app  # noqa: E402


def _make_single_table_mock(rows):
    m = MagicMock()
    for method in ("select", "eq", "neq", "in_", "is_", "gt", "lt", "lte", "limit", "order", "range", "not_"):
        getattr(m, method).return_value = m
    m.update.return_value = m
    m.insert.return_value = m
    m.delete.return_value = m
    m.execute.return_value = MagicMock(data=rows, count=len(rows) if isinstance(rows, list) else 0)
    return m


class TestSectionH01To03ExtensionXssAndScopes(unittest.TestCase):
    def test_h01_extension_signature_fails_closed_in_production(self):
        from integrations.backend.routers.extension import verify_extension_cryptographic_signature

        env_prod = {k: v for k, v in os.environ.items() if k != "PYTEST_CURRENT_TEST"}
        env_prod["ENVIRONMENT"] = "production"
        with patch.dict(os.environ, env_prod, clear=True):
            ok, reason = verify_extension_cryptographic_signature(
                raw_body=b'{"status":"success"}',
                secret_key="el_live_secret",
                signature_header=None,
                timestamp_header=None,
            )
            self.assertFalse(ok)
            self.assertEqual(reason, "missing_cryptographic_signature")

    def test_h03_extension_api_key_enforces_expiry_and_scopes(self):
        from integrations.backend.routers.extension import verify_extension_api_key

        sb = MagicMock()
        # Expired key -> 401
        sb.table.return_value = _make_single_table_mock([{
            "workspace_id": "ws_1",
            "is_active": True,
            "scopes": ["extension:sync"],
            "expires_at": "2020-01-01T00:00:00+00:00",
        }])
        with self.assertRaises(HTTPException) as ctx:
            verify_extension_api_key(x_api_key="el_live_exp", supabase=sb)
        self.assertEqual(ctx.exception.status_code, 401)

        # Low-scope key -> 403
        sb.table.return_value = _make_single_table_mock([{
            "workspace_id": "ws_1",
            "is_active": True,
            "scopes": ["leads:read"],
            "expires_at": "2099-01-01T00:00:00+00:00",
        }])
        with self.assertRaises(HTTPException) as ctx2:
            verify_extension_api_key(x_api_key="el_live_low", supabase=sb)
        self.assertEqual(ctx2.exception.status_code, 403)

    def test_h03_report_task_result_blocks_none_lease_when_db_holds_active_lease(self):
        from integrations.backend.routers.extension import report_task_result

        sb = MagicMock()
        sb.table.return_value = _make_single_table_mock([{
            "workspace_id": "ws_1",
            "status": "running",
            "lease_token": "ext_live_lease_xyz",
        }])
        with self.assertRaises(HTTPException) as ctx:
            report_task_result("task_1", {"status": "success"}, workspace_id="ws_1", supabase=sb)
        self.assertEqual(ctx.exception.status_code, 409)

    def test_h03_extension_credentials_requires_owner_or_admin_and_validates_scopes(self):
        from campaigns.backend.routers.elein import get_or_create_extension_credentials
        from integrations.backend.routers.api_keys import validate_api_key_scopes

        with self.assertRaises(HTTPException) as ctx:
            validate_api_key_scopes(["*"])
        self.assertEqual(ctx.exception.status_code, 400)
        with self.assertRaises(HTTPException) as ctx2:
            validate_api_key_scopes(["superadmin:all"])
        self.assertEqual(ctx2.exception.status_code, 400)
        self.assertEqual(validate_api_key_scopes(["Campaigns:Read", "leads:write"]), ["campaigns:read", "leads:write"])

        sb = MagicMock()
        sb.table.side_effect = lambda t: _make_single_table_mock([{"role": "member"}]) if t == "workspace_members" else _make_single_table_mock([{"name": "Acme"}])
        req = MagicMock()
        req.base_url = "https://api.ele-in.com/"
        req.headers = {}
        with patch("campaigns.backend.routers.elein.get_service_client", return_value=sb):
            with self.assertRaises(HTTPException) as ctx3:
                get_or_create_extension_credentials(request=req, workspace_id="ws_1", user_id="u_member", supabase=sb)
            self.assertEqual(ctx3.exception.status_code, 403)

    def test_h02_waitlist_rejects_javascript_uri_and_frontend_links_sanitized(self):
        from core.backend.services.waitlist_service import WaitlistService

        svc = WaitlistService()
        svc._get_supabase_client = lambda: None
        with self.assertRaises(ValueError):
            svc.submit_lead(email="xss@test.com", full_name="XSS", linkedin_url="javascript:alert(document.domain)")

        unsafe_checks = [
            ("admin/frontend/EleInAdmin.tsx", "href={lead.linkedin_url}"),
            ("core/frontend/components/dashboard/EleInAnalyticsView.tsx", "href={lead.linkedin_url}"),
            ("core/frontend/components/campaigns/AbmMultithreadStudioModal.tsx", "href={m.linkedin_url}"),
            ("core/frontend/components/accounts/RenewSessionModal.tsx", "href={profileUrl}"),
            ("admin/frontend/EleInBilling.tsx", "href={churnHealth.recommendations[0].action_url}"),
        ]
        for rel, needle in unsafe_checks:
            text = (REPO_ROOT / rel).read_text(encoding="utf-8")
            self.assertNotIn(needle, text, f"Unsanitized {needle} remained in {rel}")


class TestSectionH04To07AuthRateLimitRbacTenant(unittest.TestCase):
    def test_h04_cf_connecting_ip_requires_explicit_trusted_proxy_cidr(self):
        from core.backend.api.rate_limit import get_client_ip

        req = MagicMock()
        req.headers = {"cf-connecting-ip": "198.51.100.99", "x-forwarded-for": "203.0.113.5"}
        req.client = MagicMock(host="172.20.0.5")  # Private docker IP, NOT in explicit TRUSTED_PROXY_CIDRS by default
        with patch.dict(os.environ, {"TRUSTED_PROXY_CIDRS": ""}, clear=False):
            ip = get_client_ip(req)
            self.assertNotEqual(ip, "198.51.100.99")

    def test_h04_missing_sub_in_signed_jwt_rejected_401(self):
        from core.backend.api.auth_dep import verify_token_and_get_user_id

        with patch("core.backend.api.auth_dep.SUPABASE_JWT_SECRET", "secret"), \
             patch("jwt.decode", return_value={"aud": "authenticated", "exp": time.time() + 600}):
            with self.assertRaises(HTTPException) as ctx:
                verify_token_and_get_user_id("tok_missing_sub")
            self.assertEqual(ctx.exception.status_code, 401)

    def test_h05_lead_security_guards_and_batch_storage_ceiling(self):
        import asyncio
        from leads.backend.routers.leads import (
            delete_lead_list_async,
            generate_social_draft_endpoint,
            _check_workspace_tier_permission,
        )
        from leads.backend.services.data_hygiene import DataHygieneService
        from leads.backend.services.lead_ingestion_service import execute_bulk_import_leads
        from leads.backend.services.suppression_service import check_lead_suppression

        # 1. delete_lead_list_async blocks non-admin member
        async_sb = MagicMock()
        t_mem = MagicMock()
        for meth in ("select", "eq"):
            getattr(t_mem, meth).return_value = t_mem
        t_mem.execute = AsyncMock(return_value=MagicMock(data=[{"role": "member"}]))
        async_sb.table.return_value = t_mem
        with self.assertRaises(HTTPException) as ctx_del:
            asyncio.run(delete_lead_list_async("list_1", workspace_id="ws_1", user_id="user_m", supabase=async_sb))
        self.assertEqual(ctx_del.exception.status_code, 403)

        # 2. generate_social_draft_endpoint verifies lead ownership BEFORE deducting credits
        sb_social = MagicMock()
        sb_social.table.side_effect = lambda name: (
            _make_single_table_mock([{"tier": "PRO"}]) if name == "workspaces" else _make_single_table_mock([])
        )
        with patch("core.backend.services.credit_service.deduct_credits_safely") as mock_deduct:
            with self.assertRaises(HTTPException) as ctx_lead:
                generate_social_draft_endpoint("foreign_lead", None, workspace_id="ws_pro", supabase=sb_social)
            self.assertEqual(ctx_lead.exception.status_code, 404)
            mock_deduct.assert_not_called()

        # 3. _check_workspace_tier_permission cannot be bypassed with ws-test-* in production
        sb_tier = MagicMock()
        sb_tier.rpc.return_value.execute.return_value = MagicMock(data={"tier": "FREE"})
        env_prod = {k: v for k, v in os.environ.items() if k != "PYTEST_CURRENT_TEST"}
        env_prod["ENVIRONMENT"] = "production"
        with patch.dict(os.environ, env_prod, clear=True):
            with self.assertRaises(HTTPException) as ctx_tier:
                _check_workspace_tier_permission("ws-test-attacker", "can_use_trigger_radar", sb_tier)
            self.assertEqual(ctx_tier.exception.status_code, 402)

        # 4. DataHygieneService blocks suffix-spoofed domain attacker-linkedin.com
        self.assertEqual(DataHygieneService.normalize_linkedin_url("https://attacker-linkedin.com/in/alice"), "")

        # 5. Suppression filter rejects/strips PostgREST injection chars in domain/linkedin
        sb_supp = MagicMock()
        sb_supp.table.return_value = _make_single_table_mock([])
        res_inj = check_lead_suppression(sb_supp, "ws_1", domain="victim.com,id.neq.0)")
        self.assertFalse(res_inj["suppressed"])
        if sb_supp.table.return_value.or_.called:
            or_arg = sb_supp.table.return_value.or_.call_args[0][0]
            self.assertNotIn("(", or_arg)
            self.assertNotIn(")", or_arg)
            self.assertNotIn("id.neq.0", or_arg)
        # Also test direct clean_linkedin_url passing comma into SalesNav/arbitrary string if cleaned
        check_lead_suppression(sb_supp, "ws_1", linkedin_url="https://www.linkedin.com/in/alice,role.eq.owner")
        self.assertTrue(sb_supp.table.return_value.or_.called)
        or_arg2 = sb_supp.table.return_value.or_.call_args[0][0]
        self.assertNotIn(",role.eq.owner", or_arg2)

        # 6. execute_bulk_import_leads enforces current_leads + incoming > max_allowed
        sb_ingest = MagicMock()
        ws_tbl = _make_single_table_mock([{"tier": "FREE"}])
        leads_cnt = MagicMock()
        for m in ("select", "eq", "limit"):
            getattr(leads_cnt, m).return_value = leads_cnt
        leads_cnt.execute.return_value = MagicMock(data=[], count=2495)
        sb_ingest.table.side_effect = lambda name: ws_tbl if name == "workspaces" else leads_cnt
        batch = [{"email": f"u{i}@example.com"} for i in range(10)]
        res = execute_bulk_import_leads(sb_ingest, "list_1", "ws_free", batch)
        self.assertFalse(res["success"])
        self.assertEqual(res["source"], "tier_limit_exceeded")

    def test_h06_and_h07_workspaces_svg_block_and_approvals_workspace_fence(self):
        import jwt as pyjwt
        from admin.backend.routers.workspaces import _is_safe_branding_image_url, get_workspace_webhooks
        from core.backend.api.routers.approvals import magic_approval_handler

        self.assertFalse(_is_safe_branding_image_url("data:image/svg+xml;base64,PHN2Zz4="))
        self.assertTrue(_is_safe_branding_image_url("data:image/png;base64,iVBORw0KGgo="))

        sb = MagicMock()
        sb.table.side_effect = lambda t: _make_single_table_mock([{"role": "member"}]) if t == "workspace_members" else _make_single_table_mock([])
        with patch("admin.backend.routers.workspaces.get_service_client", return_value=sb):
            with self.assertRaises(HTTPException) as ctx:
                get_workspace_webhooks(workspace_id="ws_1", user_id="member_1")
            self.assertEqual(ctx.exception.status_code, 403)

        # Verify magic_approval_handler reject branch scopes update to item_ws
        aq_tbl = _make_single_table_mock([{
            "id": "item_1",
            "workspace_id": "ws_target",
            "status": "pending",
            "metadata": {},
        }])
        sb_app = MagicMock()
        sb_app.table.return_value = aq_tbl
        long_sec = "magic_secret_key_for_testing_section_h_32bytes"
        magic_jwt = pyjwt.encode({"approval_id": "item_1", "action": "reject", "exp": time.time() + 3600}, long_sec, algorithm="HS256")
        with patch.dict(os.environ, {"SUPABASE_JWT_SECRET": long_sec}, clear=False), \
             patch("core.backend.api.auth_dep.get_service_client", return_value=sb_app):
            resp = magic_approval_handler(token=magic_jwt, confirm=True, override_action="reject")
            self.assertEqual(resp.status_code, 200)
            eq_calls = [c.args for c in aq_tbl.eq.call_args_list]
            self.assertIn(("workspace_id", "ws_target"), eq_calls)


class TestSectionH08To12WebhooksUploadsInfraAndServices(unittest.TestCase):
    def test_h08_razorpay_webhook_returns_400_in_prod_on_value_error(self):
        import asyncio
        from core.backend.api.routers.billing import webhook_razorpay

        mock_req = MagicMock()
        mock_req.body = AsyncMock(return_value=b'{"event": "payment.captured", "payload": {"payment": {"entity": {"notes": {}}}}}')
        mock_req.headers = {"X-Razorpay-Signature": "sig"}
        env_prod = {k: v for k, v in os.environ.items() if k != "PYTEST_CURRENT_TEST"}
        env_prod["ENVIRONMENT"] = "production"
        env_prod["RAZORPAY_WEBHOOK_SECRET"] = "sec_123"
        with patch.dict(os.environ, env_prod, clear=True), \
             patch("core.backend.api.routers.billing.hmac.compare_digest", return_value=True):
            with self.assertRaises(HTTPException) as ctx:
                asyncio.run(webhook_razorpay(mock_req))
            self.assertEqual(ctx.exception.status_code, 400)

    def test_h08_hubspot_webhook_returns_503_on_db_error(self):
        import asyncio
        from campaigns.backend.routers.inbound_webhooks import hubspot_inbound_webhook

        req = MagicMock()
        req.headers = {"content-type": "application/json", "content-length": "10"}
        sb = MagicMock()
        sb.table.side_effect = RuntimeError("DB pool down")
        with patch("campaigns.backend.routers.inbound_webhooks.get_service_client", return_value=sb):
            with self.assertRaises(HTTPException) as ctx:
                asyncio.run(hubspot_inbound_webhook("ws_1", req))
            self.assertEqual(ctx.exception.status_code, 503)

    def test_h09_uploads_block_spoofed_extension_and_fake_mp3_in_prod(self):
        import asyncio
        from starlette.datastructures import UploadFile
        from campaigns.backend.routers.elein import upload_campaign_audio, upload_campaign_attachment

        html_png = UploadFile(filename="payload.html", file=io.BytesIO(b"\x89PNG\r\n\x1a\n<html><script>alert(1)</script></html>"), headers={"content-type": "image/png"})
        with self.assertRaises(HTTPException) as ctx_att:
            asyncio.run(upload_campaign_attachment(file=html_png, supabase=MagicMock(), workspace_id="ws_1", user_id="u_1"))
        self.assertEqual(ctx_att.exception.status_code, 400)

        fake_mp3 = UploadFile(filename="voice.mp3", file=io.BytesIO(b"fake-mp3-audio-bytes-header"), headers={"content-type": "audio/mpeg"})
        env_prod = {k: v for k, v in os.environ.items() if k != "PYTEST_CURRENT_TEST"}
        env_prod["ENVIRONMENT"] = "production"
        with patch.dict(os.environ, env_prod, clear=True):
            with self.assertRaises(HTTPException) as ctx_aud:
                asyncio.run(upload_campaign_audio(file=fake_mp3, supabase=MagicMock(), workspace_id="ws_1", user_id="u_1"))
            self.assertEqual(ctx_aud.exception.status_code, 400)

    def test_h10_prod_hides_openapi_and_infra_headers_hardened(self):
        client = TestClient(app, raise_server_exceptions=False)
        env_prod = {k: v for k, v in os.environ.items() if k != "PYTEST_CURRENT_TEST"}
        env_prod["ENVIRONMENT"] = "production"
        with patch.dict(os.environ, env_prod, clear=True):
            for path in ("/openapi.json", "/docs", "/redoc"):
                resp = client.get(path)
                self.assertEqual(resp.status_code, 404, f"{path} was not hidden in production: {resp.status_code}")

        nginx_conf = (REPO_ROOT / "frontend" / "nginx.conf").read_text(encoding="utf-8")
        self.assertIn("Content-Security-Policy", nginx_conf)
        self.assertIn("Cross-Origin-Opener-Policy", nginx_conf)
        dockerfile = (REPO_ROOT / "frontend" / "Dockerfile").read_text(encoding="utf-8")
        self.assertIn("USER nginx", dockerfile)
        vercel = (REPO_ROOT / "vercel.json").read_text(encoding="utf-8")
        self.assertNotIn("up.railway.app", vercel)
        self.assertIn("Cross-Origin-Opener-Policy", vercel)

    def test_h11_assets_ai_zip_agencies_and_onboarding_hardening(self):
        import asyncio
        from knowledge.backend.routers.assets import _sanitize_public_template_nodes, delete_knowledge_asset
        from knowledge.backend.services.elein_ai_service import _resolve_model, ROUTING_CONFIG
        from knowledge.backend.services.code_intelligence_service import CodeIntelligenceService
        from core.backend.api.routers.agencies import export_agency_statement_html
        from admin.backend.routers.onboarding import sanitize_linkedin_url

        # 1. Nested credential & auth_header scrubbing
        nodes = [{"id": "n1", "data": {"auth_header": "Bearer s3cr3t", "headers": {"Authorization": "Bearer abc"}, "custom_config": {"Authorization": "Bearer xyz", "timeout": 10}, "label": "ok"}}]
        cleaned = _sanitize_public_template_nodes(nodes)
        self.assertNotIn("auth_header", cleaned[0]["data"])
        self.assertNotIn("headers", cleaned[0]["data"])
        self.assertNotIn("Authorization", cleaned[0]["data"]["custom_config"])
        self.assertEqual(cleaned[0]["data"]["custom_config"]["timeout"], 10)

        # 2. Safety guard lambda bypass removed
        assets_src = (REPO_ROOT / "knowledge" / "backend" / "routers" / "assets.py").read_text(encoding="utf-8")
        self.assertNotIn("_check_message_safety_guards = lambda", assets_src)

        # 3. Model routing allowlist blocks arbitrary slash strings
        self.assertEqual(_resolve_model("evil/arbitrary-model", task="drafting"), ROUTING_CONFIG["drafting"])

        # 4. Symlink inside ZIP rejected
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as zf:
            zi = zipfile.ZipInfo("evil_link.js")
            zi.external_attr = (0o120777 << 16)
            zf.writestr(zi, b"/etc/passwd")
        with self.assertRaises(ValueError):
            CodeIntelligenceService.analyze_extension_or_archive(buf.getvalue(), "evil.zip")

        # 5. Agency HTML export escapes XSS in accent_color & invoice_number
        def _async_tbl(rows):
            m = MagicMock()
            for meth in ("select", "eq", "limit"):
                getattr(m, meth).return_value = m
            m.execute = AsyncMock(return_value=MagicMock(data=rows))
            return m

        ag_sb = MagicMock()
        ag_sb.table.side_effect = lambda t: (
            _async_tbl([{"id": "stmt_1", "invoice_number": "<script>xss()</script>", "status": "issued", "breakdown_data": {}}])
            if t == "agency_billing_statements"
            else _async_tbl([{"brand_name": "<img onerror=alert(1)>", "accent_color": "\"><script>bad()</script>"}])
        )
        with patch("core.backend.api.routers.agencies._verify_agency_owner_or_admin", new=AsyncMock(return_value=True)):
            resp = asyncio.run(export_agency_statement_html("ag_1", "stmt_1", supabase=ag_sb, user_id="u_1"))
            html_out = resp.body.decode("utf-8")
            self.assertNotIn("<script>xss()", html_out)
            self.assertNotIn("<script>bad()", html_out)
            self.assertIn("#6366f1", html_out)

        # 6. onboarding sanitize_linkedin_url host check
        self.assertIsNone(sanitize_linkedin_url("https://evil.com/linkedin.com/in/x"))

    def test_h12_sns_unsub_proxy_rls_rbac_and_waitlist_hardening(self):
        from integrations.backend.services.esp_webhook_processor import verify_ses_sns_signature
        from campaigns.backend.services.unsubscribe_service import generate_unsubscribe_token, verify_unsubscribe_token
        from core.backend.services.proxy_routing import validate_and_normalize_proxy_host
        from core.backend.services.tenant_guard import audit_tenant_rls_integrity
        from core.backend.services.rbac_guard import RBACGuard
        from core.backend.services.waitlist_service import WaitlistService

        # 1. SNS rejects non-amazonaws cert host and SHA-1
        bad_sns = {
            "Type": "Notification",
            "Message": "hi",
            "MessageId": "1",
            "TopicArn": "arn",
            "Timestamp": "2026-01-01",
            "Signature": "dGVzdA==",
            "SignatureVersion": "2",
            "SigningCertURL": "https://attacker.com/sns.pem",
        }
        self.assertFalse(verify_ses_sns_signature(bad_sns))

        # 2. Expired unsubscribe token rejected
        with patch("campaigns.backend.services.unsubscribe_service.time.time", return_value=1000000.0):
            old_tok = generate_unsubscribe_token("ws_1", "lead_1", "a@b.com", secret="sec")
        self.assertIsNone(verify_unsubscribe_token(old_tok, secret="sec"))

        # 3. Proxy DNS resolution fails closed in prod
        env_prod = {k: v for k, v in os.environ.items() if k != "PYTEST_CURRENT_TEST"}
        env_prod["ENVIRONMENT"] = "production"
        with patch.dict(os.environ, env_prod, clear=True), \
             patch("socket.getaddrinfo", side_effect=socket.gaierror("NXDOMAIN")):
            with self.assertRaises(ValueError):
                validate_and_normalize_proxy_host("nonexistent.invalid")

        # 4. tenant_guard reports live DB RLS failure honestly
        db_rls = MagicMock()
        db_rls.rpc.return_value.execute.return_value = MagicMock(data=[
            {"table_name": "leads", "rls_enabled": False, "has_workspace_id": True, "is_indexed": True}
        ])
        report = audit_tenant_rls_integrity(supabase=db_rls, tables_to_check=["leads"])
        self.assertEqual(report["status"], "WARNING")
        self.assertEqual(report["table_reports"]["leads"]["status"], "NON_COMPLIANT")

        # 5. RBACGuard respects custom permissions without privilege escalation
        self.assertTrue(RBACGuard.has_permission("member", "lead:export", custom_permissions={"lead:export": True}))
        self.assertFalse(RBACGuard.has_permission("manager", "lead:export", custom_permissions={"lead:export": False}))
        self.assertFalse(RBACGuard.has_permission("member", "billing:manage", custom_permissions={"billing:manage": True}))

        # 6. WaitlistService redacts id & company on referral code lookup
        wl = WaitlistService()
        wl._get_supabase_client = lambda: None
        joined = wl.submit_lead(email="priv_test@acme.com", full_name="Secret Name", company="SecretCo")
        ref_lookup = wl.get_lead_status(joined["referral_code"])
        self.assertIsNone(ref_lookup["id"])
        self.assertIsNone(ref_lookup["full_name"])
        self.assertIsNone(ref_lookup["company"])


if __name__ == "__main__":
    unittest.main()
