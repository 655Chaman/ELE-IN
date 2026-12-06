/**
 * campaigns/frontend/eiCampaignRegressionEdgeCases.test.ts
 *
 * Targeted Regression & Stress Test Suite (Milestone M2)
 * Hardens the Campaign Subsystem across the Three-Layer Logic Architecture:
 * - Layer 0: Foundational Deterministic Behavior & Mathematical Truth
 * - Layer 1: Environmental Failure Analysis, Memory/Quota Exhaustion & Gateway Flakiness
 * - Layer 2: Human Paranoia, Poison Input Scrubbing & Operator State Preservation
 *
 * Strictly adheres to the zero-emoji policy across all code and comments.
 */

import { describe, it, expect, afterEach } from "bun:test";

import {
  resolveSpintaxAndVariables,
  calculateSpintaxCombinations,
  cleanEnrichmentValue,
  MAX_SPINTAX_CHARS,
} from "./eiCampaignSpintaxUtils";

import {
  detectStructuralGraphMutation,
  resolveCampaignSaveStatus,
  normalizeCampaignStatus,
} from "./eiCampaignSaveUtils";

import {
  getStoredDraft,
  setStoredDraft,
  removeStoredDraft,
  getCampaignDraftKey,
  type CampaignDraftPayload,
} from "./eiCampaignDraftUtils";

import {
  executeBatchCampaignOperation,
  stripHtmlError,
  extractErrorMessage,
  type BatchCampaignTarget,
} from "./eiCampaignBatchUtils";

import {
  safeRatio,
  coerceNumeric,
  extractUniqueSenderIdentifiers,
  calculateFleetAnalyticsRollup,
  reconcileCampaignMetrics,
} from "./eiCampaignAnalyticsUtils";

import {
  hasDagCycles,
  findDagCyclePath,
  flattenTreeNodes,
} from "./eiTreeStore";

// MockStorage polyfill for Bun test environment if window is undefined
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

if (typeof globalThis.window === "undefined") {
  const mockStorage = new MockStorage();
  (globalThis as any).window = {
    localStorage: mockStorage,
    dispatchEvent: () => true,
    location: { search: "" },
  };
}

