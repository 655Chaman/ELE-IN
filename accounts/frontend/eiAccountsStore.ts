import { fetchWithAuth } from "@/lib/apiClient"
import { create } from "zustand"
import { persist } from "zustand/middleware"

export interface LinkedInAccount {
  id: string
  name: string
  profileUrl: string
  cookieJson: string
  accountStatus: string
  dailyLimit: number
  messageLimit: number
  sent: number
  isWarmup?: boolean
  warmupStartDate?: string
  warmupTargetDays?: number
  warmupMaxConnections?: number
  warmupMaxMessages?: number
  proxyId?: string
  lastHealthCheckAt?: string
  createdAt?: string
  updatedAt?: string
  manualSendSuspected?: boolean
  cookieExpiresAt?: string
  healthScore?: number
  autoHealStatus?: string
  coolingUntil?: string
  coolingReason?: string
  sessionDeathReason?: string
  quarantinedUntil?: string
  quarantineReason?: string
  tags?: string[]
}

export interface AccountStatusMeta {
  label: string
  pillStatus: string
  dot: string
  text: string
}

export const ACCOUNT_STATUS_META: Record<string, AccountStatusMeta> = {
  ACTIVE: { label: "Active", pillStatus: "active", dot: "bg-[var(--success)]", text: "text-foreground" },
  WARMING: { label: "Warming", pillStatus: "warmup", dot: "bg-[var(--warning)]", text: "text-[var(--warning)]" },
  COOLING: { label: "Cooling", pillStatus: "rate_limited", dot: "bg-[var(--warning)]", text: "text-[var(--warning)]" },
  COOLING_DOWN: { label: "Cooling Down", pillStatus: "rate_limited", dot: "bg-[var(--warning)]", text: "text-[var(--warning)]" },
  QUARANTINED: { label: "Quarantined", pillStatus: "needs_attention", dot: "bg-[var(--warning)]", text: "text-[var(--warning)]" },
  RESTRICTED: { label: "Restricted", pillStatus: "suspended", dot: "bg-destructive", text: "text-destructive" },
  RATE_LIMITED: { label: "Rate Limited", pillStatus: "rate_limited", dot: "bg-[var(--warning)]", text: "text-[var(--warning)]" },
  PROXY_ERROR: { label: "Proxy Error", pillStatus: "needs_attention", dot: "bg-[var(--warning)]", text: "text-[var(--warning)]" },
  CHALLENGE_REQUIRED: { label: "Challenge Required", pillStatus: "challenge_required", dot: "bg-destructive", text: "text-destructive" },
  NEEDS_ATTENTION: { label: "Needs Attention", pillStatus: "needs_attention", dot: "bg-[var(--warning)]", text: "text-[var(--warning)]" },
  DISCONNECTED: { label: "Disconnected", pillStatus: "disconnected", dot: "bg-destructive", text: "text-destructive" },
  MANUAL_MODE: { label: "Manual Mode", pillStatus: "manual_mode", dot: "bg-muted-foreground", text: "text-muted-foreground" },
  PAUSED: { label: "Paused", pillStatus: "paused", dot: "bg-muted-foreground", text: "text-muted-foreground" },
  DISABLED: { label: "Disabled", pillStatus: "disabled", dot: "bg-muted-foreground/50", text: "text-muted-foreground" },
  BANNED: { label: "Banned", pillStatus: "banned", dot: "bg-destructive", text: "text-destructive" },
  SUSPENDED: { label: "Suspended", pillStatus: "suspended", dot: "bg-destructive", text: "text-destructive" },
  PENDING: { label: "Verifying", pillStatus: "verifying", dot: "bg-[var(--info)]", text: "text-muted-foreground" },
}

export const DEGRADED_ACCOUNT_STATUSES = new Set([
  "DISCONNECTED",
  "BANNED",
  "SUSPENDED",
  "RESTRICTED",
  "RATE_LIMITED",
  "COOLING",
  "COOLING_DOWN",
  "QUARANTINED",
  "PROXY_ERROR",
  "CHALLENGE_REQUIRED",
  "NEEDS_ATTENTION",
])

