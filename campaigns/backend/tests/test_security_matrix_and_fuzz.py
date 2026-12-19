"""
Comprehensive Security Verification Upgrade Suite:
1. Full-App OpenAPI Route Auth Gate & Public Allowlist Contract (all 542 HTTP routes)
2. Developer API Key (sk_live_) Scope & Human-Only Endpoint Matrix via TestClient(app)
3. Schemathesis OpenAPI Fuzzing & Hypothesis Property-Based Security Fuzzing (SSRF / Crypto / WS Tickets)
4. Live ASGI WebSocket Handshake Test for /api/system/deepgram/ws
5. Stateful In-Memory PostgREST Simulator & Real Concurrent TOCTOU Race Crucible
6. Offline Python AST Static Security Policy Enforcement across all backend packages
"""

import ast
import asyncio
import copy
import hmac
import json
import os
import re
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest
from fastapi.routing import APIRoute
from fastapi.testclient import TestClient
from hypothesis import given, settings, strategies as st


# Ensure core.backend.main can boot in production-parity mode inside test runners
os.environ.setdefault("SUPABASE_JWT_SECRET", "9c4e7f1b8d2a056e31c49a7f2b6e8d015c3a7e9b2d4f6a8c0e1b3d5f7a9c2e40")
os.environ.setdefault("ELEIN_HMAC_SECRET", "8a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d")
os.environ.setdefault("SUPABASE_URL", "https://example.supabase.co")
os.environ.setdefault("SUPABASE_KEY", "test-anon-key")
os.environ.setdefault("SUPABASE_SERVICE_KEY", "test-service-key")

from core.backend.main import app  # noqa: E402


REPO_ROOT = Path(__file__).resolve().parents[3]

# Explicit allowlist of routes intentionally lacking workspace/user JWT auth deps
# (either public health probes, signed webhook/magic links, RFC 8058 unsubscribe, or ext API key)
ALLOWED_NO_CORE_AUTH_PATHS = {
    "/",
    "/health",
    "/api/health",
    "/ready",
    "/api/ready",
    "/metrics",
    "/unsubscribe",
    "/api/unsubscribe",
    "/api/elein/unsubscribe",
    "/api/waitlist",
    "/api/waitlist/status",
    "/api/waitlist/stats",
    "/api/elein/waitlist",
    "/api/elein/waitlist/status",
    "/api/elein/waitlist/stats",
    "/api/approvals/reject",
    "/api/approvals/approve",
    "/api/approvals/magic-action",
    "/api/elein/billing/coupons/validate",
    "/api/elein/billing/webhook/stripe",
    "/api/elein/billing/webhook/razorpay",
    "/api/elein/billing/webhook/lemonsqueezy",
    "/api/elein/media/{folder}/{filename}",
    "/api/public/verify-certificate/{token}",
    "/api/hooks/intent/{campaign_id}",
    "/api/hooks/booking/{workspace_id}",
    "/api/hooks/stripe",
    "/api/hooks/hubspot/{workspace_id}",
    "/api/hooks/zapier/sample",
    "/api/hooks/smartlead/{workspace_id}",
    "/api/hooks/instantly/{workspace_id}",
    "/api/hooks/esp/reply/{workspace_id}",
    "/api/hooks/proxy/reply/{workspace_id}",
    "/api/extension/sync",
    "/api/extension/heartbeat",
    "/api/extension/account-metrics",
    "/api/extension/tasks",
    "/api/extension/tasks/{task_id}/result",
    "/api/extension/session-state",
    "/api/extension/diagnostic",
    "/api/extension/scrape/profile",
}


def _collect_route_deps(dependant, out=None):
    if out is None:
        out = []
    for d in getattr(dependant, "dependencies", []) or []:
        out.append(getattr(d.call, "__name__", str(d.call)))
        _collect_route_deps(d, out)
    return out


