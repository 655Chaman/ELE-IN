import useSWR from "swr"
import { fetcher, fetchWithAuth } from "@/lib/apiClient"
import { CheckCircle2, AlertTriangle, AlertCircle, RefreshCw, Lock } from "lucide-react"
import { cn } from "@/lib/utils"
import { useState } from "react"
import { usePaywall } from "@/contexts/PaywallContext"
import { useWorkspace } from "@/contexts/WorkspaceContext"
import { formatRelativeTime } from "@/lib/utils/date"
import { formatHealthCheckDetail } from "@accounts/eiAccountsStore"
import { toast } from "sonner"

interface HealthCheck {
  id: string
  check_type: string
  result: "pass" | "warn" | "fail"
  checked_at: string
  detail?: unknown
}

const CHECK_LABELS: Record<string, string> = {
  session_valid: "Session Valid",
  cookie_freshness: "Cookie Freshness",
  profile_reachable: "Profile Reachable",
  restriction_signals: "Restriction Signals",
}

const RESULT_CONFIG = {
  pass: { icon: CheckCircle2, color: "text-[var(--success)]" },
  warn: { icon: AlertTriangle, color: "text-[var(--warning)]" },
  fail: { icon: AlertCircle, color: "text-destructive" },
}

export default function HealthTimeline({ accountId }: { accountId: string }) {
  const { activeWorkspaceId } = useWorkspace()
  const { data: checks, error, isLoading, mutate } = useSWR<HealthCheck[]>(
    accountId
      ? [`/api/elein/accounts/${accountId}/health-history`, activeWorkspaceId || "default"]
      : null,
    ([url]: [string, string]) => fetcher(url)
  )
  const { data: billing } = useSWR<{ tier?: string; tier_limits?: { can_run_manual_health_check?: boolean } }>(
    ["/api/elein/workspaces/billing", activeWorkspaceId || "default"],
    ([url]: [string, string]) => fetcher(url)
  )
  const { openPaywall } = usePaywall()
  const isHealthCheckLocked = Boolean(billing && !billing.tier_limits?.can_run_manual_health_check)
  const [running, setRunning] = useState(false)
  const [runError, setRunError] = useState<string | null>(null)

  const runCheck = async () => {
    if (isHealthCheckLocked) {
      openPaywall({ featureName: "Real-Time Account Health Diagnostics" })
      return
    }
    setRunning(true)
    setRunError(null)
    try {
      const res = await fetchWithAuth(`/api/elein/accounts/${accountId}/health-check`, { method: "POST" })
      if (!res.ok) {
        const errPayload = await res.json().catch(() => null)
        const message = errPayload?.detail || errPayload?.error || `Health check failed (HTTP ${res.status})`
        setRunError(message)
        toast.error(message)
        return
      }
      await mutate()
      toast.success("Account health check completed")
    } catch (e: any) {
      const message = e?.message || "Failed to run health check"
      setRunError(message)
      toast.error(message)
    } finally {
      setRunning(false)
    }
  }

  if (isLoading) {
    return <div className="mt-3 p-4 text-xs text-muted-foreground">Loading health checks...</div>
  }

  if (error) {
    return (
      <div className="mt-3 p-3.5 rounded-xl border border-destructive/30 bg-destructive/5 flex items-center justify-between gap-3 text-xs text-destructive">
        <span>Failed to load health history.</span>
        <button
          type="button"
          onClick={() => mutate()}
          className="h-7 px-2.5 rounded-md border border-destructive/30 bg-card text-foreground hover:bg-muted text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer shrink-0"
        >
          <RefreshCw size={11} />
          <span>Retry</span>
        </button>
      </div>
    )
  }

  const safeChecks = Array.isArray(checks) ? checks : []

  return (
    <div className="mt-3 p-3.5 rounded-xl bg-background/50 border border-border space-y-3">
      <div className="flex items-center justify-between">
        <h4 className="text-xs font-medium text-foreground">Health History</h4>
        <button
          type="button"
          onClick={runCheck}
          disabled={running}
          className="h-8 px-3 rounded-lg border border-border bg-card hover:bg-muted text-foreground text-xs font-medium inline-flex items-center gap-1.5 transition-colors disabled:opacity-50 cursor-pointer whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
        >
          {isHealthCheckLocked ? (
            <Lock size={11} className="text-muted-foreground" />
          ) : (
            <RefreshCw size={11} className={cn(running && "animate-spin")} />
          )}
          <span>{running ? "Checking..." : "Run Check"}</span>
        </button>
      </div>

      {runError && (
        <div className="px-3 py-2 rounded-lg border border-destructive/30 bg-destructive/5 text-xs text-destructive flex items-center gap-2">
          <AlertCircle size={13} className="shrink-0" />
          <span>{runError}</span>
        </div>
      )}

      {safeChecks.length === 0 ? (
        <div className="py-3 text-xs text-muted-foreground">No health checks recorded yet.</div>
      ) : (
        <div className="divide-y divide-border/70">
          {safeChecks.map((check) => {
            const Cfg = RESULT_CONFIG[check.result] || RESULT_CONFIG.warn
            const Icon = Cfg.icon
            const detailText = formatHealthCheckDetail(check.detail)
            return (
              <div key={check.id} className="py-2 first:pt-0 last:pb-0 flex items-start justify-between gap-3 text-xs">
                <div className="flex items-start gap-2 min-w-0">
                  <Icon size={13} className={cn("mt-0.5 shrink-0", Cfg.color)} />
                  <div className="min-w-0">
                    <p className="text-foreground font-medium">{CHECK_LABELS[check.check_type] || check.check_type}</p>
                    {detailText && (
                      <p className="text-muted-foreground text-[11px] mt-0.5 break-words">{detailText}</p>
                    )}
                  </div>
                </div>
                <span className="text-[11px] text-muted-foreground whitespace-nowrap tabular-nums">
                  {formatRelativeTime(check.checked_at)}
                </span>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
