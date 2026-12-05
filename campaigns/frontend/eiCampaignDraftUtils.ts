import type { EITreeStore } from "./eiTreeStore";
import { treeToDag } from "./eiTreeStore";
import { getActiveWorkspaceId } from "@/lib/apiClient";

export interface CampaignDraftPayload {
  nodes: any[];
  edges?: any[];
  stickyNotes?: any[];
  formState?: Record<string, any>;
  step?: number;
  workspaceId?: string;
  campaignId?: string;
  timestamp: number;
  version?: number;
}

export interface LatestDraftInfo {
  key: string;
  draft: CampaignDraftPayload;
  isEdit: boolean;
  campaignId?: string;
}

const inMemoryFallbackStore = new Map<string, string>();

/**
 * Sanitizes an identifier (workspace ID, campaign ID) so it forms a clean, predictable storage key.
 */
function sanitizeKeyComponent(id?: string | null): string {
  if (!id || typeof id !== "string") return "";
  return id.trim().replace(/[^a-zA-Z0-9_-]/g, "_");
}

/**
 * Checks whether localStorage is available and writable without throwing SecurityError.
 */
export function isLocalStorageAvailable(): boolean {
  if (typeof window === "undefined" || !window.localStorage) return false;
  try {
    const testKey = "__elein_storage_probe__";
    window.localStorage.setItem(testKey, "1");
    window.localStorage.removeItem(testKey);
    return true;
  } catch {
    return false;
  }
}

/**
 * Layer 0: Generates a scoped localStorage key for a campaign draft.
 * - For new campaigns: elein_draft_<workspaceId>_new
 * - For existing campaign edits: elein_draft_<workspaceId>_edit_<campaignId>
 */
export function getCampaignDraftKey(workspaceId?: string | null, campaignId?: string | null): string {
  const ws = sanitizeKeyComponent(workspaceId) || sanitizeKeyComponent(getActiveWorkspaceId()) || "default";
  const camp = sanitizeKeyComponent(campaignId);
  if (camp) {
    return `elein_draft_${ws}_edit_${camp}`;
  }
  return `elein_draft_${ws}_new`;
}

/**
 * Layer 1 Environmental Guard: Evicts stale cache entries and expired drafts (>7 days) to reclaim quota.
 */
export function evictStaleDraftsAndCache(): void {
  if (!isLocalStorageAvailable()) return;
  try {
    const now = Date.now();
    const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
    const keysToRemove: string[] = [];

    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i);
      if (!key) continue;

      // 1. Evict ephemeral caches and snapshots first
      if (key.startsWith("elein_cache_") || key.startsWith("elein_snap_") || key.startsWith("elein_temp_")) {
        keysToRemove.push(key);
        continue;
      }

      // 2. Evict expired drafts older than 7 days or corrupted JSON
      if (key.startsWith("elein_draft_") || key === "elein_unsaved_draft") {
        try {
          const val = window.localStorage.getItem(key);
          if (val) {
            const parsed = JSON.parse(val);
            if (!parsed || typeof parsed.timestamp !== "number" || now - parsed.timestamp > SEVEN_DAYS_MS) {
              keysToRemove.push(key);
            }
          }
        } catch {
          keysToRemove.push(key);
        }
      }
    }

    for (const k of keysToRemove) {
      window.localStorage.removeItem(k);
    }
  } catch (err) {
    console.warn("Storage eviction warning:", err);
  }
}

/**
 * Layer 0 + Layer 1: Safely reads a stored draft.
 * Supports scoped keys, memory fallback, corrupted JSON recovery, and automatic legacy key migration.
 */