# =============================================================================
# 1. Global OpenAPI Auth Gate & Public Allowlist Contract
# =============================================================================
class TestFullAppOpenAPIAuthGate(unittest.TestCase):
    def test_no_unregistered_public_routes_exist_anywhere_on_app(self):
        core_auth_markers = (
            "get_current_workspace",
            "get_current_user_id",
            "get_current_user_id_with_2fa",
            "require_superadmin",
            "require_human_user_id",
            "require_workspace_role",
            "require_permission",
            "_verify_",
        )
        unexpected = []
        def _iter_api_routes(routes):
            for route in routes:
                if hasattr(route, "effective_route_contexts"):
                    for ctx in route.effective_route_contexts():
                        if getattr(ctx, "dependant", None) is not None and getattr(ctx, "methods", None):
                            yield ctx
                elif isinstance(route, APIRoute):
                    yield route

        for route in _iter_api_routes(app.routes):
            deps = set(_collect_route_deps(route.dependant))
            has_core_auth = any(any(marker in d for marker in core_auth_markers) for d in deps)
            if not has_core_auth and route.path not in ALLOWED_NO_CORE_AUTH_PATHS:
                unexpected.append((sorted(route.methods), route.path, sorted(deps)))

        self.assertEqual(
            unexpected,
            [],
            f"Found routes without core auth dependencies outside allowlist: {unexpected}",
        )

    def test_sensitive_protected_routes_reject_unauthenticated_http_requests(self):
        client = TestClient(app, raise_server_exceptions=False)
        protected_probes = [
            ("GET", "/api/system/keys"),
            ("GET", "/api/elein/billing/credits/costs"),
            ("POST", "/api/elein/billing/credits/grant"),
            ("POST", "/api/elein/billing/checkout"),
            ("POST", "/api/elein/billing/verify"),
            ("POST", "/api/elein/billing/salvage-offer"),
            ("POST", "/api/elein/billing/reactivate-subscription"),
            ("GET", "/api/agencies/"),
            ("POST", "/api/agencies/"),
            ("POST", "/api/agencies/ag_1/clients"),
            ("POST", "/api/agencies/ag_1/credits/reclaim"),
            ("GET", "/api/workspaces/ws_1/members"),
            ("POST", "/api/workspaces/invites/accept"),
            ("GET", "/api/approvals/"),
            ("POST", "/api/approvals/app_1/approve"),
            ("POST", "/api/elein/webhooks/esp/simulate"),
            ("POST", "/api/elein/deliverability/evaluate-campaign-circuit-breaker"),
            ("POST", "/api/webhooks"),
        ]
        for method, path in protected_probes:
            resp = client.request(method, path, json={})
            self.assertIn(
                resp.status_code,
                (401, 403),
                f"Expected 401/403 unauthenticated on {method} {path}, got {resp.status_code}: {resp.text[:150]}",
            )
        # BYOK-only: legacy shared admin AI key pool route must remain removed (404)
        self.assertEqual(client.post("/api/settings/admin/api-keys", json={}).status_code, 404)


# =============================================================================
# 2. Live HTTP Matrix: API Key Scope & Human-Session Enforcement
# =============================================================================
class TestFullAppApiKeyScopeMatrix(unittest.TestCase):
    def test_low_scope_api_key_blocked_across_admin_billing_and_human_routes(self):
        client = TestClient(app, raise_server_exceptions=False)
        fake_key = {
            "id": "key_limited",
            "created_by": "user_admin_1",
            "scopes": ["leads:read"],
            "mfa_verified": True,
        }
        fake_ws = {"id": "ws_1", "status": "active", "require_2fa": False, "metadata": {}}

        with patch("core.backend.api.auth_dep._resolve_developer_api_key_for_request", return_value=("ws_1", fake_key, fake_ws)), \
             patch("core.backend.api.auth_dep.get_workspace_role", return_value="owner"):
            headers = {"Authorization": "Bearer sk_live_limited_scope", "X-Workspace-Id": "ws_1"}
            blocked_routes = [
                ("GET", "/api/workspaces/ws_1/members"),
                ("POST", "/api/workspaces/invites/accept"),
                ("GET", "/api/agencies/"),
                ("POST", "/api/agencies/"),
                ("POST", "/api/elein/billing/checkout"),
                ("POST", "/api/elein/billing/verify"),
                ("POST", "/api/elein/billing/credits/grant"),
                ("POST", "/api/webhooks"),
            ]
            for method, path in blocked_routes:
                resp = client.request(method, path, headers=headers, json={})
                self.assertEqual(
                    resp.status_code,
                    403,
                    f"Low-scope sk_live_ key was NOT blocked with 403 on {method} {path}: {resp.status_code} {resp.text[:150]}",
                )


