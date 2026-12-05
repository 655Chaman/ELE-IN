import { useState, useEffect } from "react";
import {
  Key,
  Lock,
  ArrowUpRight,
  ArrowRight,
  Check,
  RefreshCw,
  Coins,
  Server,
  Eye,
  EyeOff,
  Trash2,
  Activity,
  Layers,
  Clock,
  Gauge,
  AlertTriangle,
} from "lucide-react";
import useSWR from "swr";
import { fetchWithAuth, fetcher, classifyPaywallError } from "@/lib/apiClient";
import { usePaywall } from "@/contexts/PaywallContext";
import { ConfirmModal } from "@/components/ConfirmModal";
import { toast } from "sonner";

function isTierUpgradeError(status: number, data: unknown): boolean {
  if (status === 402) return true;
  if (status !== 403) return false;
  const obj = data && typeof data === "object" ? (data as Record<string, any>) : {};
  const detail = String(obj.detail || obj.message || "").toLowerCase();
  const code = String(obj.code || obj.error || "").toLowerCase();
  if (
    /\b(owner|owners|admin|admins|permission|permissions|role|roles)\b/i.test(detail) ||
    /\b(owner|admin|permission|role|forbidden)\b/i.test(code)
  ) {
    return false;
  }
  const classified = classifyPaywallError(status, data);
  if (classified?.type === "tier") return true;
  return /\b(tier|plan|pro|enterprise|upgrade|subscription)\b/i.test(`${code} ${detail}`);
}

interface ModelInfo {
  id: string;
  name: string;
  provider: string;
  description: string;
  is_pro: boolean;
  cost_in: string;
  cost_out: string;
  latency: string;
  context_window: string;
}

interface TelemetryData {
  status: string;
  is_locked: boolean;
  tier: string;
  total_tokens: number;
  total_cost: number;
  total_calls: number;
  monthly_token_budget: number;
  model_breakdown: Array<{
    model: string;
    count: number;
    tokens: number;
    cost: number;
  }>;
  recent_generations: Array<{
    id: string;
    model: string;
    tokens_used: number;
    cost: number;
    prompt_preview: string;
    output_preview: string;
    created_at: string;
  }>;
}

interface AISettingsData {
  status: string;
  tier: string;
  can_choose_ai_models: boolean;
  can_byok_ai_keys: boolean;
  can_view_token_telemetry: boolean;
  default_model: string;
  byok_provider: string | null;
  byok_key_masked: string | null;
  has_byok: boolean;
  temperature: number;
  max_tokens_budget: number;
  available_models: ModelInfo[];
}

