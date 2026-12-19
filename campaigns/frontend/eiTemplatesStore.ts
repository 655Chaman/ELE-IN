import { create } from "zustand"
import { persist } from "zustand/middleware"
import type { EITemplate } from "@/lib/eiTemplates"

export const MAX_SPINTAX_CHARS = 10000
export const MAX_SPINTAX_DEPTH = 5

/**
 * Three-Layer Paranoia Spintax & Template Validation (UI-15)
 * - Layer 0 (Foundational): Enforces character length <= 10,000 (aligned with eiCampaignSpintaxUtils & DM limits).
 * - Layer 1 (Environmental): Enforces spintax nesting depth <= 5 and checks for balanced braces to prevent backend ReDoS.
 * - Layer 2 (Human Paranoia): Provides clear error strings and safe template sanitization.
 */
export function validateSpintax(text: string): { valid: boolean; error?: string } {
  if (!text || typeof text !== "string") {
    return { valid: true }
  }

  if (text.length > MAX_SPINTAX_CHARS) {
    return {
      valid: false,
      error: `Template exceeds maximum length of ${MAX_SPINTAX_CHARS} characters (currently ${text.length}).`
    }
  }

  const stack: ("variable" | "spintax")[] = []
  let maxDepth = 0

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === "{") {
      if (i + 1 < text.length && text[i + 1] === "{") {
        stack.push("variable")
        i++ // Skip second brace for {{var}}
        continue
      }
      stack.push("spintax")
      const currentDepth = stack.filter(s => s === "spintax").length
      if (currentDepth > maxDepth) {
        maxDepth = currentDepth
      }
      if (currentDepth > MAX_SPINTAX_DEPTH) {
        return {
          valid: false,
          error: `Spintax nesting exceeds maximum allowed depth of ${MAX_SPINTAX_DEPTH} levels.`
        }
      }
    } else if (ch === "}") {
      // Check if top of stack is a variable and next char is also }
      if (stack.length > 0 && stack[stack.length - 1] === "variable" && i + 1 < text.length && text[i + 1] === "}") {
        stack.pop()
        i++ // Skip second brace for }}
        continue
      }
      if (stack.length === 0) {
        return {
          valid: false,
          error: "Unbalanced spintax: found closing '}' without matching opening '{'."
        }
      }
      const top = stack.pop()
      if (top !== "spintax") {
        return {
          valid: false,
          error: "Unbalanced spintax: mismatched braces."
        }
      }
    }
  }

  if (stack.length !== 0) {
    const unclosedType = stack[stack.length - 1]
    return {
      valid: false,
      error: unclosedType === "variable" 
        ? "Unbalanced spintax: found unclosed variable '{{'."
        : "Unbalanced spintax: found unclosed opening '{'."
    }
  }

  return { valid: true }
}

// Paranoia Layer 0 & 1 (FLAW-FE-20): Resiliently balance and repair braces rather than simply slicing
export function sanitizeSpintax(text: string): string {
  if (!text || typeof text !== "string") return ""
  // Reserve characters for trailing closing braces if truncation is needed
  const budget = MAX_SPINTAX_CHARS - 10
  const trimmed = text.length > MAX_SPINTAX_CHARS ? text.slice(0, budget) : text

  let result = ""
  const braceStack: ("double" | "single")[] = []
  let skippedLevels = 0

  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === "{" && i + 1 < trimmed.length && trimmed[i + 1] === "{") {
      braceStack.push("double")
      result += "{{"
      i++ // Skip second {
    } else if (trimmed[i] === "{") {
      const singleDepth = braceStack.filter(b => b === "single").length
      if (singleDepth >= MAX_SPINTAX_DEPTH) {
        skippedLevels++
        continue
      }
      braceStack.push("single")
      result += "{"
    } else if (trimmed[i] === "}" && i + 1 < trimmed.length && trimmed[i + 1] === "}") {
      const lastDouble = braceStack.lastIndexOf("double")
      if (lastDouble !== -1) {
        while (braceStack.length > lastDouble + 1) {
          const inner = braceStack.pop()
          if (inner === "single") result += "}"
        }
        braceStack.pop()
        result += "}}"
        i++ // Skip second }
      } else {
        // Stray }}, omit
        i++
      }
    } else if (trimmed[i] === "}") {
      if (skippedLevels > 0) {
        skippedLevels--
        continue
      }
      const lastSingle = braceStack.lastIndexOf("single")
      if (lastSingle !== -1) {
        while (braceStack.length > lastSingle + 1) {
          const inner = braceStack.pop()
          if (inner === "single") result += "}"
          else if (inner === "double") result += "}}"
        }
        braceStack.pop()
        result += "}"
      } else {
        // Stray single }, omit
      }
    } else {
      result += trimmed[i]
    }
  }

  // Gracefully close any trailing unclosed braces left by truncation
  while (braceStack.length > 0) {
    const unclosed = braceStack.pop()
    if (unclosed === "single") {
      result += "}"
    } else if (unclosed === "double") {
      result += "}}"
    }
  }

  return result
}