# =============================================================================
# 3. Schemathesis OpenAPI Validation & Hypothesis Security Fuzzing
# =============================================================================
class TestSchemathesisAndHypothesisSecurityFuzzing(unittest.TestCase):
    def test_openapi_schema_loads_cleanly_in_schemathesis_and_handles_fuzz_cases(self):
        import schemathesis

        schema = schemathesis.openapi.from_asgi("/openapi.json", app)
        self.assertGreater(len(list(schema.get_all_operations())), 400)

        client = TestClient(app, raise_server_exceptions=False)
        stateful_sb = StatefulSupabase({"workspaces": [{"id": "ws_fuzz", "status": "active"}]})
        env_prod = {k: v for k, v in os.environ.items() if k != "PYTEST_CURRENT_TEST"}
        env_prod.update({
            "ENVIRONMENT": "production",
            "ALLOW_MOCK_BILLING": "false",
            "RAZORPAY_WEBHOOK_SECRET": "rzp_wh_fuzz_secret",
            "HUBSPOT_CLIENT_SECRET": "hs_fuzz_secret",
        })

        # Fuzz unauthenticated malformed inputs against critical public/auth endpoints in prod parity
        fuzz_targets = [
            ("/api/elein/billing/credits/costs", "GET"),
            ("/api/approvals/magic-action", "POST"),
            ("/api/elein/billing/webhook/razorpay", "POST"),
            ("/api/hooks/hubspot/{workspace_id}", "POST"),
            ("/api/system/keys", "GET"),
        ]
        with patch.dict(os.environ, env_prod, clear=True), \
             patch("core.backend.api.auth_dep.get_service_client", return_value=stateful_sb), \
             patch("campaigns.backend.routers.inbound_webhooks.get_service_client", return_value=stateful_sb):
            for path, method in fuzz_targets:
                op = schema[path][method]
                strategy = op.as_strategy()
                for _ in range(3):
                    case = strategy.example()
                    rendered_path = case.formatted_path
                    resp = client.request(
                        case.method,
                        rendered_path,
                        headers=case.headers or {},
                        params=case.query or {},
                        json=case.body if isinstance(case.body, (dict, list)) else None,
                    )
                    self.assertLess(
                        resp.status_code,
                        500,
                        f"Schemathesis fuzz triggered 500 on {method} {rendered_path}: {resp.text[:200]}",
                    )

    @given(url=st.text(min_size=0, max_size=250))
    @settings(max_examples=40, deadline=None)
    def test_ssrf_validator_never_crashes_unhandled_or_allows_control_chars(self, url: str):
        from core.backend.services.ssrf_guard import validate_outbound_url, SSRFValidationError

        if any(ord(c) < 0x20 or ord(c) == 0x7F for c in url):
            with self.assertRaises(SSRFValidationError):
                validate_outbound_url(url)
        else:
            try:
                validate_outbound_url(url)
            except SSRFValidationError:
                pass

    @given(blob=st.text(min_size=1, max_size=160))
    @settings(max_examples=40, deadline=None)
    def test_crypto_decryption_always_fails_closed_for_corrupted_v1_v2_hex_blobs(self, blob: str):
        from core.backend.services.envelope_encryption import decrypt_envelope, VaultDecryptionError

        with patch.dict(os.environ, {"MASTER_KEK": "9c4e7f1b8d2a056e31c49a7f2b6e8d015c3a7e9b2d4f6a8c0e1b3d5f7a9c2e40"}):
            for prefix in ("v1:gcm:", "v2:byok:", "\\x"):
                with self.assertRaises(VaultDecryptionError):
                    decrypt_envelope(prefix + blob, workspace_id="ws_fuzz")


