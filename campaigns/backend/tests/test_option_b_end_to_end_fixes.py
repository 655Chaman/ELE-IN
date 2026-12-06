import uuid
from datetime import datetime, timezone, timedelta
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest
from fastapi import HTTPException


def _chain_mock(data=None, exc=None):
    m = MagicMock()
    for attr in ("select", "insert", "update", "delete", "upsert", "eq", "neq", "in_", "lte", "gte", "lt", "order", "limit", "is_", "single", "maybe_single"):
        getattr(m, attr).return_value = m
    if exc is not None:
        m.execute.side_effect = exc
    else:
        m.execute.return_value = SimpleNamespace(data=data if data is not None else [], count=len(data) if isinstance(data, list) else 0)
    return m


def test_template_clone_non_uuid_returns_404_without_mutating_downloads():
    from knowledge.backend.routers.assets import clone_community_template

    sb = MagicMock()
    sb.table.return_value = _chain_mock(data=[])
    with pytest.raises(HTTPException) as exc:
        clone_community_template("get_customers", workspace_id="11111111-1111-1111-1111-111111111111", supabase=sb)
    assert exc.value.status_code == 404
    sb.table.return_value.update.assert_not_called()


def test_community_templates_mask_workspace_and_scrub_urls():
    from knowledge.backend.routers.assets import get_community_templates

    row = {
        "id": str(uuid.uuid4()),
        "name": "Clean Template",
        "description": "See https://internal.secret.local/hook?api_key=abc123",
        "workspace_id": str(uuid.uuid4()),
        "tags": ["outreach"],
        "nodes_json": [{"id": "n1", "type": "send_message", "data": {"body": "Hit https://webhook.secret.io/x", "token": "secret123"}}],
        "edges_json": [],
        "downloads": 4,
    }
    sb = MagicMock()
    sb.table.return_value = _chain_mock(data=[row])
    res = get_community_templates(supabase=sb)
    assert len(res) == 1
    assert "workspace_id" not in res[0]
    assert "secret.local" not in res[0]["description"]
    assert "secret.io" not in str(res[0]["nodes_json"])
    assert "secret123" not in str(res[0]["nodes_json"])


def test_spintax_guard_covers_expanded_template_copy_fields():
    from campaigns.backend.services.template_spintax_guard import validate_campaign_nodes_templates

    bad_nodes = [
        {"id": "n1", "type": "send_email", "data": {"subject_template": "Hi {unclosed", "body_template": "Valid"}},
    ]
    res = validate_campaign_nodes_templates(bad_nodes)
    assert len(res) > 0

    bad_comment = [
        {"id": "n2", "type": "comment_on_post", "data": {"comment": "Oops {unclosed"}},
    ]
    assert len(validate_campaign_nodes_templates(bad_comment)) > 0


def test_social_prewarm_router_rejects_suppressed_fallback_channel():
    from campaigns.backend.routers.social_prewarm import execute_fallback_endpoint, ExecuteFallbackPayload

    sb = MagicMock()
    sb.table.return_value = _chain_mock(data=[{"tier": "PRO", "plan": "pro"}])
    payload = ExecuteFallbackPayload(lead_id="lead-1", target_channel="suppressed", lead_name="Pat")
    with pytest.raises(HTTPException) as exc:
        execute_fallback_endpoint(payload, supabase=sb, workspace_id=str(uuid.uuid4()))
    assert exc.value.status_code == 400


def test_debug_verify_signature_strips_sha256_prefix():
    import hashlib
    import hmac
    import time
    from integrations.backend.services.webhook_service import debug_verify_signature

    secret = "whsec_test_option_b_secret"
    ts = str(int(time.time()))
    payload = '{"event":"lead.replied"}'
    digest = hmac.new(secret.encode("utf-8"), f"{ts}.{payload}".encode("utf-8"), hashlib.sha256).hexdigest()

    res = debug_verify_signature(payload_str=payload, secret=secret, signature=f"sha256={digest}", timestamp=ts)
    assert res["is_valid"] is True
    assert res["expected_signature"] == digest


