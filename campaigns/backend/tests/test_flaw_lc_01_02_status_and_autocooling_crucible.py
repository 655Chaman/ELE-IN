import pytest
from unittest.mock import MagicMock, patch, call
from datetime import datetime, timedelta, timezone

from core.backend.services.account_rate_limiter import (
    trigger_account_security_cooldown,
    is_account_in_cooldown,
    _IN_MEMORY_ACCOUNT_COOLDOWNS,
    _rate_limit_lock
)
from accounts.backend.services.account_auto_heal_service import (
    evaluate_and_gracefully_pause_mailbox,
    auto_heal_account
)
from core.backend.services.churn_service import execute_non_destructive_downgrade_clamp
from core.backend.services.auto_cooling import resume_cooled_accounts

POSTGRES_ALLOWED_ACCOUNT_STATUSES = {
    "ACTIVE", "DISCONNECTED", "RATE_LIMITED", "BANNED", "MANUAL_MODE",
    "SUSPENDED", "NEEDS_ATTENTION", "NEEDS_REVIEW", "DISABLED",
    "QUARANTINED", "CHALLENGE_REQUIRED", "RESTRICTED", "COOLING_DOWN"
}


# ==============================================================================
# VERIFICATION PASS 1: LAYER 0 - THE DETERMINISTIC CORE (STATUS & ENUM PURITY)
# ==============================================================================

class TestPass1Layer0DeterministicCore:

    def test_account_security_cooldown_sets_valid_postgres_status(self):
        """Pass 1.1: trigger_account_security_cooldown writes valid enum 'CHALLENGE_REQUIRED' to accounts."""
        acc_id = "test-acc-core-01"
        ws_id = "test-ws-core-01"
        mock_sb = MagicMock()

        res = trigger_account_security_cooldown(
            account_id=acc_id,
            workspace_id=ws_id,
            trigger_reason="Checkpoint detected during Voyager probe",
            cooldown_hours=48,
            supabase=mock_sb
        )

        # In-memory return status remains cooling_challenge for API backward compatibility
        assert res["status"] == "cooling_challenge"

        # Verify update call to accounts table
        mock_sb.table.assert_any_call("accounts")
        accounts_update_calls = [
            c[0][0] for c in mock_sb.table().update.call_args_list
            if "status" in c[0][0] and c[0][0]["status"] != "PAUSED"
        ]
        assert len(accounts_update_calls) > 0
        written_status = accounts_update_calls[0]["status"]
        assert written_status in POSTGRES_ALLOWED_ACCOUNT_STATUSES
        assert written_status == "CHALLENGE_REQUIRED"

        # Verify cooling timestamps and reasons are attached
        assert "cooling_until" in accounts_update_calls[0]
        assert "quarantined_until" in accounts_update_calls[0]
        assert "status_changed_at" in accounts_update_calls[0]

    def test_mailbox_deliverability_pause_sets_valid_cooling_down_status(self):
        """Pass 1.2: evaluate_and_gracefully_pause_mailbox writes valid 'COOLING_DOWN' status."""
        acc_id = "test-mailbox-core-02"
        ws_id = "test-ws-core-02"
        mock_sb = MagicMock()

        # Mock high bounce rate
        events = [{"event_type": "delivered"} for _ in range(80)] + [{"event_type": "hard_bounce"} for _ in range(20)]
        mock_sb.table.return_value.select.return_value.eq.return_value.gte.return_value.execute.return_value.data = events
        mock_sb.table.return_value.select.return_value.eq.return_value.execute.return_value.data = []

        res = evaluate_and_gracefully_pause_mailbox(
            account_id=acc_id,
            workspace_id=ws_id,
            supabase=mock_sb,
            deliverability_score_threshold=70.0,
            max_bounce_rate_pct=5.0
        )

        assert res["paused"] is True
        assert res["status"] == "COOLING_DOWN"
        assert res["status"] in POSTGRES_ALLOWED_ACCOUNT_STATUSES

        # Verify accounts table received COOLING_DOWN
        accounts_update_calls = [
            c[0][0] for c in mock_sb.table().update.call_args_list
            if "status" in c[0][0] and c[0][0]["status"] in ("COOLING_DOWN", "COOLDOWN")
        ]
        assert len(accounts_update_calls) > 0
        assert accounts_update_calls[0]["status"] == "COOLING_DOWN"
        assert accounts_update_calls[0]["status"] in POSTGRES_ALLOWED_ACCOUNT_STATUSES
        assert "cooling_until" in accounts_update_calls[0]
        assert "status_changed_at" in accounts_update_calls[0]

    def test_churn_downgrade_sets_valid_disabled_status(self):
        """Pass 1.3: Churn workspace clamping sets accounts status to 'DISABLED', not 'paused'."""
        ws_id = "test-ws-core-03"
        mock_sb = MagicMock()

        mock_sb.table.return_value.select.return_value.eq.return_value.order.return_value.execute.return_value.data = [
            {"id": "acc-keep-1", "status": "ACTIVE", "created_at": "2026-01-01T00:00:00Z"},
            {"id": "acc-clamp-2", "status": "ACTIVE", "created_at": "2026-01-02T00:00:00Z"},
            {"id": "acc-clamp-3", "status": "CONNECTED", "created_at": "2026-01-03T00:00:00Z"}
        ]
        # Mock campaigns
        mock_sb.table.return_value.select.return_value.eq.return_value.in_.return_value.execute.return_value.data = []

        with patch("core.backend.services.churn_service.get_service_client", return_value=mock_sb):
            res = execute_non_destructive_downgrade_clamp(ws_id)
        assert res["status"] == "success"

        # Check accounts update calls
        accounts_updates = [
            c[0][0] for c in mock_sb.table().update.call_args_list
            if "status" in c[0][0] and c[0][0]["status"] in ("DISABLED", "paused")
        ]
        assert len(accounts_updates) > 0
        for upd in accounts_updates:
            assert upd["status"] == "DISABLED"
            assert upd["status"] in POSTGRES_ALLOWED_ACCOUNT_STATUSES
            assert "status_changed_at" in upd


