import asyncio
import os
import sys
import types
from unittest.mock import MagicMock, AsyncMock, patch

import httpx

from core.backend.api.auth_dep import (
    _force_http1_sync_client,
    _force_http1_async_client,
    _safe_execute_sync_resilient,
)


def test_force_http1_sync_disables_http2_on_real_httpx_clients():
    pg_client = httpx.Client(http2=True)
    auth_client = httpx.Client(http2=True)
    fake_sb = types.SimpleNamespace(
        postgrest=types.SimpleNamespace(session=pg_client),
        auth=types.SimpleNamespace(_http_client=auth_client),
    )
    try:
        assert pg_client._transport._pool._http2 is True
        assert auth_client._transport._pool._http2 is True
        _force_http1_sync_client(fake_sb)
        assert pg_client._transport._pool._http2 is False
        assert auth_client._transport._pool._http2 is False
    finally:
        pg_client.close()
        auth_client.close()


def test_force_http1_async_disables_http2_on_real_httpx_clients():
    async def _run():
        pg_client = httpx.AsyncClient(http2=True)
        auth_client = httpx.AsyncClient(http2=True)
        fake_sb = types.SimpleNamespace(
            postgrest=types.SimpleNamespace(session=pg_client),
            auth=types.SimpleNamespace(_http_client=auth_client),
        )
        try:
            assert pg_client._transport._pool._http2 is True
            assert auth_client._transport._pool._http2 is True
            await _force_http1_async_client(fake_sb)
            assert pg_client._transport._pool._http2 is False
            assert auth_client._transport._pool._http2 is False
        finally:
            await pg_client.aclose()
            await auth_client.aclose()

    asyncio.run(_run())


def test_force_http1_ignores_mock_clients():
    mock_sb = MagicMock()
    _force_http1_sync_client(mock_sb)
    asyncio.run(_force_http1_async_client(mock_sb))


def test_safe_execute_sync_resilient_retries_once_on_errno35():
    calls = {"n": 0}

    def _build():
        calls["n"] += 1
        q = MagicMock()
        if calls["n"] == 1:
            q.execute.side_effect = OSError("[Errno 35] Resource temporarily unavailable")
        else:
            q.execute.return_value = types.SimpleNamespace(data=[{"id": "ws-1"}])
        return q

    res = _safe_execute_sync_resilient(_build)
    assert calls["n"] == 2
    assert res.data == [{"id": "ws-1"}]


def test_stream_reply_draft_yields_contextual_fallback_when_circuit_breaker_open():
    from knowledge.backend.services.elein_ai_service import (
        ai_circuit_breaker,
        stream_reply_draft,
    )

    mock_svc = MagicMock()
    mock_svc.rpc.return_value.execute.return_value = types.SimpleNamespace(
        data={"success": True, "reason": "ok"}
    )

    async def _collect():
        tokens = []
        with patch.object(ai_circuit_breaker, "allow_request", return_value=False), \
             patch("core.backend.api.auth_dep.get_service_client", return_value=mock_svc), \
             patch("knowledge.backend.services.elein_ai_service.check_ai_rate_limit_db", return_value=True), \
             patch.dict(os.environ, {"ALLOW_MOCK_BILLING": "true"}):
            async for tok in stream_reply_draft(
                sender_name="Alice Vance",
                thread_messages=[{"message_text": "What is your pricing?", "direction": "inbound"}],
                workspace_id="ws-test-1",
            ):
                tokens.append(tok)
        return "".join(tokens)

    draft = asyncio.run(_collect())
    assert draft.strip()
    assert "Alice" in draft
    assert "pricing" in draft.lower()
    # BYOK-only: zero credit deduction means zero credit refund when circuit breaker opens
    refund_calls = [c for c in mock_svc.rpc.call_args_list if c.args and c.args[0] == "add_credits_safely"]
    assert len(refund_calls) == 0


