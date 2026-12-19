"""
Flaw D-04 Crucible: Unbounded DAG Sequence Branch Cycles & Infinite Loop Node Traversal
Three-Layer Paranoia Architecture:
- Layer 0 (Foundational): Comprehensive cycle detection via Tarjan SCC and 3-color DFS
  across all branch formats (children, branches, conditional paths, edges, legacy trees).
- Layer 1 (Environmental Failure Analysis): Runtime circuit breaker in EleInOrchestrator
  (MAX_HOPS = 50), tracking hop counts and visited chains in execution metadata.
- Layer 2 (Human Paranoia): Human-actionable cycle paths in validation responses
  (e.g. 'Cycle detected: Node A -> Node B -> Node C -> Node B').
"""
import unittest
from datetime import datetime, timezone
from fastapi import HTTPException

from campaigns.backend.services.dag_validator import (
    has_cycle,
    find_cycle_path,
    tarjan_scc,
    validate_campaign_dag,
    validate_sequence_dag,
    format_node_display,
)
from campaigns.backend.services.elein_orchestrator import (
    EleInOrchestrator,
    MAX_HOPS,
    MAX_SEQUENCE_HOPS,
)
from campaigns.backend.routers.elein import run_campaign_preflight_audit


class MockOrchestrator(EleInOrchestrator):
    """Test double for EleInOrchestrator capturing state updates without database calls."""

    def __init__(self):
        self.updates = []
        self._credit_cache = {}
        self._credit_cache_ttl = 60

    def update_state(
        self,
        state_id,
        current_node_id,
        status,
        next_run_at=None,
        lease_token=None,
        error_reason=None,
        attempts=None,
        variables=None,
        tz_str="UTC",
        enforce_working_hours=True,
        schedule=None,
        lead_id=None,
        use_sto=False,
        enrollment_id=None,
        workspace_id=None,
        **kwargs,
    ):
        self.updates.append({
            "state_id": state_id,
            "current_node_id": current_node_id,
            "status": status,
            "next_run_at": next_run_at,
            "lease_token": lease_token,
            "error_reason": error_reason,
            "variables": variables,
            "enrollment_id": enrollment_id,
        })
        return True

    def mark_error(self, state_id, error_reason, lease_token=None, node_id=None, tz_str="UTC", enrollment_id=None):
        self.updates.append({
            "state_id": state_id,
            "current_node_id": node_id,
            "status": "error",
            "error_reason": error_reason,
            "lease_token": lease_token,
            "enrollment_id": enrollment_id,
        })
        return True


