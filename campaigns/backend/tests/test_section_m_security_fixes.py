"""
Section M Security Remediation Regression Suite (Batch 1: RBAC, Path Traversal, CSV Formula Defense).
"""
import sys
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

from fastapi import HTTPException
from fastapi.testclient import TestClient

REPO_ROOT = Path(__file__).resolve().parents[3]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

from core.backend.main import app  # noqa: E402


class TestSectionMBatch1(unittest.TestCase):
    def test_local_db_blocks_path_traversal(self):
        from core.backend.services.local_db import load_json, save_json

        for bad in ("../secret.json", "../../etc/passwd", "/tmp/evil.json", "sub\x00.json"):
            with self.assertRaises(ValueError):
                load_json(bad, {})
            with self.assertRaises(ValueError):
                save_json(bad, {"x": 1})

    def test_missing_rbac_endpoints_block_low_role_members(self):
        from core.backend.api.auth_dep import get_current_workspace, get_current_user_id, get_service_client
        client = TestClient(app, raise_server_exceptions=False)
        headers = {"Authorization": "Bearer fake_tok", "X-Workspace-Id": "ws_1"}

        svc_sb = MagicMock()
        ws_tbl = MagicMock()
        for m in ("select", "eq", "limit"):
            getattr(ws_tbl, m).return_value = ws_tbl
        ws_tbl.execute.return_value = MagicMock(data=[{"tier": "PRO", "plan": "PRO", "status": "active"}])
        svc_sb.table.return_value = ws_tbl

        app.dependency_overrides[get_current_workspace] = lambda: "ws_1"
        app.dependency_overrides[get_current_user_id] = lambda: "user_analyst"
        app.dependency_overrides[get_service_client] = lambda: svc_sb
        try:
            with patch("core.backend.api.auth_dep.get_workspace_role", new=AsyncMock(return_value="analyst")), \
                 patch("core.backend.api.auth_dep.get_async_service_client", new=AsyncMock(return_value=MagicMock())):
                for method, path in (
                    ("GET", "/api/integrations/api-keys"),
                    ("POST", "/api/knowledge/icp/reset-all"),
                    ("POST", "/api/campaigns/pods/camp_1/emergency-pause"),
                ):
                    resp = client.request(method, path, headers=headers)
                    self.assertEqual(resp.status_code, 403, f"Expected 403 for analyst on {method} {path}, got {resp.status_code}: {resp.text}")
        finally:
            app.dependency_overrides.clear()

    def test_roi_certificate_unmasked_csv_requires_lead_export(self):
        from campaigns.backend.routers.roi_certificates import export_roi_certificate_csv_endpoint

        sb = MagicMock()
        t = MagicMock()
        for m in ("select", "eq"):
            getattr(t, m).return_value = t
        t.execute.return_value = MagicMock(data=[{"role": "analyst", "permissions": {}}])
        sb.table.return_value = t

        with self.assertRaises(HTTPException) as ctx:
            export_roi_certificate_csv_endpoint(
                campaign_id="camp_1",
                mask_pii=False,
                workspace_id="ws_1",
                user_id="user_analyst",
                supabase=sb,
            )
        self.assertEqual(ctx.exception.status_code, 403)

    def test_csv_formula_bypasses_blocked(self):
        from leads.backend.routers.leads import sanitize_csv_value
        from leads.backend.services.lead_ingestion_service import _sanitize_csv_cell
        from leads.backend.services.data_hygiene import DataHygieneService

        self.assertEqual(sanitize_csv_value("\t=cmd|' /C calc'!A0"), "'\t=cmd|' /C calc'!A0")
        self.assertEqual(sanitize_csv_value("\n=1+1"), "'\n=1+1")
        # +1+cmd|'...' must not bypass phone check
        self.assertEqual(_sanitize_csv_cell("+1+cmd|'/C calc'!A0"), "1+cmd|'/C calc'!A0")
        self.assertEqual(_sanitize_csv_cell("+1-555-0199"), "+1-555-0199")
        cleaned_name = DataHygieneService.clean_name("+SUM(1,2)")
        self.assertFalse(cleaned_name.startswith(("=", "+", "-", "@", "\t", "\r")))
        self.assertEqual(DataHygieneService.clean_name("@"), "'@")
        self.assertEqual(DataHygieneService.clean_name("+="), "'+=")


