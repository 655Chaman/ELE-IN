import { supabase } from './supabase'

// Layer 2: Extend RequestInit to carry a private retry flag to prevent infinite refresh loops
interface AuthRequestInit extends RequestInit {
  _isRetry?: boolean
}

export interface PaywallClassification {
  type: 'tier' | 'credits'
  minTier?: string
  featureName?: string
  reason: string
}

let refreshPromise: Promise<string | null> | null = null
let lastAuthRedirectTime = 0
const rejectedWorkspaceIds = new Set<string>()
let supersededQueryWorkspaceId: string | null = null

const TIER_GATE_CODES = new Set([
  'FEATURE_TIER_GATED',
  'TIER_GATED',
  'PLAN_UPGRADE_REQUIRED',
  'TIER_UPGRADE_REQUIRED',
  'SUBSCRIPTION_REQUIRED',
])

const CREDIT_GATE_CODES = new Set([
  'INSUFFICIENT_CREDITS',
  'CREDIT_BALANCE_EXHAUSTED',
  'PAYMENT_REQUIRED',
])

// Word-boundary phrases avoid substring false positives like "prospect", "profile", "proxy", "protected", "provide", or "criteria".
const TIER_GATE_PHRASE_REGEX = /\b(feature_tier_gated|growth pro|pro tier|pro plan|pro or enterprise|enterprise tier|enterprise plan|enterprise only|enterprise infrastructure|agency tier|agency and enterprise|free tier (?:cannot|is limited)|(?:pro|growth|agency|enterprise) tier is limited|requires (?:a |an )?(?:active )?(?:pro|growth pro|enterprise|agency)(?: or enterprise| tier| plan| subscription)?|upgrade (?:your (?:plan|subscription)|to (?:unlock|growth|pro|enterprise|agency|run more|import|invite|define))|campaign limit reached|1 active campaign|(?:workspace lead|linkedin account|team seat|persona|webhook endpoint) limit reached)\b/i

const ENTERPRISE_PHRASE_REGEX = /\b(enterprise only|enterprise tier|enterprise plan|enterprise ip|enterprise infrastructure|sender pods?|canary|ghidra|soc2|cname|custom residential prox(?:y|ies)|dedicated custom prox(?:y|ies)|webhook endpoint limit|agency tier is limited|50 active campaigns?)\b/i

const CREDIT_PHRASE_REGEX = /\b(insufficient credits?|credit balance(?: exhausted)?|out of credits|no credits remaining|top up credits|workspace credit limit)\b/i

function extractRawErrorText(errData: unknown): string {
  if (!errData) return ''
  if (typeof errData === 'string') return errData
  if (typeof errData !== 'object') return ''
  const obj = errData as Record<string, any>
  const detail = obj.detail
  if (typeof detail === 'string') return detail
  if (Array.isArray(detail)) {
    return detail
      .map((item: any) => (typeof item === 'string' ? item : item?.msg || item?.message || ''))
      .filter(Boolean)
      .join('; ')
  }
  if (detail && typeof detail === 'object') {
    const nested = detail.message || detail.reason || detail.error_description || detail.error
    if (typeof nested === 'string') return nested
  }
  if (typeof obj.message === 'string') return obj.message
  if (typeof obj.reason === 'string') return obj.reason
  return ''
}

/**
 * Classifies 402/403 API payloads into structured paywall triggers without substring hijacks.
 */
