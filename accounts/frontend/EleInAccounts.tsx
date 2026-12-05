import { fetcher, fetchWithAuth } from "@/lib/apiClient"
import { useState, useEffect, useMemo, useRef, Suspense, lazy } from "react"
import { motion, AnimatePresence, useReducedMotion } from "motion/react"
import {
  Plus, X, ChevronRight, ChevronLeft, AlertCircle, Trash2, TrendingUp,
  RefreshCw, PauseCircle, PlayCircle, ExternalLink, Search,
  Check, Lock, Server, Layers, MoreVertical, Sliders, Tag,
  ShieldAlert, ShieldCheck, Copy, Users, Activity, Clock, Film
} from "lucide-react"
const MotionShowcaseModal = lazy(() => import("@/components/MotionShowcasePlayer").then((m) => ({ default: m.MotionShowcaseModal })))
import { Linkedin } from "@/components/icons/Linkedin"
import useSWR from "swr"
import { usePaywall } from "@/contexts/PaywallContext"
import { useWorkspace } from "@/contexts/WorkspaceContext"
import { useAccountUsage, useAccountLimits } from "@/hooks/useAccounts"
import { StatusPill } from "@/components/StatusPill"
import { cn } from "@/lib/utils"
import { toast } from "sonner"
import { getSafeDomainUrl } from "@/components/campaigns/studioUtils"

import {
  useHRAccountsStore,
  getAccountStatusMeta,
  getAccountCooldownInfo,
  computeFleetStats,
  filterAccountsList,
  getAttentionBannerTarget,
  isAccountPaused,
  CRITICAL_ACCOUNT_STATUSES,
  type AccountsViewFilter,
  type LinkedInAccount,
} from "@accounts/eiAccountsStore"

import WarmupTimeline from "@/components/accounts/WarmupTimeline"
import ConnectModal from "@/components/accounts/ConnectModal"
import { computeSafetyIndicatorLocally } from "@/components/accounts/SafetyIndicator"
import HealthTimeline from "@/components/accounts/HealthTimeline"
import AccountTags from "@/components/accounts/AccountTags"
import DeleteAccountConfirmationDialog from "@/components/accounts/DeleteAccountConfirmationDialog"
import { Day1OutreachHealthRadar } from "@/components/accounts/Day1OutreachHealthRadar"
import { ProxyPoolStudioModal } from "@/components/accounts/ProxyPoolStudioModal"
import { RenewSessionModal } from "@/components/accounts/RenewSessionModal"
import { EditAccountSettingsModal } from "@/components/accounts/EditAccountSettingsModal"
import { AccountShieldVerificationModal } from "@/components/accounts/AccountShieldVerificationModal"
import { SenderPodStudioModal } from "@/components/accounts/SenderPodStudioModal"

const VIEW_LABELS: Record<AccountsViewFilter, string> = {
  all: "All Accounts",
  active: "Active Fleet",
  action_required: "Needs Attention",
  warmup: "Warmup & Safety",
  paused: "Paused Senders",
}

function AccountQuotaCell({ accountId, usageData }: { accountId: string; usageData: any[] | undefined }) {
  const { limits } = useAccountLimits(accountId)
  const sent = Array.isArray(usageData)
    ? (usageData.find((u: any) => u.account_id === accountId && u.action_type === "connection_request")?.count || 0)
    : 0
  const max = limits ? limits.effective_limit : 20
  const pct = max > 0 ? Math.min(100, Math.round((sent / max) * 100)) : 0

  return (
    <div className="flex flex-col gap-1.5 min-w-0">
      <div className="flex items-baseline justify-between gap-2 text-xs tabular-nums">
        <span className="font-medium text-foreground">
          {sent}
          <span className="text-muted-foreground font-normal"> / {max}</span>
        </span>
        <span className="text-[11px] text-muted-foreground lg:hidden">today</span>
      </div>
      <div className="w-full max-w-[92px] h-[2px] bg-border rounded-full overflow-hidden">
        <div
          className={cn(
            "h-full transition-all duration-300",
            pct >= 90 ? "bg-destructive" : "bg-primary"
          )}
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  )
}

