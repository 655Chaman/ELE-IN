import { useHRTreeStore } from "@campaigns/eiTreeStore";
import useSWR from "swr"
import { fetcher, fetchWithAuth, getActiveWorkspaceId } from "@/lib/apiClient"
import { toast } from "sonner"
import { useState, useEffect, useRef, useMemo, useCallback, Suspense, lazy } from "react"
import { motion, AnimatePresence } from "motion/react"
import { useNavigate, useSearchParams, Link } from "react-router-dom"
import { getLatestUnsavedDraft, removeStoredDraft, type LatestDraftInfo } from "./eiCampaignDraftUtils"
import { 
  calculateFleetAnalyticsRollup, 
  reconcileCampaignMetrics, 
  formatSenderCountSummary,
  extractUniqueSenderIdentifiers,
} from "./eiCampaignAnalyticsUtils"
import {
  partitionBatchTargets,
  executeBatchCampaignOperation,
  applyOptimisticBatchStatus,
  reconcileSettledBatchCache,
  formatBatchToastFeedback,
  formatActiveDeleteAlert,
  extractErrorMessage,
  type BatchCampaignTarget,
} from "./eiCampaignBatchUtils"
import { normalizeCampaignStatus } from "./eiCampaignSaveUtils"
import { 
  Plus, Search, Play, Pause,
  Trash2, ChevronLeft, ChevronRight, BarChart2, Users,
  MoreVertical, Settings,
  Briefcase, Link as LinkIcon, Info, X, Loader2,
  Copy, CheckSquare, Square,
  ArrowUpDown, AlertCircle, Award, Target,
  Database, Cpu, Layers, CheckCircle2,
  Clock, Compass, RefreshCw, SlidersHorizontal, TrendingUp, Film
} from "lucide-react"
const MotionShowcaseModal = lazy(() => import("@/components/MotionShowcasePlayer").then((m) => ({ default: m.MotionShowcaseModal })))

import { NumberTicker } from "@/components/ui/number-ticker"
import { CampaignPreflightModal } from "./CampaignPreflightModal"
import { CampaignROICertificateModal } from "@/components/campaigns/CampaignROICertificateModal"
const PreWarmStudioModal = lazy(() => import("@/components/campaigns/PreWarmStudioModal").then((m) => ({ default: m.PreWarmStudioModal })))
const BanditOptimizerStudioModal = lazy(() => import("@/components/campaigns/BanditOptimizerStudioModal").then((m) => ({ default: m.BanditOptimizerStudioModal })))
const EventMultimodalStudioModal = lazy(() => import("@/components/campaigns/EventMultimodalStudioModal").then((m) => ({ default: m.EventMultimodalStudioModal })))
const AbmMultithreadStudioModal = lazy(() => import("@/components/campaigns/AbmMultithreadStudioModal").then((m) => ({ default: m.AbmMultithreadStudioModal })))
const OmnichannelRetargetingStudioModal = lazy(() => import("@/components/campaigns/OmnichannelRetargetingStudioModal").then((m) => ({ default: m.OmnichannelRetargetingStudioModal })))
const BoomerangRevivalStudioModal = lazy(() => import("@/components/campaigns/BoomerangRevivalStudioModal").then((m) => ({ default: m.BoomerangRevivalStudioModal })))
const SendTimeOptimizationStudioModal = lazy(() => import("@/components/campaigns/SendTimeOptimizationStudioModal").then((m) => ({ default: m.SendTimeOptimizationStudioModal })))
const DeliverabilityStudioModal = lazy(() => import("@/components/campaigns/DeliverabilityStudioModal").then((m) => ({ default: m.DeliverabilityStudioModal })))
const ReplySentimentStudioModal = lazy(() => import("@/components/campaigns/ReplySentimentStudioModal").then((m) => ({ default: m.ReplySentimentStudioModal })))
const DisplacementStudioModal = lazy(() => import("@/components/campaigns/DisplacementStudioModal").then((m) => ({ default: m.DisplacementStudioModal })))
const CalendarConciergeStudioModal = lazy(() => import("@/components/campaigns/CalendarConciergeStudioModal").then((m) => ({ default: m.CalendarConciergeStudioModal })))
import { usePaywall } from "@/contexts/PaywallContext"
import { useWorkspace } from "@/contexts/WorkspaceContext"
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { StatusPill } from "@/components/StatusPill"
import { TableViewOptions, type TableDensity, type TableColumnDef } from "@/components/tables/TableViewOptions"
import { cn } from "@/lib/utils"

const STATUS_CONFIG: Record<string, any> = {
  ACTIVE: { label: "Active", dot: "bg-success", text: "text-success", badgeBg: "bg-success/10 border-success/20" },
  PAUSED: { label: "Paused", dot: "bg-warning", text: "text-warning", badgeBg: "bg-warning/10 border-warning/20" },
  DRAFT: { label: "Draft", dot: "bg-muted-foreground", text: "text-muted-foreground", badgeBg: "bg-muted border-border/50" },
  COMPLETED: { label: "Completed", dot: "bg-sky-500", text: "text-sky-600 dark:text-sky-400", badgeBg: "bg-sky-500/10 border-sky-500/20" },
}

export interface Campaign {
  id: string
  name: string
  description?: string
  status: "ACTIVE" | "PAUSED" | "DRAFT" | "COMPLETED" | string
  sent?: number
  accepted?: number
  replies?: number
  booked?: number
  leads_total?: number
  leads_running?: number
  senders?: any[]
  leads_pending?: number
  created_at?: string
  leads_completed?: number
  conversion_rate?: number
}

async function parseApiErrorResponse(res: Response, fallback: string): Promise<string> {
  try {
    const rawText = await res.text();
    if (!rawText) return fallback;
    try {
      const errJson = JSON.parse(rawText);
      const parsed = errJson?.error?.message || errJson?.detail || errJson?.message;
      if (parsed && typeof parsed === 'string') return parsed;
    } catch {
      // Fall through to extractErrorMessage on non-JSON body (e.g. HTML gateway error)
    }
    return extractErrorMessage(rawText, fallback);
  } catch {
    return fallback;
  }
}

export const DEMO_CAMPAIGNS: Campaign[] = [
  {
    id: "demo-saas-founders",
    name: "Tier-1 SaaS Founders & AI Execs [Demo]",
    description: "High-touch multi-channel sequence targeting seed & Series-A technical founders.",
    status: "ACTIVE",
    leads_total: 420,
    leads_running: 68,
    leads_pending: 280,
    leads_completed: 72,
    accepted: 72,
    replies: 24,
    booked: 13,
    conversion_rate: 0.184,
    senders: [{ id: "sender-1", name: "Alex Chen (Founder)" }, { id: "sender-2", name: "Sarah Miller (VP Growth)" }],
    created_at: new Date(Date.now() - 86400000 * 3).toISOString(),
  },
  {
    id: "demo-yc-alumni",
    name: "Y Combinator W24 Alumni Outreach [Demo]",
    description: "Warm hyper-personalized intro leveraging cohort batch synergy.",
    status: "ACTIVE",
    leads_total: 185,
    leads_running: 34,
    leads_pending: 110,
    leads_completed: 41,
    accepted: 41,
    replies: 12,
    booked: 9,
    conversion_rate: 0.210,
    senders: [{ id: "sender-1", name: "Alex Chen (Founder)" }],
    created_at: new Date(Date.now() - 86400000 * 5).toISOString(),
  },
  {
    id: "demo-enterprise-revops",
    name: "Enterprise VP RevOps & Pipeline Architecture [Demo]",
    description: "Account-based multithreaded playbook targeting $50M+ ARR companies.",
    status: "PAUSED",
    leads_total: 650,
    leads_running: 0,
    leads_pending: 520,
    leads_completed: 130,
    accepted: 130,
    replies: 45,
    booked: 19,
    conversion_rate: 0.148,
    senders: [{ id: "sender-2", name: "Sarah Miller (VP Growth)" }],
    created_at: new Date(Date.now() - 86400000 * 10).toISOString(),
  },
];

const CAMPAIGN_COLUMNS: TableColumnDef[] = [
  { id: 'name', label: 'Campaign Name', locked: true },
  { id: 'status', label: 'Status' },
  { id: 'enrolled', label: 'Enrolled', responsiveBreakpoint: 'sm' },
  { id: 'connected', label: 'Connected', responsiveBreakpoint: 'md' },
  { id: 'acceptance', label: 'Acceptance Rate', responsiveBreakpoint: 'lg' },
  { id: 'replied', label: 'Replied', responsiveBreakpoint: 'lg' },
  { id: 'replyRate', label: 'Reply Rate', responsiveBreakpoint: 'xl' },
  { id: 'booked', label: 'Booked', responsiveBreakpoint: 'xl' },
  { id: 'senders', label: 'Senders', responsiveBreakpoint: '2xl' },
  { id: 'actions', label: 'Actions', locked: true },
]

const DEFAULT_CAMPAIGN_COLUMNS = ['status', 'enrolled', 'connected', 'replied', 'booked', 'senders']

