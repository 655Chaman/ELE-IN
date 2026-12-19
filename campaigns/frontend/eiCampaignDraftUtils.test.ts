import { describe, it, expect, beforeEach } from "bun:test";
import {
  getCampaignDraftKey,
  getStoredDraft,
  setStoredDraft,
  removeStoredDraft,
  isMeaningfulDraftState,
  saveDraftFromTreeStore,
  getLatestUnsavedDraft,
  evictStaleDraftsAndCache,
  isLocalStorageAvailable,
  type CampaignDraftPayload
} from "./eiCampaignDraftUtils";

class MockStorage implements Storage {
  private store = new Map<string, string>();

  get length(): number {
    return this.store.size;
  }

  clear(): void {
    this.store.clear();
  }

  getItem(key: string): string | null {
    return this.store.has(key) ? this.store.get(key)! : null;
  }

  key(index: number): string | null {
    const keys = Array.from(this.store.keys());
    return keys[index] || null;
  }

  removeItem(key: string): void {
    this.store.delete(key);
  }

  setItem(key: string, value: string): void {
    this.store.set(key, String(value));
  }
}

// Polyfill window and localStorage for Bun test runner
if (typeof globalThis.window === "undefined") {
  const mockStorage = new MockStorage();
  (globalThis as any).window = {
    localStorage: mockStorage,
    dispatchEvent: () => true,
    location: { search: "" }
  };
  (globalThis as any).localStorage = mockStorage;
}