export function EleInAccounts() {
  const {
    accounts: rawAccounts,
    accountsWorkspaceId,
    isLoading,
    hasLoaded,
    error,
    addAccount,
    fetchAccounts,
    removeAccount: remove,
    toggleManualMode,
    bulkToggleManualMode,
    toggleWarmup,
    clearManualSendWarning,
    autoHealAccount,
    fleetHeal,
  } = useHRAccountsStore()

  const { openPaywall } = usePaywall()
  const { activeWorkspaceId } = useWorkspace()
  const prefersReducedMotion = useReducedMotion()
  const [showMotionModal, setShowMotionModal] = useState(false)

  // Never expose or render accounts belonging to a previously selected workspace
  const accounts =
    activeWorkspaceId && accountsWorkspaceId && accountsWorkspaceId !== activeWorkspaceId
      ? []
      : rawAccounts

  const { data: billingData } = useSWR<{ tier?: string }>(
    activeWorkspaceId ? ["/api/elein/workspaces/billing", activeWorkspaceId] : "/api/elein/workspaces/billing",
    (key: any) => fetcher(Array.isArray(key) ? key[0] : key)
  )
  const tier = (billingData?.tier || "FREE").toUpperCase()
  const isEnterprise = tier === "ENTERPRISE"
  const isAgency = tier === "AGENCY"
  const isPro = tier === "PRO" || tier === "GROWTH" || tier === "GROWTH PRO" || tier === "GROWTH_PRO" || isAgency || isEnterprise
  const maxAccounts = isEnterprise ? 25 : isAgency ? 15 : isPro ? 5 : 1
  const planLabel = isEnterprise ? "Enterprise" : isAgency ? "Agency" : isPro ? "Pro" : "Free"
  const isAccountCapped = accounts.length >= maxAccounts

  // Layout Navigation State
  const [isNavOpen, setIsNavOpen] = useState(true)

  // Modal & Drawer States
  const [showModal, setShowModal] = useState(false)
  const [showProxyModal, setShowProxyModal] = useState(false)
  const [showPodStudioModal, setShowPodStudioModal] = useState(false)
  const [showRadarDrawer, setShowRadarDrawer] = useState(false)
  const [radarAccountId, setRadarAccountId] = useState<string | null>(null)
  const [renewAccountId, setRenewAccountId] = useState<string | null>(null)
  const [editingAccount, setEditingAccount] = useState<LinkedInAccount | null>(null)

  // Operational States
  const [isFleetHealing, setIsFleetHealing] = useState(false)
  const [isBatchProcessing, setIsBatchProcessing] = useState(false)
  const [showBatchTagInput, setShowBatchTagInput] = useState(false)
  const [batchTagInput, setBatchTagInput] = useState("")
  const [healingAccountId, setHealingAccountId] = useState<string | null>(null)
  const [togglingWarmupIds, setTogglingWarmupIds] = useState<Set<string>>(new Set())
  const [selectedAccounts, setSelectedAccounts] = useState<Set<string>>(new Set())
  const [expandedAccounts, setExpandedAccounts] = useState<Set<string>>(new Set())
  const [togglingModes, setTogglingModes] = useState<Set<string>>(new Set())
  const [openRowMenuId, setOpenRowMenuId] = useState<string | null>(null)
  const [accountToDelete, setAccountToDelete] = useState<{ id: string; name: string } | null>(null)
  const [shieldModalAccount, setShieldModalAccount] = useState<{ id: string; name: string } | null>(null)
  const [searchQuery, setSearchQuery] = useState("")
  const [statusFilter, setStatusFilter] = useState<AccountsViewFilter>("all")
  const [tagFilter, setTagFilter] = useState<string | null>(null)
  const [copiedUrlId, setCopiedUrlId] = useState<string | null>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    }
  }, [])

  const handleCopyUrl = (id: string, url: string) => {
    if (!url) return
    navigator.clipboard.writeText(url)
    setCopiedUrlId(id)
    toast.success("Profile URL copied")
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    copyTimerRef.current = setTimeout(() => setCopiedUrlId(null), 2000)
  }

  // Layered Escape dismissal: row menu -> batch tag input -> batch selection
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return
      if (openRowMenuId) {
        setOpenRowMenuId(null)
        return
      }
      if (showBatchTagInput) {
        setShowBatchTagInput(false)
        setBatchTagInput("")
        return
      }
      if (selectedAccounts.size > 0) {
        setSelectedAccounts(new Set())
      }
    }
    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [openRowMenuId, showBatchTagInput, selectedAccounts.size])

  const rowMenuRef = useRef<HTMLDivElement | null>(null)

  const { data: fleetSummary, mutate: mutateFleetSummary } = useSWR<any>(
    activeWorkspaceId ? ["/api/elein/accounts/fleet-health-summary", activeWorkspaceId] : "/api/elein/accounts/fleet-health-summary",
    (key: any) => fetcher(Array.isArray(key) ? key[0] : key),
    { refreshInterval: 60000 }
  )
  const { usageData } = useAccountUsage()
  const safeUsageData = Array.isArray(usageData) ? usageData : []

  useEffect(() => {
    const handleOutsideClick = (e: MouseEvent) => {
      if (rowMenuRef.current && !rowMenuRef.current.contains(e.target as Node)) {
        setOpenRowMenuId(null)
      }
    }
    document.addEventListener("mousedown", handleOutsideClick)
    return () => document.removeEventListener("mousedown", handleOutsideClick)
  }, [])

  useEffect(() => {
    fetchAccounts(activeWorkspaceId)
  }, [activeWorkspaceId, fetchAccounts])

  const handleConnectClick = () => {
    if (isAccountCapped) {
      if (!isPro) {
        openPaywall({ featureName: "Multi-Account Sender Pool", minTier: "PRO" })
        toast.info("Free plan is limited to 1 LinkedIn sender. Upgrade to Growth Pro to connect up to 5 accounts.")
      } else if (tier === "PRO" || tier === "GROWTH" || tier === "GROWTH PRO" || tier === "GROWTH_PRO") {
        openPaywall({ featureName: "Agency Multi-Sender Pool", minTier: "AGENCY" })
        toast.info("Growth Pro is limited to 5 LinkedIn senders. Upgrade to Agency Tier to connect up to 15 accounts.")
      } else if (isAgency) {
        openPaywall({ featureName: "Enterprise Multi-Sender Pool", minTier: "ENTERPRISE" })
        toast.info("Agency plan is limited to 15 LinkedIn senders. Upgrade to Enterprise for up to 25 accounts.")
      } else {
        toast.error("Account limit reached for your enterprise plan. Contact support for custom sender quota expansions.")
      }
      return
    }
    setShowModal(true)
  }

  const handleAutoHealAccount = async (id: string) => {
    setHealingAccountId(id)
    try {
      const res = await autoHealAccount(id)
      if (res.healed) {
        toast.success("Account Auto-Healed: Restored to ACTIVE", {
          description: res.actions_taken?.join(" · ") || "Session verified.",
        })
      } else if (res.recommendation === "RENEWAL_REQUIRED") {
        toast.error("Session Expired: Cookies must be renewed.", {
          description: "Click Renew Session to update your LinkedIn cookies.",
        })
        setRenewAccountId(id)
      } else if (res.new_status === "CHALLENGE_REQUIRED" || res.recommendation?.includes("CHALLENGE")) {
        toast.warning("Security Challenge Checkpoint Detected", {
          description: "LinkedIn requires browser verification. Complete verification, then renew session.",
        })
        setRenewAccountId(id)
      } else {
        toast.info(`Diagnostic Completed: ${res.new_status}`, {
          description: res.actions_taken?.join(" · "),
        })
      }
      mutateFleetSummary()
    } catch (e: any) {
      toast.error(e.message || "Auto-heal diagnostic failed")
    } finally {
      setHealingAccountId(null)
    }
  }

  const handleVerifySession = async (id: string) => {
    setHealingAccountId(id)
    try {
      const res = await useHRAccountsStore.getState().sessionDeathCheck(id, true)
      if (res.session_valid) {
        toast.success("Session Verified: Account is active and healthy.")
      } else if (res.status === "CHALLENGE_REQUIRED") {
        toast.warning("Security Challenge Detected", {
          description: "Complete the LinkedIn verification prompt, then click Verify again.",
        })
      } else {
        toast.error("Session Inactive", {
          description: res.reason || "Cookies expired or revoked. Please renew session.",
        })
      }
      mutateFleetSummary()
    } catch (e: any) {
      toast.error(e?.message || "Verification check failed.")
    } finally {
      setHealingAccountId(null)
    }
  }

  const handleFleetHeal = async () => {
    setIsFleetHealing(true)
    try {
      const res = await fleetHeal()
      toast.success(`Fleet Health Sweep Complete: ${res.healed_count} account(s) auto-healed`, {
        description: `Scanned ${res.total_scanned} senders. ${res.attention_count} require attention.`,
      })
      mutateFleetSummary()
    } catch (e: any) {
      toast.error(e.message || "Fleet heal failed")
    } finally {
      setIsFleetHealing(false)
    }
  }

  const handleToggleWarmup = async (id: string, currentWarmup: boolean) => {
    if (togglingWarmupIds.has(id)) return
    setTogglingWarmupIds((prev) => new Set(prev).add(id))
    try {
      const nextWarmup = !currentWarmup
      await toggleWarmup(id, nextWarmup)
      toast.success(nextWarmup ? "Safe Warmup Activated" : "Warmup Mode Deactivated", {
        description: nextWarmup
          ? "Daily connection requests will ramp safely to protect account safety."
          : "Account will use full standard daily limits.",
      })
    } catch (e: any) {
      toast.error(e.message || "Failed to update warmup mode")
    } finally {
      setTogglingWarmupIds((prev) => {
        const next = new Set(prev)
        next.delete(id)
        return next
      })
    }
  }

  const handleApplyBatchTag = async () => {
    const trimmed = batchTagInput.trim()
    if (!trimmed) return
    setIsBatchProcessing(true)
    try {
      const ids = Array.from(selectedAccounts)
      const res = await fetchWithAuth("/api/elein/accounts/bulk/add-tag", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ account_ids: ids, tag: trimmed }),
      })
      if (!res.ok) {
        const err = await res.json().catch(() => null)
        throw new Error(err?.detail || "Failed to add batch tag")
      }
      toast.success(`Tag '${trimmed}' applied to ${ids.length} account${ids.length !== 1 ? "s" : ""}`)
      useHRAccountsStore.setState((state) => ({
        accounts: state.accounts.map((a) =>
          ids.includes(a.id)
            ? {
                ...a,
                tags: (a.tags || []).some((t) => t.toLowerCase() === trimmed.toLowerCase())
                  ? a.tags
                  : [...(a.tags || []), trimmed],
              }
            : a
        ),
      }))
      setBatchTagInput("")
      setShowBatchTagInput(false)
    } catch (e: any) {
      toast.error(e?.message || "Failed to apply batch tag")
    } finally {
      setIsBatchProcessing(false)
    }
  }

  const sortedAccounts = useMemo(() => {
    return [...accounts].sort((a, b) => {
      const levelOrder: Record<string, number> = { critical: 0, warning: 1, watch: 2, healthy: 3, loading: 4 }
      const aLevel = computeSafetyIndicatorLocally(a.accountStatus).level
      const bLevel = computeSafetyIndicatorLocally(b.accountStatus).level
      return (levelOrder[aLevel] ?? 4) - (levelOrder[bLevel] ?? 4)
    })
  }, [accounts])

  const fleetStats = useMemo(
    () => computeFleetStats(accounts, safeUsageData),
    [accounts, safeUsageData]
  )

  const challengeTarget = useMemo(
    () => getAttentionBannerTarget(accounts, "CHALLENGE_REQUIRED"),
    [accounts]
  )
  const expiredTarget = useMemo(
    () => getAttentionBannerTarget(accounts, "DISCONNECTED"),
    [accounts]
  )

  const allAccountTags = useMemo(() => {
    const map = new Map<string, string>()
    for (const acc of accounts) {
      for (const t of acc.tags || []) {
        const trimmed = t.trim()
        if (!trimmed) continue
        const key = trimmed.toLowerCase()
        if (!map.has(key)) map.set(key, trimmed)
      }
    }
    return Array.from(map.values()).sort((a, b) => a.localeCompare(b))
  }, [accounts])

  useEffect(() => {
    if (!tagFilter) return
    const stillExists = allAccountTags.some((t) => t.toLowerCase() === tagFilter.toLowerCase())
    if (!stillExists) setTagFilter(null)
  }, [allAccountTags, tagFilter])

  const filteredAccounts = useMemo(
    () =>
      filterAccountsList(sortedAccounts, {
        statusFilter,
        searchQuery,
        tagFilter,
      }),
    [sortedAccounts, searchQuery, statusFilter, tagFilter]
  )

  const toggleSelect = (id: string) => {
    const next = new Set(selectedAccounts)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    setSelectedAccounts(next)
  }

  const isAllFilteredSelected =
    filteredAccounts.length > 0 && filteredAccounts.every((a) => selectedAccounts.has(a.id))
  const isSomeFilteredSelected =
    filteredAccounts.some((a) => selectedAccounts.has(a.id)) && !isAllFilteredSelected

  const handleToggleSelectAll = () => {
    if (isAllFilteredSelected) {
      const next = new Set(selectedAccounts)
      filteredAccounts.forEach((a) => next.delete(a.id))
      setSelectedAccounts(next)
    } else {
      const next = new Set(selectedAccounts)
      filteredAccounts.forEach((a) => next.add(a.id))
      setSelectedAccounts(next)
    }
  }

  const toggleExpand = (id: string) => {
    const next = new Set(expandedAccounts)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    setExpandedAccounts(next)
  }

  const activeRadarAccountId =
    radarAccountId && accounts.some((a) => a.id === radarAccountId)
      ? radarAccountId
      : (accounts[0]?.id || null)

  const displayHealthScore = fleetSummary?.fleet_health_score ?? fleetStats.healthScore
  const capacityPct =
    fleetStats.totalCapacity > 0
      ? Math.min(100, Math.round((fleetStats.totalConnectsToday / fleetStats.totalCapacity) * 100))
      : 0

  const sidebarViews: Array<{
    id: AccountsViewFilter
    label: string
    icon: typeof Users
    count: number
    urgent?: boolean
  }> = [
    { id: "all", label: "All Accounts", icon: Users, count: accounts.length },
    { id: "active", label: "Active Fleet", icon: Activity, count: fleetStats.active },
    {
      id: "action_required",
      label: "Needs Attention",
      icon: ShieldAlert,
      count: fleetStats.actionRequiredCount,
      urgent: fleetStats.actionRequiredCount > 0,
    },
    { id: "warmup", label: "Warmup & Safety", icon: TrendingUp, count: fleetStats.warmup },
  ]

  const handleSelectSidebarView = (viewId: AccountsViewFilter) => {
    setStatusFilter(viewId)
    if (viewId === "warmup" && accounts.length > 0) {
      setShowRadarDrawer(true)
    }
  }

  const handleSidebarKeyDown = (e: React.KeyboardEvent) => {
    const currentIndex = sidebarViews.findIndex((v) => v.id === statusFilter)
    if (currentIndex === -1) return
    let nextIndex = -1
    if (e.key === "ArrowDown") {
      e.preventDefault()
      nextIndex = (currentIndex + 1) % sidebarViews.length
    } else if (e.key === "ArrowUp") {
      e.preventDefault()
      nextIndex = (currentIndex - 1 + sidebarViews.length) % sidebarViews.length
    } else if (e.key === "Home") {
      e.preventDefault()
      nextIndex = 0
    } else if (e.key === "End") {
      e.preventDefault()
      nextIndex = sidebarViews.length - 1
    }
    if (nextIndex >= 0) {
      const target = sidebarViews[nextIndex]
      handleSelectSidebarView(target.id)
      document.getElementById(`accounts-nav-${target.id}`)?.focus()
    }
  }

  return (
    <div className="flex h-full min-h-full w-full bg-background text-foreground overflow-hidden font-sans">
      {/* ─── COLUMN 2: COLLAPSIBLE ACCOUNTS SECONDARY SIDEBAR (DESKTOP) ─── */}
      <aside
        className={cn(
          "hidden md:flex flex-col border-r border-sidebar-border bg-sidebar transition-all duration-300 ease-in-out shrink-0 z-10",
          isNavOpen ? "w-[240px]" : "w-16"
        )}
      >
        <div className="h-[56px] flex items-center justify-between px-4 border-b border-sidebar-border shrink-0">
          {isNavOpen ? (
            <div className="flex items-center gap-2 font-semibold text-[13px] tracking-widest uppercase text-sidebar-foreground min-w-0">
              <Users size={15} strokeWidth={1.75} className="shrink-0 text-primary" />
              <span className="truncate">ACCOUNTS</span>
            </div>
          ) : (
            <button
              type="button"
              aria-label="Expand Accounts navigation"
              className="w-full flex justify-center cursor-pointer text-sidebar-foreground/80 hover:text-sidebar-foreground transition-colors"
              onClick={() => setIsNavOpen(true)}
            >
              <Users size={16} strokeWidth={1.75} />
            </button>
          )}

          {isNavOpen && (
            <button
              type="button"
              onClick={() => setIsNavOpen(false)}
              className="p-1 text-sidebar-foreground/75 hover:text-sidebar-foreground transition-colors cursor-pointer"
              title="Collapse Accounts Sidebar"
              aria-label="Collapse Accounts navigation"
            >
              <ChevronLeft size={16} />
            </button>
          )}
        </div>

        <nav
          role="tablist"
          aria-orientation="vertical"
          aria-label="Accounts Views"
          onKeyDown={handleSidebarKeyDown}
          className="flex-1 overflow-y-auto custom-scrollbar py-3 px-3 space-y-5"
        >
          <div className="space-y-1">
            {isNavOpen && (
              <p className="px-3 text-[11px] font-semibold text-sidebar-foreground/70 uppercase tracking-widest mb-2">
                Fleet Views
              </p>
            )}
            <div className="space-y-[1px]">
              {sidebarViews.map((view) => {
                const Icon = view.icon
                const isActive = statusFilter === view.id
                return isNavOpen ? (
                  <button
                    key={view.id}
                    id={`accounts-nav-${view.id}`}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    tabIndex={isActive ? 0 : -1}
                    onClick={() => handleSelectSidebarView(view.id)}
                    className={cn(
                      "w-full flex items-center justify-between px-3 py-2 rounded-lg text-xs font-medium transition-colors cursor-pointer text-left",
                      isActive
                        ? "bg-sidebar-accent text-sidebar-foreground font-semibold"
                        : "text-sidebar-foreground/80 hover:text-sidebar-foreground hover:bg-sidebar-accent/40"
                    )}
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <Icon
                        size={15}
                        strokeWidth={1.5}
                        className={cn(
                          "shrink-0",
                          isActive
                            ? "text-primary"
                            : view.urgent
                              ? "text-destructive"
                              : "text-sidebar-foreground/80"
                        )}
                      />
                      <span className="truncate">{view.label}</span>
                    </div>
                    <span
                      className={cn(
                        "text-[11px] px-2 py-0.5 rounded font-medium tabular-nums shrink-0 border",
                        view.urgent
                          ? "bg-destructive/10 text-destructive border-destructive/20"
                          : isActive
                            ? "bg-background text-foreground border-border"
                            : "bg-muted/70 text-muted-foreground border-border/60"
                      )}
                    >
                      {view.count}
                    </span>
                  </button>
                ) : (
                  <button
                    key={view.id}
                    id={`accounts-nav-${view.id}`}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    tabIndex={isActive ? 0 : -1}
                    title={`${view.label} (${view.count})`}
                    onClick={() => handleSelectSidebarView(view.id)}
                    className={cn(
                      "w-full flex justify-center py-2.5 rounded-lg transition-colors cursor-pointer relative",
                      isActive
                        ? "bg-sidebar-accent text-primary font-semibold"
                        : "text-sidebar-foreground/80 hover:text-sidebar-foreground hover:bg-sidebar-accent/40"
                    )}
                  >
                    <Icon size={15} strokeWidth={1.5} className={view.urgent && !isActive ? "text-destructive" : ""} />
                  </button>
                )
              })}
            </div>
          </div>

          <div className="space-y-1 pt-2 border-t border-sidebar-border/70">
            {isNavOpen && (
              <p className="px-3 text-[11px] font-semibold text-sidebar-foreground/70 uppercase tracking-widest mb-2">
                Infrastructure
              </p>
            )}
            <div className="space-y-[1px]">
              <button
                type="button"
                onClick={() => setShowProxyModal(true)}
                title="Proxy Pool"
                className={cn(
                  "w-full flex items-center rounded-lg text-xs font-medium text-sidebar-foreground/80 hover:text-sidebar-foreground hover:bg-sidebar-accent/40 transition-colors cursor-pointer",
                  isNavOpen ? "gap-3 px-3 py-2 text-left" : "justify-center py-2.5"
                )}
              >
                <Server size={15} strokeWidth={1.5} className="shrink-0" />
                {isNavOpen && <span className="truncate">Proxy Pool</span>}
              </button>

              <button
                type="button"
                onClick={() => setShowPodStudioModal(true)}
                title="Sender Pods"
                className={cn(
                  "w-full flex items-center rounded-lg text-xs font-medium text-sidebar-foreground/80 hover:text-sidebar-foreground hover:bg-sidebar-accent/40 transition-colors cursor-pointer",
                  isNavOpen ? "gap-3 px-3 py-2 text-left" : "justify-center py-2.5"
                )}
              >
                <Layers size={15} strokeWidth={1.5} className="shrink-0" />
                {isNavOpen && <span className="truncate">Sender Pods</span>}
              </button>

              {accounts.length > 0 && (
                <button
                  type="button"
                  onClick={handleFleetHeal}
                  disabled={isFleetHealing}
                  title="Auto-Heal Sweep"
                  className={cn(
                    "w-full flex items-center rounded-lg text-xs font-medium text-sidebar-foreground/80 hover:text-sidebar-foreground hover:bg-sidebar-accent/40 transition-colors cursor-pointer disabled:opacity-50",
                    isNavOpen ? "gap-3 px-3 py-2 text-left" : "justify-center py-2.5"
                  )}
                >
                  <RefreshCw size={15} strokeWidth={1.5} className={cn("shrink-0", isFleetHealing && "animate-spin")} />
                  {isNavOpen && <span className="truncate">{isFleetHealing ? "Scanning..." : "Auto-Heal Sweep"}</span>}
                </button>
              )}
            </div>
          </div>
        </nav>

        <div className="p-3 border-t border-sidebar-border shrink-0">
          {isNavOpen ? (
            <div className="px-3 py-2 rounded-lg bg-sidebar-accent/50 border border-sidebar-border/80 flex items-center justify-between text-xs">
              <span className="text-sidebar-foreground/80 font-medium">{planLabel}</span>
              <span className="font-mono tabular-nums text-sidebar-foreground font-semibold">
                {accounts.length}/{maxAccounts} seats
              </span>
            </div>
          ) : (
            <div
              className="py-1.5 text-center text-[11px] font-mono tabular-nums text-sidebar-foreground/80"
              title={`${accounts.length}/${maxAccounts} seats (${planLabel})`}
            >
              {accounts.length}/{maxAccounts}
            </div>
          )}
        </div>
      </aside>

      {/* ─── COLUMN 3: MAIN ACCOUNTS WORKSPACE CANVAS ─── */}
      <div className="flex-1 min-w-0 h-full flex flex-col overflow-hidden bg-background">
        {/* Sticky 56px Top Breadcrumb Header */}
        <header className="h-[56px] border-b border-sidebar-border bg-sidebar/30 backdrop-blur-xs px-4 sm:px-6 flex items-center justify-between gap-3 shrink-0 z-10">
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-xs font-medium text-muted-foreground whitespace-nowrap">Linked Accounts</span>
            <span className="text-muted-foreground/40 text-xs">/</span>
            <h1 className="text-xs font-semibold text-foreground tracking-tight truncate">
              {VIEW_LABELS[statusFilter] || "All Accounts"}
            </h1>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <div
              className="hidden sm:inline-flex items-center gap-1.5 h-8 px-2.5 rounded-lg border border-border bg-card text-xs tabular-nums whitespace-nowrap shrink-0"
              title={`${accounts.length} of ${maxAccounts} LinkedIn sender seats used on ${planLabel} plan`}
            >
              <span className="font-mono font-medium text-foreground">
                {accounts.length}/{maxAccounts} seats
              </span>
              <span className="text-muted-foreground">&middot;</span>
              <span className="text-[11px] font-semibold text-primary">{planLabel}</span>
            </div>

            <button
              type="button"
              onClick={() => setShowProxyModal(true)}
              className="hidden lg:inline-flex h-8 px-3 rounded-lg border border-border bg-card hover:bg-muted text-xs font-medium text-foreground items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors cursor-pointer"
              title="Manage residential proxy pools"
            >
              <Server size={13} className="text-muted-foreground" />
              <span>Proxy Pool</span>
            </button>

            <button
              type="button"
              onClick={() => setShowPodStudioModal(true)}
              className="hidden lg:inline-flex h-8 px-3 rounded-lg border border-border bg-card hover:bg-muted text-xs font-medium text-foreground items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors cursor-pointer"
              title="Configure multi-sender pods and failover"
            >
              <Layers size={13} className="text-muted-foreground" />
              <span>Sender Pods</span>
            </button>

            <button
              type="button"
              onClick={handleConnectClick}
              className="h-8 px-3.5 rounded-lg bg-primary hover:bg-primary/90 text-primary-foreground font-semibold text-xs transition-colors cursor-pointer inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 shadow-2xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
            >
              <Plus size={14} />
              <span>Connect Account</span>
            </button>
          </div>
        </header>

        {/* Mobile Navigation (< md) */}
        <div className="md:hidden border-b border-sidebar-border bg-sidebar px-4 py-2.5 shrink-0 space-y-2">
          <div className="flex items-center justify-between text-xs">
            <span className="text-[11px] font-semibold uppercase tracking-widest text-sidebar-foreground/80">
              Accounts · {accounts.length}/{maxAccounts} seats ({planLabel})
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setShowProxyModal(true)}
                className="h-7 px-2 rounded-md border border-border bg-card text-[11px] font-medium text-foreground inline-flex items-center gap-1 whitespace-nowrap"
              >
                <Server size={11} />
                <span>Proxies</span>
              </button>
              <button
                type="button"
                onClick={() => setShowPodStudioModal(true)}
                className="h-7 px-2 rounded-md border border-border bg-card text-[11px] font-medium text-foreground inline-flex items-center gap-1 whitespace-nowrap"
              >
                <Layers size={11} />
                <span>Pods</span>
              </button>
            </div>
          </div>
          <div className="flex gap-1.5 overflow-x-auto pb-1 no-scrollbar">
            {sidebarViews.map((view) => {
              const Icon = view.icon
              const isActive = statusFilter === view.id
              return (
                <button
                  key={view.id}
                  type="button"
                  onClick={() => handleSelectSidebarView(view.id)}
                  className={cn(
                    "flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium shrink-0 transition-colors cursor-pointer",
                    isActive
                      ? "bg-sidebar-accent text-sidebar-foreground font-semibold"
                      : "text-sidebar-foreground/80 hover:text-sidebar-foreground hover:bg-sidebar-accent/40"
                  )}
                >
                  <Icon size={13} strokeWidth={1.5} className={isActive ? "text-primary" : view.urgent ? "text-destructive" : ""} />
                  <span>{view.label}</span>
                  <span className="text-[11px] opacity-80 tabular-nums">{view.count}</span>
                </button>
              )
            })}
          </div>
        </div>

        {/* Main Scrollable Workspace Canvas */}
        <div className="flex-1 min-w-0 overflow-y-auto custom-scrollbar px-4 sm:px-6 lg:px-8 py-6 pb-24">
          <div className="max-w-[1200px] mx-auto space-y-6">
            {/* ─── FETCH ERROR BANNER ─── */}
            {error && (
              <div
                role="alert"
                className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-4 rounded-xl border border-destructive/30 bg-destructive/5 text-destructive"
              >
                <div className="flex items-start sm:items-center gap-3 min-w-0">
                  <AlertCircle size={16} className="shrink-0 mt-0.5 sm:mt-0" />
                  <div className="min-w-0">
                    <p className="text-xs font-semibold">Failed to load LinkedIn accounts</p>
                    <p className="text-xs text-muted-foreground mt-0.5 break-words">{error}</p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => fetchAccounts(activeWorkspaceId)}
                  disabled={isLoading}
                  className="h-8 px-3 rounded-lg border border-destructive/30 bg-card hover:bg-muted text-foreground text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw size={12} className={isLoading ? "animate-spin" : ""} />
                  <span>Retry</span>
                </button>
              </div>
            )}

            {/* ─── VITAL SUMMARY STRIP ─── */}
            {accounts.length > 0 && (
              <section
                aria-label="Fleet summary"
                className="grid grid-cols-1 sm:grid-cols-3 divide-y sm:divide-y-0 sm:divide-x divide-border border border-border rounded-xl bg-card"
              >
                <div className="px-5 py-4">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">Senders</span>
                    <span className="text-[11px] text-muted-foreground tabular-nums">{fleetStats.warmup} warming</span>
                  </div>
                  <div className="mt-1.5 flex items-baseline gap-1.5 tabular-nums">
                    <span className="text-2xl font-semibold tracking-tight text-foreground">{fleetStats.active}</span>
                    <span className="text-xs text-muted-foreground">/ {fleetStats.total} active</span>
                  </div>
                </div>

                <div className="px-5 py-4">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">Today&apos;s Outbound</span>
                    <span className="text-[11px] text-muted-foreground tabular-nums">{capacityPct}% of {fleetStats.totalCapacity} cap</span>
                  </div>
                  <div className="mt-1.5 flex items-baseline gap-1.5 tabular-nums">
                    <span className="text-2xl font-semibold tracking-tight text-foreground">{fleetStats.totalConnectsToday}</span>
                    <span className="text-xs text-muted-foreground">connects · {fleetStats.totalMessagesToday} messages</span>
                  </div>
                </div>

                <div className="px-5 py-4">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">Fleet Health</span>
                    <span className="inline-flex items-center gap-1.5 text-[11px] text-muted-foreground">
                      <span
                        className={cn(
                          "size-1.5 rounded-full",
                          fleetStats.degradedSenders > 0 ? "bg-destructive" : "bg-[var(--success)]"
                        )}
                      />
                      <span>{fleetStats.degradedSenders > 0 ? "Attention" : "Operational"}</span>
                    </span>
                  </div>
                  <div className="mt-1.5 flex flex-wrap items-baseline gap-x-2 gap-y-0.5 tabular-nums">
                    <span className={cn("text-2xl font-semibold tracking-tight", fleetStats.degradedSenders > 0 ? "text-destructive" : "text-foreground")}>
                      {displayHealthScore}%
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {fleetStats.challenges > 0
                        ? `${fleetStats.challenges} challenge required`
                        : fleetStats.expired > 0
                          ? `${fleetStats.expired} session disconnected`
                          : fleetStats.degradedSenders > 0
                            ? `${fleetStats.degradedSenders} need attention`
                            : "All senders healthy"}
                    </span>
                  </div>
                </div>
              </section>
            )}

            {/* ─── OPTIONAL EXPANDABLE WARMUP RADAR ─── */}
            <AnimatePresence>
              {showRadarDrawer && accounts.length > 0 && (
                <motion.div
                  initial={prefersReducedMotion ? { opacity: 1 } : { opacity: 0, height: 0 }}
                  animate={{ opacity: 1, height: "auto" }}
                  exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, height: 0 }}
                  transition={{ duration: prefersReducedMotion ? 0 : 0.2 }}
                  className="overflow-hidden"
                >
                  <div className="border border-border rounded-xl bg-card p-4">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between pb-3 mb-3 border-b border-border gap-2">
                      <div className="flex items-center gap-3 flex-wrap">
                        <div className="flex items-center gap-2">
                          <TrendingUp size={15} className="text-foreground" />
                          <h2 className="text-sm font-semibold text-foreground">Warmup &amp; Safety Radar</h2>
                        </div>

                        {accounts.length > 1 && (
                          <div className="flex items-center gap-1 overflow-x-auto max-w-md">
                            {accounts.map((acc) => (
                              <button
                                key={acc.id}
                                type="button"
                                onClick={() => setRadarAccountId(acc.id)}
                                className={cn(
                                  "px-2.5 py-1 rounded-md text-[11px] font-medium transition-colors shrink-0 border cursor-pointer flex items-center gap-1.5",
                                  activeRadarAccountId === acc.id
                                    ? "bg-foreground text-background border-foreground"
                                    : "bg-background text-muted-foreground border-border hover:text-foreground"
                                )}
                              >
                                <span>{acc.name}</span>
                                {acc.isWarmup && (
                                  <span className="w-1.5 h-1.5 rounded-full bg-[var(--success)]" />
                                )}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>

                      <button
                        type="button"
                        onClick={() => setShowRadarDrawer(false)}
                        className="w-7 h-7 rounded-md text-muted-foreground hover:text-foreground hover:bg-muted flex items-center justify-center transition-colors cursor-pointer self-end sm:self-auto"
                        aria-label="Close warmup radar"
                      >
                        <X size={14} />
                      </button>
                    </div>
                    <Day1OutreachHealthRadar accountId={activeRadarAccountId} />
                  </div>
                </motion.div>
              )}
            </AnimatePresence>

            {/* ─── ATTENTION BANNERS (Names Targeted Account & Count) ─── */}
            {challengeTarget.count > 0 && challengeTarget.primary && (
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-4 rounded-xl border border-destructive/30 bg-destructive/5">
                <div className="flex items-start sm:items-center gap-3 min-w-0">
                  <ShieldAlert size={16} className="text-destructive shrink-0 mt-0.5 sm:mt-0" />
                  <div className="min-w-0">
                    <p className="text-xs font-semibold text-destructive">
                      {challengeTarget.count} account{challengeTarget.count !== 1 ? "s require" : " requires"} LinkedIn verification ({challengeTarget.namesSummary})
                    </p>
                    <p className="text-xs text-muted-foreground mt-0.5">
                      Complete the LinkedIn checkpoint in your browser, then verify or renew cookies for{" "}
                      <strong className="text-foreground">{challengeTarget.primary.name}</strong>
                      {challengeTarget.count > 1 ? ` (1 of ${challengeTarget.count}).` : "."}
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-2 flex-wrap shrink-0">
                  {challengeTarget.count > 1 && (
                    <button
                      type="button"
                      onClick={() => setStatusFilter("action_required")}
                      className="h-8 px-2.5 rounded-lg border border-border bg-card text-foreground hover:bg-muted text-xs font-medium transition-colors cursor-pointer whitespace-nowrap"
                    >
                      View All ({challengeTarget.count})
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => challengeTarget.primary && handleVerifySession(challengeTarget.primary.id)}
                    disabled={healingAccountId !== null}
                    className="h-8 px-3 rounded-lg border border-border bg-card text-foreground hover:bg-muted text-xs font-medium transition-colors cursor-pointer disabled:opacity-50 inline-flex items-center gap-1.5 whitespace-nowrap"
                  >
                    <RefreshCw size={12} className={healingAccountId === challengeTarget.primary.id ? "animate-spin" : ""} />
                    <span>Verify {challengeTarget.primary.name}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => challengeTarget.primary && setRenewAccountId(challengeTarget.primary.id)}
                    className="h-8 px-3 rounded-lg bg-destructive text-destructive-foreground text-xs font-medium hover:bg-destructive/90 transition-colors cursor-pointer whitespace-nowrap"
                  >
                    Renew {challengeTarget.primary.name}
                  </button>
                </div>
              </div>
            )}

            {expiredTarget.count > 0 && expiredTarget.primary && (
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-4 rounded-xl border border-destructive/30 bg-destructive/5">
                <div className="flex items-start sm:items-center gap-3 min-w-0">
                  <AlertCircle size={16} className="text-destructive shrink-0 mt-0.5 sm:mt-0" />
                  <div className="min-w-0">
                    <p className="text-xs font-semibold text-destructive">
                      {expiredTarget.count} account{expiredTarget.count !== 1 ? "s have" : " has"} an expired session ({expiredTarget.namesSummary})
                    </p>
                    <p className="text-xs text-muted-foreground mt-0.5">
                      Renew session cookies for <strong className="text-foreground">{expiredTarget.primary.name}</strong>
                      {expiredTarget.count > 1 ? ` (1 of ${expiredTarget.count}) ` : " "}
                      to resume automated outreach.
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  {expiredTarget.count > 1 && (
                    <button
                      type="button"
                      onClick={() => setStatusFilter("action_required")}
                      className="h-8 px-2.5 rounded-lg border border-border bg-card text-foreground hover:bg-muted text-xs font-medium transition-colors cursor-pointer whitespace-nowrap"
                    >
                      View All ({expiredTarget.count})
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => expiredTarget.primary && setRenewAccountId(expiredTarget.primary.id)}
                    className="h-8 px-3 rounded-lg bg-destructive text-destructive-foreground text-xs font-medium hover:bg-destructive/90 transition-colors shrink-0 cursor-pointer whitespace-nowrap"
                  >
                    Renew {expiredTarget.primary.name}
                  </button>
                </div>
              </div>
            )}

            {/* ─── FILTER TABS & SEARCH TOOLBAR ─── */}
            {accounts.length > 0 && (
              <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3">
                <div className="flex items-center gap-2 flex-wrap">
                  <div
                    role="tablist"
                    aria-label="Filter accounts by status"
                    className="inline-flex items-center p-1 rounded-lg bg-muted/60 border border-border overflow-x-auto max-w-full"
                  >
                    {[
                      { id: "all", label: "All", count: accounts.length },
                      { id: "active", label: "Active", count: fleetStats.active },
                      { id: "warmup", label: "Warmup", count: fleetStats.warmup },
                      { id: "paused", label: "Paused", count: fleetStats.manual },
                      {
                        id: "action_required",
                        label: "Needs Attention",
                        count: fleetStats.actionRequiredCount,
                        urgent: fleetStats.actionRequiredCount > 0,
                      },
                    ].map((tab) => {
                      const isSelectedTab = statusFilter === tab.id
                      return (
                        <button
                          key={tab.id}
                          type="button"
                          role="tab"
                          aria-selected={isSelectedTab}
                          onClick={() => setStatusFilter(tab.id as AccountsViewFilter)}
                          className={cn(
                            "h-7 px-2.5 rounded-md text-xs font-medium transition-colors flex items-center gap-1.5 shrink-0 whitespace-nowrap cursor-pointer",
                            isSelectedTab
                              ? "bg-card text-foreground shadow-2xs"
                              : tab.urgent
                                ? "text-destructive hover:text-destructive"
                                : "text-muted-foreground hover:text-foreground"
                          )}
                        >
                          <span>{tab.label}</span>
                          <span
                            className={cn(
                              "text-[11px] tabular-nums",
                              isSelectedTab
                                ? "text-muted-foreground"
                                : tab.urgent
                                  ? "text-destructive font-semibold"
                                  : "text-muted-foreground/75"
                            )}
                          >
                            {tab.count}
                          </span>
                        </button>
                      )
                    })}
                  </div>

                  <button
                    type="button"
                    onClick={() => setShowRadarDrawer((prev) => !prev)}
                    className={cn(
                      "h-8 px-2.5 rounded-lg border text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap cursor-pointer transition-colors",
                      showRadarDrawer
                        ? "bg-muted border-foreground/20 text-foreground"
                        : "border-border bg-card text-muted-foreground hover:text-foreground hover:bg-muted/50"
                    )}
                  >
                    <TrendingUp size={12} />
                    <span>{showRadarDrawer ? "Hide Radar" : "Warmup Radar"}</span>
                  </button>
                </div>

                <div className="flex items-center gap-2 flex-wrap">
                  {tagFilter && (
                    <button
                      type="button"
                      onClick={() => setTagFilter(null)}
                      className="h-9 px-2.5 rounded-lg bg-foreground text-background text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer hover:opacity-90 transition-opacity"
                      title={`Clear "${tagFilter}" filter`}
                    >
                      <Tag size={11} />
                      <span className="truncate max-w-[140px]">{tagFilter}</span>
                      <X size={11} className="opacity-75" />
                    </button>
                  )}

                  <div className="relative flex-1 sm:w-64 sm:flex-none">
                    <Search size={13} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground pointer-events-none" />
                    <input
                      type="search"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="Search sender, URL, or tag..."
                      aria-label="Search accounts"
                      className="w-full h-9 pl-8 pr-8 text-xs rounded-lg bg-card border border-border text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-foreground/30"
                    />
                    {searchQuery && (
                      <button
                        type="button"
                        onClick={() => setSearchQuery("")}
                        aria-label="Clear search"
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground cursor-pointer p-0.5"
                      >
                        <X size={12} />
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* ─── MAIN ACCOUNTS LIST / LOADING SKELETON / EMPTY STATE ─── */}
            {(!hasLoaded || isLoading) && accounts.length === 0 && !error ? (
              <div className="space-y-4 motion-safe:animate-pulse" aria-label="Loading linked accounts">
                <div className="grid grid-cols-1 sm:grid-cols-3 divide-y sm:divide-y-0 sm:divide-x divide-border border border-border rounded-xl bg-card">
                  {[0, 1, 2].map((i) => (
                    <div key={i} className="px-5 py-4 space-y-2">
                      <div className="h-3 w-20 rounded bg-muted" />
                      <div className="h-7 w-28 rounded bg-muted" />
                    </div>
                  ))}
                </div>
                <div className="border border-border rounded-xl bg-card divide-y divide-border w-full">
                  <div className="px-4 py-3 bg-muted/30 rounded-t-xl">
                    <div className="h-3 w-36 rounded bg-muted" />
                  </div>
                  {[0, 1].map((row) => (
                    <div key={row} className="px-4 py-4 flex items-center justify-between gap-4">
                      <div className="flex items-center gap-3">
                        <div className="w-4 h-4 rounded bg-muted" />
                        <div className="w-8 h-8 rounded-lg bg-muted" />
                        <div className="space-y-1.5">
                          <div className="h-3.5 w-44 rounded bg-muted" />
                          <div className="h-2.5 w-28 rounded bg-muted" />
                        </div>
                      </div>
                      <div className="h-7 w-20 rounded bg-muted" />
                    </div>
                  ))}
                </div>
              </div>
            ) : accounts.length === 0 && !error ? (
              <div className="my-10 max-w-md mx-auto rounded-xl border border-border bg-card p-8 text-center">
                <div className="w-10 h-10 rounded-lg border border-border bg-muted/50 text-foreground flex items-center justify-center mx-auto mb-4">
                  <Linkedin size={18} />
                </div>
                <h2 className="text-sm font-semibold text-foreground">No LinkedIn accounts connected</h2>
                <p className="text-xs text-muted-foreground mt-1.5 leading-relaxed">
                  Connect your profile with the Ele-in Chrome Extension to run safe, human-paced outreach.
                </p>
                <p className="text-[11px] text-muted-foreground mt-4 mb-5">
                  1. Install extension &nbsp;&middot;&nbsp; 2. Open LinkedIn &nbsp;&middot;&nbsp; 3. 1-click sync
                </p>
                <div className="flex flex-wrap items-center justify-center gap-2.5">
                  <button
                    type="button"
                    onClick={handleConnectClick}
                    className="h-9 px-4 rounded-lg bg-primary hover:bg-primary/90 text-primary-foreground font-semibold text-xs transition-colors cursor-pointer inline-flex items-center gap-1.5 shadow-2xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
                  >
                    <Plus size={14} />
                    <span>Connect Account</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowMotionModal(true)}
                    className="h-9 px-3.5 rounded-lg border border-border bg-card hover:bg-muted text-foreground font-medium text-xs transition-colors cursor-pointer inline-flex items-center gap-1.5"
                  >
                    <Film size={13} className="text-primary" />
                    <span>See Sender Rotation</span>
                  </button>
                </div>
              </div>
            ) : accounts.length === 0 && error ? null : filteredAccounts.length === 0 ? (
              <div className="border border-border rounded-xl bg-card py-16 text-center">
                <p className="text-xs text-muted-foreground">No accounts match your current filter or search.</p>
                <button
                  type="button"
                  onClick={() => {
                    setSearchQuery("")
                    setStatusFilter("all")
                    setTagFilter(null)
                  }}
                  className="mt-2.5 text-xs font-medium text-foreground underline underline-offset-4 hover:opacity-80 cursor-pointer"
                >
                  Reset filters
                </button>
              </div>
            ) : (
              <div className="border border-border rounded-xl bg-card divide-y divide-border w-full">
                {/* Aligned Table Header / Contextual Selection Bar */}
                {selectedAccounts.size > 0 ? (() => {
                  const selectedList = accounts.filter((a) => selectedAccounts.has(a.id))
                  const hasActiveSelected = selectedList.some((a) => (a.accountStatus || "").toUpperCase() === "ACTIVE")
                  const hasPausedSelected = selectedList.some((a) => isAccountPaused(a.accountStatus))
                  return (
                    <div className="px-4 py-2 bg-muted/40 rounded-t-xl flex items-center justify-between gap-3 flex-wrap min-h-[42px]">
                      <div className="flex items-center gap-3">
                        <input
                          type="checkbox"
                          checked={isAllFilteredSelected}
                          ref={(input) => {
                            if (input) input.indeterminate = isSomeFilteredSelected
                          }}
                          onChange={handleToggleSelectAll}
                          aria-label={`Select all visible accounts (${filteredAccounts.length})`}
                          className="w-4 h-4 rounded border-border accent-foreground bg-background cursor-pointer"
                        />
                        <span className="text-xs font-medium text-foreground tabular-nums">
                          {selectedAccounts.size} selected
                        </span>
                      </div>

                      <div className="flex items-center gap-1.5 flex-wrap">
                        {hasActiveSelected && (
                          <button
                            type="button"
                            disabled={isBatchProcessing}
                            onClick={async () => {
                              const ids = Array.from(selectedAccounts)
                              setIsBatchProcessing(true)
                              try {
                                const res = await bulkToggleManualMode(ids, "MANUAL_MODE")
                                if (res.failed.length === 0 && res.succeeded.length > 0) {
                                  toast.success(`Paused ${res.succeeded.length} account${res.succeeded.length !== 1 ? "s" : ""}`)
                                } else if (res.succeeded.length > 0) {
                                  toast.warning(`Paused ${res.succeeded.length}, ${res.failed.length} failed`)
                                } else {
                                  toast.error("Failed to pause selected accounts")
                                }
                              } catch (e: any) {
                                toast.error(e?.message || "Failed to pause selected accounts")
                              } finally {
                                setIsBatchProcessing(false)
                              }
                            }}
                            className="h-7 px-2.5 text-xs font-medium rounded-md border border-border bg-card hover:bg-muted text-foreground transition-colors inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                          >
                            {isBatchProcessing ? <RefreshCw size={12} className="animate-spin" /> : <PauseCircle size={12} />}
                            <span>Pause</span>
                          </button>
                        )}

                        {hasPausedSelected && (
                          <button
                            type="button"
                            disabled={isBatchProcessing}
                            onClick={async () => {
                              const ids = Array.from(selectedAccounts)
                              setIsBatchProcessing(true)
                              try {
                                const res = await bulkToggleManualMode(ids, "ACTIVE")
                                if (res.failed.length === 0 && res.succeeded.length > 0) {
                                  toast.success(`Resumed ${res.succeeded.length} account${res.succeeded.length !== 1 ? "s" : ""}`)
                                } else if (res.succeeded.length > 0) {
                                  toast.warning(`Resumed ${res.succeeded.length}, ${res.failed.length} failed`)
                                } else {
                                  toast.error("Failed to resume selected accounts")
                                }
                              } catch (e: any) {
                                toast.error(e?.message || "Failed to resume selected accounts")
                              } finally {
                                setIsBatchProcessing(false)
                              }
                            }}
                            className="h-7 px-2.5 text-xs font-medium rounded-md border border-border bg-card hover:bg-muted text-foreground transition-colors inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                          >
                            {isBatchProcessing ? <RefreshCw size={12} className="animate-spin" /> : <PlayCircle size={12} />}
                            <span>Resume</span>
                          </button>
                        )}

                        {showBatchTagInput ? (
                          <div className="flex items-center gap-1.5 bg-card border border-border rounded-md px-2 h-7">
                            <Tag size={11} className="text-muted-foreground" />
                            <input
                              type="text"
                              value={batchTagInput}
                              onChange={(e) => setBatchTagInput(e.target.value)}
                              onKeyDown={async (e) => {
                                if (e.key === "Enter") {
                                  e.preventDefault()
                                  await handleApplyBatchTag()
                                } else if (e.key === "Escape") {
                                  e.stopPropagation()
                                  setShowBatchTagInput(false)
                                  setBatchTagInput("")
                                }
                              }}
                              placeholder="Tag name..."
                              autoFocus
                              maxLength={50}
                              className="w-24 text-xs bg-transparent text-foreground placeholder:text-muted-foreground focus:outline-none"
                            />
                            <button
                              type="button"
                              disabled={isBatchProcessing || !batchTagInput.trim()}
                              onClick={handleApplyBatchTag}
                              className="text-[11px] font-medium text-foreground hover:underline cursor-pointer disabled:opacity-50"
                            >
                              Apply
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setShowBatchTagInput(false)
                                setBatchTagInput("")
                              }}
                              aria-label="Cancel batch tag"
                              className="text-muted-foreground hover:text-foreground cursor-pointer"
                            >
                              <X size={11} />
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            disabled={isBatchProcessing}
                            onClick={() => setShowBatchTagInput(true)}
                            className="h-7 px-2.5 text-xs font-medium rounded-md border border-border bg-card hover:bg-muted text-foreground transition-colors inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                          >
                            <Tag size={12} />
                            <span>Add Tag</span>
                          </button>
                        )}

                        <button
                          type="button"
                          onClick={() => {
                            setSelectedAccounts(new Set())
                            setShowBatchTagInput(false)
                            setBatchTagInput("")
                          }}
                          className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
                        >
                          Clear
                        </button>
                      </div>
                    </div>
                  )
                })() : (
                  <div className="px-4 py-2.5 bg-muted/30 rounded-t-xl flex items-center justify-between lg:grid lg:grid-cols-[20px_minmax(170px,1fr)_156px_88px_116px_112px] lg:items-center lg:gap-3 text-[11px] font-medium uppercase tracking-wider text-muted-foreground min-h-[42px]">
                    <div className="flex items-center gap-2.5 lg:gap-0">
                      <input
                        type="checkbox"
                        checked={isAllFilteredSelected}
                        ref={(input) => {
                          if (input) input.indeterminate = isSomeFilteredSelected
                        }}
                        onChange={handleToggleSelectAll}
                        aria-label={`Select all visible accounts (${filteredAccounts.length})`}
                        className="w-4 h-4 rounded border-border accent-foreground bg-background cursor-pointer"
                      />
                      <span className="lg:hidden normal-case tracking-normal font-medium text-xs">
                        Select all ({filteredAccounts.length})
                      </span>
                    </div>
                    <span className="hidden lg:block">Sender</span>
                    <span className="hidden lg:block">Status</span>
                    <span className="hidden lg:block">Daily Quota</span>
                    <span className="hidden lg:block">Warmup</span>
                    <span className="hidden lg:block text-right">Actions</span>
                  </div>
                )}

                {filteredAccounts.map((acc, idx) => {
                  const isSelected = selectedAccounts.has(acc.id)
                  const isExpanded = expandedAccounts.has(acc.id)
                  const upperStatus = (acc.accountStatus || "").toUpperCase()
                  const isDisconnected = upperStatus === "DISCONNECTED"
                  const isCritical = CRITICAL_ACCOUNT_STATUSES.has(upperStatus)
                  const isManual = isAccountPaused(upperStatus)
                  const isWarmupToggling = togglingWarmupIds.has(acc.id)
                  const isLast = idx === filteredAccounts.length - 1
                  const statusMeta = getAccountStatusMeta(upperStatus)
                  const safetyInfo = computeSafetyIndicatorLocally(upperStatus)
                  const cooldownInfo = getAccountCooldownInfo(acc)

                  return (
                    <div
                      key={acc.id}
                      className={cn(
                        "group/row px-4 py-3.5 transition-colors",
                        isLast && "rounded-b-xl",
                        isCritical
                          ? "bg-destructive/[0.03]"
                          : isSelected
                            ? "bg-muted/40"
                            : "hover:bg-muted/25"
                      )}
                    >
                      {/* Manual Send Warning */}
                      {acc.manualSendSuspected && (
                        <div className="flex items-center justify-between gap-3 px-3 py-2 mb-3 rounded-lg border border-destructive/30 bg-destructive/5 text-xs text-destructive">
                          <div className="flex items-center gap-2 min-w-0">
                            <AlertCircle size={14} className="shrink-0" />
                            <span className="truncate">
                              Manual activity detected outside Ele-in. Pause manual messaging during active campaigns.
                            </span>
                          </div>
                          <button
                            type="button"
                            onClick={() => clearManualSendWarning(acc.id)}
                            className="text-[11px] font-medium hover:underline shrink-0 cursor-pointer"
                          >
                            Dismiss
                          </button>
                        </div>
                      )}

                      {/* Aligned Grid Row */}
                      <div className="flex flex-col gap-3 lg:grid lg:grid-cols-[20px_minmax(170px,1fr)_156px_88px_116px_112px] lg:items-center lg:gap-3">
                        {/* Column 1: Checkbox + Mobile Sender Identity */}
                        <div className="flex items-start gap-3 lg:contents">
                          <input
                            type="checkbox"
                            checked={isSelected}
                            onChange={() => toggleSelect(acc.id)}
                            aria-label={`Select account ${acc.name || acc.id}`}
                            className="mt-1 lg:mt-0 w-4 h-4 rounded border-border accent-foreground bg-background cursor-pointer shrink-0"
                          />

                          {/* Column 2: Sender Identity */}
                          <div className="flex items-start gap-3 min-w-0 flex-1">
                            <div className="relative shrink-0 mt-0.5">
                              <div className="w-8 h-8 rounded-lg border border-border bg-muted/40 flex items-center justify-center">
                                <Linkedin size={15} className="text-foreground" />
                              </div>
                              <span
                                className={cn(
                                  "absolute -bottom-0.5 -right-0.5 w-2 h-2 rounded-full ring-2 ring-card",
                                  statusMeta.dot
                                )}
                              />
                            </div>

                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5 min-w-0">
                                <span className="text-sm font-medium text-foreground truncate">
                                  {acc.name}
                                </span>
                                {acc.profileUrl && (
                                  <button
                                    type="button"
                                    onClick={() => handleCopyUrl(acc.id, acc.profileUrl)}
                                    className="text-muted-foreground hover:text-foreground transition-colors p-0.5 rounded cursor-pointer shrink-0 opacity-70 hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                                    title="Copy LinkedIn profile URL"
                                    aria-label="Copy LinkedIn profile URL"
                                  >
                                    {copiedUrlId === acc.id ? (
                                      <Check size={12} className="text-[var(--success)]" />
                                    ) : (
                                      <Copy size={12} />
                                    )}
                                  </button>
                                )}
                              </div>

                              {/* Connection & Session Meta */}
                              <div className="flex items-center gap-2 mt-0.5 text-[11px] text-muted-foreground flex-wrap">
                                <span>{acc.proxyId ? "Dedicated Proxy" : "Chrome Extension IP"}</span>
                                {acc.cookieExpiresAt && (() => {
                                  try {
                                    const exp = new Date(acc.cookieExpiresAt).getTime()
                                    if (isNaN(exp)) return null
                                    const days = Math.round((exp - Date.now()) / (1000 * 60 * 60 * 24))
                                    if (isNaN(days)) return null
                                    if (days <= 0) {
                                      return (
                                        <>
                                          <span>&middot;</span>
                                          <button
                                            type="button"
                                            onClick={() => setRenewAccountId(acc.id)}
                                            className="text-destructive font-medium hover:underline cursor-pointer"
                                          >
                                            Cookie expired
                                          </button>
                                        </>
                                      )
                                    }
                                    if (days <= 7) {
                                      return (
                                        <>
                                          <span>&middot;</span>
                                          <button
                                            type="button"
                                            onClick={() => setRenewAccountId(acc.id)}
                                            className="text-[var(--warning)] font-medium hover:underline cursor-pointer"
                                          >
                                            Expires in {days}d
                                          </button>
                                        </>
                                      )
                                    }
                                    return (
                                      <>
                                        <span>&middot;</span>
                                        <span>Session {days}d</span>
                                      </>
                                    )
                                  } catch {
                                    return null
                                  }
                                })()}
                              </div>

                              {/* Cooldown / Quarantine / Session Death Context */}
                              {(cooldownInfo.remaining || cooldownInfo.reason) && (
                                <div
                                  className={cn(
                                    "flex items-center gap-1.5 mt-1 text-[11px] leading-snug flex-wrap",
                                    isCritical ? "text-destructive" : "text-[var(--warning)]"
                                  )}
                                >
                                  <Clock size={11} className="shrink-0" />
                                  {cooldownInfo.remaining && (
                                    <span className="font-medium tabular-nums whitespace-nowrap">
                                      Cooldown: {cooldownInfo.remaining} left
                                    </span>
                                  )}
                                  {cooldownInfo.remaining && cooldownInfo.reason && (
                                    <span className="text-muted-foreground">&middot;</span>
                                  )}
                                  {cooldownInfo.reason && (
                                    <span className="text-muted-foreground break-words">
                                      {cooldownInfo.reason}
                                    </span>
                                  )}
                                </div>
                              )}

                              <AccountTags
                                compact
                                accountId={acc.id}
                                initialTags={acc.tags}
                                availableTags={allAccountTags}
                                activeFilterTag={tagFilter}
                                onTagClick={(tag) => {
                                  setTagFilter((prev) =>
                                    prev && prev.toLowerCase() === tag.toLowerCase() ? null : tag
                                  )
                                }}
                                onTagsChange={(newTags) => {
                                  useHRAccountsStore.setState((state) => ({
                                    accounts: state.accounts.map((a) =>
                                      a.id === acc.id ? { ...a, tags: newTags } : a
                                    ),
                                  }))
                                }}
                              />
                            </div>
                          </div>
                        </div>

                        {/* Mobile Compact Meta Row + Desktop Aligned Columns */}
                        <div className="pl-7 lg:pl-0 flex items-center justify-between gap-4 flex-wrap lg:contents">
                          {/* Column 3: Unified Semantic StatusPill */}
                          <div className="flex items-center min-w-0" title={safetyInfo.desc}>
                            <StatusPill
                              status={statusMeta.pillStatus}
                              label={statusMeta.label}
                              size="xs"
                              className="whitespace-nowrap shrink-0"
                            />
                          </div>

                          {/* Column 4: Daily Quota */}
                          <AccountQuotaCell accountId={acc.id} usageData={usageData} />

                          {/* Column 5: Warmup */}
                          <div className="flex items-center gap-1.5 whitespace-nowrap shrink-0">
                            <button
                              type="button"
                              onClick={() => handleToggleWarmup(acc.id, Boolean(acc.isWarmup))}
                              disabled={isWarmupToggling}
                              className={cn(
                                "h-6 px-2 rounded-md border text-[11px] font-medium transition-colors inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0",
                                acc.isWarmup
                                  ? "bg-foreground text-background border-foreground"
                                  : "bg-background text-muted-foreground border-border hover:text-foreground hover:bg-muted/50"
                              )}
                              title={acc.isWarmup ? "Click to disable warmup mode" : "Click to enable safe warmup"}
                            >
                              <span
                                className={cn(
                                  "size-1.5 rounded-full shrink-0",
                                  acc.isWarmup ? "bg-[var(--success)]" : "bg-muted-foreground/50"
                                )}
                              />
                              <span>{acc.isWarmup ? "On" : "Off"}</span>
                            </button>

                            {acc.isWarmup && (() => {
                              const startDate = acc.warmupStartDate
                                ? new Date(acc.warmupStartDate).getTime()
                                : (acc.createdAt ? new Date(acc.createdAt).getTime() : Date.now())
                              const safeStart = Number.isFinite(startDate) ? startDate : Date.now()
                              const elapsedDays = Math.max(1, Math.floor((Date.now() - safeStart) / (1000 * 60 * 60 * 24)) + 1)
                              const targetDays = acc.warmupTargetDays || 30
                              return (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setRadarAccountId(acc.id)
                                    setShowRadarDrawer(true)
                                  }}
                                  className="text-[11px] font-mono tabular-nums text-muted-foreground hover:text-foreground transition-colors cursor-pointer whitespace-nowrap shrink-0"
                                  title="Open warmup roadmap"
                                >
                                  D{elapsedDays}/{targetDays}
                                </button>
                              )
                            })()}
                          </div>

                          {/* Column 6: Actions */}
                          <div className="flex items-center justify-end gap-1.5 relative ml-auto lg:ml-0 shrink-0">
                            {isDisconnected || upperStatus === "CHALLENGE_REQUIRED" ? (
                              <button
                                type="button"
                                onClick={() => setRenewAccountId(acc.id)}
                                className="h-7 px-2.5 rounded-md bg-destructive text-destructive-foreground hover:bg-destructive/90 text-xs font-medium transition-colors cursor-pointer inline-flex items-center gap-1 whitespace-nowrap shrink-0"
                              >
                                <RefreshCw size={11} />
                                <span>{upperStatus === "CHALLENGE_REQUIRED" ? "Resolve" : "Renew"}</span>
                              </button>
                            ) : (
                              <button
                                type="button"
                                onClick={() => toggleExpand(acc.id)}
                                aria-expanded={isExpanded}
                                className={cn(
                                  "h-7 px-2.5 rounded-md border text-xs font-medium transition-colors cursor-pointer inline-flex items-center gap-1 whitespace-nowrap shrink-0",
                                  isExpanded
                                    ? "bg-muted border-foreground/20 text-foreground"
                                    : "border-border bg-background hover:bg-muted/60 text-foreground"
                                )}
                              >
                                <span>Health</span>
                                <ChevronRight size={12} className={cn("transition-transform text-muted-foreground", isExpanded && "rotate-90")} />
                              </button>
                            )}

                            <div className="relative">
                              <button
                                type="button"
                                onClick={() => setOpenRowMenuId(openRowMenuId === acc.id ? null : acc.id)}
                                aria-haspopup="menu"
                                aria-expanded={openRowMenuId === acc.id}
                                aria-label={`More actions for ${acc.name}`}
                                className="h-8 w-8 rounded-md hover:bg-muted text-muted-foreground hover:text-foreground transition-colors cursor-pointer inline-flex items-center justify-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                              >
                                <MoreVertical size={14} />
                              </button>

                              {openRowMenuId === acc.id && (
                                <div
                                  ref={rowMenuRef}
                                  role="menu"
                                  aria-label={`Actions for ${acc.name}`}
                                  className="absolute right-0 top-full mt-1.5 w-52 p-1 bg-popover border border-border rounded-lg shadow-lg z-50 text-left text-xs"
                                >
                                  <button
                                    type="button"
                                    role="menuitem"
                                    onClick={() => {
                                      setOpenRowMenuId(null)
                                      handleAutoHealAccount(acc.id)
                                    }}
                                    disabled={healingAccountId === acc.id}
                                    className="w-full flex items-center gap-2 px-2.5 py-1.5 text-foreground hover:bg-muted rounded-md transition-colors cursor-pointer"
                                  >
                                    <RefreshCw size={13} className={cn("text-muted-foreground", healingAccountId === acc.id && "animate-spin")} />
                                    <span>Run Health Check</span>
                                  </button>

                                  <button
                                    type="button"
                                    role="menuitem"
                                    onClick={() => {
                                      setOpenRowMenuId(null)
                                      setRenewAccountId(acc.id)
                                    }}
                                    className="w-full flex items-center gap-2 px-2.5 py-1.5 text-foreground hover:bg-muted rounded-md transition-colors cursor-pointer"
                                  >
                                    <Lock size={13} className="text-muted-foreground" />
                                    <span>Renew Session Cookies</span>
                                  </button>

                                  <button
                                    type="button"
                                    role="menuitem"
                                    onClick={() => {
                                      setOpenRowMenuId(null)
                                      setEditingAccount(acc)
                                    }}
                                    className="w-full flex items-center gap-2 px-2.5 py-1.5 text-foreground hover:bg-muted rounded-md transition-colors cursor-pointer"
                                  >
                                    <Sliders size={13} className="text-muted-foreground" />
                                    <span>Edit Settings &amp; Limits</span>
                                  </button>

                                  {(upperStatus === "ACTIVE" || isManual) && (
                                    <button
                                      type="button"
                                      role="menuitem"
                                      disabled={togglingModes.has(acc.id)}
                                      onClick={async () => {
                                        setOpenRowMenuId(null)
                                        setTogglingModes((prev) => new Set(prev).add(acc.id))
                                        try {
                                          await toggleManualMode(acc.id, acc.accountStatus)
                                          toast.success(isManual ? "Automation resumed" : "Automation paused for manual browsing")
                                        } catch (e: any) {
                                          toast.error(e?.message || "Failed to update automation status")
                                        } finally {
                                          setTogglingModes((prev) => {
                                            const next = new Set(prev)
                                            next.delete(acc.id)
                                            return next
                                          })
                                        }
                                      }}
                                      className="w-full flex items-center gap-2 px-2.5 py-1.5 text-foreground hover:bg-muted rounded-md transition-colors cursor-pointer disabled:opacity-50"
                                    >
                                      {isManual ? (
                                        <PlayCircle size={13} className="text-muted-foreground" />
                                      ) : (
                                        <PauseCircle size={13} className="text-muted-foreground" />
                                      )}
                                      <span>{isManual ? "Resume Automation" : "Pause (Manual Mode)"}</span>
                                    </button>
                                  )}

                                  <button
                                    type="button"
                                    role="menuitem"
                                    onClick={() => {
                                      setOpenRowMenuId(null)
                                      setRadarAccountId(acc.id)
                                      setShowRadarDrawer(true)
                                    }}
                                    className="w-full flex items-center gap-2 px-2.5 py-1.5 text-foreground hover:bg-muted rounded-md transition-colors cursor-pointer"
                                  >
                                    <TrendingUp size={13} className="text-muted-foreground" />
                                    <span>Warmup</span>
                                  </button>

                                  <button
                                    type="button"
                                    role="menuitem"
                                    onClick={() => {
                                      setOpenRowMenuId(null)
                                      setShieldModalAccount({ id: acc.id, name: acc.name })
                                    }}
                                    className="w-full flex items-center gap-2 px-2.5 py-1.5 text-foreground hover:bg-muted rounded-md transition-colors cursor-pointer"
                                  >
                                    <ShieldCheck size={13} className="text-muted-foreground" />
                                    <span>Security Audit</span>
                                  </button>

                                  {(() => {
                                    const safeProfileUrl = getSafeDomainUrl(acc.profileUrl, "")
                                    return safeProfileUrl ? (
                                      <a
                                        href={safeProfileUrl}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        role="menuitem"
                                        onClick={() => setOpenRowMenuId(null)}
                                        className="w-full flex items-center gap-2 px-2.5 py-1.5 text-foreground hover:bg-muted rounded-md transition-colors cursor-pointer"
                                      >
                                        <ExternalLink size={13} className="text-muted-foreground" />
                                        <span>View LinkedIn Profile</span>
                                      </a>
                                    ) : null
                                  })()}

                                  <div className="my-1 border-t border-border" />

                                  <button
                                    type="button"
                                    role="menuitem"
                                    onClick={() => {
                                      setOpenRowMenuId(null)
                                      setAccountToDelete({ id: acc.id, name: acc.name })
                                    }}
                                    className="w-full flex items-center gap-2 px-2.5 py-1.5 text-destructive hover:bg-destructive/10 rounded-md transition-colors cursor-pointer"
                                  >
                                    <Trash2 size={13} />
                                    <span>Remove Account</span>
                                  </button>
                                </div>
                              )}
                            </div>
                          </div>
                        </div>
                      </div>

                      {/* Inline Warmup Timeline */}
                      {acc.isWarmup && (
                        <div className="lg:pl-8">
                          <WarmupTimeline accountId={acc.id} />
                        </div>
                      )}

                      {/* Collapsible Expanded Health History */}
                      <AnimatePresence>
                        {isExpanded && (
                          <motion.div
                            initial={{ height: 0, opacity: 0 }}
                            animate={{ height: "auto", opacity: 1 }}
                            exit={{ height: 0, opacity: 0 }}
                            className="overflow-hidden lg:pl-8"
                          >
                            <HealthTimeline accountId={acc.id} />
                          </motion.div>
                        )}
                      </AnimatePresence>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* ─── MODALS & DIALOGS ─── */}
      <AnimatePresence>
        {showModal && (
          <ConnectModal
            onClose={() => setShowModal(false)}
            onAdd={addAccount}
          />
        )}
      </AnimatePresence>

      <AnimatePresence>
        {renewAccountId && (
          <RenewSessionModal
            accountId={renewAccountId}
            accountName={accounts.find((a) => a.id === renewAccountId)?.name || "LinkedIn Account"}
            profileUrl={accounts.find((a) => a.id === renewAccountId)?.profileUrl}
            onClose={() => setRenewAccountId(null)}
            onSuccess={() => {
              setRenewAccountId(null)
              fetchAccounts(activeWorkspaceId)
              mutateFleetSummary()
            }}
          />
        )}
      </AnimatePresence>

      <AnimatePresence>
        {editingAccount && (
          <EditAccountSettingsModal
            account={editingAccount}
            onClose={() => setEditingAccount(null)}
            onSuccess={() => {
              setEditingAccount(null)
              fetchAccounts(activeWorkspaceId)
              mutateFleetSummary()
            }}
          />
        )}
      </AnimatePresence>

      <AnimatePresence>
        {showProxyModal && (
          <ProxyPoolStudioModal onClose={() => setShowProxyModal(false)} />
        )}
      </AnimatePresence>

      <SenderPodStudioModal
        isOpen={showPodStudioModal}
        onClose={() => setShowPodStudioModal(false)}
      />

      {showMotionModal && (
        <Suspense fallback={null}>
          <MotionShowcaseModal
            isOpen={showMotionModal}
            onClose={() => setShowMotionModal(false)}
            initialReel="orbital"
          />
        </Suspense>
      )}

      {shieldModalAccount && (
        <AccountShieldVerificationModal
          isOpen={Boolean(shieldModalAccount)}
          onClose={() => setShieldModalAccount(null)}
          accountId={shieldModalAccount.id}
          accountName={shieldModalAccount.name}
        />
      )}

      <DeleteAccountConfirmationDialog
        isOpen={accountToDelete !== null}
        onOpenChange={(open) => !open && setAccountToDelete(null)}
        accountId={accountToDelete?.id || ""}
        accountName={accountToDelete?.name || ""}
        onConfirm={async (id, force) => {
          try {
            await remove(id, force)
            toast.success(force ? "Account and campaign linkages removed successfully" : "Account removed successfully")
            mutateFleetSummary()
          } catch (e: any) {
            const msg = String(e?.message || "")
            const isConflict =
              msg.toLowerCase().includes("assigned to active campaign") ||
              msg.toLowerCase().includes("force=true") ||
              msg.includes("409")
            if (!isConflict) {
              toast.error(msg || "Failed to remove account")
            }
            throw e
          }
        }}
      />
    </div>
  )
}
