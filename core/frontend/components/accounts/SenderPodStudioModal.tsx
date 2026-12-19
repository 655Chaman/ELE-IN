import React, { useState, useMemo, useRef } from "react"
import { motion, useReducedMotion } from "motion/react"
import useSWR from "swr"
import {
  Layers,
  X,
  PauseCircle,
  PlayCircle,
  Sliders,
  RotateCw,
  Lock,
  ArrowRight
} from "lucide-react"
import { toast } from "sonner"
import { fetcher, fetchWithAuth } from "@/lib/apiClient"
import { isEnterpriseWorkspaceTier } from "@/lib/tierUtils"
import { usePaywall } from "@/contexts/PaywallContext"
import { useWorkspace } from "@/contexts/WorkspaceContext"
import { formatCooldownRemaining } from "@accounts/eiAccountsStore"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { cn } from "@/lib/utils"

interface PodAccount {
  account_id: string
  name: string
  status: string
  health_badge: string
  is_quarantined: boolean
  quarantined_until?: string | null
  quarantine_reason?: string | null
  is_warmup: boolean
  daily_limit: number
  consumed_today: number
  remaining_headroom: number
  utilization_pct: number
  weight: number
  is_primary: boolean
  linkedin_profile_url?: string
}

interface SenderPod {
  pod_id: string
  campaign_id: string
  campaign_name: string
  campaign_status: string
  pod_health_status: "HEALTHY" | "DEGRADED" | "CRITICAL" | "EXHAUSTED" | "EMERGENCY_PAUSED" | "UNASSIGNED"
  dispatch_strategy: "CAPACITY_WEIGHTED" | "ROUND_ROBIN" | "WARMUP_CONSTRAINED"
  failover_enabled: boolean
  emergency_paused: boolean
  total_senders: number
  healthy_senders: number
  quarantined_senders: number
  degraded_senders: number
  total_daily_capacity: number
  total_consumed_today: number
  remaining_capacity_today: number
  pod_utilization_pct: number
  accounts: PodAccount[]
}

interface PodApiResponse {
  status: string
  data: {
    pods: SenderPod[]
    summary: {
      total_pods: number
      total_senders: number
      total_healthy: number
      total_quarantined: number
      total_daily_capacity: number
      total_consumed_today: number
      total_remaining_capacity: number
      fleet_utilization_pct: number
    }
  }
}

