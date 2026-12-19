"""
Wave 1D Execution Engine, Orchestrator, Worker & Rate Limiter Regression Tests.

Covers L0 (Foundational), L1 (Environmental), and L2 (Human Error) fixes across:
- core/backend/services/account_rate_limiter.py
- core/backend/workers/job_processor.py
- campaigns/backend/services/elein_orchestrator.py
- campaigns/backend/services/elein_executor.py
"""

import asyncio
import copy
import os
import threading
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

from core.backend.services import account_rate_limiter
from core.backend.workers import job_processor
from campaigns.backend.services.elein_orchestrator import ACTION_TYPE_MAP, EleInOrchestrator, interpolate
from campaigns.backend.services.elein_executor import EleInNodeExecutor, Branch


def _make_table_chain(data=None, exc=None):
    """Build a chainable mock Supabase table query object."""
    q = MagicMock()
    for method in (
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
        getattr(q, method).return_value = q
    if exc is not None:
        q.execute.side_effect = exc
    else:
        q.execute.return_value = SimpleNamespace(data=data if data is not None else [])
    return q


def _make_mock_supabase(tables=None, rpc_fn=None):
    """Create a table-dispatched mock Supabase client."""
    tables = tables or {}
    sb = MagicMock()

    def _table(name):
        entry = tables.get(name)
        if callable(entry):
            return entry()
        if isinstance(entry, Exception):
            return _make_table_chain(exc=entry)
        if isinstance(entry, MagicMock):
            return entry
        return _make_table_chain(data=entry if entry is not None else [])

    sb.table.side_effect = _table

    if rpc_fn is not None:
        def _rpc(fn_name, params=None):
            call = MagicMock()
            val = rpc_fn(fn_name, params or {})
            if isinstance(val, Exception):
                call.execute.side_effect = val
            else:
                call.execute.return_value = SimpleNamespace(data=val)
            return call

        sb.rpc.side_effect = _rpc
    else:
        rpc_call = MagicMock()
        rpc_call.execute.return_value = SimpleNamespace(data={"allowed": True})
        sb.rpc.return_value = rpc_call

    return sb


# ─────────────────────────────────────────────────────────────────────────────
# 1. account_rate_limiter.py fixes
# ─────────────────────────────────────────────────────────────────────────────


class TestAccountRateLimiterWave1D:
    def setup_method(self):
        account_rate_limiter.reset_account_rate_limiter_state()

    def teardown_method(self):
        account_rate_limiter.reset_account_rate_limiter_state()

    def test_db_rpc_exception_falls_back_to_in_memory_ceilings_not_fail_open(self):
        """L1: DB RPC errors must enforce strict in-memory hourly/daily limits instead of allowing unlimited burst."""
        sb = _make_mock_supabase(
            tables={"accounts": []},
            rpc_fn=lambda fn, p: RuntimeError("DB RPC timeout"),
        )
        # Connection hourly limit is 10: first 10 allowed, 11th blocked by in-memory guard
        for _ in range(10):
            res = account_rate_limiter.check_and_increment_account_action(
                account_id="acc_db_err",
                workspace_id="ws_1",
                action_type="connection_request",
                supabase=sb,
            )
            assert res["allowed"] is True

        blocked = account_rate_limiter.check_and_increment_account_action(
            account_id="acc_db_err",
            workspace_id="ws_1",
            action_type="connection_request",
            supabase=sb,
        )
        assert blocked["allowed"] is False
        assert blocked["status"] == "deferred_hourly_limit"

    def test_unconfigured_mock_rpc_does_not_bypass_gate(self):
        """L1: Unconfigured MagicMock RPC result must fail closed rather than matching Mock bypass."""
        sb = MagicMock()
        sb.table.side_effect = lambda name: _make_table_chain(data=[])
        # Default sb.rpc(...).execute().data is an unconfigured MagicMock (not dict/bool)
        res = account_rate_limiter.check_and_increment_account_action(
            account_id="acc_mock_bypass",
            workspace_id="ws_1",
            action_type="message",
            supabase=sb,
        )
        assert res["allowed"] is False

    def test_list_wrapped_rpc_allowed_accepted_and_inmail_counters_isolated(self):
        """L0: List-wrapped RPC [{'allowed': True}] succeeds; inmail counters do not pollute message counters."""
        sb = _make_mock_supabase(
            tables={"accounts": []},
            rpc_fn=lambda fn, p: [{"allowed": True}],
        )
        res_inmail = account_rate_limiter.check_and_increment_account_action(
            account_id="acc_iso",
            workspace_id="ws_1",
            action_type="inmail",
            supabase=sb,
        )
        assert res_inmail["allowed"] is True

        res_msg = account_rate_limiter.check_and_increment_account_action(
            account_id="acc_iso",
            workspace_id="ws_1",
            action_type="message",
            supabase=sb,
        )
        assert res_msg["allowed"] is True
        with account_rate_limiter._rate_limit_lock:
            vals = [v for (a, _, _), v in account_rate_limiter._IN_MEMORY_ACCOUNT_COUNTERS.items() if a == "acc_iso"]
        assert vals and vals[0]["msg_daily"] == 1
        assert vals[0]["inmail_daily"] == 1

        account_rate_limiter.release_account_action(
            account_id="acc_iso",
            workspace_id="ws_1",
            action_type="inmail",
            supabase=sb,
        )
        # Releasing inmail must leave msg_daily untouched while decrementing inmail_daily
        with account_rate_limiter._rate_limit_lock:
            vals = [v for (a, _, _), v in account_rate_limiter._IN_MEMORY_ACCOUNT_COUNTERS.items() if a == "acc_iso"]
        assert vals and vals[0]["inmail_daily"] == 0
        assert vals[0]["msg_daily"] == 1

    def test_cooldown_upsert_uses_correct_unique_constraint_and_pruning_keeps_yesterday_tz(self):
        """L0/L1: Cooldown upsert specifies exact constraint; multi-TZ active dates within 2d are not pruned."""
        upsert_calls = []

        def _rate_limits_table():
            q = _make_table_chain(data=[])

            def _upsert(payload, on_conflict=None):
                upsert_calls.append((payload, on_conflict))
                return q

            q.upsert.side_effect = _upsert
            return q

        sb = _make_mock_supabase(
            tables={
                "accounts": [],
                "account_rate_limits": _rate_limits_table,
                "campaign_execution_states": [],
            }
        )
        account_rate_limiter.trigger_account_security_cooldown(
            account_id="acc_cd",
            workspace_id="ws_1",
            trigger_reason="429_rate_limit",
            cooldown_hours=6,
            supabase=sb,
        )
        assert upsert_calls, "Expected account_rate_limits upsert"
        assert upsert_calls[0][1] == "account_id,period_date,period_hour"

        # Seed >5000 entries plus yesterday (multi-TZ active) and 4d-ago (stale) to trigger bounded pruning
        yesterday_str = (datetime.now(timezone.utc).date() - timedelta(days=1)).isoformat()
        stale_str = (datetime.now(timezone.utc).date() - timedelta(days=4)).isoformat()
        today_utc_str = datetime.now(timezone.utc).date().isoformat()
        with account_rate_limiter._rate_limit_lock:
            for i in range(5005):
                account_rate_limiter._IN_MEMORY_ACCOUNT_COUNTERS[(f"acc_bulk_{i}", today_utc_str, 0)] = {
                    "conn_daily": 1, "msg_daily": 0, "inmail_daily": 0,
                    "conn_hourly": 0, "msg_hourly": 0, "inmail_hourly": 0,
                }
            account_rate_limiter._IN_MEMORY_ACCOUNT_COUNTERS[("acc_tz", yesterday_str, 23)] = {
                "conn_daily": 49, "msg_daily": 0, "inmail_daily": 0,
                "conn_hourly": 0, "msg_hourly": 0, "inmail_hourly": 0,
            }
            account_rate_limiter._IN_MEMORY_ACCOUNT_COUNTERS[("acc_tz", stale_str, 10)] = {
                "conn_daily": 20, "msg_daily": 0, "inmail_daily": 0,
                "conn_hourly": 0, "msg_hourly": 0, "inmail_hourly": 0,
            }

        sb_ok = _make_mock_supabase(tables={"accounts": []}, rpc_fn=lambda fn, p: {"allowed": True})
        account_rate_limiter.check_and_increment_account_action(
            account_id="acc_other",
            workspace_id="ws_1",
            action_type="connection_request",
            supabase=sb_ok,
        )
        with account_rate_limiter._rate_limit_lock:
            assert ("acc_tz", yesterday_str, 23) in account_rate_limiter._IN_MEMORY_ACCOUNT_COUNTERS
            assert ("acc_tz", stale_str, 10) not in account_rate_limiter._IN_MEMORY_ACCOUNT_COUNTERS


# ─────────────────────────────────────────────────────────────────────────────
# 2. job_processor.py fixes
# ─────────────────────────────────────────────────────────────────────────────


class TestJobProcessorWave1D:
    def _run_job(self, job, sb, worker=None, mute_result=(False, "")):
        worker_inst = worker or MagicMock()
        if not hasattr(worker_inst, "send_message"):
            worker_inst.send_message = MagicMock()
        with patch("core.backend.core.crypto.pg_hex_to_bytes", return_value=b"cookies"), \
             patch("core.backend.core.crypto.decrypt_bytes", return_value=b'[{"name":"li_at","value":"tok"}]'), \
             patch("core.backend.services.proxy_routing.build_authenticated_proxy_url", return_value="http://proxy:8000"), \
             patch("integrations.backend.services.linkedin_worker.LinkedInWorker", return_value=worker_inst), \
             patch("core.backend.services.impossible_travel_guard.should_mute_cloud_execution", return_value=mute_result):
            return asyncio.run(job_processor.process_single_job(job, sb))

    def test_inbox_action_daily_limit_rejected_does_not_release_quota(self):
        """L0/L1: When try_consume_daily_action denies quota, release_consumed_daily_action must NOT be called."""
        rpc_calls = []

        def _rpc(fn_name, params):
            rpc_calls.append((fn_name, params))
            if fn_name == "get_decrypted_account_payload":
                return {"dek": None}
            if fn_name == "try_consume_daily_action":
                return {"allowed": False}
            return {"ok": True}

        job_updates = []

        def _jobs_table():
            q = _make_table_chain(data=[])
            q.update.side_effect = lambda p: (job_updates.append(p) or q)
            return q

        sb = _make_mock_supabase(
            tables={
                "accounts": [{"id": "acc_1", "workspace_id": "ws_1", "session_cookies_encrypted": "0x01", "timezone": "UTC"}],
                "processing_jobs": _jobs_table,
                "campaigns": [{"status": "ACTIVE"}],
                "campaign_execution_states": [{"status": "active"}],
                "messages": [],
            },
            rpc_fn=_rpc,
        )
        job = {
            "id": "job_lim_1",
            "job_type": "inbox_action",
            "workspace_id": "ws_1",
            "payload": {
                "account_id": "acc_1",
                "action": "send_message",
                "payload_data": {"profile_url": "https://linkedin.com/in/test", "message": "Hello"},
            },
        }
        self._run_job(job, sb)

        assert any(u.get("status") == "failed" and "Daily limit reached" in str(u.get("error_msg", "")) for u in job_updates)
        released = [fn for fn, _ in rpc_calls if fn == "release_consumed_daily_action"]
        assert released == [], f"Should not release quota when consumption was denied, got {released}"

    def test_inbox_sync_preloaded_enforces_tenant_isolation_and_mute_guard(self):
        """L0/L2: Preloaded inbox_sync must block cross-tenant access and muted dual-IP accounts."""
        cross_updates = []

        def _cross_jobs():
            q = _make_table_chain(data=[])
            q.update.side_effect = lambda p: (cross_updates.append(p) or q)
            return q

        sb_cross = _make_mock_supabase(
            tables={
                "accounts": [{"id": "acc_x", "workspace_id": "ws_owner"}],
                "processing_jobs": _cross_jobs,
            }
        )
        job_cross = {
            "id": "job_x",
            "job_type": "inbox_sync",
            "workspace_id": "ws_attacker",
            "payload": {"account_id": "acc_x", "messages": [{"direction": "inbound", "message_text": "hi"}]},
        }
        with patch("core.backend.workers.job_processor.sync_inbox_messages") as sync_mock:
            self._run_job(job_cross, sb_cross)
            sync_mock.assert_not_called()
        assert any(u.get("status") == "failed" and "TENANT_ISOLATION_VIOLATION" in str(u.get("error_msg", "")) for u in cross_updates)

        sb_mute = _make_mock_supabase(
            tables={
                "accounts": [{"id": "acc_m", "workspace_id": "ws_1"}],
                "processing_jobs": [],
            }
        )
        job_mute = {
            "id": "job_m",
            "job_type": "inbox_sync",
            "workspace_id": "ws_1",
            "payload": {"account_id": "acc_m", "messages": [{"direction": "inbound", "message_text": "hi"}]},
        }
        with patch("core.backend.workers.job_processor.sync_inbox_messages") as sync_mock:
            self._run_job(job_mute, sb_mute, mute_result=(True, "extension_online_muted"))
            sync_mock.assert_not_called()

    def test_ghost_touch_and_dedup_db_errors_fail_closed(self):
        """L1: DB errors verifying campaign status or message deduplication must abort dispatch."""
        worker = MagicMock()
        worker.send_message = MagicMock()
        gt_updates = []

        def _gt_jobs():
            q = _make_table_chain(data=[])
            q.update.side_effect = lambda p: (gt_updates.append(p) or q)
            return q

        sb = _make_mock_supabase(
            tables={
                "accounts": [{"id": "acc_1", "workspace_id": "ws_1", "session_cookies_encrypted": "0x01"}],
                "campaigns": RuntimeError("campaigns query timeout"),
                "processing_jobs": _gt_jobs,
            },
            rpc_fn=lambda fn, p: {"allowed": True},
        )
        job = {
            "id": "job_gt_err",
            "job_type": "inbox_action",
            "workspace_id": "ws_1",
            "payload": {
                "account_id": "acc_1",
                "campaign_id": "camp_1",
                "action": "send_message",
                "payload_data": {"profile_url": "https://linkedin.com/in/test", "message": "Hi"},
            },
        }
        self._run_job(job, sb, worker=worker)
        worker.send_message.assert_not_called()
        assert any(u.get("status") == "failed" and "Ghost Touch Guard failed" in str(u.get("error_msg", "")) for u in gt_updates)

    def test_client_message_id_attached_without_breaking_positional_signature(self):
        """L0/L1: client_message_id attaches to worker and passes as kwarg only if signature accepts it."""
        recorded = {}

        class _WorkerPositional:
            def send_message(self, profile_url, message):
                recorded["positional_ok"] = (profile_url, message, getattr(self, "current_client_message_id", None))

        class _WorkerKwarg:
            def send_message(self, profile_url, message, client_message_id=None):
                recorded["kwarg_ok"] = (profile_url, message, client_message_id)

        for cls in (_WorkerPositional, _WorkerKwarg):
            sb = _make_mock_supabase(
                tables={
                    "accounts": [{"id": "acc_1", "workspace_id": "ws_1", "session_cookies_encrypted": "0x01"}],
                    "campaigns": [{"status": "ACTIVE"}],
                    "campaign_execution_states": [{"status": "active"}],
                    "messages": [],
                    "processing_jobs": [],
                },
                rpc_fn=lambda fn, p: {"allowed": True},
            )
            job = {
                "id": f"job_cid_{cls.__name__}",
                "job_type": "inbox_action",
                "workspace_id": "ws_1",
                "payload": {
                    "account_id": "acc_1",
                    "campaign_id": "camp_1",
                    "execution_state_id": "st_1",
                    "client_message_id": "cid-abc-123",
                    "action": "send_message",
                    "payload_data": {"profile_url": "https://linkedin.com/in/u", "message": "Hello"},
                },
            }
            self._run_job(job, sb, worker=cls())

        assert recorded["positional_ok"] == ("https://linkedin.com/in/u", "Hello", "cid-abc-123")
        assert recorded["kwarg_ok"] == ("https://linkedin.com/in/u", "Hello", "cid-abc-123")


# ─────────────────────────────────────────────────────────────────────────────
# 3. elein_orchestrator.py fixes
# ─────────────────────────────────────────────────────────────────────────────


class TestEleInOrchestratorWave1D:
    def test_interpolate_repeated_variables_do_not_trigger_false_cycle(self):
        """L0: Repeated occurrences of {{first_name}} in one template must both resolve; circular chains still stop."""
        tpl = "Hi {{first_name}}, quick note for {{first_name}} at {{company}}"
        out = interpolate(tpl, {"first_name": "Elena", "company": "Acme"})
        assert out == "Hi Elena, quick note for Elena at Acme"

        # True cycle {{a}} -> {{b}} -> {{a}} should terminate cleanly via cycle guard
        cyc = interpolate("X {{a}} Y", {"a": "{{b}}", "b": "{{a}}"})
        assert "{{a}}" in cyc or "X" in cyc

    def test_action_type_map_includes_new_action_types(self):
        """L0: Missing action types must map cleanly for quota checks instead of skipping quota enforcement."""
        for key in ("send_meeting_invite", "react_to_post", "inbound_ghostwriting", "fallback_to_inmail"):
            assert key in ACTION_TYPE_MAP

    def test_workspace_id_thread_safety_no_shared_instance_attribute(self):
        """L1: Parallel orchestrator calls pass explicit workspace_id without shared self.current_workspace_id."""
        assert not hasattr(EleInOrchestrator(supabase=MagicMock()), "current_workspace_id")

        seen_rpc_calls = []
        lock = threading.Lock()

        def _rpc(fn_name, params):
            with lock:
                seen_rpc_calls.append((fn_name, copy.deepcopy(params)))
            return True

        sb = _make_mock_supabase(
            tables={"campaign_execution_states": [{"id": "s1", "status": "waiting"}], "leads": [], "campaigns": []},
            rpc_fn=_rpc,
        )
        orch = EleInOrchestrator(supabase=sb)

        def _worker(idx):
            orch.update_state(
                state_id=f"st_{idx}",
                node_id="node_1",
                status="pending",
                next_run_at=datetime.now(timezone.utc),
                lease_token=f"lease_{idx}",
                enforce_working_hours=False,
                workspace_id=f"ws_thread_{idx}",
            )

        threads = [threading.Thread(target=_worker, args=(i,)) for i in range(8)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()

        assert len(seen_rpc_calls) == 8
        assert len({p["p_state_id"] for _, p in seen_rpc_calls}) == 8

    def test_validate_and_prepare_hop_increments_node_visit_for_loop_idempotency(self):
        """L0/L1: Revisiting the same node increments _node_visit_{node_id} for unique hop idempotency."""
        sb = _make_mock_supabase(tables={"campaign_execution_states": [{"id": "st_1", "lease_token": "tok_1"}]})
        orch = EleInOrchestrator(supabase=sb)
        nodes = [{"id": "n_send"}, {"id": "n_loop"}]
        vars_dict = {"_visit_count_n_loop": 1, "_node_visit_n_send": 1}

        ok = orch._validate_and_prepare_hop(
            state={"id": "st_1", "lease_token": "tok_1"},
            current_node_id="n_send",
            next_node_id="n_loop",
            nodes=nodes,
            lease_token="tok_1",
            out_vars=vars_dict,
        )
        assert ok is True
        assert vars_dict["_node_visit_n_send"] == 2

    def test_advance_on_reply_falls_back_to_campaign_versions_nodes_json(self):
        """L0/L1: When campaign_nodes/campaign_edges are empty, advance_on_reply reads campaign_versions.nodes_json/edges_json."""
        rpc_calls = []
        sb = _make_mock_supabase(
            tables={
                "campaign_enrollments": [{"campaign_id": "c1", "campaign_version_id": "v1"}],
                "campaign_nodes": [],
                "campaign_edges": [],
                "campaign_versions": [{
                    "nodes_json": [{"id": "n1", "type": "send_message"}, {"id": "n_reply", "type": "end"}],
                    "edges_json": [{"source_node_id": "n1", "target_node_id": "n_reply", "source_handle": "replied"}],
                }],
                "campaign_execution_states": [{"id": "st_r", "status": "waiting"}],
                "campaign_leads": [],
                "campaigns": [{"id": "c1", "enforce_working_hours": False}],
            },
            rpc_fn=lambda fn, p: (rpc_calls.append((fn, p)) or True),
        )
        orch = EleInOrchestrator(supabase=sb)
        res = orch.advance_on_reply(
            state={"id": "st_r", "current_node_id": "n1", "enrollment_id": "e1", "workspace_id": "ws1"},
            reply_text="Sounds great!",
            channel="email",
            workspace_id="ws1",
        )
        assert res.get("status") == "advanced"
        assert res.get("target_node_id") == "n_reply"
        assert any(fn == "release_lead_claim" and p.get("p_next_node") == "n_reply" for fn, p in rpc_calls)

    def test_execute_node_action_daily_limit_returns_deferred_not_cooling_or_failure(self):
        """L0/L1: Rate limit denial in execute_node_action returns 'deferred' cleanly without 429 cooling."""
        sb = _make_mock_supabase(
            tables={
                "campaigns": [{"id": "c1", "status": "active", "status_reason": ""}],
                "campaign_execution_states": [{"id": "st_1", "status": "processing"}],
                "leads": [{"id": "l1", "first_name": "Ada", "linkedin_url": "https://linkedin.com/in/lead1"}],
                "accounts": [{"id": "acc_1", "workspace_id": "ws1", "status": "ACTIVE", "proxy_id": "p1", "session_cookies_encrypted": "0x01"}],
                "system_api_keys": [],
            },
            rpc_fn=lambda fn, p: False if fn == "try_consume_daily_action" else True,
        )
        orch = EleInOrchestrator(supabase=sb)
        with patch("campaigns.backend.services.sender_pod_load_balancer.select_best_sender", return_value={"status": "DISPATCH_SUCCESS", "account_id": "acc_1"}), \
             patch("campaigns.backend.services.elein_orchestrator.try_acquire_session_lock", return_value=True), \
             patch("campaigns.backend.services.elein_orchestrator.release_session_lock"), \
             patch("campaigns.backend.services.elein_orchestrator.renew_account_session_lock"), \
             patch("campaigns.backend.services.elein_orchestrator.try_consume_action", return_value=False):
            res = orch.execute_node_action(
                action="send_message",
                data={"message": "Hello"},
                opportunity_id="l1",
                account_id="acc_1",
                state={"id": "st_1", "campaign_id": "c1", "workspace_id": "ws1", "variables": {}},
                lease_token="lease_1",
                current_node_id="n_msg",
            )
        assert res["status"] == "deferred"
        assert res["reason"] == "daily_limit_reached"
        assert res.get("rate_limit_detected") is not True

    def test_execute_node_action_allows_new_terminal_and_deferral_statuses(self):
        """L0: Whitelist permits deferred, cancelled, disqualified, fast_forward without rewriting to error."""
        sb = _make_mock_supabase(
            tables={
                "campaigns": [{"id": "c1", "status": "active"}],
                "campaign_execution_states": [{"id": "st_1", "status": "processing"}],
                "leads": [{"id": "l1", "first_name": "Ada", "linkedin_url": "https://linkedin.com/in/lead1"}],
            },
            rpc_fn=lambda fn, p: {"allowed": True},
        )
        orch = EleInOrchestrator(supabase=sb)

        for status_val in ("disqualified", "cancelled", "deferred"):
            with patch("campaigns.backend.services.elein_executor.EleInNodeExecutor") as exec_cls:
                exec_cls.return_value.execute.return_value = {
                    "status": status_val,
                    "reason": f"test_{status_val}",
                    "branch": "Failed",
                }
                res = orch.execute_node_action(
                    action="condition",
                    data={},
                    opportunity_id="l1",
                    account_id="acc_1",
                    state={"id": "st_1", "campaign_id": "c1", "workspace_id": "ws1", "variables": {}},
                    lease_token="lease_1",
                    current_node_id="n_check",
                )
                assert res["status"] == status_val

    def test_mandatory_dnc_halts_even_for_default_workspace_and_stop_on_reply_false(self):
        """L0/L2: Opted-out / suppressed leads halt as 'exited' even when stop_on_reply=False and ws=='default-workspace'."""
        rpc_calls = []
        sb = _make_mock_supabase(
            tables={
                "campaign_enrollments": [{
                    "id": "enr_dnc",
                    "campaign_id": "c_dnc",
                    "lead_id": "lead_dnc",
                    "status": "active",
                    "campaign_version_id": "v_dnc",
                }],
                "campaigns": [{
                    "id": "c_dnc",
                    "status": "ACTIVE",
                    "workspace_id": "default-workspace",
                    "stop_on_reply": False,
                    "enforce_working_hours": False,
                }],
                "leads": [{"id": "lead_dnc", "email": "dnc@example.com", "linkedin_url": "https://linkedin.com/in/dnc", "status": "opted_out"}],
                "campaign_execution_states": [{"id": "st_dnc", "lease_token": "lease_1", "status": "processing"}],
                "action_log": [],
            },
            rpc_fn=lambda fn, p: (rpc_calls.append((fn, p)) or True),
        )
        orch = EleInOrchestrator(supabase=sb)
        orch.execute_node_action = MagicMock()

        orch.process_lead(
            state={
                "id": "st_dnc",
                "campaign_id": "c_dnc",
                "opportunity_id": "lead_dnc",
                "workspace_id": "default-workspace",
                "enrollment_id": "enr_dnc",
                "current_node_id": "n_send",
                "nodes": [{"id": "n_send", "type": "send_message", "data": {"message": "Hi"}}],
                "edges": [{"source_node_id": "n_send", "target_node_id": "n_fallback", "source_handle": "Failed"}],
                "variables": {},
                "attempts": 0,
            },
            lease_token="lease_1",
        )
        orch.execute_node_action.assert_not_called()
        assert any(fn == "release_lead_claim" and p.get("p_next_status") == "exited" for fn, p in rpc_calls), f"Expected exited transition, got {rpc_calls}"


# ─────────────────────────────────────────────────────────────────────────────
# 4. elein_executor.py fixes
# ─────────────────────────────────────────────────────────────────────────────


class TestEleInExecutorWave1D:
    def _make_exec(self, sb=None, worker=None, ws="ws_test"):
        w = worker if worker is not None else MagicMock(account_id="acc_test")
        return EleInNodeExecutor(worker=w, supabase=sb, workspace_id=ws)

    def test_check_limit_rejects_mock_object_and_uses_action_default_caps(self):
        """L1: Unconfigured Mock RPC fails closed; list RPC allowed succeeds; consume=False applies action caps."""
        # 1) Unconfigured Mock RPC must fail closed
        sb_mock = MagicMock()
        sb_mock.table.side_effect = lambda name: _make_table_chain(data=[])
        ex = self._make_exec(sb=sb_mock)
        err, _ = ex._check_limit("connection_request", consume=True)
        assert err is not None and "Daily limit reached" in err

        # 2) List-wrapped allowed succeeds
        sb_list = _make_mock_supabase(tables={"accounts": []}, rpc_fn=lambda fn, p: [{"allowed": True}])
        ex2 = self._make_exec(sb=sb_list)
        err2, _ = ex2._check_limit("inmail", consume=True)
        assert err2 is None

        # 3) consume=False uses inmail default cap (10), not hardcoded 50
        sb_cap = _make_mock_supabase(
            tables={"accounts": [], "account_daily_action_counts": [{"count": 10}]}
        )
        ex3 = self._make_exec(sb=sb_cap)
        err3, _ = ex3._check_limit("inmail", consume=False)
        assert err3 is not None and "10/10" in err3

    def test_interpolate_template_repeated_variables_and_trigger_raw_lookup(self):
        """L0: Repeated vars expand cleanly; trigger_icebreaker raw_lookup wins over inline fallback."""
        ex = self._make_exec()
        out = ex._interpolate_template(
            "Hi {{first_name}}, good talking to {{first_name}} at {{company}}",
            {"first_name": "Alex", "company": "BetaCo"},
        )
        assert out == "Hi Alex, good talking to Alex at BetaCo"

        with patch(
            "campaigns.backend.services.trigger_radar_service.resolve_trigger_icebreaker_for_lead",
            return_value={"found": True, "icebreaker": "Congrats on Series B!", "event_type": "FUNDING"},
        ):
            ex_trig = self._make_exec(sb=_make_mock_supabase())
            out_trig = ex_trig._interpolate_template(
                "{{trigger_icebreaker | fallback text}}",
                {"first_name": "Sam", "company": "BetaCo", "_lead_id": "l1"},
            )
            assert out_trig == "Congrats on Series B!"

    def test_suppression_guard_fails_closed_on_db_error_even_under_pytest(self):
        """L1/L2: DB errors during suppression check must halt delivery even when PYTEST_CURRENT_TEST is set."""
        sb = _make_mock_supabase(tables={"leads": RuntimeError("DB down"), "suppression_list": RuntimeError("DB down")})
        ex = self._make_exec(sb=sb, ws="ws_test")
        res = ex._check_prospect_suppression_and_optout(
            {"_lead_id": "l1", "email": "x@example.com"},
            linkedin_url="https://linkedin.com/in/x",
        )
        assert res is not None
        assert res["status"] == "skipped"
        assert res["reason"] == "suppression_service_error"

    def test_connection_fallback_enforces_connection_safety_guards(self):
        """L0/L2: Auto-fallback to connection request must respect 3-week cooldown & suppression guards."""
        worker = MagicMock(account_id="acc_1")
        worker.send_message.return_value = {"status": "error", "error": "Message dialog not available on profile"}
        sb = _make_mock_supabase(tables={"accounts": [], "account_daily_action_counts": [], "leads": []})
        ex = self._make_exec(sb=sb, worker=worker, ws=None)

        blocked_until = (datetime.now(timezone.utc) + timedelta(days=10)).isoformat()
        res = ex.handle_congratulate_new_job(
            {
                "fallback_to_connection_request": True,
                "first_name": "Pat",
                "company": "Acme",
                "lead": {"id": "l_cool", "linkedin_reconnect_cooldown_until": blocked_until},
            },
            "https://linkedin.com/in/pat",
        )
        assert res["status"] == "skipped"
        assert res["reason"] == "linkedin_3week_withdrawal_cooldown"
        worker.send_connection_request.assert_not_called()

    def test_handle_send_inmail_respects_skip_limit_check_and_releases_on_exhausted(self):
        """L0/L1: _skip_limit_check avoids double quota consume; local consumption releases on inmail_exhausted."""
        rpc_calls = []
        sb = _make_mock_supabase(
            tables={"accounts": [], "leads": []},
            rpc_fn=lambda fn, p: (rpc_calls.append(fn) or {"allowed": True}),
        )
        worker = MagicMock(account_id="acc_1")
        worker.send_inmail.return_value = {"status": "error", "reason": "inmail_exhausted", "error": "Out of credits"}

        ex = self._make_exec(sb=sb, worker=worker, ws="ws_1")
        res = ex.handle_send_inmail(
            {"subject": "Hi", "body": "Note", "_skip_limit_check": False},
            "https://linkedin.com/in/p1",
        )
        assert res["status"] == "rate_limited"
        assert "try_consume_daily_action" in rpc_calls
        assert "release_consumed_daily_action" in rpc_calls

        rpc_calls.clear()
        worker.send_inmail.return_value = {"status": "success", "is_free_inmail": False}
        res_skip = ex.handle_send_inmail(
            {"subject": "Hi", "body": "Note", "_skip_limit_check": True},
            "https://linkedin.com/in/p2",
        )
        assert res_skip["status"] == "success"
        assert "try_consume_daily_action" not in rpc_calls

    def test_handle_send_email_timeout_retry_skips_double_deduction_and_checks_events_first(self):
        """L1: Socket timeout retry checks email_events BEFORE _deduct_credits and skips re-deduction."""
        rpc_calls = []

        def _rpc(fn, p):
            rpc_calls.append(fn)
            return {"success": True}

        sb = _make_mock_supabase(
            tables={
                "campaigns": [{"status": "ACTIVE"}],
                "campaign_execution_states": [{"status": "active"}],
                "leads": [{"id": "l1", "email": "lead@acme.com"}],
                "email_events": [{"id": "ev_1", "event_type": "processed", "created_at": "2026-01-01T00:00:00Z"}],
            },
            rpc_fn=_rpc,
        )
        ex = self._make_exec(sb=sb, ws="ws_1")
        with patch("core.backend.services.email_shield_service.EmailShieldService.audit_email_address", return_value={"can_safely_send": True}), \
             patch("core.backend.services.spam_score_service.SpamScoreService.audit_email_content", return_value={"can_safely_send": True, "spam_score": 0}):
            res = ex.handle_send_email(
                {
                    "_campaign_id": "c1",
                    "_lead_id": "l1",
                    "execution_state_id": "st_1",
                    "email": "lead@acme.com",
                    "subject": "Hello",
                    "body": "Body text",
                    "reason": "socket_timeout_verification",
                    "client_message_id": "cid-retry-1",
                },
                "https://linkedin.com/in/lead1",
            )
        assert res["status"] == "success"
        assert res.get("idempotent_skip") is True
        assert rpc_calls == [], f"Should not charge credits again on idempotent timeout verification: {rpc_calls}"

    def test_handle_send_email_ghost_touch_fails_closed_on_db_error(self):
        """L1: Ghost Touch Guard DB error defers email instead of sending blindly."""
        sb = _make_mock_supabase(tables={"campaigns": RuntimeError("DB unreachable")})
        ex = self._make_exec(sb=sb, ws="ws_1")
        res = ex.handle_send_email(
            {"_campaign_id": "c1", "email": "a@b.com", "subject": "Hi", "body": "Hello"},
            None,
        )
        assert res["status"] == "deferred"
        assert res["reason"] == "ghost_touch_verification_failed"

    def test_credit_rpcs_fail_closed_and_find_phone_refunds_on_not_found(self):
        """L0/L1: Credit RPC exception halts enrichment/verify; find_phone refunds 5 credits on NOT_FOUND."""
        sb_err = _make_mock_supabase(
            tables={"leads": [{"id": "l1"}]},
            rpc_fn=lambda fn, p: RuntimeError("RPC unavailable"),
        )
        ex_err = self._make_exec(sb=sb_err, ws="ws_1")
        with patch("core.backend.services.credit_service.check_tier_access", return_value=True):
            r_enr = ex_err._handle_enrichment({"_lead_id": "l1"}, None)
            r_ver = ex_err.handle_verify_email({"_lead_id": "l1", "email": "a@b.com"}, None)
            r_ph = ex_err.handle_find_phone({"_lead_id": "l1", "external_enrichment": True}, None)
        assert r_enr["status"] == "error" and "Credit deduction failed" in r_enr["error"]
        assert r_ver["status"] == "error" and "Credit deduction failed" in r_ver["error"]
        assert r_ph["status"] == "error" and "Credit deduction failed" in r_ph["error"]

        # find_phone refunds 5 credits when phone lookup misses
        sb_ok = _make_mock_supabase(
            tables={"leads": [{"id": "l2", "email": "a@b.com"}]},
            rpc_fn=lambda fn, p: {"success": True},
        )
        ex_ok = self._make_exec(sb=sb_ok, ws="ws_1")
        with patch("core.backend.services.credit_service.check_tier_access", return_value=True), \
             patch("integrations.backend.services.elein_crm_service._safe_refund_credits") as refund_mock:
            r_miss = ex_ok.handle_find_phone({"_lead_id": "l2", "external_enrichment": True}, None)
        assert r_miss["status"] == "success"
        assert r_miss["branch"] == Branch.NOT_FOUND.value
        refund_mock.assert_called_once()
        assert refund_mock.call_args.args[1] == 5

    def test_gdpr_opted_out_suppresses_all_channels(self):
        """L2: Opted Out (GDPR) status writes both LinkedIn URL and email (plus domain) to suppression_list."""
        written_vals = []

        def _sup_table():
            q = _make_table_chain(data=[])
            q.upsert.side_effect = lambda p, on_conflict=None: (written_vals.append(p["value"]) or q)
            return q

        sb = _make_mock_supabase(
            tables={
                "leads": [{"id": "l_gdpr", "email": "optout@acme.com", "linkedin_url": "https://linkedin.com/in/optout"}],
                "suppression_list": _sup_table,
                "campaign_enrollments": [],
            }
        )
        ex = self._make_exec(sb=sb, ws="ws_1")
        res = ex.handle_update_lead_status(
            {"_lead_id": "l_gdpr", "status": "Opted Out (GDPR)", "email": "optout@acme.com"},
            "https://linkedin.com/in/optout",
        )
        assert res["status"] == "success"
        assert "https://linkedin.com/in/optout" in written_vals
        assert "optout@acme.com" in written_vals

    def test_special_handlers_enforce_suppression_and_never_fake_success(self):
        """L0/L1/L2: retarget/fallback_inmail/mobile_sync/community_message respect DNC & never synthesize success."""
        # 1) Retarget with suppressed prospect -> must not fall back to LinkedIn
        sb_sup = _make_mock_supabase(
            tables={
                "leads": [{"id": "l_sup", "email": "dnc@acme.com", "linkedin_url": "https://linkedin.com/in/dnc", "is_unsubscribed": True}],
                "suppression_list": [{"id": "sup_1", "value": "dnc@acme.com", "reason": "opted_out"}],
            }
        )
        ex_sup = self._make_exec(sb=sb_sup, ws="ws_1")
        r_ret = ex_sup.handle_retarget_omnichannel({"_lead_id": "l_sup", "email": "dnc@acme.com"}, "https://linkedin.com/in/dnc")
        assert r_ret["status"] in ("suppressed", "skipped")
        assert r_ret["branch"] == Branch.FAILED.value

        # 2) Fallback InMail with worker=None -> must fail, not return simulated success
        ex_noworker = EleInNodeExecutor(worker=None, supabase=_make_mock_supabase(), workspace_id="ws_1")
        r_fb = ex_noworker.handle_fallback_to_inmail({"subject": "Hi", "message": "Hello"}, "https://linkedin.com/in/u1")
        assert r_fb["status"] == "error"
        assert r_fb["branch"] == Branch.FAILED.value

        # 3) Mobile sync & community message without worker dispatch method -> error not_implemented
        ex_basic = self._make_exec(sb=None, worker=SimpleNamespace(account_id="acc_1"), ws=None)
        r_mob = ex_basic.handle_mobile_sync_invite(
            {"lead_id": "l1", "first_name": "Jo", "last_name": "Lee", "email": "jo@acme.com"},
            "https://linkedin.com/in/jo",
        )
        assert r_mob["status"] == "error" and r_mob["reason"] == "not_implemented"

        r_comm = ex_basic.handle_community_message(
            {"lead_id": "l1", "shared_group_id": "grp_1", "sender_group_ids": ["grp_1"], "message": "Hi"},
            "https://linkedin.com/in/jo",
        )
        assert r_comm["status"] == "error" and r_comm["reason"] == "not_implemented"
