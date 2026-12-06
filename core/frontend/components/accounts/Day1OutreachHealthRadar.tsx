import React, { useState } from "react";
import useSWR from "swr";
import { Lock, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { fetcher, fetchWithAuth } from "@/lib/apiClient";
import { useHRAccountsStore } from "@accounts/eiAccountsStore";
import { usePaywall } from "@/contexts/PaywallContext";
import { AccountShieldVerificationModal } from "@/components/accounts/AccountShieldVerificationModal";
import { cn } from "@/lib/utils";

interface WarmupStatusResponse {
  phase: string;
  safety_score: number;
  actions_today: number;
  daily_limit: number;
  day: number;
  target_days: number;
  recommended_delay_seconds?: number;
  can_advanced_warmup?: boolean;
}

const CURVE_STEPS: Record<number, { label: string; points: Array<{ label: string; limit: number }> }> = {
  7: {
    label: "7 days",
    points: [
      { label: "D1-2", limit: 15 },
      { label: "D3-4", limit: 30 },
      { label: "D5-6", limit: 45 },
      { label: "D7+", limit: 60 },
    ],
  },
  14: {
    label: "14 days",
    points: [
      { label: "D1-6", limit: 10 },
      { label: "D7-13", limit: 25 },
      { label: "D14-20", limit: 50 },
      { label: "D21+", limit: 80 },
    ],
  },
  30: {
    label: "30 days",
    points: [
      { label: "D1-7", limit: 8 },
      { label: "D8-15", limit: 18 },
      { label: "D16-30", limit: 35 },
      { label: "D30+", limit: 60 },
    ],
  },
};

export function Day1OutreachHealthRadar({ accountId }: { accountId?: string | null }) {
  const { accounts, toggleWarmup } = useHRAccountsStore();
  const { openPaywall } = usePaywall();
  const account = accounts.find((a) => a.id === accountId) || accounts[0] || null;
  const resolvedId = account?.id || accountId || null;

  const { data, error: warmupError, isLoading, mutate } = useSWR<WarmupStatusResponse>(
    resolvedId ? [`/api/elein/accounts/${resolvedId}/warmup`, resolvedId] : null,
    ([url]: [string, string]) => fetcher(url),
    { revalidateOnFocus: false, refreshInterval: 60000 }
  );

  const [toggling, setToggling] = useState(false);
  const [updatingCurve, setUpdatingCurve] = useState(false);
  const [showShieldModal, setShowShieldModal] = useState(false);

  if (!account) {
    return (
      <div className="py-6 text-xs text-muted-foreground">
        Connect a LinkedIn account to configure warmup.
      </div>
    );
  }

  if (warmupError && !data) {
    return (
      <div className="p-3.5 rounded-xl border border-destructive/30 bg-destructive/5 flex items-center justify-between gap-3 text-xs text-destructive">
        <span>Failed to load warmup telemetry.</span>
        <button
          type="button"
          onClick={() => mutate()}
          className="h-7 px-2.5 rounded-md border border-destructive/30 bg-card text-foreground hover:bg-muted text-xs font-medium cursor-pointer shrink-0"
        >
          Retry
        </button>
      </div>
    );
  }

  const isWarmupOn = Boolean(account.isWarmup);
  const targetDays = (data?.target_days === 7 || data?.target_days === 30) ? data.target_days : (account.warmupTargetDays === 7 || account.warmupTargetDays === 30 ? account.warmupTargetDays : 14);
  const currentDay = Math.max(1, data?.day || 1);
  const daysLeft = Math.max(0, targetDays - currentDay);
  const isFinished = isWarmupOn && (data?.phase === "cruise" || currentDay >= targetDays);
  const actionsToday = Math.max(0, Number(data?.actions_today ?? account.sent ?? 0));
  const dailyLimit = isWarmupOn
    ? Math.max(1, Number(data?.daily_limit ?? 10))
    : Math.max(1, Number(account.dailyLimit ?? 20));
  const delaySec = data?.recommended_delay_seconds ?? 120;
  const canAdvanced = Boolean(data?.can_advanced_warmup);

  const handleToggle = async () => {
    if (toggling) return;
    setToggling(true);
    try {
      await toggleWarmup(account.id, !isWarmupOn);
      await mutate();
      toast.success(!isWarmupOn ? "Warmup enabled" : "Warmup turned off");
    } catch (e: any) {
      toast.error(e?.message || "Failed to update warmup");
    } finally {
      setToggling(false);
    }
  };

  const handleSelectCurve = async (days: number) => {
    if (days === targetDays || updatingCurve) return;
    if (isLoading || !data) return;
    if (!canAdvanced && (days === 7 || days === 30)) {
      openPaywall({ featureName: "7-Day & 30-Day Warmup Schedules" });
      return;
    }
    setUpdatingCurve(true);
    try {
      const res = await fetchWithAuth(`/api/elein/accounts/${account.id}/warmup-curve`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ curve_days: days }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => null);
        throw new Error(err?.detail || "Failed to update warmup duration");
      }
      useHRAccountsStore.setState((state) => ({
        accounts: state.accounts.map((a) =>
          a.id === account.id ? { ...a, warmupTargetDays: days } : a
        ),
      }));
      await mutate();
      toast.success(`Warmup schedule set to ${days} days`);
    } catch (e: any) {
      toast.error(e?.message || "Failed to update warmup schedule");
    } finally {
      setUpdatingCurve(false);
    }
  };

  // Warmup OFF state: plain, honest, zero fake graph
  if (!isWarmupOn) {
    return (
      <section aria-label="Warmup Settings" className="space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 py-2">
          <div className="space-y-1 max-w-xl">
            <div className="flex items-center gap-2 text-xs font-medium text-foreground">
              <span>Warmup is off</span>
              <span className="text-muted-foreground">&middot;</span>
              <span className="text-muted-foreground tabular-nums">
                Using normal limit ({account.dailyLimit || 20} connections/day)
              </span>
            </div>
            <p className="text-xs text-muted-foreground leading-relaxed">
              Turn warmup on for new or inactive LinkedIn accounts to start with low daily volume and step up automatically over 7, 14, or 30 days. Leave it off for established accounts.
            </p>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setShowShieldModal(true)}
              className="h-8 px-3 rounded-lg border border-border bg-background hover:bg-muted text-foreground text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer transition-colors"
            >
              <ShieldCheck size={13} />
              <span>Security Check</span>
            </button>

            <button
              type="button"
              onClick={handleToggle}
              disabled={toggling}
              className="h-8 px-3.5 rounded-lg bg-foreground hover:bg-foreground/90 text-background text-xs font-medium cursor-pointer disabled:opacity-50 transition-colors"
            >
              {toggling ? "Enabling..." : "Enable Warmup"}
            </button>
          </div>
        </div>

        <AccountShieldVerificationModal
          isOpen={showShieldModal}
          onClose={() => setShowShieldModal(false)}
          accountId={account.id}
          accountName={account.name}
        />
      </section>
    );
  }

  // Warmup ON state: real schedule, real finish countdown, left-aligned step progression
  const curve = CURVE_STEPS[targetDays] || CURVE_STEPS[14];
  const activeStageIndex =
    data?.phase === "observe" ? 0
    : data?.phase === "seed" ? 1
    : data?.phase === "ramp" ? 2
    : 3;

  return (
    <section aria-label="Warmup Progress" className="space-y-4">
      {isLoading && !data ? (
        <div className="py-6 text-xs text-muted-foreground">Loading warmup progress...</div>
      ) : (
        <>
          {/* Top Controls & Real Insights */}
          <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-4">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 sm:gap-8">
              <div>
                <div className="text-[11px] uppercase tracking-wider text-muted-foreground">Progress</div>
                <div className="mt-1 text-sm font-semibold text-foreground tabular-nums">
                  {isFinished ? `Day ${targetDays} (Complete)` : `Day ${currentDay} of ${targetDays}`}
                </div>
                <div className="text-[11px] text-muted-foreground tabular-nums">
                  {isFinished ? "Safe to turn warmup off" : `${daysLeft}d left until full speed`}
                </div>
              </div>

              <div>
                <div className="text-[11px] uppercase tracking-wider text-muted-foreground">Today&apos;s Cap</div>
                <div className="mt-1 text-sm font-semibold text-foreground tabular-nums">
                  {actionsToday} / {dailyLimit}
                </div>
                <div className="text-[11px] text-muted-foreground tabular-nums">
                  {Math.max(0, dailyLimit - actionsToday)} actions left
                </div>
              </div>

              <div>
                <div className="text-[11px] uppercase tracking-wider text-muted-foreground">Pacing Delay</div>
                <div className="mt-1 text-sm font-semibold text-foreground tabular-nums">
                  ~{delaySec}s
                </div>
                <div className="text-[11px] text-muted-foreground">between actions</div>
              </div>
            </div>

            <div className="flex items-center gap-2 flex-wrap shrink-0">
              <div className="inline-flex items-center p-0.5 rounded-lg bg-muted/60 border border-border">
                {[7, 14, 30].map((days) => {
                  const isSelected = targetDays === days;
                  const isLocked = !canAdvanced && (days === 7 || days === 30);
                  return (
                    <button
                      key={days}
                      type="button"
                      disabled={updatingCurve}
                      onClick={() => handleSelectCurve(days)}
                      className={cn(
                        "h-7 px-2.5 rounded-md text-xs font-medium inline-flex items-center gap-1 transition-colors cursor-pointer",
                        isSelected
                          ? "bg-card text-foreground shadow-2xs"
                          : "text-muted-foreground hover:text-foreground"
                      )}
                    >
                      <span>{days}d</span>
                      {isLocked && <Lock size={10} />}
                    </button>
                  );
                })}
              </div>

              <button
                type="button"
                onClick={() => setShowShieldModal(true)}
                className="h-8 px-3 rounded-lg border border-border bg-background hover:bg-muted text-foreground text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
              >
                <ShieldCheck size={13} />
                <span>Security Check</span>
              </button>

              <button
                type="button"
                onClick={handleToggle}
                disabled={toggling}
                className="h-8 px-3 rounded-lg border border-border bg-background hover:bg-muted text-muted-foreground hover:text-foreground text-xs font-medium cursor-pointer disabled:opacity-50 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
              >
                {toggling ? "Updating..." : "Turn Off"}
              </button>
            </div>
          </div>

          {/* Left-Aligned Stage Step Bar (Exact Backend Schedule) */}
          <div className="grid grid-cols-2 lg:grid-cols-4 border border-border rounded-xl divide-y lg:divide-y-0 lg:divide-x divide-border bg-background/40 overflow-hidden">
            {curve.points.map((pt, idx) => {
              const isCurrent = idx === activeStageIndex;
              const isPast = idx < activeStageIndex;
              return (
                <div
                  key={pt.label}
                  className={cn(
                    "px-4 py-3 flex items-center justify-between gap-2 text-xs",
                    isCurrent && "bg-muted/60"
                  )}
                >
                  <div>
                    <div className={cn("font-medium tabular-nums", isCurrent ? "text-foreground" : "text-muted-foreground")}>
                      {pt.label}
                    </div>
                    <div className="text-[11px] text-muted-foreground">
                      {isCurrent ? "Current stage" : isPast ? "Completed" : "Upcoming"}
                    </div>
                  </div>
                  <div className={cn("font-mono font-semibold tabular-nums", isCurrent ? "text-foreground" : "text-muted-foreground")}>
                    {pt.limit}/day
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}

      <AccountShieldVerificationModal
        isOpen={showShieldModal}
        onClose={() => setShowShieldModal(false)}
        accountId={account.id}
        accountName={account.name}
      />
    </section>
  );
}
