import os
import json
import pytest
from unittest.mock import MagicMock, patch
from core.backend.services.proxy_routing import ProxyRequiredError
from integrations.backend.services.linkedin_worker import LinkedInWorker

VALID_COOKIES = json.dumps([
    {"name": "li_at", "value": "AQED_TEST_COOKIE_FOR_UNIT_TESTING_ONLY", "domain": ".linkedin.com"},
    {"name": "JSESSIONID", "value": '"ajax:123456789"', "domain": ".linkedin.com"}
])


# =============================================================================
# VERIFICATION 1: LAYER 0 - THE DETERMINISTIC CORE (FOUNDATIONAL)
# =============================================================================
class TestFlawLi01Layer0DeterministicCore:
    """
    Layer 0: Pure deterministic mechanics.
    A LinkedInWorker must deterministically reject bare Playwright headless launches
    when proxy_url is None, empty, whitespace, or malformed, and must pass exact proxy
    settings when a valid proxy URL is provided.
    """

    def setup_method(self):
        # Guarantee no test bypass environment variable leaks into deterministic tests
        self._old_env = os.environ.pop("ALLOW_DIRECT_SCRAPE_FOR_TESTS", None)
        self._old_browserless = os.environ.pop("BROWSERLESS_URL", None)

    def teardown_method(self):
        if self._old_env is not None:
            os.environ["ALLOW_DIRECT_SCRAPE_FOR_TESTS"] = self._old_env
        else:
            os.environ.pop("ALLOW_DIRECT_SCRAPE_FOR_TESTS", None)
        if self._old_browserless is not None:
            os.environ["BROWSERLESS_URL"] = self._old_browserless
        else:
            os.environ.pop("BROWSERLESS_URL", None)

    def test_setup_browser_headless_fails_closed_when_proxy_is_none(self):
        """Playwright launch MUST raise ProxyRequiredError when proxy_url is None."""
        worker = LinkedInWorker(
            cookies_json=VALID_COOKIES,
            proxy_url=None,
            account_id="acc-flaw-li-01-none"
        )
        mock_p = MagicMock()
        with pytest.raises(ProxyRequiredError) as exc_info:
            worker._setup_browser_headless(mock_p)
        
        assert "Direct Playwright launch prohibited" in str(exc_info.value)
        assert "Proxy is strictly required" in str(exc_info.value)
        mock_p.chromium.launch.assert_not_called()

    def test_setup_browser_headless_fails_closed_when_proxy_is_empty_or_whitespace(self):
        """Playwright launch MUST raise ProxyRequiredError when proxy_url is blank or whitespace."""
        for blank in ["", "   ", "\t\n"]:
            worker = LinkedInWorker(
                cookies_json=VALID_COOKIES,
                proxy_url=blank,
                account_id="acc-flaw-li-01-blank"
            )
            mock_p = MagicMock()
            with pytest.raises(ProxyRequiredError) as exc_info:
                worker._setup_browser_headless(mock_p)
            assert "Direct Playwright launch prohibited" in str(exc_info.value)
            mock_p.chromium.launch.assert_not_called()

    def test_setup_browser_headless_fails_closed_when_proxy_is_malformed(self):
        """Playwright launch MUST raise ProxyRequiredError when proxy_url cannot be parsed."""
        for malformed in ["not_a_url", "http://", "socks5://:8080"]:
            worker = LinkedInWorker(
                cookies_json=VALID_COOKIES,
                proxy_url=malformed,
                account_id="acc-flaw-li-01-malformed"
            )
            mock_p = MagicMock()
            with pytest.raises(ProxyRequiredError) as exc_info:
                worker._setup_browser_headless(mock_p)
            assert "Direct Playwright launch prohibited" in str(exc_info.value)
            mock_p.chromium.launch.assert_not_called()

    def test_setup_browser_headless_configures_proxy_when_valid(self):
        """When a valid proxy is supplied, launch_args['proxy'] must be strictly configured."""
        worker = LinkedInWorker(
            cookies_json=VALID_COOKIES,
            proxy_url="http://usr_residential:secret_pass@185.220.101.5:8080",
            account_id="acc-flaw-li-01-valid",
            country_code="US"
        )
        mock_p = MagicMock()
        mock_browser = MagicMock()
        mock_context = MagicMock()
        mock_p.chromium.launch.return_value = mock_browser
        mock_browser.new_context.return_value = mock_context

        browser, context = worker._setup_browser_headless(mock_p)

        assert mock_p.chromium.launch.called
        launch_kwargs = mock_p.chromium.launch.call_args[1]
        assert "proxy" in launch_kwargs
        proxy_settings = launch_kwargs["proxy"]
        assert proxy_settings["server"] == "http://185.220.101.5:8080"
        assert proxy_settings["username"] == "usr_residential"
        assert proxy_settings["password"] == "secret_pass"

        # Verify context proxy configuration
        new_context_kwargs = mock_browser.new_context.call_args[1]
        assert new_context_kwargs["proxy"] == proxy_settings

    def test_get_or_create_context_fails_closed_before_pool_acquisition(self):
        """_get_or_create_context must raise ProxyRequiredError before pool lock or semaphore."""
        worker = LinkedInWorker(
            cookies_json=VALID_COOKIES,
            proxy_url=None,
            account_id="acc-flaw-li-01-pool-preflight"
        )
        with patch("integrations.backend.services.linkedin_worker.global_browser_pool") as mock_pool:
            with pytest.raises(ProxyRequiredError):
                with worker._get_or_create_context():
                    pass
            mock_pool.acquire.assert_not_called()


