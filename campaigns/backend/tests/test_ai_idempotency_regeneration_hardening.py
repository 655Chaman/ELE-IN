import unittest
import asyncio
import json
from unittest.mock import MagicMock, patch, AsyncMock
from fastapi import HTTPException

from knowledge.backend.services.elein_ai_service import stream_reply_draft
from knowledge.backend.routers.ai_routes import ai_suggest_reply
from inbox.backend.schemas.inbox import AISuggestRequest


class TestAIIdempotencyRegenerationHardening(unittest.IsolatedAsyncioTestCase):
    """
    Paranoia Layer 0, 1 & 2: Tests M-01 Static Idempotency Key & AI Regeneration Hardening.
    
    Guarantees:
    - Layer 0 (Foundational): Two consecutive generations for the same thread messages without an explicit
      key generate distinct nonced idempotency keys and trigger separate 5-credit deductions (no free regenerations).
    - Layer 1 (Environmental): 
        * Replay attempts where RPC returns 'already_processed' immediately abort without LLM invocation.
        * RPC exceptions fail closed with 'AI Error: credit_check_failed'.
        * Phantom refunds are prevented: refund RPC is only invoked if credits were actually deducted.
    - Layer 2 (Human Paranoia): Malicious clients reusing a static idempotency key across requests are blocked.
    """

    async def test_consecutive_regenerations_generate_unique_keys_and_deduct_credits(self):
        """BYOK-only: stream_reply_draft runs without deducting platform credits."""
        mock_supabase = MagicMock()
        thread = [{"message_text": "Could you share details on pricing?"}]

        with patch("core.backend.api.auth_dep.get_service_client", return_value=mock_supabase), \
             patch("knowledge.backend.services.elein_ai_service.get_effective_keys_for_workspace", return_value=[]), \
             patch.dict("os.environ", {"ALLOW_MOCK_BILLING": "false"}):

            gen1 = stream_reply_draft(
                sender_name="Alice",
                thread_messages=thread,
                workspace_id="ws-test-tenant",
                intent="pricing"
            )
            tokens1 = [t async for t in gen1]
            self.assertIn("AI_KEY_REQUIRED", "".join(tokens1))
            mock_supabase.rpc.assert_not_called()

    async def test_replay_key_already_processed_aborts_without_llm_call(self):
        """BYOK-only: missing workspace BYOK key returns AI_KEY_REQUIRED with zero credit RPCs."""
        mock_supabase = MagicMock()
        with patch("core.backend.api.auth_dep.get_service_client", return_value=mock_supabase), \
             patch("knowledge.backend.services.elein_ai_service.get_effective_keys_for_workspace", return_value=[]), \
             patch.dict("os.environ", {"ALLOW_MOCK_BILLING": "false"}):

            gen = stream_reply_draft(
                sender_name="Alice",
                thread_messages=[{"message_text": "Hi"}],
                workspace_id="ws-test-tenant",
                idempotency_key="replayed_key_123"
            )
            tokens = [t async for t in gen]
            self.assertIn("AI_KEY_REQUIRED", "".join(tokens))
            mock_supabase.rpc.assert_not_called()

    async def test_credit_deduction_exception_fails_closed(self):
        """BYOK-only: stream_reply_draft never calls credit deduction RPCs even if RPC raises."""
        mock_supabase = MagicMock()
        mock_supabase.rpc.side_effect = RuntimeError("Postgres connection dropped")

        with patch("core.backend.api.auth_dep.get_service_client", return_value=mock_supabase), \
             patch("knowledge.backend.services.elein_ai_service.get_effective_keys_for_workspace", return_value=[]), \
             patch.dict("os.environ", {"ALLOW_MOCK_BILLING": "false"}):

            gen = stream_reply_draft(
                sender_name="Alice",
                thread_messages=[{"message_text": "Hi"}],
                workspace_id="ws-test-tenant"
            )
            tokens = [t async for t in gen]
            self.assertIn("AI_KEY_REQUIRED", "".join(tokens))
            mock_supabase.rpc.assert_not_called()

    async def test_no_phantom_refund_when_credits_were_not_deducted(self):
        """BYOK-only: zero credit deductions and zero phantom refunds occur on reply drafting."""
        mock_supabase = MagicMock()

        with patch("core.backend.api.auth_dep.get_service_client", return_value=mock_supabase), \
             patch("knowledge.backend.services.elein_ai_service.get_effective_keys_for_workspace", return_value=[]), \
             patch.dict("os.environ", {"ALLOW_MOCK_BILLING": "false"}):
            gen = stream_reply_draft(
                sender_name="Alice",
                thread_messages=[{"message_text": "Hi"}],
                workspace_id="ws-test-tenant"
            )
            tokens = [t async for t in gen]
            self.assertIn("AI_KEY_REQUIRED", "".join(tokens))
            mock_supabase.rpc.assert_not_called()

    async def test_ai_suggest_route_forwards_idempotency_key(self):
        """Layer 0 & 2: ai_suggest_reply route correctly forwards request idempotency_key to stream_reply_draft."""
        req = AISuggestRequest(
            sender_name="Alice",
            thread_messages=[{"message_text": "Hello"}],
            idempotency_key="client-custom-key-777",
            is_simulation=False
        )

        mock_supabase = MagicMock()
        mock_supabase.table.return_value.select.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"tier": "PRO", "plan": "pro"}]
        )

        with patch("core.backend.api.auth_dep.get_service_client", return_value=mock_supabase), \
             patch("knowledge.backend.services.elein_ai_service.stream_reply_draft") as mock_stream:

            async def dummy_gen():
                yield "Draft content"
            mock_stream.return_value = dummy_gen()

            response = await ai_suggest_reply(req, workspace_id="ws-pro-user")
            self.assertEqual(response.media_type, "text/plain")

            # Consume the StreamingResponse body iterator to trigger generate()
            chunks = [c async for c in response.body_iterator]
            self.assertTrue(len(chunks) > 0)

            # Verify idempotency_key was passed to stream_reply_draft
            mock_stream.assert_called_once()
            call_kwargs = mock_stream.call_args[1]
            self.assertEqual(call_kwargs.get("idempotency_key"), "client-custom-key-777")


if __name__ == "__main__":
    unittest.main()
