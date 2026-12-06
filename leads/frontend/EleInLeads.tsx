import { useState, useEffect, useRef, useMemo, Suspense, lazy } from "react"
import { useSearchParams } from "react-router-dom"
import { motion, AnimatePresence, useReducedMotion } from "motion/react"
import useSWR from "swr"
import { Database, Users, AlertTriangle, ArrowRight, Zap, Radio, Flame, Brain, Mic, Sliders, Building2, Repeat, Target, Calendar, Workflow, Link2, Rocket, Sparkles, ChevronDown, Plus } from "lucide-react"
import { toast } from "sonner"
import { usePaywall } from "@/contexts/PaywallContext"

import { supabase } from "@/lib/supabase"
import { fetcher } from "@/lib/apiClient"
import { isPaidWorkspaceTier } from "@/lib/tierUtils"
import { ElesiumLogo } from "@/components/ElesiumLogo"
import { leadKeys } from "@/components/leads/leadKeys"

import type { LeadList } from "@/components/leads/leads.types"
import { LeadFilters } from "@/components/leads/LeadFilters"
import { LeadTable } from "@/components/leads/LeadTable"
import { ImportLeadsModal } from "@/components/leads/ImportLeadsModal"
import { ListLeadsDrawer } from "@/components/leads/ListLeadsDrawer"
import { DeleteConfirmationModal } from "@/components/leads/DeleteConfirmationModal"
import { SocialSignalRadarView } from "@/components/leads/SocialSignalRadarView"
import { EnrollListInCampaignModal } from "@/components/leads/EnrollListInCampaignModal"
const PreWarmStudioModal = lazy(() => import("@/components/campaigns/PreWarmStudioModal").then((m) => ({ default: m.PreWarmStudioModal })))
const BanditOptimizerStudioModal = lazy(() => import("@/components/campaigns/BanditOptimizerStudioModal").then((m) => ({ default: m.BanditOptimizerStudioModal })))
const EventMultimodalStudioModal = lazy(() => import("@/components/campaigns/EventMultimodalStudioModal").then((m) => ({ default: m.EventMultimodalStudioModal })))
const DynamicSegmentationStudioModal = lazy(() => import("@/components/leads/DynamicSegmentationStudioModal").then((m) => ({ default: m.DynamicSegmentationStudioModal })))
const AbmMultithreadStudioModal = lazy(() => import("@/components/campaigns/AbmMultithreadStudioModal").then((m) => ({ default: m.AbmMultithreadStudioModal })))
const BoomerangRevivalStudioModal = lazy(() => import("@/components/campaigns/BoomerangRevivalStudioModal").then((m) => ({ default: m.BoomerangRevivalStudioModal })))
const OmnichannelRetargetingStudioModal = lazy(() => import("@/components/campaigns/OmnichannelRetargetingStudioModal").then((m) => ({ default: m.OmnichannelRetargetingStudioModal })))
const DisplacementStudioModal = lazy(() => import("@/components/campaigns/DisplacementStudioModal").then((m) => ({ default: m.DisplacementStudioModal })))
const CalendarConciergeStudioModal = lazy(() => import("@/components/campaigns/CalendarConciergeStudioModal").then((m) => ({ default: m.CalendarConciergeStudioModal })))
const WaterfallEnrichmentStudioModal = lazy(() => import("@/components/campaigns/WaterfallEnrichmentStudioModal").then((m) => ({ default: m.WaterfallEnrichmentStudioModal })))
const WarmupStudioModal = lazy(() => import("@/components/campaigns/WarmupStudioModal").then((m) => ({ default: m.WarmupStudioModal })))
const CrmAttributionStudioModal = lazy(() => import("@/components/campaigns/CrmAttributionStudioModal").then((m) => ({ default: m.CrmAttributionStudioModal })))
const AdvocacyPodStudioModal = lazy(() => import("@/components/campaigns/AdvocacyPodStudioModal").then((m) => ({ default: m.AdvocacyPodStudioModal })))
import { useWorkspace } from "@/contexts/WorkspaceContext"

