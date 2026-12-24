/**
 * waitlistApi.ts
 * ==============
 * Waitlist client transport (fail-closed — zero silent localStorage fake-success).
 *
 * Layer 0: FastAPI Backend (/api/waitlist) when fullstack server is available.
 * Layer 1: Narrow SECURITY DEFINER Supabase RPC (submit_waitlist_entry) when hosted
 *          statically on GitHub Pages (public.waitlist remains locked to service_role).
 *
 * If neither layer succeeds, throws a clear error so the UI never fakes a reservation
 * or silently drops a lead.
 */

import { supabase, isSupabaseConfigured } from "./supabase"

const FREE_EMAIL_DOMAINS = new Set([
  'gmail.com', 'googlemail.com', 'yahoo.com', 'yahoo.co.uk', 'yahoo.co.in',
  'hotmail.com', 'hotmail.co.uk', 'outlook.com', 'live.com', 'msn.com',
  'icloud.com', 'me.com', 'mac.com', 'proton.me', 'protonmail.com',
  'mail.com', 'aol.com', 'zoho.com', 'yandex.com', 'gmx.com', 'gmx.net',
  'fastmail.com', 'tutanota.com', 'inbox.com'
])

// Common multi-part public suffixes so user@acme.co.uk -> "Acme", not "Co"
const MULTI_PART_TLDS = new Set([
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk',
  'com.au', 'net.au', 'org.au', 'co.nz', 'co.in', 'net.in', 'org.in',
  'co.jp', 'co.kr', 'co.za', 'com.br', 'com.mx', 'com.sg', 'com.hk',
  'com.cn', 'com.tw', 'co.id', 'co.il', 'com.tr', 'com.ar'
])

export function isBusinessEmail(email: string): boolean {
  const parts = email.trim().toLowerCase().split('@')
  if (parts.length !== 2 || !parts[1]) return false
  return !FREE_EMAIL_DOMAINS.has(parts[1])
}

export function extractCompanyFromEmail(email: string): string | null {
  const parts = email.trim().toLowerCase().split('@')
  if (parts.length !== 2 || !parts[1]) return null
  const domain = parts[1]
  if (FREE_EMAIL_DOMAINS.has(domain)) return null

  const domainParts = domain.split('.').filter(Boolean)
  if (domainParts.length < 2) return null

  const lastTwo = domainParts.slice(-2).join('.')
  const baseIdx = MULTI_PART_TLDS.has(lastTwo) && domainParts.length >= 3
    ? domainParts.length - 3
    : domainParts.length - 2
  const base = domainParts[baseIdx]
  if (!base || base.length <= 1) return null
  return base.charAt(0).toUpperCase() + base.slice(1)
}

export interface WaitlistPayload {
  email: string
  full_name: string
  first_name?: string
  last_name?: string
  company?: string
  role?: string
  linkedin_url?: string
  team_size?: string
  monthly_outbound_volume?: string
  primary_channel?: string
  referred_by_code?: string
  utm_source?: string
  utm_medium?: string
  utm_campaign?: string
  hp_website_security?: string
}

export interface WaitlistDiscount {
  code: string
  percent: number
  duration_months: number
  duration_label: string
  description: string
}

export interface WaitlistEntry {
  id?: string
  status?: string
  message?: string
  email: string
  full_name: string
  first_name?: string
  last_name?: string
  company?: string
  role?: string
  linkedin_url?: string
  is_business_customer?: boolean
  position: number
  referral_code: string
  referrals_count: number
  priority_score: number
  discount?: WaitlistDiscount
  is_new?: boolean
}

const DEFAULT_DISCOUNT: WaitlistDiscount = {
  code: "EARLY30",
  percent: 30,
  duration_months: 12,
  duration_label: "Entire 1st Year (12 Months)",
  description: "30% off all monthly and annual plans for your first 12 months.",
}

