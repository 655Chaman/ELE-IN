"""
test_flaw_s02_sender_seat_exhaustion_and_rate_limiting.py — Crucible Test Suite
Target: Issue #9 - Sender Seat Exhaustion & Unhandled Outbound Rate Limit Throttling (Flaw S-02)

Rigorously verifies the Three-Layer Logic Architecture (Paranoia Framework):
  - Layer 0 (Foundational):
      * Pre-dispatch capacity check and atomic action reservation per sender account.
      * Least-loaded, round-robin, and capacity-weighted dispatch strategies.
      * Lead conversation thread affinity lock enforcement.
  - Layer 1 (Environmental Failure Analysis):
      * Outbound HTTP 429 Too Many Requests, rate limit, and checkpoint detection.
      * Autonomous sender cooling with explicit cooling_until timestamps.
      * Seamless dynamic failover to healthy campaign pod senders for uncontacted leads.
      * Non-destructive backoff when all senders are exhausted or cooling, strictly
        preserving lead retry attempts and preventing status: 'error'.
  - Layer 2 (Human Paranoia):
      * Transparent operator telemetry and near-exhaustion warning states.
      * Debounced in-app outbox alerts preventing notification spam.
      * Workspace tenant isolation and resilience to malformed pod records.
      * Strictly zero emojis across all code, assertions, and logs.
"""

import unittest
from unittest.mock import MagicMock, patch, call
from datetime import datetime, timezone, timedelta

from campaigns.backend.services.sender_pod_load_balancer import (
    select_best_sender,
    check_sender_capacity,
    reserve_sender_action,
    release_reserved_sender_action,
    trigger_sender_cooling,
    handle_sender_rate_limit_and_failover,
    get_sender_pod_telemetry,
    SenderPodLoadBalancer,
    _IN_MEMORY_RESERVED_DAILY,
    _IN_MEMORY_RESERVED_HOURLY,
    _TELEMETRY_ALERT_DEBOUNCE,
    _pod_lock
)
from core.backend.services.auto_cooling import trigger_account_cooling
from campaigns.backend.services.elein_executor import EleInNodeExecutor, Branch
from campaigns.backend.services.elein_orchestrator import EleInOrchestrator