export function getStoredDraft(
  workspaceId?: string | null,
  campaignId?: string | null
): CampaignDraftPayload | null {
  const scopedKey = getCampaignDraftKey(workspaceId, campaignId);
  const resolvedWs = sanitizeKeyComponent(workspaceId) || sanitizeKeyComponent(getActiveWorkspaceId()) || "default";

  // 1. Try reading from localStorage or in-memory fallback
  let rawJson: string | null = null;
  if (isLocalStorageAvailable()) {
    try {
      rawJson = window.localStorage.getItem(scopedKey);
    } catch {
      rawJson = inMemoryFallbackStore.get(scopedKey) || null;
    }
  } else {
    rawJson = inMemoryFallbackStore.get(scopedKey) || null;
  }

  // 2. If found, parse and return
  if (rawJson) {
    try {
      const parsed = JSON.parse(rawJson);
      if (parsed && Array.isArray(parsed.nodes)) {
        return parsed as CampaignDraftPayload;
      }
    } catch {
      // Corrupt JSON: remove invalid key to avoid repeat failures
      removeStoredDraft(workspaceId, campaignId);
    }
  }

  // 3. Layer 1 Backward Compatibility: If reading a NEW campaign and no scoped draft exists, check legacy key
  if (!campaignId) {
    let legacyJson: string | null = null;
    if (isLocalStorageAvailable()) {
      try {
        legacyJson = window.localStorage.getItem("elein_unsaved_draft");
      } catch {}
    }

    if (legacyJson) {
      try {
        const legacyParsed = JSON.parse(legacyJson);
        if (legacyParsed && Array.isArray(legacyParsed.nodes)) {
          const legacyWs = sanitizeKeyComponent(legacyParsed.workspaceId);
          // Only adopt legacy draft if it belongs to current workspace or has no workspace attached
          if (!legacyWs || legacyWs === resolvedWs || resolvedWs === "default") {
            const migrated: CampaignDraftPayload = {
              ...legacyParsed,
              workspaceId: resolvedWs,
              timestamp: typeof legacyParsed.timestamp === "number" ? legacyParsed.timestamp : Date.now()
            };
            // Migrate to scoped key and clean up legacy key
            setStoredDraft(migrated, workspaceId, null);
            try {
              window.localStorage.removeItem("elein_unsaved_draft");
            } catch {}
            return migrated;
          }
        }
      } catch {
        try {
          window.localStorage.removeItem("elein_unsaved_draft");
        } catch {}
      }
    }
  }

  return null;
}

/**
 * Layer 0 + Layer 1: Safely sets a stored draft with QuotaExceeded auto-eviction.
 */
export function setStoredDraft(
  draft: CampaignDraftPayload,
  workspaceId?: string | null,
  campaignId?: string | null
): boolean {
  const scopedKey = getCampaignDraftKey(workspaceId, campaignId);
  const resolvedWs = sanitizeKeyComponent(workspaceId) || sanitizeKeyComponent(getActiveWorkspaceId()) || "default";
  
  const payloadToStore: CampaignDraftPayload = {
    ...draft,
    workspaceId: resolvedWs,
    campaignId: campaignId ? sanitizeKeyComponent(campaignId) : undefined,
    timestamp: typeof draft.timestamp === "number" ? draft.timestamp : Date.now()
  };

  const jsonStr = JSON.stringify(payloadToStore);

  // In-memory update
  inMemoryFallbackStore.set(scopedKey, jsonStr);

  if (!isLocalStorageAvailable()) {
    return true;
  }

  try {
    window.localStorage.setItem(scopedKey, jsonStr);
    return true;
  } catch (err: any) {
    // QuotaExceededError recovery (Chrome/Safari/Firefox)
    if (err?.name === "QuotaExceededError" || err?.name === "NS_ERROR_DOM_QUOTA_REACHED" || err?.code === 22 || err?.number === -2147024882) {
      try {
        evictStaleDraftsAndCache();
        window.localStorage.setItem(scopedKey, jsonStr);
        return true;
      } catch (retryErr) {
        console.error("LocalStorage quota exceeded even after eviction:", retryErr);
      }

      if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
        window.dispatchEvent(
          new CustomEvent("elein-draft-save-failed", {
            detail: { reason: "Browser storage full (QuotaExceededError). Please free disk space." }
          })
        );
      }
    }
    return false;
  }
}

/**
 * Layer 0 + Layer 1: Safely removes a stored draft.
 */
export function removeStoredDraft(workspaceId?: string | null, campaignId?: string | null): void {
  const scopedKey = getCampaignDraftKey(workspaceId, campaignId);
  inMemoryFallbackStore.delete(scopedKey);

  if (isLocalStorageAvailable()) {
    try {
      window.localStorage.removeItem(scopedKey);
      // If removing a new draft, also clean legacy key to prevent resurrection
      if (!campaignId) {
        window.localStorage.removeItem("elein_unsaved_draft");
      }
    } catch {}
  }
}

