"""
Comprehensive Regression Suite for Section C Critical Security Fixes (C-01 through C-13).
Follows Ele-in Three-Layer Paranoia & 7-Layer Crucible verification standards.
Every new guard, RBAC boundary, tenant isolation check, replay defense, SSRF check,
and fail-closed crypto/webhook/RPC gate has explicit positive and exploit/negative tests.
"""

import asyncio
import base64
import hashlib
import hmac
import json
import os
import time
import unittest
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from starlette.requests import Request


REPO_ROOT = Path(__file__).resolve().parents[3]


def _make_request(method: str = "GET", path: str = "/api/workspaces/ws_1/billing", headers: dict = None, path_params: dict = None):
    raw_headers = []
    for k, v in (headers or {}).items():
        raw_headers.append((k.lower().encode("latin-1"), str(v).encode("latin-1")))
    scope = {
        "type": "http",
        "method": method,
        "path": path,
        "raw_path": path.encode("latin-1"),
        "headers": raw_headers,
        "path_params": path_params or {},
        "query_string": b"",
        "client": ("127.0.0.1", 12345),
        "scheme": "https",
        "server": ("api.ele-in.com", 443),
    }
    return Request(scope)


# =============================================================================
# C-01: API Key Scope Inference, Cross-Workspace Block & Superadmin Rejection
# =============================================================================
class TestC01ApiKeyRBACAndSuperadminGuard(unittest.TestCase):
    def test_sensitive_paths_require_admin_scopes(self):
        from core.backend.api.auth_dep import _infer_required_scope_for_request

        for path in (
            "/api/workspaces/ws_1",
            "/api/workspaces/ws_1/members",
            "/api/workspaces/ws_1/invites",
            "/api/agencies/ag_1",
            "/api/settings/security",
            "/api/billing/credits/grant",
            "/api/workspaces/ws_1/ip-allowlist",
        ):
            self.assertEqual(
                _infer_required_scope_for_request(_make_request("GET", path)),
                "admin:read",
                f"Expected admin:read for GET {path}",
            )
            self.assertEqual(
                _infer_required_scope_for_request(_make_request("POST", path)),
                "admin:write",
                f"Expected admin:write for POST {path}",
            )

    def test_api_key_lacking_admin_scope_blocked_on_get_current_user_id(self):
        from core.backend.api.auth_dep import get_current_user_id

        req = _make_request(
            "POST",
            "/api/workspaces/ws_1/members",
            headers={"Authorization": "Bearer sk_live_testkey123"},
            path_params={"workspace_id": "ws_1"},
        )
        fake_key = {"id": "k1", "created_by": "user_1", "scopes": ["leads:read"], "mfa_verified": True}
        fake_ws = {"id": "ws_1", "status": "active", "require_2fa": False, "metadata": {}}
        with patch("core.backend.api.auth_dep._resolve_developer_api_key_for_request", return_value=("ws_1", fake_key, fake_ws)):
            with self.assertRaises(HTTPException) as cm:
                get_current_user_id(req)
        self.assertEqual(cm.exception.status_code, 403)
        self.assertIn("admin:write", str(cm.exception.detail))

    def test_require_human_user_id_and_superadmin_block_api_keys(self):
        from core.backend.api.auth_dep import require_human_user_id, require_superadmin

        req = _make_request("GET", "/api/admin/settings", headers={"X-API-Key": "sk_live_testkey123"})
        req.state.is_api_key_auth = True
        with self.assertRaises(HTTPException) as cm1:
            require_human_user_id(req, current_user_id="user_admin")
        self.assertEqual(cm1.exception.status_code, 403)

        with self.assertRaises(HTTPException) as cm2:
            require_superadmin(req, current_user_id="apikey:k1")
        self.assertEqual(cm2.exception.status_code, 403)


