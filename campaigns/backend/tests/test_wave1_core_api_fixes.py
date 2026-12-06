"""
Wave 1C Core API Remediation Test Suite (Three-Layer Logic Architecture: L0, L1, L2).

Covers all fixes across:
- core/backend/services/tier_guard.py
- core/backend/services/ssrf_guard.py
- core/backend/api/rate_limit.py
- core/backend/api/auth_dep.py
- campaigns/backend/routers/elein.py
- campaigns/backend/routers/unsubscribe.py
- campaigns/backend/routers/master_view.py
- campaigns/backend/routers/inbound_webhooks.py
"""

import asyncio
import hashlib
import json
import os
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _make_req(headers=None, query_params=None, path="/api/elein/campaigns", method="GET", host="127.0.0.1"):
    req = MagicMock()
    req.headers = headers or {}
    req.query_params = query_params or {}
    req.url = SimpleNamespace(path=path)
    req.method = method
    req.client = SimpleNamespace(host=host)
    req.state = SimpleNamespace()
    return req


def _mock_lock(acquired: bool = True):
    cm = MagicMock()
    cm.__enter__ = MagicMock(return_value=acquired)
    cm.__exit__ = MagicMock(return_value=False)
    return cm


# ===========================================================================
# 1. tier_guard.py
# ===========================================================================

class TestTierGuardWave1C:
    def test_l1_fails_closed_503_when_supabase_none_or_db_error(self):
        from core.backend.services.tier_guard import require_tier
        dep = require_tier("can_use_enrichment", min_tier="PRO")

        with pytest.raises(HTTPException) as exc:
            dep(workspace_id="ws-1", supabase=None)
        assert exc.value.status_code == 503

        bad_db = MagicMock()
        bad_db.table.return_value.select.return_value.eq.return_value.execute.side_effect = RuntimeError("db down")
        with pytest.raises(HTTPException) as exc2:
            dep(workspace_id="ws-1", supabase=bad_db)
        assert exc2.value.status_code == 503

    def test_l0_l2_normalizes_tier_aliases_and_agency_hierarchy(self):
        from core.backend.services.tier_guard import require_tier

        def _db_with_tier(t):
            db = MagicMock()
            db.table.return_value.select.return_value.eq.return_value.execute.return_value = SimpleNamespace(data=[{"tier": t}])
            return db

        # GROWTH normalizes to PRO and satisfies min_tier="PRO"
        dep_pro = require_tier("can_use_enrichment", min_tier="PRO")
        assert dep_pro(workspace_id="ws-1", supabase=_db_with_tier("growth")) is True

        # AGENCY supersedes PRO
        assert dep_pro(workspace_id="ws-1", supabase=_db_with_tier("agency")) is True

        # PRO cannot access AGENCY feature
        dep_agency = require_tier("can_use_agency_subaccounts", min_tier="AGENCY")
        with pytest.raises(HTTPException) as exc:
            dep_agency(workspace_id="ws-1", supabase=_db_with_tier("PRO"))
        assert exc.value.status_code == 402


# ===========================================================================
# 2. ssrf_guard.py
# ===========================================================================

class TestSSRFGuardWave1C:
    @pytest.mark.parametrize(
        "url",
        [
            "https://user:pass@evil.example.com/hook",
            "https://evil.com\\@127.0.0.1/",
            "https://example.com/\r\nX-Injected: true",
            "https://example.com/\x00",
            "http://127.0.0.1./hook",
            "http://localhost./hook",
            "http://[64:ff9b::7f00:1]/",
            "http://[::127.0.0.1]/",
            "http://[2002:7f00:0001::1]/",
            "http://[2001:0:5ef5:79fb::1]/",
            "http://100.64.0.1/internal",
            "http://127.1/admin",
            "http://0.0.0.0/",
        ],
    )
    def test_l1_l2_blocks_bypass_encodings_and_special_ips(self, url):
        from core.backend.services.ssrf_guard import SSRFValidationError, validate_outbound_url
        with pytest.raises(SSRFValidationError):
            validate_outbound_url(url)

    def test_l1_dns_rebinding_detected_between_double_pass_resolution(self):
        from core.backend.services.ssrf_guard import SSRFValidationError, resolve_and_validate_outbound_url

        # First lookup returns public IP, second lookup rebinds to loopback
        side_effects = [
            [(2, 1, 6, "", ("93.184.216.34", 443))],
            [(2, 1, 6, "", ("127.0.0.1", 443))],
        ]
        with patch("core.backend.services.ssrf_guard.socket.getaddrinfo", side_effect=side_effects):
            with pytest.raises(SSRFValidationError):
                resolve_and_validate_outbound_url("https://rebind.example.com/webhook")


# ===========================================================================
# 3. rate_limit.py
# ===========================================================================

