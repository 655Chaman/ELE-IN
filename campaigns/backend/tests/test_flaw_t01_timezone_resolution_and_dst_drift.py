"""
Three-Layer Paranoia Framework Crucible: Flaw T-01
Target Timezone Resolution Fallback, Lead Multi-Key Inspection, and DST Transition Offset Desynchronization

Layer 0 (Foundational):
  - Strict abbreviation canonicalization (PST, EST, CST, MST, IST, GMT, BST, CET, AEST -> IANA names).
  - Multi-key lead inspection (timezone, tz, time_zone, metadata, variables, custom_fields).
  - Campaign fallback canonicalization (never defaulting to UTC when a valid abbreviation is configured).
  - Aware vs naive datetime alignment without TypeError.

Layer 1 (Environmental Failure Analysis):
  - None base_time handling without NameError (timezone.utc import guard).
  - Spring-forward gap safe localization and strict forward monotonicity.
  - Fall-back ambiguous overlap determinism.
  - Cross-midnight overnight sending window calculation and jitter clamping.
  - National holiday auto-pause with seamless next-day recovery.

Layer 2 (Human Paranoia):
  - Pre-flight DAG validation warnings for invalid campaign timezone, disabled working hours,
    and inverted schedule windows.
  - Resilience against dirty, malicious, or non-string timezone inputs.
"""
import pytest
import pytz
from datetime import datetime, timedelta, timezone

from campaigns.backend.services.timezone_utils import (
    canonicalize_timezone_name,
    is_valid_iana_timezone,
    is_supported_timezone,
    resolve_target_timezone,
    parse_schedule_config,
    safe_localize,
    is_working_hours,
    calculate_next_run_at,
    calculate_next_run_with_jitter,
    adjust_to_working_hours,
    next_working_day_9am,
    is_within_recipient_window,
)
from campaigns.backend.services.dag_validator import validate_campaign_dag


# ==============================================================================
# LAYER 0: FOUNDATIONAL MECHANICS & CANONICALIZATION
# ==============================================================================

