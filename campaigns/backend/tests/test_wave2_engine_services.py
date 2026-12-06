"""
Wave 2B Regression Tests: Engine, Pod Load Balancing, DAG, Spintax, Split, Timing,
Triggers, Unsubscribe, Omnichannel, Deliverability, Cooling, Impossible Travel & Runner.
"""

import os
import signal
import sys
import threading
import time
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest
import pytz

from campaigns.backend.services.collision_guard import (
    check_company_domain_exclusivity,
    get_conflicting_active_leads,
)
from campaigns.backend.services.dag_simulation_service import DAGSimulationService
from campaigns.backend.services.dag_validator import (
    check_optimistic_concurrency,
    validate_active_campaign_graph_mutation,
    validate_campaign_dag,
)
from campaigns.backend.services.elein_orchestrator import EleInOrchestrator
from campaigns.backend.services.omnichannel_fallback_service import execute_channel_fallback
from campaigns.backend.services.sender_pod_load_balancer import (
    _IN_MEMORY_DB_BASELINES,
    _IN_MEMORY_RESERVED_DAILY,
    _IN_MEMORY_RESERVED_DAILY_BY_ACTION,
    _IN_MEMORY_RESERVED_HOURLY,
    _IN_MEMORY_RESERVED_HOURLY_BY_ACTION,
    _pod_lock,
    reserve_sender_action,
    select_best_sender,
)
from campaigns.backend.services.sender_pod_service import (
    _is_account_quarantined,
    reassign_lead_sender,
    trigger_pod_failover,
)
from campaigns.backend.services.split_routing_utils import (
    evaluate_split_routing,
    normalize_split_branches,
)
from campaigns.backend.services.sto_service import (
    calculate_warming_backpressure_delay,
    compute_lead_sto_window,
)
from campaigns.backend.services.template_spintax_guard import (
    resolve_spintax,
    validate_template_and_spintax_syntax,
)
from campaigns.backend.services.timezone_utils import (
    calculate_delay_next_run,
    calculate_next_run_at,
    is_working_hours,
)
from campaigns.backend.services.trigger_radar_service import (
    enroll_lead_from_trigger,
    get_trigger_radar_events,
    resolve_trigger_icebreaker_for_lead,
)
from campaigns.backend.services.trigger_service import trigger_workflow_by_webhook
from campaigns.backend.services.unsubscribe_service import (
    process_one_click_unsubscribe,
    verify_unsubscribe_token,
)
from core.backend.services.auto_cooling import probe_and_recover_degraded_proxies
from core.backend.services.deliverability_guard import (
    evaluate_domain_burnout_tripwire,
    evaluate_inbox_deliverability_tripwire,
    rewrite_tracking_links,
)
from core.backend.services.impossible_travel_guard import (
    extract_trusted_client_ip_and_country,
    record_and_verify_account_geodesic_hop,
)
from core.backend.workers import runner


def _make_chain(data=None, exc=None):
    q = MagicMock()
    for m in (
        "select",
        "insert",
        "update",
        "upsert",
        "delete",
        "eq",
        "neq",
        "ilike",
        "in_",
        "lt",
        "lte",
        "gt",
        "gte",
        "is_",
        "or_",
        "order",
        "limit",
        "single",
    ):
        getattr(q, m).return_value = q
    if exc is not None:
        q.execute.side_effect = exc
    else:
        q.execute.return_value = SimpleNamespace(data=data if data is not None else [])
    return q


def _make_sb(tables=None, rpc_fn=None):
    tables = tables or {}
    sb = MagicMock()

    def _tbl(name):
        val = tables.get(name)
        if callable(val):
            return val()
        if isinstance(val, Exception):
            return _make_chain(exc=val)
        return _make_chain(data=val if val is not None else [])

    sb.table.side_effect = _tbl
    if rpc_fn is not None:
        def _rpc(fn, params=None):
            call = MagicMock()
            res = rpc_fn(fn, params or {})
            if isinstance(res, Exception):
                call.execute.side_effect = res
            else:
                call.execute.return_value = SimpleNamespace(data=res)
            return call

        sb.rpc.side_effect = _rpc
    return sb