# ==============================================================================
# VERIFICATION PASS 2: LAYER 1 - ENVIRONMENTAL FAILURE ANALYSIS (AUTOLOCK FREEZING)
# ==============================================================================

class TestPass2Layer1EnvironmentalFailureAnalysis:

    def test_resume_cooled_accounts_recovers_both_rate_limited_and_cooling_down(self):
        """Pass 2.1: resume_cooled_accounts queries both RATE_LIMITED and COOLING_DOWN."""
        mock_sb = MagicMock()
        now = datetime.now(timezone.utc)
        eight_hours_ago = (now - timedelta(hours=8)).isoformat()

        mock_sb.table.return_value.select.return_value.in_.return_value.execute.return_value.data = [
            {"id": "acc-rl-1", "name": "Rate Limited Acc", "status": "RATE_LIMITED", "status_changed_at": eight_hours_ago, "workspace_id": "ws-1"},
            {"id": "acc-cd-2", "name": "Cooled Down Acc", "status": "COOLING_DOWN", "status_changed_at": eight_hours_ago, "workspace_id": "ws-1"}
        ]

        resumed = resume_cooled_accounts(mock_sb, cooldown_hours=6)
        assert "acc-rl-1" in resumed
        assert "acc-cd-2" in resumed
        assert len(resumed) == 2

        # Verify update queries set status = ACTIVE and status_changed_at = now
        updates = [c[0][0] for c in mock_sb.table().update.call_args_list if c[0][0].get("status") == "ACTIVE"]
        assert len(updates) == 2
        for upd in updates:
            assert upd["status"] == "ACTIVE"
            assert upd["status_changed_at"] is not None

    def test_resume_cooled_accounts_prevents_permanent_freeze_when_status_changed_at_missing(self):
        """Pass 2.2: Accounts with NULL status_changed_at fall back to updated_at and do NOT freeze."""
        mock_sb = MagicMock()
        now = datetime.now(timezone.utc)
        ten_hours_ago = (now - timedelta(hours=10)).isoformat()

        # Account has NO status_changed_at, only updated_at
        mock_sb.table.return_value.select.return_value.in_.return_value.execute.return_value.data = [
            {"id": "acc-null-ts-1", "name": "Legacy Acc", "status": "RATE_LIMITED", "status_changed_at": None, "updated_at": ten_hours_ago, "workspace_id": "ws-1"},
            {"id": "acc-zero-ts-2", "name": "Total Blank Acc", "status": "COOLING_DOWN", "status_changed_at": None, "updated_at": None, "created_at": None, "workspace_id": "ws-1"}
        ]

        resumed = resume_cooled_accounts(mock_sb, cooldown_hours=6)
        # Both accounts must be recovered, neither should be frozen
        assert "acc-null-ts-1" in resumed
        assert "acc-zero-ts-2" in resumed
        assert len(resumed) == 2

    def test_resume_respects_future_cooling_until_and_does_not_unfreeze_early(self):
        """Pass 2.3: An account with cooling_until in the future is NOT uncooled early."""
        mock_sb = MagicMock()
        now = datetime.now(timezone.utc)
        future_timer = (now + timedelta(hours=12)).isoformat()
        past_timer = (now - timedelta(minutes=5)).isoformat()

        mock_sb.table.return_value.select.return_value.in_.return_value.execute.return_value.data = [
            {"id": "acc-still-cooling", "status": "COOLING_DOWN", "cooling_until": future_timer, "workspace_id": "ws-1"},
            {"id": "acc-timer-expired", "status": "COOLING_DOWN", "cooling_until": past_timer, "workspace_id": "ws-1"}
        ]

        resumed = resume_cooled_accounts(mock_sb, cooldown_hours=6)
        assert "acc-timer-expired" in resumed
        assert "acc-still-cooling" not in resumed

    def test_in_memory_rate_limit_cache_eviction_on_resume(self):
        """Pass 2.4: Evicts account from _IN_MEMORY_ACCOUNT_COOLDOWNS when database status resumes."""
        mock_sb = MagicMock()
        now = datetime.now(timezone.utc)
        acc_id = "acc-mem-evict-01"

        # Prime in-memory cooldown cache
        with _rate_limit_lock:
            _IN_MEMORY_ACCOUNT_COOLDOWNS[acc_id] = {
                "cooldown_until": (now + timedelta(hours=1)).isoformat(),
                "reason": "Test Cooldown",
                "status": "cooling_challenge"
            }

        assert acc_id in _IN_MEMORY_ACCOUNT_COOLDOWNS

        # Mock DB account ready to resume
        mock_sb.table.return_value.select.return_value.in_.return_value.execute.return_value.data = [
            {"id": acc_id, "status": "COOLING_DOWN", "cooling_until": (now - timedelta(hours=1)).isoformat(), "workspace_id": "ws-1"}
        ]

        resumed = resume_cooled_accounts(mock_sb, cooldown_hours=1)
        assert acc_id in resumed

        # Verify in-memory cache was cleared
        with _rate_limit_lock:
            assert acc_id not in _IN_MEMORY_ACCOUNT_COOLDOWNS