def test_inbox_get_threads_resolves_prospect_name_from_leads_on_outbound_last_msg():
    from inbox.backend.routers.inbox import get_inbox_threads

    messages_rows = [
        {
            "sender_name": "Ele-in Revenue Specialist",
            "message_text": "Sure, happy to share pricing details!",
            "direction": "outbound",
            "created_at": "2026-12-01T10:05:00Z",
            "lead_id": "lead-1",
            "account_id": "acc-1",
        },
        {
            "sender_name": "Claire Bennett",
            "message_text": "Could you send pricing?",
            "direction": "inbound",
            "created_at": "2026-12-01T10:00:00Z",
            "lead_id": "lead-1",
            "account_id": "acc-1",
        },
    ]

    class _QueryStub:
        def __init__(self, table_name):
            self.table_name = table_name

        def select(self, *_a, **_kw):
            return self

        def eq(self, *_a, **_kw):
            return self

        def in_(self, *_a, **_kw):
            return self

        def order(self, *_a, **_kw):
            return self

        def limit(self, *_a, **_kw):
            return self

        def execute(self):
            if self.table_name == "messages":
                return types.SimpleNamespace(data=messages_rows)
            if self.table_name == "accounts":
                return types.SimpleNamespace(data=[{"id": "acc-1", "name": "Ele-in Revenue Specialist"}])
            if self.table_name == "leads":
                return types.SimpleNamespace(
                    data=[{
                        "id": "lead-1",
                        "first_name": "Claire",
                        "last_name": "Bennett",
                        "full_name": "Claire Bennett",
                        "company": "Acme Labs",
                        "title": "VP Sales",
                        "deal_stage": "NEW_REPLY",
                        "timezone": "America/New_York",
                    }]
                )
            return types.SimpleNamespace(data=[])

    mock_supabase = MagicMock()
    mock_supabase.table.side_effect = lambda name: _QueryStub(name)

    threads = get_inbox_threads(limit=50, offset=0, account_id=None, supabase=mock_supabase, workspace_id="ws-1")
    assert len(threads) == 1
    assert threads[0]["sender_name"] == "Claire Bennett"
    assert threads[0]["lead_company"] == "Acme Labs"


def test_deduct_credits_falls_back_to_migration_134_rpc_signature_on_pgrst202():
    from core.backend.services.credit_service import deduct_credits

    rpc_calls = []

    def _rpc(fn_name, params):
        rpc_calls.append((fn_name, dict(params)))
        q = MagicMock()
        if "p_action_type" in params:
            q.execute.side_effect = Exception(
                "{'code': 'PGRST202', 'message': 'Could not find the function public.deduct_credits_safely(p_action_type, ...)'}"
            )
        else:
            q.execute.return_value = types.SimpleNamespace(
                data={"success": True, "deducted": params["p_amount"], "remaining_credits": 495}
            )
        return q

    mock_sb = MagicMock()
    mock_sb.rpc.side_effect = _rpc

    with patch("core.backend.services.credit_service.distributed_workspace_lock") as mock_lock, \
         patch("core.backend.services.credit_service.check_and_notify_low_balance"), \
         patch("core.backend.services.credit_service.trigger_auto_recharge_if_needed"):
        mock_lock.return_value.__enter__.return_value = True
        mock_lock.return_value.__exit__.return_value = False
        res = deduct_credits(
            workspace_id="ws-pro-1",
            amount=5,
            action_type="ai_reply_draft",
            idempotency_key="idem-123",
            supabase_client=mock_sb,
        )

    assert len(rpc_calls) == 2
    assert "p_service_type" in rpc_calls[1][1]
    assert "p_description" in rpc_calls[1][1]
    assert res["success"] is True
    assert res["balance"] == 495


