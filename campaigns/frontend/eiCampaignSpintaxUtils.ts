/**
 * campaigns/frontend/eiCampaignSpintaxUtils.ts
 *
 * Issue #6: Spintax Variable Resolution Recursion & Delimiter Hardening in Node Copy Execution (Flaw N-03)
 * Rigorously engineered under the Sovereign Paranoia Framework:
 *
 * Layer 0: Foundational Layer
 *   - Comprehensive support for standard spintax {option1|option2} and nested structures.
 *   - Double-curly variable resolution {{variable_name}} and {{variable_name|fallback}}.
 *   - Support for single-brace spintax inside fallbacks: {{first_name | {friend|colleague}}}.
 *   - Support for variables inside spintax: {Hi {{first_name}}|Hello {{first_name}} {{last_name}}|Hey}.
 *   - Deterministic PRNG seeding for reproducible preview variants.
 *   - Exact combinatorial calculation without interference from variable fallback pipes.
 *
 * Layer 1: Environmental Failure Analysis
 *   - Multi-pass recursive expansion (up to 5 passes) resolving variables containing variables or spintax.
 *   - Circular variable reference cycle detection preventing infinite recursion and event-loop lockups.
 *   - Linear-bounded parsing and execution caps preventing catastrophic regex backtracking (ReDoS).
 *   - Robust unclosed brace handling: repairs {{unclosed_var, {unclosed|spintax, and stray unmatched braces.
 *   - Poison enrichment value scrubbing: strips "None", "null", "undefined", "nan", "N/A", "[object Object]".
 *
 * Layer 2: Human Paranoia
 *   - Absolute zero-leak policy: never leaks raw template delimiters ({{...}}, {...|...}) to prospects.
 *   - Natural human fallbacks for common B2B fields (first_name -> "there", company -> "your company", etc.).
 *   - Safe copy fallback: non-empty templates resolving to pure whitespace fallback to safe standard copy.
 *   - Post-resolution typographical hygiene: eliminates double spacing and orphan punctuation ("Hi ,").
 *
 * Strict Zero-Emoji Policy across all logic, types, and comments.
 */

export const MAX_SPINTAX_CHARS = 10000;
export const MAX_EXPANSION_PASSES = 5;
export const MAX_SPINTAX_DEPTH = 5;
export const MAX_SPINTAX_COMBINATIONS = 100_000_000;

export const POISON_ENRICHMENT_VALUES: ReadonlySet<string> = new Set([
  "none",
  "null",
  "undefined",
  "nan",
  "n/a",
  "na",
  "nil",
  "[object object]",
  "-",
  "--",
  "---",
  "unknown",
  "not available",
  "not found",
  "n.a.",
  "n.a",
]);

/**
 * Standard B2B prospect attribute fallbacks.
 * Prevents awkward impersonal greetings if variable lookup yields no value and no inline fallback was specified.
 */
export const STANDARD_ATTRIBUTE_FALLBACKS: Readonly<Record<string, string>> = {
  first_name: "there",
  firstname: "there",
  first: "there",
  name: "there",
  full_name: "there",
  last_name: "",
  lastname: "",
  company: "your company",
  company_name: "your company",
  company_clean: "your company",
  title: "your role",
  job_title: "your role",
  industry: "your industry",
  location: "your area",
  city: "your area",
};

/**
 * Layer 1: Cleans raw values, scrubbing poison strings, nullish values, and non-printable control characters.
 */
export function cleanEnrichmentValue(val: unknown): string {
  if (val === null || val === undefined || typeof val === "boolean") {
    return "";
  }
  const str = String(val).replace(/[\x00-\x1f\x7f]/g, "").trim();
  if (!str) return "";
  if (POISON_ENRICHMENT_VALUES.has(str.toLowerCase())) {
    return "";
  }
  return str;
}

/**
 * Paranoia Layer 0 & 1: Normalizes variable fallback literals.
 * Strips 'fallback:', 'default:', 'fallback=', and 'default=' prefixes.
 * Strips matching surrounding single or double quotes ("there" -> there, 'there' -> there).
 * Scrubs poison enrichment values ('None', 'null', 'undefined', 'nan', 'n/a', etc.).
 */
export function cleanFallbackLiteral(rawFb?: string | null): string {
  if (!rawFb) return "";
  let s = String(rawFb).trim();
  const lower = s.toLowerCase();
  for (const prefix of ["fallback:", "default:", "fallback=", "default="]) {
    if (lower.startsWith(prefix)) {
      s = s.slice(prefix.length).trim();
      break;
    }
  }
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  return cleanEnrichmentValue(s);
}

