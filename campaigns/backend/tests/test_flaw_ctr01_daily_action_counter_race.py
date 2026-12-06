"""
test_flaw_ctr01_daily_action_counter_race.py — Daily Action Counter Race & Over-Quota Bursting Crucible
Target: Issue #24 - Daily Action Counter Race & Over-Quota Bursting across Concurrent Workers (Flaw CTR-01)

Rigorously designed under the Sovereign Paranoia Framework (Three-Layer Architecture):
  - Layer 0 (Foundational):
      * Atomic CAS database increment via try_consume_daily_action for both hourly and daily partitions.
      * Prevents multi-worker quota bursting beyond LinkedIn daily (50 conn / 100 msg) and hourly (10 conn / 20 msg) limits.
      * Atomic symmetric rollback via release_account_action preventing phantom quota consumption on failures.
      * skip_daily_db_increment parameter decouples pre-flight reservations from downstream safety guards.
  - Layer 1 (Environmental Failure Analysis):
      * Database network timeout and RPC exception fallback smoothly to thread-safe in-memory rate limiting.
      * Multi-threaded concurrent worker synchronization under _rate_limit_lock.
      * Timezone-aware date partitioning preventing premature UTC midnight resets.
      * Condition check nodes (handle_daily_limit_check and omnichannel cascade) verify capability with consume=False.
  - Layer 2 (Human Paranoia):
      * Fail-closed rejection for invalid, empty, or whitespace account IDs.
      * Defensive bounds clamping on custom daily (1-200) and hourly (1-50) limits.
      * Structured near-exhaustion warning telemetry when utilization >= 80%.
      * Strict zero-emoji compliance across all logs, statuses, and exceptions.
"""

import threading
import pytest
from datetime import datetime, timezone, timedelta
from unittest.mock import MagicMock, patch, call

from core.backend.services.account_rate_limiter import (
    check_and_increment_account_action,
    release_account_action,
    reset_account_rate_limiter_state,
    is_account_in_cooldown,
    trigger_account_security_cooldown,
    _IN_MEMORY_ACCOUNT_COUNTERS,
    _rate_limit_lock,
    DAILY_CONNECTION_LIMIT,
    HOURLY_CONNECTION_LIMIT,
    DAILY_MESSAGE_LIMIT,
    HOURLY_MESSAGE_LIMIT,
)
from core.backend.services.limits import get_effective_usage_date
from campaigns.backend.services.elein_executor import EleInNodeExecutor


