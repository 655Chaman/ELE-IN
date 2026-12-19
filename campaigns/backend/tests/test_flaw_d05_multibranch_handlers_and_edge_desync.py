"""
Three-Layer Paranoia Framework Crucible: Flaw D-05
Multi-Branch Specialized Touchpoint Handlers & Canvas Edge Label Desynchronization

Layer 0 (Foundational):
  - Deterministic branch routing for specialized touchpoint nodes:
    - competitive_displacement: Renewal Imminent, Peak Evaluation Window, Early Contract, Standard Outreach
    - abm_committee_touch / abm_multithread: Economic Buyer, Champion, Technical Evaluator, End User
    - champion_job_change / boomerang_revival: Peak 90-Day Window, Established Role, Internal Promotion, Unqualified
    - calendar_concierge: Meeting Booked, Slots Proposed, Declined / No Slot, Halt Cadence

Layer 1 (Environmental Failure Analysis):
  - Case-insensitive and synonym branch edge resolution in EleInOrchestrator.
  - Single outgoing edge fallback for linear or singular downstream flows.
  - Default/Standard fallback when an evaluated branch is omitted on canvas.
  - Action alias dispatch for abm_committee_touch and champion_job_change.

Layer 2 (Human Paranoia):
  - Pre-flight DAG validation detects and flags unrecognized or misspelled branch handles.
  - Valid branch handles and standard passthrough edges generate zero false-positive warnings.
"""
import pytest
from unittest.mock import MagicMock, patch

from campaigns.backend.services.elein_executor import EleInNodeExecutor, Branch
from campaigns.backend.services.elein_orchestrator import EleInOrchestrator
from campaigns.backend.services.dag_validator import validate_campaign_dag


# ==============================================================================
# LAYER 0: FOUNDATIONAL BRANCH DETERMINISM
# ==============================================================================