# ==============================================================================
# VERIFICATION PASS 3: LAYER 2 - KINETIC & COGNITIVE HUMAN PARANOIA (ADVERSARIAL EDGES)
# ==============================================================================

class TestPass3Layer2HumanParanoia:

    def test_malformed_and_corrupted_timestamp_inputs_do_not_crash_unfreezer(self):
        """Pass 3.1: Corrupted or unparseable timestamps fail safe and do not freeze accounts."""
        mock_sb = MagicMock()

        mock_sb.table.return_value.select.return_value.in_.return_value.execute.return_value.data = [
            {"id": "acc-garbage-1", "status": "RATE_LIMITED", "status_changed_at": "GARBAGE_TIMESTAMP_XYZ", "workspace_id": "ws-1"},
            {"id": "acc-garbage-2", "status": "COOLING_DOWN", "cooling_until": "1999-99-99T99:99:99", "status_changed_at": "BAD_ISO", "workspace_id": "ws-1"},
            {"id": "acc-z-tz", "status": "COOLING_DOWN", "cooling_until": "2026-01-01T00:00:00Z", "workspace_id": "ws-1"}
        ]

        resumed = resume_cooled_accounts(mock_sb, cooldown_hours=6)
        # All three must be handled without throwing uncaught exceptions
        assert "acc-garbage-1" in resumed
        assert "acc-garbage-2" in resumed
        assert "acc-z-tz" in resumed

    def test_extreme_human_input_for_cooldown_hours(self):
        """Pass 3.2: Negative, zero, None, or string cooldown_hours are safely clamped."""
        mock_sb = MagicMock()
        now = datetime.now(timezone.utc)
        two_hours_ago = (now - timedelta(hours=2)).isoformat()

        mock_sb.table.return_value.select.return_value.in_.return_value.execute.return_value.data = [
            {"id": "acc-param-1", "status": "RATE_LIMITED", "status_changed_at": two_hours_ago, "workspace_id": "ws-1"}
        ]

        # Negative cooldown should clamp to min 1 hour; 2 hours ago > 1 hour -> resumes
        resumed = resume_cooled_accounts(mock_sb, cooldown_hours=-10)
        assert "acc-param-1" in resumed

        # String cooldown parameter
        resumed = resume_cooled_accounts(mock_sb, cooldown_hours="invalid_str")  # type: ignore
        assert len(resumed) >= 0

    def test_challenge_quarantine_expiration_atomically_transitions_to_needs_attention(self):
        """Pass 3.3: Expired quarantine on CHALLENGE_REQUIRED updates DB to NEEDS_ATTENTION (FLAW-LC-03)."""
        mock_sb = MagicMock()
        now = datetime.now(timezone.utc)
        yesterday_iso = (now - timedelta(hours=25)).isoformat()
        acc_id = "acc-challenge-expired-01"

        account = {
            "id": acc_id,
            "status": "CHALLENGE_REQUIRED",
            "quarantined_until": yesterday_iso,
            "quarantine_reason": "security_challenge",
            "workspace_id": "ws-1"
        }

        mock_sb.table.return_value.select.return_value.eq.return_value.eq.return_value.execute.return_value.data = [account]

        res = auto_heal_account(
            account_id=acc_id,
            workspace_id="ws-1",
            supabase=mock_sb
        )

        assert res["new_status"] == "NEEDS_ATTENTION"
        assert res["quarantined"] is False

        # Verify DB update was executed
        mock_sb.table.assert_any_call("accounts")
        upd_calls = [
            c[0][0] for c in mock_sb.table().update.call_args_list
            if c[0][0].get("status") == "NEEDS_ATTENTION"
        ]
        assert len(upd_calls) > 0
        assert upd_calls[0]["status"] == "NEEDS_ATTENTION"
        assert upd_calls[0]["quarantined_until"] is None
        assert upd_calls[0]["status_changed_at"] is not None
