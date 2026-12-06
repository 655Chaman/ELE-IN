import { useState } from "react"
import useSWR from "swr"
import { fetcher, fetchWithAuth } from "@/lib/apiClient"
import { Lock, RefreshCw } from "lucide-react"
import { cn } from "@/lib/utils"
import { usePaywall } from "@/contexts/PaywallContext"
import { useWorkspace } from "@/contexts/WorkspaceContext"
import { toast } from "sonner"

export default function WarmupTimeline({ accountId }: { accountId: string }) {
  const { activeWorkspaceId } = useWorkspace()
  const { data, error, mutate } = useSWR(
    accountId ? [`/api/elein/accounts/${accountId}/warmup`, activeWorkspaceId || "default"] : null,
    ([url]: [string, string]) => fetcher(url),
    { refreshInterval: 60000 }
  )

  const { data: billing } = useSWR<{ plan?: string; tier?: string; tier_limits?: { can_advanced_warmup?: boolean } }>(
    ["/api/elein/workspaces/billing", activeWorkspaceId || "default"],
    ([url]: [string, string]) => fetcher(url)
  )
  const { openPaywall } = usePaywall()
  const isAdvancedWarmupLocked = Boolean(billing && !billing.tier_limits?.can_advanced_warmup)
  const [updatingCurve, setUpdatingCurve] = useState(false)

  if (error) {
    return (
      <div className="mt-3 p-3 rounded-xl border border-destructive/30 bg-destructive/5 flex items-center justify-between gap-3 text-xs text-destructive">
        <span>Failed to load warmup timeline.</span>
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

  if (!data) return null

  const currentPhase = (data.phase || "observe").toLowerCase()
  const safety = data.safety_score ?? 100
  const isCompletePhase = currentPhase === "cruise" || currentPhase === "active"
  const targetDays = data.target_days || 14
  const dayNum = data.day || 1
  const pct = Math.min(100, Math.max(0, Math.round((dayNum / targetDays) * 100)))

  const handleSelectCurve = async (curveDays: number) => {
    if (curveDays === targetDays) return
    if (isAdvancedWarmupLocked && (curveDays === 7 || curveDays === 30)) {
      openPaywall({ featureName: "Multi-Step Warmup Curves & Telemetry Auto-Throttling" })
      return
    }

    setUpdatingCurve(true)
    try {
      const res = await fetchWithAuth(`/api/elein/accounts/${accountId}/warmup-curve`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ curve_days: curveDays }),
      })
      if (!res.ok) {
        const err = await res.json().catch(() => null)
        throw new Error(err?.detail || "Failed to update warmup schedule")
      }
      toast.success(`Warmup schedule set to ${curveDays} days`)
      await mutate()
    } catch (e: any) {
      toast.error(e?.message || "Failed to update schedule")
    } finally {
      setUpdatingCurve(false)
    }
  }

  return (
    <div className="mt-3 p-3.5 rounded-xl bg-background/50 border border-border space-y-3 font-sans max-w-full overflow-x-auto">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-2 tabular-nums">
          <span className="font-medium text-foreground">
            {isCompletePhase ? "Warmup Complete" : `Day ${dayNum} of ${targetDays}`}
          </span>
          <span className="text-muted-foreground">&middot;</span>
          <span className="text-muted-foreground">
            Limit {data.daily_limit === 0 ? "observe only" : `${data.daily_limit}/day`}
          </span>
        </div>

        <span className="text-[11px] text-muted-foreground tabular-nums">{safety}% safe</span>
      </div>

      {!isCompletePhase && (
        <>
          <div className="w-full h-[2px] bg-border rounded-full overflow-hidden">
            <div className="h-full bg-foreground transition-all" style={{ width: `${pct}%` }} />
          </div>

          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="inline-flex items-center p-0.5 rounded-lg bg-muted/60 border border-border">
              {[7, 14, 30].map((days) => {
                const isSelected = targetDays === days
                const isLocked = isAdvancedWarmupLocked && (days === 7 || days === 30)
                return (
                  <button
                    key={days}
                    type="button"
                    disabled={updatingCurve}
                    onClick={() => handleSelectCurve(days)}
                    className={cn(
                      "h-7 px-2.5 rounded-md text-xs font-medium inline-flex items-center gap-1 transition-colors cursor-pointer whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
                      isSelected
                        ? "bg-card text-foreground shadow-2xs"
                        : "text-muted-foreground hover:text-foreground"
                    )}
                  >
                    <span>{days}d</span>
                    {isLocked && <Lock size={9} />}
                  </button>
                )
              })}
            </div>

            {!data.telemetry_auto_throttle && (
              <button
                type="button"
                onClick={() => openPaywall({ featureName: "Automated Rate Throttling" })}
                className="text-[11px] text-muted-foreground hover:text-foreground inline-flex items-center gap-1 cursor-pointer"
              >
                <Lock size={10} />
                <span>Auto-throttle (Pro)</span>
              </button>
            )}
          </div>
        </>
      )}
    </div>
  )
}