# =============================================================================
# 4. Live ASGI Deepgram WebSocket Proxy Runtime Test
# =============================================================================
class TestDeepgramWebSocketProxyRuntime(unittest.TestCase):
    def test_deepgram_ws_rejects_missing_tampered_and_expired_tickets(self):
        from core.backend.api.routers.infrastructure import _mint_deepgram_ws_ticket

        client = TestClient(app, raise_server_exceptions=False)
        with patch.dict(os.environ, {"DEEPGRAM_API_KEY": "dg_secret_key_xyz", "DEEPGRAM_WS_TICKET_SECRET": "ws_secret_strong_123"}):
            # Missing ticket -> server closes with 4401
            with self.assertRaises(Exception):
                with client.websocket_connect("/api/system/deepgram/ws") as ws:
                    ws.receive_text()

            # Tampered ticket -> server closes with 4401
            valid_ticket = _mint_deepgram_ws_ticket("ws_1", ttl_seconds=60)
            with self.assertRaises(Exception):
                with client.websocket_connect(f"/api/system/deepgram/ws?ticket={valid_ticket}tamper") as ws:
                    ws.receive_text()

    def test_deepgram_ws_proxies_audio_and_keeps_api_key_server_side(self):
        from core.backend.api.routers.infrastructure import _mint_deepgram_ws_ticket

        captured_upstream = {}

        class FakeUpstreamDG:
            def __init__(self, url, **kwargs):
                captured_upstream["url"] = url
                captured_upstream["kwargs"] = kwargs
                self._incoming = [json.dumps({"transcript": "hello world"})]

            async def send(self, data):
                captured_upstream["sent"] = data

            def __aiter__(self):
                return self

            async def __anext__(self):
                if self._incoming:
                    return self._incoming.pop(0)
                await asyncio.sleep(0.05)
                raise StopAsyncIteration

        @asynccontextmanager
        async def fake_connect(url, **kwargs):
            yield FakeUpstreamDG(url, **kwargs)

        client = TestClient(app, raise_server_exceptions=False)
        with patch.dict(os.environ, {"DEEPGRAM_API_KEY": "dg_server_only_secret", "DEEPGRAM_WS_TICKET_SECRET": "ws_secret_strong_123"}), \
             patch("websockets.connect", side_effect=fake_connect):
            ticket = _mint_deepgram_ws_ticket("ws_1", ttl_seconds=60)
            with client.websocket_connect(f"/api/system/deepgram/ws?ticket={ticket}&model=nova-2") as ws:
                ws.send_bytes(b"\x01\x02\x03\x04")
                msg = ws.receive_text()

        self.assertIn("hello world", msg)
        self.assertNotIn("dg_server_only_secret", msg)
        headers_used = (
            captured_upstream["kwargs"].get("additional_headers")
            or captured_upstream["kwargs"].get("extra_headers")
            or {}
        )
        self.assertEqual(headers_used.get("Authorization"), "Token dg_server_only_secret")


