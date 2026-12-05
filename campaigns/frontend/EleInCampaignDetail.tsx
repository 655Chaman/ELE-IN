import { fetcher, fetchWithAuth } from "@/lib/apiClient"
import { supabase } from "@/lib/supabase"
import { DEMO_CAMPAIGNS } from "./EleInCampaigns"
import { useState, useRef, useEffect, useMemo, Suspense, lazy } from "react"
import { useParams, Link, useNavigate } from "react-router-dom"
import useSWR from "swr"
import { AnimatePresence } from "motion/react"
import {
  ArrowLeft, AlertTriangle, Clock, RefreshCw, Play, Pause, Search, Share2,
  ArrowRight, Download, ExternalLink, Copy, Check,
  ChevronLeft, ChevronRight, ChevronDown, ShieldAlert, X,
  CheckCircle, AlertCircle
} from "lucide-react"
import { toast } from "sonner"
import { dagToTree } from "@campaigns/eiTreeStore"
import { EISequenceTree } from "@/components/elein/EISequenceTree"
import { LeadTraceDrawer } from "@/components/leads/LeadTraceDrawer"
import { cn } from "@/lib/utils"
import { usePaywall } from "@/contexts/PaywallContext"
import { NumberTicker } from "@/components/ui/number-ticker"
import { buildSafeCsv } from "@/lib/csvSanitize"
import { Popover, PopoverTrigger, PopoverContent } from "@/components/ui/popover"
import { CampaignPreflightModal } from "./CampaignPreflightModal"
import { CampaignROICertificateModal } from "@/components/campaigns/CampaignROICertificateModal"
const PreWarmStudioModal = lazy(() => import("@/components/campaigns/PreWarmStudioModal").then((m) => ({ default: m.PreWarmStudioModal })))
const BanditOptimizerStudioModal = lazy(() => import("@/components/campaigns/BanditOptimizerStudioModal").then((m) => ({ default: m.BanditOptimizerStudioModal })))
const EventMultimodalStudioModal = lazy(() => import("@/components/campaigns/EventMultimodalStudioModal").then((m) => ({ default: m.EventMultimodalStudioModal })))
const AbmMultithreadStudioModal = lazy(() => import("@/components/campaigns/AbmMultithreadStudioModal").then((m) => ({ default: m.AbmMultithreadStudioModal })))
const OmnichannelRetargetingStudioModal = lazy(() => import("@/components/campaigns/OmnichannelRetargetingStudioModal").then((m) => ({ default: m.OmnichannelRetargetingStudioModal })))
const BoomerangRevivalStudioModal = lazy(() => import("@/components/campaigns/BoomerangRevivalStudioModal").then((m) => ({ default: m.BoomerangRevivalStudioModal })))
import { StatusPill } from "@/components/StatusPill"
import { TableViewOptions, type TableDensity, type TableColumnDef } from "@/components/tables/TableViewOptions"

function getSafeExternalUrl(url: unknown): string | null {
  if (typeof url !== 'string') return null
  const trimmed = url.trim()
  if (!trimmed) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString()
    }
  } catch {
    // Reject malformed or dangerous schemes (e.g. javascript:, data:)
  }
  return null
}

async function fetchAllCampaignLeads(baseUrl: string): Promise<any[]> {
  const PAGE_LIMIT = 500
  const MAX_LEADS_CAP = 5000
  const allLeads: any[] = []
  for (let offset = 0; offset < MAX_LEADS_CAP; offset += PAGE_LIMIT) {
    const sep = baseUrl.includes('?') ? '&' : '?'
    const res = await fetchWithAuth(`${baseUrl}${sep}limit=${PAGE_LIMIT}&offset=${offset}`)
    if (!res.ok) {
      throw new Error(`Failed to load leads (status ${res.status})`)
    }
    const page = await res.json()
    if (!Array.isArray(page) || page.length === 0) break
    allLeads.push(...page)
    if (page.length < PAGE_LIMIT) break
  }
  return allLeads
}

function getNodeVisuals(type: string) {
  switch (type) {
    case 'view_profile':
      return { label: 'View Profile', channel: 'LinkedIn' }
    case 'react_post':
    case 'like_post':
      return { label: 'Like Recent Post', channel: 'LinkedIn' }
    case 'comment_post':
      return { label: 'Comment on Post', channel: 'LinkedIn' }
    case 'send_connection_request':
    case 'connection_request':
    case 'connection_no_note':
    case 'connection_ai_note':
      return { label: 'Send Connection Request', channel: 'LinkedIn' }
    case 'send_message':
    case 'send_message_ab':
    case 'send_ai_message':
      return {
        label:
          type === 'send_message_ab'
            ? 'Send A/B Message'
            : type === 'send_ai_message'
            ? 'Send AI Message'
            : 'Send Message',
        channel: 'LinkedIn',
      }
    case 'send_voice_note':
      return { label: 'Send Voice Note', channel: 'LinkedIn' }
    case 'send_inmail':
    case 'send_paid_inmail':
      return { label: 'Send InMail', channel: 'LinkedIn' }
    case 'send_email':
      return { label: 'Send Email', channel: 'Email' }
    case 'wait_for_reply':
      return { label: 'Wait for Reply', channel: 'Wait' }
    case 'wait':
    case 'delay':
      return { label: 'Wait', channel: 'Wait' }
    case 'if_connected':
    case 'if_connection_accepted':
    case 'if_replied':
    case 'if_email_found':
    case 'if_has_recent_posts':
    case 'if_recently_active':
      return {
        label: type.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase()),
        channel: 'Check',
      }
    default: {
      const formatted = type
        ? type.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase())
        : 'Outreach Step'
      return { label: formatted, channel: 'Step' }
    }
  }
}

function formatStepLabel(node: any, fallbackLabel: string): string {
  const raw = typeof node?.data?.label === 'string' ? node.data.label.trim() : ''
  if (!raw) return fallbackLabel
  if (raw === raw.toLowerCase() && (raw.includes('_') || raw.includes(' '))) {
    return raw.replace(/_/g, ' ').replace(/\b\w/g, (c: string) => c.toUpperCase())
  }
  return raw
}

const PROSPECT_COLUMNS: TableColumnDef[] = [
  { id: 'name', label: 'Contact', locked: true },
  { id: 'company', label: 'Company', responsiveBreakpoint: 'sm' },
  { id: 'status', label: 'Status', responsiveBreakpoint: 'sm' },
  { id: 'lastRun', label: 'Last Activity', responsiveBreakpoint: 'md' },
  { id: 'actions', label: 'Actions', locked: true },
]

const DEFAULT_PROSPECT_COLUMNS = ['company', 'status', 'lastRun']