describe("Campaign Subsystem Targeted Regression & Stress Crucibles", () => {
  // =========================================================================
  // Area 1: Spintax Stress & Delimiter Edge Cases
  // =========================================================================
  describe("Area 1: Spintax Stress & Delimiter Edge Cases (eiCampaignSpintaxUtils)", () => {
    it("Layer 1: handles deeply nested mixed braces with extra closing tokens safely", () => {
      // Template with unbalanced trailing closing braces and nested spintax inside variable fallback
      const dirtyTemplate = "{Hey|Hello {{first_name | {friend|colleague}}} | {Hi|Welcome}}}}";

      // Resolving with empty lead data should cleanly fallback to friend or colleague without crashing or leaking delimiters
      const { resolved } = resolveSpintaxAndVariables(dirtyTemplate, {}, 42);
      expect(typeof resolved).toBe("string");
      expect(resolved.length).toBeGreaterThan(0);
      expect(resolved.includes("{{")).toBe(false);
      expect(resolved.includes("}}")).toBe(false);
      expect(resolved.includes("{friend|colleague}")).toBe(false);
    });

    it("Layer 0: evaluates variable names with hyphens, dots, and underscores", () => {
      const template = "Hi {{lead.first_name}}, score is {{user-score_v2.0|standard}}!";
      const leadData = {
        "lead.first_name": "Alice",
        "user-score_v2.0": "98.5",
      };
      const { resolved } = resolveSpintaxAndVariables(template, leadData, 1);
      expect(resolved).toBe("Hi Alice, score is 98.5!");

      // When lead data is absent, pipe fallback applies
      const { resolved: fallbackResolved } = resolveSpintaxAndVariables(template, {}, 1);
      expect(fallbackResolved.includes("standard")).toBe(true);
    });

    it("Layer 1: clamps extreme strings (> 10,000 characters) at MAX_SPINTAX_CHARS without hanging", () => {
      const massivePrefix = "A".repeat(12000);
      const massiveTemplate = `${massivePrefix} {variant1|variant2}`;
      const { resolved } = resolveSpintaxAndVariables(massiveTemplate, {}, 123);
      expect(resolved.length).toBeLessThanOrEqual(MAX_SPINTAX_CHARS);
    });

    it("Layer 0: guarantees PRNG seed determinism across multiple runs", () => {
      const spintaxTemplate = "{Good morning|Greetings|Hello|Hi|Hey there} {colleague|partner|friend}!";
      const seed = 987654321;

      const firstPass: string[] = [];
      for (let i = 0; i < 50; i++) {
        firstPass.push(resolveSpintaxAndVariables(spintaxTemplate, {}, seed + i).resolved);
      }

      const secondPass: string[] = [];
      for (let i = 0; i < 50; i++) {
        secondPass.push(resolveSpintaxAndVariables(spintaxTemplate, {}, seed + i).resolved);
      }

      expect(firstPass).toEqual(secondPass);
    });

    it("Layer 2: scrubs poison enrichment values ('None', 'null', 'nan', 'undefined') in lead data", () => {
      const template = "Hi {{first_name | there}}, hope all is well at {{company | your team}}.";
      const poisonedPersona = {
        first_name: "nan",
        company: "None",
      };
      const { resolved } = resolveSpintaxAndVariables(template, poisonedPersona, 1);
      expect(resolved).toBe("Hi there, hope all is well at your team.");
      expect(resolved.toLowerCase().includes("none")).toBe(false);
      expect(resolved.toLowerCase().includes("nan")).toBe(false);
      expect(resolved.includes("  ")).toBe(false);
    });
  });

  // =========================================================================
  // Area 2: Structural Graph Mutation Boundary Conditions
  // =========================================================================
  describe("Area 2: Structural Graph Mutation Boundary Conditions (eiCampaignSaveUtils)", () => {
    it("Layer 1: resists node ID whitespace and node type casing variations across original and current nodes", () => {
      const originalNodes = [
        { id: " node_1 ", type: "EMAIL_SEND" },
        { id: "node_2", node_type: "LINKEDIN_MESSAGE" },
      ];
      const currentNodes = [
        { id: "node_1", type: "email_send" },
        { id: " node_2 ", type: "linkedin_message" },
      ];

      const report = detectStructuralGraphMutation(originalNodes, currentNodes);
      expect(report.isSafe).toBe(true);
      expect(report.deletedNodeIds).toHaveLength(0);
      expect(report.typeMutatedNodes).toHaveLength(0);
    });

    it("Layer 2: flags non-contiguous node deletions even when total node count increases from additions", () => {
      const originalNodes = [
        { id: "n1", type: "email_send" },
        { id: "n2", type: "delay" },
        { id: "n3", type: "linkedin_message" },
        { id: "n4", type: "if_replied" },
        { id: "n5", type: "email_send" },
      ];

      // User deletes n2 and n4, but appends 4 new leaf nodes (total nodes 7 > 5)
      const currentNodes = [
        { id: "n1", type: "email_send" },
        { id: "n3", type: "linkedin_message" },
        { id: "n5", type: "email_send" },
        { id: "n6_new", type: "delay" },
        { id: "n7_new", type: "delay" },
        { id: "n8_new", type: "email_send" },
        { id: "n9_new", type: "webhook" },
      ];

      const report = detectStructuralGraphMutation(originalNodes, currentNodes);
      expect(report.isSafe).toBe(false);
      expect(report.deletedNodeIds).toContain("n2");
      expect(report.deletedNodeIds).toContain("n4");
      expect(report.deletedNodeIds).toHaveLength(2);
    });

    it("Layer 2: accurately detects node retyping (e.g. email_send to linkedin_message)", () => {
      const originalNodes = [
        { id: "step_1", type: "email_send" },
        { id: "step_2", type: "delay" },
      ];
      const currentNodes = [
        { id: "step_1", type: "linkedin_message" },
        { id: "step_2", type: "delay" },
      ];

      const report = detectStructuralGraphMutation(originalNodes, currentNodes);
      expect(report.isSafe).toBe(false);
      expect(report.typeMutatedNodes).toHaveLength(1);
      expect(report.typeMutatedNodes[0]).toEqual({
        nodeId: "step_1",
        oldType: "email_send",
        newType: "linkedin_message",
      });
    });

    it("Layer 1: fails closed to DRAFT when unhydrated on edit to avoid accidental live launch", () => {
      const resolved = resolveCampaignSaveStatus({
        isEditMode: true,
        originalStatus: undefined,
        requestedStatus: undefined,
        isExplicitDraft: false,
      });
      expect(resolved).toBe("DRAFT");
    });
  });

  // =========================================================================
  // Area 3: LocalStorage Quota Exhaustion & Concurrency
  // =========================================================================
  describe("Area 3: LocalStorage Quota Exhaustion & Concurrency (eiCampaignDraftUtils)", () => {
    it("Layer 1: falls back to in-memory store when localStorage throws QuotaExceededError", () => {
      const originalSetItem = window.localStorage.setItem;
      const originalGetItem = window.localStorage.getItem;

      try {
        const wsId = "ws_quota_stress";
        const campId = "camp_quota_99";
        const draftPayload: CampaignDraftPayload = {
          nodes: [{ id: "root", type: "trigger" }],
          timestamp: Date.now(),
          formState: { name: "Resilient Campaign" },
        };

        // Force setItem to throw QuotaExceededError
        window.localStorage.setItem = () => {
          const error = new Error("Quota exceeded");
          error.name = "QuotaExceededError";
          throw error;
        };

        // Saving succeeds via in-memory fallback store even when localStorage throws
        const saved = setStoredDraft(draftPayload, wsId, campId);
        expect(saved).toBe(true);

        // Force getItem on localStorage to fail so it reads from in-memory fallback
        window.localStorage.getItem = () => {
          throw new Error("Storage unavailable");
        };

        const retrieved = getStoredDraft(wsId, campId);
        expect(retrieved).not.toBeNull();
        expect(retrieved?.formState?.name).toBe("Resilient Campaign");
        expect(retrieved?.nodes).toHaveLength(1);
      } finally {
        window.localStorage.setItem = originalSetItem;
        window.localStorage.getItem = originalGetItem;
      }
    });

    it("Layer 1: isolates drafts across rapid alternating multi-tenant workspace switches", () => {
      const workspaces = ["ws_alpha", "ws_beta", "ws_gamma", "ws_delta", "ws_epsilon"];

      // Save a unique draft for each workspace
      for (const ws of workspaces) {
        setStoredDraft(
          {
            nodes: [{ id: `node_${ws}`, type: "email" }],
            timestamp: Date.now(),
            formState: { wsIdent: ws },
          },
          ws
        );
      }

      // Verify that each workspace retrieves ONLY its own draft without bleed
      for (const ws of workspaces) {
        const d = getStoredDraft(ws);
        expect(d).not.toBeNull();
        expect(d?.formState?.wsIdent).toBe(ws);
        expect(d?.nodes[0]?.id).toBe(`node_${ws}`);
      }

      // Cleanup
      for (const ws of workspaces) {
        removeStoredDraft(ws);
      }
    });

    it("Layer 2: handles massive draft payload with 150 nodes and 30 sticky notes cleanly", () => {
      const nodes = Array.from({ length: 150 }, (_, i) => ({
        id: `node_perf_${i}`,
        type: i % 2 === 0 ? "email_send" : "delay",
        data: { label: `Touchpoint ${i}` },
      }));
      const stickyNotes = Array.from({ length: 30 }, (_, i) => ({
        id: `note_${i}`,
        content: `Operational Note ${i}`,
        x: i * 50,
        y: i * 50,
      }));

      const largeDraft: CampaignDraftPayload = {
        nodes,
        stickyNotes,
        timestamp: Date.now(),
        formState: { name: "Enterprise Sequence" },
      };

      const success = setStoredDraft(largeDraft, "ws_large", "camp_large");
      expect(success).toBe(true);

      const retrieved = getStoredDraft("ws_large", "camp_large");
      expect(retrieved?.nodes).toHaveLength(150);
      expect(retrieved?.stickyNotes).toHaveLength(30);
      expect(retrieved?.formState?.name).toBe("Enterprise Sequence");

      removeStoredDraft("ws_large", "camp_large");
    });
  });

  // =========================================================================
  // Area 4: High-Concurrency Batch Operations & Gateway Errors
  // =========================================================================
  describe("Area 4: High-Concurrency Batch Operations & Gateway Errors (eiCampaignBatchUtils)", () => {
    it("Layer 1: strips raw 504 Gateway Timeout HTML strings into readable plain text", () => {
      const html504 =
        "<html><head><title>504 Gateway Time-out</title></head><body><center><h1>504 Gateway Time-out</h1></center><hr><center>cloudflare</center></body></html>";
      const cleaned = stripHtmlError(html504);
      expect(cleaned).toContain("504 Gateway Time-out");
      expect(cleaned.includes("<")).toBe(false);
      expect(cleaned.includes(">")).toBe(false);

      const extracted = extractErrorMessage(html504);
      expect(extracted).toContain("504 Gateway Time-out");
      expect(extracted.length).toBeLessThanOrEqual(180);
    });

    it("Layer 1: unpackages nested FastAPI JSON detail containing HTML tags", () => {
      const fastApiError = {
        detail: "<b>Database Connection Pool Exhausted</b>: retry after cooldown.",
      };
      const extracted = extractErrorMessage(fastApiError);
      expect(extracted).toBe("Database Connection Pool Exhausted : retry after cooldown.");
    });

    it("Layer 2: preserves failed campaign selections while deselecting succeeded ones for operator retry", async () => {
      const targets: BatchCampaignTarget[] = [
        { id: "c1", name: "Campaign 1", status: "PAUSED" },
        { id: "c2", name: "Campaign 2", status: "PAUSED" },
        { id: "c3", name: "Campaign 3", status: "PAUSED" },
        { id: "c4", name: "Campaign 4", status: "PAUSED" },
        { id: "c5", name: "Campaign 5", status: "PAUSED" },
      ];
      const allSelectedIds = ["c1", "c2", "c3", "c4", "c5"];

      // Simulate c1 and c3 succeeding, c2, c4, c5 failing with various gateway errors
      const mockApiCaller = async (id: string) => {
        if (id === "c1" || id === "c3") {
          return { success: true, status: "ACTIVE" };
        }
        if (id === "c2") {
          return { success: false, error: "504 Gateway Timeout" };
        }
        if (id === "c4") {
          return { success: false, error: "NetworkError: Failed to fetch" };
        }
        return { success: false, error: "Rate limit exceeded" };
      };

      const summary = await executeBatchCampaignOperation({
        targets,
        action: "resume",
        apiCaller: mockApiCaller,
        allSelectedIds,
        timeoutMs: 1000,
      });

      expect(summary.succeeded).toHaveLength(2);
      expect(summary.failed).toHaveLength(3);

      // Remaining selected IDs must contain ONLY the 3 failed IDs (c2, c4, c5)
      expect(summary.remainingSelectedIds).toEqual(["c2", "c4", "c5"]);
      expect(summary.remainingSelectedIds.includes("c1")).toBe(false);
      expect(summary.remainingSelectedIds.includes("c3")).toBe(false);
    });
  });

  // =========================================================================
  // Area 5: Fleet Analytics Extreme Boundary & IEEE-754 Precision
  // =========================================================================
  describe("Area 5: Fleet Analytics Extreme Boundary & Precision (eiCampaignAnalyticsUtils)", () => {
    it("Layer 1: safeRatio caps at 100.0% when asynchronous webhook arrives before connection (inversion)", () => {
      // 50 replies arrived, but only 20 connections registered due to webhook latency race
      const capped = safeRatio(50, 20, 0, true);
      expect(capped).toBe(100.0);

      // Uncapped mode allows observing true raw ratio with 1-decimal rounding
      const uncapped = safeRatio(50, 20, 0, false);
      expect(uncapped).toBe(250.0);
    });

    it("Layer 1: coerces NaN, Infinity, negative values, and null to safe numbers", () => {
      expect(coerceNumeric(NaN)).toBe(0);
      expect(coerceNumeric(Infinity)).toBe(0);
      expect(coerceNumeric(-42)).toBe(0);
      expect(coerceNumeric(null)).toBe(0);
      expect(coerceNumeric(undefined)).toBe(0);
      expect(coerceNumeric("123.45")).toBe(123.45);
    });

    it("Layer 2: deduplicates sender records formatted across mixed string and object schemas", () => {
      const mixedSenders = [
        "user_uuid_101",
        { id: "user_uuid_101" }, // Duplicate by id
        { account_id: "user_uuid_202" },
        { email: "sender3@domain.com" },
        { name: "Sender Four" },
        "user_uuid_202", // Duplicate by account_id string match
        null,
        "",
      ];

      const uniqueSet = extractUniqueSenderIdentifiers(mixedSenders);
      expect(uniqueSet.size).toBe(4);
      expect(uniqueSet.has("user_uuid_101")).toBe(true);
      expect(uniqueSet.has("user_uuid_202")).toBe(true);
      expect(uniqueSet.has("sender3@domain.com")).toBe(true);
      expect(uniqueSet.has("Sender Four")).toBe(true);
    });

    it("Layer 0: volume-weighted rollup eliminates Simpson's Paradox across disparate campaigns", () => {
      // Campaign A: Small niche test (10 enrolled, 8 connected, 4 replies -> 50% reply rate)
      // Campaign B: High-volume outbound (1,000 enrolled, 800 connected, 80 replies -> 10% reply rate)
      // Unweighted average would be (50% + 10%) / 2 = 30.0% (false)
      // Volume-weighted true fleet reply rate is (4 + 80) / (8 + 800) = 84 / 808 = 10.4%
      const campaigns: any[] = [
        {
          id: "camp_a",
          leads_total: 10,
          accepted: 8,
          replies: 4,
          status: "ACTIVE",
          senders: ["s1"],
        },
        {
          id: "camp_b",
          leads_total: 1000,
          accepted: 800,
          replies: 80,
          status: "ACTIVE",
          senders: ["s2"],
        },
      ];

      const rollup = calculateFleetAnalyticsRollup(campaigns);
      expect(rollup.totalEnrolled).toBe(1010);
      expect(rollup.totalConnected).toBe(808);
      expect(rollup.totalReplied).toBe(84);
      // Volume-weighted reply rate is 10.4%, eliminating Simpson's Paradox
      expect(rollup.fleetReplyRate).toBe(10.4);
      expect(rollup.uniqueSenderCount).toBe(2);
    });
  });

  // =========================================================================
  // Area 6: Convergent Diamond Graph Acyclicity in eiTreeStore
  // =========================================================================
  describe("Area 6: Convergent Diamond Graph Acyclicity (eiTreeStore)", () => {
    it("Layer 0: confirms convergent diamond sequence (A -> B, A -> C, B -> D, C -> D) is acyclic", () => {
      const nodes = [
        { id: "A", data: { label: "Trigger" } },
        { id: "B", data: { label: "Delay 1" } },
        { id: "C", data: { label: "Delay 2" } },
        { id: "D", data: { label: "Followup Email" } },
      ];
      const edges = [
        { source: "A", target: "B" },
        { source: "A", target: "C" },
        { source: "B", target: "D" },
        { source: "C", target: "D" },
      ];

      // Kahn's algorithm must recognize diamond convergence as acyclic
      expect(hasDagCycles(nodes, edges)).toBe(false);

      const pathReport = findDagCyclePath(nodes, edges);
      expect(pathReport.hasCycle).toBe(false);
      expect(pathReport.cyclePath).toHaveLength(0);
    });

    it("Layer 2: detects true cycle inside a diamond sequence (A -> B -> D -> A)", () => {
      const nodes = [
        { id: "A", data: { label: "Trigger" } },
        { id: "B", data: { label: "Delay 1" } },
        { id: "C", data: { label: "Delay 2" } },
        { id: "D", data: { label: "Followup Email" } },
      ];
      const edgesWithCycle = [
        { source: "A", target: "B" },
        { source: "A", target: "C" },
        { source: "B", target: "D" },
        { source: "C", target: "D" },
        // Loop back to root
        { source: "D", target: "A" },
      ];

      expect(hasDagCycles(nodes, edgesWithCycle)).toBe(true);

      const pathReport = findDagCyclePath(nodes, edgesWithCycle);
      expect(pathReport.hasCycle).toBe(true);
      expect(pathReport.cyclePath.length).toBeGreaterThan(0);
      expect(pathReport.cyclePathStr).toContain("->");
    });

    it("Layer 1: validates deep linear sequence chain of 60 nodes without recursion stack error", () => {
      const depth = 60;
      const nodes = Array.from({ length: depth }, (_, i) => ({
        id: `node_${i}`,
        data: { label: `Step ${i}` },
      }));
      const edges = Array.from({ length: depth - 1 }, (_, i) => ({
        source: `node_${i}`,
        target: `node_${i + 1}`,
      }));

      expect(hasDagCycles(nodes, edges)).toBe(false);

      const cycleInfo = findDagCyclePath(nodes, edges);
      expect(cycleInfo.hasCycle).toBe(false);
    });
  });
});
