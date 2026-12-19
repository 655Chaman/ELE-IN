import { useState, useMemo, useEffect, useRef } from 'react'
import { motion, AnimatePresence, useReducedMotion } from 'motion/react'
import { useNavigate } from 'react-router-dom'
import { toast } from 'sonner'
import { 
  Users, RefreshCw, AlertTriangle, X, ArrowRight, 
  ExternalLink, Download, Search, Copy, Check, Lock,
  Loader2, Activity, Calendar, Clock
} from 'lucide-react'
import {
  AreaChart, Area, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer,
  Radar, RadarChart, PolarGrid, PolarAngleAxis, PolarRadiusAxis
} from 'recharts'
import { FilterDropdown } from './FilterDropdown'
import { ElesiumLogo } from '@/components/ElesiumLogo'
import { usePaywall } from '@/contexts/PaywallContext'
import { computeFunnelStepTransitionRate, hasAnyConnectedSender } from '@/lib/dashboardUtils'
import { getSafeDomainUrl } from '../campaigns/studioUtils'
import { cn } from '@/lib/utils'

const formatXAxisDate = (dateStr: string) => {
  if (!dateStr) return '';
  try {
    // Parse YYYY-MM-DD in local calendar time so UTC midnight never shifts back a day in negative timezones
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
    const d = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : new Date(dateStr);
    if (isNaN(d.getTime())) return dateStr;
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  } catch {
    return dateStr;
  }
};

// --- Custom Tooltips ---
const CustomAreaTooltip = ({ active, payload, label }: any) => {
  if (active && payload && payload.length) {
    return (
      <div className="bg-card/95 border border-border/60 p-4 rounded-lg shadow-xl shadow-foreground/5">
        <p className="text-[11px] font-bold uppercase tracking-wider text-muted-foreground mb-3">
          {formatXAxisDate(label) || label}
        </p>
        {payload.map((entry: any, index: number) => (
          <div key={index} className="flex items-center justify-between gap-6 mb-2 last:mb-0">
            <div className="flex items-center gap-2">
              <div className="w-2 h-2 rounded-full shadow-sm" style={{ backgroundColor: entry.color }} />
              <span className="text-sm text-foreground/80 capitalize">{entry.name}</span>
            </div>
            <span className="text-sm font-semibold tabular-nums" style={{ color: entry.color }}>
              {entry.value}
            </span>
          </div>
        ))}
      </div>
    )
  }
  return null
}


const timeAgo = (dateString: string) => {
  if (!dateString) return '';
  const date = new Date(dateString);
  const now = new Date();
  const seconds = Math.floor((now.getTime() - date.getTime()) / 1000);
  if (seconds < 60) return 'Just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
};

// --- Components ---