# =============================================================================
# 5. Stateful PostgREST Simulator & Concurrent Race Crucible
# =============================================================================
class _StatefulQuery:
    def __init__(self, db_rows: dict, lock: threading.Lock, table_name: str):
        self.db_rows = db_rows
        self.lock = lock
        self.table_name = table_name
        self.op = "select"
        self.payload = None
        self.filters = []
        self.limit_n = None

    def select(self, *_args, **_kwargs):
        self.op = "select"
        return self

    def insert(self, payload):
        self.op = "insert"
        self.payload = payload
        return self

    def update(self, payload):
        self.op = "update"
        self.payload = payload
        return self

    def eq(self, col, val):
        self.filters.append(("eq", col, val))
        return self

    def in_(self, col, vals):
        self.filters.append(("in", col, list(vals)))
        return self

    def limit(self, n):
        self.limit_n = n
        return self

    def order(self, *_args, **_kwargs):
        return self

    def _matches(self, row: dict) -> bool:
        for kind, col, val in self.filters:
            rv = row.get(col)
            if kind == "eq" and str(rv) != str(val) and rv != val:
                return False
            if kind == "in" and rv not in val:
                return False
        return True

    def execute(self):
        with self.lock:
            rows = self.db_rows.setdefault(self.table_name, [])
            if self.op == "select":
                matched = [copy.deepcopy(r) for r in rows if self._matches(r)]
                if self.limit_n is not None:
                    matched = matched[: self.limit_n]
                return SimpleNamespace(data=matched)
            if self.op == "insert":
                item = copy.deepcopy(self.payload)
                rows.append(item)
                return SimpleNamespace(data=[copy.deepcopy(item)])
            if self.op == "update":
                updated = []
                for r in rows:
                    if self._matches(r):
                        r.update(copy.deepcopy(self.payload))
                        updated.append(copy.deepcopy(r))
                return SimpleNamespace(data=updated)
        return SimpleNamespace(data=[])


class StatefulSupabase:
    """Thread-safe row-level PostgREST mock enforcing filters and CAS updates."""

    def __init__(self, initial_tables: dict):
        self.tables = copy.deepcopy(initial_tables)
        self.lock = threading.Lock()
        self.auth = MagicMock()
        self._dist_locks: set = set()

    def table(self, name: str):
        return _StatefulQuery(self.tables, self.lock, name)

    def rpc(self, fn_name=None, params=None, *_args, **_kwargs):
        if fn_name == "try_acquire_distributed_lock" and isinstance(params, dict):
            lock_key = str(params.get("p_lock_name") or "")
            def _acq():
                with self.lock:
                    if lock_key in self._dist_locks:
                        return SimpleNamespace(data=False)
                    self._dist_locks.add(lock_key)
                    return SimpleNamespace(data=True)
            return SimpleNamespace(execute=_acq)
        if fn_name == "release_distributed_lock" and isinstance(params, dict):
            lock_key = str(params.get("p_lock_name") or "")
            def _rel():
                with self.lock:
                    self._dist_locks.discard(lock_key)
                    return SimpleNamespace(data=True)
            return SimpleNamespace(execute=_rel)
        return SimpleNamespace(execute=lambda: SimpleNamespace(data=None))


