"""
Phase 2 Brutal Pentest Remediation Regression Suite.
Covers Batch D (Waitlist PII, Worker liveness, SlowAPI/CORS ordering, Mock Billing & Spend Gates),
Batch E (IDORs, MCP scope/expiration/banned phrases, SSRF IP-pinning),
and Batch F (Studio, Master View, KB, AI Gateway, Personas, Onboarding RBAC).
"""

import os
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

from core.backend.main import app
from core.backend.api.auth_dep import (
    get_current_user_id,
    get_current_workspace,
    get_service_client,
    get_supabase_client,
)
from core.backend.services.credit_service import is_mock_billing_allowed
from core.backend.services.waitlist_service import WaitlistService
from campaigns.backend.services.boomerang_revival_service import enroll_boomerang_or_revival
from campaigns.backend.services.calendar_concierge_service import calculate_conflict_free_slots
from campaigns.backend.services.trigger_radar_service import enroll_lead_from_trigger
from campaigns.backend.services.advocacy_pod_service import _verify_pod_and_account_ownership
from campaigns.backend.routers.event_multimodal_router import (
    ResolveMultimodalAssetPayload,
    resolve_execution_asset_endpoint,
)


class TestPhase2BatchDWaitlistWorkersAndBilling:
    def test_waitlist_referral_lookup_redacts_email_and_pii(self):
        svc = WaitlistService()
        mock_client = MagicMock()
        row = {
            "id": "wl-secret-id",
            "email": "victim@growth.com",
            "full_name": "Victim User",
            "company": "Secret Corp",
            "priority_score": 100,
            "referral_code": "ELEIN999",
            "referrals_count": 2,
            "status": "pending",
            "created_at": datetime.now(timezone.utc).isoformat(),
        }
        chain = MagicMock()
        for m in ("select", "eq", "gt", "order", "limit"):
            getattr(chain, m).return_value = chain
        chain.execute.return_value = MagicMock(data=[row], count=1)
        mock_client.table.return_value = chain

        with patch.object(svc, "_get_supabase_client", return_value=mock_client):
            res = svc.get_lead_status("ELEIN999")

        assert res is not None
        assert res["email"] == "v***@growth.com"
        assert "victim@growth.com" not in str(res)
        assert res["id"] is None
        assert res["full_name"] is None
        assert res["company"] is None

    def test_allow_mock_billing_false_overrides_pytest_and_prod_blocks_true(self):
        with patch.dict(os.environ, {"ENVIRONMENT": "test", "ALLOW_MOCK_BILLING": "false"}, clear=False):
            assert is_mock_billing_allowed() is False
        with patch.dict(os.environ, {"ENVIRONMENT": "production", "ALLOW_MOCK_BILLING": "true"}, clear=False):
            assert is_mock_billing_allowed() is False
        with patch.dict(os.environ, {"ENVIRONMENT": "prod", "ALLOW_MOCK_BILLING": "true"}, clear=False):
            assert is_mock_billing_allowed() is False

    def test_infrastructure_workers_requires_superadmin(self):
        mock_sb = MagicMock()
        tbl = MagicMock()
        for m in ("select", "eq", "is_"):
            getattr(tbl, m).return_value = tbl
        tbl.execute.return_value = MagicMock(data=[])
        mock_sb.table.return_value = tbl

        app.dependency_overrides[get_current_workspace] = lambda: "ws-phase2-workers"
        app.dependency_overrides[get_current_user_id] = lambda: "user-not-superadmin"
        app.dependency_overrides[get_service_client] = lambda: mock_sb
        try:
            with TestClient(app) as client:
                resp = client.get("/api/system/workers")
                assert resp.status_code == 403
        finally:
            app.dependency_overrides.clear()

    def test_health_check_cron_uses_get_user_by_id(self):
        from core.backend.services.health_check_cron import _send_disconnect_email

        mock_sb = MagicMock()
        mock_sb.auth.admin.get_user_by_id.return_value = MagicMock(
            user=MagicMock(email="owner@ele-in.com")
        )
        with patch.dict(os.environ, {"RESEND_API_KEY": "re_test_123"}, clear=False), \
             patch("core.backend.services.health_check_cron.requests.post", return_value=MagicMock(status_code=200)) as mock_post:
            _send_disconnect_email("owner-uuid-1", "Alice <script>", mock_sb)

        mock_sb.auth.admin.get_user_by_id.assert_called_once_with("owner-uuid-1")
        assert mock_post.called

    def test_slowapi_swallow_errors_and_cors_wraps_security_middleware(self):
        from core.backend.core.security import limiter
        from starlette.middleware.cors import CORSMiddleware

        assert limiter._swallow_errors is True
        assert limiter._in_memory_fallback_enabled is True
        # Outer-most user middleware wraps inner SlowAPI/CORS layers cleanly (CORS executes before SlowAPI 429s)
        mw_classes = [m.cls for m in app.user_middleware]
        assert CORSMiddleware in mw_classes
        assert mw_classes.index(CORSMiddleware) < len(mw_classes) - 1

    def test_resolve_execution_asset_validates_type_and_charges_credits(self):
        mock_sb = MagicMock()
        mock_sb.rpc.return_value.execute.return_value = MagicMock(data={"tier": "PRO", "credits": 50})
        bad_payload = ResolveMultimodalAssetPayload(
            lead_name="Alice",
            company="Acme",
            asset_type="hologram",
        )
        with pytest.raises(HTTPException) as bad_exc:
            resolve_execution_asset_endpoint(
                payload=bad_payload,
                workspace_id="ws-phase2-mm",
                supabase=mock_sb,
            )
        assert bad_exc.value.status_code == 400

        with patch("campaigns.backend.routers.event_multimodal_router.check_overdraft_allowance", return_value=(True, 50, "ok")), \
             patch("campaigns.backend.routers.event_multimodal_router.deduct_credits", return_value={"success": True, "balance": 48}) as mock_deduct, \
             patch("campaigns.backend.routers.event_multimodal_router.refund_credits") as mock_refund, \
             patch("campaigns.backend.routers.event_multimodal_router.resolve_multimodal_asset_for_execution", return_value={"status": "ready", "duplicate_prevented": True}):
            res = resolve_execution_asset_endpoint(
                payload=ResolveMultimodalAssetPayload(lead_name="Alice", company="Acme", asset_type="voice_script"),
                workspace_id="ws-phase2-mm",
                supabase=mock_sb,
            )
            assert res["status"] == "ready"
            assert mock_deduct.call_args.kwargs["amount"] == 2
            assert mock_refund.call_args.kwargs["amount"] == 2