/**
 * Deterministic pseudo-random number generator for spintax preview reproducibility.
 */
function createPrng(seed: number): () => number {
  let s = Math.abs(seed);
  return () => {
    const x = Math.sin(s++) * 10000;
    return x - Math.floor(x);
  };
}

/**
 * Linear-time double-brace variable scanner replacing {{var}} or {{var | fallback}}.
 * Handles nested {spintax} and {{variables}} inside fallbacks without regex backtracking.
 */
function replaceDoubleBraceVariables(
  input: string,
  replacer: (fullMatch: string, rawKey: string, rawFallback?: string) => string
): string {
  if (!input || !input.includes("{{")) return input;

  let out = "";
  let i = 0;

  while (i < input.length) {
    if (input[i] === "{" && input[i + 1] === "{") {
      let depthDouble = 1;
      let depthSingle = 0;
      let j = i + 2;
      let foundClose = -1;

      while (j < input.length) {
        if (input[j] === "{" && input[j + 1] === "{") {
          depthDouble++;
          j += 2;
          continue;
        }
        if (input[j] === "}" && input[j + 1] === "}") {
          depthDouble--;
          if (depthDouble === 0) {
            foundClose = j;
            break;
          }
          j += 2;
          continue;
        }
        if (input[j] === "{") {
          depthSingle++;
        } else if (input[j] === "}" && depthSingle > 0) {
          depthSingle--;
        }
        j++;
      }

      if (foundClose !== -1) {
        const inner = input.slice(i + 2, foundClose);
        const keyMatch = inner.match(/^\s*([a-zA-Z0-9_.\-]+)\s*(?:\|\s*(?:fallback:\s*|default:\s*)?([\s\S]*))?$/);
        if (keyMatch) {
          const fullMatch = input.slice(i, foundClose + 2);
          out += replacer(fullMatch, keyMatch[1], keyMatch[2]);
          i = foundClose + 2;
          continue;
        }
      }
    }

    out += input[i];
    i++;
  }

  return out;
}

/**
 * Helper to strip variable wrappers cleanly for combinatorial calculation
 * without false inflation from variable pipe fallbacks.
 */
function cleanTemplateForCombinations(template: string): string {
  if (!template || typeof template !== "string") return "";
  let working = template;
  for (let pass = 0; pass < 5; pass++) {
    const prev = working;
    working = replaceDoubleBraceVariables(working, (_full, _key, fallback) => {
      if (fallback === undefined) return "";
      const cleaned = cleanFallbackLiteral(fallback);
      return cleaned || fallback.trim();
    });
    if (working === prev) break;
  }
  return working;
}

/**
 * Safely parses and resolves an unclosed spintax block `{opt1|opt2...`
 * without corrupting trailing sentence punctuation or deleting words.
 */
function resolveUnclosedSpintaxMatch(
  rawContent: string,
  rng: () => number
): string {
  const parts = rawContent.split("|");
  if (parts.length < 2) return "";

  const prevOpts = parts.slice(0, -1).map(p => p.trim());
  const lastPart = parts[parts.length - 1];

  const firstOpt = prevOpts[0];
  const puncMatch = firstOpt ? firstOpt.match(/[!?]+$/) : null;
  let lastOpt = lastPart;
  let remainder = "";

  if (puncMatch) {
    const punc = puncMatch[0];
    const idx = lastPart.indexOf(punc);
    if (idx !== -1) {
      lastOpt = lastPart.slice(0, idx + punc.length);
      remainder = lastPart.slice(idx + punc.length);
    }
  } else {
    const sepMatch = lastPart.match(/^([^,.\?!;:\n]+?)([,.\?!;:]\s+.*)$/);
    if (sepMatch) {
      lastOpt = sepMatch[1];
      remainder = sepMatch[2];
    } else {
      const avgWords = Math.max(...prevOpts.map(o => o.split(/\s+/).filter(Boolean).length), 1);
      const lastWords = lastPart.trim().split(/\s+/).filter(Boolean);
      if (lastWords.length > avgWords) {
        lastOpt = lastWords.slice(0, avgWords).join(" ");
        const matchIdx = lastPart.indexOf(lastOpt);
        remainder = lastPart.slice(matchIdx + lastOpt.length);
      }
    }
  }

  const allOpts = [...prevOpts, lastOpt.trim()].filter(Boolean);
  if (allOpts.length === 0) return remainder;
  const idx = Math.floor(rng() * allOpts.length);
  const chosen = allOpts[idx] ?? allOpts[0] ?? "";
  return chosen + remainder;
}