class TestRateLimitWave1C:
    def test_l1_ignores_untrusted_headers_and_reads_only_verified_state(self):
        from core.backend.api.rate_limit import get_client_workspace

        # Request with forged X-Workspace-Id header but unverified request.state.workspace_id (MagicMock / None)
        req = _make_req(headers={"x-workspace-id": "ws-victim"}, query_params={"workspace_id": "ws-victim"})
        req.state = MagicMock()  # unconfigured MagicMock attribute must NOT leak string
        assert get_client_workspace(req) is None

        # When server auth populates verified str on request.state.workspace_id, it is used
        req2 = _make_req(headers={"x-workspace-id": "ws-forged"})
        req2.state = SimpleNamespace(workspace_id="ws-verified-123")
        assert get_client_workspace(req2) == "ws-verified-123"

    def test_l0_rate_limiter_normalizes_tier_via_sliding_window(self):
        from core.backend.api.rate_limit import sliding_window_rate_limit

        mock_db = MagicMock()
        mock_db.table.return_value.select.return_value.eq.return_value.execute.return_value = SimpleNamespace(
            data=[{"tier": "growth"}]
        )
        req = _make_req(path="/api/elein/campaigns", host="203.0.113.50")
        req.state = SimpleNamespace(workspace_id="ws-growth-rl-test", user_id="u-1")
        dep = sliding_window_rate_limit(max_requests=2, window_seconds=60, scope="workspace")
        with patch("core.backend.api.rate_limit._get_optional_service_client", return_value=mock_db):
            # Growth normalizes to PRO (3x multiplier -> 6 reqs), so 3 consecutive calls succeed without 429
            assert dep(req, supabase=mock_db) is True
            assert dep(req, supabase=mock_db) is True
            assert dep(req, supabase=mock_db) is True


# ===========================================================================
# 4. auth_dep.py
# ===========================================================================

class TestAuthDepWave1C:
    def test_l1_xff_rightmost_untrusted_ip_selected(self):
        from core.backend.api.auth_dep import _extract_client_ip
        req = _make_req(headers={"x-forwarded-for": "1.2.3.4, 203.0.113.99"}, host="127.0.0.1")
        # Spoofed leftmost 1.2.3.4 must not beat rightmost client hop
        assert _extract_client_ip(req) == "203.0.113.99"

    def test_l1_api_key_rejects_expired_and_disallowed_scope(self):
        from core.backend.api.auth_dep import verify_developer_api_key

        raw_key = "sk_live_test_secret_value_123"
        key_hash = hashlib.sha256(raw_key.encode()).hexdigest()

        expired_db = MagicMock()
        expired_db.table.return_value.select.return_value.contains.return_value.limit.return_value.execute.return_value = SimpleNamespace(
            data=[{
                "id": "ws-1",
                "metadata": {
                    "developer_api_keys": [{
                        "id": "k1",
                        "key_hash": key_hash,
                        "is_active": True,
                        "expires_at": "2020-01-01T00:00:00+00:00",
                        "scopes": ["all"],
                    }]
                }
            }]
        )
        with patch("core.backend.api.auth_dep.get_service_client", return_value=expired_db):
            with pytest.raises(HTTPException) as exc:
                verify_developer_api_key(raw_key)
            assert exc.value.status_code == 401

        read_only_db = MagicMock()
        read_only_db.table.return_value.select.return_value.contains.return_value.limit.return_value.execute.return_value = SimpleNamespace(
            data=[{
                "id": "ws-1",
                "metadata": {
                    "developer_api_keys": [{
                        "id": "k2",
                        "key_hash": key_hash,
                        "is_active": True,
                        "scopes": ["leads:read"],
                    }]
                }
            }]
        )
        with patch("core.backend.api.auth_dep.get_service_client", return_value=read_only_db):
            with pytest.raises(HTTPException) as exc2:
                verify_developer_api_key(raw_key, required_scope="campaigns:write")
            assert exc2.value.status_code == 403

    def test_l1_multi_workspace_union_fails_closed_when_header_omitted(self):
        from core.backend.api.auth_dep import get_current_workspace

        req = _make_req(headers={"Authorization": "Bearer jwt-tok"}, method="POST")
        mock_async_db = MagicMock()
        mock_async_db.auth.get_user = AsyncMock(return_value=SimpleNamespace(user=SimpleNamespace(id="user-1")))

        def _table(name):
            tbl = MagicMock()
            if name == "workspace_members":
                tbl.select.return_value.eq.return_value.order.return_value.limit.return_value.execute = AsyncMock(
                    return_value=SimpleNamespace(data=[{"workspace_id": "ws-member"}])
                )
            elif name == "workspaces":
                tbl.select.return_value.eq.return_value.limit.return_value.execute = AsyncMock(
                    return_value=SimpleNamespace(data=[{"id": "ws-owned"}])
                )
            return tbl

        mock_async_db.table.side_effect = _table

        with patch("core.backend.api.auth_dep.verify_jwt", return_value=SimpleNamespace(id="user-1", workspace_id="", email="u@test.com")):
            with pytest.raises(HTTPException) as exc:
                asyncio.run(get_current_workspace(req, supabase=mock_async_db))
            assert exc.value.status_code in (400, 403)

    def test_l1_sk_live_never_falls_back_to_owner_id(self):
        from core.backend.api.auth_dep import get_current_user_id

        req = _make_req(headers={"x-api-key": "sk_live_fake_key"})
        resolved = ("ws-1", {"id": "k-no-creator"}, {"id": "ws-1", "owner_id": "owner-real", "metadata": {}})
        with patch("core.backend.api.auth_dep._resolve_developer_api_key_for_request", return_value=resolved):
            uid = get_current_user_id(req)
            assert uid != "owner-real"
            assert uid.startswith("apikey:")

    def test_l1_jwt_cache_ttl_clamped_below_exp_and_service_client_503(self):
        from core.backend.api.auth_dep import _compute_safe_token_cache_ttl, get_service_client

        now = time.time()
        with pytest.raises(HTTPException) as exc:
            _compute_safe_token_cache_ttl({"exp": now - 5}, now)
        assert exc.value.status_code == 401

        ttl = _compute_safe_token_cache_ttl({"exp": now + 10}, now)
        assert 0 < ttl <= 10

        with patch("core.backend.api.auth_dep._service_client", None), \
             patch("core.backend.api.auth_dep.SUPABASE_URL", None), \
             patch("core.backend.api.auth_dep.SUPABASE_KEY", None), \
             patch.dict(os.environ, {"SUPABASE_URL": "", "SUPABASE_SERVICE_KEY": "", "SUPABASE_KEY": ""}, clear=False):
            with pytest.raises(HTTPException) as exc2:
                get_service_client()
            assert exc2.value.status_code == 503