# =============================================================================
# C-02 & C-13: Razorpay Order Binding, Replay Block, RBAC & Renewal Pricing
# =============================================================================
class TestC02C13BillingFraudAndRBAC(unittest.IsolatedAsyncioTestCase):
    async def test_verify_payment_rejects_mismatched_order_id_and_pending_placeholder(self):
        from core.backend.api.routers.billing import verify_payment, VerifyPaymentRequest

        req = VerifyPaymentRequest(
            razorpay_order_id="order_attacker_999",
            razorpay_payment_id="pay_legit_1",
            razorpay_signature="sig_any",
            session_id="sess_1",
        )
        for stored_order_id in ("pending_sess_1", "order_victim_111"):
            mock_sb = MagicMock()
            mock_sb.table.return_value.select.return_value.eq.return_value.execute.return_value = MagicMock(
                data=[{
                    "id": "sess_1",
                    "workspace_id": "ws_1",
                    "package_id": "growth_tier",
                    "status": "pending",
                    "provider_order_id": stored_order_id,
                    "amount_cents": 799900,
                }]
            )
            with patch.dict(os.environ, {"RAZORPAY_KEY_SECRET": "test_rzp_secret", "ENVIRONMENT": "development"}):
                with self.assertRaises(HTTPException) as cm:
                    await verify_payment(req, workspace_id="ws_1", supabase=mock_sb)
            self.assertEqual(cm.exception.status_code, 400)
            self.assertIn("Mismatched session provider order ID", str(cm.exception.detail))

    async def test_verify_payment_blocks_replayed_provider_payment_id(self):
        from core.backend.api.routers.billing import verify_payment, VerifyPaymentRequest

        secret = "test_rzp_secret"
        order_id = "order_real_123"
        pay_id = "pay_already_used"
        sig = hmac.new(secret.encode(), f"{order_id}|{pay_id}".encode(), "sha256").hexdigest()
        req = VerifyPaymentRequest(
            razorpay_order_id=order_id,
            razorpay_payment_id=pay_id,
            razorpay_signature=sig,
            session_id="sess_new",
        )
        mock_sb = MagicMock()
        mock_sb.table.return_value.select.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{
                "id": "sess_new",
                "workspace_id": "ws_1",
                "package_id": "growth_tier",
                "status": "pending",
                "provider_order_id": order_id,
                "amount_cents": 799900,
            }]
        )
        # Duplicate provider_payment_id lookup uses .limit(1).execute()
        mock_sb.table.return_value.select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{"id": "sess_old"}]
        )
        with patch.dict(os.environ, {"RAZORPAY_KEY_SECRET": secret, "RAZORPAY_KEY_ID": "", "ENVIRONMENT": "development"}):
            with self.assertRaises(HTTPException) as cm:
                await verify_payment(req, workspace_id="ws_1", supabase=mock_sb)
        self.assertEqual(cm.exception.status_code, 409)

    def test_billing_router_enforces_auth_on_costs_and_owner_admin_rbac_on_mutations(self):
        from core.backend.api.routers import billing

        route_deps = {r.path: r.dependencies for r in billing.router.routes if hasattr(r, "dependencies")}
        for protected_path in ("/checkout", "/verify", "/salvage-offer", "/cancel-subscription", "/reactivate-subscription", "/execute-downgrade-clamp"):
            self.assertTrue(route_deps.get(protected_path), f"Expected RBAC dependency on {protected_path}")

        app = FastAPI()
        app.include_router(billing.router, prefix="/api/billing")
        client = TestClient(app)
        res = client.get("/api/billing/credits/costs")
        self.assertEqual(res.status_code, 401)

    async def test_salvage_starter_downsell_starts_pending_payment_with_zero_credits(self):
        from core.backend.api.routers.billing import apply_salvage_offer, SalvageOfferRequest

        mock_sb = MagicMock()
        inserted_payloads = []

        def tbl_router(name):
            t = MagicMock()
            if name == "workspaces":
                t.select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
                    data=[{"tier": "PRO", "status": "active"}]
                )
            elif name == "billing_transactions":
                t.select.return_value.eq.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
                    data=[]
                )
                t.insert.side_effect = lambda p: (inserted_payloads.append(p) or MagicMock(execute=MagicMock()))
            return t

        mock_sb.table.side_effect = tbl_router
        res = await apply_salvage_offer(
            SalvageOfferRequest(offerType="starter_downsell"),
            workspace_id="ws_1",
            supabase=mock_sb,
        )
        self.assertEqual(res["status"], "checkout_required")
        self.assertEqual(len(inserted_payloads), 1)
        self.assertEqual(inserted_payloads[0]["status"], "pending_payment")
        self.assertEqual(inserted_payloads[0]["credits_added"], 0)

    async def test_reactivate_subscription_raises_500_on_db_error(self):
        from core.backend.api.routers.billing import reactivate_subscription

        mock_sb = MagicMock()
        mock_sb.table.side_effect = RuntimeError("db offline")
        with self.assertRaises(HTTPException) as cm:
            await reactivate_subscription(workspace_id="ws_1", supabase=mock_sb)
        self.assertEqual(cm.exception.status_code, 500)