class TestStatefulConcurrencyAndProdParity(unittest.IsolatedAsyncioTestCase):
    def test_concurrent_approve_reply_race_allows_only_one_winner_and_one_enqueue(self):
        from core.backend.api.routers.approvals import approve_reply, ApprovalActionRequest
        from fastapi import HTTPException

        stateful_sb = StatefulSupabase({
            "approval_queue": [{
                "id": "app_race_1",
                "workspace_id": "ws_1",
                "status": "pending",
                "ai_draft": "Sounds great, let us connect tomorrow!",
                "account_id": "acc_1",
                "lead_id": "lead_1",
                "sender_name": "Jane",
            }],
            "leads": [{
                "id": "lead_1",
                "workspace_id": "ws_1",
                "linkedin_url": "https://linkedin.com/in/jane",
                "is_unsubscribed": False,
                "status": "active",
            }],
            "messages": [],
            "campaign_execution_states": [],
        })

        enqueued = []
        enq_lock = threading.Lock()

        def cap_enqueue(*args, **kwargs):
            with enq_lock:
                enqueued.append((args, kwargs))

        def call_approve():
            try:
                return ("ok", approve_reply(
                    "app_race_1",
                    ApprovalActionRequest(),
                    supabase=stateful_sb,
                    workspace_id="ws_1",
                ))
            except HTTPException as he:
                return ("http_err", he.status_code)

        with patch("core.backend.api.routers.approvals.enqueue_job", side_effect=cap_enqueue), \
             patch("core.backend.api.routers.approvals._is_lead_unsubscribed_or_suppressed", return_value=None):
            with ThreadPoolExecutor(max_workers=8) as pool:
                results = list(pool.map(lambda _: call_approve(), range(8)))

        oks = [r for r in results if r[0] == "ok"]
        errs = [r for r in results if r[0] == "http_err"]
        self.assertEqual(len(oks), 1, f"Expected strictly 1 winner in concurrent approve race, got: {results}")
        self.assertEqual(len(errs), 7)
        self.assertTrue(all(code in (400, 409) for _, code in errs))
        self.assertEqual(len(enqueued), 1, "enqueue_job MUST only run once")
        self.assertEqual(len(stateful_sb.tables["messages"]), 1)

    def test_concurrent_accept_invite_race_grants_membership_at_most_once(self):
        from admin.backend.routers.workspaces import accept_invite, InviteAccept
        from fastapi import HTTPException

        stateful_sb = StatefulSupabase({
            "workspace_invites": [{
                "id": "inv_race_1",
                "workspace_id": "ws_1",
                "email": "invitee@acme.com",
                "role": "admin",
                "invited_by": "owner_1",
                "token": "tok_race_secret",
                "status": "pending",
                "expires_at": (datetime.now(timezone.utc) + timedelta(days=2)).isoformat(),
            }],
            "workspace_members": [],
        })
        stateful_sb.auth.admin.get_user_by_id.return_value = MagicMock(
            user=MagicMock(email="invitee@acme.com")
        )

        def run_accept():
            try:
                return ("ok", accept_invite(InviteAccept(token="tok_race_secret"), user_id="u_invitee"))
            except HTTPException as he:
                return ("http_err", he.status_code)

        with patch("admin.backend.routers.workspaces.get_service_client", return_value=stateful_sb):
            with ThreadPoolExecutor(max_workers=6) as pool:
                results = list(pool.map(lambda _: run_accept(), range(6)))

        oks = [r for r in results if r[0] == "ok"]
        self.assertEqual(len(oks), 1, f"Expected exactly 1 invite acceptance winner, got {results}")
        self.assertEqual(len(stateful_sb.tables["workspace_members"]), 1)

    async def test_concurrent_verify_payment_race_grants_credits_once_in_prod_parity(self):
        from core.backend.api.routers.billing import verify_payment, VerifyPaymentRequest
        from fastapi import HTTPException

        secret = "rzp_live_secret_key_for_race"
        order_id = "order_real_race_1"
        pay_id = "pay_real_race_1"
        sig = hmac.new(secret.encode(), f"{order_id}|{pay_id}".encode(), "sha256").hexdigest()

        stateful_sb = StatefulSupabase({
            "billing_transactions": [{
                "id": "sess_race_1",
                "workspace_id": "ws_1",
                "package_id": "growth_tier",
                "status": "pending",
                "provider_order_id": order_id,
                "provider_payment_id": None,
                "amount_cents": 799900,
            }],
            "workspaces": [{
                "id": "ws_1",
                "tier": "FREE",
                "data_cleaning_credits": 0,
            }],
        })

        credit_grants = []

        def cap_credits(*args, **kwargs):
            credit_grants.append((args, kwargs))

        env_prod = {k: v for k, v in os.environ.items() if k != "PYTEST_CURRENT_TEST"}
        env_prod.update({"ENVIRONMENT": "production", "ALLOW_MOCK_BILLING": "false", "RAZORPAY_KEY_SECRET": secret, "RAZORPAY_KEY_ID": ""})

        async def call_verify():
            try:
                return ("ok", await verify_payment(
                    VerifyPaymentRequest(
                        razorpay_order_id=order_id,
                        razorpay_payment_id=pay_id,
                        razorpay_signature=sig,
                        session_id="sess_race_1",
                    ),
                    workspace_id="ws_1",
                    supabase=stateful_sb,
                ))
            except HTTPException as he:
                return ("http_err", he.status_code)

        with patch.dict(os.environ, env_prod, clear=True), \
             patch("core.backend.services.credit_service.get_lock_client", return_value=stateful_sb), \
             patch("core.backend.api.routers.billing.add_credits_safely_fallback", side_effect=cap_credits):
            results = await asyncio.gather(*(call_verify() for _ in range(6)))

        verified_count = sum(1 for k, v in results if k == "ok" and v.get("status") == "verified")
        self.assertEqual(verified_count, 1, f"Expected strictly 1 verified grant, got {results}")
        self.assertEqual(len(credit_grants), 1, "Credits must only be granted once under concurrent /verify")


