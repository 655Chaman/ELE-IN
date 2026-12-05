"""
Split Routing Utilities for Multi-Variant and Weighted Sequence Nodes.
Three-Layer Sovereign Paranoid Architecture (Flaw CMP-02):
- Layer 0: Foundational Deterministic Basis-Point Distribution (10,000 bp scale, 0.01% precision).
- Layer 1: Environmental Failure Analysis & Weight Normalization (Floating-point desync defense, residual absorption, cross-campaign salt isolation).
- Layer 2: Human Paranoia & Boundary Protection (Negative, NaN, Infinite weights, sub/super-100% total auto-balancing, starvation warnings).
"""

import hashlib
import logging
import math
import re
from typing import Any, Dict, List, Optional, Tuple, Union

logger = logging.getLogger(__name__)

BASIS_POINTS_SCALE = 10000  # 10,000 basis points = 100.00% precision
DEFAULT_BRANCH_A = "Path A"
DEFAULT_BRANCH_B = "Path B"


def sanitize_weight_value(raw_val: Any, default: float = 0.0) -> float:
    """
    Layer 2: Sanitizes raw weight input against NaN, Infinity, negative values, and non-numeric types.
    Clamps between 0.0 and 1,000,000.0 (prevents integer overflow or scientific notation distortion).
    """
    if raw_val is None:
        return default
    try:
        val = float(raw_val)
        if math.isnan(val) or math.isinf(val):
            return default
        return max(0.0, min(1000000.0, val))
    except (ValueError, TypeError):
        return default


def normalize_split_branches(
    branches_spec: Union[List[Any], Dict[str, Any], None],
    fallback_path_a_pct: Optional[float] = None
) -> List[Dict[str, Any]]:
    """
    Layer 0, 1 & 2: Normalizes and validates branch definitions and weights into
    exact basis points (10,000 scale) with residual absorption.
    
    Accepts:
    - List of dicts: [{"name": "Path A", "weight": 50}, {"name": "Path B", "weight": 50}]
    - Dict mapping: {"Path A": 70, "Path B": 30}
    - None / empty: falls back to fallback_path_a_pct or 50/50 ("Path A", "Path B").
    
    Returns:
    List of dicts: [
        {
            "branch": str,
            "weight_raw": float,
            "pct": float,           # Normalized percentage (0.0 .. 100.0)
            "basis_points": int,    # Exact basis points (sum across all branches == 10,000)
            "is_starved": bool      # True if branch receives 0 basis points
        }, ...
    ]
    """
    raw_list: List[Tuple[str, float]] = []

    if isinstance(branches_spec, list) and len(branches_spec) > 0:
        for idx, item in enumerate(branches_spec):
            if isinstance(item, dict):
                name = str(
                    item.get("branch")
                    or item.get("name")
                    or item.get("label")
                    or item.get("id")
                    or f"Path {chr(65 + (idx % 26))}"
                ).strip()
                w_val = item.get("weight") if item.get("weight") is not None else (
                    item.get("pct") if item.get("pct") is not None else (
                        item.get("percentage") if item.get("percentage") is not None else (
                            item.get("ratio", 1.0)
                        )
                    )
                )
                w = sanitize_weight_value(w_val, default=0.0)
                raw_list.append((name, w))
            elif isinstance(item, (str, int, float)):
                name = str(item).strip() if isinstance(item, str) else f"Path {chr(65 + (idx % 26))}"
                raw_list.append((name, 1.0))
    elif isinstance(branches_spec, dict) and len(branches_spec) > 0:
        for name, w_val in branches_spec.items():
            clean_name = str(name).strip() or "Path"
            w = sanitize_weight_value(w_val, default=0.0)
            raw_list.append((clean_name, w))

    # Fallback to standard 2-path split if no valid branches provided
    if not raw_list:
        a_pct = 50.0
        if fallback_path_a_pct is not None:
            a_pct = sanitize_weight_value(fallback_path_a_pct, default=50.0)
            a_pct = max(0.0, min(100.0, a_pct))
        b_pct = max(0.0, 100.0 - a_pct)
        raw_list = [(DEFAULT_BRANCH_A, a_pct), (DEFAULT_BRANCH_B, b_pct)]

    # Merge duplicate branch names cleanly so list weights and dicts never diverge
    if len(raw_list) > 1:
        dedup_weights: Dict[str, float] = {}
        for b_name, b_w in raw_list:
            dedup_weights[b_name] = dedup_weights.get(b_name, 0.0) + b_w
        raw_list = list(dedup_weights.items())

    total_weight = sum(w for _, w in raw_list)

    # Layer 2: All weights zero or non-positive -> assign equal weight across all branches
    if total_weight <= 0.0:
        equal_w = 100.0 / len(raw_list)
        raw_list = [(name, equal_w) for name, _ in raw_list]
        total_weight = 100.0

    # Convert to percentages and preliminary basis points
    preliminary: List[Dict[str, Any]] = []
    total_bp_assigned = 0

    for name, w in raw_list:
        norm_pct = round((w / total_weight) * 100.0, 4)
        bp = int(round((w / total_weight) * BASIS_POINTS_SCALE))
        # Ensure zero-weight branches do not get accidental positive basis points
        if w == 0.0:
            bp = 0
            norm_pct = 0.0
        total_bp_assigned += bp
        preliminary.append({
            "branch": name,
            "weight_raw": w,
            "pct": norm_pct,
            "basis_points": bp,
            "is_starved": bp == 0
        })

    # Layer 1: Residual absorption to guarantee exact sum == 10,000 basis points
    residual = BASIS_POINTS_SCALE - total_bp_assigned
    if residual != 0:
        # Find non-starved branch with the largest allocation to absorb the residual
        candidates = [b for b in preliminary if b["basis_points"] > 0]
        if candidates:
            # Sort by basis points descending, pick highest
            best_candidate = max(candidates, key=lambda b: b["basis_points"])
            best_candidate["basis_points"] += residual
            best_candidate["pct"] = round((best_candidate["basis_points"] / BASIS_POINTS_SCALE) * 100.0, 4)
        else:
            # All were zero (should not happen due to total_weight check above), absorb in first branch
            preliminary[0]["basis_points"] += residual
            preliminary[0]["pct"] = round((preliminary[0]["basis_points"] / BASIS_POINTS_SCALE) * 100.0, 4)
            preliminary[0]["is_starved"] = preliminary[0]["basis_points"] == 0

    return preliminary