# =============================================================================
# C-03: Workspace Invite Email Binding & Raw Token Redaction
# =============================================================================
class TestC03WorkspaceInviteSecurity(unittest.TestCase):
    def test_accept_invite_blocks_email_mismatch_and_missing_expiry(self):
        from admin.backend.routers.workspaces import accept_invite, InviteAccept

        mock_svc = MagicMock()
        future_iso = (datetime.now(timezone.utc) + timedelta(days=1)).isoformat()
        mock_svc.table.return_value.select.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{
                "id": "inv_1",
                "workspace_id": "ws_1",
                "email": "victim@company.com",
                "role": "admin",
                "invited_by": "owner_1",
                "expires_at": future_iso,
            }]
        )
        mock_svc.auth.admin.get_user_by_id.return_value = MagicMock(user=MagicMock(email="attacker@evil.com"))

        with patch("admin.backend.routers.workspaces.get_service_client", return_value=mock_svc):
            with self.assertRaises(HTTPException) as cm:
                accept_invite(InviteAccept(token="tok_secret"), user_id="attacker_uid")
        self.assertEqual(cm.exception.status_code, 403)

        # Matching email with missing expires_at must fail closed (400)
        mock_svc.auth.admin.get_user_by_id.return_value = MagicMock(user=MagicMock(email="victim@company.com"))
        mock_svc.table.return_value.select.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{
                "id": "inv_2",
                "workspace_id": "ws_1",
                "email": "victim@company.com",
                "role": "member",
                "invited_by": "owner_1",
                "expires_at": None,
            }]
        )
        with patch("admin.backend.routers.workspaces.get_service_client", return_value=mock_svc):
            with self.assertRaises(HTTPException) as cm2:
                accept_invite(InviteAccept(token="tok_secret"), user_id="victim_uid")
        self.assertEqual(cm2.exception.status_code, 400)

    def test_get_workspace_members_never_selects_invite_tokens_and_hides_invites_from_members(self):
        from admin.backend.routers.workspaces import get_workspace_members

        select_cols = []
        mock_svc = MagicMock()

        def table_router(name):
            tbl = MagicMock()
            if name == "workspace_members":
                tbl.select.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
                    data=[{"role": "member"}]
                )
                tbl.select.return_value.eq.return_value.execute.return_value = MagicMock(
                    data=[{"id": "m1", "user_id": "u1", "role": "member", "created_at": "2026-01-01"}]
                )
            elif name == "profiles":
                tbl.select.return_value.in_.return_value.execute.return_value = MagicMock(
                    data=[{"id": "u1", "full_name": "Alice"}]
                )
            elif name == "workspace_invites":
                def cap_select(cols):
                    select_cols.append(cols)
                    return tbl
                tbl.select.side_effect = cap_select
                tbl.eq.return_value.eq.return_value.execute.return_value = MagicMock(
                    data=[{"id": "i1", "email": "bob@acme.com", "role": "member"}]
                )
            return tbl

        mock_svc.table.side_effect = table_router
        with patch("admin.backend.routers.workspaces.get_service_client", return_value=mock_svc):
            member_res = get_workspace_members("ws_1", user_id="u1")
        self.assertEqual(member_res["invites"], [])

        # Owner sees invites without token column
        def owner_table_router(name):
            tbl = table_router(name)
            if name == "workspace_members":
                tbl.select.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
                    data=[{"role": "owner"}]
                )
            return tbl

        mock_svc.table.side_effect = owner_table_router
        with patch("admin.backend.routers.workspaces.get_service_client", return_value=mock_svc):
            owner_res = get_workspace_members("ws_1", user_id="u1")
        self.assertEqual(len(owner_res["invites"]), 1)
        self.assertEqual(len(select_cols), 1)
        self.assertNotIn("token", select_cols[0].lower())