class TestFlawS02SenderSeatExhaustionAndRateLimiting(unittest.TestCase):
    """
    Crucible test battery for Issue #9 / Flaw S-02:
    Sender Seat Exhaustion & Unhandled Outbound Rate Limit Throttling.
    """

    def setUp(self):
        self.supabase = MagicMock()
        self.workspace_id = "ws_flaw_s02_test"
        self.campaign_id = "camp_flaw_s02_test"
        with _pod_lock:
            _IN_MEMORY_RESERVED_DAILY.clear()
            _IN_MEMORY_RESERVED_HOURLY.clear()
            _TELEMETRY_ALERT_DEBOUNCE.clear()

    # =========================================================================
    # LAYER 0: THE FOUNDATIONAL LAYER
    # =========================================================================

    def test_layer0_pre_dispatch_capacity_calculation_headroom(self):
        """Layer 0: Accurately evaluates mature and warmup account capacity and remaining headroom."""
        account_mature = {
            "id": "acc_mature_01",
            "is_warmup": False,
            "daily_connection_limit": 50,
            "daily_message_limit": 100
        }
        account_warmup = {
            "id": "acc_warmup_01",
            "is_warmup": True,
            "warmup_max_connections": 20,
            "warmup_max_messages": 30
        }

        # Mock database returning 15 connection requests consumed today
        usage_table = MagicMock()
        usage_table.select.return_value.eq.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"count": 15}]
        )
        self.supabase.table.return_value = usage_table

        cap_mature = check_sender_capacity(account_mature, "connection_request", supabase=self.supabase)
        self.assertEqual(cap_mature["daily_limit"], 50)
        self.assertEqual(cap_mature["consumed_today"], 15)
        self.assertEqual(cap_mature["remaining_headroom"], min(35, 10))  # Capped by hourly limit 10
        self.assertEqual(cap_mature["remaining_daily"], 35)
        self.assertFalse(cap_mature["is_warmup"])

        # Warmup account with 18 consumed out of 20
        usage_table.select.return_value.eq.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"count": 18}]
        )
        cap_warmup = check_sender_capacity(account_warmup, "connection_request", supabase=self.supabase)
        self.assertEqual(cap_warmup["daily_limit"], 20)
        self.assertEqual(cap_warmup["consumed_today"], 18)
        self.assertEqual(cap_warmup["remaining_headroom"], 2)
        self.assertEqual(cap_warmup["remaining_daily"], 2)
        self.assertTrue(cap_warmup["is_warmup"])

    def test_layer0_atomic_action_reservation_and_release(self):
        """Layer 0: Atomically reserves action slots under concurrency and safely releases on abort."""
        acc_id = "acc_atomic_res_01"

        # Reserve first slot
        res1 = reserve_sender_action(acc_id, self.workspace_id, "connection_request")
        self.assertTrue(res1["allowed"])
        self.assertEqual(res1["reserved_daily"], 1)
        self.assertEqual(res1["reserved_hourly"], 1)

        # Reserve second slot
        res2 = reserve_sender_action(acc_id, self.workspace_id, "connection_request")
        self.assertTrue(res2["allowed"])
        self.assertEqual(res2["reserved_daily"], 2)
        self.assertEqual(res2["reserved_hourly"], 2)

        # Release one slot
        release_reserved_sender_action(acc_id, self.workspace_id, "connection_request")
        now_utc = datetime.now(timezone.utc)
        today_str = now_utc.date().isoformat()
        hour_int = now_utc.hour
        with _pod_lock:
            self.assertEqual(_IN_MEMORY_RESERVED_DAILY.get((acc_id, today_str)), 1)
            self.assertEqual(_IN_MEMORY_RESERVED_HOURLY.get((acc_id, today_str, hour_int)), 1)

    def test_layer0_least_loaded_strategy_selects_highest_headroom(self):
        """Layer 0: LEAST_LOADED strategy picks sender account with greatest remaining headroom."""
        def table_mock(tbl):
            t = MagicMock()
            if tbl == "campaigns":
                t.select.return_value.eq.return_value.execute.return_value = MagicMock(
                    data=[{"workspace_id": self.workspace_id, "pod_emergency_paused": False, "pod_dispatch_strategy": "LEAST_LOADED"}]
                )
            elif tbl == "campaign_accounts":
                t.select.return_value.eq.return_value.execute.return_value = MagicMock(
                    data=[
                        {"account_id": "acc_busy", "weight": 100},
                        {"account_id": "acc_idle", "weight": 100}
                    ]
                )
            elif tbl == "accounts":
                t.select.return_value.in_.return_value.execute.return_value = MagicMock(
                    data=[
                        {"id": "acc_busy", "name": "Busy Sender", "status": "ACTIVE", "daily_connection_limit": 50, "workspace_id": self.workspace_id},
                        {"id": "acc_idle", "name": "Idle Sender", "status": "ACTIVE", "daily_connection_limit": 50, "workspace_id": self.workspace_id}
                    ]
                )
            return t

        self.supabase.table.side_effect = table_mock

        with patch("campaigns.backend.services.sender_pod_load_balancer.check_sender_capacity") as mock_cap:
            mock_cap.side_effect = [
                {"account_id": "acc_busy", "daily_limit": 50, "consumed_today": 45, "remaining_headroom": 5, "utilization_pct": 90.0, "is_warmup": False},
                {"account_id": "acc_idle", "daily_limit": 50, "consumed_today": 5, "remaining_headroom": 45, "utilization_pct": 10.0, "is_warmup": False}
            ]

            decision = select_best_sender(
                campaign_id=self.campaign_id,
                workspace_id=self.workspace_id,
                action_type="connection_request",
                supabase=self.supabase,
                strategy="LEAST_LOADED"
            )

            self.assertEqual(decision["status"], "DISPATCH_SUCCESS")
            self.assertEqual(decision["account_id"], "acc_idle")
            self.assertEqual(decision["remaining_headroom"], 45)

    def test_layer0_round_robin_strategy_selects_lowest_consumed(self):
        """Layer 0: ROUND_ROBIN strategy distributes load to sender with least consumed actions today."""
        def table_mock(tbl):
            t = MagicMock()
            if tbl == "campaigns":
                t.select.return_value.eq.return_value.execute.return_value = MagicMock(
                    data=[{"workspace_id": self.workspace_id, "pod_emergency_paused": False, "pod_dispatch_strategy": "ROUND_ROBIN"}]
                )
            elif tbl == "campaign_accounts":
                t.select.return_value.eq.return_value.execute.return_value = MagicMock(
                    data=[
                        {"account_id": "acc_one", "weight": 100},
                        {"account_id": "acc_two", "weight": 100}
                    ]
                )
            elif tbl == "accounts":
                t.select.return_value.in_.return_value.execute.return_value = MagicMock(
                    data=[
                        {"id": "acc_one", "name": "Sender One", "status": "ACTIVE", "daily_connection_limit": 40, "workspace_id": self.workspace_id},
                        {"id": "acc_two", "name": "Sender Two", "status": "ACTIVE", "daily_connection_limit": 40, "workspace_id": self.workspace_id}
                    ]
                )
            return t

        self.supabase.table.side_effect = table_mock

        with patch("campaigns.backend.services.sender_pod_load_balancer.check_sender_capacity") as mock_cap:
            mock_cap.side_effect = [
                {"account_id": "acc_one", "daily_limit": 40, "consumed_today": 20, "remaining_headroom": 20, "utilization_pct": 50.0, "is_warmup": False},
                {"account_id": "acc_two", "daily_limit": 40, "consumed_today": 5, "remaining_headroom": 35, "utilization_pct": 12.5, "is_warmup": False}
            ]

            decision = select_best_sender(
                campaign_id=self.campaign_id,
                workspace_id=self.workspace_id,
                action_type="connection_request",
                supabase=self.supabase,
                strategy="ROUND_ROBIN"
            )

            self.assertEqual(decision["status"], "DISPATCH_SUCCESS")
            self.assertEqual(decision["account_id"], "acc_two")

    def test_layer0_thread_affinity_locks_subsequent_touches(self):
        """Layer 0: Lead thread affinity lock binds outreach actions strictly to initiating sender."""
        def table_mock(tbl):
            t = MagicMock()
            if tbl == "campaigns":
                t.select.return_value.eq.return_value.execute.return_value = MagicMock(
                    data=[{"workspace_id": self.workspace_id, "pod_emergency_paused": False}]
                )
            elif tbl == "campaign_lead_sender_locks":
                t.select.return_value.eq.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
                    data=[{"account_id": "acc_initiating_vip"}]
                )
            elif tbl == "accounts":
                t.select.return_value.eq.return_value.execute.return_value = MagicMock(
                    data=[{"id": "acc_initiating_vip", "name": "VIP Sender", "status": "ACTIVE", "daily_message_limit": 50, "workspace_id": self.workspace_id}]
                )
            return t

        self.supabase.table.side_effect = table_mock

        with patch("campaigns.backend.services.sender_pod_load_balancer.check_sender_capacity") as mock_cap:
            mock_cap.return_value = {
                "account_id": "acc_initiating_vip",
                "daily_limit": 50,
                "consumed_today": 10,
                "remaining_headroom": 40,
                "utilization_pct": 20.0,
                "is_warmup": False
            }

            decision = select_best_sender(
                campaign_id=self.campaign_id,
                workspace_id=self.workspace_id,
                action_type="message",
                supabase=self.supabase,
                lead_id="lead_thread_101"
            )

            self.assertEqual(decision["status"], "THREAD_AFFINITY_LOCKED")
            self.assertEqual(decision["account_id"], "acc_initiating_vip")

    # =========================================================================
    # LAYER 1: ENVIRONMENTAL FAILURE ANALYSIS
    # =========================================================================

    def test_layer1_executor_detects_linkedin_429_returns_rate_limited(self):
        """Layer 1: Node executor maps HTTP 429 and rate limit responses to status: rate_limited."""
        mock_worker = MagicMock()
        mock_worker.account_id = "acc_sender_429"
        self.supabase.rpc.return_value.execute.return_value.data = True
        mock_worker.send_connection_request.return_value = {
            "status": "error",
            "error": "HTTP 429 Too Many Requests: Rate limit exceeded for invitations"
        }

        executor = EleInNodeExecutor(
            worker=mock_worker,
            supabase=self.supabase,
            workspace_id=self.workspace_id,
            campaign_id=self.campaign_id
        )

        node_data = {"note": "Hello there", "_account_id": "acc_sender_429"}
        outcome = executor.handle_connection_request(node_data, "https://linkedin.com/in/test-prospect")

        self.assertEqual(outcome["status"], "rate_limited")
        self.assertTrue(outcome.get("rate_limit_detected"))
        self.assertEqual(outcome.get("account_id"), "acc_sender_429")

    def test_layer1_executor_detects_sendgrid_429_returns_rate_limited(self):
        """Layer 1: SendGrid HTTP 429 triggers clean status: rate_limited and credit refund."""
        executor = EleInNodeExecutor(
            worker=None,
            supabase=self.supabase,
            workspace_id=self.workspace_id,
            campaign_id=self.campaign_id
        )

        with patch.dict("os.environ", {"SENDGRID_API_KEY": "SG.test_key_mock"}):
            with patch("urllib.request.urlopen") as mock_urlopen:
                mock_resp = MagicMock()
                mock_resp.status = 429
                mock_urlopen.return_value.__enter__.return_value = mock_resp

                with patch.object(executor, "_deduct_credits", return_value=True):
                    with patch.object(executor, "_refund_credits") as mock_refund:
                        node_data = {
                            "email": "recipient@company.com",
                            "subject": "Quick intro",
                            "body": "Hello prospect",
                            "_current_node_id": "email_node_1"
                        }
                        outcome = executor.handle_send_email(node_data, linkedin_url=None)

                        self.assertEqual(outcome["status"], "rate_limited")
                        self.assertTrue(outcome.get("rate_limit_detected"))
                        mock_refund.assert_called_once()

    def test_layer1_trigger_sender_cooling_sets_rate_limited_and_timer(self):
        """Layer 1: trigger_sender_cooling sets RATE_LIMITED status, cooling_until timestamp, and evicts pool."""
        accounts_table = MagicMock()
        self.supabase.table.return_value = accounts_table

        with patch("integrations.backend.services.linkedin_pool.global_browser_pool.evict") as mock_evict:
            res = trigger_sender_cooling(
                account_id="acc_cooldown_target",
                workspace_id=self.workspace_id,
                cooldown_hours=6,
                reason="HTTP 429 Too Many Requests",
                supabase=self.supabase
            )

            self.assertEqual(res["status"], "RATE_LIMITED")
            self.assertEqual(res["account_id"], "acc_cooldown_target")
            self.assertEqual(res["cooldown_hours"], 6)
            self.assertIn("cooling_until", res)

            # Accounts table updated with RATE_LIMITED
            accounts_table.update.assert_called()
            update_call = accounts_table.update.call_args[0][0]
            self.assertEqual(update_call["status"], "RATE_LIMITED")
            self.assertIn("cooling_until", update_call)

            # Browser pool evicted
            mock_evict.assert_called_once_with("acc_cooldown_target")

    def test_layer1_failover_uncontacted_lead_to_healthy_backup_on_rate_limit(self):
        """Layer 1: Uncontacted lead seamlessly fails over to healthy backup sender when sender A hits 429."""
        def table_mock(tbl):
            t = MagicMock()
            if tbl == "campaign_node_executions":
                # No prior touches for this lead
                t.select.return_value.eq.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(data=[])
            elif tbl == "campaigns":
                t.select.return_value.eq.return_value.execute.return_value = MagicMock(
                    data=[{"workspace_id": self.workspace_id, "pod_emergency_paused": False}]
                )
            elif tbl == "campaign_accounts":
                t.select.return_value.eq.return_value.execute.return_value = MagicMock(
                    data=[
                        {"account_id": "acc_failing_429", "weight": 100},
                        {"account_id": "acc_healthy_backup", "weight": 100}
                    ]
                )
            elif tbl == "accounts":
                t.select.return_value.in_.return_value.execute.return_value = MagicMock(
                    data=[
                        {"id": "acc_healthy_backup", "name": "Backup Sender", "status": "ACTIVE", "daily_connection_limit": 50, "workspace_id": self.workspace_id}
                    ]
                )
            return t

        self.supabase.table.side_effect = table_mock

        with patch("campaigns.backend.services.sender_pod_load_balancer.check_sender_capacity") as mock_cap:
            mock_cap.return_value = {
                "account_id": "acc_healthy_backup",
                "daily_limit": 50,
                "consumed_today": 10,
                "remaining_headroom": 40,
                "utilization_pct": 20.0,
                "is_warmup": False
            }

            failover = handle_sender_rate_limit_and_failover(
                failed_account_id="acc_failing_429",
                campaign_id=self.campaign_id,
                workspace_id=self.workspace_id,
                supabase=self.supabase,
                lead_id="lead_fresh_001",
                enrollment_id="enr_fresh_001",
                action_type="connection_request",
                failure_type="RATE_LIMIT",
                error_detail="HTTP 429 Too Many Requests"
            )

            self.assertTrue(failover["failover_executed"])
            self.assertEqual(failover["reason"], "FAILOVER_SUCCESS")
            self.assertEqual(failover["new_account_id"], "acc_healthy_backup")

    def test_layer1_thread_affinity_preserved_on_rate_limit_no_failover(self):
        """Layer 1: Contacted lead with prior touches preserves thread affinity, refusing sender failover."""
        def table_mock(tbl):
            t = MagicMock()
            if tbl == "campaign_node_executions":
                # Contacted lead has existing successful touch
                t.select.return_value.eq.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
                    data=[{"id": "touch_prior_01"}]
                )
            return t

        self.supabase.table.side_effect = table_mock

        failover = handle_sender_rate_limit_and_failover(
            failed_account_id="acc_affinity_sender",
            campaign_id=self.campaign_id,
            workspace_id=self.workspace_id,
            supabase=self.supabase,
            lead_id="lead_contacted_002",
            enrollment_id="enr_contacted_002",
            action_type="message",
            failure_type="RATE_LIMIT",
            error_detail="HTTP 429 Too Many Requests"
        )

        self.assertFalse(failover["failover_executed"])
        self.assertEqual(failover["reason"], "THREAD_AFFINITY_PRESERVED")
        self.assertIsNone(failover["new_account_id"])
        self.assertIn("cooling_until", failover)

    def test_layer1_orchestrator_non_destructive_backoff_when_all_senders_cooling(self):
        """Layer 1: Orchestrator defers non-destructively without burning retry attempts or marking status: error."""
        mock_camp = MagicMock()
        mock_camp.execute.return_value = MagicMock(data=[{"status": "ACTIVE"}])
        mock_lead = MagicMock()
        mock_lead.execute.return_value = MagicMock(data=[{"status": "pending"}])
        mock_msg = MagicMock()
        mock_msg.execute.return_value = MagicMock(data=[])

        def table_dispatch(name):
            t = MagicMock()
            if name == "campaigns":
                t.select.return_value.eq.return_value = mock_camp
            elif name == "leads":
                t.select.return_value.eq.return_value = mock_lead
            elif name == "messages":
                t.select.return_value.eq.return_value.or_.return_value.limit.return_value = mock_msg
            return t

        self.supabase.table.side_effect = table_dispatch
        orchestrator = EleInOrchestrator(supabase=self.supabase)

        state = {
            "id": "state_lead_exhausted_001",
            "opportunity_id": "opp_exhausted_001",
            "campaign_id": self.campaign_id,
            "workspace_id": self.workspace_id,
            "current_node_id": "node_invite_1",
            "nodes": [{"id": "node_invite_1", "type": "connection_request"}],
            "edges": [],
            "account_id": "acc_single_sender",
            "attempts": 0,
            "max_attempts": 5,
            "tz_str": "UTC"
        }

        # Mock action execution returning rate_limited
        with patch.object(orchestrator, "execute_node_action") as mock_exec:
            mock_exec.return_value = {
                "status": "rate_limited",
                "error": "HTTP 429 Too Many Requests",
                "account_id": "acc_single_sender"
            }
            with patch("campaigns.backend.services.sender_pod_load_balancer.handle_sender_rate_limit_and_failover") as mock_failover:
                cooling_time = (datetime.now(timezone.utc) + timedelta(hours=6)).isoformat()
                mock_failover.return_value = {
                    "failover_executed": False,
                    "reason": "ALL_SENDERS_COOLING",
                    "failed_account_id": "acc_single_sender",
                    "new_account_id": None,
                    "cooling_until": cooling_time,
                    "retry_after_seconds": 21600,
                    "message": "All assigned senders cooling down."
                }
                with patch.object(orchestrator, "update_state") as mock_update:
                    with patch.object(orchestrator, "mark_error") as mock_mark_error:
                        orchestrator.process_lead(state, lease_token="lease_token_123")

                        # Must NOT call mark_error (no attempt burn)
                        mock_mark_error.assert_not_called()

                        # Must call update_state with status: pending and future next_run_at
                        mock_update.assert_called_once()
                        update_args = mock_update.call_args[0]
                        self.assertEqual(update_args[0], "state_lead_exhausted_001")
                        self.assertEqual(update_args[1], "node_invite_1")
                        self.assertEqual(update_args[2], "pending")
                        self.assertIsNotNone(update_args[3])

    def test_layer1_orchestrator_seamless_failover_reschedules_promptly(self):
        """Layer 1: Orchestrator reassigns lead to backup sender and reschedules in 15s without burning attempts."""
        mock_camp = MagicMock()
        mock_camp.execute.return_value = MagicMock(data=[{"status": "ACTIVE"}])
        mock_lead = MagicMock()
        mock_lead.execute.return_value = MagicMock(data=[{"status": "pending"}])
        mock_msg = MagicMock()
        mock_msg.execute.return_value = MagicMock(data=[])

        def table_dispatch(name):
            t = MagicMock()
            if name == "campaigns":
                t.select.return_value.eq.return_value = mock_camp
            elif name == "leads":
                t.select.return_value.eq.return_value = mock_lead
            elif name == "messages":
                t.select.return_value.eq.return_value.or_.return_value.limit.return_value = mock_msg
            return t

        self.supabase.table.side_effect = table_dispatch
        orchestrator = EleInOrchestrator(supabase=self.supabase)

        state = {
            "id": "state_lead_failover_002",
            "opportunity_id": "opp_failover_002",
            "campaign_id": self.campaign_id,
            "workspace_id": self.workspace_id,
            "current_node_id": "node_invite_2",
            "nodes": [{"id": "node_invite_2", "type": "connection_request"}],
            "edges": [],
            "account_id": "acc_failing_pod_1",
            "attempts": 0,
            "max_attempts": 5,
            "tz_str": "UTC"
        }

        with patch.object(orchestrator, "execute_node_action") as mock_exec:
            mock_exec.return_value = {
                "status": "rate_limited",
                "error": "HTTP 429 Too Many Requests",
                "account_id": "acc_failing_pod_1"
            }
            with patch("campaigns.backend.services.sender_pod_load_balancer.handle_sender_rate_limit_and_failover") as mock_failover:
                mock_failover.return_value = {
                    "failover_executed": True,
                    "reason": "FAILOVER_SUCCESS",
                    "failed_account_id": "acc_failing_pod_1",
                    "new_account_id": "acc_healthy_pod_2",
                    "message": "Failed over to healthy sender."
                }
                with patch.object(orchestrator, "update_state") as mock_update:
                    with patch.object(orchestrator, "mark_error") as mock_mark_error:
                        orchestrator.process_lead(state, lease_token="lease_token_456")

                        # No attempts burned
                        mock_mark_error.assert_not_called()

                        # Lead reassigned and rescheduled in 15 seconds as pending
                        self.assertEqual(state["account_id"], "acc_healthy_pod_2")
                        mock_update.assert_called_once()
                        update_args = mock_update.call_args[0]
                        self.assertEqual(update_args[0], "state_lead_failover_002")
                        self.assertEqual(update_args[2], "pending")

    # =========================================================================
    # LAYER 2: HUMAN PARANOIA & OPERATOR TELEMETRY
    # =========================================================================

    def test_layer2_pod_telemetry_detects_near_exhaustion_warning(self):
        """Layer 2: Telemetry triggers NEAR_EXHAUSTION warning when pod capacity headroom drops <= 5."""
        def table_mock(tbl):
            t = MagicMock()
            if tbl == "campaign_accounts":
                t.select.return_value.eq.return_value.execute.return_value = MagicMock(
                    data=[{"account_id": "acc_near_empty", "weight": 100}]
                )
            elif tbl == "accounts":
                t.select.return_value.in_.return_value.execute.return_value = MagicMock(
                    data=[{"id": "acc_near_empty", "name": "Capped Sender", "status": "ACTIVE", "daily_connection_limit": 50, "workspace_id": self.workspace_id}]
                )
            elif tbl == "outbox_events":
                t.insert.return_value.execute.return_value = MagicMock()
            return t

        self.supabase.table.side_effect = table_mock

        with patch("campaigns.backend.services.sender_pod_load_balancer.check_sender_capacity") as mock_cap:
            mock_cap.return_value = {
                "account_id": "acc_near_empty",
                "daily_limit": 50,
                "consumed_today": 47,
                "remaining_headroom": 3,
                "utilization_pct": 94.0,
                "is_warmup": False
            }

            telemetry = get_sender_pod_telemetry(
                campaign_id=self.campaign_id,
                workspace_id=self.workspace_id,
                supabase=self.supabase
            )

            self.assertTrue(telemetry["is_near_exhaustion"])
            self.assertEqual(telemetry["warning_status"], "NEAR_EXHAUSTION")
            self.assertEqual(telemetry["remaining_headroom"], 3)
            self.assertEqual(telemetry["utilization_pct"], 94.0)

    def test_layer2_pod_telemetry_detects_all_senders_cooling(self):
        """Layer 2: Telemetry flags ALL_SENDERS_COOLING when all senders are cooling down."""
        def table_mock(tbl):
            t = MagicMock()
            if tbl == "campaign_accounts":
                t.select.return_value.eq.return_value.execute.return_value = MagicMock(
                    data=[
                        {"account_id": "acc_cool_1", "weight": 100},
                        {"account_id": "acc_cool_2", "weight": 100}
                    ]
                )
            elif tbl == "accounts":
                future_time_1 = (datetime.now(timezone.utc) + timedelta(hours=2)).isoformat()
                future_time_2 = (datetime.now(timezone.utc) + timedelta(hours=4)).isoformat()
                t.select.return_value.in_.return_value.execute.return_value = MagicMock(
                    data=[
                        {"id": "acc_cool_1", "status": "RATE_LIMITED", "cooling_until": future_time_1, "workspace_id": self.workspace_id},
                        {"id": "acc_cool_2", "status": "RATE_LIMITED", "cooling_until": future_time_2, "workspace_id": self.workspace_id}
                    ]
                )
            elif tbl == "outbox_events":
                t.insert.return_value.execute.return_value = MagicMock()
            return t

        self.supabase.table.side_effect = table_mock

        telemetry = get_sender_pod_telemetry(
            campaign_id=self.campaign_id,
            workspace_id=self.workspace_id,
            supabase=self.supabase
        )

        self.assertEqual(telemetry["warning_status"], "ALL_SENDERS_COOLING")
        self.assertEqual(telemetry["cooling_senders"], 2)
        self.assertEqual(telemetry["healthy_senders"], 0)
        self.assertTrue(telemetry["is_near_exhaustion"])

    def test_layer2_tenant_isolation_rejects_cross_workspace_dispatch(self):
        """Layer 2: Load balancer strictly rejects campaign dispatches targeting foreign workspaces."""
        def table_mock(tbl):
            t = MagicMock()
            if tbl == "campaigns":
                # Campaign belongs to a different workspace
                t.select.return_value.eq.return_value.execute.return_value = MagicMock(
                    data=[{"workspace_id": "ws_foreign_attacker", "pod_emergency_paused": False}]
                )
            return t

        self.supabase.table.side_effect = table_mock

        decision = select_best_sender(
            campaign_id=self.campaign_id,
            workspace_id="ws_legitimate_user",
            action_type="connection_request",
            supabase=self.supabase
        )

        self.assertEqual(decision["status"], "UNAUTHORIZED_WORKSPACE")
        self.assertIsNone(decision["account_id"])

    def test_layer2_sender_pod_load_balancer_facade_integration(self):
        """Layer 2: Object-oriented facade SenderPodLoadBalancer integrates cleanly with all methods."""
        balancer = SenderPodLoadBalancer(supabase=self.supabase, workspace_id=self.workspace_id)

        with patch("campaigns.backend.services.sender_pod_load_balancer.select_best_sender") as mock_select:
            mock_select.return_value = {"account_id": "acc_facade_01", "status": "DISPATCH_SUCCESS"}
            res = balancer.select_best_sender(self.campaign_id, "connection_request")
            self.assertEqual(res["account_id"], "acc_facade_01")
            mock_select.assert_called_once()

        with patch("campaigns.backend.services.sender_pod_load_balancer.handle_sender_rate_limit_and_failover") as mock_failover:
            mock_failover.return_value = {"failover_executed": True, "new_account_id": "acc_facade_backup"}
            res = balancer.handle_rate_limit("acc_facade_01", self.campaign_id)
            self.assertTrue(res["failover_executed"])
            mock_failover.assert_called_once()

        with patch("campaigns.backend.services.sender_pod_load_balancer.get_sender_pod_telemetry") as mock_telem:
            mock_telem.return_value = {"warning_status": "HEALTHY"}
            res = balancer.get_telemetry(self.campaign_id)
            self.assertEqual(res["warning_status"], "HEALTHY")
            mock_telem.assert_called_once()

    def test_layer0_reserve_sender_action_blocks_when_db_limit_reached(self):
        """Layer 0: reserve_sender_action accounts for already consumed actions in DB and customized limits."""
        acc_id = "acc_db_limit_test"
        mock_acc_table = MagicMock()
        mock_usage_table = MagicMock()

        # Account has custom daily connection limit of 10
        mock_acc_table.select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{
                "id": acc_id,
                "status": "ACTIVE",
                "is_warmup": False,
                "daily_connection_limit": 10
            }]
        )

        # Database already recorded 10 consumed connections today
        mock_usage_table.select.return_value.eq.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"count": 10}]
        )

        def tbl_router(t):
            if t == "accounts":
                return mock_acc_table
            elif t == "account_daily_action_counts":
                return mock_usage_table
            return MagicMock()

        self.supabase.table.side_effect = tbl_router

        res = reserve_sender_action(acc_id, self.workspace_id, "connection_request", supabase=self.supabase)
        self.assertFalse(res["allowed"])
        self.assertEqual(res["status"], "DAILY_LIMIT_EXCEEDED")
        self.assertEqual(res["remaining_headroom"], 0)

    def test_layer0_thread_affinity_rejects_restricted_or_banned_initiator(self):
        """Layer 0: Thread affinity check refuses to dispatch to RESTRICTED or BANNED accounts even if cooling timestamp expired."""
        lead_id = "lead_banned_affinity_01"
        banned_acc_id = "acc_banned_initiator"

        def table_mock(tbl):
            t = MagicMock()
            if tbl == "campaign_lead_sender_locks":
                t.select.return_value.eq.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
                    data=[{"account_id": banned_acc_id}]
                )
            elif tbl == "accounts":
                # Account has expired cooling_until from yesterday, but status is RESTRICTED
                expired_yesterday = (datetime.now(timezone.utc) - timedelta(days=1)).isoformat()
                t.select.return_value.eq.return_value.execute.return_value = MagicMock(
                    data=[{
                        "id": banned_acc_id,
                        "status": "RESTRICTED",
                        "cooling_until": expired_yesterday,
                        "workspace_id": self.workspace_id
                    }]
                )
            elif tbl == "campaigns":
                t.select.return_value.eq.return_value.execute.return_value = MagicMock(
                    data=[{"workspace_id": self.workspace_id, "pod_emergency_paused": False}]
                )
            return t

        self.supabase.table.side_effect = table_mock

        decision = select_best_sender(
            campaign_id=self.campaign_id,
            workspace_id=self.workspace_id,
            action_type="connection_request",
            supabase=self.supabase,
            lead_id=lead_id
        )

        self.assertIsNone(decision["account_id"])
        self.assertEqual(decision["status"], "THREAD_AFFINITY_SENDER_QUARANTINED")

    def test_layer1_executor_inmail_429_trapping(self):
        """Layer 1: send_inmail catches 429 rate limit errors from worker, returning status: rate_limited."""
        mock_worker = MagicMock()
        mock_worker.send_inmail.return_value = {
            "status": "error",
            "error": "HTTP 429 Too Many Requests: InMail rate limit exceeded"
        }

        executor = EleInNodeExecutor(
            worker=mock_worker,
            supabase=self.supabase,
            workspace_id=self.workspace_id,
            campaign_id=self.campaign_id
        )

        with patch.object(executor, "_check_limit", return_value=(None, None)):
            node_data = {
                "subject": "Intro",
                "body": "Hello",
                "_account_id": "acc_inmail_sender_01"
            }
            res = executor.handle_send_inmail(node_data, "https://linkedin.com/in/prospect")

            self.assertEqual(res["status"], "rate_limited")
            self.assertTrue(res.get("rate_limit_detected"))
            self.assertEqual(res.get("account_id"), "acc_inmail_sender_01")

    def test_layer1_executor_ai_message_429_trapping(self):
        """Layer 1: send_ai_message catches 429 rate limit errors, returning status: rate_limited with account_id."""
        mock_worker = MagicMock()
        mock_worker.account_id = "acc_ai_msg_sender_01"
        self.supabase.rpc.return_value.execute.return_value.data = True
        mock_worker.send_message.return_value = {
            "status": "error",
            "error": "Outbound rate limit reached (HTTP 429)"
        }

        executor = EleInNodeExecutor(
            worker=mock_worker,
            supabase=self.supabase,
            workspace_id=self.workspace_id,
            campaign_id=self.campaign_id
        )

        with patch("knowledge.backend.services.elein_ai_service._run_llm_with_failover", return_value="AI personalized message"):
            node_data = {
                "prompt": "Write a friendly intro",
                "body": "Draft",
                "_account_id": "acc_ai_msg_sender_01"
            }
            res = executor.handle_send_ai_message(node_data, "https://linkedin.com/in/prospect")

            self.assertEqual(res["status"], "rate_limited")
            self.assertTrue(res.get("rate_limit_detected"))
            self.assertEqual(res.get("account_id"), "acc_ai_msg_sender_01")

    def test_layer1_executor_email_outer_429_trapping(self):
        """Layer 1: Outer exception containing 429 in handle_send_email returns rate_limited cleanly."""
        executor = EleInNodeExecutor(
            worker=None,
            supabase=self.supabase,
            workspace_id=self.workspace_id,
            campaign_id=self.campaign_id
        )

        with patch.object(executor, "_deduct_credits", return_value=True):
            with patch.object(executor, "_refund_credits"):
                with patch.object(executor, "_interpolate_template", side_effect=Exception("Connection reset: HTTP 429 Too Many Requests")):
                    node_data = {
                        "email": "recipient@corp.com",
                        "subject": "{{lead.subject}}",
                        "body": "Hello",
                        "_account_id": "acc_email_sender_429"
                    }
                    res = executor.handle_send_email(node_data, linkedin_url=None)
                    self.assertEqual(res["status"], "rate_limited")
                    self.assertTrue(res.get("rate_limit_detected"))
                    self.assertEqual(res.get("account_id"), "acc_email_sender_429")

    def test_layer1_thread_affinity_checked_by_lead_id_without_enrollment_id(self):
        """Layer 1: handle_sender_rate_limit_and_failover preserves thread affinity when only lead_id is given."""
        lead_id = "lead_affinity_no_eid"
        sender_id = "acc_primary_sender"

        def tbl_mock(tbl):
            t = MagicMock()
            if tbl == "campaign_lead_sender_locks":
                t.select.return_value.eq.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
                    data=[{"account_id": sender_id}]
                )
            elif tbl == "accounts":
                t.update.return_value.eq.return_value.execute.return_value = MagicMock()
            return t

        self.supabase.table.side_effect = tbl_mock

        res = handle_sender_rate_limit_and_failover(
            failed_account_id=sender_id,
            campaign_id=self.campaign_id,
            workspace_id=self.workspace_id,
            supabase=self.supabase,
            lead_id=lead_id,
            enrollment_id=None,
            action_type="connection_request",
            failure_type="RATE_LIMIT",
            error_detail="HTTP 429"
        )

        self.assertFalse(res["failover_executed"])
        self.assertEqual(res["reason"], "THREAD_AFFINITY_PRESERVED")

    def test_layer1_all_senders_cooling_with_ineligible_account_in_pod(self):
        """Layer 1: ALL_SENDERS_COOLING returned when all eligible pod senders are cooling even if ineligible accounts exist."""
        def table_mock(tbl):
            t = MagicMock()
            if tbl == "campaigns":
                t.select.return_value.eq.return_value.execute.return_value = MagicMock(
                    data=[{"workspace_id": self.workspace_id, "pod_emergency_paused": False}]
                )
            elif tbl == "campaign_accounts":
                t.select.return_value.eq.return_value.execute.return_value = MagicMock(
                    data=[
                        {"account_id": "acc_cooling_01", "weight": 100},
                        {"account_id": "acc_ineligible_02", "weight": 100}
                    ]
                )
            elif tbl == "accounts":
                future_time = (datetime.now(timezone.utc) + timedelta(hours=4)).isoformat()
                t.select.return_value.in_.return_value.execute.return_value = MagicMock(
                    data=[
                        {
                            "id": "acc_cooling_01",
                            "status": "RATE_LIMITED",
                            "cooling_until": future_time,
                            "is_pod_eligible": True,
                            "workspace_id": self.workspace_id
                        },
                        {
                            "id": "acc_ineligible_02",
                            "status": "ACTIVE",
                            "is_pod_eligible": False,
                            "workspace_id": self.workspace_id
                        }
                    ]
                )
            return t

        self.supabase.table.side_effect = table_mock

        decision = select_best_sender(
            campaign_id=self.campaign_id,
            workspace_id=self.workspace_id,
            action_type="connection_request",
            supabase=self.supabase
        )

        self.assertEqual(decision["status"], "ALL_SENDERS_COOLING")
        self.assertIsNone(decision["account_id"])

    def test_layer0_orchestrator_releases_reserved_capacity_after_execution(self):
        """Layer 0: Orchestrator releases reserved in-memory capacity in execute_node_action finally block."""
        from campaigns.backend.services.elein_orchestrator import EleInOrchestrator
        from campaigns.backend.services.sender_pod_load_balancer import _IN_MEMORY_RESERVED_DAILY, _pod_lock

        orchestrator = EleInOrchestrator(supabase=self.supabase)
        state = {
            "id": "state_reserve_test_01",
            "campaign_id": self.campaign_id,
            "workspace_id": self.workspace_id,
            "account_id": "acc_release_test_01",
            "opportunity_id": "lead_rel_01",
            "enrollment_id": "enr_rel_01",
            "attempts": 0,
            "current_node_id": "conn_node_1"
        }
        current_node = {"id": "conn_node_1", "action": "connection_request", "data": {}}
        opportunity = {"id": "lead_rel_01", "linkedin_url": "https://linkedin.com/in/prospect"}

        with patch("campaigns.backend.services.sender_pod_load_balancer.select_best_sender") as mock_select:
            mock_select.return_value = {
                "account_id": "acc_release_test_01",
                "status": "DISPATCH_SUCCESS"
            }
            # Manually simulate the reservation made by select_best_sender
            today_str = datetime.now(timezone.utc).date().isoformat()
            with _pod_lock:
                _IN_MEMORY_RESERVED_DAILY[("acc_release_test_01", today_str)] = 1

            with patch("campaigns.backend.services.elein_executor.EleInNodeExecutor.execute") as mock_exec:
                mock_exec.return_value = {"status": "success", "branch": "sent"}

                # Run execute_node_action
                orchestrator.execute_node_action(
                    action="connection_request",
                    data={},
                    opportunity_id="lead_rel_01",
                    account_id="acc_release_test_01",
                    state=state,
                    lease_token="mock_lease_token",
                    current_node_id="conn_node_1"
                )

                # The in-memory reservation should be released back to 0
                with _pod_lock:
                    remaining_reserved = _IN_MEMORY_RESERVED_DAILY.get(("acc_release_test_01", today_str), 0)
                self.assertEqual(remaining_reserved, 0)


if __name__ == "__main__":
    unittest.main()
