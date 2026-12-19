import { describe, it, expect } from "bun:test"
import { calculateFleetAnalyticsRollup, reconcileCampaignMetrics } from "./eiCampaignAnalyticsUtils"
import { partitionBatchTargets } from "./eiCampaignBatchUtils"
import type { Campaign } from "./EleInCampaigns"

describe("Sovereign Paranoia Campaign Audit Regressions", () => {
  it("preserves live leads_total and outcomes when masterViewStats rollup returns 0 for unrolled window", () => {
    const campaign: Campaign = {
      id: "camp-new-1",
      name: "Unrolled Launch",
      status: "ACTIVE",
      leads_total: 42,
      leads_running: 42,
      leads_pending: 0,
      accepted: 8,
      replies: 3,
      booked: 1,
    }
    const emptyScorecard = {
      id: "camp-new-1",
      enrolled: 0,
      connected: 0,
      replied: 0,
      booked: 0,
      acceptance_rate: 0,
      reply_rate: 0,
    }

    const reconciled = reconcileCampaignMetrics(campaign, emptyScorecard)
    expect(reconciled.enrolled).toBe(42)
    expect(reconciled.connected).toBe(8)
    expect(reconciled.replied).toBe(3)
    expect(reconciled.booked).toBe(1)
    expect(reconciled.acceptanceRate).toBe(19)
    expect(reconciled.replyRate).toBe(37.5)
  })

  it("partitionBatchTargets skips COMPLETED campaigns on resume and respects senders_count fallback", () => {
    const res = partitionBatchTargets(
      [
        { id: "c-completed", name: "Done", status: "COMPLETED", leadsTotal: 10, senders: [{ id: "s1" }] },
        { id: "c-fast-paused", name: "Fast Paused", status: "PAUSED", leadsTotal: 5, senders_count: 2 } as any,
        { id: "c-nosender", name: "No Sender", status: "PAUSED", leadsTotal: 5, senders_count: 0 } as any,
      ],
      "resume"
    )

    expect(res.validTargets.map(t => t.id)).toEqual(["c-fast-paused"])
    expect(res.skippedTargets.map(s => [s.target.id, s.reason])).toEqual([
      ["c-completed", "Already completed"],
      ["c-nosender", "0 senders assigned"],
    ])
  })

  it("uses enrolled as denominator for replyRate and bookingRate on email-only / 0-connected campaigns", () => {
    const emailOnlyCampaign: Campaign = {
      id: "camp-email-1",
      name: "Cold Email Sequence",
      status: "ACTIVE",
      leads_total: 200,
      leads_running: 180,
      leads_pending: 20,
      accepted: 0,
      replies: 24,
      booked: 6,
    }

    const reconciled = reconcileCampaignMetrics(emailOnlyCampaign)
    expect(reconciled.connected).toBe(0)
    expect(reconciled.replyRate).toBe(12)
    expect(reconciled.bookingRate).toBe(3)

    const rollup = calculateFleetAnalyticsRollup([emailOnlyCampaign])
    expect(rollup.fleetReplyRate).toBe(12)
    expect(rollup.fleetBookingRate).toBe(3)

    // Mixed fleet: 1 LinkedIn (100 enrolled, 50 connected, 10 replies) + 1 Email (100 enrolled, 0 connected, 10 replies)
    const linkedinCampaign: Campaign = {
      id: "camp-li-1",
      name: "LinkedIn Sequence",
      status: "ACTIVE",
      leads_total: 100,
      leads_running: 50,
      leads_pending: 0,
      accepted: 50,
      replies: 10,
      booked: 2,
    }
    const mixedRollup = calculateFleetAnalyticsRollup([linkedinCampaign, emailOnlyCampaign])
    // 34 replies across 50 connected + 200 email-enrolled = 34 / 250 = 13.6%
    expect(mixedRollup.fleetReplyRate).toBe(13.6)
  })
})
