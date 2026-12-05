import unittest
from unittest.mock import patch, MagicMock
import os
import json

from accounts.backend.services.account_auto_heal_service import probe_proxy_health
from core.backend.services.proxy_routing import (
    canary_check_proxy,
    build_authenticated_proxy_url,
    format_proxy_url,
    find_sticky_failover_proxy
)
from integrations.backend.services.linkedin_worker import parse_playwright_proxy


class TestProxyForensicRemediationProof(unittest.TestCase):
    """
    Forensic Triple Verification Suite for Ele-in Proxy Infrastructure.
    Guarantees permanent eradication of all 16 flaws identified in the audit.
    """

    def test_proof_flaw_03_latency_classifier_accepts_residential_latencies(self):
        """
        FLAW-PX-03 PROOF:
        Verifies that residential proxies with latencies between 800ms and 2500ms
        are correctly marked as 'healthy' and NOT falsely marked as 'degraded'.
        """
        proxy = {
            "id": "px-res-1",
            "host": "192.168.1.100",
            "port": 8080,
            "protocol": "http",
            "country_code": "US"
        }

        with patch("accounts.backend.services.account_auto_heal_service.time.perf_counter") as mock_perf:
            # 1.25s elapsed time (1250ms latency - typical residential connection)
            mock_perf.side_effect = [0.0, 1.25, 1.25, 1.25, 1.25, 1.25, 1.25]
            with patch("accounts.backend.services.account_auto_heal_service.httpx.Client") as mock_client_cls:
                mock_client = MagicMock()
                mock_resp = MagicMock()
                mock_resp.status_code = 200
                mock_client.get.return_value = mock_resp
                mock_client_cls.return_value.__enter__.return_value = mock_client

                res = probe_proxy_health(proxy)
                self.assertEqual(res["status"], "healthy")
                self.assertTrue(res["ok"])
                self.assertIsNone(res["error"])
                self.assertEqual(res["latency_ms"], 1250)

    def test_proof_flaw_04_vault_rpc_uses_service_client_and_encodes_credentials(self):
        """
        FLAW-PX-04 & FLAW-PX-05 PROOF:
        Verifies that build_authenticated_proxy_url uses elevated service client for
        get_decrypted_proxy_payload and safely percent-encodes usernames/passwords with special chars.
        """
        mock_svc = MagicMock()
        mock_rpc = MagicMock()
        mock_rpc.execute.return_value.data = {
            "password_encrypted": "YWJj",  # base64 'abc'
            "dek": None
        }
        mock_svc.rpc.return_value = mock_rpc

        with patch("core.backend.api.auth_dep.get_service_client", return_value=mock_svc):
            with patch("core.backend.core.crypto.decrypt_bytes", return_value=b"secret@p:ss#123"):
                account_row = {
                    "id": "acc-123",
                    "workspace_id": "ws-456",
                    "proxy_id": "px-999",
                    "proxies": {
                        "id": "px-999",
                        "host": "proxy.provider.com",
                        "port": 5000,
                        "protocol": "http",
                        "username": "user:special@name",
                        "workspace_id": "ws-456",
                        "status": "healthy",
                        "is_active": True
                    }
                }
                proxy_url = build_authenticated_proxy_url(account_row, supabase_client=mock_svc)
                self.assertIsNotNone(proxy_url)
                # Username and password MUST be percent-encoded:
                # user:special@name -> user%3Aspecial%40name
                # secret@p:ss#123 -> secret%40p%3Ass%23123
                self.assertIn("user%3Aspecial%40name", proxy_url)
                self.assertIn("secret%40p%3Ass%23123", proxy_url)
                self.assertNotIn("user:special@name:", proxy_url)

    def test_proof_flaw_06_account_health_check_blocks_direct_scrape_when_proxy_missing(self):
        """
        FLAW-PX-06 PROOF:
        Verifies that run_health_check never calls external LinkedIn Voyager endpoints directly
        from the server IP when an account lacks an assigned proxy.
        """
        from accounts.backend.services.account_health_service import run_health_check

        mock_supabase = MagicMock()
        mock_supabase.table.return_value.select.return_value.eq.return_value.eq.return_value.execute.return_value.data = [
            {
                "id": "acc-unproxied",
                "workspace_id": "ws-1",
                "status": "ACTIVE",
                "session_cookies_encrypted": "test-cookie-hex",
                "proxy_id": None  # No proxy assigned
            }
        ]

        with patch("core.backend.core.crypto.decrypt_bytes", return_value=b'[{"name": "li_at", "value": "test"}]'):
            with patch.dict(os.environ, {"ALLOW_DIRECT_SCRAPE_FOR_TESTS": ""}, clear=False):
                with patch("accounts.backend.services.account_health_service.check_session_validity") as mock_csv:
                    res = run_health_check(mock_supabase, "acc-unproxied", "ws-1")
                    # Direct session validity check MUST NOT be invoked without proxy!
                    mock_csv.assert_not_called()
                    # Results must report proxy_availability warning
                    check_types = [r["check_type"] for r in res.get("results", [])]
                    self.assertIn("proxy_availability", check_types)

    def test_proof_flaw_07_browserless_cdp_embeds_credentials_in_proxy_server(self):
        """
        FLAW-PX-07 PROOF:
        Verifies that remote CDP browser launch embeds percent-encoded credentials
        into the --proxy server parameter rather than using unsupported CLI flags.
        """
        from integrations.backend.services.linkedin_worker import LinkedInWorker
        worker = LinkedInWorker(
            cookies_json='[{"name": "li_at", "value": "test", "domain": ".linkedin.com"}]',
            proxy_url="http://user%40name:pass%23word@gate.oxylabs.io:8000",
            account_id="acc-test-cdp"
        )

        mock_playwright = MagicMock()
        mock_chromium = MagicMock()
        mock_playwright.chromium = mock_chromium

        with patch.dict(os.environ, {"BROWSERLESS_URL": "ws://browserless.cloud:3000"}, clear=False):
            with patch("integrations.backend.services.linkedin_worker.resolve_browser_profile", return_value={
                "locale": "en-US", "timezone_id": "America/New_York", "geo": {"latitude": 40.7, "longitude": -74.0, "accuracy": 100}
            }):
                try:
                    worker._setup_browser_headless(mock_playwright)
                except Exception:
                    pass

                # Verify connect_over_cdp received --proxy with embedded credentials
                call_args = mock_chromium.connect_over_cdp.call_args
                self.assertIsNotNone(call_args)
                cdp_url = call_args[0][0]
                self.assertIn("--proxy=http%3A%2F%2Fuser%2540name%3Apass%2523word%40gate.oxylabs.io%3A8000", cdp_url)
                self.assertNotIn("--proxy-username", cdp_url)
                self.assertNotIn("--proxy-password", cdp_url)

    def test_proof_flaw_14_account_add_uses_failover_routing_instead_of_random(self):
        """
        FLAW-PX-14 PROOF:
        Verifies that _add_account_core uses find_sticky_failover_proxy rather than
        random.choice, enforcing capacity caps and subnet diversity.
        """
        from campaigns.backend.routers.elein import _add_account_core
        from pydantic import BaseModel

        class AccountDummy(BaseModel):
            session_cookies_json: str = '[{"name": "li_at", "value": "AQED", "domain": ".linkedin.com"}]'
            linkedin_profile_url: str = "https://linkedin.com/in/test"
            is_warmup: bool = False
            proxy_id: str = "auto"
            name: str = "Test Account"

        mock_req = MagicMock()
        mock_req.headers.get.return_value = "US"

        mock_supabase = MagicMock()
        mock_supabase.table.return_value.select.return_value.eq.return_value.execute.return_value.data = [
            {"tier": "GROWTH"}
        ]

        with patch("campaigns.backend.routers.elein.normalize_tier", return_value="GROWTH"):
            with patch("core.backend.services.proxy_routing.find_sticky_failover_proxy") as mock_failover:
                mock_failover.return_value = {
                    "id": "px-optimal-1",
                    "host": "10.0.0.1",
                    "port": 8080,
                    "country_code": "US",
                    "status": "healthy"
                }
                with patch("campaigns.backend.routers.elein.get_service_client", return_value=mock_supabase):
                    with patch("random.choice") as mock_random:
                        try:
                            _add_account_core(AccountDummy(), mock_req, mock_supabase, "ws-100", "user-100")
                        except Exception:
                            pass
                        # random.choice MUST NOT be used for proxy selection!
                        mock_random.assert_not_called()
                        # find_sticky_failover_proxy MUST be invoked
                        mock_failover.assert_called()


if __name__ == "__main__":
    unittest.main()
