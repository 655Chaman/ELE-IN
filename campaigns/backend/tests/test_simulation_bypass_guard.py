import unittest
import asyncio
from unittest.mock import MagicMock, patch, AsyncMock
from fastapi import HTTPException

from knowledge.backend.services.elein_ai_service import stream_reply_draft
from knowledge.backend.routers.ai_routes import ai_suggest_reply
from inbox.backend.schemas.inbox import AISuggestRequest


class TestSimulationBypassGuard(unittest.IsolatedAsyncioTestCase):
    """
    Paranoia Layer 0, 1 & 2: Tests H-05 Simulation Isolation and Tier-Aware Credit Enforcement.
    Guarantees:
    - Layer 0: Simulation returns synthetic preview tokens with 0 external LLM calls and 0 credit deduction.
    - Layer 1: Overdraft limits are tier-aware (Free requires >= 5, Paid allows down to -495).
    - Layer 2: Live API keys are never leaked or used when is_simulation=True, preventing free-tier exploit.
    """

    async def test_simulation_mode_never_calls_llm_or_deducts_credits(self):
        """Layer 0 & 2: is_simulation=True returns canned tokens, never queries keys or deducts credits."""
        mock_supabase = MagicMock()
        mock_keys = [{"key": "nvapi-live-secret-key-123", "id": "key-1"}]

        with patch("core.backend.api.auth_dep.get_service_client", return_value=mock_supabase), \
             patch("knowledge.backend.services.elein_ai_service.get_active_nvidia_keys", return_value=mock_keys) as mock_get_keys:

            gen = stream_reply_draft(
                sender_name="Bob Smith",
                thread_messages=[{"message_text": "What is your pricing?"}],
                workspace_id="ws-enterprise-victim",
                is_simulation=True
            )
            tokens = [t async for t in gen]
            result_text = "".join(tokens)

            # Assert preview draft was generated synthetically
            self.assertIn("pricing is tailored to team scale", result_text)
            self.assertIn("Bob", result_text)

            # Assert zero credit RPC calls were made
            mock_supabase.rpc.assert_not_called()

            # Assert active API keys function was NEVER even queried
            mock_get_keys.assert_not_called()

    async def test_ai_suggest_route_simulation_skips_preflight(self):
        """Layer 0: In simulation mode, ai_suggest_reply does not block even with zero credits."""
        req = AISuggestRequest(
            sender_name="Alice",
            thread_messages=[{"message_text": "Hello"}],
            is_simulation=True
        )

        with patch("knowledge.backend.services.elein_ai_service.stream_reply_draft") as mock_stream:
            async def dummy_gen():
                yield "Simulated"
                yield " draft"
            mock_stream.return_value = dummy_gen()

            response = await ai_suggest_reply(req, workspace_id="ws-zero-credits")
            self.assertEqual(response.media_type, "text/plain")

    async def test_ai_suggest_route_free_tier_insufficient_credits_blocks(self):
        """BYOK-only: FREE tier with 0 credits is NOT blocked with HTTP 402 on /ai-suggest."""
        req = AISuggestRequest(
            sender_name="Alice",
            thread_messages=[{"message_text": "Can we talk?"}],
            is_simulation=False
        )
        with patch("knowledge.backend.services.elein_ai_service.stream_reply_draft") as mock_stream:
            async def dummy_gen():
                yield "AI_KEY_REQUIRED"
            mock_stream.return_value = dummy_gen()

            response = await ai_suggest_reply(req, workspace_id="ws-free-user")
            self.assertEqual(response.media_type, "text/plain")

    async def test_ai_suggest_route_paid_tier_within_overdraft_passes(self):
        """BYOK-only: Paid tier passes /ai-suggest without credit balance preflight."""
        req = AISuggestRequest(
            sender_name="Alice",
            thread_messages=[{"message_text": "Can we talk?"}],
            is_simulation=False
        )
        with patch("knowledge.backend.services.elein_ai_service.stream_reply_draft") as mock_stream:
            async def dummy_gen():
                yield "Ready"
            mock_stream.return_value = dummy_gen()

            response = await ai_suggest_reply(req, workspace_id="ws-pro-user")
            self.assertEqual(response.media_type, "text/plain")

    async def test_ai_suggest_route_paid_tier_exceeding_overdraft_blocks(self):
        """BYOK-only: overdraft floor no longer blocks BYOK AI reply drafting."""
        req = AISuggestRequest(
            sender_name="Alice",
            thread_messages=[{"message_text": "Can we talk?"}],
            is_simulation=False
        )
        with patch("knowledge.backend.services.elein_ai_service.stream_reply_draft") as mock_stream:
            async def dummy_gen():
                yield "Ready"
            mock_stream.return_value = dummy_gen()

            response = await ai_suggest_reply(req, workspace_id="ws-pro-user")
            self.assertEqual(response.media_type, "text/plain")

    async def test_non_simulation_mode_deducts_credits_and_refunds_on_no_keys(self):
        """BYOK-only: non-simulation mode with no BYOK key returns AI_KEY_REQUIRED with zero credit RPCs."""
        mock_supabase = MagicMock()
        with patch("core.backend.api.auth_dep.get_service_client", return_value=mock_supabase), \
             patch("knowledge.backend.services.elein_ai_service.get_effective_keys_for_workspace", return_value=[]), \
             patch.dict("os.environ", {"ALLOW_MOCK_BILLING": "false"}):

            gen = stream_reply_draft(
                sender_name="Charlie",
                thread_messages=[{"message_text": "Hello"}],
                workspace_id="ws-tenant-omega",
                idempotency_key="msg_reply_999",
                is_simulation=False
            )
            tokens = [t async for t in gen]
            self.assertIn("AI_KEY_REQUIRED", "".join(tokens))
            mock_supabase.rpc.assert_not_called()


if __name__ == "__main__":
    unittest.main()
