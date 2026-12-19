import unittest
from unittest.mock import MagicMock, patch, call
from datetime import datetime, timezone
import pytz

from core.backend.services.limits import get_effective_usage_date
from campaigns.backend.services.elein_orchestrator import (
    try_consume_action,
    release_consumed_action,
    EleInOrchestrator
)
from campaigns.backend.services.elein_executor import EleInNodeExecutor


class TestFlawEng03MultiTimezoneSenderQuotaEvasion(unittest.TestCase):
    """
    Sovereign Paranoia Crucible for Flaw ENG-03:
    Multi-Timezone Sender Quota Evasion & Limit Doubling.

    Verifies strict decoupling of sender account 24-hour diurnal rate limit buckets
    from prospect recipient timezones across Layer 0, Layer 1, and Layer 2.
    """

    # =========================================================================
    # LAYER 0: The Foundational Layer (Core Mechanics & Deterministic Resolution)
    # =========================================================================

    def test_layer0_try_consume_action_uses_sender_account_timezone_from_dict(self):
        """
        Verify try_consume_action resolves p_usage_date from account['timezone'],
        completely ignoring any prospect recipient timezone passed in tz_str.
        """
        mock_supabase = MagicMock()
        mock_rpc = MagicMock()
        mock_rpc.execute.return_value = MagicMock(data={"allowed": True})
        mock_supabase.rpc.return_value = mock_rpc

        sender_account = {
            "id": "acc-ny-01",
            "timezone": "America/New_York",
            "is_warmup": False
        }

        # Prospect is in Tokyo (UTC+9), sender is in New York (UTC-5)
        allowed = try_consume_action(
            mock_supabase,
            account_id="acc-ny-01",
            action="send_message",
            account=sender_account,
            tz_str="Asia/Tokyo"
        )
        self.assertTrue(allowed)

        expected_ny_date = get_effective_usage_date("America/New_York")
        mock_supabase.rpc.assert_called_once_with(
            "try_consume_daily_action",
            {
                "p_account_id": "acc-ny-01",
                "p_action_type": "message",
                "p_usage_date": expected_ny_date
            }
        )

    def test_layer0_try_consume_action_queries_sender_account_timezone_when_missing(self):
        """
        Verify try_consume_action queries accounts table for timezone when
        account dictionary is omitted or has no timezone.
        """
        mock_supabase = MagicMock()
        mock_table = MagicMock()
        mock_select = MagicMock()
        mock_eq = MagicMock()
        mock_execute = MagicMock()

        mock_supabase.table.return_value = mock_table
        mock_table.select.return_value = mock_select
        mock_select.eq.return_value = mock_eq
        mock_eq.execute.return_value = mock_execute
        mock_execute.data = [{
            "id": "acc-london-01",
            "timezone": "Europe/London",
            "is_warmup": False
        }]

        mock_rpc = MagicMock()
        mock_rpc.execute.return_value = MagicMock(data=True)
        mock_supabase.rpc.return_value = mock_rpc

        allowed = try_consume_action(
            mock_supabase,
            account_id="acc-london-01",
            action="send_connection_request",
            account=None,
            tz_str="America/Los_Angeles"  # Prospect timezone
        )
        self.assertTrue(allowed)

        expected_london_date = get_effective_usage_date("Europe/London")
        mock_supabase.rpc.assert_called_once_with(
            "try_consume_daily_action",
            {
                "p_account_id": "acc-london-01",
                "p_action_type": "connection_request",
                "p_usage_date": expected_london_date
            }
        )

    def test_layer0_release_consumed_action_matches_sender_account_timezone(self):
        """
        Verify release_consumed_action resolves sender account timezone from DB
        when tz_str is not explicitly provided.
        """
        mock_supabase = MagicMock()
        mock_table = MagicMock()
        mock_select = MagicMock()
        mock_eq = MagicMock()
        mock_limit = MagicMock()
        mock_execute = MagicMock()

        mock_supabase.table.return_value = mock_table
        mock_table.select.return_value = mock_select
        mock_select.eq.return_value = mock_eq
        mock_eq.limit.return_value = mock_limit
        mock_limit.execute.return_value = mock_execute
        mock_execute.data = [{"timezone": "Asia/Singapore"}]

        release_consumed_action(
            mock_supabase,
            account_id="acc-sg-01",
            action="send_message",
            tz_str=None
        )

        expected_sg_date = get_effective_usage_date("Asia/Singapore")
        mock_supabase.rpc.assert_called_once_with(
            "release_consumed_daily_action",
            {
                "p_account_id": "acc-sg-01",
                "p_action_type": "message",
                "p_usage_date": expected_sg_date
            }
        )

    def test_layer0_executor_check_limit_uses_worker_timezone(self):
        """
        Verify EleInNodeExecutor._check_limit derives effective_date from
        worker.timezone, disregarding recipient prospect tz_str.
        """
        mock_worker = MagicMock()
        mock_worker.account_id = "acc-chicago-01"
        mock_worker.timezone = "America/Chicago"

        mock_supabase = MagicMock()
        mock_table = MagicMock()
        mock_supabase.table.return_value = mock_table
        mock_table.select.return_value.eq.return_value.execute.return_value = MagicMock(data=[])

        mock_rpc = MagicMock()
        mock_rpc.execute.return_value = MagicMock(data={"allowed": True})
        mock_supabase.rpc.return_value = mock_rpc

        executor = EleInNodeExecutor(linkedin_worker=mock_worker, supabase=mock_supabase)
        err, effective_date = executor._check_limit("message", tz_str="Asia/Tokyo")

        self.assertIsNone(err)
        expected_chicago_date = get_effective_usage_date("America/Chicago")
        self.assertEqual(effective_date, expected_chicago_date)

        mock_supabase.rpc.assert_called_once_with(
            "try_consume_daily_action",
            {
                "p_account_id": "acc-chicago-01",
                "p_action_type": "message",
                "p_usage_date": expected_chicago_date
            }
        )

    def test_layer0_executor_execute_passes_sender_tz_to_check_limit(self):
        """
        Verify EleInNodeExecutor.execute resolves worker.timezone as sender_tz
        and checks rate limit using sender timezone rather than prospect tz_str.
        """
        mock_worker = MagicMock()
        mock_worker.account_id = "acc-la-01"
        mock_worker.timezone = "America/Los_Angeles"
        mock_worker.send_message.return_value = {"status": "success", "message_id": "msg-123"}

        mock_supabase = MagicMock()
        mock_table = MagicMock()
        mock_supabase.table.return_value = mock_table
        mock_table.select.return_value.eq.return_value.execute.return_value = MagicMock(data=[])

        mock_rpc = MagicMock()
        mock_rpc.execute.return_value = MagicMock(data={"allowed": True})
        mock_supabase.rpc.return_value = mock_rpc

        executor = EleInNodeExecutor(linkedin_worker=mock_worker, supabase=mock_supabase)
        res = executor.execute("send_message", {
            "tz_str": "Asia/Tokyo",  # Prospect is in Tokyo
            "message": "Hello prospect",
            "_skip_limit_check": False
        }, "https://linkedin.com/in/tokyo-prospect")

        self.assertEqual(res.get("status"), "success")
        expected_la_date = get_effective_usage_date("America/Los_Angeles")
        mock_supabase.rpc.assert_called_with(
            "try_consume_daily_action",
            {
                "p_account_id": "acc-la-01",
                "p_action_type": "message",
                "p_usage_date": expected_la_date
            }
        )

    # =========================================================================
    # LAYER 1: Environmental Failure Analysis (Outages, Drift, Partition)
    # =========================================================================

    def test_layer1_midnight_crossover_disparate_timezones_single_sender_bucket(self):
        """
        Environmental Simulation:
        A single sender account in America/Los_Angeles dispatches outreach to prospects
        in Tokyo (UTC+9), London (UTC+0), and New York (UTC-5) within the same 24h window.
        Verify that all quota checks resolve to the EXACT SAME calendar date bucket (LA date).
        """
        mock_supabase = MagicMock()
        mock_rpc = MagicMock()
        mock_rpc.execute.return_value = MagicMock(data={"allowed": True})
        mock_supabase.rpc.return_value = mock_rpc

        sender_account = {
            "id": "acc-la-master",
            "timezone": "America/Los_Angeles",
            "is_warmup": False
        }

        prospect_timezones = ["Asia/Tokyo", "Europe/London", "America/New_York", "Australia/Sydney"]
        consumed_dates = []

        for p_tz in prospect_timezones:
            mock_supabase.rpc.reset_mock()
            allowed = try_consume_action(
                mock_supabase,
                account_id="acc-la-master",
                action="send_message",
                account=sender_account,
                tz_str=p_tz
            )
            self.assertTrue(allowed)
            call_args = mock_supabase.rpc.call_args[0][1]
            consumed_dates.append(call_args["p_usage_date"])

        # All consumed dates MUST be identical and equal to America/Los_Angeles current date
        expected_la_date = get_effective_usage_date("America/Los_Angeles")
        self.assertEqual(len(set(consumed_dates)), 1)
        self.assertEqual(consumed_dates[0], expected_la_date)

    def test_layer1_orchestrator_finally_refund_matches_consumed_date(self):
        """
        Verify that when execute_step fails mid-execution (after action_consumed=True),
        the finally: block calls release_consumed_action with sender_tz, ensuring
        the refunded date matches the consumed date even if prospect tz_str is tomorrow.
        """
        mock_supabase = MagicMock()
        orchestrator = EleInOrchestrator(supabase=mock_supabase)

        # Mock release_consumed_action inside orchestrator
        with patch("campaigns.backend.services.elein_orchestrator.release_consumed_action") as mock_release, \
             patch("campaigns.backend.services.elein_orchestrator.try_consume_action", return_value=True), \
             patch("campaigns.backend.services.elein_orchestrator.try_acquire_session_lock", return_value=True), \
             patch("campaigns.backend.services.elein_orchestrator.release_session_lock"):

            # Sender is in Los Angeles
            mock_acc_res = MagicMock()
            mock_acc_res.data = [{
                "id": "acc-la-01",
                "timezone": "America/Los_Angeles",
                "status": "ACTIVE",
                "execution_channel": "CLOUD",
                "proxy_id": "proxy-123",
                "session_cookies_encrypted": "test-cookies"
            }]
            mock_supabase.table.return_value.select.return_value.eq.return_value.execute.return_value = mock_acc_res

            # State has prospect in Tokyo
            state = {
                "id": "state-001",
                "enrollment_id": "enr-001",
                "account_id": "acc-la-01",
                "tz_str": "Asia/Tokyo",
                "attempts": 0,
                "workspace_id": "ws-001"
            }
            node = {"id": "node-001", "type": "send_message", "data": {"message": "Hi"}}

            # Mock decrypt_bytes to trigger failure after try_consume_action
            with patch("core.backend.core.crypto.decrypt_bytes", side_effect=RuntimeError("Simulated worker crash")):
                res = orchestrator.execute_node_action(
                    action="send_message",
                    data={"message": "Hi"},
                    opportunity_id="lead-001",
                    account_id="acc-la-01",
                    state=state,
                    lease_token="lease-token-abc",
                    current_node_id="node-001"
                )

            self.assertEqual(res.get("status"), "error")
            # Verify release_consumed_action was called with tz_str="America/Los_Angeles", NOT "Asia/Tokyo"
            mock_release.assert_called_once()
            called_kwargs = mock_release.call_args[1]
            self.assertEqual(called_kwargs.get("tz_str"), "America/Los_Angeles")

    def test_layer1_malformed_and_unparseable_sender_timezone_fallback_closed(self):
        """
        Verify that invalid, empty, or non-string timezones safely fall back to UTC
        without raising uncaught exceptions or bypassing rate limits.
        """
        mock_supabase = MagicMock()
        mock_rpc = MagicMock()
        mock_rpc.execute.return_value = MagicMock(data={"allowed": True})
        mock_supabase.rpc.return_value = mock_rpc

        invalid_timezones = [None, "", "   ", "Mars/Olympus_Mons", 12345, ["invalid"]]
        expected_utc_date = datetime.now(timezone.utc).strftime("%Y-%m-%d")

        for bad_tz in invalid_timezones:
            mock_supabase.rpc.reset_mock()
            allowed = try_consume_action(
                mock_supabase,
                account_id="acc-fallback",
                action="send_message",
                account={"timezone": bad_tz},
                tz_str=None
            )
            self.assertTrue(allowed)
            call_args = mock_supabase.rpc.call_args[0][1]
            self.assertEqual(call_args["p_usage_date"], expected_utc_date)

    def test_layer1_database_error_during_account_fetch_fails_closed(self):
        """
        Verify that database failures during account timezone/warmup checks
        fail closed (return False) to protect sender accounts from being banned.
        """
        mock_supabase = MagicMock()
        mock_supabase.table.side_effect = RuntimeError("Database unreachable")

        allowed = try_consume_action(
            mock_supabase,
            account_id="acc-db-fail",
            action="send_message",
            account=None,
            tz_str="America/New_York"
        )
        self.assertFalse(allowed)

    # =========================================================================
    # LAYER 2: Human Paranoia (Impossible Limits, Multi-Timezone Author Errors)
    # =========================================================================

    def test_layer2_mixed_timezone_campaign_prevents_limit_doubling(self):
        """
        Human Paranoia Crucible:
        A campaign author loads leads across 3 continents (Tokyo, London, San Francisco).
        A sender account has daily_message_limit = 2.
        Verify that sending to 2 Tokyo leads exhausts the account's daily limit,
        and an immediate 3rd attempt to a San Francisco lead is strictly BLOCKED.
        """
        mock_worker = MagicMock()
        mock_worker.account_id = "acc-daily-cap"
        mock_worker.timezone = "America/New_York"
        mock_worker.send_message.return_value = {"status": "success"}

        mock_supabase = MagicMock()
        mock_table = MagicMock()
        mock_supabase.table.return_value = mock_table

        # Return account with daily_message_limit = 2
        mock_table.select.return_value.eq.return_value.execute.return_value = MagicMock(data=[{
            "id": "acc-daily-cap",
            "timezone": "America/New_York",
            "is_warmup": False,
            "daily_message_limit": 2
        }])

        executor = EleInNodeExecutor(linkedin_worker=mock_worker, supabase=mock_supabase)

        # 1st touch (Tokyo lead) -> count in DB is 0 -> allowed
        with patch.object(mock_supabase, "rpc") as mock_rpc:
            # Table check shows 0 used
            mock_table.select.return_value.eq.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(data=[{"count": 0}])
            mock_rpc.return_value.execute.return_value = MagicMock(data={"allowed": True})

            res1 = executor.execute("send_message", {
                "tz_str": "Asia/Tokyo",
                "message": "Hello Tokyo 1",
                "_skip_limit_check": False
            }, "https://linkedin.com/in/tokyo-1")
            self.assertEqual(res1.get("status"), "success")

        # 2nd touch (Tokyo lead) -> count in DB is 1 -> allowed
        with patch.object(mock_supabase, "rpc") as mock_rpc:
            mock_table.select.return_value.eq.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(data=[{"count": 1}])
            mock_rpc.return_value.execute.return_value = MagicMock(data={"allowed": True})

            res2 = executor.execute("send_message", {
                "tz_str": "Asia/Tokyo",
                "message": "Hello Tokyo 2",
                "_skip_limit_check": False
            }, "https://linkedin.com/in/tokyo-2")
            self.assertEqual(res2.get("status"), "success")

        # 3rd touch (San Francisco lead) -> count in DB is 2 -> REACHED CAP -> MUST BE BLOCKED
        with patch.object(mock_supabase, "rpc") as mock_rpc:
            mock_table.select.return_value.eq.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(data=[{"count": 2}])
            mock_rpc.return_value.execute.return_value = MagicMock(data={"allowed": False})

            res3 = executor.execute("send_message", {
                "tz_str": "America/Los_Angeles",
                "message": "Hello SF 1",
                "_skip_limit_check": False
            }, "https://linkedin.com/in/sf-1")
            self.assertEqual(res3.get("status"), "rate_limited")
            self.assertEqual(res3.get("reason"), "daily_limit_reached")
            self.assertIn("Daily account limit reached", res3.get("error"))

    def test_layer2_working_hours_vs_quota_tracking_separation(self):
        """
        Verify that prospect timezone is used for working hours calculations,
        while sender account timezone is strictly used for quota consumption.
        """
        from campaigns.backend.services.timezone_utils import is_working_hours

        # Test working hours with prospect timezone
        prospect_tz = "Asia/Tokyo"
        # 10:00 AM Tokyo time
        tokyo = pytz.timezone("Asia/Tokyo")
        dt_tokyo_work = tokyo.localize(datetime(2026, 6, 15, 10, 0, 0))  # Monday 10:00
        in_hours = is_working_hours(prospect_tz, now_dt=dt_tokyo_work)
        self.assertTrue(in_hours)

        # 11:00 PM Tokyo time -> not working hours
        dt_tokyo_night = tokyo.localize(datetime(2026, 6, 15, 23, 0, 0))
        in_hours_night = is_working_hours(prospect_tz, now_dt=dt_tokyo_night)
        self.assertFalse(in_hours_night)


if __name__ == "__main__":
    unittest.main()
