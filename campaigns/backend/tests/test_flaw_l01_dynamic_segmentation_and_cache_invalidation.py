"""
test_flaw_l01_dynamic_segmentation_and_cache_invalidation.py — Flaw L-01 Test Suite.
Dynamic Lead Segmentation Filter Cache Invalidation & Stale Enrollment Drift.

Rigorously engineered and verified under the Three-Layer Logic Architecture (Paranoia Framework):
- Layer 0: The Foundational Layer (Rule validation, deterministic pagination, pre-enrollment sync).
- Layer 1: Environmental Failure Analysis (Real-time membership reconciliation, in-flight orchestrator drift guard, executor assertion).
- Layer 2: Human Paranoia (Contradiction detection in ALL blocks, impossible numeric bounds, high/zero volume operator warnings, HTTP 422 rejection).

Strict zero-emoji compliance verified across all tests and assertions.
"""

import unittest
from unittest.mock import MagicMock, patch, call
from typing import Dict, Any, List

from leads.backend.services.lead_segmentation_service import (
    validate_dynamic_rule_config,
    preview_dynamic_segment,
    reconcile_lead_dynamic_memberships,
    evaluate_lead_against_rules,
    SENIORITY_C_SUITE,
    SENIORITY_CONTRIBUTOR,
    SENIORITY_VP,
    COMPANY_SIZE_1_10,
    COMPANY_SIZE_5001_PLUS
)
from campaigns.backend.routers.elein import _fetch_all_list_members, enroll_list_leads, EnrollListRequest


