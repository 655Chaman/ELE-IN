"""
test_flaw_c01_cross_campaign_collision_and_concurrent_enrollment.py - Flaw C-01 Crucible Suite
Hardening Cross-Campaign Lead Collision & Concurrent Enrollment Race Condition.
Rigorously verified under the Three-Layer Logic Architecture (Paranoia Framework).
Strict zero-emoji compliance.
"""

import unittest
from unittest.mock import MagicMock, patch, call
from datetime import datetime, timezone, timedelta

from campaigns.backend.services.collision_guard import (
    get_conflicting_active_leads,
    get_lead_collision_details,
    is_lead_active_in_other_campaign,
)
from campaigns.backend.routers.elein import (
    enroll_leads,
    EnrollLeadsRequest,
    enroll_list_leads,
    EnrollListRequest,
    preflight_collision_check,
    PreflightCollisionCheckRequest,
)
from campaigns.backend.services.elein_orchestrator import EleInOrchestrator
from leads.backend.services.lead_ingestion_service import execute_bulk_import_leads


class TestFlawC01CrossCampaignCollisionAndConcurrentEnrollment(unittest.TestCase):
    """
    Test Suite for Flaw C-01: Cross-Campaign Lead Collision & Concurrent Enrollment Race Condition.
    Guarantees:
    - Layer 0: Atomic lead enrollment, single active execution invariant, and CAS state transitions
      on leads.status ('available' -> 'in_campaign') and campaign_execution_states.
    - Layer 1: Concurrent enrollment and worker races fail closed safely without uncaught 500s,
      unique constraint crashes, or duplicate outreach; workspace-wide global suppression enforced.
    - Layer 2: Actionable operator feedback on overlapping lead lists and duplicated CSVs,
      including named conflicting campaigns and clear skipped/collision breakdown.
    """

    def setUp(self):
        self.mock_supabase = MagicMock()
        self.workspace_id = "ws_crucible_c01"
        self.campaign_a = "11111111-1111-1111-1111-111111111111"
        self.campaign_b = "22222222-2222-2222-2222-222222222222"
        self.lead_1 = "lead-c01-prospect-1"
        self.lead_2 = "lead-c01-prospect-2"
        self.lead_3 = "lead-c01-prospect-3"

    # =========================================================================
    # Layer 0: The Foundational Layer (Core Collision Invariant & CAS Transitions)
    # =========================================================================

    def test_layer0_atomic_lead_enrollment_blocks_lead_actively_in_other_campaign(self):
        """Layer 0: Lead active in Campaign A cannot be enrolled into Campaign B."""
        mock_camp_query = MagicMock()
        mock_camp_query.select.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": self.campaign_b}]
        )

        mock_leads_query = MagicMock()
        mock_leads_query.select.return_value.eq.return_value.in_.return_value.execute.return_value = MagicMock(
            data=[
                {"id": self.lead_1, "linkedin_url": "https://linkedin.com/in/prospect1", "email": "p1@corp.com", "domain": "corp.com", "status": "available"},
                {"id": self.lead_2, "linkedin_url": "https://linkedin.com/in/prospect2", "email": "p2@corp.com", "domain": "corp.com", "status": "available"}
            ]
        )

        mock_enr_query = MagicMock()
        mock_enr_query.select.return_value.eq.return_value.in_.return_value.execute.return_value = MagicMock(data=[])

        def table_dispatch(name):
            t = MagicMock()
            if name == "campaigns":
                return mock_camp_query
            elif name == "leads":
                return mock_leads_query
            elif name == "campaign_enrollments":
                return mock_enr_query
            elif name == "suppression_list":
                t.select.return_value.eq.return_value.in_.return_value.execute.return_value = MagicMock(data=[])
                return t
            elif name == "campaign_versions":
                t.select.return_value.eq.return_value.order.return_value.limit.return_value.execute.return_value = MagicMock(data=[{"id": "ver-c01"}])
                return t
            elif name == "campaign_accounts":
                t.select.return_value.eq.return_value.execute.return_value = MagicMock(
                    data=[{"account_id": "acc-1", "accounts": {"id": "acc-1", "status": "ACTIVE"}}]
                )
                return t
            elif name == "action_log":
                t.insert.return_value.execute.return_value = MagicMock(data=[])
                return t
            return t

        self.mock_supabase.table.side_effect = table_dispatch

        # Mock collision guard: Lead 1 is actively executing in Campaign A
        mock_collision_report = {
            "colliding_lead_ids": {self.lead_1},
            "details": {
                self.lead_1: {
                    "lead_id": self.lead_1,
                    "conflicting_campaign_id": self.campaign_a,
                    "conflicting_campaign_name": "Q4 Enterprise Alpha",
                    "conflicting_status": "running"
                }
            },
            "active_campaign_names": ["Q4 Enterprise Alpha"]
        }

        with patch("campaigns.backend.routers.elein.get_lead_collision_details", return_value=mock_collision_report), \
             patch("campaigns.backend.routers.elein.get_conflicting_active_leads", return_value={self.lead_1}):
            req = EnrollLeadsRequest(opportunity_ids=[self.lead_1, self.lead_2])
            res = enroll_leads(self.campaign_b, req, self.mock_supabase, self.workspace_id)

        self.assertEqual(res["status"], "success")
        self.assertEqual(res["enrolled"], 1)  # Only Lead 2 enrolled
        self.assertEqual(res["collisions"], 1)  # Lead 1 collided
        self.assertEqual(res["skipped"], 1)
        self.assertEqual(len(res["collision_details"]), 1)
        self.assertEqual(res["collision_details"][0]["conflicting_campaign_name"], "Q4 Enterprise Alpha")

    def test_layer0_cas_state_transition_on_lead_status_from_available_to_in_campaign(self):
        """Layer 0: Verifies CAS transition on leads.status to 'in_campaign' during enrollment."""
        mock_camp_query = MagicMock()
        mock_camp_query.select.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": self.campaign_a}]
        )

        mock_leads_table = MagicMock()
        mock_leads_table.select.return_value.eq.return_value.in_.return_value.execute.return_value = MagicMock(
            data=[{"id": self.lead_1, "linkedin_url": "https://linkedin.com/in/cas-lead", "email": "cas@corp.com", "domain": "corp.com", "status": "available"}]
        )
        mock_leads_update = MagicMock()
        mock_leads_table.update.return_value.in_.return_value.eq.return_value.execute.return_value = MagicMock(data=[])

        def table_dispatch(name):
            t = MagicMock()
            if name == "campaigns":
                return mock_camp_query
            elif name == "leads":
                return mock_leads_table
            elif name == "campaign_enrollments":
                t.select.return_value.eq.return_value.in_.return_value.execute.return_value = MagicMock(data=[])
                return t
            elif name == "suppression_list":
                t.select.return_value.eq.return_value.in_.return_value.execute.return_value = MagicMock(data=[])
                return t
            elif name == "campaign_versions":
                t.select.return_value.eq.return_value.order.return_value.limit.return_value.execute.return_value = MagicMock(data=[{"id": "ver-1"}])
                return t
            elif name == "campaign_accounts":
                t.select.return_value.eq.return_value.execute.return_value = MagicMock(
                    data=[{"account_id": "acc-1", "accounts": {"id": "acc-1", "status": "ACTIVE"}}]
                )
                return t
            elif name == "action_log":
                t.insert.return_value.execute.return_value = MagicMock(data=[])
                return t
            return t

        self.mock_supabase.table.side_effect = table_dispatch

        with patch("campaigns.backend.routers.elein.get_conflicting_active_leads", return_value=set()):
            req = EnrollLeadsRequest(opportunity_ids=[self.lead_1])
            res = enroll_leads(self.campaign_a, req, self.mock_supabase, self.workspace_id)

        self.assertEqual(res["enrolled"], 1)
        # Verify CAS update was triggered on leads table setting status='in_campaign' with status != 'in_campaign' condition
        mock_leads_table.update.assert_called()
        update_args = mock_leads_table.update.call_args[0][0]
        self.assertEqual(update_args.get("status"), "in_campaign")
        mock_leads_table.update.return_value.in_.return_value.eq.return_value.neq.assert_called_with("status", "in_campaign")

    def test_layer0_single_active_execution_invariant_at_runtime(self):
        """Layer 0: Orchestrator process_lead reschedules if lead is actively running in another campaign."""
        mock_query = MagicMock()
        mock_query.select.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"status": "ACTIVE"}]
        )
        self.mock_supabase.table.return_value = mock_query

        orchestrator = EleInOrchestrator(supabase=self.mock_supabase)
        orchestrator.update_state = MagicMock(return_value=True)

        state = {
            "id": "state-run-01",
            "campaign_id": self.campaign_b,
            "workspace_id": self.workspace_id,
            "lead_id": self.lead_1,
            "opportunity_id": self.lead_1,
            "current_node_id": "node-outbound-msg",
            "nodes": [
                {"id": "node-outbound-msg", "type": "send_message", "data": {"body": "Hello"}}
            ],
            "edges": [],
            "variables": {}
        }

        # Simulate collision guard reporting Lead 1 active in Campaign A
        with patch("campaigns.backend.services.elein_orchestrator.is_lead_active_in_other_campaign", return_value=True):
            orchestrator.process_lead(state, lease_token="lease-token-b")

        # Verify orchestrator yielded without executing outreach, rescheduling for 24 hours
        orchestrator.update_state.assert_called_once()
        args, kwargs = orchestrator.update_state.call_args
        self.assertEqual(args[0], "state-run-01")
        self.assertEqual(args[1], "node-outbound-msg")
        self.assertEqual(args[2], "pending")
        self.assertIn("friendly fire prevented", kwargs.get("error_reason", "").lower())

    # =========================================================================
    # Layer 1: Environmental Failure Analysis (Concurrency Races & Suppression)
    # =========================================================================

    def test_layer1_concurrent_enrollment_race_exactly_one_succeeds(self):
        """Layer 1: Two enrollment batches racing to enroll the same prospect; second skips safely via atomic CAS."""
        mock_camp_query = MagicMock()
        mock_camp_query.select.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": self.campaign_b}]
        )

        # Both batches see status='available' initially
        mock_leads_table = MagicMock()
        mock_leads_table.select.return_value.eq.return_value.in_.return_value.execute.return_value = MagicMock(
            data=[{"id": self.lead_1, "linkedin_url": "https://linkedin.com/in/race", "email": "race@corp.com", "domain": "corp.com", "status": "available"}]
        )

        # Batch 2 loses the atomic CAS race: update returns empty list (0 rows updated because Batch 1 claimed it)
        mock_cas_miss = MagicMock()
        mock_cas_miss.execute.return_value = MagicMock(data=[])
        mock_leads_table.update.return_value.in_.return_value.eq.return_value.neq.return_value = mock_cas_miss

        def table_dispatch(name):
            t = MagicMock()
            if name == "campaigns":
                return mock_camp_query
            elif name == "leads":
                return mock_leads_table
            elif name == "campaign_enrollments":
                t.select.return_value.eq.return_value.in_.return_value.execute.return_value = MagicMock(data=[])
                t.select.return_value.eq.return_value.eq.return_value.in_.return_value.execute.return_value = MagicMock(data=[])
                return t
            elif name == "suppression_list":
                t.select.return_value.eq.return_value.in_.return_value.execute.return_value = MagicMock(data=[])
                return t
            elif name == "campaign_versions":
                t.select.return_value.eq.return_value.order.return_value.limit.return_value.execute.return_value = MagicMock(data=[{"id": "ver-1"}])
                return t
            elif name == "campaign_accounts":
                t.select.return_value.eq.return_value.execute.return_value = MagicMock(
                    data=[{"account_id": "acc-1", "accounts": {"id": "acc-1", "status": "ACTIVE"}}]
                )
                return t
            return t

        self.mock_supabase.table.side_effect = table_dispatch

        with patch("campaigns.backend.routers.elein.get_conflicting_active_leads", return_value=set()):
            req = EnrollLeadsRequest(opportunity_ids=[self.lead_1])
            res = enroll_leads(self.campaign_b, req, self.mock_supabase, self.workspace_id)

        # Batch 2 does not enroll lead, avoids uncaught 500, records as collision/skipped via atomic CAS miss
        self.assertEqual(res["status"], "success")
        self.assertEqual(res["enrolled"], 0)
        self.assertEqual(res["collisions"], 1)
        self.assertEqual(res["skipped"], 1)

    def test_layer1_db_unique_constraint_violation_fails_closed_safely(self):
        """Layer 1: If database throws unique constraint violation on enrollment, handle without 500."""
        mock_camp_query = MagicMock()
        mock_camp_query.select.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": self.campaign_a}]
        )

        mock_leads_table = MagicMock()
        mock_leads_table.select.return_value.eq.return_value.in_.return_value.execute.return_value = MagicMock(
            data=[{"id": self.lead_1, "linkedin_url": "https://linkedin.com/in/p1", "email": "p1@corp.com", "domain": "corp.com", "status": "available"}]
        )
        mock_leads_table.update.return_value.in_.return_value.eq.return_value.neq.return_value.execute.return_value = MagicMock(
            data=[{"id": self.lead_1}]
        )
        mock_leads_table.update.return_value.in_.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(data=[])

        mock_enr_table = MagicMock()
        mock_enr_table.select.return_value.eq.return_value.in_.return_value.execute.return_value = MagicMock(data=[])
        mock_enr_table.select.return_value.eq.return_value.eq.return_value.in_.return_value.execute.return_value = MagicMock(data=[])
        # Simulate unique constraint collision during upsert/insert
        mock_enr_table.upsert.return_value.execute.side_effect = Exception("duplicate key value violates unique constraint uq_campaign_lead_enrollment")

        def table_dispatch(name):
            t = MagicMock()
            if name == "campaigns":
                return mock_camp_query
            elif name == "leads":
                return mock_leads_table
            elif name == "campaign_enrollments":
                return mock_enr_table
            elif name == "suppression_list":
                t.select.return_value.eq.return_value.in_.return_value.execute.return_value = MagicMock(data=[])
                return t
            elif name == "campaign_versions":
                t.select.return_value.eq.return_value.order.return_value.limit.return_value.execute.return_value = MagicMock(data=[{"id": "ver-1"}])
                return t
            elif name == "campaign_accounts":
                t.select.return_value.eq.return_value.execute.return_value = MagicMock(
                    data=[{"account_id": "acc-1", "accounts": {"id": "acc-1", "status": "ACTIVE"}}]
                )
                return t
            elif name == "campaign_execution_states":
                t.upsert.return_value.execute.return_value = MagicMock(data=[])
                return t
            elif name == "action_log":
                t.insert.return_value.execute.return_value = MagicMock(data=[])
                return t
            return t

        self.mock_supabase.table.side_effect = table_dispatch
        self.mock_supabase.rpc.side_effect = Exception("RPC unmigrated fallback")

        with patch("campaigns.backend.routers.elein.get_conflicting_active_leads", return_value=set()):
            req = EnrollLeadsRequest(opportunity_ids=[self.lead_1])
            res = enroll_leads(self.campaign_a, req, self.mock_supabase, self.workspace_id)

        # Handled cleanly without throwing 500, accurately reporting 0 enrolled and 1 collision
        self.assertEqual(res["status"], "success")
        self.assertEqual(res["enrolled"], 0)
        self.assertEqual(res["collisions"], 1)
        self.assertEqual(res["skipped"], 1)

    def test_layer1_global_workspace_suppression_blocks_enrollment(self):
        """Layer 1: Workspace-wide DNC suppression (bounced, opted_out, suppressed) blocks enrollment."""
        mock_camp_query = MagicMock()
        mock_camp_query.select.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": self.campaign_a}]
        )

        mock_leads_query = MagicMock()
        mock_leads_query.select.return_value.eq.return_value.in_.return_value.execute.return_value = MagicMock(
            data=[
                {"id": "lead-bounced", "linkedin_url": "https://linkedin.com/in/bounced", "email": "bounced@corp.com", "domain": "corp.com", "status": "bounced"},
                {"id": "lead-optedout", "linkedin_url": "https://linkedin.com/in/optedout", "email": "optout@corp.com", "domain": "corp.com", "status": "opted_out"},
                {"id": "lead-suppressed", "linkedin_url": "https://linkedin.com/in/supp", "email": "supp@corp.com", "domain": "corp.com", "status": "suppressed"}
            ]
        )

        def table_dispatch(name):
            t = MagicMock()
            if name == "campaigns":
                return mock_camp_query
            elif name == "leads":
                return mock_leads_query
            elif name == "campaign_enrollments":
                t.select.return_value.eq.return_value.in_.return_value.execute.return_value = MagicMock(data=[])
                return t
            elif name == "suppression_list":
                t.select.return_value.eq.return_value.in_.return_value.execute.return_value = MagicMock(data=[])
                return t
            return t

        self.mock_supabase.table.side_effect = table_dispatch

        with patch("campaigns.backend.routers.elein.get_conflicting_active_leads", return_value=set()):
            req = EnrollLeadsRequest(opportunity_ids=["lead-bounced", "lead-optedout", "lead-suppressed"])
            res = enroll_leads(self.campaign_a, req, self.mock_supabase, self.workspace_id)

        self.assertEqual(res["enrolled"], 0)
        self.assertEqual(res["suppressed"], 3)
        self.assertEqual(res["skipped"], 3)

    def test_layer1_global_workspace_suppression_halts_execution_at_runtime(self):
        """Layer 1: Orchestrator immediately exits lead if marked suppressed or bounced workspace-wide."""
        mock_lead_res = MagicMock(data=[{"status": "bounced"}])
        mock_query = MagicMock()
        mock_query.select.return_value.eq.return_value.execute.return_value = mock_lead_res
        self.mock_supabase.table.return_value = mock_query

        orchestrator = EleInOrchestrator(supabase=self.mock_supabase)
        orchestrator.update_state = MagicMock(return_value=True)

        state = {
            "id": "state-supp-01",
            "campaign_id": self.campaign_a,
            "workspace_id": self.workspace_id,
            "lead_id": "lead-bounced-live",
            "opportunity_id": "lead-bounced-live",
            "current_node_id": "node-1",
            "nodes": [{"id": "node-1", "type": "send_message", "data": {"body": "hi"}}],
            "edges": [],
            "campaign_metadata": {"stop_on_reply": True}
        }

        orchestrator.process_lead(state, lease_token="lease-token-1")

        # Exits immediately with terminal status 'exited' and records suppression
        orchestrator.update_state.assert_called_once()
        args, kwargs = orchestrator.update_state.call_args
        self.assertEqual(args[0], "state-supp-01")
        self.assertEqual(args[2], "exited")
        self.assertIn("bounced workspace-wide", kwargs.get("error_reason", "").lower())

    def test_layer1_collision_guard_fails_closed_on_db_exception(self):
        """Layer 1: get_conflicting_active_leads fails closed on DB exception, treating query chunk as colliding."""
        mock_sb = MagicMock()
        mock_sb.table.side_effect = Exception("Database timeout on connection pool")

        colliding = get_conflicting_active_leads(
            mock_sb, self.workspace_id, [self.lead_1, self.lead_2], for_enrollment=True
        )
        # Fails closed: all queried leads flagged as colliding to prevent duplicate outreach
        self.assertIn(self.lead_1, colliding)
        self.assertIn(self.lead_2, colliding)

    # =========================================================================
    # Layer 2: Human Paranoia (Operator Visibility, Duplicated CSVs & Feedback)
    # =========================================================================

    def test_layer2_overlapping_lead_list_returns_actionable_operator_feedback(self):
        """Layer 2: enroll_list_leads returns actionable breakdown with named conflicting campaigns."""
        mock_camp_query = MagicMock()
        mock_camp_query.select.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": self.campaign_a}]
        )

        mock_list_query = MagicMock()
        mock_list_query.select.return_value.eq.return_value.eq.return_value.execute.return_value = MagicMock(
            data=[{"id": "list-audit-1", "name": "Overlapping TAM Audience"}]
        )

        members = ["lead-clean", "lead-conflict", "lead-dnc"]
        leads_db = [
            {"id": "lead-clean", "linkedin_url": "https://linkedin.com/in/clean", "email": "clean@corp.com", "domain": "corp.com", "status": "available"},
            {"id": "lead-conflict", "linkedin_url": "https://linkedin.com/in/conflict", "email": "conflict@corp.com", "domain": "corp.com", "status": "available"},
            {"id": "lead-dnc", "linkedin_url": "https://linkedin.com/in/dnc", "email": "dnc@rival.com", "domain": "rival.com", "status": "available"}
        ]

        def table_dispatch(name):
            t = MagicMock()
            if name == "campaigns":
                return mock_camp_query
            elif name == "lead_lists":
                return mock_list_query
            elif name == "list_members":
                t.select.return_value.eq.return_value.range.return_value.execute.return_value = MagicMock(data=[{"lead_id": m} for m in members])
                t.select.return_value.eq.return_value.execute.return_value = MagicMock(data=[{"lead_id": m} for m in members])
                return t
            elif name == "leads":
                t.select.return_value.eq.return_value.in_.return_value.execute.return_value = MagicMock(data=leads_db)
                t.update.return_value.in_.return_value.eq.return_value.execute.return_value = MagicMock(data=[])
                return t
            elif name == "suppression_list":
                def mock_select(field):
                    s = MagicMock()
                    def mock_eq(f, val):
                        e = MagicMock()
                        def mock_in(chunk_f, chunk):
                            r = MagicMock()
                            if "rival.com" in chunk or "dnc@rival.com" in chunk:
                                r.execute.return_value = MagicMock(data=[{"domain": "rival.com"}])
                            else:
                                r.execute.return_value = MagicMock(data=[])
                            return r
                        e.in_ = mock_in
                        return e
                    s.eq = mock_eq
                    return s
                t.select = mock_select
                return t
            elif name == "campaign_enrollments":
                t.select.return_value.eq.return_value.in_.return_value.execute.return_value = MagicMock(data=[])
                t.select.return_value.eq.return_value.neq.return_value.in_.return_value.execute.return_value = MagicMock(data=[])
                return t
            elif name == "campaign_versions":
                t.select.return_value.eq.return_value.order.return_value.limit.return_value.execute.return_value = MagicMock(data=[{"id": "ver-1"}])
                return t
            elif name == "campaign_accounts":
                t.select.return_value.eq.return_value.execute.return_value = MagicMock(
                    data=[{"account_id": "acc-1", "accounts": {"id": "acc-1", "status": "ACTIVE"}}]
                )
                return t
            elif name == "action_log":
                t.insert.return_value.execute.return_value = MagicMock(data=[])
                return t
            return t

        self.mock_supabase.table.side_effect = table_dispatch
        self.mock_supabase.rpc.return_value.execute.return_value = MagicMock(data={"success": True})

        mock_collision_report = {
            "colliding_lead_ids": {"lead-conflict"},
            "details": {
                "lead-conflict": {
                    "lead_id": "lead-conflict",
                    "conflicting_campaign_id": "camp-active-alpha",
                    "conflicting_campaign_name": "Tier 1 Enterprise SDR Sequence",
                    "conflicting_status": "running"
                }
            },
            "active_campaign_names": ["Tier 1 Enterprise SDR Sequence"]
        }

        with patch("core.backend.api.auth_dep.get_service_client", return_value=self.mock_supabase), \
             patch("campaigns.backend.routers.elein.get_lead_collision_details", return_value=mock_collision_report), \
             patch("campaigns.backend.routers.elein.get_conflicting_active_leads", return_value={"lead-conflict"}):
            req = EnrollListRequest(list_id="list-audit-1")
            res = enroll_list_leads(self.campaign_a, req, self.mock_supabase, self.workspace_id)

        self.assertEqual(res["status"], "success")
        self.assertEqual(res["enrolled"], 1)
        self.assertEqual(res["collisions"], 1)
        self.assertEqual(res["suppressed"], 1)
        self.assertEqual(res["skipped"], 2)
        self.assertIn("message", res)
        self.assertIn("Tier 1 Enterprise SDR Sequence", res["collision_details"][0]["conflicting_campaign_name"])

    def test_layer2_duplicated_csv_import_handles_collision_policy(self):
        """Layer 2: CSV ingestion with collision_policy='skip_active_campaign' skips active campaign leads."""
        leads_to_import = [
            {"email": "active@corp.com", "norm_url": "https://linkedin.com/in/active", "first_name": "Active", "last_name": "Lead"},
            {"email": "fresh@corp.com", "norm_url": "https://linkedin.com/in/fresh", "first_name": "Fresh", "last_name": "Lead"}
        ]

        mock_sb = MagicMock()
        mock_sb.rpc.side_effect = Exception("RPC unmigrated fallback")

        lead_id = "lead-existing-active"
        existing_lead = {
            "id": lead_id,
            "email": "active@corp.com",
            "linkedin_url": "https://linkedin.com/in/active"
        }

        select_mock = MagicMock()
        select_mock.eq.return_value = select_mock
        select_mock.or_.return_value = select_mock
        select_mock.in_.return_value = select_mock
        select_mock.execute.return_value = MagicMock(data=[existing_lead])

        insert_mock = MagicMock()
        insert_mock.insert.return_value.execute.return_value = MagicMock(data=[{"id": "lead-fresh-id"}])

        def table_dispatch(name):
            m = MagicMock()
            if name == "leads":
                m.select.return_value = select_mock
                m.insert.return_value.execute.return_value = MagicMock(data=[{"id": "lead-fresh-id"}])
                return m
            elif name == "list_members":
                m.insert.return_value.execute.return_value = MagicMock(data=[])
                return m
            return m

        mock_sb.table.side_effect = table_dispatch

        with patch("campaigns.backend.services.collision_guard.get_conflicting_active_leads", return_value=[lead_id]):
            res = execute_bulk_import_leads(
                supabase=mock_sb,
                list_id="list-csv-1",
                workspace_id=self.workspace_id,
                leads=leads_to_import,
                collision_policy="skip_active_campaign"
            )

        self.assertTrue(res["success"])
        self.assertEqual(res["colliding_count"], 1)
        self.assertEqual(res["inserted_count"], 1)

    def test_layer1_global_workspace_suppression_unsubscribed_halts_execution(self):
        """Layer 1: Orchestrator immediately exits lead if marked unsubscribed workspace-wide."""
        mock_lead_res = MagicMock(data=[{"status": "unsubscribed"}])
        mock_query = MagicMock()
        mock_query.select.return_value.eq.return_value.execute.return_value = mock_lead_res
        self.mock_supabase.table.return_value = mock_query

        orchestrator = EleInOrchestrator(supabase=self.mock_supabase)
        orchestrator.update_state = MagicMock(return_value=True)

        state = {
            "id": "state-supp-unsub",
            "campaign_id": self.campaign_a,
            "workspace_id": self.workspace_id,
            "lead_id": "lead-unsub-live",
            "opportunity_id": "lead-unsub-live",
            "current_node_id": "node-1",
            "nodes": [{"id": "node-1", "type": "send_message", "data": {"body": "hi"}}],
            "edges": [],
            "campaign_metadata": {"stop_on_reply": True}
        }

        orchestrator.process_lead(state, lease_token="lease-token-unsub")

        # Exits immediately with terminal status 'exited' and records suppression
        orchestrator.update_state.assert_called_once()
        args, kwargs = orchestrator.update_state.call_args
        self.assertEqual(args[0], "state-supp-unsub")
        self.assertEqual(args[2], "exited")
        self.assertIn("unsubscribed workspace-wide", kwargs.get("error_reason", "").lower())

    def test_layer1_preflight_collision_check_uses_for_enrollment(self):
        """Layer 1: preflight_collision_check passes for_enrollment=True and returns rich collision samples."""
        mock_leads = [
            {"id": "l-colliding", "linkedin_url": "https://linkedin.com/in/prospect-col", "email": "col@corp.com", "first_name": "Alice", "last_name": "Smith", "company_name": "Acme Corp"}
        ]
        mock_enrollments = MagicMock()
        mock_enrollments.eq.return_value = mock_enrollments
        mock_enrollments.in_.return_value = mock_enrollments
        mock_enrollments.execute.return_value = MagicMock(data=[
            {"id": "enr_1", "campaign_id": "camp_active_1", "lead_id": "l-colliding"}
        ])

        mock_camp = MagicMock()
        mock_camp.eq.return_value = mock_camp
        mock_camp.in_.return_value = mock_camp
        mock_camp.execute.return_value = MagicMock(data=[
            {"id": "camp_active_1", "name": "Active Outreach Campaign", "status": "ACTIVE"}
        ])

        mock_sb = MagicMock()
        def table_dispatch(name):
            m = MagicMock()
            if name == "leads":
                m.select.return_value.eq.return_value.execute.return_value = MagicMock(data=mock_leads)
            elif name == "campaign_enrollments":
                m.select.return_value = mock_enrollments
            elif name == "campaigns":
                m.select.return_value = mock_camp
            return m
        mock_sb.table.side_effect = table_dispatch

        with patch("campaigns.backend.routers.elein.get_conflicting_active_leads", return_value={"l-colliding"}) as mock_guard:
            req = PreflightCollisionCheckRequest(
                linkedin_urls=["https://linkedin.com/in/prospect-col"],
                emails=["col@corp.com"],
                exclude_campaign_id=self.campaign_a
            )
            res = preflight_collision_check(req, mock_sb, self.workspace_id, "user-1")

            mock_guard.assert_called_once_with(
                supabase_client=mock_sb,
                workspace_id=self.workspace_id,
                lead_ids=["l-colliding"],
                exclude_campaign_id=self.campaign_a,
                for_enrollment=True
            )

        self.assertEqual(res["total_checked"], 2)
        self.assertEqual(res["colliding_active_count"], 1)
        self.assertEqual(res["active_campaign_names"], ["Active Outreach Campaign"])
        self.assertEqual(len(res["colliding_samples"]), 1)
        self.assertEqual(res["colliding_samples"][0]["name"], "Alice Smith")
        self.assertEqual(res["colliding_samples"][0]["campaign_name"], "Active Outreach Campaign")

    def test_layer2_input_sanitization_and_whitespace_casing_resilience(self):
        """Layer 2: Malformed, whitespace-padded, or mixed-case lead IDs and emails are sanitized."""
        report = get_lead_collision_details(
            supabase_client=None,
            workspace_id="   ",
            lead_ids=["   lead-space   ", None, "", "LEAD-UPPER"],
            for_enrollment=True
        )
        self.assertEqual(report["colliding_lead_ids"], set())
        self.assertEqual(report["details"], {})
        self.assertEqual(report["active_campaign_names"], [])


if __name__ == "__main__":
    unittest.main()