export function classifyPaywallError(status: number, errData: unknown): PaywallClassification | null {
  if (status !== 402 && status !== 403) return null

  const obj = errData && typeof errData === 'object' ? (errData as Record<string, any>) : {}
  const detailObj = obj.detail && typeof obj.detail === 'object' && !Array.isArray(obj.detail)
    ? (obj.detail as Record<string, any>)
    : {}

  const rawCode = String(
    detailObj.error || detailObj.code || obj.error || obj.code || ''
  ).trim().toUpperCase()

  const explicitTierRaw = detailObj.required_tier || obj.required_tier
  const explicitTier = typeof explicitTierRaw === 'string' && explicitTierRaw.trim()
    ? explicitTierRaw.trim().toUpperCase()
    : ''

  const rawMsg = extractRawErrorText(errData).trim()
  const lowerMsg = rawMsg.toLowerCase()

  const isStructuredTier = TIER_GATE_CODES.has(rawCode) || Boolean(explicitTier)
  const isStructuredCredit = CREDIT_GATE_CODES.has(rawCode)
  const isPhraseTier = TIER_GATE_PHRASE_REGEX.test(lowerMsg)
  const isPhraseCredit = CREDIT_PHRASE_REGEX.test(lowerMsg)

  if (isStructuredTier || isPhraseTier) {
    const minTier = explicitTier || (ENTERPRISE_PHRASE_REGEX.test(lowerMsg) ? 'ENTERPRISE' : 'PRO')
    const featureName =
      detailObj.featureName ||
      detailObj.feature ||
      obj.featureName ||
      obj.feature ||
      (minTier === 'ENTERPRISE' ? 'Enterprise VIP Infrastructure' : 'Growth Pro Expansion')
    const reason =
      (typeof detailObj.message === 'string' && detailObj.message) ||
      (typeof obj.message === 'string' && obj.message) ||
      rawMsg ||
      `${minTier} Tier Upgrade Required`

    return {
      type: 'tier',
      minTier,
      featureName: String(featureName),
      reason: String(reason),
    }
  }

  if (isStructuredCredit || isPhraseCredit || status === 402) {
    return {
      type: 'credits',
      reason: rawMsg || 'Credit balance exhausted',
    }
  }

  return null
}

/**
 * Extracts a concise, user-safe error message from HTML proxy pages or JSON error payloads.
 */
export function extractApiErrorMessage(rawText: string, status: number): string {
  const trimmed = (rawText || '').trim()
  if (!trimmed) {
    return status >= 500
      ? `Server error (HTTP ${status}). Please try again shortly.`
      : `Request failed (HTTP ${status}).`
  }

  if (/<(!doctype|html|head|body|title)\b/i.test(trimmed)) {
    if (status === 502 || status === 503 || status === 504) {
      return `Backend service temporarily unavailable (HTTP ${status}). Please try again.`
    }
    if (status === 404) {
      return 'Requested endpoint or resource was not found (HTTP 404).'
    }
    return `Server returned an unexpected HTML response (HTTP ${status}).`
  }

  try {
    const parsed = JSON.parse(trimmed)
    const extracted = extractRawErrorText(parsed).trim()
    if (extracted) {
      return extracted.slice(0, 240)
    }
  } catch {
    // Plain text payload
  }

  const sanitized = trimmed.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
  return (sanitized || `Request failed (HTTP ${status}).`).slice(0, 240)
}

async function refreshToken(): Promise<string | null> {
  if (refreshPromise) return refreshPromise
  refreshPromise = supabase.auth.refreshSession()
    .then(({ data, error }) => {
      if (error) return null
      return data?.session?.access_token ?? null
    })
    .catch(() => null)
    .finally(() => { refreshPromise = null })
  return refreshPromise
}

// Layer 0 + Layer 1: Paranoia - Robust API Base URL normalization
const rawApiBase = (typeof import.meta !== 'undefined' && import.meta.env?.VITE_API_URL) ? String(import.meta.env.VITE_API_URL).trim() : ''
export const API_BASE = rawApiBase ? rawApiBase.replace(/\/+$/, '') : ''

// Global browser network connectivity listeners
if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    window.dispatchEvent(new CustomEvent('elein:network-status', { detail: { isOnline: true } }))
  })
  window.addEventListener('offline', () => {
    window.dispatchEvent(new CustomEvent('elein:network-status', { detail: { isOnline: false } }))
  })
}

export function markWorkspaceIdRejected(workspaceId: string): void {
  if (!workspaceId) return
  rejectedWorkspaceIds.add(workspaceId)
  clearActiveWorkspaceStorage()
}

const VALID_WORKSPACE_ID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$|^[a-zA-Z0-9_-]{3,64}$/

function isTrustedAuthOrigin(resolvedUrl: string): boolean {
  if (!resolvedUrl || resolvedUrl.startsWith('//')) {
    return false
  }
  try {
    const fallbackOrigin = typeof window !== 'undefined' ? window.location.origin : 'https://app.ele-in.com'
    const parsed = new URL(resolvedUrl, fallbackOrigin)
    if (typeof window !== 'undefined' && parsed.origin === window.location.origin) {
      return true
    }
    if (API_BASE) {
      const baseParsed = new URL(API_BASE, fallbackOrigin)
      return parsed.origin === baseParsed.origin
    }
    return parsed.origin === fallbackOrigin
  } catch {
    return false
  }
}

