/**
 * eiCampaignAnalyticsUtils.ts - Campaign Fleet Analytics & Metric Reconciliation Engine
 *
 * Implemented under the Sovereign Paranoia Architecture (Three-Layer Logic Architecture):
 * - Layer 0 (Foundational): Volume-weighted fleet aggregations eliminating Simpson's Paradox.
 *   Strict 1:1 mathematical reconciliation between the top summary ribbon and table rows.
 * - Layer 1 (Environmental): Zero-division guards, asynchronous webhook inversion defenses
 *   (replied > connected), IEEE-754 precision capping, and defensive sender identity deduplication.
 * - Layer 2 (Human Paranoia): Transparent formula semantics (Reply Rate vs Booking Rate),
 *   resilience to corrupted API payloads, and fail-closed zero-sender warning detections.
 */

import type { Campaign } from "./EleInCampaigns"

export interface ReconciledCampaignMetrics {
  enrolled: number
  connected: number
  running: number
  pending: number
  replied: number
  booked: number
  acceptanceRate: number // 0 - 100
  replyRate: number      // 0 - 100
  bookingRate: number    // 0 - 100
}

export interface FleetAnalyticsRollup {
  totalEnrolled: number
  totalConnected: number
  totalRunning: number
  totalPending: number
  totalReplied: number
  totalBooked: number
  fleetAcceptanceRate: number // Volume-weighted percentage
  fleetReplyRate: number      // Volume-weighted percentage
  fleetBookingRate: number    // Volume-weighted percentage
  uniqueSenderCount: number
  activeWithZeroSenders: number
}

/**
 * Layer 1 Environmental Guard: Safely coerces arbitrary values to finite non-negative numbers.
 */
export function coerceNumeric(val: unknown, fallback = 0): number {
  if (val === null || val === undefined) return fallback
  const n = Number(val)
  if (isNaN(n) || !isFinite(n) || n < 0) return fallback
  return n
}

/**
 * Layer 1 Environmental Guard: Defensive ratio calculation with zero-division
 * protection and asynchronous event inversion defense (numerator > denominator).
 */
export function safeRatio(
  numerator: number,
  denominator: number,
  fallback = 0,
  capAt100 = true
): number {
  const num = coerceNumeric(numerator)
  const den = coerceNumeric(denominator)

  if (den <= 0) {
    // Zero-division fails closed to fallback (never 100%)
    return fallback
  }

  let ratio = (num / den) * 100
  if (capAt100 && ratio > 100) {
    ratio = 100
  }

  // Deterministic 1-decimal IEEE-754 rounding
  return Math.round((ratio + Number.EPSILON) * 10) / 10
}

/**
 * Layer 0 & 1: Extracts and deduplicates sender identities from arbitrary formats
 * (string IDs, account_id objects, name strings, or mixed arrays).
 */
export function extractUniqueSenderIdentifiers(senders: unknown): Set<string> {
  const uniqueKeys = new Set<string>()
  if (!Array.isArray(senders)) return uniqueKeys

  for (const s of senders) {
    if (!s) continue
    if (typeof s === "string") {
      const trimmed = s.trim()
      if (trimmed) uniqueKeys.add(trimmed)
    } else if (typeof s === "object") {
      const obj = s as Record<string, unknown>
      const key = (obj.id || obj.account_id || obj.name || obj.email)
      if (key && typeof key === "string") {
        const trimmed = key.trim()
        if (trimmed) uniqueKeys.add(trimmed)
      }
    }
  }

  return uniqueKeys
}

/**
 * Layer 0: Reconciles a single campaign's metrics by merging the live scorecardMap
 * with the base campaign record to ensure identical telemetry across table and summary cards.
 */