def test_stream_reply_draft_retries_next_model_when_first_stream_has_empty_content():
    from knowledge.backend.services.elein_ai_service import (
        ai_circuit_breaker,
        stream_reply_draft,
    )

    class _EmptyStream:
        def __aiter__(self):
            return self

        async def __anext__(self):
            raise StopAsyncIteration

    class _ValidStream:
        def __init__(self):
            self._sent = False

        def __aiter__(self):
            return self

        async def __anext__(self):
            if self._sent:
                raise StopAsyncIteration
            self._sent = True
            return types.SimpleNamespace(
                usage=None,
                choices=[types.SimpleNamespace(delta=types.SimpleNamespace(content="Happy to walk you through it!"))],
            )

    called_models = []

    async def _create(**kwargs):
        called_models.append(kwargs.get("model"))
        if len(called_models) == 1:
            return _EmptyStream()
        return _ValidStream()

    fake_client = types.SimpleNamespace(
        chat=types.SimpleNamespace(completions=types.SimpleNamespace(create=_create))
    )
    mock_svc = MagicMock()
    mock_svc.table.return_value.select.return_value.eq.return_value.limit.return_value.execute.return_value = types.SimpleNamespace(data=[])
    mock_svc.table.return_value.insert.return_value.execute.return_value = types.SimpleNamespace(data=[])

    async def _collect():
        tokens = []
        with patch.object(ai_circuit_breaker, "allow_request", return_value=True), \
             patch("core.backend.api.auth_dep.get_service_client", return_value=mock_svc), \
             patch("knowledge.backend.services.elein_ai_service.check_ai_rate_limit_db", return_value=True), \
             patch("core.backend.services.credit_service.deduct_credits", return_value={"success": True, "balance": 495}), \
             patch("knowledge.backend.services.elein_ai_service.get_effective_keys_for_workspace", return_value=[{"id": "env-1", "key": "k-1"}]), \
             patch("knowledge.backend.services.elein_ai_service._get_async_client", return_value=fake_client), \
             patch("knowledge.backend.services.elein_ai_service._get_synthesis", return_value={}), \
             patch("knowledge.backend.services.elein_ai_service._get_knowledge_context", return_value=""), \
             patch("core.backend.services.credit_service.check_tier_access", return_value=True):
            async for tok in stream_reply_draft(
                sender_name="Elena Rostova",
                thread_messages=[{"message_text": "Tell me more", "direction": "inbound"}],
                workspace_id="ws-pro-1",
            ):
                tokens.append(tok)
        return "".join(tokens)

    draft = asyncio.run(_collect())
    assert len(called_models) >= 2
    assert "Happy to walk you through it!" in draft


def test_stream_reply_draft_handles_empty_thread_messages_without_index_error():
    from knowledge.backend.services.elein_ai_service import (
        ai_circuit_breaker,
        stream_reply_draft,
    )

    class _ValidStream:
        def __init__(self):
            self._sent = False

        def __aiter__(self):
            return self

        async def __anext__(self):
            if self._sent:
                raise StopAsyncIteration
            self._sent = True
            return types.SimpleNamespace(
                usage=None,
                choices=[types.SimpleNamespace(delta=types.SimpleNamespace(content="Hi Elena, quick follow-up!"))],
            )

    async def _create(**_kwargs):
        return _ValidStream()

    fake_client = types.SimpleNamespace(
        chat=types.SimpleNamespace(completions=types.SimpleNamespace(create=_create))
    )
    mock_svc = MagicMock()
    mock_svc.table.return_value.select.return_value.eq.return_value.limit.return_value.execute.return_value = types.SimpleNamespace(data=[])
    mock_svc.table.return_value.insert.return_value.execute.return_value = types.SimpleNamespace(data=[])

    async def _collect():
        tokens = []
        with patch.object(ai_circuit_breaker, "allow_request", return_value=True), \
             patch("core.backend.api.auth_dep.get_service_client", return_value=mock_svc), \
             patch("knowledge.backend.services.elein_ai_service.check_ai_rate_limit_db", return_value=True), \
             patch("core.backend.services.credit_service.deduct_credits", return_value={"success": True, "balance": 495}), \
             patch("knowledge.backend.services.elein_ai_service.get_effective_keys_for_workspace", return_value=[{"id": "env-1", "key": "k-1"}]), \
             patch("knowledge.backend.services.elein_ai_service._get_async_client", return_value=fake_client), \
             patch("knowledge.backend.services.elein_ai_service._get_synthesis", return_value={}), \
             patch("knowledge.backend.services.elein_ai_service._get_knowledge_context", return_value=""), \
             patch("core.backend.services.credit_service.check_tier_access", return_value=True):
            async for tok in stream_reply_draft(
                sender_name="Elena Rostova",
                thread_messages=[],
                workspace_id="ws-pro-1",
            ):
                tokens.append(tok)
        return "".join(tokens)

    draft = asyncio.run(_collect())
    assert "Hi Elena, quick follow-up!" in draft



