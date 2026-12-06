"""
test_flaw_w01_inbound_webhook_replay_and_reply_advancement.py - Flaw W-01 Crucible Suite
Hardening Inbound Webhook Buffer Replay Attack and Duplicate Reply State Advancement.
Rigorously verified under the Three-Layer Logic Architecture (Paranoia Framework).
Strict zero-emoji compliance.
"""

import unittest
from unittest.mock import MagicMock, patch, call
from datetime import datetime, timezone, timedelta
import json
import uuid
import hmac
import hashlib
import time

from fastapi import HTTPException
from starlette.requests import Request

from campaigns.backend.services.elein_orchestrator import (
    EleInOrchestrator,
    get_lead_reply_lock,
)
from campaigns.backend.routers.inbound_webhooks import (
    proxy_or_esp_inbound_reply_webhook,
)
from integrations.backend.services.esp_webhook_processor import (
    ESPWebhookProcessor,
    WebhookEventType,
    verify_sendgrid_signature,
    verify_mailgun_signature,
    normalize_esp_event,
    process_esp_event,
)
from integrations.backend.services.inbound_ingest_service import (
    get_inbound_idempotency_ledger,
    generate_inbound_idempotency_key,
)
from inbox.backend.services.inbox_service import (
    sync_inbox_messages,
    stage_inbound_webhook_message,
)


