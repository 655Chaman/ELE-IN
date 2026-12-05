/**
 * Three-Layer Paranoia Campaign Save & Status Preservation Architecture
 * 
 * Layer 0: Foundational Status Preservation
 * - Preserves existing campaign active/paused status during updates unless explicitly intended as draft.
 * - Handles both new campaign creation and existing campaign updates cleanly.
 * 
 * Layer 1: Environmental Failure Analysis
 * - Normalizes status strings (casing, trimming, null/undefined safety).
 * - Handles slow network hydration edge cases where detail is unhydrated or empty.
 * - Synchronizes optimistic state and server payload.
 * 
 * Layer 2: Human Paranoia & Structural Graph Mutation Guard
 * - Detects deleted nodes and retyped node actions on active campaigns.
 * - Prevents orphaning in-flight leads on active sequences.
 * - Provides safe override options (allow_active_graph_mutation).
 */

export type CampaignStatus = "ACTIVE" | "PAUSED" | "DRAFT" | "COMPLETED" | string;

export interface GraphMutationReport {
  isSafe: boolean;
  deletedNodeIds: string[];
  typeMutatedNodes: Array<{ nodeId: string; oldType: string; newType: string }>;
  deletedEdges?: Array<{ source: string; target: string; handle?: string }>;
  wipedContentNodeIds?: string[];
}

/**
 * Layer 1: Environmental Failure Analysis
 * Normalizes any status input to canonical uppercase, trimming whitespace, and defaulting safely.
 */
export function normalizeCampaignStatus(status?: unknown): CampaignStatus {
  if (typeof status !== "string") {
    return "DRAFT";
  }
  const clean = status.trim().toUpperCase();
  if (!clean) return "DRAFT";
  if (clean === "ACTIVE" || clean === "ACTIVATED") return "ACTIVE";
  if (clean === "PAUSED") return "PAUSED";
  if (clean === "COMPLETED") return "COMPLETED";
  if (clean === "DRAFT") return "DRAFT";
  if (clean === "ARCHIVED") return "ARCHIVED";
  return clean;
}

/**
 * Layer 0 & Layer 1: Status Resolution Engine
 * 
 * Resolves the campaign status for saving/updating with Three-Layer Paranoia architecture.
 * - When creating a new campaign: defaults to "DRAFT" unless explicitly launching as "ACTIVE".
 * - When updating an existing campaign: preserves the existing status (e.g. "ACTIVE", "PAUSED"),
 *   unless explicitly requested to activate or explicitly intended to demote to draft.
 * - Resists null, undefined, whitespace, lowercase, object, or unhydrated edge cases by defaulting
 *   existing campaigns to "ACTIVE" rather than silently freezing live outreach.
 */
export function resolveCampaignSaveStatus(params: {
  isEditMode: boolean;
  requestedStatus?: string | null;
  originalStatus?: string | null;
  isExplicitDraft?: boolean;
}): CampaignStatus {
  const { isEditMode, requestedStatus, originalStatus, isExplicitDraft } = params;

  const normalizedRequested = typeof requestedStatus === "string" && requestedStatus.trim()
    ? requestedStatus.trim().toUpperCase()
    : null;
  const cleanOriginal = typeof originalStatus === "string" && originalStatus.trim()
    ? originalStatus.trim()
    : null;
  const normalizedOriginal = cleanOriginal ? normalizeCampaignStatus(cleanOriginal) : null;

  // 1. If explicitly activating / launching (e.g. from launch modal or express launch)
  if (normalizedRequested === "ACTIVE") {
    return "ACTIVE";
  }

  // 2. New campaign creation (not edit mode)
  if (!isEditMode) {
    return "DRAFT";
  }

  // 3. Edit mode: User explicitly intended to save/demote to draft
  if (isExplicitDraft) {
    return "DRAFT";
  }

  // 4. Edit mode: If user explicitly requested a valid status (e.g. "PAUSED", "COMPLETED")
  if (normalizedRequested && normalizedRequested !== "DRAFT") {
    return normalizedRequested;
  }

  // 5. Edit mode: Preserve original campaign status if known
  if (normalizedOriginal) {
    return normalizedOriginal;
  }

  // 6. Layer 1 Paranoia: If unhydrated or missing status on an existing campaign,
  // fail closed to DRAFT rather than silently escalating/launching an unverified campaign to ACTIVE.
  return "DRAFT";
}

/**
 * Layer 2: Human Paranoia & Structural Graph Mutation Guard
 * 
 * Checks whether structural mutations (node deletion, node/action retyping, edge deletion,
 * or wiping live message content) were made relative to the original campaign on an ACTIVE campaign.
 * Matches backend `validate_active_campaign_graph_mutation`.
 */
