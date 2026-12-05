import { describe, expect, test } from "bun:test"
import { readFileSync } from "fs"
import { join } from "path"
import { sanitizeCsvCell, buildSafeCsv } from "../../lib/csvSanitize"
import { leadKeys } from "./leadKeys"

const ROOT = join(import.meta.dir, "../../../..")

describe("Leads Audit Hardening Regression Tests", () => {
  test("csvSanitize neutralizes formula triggers after leading whitespace and tabs/CR", () => {
    expect(sanitizeCsvCell("=CMD()")).toBe("\"'=CMD()\"")
    expect(sanitizeCsvCell("  +SUM(1,2)")).toBe("\"'  +SUM(1,2)\"")
    expect(sanitizeCsvCell("\t=1+1")).toBe("\"'\t=1+1\"")
    expect(sanitizeCsvCell("\r@evil")).toBe("\"'\r@evil\"")
    expect(sanitizeCsvCell(" \v\f-123")).toBe("\"' \v\f-123\"")
    expect(sanitizeCsvCell("Jane Doe")).toBe("\"Jane Doe\"")
    const csv = buildSafeCsv(["Name", "Title"], [["=HACK", "VP"]])
    expect(csv).toBe("\"Name\",\"Title\"\n\"'=HACK\",\"VP\"")
  })

  test("leadKeys.lists includes workspace_id and limit=200", () => {
    expect(leadKeys.lists("ws-123")).toBe("/api/elein/leads/lists?workspace_id=ws-123&limit=200")
    expect(leadKeys.lists(null)).toBe("/api/elein/leads/lists?limit=200")
  })

  test("LeadFilters debounce clear race is prevented", () => {
    const src = readFileSync(join(ROOT, "core/frontend/components/leads/LeadFilters.tsx"), "utf8")
    expect(src).toContain("lastEmittedSearchRef")
    expect(src).toContain("[debouncedSearch, setSearch]")
    expect(src).not.toContain("[debouncedSearch, search, setSearch]")
  })

  test("ListLeadsDrawer uses scoped /api/leads/lists/:id/export and checks res.ok on delete", () => {
    const src = readFileSync(join(ROOT, "core/frontend/components/leads/ListLeadsDrawer.tsx"), "utf8")
    expect(src).toContain("/api/leads/lists/${list.id}/export")
    expect(src).not.toContain("/api/elein/leads/export")
    expect(src).toContain("if (!res.ok)")
    expect(src).toContain("useModalFocusTrap")
    expect(src).toContain("search.trim().length > 0 || debouncedSearch.trim().length > 0")
  })

  test("EleInLeads checks error statuses before completed toast and resets filters on workspace switch", () => {
    const src = readFileSync(join(ROOT, "leads/frontend/EleInLeads.tsx"), "utf8")
    expect(src).toContain("'session_expired', 'throttled', 'daily_limit'")
    expect(src).toContain("setListTypeFilter(\"all\")")
    expect(src).toContain("setCampaignFilter(\"all\")")
    expect(src).toContain("metadata?.tags")
  })

  test("DynamicSegmentationStudioModal resets state for static lists and supports multi-select in/not_in", () => {
    const src = readFileSync(join(ROOT, "core/frontend/components/leads/DynamicSegmentationStudioModal.tsx"), "utf8")
    expect(src).toContain("setTargetCampaignId('')")
    expect(src).toContain("setAutoEnrollEnabled(false)")
    expect(src).toContain("cond.operator === 'in' || cond.operator === 'not_in'")
    expect(src).toContain("useModalFocusTrap")
  })

  test("WaterfallEnrichmentStudioModal gates SWR fetches on canWaterfallEnrichment and avoids hardcoded demo leads", () => {
    const src = readFileSync(join(ROOT, "core/frontend/components/campaigns/WaterfallEnrichmentStudioModal.tsx"), "utf8")
    expect(src).toContain("canWaterfallEnrichment")
    expect(src).toContain("stopped_early")
    expect(src).toContain("mutateTelemetry()")
    expect(src).not.toContain("Guillermo Rauch")
    expect(src).not.toContain("vercel.com")
  })
})