class TestLayer0FoundationalBranchDeterminism:
    """Tests deterministic mapping of specialized execution results to exact canvas branch handles."""

    def test_handle_abm_multithread_routes_to_archetype_branches(self):
        """ABM multithread handler maps role_archetype to canvas branch handles."""
        executor = EleInNodeExecutor(worker=None, supabase=MagicMock(), workspace_id="ws-test")

        # 1. Economic Buyer
        with patch("campaigns.backend.services.abm_multithreading_service.resolve_abm_context_for_execution",
                   return_value={"role_archetype": "economic_buyer", "angle": "ROI", "subject": "Hi"}):
            res = executor.handle_abm_multithread({"target_company": "Acme", "prospect_name": "Alice"}, None)
            assert res["branch"] == "Economic Buyer"

        # 2. Champion
        with patch("campaigns.backend.services.abm_multithreading_service.resolve_abm_context_for_execution",
                   return_value={"role_archetype": "champion", "angle": "Advocate", "subject": "Hi"}):
            res = executor.handle_abm_multithread({"target_company": "Acme", "prospect_name": "Bob"}, None)
            assert res["branch"] == "Champion"

        # 3. Technical Evaluator
        with patch("campaigns.backend.services.abm_multithreading_service.resolve_abm_context_for_execution",
                   return_value={"role_archetype": "technical_evaluator", "angle": "Security", "subject": "Hi"}):
            res = executor.handle_abm_multithread({"target_company": "Acme", "prospect_name": "Charlie"}, None)
            assert res["branch"] == "Technical Evaluator"

        # 4. End User
        with patch("campaigns.backend.services.abm_multithreading_service.resolve_abm_context_for_execution",
                   return_value={"role_archetype": "end_user", "angle": "Usability", "subject": "Hi"}):
            res = executor.handle_abm_multithread({"target_company": "Acme", "prospect_name": "Dana"}, None)
            assert res["branch"] == "End User"

    def test_handle_competitive_displacement_routes_to_window_branches(self):
        """Competitive displacement maps window_status and renewal_days to canvas branch handles."""
        executor = EleInNodeExecutor(worker=None, supabase=MagicMock(), workspace_id="ws-test")

        # 1. Renewal Imminent (<= 30 days)
        with patch("campaigns.backend.services.displacement_service.resolve_displacement_battlecard_for_execution",
                   return_value={"window_status": "URGENT_RENEWAL", "renewal_days": 15, "displacement_wedge": "Wedge"}):
            res = executor.handle_competitive_displacement({"target_company": "Acme", "contract_renewal_days": 15}, None)
            assert res["branch"] == "Renewal Imminent"

        # 2. Peak Evaluation Window (31-90 days)
        with patch("campaigns.backend.services.displacement_service.resolve_displacement_battlecard_for_execution",
                   return_value={"window_status": "PEAK_EVALUATION", "renewal_days": 60, "displacement_wedge": "Wedge"}):
            res = executor.handle_competitive_displacement({"target_company": "Acme", "contract_renewal_days": 60}, None)
            assert res["branch"] == "Peak Evaluation Window"

        # 3. Early Contract (> 180 days)
        with patch("campaigns.backend.services.displacement_service.resolve_displacement_battlecard_for_execution",
                   return_value={"window_status": "EARLY_CONTRACT", "renewal_days": 240, "displacement_wedge": "Wedge"}):
            res = executor.handle_competitive_displacement({"target_company": "Acme", "contract_renewal_days": 240}, None)
            assert res["branch"] == "Early Contract"

        # 4. Standard Outreach
        with patch("campaigns.backend.services.displacement_service.resolve_displacement_battlecard_for_execution",
                   return_value={"window_status": "STRATEGIC_SEEDING", "renewal_days": 120, "displacement_wedge": "Wedge"}):
            res = executor.handle_competitive_displacement({"target_company": "Acme", "contract_renewal_days": 120}, None)
            assert res["branch"] == "Standard Outreach"

        # 5. Expired Renewal Fails
        with patch("campaigns.backend.services.displacement_service.resolve_displacement_battlecard_for_execution",
                   return_value={"renewal_expired": True}):
            res = executor.handle_competitive_displacement({"target_company": "Acme", "contract_renewal_days": 0}, None)
            assert res["branch"] == Branch.FAILED.value
            assert res["status"] == "renewal_passed"

    def test_handle_boomerang_revival_routes_to_status_branches(self):
        """Boomerang champion revival maps buying window score and tenure to canvas branch handles."""
        executor = EleInNodeExecutor(worker=None, supabase=MagicMock(), workspace_id="ws-test")

        # 1. Peak 90-Day Window (score >= 40, tenure <= 90)
        with patch("campaigns.backend.services.boomerang_revival_service.resolve_boomerang_hook_for_execution",
                   return_value={"score": 85, "days_in_new_role": 30, "hook_message": "Hook"}):
            res = executor.handle_boomerang_revival({"prospect_name": "Eve", "days_in_new_role": 30}, None)
            assert res["branch"] == "Peak 90-Day Window"

        # 2. Established Role (tenure > 90)
        with patch("campaigns.backend.services.boomerang_revival_service.resolve_boomerang_hook_for_execution",
                   return_value={"score": 75, "days_in_new_role": 150, "hook_message": "Hook"}):
            res = executor.handle_boomerang_revival({"prospect_name": "Eve", "days_in_new_role": 150}, None)
            assert res["branch"] == "Established Role"

        # 3. Internal Promotion
        with patch("campaigns.backend.services.boomerang_revival_service.resolve_boomerang_hook_for_execution",
                   return_value={"score": 75, "days_in_new_role": 120, "hook_message": "Hook"}):
            res = executor.handle_boomerang_revival({"prospect_name": "Eve", "mode": "promotion", "days_in_new_role": 120}, None)
            assert res["branch"] == "Internal Promotion"

        # 4. Unqualified (score < 40)
        with patch("campaigns.backend.services.boomerang_revival_service.resolve_boomerang_hook_for_execution",
                   return_value={"score": 25, "days_in_new_role": 20, "hook_message": "Hook"}):
            res = executor.handle_boomerang_revival({"prospect_name": "Eve", "days_in_new_role": 20}, None)
            assert res["branch"] == "Unqualified"


# ==============================================================================
# LAYER 1: ENVIRONMENTAL FAILURE ANALYSIS
# ==============================================================================