/**
 * Layer 0 & 1: Computes the total unique combinatorial variations for spintax blocks.
 * Strictly ignores variable pipes like {{first_name | fallback}} so variable fallbacks
 * are not falsely calculated as spintax variations. Clamped at 100M.
 */
export function calculateSpintaxCombinations(template: string): number {
  if (!template || typeof template !== "string") return 1;

  // Mask double-brace {{...}} tags so variable pipes are never counted as spintax
  const masked = cleanTemplateForCombinations(template);
  if (!masked.includes("{")) return 1;

  interface Scope {
    branches: number[];
    currentProduct: number;
    hasPipe: boolean;
    hasNestedSpintax: boolean;
  }

  const stack: Scope[] = [{
    branches: [],
    currentProduct: 1,
    hasPipe: false,
    hasNestedSpintax: false,
  }];

  for (let i = 0; i < masked.length; i++) {
    const ch = masked[i];
    if (ch === "{") {
      stack.push({
        branches: [],
        currentProduct: 1,
        hasPipe: false,
        hasNestedSpintax: false,
      });
    } else if (ch === "|") {
      if (stack.length > 1) {
        const cur = stack[stack.length - 1];
        cur.hasPipe = true;
        cur.branches.push(cur.currentProduct);
        cur.currentProduct = 1;
      }
    } else if (ch === "}") {
      if (stack.length > 1) {
        const cur = stack.pop()!;
        cur.branches.push(cur.currentProduct);
        const choices = cur.hasPipe
          ? cur.branches.reduce((sum, b) => sum + b, 0)
          : (cur.branches[0] || 1);
        const isSpintax = cur.hasPipe || cur.hasNestedSpintax;

        const parent = stack[stack.length - 1];
        parent.currentProduct = Math.min(
          MAX_SPINTAX_COMBINATIONS,
          parent.currentProduct * Math.max(1, choices)
        );
        if (isSpintax) {
          parent.hasNestedSpintax = true;
        }
      }
    }
  }

  // Safe stack unwind for any unclosed braces
  while (stack.length > 1) {
    const cur = stack.pop()!;
    cur.branches.push(cur.currentProduct);
    const choices = cur.hasPipe
      ? cur.branches.reduce((sum, b) => sum + b, 0)
      : (cur.branches[0] || 1);
    const parent = stack[stack.length - 1];
    parent.currentProduct = Math.min(
      MAX_SPINTAX_COMBINATIONS,
      parent.currentProduct * Math.max(1, choices)
    );
    if (cur.hasPipe || cur.hasNestedSpintax) {
      parent.hasNestedSpintax = true;
    }
  }

  const top = stack[0];
  if (!top.hasNestedSpintax) return 1;
  return Math.max(1, Math.min(top.currentProduct, MAX_SPINTAX_COMBINATIONS));
}

/**
 * Linear-time double-brace variable protector masking outer {{...}} blocks
 * (including blocks whose fallback contains single-brace spintax like {{var | {a|b}}}).
 */
function maskDoubleBraceVariables(input: string): { masked: string; protectedVars: string[] } {
  const protectedVars: string[] = [];
  if (!input || !input.includes("{{")) {
    return { masked: input, protectedVars };
  }

  let out = "";
  let i = 0;

  while (i < input.length) {
    if (input[i] === "{" && input[i + 1] === "{") {
      let depthDouble = 1;
      let j = i + 2;
      let foundClose = -1;

      while (j < input.length) {
        if (input[j] === "{" && input[j + 1] === "{") {
          depthDouble++;
          j += 2;
          continue;
        }
        if (input[j] === "}" && input[j + 1] === "}") {
          depthDouble--;
          if (depthDouble === 0) {
            foundClose = j;
            break;
          }
          j += 2;
          continue;
        }
        j++;
      }

      if (foundClose !== -1) {
        const idx = protectedVars.length;
        protectedVars.push(input.slice(i, foundClose + 2));
        out += `__ELEIN_TEMP_VAR_${idx}__`;
        i = foundClose + 2;
        continue;
      }
    }

    out += input[i];
    i++;
  }

  return { masked: out, protectedVars };
}

/**
 * Layer 0, 1 & 2: Resolves single-brace spintax while protecting double-brace variable blocks.
 */