const STUDIOS = [
  {
    category: "Outreach & Signals",
    items: [
      { id: "prewarm", label: "Pre-Warm & Omnichannel", desc: "Multi-touch pre-warming & cadence setup", icon: Zap, iconColor: "text-amber-600 dark:text-amber-400" },
      { id: "segmentation", label: "Smart Segmentation", desc: "Dynamic rules & auto-enrollment triggers", icon: Sliders, iconColor: "text-primary" },
      { id: "abm", label: "ABM Multithreading", desc: "Map buying committees & multiple stakeholders", icon: Building2, iconColor: "text-amber-600 dark:text-amber-400" },
      { id: "displacement", label: "Displacement Radar", desc: "Target competitor contracts & renewals", icon: Target, iconColor: "text-sky-600 dark:text-sky-400" },
    ]
  },
  {
    category: "Optimization & AI",
    items: [
      { id: "bandit", label: "Bandit & Trigger Studio", desc: "Multi-armed bandit variant optimization", icon: Brain, iconColor: "text-blue-600 dark:text-blue-400" },
      { id: "events", label: "Event & Voice Studio", desc: "Multimodal audio drops & event signals", icon: Mic, iconColor: "text-sky-600 dark:text-sky-400" },
      { id: "waterfall", label: "Waterfall Enrichment", desc: "Multi-provider contact verification cascade", icon: Workflow, iconColor: "text-cyan-600 dark:text-cyan-400" },
      { id: "boomerang", label: "Boomerang & Revival", desc: "Automated recycling of dormant pipeline", icon: Repeat, iconColor: "text-emerald-600 dark:text-emerald-400" },
    ]
  },
  {
    category: "Infrastructure & CRM",
    items: [
      { id: "warmup", label: "Email Warmup & DNS", desc: "Deliverability pools & DNS verification", icon: Flame, iconColor: "text-amber-600 dark:text-amber-400" },
      { id: "crm", label: "CRM Sync & Attribution", desc: "Bidirectional sync with HubSpot & Salesforce", icon: Link2, iconColor: "text-cyan-600 dark:text-cyan-400" },
      { id: "calendar", label: "Calendar Concierge", desc: "High-conversion scheduling links", icon: Calendar, iconColor: "text-emerald-600 dark:text-emerald-400" },
      { id: "advocacy", label: "Advocacy Pods", desc: "Internal team engagement orchestration", icon: Rocket, iconColor: "text-blue-600 dark:text-blue-400" },
    ]
  }
]