class TestLayer0FoundationalMechanics:
    """Foundational test suite for timezone canonicalization, multi-key inspection, and awareness."""

    def test_canonicalize_standard_us_abbreviations(self):
        """PST, EST, CST, MST and their daylight variants map directly to valid IANA names."""
        assert canonicalize_timezone_name("PST") == "America/Los_Angeles"
        assert canonicalize_timezone_name("PDT") == "America/Los_Angeles"
        assert canonicalize_timezone_name("PT") == "America/Los_Angeles"
        assert canonicalize_timezone_name("US/Pacific") == "America/Los_Angeles"

        assert canonicalize_timezone_name("EST") == "America/New_York"
        assert canonicalize_timezone_name("EDT") == "America/New_York"
        assert canonicalize_timezone_name("ET") == "America/New_York"
        assert canonicalize_timezone_name("US/Eastern") == "America/New_York"

        assert canonicalize_timezone_name("CST") == "America/Chicago"
        assert canonicalize_timezone_name("CDT") == "America/Chicago"
        assert canonicalize_timezone_name("CT") == "America/Chicago"
        assert canonicalize_timezone_name("US/Central") == "America/Chicago"

        assert canonicalize_timezone_name("MST") == "America/Denver"
        assert canonicalize_timezone_name("MDT") == "America/Denver"
        assert canonicalize_timezone_name("MT") == "America/Denver"
        assert canonicalize_timezone_name("US/Mountain") == "America/Denver"

    def test_canonicalize_international_abbreviations(self):
        """IST, BST, CET, AEST, GMT, UTC map to valid IANA zones."""
        assert canonicalize_timezone_name("IST") == "Asia/Kolkata"
        assert canonicalize_timezone_name("India") == "Asia/Kolkata"
        assert canonicalize_timezone_name("Asia/Calcutta") == "Asia/Kolkata"

        assert canonicalize_timezone_name("BST") == "Europe/London"
        assert canonicalize_timezone_name("GMT") == "UTC"
        assert canonicalize_timezone_name("UTC") == "UTC"

        assert canonicalize_timezone_name("CET") == "Europe/Paris"
        assert canonicalize_timezone_name("CEST") == "Europe/Paris"

        assert canonicalize_timezone_name("AEST") == "Australia/Sydney"
        assert canonicalize_timezone_name("AEDT") == "Australia/Sydney"

    def test_canonicalize_whitespace_quotes_and_case(self):
        """Trims whitespace, strips quotes, and matches case-insensitively."""
        assert canonicalize_timezone_name("  America/New_York  ") == "America/New_York"
        assert canonicalize_timezone_name("'America/Chicago'") == "America/Chicago"
        assert canonicalize_timezone_name('"Europe/London"') == "Europe/London"
        assert canonicalize_timezone_name("`America/Los_Angeles`") == "America/Los_Angeles"
        assert canonicalize_timezone_name("america/los_angeles") == "America/Los_Angeles"
        assert canonicalize_timezone_name("asia/tokyo") == "Asia/Tokyo"
        assert canonicalize_timezone_name("europe/berlin") == "Europe/Berlin"

    def test_canonicalize_utc_gmt_offsets(self):
        """Parses UTC and GMT offsets cleanly."""
        assert canonicalize_timezone_name("UTC+0") == "UTC"
        assert canonicalize_timezone_name("UTC+00:00") == "UTC"
        assert canonicalize_timezone_name("GMT+0") == "UTC"
        assert canonicalize_timezone_name("UTC+5:30") == "Asia/Kolkata"
        assert canonicalize_timezone_name("GMT+5:30") == "Asia/Kolkata"
        assert canonicalize_timezone_name("UTC-8") == "Etc/GMT+8"

    def test_is_valid_iana_timezone_preserves_strict_contract(self):
        """is_valid_iana_timezone rejects ambiguous abbreviations for legacy test compatibility."""
        assert is_valid_iana_timezone("EST") is False
        assert is_valid_iana_timezone("PST") is False
        assert is_valid_iana_timezone("IST") is False
        assert is_valid_iana_timezone("GMT") is False
        assert is_valid_iana_timezone("America/New_York") is True
        assert is_valid_iana_timezone(" America/New_York ") is True
        assert is_valid_iana_timezone("Europe/London") is True

    def test_is_supported_timezone_helper(self):
        """is_supported_timezone returns True for both abbreviations and full IANA names."""
        assert is_supported_timezone("PST") is True
        assert is_supported_timezone("EST") is True
        assert is_supported_timezone("America/New_York") is True
        assert is_supported_timezone("Invalid/NonExistent") is False
        assert is_supported_timezone(None) is False

    def test_resolve_target_timezone_multi_key_inspection(self):
        """Inspects lead across timezone, tz, time_zone, metadata, variables, and custom_fields."""
        camp = {"metadata": {"scheduling_mode": "lead_local_time", "timezone": "UTC"}}

        # Direct keys
        assert resolve_target_timezone(camp, {"timezone": "PST"}) == "America/Los_Angeles"
        assert resolve_target_timezone(camp, {"tz": "EST"}) == "America/New_York"
        assert resolve_target_timezone(camp, {"time_zone": "CST"}) == "America/Chicago"
        assert resolve_target_timezone(camp, {"lead_timezone": "MST"}) == "America/Denver"
        assert resolve_target_timezone(camp, {"recipient_timezone": "AEST"}) == "Australia/Sydney"

        # Nested in metadata
        assert resolve_target_timezone(camp, {"metadata": {"timezone": "IST"}}) == "Asia/Kolkata"
        assert resolve_target_timezone(camp, {"metadata": {"tz": "BST"}}) == "Europe/London"

        # Nested in variables
        assert resolve_target_timezone(camp, {"variables": {"time_zone": "Asia/Tokyo"}}) == "Asia/Tokyo"

        # Nested in custom_fields
        assert resolve_target_timezone(camp, {"custom_fields": {"tz": "Europe/Paris"}}) == "Europe/Paris"

    def test_resolve_target_timezone_fallback_canonicalization(self):
        """Campaign fallback timezone with abbreviation canonicalizes rather than defaulting to UTC."""
        camp_est = {"metadata": {"scheduling_mode": "lead_local_time", "timezone": "EST"}}
        assert resolve_target_timezone(camp_est, {}) == "America/New_York"

        camp_pst = {"metadata": {"scheduling_mode": "lead_local_time", "timezone": "PST"}}
        assert resolve_target_timezone(camp_pst, {}) == "America/Los_Angeles"

        camp_invalid = {"metadata": {"scheduling_mode": "lead_local_time", "timezone": "Invalid/Bogus"}}
        assert resolve_target_timezone(camp_invalid, {}) == "UTC"

    def test_next_working_day_9am_awareness_support(self):
        """next_working_day_9am supports both naive UTC and aware UTC without comparison TypeError."""
        fri_now = datetime(2026, 10, 9, 15, 0)
        naive_slot = next_working_day_9am("America/New_York", schedule=None, now_dt=fri_now, return_aware=False)
        assert naive_slot.tzinfo is None

        aware_slot = next_working_day_9am("America/New_York", schedule=None, now_dt=fri_now, return_aware=True)
        assert aware_slot.tzinfo is not None

        # Comparing aware slot with calculate_next_run_at must not raise TypeError
        calc_slot = calculate_next_run_at(datetime(2026, 10, 9, 20, 0, tzinfo=timezone.utc), "America/New_York")
        assert isinstance(calc_slot > aware_slot, bool)


