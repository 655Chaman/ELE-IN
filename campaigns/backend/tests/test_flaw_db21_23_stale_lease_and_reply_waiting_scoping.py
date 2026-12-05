"""
Test Crucible for Issue #31: Flaws DB-21 & DB-23
Stale Lease Recovery Status Blindness & Unscoped Waiting Leads Manipulation.

Three-Layer Logic Architecture (Paranoia Framework):
- Layer 0: Foundational Layer
  - Verify sweep_stale_leases targets only ('running', 'processing') statuses.
  - Verify atomic CAS prevents resurrecting completed/exited/paused states.
  - Verify requeue_waiting_for_reply_leads transitions only waiting_for_reply states.
- Layer 1: Environmental Failure Analysis
  - Verify cross-tenant isolation in sweep_stale_leases and requeue_waiting_for_reply_leads.
  - Verify cross-tenant lead message collision defense (identical lead IDs in different workspaces).
  - Verify poison-pill breaker with outbox audit event emission and workspace scoping.
  - Verify race conditions where worker completes in-flight during sweep are handled cleanly.
- Layer 2: Human Paranoia
  - Verify operator-paused campaigns are not accidentally re-queued.
  - Verify organic historic pre-campaign messages do not falsely trigger reply advancement.
  - Verify inbound webhook meeting booked cancellation is strictly tenant-scoped.
"""

import os
import unittest
from datetime import datetime, timezone, timedelta
from unittest.mock import MagicMock, AsyncMock, patch, call

from campaigns.backend.services.elein_orchestrator import EleInOrchestrator


class MockTable:
    def __init__(self, name="table"):
        self.name = name
        self.select_builder = MagicMock()
        self.update_builder = MagicMock()
        self.insert_builder = MagicMock()
        self.delete_builder = MagicMock()

        for b in [self.select_builder, self.update_builder, self.insert_builder, self.delete_builder]:
            b.select.return_value = b
            b.update.return_value = b
            b.insert.return_value = b
            b.delete.return_value = b
            b.eq.return_value = b
            b.neq.return_value = b
            b.in_.return_value = b
            b.or_.return_value = b
            b.lt.return_value = b
            b.gt.return_value = b
            b.ilike.return_value = b
            b.limit.return_value = b
            b.order.return_value = b
            b.execute.return_value = MagicMock(data=[], count=0)

    def select(self, *args, **kwargs):
        self.select_builder.select(*args, **kwargs)
        return self.select_builder

    def update(self, *args, **kwargs):
        self.update_builder.update(*args, **kwargs)
        return self.update_builder

    def insert(self, *args, **kwargs):
        self.insert_builder.insert(*args, **kwargs)
        return self.insert_builder

    def delete(self, *args, **kwargs):
        self.delete_builder.delete(*args, **kwargs)
        return self.delete_builder


