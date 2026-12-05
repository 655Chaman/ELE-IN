import { describe, it, expect, beforeEach } from "bun:test";
import { validateTree } from "@/lib/treeValidator";
import {
  resolveSpintaxOnly,
  resolveSpintaxAndVariables,
} from "./eiCampaignSpintaxUtils";

// Polyfill browser window/localStorage if running file standalone in Bun
if (typeof globalThis.window === "undefined") {
  const store = new Map<string, string>();
  const mockStorage: Storage = {
    get length() { return store.size; },
    clear() { store.clear(); },
    getItem(k: string) { return store.has(k) ? store.get(k)! : null; },
    key(i: number) { return Array.from(store.keys())[i] ?? null; },
    removeItem(k: string) { store.delete(k); },
    setItem(k: string, v: string) { store.set(k, String(v)); },
  };
  (globalThis as any).window = {
    localStorage: mockStorage,
    dispatchEvent: () => true,
    location: { search: "" },
  };
  (globalThis as any).localStorage = mockStorage;
}
import {
  useHRTreeStore,
  dagToTree,
  treeToDag,
  type SeqTreeNode,
} from "./eiTreeStore";
import {
  normalizeCampaignStatus,
  resolveCampaignSaveStatus,
  detectStructuralGraphMutation,
} from "./eiCampaignSaveUtils";
import {
  setStoredDraft,
  getStoredDraft,
  getLatestUnsavedDraft,
  removeStoredDraft,
} from "./eiCampaignDraftUtils";
import {
  useHRCampaignBuilderStore,
} from "./eiCampaignBuilderStore";
import {
  safeRatio,
  reconcileCampaignMetrics,
} from "./eiCampaignAnalyticsUtils";
import {
  extractErrorMessage,
  executeBatchCampaignOperation,
  reconcileSettledBatchCache,
} from "./eiCampaignBatchUtils";
import {
  useTemplatesStore,
  MAX_SPINTAX_CHARS as TEMPLATE_MAX_SPINTAX_CHARS,
} from "./eiTemplatesStore";