// Interactive dynamic pipeline visualizer connecting conversion stages with live step-to-step conversion rates
export function FunnelPipelineFlow({
  steps = [],
  selectedStep,
  onSelectStep
}: {
  steps?: any[];
  selectedStep?: string | null;
  onSelectStep?: (step: string) => void;
}) {
  const stages = [
    { name: "Extracted", fallback: "Audience" },
    { name: "Enrolled", fallback: "Enrolled" },
    { name: "Connected", fallback: "Connected" },
    { name: "Replied", fallback: "Replied" },
    { name: "Booked", fallback: "Booked" },
  ]

  const getCount = (stageName: string) => {
    const match = steps.find(s => s.label?.toLowerCase() === stageName.toLowerCase())
    return Number(match?.value ?? match?.count ?? 0) || 0
  }

  return (
    <div className="flex items-start justify-between px-3 py-3 mb-3.5 rounded-xl bg-muted/25 border border-border/70 overflow-x-auto scrollbar-hide">
      {stages.map((stage, idx) => {
        const count = getCount(stage.name)
        const isSelected = selectedStep?.toLowerCase() === stage.name.toLowerCase()
        const nextStage = idx < stages.length - 1 ? stages[idx + 1] : null
        const nextCount = nextStage ? getCount(nextStage.name) : 0
        // Conversion rate on connector idx measures progression FROM stages[idx] TO stages[idx + 1]
        const transitionRate = nextStage ? computeFunnelStepTransitionRate(count, nextCount) : null

        return (
          <div key={stage.name} className="flex items-center flex-1 last:flex-initial min-w-0">
            <button
              type="button"
              onClick={() => onSelectStep?.(stage.name)}
              className={cn(
                "flex flex-col items-center gap-1 group cursor-pointer transition-transform duration-150 rounded-lg px-1.5 py-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 shrink-0",
                isSelected ? "scale-[1.03]" : "hover:-translate-y-0.5"
              )}
              title={`Inspect ${stage.name} stage leads`}
            >
              <div className={cn(
                "size-7 rounded-full border flex items-center justify-center text-[11px] font-mono font-bold transition-all shadow-2xs",
                isSelected 
                  ? "border-primary bg-primary text-primary-foreground shadow-sm shadow-primary/25" 
                  : count > 0
                    ? "border-primary/40 bg-card text-primary group-hover:border-primary group-hover:bg-primary/10"
                    : "border-border bg-card text-muted-foreground group-hover:border-foreground/30 group-hover:text-foreground"
              )}>
                {idx + 1}
              </div>
              <div className="flex flex-col items-center leading-tight">
                <span className={cn(
                  "text-[11px] font-medium transition-colors select-none whitespace-nowrap",
                  isSelected ? "text-primary font-semibold" : count > 0 ? "text-foreground" : "text-muted-foreground group-hover:text-foreground"
                )}>
                  {stage.name}
                </span>
                <span className={cn(
                  "text-[11px] tabular-nums font-medium mt-0.5",
                  count > 0 ? "text-foreground/80" : "text-muted-foreground/50"
                )}>
                  {count.toLocaleString()}
                </span>
              </div>
            </button>
            {nextStage && (
              <div className="flex-1 flex flex-col items-center mx-1 mt-3.5 min-w-[24px]">
                {transitionRate !== null && (
                  <span
                    className={cn(
                      "text-[10px] font-mono font-semibold tabular-nums -mt-4 mb-0.5 whitespace-nowrap",
                      transitionRate > 0 ? "text-primary" : "text-muted-foreground/65"
                    )}
                    title={`${stage.name} -> ${nextStage.name} conversion`}
                  >
                    {transitionRate}%
                  </span>
                )}
                <div className="w-full h-px bg-border" />
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

/* DataSectionWrapper: handles empty and loading states cleanly without nested double-borders. */
export function DataSectionWrapper({ 
  data, 
  emptyLabel = 'No activity recorded yet',
  emptySubtext = 'Data will appear here once campaigns run.',
  emptyIcon: EmptyIcon,
  isLoading, 
  children,
  skeletonHeightClass = "h-[120px]"
}: { 
  data: any[] | null | undefined, 
  emptyLabel?: string,
  emptySubtext?: string,
  emptyIcon?: any,
  isLoading?: boolean, 
  children: React.ReactNode,
  skeletonHeightClass?: string
}) {
  if (isLoading) {
    return (
      <div className={`w-full ${skeletonHeightClass} flex items-center justify-center motion-safe:animate-pulse rounded-lg bg-muted/20`}>
        <div className="text-muted-foreground text-xs flex items-center gap-2">
          <RefreshCw className="w-3.5 h-3.5 animate-spin" />
          <span>Loading telemetry...</span>
        </div>
      </div>
    );
  }

  if (!data || data.length === 0) {
    return (
      <div className={`w-full ${skeletonHeightClass} flex flex-col items-center justify-center p-4 text-center`}>
        {EmptyIcon && (
          <div className="w-8 h-8 rounded-full bg-muted/60 border border-border/60 flex items-center justify-center text-muted-foreground mb-2">
            <EmptyIcon size={14} />
          </div>
        )}
        <div className="text-xs font-medium text-foreground/80">{emptyLabel}</div>
        {emptySubtext && <div className="text-[11px] text-muted-foreground mt-0.5 max-w-[260px]">{emptySubtext}</div>}
      </div>
    );
  }

  return <div className="w-full h-full">{children}</div>;
}

function formatKpiValue(value: string | number | undefined | null, options?: { unit?: 'count' | 'percentage' }): string {
  if (value === null || value === undefined || value === '') {
    return options?.unit === 'count' ? '0' : 'Unknown';
  }

  if (options?.unit === 'count') {
    return String(Math.round(Number(value) || 0));
  }

  if (typeof value === 'number') {
    if (isNaN(value)) return '0%';
    return `${Math.round(value)}%`;
  }

  return String(value);
}

export function LimitProgressBar({ used, limit, pct, label }: { used: number, limit: number, pct?: number | null, label: string }) {
  const width = pct ?? (limit > 0 ? (used / limit) * 100 : 0);
  const clampedWidth = Math.min(width, 100);
  let colorClass = 'bg-primary';
  // DSH-16: 70-89% amber warning, >=90% destructive
  if (clampedWidth >= 90) colorClass = 'bg-destructive';
  else if (clampedWidth >= 70) colorClass = 'bg-amber-500';

  return (
    <div>
      <div className="flex justify-between text-xs mb-1">
        <span className="text-muted-foreground">{label}</span>
        <span className="font-medium text-foreground">{used} / {limit}</span>
      </div>
      <div className="w-full h-1.5 bg-muted rounded-full overflow-hidden">
        <div className={`h-full rounded-full ${colorClass}`} style={{ width: `${clampedWidth}%` }} />
      </div>
    </div>
  );
}

export function getHeatmapColorClass(value: number, max: number): string {
  if (typeof value !== 'number' || isNaN(value) || value <= 0) {
    return 'bg-muted dark:bg-muted/60';
  }
  
  const safeMax = Math.max(max, 1);
  const ratio = value / safeMax;
  
  if (ratio >= 0.75) return 'bg-primary';
  if (ratio >= 0.50) return 'bg-primary/80';
  if (ratio >= 0.25) return 'bg-primary/60';
  return 'bg-primary/40';
}

const INTELLIGENCE_TABS = [
  { id: 'topography', label: 'Topography', prefix: 'Activity ', isAi: false },
  { id: 'radar', label: 'Radar', prefix: 'AI Health ', isAi: true },
  { id: 'stream', label: 'Stream', prefix: 'Live ', isAi: false }
] as const;

interface EleInAnalyticsViewProps {
  summary?: any;
  today?: any;
  timeSeries?: any[];
  heatmapData?: any[];
  timeOfDayData?: any[];
  aiInsight?: string;
  funnelSteps?: any[];
  leadSources?: any[];
  radarStats?: any;
  liveFeed?: any[];
  errorFeed?: any[];
  accountHealth?: any;
  onTimeRangeChange?: (range: string) => void;
  onExportPdf?: () => void;
  isExportingPdf?: boolean;
  senders?: any[];
  campaigns?: any[];
  selectedSenders?: string[];
  selectedCampaigns?: string[];
  onSendersChange?: (ids: string[]) => void;
  onCampaignsChange?: (ids: string[]) => void;
  isLoading?: boolean;
  primaryColor?: string;
  secondaryColor?: string;
  fetchFunnelLeads?: (step: string, signal?: AbortSignal) => Promise<any[]>;
  live_feed_error?: boolean;
  timeRange?: string;
  isExtendedLocked?: boolean;
  isPdfLocked?: boolean;
  isFunnelCsvLocked?: boolean;
  historicalCapped?: boolean;
  workspaceName?: string;
}

export function EleInAnalyticsView({ 
  summary, today, timeSeries, heatmapData, timeOfDayData, aiInsight: _aiInsight, funnelSteps, leadSources, radarStats, liveFeed, errorFeed, accountHealth, onTimeRangeChange, onExportPdf, isExportingPdf = false, senders = [], campaigns = [], selectedSenders = [], selectedCampaigns = [], onSendersChange, onCampaignsChange, isLoading, primaryColor = "#10B981", secondaryColor = "#38BDF8", fetchFunnelLeads, live_feed_error, timeRange = '7d', isExtendedLocked = false, isPdfLocked = false, isFunnelCsvLocked = false, historicalCapped = false,
  workspaceName
}: EleInAnalyticsViewProps) {
  const navigate = useNavigate()
  const { openPaywall } = usePaywall()
  const prefersReducedMotion = useReducedMotion()
  const drawerRef = useRef<HTMLDivElement>(null)
  const prevFocusRef = useRef<HTMLElement | null>(null)
  const [hoveredSeries, setHoveredSeries] = useState<string | null>(null)
  const [hoveredFunnelStep, setHoveredFunnelStep] = useState<number | null>(null)
  const [selectedFunnelStep, setSelectedFunnelStep] = useState<string | null>(null)
  
  const [funnelLeads, setFunnelLeads] = useState<any[]>([])
  const [funnelSearch, setFunnelSearch] = useState<string>("")
  const [funnelError, setFunnelError] = useState<string | null>(null)
  const [funnelFetchTrigger, setFunnelFetchTrigger] = useState(0)
  const [copiedLeadId, setCopiedLeadId] = useState<string | null>(null)
  const [isFunnelLoading, setIsFunnelLoading] = useState(false)
  const [heatmapFilter, setHeatmapFilter] = useState<'all' | 'connections' | 'messages'>('all')
  const [intelligenceTab, setIntelligenceTab] = useState<'topography' | 'radar' | 'stream'>('topography')
  const [hoveredIntelligenceTab, setHoveredIntelligenceTab] = useState<string | null>(null)
  const [hoveredTimeRange, setHoveredTimeRange] = useState<string | null>(null)
  const [hoveredHeatmapFilter, setHoveredHeatmapFilter] = useState<string | null>(null)

  // Layer 2: Close cohort lead drawer on Escape (including inside search input) & restore trigger focus
  useEffect(() => {
    if (selectedFunnelStep) {
      prevFocusRef.current = document.activeElement as HTMLElement | null;
      requestAnimationFrame(() => {
        const firstFocusable = drawerRef.current?.querySelector<HTMLElement>('button, input, [tabindex]:not([tabindex="-1"])');
        firstFocusable?.focus();
      });
    } else if (prevFocusRef.current) {
      prevFocusRef.current.focus();
      prevFocusRef.current = null;
    }
  }, [selectedFunnelStep]);

  useEffect(() => {
    if (!selectedFunnelStep) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setSelectedFunnelStep(null);
        setFunnelSearch("");
        return;
      }
      if (e.key === 'Tab' && drawerRef.current) {
        const focusables = Array.from(
          drawerRef.current.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])')
        );
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [selectedFunnelStep]);

  // Stage explanations
  const STAGE_DESCRIPTIONS: Record<string, string> = {
    Extracted: "Total prospects imported into workspace database ready for campaign allocation",
    Enrolled: "Leads successfully mapped to active campaign versions and scheduled",
    Connected: "Prospects who have actively accepted connection invitations on LinkedIn",
    Replied: "Prospects who sent an inbound response to sequence messaging touchpoints",
    Booked: "Prospects who converted or booked a calendar meeting",
    "Failed/Bounced": "Outreach attempts that encountered deliverability or proxy issues"
  }

  // Filtered leads based on search query
  const filteredFunnelLeads = useMemo(() => {
    if (!funnelSearch.trim()) return funnelLeads
    const q = funnelSearch.toLowerCase()
    return funnelLeads.filter(l => 
      (l.name && l.name.toLowerCase().includes(q)) ||
      (l.title && l.title.toLowerCase().includes(q)) ||
      (l.company && l.company.toLowerCase().includes(q))
    )
  }, [funnelLeads, funnelSearch])

  const safeTimeSeries = timeSeries ?? [];
  const activeFunnelSteps = funnelSteps ?? [];
  
  const liveFeedError = live_feed_error ?? false;

  // Dynamic radar chart transformation - maps whatever fields the API sends
  const radarChartData = useMemo(() => {
    if (!radarStats || typeof radarStats !== 'object' || Array.isArray(radarStats)) return [];
    return Object.entries(radarStats).map(([key, value]) => ({
      subject: key,
      value: Math.max(0, Math.min(Number(value) || 0, 100)), // clamp between 0 and 100
      fullMark: 100
    }));
  }, [radarStats]);

  // Export stage leads to CSV with Layer 2 CSV formula injection shielding & Blob download (no '#' URI truncation)
  const handleExportFunnelCsv = () => {
    if (isFunnelCsvLocked) {
      toast.info("Funnel CSV export requires Growth Pro or Enterprise.");
      openPaywall({ campaignName: "Funnel Lead CSV Export", minTier: "PRO" });
      return;
    }
    if (!funnelLeads || funnelLeads.length === 0) {
      toast.info("No leads available to export in this stage")
      return
    }

    const sanitizeCsvCell = (val: any) => {
      if (val === null || val === undefined) return '""';
      let str = String(val);
      // Layer 2 Human Paranoia: Prevent formula injection (=, +, -, @) even after leading whitespace
      if (/^[=+\-@\t\r]/.test(str.trimStart())) {
        str = "'" + str;
      }
      return `"${str.replace(/"/g, '""')}"`;
    };

    const headers = ["Lead ID", "Name", "Job Title", "Company", "LinkedIn URL", "Email"]
    const rows = funnelLeads.map(l => [
      sanitizeCsvCell(l.id),
      sanitizeCsvCell(l.name),
      sanitizeCsvCell(l.title),
      sanitizeCsvCell(l.company),
      sanitizeCsvCell(l.linkedin_url),
      sanitizeCsvCell(l.email)
    ])
    const csvBody = [headers.join(","), ...rows.map(r => r.join(","))].join("\n")
    const blob = new Blob([csvBody], { type: "text/csv;charset=utf-8;" })
    const url = URL.createObjectURL(blob)
    const link = document.createElement("a")
    link.setAttribute("href", url)
    link.setAttribute("download", `elein-stage-${(selectedFunnelStep || 'funnel').toLowerCase().replace(/[^a-z0-9]+/g, '-')}-leads-${new Date().toISOString().slice(0, 10)}.csv`)
    document.body.appendChild(link)
    link.click()
    document.body.removeChild(link)
    URL.revokeObjectURL(url)
    toast.success(`Exported ${funnelLeads.length} stage leads to CSV!`)
  }

  // IMPORTANT: This useEffect MUST have a cleanup function to cancel in-flight requests. Never remove the return () => ... statement.
  useEffect(() => {
    if (!selectedFunnelStep || !fetchFunnelLeads) {
      return
    }

    const controller = new AbortController()

    setIsFunnelLoading(true)
    setFunnelLeads([])
    setFunnelError(null)

    fetchFunnelLeads(selectedFunnelStep, controller.signal)
      .then((data: any[]) => {
        if (controller.signal.aborted) return
        setFunnelLeads(data || [])
      })
      .catch((err: any) => {
        if (err.name === 'AbortError' || controller.signal.aborted) return
        setFunnelError(err.message || 'Failed to load stage leads')
        setFunnelLeads([])
      })
      .finally(() => {
        if (controller.signal.aborted) return
        setIsFunnelLoading(false)
      })

    return () => controller.abort()
  }, [selectedFunnelStep, fetchFunnelLeads, funnelFetchTrigger]) // fetchFunnelLeads is now stable via useCallback



  const safeSummary = summary || {}
  const fleetAccounts = useMemo(
    () => (Array.isArray(accountHealth?.accounts) ? accountHealth.accounts.filter(Boolean) : []),
    [accountHealth]
  )
  const senderCount = Math.max(
    fleetAccounts.length,
    Number(safeSummary.total_accounts || 0),
    Array.isArray(senders) ? senders.length : 0
  )
  const hasConnectedSenders = hasAnyConnectedSender({
    fleetAccountsCount: fleetAccounts.length,
    summaryTotalAccounts: Number(safeSummary.total_accounts || 0),
    filterSendersCount: Array.isArray(senders) ? senders.length : 0,
  })
  const fleetCapacityTotals = useMemo(() => {
    return fleetAccounts.reduce(
      (acc: { connUsed: number; connLimit: number; msgUsed: number; msgLimit: number }, row: any) => ({
        connUsed: acc.connUsed + (Number(row?.connections_used) || 0),
        connLimit: acc.connLimit + (Number(row?.connections_limit) || 0),
        msgUsed: acc.msgUsed + (Number(row?.messages_used) || 0),
        msgLimit: acc.msgLimit + (Number(row?.messages_limit) || 0),
      }),
      { connUsed: 0, connLimit: 0, msgUsed: 0, msgLimit: 0 }
    )
  }, [fleetAccounts])

  const totalLeadsVal = Number(safeSummary.total_leads || 0)
  const activeCampaignsVal = Number(safeSummary.active_campaigns || 0)
  const totalCampaignsVal = Number(safeSummary.total_campaigns || 0)
  const connectionsTodayVal = Number(safeSummary.connections_today || 0)
  const messagesTodayVal = Number(safeSummary.messages_today || 0)

  const primaryKpis = [
    { 
      label: "Total Audience", 
      value: totalLeadsVal, 
      unit: "prospects",
      hint: totalLeadsVal === 0 ? "No prospects imported yet" : "Workspace-scoped leads",
      action: !isLoading && totalLeadsVal === 0 ? { label: "Import leads", href: "/elein/leads" } : null
    },
    { 
      label: "Active Campaigns", 
      value: activeCampaignsVal, 
      unit: "running",
      hint: totalCampaignsVal > 0
        ? `${totalCampaignsVal} total`
        : "No sequences yet",
      action: !isLoading && activeCampaignsVal === 0
        ? totalCampaignsVal > 0
          ? { label: "View all", href: "/elein/campaigns" }
          : { label: "Create", href: "/elein/campaigns/new" }
        : null
    },
    { 
      label: "Connections Today", 
      value: connectionsTodayVal, 
      unit: "sent",
      hint: !hasConnectedSenders
        ? "No senders connected yet"
        : fleetCapacityTotals.connLimit > 0
          ? `of ${fleetCapacityTotals.connLimit.toLocaleString()} daily cap`
          : `Across ${senderCount} connected sender${senderCount === 1 ? '' : 's'}`,
      action: !isLoading && !hasConnectedSenders ? { label: "Connect sender", href: "/elein/accounts" } : null
    },
    { 
      label: "Messages Today", 
      value: messagesTodayVal, 
      unit: "delivered",
      hint: !hasConnectedSenders
        ? "Awaiting sender setup"
        : fleetCapacityTotals.msgLimit > 0
          ? `of ${fleetCapacityTotals.msgLimit.toLocaleString()} daily msg cap`
          : "Outreach replies & follow-ups",
      action: null 
    }
  ]

  const mergedFeed = useMemo(() => {
    const combined = [
      ...(liveFeed || []).map((item: any) => ({ ...item, type: item.type || 'info' })),
      ...(errorFeed || []).map((item: any) => ({ ...item, type: 'error' }))
    ];
    return combined.sort((a, b) => new Date(b.time || 0).getTime() - new Date(a.time || 0).getTime()).slice(0, 8);
  }, [liveFeed, errorFeed]);

  const maxHeatmapActions = useMemo(() => {
    if (!heatmapData || !Array.isArray(heatmapData) || heatmapData.length === 0) return 10;
    const values = heatmapData.map(d => {
      if (typeof d === 'number') return d;
      if (heatmapFilter === 'connections') return d.connections ?? 0;
      if (heatmapFilter === 'messages') return d.messages ?? 0;
    return d.count ?? 0;
    });
    return Math.max(...values, 10);
  }, [heatmapData, heatmapFilter]);

  const TIME_RANGES = [
    { value: "24h", label: "24h" },
    { value: "7d", label: "7d" },
    { value: "30d", label: "30d" },
    { value: "90d", label: "90d" },
    { value: "all", label: "365d" }
  ]

  return (
    <>
      <div className="space-y-6 max-w-[1800px] mx-auto pb-12 relative">
        {/* Unified Command Bar (Linear / Stripe Standard) */}
        <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3 px-1 pb-1">
          <div className="shrink-0">
            <h2 className="text-xl font-semibold tracking-tight text-foreground flex items-center gap-2 whitespace-nowrap">
              Performance Overview
              {isLoading && (
                <Loader2 size={13} className="animate-spin text-muted-foreground ml-1.5" />
              )}
              {historicalCapped && (
                <span className="text-[11px] font-medium px-2 py-0.5 rounded-md bg-amber-500/10 text-amber-700 dark:text-amber-400 border border-amber-500/20">
                  7d Free Cap
                </span>
              )}
            </h2>
            <p className="text-xs text-muted-foreground mt-0.5 whitespace-nowrap">Live telemetry across outreach fleet</p>
          </div>
          
          <div className="flex flex-wrap items-center gap-1.5 w-full xl:w-auto xl:justify-end">
            {/* Global Scoping Filters */}
            {onSendersChange && (
              <FilterDropdown 
                label="Senders"
                options={senders}
                selectedIds={selectedSenders}
                onChange={onSendersChange}
                placeholder="All Senders"
              />
            )}

            {onCampaignsChange && (
              <FilterDropdown 
                label="Campaigns"
                options={campaigns}
                selectedIds={selectedCampaigns}
                onChange={onCampaignsChange}
                placeholder="All Campaigns"
              />
            )}

            {(selectedSenders.length > 0 || selectedCampaigns.length > 0) && (
              <button
                type="button"
                onClick={() => {
                  if (onSendersChange) onSendersChange([]);
                  if (onCampaignsChange) onCampaignsChange([]);
                }}
                className="text-xs font-semibold text-muted-foreground hover:text-foreground px-1.5 py-1 transition-colors cursor-pointer"
              >
                Reset filters
              </button>
            )}

            {/* Visual Divider between filters and time horizon */}
            {(onSendersChange || onCampaignsChange) && (
              <div className="hidden sm:block w-px h-5 bg-border mx-0.5" />
            )}

            {/* Time Horizon Segmented Control */}
            <div 
              onMouseLeave={() => setHoveredTimeRange(null)}
              className="relative inline-flex items-center p-0.5 bg-card rounded-lg border border-border shadow-2xs h-9" 
              role="group" 
              aria-label="Time range selection"
            >
              {TIME_RANGES.map((range) => {
                const isActive = timeRange === range.value;
                const isHovered = hoveredTimeRange === range.value;
                const isRangeLocked = isExtendedLocked && (range.value === '30d' || range.value === '90d' || range.value === 'all');

                return (
                  <button
                    key={range.value}
                    type="button"
                    aria-pressed={isActive}
                    aria-label={isRangeLocked ? `${range.label} requires Growth Pro` : `Show data for ${range.label}`}
                    onClick={() => {
                      if (isRangeLocked) {
                        toast.info("Extended analytics ranges (30d / 90d / 365d) require Growth Pro or Enterprise.");
                        openPaywall({ campaignName: "Extended Analytics Window", minTier: "PRO" });
                        return;
                      }
                      if (onTimeRangeChange) onTimeRangeChange(range.value);
                    }}
                    onMouseEnter={() => setHoveredTimeRange(range.value)}
                    title={isRangeLocked ? "Upgrade to Growth Pro to unlock extended analytics" : undefined}
                    className="relative px-2.5 py-1 text-xs font-medium rounded-md transition-colors flex items-center gap-1 cursor-pointer select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 h-[calc(100%-2px)]"
                  >
                    {/* Active Sliding Pill */}
                    {isActive && (
                      <motion.span
                        layoutId={prefersReducedMotion ? undefined : "time-range-active-pill"}
                        className="absolute inset-0 rounded-md bg-muted shadow-2xs z-0"
                        transition={{ duration: prefersReducedMotion ? 0 : 0.2, ease: [0.16, 1, 0.3, 1] }}
                      />
                    )}

                    {/* Smooth Hover Glider */}
                    <AnimatePresence>
                      {!isActive && isHovered && !prefersReducedMotion && (
                        <motion.span
                          layoutId="time-range-hover-pill"
                          initial={false}
                          animate={{ opacity: 1 }}
                          exit={{ opacity: 0 }}
                          className="absolute inset-0 rounded-md bg-foreground/[0.06] dark:bg-foreground/[0.1] z-0"
                          transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
                        />
                      )}
                    </AnimatePresence>

                    <span className={`relative z-10 transition-colors duration-150 flex items-center gap-1 ${
                      isActive ? 'text-foreground font-semibold' : 'text-muted-foreground hover:text-foreground'
                    }`}>
                      {isRangeLocked && <Lock size={10} className="text-amber-500 shrink-0" />}
                      <span>{range.label}</span>
                    </span>
                  </button>
                );
              })}
            </div>

            {/* Export Action */}
            {onExportPdf && (
              <button
                type="button"
                onClick={onExportPdf}
                disabled={isExportingPdf}
                className={cn(
                  "inline-flex items-center gap-1.5 h-9 px-3 text-xs font-medium rounded-lg transition-colors cursor-pointer disabled:opacity-50 shadow-2xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 border",
                  isPdfLocked
                    ? "text-amber-700 dark:text-amber-400 bg-amber-500/10 border-amber-500/25 hover:bg-amber-500/15"
                    : "text-foreground bg-card border-border hover:bg-muted/60"
                )}
                title={isPdfLocked ? "Executive PDF Export requires Growth Pro or Enterprise (click to upgrade)" : "Export performance overview to PDF"}
              >
                {isExportingPdf ? (
                  <RefreshCw className="h-3.5 w-3.5 animate-spin text-muted-foreground" />
                ) : isPdfLocked ? (
                  <Lock className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
                ) : (
                  <Download className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                )}
                <span>{isExportingPdf ? "Generating..." : "Export PDF"}</span>
                {isPdfLocked && (
                  <span className="text-[11px] font-bold uppercase tracking-wider px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-700 dark:text-amber-400">
                    PRO
                  </span>
                )}
              </button>
            )}
          </div>
        </div>


        {/* Metric Overview (Linear / Stripe Engineering Tier) */}
        <div className="space-y-3">
          {/* 4 Core Primary Vital Signs — Uniform Alignment & Contextual Subtext */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            {primaryKpis.map((stat) => (
              <div 
                key={stat.label}
                className="rounded-xl border border-border bg-card p-4 shadow-2xs hover:border-foreground/20 flex flex-col justify-between min-h-[112px] transition-colors"
              >
                <div className="flex items-center justify-between text-muted-foreground">
                  <span className="text-[11px] font-semibold uppercase tracking-wider">{stat.label}</span>
                  <span className="text-[11px] font-mono text-muted-foreground/75">{stat.unit}</span>
                </div>
                <div className="my-2">
                  {isLoading ? (
                    <div className="h-8 w-16 rounded bg-muted/60 animate-pulse" />
                  ) : (
                    <p className="text-2xl sm:text-[28px] leading-none font-semibold tracking-tight text-foreground tabular-nums">
                      {(typeof stat.value === 'number' ? stat.value : Number(stat.value) || 0).toLocaleString()}
                    </p>
                  )}
                </div>
                <div className="flex items-center justify-between gap-2 min-h-[18px]">
                  <span className="text-[11px] text-muted-foreground truncate">{stat.hint}</span>
                  {stat.action && (
                    <button
                      type="button"
                      onClick={() => stat.action?.href && navigate(stat.action.href)}
                      className="text-[11px] font-medium text-primary hover:underline inline-flex items-center gap-1 transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 rounded"
                    >
                      <span>{stat.action.label}</span>
                      <ArrowRight size={11} />
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>

          {/* Secondary Telemetry Strip */}
          <div className="rounded-xl border border-border bg-card shadow-2xs overflow-hidden">
            <div className="grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x divide-border">
              <div className="px-4 py-2.5 flex items-center justify-between text-xs">
                <span className="text-muted-foreground">InMails (24h)</span>
                <span className="font-mono font-semibold text-foreground tabular-nums">
                  {safeSummary.inmails_today || 0}
                </span>
              </div>
              <div className="px-4 py-2.5 flex items-center justify-between text-xs">
                <span className="text-muted-foreground">Account Health</span>
                {(() => {
                  const rawHealth = safeSummary.account_health ? String(safeSummary.account_health) : '';
                  const lower = rawHealth.toLowerCase();
                  const hasHealth = Boolean(rawHealth && lower !== 'unknown' && lower !== 'n/a');
                  const dotColor = !hasHealth
                    ? 'bg-muted-foreground/50'
                    : (lower.includes('critical'))
                    ? 'bg-destructive'
                    : (lower.includes('good') || lower.includes('excellent') || lower.includes('healthy') || lower.includes('optimal'))
                    ? 'bg-primary'
                    : 'bg-amber-500';
                  return (
                    <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
                      <span className={`w-1.5 h-1.5 rounded-full ${dotColor}`} />
                      <span>{hasHealth ? formatKpiValue(rawHealth) : 'No Senders'}</span>
                    </span>
                  );
                })()}
              </div>
              <div className="px-4 py-2.5 flex items-center justify-between text-xs">
                <span className="text-muted-foreground">Positive Sentiment</span>
                <span className="font-mono font-semibold text-foreground tabular-nums">
                  {formatKpiValue(safeSummary.positive_sentiment as any, { unit: 'count' })}
                </span>
              </div>
              <div className="px-4 py-2.5 flex items-center justify-between text-xs">
                <span className="text-muted-foreground">Auto-Withdrawals</span>
                <span className="font-mono font-semibold text-foreground tabular-nums">
                  {safeSummary.auto_withdrawals ?? 0}
                </span>
              </div>
            </div>
          </div>
        </div>

        {/* Sender Fleet Throttle Status — Adapts cleanly to 1, 2, or 3+ accounts without empty white void */}
        {fleetAccounts.length > 0 && (
          <div className="rounded-xl border border-border bg-card p-4 shadow-2xs space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2.5">
                <span className="text-xs font-semibold text-foreground">Fleet Throttle &amp; Capacity</span>
                <span className="text-[11px] text-muted-foreground tabular-nums">
                  {fleetAccounts.length} sender{fleetAccounts.length === 1 ? '' : 's'} · {fleetCapacityTotals.connUsed}/{fleetCapacityTotals.connLimit} connections · {fleetCapacityTotals.msgUsed}/{fleetCapacityTotals.msgLimit} messages
                </span>
              </div>
              <button
                type="button"
                onClick={() => navigate('/elein/accounts')}
                className="text-[11px] font-medium text-muted-foreground hover:text-foreground inline-flex items-center gap-1 cursor-pointer transition-colors"
              >
                <span>Manage Fleet</span>
                <ArrowRight size={11} />
              </button>
            </div>

            {fleetAccounts.length === 1 ? (() => {
              const acc = fleetAccounts[0];
              const connPct = acc.connection_pct ?? (acc.connections_limit > 0 ? (acc.connections_used / acc.connections_limit) * 100 : 0);
              const msgPct = acc.message_pct ?? (acc.messages_limit > 0 ? (acc.messages_used / acc.messages_limit) * 100 : 0);
              const maxPct = Math.max(connPct, msgPct);
              const dotColor = maxPct >= 90 ? 'bg-destructive' : maxPct >= 70 ? 'bg-amber-500' : 'bg-primary';
              return (
                <div className="rounded-lg border border-border bg-background/60 px-4 py-3 text-xs grid grid-cols-1 md:grid-cols-12 items-center gap-4">
                  <div className="md:col-span-4 flex items-center justify-between md:justify-start gap-2.5 min-w-0">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className={`w-2 h-2 rounded-full shrink-0 ${dotColor}`} />
                      <span className="font-semibold text-foreground truncate">{acc.name}</span>
                    </div>
                    {acc.throttled && (
                      <span className="text-[11px] font-semibold px-1.5 py-0.5 rounded bg-destructive/10 text-destructive shrink-0">Paced</span>
                    )}
                  </div>
                  <div className="md:col-span-4">
                    <LimitProgressBar used={acc.connections_used} limit={acc.connections_limit} pct={acc.connection_pct} label="Connections" />
                  </div>
                  <div className="md:col-span-4">
                    <LimitProgressBar used={acc.messages_used} limit={acc.messages_limit} pct={acc.message_pct} label="Messages" />
                  </div>
                </div>
              );
            })() : (
              <div className={cn(
                "grid gap-3",
                fleetAccounts.length === 2
                  ? "grid-cols-1 md:grid-cols-2"
                  : fleetAccounts.length === 3
                    ? "grid-cols-1 md:grid-cols-3"
                    : "grid-cols-1 md:grid-cols-2 xl:grid-cols-4"
              )}>
                {fleetAccounts.map((acc: any, i: number) => {
                  const connPct = acc.connection_pct ?? (acc.connections_limit > 0 ? (acc.connections_used / acc.connections_limit) * 100 : 0)
                  const msgPct = acc.message_pct ?? (acc.messages_limit > 0 ? (acc.messages_used / acc.messages_limit) * 100 : 0)
                  const maxPct = Math.max(connPct, msgPct)
                  let dotColor = 'bg-primary'
                  if (maxPct >= 90) dotColor = 'bg-destructive'
                  else if (maxPct >= 70) dotColor = 'bg-amber-500'

                  return (
                    <div key={acc.id || i} className="rounded-lg border border-border bg-background/60 p-3 text-xs space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <div className={`w-2 h-2 rounded-full shrink-0 ${dotColor}`} />
                          <span className="font-semibold text-foreground truncate">{acc.name}</span>
                        </div>
                        {acc.throttled && (
                          <span className="text-[11px] font-semibold px-1.5 py-0.5 rounded bg-destructive/10 text-destructive shrink-0">Paced</span>
                        )}
                      </div>
                      <div className="space-y-1.5">
                        <LimitProgressBar used={acc.connections_used} limit={acc.connections_limit} pct={acc.connection_pct} label="Connections" />
                        <LimitProgressBar used={acc.messages_used} limit={acc.messages_limit} pct={acc.message_pct} label="Messages" />
                      </div>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )}

        {/* Dual Cockpit Row: Velocity Chart (Left) + Conversion Funnel (Right) */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-stretch">
          {/* Network Velocity Area Chart */}
          <div className="lg:col-span-7 rounded-xl border border-border bg-card p-5 shadow-2xs flex flex-col">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
              <div>
                <h3 className="text-sm font-semibold text-foreground">Network Velocity</h3>
                <p className="text-[11px] text-muted-foreground mt-0.5">Connections, messages, and InMails over time</p>
              </div>
              <div className="flex items-center gap-1.5 text-xs">
                <button 
                  type="button"
                  onClick={() => setHoveredSeries(hoveredSeries === 'connections' ? null : 'connections')}
                  className={cn(
                    "flex items-center gap-1.5 px-2.5 py-1 rounded-md border transition-colors cursor-pointer",
                    hoveredSeries === 'connections'
                      ? "bg-primary/10 border-primary/30 font-semibold text-foreground"
                      : "border-transparent hover:bg-muted/60 text-muted-foreground hover:text-foreground"
                  )}
                >
                  <span className="w-2 h-2 rounded-full" style={{ backgroundColor: primaryColor }} />
                  <span>Connections</span>
                </button>
                <button 
                  type="button"
                  onClick={() => setHoveredSeries(hoveredSeries === 'messages' ? null : 'messages')}
                  className={cn(
                    "flex items-center gap-1.5 px-2.5 py-1 rounded-md border transition-colors cursor-pointer",
                    hoveredSeries === 'messages'
                      ? "bg-sky-500/10 border-sky-500/30 font-semibold text-foreground"
                      : "border-transparent hover:bg-muted/60 text-muted-foreground hover:text-foreground"
                  )}
                >
                  <span className="w-2 h-2 rounded-full" style={{ backgroundColor: secondaryColor }} />
                  <span>Messages</span>
                </button>
                <button 
                  type="button"
                  onClick={() => setHoveredSeries(hoveredSeries === 'inmails' ? null : 'inmails')}
                  className={cn(
                    "flex items-center gap-1.5 px-2.5 py-1 rounded-md border transition-colors cursor-pointer",
                    hoveredSeries === 'inmails'
                      ? "bg-amber-500/10 border-amber-500/30 font-semibold text-foreground"
                      : "border-transparent hover:bg-muted/60 text-muted-foreground hover:text-foreground"
                  )}
                >
                  <span className="w-2 h-2 rounded-full bg-amber-500" />
                  <span>InMails</span>
                </button>
              </div>
            </div>

            <div className="flex-1 min-h-[280px] w-full pt-1 flex flex-col">
              {isLoading ? (
                <div className="flex-1 flex items-center justify-center text-xs text-muted-foreground gap-2">
                  <Loader2 size={14} className="animate-spin" /> Loading network velocity...
                </div>
              ) : safeTimeSeries.length > 0 ? (
                <ResponsiveContainer width="100%" height={280}>
                  <AreaChart data={safeTimeSeries} margin={{ top: 10, right: 8, left: -25, bottom: 0 }}>
                    <defs>
                      <linearGradient id="colorConn" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor={primaryColor} stopOpacity={0.25}/>
                        <stop offset="95%" stopColor={primaryColor} stopOpacity={0}/>
                      </linearGradient>
                      <linearGradient id="colorMsg" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor={secondaryColor} stopOpacity={0.25}/>
                        <stop offset="95%" stopColor={secondaryColor} stopOpacity={0}/>
                      </linearGradient>
                      <linearGradient id="colorInmails" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor="#f59e0b" stopOpacity={0.25}/>
                        <stop offset="95%" stopColor="#f59e0b" stopOpacity={0}/>
                      </linearGradient>
                    </defs>
                    <CartesianGrid strokeDasharray="3 3" stroke="currentColor" className="text-border" vertical={false} />
                    <XAxis dataKey="date" tick={{ fill: "currentColor", fontSize: 10, opacity: 0.7 }} className="text-muted-foreground" tickLine={false} axisLine={false} tickFormatter={formatXAxisDate} dy={10} />
                    <YAxis allowDecimals={false} tick={{ fill: "currentColor", fontSize: 10, opacity: 0.7 }} className="text-muted-foreground" tickLine={false} axisLine={false} dx={-10} />
                    <Tooltip cursor={{ stroke: 'currentColor', strokeWidth: 1, strokeDasharray: '4 4', opacity: 0.2 }} content={<CustomAreaTooltip />} />
                    <Area name="Connections" type="monotone" dataKey="connections" stroke={primaryColor} strokeWidth={2.25} fill="url(#colorConn)" dot={safeTimeSeries.length <= 3 ? { r: 3.5, strokeWidth: 2, fill: 'var(--card)' } : false} style={{ opacity: hoveredSeries && hoveredSeries !== 'connections' ? 0.2 : 1, transition: 'opacity 0.2s ease' }} activeDot={{ r: 5, fill: primaryColor, stroke: 'var(--card)', strokeWidth: 2 }} />
                    <Area name="Messages" type="monotone" dataKey="messages" stroke={secondaryColor} strokeWidth={2.25} fill="url(#colorMsg)" dot={safeTimeSeries.length <= 3 ? { r: 3.5, strokeWidth: 2, fill: 'var(--card)' } : false} style={{ opacity: hoveredSeries && hoveredSeries !== 'messages' ? 0.2 : 1, transition: 'opacity 0.2s ease' }} activeDot={{ r: 5, fill: secondaryColor, stroke: 'var(--card)', strokeWidth: 2 }} />
                    <Area name="InMails" type="monotone" dataKey="inmails" stroke="#f59e0b" strokeWidth={2.25} fill="url(#colorInmails)" dot={safeTimeSeries.length <= 3 ? { r: 3.5, strokeWidth: 2, fill: 'var(--card)' } : false} style={{ opacity: hoveredSeries && hoveredSeries !== 'inmails' ? 0.2 : 1, transition: 'opacity 0.2s ease' }} activeDot={{ r: 5, fill: "#f59e0b", stroke: 'var(--card)', strokeWidth: 2 }} />
                  </AreaChart>
                </ResponsiveContainer>
              ) : (
                <div className="flex-1 flex flex-col items-center justify-center text-center px-6 py-10 rounded-xl bg-muted/20 border border-dashed border-border/70">
                  <div className="w-10 h-10 rounded-full bg-card border border-border flex items-center justify-center text-muted-foreground mb-3 shadow-2xs">
                    <Activity size={16} />
                  </div>
                  <p className="text-xs font-semibold text-foreground">No outreach telemetry in this window</p>
                  <p className="text-[11px] text-muted-foreground mt-1 max-w-xs leading-relaxed">
                    Daily connection requests, messages, and InMails sent during the selected range will plot here.
                  </p>
                  <div className="flex items-center gap-2 mt-4">
                    {(timeRange === '24h' || timeRange === '7d') && !isExtendedLocked && onTimeRangeChange && (
                      <button
                        type="button"
                        onClick={() => onTimeRangeChange('30d')}
                        className="px-3 py-1.5 rounded-lg border border-border bg-card hover:bg-muted text-[11px] font-medium text-foreground transition-colors cursor-pointer"
                      >
                        Expand to 30d
                      </button>
                    )}
                    {activeCampaignsVal === 0 && (
                      <button
                        type="button"
                        onClick={() => navigate('/elein/campaigns')}
                        className="px-3 py-1.5 rounded-lg border border-border bg-card hover:bg-muted text-[11px] font-medium text-foreground transition-colors cursor-pointer inline-flex items-center gap-1"
                      >
                        <span>View Campaigns</span>
                        <ArrowRight size={11} />
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Interactive Conversion Funnel */}
          <div className="lg:col-span-5 rounded-xl border border-border bg-card p-5 shadow-2xs flex flex-col justify-between">
            <div className="mb-3 flex items-start justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-foreground">Conversion Funnel</h3>
                <p className="text-[11px] text-muted-foreground mt-0.5">Click any stage to inspect cohort leads</p>
              </div>
              <span className="text-[11px] text-muted-foreground tabular-nums shrink-0 mt-0.5">Step rate</span>
            </div>

            {/* Pipeline Visualizer */}
            <FunnelPipelineFlow 
              steps={activeFunnelSteps} 
              selectedStep={selectedFunnelStep} 
              onSelectStep={(stage) => setSelectedFunnelStep(stage)} 
            />

            <div className="space-y-1.5 my-auto">
              {isLoading ? (
                <div className="flex items-center justify-center py-8 text-xs text-muted-foreground gap-2">
                  <Loader2 size={14} className="animate-spin" /> Loading funnel metrics...
                </div>
              ) : !activeFunnelSteps || activeFunnelSteps.length === 0 ? (
                <p className="text-muted-foreground text-xs text-center py-8">No funnel data yet</p>
              ) : activeFunnelSteps.map((step: any, i: number) => {
                const maxVal = (typeof activeFunnelSteps[0]?.value === 'number' ? activeFunnelSteps[0].value : typeof activeFunnelSteps[0]?.count === 'number' ? activeFunnelSteps[0].count : undefined) || 0
                const safeDenom = maxVal > 0 ? maxVal : 1
                const stepVal = typeof step?.value === 'number' ? step.value : typeof step?.count === 'number' ? step.count : 0
                const widthPct = maxVal > 0 ? Math.min((stepVal / safeDenom) * 100, 100) : 0
                const isHovered = hoveredFunnelStep === i
                const stepColor = step.color || primaryColor
                const isFailedStep = step.label === 'Failed/Bounced'
                const prevRaw = i > 0 ? (typeof activeFunnelSteps[i - 1]?.value === 'number' ? activeFunnelSteps[i - 1].value : typeof activeFunnelSteps[i - 1]?.count === 'number' ? activeFunnelSteps[i - 1].count : 0) : 0
                const stepPct = i === 0
                  ? (maxVal > 0 ? 100 : 0)
                  : isFailedStep
                    ? (maxVal > 0 ? Math.round((stepVal / maxVal) * 100) : 0)
                    : (prevRaw > 0 ? Math.round((stepVal / prevRaw) * 100) : 0)

                return (
                  <div 
                    key={step.label} 
                    role="button"
                    tabIndex={0}
                    aria-label={`Inspect ${step.label} stage leads (${(stepVal ?? 0).toLocaleString()})`}
                    className={cn(
                      "px-2.5 py-2 rounded-lg transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary",
                      isFunnelLoading ? 'cursor-wait opacity-80' : 'cursor-pointer hover:bg-muted/60',
                      isFailedStep && 'mt-1.5 pt-2.5 border-t border-border/80'
                    )}
                    onMouseEnter={() => setHoveredFunnelStep(i)} 
                    onMouseLeave={() => setHoveredFunnelStep(null)}
                    onClick={() => {
                      if (isFunnelLoading) return;
                      setSelectedFunnelStep(step.label);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        if (!isFunnelLoading) setSelectedFunnelStep(step.label);
                      }
                    }}
                  >
                    <div className="flex justify-between items-center text-xs mb-1.5 gap-2">
                      <span className={cn("font-medium transition-colors truncate", isHovered ? 'text-primary' : 'text-foreground')}>
                        {step.label}
                      </span>
                      <div className="flex items-center gap-2 shrink-0 tabular-nums">
                        <span
                          className="text-[11px] text-muted-foreground font-mono min-w-[34px] text-right"
                          title={i === 0 ? "Base audience (100%)" : isFailedStep ? "% of audience failed/bounced" : "Conversion from previous stage"}
                        >
                          {i === 0 ? (maxVal > 0 ? 'Base' : '0%') : `${stepPct}%`}
                        </span>
                        <span className="font-semibold text-foreground min-w-[24px] text-right">
                          {(stepVal ?? 0).toLocaleString()}
                        </span>
                      </div>
                    </div>
                    <div className="w-full h-1.5 bg-muted rounded-full overflow-hidden">
                      <div 
                        className="h-full rounded-full transition-[width] duration-500 ease-out" 
                        style={{ backgroundColor: stepColor, width: `${widthPct}%` }} 
                      />
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        </div>

        {/* Fleet Deep Telemetry Deck (Topography Heatmaps | Radar | Real-Time Stream) */}
        <div className="rounded-xl border border-border bg-card p-5 space-y-4 shadow-2xs [content-visibility:auto] [contain-intrinsic-size:auto_260px]">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-border pb-3.5">
            <div>
              <h3 className="text-sm font-semibold text-foreground">Fleet Telemetry &amp; Activity Matrix</h3>
              <p className="text-[11px] text-muted-foreground mt-0.5">
                Behavioral patterns, conversion heatmaps, and live outreach telemetry
              </p>
            </div>

            {/* Segmented Tab Pill — Calm Monochrome Workspace Chrome */}
            <div 
              onMouseLeave={() => setHoveredIntelligenceTab(null)}
              className="relative inline-flex items-center p-0.5 bg-muted/60 rounded-lg border border-border text-xs overflow-x-auto max-w-full scrollbar-hide shrink-0 h-9"
              role="tablist"
              aria-label="Fleet telemetry views"
            >
              {INTELLIGENCE_TABS.map((tab) => {
                const isActive = intelligenceTab === tab.id;
                const isHovered = hoveredIntelligenceTab === tab.id;

                return (
                  <button
                    key={tab.id}
                    id={`intelligence-tab-${tab.id}`}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    aria-controls={`intelligence-panel-${tab.id}`}
                    onClick={() => setIntelligenceTab(tab.id)}
                    onKeyDown={(e) => {
                      const idx = INTELLIGENCE_TABS.findIndex(t => t.id === tab.id);
                      if (e.key === 'ArrowRight') {
                        e.preventDefault();
                        const nextTab = INTELLIGENCE_TABS[(idx + 1) % INTELLIGENCE_TABS.length];
                        setIntelligenceTab(nextTab.id);
                        document.getElementById(`intelligence-tab-${nextTab.id}`)?.focus();
                      } else if (e.key === 'ArrowLeft') {
                        e.preventDefault();
                        const prevTab = INTELLIGENCE_TABS[(idx - 1 + INTELLIGENCE_TABS.length) % INTELLIGENCE_TABS.length];
                        setIntelligenceTab(prevTab.id);
                        document.getElementById(`intelligence-tab-${prevTab.id}`)?.focus();
                      }
                    }}
                    onMouseEnter={() => setHoveredIntelligenceTab(tab.id)}
                    className="relative px-3 py-1 rounded-md whitespace-nowrap cursor-pointer select-none flex items-center justify-center transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 h-[calc(100%-2px)]"
                  >
                    {/* Active Sliding Pill */}
                    {isActive && (
                      <motion.span
                        layoutId={prefersReducedMotion ? undefined : "intelligence-tab-active-pill"}
                        className="absolute inset-0 rounded-md bg-card border border-border/80 shadow-2xs z-0"
                        transition={{ duration: prefersReducedMotion ? 0 : 0.18, ease: [0.16, 1, 0.3, 1] }}
                      />
                    )}

                    {/* Smooth Hover Glider */}
                    <AnimatePresence>
                      {!isActive && isHovered && !prefersReducedMotion && (
                        <motion.span
                          layoutId="intelligence-tab-hover-pill"
                          initial={false}
                          animate={{ opacity: 1 }}
                          exit={{ opacity: 0 }}
                          className="absolute inset-0 rounded-md bg-foreground/[0.05] dark:bg-foreground/[0.08] z-0"
                          transition={{ duration: 0.14 }}
                        />
                      )}
                    </AnimatePresence>

                    {/* Tab Label */}
                    <span
                      className={cn(
                        "relative z-10 transition-colors duration-150 flex items-center gap-1.5",
                        isActive ? "text-foreground font-semibold" : "text-muted-foreground hover:text-foreground font-medium"
                      )}
                    >
                      {tab.isAi && (
                        <ElesiumLogo 
                          size={13} 
                          className="inline-block shrink-0" 
                        />
                      )}
                      <span>
                        <span className="hidden sm:inline">{tab.prefix}</span>
                        {tab.label}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Tab 1: Activity Topography — Matched Card Headers, Single-Border Clean Empty States */}
          {intelligenceTab === 'topography' && (
            <div id="intelligence-panel-topography" role="tabpanel" aria-labelledby="intelligence-tab-topography" className="grid grid-cols-1 lg:grid-cols-2 gap-4 pt-1">
              {/* 12-Month Consistency Heatmap */}
              <div className="space-y-3 p-4 rounded-xl bg-muted/20 border border-border/70 flex flex-col">
                <div className="flex items-center justify-between min-h-[28px] gap-2">
                  <div>
                    <span className="text-xs font-semibold text-foreground">
                      12-Month Consistency
                    </span>
                  </div>
                  <div 
                    onMouseLeave={() => setHoveredHeatmapFilter(null)}
                    className="relative flex bg-muted/60 p-0.5 rounded-lg border border-border text-[11px]"
                  >
                    {[
                      { id: 'all', label: 'All' },
                      { id: 'connections', label: 'Conn' },
                      { id: 'messages', label: 'Msg' },
                    ].map((filter) => {
                      const isActive = heatmapFilter === filter.id;
                      const isHovered = hoveredHeatmapFilter === filter.id;

                      return (
                        <button
                          key={filter.id}
                          type="button"
                          onClick={() => setHeatmapFilter(filter.id as any)}
                          onMouseEnter={() => setHoveredHeatmapFilter(filter.id)}
                          className="relative px-2 py-0.5 rounded-md transition-colors cursor-pointer select-none focus-visible:outline-none"
                        >
                          {isActive && (
                            <motion.span
                              layoutId={prefersReducedMotion ? undefined : "heatmap-filter-active-pill"}
                              className="absolute inset-0 rounded-md bg-card border border-border/80 shadow-2xs z-0"
                              transition={{ duration: prefersReducedMotion ? 0 : 0.16 }}
                            />
                          )}

                          <AnimatePresence>
                            {!isActive && isHovered && !prefersReducedMotion && (
                              <motion.span
                                layoutId="heatmap-filter-hover-pill"
                                initial={false}
                                animate={{ opacity: 1 }}
                                exit={{ opacity: 0 }}
                                className="absolute inset-0 rounded-md bg-foreground/[0.05] dark:bg-foreground/[0.08] z-0"
                                transition={{ duration: 0.14 }}
                              />
                            )}
                          </AnimatePresence>

                          <span className={cn(
                            "relative z-10",
                            isActive ? "text-foreground font-semibold" : "text-muted-foreground hover:text-foreground font-medium"
                          )}>
                            {filter.label}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
                <DataSectionWrapper
                  data={heatmapData}
                  emptyIcon={Calendar}
                  emptyLabel="No yearly activity recorded yet"
                  emptySubtext="Daily send volume over the trailing 12 months will render here."
                  isLoading={isLoading}
                  skeletonHeightClass="h-[130px]"
                >
                  <div className="flex gap-1 overflow-x-auto pb-2 scrollbar-hide">
                    <div className="grid grid-rows-7 grid-flow-col gap-1 w-max">
                      {heatmapData?.map((val: any, i: number) => {
                        let displayVal = 0;
                        if (typeof val === 'number') displayVal = val;
                        else {
                          if (heatmapFilter === 'connections') displayVal = val.connections ?? 0;
                          else if (heatmapFilter === 'messages') displayVal = val.messages ?? 0;
                          else displayVal = val.count ?? 0;
                        }
                        const colorClass = getHeatmapColorClass(displayVal, maxHeatmapActions);
                        return (
                          <div key={i} className={`w-3 h-3 rounded-[2px] ${colorClass} hover:ring-1 hover:ring-primary`} title={`${displayVal} actions`} />
                        )
                      })}
                    </div>
                  </div>
                </DataSectionWrapper>
              </div>

              {/* 24/7 Time of Day Heatmap */}
              <div className="space-y-3 p-4 rounded-xl bg-muted/20 border border-border/70 flex flex-col">
                <div className="flex items-center justify-between min-h-[28px] gap-2">
                  <span className="text-xs font-semibold text-foreground">
                    High-Conversion Hours (24/7)
                  </span>
                  <span className="text-[11px] text-muted-foreground">Local window</span>
                </div>
                <DataSectionWrapper
                  data={timeOfDayData}
                  emptyIcon={Clock}
                  emptyLabel="No hourly reply distribution yet"
                  emptySubtext="Outreach replies by day and hour will populate once sequences run."
                  isLoading={isLoading}
                  skeletonHeightClass="h-[130px]"
                >
                  <div className="flex gap-2">
                    <div className="flex flex-col justify-between text-[11px] text-muted-foreground uppercase font-semibold h-[110px] py-1">
                      <span>Mon</span><span>Wed</span><span>Fri</span><span>Sun</span>
                    </div>
                    <div className="flex-1">
                      <div className="grid grid-rows-7 grid-flow-col gap-1 h-[110px]">
                        {timeOfDayData?.map((d: any, i: number) => {
                          const colorClass = getHeatmapColorClass(d.rate, 100);
                          return (
                            <div 
                              key={i} 
                              className={`w-full h-full rounded-[2px] ${colorClass} hover:ring-1 hover:ring-primary`}
                              title={`${d.day} at ${d.hour}:00 - ${d.count || Math.round(d.rate)} actions`}
                            />
                          )
                        })}
                      </div>
                      <div className="flex justify-between text-[11px] text-muted-foreground mt-2 font-semibold">
                        <span>12AM</span><span>6AM</span><span>12PM</span><span>6PM</span><span>11PM</span>
                      </div>
                    </div>
                  </div>
                </DataSectionWrapper>
              </div>
            </div>
          )}

          {/* Tab 2: AI Health Radar */}
          {intelligenceTab === 'radar' && (
            <div id="intelligence-panel-radar" role="tabpanel" aria-labelledby="intelligence-tab-radar" className="space-y-3 pt-1">
              <div className="flex items-center gap-1.5 px-1">
                <ElesiumLogo size={15} className="shrink-0" />
                <span className="text-xs font-semibold text-foreground">Multi-Vector Health &amp; Yield Radar</span>
              </div>
              {isLoading ? (
                <div className="min-h-[260px] flex items-center justify-center gap-2 text-xs text-muted-foreground">
                  <Loader2 size={14} className="animate-spin" /> Loading health radar...
                </div>
              ) : radarChartData.length > 0 ? (
                <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-center">
                  <div className="lg:col-span-7 min-h-[260px]">
                    <ResponsiveContainer width="100%" height={260}>
                      <RadarChart cx="50%" cy="50%" outerRadius="72%" data={radarChartData}>
                        <PolarGrid stroke="currentColor" className="text-border" strokeDasharray="3 3" />
                        <PolarAngleAxis dataKey="subject" tick={{ fill: "currentColor", fontSize: 11, fontWeight: 500 }} />
                        <PolarRadiusAxis angle={30} domain={[0, 100]} tick={false} axisLine={false} />
                        <Radar name="Metrics" dataKey="value" stroke={primaryColor} fill={primaryColor} fillOpacity={0.22} />
                        <Tooltip contentStyle={{ backgroundColor: 'var(--card)', border: '1px solid var(--border)', borderRadius: '8px' }} />
                      </RadarChart>
                    </ResponsiveContainer>
                  </div>
                  <div className="lg:col-span-5 grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-2 gap-2.5">
                    {radarChartData.map((item) => (
                      <div key={item.subject} className="rounded-lg border border-border bg-muted/20 p-3 space-y-1.5">
                        <div className="text-[11px] text-muted-foreground truncate">{item.subject}</div>
                        <div className="text-base font-semibold tabular-nums text-foreground">
                          {Math.round(item.value)}%
                        </div>
                        <div className="w-full h-1 bg-muted rounded-full overflow-hidden">
                          <div
                            className={cn(
                              "h-full rounded-full",
                              item.subject.toLowerCase().includes("bounce") ? "bg-destructive" : "bg-primary"
                            )}
                            style={{ width: `${Math.min(100, Math.max(0, item.value))}%` }}
                          />
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="min-h-[220px] flex flex-col items-center justify-center text-center text-xs text-muted-foreground">
                  <p className="font-medium text-foreground">No radar vectors computed yet</p>
                  <p className="text-[11px] text-muted-foreground mt-0.5">Enrollment and reply activity will populate health ratios here.</p>
                </div>
              )}
            </div>
          )}

          {/* Tab 3: Live Telemetry Stream */}
          {intelligenceTab === 'stream' && (
            <div id="intelligence-panel-stream" role="tabpanel" aria-labelledby="intelligence-tab-stream" className="max-h-[300px] overflow-y-auto custom-scrollbar space-y-2 pr-1">
              {liveFeedError ? (
                <div className="p-3 rounded-lg border border-destructive/20 bg-destructive/10 text-xs text-destructive flex items-center gap-2">
                  <AlertTriangle size={14} className="shrink-0" />
                  <span>Live telemetry feed is temporarily degraded. Please retry in a moment.</span>
                </div>
              ) : isLoading ? (
                <div className="flex items-center justify-center py-8 text-xs text-muted-foreground gap-2">
                  <Loader2 size={14} className="animate-spin" /> Loading live stream...
                </div>
              ) : (
                <>
                  {mergedFeed.map((item: any) => {
                    const isError = item.type === 'error';
                    return (
                      <div
                        key={item.id || `${item.time}-${item.text}`}
                        className={`flex items-center justify-between text-xs p-2.5 rounded-lg border ${
                          isError ? 'bg-destructive/10 border-destructive/20 text-destructive' : 'bg-muted/30 border-border text-foreground'
                        }`}
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <div className={`w-2 h-2 rounded-full shrink-0 ${isError ? 'bg-destructive' : 'bg-primary'}`} />
                          <span className="truncate">{item.text}</span>
                        </div>
                        <span className="text-[11px] text-muted-foreground whitespace-nowrap ml-4 tabular-nums">{timeAgo(item.time)}</span>
                      </div>
                    )
                  })}
                  {mergedFeed.length === 0 && (
                    <div className="flex flex-col items-center justify-center text-center py-10 text-xs text-muted-foreground">
                      <Activity size={16} className="mb-2 opacity-60" />
                      <p className="font-medium text-foreground">No recent outreach events</p>
                      <p className="text-[11px] text-muted-foreground mt-0.5">Live actions and sender health events will stream here automatically.</p>
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </div>



        {/* Drill-down Slide Panel */}
        <AnimatePresence>
          {selectedFunnelStep && (
            <motion.div 
              initial={{ opacity: 0 }} 
              animate={{ opacity: 1 }} 
              exit={{ opacity: 0 }}
              transition={{ duration: prefersReducedMotion ? 0 : 0.16 }}
              className="fixed inset-0 z-50 flex justify-end bg-background/80 backdrop-blur-xs"
              onClick={() => {
                setSelectedFunnelStep(null);
                setFunnelSearch("");
              }}
            >
              <motion.div 
                ref={drawerRef}
                role="dialog"
                aria-modal="true"
                aria-label={`${selectedFunnelStep} stage leads`}
                initial={prefersReducedMotion ? { opacity: 1 } : { x: '100%', opacity: 0.5 }} 
                animate={{ x: 0, opacity: 1 }} 
                exit={prefersReducedMotion ? { opacity: 0 } : { x: '100%', opacity: 0.5 }}
                transition={{ duration: prefersReducedMotion ? 0 : 0.22, ease: [0.16, 1, 0.3, 1] }}
                className="w-full max-w-lg h-full bg-card border-l border-border shadow-2xl flex flex-col"
                onClick={e => e.stopPropagation()}
              >
                {/* Drawer Header */}
                <div className="p-5 border-b border-border bg-muted/30 space-y-2">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <span className="w-2.5 h-2.5 rounded-full bg-primary" />
                      <h2 className="text-lg font-bold text-foreground">
                        {selectedFunnelStep} Stage Leads
                      </h2>
                      <span className="text-xs px-2 py-0.5 rounded-full bg-primary/10 text-primary font-mono font-bold">
                        {funnelLeads.length}
                      </span>
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={handleExportFunnelCsv}
                        disabled={!isFunnelCsvLocked && funnelLeads.length === 0}
                        className={`px-2.5 py-1.5 rounded-md border text-xs font-semibold flex items-center gap-1.5 transition-colors disabled:opacity-40 cursor-pointer shadow-xs ${
                          isFunnelCsvLocked
                            ? 'bg-amber-500/10 hover:bg-amber-500/18 border-amber-500/25 text-amber-700 dark:text-amber-400'
                            : 'bg-card hover:bg-muted border-border text-foreground'
                        }`}
                        title={isFunnelCsvLocked ? "Funnel CSV Export requires Growth Pro or Enterprise" : "Export this stage's leads to CSV"}
                      >
                        {isFunnelCsvLocked ? <Lock size={12} className="shrink-0" /> : <Download size={13} className="text-primary" />}
                        <span>Export CSV</span>
                        {isFunnelCsvLocked && <span className="text-[10px] font-bold uppercase px-1 rounded bg-amber-500/20">PRO</span>}
                      </button>
                      <button 
                        type="button"
                        onClick={() => {
                          setSelectedFunnelStep(null);
                          setFunnelSearch("");
                        }} 
                        className="p-1.5 bg-card border border-border rounded-md text-muted-foreground hover:text-foreground hover:bg-muted transition-colors shadow-xs cursor-pointer flex items-center gap-1.5"
                        title="Close drawer (Esc)"
                      >
                        <kbd className="hidden sm:inline-block text-[11px] font-mono px-1 py-0.2 rounded bg-muted border border-border text-muted-foreground">Esc</kbd>
                        <X size={15} />
                      </button>
                    </div>
                  </div>

                  <p className="text-xs text-muted-foreground leading-relaxed">
                    {STAGE_DESCRIPTIONS[selectedFunnelStep] || "Showing leads currently recorded at this stage in your active funnel."}
                  </p>
                </div>

                {/* In-Drawer Search Bar */}
                <div className="p-3 border-b border-border bg-background/60 flex items-center gap-2">
                  <div className="relative flex-1">
                    <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
                    <input
                      type="text"
                      value={funnelSearch}
                      onChange={(e) => setFunnelSearch(e.target.value)}
                      placeholder="Search leads by name, title, company..."
                      className="w-full bg-card border border-border rounded-lg pl-8 pr-3 py-1.5 text-xs text-foreground placeholder:text-muted-foreground/60 focus:outline-none focus:border-primary/50"
                    />
                    {funnelSearch && (
                      <button
                        type="button"
                        onClick={() => setFunnelSearch("")}
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground text-xs cursor-pointer"
                      >
                        <X size={12} />
                      </button>
                    )}
                  </div>
                  <span className="text-[11px] text-muted-foreground whitespace-nowrap px-1">
                    {filteredFunnelLeads.length} of {funnelLeads.length}
                  </span>
                </div>
                
                {/* Leads Scroll Area */}
                <div className="flex-1 overflow-y-auto custom-scrollbar p-4 space-y-3">
                  {isFunnelLoading ? (
                    Array.from({ length: 5 }).map((_, i) => (
                      <div key={i} className="p-3.5 rounded-lg border border-border bg-background/50 flex items-center gap-3 motion-safe:animate-pulse">
                        <div className="w-9 h-9 rounded-full bg-muted flex-shrink-0" />
                        <div className="space-y-1.5 flex-1">
                          <div className="h-3.5 bg-muted rounded w-1/3" />
                          <div className="h-3 bg-muted rounded w-1/2" />
                        </div>
                      </div>
                    ))
                  ) : funnelError ? (
                    <div className="p-4 rounded-lg bg-destructive/10 border border-destructive/20 text-center space-y-2">
                      <div className="text-xs text-destructive font-semibold flex items-center justify-center gap-1.5">
                        <AlertTriangle size={14} /> Failed to load leads for {selectedFunnelStep}
                      </div>
                      <p className="text-[11px] text-muted-foreground">{funnelError}</p>
                      <button
                        type="button"
                        onClick={() => setFunnelFetchTrigger(t => t + 1)}
                        className="px-3 py-1 bg-destructive/20 text-destructive text-xs font-bold rounded-md hover:bg-destructive/30 transition-colors inline-flex items-center gap-1 cursor-pointer"
                      >
                        <RefreshCw size={12} /> Retry Fetch
                      </button>
                    </div>
                  ) : filteredFunnelLeads.length > 0 ? (
                    filteredFunnelLeads.map((lead, i) => (
                      <div 
                        key={lead.id || i} 
                        className="p-3.5 rounded-lg border border-border bg-card hover:border-primary/40 hover:bg-muted/30 transition-colors flex items-center justify-between group shadow-xs"
                      >
                        <div className="flex items-center gap-3 min-w-0 flex-1">
                          <div className="w-9 h-9 rounded-full bg-primary/10 text-primary border border-primary/20 flex items-center justify-center font-bold text-xs shrink-0">
                            {(lead.name || "?").charAt(0).toUpperCase()}
                          </div>
                          <div className="min-w-0 flex-1">
                            <p className="text-xs font-bold text-foreground group-hover:text-primary transition-colors truncate">
                              {lead.name}
                            </p>
                            <p className="text-[11px] text-muted-foreground truncate">
                              {lead.title}{lead.title && lead.company ? ' · ' : ''}{lead.company}
                              {lead.email ? ` · ${lead.email}` : ''}
                            </p>
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5 shrink-0 opacity-85 group-hover:opacity-100 transition-opacity">
                          {lead.linkedin_url && (
                            <a
                              href={getSafeDomainUrl(lead.linkedin_url, '#')}
                              target="_blank"
                              rel="noopener noreferrer"
                              aria-label={`Open LinkedIn profile for ${lead.name}`}
                              className="size-8 rounded-lg bg-blue-500/10 hover:bg-blue-500/20 text-blue-600 dark:text-blue-400 cursor-pointer flex items-center justify-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
                              title="Open LinkedIn Profile"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <ExternalLink size={13} />
                            </a>
                          )}
                          <button
                            type="button"
                            aria-label={`Copy ID for ${lead.name}`}
                            onClick={() => {
                              navigator.clipboard.writeText(lead.id || '');
                              setCopiedLeadId(lead.id);
                              toast.success(`Copied ID for ${lead.name}`);
                              setTimeout(() => setCopiedLeadId(null), 2000);
                            }}
                            className="size-8 rounded-lg bg-muted/70 hover:bg-muted text-muted-foreground hover:text-foreground cursor-pointer flex items-center justify-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
                            title="Copy Lead ID"
                          >
                            {copiedLeadId === lead.id ? <Check size={13} className="text-emerald-600 dark:text-emerald-400" /> : <Copy size={13} />}
                          </button>
                          <button
                            type="button"
                            aria-label="View in Leads Hub"
                            onClick={() => {
                              navigate('/elein/leads');
                            }}
                            className="size-8 rounded-lg bg-primary/10 hover:bg-primary/20 text-primary cursor-pointer flex items-center justify-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
                            title="View in Leads Hub"
                          >
                            <Users size={13} />
                          </button>
                        </div>
                      </div>
                    ))
                  ) : funnelSearch ? (
                    <div className="text-center py-12 text-xs text-muted-foreground space-y-1">
                      <p>No leads in this stage matched "{funnelSearch}"</p>
                      <button
                        type="button"
                        onClick={() => setFunnelSearch("")}
                        className="text-primary hover:underline font-semibold cursor-pointer"
                      >
                        Clear search
                      </button>
                    </div>
                  ) : (
                    <div className="flex flex-col items-center justify-center text-center py-16 text-muted-foreground text-xs space-y-2">
                      <Users size={28} className="opacity-40" />
                      <p className="font-semibold text-foreground">No leads found in {selectedFunnelStep}</p>
                      <p className="text-[11px] max-w-xs">
                        Leads will appear here dynamically as sequences execute and transitions occur.
                      </p>
                    </div>
                  )}
                </div>
              </motion.div>
            </motion.div>
          )}


        </AnimatePresence>

      </div>
    </>
  )
}

export { formatKpiValue }