export function EleInLeads() {
  const { activeWorkspaceId } = useWorkspace()
  const [searchParams, setSearchParams] = useSearchParams()
  const prefersReducedMotion = useReducedMotion()

  // Layer 0 & Layer 2: Synchronize Navigation & Tab State from URL Search Params
  const urlTab = searchParams.get("tab")
  const [primaryTab, setPrimaryTab] = useState<"lists" | "radar">(urlTab === "radar" ? "radar" : "lists")
  const [activeStudio, setActiveStudio] = useState<string | null>(searchParams.get("studio") || null)
  const [segmentationListId, setSegmentationListId] = useState<string | undefined>(searchParams.get("segmentListId") || undefined)
  const [isStudiosOpen, setIsStudiosOpen] = useState(false)
  const studiosMenuRef = useRef<HTMLDivElement>(null)

  const [search, setSearch] = useState(searchParams.get("search") || "")
  const [listTypeFilter, setListTypeFilter] = useState(searchParams.get("type") || "all")
  const [campaignFilter, setCampaignFilter] = useState(searchParams.get("campaign") || "all")
  const [showModal, setShowModal] = useState(false)
  const [retryList, setRetryList] = useState<LeadList | null>(null)
  const [selectedList, setSelectedList] = useState<LeadList | null>(null)
  const [listToDelete, setListToDelete] = useState<LeadList | null>(null)
  const [enrollListTarget, setEnrollListTarget] = useState<LeadList | null>(null)

  const prevListsRef = useRef<Map<string, LeadList>>(new Map())
  const errorShownRef = useRef<Set<string>>(new Set())

  // Paranoia Layer 1 & 2: Flush drawer and selection states on workspace transition
  const prevWorkspaceRef = useRef<string | null>(activeWorkspaceId)
  useEffect(() => {
    if (prevWorkspaceRef.current !== activeWorkspaceId) {
      prevWorkspaceRef.current = activeWorkspaceId
      setSelectedList(null)
      setListToDelete(null)
      setEnrollListTarget(null)
      setRetryList(null)
      setActiveStudio(null)
      setSegmentationListId(undefined)
      setSearch("")
      setListTypeFilter("all")
      setCampaignFilter("all")
      prevListsRef.current.clear()
      errorShownRef.current.clear()
    }
  }, [activeWorkspaceId])
  
  // Paranoia Layer 1: Scope SWR cache via canonical leadKeys
  const listsKey = leadKeys.lists(activeWorkspaceId)
  const { data: lists, error, isLoading, mutate } = useSWR<LeadList[]>(
    listsKey, 
    fetcher,
    {
      refreshInterval: (latestData?: LeadList[]) =>
        Array.isArray(latestData) &&
        latestData.some((l: any) => l?.row_count === -1 || l?.status === 'importing' || l?.status === 'processing')
          ? 3000
          : 0
    }
  )
  const { openPaywall } = usePaywall()
  const billingKey = leadKeys.billing(activeWorkspaceId)
  const { data: billingData } = useSWR<{ tier?: string; tier_limits?: any }>(billingKey, fetcher)
  const isBillingResolved = Boolean(billingData)
  const tier = billingData?.tier || 'FREE'
  const isPro = isBillingResolved && isPaidWorkspaceTier(tier)
  const radarKey = isPro ? leadKeys.radarFeed(activeWorkspaceId) : null
  const { data: radarData } = useSWR<{ feed?: any[]; total_items?: number }>(radarKey, fetcher)
  
  const safeLists = Array.isArray(lists) ? lists : []
  const hotCount = useMemo(() => {
    return (radarData?.feed || []).filter((f: any) => f.lead?.social_intent_tier === 'HOT').length
  }, [radarData])

  // Paranoia Layer 1 & 2: Restore selectedList once from URL on initial mount
  const urlListId = searchParams.get("listId")
  const hasRestoredUrlListRef = useRef(false)
  useEffect(() => {
    if (hasRestoredUrlListRef.current) return
    if (urlListId && !selectedList && safeLists.length > 0) {
      hasRestoredUrlListRef.current = true
      const match = safeLists.find(l => l.id === urlListId)
      if (match) {
        setSelectedList(match)
      }
    } else if (!urlListId && safeLists.length > 0) {
      hasRestoredUrlListRef.current = true
    }
  }, [urlListId, safeLists, selectedList])

  // Paranoia Layer 2: Bi-directional sync of view state to URL query parameters
  useEffect(() => {
    const nextParams = new URLSearchParams()
    if (primaryTab === "radar") nextParams.set("tab", "radar")
    if (activeStudio) nextParams.set("studio", activeStudio)
    if (segmentationListId) nextParams.set("segmentListId", segmentationListId)
    if (search.trim()) nextParams.set("search", search.trim())
    if (listTypeFilter !== "all") nextParams.set("type", listTypeFilter)
    if (campaignFilter !== "all") nextParams.set("campaign", campaignFilter)
    if (selectedList?.id) nextParams.set("listId", selectedList.id)

    const cur = searchParams.toString()
    const nxt = nextParams.toString()
    if (cur !== nxt) {
      setSearchParams(nextParams, { replace: true })
    }
  }, [primaryTab, activeStudio, segmentationListId, search, listTypeFilter, campaignFilter, selectedList?.id])

  useEffect(() => {
    if (!safeLists || safeLists.length === 0) return

    safeLists.forEach(list => {
      const prev = prevListsRef.current.get(list.id)
      
      const rawStatus = String((list as any).status || '').toLowerCase();
      const prevWasImporting = prev?.row_count === -1 || (prev as any)?.status === 'importing' || (prev as any)?.status === 'processing';
      const isNowError = list.row_count === -2 || ['error', 'failed', 'session_expired', 'throttled', 'daily_limit'].includes(rawStatus);
      const isNowCompleted = !isNowError && list.row_count >= 0 && (rawStatus === 'completed' || rawStatus.startsWith('completed'));

      if (prev && prevWasImporting && isNowError) {
        if (!errorShownRef.current.has(list.id)) {
          toast.error(`Import failed for "${list.name}". Please check the file formatting and try again.`, { duration: 8000 })
          errorShownRef.current.add(list.id)
        }
      } else if (prev && prevWasImporting && isNowCompleted) {
        toast.success(`"${list.name}" imported with ${list.row_count.toLocaleString()} leads!`, { duration: 5000 })
      }
      
      prevListsRef.current.set(list.id, list)
    })
  }, [safeLists])

  useEffect(() => {
    const channel = supabase
      .channel(`schema-db-changes-${activeWorkspaceId || 'global'}`)
      .on('postgres_changes', { 
        event: 'INSERT', 
        schema: 'public', 
        table: 'lead_lists',
        filter: activeWorkspaceId ? `workspace_id=eq.${activeWorkspaceId}` : undefined
      }, (payload) => {
        mutate(current => {
          if (!current) return [payload.new as LeadList]
          if (current.some(l => l.id === payload.new.id)) return current
          return [payload.new as LeadList, ...current]
        }, false)
      })
      .on('postgres_changes', { 
        event: 'UPDATE', 
        schema: 'public', 
        table: 'lead_lists',
        filter: activeWorkspaceId ? `workspace_id=eq.${activeWorkspaceId}` : undefined
      }, (payload) => {
        mutate(current => {
          if (!current) return current
          return current.map(l => l.id === payload.new.id ? { ...l, ...payload.new } : l)
        }, false)
      })
      .on('postgres_changes', { 
        event: 'DELETE', 
        schema: 'public', 
        table: 'lead_lists',
        filter: activeWorkspaceId ? `workspace_id=eq.${activeWorkspaceId}` : undefined
      }, (payload) => {
        mutate(current => {
          if (!current) return current
          return current.filter(l => l.id !== payload.old.id)
        }, false)
      })
      .subscribe()
      
    return () => {
      supabase.removeChannel(channel)
    }
  }, [mutate, activeWorkspaceId])

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (studiosMenuRef.current && !studiosMenuRef.current.contains(event.target as Node)) {
        setIsStudiosOpen(false)
      }
    }
    if (isStudiosOpen) {
      document.addEventListener("mousedown", handleClickOutside)
      return () => document.removeEventListener("mousedown", handleClickOutside)
    }
  }, [isStudiosOpen])

  const filtered = safeLists.filter(l => {
    const q = search.trim().toLowerCase()
    const rawTags = (l as any).metadata?.tags
    const tagsStr = Array.isArray(rawTags) ? rawTags.join(" ") : String(rawTags || "")
    const matchesSearch =
      !q ||
      l.name.toLowerCase().includes(q) ||
      (l.type || "").toLowerCase().includes(q) ||
      tagsStr.toLowerCase().includes(q)
    const matchesType = listTypeFilter === "all" || l.type === listTypeFilter
    let matchesCampaign = true;
    if (campaignFilter !== "all") {
      if (campaignFilter === "unassigned") matchesCampaign = !l.campaign;
      else if (campaignFilter === "assigned") matchesCampaign = !!l.campaign;
    }
    return matchesSearch && matchesType && matchesCampaign
  })

  const totalLists = safeLists.length;
  const totalLeads = safeLists.reduce((acc, l) => acc + (l.row_count > 0 ? l.row_count : 0), 0);
  const importingCount = safeLists.filter(l => (l as any).status === 'importing' || l.row_count === -1).length;

  const typeCounts = useMemo(() => {
    const counts = { all: safeLists.length, csv: 0, sales_nav: 0, search: 0, linkedin_url: 0, dynamic: 0, hubspot: 0 }
    safeLists.forEach(l => {
      if (l.type && (counts as any)[l.type] !== undefined) {
        (counts as any)[l.type]++
      }
    })
    return counts
  }, [safeLists])

  const campaignCounts = useMemo(() => {
    let assigned = 0
    let unassigned = 0
    safeLists.forEach(l => {
      if (l.campaign) assigned++
      else unassigned++
    })
    return { all: safeLists.length, assigned, unassigned }
  }, [safeLists])

  const totalFilteredLeads = useMemo(() => {
    return filtered.reduce((acc, l) => acc + (l.row_count > 0 ? l.row_count : 0), 0)
  }, [filtered])

  const failedLists = useMemo(() => {
    return safeLists.filter(l => (l as any).status === 'error' || (l as any).status === 'failed' || l.row_count === -2)
  }, [safeLists])

  const handleRetryList = (list: LeadList) => {
    setRetryList(list)
    if (list.type === 'csv') {
      toast.info(`Opening import modal to re-upload "${list.name}".`)
    } else {
      toast.info(`Opening setup to re-run import for "${list.name}".`)
    }
    setShowModal(true)
  }

  return (
    <div className="w-full min-w-0 min-h-[100dvh] bg-background text-foreground px-4 sm:px-6 lg:px-8 py-6 sm:py-8 max-w-[1280px] mx-auto font-sans">
      {/* ─── Top Header: Title, Telemetry & Global Actions ─── */}
      <motion.div initial={{ opacity: 0, y: -8 }} animate={{ opacity: 1, y: 0 }} className="mb-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h1 className="text-2xl font-bold tracking-tight text-foreground">
              Leads
            </h1>
            <p className="text-xs text-muted-foreground mt-0.5">
              Manage your lead lists, prospect feeds, and multichannel audience segments.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5 self-start sm:self-auto">
            {/* Live Telemetry Pill */}
            <div className="flex items-center gap-2 px-3 py-2 rounded-xl border border-border/60 bg-card/60 backdrop-blur-sm text-xs text-muted-foreground shadow-2xs">
              <Database size={13} className="text-primary" />
              <span><strong className="text-foreground font-semibold">{totalLists}</strong> {totalLists === 1 ? 'list' : 'lists'}</span>
              <span className="text-border">•</span>
              <Users size={13} className="text-primary" />
              <span><strong className="text-foreground font-semibold">{totalLeads.toLocaleString()}</strong> leads</span>
            </div>

            {importingCount > 0 && (
              <div className="flex items-center gap-1.5 px-2.5 py-2 rounded-xl border border-primary/30 bg-primary/10 text-primary text-xs font-medium motion-safe:animate-pulse shadow-2xs">
                <span className="relative flex h-2 w-2">
                  <span className="motion-safe:animate-ping motion-reduce:hidden absolute inline-flex h-full w-full rounded-full bg-primary opacity-75"></span>
                  <span className="relative inline-flex rounded-full h-2 w-2 bg-primary"></span>
                </span>
                <span>{importingCount} importing</span>
              </div>
            )}

            {/* Growth Studios Dropdown (gated in Lean Mode) */}
            {import.meta.env.VITE_ENABLE_EXPERIMENTAL_STUDIOS === "true" && (
              <div className="relative" ref={studiosMenuRef}>
                <button
                  type="button"
                  onClick={() => setIsStudiosOpen(!isStudiosOpen)}
                  className="flex items-center gap-2 px-3.5 py-2 rounded-xl border border-border/60 bg-card/60 hover:bg-card/90 text-xs font-semibold text-foreground transition-all shadow-2xs cursor-pointer"
                >
                  <Sparkles size={13} className="text-primary" />
                  <span>Growth Studios</span>
                  <ChevronDown size={13} className={`text-muted-foreground transition-transform duration-200 ${isStudiosOpen ? 'rotate-180' : ''}`} />
                </button>

                {isStudiosOpen && (
                  <div className="absolute right-0 top-full mt-2 w-80 sm:w-96 rounded-xl border border-border/80 bg-popover/95 backdrop-blur-xl shadow-xl z-50 p-2.5 animate-in fade-in-0 zoom-in-95 duration-150">
                    <div className="px-2.5 py-2 border-b border-border/40 mb-1 flex items-center justify-between">
                      <div>
                        <h4 className="text-xs font-semibold text-foreground">Lead Intelligence & Growth Studios</h4>
                        <p className="text-[11px] text-muted-foreground">Advanced pipeline orchestration and signal engines</p>
                      </div>
                    </div>

                    <div className="max-h-[380px] overflow-y-auto custom-scrollbar space-y-3 p-1">
                      {STUDIOS.map((group) => (
                        <div key={group.category}>
                          <span className="text-[11px] font-bold uppercase tracking-wider text-muted-foreground/75 px-2 flex items-center gap-1.5 mb-1">
                            {group.category.includes("AI") && <ElesiumLogo size={11} />}
                            {group.category}
                          </span>
                          <div className="space-y-0.5">
                            {group.items.map((item) => {
                              const Icon = item.icon
                              return (
                                <button
                                  key={item.id}
                                  type="button"
                                  onClick={() => {
                                    if (item.id === "segmentation") {
                                      setSegmentationListId(undefined)
                                    }
                                    setActiveStudio(item.id)
                                    setIsStudiosOpen(false)
                                  }}
                                  className="w-full flex items-start gap-2.5 px-2.5 py-2 rounded-xl text-left hover:bg-muted/50 transition-colors cursor-pointer group focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                                >
                                  <div className="p-1.5 rounded-lg bg-background border border-border/50 shrink-0 mt-0.5">
                                    <Icon size={13} className={item.iconColor} />
                                  </div>
                                  <div className="min-w-0 flex-1">
                                    <div className="text-xs font-medium text-foreground group-hover:text-primary transition-colors">
                                      {item.label}
                                    </div>
                                    <div className="text-[11px] text-muted-foreground leading-snug truncate">
                                      {item.desc}
                                    </div>
                                  </div>
                                </button>
                              )
                            })}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Primary Action: Add Leads */}
            <button
              type="button"
              onClick={() => setShowModal(true)}
              className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-primary hover:bg-primary/90 text-primary-foreground text-xs font-semibold transition-all shadow-xs cursor-pointer shrink-0"
            >
              <Plus size={14} strokeWidth={2.5} />
              <span>Add leads</span>
            </button>
          </div>
        </div>
      </motion.div>

      {/* ─── Navigation Tabs: Lists vs Social Signal Radar ─── */}
      <div className="flex items-center justify-between gap-3 mb-6">
        <div role="tablist" aria-label="Leads views" className="flex items-center gap-1.5 p-1 rounded-xl bg-muted/50 border border-border/60">
          <button
            type="button"
            role="tab"
            aria-selected={primaryTab === "lists"}
            onClick={() => setPrimaryTab("lists")}
            className={`relative min-h-[34px] flex items-center gap-2 px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 ${
              primaryTab === "lists"
                ? "text-foreground"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            {primaryTab === "lists" && (
              <motion.div
                layoutId={prefersReducedMotion ? undefined : "leads-primary-tab"}
                className="absolute inset-0 bg-card rounded-lg shadow-2xs border border-border/60"
                transition={{ duration: prefersReducedMotion ? 0 : 0.2, ease: [0.16, 1, 0.3, 1] }}
              />
            )}
            <span className="relative z-10 flex items-center gap-2">
              <Database size={13} className={primaryTab === "lists" ? "text-primary" : ""} />
              <span>Lead Lists</span>
              <span className="text-[11px] px-1.5 py-0.2 rounded-md bg-muted font-mono text-muted-foreground">
                {totalLists}
              </span>
            </span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={primaryTab === "radar"}
            onClick={() => setPrimaryTab("radar")}
            className={`relative min-h-[34px] flex items-center gap-2 px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 ${
              primaryTab === "radar"
                ? "text-foreground"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            {primaryTab === "radar" && (
              <motion.div
                layoutId={prefersReducedMotion ? undefined : "leads-primary-tab"}
                className="absolute inset-0 bg-card rounded-lg shadow-2xs border border-border/60"
                transition={{ duration: prefersReducedMotion ? 0 : 0.2, ease: [0.16, 1, 0.3, 1] }}
              />
            )}
            <span className="relative z-10 flex items-center gap-2">
              <Radio size={13} className={primaryTab === "radar" ? "text-primary motion-safe:animate-pulse" : ""} />
              <span>Social Signal Radar</span>
              {hotCount > 0 ? (
                <span className="flex items-center gap-1 text-[11px] px-1.5 py-0.2 rounded-md bg-destructive/10 text-destructive border border-destructive/25 font-bold">
                  <Flame size={10} />
                  <span>{hotCount} Hot</span>
                </span>
              ) : (
                <span className="text-[11px] px-1.5 py-0.2 rounded-md bg-primary/10 text-primary font-bold">
                  Intent
                </span>
              )}
            </span>
          </button>
        </div>
      </div>

      {/* Primary Views: Lists vs Social Signal Radar */}
      {primaryTab === "radar" ? (
        <SocialSignalRadarView onSwitchToLists={() => setPrimaryTab("lists")} />
      ) : (
        <>
          {/* In-Situ Pay Ramp: Lead Intelligence & Unlimited Export */}
          {isBillingResolved && !isPro && (
            <motion.div
              initial={{ opacity: 0, y: -4 }}
              animate={{ opacity: 1, y: 0 }}
              className="mb-6 p-3.5 sm:p-4 rounded-xl bg-card/40 border border-emerald-500/20 shadow-xs relative overflow-hidden flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs"
            >
              <div className="flex items-center gap-3">
                <div className="w-8 h-8 rounded-lg bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center shrink-0">
                  <Database className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <span className="font-semibold text-foreground">Free Lead Intelligence</span>
                    <span className="text-[11px] px-1.5 py-0.2 rounded font-medium bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/30">
                      25 Sample Exports
                    </span>
                  </div>
                  <p className="text-[11px] text-muted-foreground mt-0.5 max-w-xl">
                    Free plan includes 25 sample leads with masked contacts. Upgrade to <strong>Growth Pro</strong> for unlimited CSV exports with verified emails & direct dials.
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={() => openPaywall({ featureName: "Unlimited Lead Export & Unmasked Contact Data" })}
                className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold bg-emerald-600 hover:bg-emerald-500 text-white shadow-xs transition-all cursor-pointer whitespace-nowrap self-start sm:self-auto shrink-0"
              >
                <Zap size={12} className="fill-current" />
                <span>Upgrade to Pro</span>
                <ArrowRight size={12} />
              </button>
            </motion.div>
          )}

          {/* Global Failed Imports Attention Banner (Layer 1 & Layer 2) */}
          {failedLists.length > 0 && (
            <motion.div
              initial={{ opacity: 0, scale: 0.98, y: -4 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              className="mb-6 p-4 rounded-xl bg-rose-500/10 border border-rose-500/25 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs shadow-sm"
            >
              <div className="flex items-center gap-3">
                <div className="w-8 h-8 rounded-lg bg-rose-500/20 text-rose-600 dark:text-rose-400 flex items-center justify-center shrink-0">
                  <AlertTriangle size={16} />
                </div>
                <div>
                  <span className="font-bold text-foreground block">
                    {failedLists.length} Lead List Import{failedLists.length > 1 ? "s" : ""} Encountered Errors
                  </span>
                  <span className="text-[11px] text-muted-foreground">
                    {failedLists.map(f => f.name).slice(0, 2).join(", ")}{failedLists.length > 2 ? ` and ${failedLists.length - 2} more` : ""} stopped during processing. Click retry to recover.
                  </span>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  if (failedLists[0]) {
                    handleRetryList(failedLists[0])
                  } else {
                    setShowModal(true)
                  }
                }}
                className="px-3.5 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-white font-bold transition-all shrink-0 flex items-center gap-1.5 self-start sm:self-auto shadow-xs"
              >
                <span>Re-Import / Fix</span>
                <ArrowRight size={13} />
              </button>
            </motion.div>
          )}

          <motion.div initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.1 }}>
            <LeadFilters 
              search={search}
              setSearch={setSearch}
              listTypeFilter={listTypeFilter}
              setListTypeFilter={setListTypeFilter}
              campaignFilter={campaignFilter}
              setCampaignFilter={setCampaignFilter}
              onAddLeads={() => setShowModal(true)}
              typeCounts={typeCounts}
              campaignCounts={campaignCounts}
              totalFilteredLeads={totalFilteredLeads}
              totalFilteredLists={filtered.length}
            />
          </motion.div>

          <LeadTable 
            lists={filtered}
            isLoading={isLoading}
            error={error}
            mutate={mutate}
            onAddLeads={() => setShowModal(true)}
            onSelectList={setSelectedList}
            onDeleteList={setListToDelete}
            onRetryList={handleRetryList}
            onOpenSegmentation={(list) => {
              setSegmentationListId(list.id);
              setActiveStudio("segmentation");
            }}
            onEnrollList={(list) => setEnrollListTarget(list)}
          />
        </>
      )}

      {/* Non-Destructive Growth Studio Overlay Modals (Mounted as Dialog Overlays) */}
      <Suspense fallback={null}>
        <AnimatePresence>
          {activeStudio === "advocacy" && (
            <AdvocacyPodStudioModal onClose={() => setActiveStudio(null)} canAdvocacyPod={isPro} />
          )}
          {activeStudio === "crm" && (
            <CrmAttributionStudioModal onClose={() => setActiveStudio(null)} canCrmSync={isPro} />
          )}
          {activeStudio === "warmup" && (
            <WarmupStudioModal onClose={() => setActiveStudio(null)} canWarmup={isPro} />
          )}
          {activeStudio === "waterfall" && (
            <WaterfallEnrichmentStudioModal onClose={() => setActiveStudio(null)} canWaterfallEnrichment={isPro} />
          )}
          {activeStudio === "calendar" && (
            <CalendarConciergeStudioModal onClose={() => setActiveStudio(null)} />
          )}
          {activeStudio === "displacement" && (
            <DisplacementStudioModal onClose={() => setActiveStudio(null)} />
          )}
          {activeStudio === "omnichannel" && (
            <OmnichannelRetargetingStudioModal onClose={() => setActiveStudio(null)} />
          )}
          {activeStudio === "boomerang" && (
            <BoomerangRevivalStudioModal onClose={() => setActiveStudio(null)} />
          )}
          {activeStudio === "abm" && (
            <AbmMultithreadStudioModal onClose={() => setActiveStudio(null)} />
          )}
          {activeStudio === "segmentation" && (
            <DynamicSegmentationStudioModal 
              initialListId={segmentationListId}
              onClose={() => { setActiveStudio(null); setSegmentationListId(undefined); }} 
              onRulesSaved={() => mutate()}
              canDynamicSegmentation={isPro}
            />
          )}
          {activeStudio === "events" && (
            <EventMultimodalStudioModal onClose={() => setActiveStudio(null)} />
          )}
          {activeStudio === "bandit" && (
            <BanditOptimizerStudioModal onClose={() => setActiveStudio(null)} />
          )}
          {activeStudio === "prewarm" && (
            <PreWarmStudioModal onClose={() => setActiveStudio(null)} />
          )}
        </AnimatePresence>
      </Suspense>

      <AnimatePresence>
        {showModal && (
          <ImportLeadsModal
            onClose={() => {
              setShowModal(false)
              setRetryList(null)
            }}
            onAdd={() => mutate()}
            initialList={retryList}
          />
        )}
      </AnimatePresence>

      <AnimatePresence>
        {selectedList && (
          <ListLeadsDrawer list={selectedList} onClose={() => setSelectedList(null)} mutateLists={mutate} />
        )}
      </AnimatePresence>
      
      <AnimatePresence>
        {listToDelete && (
          <DeleteConfirmationModal list={listToDelete} onClose={() => setListToDelete(null)} onConfirm={() => mutate()} />
        )}
      </AnimatePresence>

      <AnimatePresence>
        {enrollListTarget && (
          <EnrollListInCampaignModal
            isOpen={Boolean(enrollListTarget)}
            onClose={() => setEnrollListTarget(null)}
            listId={enrollListTarget.id}
            listName={enrollListTarget.name}
            onSuccess={() => mutate()}
          />
        )}
      </AnimatePresence>
    </div>
  )
}