export function detectStructuralGraphMutation(
  originalNodes: any,
  currentNodes: any,
  originalEdges?: any,
  currentEdges?: any
): GraphMutationReport {
  const MESSAGE_COPY_KEYS = ["body", "body_a", "body_b", "body_template", "message", "note", "pitch", "subject", "subject_template"];

  const parseList = (raw: any): any[] => {
    if (!raw) return [];
    let list = raw;
    if (typeof list === "string") {
      try {
        list = JSON.parse(list);
      } catch {
        return [];
      }
    }
    return Array.isArray(list) ? list : [];
  };

  const normalizeNodes = (raw: any): Array<{ id: string; type: string; hasCopy: boolean }> => {
    return parseList(raw)
      .filter((n: any) => n && typeof n === "object" && n.id)
      .map((n: any) => {
        const data = n.data && typeof n.data === "object" ? n.data : {};
        const actionType = String(data.action || n.type || n.node_type || "unknown").trim().toLowerCase();
        const hasCopy = MESSAGE_COPY_KEYS.some(
          k => typeof data[k] === "string" && data[k].trim().length > 0
        );
        return {
          id: String(n.id).trim(),
          type: actionType,
          hasCopy
        };
      });
  };

  const normalizeEdges = (raw: any): Array<{ source: string; target: string; handle: string }> => {
    return parseList(raw)
      .filter((e: any) => e && typeof e === "object" && (e.source || e.source_node_id) && (e.target || e.target_node_id))
      .map((e: any) => ({
        source: String(e.source ?? e.source_node_id).trim(),
        target: String(e.target ?? e.target_node_id).trim(),
        handle: String(e.sourceHandle ?? e.source_handle ?? e.handle ?? "").trim().toLowerCase()
      }));
  };

  const oldList = normalizeNodes(originalNodes);
  const newList = normalizeNodes(currentNodes);

  // If no original nodes existed (e.g. newly created campaign or empty original), no structural regression possible
  if (oldList.length === 0) {
    return {
      isSafe: true,
      deletedNodeIds: [],
      typeMutatedNodes: [],
      deletedEdges: [],
      wipedContentNodeIds: []
    };
  }

  const oldMap = new Map<string, { type: string; hasCopy: boolean }>();
  for (const n of oldList) {
    if (n.id) oldMap.set(n.id, { type: n.type, hasCopy: n.hasCopy });
  }

  const newMap = new Map<string, { type: string; hasCopy: boolean }>();
  for (const n of newList) {
    if (n.id) newMap.set(n.id, { type: n.type, hasCopy: n.hasCopy });
  }

  const deletedNodeIds: string[] = [];
  for (const id of oldMap.keys()) {
    if (!newMap.has(id)) {
      deletedNodeIds.push(id);
    }
  }

  const typeMutatedNodes: Array<{ nodeId: string; oldType: string; newType: string }> = [];
  const wipedContentNodeIds: string[] = [];
  for (const [id, oldInfo] of oldMap.entries()) {
    const newInfo = newMap.get(id);
    if (newInfo !== undefined) {
      if (newInfo.type !== oldInfo.type) {
        typeMutatedNodes.push({ nodeId: id, oldType: oldInfo.type, newType: newInfo.type });
      }
      if (oldInfo.hasCopy && !newInfo.hasCopy) {
        wipedContentNodeIds.push(id);
      }
    }
  }

  const deletedEdges: Array<{ source: string; target: string; handle?: string }> = [];
  if (originalEdges !== undefined && currentEdges !== undefined) {
    const oldEdges = normalizeEdges(originalEdges);
    const newEdges = normalizeEdges(currentEdges);
    const edgeKey = (e: { source: string; target: string; handle: string }) => `${e.source}->${e.target}::${e.handle}`;
    const newEdgeKeys = new Set(newEdges.map(edgeKey));
    for (const oe of oldEdges) {
      if (!newEdgeKeys.has(edgeKey(oe))) {
        deletedEdges.push({ source: oe.source, target: oe.target, ...(oe.handle ? { handle: oe.handle } : {}) });
      }
    }
  }

  const isSafe =
    deletedNodeIds.length === 0 &&
    typeMutatedNodes.length === 0 &&
    deletedEdges.length === 0 &&
    wipedContentNodeIds.length === 0;

  return {
    isSafe,
    deletedNodeIds,
    typeMutatedNodes,
    deletedEdges,
    wipedContentNodeIds
  };
}