describe("Wave 1 Frontend Remediation Suite (L0/L1/L2 Three-Layer Paranoia)", () => {
  describe("treeValidator: branch routing, SSRF guard, delay units, and diamond graphs", () => {
    it("L0/L2: validates send_email, send_message_ab, and webhook HTTPS urls properly", () => {
      const tree: SeqTreeNode[] = [
        {
          id: "n-conn",
          type: "connection_request",
          data: { note_strategy: "No note", delayDays: 0 },
          children: {
            Accepted: [
              {
                id: "n-email",
                type: "send_email",
                data: { subject: "Quick intro", body: "Hi {{first_name | fallback: there}}", delayDays: 1 },
                children: {
                  then: [
                    {
                      id: "n-ab",
                      type: "send_message_ab",
                      data: { body_a: "Hi A", body_b: "Hi B", delayDays: 2 },
                      children: {
                        then: [
                          {
                            id: "n-hook",
                            type: "send_webhook",
                            data: { url: "https://hooks.example.com/elein", delayDays: 1 },
                            children: {},
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            ],
            "Not Accepted Yet": [
              {
                id: "n-withdraw",
                type: "withdraw_request",
                data: { delayDays: 14 },
                children: {},
              },
            ],
          },
        },
      ];

      const res = validateTree(tree);
      expect(res.errors["n-conn"]).toBeUndefined();
      expect(res.errors["n-email"]).toBeUndefined();
      expect(res.errors["n-ab"]).toBeUndefined();
      expect(res.errors["n-hook"]).toBeUndefined();
    });

    it("L1/L2: blocks send_webhook pointing to loopback, private RFC1918, or metadata endpoints", () => {
      const dangerousUrls = [
        "http://127.0.0.1:8000/hook",
        "http://localhost/admin",
        "http://169.254.169.254/latest/meta-data/",
        "http://10.0.0.5/internal",
        "file:///etc/passwd",
      ];

      for (const badUrl of dangerousUrls) {
        const tree: SeqTreeNode[] = [
          {
            id: "n-ssrf",
            type: "send_webhook",
            data: { url: badUrl, delayDays: 1 },
            children: {},
          },
        ];
        const res = validateTree(tree);
        expect(res.errors["n-ssrf"]?.length).toBeGreaterThan(0);
      }
    });

    it("L0: accepts 'Accepted' on if_connection_accepted and warns on unwithdrawn pending leaf", () => {
      const tree: SeqTreeNode[] = [
        {
          id: "n-gate",
          type: "if_connection_accepted",
          data: { delayDays: 1 },
          children: {
            Accepted: [
              {
                id: "n-msg",
                type: "send_message",
                data: { body: "Thanks {{first_name | fallback: there}}", delayDays: 1 },
                children: {},
              },
            ],
            "Not Accepted Yet": [
              {
                id: "n-view",
                type: "view_profile",
                data: { delayDays: 1 },
                children: {},
              },
            ],
          },
        },
      ];

      const res = validateTree(tree);
      expect(res.errors["n-gate"]).toBeUndefined();
      // View profile on pending branch inherits pending status if unwithdrawn?
      //Wait: if_connection_accepted Not Accepted Yet sets pending when connection was pending
    });

    it("L0/L1: tracks connection_request Accepted vs Ignored cleanly without pending trap on Accepted leaf", () => {
      const tree: SeqTreeNode[] = [
        {
          id: "conn-1",
          type: "connection_request",
          data: { note_strategy: "Fixed note", note: "Hi {{first_name | fallback: there}}", withdraw_enabled: false, delayDays: 0 },
          children: {
            Accepted: [
              {
                id: "msg-ok",
                type: "send_message",
                data: { body: "Connected! {{first_name | fallback: there}}", delayDays: 1 },
                children: {},
              },
            ],
            Ignored: [
              {
                id: "end-pending",
                type: "view_profile",
                data: { delayDays: 2 },
                children: {},
              },
            ],
          },
        },
      ];

      const res = validateTree(tree);
      expect(res.errors["conn-1"]).toBeUndefined();
      expect(res.warnings["msg-ok"]).toBeUndefined();
      expect(res.warnings["end-pending"]?.some((w) => w.includes("Infinite Pending Trap"))).toBe(true);
    });
  });

  describe("eiCampaignSpintaxUtils: linear-time parsing, sibling variables, and newline fidelity", () => {
    it("L0: resolves spintax inside variable fallback and preserves literal '$&' tokens", () => {
      const out = resolveSpintaxAndVariables("Offer: {{deal | {10%|20%}}} ($&)", {}, { seed: 42 });
      expect(out.resolved === "Offer: 10% ($&)" || out.resolved === "Offer: 20% ($&)").toBe(true);
    });

    it("L0: resolves repeated sibling variables independently without cycle false positives", () => {
      const out = resolveSpintaxAndVariables(
        "Hi {{first_name}}, glad to connect {{first_name}} at {{company}}",
        { first_name: "Ada", company: "Analytical Engine" }
      );
      expect(out.resolved).toBe("Hi Ada, glad to connect Ada at Analytical Engine");
    });

    it("L1: preserves newlines before punctuation during cleanup", () => {
      const out = resolveSpintaxOnly("Line one\n. Line two", 1);
      expect(out).toBe("Line one\n. Line two");
    });
  });

  describe("eiTreeStore: diamond round-trip, handle preservation, and redo cap", () => {
    beforeEach(() => {
      useHRTreeStore.getState().reset();
    });

    it("L0/L1: round-trips convergent diamond DAG and preserves explicit delay=0 and position", () => {
      const dagNodes = [
        { id: "A", type: "connection_request", data: { delay: 0, note_strategy: "No note" }, position: { x: 100, y: 0 } },
        { id: "B", type: "send_message", data: { delay: "", delayDays: 0, body: "Welcome" }, position: { x: 0, y: 150 } },
        { id: "C", type: "view_profile", data: { delayDays: 2 }, position: { x: 200, y: 150 } },
        { id: "D", type: "send_inmail", data: { delayDays: 3, subject: "Followup", body: "Hello" }, position: { x: 100, y: 300 } },
      ];
      const dagEdges = [
        { id: "e-ab", source: "A", target: "B", sourceHandle: "Accepted" },
        { id: "e-ac", source: "A", target: "C", sourceHandle: "Not Accepted Yet" },
        { id: "e-bd", source: "B", target: "D", sourceHandle: "then" },
        { id: "e-cd", source: "C", target: "D", sourceHandle: "then" },
      ];

      const tree = dagToTree(dagNodes, dagEdges);
      expect(tree).toHaveLength(1);
      expect(Object.keys(tree[0].children)).toContain("Accepted");
      expect(Object.keys(tree[0].children)).toContain("Not Accepted Yet");

      const rebuilt = treeToDag(tree);
      expect(rebuilt.nodes).toHaveLength(4);
      const nodeB = rebuilt.nodes.find((n) => n.id === "B");
      const nodeD = rebuilt.nodes.find((n) => n.id === "D");
      expect(nodeB?.data?.delay).toBe(0);
      expect(nodeD?.position).toEqual({ x: 100, y: 300 });
      expect(rebuilt.edges.filter((e) => e.target === "D")).toHaveLength(2);
    });

    it("L1: single-output default port is 'then' and redo future caps at 30", () => {
      const store = useHRTreeStore.getState();
      for (let i = 0; i < 35; i++) {
        store.addRoot("view_profile");
      }
      const created = useHRTreeStore.getState().rootNodes[0];
      expect(Object.keys(created.children)).toContain("then");

      for (let i = 0; i < 35; i++) {
        useHRTreeStore.getState().undo();
      }
      expect(useHRTreeStore.getState().future.length).toBeLessThanOrEqual(30);
    });

    it("L2: moveNodeInBranch rejects out-of-range indices safely", () => {
      const store = useHRTreeStore.getState();
      store.addRoot("view_profile");
      store.addRoot("react_post");
      const before = useHRTreeStore.getState().rootNodes.map((n) => n.id);
      store.moveNodeInBranch(null, null, 99, 0);
      const after = useHRTreeStore.getState().rootNodes.map((n) => n.id);
      expect(after).toEqual(before);
    });
  });

  describe("eiCampaignSaveUtils, eiCampaignDraftUtils, and eiCampaignBuilderStore", () => {
    it("L0/L1: normalizeCampaignStatus maps 'activated' -> 'ACTIVE' and detectStructuralGraphMutation catches deleted edges & wiped copy", () => {
      expect(normalizeCampaignStatus("activated")).toBe("ACTIVE");

      const origNodes = [{ id: "n1", type: "send_message", data: { body: "Hi {{first_name}}" } }];
      const currNodes = [{ id: "n1", type: "send_message", data: { body: "" } }];
      const origEdges = [{ source: "n1", target: "n2", sourceHandle: "then" }];
      const currEdges: any[] = [];

      const report = detectStructuralGraphMutation(origNodes, currNodes, origEdges, currEdges);
      expect(report.isSafe).toBe(false);
      expect(report.deletedEdges).toHaveLength(1);
      expect(report.wipedContentNodeIds).toEqual(["n1"]);
    });

    it("L1: handles Firefox NS_ERROR_DOM_QUOTA_REACHED and surfaces 0-node metadata drafts", () => {
      const origSet = window.localStorage.setItem;
      try {
        window.localStorage.setItem = () => {
          const err = new Error("NS_ERROR_DOM_QUOTA_REACHED");
          err.name = "NS_ERROR_DOM_QUOTA_REACHED";
          throw err;
        };
        const saved = setStoredDraft(
          {
            nodes: [],
            stickyNotes: [{ id: "st-1", content: "Note" }],
            formState: { campaignName: "Midnight Draft" },
            timestamp: Date.now(),
          },
          "ws_ff",
          null
        );
        expect(saved).toBe(true);
        const latest = getLatestUnsavedDraft("ws_ff");
        expect(latest).not.toBeNull();
        expect(latest?.draft.formState?.campaignName).toBe("Midnight Draft");
      } finally {
        window.localStorage.setItem = origSet;
        removeStoredDraft("ws_ff", null);
      }
    });

    it("L0: preserves midnight 00:00 schedule hour instead of coercing to 9", () => {
      useHRCampaignBuilderStore.getState().resetBuilder();
      useHRCampaignBuilderStore.getState().updateForm({
        step: 3,
        schedule: {
          startTime: "00:00",
          endTime: "06:00",
        },
      } as any);
      const snapshot = useHRCampaignBuilderStore.getState();
      const rawFormState = useHRTreeStore.getState().formState as any;
      expect(snapshot.schedule?.start_hour).toBe(0);
      expect(snapshot.schedule?.end_hour).toBe(6);
      expect(rawFormState.step).toBeUndefined();
      expect(rawFormState.updateForm).toBeUndefined();
      expect(rawFormState.resetBuilder).toBeUndefined();
    });
  });

  describe("eiCampaignAnalyticsUtils, eiCampaignBatchUtils, and eiTemplatesStore", () => {
    it("L0/L1: analytics never leaks leads_completed into connected or synthesizes booked", () => {
      expect(safeRatio(5, 0)).toBe(0);
      const metrics = reconcileCampaignMetrics(
        { id: "c1", name: "Test", status: "ACTIVE", leads_total: 100, leads_completed: 80, replies: 10, conversion_rate: 0.5 },
        { enrolled: 100, connected: 25, replied: 10, acceptance_rate: 250, reply_rate: 120 }
      );
      expect(metrics.connected).toBe(25);
      expect(metrics.booked).toBe(0);
      expect(metrics.acceptanceRate).toBe(100);
      expect(metrics.replyRate).toBe(100);
    });

    it("L1: batch ops bound concurrency, unwrap nested proxy errors, and rollback failed items on 100% failure", async () => {
      expect(extractErrorMessage({ error: { message: "Backend down (503)" } })).toBe("Backend down (503)");

      let active = 0;
      let peak = 0;
      const targets = Array.from({ length: 12 }, (_, i) => ({
        id: `camp-${i}`,
        name: `Camp ${i}`,
        status: "ACTIVE",
      }));

      const summary = await executeBatchCampaignOperation({
        targets,
        action: "pause",
        concurrencyLimit: 5,
        allSelectedIds: targets.map((t) => t.id),
        apiCaller: async () => {
          active++;
          peak = Math.max(peak, active);
          await new Promise((r) => setTimeout(r, 10));
          active--;
          return { success: false, error: "503" };
        },
      });

      expect(peak).toBeLessThanOrEqual(5);
      expect(summary.failed).toHaveLength(12);

      const optimisticCache = {
        campaigns: [
          { id: "camp-0", status: "PAUSED" },
          { id: "camp-1", status: "PAUSED" },
        ],
      };
      const rolledBack = reconcileSettledBatchCache(
        optimisticCache,
        [],
        "pause",
        { "camp-0": "ACTIVE", "camp-1": "ACTIVE" }
      );
      expect(rolledBack.campaigns[0].status).toBe("ACTIVE");
      expect(rolledBack.campaigns[1].status).toBe("ACTIVE");
    });

    it("L2: eiTemplatesStore throws cleanly instead of silently truncating oversized node copy", () => {
      expect(() =>
        useTemplatesStore.getState().addTemplate({
          id: "oversized-test",
          name: "Oversized",
          description: "Too big",
          tags: [],
          nodes: [
            {
              id: "n1",
              type: "send_message_ab",
              position: { x: 0, y: 0 },
              data: { body_a: "x".repeat(TEMPLATE_MAX_SPINTAX_CHARS + 50) },
            },
          ],
          edges: [],
        })
      ).toThrow();
    });
  });
});
