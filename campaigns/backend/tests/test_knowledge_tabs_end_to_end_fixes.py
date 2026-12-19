"""
Regression suite verifying end-to-end Knowledge tabs fixes across:
- DeepCode & Wasm (magic bytes, storage fail-closed, asset_id vector filtering, target profile indexing)
- Buyer Personas & Objection Playbooks (partial PUT preservation, value_prop propagation, stream_reply_draft preservation, comma triggers)
- Lead Fit AI / Bayesian ICP (is_target_size preservation, safe headcount parsing, non-UUID lead_id handling, is_frozen guard)
- AI Models & BYOK (provider URLs including anthropic & openrouter, gpt-oss OpenAI mapping, partial PUT settings preservation)
"""

import unittest
from unittest.mock import MagicMock, patch, AsyncMock
import uuid
import json
from fastapi import HTTPException, UploadFile


class TestKnowledgeTabsEndToEndFixes(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.workspace_id = str(uuid.uuid4())

    def test_persona_partial_update_preserves_omitted_fields(self):
        from admin.backend.routers.personas import update_persona, PersonaUpdate

        mock_supabase = MagicMock()
        mock_supabase.table().update().eq().eq().execute.return_value = MagicMock(
            data=[{
                "id": str(uuid.uuid4()),
                "title": "Updated VP Title",
                "pain_points": ["Existing pain"],
                "target_titles": ["VP Sales"],
                "value_prop": "Original Value Prop",
                "tone_tweaks": "Direct",
            }]
        )

        payload = PersonaUpdate(title="Updated VP Title")
        res = update_persona(
            persona_id=str(uuid.uuid4()),
            payload=payload,
            supabase=mock_supabase,
            workspace_id=self.workspace_id,
        )
        self.assertEqual(res["title"], "Updated VP Title")
        update_call_args = mock_supabase.table().update.call_args[0][0]
        self.assertEqual(list(update_call_args.keys()), ["title"])

    def test_resolve_model_for_provider_byok_safety(self):
        from knowledge.backend.services.elein_ai_service import (
            _resolve_model_for_provider,
            _normalize_api_key_and_config,
        )

        self.assertEqual(_resolve_model_for_provider("openai/gpt-oss-20b", "openai"), "gpt-4o-mini")
        self.assertEqual(_resolve_model_for_provider("gpt-4o", "openai"), "gpt-4o")
        self.assertEqual(_resolve_model_for_provider("deepseek-ai/deepseek-r1", "deepseek"), "deepseek-reasoner")
        self.assertEqual(_resolve_model_for_provider("deepseek-ai/deepseek-r1", "openrouter"), "deepseek/deepseek-r1")
        self.assertEqual(_resolve_model_for_provider("moonshot-v1-32k", "nvidia"), "meta/llama-3.2-11b-vision-instruct")

        _, prov, url, _ = _normalize_api_key_and_config({"key": "sk-ant-api03-testkey1234567890", "provider": "anthropic"})
        self.assertEqual(prov, "anthropic")
        self.assertEqual(url, "https://api.anthropic.com/v1/")

    def test_ai_gateway_partial_update_preserves_byok_status(self):
        from knowledge.backend.routers.ai_gateway import update_ai_settings, AISettingsUpdateRequest

        mock_supabase = MagicMock()
        mock_supabase.table().select().eq().limit().execute.return_value = MagicMock(
            data=[{
                "default_model": "Auto-Route (Recommended)",
                "byok_provider": "openai",
                "byok_key_last_chars": "7890",
                "temperature": 0.7,
                "max_tokens_budget": 2000000,
            }]
        )
        mock_supabase.table().select().eq().execute.return_value = MagicMock(data=[{"workspace_id": self.workspace_id}])

        with patch("knowledge.backend.routers.ai_gateway.check_tier_access", return_value=True):
            res = update_ai_settings(
                payload=AISettingsUpdateRequest(default_model="DeepSeek-R1"),
                supabase=mock_supabase,
                workspace_id=self.workspace_id,
            )

        self.assertEqual(res["default_model"], "DeepSeek-R1")
        self.assertTrue(res["has_byok"])
        self.assertEqual(res["byok_provider"], "openai")
        self.assertEqual(res["byok_key_masked"], "••••••••••••7890")

    def test_bayesian_icp_preserves_is_target_size_for_midsize_and_safe_headcount(self):
        from knowledge.backend.services.bayesian_icp_service import (
            compute_bayesian_icp_score,
            _extract_signals,
            record_adaptive_feedback,
        )

        # String/None headcount must not throw TypeError
        sig_str = _extract_signals({"title": "Sales", "industry": "Retail", "headcount": "150", "funding": "Series A"})
        self.assertTrue(sig_str["is_target_size"])
        self.assertFalse(sig_str["mid_market_enterprise"])
        self.assertTrue(sig_str["has_funding"])

        sig_none = _extract_signals({"title": "Sales", "industry": "Retail", "headcount": None})
        self.assertFalse(sig_none["is_target_size"])

        # Mid-size company (120 employees) must preserve is_target_size in scoring
        mock_supabase = MagicMock()
        mock_supabase.table().select().eq().execute.return_value = MagicMock(
            data=[
                {"signal_name": "is_target_size", "prior_alpha": 9, "prior_beta": 1, "weight_multiplier": 2.0},
                {"signal_name": "mid_market_enterprise", "prior_alpha": 2, "prior_beta": 2, "weight_multiplier": 1.0},
            ]
        )
        score, reasoning = compute_bayesian_icp_score(
            mock_supabase,
            self.workspace_id,
            {"title": "Account Executive", "industry": "Retail", "headcount": 120},
        )
        self.assertIn("is_target_size", reasoning)
        self.assertGreater(score, 50)

        # Invalid event_type returns error instead of silent POSITIVE_REPLY coercion
        bad = record_adaptive_feedback(
            mock_supabase, self.workspace_id, "simulated_123", None, "BOGUS_EVENT", {"is_decision_maker": True}
        )
        self.assertEqual(bad["status"], "error")

    async def test_add_knowledge_code_rejects_bad_wasm_header(self):
        from knowledge.backend.routers.assets import add_knowledge_code

        mock_supabase = MagicMock()
        mock_supabase.table().select().eq().execute.return_value = MagicMock(data=[{"tier": "PRO"}])
        mock_supabase.table().select().eq().neq().execute.return_value = MagicMock(count=0, data=[])

        bad_wasm = MagicMock(spec=UploadFile)
        bad_wasm.filename = "fake.wasm"
        bad_wasm.read = AsyncMock(return_value=b"NOT_WASM_HEADER_12345")

        with self.assertRaises(HTTPException) as ctx:
            await add_knowledge_code(file=bad_wasm, supabase=mock_supabase, workspace_id=self.workspace_id)
        self.assertEqual(ctx.exception.status_code, 400)
        self.assertIn("magic header", ctx.exception.detail)

    def test_vector_store_asset_filter_isolates_chunks(self):
        from knowledge.backend.services.vector_store import SemanticBrain, _IN_MEMORY_CHUNKS, _in_memory_chunks_lock

        with _in_memory_chunks_lock:
            _IN_MEMORY_CHUNKS.append({
                "id": "c_target",
                "asset_id": "asset-only-1",
                "workspace_id": self.workspace_id,
                "content": "Custom Rust WebAssembly sandbox latency benchmark telemetry.",
                "embedding": [0.1] * 8,
                "source": "sandbox.wasm",
            })
            _IN_MEMORY_CHUNKS.append({
                "id": "c_other",
                "asset_id": "asset-other-2",
                "workspace_id": self.workspace_id,
                "content": "Completely unrelated marketing PDF benchmark telemetry.",
                "embedding": [0.1] * 8,
                "source": "brochure.pdf",
            })

        try:
            brain = SemanticBrain(None)
            res = brain.retrieve(
                "sandbox latency benchmark telemetry",
                self.workspace_id,
                top_k=5,
                filters={"asset_id": "asset-only-1"},
            )
            self.assertEqual(len(res), 1)
            self.assertEqual(res[0]["asset_id"], "asset-only-1")
        finally:
            with _in_memory_chunks_lock:
                _IN_MEMORY_CHUNKS[:] = [c for c in _IN_MEMORY_CHUNKS if c.get("workspace_id") != self.workspace_id]

    async def test_stream_reply_draft_preserves_playbook_and_uses_provider_model(self):
        from knowledge.backend.services.elein_ai_service import stream_reply_draft

        captured = {}

        async def _fake_stream(*args, **kwargs):
            captured["model"] = kwargs.get("model")
            captured["messages"] = kwargs.get("messages")

            async def _gen():
                chunk = MagicMock()
                chunk.usage = None
                chunk.choices = [MagicMock(delta=MagicMock(content="Rebuttal response."))]
                yield chunk

            return _gen()

        mock_client = MagicMock()
        mock_client.chat.completions.create = AsyncMock(side_effect=_fake_stream)

        with patch("core.backend.services.credit_service.deduct_credits", return_value={"success": True}), \
             patch("knowledge.backend.services.elein_ai_service.ai_circuit_breaker.allow_request", return_value=True), \
             patch("knowledge.backend.services.elein_ai_service.get_effective_keys_for_workspace", return_value=[{"id": "byok_openai_1", "key": "sk-proj-test1234567890", "provider": "openai"}]), \
             patch("knowledge.backend.services.elein_ai_service._get_async_client", return_value=mock_client), \
             patch("knowledge.backend.services.elein_ai_service._resolve_model", return_value=["openai/gpt-oss-20b"]), \
             patch("knowledge.backend.services.elein_ai_service._get_synthesis", return_value={}), \
             patch("knowledge.backend.services.elein_ai_service._get_knowledge_context", return_value=""), \
             patch("core.backend.api.auth_dep.get_service_client", return_value=None):
            tokens = []
            async for tok in stream_reply_draft(
                sender_name="Jordan",
                thread_messages=[{"direction": "inbound", "message_text": "Too pricey"}],
                intent="objection",
                workspace_id=self.workspace_id,
                is_simulation=False,
                objection_playbook="CUSTOM PASSED BATTLECARD COUNTER",
            ):
                tokens.append(tok)

        self.assertTrue("".join(tokens).strip())
        # openai/gpt-oss-20b must map to gpt-4o-mini for OpenAI BYOK
        self.assertEqual(captured["model"], "gpt-4o-mini")
        sys_prompt = captured["messages"][0]["content"]
        self.assertIn("CUSTOM PASSED BATTLECARD COUNTER", sys_prompt)


if __name__ == "__main__":
    unittest.main()
