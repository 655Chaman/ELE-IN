"""
test_flaw_o01_outbox_worker_deduplication_and_ghost_outreach.py - Flaw O-01 Test Suite.
Hardening Outbox Queue, Worker Dispatch, and Cascade Cancellation against
Re-Queue Duplication & Ghost Outreach Touch Delivery.
Rigorously verified under the Three-Layer Logic Architecture (Paranoia Framework).
"""

import os
import json
import hashlib
import unittest
from unittest.mock import MagicMock, patch, call
from datetime import datetime, timezone, timedelta
from collections import defaultdict

from inbox.backend.services.outbox_worker import (
    compute_outbox_idempotency_key,
    enqueue_outbox_event,
    _parse_iso_utc,
    claim_outbox_event,
    verify_outbox_lease,
    verify_campaign_and_lead_active_for_outreach,
    check_external_dispatch_receipt,
    record_in_flight_dispatch,
    reap_stuck_outbox_events,
    poll_outbox_once,
    _process_outreach_event,
    is_outreach_event,
    MAX_ATTEMPTS,
)
from campaigns.backend.services.elein_executor import (
    EleInNodeExecutor,
    Branch,
)


class TestFlawO01OutboxWorkerDeduplicationAndGhostOutreach(unittest.TestCase):
    """
    Crucible test suite for Flaw O-01:
    Outbox Worker Re-Queue Duplication & Ghost Outreach Touch Delivery.
    Three-Layer Paranoia Architecture:
    - Layer 0: Foundational Deterministic Idempotency & Atomic CAS Leased Claim
    - Layer 1: Environmental Failure Analysis, In-Flight Markers, Receipt Check & Ghost Touch Prevention
    - Layer 2: Human Paranoia Operator Pause/Delete Cascade Cancellation & Audit Forensics
    """

    def setUp(self):
        self.workspace_id = "ws_o01_test"
        self.campaign_id = "camp_o01_alpha"
        self.enrollment_id = "enr_o01_456"
        self.node_id = "node_email_step_1"
        self.lead_id = "lead_o01_789"
        self.event_id = "evt_o01_001"
        self.worker_id = "worker_alpha_1"
        self.lease_token = "lease_tok_999"

    def _setup_multi_table_mock(self):
        """Helper to create multi-table mock isolating Supabase table queries."""
        tables = defaultdict(MagicMock)
        mock_svc = MagicMock()
        mock_svc.table.side_effect = lambda name: tables[name]
        return mock_svc, tables

    # =========================================================================
    # Layer 0: Foundational Layer (Idempotency Keys & Atomic CAS Claim)
    # =========================================================================

    def test_layer0_strict_deterministic_idempotency_key_generation(self):
        """
        Layer 0: Strict deterministic SHA-256 idempotency key generation.
        idempotency_key = sha256(f"{campaign_id}:{enrollment_id}:{node_id}:{lead_id}")
        """
        key1 = compute_outbox_idempotency_key(
            self.campaign_id, self.enrollment_id, self.node_id, self.lead_id
        )
        expected_raw = f"{self.campaign_id}:{self.enrollment_id}:{self.node_id}:{self.lead_id}"
        expected_hash = hashlib.sha256(expected_raw.encode("utf-8")).hexdigest()

        self.assertEqual(key1, expected_hash)
        self.assertEqual(len(key1), 64)

        # Deterministic stability
        key2 = compute_outbox_idempotency_key(
            self.campaign_id, self.enrollment_id, self.node_id, self.lead_id
        )
        self.assertEqual(key1, key2)

        # Distinct for different nodes or leads (no collision)
        key_diff_node = compute_outbox_idempotency_key(
            self.campaign_id, self.enrollment_id, "node_email_step_2", self.lead_id
        )
        self.assertNotEqual(key1, key_diff_node)

        key_diff_lead = compute_outbox_idempotency_key(
            self.campaign_id, self.enrollment_id, self.node_id, "lead_different_999"
        )
        self.assertNotEqual(key1, key_diff_lead)

    def test_layer0_atomic_cas_event_claim_success(self):
        """
        Layer 0: Atomic CAS event claim transitions status from 'pending' to 'processing'
        with worker_id, lease_token, and lease_expires_at.
        """
        mock_svc, tables = self._setup_multi_table_mock()
        claimed_row = {
            "id": self.event_id,
            "status": "processing",
            "worker_id": self.worker_id,
            "lease_token": self.lease_token,
        }
        tables["outbox_events"].update.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[claimed_row]
        )

        res = claim_outbox_event(
            svc=mock_svc,
            event_id=self.event_id,
            worker_id=self.worker_id,
            lease_token=self.lease_token,
            lease_duration_seconds=300,
            attempts=1,
        )

        self.assertIsNotNone(res)
        self.assertTrue(res["claimed"])
        self.assertEqual(res["worker_id"], self.worker_id)
        self.assertEqual(res["lease_token"], self.lease_token)
        self.assertIn("lease_expires_at", res)

        # Verify exact CAS query parameters
        update_args = tables["outbox_events"].update.call_args[0][0]
        self.assertEqual(update_args["status"], "processing")
        self.assertEqual(update_args["worker_id"], self.worker_id)
        self.assertEqual(update_args["lease_token"], self.lease_token)
        self.assertEqual(update_args["attempts"], 1)

        eq1_call = tables["outbox_events"].update.return_value.eq.call_args[0]
        eq2_call = tables["outbox_events"].update.return_value.eq.return_value.eq.call_args[0]
        self.assertEqual(eq1_call, ("id", self.event_id))
        self.assertEqual(eq2_call, ("status", "pending"))

    def test_layer0_atomic_cas_event_claim_race_condition_prevented(self):
        """
        Layer 0: When another worker concurrently claims the record, CAS update
        returns empty data and claim_outbox_event returns None.
        """
        mock_svc, tables = self._setup_multi_table_mock()
        # CAS update returns empty data because status != 'pending'
        tables["outbox_events"].update.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[]
        )

        res = claim_outbox_event(
            svc=mock_svc,
            event_id=self.event_id,
            worker_id="worker_beta_2",
            lease_token="lease_beta_token",
            attempts=1,
        )

        self.assertIsNone(res)

    def test_layer0_outbox_event_claim_zero_migration_schema_drift_fallback(self):
        """
        Layer 0: If database enum or schema lacks worker_id/lease_token columns,
        claim gracefully falls back to minimal update without throwing.
        """
        mock_svc, tables = self._setup_multi_table_mock()
        # First update with lease columns throws column not found (42703)
        tables["outbox_events"].update.return_value.eq.return_value.eq.return_value.execute.side_effect = [
            Exception('column "worker_id" of relation "outbox_events" does not exist (code 42703)'),
            MagicMock(data=[{"id": self.event_id, "status": "processing"}])
        ]

        res = claim_outbox_event(
            svc=mock_svc,
            event_id=self.event_id,
            worker_id=self.worker_id,
            lease_token=self.lease_token,
            attempts=1,
        )

        self.assertIsNotNone(res)
        self.assertTrue(res["claimed"])
        # Verified fallback occurred
        self.assertEqual(tables["outbox_events"].update.call_count, 2)

    def test_layer0_verify_outbox_lease_validation(self):
        """
        Layer 0: verify_outbox_lease confirms lease_token matches and lease is not expired.
        """
        mock_svc, tables = self._setup_multi_table_mock()
        future_iso = (datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat()
        tables["outbox_events"].select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{
                "status": "processing",
                "lease_token": self.lease_token,
                "lease_expires_at": future_iso
            }]
        )

        self.assertTrue(verify_outbox_lease(mock_svc, self.event_id, self.lease_token))

        # Lease token mismatch
        self.assertFalse(verify_outbox_lease(mock_svc, self.event_id, "wrong_lease_token"))

        # Lease status not processing
        tables["outbox_events"].select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{
                "status": "delivered",
                "lease_token": self.lease_token,
                "lease_expires_at": future_iso
            }]
        )
        self.assertFalse(verify_outbox_lease(mock_svc, self.event_id, self.lease_token))

    # =========================================================================
    # Layer 1: Environmental Failure Analysis (Crash Recovery & Ghost Outreach)
    # =========================================================================

    def test_layer1_in_flight_dispatch_marker_recorded_before_external_http_call(self):
        """
        Layer 1: Before external outreach calls, an in-flight dispatch marker
        is recorded into outbox_events with worker_id, lease_token, and timestamp.
        """
        mock_svc, tables = self._setup_multi_table_mock()
        tables["outbox_events"].update.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": self.event_id}]
        )

        event = {
            "id": self.event_id,
            "payload": {"to_email": "prospect@example.com"}
        }

        ok = record_in_flight_dispatch(mock_svc, event, self.worker_id, self.lease_token)
        self.assertTrue(ok)

        update_payload = tables["outbox_events"].update.call_args[0][0]
        self.assertIn("payload", update_payload)
        payload = update_payload["payload"]
        self.assertTrue(payload.get("in_flight_dispatch"))
        self.assertEqual(payload.get("dispatch_marker"), f"{self.worker_id}:{self.lease_token}")
        self.assertIn("dispatch_started_at", payload)

    def test_layer1_duplicate_outreach_suppressed_when_delivery_receipt_exists_in_payload(self):
        """
        Layer 1: If an outbox event was re-claimed after worker crash/timeout,
        but an external message ID or delivery receipt exists, suppress duplicate dispatch.
        """
        mock_svc, tables = self._setup_multi_table_mock()
        event = {
            "id": self.event_id,
            "workspace_id": self.workspace_id,
            "event_type": "outreach.email",
            "payload": {
                "external_message_id": "sg_msg_987654321",
                "to_email": "prospect@target.com"
            }
        }

        receipt = check_external_dispatch_receipt(mock_svc, event)
        self.assertIsNotNone(receipt)
        self.assertEqual(receipt, "payload:sg_msg_987654321")

    def test_layer1_duplicate_outreach_suppressed_when_delivery_receipt_in_emails_table(self):
        """
        Layer 1: If outbox event lacked receipt in payload, but emails table
        contains a delivered/sent record for client_message_id or outbox_event_id,
        duplicate dispatch is suppressed.
        """
        mock_svc, tables = self._setup_multi_table_mock()
        client_msg_id = "client_msg_12345"
        tables["emails"].select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{"id": "em_uuid_001", "message_id": "resend_msg_abc", "status": "sent"}]
        )

        event = {
            "id": self.event_id,
            "workspace_id": self.workspace_id,
            "event_type": "outreach.email",
            "payload": {
                "client_message_id": client_msg_id,
                "to_email": "prospect@target.com"
            }
        }

        receipt = check_external_dispatch_receipt(mock_svc, event)
        self.assertIsNotNone(receipt)
        self.assertIn("emails:resend_msg_abc", receipt)

    def test_layer1_duplicate_outreach_suppressed_when_message_in_messages_table(self):
        """
        Layer 1: If messages table contains an outbound record for enrollment_id + node_id,
        outreach dispatch is deduplicated.
        """
        mock_svc, tables = self._setup_multi_table_mock()
        tables["messages"].select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{"id": "msg_linkedin_001", "direction": "outbound"}]
        )

        event = {
            "id": self.event_id,
            "workspace_id": self.workspace_id,
            "event_type": "outreach.message",
            "enrollment_id": self.enrollment_id,
            "payload": {
                "node_id": self.node_id,
                "lead_id": self.lead_id
            }
        }

        receipt = check_external_dispatch_receipt(mock_svc, event)
        self.assertIsNotNone(receipt)
        self.assertEqual(receipt, "messages:msg_linkedin_001")

    def test_layer1_reap_stuck_events_marks_delivered_if_external_receipt_found(self):
        """
        Layer 1: When reap_stuck_outbox_events runs on a stuck 'processing' event,
        if an external delivery receipt is confirmed, it marks the event 'delivered'
        and NEVER re-queues it back to 'pending'.
        """
        mock_svc, tables = self._setup_multi_table_mock()
        stuck_event = {
            "id": "stuck_crashed_worker",
            "workspace_id": self.workspace_id,
            "event_type": "outreach.email",
            "attempts": 1,
            "payload": {
                "external_message_id": "msg_sg_already_sent",
                "campaign_id": self.campaign_id
            }
        }
        tables["outbox_events"].select.return_value.eq.return_value.lt.return_value.execute.return_value = MagicMock(
            data=[stuck_event]
        )

        reaped = reap_stuck_outbox_events(mock_svc, stuck_timeout_minutes=10)
        self.assertEqual(reaped, 1)

        # Verified status transitioned to 'delivered', NOT 'pending'
        update_args = tables["outbox_events"].update.call_args[0][0]
        self.assertEqual(update_args["status"], "delivered")
        self.assertIn("external delivery receipt confirmed", update_args["last_error"])

    def test_layer1_ghost_touch_prevented_when_campaign_paused(self):
        """
        Layer 1: Ghost Touch Prevention. If parent campaign was PAUSED by operator,
        verify_campaign_and_lead_active_for_outreach halts dispatch and marks outbox event cancelled.
        """
        mock_svc, tables = self._setup_multi_table_mock()
        # Campaign is PAUSED
        tables["campaigns"].select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{"id": self.campaign_id, "status": "PAUSED", "name": "Q4 Outreach"}]
        )

        event = {
            "id": self.event_id,
            "workspace_id": self.workspace_id,
            "event_type": "outreach.email",
            "campaign_id": self.campaign_id,
            "payload": {"campaign_id": self.campaign_id}
        }

        is_active, reason = verify_campaign_and_lead_active_for_outreach(mock_svc, event)
        self.assertFalse(is_active)
        self.assertIn("not ACTIVE", reason)
        self.assertIn("PAUSED", reason)

    def test_layer1_ghost_touch_prevented_when_campaign_deleted_or_missing(self):
        """
        Layer 1: Ghost Touch Prevention. If parent campaign does not exist in DB,
        verify_campaign_and_lead_active_for_outreach cancels outreach touch immediately.
        """
        mock_svc, tables = self._setup_multi_table_mock()
        tables["campaigns"].select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[]
        )

        event = {
            "id": self.event_id,
            "workspace_id": self.workspace_id,
            "event_type": "outreach.email",
            "campaign_id": "deleted_campaign_999",
            "payload": {"campaign_id": "deleted_campaign_999"}
        }

        is_active, reason = verify_campaign_and_lead_active_for_outreach(mock_svc, event)
        self.assertFalse(is_active)
        self.assertIn("not found", reason)

    def test_layer1_ghost_touch_prevented_when_lead_execution_state_paused_or_exited(self):
        """
        Layer 1: Ghost Touch Prevention. If lead execution state is 'paused' or 'exited',
        outreach dispatch is halted.
        """
        mock_svc, tables = self._setup_multi_table_mock()
        # Campaign is ACTIVE
        tables["campaigns"].select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{"id": self.campaign_id, "status": "ACTIVE", "name": "Active Outreach"}]
        )
        # But lead execution state is 'paused'
        tables["campaign_execution_states"].select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{"id": "exec_state_1", "status": "paused"}]
        )

        event = {
            "id": self.event_id,
            "workspace_id": self.workspace_id,
            "event_type": "outreach.email",
            "campaign_id": self.campaign_id,
            "enrollment_id": self.enrollment_id,
            "payload": {
                "campaign_id": self.campaign_id,
                "execution_state_id": "exec_state_1"
            }
        }

        is_active, reason = verify_campaign_and_lead_active_for_outreach(mock_svc, event)
        self.assertFalse(is_active)
        self.assertIn("Lead execution state is paused", reason)

    def test_layer1_reap_stuck_events_cancels_if_campaign_paused_during_worker_crash(self):
        """
        Layer 1: If worker crashed while processing an outreach event, and the operator
        paused the campaign during downtime, reap_stuck_outbox_events cancels the event
        instead of re-queuing it back to 'pending'.
        """
        mock_svc, tables = self._setup_multi_table_mock()
        stuck_event = {
            "id": "stuck_during_crash",
            "workspace_id": self.workspace_id,
            "event_type": "outreach.email",
            "campaign_id": self.campaign_id,
            "attempts": 1,
            "payload": {
                "campaign_id": self.campaign_id,
                "to_email": "prospect@target.com"
            }
        }
        tables["outbox_events"].select.return_value.eq.return_value.lt.return_value.execute.return_value = MagicMock(
            data=[stuck_event]
        )
        # Campaign is PAUSED
        tables["campaigns"].select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{"id": self.campaign_id, "status": "PAUSED"}]
        )

        reaped = reap_stuck_outbox_events(mock_svc, stuck_timeout_minutes=10)
        self.assertEqual(reaped, 1)

        # Verified status transitioned to 'cancelled'
        update_args = tables["outbox_events"].update.call_args[0][0]
        self.assertEqual(update_args["status"], "cancelled")
        self.assertIn("Reaped event cancelled", update_args["last_error"])

    def test_layer1_poll_outbox_cancels_ghost_touch_without_calling_external_esp(self):
        """
        Layer 1: End-to-end poll_outbox_once: outreach event with paused campaign
        is immediately cancelled without invoking email dispatch.
        """
        mock_svc, tables = self._setup_multi_table_mock()
        event_row = {
            "id": "evt_ghost_1",
            "workspace_id": self.workspace_id,
            "event_type": "outreach.email",
            "campaign_id": self.campaign_id,
            "attempts": 0,
            "payload": {
                "campaign_id": self.campaign_id,
                "to_email": "prospect@ghost.com"
            }
        }
        # Outbox pending select returns the event
        tables["outbox_events"].select.return_value.eq.return_value.or_.return_value.order.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[event_row]
        )
        # Claim succeeds
        tables["outbox_events"].update.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": "evt_ghost_1", "status": "processing"}]
        )
        # Campaign is PAUSED
        tables["campaigns"].select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{"id": self.campaign_id, "status": "PAUSED"}]
        )

        with patch("inbox.backend.services.outbox_worker.get_service_client", return_value=mock_svc):
            with patch("inbox.backend.services.email_service.send_outbound_email") as mock_esp:
                processed = poll_outbox_once()

        self.assertEqual(processed, 0)
        # External ESP must NEVER be called
        mock_esp.assert_not_called()

        # Outbox event must be updated to 'cancelled'
        update_calls = tables["outbox_events"].update.call_args_list
        cancelled_call = update_calls[-1][0][0]
        self.assertEqual(cancelled_call["status"], "cancelled")
        self.assertIn("not ACTIVE", cancelled_call["last_error"])

    def test_layer1_executor_send_email_ghost_touch_guard(self):
        """
        Layer 1: EleInNodeExecutor.handle_send_email halts outreach if parent campaign is PAUSED.
        """
        mock_svc, tables = self._setup_multi_table_mock()
        # Campaign is PAUSED
        tables["campaigns"].select.return_value.eq.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{"id": self.campaign_id, "status": "PAUSED"}]
        )

        executor = EleInNodeExecutor(
            worker=MagicMock(),
            supabase=mock_svc,
            workspace_id=self.workspace_id,
            campaign_id=self.campaign_id,
        )

        data = {
            "_campaign_id": self.campaign_id,
            "to_email": "prospect@acme.com",
            "subject": "Intro",
            "body": "Hello",
        }

        res = executor.handle_send_email(data, "https://linkedin.com/in/test-prospect")
        self.assertEqual(res["status"], "cancelled")
        self.assertEqual(res["reason"], "campaign_not_active")
        self.assertEqual(res["branch"], Branch.FAILED.value)

    # =========================================================================
    # Layer 2: Human Paranoia (Operator Action Cascades & Audit Logging)
    # =========================================================================

    def test_layer2_pause_campaign_cancels_all_outbox_events(self):
        """
        Layer 2: Operator pauses campaign via pause_campaign endpoint.
        Immediately cancels all pending and processing outbox events linked to that campaign.
        """
        mock_svc, tables = self._setup_multi_table_mock()
        tables["campaigns"].select.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": self.campaign_id, "name": "Q4 Inbound"}]
        )
        tables["campaign_enrollments"].select.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": self.enrollment_id}]
        )

        from campaigns.backend.routers.elein import pause_campaign

        with patch("core.backend.services.credit_service.distributed_workspace_lock") as mock_lock:
            mock_lock.return_value.__enter__.return_value = MagicMock()
            res = pause_campaign(
                campaign_id=self.campaign_id,
                workspace_id=self.workspace_id,
                client=mock_svc,
            )

        self.assertEqual(res["status"], "paused")

        # Verify outbox_events update calls for cancellation
        outbox_update_calls = tables["outbox_events"].update.call_args_list
        self.assertTrue(len(outbox_update_calls) >= 1)

        first_outbox_update = outbox_update_calls[0][0][0]
        self.assertEqual(first_outbox_update["status"], "cancelled")
        self.assertIn("paused by operator", first_outbox_update["last_error"])

    def test_layer2_pause_all_campaigns_panic_button_cancels_outbox_events(self):
        """
        Layer 2: Operator clicks Panic Button (pause_all_campaigns).
        Immediately cancels all pending and processing outbox events in the workspace.
        """
        mock_svc, tables = self._setup_multi_table_mock()
        tables["campaigns"].select.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": self.campaign_id, "name": "Live Campaign"}]
        )
        tables["campaign_enrollments"].select.return_value.in_.return_value.execute.return_value = MagicMock(
            data=[{"id": self.enrollment_id}]
        )

        from campaigns.backend.routers.elein import pause_all_campaigns

        res = pause_all_campaigns(
            workspace_id=self.workspace_id,
            client=mock_svc,
        )

        self.assertEqual(res["status"], "all_paused")
        self.assertEqual(res["paused_count"], 1)

        # Verify outbox_events was updated to 'cancelled'
        outbox_updates = tables["outbox_events"].update.call_args_list
        self.assertTrue(len(outbox_updates) >= 1)
        update_dict = outbox_updates[-1][0][0]
        self.assertEqual(update_dict["status"], "cancelled")
        self.assertIn("Panic Button", update_dict["last_error"])

    def test_layer2_delete_campaign_cancels_all_outbox_events(self):
        """
        Layer 2: Operator deletes campaign via delete_campaign endpoint.
        Cancels all pending and processing outbox events linked to that campaign.
        """
        mock_svc, tables = self._setup_multi_table_mock()
        tables["campaigns"].select.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": self.campaign_id, "name": "Old Campaign", "status": "DRAFT"}]
        )
        tables["campaign_enrollments"].select.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": self.enrollment_id, "lead_id": self.lead_id}]
        )

        from campaigns.backend.routers.elein import delete_campaign

        with patch("core.backend.services.credit_service.distributed_workspace_lock") as mock_lock:
            mock_lock.return_value.__enter__.return_value = MagicMock()
            res = delete_campaign(
                campaign_id=self.campaign_id,
                force=True,
                workspace_id=self.workspace_id,
                client=mock_svc,
            )

        self.assertEqual(res["status"], "deleted")

        # Verify outbox_events update calls for cancellation
        outbox_updates = tables["outbox_events"].update.call_args_list
        self.assertTrue(len(outbox_updates) >= 1)
        found_cancellation = any(
            call_item[0][0].get("status") == "cancelled"
            and "deleted by operator" in str(call_item[0][0].get("last_error", ""))
            for call_item in outbox_updates
        )
        self.assertTrue(found_cancellation)

    def test_layer2_pause_lead_execution_cancels_lead_outbox_events(self):
        """
        Layer 2: Operator pauses an individual lead execution.
        Immediately cancels all pending/processing outbox events for that lead's enrollments.
        """
        mock_svc, tables = self._setup_multi_table_mock()
        tables["campaign_enrollments"].select.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": self.enrollment_id}]
        )
        tables["campaign_execution_states"].update.return_value.in_.return_value.in_.return_value.execute.return_value = MagicMock(
            data=[{"id": "exec_1", "status": "paused"}]
        )

        from campaigns.backend.routers.elein import pause_lead_execution

        res = pause_lead_execution(
            lead_id=self.lead_id,
            workspace_id=self.workspace_id,
            client=mock_svc,
        )

        self.assertEqual(res["status"], "success")

        # Verify outbox_events update was called for this lead's enrollment
        outbox_updates = tables["outbox_events"].update.call_args_list
        self.assertTrue(len(outbox_updates) >= 1)
        self.assertEqual(outbox_updates[0][0][0]["status"], "cancelled")
        self.assertIn("Lead execution paused", outbox_updates[0][0][0]["last_error"])

    def test_layer2_email_service_send_outbound_email_deduplication(self):
        """
        Layer 2: send_outbound_email in email_service returns deduplicated result
        if email was already recorded with status='sent' for match_id.
        """
        mock_svc, tables = self._setup_multi_table_mock()
        tables["emails"].select.return_value.eq.return_value.eq.return_value.in_.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{"id": "em_prior_1", "message_id": "sg_prior_1", "status": "sent"}]
        )

        from inbox.backend.services.email_service import send_outbound_email

        with patch("inbox.backend.services.email_service.get_service_client", return_value=mock_svc):
            with patch("urllib.request.urlopen") as mock_http:
                res = send_outbound_email(
                    match_id="match_123",
                    to_email="prospect@target.com",
                    subject="Test Subject",
                    html_body="<p>Test</p>",
                    workspace_id=self.workspace_id,
                )

        self.assertTrue(res["success"])
        self.assertTrue(res.get("deduplicated"))
        self.assertEqual(res["email_id"], "em_prior_1")
        # External HTTP request must not be fired
        mock_http.assert_not_called()


    def test_layer0_enqueue_outbox_event_computes_deterministic_idempotency_key(self):
        """
        Layer 0: enqueue_outbox_event computes sha256(campaign_id:enrollment_id:node_id:lead_id)
        when idempotency_key is omitted, and prevents duplicate insertions.
        """
        mock_svc, tables = self._setup_multi_table_mock()
        expected_key = compute_outbox_idempotency_key(
            self.campaign_id, self.enrollment_id, self.node_id, self.lead_id
        )
        # First query: no existing record with this key
        tables["outbox_events"].select.return_value.eq.return_value.eq.return_value.in_.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[]
        )
        tables["outbox_events"].insert.return_value.execute.return_value = MagicMock(
            data=[{"id": "evt_new_1", "idempotency_key": expected_key}]
        )

        res = enqueue_outbox_event(
            svc=mock_svc,
            workspace_id=self.workspace_id,
            event_type="outreach.email",
            payload={"to_email": "prospect@acme.com"},
            campaign_id=self.campaign_id,
            enrollment_id=self.enrollment_id,
            node_id=self.node_id,
            lead_id=self.lead_id,
        )

        self.assertIsNotNone(res)
        self.assertEqual(res["id"], "evt_new_1")
        inserted_row = tables["outbox_events"].insert.call_args[0][0]
        self.assertEqual(inserted_row["idempotency_key"], expected_key)
        self.assertEqual(inserted_row["campaign_id"], self.campaign_id)
        self.assertEqual(inserted_row["status"], "pending")

        # Second enqueue: existing record found, returns deduplicated existing record without inserting
        tables["outbox_events"].select.return_value.eq.return_value.eq.return_value.in_.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{"id": "evt_new_1", "idempotency_key": expected_key, "status": "pending"}]
        )
        tables["outbox_events"].insert.reset_mock()

        res2 = enqueue_outbox_event(
            svc=mock_svc,
            workspace_id=self.workspace_id,
            event_type="outreach.email",
            payload={"to_email": "prospect@acme.com"},
            campaign_id=self.campaign_id,
            enrollment_id=self.enrollment_id,
            node_id=self.node_id,
            lead_id=self.lead_id,
        )
        self.assertEqual(res2["id"], "evt_new_1")
        tables["outbox_events"].insert.assert_not_called()

    def test_layer0_verify_outbox_lease_rejects_expired_iso_z_timestamp(self):
        """
        Layer 0: verify_outbox_lease parses ISO-8601 timestamps ending in 'Z' (PostgreSQL standard)
        in Python 3.9 without crashing, and strictly rejects an expired lease.
        """
        mock_svc, tables = self._setup_multi_table_mock()
        # Expired lease with Z suffix
        expired_z_ts = "2020-01-01T00:00:00Z"
        tables["outbox_events"].select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{
                "status": "processing",
                "lease_token": self.lease_token,
                "lease_expires_at": expired_z_ts,
            }]
        )

        is_valid = verify_outbox_lease(mock_svc, self.event_id, self.lease_token)
        # Must strictly be False, never True
        self.assertFalse(is_valid)

        # Valid future lease with Z suffix
        future_z_ts = (datetime.now(timezone.utc) + timedelta(minutes=5)).strftime("%Y-%m-%dT%H:%M:%SZ")
        tables["outbox_events"].select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{
                "status": "processing",
                "lease_token": self.lease_token,
                "lease_expires_at": future_z_ts,
            }]
        )
        is_valid_future = verify_outbox_lease(mock_svc, self.event_id, self.lease_token)
        self.assertTrue(is_valid_future)

    def test_layer1_check_external_dispatch_receipt_finds_email_by_match_id(self):
        """
        Layer 1: If outbox event lacked receipt in payload, but emails table
        contains a sent/delivered record with match_id matching the event ID or match_id,
        check_external_dispatch_receipt returns the receipt to prevent duplicate sends.
        """
        mock_svc, tables = self._setup_multi_table_mock()
        event = {
            "id": self.event_id,
            "workspace_id": self.workspace_id,
            "event_type": "outreach.email",
            "payload": {
                "match_id": f"match_{self.event_id}",
                "to_email": "prospect@target.com",
            }
        }
        tables["emails"].select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{"id": "email_rec_99", "message_id": "sg_msg_match_99", "status": "sent"}]
        )

        receipt = check_external_dispatch_receipt(mock_svc, event)
        self.assertIsNotNone(receipt)
        self.assertIn("emails:sg_msg_match_99", receipt)

    def test_layer1_check_external_dispatch_receipt_schema_drift_resilience(self):
        """
        Layer 1: If outbox_event_id column does not exist on emails or messages table (PostgreSQL 42703),
        isolated try blocks ensure the receipt check gracefully continues checking client_message_id,
        enrollment_id, and node_id without throwing or halting.
        """
        mock_svc, tables = self._setup_multi_table_mock()
        # First two queries (match_id and outbox_event_id) throw column missing (code 42703)
        tables["emails"].select.return_value.eq.return_value.limit.return_value.execute.side_effect = [
            Exception('column "match_id" does not exist (code 42703)'),
            Exception('column "outbox_event_id" of relation "emails" does not exist (code 42703)'),
        ]
        # Third query (workspace_id + client_message_id) succeeds
        tables["emails"].select.return_value.eq.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{"id": "em_drift_1", "message_id": "sg_drift_msg", "status": "sent"}]
        )

        event = {
            "id": self.event_id,
            "workspace_id": self.workspace_id,
            "event_type": "outreach.email",
            "payload": {
                "client_message_id": "client_msg_drift_99",
                "to_email": "prospect@drift.com",
            }
        }

        receipt = check_external_dispatch_receipt(mock_svc, event)
        self.assertIsNotNone(receipt)
        self.assertIn("emails:sg_drift_msg", receipt)

    def test_layer1_verify_campaign_resolves_from_enrollment_when_omitted(self):
        """
        Layer 1: If campaign_id is not directly in the payload, but enrollment_id is present,
        verify_campaign_and_lead_active_for_outreach queries campaign_enrollments to resolve
        the parent campaign and verifies its ACTIVE status.
        """
        mock_svc, tables = self._setup_multi_table_mock()
        # Enrollment resolves to campaign_id
        tables["campaign_enrollments"].select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{"campaign_id": self.campaign_id, "lead_id": self.lead_id}]
        )
        # Parent campaign is PAUSED
        tables["campaigns"].select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{"id": self.campaign_id, "status": "PAUSED"}]
        )

        event = {
            "id": self.event_id,
            "workspace_id": self.workspace_id,
            "event_type": "outreach.email",
            "enrollment_id": self.enrollment_id,
            "payload": {"to_email": "prospect@test.com"}
        }

        is_active, reason = verify_campaign_and_lead_active_for_outreach(mock_svc, event)
        self.assertFalse(is_active)
        self.assertIn("not ACTIVE", reason)
        self.assertIn("PAUSED", reason)

    def test_layer1_verify_campaign_cancels_if_execution_state_deleted(self):
        """
        Layer 1: If execution_state_id is passed, but the row was deleted from
        campaign_execution_states (e.g. via campaign deletion cascade), cancel outreach.
        """
        mock_svc, tables = self._setup_multi_table_mock()
        # Campaign is ACTIVE
        tables["campaigns"].select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{"id": self.campaign_id, "status": "ACTIVE"}]
        )
        # But execution state query returns empty list (deleted record)
        tables["campaign_execution_states"].select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[]
        )

        event = {
            "id": self.event_id,
            "workspace_id": self.workspace_id,
            "event_type": "outreach.email",
            "campaign_id": self.campaign_id,
            "payload": {
                "campaign_id": self.campaign_id,
                "execution_state_id": "deleted_exec_state_123"
            }
        }

        is_active, reason = verify_campaign_and_lead_active_for_outreach(mock_svc, event)
        self.assertFalse(is_active)
        self.assertIn("deleted", reason)

    def test_layer1_reap_stuck_outbox_events_selects_all_columns_and_cancels_paused(self):
        """
        Layer 1: reap_stuck_outbox_events queries complete event metadata via select('*')
        so ev has event_type and campaign_id populated, successfully identifying paused campaigns
        and cancelling stuck events.
        """
        mock_svc, tables = self._setup_multi_table_mock()
        stuck_event = {
            "id": "stuck_worker_ev",
            "workspace_id": self.workspace_id,
            "event_type": "outreach.email",
            "campaign_id": self.campaign_id,
            "attempts": 1,
            "payload": {"campaign_id": self.campaign_id, "to_email": "prospect@target.com"}
        }
        tables["outbox_events"].select.return_value.eq.return_value.lt.return_value.execute.return_value = MagicMock(
            data=[stuck_event]
        )
        tables["campaigns"].select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{"id": self.campaign_id, "status": "PAUSED"}]
        )

        reaped = reap_stuck_outbox_events(mock_svc, stuck_timeout_minutes=15)
        self.assertEqual(reaped, 1)

        # Verify select was called with '*'
        select_arg = tables["outbox_events"].select.call_args[0][0]
        self.assertEqual(select_arg, "*")

        # Verify event was cancelled
        update_args = tables["outbox_events"].update.call_args[0][0]
        self.assertEqual(update_args["status"], "cancelled")
        self.assertIn("Reaped event cancelled", update_args["last_error"])

    def test_layer1_poll_outbox_routes_any_outreach_event_type(self):
        """
        Layer 1: poll_outbox_once uses is_outreach_event to route any outreach type
        (e.g. outreach.linkedin) to _process_outreach_event, preventing NotImplementedError suspension.
        """
        mock_svc, tables = self._setup_multi_table_mock()
        event_row = {
            "id": "evt_linkedin_outreach",
            "workspace_id": self.workspace_id,
            "event_type": "outreach.linkedin",
            "campaign_id": self.campaign_id,
            "attempts": 0,
            "payload": {
                "campaign_id": self.campaign_id,
                "profile_url": "https://linkedin.com/in/prospect-ceo",
                "action": "send_message",
            }
        }
        tables["outbox_events"].select.return_value.eq.return_value.or_.return_value.order.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[event_row]
        )
        tables["outbox_events"].update.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": "evt_linkedin_outreach", "status": "processing"}]
        )
        tables["campaigns"].select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{"id": self.campaign_id, "status": "ACTIVE"}]
        )

        with patch("inbox.backend.services.outbox_worker.get_service_client", return_value=mock_svc):
            with patch("inbox.backend.services.outbox_worker._process_outreach_event", return_value=True) as mock_outreach:
                processed = poll_outbox_once()

        self.assertEqual(processed, 1)
        mock_outreach.assert_called_once()

    def test_layer1_process_outreach_event_aborts_if_lease_revoked_pre_flight(self):
        """
        Layer 1: _process_outreach_event verifies lease before dispatching external HTTP send.
        If lease is revoked or campaign cancelled mid-flight, external send is aborted.
        """
        mock_svc, tables = self._setup_multi_table_mock()
        event = {
            "id": self.event_id,
            "workspace_id": self.workspace_id,
            "event_type": "outreach.email",
            "campaign_id": self.campaign_id,
            "worker_id": self.worker_id,
            "lease_token": self.lease_token,
            "payload": {
                "campaign_id": self.campaign_id,
                "to_email": "prospect@revoked.com",
            }
        }

        # Lease verification returns False (lease revoked or status changed to cancelled)
        tables["outbox_events"].select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{"status": "cancelled", "lease_token": "different_token"}]
        )

        with patch("inbox.backend.services.email_service.send_outbound_email") as mock_esp:
            res = _process_outreach_event(event, mock_svc)

        self.assertFalse(res)
        mock_esp.assert_not_called()

    def test_layer2_pause_campaign_cancels_nested_payload_outbox_events(self):
        """
        Layer 2: pause_campaign cancels outbox events with direct campaign_id,
        top-level payload->>campaign_id, and nested payload->payload->>campaign_id.
        """
        mock_svc, tables = self._setup_multi_table_mock()
        tables["campaigns"].select.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": self.campaign_id, "name": "Nested Campaign"}]
        )
        tables["campaign_enrollments"].select.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[]
        )

        from campaigns.backend.routers.elein import pause_campaign

        with patch("core.backend.services.credit_service.distributed_workspace_lock") as mock_lock:
            mock_lock.return_value.__enter__.return_value = MagicMock()
            res = pause_campaign(
                campaign_id=self.campaign_id,
                workspace_id=self.workspace_id,
                client=mock_svc,
            )

        self.assertEqual(res["status"], "paused")

        # Verify filter calls on outbox_events table
        outbox_table = tables["outbox_events"]
        filter_calls = outbox_table.update.return_value.eq.return_value.in_.return_value.filter.call_args_list
        filter_paths = [c[0][0] for c in filter_calls]
        self.assertIn("payload->>campaign_id", filter_paths)
        self.assertIn("payload->payload->>campaign_id", filter_paths)


if __name__ == "__main__":
    unittest.main()