export function getActiveWorkspaceId(): string | null {
  if (typeof window === 'undefined') return null
  // 1. Explicit URL parameter (highest precedence, allows opening 3 browser tabs locally with ?workspace_id=...)
  try {
    const urlParams = new URLSearchParams(window.location.search)
    const queryWs = urlParams.get('workspace_id')?.trim()
    if (queryWs && VALID_WORKSPACE_ID_REGEX.test(queryWs) && !rejectedWorkspaceIds.has(queryWs)) {
      sessionStorage.setItem('elein_tab_workspace', queryWs)
      return queryWs
    }
  } catch (_) {}

  // 2. Tab-isolated sessionStorage
  try {
    const tabWs = sessionStorage.getItem('elein_tab_workspace')
    if (tabWs && !rejectedWorkspaceIds.has(tabWs)) return tabWs
  } catch (_) {}

  // 3. Fallback to origin-scoped localStorage
  try {
    const localWs = localStorage.getItem('elein_active_workspace')
    if (localWs && !rejectedWorkspaceIds.has(localWs)) return localWs
  } catch (_) {
    return null
  }
  return null
}

export function setActiveWorkspaceStorage(workspaceId: string) {
  if (typeof window === 'undefined') return
  try {
    sessionStorage.setItem('elein_tab_workspace', workspaceId)
    localStorage.setItem('elein_active_workspace', workspaceId)
    window.dispatchEvent(new Event('elein:workspace-changed'))
  } catch (_) {}
}

export function clearActiveWorkspaceStorage() {
  if (typeof window === 'undefined') return
  try {
    sessionStorage.removeItem('elein_tab_workspace')
    localStorage.removeItem('elein_active_workspace')
    window.dispatchEvent(new Event('elein:workspace-changed'))
  } catch (_) {}
}

let cachedAccessToken: string | null = null
let authListenerInitialized = false

function ensureAuthTokenCache() {
  if (authListenerInitialized || typeof window === 'undefined') return
  authListenerInitialized = true
  try {
    supabase.auth.onAuthStateChange((_event, session) => {
      cachedAccessToken = session?.access_token ?? null
    })
  } catch {
    // Ignore in non-browser environments
  }
}