# ─────────────────────────────────────────────────────────────────────────────
# 1. Orchestrator Dequeue & Sender Pods
# ─────────────────────────────────────────────────────────────────────────────


def test_orchestrator_dequeue_uses_v2_only_no_claim_v3():
    rpc_names = []
    sb = _make_sb(
        tables={
            "campaigns": [{"id": "c1", "workspace_id": "ws1", "status": "ACTIVE", "metadata": {}}],
            "workspaces": [{"id": "ws1", "status": "active", "metadata": {}}],
            "campaign_execution_states": [],
        },
        rpc_fn=lambda fn, p: (rpc_names.append(fn) or []),
    )
    orch = EleInOrchestrator(supabase=sb)
    orch.process_pending_leads()
    assert "claim_execution_states_v3" not in rpc_names
    assert "dequeue_due_leads_v2" in rpc_names


def test_pod_load_balancer_action_isolation_and_no_double_counting():
    with _pod_lock:
        _IN_MEMORY_RESERVED_DAILY.clear()
        _IN_MEMORY_RESERVED_HOURLY.clear()
        _IN_MEMORY_RESERVED_DAILY_BY_ACTION.clear()
        _IN_MEMORY_RESERVED_HOURLY_BY_ACTION.clear()
        _IN_MEMORY_DB_BASELINES.clear()

    acc = {"id": "acc_lb_1", "status": "ACTIVE", "daily_connection_limit": 2, "daily_message_limit": 5}
    db_count = {"connection_request": 0}

    def _usage_tbl():
        q = _make_chain(data=[{"count": db_count["connection_request"]}])
        return q

    sb = _make_sb(tables={"accounts": [acc], "account_daily_action_counts": _usage_tbl})

    r1 = reserve_sender_action("acc_lb_1", "ws_1", "connection_request", supabase=sb, account=acc)
    assert r1["allowed"] is True
    # DB commit raises DB count from 0 -> 1; must absorb 1 in-memory reservation, NOT double count to 2
    db_count["connection_request"] = 1
    r2 = reserve_sender_action("acc_lb_1", "ws_1", "connection_request", supabase=sb, account=acc)
    assert r2["allowed"] is True
    assert r2["remaining_daily"] == 0

    # Exhausting connection_request must NOT block message quota on same account
    r3 = reserve_sender_action("acc_lb_1", "ws_1", "connection_request", supabase=sb, account=acc)
    assert r3["allowed"] is False
    r_msg = reserve_sender_action("acc_lb_1", "ws_1", "message", supabase=sb, account=acc)
    assert r_msg["allowed"] is True


def test_pod_load_balancer_proxy_health_reservation_denial_and_campaign_affinity():
    with _pod_lock:
        _IN_MEMORY_RESERVED_DAILY.clear()
        _IN_MEMORY_RESERVED_HOURLY.clear()
        _IN_MEMORY_RESERVED_DAILY_BY_ACTION.clear()
        _IN_MEMORY_RESERVED_HOURLY_BY_ACTION.clear()
        _IN_MEMORY_DB_BASELINES.clear()

    # Cross-campaign affinity row for camp_other must be ignored; unhealthy proxy_id must be skipped
    sb = _make_sb(
        tables={
            "campaigns": [{"workspace_id": "ws_1", "pod_emergency_paused": False, "pod_dispatch_strategy": "LEAST_LOADED"}],
            "campaign_lead_sender_locks": [{"account_id": "acc_foreign_camp", "campaign_id": "camp_other"}],
            "campaign_enrollments": [],
            "campaign_accounts": [{"account_id": "acc_bad_proxy", "weight": 100}, {"account_id": "acc_capped", "weight": 100}],
            "accounts": [
                {"id": "acc_bad_proxy", "workspace_id": "ws_1", "status": "ACTIVE", "proxy_id": "p_dead", "daily_connection_limit": 20},
                {"id": "acc_capped", "workspace_id": "ws_1", "status": "ACTIVE", "proxy_id": "p_ok", "daily_connection_limit": 5},
            ],
            "proxies": [
                {"id": "p_dead", "status": "QUARANTINED", "is_active": False},
                {"id": "p_ok", "status": "HEALTHY", "is_active": True},
            ],
            "account_daily_action_counts": [{"count": 4}],
        }
    )
    with patch("campaigns.backend.services.sender_pod_load_balancer.reserve_sender_action", return_value={"allowed": False, "reason": "Capped"}):
        res = select_best_sender(
            campaign_id="camp_target",
            workspace_id="ws_1",
            action_type="connection_request",
            supabase=sb,
            lead_id="lead_1",
            reserve_capacity=True,
        )
    assert res["account_id"] is None
    assert res["status"] == "ALL_CAPACITIES_EXHAUSTED"