export function resolveSpintaxOnly(
  text: string,
  rng: () => number,
  maxDepth: number = MAX_SPINTAX_DEPTH
): string {
  if (!text || typeof text !== "string" || !text.includes("{")) {
    return text || "";
  }

  // Protect double-brace variables (including fallbacks with nested spintax/variables)
  const { masked, protectedVars } = maskDoubleBraceVariables(text);
  let working = masked;

  // Resolve innermost {opt1|opt2} blocks
  const spintaxRegex = /\{([^{}]+?\|[^{}]*?)\}/;
  for (let d = 0; d < maxDepth; d++) {
    if (!spintaxRegex.test(working)) break;
    working = working.replace(/\{([^{}]+?\|[^{}]*?)\}/g, (_, group: string) => {
      const rawOpts = group.split("|");
      const hasTrailingEmpty = group.endsWith("|") || (rawOpts.length > 1 && !rawOpts[rawOpts.length - 1].trim());
      const hasLeadingEmpty = group.startsWith("|") || (rawOpts.length > 1 && !rawOpts[0].trim());

      const nonEmpties = rawOpts.map(o => o.trim()).filter(Boolean);
      if (nonEmpties.length === 0) return "";

      const choices = [...nonEmpties];
      if (hasTrailingEmpty || hasLeadingEmpty) {
        choices.push("");
      }

      const idx = Math.floor(rng() * choices.length);
      return choices[idx] ?? choices[0] ?? "";
    });
  }

  // Layer 1 Delimiter Hardening: Repair unclosed spintax {opt1|opt2...
  const unclosedSpintaxRegex = /\{([^{}\n]*\|[^{}\n]*)/g;
  if (unclosedSpintaxRegex.test(working)) {
    working = working.replace(unclosedSpintaxRegex, (_, group: string) => {
      return resolveUnclosedSpintaxMatch(group, rng);
    });
  }

  // Restore protected variables in reverse order using function replacer (safe against $$ / $1)
  for (let i = protectedVars.length - 1; i >= 0; i--) {
    working = working.replace(`__ELEIN_TEMP_VAR_${i}__`, () => protectedVars[i]);
  }

  return working;
}

export interface ResolveOptions {
  seed?: number;
  stripUnresolved?: boolean;
  maxPasses?: number;
}

/**
 * Three-Layer Paranoia Spintax & Variable Resolver (Flaw N-03)
 *
 * Layer 0: Full spintax and variable evaluation with deterministic seeding.
 * Layer 1: Multi-pass recursion, circular reference prevention, unclosed brace repair, poison scrubbing.
 * Layer 2: Zero template syntax leakage, natural fallbacks, safe copy fallback, orphan punctuation cleanup.
 */
export function resolveSpintaxAndVariables(
  template: string,
  persona: Record<string, unknown> = {},
  optionsOrSeed: ResolveOptions | number = 0
): { resolved: string; totalCombos: number } {
  if (!template || typeof template !== "string") {
    return { resolved: "", totalCombos: 1 };
  }

  const options: ResolveOptions = typeof optionsOrSeed === "number"
    ? { seed: optionsOrSeed, stripUnresolved: true, maxPasses: MAX_EXPANSION_PASSES }
    : { stripUnresolved: true, maxPasses: MAX_EXPANSION_PASSES, ...optionsOrSeed };

  const seed = options.seed ?? 0;
  const stripUnresolved = options.stripUnresolved ?? true;
  const maxPasses = Math.min(10, Math.max(1, options.maxPasses ?? MAX_EXPANSION_PASSES));

  // Compute total combinations before resolution
  const totalCombos = calculateSpintaxCombinations(template);

  // Clamp oversized templates to prevent ReDoS / event-loop stalls
  let working = template.length > MAX_SPINTAX_CHARS
    ? template.slice(0, MAX_SPINTAX_CHARS)
    : template;

  const rng = createPrng(seed);

  // Flatten persona lookup dictionary with casing normalization
  const lookup: Record<string, string> = {};
  for (const [k, v] of Object.entries(persona || {})) {
    if (k && v !== undefined && v !== null) {
      const cleanVal = cleanEnrichmentValue(v);
      lookup[k] = cleanVal;
      lookup[k.toLowerCase()] = cleanVal;
      // Handle nested custom_fields object if present
      if (typeof v === "object" && !Array.isArray(v)) {
        for (const [subK, subV] of Object.entries(v as Record<string, unknown>)) {
          const subClean = cleanEnrichmentValue(subV);
          lookup[`${k}.${subK}`] = subClean;
          lookup[`${k.toLowerCase()}.${subK.toLowerCase()}`] = subClean;
        }
      }
    }
  }

  const resolveVarsRecursive = (input: string, activeChain: Set<string>, depth = 0): string => {
    if (depth > maxPasses || !input.includes("{{")) {
      return input;
    }

    return replaceDoubleBraceVariables(input, (fullMatch, rawKey: string, rawFallback?: string) => {
      const key = rawKey.trim();
      const normKey = key.toLowerCase();
      const checkKey = normKey.startsWith("lead.") ? normKey.slice(5) : normKey;

      // True circular reference detection within this expansion call stack
      if (activeChain.has(normKey) || activeChain.has(checkKey)) {
        if (rawFallback !== undefined) {
          return cleanFallbackLiteral(rawFallback);
        }
        return STANDARD_ATTRIBUTE_FALLBACKS[checkKey] ?? "";
      }

      const nextChain = new Set(activeChain);
      nextChain.add(normKey);
      nextChain.add(checkKey);

      const hasExplicitFallback = rawFallback !== undefined && rawFallback !== null;
      let inlineFallback = "";
      if (hasExplicitFallback) {
        const resolvedFb = rawFallback.includes("{{")
          ? resolveVarsRecursive(rawFallback, nextChain, depth + 1)
          : rawFallback;
        inlineFallback = cleanFallbackLiteral(resolvedFb);
      }

      const val = lookup[checkKey] || lookup[normKey] || lookup[key];
      if (val && val.trim().length > 0) {
        if (val.includes("{{")) {
          return resolveVarsRecursive(val, nextChain, depth + 1);
        }
        return val;
      }

      if (hasExplicitFallback) {
        return inlineFallback;
      }

      if (stripUnresolved) {
        if (checkKey in STANDARD_ATTRIBUTE_FALLBACKS) {
          return STANDARD_ATTRIBUTE_FALLBACKS[checkKey];
        }
        return "";
      }

      return fullMatch;
    });
  };

  // Multi-pass expansion so variables resolving to spintax or other variables resolve cleanly
  for (let pass = 0; pass < maxPasses; pass++) {
    const prevWorking = working;

    // Step A: Recursive variable replacement with call-stack cycle guard
    // Sibling occurrences (e.g. "Hi {{first_name}} ... Thanks {{first_name}}") never poison each other.
    working = resolveVarsRecursive(working, new Set<string>(), 0);

    // Step B: Resolve single-brace spintax
    working = resolveSpintaxOnly(working, rng);

    // Step C: Convergence check
    if (!working.includes("{{") && !/\{[^{}\n]+\|[^{}\n]+\}/.test(working)) {
      break;
    }
    if (working === prevWorking) {
      break;
    }
  }

  // Layer 1 & 2: Delimiter Hardening & Malformed Brace Repair
  if (stripUnresolved) {
    // Repair unclosed {{var_name without closing }}
    working = working.replace(/\{\{\s*([a-zA-Z0-9_\.\-]+)(?:\s*\|\s*([^}\n]+))?(?=[,\s\.\?!]|$)/g, (_, rawKey: string, fb?: string) => {
      const key = rawKey.trim().toLowerCase();
      const checkKey = key.startsWith("lead.") ? key.slice(5) : key;
      const val = lookup[checkKey] || lookup[key];
      if (val && val.trim().length > 0) return val;
      if (fb) return cleanEnrichmentValue(fb);
      if (checkKey in STANDARD_ATTRIBUTE_FALLBACKS) return STANDARD_ATTRIBUTE_FALLBACKS[checkKey];
      return "";
    });

    // Strip stray double curly braces or unresolved variable leftovers
    working = working.replace(/\{\{[^}]*\}\}/g, "");
    working = working.replace(/\{\{/g, "").replace(/\}\}/g, "");

    // Repair unclosed single-brace spintax if pipes were present
    const unclosedPattern = /\{([^{}\n]*\|[^{}\n]*)/g;
    if (unclosedPattern.test(working)) {
      working = working.replace(unclosedPattern, (_, group: string) => {
        return resolveUnclosedSpintaxMatch(group, rng);
      });
    }

    // Strip stray orphan closing braces
    working = working.replace(/(?<!\{)\}(?!\})/g, "");
  }

  // Layer 2 Human Paranoia: Typographical horizontal-whitespace hygiene (preserving intentional newlines)
  working = working.replace(/[ \t]+/g, " ");
  working = working.replace(/[ \t]+([,.\?!;:])/g, "$1");
  working = working.replace(/([(\[{])[ \t]+/g, "$1");
  working = working.replace(/[ \t]+([)\]}])/g, "$1");
  working = working.replace(/\n{3,}/g, "\n\n").trim();

  // Layer 2: Safe Copy Fallback — prevent sending empty outreach if original was non-empty
  if (stripUnresolved && !working && template.trim().length > 0) {
    working = "Hi there, reaching out to connect.";
  }

  return { resolved: working, totalCombos };
}

/**
 * Convenience alias matching existing EINodeConfigPanel signature.
 */
export function resolveVariables(
  template: string,
  persona: Record<string, unknown>
): string {
  return resolveSpintaxAndVariables(template, persona, 0).resolved;
}