export function EleInCampaigns() {
  const navigate = useNavigate()
  const resetTree = useHRTreeStore(state => state.reset)

  // ─── Table View & Density State ───
  const [density, setDensity] = useState<TableDensity>(() => {
    try {
      const saved = localStorage.getItem('elein_campaigns_density')
      if (saved === 'compact' || saved === 'standard' || saved === 'comfortable') return saved
    } catch {}
    return 'standard'
  })

  const [visibleColumns, setVisibleColumns] = useState<string[]>(() => {
    try {
      const saved = localStorage.getItem('elein_campaigns_columns')
      if (saved) return JSON.parse(saved)
    } catch {}
    return DEFAULT_CAMPAIGN_COLUMNS
  })

  const handleDensityChange = (newDensity: TableDensity) => {
    setDensity(newDensity)
    try {
      localStorage.setItem('elein_campaigns_density', newDensity)
    } catch {}
  }

  const handleToggleColumn = (colId: string) => {
    setVisibleColumns(prev => {
      const next = prev.includes(colId) ? prev.filter(c => c !== colId) : [...prev, colId]
      try {
        localStorage.setItem('elein_campaigns_columns', JSON.stringify(next))
      } catch {}
      return next
    })
  }

  const handleResetViewOptions = () => {
    setDensity('standard')
    setVisibleColumns(DEFAULT_CAMPAIGN_COLUMNS)
    try {
      localStorage.setItem('elein_campaigns_density', 'standard')
      localStorage.setItem('elein_campaigns_columns', JSON.stringify(DEFAULT_CAMPAIGN_COLUMNS))
    } catch {}
  }

  const densityPadding = density === 'compact' ? 'py-2' : density === 'comfortable' ? 'py-5' : 'py-3.5'
  const densityText = density === 'comfortable' ? 'text-sm' : 'text-xs'

  // ─── Filter & Search State ───
  const [search, setSearch] = useState("")
  const [debouncedSearch, setDebouncedSearch] = useState("")
  const [statusFilter, setStatusFilter] = useState<'ALL' | 'ACTIVE' | 'PAUSED' | 'DRAFT' | 'COMPLETED'>('ALL')
  const [showMotionModal, setShowMotionModal] = useState(false)
  const [sortBy, setSortBy] = useState<'created_desc' | 'created_asc' | 'leads_desc' | 'conversion_desc' | 'name_asc'>('created_desc')
  const [page, setPage] = useState(1)
  const PAGE_SIZE = 15

  // 200ms debounced search to eliminate keystroke jank
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(search)
      setPage(1)
    }, 200)
    return () => clearTimeout(timer)
  }, [search])

  // ─── Draft State ───
  const [draftExists, setDraftExists] = useState(false)
  const [draftTime, setDraftTime] = useState("")
  
  // ─── Multi-Select Batch State ───
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [isBatchOperating, setIsBatchOperating] = useState(false)
  const [batchActionType, setBatchActionType] = useState<string | null>(null)

  // ─── Duplication & Optimistic Toggle State (EPF Phase 3) ───
  const [duplicatingId, setDuplicatingId] = useState<string | null>(null)
  const [activeTogglingIds, setActiveTogglingIds] = useState<Set<string>>(new Set())
  const inFlightTogglesRef = useRef<Map<string, { controller: AbortController; timestamp: number }>>(new Map())
  const [isDemoFleetSeeded, setIsDemoFleetSeeded] = useState(() => {
    try {
      return sessionStorage.getItem('elein_demo_fleet_active') === 'true';
    } catch {
      return false;
    }
  })

  // ─── Modals State ───
  const [confirmModal, setConfirmModal] = useState<{
    isOpen: boolean;
    title: string;
    message: string;
    confirmLabel?: string;
    warningNote?: string;
    itemsList?: Array<{ name: string; detail?: string; isWarning?: boolean }>;
    onConfirm: () => void | Promise<void>;
  } | null>(null)
  const [preflightCampaign, setPreflightCampaign] = useState<{ id: string; name: string } | null>(null)
  const [selectedCertCampaign, setSelectedCertCampaign] = useState<{ id: string; name: string } | null>(null)
  const [banditCampaign, setBanditCampaign] = useState<{ id: string; name: string } | null>(null)
  const [showPreWarmModal, setShowPreWarmModal] = useState(false)
  const [showEventModal, setShowEventModal] = useState(false)
  const [showAbmModal, setShowAbmModal] = useState(false)
  const [showOmnichannelModal, setShowOmnichannelModal] = useState(false)
  const [showBoomerangModal, setShowBoomerangModal] = useState(false)
  const [showStoModal, setShowStoModal] = useState(false)
  const [showDeliverabilityModal, setShowDeliverabilityModal] = useState(false)
  const [showSentimentModal, setShowSentimentModal] = useState(false)
  const [showDisplacementModal, setShowDisplacementModal] = useState(false)
  const [showCalendarModal, setShowCalendarModal] = useState(false)
  const [showGrowthHub, setShowGrowthHub] = useState(false)
  const [searchParams, setSearchParams] = useSearchParams()
  const [openRowMenuId, setOpenRowMenuId] = useState<string | null>(null)

  const openStudioByKey = useCallback((studioKey: string | null, openTools = false) => {
    if (openTools) setShowGrowthHub(true)
    if (!studioKey) return
    switch (studioKey) {
      case "sto":
        setShowStoModal(true)
        break
      case "calendar":
        setShowCalendarModal(true)
        break
      case "bandit":
        setBanditCampaign({ id: "", name: "Global Multi-Armed Bandit Radar" })
        break
      case "sentiment":
        setShowSentimentModal(true)
        break
      case "deliverability":
        setShowDeliverabilityModal(true)
        break
      case "prewarm":
        setShowPreWarmModal(true)
        break
      case "displacement":
        setShowDisplacementModal(true)
        break
      case "boomerang":
        setShowBoomerangModal(true)
        break
      case "event":
        setShowEventModal(true)
        break
      case "abm":
        setShowAbmModal(true)
        break
      case "retargeting":
        setShowOmnichannelModal(true)
        break
      case "growth":
        setShowGrowthHub(true)
        break
    }
  }, [])

  const experimentalStudiosEnabled = import.meta.env.VITE_ENABLE_EXPERIMENTAL_STUDIOS === 'true'

  // Auto-open Growth Tools or AI Studios if navigation linked here with ?tools=true or ?studio=<key>
  useEffect(() => {
    const toolsParam = searchParams.get('tools') === 'true'
    const studioParam = searchParams.get('studio')
    if (toolsParam || studioParam) {
      if (experimentalStudiosEnabled) {
        openStudioByKey(studioParam, toolsParam)
      } else {
        toast.info("Experimental AI Studios are disabled in Lean Extension-Only mode.")
      }
      const nextParams = new URLSearchParams(searchParams)
      nextParams.delete('tools')
      nextParams.delete('studio')
      setSearchParams(nextParams, { replace: true })
    }
  }, [searchParams, setSearchParams, openStudioByKey, experimentalStudiosEnabled])

  // Listen for instant CommandPalette open-ai-studio events
  useEffect(() => {
    const handleStudioEvent = (e: Event) => {
      if (!experimentalStudiosEnabled) {
        toast.info("Experimental AI Studios are disabled in Lean Extension-Only mode.")
        return
      }
      const customEvent = e as CustomEvent<{ studio?: string; tools?: boolean }>
      if (customEvent.detail) {
        openStudioByKey(customEvent.detail.studio || null, !!customEvent.detail.tools)
      }
    }
    window.addEventListener('open-ai-studio', handleStudioEvent)
    return () => window.removeEventListener('open-ai-studio', handleStudioEvent)
  }, [openStudioByKey, experimentalStudiosEnabled])

  // ─── Billing & SWR Fetches ───
  const { openPaywall } = usePaywall()
  const { activeWorkspaceId, workspaces } = useWorkspace()
  const resolvedWorkspaceId = activeWorkspaceId || getActiveWorkspaceId()
  const hasReadyWorkspaceHeader = Boolean(activeWorkspaceId && workspaces.length > 0 && getActiveWorkspaceId())
  const { data: billingData } = useSWR<{ tier?: string }>(
    '/api/elein/workspaces/billing',
    fetcher
  )
  const rawTier = (billingData?.tier || 'FREE').toUpperCase()
  const isEnterprise = rawTier === 'ENTERPRISE'
  const isAgency = rawTier === 'AGENCY'
  const isPro = rawTier === 'PRO' || rawTier === 'GROWTH' || isAgency || isEnterprise
  const maxActiveCampaigns = isEnterprise ? 100 : isAgency ? 50 : isPro ? 20 : 1
  const tier = rawTier

  const { data: fastCampaignsData, error: fastCampaignsError, isLoading: isLoadingFastCampaigns, mutate: mutateFastCampaigns } = useSWR("/api/elein/campaigns?limit=100", fetcher, { keepPreviousData: true })
  const { data: dashboardData, error: dashboardError, isLoading: isLoadingDashboard, mutate: mutateDashboard } = useSWR("/api/elein/dashboard/stats", fetcher, { keepPreviousData: true })
  const { data: masterViewStats, mutate: mutateMasterView } = useSWR(
    hasReadyWorkspaceHeader && resolvedWorkspaceId ? ["/api/master-view/stats", resolvedWorkspaceId] : null,
    ([url, wsId]) => fetchWithAuth(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Workspace-Id': String(wsId),
      },
      body: JSON.stringify({})
    }).then(r => r.ok ? r.json() : null),
    { refreshInterval: 30000, keepPreviousData: true }
  )

  const mutate = useCallback(async (...args: any[]) => {
    if (args.length > 0) {
      await Promise.all([
        (mutateFastCampaigns as any)(...args),
        (mutateDashboard as any)(...args),
      ])
    } else {
      await Promise.all([mutateFastCampaigns(), mutateDashboard(), mutateMasterView()])
    }
  }, [mutateFastCampaigns, mutateDashboard, mutateMasterView])

  const isInitialLoading = isLoadingFastCampaigns && !fastCampaignsData && isLoadingDashboard && !dashboardData
  const campaignsLoadError = Boolean(fastCampaignsError && dashboardError && !fastCampaignsData && !dashboardData)

  const realCampaigns: Campaign[] = useMemo(() => {
    const dashList: Campaign[] = Array.isArray(dashboardData?.recent_campaigns)
      ? dashboardData.recent_campaigns
      : Array.isArray(dashboardData?.campaigns)
      ? dashboardData.campaigns
      : []
    const fastList: Campaign[] = Array.isArray(fastCampaignsData?.campaigns)
      ? fastCampaignsData.campaigns
      : []
    if (fastList.length === 0) return dashList
    if (dashList.length === 0) return fastList
    const dashById = new Map(dashList.map((c: any) => [c.id, c]))
    const merged = fastList.map((c: any) => {
      const dash = dashById.get(c.id)
      return {
        ...c,
        ...(dash || {}),
        status: c.status || dash?.status,
        name: c.name || dash?.name,
      }
    })
    const fastIds = new Set(fastList.map((c: any) => c.id))
    for (const d of dashList) {
      if (d?.id && !fastIds.has(d.id)) merged.push(d)
    }
    return merged
  }, [fastCampaignsData, dashboardData]);

  const isShowingDemoFleet = !isInitialLoading && realCampaigns.length === 0 && isDemoFleetSeeded;
  const campaigns: Campaign[] = useMemo(() => {
    if (isShowingDemoFleet) {
      return DEMO_CAMPAIGNS;
    }
    return realCampaigns;
  }, [realCampaigns, isShowingDemoFleet]);

  const handleSeedDemoFleet = useCallback(() => {
    setIsDemoFleetSeeded(true);
    try { sessionStorage.setItem('elein_demo_fleet_active', 'true'); } catch {}
    toast.success("Sandbox demo fleet active!", {
      description: "3 pre-configured campaigns loaded into your workspace view. You can test density modes, column visibility, and filters.",
      duration: 4500,
    });
  }, []);

  const handleClearDemoFleet = useCallback(() => {
    setIsDemoFleetSeeded(false);
    try { sessionStorage.removeItem('elein_demo_fleet_active'); } catch {}
    toast.info("Demo fleet cleared. Restored clean workspace.");
  }, []);

  const scorecardMap = useMemo(() => {
    const map = new Map<string, any>()
    const list = masterViewStats?.multi_campaign_data
    if (Array.isArray(list)) {
      list.forEach((item: any) => {
        if (item && item.id) map.set(item.id, item)
      })
    }
    return map
  }, [masterViewStats])
  
  const { data: workerStatus } = useSWR('/api/elein/worker/status', fetcher, { refreshInterval: 30000 })

  const [unsavedDraftInfo, setUnsavedDraftInfo] = useState<LatestDraftInfo | null>(null)

  const refreshDraftStatus = useCallback(() => {
    try {
      const activeWs = getActiveWorkspaceId()
      const latest = getLatestUnsavedDraft(activeWs)
      if (latest) {
        setUnsavedDraftInfo(latest)
        setDraftExists(true)
        setDraftTime(new Date(latest.draft.timestamp).toLocaleString())
      } else {
        setDraftExists(false)
        setUnsavedDraftInfo(null)
      }
    } catch (e) {
      console.error('Draft check error:', e)
    }
  }, [])

  // Check unsaved drafts on mount & re-sync cleanly across workspace switches or storage updates
  useEffect(() => {
    refreshDraftStatus()

    const handleWorkspaceSwitch = () => {
      setSelectedIds(new Set())
      setPage(1)
      refreshDraftStatus()
      mutate()
    }
    const handleStorageChange = () => {
      refreshDraftStatus()
    }

    window.addEventListener('elein:workspace-changed', handleWorkspaceSwitch)
    window.addEventListener('workspace:stale', handleWorkspaceSwitch)
    window.addEventListener('campaigns:refresh', handleWorkspaceSwitch)
    window.addEventListener('storage', handleStorageChange)
    return () => {
      window.removeEventListener('elein:workspace-changed', handleWorkspaceSwitch)
      window.removeEventListener('workspace:stale', handleWorkspaceSwitch)
      window.removeEventListener('campaigns:refresh', handleWorkspaceSwitch)
      window.removeEventListener('storage', handleStorageChange)
    }
  }, [refreshDraftStatus, mutate])

  // ─── Status Counts ───
  const statusCounts = useMemo(() => {
    const counts = { ALL: campaigns.length, ACTIVE: 0, PAUSED: 0, DRAFT: 0, COMPLETED: 0 };
    campaigns.forEach(c => {
      if (c.status === 'ACTIVE') counts.ACTIVE++;
      else if (c.status === 'PAUSED') counts.PAUSED++;
      else if (c.status === 'COMPLETED') counts.COMPLETED++;
      else counts.DRAFT++;
    });
    return counts;
  }, [campaigns]);

  // ─── Fleet Statistics Rollup (Layer 0 & Layer 1 Reconciled) ───
  const fleetStats = useMemo(() => {
    return calculateFleetAnalyticsRollup(campaigns, scorecardMap);
  }, [campaigns, scorecardMap]);

  // ─── Filter & Sort ───
  const filtered = useMemo(() => {
    const q = debouncedSearch.trim().toLowerCase();
    const result = campaigns.filter(c => {
      const matchesSearch = 
        !q ||
        (c.name || "").toLowerCase().includes(q) ||
        (c.description || "").toLowerCase().includes(q);
      const matchesStatus = statusFilter === 'ALL' || c.status === statusFilter;
      return matchesSearch && matchesStatus;
    });

    result.sort((a, b) => {
      if (sortBy === 'created_desc') {
        return new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime();
      }
      if (sortBy === 'created_asc') {
        return new Date(a.created_at || 0).getTime() - new Date(b.created_at || 0).getTime();
      }
      if (sortBy === 'leads_desc') {
        return (b.leads_total || 0) - (a.leads_total || 0);
      }
      if (sortBy === 'conversion_desc') {
        return (b.conversion_rate || 0) - (a.conversion_rate || 0);
      }
      if (sortBy === 'name_asc') {
        return (a.name || "").localeCompare(b.name || "");
      }
      return 0;
    });

    return result;
  }, [campaigns, debouncedSearch, statusFilter, sortBy]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  useEffect(() => {
    if (page > totalPages) {
      setPage(totalPages);
    }
  }, [page, totalPages]);
  const paginatedCampaigns = useMemo(() => {
    const start = (page - 1) * PAGE_SIZE;
    return filtered.slice(start, start + PAGE_SIZE);
  }, [filtered, page]);

  // ─── Layer 2 Paranoia: Unified LIFO Escape Key Controller ───
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;

      // 1. Top-priority: Dismiss confirmation modal if open (unless batch operation is actively executing)
      if (confirmModal?.isOpen) {
        if (!isBatchOperating) {
          e.stopPropagation();
          setConfirmModal(null);
        }
        return;
      }

      if (showGrowthHub) {
        e.stopPropagation();
        setShowGrowthHub(false);
        return;
      }

      // Paranoia Layer 2: Never allow Escape key to wipe selections while batch operations are actively running in flight
      if (isBatchOperating) {
        return;
      }

      // 2. Dismiss active row popover menu if open
      if (openRowMenuId !== null) {
        e.stopPropagation();
        setOpenRowMenuId(null);
        return;
      }

      // 3. Clear batch multi-selection
      if (selectedIds.size > 0) {
        e.stopPropagation();
        setSelectedIds(new Set());
        return;
      }

      // 4. Reset zero-match search / filters
      if (filtered.length === 0 && (search || statusFilter !== 'ALL')) {
        e.stopPropagation();
        setSearch("");
        setStatusFilter("ALL");
        setPage(1);
        return;
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [confirmModal?.isOpen, showGrowthHub, isBatchOperating, openRowMenuId, selectedIds.size, filtered.length, search, statusFilter]);

  // ─── Single Campaign Toggle (Optimistic Mutation + Immediate Rollback - EPF Phase 3) ───
  const executeToggleStatus = useCallback(async (
    id: string,
    action: 'activate' | 'pause',
    options?: { rethrowOnError?: boolean }
  ) => {
    if (id.startsWith('demo-')) {
      toast.info("Demo fleet campaigns are read-only previews. Create a real campaign to run outreach.");
      return;
    }
    const currentCampaign = campaigns.find(c => c.id === id);
    if (!currentCampaign) return;

    const now = Date.now();
    const existingFlight = inFlightTogglesRef.current.get(id);

    // Layer 2 Paranoia: Rapid double-click debounce gate (350ms)
    if (existingFlight && (now - existingFlight.timestamp) < 350) {
      return;
    }

    if (existingFlight) {
      existingFlight.controller.abort();
    }

    const controller = new AbortController();
    inFlightTogglesRef.current.set(id, { controller, timestamp: now });
    setActiveTogglingIds(prev => new Set(prev).add(id));

    const targetStatus = action === 'activate' ? 'ACTIVE' : 'PAUSED';
    const previousStatus = currentCampaign.status;

    const optimisticMutator = (currentData: any) => {
      if (!currentData) return currentData;
      const updateList = (list: any[]) =>
        Array.isArray(list)
          ? list.map(c => c.id === id ? { ...c, status: targetStatus } : c)
          : list;

      return {
        ...currentData,
        recent_campaigns: updateList(currentData.recent_campaigns),
        campaigns: updateList(currentData.campaigns),
      };
    };

    try {
      await mutate(
        async (currentCache: any) => {
          const res = await fetchWithAuth(`/api/elein/campaigns/${id}/${action}`, {
            method: 'PATCH',
            signal: controller.signal,
          });

          if (!res.ok) {
            const errDetail = await parseApiErrorResponse(res, `Server returned ${res.status}`);
            throw new Error(errDetail);
          }

          const updatedServerCampaign = await res.json().catch(() => null);
          const resolvedStatus = updatedServerCampaign?.status
            ? normalizeCampaignStatus(updatedServerCampaign.status)
            : targetStatus;
          const updateConfirmed = (list: any[]) =>
            Array.isArray(list)
              ? list.map(c =>
                  c.id === id
                    ? { ...c, status: resolvedStatus }
                    : c
                )
              : list;

          return {
            ...currentCache,
            recent_campaigns: updateConfirmed(currentCache?.recent_campaigns),
            campaigns: updateConfirmed(currentCache?.campaigns),
          };
        },
        {
          optimisticData: (currentCache: any) => optimisticMutator(currentCache ?? dashboardData),
          rollbackOnError: true,
          populateCache: true,
          revalidate: true,
        }
      );

      toast.success(
        action === 'activate' ? "Campaign activated: scheduler is live" : "Campaign paused: timers frozen safely",
        { duration: 2500 }
      );
      mutateMasterView();
    } catch (err: any) {
      if (err.name === 'AbortError') return;

      console.error(`[OptimisticToggle Error] ${id}:`, err);
      const msg = err.message || "Failed to update campaign";
      if (msg.includes("exceeds limit") || msg.includes("Free Tier")) {
        setPreflightCampaign(null);
        openPaywall({ featureName: "Active Campaigns Limit" });
        return;
      } else if (msg === "no_active_senders") {
        toast.error("Cannot activate: No active LinkedIn senders assigned to this campaign.");
        if (options?.rethrowOnError) {
          const e: any = new Error("Cannot activate: No active LinkedIn senders assigned to this campaign.");
          e._toastShown = true;
          throw e;
        }
        return;
      }

      toast.error(`Failed to ${action} "${currentCampaign.name}". Reverted to ${previousStatus}.`, {
        description: msg.length > 80 ? `${msg.slice(0, 80)}...` : msg,
        duration: 7000,
        action: {
          label: "Retry",
          onClick: () => executeToggleStatus(id, action),
        },
      });
      if (options?.rethrowOnError) {
        const e: any = new Error(msg);
        e._toastShown = true;
        throw e;
      }
    } finally {
      if (inFlightTogglesRef.current.get(id)?.controller === controller) {
        inFlightTogglesRef.current.delete(id);
        setActiveTogglingIds(prev => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
      }
    }
  }, [campaigns, dashboardData, mutate, mutateMasterView, openPaywall]);
  
  const toggleStatus = async (id: string) => {
    if (activeTogglingIds.has(id) || isBatchOperating) return;
    const campaign = campaigns.find(c => c.id === id);
    if (!campaign) return;
    if (campaign.id.startsWith('demo-')) {
      toast.info("Demo fleet campaigns are read-only previews. Create a real campaign to launch outreach.");
      return;
    }
    const action = campaign.status === 'ACTIVE' ? 'pause' : 'activate';

    if (action === 'pause') {
      await executeToggleStatus(id, 'pause');
      return;
    }

    if (statusCounts.ACTIVE >= maxActiveCampaigns) {
      if (!isPro) {
        openPaywall({ featureName: "Active Campaigns Limit", minTier: "PRO" });
        toast.info("Free plan is limited to 1 active campaign. Upgrade to Growth Pro to run up to 20 campaigns simultaneously.");
      } else if (rawTier === 'PRO' || rawTier === 'GROWTH') {
        openPaywall({ featureName: "Agency Active Campaigns", minTier: "AGENCY" });
        toast.info("Growth Pro is limited to 20 active campaigns. Upgrade to Agency Tier to run up to 50 campaigns simultaneously.");
      } else if (isAgency) {
        openPaywall({ featureName: "Enterprise Active Campaigns", minTier: "ENTERPRISE" });
        toast.info("Agency plan is limited to 50 active campaigns. Upgrade to Enterprise to run up to 100 campaigns simultaneously.");
      } else {
        toast.error("Enterprise limit of 100 active campaigns reached. Contact your account manager for custom volume expansion.");
      }
      return;
    }

    setPreflightCampaign({ id: campaign.id, name: campaign.name });
  };

  // ─── 1-Click Duplicate Campaign (Layer 0 & Layer 1) ───
  const handleDuplicateCampaign = async (id: string, originalName: string) => {
    if (id.startsWith('demo-')) {
      toast.info("Demo fleet campaigns are read-only previews. Start from a template or blank sequence instead.");
      return;
    }
    if (duplicatingId || isBatchOperating) return;
    setDuplicatingId(id);
    try {
      const detailRes = await fetchWithAuth(`/api/elein/campaigns/${id}/detail`);
      if (!detailRes.ok) {
        const detailErr = await parseApiErrorResponse(detailRes, "Failed to fetch campaign architecture");
        throw new Error(detailErr);
      }
      const detail = await detailRes.json();

      // Paranoia Layer 0 & 1 (FLAW-FE-01): Support both { campaign: {...} } and direct detail object
      const origCamp = detail.campaign || detail || {};
      const newName = `${originalName} (Copy)`;

      // UI-08 Paranoia Layer 0 & 2: Explicitly preserve sender accounts and audience lead_list_id
      const senders = (Array.isArray(detail.accounts) && detail.accounts.length > 0)
        ? detail.accounts.map((a: any) => a.id || a.account_id).filter(Boolean)
        : (origCamp.senders || origCamp.sender_account_ids_json || detail.sender_account_ids || []);
      const leadListId = origCamp.lead_list_id || origCamp.metadata?.lead_list_id || detail.lead_list_id || detail.metadata?.lead_list_id || null;
      const excludeListId = origCamp.exclude_list_id || origCamp.metadata?.exclude_list_id || detail.exclude_list_id || detail.metadata?.exclude_list_id || null;
      const schedule = origCamp.schedule || origCamp.metadata?.schedule || detail.metadata?.schedule || null;
      const metadata = {
        ...(origCamp.metadata || detail.metadata || { stop_on_reply: true }),
        ...(leadListId ? { lead_list_id: leadListId } : {}),
        ...(excludeListId ? { exclude_list_id: excludeListId } : {})
      };

      const createRes = await fetchWithAuth('/api/elein/campaigns', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: newName,
          nodes: detail.nodes || origCamp.nodes || [],
          edges: detail.edges || origCamp.edges || [],
          senders: senders,
          lead_list_id: leadListId,
          exclude_list_id: excludeListId,
          timezone: origCamp.timezone || detail.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone,
          status: "DRAFT",
          schedule: schedule,
          metadata: metadata
        })
      });

      if (!createRes.ok) {
        const errMsg = await parseApiErrorResponse(createRes, "Failed to clone campaign");
        throw new Error(errMsg);
      }

      const created = await createRes.json();
      const newId = created.campaign_id || created.id;

      // Also enroll the source campaign's lead list on the cloned draft when present
      if (newId && leadListId) {
        try {
          const enrollRes = await fetchWithAuth(`/api/elein/campaigns/${newId}/enroll_list`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              list_id: leadListId,
              ...(excludeListId ? { exclude_list_id: excludeListId } : {})
            })
          });
          if (!enrollRes.ok) {
            const enrollErr = await parseApiErrorResponse(enrollRes, "Audience list enrollment failed");
            toast.warning(`Cloned "${newName}", but audience enrollment needs attention: ${enrollErr}`);
          }
        } catch (enrollErr: any) {
          toast.warning(`Cloned "${newName}", but audience enrollment could not complete: ${enrollErr?.message || 'Network error'}`);
        }
      }

      toast.success(`Cloned "${originalName}" into "${newName}"!`);
      mutate();

      // Open new campaign option
      if (newId) {
        toast.info("Click to inspect your new cloned campaign", {
          action: {
            label: "Open Campaign",
            onClick: () => navigate(`/elein/campaigns/${newId}`)
          }
        });
      }
    } catch (e: any) {
      toast.error(e.message || "Failed to duplicate campaign");
    } finally {
      setDuplicatingId(null);
    }
  }

  // ─── Single Delete ───
  const remove = async (id: string) => {
    if (id.startsWith('demo-')) {
      toast.info("Use 'Clear' on the Demo Fleet banner to hide demo campaigns.");
      return;
    }
    const campaign = campaigns.find(c => c.id === id);
    const isActiveWithLeads =
      (campaign?.status || '').toUpperCase() === 'ACTIVE' && (campaign?.leads_total || 0) > 0;

    setConfirmModal({
      isOpen: true,
      title: "Delete Campaign",
      message: `Are you sure you want to delete the campaign "${campaign?.name || 'Unknown'}"? This cannot be undone.`,
      confirmLabel: "Delete Campaign",
      warningNote: isActiveWithLeads
        ? `Warning: This campaign is currently ACTIVE with ${campaign?.leads_total || 0} enrolled leads. Please pause it first, or the server will reject deletion.`
        : undefined,
      onConfirm: async () => {
        setConfirmModal(null);
        try {
          const res = await fetchWithAuth(`/api/elein/campaigns/${id}`, { method: 'DELETE' });
          if (!res.ok) {
            const errDetail = await parseApiErrorResponse(res, `Server returned ${res.status}`);
            throw new Error(errDetail);
          }
          toast.success(`Campaign "${campaign?.name || 'Unknown'}" deleted`);
          removeStoredDraft(getActiveWorkspaceId(), id);
          refreshDraftStatus();
          setSelectedIds(prev => {
            const next = new Set(prev);
            next.delete(id);
            return next;
          });
          mutate();
        } catch (e: any) {
          toast.error(e.message || "Failed to delete campaign");
          mutate();
        }
      }
    });
  }

  // ─── Multi-Select Selection Handlers (scoped to visible page rows) ───
  const isAllSelected = paginatedCampaigns.length > 0 && paginatedCampaigns.every(c => selectedIds.has(c.id));

  const handleToggleSelectAll = () => {
    if (isBatchOperating) return;
    if (isAllSelected) {
      setSelectedIds(prev => {
        const next = new Set(prev);
        paginatedCampaigns.forEach(c => next.delete(c.id));
        return next;
      });
    } else {
      setSelectedIds(prev => {
        const next = new Set(prev);
        paginatedCampaigns.forEach(c => next.add(c.id));
        return next;
      });
    }
  };

  const handleToggleSelectOne = (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    if (isBatchOperating) return;
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  // ─── Batch Operations (Layer 0, 1 & 2 - Sovereign Paranoia Architecture) ───
  const handleBatchPause = async () => {
    if (selectedIds.size === 0 || isBatchOperating) return;
    if (Array.from(selectedIds).every(id => id.startsWith('demo-'))) {
      toast.info("Demo fleet campaigns are read-only previews.");
      return;
    }

    const candidates: BatchCampaignTarget[] = Array.from(selectedIds)
      .map(id => campaigns.find(c => c.id === id))
      .filter((c): c is NonNullable<typeof c> => !!c)
      .map(c => ({
        id: c.id,
        name: c.name || 'Untitled Campaign',
        status: c.status,
        leadsTotal: c.leads_total,
        senders: c.senders,
      }));

    const partition = partitionBatchTargets(candidates, 'pause');

    if (partition.validTargets.length === 0) {
      toast.info("No active campaigns selected to pause.");
      return;
    }

    setIsBatchOperating(true);
    setBatchActionType("pause");

    const targetIds = partition.validTargets.map(t => t.id);

    const rollbackStatuses = Object.fromEntries(partition.validTargets.map(t => [t.id, t.status]));

    // Layer 1: Optimistic cache mutation before dispatch
    await mutate(
      (currentCache: any) => applyOptimisticBatchStatus(currentCache, targetIds, 'PAUSED'),
      false
    );

    try {
      const summary = await executeBatchCampaignOperation({
        targets: partition.validTargets,
        action: 'pause',
        apiCaller: async (id, signal) => {
          const res = await fetchWithAuth(`/api/elein/campaigns/${id}/pause`, {
            method: 'PATCH',
            signal,
          });
          if (!res.ok) {
            const errDetail = await parseApiErrorResponse(res, `Server returned ${res.status}`);
            return { success: false, error: errDetail };
          }
          return { success: true };
        },
        allSelectedIds: Array.from(selectedIds),
        timeoutMs: 15000,
      });

      // Layer 1: Reconcile settled cache with confirmed succeeded IDs + roll back failed items
      await mutate(
        (currentCache: any) =>
          reconcileSettledBatchCache(
            currentCache,
            summary.succeeded.map(s => s.id),
            'pause',
            rollbackStatuses
          ),
        false
      );

      // Layer 1 & 2: Succeeded IDs deselected; failed IDs remain selected for operator retry
      setSelectedIds(new Set(summary.remainingSelectedIds));

      // Layer 2: Present truthful, specific toast feedback
      const feedback = formatBatchToastFeedback(summary);
      if (feedback.type === 'error') {
        toast.error(feedback.message);
      } else if (feedback.type === 'warning') {
        toast.warning(feedback.message);
      } else if (feedback.type === 'info') {
        toast.info(feedback.message);
      } else {
        toast.success(feedback.message);
      }
    } catch (e: any) {
      toast.error(e?.message || "Encountered an unexpected error pausing campaigns.");
    } finally {
      setIsBatchOperating(false);
      setBatchActionType(null);
      // Background revalidation to guarantee 100% DB truth
      mutate();
    }
  };

  const handleBatchResume = async () => {
    if (selectedIds.size === 0 || isBatchOperating) return;
    if (Array.from(selectedIds).every(id => id.startsWith('demo-'))) {
      toast.info("Demo fleet campaigns are read-only previews.");
      return;
    }

    const candidates: BatchCampaignTarget[] = Array.from(selectedIds)
      .map(id => campaigns.find(c => c.id === id))
      .filter((c): c is NonNullable<typeof c> => !!c)
      .map(c => ({
        id: c.id,
        name: c.name || 'Untitled Campaign',
        status: c.status,
        leadsTotal: c.leads_total,
        senders: c.senders,
      }));

    const partition = partitionBatchTargets(candidates, 'resume', {
      maxActiveCampaigns,
      currentActiveCount: statusCounts.ACTIVE,
    });

    // Layer 2: Quota limit preflight gate
    if (partition.quotaExceeded && partition.quotaDetails) {
      const nextTier = isAgency ? "ENTERPRISE" : (rawTier === 'PRO' || rawTier === 'GROWTH') ? "AGENCY" : "GROWTH";
      openPaywall({ featureName: "Active Campaigns Limit", minTier: nextTier });
      toast.info(
        `Active campaign limit reached (${partition.quotaDetails.activeCount} active, max allowed ${partition.quotaDetails.maxAllowed}). Please upgrade your tier or pause inactive campaigns.`
      );
      return;
    }

    // Layer 2: Preflight safety gate for campaigns with 0 senders
    const zeroSenders = partition.skippedTargets.filter(s => s.reason === '0 senders assigned');
    if (zeroSenders.length > 0) {
      const names = zeroSenders.slice(0, 3).map(s => `"${s.target.name}"`).join(", ");
      const more = zeroSenders.length > 3 ? ` and ${zeroSenders.length - 3} more` : '';
      toast.error(
        `Preflight Safety Alert: ${zeroSenders.length} campaign${zeroSenders.length === 1 ? '' : 's'} (${names}${more}) have 0 senders assigned and cannot be launched. Please configure senders first.`
      );
      if (partition.validTargets.length === 0) {
        return;
      }
    }

    if (partition.validTargets.length === 0) {
      toast.info("No eligible paused or draft campaigns selected to activate.");
      return;
    }

    setIsBatchOperating(true);
    setBatchActionType("resume");

    const targetIds = partition.validTargets.map(t => t.id);
    const rollbackStatuses = Object.fromEntries(partition.validTargets.map(t => [t.id, t.status]));

    // Layer 1: Optimistic cache mutation before dispatch
    await mutate(
      (currentCache: any) => applyOptimisticBatchStatus(currentCache, targetIds, 'ACTIVE'),
      false
    );

    try {
      const summary = await executeBatchCampaignOperation({
        targets: partition.validTargets,
        action: 'resume',
        apiCaller: async (id, signal) => {
          const res = await fetchWithAuth(`/api/elein/campaigns/${id}/activate`, {
            method: 'PATCH',
            signal,
          });
          if (!res.ok) {
            const errDetail = await parseApiErrorResponse(res, `Server returned ${res.status}`);
            return { success: false, error: errDetail };
          }
          return { success: true };
        },
        allSelectedIds: Array.from(selectedIds),
        timeoutMs: 15000,
      });

      // Layer 1: Reconcile settled cache with confirmed activated IDs + roll back failed items
      await mutate(
        (currentCache: any) =>
          reconcileSettledBatchCache(
            currentCache,
            summary.succeeded.map(s => s.id),
            'resume',
            rollbackStatuses
          ),
        false
      );

      // Layer 1 & 2: Update selection (failed or skipped campaigns remain selected)
      setSelectedIds(new Set(summary.remainingSelectedIds));

      const feedback = formatBatchToastFeedback(summary);
      if (feedback.type === 'error') {
        toast.error(feedback.message);
      } else if (feedback.type === 'warning') {
        toast.warning(feedback.message);
      } else if (feedback.type === 'info') {
        toast.info(feedback.message);
      } else {
        toast.success(feedback.message);
      }
    } catch (e: any) {
      toast.error(e?.message || "Encountered an unexpected error activating campaigns.");
    } finally {
      setIsBatchOperating(false);
      setBatchActionType(null);
      // Background revalidation
      mutate();
    }
  };

  const handleBatchDelete = () => {
    if (selectedIds.size === 0 || isBatchOperating) return;
    if (Array.from(selectedIds).every(id => id.startsWith('demo-'))) {
      toast.info("Demo fleet campaigns are read-only previews. Click Clear to remove them.");
      return;
    }

    const candidates: BatchCampaignTarget[] = Array.from(selectedIds)
      .map(id => campaigns.find(c => c.id === id))
      .filter((c): c is NonNullable<typeof c> => !!c)
      .map(c => ({
        id: c.id,
        name: c.name || 'Untitled Campaign',
        status: c.status,
        leadsTotal: c.leads_total,
        senders: c.senders,
      }));

    const partition = partitionBatchTargets(candidates, 'delete');
    const deleteAlert = formatActiveDeleteAlert(candidates);

    if (partition.validTargets.length === 0) {
      toast.error(
        deleteAlert || "Cannot delete active campaigns while live outreach is running. Please pause them first."
      );
      return;
    }

    const count = partition.validTargets.length;
    const affectedLeads = partition.validTargets.reduce((acc, c) => acc + (c.leadsTotal || 0), 0);

    const itemsList = candidates.map(c => {
      const isActiveWithLeads = (c.status || '').toUpperCase() === 'ACTIVE' && (c.leadsTotal || 0) > 0;
      return {
        name: c.name,
        detail: isActiveWithLeads
          ? `Active (${c.leadsTotal} leads) - Will be skipped`
          : `${c.status} (${c.leadsTotal || 0} leads)`,
        isWarning: isActiveWithLeads,
      };
    });

    setConfirmModal({
      isOpen: true,
      title: `Delete ${count} Campaign${count > 1 ? 's' : ''}`,
      message: `Are you sure you want to permanently delete ${count} campaign${count > 1 ? 's' : ''}? This affects ${affectedLeads.toLocaleString()} total enrolled leads and cannot be undone.`,
      confirmLabel: `Delete ${count} Campaign${count > 1 ? 's' : ''}`,
      warningNote: deleteAlert || undefined,
      itemsList,
      onConfirm: async () => {
        setConfirmModal(null);
        setIsBatchOperating(true);
        setBatchActionType("delete");

        try {
          const summary = await executeBatchCampaignOperation({
            targets: partition.validTargets,
            action: 'delete',
            apiCaller: async (id, signal) => {
              const res = await fetchWithAuth(`/api/elein/campaigns/${id}`, {
                method: 'DELETE',
                signal,
              });
              if (!res.ok) {
                const errDetail = await parseApiErrorResponse(res, `Server returned ${res.status}`);
                return { success: false, error: errDetail };
              }
              return { success: true };
            },
            allSelectedIds: Array.from(selectedIds),
            timeoutMs: 15000,
          });

          // Layer 1: Reconcile settled cache (remove confirmed deleted campaigns)
          const wsId = getActiveWorkspaceId();
          for (const s of summary.succeeded) {
            removeStoredDraft(wsId, s.id);
          }
          refreshDraftStatus();
          await mutate(
            (currentCache: any) =>
              reconcileSettledBatchCache(
                currentCache,
                summary.succeeded.map(s => s.id),
                'delete'
              ),
            false
          );

          // Layer 1 & 2: Update selected IDs (deleted ones unselected, failed or skipped active remain selected)
          setSelectedIds(new Set(summary.remainingSelectedIds));

          const feedback = formatBatchToastFeedback(summary);
          if (feedback.type === 'error') {
            toast.error(feedback.message);
          } else if (feedback.type === 'warning') {
            toast.warning(feedback.message);
          } else if (feedback.type === 'info') {
            toast.info(feedback.message);
          } else {
            toast.success(feedback.message);
          }
        } catch (e: any) {
          toast.error(e?.message || "Encountered an unexpected error deleting campaigns.");
        } finally {
          setIsBatchOperating(false);
          setBatchActionType(null);
          mutate();
        }
      },
    });
  };

  return (
    <div className="w-full max-w-[1280px] mx-auto p-4 sm:p-6 lg:p-8 font-sans min-w-0">
      {/* ─── HEADER COMMAND DECK ────────────────────────────────────────────── */}
      <div className="mb-6 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-2.5">
          <h1 className="text-xl font-semibold tracking-tight text-foreground">Campaigns</h1>
          <span className="px-2 py-0.5 rounded-md text-[11px] font-mono font-medium bg-muted text-muted-foreground border border-border/60">
            {statusCounts.ACTIVE} / {maxActiveCampaigns} active
          </span>
        </div>

        {/* Global Action Controls */}
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setShowGrowthHub(true)}
            className="px-3.5 py-2 bg-background hover:bg-muted text-foreground border border-border rounded-xl font-medium text-xs transition-colors cursor-pointer"
          >
            Automations
          </button>

          <button
            type="button"
            onClick={() => { resetTree(); navigate('/elein/campaigns/new'); }}
            className="flex items-center gap-1.5 bg-primary hover:bg-primary/90 text-primary-foreground px-4 py-2 rounded-xl font-medium text-xs transition-colors cursor-pointer whitespace-nowrap shadow-xs"
          >
            <Plus size={14} />
            <span>New Campaign</span>
          </button>
        </div>
      </div>

      {/* ─── FLEET VITAL STATISTICS RIBBON (4-Metric Reconciled Overview) ─────── */}
      {campaigns.length > 0 && (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-border border border-border rounded-xl bg-card mb-6">
          {/* Cell 1: Total Leads Enrolled */}
          <div className="p-4">
            <p className="text-xs text-muted-foreground">Total Leads</p>
            <div className="flex items-baseline gap-2 mt-1">
              <span className="text-xl font-semibold text-foreground">
                <NumberTicker value={fleetStats.totalEnrolled} />
              </span>
              <span className="text-xs text-muted-foreground">{fleetStats.totalRunning} in sequence</span>
            </div>
          </div>

          {/* Cell 2: Connected Leads */}
          <div className="p-4">
            <p className="text-xs text-muted-foreground">Connected</p>
            <div className="flex items-baseline gap-2 mt-1">
              <span className="text-xl font-semibold text-foreground">
                <NumberTicker value={fleetStats.totalConnected} />
              </span>
              <span className="text-xs text-muted-foreground">{fleetStats.fleetAcceptanceRate}% acceptance</span>
            </div>
          </div>

          {/* Cell 3: Reply Rate */}
          <div className="p-4">
            <p className="text-xs text-muted-foreground">Reply Rate</p>
            <div className="flex items-baseline gap-2 mt-1">
              <span className="text-xl font-semibold text-foreground">
                <NumberTicker value={fleetStats.fleetReplyRate} decimalPlaces={1} />%
              </span>
              <span className="text-xs text-muted-foreground">{fleetStats.totalReplied} replies</span>
            </div>
          </div>

          {/* Cell 4: Connected Senders */}
          <div className="p-4">
            <p className="text-xs text-muted-foreground">Connected Senders</p>
            <div className="flex items-baseline gap-2 mt-1">
              <span className="text-xl font-semibold text-foreground">
                <NumberTicker value={fleetStats.uniqueSenderCount} />
              </span>
              <span className="text-xs text-muted-foreground">
                {formatSenderCountSummary(fleetStats.uniqueSenderCount)}
              </span>
            </div>
          </div>
        </div>
      )}

      {/* ─── ENVIRONMENTAL ATTENTION BANNERS (Layer 1) ───────────────────────── */}
      {fleetStats.activeWithZeroSenders > 0 && (
        <div className="mb-4 border border-border bg-card px-4 py-2.5 rounded-xl flex items-center justify-between text-xs">
          <div className="flex items-center gap-2 text-foreground">
            <span className="font-medium">
              {fleetStats.activeWithZeroSenders} active campaign{fleetStats.activeWithZeroSenders > 1 ? 's' : ''} with 0 senders assigned.
            </span>
            <span className="text-muted-foreground hidden sm:inline">
              Connect a LinkedIn account to dispatch actions.
            </span>
          </div>
          <button
            type="button"
            onClick={() => navigate('/elein/accounts')}
            className="px-3 py-1.5 bg-background hover:bg-muted text-foreground border border-border rounded-lg text-xs font-medium shrink-0 transition-colors cursor-pointer"
          >
            Assign Senders
          </button>
        </div>
      )}

      {/* ─── DEMO FLEET ATTENTION BANNER ────────────────────────────────────────── */}
      {isShowingDemoFleet && (
        <div className="mb-4 border border-border bg-muted/40 px-3.5 py-2 rounded-xl flex items-center justify-between gap-3 text-xs">
          <div className="flex items-center gap-2 text-muted-foreground">
            <span className="w-2 h-2 rounded-full bg-primary shrink-0" />
            <span className="font-medium text-foreground">Demo Fleet:</span>
            <span>3 sample campaigns loaded</span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleClearDemoFleet}
              className="px-2.5 py-1 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted text-xs font-medium transition-colors cursor-pointer"
            >
              Clear
            </button>
            <button
              type="button"
              onClick={() => {
                resetTree();
                navigate('/elein/campaigns/new?blank=true');
              }}
              className="px-3 py-1 rounded-lg bg-primary hover:bg-primary/90 text-primary-foreground text-xs font-semibold shadow-xs transition-colors cursor-pointer flex items-center gap-1"
            >
              <Plus size={12} />
              <span>New Campaign</span>
            </button>
          </div>
        </div>
      )}

      {/* ─── DRAFT RESTORATION BANNER ────────────────────────────────────────── */}
      {draftExists && (
        <div className="mb-4 border border-border bg-card px-4 py-2.5 rounded-xl flex items-center justify-between text-xs">
          <div className="flex items-center gap-2">
            <span className="font-medium text-foreground">
              {unsavedDraftInfo?.isEdit
                ? `Unsaved changes to "${unsavedDraftInfo.draft.formState?.campaignName || 'Campaign'}"`
                : "Unsaved campaign draft"}
            </span>
            <span className="text-muted-foreground">Saved locally from {draftTime}.</span>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setConfirmModal({
                  isOpen: true,
                  title: "Discard Draft",
                  message: "Are you sure you want to permanently discard this unsaved draft?",
                  onConfirm: () => {
                    const activeWs = getActiveWorkspaceId()
                    removeStoredDraft(activeWs, unsavedDraftInfo?.campaignId)
                    setDraftExists(false)
                    setUnsavedDraftInfo(null)
                    setConfirmModal(null)
                  }
                });
              }}
              className="px-2.5 py-1 text-xs font-medium text-muted-foreground hover:text-destructive transition-colors cursor-pointer"
            >
              Discard
            </button>
            <button
              type="button"
              onClick={() => {
                if (unsavedDraftInfo?.isEdit && unsavedDraftInfo.campaignId) {
                  navigate(`/elein/campaigns/new?edit=${encodeURIComponent(unsavedDraftInfo.campaignId)}&resume=true`)
                } else {
                  navigate("/elein/campaigns/new?resume=true")
                }
              }}
              className="px-3.5 py-1.5 rounded-lg bg-primary hover:bg-primary/90 text-primary-foreground text-xs font-medium transition-colors cursor-pointer"
            >
              Resume Draft
            </button>
          </div>
        </div>
      )}

      {/* ─── LOADING SKELETON / ZERO STATE ────────────────────────────────── */}
      {isInitialLoading ? (
        <div className="rounded-xl border border-border bg-card divide-y divide-border/60 overflow-hidden">
          {[0, 1, 2].map((i) => (
            <div key={i} className="flex items-center justify-between px-5 py-4 motion-safe:animate-pulse">
              <div className="space-y-2">
                <div className="h-3.5 w-48 rounded bg-muted" />
                <div className="h-2.5 w-24 rounded bg-muted/70" />
              </div>
              <div className="flex items-center gap-6">
                <div className="h-5 w-16 rounded-full bg-muted" />
                <div className="h-3.5 w-10 rounded bg-muted/70" />
                <div className="h-3.5 w-10 rounded bg-muted/70" />
              </div>
            </div>
          ))}
        </div>
      ) : campaignsLoadError ? (
        <div className="rounded-xl border border-destructive/40 bg-destructive/5 py-16 px-4 text-center">
          <h2 className="text-sm font-semibold text-foreground mb-1">Could not load campaigns</h2>
          <p className="text-xs text-muted-foreground mb-4">Check your connection or backend service and try again.</p>
          <button
            type="button"
            onClick={() => mutate()}
            className="px-4 py-2 rounded-lg bg-foreground text-background text-xs font-medium hover:opacity-90 cursor-pointer inline-flex items-center gap-1.5"
          >
            <RefreshCw size={12} />
            <span>Retry</span>
          </button>
        </div>
      ) : campaigns.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-24 px-4 text-center">
          <h2 className="text-base font-semibold text-foreground mb-1.5">
            No campaigns yet
          </h2>
          <p className="text-xs text-muted-foreground max-w-sm mb-6">
            Create your first campaign to start connecting with prospects.
          </p>

          <div className="flex items-center gap-2.5">
            <button
              type="button"
              onClick={() => {
                resetTree();
                const activeWs = getActiveWorkspaceId()
                removeStoredDraft(activeWs, null)
                navigate('/elein/campaigns/new');
              }}
              className="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-primary hover:bg-primary/90 text-primary-foreground text-xs font-semibold shadow-xs transition-colors cursor-pointer"
            >
              <Plus size={14} />
              <span>New Campaign</span>
            </button>

            <button
              type="button"
              onClick={handleSeedDemoFleet}
              className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-border bg-background hover:bg-muted text-foreground text-xs font-medium transition-colors cursor-pointer"
            >
              <Database size={13} className="text-muted-foreground" />
              <span>Load Sample Data</span>
            </button>

            <button
              type="button"
              onClick={() => setShowMotionModal(true)}
              className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl border border-border bg-card hover:bg-muted text-foreground text-xs font-medium transition-colors cursor-pointer"
            >
              <Film size={13} className="text-primary" />
              <span>See Sequence Film</span>
            </button>
          </div>
        </div>
      ) : (
        <div className="space-y-4">
          {/* Multi-Campaign Scaling Pay Ramp Banner */}
          {statusCounts.ACTIVE >= maxActiveCampaigns && (
            <div className="border border-border bg-card px-4 py-2.5 rounded-xl flex items-center justify-between text-xs">
              <div className="flex items-center gap-2">
                <span className="font-medium text-foreground">
                  Active campaign limit reached ({statusCounts.ACTIVE}/{maxActiveCampaigns} active)
                </span>
                <span className="text-muted-foreground hidden md:inline">
                  {!isPro ? "Upgrade to Growth Pro to run up to 20 campaigns simultaneously across multiple LinkedIn accounts." : isAgency ? "Upgrade to Enterprise to run up to 100 campaigns." : "Upgrade to Agency Tier to run up to 50 campaigns."}
                </span>
              </div>
              <button
                type="button"
                onClick={() => openPaywall({ featureName: "Active Campaigns Limit" })}
                className="px-3.5 py-1.5 rounded-lg bg-background hover:bg-muted text-foreground border border-border text-xs font-medium transition-colors shrink-0 whitespace-nowrap cursor-pointer"
              >
                {!isPro ? "Unlock 20 Campaigns" : isAgency ? "Unlock 100 Campaigns" : "Unlock 50 Campaigns"}
              </button>
            </div>
          )}

          {/* ─── CONTROLS BAR: SEARCH, FILTERS & SORT ──────────────────────────── */}
          <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3 p-3 bg-card border border-border rounded-xl min-w-0">
            {/* Filter chips */}
            <div className="flex items-center gap-1.5 flex-nowrap overflow-x-auto pb-0.5 min-w-0">
              {[
                { key: 'ALL', label: 'All', count: statusCounts.ALL, dot: 'bg-primary' },
                { key: 'ACTIVE', label: 'Active', count: statusCounts.ACTIVE, dot: 'bg-success' },
                { key: 'PAUSED', label: 'Paused', count: statusCounts.PAUSED, dot: 'bg-warning' },
                { key: 'DRAFT', label: 'Drafts', count: statusCounts.DRAFT, dot: 'bg-muted-foreground' },
                { key: 'COMPLETED', label: 'Completed', count: statusCounts.COMPLETED, dot: 'bg-sky-500' },
              ].map(tab => {
                const isActive = statusFilter === tab.key;
                return (
                  <button
                    type="button"
                    key={tab.key}
                    onClick={() => {
                      setStatusFilter(tab.key as any)
                      setSelectedIds(new Set())
                      setPage(1)
                    }}
                    className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap shrink-0 transition-colors border cursor-pointer ${
                      isActive
                        ? 'bg-muted border-border text-foreground'
                        : 'bg-background hover:bg-muted/50 border-transparent text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    <span className={`w-1.5 h-1.5 rounded-full ${tab.dot}`} />
                    <span>{tab.label}</span>
                    <span className="font-mono text-xs text-muted-foreground">
                      {tab.count}
                    </span>
                  </button>
                );
              })}
            </div>

            {/* Search & Sort Controls */}
            <div className="flex items-center gap-2 flex-wrap lg:flex-nowrap min-w-0">
              {/* Search Box */}
              <div className="flex items-center gap-2 px-3 py-1.5 bg-background border border-border rounded-lg w-full sm:w-48 xl:w-56">
                <Search size={13} className="text-muted-foreground shrink-0" />
                <input
                  value={search}
                  onChange={e => setSearch(e.target.value)}
                  placeholder="Filter campaigns..."
                  className="flex-1 bg-transparent text-xs text-foreground placeholder-muted-foreground focus:outline-none min-w-0"
                />
                {search && (
                  <button type="button" onClick={() => setSearch("")} className="text-muted-foreground hover:text-foreground">
                    <X size={12} />
                  </button>
                )}
              </div>

              {/* Sort Dropdown */}
              <div className="flex items-center gap-1.5">
                <Select value={sortBy} onValueChange={(val) => setSortBy(val as any)}>
                  <SelectTrigger size="sm" className="w-[140px] bg-background border-border text-xs">
                    <div className="flex items-center gap-1.5 truncate">
                      <ArrowUpDown size={13} className="shrink-0 text-muted-foreground" />
                      <SelectValue placeholder="Sort by..." />
                    </div>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="created_desc">Newest First</SelectItem>
                    <SelectItem value="created_asc">Oldest First</SelectItem>
                    <SelectItem value="leads_desc">Most Prospects</SelectItem>
                    <SelectItem value="conversion_desc">Top Conversion</SelectItem>
                    <SelectItem value="name_asc">Name (A-Z)</SelectItem>
                  </SelectContent>
                </Select>
              </div>

              {/* Table View & Density Options (EPF Phase 1) */}
              <TableViewOptions
                density={density}
                onDensityChange={handleDensityChange}
                columns={CAMPAIGN_COLUMNS}
                visibleColumns={visibleColumns}
                onToggleColumn={handleToggleColumn}
                onResetToDefaults={handleResetViewOptions}
              />
            </div>
          </div>

          {/* ─── STICKY BATCH COMMAND TOOLBAR (Layer 0 & Layer 2) ─────────────── */}
          <AnimatePresence>
            {selectedIds.size > 0 && (
              <motion.div
                initial={{ opacity: 0, y: -6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -6 }}
                className="bg-card text-foreground border border-border rounded-xl shadow-sm px-4 py-2.5 flex flex-col sm:flex-row items-center justify-between gap-3"
              >
                <div className="flex items-center gap-2.5">
                  <span className="px-2 py-0.5 rounded-lg bg-muted text-foreground font-mono text-xs font-medium">
                    {selectedIds.size}
                  </span>
                  <span className="text-xs font-medium text-foreground">
                    Campaign{selectedIds.size > 1 ? 's' : ''} Selected
                  </span>
                  <button
                    type="button"
                    disabled={isBatchOperating}
                    onClick={() => setSelectedIds(new Set())}
                    className="text-xs text-muted-foreground hover:text-foreground underline ml-1 cursor-pointer flex items-center gap-1 whitespace-nowrap shrink-0 disabled:opacity-50"
                  >
                    <span>Deselect All</span>
                    <kbd className="font-mono text-[11px] px-1 bg-muted rounded border border-border text-muted-foreground">Esc</kbd>
                  </button>
                </div>

                <div className="flex items-center gap-2 flex-wrap">
                  <button
                    type="button"
                    onClick={handleBatchResume}
                    disabled={isBatchOperating}
                    className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg border border-border bg-background hover:bg-muted text-foreground text-xs font-medium transition-colors disabled:opacity-50 cursor-pointer"
                  >
                    {isBatchOperating && batchActionType === 'resume' ? <Loader2 size={13} className="animate-spin" /> : <Play size={13} />}
                    <span>Resume Selected</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleBatchPause}
                    disabled={isBatchOperating}
                    className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg border border-border bg-background hover:bg-muted text-foreground text-xs font-medium transition-colors disabled:opacity-50 cursor-pointer"
                  >
                    {isBatchOperating && batchActionType === 'pause' ? <Loader2 size={13} className="animate-spin" /> : <Pause size={13} />}
                    <span>Pause Selected</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleBatchDelete}
                    disabled={isBatchOperating}
                    className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg border border-border bg-background hover:bg-muted text-destructive text-xs font-medium transition-colors disabled:opacity-50 cursor-pointer"
                  >
                    {isBatchOperating && batchActionType === 'delete' ? <Loader2 size={13} className="animate-spin" /> : <Trash2 size={13} />}
                    <span>Delete Selected</span>
                  </button>
                </div>
              </motion.div>
            )}
          </AnimatePresence>

          {/* ─── CAMPAIGNS DATA TABLE (Filter Zero - EPF Phase 3) ──────────────── */}
          {filtered.length === 0 ? (
            <div className="flex flex-col items-center justify-center p-10 md:p-14 text-center rounded-xl border border-dashed border-border bg-card/60 backdrop-blur-xs">
              <div className="w-12 h-12 rounded-xl bg-muted/60 border border-border flex items-center justify-center mb-4 text-muted-foreground">
                <Search size={22} className="text-muted-foreground" />
              </div>
              <h3 className="text-sm font-semibold text-foreground mb-1">
                No campaigns match active filters
              </h3>
              <p className="text-xs text-muted-foreground max-w-md mb-4 leading-relaxed">
                {search && statusFilter !== 'ALL' ? (
                  <span>
                    No campaigns found matching <span className="font-semibold text-foreground font-mono bg-muted px-1.5 py-0.5 rounded border border-border">"{search}"</span> with status <span className="font-semibold text-foreground">{statusFilter}</span>.
                  </span>
                ) : search ? (
                  <span>
                    No campaigns found containing <span className="font-semibold text-foreground font-mono bg-muted px-1.5 py-0.5 rounded border border-border">"{search}"</span> across your fleet.
                  </span>
                ) : (
                  <span>
                    You currently have 0 campaigns in <span className="font-semibold text-foreground">{statusFilter}</span> status.
                  </span>
                )}
              </p>
              <div className="flex items-center gap-2 flex-wrap justify-center">
                {search && (
                  <button
                    type="button"
                    onClick={() => setSearch("")}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-border bg-background hover:bg-muted text-xs font-medium text-foreground transition-colors cursor-pointer"
                  >
                    <X size={12} className="text-muted-foreground" />
                    <span>Clear "{search}"</span>
                  </button>
                )}
                {statusFilter !== 'ALL' && (
                  <button
                    type="button"
                    onClick={() => { setStatusFilter('ALL'); setPage(1); }}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-border bg-background hover:bg-muted text-xs font-medium text-foreground transition-colors cursor-pointer"
                  >
                    <RefreshCw size={12} className="text-muted-foreground" />
                    <span>Show All Statuses</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => { setSearch(""); setStatusFilter("ALL"); setPage(1); }}
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-primary hover:bg-primary/90 text-primary-foreground text-xs font-semibold shadow-xs transition-colors cursor-pointer"
                >
                  <span>Reset All Filters</span>
                  <kbd className="font-mono text-[11px] bg-primary-foreground/20 px-1 rounded">Esc</kbd>
                </button>
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              <div className="bg-card rounded-xl border border-border overflow-hidden shadow-2xs">
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-sm whitespace-nowrap">
                    <thead className="bg-muted/40 border-b border-border/80 text-muted-foreground text-xs font-medium select-none">
                      <tr>
                        <th className={cn("px-3 w-10 text-center align-middle", densityPadding)}>
                          <button
                            type="button"
                            disabled={isBatchOperating}
                            onClick={handleToggleSelectAll}
                            aria-label={isAllSelected ? "Deselect all campaigns on page" : "Select all campaigns on page"}
                            className="text-muted-foreground hover:text-foreground cursor-pointer inline-flex items-center justify-center transition-colors disabled:opacity-50"
                            title={isAllSelected ? "Deselect All" : "Select All"}
                          >
                            {isAllSelected ? (
                              <CheckSquare size={15} className="text-primary" />
                            ) : (
                              <Square size={15} />
                            )}
                          </button>
                        </th>
                        <th className={cn("px-3 min-w-[170px] align-middle font-medium text-foreground/80", densityPadding)}>Campaign</th>
                        {visibleColumns.includes('status') && (
                          <th className={cn("px-3 w-28 align-middle font-medium text-foreground/80", densityPadding)}>Status</th>
                        )}
                        {visibleColumns.includes('enrolled') && (
                          <th className={cn("px-3 w-24 text-right align-middle font-medium text-foreground/80", densityPadding)}>Enrolled</th>
                        )}
                        {visibleColumns.includes('connected') && (
                          <th className={cn("px-3 w-28 text-right align-middle font-medium text-foreground/80", densityPadding)}>Connected</th>
                        )}
                        {visibleColumns.includes('acceptance') && (
                          <th className={cn("px-3 w-28 text-right align-middle font-medium text-foreground/80", densityPadding)}>Acceptance</th>
                        )}
                        {visibleColumns.includes('replied') && (
                          <th className={cn("px-3 w-28 text-right align-middle font-medium text-foreground/80", densityPadding)}>Replied</th>
                        )}
                        {visibleColumns.includes('replyRate') && (
                          <th className={cn("px-3 w-28 text-right align-middle font-medium text-foreground/80", densityPadding)}>Reply Rate</th>
                        )}
                        {visibleColumns.includes('booked') && (
                          <th className={cn("px-3 w-24 text-right align-middle font-medium text-foreground/80", densityPadding)}>Booked</th>
                        )}
                        {visibleColumns.includes('senders') && (
                          <th className={cn("px-3 w-24 text-center align-middle font-medium text-foreground/80", densityPadding)}>Senders</th>
                        )}
                        <th className={cn("px-3 w-24 text-right align-middle sticky right-0 bg-muted/95 backdrop-blur-xs z-10 border-l border-border/40", densityPadding)}></th>
                      </tr>
                    </thead>
                  <tbody className="divide-y divide-border/70">
                    {paginatedCampaigns.map((c) => {
                      const statusCfg = STATUS_CONFIG[c.status] || STATUS_CONFIG["DRAFT"]
                      const isSelected = selectedIds.has(c.id)
                      const hasZeroSenders = c.status === 'ACTIVE' && extractUniqueSenderIdentifiers(c.senders).size === 0
                      const dateStr = c.created_at 
                        ? new Date(c.created_at).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) 
                        : "Recently"

                      const { 
                        enrolled, 
                        connected, 
                        acceptanceRate, 
                        replied, 
                        replyRate, 
                        booked 
                      } = reconcileCampaignMetrics(c, scorecardMap.get(c.id))

                      // Parse [Demo] tag from campaign name for clean, non-cluttered badge display
                      const isDemo = c.name?.includes('[Demo]') || c.id?.startsWith('demo-')
                      const cleanName = c.name?.replace(/\s*\[Demo\]\s*/g, '').trim() || 'Untitled Campaign'

                      return (
                        <tr
                          key={c.id}
                          className={`transition-colors group cursor-pointer ${
                            isSelected ? 'bg-primary/5 hover:bg-primary/10' : 'hover:bg-muted/35'
                          }`}
                          onClick={() => navigate(`/elein/campaigns/${c.id}`)}
                        >
                          {/* Checkbox */}
                          <td className={cn("px-3 text-center align-middle", densityPadding)} onClick={(e) => e.stopPropagation()}>
                            <button
                              type="button"
                              disabled={isBatchOperating}
                              onClick={(e) => handleToggleSelectOne(c.id, e)}
                              aria-label={`Select campaign ${cleanName}`}
                              className="text-muted-foreground hover:text-foreground cursor-pointer inline-flex items-center justify-center transition-colors disabled:opacity-50"
                            >
                              {isSelected ? (
                                <CheckSquare size={15} className="text-primary" />
                              ) : (
                                <Square size={15} />
                              )}
                            </button>
                          </td>

                          {/* Campaign Name & Date */}
                          <td className={cn("px-3 min-w-[170px] align-middle", densityPadding)}>
                            <Link
                              to={`/elein/campaigns/${c.id}`}
                              className="block group-hover:text-primary transition-colors focus:outline-none"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <div className="flex items-center gap-2 min-w-0">
                                <p className={cn("font-medium text-foreground group-hover:text-primary transition-colors truncate", densityText)} title={cleanName}>
                                  {cleanName}
                                </p>
                                {isDemo && (
                                  <span className="shrink-0 px-1.5 rounded text-[11px] font-mono font-medium bg-muted text-muted-foreground border border-border/70">
                                    DEMO
                                  </span>
                                )}
                              </div>
                              <p className="text-[11px] text-muted-foreground mt-0.5 flex items-center gap-1 font-normal">
                                <Clock size={11} className="text-muted-foreground/60 shrink-0" />
                                <span>{dateStr}</span>
                              </p>
                            </Link>
                          </td>

                          {/* Status */}
                          {visibleColumns.includes('status') && (
                            <td className={cn("px-3 align-middle", densityPadding)}>
                              <div className="flex flex-col gap-1 items-start">
                                <StatusPill 
                                  status={c.status.toLowerCase()} 
                                  size="xs" 
                                  pulse={c.status === 'ACTIVE'} 
                                />
                                {hasZeroSenders && (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                       e.stopPropagation();
                                       navigate(`/elein/campaigns/new?edit=${c.id}&step=2`);
                                    }}
                                    className="text-[11px] text-amber-700 dark:text-amber-400 hover:underline w-fit font-medium cursor-pointer"
                                    title="Campaign active but 0 sender accounts assigned"
                                  >
                                    0 senders assigned
                                  </button>
                                )}
                              </div>
                            </td>
                          )}

                          {/* Enrolled */}
                          {visibleColumns.includes('enrolled') && (
                            <td className={cn("px-3 text-right font-mono text-foreground align-middle", densityPadding, densityText)}>
                              <span className="tabular-nums font-medium">
                                <NumberTicker value={enrolled} />
                              </span>
                            </td>
                          )}

                          {/* Connected */}
                          {visibleColumns.includes('connected') && (
                            <td className={cn("px-3 text-right font-mono text-foreground align-middle", densityPadding, densityText)}>
                              <div className="inline-flex items-baseline justify-end gap-1.5 tabular-nums">
                                <span className="font-medium text-foreground">
                                  <NumberTicker value={connected} />
                                </span>
                                {!visibleColumns.includes('acceptance') && acceptanceRate > 0 && (
                                  <span className="text-[11px] text-muted-foreground font-sans font-normal">
                                    {acceptanceRate}%
                                  </span>
                                )}
                              </div>
                            </td>
                          )}

                          {/* Acceptance Rate */}
                          {visibleColumns.includes('acceptance') && (
                            <td className={cn("px-3 text-right font-mono text-foreground align-middle", densityPadding, densityText)}>
                              <span className="inline-flex items-baseline tabular-nums">
                                <NumberTicker value={acceptanceRate} decimalPlaces={1} />
                                <span className="text-[11px] text-muted-foreground ml-0.5">%</span>
                              </span>
                            </td>
                          )}

                          {/* Replied */}
                          {visibleColumns.includes('replied') && (
                            <td className={cn("px-3 text-right font-mono text-foreground align-middle", densityPadding, densityText)}>
                              <div className="inline-flex items-baseline justify-end gap-1.5 tabular-nums">
                                <span className="font-medium text-foreground">
                                  <NumberTicker value={replied} />
                                </span>
                                {!visibleColumns.includes('replyRate') && (
                                  <span className={cn(
                                    "text-[11px] font-sans font-medium px-1.5 py-0.2 rounded-md",
                                    replyRate > 0 
                                      ? "text-emerald-700 dark:text-emerald-400 bg-emerald-500/10 border border-emerald-500/20" 
                                      : "text-muted-foreground bg-muted/50"
                                  )}>
                                    {replyRate}%
                                  </span>
                                )}
                              </div>
                            </td>
                          )}

                          {/* Reply Rate */}
                          {visibleColumns.includes('replyRate') && (
                            <td className={cn("px-3 text-right font-mono text-foreground align-middle", densityPadding, densityText)}>
                              <span className="inline-flex items-baseline tabular-nums">
                                <NumberTicker value={replyRate} decimalPlaces={1} />
                                <span className="text-[11px] text-muted-foreground ml-0.5">%</span>
                              </span>
                            </td>
                          )}

                          {/* Booked */}
                          {visibleColumns.includes('booked') && (
                            <td className={cn("px-3 text-right font-mono align-middle", densityPadding, densityText)}>
                              <span className={cn(
                                "tabular-nums font-semibold",
                                booked > 0 ? "text-foreground font-medium" : "text-muted-foreground"
                              )}>
                                <NumberTicker value={booked} />
                              </span>
                            </td>
                          )}

                          {/* Senders */}
                          {visibleColumns.includes('senders') && (
                            <td className={cn("px-3 text-center align-middle", densityPadding, densityText)} onClick={(e) => e.stopPropagation()}>
                              {c.senders && c.senders.length > 0 ? (
                                <div className="flex justify-center -space-x-1.5 overflow-hidden">
                                  {c.senders.slice(0, 3).map((s: any, idx: number) => {
                                    const rawName = s.name || s.account_id || s.id || ""
                                    const cleanInitials = rawName
                                      .replace(/[^a-zA-Z]/g, "")
                                      .substring(0, 2)
                                      .toUpperCase() || "IN"
                                    return (
                                      <div 
                                        key={s.id || idx} 
                                        className="inline-flex h-6 w-6 rounded-full bg-primary/10 border-2 border-background text-primary items-center justify-center text-[11px] font-bold tracking-tight shadow-2xs hover:scale-110 hover:z-10 transition-transform cursor-default" 
                                        title={s.name || s.account_id || "Connected Sender"}
                                      >
                                        {cleanInitials}
                                      </div>
                                    )
                                  })}
                                  {c.senders.length > 3 && (
                                    <div className="inline-flex h-6 w-6 rounded-full bg-muted text-muted-foreground items-center justify-center text-[11px] font-medium border-2 border-background shadow-2xs">
                                      +{c.senders.length - 3}
                                    </div>
                                  )}
                                </div>
                              ) : (
                                <span className="text-xs text-muted-foreground/60">-</span>
                              )}
                            </td>
                          )}

                          {/* Row Action Station */}
                          <td className={cn("px-3 text-right align-middle sticky right-0 bg-card/95 backdrop-blur-xs z-10 border-l border-border/40", densityPadding)} onClick={(e) => e.stopPropagation()}>
                            <div className="flex items-center justify-end gap-1 relative">
                              {/* Toggle Active/Pause */}
                              {c.status !== "COMPLETED" && (
                                <button
                                  type="button"
                                  onClick={() => toggleStatus(c.id)}
                                  disabled={activeTogglingIds.has(c.id) || isBatchOperating}
                                  className="p-1.5 rounded-lg hover:bg-muted text-muted-foreground hover:text-foreground transition-colors cursor-pointer disabled:opacity-50"
                                  title={c.status === "ACTIVE" ? "Pause Campaign" : c.status === "DRAFT" ? "Launch Campaign" : "Resume Campaign"}
                                  aria-label={c.status === "ACTIVE" ? `Pause ${cleanName}` : c.status === "DRAFT" ? `Launch ${cleanName}` : `Resume ${cleanName}`}
                                >
                                  {activeTogglingIds.has(c.id) ? (
                                    <Loader2 size={14} className="animate-spin text-primary" />
                                  ) : c.status === "ACTIVE" ? (
                                    <Pause size={14} />
                                  ) : (
                                    <Play size={14} />
                                  )}
                                </button>
                              )}

                              {/* Edit Sequence */}
                              <button
                                type="button"
                                onClick={() => {
                                  if (isDemo) {
                                    toast.info("Demo fleet campaigns are read-only previews. Click New Campaign to customize your own sequence.");
                                    return;
                                  }
                                  navigate(`/elein/campaigns/new?edit=${c.id}`);
                                }}
                                className="p-1.5 rounded-lg hover:bg-muted text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
                                title="Edit Campaign Sequence"
                              >
                                <Settings size={14} />
                              </button>

                              {/* More Options Dropdown */}
                              <Popover
                                open={openRowMenuId === c.id}
                                onOpenChange={(open) => setOpenRowMenuId(open ? c.id : null)}
                              >
                                <PopoverTrigger asChild>
                                  <button
                                    type="button"
                                    className={cn(
                                      "p-1.5 rounded-lg transition-colors cursor-pointer",
                                      openRowMenuId === c.id
                                        ? "bg-muted text-foreground"
                                        : "hover:bg-muted text-muted-foreground hover:text-foreground"
                                    )}
                                    title="More Options"
                                    aria-label="More campaign actions"
                                    onClick={(e) => e.stopPropagation()}
                                  >
                                    <MoreVertical size={14} />
                                  </button>
                                </PopoverTrigger>

                                <PopoverContent
                                  align="end"
                                  side="bottom"
                                  sideOffset={6}
                                  className="w-48 p-1 bg-popover/98 border border-border rounded-xl shadow-xl z-[100] text-left backdrop-blur-md"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  <div className="flex flex-col gap-0.5">
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setOpenRowMenuId(null);
                                        if (isDemo) {
                                          toast.info("Demo fleet campaigns are simulated previews without live backend telemetry.");
                                          return;
                                        }
                                        navigate(`/elein/campaigns/${c.id}`);
                                      }}
                                      className="w-full flex items-center gap-2 px-2.5 py-1.5 text-xs text-foreground hover:bg-muted rounded-lg transition-colors cursor-pointer"
                                    >
                                      <BarChart2 size={14} className="text-muted-foreground shrink-0" />
                                      <span>Inspect Analytics</span>
                                    </button>

                                    <button
                                      type="button"
                                      onClick={() => {
                                        setOpenRowMenuId(null);
                                        handleDuplicateCampaign(c.id, c.name);
                                      }}
                                      disabled={duplicatingId === c.id}
                                      className="w-full flex items-center gap-2 px-2.5 py-1.5 text-xs text-foreground hover:bg-muted rounded-lg transition-colors cursor-pointer"
                                    >
                                      <Copy size={14} className="text-muted-foreground shrink-0" />
                                      <span>Duplicate Campaign</span>
                                    </button>

                                    <button
                                      type="button"
                                      onClick={() => {
                                        setOpenRowMenuId(null);
                                        if (isDemo) {
                                          toast.info("Performance certificates are available for live workspace campaigns.");
                                          return;
                                        }
                                        setSelectedCertCampaign({ id: c.id, name: c.name });
                                      }}
                                      className="w-full flex items-center gap-2 px-2.5 py-1.5 text-xs text-foreground hover:bg-muted rounded-lg transition-colors cursor-pointer"
                                    >
                                      <Award size={14} className="text-muted-foreground shrink-0" />
                                      <span>Performance Report</span>
                                    </button>

                                    <button
                                      type="button"
                                      onClick={() => {
                                        setOpenRowMenuId(null);
                                        if (isDemo) {
                                          toast.info("Copy Intelligence requires live campaign dispatch data.");
                                          return;
                                        }
                                        setBanditCampaign({ id: c.id, name: c.name });
                                      }}
                                      className="w-full flex items-center gap-2 px-2.5 py-1.5 text-xs text-foreground hover:bg-muted rounded-lg transition-colors cursor-pointer"
                                    >
                                      <SlidersHorizontal size={14} className="text-muted-foreground shrink-0" />
                                      <span>Copy Intelligence</span>
                                    </button>

                                    <div className="my-1 border-t border-border" />

                                    <button
                                      type="button"
                                      onClick={() => {
                                        setOpenRowMenuId(null);
                                        remove(c.id);
                                      }}
                                      className="w-full flex items-center gap-2 px-2.5 py-1.5 text-xs text-destructive hover:bg-destructive/10 rounded-lg transition-colors cursor-pointer"
                                    >
                                      <Trash2 size={14} className="shrink-0" />
                                      <span>Delete Campaign</span>
                                    </button>
                                  </div>
                                </PopoverContent>
                              </Popover>
                            </div>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
                {filtered.length > PAGE_SIZE && (
                  <div className="flex flex-col sm:flex-row items-center justify-between gap-3 px-5 py-3.5 border-t border-border bg-card/50 text-xs text-muted-foreground">
                    <div>
                      Showing <span className="font-semibold text-foreground">{(page - 1) * PAGE_SIZE + 1}</span> to{" "}
                      <span className="font-semibold text-foreground">{Math.min(page * PAGE_SIZE, filtered.length)}</span> of{" "}
                      <span className="font-semibold text-foreground">{filtered.length}</span> campaigns
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setPage(p => Math.max(1, p - 1))}
                        disabled={page === 1}
                        className="px-3 py-1.5 rounded-lg border border-border bg-background hover:bg-muted text-foreground disabled:opacity-40 disabled:cursor-not-allowed transition-colors font-medium flex items-center gap-1 cursor-pointer"
                      >
                        <ChevronLeft size={13} />
                        <span>Previous</span>
                      </button>
                      <span className="px-2 font-medium">
                        Page {page} of {totalPages}
                      </span>
                      <button
                        type="button"
                        onClick={() => setPage(p => Math.min(totalPages, p + 1))}
                        disabled={page === totalPages}
                        className="px-3 py-1.5 rounded-lg border border-border bg-background hover:bg-muted text-foreground disabled:opacity-40 disabled:cursor-not-allowed transition-colors font-medium flex items-center gap-1 cursor-pointer"
                      >
                        <span>Next</span>
                        <ChevronRight size={13} />
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
        </div>
      )}

      {/* ─── MODALS ───────────────────────────────────────────────────────────── */}
      {/* Pre-Flight Launch Cockpit Gate */}
      {preflightCampaign && (
        <CampaignPreflightModal
          isOpen={!!preflightCampaign}
          onClose={() => setPreflightCampaign(null)}
          onConfirmLaunch={() => executeToggleStatus(preflightCampaign.id, 'activate', { rethrowOnError: true })}
          campaignId={preflightCampaign.id}
          campaignName={preflightCampaign.name}
        />
      )}

      {/* Custom Confirmation Modal */}
      <AnimatePresence>
        {confirmModal && confirmModal.isOpen && (
          <motion.div
            key="confirm-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label={confirmModal.title}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18 }}
            onClick={(e) => {
              if (e.target === e.currentTarget && !isBatchOperating) setConfirmModal(null)
            }}
            className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-background/80 backdrop-blur-xs"
          >
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 8 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 8 }}
              transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
              className="w-full max-w-md bg-card border border-border rounded-xl shadow-xl overflow-hidden"
            >
              <div className="p-6">
                <h3 className="text-base font-bold text-foreground mb-2 flex items-center gap-2">
                  <AlertCircle size={18} className="text-destructive shrink-0" />
                  {confirmModal.title}
                </h3>
                <p className="text-xs text-muted-foreground leading-relaxed">{confirmModal.message}</p>

                {confirmModal.warningNote && (
                  <div className="mt-3 p-2.5 rounded-lg bg-amber-500/10 border border-amber-500/20 text-[11px] text-amber-700 dark:text-amber-400">
                    {confirmModal.warningNote}
                  </div>
                )}

                {confirmModal.itemsList && confirmModal.itemsList.length > 0 && (
                  <div className="mt-3 max-h-40 overflow-y-auto custom-scrollbar rounded-lg border border-border/60 bg-muted/20 p-2 divide-y divide-border/40 text-xs">
                    {confirmModal.itemsList.map((item, idx) => (
                      <div key={idx} className="py-1.5 flex items-center justify-between gap-2">
                        <span className={`truncate ${item.isWarning ? 'text-amber-700 dark:text-amber-400 font-medium' : 'text-foreground'}`}>
                          {item.name}
                        </span>
                        {item.detail && (
                          <span className="shrink-0 text-[11px] font-mono text-muted-foreground">
                            {item.detail}
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
              <div className="px-6 py-4 bg-muted/30 border-t border-border flex items-center justify-end gap-3">
                <button 
                  type="button"
                  disabled={isBatchOperating}
                  onClick={() => setConfirmModal(null)}
                  className="px-4 py-2 rounded-lg text-xs font-semibold hover:bg-muted text-foreground transition-colors cursor-pointer disabled:opacity-50"
                >
                  Cancel
                </button>
                <button 
                  type="button"
                  disabled={isBatchOperating}
                  onClick={confirmModal.onConfirm}
                  className="px-4 py-2 rounded-lg text-xs font-bold bg-destructive hover:bg-destructive/90 text-white transition-colors shadow-xs cursor-pointer disabled:opacity-50 flex items-center gap-1.5"
                >
                  {isBatchOperating && <Loader2 size={13} className="animate-spin" />}
                  <span>{confirmModal.confirmLabel || "Confirm Delete"}</span>
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* ─── GROWTH TOOLS HUB MODAL ────────────────────────────────────────── */}
      <AnimatePresence>
        {showGrowthHub && (
          <motion.div
            key="growth-hub-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label="Campaign Automations"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6 bg-background/80 backdrop-blur-xs"
            onClick={() => setShowGrowthHub(false)}
          >
            <motion.div
              initial={{ opacity: 0, scale: 0.98, y: 8 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.98, y: 8 }}
              transition={{ duration: 0.15 }}
              onClick={(e) => e.stopPropagation()}
              className="w-full max-w-3xl max-h-[88vh] bg-card border border-border rounded-xl shadow-xl overflow-hidden flex flex-col"
            >
              {/* Hub Header */}
              <div className="px-6 py-4 border-b border-border flex items-center justify-between shrink-0">
                <div>
                  <h2 className="text-base font-semibold text-foreground">Campaign Automations</h2>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    Turn on optional automations to increase your replies, follow up across channels, and protect your accounts.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setShowGrowthHub(false)}
                  aria-label="Close Campaign Automations"
                  className="p-1.5 rounded-md text-muted-foreground hover:text-foreground hover:bg-muted transition-colors cursor-pointer"
                >
                  <X size={16} />
                </button>
              </div>

              {/* Hub Content Scrollable Grid */}
              <div className="p-6 overflow-y-auto custom-scrollbar space-y-5">
                {/* Section 1: Algorithmic Response Velocity */}
                <div>
                  <h3 className="text-xs font-medium text-muted-foreground border-b border-border pb-1.5 mb-2.5">
                    1. Algorithmic Response Velocity & Bandit Optimization
                  </h3>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                    <button
                      type="button"
                      onClick={() => { setShowGrowthHub(false); setBanditCampaign({ id: "", name: "Global Portfolio" }); }}
                      className="w-full text-left p-4 rounded-lg border border-border bg-background hover:bg-muted/40 transition-colors cursor-pointer flex items-start justify-between gap-3 group"
                    >
                      <div>
                        <h4 className="text-sm font-medium text-foreground">Multi-Armed Bandit Strategy Optimizer</h4>
                        <p className="text-xs text-muted-foreground mt-0.5 leading-relaxed">
                          Thompson sampling and algorithmic copy variance routing to maximize verified meeting conversion velocity.
                        </p>
                      </div>
                      <ChevronRight size={14} className="text-muted-foreground group-hover:text-foreground shrink-0 mt-0.5 transition-transform group-hover:translate-x-0.5" />
                    </button>

                    <button
                      type="button"
                      onClick={() => { setShowGrowthHub(false); setShowSentimentModal(true); }}
                      className="w-full text-left p-4 rounded-lg border border-border bg-background hover:bg-muted/40 transition-colors cursor-pointer flex items-start justify-between gap-3 group"
                    >
                      <div>
                        <h4 className="text-sm font-medium text-foreground">7-Class Inbound Intent &amp; Auto-Snooze</h4>
                        <p className="text-xs text-muted-foreground mt-0.5 leading-relaxed">
                          Intent classification with automatic out-of-office snooze and CRM status updates.
                        </p>
                      </div>
                      <ChevronRight size={14} className="text-muted-foreground group-hover:text-foreground shrink-0 mt-0.5 transition-transform group-hover:translate-x-0.5" />
                    </button>

                    <button
                      type="button"
                      onClick={() => { setShowGrowthHub(false); setShowStoModal(true); }}
                      className="w-full text-left p-4 rounded-lg border border-border bg-background hover:bg-muted/40 transition-colors cursor-pointer flex items-start justify-between gap-3 group"
                    >
                      <div>
                        <h4 className="text-sm font-medium text-foreground">AI Send-Time Optimization (STO) & Anti-Bot Jitter</h4>
                        <p className="text-xs text-muted-foreground mt-0.5 leading-relaxed">
                          Algorithmic prospect activity modeling with humanized dispersion windows to guarantee top-of-inbox delivery.
                        </p>
                      </div>
                      <ChevronRight size={14} className="text-muted-foreground group-hover:text-foreground shrink-0 mt-0.5 transition-transform group-hover:translate-x-0.5" />
                    </button>

                    <button
                      type="button"
                      onClick={() => { setShowGrowthHub(false); setShowCalendarModal(true); }}
                      className="w-full text-left p-4 rounded-lg border border-border bg-background hover:bg-muted/40 transition-colors cursor-pointer flex items-start justify-between gap-3 group"
                    >
                      <div>
                        <h4 className="text-sm font-medium text-foreground">Frictionless Calendar Bridge & Availability Sync</h4>
                        <p className="text-xs text-muted-foreground mt-0.5 leading-relaxed">
                          Direct real-time slot resolution preventing scheduling friction and eliminating back-and-forth roundtrips.
                        </p>
                      </div>
                      <ChevronRight size={14} className="text-muted-foreground group-hover:text-foreground shrink-0 mt-0.5 transition-transform group-hover:translate-x-0.5" />
                    </button>
                  </div>
                </div>

                {/* Section 2: Deterministic Omnichannel Orchestration */}
                <div>
                  <h3 className="text-xs font-medium text-muted-foreground border-b border-border pb-1.5 mb-2.5">
                    2. Deterministic Omnichannel Orchestration & ABM
                  </h3>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                    <button
                      type="button"
                      onClick={() => { setShowGrowthHub(false); setShowOmnichannelModal(true); }}
                      className="w-full text-left p-4 rounded-lg border border-border bg-background hover:bg-muted/40 transition-colors cursor-pointer flex items-start justify-between gap-3 group"
                    >
                      <div>
                        <h4 className="text-sm font-medium text-foreground">Omnichannel Fallback &amp; Mailbox Cascade</h4>
                        <p className="text-xs text-muted-foreground mt-0.5 leading-relaxed">
                          Fallback routing from unreached LinkedIn prospects to warmed SMTP mailboxes with thread context.
                        </p>
                      </div>
                      <ChevronRight size={14} className="text-muted-foreground group-hover:text-foreground shrink-0 mt-0.5 transition-transform group-hover:translate-x-0.5" />
                    </button>

                    <button
                      type="button"
                      onClick={() => { setShowGrowthHub(false); setShowAbmModal(true); }}
                      className="w-full text-left p-4 rounded-lg border border-border bg-background hover:bg-muted/40 transition-colors cursor-pointer flex items-start justify-between gap-3 group"
                    >
                      <div>
                        <h4 className="text-sm font-medium text-foreground">Account-Based Multithreading (ABM) Engine</h4>
                        <p className="text-xs text-muted-foreground mt-0.5 leading-relaxed">
                          Coordinated multi-stakeholder outreach across target accounts with anti-collision lead locks.
                        </p>
                      </div>
                      <ChevronRight size={14} className="text-muted-foreground group-hover:text-foreground shrink-0 mt-0.5 transition-transform group-hover:translate-x-0.5" />
                    </button>

                    <button
                      type="button"
                      onClick={() => { setShowGrowthHub(false); setShowBoomerangModal(true); }}
                      className="w-full text-left p-4 rounded-lg border border-border bg-background hover:bg-muted/40 transition-colors cursor-pointer flex items-start justify-between gap-3 group"
                    >
                      <div>
                        <h4 className="text-sm font-medium text-foreground">Executive Mobility Telemetry (Boomerang Radar)</h4>
                        <p className="text-xs text-muted-foreground mt-0.5 leading-relaxed">
                          Automated career transition surveillance triggering timely outreach as champions move to new ICP accounts.
                        </p>
                      </div>
                      <ChevronRight size={14} className="text-muted-foreground group-hover:text-foreground shrink-0 mt-0.5 transition-transform group-hover:translate-x-0.5" />
                    </button>

                    <button
                      type="button"
                      onClick={() => { setShowGrowthHub(false); setShowEventModal(true); }}
                      className="w-full text-left p-4 rounded-lg border border-border bg-background hover:bg-muted/40 transition-colors cursor-pointer flex items-start justify-between gap-3 group"
                    >
                      <div>
                        <h4 className="text-sm font-medium text-foreground">High-Intent Event Cohort Ingestion</h4>
                        <p className="text-xs text-muted-foreground mt-0.5 leading-relaxed">
                          Real-time attendee enrichment and instant sequence enrollment for industry summits and webinars.
                        </p>
                      </div>
                      <ChevronRight size={14} className="text-muted-foreground group-hover:text-foreground shrink-0 mt-0.5 transition-transform group-hover:translate-x-0.5" />
                    </button>
                  </div>
                </div>

                {/* Section 3: Deliverability Infrastructure */}
                <div>
                  <h3 className="text-xs font-medium text-muted-foreground border-b border-border pb-1.5 mb-2.5">
                    3. Deliverability Infrastructure & Anti-Ban Protocols
                  </h3>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                    <button
                      type="button"
                      onClick={() => { setShowGrowthHub(false); setShowPreWarmModal(true); }}
                      className="w-full text-left p-4 rounded-lg border border-border bg-background hover:bg-muted/40 transition-colors cursor-pointer flex items-start justify-between gap-3 group"
                    >
                      <div>
                        <h4 className="text-sm font-medium text-foreground">Algorithmic Warmup & Behavioral Conditioning</h4>
                        <p className="text-xs text-muted-foreground mt-0.5 leading-relaxed">
                          Progressive human-mimicry activity curves and engagement priming to protect sender network health.
                        </p>
                      </div>
                      <ChevronRight size={14} className="text-muted-foreground group-hover:text-foreground shrink-0 mt-0.5 transition-transform group-hover:translate-x-0.5" />
                    </button>

                    <button
                      type="button"
                      onClick={() => { setShowGrowthHub(false); setShowDeliverabilityModal(true); }}
                      className="w-full text-left p-4 rounded-lg border border-border bg-background hover:bg-muted/40 transition-colors cursor-pointer flex items-start justify-between gap-3 group"
                    >
                      <div>
                        <h4 className="text-sm font-medium text-foreground">DMARC / DKIM / SPF Checks</h4>
                        <p className="text-xs text-muted-foreground mt-0.5 leading-relaxed">
                          Periodic DNS verification, RFC 8058 unsubscribe headers, and mailbox health rotation.
                        </p>
                      </div>
                      <ChevronRight size={14} className="text-muted-foreground group-hover:text-foreground shrink-0 mt-0.5 transition-transform group-hover:translate-x-0.5" />
                    </button>

                    <button
                      type="button"
                      onClick={() => { setShowGrowthHub(false); setShowDisplacementModal(true); }}
                      className="w-full text-left p-4 rounded-lg border border-border bg-background hover:bg-muted/40 transition-colors cursor-pointer flex items-start justify-between gap-3 group"
                    >
                      <div>
                        <h4 className="text-sm font-medium text-foreground">Technographic Displacement Radar</h4>
                        <p className="text-xs text-muted-foreground mt-0.5 leading-relaxed">
                          Immediate competitor rip-and-replace signals detecting sales stack churn across target accounts.
                        </p>
                      </div>
                      <ChevronRight size={14} className="text-muted-foreground group-hover:text-foreground shrink-0 mt-0.5 transition-transform group-hover:translate-x-0.5" />
                    </button>
                  </div>
                </div>

                {/* Section 4: Email Deliverability */}
                <div>
                  <h3 className="text-xs font-medium text-muted-foreground border-b border-border pb-1.5 mb-2.5">
                    4. Deliverability &amp; Sender Reputation
                  </h3>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                    <button
                      type="button"
                      onClick={() => { setShowGrowthHub(false); setShowDeliverabilityModal(true); }}
                      className="w-full text-left p-4 rounded-lg border border-border bg-background hover:bg-muted/40 transition-colors cursor-pointer flex items-start justify-between gap-3 group"
                    >
                      <div>
                        <h4 className="text-xs font-semibold text-foreground">Email Deliverability & Spam Check</h4>
                        <p className="text-xs text-muted-foreground mt-0.5 leading-relaxed">
                          Verify SPF, DKIM, DMARC records and custom tracking domains to keep emails out of spam.
                        </p>
                      </div>
                      <ChevronRight size={14} className="text-muted-foreground group-hover:text-foreground shrink-0 mt-0.5 transition-transform group-hover:translate-x-0.5" />
                    </button>
                  </div>
                </div>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Viral ROI Certificate & Wrapped Performance Card Studio */}
      {selectedCertCampaign && (
        <CampaignROICertificateModal
          isOpen={!!selectedCertCampaign}
          onClose={() => setSelectedCertCampaign(null)}
          campaignId={selectedCertCampaign.id}
          campaignName={selectedCertCampaign.name}
        />
      )}

      <Suspense fallback={null}>
        {/* Dynamic Multi-Armed Bandit Copy Optimizer & Trigger Radar Studio */}
        {banditCampaign && (
          <BanditOptimizerStudioModal
            campaignId={banditCampaign.id || undefined}
            onClose={() => setBanditCampaign(null)}
          />
        )}

        {/* Autonomous Social Pre-Warm & Omnichannel Cascade Studio */}
        {showPreWarmModal && (
          <PreWarmStudioModal
            onClose={() => setShowPreWarmModal(false)}
          />
        )}

        {/* LinkedIn Event Harvester & Multimodal Voice/Video Studio */}
        {showEventModal && (
          <EventMultimodalStudioModal
            onClose={() => setShowEventModal(false)}
          />
        )}

        {/* ABM Buying Committees & Multithreading Studio */}
        {showAbmModal && (
          <AbmMultithreadStudioModal
            onClose={() => setShowAbmModal(false)}
          />
        )}

        {/* Omnichannel Retargeting Cascade & 4-Tier Channel Routing Simulator */}
        {showOmnichannelModal && (
          <OmnichannelRetargetingStudioModal
            onClose={() => setShowOmnichannelModal(false)}
          />
        )}

        {/* Champion Job-Change Boomerang & Closed-Lost Revival Studio */}
        {showBoomerangModal && (
          <BoomerangRevivalStudioModal
            onClose={() => setShowBoomerangModal(false)}
          />
        )}

        {/* AI Send-Time Optimization (Predictive STO) & Prospect Activity Heatmap Studio */}
        {showStoModal && (
          <SendTimeOptimizationStudioModal
            isOpen={showStoModal}
            onClose={() => setShowStoModal(false)}
            canAiSto={isPro}
          />
        )}

        {/* Cold-Email Deliverability Pool & Custom Tracking Domain Studio */}
        {showDeliverabilityModal && (
          <DeliverabilityStudioModal
            isOpen={showDeliverabilityModal}
            onClose={() => setShowDeliverabilityModal(false)}
            canDeliverabilityPool={isPro}
          />
        )}

        {/* Inbound AI Reply Sentiment & OOO Auto-Snooze Studio */}
        {showSentimentModal && (
          <ReplySentimentStudioModal
            isOpen={showSentimentModal}
            onClose={() => setShowSentimentModal(false)}
          />
        )}

        {/* Autonomous Competitive Takeover & Tech Displacement Studio */}
        {showDisplacementModal && (
          <DisplacementStudioModal
            onClose={() => setShowDisplacementModal(false)}
          />
        )}

        {/* Executive Calendar Concierge & Frictionless Meeting Booking Studio */}
        {showCalendarModal && (
          <CalendarConciergeStudioModal
            onClose={() => setShowCalendarModal(false)}
          />
        )}

        {showMotionModal && (
          <MotionShowcaseModal
            isOpen={showMotionModal}
            onClose={() => setShowMotionModal(false)}
            initialReel="sequence"
          />
        )}
      </Suspense>
    </div>
  )
}