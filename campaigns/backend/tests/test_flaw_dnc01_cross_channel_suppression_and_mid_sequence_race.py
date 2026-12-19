"""
Test Suite for Flaw DNC-01: DNC Mid-Sequence Ingestion Race & Cross-Channel Suppression Leak.
Three-Layer Sovereign Paranoid Architecture:
- Layer 0: Foundational Direct Channel Suppression Enforcement (Exact Email, LinkedIn URL, Wildcard Domain).
- Layer 1: Environmental Failure Analysis & Cross-Channel Reconciliation (Email opt-out blocks LinkedIn touch, LinkedIn opt-out blocks Email touch, outbox worker pre-flight DNC verification).
- Layer 2: Human Paranoia & Boundary Protection (Database status fallback without DNC row, payload-only suppression without lead ID, action limit quota refund on suppression).
"""

import unittest
from unittest.mock import MagicMock, patch

from campaigns.backend.services.elein_executor import EleInNodeExecutor
from campaigns.backend.services.elein_orchestrator import EleInOrchestrator
from inbox.backend.services.outbox_worker import verify_campaign_and_lead_active_for_outreach
from leads.backend.services.suppression_service import retroactive_purge_suppressed_leads


class TestFlawDnc01CrossChannelSuppressionAndMidSequenceRace(unittest.TestCase):
    def setUp(self):
        self.mock_supabase = MagicMock()
        self.workspace_id = "ws_dnc_test"
        self.campaign_id = "camp_dnc_test"
        self.executor = EleInNodeExecutor(
            supabase=self.mock_supabase,
            workspace_id=self.workspace_id,
            campaign_id=self.campaign_id
        )
        self.orchestrator = EleInOrchestrator(self.mock_supabase)

    # ─────────────────────────────────────────────────────────────────────────
    # LAYER 0: FOUNDATIONAL DIRECT CHANNEL SUPPRESSION ENFORCEMENT
    # ─────────────────────────────────────────────────────────────────────────

    @patch("leads.backend.services.suppression_service.check_lead_suppression")
    def test_layer0_executor_blocks_touchpoint_when_email_matches_dnc(self, mock_check):
        """Layer 0: Direct email match in workspace suppression list blocks outreach."""
        mock_check.return_value = {
            "suppressed": True,
            "matched_by": "email",
            "matched_value": "prospect@competitor.com",
            "reason": "gdpr_request"
        }

        data = {
            "email": "prospect@competitor.com",
            "body": "Hi there",
            "subject": "Quick intro",
            "_skip_limit_check": True
        }
        res = self.executor.execute("send_email", data, None)
        self.assertEqual(res["status"], "suppressed")
        self.assertIn("suppression list", res["error"])
        mock_check.assert_called_once()

    @patch("leads.backend.services.suppression_service.check_lead_suppression")
    def test_layer0_executor_blocks_touchpoint_when_linkedin_matches_dnc(self, mock_check):
        """Layer 0: Direct LinkedIn URL match in workspace suppression list blocks outreach."""
        mock_check.return_value = {
            "suppressed": True,
            "matched_by": "linkedin_url",
            "matched_value": "https://linkedin.com/in/opted-out-lead",
            "reason": "manual_dnc"
        }

        data = {
            "message": "Let's connect",
            "_skip_limit_check": True
        }
        res = self.executor.execute("connection_request", data, "https://linkedin.com/in/opted-out-lead")
        self.assertEqual(res["status"], "suppressed")
        self.assertIn("suppression list", res["error"])

    @patch("leads.backend.services.suppression_service.check_lead_suppression")
    def test_layer0_executor_blocks_touchpoint_when_domain_matches_wildcard_dnc(self, mock_check):
        """Layer 0: Wildcard company domain match in workspace suppression list blocks outreach."""
        mock_check.return_value = {
            "suppressed": True,
            "matched_by": "domain",
            "matched_value": "competitor.com",
            "reason": "competitor_block"
        }

        data = {
            "company_domain": "competitor.com",
            "email": "executive@competitor.com",
            "_skip_limit_check": True
        }
        res = self.executor.execute("send_email", data, None)
        self.assertEqual(res["status"], "suppressed")
        self.assertEqual(res["reason"], "competitor_block")

    # ─────────────────────────────────────────────────────────────────────────
    # LAYER 1: ENVIRONMENTAL FAILURE ANALYSIS & CROSS-CHANNEL RECONCILIATION
    # ─────────────────────────────────────────────────────────────────────────

    @patch("leads.backend.services.suppression_service.check_lead_suppression")
    def test_layer1_cross_channel_suppression_leak_email_optout_blocks_linkedin_touch(self, mock_check):
        """Layer 1: Email opt-out cross-resolves and blocks downstream LinkedIn touchpoints."""
        lead_table_mock = MagicMock()
        lead_table_mock.select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{
                "id": "lead_123",
                "email": "optout@target.com",
                "linkedin_url": "https://linkedin.com/in/target-prospect",
                "domain": "target.com",
                "status": "active"
            }]
        )
        self.mock_supabase.table.return_value = lead_table_mock

        mock_check.return_value = {
            "suppressed": True,
            "matched_by": "email",
            "matched_value": "optout@target.com",
            "reason": "unsubscribed_via_email"
        }

        # LinkedIn connection request node: data only has linkedin_url, NO email
        data = {
            "lead_id": "lead_123",
            "message": "Connecting with you on LinkedIn",
            "_skip_limit_check": True
        }
        res = self.executor.execute("connection_request", data, "https://linkedin.com/in/target-prospect")

        self.assertEqual(res["status"], "suppressed")
        args, kwargs = mock_check.call_args
        self.assertEqual(kwargs.get("email"), "optout@target.com")

    @patch("leads.backend.services.suppression_service.check_lead_suppression")
    def test_layer1_cross_channel_suppression_leak_linkedin_optout_blocks_email_touch(self, mock_check):
        """Layer 1: LinkedIn opt-out cross-resolves and blocks downstream Email touchpoints."""
        lead_table_mock = MagicMock()
        lead_table_mock.select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{
                "id": "lead_456",
                "email": "prospect@acme.com",
                "linkedin_url": "https://linkedin.com/in/acme-exec",
                "domain": "acme.com",
                "status": "active"
            }]
        )
        self.mock_supabase.table.return_value = lead_table_mock

        mock_check.return_value = {
            "suppressed": True,
            "matched_by": "linkedin_url",
            "matched_value": "https://linkedin.com/in/acme-exec",
            "reason": "linkedin_opt_out"
        }

        # Email node: data only has email, NO linkedin_url
        data = {
            "lead_id": "lead_456",
            "email": "prospect@acme.com",
            "subject": "Follow up",
            "_skip_limit_check": True
        }
        res = self.executor.execute("send_email", data, None)

        self.assertEqual(res["status"], "suppressed")
        args, kwargs = mock_check.call_args
        self.assertEqual(kwargs.get("linkedin_url"), "https://linkedin.com/in/acme-exec")

    @patch("leads.backend.services.suppression_service.check_lead_suppression")
    def test_layer1_orchestrator_process_lead_halts_before_execution_when_dnc_matched(self, mock_check):
        """Layer 1: Orchestrator halts lead execution and transitions to 'exited' before running any nodes."""
        mock_check.return_value = {
            "suppressed": True,
            "matched_by": "domain",
            "matched_value": "blocked.com",
            "reason": "dnc_rule"
        }

        def table_router(tbl):
            t = MagicMock()
            if tbl == "leads":
                t.select.return_value.eq.return_value.execute.return_value = MagicMock(
                    data=[{
                        "id": "lead_orch_1",
                        "status": "active",
                        "email": "user@blocked.com",
                        "linkedin_url": "https://linkedin.com/in/user",
                        "domain": "blocked.com"
                    }]
                )
            return t

        self.mock_supabase.table.side_effect = table_router
        self.mock_supabase.rpc.return_value.execute.return_value = MagicMock(data=True)

        state = {
            "id": "state_orch_1",
            "opportunity_id": "lead_orch_1",
            "current_node_id": "node_email_1",
            "workspace_id": self.workspace_id,
            "enrollment_id": "enr_1",
            "nodes": [{"id": "node_email_1", "type": "action", "data": {"action": "email"}}],
            "edges": []
        }

        self.orchestrator.process_lead(state, lease_token="lease_token_1")
        # Verify release_lead_claim was called with exited
        rpc_calls = self.mock_supabase.rpc.call_args_list
        self.assertTrue(any(call[0][0] == "release_lead_claim" and call[0][1].get("p_next_status") == "exited" for call in rpc_calls))

    @patch("leads.backend.services.suppression_service.check_lead_suppression")
    def test_layer1_outbox_worker_verify_active_cancels_event_when_prospect_suppressed(self, mock_check):
        """Layer 1: Outbox worker blocks dispatch when prospect or domain is suppressed right before dispatch."""
        mock_check.return_value = {
            "suppressed": True,
            "matched_by": "email",
            "matched_value": "stop@acme.com",
            "reason": "gdpr_request"
        }

        svc = MagicMock()
        camp_mock = MagicMock()
        camp_mock.select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{"id": "camp_1", "status": "ACTIVE"}]
        )
        state_mock = MagicMock()
        state_mock.select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{"id": "state_1", "status": "pending"}]
        )
        lead_mock = MagicMock()
        lead_mock.select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{"id": "lead_1", "status": "active", "email": "stop@acme.com"}]
        )

        svc.table.side_effect = lambda t: {
            "campaigns": camp_mock,
            "campaign_execution_states": state_mock,
            "leads": lead_mock
        }.get(t, MagicMock())

        event = {
            "id": "evt_101",
            "event_type": "email.send",
            "workspace_id": self.workspace_id,
            "campaign_id": "camp_1",
            "lead_id": "lead_1",
            "payload": {
                "recipient_email": "stop@acme.com"
            }
        }

        is_active, reason = verify_campaign_and_lead_active_for_outreach(svc, event)
        self.assertFalse(is_active)
        self.assertIn("suppressed by workspace DNC", str(reason))

    def test_layer1_retroactive_purge_cancels_processing_outbox_events(self):
        """Layer 1: retroactive_purge_suppressed_leads cancels outbox events in processing state as well as pending/queued."""
        mock_svc = MagicMock()
        mock_svc.table.return_value.select.return_value.eq.return_value.in_.return_value.execute.return_value = MagicMock(
            data=[{"id": "lead_purge_1"}]
        )

        retroactive_purge_suppressed_leads(
            supabase=mock_svc,
            workspace_id=self.workspace_id,
            emails=["victim@purged.com"]
        )

        outbox_calls = [
            c for c in mock_svc.table("outbox_events").update.return_value.eq.return_value.in_.return_value.in_.call_args_list
        ]
        self.assertTrue(
            any("processing" in str(c) for c in outbox_calls),
            "Retroactive purge must target processing outbox events"
        )

    # ─────────────────────────────────────────────────────────────────────────
    # LAYER 2: HUMAN PARANOIA & BOUNDARY PROTECTION
    # ─────────────────────────────────────────────────────────────────────────

    def test_layer2_lead_status_terminal_dnc_blocks_outreach_without_suppression_row(self):
        """Layer 2: Lead marked 'suppressed' or 'do_not_contact' directly in leads table is strictly blocked."""
        lead_table_mock = MagicMock()
        lead_table_mock.select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{
                "id": "lead_dnc_direct",
                "email": "dnc@direct.com",
                "linkedin_url": "https://linkedin.com/in/dnc",
                "status": "suppressed"
            }]
        )
        self.mock_supabase.table.return_value = lead_table_mock

        data = {
            "lead_id": "lead_dnc_direct",
            "message": "Hello",
            "_skip_limit_check": True
        }
        res = self.executor.execute("connection_request", data, "https://linkedin.com/in/dnc")
        self.assertEqual(res["status"], "suppressed")
        self.assertIn("suppressed workspace-wide", res["error"])

    @patch("leads.backend.services.suppression_service.check_lead_suppression")
    def test_layer2_outbox_worker_suppression_check_without_lead_id_in_event(self, mock_check):
        """Layer 2: When outbox event payload has only recipient_email without lead_id, worker still suppresses dispatch."""
        mock_check.return_value = {
            "suppressed": True,
            "matched_by": "email",
            "matched_value": "orphan@dnc.com",
            "reason": "opt_out"
        }

        svc = MagicMock()
        camp_mock = MagicMock()
        camp_mock.select.return_value.eq.return_value.limit.return_value.execute.return_value = MagicMock(
            data=[{"id": "camp_2", "status": "ACTIVE"}]
        )
        svc.table.side_effect = lambda t: {
            "campaigns": camp_mock
        }.get(t, MagicMock())

        event = {
            "id": "evt_no_lead_id",
            "event_type": "email.send",
            "workspace_id": self.workspace_id,
            "campaign_id": "camp_2",
            "payload": {
                "recipient_email": "orphan@dnc.com"
            }
        }

        is_active, reason = verify_campaign_and_lead_active_for_outreach(svc, event)
        self.assertFalse(is_active)
        self.assertIn("suppressed by workspace DNC", str(reason))

    @patch("leads.backend.services.suppression_service.check_lead_suppression")
    def test_layer2_action_limit_refund_on_suppression_block(self, mock_check):
        """Layer 2: Pre-consumed action quota is refunded when mid-sequence suppression blocks outreach."""
        mock_check.return_value = {
            "suppressed": True,
            "matched_by": "email",
            "matched_value": "refund@dnc.com",
            "reason": "gdpr"
        }

        mock_release = MagicMock()
        self.executor._release_limit = mock_release

        data = {
            "email": "refund@dnc.com",
            "subject": "Intro",
            "_skip_limit_check": True
        }
        res = self.executor.execute("send_email", data, None)
        self.assertEqual(res["status"], "suppressed")
        mock_release.assert_called()


if __name__ == "__main__":
    unittest.main()