def test_reclaim_orphaned_webhook_deliveries_protects_in_flight_and_unexpired():
    from integrations.backend.services.webhook_service import (
        reclaim_orphaned_webhook_deliveries,
        _IN_FLIGHT_DELIVERIES,
    )

    ws_id = str(uuid.uuid4())
    in_flight_id = str(uuid.uuid4())
    fresh_id = str(uuid.uuid4())
    stale_id = str(uuid.uuid4())
    now = datetime.now(timezone.utc)

    rows = [
        {"id": in_flight_id, "workspace_id": ws_id, "attempt_count": 0, "updated_at": (now - timedelta(minutes=20)).isoformat()},
        {"id": fresh_id, "workspace_id": ws_id, "attempt_count": 0, "updated_at": (now - timedelta(seconds=20)).isoformat()},
        {"id": stale_id, "workspace_id": ws_id, "attempt_count": 0, "updated_at": (now - timedelta(minutes=20)).isoformat()},
    ]

    sb = MagicMock()
    table_mock = _chain_mock(data=rows)
    table_mock.update.return_value = table_mock
    # Simulate Postgres returning only 1 updated row per .eq("id", deliv_id) update
    def exec_fn():
        return SimpleNamespace(data=[{"id": stale_id}], count=len(rows))
    table_mock.execute.side_effect = [
        SimpleNamespace(data=rows, count=len(rows)),
        SimpleNamespace(data=[{"id": stale_id}], count=1),
    ]
    sb.table.return_value = table_mock

    _IN_FLIGHT_DELIVERIES.add(in_flight_id)
    try:
        res = reclaim_orphaned_webhook_deliveries(supabase=sb, workspace_id=ws_id, lease_timeout_seconds=300)
        assert res["reclaimed_count"] == 1
        eq_calls = [c.args for c in table_mock.eq.call_args_list]
        assert ("id", stale_id) in eq_calls
        assert ("id", in_flight_id) not in eq_calls
        assert ("id", fresh_id) not in eq_calls
    finally:
        _IN_FLIGHT_DELIVERIES.discard(in_flight_id)


def test_inbox_thread_messages_catches_22p02_and_preserves_synthetic_mock_eq():
    from inbox.backend.routers.inbox import get_thread_messages

    sb = MagicMock()
    calls = []

    def make_query():
        q = MagicMock()
        def select(*a, **k):
            return q
        def eq(col, val):
            calls.append((col, val))
            q._last_eq = (col, val)
            return q
        def is_(col, val):
            calls.append((col, val))
            return q
        def order(*a, **k):
            return q
        def execute():
            if getattr(q, "_last_eq", None) == ("lead_id", "lead-demo-bad-uuid"):
                raise Exception("22P02 invalid input syntax for type uuid")
            return SimpleNamespace(data=[{"id": "m1", "message_text": "hello", "direction": "inbound", "created_at": "2026-01-01T00:00:00Z"}])
        q.select = select
        q.eq = eq
        q.is_ = is_
        q.order = order
        q.execute = execute
        return q

    sb.table.side_effect = lambda name: make_query()
    res = get_thread_messages("Alice", lead_id="lead-demo-bad-uuid", supabase=sb, workspace_id="ws-1")
    assert len(res) == 1
    assert ("sender_name", "Alice") in calls


def test_ai_suggest_request_accepts_channel_asset_and_model():
    from inbox.backend.schemas.inbox import AISuggestRequest

    req = AISuggestRequest(
        sender_name="Alice",
        thread_messages=[{"message_text": "Too pricey", "direction": "inbound"}],
        channel="linkedin",
        knowledge_asset_id="asset-123",
        ai_model="gpt-4o-mini",
    )
    assert req.channel == "linkedin"
    assert req.knowledge_asset_id == "asset-123"
    assert req.ai_model == "gpt-4o-mini"


def test_webhook_orphan_reclamation_falls_back_without_updated_at():
    from integrations.backend.services.webhook_service import reclaim_orphaned_webhook_deliveries

    ws_id = str(uuid.uuid4())
    stale_id = str(uuid.uuid4())
    now = datetime.now(timezone.utc)
    stale_row = {"id": stale_id, "workspace_id": ws_id, "attempt_count": 0, "created_at": (now - timedelta(minutes=20)).isoformat()}

    select_cols = []
    sb = MagicMock()

    def make_query():
        q = MagicMock()
        def select(cols, *a, **k):
            select_cols.append(cols)
            q._cols = cols
            return q
        q.select = select
        q.eq.return_value = q
        q.lt.return_value = q
        q.limit.return_value = q
        q.update.return_value = q
        def execute():
            if getattr(q, "_cols", "").find("updated_at") >= 0:
                raise Exception("{'message': 'column webhook_deliveries.updated_at does not exist', 'code': '42703'}")
            if q.update.called:
                return SimpleNamespace(data=[{"id": stale_id}], count=1)
            return SimpleNamespace(data=[stale_row], count=1)
        q.execute = execute
        return q

    sb.table.return_value = make_query()
    res = reclaim_orphaned_webhook_deliveries(supabase=sb, workspace_id=ws_id, lease_timeout_seconds=300)
    assert res["reclaimed_count"] == 1
    assert any("updated_at" in c for c in select_cols)
    assert any("updated_at" not in c for c in select_cols)