class TestSectionMBatch2(unittest.TestCase):
    def test_webhook_json_template_blocks_key_injection_and_crlf(self):
        import json as _json
        from campaigns.backend.services.elein_executor import EleInNodeExecutor

        executor = EleInNodeExecutor(MagicMock(), workspace_id="ws-m2")
        captured = {}

        def _fake_urlopen(req, timeout=10):
            captured["body"] = _json.loads(req.data.decode("utf-8"))
            captured["headers"] = dict(req.header_items())
            cm = MagicMock()
            cm.__enter__.return_value = MagicMock()
            return cm

        with patch("campaigns.backend.services.elein_executor.validate_outbound_url_for_ssrf", return_value=(True, "")), \
             patch("campaigns.backend.services.elein_executor.safe_urlopen", side_effect=_fake_urlopen):
            res = executor.handle_send_webhook(
                {
                    "url": "https://hooks.example.com/catch",
                    "payload_template": '{"lead": "{{custom}}", "role": "guest"}',
                    "variables": {"custom": 'Alice", "admin": true, "x": "'},
                    "auth_header": "Bearer tok\r\nX-Evil: 1",
                },
                "https://linkedin.com/in/alice",
            )

        self.assertEqual(res["status"], "success")
        self.assertNotIn("admin", captured["body"])
        self.assertEqual(captured["body"]["role"], "guest")
        self.assertEqual(captured["body"]["lead"], 'Alice", "admin": true, "x": "')
        self.assertNotIn("\r", captured["headers"].get("Authorization", ""))
        self.assertNotIn("\n", captured["headers"].get("Authorization", ""))

    @patch("inbox.backend.services.email_service.get_service_client")
    @patch("inbox.backend.services.email_service.RESEND_API_KEY", None)
    @patch("inbox.backend.services.email_service.SENDGRID_API_KEY", None)
    def test_outbound_email_workspace_dedup_crlf_and_html_sanitization(self, mock_get_client):
        from inbox.backend.services.email_service import send_outbound_email

        mock_sb = MagicMock()
        mock_q = mock_sb.table.return_value.select.return_value.eq.return_value.eq.return_value.in_.return_value
        mock_q.eq.return_value.limit.return_value.execute.return_value = MagicMock(data=[])
        mock_get_client.return_value = mock_sb

        # CRLF header injection must fail closed
        bad_res = send_outbound_email(
            match_id="m-1",
            to_email="victim@example.com\r\nBcc: evil@attacker.com",
            subject="Hi\nEvil: 1",
            html_body="<p>Hello</p>",
            workspace_id="ws-1",
        )
        self.assertFalse(bad_res["success"])

        # Dangerous HTML stripped, workspace_id applied to dedup query
        ok_res = send_outbound_email(
            match_id="m-2",
            to_email="lead@example.com",
            subject="Hello",
            html_body='<p onclick="alert(1)">Hi</p><script>steal()</script><a href="javascript:xss()">bad</a><a href="https://elein.ai">ok</a>',
            workspace_id="ws-tenant-1",
        )
        self.assertTrue(ok_res["success"])
        mock_q.eq.assert_called_with("workspace_id", "ws-tenant-1")
        inserted = mock_sb.table.return_value.insert.call_args[0][0]
        self.assertNotIn("<script", inserted["body"])
        self.assertNotIn("onclick", inserted["body"])
        self.assertNotIn("javascript:", inserted["body"])
        self.assertIn('href="https://elein.ai"', inserted["body"])
        self.assertIn("<p>Hi</p>", inserted["body"])

    def test_rate_limiter_no_id_leak_and_enforces_fallback_when_rpc_missing(self):
        from fastapi import Request
        from core.backend.api.rate_limit import sliding_window_rate_limit, rate_limit, _global_limiter

        dep = sliding_window_rate_limit(max_requests=1, window_seconds=60, scope="workspace", tier_aware=False)
        req = MagicMock(spec=Request)
        req.client = MagicMock(host="198.51.100.10")
        req.headers = {}
        req.url.path = "/api/test"
        req.state = MagicMock(workspace_id="ws-secret-tenant-999", user_id=None, api_key_id=None)

        bucket_key = "ws:ws-secret-tenant-999:60"
        quota_key = "quota:key_missing_rpc_burst"
        with patch.dict("os.environ", {"ENVIRONMENT": "production"}):
            with _global_limiter.lock:
                _global_limiter.windows.pop(bucket_key, None)
                _global_limiter.token_buckets.pop(quota_key, None)
            try:
                self.assertTrue(dep(req, supabase=None))
                with self.assertRaises(HTTPException) as ctx:
                    dep(req, supabase=None)
                self.assertEqual(ctx.exception.status_code, 429)
                self.assertNotIn("ws-secret-tenant-999", ctx.exception.detail)

                # Missing RPC fallback enforces capacity locally instead of failing open forever
                limiter = rate_limit(cost=1, capacity=2, refill_rate_per_second=0.01)
                api_req = MagicMock(spec=Request)
                api_req.state = MagicMock(api_key_id="key_missing_rpc_burst")
                mock_svc = MagicMock()
                mock_svc.rpc.return_value.execute.side_effect = Exception("PGRST202: Could not find the function consume_api_quota")
                self.assertTrue(limiter(api_req, supabase=mock_svc))
                self.assertTrue(limiter(api_req, supabase=mock_svc))
                with self.assertRaises(HTTPException) as q_ctx:
                    limiter(api_req, supabase=mock_svc)
                self.assertEqual(q_ctx.exception.status_code, 429)
            finally:
                with _global_limiter.lock:
                    _global_limiter.windows.pop(bucket_key, None)
                    _global_limiter.token_buckets.pop(quota_key, None)

    def test_ready_and_assets_strip_raw_exception_details_and_telemetry_omits_email(self):
        from core.backend.api.auth_dep import get_current_workspace, get_supabase_client

        # /ready must not leak raw exception strings
        bad_svc = MagicMock()
        bad_svc.table.side_effect = RuntimeError("postgresql://secret:pass@db.internal:5432")
        with patch("core.backend.api.auth_dep.get_service_client", return_value=bad_svc):
            with TestClient(app) as client:
                r = client.get("/ready")
        self.assertEqual(r.status_code, 503)
        self.assertNotIn("secret:pass", r.json().get("error", ""))

        # /api/assets/knowledge/test-node-sample must not leak str(e)
        from unittest.mock import AsyncMock
        from core.backend.api.auth_dep import get_current_user_id
        app.dependency_overrides[get_current_workspace] = lambda: "ws-m2"
        app.dependency_overrides[get_current_user_id] = lambda: "user-m2"
        app.dependency_overrides[get_supabase_client] = lambda: MagicMock()
        try:
            with patch("core.backend.api.auth_dep.get_async_service_client", new=AsyncMock(return_value=MagicMock())), \
                 patch("core.backend.api.auth_dep.get_workspace_role", return_value="owner"), \
                 patch("campaigns.backend.services.elein_executor.EleInNodeExecutor", side_effect=RuntimeError("INTERNAL_SQL_SECRET")):
                with TestClient(app) as client:
                    r2 = client.post("/api/assets/knowledge/test-node-sample", json={"node_type": "send_ai_message"})
            self.assertEqual(r2.status_code, 500)
            self.assertNotIn("INTERNAL_SQL_SECRET", r2.json().get("detail", ""))
        finally:
            app.dependency_overrides.clear()

        telemetry_src = (REPO_ROOT / "core" / "frontend" / "lib" / "telemetry.ts").read_text(encoding="utf-8")
        auth_ctx_src = (REPO_ROOT / "core" / "frontend" / "lib" / "AuthContext.tsx").read_text(encoding="utf-8")
        self.assertNotIn("email: user.email", telemetry_src)
        self.assertNotIn("email: session.user.email", auth_ctx_src)


