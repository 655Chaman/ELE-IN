"""
Three-Layer Paranoia Framework: Campaign Sequence DAG Validator & Loop Guard
- Layer 0 (Foundational): Iterative Tarjan SCC and 3-color DFS cycle detection with branch-format normalization.
- Layer 1 (Environmental): Stack-safe iterative traversal (zero RecursionError risk on 1,500+ node graphs),
  dual edge-key normalization (source/target and source_node_id/target_node_id), and malformed payload resilience.
- Layer 2 (Human Paranoia): Actionable human-readable cycle paths (e.g. Node A -> Node B -> Node C -> Node B),
  isolated/orphaned node detection, dangling edge guards, and dead-end conditional branch warnings.
"""
import json
from collections import deque
from typing import List, Dict, Any, Set, Optional, Tuple

TOUCHPOINT_KEYWORDS = (
    "message", "connection", "inmail", "followup", "invite", "voice_note",
    "email", "mail", "multimodal", "video_card", "voice_script", "call", "sms"
)
BRANCH_NODE_TYPES = {
    "if_connected", "if_replied", "if_icp_score", "ab_split", "weighted_split",
    "icp_score_gate", "open_profile_check", "retarget_omnichannel",
    "fallback_to_inmail", "abm_multithread", "displacement", "boomerang_revival"
}


def _extract_edge_endpoints(edge: Any) -> tuple:
    if not isinstance(edge, dict):
        return None, None
    src = edge.get("source") if edge.get("source") is not None else edge.get("source_node_id")
    tgt = edge.get("target") if edge.get("target") is not None else edge.get("target_node_id")
    if src is None or tgt is None:
        return None, None
    src_str = str(src).strip()
    tgt_str = str(tgt).strip()
    if not src_str or not tgt_str:
        return None, None
    return src_str, tgt_str


def _normalize_edges_list(raw_edges: Any, fallback_nodes: Any = None) -> List[dict]:
    if isinstance(raw_edges, str):
        try:
            raw_edges = json.loads(raw_edges)
        except Exception:
            return []
    if isinstance(raw_edges, dict):
        if "edges" in raw_edges and isinstance(raw_edges["edges"], list):
            raw_edges = raw_edges["edges"]
        elif "sequence" in raw_edges and isinstance(raw_edges["sequence"], dict):
            raw_edges = raw_edges["sequence"].get("edges") or []
        else:
            raw_edges = []
    if not isinstance(raw_edges, list) or len(raw_edges) == 0:
        if fallback_nodes is not None:
            container = fallback_nodes
            if isinstance(container, str):
                try:
                    container = json.loads(container)
                except Exception:
                    container = None
            if isinstance(container, dict):
                if "edges" in container and isinstance(container["edges"], list):
                    return [e for e in container["edges"] if isinstance(e, dict)]
                if "sequence" in container and isinstance(container["sequence"], dict):
                    seq_edges = container["sequence"].get("edges")
                    if isinstance(seq_edges, list):
                        return [e for e in seq_edges if isinstance(e, dict)]
        return []
    return [e for e in raw_edges if isinstance(e, dict)]


def _normalize_nodes_list(raw_nodes: Any) -> List[dict]:
    if isinstance(raw_nodes, str):
        try:
            raw_nodes = json.loads(raw_nodes)
        except Exception:
            return []
    if isinstance(raw_nodes, dict):
        if "nodes" in raw_nodes and isinstance(raw_nodes["nodes"], list):
            raw_nodes = raw_nodes["nodes"]
        elif "rootNodes" in raw_nodes and isinstance(raw_nodes["rootNodes"], list):
            raw_nodes = raw_nodes["rootNodes"]
        elif "sequence" in raw_nodes and isinstance(raw_nodes["sequence"], dict):
            raw_nodes = raw_nodes["sequence"].get("rootNodes") or raw_nodes["sequence"].get("nodes") or []
        else:
            raw_nodes = [raw_nodes]
    if not isinstance(raw_nodes, list):
        return []

    # Iterative flattening to collect all nodes including nested children
    flattened: List[dict] = []
    seen_obj_ids: Set[int] = set()
    stack = list(raw_nodes)
    while stack:
        curr = stack.pop(0)
        if not isinstance(curr, dict):
            continue
        obj_id = id(curr)
        if obj_id in seen_obj_ids:
            continue
        seen_obj_ids.add(obj_id)

        if curr.get("id") is not None:
            flattened.append(curr)

        # Inspect children for nested node dicts
        ndata = curr.get("data") if isinstance(curr.get("data"), dict) else {}
        ncfg = curr.get("config") if isinstance(curr.get("config"), dict) else {}
        children = curr.get("children") or ndata.get("children") or ncfg.get("children")
        if isinstance(children, dict):
            for handle, child_list in children.items():
                if isinstance(child_list, list):
                    for c in child_list:
                        if isinstance(c, dict):
                            stack.append(c)
                elif isinstance(child_list, dict):
                    stack.append(child_list)
        elif isinstance(children, list):
            for c in children:
                if isinstance(c, dict):
                    stack.append(c)

        # Inspect branches for nested node dicts
        branches = curr.get("branches") or ndata.get("branches") or ncfg.get("branches")
        if isinstance(branches, list):
            for b in branches:
                if isinstance(b, dict):
                    bnode = b.get("node") or b.get("target_node")
                    if isinstance(bnode, dict):
                        stack.append(bnode)
        elif isinstance(branches, dict):
            for handle, b_val in branches.items():
                if isinstance(b_val, dict) and b_val.get("id") is not None:
                    stack.append(b_val)
    return flattened