class TestPhase2BatchEIDORsMCPAndSSRF:
    def test_boomerang_enroll_blocks_cross_tenant_campaign(self):
        ws_id = "11111111-1111-4111-8111-111111111111"
        mock_sb = MagicMock()

        def table_router(name):
            tbl = MagicMock()
            for m in ("select", "eq", "limit"):
                getattr(tbl, m).return_value = tbl
            if name == "campaigns":
                tbl.execute.return_value = MagicMock(data=[{"id": "22222222-2222-4222-8222-222222222222", "workspace_id": "other-ws"}])
            else:
                tbl.execute.return_value = MagicMock(data=[{"id": "item-1", "workspace_id": ws_id}])
            return tbl

        mock_sb.table.side_effect = table_router
        with pytest.raises(PermissionError, match="Cross-workspace campaign enrollment denied"):
            enroll_boomerang_or_revival(
                workspace_id=ws_id,
                item_id="jc-001",
                item_type="job_change",
                campaign_id="22222222-2222-4222-8222-222222222222",
                supabase=mock_sb,
            )

    def test_calendar_concierge_scopes_meeting_bookings_by_workspace(self):
        mock_sb = MagicMock()
        in_calls = []

        def table_router(name):
            tbl = MagicMock()
            tbl.select.return_value = tbl
            tbl.eq.return_value = tbl

            def capture_in(col, vals):
                in_calls.append((name, col, list(vals)))
                return tbl

            tbl.in_.side_effect = capture_in
            tbl.execute.return_value = MagicMock(data=[])
            return tbl

        mock_sb.table.side_effect = table_router
        slots = calculate_conflict_free_slots(
            rep_email="rep@ele-in.com",
            workspace_id="ws-tenant-isolated",
            supabase=mock_sb,
        )
        assert len(slots) == 3
        assert any(c[0] == "meeting_bookings" and c[1] == "workspace_id" and "ws-tenant-isolated" in c[2] for c in in_calls)

    def test_trigger_radar_blocks_ws_default_and_cross_tenant_campaign_outside_pytest(self):
        mock_sb = MagicMock()
        def table_router(name):
            tbl = MagicMock()
            for m in ("select", "eq", "in_", "limit"):
                getattr(tbl, m).return_value = tbl
            if name == "campaigns":
                tbl.execute.return_value = MagicMock(data=[{"id": "camp-foreign", "workspace_id": "other-ws"}])
            else:
                tbl.execute.return_value = MagicMock(data=[{"id": "trig-nonexistent", "workspace_id": "ws-default"}])
            return tbl
        mock_sb.table.side_effect = table_router

        with patch.dict(os.environ, {"PYTEST_CURRENT_TEST": ""}, clear=False):
            with pytest.raises(PermissionError):
                enroll_lead_from_trigger(
                    trigger_event_id="trig-nonexistent",
                    campaign_id="camp-foreign",
                    workspace_id="ws-real-tenant",
                    supabase=mock_sb,
                )

    def test_advocacy_pod_ownership_fails_closed_on_missing_account(self):
        mock_sb = MagicMock()

        def table_router(name):
            tbl = MagicMock()
            for m in ("select", "eq", "limit"):
                getattr(tbl, m).return_value = tbl
            if name == "advocacy_pods":
                tbl.execute.return_value = MagicMock(data=[{"id": "pod-1", "workspace_id": "ws-1"}])
            else:
                tbl.execute.return_value = MagicMock(data=[])
            return tbl

        mock_sb.table.side_effect = table_router
        with pytest.raises(PermissionError, match="sender account"):
            _verify_pod_and_account_ownership("ws-1", "pod-1", account_id="acc-other-tenant", supabase=mock_sb)

    def test_mcp_authenticate_checks_expiry_revocation_scopes_and_banned_phrases(self):
        import importlib.util
        import pathlib

        mcp_path = pathlib.Path(__file__).resolve().parents[3] / "mcp" / "server.py"
        spec = importlib.util.spec_from_file_location("elein_mcp_server", mcp_path)
        mcp_server = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mcp_server)

        def make_key_sb(row):
            sb = MagicMock()
            tbl = MagicMock()
            tbl.select.return_value = tbl
            tbl.eq.return_value = tbl
            tbl.limit.return_value = tbl
            tbl.execute.return_value = MagicMock(data=[row])
            sb.table.return_value = tbl
            return sb

        expired = (datetime.now(timezone.utc) - timedelta(hours=1)).isoformat()
        with patch.dict(os.environ, {"ELEIN_API_KEY": "sk_test_mcp"}, clear=False):
            with patch.object(mcp_server, "get_supabase", return_value=make_key_sb({
                "workspace_id": "ws-mcp",
                "is_active": True,
                "revoked_at": "2026-01-01T00:00:00Z",
                "scopes": ["campaigns:read"],
            })):
                with pytest.raises(ValueError, match="revoked"):
                    mcp_server.authenticate("campaigns:read")

            with patch.object(mcp_server, "get_supabase", return_value=make_key_sb({
                "workspace_id": "ws-mcp",
                "is_active": True,
                "revoked_at": None,
                "expires_at": expired,
                "scopes": ["campaigns:read"],
            })):
                with pytest.raises(ValueError, match="expired"):
                    mcp_server.authenticate("campaigns:read")

            with patch.object(mcp_server, "get_supabase", return_value=make_key_sb({
                "workspace_id": "ws-mcp",
                "is_active": True,
                "revoked_at": None,
                "expires_at": None,
                "scopes": ["campaigns:read"],
            })):
                with pytest.raises(ValueError, match="scope"):
                    mcp_server.authenticate("campaigns:write")

            # Banned phrase lookup raises before touching headless pool
            sb = MagicMock()
            def tbl_side_effect(name):
                t = MagicMock()
                for m in ("select", "eq", "limit"):
                    getattr(t, m).return_value = t
                if name == "accounts":
                    t.execute.return_value = MagicMock(data=[{"id": "acc-1"}])
                elif name == "knowledge_synthesis":
                    t.execute.return_value = MagicMock(data=[{"banned_phrases": "synergy"}])
                return t
            sb.table.side_effect = tbl_side_effect
            with patch.object(mcp_server, "authenticate", return_value="ws-mcp"), \
                 patch.object(mcp_server, "get_supabase", return_value=sb), \
                 patch("knowledge.backend.services.elein_ai_service.enforce_banned_phrases", return_value=""):
                with pytest.raises(ValueError, match="banned phrases"):
                    mcp_server.elein_send_linkedin_message(
                        "acc-1",
                        "https://www.linkedin.com/in/alice",
                        "Let us leverage synergy",
                    )


