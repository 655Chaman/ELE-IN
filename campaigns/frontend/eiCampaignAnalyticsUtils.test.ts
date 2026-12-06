/**
 * eiCampaignAnalyticsUtils.test.ts - Unit Tests for Fleet Analytics & Reconciliation Engine
 *
 * Rigorously verified under the Three-Layer Logic Architecture (Paranoia Framework).
 */

import { describe, it, expect } from "bun:test"
import {
  coerceNumeric,
  safeRatio,
  extractUniqueSenderIdentifiers,
  reconcileCampaignMetrics,
  calculateFleetAnalyticsRollup,
  formatSenderCountSummary,
} from "./eiCampaignAnalyticsUtils"
import type { Campaign } from "./EleInCampaigns"

describe("Campaign Fleet Analytics & Reconciliation Paranoia Architecture", () => {
  // =========================================================================
  // Layer 0: Foundational Layer (Mathematical Truth & Simpson's Paradox)
  // =========================================================================
  describe("Layer 0: Foundational Mathematical Integrity", () => {
    it("eliminates Simpson's Paradox by volume-weighting fleet reply rates", () => {
      // Campaign A: 10 connected, 9 replies (90% reply rate)
      // Campaign B: 100 connected, 10 replies (10% reply rate)
      // Unweighted average: (90 + 10) / 2 = 50% (Simpson's Paradox Fallacy)
      // True weighted rate: (9 + 10) / (10 + 100) = 19 / 110 = 17.27% -> 17.3%
      const campaigns: Campaign[] = [
        { id: "c1", name: "Camp A", status: "ACTIVE", accepted: 10, replies: 9 },
        { id: "c2", name: "Camp B", status: "ACTIVE", accepted: 100, replies: 10 }
      ]

      const rollup = calculateFleetAnalyticsRollup(campaigns)

      expect(rollup.totalConnected).toBe(110)
      expect(rollup.totalReplied).toBe(19)
      expect(rollup.fleetReplyRate).toBe(17.3) // NOT 50.0%
    })

    it("accurately reconciles the demo campaign fleet with zero discrepancy", () => {
      // Demo fleet numbers from audit:
      // Row 1: Enrolled 420, Connected 72, Replied 24, Booked 13
      // Row 2: Enrolled 185, Connected 41, Replied 12, Booked 9
      // Row 3: Enrolled 650, Connected 130, Replied 45, Booked 19
      const demoFleet: any[] = [
        {
          id: "demo-1",
          name: "Tier-1 SaaS",
          status: "ACTIVE",
          leads_total: 420,
          leads_running: 68,
          leads_pending: 280,
          leads_completed: 72,
          accepted: 72,
          replies: 24,
          booked: 13,
          conversion_rate: 0.184,
          senders: [{ id: "s1", name: "Alex" }, { id: "s2", name: "Sarah" }]
        },
        {
          id: "demo-2",
          name: "YC W24",
          status: "ACTIVE",
          leads_total: 185,
          leads_running: 34,
          leads_pending: 110,
          leads_completed: 41,
          accepted: 41,
          replies: 12,
          booked: 9,
          conversion_rate: 0.210,
          senders: [{ id: "s1", name: "Alex" }]
        },
        {
          id: "demo-3",
          name: "Enterprise RevOps",
          status: "PAUSED",
          leads_total: 650,
          leads_running: 0,
          leads_pending: 520,
          leads_completed: 130,
          accepted: 130,
          replies: 45,
          booked: 19,
          conversion_rate: 0.148,
          senders: [{ id: "s2", name: "Sarah" }]
        }
      ]

      const rollup = calculateFleetAnalyticsRollup(demoFleet)

      // Totals check
      expect(rollup.totalEnrolled).toBe(1255)
      expect(rollup.totalConnected).toBe(243)
      expect(rollup.totalRunning).toBe(102)
      expect(rollup.totalPending).toBe(910)
      expect(rollup.totalReplied).toBe(81)
      expect(rollup.totalBooked).toBe(41)

      // Rates check
      // True fleet reply rate: 81 / 243 = 33.333% -> 33.3% (NOT 18.1%!)
      expect(rollup.fleetReplyRate).toBe(33.3)
      // True fleet acceptance rate: 243 / 1255 = 19.36% -> 19.4%
      expect(rollup.fleetAcceptanceRate).toBe(19.4)
      // True fleet booking rate: 41 / 243 = 16.87% -> 16.9%
      expect(rollup.fleetBookingRate).toBe(16.9)
      // Unique senders: s1, s2 = 2
      expect(rollup.uniqueSenderCount).toBe(2)
      expect(rollup.activeWithZeroSenders).toBe(0)
    })

    it("prefers live scorecardMap numbers when available over stale campaign row properties", () => {
      const campaign: Campaign = {
        id: "c-live",
        name: "Live Campaign",
        status: "ACTIVE",
        leads_total: 100,
        leads_completed: 20,
        replies: 5
      }

      const scorecard = {
        enrolled: 150,
        connected: 50,
        replied: 25,
        booked: 10,
        acceptance_rate: 33.3,
        reply_rate: 50.0
      }

      const metrics = reconcileCampaignMetrics(campaign, scorecard)

      expect(metrics.enrolled).toBe(150)
      expect(metrics.connected).toBe(50)
      expect(metrics.replied).toBe(25)
      expect(metrics.booked).toBe(10)
      expect(metrics.acceptanceRate).toBe(33.3)
      expect(metrics.replyRate).toBe(50.0)
    })
  })

  // =========================================================================
  // Layer 1: Environmental Failure Analysis (Edge Cases, 0 Division, Inversion)
  // =========================================================================
  describe("Layer 1: Environmental Failure Resilience", () => {
    it("safely handles division by zero on fresh zero-state campaigns", () => {
      expect(safeRatio(0, 0)).toBe(0)
      expect(safeRatio(10, 0)).toBe(0) // Fails closed to fallback instead of fabricating 100%
      expect(safeRatio(0, 100)).toBe(0)
    })

    it("handles asynchronous webhook reply inversion where replies exceed completed leads", () => {
      // Due to event ordering, 5 replies arrived while completed count was still 2
      const ratio = safeRatio(5, 2, 0, true)
      expect(ratio).toBe(100) // Capped at 100% to avoid displaying 250%
    })

    it("coerces malformed, null, undefined, and NaN inputs to 0", () => {
      expect(coerceNumeric(null)).toBe(0)
      expect(coerceNumeric(undefined)).toBe(0)
      expect(coerceNumeric("invalid")).toBe(0)
      expect(coerceNumeric(NaN)).toBe(0)
      expect(coerceNumeric(-5)).toBe(0)
      expect(coerceNumeric("42")).toBe(42)
    })

    it("deduplicates sender identifiers across strings, IDs, account_ids, and objects", () => {
      const senders = [
        "sender_id_1",
        { id: "sender_id_1", name: "Duplicate Alex" },
        { account_id: "acc_99", name: "Sarah" },
        { name: "John Doe" },
        null,
        "",
        undefined
      ]

      const unique = extractUniqueSenderIdentifiers(senders)
      expect(unique.size).toBe(3)
      expect(unique.has("sender_id_1")).toBe(true)
      expect(unique.has("acc_99")).toBe(true)
      expect(unique.has("John Doe")).toBe(true)
    })
  })

  // =========================================================================
  // Layer 2: Human Paranoia (Format Semantics & Visual Clarity)
  // =========================================================================
  describe("Layer 2: Human Paranoia & Clarity", () => {
    it("flags active campaigns with 0 senders to prevent un-executed campaign panics", () => {
      const campaigns: Campaign[] = [
        { id: "c1", name: "Active No Senders", status: "ACTIVE", senders: [] },
        { id: "c2", name: "Draft No Senders", status: "DRAFT", senders: [] },
        { id: "c3", name: "Active Has Senders", status: "ACTIVE", senders: ["s1"] }
      ]

      const rollup = calculateFleetAnalyticsRollup(campaigns)
      expect(rollup.activeWithZeroSenders).toBe(1)
    })

    it("formats sender summary copy accurately for 0, 1, and N senders", () => {
      expect(formatSenderCountSummary(0)).toBe("No senders linked")
      expect(formatSenderCountSummary(1)).toBe("1 account active")
      expect(formatSenderCountSummary(5)).toBe("5 accounts active")
    })
  })
})