def extract_all_edges(nodes: Any, edges: Any = None) -> List[dict]:
    """
    Extracts all directed edges from both explicit edges parameter and
    implicit node branching constructs (children, branches, conditional_paths, next_node_id).
    Returns normalized edge dicts: [{"source": src, "target": tgt, "handle": handle}, ...]
    """
    safe_edges = _normalize_edges_list(edges, fallback_nodes=nodes)
    safe_nodes = _normalize_nodes_list(nodes)

    extracted: List[dict] = []
    seen_edge_tuples: Set[Tuple[str, str, str]] = set()

    def _add_edge(src: Any, tgt: Any, handle: Optional[str] = None):
        if src is None or tgt is None:
            return
        s = str(src).strip()
        t = str(tgt).strip()
        if not s or not t:
            return
        h = str(handle).strip() if handle else ""
        tup = (s, t, h)
        if tup not in seen_edge_tuples:
            seen_edge_tuples.add(tup)
            edge_dict = {"source": s, "target": t}
            if h:
                edge_dict["handle"] = h
                edge_dict["sourceHandle"] = h
            extracted.append(edge_dict)

    # 1. Explicit edges
    for e in safe_edges:
        src, tgt = _extract_edge_endpoints(e)
        if src and tgt:
            h = e.get("sourceHandle") or e.get("source_handle") or e.get("handle") or ""
            _add_edge(src, tgt, h)

    # 2. Implicit edges from node structure
    for n in safe_nodes:
        if not isinstance(n, dict) or n.get("id") is None:
            continue
        src_id = str(n["id"]).strip()
        ndata = n.get("data") if isinstance(n.get("data"), dict) else {}
        ncfg = n.get("config") if isinstance(n.get("config"), dict) else {}

        # a. children (dict or list)
        children = n.get("children") or ndata.get("children") or ncfg.get("children")
        if isinstance(children, dict):
            for handle_name, child_val in children.items():
                if isinstance(child_val, list):
                    for c in child_val:
                        cid = (c.get("id") or c.get("target") or c.get("node_id")) if isinstance(c, dict) else c
                        _add_edge(src_id, cid, handle_name)
                elif isinstance(child_val, dict):
                    cid = child_val.get("id") or child_val.get("target") or child_val.get("node_id")
                    _add_edge(src_id, cid, handle_name)
                elif isinstance(child_val, (str, int)):
                    _add_edge(src_id, str(child_val), handle_name)
        elif isinstance(children, list):
            for c in children:
                cid = (c.get("id") or c.get("target") or c.get("node_id")) if isinstance(c, dict) else c
                _add_edge(src_id, cid)

        # b. branches (list or dict)
        branches = n.get("branches") or ndata.get("branches") or ncfg.get("branches")
        if isinstance(branches, list):
            for b in branches:
                if isinstance(b, dict):
                    btgt = b.get("target") or b.get("target_node_id") or b.get("target_id") or b.get("node_id") or b.get("id")
                    bhandle = b.get("handle") or b.get("label") or b.get("branch")
                    _add_edge(src_id, btgt, bhandle)
                elif isinstance(b, (str, int)):
                    _add_edge(src_id, str(b))
        elif isinstance(branches, dict):
            for bhandle, btgt in branches.items():
                if isinstance(btgt, dict):
                    cid = btgt.get("target") or btgt.get("target_node_id") or btgt.get("id") or btgt.get("node_id")
                    _add_edge(src_id, cid, str(bhandle))
                elif isinstance(btgt, (str, int)):
                    _add_edge(src_id, str(btgt), str(bhandle))

        # c. conditional_paths
        cond_paths = n.get("conditional_paths") or ndata.get("conditional_paths") or ncfg.get("conditional_paths")
        if isinstance(cond_paths, list):
            for cp in cond_paths:
                if isinstance(cp, dict):
                    cptgt = cp.get("target") or cp.get("target_node_id") or cp.get("node_id")
                    _add_edge(src_id, cptgt, cp.get("condition") or cp.get("handle"))
        elif isinstance(cond_paths, dict):
            for cphandle, cptgt in cond_paths.items():
                _add_edge(src_id, cptgt, str(cphandle))

        # d. next_node_id / on_success / on_failure / fallback_node_id / next_node / target_node_id / target_id
        for direct_key in (
            "next_node_id", "on_success", "on_failure", "fallback_node_id",
            "displacement_node_id", "next_node", "target_node_id", "target_id"
        ):
            val = n.get(direct_key) or ndata.get(direct_key) or ncfg.get(direct_key)
            if val is not None and isinstance(val, (str, int)):
                _add_edge(src_id, str(val), direct_key)

    return extracted


def _is_touchpoint_node(node: dict) -> bool:
    ntype = str(node.get("type") or node.get("node_type") or "").lower()
    return any(k in ntype for k in TOUCHPOINT_KEYWORDS)


def _is_branch_node(node: dict) -> bool:
    ntype = str(node.get("type") or node.get("node_type") or "").lower()
    return ntype in BRANCH_NODE_TYPES or ntype.startswith("if_")


