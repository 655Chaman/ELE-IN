import unittest
from unittest.mock import MagicMock, patch, call
from datetime import datetime, timezone, timedelta

from campaigns.backend.routers.elein import (
    _pause_lead_execution_core,
    pause_campaign,
    pause_all_campaigns
)
from campaigns.backend.services.elein_orchestrator import EleInOrchestrator


class TestFlawEng04OperatorPauseOverwrittenByWorker(unittest.TestCase):
    """
    Sovereign Paranoia Crucible for Flaw ENG-04:
    Operator Campaign Pause Overwritten by In-Flight Finishing Worker.

    Verifies the Three-Layer Logic Architecture:
      - Layer 0: Foundational mechanics of lead, campaign, and panic pausing,
                 immediate lease invalidation, and campaign/lead pause pre-flight checks.
      - Layer 1: Environmental Failure Analysis: Race condition defense where an in-flight
                 finishing worker attempts to advance or re-queue an already-paused lead,
                 halting state transitions and clearing dangling leases fail-closed.
      - Layer 2: Human Paranoia: Strict zero-outreach guarantees when an operator
                 triggers a pause, preventing any touchpoint delivery across all channels.
    """

    def setUp(self):
        self.mock_supabase = MagicMock()
        self.workspace_id = "ws-paranoia-test-01"
        self.campaign_id = "camp-paranoia-test-01"
        self.lead_id = "lead-paranoia-test-01"
        self.enrollment_id = "enr-paranoia-test-01"
        self.state_id = "state-paranoia-test-01"
        self.lease_token = "lease-token-uuid-1234"

    # =========================================================================
    # LAYER 0: The Foundational Layer (Core Mechanics & State Assertions)
    # =========================================================================

    def test_layer0_pause_lead_execution_includes_running_and_clears_lease(self):
        """
        Verify _pause_lead_execution_core includes 'running' and 'processing' states,
        and sets status='paused', lease_token=None, lease_expires_at=None, next_run_at=None.
        """
        mock_ces = MagicMock()
        mock_enr = MagicMock()
        mock_ob = MagicMock()

        mock_enr.select.return_value.eq.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": self.enrollment_id}]
        )
        mock_ces.update.return_value.in_.return_value.in_.return_value.execute.return_value = MagicMock(
            data=[{"id": self.state_id}]
        )

        mock_client = MagicMock()
        mock_client.table.side_effect = lambda t: {
            "campaign_enrollments": mock_enr,
            "campaign_execution_states": mock_ces,
            "outbox_events": mock_ob
        }.get(t, MagicMock())

        res = _pause_lead_execution_core(
            lead_id=self.lead_id,
            workspace_id=self.workspace_id,
            client=mock_client,
            status_override="paused",
            campaign_id=self.campaign_id
        )

        self.assertEqual(res.get("status"), "success")
        self.assertEqual(res.get("paused_count"), 1)

        # Inspect the payload passed to update
        mock_ces.update.assert_called_once()
        payload = mock_ces.update.call_args[0][0]
        self.assertEqual(payload.get("status"), "paused")
        self.assertIsNone(payload.get("lease_token"))
        self.assertIsNone(payload.get("lease_expires_at"))
        self.assertIsNone(payload.get("next_run_at"))
        self.assertEqual(payload.get("error_reason"), "Lead execution paused by operator")

        # Inspect the status filter list
        in_calls = mock_ces.update.return_value.in_.return_value.in_.call_args_list
        self.assertTrue(len(in_calls) > 0)
        filtered_statuses = in_calls[0][0][1]
        self.assertIn("running", filtered_statuses)
        self.assertIn("processing", filtered_statuses)
        self.assertIn("pending", filtered_statuses)
        self.assertIn("waiting_for_reply", filtered_statuses)

    def test_layer0_pause_campaign_sets_next_run_at_none(self):
        """
        Verify pause_campaign sets next_run_at=None in addition to clearing lease tokens.
        """
        mock_camps = MagicMock()
        mock_enr = MagicMock()
        mock_ces = MagicMock()
        mock_ob = MagicMock()

        mock_camps.select.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": self.campaign_id, "name": "Alpha Outreach"}]
        )
        mock_enr.select.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": self.enrollment_id}]
        )
        mock_ces.update.return_value.in_.return_value.in_.return_value.execute.return_value = MagicMock(
            data=[{"id": self.state_id}]
        )

        mock_client = MagicMock()
        mock_client.table.side_effect = lambda t: {
            "campaigns": mock_camps,
            "campaign_enrollments": mock_enr,
            "campaign_execution_states": mock_ces,
            "outbox_events": mock_ob
        }.get(t, MagicMock())

        with patch("core.backend.services.credit_service.distributed_workspace_lock") as mock_lock:
            mock_lock.return_value.__enter__.return_value = True
            with patch("campaigns.backend.routers.master_view.invalidate_master_view_cache"):
                res = pause_campaign(
                    campaign_id=self.campaign_id,
                    workspace_id=self.workspace_id,
                    client=mock_client
                )

        self.assertEqual(res.get("status"), "paused")
        mock_ces.update.assert_called_once()
        ces_payload = mock_ces.update.call_args[0][0]
        self.assertEqual(ces_payload.get("status"), "paused")
        self.assertIsNone(ces_payload.get("lease_token"))
        self.assertIsNone(ces_payload.get("lease_expires_at"))
        self.assertIsNone(ces_payload.get("next_run_at"))

    def test_layer0_execute_node_action_halts_when_campaign_paused_by_operator(self):
        """
        Verify execute_node_action halts dispatch when campaign status is 'paused',
        even when status_reason does NOT contain 'CIRCUIT_BREAKER'.
        """
        orchestrator = EleInOrchestrator(supabase=self.mock_supabase)

        # Mock campaign query returning status='paused' with operator reason
        mock_camp_query = MagicMock()
        mock_camp_query.execute.return_value = MagicMock(
            data=[{"status": "paused", "status_reason": "Campaign 'Alpha' paused by operator"}]
        )
        self.mock_supabase.table.return_value.select.return_value.eq.return_value = mock_camp_query

        state = {
            "id": self.state_id,
            "campaign_id": self.campaign_id,
            "opportunity_id": self.lead_id,
            "workspace_id": self.workspace_id
        }

        result = orchestrator.execute_node_action(
            action="send_email",
            data={"subject": "Hello", "body": "Pitch"},
            opportunity_id=self.lead_id,
            account_id="acc-01",
            state=state,
            lease_token=self.lease_token,
            current_node_id="node-email-01"
        )

        self.assertEqual(result.get("status"), "skipped")
        self.assertIn("campaign_paused", result.get("reason", ""))
        self.assertIn("paused by operator", result.get("reason", "").lower())

    def test_layer0_execute_node_action_halts_when_lead_execution_state_paused(self):
        """
        Verify execute_node_action halts dispatch when campaign_execution_states.status is 'paused'.
        """
        orchestrator = EleInOrchestrator(supabase=self.mock_supabase)

        # Campaign is ACTIVE
        mock_camp_res = MagicMock(data=[{"status": "ACTIVE", "status_reason": None}])
        # Lead execution state is paused
        mock_state_res = MagicMock(data=[{"status": "paused"}])

        def table_side_effect(table_name):
            mock_table = MagicMock()
            if table_name == "campaigns":
                mock_table.select.return_value.eq.return_value.execute.return_value = mock_camp_res
            elif table_name == "campaign_execution_states":
                mock_table.select.return_value.eq.return_value.execute.return_value = mock_state_res
            return mock_table

        self.mock_supabase.table.side_effect = table_side_effect

        state = {
            "id": self.state_id,
            "campaign_id": self.campaign_id,
            "opportunity_id": self.lead_id,
            "workspace_id": self.workspace_id
        }

        result = orchestrator.execute_node_action(
            action="connection_request",
            data={"message": "Let's connect"},
            opportunity_id=self.lead_id,
            account_id="acc-01",
            state=state,
            lease_token=self.lease_token,
            current_node_id="node-conn-01"
        )

        self.assertEqual(result.get("status"), "skipped")
        self.assertEqual(result.get("reason"), "lead_paused")

    # =========================================================================
    # LAYER 1: Environmental Failure Analysis (Race Conditions & State Guards)
    # =========================================================================

    def test_layer1_process_lead_sets_paused_state_on_pause_skip_without_requeue(self):
        """
        Verify process_lead transitions state to 'paused' with next_run_at=None
        when action_result status is 'skipped' with a pause reason, never re-queueing to 'pending'.
        """
        orchestrator = EleInOrchestrator(supabase=self.mock_supabase)

        nodes = [{"id": "node-01", "type": "action", "data": {"action": "send_email"}}]
        edges = []
        state = {
            "id": self.state_id,
            "campaign_id": self.campaign_id,
            "opportunity_id": self.lead_id,
            "workspace_id": self.workspace_id,
            "enrollment_id": self.enrollment_id,
            "current_node_id": "node-01",
            "nodes": nodes,
            "edges": edges
        }

        # Campaign check at top of process_lead returns ACTIVE to simulate race
        # where campaign was paused right inside execute_node_action
        mock_camp_table = MagicMock()
        mock_camp_table.select.return_value.eq.return_value.execute.return_value = MagicMock(data=[{"status": "ACTIVE"}])
        self.mock_supabase.table.return_value = mock_camp_table

        with patch.object(orchestrator, "execute_node_action", return_value={"status": "skipped", "reason": "campaign_paused: operator_paused"}), \
             patch.object(orchestrator, "update_state") as mock_update_state:

            orchestrator.process_lead(state, self.lease_token)

            mock_update_state.assert_called_once()
            call_args = mock_update_state.call_args
            # Signature: update_state(state_id, node_id, status, next_run_at, lease_token, ...)
            self.assertEqual(call_args[0][0], self.state_id)
            self.assertEqual(call_args[0][1], "node-01")
            self.assertEqual(call_args[0][2], "paused")
            self.assertIsNone(call_args[0][3])  # next_run_at must be None
            self.assertEqual(call_args[1].get("lease_token"), self.lease_token)
            self.assertIn("Execution paused", call_args[1].get("error_reason", ""))

    def test_layer1_in_flight_finishing_worker_aborts_update_when_state_already_paused(self):
        """
        Verify update_state inspects current DB state and aborts if status is 'paused',
        preventing an in-flight finishing worker from overwriting 'paused' with 'pending'.
        """
        orchestrator = EleInOrchestrator(supabase=self.mock_supabase)

        # Current DB state has been set to 'paused' by an operator click
        mock_ces_query = MagicMock()
        mock_ces_query.execute.return_value = MagicMock(data=[{"status": "paused"}])
        self.mock_supabase.table.return_value.select.return_value.eq.return_value = mock_ces_query

        # Worker attempts to advance state to 'pending'
        next_run = datetime.now(timezone.utc) + timedelta(minutes=5)
        success = orchestrator.update_state(
            state_id=self.state_id,
            node_id="node-02",
            status="pending",
            next_run_at=next_run,
            lease_token=self.lease_token,
            enrollment_id=self.enrollment_id
        )

        self.assertFalse(success)
        # Verify release_lead_claim RPC was NOT executed because update was aborted
        self.mock_supabase.rpc.assert_not_called()

        # Verify dangling lease token cleanup was attempted on the paused row
        ces_cleanup_calls = [
            c for c in self.mock_supabase.table.call_args_list if c[0][0] == "campaign_execution_states"
        ]
        self.assertTrue(len(ces_cleanup_calls) > 0)

    def test_layer1_advance_to_next_node_sets_next_run_none_and_paused_on_inactive_campaign(self):
        """
        Verify advance_to_next_node sets next_status='paused' and run_time=None
        when the campaign is no longer ACTIVE.
        """
        orchestrator = EleInOrchestrator(supabase=self.mock_supabase)

        state = {
            "id": self.state_id,
            "campaign_id": self.campaign_id,
            "opportunity_id": self.lead_id,
            "workspace_id": self.workspace_id,
            "enrollment_id": self.enrollment_id
        }
        nodes = [
            {"id": "node-01", "type": "action"},
            {"id": "node-02", "type": "action"}
        ]

        # Campaign status is PAUSED
        mock_camp_table = MagicMock()
        mock_camp_table.select.return_value.eq.return_value.execute.return_value = MagicMock(data=[{"status": "PAUSED"}])
        # Lead execution state check
        mock_lead_table = MagicMock()
        mock_lead_table.select.return_value.eq.return_value.execute.return_value = MagicMock(data=[{"status": "running"}])

        def table_side_effect(table_name):
            if table_name == "campaigns":
                return mock_camp_table
            elif table_name == "campaign_execution_states":
                return mock_lead_table
            return MagicMock()

        self.mock_supabase.table.side_effect = table_side_effect

        with patch.object(orchestrator, "_validate_and_prepare_hop", return_value=True), \
             patch.object(orchestrator, "update_state", return_value=True) as mock_update_state:

            orchestrator.advance_to_next_node(
                state=state,
                current_node_id="node-01",
                next_node_id="node-02",
                nodes=nodes,
                lease_token=self.lease_token,
                out_vars={}
            )

            mock_update_state.assert_called_once()
            call_args = mock_update_state.call_args
            # Check next_status and next_run_at
            self.assertEqual(call_args[0][2], "paused")
            self.assertIsNone(call_args[0][3])

    def test_layer1_advance_to_next_node_halts_if_lead_state_paused(self):
        """
        Verify advance_to_next_node halts and returns False if the lead execution state
        is already paused by the operator.
        """
        orchestrator = EleInOrchestrator(supabase=self.mock_supabase)

        state = {
            "id": self.state_id,
            "campaign_id": self.campaign_id,
            "opportunity_id": self.lead_id,
            "workspace_id": self.workspace_id,
            "enrollment_id": self.enrollment_id
        }
        nodes = [
            {"id": "node-01", "type": "action"},
            {"id": "node-02", "type": "action"}
        ]

        # Campaign is ACTIVE
        mock_camp_table = MagicMock()
        mock_camp_table.select.return_value.eq.return_value.execute.return_value = MagicMock(data=[{"status": "ACTIVE"}])
        # Lead execution state is paused
        mock_lead_table = MagicMock()
        mock_lead_table.select.return_value.eq.return_value.execute.return_value = MagicMock(data=[{"status": "paused"}])

        def table_side_effect(table_name):
            if table_name == "campaigns":
                return mock_camp_table
            elif table_name == "campaign_execution_states":
                return mock_lead_table
            return MagicMock()

        self.mock_supabase.table.side_effect = table_side_effect

        with patch.object(orchestrator, "_validate_and_prepare_hop", return_value=True), \
             patch.object(orchestrator, "update_state") as mock_update_state:

            advanced = orchestrator.advance_to_next_node(
                state=state,
                current_node_id="node-01",
                next_node_id="node-02",
                nodes=nodes,
                lease_token=self.lease_token,
                out_vars={}
            )

            self.assertFalse(advanced)
            mock_update_state.assert_not_called()

    def test_layer1_update_state_forces_next_run_none_when_status_is_paused(self):
        """
        Verify update_state enforces next_run_at=None whenever status='paused',
        regardless of any future datetime passed by the caller.
        """
        orchestrator = EleInOrchestrator(supabase=self.mock_supabase)

        # Mock release_lead_claim RPC
        mock_rpc = MagicMock()
        mock_rpc.execute.return_value = MagicMock(data=True)
        self.mock_supabase.rpc.return_value = mock_rpc

        future_time = datetime.now(timezone.utc) + timedelta(hours=2)
        success = orchestrator.update_state(
            state_id=self.state_id,
            node_id="node-01",
            status="paused",
            next_run_at=future_time,
            lease_token=self.lease_token
        )

        self.assertTrue(success)
        rpc_payload = self.mock_supabase.rpc.call_args[0][1]
        self.assertEqual(rpc_payload.get("p_next_status"), "paused")
        self.assertIsNone(rpc_payload.get("p_next_run"))

    # =========================================================================
    # LAYER 2: Human Paranoia (Panic Button & Zero-Outreach Guarantees)
    # =========================================================================

    def test_layer2_panic_button_sets_next_run_none_and_cancels_outbox(self):
        """
        Verify pause_all_campaigns (Panic Button) cascades status='paused',
        clears leases, sets next_run_at=None, and cancels all pending outbox events.
        """
        mock_camps = MagicMock()
        mock_enr = MagicMock()
        mock_ces = MagicMock()
        mock_ob = MagicMock()

        mock_camps.select.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": "camp-1", "name": "Campaign 1"}, {"id": "camp-2", "name": "Campaign 2"}]
        )
        mock_enr.select.return_value.in_.return_value.execute.return_value = MagicMock(
            data=[{"id": "enr-1"}, {"id": "enr-2"}]
        )
        mock_ces.update.return_value.in_.return_value.in_.return_value.execute.return_value = MagicMock(
            data=[{"id": "ces-1"}]
        )

        mock_client = MagicMock()
        mock_client.table.side_effect = lambda t: {
            "campaigns": mock_camps,
            "campaign_enrollments": mock_enr,
            "campaign_execution_states": mock_ces,
            "outbox_events": mock_ob
        }.get(t, MagicMock())

        res = pause_all_campaigns(workspace_id=self.workspace_id, client=mock_client)

        self.assertEqual(res.get("status"), "all_paused")
        self.assertEqual(res.get("paused_count"), 2)

        mock_ces.update.assert_called_once()
        ces_payload = mock_ces.update.call_args[0][0]
        self.assertEqual(ces_payload.get("status"), "paused")
        self.assertIsNone(ces_payload.get("lease_token"))
        self.assertIsNone(ces_payload.get("lease_expires_at"))
        self.assertIsNone(ces_payload.get("next_run_at"))

    def test_layer2_zero_outreach_guarantee_when_paused(self):
        """
        Verify that even if 5 in-flight leads attempt execution concurrently,
        when the campaign is paused, ZERO external outreach touches are dispatched
        and all leads return skipped with a pause reason.
        """
        orchestrator = EleInOrchestrator(supabase=self.mock_supabase)

        # Campaign is paused
        mock_camp_query = MagicMock()
        mock_camp_query.execute.return_value = MagicMock(
            data=[{"status": "paused", "status_reason": "Operator paused campaign"}]
        )
        self.mock_supabase.table.return_value.select.return_value.eq.return_value = mock_camp_query

        outbound_actions = ["send_email", "connection_request", "send_message", "send_inmail", "send_webhook"]
        results = []

        for idx, act in enumerate(outbound_actions):
            state = {
                "id": f"state-lead-{idx}",
                "campaign_id": self.campaign_id,
                "opportunity_id": f"lead-{idx}",
                "workspace_id": self.workspace_id
            }
            res = orchestrator.execute_node_action(
                action=act,
                data={"message": f"Touch {idx}"},
                opportunity_id=f"lead-{idx}",
                account_id="acc-01",
                state=state,
                lease_token=f"lease-{idx}",
                current_node_id=f"node-{idx}"
            )
            results.append(res)

        self.assertEqual(len(results), 5)
        for r in results:
            self.assertEqual(r.get("status"), "skipped")
            self.assertIn("campaign_paused", r.get("reason", ""))

        # Verify no leads or opportunities were queried for outreach payloads
        lead_fetch_calls = [
            c for c in self.mock_supabase.table.call_args_list if c[0][0] == "leads"
        ]
        self.assertEqual(len(lead_fetch_calls), 0)


if __name__ == "__main__":
    unittest.main()
