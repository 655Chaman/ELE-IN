"""
test_flaw_e01_expired_lease_ghost_execution.py - Flaw E-01 Test Suite
Hardening Campaign Orchestrator & Node Executor against Ghost Execution on Expired Leases.
Rigorously verified under the Three-Layer Logic Architecture (Paranoia Framework).
"""

import unittest
from unittest.mock import MagicMock, patch, call
from datetime import datetime, timezone, timedelta

from campaigns.backend.services.elein_orchestrator import (
    EleInOrchestrator,
    LeaseRevokedError,
)
from campaigns.backend.services.elein_executor import (
    EleInNodeExecutor,
    Branch,
)


class TestFlawE01ExpiredLeaseGhostExecution(unittest.TestCase):
    """
    Test Suite for Flaw E-01: Orchestrator Expired Lease Ghost Execution.
    Verifies that when a worker's lease expires, is revoked, or is claimed by another worker,
    all external outreach is fail-closed, no duplicate touches occur, quotas are refunded,
    and retry attempts are not burned.
    """

    def setUp(self):
        self.mock_supabase = MagicMock()
        self.workspace_id = "ws_ghost_e01"
        self.campaign_id = "camp_ghost_e01"
        self.state_id = "state_lead_e01"
        self.lease_token_1 = "lease_worker_1_old"
        self.lease_token_2 = "lease_worker_2_new"
        self.mock_worker = MagicMock()

    # =========================================================================
    # Layer 0: The Foundational Layer (Core Ghost Execution Prevention)
    # =========================================================================

    def test_active_verify_blocks_outreach_when_lease_token_mismatched(self):
        """Layer 0: Active verification halts executor if lease token was claimed by Worker 2."""
        # Worker 1 believes it holds lease_token_1, but DB has lease_token_2
        mock_query = MagicMock()
        mock_query.select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{
                "id": self.state_id,
                "status": "running",
                "lease_token": self.lease_token_2,
                "lease_expires_at": (datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat()
            }]
        )
        self.mock_supabase.table.return_value = mock_query

        orchestrator = EleInOrchestrator(supabase=self.mock_supabase)
        lease_revoked = MagicMock()
        lease_revoked.is_set.return_value = False

        # Build assert_lease_active closure simulating orchestrator
        state = {"id": self.state_id}
        def assert_lease_active(active_verify: bool = False):
            if lease_revoked.is_set():
                raise LeaseRevokedError("Lease revoked")
            if active_verify:
                res = self.mock_supabase.table("campaign_execution_states").select().eq().limit().execute()
                row = res.data[0]
                if row.get("lease_token") != self.lease_token_1:
                    lease_revoked.set()
                    raise LeaseRevokedError(f"Lease token mismatch: {self.lease_token_1} vs {row.get('lease_token')}")

        executor = EleInNodeExecutor(
            self.mock_worker,
            supabase=self.mock_supabase,
            workspace_id=self.workspace_id,
            campaign_id=self.campaign_id
        )

        data = {
            "_lease_check_fn": assert_lease_active,
            "message": "Hello from ghost worker",
            "_skip_limit_check": True
        }

        result = executor.execute("send_message", data, "https://linkedin.com/in/test-ghost")

        self.assertEqual(result.get("status"), "lease_revoked")
        self.assertEqual(result.get("reason"), "lease_revoked")
        # Ensure worker NEVER dispatched outreach
        self.mock_worker.send_message.assert_not_called()

    def test_active_verify_blocks_outreach_when_state_status_not_running(self):
        """Layer 0: Active verification halts executor if state status is no longer 'running'."""
        mock_query = MagicMock()
        mock_query.select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{
                "id": self.state_id,
                "status": "paused",
                "lease_token": self.lease_token_1,
                "lease_expires_at": (datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat()
            }]
        )
        self.mock_supabase.table.return_value = mock_query

        lease_revoked = MagicMock()
        lease_revoked.is_set.return_value = False

        def assert_lease_active(active_verify: bool = False):
            if active_verify:
                res = self.mock_supabase.table("campaign_execution_states").select().eq().limit().execute()
                row = res.data[0]
                if row.get("status") != "running":
                    raise LeaseRevokedError(f"State status is {row.get('status')}")

        executor = EleInNodeExecutor(
            self.mock_worker,
            supabase=self.mock_supabase,
            workspace_id=self.workspace_id,
            campaign_id=self.campaign_id
        )

        data = {
            "_lease_check_fn": assert_lease_active,
            "message": "Hello",
            "_skip_limit_check": True
        }

        result = executor.execute("send_message", data, "https://linkedin.com/in/test-ghost")

        self.assertEqual(result.get("status"), "lease_revoked")
        self.mock_worker.send_message.assert_not_called()

    def test_active_verify_blocks_outreach_when_lease_timestamp_expired(self):
        """Layer 0: Active verification halts executor if lease timestamp has lapsed in DB."""
        expired_past = (datetime.now(timezone.utc) - timedelta(seconds=10)).isoformat()
        mock_query = MagicMock()
        mock_query.select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{
                "id": self.state_id,
                "status": "running",
                "lease_token": self.lease_token_1,
                "lease_expires_at": expired_past
            }]
        )
        self.mock_supabase.table.return_value = mock_query

        def assert_lease_active(active_verify: bool = False):
            if active_verify:
                res = self.mock_supabase.table("campaign_execution_states").select().eq().limit().execute()
                row = res.data[0]
                exp_dt = datetime.fromisoformat(row["lease_expires_at"].replace("Z", "+00:00"))
                if exp_dt < datetime.now(timezone.utc):
                    raise LeaseRevokedError(f"Lease expired at {row['lease_expires_at']}")

        executor = EleInNodeExecutor(
            self.mock_worker,
            supabase=self.mock_supabase,
            workspace_id=self.workspace_id,
            campaign_id=self.campaign_id
        )

        data = {
            "_lease_check_fn": assert_lease_active,
            "message": "Hello",
            "_skip_limit_check": True
        }

        result = executor.execute("send_connection_request", data, "https://linkedin.com/in/test-ghost")

        self.assertEqual(result.get("status"), "lease_revoked")
        self.mock_worker.send_connection_request.assert_not_called()

    # =========================================================================
    # Layer 1: Environmental Failure Analysis (Outages, CAS Races, Quotas)
    # =========================================================================

    def test_database_error_during_active_verify_fails_closed(self):
        """Layer 1: When database fails during active lease check, fail-closed and abort outreach."""
        mock_query = MagicMock()
        mock_query.select.return_value.eq.return_value.limit.return_value.execute.side_effect = Exception("DB Connection Timeout")
        self.mock_supabase.table.return_value = mock_query

        def assert_lease_active(active_verify: bool = False):
            if active_verify:
                try:
                    self.mock_supabase.table("campaign_execution_states").select().eq().limit().execute()
                except Exception as db_err:
                    raise LeaseRevokedError(f"Database active verification failed: {db_err}")

        executor = EleInNodeExecutor(
            self.mock_worker,
            supabase=self.mock_supabase,
            workspace_id=self.workspace_id,
            campaign_id=self.campaign_id
        )

        data = {
            "_lease_check_fn": assert_lease_active,
            "message": "Fail closed test",
            "_skip_limit_check": True
        }

        result = executor.execute("send_message", data, "https://linkedin.com/in/test-ghost")

        self.assertEqual(result.get("status"), "lease_revoked")
        self.mock_worker.send_message.assert_not_called()

    def test_sweep_stale_leases_cas_preserves_renewed_worker(self):
        """Layer 1: sweep_stale_leases uses CAS on lease_token so a renewed worker is not clobbered."""
        orchestrator = EleInOrchestrator(supabase=self.mock_supabase)

        # Stale state observed during initial scan
        now_dt = datetime.now(timezone.utc)
        stuck_state = {
            "id": self.state_id,
            "workspace_id": self.workspace_id,
            "campaign_id": self.campaign_id,
            "enrollment_id": "enr_e01",
            "current_node_id": "node_outreach_1",
            "attempts": 1,
            "max_attempts": 5,
            "lease_token": self.lease_token_1,
            "lease_expires_at": (now_dt - timedelta(minutes=10)).isoformat(),
            "updated_at": (now_dt - timedelta(minutes=10)).isoformat()
        }

        mock_select = MagicMock()
        mock_select.execute.return_value = MagicMock(data=[stuck_state])

        mock_update = MagicMock()
        mock_update.execute.return_value = MagicMock(data=[{"id": self.state_id}])

        mock_table = MagicMock()
        mock_table.select.return_value.in_.return_value.or_.return_value.limit.return_value = mock_select
        mock_table.update.return_value.eq.return_value.eq.return_value = mock_update

        self.mock_supabase.table.return_value = mock_table

        report = orchestrator.sweep_stale_leases(stale_minutes=5)

        self.assertEqual(report["scanned"], 1)
        self.assertEqual(report["recovered"], 1)
        # Verify update was conditional on both id AND lease_token
        mock_table.update.return_value.eq.assert_called_with("id", self.state_id)
        mock_table.update.return_value.eq.return_value.eq.assert_called_with("lease_token", self.lease_token_1)

    def test_action_quota_refunded_on_lease_revocation(self):
        """Layer 1: Pre-consumed action quota is refunded immediately if lease is revoked."""
        executor = EleInNodeExecutor(
            self.mock_worker,
            supabase=self.mock_supabase,
            workspace_id=self.workspace_id,
            campaign_id=self.campaign_id
        )

        def assert_lease_active(active_verify: bool = False):
            raise LeaseRevokedError("Lease expired during worker execution")

        with patch.object(executor, "_check_limit", return_value=(None, "2026-11-19")):
            with patch.object(executor, "_release_limit") as mock_release:
                data = {
                    "_lease_check_fn": assert_lease_active,
                    "message": "Quota refund verification",
                    "_skip_limit_check": False
                }

                result = executor.execute("send_message", data, "https://linkedin.com/in/test-ghost")

                self.assertEqual(result.get("status"), "lease_revoked")
                # Assert limit release was triggered
                mock_release.assert_called_once_with("message", usage_date="2026-11-19")

    # =========================================================================
    # Layer 2: Human Paranoia (Operator Pauses, Poison Pills & Retries)
    # =========================================================================

    def test_operator_manual_pause_halts_worker_before_dispatch(self):
        """Layer 2: If human operator pauses campaign in UI, active check aborts outreach immediately."""
        # Operator changed campaign status to paused
        mock_query = MagicMock()
        mock_query.select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{
                "id": self.state_id,
                "status": "paused",
                "lease_token": self.lease_token_1,
                "lease_expires_at": (datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat()
            }]
        )
        self.mock_supabase.table.return_value = mock_query

        orchestrator = EleInOrchestrator(supabase=self.mock_supabase)
        lease_revoked = MagicMock()
        lease_revoked.is_set.return_value = False

        def assert_lease_active(active_verify: bool = False):
            if active_verify:
                res = self.mock_supabase.table("campaign_execution_states").select().eq().limit().execute()
                row = res.data[0]
                if row.get("status") != "running":
                    raise LeaseRevokedError(f"Operator changed state status to '{row.get('status')}'")

        executor = EleInNodeExecutor(
            self.mock_worker,
            supabase=self.mock_supabase,
            workspace_id=self.workspace_id,
            campaign_id=self.campaign_id
        )

        data = {
            "_lease_check_fn": assert_lease_active,
            "message": "Operator pause test",
            "_skip_limit_check": True
        }

        result = executor.execute("send_message", data, "https://linkedin.com/in/test-ghost")

        self.assertEqual(result.get("status"), "lease_revoked")
        self.assertIn("Operator changed state status to 'paused'", result.get("error", ""))
        self.mock_worker.send_message.assert_not_called()

    def test_process_lead_does_not_burn_retry_attempts_on_lease_revocation(self):
        """Layer 2: When lease is revoked, process_lead returns early without calling mark_error."""
        # Ensure campaigns query returns ACTIVE so it proceeds to execution
        mock_camp = MagicMock()
        mock_camp.execute.return_value = MagicMock(data=[{"status": "ACTIVE"}])
        mock_lead_stat = MagicMock()
        mock_lead_stat.execute.return_value = MagicMock(data=[{"status": "pending"}])
        mock_msg_stat = MagicMock()
        mock_msg_stat.execute.return_value = MagicMock(data=[])

        def table_dispatch(name):
            t = MagicMock()
            if name == "campaigns":
                t.select.return_value.eq.return_value = mock_camp
            elif name == "leads":
                t.select.return_value.eq.return_value = mock_lead_stat
            elif name == "messages":
                t.select.return_value.eq.return_value.or_.return_value.limit.return_value = mock_msg_stat
            return t
        self.mock_supabase.table.side_effect = table_dispatch

        orchestrator = EleInOrchestrator(supabase=self.mock_supabase)

        state = {
            "id": self.state_id,
            "workspace_id": self.workspace_id,
            "campaign_id": self.campaign_id,
            "opportunity_id": "opp_e01",
            "enrollment_id": "enr_e01",
            "current_node_id": "node_1",
            "nodes": [{"id": "node_1", "type": "send_message", "config": {"message": "hi"}}],
            "edges": [],
            "attempts": 1,
            "max_attempts": 5,
        }

        with patch.object(orchestrator, "execute_node_action") as mock_exec:
            mock_exec.return_value = {
                "status": "lease_revoked",
                "error": "Lease revoked by another worker",
                "reason": "lease_revoked"
            }
            with patch.object(orchestrator, "mark_error") as mock_mark:
                with patch.object(orchestrator, "update_state") as mock_update:
                    orchestrator.process_lead(state, self.lease_token_1)

                    # Verify mark_error was NOT called (no retry attempts burned)
                    mock_mark.assert_not_called()
                    # Verify state was NOT clobbered
                    mock_update.assert_not_called()


if __name__ == "__main__":
    unittest.main()
