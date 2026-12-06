// ORCHESTRATOR: Coordinates Knowledge Base state, navigation, and shared dialogs.

import { useState, useEffect } from "react";
import { motion, AnimatePresence } from "motion/react";
import {
  Users,
  ShieldAlert,
  FileText,
  X,
  Database,
  RefreshCw,
  Cpu,
  Target,
  Key,
  Sparkles,
  ArrowRight,
  AlertTriangle,
  ChevronLeft,
} from "lucide-react";

import { usePaywall } from "@/contexts/PaywallContext";
import { isPaidWorkspaceTier, isEnterpriseWorkspaceTier } from "@/lib/tierUtils";

import { UploadCodeModal } from "@/components/knowledge/UploadCodeModal";
import { KnowledgeAssetList } from "@/components/knowledge/KnowledgeAssetList";
import { CompanyInfoLinearFlow } from "@/components/knowledge/CompanyInfoLinearFlow";
import { PersonaManager } from "@/components/knowledge/PersonaManager";
import { ObjectionPlaybookView } from "@/components/knowledge/ObjectionPlaybookView";
import { BayesianIcpView } from "@/components/knowledge/BayesianIcpView";
import { AIGatewayView } from "@/components/knowledge/AIGatewayView";
import { ConfirmModal } from "@/components/ConfirmModal";
import { ElesiumLogo } from "@/components/ElesiumLogo";

import { toast } from "sonner";
import { fetchWithAuth } from "@/lib/apiClient";
import useSWR from "swr";
import { supabase } from "@/lib/supabase";

const fetcher = (url: string) =>
  fetchWithAuth(url).then(async (r) => {
    if (!r.ok) {
      let msg = "Error";
      try {
        const data = await r.json();
        msg = data.detail || msg;
      } catch {}
      throw new Error(msg);
    }
    return r.json();
  });

const CODE_EXTENSIONS = [".wasm", ".js", ".mjs", ".ts", ".zip", ".crx", ".json"];

function isCodeAsset(asset: any): boolean {
  if (!asset) return false;
  if (asset.type === "code_intelligence") return true;
  const lowerName = String(asset.name || "").toLowerCase();
  if (lowerName.startsWith("target profile:")) return true;
  return CODE_EXTENSIONS.some((ext) => lowerName.endsWith(ext));
}