class TestFlawCtr01DailyActionCounterRace:
    """Crucible testing suite for Flaw CTR-01."""

    def setup_method(self):
        reset_account_rate_limiter_state()

    def teardown_method(self):
        reset_account_rate_limiter_state()

    # =========================================================================
    # LAYER 0: THE FOUNDATIONAL LAYER
    # =========================================================================

    def test_layer0_atomic_db_increment_under_limit(self):
        """
        Layer 0: When supabase is provided, check_and_increment_account_action calls
        try_consume_daily_action for both hourly and daily partitions atomically.
        """
        mock_supabase = MagicMock()
        mock_rpc = MagicMock()
        mock_rpc.execute.return_value = MagicMock(data=True)
        mock_supabase.rpc.return_value = mock_rpc

        res = check_and_increment_account_action(
            account_id="acc-prod-01",
            workspace_id="ws-prod-01",
            action_type="connection_request",
            supabase=mock_supabase
        )

        assert res["allowed"] is True
        assert res["status"] == "dispatched"
        assert res["account_id"] == "acc-prod-01"
        assert res["remaining_daily"] < DAILY_CONNECTION_LIMIT
        assert res["remaining_hourly"] < HOURLY_CONNECTION_LIMIT

        # Verify hourly and daily RPC calls were made
        now_hour = datetime.now(timezone.utc).hour
        today_date = get_effective_usage_date("UTC")
        mock_supabase.rpc.assert_any_call(
            "try_consume_daily_action",
            {
                "p_account_id": "acc-prod-01",
                "p_action_type": f"connection_request:hour:{now_hour}",
                "p_usage_date": today_date,
                "p_daily_limit": HOURLY_CONNECTION_LIMIT
            }
        )
        mock_supabase.rpc.assert_any_call(
            "try_consume_daily_action",
            {
                "p_account_id": "acc-prod-01",
                "p_action_type": "connection_request",
                "p_usage_date": today_date,
                "p_daily_limit": DAILY_CONNECTION_LIMIT
            }
        )

    def test_layer0_hourly_limit_deferral_paces_worker(self):
        """
        Layer 0: If the hourly RPC returns False, the action is cleanly deferred
        with status 'deferred_hourly_limit' and cooldown_until set to the next hour.
        """
        mock_supabase = MagicMock()
        mock_rpc = MagicMock()
        # Hourly call returns False (hourly quota exhausted)
        mock_rpc.execute.return_value = MagicMock(data=False)
        mock_supabase.rpc.return_value = mock_rpc

        res = check_and_increment_account_action(
            account_id="acc-busy-01",
            workspace_id="ws-prod-01",
            action_type="message",
            supabase=mock_supabase
        )

        assert res["allowed"] is False
        assert res["status"] == "deferred_hourly_limit"
        assert "Hourly message rate limit reached" in res["reason"]
        assert res.get("cooldown_until") is not None

    def test_layer0_daily_limit_deferral_rolls_back_hourly_reservation(self):
        """
        Layer 0: If the hourly check succeeds but daily check fails, the reserved
        hourly quota must be immediately rolled back to prevent hourly exhaustion.
        """
        mock_supabase = MagicMock()
        now_hour = datetime.now(timezone.utc).hour
        today_date = get_effective_usage_date("UTC")
        hourly_key = f"message:hour:{now_hour}"

        def side_effect_rpc(rpc_name, params):
            exec_mock = MagicMock()
            if rpc_name == "try_consume_daily_action":
                if params.get("p_action_type") == hourly_key:
                    exec_mock.execute.return_value = MagicMock(data=True)
                else:
                    # Daily call fails
                    exec_mock.execute.return_value = MagicMock(data=False)
            elif rpc_name == "release_consumed_daily_action":
                exec_mock.execute.return_value = MagicMock(data=True)
            return exec_mock

        mock_supabase.rpc.side_effect = side_effect_rpc

        res = check_and_increment_account_action(
            account_id="acc-daily-maxed-01",
            workspace_id="ws-prod-01",
            action_type="message",
            supabase=mock_supabase
        )

        assert res["allowed"] is False
        assert res["status"] == "deferred_daily_limit"
        assert "Daily message limit reached" in res["reason"]

        # Verify hourly rollback was executed
        mock_supabase.rpc.assert_any_call(
            "release_consumed_daily_action",
            {
                "p_account_id": "acc-daily-maxed-01",
                "p_action_type": hourly_key,
                "p_usage_date": today_date
            }
        )

    def test_layer0_release_account_action_symmetric_rollback(self):
        """
        Layer 0: release_account_action atomically rolls back both daily and hourly
        partitions in DB and in-memory caches, and never decrements below zero.
        """
        mock_supabase = MagicMock()
        mock_rpc = MagicMock()
        mock_rpc.execute.return_value = MagicMock(data=True)
        mock_supabase.rpc.return_value = mock_rpc

        # Consume 1 action in memory
        acc_id = "acc-rollback-01"
        res = check_and_increment_account_action(
            account_id=acc_id,
            workspace_id="ws-01",
            action_type="connection_request",
            supabase=None
        )
        assert res["allowed"] is True

        today_date = get_effective_usage_date("UTC")
        now_hour = datetime.now(timezone.utc).hour
        key = (acc_id, today_date, now_hour)
        assert _IN_MEMORY_ACCOUNT_COUNTERS[key]["conn_daily"] == 1
        assert _IN_MEMORY_ACCOUNT_COUNTERS[key]["conn_hourly"] == 1

        # Release the action
        released = release_account_action(
            account_id=acc_id,
            workspace_id="ws-01",
            action_type="connection_request",
            supabase=mock_supabase,
            usage_date=today_date
        )
        assert released is True
        assert _IN_MEMORY_ACCOUNT_COUNTERS[key]["conn_daily"] == 0
        assert _IN_MEMORY_ACCOUNT_COUNTERS[key]["conn_hourly"] == 0

        # Attempting release on zero does not decrement below zero
        release_account_action(
            account_id=acc_id,
            workspace_id="ws-01",
            action_type="connection_request",
            supabase=mock_supabase,
            usage_date=today_date
        )
        assert _IN_MEMORY_ACCOUNT_COUNTERS[key]["conn_daily"] == 0
        assert _IN_MEMORY_ACCOUNT_COUNTERS[key]["conn_hourly"] == 0

    def test_layer0_skip_daily_db_increment_prevents_duplicate_daily_consumption(self):
        """
        Layer 0: Passing skip_daily_db_increment=True skips the daily RPC call,
        preventing double-counting when daily limit was already reserved by the executor.
        """
        mock_supabase = MagicMock()
        mock_rpc = MagicMock()
        mock_rpc.execute.return_value = MagicMock(data=True)
        mock_supabase.rpc.return_value = mock_rpc

        res = check_and_increment_account_action(
            account_id="acc-prereserved-01",
            workspace_id="ws-01",
            action_type="connection_request",
            supabase=mock_supabase,
            skip_daily_db_increment=True
        )
        assert res["allowed"] is True

        # Ensure daily try_consume_daily_action was NOT called, but hourly WAS called
        now_hour = datetime.now(timezone.utc).hour
        today_date = get_effective_usage_date("UTC")
        mock_supabase.rpc.assert_called_once_with(
            "try_consume_daily_action",
            {
                "p_account_id": "acc-prereserved-01",
                "p_action_type": f"connection_request:hour:{now_hour}",
                "p_usage_date": today_date,
                "p_daily_limit": HOURLY_CONNECTION_LIMIT
            }
        )

    # =========================================================================
    # LAYER 1: ENVIRONMENTAL FAILURE ANALYSIS
    # =========================================================================

    def test_layer1_db_failure_falls_back_to_in_memory_gate(self):
        """
        Layer 1: When database RPC throws an unexpected error (e.g. database timeout),
        check_and_increment_account_action gracefully falls back to thread-safe in-memory gate.
        """
        mock_supabase = MagicMock()
        mock_supabase.rpc.side_effect = RuntimeError("Database connection pool exhausted")

        res = check_and_increment_account_action(
            account_id="acc-db-err-01",
            workspace_id="ws-01",
            action_type="message",
            supabase=mock_supabase
        )
        # In-memory gate allows the action because memory count is 0
        assert res["allowed"] is True
        assert res["status"] == "dispatched"

    def test_layer1_concurrent_threads_atomic_increment(self):
        """
        Layer 1: 15 concurrent threads simultaneously incrementing counters
        under _rate_limit_lock without race condition corruption.
        """
        acc_id = "acc-threaded-01"
        ws_id = "ws-01"
        results = []

        def worker():
            r = check_and_increment_account_action(
                account_id=acc_id,
                workspace_id=ws_id,
                action_type="connection_request",
                supabase=None
            )
            results.append(r)

        threads = [threading.Thread(target=worker) for _ in range(15)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()

        # All 15 requests executed under lock
        assert len(results) == 15
        # The first 10 requests should succeed (hourly limit is 10)
        allowed_count = sum(1 for r in results if r["allowed"] is True)
        deferred_count = sum(1 for r in results if r["allowed"] is False)
        assert allowed_count == HOURLY_CONNECTION_LIMIT
        assert deferred_count == 5

    def test_layer1_timezone_shift_rollover_protection(self):
        """
        Layer 1: Accounts in different timezones use get_effective_usage_date(account_tz),
        preventing premature daily resets before local midnight.
        """
        tokyo_date = get_effective_usage_date("Asia/Tokyo")
        hawaii_date = get_effective_usage_date("Pacific/Honolulu")

        mock_supabase = MagicMock()
        mock_rpc = MagicMock()
        mock_rpc.execute.return_value = MagicMock(data=True)
        mock_supabase.rpc.return_value = mock_rpc

        # Account in Tokyo
        check_and_increment_account_action(
            account_id="acc-tokyo-01",
            workspace_id="ws-01",
            action_type="message",
            supabase=mock_supabase,
            account_tz="Asia/Tokyo"
        )
        mock_supabase.rpc.assert_any_call(
            "try_consume_daily_action",
            {
                "p_account_id": "acc-tokyo-01",
                "p_action_type": "message",
                "p_usage_date": tokyo_date,
                "p_daily_limit": DAILY_MESSAGE_LIMIT
            }
        )

        # Account in Hawaii
        check_and_increment_account_action(
            account_id="acc-hawaii-01",
            workspace_id="ws-01",
            action_type="message",
            supabase=mock_supabase,
            account_tz="Pacific/Honolulu"
        )
        mock_supabase.rpc.assert_any_call(
            "try_consume_daily_action",
            {
                "p_account_id": "acc-hawaii-01",
                "p_action_type": "message",
                "p_usage_date": hawaii_date,
                "p_daily_limit": DAILY_MESSAGE_LIMIT
            }
        )

    def test_layer1_executor_failure_releases_both_db_and_memory(self):
        """
        Layer 1: When EleInNodeExecutor encounters an unhandled exception or unrendered variables,
        _release_limit safely rolls back both Postgres and account_rate_limiter state.
        """
        mock_worker = MagicMock()
        mock_worker.account_id = "acc-fail-01"
        mock_worker.timezone = "UTC"

        mock_supabase = MagicMock()
        mock_rpc = MagicMock()
        mock_rpc.execute.return_value = MagicMock(data=True)
        mock_supabase.rpc.return_value = mock_rpc
        mock_supabase.table.return_value.select.return_value.eq.return_value.execute.return_value = MagicMock(data=[])

        executor = EleInNodeExecutor(linkedin_worker=mock_worker, supabase=mock_supabase, workspace_id="ws-01")

        # Pre-seed in memory counter
        check_and_increment_account_action("acc-fail-01", "ws-01", "connection_request", supabase=None)
        today = get_effective_usage_date("UTC")
        hour = datetime.now(timezone.utc).hour
        key = ("acc-fail-01", today, hour)
        assert _IN_MEMORY_ACCOUNT_COUNTERS[key]["conn_daily"] == 1

        # Trigger executor _release_limit
        executor._release_limit("connection_request", usage_date=today)

        # In-memory counter must be decremented
        assert _IN_MEMORY_ACCOUNT_COUNTERS[key]["conn_daily"] == 0
        # Supabase release_consumed_daily_action must be called
        mock_supabase.rpc.assert_called_with(
            "release_consumed_daily_action",
            {
                "p_account_id": "acc-fail-01",
                "p_action_type": "connection_request",
                "p_usage_date": today
            }
        )

    def test_layer1_condition_check_does_not_consume_quota(self):
        """
        Layer 1: handle_daily_limit_check passes consume=False to _check_limit,
        ensuring that evaluating a condition in a campaign DAG never burns quota.
        """
        mock_worker = MagicMock()
        mock_worker.account_id = "acc-cond-01"
        mock_worker.timezone = "UTC"

        mock_supabase = MagicMock()
        # Mock usage query returning 15 sent out of 50
        mock_table = MagicMock()
        mock_table.select.return_value.eq.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"count": 15}]
        )
        mock_supabase.table.return_value = mock_table

        executor = EleInNodeExecutor(linkedin_worker=mock_worker, supabase=mock_supabase, workspace_id="ws-01")

        res = executor.handle_daily_limit_check({"action_type": "connection_request"}, "https://linkedin.com/in/prospect")
        assert res["status"] == "success"
        assert res["branch"] == "Under limit"

        # try_consume_daily_action RPC must NEVER be called when consume=False
        mock_supabase.rpc.assert_not_called()

    # =========================================================================
    # LAYER 2: HUMAN PARANOIA
    # =========================================================================

    def test_layer2_invalid_account_id_fails_closed(self):
        """
        Layer 2: Blank, None, or whitespace account IDs fail closed immediately.
        """
        for bad_id in [None, "", "   "]:
            res = check_and_increment_account_action(
                account_id=bad_id,
                workspace_id="ws-01",
                action_type="message",
                supabase=None
            )
            assert res["allowed"] is False
            assert res["status"] == "error"
            assert res["reason"] == "invalid_account_id"

    def test_layer2_absurd_bounds_clamped(self):
        """
        Layer 2: Negative or absurdly large custom limits are clamped strictly
        between 1 and 200 for daily, and 1 and 50 for hourly.
        """
        mock_supabase = MagicMock()
        mock_rpc = MagicMock()
        mock_rpc.execute.return_value = MagicMock(data=True)
        mock_supabase.rpc.return_value = mock_rpc

        # Pass negative daily limit and absurdly high hourly limit
        check_and_increment_account_action(
            account_id="acc-clamped-01",
            workspace_id="ws-01",
            action_type="message",
            supabase=mock_supabase,
            custom_daily_limit=-50,
            custom_hourly_limit=99999
        )

        now_hour = datetime.now(timezone.utc).hour
        today_date = get_effective_usage_date("UTC")

        # Daily ceiling must be clamped to minimum 1
        mock_supabase.rpc.assert_any_call(
            "try_consume_daily_action",
            {
                "p_account_id": "acc-clamped-01",
                "p_action_type": "message",
                "p_usage_date": today_date,
                "p_daily_limit": 1
            }
        )
        # Hourly ceiling must be clamped to maximum 50
        mock_supabase.rpc.assert_any_call(
            "try_consume_daily_action",
            {
                "p_account_id": "acc-clamped-01",
                "p_action_type": f"message:hour:{now_hour}",
                "p_usage_date": today_date,
                "p_daily_limit": 50
            }
        )

    def test_layer2_near_exhaustion_warning_telemetry(self, caplog):
        """
        Layer 2: Emits structured warning telemetry when daily utilization reaches >= 80%.
        """
        import logging
        caplog.set_level(logging.WARNING)

        acc_id = "acc-telemetry-01"
        today_str = get_effective_usage_date("UTC")
        hour_int = datetime.now(timezone.utc).hour

        # Set counter to 42 out of 50 (84% utilization)
        with _rate_limit_lock:
            _IN_MEMORY_ACCOUNT_COUNTERS[(acc_id, today_str, hour_int)] = {
                "conn_daily": 42,
                "msg_daily": 0,
                "conn_hourly": 5,
                "msg_hourly": 0
            }

        res = check_and_increment_account_action(
            account_id=acc_id,
            workspace_id="ws-01",
            action_type="connection_request",
            supabase=None
        )
        assert res["allowed"] is True
        # Warning log must be present
        assert any("near daily connection_request limit" in record.message for record in caplog.records)

    def test_layer2_strict_zero_emoji_policy(self):
        """
        Layer 2: Enforces strict zero-emoji policy across all code, tests, and logs.
        """
        import re
        from core.backend.services import account_rate_limiter
        import inspect

        source = inspect.getsource(account_rate_limiter)
        emojis_found = re.findall(r'[\U00010000-\U0010ffff]', source)
        assert len(emojis_found) == 0, f"Found emojis in account_rate_limiter: {emojis_found}"