describe("Campaign Draft Storage & Isolation Paranoia Architecture", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  describe("Layer 0: Foundational Scoped Key Generation & Storage Mechanics", () => {
    it("generates correctly scoped keys for new campaigns", () => {
      expect(getCampaignDraftKey("ws_alpha", null)).toBe("elein_draft_ws_alpha_new");
      expect(getCampaignDraftKey("ws_beta", undefined)).toBe("elein_draft_ws_beta_new");
      expect(getCampaignDraftKey("", null)).toBe("elein_draft_default_new");
      expect(getCampaignDraftKey("   ", null)).toBe("elein_draft_default_new");
    });

    it("generates correctly scoped keys for editing existing campaigns", () => {
      expect(getCampaignDraftKey("ws_alpha", "camp_101")).toBe("elein_draft_ws_alpha_edit_camp_101");
      expect(getCampaignDraftKey("ws_beta", "camp_202")).toBe("elein_draft_ws_beta_edit_camp_202");
      expect(getCampaignDraftKey(null, "camp_303")).toBe("elein_draft_default_edit_camp_303");
    });

    it("sanitizes special characters in workspace and campaign identifiers", () => {
      expect(getCampaignDraftKey("ws@prod#1", "camp:abc/123")).toBe("elein_draft_ws_prod_1_edit_camp_abc_123");
    });

    it("stores, retrieves, and removes a scoped draft cleanly", () => {
      const payload: CampaignDraftPayload = {
        nodes: [{ id: "node_1", type: "linkedin_connect", data: {}, position: { x: 0, y: 0 } }],
        edges: [],
        stickyNotes: [],
        formState: { campaignName: "SaaS Outreach Q4" },
        step: 1,
        timestamp: 1700000000000
      };

      const success = setStoredDraft(payload, "ws_1", "camp_abc");
      expect(success).toBe(true);

      const retrieved = getStoredDraft("ws_1", "camp_abc");
      expect(retrieved).not.toBeNull();
      expect(retrieved?.formState?.campaignName).toBe("SaaS Outreach Q4");
      expect(retrieved?.workspaceId).toBe("ws_1");
      expect(retrieved?.campaignId).toBe("camp_abc");
      expect(retrieved?.step).toBe(1);

      removeStoredDraft("ws_1", "camp_abc");
      expect(getStoredDraft("ws_1", "camp_abc")).toBeNull();
    });
  });

  describe("Layer 1: Environmental Failure Analysis & Storage Resilience", () => {
    it("safely handles corrupted or truncated JSON in localStorage without throwing", () => {
      const key = getCampaignDraftKey("ws_prod", "camp_corrupt");
      localStorage.setItem(key, "{\"nodes\": [{\"id\": \"unclosed_json_string");

      const draft = getStoredDraft("ws_prod", "camp_corrupt");
      expect(draft).toBeNull();
      // Verifies corrupted key was pruned to prevent recurring parse failures
      expect(localStorage.getItem(key)).toBeNull();
    });

    it("enforces tenant isolation across distinct workspaces", () => {
      const payloadWs1: CampaignDraftPayload = {
        nodes: [{ id: "node_1", type: "linkedin_message", data: {}, position: { x: 0, y: 0 } }],
        formState: { campaignName: "Workspace 1 Confidential Outreach" },
        timestamp: 1700000001000
      };

      setStoredDraft(payloadWs1, "workspace_1", null);

      // Verifies Workspace 2 cannot read Workspace 1 draft
      expect(getStoredDraft("workspace_2", null)).toBeNull();
      expect(getStoredDraft("workspace_1", null)?.formState?.campaignName).toBe("Workspace 1 Confidential Outreach");
    });

    it("migrates legacy elein_unsaved_draft to scoped key when accessing new campaign", () => {
      const legacyPayload = {
        nodes: [{ id: "n_legacy", type: "linkedin_connect", data: {}, position: { x: 0, y: 0 } }],
        edges: [],
        formState: { campaignName: "Legacy Draft Campaign" },
        step: 0,
        workspaceId: "ws_migration",
        timestamp: 1700000000000
      };

      localStorage.setItem("elein_unsaved_draft", JSON.stringify(legacyPayload));

      const retrieved = getStoredDraft("ws_migration", null);
      expect(retrieved).not.toBeNull();
      expect(retrieved?.formState?.campaignName).toBe("Legacy Draft Campaign");

      // Verifies legacy key was cleaned up and migrated to scoped key
      expect(localStorage.getItem("elein_unsaved_draft")).toBeNull();
      expect(localStorage.getItem("elein_draft_ws_migration_new")).not.toBeNull();
    });

    it("evicts stale cache keys and drafts older than 7 days during storage cleanup", () => {
      const now = Date.now();
      const eightDaysAgo = now - 8 * 24 * 60 * 60 * 1000;
      const oneDayAgo = now - 1 * 24 * 60 * 60 * 1000;

      localStorage.setItem("elein_cache_analytics_1", "cache_data");
      localStorage.setItem("elein_snap_canvas_state", "snap_data");
      localStorage.setItem("elein_draft_ws_old", JSON.stringify({
        nodes: [{ id: "n" }],
        timestamp: eightDaysAgo
      }));
      localStorage.setItem("elein_draft_ws_fresh", JSON.stringify({
        nodes: [{ id: "n" }],
        timestamp: oneDayAgo
      }));

      evictStaleDraftsAndCache();

      // Ephemeral cache and >7d drafts evicted
      expect(localStorage.getItem("elein_cache_analytics_1")).toBeNull();
      expect(localStorage.getItem("elein_snap_canvas_state")).toBeNull();
      expect(localStorage.getItem("elein_draft_ws_old")).toBeNull();

      // Fresh draft preserved
      expect(localStorage.getItem("elein_draft_ws_fresh")).not.toBeNull();
    });

    it("detects storage availability safely", () => {
      expect(typeof isLocalStorageAvailable()).toBe("boolean");
    });
  });

  describe("Layer 2: Human Paranoia & Cross-Campaign Collision Prevention", () => {
    it("guards against saving empty skeleton state over existing meaningful draft", () => {
      const emptyState: any = {
        rootNodes: [],
        stickyNotes: [],
        formState: { campaignName: "New Campaign" },
        campaignStep: 0
      };

      expect(isMeaningfulDraftState(emptyState)).toBe(false);
      const saved = saveDraftFromTreeStore(emptyState, null, "ws_1");
      expect(saved).toBe(false);
    });

    it("recognizes customized name or audience list as meaningful state", () => {
      const stateWithName: any = {
        rootNodes: [],
        stickyNotes: [],
        formState: { campaignName: "Enterprise Outreach 2026" },
        campaignStep: 0
      };
      expect(isMeaningfulDraftState(stateWithName)).toBe(true);

      const stateWithAudience: any = {
        rootNodes: [],
        stickyNotes: [],
        formState: { campaignName: "New Campaign", leadListId: "list_abc" },
        campaignStep: 0
      };
      expect(isMeaningfulDraftState(stateWithAudience)).toBe(true);
    });

    it("prevents editing an existing campaign from clobbering a new campaign draft", () => {
      const newCampaignDraft: CampaignDraftPayload = {
        nodes: [{ id: "node_new", type: "linkedin_connect", data: {}, position: { x: 0, y: 0 } }],
        formState: { campaignName: "Brand New Campaign" },
        timestamp: 1700000010000
      };

      const editCampaignDraft: CampaignDraftPayload = {
        nodes: [{ id: "node_edit", type: "email_send", data: {}, position: { x: 0, y: 0 } }],
        formState: { campaignName: "Existing Campaign Edits" },
        timestamp: 1700000020000
      };

      // 1. Operator starts a new campaign draft
      setStoredDraft(newCampaignDraft, "ws_test", null);

      // 2. Operator opens existing campaign "camp_999" and edits it
      setStoredDraft(editCampaignDraft, "ws_test", "camp_999");

      // 3. Verifies both drafts coexist peacefully without clobbering
      const retrievedNew = getStoredDraft("ws_test", null);
      const retrievedEdit = getStoredDraft("ws_test", "camp_999");

      expect(retrievedNew?.formState?.campaignName).toBe("Brand New Campaign");
      expect(retrievedEdit?.formState?.campaignName).toBe("Existing Campaign Edits");

      // 4. Removing the edit draft leaves the new campaign draft untouched
      removeStoredDraft("ws_test", "camp_999");
      expect(getStoredDraft("ws_test", "camp_999")).toBeNull();
      expect(getStoredDraft("ws_test", null)).not.toBeNull();
    });

    it("finds the freshest unsaved draft on dashboard and accurately identifies edit vs new", () => {
      const earlier = Date.now() - 5000;
      const later = Date.now();

      setStoredDraft({
        nodes: [{ id: "n1", type: "linkedin_connect" }],
        formState: { campaignName: "Earlier New Campaign" },
        timestamp: earlier
      }, "ws_main", null);

      setStoredDraft({
        nodes: [{ id: "n2", type: "email_send" }],
        formState: { campaignName: "Later Edit Campaign" },
        timestamp: later
      }, "ws_main", "camp_777");

      const latest = getLatestUnsavedDraft("ws_main");
      expect(latest).not.toBeNull();
      expect(latest?.isEdit).toBe(true);
      expect(latest?.campaignId).toBe("camp_777");
      expect(latest?.draft.formState?.campaignName).toBe("Later Edit Campaign");
    });
  });
});