# =============================================================================
# C-04: Extension Origin Allowlist Static Contract
# =============================================================================
class TestC04ExtensionOriginLockdown(unittest.TestCase):
    def test_extension_manifest_and_scripts_enforce_strict_origin_allowlist(self):
        manifest = json.loads((REPO_ROOT / "extension" / "manifest.json").read_text(encoding="utf-8"))
        host_perms = manifest.get("host_permissions", [])
        self.assertFalse(any(p.startswith("*://") for p in host_perms), "Wildcard *:// prohibited in host_permissions")
        self.assertFalse(any("*.ele-in.com" in p or "*.elein.in" in p for p in host_perms))

        bridge_js = (REPO_ROOT / "extension" / "content-bridge.js").read_text(encoding="utf-8")
        bg_js = (REPO_ROOT / "extension" / "background.js").read_text(encoding="utf-8")
        popup_js = (REPO_ROOT / "extension" / "popup.js").read_text(encoding="utf-8")

        self.assertIn("ALLOWED_WEBAPP_ORIGINS", bridge_js)
        self.assertIn("event.source !== window", bridge_js)
        self.assertIn("normalizeAndValidateApiBase", bg_js)
        self.assertIn("ALLOWED_API_ORIGINS", bg_js)
        self.assertIn("ALLOWED_POPUP_API_ORIGINS", popup_js)


# =============================================================================
# C-05: Deepgram API Key Never Exposed; Signed WS Ticket Enforced
# =============================================================================
class TestC05DeepgramKeyIsolation(unittest.TestCase):
    def test_system_keys_returns_ticket_and_never_exposes_deepgram_key(self):
        from core.backend.api.routers.infrastructure import get_system_keys, _verify_deepgram_ws_ticket

        mock_svc = MagicMock()
        mock_svc.table.return_value.select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{"id": "ws_1", "status": "active"}]
        )
        with patch.dict(os.environ, {"DEEPGRAM_API_KEY": "dg_super_secret_platform_key_999", "DEEPGRAM_WS_TICKET_SECRET": "ticket_sec"}):
            with patch("core.backend.api.routers.infrastructure.get_service_client", return_value=mock_svc):
                res = get_system_keys(workspace_id="ws_1")

            self.assertTrue(res.get("deepgram_configured"))
            self.assertIsNone(res.get("deepgram_key"))
            self.assertNotIn("dg_super_secret_platform_key_999", json.dumps(res))
            ticket = res.get("ws_ticket")
            self.assertTrue(ticket)
            verified = _verify_deepgram_ws_ticket(ticket)
            self.assertIsNotNone(verified)
            self.assertEqual(verified["ws"], "ws_1")
            self.assertIsNone(_verify_deepgram_ws_ticket(ticket + "tampered"))


