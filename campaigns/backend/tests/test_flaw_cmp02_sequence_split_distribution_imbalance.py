"""
Test Suite for Flaw CMP-02: Sequence Split Node Distribution Imbalance & Floating-Point Desync.
Three-Layer Sovereign Paranoid Architecture:
- Layer 0: Foundational Deterministic Basis-Point Distribution (10,000 bp scale, 0.01% precision).
- Layer 1: Environmental Failure Analysis & Weight Normalization (Floating-point desync defense, residual absorption, cross-campaign salt isolation).
- Layer 2: Human Paranoia & Boundary Protection (Negative, NaN, Infinite weights, sub/super-100% total auto-balancing, starvation warnings).
"""

import math
import unittest
from unittest.mock import MagicMock

from campaigns.backend.services.elein_executor import EleInNodeExecutor
from campaigns.backend.services.elein_orchestrator import EleInOrchestrator
from campaigns.backend.services.dag_validator import validate_campaign_dag
from campaigns.backend.services.split_routing_utils import (
    BASIS_POINTS_SCALE,
    evaluate_split_routing,
    normalize_split_branches,
    sanitize_weight_value,
)


class TestFlawCmp02SequenceSplitDistributionImbalance(unittest.TestCase):
    def setUp(self):
        self.mock_supabase = MagicMock()
        self.workspace_id = "ws_cmp02_test"
        self.campaign_id = "camp_cmp02_test"
        self.executor = EleInNodeExecutor(
            self.mock_supabase,
            workspace_id=self.workspace_id,
            campaign_id=self.campaign_id
        )
        self.orchestrator = EleInOrchestrator(self.mock_supabase)

    # ─────────────────────────────────────────────────────────────────────────
    # LAYER 0: FOUNDATIONAL DETERMINISTIC BASIS-POINT DISTRIBUTION
    # ─────────────────────────────────────────────────────────────────────────

    def test_layer0_ab_split_exact_50_50_basis_points(self):
        """Layer 0: Standard 50/50 split maps to exactly 5,000 basis points per branch with 0 residual."""
        res = self.executor.handle_ab_split(
            {"path_a_pct": 50.0, "_lead_id": "lead_1", "_current_node_id": "node_ab"},
            "https://linkedin.com/in/lead1"
        )
        self.assertEqual(res["status"], "success")
        self.assertIn(res["branch"], ("Path A", "Path B"))
        self.assertEqual(res["basis_points_map"]["Path A"], 5000)
        self.assertEqual(res["basis_points_map"]["Path B"], 5000)
        self.assertEqual(sum(res["basis_points_map"].values()), BASIS_POINTS_SCALE)

    def test_layer0_ab_split_sub_percentage_precision(self):
        """Layer 0: Non-integer split percentages (12.5%, 0.1%, 33.33%) map to exact basis points without truncation."""
        # 12.5% should be exactly 1,250 basis points
        res_12_5 = self.executor.handle_ab_split(
            {"path_a_pct": 12.5, "_lead_id": "lead_12_5", "_current_node_id": "node_ab"},
            None
        )
        self.assertEqual(res_12_5["basis_points_map"]["Path A"], 1250)
        self.assertEqual(res_12_5["basis_points_map"]["Path B"], 8750)

        # 0.1% should be exactly 10 basis points (in 100% modulo coarse hashing, this was truncated to 0%)
        res_0_1 = self.executor.handle_ab_split(
            {"path_a_pct": 0.1, "_lead_id": "lead_0_1", "_current_node_id": "node_ab"},
            None
        )
        self.assertEqual(res_0_1["basis_points_map"]["Path A"], 10)
        self.assertEqual(res_0_1["basis_points_map"]["Path B"], 9990)

        # 99.9% should be exactly 9,990 basis points
        res_99_9 = self.executor.handle_ab_split(
            {"path_a_pct": 99.9, "_lead_id": "lead_99_9", "_current_node_id": "node_ab"},
            None
        )
        self.assertEqual(res_99_9["basis_points_map"]["Path A"], 9990)
        self.assertEqual(res_99_9["basis_points_map"]["Path B"], 10)

    def test_layer0_n_way_weighted_split_routes_correctly(self):
        """Layer 0: N-way weighted split supports arbitrary branch lists with integer basis points."""
        branches = [
            {"name": "Path A", "weight": 50},
            {"name": "Path B", "weight": 30},
            {"name": "Path C", "weight": 20}
        ]
        res = self.executor.handle_weighted_split(
            {"branches": branches, "_lead_id": "lead_n_way", "_current_node_id": "node_n"},
            None
        )
        self.assertEqual(res["status"], "success")
        self.assertIn(res["branch"], ("Path A", "Path B", "Path C"))
        self.assertEqual(res["basis_points_map"]["Path A"], 5000)
        self.assertEqual(res["basis_points_map"]["Path B"], 3000)
        self.assertEqual(res["basis_points_map"]["Path C"], 2000)
        self.assertEqual(sum(res["basis_points_map"].values()), BASIS_POINTS_SCALE)

    def test_layer0_deterministic_idempotency_same_inputs(self):
        """Layer 0: Identical lead, node, campaign, and workspace yield the exact same routing decision every time."""
        lead_id = "prospect_cas_10928"
        node_id = "split_anchor_alpha"
        data = {
            "path_a_pct": 65.0,
            "_lead_id": lead_id,
            "_current_node_id": node_id,
            "_campaign_id": self.campaign_id,
            "_workspace_id": self.workspace_id
        }
        res1 = self.executor.handle_ab_split(data, None)
        res2 = self.executor.handle_ab_split(data, None)
        res3 = self.executor.handle_ab_split(data, None)

        self.assertEqual(res1["branch"], res2["branch"])
        self.assertEqual(res2["branch"], res3["branch"])
        self.assertEqual(res1["bucket_basis_points"], res2["bucket_basis_points"])

    # ─────────────────────────────────────────────────────────────────────────
    # LAYER 1: ENVIRONMENTAL FAILURE ANALYSIS & RESIDUAL ABSORPTION
    # ─────────────────────────────────────────────────────────────────────────

    def test_layer1_basis_points_residual_absorption(self):
        """Layer 1: Odd distributions (e.g. 3 equal branches of 33.333% or 7 branches) absorb residuals exactly to 10,000 bp."""
        # 3 branches with equal weight: 10,000 / 3 = 3333.333...
        # Without residual absorption, sum is 9999, creating an unhandled bucket at index 9999.
        three_branches = normalize_split_branches([
            {"name": "Path A", "weight": 1.0},
            {"name": "Path B", "weight": 1.0},
            {"name": "Path C", "weight": 1.0}
        ])
        total_bp_3 = sum(b["basis_points"] for b in three_branches)
        self.assertEqual(total_bp_3, BASIS_POINTS_SCALE)
        # Residual should be absorbed into one of the branches (e.g. 3334, 3333, 3333)
        self.assertEqual(sorted([b["basis_points"] for b in three_branches]), [3333, 3333, 3334])

        # 7 branches: 10,000 / 7 = 1428.57...
        seven_branches = normalize_split_branches([
            {"name": f"Path {i}", "weight": 10.0} for i in range(7)
        ])
        total_bp_7 = sum(b["basis_points"] for b in seven_branches)
        self.assertEqual(total_bp_7, BASIS_POINTS_SCALE)

    def test_layer1_cross_campaign_salt_isolation(self):
        """Layer 1: Evaluating the same lead on an identical node_id in two different campaigns produces uncorrelated routing."""
        lead_id = "lead_fleet_shared"
        node_id = "node_split_generic"

        # Across 100 leads, verify that campaign_a and campaign_b do not assign 100% identical branches
        disagreements = 0
        for i in range(100):
            lid = f"lead_{i}"
            res_camp_a = evaluate_split_routing(
                {"path_a_pct": 50.0},
                lead_id=lid,
                node_id=node_id,
                campaign_id="campaign_alpha",
                workspace_id=self.workspace_id
            )
            res_camp_b = evaluate_split_routing(
                {"path_a_pct": 50.0},
                lead_id=lid,
                node_id=node_id,
                campaign_id="campaign_beta",
                workspace_id=self.workspace_id
            )
            if res_camp_a["branch"] != res_camp_b["branch"]:
                disagreements += 1

        # With independent cryptographic hashing, roughly 50% will differ (assert at least 30)
        self.assertGreaterEqual(disagreements, 30)

    def test_layer1_orchestrator_resolve_branch_edge_dynamic_path_matching(self):
        """Layer 1: resolve_branch_edge dynamically matches Path C, variant_c, Arm 3 through regex normalization."""
        outgoing_edges = [
            {"id": "e_a", "source_handle": "variant_a", "target_node_id": "target_a"},
            {"id": "e_b", "source_handle": "variant_b", "target_node_id": "target_b"},
            {"id": "e_c", "source_handle": "variant_c", "target_node_id": "target_c"},
            {"id": "e_d", "label": "Path 4", "target_node_id": "target_d"}
        ]

        # Match Path C to variant_c
        edge_c, _ = self.orchestrator.resolve_branch_edge(outgoing_edges, "Path C")
        self.assertIsNotNone(edge_c)
        self.assertEqual(edge_c["target_node_id"], "target_c")

        # Match Path D / Path 4
        edge_d, _ = self.orchestrator.resolve_branch_edge(outgoing_edges, "Path 4")
        self.assertIsNotNone(edge_d)
        self.assertEqual(edge_d["target_node_id"], "target_d")

        # Match single letter handle 'c'
        edges_bare = [{"id": "e1", "sourceHandle": "c", "target_node_id": "target_c_bare"}]
        edge_bare, _ = self.orchestrator.resolve_branch_edge(edges_bare, "Path C")
        self.assertIsNotNone(edge_bare)
        self.assertEqual(edge_bare["target_node_id"], "target_c_bare")

    def test_layer1_large_scale_monte_carlo_distribution(self):
        """Layer 1: Monte Carlo simulation of 10,000 leads adheres strictly to binomial distribution bounds."""
        # 70% / 30% split across 10,000 leads
        counts = {"Path A": 0, "Path B": 0}
        for i in range(10000):
            r = evaluate_split_routing(
                {"path_a_pct": 70.0},
                lead_id=f"mc_lead_{i}",
                node_id="split_mc_1",
                campaign_id="camp_mc",
                workspace_id="ws_mc"
            )
            counts[r["branch"]] += 1

        # 70% expected = 7,000. Std dev = sqrt(10000 * 0.7 * 0.3) = ~45.8.
        # 3 sigma = ~138. Margin of +/- 200 (2%) is mathematically rigorous.
        self.assertGreaterEqual(counts["Path A"], 6800)
        self.assertLessEqual(counts["Path A"], 7200)
        self.assertGreaterEqual(counts["Path B"], 2800)
        self.assertLessEqual(counts["Path B"], 3200)

    # ─────────────────────────────────────────────────────────────────────────
    # LAYER 2: HUMAN PARANOIA & BOUNDARY PROTECTION
    # ─────────────────────────────────────────────────────────────────────────

    def test_layer2_sub_and_super_100_weight_auto_balancing(self):
        """Layer 2: Sums not equal to 100% (e.g. 50% or 150%) normalize proportionally without crashing."""
        # Sub-100: A=20, B=30 (total 50) -> normalized to 40% (4,000 bp) / 60% (6,000 bp)
        sub_branches = normalize_split_branches([
            {"name": "Path A", "weight": 20.0},
            {"name": "Path B", "weight": 30.0}
        ])
        self.assertEqual(sub_branches[0]["pct"], 40.0)
        self.assertEqual(sub_branches[0]["basis_points"], 4000)
        self.assertEqual(sub_branches[1]["pct"], 60.0)
        self.assertEqual(sub_branches[1]["basis_points"], 6000)

        # Super-100: A=90, B=60 (total 150) -> normalized to 60% (6,000 bp) / 40% (4,000 bp)
        super_branches = normalize_split_branches([
            {"name": "Path A", "weight": 90.0},
            {"name": "Path B", "weight": 60.0}
        ])
        self.assertEqual(super_branches[0]["pct"], 60.0)
        self.assertEqual(super_branches[0]["basis_points"], 6000)
        self.assertEqual(super_branches[1]["pct"], 40.0)
        self.assertEqual(super_branches[1]["basis_points"], 4000)

    def test_layer2_poison_weights_nan_infinity_negative_sanitization(self):
        """Layer 2: Negative numbers, NaN, Infinity, and non-numeric types are safely sanitized to 0.0."""
        self.assertEqual(sanitize_weight_value(-50.0), 0.0)
        self.assertEqual(sanitize_weight_value(float("nan")), 0.0)
        self.assertEqual(sanitize_weight_value(float("inf")), 0.0)
        self.assertEqual(sanitize_weight_value("garbage_string"), 0.0)
        self.assertEqual(sanitize_weight_value(None, default=10.0), 10.0)

        # Branch normalization with poison inputs
        branches = normalize_split_branches([
            {"name": "Path A", "weight": -25.0},
            {"name": "Path B", "weight": float("nan")},
            {"name": "Path C", "weight": 100.0}
        ])
        self.assertEqual(branches[0]["basis_points"], 0)
        self.assertTrue(branches[0]["is_starved"])
        self.assertEqual(branches[1]["basis_points"], 0)
        self.assertTrue(branches[1]["is_starved"])
        self.assertEqual(branches[2]["basis_points"], 10000)
        self.assertFalse(branches[2]["is_starved"])

    def test_layer2_all_zero_weights_assigns_uniform_share(self):
        """Layer 2: When all weights are 0.0, the engine distributes equally across branches rather than dividing by zero."""
        branches = normalize_split_branches([
            {"name": "Path A", "weight": 0.0},
            {"name": "Path B", "weight": 0.0},
            {"name": "Path C", "weight": 0.0}
        ])
        # Total weight 0 -> assigned 33.33% each with residual absorption
        self.assertEqual(sum(b["basis_points"] for b in branches), BASIS_POINTS_SCALE)
        self.assertFalse(any(b["is_starved"] for b in branches))

    def test_layer2_zero_weight_starvation_warning(self):
        """Layer 2: When an operator sets Path A=100%, Path B=0%, starvation warning is logged and B receives 0 leads."""
        res = self.executor.handle_ab_split(
            {"path_a_pct": 100.0, "_lead_id": "lead_starve", "_current_node_id": "ab_starve"},
            None
        )
        self.assertEqual(res["branch"], "Path A")
        self.assertIn("Path B", res["starved_branches"])
        self.assertIn("warning", res)
        self.assertIn("Path B", res["warning"])

        # Across 100 evaluations, Path B must NEVER be selected
        for i in range(100):
            r = self.executor.handle_ab_split(
                {"path_a_pct": 100.0, "_lead_id": f"lead_{i}", "_current_node_id": "ab_starve"},
                None
            )
            self.assertEqual(r["branch"], "Path A")

    def test_layer2_single_outgoing_edge_canvas_fallback(self):
        """Layer 2: If an operator connects only one downstream branch on canvas, orchestrator falls back to that single edge."""
        # Split node with only 1 outgoing edge connected
        single_edge = [{"id": "edge_sole", "source_handle": "variant_a", "target_node_id": "target_downstream"}]
        # Lead evaluated to Path B
        matched, _ = self.orchestrator.resolve_branch_edge(single_edge, "Path B")
        self.assertIsNotNone(matched)
        self.assertEqual(matched["id"], "edge_sole")

    def test_layer2_dag_validator_zero_false_positives_for_custom_paths(self):
        """Layer 2: dag_validator accepts dynamic path handles (e.g. variant_a, path_c) without false positive warnings."""
        nodes = [
            {"id": "n1", "type": "start", "data": {}},
            {"id": "n2", "type": "weighted_split", "data": {
                "branches": [
                    {"name": "variant_a", "weight": 50},
                    {"name": "variant_b", "weight": 50}
                ]
            }},
            {"id": "n3", "type": "action", "data": {"action": "email"}},
            {"id": "n4", "type": "action", "data": {"action": "email"}}
        ]
        edges = [
            {"source": "n1", "target": "n2"},
            {"source": "n2", "target": "n3", "source_handle": "variant_a"},
            {"source": "n2", "target": "n4", "source_handle": "variant_b"}
        ]
        val_res = validate_campaign_dag(nodes, edges)
        # Should not flag any unrecognized branch warnings
        unrecognized = [w for w in val_res.get("branch_warnings", []) if w.get("reason") == "UNRECOGNIZED_BRANCH_HANDLE"]
        self.assertEqual(len(unrecognized), 0)


if __name__ == "__main__":
    unittest.main()