# ==============================================================================
# LAYER 1: ENVIRONMENTAL FAILURE ANALYSIS
# ==============================================================================

class TestLayer1EnvironmentalFailureAnalysis:
    """Environmental failures: None base times, DST boundaries, overnight sending, and holidays."""

    def test_none_base_time_safe_execution(self):
        """Passing None as base_time executes safely using UTC now without NameError."""
        res_calc = calculate_next_run_at(None, "America/New_York")
        assert res_calc.tzinfo is not None

        res_jitter = calculate_next_run_with_jitter(None, "America/New_York")
        assert res_jitter.tzinfo is not None

        is_open, tz_str, next_slot = is_within_recipient_window({}, {}, None)
        assert isinstance(is_open, bool)
        assert tz_str == "UTC"
        assert next_slot.tzinfo is not None

    def test_dst_spring_forward_gap_monotonicity(self):
        """Spring-forward gap (02:30 AM non-existent time) resolves smoothly and preserves forward monotonicity."""
        # Sunday, March 10, 2024 at 02:30 AM in America/New_York does not exist (clocks jump 2:00 -> 3:00)
        gap_dt = datetime(2024, 3, 10, 2, 30)
        safe_dt = safe_localize("America/New_York", gap_dt)
        assert safe_dt.hour == 3
        assert safe_dt.minute == 30

        # Calculate next run starting right at the gap
        base_utc = pytz.UTC.localize(datetime(2024, 3, 10, 6, 30))  # 01:30 AM local NY
        res = calculate_next_run_at(base_utc, "America/New_York", schedule={"start_hour": 9, "end_hour": 17})
        assert res > base_utc

    def test_dst_fall_back_overlap_determinism(self):
        """Fall-back overlap (01:30 AM repeated twice) resolves deterministically with is_dst=False."""
        # Sunday, November 3, 2024 at 01:30 AM in America/New_York repeats
        overlap_dt = datetime(2024, 11, 3, 1, 30)
        safe_dt = safe_localize("America/New_York", overlap_dt)
        assert safe_dt.hour == 1
        assert safe_dt.minute == 30
        assert safe_dt.tzinfo is not None

    def test_cross_midnight_overnight_sending_window(self):
        """Overnight schedule (22:00 to 04:00) evaluates correctly across the midnight boundary."""
        schedule = {
            "start_hour": 22,
            "end_hour": 4,
            "overnight_sending": True,
            "active_days": [0, 1, 2, 3, 4]
        }
        # Wednesday at 23:00 local is inside window
        wed_23 = pytz.timezone("America/New_York").localize(datetime(2026, 10, 7, 23, 0))
        assert is_working_hours("America/New_York", schedule=schedule, now_dt=wed_23) is True

        # Thursday at 02:00 local is inside window
        thu_02 = pytz.timezone("America/New_York").localize(datetime(2026, 10, 8, 2, 0))
        assert is_working_hours("America/New_York", schedule=schedule, now_dt=thu_02) is True

        # Thursday at 05:00 local is outside window
        thu_05 = pytz.timezone("America/New_York").localize(datetime(2026, 10, 8, 5, 0))
        assert is_working_hours("America/New_York", schedule=schedule, now_dt=thu_05) is False

        # Next run from 05:00 schedules for 22:00 same day
        next_run = calculate_next_run_at(thu_05, "America/New_York", schedule=schedule)
        next_local = next_run.astimezone(pytz.timezone("America/New_York"))
        assert next_local.hour == 22
        assert next_local.date() == thu_05.date()

    def test_jitter_cross_midnight_clamping(self):
        """Jitter for cross-midnight window is clamped before midnight cutoff without backward overflow."""
        schedule = {
            "start_hour": 22,
            "end_hour": 4,
            "overnight_sending": True
        }
        thu_18 = pytz.timezone("America/New_York").localize(datetime(2026, 10, 8, 18, 0))
        jittered = calculate_next_run_with_jitter(
            thu_18,
            "America/New_York",
            schedule=schedule,
            jitter_range=(10, 150)
        )
        jittered_local = jittered.astimezone(pytz.timezone("America/New_York"))
        assert jittered_local.hour in (22, 23)
        assert jittered_local > thu_18


