import { describe, it, expect } from "bun:test";

// DOM mock polyfill for headless test execution
if (typeof (globalThis as any).document === "undefined") {
  (globalThis as any).document = {
    body: {
      appendChild: () => {},
      removeChild: () => {}
    },
    execCommand: () => true,
    createElement: (tag: string) => {
      let isContentEditable = false;
      return {
        tagName: tag.toUpperCase(),
        value: "",
        style: {},
        focus: () => {},
        select: () => {},
        remove: () => {},
        set contentEditable(val: string | boolean) {
          isContentEditable = val === "true" || val === true;
        },
        get contentEditable() {
          return isContentEditable ? "true" : "inherit";
        },
        get isContentEditable() {
          return isContentEditable;
        },
        getAttribute(attr: string) {
          if (attr === "contenteditable") return isContentEditable ? "true" : null;
          return null;
        }
      };
    }
  };
}

import {
  getSafeDomainUrl,
  safeCopyToClipboard,
  formatFastApiError,
  safeBase64Snippet,
  clamp,
  isProTierOrHigher,
  resolveTargetCampaignId,
  buildBanditRadarQuery,
  extractBanditRadarEvents,
  hydrateBanditExperimentArms
} from "./studioUtils";
import { resolveRoleToSubmit } from "./AbmMultithreadStudioModal";
import { getSafeAdvocacyUrl, calculateQuotaPercentages } from "./AdvocacyPodStudioModal";
import { getMxRecordStatus } from "./DeliverabilityStudioModal";
import { canCascadeLead, buildPrewarmPayload } from "./PreWarmStudioModal";
import { isTextInputElement, shouldBlockSubmitOnEnter } from "../../hooks/useModalTrapAndStepper";