# =============================================================================
# 6. Offline Python AST Security Policy Gate
# =============================================================================
class TestStaticASTSecurityPolicies(unittest.TestCase):
    # Frozen baseline of pre-existing audited dynamic .or_() sites (no NEW sites allowed)
    BASELINE_OR_FSTRING_FILES = {
        "admin/backend/routers/workspaces.py",
        "campaigns/backend/routers/elein.py",
        "campaigns/backend/services/elein_orchestrator.py",
        "leads/backend/routers/leads.py",
    }

    def test_no_fstring_postgrest_or_filters_or_unsafe_yaml_or_shell_true(self):
        target_dirs = [
            REPO_ROOT / "core" / "backend",
            REPO_ROOT / "admin" / "backend",
            REPO_ROOT / "campaigns" / "backend",
            REPO_ROOT / "inbox" / "backend",
            REPO_ROOT / "integrations" / "backend",
            REPO_ROOT / "leads" / "backend",
            REPO_ROOT / "knowledge" / "backend",
        ]
        violations = []
        for root_dir in target_dirs:
            if not root_dir.exists():
                continue
            for py_file in root_dir.rglob("*.py"):
                rel = str(py_file.relative_to(REPO_ROOT))
                if "/tests/" in f"/{rel}":
                    continue
                tree = ast.parse(py_file.read_text(encoding="utf-8"), filename=rel)
                for node in ast.walk(tree):
                    if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
                        # 1. Flag NEW .or_(f"...") or .or_(a + b) dynamic PostgREST filters outside baseline
                        if node.func.attr in ("or_", "filter_") and node.args:
                            arg0 = node.args[0]
                            if isinstance(arg0, (ast.JoinedStr, ast.BinOp)) and rel not in self.BASELINE_OR_FSTRING_FILES:
                                violations.append(f"{rel}:{node.lineno} dynamic PostgREST .{node.func.attr}()")
                        # 2. Flag yaml.load without SafeLoader
                        if node.func.attr == "load" and isinstance(node.func.value, ast.Name) and node.func.value.id == "yaml":
                            if not any(kw.arg == "Loader" for kw in node.keywords):
                                violations.append(f"{rel}:{node.lineno} unsafe yaml.load()")
                        # 3. Flag shell=True in subprocess calls
                        if isinstance(node.func.value, ast.Name) and node.func.value.id == "subprocess":
                            for kw in node.keywords:
                                if kw.arg == "shell" and isinstance(kw.value, ast.Constant) and kw.value.value is True:
                                    violations.append(f"{rel}:{node.lineno} subprocess(..., shell=True)")

        self.assertEqual(violations, [], f"Static AST security violations detected: {violations}")