# ===========================================================================
# 5. elein.py
# ===========================================================================

class TestEleInCoreLifecycleWave1C:
    def test_l2_campaign_invalid_status_and_completed_reactivation_blocked(self):
        from pydantic import ValidationError
        from campaigns.backend.routers.elein import CampaignCreate, create_campaign, update_campaign

        mock_db = MagicMock()
        # 1) Schema-level Literal enum rejects invalid status immediately
        with pytest.raises(ValidationError):
            CampaignCreate(name="Bad", status="INVALID_STATE", nodes=[], edges=[])

        # 2) Router-level defense-in-depth rejects invalid/bypassed status with 422
        bypassed_payload = CampaignCreate.model_construct(name="Bad", status="INVALID_STATE", nodes=[], edges=[], senders=[], metadata={})
        with pytest.raises(HTTPException) as exc:
            create_campaign(bypassed_payload, request=None, supabase=mock_db, workspace_id="ws-1", user_id="u-1", _rbac="owner")
        assert exc.value.status_code == 422

        # 3) COMPLETED -> ACTIVE blocked in update_campaign
        mock_db.table.return_value.select.return_value.eq.return_value.eq.return_value.execute.return_value = SimpleNamespace(
            data=[{"id": "c1", "status": "COMPLETED", "name": "Done"}]
        )
        upd_payload = CampaignCreate(name="Reopen", status="ACTIVE", nodes=[], edges=[])
        with pytest.raises(HTTPException) as exc2:
            update_campaign("c1", upd_payload, workspace_id="ws-1", client=mock_db, _rbac="owner")
        assert exc2.value.status_code == 400

    def test_l0_create_campaign_active_runs_activation_core_and_preserves_omitted_status(self):
        from campaigns.backend.routers.elein import CampaignCreate, create_campaign, update_campaign

        def _create_table(name):
            t = MagicMock()
            if name == "workspaces":
                t.select.return_value.eq.return_value.execute.return_value = SimpleNamespace(data=[{"tier": "PRO"}])
            elif name == "campaigns":
                t.select.return_value.eq.return_value.eq.return_value.execute.return_value = SimpleNamespace(data=[], count=0)
                t.insert.return_value.execute.return_value = SimpleNamespace(data=[{"id": "camp-new"}])
            elif name == "accounts":
                t.select.return_value.eq.return_value.in_.return_value.execute.return_value = SimpleNamespace(data=[{"id": "acc-1"}])
            return t

        mock_db = MagicMock()
        mock_db.table.side_effect = _create_table
        mock_db.rpc.side_effect = RuntimeError("no rpc")

        with patch("campaigns.backend.routers.elein._activate_campaign_core", return_value={"status": "ACTIVE", "id": "camp-new"}) as mock_act:
            payload = CampaignCreate(
                name="Launch Direct",
                status="ACTIVE",
                senders=["acc-1"],
                nodes=[{"id": "n1", "type": "send_connection_request", "data": {}, "position": {"x": 0, "y": 0}}],
                edges=[],
            )
            res = create_campaign(payload, request=None, supabase=mock_db, workspace_id="ws-1", user_id="u-1", _rbac="owner")
            mock_act.assert_called_once()
            assert res.status == "ACTIVE"

        # update_campaign when status omitted keeps existing ACTIVE instead of resetting to DRAFT
        upd_payloads = []

        def _table(name):
            t = MagicMock()
            if name == "campaigns":
                t.select.return_value.eq.return_value.eq.return_value.execute.return_value = SimpleNamespace(
                    data=[{"id": "c1", "status": "ACTIVE", "name": "Live", "nodes_json": []}]
                )
                def _upd(data):
                    upd_payloads.append(data)
                    m = MagicMock()
                    m.eq.return_value.eq.return_value.execute.return_value = SimpleNamespace(data=[data])
                    return m
                t.update.side_effect = _upd
            elif name == "workspaces":
                t.select.return_value.eq.return_value.execute.return_value = SimpleNamespace(data=[{"tier": "PRO"}])
            elif name == "campaign_versions":
                t.select.return_value.eq.return_value.order.return_value.limit.return_value.execute.return_value = SimpleNamespace(data=[{"id": "v1", "version": 1}])
                t.insert.return_value.execute.return_value = SimpleNamespace(data=[{"id": "v2"}])
            return t

        db2 = MagicMock()
        db2.table.side_effect = _table
        partial = CampaignCreate(
            name="Renamed Live",
            nodes=[{"id": "n1", "type": "send_connection_request", "data": {}, "position": {"x": 0, "y": 0}}],
            edges=[],
        )
        with patch("campaigns.backend.routers.elein._activate_campaign_core", return_value={"status": "ACTIVE", "id": "c1"}):
            update_campaign("c1", partial, workspace_id="ws-1", client=db2, _rbac="owner")
        assert upd_payloads and upd_payloads[0]["status"] == "ACTIVE"
        assert "updated_at" in upd_payloads[0]

    def test_l1_delete_campaign_fails_closed_when_state_delete_errors_and_lock_423(self):
        from campaigns.backend.routers.elein import delete_campaign, pause_campaign

        camp_tbl = MagicMock()
        camp_tbl.select.return_value.eq.return_value.eq.return_value.execute.return_value = SimpleNamespace(
            data=[{"id": "c1", "status": "PAUSED"}]
        )

        def _table(name):
            t = MagicMock()
            if name == "campaigns":
                return camp_tbl
            elif name == "campaign_enrollments":
                t.select.return_value.eq.return_value.eq.return_value.execute.return_value = SimpleNamespace(
                    data=[{"id": "enr-1", "lead_id": "lead-1"}]
                )
            elif name == "campaign_execution_states":
                t.delete.return_value.in_.return_value.execute.side_effect = RuntimeError("fk failure")
                t.delete.return_value.eq.return_value.in_.return_value.execute.side_effect = RuntimeError("fk failure")
            return t

        mock_db = MagicMock()
        mock_db.table.side_effect = _table

        with patch("core.backend.services.credit_service.distributed_workspace_lock", return_value=_mock_lock(True)):
            with pytest.raises((HTTPException, RuntimeError)):
                delete_campaign("c1", force=True, workspace_id="ws-1", client=mock_db, _rbac="owner")
            camp_tbl.delete.assert_not_called()

        # Lock contended returns 423
        with patch("core.backend.services.credit_service.distributed_workspace_lock", return_value=_mock_lock(False)):
            with pytest.raises(HTTPException) as exc2:
                pause_campaign("c1", workspace_id="ws-1", client=mock_db, _rbac="owner")
            assert exc2.value.status_code == 423

    def test_l1_weighted_allocation_never_falls_back_to_banned_accounts(self):
        from campaigns.backend.routers.elein import allocate_leads_weighted_across_fleet

        accs = [
            {"id": "acc-banned", "status": "BANNED"},
            {"id": "acc-disc", "status": "disconnected"},
            {"id": "acc-rest", "status": "restricted"},
        ]
        assert allocate_leads_weighted_across_fleet(accs, 10) == []

    def test_l1_enroll_leads_rejects_completed_and_chunk_atomic_rollback(self):
        from campaigns.backend.routers.elein import EnrollLeadsRequest, enroll_leads

        mock_db = MagicMock()
        mock_db.table.return_value.select.return_value.eq.return_value.eq.return_value.execute.return_value = SimpleNamespace(
            data=[{"id": "c1", "status": "COMPLETED"}]
        )
        with pytest.raises(HTTPException) as exc:
            enroll_leads("c1", EnrollLeadsRequest(opportunity_ids=["l1"]), supabase=mock_db, workspace_id="ws-1", _rbac="owner")
        assert exc.value.status_code == 400

        lead_ids = [f"lead-{i}" for i in range(205)]
        exec_call_count = {"n": 0}
        lead_updates = []

        def _table(name):
            t = MagicMock()
            if name == "campaigns":
                t.select.return_value.eq.return_value.eq.return_value.execute.return_value = SimpleNamespace(data=[{"id": "c1", "status": "ACTIVE"}])
            elif name == "campaign_enrollments":
                t.select.return_value.eq.return_value.eq.return_value.in_.return_value.execute.return_value = SimpleNamespace(data=[])
                def _upsert(rows, **kw):
                    m = MagicMock()
                    m.execute.return_value = SimpleNamespace(data=rows)
                    return m
                t.upsert.side_effect = _upsert
                t.delete.return_value.in_.return_value.eq.return_value.execute.return_value = SimpleNamespace(data=[])
            elif name == "leads":
                t.select.side_effect = lambda *a, **kw: t
                def _in(col, ids):
                    m = MagicMock()
                    m.execute.return_value = SimpleNamespace(data=[{"id": x, "status": "available", "email": f"{x}@co.io"} for x in ids])
                    return m
                t.eq.return_value.in_.side_effect = _in
                def _upd(payload):
                    um = MagicMock()
                    def _uin(col, ids):
                        lead_updates.append((payload["status"], list(ids)))
                        im = MagicMock()
                        im.eq.return_value.neq.return_value.execute.return_value = SimpleNamespace(data=[{"id": x} for x in ids])
                        im.eq.return_value.eq.return_value.execute.return_value = SimpleNamespace(data=[{"id": x} for x in ids])
                        return im
                    um.in_.side_effect = _uin
                    return um
                t.update.side_effect = _upd
            elif name == "suppression_list":
                t.select.return_value.eq.return_value.in_.return_value.execute.return_value = SimpleNamespace(data=[])
            elif name == "campaign_versions":
                t.select.return_value.eq.return_value.order.return_value.limit.return_value.execute.return_value = SimpleNamespace(data=[{"id": "v1"}])
            elif name == "campaign_accounts":
                t.select.return_value.eq.return_value.execute.return_value = SimpleNamespace(data=[{"account_id": "acc-1", "accounts": {"id": "acc-1", "status": "ACTIVE"}}])
            elif name == "campaign_execution_states":
                def _exec_upsert(rows, **kw):
                    exec_call_count["n"] += 1
                    m = MagicMock()
                    if exec_call_count["n"] == 2:
                        m.execute.side_effect = RuntimeError("chunk 2 db fail")
                    else:
                        m.execute.return_value = SimpleNamespace(data=rows)
                    return m
                t.upsert.side_effect = _exec_upsert
            return t

        db2 = MagicMock()
        db2.table.side_effect = _table
        db2.rpc.side_effect = RuntimeError("no rpc")

        with patch("campaigns.backend.routers.elein._resolve_lead_collision_details_fn", return_value=lambda *a, **k: {"colliding_lead_ids": [], "details": {}}), \
             patch("campaigns.backend.routers.elein._resolve_conflicting_active_leads_fn", return_value=lambda *a, **k: set()):
            with pytest.raises(HTTPException) as exc2:
                enroll_leads("c1", EnrollLeadsRequest(opportunity_ids=lead_ids), supabase=db2, workspace_id="ws-1", _rbac="owner")
            assert exc2.value.status_code == 500
            reverts = [ids for st, ids in lead_updates if st == "available"]
            assert any(len(ids) == 5 for ids in reverts)

    def test_l0_suppress_domain_blueprint_export_dashboard_and_variables(self):
        from campaigns.backend.routers.elein import (
            SuppressDomainRequest,
            api_delete_workspace_blueprint,
            api_export_workspace_leads,
            api_suppress_domain,
            get_dashboard_stats,
            validate_campaign_variables,
        )

        # 1) validate_campaign_variables accepts custom_* and fallback literal syntax
        validate_campaign_variables([{"type": "send_message", "data": {"message": "Hi {{first_name | 'there'}}, {{custom_signal}}"}}])

        # 2) get_dashboard_stats runs without NameError/UnboundLocalError when campaigns empty
        dash_db = MagicMock()
        dash_db.table.return_value.select.return_value.eq.return_value.execute.return_value = SimpleNamespace(data=[], count=0)
        dash_db.table.return_value.select.return_value.eq.return_value.eq.return_value.execute.return_value = SimpleNamespace(data=[], count=0)
        dash_db.table.return_value.select.return_value.eq.return_value.gte.return_value.execute.return_value = SimpleNamespace(data=[], count=0)
        dash_db.table.return_value.select.return_value.eq.return_value.order.return_value.execute.return_value = SimpleNamespace(data=[], count=0)
        dash_db.table.return_value.select.return_value.eq.return_value.like.return_value.execute.return_value = SimpleNamespace(data=[], count=0)
        dash_db.table.return_value.select.return_value.eq.return_value.in_.return_value.execute.return_value = SimpleNamespace(data=[], count=0)
        stats = get_dashboard_stats(supabase=dash_db, workspace_id="ws-1")
        assert stats["summary"]["active_campaigns"] == 0

        # 3) api_suppress_domain uses enrollment_id and returns honest 0 halted count
        def _supp_table(name):
            t = MagicMock()
            if name == "leads":
                t.select.return_value.eq.return_value.execute.return_value = SimpleNamespace(data=[{"id": "l1", "email": "alice@target.io"}])
            elif name == "campaign_enrollments":
                t.select.return_value.eq.return_value.in_.return_value.execute.return_value = SimpleNamespace(data=[{"id": "enr-9"}])
            elif name == "campaign_execution_states":
                def _upd(payload):
                    assert payload["status"] == "exited"
                    m = MagicMock()
                    m.eq.return_value.in_.return_value.execute.return_value = SimpleNamespace(data=[])
                    return m
                t.update.side_effect = _upd
            return t

        sdb = MagicMock()
        sdb.table.side_effect = _supp_table
        supp_res = api_suppress_domain(SuppressDomainRequest(domain="target.io", reason="opt-out"), workspace_id="ws-1", supabase=sdb, _rbac="owner")
        assert supp_res["halted_states_count"] == 0

        # 4) api_delete_workspace_blueprint raises 404 when deleted count empty
        bp_db = MagicMock()
        bp_db.table.return_value.delete.return_value.eq.return_value.eq.return_value.execute.return_value = SimpleNamespace(data=[])
        with pytest.raises(HTTPException) as bp_exc:
            api_delete_workspace_blueprint("bp-missing", workspace_id="ws-1", db=bp_db, _rbac="owner")
        assert bp_exc.value.status_code == 404

        # 5) api_export_workspace_leads rejects foreign list_id (404) & list_members error (500)
        exp_db = MagicMock()
        def _exp_table(name):
            t = MagicMock()
            if name == "workspace_members":
                t.select.return_value.eq.return_value.eq.return_value.execute.return_value = SimpleNamespace(data=[{"role": "owner"}])
            elif name == "workspaces":
                t.select.return_value.eq.return_value.limit.return_value.execute.return_value = SimpleNamespace(data=[{"tier": "growth"}])
            elif name == "lead_lists":
                t.select.return_value.eq.return_value.eq.return_value.execute.return_value = SimpleNamespace(data=[])
            return t
        exp_db.table.side_effect = _exp_table
        with pytest.raises(HTTPException) as exp_exc:
            api_export_workspace_leads(_make_req(), list_id="foreign-list", workspace_id="ws-1", user_id="u-1", db=exp_db)
        assert exp_exc.value.status_code == 404

    def test_l1_esp_webhooks_fail_closed_when_flag_enabled(self):
        from core.backend.main import app
        client = TestClient(app)
        with patch.dict(os.environ, {"FAIL_CLOSED_WEBHOOKS": "true"}, clear=False):
            os.environ.pop("SENDGRID_WEBHOOK_VERIFICATION_KEY", None)
            os.environ.pop("MAILGUN_WEBHOOK_SIGNING_KEY", None)
            os.environ.pop("MAILGUN_SIGNING_KEY", None)
            os.environ.pop("MAILGUN_API_KEY", None)
            r1 = client.post("/api/elein/webhooks/esp/sendgrid", json=[{"event": "delivered"}])
            r2 = client.post("/api/elein/webhooks/esp/mailgun", json={"event-data": {"event": "delivered"}})
            assert r1.status_code in (401, 503)
            assert r2.status_code in (401, 503)