# =============================================================================
# C-06: Magic Approval Action Override & Atomic Claim Before Enqueue
# =============================================================================
class TestC06ApprovalMagicLinkAndAtomicClaim(unittest.TestCase):
    def test_magic_approval_blocks_supabase_jwt_and_reject_to_approve_override(self):
        import jwt as pyjwt
        from core.backend.api.routers.approvals import magic_approval_handler

        jwt_sec = "9c4e7f1b8d2a056e31c49a7f2b6e8d015c3a7e9b2d4f6a8c0e1b3d5f7a9c2e40"
        sb_jwt = pyjwt.encode({"sub": "u1", "aud": "authenticated", "role": "authenticated"}, jwt_sec, algorithm="HS256")
        with patch.dict(os.environ, {"SUPABASE_JWT_SECRET": jwt_sec}):
            resp1 = magic_approval_handler(token=sb_jwt, confirm=True)
        self.assertEqual(resp1.status_code, 400)

        reject_tok = pyjwt.encode(
            {"approval_id": "app_1", "action": "reject", "exp": int(time.time()) + 300},
            jwt_sec,
            algorithm="HS256",
        )
        with patch.dict(os.environ, {"SUPABASE_JWT_SECRET": jwt_sec}):
            resp2 = magic_approval_handler(token=reject_tok, confirm=True, override_action="approve")
        self.assertEqual(resp2.status_code, 403)

    def test_magic_approval_claims_status_before_enqueue_and_blocks_cross_ws_lead(self):
        import jwt as pyjwt
        from core.backend.api.routers.approvals import magic_approval_handler

        jwt_sec = "9c4e7f1b8d2a056e31c49a7f2b6e8d015c3a7e9b2d4f6a8c0e1b3d5f7a9c2e40"
        tok = pyjwt.encode(
            {"approval_id": "app_1", "action": "approve", "exp": int(time.time()) + 300},
            jwt_sec,
            algorithm="HS256",
        )

        # Case 1: Cross-workspace lead_id rejected with 403 and no enqueue
        mock_sb = MagicMock()
        def tbl(name):
            t = MagicMock()
            if name == "ai_reply_approvals":
                t.select.return_value.eq.return_value.execute.return_value = MagicMock(
                    data=[{"id": "app_1", "status": "pending", "workspace_id": "ws_A", "lead_id": "lead_B", "generated_reply": "Hello there friend"}]
                )
            elif name == "leads":
                t.select.return_value.eq.return_value.execute.return_value = MagicMock(
                    data=[{"id": "lead_B", "workspace_id": "ws_B"}]
                )
            return t
        mock_sb.table.side_effect = tbl

        with patch.dict(os.environ, {"SUPABASE_JWT_SECRET": jwt_sec}), \
             patch("core.backend.api.auth_dep.get_service_client", return_value=mock_sb), \
             patch("core.backend.api.routers.approvals.enqueue_job") as mock_enq:
            resp = magic_approval_handler(token=tok, confirm=True)
        self.assertEqual(resp.status_code, 403)
        mock_enq.assert_not_called()

        # Case 2: Duplicate / lost race claim returns 200 notice without enqueueing
        mock_sb2 = MagicMock()
        def tbl2(name):
            t = MagicMock()
            if name == "ai_reply_approvals":
                t.select.return_value.eq.return_value.execute.return_value = MagicMock(
                    data=[{
                        "id": "app_1",
                        "status": "pending",
                        "workspace_id": "ws_A",
                        "account_id": "acc_1",
                        "generated_reply": "Hi there friend",
                        "lead_id": "lead_A",
                    }]
                )
                t.update.return_value.eq.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(data=[])
            elif name == "leads":
                t.select.return_value.eq.return_value.execute.return_value = MagicMock(
                    data=[{"id": "lead_A", "workspace_id": "ws_A", "linkedin_url": "https://linkedin.com/in/a"}]
                )
            return t
        mock_sb2.table.side_effect = tbl2

        with patch.dict(os.environ, {"SUPABASE_JWT_SECRET": jwt_sec}), \
             patch("core.backend.api.auth_dep.get_service_client", return_value=mock_sb2), \
             patch("core.backend.api.routers.approvals.enqueue_job") as mock_enq2:
            resp2 = magic_approval_handler(token=tok, confirm=True)
        self.assertEqual(resp2.status_code, 200)
        self.assertIn("already resolved concurrently", resp2.body.decode("utf-8"))
        mock_enq2.assert_not_called()