def test_sender_pod_service_naive_quarantine_failover_and_reassign():
    naive_future = (datetime.now(timezone.utc) + timedelta(hours=2)).replace(tzinfo=None).isoformat()
    assert _is_account_quarantined({"status": "ACTIVE", "quarantined_until": naive_future}) is True

    touched_tables = {}

    def _rec_table(name):
        q = _make_chain(data=[{"id": "enr_p"}])
        if name == "accounts":
            q = _make_chain(data=[{"id": "acc_failed", "workspace_id": "ws_1", "status": "ACTIVE"}])
        elif name == "campaign_enrollments":
            q = _make_chain(data=[{"id": "enr_p1"}])

        def _upd(payload):
            touched_tables.setdefault(name, []).append(payload)
            return q

        q.update.side_effect = _upd
        return q

    sb = MagicMock()
    sb.table.side_effect = _rec_table

    with patch("campaigns.backend.services.sender_pod_service.select_pod_sender", return_value={"account_id": "acc_backup"}):
        trigger_pod_failover(
            failed_account_id="acc_failed",
            campaign_id="camp_1",
            workspace_id="ws_1",
            supabase=sb,
        )
    assert any(u.get("status") == "paused" and u.get("paused_reason") == "SENDER_QUARANTINED" for u in touched_tables.get("campaign_enrollments", []))
    assert "lead_states" not in touched_tables
    assert "campaign_execution_states" in touched_tables

    # reassign_lead_sender uses enrollment_id/lead_id, never opportunity_id
    eq_cols = []

    def _reassign_tbl(name):
        q = _make_chain(data=[{"id": "e1", "workspace_id": "ws_1", "status": "ACTIVE"}])
        orig_eq = q.eq

        def _eq(col, val):
            eq_cols.append((name, col))
            return orig_eq(col, val)

        q.eq.side_effect = _eq
        return q

    sb2 = MagicMock()
    sb2.table.side_effect = _reassign_tbl
    reassign_lead_sender(lead_id="l_1", new_account_id="acc_2", workspace_id="ws_1", supabase=sb2, campaign_id="camp_1")
    assert all(col != "opportunity_id" for tbl, col in eq_cols if tbl == "campaign_execution_states")


# ─────────────────────────────────────────────────────────────────────────────
# 2. DAG Validator, Simulator, Spintax, Split, Timezone & STO
# ─────────────────────────────────────────────────────────────────────────────


