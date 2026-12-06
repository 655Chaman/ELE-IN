import { useState, useEffect } from "react";
import {
  Lock,
  Unlock,
  RotateCcw,
  ShieldAlert,
  BarChart3,
  Zap,
  Sparkles,
  RefreshCw,
  ArrowUpRight,
  ArrowRight,
  AlertTriangle,
  Flame,
  Play,
  Sliders,
  History,
  MessageSquare,
  UserCheck,
  UserX,
  Gauge,
  Layers,
  X,
} from "lucide-react";
import useSWR from "swr";
import { fetchWithAuth, fetcher } from "@/lib/apiClient";
import { usePaywall } from "@/contexts/PaywallContext";
import { isPaidWorkspaceTier } from "@/lib/tierUtils";
import { ConfirmModal } from "@/components/ConfirmModal";
import { CustomSelect } from "@/components/ui/select";
import { toast } from "sonner";

interface SignalCalibrationData {
  signal_name: string;
  label: string;
  category: "FIRMOGRAPHIC" | "BEHAVIORAL" | "INTENT" | string;
  description: string;
  is_frozen: boolean;
  weight_multiplier: number;
  alpha: number;
  beta: number;
  sample_size: number;
  raw_mean: number;
  regularized_mean: number;
  effective_weight: number;
  variance: number;
  std_dev: number;
  credible_interval_lower: number;
  credible_interval_upper: number;
  confidence_tier: "HIGH" | "MEDIUM" | "LOW";
  empirical_win_rate_pct: number;
}

interface DriftWarning {
  signal_name: string;
  label: string;
  severity: "POSITIVE_ACCELERATION" | "NEGATIVE_DEVIATION";
  message: string;
}

interface CalibrationMatrixResponse {
  workspace_id: string;
  signals: SignalCalibrationData[];
  total_signals_tracked: number;
  total_observations: number;
  baseline_observations?: number;
  learned_observations?: number;
  recommended_score_gate: number;
  model_drift_warnings: DriftWarning[];
  model_status: string;
  last_calibrated_at: string;
}

interface FeedbackEvent {
  id: string;
  event_type: string;
  signals_affected: string[];
  details: Record<string, any>;
  created_at: string;
}

function formatEventDetails(details: Record<string, any> | undefined): string {
  if (!details || typeof details !== "object") return "";
  const parts: string[] = [];
  if (details.weight_multiplier !== undefined) {
    parts.push(`Boost set to ${details.weight_multiplier}x`);
  }
  if (details.is_frozen !== undefined) {
    parts.push(details.is_frozen ? "Locked automated learning" : "Re-enabled auto-learning");
  }
  if (details.prior_alpha !== undefined && details.prior_beta !== undefined) {
    parts.push(`Prior reset to Beta(${details.prior_alpha}, ${details.prior_beta})`);
  }
  if (details.action === "factory_reset_beta_2_2") {
    parts.push("All traits reset to neutral baseline Beta(2,2)");
  }
  if (details.source === "simulator") {
    parts.push("From Lead Qualification Simulator");
  } else if (details.source === "mark_converted") {
    parts.push("Recorded from converted campaign lead");
  } else if (details.source === "mark_error") {
    parts.push("Recorded from lost/errored campaign lead");
  }
  return parts.join(" · ");
}

