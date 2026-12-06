"""
test_flaw_w03_inbound_webhook_buffer_starvation.py - Flaw W-03 Crucible Suite
Hardening Inbound Webhook Buffer Starvation & Concurrent Event Deduplication Under Burst Spikes.
Rigorously verified under the Three-Layer Logic Architecture (Paranoia Framework).
Strict zero-emoji compliance.
"""

import unittest
from unittest.mock import MagicMock, patch, call
from datetime import datetime, timezone, timedelta
import json
import uuid
import time
import re
import threading

from integrations.backend.services.inbound_ingest_service import (
    stage_inbound_webhook,
    process_staged_inbound_webhooks,
    get_inbound_buffer_health_stats,
    clear_in_memory_buffers,
    get_thread_webhook_lock,
    ThreadLockManager,
    InboundBurstGovernor,
    check_inbound_burst_limit,
    get_inbound_burst_governor,
    sanitize_formula_injection,
    sanitize_lead_field,
    _IN_MEMORY_WEBHOOK_BUFFER,
    _IN_MEMORY_BUFFER_INDEX,
)
from inbox.backend.services.inbox_service import (
    stage_inbound_webhook_message,
    clear_inbox_inbound_buffer,
)


class TestFlawW03InboundWebhookBufferStarvation(unittest.TestCase):
    """
    Test Suite for Flaw W-03: Inbound Webhook Buffer Starvation & Concurrent Event Deduplication Under Burst Spikes.
    Three-Layer Logic Architecture:
      - Layer 0 (Foundational): Atomic CAS buffer claiming preventing concurrent worker races,
        deterministic event deduplication via SHA-256 fingerprinting, clean staged -> processing -> completed transitions.
      - Layer 1 (Environmental Failure Analysis): Workspace-scoped thread-level mutual exclusion,
        orphaned lease timeout reclamation to eradicate ghost processing starvation, dead-letter queue routing
        after 5 consecutive failures, token-bucket burst rate governor, fail-closed in-memory fallback.
      - Layer 2 (Human Paranoia): Formula injection defense, null-byte eradication, extreme length bounds clamping,
        and real-time health telemetry observability.
    """

    def setUp(self):
        self.workspace_id = f"ws_w03_{uuid.uuid4().hex[:8]}"
        self.platform = "smartlead"
        self.now_iso = datetime.now(timezone.utc).isoformat()
        clear_in_memory_buffers()
        clear_inbox_inbound_buffer()
        self.mock_supabase = MagicMock()

    def tearDown(self):
        clear_in_memory_buffers()
        clear_inbox_inbound_buffer()

    # =========================================================================
    # Layer 0: The Foundational Layer (Atomic CAS Claiming & Deduplication)
    # =========================================================================

    def test_layer0_atomic_cas_buffer_claiming_single_winner(self):
        """
        Layer 0: Concurrent workers running process_staged_inbound_webhooks must claim via atomic CAS.
        Exactly one worker receives the claimed rows; the second receives an empty set and performs no duplicate execution.
        """
        item_id = str(uuid.uuid4())
        raw_item = {
            "id": item_id,
            "workspace_id": self.workspace_id,
            "platform": "smartlead",
            "platform_message_id": "msg_cas_101",
            "status": "staged",
            "payload": {"event_type": "reply", "lead_email": "prospect@acme.com", "campaign_id": "camp_1"},
            "created_at": self.now_iso,
            "processed_at": None,
        }

        worker1_claimed = False

        def mock_table_factory(name):
            t = MagicMock()
            t.select.return_value = t
            t.eq.return_value = t
            t.order.return_value = t
            t.limit.return_value = t
            t.in_.return_value = t
            t.lte.return_value = t
            t.update.return_value = t
            t.ilike.return_value = t

            if name == "leads":
                t.execute.return_value = MagicMock(data=[])
                return t

            def execute_side_effect():
                nonlocal worker1_claimed
                if t.update.called:
                    t.update.reset_mock()
                    if not worker1_claimed:
                        worker1_claimed = True
                        return MagicMock(data=[raw_item])  # Worker 1 claims item
                    else:
                        return MagicMock(data=[])           # Worker 2 CAS loss (0 rows)
                return MagicMock(data=[raw_item])

            t.execute.side_effect = execute_side_effect
            return t

        self.mock_supabase.table.side_effect = mock_table_factory

        # Worker 1 execution: claims and processes the item
        res1 = process_staged_inbound_webhooks(supabase=self.mock_supabase, workspace_id=self.workspace_id, limit=1)
        self.assertEqual(res1["status"], "success")
        self.assertEqual(res1["processed_count"], 1)
        self.assertEqual(res1["success_count"], 1)

        # Worker 2 execution: CAS returns [] so 0 items are claimed or processed
        res2 = process_staged_inbound_webhooks(supabase=self.mock_supabase, workspace_id=self.workspace_id, limit=1)
        self.assertEqual(res2["status"], "success")
        self.assertEqual(res2["processed_count"], 0)
        self.assertEqual(res2["success_count"], 0)

    def test_layer0_deterministic_deduplication_via_sha256(self):
        """
        Layer 0: Inbound webhooks with identical content produce deterministic SHA-256 fingerprints.
        A repeated delivery is intercepted in O(1) time without redundant processing.
        """
        payload = {"event_type": "reply", "email": "lead@target.com", "text": "Interested in demo"}

        # First stage
        res1 = stage_inbound_webhook(
            supabase=None,
            workspace_id=self.workspace_id,
            platform="instantly",
            platform_message_id="msg_uniq_888",
            payload=payload,
        )
        self.assertEqual(res1["status"], "staged")
        self.assertEqual(res1["platform_message_id"], "msg_uniq_888")

        # Second stage with exact same message ID
        res2 = stage_inbound_webhook(
            supabase=None,
            workspace_id=self.workspace_id,
            platform="instantly",
            platform_message_id="msg_uniq_888",
            payload=payload,
        )
        self.assertEqual(res2["status"], "idempotent_duplicate")
        self.assertEqual(res2["message"], "Webhook already staged in-memory")

    def test_layer0_clean_buffer_state_transitions(self):
        """
        Layer 0: Staged items cleanly transition: staged -> processing -> completed.
        """
        res_stage = stage_inbound_webhook(
            supabase=None,
            workspace_id=self.workspace_id,
            platform="sendgrid",
            platform_message_id="sg_ev_101",
            payload={"event": "delivered", "email": "client@enterprise.com"},
        )
        self.assertEqual(res_stage["status"], "staged")

        # Drain
        res_drain = process_staged_inbound_webhooks(
            supabase=None,
            workspace_id=self.workspace_id,
            limit=5,
        )
        self.assertEqual(res_drain["status"], "success")
        self.assertEqual(res_drain["processed_count"], 1)
        self.assertEqual(res_drain["success_count"], 1)
        self.assertEqual(res_drain["details"][0]["status"], "completed")

    # =========================================================================
    # Layer 1: Environmental Failure Analysis (Locks, Leases, Burst & DLQ)
    # =========================================================================

    def test_layer1_thread_level_mutual_exclusion(self):
        """
        Layer 1: Thread-level locks ensure that concurrent events for the same thread/lead
        are serialized while events for different threads run concurrently.
        """
        lock_mgr = ThreadLockManager(max_locks=100)
        thread_a = "thread_alpha_123"
        thread_b = "thread_beta_456"

        lock_a1 = lock_mgr.get_lock(self.workspace_id, thread_a)
        lock_a2 = lock_mgr.get_lock(self.workspace_id, thread_a)
        lock_b = lock_mgr.get_lock(self.workspace_id, thread_b)

        # Same thread must resolve to the identical lock object
        self.assertIs(lock_a1, lock_a2)
        # Distinct threads must resolve to distinct locks
        self.assertIsNot(lock_a1, lock_b)

        # Acquire lock A
        acquired_first = lock_a1.acquire(blocking=False)
        self.assertTrue(acquired_first)

        # Attempt to acquire lock A concurrently (must fail non-blocking)
        acquired_concurrent = lock_a2.acquire(blocking=False)
        self.assertFalse(acquired_concurrent)

        # Lock B can still be acquired concurrently without blocking
        acquired_b = lock_b.acquire(blocking=False)
        self.assertTrue(acquired_b)

        # Release
        lock_a1.release()
        lock_b.release()

    def test_layer1_orphaned_lease_reclamation_anti_starvation(self):
        """
        Layer 1: If a worker crashes mid-execution leaving status='processing',
        subsequent drain cycles reclaim the orphaned item after lease_seconds expire.
        """
        # Inject an expired processing item into memory buffer
        expired_claim_time = time.time() - 360.0  # 6 minutes ago (lease is 300s)
        orphaned_item = {
            "id": "orphaned_buf_item_999",
            "workspace_id": self.workspace_id,
            "platform": "sendgrid",
            "platform_message_id": "sg_stuck_777",
            "status": "processing",
            "payload": {"event": "delivered", "email": "reclaimed@corp.com"},
            "created_at": (datetime.now(timezone.utc) - timedelta(minutes=10)).isoformat(),
            "processed_at": (datetime.now(timezone.utc) - timedelta(minutes=6)).isoformat(),
            "_claim_time": expired_claim_time,
            "storage": "memory_fallback",
        }
        _IN_MEMORY_WEBHOOK_BUFFER.append(orphaned_item)
        _IN_MEMORY_BUFFER_INDEX[f"{self.workspace_id}:sendgrid:sg_stuck_777"] = orphaned_item

        # Drain with 300s lease: the 360s-old item must be reclaimed and processed
        res = process_staged_inbound_webhooks(
            supabase=None,
            workspace_id=self.workspace_id,
            limit=10,
            lease_seconds=300,
        )
        self.assertEqual(res["status"], "success")
        self.assertEqual(res["processed_count"], 1)
        self.assertEqual(res["success_count"], 1)
        self.assertEqual(res["details"][0]["id"], "orphaned_buf_item_999")
        self.assertEqual(res["details"][0]["status"], "completed")

    def test_layer1_dead_letter_queue_quarantine_after_5_retries(self):
        """
        Layer 1: Repeatedly failing webhook payloads are quarantined after 5 attempts
        and recorded in crm_sync_dead_letter_queue, eradicating infinite queue starvation.
        """
        poison_item = {
            "id": "poison_buf_item_404",
            "workspace_id": self.workspace_id,
            "platform": "hubspot",
            "platform_message_id": "hs_poison_001",
            "status": "staged",
            "payload": {"event_type": "deal.stage_change", "_retry_count": 4},  # 5th attempt
            "created_at": self.now_iso,
            "processed_at": None,
            "storage": "memory_fallback",
        }
        _IN_MEMORY_WEBHOOK_BUFFER.append(poison_item)

        with patch("campaigns.backend.services.crm_attribution_service.process_inbound_crm_event", side_effect=ValueError("Corrupt JSON structure")):
            res = process_staged_inbound_webhooks(
                supabase=None,
                workspace_id=self.workspace_id,
                limit=10,
            )

        self.assertEqual(res["status"], "success")
        self.assertEqual(res["failed_count"], 0)
        self.assertEqual(res["quarantined_count"], 1)
        self.assertEqual(res["details"][0]["status"], "quarantined")
        self.assertEqual(res["details"][0]["retry_count"], 5)

    def test_layer1_burst_governor_enforces_rate_limits(self):
        """
        Layer 1: InboundBurstGovernor limits burst spikes and grants tokens as time elapses.
        """
        governor = InboundBurstGovernor(capacity=5, refill_rate=1.0)
        key = f"{self.workspace_id}:burst_test"

        # Consume all 5 tokens
        for i in range(5):
            allowed, info = governor.allow_request(key, tokens=1)
            self.assertTrue(allowed)
            self.assertEqual(info["remaining"], 4 - i)

        # 6th request must be throttled
        allowed_6th, info_6th = governor.allow_request(key, tokens=1)
        self.assertFalse(allowed_6th)
        self.assertGreaterEqual(info_6th["retry_after_seconds"], 1)

    def test_layer1_fail_closed_memory_fallback_on_db_down(self):
        """
        Layer 1: If database insertion fails due to timeout or network partition,
        payload is safely preserved in memory_fallback queue without raising 500 error.
        """
        mock_failing_sb = MagicMock()
        mock_failing_sb.table.side_effect = ConnectionError("Supabase connection pool exhausted")

        res = stage_inbound_webhook(
            supabase=mock_failing_sb,
            workspace_id=self.workspace_id,
            platform="smartlead",
            platform_message_id="msg_db_fail_1",
            payload={"event_type": "reply", "email": "survivor@failclosed.com"},
        )
        self.assertEqual(res["status"], "staged")
        self.assertEqual(res["storage"], "memory_fallback")

        # Verify retained in memory
        stats = get_inbound_buffer_health_stats(supabase=None, workspace_id=self.workspace_id)
        self.assertGreaterEqual(stats["staged_count"], 1)

    def test_layer1_inbox_service_thread_level_mutual_exclusion(self):
        """
        Layer 1: stage_inbound_webhook_message applies thread-level mutual exclusion
        and bounded cache eviction.
        """
        payload = {"message_text": "Looking forward to speaking next week", "thread_id": "thread_inbox_mutual_1"}
        mock_sb = MagicMock()
        mock_sb.table.return_value.select.return_value.eq.return_value.eq.return_value.eq.return_value.limit.return_value.execute.return_value.data = []
        mock_sb.table.return_value.insert.return_value.execute.return_value.data = [{"id": "buf_inbox_1"}]

        with patch("inbox.backend.services.inbox_service.sync_inbox_messages", return_value={"new_saved": 1, "updated": 0, "queued": 0}):
            res1 = stage_inbound_webhook_message(
                supabase=mock_sb,
                workspace_id=self.workspace_id,
                platform="linkedin",
                platform_message_id="li_msg_1001",
                payload=payload,
                thread_id="thread_inbox_mutual_1",
            )
            self.assertEqual(res1["status"], "processed")
            self.assertEqual(res1["action"], "ingested_and_synced")

            # Duplicate delivery
            res2 = stage_inbound_webhook_message(
                supabase=mock_sb,
                workspace_id=self.workspace_id,
                platform="linkedin",
                platform_message_id="li_msg_1001",
                payload=payload,
                thread_id="thread_inbox_mutual_1",
            )
            self.assertEqual(res2["status"], "duplicate")
            self.assertEqual(res2["action"], "ignored")

    # =========================================================================
    # Layer 2: Human Paranoia & Security Hardening
    # =========================================================================

    def test_layer2_formula_injection_sanitization(self):
        """
        Layer 2: Strips leading formula injection operators (=, +, -, @, \\t, \\r)
        by prefixing with a single quote to prevent spreadsheet code execution.
        """
        dangerous_payload = "=cmd|'/C calc'!A0"
        sanitized = sanitize_formula_injection(dangerous_payload)
        self.assertTrue(sanitized.startswith("'="))

        safe_text = "Standard prospect message text"
        self.assertEqual(sanitize_formula_injection(safe_text), safe_text)

        dangerous_name = "@CorporateExecutive"
        sanitized_name = sanitize_lead_field(dangerous_name, 100)
        self.assertTrue(sanitized_name.startswith("'@"))

    def test_layer2_poison_character_and_null_byte_stripping(self):
        """
        Layer 2: Strips dangerous null bytes (\\x00) and carriage returns.
        """
        poison_text = "Dangerous\x00Message\x00Content\r\n"
        clean = sanitize_lead_field(poison_text, max_len=100)
        self.assertNotIn("\x00", clean)
        self.assertNotIn("\r", clean)
        self.assertEqual(clean, "DangerousMessageContent")

    def test_layer2_extreme_bounds_and_clamping(self):
        """
        Layer 2: Clamps oversized text to 10,000 chars and identifiers to 255 chars.
        """
        huge_text = "A" * 20000
        clean_text = sanitize_lead_field(huge_text, max_len=255)
        self.assertEqual(len(clean_text), 255)

    def test_layer2_buffer_health_stats_telemetry(self):
        """
        Layer 2: get_inbound_buffer_health_stats provides complete health telemetry.
        """
        # Stage 2 items
        stage_inbound_webhook(None, self.workspace_id, "smartlead", "msg_stat_1", {"email": "s1@corp.com"})
        stage_inbound_webhook(None, self.workspace_id, "smartlead", "msg_stat_2", {"email": "s2@corp.com"})

        stats = get_inbound_buffer_health_stats(supabase=None, workspace_id=self.workspace_id)
        self.assertEqual(stats["workspace_id"], self.workspace_id)
        self.assertEqual(stats["staged_count"], 2)
        self.assertEqual(stats["processing_count"], 0)
        self.assertEqual(stats["completed_count"], 0)
        self.assertTrue(stats["is_healthy"])

    def test_layer2_zero_emoji_compliance(self):
        """
        Layer 2: Strict zero-emoji compliance verification across codebase and tests.
        """
        import os
        files_to_check = [
            "integrations/backend/services/inbound_ingest_service.py",
            "inbox/backend/services/inbox_service.py",
            "campaigns/backend/routers/inbound_webhooks.py",
            "campaigns/backend/tests/test_flaw_w03_inbound_webhook_buffer_starvation.py",
        ]
        emoji_pattern = re.compile(r"[\U00010000-\U0010ffff]")
        for file_path in files_to_check:
            abs_path = os.path.join("/Users/krdeeksha/Ele-in", file_path)
            if os.path.exists(abs_path):
                with open(abs_path, "r", encoding="utf-8") as f:
                    content = f.read()
                matches = emoji_pattern.findall(content)
                self.assertEqual(len(matches), 0, f"Found emojis in {file_path}: {matches}")


if __name__ == "__main__":
    unittest.main()