def test_dag_validator_disconnected_component_1edge_branch_health_zero_occ_mutation():
    nodes = [
        {"id": "a", "type": "connection_request"},
        {"id": "b", "type": "send_message"},
        {"id": "c", "type": "ab_split"},
        {"id": "d", "type": "send_email", "data": {"selected_inbox": {"email": "s@acme.com", "health_score": 0}}},
    ]
    edges = [
        {"source": "a", "target": "b"},
        {"source": "c", "target": "d", "sourceHandle": "Path A"},
    ]
    rep = validate_campaign_dag(nodes, edges)
    assert "c" in rep["orphaned_node_ids"] and "d" in rep["orphaned_node_ids"]
    assert "c" in rep["dead_end_branch_nodes"]
    assert any(w.get("reason") == "LOW_HEALTH_SCORE" for w in rep["deliverability_warnings"])

    occ = check_optimistic_concurrency(
        {"updated_at": "2026-11-25T10:00:00Z", "metadata": {"version": 1}},
        expected_updated_at="2026-11-25T10:00:00+00:00",
    )
    assert occ["conflict"] is False

    mut = validate_active_campaign_graph_mutation(
        existing_nodes=[{"id": "n1", "type": "action", "data": {"action": "send_email", "delay_days": 1}}],
        new_nodes=[{"id": "n1", "type": "action", "data": {"action": "send_message", "delay_days": 2}}],
        in_flight_node_ids={"n1"},
        existing_edges=[{"source": "n1", "target": "n2"}],
        new_edges=[{"source": "n1", "target": "n3"}],
    )
    assert mut["is_safe"] is False
    assert mut["edge_mutated_nodes"] == ["n1"]
    assert mut["orphaned_in_flight_nodes"] == ["n1"]


def test_dag_simulation_optional_spintax_multi_root_action_node_and_missing_rate():
    sim = DAGSimulationService(spintax_seed=1)
    sp, _ = sim.resolve_spintax("{Hi|} {{first_name}}")
    assert "|" not in sp and "{{first_name}}" in sp

    nodes = [
        {"id": "r1", "type": "action", "data": {"action": "send_email", "subject": "Hello {{missing_tok}}", "body": "Body {{missing_tok}}"}},
        {"id": "r2", "type": "action", "data": {"action": "send_message", "body": "LinkedIn touch"}},
    ]
    edges = []
    res = sim.simulate(
        {"nodes": nodes, "edges": edges},
        sample_leads=[{"id": "l1", "first_name": "Ada"}],
        sender_profiles=[{"id": "s1", "channels": ["EMAIL", "LINKEDIN"], "daily_quota": 50}],
    )
    channels = {s["channel"] for s in res["step_execution_trace"]}
    assert channels == {"EMAIL", "LINKEDIN"}
    # 2 unresolved tokens out of 2 evaluated tokens -> 0.0% resolution rate (not 50% from distinct set!)
    assert res["token_resolution_report"]["resolution_rate_pct"] == 0.0


def test_template_spintax_nested_fallback_empty_fallback_and_optional_prefix():
    val = validate_template_and_spintax_syntax('{{first_name | fallback: ""}} and {{company | {Acme {Inc|LLC}|Co}}}')
    assert val["valid"] is True, val["errors"]
    rendered = resolve_spintax("{|Hello} world", seed="test_seed")
    assert rendered in ("Hello world", " world")
    assert "}" not in rendered and "{" not in rendered


def test_split_routing_duplicate_names_and_seed_parity():
    norm = normalize_split_branches([
        {"branch": "Path A", "weight": 30},
        {"branch": "Path A", "weight": 20},
        {"branch": "Path B", "weight": 50},
    ])
    assert len(norm) == 2
    assert sum(b["basis_points"] for b in norm) == 10000
    assert norm[0]["pct"] == 50.0

    r1 = evaluate_split_routing({"path_a_pct": 50}, lead_id="l1", node_id="n1", campaign_id="camp_a", workspace_id="")
    r2 = evaluate_split_routing({"path_a_pct": 50}, lead_id="l1", node_id="n1", campaign_id="", workspace_id="camp_a")
    assert r1["seed_hash"] != r2["seed_hash"]


