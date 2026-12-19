import { describe, it, expect } from "bun:test";
import {
  normalizeCampaignStatus,
  resolveCampaignSaveStatus,
  detectStructuralGraphMutation
} from "./eiCampaignSaveUtils";

describe("Campaign Save & Status Preservation Paranoia Architecture", () => {
  describe("Layer 0: Foundational Status Preservation", () => {
    it("preserves ACTIVE status when updating an existing campaign without explicit draft intent", () => {
      const status = resolveCampaignSaveStatus({
        isEditMode: true,
        requestedStatus: "DRAFT", // default passed by legacy save buttons
        originalStatus: "ACTIVE"
      });
      expect(status).toBe("ACTIVE");
    });

    it("preserves PAUSED status when updating an existing campaign", () => {
      const status = resolveCampaignSaveStatus({
        isEditMode: true,
        requestedStatus: "DRAFT",
        originalStatus: "PAUSED"
      });
      expect(status).toBe("PAUSED");
    });

    it("preserves DRAFT status when updating an existing draft campaign", () => {
      const status = resolveCampaignSaveStatus({
        isEditMode: true,
        requestedStatus: "DRAFT",
        originalStatus: "DRAFT"
      });
      expect(status).toBe("DRAFT");
    });

    it("promotes an existing campaign to ACTIVE when requestedStatus is ACTIVE (launch flow)", () => {
      const status = resolveCampaignSaveStatus({
        isEditMode: true,
        requestedStatus: "ACTIVE",
        originalStatus: "DRAFT"
      });
      expect(status).toBe("ACTIVE");
    });

    it("creates new campaigns as DRAFT by default", () => {
      const status = resolveCampaignSaveStatus({
        isEditMode: false,
        requestedStatus: "DRAFT",
        originalStatus: null
      });
      expect(status).toBe("DRAFT");
    });

    it("allows a new campaign to be launched immediately as ACTIVE", () => {
      const status = resolveCampaignSaveStatus({
        isEditMode: false,
        requestedStatus: "ACTIVE",
        originalStatus: null
      });
      expect(status).toBe("ACTIVE");
    });

    it("reverts an existing campaign to DRAFT when user explicitly intended draft", () => {
      const status = resolveCampaignSaveStatus({
        isEditMode: true,
        requestedStatus: "DRAFT",
        originalStatus: "ACTIVE",
        isExplicitDraft: true
      });
      expect(status).toBe("DRAFT");
    });
  });

  describe("Layer 1: Environmental Failure Analysis & Casing Normalization", () => {
    it("normalizes lowercase and whitespace in campaign statuses", () => {
      expect(normalizeCampaignStatus("active")).toBe("ACTIVE");
      expect(normalizeCampaignStatus("  paused  ")).toBe("PAUSED");
      expect(normalizeCampaignStatus("Draft")).toBe("DRAFT");
      expect(normalizeCampaignStatus("COMPLETED")).toBe("COMPLETED");
    });

    it("safely handles null, undefined, empty strings, and non-string inputs", () => {
      expect(normalizeCampaignStatus(null)).toBe("DRAFT");
      expect(normalizeCampaignStatus(undefined)).toBe("DRAFT");
      expect(normalizeCampaignStatus("")).toBe("DRAFT");
      expect(normalizeCampaignStatus("   ")).toBe("DRAFT");
      expect(normalizeCampaignStatus(123 as any)).toBe("DRAFT");
      expect(normalizeCampaignStatus({} as any)).toBe("DRAFT");
    });

    it("preserves status when originalStatus is lowercase or unnormalized", () => {
      const status = resolveCampaignSaveStatus({
        isEditMode: true,
        requestedStatus: "draft",
        originalStatus: "active"
      });
      expect(status).toBe("ACTIVE");
    });

    it("fails closed to DRAFT when existing campaign originalStatus is unhydrated to prevent accidental live launch", () => {
      // Simulates slow API response where detail is unhydrated (null/undefined/whitespace/empty)
      expect(resolveCampaignSaveStatus({
        isEditMode: true,
        requestedStatus: "DRAFT",
        originalStatus: null
      })).toBe("DRAFT");

      expect(resolveCampaignSaveStatus({
        isEditMode: true,
        requestedStatus: "DRAFT",
        originalStatus: undefined
      })).toBe("DRAFT");

      expect(resolveCampaignSaveStatus({
        isEditMode: true,
        requestedStatus: "DRAFT",
        originalStatus: ""
      })).toBe("DRAFT");

      expect(resolveCampaignSaveStatus({
        isEditMode: true,
        requestedStatus: "DRAFT",
        originalStatus: "   "
      })).toBe("DRAFT");

      expect(resolveCampaignSaveStatus({
        isEditMode: true,
        requestedStatus: "DRAFT",
        originalStatus: {} as any
      })).toBe("DRAFT");
    });
  });

  describe("Layer 2: Human Paranoia & Structural Graph Mutation Guard", () => {
    const existingNodes = [
      { id: "node_conn_1", type: "linkedin_connection", data: { note: "Hello {{firstName}}" } },
      { id: "node_delay_1", type: "delay", data: { delay_days: 2 } },
      { id: "node_msg_1", type: "linkedin_message", data: { message: "Following up" } }
    ];

    it("considers in-place copy edits and delay changes as safe (non-structural)", () => {
      const modifiedNodes = [
        { id: "node_conn_1", type: "linkedin_connection", data: { note: "Brand new pitch copy" } },
        { id: "node_delay_1", type: "delay", data: { delay_days: 5 } },
        { id: "node_msg_1", type: "linkedin_message", data: { message: "Better follow up" } }
      ];
      const report = detectStructuralGraphMutation(existingNodes, modifiedNodes);
      expect(report.isSafe).toBe(true);
      expect(report.deletedNodeIds).toHaveLength(0);
      expect(report.typeMutatedNodes).toHaveLength(0);
    });

    it("considers appending new nodes as safe", () => {
      const expandedNodes = [
        ...existingNodes,
        { id: "node_msg_2", type: "linkedin_message", data: { message: "Final touchpoint" } }
      ];
      const report = detectStructuralGraphMutation(existingNodes, expandedNodes);
      expect(report.isSafe).toBe(true);
      expect(report.deletedNodeIds).toHaveLength(0);
      expect(report.typeMutatedNodes).toHaveLength(0);
    });

    it("flags deletion of existing nodes as unsafe structural mutation", () => {
      // User deleted node_delay_1 from canvas
      const prunedNodes = [
        { id: "node_conn_1", type: "linkedin_connection", data: { note: "Hello" } },
        { id: "node_msg_1", type: "linkedin_message", data: { message: "Following up" } }
      ];
      const report = detectStructuralGraphMutation(existingNodes, prunedNodes);
      expect(report.isSafe).toBe(false);
      expect(report.deletedNodeIds).toEqual(["node_delay_1"]);
      expect(report.typeMutatedNodes).toHaveLength(0);
    });

    it("flags changing existing node types as unsafe structural mutation", () => {
      // User changed node_conn_1 into a linkedin_message
      const mutatedNodes = [
        { id: "node_conn_1", type: "linkedin_message", data: { message: "Changed to message" } },
        { id: "node_delay_1", type: "delay", data: { delay_days: 2 } },
        { id: "node_msg_1", type: "linkedin_message", data: { message: "Following up" } }
      ];
      const report = detectStructuralGraphMutation(existingNodes, mutatedNodes);
      expect(report.isSafe).toBe(false);
      expect(report.typeMutatedNodes).toEqual([
        {
          nodeId: "node_conn_1",
          oldType: "linkedin_connection",
          newType: "linkedin_message"
        }
      ]);
    });

    it("flags simultaneous deletion and retyping of nodes accurately", () => {
      // node_delay_1 is deleted, node_conn_1 is retyped
      const complexMutation = [
        { id: "node_conn_1", type: "email_send", data: {} },
        { id: "node_msg_1", type: "linkedin_message", data: {} }
      ];
      const report = detectStructuralGraphMutation(existingNodes, complexMutation);
      expect(report.isSafe).toBe(false);
      expect(report.deletedNodeIds).toEqual(["node_delay_1"]);
      expect(report.typeMutatedNodes).toEqual([
        { nodeId: "node_conn_1", oldType: "linkedin_connection", newType: "email_send" }
      ]);
    });

    it("safely handles raw JSON string input for original or current nodes", () => {
      const jsonStr = JSON.stringify(existingNodes);
      const report = detectStructuralGraphMutation(jsonStr, existingNodes);
      expect(report.isSafe).toBe(true);
    });

    it("treats empty or null original nodes as safe (fresh campaigns)", () => {
      expect(detectStructuralGraphMutation([], existingNodes).isSafe).toBe(true);
      expect(detectStructuralGraphMutation(null, existingNodes).isSafe).toBe(true);
      expect(detectStructuralGraphMutation(undefined, existingNodes).isSafe).toBe(true);
    });

    it("resists node ID whitespace and casing variations safely", () => {
      const paddedOriginal = [
        { id: " node_1 ", type: "LINKEDIN_MESSAGE" }
      ];
      const paddedCurrent = [
        { id: "node_1", type: "linkedin_message" }
      ];
      const report = detectStructuralGraphMutation(paddedOriginal, paddedCurrent);
      expect(report.isSafe).toBe(true);
      expect(report.deletedNodeIds).toHaveLength(0);
      expect(report.typeMutatedNodes).toHaveLength(0);
    });
  });
});