function hasMeaningfulDraftMetadata(stickyNotes?: any[], formState?: Record<string, any>): boolean {
  const hasNotes = Array.isArray(stickyNotes) && stickyNotes.length > 0;
  const campaignName = formState?.campaignName;
  const hasCustomName = Boolean(
    typeof campaignName === "string" &&
    campaignName.trim() !== "" &&
    campaignName !== "New Campaign" &&
    campaignName !== "Untitled Campaign"
  );
  const hasAudience = Boolean(formState?.leadListId || formState?.searchUrl);
  return hasNotes || hasCustomName || hasAudience;
}

export function isMeaningfulDraftPayload(payload?: CampaignDraftPayload | null): payload is CampaignDraftPayload {
  if (!payload) return false;
  const hasNodes = Array.isArray(payload.nodes) && payload.nodes.length > 0;
  return hasNodes || hasMeaningfulDraftMetadata(payload.stickyNotes, payload.formState);
}

/**
 * Layer 2 Paranoia: Validates whether tree state contains meaningful work worth saving.
 * Prevents empty skeletons from clobbering existing meaningful drafts.
 */
export function isMeaningfulDraftState(state: EITreeStore): boolean {
  if (!state) return false;
  const { nodes } = treeToDag(state.rootNodes || []);
  const hasNodes = Array.isArray(nodes) && nodes.length > 0;
  return hasNodes || hasMeaningfulDraftMetadata(state.stickyNotes, state.formState);
}

/**
 * Layer 0 + Layer 2: Saves draft from EITreeStore to scoped storage.
 * Evaluates meaningfulness, maps DAG, and scopes by workspace and campaign.
 */
export function saveDraftFromTreeStore(
  state: EITreeStore,
  campaignId?: string | null,
  workspaceId?: string | null
): boolean {
  if (!isMeaningfulDraftState(state)) {
    return false;
  }

  const { nodes, edges } = treeToDag(state.rootNodes || []);
  const resolvedWs = sanitizeKeyComponent(workspaceId) || sanitizeKeyComponent(getActiveWorkspaceId()) || "default";

  const draftPayload: CampaignDraftPayload = {
    nodes,
    edges,
    stickyNotes: state.stickyNotes || [],
    formState: state.formState || {},
    step: typeof state.campaignStep === "number" ? state.campaignStep : 0,
    workspaceId: resolvedWs,
    campaignId: campaignId ? sanitizeKeyComponent(campaignId) : undefined,
    timestamp: Date.now()
  };

  return setStoredDraft(draftPayload, resolvedWs, campaignId);
}

/**
 * Layer 2 Paranoia: Finds the freshest unsaved draft for a given workspace on the Campaigns dashboard.
 * Correctly distinguishes between a new campaign draft and unsaved edits to an existing campaign.
 */
export function getLatestUnsavedDraft(workspaceId?: string | null): LatestDraftInfo | null {
  const resolvedWs = sanitizeKeyComponent(workspaceId) || sanitizeKeyComponent(getActiveWorkspaceId()) || "default";
  const prefix = `elein_draft_${resolvedWs}_`;

  let freshest: LatestDraftInfo | null = null;

  const candidateKeys: string[] = [];

  if (isLocalStorageAvailable()) {
    try {
      for (let i = 0; i < window.localStorage.length; i++) {
        const key = window.localStorage.key(i);
        if (key && (key.startsWith(prefix) || key === "elein_unsaved_draft")) {
          candidateKeys.push(key);
        }
      }
    } catch {}
  }

  // Also check memory fallback keys
  for (const key of inMemoryFallbackStore.keys()) {
    if (key.startsWith(prefix) && !candidateKeys.includes(key)) {
      candidateKeys.push(key);
    }
  }

  for (const key of candidateKeys) {
    let payload: CampaignDraftPayload | null = null;
    let isEdit = false;
    let extractedCampaignId: string | undefined = undefined;

    if (key === "elein_unsaved_draft") {
      payload = getStoredDraft(resolvedWs, null);
    } else {
      const suffix = key.slice(prefix.length);
      if (suffix.startsWith("edit_")) {
        isEdit = true;
        extractedCampaignId = suffix.slice("edit_".length);
        payload = getStoredDraft(resolvedWs, extractedCampaignId);
      } else if (suffix === "new") {
        isEdit = false;
        payload = getStoredDraft(resolvedWs, null);
      }
    }

    if (isMeaningfulDraftPayload(payload)) {
      if (!freshest || payload.timestamp > freshest.draft.timestamp) {
        freshest = {
          key,
          draft: payload,
          isEdit,
          campaignId: extractedCampaignId || payload.campaignId
        };
      }
    }
  }

  return freshest;
}