export function SenderPodStudioModal({
  isOpen,
  onClose
}: {
  isOpen: boolean
  onClose: () => void
}) {
  const prefersReducedMotion = useReducedMotion()
  const { openPaywall } = usePaywall()
  const { activeWorkspaceId } = useWorkspace()
  const { data: billingData } = useSWR<{
    tier?: string
    tier_limits?: { can_use_sender_pods?: boolean }
  }>(
    isOpen ? (activeWorkspaceId ? ["/api/elein/workspaces/billing", activeWorkspaceId] : "/api/elein/workspaces/billing") : null,
    (key: any) => fetcher(Array.isArray(key) ? key[0] : key)
  )
  const isBillingResolved = Boolean(billingData)
  const isEnterprise =
    isBillingResolved &&
    (isEnterpriseWorkspaceTier(billingData?.tier) || Boolean(billingData?.tier_limits?.can_use_sender_pods))

  const { data: podResponse, error: podsError, isLoading, mutate: mutatePods } = useSWR<PodApiResponse>(
    isOpen && isEnterprise ? (activeWorkspaceId ? ["/api/campaigns/pods", activeWorkspaceId] : "/api/campaigns/pods") : null,
    (key: any) => fetcher(Array.isArray(key) ? key[0] : key),
    { refreshInterval: 15000 }
  )

  const [pausingCampaignId, setPausingCampaignId] = useState<string | null>(null)
  const [busyAccountId, setBusyAccountId] = useState<string | null>(null)
  const podModalRef = useRef<HTMLDivElement>(null)
  const isMutating = Boolean(pausingCampaignId || busyAccountId)

  React.useEffect(() => {
    if (!isOpen) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation()
        if (!isMutating) onClose()
        return
      }
      if (e.key === "Tab" && podModalRef.current) {
        const focusables = Array.from(
          podModalRef.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"]):not([disabled])'
          )
        ).filter((el) => el.offsetParent !== null)
        if (focusables.length === 0) return
        const first = focusables[0]
        const last = focusables[focusables.length - 1]
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault()
          last.focus()
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault()
          first.focus()
        }
      }
    }
    window.addEventListener("keydown", onKeyDown, true)
    return () => window.removeEventListener("keydown", onKeyDown, true)
  }, [isOpen, onClose, isMutating])

  const pods = useMemo(() => (Array.isArray(podResponse?.data?.pods) ? podResponse.data.pods : []), [podResponse])
  const summary = useMemo(() => podResponse?.data?.summary, [podResponse])

  const handleStrategyChange = async (campaignId: string, newStrategy: string) => {
    try {
      const res = await fetchWithAuth(`/api/campaigns/pods/${campaignId}/strategy`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ strategy: newStrategy })
      })
      if (res.ok) {
        toast.success("Routing rule updated")
        mutatePods()
      } else {
        toast.error("Failed to update routing rule")
      }
    } catch {
      toast.error("Failed to update routing rule")
    }
  }

  const handleQuarantineAccount = async (accountId: string, hours: number = 24) => {
    setBusyAccountId(accountId)
    try {
      const res = await fetchWithAuth(`/api/campaigns/pods/accounts/${accountId}/quarantine`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ hours, reason: "MANUAL_OPERATOR_QUARANTINE" })
      })
      if (res.ok) {
        toast.success(`Sender rested for ${hours}h`)
        mutatePods()
      } else {
        toast.error("Failed to rest sender")
      }
    } catch {
      toast.error("Failed to rest sender")
    } finally {
      setBusyAccountId(null)
    }
  }

  const handleReleaseQuarantine = async (accountId: string) => {
    setBusyAccountId(accountId)
    try {
      const res = await fetchWithAuth(`/api/campaigns/pods/accounts/${accountId}/release`, {
        method: "POST",
        headers: { "Content-Type": "application/json" }
      })
      if (res.ok) {
        toast.success("Sender returned to rotation")
        mutatePods()
      } else {
        toast.error("Failed to reactivate sender")
      }
    } catch {
      toast.error("Failed to reactivate sender")
    } finally {
      setBusyAccountId(null)
    }
  }

  const handleToggleEmergencyPause = async (pod: SenderPod) => {
    setPausingCampaignId(pod.campaign_id)
    try {
      const endpoint = pod.emergency_paused
        ? `/api/campaigns/pods/${pod.campaign_id}/resume`
        : `/api/campaigns/pods/${pod.campaign_id}/emergency-pause`
      const res = await fetchWithAuth(endpoint, { method: "POST" })
      if (res.ok) {
        toast.success(pod.emergency_paused ? `Resumed ${pod.campaign_name}` : `Paused ${pod.campaign_name}`)
        mutatePods()
      } else {
        toast.error("Failed to update campaign status")
      }
    } catch {
      toast.error("Failed to update campaign status")
    } finally {
      setPausingCampaignId(null)
    }
  }

  if (!isOpen) return null

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="sender-pod-title"
      onClick={onClose}
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 backdrop-blur-xs"
    >
      <motion.div
        initial={prefersReducedMotion ? { opacity: 1 } : { opacity: 0, scale: 0.98 }}
        animate={{ opacity: 1, scale: 1 }}
        exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.98 }}
        transition={{ duration: prefersReducedMotion ? 0 : 0.14 }}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-4xl bg-card border border-border shadow-2xl rounded-xl flex flex-col max-h-[88dvh] overflow-hidden text-foreground"
      >
        {/* Header */}
        <div className="px-6 py-5 border-b border-border flex items-center justify-between gap-4 shrink-0">
          <div className="min-w-0">
            <h2 id="sender-pod-title" className="text-base font-semibold tracking-tight text-foreground">
              Sender Pods
            </h2>
            <p className="text-xs text-muted-foreground mt-0.5">
              Live daily quota split across campaigns that share multiple senders.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="h-8 w-8 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted flex items-center justify-center transition-colors cursor-pointer shrink-0"
          >
            <X size={16} />
          </button>
        </div>

        {/* Body */}
        <div className="p-6 overflow-y-auto custom-scrollbar space-y-5 flex-1">
          {summary && summary.total_pods > 0 && (
            <div className="grid grid-cols-2 sm:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-border border border-border rounded-xl bg-background/40">
              <div className="px-4 py-3.5">
                <div className="text-[11px] uppercase tracking-wider text-muted-foreground">Pooled Senders</div>
                <div className="mt-1 flex items-baseline gap-1.5 tabular-nums">
                  <span className="text-xl font-semibold text-foreground">{summary.total_healthy}</span>
                  <span className="text-xs text-muted-foreground">/ {summary.total_senders}</span>
                </div>
              </div>

              <div className="px-4 py-3.5">
                <div className="text-[11px] uppercase tracking-wider text-muted-foreground">Daily Capacity</div>
                <div className="mt-1 flex items-baseline gap-1.5 tabular-nums">
                  <span className="text-xl font-semibold text-foreground">{summary.total_daily_capacity}</span>
                  <span className="text-xs text-muted-foreground">actions</span>
                </div>
              </div>

              <div className="px-4 py-3.5">
                <div className="text-[11px] uppercase tracking-wider text-muted-foreground">Sent Today</div>
                <div className="mt-1 flex items-baseline gap-1.5 tabular-nums">
                  <span className="text-xl font-semibold text-foreground">{summary.total_consumed_today}</span>
                  <span className="text-xs text-muted-foreground">{summary.total_remaining_capacity} left</span>
                </div>
              </div>

              <div className="px-4 py-3.5">
                <div className="text-[11px] uppercase tracking-wider text-muted-foreground">Utilization</div>
                <div className="mt-1 flex items-baseline gap-1.5 tabular-nums">
                  <span className="text-xl font-semibold text-foreground">{summary.fleet_utilization_pct}%</span>
                  {summary.total_quarantined > 0 && (
                    <span className="text-xs text-muted-foreground">{summary.total_quarantined} resting</span>
                  )}
                </div>
              </div>
            </div>
          )}

          {!isBillingResolved || isLoading ? (
            <div className="py-14 text-center text-xs text-muted-foreground flex flex-col items-center gap-2">
              <RotateCw size={16} className="animate-spin" />
              <span>{!isBillingResolved ? "Checking workspace plan..." : "Loading pods..."}</span>
            </div>
          ) : !isEnterprise ? (
            <div className="py-12 px-6 rounded-xl border border-border bg-background/40 text-center space-y-3">
              <div className="w-10 h-10 rounded-lg border border-border bg-muted/60 flex items-center justify-center text-foreground mx-auto">
                <Lock size={16} />
              </div>
              <div className="space-y-1">
                <h3 className="text-sm font-semibold text-foreground">Agency & Enterprise Sender Pods</h3>
                <p className="text-xs text-muted-foreground max-w-md mx-auto leading-relaxed">
                  Multi-sender capacity pooling, warmup-constrained routing, and automated quarantine failover require the Agency or Enterprise plan.
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  onClose()
                  openPaywall({
                    featureName: "Sender Pods & Failover",
                    minTier: "AGENCY",
                  })
                }}
                className="inline-flex items-center gap-1.5 h-8 px-4 rounded-lg bg-foreground text-background hover:bg-foreground/90 text-xs font-medium transition-colors cursor-pointer"
              >
                <span>Upgrade Plan</span>
                <ArrowRight size={13} />
              </button>
            </div>
          ) : podsError ? (
            <div className="p-4 rounded-xl border border-destructive/30 bg-destructive/5 flex items-center justify-between gap-3 text-xs text-destructive">
              <span>Failed to load sender pods: {podsError.message || "Unexpected error"}</span>
              <button
                type="button"
                onClick={() => mutatePods()}
                className="h-7 px-2.5 rounded-md border border-destructive/30 bg-card text-foreground hover:bg-muted text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer shrink-0"
              >
                <RotateCw size={11} />
                <span>Retry</span>
              </button>
            </div>
          ) : pods.length === 0 ? (
            <div className="py-14 px-6 rounded-xl border border-border bg-background/40 text-center space-y-1.5">
              <div className="w-9 h-9 rounded-lg border border-border bg-muted/50 flex items-center justify-center text-foreground mx-auto mb-2.5">
                <Layers size={16} />
              </div>
              <h3 className="text-sm font-medium text-foreground">No active sender pods</h3>
              <p className="text-xs text-muted-foreground max-w-sm mx-auto">
                Assign 2 or more LinkedIn accounts to a campaign to pool daily sending capacity here.
              </p>
            </div>
          ) : (
            <div className="space-y-4">
              {pods.map((pod) => {
                const isPaused = pod.emergency_paused
                const isCritical = isPaused || pod.pod_health_status === "CRITICAL"
                const isWarning = pod.pod_health_status === "DEGRADED" || pod.pod_health_status === "EXHAUSTED"

                const dotClass = isCritical
                  ? "bg-destructive"
                  : isWarning
                  ? "bg-amber-500"
                  : "bg-emerald-500"

                return (
                  <div
                    key={pod.pod_id}
                    className="rounded-xl border border-border bg-card overflow-hidden"
                  >
                    <div className="px-4 py-3.5 border-b border-border bg-muted/20 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2.5">
                          <span className={cn("size-1.5 rounded-full shrink-0", dotClass)} />
                          <span className="text-sm font-semibold text-foreground truncate">{pod.campaign_name}</span>
                        </div>
                        <p className="text-[11px] text-muted-foreground mt-0.5 tabular-nums pl-4">
                          {pod.healthy_senders}/{pod.total_senders} active &middot; {pod.total_consumed_today}/{pod.total_daily_capacity} sent today
                        </p>
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        <Select
                          value={pod.dispatch_strategy}
                          onValueChange={(val) => handleStrategyChange(pod.campaign_id, val)}
                        >
                          <SelectTrigger size="sm" className="h-8 px-2.5 bg-background border-border text-xs gap-1.5 w-[170px]">
                            <Sliders size={12} className="text-muted-foreground shrink-0" />
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="CAPACITY_WEIGHTED">By Capacity</SelectItem>
                            <SelectItem value="ROUND_ROBIN">Round Robin</SelectItem>
                            <SelectItem value="WARMUP_CONSTRAINED">Warmup First</SelectItem>
                          </SelectContent>
                        </Select>

                        <button
                          type="button"
                          disabled={pausingCampaignId === pod.campaign_id}
                          onClick={() => handleToggleEmergencyPause(pod)}
                          className={cn(
                            "h-8 px-3 rounded-lg text-xs font-medium transition-colors inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50",
                            isPaused
                              ? "bg-foreground text-background hover:bg-foreground/90"
                              : "border border-border bg-background hover:bg-muted text-foreground"
                          )}
                        >
                          {isPaused ? <PlayCircle size={13} /> : <PauseCircle size={13} />}
                          <span>{isPaused ? "Resume" : "Pause Pod"}</span>
                        </button>
                      </div>
                    </div>

                    <div className="divide-y divide-border">
                      {(Array.isArray(pod.accounts) ? pod.accounts : []).map((acc) => {
                        const isAccQuarantined = acc.is_quarantined
                        const isAccHealthy = acc.status === "ACTIVE" && !isAccQuarantined
                        const accDot = isAccQuarantined
                          ? "bg-amber-500"
                          : isAccHealthy
                          ? "bg-emerald-500"
                          : "bg-destructive"

                        return (
                          <div
                            key={acc.account_id}
                            className="px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs"
                          >
                            <div className="flex items-center gap-3 min-w-0 flex-1">
                              <span className={cn("size-1.5 rounded-full shrink-0", accDot)} />
                              <div className="min-w-0">
                                <div className="font-medium text-foreground truncate">{acc.name}</div>
                                <div className="text-[11px] text-muted-foreground">
                                  {isAccQuarantined
                                    ? (() => {
                                        const rem = formatCooldownRemaining(acc.quarantined_until)
                                        return rem ? `Resting (${rem} left)` : "Quarantined"
                                      })()
                                    : acc.is_warmup
                                      ? "Warmup"
                                      : "Active"}
                                </div>
                              </div>
                            </div>

                            <div className="flex items-center gap-5 shrink-0 justify-between sm:justify-end">
                              <div className="w-32 space-y-1">
                                <div className="flex items-center justify-between text-[11px] tabular-nums">
                                  <span className="text-foreground font-medium">
                                    {acc.consumed_today}/{acc.daily_limit}
                                  </span>
                                  <span className="text-muted-foreground">{acc.remaining_headroom} left</span>
                                </div>
                                <div className="w-full bg-border h-[2px] rounded-full overflow-hidden">
                                  <div
                                    className={cn(
                                      "h-full transition-all",
                                      acc.utilization_pct >= 90 ? "bg-destructive" : "bg-foreground/75"
                                    )}
                                    style={{ width: `${Math.min(100, acc.utilization_pct)}%` }}
                                  />
                                </div>
                              </div>

                              {isAccQuarantined ? (
                                <button
                                  type="button"
                                  disabled={busyAccountId === acc.account_id}
                                  onClick={() => handleReleaseQuarantine(acc.account_id)}
                                  className="h-7 px-2.5 rounded-md border border-border bg-background hover:bg-muted text-foreground text-[11px] font-medium cursor-pointer disabled:opacity-50"
                                >
                                  Reactivate
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  disabled={busyAccountId === acc.account_id}
                                  onClick={() => handleQuarantineAccount(acc.account_id, 24)}
                                  className="h-7 px-2.5 rounded-md border border-border bg-background hover:bg-muted text-muted-foreground hover:text-foreground text-[11px] font-medium cursor-pointer disabled:opacity-50"
                                >
                                  Rest 24h
                                </button>
                              )}
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </motion.div>
    </div>
  )
}