class TestPhase2BatchFRBACCoverage:
    @pytest.mark.parametrize(
        "method,path,body,denied_role",
        [
            ("POST", "/api/elein/abm/accounts/create-or-map", {"company_name": "Acme", "domain": "acme.com"}, "sender"),
            ("POST", "/api/elein/bandit/select-variant", {}, "sender"),
            ("POST", "/api/elein/boomerang/enroll", {"item_id": "1", "item_type": "job_change"}, "sender"),
            ("POST", "/api/elein/calendar/confirm", {"confirmation_token": "t", "selected_slot_iso": "2026-10-10T10:00:00Z"}, "sender"),
            ("POST", "/api/elein/crm-sync/accounts", {"domain": "acme.com", "company_name": "Acme"}, "sender"),
            ("POST", "/api/elein/displacement/generate-pitch", {"target_company": "Acme", "target_contact_name": "A", "target_contact_title": "VP", "incumbent_vendor": "apollo"}, "sender"),
            ("POST", "/api/elein/warmup/mailboxes", {"email": "a@example.com"}, "sender"),
            ("POST", "/api/elein/waterfall/enrich-single", {"lead_name": "Alice", "company_domain": "acme.com"}, "sender"),
            ("POST", "/api/elein/prewarm/resolve-execution-status", {"lead_id": "1"}, "sender"),
            ("POST", "/api/master-view/stats/export/pdf", {}, "sender"),
            ("POST", "/api/master-view/funnel-leads", {"stage": "contacted"}, "sender"),
            ("POST", "/api/assets/knowledge/upload/url", {"url": "https://example.com"}, "sender"),
            ("POST", "/api/knowledge/icp/record-outcome", {"signal_name": "vp", "won": True}, "sender"),
            ("POST", "/api/elein/inbox/classify-intent", {"text": "interested"}, "analyst"),
            ("GET", "/api/knowledge/ai/telemetry", None, "sender"),
            ("POST", "/api/knowledge/personas", {"name": "VP"}, "sender"),
            ("POST", "/api/knowledge/test-objection", {"message": "too expensive"}, "sender"),
        ],
    )
    def test_low_privilege_roles_receive_403_on_protected_routes(self, method, path, body, denied_role):
        mock_sb = MagicMock()
        mock_sb.rpc.return_value.execute.return_value = MagicMock(data={"tier": "PRO"})

        def sync_table_router(name):
            tbl = MagicMock()
            for m in ("select", "eq", "in_", "limit", "single"):
                getattr(tbl, m).return_value = tbl
            if name == "workspaces":
                tbl.execute.return_value = MagicMock(data=[{"id": "ws-phase2-rbac", "tier": "PRO", "subscription_tier": "PRO"}])
            else:
                tbl.execute.return_value = MagicMock(data=[])
            return tbl

        mock_sb.table.side_effect = sync_table_router
        mock_async_sb = MagicMock()
        mock_async_tbl = MagicMock()
        for m in ("select", "eq"):
            getattr(mock_async_tbl, m).return_value = mock_async_tbl
        mock_async_tbl.execute = AsyncMock(return_value=MagicMock(data=[]))
        mock_async_sb.table.return_value = mock_async_tbl

        app.dependency_overrides[get_current_workspace] = lambda: "ws-phase2-rbac"
        app.dependency_overrides[get_current_user_id] = lambda: "user-phase2-rbac"
        app.dependency_overrides[get_service_client] = lambda: mock_sb
        app.dependency_overrides[get_supabase_client] = lambda: mock_sb
        try:
            with patch("core.backend.api.auth_dep.get_workspace_role", return_value=denied_role), \
                 patch("core.backend.api.auth_dep.get_async_service_client", new=AsyncMock(return_value=mock_async_sb)):
                with TestClient(app) as client:
                    if method == "GET":
                        resp = client.get(path)
                    else:
                        resp = client.post(path, json=body)
                    assert resp.status_code == 403, f"Expected 403 for {denied_role} on {method} {path}, got {resp.status_code}: {resp.text}"
        finally:
            app.dependency_overrides.clear()