def evaluate_split_routing(
    data: Dict[str, Any],
    lead_id: Optional[str] = None,
    node_id: Optional[str] = None,
    campaign_id: Optional[str] = None,
    workspace_id: Optional[str] = None,
    linkedin_url: Optional[str] = None
) -> Dict[str, Any]:
    """
    Layer 0, 1 & 2: Deterministic, cryptographic hash evaluation for split sequence nodes.
    Supports both A/B 2-path splits and arbitrary N-path weighted splits.
    
    Guarantees:
    - 0.01% resolution (10,000 integer buckets).
    - Idempotent and deterministic for identical lead, node, campaign, and workspace.
    - Zero drift across campaign pause/resumes.
    - No cross-campaign collisions between identical node IDs.
    - Full telemetry metadata returned (basis points, normalized percentages, starved branches).
    """
    clean_lid = str(lead_id or data.get("_lead_id") or data.get("lead_id") or linkedin_url or "default").strip()
    clean_nid = str(node_id or data.get("_current_node_id") or data.get("node_id") or "split").strip()
    clean_cid = str(campaign_id or data.get("_campaign_id") or data.get("campaign_id") or "").strip()
    clean_ws = str(workspace_id or data.get("_workspace_id") or data.get("workspace_id") or "").strip()

    # Extract branch definitions or 2-path split percentage
    branches_spec = data.get("variants") or data.get("branches") or data.get("paths") or data.get("split_weights")
    
    fallback_a_pct = None
    if data.get("path_a_pct") is not None:
        fallback_a_pct = sanitize_weight_value(data.get("path_a_pct"), default=50.0)
    elif data.get("split_percentage") is not None:
        fallback_a_pct = sanitize_weight_value(data.get("split_percentage"), default=50.0)
    elif data.get("split_ratio") is not None:
        fallback_a_pct = sanitize_weight_value(data.get("split_ratio"), default=50.0)

    # Normalize branches to 10,000 basis points
    normalized_branches = normalize_split_branches(branches_spec, fallback_path_a_pct=fallback_a_pct)

    # Deterministic Cryptographic Hash (SHA-256)
    # Fixed positional slots prevent simulator vs runtime seed drift or field-shift collisions
    seed_str = f"{clean_ws}:{clean_cid}:{clean_nid}:{clean_lid}"
    
    # 8-char hex substring -> integer in [0, BASIS_POINTS_SCALE - 1]
    raw_hash_int = int(hashlib.sha256(seed_str.encode("utf-8")).hexdigest()[:8], 16)
    bucket_bp = raw_hash_int % BASIS_POINTS_SCALE

    # Bucket interval matching
    chosen_branch = normalized_branches[-1]["branch"]  # Fallback to last branch
    cumulative_bp = 0
    for b in normalized_branches:
        bp_span = b["basis_points"]
        if bp_span <= 0:
            continue
        cumulative_bp += bp_span
        if bucket_bp < cumulative_bp:
            chosen_branch = b["branch"]
            break

    # Build backward-compatible path_a_pct and metadata maps
    weights_map = {b["branch"]: b["pct"] for b in normalized_branches}
    bp_map = {b["branch"]: b["basis_points"] for b in normalized_branches}
    starved = [b["branch"] for b in normalized_branches if b["is_starved"]]

    path_a_pct_equiv = weights_map.get(DEFAULT_BRANCH_A, 50.0)
    if DEFAULT_BRANCH_A not in weights_map and len(normalized_branches) >= 2:
        path_a_pct_equiv = normalized_branches[0]["pct"]

    result = {
        "status": "success",
        "branch": chosen_branch,
        "bucket_basis_points": bucket_bp,
        "path_a_pct": path_a_pct_equiv,
        "weights": weights_map,
        "basis_points_map": bp_map,
        "starved_branches": starved,
        "seed_hash": seed_str,
        "total_branches": len(normalized_branches),
        "message": f"Routed to {chosen_branch} (bucket {bucket_bp}/{BASIS_POINTS_SCALE} bp)"
    }

    if starved:
        result["warning"] = f"Branches {starved} allocated 0% traffic and will receive no outreach."

    return result