class TestLayer1EnvironmentalFailureAnalysis:
    """Orchestrator edge resolution: synonym sets, single edge fallbacks, and action alias routing."""

    def test_resolve_branch_edge_synonym_and_casing_resilience(self):
        """resolve_branch_edge matches case-insensitively and through synonym maps."""
        orch = EleInOrchestrator(supabase=MagicMock())

        edges = [
            {"id": "e1", "source": "n1", "target": "n2", "source_handle": "Economic Buyer"},
            {"id": "e2", "source": "n1", "target": "n3", "source_handle": "Champion"},
            {"id": "e3", "source": "n1", "target": "n4", "source_handle": "Technical Evaluator"},
            {"id": "e4", "source": "n1", "target": "n5", "source_handle": "End User"},
        ]

        # Case-insensitive
        matched, _ = orch.resolve_branch_edge(edges, "economic buyer")
        assert matched["target"] == "n2"

        matched, _ = orch.resolve_branch_edge(edges, "CHAMPION")
        assert matched["target"] == "n3"

        # Synonym matching
        matched, _ = orch.resolve_branch_edge(edges, "economic_buyer")
        assert matched["target"] == "n2"

        matched, _ = orch.resolve_branch_edge(edges, "evaluator")
        assert matched["target"] == "n4"

    def test_resolve_branch_edge_single_edge_linear_fallback(self):
        """When a node has only 1 outgoing edge, resolve_branch_edge safely routes through it."""
        orch = EleInOrchestrator(supabase=MagicMock())

        single_edge = [
            {"id": "e1", "source": "n1", "target": "n2", "source_handle": "Peak Evaluation Window"}
        ]
        # Even if branch is Early Contract, single edge is the only valid downstream path
        matched, _ = orch.resolve_branch_edge(single_edge, "Early Contract")
        assert matched["target"] == "n2"

    def test_resolve_branch_edge_multibranch_default_fallback(self):
        """When multi-branch node has no exact match, routes to default or standard outreach fallback."""
        orch = EleInOrchestrator(supabase=MagicMock())

        multi_edges = [
            {"id": "e1", "source": "n1", "target": "n2", "source_handle": "Renewal Imminent"},
            {"id": "e2", "source": "n1", "target": "n3", "source_handle": "Standard Outreach"},
        ]
        # Evaluated branch Early Contract is not explicitly wired; falls back to Standard Outreach
        matched, _ = orch.resolve_branch_edge(multi_edges, "Early Contract")
        assert matched["target"] == "n3"

    def test_executor_action_alias_dispatch(self):
        """EleInNodeExecutor correctly routes canvas node types to aliased handlers."""
        executor = EleInNodeExecutor(worker=None, supabase=MagicMock(), workspace_id="ws-test")

        with patch.object(executor, "handle_abm_multithread", return_value={"status": "success", "branch": "Champion"}) as mock_abm:
            res = executor.execute("abm_committee_touch", {"target_company": "Acme", "prospect_name": "Alice"}, None)
            assert mock_abm.called
            assert res["branch"] == "Champion"

        with patch.object(executor, "handle_boomerang_revival", return_value={"status": "success", "branch": "Peak 90-Day Window"}) as mock_boom:
            res = executor.execute("champion_job_change", {"prospect_name": "Bob"}, None)
            assert mock_boom.called
            assert res["branch"] == "Peak 90-Day Window"


# ==============================================================================
# LAYER 2: HUMAN PARANOIA & PRE-FLIGHT VALIDATION
# ==============================================================================

class TestLayer2HumanParanoia:
    """Pre-flight DAG validation flags unroutable branch handles and typoed edges."""

    def test_dag_validator_flags_unrecognized_branch_handle(self):
        """validate_campaign_dag flags outgoing edges with misspelled or invalid branch handles."""
        nodes = [
            {"id": "n1", "type": "competitive_displacement", "data": {"action": "competitive_displacement"}},
            {"id": "n2", "type": "send_email", "data": {"subject": "Hi"}},
        ]
        edges = [
            {"id": "e1", "source": "n1", "target": "n2", "source_handle": "Invalid Typo Window"}
        ]
        report = validate_campaign_dag(nodes, edges)
        b_warns = report.get("branch_warnings", [])
        assert len(b_warns) == 1
        assert b_warns[0]["node_id"] == "n1"
        assert b_warns[0]["unrecognized_handle"] == "Invalid Typo Window"
        assert "peak evaluation window" in str(b_warns[0]["expected_outputs"]).lower()

    def test_dag_validator_accepts_valid_branch_and_passthrough_handles(self):
        """validate_campaign_dag accepts valid specialized handles and standard passthrough edges."""
        nodes = [
            {"id": "n1", "type": "abm_committee_touch", "data": {"action": "abm_committee_touch"}},
            {"id": "n2", "type": "send_email", "data": {"subject": "Hi"}},
            {"id": "n3", "type": "send_email", "data": {"subject": "Hi"}},
        ]
        edges = [
            {"id": "e1", "source": "n1", "target": "n2", "source_handle": "Economic Buyer"},
            {"id": "e2", "source": "n1", "target": "n3", "source_handle": "then"},
        ]
        report = validate_campaign_dag(nodes, edges)
        assert len(report.get("branch_warnings", [])) == 0