export const CRITICAL_ACCOUNT_STATUSES = new Set([
  "DISCONNECTED",
  "BANNED",
  "SUSPENDED",
  "RESTRICTED",
  "CHALLENGE_REQUIRED",
])

export const PAUSED_ACCOUNT_STATUSES = new Set(["MANUAL_MODE", "PAUSED"])

export function getAccountStatusMeta(status?: string | null): AccountStatusMeta {
  const key = (status || "ACTIVE").toUpperCase()
  return (
    ACCOUNT_STATUS_META[key] || {
      label: status || "Unknown",
      pillStatus: key.toLowerCase(),
      dot: "bg-muted-foreground",
      text: "text-muted-foreground",
    }
  )
}

export function isAccountDegraded(status?: string | null): boolean {
  return DEGRADED_ACCOUNT_STATUSES.has((status || "").toUpperCase())
}

export function isAccountPaused(status?: string | null): boolean {
  return PAUSED_ACCOUNT_STATUSES.has((status || "").toUpperCase())
}

export function isAccountActionRequired(
  acc: Pick<LinkedInAccount, "accountStatus" | "manualSendSuspected">
): boolean {
  return isAccountDegraded(acc.accountStatus) || Boolean(acc.manualSendSuspected)
}

export interface FleetStats {
  total: number
  active: number
  warmup: number
  expired: number
  challenges: number
  manual: number
  degradedSenders: number
  actionRequiredCount: number
  totalConnectsToday: number
  totalMessagesToday: number
  totalCapacity: number
  healthScore: number
}

export function computeFleetStats(
  accounts: LinkedInAccount[],
  usageData: Array<{ action_type?: string; count?: number }> = []
): FleetStats {
  const total = accounts.length
  const active = accounts.filter((a) => (a.accountStatus || "").toUpperCase() === "ACTIVE").length
  const warmup = accounts.filter((a) => Boolean(a.isWarmup)).length
  const expired = accounts.filter((a) => (a.accountStatus || "").toUpperCase() === "DISCONNECTED").length
  const challenges = accounts.filter((a) => (a.accountStatus || "").toUpperCase() === "CHALLENGE_REQUIRED").length
  const manual = accounts.filter((a) => isAccountPaused(a.accountStatus)).length
  const degradedSenders = accounts.filter((a) => isAccountDegraded(a.accountStatus)).length
  const actionRequiredCount = accounts.filter((a) => isAccountActionRequired(a)).length

  const safeUsage = Array.isArray(usageData) ? usageData : []
  const totalConnectsToday = safeUsage
    .filter((u) => u.action_type === "connection_request")
    .reduce((sum, u) => sum + (Number(u.count) || 0), 0)

  const totalMessagesToday = safeUsage
    .filter((u) => u.action_type === "message")
    .reduce((sum, u) => sum + (Number(u.count) || 0), 0)

  const totalCapacity = accounts.reduce((sum, a) => sum + (Number(a.dailyLimit) || 20), 0)

  return {
    total,
    active,
    warmup,
    expired,
    challenges,
    manual,
    degradedSenders,
    actionRequiredCount,
    totalConnectsToday,
    totalMessagesToday,
    totalCapacity,
    healthScore: total > 0 ? Math.max(0, Math.round(((total - degradedSenders) / total) * 100)) : 100,
  }
}

export type AccountsViewFilter = "all" | "active" | "warmup" | "paused" | "action_required"

export function filterAccountsList(
  accounts: LinkedInAccount[],
  {
    statusFilter,
    searchQuery = "",
    tagFilter = null,
  }: {
    statusFilter: AccountsViewFilter
    searchQuery?: string
    tagFilter?: string | null
  }
): LinkedInAccount[] {
  const q = searchQuery.trim().toLowerCase()
  return accounts.filter((acc) => {
    if (tagFilter) {
      const hasTag = Array.isArray(acc.tags) && acc.tags.some((t) => t.toLowerCase() === tagFilter.toLowerCase())
      if (!hasTag) return false
    }

    const matchesSearch =
      !q ||
      acc.name.toLowerCase().includes(q) ||
      acc.profileUrl.toLowerCase().includes(q) ||
      (Array.isArray(acc.tags) && acc.tags.some((t) => t.toLowerCase().includes(q)))

    if (!matchesSearch) return false

    const st = (acc.accountStatus || "").toUpperCase()
    if (statusFilter === "active") return st === "ACTIVE"
    if (statusFilter === "warmup") return Boolean(acc.isWarmup) || st === "WARMING"
    if (statusFilter === "paused") return isAccountPaused(st)
    if (statusFilter === "action_required") return isAccountActionRequired(acc)
    return true
  })
}