# =============================================================================
# C-07 & C-08: Cross-Tenant ESP DoS, Inbox Injection & Webshare Key Hijack
# =============================================================================
class TestC07C08CrossTenantIsolationAndPostgRESTSafety(unittest.TestCase):
    def test_esp_simulate_blocks_foreign_campaign_id(self):
        from campaigns.backend.routers.elein import api_simulate_esp_event, ESPSimulateRequest

        mock_db = MagicMock()
        mock_db.table.return_value.select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{"id": "camp_victim", "workspace_id": "ws_victim"}]
        )
        req = ESPSimulateRequest(
            event_type="bounce",
            email="lead@example.com",
            provider="sendgrid",
            campaign_id="camp_victim",
        )
        with patch("campaigns.backend.routers.elein._trip_campaign_circuit_breaker") as mock_trip:
            with self.assertRaises(HTTPException) as cm:
                api_simulate_esp_event(req, workspace_id="ws_attacker", db=mock_db)
        self.assertEqual(cm.exception.status_code, 403)
        mock_trip.assert_not_called()

    def test_inbox_resolve_never_uses_or_filter_and_never_matches_foreign_workspace(self):
        from inbox.backend.services.inbox_service import resolve_inbound_lead_and_campaign_context

        or_calls = []
        eq_calls = []

        def table_router(name):
            t = MagicMock()
            t.select.return_value = t
            t.or_.side_effect = lambda expr: (or_calls.append(expr) or t)
            t.eq.side_effect = lambda k, v: (eq_calls.append((name, k, v)) or t)
            t.not_ = MagicMock(is_=lambda *a: t)
            t.limit.return_value = t
            t.execute.return_value = MagicMock(data=[])
            return t

        mock_sb = MagicMock()
        mock_sb.table.side_effect = table_router
        res = resolve_inbound_lead_and_campaign_context(
            mock_sb,
            "ws_A",
            None,
            {"profile_url": "https://linkedin.com/in/x,workspace_id.neq.ws_A"},
        )
        self.assertIsNone(res["lead_id"])
        self.assertEqual(or_calls, [], "PostgREST .or_() injection surface must not be used")
        self.assertTrue(any(tbl == "leads" and col == "workspace_id" and val == "ws_A" for tbl, col, val in eq_calls))

    def test_webshare_webhook_blocks_foreign_workspace_key_and_global_escalation(self):
        from core.backend.api.routers.proxies import _verify_webshare_webhook_secret

        mock_sb = MagicMock()
        mock_sb.table.return_value.select.return_value.in_.return_value.execute.return_value = MagicMock(
            data=[{"api_key": "ws_attacker_secret", "workspace_id": "ws_attacker"}]
        )
        with patch.dict(os.environ, {"WEBSHARE_WEBHOOK_SECRET": "", "WEBSHARE_API_KEY": ""}):
            # Attacker tries to sync victim workspace using attacker's per-workspace secret
            with self.assertRaises(HTTPException) as cm1:
                _verify_webshare_webhook_secret(
                    authorization="Bearer ws_attacker_secret",
                    x_webshare_signature=None,
                    token=None,
                    workspace_id="ws_victim",
                    supabase=mock_sb,
                )
            self.assertEqual(cm1.exception.status_code, 500)

            # Attacker omits workspace_id trying to use their tenant key globally
            with self.assertRaises(HTTPException) as cm2:
                _verify_webshare_webhook_secret(
                    authorization="Bearer ws_attacker_secret",
                    x_webshare_signature=None,
                    token=None,
                    workspace_id=None,
                    supabase=mock_sb,
                )
            self.assertEqual(cm2.exception.status_code, 500)


# =============================================================================
# C-09: SQL Migration Contract Verification
# =============================================================================
class TestC09SQLMigrationLockdownContract(unittest.TestCase):
    def test_migration_139_locks_down_rpcs_waitlist_and_member_policies(self):
        sql = (REPO_ROOT / "backend" / "migrations" / "139_section_c_security_rpc_rls_lockdown.sql").read_text(encoding="utf-8")
        for fn in (
            "public.release_lead_claim",
            "public.activate_campaign_safely",
            "public.check_and_reserve_account_slot",
            "public.increment_account_daily_scrape",
            "public.release_consumed_daily_action",
            "public.atomic_increment_account_daily_action_count",
            "public.increment_waitlist_referral",
        ):
            self.assertIn(fn, sql)
            self.assertIn(f"REVOKE ALL ON FUNCTION {fn}", sql)
        self.assertIn('DROP POLICY IF EXISTS "Allow public read own waitlist entry"', sql)
        self.assertIn('DROP POLICY IF EXISTS "workspace_api_keys_isolation"', sql)
        self.assertIn("SET search_path = public, pg_temp", sql)