# ===========================================================================
# 6. unsubscribe.py
# ===========================================================================

class TestUnsubscribeWave1C:
    def test_l1_post_and_get_fail_closed_503_when_db_persistence_raises(self):
        from campaigns.backend.routers.unsubscribe import rfc8058_unsubscribe_get, rfc8058_unsubscribe_post

        req = _make_req(headers={"accept": "application/json"}, query_params={"token": "tok"})
        verified = {"workspace_id": "ws-1", "lead_id": "l-1", "email": "x@y.com"}

        with patch("campaigns.backend.routers.unsubscribe.verify_unsubscribe_token", return_value=verified), \
             patch("campaigns.backend.routers.unsubscribe.process_one_click_unsubscribe", side_effect=RuntimeError("db fail")):
            with pytest.raises(HTTPException) as exc1:
                asyncio.run(rfc8058_unsubscribe_post(req, token="tok"))
            assert exc1.value.status_code == 503

            with pytest.raises(HTTPException) as exc2:
                asyncio.run(rfc8058_unsubscribe_get(req, token="tok", confirm="true"))
            assert exc2.value.status_code == 503


# ===========================================================================
# 7. master_view.py
# ===========================================================================

class TestMasterViewWave1C:
    def test_l1_rollup_marks_degraded_and_skips_cache_on_error(self):
        from campaigns.backend.routers.master_view import _master_view_stats_cache, get_workspace_rollup_summary

        _master_view_stats_cache.clear()
        err_db = MagicMock()
        err_db.table.return_value.select.return_value.eq.return_value.execute.side_effect = RuntimeError("db timeout")
        res = get_workspace_rollup_summary("ws-err", supabase=err_db, bypass_cache=True)
        assert res["degraded"] is True
        assert ("ws-err", "rollup_summary", res["date_start"], res["date_end"]) not in _master_view_stats_cache

    def test_l1_funnel_leads_non_intersecting_filters_fail_closed(self):
        from campaigns.backend.routers.master_view import FunnelLeadsRequest, get_funnel_leads

        seen_campaign_filters = []

        def _table(name):
            t = MagicMock()
            if name == "campaigns":
                t.select.return_value.eq.return_value.in_.return_value.execute.return_value = SimpleNamespace(data=[{"id": "c-1"}])
            elif name == "accounts":
                t.select.return_value.eq.return_value.in_.return_value.execute.return_value = SimpleNamespace(data=[{"id": "acc-1"}])
            elif name == "campaign_accounts":
                t.select.return_value.in_.return_value.execute.return_value = SimpleNamespace(data=[{"campaign_id": "c-other"}])
            elif name == "campaign_execution_states":
                def _in(col, vals):
                    if col == "campaign_enrollments.campaign_id":
                        seen_campaign_filters.append(list(vals))
                    return t
                t.select.return_value.eq.return_value.in_.side_effect = _in
                t.order.return_value.limit.return_value.execute.return_value = SimpleNamespace(data=[])
            return t

        db = MagicMock()
        db.table.side_effect = _table
        req = FunnelLeadsRequest(step="Enrolled", campaigns=["c-1"], senders=["acc-1"], date_start=None, date_end=None)
        res = get_funnel_leads(_make_req(), req, supabase=db, workspace_id="ws-1")
        assert res == []
        assert seen_campaign_filters == [["00000000-0000-0000-0000-000000000000"]]

    def test_l2_accounts_health_explicit_zero_limit_and_pdf_growth_alias(self):
        from campaigns.backend.routers.master_view import AccountHealthRequest, MasterViewRequest, export_master_view_stats_pdf, get_account_health

        def _table(name):
            t = MagicMock()
            if name == "accounts":
                t.select.return_value.eq.return_value.execute.return_value = SimpleNamespace(
                    data=[{"id": "acc-z", "name": "Zero", "status": "ACTIVE", "daily_connection_limit": 0, "daily_message_limit": 10}]
                )
            elif name == "account_daily_action_counts":
                t.select.return_value.in_.return_value.eq.return_value.execute.return_value = SimpleNamespace(data=[])
            elif name == "account_limit_overrides":
                t.select.return_value.in_.return_value.execute.return_value = SimpleNamespace(data=[])
            elif name == "workspaces":
                t.select.return_value.eq.return_value.execute.return_value = SimpleNamespace(data=[{"name": "Acme", "tier": "growth", "agency_id": None}])
            return t

        db = MagicMock()
        db.table.side_effect = _table
        h_res = get_account_health(_make_req(), AccountHealthRequest(timezone="America/New_York"), supabase=db, workspace_id="ws-1")
        acc = h_res["accounts"][0]
        assert acc["connections_limit"] == 0
        assert acc["throttled"] is True

        # PDF export allows GROWTH alias without 403
        with patch("campaigns.backend.routers.master_view.get_master_view_stats", return_value={"summary": {}, "funnel": {}}), \
             patch("campaigns.backend.routers.master_view.generate_pdf_report", return_value=b"%PDF-1.4"):
            pdf_res = export_master_view_stats_pdf(_make_req(), MasterViewRequest(), supabase=db, workspace_id="ws-1")
            assert pdf_res.media_type == "application/pdf"