export function EleInCampaignDetail() {
  const { id } = useParams()
  const navigate = useNavigate()
  const demoMatch = useMemo(
    () => (id?.startsWith("demo-") ? DEMO_CAMPAIGNS.find((d) => d.id === id) || null : null),
    [id]
  )
  const isDemoCampaign = Boolean(demoMatch)
  const { data: fetchedCampaign, mutate, error, isValidating } = useSWR(
    id && !isDemoCampaign ? `/api/elein/campaigns/${id}/detail` : null,
    fetcher
  )
  const campaign = useMemo(() => {
    if (!demoMatch) return fetchedCampaign
    return {
      ...demoMatch,
      nodes: [],
      edges: [],
      accounts: demoMatch.senders || [],
      stats: {
        total_leads: demoMatch.leads_total || 0,
        running: demoMatch.leads_running || 0,
        completed: demoMatch.leads_completed || 0,
        conversion_rate: demoMatch.conversion_rate || 0,
      },
    }
  }, [demoMatch, fetchedCampaign])

  const { data: attribution, mutate: mutateAttribution } = useSWR(
    id && !isDemoCampaign ? `/api/elein/campaigns/${id}/attribution` : null,
    fetcher
  )

  const nodeAnalytics = useMemo(() => {
    if (!Array.isArray(attribution?.nodes)) return {}
    const acc: Record<string, any> = {}
    for (const node of attribution.nodes) {
      if (!node?.node_id) continue
      const existing = acc[node.node_id]
      if (!existing) {
        acc[node.node_id] = { ...node }
      } else {
        const sent = (Number(existing.sent) || 0) + (Number(node.sent) || 0)
        const replied = (Number(existing.replied) || 0) + (Number(node.replied) || 0)
        acc[node.node_id] = {
          ...existing,
          sent,
          replied,
          reply_rate: sent > 0 ? Math.round((replied / sent) * 1000) / 10 : 0,
        }
      }
    }
    return acc
  }, [attribution])

  const { data: leads = [], error: leadsError, mutate: mutateLeads } = useSWR(
    id && !isDemoCampaign ? `/api/elein/campaigns/${id}/leads` : null,
    fetchAllCampaignLeads
  )

  useEffect(() => {
    const handleRefresh = () => {
      mutate()
      mutateLeads()
      mutateAttribution()
    }
    window.addEventListener("campaigns:refresh", handleRefresh)
    return () => window.removeEventListener("campaigns:refresh", handleRefresh)
  }, [mutate, mutateLeads, mutateAttribution])

  const { data: liveAccountsData } = useSWR<any>('/api/elein/accounts', fetcher)
  const liveAccountsMap = useMemo(() => {
    const map = new Map<string, any>()
    const rawList = Array.isArray(liveAccountsData)
      ? liveAccountsData
      : Array.isArray(liveAccountsData?.accounts)
      ? liveAccountsData.accounts
      : []
    for (const acc of rawList) {
      if (acc?.id) map.set(acc.id, acc)
    }
    return map
  }, [liveAccountsData])

  const [prospectDensity, setProspectDensity] = useState<TableDensity>(() => {
    try {
      const saved = localStorage.getItem('elein_prospects_density')
      if (saved === 'compact' || saved === 'standard' || saved === 'comfortable') return saved
    } catch {}
    return 'standard'
  })

  const [visibleProspectColumns, setVisibleProspectColumns] = useState<string[]>(() => {
    try {
      const saved = localStorage.getItem('elein_prospects_columns')
      if (saved) return JSON.parse(saved)
    } catch {}
    return DEFAULT_PROSPECT_COLUMNS
  })

  const handleProspectDensityChange = (newDensity: TableDensity) => {
    setProspectDensity(newDensity)
    try {
      localStorage.setItem('elein_prospects_density', newDensity)
    } catch {}
  }

  const handleToggleProspectColumn = (colId: string) => {
    setVisibleProspectColumns(prev => {
      const next = prev.includes(colId) ? prev.filter(c => c !== colId) : [...prev, colId]
      try {
        localStorage.setItem('elein_prospects_columns', JSON.stringify(next))
      } catch {}
      return next
    })
  }

  const handleResetProspectView = () => {
    setProspectDensity('standard')
    setVisibleProspectColumns(DEFAULT_PROSPECT_COLUMNS)
    try {
      localStorage.setItem('elein_prospects_density', 'standard')
      localStorage.setItem('elein_prospects_columns', JSON.stringify(DEFAULT_PROSPECT_COLUMNS))
    } catch {}
  }

  const prospectDensityPadding = prospectDensity === 'compact' ? 'py-2 px-3' : prospectDensity === 'comfortable' ? 'py-5 px-5' : 'py-3.5 px-5'
  const prospectDensityText = prospectDensity === 'comfortable' ? 'text-sm' : 'text-xs'

  const [toggling, setToggling] = useState(false)
  const [search, setSearch] = useState("")
  const [statusFilter, setStatusFilter] = useState<string>("all")
  const [currentPage, setCurrentPage] = useState(1)
  const pageSize = 25
  const [selectedLeadForTrace, setSelectedLeadForTrace] = useState<any>(null)
  const [copiedLeadId, setCopiedLeadId] = useState<string | null>(null)

  useEffect(() => {
    if (!id || isDemoCampaign) return
    const channel = supabase
      .channel(`campaign-status-${id}`)
      .on('postgres_changes', {
        event: 'UPDATE',
        schema: 'public',
        table: 'campaigns',
        filter: `id=eq.${id}`
      }, (payload) => {
        if (payload.new) {
          const updated: any = payload.new
          mutate((prev: any) => {
            if (!prev) return prev
            const parsedNodes = Array.isArray(updated.nodes)
              ? updated.nodes
              : updated.nodes_json
              ? (typeof updated.nodes_json === "string" ? JSON.parse(updated.nodes_json) : updated.nodes_json)
              : prev.nodes
            const parsedEdges = Array.isArray(updated.edges)
              ? updated.edges
              : updated.edges_json
              ? (typeof updated.edges_json === "string" ? JSON.parse(updated.edges_json) : updated.edges_json)
              : prev.edges
            return {
              ...prev,
              ...updated,
              nodes: parsedNodes,
              edges: parsedEdges,
            }
          }, { revalidate: false })
        }
      })
      .subscribe()
    return () => { supabase.removeChannel(channel) }
  }, [id, mutate])

  const campaignTreeNodes = useMemo(() => {
    if (!campaign) return []
    try {
      const nodes = campaign.nodes || (campaign.nodes_json ? (typeof campaign.nodes_json === "string" ? JSON.parse(campaign.nodes_json) : campaign.nodes_json) : [])
      const edges = campaign.edges || (campaign.edges_json ? (typeof campaign.edges_json === "string" ? JSON.parse(campaign.edges_json) : campaign.edges_json) : [])
      return dagToTree(nodes, edges)
    } catch (e) {
      console.error("Failed to parse campaign graph", e)
      return []
    }
  }, [campaign?.id, typeof campaign?.nodes_json === "string" ? campaign.nodes_json : JSON.stringify(campaign?.nodes_json), typeof campaign?.edges_json === "string" ? campaign.edges_json : JSON.stringify(campaign?.edges_json)])

  const { openPaywall } = usePaywall()
  const { data: billingData } = useSWR<{ tier?: string; is_platform_owner?: boolean }>(
    '/api/elein/workspaces/billing',
    fetcher
  )
  const tier = (billingData?.tier || 'FREE').toUpperCase()
  const isPro =
    tier === 'PRO' ||
    tier === 'GROWTH' ||
    tier === 'AGENCY' ||
    tier === 'ENTERPRISE' ||
    Boolean(billingData?.is_platform_owner)

  const hasRestrictedNodes = useMemo(() => {
    if (!campaign?.nodes && !campaign?.nodes_json) return false
    try {
      const nodes = campaign.nodes || (typeof campaign.nodes_json === "string" ? JSON.parse(campaign.nodes_json) : campaign.nodes_json)
      if (!Array.isArray(nodes)) return false
      const restricted = ["apify_scrape", "apollo_enrich", "find_email", "find_personal_email", "find_tech_stack", "find_funding_round", "ai_score_icp", "icp_score_gate"]
      return nodes.some((n: any) => restricted.includes(n.type || n.node_type))
    } catch {
      return false
    }
  }, [campaign])

  const togglingRef = useRef(false)
  const [showPreflightModal, setShowPreflightModal] = useState(false)
  const [showRoiCertModal, setShowRoiCertModal] = useState(false)
  const [showBanditModal, setShowBanditModal] = useState(false)
  const [showPreWarmModal, setShowPreWarmModal] = useState(false)
  const [selectedLeadForPrewarm, setSelectedLeadForPrewarm] = useState<{ id: string; name: string } | null>(null)
  const [showEventModal, setShowEventModal] = useState(false)
  const [showAbmModal, setShowAbmModal] = useState(false)
  const [showOmnichannelModal, setShowOmnichannelModal] = useState(false)
  const [showBoomerangModal, setShowBoomerangModal] = useState(false)
  const [showMoreMenu, setShowMoreMenu] = useState(false)
  const [sequenceViewMode, setSequenceViewMode] = useState<"timeline" | "canvas">("timeline")
  const [showLaunchReadinessModal, setShowLaunchReadinessModal] = useState(false)
  const [isCopiedShareLink, setIsCopiedShareLink] = useState(false)

  const toggleStatus = async () => {
    if (!campaign || togglingRef.current || toggling) return
    if (isDemoCampaign) {
      toast.info("Demo fleet campaigns are read-only previews.")
      return
    }
    togglingRef.current = true
    setToggling(true)
    const action = campaign.status === 'ACTIVE' ? 'pause' : 'activate'
    try {
      const res = await fetchWithAuth(`/api/elein/campaigns/${id}/${action}`, { method: 'PATCH' })
      if (!res.ok) {
        let errMsg = `Failed to ${action} campaign`
        try {
          const errJson = await res.json()
          errMsg = errJson?.error?.message || errJson?.detail || errJson?.message || errMsg
        } catch {
          const text = await res.text()
          if (text) errMsg = text
        }

        if (errMsg === "no_active_senders") {
          toast.error("No active sender accounts linked to this campaign. Connect or activate a LinkedIn account first.")
        } else if (errMsg === "insufficient_credits") {
          openPaywall({ featureName: "Campaign Activation Credits" })
          toast.info("Credit balance exhausted. Top up credits to activate this campaign.")
        } else if (res.status === 403 || errMsg.includes("Free Tier") || errMsg.includes("upgrade") || errMsg.includes("Campaign limit reached") || errMsg.includes("enrichment") || errMsg.includes("Bayesian")) {
          const feature = errMsg.toLowerCase().includes("enrichment") || errMsg.toLowerCase().includes("scraping")
            ? "Enrichment & Scraping Nodes"
            : errMsg.toLowerCase().includes("bayesian") || errMsg.toLowerCase().includes("icp")
            ? "ICP Lead Scoring"
            : "Active Campaigns Limit"
          openPaywall({ featureName: feature })
          toast.info(errMsg)
        } else {
          toast.error(errMsg)
        }
        return
      }
      toast.success(action === 'activate' ? "Campaign started." : "Campaign paused.")
      mutate()
    } catch (e: any) {
      toast.error(e.message || `Failed to ${action} campaign`)
    } finally {
      togglingRef.current = false
      setToggling(false)
    }
  }

  const filteredLeads = useMemo(() => {
    return leads.filter((l: any) => {
      const fullName = ((l.kdm_first || "") + " " + (l.kdm_last || "")).toLowerCase()
      const comp = (l.company_name || "").toLowerCase()
      const title = (l.job_title || "").toLowerCase()
      const q = search.toLowerCase().trim()
      const matchesSearch = !q || fullName.includes(q) || comp.includes(q) || title.includes(q)

      const status = (l.status || "").toLowerCase()
      const matchesStatus =
        statusFilter === "all" ? true :
        statusFilter === "running" ? status === "running" :
        statusFilter === "completed" ? (status === "completed" || status === "exited") :
        statusFilter === "error" ? (status === "error" || status === "failed") :
        statusFilter === "pending" ? (status === "pending" || status === "waiting") :
        true

      return matchesSearch && matchesStatus
    })
  }, [leads, search, statusFilter])

  useEffect(() => {
    setCurrentPage(1)
  }, [search, statusFilter])

  const totalPages = Math.ceil(filteredLeads.length / pageSize) || 1
  useEffect(() => {
    if (currentPage > totalPages) {
      setCurrentPage(totalPages)
    }
  }, [currentPage, totalPages])
  const paginatedLeads = useMemo(() => {
    const start = (currentPage - 1) * pageSize
    return filteredLeads.slice(start, start + pageSize)
  }, [filteredLeads, currentPage, pageSize])

  const statusCounts = useMemo(() => {
    let running = 0, pending = 0, completed = 0, error = 0
    for (const l of leads) {
      const s = (l.status || "").toLowerCase()
      if (s === "running") running++
      else if (s === "pending" || s === "waiting") pending++
      else if (s === "completed" || s === "exited") completed++
      else if (s === "error" || s === "failed") error++
    }
    return { all: leads.length, running, pending, completed, error }
  }, [leads])

  const telemetryEvents = useMemo(() => {
    if (!leads || leads.length === 0) return []
    return [...leads]
      .sort((a: any, b: any) => {
        const ta = new Date(a.updated_at || a.created_at || 0).getTime()
        const tb = new Date(b.updated_at || b.created_at || 0).getTime()
        return tb - ta
      })
      .slice(0, 6)
      .map((l: any, i: number) => {
        const name = `${l.kdm_first || ''} ${l.kdm_last || ''}`.trim() || 'Contact'
        const status = (l.status || 'pending').toLowerCase()
        const time = l.updated_at
          ? new Date(l.updated_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
          : 'Pending'
      const actionText =
        status === 'completed' || status === 'exited'
          ? 'Completed sequence'
          : status === 'running'
          ? 'In progress'
          : status === 'error' || status === 'failed'
          ? 'Needs attention'
          : 'Waiting to start'
      return {
        id: l.id || l.enrollment_id || `lead-${i}`,
        name,
        company: l.company_name || '',
        action: actionText,
        status,
        time,
      }
    })
  }, [leads])

  const handleExportCsv = () => {
    if (!leads || leads.length === 0) {
      toast.info("No contacts available to export")
      return
    }
    const headers = ["Lead ID", "First Name", "Last Name", "Job Title", "Company", "Status", "LinkedIn URL", "Updated At"]
    const rows = leads.map((l: any) => [
      l.id || l.opportunity_id || "",
      l.kdm_first || "",
      l.kdm_last || "",
      l.job_title || "",
      l.company_name || "",
      l.status || "pending",
      l.linkedin_url || "",
      l.updated_at || l.next_run_at || ""
    ])
    const csvContent = buildSafeCsv(headers, rows)
    const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" })
    const url = URL.createObjectURL(blob)
    const link = document.createElement("a")
    link.setAttribute("href", url)
    link.setAttribute("download", `${(campaign?.name || 'campaign').toLowerCase().replace(/\s+/g, '_')}_contacts_${new Date().toISOString().slice(0, 10)}.csv`)
    document.body.appendChild(link)
    link.click()
    document.body.removeChild(link)
    URL.revokeObjectURL(url)
    toast.success(`Exported ${leads.length} ${leads.length === 1 ? 'contact' : 'contacts'} to CSV`)
  }

  if (error && !isValidating) {
    return (
      <div className="min-h-full flex items-center justify-center p-8">
        <div className="text-center space-y-4 max-w-sm">
          <AlertTriangle className="mx-auto h-8 w-8 text-destructive" />
          <h2 className="text-lg font-semibold text-foreground">Campaign not found</h2>
          <p className="text-xs text-muted-foreground">This campaign may have been deleted or moved to another workspace.</p>
          <Link to="/elein/campaigns" className="inline-flex items-center gap-1.5 px-4 py-2 bg-primary text-primary-foreground rounded-lg text-xs font-medium hover:bg-primary/90 transition-colors">
            <ArrowLeft size={14} /> Back to Campaigns
          </Link>
        </div>
      </div>
    )
  }

  if (!campaign) {
    return (
      <div className="min-h-full p-8 space-y-6 motion-safe:animate-pulse max-w-6xl mx-auto">
        <div className="h-8 w-64 rounded-lg bg-muted/40" />
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          {[1, 2, 3, 4].map(i => <div key={i} className="h-24 rounded-xl bg-muted/30" />)}
        </div>
        <div className="h-64 rounded-xl bg-muted/20" />
      </div>
    )
  }

  const campaignStatus = String(campaign.status || 'DRAFT').toUpperCase()
  const isCompleted = campaignStatus === 'COMPLETED'
  const senderCount = campaign.accounts?.length || 0
  const stepCount = campaign.nodes?.length || 0
  const hasSenders = senderCount > 0
  const hasLeads = leads.length > 0
  const hasNodes = stepCount > 0
  const isReadyToLaunch = hasSenders && hasLeads && hasNodes

  return (
    <div className="w-full min-w-0 min-h-full max-w-6xl mx-auto p-4 sm:p-6 lg:p-8 space-y-6 font-sans">
      {/* Modals */}
      <CampaignPreflightModal
        isOpen={showPreflightModal}
        onClose={() => setShowPreflightModal(false)}
        onConfirmLaunch={toggleStatus}
        campaignId={campaign.id}
        campaignName={campaign.name}
      />

      <CampaignROICertificateModal
        isOpen={showRoiCertModal}
        onClose={() => setShowRoiCertModal(false)}
        campaignId={campaign.id}
        campaignName={campaign.name}
      />

      <Suspense fallback={null}>
        {showBanditModal && (
          <BanditOptimizerStudioModal
            campaignId={campaign.id}
            onClose={() => setShowBanditModal(false)}
          />
        )}

        {(showPreWarmModal || selectedLeadForPrewarm) && (
          <PreWarmStudioModal
            initialLeadId={selectedLeadForPrewarm?.id}
            initialLeadName={selectedLeadForPrewarm?.name}
            onClose={() => {
              setShowPreWarmModal(false)
              setSelectedLeadForPrewarm(null)
            }}
          />
        )}

        {showEventModal && (
          <EventMultimodalStudioModal
            campaignId={campaign.id}
            onClose={() => setShowEventModal(false)}
          />
        )}

        {showAbmModal && (
          <AbmMultithreadStudioModal
            campaignId={campaign.id}
            onClose={() => setShowAbmModal(false)}
          />
        )}

        {showOmnichannelModal && (
          <OmnichannelRetargetingStudioModal
            onClose={() => setShowOmnichannelModal(false)}
          />
        )}

        {showBoomerangModal && (
          <BoomerangRevivalStudioModal
            campaignId={campaign.id}
            onClose={() => setShowBoomerangModal(false)}
          />
        )}
      </Suspense>

      {/* Launch Readiness Checklist Modal */}
      {showLaunchReadinessModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-background/80 backdrop-blur-sm"
          onClick={() => setShowLaunchReadinessModal(false)}
        >
          <div
            className="w-full max-w-md bg-card border border-border rounded-xl shadow-xl p-6 space-y-5"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between">
              <div>
                <h3 className="text-base font-semibold text-foreground">Before you launch</h3>
                <p className="text-xs text-muted-foreground mt-0.5">Complete these items to start your campaign.</p>
              </div>
              <button
                type="button"
                onClick={() => setShowLaunchReadinessModal(false)}
                className="p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted transition-colors cursor-pointer"
                aria-label="Close modal"
              >
                <X size={16} />
              </button>
            </div>

            <div className="space-y-2.5">
              <div className="p-3.5 rounded-lg border border-border bg-muted/20 flex items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  {hasSenders ? (
                    <CheckCircle size={16} className="text-emerald-500 shrink-0" />
                  ) : (
                    <AlertCircle size={16} className="text-amber-500 shrink-0" />
                  )}
                  <div className="min-w-0">
                    <p className="text-xs font-medium text-foreground">LinkedIn Senders</p>
                    <p className="text-[11px] text-muted-foreground truncate">
                      {hasSenders
                        ? `${senderCount} ${senderCount === 1 ? 'sender' : 'senders'} assigned`
                        : "No sender assigned yet"}
                    </p>
                  </div>
                </div>
                {!hasSenders && (
                  <button
                    type="button"
                    onClick={() => {
                      setShowLaunchReadinessModal(false)
                      navigate(`/elein/campaigns/new?edit=${campaign.id}&step=2`)
                    }}
                    className="px-2.5 py-1 text-xs font-medium rounded-md bg-primary text-primary-foreground hover:bg-primary/90 shrink-0 cursor-pointer"
                  >
                    Add
                  </button>
                )}
              </div>

              <div className="p-3.5 rounded-lg border border-border bg-muted/20 flex items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  {hasLeads ? (
                    <CheckCircle size={16} className="text-emerald-500 shrink-0" />
                  ) : (
                    <AlertCircle size={16} className="text-amber-500 shrink-0" />
                  )}
                  <div className="min-w-0">
                    <p className="text-xs font-medium text-foreground">Contacts</p>
                    <p className="text-[11px] text-muted-foreground truncate">
                      {hasLeads
                        ? `${leads.length} ${leads.length === 1 ? 'contact' : 'contacts'} added`
                        : "No contacts added yet"}
                    </p>
                  </div>
                </div>
                {!hasLeads && (
                  <button
                    type="button"
                    onClick={() => {
                      setShowLaunchReadinessModal(false)
                      navigate(`/elein/campaigns/new?edit=${campaign.id}&step=1`)
                    }}
                    className="px-2.5 py-1 text-xs font-medium rounded-md bg-primary text-primary-foreground hover:bg-primary/90 shrink-0 cursor-pointer"
                  >
                    Add
                  </button>
                )}
              </div>

              <div className="p-3.5 rounded-lg border border-border bg-muted/20 flex items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  {hasNodes ? (
                    <CheckCircle size={16} className="text-emerald-500 shrink-0" />
                  ) : (
                    <AlertCircle size={16} className="text-amber-500 shrink-0" />
                  )}
                  <div className="min-w-0">
                    <p className="text-xs font-medium text-foreground">Sequence Steps</p>
                    <p className="text-[11px] text-muted-foreground truncate">
                      {hasNodes
                        ? `${stepCount} ${stepCount === 1 ? 'step' : 'steps'} configured`
                        : "No steps added yet"}
                    </p>
                  </div>
                </div>
                {!hasNodes && (
                  <button
                    type="button"
                    onClick={() => {
                      setShowLaunchReadinessModal(false)
                      navigate(`/elein/campaigns/new?edit=${campaign.id}&step=0`)
                    }}
                    className="px-2.5 py-1 text-xs font-medium rounded-md bg-primary text-primary-foreground hover:bg-primary/90 shrink-0 cursor-pointer"
                  >
                    Edit
                  </button>
                )}
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-border/60">
              <button
                type="button"
                onClick={() => setShowLaunchReadinessModal(false)}
                className="px-3.5 py-1.5 text-xs font-medium rounded-lg border border-border hover:bg-muted text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
              >
                Close
              </button>
              {isReadyToLaunch && (
                <button
                  type="button"
                  onClick={() => {
                    setShowLaunchReadinessModal(false)
                    setShowPreflightModal(true)
                  }}
                  className="px-4 py-1.5 text-xs font-semibold rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white transition-colors cursor-pointer"
                >
                  Launch Campaign
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Header */}
      <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between pb-5 border-b border-border/60">
        <div className="min-w-0 space-y-1.5">
          <Link
            to="/elein/campaigns"
            className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground transition-colors"
          >
            <ArrowLeft size={13} />
            <span>Campaigns</span>
          </Link>
          <div className="flex items-center gap-2.5 flex-wrap">
            <h1 className="text-2xl font-semibold tracking-tight text-foreground truncate">
              {campaign.name}
            </h1>
            <StatusPill
              status={campaignStatus.toLowerCase()}
              size="sm"
              pulse={campaignStatus === 'ACTIVE'}
            />
          </div>
          <p className="text-xs text-muted-foreground">
            {leads.length} {leads.length === 1 ? 'contact' : 'contacts'} · {senderCount} {senderCount === 1 ? 'sender' : 'senders'} · {stepCount} {stepCount === 1 ? 'step' : 'steps'}
          </p>
        </div>

        {/* Action bar */}
        <div className="flex items-center gap-2 flex-wrap max-w-full">
          {!isCompleted && (
            campaignStatus === 'ACTIVE' ? (
              <button
                type="button"
                onClick={toggleStatus}
                disabled={toggling}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg border border-amber-500/30 bg-amber-500/10 hover:bg-amber-500/20 text-amber-700 dark:text-amber-300 transition-colors cursor-pointer whitespace-nowrap"
              >
                {toggling ? <RefreshCw size={13} className="animate-spin" /> : <Pause size={13} />}
                <span>{toggling ? 'Pausing...' : 'Pause'}</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => {
                  if (isReadyToLaunch) {
                    setShowPreflightModal(true)
                  } else {
                    setShowLaunchReadinessModal(true)
                  }
                }}
                disabled={toggling}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white transition-colors cursor-pointer whitespace-nowrap"
              >
                {toggling ? <RefreshCw size={13} className="animate-spin" /> : <Play size={13} className="fill-current" />}
                <span>{toggling ? 'Starting...' : isReadyToLaunch ? 'Launch Campaign' : 'Review & Launch'}</span>
              </button>
            )
          )}

          <button
            type="button"
            onClick={() => navigate(`/elein/campaigns/new?edit=${campaign.id}&step=0`)}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-card hover:bg-muted text-foreground font-medium text-xs rounded-lg transition-colors border border-border cursor-pointer whitespace-nowrap"
          >
            Edit Sequence
          </button>

          <Popover open={showMoreMenu} onOpenChange={setShowMoreMenu}>
            <PopoverTrigger asChild>
              <button
                type="button"
                className={cn(
                  "inline-flex items-center gap-1.5 px-3.5 py-2 font-medium text-xs rounded-lg border border-border bg-card hover:bg-muted text-foreground transition-colors cursor-pointer whitespace-nowrap",
                  showMoreMenu && "bg-muted"
                )}
              >
                <span>More</span>
                <ChevronDown size={13} className={cn("text-muted-foreground transition-transform", showMoreMenu && "rotate-180")} />
              </button>
            </PopoverTrigger>
            <PopoverContent
              align="end"
              sideOffset={6}
              onEscapeKeyDown={() => setShowMoreMenu(false)}
              className="w-64 rounded-xl border border-border bg-card shadow-lg p-1.5 z-[100] outline-none"
            >
              <div role="menu" aria-label="More campaign actions" className="space-y-0.5 text-xs">
                {[
                  { label: "A/B Message Testing", desc: "Compare connection note variants", onClick: () => setShowBanditModal(true) },
                  { label: "Launch Check", desc: "Review deliverability & safety", onClick: () => setShowPreflightModal(true) },
                  { label: "Social Warm-Up", desc: "View profiles and like recent posts", onClick: () => setShowPreWarmModal(true) },
                  { label: "Event & Voice Tools", desc: "Event attendees and voice notes", onClick: () => setShowEventModal(true) },
                  { label: "Multi-Contact Accounts", desc: "Coordinate outreach per company", onClick: () => setShowAbmModal(true) },
                  { label: "Email Fallback", desc: "Route contacts across channels", onClick: () => setShowOmnichannelModal(true) },
                  { label: "Job Change Follow-Up", desc: "Re-engage contacts who switch roles", onClick: () => setShowBoomerangModal(true) },
                  { label: "Performance Report", desc: "Download campaign summary card", onClick: () => setShowRoiCertModal(true) },
                ].map((item) => (
                  <button
                    key={item.label}
                    type="button"
                    role="menuitem"
                    onClick={() => { item.onClick(); setShowMoreMenu(false) }}
                    className="w-full text-left px-2.5 py-2 rounded-lg hover:bg-muted transition-colors cursor-pointer"
                  >
                    <div className="font-medium text-foreground">{item.label}</div>
                    <div className="text-[11px] text-muted-foreground">{item.desc}</div>
                  </button>
                ))}
              </div>
            </PopoverContent>
          </Popover>

          <button
            type="button"
            onClick={() => {
              navigator.clipboard.writeText(window.location.href)
              setIsCopiedShareLink(true)
              toast.success("Campaign link copied")
              setTimeout(() => setIsCopiedShareLink(false), 2000)
            }}
            className="inline-flex items-center justify-center p-2 bg-card hover:bg-muted text-muted-foreground hover:text-foreground rounded-lg transition-colors border border-border cursor-pointer shrink-0"
            title="Copy campaign link"
            aria-label="Copy campaign link"
          >
            {isCopiedShareLink ? <Check size={14} className="text-emerald-500" /> : <Share2 size={14} />}
          </button>
        </div>
      </div>

      {/* Draft Setup Guidance */}
      {campaignStatus === 'DRAFT' && (!hasSenders || !hasLeads || !hasNodes) && (
        <div className="p-4 rounded-xl border border-amber-500/30 bg-amber-500/[0.05] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="space-y-0.5">
            <h3 className="text-sm font-semibold text-foreground">Finish setting up this campaign</h3>
            <p className="text-xs text-muted-foreground">
              {!hasSenders && !hasLeads
                ? "Add contacts and assign at least one LinkedIn sender before launching."
                : !hasSenders
                ? "Assign a LinkedIn sender account so messages can be sent."
                : !hasLeads
                ? "Add contacts to this campaign before launching."
                : "Add at least one step to your sequence."}
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {!hasSenders && (
              <button
                type="button"
                onClick={() => navigate(`/elein/campaigns/new?edit=${campaign.id}&step=2`)}
                className="px-3 py-1.5 text-xs font-medium rounded-lg bg-foreground text-background hover:opacity-90 transition-opacity cursor-pointer"
              >
                Add Sender
              </button>
            )}
            {!hasLeads && (
              <button
                type="button"
                onClick={() => navigate(`/elein/campaigns/new?edit=${campaign.id}&step=1`)}
                className="px-3 py-1.5 text-xs font-medium rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 transition-colors cursor-pointer"
              >
                Add Contacts
              </button>
            )}
          </div>
        </div>
      )}

      {/* Active Campaign Missing Senders Warning */}
      {campaignStatus === 'ACTIVE' && !hasSenders && (
        <div className="p-4 rounded-xl bg-rose-500/10 border border-rose-500/30 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
          <div className="flex items-center gap-2 text-rose-700 dark:text-rose-300 font-medium">
            <ShieldAlert size={16} className="shrink-0" />
            <span>This campaign is active, but no LinkedIn sender is assigned. Outreach is paused until you assign one.</span>
          </div>
          <button
            type="button"
            onClick={() => navigate(`/elein/campaigns/new?edit=${campaign.id}&step=2`)}
            className="px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white font-medium shrink-0 transition-colors cursor-pointer"
          >
            Assign Sender
          </button>
        </div>
      )}

      {/* Upgrade Banner for Free Plan */}
      {!isPro && (
        <div className="p-4 rounded-xl border border-border bg-muted/30 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold text-foreground">
              {hasRestrictedNodes ? "This sequence uses Pro enrichment steps" : "Need more active campaigns?"}
            </h3>
            <p className="text-xs text-muted-foreground mt-0.5">
              {hasRestrictedNodes
                ? "Upgrade to run automated email lookup and enrichment steps."
                : "Free plan includes 1 active campaign. Upgrade to run up to 20 campaigns at once."}
            </p>
          </div>
          <button
            type="button"
            onClick={() => openPaywall({ featureName: hasRestrictedNodes ? "Enrichment & Scraping Nodes" : "Active Campaigns Limit" })}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-primary text-primary-foreground text-xs font-medium hover:bg-primary/90 transition-colors shrink-0 cursor-pointer"
          >
            <span>Upgrade</span>
            <ArrowRight size={13} />
          </button>
        </div>
      )}

      {/* 4 Minimal Stat Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        {[
          { label: "Contacts", rawValue: campaign.stats?.total_leads ?? leads.length, isPercent: false, subtext: "Total in campaign" },
          { label: "In Progress", rawValue: campaign.stats?.running ?? 0, isPercent: false, subtext: "Currently running" },
          { label: "Completed", rawValue: campaign.stats?.completed ?? 0, isPercent: false, subtext: "Finished all steps" },
          { label: "Completion Rate", rawValue: Number(((campaign.stats?.conversion_rate ?? 0) * 100).toFixed(1)), isPercent: true, subtext: "Share of contacts finished" },
        ].map((stat) => (
          <div key={stat.label} className="bg-card border border-border/80 rounded-xl p-4 sm:p-5">
            <p className="text-xs font-medium text-muted-foreground">{stat.label}</p>
            <p className="text-2xl font-semibold text-foreground tabular-nums mt-2">
              <NumberTicker value={stat.rawValue} decimalPlaces={stat.isPercent ? 1 : 0} />
              {stat.isPercent ? "%" : ""}
            </p>
            <p className="text-[11px] text-muted-foreground mt-1">{stat.subtext}</p>
          </div>
        ))}
      </div>

      {/* Main Content: Sequence (2/3 Left) + Senders (1/3 Right, compact) */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 items-start">
        {/* Sequence Card */}
        <div className="lg:col-span-2 bg-card border border-border/80 rounded-xl p-5 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold text-foreground">Sequence</h2>
              <p className="text-xs text-muted-foreground mt-0.5">
                {stepCount} {stepCount === 1 ? 'step' : 'steps'} in order
              </p>
            </div>

            <div className="flex items-center gap-2">
              <div className="inline-flex rounded-lg bg-muted/60 p-0.5 border border-border/60">
                <button
                  type="button"
                  onClick={() => setSequenceViewMode("timeline")}
                  className={cn(
                    "px-2.5 py-1 text-xs font-medium rounded-md transition-colors cursor-pointer",
                    sequenceViewMode === "timeline"
                      ? "bg-card text-foreground shadow-2xs"
                      : "text-muted-foreground hover:text-foreground"
                  )}
                >
                  Steps
                </button>
                <button
                  type="button"
                  onClick={() => setSequenceViewMode("canvas")}
                  className={cn(
                    "px-2.5 py-1 text-xs font-medium rounded-md transition-colors cursor-pointer",
                    sequenceViewMode === "canvas"
                      ? "bg-card text-foreground shadow-2xs"
                      : "text-muted-foreground hover:text-foreground"
                  )}
                >
                  Flow View
                </button>
              </div>

              <button
                type="button"
                onClick={() => navigate(`/elein/campaigns/new?edit=${campaign.id}&step=0`)}
                className="px-2.5 py-1 rounded-lg text-xs font-medium text-primary hover:bg-primary/10 transition-colors cursor-pointer"
              >
                Edit
              </button>
            </div>
          </div>

          {sequenceViewMode === "timeline" ? (
            <div className="space-y-2">
              {campaign.nodes && campaign.nodes.length > 0 ? (
                <>
                  {(() => {
                    const outCounts = new Map<string, number>()
                    for (const e of (campaign.edges || [])) {
                      if (e?.source) outCounts.set(e.source, (outCounts.get(e.source) || 0) + 1)
                    }
                    return Array.from(outCounts.values()).some((count) => count > 1)
                  })() && (
                    <div className="flex items-center justify-between px-3 py-2 rounded-lg bg-muted/40 text-xs text-muted-foreground">
                      <span>This sequence has branches. Switch to Flow View to see all paths.</span>
                      <button
                        type="button"
                        onClick={() => setSequenceViewMode("canvas")}
                        className="text-primary font-medium hover:underline shrink-0 cursor-pointer ml-2"
                      >
                        Open Flow View
                      </button>
                    </div>
                  )}

                  {campaign.nodes.map((node: any, idx: number) => {
                    const visuals = getNodeVisuals(node.type)
                    const stepTitle = formatStepLabel(node, visuals.label)
                    const rawDelay = node.data?.delay ?? node.data?.delayDays ?? node.data?.delay_days
                    const delay = typeof rawDelay === 'number' ? rawDelay : Number(rawDelay || 0)
                    const noteText =
                      node.data?.connection_note ||
                      node.data?.note ||
                      node.data?.message_body ||
                      node.data?.body ||
                      node.data?.body_template ||
                      node.data?.body_a ||
                      node.data?.message ||
                      node.data?.pitch ||
                      node.data?.content ||
                      ''

                    return (
                      <div key={node.id || idx} className="space-y-2">
                        <div className="p-3.5 rounded-lg border border-border/70 bg-background/50 flex items-start gap-3">
                          <span className="w-6 h-6 rounded-full bg-muted text-muted-foreground text-[11px] font-semibold flex items-center justify-center shrink-0 mt-0.5 tabular-nums">
                            {idx + 1}
                          </span>
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-xs font-semibold text-foreground">{stepTitle}</span>
                              <span className="text-[11px] text-muted-foreground">{visuals.channel}</span>
                            </div>
                            {noteText && (
                              <p className="mt-1.5 text-xs text-muted-foreground bg-muted/40 rounded-md px-2.5 py-2 leading-relaxed line-clamp-2">
                                {noteText}
                              </p>
                            )}
                          </div>
                        </div>

                        {idx < campaign.nodes.length - 1 && delay > 0 && (
                          <div className="flex items-center gap-1.5 pl-6 text-[11px] text-muted-foreground">
                            <Clock size={11} className="shrink-0" />
                            <span>Wait {delay} {delay === 1 ? 'day' : 'days'}</span>
                          </div>
                        )}
                      </div>
                    )
                  })}
                </>
              ) : (
                <div className="p-6 rounded-lg border border-dashed border-border text-center space-y-2">
                  <p className="text-xs font-medium text-foreground">No steps yet</p>
                  <p className="text-xs text-muted-foreground">Add your first step to start building this sequence.</p>
                  <button
                    type="button"
                    onClick={() => navigate(`/elein/campaigns/new?edit=${campaign.id}&step=0`)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 transition-colors cursor-pointer mt-1"
                  >
                    Add Steps
                  </button>
                </div>
              )}
            </div>
          ) : (
            <div className="border border-border/80 rounded-lg overflow-hidden relative h-[480px] bg-card">
              <div className="absolute inset-0 pointer-events-auto">
                <EISequenceTree readOnly={true} initialNodes={campaignTreeNodes} nodeAnalytics={nodeAnalytics} />
              </div>
            </div>
          )}
        </div>

        {/* Senders Card (Compact, aligned to top) */}
        <div className="bg-card border border-border/80 rounded-xl p-5 space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-foreground">Senders</h2>
            <Link
              to={`/elein/campaigns/new?edit=${campaign.id}&step=2`}
              className="text-xs text-primary hover:underline font-medium"
            >
              Edit
            </Link>
          </div>

          <div className="space-y-2">
            {campaign.accounts && campaign.accounts.length > 0 ? (
              campaign.accounts.map((acc: any) => {
                const liveAcc = liveAccountsMap.get(acc.id) || acc
                const accStatus = String(liveAcc?.status || '').toUpperCase()
                const isActiveFlag = liveAcc?.is_active !== false
                const isHealthy = isActiveFlag && (!accStatus || accStatus === 'CONNECTED' || accStatus === 'ACTIVE')
                const isDisconnected = !isActiveFlag || accStatus === 'DISCONNECTED' || accStatus === 'BANNED' || accStatus === 'EXPIRED'
                const dotClass = isHealthy
                  ? "bg-emerald-500"
                  : isDisconnected
                  ? "bg-destructive"
                  : "bg-amber-500"
                const statusLabel = isHealthy
                  ? "Active"
                  : isDisconnected
                  ? "Disconnected"
                  : "Needs attention"

                return (
                  <div key={acc.id} className="flex items-center gap-3 p-3 rounded-lg border border-border/60 bg-background/50">
                    <div className="w-8 h-8 rounded-full bg-muted text-foreground flex items-center justify-center font-semibold text-xs uppercase shrink-0">
                      {acc.name ? acc.name.substring(0, 2) : "LK"}
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="text-xs font-medium text-foreground truncate">{acc.name}</p>
                      <p className="text-[11px] text-muted-foreground truncate">
                        {statusLabel}
                      </p>
                    </div>
                    <span className={cn("w-2 h-2 rounded-full shrink-0", dotClass)} title={statusLabel} />
                  </div>
                )
              })
            ) : (
              <div className="p-4 rounded-lg border border-dashed border-border text-center space-y-2">
                <p className="text-xs font-medium text-foreground">No sender assigned</p>
                <p className="text-[11px] text-muted-foreground">Assign a LinkedIn account to send outreach.</p>
                <button
                  type="button"
                  onClick={() => navigate(`/elein/campaigns/new?edit=${campaign.id}&step=2`)}
                  className="inline-flex items-center px-3 py-1.5 text-xs font-medium rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 transition-colors cursor-pointer"
                >
                  Assign Sender
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Recent Activity */}
      <div className="bg-card border border-border/80 rounded-xl p-5 space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-foreground">Recent Activity</h2>
          <span className="text-xs text-muted-foreground">
            {telemetryEvents.length} {telemetryEvents.length === 1 ? 'event' : 'events'}
          </span>
        </div>

        {telemetryEvents.length > 0 ? (
          <div className="divide-y divide-border/50">
            {telemetryEvents.map((evt: any) => (
              <div
                key={evt.id}
                className="flex items-center justify-between py-2.5 first:pt-0 last:pb-0 text-xs gap-4"
              >
                <div className="min-w-0">
                  <p className="text-foreground truncate">
                    <span className="font-medium">{evt.name}</span>
                    {evt.company ? <span className="text-muted-foreground"> · {evt.company}</span> : null}
                  </p>
                  <p className="text-[11px] text-muted-foreground mt-0.5">{evt.action}</p>
                </div>
                <span className="text-[11px] text-muted-foreground shrink-0 tabular-nums">
                  {evt.time}
                </span>
              </div>
            ))}
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">
            No outreach activity yet. Step completions, replies, and errors will appear here once contacts enter the sequence.
          </p>
        )}
      </div>

      {/* Contacts Table */}
      <div className="space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-base font-semibold text-foreground">Contacts</h2>
              <span className="text-xs text-muted-foreground tabular-nums">
                {filteredLeads.length}{filteredLeads.length !== leads.length ? ` of ${leads.length}` : ''}
              </span>
            </div>
            <p className="text-xs text-muted-foreground mt-0.5">
              Track progress and inspect activity for each contact.
            </p>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <div className="relative w-56 sm:w-64">
              <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" size={14} />
              <input
                type="text"
                placeholder="Search contacts..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="w-full pl-8 pr-7 py-1.5 bg-background border border-border/70 rounded-lg text-xs text-foreground placeholder:text-muted-foreground/60 focus:outline-none focus:border-primary/50"
              />
              {search && (
                <button
                  type="button"
                  aria-label="Clear search"
                  onClick={() => setSearch("")}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground cursor-pointer"
                >
                  <X size={12} />
                </button>
              )}
            </div>

            <button
              type="button"
              onClick={handleExportCsv}
              disabled={leads.length === 0}
              className="px-3 py-1.5 rounded-lg bg-card hover:bg-muted border border-border/70 text-xs font-medium text-foreground inline-flex items-center gap-1.5 transition-colors disabled:opacity-40 cursor-pointer"
            >
              <Download size={13} />
              <span>Export</span>
            </button>

            <TableViewOptions
              density={prospectDensity}
              onDensityChange={handleProspectDensityChange}
              columns={PROSPECT_COLUMNS}
              visibleColumns={visibleProspectColumns}
              onToggleColumn={handleToggleProspectColumn}
              onResetToDefaults={handleResetProspectView}
            />
          </div>
        </div>

        {/* Status Filter Tabs */}
        <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
          {[
            { id: "all", label: "All", count: statusCounts.all },
            { id: "running", label: "In Progress", count: statusCounts.running },
            { id: "pending", label: "Pending", count: statusCounts.pending },
            { id: "completed", label: "Completed", count: statusCounts.completed },
            { id: "error", label: "Needs Attention", count: statusCounts.error },
          ].map(f => (
            <button
              type="button"
              key={f.id}
              onClick={() => setStatusFilter(f.id)}
              className={cn(
                "px-3 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap transition-colors cursor-pointer inline-flex items-center gap-1.5",
                statusFilter === f.id
                  ? "bg-foreground text-background"
                  : "bg-muted/40 text-muted-foreground hover:text-foreground hover:bg-muted/70"
              )}
            >
              <span>{f.label}</span>
              <span className="text-[11px] opacity-70 tabular-nums">{f.count}</span>
            </button>
          ))}
        </div>

        {/* Table */}
        <div className="border border-border/80 rounded-xl overflow-hidden bg-card">
          {leadsError && (
            <div className="px-4 py-3 bg-destructive/10 border-b border-destructive/25 text-xs text-destructive flex items-center justify-between gap-2">
              <span>Could not load campaign contacts.</span>
              <button type="button" onClick={() => mutateLeads()} className="underline font-medium cursor-pointer">
                Retry
              </button>
            </div>
          )}
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs whitespace-nowrap">
            <thead className="bg-muted/30 text-muted-foreground text-[11px] font-medium border-b border-border/60">
              <tr>
                <th className={cn(prospectDensityPadding)}>Contact</th>
                {visibleProspectColumns.includes('company') && (
                  <th className={cn("hidden sm:table-cell", prospectDensityPadding)}>Company</th>
                )}
                {visibleProspectColumns.includes('status') && (
                  <th className={cn("hidden sm:table-cell", prospectDensityPadding)}>Status</th>
                )}
                {visibleProspectColumns.includes('lastRun') && (
                  <th className={cn("hidden md:table-cell", prospectDensityPadding)}>Last Activity</th>
                )}
                <th className={cn("text-right", prospectDensityPadding)}>Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/50">
              {paginatedLeads.length === 0 ? (
                <tr>
                  <td colSpan={2 + visibleProspectColumns.length} className="px-6 py-12 text-center text-muted-foreground">
                    <div className="max-w-xs mx-auto space-y-2">
                      <p className="font-medium text-foreground">No contacts found</p>
                      <p className="text-xs">
                        {search || statusFilter !== "all"
                          ? "Try clearing your search or status filter."
                          : "Add contacts to this campaign to get started."}
                      </p>
                      {search || statusFilter !== "all" ? (
                        <button
                          type="button"
                          onClick={() => {
                            setSearch("")
                            setStatusFilter("all")
                          }}
                          className="text-xs text-primary font-medium hover:underline cursor-pointer"
                        >
                          Clear filters
                        </button>
                      ) : (
                        <div className="pt-1">
                          <Link
                            to={`/elein/campaigns/new?edit=${campaign.id}&step=1`}
                            className="inline-flex items-center px-3.5 py-1.5 text-xs font-medium rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 transition-colors"
                          >
                            Add Contacts
                          </Link>
                        </div>
                      )}
                    </div>
                  </td>
                </tr>
              ) : (
                paginatedLeads.map((lead: any) => {
                  const leadName = `${lead.kdm_first || ''} ${lead.kdm_last || ''}`.trim() || 'Contact'
                  const status = (lead.status || 'pending').toLowerCase()
                  return (
                    <tr
                      key={lead.id || lead.enrollment_id}
                      className="hover:bg-muted/25 transition-colors group cursor-pointer"
                      onClick={() => setSelectedLeadForTrace(lead)}
                    >
                      <td className={cn(prospectDensityPadding)}>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation()
                            setSelectedLeadForTrace(lead)
                          }}
                          aria-label={`View activity history for ${leadName}`}
                          className="flex items-center gap-3 text-left w-full focus:outline-none focus-visible:underline cursor-pointer"
                        >
                          <div className={cn(
                            "rounded-full bg-muted text-foreground flex items-center justify-center font-medium shrink-0",
                            prospectDensity === 'compact' ? "w-6 h-6 text-[11px]" : prospectDensity === 'comfortable' ? "w-9 h-9 text-sm" : "w-8 h-8 text-xs"
                          )}>
                            {(lead.kdm_first?.[0] || leadName[0] || "?").toUpperCase()}
                          </div>
                          <div className="min-w-0">
                            <p className={cn("font-medium text-foreground group-hover:text-primary transition-colors truncate", prospectDensityText)}>
                              {leadName}
                            </p>
                            <p className="text-[11px] text-muted-foreground truncate max-w-[220px]">
                              {lead.job_title || "Contact"}
                            </p>
                          </div>
                        </button>
                      </td>

                      {visibleProspectColumns.includes('company') && (
                        <td className={cn("text-muted-foreground hidden sm:table-cell", prospectDensityPadding, prospectDensityText)}>
                          {lead.company_name || "-"}
                        </td>
                      )}

                      {visibleProspectColumns.includes('status') && (
                        <td className={cn("hidden sm:table-cell", prospectDensityPadding)}>
                          <StatusPill
                            status={status === 'completed' || status === 'exited' ? 'completed' : status === 'error' || status === 'failed' ? 'failed' : status === 'running' ? 'running' : 'pending'}
                            size="xs"
                            label={lead.status || 'Pending'}
                            pulse={status === 'running'}
                          />
                        </td>
                      )}

                      {visibleProspectColumns.includes('lastRun') && (
                        <td className={cn("text-muted-foreground tabular-nums hidden md:table-cell", prospectDensityPadding, prospectDensityText)}>
                          {new Date(lead.updated_at || lead.next_run_at || new Date().toISOString()).toLocaleDateString()}
                        </td>
                      )}

                      <td className={cn("text-right", prospectDensityPadding)} onClick={(e) => e.stopPropagation()}>
                        <div className="inline-flex items-center gap-1">
                          {(() => {
                            const safeLinkedinUrl = getSafeExternalUrl(lead.linkedin_url)
                            return safeLinkedinUrl ? (
                              <a
                                href={safeLinkedinUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="p-1.5 rounded-md text-muted-foreground hover:text-foreground hover:bg-muted transition-colors"
                                title="Open LinkedIn Profile"
                                aria-label="Open LinkedIn Profile"
                              >
                                <ExternalLink size={13} />
                              </a>
                            ) : null
                          })()}

                          <button
                            type="button"
                            onClick={() => {
                              navigator.clipboard.writeText(lead.id || lead.enrollment_id || '')
                              setCopiedLeadId(lead.id || lead.enrollment_id)
                              toast.success("Contact ID copied")
                              setTimeout(() => setCopiedLeadId(null), 2000)
                            }}
                            className="p-1.5 rounded-md text-muted-foreground hover:text-foreground hover:bg-muted transition-colors cursor-pointer"
                            title="Copy Contact ID"
                            aria-label="Copy Contact ID"
                          >
                            {copiedLeadId === (lead.id || lead.enrollment_id) ? <Check size={13} className="text-emerald-500" /> : <Copy size={13} />}
                          </button>

                          <button
                            type="button"
                            onClick={() => setSelectedLeadForTrace(lead)}
                            className="px-2.5 py-1 rounded-md border border-border bg-card hover:bg-muted text-foreground text-[11px] font-medium transition-colors cursor-pointer"
                          >
                            History
                          </button>
                        </div>
                      </td>
                    </tr>
                  )
                })
              )}
            </tbody>
            </table>
          </div>

          {totalPages > 1 && (
            <div className="p-3.5 border-t border-border/60 bg-muted/10 flex items-center justify-between text-xs text-muted-foreground">
              <span>
                Showing {(currentPage - 1) * pageSize + 1}–{Math.min(currentPage * pageSize, filteredLeads.length)} of {filteredLeads.length}
              </span>

              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  aria-label="Previous page"
                  onClick={() => setCurrentPage(p => Math.max(1, p - 1))}
                  disabled={currentPage === 1}
                  className="p-1.5 rounded-md border border-border/60 bg-background hover:bg-muted disabled:opacity-40 cursor-pointer"
                >
                  <ChevronLeft size={14} />
                </button>
                <span className="px-2 tabular-nums font-medium text-foreground">
                  {currentPage} / {totalPages}
                </span>
                <button
                  type="button"
                  aria-label="Next page"
                  onClick={() => setCurrentPage(p => Math.min(totalPages, p + 1))}
                  disabled={currentPage === totalPages}
                  className="p-1.5 rounded-md border border-border/60 bg-background hover:bg-muted disabled:opacity-40 cursor-pointer"
                >
                  <ChevronRight size={14} />
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Contact Activity Drawer */}
      <AnimatePresence>
        {selectedLeadForTrace && (
          <LeadTraceDrawer
            campaignId={campaign.id}
            enrollmentId={selectedLeadForTrace.enrollment_id}
            leadName={`${selectedLeadForTrace.kdm_first || ''} ${selectedLeadForTrace.kdm_last || ''}`.trim() || 'Contact'}
            onClose={() => {
              setSelectedLeadForTrace(null)
              mutate()
              mutateLeads()
              mutateAttribution()
            }}
          />
        )}
      </AnimatePresence>
    </div>
  )
}