# ==============================================================================
# LAYER 2: HUMAN PARANOIA & PRE-FLIGHT VALIDATION
# ==============================================================================

class TestLayer2HumanParanoia:
    """Human paranoia: catching misconfigured timezones, disabled working hours, and inverted windows."""

    def test_dag_validator_catches_invalid_campaign_timezone(self):
        """Pre-flight DAG validator flags unrecognized campaign timezone strings."""
        nodes = [
            {"id": "node_1", "type": "send_email", "data": {"subject": "Hello"}}
        ]
        meta = {"timezone": "Atlantis/Poseidon"}
        report = validate_campaign_dag(nodes, [], campaign_meta=meta)
        tz_warns = report.get("timezone_warnings", [])
        assert len(tz_warns) >= 1
        assert any("Atlantis/Poseidon" in w["warning"] for w in tz_warns)

    def test_dag_validator_catches_disabled_working_hours(self):
        """Pre-flight DAG validator warns when working hours enforcement is disabled."""
        nodes = [
            {"id": "node_1", "type": "send_email", "data": {"subject": "Hello"}}
        ]
        meta = {"enforce_working_hours": False}
        report = validate_campaign_dag(nodes, [], campaign_meta=meta)
        tz_warns = report.get("timezone_warnings", [])
        assert any(w.get("reason") == "WORKING_HOURS_DISABLED" for w in tz_warns)

    def test_dag_validator_catches_inverted_schedule_hours(self):
        """Pre-flight DAG validator flags inverted schedule hours when overnight sending is off."""
        nodes = [
            {"id": "node_1", "type": "send_email", "data": {"subject": "Hello"}}
        ]
        meta = {
            "schedule": {"start_hour": 18, "end_hour": 9, "overnight_sending": False}
        }
        report = validate_campaign_dag(nodes, [], campaign_meta=meta)
        tz_warns = report.get("timezone_warnings", [])
        assert any(w.get("reason") == "INVERTED_OR_EQUAL_HOURS" for w in tz_warns)

    def test_dag_validator_catches_invalid_node_timezone(self):
        """Pre-flight DAG validator flags node-specific invalid timezone configuration."""
        nodes = [
            {"id": "node_1", "type": "send_email", "data": {"timezone": "Moon/Base"}}
        ]
        report = validate_campaign_dag(nodes, [])
        tz_warns = report.get("timezone_warnings", [])
        assert any(w.get("node_id") == "node_1" for w in tz_warns)

    def test_malicious_and_corrupt_lead_inputs_resilience(self):
        """Resilient against non-string, code injection, and ultra-long timezone strings."""
        camp = {"metadata": {"scheduling_mode": "lead_local_time", "timezone": "America/New_York"}}

        # None, numbers, booleans
        assert resolve_target_timezone(camp, {"timezone": None}) == "America/New_York"
        assert resolve_target_timezone(camp, {"timezone": 99999}) == "America/New_York"
        assert resolve_target_timezone(camp, {"timezone": True}) == "America/New_York"

        # Script injection & SQL injection
        assert resolve_target_timezone(camp, {"timezone": "<script>alert(1)</script>"}) == "America/New_York"
        assert resolve_target_timezone(camp, {"timezone": "'; DROP TABLE leads; --"}) == "America/New_York"

        # Byte inputs
        assert canonicalize_timezone_name(b"America/New_York") == "America/New_York"
        assert canonicalize_timezone_name(b"\xff\xfe\xfd") is None