const TEMPLATE_COPY_KEYS = [
  "note",
  "message",
  "body",
  "body_a",
  "body_b",
  "body_c",
  "body_template",
  "subject",
  "subject_template",
  "script",
  "pitch",
  "prompt",
  "comment",
  "fallback",
  "fallback_message",
  "variant_b",
  "variant_c",
  "custom_persona",
  "share_comment",
  "invite_note",
]

function validateAndCleanTemplate(t: EITemplate & { workspaceId?: string }): EITemplate & { workspaceId?: string } {
  const sanitizedNodes = (t.nodes || []).map((node) => {
    const data = { ...(node.data || {}) }
    for (const key of TEMPLATE_COPY_KEYS) {
      if (typeof data[key] === "string") {
        if (data[key].length > MAX_SPINTAX_CHARS) {
          throw new Error(
            `Template field '${key}' exceeds maximum length of ${MAX_SPINTAX_CHARS} characters (got ${data[key].length}).`
          )
        }
        const res = validateSpintax(data[key])
        if (!res.valid) {
          throw new Error(res.error || `Invalid spintax syntax in '${key}'.`)
        }
      }
    }
    return { ...node, data }
  })
  return {
    ...t,
    nodes: sanitizedNodes,
  }
}

export type WorkspaceEITemplate = EITemplate & { workspaceId?: string }

interface TemplatesState {
  customTemplates: WorkspaceEITemplate[]
  addTemplate: (template: WorkspaceEITemplate, workspaceId?: string) => void
  updateTemplate: (id: string, patch: Partial<WorkspaceEITemplate>, workspaceId?: string) => void
  removeTemplate: (id: string, workspaceId?: string) => void
}

export const useTemplatesStore = create<TemplatesState>()(
  persist(
    (set) => ({
      customTemplates: [],
      addTemplate: (t, workspaceId) => {
        // Paranoia Layer 1 & 2 (UI-15): Validate template bounds & syntax without silently mutating user copy
        const cleanTemplate = validateAndCleanTemplate({
          ...t,
          workspaceId: workspaceId ?? t.workspaceId,
        })
        set((state) => ({
          customTemplates: [
            cleanTemplate,
            ...state.customTemplates.filter((existing) => existing.id !== cleanTemplate.id),
          ],
        }))
      },
      updateTemplate: (id, patch, workspaceId) => {
        set((state) => ({
          customTemplates: state.customTemplates.map((existing) => {
            if (existing.id !== id) return existing
            if (workspaceId && existing.workspaceId && existing.workspaceId !== workspaceId) {
              return existing
            }
            return validateAndCleanTemplate({
              ...existing,
              ...patch,
              id: existing.id,
              workspaceId: workspaceId ?? existing.workspaceId,
            })
          }),
        }))
      },
      removeTemplate: (id, workspaceId) =>
        set((state) => ({
          customTemplates: state.customTemplates.filter((t) => {
            if (t.id !== id) return true
            if (workspaceId && t.workspaceId && t.workspaceId !== workspaceId) return true
            return false
          }),
        })),
    }),
    {
      name: "elein-templates-storage",
    }
  )
)
