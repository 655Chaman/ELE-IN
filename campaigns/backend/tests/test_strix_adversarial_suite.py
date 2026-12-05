"""
Strix Adversarial Pentest & Sibling Coverage Suite (guided by usestrix/strix skills).
Tests real exploit PoCs across JWT, Header/IP Spoofing, SSRF parser confusion,
BFLA sibling routes, RBAC enforcement, and business-logic type/boundary abuse.
"""

import os
import unittest
from unittest.mock import MagicMock, patch

import jwt as pyjwt
from fastapi import HTTPException
from starlette.requests import Request


def _req(headers=None, client_host="198.51.100.42"):
    raw_headers = [(k.lower().encode(), v.encode()) for k, v in (headers or {}).items()]
    scope = {
        "type": "http",
        "method": "GET",
        "path": "/api/test",
        "headers": raw_headers,
        "client": (client_host, 54321),
        "scheme": "https",
        "server": ("api.ele-in.com", 443),
    }
    return Request(scope)


class TestStrixAuthJWTAndHeaderSpoofing(unittest.TestCase):
    def test_jwt_rejects_alg_none_wrong_secret_and_expired_tokens(self):
        from core.backend.api.auth_dep import verify_token_and_get_user_id

        secret = "9c4e7f1b8d2a056e31c49a7f2b6e8d015c3a7e9b2d4f6a8c0e1b3d5f7a9c2e40"
        none_tok = pyjwt.encode({"sub": "u1", "aud": "authenticated"}, None, algorithm="none")
        wrong_tok = pyjwt.encode({"sub": "u1", "aud": "authenticated"}, "attacker_secret_key_32bytes_long!", algorithm="HS256")
        expired_tok = pyjwt.encode({"sub": "u1", "aud": "authenticated", "exp": 1000}, secret, algorithm="HS256")

        with patch.dict(os.environ, {"SUPABASE_JWT_SECRET": secret, "SUPABASE_URL": "", "SUPABASE_KEY": ""}):
            for tok in (none_tok, wrong_tok, expired_tok):
                with self.assertRaises(HTTPException) as cm:
                    verify_token_and_get_user_id(tok)
                self.assertIn(cm.exception.status_code, (401, 503))

    def test_get_client_ip_blocks_xff_spoofing_from_untrusted_peers_and_leftmost_hops(self):
        from core.backend.api.rate_limit import get_client_ip

        # External client cannot spoof allowlisted IP via X-Forwarded-For
        r_ext = _req(headers={"X-Forwarded-For": "10.0.0.1, 127.0.0.1"}, client_host="198.51.100.42")
        self.assertEqual(get_client_ip(r_ext), "198.51.100.42")

        # Behind trusted proxy, attacker-prepended leftmost XFF hop is ignored; rightmost untrusted wins
        r_proxy = _req(headers={"X-Forwarded-For": "1.2.3.4, 203.0.113.9, 10.0.0.2"}, client_host="10.0.0.1")
        self.assertEqual(get_client_ip(r_proxy), "203.0.113.9")


class TestStrixSSRFParserConfusion(unittest.TestCase):
    def test_ssrf_guard_blocks_ipv6_mapped_decimal_hex_userinfo_and_trailing_dot(self):
        from core.backend.services.ssrf_guard import validate_outbound_url, SSRFValidationError

        evasions = [
            "http://[::ffff:127.0.0.1]/",
            "http://[::ffff:169.254.169.254]/latest/meta-data/",
            "http://2130706433/",
            "http://0x7f000001/",
            "http://metadata.google.internal./computeMetadata/v1/",
            "https://example.com@169.254.169.254/",
            "https://example.com\\@169.254.169.254/",
            "https://example.com/\r\nX-Injected: true",
        ]
        for url in evasions:
            with self.assertRaises(SSRFValidationError, msg=f"SSRF evasion was NOT blocked: {url}"):
                validate_outbound_url(url)


class TestStrixBFLASiblingCoverage(unittest.IsolatedAsyncioTestCase):
    async def test_billing_update_auto_recharge_blocks_non_admin_member(self):
        from core.backend.api.routers.billing import update_auto_recharge, AutoRechargeSettingsUpdate

        mock_sb = MagicMock()
        mock_sb.table.return_value.select.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"role": "member"}]
        )
        with patch("core.backend.api.routers.billing.get_service_client", return_value=mock_sb):
            with self.assertRaises(HTTPException) as cm:
                await update_auto_recharge(
                    AutoRechargeSettingsUpdate(enabled=True, threshold_credits=100, recharge_package_id="credits_1000"),
                    workspace_id="ws_1",
                    user_id="u_member",
                    supabase=mock_sb,
                )
        self.assertEqual(cm.exception.status_code, 403)

    def test_api_keys_create_blocks_member_and_viewer(self):
        from integrations.backend.routers.api_keys import create_api_key, CreateApiKeyRequest

        for role in ("member", "viewer"):
            mock_sb = MagicMock()
            mock_sb.table.return_value.select.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
                data=[{"role": role}]
            )
            with self.assertRaises(HTTPException) as cm:
                create_api_key(
                    CreateApiKeyRequest(name="ci_key", scopes=["leads:read"]),
                    workspace_id="ws_1",
                    user_id="u_low",
                    supabase=mock_sb,
                )
            self.assertEqual(cm.exception.status_code, 403)

    def test_approvals_batch_action_respects_cross_workspace_lead_isolation(self):
        from core.backend.api.routers.approvals import batch_approval_action, BatchApprovalRequest

        mock_sb = MagicMock()
        def tbl(name):
            t = MagicMock()
            if name == "workspaces":
                t.select.return_value.eq.return_value.execute.return_value = MagicMock(data=[{"tier": "PRO"}])
            elif name == "approval_queue":
                t.select.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
                    data=[{"id": "app_1", "workspace_id": "ws_A", "status": "pending", "ai_draft": "Hello there!", "lead_id": "lead_B"}]
                )
            elif name == "leads":
                t.select.return_value.eq.return_value.execute.return_value = MagicMock(
                    data=[{"id": "lead_B", "workspace_id": "ws_B"}]
                )
            return t
        mock_sb.table.side_effect = tbl

        with patch("core.backend.api.routers.approvals.enqueue_job") as mock_enq:
            res = batch_approval_action(
                BatchApprovalRequest(approval_ids=["app_1"], action="approve"),
                supabase=mock_sb,
                workspace_id="ws_A",
            )
        self.assertEqual(res["processed_count"], 0)
        self.assertEqual(res["failed_count"], 1)
        mock_enq.assert_not_called()