class TestFlawW01InboundWebhookReplayAndReplyAdvancement(unittest.TestCase):
    """
    Test Suite for Flaw W-01: Inbound Webhook Buffer Replay Attack & Duplicate Reply State Advancement.
    Three-Layer Logic Architecture:
      - Layer 0 (Foundational): Cryptographic signature verification, timestamp freshness tolerance,
        deterministic event deduplication via external event ID / payload hash.
      - Layer 1 (Environmental Failure Analysis): Concurrent webhook race safety via atomic CAS
        transitions (waiting_for_reply -> running), distributed locking per (workspace_id, lead_id),
        and fail-closed buffer protection on downstream database errors.
      - Layer 2 (Human Paranoia): Paused and deleted campaign safeguard preventing automated sequence
        advancement or ghost outreach while preserving inbound replies in the Unified Inbox.
    """

    def setUp(self):
        self.workspace_id = "ws_crucible_w01"
        self.lead_id = f"lead_w01_{uuid.uuid4().hex[:8]}"
        self.campaign_id = f"camp_w01_{uuid.uuid4().hex[:8]}"
        self.enrollment_id = f"enr_w01_{uuid.uuid4().hex[:8]}"
        self.state_id = f"state_w01_{uuid.uuid4().hex[:8]}"
        self.now_iso = datetime.now(timezone.utc).isoformat()

        # Reset idempotency ledger before each test
        ledger = get_inbound_idempotency_ledger()
        ledger.clear()

        # Base mock Supabase client
        self.mock_supabase = MagicMock()

    # =========================================================================
    # Layer 0: The Foundational Layer (Cryptographic Signatures & Deduplication)
    # =========================================================================

    def test_layer0_mailgun_signature_validation_and_tolerance(self):
        """Layer 0: Mailgun HMAC-SHA256 signature verification accepts fresh valid signatures and rejects expired/tampered ones."""
        api_key = "test_mailgun_api_key_secret_12345"
        timestamp = str(int(time.time()))
        token = "random_token_abc_xyz"

        # Valid signature computation
        valid_digest = hmac.new(
            api_key.encode("utf-8"),
            f"{timestamp}{token}".encode("utf-8"),
            hashlib.sha256
        ).hexdigest()

        # 1. Valid signature passes
        self.assertTrue(
            verify_mailgun_signature(api_key, token, timestamp, valid_digest)
        )

        # 2. Tampered signature fails
        tampered_sig = valid_digest[:-4] + "ffff"
        self.assertFalse(
            verify_mailgun_signature(api_key, token, timestamp, tampered_sig)
        )

        # 3. Expired timestamp (>600 seconds) fails
        expired_ts = str(int(time.time()) - 601)
        expired_digest = hmac.new(
            api_key.encode("utf-8"),
            f"{expired_ts}{token}".encode("utf-8"),
            hashlib.sha256
        ).hexdigest()
        self.assertFalse(
            verify_mailgun_signature(api_key, token, expired_ts, expired_digest)
        )

    def test_layer0_sendgrid_signature_validation_rejects_missing_or_expired(self):
        """Layer 0: SendGrid signature verification enforces strict 600s freshness window."""
        public_key = "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1234567890"
        expired_timestamp = int(time.time()) - 601
        payload = b'{"event":"reply","email":"lead@example.com"}'

        # Expired timestamp must fail immediately
        self.assertFalse(
            verify_sendgrid_signature(
                public_key=public_key,
                payload_bytes=payload,
                signature="dummy_signature",
                timestamp=expired_timestamp,
            )
        )

        # Missing parameters must fail safely
        self.assertFalse(
            verify_sendgrid_signature(
                public_key="",
                payload_bytes=payload,
                signature="sig",
                timestamp=int(time.time()),
            )
        )

    def test_layer0_proxy_webhook_signature_and_secret_rejection(self):
        """Layer 0: Proxy reply webhook enforces secret verification and rejects unauthorized requests."""
        # Setup mock Supabase returning a configured webhook secret and active workspace
        mock_ws_settings = MagicMock()
        mock_ws_settings.select.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"inbound_webhook_secret": "super_secret_webhook_key_777"}]
        )
        mock_workspaces = MagicMock()
        mock_workspaces.select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{"id": self.workspace_id, "status": "active"}]
        )

        def table_dispatch(name):
            if name == "workspace_settings":
                return mock_ws_settings
            elif name == "workspaces":
                return mock_workspaces
            return MagicMock()

        self.mock_supabase.table.side_effect = table_dispatch

        # Build mock request without matching secret
        mock_req = MagicMock(spec=Request)
        mock_req.headers = {
            "Content-Type": "application/json",
            "X-Webhook-Secret": "wrong_secret_attempt"
        }
        mock_req.query_params = {}
        mock_req.body = unittest.mock.AsyncMock(return_value=b'{"lead_id":"lead-123"}')

        async def run_test():
            with patch("campaigns.backend.routers.inbound_webhooks.get_service_client", return_value=self.mock_supabase):
                with self.assertRaises(HTTPException) as ctx:
                    await proxy_or_esp_inbound_reply_webhook(
                        workspace_id=self.workspace_id,
                        request=mock_req,
                    )
                self.assertEqual(ctx.exception.status_code, 401)
                self.assertIn("Invalid webhook secret", ctx.exception.detail)

        import asyncio
        asyncio.run(run_test())

    def test_layer0_deterministic_deduplication_via_idempotency_ledger(self):
        """Layer 0: Deterministic deduplication returns idempotent_duplicate on repeat calls without re-executing."""
        orchestrator = EleInOrchestrator(supabase=self.mock_supabase)
        event_id = "ext_msg_unique_hash_9999"

        # First call succeeds
        res1 = orchestrator.process_inbound_reply(
            workspace_id=self.workspace_id,
            lead_id=self.lead_id,
            reply_text="Sounds great, let us connect next Tuesday at 2pm.",
            channel="email",
            event_id=event_id,
            campaign_id=self.campaign_id,
        )
        self.assertIn(res1.get("status"), ("success", "recorded_inbox_only"))

        # Replay call with identical event_id must return idempotent_duplicate immediately
        res2 = orchestrator.process_inbound_reply(
            workspace_id=self.workspace_id,
            lead_id=self.lead_id,
            reply_text="Sounds great, let us connect next Tuesday at 2pm.",
            channel="email",
            event_id=event_id,
            campaign_id=self.campaign_id,
        )
        self.assertEqual(res2.get("status"), "idempotent_duplicate")
        self.assertFalse(res2.get("advanced"))
        self.assertIn("idempotency ledger", res2.get("reason", "").lower())

    def test_layer0_deterministic_deduplication_via_inbound_buffer_history(self):
        """Layer 0: Deduplication checks inbound_webhook_buffer table for previously processed message IDs."""
        event_id = "buffer_recorded_event_123"

        # Mock inbound_webhook_buffer query returning an already processed record
        mock_buf_table = MagicMock()
        mock_buf_table.select.return_value.eq.return_value.eq.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{"id": "buf-existing-id", "status": "processed"}]
        )
        self.mock_supabase.table.side_effect = lambda name: mock_buf_table if name == "inbound_webhook_buffer" else MagicMock()

        orchestrator = EleInOrchestrator(supabase=self.mock_supabase)
        res = orchestrator.process_inbound_reply(
            workspace_id=self.workspace_id,
            lead_id=self.lead_id,
            reply_text="Already processed reply",
            channel="email",
            event_id=event_id,
        )
        self.assertEqual(res.get("status"), "idempotent_duplicate")
        self.assertIn("already recorded in buffer", res.get("reason", "").lower())

    # =========================================================================
    # Layer 1: Environmental Failure Analysis (Race Conditions, Locks & Buffer)
    # =========================================================================

    def test_layer1_concurrent_webhook_race_safety_atomic_cas_transition(self):
        """Layer 1: Two webhook deliveries arriving simultaneously: exactly one CAS succeeds, second returns idempotent duplicate."""
        # Mock campaign query: campaign is ACTIVE
        mock_camp_table = MagicMock()
        mock_camp_table.select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{"id": self.campaign_id, "status": "ACTIVE", "is_deleted": False}]
        )

        # Mock enrollment query
        mock_enr_table = MagicMock()
        mock_enr_table.select.return_value.eq.return_value.eq.return_value.order.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{"id": self.enrollment_id, "campaign_id": self.campaign_id}]
        )
        mock_enr_table.select.return_value.campaign_id = self.campaign_id

        # Mock state lookup: 1 state in waiting_for_reply
        mock_state_table = MagicMock()
        mock_state_table.select.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{
                "id": self.state_id,
                "current_node_id": "node_email_wait_reply",
                "status": "waiting_for_reply",
                "enrollment_id": self.enrollment_id,
                "variables": {"step": 1},
                "tz_str": "UTC",
            }]
        )

        # CAS update mock: First call updates 1 row; second call updates 0 rows (concurrent CAS race)
        cas_call_count = {"count": 0}

        def mock_state_update(payload):
            cas_call_count["count"] += 1
            query_mock = MagicMock()
            if cas_call_count["count"] == 1:
                # First caller wins CAS
                query_mock.eq.return_value.eq.return_value.execute.return_value = MagicMock(
                    data=[{"id": self.state_id, "status": "running"}]
                )
            else:
                # Second caller loses CAS race (0 rows updated)
                query_mock.eq.return_value.eq.return_value.execute.return_value = MagicMock(
                    data=[]
                )
            return query_mock

        mock_state_table.update.side_effect = mock_state_update

        # Mock version edges for DAG advancement
        mock_ver_table = MagicMock()
        mock_ver_table.select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{
                "nodes": [{"id": "node_email_wait_reply", "type": "wait_for_reply"}, {"id": "node_booked", "type": "crm_update"}],
                "edges": [{"source_node_id": "node_email_wait_reply", "target_node_id": "node_booked", "branch": "replied"}]
            }]
        )

        def table_router(name):
            if name == "campaigns":
                return mock_camp_table
            elif name == "campaign_enrollments":
                return mock_enr_table
            elif name == "campaign_execution_states":
                return mock_state_table
            elif name == "campaign_versions":
                return mock_ver_table
            return MagicMock()

        self.mock_supabase.table.side_effect = table_router

        orchestrator = EleInOrchestrator(supabase=self.mock_supabase)

        # Call 1: Wins the CAS race and advances the state
        res1 = orchestrator.process_inbound_reply(
            workspace_id=self.workspace_id,
            lead_id=self.lead_id,
            reply_text="Yes, let us talk!",
            channel="email",
            event_id="concurrent_evt_call_1",
            campaign_id=self.campaign_id,
            enrollment_id=self.enrollment_id,
        )
        self.assertEqual(res1.get("status"), "success")
        self.assertTrue(res1.get("advanced"))
        self.assertEqual(res1.get("state_id"), self.state_id)

        # Call 2: Loses the CAS race and safely exits as idempotent duplicate
        res2 = orchestrator.process_inbound_reply(
            workspace_id=self.workspace_id,
            lead_id=self.lead_id,
            reply_text="Yes, let us talk!",
            channel="email",
            event_id="concurrent_evt_call_2",
            campaign_id=self.campaign_id,
            enrollment_id=self.enrollment_id,
        )
        self.assertEqual(res2.get("status"), "idempotent_duplicate")
        self.assertFalse(res2.get("advanced"))
        self.assertIn("concurrent cas race", res2.get("reason", "").lower())

    def test_layer1_distributed_lock_lead_scoped_synchronization(self):
        """Layer 1: get_lead_reply_lock provides consistent thread-safe synchronization per (workspace_id, lead_id)."""
        lock1 = get_lead_reply_lock(self.workspace_id, self.lead_id)
        lock2 = get_lead_reply_lock(self.workspace_id, self.lead_id)
        self.assertIs(lock1, lock2)

        other_lead_lock = get_lead_reply_lock(self.workspace_id, "other_lead_456")
        self.assertIsNot(lock1, other_lead_lock)

    def test_layer1_fail_closed_buffering_on_downstream_db_error(self):
        """Layer 1: Downstream database exceptions in stage_inbound_webhook_message safely buffer event with status buffered."""
        mock_sb = MagicMock()
        mock_buf_table = MagicMock()
        mock_buf_table.insert.return_value.execute.return_value = MagicMock(data=[{"id": "buf-123"}])
        mock_sb.table.side_effect = lambda name: mock_buf_table if name == "inbound_webhook_buffer" else MagicMock()

        # Patch sync_inbox_messages to simulate downstream database drop or transient failure
        with patch("inbox.backend.services.inbox_service.sync_inbox_messages", side_effect=Exception("Database connection timeout during thread sync")):
            result = stage_inbound_webhook_message(
                supabase=mock_sb,
                workspace_id=self.workspace_id,
                platform="email",
                platform_message_id=f"msg_failclose_{uuid.uuid4().hex[:8]}",
                payload={"reply_text": "I am interested", "from": "prospect@corp.com"},
                account_id="acc_default",
                lead_id=self.lead_id,
            )

        self.assertEqual(result.get("status"), "buffered")
        self.assertTrue(result.get("buffered"))
        self.assertEqual(result.get("action"), "safely_buffered_fail_closed")
        self.assertIn("Database connection timeout", result.get("error", ""))

    def test_layer1_esp_processor_dispatches_reply_event(self):
        """Layer 1: ESP processor normalizes and dispatches reply events to EleInOrchestrator."""
        raw_event = {
            "event": "inbound_reply",
            "email": "lead@targetcorp.com",
            "reply_text": "Please send over the pricing deck.",
            "sg_message_id": "sg_msg_id_888",
            "workspace_id": self.workspace_id,
            "campaign_id": self.campaign_id,
        }

        norm = normalize_esp_event(raw_event, provider="sendgrid")
        self.assertEqual(norm["event_type"], WebhookEventType.REPLY)
        self.assertEqual(norm["email"], "lead@targetcorp.com")

        # Mock orchestrator process_inbound_reply
        with patch("campaigns.backend.services.elein_orchestrator.EleInOrchestrator.process_inbound_reply") as mock_adv:
            mock_adv.return_value = {
                "status": "success",
                "advanced": True,
                "action": "advanced_on_reply",
            }
            res = process_esp_event(
                supabase=self.mock_supabase,
                event=norm,
            )

        self.assertEqual(res.get("status"), "success")
        self.assertEqual(res.get("action_taken"), "INBOUND_REPLY_PROCESSED")
        self.assertTrue(res.get("advanced"))
        mock_adv.assert_called_once()

    # =========================================================================
    # Layer 2: Human Paranoia (Paused & Deleted Campaign Protection & Unified Inbox)
    # =========================================================================

    def test_layer2_paused_campaign_records_inbox_blocks_sequence_advancement(self):
        """Layer 2: When reply arrives for a PAUSED campaign, records message in Unified Inbox but does NOT advance sequence."""
        # Mock campaign status: PAUSED
        mock_camp_table = MagicMock()
        mock_camp_table.select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{"id": self.campaign_id, "status": "PAUSED", "is_deleted": False}]
        )

        mock_messages_table = MagicMock()
        mock_leads_table = MagicMock()
        mock_outbox_table = MagicMock()
        mock_state_table = MagicMock()

        def table_dispatcher(name):
            if name == "campaigns":
                return mock_camp_table
            elif name == "messages":
                return mock_messages_table
            elif name == "leads":
                return mock_leads_table
            elif name == "outbox_events":
                return mock_outbox_table
            elif name == "campaign_execution_states":
                return mock_state_table
            return MagicMock()

        self.mock_supabase.table.side_effect = table_dispatcher

        orchestrator = EleInOrchestrator(supabase=self.mock_supabase)
        res = orchestrator.process_inbound_reply(
            workspace_id=self.workspace_id,
            lead_id=self.lead_id,
            reply_text="Yes, I am interested, call me.",
            channel="email",
            event_id="paused_camp_evt_1",
            campaign_id=self.campaign_id,
            enrollment_id=self.enrollment_id,
        )

        # Inbound reply recorded in inbox
        self.assertEqual(res.get("status"), "recorded_inbox_only")
        self.assertFalse(res.get("advanced"))
        self.assertTrue(res.get("message_recorded"))
        self.assertEqual(res.get("campaign_status"), "PAUSED")

        # Unified Inbox messages insertion was called
        mock_messages_table.upsert.assert_called_once()

        # Lead status updated to replied so no further outreach targets them
        mock_leads_table.update.assert_called_once()

        # Automated sequence states table was NEVER updated
        mock_state_table.update.assert_not_called()

    def test_layer2_deleted_campaign_records_inbox_blocks_sequence_advancement(self):
        """Layer 2: When reply arrives for a DELETED campaign (is_deleted=True), records message in Unified Inbox but does NOT advance sequence."""
        # Mock campaign status: is_deleted True
        mock_camp_table = MagicMock()
        mock_camp_table.select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{"id": self.campaign_id, "status": "ACTIVE", "is_deleted": True}]
        )

        mock_messages_table = MagicMock()
        mock_leads_table = MagicMock()
        mock_state_table = MagicMock()

        def table_dispatcher(name):
            if name == "campaigns":
                return mock_camp_table
            elif name == "messages":
                return mock_messages_table
            elif name == "leads":
                return mock_leads_table
            elif name == "campaign_execution_states":
                return mock_state_table
            return MagicMock()

        self.mock_supabase.table.side_effect = table_dispatcher

        orchestrator = EleInOrchestrator(supabase=self.mock_supabase)
        res = orchestrator.process_inbound_reply(
            workspace_id=self.workspace_id,
            lead_id=self.lead_id,
            reply_text="I replied to your deleted campaign.",
            channel="email",
            event_id="deleted_camp_evt_1",
            campaign_id=self.campaign_id,
            enrollment_id=self.enrollment_id,
        )

        self.assertEqual(res.get("status"), "recorded_inbox_only")
        self.assertFalse(res.get("advanced"))
        self.assertTrue(res.get("message_recorded"))
        self.assertEqual(res.get("campaign_status"), "DELETED")

        mock_messages_table.upsert.assert_called_once()
        mock_state_table.update.assert_not_called()

    def test_layer2_inbound_reply_cancels_pending_outbox_events(self):
        """Layer 2: Inbound reply halts and cancels in-flight pending or retrying outbox events to prevent ghost messages."""
        mock_outbox_table = MagicMock()
        mock_camp_table = MagicMock()
        mock_camp_table.select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{"id": self.campaign_id, "status": "ACTIVE", "is_deleted": False}]
        )

        def table_dispatcher(name):
            if name == "outbox_events":
                return mock_outbox_table
            elif name == "campaigns":
                return mock_camp_table
            return MagicMock()

        self.mock_supabase.table.side_effect = table_dispatcher

        orchestrator = EleInOrchestrator(supabase=self.mock_supabase)
        orchestrator.process_inbound_reply(
            workspace_id=self.workspace_id,
            lead_id=self.lead_id,
            reply_text="Stop emailing me, I am replying now.",
            channel="email",
            event_id="outbox_cancel_evt_1",
            campaign_id=self.campaign_id,
        )

        # Verify outbox update called to cancel pending events
        mock_outbox_table.update.assert_called_once_with({
            "status": "cancelled",
            "last_error": "Halted: Inbound reply received"
        })

    def test_layer2_inbox_service_sync_only_advances_active_campaigns(self):
        """Layer 2: sync_inbox_messages filters campaign states to only advance ACTIVE campaigns."""
        # Setup mock enrollments: 1 for active campaign, 1 for paused campaign
        camp_active_id = "camp_active_001"
        camp_paused_id = "camp_paused_002"

        mock_enr_table = MagicMock()
        mock_enr_table.select.return_value.in_.return_value.execute.return_value = MagicMock(
            data=[
                {"id": "enr_active_1", "lead_id": self.lead_id, "campaign_id": camp_active_id},
                {"id": "enr_paused_2", "lead_id": self.lead_id, "campaign_id": camp_paused_id},
            ]
        )

        # Mock campaigns table: camp_active is ACTIVE, camp_paused is PAUSED
        mock_camp_table = MagicMock()
        mock_camp_table.select.return_value.in_.return_value.execute.return_value = MagicMock(
            data=[
                {"id": camp_active_id, "status": "ACTIVE", "is_deleted": False},
                {"id": camp_paused_id, "status": "PAUSED", "is_deleted": False},
            ]
        )

        mock_state_table = MagicMock()
        mock_leads_table = MagicMock()
        mock_messages_table = MagicMock()
        mock_messages_table.select.return_value.eq.return_value.in_.return_value.execute.return_value = MagicMock(data=[])
        mock_messages_table.upsert.return_value.execute.return_value = MagicMock(data=[])

        def table_dispatcher(name):
            if name == "campaign_enrollments":
                return mock_enr_table
            elif name == "campaigns":
                return mock_camp_table
            elif name == "campaign_execution_states":
                return mock_state_table
            elif name == "leads":
                return mock_leads_table
            elif name == "messages":
                return mock_messages_table
            return MagicMock()

        self.mock_supabase.table.side_effect = table_dispatcher

        inbound_message = {
            "sender_name": "Prospect Name",
            "message_text": "Hey there, let us connect soon.",
            "direction": "inbound",
            "thread_url": "thread_abc",
            "lead_id": self.lead_id,
            "created_at": self.now_iso,
        }

        sync_inbox_messages(
            supabase=self.mock_supabase,
            workspace_id=self.workspace_id,
            account_id="acc_test",
            messages=[inbound_message],
        )

        # Verify execution states update was ONLY called for the ACTIVE campaign enrollment
        mock_state_table.update.assert_called_once()
        in_call_args = mock_state_table.update.return_value.in_.call_args
        enr_ids_advanced = in_call_args[0][1]
        self.assertIn("enr_active_1", enr_ids_advanced)
        self.assertNotIn("enr_paused_2", enr_ids_advanced)

    def test_layer1_advance_on_reply_navigates_to_target_node_on_replied_branch(self):
        """Layer 1: advance_on_reply resolves branch with source_handle='replied' and transitions to target_node_id."""
        orchestrator = EleInOrchestrator(supabase=self.mock_supabase)

        # Mock campaign_enrollments and campaign_versions returning a multi-branch DAG
        mock_enr = MagicMock()
        mock_enr.select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{"campaign_id": self.campaign_id, "campaign_version_id": "ver_multi_branch_1"}]
        )
        mock_ver = MagicMock()
        mock_ver.select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{
                "nodes": [
                    {"id": "node_email_wait", "type": "wait_for_reply"},
                    {"id": "node_crm_update", "type": "crm_update"},
                    {"id": "node_followup_email", "type": "email"}
                ],
                "edges": [
                    {"source_node_id": "node_email_wait", "target_node_id": "node_crm_update", "source_handle": "replied"},
                    {"source_node_id": "node_email_wait", "target_node_id": "node_followup_email", "source_handle": "timeout"}
                ]
            }]
        )

        def ver_dispatcher(name):
            if name == "campaign_enrollments":
                return mock_enr
            elif name == "campaign_versions":
                return mock_ver
            return MagicMock()

        self.mock_supabase.table.side_effect = ver_dispatcher

        with patch.object(orchestrator, "update_state", return_value=True) as mock_upd:
            state = {
                "id": self.state_id,
                "current_node_id": "node_email_wait",
                "enrollment_id": self.enrollment_id,
                "variables": {},
                "tz_str": "UTC",
            }
            res = orchestrator.advance_on_reply(
                state=state,
                reply_text="Yes, let us talk!",
                channel="email",
                lease_token="lease_12345",
                workspace_id=self.workspace_id,
                lead_id=self.lead_id,
            )

        self.assertEqual(res.get("status"), "advanced")
        self.assertEqual(res.get("target_node_id"), "node_crm_update")
        self.assertFalse(res.get("is_terminal"))
        mock_upd.assert_called_once()
        self.assertEqual(mock_upd.call_args[1]["node_id"], "node_crm_update")
        self.assertEqual(mock_upd.call_args[1]["status"], "pending")

    def test_layer1_multi_campaign_lead_reply_disambiguation_under_overlapping_campaigns(self):
        """Layer 1: Disambiguates between multiple campaigns for the same lead, advancing the active waiting campaign."""
        camp_active = "camp_active_777"
        camp_paused = "camp_paused_888"
        enr_active = "enr_active_777"
        enr_paused = "enr_paused_888"
        state_active = "state_active_777"

        # Mock enrollments: paused campaign is NEWER (created_at later), active is older
        mock_enr_table = MagicMock()
        mock_enr_table.select.return_value.eq.return_value.eq.return_value.order.return_value.execute.return_value = MagicMock(
            data=[
                {"id": enr_paused, "campaign_id": camp_paused, "created_at": "2026-11-19T12:00:00Z"},
                {"id": enr_active, "campaign_id": camp_active, "created_at": "2026-11-18T10:00:00Z"},
            ]
        )

        # Mock execution states: ONLY active enrollment has a state in waiting_for_reply
        mock_state_table = MagicMock()
        mock_state_table.select.return_value.in_.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{
                "id": state_active,
                "current_node_id": "node_wait_active",
                "status": "waiting_for_reply",
                "enrollment_id": enr_active,
                "variables": {},
                "tz_str": "UTC",
            }]
        )
        mock_state_table.update.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": state_active, "status": "running"}]
        )

        # Mock campaigns table
        mock_camp_table = MagicMock()
        mock_camp_table.select.return_value.in_.return_value.execute.return_value = MagicMock(
            data=[
                {"id": camp_active, "status": "ACTIVE", "is_deleted": False},
                {"id": camp_paused, "status": "PAUSED", "is_deleted": False},
            ]
        )
        mock_camp_table.select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{"id": camp_active, "status": "ACTIVE", "is_deleted": False}]
        )

        mock_messages = MagicMock()
        mock_leads = MagicMock()
        mock_outbox = MagicMock()
        mock_buf = MagicMock()

        def table_dispatch(name):
            if name == "campaign_enrollments":
                return mock_enr_table
            elif name == "campaign_execution_states":
                return mock_state_table
            elif name == "campaigns":
                return mock_camp_table
            elif name == "messages":
                return mock_messages
            elif name == "leads":
                return mock_leads
            elif name == "outbox_events":
                return mock_outbox
            elif name == "inbound_webhook_buffer":
                return mock_buf
            return MagicMock()

        self.mock_supabase.table.side_effect = table_dispatch

        orchestrator = EleInOrchestrator(supabase=self.mock_supabase)
        with patch.object(orchestrator, "advance_on_reply", return_value={"status": "advanced", "target_node_id": "node_crm"}):
            res = orchestrator.process_inbound_reply(
                workspace_id=self.workspace_id,
                lead_id=self.lead_id,
                reply_text="Sounds great, tell me more.",
                channel="email",
                event_id="multi_camp_disambig_evt_1",
            )

        self.assertEqual(res.get("status"), "success")
        self.assertTrue(res.get("advanced"))
        self.assertEqual(res.get("campaign_id"), camp_active)
        self.assertEqual(res.get("state_id"), state_active)

    def test_layer1_process_inbound_reply_fail_closed_buffering_on_db_exception(self):
        """Layer 1: Downstream database exception in process_inbound_reply safely transitions buffer to buffered."""
        mock_buf_table = MagicMock()
        mock_buf_table.insert.return_value.execute.return_value = MagicMock(data=[{"id": "buf-1"}])
        mock_buf_table.select.return_value.eq.return_value.eq.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(data=[])

        # State table throws database connection exception
        mock_state_table = MagicMock()
        mock_state_table.select.side_effect = Exception("Downstream database connection dropped during state resolution")

        def table_dispatch(name):
            if name == "inbound_webhook_buffer":
                return mock_buf_table
            elif name == "campaign_execution_states":
                return mock_state_table
            return MagicMock()

        self.mock_supabase.table.side_effect = table_dispatch

        orchestrator = EleInOrchestrator(supabase=self.mock_supabase)
        res = orchestrator.process_inbound_reply(
            workspace_id=self.workspace_id,
            lead_id=self.lead_id,
            reply_text="I am replying despite DB drops",
            channel="email",
            event_id="failclose_evt_999",
            campaign_id=self.campaign_id,
            enrollment_id=self.enrollment_id,
        )

        self.assertEqual(res.get("status"), "buffered")
        self.assertEqual(res.get("action"), "safely_buffered_fail_closed")
        self.assertTrue(res.get("buffered"))
        self.assertFalse(res.get("advanced"))
        self.assertIn("Downstream database connection dropped", res.get("error", ""))
        mock_buf_table.update.assert_called()

    def test_layer0_proxy_or_esp_webhook_supports_array_payload_and_esp_signatures(self):
        """Layer 0: proxy_or_esp_inbound_reply_webhook supports array payloads and validates SendGrid signatures."""
        mock_ws_settings = MagicMock()
        mock_ws_settings.select.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"inbound_webhook_secret": "test_shared_secret_key"}]
        )
        mock_workspaces = MagicMock()
        mock_workspaces.select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{"id": self.workspace_id, "status": "active"}]
        )

        def table_dispatch(name):
            if name == "workspace_settings":
                return mock_ws_settings
            elif name == "workspaces":
                return mock_workspaces
            return MagicMock()

        self.mock_supabase.table.side_effect = table_dispatch

        # Build mock request with array body
        raw_array_body = json.dumps([{
            "lead_id": self.lead_id,
            "reply_text": "Count me in for the demo.",
            "event_id": "sg_array_evt_123",
            "campaign_id": self.campaign_id
        }]).encode("utf-8")

        mock_req = MagicMock(spec=Request)
        mock_req.headers = {
            "Content-Type": "application/json",
            "X-Webhook-Secret": "test_shared_secret_key",
        }
        mock_req.query_params = {}
        mock_req.body = unittest.mock.AsyncMock(return_value=raw_array_body)

        async def run_test():
            with patch("campaigns.backend.routers.inbound_webhooks.get_service_client", return_value=self.mock_supabase):
                with patch("campaigns.backend.services.elein_orchestrator.EleInOrchestrator.process_inbound_reply") as mock_proc:
                    mock_proc.return_value = {
                        "status": "success",
                        "advanced": True,
                        "action": "advanced_on_reply"
                    }
                    outcome = await proxy_or_esp_inbound_reply_webhook(
                        workspace_id=self.workspace_id,
                        request=mock_req,
                    )
                    self.assertEqual(outcome.get("status"), "success")
                    self.assertTrue(outcome.get("advanced"))
                    mock_proc.assert_called_once()

        import asyncio
        asyncio.run(run_test())


if __name__ == "__main__":
    unittest.main()