export function AIGatewayView({
  isPro,
  isBillingResolved = true,
  section = "all",
  onDirtyChange,
  onNavigateTab,
}: {
  isPro: boolean;
  isBillingResolved?: boolean;
  section?: "all" | "models" | "byok";
  onDirtyChange?: (dirty: boolean) => void;
  onNavigateTab?: (tabId: string) => void;
}) {
  const { openPaywall } = usePaywall();
  const showModelsSection = section === "all" || section === "models";
  const showByokSection = section === "all" || section === "byok";

  const {
    data: settings,
    error: settingsError,
    mutate: mutateSettings,
    isLoading: isSettingsLoading,
  } = useSWR<AISettingsData>("/api/knowledge/ai/settings", fetcher);

  const {
    data: telemetry,
    error: telemetryError,
    mutate: mutateTelemetry,
    isLoading: isTelemetryLoading,
  } = useSWR<TelemetryData>(
    showModelsSection ? "/api/knowledge/ai/telemetry" : null,
    fetcher
  );

  // BYOK form state
  const [selectedProvider, setSelectedProvider] = useState<string>("openai");
  const [providerInitialized, setProviderInitialized] = useState(false);
  const [apiKeyInput, setApiKeyInput] = useState<string>("");
  const [showKeyText, setShowKeyText] = useState<boolean>(false);
  const [isSavingKey, setIsSavingKey] = useState<boolean>(false);
  const [isTestingKey, setIsTestingKey] = useState<boolean>(false);
  const [isUpdatingModel, setIsUpdatingModel] = useState<string | null>(null);
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false);
  const [confirmDisconnectOpen, setConfirmDisconnectOpen] = useState<boolean>(false);

  // Sync active provider once settings resolve
  useEffect(() => {
    if (!providerInitialized && settings) {
      if (settings.byok_provider) {
        setSelectedProvider(settings.byok_provider);
      }
      setProviderInitialized(true);
    }
  }, [settings, providerInitialized]);

  // Report dirty BYOK input state back to EleInKnowledge tab-switch guard
  useEffect(() => {
    onDirtyChange?.(showByokSection && Boolean(apiKeyInput.trim()));
  }, [apiKeyInput, showByokSection, onDirtyChange]);

  const currentModel = settings?.default_model || "Auto-Route (Recommended)";
  const canChooseModels = isBillingResolved && (isPro || Boolean(settings?.can_choose_ai_models));
  const canByok = isBillingResolved && (isPro || Boolean(settings?.can_byok_ai_keys));
  const canViewTelemetry = isBillingResolved && (isPro || Boolean(settings?.can_view_token_telemetry));

  const handleSelectModel = async (model: ModelInfo) => {
    if (isUpdatingModel !== null) return;
    if (model.id === currentModel) return;

    if (model.is_pro && !canChooseModels) {
      openPaywall({ featureName: "Advanced AI Model Selection" });
      return;
    }

    setIsUpdatingModel(model.id);
    mutateSettings(
      (prev) => (prev ? { ...prev, default_model: model.id } : prev),
      false
    );

    try {
      const res = await fetchWithAuth("/api/knowledge/ai/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ default_model: model.id }),
      });

      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        if (isTierUpgradeError(res.status, err)) {
          openPaywall({ featureName: "Advanced AI Model Selection" });
          mutateSettings();
          return;
        }
        throw new Error(err.detail || "Failed to switch AI model");
      }

      toast.success(`Active AI Model set to ${model.name}`);
      mutateSettings();
    } catch (e: any) {
      toast.error(e?.message || "Failed to update AI model");
      mutateSettings();
    } finally {
      setIsUpdatingModel(null);
    }
  };

  const handleProviderSelect = (provId: string) => {
    if (provId === selectedProvider) return;
    setSelectedProvider(provId);
    setApiKeyInput("");
    setShowKeyText(false);
  };

  const handleTestKey = async () => {
    if (!apiKeyInput.trim()) return toast.error("Please enter an API key");
    if (!canByok) {
      openPaywall({ featureName: "Bring Your Own Key (BYOK)" });
      return;
    }
    setIsTestingKey(true);
    try {
      const res = await fetchWithAuth("/api/knowledge/ai/test-key", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider: selectedProvider,
          api_key: apiKeyInput.trim(),
          live_check: true,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (isTierUpgradeError(res.status, data)) {
          openPaywall({ featureName: "Bring Your Own Key (BYOK)" });
          return;
        }
        toast.error(data.detail || "Key validation failed");
        return;
      }
      if (data.status === "success" && data.valid) {
        toast.success(
          data.live_verified
            ? `${selectedProvider.toUpperCase()} API key verified live with provider`
            : `${selectedProvider.toUpperCase()} API key format validated`
        );
      } else {
        toast.error(data.detail || "Key validation failed");
      }
    } catch (e: any) {
      toast.error(e?.message || "Failed to validate key");
    } finally {
      setIsTestingKey(false);
    }
  };

  const handleSaveKey = async () => {
    if (!apiKeyInput.trim()) return toast.error("Please enter an API key");
    if (!canByok) {
      openPaywall({ featureName: "Bring Your Own Key (BYOK)" });
      return;
    }
    setIsSavingKey(true);
    try {
      const res = await fetchWithAuth("/api/knowledge/ai/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          byok_provider: selectedProvider,
          byok_key: apiKeyInput.trim(),
        }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        if (isTierUpgradeError(res.status, data)) {
          openPaywall({ featureName: "Bring Your Own Key (BYOK)" });
          return;
        }
        toast.error(data.detail || "Failed to save key");
        return;
      }
      toast.success(`Connected ${selectedProvider.toUpperCase()} key to secure vault`);
      setApiKeyInput("");
      setShowKeyText(false);
      mutateSettings();
    } catch (e: any) {
      toast.error(e?.message || "Failed to connect key");
    } finally {
      setIsSavingKey(false);
    }
  };

  const executeDisconnectKey = async () => {
    setConfirmDisconnectOpen(false);
    setIsSavingKey(true);
    try {
      const res = await fetchWithAuth("/api/knowledge/ai/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ remove_byok: true }),
      });
      if (res.ok) {
        toast.success("BYOK key disconnected");
        setApiKeyInput("");
        setShowKeyText(false);
        mutateSettings();
      } else {
        const err = await res.json().catch(() => ({}));
        toast.error(err.detail || "Failed to disconnect key");
      }
    } catch (e: any) {
      toast.error(e?.message || "Error disconnecting key");
    } finally {
      setIsSavingKey(false);
    }
  };

  const totalTokens = telemetry?.total_tokens || 0;
  const totalCost = telemetry?.total_cost || 0.0;
  const totalCalls = telemetry?.total_calls || 0;
  const monthlyBudget = telemetry?.monthly_token_budget || 2000000;
  const budgetPercent = Math.min(100, Math.round((totalTokens / monthlyBudget) * 100));

  const modelsList = settings?.available_models || [
    {
      id: "Auto-Route (Recommended)",
      name: "Task-Adaptive Auto-Route",
      provider: "Ele-in Managed Cluster",
      description:
        "Dynamic routing to the optimal model per subtask (synthesis, scoring, drafting) for speed and deliverability.",
      is_pro: false,
      cost_in: "$0.10 - $0.35",
      cost_out: "$0.10 - $0.35",
      latency: "< 800ms",
      context_window: "32K",
    },
    {
      id: "DeepSeek-R1",
      name: "DeepSeek-R1 Reasoning",
      provider: "DeepSeek",
      description:
        "Chain-of-thought reasoning for objection handling and ICP angle discovery.",
      is_pro: true,
      cost_in: "$0.55",
      cost_out: "$2.19",
      latency: "1.2s - 2.5s",
      context_window: "64K",
    },
    {
      id: "Nemotron-4 340B",
      name: "NVIDIA Nemotron-4 340B",
      provider: "NVIDIA",
      description:
        "High-parameter enterprise sales synthesis, persona alignment, and executive tone.",
      is_pro: true,
      cost_in: "$4.20",
      cost_out: "$4.20",
      latency: "900ms - 1.8s",
      context_window: "128K",
    },
    {
      id: "Llama 3.2 11B",
      name: "Meta Llama 3.2 11B",
      provider: "Meta",
      description:
        "Low-latency outreach generation and fast personalization for active campaigns.",
      is_pro: true,
      cost_in: "$0.16",
      cost_out: "$0.16",
      latency: "< 450ms",
      context_window: "128K",
    },
    {
      id: "GPT-4o Mini (BYOK)",
      name: "GPT-4o Mini (BYOK / NIM)",
      provider: "OpenAI / NIM",
      description:
        "Structured JSON extraction, intent classification, and multi-step workflow routing.",
      is_pro: true,
      cost_in: "$0.15",
      cost_out: "$0.60",
      latency: "600ms - 1.2s",
      context_window: "128K",
    },
    {
      id: "Kimi 32K",
      name: "Moonshot Kimi 32K",
      provider: "Moonshot / NIM",
      description:
        "Long-context digestion for whitepapers, proposals, and technical collateral.",
      is_pro: true,
      cost_in: "$0.30",
      cost_out: "$0.30",
      latency: "1.0s - 2.0s",
      context_window: "32K",
    },
  ];

  const byokProviders = [
    { id: "openai", name: "OpenAI", prefix: "sk-...", desc: "GPT-4o, GPT-4o-mini" },
    { id: "anthropic", name: "Anthropic", prefix: "sk-ant-...", desc: "Claude 3.5 Sonnet / Haiku" },
    { id: "deepseek", name: "DeepSeek", prefix: "sk-...", desc: "DeepSeek-V3, DeepSeek-R1" },
    { id: "groq", name: "Groq LPU", prefix: "gsk_...", desc: "Llama-3.3 70B @ 300 t/s" },
    { id: "openrouter", name: "OpenRouter", prefix: "sk-or-...", desc: "Unified Multi-Provider" },
  ];

  const handleRefresh = async () => {
    if (isRefreshing) return;
    setIsRefreshing(true);
    try {
      const tasks: Array<Promise<any>> = [Promise.resolve(mutateSettings())];
      if (showModelsSection) {
        tasks.push(Promise.resolve(mutateTelemetry()));
      }
      const results = await Promise.all(tasks);
      if (results.some((r) => r === undefined)) {
        toast.error("Failed to refresh AI gateway settings");
        return;
      }
      toast.success("AI gateway settings refreshed");
    } catch (e: any) {
      toast.error(e?.message || "Failed to refresh AI gateway settings");
    } finally {
      setIsRefreshing(false);
    }
  };

  return (
    <div className="space-y-6 pb-8">
      {/* ── Congruent Top Page Header matching CompanyInfoLinearFlow ── */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold tracking-tight text-foreground">
              {section === "byok" ? "Bring Your Own Key (BYOK)" : "AI Models & Inference"}
            </h2>
            {settings?.has_byok && (
              <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-medium bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border border-emerald-500/20">
                BYOK Active ({settings.byok_provider?.toUpperCase()})
              </span>
            )}
          </div>
          <p className="text-xs text-muted-foreground leading-relaxed">
            {section === "byok"
              ? "Connect your own OpenAI, Anthropic, DeepSeek, Groq, or OpenRouter keys with AES-256-GCM vault encryption."
              : "Select your default outreach reasoning engine, monitor live token usage, and audit recent AI generation costs."}
          </p>
        </div>

        <button
          type="button"
          disabled={isRefreshing}
          onClick={handleRefresh}
          className="h-9 px-3 rounded-lg border border-border bg-card hover:bg-muted text-muted-foreground hover:text-foreground text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer self-start sm:self-auto shrink-0 disabled:opacity-50"
          title="Refresh Settings & Telemetry"
        >
          <RefreshCw
            size={13}
            className={isRefreshing || isSettingsLoading || (showModelsSection && isTelemetryLoading) ? "animate-spin" : ""}
          />
          <span>Refresh</span>
        </button>
      </div>

      {/* ── Error Banner ── */}
      {(settingsError || (showModelsSection && telemetryError)) && (
        <div className="p-4 rounded-xl border border-destructive/30 bg-destructive/10 text-left flex items-center justify-between gap-4">
          <div className="flex items-start gap-2.5">
            <AlertTriangle size={15} className="text-destructive shrink-0 mt-0.5" />
            <div className="space-y-0.5">
              <p className="text-xs font-medium text-destructive">
                Failed to load AI gateway configuration
              </p>
              <p className="text-xs text-muted-foreground">
                {settingsError?.message || telemetryError?.message || "Backend service unavailable."}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              mutateSettings();
              if (showModelsSection) mutateTelemetry();
            }}
            className="px-3 py-1.5 rounded-lg text-xs font-medium border border-border bg-background hover:bg-muted text-foreground flex items-center gap-1.5 shrink-0 cursor-pointer transition-colors"
          >
            <RefreshCw size={12} />
            <span>Retry</span>
          </button>
        </div>
      )}

      {/* ─── SECTION 1: LIVE KPI METER (AI Models View) ───────────────────────── */}
      {showModelsSection && (
        <div className="bg-card border border-border rounded-lg p-5 shadow-xs space-y-4">
          {isSettingsLoading && isTelemetryLoading ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
              {[1, 2, 3, 4].map((i) => (
                <div key={i} className="h-24 rounded-lg bg-muted/40 motion-safe:animate-pulse" />
              ))}
            </div>
          ) : canViewTelemetry ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
              {/* KPI 1: Tokens */}
              <div className="p-3.5 rounded-lg bg-muted/15 border border-border/70">
                <div className="flex items-center justify-between text-xs text-muted-foreground mb-1">
                  <span className="text-[11px] uppercase font-medium tracking-wider">
                    Tokens Processed
                  </span>
                  <Coins size={13} className="text-muted-foreground shrink-0" />
                </div>
                <div className="text-xl tabular-nums font-medium tracking-tight text-foreground">
                  {totalTokens.toLocaleString()}
                </div>
                <div className="mt-2">
                  <div className="flex flex-wrap justify-between gap-1 text-[11px] text-muted-foreground mb-1 font-mono">
                    <span>Usage: {budgetPercent}%</span>
                    <span>{(monthlyBudget / 1000000).toFixed(1)}M Cap</span>
                  </div>
                  <div className="h-1.5 w-full bg-muted rounded-full overflow-hidden border border-border/50">
                    <div
                      className="h-full bg-foreground rounded-full transition-all duration-500"
                      style={{ width: `${budgetPercent}%` }}
                    />
                  </div>
                </div>
              </div>

              {/* KPI 2: Compute Cost */}
              <div className="p-3.5 rounded-lg bg-muted/15 border border-border/70">
                <div className="flex items-center justify-between text-xs text-muted-foreground mb-1">
                  <span className="text-[11px] uppercase font-medium tracking-wider">
                    Compute Spend
                  </span>
                  <Activity size={13} className="text-muted-foreground shrink-0" />
                </div>
                <div className="text-xl font-mono font-medium tracking-tight text-foreground">
                  ${totalCost.toFixed(4)}
                </div>
                <div className="text-[11px] text-muted-foreground mt-2">
                  Latest 200 tracked runs
                </div>
              </div>

              {/* KPI 3: Invocations */}
              <div className="p-3.5 rounded-lg bg-muted/15 border border-border/70">
                <div className="flex items-center justify-between text-xs text-muted-foreground mb-1">
                  <span className="text-[11px] uppercase font-medium tracking-wider">
                    Outreach Runs
                  </span>
                  <Gauge size={13} className="text-muted-foreground shrink-0" />
                </div>
                <div className="text-xl tabular-nums font-medium tracking-tight text-foreground">
                  {totalCalls.toLocaleString()}
                </div>
                <div className="text-[11px] text-muted-foreground mt-2">
                  Drafts, intent &amp; replies
                </div>
              </div>

              {/* KPI 4: Active Engine */}
              <div className="p-3.5 rounded-lg bg-muted/15 border border-border/70">
                <div className="flex items-center justify-between text-xs text-muted-foreground mb-1">
                  <span className="text-[11px] uppercase font-medium tracking-wider">
                    Active Engine
                  </span>
                  <Server size={13} className="text-muted-foreground shrink-0" />
                </div>
                <div className="text-xs font-medium text-foreground mt-1.5 leading-snug break-words">
                  {currentModel}
                </div>
                <div className="text-[11px] text-muted-foreground mt-2">
                  {settings?.has_byok
                    ? `BYOK (${settings.byok_provider?.toUpperCase()})`
                    : "Ele-in Managed Cluster"}
                </div>
              </div>
            </div>
          ) : isBillingResolved ? (
            <div className="p-4 rounded-lg bg-muted/20 border border-border flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-muted border border-border flex items-center justify-center text-muted-foreground shrink-0">
                  <Lock size={14} />
                </div>
                <div>
                  <h3 className="text-xs font-medium text-foreground">
                    Live AI Cost Auditing &amp; Telemetry
                  </h3>
                  <p className="text-[11px] text-muted-foreground mt-0.5">
                    Growth Pro unlocks per-generation token tracking, compute spend ledgers, and specialized model routing.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => openPaywall({ featureName: "AI Token Telemetry" })}
                className="h-9 px-3.5 rounded-lg text-xs font-medium bg-foreground text-background hover:bg-foreground/90 shadow-xs shrink-0 flex items-center gap-1.5 transition-all cursor-pointer"
              >
                <span>Upgrade to Pro</span>
                <ArrowUpRight size={13} />
              </button>
            </div>
          ) : null}
        </div>
      )}

      {/* ─── SECTION 2: AI ROUTING ENGINE CARDS ──────────────────────────────── */}
      {showModelsSection && (
        <div className="space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div>
              <h3 className="text-xs font-semibold text-foreground tracking-tight flex items-center gap-1.5">
                <Layers size={14} className="text-muted-foreground" />
                <span>Specialized AI Models</span>
              </h3>
              <p className="text-xs text-muted-foreground mt-0.5">
                Choose the reasoning model used by default when nodes run in Auto-Route mode.
              </p>
            </div>
            {isBillingResolved && !canChooseModels && (
              <div className="flex items-center gap-1.5 text-xs text-muted-foreground bg-muted/40 px-2.5 py-1 rounded-md border border-border/60 self-start sm:self-auto font-medium">
                <Lock size={11} />
                <span>Specialized Models (Pro)</span>
              </div>
            )}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
            {modelsList.map((m) => {
              const isSelected = currentModel === m.id;
              const isLocked = isBillingResolved && m.is_pro && !canChooseModels;
              const isUpdating = isUpdatingModel === m.id;

              return (
                <div
                  key={m.id}
                  className={`p-4 rounded-lg border transition-all flex flex-col justify-between shadow-xs ${
                    isSelected
                      ? "bg-card border-foreground/40 ring-1 ring-foreground/20"
                      : "bg-card border-border hover:border-foreground/20"
                  }`}
                >
                  <div>
                    <div className="flex items-start justify-between gap-2 mb-1.5">
                      <div className="space-y-0.5 min-w-0">
                        <span className="text-[11px] font-mono font-medium uppercase tracking-wider text-muted-foreground block">
                          {m.provider}
                        </span>
                        <h4 className="text-xs font-semibold text-foreground break-words">
                          {m.name}
                        </h4>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        {isLocked ? (
                          <span className="text-[11px] font-medium px-2 py-0.5 rounded-md bg-muted text-muted-foreground border border-border flex items-center gap-1">
                            <Lock size={10} /> Pro
                          </span>
                        ) : isSelected ? (
                          <span className="text-[11px] font-medium px-2 py-0.5 rounded-md bg-primary/10 text-primary border border-primary/20 flex items-center gap-1">
                            <Check size={10} /> Active
                          </span>
                        ) : null}
                      </div>
                    </div>

                    <p className="text-xs text-muted-foreground leading-relaxed mb-3">
                      {m.description}
                    </p>
                  </div>

                  <div className="pt-2.5 border-t border-border/60 space-y-2.5">
                    <div className="grid grid-cols-3 gap-1.5 text-[11px] text-muted-foreground font-mono">
                      <div className="p-1.5 rounded-md bg-muted/25 border border-border/50">
                        <span className="block text-[11px] uppercase tracking-wider text-muted-foreground">
                          In / 1M
                        </span>
                        <span className="font-medium text-foreground whitespace-nowrap">
                          {m.cost_in}
                        </span>
                      </div>
                      <div className="p-1.5 rounded-md bg-muted/25 border border-border/50">
                        <span className="block text-[11px] uppercase tracking-wider text-muted-foreground">
                          Out / 1M
                        </span>
                        <span className="font-medium text-foreground whitespace-nowrap">
                          {m.cost_out}
                        </span>
                      </div>
                      <div className="p-1.5 rounded-md bg-muted/25 border border-border/50">
                        <span className="block text-[11px] uppercase tracking-wider text-muted-foreground">
                          Latency
                        </span>
                        <span className="font-medium text-foreground whitespace-nowrap">
                          {m.latency}
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center justify-between pt-0.5 gap-2">
                      <span className="text-[11px] text-muted-foreground">
                        Context:{" "}
                        <span className="font-mono text-foreground">{m.context_window}</span>
                      </span>
                      <button
                        type="button"
                        disabled={isUpdatingModel !== null}
                        onClick={() => handleSelectModel(m)}
                        className={`text-[11px] font-medium px-3 py-1 rounded-md transition-colors cursor-pointer disabled:opacity-60 ${
                          isSelected
                            ? "bg-foreground text-background"
                            : isLocked
                            ? "bg-muted text-muted-foreground hover:bg-muted/80"
                            : "bg-muted/50 hover:bg-muted text-foreground border border-border"
                        }`}
                      >
                        {isUpdating
                          ? "Switching..."
                          : isSelected
                          ? "Selected"
                          : isLocked
                          ? "Unlock Pro"
                          : "Select"}
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* ─── SECTION 3: BYOK (BRING YOUR OWN KEY) VAULT ─────────────────────── */}
      {showByokSection && (
        <div className="bg-card border border-border rounded-lg p-6 shadow-xs space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-lg bg-muted/60 border border-border/50 flex items-center justify-center text-foreground/80 shrink-0">
                <Key className="w-4 h-4" />
              </div>
              <div>
                <h3 className="text-xs font-semibold text-foreground tracking-tight flex flex-wrap items-center gap-2">
                  <span>Bring Your Own Key (BYOK)</span>
                  <span className="text-[11px] font-mono px-2 py-0.5 rounded-md bg-muted text-muted-foreground border border-border">
                    AES-256-GCM Encrypted
                  </span>
                </h3>
                <p className="text-xs text-muted-foreground mt-0.5">
                  Route campaign &amp; reply inference through your own API credentials with automatic fallback protection.
                </p>
              </div>
            </div>

            {isBillingResolved && !canByok && (
              <span className="text-[11px] font-medium text-muted-foreground bg-muted/40 px-2.5 py-0.5 rounded-md border border-border flex items-center gap-1 self-start sm:self-auto shrink-0">
                <Lock size={10} />
                Pro Feature
              </span>
            )}
          </div>

          {isBillingResolved && !canByok ? (
            <div className="p-5 rounded-lg bg-muted/20 border border-border flex flex-col sm:flex-row items-center justify-between gap-4">
              <div className="space-y-0.5 text-center sm:text-left">
                <h4 className="text-xs font-medium text-foreground">
                  Wholesale Provider Keys (Zero-Markup)
                </h4>
                <p className="text-xs text-muted-foreground max-w-xl leading-relaxed">
                  Connect OpenAI, Anthropic, DeepSeek, Groq, or OpenRouter keys directly so high-volume sequences run under your dedicated provider quotas.
                </p>
              </div>
              <button
                type="button"
                onClick={() => openPaywall({ featureName: "Bring Your Own Key (BYOK)" })}
                className="h-9 px-4 rounded-lg text-xs font-medium bg-foreground text-background hover:bg-foreground/90 shadow-xs shrink-0 flex items-center gap-1.5 transition-all cursor-pointer"
              >
                <span>Upgrade to Pro</span>
                <ArrowUpRight size={13} />
              </button>
            </div>
          ) : (
            <div className="space-y-4">
              {/* Connected Key Banner */}
              {settings?.has_byok && (
                <div className="p-3.5 rounded-lg bg-muted/20 border border-border flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
                  <div className="flex items-center gap-2.5">
                    <div className="w-7 h-7 rounded-md bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center text-emerald-700 dark:text-emerald-400 shrink-0">
                      <Check size={14} />
                    </div>
                    <div>
                      <span className="text-xs font-medium text-foreground flex items-center gap-2">
                        Connected: {settings.byok_provider?.toUpperCase()}
                        <span className="text-[11px] font-mono px-1.5 py-0.5 rounded-md bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border border-emerald-500/20">
                          Active
                        </span>
                      </span>
                      <p className="text-[11px] font-mono text-muted-foreground mt-0.5">
                        {settings.byok_key_masked}
                      </p>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => setConfirmDisconnectOpen(true)}
                    disabled={isSavingKey}
                    className="text-xs font-medium px-3 py-1.5 rounded-md border border-border text-muted-foreground hover:text-destructive hover:bg-destructive/10 transition-colors flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                  >
                    <Trash2 size={12} />
                    <span>Disconnect</span>
                  </button>
                </div>
              )}

              {/* Provider Selector */}
              <div>
                <label className="block text-[11px] font-medium text-muted-foreground mb-2">
                  Select Provider
                </label>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                  {byokProviders.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => handleProviderSelect(p.id)}
                      className={`p-3 rounded-lg border text-left transition-all cursor-pointer ${
                        selectedProvider === p.id
                          ? "bg-card border-foreground/40 text-foreground ring-1 ring-foreground/20 shadow-xs"
                          : "bg-muted/15 border-border hover:bg-muted/40 text-muted-foreground hover:text-foreground"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="block text-xs font-semibold text-foreground">
                          {p.name}
                        </span>
                        <span className="text-[11px] font-mono text-muted-foreground">
                          {p.prefix}
                        </span>
                      </div>
                      <span className="text-[11px] text-muted-foreground block mt-0.5">
                        {p.desc}
                      </span>
                    </button>
                  ))}
                </div>
              </div>

              {/* Key Input Form */}
              <div className="space-y-2">
                <label
                  htmlFor="byok-api-key-input"
                  className="block text-[11px] font-medium text-foreground"
                >
                  {selectedProvider.toUpperCase()} API Key
                  {settings?.has_byok && settings.byok_provider === selectedProvider
                    ? " (Enter a new key below to rotate)"
                    : ""}
                </label>
                <div className="relative">
                  <input
                    id="byok-api-key-input"
                    type={showKeyText ? "text" : "password"}
                    value={apiKeyInput}
                    onChange={(e) => setApiKeyInput(e.target.value)}
                    placeholder={`Paste key (${
                      byokProviders.find((p) => p.id === selectedProvider)?.prefix
                    })`}
                    className="w-full h-9 rounded-lg bg-background border border-border px-3 pr-10 text-xs font-mono text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
                  />
                  <button
                    type="button"
                    aria-label={showKeyText ? "Hide API key" : "Show API key"}
                    onClick={() => setShowKeyText(!showKeyText)}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground cursor-pointer p-1"
                  >
                    {showKeyText ? <EyeOff size={14} /> : <Eye size={14} />}
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={handleTestKey}
                    disabled={isTestingKey || !apiKeyInput.trim()}
                    className="h-9 px-3.5 rounded-lg text-xs font-medium border border-border hover:bg-muted text-foreground transition-colors disabled:opacity-50 cursor-pointer flex items-center gap-1.5"
                  >
                    {isTestingKey && <RefreshCw size={12} className="animate-spin" />}
                    <span>{isTestingKey ? "Validating..." : "Test Connection"}</span>
                  </button>

                  <button
                    type="button"
                    onClick={handleSaveKey}
                    disabled={isSavingKey || !apiKeyInput.trim()}
                    className="h-9 px-4 rounded-lg text-xs font-medium bg-foreground text-background hover:bg-foreground/90 transition-colors disabled:opacity-50 shadow-xs cursor-pointer flex items-center gap-1.5"
                  >
                    {isSavingKey && <RefreshCw size={12} className="animate-spin" />}
                    <span>
                      {isSavingKey
                        ? "Saving..."
                        : settings?.has_byok
                        ? "Rotate Key in Vault"
                        : "Save Key to Vault"}
                    </span>
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ─── SECTION 4: MODEL BREAKDOWN & RECENT AUDIT LOG (AI Models View) ──── */}
      {showModelsSection && canViewTelemetry && (
        <div className="bg-card border border-border rounded-lg p-5 shadow-xs space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-xs font-semibold text-foreground tracking-tight flex items-center gap-1.5">
                <Clock size={13} className="text-muted-foreground" />
                <span>Recent AI Generation Invocations</span>
              </h3>
              <p className="text-[11px] text-muted-foreground mt-0.5">
                Audit trail of latest outreach messages, classifications, and token costs.
              </p>
            </div>
          </div>

          {telemetry?.model_breakdown && telemetry.model_breakdown.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {telemetry.model_breakdown.map((mb) => (
                <div
                  key={mb.model}
                  className="px-2.5 py-1 rounded-md bg-muted/30 border border-border text-[11px] font-mono flex items-center gap-2"
                >
                  <span className="text-foreground font-medium">{mb.model}</span>
                  <span className="text-muted-foreground">
                    {mb.count} runs · {mb.tokens.toLocaleString()} tok · ${mb.cost.toFixed(4)}
                  </span>
                </div>
              ))}
            </div>
          )}

          {telemetry?.recent_generations && telemetry.recent_generations.length > 0 ? (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-border text-muted-foreground text-[11px] uppercase font-medium">
                    <th className="pb-2 pr-3 whitespace-nowrap">Timestamp</th>
                    <th className="pb-2 pr-3">Model</th>
                    <th className="pb-2 pr-3">Tokens</th>
                    <th className="pb-2 pr-3">Cost</th>
                    <th className="pb-2">Preview</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/40 font-mono text-[11px]">
                  {telemetry.recent_generations.slice(0, 8).map((gen) => (
                    <tr key={gen.id} className="hover:bg-muted/20 transition-colors">
                      <td className="py-2 pr-3 text-muted-foreground whitespace-nowrap">
                        {new Date(gen.created_at).toLocaleString([], {
                          month: "short",
                          day: "numeric",
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
                      </td>
                      <td className="py-2 pr-3 font-medium text-foreground truncate max-w-[160px]">
                        {gen.model}
                      </td>
                      <td className="py-2 pr-3 text-foreground">{gen.tokens_used}</td>
                      <td className="py-2 pr-3 text-foreground">${gen.cost.toFixed(5)}</td>
                      <td className="py-2 font-sans text-muted-foreground truncate max-w-[260px]">
                        {gen.output_preview || gen.prompt_preview || "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="py-8 text-center border border-dashed border-border/70 rounded-lg bg-muted/10">
              <p className="text-xs font-medium text-foreground">No AI invocations logged yet</p>
              <p className="text-[11px] text-muted-foreground mt-0.5">
                Token consumption and per-generation cost trails appear automatically once campaigns or Objection Simulator runs execute.
              </p>
            </div>
          )}
        </div>
      )}

      {/* Footer Bridge */}
      {onNavigateTab && section === "models" && (
        <div className="pt-2">
          <button
            type="button"
            onClick={() => onNavigateTab("byok")}
            className="w-full p-4 rounded-xl border border-border bg-card hover:bg-muted/30 transition-colors flex items-center justify-between text-left cursor-pointer group"
          >
            <div>
              <p className="text-xs font-semibold text-foreground">
                Next Step: Bring Your Own Key (BYOK)
              </p>
              <p className="text-[11px] text-muted-foreground mt-0.5">
                Connect your OpenAI, Anthropic, DeepSeek, Groq, or OpenRouter credentials directly.
              </p>
            </div>
            <ArrowRight
              size={15}
              className="text-muted-foreground group-hover:text-foreground group-hover:translate-x-0.5 transition-all shrink-0"
            />
          </button>
        </div>
      )}

      <ConfirmModal
        isOpen={confirmDisconnectOpen}
        title="Disconnect BYOK Key"
        description="Disconnect your Bring Your Own Key? Future inference will route back through Ele-in managed clusters."
        confirmLabel="Disconnect Key"
        onConfirm={executeDisconnectKey}
        onCancel={() => setConfirmDisconnectOpen(false)}
      />
    </div>
  );
}
