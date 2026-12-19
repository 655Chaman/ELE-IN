import os
import unittest
from unittest.mock import MagicMock, patch

from admin.backend.routers import settings as admin_settings_router
from core.backend.services.credit_service import TIER_LIMITS
from core.backend.services import key_service
from knowledge.backend.routers import ai_gateway
from knowledge.backend.services.byok_vault import InvalidKeyFormatError, validate_byok_key
from knowledge.backend.services.elein_ai_service import (
    get_active_nvidia_keys,
    get_effective_keys_for_workspace,
)
from knowledge.backend.services.vector_store import SemanticBrain


class TestBYOKOnlyCutover(unittest.TestCase):
    def test_get_active_nvidia_keys_always_empty(self):
        with patch.dict(os.environ, {"NVIDIA_API_KEY": "nvapi-should-never-load-1234567890"}):
            self.assertEqual(get_active_nvidia_keys(), [])
            self.assertEqual(get_active_nvidia_keys("reply"), [])

    def test_effective_keys_ignores_env_and_returns_only_workspace_byok(self):
        mock_sb = MagicMock()
        with patch.dict(
            os.environ,
            {
                "NVIDIA_API_KEY": "nvapi-env-ignored-1234567890",
                "OPENAI_API_KEY": "sk-env-ignored-123456789012345",
            },
        ), patch("knowledge.backend.services.elein_ai_service.get_service_client", return_value=mock_sb), patch(
            "knowledge.backend.routers.ai_gateway.get_decrypted_workspace_byok_key", return_value=None
        ):
            self.assertEqual(get_effective_keys_for_workspace("ws-free-no-key", "reply"), [])

        with patch.dict(os.environ, {"NVIDIA_API_KEY": "nvapi-env-ignored-1234567890"}), patch(
            "knowledge.backend.services.elein_ai_service.get_service_client", return_value=mock_sb
        ), patch(
            "knowledge.backend.routers.ai_gateway.get_decrypted_workspace_byok_key",
            return_value=("gemini", "AIzaSyValidTestKey1234567890123456"),
        ):
            keys = get_effective_keys_for_workspace("ws-free-with-key", "reply")
            self.assertEqual(len(keys), 1)
            self.assertEqual(keys[0]["provider"], "gemini")

    def test_free_tier_byok_unlocked_and_providers_expanded(self):
        self.assertTrue(TIER_LIMITS["FREE"]["can_byok_ai_keys"])
        self.assertIn("nvidia", ai_gateway.SUPPORTED_BYOK_PROVIDERS)
        self.assertIn("gemini", ai_gateway.SUPPORTED_BYOK_PROVIDERS)

        mock_sb = MagicMock()
        mock_sb.table.return_value.select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{"tier": "FREE"}]
        )
        with patch("knowledge.backend.routers.ai_gateway.check_tier_access", return_value=False):
            settings = ai_gateway.get_ai_settings(supabase=mock_sb, workspace_id="ws-free")
            self.assertTrue(settings["can_byok_ai_keys"])

            test_res = ai_gateway.test_byok_key(
                ai_gateway.TestKeyRequest(
                    provider="gemini",
                    api_key="AIzaSyValidGeminiKey1234567890123456",
                    live_check=False,
                ),
                supabase=mock_sb,
                workspace_id="ws-free",
            )
            self.assertTrue(test_res["valid"])

            with patch("knowledge.backend.routers.ai_gateway.encrypt_byok_key", return_value="enc-cipher"):
                save_res = ai_gateway.update_ai_settings(
                    ai_gateway.AISettingsUpdateRequest(
                        byok_provider="nvidia",
                        byok_key="nvapi-ValidNvidiaKey1234567890123456",
                    ),
                    supabase=mock_sb,
                    workspace_id="ws-free",
                )
                self.assertEqual(save_res["byok_provider"], "nvidia")
                self.assertTrue(save_res["has_byok"])

    def test_gemini_byok_validation(self):
        valid = "AIzaSyValidGeminiKey1234567890123456"
        self.assertEqual(validate_byok_key("gemini", valid), valid)
        with self.assertRaises(InvalidKeyFormatError):
            validate_byok_key("gemini", "sk-not-a-gemini-key-123456789")
        with self.assertRaises(InvalidKeyFormatError):
            validate_byok_key("gemini", "AIza-short")

    def test_local_embeddings_never_call_external_llm(self):
        brain = SemanticBrain(None)
        vecs, used_fallback = brain._generate_embeddings_with_status(["hello world", "outbound sales"])
        self.assertTrue(used_fallback)
        self.assertEqual(len(vecs), 2)
        self.assertEqual(len(vecs[0]), 2048)

    def test_key_service_strips_llm_keys_keeps_non_ai(self):
        with patch.dict(
            os.environ,
            {
                "OPENAI_API_KEY": "sk-should-not-appear-1234567890",
                "NVIDIA_API_KEY": "nvapi-should-not-appear-1234567890",
                "APIFY_API_KEY": "apify_test_non_ai",
            },
            clear=False,
        ):
            current = key_service.get_current_keys()
            self.assertNotIn("api_key_openai", current)
            self.assertNotIn("api_key_nvidia", current)
            self.assertNotIn("api_key_llm", current)
            self.assertEqual(current.get("api_key_apify"), "apify_test_non_ai")

    def test_admin_key_pool_routes_absent(self):
        paths = {getattr(r, "path", "") for r in admin_settings_router.router.routes}
        self.assertFalse(any("/admin/api-keys" in p for p in paths))

    def test_live_check_rejects_gemini_400_and_openrouter_401_and_nvidia_403(self):
        import io
        import urllib.error
        from fastapi import HTTPException

        def make_http_err(url, code, body):
            return urllib.error.HTTPError(url, code, "err", hdrs=None, fp=io.BytesIO(body.encode("utf-8")))

        with patch(
            "urllib.request.urlopen",
            side_effect=make_http_err(
                "https://generativelanguage.googleapis.com/v1beta/models",
                400,
                '{"error":{"status":"INVALID_ARGUMENT","details":[{"reason":"API_KEY_INVALID"}]}}',
            ),
        ):
            with self.assertRaises(HTTPException) as ctx:
                ai_gateway.test_byok_key(
                    ai_gateway.TestKeyRequest(
                        provider="gemini",
                        api_key="AIzaSyInvalidGeminiKey123456789012345",
                        live_check=True,
                    ),
                    supabase=MagicMock(),
                    workspace_id="ws-free",
                )
            self.assertEqual(ctx.exception.status_code, 400)
            self.assertIn("Invalid or inactive Gemini API key", ctx.exception.detail)

        captured_urls = []

        def openrouter_mock(req, timeout=5.0):
            captured_urls.append(req.full_url)
            raise make_http_err(req.full_url, 401, '{"error":{"message":"Unauthorized"}}')

        with patch("urllib.request.urlopen", side_effect=openrouter_mock):
            with self.assertRaises(HTTPException) as ctx:
                ai_gateway.test_byok_key(
                    ai_gateway.TestKeyRequest(
                        provider="openrouter",
                        api_key="sk-or-InvalidOpenRouter123456789012345",
                        live_check=True,
                    ),
                    supabase=MagicMock(),
                    workspace_id="ws-free",
                )
            self.assertEqual(ctx.exception.status_code, 400)
            self.assertEqual(captured_urls, ["https://openrouter.ai/api/v1/key"])

        class _Resp:
            def __enter__(self):
                return self
            def __exit__(self, *a):
                return False
            def read(self):
                return b'{"data":[{"id":"nvidia/nemotron-3.5-lightning-30b-a3b"}]}'

        nvidia_calls = []

        def nvidia_mock(req, timeout=5.0):
            nvidia_calls.append(req.full_url)
            if req.full_url.endswith("/v1/models"):
                return _Resp()
            raise make_http_err(req.full_url, 403, '{"status":403,"detail":"Authorization failed"}')

        with patch("urllib.request.urlopen", side_effect=nvidia_mock):
            with self.assertRaises(HTTPException) as ctx:
                ai_gateway.test_byok_key(
                    ai_gateway.TestKeyRequest(
                        provider="nvidia",
                        api_key="nvapi-InvalidNvidiaKey123456789012345",
                        live_check=True,
                    ),
                    supabase=MagicMock(),
                    workspace_id="ws-free",
                )
            self.assertEqual(ctx.exception.status_code, 400)
            self.assertIn("/v1/chat/completions", nvidia_calls[-1])


if __name__ == "__main__":
    unittest.main()