export function getAttentionBannerTarget(
  accounts: LinkedInAccount[],
  targetStatus: "CHALLENGE_REQUIRED" | "DISCONNECTED"
): { count: number; primary: LinkedInAccount | null; namesSummary: string } {
  const matching = accounts.filter((a) => (a.accountStatus || "").toUpperCase() === targetStatus)
  if (matching.length === 0) {
    return { count: 0, primary: null, namesSummary: "" }
  }
  const names = matching.map((a) => a.name || "LinkedIn Account")
  const namesSummary =
    names.length === 1
      ? names[0]
      : names.length === 2
        ? `${names[0]} and ${names[1]}`
        : `${names[0]}, ${names[1]} +${names.length - 2} more`
  return {
    count: matching.length,
    primary: matching[0],
    namesSummary,
  }
}

export function formatCooldownRemaining(
  untilIso?: string | null,
  nowMs: number = Date.now()
): string | null {
  if (!untilIso) return null
  const targetMs = new Date(untilIso).getTime()
  if (!Number.isFinite(targetMs)) return null
  const diffMs = targetMs - nowMs
  if (diffMs <= 0) return null

  const totalMinutes = Math.ceil(diffMs / 60000)
  if (totalMinutes <= 1) return "<1m"
  if (totalMinutes < 60) return `${totalMinutes}m`

  const totalHours = Math.floor(totalMinutes / 60)
  const remMinutes = totalMinutes % 60
  if (totalHours < 24) {
    return remMinutes > 0 ? `${totalHours}h ${remMinutes}m` : `${totalHours}h`
  }

  const days = Math.floor(totalHours / 24)
  const remHours = totalHours % 24
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`
}

export function getAccountCooldownInfo(
  acc: Partial<LinkedInAccount>,
  nowMs: number = Date.now()
): { remaining: string | null; until: string | null; reason: string | null } {
  const coolingRemaining = formatCooldownRemaining(acc.coolingUntil, nowMs)
  const quarantineRemaining = formatCooldownRemaining(acc.quarantinedUntil, nowMs)
  const until = coolingRemaining
    ? acc.coolingUntil ?? null
    : quarantineRemaining
      ? acc.quarantinedUntil ?? null
      : null
  const remaining = coolingRemaining || quarantineRemaining
  const reason =
    (acc.coolingReason && acc.coolingReason.trim()) ||
    (acc.quarantineReason && acc.quarantineReason.trim()) ||
    (acc.sessionDeathReason && acc.sessionDeathReason.trim()) ||
    null

  return { remaining, until, reason }
}

export function formatHealthCheckDetail(detail: unknown): string | null {
  if (detail === null || detail === undefined) return null
  if (typeof detail === "string") {
    const trimmed = detail.trim()
    return trimmed ? trimmed : null
  }
  if (typeof detail === "number" || typeof detail === "boolean") {
    return String(detail)
  }
  if (typeof detail === "object") {
    const obj = detail as Record<string, unknown>
    const primary = obj.message ?? obj.reason ?? obj.error ?? obj.detail
    if (typeof primary === "string" && primary.trim()) {
      return primary.trim()
    }
    const keys = Object.keys(obj)
    if (keys.length === 0) return null
    if (typeof obj.status_code === "number" && keys.length === 1) {
      return `HTTP ${obj.status_code}`
    }
    try {
      return keys
        .map((k) => {
          const val = obj[k]
          const formattedVal =
            val !== null && typeof val === "object" ? JSON.stringify(val) : String(val)
          return `${k}: ${formattedVal}`
        })
        .join(" · ")
    } catch {
      return null
    }
  }
  return String(detail)
}

const PRIVATE_IPV4_REGEX =
  /^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/
const IPV4_REGEX = /^(\d{1,3}\.){3}\d{1,3}$/
const HOSTNAME_REGEX = /^[a-zA-Z0-9.-]+$/
const WILDCARD_DNS_SUFFIXES = [".nip.io", ".sslip.io", ".xip.io", ".vcap.me", ".localtest.me"]

export function validateProxyConfigInput(input: {
  host: string
  port: number | string
  protocol: string
  username?: string
  password?: string
}): string | null {
  let cleanHost = (input.host || "").trim().toLowerCase()
  if (!cleanHost) return "Host is required."
  if (/\s/.test(cleanHost) || cleanHost.includes("@") || cleanHost.includes("://") || cleanHost.includes("/")) {
    return "Enter a bare hostname or IP without protocol, spaces, or credentials."
  }
  cleanHost = cleanHost.replace(/^\[|\]$/g, "")

  if (
    cleanHost === "localhost" ||
    cleanHost.endsWith(".localhost") ||
    cleanHost.endsWith(".local") ||
    cleanHost.endsWith(".internal")
  ) {
    return "Loopback and internal hostnames are not allowed."
  }

  if (cleanHost === "::1" || cleanHost === "::" || cleanHost.startsWith("fe80:") || cleanHost.startsWith("fc") || cleanHost.startsWith("fd")) {
    return "Loopback and private IPv6 addresses are not allowed."
  }

  if (IPV4_REGEX.test(cleanHost)) {
    const octets = cleanHost.split(".").map(Number)
    if (octets.some((o) => Number.isNaN(o) || o < 0 || o > 255)) {
      return "Invalid IPv4 address."
    }
    if (PRIVATE_IPV4_REGEX.test(cleanHost)) {
      return "Loopback and private network IPs are not allowed."
    }
  } else if (!cleanHost.includes(":")) {
    if (!HOSTNAME_REGEX.test(cleanHost) || !cleanHost.includes(".") || cleanHost.startsWith(".") || cleanHost.endsWith(".")) {
      return "Enter a valid proxy hostname or public IP address."
    }
    if (WILDCARD_DNS_SUFFIXES.some((sfx) => cleanHost.endsWith(sfx))) {
      return "Wildcard loopback DNS domains are not allowed."
    }
  }

  const portStr = typeof input.port === "number" ? String(input.port) : String(input.port ?? "").trim()
  if (!/^\d+$/.test(portStr)) {
    return "Port must be an integer between 1 and 65535."
  }
  const portNum = Number(portStr)
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    return "Port must be between 1 and 65535."
  }

  const proto = (input.protocol || "").toLowerCase().trim()
  if (!["http", "https", "socks5", "socks4"].includes(proto)) {
    return "Unsupported proxy protocol."
  }

  const hasUser = Boolean((input.username || "").trim())
  const hasPass = Boolean(input.password && input.password.length > 0)
  if (hasUser !== hasPass) {
    return "Provide both username and password, or leave both blank."
  }

  return null
}

export function clampLimitValue(
  raw: number | string,
  min: number,
  max: number,
  fallback: number
): number {
  const parsed = typeof raw === "number" ? raw : parseInt(String(raw).trim(), 10)
  if (!Number.isFinite(parsed) || Number.isNaN(parsed)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(parsed)))
}

export function mapAccountRow(acc: any): LinkedInAccount {
  return {
    id: acc.id,
    name: acc.name,
    profileUrl: acc.linkedin_profile_url || "",
    cookieJson: "",
    dailyLimit: acc.daily_connection_limit ?? 20,
    messageLimit: acc.daily_message_limit ?? 40,
    sent: acc.actions_today ?? 0,
    isWarmup: Boolean(acc.is_warmup),
    warmupStartDate: acc.warmup_start_date ?? undefined,
    warmupTargetDays: acc.warmup_target_days ?? undefined,
    warmupMaxConnections: acc.warmup_max_connections ?? undefined,
    warmupMaxMessages: acc.warmup_max_messages ?? undefined,
    accountStatus: acc.status || "ACTIVE",
    proxyId: acc.proxy_id ?? undefined,
    lastHealthCheckAt: acc.last_health_check_at ?? undefined,
    createdAt: acc.created_at ?? undefined,
    updatedAt: acc.updated_at ?? undefined,
    manualSendSuspected: Boolean(acc.manual_send_suspected),
    cookieExpiresAt: acc.cookie_expires_at ?? undefined,
    healthScore: acc.health_score ?? undefined,
    autoHealStatus: acc.auto_heal_status ?? undefined,
    coolingUntil: acc.cooling_until ?? undefined,
    coolingReason: acc.cooling_reason ?? undefined,
    sessionDeathReason: acc.session_death_reason ?? undefined,
    quarantinedUntil: acc.quarantined_until ?? undefined,
    quarantineReason: acc.quarantine_reason ?? undefined,
    tags: Array.isArray(acc.tags) ? acc.tags : [],
  }
}

interface EIAccountsState {
  accounts: LinkedInAccount[]
  accountsWorkspaceId: string | null
  isLoading: boolean
  hasLoaded: boolean
  error: string | null
  isTogglingManualMode: Record<string, boolean>
  fetchAccounts: (workspaceId?: string | null) => Promise<void>
  cancelFetch: () => void
  clearAccounts: () => void
  addAccount: (account: Omit<LinkedInAccount, "id" | "status" | "accountStatus">) => Promise<void>
  removeAccount: (id: string, force?: boolean) => Promise<void>
  updateAccount: (id: string, updates: Partial<LinkedInAccount>) => Promise<void>
  toggleWarmup: (id: string, isWarmup: boolean) => Promise<void>
  toggleManualMode: (id: string, currentStatus: string) => Promise<void>
  bulkToggleManualMode: (ids: string[], targetStatus: "ACTIVE" | "MANUAL_MODE") => Promise<{ succeeded: string[]; failed: string[] }>
  clearManualSendWarning: (id: string) => Promise<void>
  autoHealAccount: (id: string, force?: boolean) => Promise<any>
  sessionDeathCheck: (id: string, forceProbe?: boolean) => Promise<any>
  fleetHeal: () => Promise<any>
  renewSession: (id: string, cookieJson: string) => Promise<any>
}

let fetchController: AbortController | null = null

export const useHRAccountsStore = create<EIAccountsState>()(
  persist(
    (set, get) => ({
      accounts: [],
      accountsWorkspaceId: null,
      isLoading: false,
      hasLoaded: false,
      error: null,
      isTogglingManualMode: {},
      cancelFetch: () => {
        if (fetchController) {
          fetchController.abort()
        }
      },
      clearAccounts: () => {
        set({ accounts: [], accountsWorkspaceId: null, isLoading: false, hasLoaded: false, error: null })
      },
      fetchAccounts: async (workspaceId?: string | null) => {
        if (fetchController) {
          fetchController.abort()
        }
        fetchController = new AbortController()
        const prevWsId = get().accountsWorkspaceId
        const targetWsId = workspaceId !== undefined ? workspaceId : prevWsId
        const isWorkspaceSwitch = Boolean(targetWsId && prevWsId !== targetWsId)

        if (isWorkspaceSwitch) {
          set({
            accounts: [],
            accountsWorkspaceId: targetWsId ?? null,
            isLoading: true,
            hasLoaded: false,
            error: null,
          })
        } else {
          set({ isLoading: true, error: null })
        }

        try {
          const res = await fetchWithAuth("/api/elein/accounts", {
            signal: fetchController.signal,
            headers: targetWsId ? { "X-Workspace-Id": targetWsId } : undefined,
          })
          if (res.ok) {
            const data = await res.json()
            const mapped = Array.isArray(data) ? data.map(mapAccountRow) : []
            set({
              accounts: mapped,
              accountsWorkspaceId: targetWsId ?? null,
              isLoading: false,
              hasLoaded: true,
              error: null,
            })
          } else {
            const err = await res.json().catch(() => null)
            set((state) => ({
              accounts: isWorkspaceSwitch ? [] : state.accounts,
              accountsWorkspaceId: targetWsId ?? state.accountsWorkspaceId,
              error: err?.detail || `Failed to fetch accounts (HTTP ${res.status})`,
              isLoading: false,
              hasLoaded: true,
            }))
          }
        } catch (e: any) {
          if (e?.name === "AbortError") return
          console.error("Failed to fetch accounts", e)
          set((state) => ({
            accounts: isWorkspaceSwitch ? [] : state.accounts,
            accountsWorkspaceId: targetWsId ?? state.accountsWorkspaceId,
            error: e?.message || "Failed to fetch accounts",
            isLoading: false,
            hasLoaded: true,
          }))
        }
      },
      addAccount: async (account) => {
        const wsId = get().accountsWorkspaceId
        try {
          const payload = {
            name: account.name,
            linkedin_profile_url: account.profileUrl,
            session_cookies_json: account.cookieJson,
            daily_connection_limit: account.dailyLimit || 20,
            daily_message_limit: account.messageLimit || 40,
            is_warmup: account.isWarmup,
            warmup_target_days: account.warmupTargetDays || 30,
            warmup_max_connections: account.warmupMaxConnections || 20,
            warmup_max_messages: account.warmupMaxMessages || 40,
            proxy_id: account.proxyId,
          }
          const res = await fetchWithAuth("/api/elein/accounts", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          })
          if (res.ok) {
            set({ error: null })
            await get().fetchAccounts(wsId)
          } else {
            const err = await res.json().catch(() => null)
            const detail = err?.detail || err?.error || "Failed to add account"
            set({ error: detail })
            throw new Error(detail)
          }
        } catch (e: any) {
          console.error("Failed to add account", e)
          set({ error: e?.message || "Failed to add account" })
          throw e
        }
      },
      removeAccount: async (id: string, force: boolean = false) => {
        try {
          const url = force ? `/api/elein/accounts/${id}?force=true` : `/api/elein/accounts/${id}`
          const res = await fetchWithAuth(url, {
            method: "DELETE",
          })
          if (!res.ok) {
            const err = await res.json().catch(() => null)
            const detail = err?.detail || "Failed to delete account"
            set({ error: detail })
            throw new Error(detail)
          }
          set((state) => ({
            accounts: state.accounts.filter((a) => a.id !== id),
            error: null,
          }))
        } catch (e: any) {
          console.error("Failed to remove account", e)
          set({ error: e?.message || "Failed to delete account" })
          throw e
        }
      },
      updateAccount: async (id, updates) => {
        const wsId = get().accountsWorkspaceId
        try {
          const payload: any = {}
          if (updates.name !== undefined) payload.name = updates.name
          if (updates.dailyLimit !== undefined) payload.daily_connection_limit = updates.dailyLimit
          if (updates.messageLimit !== undefined) payload.daily_message_limit = updates.messageLimit
          if (updates.proxyId !== undefined) payload.proxy_id = updates.proxyId

          const res = await fetchWithAuth(`/api/elein/accounts/${id}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          })

          if (!res.ok) {
            const err = await res.json().catch(() => null)
            const detail = err?.detail || "Failed to update account settings"
            set({ error: detail })
            throw new Error(detail)
          }

          set((state) => ({
            accounts: state.accounts.map((a) =>
              a.id === id
                ? {
                    ...a,
                    ...updates,
                    proxyId: updates.proxyId === "none" ? undefined : (updates.proxyId ?? a.proxyId),
                  }
                : a
            ),
            error: null,
          }))
          await get().fetchAccounts(wsId)
        } catch (e: any) {
          console.error("Failed to update account", e)
          set({ error: e?.message || "Failed to update account settings" })
          throw e
        }
      },
      toggleWarmup: async (id: string, isWarmup: boolean) => {
        try {
          const res = await fetchWithAuth(`/api/elein/accounts/${id}/warmup`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ is_warmup: isWarmup }),
          })
          if (res.ok) {
            set((state) => ({
              accounts: state.accounts.map((a) =>
                a.id === id ? { ...a, isWarmup } : a
              ),
              error: null,
            }))
          } else {
            const err = await res.json().catch(() => null)
            const detail = err?.detail || "Failed to update warmup status"
            set({ error: detail })
            throw new Error(detail)
          }
        } catch (e: any) {
          console.error("Failed to toggle warmup", e)
          set({ error: e?.message || "Failed to toggle warmup" })
          throw e
        }
      },
      toggleManualMode: async (id: string, currentStatus: string) => {
        const normalized = (currentStatus || "").toUpperCase()
        if (normalized !== "ACTIVE" && normalized !== "MANUAL_MODE" && normalized !== "PAUSED") {
          throw new Error(`Cannot pause or resume while account is ${getAccountStatusMeta(normalized).label}.`)
        }
        if (get().isTogglingManualMode[id]) {
          throw new Error("Status update already in progress for this account.")
        }
        const wsId = get().accountsWorkspaceId
        set((state) => ({
          isTogglingManualMode: { ...state.isTogglingManualMode, [id]: true },
        }))
        try {
          const newStatus = normalized === "MANUAL_MODE" || normalized === "PAUSED" ? "ACTIVE" : "MANUAL_MODE"
          const res = await fetchWithAuth(`/api/elein/accounts/${id}/status`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ status: newStatus }),
          })
          if (res.ok) {
            set((state) => ({
              accounts: state.accounts.map((a) =>
                a.id === id ? { ...a, accountStatus: newStatus } : a
              ),
              error: null,
            }))
            await get().fetchAccounts(wsId)
          } else {
            const err = await res.json().catch(() => null)
            const detail = err?.detail || "Failed to update automation status"
            set({ error: detail })
            throw new Error(detail)
          }
        } catch (e: any) {
          console.error("Failed to toggle manual mode", e)
          set({ error: e?.message || "Failed to update automation status" })
          throw e
        } finally {
          set((state) => ({
            isTogglingManualMode: { ...state.isTogglingManualMode, [id]: false },
          }))
        }
      },
      bulkToggleManualMode: async (ids: string[], targetStatus: "ACTIVE" | "MANUAL_MODE") => {
        if (!ids || ids.length === 0) {
          return { succeeded: [], failed: [] }
        }

        const wsId = get().accountsWorkspaceId
        const currentAccounts = get().accounts
        const currentToggling = get().isTogglingManualMode
        const eligibleIds = ids.filter((id) => {
          if (currentToggling[id]) return false
          const acc = currentAccounts.find((a) => a.id === id)
          if (!acc) return false
          const st = (acc.accountStatus || "").toUpperCase()
          if (targetStatus === "MANUAL_MODE") return st === "ACTIVE"
          if (targetStatus === "ACTIVE") return st === "MANUAL_MODE" || st === "PAUSED"
          return false
        })

        if (eligibleIds.length === 0) {
          return { succeeded: [], failed: [] }
        }

        set((state) => {
          const nextToggling = { ...state.isTogglingManualMode }
          for (const id of eligibleIds) {
            nextToggling[id] = true
          }
          return { isTogglingManualMode: nextToggling }
        })

        const succeeded: string[] = []
        const failed: string[] = []

        try {
          const results = await Promise.allSettled(
            eligibleIds.map(async (id) => {
              const res = await fetchWithAuth(`/api/elein/accounts/${id}/status`, {
                method: "PATCH",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ status: targetStatus }),
              })
              if (!res.ok) {
                const err = await res.json().catch(() => null)
                throw new Error(err?.detail || `Failed to set status for ${id}`)
              }
              return id
            })
          )

          results.forEach((res, idx) => {
            const id = eligibleIds[idx]
            if (res.status === "fulfilled") {
              succeeded.push(id)
            } else {
              failed.push(id)
              console.error(`Bulk status update failed for ${id}:`, res.reason)
            }
          })

          if (succeeded.length > 0) {
            set((state) => ({
              accounts: state.accounts.map((a) =>
                succeeded.includes(a.id) ? { ...a, accountStatus: targetStatus } : a
              ),
              error: null,
            }))
            await get().fetchAccounts(wsId)
          }
        } catch (e: any) {
          console.error("Bulk toggle manual mode error", e)
          set({ error: e?.message || "Failed bulk status update" })
        } finally {
          set((state) => {
            const nextToggling = { ...state.isTogglingManualMode }
            for (const id of eligibleIds) {
              delete nextToggling[id]
            }
            return { isTogglingManualMode: nextToggling }
          })
        }

        return { succeeded, failed }
      },
      clearManualSendWarning: async (id: string) => {
        const wsId = get().accountsWorkspaceId
        try {
          const res = await fetchWithAuth(`/api/elein/accounts/${id}/clear-manual-send-warning`, {
            method: "POST",
          })
          if (res.ok) {
            set({ error: null })
            await get().fetchAccounts(wsId)
          } else {
            const err = await res.json().catch(() => null)
            const detail = err?.detail || "Failed to clear manual send warning"
            set({ error: detail })
            throw new Error(detail)
          }
        } catch (e: any) {
          console.error("Failed to clear manual send warning", e)
          set({ error: e?.message || "Failed to clear manual send warning" })
          throw e
        }
      },
      autoHealAccount: async (id: string, force: boolean = false) => {
        const wsId = get().accountsWorkspaceId
        try {
          const res = await fetchWithAuth(`/api/elein/accounts/${id}/auto-heal${force ? "?force=true" : ""}`, {
            method: "POST",
          })
          if (res.ok) {
            const data = await res.json()
            await get().fetchAccounts(wsId)
            return data
          } else {
            const err = await res.json().catch(() => null)
            throw new Error(err?.detail || "Auto-heal failed")
          }
        } catch (e: any) {
          console.error("Auto-heal error:", e)
          throw e
        }
      },
      sessionDeathCheck: async (id: string, forceProbe: boolean = false) => {
        const wsId = get().accountsWorkspaceId
        try {
          const res = await fetchWithAuth(`/api/elein/accounts/${id}/session-death-check${forceProbe ? "?force_probe=true" : ""}`, {
            method: "POST",
          })
          if (res.ok) {
            const data = await res.json()
            await get().fetchAccounts(wsId)
            return data
          } else {
            const err = await res.json().catch(() => null)
            throw new Error(err?.detail || "Session death check failed")
          }
        } catch (e: any) {
          console.error("Session death check error:", e)
          throw e
        }
      },
      fleetHeal: async () => {
        const wsId = get().accountsWorkspaceId
        try {
          const res = await fetchWithAuth(`/api/elein/accounts/fleet-heal`, {
            method: "POST",
          })
          if (res.ok) {
            const data = await res.json()
            await get().fetchAccounts(wsId)
            return data
          } else {
            const err = await res.json().catch(() => null)
            throw new Error(err?.detail || "Fleet heal failed")
          }
        } catch (e: any) {
          console.error("Fleet heal error:", e)
          throw e
        }
      },
      renewSession: async (id: string, cookieJson: string) => {
        const wsId = get().accountsWorkspaceId
        try {
          const res = await fetchWithAuth(`/api/elein/accounts/${id}/renew-session`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ session_cookies_json: cookieJson }),
          })
          if (res.ok) {
            const data = await res.json().catch(() => ({}))
            await get().fetchAccounts(wsId)
            return data
          } else {
            const err = await res.json().catch(() => null)
            throw new Error(err?.detail || "Failed to renew session")
          }
        } catch (e: any) {
          console.error("Renew session error:", e)
          throw e
        }
      },
    }),
    {
      name: "elein-accounts-storage",
      version: 1,
      partialize: () => ({
        // Paranoia Layer 0 & 1: Do not persist live sender accounts in un-scoped localStorage to prevent cross-workspace cache bleed.
        error: null,
      }),
      migrate: (persistedState: any, version: number) => {
        if (version === 0) return { accounts: [], error: null }
        return persistedState
      },
    }
  )
)