export async function fetchWithAuth(path: string, options: AuthRequestInit = {}) {
  ensureAuthTokenCache()
  let accessToken = cachedAccessToken
  if (!accessToken) {
    const { data: { session } } = await supabase.auth.getSession()
    accessToken = session?.access_token ?? null
    cachedAccessToken = accessToken
  }
  // Layer 0 + 1 + 2: URL Normalization
  // If absolute URL (http:// or https://), use as-is
  // Otherwise, prepend API_BASE (if defined) ensuring clean slash separation
  const resolvedUrl = (path.startsWith('http://') || path.startsWith('https://'))
    ? path
    : `${API_BASE}${path.startsWith('/') ? path : `/${path}`}`

  const headers = new Headers(options.headers || {})

  // Paranoia Layer 1: Only attach Bearer JWT and active workspace header to trusted first-party origins
  if (isTrustedAuthOrigin(resolvedUrl)) {
    if (accessToken) {
      headers.set('Authorization', `Bearer ${accessToken}`)
    }
    const activeWorkspace = getActiveWorkspaceId()
    if (activeWorkspace) {
      headers.set('X-Workspace-Id', activeWorkspace)
    }
  }

  // Paranoia Layer 1: Network drop and offline interception
  let res: Response
  try {
    res = await fetch(resolvedUrl, { ...options, headers })
  } catch (netErr: any) {
    if (netErr?.name === 'AbortError') {
      throw netErr
    }
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('elein:network-status', {
        detail: { isOnline: false, error: netErr?.message || 'Network unreachable' }
      }))
    }
    const isOffline = typeof navigator !== 'undefined' && !navigator.onLine
    const errMessage = isOffline
      ? "You are currently offline. Changes will resume once your network connection is restored."
      : "Failed to connect to Ele-in server. Please verify your connection or try again shortly."
    throw new Error(errMessage)
  }

  // --- 423: Locked (Workspace Scheduled for Deletion) ---
  if (res.status === 423) {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('elein:workspace-locked', {
        detail: { reason: 'Workspace is scheduled for deletion' }
      }))
    }
    return res
  }

  // --- 401: Token expired — try a single silent refresh then retry ---
  if (res.status === 401 && !options._isRetry) {
    const newAccessToken = await refreshToken()
    if (newAccessToken) {
      // Retry once with the new token
      return fetchWithAuth(path, { ...options, _isRetry: true })
    } else {
      // Session is dead only if Supabase genuinely reports no active session
      const { data: { session: checkSession } } = await supabase.auth.getSession()
      if (!checkSession && typeof window !== 'undefined') {
        const now = Date.now()
        if (now - lastAuthRedirectTime > 10000) {
          lastAuthRedirectTime = now
          clearActiveWorkspaceStorage()
          window.dispatchEvent(new CustomEvent('auth:redirect', { detail: { path: '/login' } }))
        }
      }
      return res
    }
  }

  // --- 402: Payment Required / Out of Credits or Tier-Gated Feature Interceptor ---
  if (res.status === 402) {
    if (typeof window !== 'undefined') {
      let classification: PaywallClassification | null = null
      try {
        const errJson = await res.clone().json()
        classification = classifyPaywallError(402, errJson)
      } catch (_e) {
        // Fallback to credit top-up if body is unparseable
      }

      if (classification?.type === 'tier') {
        window.dispatchEvent(new CustomEvent('elein:paywall-trigger', {
          detail: {
            type: 'tier',
            minTier: classification.minTier || 'PRO',
            featureName: classification.featureName || 'Premium Feature',
            reason: classification.reason || 'Upgrade required to continue',
          }
        }))
      } else {
        window.dispatchEvent(new CustomEvent('elein:paywall-trigger', {
          detail: {
            type: 'credits',
            reason: classification?.reason || 'Credit balance exhausted',
          }
        }))
      }
    }
    return res
  }

  // --- 403: Check for structured MFA, Ghost Workspace, or Tier/Campaign Limits ---
  if (res.status === 403) {
    let errJson: any = null
    try {
      errJson = await res.clone().json()
      if (errJson?.detail?.code === 'MFA_REQUIRED') {
        if (typeof window !== 'undefined') {
          const returnUrl = encodeURIComponent(window.location.pathname + window.location.search);
          window.dispatchEvent(new CustomEvent('auth:redirect', { detail: { path: `/mfa-setup?returnUrl=${returnUrl}` } }))
        }
        return res
      }

      // Paranoia Layer 0 + Layer 1: Classify structured paywall triggers without naive substring traps
      const classification = classifyPaywallError(403, errJson)
      if (classification) {
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('elein:paywall-trigger', {
            detail: classification
          }))
        }
        return res
      }
    } catch (_e) {
      // Body not JSON (e.g. plain-text 403 "Not a member")
    }

    // Paranoia Layer 1 & 2: Stale or Revoked Workspace Mismatch trap (plain-text or JSON "Not a member" 403)
    // Never dispatch elein-auth-error for workspace membership mismatches! 
    // Doing so kicks an authenticated user to /login, which detects the active session and bounces
    // back to /elein, causing an infinite auto-refresh redirect loop that wipes modals and state.
    try {
      const errText = errJson ? JSON.stringify(errJson) : await res.clone().text()
      if (errText.includes('Not a member')) {
        const currentWs = getActiveWorkspaceId()
        if (currentWs) markWorkspaceIdRejected(currentWs)
        clearActiveWorkspaceStorage()
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('workspace:stale', { detail: { reason: 'membership_revoked' } }))
        }
        return res
      }
    } catch (_e) { /* ignore */ }
  }

  // --- 404: Check for Deleted or Non-Existent Workspace ---
  if (res.status === 404) {
    try {
      const errText = await res.clone().text()
      if (/workspace\s+not\s+found/i.test(errText)) {
        const currentWs = getActiveWorkspaceId()
        if (currentWs) markWorkspaceIdRejected(currentWs)
        clearActiveWorkspaceStorage()
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('workspace:stale', { detail: { reason: 'workspace_not_found' } }))
        }
        return res
      }
    } catch (_e) { /* ignore */ }
  }
  
  return res
}

export const fetcher = (url: string) => fetchWithAuth(url).then(async res => {
  if (!res.ok) {
    const errText = await res.text()
    const cleanMsg = extractApiErrorMessage(errText, res.status)
    throw new Error(cleanMsg)
  }
  return res.json()
})