# =============================================================================
# C-10: SSRF Guard, HTTP Client Defaults & Fail-Closed Crypto
# =============================================================================
class TestC10SSRFAndFailClosedCrypto(unittest.IsolatedAsyncioTestCase):
    def test_ssrf_guard_blocks_dns_rebinding_across_resolutions(self):
        from core.backend.services.ssrf_guard import validate_outbound_url, SSRFValidationError

        calls = {"n": 0}
        def rebinding_getaddrinfo(host, port, *args, **kwargs):
            calls["n"] += 1
            ip = "93.184.216.34" if calls["n"] == 1 else "93.184.216.35"
            return [(2, 1, 6, "", (ip, 0))]

        with patch("core.backend.services.ssrf_guard.socket.getaddrinfo", side_effect=rebinding_getaddrinfo):
            with self.assertRaises(SSRFValidationError):
                validate_outbound_url("https://example.com/hook")

    async def test_http_client_blocks_metadata_ip_by_default(self):
        from core.backend.services.http_client import async_external_request

        with self.assertRaises(HTTPException) as cm:
            await async_external_request("GET", "http://169.254.169.254/latest/meta-data/")
        self.assertEqual(cm.exception.status_code, 400)

    def test_envelope_decryption_fails_closed_on_corrupted_ciphertext(self):
        from core.backend.services.envelope_encryption import decrypt_envelope, VaultDecryptionError

        with patch.dict(os.environ, {"MASTER_KEK": "a" * 64}):
            for bad in ("v1:gcm:corrupted_data", "v2:byok:corrupted_data", "\\xdeadbeef", "v2:env:bad_b64"):
                with self.assertRaises(VaultDecryptionError):
                    decrypt_envelope(bad, workspace_id="ws_1")

    def test_byok_vault_v2_aad_prevents_cross_workspace_decryption(self):
        from knowledge.backend.services.byok_vault import encrypt_byok_key, decrypt_byok_key, VaultDecryptionError

        with patch.dict(os.environ, {"BYOK_VAULT_SECRET": "super_secret_vault_key_for_testing_123"}):
            cipher = encrypt_byok_key("sk-proj-secret123", workspace_id="ws_owner")
            self.assertTrue(cipher.startswith("v2:byok:"))
            self.assertEqual(decrypt_byok_key(cipher, workspace_id="ws_owner"), "sk-proj-secret123")
            with self.assertRaises(VaultDecryptionError):
                decrypt_byok_key(cipher, workspace_id="ws_attacker")

    def test_webhook_secret_uses_envelope_encryption_and_raw_hmac_string(self):
        from integrations.backend.services.webhook_service import (
            _encrypt_webhook_secret,
            _decrypt_webhook_secret,
            generate_webhook_signature,
        )

        mock_sb = MagicMock()
        mock_sb.table.return_value.select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[]
        )
        ws_id = f"ws_wh_{time.time_ns()}"
        kek = "9c4e7f1b8d2a056e31c49a7f2b6e8d015c3a7e9b2d4f6a8c0e1b3d5f7a9c2e40"
        with patch.dict(os.environ, {"MASTER_KEK": kek, "COOKIE_PRIVATE_KEY": "", "COOKIE_PUBLIC_KEY": ""}):
            enc = _encrypt_webhook_secret("whsec_abc123", workspace_id=ws_id, supabase=mock_sb)
            self.assertTrue(enc.startswith("v2:env:"))
            self.assertEqual(_decrypt_webhook_secret(enc, workspace_id=ws_id, supabase=mock_sb), "whsec_abc123")

        raw_body = '{"event":"lead.replied"}'
        ts_out, sig = generate_webhook_signature(raw_body, "sec_123", "1700000000")
        expected = hmac.new(b"sec_123", f"1700000000.{raw_body}".encode("utf-8"), hashlib.sha256).hexdigest()
        self.assertEqual(ts_out, "1700000000")
        self.assertEqual(sig, expected)