def test_timezone_and_sto_overnight_windows_nan_and_naive_datetime():
    # Overnight window Mon-Fri 22:00 - 06:00 UTC:
    # Sat 02:00 UTC is tail of Friday's window -> True
    sat_2am = datetime(2026, 11, 21, 2, 0, tzinfo=timezone.utc)
    # Mon 02:00 UTC is tail of Sunday (inactive) -> False
    mon_2am = datetime(2026, 11, 23, 2, 0, tzinfo=timezone.utc)
    sched = {"start_hour": 22, "end_hour": 6, "active_days": [0, 1, 2, 3, 4], "overnight_sending": True}
    assert is_working_hours("UTC", schedule=sched, now_dt=sat_2am) is True
    assert is_working_hours("UTC", schedule=sched, now_dt=mon_2am) is False

    nxt = calculate_delay_next_run(mon_2am, float("nan"), "days", "UTC", return_aware=True)
    assert nxt > mon_2am

    sto = compute_lead_sto_window(supabase=None, lead_id="l1", tz_str="EST", schedule={"start_hour": 20, "end_hour": 4, "overnight_sending": True})
    assert sto["best_hour"] in set(range(20, 24)) | set(range(0, 4))

    old_created = (datetime.now(timezone.utc) - timedelta(days=45)).replace(tzinfo=None).isoformat()
    bp = calculate_warming_backpressure_delay(account_created_at=old_created, actions_today=5, daily_target=20)
    assert bp["is_warmup"] is False
    assert bp["account_age_days"] >= 44


# ─────────────────────────────────────────────────────────────────────────────
# 3. Triggers, Unsubscribe & Omnichannel Fallback
# ─────────────────────────────────────────────────────────────────────────────


def test_trigger_service_and_radar_db_empty_missing_id_and_icebreaker():
    fake_wf = SimpleNamespace(
        workspace_id="ws_owner",
        definition=SimpleNamespace(nodes=[SimpleNamespace(type="trigger_webhook")]),
    )
    captured = {}
    with patch("campaigns.backend.services.trigger_service.get_workflow", return_value=fake_wf), \
         patch("campaigns.backend.services.trigger_service.execute_workflow_sync", side_effect=lambda wid, ctx: captured.update(ctx) or "run_1"):
        assert trigger_workflow_by_webhook("wf_1", {"k": "v"}, workspace_id="ws_attacker") is None
        assert trigger_workflow_by_webhook("wf_1", {"k": "v"}, workspace_id="ws_owner") == "run_1"
    assert captured["webhook"]["body"] == {"k": "v"}
    assert captured["webhook"]["payload"] == {"k": "v"}

    # Live DB returning empty [] must return [] (not fake seed triggers)
    sb_empty = _make_sb(tables={"trigger_events": []})
    assert get_trigger_radar_events(workspace_id="ws_real", supabase=sb_empty) == []

    # Missing trigger_event_id must return not_found
    res_missing = enroll_lead_from_trigger("does-not-exist", "camp_1", "ws_real", supabase=sb_empty)
    assert res_missing["status"] == "not_found"

    # resolve_trigger_icebreaker_for_lead queries DB trigger_events
    sb_ice = _make_sb(
        tables={
            "trigger_events": [{
                "id": "trig_db_1",
                "lead_id": "lead_99",
                "event_type": "FUNDING_ROUND",
                "generated_icebreaker": "DB Series A congrats!",
            }]
        }
    )
    ice = resolve_trigger_icebreaker_for_lead(workspace_id="ws_real", lead_id="lead_99", supabase=sb_ice)
    assert ice["found"] is True
    assert ice["icebreaker"] == "DB Series A congrats!"


def test_unsubscribe_secret_unset_returns_none_and_purge_error_propagates():
    with patch.dict(os.environ, {"UNSUBSCRIBE_SECRET": "", "SUPABASE_JWT_SECRET": "", "ENV": "production"}, clear=False):
        with patch.dict(os.environ, {"PYTEST_CURRENT_TEST": ""}):
            assert verify_unsubscribe_token("abc.def") is None

    sb = _make_sb(tables={"leads": [], "suppression_list": []})
    with patch("leads.backend.services.suppression_service.add_suppression_entries_bulk"), \
         patch("campaigns.backend.services.unsubscribe_service.retroactive_purge", return_value={"error": "purge DB offline"}):
        with pytest.raises(RuntimeError, match="Retroactive purge failed"):
            process_one_click_unsubscribe("ws_1", "l_1", "USER@ACME.COM", supabase=sb)


