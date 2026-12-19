import unittest
from unittest.mock import MagicMock, patch
from datetime import datetime, timezone, timedelta, time as dt_time
import pytz

from campaigns.backend.services.timezone_utils import (
    calculate_delay_next_run,
    canonicalize_timezone_name,
    safe_localize
)
from campaigns.backend.services.elein_orchestrator import EleInOrchestrator


class TestFlawCmp01DelayNodeDstDrift(unittest.TestCase):
    """
    Sovereign Paranoia Crucible for Flaw CMP-01:
    Delay Node Stutter & Timer Drift across Daylight Saving Transitions.

    Verifies the Three-Layer Logic Architecture:
      - Layer 0: Core mechanics of daylight-aware delay calculation across days, weeks,
                 hours, and minutes, preserving recipient wall-clock times.
      - Layer 1: Environmental Failure Analysis: DST fall-back and spring-forward transitions,
                 NonExistentTimeError (gap) handling, AmbiguousTimeError (overlap) resolution,
                 and strict forward monotonicity.
      - Layer 2: Human Paranoia: Defense against negative/zero delays, excessive bounds (clamped
                 at 365 days), invalid unit and timezone fallbacks, and working hour enforcement.
    """

    def setUp(self):
        self.mock_supabase = MagicMock()
        self.ny_tz = "America/New_York"
        self.london_tz = "Europe/London"

    # =========================================================================
    # LAYER 0: The Foundational Layer (Core Mechanics & Wall-Clock Preservation)
    # =========================================================================

    def test_layer0_calculate_delay_next_run_standard_days_preserves_wall_clock(self):
        """
        Verify multi-day delay preserves the exact recipient local hour and minute
        under standard daylight conditions (no DST shift).
        """
        tz = pytz.timezone(self.ny_tz)
        # Tuesday June 10, 2025 at 10:30 AM EDT
        base_local = tz.localize(datetime(2025, 6, 10, 10, 30, 0))
        base_utc = base_local.astimezone(pytz.UTC)

        result_naive = calculate_delay_next_run(
            base_time=base_utc,
            delay_val=2,
            delay_unit="days",
            tz_str=self.ny_tz,
            return_aware=False
        )

        # Convert result back to NY local time to verify wall clock
        result_aware = pytz.UTC.localize(result_naive).astimezone(tz)
        self.assertEqual(result_aware.year, 2025)
        self.assertEqual(result_aware.month, 6)
        self.assertEqual(result_aware.day, 12)
        self.assertEqual(result_aware.hour, 10)
        self.assertEqual(result_aware.minute, 30)

    def test_layer0_calculate_delay_next_run_weeks_preserves_wall_clock(self):
        """
        Verify weekly delay preserves the exact recipient local hour and minute.
        """
        tz = pytz.timezone(self.ny_tz)
        # Wednesday June 4, 2025 at 14:15 PM EDT
        base_local = tz.localize(datetime(2025, 6, 4, 14, 15, 0))
        base_utc = base_local.astimezone(pytz.UTC)

        result_aware = calculate_delay_next_run(
            base_time=base_utc,
            delay_val=1,
            delay_unit="weeks",
            tz_str=self.ny_tz,
            return_aware=True
        )

        res_ny = result_aware.astimezone(tz)
        self.assertEqual(res_ny.year, 2025)
        self.assertEqual(res_ny.month, 6)
        self.assertEqual(res_ny.day, 11)
        self.assertEqual(res_ny.hour, 14)
        self.assertEqual(res_ny.minute, 15)

    def test_layer0_calculate_delay_next_run_hours_and_minutes_elapsed(self):
        """
        Verify hour and minute delay units correctly advance by physical elapsed time.
        """
        base_utc = pytz.UTC.localize(datetime(2025, 6, 10, 12, 0, 0))

        res_hours = calculate_delay_next_run(
            base_time=base_utc,
            delay_val=3,
            delay_unit="hours",
            tz_str=self.ny_tz,
            return_aware=True
        )
        self.assertEqual(res_hours, base_utc + timedelta(hours=3))

        res_minutes = calculate_delay_next_run(
            base_time=base_utc,
            delay_val=45,
            delay_unit="minutes",
            tz_str=self.ny_tz,
            return_aware=True
        )
        self.assertEqual(res_minutes, base_utc + timedelta(minutes=45))

    def test_layer0_orchestrator_delay_node_advancement_uses_calculate_delay_next_run(self):
        """
        Verify EleInOrchestrator.process_lead routes through calculate_delay_next_run
        when executing an action == 'delay' node.
        """
        orchestrator = EleInOrchestrator(supabase=self.mock_supabase)

        nodes = [
            {"id": "node-delay-01", "type": "action", "data": {"action": "delay", "delay": 2, "delayUnit": "days"}},
            {"id": "node-email-02", "type": "action", "data": {"action": "send_email"}}
        ]
        edges = [{"source": "node-delay-01", "target": "node-email-02"}]
        state = {
            "id": "state-001",
            "campaign_id": "camp-001",
            "opportunity_id": "lead-001",
            "workspace_id": "ws-001",
            "enrollment_id": "enr-001",
            "current_node_id": "node-delay-01",
            "tz_str": self.ny_tz,
            "nodes": nodes,
            "edges": edges,
            "schedule": {"working_hours": {"start": "09:00", "end": "17:00"}},
            "campaign_metadata": {"stop_on_reply": False}
        }

        with patch("campaigns.backend.services.timezone_utils.calculate_delay_next_run") as mock_calc, \
             patch.object(orchestrator, "advance_to_next_node") as mock_advance:
            expected_next = datetime(2025, 6, 12, 14, 0, 0)
            mock_calc.return_value = expected_next

            orchestrator.process_lead(state, lease_token="lease-abc")

            mock_calc.assert_called_once()
            calc_kwargs = mock_calc.call_args[1]
            self.assertEqual(calc_kwargs.get("delay_val"), 2)
            self.assertEqual(calc_kwargs.get("delay_unit"), "days")
            self.assertEqual(calc_kwargs.get("tz_str"), self.ny_tz)

            mock_advance.assert_called_once()
            adv_kwargs = mock_advance.call_args[1]
            self.assertEqual(adv_kwargs.get("scheduled_at"), expected_next)

    # =========================================================================
    # LAYER 1: Environmental Failure Analysis (DST Transitions & Monotonicity)
    # =========================================================================

    def test_layer1_dst_fall_back_transition_maintains_local_send_hour(self):
        """
        Verify that when a 3-day delay crosses the US Fall-Back transition (Nov 3, 2024),
        the target wall-clock hour in New York is strictly preserved at 14:00 (2:00 PM).

        Naive UTC addition:
          Friday Nov 1, 2024 at 14:00 EDT = 18:00 UTC (UTC-4).
          18:00 UTC + 72 hours = Monday Nov 4, 2024 at 18:00 UTC.
          In New York (now EST, UTC-5): 18:00 UTC is 13:00 EST (1-hour early drift).

        Daylight-Aware Resolution:
          Local target: Monday Nov 4, 2024 at 14:00 EST = 19:00 UTC.
          In New York: 19:00 UTC is exactly 14:00 EST (0 drift).
        """
        tz = pytz.timezone(self.ny_tz)
        base_local = tz.localize(datetime(2024, 11, 1, 14, 0, 0))  # Friday 2 PM EDT
        base_utc = base_local.astimezone(pytz.UTC)

        result_aware = calculate_delay_next_run(
            base_time=base_utc,
            delay_val=3,
            delay_unit="days",
            tz_str=self.ny_tz,
            return_aware=True
        )

        res_ny = result_aware.astimezone(tz)
        self.assertEqual(res_ny.year, 2024)
        self.assertEqual(res_ny.month, 11)
        self.assertEqual(res_ny.day, 4)
        self.assertEqual(res_ny.hour, 14)
        self.assertEqual(res_ny.minute, 0)
        # Verify UTC hour shifted from 18 to 19 to absorb the EST offset shift
        self.assertEqual(result_aware.hour, 19)

    def test_layer1_dst_spring_forward_transition_maintains_local_send_hour(self):
        """
        Verify that when a 3-day delay crosses the US Spring-Forward transition (March 9, 2025),
        the target wall-clock hour in New York is strictly preserved at 10:00 AM.

        Naive UTC addition:
          Friday March 7, 2025 at 10:00 EST = 15:00 UTC (UTC-5).
          15:00 UTC + 72 hours = Monday March 10, 2025 at 15:00 UTC.
          In New York (now EDT, UTC-4): 15:00 UTC is 11:00 EDT (1-hour late drift).

        Daylight-Aware Resolution:
          Local target: Monday March 10, 2025 at 10:00 EDT = 14:00 UTC.
          In New York: 14:00 UTC is exactly 10:00 EDT (0 drift).
        """
        tz = pytz.timezone(self.ny_tz)
        base_local = tz.localize(datetime(2025, 3, 7, 10, 0, 0))  # Friday 10 AM EST
        base_utc = base_local.astimezone(pytz.UTC)

        result_aware = calculate_delay_next_run(
            base_time=base_utc,
            delay_val=3,
            delay_unit="days",
            tz_str=self.ny_tz,
            return_aware=True
        )

        res_ny = result_aware.astimezone(tz)
        self.assertEqual(res_ny.year, 2025)
        self.assertEqual(res_ny.month, 3)
        self.assertEqual(res_ny.day, 10)
        self.assertEqual(res_ny.hour, 10)
        self.assertEqual(res_ny.minute, 0)
        # Verify UTC hour shifted from 15 to 14 to absorb the EDT offset shift
        self.assertEqual(result_aware.hour, 14)

    def test_layer1_spring_forward_nonexistent_time_gap_handled_safely(self):
        """
        Verify that if a delay lands on the 02:00-03:00 AM gap during spring-forward,
        safe_localize handles NonExistentTimeError without crashing.
        """
        tz = pytz.timezone(self.ny_tz)
        # Saturday March 8, 2025 at 02:30 AM
        base_local = tz.localize(datetime(2025, 3, 8, 2, 30, 0))
        base_utc = base_local.astimezone(pytz.UTC)

        # 1 day delay lands on Sunday March 9 at 02:30 AM (does not exist in New York)
        result_aware = calculate_delay_next_run(
            base_time=base_utc,
            delay_val=1,
            delay_unit="days",
            tz_str=self.ny_tz,
            return_aware=True
        )

        res_ny = result_aware.astimezone(tz)
        # safe_localize advances the nonexistent gap by 1 hour to 03:30 AM EDT
        self.assertEqual(res_ny.day, 9)
        self.assertEqual(res_ny.hour, 3)
        self.assertEqual(res_ny.minute, 30)

    def test_layer1_fall_back_ambiguous_time_overlap_handled_safely(self):
        """
        Verify that if a delay lands on the repeated 01:00-02:00 AM hour during fall-back,
        safe_localize handles AmbiguousTimeError deterministically.
        """
        tz = pytz.timezone(self.ny_tz)
        # Saturday Nov 2, 2024 at 01:30 AM
        base_local = tz.localize(datetime(2024, 11, 2, 1, 30, 0))
        base_utc = base_local.astimezone(pytz.UTC)

        # 1 day delay lands on Sunday Nov 3 at 01:30 AM (repeated hour)
        result_aware = calculate_delay_next_run(
            base_time=base_utc,
            delay_val=1,
            delay_unit="days",
            tz_str=self.ny_tz,
            return_aware=True
        )

        res_ny = result_aware.astimezone(tz)
        self.assertEqual(res_ny.day, 3)
        self.assertEqual(res_ny.hour, 1)
        self.assertEqual(res_ny.minute, 30)

    def test_layer1_monotonicity_guarantee_forward_advancement(self):
        """
        Verify that next_run is strictly greater than base_time even under
        bizarre edge cases or zero/negative offset shifts.
        """
        base_utc = pytz.UTC.localize(datetime(2025, 1, 1, 12, 0, 0))
        result = calculate_delay_next_run(
            base_time=base_utc,
            delay_val=0,
            delay_unit="minutes",
            tz_str=self.ny_tz,
            return_aware=True
        )
        self.assertGreater(result, base_utc)

    # =========================================================================
    # LAYER 2: Human Paranoia (Extreme Bounds, Sanity Clamping & Working Hours)
    # =========================================================================

    def test_layer2_negative_or_zero_delay_clamped_to_one(self):
        """
        Verify negative or zero delay values are clamped to 1.
        """
        base_utc = pytz.UTC.localize(datetime(2025, 6, 10, 10, 0, 0))

        res_zero = calculate_delay_next_run(base_utc, delay_val=0, delay_unit="days", return_aware=True)
        self.assertEqual(res_zero, base_utc + timedelta(days=1))

        res_neg = calculate_delay_next_run(base_utc, delay_val=-5, delay_unit="hours", return_aware=True)
        self.assertEqual(res_neg, base_utc + timedelta(hours=1))

    def test_layer2_excessive_delay_clamped_to_safety_ceiling(self):
        """
        Verify astronomical delay values are clamped to MAX_DELAY_DAYS (365 days / 52 weeks).
        """
        base_utc = pytz.UTC.localize(datetime(2025, 1, 1, 10, 0, 0))

        res_days = calculate_delay_next_run(base_utc, delay_val=999999, delay_unit="days", return_aware=True)
        self.assertEqual(res_days.year, 2026)
        self.assertEqual(res_days.month, 1)
        self.assertEqual(res_days.day, 1)

        res_weeks = calculate_delay_next_run(base_utc, delay_val=5000, delay_unit="weeks", return_aware=True)
        self.assertEqual(res_weeks, base_utc + timedelta(weeks=52))

    def test_layer2_invalid_delay_unit_and_timezone_fallback(self):
        """
        Verify invalid delay units default to 'days' and unparseable timezones default to 'UTC'.
        """
        base_utc = pytz.UTC.localize(datetime(2025, 6, 10, 10, 0, 0))

        result = calculate_delay_next_run(
            base_time=base_utc,
            delay_val=2,
            delay_unit="lightyears",
            tz_str="Fake/Nowhere_Zone",
            return_aware=True
        )

        self.assertEqual(result, base_utc + timedelta(days=2))

    def test_layer2_working_hours_clamping_enforced(self):
        """
        Verify that when enforce_working_hours=True, a delay landing on a weekend
        or outside business hours is safely postponed to the next active working window.
        """
        tz = pytz.timezone(self.ny_tz)
        # Friday June 13, 2025 at 15:00 (3:00 PM) EDT
        base_local = tz.localize(datetime(2025, 6, 13, 15, 0, 0))
        base_utc = base_local.astimezone(pytz.UTC)

        # 1-day delay lands on Saturday June 14 (weekend)
        schedule = {
            "working_hours": {"start": "09:00", "end": "17:00"},
            "active_days": [0, 1, 2, 3, 4]  # Mon-Fri
        }

        result_aware = calculate_delay_next_run(
            base_time=base_utc,
            delay_val=1,
            delay_unit="days",
            tz_str=self.ny_tz,
            schedule=schedule,
            enforce_working_hours=True,
            return_aware=True
        )

        res_ny = result_aware.astimezone(tz)
        # Postponed to Monday June 16, 2025 at 09:00 AM EDT
        self.assertEqual(res_ny.year, 2025)
        self.assertEqual(res_ny.month, 6)
        self.assertEqual(res_ny.day, 16)
        self.assertEqual(res_ny.hour, 9)
        self.assertEqual(res_ny.minute, 0)


if __name__ == "__main__":
    unittest.main()