describe("Wave 3 Campaign Studio Modals Remediation Test Suite (Real Module Imports)", () => {
  // ── 1. useModalTrapAndStepper & Keyboard Shortcuts ──
  describe("useModalTrapAndStepper Keyboard Behavior", () => {
    it("shouldBlockSubmitOnEnter blocks Cmd/Ctrl+Enter inside textarea and select", () => {
      const textarea = document.createElement("textarea");
      const select = document.createElement("select");
      const input = document.createElement("input");
      const button = document.createElement("button");
      const div = document.createElement("div");

      expect(shouldBlockSubmitOnEnter(textarea)).toBe(true);
      expect(shouldBlockSubmitOnEnter(select)).toBe(true);
      expect(shouldBlockSubmitOnEnter(input)).toBe(false);
      expect(shouldBlockSubmitOnEnter(button)).toBe(false);
      expect(shouldBlockSubmitOnEnter(div)).toBe(false);
      expect(shouldBlockSubmitOnEnter(null)).toBe(false);
    });

    it("isTextInputElement accurately recognizes text editing targets", () => {
      const input = document.createElement("input");
      const textarea = document.createElement("textarea");
      const divEditable = document.createElement("div");
      divEditable.contentEditable = "true";
      const divPlain = document.createElement("div");

      expect(isTextInputElement(input)).toBe(true);
      expect(isTextInputElement(textarea)).toBe(true);
      expect(isTextInputElement(divEditable)).toBe(true);
      expect(isTextInputElement(divPlain)).toBe(false);
      expect(isTextInputElement(null)).toBe(false);
    });
  });

  // ── 2. Studio Utilities & Paywall Logic ──
  describe("studioUtils Shared Helpers", () => {
    it("isProTierOrHigher recognizes Pro, Growth, Agency, Scale, and Platform Owner", () => {
      expect(isProTierOrHigher("FREE", false)).toBe(false);
      expect(isProTierOrHigher("PRO", false)).toBe(true);
      expect(isProTierOrHigher("pro", false)).toBe(true);
      expect(isProTierOrHigher("GROWTH", false)).toBe(true);
      expect(isProTierOrHigher("AGENCY", false)).toBe(true);
      expect(isProTierOrHigher("SCALE", false)).toBe(true);
      expect(isProTierOrHigher("UNLIMITED", false)).toBe(true);
      expect(isProTierOrHigher("ENTERPRISE", false)).toBe(true);
      expect(isProTierOrHigher("FREE", true)).toBe(true); // Platform owner bypass
    });

    it("getSafeDomainUrl sanitizes URLs and prevents javascript/data protocol injection", () => {
      expect(getSafeDomainUrl("https://example.com")).toBe("https://example.com");
      expect(getSafeDomainUrl("example.com")).toBe("https://example.com");
      expect(getSafeDomainUrl("/elein")).toBe("/elein");
      expect(getSafeDomainUrl("javascript:alert(1)")).toBe("");
      expect(getSafeDomainUrl("data:text/html,hack")).toBe("");
      expect(getSafeDomainUrl("vbscript:hack")).toBe("");
      expect(getSafeDomainUrl("", "fallback")).toBe("fallback");
    });

    it("formatFastApiError parses strings, arrays, and objects cleanly", () => {
      expect(formatFastApiError("Standard error message")).toBe("Standard error message");
      expect(formatFastApiError([{ msg: "Field required" }, { msg: "Invalid email" }])).toBe("Field required, Invalid email");
      expect(formatFastApiError({ message: "Out of credits" })).toBe("Out of credits");
      expect(formatFastApiError(null, "Fallback")).toBe("Fallback");
    });

    it("safeBase64Snippet encodes UTF-8 and non-ASCII safely without throwing DOMException", () => {
      const snippet = safeBase64Snippet("https://test.com/üñîçødé");
      expect(typeof snippet).toBe("string");
      expect(snippet.length).toBeGreaterThan(0);
    });

    it("clamp enforces safe bounds", () => {
      expect(clamp(50, 1, 100)).toBe(50);
      expect(clamp(-5, 1, 100)).toBe(1);
      expect(clamp(150, 1, 100)).toBe(100);
      expect(clamp(NaN, 1, 100)).toBe(1);
    });

    it("safeCopyToClipboard operates cleanly without unhandled rejection", async () => {
      const res = await safeCopyToClipboard("test copy content");
      expect(typeof res).toBe("boolean");
    });
  });

  // ── 3. AbmMultithreadStudioModal Logic ──
  describe("AbmMultithreadStudioModal Logic", () => {
    it("correctly maps frontend archetype roles to backend supported schema", () => {
      expect(resolveRoleToSubmit("blocker")).toBe("end_user");
      expect(resolveRoleToSubmit("influencer")).toBe("champion");
      expect(resolveRoleToSubmit("decision_maker")).toBe("decision_maker");
      expect(resolveRoleToSubmit("champion")).toBe("champion");
      expect(resolveRoleToSubmit("technical_evaluator")).toBe("technical_evaluator");
      expect(resolveRoleToSubmit("auto")).toBeUndefined();
    });
  });

  // ── 4. AdvocacyPodStudioModal Logic ──
  describe("AdvocacyPodStudioModal Logic", () => {
    it("sanitizes LinkedIn post URLs safely", () => {
      expect(getSafeAdvocacyUrl("https://linkedin.com/posts/activity-123")).toBe("https://linkedin.com/posts/activity-123");
      expect(getSafeAdvocacyUrl("linkedin.com/posts/activity-123")).toBe("https://linkedin.com/posts/activity-123");
      expect(getSafeAdvocacyUrl("javascript:alert(1)")).toBe("#");
      expect(getSafeAdvocacyUrl("data:text/html,alert(1)")).toBe("#");
      expect(getSafeAdvocacyUrl("")).toBe("#");
      expect(getSafeAdvocacyUrl(undefined)).toBe("#");
    });

    it("Paranoia L0: never replaces 0 used likes or comments with falsy default 4 or 2", () => {
      const memberWithZeroUsage = {
        likes_used_today: 0,
        daily_like_cap: 15,
        comments_used_today: 0,
        daily_comment_cap: 5
      };

      const res = calculateQuotaPercentages(memberWithZeroUsage);
      expect(res.likesUsed).toBe(0);
      expect(res.commentsUsed).toBe(0);
      expect(res.likePct).toBe(0);
      expect(res.commentPct).toBe(0);
    });
  });

  // ── 5. DeliverabilityStudioModal Logic ──
  describe("DeliverabilityStudioModal Logic", () => {
    it("reports NOT CONFIGURED when MX records are missing instead of hardcoding CONFIGURED", () => {
      const emptyCheck = getMxRecordStatus({ valid: false, found: [] }, "testdomain.com");
      expect(emptyCheck.status).toBe("NOT CONFIGURED");
      expect(emptyCheck.records).toEqual([]);

      const validCheck = getMxRecordStatus({ valid: true, found: ["mail.testdomain.com"] }, "testdomain.com");
      expect(validCheck.status).toBe("VALID");
      expect(validCheck.records).toEqual(["mail.testdomain.com"]);

      const configuredCheck = getMxRecordStatus({ valid: false, found: ["mx1.google.com"] }, "testdomain.com");
      expect(configuredCheck.status).toBe("CONFIGURED");
      expect(configuredCheck.records).toEqual(["mx1.google.com"]);
    });
  });

  // ── 6. PreWarmStudioModal Logic ──
  describe("PreWarmStudioModal Logic", () => {
    it("buildPrewarmPayload requires valid lead ID and rejects blank/fallback sample ID", () => {
      const invalid = buildPrewarmPayload({ leadId: "" });
      expect(invalid.valid).toBe(false);
      expect(invalid.error).toContain("Lead ID");

      const valid2Touch = buildPrewarmPayload({ leadId: "lead-real-123", touches: 2 });
      expect(valid2Touch.valid).toBe(true);
      expect(valid2Touch.payload.touch_count).toBe(2);
      expect(valid2Touch.payload.actions).toEqual(["profile_view", "like_post"]);

      const valid3Touch = buildPrewarmPayload({ leadId: "lead-real-123", touches: 3 });
      expect(valid3Touch.valid).toBe(true);
      expect(valid3Touch.payload.touch_count).toBe(3);
      expect(valid3Touch.payload.actions).toEqual(["profile_view", "like_post", "ai_comment"]);
    });

    it("canCascadeLead blocks omnichannel cascade dispatch for suppressed/DNC leads", () => {
      expect(canCascadeLead({ suppressed: true })).toBe(false);
      expect(canCascadeLead({ is_suppressed: true })).toBe(false);
      expect(canCascadeLead({ suppressed: false, is_suppressed: false })).toBe(true);
      expect(canCascadeLead(null)).toBe(false);
    });

    it("buildPrewarmPayload accepts user-entered leadId and optional leadUrl", () => {
      const payload = buildPrewarmPayload({
        leadId: "lead-custom-input-456",
        leadUrl: "https://linkedin.com/in/custom-prospect",
        touches: 2
      });
      expect(payload.valid).toBe(true);
      expect(payload.payload.lead_id).toBe("lead-custom-input-456");
      expect(payload.payload.linkedin_url).toBe("https://linkedin.com/in/custom-prospect");
    });
  });

  // ── 7. Standalone Launch & Campaign Resolution Contracts ──
  describe("Standalone Launch & Campaign Resolution Contracts", () => {
    it("resolveTargetCampaignId prioritizes user selection over props and falls back to campaignList[0]", () => {
      const mockList = [{ id: "camp-default-1" }, { id: "camp-2" }];
      // Priority 1: User selection
      expect(resolveTargetCampaignId("camp-prop", "camp-selected", mockList)).toBe("camp-selected");
      // Priority 2: Injected prop
      expect(resolveTargetCampaignId("camp-prop", "", mockList)).toBe("camp-prop");
      // Priority 3: Standalone launch auto-resolution (prevents modal deadlock)
      expect(resolveTargetCampaignId(undefined, "", mockList)).toBe("camp-default-1");
      // Empty fallback
      expect(resolveTargetCampaignId(undefined, "", [])).toBe("");
    });
  });

  // ── 8. Bandit Optimizer Trigger Radar & Arms Hydration ──
  describe("Bandit Optimizer Trigger Radar & Live Arms Hydration", () => {
    it("buildBanditRadarQuery targets /api/elein/bandit/triggers/radar with filtered query parameters", () => {
      expect(buildBanditRadarQuery("ALL", "ALL")).toBe("/api/elein/bandit/triggers/radar");
      expect(buildBanditRadarQuery("PENDING", "ALL")).toBe("/api/elein/bandit/triggers/radar?status=PENDING");
      expect(buildBanditRadarQuery("ALL", "NEW_ROLE")).toBe("/api/elein/bandit/triggers/radar?event_type=NEW_ROLE");
      expect(buildBanditRadarQuery("PENDING", "NEW_ROLE")).toBe("/api/elein/bandit/triggers/radar?status=PENDING&event_type=NEW_ROLE");
    });

    it("extractBanditRadarEvents handles backend { events: [...] } response cleanly", () => {
      const backendPayload = {
        status: "success",
        count: 2,
        events: [
          { id: "trig-1", prospect_name: "Sarah Chen", event_type: "NEW_ROLE" },
          { id: "trig-2", prospect_name: "Marcus Brody", event_type: "FUNDING_ROUND" }
        ]
      };
      const events = extractBanditRadarEvents(backendPayload);
      expect(events.length).toBe(2);
      expect(events[0].id).toBe("trig-1");
      expect(events[1].prospect_name).toBe("Marcus Brody");

      // Robust fallbacks
      expect(extractBanditRadarEvents({ triggers: [{ id: "t-1" }] }).length).toBe(1);
      expect(extractBanditRadarEvents({ data: [{ id: "d-1" }] }).length).toBe(1);
      expect(extractBanditRadarEvents(null)).toEqual([]);
    });

    it("hydrateBanditExperimentArms converts backend all_arms into UI variations with safe metrics", () => {
      const rawBackendExperiment = {
        status: "success",
        data: {
          all_arms: [
            {
              id: "var-backend-101",
              name: "Value Metric Angle",
              template_text: "Hey {{firstName}}, noticed your SDR ramp...",
              impressions: 45,
              positive_replies: 8,
              conversion_rate: 0.177,
              win_probability: 0.85,
              is_winner: true
            }
          ]
        }
      };
      const hydrated = hydrateBanditExperimentArms(rawBackendExperiment);
      expect(hydrated.length).toBe(1);
      expect(hydrated[0].id).toBe("var-backend-101");
      expect(hydrated[0].name).toBe("Value Metric Angle");
      expect(hydrated[0].traffic_allocation).toBe("85%");
      expect(hydrated[0].is_winner).toBe(true);

      // Empty / invalid safety
      expect(hydrateBanditExperimentArms(null)).toEqual([]);
      expect(hydrateBanditExperimentArms({})).toEqual([]);
    });
  });
});