class TestFlawL01DynamicSegmentationAndCacheInvalidation(unittest.TestCase):
    """Crucible verification suite for Flaw L-01."""

    def setUp(self):
        self.workspace_id = "ws_flaw_l01_test"
        self.list_id = "list_dynamic_flaw_l01"
        self.campaign_id = "camp_flaw_l01_target"
        self.mock_supabase = MagicMock()

    # =========================================================================
    # Layer 0: The Foundational Layer
    # =========================================================================

    def test_layer0_validate_dynamic_rule_config_valid_payload(self):
        """Layer 0: Validates proper AST rule payload with match_type ALL and valid conditions."""
        valid_config = {
            "match_type": "ALL",
            "conditions": [
                {"field": "seniority", "operator": "in", "value": ["c_suite", "vp"]},
                {"field": "company_size", "operator": "equals", "value": "51-200"},
                {"field": "intent_score", "operator": ">=", "value": 75.0}
            ]
        }
        is_valid, errors, warnings = validate_dynamic_rule_config(valid_config)
        self.assertTrue(is_valid)
        self.assertEqual(len(errors), 0)

    def test_layer0_validate_dynamic_rule_config_rejects_unknown_fields_and_operators(self):
        """Layer 0: Rejects unknown fields and unknown operators with explicit descriptive errors."""
        invalid_config = {
            "match_type": "ALL",
            "conditions": [
                {"field": "crypto_wallet_balance", "operator": "equals", "value": "100"},
                {"field": "seniority", "operator": "quantum_entangle", "value": "c_suite"}
            ]
        }
        is_valid, errors, warnings = validate_dynamic_rule_config(invalid_config)
        self.assertFalse(is_valid)
        self.assertTrue(any("unknown field 'crypto_wallet_balance'" in e for e in errors))
        self.assertTrue(any("unknown operator 'quantum_entangle'" in e for e in errors))

    def test_layer0_validate_dynamic_rule_config_rejects_empty_substring_targets(self):
        """Layer 0: Rejects contains, starts_with, ends_with when target string is empty or whitespace."""
        bad_substring_config = {
            "match_type": "ALL",
            "conditions": [
                {"field": "job_title", "operator": "contains", "value": "   "},
                {"field": "company_name", "operator": "starts_with", "value": ""}
            ]
        }
        is_valid, errors, warnings = validate_dynamic_rule_config(bad_substring_config)
        self.assertFalse(is_valid)
        self.assertEqual(len(errors), 2)
        self.assertTrue(all("cannot have an empty target string" in e for e in errors))

    def test_layer0_fetch_all_list_members_fail_closed_on_offset_pagination_error(self):
        """Layer 0: _fetch_all_list_members raises RuntimeError if pagination fails at offset > 0."""
        mock_client = MagicMock()
        mock_table = MagicMock()
        mock_client.table.return_value = mock_table
        mock_table.select.return_value = mock_table
        mock_table.eq.return_value = mock_table
        mock_table.range.return_value = mock_table

        # First page (offset 0) succeeds with 1000 items, second page (offset 1000) raises exception
        page1 = MagicMock(data=[{"opportunity_id": f"opp_{i}"} for i in range(1000)])
        mock_table.execute.side_effect = [page1, RuntimeError("Network partition on page 2")]

        with self.assertRaises(RuntimeError) as ctx:
            _fetch_all_list_members(mock_client, self.list_id)

        self.assertIn("Failed to fetch complete list members", str(ctx.exception))
        self.assertIn("Aborting enrollment to prevent partial audience truncation", str(ctx.exception))

    def test_layer0_enroll_list_leads_auto_syncs_dynamic_list_before_enrollment(self):
        """Layer 0: enroll_list_leads invokes sync_dynamic_segment_members before enrolling if list is dynamic."""
        mock_client = MagicMock()
        mock_table = MagicMock()
        mock_client.table.return_value = mock_table
        mock_table.select.return_value = mock_table
        mock_table.eq.return_value = mock_table
        mock_table.range.return_value = mock_table

        # Mock campaign check
        camp_mock = MagicMock(data=[{"id": self.campaign_id}])
        # Mock lead_lists check returning a dynamic list
        list_mock = MagicMock(data=[{
            "id": self.list_id,
            "name": "Dynamic VIPs",
            "type": "dynamic",
            "metadata": {"dynamic_rules": {"match_type": "ALL", "conditions": [{"field": "seniority", "operator": "equals", "value": "c_suite"}]}}
        }])
        # Mock members query
        members_mock = MagicMock(data=[{"opportunity_id": "lead_100"}])

        mock_table.execute.side_effect = [
            camp_mock,     # campaigns select
            list_mock,     # lead_lists select
            members_mock,  # list_members select
            MagicMock(data=[]), # campaign_enrollments
            MagicMock(data=[{"id": "lead_100", "status": "extracted", "linkedin_url": "https://linkedin.com/in/lead100", "email": "lead@test.com"}]), # leads
            MagicMock(data=[]), # suppression linkedin
            MagicMock(data=[]), # suppression email
            MagicMock(data=[{"id": "ver_1"}]), # campaign_versions
            MagicMock(data=[{"account_id": "acc_1", "accounts": {"id": "acc_1", "status": "ACTIVE"}}]), # campaign_accounts
            MagicMock(data=[{"id": "lead_100"}]), # leads update
            MagicMock(data=[]), # campaign_enrollments upsert
            MagicMock(data=[]), # campaign_execution_states upsert
            MagicMock(data=[])  # action_log insert
        ]

        body = EnrollListRequest(list_id=self.list_id)

        with patch("leads.backend.services.lead_segmentation_service.sync_dynamic_segment_members") as mock_sync:
            with patch("campaigns.backend.routers.elein._resolve_conflicting_active_leads_fn", return_value=lambda *a, **k: set()):
                with patch("campaigns.backend.routers.elein._resolve_lead_collision_details_fn", return_value=lambda *a, **k: {"colliding_lead_ids": set(), "details": {}}):
                    res = enroll_list_leads(self.campaign_id, body, supabase=mock_client, workspace_id=self.workspace_id)
                    mock_sync.assert_called_once_with(
                        list_id=self.list_id,
                        workspace_id=self.workspace_id,
                        supabase=mock_client,
                        auto_enroll=False
                    )
                    self.assertEqual(res["status"], "success")

    # =========================================================================
    # Layer 1: Environmental Failure Analysis
    # =========================================================================

    def test_layer1_reconcile_lead_dynamic_memberships_adds_newly_qualifying_leads(self):
        """Layer 1: reconcile_lead_dynamic_memberships adds newly qualifying leads to list_members and updates row_count."""
        mock_client = MagicMock()
        mock_table = MagicMock()
        mock_client.table.return_value = mock_table
        mock_table.select.return_value = mock_table
        mock_table.eq.return_value = mock_table
        mock_table.in_.return_value = mock_table
        mock_table.upsert.return_value = mock_table
        mock_table.update.return_value = mock_table

        # 1. Fetch leads: lead promoted to Chief Technology Officer (c_suite)
        lead_data = [{
            "id": "lead_promoted_1",
            "workspace_id": self.workspace_id,
            "job_title": "Chief Technology Officer",
            "company_size": "51-200",
            "status": "extracted",
            "metadata": {}
        }]
        # 2. Fetch dynamic lists: list targeting c_suite
        list_data = [{
            "id": self.list_id,
            "name": "C-Suite Segment",
            "type": "dynamic",
            "metadata": {
                "dynamic_rules": {
                    "match_type": "ALL",
                    "conditions": [{"field": "seniority", "operator": "equals", "value": "c_suite"}]
                }
            },
            "row_count": 0
        }]
        # 3. Current membership in list: empty (not yet a member)
        mem_data = []

        mock_table.execute.side_effect = [
            MagicMock(data=lead_data), # leads
            MagicMock(data=list_data), # lead_lists
            MagicMock(data=mem_data),  # list_members select
            MagicMock(data=[]),        # list_members upsert
            MagicMock(count=1),        # list_members count
            MagicMock(data=[])         # lead_lists update row_count
        ]

        result = reconcile_lead_dynamic_memberships(
            workspace_id=self.workspace_id,
            lead_ids=["lead_promoted_1"],
            supabase=mock_client
        )

        self.assertEqual(result["status"], "success")
        self.assertEqual(result["total_added"], 1)
        self.assertEqual(result["total_removed"], 0)
        # Verify list_members upsert was called with lead_promoted_1
        mock_table.upsert.assert_called_once_with(
            [{"workspace_id": self.workspace_id, "list_id": self.list_id, "opportunity_id": "lead_promoted_1"}],
            on_conflict="list_id,opportunity_id",
            ignore_duplicates=True
        )

    def test_layer1_reconcile_lead_dynamic_memberships_removes_disqualified_leads(self):
        """Layer 1: reconcile_lead_dynamic_memberships deletes disqualified leads and auto-pauses in target campaign."""
        mock_client = MagicMock()
        mock_table = MagicMock()
        mock_client.table.return_value = mock_table
        mock_table.select.return_value = mock_table
        mock_table.eq.return_value = mock_table
        mock_table.in_.return_value = mock_table
        mock_table.delete.return_value = mock_table
        mock_table.update.return_value = mock_table

        # 1. Lead changed job to Intern (contributor)
        lead_data = [{
            "id": "lead_demoted_1",
            "workspace_id": self.workspace_id,
            "job_title": "Summer Intern",
            "company_size": "51-200",
            "status": "extracted",
            "metadata": {}
        }]
        # 2. Dynamic list targeting vp with auto_enroll_campaign_id
        list_data = [{
            "id": self.list_id,
            "name": "VP Segment",
            "type": "dynamic",
            "metadata": {
                "dynamic_rules": {
                    "match_type": "ALL",
                    "conditions": [{"field": "seniority", "operator": "equals", "value": "vp"}],
                    "auto_enroll_campaign_id": self.campaign_id
                },
                "auto_enroll_campaign_id": self.campaign_id
            },
            "row_count": 5
        }]
        # 3. Current membership: lead is currently in the list
        mem_data = [{"opportunity_id": "lead_demoted_1"}]

        mock_table.execute.side_effect = [
            MagicMock(data=lead_data), # leads
            MagicMock(data=list_data), # lead_lists
            MagicMock(data=mem_data),  # list_members select
            MagicMock(data=[]),        # list_members delete
            MagicMock(count=4),        # list_members count
            MagicMock(data=[])         # lead_lists update row_count
        ]

        with patch("campaigns.backend.routers.elein._pause_lead_execution_core", return_value={"paused_count": 1}) as mock_pause:
            result = reconcile_lead_dynamic_memberships(
                workspace_id=self.workspace_id,
                lead_ids=["lead_demoted_1"],
                supabase=mock_client
            )

            self.assertEqual(result["status"], "success")
            self.assertEqual(result["total_removed"], 1)
            self.assertEqual(result["total_auto_paused"], 1)
            mock_pause.assert_called_once_with(
                lead_id="lead_demoted_1",
                workspace_id=self.workspace_id,
                client=mock_client,
                status_override="paused",
                error_reason_override="Disqualified from dynamic segment (Lead attributes updated)",
                campaign_id=self.campaign_id
            )

    def test_layer1_in_flight_orchestrator_dynamic_segment_drift_protection(self):
        """Layer 1: Orchestrator process_lead detects lead attribute drift and exits lead before outbound touch."""
        from campaigns.backend.services.elein_orchestrator import EleInOrchestrator

        mock_supabase = MagicMock()
        orchestrator = EleInOrchestrator(supabase=mock_supabase)
        orchestrator.update_state = MagicMock()

        # Dynamic rules require c_suite
        dynamic_rules = {
            "match_type": "ALL",
            "conditions": [{"field": "seniority", "operator": "equals", "value": "c_suite"}]
        }

        # Execution state targeting send_email node
        state = {
            "id": "exec_state_drift_1",
            "campaign_id": self.campaign_id,
            "workspace_id": self.workspace_id,
            "lead_id": "lead_drift_1",
            "opportunity_id": "lead_drift_1",
            "current_node_id": "node_email_1",
            "variables": {"domain": "testcompany.com"},
            "nodes": [
                {"id": "node_email_1", "type": "send_email", "config": {"template": "Hello CEO!"}}
            ],
            "edges": [],
            "campaign_metadata": {
                "dynamic_rules": dynamic_rules,
                "stop_on_reply": False
            }
        }

        # Current lead in database changed job title to Account Executive (contributor, NOT c_suite)
        lead_row = {
            "id": "lead_drift_1",
            "workspace_id": self.workspace_id,
            "job_title": "Account Executive",
            "status": "extracted",
            "metadata": {}
        }

        # Orchestrator campaign check & dynamic segment check
        def table_router(name):
            t = MagicMock()
            t.select.return_value = t
            t.eq.return_value = t
            t.limit.return_value = t
            if name == "campaigns":
                t.execute.return_value = MagicMock(data=[{"status": "ACTIVE"}])
            elif name == "leads":
                t.execute.return_value = MagicMock(data=[lead_row])
            else:
                t.execute.return_value = MagicMock(data=[])
            return t

        mock_supabase.table.side_effect = table_router

        with patch("campaigns.backend.services.elein_orchestrator.is_lead_active_in_other_campaign", return_value=False):
            with patch("campaigns.backend.services.elein_orchestrator.check_company_domain_exclusivity", return_value={"collision_detected": False}):
                orchestrator.process_lead(state, lease_token="valid_token_123")

                # Verify orchestrator exited the lead without calling execute_node_action
                orchestrator.update_state.assert_called_once_with(
                    "exec_state_drift_1",
                    "node_email_1",
                    "exited",
                    None,
                    "valid_token_123",
                    error_reason="Disqualified: Lead attributes no longer match campaign dynamic segment criteria",
                    enrollment_id=None
                )

    def test_layer1_in_flight_executor_segment_assertion_defense_in_depth(self):
        """Layer 1: Node executor asserts dynamic segment qualification before making external calls."""
        from campaigns.backend.services.elein_executor import EleInNodeExecutor

        mock_supabase = MagicMock()
        executor = EleInNodeExecutor(supabase_client=mock_supabase, workspace_id=self.workspace_id)
        executor._release_limit = MagicMock()

        dynamic_rules = {
            "match_type": "ALL",
            "conditions": [{"field": "seniority", "operator": "equals", "value": "c_suite"}]
        }

        # Lead data passed in data has job_title SDR (contributor)
        disqualified_lead = {
            "id": "lead_disqualified_exec",
            "job_title": "Sales Development Rep",
            "company_size": "51-200"
        }

        data = {
            "dynamic_rules": dynamic_rules,
            "lead": disqualified_lead,
            "template": "Hello {{first_name}}"
        }

        res = executor.execute("send_email", data, linkedin_url="https://linkedin.com/in/sdr")

        self.assertEqual(res["status"], "disqualified")
        self.assertEqual(res["reason"], "dynamic_segment_disqualified")
        self.assertEqual(res["branch"], "Failed")
        executor._release_limit.assert_called_once()

    def test_layer1_bulk_import_triggers_reconcile_lead_dynamic_memberships(self):
        """Layer 1: execute_bulk_import_leads triggers reconcile_lead_dynamic_memberships for imported leads."""
        from leads.backend.services.lead_ingestion_service import execute_bulk_import_leads

        mock_supabase = MagicMock()
        mock_table = MagicMock()
        mock_supabase.table.return_value = mock_table
        mock_table.select.return_value = mock_table
        mock_table.eq.return_value = mock_table
        mock_table.in_.return_value = mock_table
        mock_table.insert.return_value = mock_table
        mock_table.execute.return_value = MagicMock(data=[])
        mock_supabase.rpc().execute.return_value = MagicMock(data={"inserted_count": 1, "duplicate_count": 0})

        raw_leads = [
            {"email": "carol@acme.com", "first_name": "Carol", "job_title": "VP Marketing", "company": "Acme"}
        ]

        with patch("leads.backend.services.lead_segmentation_service.reconcile_lead_dynamic_memberships") as mock_reconcile:
            with patch("leads.backend.services.suppression_service.check_lead_suppression", return_value={"suppressed": False}):
                execute_bulk_import_leads(
                    supabase=mock_supabase,
                    list_id=self.list_id,
                    workspace_id=self.workspace_id,
                    leads=raw_leads
                )
                mock_reconcile.assert_called_once()
                reconcile_call_kwargs = mock_reconcile.call_args[1]
                self.assertEqual(reconcile_call_kwargs["workspace_id"], self.workspace_id)
                self.assertTrue(len(reconcile_call_kwargs["lead_ids"]) > 0)

    # =========================================================================
    # Layer 2: Human Paranoia (The Human Error Element)
    # =========================================================================

    def test_layer2_validate_rule_config_detects_contradictory_seniority_in_all_block(self):
        """Layer 2: Flags contradictory seniority values in an ALL block (e.g. c_suite AND contributor)."""
        impossible_config = {
            "match_type": "ALL",
            "conditions": [
                {"field": "seniority", "operator": "equals", "value": "c_suite"},
                {"field": "seniority", "operator": "equals", "value": "contributor"}
            ]
        }
        is_valid, errors, warnings = validate_dynamic_rule_config(impossible_config)
        self.assertFalse(is_valid)
        self.assertEqual(len(errors), 1)
        self.assertIn("Contradictory conditions in 'ALL' block", errors[0])
        self.assertIn("cannot be equal to 'contributor' and simultaneously equal to 'c_suite'", errors[0])

    def test_layer2_validate_rule_config_detects_contradictory_company_size_in_all_block(self):
        """Layer 2: Flags contradictory company_size values in an ALL block (e.g. 1-10 AND 5001+)."""
        impossible_config = {
            "match_type": "ALL",
            "conditions": [
                {"field": "company_size", "operator": "equals", "value": "1-10"},
                {"field": "company_size", "operator": "equals", "value": "5001+"}
            ]
        }
        is_valid, errors, warnings = validate_dynamic_rule_config(impossible_config)
        self.assertFalse(is_valid)
        self.assertEqual(len(errors), 1)
        self.assertIn("Contradictory conditions in 'ALL' block", errors[0])

    def test_layer2_validate_rule_config_detects_impossible_numeric_bounds(self):
        """Layer 2: Flags impossible numeric bounds in an ALL block (e.g. intent_score >= 85 AND <= 40)."""
        impossible_config = {
            "match_type": "ALL",
            "conditions": [
                {"field": "intent_score", "operator": ">=", "value": 85.0},
                {"field": "intent_score", "operator": "<=", "value": 40.0}
            ]
        }
        is_valid, errors, warnings = validate_dynamic_rule_config(impossible_config)
        self.assertFalse(is_valid)
        self.assertEqual(len(errors), 1)
        self.assertIn("Contradictory numeric range in 'ALL' block for 'intent_score'", errors[0])
        self.assertIn("minimum requirement (85.0) exceeds maximum allowed (40.0)", errors[0])

    def test_layer2_set_list_dynamic_rules_endpoint_rejects_contradictory_rules_with_422(self):
        """Layer 2: set_list_dynamic_rules_endpoint rejects contradictory rule configs with HTTP 422."""
        from fastapi import HTTPException
        from leads.backend.routers.leads import set_list_dynamic_rules_endpoint, DynamicRulesConfigRequest

        mock_supabase = MagicMock()
        mock_table = MagicMock()
        mock_supabase.table.return_value = mock_table
        mock_table.select.return_value = mock_table
        mock_table.eq.return_value = mock_table
        mock_table.execute.return_value = MagicMock(data=[{"id": self.list_id, "metadata": {}}])

        payload = DynamicRulesConfigRequest(
            match_type="ALL",
            conditions=[
                {"field": "seniority", "operator": "equals", "value": "c_suite"},
                {"field": "seniority", "operator": "equals", "value": "contributor"}
            ]
        )

        with patch("leads.backend.routers.leads._check_workspace_tier_permission"):
            with self.assertRaises(HTTPException) as ctx:
                set_list_dynamic_rules_endpoint(
                    list_id=self.list_id,
                    payload=payload,
                    workspace_id=self.workspace_id,
                    supabase=mock_supabase
                )

            self.assertEqual(ctx.exception.status_code, 422)
            detail = ctx.exception.detail
            self.assertEqual(detail["message"], "Invalid dynamic segmentation rules.")
            self.assertTrue(len(detail["errors"]) > 0)

    def test_layer2_preview_dynamic_segment_provides_operator_warnings_for_zero_matches(self):
        """Layer 2: preview_dynamic_segment warns the operator if criteria matched 0 leads."""
        mock_supabase = MagicMock()
        mock_table = MagicMock()
        mock_supabase.table.return_value = mock_table
        mock_table.select.return_value = mock_table
        mock_table.eq.return_value = mock_table
        mock_table.limit.return_value = mock_table

        # Workspace has leads, but none match the criteria
        mock_leads = [
            {"id": "l_1", "workspace_id": self.workspace_id, "job_title": "Intern", "company_size": "1-10"}
        ]
        mock_table.execute.return_value = MagicMock(data=mock_leads)

        rule_config = {
            "match_type": "ALL",
            "conditions": [{"field": "seniority", "operator": "equals", "value": "c_suite"}]
        }

        preview = preview_dynamic_segment(
            workspace_id=self.workspace_id,
            list_id=None,
            rule_config=rule_config,
            supabase=mock_supabase
        )

        self.assertEqual(preview["matching_count"], 0)
        self.assertTrue(len(preview["warnings"]) > 0)
        self.assertTrue(any("Configured criteria matched 0 leads" in w for w in preview["warnings"]))

    def test_layer2_preview_dynamic_segment_provides_high_volume_notice(self):
        """Layer 2: preview_dynamic_segment provides a high-volume warning if criteria match >= 5,000 leads."""
        # Test in-memory with 5,000 matching items
        mock_leads = [
            {"id": f"l_{i}", "workspace_id": self.workspace_id, "job_title": "CEO", "company_size": "51-200"}
            for i in range(5000)
        ]

        mock_supabase = MagicMock()
        mock_table = MagicMock()
        mock_supabase.table.return_value = mock_table
        mock_table.select.return_value = mock_table
        mock_table.eq.return_value = mock_table
        mock_table.limit.return_value = mock_table
        mock_table.execute.return_value = MagicMock(data=mock_leads)

        rule_config = {
            "match_type": "ALL",
            "conditions": [{"field": "seniority", "operator": "equals", "value": "c_suite"}]
        }

        preview = preview_dynamic_segment(
            workspace_id=self.workspace_id,
            list_id=None,
            rule_config=rule_config,
            supabase=mock_supabase,
            limit=5000,
            max_limit=5000
        )

        self.assertEqual(preview["matching_count"], 5000)
        self.assertTrue(any("High-volume notice: Dynamic criteria matched 5000 leads" in w for w in preview["warnings"]))

    def test_layer2_reconcile_segments_endpoint_rbac_and_execution(self):
        """Layer 2: POST /api/leads/reconcile-segments requires tier permissions and returns reconciled metrics."""
        from leads.backend.routers.leads import reconcile_segments_endpoint, ReconcileSegmentsRequest

        mock_supabase = MagicMock()
        mock_table = MagicMock()
        mock_supabase.table.return_value = mock_table
        mock_table.select.return_value = mock_table
        mock_table.eq.return_value = mock_table
        mock_table.limit.return_value = mock_table
        mock_table.execute.return_value = MagicMock(data=[{"id": "lead_10"}])

        with patch("leads.backend.routers.leads._check_workspace_tier_permission") as mock_tier:
            with patch("leads.backend.services.lead_segmentation_service.reconcile_lead_dynamic_memberships", return_value={"status": "success", "reconciled_leads": 1}) as mock_recon:
                payload = ReconcileSegmentsRequest(lead_ids=["lead_10"])
                res = reconcile_segments_endpoint(
                    payload=payload,
                    workspace_id=self.workspace_id,
                    supabase=mock_supabase
                )
                mock_tier.assert_called_once_with(self.workspace_id, "can_dynamic_lead_segmentation", mock_supabase)
                mock_recon.assert_called_once_with(
                    workspace_id=self.workspace_id,
                    lead_ids=["lead_10"],
                    supabase=mock_supabase
                )
                self.assertEqual(res["status"], "success")
                self.assertEqual(res["reconciled_leads"], 1)


if __name__ == "__main__":
    unittest.main()