# =============================================================================
# VERIFICATION 2: LAYER 1 - ENVIRONMENTAL FAILURE ANALYSIS
# =============================================================================
class TestFlawLi01Layer1EnvironmentalFailures:
    """
    Layer 1: Host, network, and service failure modes.
    Verifies Browserless CDP leak defense, pool isolation against stale contexts,
    and job_processor fail-closed behavior during proxy degradation.
    """

    def setup_method(self):
        self._old_env = os.environ.pop("ALLOW_DIRECT_SCRAPE_FOR_TESTS", None)
        self._old_browserless = os.environ.pop("BROWSERLESS_URL", None)

    def teardown_method(self):
        if self._old_env is not None:
            os.environ["ALLOW_DIRECT_SCRAPE_FOR_TESTS"] = self._old_env
        else:
            os.environ.pop("ALLOW_DIRECT_SCRAPE_FOR_TESTS", None)
        if self._old_browserless is not None:
            os.environ["BROWSERLESS_URL"] = self._old_browserless
        else:
            os.environ.pop("BROWSERLESS_URL", None)

    def test_browserless_fails_closed_without_proxy(self):
        """When BROWSERLESS_URL is configured but proxy_url is None, connect_over_cdp must be blocked."""
        os.environ["BROWSERLESS_URL"] = "wss://chrome.browserless.io?token=dev-token-123"
        worker = LinkedInWorker(
            cookies_json=VALID_COOKIES,
            proxy_url=None,
            account_id="acc-browserless-leak-check"
        )
        mock_p = MagicMock()
        with pytest.raises(ProxyRequiredError) as exc_info:
            worker._setup_browser_headless(mock_p)
        assert "Direct Playwright launch prohibited" in str(exc_info.value)
        mock_p.chromium.connect_over_cdp.assert_not_called()

    def test_browserless_injects_proxy_into_cdp_url_when_proxy_provided(self):
        """When BROWSERLESS_URL and proxy are provided, CDP query string must include --proxy and webrtc flag."""
        os.environ["BROWSERLESS_URL"] = "wss://chrome.browserless.io?token=dev-token-123"
        worker = LinkedInWorker(
            cookies_json=VALID_COOKIES,
            proxy_url="http://cdp_user:cdp_pass@192.168.1.100:3128",
            account_id="acc-browserless-proxied"
        )
        mock_p = MagicMock()
        mock_browser = MagicMock()
        mock_context = MagicMock()
        mock_p.chromium.connect_over_cdp.return_value = mock_browser
        mock_browser.new_context.return_value = mock_context

        worker._setup_browser_headless(mock_p)

        assert mock_p.chromium.connect_over_cdp.called
        connected_cdp_url = mock_p.chromium.connect_over_cdp.call_args[0][0]
        assert "--force-webrtc-ip-handling-policy" in connected_cdp_url
        assert "--proxy" in connected_cdp_url
        assert "cdp_user" in connected_cdp_url

    def test_job_processor_fails_closed_and_logs_health_check_on_null_proxy(self):
        """
        When all proxies degrade in a workspace, build_authenticated_proxy_url returns None.
        job_processor.process_single_job must raise ProxyRequiredError, record a fail in
        account_health_checks, and NOT invoke LinkedInWorker.
        """
        import asyncio
        from core.backend.workers.job_processor import process_single_job

        mock_supabase = MagicMock()
        mock_accounts = MagicMock()
        mock_health_checks = MagicMock()
        mock_jobs = MagicMock()

        # Mock accounts query returning an account whose proxies is None/degraded
        mock_supabase.table.side_effect = lambda tbl: {
            "accounts": mock_accounts,
            "account_health_checks": mock_health_checks,
            "processing_jobs": mock_jobs,
        }.get(tbl, MagicMock())

        mock_accounts.select.return_value.eq.return_value.execute.return_value.data = [{
            "id": "acc-degraded-proxy",
            "workspace_id": "ws-123",
            "proxy_id": None,
            "execution_channel": "cloud",
            "last_extension_active_at": None,
            "session_cookies_encrypted": "hex_cookies_payload",
            "proxies": None
        }]

        # Mock crypto to return valid cookie JSON
        with patch("core.backend.core.crypto.decrypt_bytes", return_value=VALID_COOKIES.encode("utf-8")), \
             patch("core.backend.core.crypto.pg_hex_to_bytes", return_value=b"raw"), \
             patch("core.backend.services.proxy_routing.build_authenticated_proxy_url", return_value=None), \
             patch("core.backend.services.impossible_travel_guard.should_mute_cloud_execution", return_value=(False, None)), \
             patch("integrations.backend.services.linkedin_worker.LinkedInWorker") as mock_worker_cls:

            job = {
                "id": "job-flaw-li-01",
                "job_type": "inbox_sync",
                "workspace_id": "ws-123",
                "payload": {"account_id": "acc-degraded-proxy"}
            }

            # Run process_single_job
            asyncio.run(process_single_job(job, mock_supabase))

            # Assert LinkedInWorker was NEVER instantiated
            mock_worker_cls.assert_not_called()

            # Assert job was marked failed with fail-closed message
            mock_jobs.update.assert_called()
            update_payload = mock_jobs.update.call_args[0][0]
            assert update_payload["status"] == "failed"
            assert "Direct execution prohibited" in update_payload["error_msg"]

            # Assert account_health_checks recorded proxy failure
            mock_health_checks.insert.assert_called()
            health_check_payload = mock_health_checks.insert.call_args[0][0]
            assert health_check_payload["check_type"] == "proxy_availability"
            assert health_check_payload["result"] == "fail"

    def test_job_processor_inbox_action_does_not_consume_daily_action_on_proxy_failure(self):
        """
        When proxy is unavailable, inbox_action jobs must fail before consuming daily action limits,
        preventing account action limit exhaustion when proxies degrade.
        """
        import asyncio
        from core.backend.workers.job_processor import process_single_job

        mock_supabase = MagicMock()
        mock_accounts = MagicMock()
        mock_health_checks = MagicMock()
        mock_jobs = MagicMock()

        mock_supabase.table.side_effect = lambda tbl: {
            "accounts": mock_accounts,
            "account_health_checks": mock_health_checks,
            "processing_jobs": mock_jobs,
        }.get(tbl, MagicMock())

        mock_accounts.select.return_value.eq.return_value.execute.return_value.data = [{
            "id": "acc-action-limit-guard",
            "workspace_id": "ws-123",
            "proxy_id": None,
            "execution_channel": "cloud",
            "last_extension_active_at": None,
            "session_cookies_encrypted": "hex_cookies_payload",
            "proxies": None
        }]

        with patch("core.backend.core.crypto.decrypt_bytes", return_value=VALID_COOKIES.encode("utf-8")), \
             patch("core.backend.core.crypto.pg_hex_to_bytes", return_value=b"raw"), \
             patch("core.backend.services.proxy_routing.build_authenticated_proxy_url", return_value=None), \
             patch("core.backend.services.impossible_travel_guard.should_mute_cloud_execution", return_value=(False, None)):

            job = {
                "id": "job-action-flaw-li-01",
                "job_type": "inbox_action",
                "workspace_id": "ws-123",
                "payload": {
                    "account_id": "acc-action-limit-guard",
                    "action": "send_message",
                    "payload_data": {"profile_url": "https://linkedin.com/in/test", "message": "hello"}
                }
            }

            asyncio.run(process_single_job(job, mock_supabase))

            # try_consume_daily_action RPC MUST NOT be called!
            rpc_names = [call_item[0][0] for call_item in mock_supabase.rpc.call_args_list]
            assert "try_consume_daily_action" not in rpc_names
            mock_jobs.update.assert_called()
            update_payload = mock_jobs.update.call_args[0][0]
            assert update_payload["status"] == "failed"
            assert "Direct execution prohibited" in update_payload["error_msg"]