def format_node_display(node: Any, node_id: str) -> str:
    """
    Paranoia Layer 2: Formats a node with human-readable label and ID for actionable error messages.
    e.g. Node A, Node 'Connection Request' (node_123), etc.
    """
    nid_str = str(node_id).strip()
    if not isinstance(node, dict):
        if nid_str.startswith("Node "):
            return nid_str
        return f"Node {nid_str}"

    label = (
        node.get("label")
        or (node.get("data") if isinstance(node.get("data"), dict) else {}).get("label")
        or node.get("name")
    )
    if label and str(label).strip():
        lbl = str(label).strip()
        if lbl.startswith("Node "):
            return lbl
        if lbl.lower() == nid_str.lower():
            return f"Node {lbl}"
        return f"Node '{lbl}' ({nid_str})"

    if nid_str.startswith("Node "):
        return nid_str
    return f"Node {nid_str}"


def tarjan_scc(nodes: Any, edges: Any = None) -> List[List[str]]:
    """
    Iterative Tarjan's Strongly Connected Components (SCC) algorithm.
    Guaranteed O(V + E) runtime and zero RecursionError risk on deep graphs.
    Returns a list of SCCs, where each SCC is a list of node IDs.
    """
    safe_nodes = _normalize_nodes_list(nodes)
    all_edges = extract_all_edges(nodes, edges)

    node_ids: List[str] = []
    seen_ids: Set[str] = set()
    for n in safe_nodes:
        if isinstance(n, dict) and n.get("id") is not None:
            nid = str(n["id"]).strip()
            if nid and nid not in seen_ids:
                seen_ids.add(nid)
                node_ids.append(nid)

    if not node_ids:
        return []

    adj: Dict[str, List[str]] = {nid: [] for nid in node_ids}
    seen_edge_pairs: Set[Tuple[str, str]] = set()
    for e in all_edges:
        src, tgt = _extract_edge_endpoints(e)
        if src in seen_ids and tgt in seen_ids:
            pair = (src, tgt)
            if pair not in seen_edge_pairs:
                seen_edge_pairs.add(pair)
                adj[src].append(tgt)

    sccs: List[List[str]] = []
    index_counter = 0
    indices: Dict[str, int] = {}
    lowlink: Dict[str, int] = {}
    on_stack: Dict[str, bool] = {nid: False for nid in node_ids}
    scc_stack: List[str] = []

    for start_node in node_ids:
        if start_node in indices:
            continue

        call_stack = [[start_node, 0]]
        indices[start_node] = index_counter
        lowlink[start_node] = index_counter
        index_counter += 1
        scc_stack.append(start_node)
        on_stack[start_node] = True

        while call_stack:
            curr, nbr_idx = call_stack[-1]
            neighbors = adj.get(curr, [])

            if nbr_idx < len(neighbors):
                nxt = neighbors[nbr_idx]
                call_stack[-1][1] += 1

                if nxt not in on_stack:
                    continue

                if nxt not in indices:
                    indices[nxt] = index_counter
                    lowlink[nxt] = index_counter
                    index_counter += 1
                    scc_stack.append(nxt)
                    on_stack[nxt] = True
                    call_stack.append([nxt, 0])
                elif on_stack[nxt]:
                    lowlink[curr] = min(lowlink[curr], indices[nxt])
            else:
                if len(call_stack) > 1:
                    parent = call_stack[-2][0]
                    lowlink[parent] = min(lowlink[parent], lowlink[curr])

                if lowlink[curr] == indices[curr]:
                    component: List[str] = []
                    while True:
                        w = scc_stack.pop()
                        on_stack[w] = False
                        component.append(w)
                        if w == curr:
                            break
                    sccs.append(component)

                call_stack.pop()

    return sccs


def find_cycle_path(nodes: Any, edges: Any = None) -> Optional[List[str]]:
    """
    Iterative 3-Color DFS cycle path detector.
    Returns the exact directed sequence of node IDs forming the cycle (e.g. ['A', 'B', 'C', 'B']),
    or None if the graph is strictly acyclic.
    Guaranteed zero RecursionError risk on graphs of arbitrary depth (1,500+ nodes).
    Handles direct self-loops (['A', 'A']) and multi-node indirect cycles (['A', 'B', 'C', 'D', 'B']).
    """
    safe_nodes = _normalize_nodes_list(nodes)
    all_edges = extract_all_edges(nodes, edges)

    node_ids: List[str] = []
    seen_ids: Set[str] = set()
    for n in safe_nodes:
        if isinstance(n, dict) and n.get("id") is not None:
            nid = str(n["id"]).strip()
            if nid and nid not in seen_ids:
                seen_ids.add(nid)
                node_ids.append(nid)

    if not node_ids:
        return None

    adj: Dict[str, List[str]] = {nid: [] for nid in node_ids}
    seen_edge_pairs: Set[Tuple[str, str]] = set()
    for e in all_edges:
        src, tgt = _extract_edge_endpoints(e)
        if src in seen_ids and tgt in seen_ids:
            pair = (src, tgt)
            if pair not in seen_edge_pairs:
                seen_edge_pairs.add(pair)
                adj[src].append(tgt)

    # 1. Immediate self-loop check for fast path
    for nid in node_ids:
        if nid in adj.get(nid, []):
            return [nid, nid]

    # 2. Iterative 3-color DFS
    WHITE, GRAY, BLACK = 0, 1, 2
    color: Dict[str, int] = {nid: WHITE for nid in node_ids}

    for start_node in node_ids:
        if color[start_node] != WHITE:
            continue

        call_stack = [[start_node, 0]]
        path = [start_node]
        color[start_node] = GRAY

        while call_stack:
            curr, nbr_idx = call_stack[-1]
            neighbors = adj.get(curr, [])

            if nbr_idx < len(neighbors):
                nxt = neighbors[nbr_idx]
                call_stack[-1][1] += 1

                if nxt not in color:
                    continue

                if color[nxt] == GRAY:
                    # Back-edge detected! Extract directed cycle path.
                    try:
                        cycle_start = path.index(nxt)
                        return path[cycle_start:] + [nxt]
                    except ValueError:
                        return [curr, nxt]
                elif color[nxt] == WHITE:
                    color[nxt] = GRAY
                    path.append(nxt)
                    call_stack.append([nxt, 0])
            else:
                color[curr] = BLACK
                path.pop()
                call_stack.pop()

    return None