class TestFlawDB21DB23StaleLeaseAndReplyWaitingScoping(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.mock_supabase = MagicMock()
        self.workspace_id = "ws_test_tenant_a"
        self.other_workspace_id = "ws_test_tenant_b"
        self.orchestrator = EleInOrchestrator(supabase=self.mock_supabase)

        self.tables = {
            "campaign_execution_states": MockTable("campaign_execution_states"),
            "campaign_enrollments": MockTable("campaign_enrollments"),
            "campaigns": MockTable("campaigns"),
            "messages": MockTable("messages"),
            "outbox_events": MockTable("outbox_events"),
            "leads": MockTable("leads"),
            "workspaces": MockTable("workspaces"),
        }

        def table_router(name):
            if name not in self.tables:
                self.tables[name] = MockTable(name)
            return self.tables[name]

        self.mock_supabase.table.side_effect = table_router

    # =========================================================================
    # LAYER 0: FOUNDATIONAL LAYER TESTS
    # =========================================================================

    def test_layer0_sweep_stale_leases_atomic_cas_status_guard(self):
        """Layer 0: sweep_stale_leases updates must strictly guard status in ('running', 'processing')."""
        now_dt = datetime.now(timezone.utc)
        stuck_state = {
            "id": "state_running_1",
            "workspace_id": self.workspace_id,
            "campaign_id": "camp_1",
            "enrollment_id": "enr_1",
            "current_node_id": "node_touch_1",
            "attempts": 0,
            "max_attempts": 3,
            "lease_token": "lease_abc",
            "lease_expires_at": (now_dt - timedelta(minutes=10)).isoformat(),
            "updated_at": (now_dt - timedelta(minutes=10)).isoformat()
        }

        ces_table = self.tables["campaign_execution_states"]
        ces_table.select_builder.execute.return_value = MagicMock(data=[stuck_state])
        ces_table.update_builder.execute.return_value = MagicMock(data=[{"id": "state_running_1"}])

        stats = self.orchestrator.sweep_stale_leases(max_attempts=3, stale_minutes=5)

        self.assertEqual(stats["scanned"], 1)
        self.assertEqual(stats["recovered"], 1)
        self.assertEqual(stats["quarantined"], 0)

        # Verify update was guarded by id, lease_token, status in ('running', 'processing')
        ces_table.update_builder.eq.assert_has_calls([
            call("id", "state_running_1"),
            call("lease_token", "lease_abc")
        ], any_order=True)
        ces_table.update_builder.in_.assert_called_with("status", ["running", "processing"])

    def test_layer0_requeue_waiting_for_reply_on_valid_inbound_message(self):
        """Layer 0: requeue_waiting_for_reply_leads re-queues when message arrived after entering waiting state."""
        now_dt = datetime.now(timezone.utc)
        state_updated_dt = now_dt - timedelta(hours=2)

        waiting_state = {
            "id": "state_wait_1",
            "enrollment_id": "enr_1",
            "workspace_id": self.workspace_id,
            "campaign_id": "camp_1",
            "current_node_id": "node_wait_reply",
            "variables": {},
            "updated_at": state_updated_dt.isoformat(),
            "next_run_at": (now_dt + timedelta(hours=70)).isoformat()
        }

        inbound_msg_dt = state_updated_dt + timedelta(minutes=15)

        self.tables["campaign_execution_states"].select_builder.execute.return_value = MagicMock(data=[waiting_state])
        self.tables["campaign_execution_states"].update_builder.execute.return_value = MagicMock(data=[{"id": "state_wait_1"}])

        self.tables["campaign_enrollments"].select_builder.execute.return_value = MagicMock(
            data=[{"id": "enr_1", "lead_id": "lead_1", "enrolled_at": (now_dt - timedelta(days=2)).isoformat(), "campaign_id": "camp_1", "workspace_id": self.workspace_id}]
        )
        self.tables["campaigns"].select_builder.execute.return_value = MagicMock(
            data=[{"id": "camp_1", "workspace_id": self.workspace_id, "status": "ACTIVE"}]
        )
        self.tables["messages"].select_builder.execute.return_value = MagicMock(
            data=[{"lead_id": "lead_1", "created_at": inbound_msg_dt.isoformat(), "workspace_id": self.workspace_id}]
        )

        requeued = self.orchestrator.requeue_waiting_for_reply_leads()
        self.assertEqual(requeued, ["state_wait_1"])

    def test_layer0_requeue_waiting_for_reply_on_timeout_expiration(self):
        """Layer 0: requeue_waiting_for_reply_leads re-queues when timeout deadline has passed."""
        now_dt = datetime.now(timezone.utc)
        expired_deadline = now_dt - timedelta(minutes=5)

        waiting_state = {
            "id": "state_wait_timeout",
            "enrollment_id": "enr_timeout",
            "workspace_id": self.workspace_id,
            "campaign_id": "camp_1",
            "current_node_id": "node_wait_timeout",
            "variables": {},
            "updated_at": (now_dt - timedelta(days=3)).isoformat(),
            "next_run_at": expired_deadline.isoformat()
        }

        self.tables["campaign_execution_states"].select_builder.execute.return_value = MagicMock(data=[waiting_state])
        self.tables["campaign_execution_states"].update_builder.execute.return_value = MagicMock(data=[{"id": "state_wait_timeout"}])

        self.tables["campaign_enrollments"].select_builder.execute.return_value = MagicMock(
            data=[{"id": "enr_timeout", "lead_id": "lead_2", "enrolled_at": (now_dt - timedelta(days=4)).isoformat(), "campaign_id": "camp_1", "workspace_id": self.workspace_id}]
        )
        self.tables["campaigns"].select_builder.execute.return_value = MagicMock(
            data=[{"id": "camp_1", "workspace_id": self.workspace_id, "status": "ACTIVE"}]
        )
        self.tables["messages"].select_builder.execute.return_value = MagicMock(data=[])

        requeued = self.orchestrator.requeue_waiting_for_reply_leads()
        self.assertEqual(requeued, ["state_wait_timeout"])

    # =========================================================================
    # LAYER 1: ENVIRONMENTAL FAILURE ANALYSIS & CROSS-TENANT ISOLATION
    # =========================================================================

    def test_layer1_sweep_stale_leases_workspace_scoping(self):
        """Layer 1: When workspace_id is provided, sweep_stale_leases queries and updates are tenant-scoped."""
        now_dt = datetime.now(timezone.utc)
        stuck_state = {
            "id": "state_scoped_1",
            "workspace_id": self.workspace_id,
            "campaign_id": "camp_scoped",
            "enrollment_id": "enr_scoped",
            "current_node_id": "node_scoped",
            "attempts": 1,
            "max_attempts": 5,
            "lease_token": "lease_scoped",
            "lease_expires_at": (now_dt - timedelta(minutes=10)).isoformat(),
            "updated_at": (now_dt - timedelta(minutes=10)).isoformat()
        }

        ces_table = self.tables["campaign_execution_states"]
        ces_table.select_builder.execute.return_value = MagicMock(data=[stuck_state])
        ces_table.update_builder.execute.return_value = MagicMock(data=[{"id": "state_scoped_1"}])

        stats = self.orchestrator.sweep_stale_leases(workspace_id=self.workspace_id)

        self.assertEqual(stats["scanned"], 1)
        self.assertEqual(stats["recovered"], 1)

        # Verify select was scoped by workspace_id
        ces_table.select_builder.eq.assert_called_with("workspace_id", self.workspace_id)
        ces_table.update_builder.eq.assert_has_calls([
            call("workspace_id", self.workspace_id)
        ], any_order=True)

    def test_layer1_requeue_waiting_for_reply_prevents_cross_tenant_message_leakage(self):
        """Layer 1: Inbound message in Tenant B must never trigger reply advance for same lead_id in Tenant A."""
        now_dt = datetime.now(timezone.utc)
        state_updated_dt = now_dt - timedelta(hours=2)

        # Tenant A has a lead with id 'lead_colliding_id'
        waiting_state_a = {
            "id": "state_tenant_a",
            "enrollment_id": "enr_tenant_a",
            "workspace_id": self.workspace_id,
            "campaign_id": "camp_tenant_a",
            "current_node_id": "node_wait",
            "variables": {},
            "updated_at": state_updated_dt.isoformat(),
            "next_run_at": (now_dt + timedelta(hours=48)).isoformat()
        }

        # Tenant B has the message, NOT Tenant A!
        inbound_msg_b = {
            "lead_id": "lead_colliding_id",
            "created_at": (state_updated_dt + timedelta(minutes=30)).isoformat(),
            "workspace_id": self.other_workspace_id  # BELONGS TO TENANT B!
        }

        self.tables["campaign_execution_states"].select_builder.execute.return_value = MagicMock(data=[waiting_state_a])
        self.tables["campaign_enrollments"].select_builder.execute.return_value = MagicMock(
            data=[{"id": "enr_tenant_a", "lead_id": "lead_colliding_id", "enrolled_at": (now_dt - timedelta(days=1)).isoformat(), "campaign_id": "camp_tenant_a", "workspace_id": self.workspace_id}]
        )
        self.tables["campaigns"].select_builder.execute.return_value = MagicMock(
            data=[{"id": "camp_tenant_a", "workspace_id": self.workspace_id, "status": "ACTIVE"}]
        )
        self.tables["messages"].select_builder.execute.return_value = MagicMock(data=[inbound_msg_b])

        # Re-queue runs fleet-wide
        requeued = self.orchestrator.requeue_waiting_for_reply_leads()

        # State A must NOT be requeued because the message belongs to Tenant B!
        self.assertEqual(requeued, [])

    def test_layer1_requeue_waiting_for_reply_cross_tenant_enrollment_mismatch(self):
        """Layer 1: If execution state workspace does not match enrollment workspace, skip execution state."""
        now_dt = datetime.now(timezone.utc)

        waiting_state = {
            "id": "state_spoofed",
            "enrollment_id": "enr_legit",
            "workspace_id": self.workspace_id,
            "campaign_id": "camp_a",
            "current_node_id": "node_wait",
            "variables": {},
            "updated_at": (now_dt - timedelta(hours=5)).isoformat(),
            "next_run_at": (now_dt - timedelta(hours=1)).isoformat()  # Expired
        }

        self.tables["campaign_execution_states"].select_builder.execute.return_value = MagicMock(data=[waiting_state])
        # Enrollment belongs to a different workspace!
        self.tables["campaign_enrollments"].select_builder.execute.return_value = MagicMock(
            data=[{"id": "enr_legit", "lead_id": "lead_x", "campaign_id": "camp_a", "workspace_id": self.other_workspace_id}]
        )

        requeued = self.orchestrator.requeue_waiting_for_reply_leads()
        self.assertEqual(requeued, [])

    def test_layer1_poison_pill_circuit_breaker_quarantine_with_audit(self):
        """Layer 1 & 2: Poison-pill breaker quarantines stuck state and emits audit event with workspace_id."""
        now_dt = datetime.now(timezone.utc)
        poison_state = {
            "id": "state_poison_1",
            "workspace_id": self.workspace_id,
            "campaign_id": "camp_poison",
            "enrollment_id": "enr_poison",
            "current_node_id": "node_flaky",
            "attempts": 4,
            "max_attempts": 5,
            "lease_token": "lease_poison",
            "lease_expires_at": (now_dt - timedelta(minutes=10)).isoformat(),
            "updated_at": (now_dt - timedelta(minutes=10)).isoformat()
        }

        ces_table = self.tables["campaign_execution_states"]
        ces_table.select_builder.execute.return_value = MagicMock(data=[poison_state])
        ces_table.update_builder.execute.return_value = MagicMock(data=[{"id": "state_poison_1"}])

        outbox_table = self.tables["outbox_events"]
        outbox_table.insert_builder.execute.return_value = MagicMock(data=[{"id": "outbox_1"}])

        stats = self.orchestrator.sweep_stale_leases(max_attempts=5, stale_minutes=5)

        self.assertEqual(stats["scanned"], 1)
        self.assertEqual(stats["recovered"], 0)
        self.assertEqual(stats["quarantined"], 1)

        # Verify state update marked as error with attempts = 5
        args, _ = ces_table.update_builder.update.call_args
        self.assertEqual(args[0]["status"], "error")
        self.assertEqual(args[0]["attempts"], 5)
        self.assertIn("exceeded max lease attempts", args[0]["error_reason"])
        self.assertIsNone(args[0]["lease_token"])
        self.assertIsNone(args[0]["lease_expires_at"])

        # Verify audit event was emitted to outbox_events with workspace_id
        outbox_table.insert_builder.insert.assert_called_once()
        inserted_payload = outbox_table.insert_builder.insert.call_args[0][0]
        self.assertEqual(inserted_payload["workspace_id"], self.workspace_id)
        self.assertEqual(inserted_payload["event_type"], "campaign.lease_poison_pill_quarantined")
        self.assertEqual(inserted_payload["payload"]["execution_state_id"], "state_poison_1")

    # =========================================================================
    # LAYER 2: HUMAN PARANOIA & OPERATOR SAFETY
    # =========================================================================

    def test_layer2_requeue_waiting_for_reply_skips_paused_campaigns(self):
        """Layer 2: Leads in waiting_for_reply must never be re-queued if their campaign is PAUSED."""
        now_dt = datetime.now(timezone.utc)
        state_updated_dt = now_dt - timedelta(hours=2)

        waiting_state = {
            "id": "state_paused_camp",
            "enrollment_id": "enr_paused",
            "workspace_id": self.workspace_id,
            "campaign_id": "camp_paused",
            "current_node_id": "node_wait",
            "variables": {},
            "updated_at": state_updated_dt.isoformat(),
            "next_run_at": (now_dt - timedelta(hours=1)).isoformat()  # Expired
        }

        self.tables["campaign_execution_states"].select_builder.execute.return_value = MagicMock(data=[waiting_state])
        self.tables["campaign_enrollments"].select_builder.execute.return_value = MagicMock(
            data=[{"id": "enr_paused", "lead_id": "lead_p", "enrolled_at": (now_dt - timedelta(days=2)).isoformat(), "campaign_id": "camp_paused", "workspace_id": self.workspace_id}]
        )
        # Campaign is PAUSED, so active_camps will be empty!
        self.tables["campaigns"].select_builder.execute.return_value = MagicMock(data=[])
        self.tables["messages"].select_builder.execute.return_value = MagicMock(data=[])

        requeued = self.orchestrator.requeue_waiting_for_reply_leads()
        self.assertEqual(requeued, [])

    def test_layer2_pre_campaign_historic_messages_do_not_falsely_requeue(self):
        """Layer 2: Historic messages sent prior to node updated_at must NOT trigger reply advancement."""
        now_dt = datetime.now(timezone.utc)
        node_entered_dt = now_dt - timedelta(hours=3)

        waiting_state = {
            "id": "state_historic",
            "enrollment_id": "enr_historic",
            "workspace_id": self.workspace_id,
            "campaign_id": "camp_active",
            "current_node_id": "node_wait_reply",
            "variables": {},
            "updated_at": node_entered_dt.isoformat(),
            "next_run_at": (now_dt + timedelta(hours=60)).isoformat()
        }

        # Message arrived 2 weeks BEFORE this node was reached!
        historic_msg_dt = node_entered_dt - timedelta(days=14)

        self.tables["campaign_execution_states"].select_builder.execute.return_value = MagicMock(data=[waiting_state])
        self.tables["campaign_enrollments"].select_builder.execute.return_value = MagicMock(
            data=[{"id": "enr_historic", "lead_id": "lead_hist", "enrolled_at": (node_entered_dt - timedelta(days=15)).isoformat(), "campaign_id": "camp_active", "workspace_id": self.workspace_id}]
        )
        self.tables["campaigns"].select_builder.execute.return_value = MagicMock(
            data=[{"id": "camp_active", "workspace_id": self.workspace_id, "status": "ACTIVE"}]
        )
        self.tables["messages"].select_builder.execute.return_value = MagicMock(
            data=[{"lead_id": "lead_hist", "created_at": historic_msg_dt.isoformat(), "workspace_id": self.workspace_id}]
        )

        requeued = self.orchestrator.requeue_waiting_for_reply_leads()
        self.assertEqual(requeued, [])

    async def test_layer2_inbound_meeting_booked_halt_scoped_to_workspace(self):
        """Layer 2: Inbound webhook meeting booked halts in-flight states strictly within the workspace."""
        from campaigns.backend.routers.inbound_webhooks import calendar_booking_webhook

        mock_req = MagicMock()
        mock_req.headers = {"content-type": "application/json", "user-agent": "Calendly-Webhook"}
        mock_req.json = AsyncMock(return_value={
            "event": "invitee.created",
            "payload": {"email": "prospect_booked@example.com"}
        })

        self.tables["workspaces"].select_builder.execute.return_value = MagicMock(data=[{
            "id": self.workspace_id,
            "status": "active"
        }])

        self.tables["leads"].select_builder.execute.return_value = MagicMock(data=[{
            "id": "lead_booked_1",
            "metadata": {"tags": ["outreach_active"]}
        }])

        self.tables["campaign_enrollments"].select_builder.execute.return_value = MagicMock(data=[
            {"id": "enr_booked_1"}
        ])

        ces_table = self.tables["campaign_execution_states"]

        with patch("campaigns.backend.routers.inbound_webhooks.get_service_client", return_value=self.mock_supabase), \
             patch("integrations.backend.services.elein_crm_service.unsubscribe_from_smartlead"), \
             patch("integrations.backend.services.elein_crm_service.unsubscribe_from_instantly"), \
             patch("integrations.backend.services.webhook_service.emit_webhook_event"):
            res = await calendar_booking_webhook(self.workspace_id, mock_req)

        self.assertEqual(res["status"], "success")
        self.assertEqual(res["lead_id"], "lead_booked_1")

        # Verify campaign_execution_states update was scoped by workspace_id
        ces_table.update_builder.eq.assert_called_with("workspace_id", self.workspace_id)
        ces_table.update_builder.in_.assert_has_calls([
            call("enrollment_id", ["enr_booked_1"]),
            call("status", ["pending", "waiting_for_reply", "running", "awaiting_approval"])
        ], any_order=True)


if __name__ == "__main__":
    unittest.main()