# ===========================================================================
# 8. inbound_webhooks.py
# ===========================================================================

class TestInboundWebhooksWave1C:
    def setup_method(self):
        from integrations.backend.services.inbound_ingest_service import get_inbound_idempotency_ledger
        get_inbound_idempotency_ledger().clear()

    def test_l1_webhooks_fail_closed_when_fail_closed_flag_enabled(self):
        from campaigns.backend.routers.inbound_webhooks import (
            calendar_booking_webhook,
            hubspot_inbound_webhook,
            instantly_inbound_webhook,
            proxy_or_esp_inbound_reply_webhook,
            smartlead_inbound_webhook,
        )

        def _table(name):
            t = MagicMock()
            if name == "workspaces":
                t.select.return_value.eq.return_value.execute.return_value = SimpleNamespace(data=[{"id": "ws-1", "status": "active"}])
                t.select.return_value.eq.return_value.limit.return_value.execute.return_value = SimpleNamespace(data=[{"id": "ws-1", "status": "active"}])
            elif name == "workspace_settings":
                t.select.return_value.eq.return_value.execute.return_value = SimpleNamespace(data=[])
            return t

        mock_db = MagicMock()
        mock_db.table.side_effect = _table

        req = _make_req(headers={})
        req.json = AsyncMock(return_value={"email": "a@b.com", "event_type": "reply_received"})
        req.body = AsyncMock(return_value=b'{"email": "a@b.com", "event_type": "reply_received"}')

        with patch.dict(os.environ, {"FAIL_CLOSED_WEBHOOKS": "true"}), \
             patch("campaigns.backend.routers.inbound_webhooks.get_service_client", return_value=mock_db):
            for fn in (calendar_booking_webhook, smartlead_inbound_webhook, instantly_inbound_webhook, proxy_or_esp_inbound_reply_webhook):
                with pytest.raises(HTTPException) as exc:
                    asyncio.run(fn("ws-1", req))
                assert exc.value.status_code == 401

            with pytest.raises(HTTPException) as hs_exc:
                asyncio.run(hubspot_inbound_webhook("ws-1", req))
            assert hs_exc.value.status_code == 401

    def test_l1_l2_intent_webhook_rejects_completed_and_rolls_back_orphan_enrollment(self):
        from campaigns.backend.routers.inbound_webhooks import intent_webhook

        db_completed = MagicMock()
        def _t_comp(name):
            t = MagicMock()
            if name == "api_keys":
                t.select.return_value.eq.return_value.eq.return_value.execute.return_value = SimpleNamespace(data=[{"workspace_id": "ws-1"}])
            elif name == "campaigns":
                t.select.return_value.eq.return_value.eq.return_value.execute.return_value = SimpleNamespace(data=[{"id": "c1", "status": "COMPLETED"}])
            return t
        db_completed.table.side_effect = _t_comp

        req = _make_req(headers={"x-api-key": "tok-1"})
        with patch("campaigns.backend.routers.inbound_webhooks.get_service_client", return_value=db_completed):
            with pytest.raises(HTTPException) as exc:
                intent_webhook("c1", {"email": "x@acme.com"}, api_key="tok-1", request=req)
            assert exc.value.status_code == 400

        deleted_enr_ids = []
        def _t_rb(name):
            t = MagicMock()
            if name == "api_keys":
                t.select.return_value.eq.return_value.eq.return_value.execute.return_value = SimpleNamespace(data=[{"workspace_id": "ws-1"}])
            elif name == "campaigns":
                t.select.return_value.eq.return_value.eq.return_value.execute.return_value = SimpleNamespace(data=[{"id": "c1", "status": "ACTIVE"}])
            elif name == "campaign_accounts":
                t.select.return_value.eq.return_value.execute.return_value = SimpleNamespace(data=[{"account_id": "acc-1", "accounts": {"id": "acc-1", "status": "ACTIVE"}}])
            elif name == "campaign_versions":
                t.select.return_value.eq.return_value.order.return_value.limit.return_value.execute.return_value = SimpleNamespace(data=[{"id": "v1"}])
            elif name in ("leads", "suppression_list"):
                t.select.return_value.eq.return_value.in_.return_value.execute.return_value = SimpleNamespace(data=[])
                t.insert.return_value.execute.return_value = SimpleNamespace(data=[])
            elif name == "campaign_enrollments":
                t.select.return_value.eq.return_value.in_.return_value.execute.return_value = SimpleNamespace(data=[])
                t.insert.return_value.execute.return_value = SimpleNamespace(data=[])
                def _del_in(col, ids):
                    if isinstance(ids, list):
                        deleted_enr_ids.extend(ids)
                    else:
                        deleted_enr_ids.append(ids)
                    dm = MagicMock()
                    dm.execute.return_value = SimpleNamespace(data=[])
                    return dm
                t.delete.return_value.eq.return_value.in_.side_effect = _del_in
                t.delete.return_value.eq.return_value.eq.side_effect = _del_in
            elif name == "campaign_execution_states":
                t.insert.return_value.execute.side_effect = RuntimeError("state insert fail")
            return t

        db_rb = MagicMock()
        db_rb.table.side_effect = _t_rb
        with patch("campaigns.backend.routers.inbound_webhooks.get_service_client", return_value=db_rb):
            res = intent_webhook("c1", {"email": "rb@acme.com"}, api_key="tok-1", request=req)
            assert res["enrolled"] == 0
            assert len(deleted_enr_ids) >= 1

    def test_l0_stripe_agency_tier_and_no_double_credits_on_sub_update(self):
        from campaigns.backend.routers.inbound_webhooks import stripe_inbound_webhook

        ws_updates = []
        def _t(name):
            t = MagicMock()
            if name == "workspaces":
                t.select.return_value.eq.return_value.execute.return_value = SimpleNamespace(data=[{"id": "ws-1", "tier": "PRO", "credits_balance": 100}])
                def _upd(data):
                    ws_updates.append(data)
                    um = MagicMock()
                    um.eq.return_value.execute.return_value = SimpleNamespace(data=[data])
                    return um
                t.update.side_effect = _upd
            elif name == "billing_transactions":
                t.select.return_value.eq.return_value.execute.return_value = SimpleNamespace(data=[])
                t.insert.return_value.execute.return_value = SimpleNamespace(data=[])
            return t

        db = MagicMock()
        db.table.side_effect = _t
        db.rpc.side_effect = RuntimeError("no rpc")

        payload = {
            "id": "evt_sub_upd_1",
            "type": "customer.subscription.updated",
            "data": {"object": {"id": "sub_1", "metadata": {"workspace_id": "ws-1", "package_id": "agency_tier"}}},
        }
        req = _make_req(headers={})
        req.body = AsyncMock(return_value=json.dumps(payload).encode())
        with patch("campaigns.backend.routers.inbound_webhooks.get_service_client", return_value=db):
            res = asyncio.run(stripe_inbound_webhook(req))
            assert res["status"] == "success"
            assert ws_updates[-1]["tier"] == "AGENCY"
            assert "credits_balance" not in ws_updates[-1]

    def test_l0_cold_email_processes_all_array_items_unsub_suppression_and_reply_order(self):
        from campaigns.backend.routers.inbound_webhooks import smartlead_inbound_webhook

        call_order = []
        supp_inserts = []

        def _t(name):
            t = MagicMock()
            if name == "workspaces":
                t.select.return_value.eq.return_value.execute.return_value = SimpleNamespace(data=[{"id": "ws-1", "status": "active"}])
            elif name == "workspace_settings":
                t.select.return_value.eq.return_value.execute.return_value = SimpleNamespace(data=[])
            elif name == "leads":
                t.select.return_value.eq.return_value.ilike.return_value.limit.return_value.execute.return_value = SimpleNamespace(
                    data=[{"id": "lead-1", "status": "in_campaign", "metadata": {}}]
                )
            elif name == "campaign_enrollments":
                t.select.return_value.eq.return_value.eq.return_value.execute.return_value = SimpleNamespace(data=[{"id": "enr-1"}])
                def _ce_upd(d):
                    call_order.append("cascade_halt")
                    return t
                t.update.side_effect = _ce_upd
            elif name == "suppression_list":
                def _ups(row, **kw):
                    supp_inserts.append(row)
                    return t
                t.upsert.side_effect = _ups
            return t

        db = MagicMock()
        db.table.side_effect = _t

        batch = [
            {"email": "one@acme.com", "event_type": "EMAIL_REPLY", "reply_text": "Interested"},
            {"email": "two@acme.com", "event_type": "LEAD_UNSUBSCRIBED"},
        ]
        req = _make_req(headers={})
        req.json = AsyncMock(return_value=batch)

        mock_orch = MagicMock()
        def _proc_reply(**kw):
            call_order.append("orchestrator_reply")
            return {"status": "advanced"}
        mock_orch.process_inbound_reply.side_effect = _proc_reply

        with patch("campaigns.backend.routers.inbound_webhooks.get_service_client", return_value=db), \
             patch("campaigns.backend.services.elein_orchestrator.EleInOrchestrator", return_value=mock_orch), \
             patch("integrations.backend.services.webhook_service.emit_webhook_event"):
            res = asyncio.run(smartlead_inbound_webhook("ws-1", req))
            assert res["events_processed"] == 2
            assert len(res["results"]) == 2
            assert call_order.index("orchestrator_reply") < call_order.index("cascade_halt")
            assert len(supp_inserts) == 1
            assert supp_inserts[0]["email"] == "two@acme.com"
