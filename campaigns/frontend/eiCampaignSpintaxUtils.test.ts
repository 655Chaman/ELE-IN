import { describe, it, expect } from "bun:test";
import {
  calculateSpintaxCombinations,
  cleanEnrichmentValue,
  resolveSpintaxAndVariables,
  resolveVariables,
  resolveSpintaxOnly,
  MAX_SPINTAX_COMBINATIONS,
  STANDARD_ATTRIBUTE_FALLBACKS,
} from "./eiCampaignSpintaxUtils";

describe("Campaign Spintax & Variable Resolution Paranoia Architecture (Flaw N-03)", () => {
  // =========================================================================
  // Layer 0: The Foundational Layer (Standard Spintax & Variable Resolution)
  // =========================================================================
  describe("Layer 0: Foundational Spintax & Variable Mechanics", () => {
    it("resolves basic spintax variations deterministically with seed", () => {
      const template = "{Hi|Hello|Hey} {{first_name}}, glad to connect!";
      const persona = { first_name: "Sarah" };

      const res0 = resolveSpintaxAndVariables(template, persona, 0);
      const res0Repeat = resolveSpintaxAndVariables(template, persona, 0);
      expect(res0.resolved).toBe(res0Repeat.resolved);
      expect(res0.totalCombos).toBe(3);
      expect(res0.resolved).toContain("Sarah");
      expect(res0.resolved).not.toContain("{");
      expect(res0.resolved).not.toContain("}");
      expect(res0.resolved).not.toContain("|");
    });

    it("supports nested spintax combinations", () => {
      const template = "{Hi {there|friend}|Hello} {{first_name}}!";
      const persona = { first_name: "David" };

      const res = resolveSpintaxAndVariables(template, persona, 1);
      expect(res.totalCombos).toBe(3); // (1 * 2) + 1 = 3
      expect(["Hi there David!", "Hi friend David!", "Hello David!"]).toContain(res.resolved);
    });

    it("evaluates variable pipe fallbacks correctly", () => {
      const template = "Hi {{first_name | there}}, noticed you lead engineering at {{company | your team}}.";
      const personaEmpty = {};

      const res = resolveSpintaxAndVariables(template, personaEmpty);
      expect(res.resolved).toBe("Hi there, noticed you lead engineering at your team.");
    });

    it("resolves single-brace spintax inside variable fallbacks", () => {
      const template = "Hello {{first_name | {friend|colleague}}}, hope your week is off to a great start.";
      const personaEmpty = {};

      const resA = resolveSpintaxAndVariables(template, personaEmpty, 0);
      const resB = resolveSpintaxAndVariables(template, personaEmpty, 2);
      expect(["Hello friend, hope your week is off to a great start.", "Hello colleague, hope your week is off to a great start."]).toContain(resA.resolved);
      expect(["Hello friend, hope your week is off to a great start.", "Hello colleague, hope your week is off to a great start."]).toContain(resB.resolved);
    });

    it("resolves variables positioned inside spintax branches", () => {
      const template = "{Hi {{first_name}}|Hello {{first_name}} from {{company}}|Greetings}";
      const persona = { first_name: "Elena", company: "Stripe" };

      const res = resolveSpintaxAndVariables(template, persona, 0);
      expect(["Hi Elena", "Hello Elena from Stripe", "Greetings"]).toContain(res.resolved);
      expect(res.totalCombos).toBe(3);
    });

    it("computes spintax combinations without misinterpreting variable pipe fallbacks", () => {
      // Template has 3 spintax options, but 2 variable fallbacks with pipes.
      // Total spintax combinations MUST be 3, not multiplied by variable fallbacks.
      const template = "{Hi|Hello|Hey} {{first_name | there}} at {{company | your company}}.";
      const combos = calculateSpintaxCombinations(template);
      expect(combos).toBe(3);
    });

    it("clamps combinations at MAX_SPINTAX_COMBINATIONS for massive combinatorial trees", () => {
      const hugeTemplate = Array(15).fill("{a|b|c|d|e|f|g|h|i|j}").join(" ");
      const combos = calculateSpintaxCombinations(hugeTemplate);
      expect(combos).toBe(MAX_SPINTAX_COMBINATIONS);
    });
  });

  // =========================================================================
  // Layer 1: Environmental Failure Analysis (Recursion, Cycles, ReDoS, Delimiters)
  // =========================================================================
  describe("Layer 1: Environmental Failure Analysis & Delimiter Hardening", () => {
    it("recursively resolves variables that expand into other variables", () => {
      const template = "{{greeting_block}} Hope you are well.";
      const persona = {
        first_name: "Marcus",
        greeting_block: "Hello {{first_name}},",
      };

      const res = resolveSpintaxAndVariables(template, persona);
      expect(res.resolved).toBe("Hello Marcus, Hope you are well.");
      expect(res.resolved).not.toContain("{{");
    });

    it("recursively resolves variables that expand into spintax", () => {
      const template = "{{dynamic_opener}} Welcome!";
      const persona = {
        dynamic_opener: "{Hi|Hello|Hey}",
      };

      const res = resolveSpintaxAndVariables(template, persona, 0);
      expect(["Hi Welcome!", "Hello Welcome!", "Hey Welcome!"]).toContain(res.resolved);
      expect(res.resolved).not.toContain("{");
      expect(res.resolved).not.toContain("|");
    });

    it("resists circular variable reference cycles without infinite loops or stack overflow", () => {
      const template = "Message: {{var_a}}";
      const persona = {
        var_a: "Heading to {{var_b}}",
        var_b: "Looping into {{var_a}}",
      };

      const startTime = performance.now();
      const res = resolveSpintaxAndVariables(template, persona);
      const elapsed = performance.now() - startTime;

      expect(elapsed).toBeLessThan(100); // Must resolve in under 100ms
      expect(res.resolved).toBeDefined();
      expect(res.resolved).not.toContain("{{");
    });

    it("resists self-referencing variable recursion", () => {
      const template = "Greetings {{self_loop}}";
      const persona = {
        self_loop: "I am {{self_loop}} forever",
      };

      const res = resolveSpintaxAndVariables(template, persona);
      expect(res.resolved).toBeDefined();
      expect(res.resolved).not.toContain("{{");
    });

    it("scrubs poison enrichment strings ('None', 'null', 'undefined', 'N/A', 'nan')", () => {
      expect(cleanEnrichmentValue("None")).toBe("");
      expect(cleanEnrichmentValue("null")).toBe("");
      expect(cleanEnrichmentValue("undefined")).toBe("");
      expect(cleanEnrichmentValue("N/A")).toBe("");
      expect(cleanEnrichmentValue("nan")).toBe("");
      expect(cleanEnrichmentValue("[object Object]")).toBe("");
      expect(cleanEnrichmentValue(null)).toBe("");
      expect(cleanEnrichmentValue(undefined)).toBe("");
      expect(cleanEnrichmentValue(false)).toBe("");
      expect(cleanEnrichmentValue("  Acme\x00 Corp  ")).toBe("Acme Corp");

      const template = "Hi {{first_name | friend}}, saw your role at {{company | your company}}.";
      const poisonedPersona = {
        first_name: "None",
        company: "null",
      };

      const res = resolveSpintaxAndVariables(template, poisonedPersona);
      expect(res.resolved).toBe("Hi friend, saw your role at your company.");
      expect(res.resolved).not.toContain("None");
      expect(res.resolved).not.toContain("null");
    });

    it("safely handles unclosed double-brace variable delimiters", () => {
      const template = "Hi {{first_name, glad to meet you!";
      const persona = { first_name: "Rachel" };

      const res = resolveSpintaxAndVariables(template, persona);
      expect(res.resolved).toBe("Hi Rachel, glad to meet you!");
      expect(res.resolved).not.toContain("{{");
    });

    it("safely handles unclosed single-brace spintax delimiters", () => {
      const template = "Hello {friend|colleague, welcome to the platform.";

      const res = resolveSpintaxAndVariables(template, {});
      expect(["Hello friend, welcome to the platform.", "Hello colleague, welcome to the platform."]).toContain(res.resolved);
      expect(res.resolved).not.toContain("{");
      expect(res.resolved).not.toContain("|");
    });

    it("strips stray unmatched closing braces cleanly", () => {
      const template = "Hi there}}, great to connect with you}!";
      const res = resolveSpintaxAndVariables(template, {});
      expect(res.resolved).toBe("Hi there, great to connect with you!");
      expect(res.resolved).not.toContain("}");
    });

    it("handles null, undefined, empty, and non-string inputs defensively", () => {
      expect(resolveSpintaxAndVariables("", {})).toEqual({ resolved: "", totalCombos: 1 });
      expect(resolveSpintaxAndVariables(null as any, {})).toEqual({ resolved: "", totalCombos: 1 });
      expect(resolveSpintaxAndVariables(undefined as any, {})).toEqual({ resolved: "", totalCombos: 1 });
      expect(calculateSpintaxCombinations("")).toBe(1);
      expect(calculateSpintaxCombinations(null as any)).toBe(1);
    });
  });

  // =========================================================================
  // Layer 2: Human Paranoia (Zero Leaks, Safe Fallbacks, Typographical Hygiene)
  // =========================================================================
  describe("Layer 2: Human Paranoia & Zero Raw Syntax Leakage", () => {
    it("never leaks raw variable placeholders when variable is missing and no fallback provided", () => {
      const template = "Hi {{first_name}}, saw your team at {{company}}.";
      const res = resolveSpintaxAndVariables(template, {});

      // Must substitute safe B2B defaults rather than leaking raw tags
      expect(res.resolved).toBe("Hi there, saw your team at your company.");
      expect(res.resolved).not.toContain("{{");
      expect(res.resolved).not.toContain("}}");
    });

    it("cleanly strips unknown custom variables without leaving raw braces or brackets", () => {
      const template = "Saw your latest post about {{obscure_custom_metric}} recently!";
      const res = resolveSpintaxAndVariables(template, {});

      expect(res.resolved).toBe("Saw your latest post about recently!");
      expect(res.resolved).not.toContain("{{");
      expect(res.resolved).not.toContain("}}");
      expect(res.resolved).not.toContain("[");
      expect(res.resolved).not.toContain("]");
    });

    it("eliminates orphan punctuation caused by stripped variables", () => {
      const template = "Hello {{custom_title}} , hope you are well .";
      const res = resolveSpintaxAndVariables(template, {});

      expect(res.resolved).toBe("Hello, hope you are well.");
      expect(res.resolved).not.toContain(" ,");
      expect(res.resolved).not.toContain(" .");
    });

    it("prevents empty outreach when stripping leaves no characters", () => {
      const template = "{{completely_missing_variable_with_no_fallback}}";
      const res = resolveSpintaxAndVariables(template, {});

      expect(res.resolved).toBe("Hi there, reaching out to connect.");
      expect(res.resolved.trim().length).toBeGreaterThan(0);
    });

    it("collapses multiple consecutive whitespace and newlines cleanly", () => {
      const template = "Hi {{first_name}},\n\n\n\n\nHope    you   are   well.\n\n\nBest,";
      const persona = { first_name: "Jonathan" };

      const res = resolveSpintaxAndVariables(template, persona);
      expect(res.resolved).toBe("Hi Jonathan,\n\nHope you are well.\n\nBest,");
      expect(res.resolved).not.toContain("   ");
      expect(res.resolved).not.toContain("\n\n\n");
    });

    it("convenience resolveVariables function produces exact string matching resolveSpintaxAndVariables", () => {
      const template = "Hey {{first_name | buddy}}!";
      const direct = resolveVariables(template, { first_name: "Sam" });
      const full = resolveSpintaxAndVariables(template, { first_name: "Sam" }).resolved;
      expect(direct).toBe(full);
      expect(direct).toBe("Hey Sam!");
    });

    it("repairs unclosed spintax with exclamation marks without leaking raw brackets", () => {
      const template = "Hello {Hi!|Hello! there, hope you are having a productive week.";
      const res0 = resolveSpintaxAndVariables(template, {}, { seed: 0 });
      const res1 = resolveSpintaxAndVariables(template, {}, { seed: 100 });

      expect(res0.resolved).not.toContain("{");
      expect(res0.resolved).not.toContain("|");
      expect(res1.resolved).not.toContain("{");
      expect(res1.resolved).not.toContain("|");
      expect(["Hello Hi! there, hope you are having a productive week.", "Hello Hello! there, hope you are having a productive week."]).toContain(res0.resolved);
    });

    it("repairs unclosed spintax with apostrophes without eating trailing sentence words", () => {
      const template = "Hey {let's chat|quick call next Tuesday?";
      const res = resolveSpintaxAndVariables(template, {}, { seed: 0 });

      expect(res.resolved).not.toContain("{");
      expect(res.resolved).not.toContain("|");
      expect(["Hey let's chat next Tuesday?", "Hey quick call next Tuesday?"]).toContain(res.resolved);
    });

    it("correctly evaluates nested variables in fallbacks without corrupting combination counts", () => {
      const template = "Hello {{first_name | {{alt_name | there}}}}!";
      const combos = calculateSpintaxCombinations(template);
      expect(combos).toBe(1);

      const resWithAlt = resolveSpintaxAndVariables(template, { alt_name: "Sarah" });
      expect(resWithAlt.resolved).toBe("Hello Sarah!");

      const resFallback = resolveSpintaxAndVariables(template, {});
      expect(resFallback.resolved).toBe("Hello there!");
    });

    it("protects variables with hyphens and custom fields in fallback", () => {
      const template = "Welcome to {{company-name | your firm}}!";
      const res = resolveSpintaxAndVariables(template, { "company-name": "Acme Corp" });
      expect(res.resolved).toBe("Welcome to Acme Corp!");
    });
  });
});