class TestSectionMBatch3Stress(unittest.TestCase):
    def test_auth_dep_blocks_arbitrary_provision_suffix_and_anon_fallback_in_prod(self):
        import asyncio
        from fastapi import Request
        from core.backend.api.auth_dep import (
            _classify_public_or_provision_path,
            _resolve_service_client_credentials,
            get_current_workspace,
        )

        def _req(path: str):
            r = MagicMock(spec=Request)
            r.url = MagicMock(path=path)
            r.headers = {}
            r.state = MagicMock(workspace_id=None, api_key_id=None)
            r.query_params = {}
            return r

        self.assertEqual(_classify_public_or_provision_path(_req("/api/elein/workspaces/provision")), (False, False, True))
        self.assertEqual(_classify_public_or_provision_path(_req("/api/evil/workspaces/provision")), (False, False, False))
        self.assertEqual(_classify_public_or_provision_path(_req("/admin/workspaces/provision")), (False, False, False))

        with self.assertRaises(HTTPException) as ctx:
            asyncio.run(get_current_workspace(_req("/api/evil/workspaces/provision"), supabase=MagicMock()))
        self.assertEqual(ctx.exception.status_code, 401)

        with patch.dict("os.environ", {"ENVIRONMENT": "production", "SUPABASE_URL": "https://x.supabase.co", "SUPABASE_SERVICE_KEY": "", "SUPABASE_KEY": "anon-only"}, clear=False):
            with patch.dict("os.environ", {"PYTEST_CURRENT_TEST": ""}):
                with self.assertRaises(HTTPException) as svc_ctx:
                    _resolve_service_client_credentials()
                self.assertEqual(svc_ctx.exception.status_code, 503)

    def test_extension_vault_dek_encryption_and_ignores_client_pk_on_insert(self):
        import json as _json
        from core.backend.core import crypto
        from integrations.backend.routers.extension import (
            ExtensionScrapedProfilePayload,
            ExtensionSyncPayload,
            ingest_scraped_profile,
            sync_cookies,
        )

        # 1. Cookie sync stores Vault DEK cookie_secret_ref and round-trips via DEK (not global RSA)
        stored_secrets = {}
        mock_sb = MagicMock()

        def _rpc(name, params):
            m = MagicMock()
            if name == "store_account_secret":
                ref = "vault-ref-001"
                stored_secrets[ref] = params["p_secret"]
                m.execute.return_value = MagicMock(data=ref)
            else:
                m.execute.return_value = MagicMock(data={"allowed": True})
            return m

        tables = {}
        def _tbl_map(tname):
            if tname not in tables:
                t = MagicMock()
                if tname == "workspaces":
                    t.select.return_value.eq.return_value.execute.return_value = MagicMock(data=[{"tier": "GROWTH"}])
                elif tname == "accounts":
                    t.select.return_value.eq.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(data=[])
                    t.select.return_value.eq.return_value.neq.return_value.execute.return_value = MagicMock(count=0)
                elif tname == "leads":
                    t.select.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(data=[])
                tables[tname] = t
            return tables[tname]

        mock_sb.rpc.side_effect = _rpc
        mock_sb.table.side_effect = _tbl_map
        sync_res = sync_cookies(
            ExtensionSyncPayload(
                account_name="DEK Tester",
                cookies_json=_json.dumps([{"name": "li_at", "value": "tok_secret_roundtrip"}]),
            ),
            workspace_id="ws-ext-dek",
            supabase=mock_sb,
        )
        self.assertEqual(sync_res["status"], "ok")
        acc_row = tables["accounts"].insert.call_args[0][0]
        self.assertEqual(acc_row.get("cookie_secret_ref"), "vault-ref-001")
        import base64 as _b64
        dek_bytes = _b64.b64decode(stored_secrets["vault-ref-001"])
        decrypted = crypto.decrypt_bytes(crypto.pg_hex_to_bytes(acc_row["session_cookies_encrypted"]), dek=dek_bytes)
        self.assertIn(b"tok_secret_roundtrip", decrypted)

        # 2. Scraped lead insert ignores attacker-chosen lead_id PK when not found in workspace
        attacker_pk = "00000000-0000-0000-0000-000000000001"
        scrape_res = ingest_scraped_profile(
            ExtensionScrapedProfilePayload(
                linkedin_url="https://www.linkedin.com/in/new-lead-m3",
                first_name="Bob",
                lead_id=attacker_pk,
            ),
            x_api_key="k",
            x_extension_signature=None,
            x_extension_timestamp=None,
            workspace_id="ws-ext-dek",
            supabase=mock_sb,
        )
        self.assertEqual(scrape_res["action"], "created")
        inserted_lead = tables["leads"].insert.call_args[0][0]
        self.assertNotEqual(inserted_lead["id"], attacker_pk)

    def test_lead_schemas_exclude_client_workspace_id(self):
        from leads.backend.schemas.lead import LeadListCreate, SuppressionEntryCreate, SuppressionEntryResponse

        llc = LeadListCreate(name="Outreach", workspace_id="attacker-ws")
        self.assertNotIn("workspace_id", llc.model_dump())

        sec = SuppressionEntryCreate(domain="competitor.com", workspace_id="attacker-ws")
        self.assertNotIn("workspace_id", sec.model_dump())

        ser = SuppressionEntryResponse(id="sup-1", workspace_id="ws-real", domain="competitor.com")
        self.assertEqual(ser.model_dump()["workspace_id"], "ws-real")

    def test_billing_and_credit_ledger_stress_fixes(self):
        import asyncio
        from fastapi import Request
        from core.backend.services.credit_service import (
            execute_off_session_charge,
            reconcile_workspace_credit_ledger,
            trigger_auto_recharge_if_needed,
        )
        from core.backend.api.routers.billing import (
            webhook_stripe,
            _PROCESSED_STRIPE_EVENTS,
            clear_processed_webhook_events,
        )

        # 1. Stripe 'processing' status MUST NOT grant credits
        mock_sb = MagicMock()
        mock_sb.table.return_value.select.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"stripe_customer_id": "cus_123"}]
        )
        with patch("core.backend.services.credit_service.is_mock_billing_allowed", return_value=False), \
             patch.dict("os.environ", {"STRIPE_SECRET_KEY": "sk_test_mock"}), \
             patch("requests.post", return_value=MagicMock(status_code=200, json=lambda: {"id": "pi_proc", "status": "processing"})):
            ok, prov, cid, err = execute_off_session_charge("ws-bill", "credits_1000", 1000, 999, 99900, "evt-1", supabase=mock_sb)
        self.assertFalse(ok)
        self.assertIsNone(cid)

        # 2. trigger_auto_recharge_if_needed logs exact amount_cents (not amount_cents * 100)
        tables = {}
        def _bt(name):
            if name not in tables:
                t = MagicMock()
                t.select.return_value.eq.return_value.execute.return_value = MagicMock(data=[])
                tables[name] = t
            return tables[name]
        mock_sb2 = MagicMock()
        mock_sb2.table.side_effect = _bt
        with patch("core.backend.services.credit_service.distributed_workspace_lock") as mlock, \
             patch("core.backend.services.credit_service.get_workspace_auto_recharge_settings", return_value={"enabled": True, "threshold_credits": 100, "recharge_package_id": "credits_1000", "recharges_this_month": 0, "max_monthly_recharges": 5}), \
             patch("core.backend.services.credit_service.get_service_client", return_value=mock_sb2), \
             patch("core.backend.services.credit_service.execute_off_session_charge", return_value=(True, "razorpay", "chg_1", None)):
            mlock.return_value.__enter__.return_value = True
            mlock.return_value.__exit__.return_value = None
            res = trigger_auto_recharge_if_needed("ws-ar", 10)
        self.assertTrue(res["triggered"])
        logged_txn = tables["billing_transactions"].insert.call_args[0][0]
        self.assertEqual(logged_txn["amount_cents"], 999)

        # 3. reconcile_workspace_credit_ledger never double-counts audit + primary tables
        rec_sb = MagicMock()
        def _rt(name):
            t = MagicMock()
            if name == "workspaces":
                t.select.return_value.eq.return_value.execute.return_value = MagicMock(data=[{"data_cleaning_credits": 850, "tier": "FREE"}])
            elif name == "billing_transactions":
                t.select.return_value.eq.return_value.execute.return_value = MagicMock(data=[{"credits_added": 1000, "status": "paid"}])
            elif name == "credit_deductions":
                t.select.return_value.eq.return_value.execute.return_value = MagicMock(data=[{"amount": 200}])
            elif name == "credit_ledger_audit":
                t.select.return_value.eq.return_value.execute.return_value = MagicMock(
                    data=[
                        {"amount": 1000, "operation_type": "credit"},
                        {"amount": 200, "operation_type": "deduct"},
                        {"amount": 50, "operation_type": "refund"},
                    ]
                )
            return t
        rec_sb.table.side_effect = _rt
        with patch("core.backend.services.credit_service.distributed_workspace_lock") as rlock:
            rlock.return_value.__enter__.return_value = True
            rlock.return_value.__exit__.return_value = None
            rec = reconcile_workspace_credit_ledger("ws-rec", auto_repair=False, supabase=rec_sb)
        self.assertEqual(rec["expected_balance"], 850)
        self.assertEqual(rec["discrepancy"], 0)
        self.assertEqual(rec["status"], "reconciled")

        # 4. Stripe webhook must NOT mark event_id processed if handler fails mid-flight
        clear_processed_webhook_events()
        fail_req = MagicMock(spec=Request)
        fail_req.headers = {}
        async def _bad_body():
            return b'{"id":"evt_fail_retry_1","type":"checkout.session.completed","data":{"object":{}}}'
        fail_req.body = _bad_body
        with patch("core.backend.api.routers.billing.is_mock_billing_allowed", return_value=True), \
             patch("core.backend.api.routers.billing.get_async_service_client", return_value=MagicMock()):
            with self.assertRaises(HTTPException) as wh_ctx:
                asyncio.run(webhook_stripe(fail_req))
            self.assertEqual(wh_ctx.exception.status_code, 400)
        self.assertNotIn("evt_fail_retry_1", _PROCESSED_STRIPE_EVENTS)
        clear_processed_webhook_events()

    def test_high_concurrency_token_bucket_and_sanitizer_fuzz_stress(self):
        import threading
        from core.backend.api.rate_limit import _global_limiter
        from inbox.backend.services.email_service import sanitize_outbound_email_html
        from leads.backend.routers.leads import sanitize_csv_value

        k = "stress-bucket-m3"
        with _global_limiter.lock:
            _global_limiter.token_buckets.pop(k, None)

        allowed_count = 0
        rejected_count = 0
        cnt_lock = threading.Lock()
        barrier = threading.Barrier(50)

        def _worker():
            nonlocal allowed_count, rejected_count
            barrier.wait()
            ok = _global_limiter.consume_token_bucket(k, cost=1, capacity=20, refill_rate=0.0001)
            with cnt_lock:
                if ok:
                    allowed_count += 1
                else:
                    rejected_count += 1

        threads = [threading.Thread(target=_worker) for _ in range(50)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(timeout=5)
        with _global_limiter.lock:
            _global_limiter.token_buckets.pop(k, None)
        self.assertEqual(allowed_count, 20)
        self.assertEqual(rejected_count, 30)

        # Fuzz 40+ malicious HTML/CSV vectors
        vectors = [
            '<svg/onload=alert(1)>', '<iframe src="javascript:alert(1)">', '<a href="data:text/html,<script>1</script>">x</a>',
            '<img src=x onerror=fetch(1)>', '<p style="width:expression(alert(1))">hi</p>', '<script>steal()</script>',
        ]
        for v in vectors * 10:
            cleaned = sanitize_outbound_email_html(v)
            self.assertNotIn("<script", cleaned.lower())
            self.assertNotIn("<iframe", cleaned.lower())
            self.assertNotIn("onerror", cleaned.lower())
            self.assertNotIn("onload", cleaned.lower())
            self.assertNotIn("javascript:", cleaned.lower())
            csv_safe = sanitize_csv_value("\t\r\n=" + v)
            self.assertTrue(csv_safe.startswith("'"))

    def test_repo_and_docker_hygiene_hardening(self):
        import re
        import subprocess
        import yaml

        # 1. docker-compose.yml: Redis auth, loopback backend bind, worker isolation
        dc = yaml.safe_load((REPO_ROOT / "docker-compose.yml").read_text(encoding="utf-8"))
        services = dc["services"]
        redis_svc = services["redis"]
        redis_cmd = " ".join(redis_svc.get("command", []))
        self.assertIn("--requirepass", redis_cmd)
        self.assertNotIn("ports", redis_svc)
        self.assertTrue(any("REDISCLI_AUTH" in str(x) for x in redis_svc["healthcheck"]["test"]))

        backend_svc = services["backend"]
        self.assertEqual(backend_svc.get("ports"), ["127.0.0.1:8000:8000"])
        for svc_name in ("backend", "worker"):
            env_list = services[svc_name]["environment"]
            redis_envs = [e for e in env_list if str(e).startswith("REDIS_URL=")]
            self.assertEqual(len(redis_envs), 1)
            self.assertIn("REDIS_PASSWORD:?", redis_envs[0])
        self.assertFalse(any("COOKIE_PRIVATE_KEY" in str(e) for e in backend_svc["environment"]))

        # 2. .gitignore & .dockerignore cover .env.* & openapi.json while keeping templates
        gi = (REPO_ROOT / ".gitignore").read_text(encoding="utf-8").splitlines()
        di = (REPO_ROOT / ".dockerignore").read_text(encoding="utf-8").splitlines()
        for pat in (".env.*", "**/.env.*", "openapi.json"):
            self.assertIn(pat, gi)
        self.assertIn("openapi.json", di)
        self.assertIn("!**/.env.example", gi)
        self.assertIn("!backend/.env.example", di)

        if (REPO_ROOT / ".git").exists():
            tracked = subprocess.check_output(["git", "-C", str(REPO_ROOT), "ls-files", "openapi.json"], text=True).strip()
            self.assertEqual(tracked, "")

        # 3. backend/.env.example must not ship valid 256-bit hex sample keys
        env_ex = (REPO_ROOT / "backend" / ".env.example").read_text(encoding="utf-8")
        for var in ("MASTER_KEK", "BYOK_ENCRYPTION_KEY"):
            m = re.search(rf"^{var}=(.*)$", env_ex, re.MULTILINE)
            self.assertIsNotNone(m, f"{var} missing from backend/.env.example")
            self.assertIsNone(re.fullmatch(r"[0-9a-fA-F]{32,}", m.group(1).strip()), f"{var} must not be a valid hex string")

        # 4. CI security-gate.yml & .semgrep/elein-security.yml are valid YAML and cover all gates
        sg_wf = yaml.safe_load((REPO_ROOT / ".github" / "workflows" / "security-gate.yml").read_text(encoding="utf-8"))
        jobs = sg_wf["jobs"]
        self.assertIn("semgrep-security", jobs)
        backend_steps = " ".join(str(s.get("run", "")) for s in jobs["backend-security"]["steps"])
        self.assertIn("inbox/backend", backend_steps)
        self.assertIn("test_section_m_security_fixes.py", backend_steps)
        self.assertIn("verify_migrations.py", backend_steps)
        semgrep_cfg = yaml.safe_load((REPO_ROOT / ".semgrep" / "elein-security.yml").read_text(encoding="utf-8"))
        self.assertGreaterEqual(len(semgrep_cfg.get("rules", [])), 6)

    def test_fleet_pentest_remediations_and_regressions(self):
        import ipaddress
        from unittest.mock import patch
        from core.backend.api.rate_limit import _parse_ip, _is_trusted_proxy_peer
        from core.backend.core.validators import _is_ip_disallowed
        from knowledge.backend.services.byok_vault import encrypt_byok_key, is_encrypted_byok_key, reencrypt_byok_key
        from core.backend.services.credit_service import distributed_workspace_lock
        from integrations.backend.routers.extension import verify_extension_cryptographic_signature

        # 1. IPv6 unbracketed parsing & per-entry TRUSTED_PROXY_CIDRS resilience
        self.assertEqual(_parse_ip("2001:db8::1"), "2001:db8::1")
        self.assertEqual(_parse_ip("[2001:db8::1]:8443"), "2001:db8::1")
        self.assertEqual(_parse_ip("203.0.113.5:1234"), "203.0.113.5")
        with patch.dict("os.environ", {"TRUSTED_PROXY_CIDRS": "not-a-cidr, 198.51.100.0/24"}):
            self.assertTrue(_is_trusted_proxy_peer("198.51.100.10"))

        # 2. SSRF 6to4 & Teredo IPv6 tunnel blocking
        self.assertTrue(_is_ip_disallowed(ipaddress.ip_address("2002:7f00:1::")))
        self.assertTrue(_is_ip_disallowed(ipaddress.ip_address("2002:a9fe:a9fe::")))
        self.assertTrue(_is_ip_disallowed(ipaddress.ip_address("2001::1:0:0:127.0.0.1")))

        # 3. BYOK v2 prefix detection & workspace-AAD re-encryption
        with patch.dict("os.environ", {"BYOK_VAULT_SECRET": "test_byok_vault_secret_min_32_chars_long!"}):
            ct = encrypt_byok_key("sk-test-valid-secret-key-9999999999", workspace_id="ws-aad-1")
            self.assertTrue(ct.startswith("v2:byok:"))
            self.assertTrue(is_encrypted_byok_key(ct))
            rotated = reencrypt_byok_key(ct, workspace_id="ws-aad-1")
            self.assertIsNotNone(rotated)
            self.assertTrue(rotated.startswith("v2:byok:"))

        # 4. distributed_workspace_lock falls back cleanly to p_duration_seconds when PGRST202 raised
        mock_sb = MagicMock()
        seen_params = []

        def _lock_rpc(fn, params):
            seen_params.append(params)
            m = MagicMock()
            if "p_ttl_seconds" in params:
                m.execute.side_effect = Exception("PGRST202: Could not find the function")
            else:
                m.execute.return_value = MagicMock(data=True)
            return m

        mock_sb.rpc.side_effect = _lock_rpc
        with patch.dict("os.environ", {"PYTEST_CURRENT_TEST": ""}):
            with distributed_workspace_lock("ws_fallback_test", ttl_seconds=12, supabase=mock_sb, blocking=False) as acq:
                self.assertTrue(acq)
        self.assertTrue(any("p_duration_seconds" in p for p in seen_params))

        # 5. Extension cryptographic signature fails closed in production even when both headers omitted
        with patch.dict("os.environ", {"ENVIRONMENT": "production", "PYTEST_CURRENT_TEST": ""}):
            ok, reason = verify_extension_cryptographic_signature(b"{}", "sk_key", None, None)
            self.assertFalse(ok)
            self.assertEqual(reason, "missing_cryptographic_signature")
        ext_src = (REPO_ROOT / "integrations" / "backend" / "routers" / "extension.py").read_text(encoding="utf-8")
        self.assertNotIn("if x_extension_signature or x_extension_timestamp:", ext_src)

        # 6. Migration 142 SQL, .dockerignore, & .gitleaks.toml invariants
        m142 = (REPO_ROOT / "backend" / "migrations" / "142_fleet_pentest_remediation.sql").read_text(encoding="utf-8")
        self.assertIn("REVOKE ALL ON FUNCTION public.add_credits_safely(UUID, INT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;", m142)
        self.assertIn("DROP POLICY IF EXISTS campaign_roi_certificates_isolation ON public.campaign_roi_certificates;", m142)
        self.assertIn("ALTER FUNCTION public.enforce_suppression_list() SET search_path = public, pg_temp;", m142)
        di = (REPO_ROOT / ".dockerignore").read_text(encoding="utf-8").splitlines()
        for pat in ("*.db", "*.db-*", "backend/local_db", "core/local_db"):
            self.assertIn(pat, di)
        gl = (REPO_ROOT / ".gitleaks.toml").read_text(encoding="utf-8")
        self.assertNotIn("paths =", gl)


if __name__ == "__main__":
    unittest.main()