export function reconcileCampaignMetrics(
  campaign: Campaign,
  scorecardData?: Record<string, unknown>
): ReconciledCampaignMetrics {
  const sc = scorecardData || {}

  const liveEnrolled = coerceNumeric(campaign.leads_total ?? 0)
  const scEnrolled = coerceNumeric(sc.enrolled)
  const enrolled = sc.enrolled !== undefined && sc.enrolled !== null
    ? Math.max(scEnrolled, liveEnrolled)
    : liveEnrolled
  // Do NOT conflate sequence completions (leads_completed) with LinkedIn connection acceptances
  const liveConnected = coerceNumeric(campaign.accepted ?? 0)
  const connected = sc.connected !== undefined && sc.connected !== null
    ? Math.max(coerceNumeric(sc.connected), liveConnected)
    : liveConnected
  const running = coerceNumeric(campaign.leads_running ?? 0)
  const pending = coerceNumeric(campaign.leads_pending ?? 0)
  const liveReplied = coerceNumeric(campaign.replies ?? 0)
  const replied = sc.replied !== undefined && sc.replied !== null
    ? Math.max(coerceNumeric(sc.replied), liveReplied)
    : liveReplied

  // Only report real bookings from live scorecard/campaign fields; never extrapolate from completion conversion_rate
  const liveBooked = coerceNumeric(campaign.booked ?? 0)
  const booked = sc.booked !== undefined && sc.booked !== null
    ? Math.max(coerceNumeric(sc.booked), liveBooked)
    : liveBooked

  const capPct = (val: unknown): number => Math.min(100, coerceNumeric(val))

  const acceptanceRate = sc.acceptance_rate !== undefined && sc.acceptance_rate !== null && coerceNumeric(sc.acceptance_rate) > 0
    ? capPct(sc.acceptance_rate)
    : safeRatio(connected, enrolled)

  const replyDenom = connected > 0 ? connected : enrolled

  const replyRate = sc.reply_rate !== undefined && sc.reply_rate !== null && coerceNumeric(sc.reply_rate) > 0
    ? capPct(sc.reply_rate)
    : safeRatio(replied, replyDenom)

  const bookingRate = safeRatio(booked, replyDenom)

  return {
    enrolled,
    connected,
    running,
    pending,
    replied,
    booked,
    acceptanceRate,
    replyRate,
    bookingRate
  }
}

/**
 * Layer 0 & 2: Calculates true volume-weighted fleet rollups.
 * Eliminates Simpson's Paradox by dividing summed totals rather than averaging rates.
 */
export function calculateFleetAnalyticsRollup(
  campaigns: Campaign[],
  scorecardMap?: Map<string, Record<string, unknown>>
): FleetAnalyticsRollup {
  let totalEnrolled = 0
  let totalConnected = 0
  let totalRunning = 0
  let totalPending = 0
  let totalReplied = 0
  let totalBooked = 0
  let totalReplyDenominator = 0
  let activeWithZeroSenders = 0
  const allUniqueSenders = new Set<string>()

  for (const c of campaigns) {
    const sc = scorecardMap ? scorecardMap.get(c.id) : undefined
    const m = reconcileCampaignMetrics(c, sc)

    totalEnrolled += m.enrolled
    totalConnected += m.connected
    totalRunning += m.running
    totalPending += m.pending
    totalReplied += m.replied
    totalBooked += m.booked
    totalReplyDenominator += m.connected > 0 ? m.connected : m.enrolled

    // Sender accounting
    const senders = extractUniqueSenderIdentifiers(c.senders)
    for (const s of senders) {
      allUniqueSenders.add(s)
    }

    if (c.status === "ACTIVE" && senders.size === 0) {
      activeWithZeroSenders++
    }
  }

  // Volume-weighted rate calculation (Eliminates Simpson's Paradox)
  const fleetAcceptanceRate = safeRatio(totalConnected, totalEnrolled)
  const fleetReplyRate = safeRatio(totalReplied, totalReplyDenominator)
  const fleetBookingRate = safeRatio(totalBooked, totalReplyDenominator)

  return {
    totalEnrolled,
    totalConnected,
    totalRunning,
    totalPending,
    totalReplied,
    totalBooked,
    fleetAcceptanceRate,
    fleetReplyRate,
    fleetBookingRate,
    uniqueSenderCount: allUniqueSenders.size,
    activeWithZeroSenders
  }
}

/**
 * Human-friendly grammatical pluralization for sender summary copy.
 */
export function formatSenderCountSummary(count: number): string {
  if (count === 0) return "No senders linked"
  if (count === 1) return "1 account active"
  return `${count} accounts active`
}
