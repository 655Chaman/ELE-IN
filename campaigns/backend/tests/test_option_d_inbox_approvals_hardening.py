import json
import time
import unittest
from unittest.mock import MagicMock, patch
from fastapi import HTTPException


class TestOptionDInboxApprovalsHardening(unittest.TestCase):
    def test_suppression_guard_accepts_both_suppressed_and_is_suppressed_keys(self):
        from core.backend.api.routers.approvals import _is_lead_unsubscribed_or_suppressed

        mock_sb = MagicMock()
        lead = {"email": "dnc@acme.com", "linkedin_url": "https://linkedin.com/in/dnc"}

        with patch("leads.backend.services.suppression_service.check_lead_suppression") as mock_chk:
            mock_chk.return_value = {"suppressed": True, "reason": "global_dnc"}
            self.assertEqual(
                _is_lead_unsubscribed_or_suppressed(mock_sb, "ws-1", lead),
                "suppressed_dnc:global_dnc",
            )

            mock_chk.return_value = {"is_suppressed": True, "reason": "manual"}
            self.assertEqual(
                _is_lead_unsubscribed_or_suppressed(mock_sb, "ws-1", lead),
                "suppressed_dnc:manual",
            )

    def test_list_approvals_cross_table_offset_and_get_approval_parses_thread_json(self):
        from core.backend.api.routers.approvals import list_approvals, get_approval

        mock_sb = MagicMock()
        aq_rows = [
            {
                "id": "aq-2",
                "account_id": "acc-1",
                "sender_name": "AQ Two",
                "intent": "question",
                "heat_score": 80,
                "ai_draft": "Draft 2",
                "status": "pending",
                "created_at": "2026-12-03T10:02:00Z",
            },
            {
                "id": "aq-1",
                "account_id": "acc-1",
                "sender_name": "AQ One",
                "intent": "interested",
                "heat_score": 90,
                "ai_draft": "Draft 1",
                "status": "pending",
                "created_at": "2026-12-03T10:00:00Z",
            },
        ]
        ai_rows = [
            {
                "id": "ai-1",
                "lead_id": "lead-1",
                "enrollment_id": "enr-1",
                "execution_state_id": "es-1",
                "generated_reply": "AI Draft",
                "retrieval_score": 0.85,
                "status": "pending",
                "created_at": "2026-12-03T10:01:00Z",
            }
        ]

        def table_router(name):
            t = MagicMock()
            if name == "approval_queue":
                t.select.return_value.eq.return_value.eq.return_value.order.return_value.range.return_value.execute.return_value = MagicMock(
                    data=aq_rows, count=2
                )
            elif name == "ai_reply_approvals":
                t.select.return_value.eq.return_value.eq.return_value.order.return_value.range.return_value.execute.return_value = MagicMock(
                    data=ai_rows, count=1
                )
            elif name == "leads":
                t.select.return_value.eq.return_value.in_.return_value.execute.return_value = MagicMock(
                    data=[{"id": "lead-1", "first_name": "Jane", "last_name": "Doe"}]
                )
            return t

        mock_sb.table.side_effect = table_router
        res = list_approvals(status="pending", offset=1, limit=2, supabase=mock_sb, workspace_id="ws-1")
        self.assertEqual([r["id"] for r in res["data"]], ["ai-1", "aq-1"])
        self.assertEqual(res["data"][0]["execution_state_id"], "es-1")
        self.assertEqual(res["count"], 3)

        # Verify stringified thread_messages_json in get_approval is parsed to list
        mock_sb.table.side_effect = None
        mock_sb.table.return_value.select.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": "aq-2", "thread_messages_json": json.dumps([{"direction": "inbound", "message_text": "Hi"}])}]
        )
        detail = get_approval("aq-2", request=MagicMock(), supabase=mock_sb, workspace_id="ws-1")
        self.assertIsInstance(detail["thread_messages_json"], list)
        self.assertEqual(detail["thread_messages_json"][0]["message_text"], "Hi")

    def test_tier_normalization_on_batch_approvals_and_inbox_gating(self):
        from core.backend.api.routers.approvals import batch_approval_action, BatchApprovalRequest
        from inbox.backend.routers.inbox import _check_workspace_tier_permission

        mock_sb = MagicMock()
        mock_sb.table.return_value.select.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"tier": "growth"}]
        )
        with patch("core.backend.api.routers.approvals.approve_reply", return_value={"status": "success"}):
            res = batch_approval_action(
                BatchApprovalRequest(action="approve", approval_ids=["a1"]),
                supabase=mock_sb,
                workspace_id="ws-pro",
            )
        self.assertEqual(res["processed_count"], 1)

        mock_sb.rpc.return_value.execute.return_value = MagicMock(data={"tier": "pro"})
        _check_workspace_tier_permission("ws-pro", "can_use_battlecards", mock_sb)

    def test_send_inbox_reply_dedupe_ignores_inbound_messages(self):
        from inbox.backend.routers.inbox import send_inbox_reply, SendReplyPayload

        tables = {
            "messages": MagicMock(),
            "accounts": MagicMock(),
            "leads": MagicMock(),
            "processing_jobs": MagicMock(),
            "action_log": MagicMock(),
        }
        # Inbound row with same text must not short-circuit outbound reply!
        tables["messages"].select.return_value.eq.return_value.eq.return_value.eq.return_value.gte.return_value.execute.return_value = MagicMock(
            data=[{"id": "inbound-msg-1", "direction": "inbound", "lead_id": "lead-1"}]
        )
        tables["accounts"].select.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": "acc-1", "status": "ACTIVE"}]
        )
        tables["leads"].select.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": "lead-1", "linkedin_url": "https://linkedin.com/in/lead1"}]
        )
        tables["leads"].select.return_value.eq.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{"linkedin_url": "https://linkedin.com/in/lead1"}]
        )

        mock_sb = MagicMock()
        mock_sb.table.side_effect = lambda name: tables.get(name, MagicMock())

        payload = SendReplyPayload(
            sender_name="Lead One",
            message_text="Sounds great!",
            account_id="acc-1",
            lead_id="lead-1",
        )
        res = send_inbox_reply(payload, supabase=mock_sb, workspace_id="ws-dedupe")
        self.assertFalse(res.get("deduplicated", False))
        tables["messages"].insert.assert_called_once()

    def test_update_lead_deal_stage_fails_closed_on_non_schema_db_error(self):
        from inbox.backend.services.battlecard_service import update_lead_deal_stage

        mock_sb = MagicMock()
        mock_sb.table.return_value.select.return_value.eq.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{"id": "lead-1", "deal_stage": "NEW_REPLY", "company_name": "Acme"}]
        )
        mock_sb.table.return_value.update.return_value.eq.return_value.eq.return_value.execute.side_effect = Exception(
            "connection refused"
        )

        res = update_lead_deal_stage(mock_sb, "lead-1", "ws-1", "MEETING_PROPOSED")
        self.assertEqual(res["status"], "error")

    def test_inbox_lock_service_retries_redis_after_cooldown_and_fails_closed_on_release_error(self):
        from inbox.backend.services import inbox_lock_service

        mock_redis = MagicMock()
        mock_redis.eval.side_effect = RuntimeError("redis timeout")

        with patch.object(inbox_lock_service, "_get_redis", return_value=mock_redis):
            released = inbox_lock_service.release_thread_reply_lease("ws-1", "thread-1", "op-1")
            self.assertFalse(released)

        # Verify _redis_checked does not permanently freeze on None once cooldown elapses
        old_client = inbox_lock_service._redis_client
        old_checked = inbox_lock_service._redis_checked
        old_ts = inbox_lock_service._redis_last_attempt_ts
        try:
            inbox_lock_service._redis_client = None
            inbox_lock_service._redis_checked = True
            inbox_lock_service._redis_last_attempt_ts = time.time() - 60.0
            with patch.dict("os.environ", {"REDIS_URL": ""}, clear=False):
                inbox_lock_service._get_redis()
                self.assertGreater(inbox_lock_service._redis_last_attempt_ts, time.time() - 5.0)
        finally:
            inbox_lock_service._redis_client = old_client
            inbox_lock_service._redis_checked = old_checked
            inbox_lock_service._redis_last_attempt_ts = old_ts

    def test_outbox_email_supports_invite_subject_and_recipient_email_and_lease_fallback(self):
        from inbox.backend.services.outbox_worker import _process_email_notification, verify_outbox_lease

        mock_sb = MagicMock()
        invite_event = {
            "id": "ob-invite-1",
            "workspace_id": "ws-1",
            "event_type": "workspace.invitation",
            "payload": {
                "subject": "You are invited to Acme on Ele-in",
                "body": "Accept your team seat.",
                "recipient_email": "teammate@acme.com",
            },
        }
        with patch.dict("os.environ", {"RESEND_API_KEY": "re_test_123"}, clear=False):
            with patch("core.backend.api.auth_dep.get_service_client", return_value=mock_sb):
                with patch("requests.post") as mock_post:
                    mock_post.return_value = MagicMock(raise_for_status=MagicMock())
                    ok = _process_email_notification(invite_event)
                    self.assertTrue(ok)
                    mock_post.assert_called_once()
                    self.assertEqual(mock_post.call_args.kwargs["json"]["to"], ["teammate@acme.com"])

        # Lease verification falls back safely if lease_token column is absent (42703)
        lease_sb = MagicMock()
        call_count = {"n": 0}

        def select_side_effect(*args, **kwargs):
            call_count["n"] += 1
            chain = MagicMock()
            if call_count["n"] == 1:
                chain.eq.return_value.limit.return_value.execute.side_effect = Exception("column lease_token does not exist (42703)")
            else:
                chain.eq.return_value.limit.return_value.execute.return_value = MagicMock(data=[{"status": "processing"}])
            return chain

        lease_sb.table.return_value.select.side_effect = select_side_effect
        self.assertTrue(verify_outbox_lease(lease_sb, "ob-1", "tok-1"))


if __name__ == "__main__":
    unittest.main()
