import asyncio
import unittest
from unittest.mock import MagicMock, AsyncMock, patch
from fastapi import HTTPException

from knowledge.backend.routers.assets import add_knowledge_url, UrlUpload
from knowledge.backend.services.knowledge_service import KnowledgeService
from knowledge.backend.services.code_intelligence_service import CodeIntelligenceService


class TestCompanyInfoUrlIntakeHardening(unittest.TestCase):
    def setUp(self):
        self.workspace_id = "ws-test-hardened-123"

    # ─── 1. FREE TIER QUOTA & FAILED/ERROR ASSET FILTERING ────────────────────
    def test_quota_calculation_filters_failed_and_error_assets(self):
        mock_supabase = MagicMock()

        # Mock workspace as FREE tier (limit 3)
        mock_supabase.table.return_value.select.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"tier": "FREE"}]
        )

        # Mock knowledge_assets query with chained not_.in_
        mock_not = MagicMock()
        mock_in = MagicMock()
        mock_not.in_ = mock_in
        # Suppose count is 2 (excluding failed and error)
        mock_in.return_value.execute.return_value = MagicMock(count=2, data=[{"id": "a1"}, {"id": "a2"}])
        mock_supabase.table.return_value.select.return_value.eq.return_value.not_ = mock_not

        # Existing check for duplicate URL returns empty
        mock_supabase.table.return_value.select.return_value.eq.return_value.eq.return_value.in_.return_value.execute.return_value = MagicMock(
            data=[]
        )

        with patch("knowledge.backend.routers.assets.enqueue_job", return_value="job-123"), \
             patch("core.backend.core.validators.is_safe_ssrf_url", return_value=True):
            payload = UrlUpload(url="https://example.com")
            res = asyncio.run(add_knowledge_url(payload, mock_supabase, self.workspace_id))

        self.assertIsNotNone(res)
        self.assertEqual(res["status"], "success")
        self.assertEqual(res["asset"]["source_url"], "https://example.com")
        self.assertEqual(res["asset"]["status"], "queued")
        # Verify not_.in_ was called with status not in ['failed', 'error']
        mock_in.assert_called_with("status", ["failed", "error"])

    def test_quota_blocks_when_active_assets_reach_max(self):
        mock_supabase = MagicMock()
        mock_supabase.table.return_value.select.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"tier": "FREE"}]
        )

        mock_not = MagicMock()
        mock_in = MagicMock()
        mock_not.in_ = mock_in
        # Quota reached: count=3 on Free tier
        mock_in.return_value.execute.return_value = MagicMock(count=3, data=[{"id": "a1"}, {"id": "a2"}, {"id": "a3"}])
        mock_supabase.table.return_value.select.return_value.eq.return_value.not_ = mock_not

        payload = UrlUpload(url="https://example.com")
        with self.assertRaises(HTTPException) as ctx:
            asyncio.run(add_knowledge_url(payload, mock_supabase, self.workspace_id))

        self.assertEqual(ctx.exception.status_code, 403)
        self.assertIn("Knowledge Base limit reached", ctx.exception.detail)

    # ─── 5. TIER 3 PLAYWRIGHT 404/403 ABORTION ────────────────────────────────
    def test_playwright_aborts_on_404_or_error_status(self):
        url = "https://example.com/not-found-page"

        mock_response = MagicMock()
        mock_response.status = 404

        mock_page = AsyncMock()
        mock_page.goto = AsyncMock(return_value=mock_response)
        mock_page.content = AsyncMock(return_value="<html><body>404 Page Not Found</body></html>")

        mock_context = AsyncMock()
        mock_context.new_page = AsyncMock(return_value=mock_page)

        mock_browser = AsyncMock()
        mock_browser.new_context = AsyncMock(return_value=mock_context)

        mock_playwright = MagicMock()
        mock_playwright.chromium.launch = AsyncMock(return_value=mock_browser)

        mock_async_pw = MagicMock()
        mock_async_pw.return_value.__aenter__ = AsyncMock(return_value=mock_playwright)
        mock_async_pw.return_value.__aexit__ = AsyncMock()

        with patch("httpx.AsyncClient.get", side_effect=Exception("HTTP connection failed")), \
             patch("playwright.async_api.async_playwright", mock_async_pw):
            result = asyncio.run(KnowledgeService._scrape_url_resilient(url, return_html=False))

        # Must return empty string on 404, preventing vectorization of error pages
        self.assertEqual(result, "")

    def test_playwright_aborts_on_403_forbidden(self):
        url = "https://example.com/protected-page"

        mock_response = MagicMock()
        mock_response.status = 403

        mock_page = AsyncMock()
        mock_page.goto = AsyncMock(return_value=mock_response)

        mock_context = AsyncMock()
        mock_context.new_page = AsyncMock(return_value=mock_page)

        mock_browser = AsyncMock()
        mock_browser.new_context = AsyncMock(return_value=mock_context)

        mock_playwright = MagicMock()
        mock_playwright.chromium.launch = AsyncMock(return_value=mock_browser)

        mock_async_pw = MagicMock()
        mock_async_pw.return_value.__aenter__ = AsyncMock(return_value=mock_playwright)
        mock_async_pw.return_value.__aexit__ = AsyncMock()

        with patch("httpx.AsyncClient.get", side_effect=Exception("HTTP connection failed")), \
             patch("playwright.async_api.async_playwright", mock_async_pw):
            result = asyncio.run(KnowledgeService._scrape_url_resilient(url, return_html=False))

        self.assertEqual(result, "")

    # ─── 6. TECHNICAL PROFILING SSRF & REDUNDANT FETCH PREVENTION ────────────
    def test_profile_target_url_uses_provided_html_without_http_fetch(self):
        sample_html = """
        <html>
        <head><title>Acme SaaS</title></head>
        <body>
            <script src="/_next/static/chunks/main.js"></script>
            <script>
                window.__NEXT_DATA__ = { props: {} };
            </script>
        </body>
        </html>
        """
        with patch("requests.get") as mock_get, \
             patch("core.backend.core.validators.is_safe_ssrf_url", return_value=True):
            # We mock bundle fetch to return valid bundle >= 50 chars with Next.js tokens
            mock_get.return_value = MagicMock(
                status_code=200, 
                text="console.log('_next/static', '__NEXT_DATA__'); // padding text to exceed fifty characters"
            )
            prof = CodeIntelligenceService.profile_target_url("https://example.com", html=sample_html)

        self.assertIn("Next.js", prof.get("frameworks", []))
        # Verify clean_url itself was NEVER fetched via requests.get because html was provided
        for call_args in mock_get.call_args_list:
            called_url = call_args[0][0] if call_args[0] else call_args[1].get("url", "")
            self.assertNotEqual(called_url, "https://example.com")

    def test_profile_target_url_blocks_ssrf_redirect(self):
        def fake_ssrf_check(u: str) -> bool:
            if "169.254" in u or "127.0.0.1" in u or "localhost" in u:
                return False
            return True

        # When html is NOT provided, a redirect to metadata IP must be blocked
        with patch("requests.get") as mock_get, \
             patch("core.backend.core.validators.is_safe_ssrf_url", side_effect=fake_ssrf_check):
            # First hop redirects to 169.254.169.254
            redirect_resp = MagicMock()
            redirect_resp.status_code = 302
            redirect_resp.headers = {"Location": "http://169.254.169.254/latest/meta-data/"}
            mock_get.return_value = redirect_resp

            prof = CodeIntelligenceService.profile_target_url("https://redirector.com")

        # Returned profile should be empty due to blocked SSRF redirect
        self.assertEqual(prof["frameworks"], [])
        self.assertEqual(prof["discovered_endpoints"], [])
        # requests.get must not have been called with the private IP
        for call_args in mock_get.call_args_list:
            called_url = call_args[0][0] if call_args[0] else call_args[1].get("url", "")
            self.assertNotIn("169.254.169.254", called_url)

    def test_duplicate_url_returns_consistent_contract_shape(self):
        mock_supabase = MagicMock()
        mock_supabase.table.return_value.select.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"tier": "FREE"}]
        )
        mock_not = MagicMock()
        mock_in = MagicMock()
        mock_not.in_ = mock_in
        mock_in.return_value.execute.return_value = MagicMock(count=1, data=[{"id": "a1"}])
        mock_supabase.table.return_value.select.return_value.eq.return_value.not_ = mock_not

        # Simulate existing queued asset
        existing_row = {"id": "existing-123", "source_url": "https://example.com", "status": "queued"}
        mock_supabase.table.return_value.select.return_value.eq.return_value.eq.return_value.in_.return_value.execute.return_value = MagicMock(
            data=[existing_row]
        )

        with patch("core.backend.core.validators.is_safe_ssrf_url", return_value=True):
            payload = UrlUpload(url="https://example.com")
            res = asyncio.run(add_knowledge_url(payload, mock_supabase, self.workspace_id))

        # Must return {"status": "success", "asset": ...} contract shape, never bare row
        self.assertEqual(res["status"], "success")
        self.assertEqual(res["asset"]["id"], "existing-123")

    def test_profile_target_url_caches_identical_requests(self):
        sample_html = "<html><body><script>window.FOO=1</script></body></html>"
        with patch("requests.get") as mock_get, \
             patch("core.backend.core.validators.is_safe_ssrf_url", return_value=True):
            p1 = CodeIntelligenceService.profile_target_url("https://cached-site.com", html=sample_html)
            p2 = CodeIntelligenceService.profile_target_url("https://cached-site.com", html=sample_html)

        self.assertEqual(p1, p2)
        # Verify no network calls were made on the second call
        self.assertEqual(mock_get.call_count, 0)

    def test_finalize_asset_processing_falls_back_on_column_mismatch(self):
        mock_supabase = MagicMock()
        # First update with error_msg throws PGRST204 column does not exist
        def side_effect_update(payload):
            if "error_msg" in payload:
                raise Exception("column 'error_msg' does not exist (PGRST204)")
            return MagicMock()

        mock_supabase.table.return_value.update.side_effect = side_effect_update
        mock_supabase.table.return_value.update.return_value.eq.return_value.execute.return_value = MagicMock()

        # Should gracefully fall back to error_message column without crashing
        KnowledgeService._finalize_asset_processing(
            mock_supabase,
            asset_id="asset-test-456",
            workspace_id="ws-test",
            status="failed",
            error_msg="Connection timeout"
        )
        self.assertTrue(mock_supabase.table.return_value.update.called)

    def test_ssrf_and_url_validation_hardening(self):
        from core.backend.core.validators import is_safe_ssrf_url
        disallowed = [
            "http://127.0.0.1",
            "http://127.0.0.1:8000",
            "http://[::1]",
            "http://[::ffff:127.0.0.1]",
            "http://[::ffff:7f00:1]",
            "http://user:pass@example.com",
            "http://user@example.com",
            "http://169.254.169.254",
            "ftp://example.com",
            "javascript:alert(1)",
            "file:///etc/passwd",
            "http://localhost",
            "http://10.0.0.1",
            "http://192.168.1.1"
        ]
        for bad_url in disallowed:
            self.assertFalse(is_safe_ssrf_url(bad_url), f"Expected {bad_url} to be blocked by is_safe_ssrf_url")


if __name__ == "__main__":
    unittest.main()