# =============================================================================
# C-11: Agency Farming Caps, Self-Reclaim Block & Fail-Closed Distributed Lock
# =============================================================================
class TestC11AgencyAbuseAndCreditSafety(unittest.IsolatedAsyncioTestCase):
    async def test_pro_user_cannot_create_multiple_agencies_and_cannot_self_reclaim(self):
        from core.backend.api.routers.agencies import (
            create_agency,
            reclaim_agency_credits,
            AgencyCreate,
            CreditReclaimRequest,
        )

        mock_sb = MagicMock()
        def tbl(name):
            t = MagicMock()
            if name == "workspaces":
                t.select.return_value.eq.return_value.execute = AsyncMock(
                    return_value=MagicMock(data=[{"tier": "PRO"}])
                )
                t.select.return_value.eq.return_value.limit.return_value.execute = AsyncMock(
                    return_value=MagicMock(data=[{"id": "ws_master", "agency_id": "ag_1", "data_cleaning_credits": 500}])
                )
            elif name == "agencies":
                t.select.return_value.eq.return_value.execute = AsyncMock(
                    return_value=MagicMock(count=1, data=[{"id": "ag_existing"}])
                )
            return t
        mock_sb.table.side_effect = tbl

        with self.assertRaises(HTTPException) as cm:
            await create_agency(AgencyCreate(name="Second Agency"), supabase=mock_sb, user_id="u1")
        self.assertEqual(cm.exception.status_code, 403)

        # Self-reclaim blocked
        with patch("core.backend.api.routers.agencies._verify_agency_owner_or_admin", new=AsyncMock()), \
             patch("core.backend.api.routers.agencies._resolve_agency_master_workspace", new=AsyncMock(return_value={"id": "ws_master"})):
            with self.assertRaises(HTTPException) as cm2:
                await reclaim_agency_credits(
                    "ag_1",
                    CreditReclaimRequest(client_workspace_id="ws_master", amount=100),
                    supabase=mock_sb,
                    user_id="u1",
                )
        self.assertEqual(cm2.exception.status_code, 400)

    def test_credit_service_rejects_fractional_negative_and_fails_closed_in_prod_lock(self):
        from core.backend.services.credit_service import (
            distributed_workspace_lock,
            deduct_credits,
            refund_credits,
            add_credits,
        )

        mock_sb = MagicMock()
        self.assertFalse(deduct_credits("ws_1", 0.5, "test", supabase_client=mock_sb)["success"])
        self.assertFalse(deduct_credits("ws_1", -5, "test", supabase_client=mock_sb)["success"])
        self.assertFalse(refund_credits("ws_1", -5, "test", supabase_client=mock_sb)["success"])
        self.assertFalse(add_credits("ws_1", 0, "evt_1")["success"])

        # Distributed lock fails closed in production when RPC returns non-bool and fallback_to_memory=False
        env_no_pytest = {k: v for k, v in os.environ.items() if k != "PYTEST_CURRENT_TEST"}
        env_no_pytest["ENVIRONMENT"] = "production"
        mock_sb.rpc.return_value.execute.return_value = MagicMock(data="invalid_non_bool")
        with patch.dict(os.environ, env_no_pytest, clear=True):
            with distributed_workspace_lock("ws_1", blocking=False, supabase=mock_sb, fallback_to_memory=False) as acquired:
                self.assertFalse(acquired)


# =============================================================================
# C-12: Inbound Webhook Fail-Closed, HubSpot v3 Timestamp & Legacy v1 Gate
# =============================================================================
class TestC12InboundWebhookAndHubSpotReplay(unittest.TestCase):
    def test_hubspot_webhook_rejects_stale_v3_timestamp_and_unopted_v1_in_prod(self):
        from campaigns.backend.routers import inbound_webhooks

        app = FastAPI()
        app.include_router(inbound_webhooks.router, prefix="/api/webhooks/inbound")
        client = TestClient(app)

        secret = "hs_secret_123"
        stale_ts_ms = str(int((time.time() - 600) * 1000))
        body_bytes = b'[{"objectId":1,"subscriptionType":"contact.creation"}]'
        full_url = "http://testserver/api/webhooks/inbound/hooks/hubspot/ws_1"
        src_v3 = f"POST{full_url}{body_bytes.decode()}{stale_ts_ms}".encode("utf-8")
        sig_v3 = base64.b64encode(hmac.new(secret.encode(), src_v3, hashlib.sha256).digest()).decode("utf-8")

        mock_sb = MagicMock()
        mock_sb.table.return_value.select.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": "ws_1"}]
        )

        with patch.dict(os.environ, {"ENVIRONMENT": "PRODUCTION", "HUBSPOT_CLIENT_SECRET": secret, "ALLOW_LEGACY_HUBSPOT_V1": ""}), \
             patch("campaigns.backend.routers.inbound_webhooks.get_service_client", return_value=mock_sb):
            # 1. Stale v3 signature rejected (401)
            r1 = client.post(
                "/api/webhooks/inbound/hooks/hubspot/ws_1",
                content=body_bytes,
                headers={
                    "Content-Type": "application/json",
                    "X-HubSpot-Signature-v3": sig_v3,
                    "X-HubSpot-Request-Timestamp": stale_ts_ms,
                },
            )
            self.assertEqual(r1.status_code, 401)

            # 2. Legacy timestamp-less v1 signature blocked in PRODUCTION unless opted in (401)
            sig_v1 = hashlib.sha256(secret.encode("utf-8") + body_bytes).hexdigest()
            r2 = client.post(
                "/api/webhooks/inbound/hooks/hubspot/ws_1",
                content=body_bytes,
                headers={
                    "Content-Type": "application/json",
                    "X-HubSpot-Signature": sig_v1,
                },
            )
            self.assertEqual(r2.status_code, 401)