export async function submitWaitlistSignup(payload: WaitlistPayload): Promise<WaitlistEntry> {
  // Bot honeypot pass-through
  if (payload.hp_website_security && payload.hp_website_security.trim()) {
    return {
      status: "success",
      email: payload.email,
      full_name: payload.full_name,
      position: 0,
      referral_code: "ELE-B0TTRAP",
      referrals_count: 0,
      priority_score: 0,
      discount: DEFAULT_DISCOUNT,
      is_new: true,
    }
  }

  const cleanEmail = payload.email.trim().toLowerCase()
  const cleanName = payload.full_name.trim()
  const inferredCompany = payload.company?.trim() || extractCompanyFromEmail(cleanEmail) || undefined
  const cleanRefBy = payload.referred_by_code?.trim().toUpperCase() || undefined
  const normalizedPayload: WaitlistPayload = {
    ...payload,
    email: cleanEmail,
    full_name: cleanName,
    company: inferredCompany,
    referred_by_code: cleanRefBy,
  }

  // Layer 0: FastAPI backend when available (local dev / fullstack hosting)
  let backendValidationError: Error | null = null
  try {
    const res = await fetch("/api/waitlist", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(normalizedPayload),
    })
    const ct = res.headers.get("content-type") || ""
    if (res.ok && ct.includes("application/json")) {
      return await res.json()
    }
    // Always surface real validation/rate-limit errors from backend instead of swallowing them
    if ((res.status === 400 || res.status === 422 || res.status === 429) && ct.includes("application/json")) {
      const errData = await res.json().catch(() => ({}))
      const detail = typeof errData?.detail === "string"
        ? errData.detail
        : Array.isArray(errData?.detail)
          ? errData.detail.map((d: any) => d?.msg).filter(Boolean).join(", ")
          : ""
      backendValidationError = new Error(
        detail || (res.status === 429 ? "Too many requests. Please wait a moment and try again." : "Please check your details and try again.")
      )
    }
    // 404 / 502 / 503 -> static hosting without Python backend -> fall through to Layer 1 RPC
  } catch {
    // Network unreachable -> fall through to Layer 1 RPC
  }

  if (backendValidationError) {
    throw backendValidationError
  }

  // Layer 1: Secure SECURITY DEFINER Supabase RPC (keeps public.waitlist table closed to anon)
  if (!isSupabaseConfigured) {
    throw new Error("Waitlist service is temporarily unavailable. Please try again shortly.")
  }

  const { data, error } = await supabase.rpc("submit_waitlist_entry", {
    p_email: cleanEmail,
    p_full_name: cleanName,
    p_company: inferredCompany || null,
    p_role: payload.role?.trim() || null,
    p_linkedin_url: payload.linkedin_url?.trim() || null,
    p_team_size: payload.team_size?.trim() || null,
    p_monthly_outbound_volume: payload.monthly_outbound_volume?.trim() || null,
    p_primary_channel: payload.primary_channel?.trim() || null,
    p_referred_by_code: cleanRefBy || null,
    p_utm_source: payload.utm_source?.trim() || "website",
    p_utm_medium: payload.utm_medium?.trim() || null,
    p_utm_campaign: payload.utm_campaign?.trim() || null,
  })

  if (error || !data || typeof data !== "object") {
    const rpcMsg = error?.message || ""
    if (error?.code === "22023") {
      throw new Error(rpcMsg || "Please enter a valid name and email address.")
    }
    throw new Error("Could not save your spot right now. Please try again in a moment.")
  }

  const row = data as Record<string, any>
  return {
    status: String(row.status || "success"),
    message: typeof row.message === "string" ? row.message : undefined,
    email: String(row.email || cleanEmail),
    full_name: String(row.full_name || cleanName),
    first_name: payload.first_name,
    last_name: payload.last_name,
    company: typeof row.company === "string" ? row.company : inferredCompany,
    is_business_customer: Boolean(row.is_business_customer),
    position: Number(row.position || 0),
    referral_code: String(row.referral_code || ""),
    referrals_count: Number(row.referrals_count || 0),
    priority_score: Number(row.priority_score || 0),
    discount: row.discount && typeof row.discount === "object"
      ? (row.discount as WaitlistDiscount)
      : DEFAULT_DISCOUNT,
    is_new: Boolean(row.is_new),
  }
}

export async function lookupWaitlistStatus(identifier: string): Promise<WaitlistEntry | null> {
  const cleanId = identifier.trim()
  if (!cleanId) return null

  try {
    const res = await fetch(`/api/waitlist/status?q=${encodeURIComponent(cleanId)}`)
    const ct = res.headers.get("content-type") || ""
    if (res.ok && ct.includes("application/json")) {
      return await res.json()
    }
  } catch {
    // Public status table reads are intentionally disabled on static hosting to protect PII
  }
  return null
}

export async function fetchWaitlistStats(): Promise<number> {
  try {
    const res = await fetch("/api/waitlist/stats")
    if (res.ok) {
      const ct = res.headers.get("content-type") || ""
      if (ct.includes("application/json")) {
        const data = await res.json()
        if (data?.total_waitlist_count) return data.total_waitlist_count
      }
    }
  } catch {}
  return 0
}