export default function EleInKnowledge() {
  const [hasProcessingAssets, setHasProcessingAssets] = useState(false);

  const {
    data: assets,
    error: assetsError,
    mutate: mutateAssets,
    isLoading: isAssetsLoading,
  } = useSWR("/api/assets/knowledge/assets", fetcher, {
    revalidateOnFocus: false,
    refreshInterval: hasProcessingAssets ? 3000 : 0,
  });

  const {
    data: synthesis,
    mutate: mutateSynthesis,
    isLoading: isSynthesisLoading,
  } = useSWR("/api/assets/knowledge/synthesis", fetcher, {
    revalidateOnFocus: false,
    refreshInterval: hasProcessingAssets ? 3000 : 0,
  });

  useEffect(() => {
    const isProcessing =
      Array.isArray(assets) &&
      assets.some(
        (a: any) =>
          a.status === "processing" ||
          a.status === "queued" ||
          a.status === "indexing"
      );
    setHasProcessingAssets(isProcessing);
  }, [assets]);

  const {
    data: personas,
    error: personasError,
    mutate: mutatePersonas,
    isLoading: isPersonasLoading,
  } = useSWR("/api/knowledge/personas", fetcher);

  const {
    data: objections,
    error: objectionsError,
    mutate: mutateObjections,
    isLoading: isObjectionsLoading,
  } = useSWR("/api/assets/knowledge/objections", fetcher);

  const { data: workspace } = useSWR("/api/elein/workspaces/me", fetcher);
  const { openPaywall } = usePaywall();
  const { data: billingData } = useSWR<{ tier?: string }>(
    "/api/elein/workspaces/billing",
    fetcher
  );
  const { data: aiSettingsSummary } = useSWR<{ has_byok?: boolean }>(
    "/api/knowledge/ai/settings",
    fetcher
  );

  useEffect(() => {
    if (!workspace?.id) return;

    const channel = supabase
      .channel(`knowledge-realtime-${workspace.id}`)
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "knowledge_assets",
          filter: `workspace_id=eq.${workspace.id}`,
        },
        () => {
          mutateAssets();
        }
      )
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "knowledge_synthesis",
          filter: `workspace_id=eq.${workspace.id}`,
        },
        () => {
          mutateSynthesis();
        }
      )
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "knowledge_synthesis_drafts",
          filter: `workspace_id=eq.${workspace.id}`,
        },
        () => {
          mutateSynthesis();
        }
      )
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "personas",
          filter: `workspace_id=eq.${workspace.id}`,
        },
        () => {
          mutatePersonas();
        }
      )
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "knowledge_objections",
          filter: `workspace_id=eq.${workspace.id}`,
        },
        () => {
          mutateObjections();
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [workspace?.id, mutateAssets, mutateSynthesis, mutatePersonas, mutateObjections]);

  const [activeTab, setActiveTab] = useState("assets");
  const [isNavOpen, setIsNavOpen] = useState(true);
  const [deletingAssetId, setDeletingAssetId] = useState<string | null>(null);
  const [retryingAssetId, setRetryingAssetId] = useState<string | null>(null);
  const [isDocOpen, setIsDocOpen] = useState(false);

  const [isDirtyObjection, setIsDirtyObjection] = useState(false);
  const [isDirtySynthesis, setIsDirtySynthesis] = useState(false);
  const [isDirtyByok, setIsDirtyByok] = useState(false);
  const [pendingTab, setPendingTab] = useState<string | null>(null);

  const handleTabSwitch = (targetTab: string) => {
    if (targetTab === activeTab) {
      if (typeof window !== "undefined" && window.innerWidth < 1024) {
        setIsNavOpen(false);
      }
      return;
    }
    if (isDirtyObjection || isDirtySynthesis || isDirtyByok) {
      setPendingTab(targetTab);
      return;
    }
    setActiveTab(targetTab);
    if (typeof window !== "undefined" && window.innerWidth < 1024) {
      setIsNavOpen(false);
    }
  };

  const confirmDiscardAndSwitchTab = () => {
    if (pendingTab) {
      setIsDirtyObjection(false);
      setIsDirtySynthesis(false);
      setIsDirtyByok(false);
      setActiveTab(pendingTab);
      setPendingTab(null);
      if (typeof window !== "undefined" && window.innerWidth < 1024) {
        setIsNavOpen(false);
      }
    }
  };

  useEffect(() => {
    if (!isDocOpen) return;
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setIsDocOpen(false);
      }
    };
    window.addEventListener("keydown", handleEsc, true);
    return () => window.removeEventListener("keydown", handleEsc, true);
  }, [isDocOpen]);

  const handleDeleteAsset = (id: string) => {
    setDeletingAssetId(id);
  };

  const confirmDeleteAsset = async () => {
    if (!deletingAssetId) return;
    const targetId = deletingAssetId;
    setDeletingAssetId(null);
    try {
      const res = await fetchWithAuth(`/api/assets/knowledge/assets/${targetId}`, {
        method: "DELETE",
      });
      if (res.ok) {
        toast.success("Asset deleted!");
        await mutateAssets(
          (current: any) =>
            Array.isArray(current) ? current.filter((a: any) => a.id !== targetId) : current,
          { revalidate: true }
        );
        mutateSynthesis();
      } else {
        toast.error("Failed to delete asset");
      }
    } catch {
      toast.error("Error deleting asset");
    }
  };

  const handleRetryAsset = async (id: string) => {
    if (retryingAssetId) return;
    setRetryingAssetId(id);
    try {
      const res = await fetchWithAuth(`/api/assets/knowledge/assets/${id}/retry`, {
        method: "POST",
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.detail || "Retry failed");
      }
      toast.success("Retrying asset processing...");
      await mutateAssets(
        (current: any) => {
          if (!Array.isArray(current)) return current;
          return current.map((a: any) =>
            a.id === id
              ? { ...a, status: "queued", error_msg: undefined, error_message: undefined }
              : a
          );
        },
        { revalidate: true }
      );
    } catch (e: any) {
      toast.error(e?.message || "Failed to retry asset");
    } finally {
      setRetryingAssetId(null);
    }
  };

  const allAssetsList = Array.isArray(assets) ? assets : [];
  const allCompanyAssets = allAssetsList.filter((a: any) => !isCodeAsset(a));
  const companyAssets = allCompanyAssets.filter(
    (a: any) => a.status !== "failed" && a.status !== "error"
  );
  const allCodeAssets = allAssetsList.filter((a: any) => isCodeAsset(a));
  const activeCodeAssets = allCodeAssets.filter(
    (a: any) => a.status !== "failed" && a.status !== "error"
  );
  const failedCodeAssets = allCodeAssets.filter(
    (a: any) => a.status === "failed" || a.status === "error"
  );

  const companyAssetCount = companyAssets.length;
  const codeAssetCount = activeCodeAssets.length;
  const totalActiveAssetCount = allAssetsList.filter(
    (a: any) => a.status !== "failed" && a.status !== "error"
  ).length;
  const assetCount = companyAssetCount;

  const personaCount = Array.isArray(personas) ? personas.length : 0;
  const objectionCount = Array.isArray(objections) ? objections.length : 0;

  // Company name derivation
  const rawFirstAssetName = companyAssets[0]?.name || "";
  const cleanedFirstAssetName = rawFirstAssetName
    .replace(/\s*\(Starter Knowledge\)\s*/i, "")
    .replace(/^https?:\/\//i, "")
    .replace(/\/.*$/, "")
    .trim();

  const isGenericWorkspace =
    !workspace?.name ||
    workspace.name.toLowerCase() === "owner" ||
    workspace.name.toLowerCase() === "default" ||
    workspace.name.toLowerCase() === "my workspace";

  const displayCompanyName = !isGenericWorkspace
    ? workspace.name
    : cleanedFirstAssetName || "Your Company";

  const isBillingResolved = Boolean(billingData);
  const tier = billingData?.tier || "FREE";
  const isPro = isBillingResolved && isPaidWorkspaceTier(tier);
  const isEnterprise = isBillingResolved && isEnterpriseWorkspaceTier(tier);
  const maxAssets = isPro ? (isEnterprise ? 100 : 25) : 3;
  const isAssetCapped = isBillingResolved && !isPro && totalActiveAssetCount >= maxAssets;

  const tabs = [
    {
      id: "assets",
      label: "Company Info",
      icon: <Database size={15} strokeWidth={1.5} />,
      count: assetCount > 0 ? `${assetCount}` : null,
    },
    {
      id: "code_intelligence",
      label: "Deep Code & Wasm",
      icon: <Cpu size={15} strokeWidth={1.5} />,
      count: codeAssetCount > 0 ? `${codeAssetCount}` : null,
    },
    {
      id: "personas",
      label: "Buyer Personas",
      icon: <Users size={15} strokeWidth={1.5} />,
      count: personaCount > 0 ? `${personaCount}` : null,
    },
    {
      id: "objections",
      label: "Objection Playbook",
      icon: <ShieldAlert size={15} strokeWidth={1.5} />,
      count: objectionCount > 0 ? `${objectionCount}` : null,
    },
    {
      id: "bayesian_icp",
      label: "Lead Fit AI",
      icon: <Target size={15} strokeWidth={1.5} />,
      count: isBillingResolved && !isPro ? "PRO" : null,
    },
    {
      id: "ai_models",
      label: "AI Models",
      icon: <Sparkles size={15} strokeWidth={1.5} />,
      count: isBillingResolved && !isPro ? "PRO" : null,
    },
    {
      id: "byok",
      label: "Bring Your Own Key",
      icon: <Key size={15} strokeWidth={1.5} />,
      count: aiSettingsSummary?.has_byok
        ? "Active"
        : isBillingResolved && !isPro
        ? "PRO"
        : null,
    },
  ];

  const currentTab = tabs.find((t) => t.id === activeTab) || tabs[0];

  const handleKeyDownTablist = (e: React.KeyboardEvent) => {
    const currentIndex = tabs.findIndex((t) => t.id === activeTab);
    if (e.key === "ArrowDown") {
      e.preventDefault();
      handleTabSwitch(tabs[(currentIndex + 1) % tabs.length].id);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      handleTabSwitch(tabs[(currentIndex - 1 + tabs.length) % tabs.length].id);
    } else if (e.key === "Home") {
      e.preventDefault();
      handleTabSwitch(tabs[0].id);
    } else if (e.key === "End") {
      e.preventDefault();
      handleTabSwitch(tabs[tabs.length - 1].id);
    }
  };

  const docsContext: Record<
    string,
    { name: string; badge: string; what: string; why: string; roi: string }
  > = {
    assets: {
      name: "Company Knowledge Sources",
      badge: "Context Foundation",
      what: "Your company's single source of truth, including websites, pitch decks, case studies, and internal battlecards.",
      why: "Default AI hallucinates and sends generic sales templates that get ignored or marked as spam. Grounding the AI in your real materials ensures every message cites your actual features, customer case studies, and proven metrics.",
      roi: "Stops wasting outreach limits and credits on generic emails that get low reply rates. Grounded outreach citing real proof turns more cold leads into booked meetings.",
    },
    code_intelligence: {
      name: "Deep Code & WebAssembly Intelligence",
      badge: "Technical Context",
      what: "Web bundles (.js, .mjs, .ts, .json), WebAssembly modules (.wasm), Chrome extensions (.zip, .crx), and live web-app stack profiles.",
      why: "Outreach to technical buyers gets ignored when messages sound generic. Inspecting client bundles and API routes gives your campaigns concrete stack context and redacts secrets before indexing.",
      roi: "Engineering leaders and CTOs respond when you reference their actual architecture and integration surface.",
    },
    personas: {
      name: "Buyer Personas",
      badge: "Audience Profiles",
      what: "Target buyer profiles defining specific roles, target job titles, pain points, value prop overrides, and tone tweaks.",
      why: "Different stakeholders care about different outcomes. Matching prospects by job title automatically steers personalized hooks, connection notes, and AI replies.",
      roi: "Role-matched messaging directly improves reply rates and meeting conversion across decision-makers.",
    },
    objections: {
      name: "Objection Playbook",
      badge: "Rebuttals & Battlecards",
      what: "Proven trigger phrases and counter-strategies used by campaign reply nodes and Inbox AI Ghostwriter.",
      why: "Prepares structured responses for pricing, timing, and competitor hesitations so conversations stay productive instead of stalling.",
      roi: "Turns hesitant prospects into qualified meetings without manual drafting from scratch.",
    },
    bayesian_icp: {
      name: "Lead Fit AI (Bayesian ICP)",
      badge: "Lead Qualification",
      what: "Scores prospects using adaptive Beta-Binomial Bayesian weights across firmographic, behavioral, and intent traits.",
      why: "Continuously updates trait probabilities as your campaigns book meetings, receive replies, or lose leads while protecting locked traits from drift.",
      roi: "Focuses your daily outreach limits and AI credits on prospects statistically most likely to convert.",
    },
    ai_models: {
      name: "AI Models & Telemetry",
      badge: "Inference Routing",
      what: "Workspace default reasoning model selection, token cap telemetry, compute spend tracking, and generation audit trail.",
      why: "Pick fast models for high-volume connection requests or deeper reasoning engines for complex objection handling, while monitoring spend per run.",
      roi: "Balances reply quality against latency and per-million token costs across every campaign step.",
    },
    byok: {
      name: "Bring Your Own Key (BYOK)",
      badge: "Wholesale Vault",
      what: "AES-256-GCM encrypted vault for OpenAI, Anthropic, DeepSeek, Groq, and OpenRouter API keys with live key verification.",
      why: "Connect your own provider credentials so outreach inference runs against your direct API account with platform failover protection.",
      roi: "Eliminates markup on high-volume outbound campaigns and lets enterprise teams enforce their own provider agreements.",
    },
  };

  const activeDocData = docsContext[activeTab] || docsContext.assets;
  const deletingAssetObj = allAssetsList.find((a: any) => a.id === deletingAssetId);

  return (
    <div className="flex h-full min-h-full w-full bg-background text-foreground overflow-hidden font-sans">
      {/* ─── COLUMN 2: SECONDARY SIDEBAR FOR KNOWLEDGE (DESKTOP) ─── */}
      <aside
        className={`hidden md:flex flex-col border-r border-sidebar-border bg-sidebar transition-all duration-300 ease-in-out shrink-0 z-10 ${
          isNavOpen ? "w-[240px]" : "w-16"
        }`}
      >
        <div className="h-[56px] flex items-center justify-between px-4 border-b border-sidebar-border shrink-0">
          {isNavOpen ? (
            <div className="flex items-center gap-2 font-semibold text-[13px] tracking-widest uppercase text-sidebar-foreground min-w-0">
              <ElesiumLogo size={16} />
              <span className="truncate">Knowledge</span>
            </div>
          ) : (
            <button
              type="button"
              aria-label="Expand Knowledge navigation"
              className="w-full flex justify-center cursor-pointer text-sidebar-foreground/80 hover:text-sidebar-foreground transition-colors"
              onClick={() => setIsNavOpen(true)}
            >
              <ElesiumLogo size={16} />
            </button>
          )}

          {isNavOpen && (
            <button
              type="button"
              onClick={() => setIsNavOpen(!isNavOpen)}
              className="p-1 text-sidebar-foreground/75 hover:text-sidebar-foreground transition-colors cursor-pointer"
              title="Toggle Knowledge Sidebar"
              aria-label="Collapse Knowledge navigation"
            >
              <ChevronLeft size={16} />
            </button>
          )}
        </div>

        <nav
          role="tablist"
          aria-orientation="vertical"
          aria-label="Knowledge Base Areas"
          onKeyDown={handleKeyDownTablist}
          className="flex-1 overflow-y-auto custom-scrollbar py-3 px-3 space-y-4"
        >
          <div className="space-y-1">
            {isNavOpen && (
              <p className="px-3 text-[11px] font-semibold text-sidebar-foreground/70 uppercase tracking-widest mb-2">
                Knowledge Areas
              </p>
            )}

            <div className="space-y-[1px]">
              {tabs.map((tab) => {
                const isActive = activeTab === tab.id;
                return isNavOpen ? (
                  <button
                    key={tab.id}
                    role="tab"
                    id={`tab-${tab.id}`}
                    aria-selected={isActive}
                    aria-controls={`panel-${tab.id}`}
                    tabIndex={isActive ? 0 : -1}
                    type="button"
                    onClick={() => handleTabSwitch(tab.id)}
                    className={`w-full flex items-center justify-between px-3 py-2 rounded-lg text-xs font-medium transition-colors cursor-pointer text-left ${
                      isActive
                        ? "bg-sidebar-accent text-sidebar-foreground font-semibold"
                        : "text-sidebar-foreground/80 hover:text-sidebar-foreground hover:bg-sidebar-accent/40"
                    }`}
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <div
                        className={`shrink-0 ${
                          isActive ? "text-primary" : "text-sidebar-foreground/80"
                        }`}
                      >
                        {tab.icon}
                      </div>
                      <span className="truncate">{tab.label}</span>
                    </div>
                    {tab.count && (
                      <span
                        className={`text-[11px] px-2 py-0.5 rounded font-medium shrink-0 border ${
                          tab.count === "PRO"
                            ? "bg-primary/10 text-primary border-primary/20"
                            : tab.count === "Active"
                            ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/20"
                            : "bg-muted text-muted-foreground border-border/60"
                        }`}
                      >
                        {tab.count}
                      </span>
                    )}
                  </button>
                ) : (
                  <button
                    key={tab.id}
                    role="tab"
                    id={`tab-compact-${tab.id}`}
                    aria-selected={isActive}
                    aria-controls={`panel-${tab.id}`}
                    tabIndex={isActive ? 0 : -1}
                    type="button"
                    title={`${tab.label}${tab.count ? ` (${tab.count})` : ""}`}
                    onClick={() => handleTabSwitch(tab.id)}
                    className={`w-full flex justify-center py-2.5 rounded-lg transition-colors cursor-pointer ${
                      isActive
                        ? "bg-sidebar-accent text-primary font-semibold"
                        : "text-sidebar-foreground/80 hover:text-sidebar-foreground hover:bg-sidebar-accent/40"
                    }`}
                  >
                    <div
                      className={
                        isActive ? "text-primary" : "text-sidebar-foreground/80"
                      }
                    >
                      {tab.icon}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        </nav>

        <div className="p-3 border-t border-sidebar-border shrink-0">
          {isNavOpen ? (
            <button
              type="button"
              onClick={() => setIsDocOpen(true)}
              className="w-full flex items-center gap-3 px-3 py-2 text-sidebar-foreground/80 hover:text-foreground hover:bg-sidebar-accent/40 rounded-lg transition-colors text-xs font-medium cursor-pointer"
            >
              <FileText size={15} strokeWidth={1.5} />
              <span>Knowledge Guide</span>
            </button>
          ) : (
            <div className="flex flex-col items-center">
              <button
                type="button"
                aria-label="Open Knowledge Guide"
                onClick={() => setIsDocOpen(true)}
                title="Knowledge Guide"
                className="p-2 text-sidebar-foreground/80 hover:text-foreground hover:bg-sidebar-accent/40 rounded-lg transition-colors cursor-pointer"
              >
                <FileText size={16} strokeWidth={1.5} />
              </button>
            </div>
          )}
        </div>
      </aside>

      {/* ─── COLUMN 3: MAIN KNOWLEDGE WORKSPACE CANVAS ─── */}
      <div className="flex-1 min-w-0 h-full flex flex-col overflow-hidden bg-background">
        <header className="h-[56px] border-b border-sidebar-border bg-sidebar/30 backdrop-blur-xs px-6 flex items-center justify-between shrink-0 z-10">
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-xs font-medium text-muted-foreground">Knowledge</span>
            <span className="text-muted-foreground/40 text-xs">/</span>
            <h1 className="text-xs font-semibold text-foreground tracking-tight truncate">
              {currentTab.label}
            </h1>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {isBillingResolved && !isPro && (
              <button
                type="button"
                onClick={() =>
                  openPaywall({ featureName: "Knowledge Base & AI Brain Capacity" })
                }
                className="h-7.5 flex items-center gap-1.5 px-2.5 rounded-md border border-border bg-card hover:bg-muted text-xs text-foreground font-medium transition-colors cursor-pointer whitespace-nowrap shadow-2xs"
                title="Manage Total Knowledge Base Source Capacity"
              >
                <span>
                  Free · {totalActiveAssetCount}/{maxAssets}
                </span>
              </button>
            )}
          </div>
        </header>

        {/* Mobile Navigation */}
        <div className="md:hidden border-b border-sidebar-border bg-sidebar px-4 py-2.5 shrink-0">
          <div className="flex items-center justify-between mb-2">
            <span className="text-[11px] font-semibold uppercase tracking-widest text-sidebar-foreground/80">
              Section
            </span>
            <span className="text-xs font-semibold text-sidebar-foreground">
              {currentTab.label}
            </span>
          </div>
          <div className="flex gap-1.5 overflow-x-auto pb-1 no-scrollbar">
            {tabs.map((tab) => {
              const isActive = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => handleTabSwitch(tab.id)}
                  className={`flex items-center gap-2 px-3 py-1.5 rounded-lg text-xs font-medium shrink-0 transition-colors ${
                    isActive
                      ? "bg-sidebar-accent text-sidebar-foreground font-semibold"
                      : "text-sidebar-foreground/80 hover:text-sidebar-foreground hover:bg-sidebar-accent/40"
                  }`}
                >
                  <div
                    className={
                      isActive ? "text-primary" : "text-sidebar-foreground/80"
                    }
                  >
                    {tab.icon}
                  </div>
                  <span>{tab.label}</span>
                  {tab.count && (
                    <span className="text-[11px] font-medium opacity-80">
                      {tab.count}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>

        {/* Main Workspace Body */}
        <div className="flex-1 min-w-0 overflow-y-auto custom-scrollbar px-6 lg:px-8 py-6 space-y-6 pb-20">
          <section
            id={`panel-${activeTab}`}
            role="tabpanel"
            aria-labelledby={`tab-${activeTab}`}
            className="min-w-0 w-full"
          >
            <AnimatePresence mode="wait">
              <motion.div
                key={activeTab}
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -6 }}
                transition={{ duration: 0.18, ease: "easeOut" }}
              >
                {activeTab === "assets" && (
                  <CompanyInfoLinearFlow
                    assets={allCompanyAssets}
                    assetCount={companyAssetCount}
                    totalActiveAssetCount={totalActiveAssetCount}
                    isAssetsLoading={isAssetsLoading}
                    isSynthesisLoading={isSynthesisLoading}
                    assetsError={assetsError}
                    mutateAssets={mutateAssets}
                    synthesis={synthesis}
                    mutateSynthesis={mutateSynthesis}
                    onDirtyChange={setIsDirtySynthesis}
                    onNavigateTab={(tabId) => handleTabSwitch(tabId)}
                    handleDeleteAsset={handleDeleteAsset}
                    handleRetryAsset={handleRetryAsset}
                    isPro={isPro}
                    maxAssets={maxAssets}
                    isAssetCapped={isAssetCapped}
                    openPaywall={openPaywall}
                    companyName={displayCompanyName}
                  />
                )}

                {activeTab === "code_intelligence" && (
                  <div className="space-y-6">
                    {/* Congruent Section Header */}
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <h2 className="text-base font-semibold tracking-tight text-foreground">
                            Deep Code &amp; Wasm Intelligence
                          </h2>
                          {codeAssetCount > 0 && (
                            <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-medium bg-primary/10 text-primary border border-primary/20">
                              {codeAssetCount} Indexed
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-muted-foreground leading-relaxed">
                          Upload JS/TS bundles, Chrome extensions, or WebAssembly binaries, or profile live web apps to feed real technical intelligence into outreach and playbooks.
                        </p>
                      </div>
                    </div>

                    <UploadCodeModal
                      mutateAssets={mutateAssets}
                      mutateObjections={mutateObjections}
                    />

                    {failedCodeAssets.length > 0 && (
                      <div className="p-4 rounded-xl border border-destructive/30 bg-destructive/10 text-left flex items-center justify-between gap-4">
                        <div className="flex items-start gap-2.5">
                          <AlertTriangle
                            size={15}
                            className="text-destructive shrink-0 mt-0.5"
                          />
                          <div className="space-y-0.5">
                            <p className="text-xs font-medium text-destructive">
                              {failedCodeAssets.length} code artifact
                              {failedCodeAssets.length === 1 ? "" : "s"} failed indexing
                            </p>
                            <p className="text-xs text-muted-foreground">
                              Review the failure reason on each card below and click Retry or remove corrupt files.
                            </p>
                          </div>
                        </div>
                      </div>
                    )}

                    <div className="bg-card border border-border rounded-lg p-5 shadow-xs">
                      <div className="flex items-center justify-between mb-4">
                        <div>
                          <h3 className="text-xs font-semibold text-foreground flex items-center gap-2">
                            <Cpu size={14} className="text-foreground/80" />
                            <span>Code &amp; Technical Files</span>
                          </h3>
                          <p className="text-[11px] text-muted-foreground mt-0.5">
                            Uploaded bundles, WebAssembly binaries, and profiled target architectures stored for RAG retrieval.
                          </p>
                        </div>
                      </div>

                      {isAssetsLoading ? (
                        <div className="space-y-2">
                          {[1, 2].map((i) => (
                            <div
                              key={i}
                              className="h-12 bg-muted/40 rounded-lg motion-safe:animate-pulse"
                            />
                          ))}
                        </div>
                      ) : assetsError ? (
                        <div className="p-4 rounded-xl border border-destructive/30 bg-destructive/10 text-left flex items-center justify-between gap-4">
                          <div className="space-y-1">
                            <p className="text-xs font-medium text-destructive">
                              Failed to load knowledge assets
                            </p>
                            <p className="text-xs text-muted-foreground leading-relaxed">
                              The backend may be temporarily unavailable.
                            </p>
                          </div>
                          <button
                            type="button"
                            onClick={() => mutateAssets()}
                            className="px-3 py-1.5 rounded-lg text-xs font-medium border border-border/80 bg-background/80 hover:bg-muted text-foreground flex items-center gap-1.5 shrink-0 cursor-pointer transition-colors"
                          >
                            <RefreshCw size={12} />
                            <span>Retry</span>
                          </button>
                        </div>
                      ) : (
                        <KnowledgeAssetList
                          mode="code"
                          assets={allCodeAssets}
                          retryingAssetId={retryingAssetId}
                          onDelete={handleDeleteAsset}
                          onRetry={handleRetryAsset}
                          mutateAssets={mutateAssets}
                          mutateSynthesis={mutateSynthesis}
                        />
                      )}
                    </div>

                    <button
                      type="button"
                      onClick={() => handleTabSwitch("personas")}
                      className="w-full p-4 rounded-xl border border-border bg-card hover:bg-muted/30 transition-colors flex items-center justify-between text-left cursor-pointer group"
                    >
                      <div>
                        <p className="text-xs font-semibold text-foreground">
                          Next Step: Define Buyer Personas
                        </p>
                        <p className="text-[11px] text-muted-foreground mt-0.5">
                          Tailor messaging to the exact engineering and executive stakeholders you target.
                        </p>
                      </div>
                      <ArrowRight
                        size={15}
                        className="text-muted-foreground group-hover:text-foreground group-hover:translate-x-0.5 transition-all shrink-0"
                      />
                    </button>
                  </div>
                )}

                {activeTab === "personas" &&
                  (isPersonasLoading ? (
                    <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6 p-4">
                      {[1, 2, 3].map((i) => (
                        <div
                          key={i}
                          className="h-48 w-full bg-muted/40 rounded-xl motion-safe:animate-pulse"
                        />
                      ))}
                    </div>
                  ) : (
                    <PersonaManager
                      personas={personas}
                      personasError={personasError}
                      mutatePersonas={mutatePersonas}
                      mutateObjections={mutateObjections}
                      onNavigateTab={handleTabSwitch}
                    />
                  ))}

                {activeTab === "objections" && (
                  <ObjectionPlaybookView
                    objections={objections}
                    objectionsError={objectionsError}
                    isObjectionsLoading={isObjectionsLoading}
                    mutateObjections={mutateObjections}
                    mutatePersonas={mutatePersonas}
                    personas={personas}
                    onDirtyChange={setIsDirtyObjection}
                    onNavigateTab={handleTabSwitch}
                  />
                )}

                {activeTab === "bayesian_icp" && (
                  <BayesianIcpView onNavigateTab={handleTabSwitch} />
                )}

                {activeTab === "ai_models" && (
                  <AIGatewayView
                    isPro={isPro}
                    isBillingResolved={isBillingResolved}
                    section="models"
                    onNavigateTab={handleTabSwitch}
                  />
                )}

                {activeTab === "byok" && (
                  <AIGatewayView
                    isPro={isPro}
                    isBillingResolved={isBillingResolved}
                    section="byok"
                    onDirtyChange={setIsDirtyByok}
                    onNavigateTab={handleTabSwitch}
                  />
                )}
              </motion.div>
            </AnimatePresence>
          </section>
        </div>
      </div>

      {/* DYNAMIC DOCUMENTATION MODAL */}
      <AnimatePresence>
        {isDocOpen && (
          <div
            role="dialog"
            aria-modal="true"
            aria-label={activeDocData?.name || "Documentation"}
            className="fixed inset-0 z-[100] flex items-center justify-center p-4"
          >
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="absolute inset-0 bg-background/80 backdrop-blur-sm cursor-pointer"
              onClick={() => setIsDocOpen(false)}
            />
            <motion.div
              initial={{ opacity: 0, scale: 0.98, y: 10 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.98, y: 10 }}
              className="relative w-full max-w-lg bg-card border border-border/60 rounded-xl shadow-2xl overflow-hidden flex flex-col"
            >
              <div className="px-5 py-4 border-b border-border/50 flex justify-between items-center bg-card">
                <div className="flex items-center gap-2.5">
                  <div className="w-7 h-7 bg-muted/60 border border-border/40 rounded-lg flex items-center justify-center text-foreground/80">
                    <FileText size={14} />
                  </div>
                  <div>
                    <h3 className="text-sm font-medium text-foreground">
                      {activeDocData?.name || "Documentation"}
                    </h3>
                    <p className="text-[11px] text-muted-foreground">
                      AI Knowledge Guide
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  aria-label="Close documentation"
                  onClick={() => setIsDocOpen(false)}
                  className="w-7 h-7 flex items-center justify-center rounded-md hover:bg-muted text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
                >
                  <X size={15} />
                </button>
              </div>

              <div className="p-5 space-y-3.5 flex-1 overflow-y-auto custom-scrollbar text-xs leading-relaxed">
                <div className="p-3.5 rounded-xl bg-card/60 border border-border/50 space-y-1">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] uppercase tracking-wider text-muted-foreground font-semibold">
                      What It Is
                    </span>
                    <span className="bg-muted/70 text-foreground border border-border/60 text-xs px-2.5 py-1 rounded-md font-medium">
                      {activeDocData?.badge}
                    </span>
                  </div>
                  <p className="text-foreground font-medium text-xs pt-0.5">
                    {activeDocData?.what}
                  </p>
                </div>

                <div className="p-3.5 rounded-xl bg-card/60 border border-border/50 space-y-1">
                  <span className="text-[11px] uppercase tracking-wider text-muted-foreground font-semibold block">
                    Why Use This Feature?
                  </span>
                  <p className="text-muted-foreground text-xs leading-relaxed">
                    {activeDocData?.why}
                  </p>
                </div>

                <div className="p-3.5 rounded-xl bg-card/60 border border-border/50 space-y-1">
                  <span className="text-[11px] uppercase tracking-wider text-muted-foreground font-semibold block">
                    ROI &amp; Impact
                  </span>
                  <p className="text-muted-foreground text-xs leading-relaxed">
                    {activeDocData?.roi}
                  </p>
                </div>
              </div>

              <div className="px-5 py-3 bg-muted/20 border-t border-border/50 flex justify-end">
                <button
                  type="button"
                  onClick={() => setIsDocOpen(false)}
                  className="px-3.5 py-1.5 bg-foreground text-background hover:bg-foreground/90 shadow-2xs rounded-lg text-xs font-medium transition-all cursor-pointer"
                >
                  Close
                </button>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      <ConfirmModal
        isOpen={!!deletingAssetId}
        title="Delete Knowledge Asset"
        description={`Are you sure you want to delete "${
          deletingAssetObj?.name || "this knowledge source"
        }"? Indexed context derived from it will be removed.`}
        confirmLabel="Delete Asset"
        onConfirm={confirmDeleteAsset}
        onCancel={() => setDeletingAssetId(null)}
      />

      <ConfirmModal
        isOpen={!!pendingTab}
        title="Discard Unsaved Changes?"
        description="You have unsaved changes in this tab. Switching tabs will discard your changes. Are you sure you want to proceed?"
        confirmLabel="Discard & Switch"
        onConfirm={confirmDiscardAndSwitchTab}
        onCancel={() => setPendingTab(null)}
      />
    </div>
  );
}