def test_omnichannel_fallback_blocks_dnc_and_preserves_copy_without_quote_prefix():
    sb_dnc = _make_sb(
        tables={
            "leads": [{"id": "l1", "workspace_id": "ws_1", "email": "x@acme.com", "is_unsubscribed": True, "status": "UNSUBSCRIBED"}],
        }
    )
    res_dnc = execute_channel_fallback(sb_dnc, "ws_1", "l1", lead_name="@Alice", company="+Acme")
    assert res_dnc["status"] == "suppressed"

    sb_ok = _make_sb(
        tables={
            "leads": [{"id": "l2", "workspace_id": "ws_1", "email": "ok@acme.com", "is_unsubscribed": False, "status": "ACTIVE"}],
            "suppression_list": [],
            "omnichannel_cascade_logs": [],
            "campaign_execution_states": [],
        }
    )
    res_ok = execute_channel_fallback(sb_ok, "ws_1", "l2", lead_name="@Alice", company="+Acme", campaign_id="camp_1", trigger_reason="custom_wait")
    assert res_ok["status"] == "success"
    assert not res_ok["bridge_message"]["body"].startswith("'")
    assert "'@Alice" not in res_ok["bridge_message"]["body"]


# ─────────────────────────────────────────────────────────────────────────────
# 4. Collision, Deliverability, Auto-Cooling, Impossible Travel & Runner
# ─────────────────────────────────────────────────────────────────────────────


def test_collision_guard_future_pending_and_work_email_fallback():
    future_iso = (datetime.now(timezone.utc) + timedelta(days=5)).isoformat()
    sb = _make_sb(
        tables={
            "campaign_enrollments": [{"id": "enr_1", "campaign_id": "00000000-0000-0000-0000-000000000001", "lead_id": "l1"}],
            "campaigns": [{"id": "00000000-0000-0000-0000-000000000001", "status": "ACTIVE"}],
            "campaign_execution_states": [{"enrollment_id": "enr_1", "status": "pending", "next_run_at": future_iso}],
        }
    )
    # Lexicographically larger campaign must NOT yield indefinitely to a state sleeping 5 days in the future
    colliding = get_conflicting_active_leads(
        sb, "ws_1", ["l1"], exclude_campaign_id="ffffffff-ffff-ffff-ffff-ffffffffffff", for_enrollment=False
    )
    assert colliding == set()

    # >=50 indexed domain leads must STILL find work_email domain sibling
    indexed_55 = [{"id": f"dom_{i}"} for i in range(55)]

    def _leads_tbl():
        q = MagicMock()
        for m in ("select", "eq", "limit"):
            getattr(q, m).return_value = q

        def _ilike(col, pat):
            inner = _make_chain(data=[{"id": "sibling_work_email"}] if col == "work_email" else [])
            return inner

        q.ilike.side_effect = _ilike
        q.execute.return_value = SimpleNamespace(data=indexed_55)
        return q

    sb_dom = _make_sb(
        tables={
            "leads": _leads_tbl,
            "campaign_enrollments": [{"id": "e_w", "campaign_id": "camp_other", "lead_id": "sibling_work_email"}],
            "campaigns": [{"id": "camp_other", "status": "ACTIVE"}],
            "campaign_execution_states": [{"enrollment_id": "e_w", "status": "running"}],
        }
    )
    dom_col = check_company_domain_exclusivity(sb_dom, "ws_1", "acme.com", exclude_campaign_id="camp_mine")
    assert dom_col["collision_detected"] is True
    assert dom_col["conflicting_lead_id"] == "sibling_work_email"