def has_cycle(nodes: Any, edges: Any = None) -> bool:
    """
    Returns True if the directed graph contains any cycle.
    Supports both explicit edges and implicit branch constructs (children, branches, etc.).
    Guaranteed zero RecursionError on graphs of arbitrary depth.
    """
    return find_cycle_path(nodes, edges) is not None


def validate_campaign_dag(nodes: Any, edges: Any = None, campaign_meta: Optional[dict] = None) -> Dict[str, Any]:
    """
    Performs full DAG structural, reachability, and cycle analysis.
    Layer 0 (Foundational): Tarjan SCC and iterative 3-color DFS cycle detection.
    Layer 1 (Environmental): Stack-safe iterative algorithms, dual edge-key normalization, malformed payload resilience.
    Layer 2 (Human Paranoia): Actionable human-readable cycle paths, orphaned canvas node detection, dead-end branch identification.
    """
    safe_nodes = _normalize_nodes_list(nodes)
    safe_edges = _normalize_edges_list(edges, fallback_nodes=nodes)
    all_edges = extract_all_edges(nodes, edges)

    node_map: Dict[str, dict] = {}
    node_order: List[str] = []
    duplicate_node_ids: List[str] = []
    seen_raw_ids: Set[str] = set()

    for n in safe_nodes:
        nid = str(n["id"]).strip()
        if nid:
            if nid in seen_raw_ids and nid not in duplicate_node_ids:
                duplicate_node_ids.append(nid)
            seen_raw_ids.add(nid)
            if nid not in node_map:
                node_map[nid] = n
                node_order.append(nid)

    if not node_order:
        return {
            "has_cycle": False,
            "cycle_path": None,
            "cycle_path_str": None,
            "cycle_error": None,
            "dangling_edges": [],
            "root_node_ids": [],
            "reachable_node_ids": [],
            "orphaned_node_ids": [],
            "dead_end_branch_nodes": [],
            "total_touchpoints": 0,
            "reachable_touchpoints": 0,
            "invalid_webhook_urls": [],
            "duplicate_node_ids": duplicate_node_ids,
            "scc_components": [],
            "bandit_warnings": [],
            "deliverability_warnings": [],
            "timezone_warnings": [],
            "branch_warnings": [],
        }

    adj: Dict[str, List[str]] = {nid: [] for nid in node_order}
    in_degree: Dict[str, int] = {nid: 0 for nid in node_order}
    out_degree: Dict[str, int] = {nid: 0 for nid in node_order}
    dangling_edges: List[Dict[str, str]] = []

    seen_edges: Set[Tuple[str, str]] = set()
    for e in all_edges:
        src, tgt = _extract_edge_endpoints(e)
        if not src or not tgt:
            continue
        if src not in node_map or tgt not in node_map:
            dangling_edges.append({"source": src, "target": tgt})
            continue
        edge_pair = (src, tgt)
        if edge_pair in seen_edges:
            continue
        seen_edges.add(edge_pair)
        adj[src].append(tgt)
        out_degree[src] += 1
        in_degree[tgt] += 1

    # Cycle Detection & Path Construction
    cycle_path = find_cycle_path(safe_nodes, all_edges)
    cycle_detected = cycle_path is not None
    cycle_path_str: Optional[str] = None
    cycle_error: Optional[str] = None

    if cycle_detected and cycle_path:
        formatted_nodes = [format_node_display(node_map.get(nid), nid) for nid in cycle_path]
        cycle_path_str = " -> ".join(formatted_nodes)
        cycle_error = f"Cycle detected: {cycle_path_str}"

    sccs = tarjan_scc(safe_nodes, all_edges)

    root_node_ids = [nid for nid in node_order if in_degree[nid] == 0]
    connected_roots = [nid for nid in root_node_ids if out_degree[nid] > 0]
    entry_roots = connected_roots if connected_roots else root_node_ids
    if not entry_roots and node_order:
        entry_roots = [node_order[0]]

    # BFS reachability constrained to the primary weakly-connected component
    # so disconnected multi-node components (e.g. C->D separate from A->B) are flagged as orphaned.
    reachable_set: Set[str] = set()
    if not all_edges:
        reachable_set = set(node_order)
    else:
        undirected_adj: Dict[str, List[str]] = {nid: [] for nid in node_order}
        for src_n, targets in adj.items():
            for tgt_n in targets:
                undirected_adj[src_n].append(tgt_n)
                undirected_adj[tgt_n].append(src_n)

        anchor = entry_roots[0]
        primary_component: Set[str] = set()
        comp_q = deque([anchor])
        while comp_q:
            c_node = comp_q.popleft()
            if c_node in primary_component:
                continue
            primary_component.add(c_node)
            for nb in undirected_adj.get(c_node, []):
                if nb not in primary_component:
                    comp_q.append(nb)

        component_roots = [r for r in entry_roots if r in primary_component] or [anchor]
        bfs_queue = deque(component_roots)
        while bfs_queue:
            curr = bfs_queue.popleft()
            if curr in reachable_set:
                continue
            reachable_set.add(curr)
            for nxt in adj.get(curr, []):
                if nxt in primary_component and nxt not in reachable_set:
                    bfs_queue.append(nxt)

    reachable_node_ids = [nid for nid in node_order if nid in reachable_set]
    orphaned_node_ids = []
    if len(node_order) > 1 and len(all_edges) > 0:
        orphaned_node_ids = [nid for nid in node_order if nid not in reachable_set]

    dead_end_branch_nodes = [
        nid for nid in node_order
        if _is_branch_node(node_map[nid]) and out_degree[nid] < 2
    ]

    total_touchpoints = sum(1 for nid in node_order if _is_touchpoint_node(node_map[nid]))
    reachable_touchpoints = sum(1 for nid in reachable_node_ids if _is_touchpoint_node(node_map[nid]))

    # Paranoia Layer 1 & 2 (API-12): Validate destination URLs for webhook nodes against non-HTTP schemes and SSRF
    invalid_webhook_urls: List[Dict[str, Any]] = []
    for nid in node_order:
        node = node_map[nid]
        ndata = node.get("data") if isinstance(node.get("data"), dict) else {}
        ntype = str(node.get("type") or node.get("node_type") or "").lower()
        webhook_url = ndata.get("url") or ndata.get("webhook_url")
        if webhook_url or "webhook" in ntype:
            if not webhook_url or not isinstance(webhook_url, str) or not webhook_url.strip():
                if "webhook" in ntype and ntype not in ("trigger_webhook", "inbound_intent_trigger"):
                    invalid_webhook_urls.append({
                        "node_id": nid,
                        "url": "",
                        "error": "Missing webhook destination URL"
                    })
            else:
                raw_url = str(webhook_url).strip()
                if not (raw_url.startswith("{{") and raw_url.endswith("}}")):
                    try:
                        from core.backend.services.http_client import validate_outbound_url_for_ssrf
                        is_safe, ssrf_err = validate_outbound_url_for_ssrf(raw_url)
                        if not is_safe:
                            invalid_webhook_urls.append({
                                "node_id": nid,
                                "url": raw_url,
                                "error": ssrf_err
                            })
                    except Exception as err:
                        invalid_webhook_urls.append({
                            "node_id": nid,
                            "url": raw_url,
                            "error": f"URL validation error: {err}"
                        })

    # Paranoia Layer 2 (Flaw M-01): Validate Multi-Armed Bandit node configurations
    bandit_warnings: List[Dict[str, Any]] = []
    for nid in node_order:
        node = node_map[nid]
        ndata = node.get("data") if isinstance(node.get("data"), dict) else {}
        use_bandit = bool(
            ndata.get("use_bandit")
            or ndata.get("bandit_enabled")
            or str(ndata.get("mode") or "").lower() == "bandit"
            or ndata.get("note_strategy") == "Bandit"
        )
        if use_bandit:
            raw_vars = ndata.get("bandit_variants")
            if isinstance(raw_vars, list):
                active_vars = [v for v in raw_vars if isinstance(v, dict) and v.get("status") != "archived"]
                if len(active_vars) == 1:
                    bandit_warnings.append({
                        "node_id": nid,
                        "warning": f"Node '{nid}' has Multi-Armed Bandit enabled but configures only 1 active variant. Multi-Armed Bandit requires at least 2 active variants to test copy angles.",
                        "variant_count": 1
                    })
                elif len(active_vars) == 0:
                    bandit_warnings.append({
                        "node_id": nid,
                        "warning": f"Node '{nid}' has Multi-Armed Bandit enabled but no copy variants are configured.",
                        "variant_count": 0
                    })
                else:
                    # Check duplicate copy texts
                    seen_texts = set()
                    for v in active_vars:
                        txt = str(v.get("template_text") or v.get("body") or v.get("note") or "").strip().lower()
                        if txt and txt in seen_texts:
                            bandit_warnings.append({
                                "node_id": nid,
                                "warning": f"Node '{nid}' contains duplicate copy variants with identical templates. Each bandit arm should test a distinct angle.",
                                "duplicate_text_prefix": txt[:40]
                            })
                            break
                        if txt:
                            seen_texts.add(txt)

    # Paranoia Layer 2 (Flaw W-02): Validate sender domain deliverability and DNSBL pre-flight warnings
    deliverability_warnings: List[Dict[str, Any]] = []
    for nid in node_order:
        node = node_map[nid]
        ndata = node.get("data") if isinstance(node.get("data"), dict) else {}
        action = str(ndata.get("action") or node.get("type") or "").lower()
        if any(keyword in action for keyword in ("email", "mail")):
            from_email = str(ndata.get("from_email") or ndata.get("sender_email") or "").strip()
            if from_email and "@" in from_email:
                domain_part = from_email.split("@")[-1].strip().lower()
                # Check for non-routable or test domains
                if domain_part in ("localhost", "example.com", "test.com") or domain_part.endswith(".local"):
                    deliverability_warnings.append({
                        "node_id": nid,
                        "warning": f"Node '{nid}' configures non-routable sender domain '{domain_part}'. Outreach will fail authentication.",
                        "domain": domain_part,
                        "reason": "INVALID_OR_TEST_DOMAIN"
                    })

            # Check if attached sender inbox has burnout or emergency pause status
            selected_inb = ndata.get("selected_inbox")
            if isinstance(selected_inb, dict):
                b_st = str(selected_inb.get("domain_burnout_status") or "").upper()
                i_st = str(selected_inb.get("status") or "").upper()
                is_p = bool(selected_inb.get("emergency_paused", False) or i_st == "EMERGENCY_PAUSED" or b_st == "EMERGENCY_PAUSED")
                if b_st in ("BURNOUT_QUARANTINED", "BURNOUT", "QUARANTINED") or i_st in ("QUARANTINED", "PAUSED") or is_p:
                    deliverability_warnings.append({
                        "node_id": nid,
                        "warning": f"Node '{nid}' attaches sender inbox '{selected_inb.get('email')}' which is currently {b_st or i_st or 'EMERGENCY_PAUSED'}. Outbound emails will be deferred or rejected.",
                        "domain": str(selected_inb.get("email", "")).split("@")[-1] if "@" in str(selected_inb.get("email", "")) else None,
                        "reason": b_st or i_st or "EMERGENCY_PAUSED"
                    })
                else:
                    raw_health = (
                        selected_inb.get("warmup_health_score")
                        if selected_inb.get("warmup_health_score") is not None
                        else selected_inb.get("health_score")
                    )
                    health_val = int(raw_health) if raw_health is not None else 100
                    if health_val < 50:
                        deliverability_warnings.append({
                            "node_id": nid,
                            "warning": f"Node '{nid}' attaches sender inbox with low deliverability health ({health_val}/100). Outreach may land in spam folders.",
                            "domain": str(selected_inb.get("email", "")).split("@")[-1] if "@" in str(selected_inb.get("email", "")) else None,
                            "reason": "LOW_HEALTH_SCORE"
                        })

    # Paranoia Layer 2 (Flaw T-01): Timezone & Schedule Pre-Flight Sanity Checks
    timezone_warnings: List[Dict[str, Any]] = []

    # Check campaign metadata timezone & schedule
    effective_meta = campaign_meta
    if effective_meta is None and isinstance(nodes, dict):
        effective_meta = nodes.get("metadata") or nodes.get("schedule") or nodes

    if isinstance(effective_meta, dict):
        raw_tz = (
            effective_meta.get("timezone")
            or effective_meta.get("fallback_timezone")
            or (effective_meta.get("schedule") or {}).get("timezone")
        )
        if raw_tz and isinstance(raw_tz, str) and raw_tz.strip():
            try:
                from campaigns.backend.services.timezone_utils import canonicalize_timezone_name
                canon_tz = canonicalize_timezone_name(raw_tz)
                if not canon_tz:
                    timezone_warnings.append({
                        "warning": f"Campaign metadata specifies invalid timezone '{raw_tz}'. Outreach will default to UTC.",
                        "field": "timezone",
                        "value": raw_tz,
                        "reason": "INVALID_TIMEZONE"
                    })
            except Exception:
                pass

        # Check working hours enforcement
        if effective_meta.get("enforce_working_hours") is False:
            timezone_warnings.append({
                "warning": "Campaign explicitly disables working hours enforcement ('enforce_working_hours: false'). Outreach will send 24/7 including midnight local recipient time, risking high recipient spam complaints and domain blacklisting.",
                "field": "enforce_working_hours",
                "value": False,
                "reason": "WORKING_HOURS_DISABLED"
            })

        # Check schedule hours sanity
        sched = effective_meta.get("schedule") if isinstance(effective_meta.get("schedule"), dict) else effective_meta
        if isinstance(sched, dict):
            s_h = sched.get("start_hour")
            e_h = sched.get("end_hour")
            if s_h is not None and e_h is not None:
                try:
                    s_h_val = int(s_h)
                    e_h_val = int(e_h)
                    allow_overnight = bool(
                        sched.get("overnight_sending")
                        or sched.get("overnight_sending_enabled")
                        or sched.get("cross_midnight")
                        or sched.get("allow_overnight")
                    )
                    if s_h_val >= e_h_val and not (allow_overnight and s_h_val > e_h_val):
                        timezone_warnings.append({
                            "warning": f"Schedule start_hour ({s_h_val}) is greater than or equal to end_hour ({e_h_val}) without overnight sending enabled. Standard 9:00 - 17:00 window will be enforced.",
                            "field": "schedule",
                            "start_hour": s_h_val,
                            "end_hour": e_h_val,
                            "reason": "INVERTED_OR_EQUAL_HOURS"
                        })
                except (ValueError, TypeError):
                    pass

    # Node-level timezone check
    for nid in node_order:
        node = node_map[nid]
        ndata = node.get("data") if isinstance(node.get("data"), dict) else {}
        node_tz = ndata.get("timezone") or ndata.get("tz")
        if node_tz and isinstance(node_tz, str) and node_tz.strip():
            try:
                from campaigns.backend.services.timezone_utils import canonicalize_timezone_name
                if not canonicalize_timezone_name(node_tz):
                    timezone_warnings.append({
                        "node_id": nid,
                        "warning": f"Node '{nid}' configures invalid timezone '{node_tz}'.",
                        "field": "node_timezone",
                        "value": node_tz,
                        "reason": "INVALID_NODE_TIMEZONE"
                    })
            except Exception:
                pass

    # Paranoia Layer 2 (Flaw D-05): Multi-branch node handle validation
    KNOWN_MULTI_BRANCH_OUTPUTS = {
        "abm_committee_touch": {"economic buyer", "champion", "technical evaluator", "end user"},
        "abm_multithread": {"economic buyer", "champion", "technical evaluator", "end user"},
        "champion_job_change": {"peak 90-day window", "established role", "internal promotion", "unqualified"},
        "boomerang_revival": {"peak 90-day window", "established role", "internal promotion", "unqualified"},
        "competitive_displacement": {"peak evaluation window", "early contract", "standard outreach", "renewal imminent"},
        "calendar_concierge": {"meeting booked", "slots proposed", "declined / no slot", "halt cadence"},
        "if_connected": {"connected", "not connected"},
        "if_replied": {"replied", "no reply yet", "timeout"},
        "if_email_opened": {"opened", "not opened"},
        "ab_split": {"path a", "path b"},
        "weighted_split": {"path a", "path b"},
    }

    branch_warnings: List[Dict[str, Any]] = []
    for nid in node_order:
        node = node_map[nid]
        ndata = node.get("data") if isinstance(node.get("data"), dict) else {}
        ntype = str(ndata.get("action") or node.get("type") or node.get("node_type") or "").strip().lower()
        if ntype in KNOWN_MULTI_BRANCH_OUTPUTS:
            expected = set(KNOWN_MULTI_BRANCH_OUTPUTS[ntype])
            # Paranoia Layer 1 & 2 (Flaw CMP-02): Dynamic multi-variant and custom branch expansion
            if ntype in ("ab_split", "weighted_split"):
                expected.update({"path_a", "path_b", "variant a", "variant b", "variant_a", "variant_b", "a", "b", "arm a", "arm b", "arm_a", "arm_b"})
                for b_spec in (ndata.get("branches") or ndata.get("variants") or ndata.get("paths") or []):
                    if isinstance(b_spec, dict):
                        b_name = str(b_spec.get("name") or b_spec.get("branch") or b_spec.get("label") or b_spec.get("id") or "").strip().lower()
                        if b_name:
                            expected.add(b_name)
                    elif isinstance(b_spec, str) and b_spec.strip():
                        expected.add(b_spec.strip().lower())

            for e in all_edges:
                src, tgt = _extract_edge_endpoints(e)
                if src == nid and tgt:
                    raw_h = e.get("source_handle") or e.get("sourceHandle") or e.get("label") or e.get("branch") or ""
                    clean_h = str(raw_h).strip().lower()
                    if clean_h and clean_h not in ("then", "next", "default", "output", "success", "done", "fallback"):
                        is_valid_handle = clean_h in expected
                        if not is_valid_handle and ntype in ("ab_split", "weighted_split"):
                            import re
                            if re.match(r"^(?:path|variant|arm|branch)[\s_-]*[a-z0-9]+$", clean_h) or re.match(r"^[a-z0-9]$", clean_h):
                                is_valid_handle = True

                        if not is_valid_handle:
                            branch_warnings.append({
                                "node_id": nid,
                                "node_type": ntype,
                                "unrecognized_handle": raw_h,
                                "warning": f"Node '{nid}' ({ntype}) has outgoing edge with unrecognized branch handle '{raw_h}'. Valid outputs are: {sorted(list(expected))}",
                                "expected_outputs": sorted(list(expected)),
                                "reason": "UNRECOGNIZED_BRANCH_HANDLE"
                            })

    return {
        "has_cycle": cycle_detected,
        "cycle_path": cycle_path,
        "cycle_path_str": cycle_path_str,
        "cycle_error": cycle_error,
        "dangling_edges": dangling_edges,
        "root_node_ids": root_node_ids,
        "reachable_node_ids": reachable_node_ids,
        "orphaned_node_ids": orphaned_node_ids,
        "dead_end_branch_nodes": dead_end_branch_nodes,
        "total_touchpoints": total_touchpoints,
        "reachable_touchpoints": reachable_touchpoints,
        "invalid_webhook_urls": invalid_webhook_urls,
        "duplicate_node_ids": duplicate_node_ids,
        "scc_components": sccs,
        "bandit_warnings": bandit_warnings,
        "deliverability_warnings": deliverability_warnings,
        "timezone_warnings": timezone_warnings,
        "branch_warnings": branch_warnings,
    }