# =============================================================================
# VERIFICATION 3: LAYER 2 - HUMAN PARANOIA & EDGE CASES
# =============================================================================
class TestFlawLi01Layer2HumanParanoia:
    """
    Layer 2: Human error, typos, and developer testing mechanics.
    Verifies that testing environments can deliberately opt in, dynamic toggling works,
    and user input formatting (whitespace, percent-encoding) is resiliently parsed.
    """

    def setup_method(self):
        self._old_env = os.environ.pop("ALLOW_DIRECT_SCRAPE_FOR_TESTS", None)

    def teardown_method(self):
        if self._old_env is not None:
            os.environ["ALLOW_DIRECT_SCRAPE_FOR_TESTS"] = self._old_env
        else:
            os.environ.pop("ALLOW_DIRECT_SCRAPE_FOR_TESTS", None)

    def test_allow_direct_scrape_for_tests_opt_in_allows_direct_launch(self):
        """When ALLOW_DIRECT_SCRAPE_FOR_TESTS is set, unit test suites can run without proxies."""
        os.environ["ALLOW_DIRECT_SCRAPE_FOR_TESTS"] = "1"
        worker = LinkedInWorker(
            cookies_json=VALID_COOKIES,
            proxy_url=None,
            account_id="acc-test-bypass"
        )
        mock_p = MagicMock()
        mock_browser = MagicMock()
        mock_context = MagicMock()
        mock_p.chromium.launch.return_value = mock_browser
        mock_browser.new_context.return_value = mock_context

        browser, context = worker._setup_browser_headless(mock_p)

        assert mock_p.chromium.launch.called
        launch_kwargs = mock_p.chromium.launch.call_args[1]
        assert "proxy" not in launch_kwargs

    def test_unsetting_env_instantly_restores_fail_closed_guard(self):
        """Unsetting ALLOW_DIRECT_SCRAPE_FOR_TESTS instantly re-arms the fail-closed defense."""
        os.environ["ALLOW_DIRECT_SCRAPE_FOR_TESTS"] = "1"
        worker = LinkedInWorker(
            cookies_json=VALID_COOKIES,
            proxy_url=None,
            account_id="acc-test-rearm"
        )
        # Disarm works
        mock_p = MagicMock()
        mock_p.chromium.launch.return_value = MagicMock()
        mock_p.chromium.launch.return_value.new_context.return_value = MagicMock()
        worker._setup_browser_headless(mock_p)
        assert mock_p.chromium.launch.called

        # Re-arm immediately blocks
        del os.environ["ALLOW_DIRECT_SCRAPE_FOR_TESTS"]
        mock_p.reset_mock()
        with pytest.raises(ProxyRequiredError):
            worker._setup_browser_headless(mock_p)
        mock_p.chromium.launch.assert_not_called()

    def test_proxy_url_with_whitespace_and_special_chars_parses_resiliently(self):
        """User input with whitespace, newlines, and percent-encoded characters is cleanly sanitized."""
        noisy_proxy = "  \n\thttp://user%40domain:pass%23word@proxy.grid.io:8080\t  "
        worker = LinkedInWorker(
            cookies_json=VALID_COOKIES,
            proxy_url=noisy_proxy,
            account_id="acc-human-typo"
        )
        mock_p = MagicMock()
        mock_browser = MagicMock()
        mock_context = MagicMock()
        mock_p.chromium.launch.return_value = mock_browser
        mock_browser.new_context.return_value = mock_context

        browser, context = worker._setup_browser_headless(mock_p)

        assert mock_p.chromium.launch.called
        launch_kwargs = mock_p.chromium.launch.call_args[1]
        proxy = launch_kwargs["proxy"]
        assert proxy["server"] == "http://proxy.grid.io:8080"
        assert proxy["username"] == "user@domain"
        assert proxy["password"] == "pass#word"