def test_deliverability_burnout_nan_and_tracking_skip_rules():
    # 2-inbox domain with 1 burned inbox (50%) trips burnout
    dom = evaluate_domain_burnout_tripwire({"total_sent": 10, "inbox_count": 2, "active_inbox_count": 1})
    assert dom["should_quarantine"] is True

    # NaN threshold must fall back to safe clamped threshold instead of widening
    inb = evaluate_inbox_deliverability_tripwire({"sent_count": 100, "bounce_count": 10}, bounce_threshold_pct=float("nan"))
    assert inb["should_quarantine"] is True

    html = 'Click https://acme.com/offer or <a href="https://acme.com/unsubscribe?id=1">unsub</a> <img src="https://cdn.acme.com/pixel.png" />'
    rew = rewrite_tracking_links(html, tracking_domain="track.mybrand.com", email_id="em_1", workspace_id="ws_1", ssl_verified=True)
    assert "track.mybrand.com/t/c/em_1?u=https%3A%2F%2Facme.com%2Foffer" in rew["body"]
    assert "https://acme.com/unsubscribe?id=1" in rew["body"]
    assert "https://cdn.acme.com/pixel.png" in rew["body"]


def test_auto_cooling_proxy_fail_pushes_quarantined_until_forward():
    updates = []

    def _proxies_tbl():
        q = _make_chain(
            data=[{
                "id": "px_1",
                "status": "quarantined",
                "host": "1.2.3.4",
                "port": 8080,
                "failure_count": 1,
                "quarantined_until": (datetime.now(timezone.utc) - timedelta(hours=3)).isoformat(),
            }]
        )
        q.update.side_effect = lambda p: (updates.append(p) or q)
        return q

    sb = MagicMock()
    sb.table.side_effect = lambda name: _proxies_tbl()
    with patch("accounts.backend.services.account_auto_heal_service.probe_proxy_health", return_value={"ok": False, "status": "quarantined", "error": "timeout"}):
        probe_and_recover_degraded_proxies(sb, cooldown_hours=2)

    assert updates and "quarantined_until" in updates[0]
    new_q_dt = datetime.fromisoformat(updates[0]["quarantined_until"])
    assert new_q_dt > datetime.now(timezone.utc)


def test_impossible_travel_rightmost_untrusted_ip_and_atomic_status_cooling():
    req = SimpleNamespace(
        client=SimpleNamespace(host="10.0.0.5"),
        headers={"x-forwarded-for": "1.1.1.1, 8.8.8.8, 10.0.0.5"},
    )
    with patch.dict(os.environ, {"TRUSTED_PROXIES": "10.0.0.0/8", "BEHIND_REVERSE_PROXY": "false"}):
        ip, _ = extract_trusted_client_ip_and_country(req)
    assert ip == "8.8.8.8"

    updates = []

    def _acc_tbl():
        q = _make_chain(data={
            "id": "acc_geo",
            "last_ip": "8.8.8.8",
            "last_country_code": "US",
            "last_geo_lat": 37.7749,
            "last_geo_lon": -122.4194,
            "last_activity_at": (datetime.now(timezone.utc) - timedelta(minutes=5)).isoformat(),
        })
        q.update.side_effect = lambda p: (updates.append(p) or q)
        return q

    sb = _make_sb(tables={"accounts": _acc_tbl, "impossible_travel_logs": []})
    ev = record_and_verify_account_geodesic_hop("acc_geo", "JP", "203.0.113.5", "cloud", sb)
    assert ev["is_anomaly"] is True
    assert any(u.get("status") == "RATE_LIMITED" and "cooling_until" in u for u in updates)


def test_runner_forward_signal_preserves_nonzero_exit_code():
    runner._SHUTTING_DOWN = False
    with patch("core.backend.workers.runner.terminate_children"), \
         patch.object(sys, "exit", side_effect=SystemExit(7)) as exit_mock:
        with pytest.raises(SystemExit):
            runner._forward_signal(signal.SIGTERM, None, exit_code=7)
        exit_mock.assert_called_once_with(7)
    runner._SHUTTING_DOWN = False