validate_sequence_dag = validate_campaign_dag


def check_optimistic_concurrency(
    existing_campaign: dict,
    current_version: Optional[int] = None,
    expected_version: Optional[int] = None,
    expected_updated_at: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Paranoia Layer 1 & 2: Optimistic Concurrency Control (OCC) for Campaign Sequence Saves.
    Detects multi-tab stale overwrites by comparing caller's expected_version or expected_updated_at
    against the persisted campaign record.
    """
    if not isinstance(existing_campaign, dict):
        return {"conflict": False, "reason": None, "current_version": current_version, "current_updated_at": None}

    meta = existing_campaign.get("metadata") if isinstance(existing_campaign.get("metadata"), dict) else {}
    resolved_version = current_version if isinstance(current_version, int) else meta.get("version")
    db_updated_at = existing_campaign.get("updated_at")

    if expected_version is not None and resolved_version is not None:
        try:
            if int(expected_version) != int(resolved_version):
                return {
                    "conflict": True,
                    "reason": (
                        f"Optimistic concurrency conflict: Campaign was modified by another session "
                        f"(expected version {expected_version}, current version is {resolved_version}). "
                        f"Please refresh before saving."
                    ),
                    "current_version": resolved_version,
                    "current_updated_at": db_updated_at,
                }
        except (ValueError, TypeError):
            pass

    if expected_updated_at is not None and isinstance(db_updated_at, str) and db_updated_at.strip():
        exp_ts = str(expected_updated_at).strip()
        cur_ts = db_updated_at.strip()
        timestamps_differ = False
        if exp_ts and exp_ts != cur_ts:
            try:
                from datetime import datetime, timezone
                exp_dt = datetime.fromisoformat(exp_ts.replace("Z", "+00:00"))
                cur_dt = datetime.fromisoformat(cur_ts.replace("Z", "+00:00"))
                if exp_dt.tzinfo is None:
                    exp_dt = exp_dt.replace(tzinfo=timezone.utc)
                if cur_dt.tzinfo is None:
                    cur_dt = cur_dt.replace(tzinfo=timezone.utc)
                timestamps_differ = exp_dt != cur_dt
            except Exception:
                timestamps_differ = True
        if timestamps_differ:
            return {
                "conflict": True,
                "reason": (
                    f"Optimistic concurrency conflict: Campaign was modified since it was loaded "
                    f"(expected updated_at '{exp_ts}', current is '{cur_ts}'). "
                    f"Please refresh before saving."
                ),
                "current_version": resolved_version,
                "current_updated_at": cur_ts,
            }

    return {
        "conflict": False,
        "reason": None,
        "current_version": resolved_version,
        "current_updated_at": db_updated_at,
    }


def validate_active_campaign_graph_mutation(
    existing_nodes: Any,
    new_nodes: Any,
    in_flight_node_ids: Optional[Set[str]] = None,
    existing_edges: Any = None,
    new_edges: Any = None,
) -> Dict[str, Any]:
    """
    Paranoia Layer 1 & 2: Active-Enrollment Structural Mutation Lock.
    When a campaign is ACTIVE, deleting existing nodes, changing their action/node type,
    rewiring/removing edges, or mutating in-flight nodes orphans active leads.
    """
    old_list = _normalize_nodes_list(existing_nodes)
    new_list = _normalize_nodes_list(new_nodes)

    def _effective_type(n: Dict[str, Any]) -> str:
        ntype = str(n.get("type") or n.get("node_type") or "unknown").strip().lower()
        ndata = n.get("data") if isinstance(n.get("data"), dict) else {}
        if ntype == "action" and ndata.get("action"):
            return f"action:{str(ndata.get('action')).strip().lower()}"
        return ntype

    def _config_sig(n: Dict[str, Any]) -> Dict[str, Any]:
        ndata = n.get("data") if isinstance(n.get("data"), dict) else {}
        keys = ("action", "delay", "delay_days", "days", "delay_hours", "hours", "delay_minutes", "minutes", "body", "message", "subject", "template", "note")
        return {k: ndata.get(k) for k in keys if k in ndata}

    old_map: Dict[str, str] = {}
    old_cfg: Dict[str, Dict[str, Any]] = {}
    for n in old_list:
        nid = str(n["id"]).strip()
        if nid:
            old_map[nid] = _effective_type(n)
            old_cfg[nid] = _config_sig(n)

    new_map: Dict[str, str] = {}
    new_cfg: Dict[str, Dict[str, Any]] = {}
    for n in new_list:
        nid = str(n["id"]).strip()
        if nid:
            new_map[nid] = _effective_type(n)
            new_cfg[nid] = _config_sig(n)

    deleted_node_ids = [nid for nid in old_map if nid not in new_map]
    type_mutated_nodes = [
        {"node_id": nid, "old_type": old_map[nid], "new_type": new_map[nid]}
        for nid in old_map
        if nid in new_map and old_map[nid] != new_map[nid]
    ]
    config_mutated_nodes = [
        nid for nid in old_map
        if nid in new_map and old_cfg.get(nid) != new_cfg.get(nid)
    ]

    edge_mutated_nodes: List[str] = []
    if existing_edges is not None and new_edges is not None:
        old_edge_list = _normalize_edges_list(existing_edges, fallback_nodes=old_list)
        new_edge_list = _normalize_edges_list(new_edges, fallback_nodes=new_list)

        def _edge_key(e: Dict[str, Any]) -> Optional[Tuple[str, str, str]]:
            src, tgt = _extract_edge_endpoints(e)
            if not src or not tgt:
                return None
            handle = str(e.get("source_handle") or e.get("sourceHandle") or e.get("condition") or e.get("branch") or "").strip().lower()
            return (src, tgt, handle)

        old_edge_set = {k for e in old_edge_list for k in [_edge_key(e)] if k is not None}
        new_edge_set = {k for e in new_edge_list for k in [_edge_key(e)] if k is not None}
        removed_or_rewired = old_edge_set - new_edge_set
        edge_mutated_nodes = sorted({src for src, _, _ in removed_or_rewired})

    in_flight_set = {str(x).strip() for x in (in_flight_node_ids or set()) if x}
    mutated_ids = (
        set(deleted_node_ids)
        | {m["node_id"] for m in type_mutated_nodes}
        | set(edge_mutated_nodes)
        | (set(config_mutated_nodes) & in_flight_set)
    )
    orphaned_in_flight = sorted(list(in_flight_set & mutated_ids))

    is_safe = (
        len(deleted_node_ids) == 0
        and len(type_mutated_nodes) == 0
        and len(edge_mutated_nodes) == 0
        and len(orphaned_in_flight) == 0
    )
    return {
        "is_safe": is_safe,
        "deleted_node_ids": deleted_node_ids,
        "type_mutated_nodes": type_mutated_nodes,
        "edge_mutated_nodes": edge_mutated_nodes,
        "config_mutated_nodes": config_mutated_nodes,
        "orphaned_in_flight_nodes": orphaned_in_flight,
    }