export function BayesianIcpView({
  onNavigateTab,
}: {
  onNavigateTab?: (tabId: string) => void;
} = {}) {
  const { openPaywall } = usePaywall();

  const {
    data: billingData,
    error: billingError,
    mutate: mutateBilling,
  } = useSWR<{
    tier?: string;
    tier_limits?: { can_use_bayesian_icp?: boolean };
  }>("/api/elein/workspaces/billing", fetcher);
  const isBillingResolved = Boolean(billingData);
  const tier = billingData?.tier || "FREE";
  const isPro =
    isBillingResolved &&
    (isPaidWorkspaceTier(tier) || Boolean(billingData?.tier_limits?.can_use_bayesian_icp));
  const isIcpLocked = isBillingResolved && !isPro;

  // Only hit Pro-gated /api/knowledge/icp endpoints once billing resolves as Pro/Paid
  const {
    data: matrixData,
    error: matrixError,
    mutate: mutateMatrix,
    isLoading: matrixLoading,
  } = useSWR<CalibrationMatrixResponse>(
    isPro ? "/api/knowledge/icp/calibration" : null,
    fetcher
  );

  const {
    data: eventsData,
    error: eventsError,
    mutate: mutateEvents,
    isLoading: eventsLoading,
  } = useSWR<{ status: string; events: FeedbackEvent[] }>(
    isPro ? "/api/knowledge/icp/feedback-events?limit=20" : null,
    fetcher
  );

  const [activeCategoryFilter, setActiveCategoryFilter] = useState<string>("ALL");
  const [updatingSignal, setUpdatingSignal] = useState<string | null>(null);
  const [isResettingAll, setIsResettingAll] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [showResetModal, setShowResetModal] = useState(false);
  const [signalToReset, setSignalToReset] = useState<SignalCalibrationData | null>(null);

  // Simulator state
  const [testProfile, setTestProfile] = useState({
    title: "VP of Engineering",
    company: "Acme Cloud",
    headcount: 120,
    industry: "Information Technology",
    funding: "Series A",
    recent_posts: true,
  });

  const [simulating, setSimulating] = useState(false);
  const [simulatingOutcome, setSimulatingOutcome] = useState<string | null>(null);
  const [simResult, setSimResult] = useState<{ score: number; reasoning: string } | null>(null);

  useEffect(() => {
    if (!showResetModal) return;
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !isResettingAll) {
        setShowResetModal(false);
      }
    };
    window.addEventListener("keydown", handleEsc, true);
    return () => window.removeEventListener("keydown", handleEsc, true);
  }, [showResetModal, isResettingAll]);

  const signals = matrixData?.signals || [];
  const totalObservations = matrixData?.total_observations ?? 0;
  const baselineObservations = matrixData?.baseline_observations ?? 38;
  const learnedObservations = matrixData?.learned_observations ?? 0;
  const recommendedScoreGate = matrixData?.recommended_score_gate ?? null;
  const driftWarnings = matrixData?.model_drift_warnings || [];
  const events = eventsData?.events || [];

  const filteredSignals =
    activeCategoryFilter === "ALL"
      ? signals
      : signals.filter((s) => s.category?.toUpperCase() === activeCategoryFilter);

  const handleToggleFreeze = async (signal: SignalCalibrationData) => {
    if (!isBillingResolved) return;
    if (isIcpLocked) {
      openPaywall({ featureName: "Bayesian ICP Machine Learning" });
      return;
    }
    const newFreezeState = !signal.is_frozen;
    setUpdatingSignal(signal.signal_name);
    try {
      const res = await fetchWithAuth(
        `/api/knowledge/icp/signals/${signal.signal_name}/calibrate`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ is_frozen: newFreezeState }),
        }
      );
      if (res.ok) {
        toast.success(
          newFreezeState
            ? `Signal "${signal.label}" locked against automated updates.`
            : `Signal "${signal.label}" unlocked for auto-learning.`
        );
        mutateMatrix();
        mutateEvents();
      } else {
        const err = await res.json().catch(() => ({}));
        toast.error(err.detail || "Failed to update freeze state");
      }
    } catch (e: any) {
      toast.error(e?.message || "Network error");
    } finally {
      setUpdatingSignal(null);
    }
  };

  const handleMultiplierChange = async (signal: SignalCalibrationData, newMultiplier: number) => {
    if (!isBillingResolved) return;
    if (isIcpLocked) {
      openPaywall({ featureName: "Bayesian ICP Machine Learning" });
      return;
    }
    setUpdatingSignal(signal.signal_name);
    try {
      const res = await fetchWithAuth(
        `/api/knowledge/icp/signals/${signal.signal_name}/calibrate`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ weight_multiplier: newMultiplier }),
        }
      );
      if (res.ok) {
        toast.success(`Weight multiplier for "${signal.label}" set to ${newMultiplier}x`);
        mutateMatrix();
        mutateEvents();
      } else {
        const err = await res.json().catch(() => ({}));
        toast.error(err.detail || "Failed to update multiplier");
      }
    } catch (e: any) {
      toast.error(e?.message || "Network error");
    } finally {
      setUpdatingSignal(null);
    }
  };

  const confirmResetSingleSignal = async () => {
    if (!signalToReset || !isBillingResolved) return;
    if (isIcpLocked) {
      setSignalToReset(null);
      openPaywall({ featureName: "Bayesian ICP Machine Learning" });
      return;
    }
    const signal = signalToReset;
    setSignalToReset(null);
    setUpdatingSignal(signal.signal_name);
    try {
      const res = await fetchWithAuth(
        `/api/knowledge/icp/signals/${signal.signal_name}/calibrate`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ reset_to_prior: true }),
        }
      );
      if (res.ok) {
        toast.success(`Signal "${signal.label}" reset to neutral prior Beta(2,2)`);
        mutateMatrix();
        mutateEvents();
      } else {
        const err = await res.json().catch(() => ({}));
        toast.error(err.detail || "Failed to reset signal");
      }
    } catch (e: any) {
      toast.error(e?.message || "Network error");
    } finally {
      setUpdatingSignal(null);
    }
  };

  const handleResetAllSignals = async () => {
    if (!isBillingResolved) return;
    if (isIcpLocked) {
      openPaywall({ featureName: "Bayesian ICP Machine Learning" });
      return;
    }
    setIsResettingAll(true);
    try {
      const res = await fetchWithAuth("/api/knowledge/icp/reset-all", {
        method: "POST",
      });
      if (res.ok) {
        toast.success("All Bayesian weights restored to baseline Beta(2,2)");
        setShowResetModal(false);
        mutateMatrix();
        mutateEvents();
      } else {
        const err = await res.json().catch(() => ({}));
        toast.error(err.detail || "Failed to reset signals");
      }
    } catch (e: any) {
      toast.error(e?.message || "Network error");
    } finally {
      setIsResettingAll(false);
    }
  };

  const handleSimulateScore = async () => {
    if (!isBillingResolved) return;
    if (isIcpLocked) {
      openPaywall({ featureName: "Bayesian ICP Machine Learning" });
      return;
    }
    setSimulating(true);
    try {
      const res = await fetchWithAuth("/api/knowledge/icp/score", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ profile_data: testProfile }),
      });
      const json = await res.json().catch(() => ({}));
      if (res.ok && json.status === "success") {
        setSimResult({ score: json.score, reasoning: json.reasoning });
        toast.success("Lead fit score computed");
      } else {
        if (res.status === 402 || res.status === 403) {
          openPaywall({ featureName: "Bayesian ICP Machine Learning" });
          return;
        }
        toast.error(json.detail || "Failed to calculate score");
      }
    } catch (e: any) {
      toast.error(e?.message || "Simulation error");
    } finally {
      setSimulating(false);
    }
  };

  const handleSimulateOutcome = async (
    outcome: "MEETING_BOOKED" | "POSITIVE_REPLY" | "GHOSTED_OR_LOST"
  ) => {
    if (!isBillingResolved) return;
    if (isIcpLocked) {
      openPaywall({ featureName: "Bayesian ICP Machine Learning" });
      return;
    }
    if (simulatingOutcome) return;
    setSimulatingOutcome(outcome);

    const titleLower = testProfile.title.toLowerCase();
    const industryLower = testProfile.industry.toLowerCase();
    const hasDecisionTitle = ["vp", "director", "head", "founder", "chief", "cxo", "ceo", "cro", "cmo", "cto"].some(
      (r) => titleLower.includes(r)
    );
    const hasTargetIndustry = ["software", "tech", "saas", "fintech", "cloud", "information"].some(
      (i) => industryLower.includes(i)
    );

    try {
      const res = await fetchWithAuth("/api/knowledge/icp/record-outcome", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          lead_id: `simulated_${Date.now()}`,
          outcome,
          details: { source: "simulator", title: testProfile.title, industry: testProfile.industry },
          signal_flags: {
            is_decision_maker: hasDecisionTitle,
            is_target_industry: hasTargetIndustry,
            is_target_size: testProfile.headcount >= 50 && testProfile.headcount < 500,
            mid_market_enterprise: testProfile.headcount >= 500,
            has_recent_activity: testProfile.recent_posts,
            has_funding: testProfile.funding !== "None",
          },
        }),
      });
      if (res.ok) {
        toast.success(`Recorded ${outcome.replace(/_/g, " ").toLowerCase()} signal`);
        await mutateMatrix();
        await mutateEvents();
        if (simResult) {
          await handleSimulateScore();
        }
      } else {
        const err = await res.json().catch(() => ({}));
        toast.error(err.detail || "Failed to record learning outcome");
      }
    } catch {
      toast.error("Failed to record learning signal");
    } finally {
      setSimulatingOutcome(null);
    }
  };

  const handleRefresh = async () => {
    if (isRefreshing || !isPro) return;
    setIsRefreshing(true);
    try {
      const results = await Promise.all([mutateMatrix(), mutateEvents()]);
      if (results.some((r) => r === undefined)) {
        toast.error("Failed to refresh qualification model");
        return;
      }
      toast.success("Qualification model refreshed");
    } catch (e: any) {
      toast.error(e?.message || "Failed to refresh qualification model");
    } finally {
      setIsRefreshing(false);
    }
  };

  const getEventBadge = (type: string) => {
    switch (type) {
      case "MEETING_BOOKED":
        return (
          <span className="text-[11px] font-medium px-2 py-0.5 rounded-md bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border border-emerald-500/20">
            Meeting Booked (+3x Win)
          </span>
        );
      case "POSITIVE_REPLY":
        return (
          <span className="text-[11px] font-medium px-2 py-0.5 rounded-md bg-primary/10 text-primary border border-primary/20">
            Positive Reply (+2x Win)
          </span>
        );
      case "CONNECTION_ACCEPTED":
      case "WON":
        return (
          <span className="text-[11px] font-medium px-2 py-0.5 rounded-md bg-muted text-foreground border border-border">
            {type === "WON" ? "Converted (+1x Win)" : "Connected (+1x Win)"}
          </span>
        );
      case "GHOSTED_OR_LOST":
      case "LOST":
      case "lost":
        return (
          <span className="text-[11px] font-medium px-2 py-0.5 rounded-md bg-rose-500/10 text-rose-700 dark:text-rose-400 border border-rose-500/20">
            Ghosted / Lost (+1x Loss)
          </span>
        );
      case "MANUAL_OVERRIDE":
        return (
          <span className="text-[11px] font-medium px-2 py-0.5 rounded-md bg-muted text-muted-foreground border border-border">
            Operator Override
          </span>
        );
      case "RESET_ALL":
        return (
          <span className="text-[11px] font-medium px-2 py-0.5 rounded-md bg-amber-500/10 text-amber-700 dark:text-amber-400 border border-amber-500/20">
            Reset to Defaults
          </span>
        );
      default:
        return (
          <span className="text-[11px] font-medium px-2 py-0.5 rounded-md bg-muted text-muted-foreground border border-border">
            {type}
          </span>
        );
    }
  };

  return (
    <div className="space-y-6 pb-8">
      {/* ── Congruent Section Header matching CompanyInfoLinearFlow ── */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold tracking-tight text-foreground">
              Lead Fit AI
            </h2>
            {isBillingResolved && isPro ? (
              <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-medium bg-primary/10 text-primary border border-primary/20">
                Active Model
              </span>
            ) : isBillingResolved ? (
              <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-medium bg-muted text-muted-foreground border border-border font-mono">
                PRO
              </span>
            ) : null}
          </div>
          <p className="text-xs text-muted-foreground leading-relaxed">
            Adaptive Bayesian prospect qualification that learns from booked meetings, replies, and drop-offs across your campaigns.
          </p>
        </div>

        {isPro && (
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setShowResetModal(true)}
              className="h-9 px-3 rounded-lg border border-border bg-card hover:bg-muted text-muted-foreground hover:text-foreground text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer"
              title="Reset all qualification weights to factory defaults"
            >
              <ShieldAlert size={13} />
              <span>Reset All</span>
            </button>
            <button
              type="button"
              aria-label="Refresh qualification matrix"
              disabled={isRefreshing}
              onClick={handleRefresh}
              className="h-9 w-9 flex items-center justify-center rounded-lg border border-border bg-card hover:bg-muted text-muted-foreground hover:text-foreground transition-colors cursor-pointer disabled:opacity-50"
              title="Refresh Matrix"
            >
              <RefreshCw
                size={13}
                className={isRefreshing || matrixLoading || eventsLoading ? "animate-spin" : ""}
              />
            </button>
          </div>
        )}
      </div>

      {/* ── Pre-resolution Loading / Billing Error Gate ── */}
      {!isBillingResolved && !billingError && (
        <div className="space-y-4">
          <div className="p-5 rounded-lg border border-border bg-card shadow-xs">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              {[1, 2, 3].map((i) => (
                <div key={i} className="h-20 rounded-lg bg-muted/40 motion-safe:animate-pulse" />
              ))}
            </div>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3.5">
            {[1, 2, 3].map((i) => (
              <div
                key={i}
                className="h-44 rounded-lg bg-muted/30 border border-border/40 motion-safe:animate-pulse"
              />
            ))}
          </div>
        </div>
      )}

      {!isBillingResolved && billingError && (
        <div className="p-4 rounded-xl border border-destructive/30 bg-destructive/10 text-left flex items-center justify-between gap-4">
          <div className="space-y-1">
            <p className="text-xs font-medium text-destructive">
              Failed to verify workspace plan
            </p>
            <p className="text-xs text-muted-foreground leading-relaxed">
              {billingError?.message || "Unable to confirm subscription tier for Lead Fit AI."}
            </p>
          </div>
          <button
            type="button"
            onClick={() => mutateBilling()}
            className="px-3 py-1.5 rounded-lg text-xs font-medium border border-border bg-background hover:bg-muted text-foreground flex items-center gap-1.5 shrink-0 cursor-pointer transition-colors"
          >
            <RefreshCw size={12} />
            <span>Retry</span>
          </button>
        </div>
      )}

      {/* ── Growth Pro Lock Banner (Only shown after billing confirms Free tier) ── */}
      {isIcpLocked && (
        <div className="p-5 rounded-lg border border-border bg-card shadow-xs flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
          <div className="flex items-start gap-3">
            <div className="w-8 h-8 rounded-lg bg-muted/60 border border-border/50 flex items-center justify-center text-foreground/80 shrink-0 mt-0.5">
              <Sparkles size={16} />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h3 className="text-sm font-medium text-foreground">
                  Lead Fit AI (Bayesian ICP Calibration)
                </h3>
                <span className="text-[11px] font-medium px-2 py-0.5 rounded-md bg-primary/10 text-primary border border-primary/20 font-mono">
                  Growth Pro
                </span>
              </div>
              <p className="text-xs text-muted-foreground mt-1 max-w-xl leading-relaxed">
                Automatically scores lead buying intent before outreach. As prospects book meetings or reply, Lead Fit AI calibrates job-title, company-size, and activity weights to protect credits.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => openPaywall({ featureName: "Bayesian ICP Machine Learning" })}
            className="h-9 inline-flex items-center gap-1.5 px-4 rounded-lg bg-foreground text-background text-xs font-medium hover:bg-foreground/90 transition-all shadow-xs shrink-0 whitespace-nowrap cursor-pointer"
          >
            <span>Unlock Lead Fit AI</span>
            <ArrowUpRight size={13} />
          </button>
        </div>
      )}

      {/* ── API Error State Banner ── */}
      {isPro && matrixError && (
        <div className="p-4 rounded-xl border border-destructive/30 bg-destructive/10 text-left flex items-center justify-between gap-4">
          <div className="space-y-1">
            <p className="text-xs font-medium text-destructive">
              Failed to load Bayesian ICP calibration matrix
            </p>
            <p className="text-xs text-muted-foreground leading-relaxed">
              {matrixError?.message || "The calibration service returned an unexpected error."}
            </p>
          </div>
          <button
            type="button"
            onClick={() => mutateMatrix()}
            className="px-3 py-1.5 rounded-lg text-xs font-medium border border-border bg-background hover:bg-muted text-foreground flex items-center gap-1.5 shrink-0 cursor-pointer transition-colors"
          >
            <RefreshCw size={12} />
            <span>Retry</span>
          </button>
        </div>
      )}

      {/* Main Pro Studio Content (Only rendered after billing resolves as Pro) */}
      {isPro && (
        <>
          {/* ── Cockpit Summary & Gate Gauge ── */}
          <div className="p-5 rounded-lg border border-border bg-card shadow-xs space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div className="p-3.5 rounded-lg bg-muted/20 border border-border/60">
                <p className="text-[11px] text-muted-foreground uppercase font-medium tracking-wider">
                  Tracked Lead Traits
                </p>
                <p className="text-xl font-mono font-medium text-foreground mt-1">
                  {matrixLoading ? "—" : signals.length}
                </p>
                <p className="text-[11px] text-muted-foreground mt-0.5">
                  Firmographic, behavioral &amp; intent
                </p>
              </div>

              <div className="p-3.5 rounded-lg bg-muted/20 border border-border/60">
                <p className="text-[11px] text-muted-foreground uppercase font-medium tracking-wider">
                  Learned Outcomes
                </p>
                <p className="text-xl font-mono font-medium text-foreground mt-1">
                  {matrixLoading ? "—" : learnedObservations}
                </p>
                <p className="text-[11px] text-muted-foreground mt-0.5">
                  +{baselineObservations} prior baseline points (total {totalObservations})
                </p>
              </div>

              <div className="p-3.5 rounded-lg bg-muted/20 border border-border/60">
                <div className="flex items-center justify-between">
                  <p className="text-[11px] text-muted-foreground uppercase font-medium tracking-wider">
                    Recommended Gate
                  </p>
                  <Gauge size={13} className="text-muted-foreground" />
                </div>
                <p className="text-xl font-mono font-medium text-foreground mt-1">
                  {recommendedScoreGate !== null ? `${recommendedScoreGate}/100` : "—"}
                </p>
                <p className="text-[11px] text-muted-foreground mt-0.5">
                  Suggested threshold for ICP Gate nodes
                </p>
              </div>
            </div>

            {recommendedScoreGate !== null && (
              <div className="pt-3 border-t border-border/60 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <p className="text-xs text-muted-foreground leading-relaxed">
                  Campaigns using <strong className="text-foreground">ICP Score Gate</strong> or <strong className="text-foreground">AI Score ICP</strong> hold leads scoring below this threshold to conserve daily sends and credits.
                </p>
                <div className="flex items-center gap-3 shrink-0">
                  <div className="w-36 bg-muted h-2 rounded-full overflow-hidden border border-border/60">
                    <div
                      className="bg-foreground h-full rounded-full transition-all duration-500"
                      style={{ width: `${recommendedScoreGate}%` }}
                    />
                  </div>
                  <span className="text-xs font-mono font-medium text-foreground">
                    {recommendedScoreGate}%
                  </span>
                </div>
              </div>
            )}
          </div>

          {/* ── Model Drift Radar Alert Banner ── */}
          {driftWarnings.length > 0 && (
            <div className="space-y-2">
              <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                <Zap size={13} className="text-amber-500" />
                <span>Real-Time Conversion Trends</span>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {driftWarnings.map((warn, idx) => (
                  <div
                    key={idx}
                    className="p-3.5 rounded-lg border border-border bg-card shadow-xs flex items-start gap-2.5"
                  >
                    <div className="w-6 h-6 rounded-md bg-muted/60 border border-border/40 flex items-center justify-center text-muted-foreground shrink-0 mt-0.5">
                      {warn.severity === "POSITIVE_ACCELERATION" ? (
                        <Flame size={13} className="text-emerald-500" />
                      ) : (
                        <AlertTriangle size={13} className="text-amber-500" />
                      )}
                    </div>
                    <div>
                      <div className="flex items-center gap-2">
                        <h4 className="text-xs font-medium text-foreground">{warn.label}</h4>
                        <span className="text-[11px] font-medium px-2 py-0.5 rounded-md bg-muted text-muted-foreground border border-border/50 font-mono">
                          {warn.severity === "POSITIVE_ACCELERATION"
                            ? "High Win Rate"
                            : "Low Win Rate"}
                        </span>
                      </div>
                      <p className="text-[11px] text-muted-foreground mt-0.5 leading-relaxed">
                        {warn.message}
                      </p>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* ── Signal Calibration Studio Matrix ── */}
          <div className="space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h3 className="text-xs font-semibold text-foreground tracking-tight flex items-center gap-1.5">
                  <BarChart3 size={14} className="text-muted-foreground" />
                  Lead Qualification Rules &amp; Learning
                </h3>
                <p className="text-xs text-muted-foreground mt-0.5">
                  Booked meetings (+3x) and positive replies (+2x) boost trait priority; ghosted runs (+1x loss) lower it.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-1 p-0.5 rounded-lg bg-muted/30 border border-border/60 self-start sm:self-auto">
                {["ALL", "FIRMOGRAPHIC", "BEHAVIORAL", "INTENT"].map((cat) => (
                  <button
                    type="button"
                    key={cat}
                    onClick={() => setActiveCategoryFilter(cat)}
                    className={`text-[11px] font-medium px-2.5 py-1 rounded-md transition-all cursor-pointer ${
                      activeCategoryFilter === cat
                        ? "bg-card text-foreground shadow-2xs border border-border/60"
                        : "text-muted-foreground hover:text-foreground hover:bg-muted/30"
                    }`}
                  >
                    {cat}
                  </button>
                ))}
              </div>
            </div>

            {matrixLoading ? (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3.5">
                {[1, 2, 3, 4, 5, 6].map((i) => (
                  <div key={i} className="h-52 rounded-lg bg-muted/30 border border-border/40 motion-safe:animate-pulse" />
                ))}
              </div>
            ) : filteredSignals.length === 0 ? (
              <div className="p-8 rounded-lg border border-dashed border-border bg-card text-center space-y-2">
                <p className="text-xs font-medium text-foreground">
                  No qualification traits in &ldquo;{activeCategoryFilter}&rdquo;
                </p>
                {activeCategoryFilter !== "ALL" && (
                  <button
                    type="button"
                    onClick={() => setActiveCategoryFilter("ALL")}
                    className="text-xs text-primary hover:underline cursor-pointer"
                  >
                    Show all traits
                  </button>
                )}
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3.5">
                {filteredSignals.map((signal) => {
                  const isBusy = updatingSignal === signal.signal_name;
                  const ciLower = Math.max(0, Math.min(1, signal.credible_interval_lower));
                  const ciUpper = Math.max(ciLower, Math.min(1, signal.credible_interval_upper));
                  const ciLowerPct = (ciLower * 100).toFixed(1);
                  const ciUpperPct = (ciUpper * 100).toFixed(1);
                  const barLeft = Math.max(0, Math.min(95, ciLower * 100));
                  const barWidth = Math.max(5, Math.min(100 - barLeft, (ciUpper - ciLower) * 100));
                  const markerLeft = Math.max(0, Math.min(97, signal.raw_mean * 100 - 1.5));
                  const rawMeanPct = (signal.raw_mean * 100).toFixed(1);
                  const effectiveWeight = signal.effective_weight.toFixed(2);

                  return (
                    <div
                      key={signal.signal_name}
                      className="p-4 rounded-lg border border-border bg-card hover:border-foreground/20 transition-all flex flex-col justify-between shadow-xs"
                    >
                      <div>
                        <div className="flex items-start justify-between gap-2 mb-2">
                          <div>
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="text-[11px] font-medium px-1.5 py-0.5 rounded-md bg-muted text-muted-foreground border border-border/60">
                                {signal.category}
                              </span>
                              <span className="text-[11px] font-medium px-1.5 py-0.5 rounded-md bg-muted text-muted-foreground border border-border/60">
                                {signal.confidence_tier}
                              </span>
                            </div>
                            <h4 className="text-xs font-medium text-foreground mt-1.5">
                              {signal.label}
                            </h4>
                          </div>

                          <button
                            type="button"
                            onClick={() => handleToggleFreeze(signal)}
                            disabled={isBusy}
                            className={`p-1.5 rounded-md border transition-all cursor-pointer flex items-center gap-1 text-[11px] font-medium shrink-0 disabled:opacity-50 ${
                              signal.is_frozen
                                ? "bg-amber-500/10 border-amber-500/20 text-amber-700 dark:text-amber-400"
                                : "bg-muted/40 border-border/60 text-muted-foreground hover:text-foreground hover:bg-muted/60"
                            }`}
                            title={
                              signal.is_frozen
                                ? "Trait is locked: Click to unlock automated learning"
                                : "Auto-learning is active: Click to lock against automated changes"
                            }
                          >
                            {signal.is_frozen ? (
                              <>
                                <Lock size={11} />
                                <span>Locked</span>
                              </>
                            ) : (
                              <>
                                <Unlock size={11} />
                                <span>Auto-Learns</span>
                              </>
                            )}
                          </button>
                        </div>

                        <p className="text-xs text-muted-foreground mb-3 leading-relaxed">
                          {signal.description}
                        </p>
                      </div>

                      <div className="space-y-2.5 pt-2.5 border-t border-border/60">
                        <div className="flex items-center justify-between text-xs">
                          <div>
                            <span className="text-[11px] text-muted-foreground font-mono block uppercase">
                              Win Rate
                            </span>
                            <span className="text-xs font-mono font-medium text-foreground">
                              {rawMeanPct}%
                            </span>
                          </div>
                          <div className="text-right">
                            <span className="text-[11px] text-muted-foreground font-mono block uppercase">
                              Scoring Impact
                            </span>
                            <span className="text-xs font-mono font-medium text-foreground">
                              {effectiveWeight} ({signal.weight_multiplier}x)
                            </span>
                          </div>
                        </div>

                        <div className="space-y-1">
                          <div className="flex justify-between text-[11px] font-mono text-muted-foreground">
                            <span>95% Confidence Range</span>
                            <span className="text-foreground">
                              [{ciLowerPct}% – {ciUpperPct}%]
                            </span>
                          </div>
                          <div className="w-full bg-muted/60 h-1.5 rounded-full overflow-hidden relative border border-border/60">
                            <div
                              className="bg-foreground/25 h-full rounded-full absolute"
                              style={{ left: `${barLeft}%`, width: `${barWidth}%` }}
                            />
                            <div
                              className="bg-foreground h-full rounded-full absolute transition-all duration-300"
                              style={{ left: `${markerLeft}%`, width: "3%" }}
                            />
                          </div>
                        </div>

                        <div className="flex items-center justify-between text-[11px] font-mono text-muted-foreground bg-muted/20 px-2 py-1 rounded-md border border-border/40">
                          <span>
                            Won: <strong className="text-foreground font-medium">{signal.alpha}</strong>
                          </span>
                          <span>
                            Lost: <strong className="text-foreground font-medium">{signal.beta}</strong>
                          </span>
                          <span>
                            Total: <strong className="text-foreground font-medium">{signal.sample_size}</strong>
                          </span>
                        </div>

                        <div className="pt-1 flex items-center justify-between gap-1 text-[11px]">
                          <span className="text-muted-foreground flex items-center gap-1">
                            <Sliders size={11} /> Boost:
                          </span>
                          <div className="flex items-center gap-1">
                            {[0.5, 1.0, 1.5, 2.0].map((mult) => (
                              <button
                                type="button"
                                key={mult}
                                onClick={() => handleMultiplierChange(signal, mult)}
                                disabled={isBusy}
                                className={`px-1.5 py-0.5 rounded-md font-mono text-[11px] transition-all cursor-pointer disabled:opacity-50 ${
                                  Math.abs(signal.weight_multiplier - mult) < 0.05
                                    ? "bg-foreground text-background font-medium"
                                    : "bg-muted/40 hover:bg-muted text-muted-foreground hover:text-foreground"
                                }`}
                              >
                                {mult}x
                              </button>
                            ))}
                            <button
                              type="button"
                              aria-label={`Reset ${signal.label} to prior baseline`}
                              onClick={() => setSignalToReset(signal)}
                              disabled={isBusy}
                              className="p-1 rounded-md bg-muted/30 hover:bg-destructive/10 text-muted-foreground hover:text-destructive transition-all cursor-pointer ml-1 disabled:opacity-50"
                              title="Reset this trait to baseline default"
                            >
                              <RotateCcw size={10} />
                            </button>
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* ── Chronological Adaptive Feedback Ledger ── */}
          <div className="p-5 rounded-lg border border-border bg-card shadow-xs space-y-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <History size={14} className="text-muted-foreground" />
                <h3 className="text-xs font-semibold text-foreground">
                  Live Conversion Learning History
                </h3>
              </div>
              <span className="text-[11px] text-muted-foreground font-mono">
                Recent Outcomes
              </span>
            </div>

            {eventsError && (
              <div className="p-3 rounded-lg border border-destructive/30 bg-destructive/10 flex items-center justify-between gap-3">
                <p className="text-xs text-destructive">Failed to load feedback event log.</p>
                <button
                  type="button"
                  onClick={() => mutateEvents()}
                  className="text-xs font-medium text-foreground underline cursor-pointer"
                >
                  Retry
                </button>
              </div>
            )}

            <div className="divide-y divide-border/50 max-h-60 overflow-y-auto custom-scrollbar pr-1">
              {eventsLoading ? (
                <div className="space-y-2 py-2">
                  {[1, 2, 3].map((i) => (
                    <div key={i} className="h-9 bg-muted/30 rounded-md motion-safe:animate-pulse" />
                  ))}
                </div>
              ) : events.length === 0 ? (
                <div className="py-6 text-center text-xs text-muted-foreground">
                  No outcome events recorded yet. As prospects book meetings and reply, learning events stream here in real time.
                </div>
              ) : (
                events.map((evt) => {
                  const summaryText = formatEventDetails(evt.details);
                  return (
                    <div
                      key={evt.id}
                      className="py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                    >
                      <div className="flex items-start sm:items-center gap-2.5">
                        {getEventBadge(evt.event_type)}
                        <div>
                          <span className="font-medium text-foreground">
                            {evt.signals_affected?.join(", ") || "No signals modified"}
                          </span>
                          {summaryText && (
                            <span className="text-[11px] text-muted-foreground block mt-0.5">
                              {summaryText}
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="text-[11px] text-muted-foreground font-mono shrink-0">
                        {new Date(evt.created_at).toLocaleString([], {
                          month: "short",
                          day: "numeric",
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* ── Interactive Prospect Score Simulator ── */}
          <div className="p-5 rounded-lg border border-border bg-card shadow-xs">
            <div className="flex items-center justify-between mb-4">
              <div>
                <h3 className="text-xs font-semibold text-foreground flex items-center gap-1.5">
                  <Layers size={14} className="text-muted-foreground" />
                  Lead Qualification Simulator
                </h3>
                <p className="text-xs text-muted-foreground mt-0.5">
                  Score a test prospect profile against your live Bayesian weights before launching outreach.
                </p>
              </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-5 items-start">
              {/* Form */}
              <div className="space-y-3 bg-muted/15 p-4 rounded-lg border border-border/60">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label
                      htmlFor="icp-sim-title"
                      className="text-[11px] font-medium text-muted-foreground mb-1 block"
                    >
                      Job Title
                    </label>
                    <input
                      id="icp-sim-title"
                      type="text"
                      value={testProfile.title}
                      onChange={(e) =>
                        setTestProfile({ ...testProfile, title: e.target.value })
                      }
                      className="w-full text-xs px-3 py-2 rounded-lg bg-background border border-border text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="icp-sim-company"
                      className="text-[11px] font-medium text-muted-foreground mb-1 block"
                    >
                      Company Name
                    </label>
                    <input
                      id="icp-sim-company"
                      type="text"
                      value={testProfile.company}
                      onChange={(e) =>
                        setTestProfile({ ...testProfile, company: e.target.value })
                      }
                      className="w-full text-xs px-3 py-2 rounded-lg bg-background border border-border text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label
                      htmlFor="icp-sim-headcount"
                      className="text-[11px] font-medium text-muted-foreground mb-1 block"
                    >
                      Headcount
                    </label>
                    <input
                      id="icp-sim-headcount"
                      type="number"
                      min={0}
                      value={testProfile.headcount}
                      onChange={(e) =>
                        setTestProfile({
                          ...testProfile,
                          headcount: Math.max(0, parseInt(e.target.value, 10) || 0),
                        })
                      }
                      className="w-full text-xs px-3 py-2 rounded-lg bg-background border border-border text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="icp-sim-industry"
                      className="text-[11px] font-medium text-muted-foreground mb-1 block"
                    >
                      Industry Vertical
                    </label>
                    <input
                      id="icp-sim-industry"
                      type="text"
                      value={testProfile.industry}
                      onChange={(e) =>
                        setTestProfile({ ...testProfile, industry: e.target.value })
                      }
                      className="w-full text-xs px-3 py-2 rounded-lg bg-background border border-border text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="icp-sim-funding"
                      className="text-[11px] font-medium text-muted-foreground mb-1 block"
                    >
                      Funding Stage
                    </label>
                    <CustomSelect
                      value={testProfile.funding}
                      onValueChange={(val) =>
                        setTestProfile({ ...testProfile, funding: val })
                      }
                      size="sm"
                      triggerClassName="w-full text-xs rounded-lg bg-background border-border text-foreground h-9"
                      options={[
                        { value: "None", label: "Bootstrapped / None" },
                        { value: "Seed", label: "Seed" },
                        { value: "Series A", label: "Series A" },
                        { value: "Series B+", label: "Series B+" },
                      ]}
                    />
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <label
                    htmlFor="icp-sim-posts"
                    className="text-xs font-normal text-foreground flex items-center gap-2 cursor-pointer"
                  >
                    <input
                      id="icp-sim-posts"
                      type="checkbox"
                      checked={testProfile.recent_posts}
                      onChange={(e) =>
                        setTestProfile({ ...testProfile, recent_posts: e.target.checked })
                      }
                      className="rounded border-border text-foreground focus:ring-ring"
                    />
                    <span>Active posts in last 14 days</span>
                  </label>

                  <button
                    type="button"
                    onClick={handleSimulateScore}
                    disabled={simulating}
                    className="h-9 px-3.5 bg-foreground text-background hover:bg-foreground/90 text-xs font-medium rounded-lg transition-all shadow-xs flex items-center gap-1.5 disabled:opacity-50 cursor-pointer whitespace-nowrap"
                  >
                    {simulating ? (
                      <RefreshCw size={13} className="animate-spin" />
                    ) : (
                      <Play size={13} />
                    )}
                    <span>{simulating ? "Scoring..." : "Run Evaluation"}</span>
                  </button>
                </div>
              </div>

              {/* Results Display */}
              <div className="p-4 rounded-lg border border-border bg-muted/15 h-full flex flex-col justify-between">
                {simResult ? (
                  <div>
                    <div className="flex items-center justify-between pb-3 border-b border-border/60 mb-3">
                      <span className="text-xs font-medium text-muted-foreground">
                        Computed Fit Score
                      </span>
                      <span className="text-xl font-mono font-medium px-2.5 py-0.5 rounded-md border border-border bg-card text-foreground">
                        {simResult.score}/100
                      </span>
                    </div>

                    <div className="space-y-2">
                      <div className="flex items-center justify-between">
                        <p className="text-xs font-medium text-foreground">
                          Qualification Analysis:
                        </p>
                        {recommendedScoreGate !== null && (
                          <span
                            className={`text-[11px] font-medium px-2 py-0.5 rounded-md ${
                              simResult.score >= recommendedScoreGate
                                ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border border-emerald-500/20"
                                : "bg-amber-500/10 text-amber-700 dark:text-amber-400 border border-amber-500/20"
                            }`}
                          >
                            {simResult.score >= recommendedScoreGate
                              ? "Passed Recommended Gate"
                              : "Below Recommended Gate"}
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-muted-foreground leading-relaxed bg-card p-3 rounded-lg border border-border/60">
                        {simResult.reasoning ||
                          "Evaluation completed against your conversion history."}
                      </p>
                    </div>

                    <div className="mt-4 pt-3 border-t border-border/60">
                      <p className="text-[11px] font-medium text-muted-foreground mb-2">
                        Train Model with Outcome (Updates Live Weights):
                      </p>
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                        <button
                          type="button"
                          disabled={Boolean(simulatingOutcome)}
                          onClick={() => handleSimulateOutcome("MEETING_BOOKED")}
                          className="py-1.5 px-2 rounded-lg bg-card hover:bg-muted text-foreground border border-border text-[11px] font-medium flex items-center justify-center gap-1 transition-all cursor-pointer whitespace-nowrap disabled:opacity-50"
                        >
                          <UserCheck size={12} className="text-emerald-500 shrink-0" />
                          <span>Booked (+3x)</span>
                        </button>
                        <button
                          type="button"
                          disabled={Boolean(simulatingOutcome)}
                          onClick={() => handleSimulateOutcome("POSITIVE_REPLY")}
                          className="py-1.5 px-2 rounded-lg bg-card hover:bg-muted text-foreground border border-border text-[11px] font-medium flex items-center justify-center gap-1 transition-all cursor-pointer whitespace-nowrap disabled:opacity-50"
                        >
                          <MessageSquare size={12} className="shrink-0" />
                          <span>Reply (+2x)</span>
                        </button>
                        <button
                          type="button"
                          disabled={Boolean(simulatingOutcome)}
                          onClick={() => handleSimulateOutcome("GHOSTED_OR_LOST")}
                          className="py-1.5 px-2 rounded-lg bg-card hover:bg-muted text-foreground border border-border text-[11px] font-medium flex items-center justify-center gap-1 transition-all cursor-pointer whitespace-nowrap disabled:opacity-50"
                        >
                          <UserX size={12} className="text-rose-500 shrink-0" />
                          <span>Lost (+1x)</span>
                        </button>
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="h-full flex flex-col items-center justify-center py-8 text-center">
                    <div className="w-8 h-8 rounded-lg bg-muted border border-border flex items-center justify-center text-muted-foreground mb-2">
                      <Play size={14} />
                    </div>
                    <p className="text-xs font-medium text-foreground">Ready to Evaluate</p>
                    <p className="text-[11px] text-muted-foreground max-w-xs mt-0.5 leading-relaxed">
                      Fill in a test prospect profile and click Run Evaluation to verify live Lead Fit scoring.
                    </p>
                  </div>
                )}
              </div>
            </div>
          </div>
        </>
      )}

      {onNavigateTab && (
        <div className="pt-2">
          <button
            type="button"
            onClick={() => onNavigateTab("ai_models")}
            className="w-full p-4 rounded-xl border border-border bg-card hover:bg-muted/30 transition-colors flex items-center justify-between text-left cursor-pointer group"
          >
            <div>
              <p className="text-xs font-semibold text-foreground">
                Next Step: Configure AI Models
              </p>
              <p className="text-[11px] text-muted-foreground mt-0.5">
                Audit token telemetry and choose the AI engine used for personalization and reply drafting.
              </p>
            </div>
            <ArrowRight
              size={15}
              className="text-muted-foreground group-hover:text-foreground group-hover:translate-x-0.5 transition-all shrink-0"
            />
          </button>
        </div>
      )}

      {/* ── Emergency Circuit Breaker Confirmation Modal ── */}
      {showResetModal && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="reset-icp-modal-title"
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-background/80 backdrop-blur-xs"
          onClick={() => {
            if (!isResettingAll) setShowResetModal(false);
          }}
        >
          <div
            className="w-full max-w-md bg-card border border-border rounded-xl p-6 shadow-2xl space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between">
              <div className="flex items-center gap-3">
                <div className="p-2 rounded-lg bg-destructive/10 text-destructive border border-destructive/20">
                  <ShieldAlert size={18} />
                </div>
                <div>
                  <h3 id="reset-icp-modal-title" className="text-sm font-medium text-foreground">
                    Reset Qualification Model
                  </h3>
                  <p className="text-[11px] text-muted-foreground mt-0.5">
                    Restores all priors to neutral factory baseline Beta(2,2).
                  </p>
                </div>
              </div>
              <button
                type="button"
                aria-label="Close reset dialog"
                disabled={isResettingAll}
                onClick={() => setShowResetModal(false)}
                className="text-muted-foreground hover:text-foreground p-1 cursor-pointer"
              >
                <X size={16} />
              </button>
            </div>

            <div className="p-3.5 rounded-lg bg-muted/30 border border-border text-xs text-muted-foreground leading-relaxed">
              This will restore all Bayesian signal weights, unfreeze locked signals, and reset multipliers back to{" "}
              <strong className="text-foreground">1.0x</strong>. Your conversion event ledger remains intact for auditability.
            </div>

            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                disabled={isResettingAll}
                onClick={() => setShowResetModal(false)}
                className="px-3 py-1.5 rounded-lg border border-border text-xs font-medium text-muted-foreground hover:text-foreground cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isResettingAll}
                onClick={handleResetAllSignals}
                className="px-4 py-1.5 rounded-lg bg-destructive hover:bg-destructive/90 text-destructive-foreground text-xs font-medium flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                {isResettingAll ? (
                  <RefreshCw size={12} className="animate-spin" />
                ) : (
                  <ShieldAlert size={12} />
                )}
                <span>Confirm Full Reset</span>
              </button>
            </div>
          </div>
        </div>
      )}

      <ConfirmModal
        isOpen={!!signalToReset}
        title="Reset Signal Prior"
        description={`Reset "${signalToReset?.label || "this trait"}" back to neutral baseline Beta(2,2)?`}
        confirmLabel="Reset Signal"
        onConfirm={confirmResetSingleSignal}
        onCancel={() => setSignalToReset(null)}
      />
    </div>
  );
}