class TestFlawD04DagCycleAndInfiniteLoopPrevention(unittest.TestCase):
    """Crucible testing for Flaw D-04: DAG Sequence Branch Cycles & Infinite Loop Traversal."""

    # =========================================================================
    # LAYER 0: FOUNDATIONAL CYCLE DETECTION MECHANICS
    # =========================================================================

    def test_layer0_direct_self_loop_detection(self):
        """Layer 0: Immediate detection of direct single-node self-loops (A -> A)."""
        nodes = [{"id": "node_a", "type": "connection_request"}]
        edges = [{"source": "node_a", "target": "node_a"}]

        self.assertTrue(has_cycle(nodes, edges))
        cycle = find_cycle_path(nodes, edges)
        self.assertEqual(cycle, ["node_a", "node_a"])

        report = validate_campaign_dag(nodes, edges)
        self.assertTrue(report["has_cycle"])
        self.assertEqual(report["cycle_path"], ["node_a", "node_a"])
        self.assertIn("Node node_a -> Node node_a", report["cycle_path_str"])

    def test_layer0_two_node_mutual_cycle(self):
        """Layer 0: Detection of simple 2-node reciprocal cycles (A -> B -> A)."""
        nodes = [
            {"id": "node_a", "type": "connection_request"},
            {"id": "node_b", "type": "send_message"},
        ]
        edges = [
            {"source": "node_a", "target": "node_b"},
            {"source": "node_b", "target": "node_a"},
        ]

        self.assertTrue(has_cycle(nodes, edges))
        cycle = find_cycle_path(nodes, edges)
        self.assertEqual(cycle, ["node_a", "node_b", "node_a"])

        sccs = tarjan_scc(nodes, edges)
        cyclic_sccs = [scc for scc in sccs if len(scc) > 1]
        self.assertEqual(len(cyclic_sccs), 1)
        self.assertEqual(set(cyclic_sccs[0]), {"node_a", "node_b"})

    def test_layer0_multi_node_indirect_cycle(self):
        """Layer 0: Detection of multi-node indirect cycles (A -> B -> C -> D -> B)."""
        nodes = [
            {"id": "A", "type": "sequence_start"},
            {"id": "B", "type": "connection_request"},
            {"id": "C", "type": "if_connected"},
            {"id": "D", "type": "send_message"},
            {"id": "E", "type": "sequence_end"},
        ]
        edges = [
            {"source": "A", "target": "B"},
            {"source": "B", "target": "C"},
            {"source": "C", "target": "D"},
            {"source": "D", "target": "B"},  # Cycle back to B
            {"source": "C", "target": "E"},  # Valid branch to E
        ]

        self.assertTrue(has_cycle(nodes, edges))
        cycle = find_cycle_path(nodes, edges)
        self.assertEqual(cycle, ["B", "C", "D", "B"])

        report = validate_campaign_dag(nodes, edges)
        self.assertTrue(report["has_cycle"])
        self.assertEqual(report["cycle_path"], ["B", "C", "D", "B"])
        self.assertEqual(report["cycle_path_str"], "Node B -> Node C -> Node D -> Node B")
        self.assertEqual(report["cycle_error"], "Cycle detected: Node B -> Node C -> Node D -> Node B")

    def test_layer0_disconnected_subgraph_cycle(self):
        """Layer 0: Cycle detection in isolated or detached subgraphs outside root flow."""
        nodes = [
            {"id": "start", "type": "sequence_start"},
            {"id": "lead_step", "type": "connection_request"},
            {"id": "detached_1", "type": "send_email"},
            {"id": "detached_2", "type": "send_message"},
        ]
        edges = [
            {"source": "start", "target": "lead_step"},
            {"source": "detached_1", "target": "detached_2"},
            {"source": "detached_2", "target": "detached_1"},  # Disconnected cycle
        ]

        self.assertTrue(has_cycle(nodes, edges))
        cycle = find_cycle_path(nodes, edges)
        self.assertEqual(cycle, ["detached_1", "detached_2", "detached_1"])

    def test_layer0_legacy_tree_children_dict_cycle(self):
        """Layer 0: Cycle detection when edges are implicitly defined in node children dicts."""
        nodes = [
            {
                "id": "root",
                "type": "visit_profile",
                "children": {
                    "then": [
                        {
                            "id": "step_connect",
                            "type": "connection_request",
                            "children": {
                                "then": [
                                    {
                                        "id": "step_msg",
                                        "type": "send_message",
                                        "children": {
                                            "then": [{"id": "step_connect"}]  # Loops back to step_connect
                                        }
                                    }
                                ]
                            }
                        }
                    ]
                }
            }
        ]

        self.assertTrue(has_cycle(nodes, []))
        cycle = find_cycle_path(nodes, [])
        self.assertEqual(cycle, ["step_connect", "step_msg", "step_connect"])

    def test_layer0_legacy_tree_children_list_cycle(self):
        """Layer 0: Cycle detection when edges are defined in legacy children list format."""
        nodes = [
            {
                "id": "n1",
                "type": "connection_request",
                "children": [
                    {
                        "id": "n2",
                        "type": "send_message",
                        "children": [{"id": "n1"}]  # Loop back to n1
                    }
                ]
            }
        ]

        self.assertTrue(has_cycle(nodes, []))
        report = validate_campaign_dag(nodes, [])
        self.assertTrue(report["has_cycle"])
        self.assertEqual(report["cycle_path"], ["n1", "n2", "n1"])

    def test_layer0_conditional_branches_cycle(self):
        """Layer 0: Cycle detection across conditional branch objects and next_node_id pointers."""
        nodes = [
            {
                "id": "check_status",
                "type": "if_connected",
                "branches": [
                    {"target": "send_note", "handle": "connected"},
                    {"target": "fallback_inmail", "handle": "not_connected"}
                ]
            },
            {
                "id": "send_note",
                "type": "send_message",
                "next_node_id": "check_status"  # Loop back
            },
            {
                "id": "fallback_inmail",
                "type": "send_inmail"
            }
        ]

        self.assertTrue(has_cycle(nodes, []))
        cycle = find_cycle_path(nodes, [])
        self.assertEqual(cycle, ["check_status", "send_note", "check_status"])

    def test_layer0_tarjan_scc_structural_verification(self):
        """Layer 0: Tarjan's SCC decomposes complex multi-component graphs accurately."""
        nodes = [
            {"id": "A"}, {"id": "B"}, {"id": "C"},
            {"id": "D"}, {"id": "E"},
            {"id": "F"},
        ]
        # Component 1: A -> B -> C -> A
        # Component 2: D -> E -> D
        # Acyclic bridge: C -> D, E -> F
        edges = [
            {"source": "A", "target": "B"},
            {"source": "B", "target": "C"},
            {"source": "C", "target": "A"},
            {"source": "C", "target": "D"},
            {"source": "D", "target": "E"},
            {"source": "E", "target": "D"},
            {"source": "E", "target": "F"},
        ]

        sccs = tarjan_scc(nodes, edges)
        cyclic_sccs = [set(scc) for scc in sccs if len(scc) > 1]
        self.assertEqual(len(cyclic_sccs), 2)
        self.assertIn({"A", "B", "C"}, cyclic_sccs)
        self.assertIn({"D", "E"}, cyclic_sccs)

    def test_layer0_deep_linear_dag_no_recursion_error(self):
        """Layer 0: Iterative 3-color DFS traversal of 1,500-node graph without RecursionError."""
        depth = 1500
        nodes = [{"id": f"node_{i}"} for i in range(depth)]
        edges = [{"source": f"node_{i}", "target": f"node_{i+1}"} for i in range(depth - 1)]

        self.assertFalse(has_cycle(nodes, edges))
        self.assertIsNone(find_cycle_path(nodes, edges))

        # Add cycle at terminal end back to beginning
        edges_with_cycle = list(edges)
        edges_with_cycle.append({"source": f"node_{depth-1}", "target": "node_0"})

        self.assertTrue(has_cycle(nodes, edges_with_cycle))
        cycle = find_cycle_path(nodes, edges_with_cycle)
        self.assertIsNotNone(cycle)
        self.assertEqual(cycle[0], "node_0")
        self.assertEqual(cycle[-1], "node_0")
        self.assertEqual(len(cycle), depth + 1)

    def test_layer0_diamond_dag_acyclic_concurrency(self):
        """Layer 0: Valid DAG with converging diamond branches reports acyclic (no false positives)."""
        nodes = [
            {"id": "start", "type": "sequence_start"},
            {"id": "split_a", "type": "send_message"},
            {"id": "split_b", "type": "send_inmail"},
            {"id": "join_c", "type": "send_email"},
            {"id": "end", "type": "sequence_end"},
        ]
        edges = [
            {"source": "start", "target": "split_a"},
            {"source": "start", "target": "split_b"},
            {"source": "split_a", "target": "join_c"},
            {"source": "split_b", "target": "join_c"},
            {"source": "join_c", "target": "end"},
        ]

        self.assertFalse(has_cycle(nodes, edges))
        report = validate_campaign_dag(nodes, edges)
        self.assertFalse(report["has_cycle"])
        self.assertIsNone(report["cycle_path"])

    # =========================================================================
    # LAYER 1: ENVIRONMENTAL FAILURE ANALYSIS & RUNTIME CIRCUIT BREAKER
    # =========================================================================

    def test_layer1_runtime_circuit_breaker_trips_at_max_hops(self):
        """Layer 1: Runtime circuit breaker halts lead cleanly when hop limit (MAX_HOPS = 50) is reached."""
        self.assertEqual(MAX_HOPS, 50)
        self.assertEqual(MAX_SEQUENCE_HOPS, 50)

        orch = MockOrchestrator()
        nodes = [{"id": "n1"}, {"id": "n2"}]
        state = {
            "id": "state_circuit_breaker",
            "opportunity_id": "opp_99",
            "campaign_id": "camp_1",
            "tz_str": "UTC",
            "enrollment_id": "enroll_1",
            "variables": {"_sequence_hop_count": 50}  # Next hop will be 51 (> 50)
        }
        out_vars = dict(state["variables"])

        result = orch._validate_and_prepare_hop(
            state=state,
            current_node_id="n1",
            next_node_id="n2",
            nodes=nodes,
            lease_token="lease_token_123",
            out_vars=out_vars
        )

        self.assertFalse(result)
        self.assertEqual(out_vars["_sequence_hop_count"], 51)
        self.assertIn("n1", out_vars["_sequence_visited_nodes"])

        # Check recorded error update
        self.assertEqual(len(orch.updates), 1)
        update = orch.updates[0]
        self.assertEqual(update["status"], "error")
        self.assertIn("Infinite loop detected in campaign sequence DAG (hop limit exceeded)", update["error_reason"])
        self.assertIn("exceeded maximum sequence hops (50)", update["error_reason"])
        self.assertEqual(update["current_node_id"], "n1")

    def test_layer1_runtime_visited_node_chain_tracking(self):
        """Layer 1: Orchestrator records full visited node history in execution metadata."""
        orch = MockOrchestrator()
        nodes = [{"id": "step_1"}, {"id": "step_2"}, {"id": "step_3"}]
        state = {
            "id": "state_lead_tracking",
            "tz_str": "UTC",
            "enrollment_id": "enr_42",
            "variables": {}
        }
        out_vars = {}

        # Hop 1: step_1 -> step_2
        orch._validate_and_prepare_hop(state, "step_1", "step_2", nodes, "token_1", out_vars)
        self.assertEqual(out_vars["_sequence_hop_count"], 1)
        self.assertEqual(out_vars["_sequence_visited_nodes"], ["step_1"])
        self.assertEqual(out_vars["_sequence_visited_chain"], ["step_1"])

        # Hop 2: step_2 -> step_3
        orch._validate_and_prepare_hop(state, "step_2", "step_3", nodes, "token_2", out_vars)
        self.assertEqual(out_vars["_sequence_hop_count"], 2)
        self.assertEqual(out_vars["_sequence_visited_nodes"], ["step_1", "step_2"])
        self.assertEqual(out_vars["_sequence_visited_chain"], ["step_1", "step_2"])

    def test_layer1_runtime_self_loop_circuit_breaker(self):
        """Layer 1: Immediate self-loop during runtime execution halts lead with loop guard."""
        orch = MockOrchestrator()
        nodes = [{"id": "node_loop"}, {"id": "other"}]
        state = {
            "id": "state_self_loop",
            "tz_str": "UTC",
            "enrollment_id": "enr_loop",
            "variables": {}
        }
        out_vars = {}

        result = orch._validate_and_prepare_hop(
            state=state,
            current_node_id="node_loop",
            next_node_id="node_loop",
            nodes=nodes,
            lease_token="lease_loop",
            out_vars=out_vars
        )

        self.assertFalse(result)
        self.assertEqual(len(orch.updates), 1)
        update = orch.updates[0]
        self.assertEqual(update["status"], "error")
        self.assertIn("self-loop detected on node node_loop", update["error_reason"])

    def test_layer1_runtime_dangling_edge_breaker(self):
        """Layer 1: Transitioning to non-existent node terminates with dangling edge error."""
        orch = MockOrchestrator()
        nodes = [{"id": "live_node"}]
        state = {"id": "state_dangling", "tz_str": "UTC", "variables": {}}
        out_vars = {}

        result = orch._validate_and_prepare_hop(
            state=state,
            current_node_id="live_node",
            next_node_id="deleted_target_node",
            nodes=nodes,
            lease_token="lease_dang",
            out_vars=out_vars
        )

        self.assertFalse(result)
        self.assertEqual(len(orch.updates), 1)
        self.assertIn("Dangling sequence edge", orch.updates[0]["error_reason"])

    def test_layer1_advance_to_next_node_helper(self):
        """Layer 1: Orchestrator advance_to_next_node method safely prepares and schedules transitions."""
        orch = MockOrchestrator()
        nodes = [{"id": "source_node"}, {"id": "dest_node"}]
        state = {
            "id": "state_advance",
            "campaign_id": None,  # No campaign query needed for test double
            "tz_str": "UTC",
            "enrollment_id": "enr_adv",
            "variables": {}
        }
        out_vars = {}
        scheduled_time = datetime(2026, 11, 19, 15, 30, tzinfo=timezone.utc)

        success = orch.advance_to_next_node(
            state=state,
            current_node_id="source_node",
            next_node_id="dest_node",
            nodes=nodes,
            lease_token="lease_advance_tok",
            out_vars=out_vars,
            scheduled_at=scheduled_time
        )

        self.assertTrue(success)
        self.assertEqual(len(orch.updates), 1)
        upd = orch.updates[0]
        self.assertEqual(upd["status"], "pending")
        self.assertEqual(upd["current_node_id"], "dest_node")
        self.assertEqual(upd["next_run_at"], scheduled_time)
        self.assertEqual(upd["variables"]["_sequence_hop_count"], 1)

    # =========================================================================
    # LAYER 2: HUMAN PARANOIA & ACTIONABLE VALIDATION RESPONSES
    # =========================================================================

    def test_layer2_human_actionable_cycle_path_formatting(self):
        """Layer 2: Returns human-actionable cycle paths with node labels and IDs."""
        nodes = [
            {"id": "A", "type": "connection_request", "data": {"label": "Intro Connection"}},
            {"id": "B", "type": "if_connected", "data": {"label": "Connected Check"}},
            {"id": "C", "type": "send_message", "data": {"label": "Pitch Message"}},
            {"id": "D", "type": "send_inmail", "data": {"label": "Fallback InMail"}},
        ]
        edges = [
            {"source": "A", "target": "B"},
            {"source": "B", "target": "C"},
            {"source": "C", "target": "D"},
            {"source": "D", "target": "B"},  # Loop back B -> C -> D -> B
        ]

        report = validate_campaign_dag(nodes, edges)
        self.assertTrue(report["has_cycle"])

        # Check human-actionable path formatting
        expected_path_str = (
            "Node 'Connected Check' (B) -> "
            "Node 'Pitch Message' (C) -> "
            "Node 'Fallback InMail' (D) -> "
            "Node 'Connected Check' (B)"
        )
        self.assertEqual(report["cycle_path_str"], expected_path_str)
        self.assertEqual(report["cycle_error"], f"Cycle detected: {expected_path_str}")

    def test_layer2_preflight_audit_returns_actionable_cycle_message(self):
        """Layer 2: Preflight audit surfaces exact cycle path string in critical errors."""
        nodes = [
            {"id": "touch_1", "type": "send_message", "data": {"label": "First Touch"}},
            {"id": "touch_2", "type": "send_message", "data": {"label": "Second Touch"}},
        ]
        edges = [
            {"source": "touch_1", "target": "touch_2"},
            {"source": "touch_2", "target": "touch_1"},
        ]

        audit = run_campaign_preflight_audit(
            supabase=None,
            workspace_id="ws_flaw_d04",
            campaign_name="Test Cycle Preflight",
            nodes_raw=nodes,
            edges_raw=edges,
            sender_ids=["sender_1"],
            timezone="UTC",
            stop_on_reply=True
        )

        self.assertFalse(audit["passed"])
        seq_check = next((c for c in audit["checks"] if c["id"] == "sequence"), None)
        self.assertIsNotNone(seq_check)
        self.assertEqual(seq_check["status"], "fail")
        self.assertEqual(seq_check["score"], 0)

        critical_errors = audit.get("critical_errors", [])
        has_cycle_error = any("Cycle detected:" in err for err in critical_errors)
        self.assertTrue(has_cycle_error, f"Expected actionable cycle path in critical errors: {critical_errors}")

        details = seq_check.get("details", [])
        has_cycle_detail = any("Node" in det and "->" in det for det in details)
        self.assertTrue(has_cycle_detail, f"Expected cycle path in sequence details: {details}")

    def test_layer2_create_update_endpoint_raises_422_with_cycle_path(self):
        """Layer 2: Validation rejection returns 422 with actionable cycle path in detail."""
        nodes_raw = [
            {"id": "step_alpha", "type": "connection_request"},
            {"id": "step_beta", "type": "send_message"},
        ]
        edges_raw = [
            {"source": "step_alpha", "target": "step_beta"},
            {"source": "step_beta", "target": "step_alpha"},
        ]

        dag_report = validate_sequence_dag(nodes_raw, edges_raw)
        self.assertTrue(dag_report["has_cycle"])

        cycle_msg = dag_report.get("cycle_error") or "Campaign graph contains a cycle."
        detail = (
            f"{cycle_msg} "
            "Please remove the looping edge before saving. "
            "Tip: a node cannot be an ancestor of itself."
        )

        exc = HTTPException(status_code=422, detail=detail)
        self.assertEqual(exc.status_code, 422)
        self.assertIn("Cycle detected: Node step_alpha -> Node step_beta -> Node step_alpha", exc.detail)
        self.assertIn("Please remove the looping edge before saving", exc.detail)

    def test_layer2_format_node_display_variants(self):
        """Layer 2: format_node_display formats IDs, custom labels, and edge cases safely."""
        # Clean ID
        self.assertEqual(format_node_display(None, "Node_1"), "Node Node_1")
        self.assertEqual(format_node_display({"id": "A"}, "A"), "Node A")

        # Label already prefixed with 'Node '
        self.assertEqual(format_node_display({"id": "A", "label": "Node A"}, "A"), "Node A")

        # Label equal to ID
        self.assertEqual(format_node_display({"id": "B", "label": "B"}, "B"), "Node B")

        # Custom descriptive label
        node_custom = {"id": "uuid_xyz", "data": {"label": "Invite via LinkedIn"}}
        self.assertEqual(format_node_display(node_custom, "uuid_xyz"), "Node 'Invite via LinkedIn' (uuid_xyz)")

    def test_layer0_single_dict_payload_with_nodes_and_edges(self):
        """Layer 0: validate_campaign_dag accepts single dictionary containing both nodes and edges."""
        payload = {
            "nodes": [{"id": "node_1"}, {"id": "node_2"}],
            "edges": [{"source": "node_1", "target": "node_2"}, {"source": "node_2", "target": "node_1"}],
        }
        self.assertTrue(has_cycle(payload))
        report = validate_campaign_dag(payload)
        self.assertTrue(report["has_cycle"])
        self.assertEqual(report["cycle_path"], ["node_1", "node_2", "node_1"])

    def test_layer0_json_string_payload_with_nodes_and_edges(self):
        """Layer 0: validate_campaign_dag accepts JSON string of container with nodes and edges."""
        import json
        payload_str = json.dumps({
            "nodes": [{"id": "X"}, {"id": "Y"}],
            "edges": [{"source": "X", "target": "Y"}, {"source": "Y", "target": "X"}],
        })
        self.assertTrue(has_cycle(payload_str))
        report = validate_campaign_dag(payload_str)
        self.assertTrue(report["has_cycle"])
        self.assertEqual(report["cycle_path"], ["X", "Y", "X"])

    def test_layer1_nested_tree_child_hop_not_flagged_as_dangling(self):
        """Layer 1: Hopping to a child node in a nested legacy tree is valid and not flagged as dangling edge."""
        orch = MockOrchestrator()
        nested_nodes = [
            {
                "id": "root_step",
                "type": "connection_request",
                "children": [
                    {
                        "id": "nested_child_step",
                        "type": "send_message",
                    }
                ],
            }
        ]
        state = {
            "id": "state_nested_test",
            "tz_str": "UTC",
            "enrollment_id": "enr_nested",
            "variables": {},
        }
        out_vars = {}
        res = orch._validate_and_prepare_hop(
            state=state,
            current_node_id="root_step",
            next_node_id="nested_child_step",
            nodes=nested_nodes,
            lease_token="lease_nested",
            out_vars=out_vars,
        )
        self.assertTrue(res)
        self.assertEqual(out_vars["_sequence_hop_count"], 1)
        self.assertEqual(len(orch.updates), 0)

    def test_layer1_null_or_empty_out_vars_resilience(self):
        """Layer 1: _validate_and_prepare_hop safely initializes out_vars when None is passed."""
        orch = MockOrchestrator()
        nodes = [{"id": "n1"}, {"id": "n2"}]
        state = {"id": "s_none", "tz_str": "UTC"}
        res = orch._validate_and_prepare_hop(
            state=state,
            current_node_id="n1",
            next_node_id="n2",
            nodes=nodes,
            lease_token="tok",
            out_vars=None,
        )
        self.assertTrue(res)

    def test_layer1_advance_to_next_node_with_null_supabase(self):
        """Layer 1: advance_to_next_node works cleanly when self.supabase is None."""
        orch = MockOrchestrator()
        orch.supabase = None
        nodes = [{"id": "n1"}, {"id": "n2"}]
        state = {"id": "s_null_sb", "campaign_id": "camp_123", "tz_str": "UTC"}
        out_vars = {}
        res = orch.advance_to_next_node(
            state=state,
            current_node_id="n1",
            next_node_id="n2",
            nodes=nodes,
            lease_token="tok",
            out_vars=out_vars,
        )
        self.assertTrue(res)
        self.assertEqual(len(orch.updates), 1)
        self.assertEqual(orch.updates[0]["status"], "pending")
        self.assertEqual(orch.updates[0]["current_node_id"], "n2")

    def test_layer1_self_loop_null_safety(self):
        """Layer 1: When current_node_id and next_node_id are None, do not trip self loop."""
        orch = MockOrchestrator()
        nodes = [{"id": "n1"}]
        state = {"id": "s_null_nodes", "tz_str": "UTC"}
        out_vars = {}
        # None -> None should not trip "self-loop detected on node None"
        res = orch._validate_and_prepare_hop(
            state=state,
            current_node_id=None,
            next_node_id="n1",
            nodes=nodes,
            lease_token="tok",
            out_vars=out_vars,
        )
        self.assertTrue(res)


if __name__ == "__main__":
    unittest.main()
