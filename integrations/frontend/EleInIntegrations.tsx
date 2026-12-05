import { motion } from "motion/react"
import {
  Plug, Zap, CheckCircle2, Search, ArrowRight,
  Settings, X, Cpu, Copy, Check, Terminal, Sparkles, Key, Lock, Calendar,
  AlertCircle, AlertTriangle, RefreshCw, Trash2, Layers, Radio,
  CheckSquare, ChevronLeft, Globe, Code2, PlayCircle, ShieldCheck,
  Activity, Clock, Eye, Plus, RotateCcw, Pencil, RotateCw, Database
} from "lucide-react"
import useSWR from "swr"
import { fetcher, fetchWithAuth } from "@/lib/apiClient"
import { usePaywall } from "@/contexts/PaywallContext"
import { useWorkspace } from "@/contexts/WorkspaceContext"
import { isPaidWorkspaceTier, normalizeWorkspaceTier } from "@/lib/tierUtils"
import { toast } from "sonner"
import { useState, useMemo, useEffect } from "react"
import { useNavigate } from "react-router-dom"
import { LeadImportProvider } from "@/components/leads/LeadImportContext"
import { HubSpotImport } from "@/components/leads/methods/HubSpotImport"
import { ElesiumLogo } from "@/components/ElesiumLogo"
import { CustomSelect } from "@/components/ui/select"
import { StatusPill } from "@/components/StatusPill"

interface IntegrationItem {
  id: string
  name: string
  category: string
  description: string
  status: "connected" | "available" | "coming_soon"
  badge?: string
  filterCategory: "all" | "ai" | "crm" | "automation" | "calendar" | "security"
}

const BASE_INTEGRATIONS: IntegrationItem[] = [
  {
    id: "mcp",
    name: "Model Context Protocol (MCP)",
    category: "AI Agent Protocol",
    description: "Allow Cursor, Claude Code, and external agents to query campaign analytics, enroll leads, score ICPs, and trigger actions via stdio JSON-RPC.",
    status: "available",
    badge: "9 Tools",
    filterCategory: "ai",
  },
  {
    id: "outbound_webhooks",
    name: "Real-Time Event Webhook Streaming",
    category: "Outbound Event Pipeline",
    description: "Stream signed real-time events (lead.connected, lead.email_discovered, lead.meeting_booked, message.sent, lead.enrolled) with HMAC-SHA256 signatures, DLQ, and replay.",
    status: "available",
    badge: "HMAC-SHA256",
    filterCategory: "automation",
  },
  {
    id: "webhook",
    name: "Event-Driven Inbound Webhooks",
    category: "Inbound Intent Engine",
    description: "Real-time inbound webhook pipeline (/api/hooks/intent/{id}) to enroll leads and trigger campaigns from Apollo, 6sense, Clay, or custom pipelines.",
    status: "available",
    badge: "Intent Engine",
    filterCategory: "automation",
  },
  {
    id: "calendly",
    name: "Calendly & Cal.com",
    category: "Calendar & Meetings",
    description: "Auto-halt active outreach sequences the millisecond a prospect books a meeting via Calendly, Cal.com, HubSpot Meetings, or Acuity.",
    status: "available",
    badge: "Auto-Halt",
    filterCategory: "calendar",
  },
  {
    id: "hubspot",
    name: "HubSpot CRM",
    category: "CRM Synchronization",
    description: "Sync lists and contacts directly from HubSpot into active enrichment and campaign pipelines.",
    status: "available",
    badge: "CRM Connector",
    filterCategory: "crm",
  },
  {
    id: "zapier",
    name: "Zapier & Make.com",
    category: "Workflow Automation",
    description: "Connect 5,000+ apps to trigger Ele-in outreach sequences with REST webhook schemas and payload testing.",
    status: "available",
    badge: "REST Schemas",
    filterCategory: "automation",
  },
  {
    id: "apollo_enrichment",
    name: "Apollo.io Waterfall Trigger",
    category: "Enrichment & CRM",
    description: "Launch pre-built Apollo.io intent webhook payloads or configure workspace enrichment providers in Settings.",
    status: "available",
    badge: "Webhook Preset",
    filterCategory: "crm",
  },
  {
    id: "api_keys",
    name: "API Keys & Access Tokens",
    category: "Developer Security",
    description: "Generate, scope, inspect usage timestamps, and revoke SHA-256 tokens for MCP, Zapier, and headless pipelines.",
    status: "available",
    badge: "Key Vault",
    filterCategory: "security",
  },
]

const SAMPLE_PAYLOADS = {
  apollo: {
    name: "Apollo.io Webhook",
    payload: {
      first_name: "Satya",
      last_name: "Nadella",
      email: "satya.nadella@microsoft.com",
      linkedin_url: "https://www.linkedin.com/in/satyanadella",
      company: "Microsoft",
      title: "Chairman and CEO",
    },
  },
  sixSense: {
    name: "6sense / Demandbase Intent",
    payload: {
      first_name: "Jensen",
      last_name: "Huang",
      email: "jensen.huang@nvidia.com",
      linkedin: "https://www.linkedin.com/in/jenhsunhuang",
      company_name: "NVIDIA",
      intent_score: 94,
      stage: "Decision",
    },
  },
  zapier: {
    name: "Zapier / Make Trigger",
    payload: {
      firstName: "Lisa",
      lastName: "Su",
      work_email: "lisa.su@amd.com",
      person_linkedin_url: "https://www.linkedin.com/in/lisasu",
      organization: "Advanced Micro Devices",
    },
  },
  batch: {
    name: "Batch Lead Array",
    payload: [
      {
        first_name: "Sundar",
        last_name: "Pichai",
        email: "sundar.pichai@google.com",
        linkedin_url: "https://www.linkedin.com/in/sundarpichai",
        company: "Alphabet",
      },
      {
        first_name: "Demis",
        last_name: "Hassabis",
        email: "demis.hassabis@deepmind.com",
        linkedin_url: "https://www.linkedin.com/in/demishassabis",
        company: "Google DeepMind",
      },
    ],
  },
}

const CATEGORY_TABS = [
  { id: "all", label: "All Protocols", icon: Plug },
  { id: "ai", label: "AI & MCP Agents", icon: Cpu },
  { id: "automation", label: "Webhooks & Triggers", icon: Radio },
  { id: "calendar", label: "Booking Auto-Halt", icon: Calendar },
  { id: "crm", label: "CRM & Enrichment", icon: Database },
  { id: "security", label: "API Keys & Vault", icon: Key },
] as const

const WEBHOOK_EVENT_OPTIONS = [
  { id: "lead.connected", label: "lead.connected", desc: "LinkedIn accepted" },
  { id: "lead.replied", label: "lead.replied", desc: "Prospect reply" },
  { id: "intent.hot_detected", label: "intent.hot_detected", desc: "Social Radar >= 75" },
  { id: "lead.meeting_booked", label: "lead.meeting_booked", desc: "Calendar booking" },
  { id: "lead.email_discovered", label: "lead.email_discovered", desc: "Waterfall email match" },
  { id: "lead.enrolled", label: "lead.enrolled", desc: "Intent enroll trigger" },
  { id: "message.sent", label: "message.sent", desc: "Outreach dispatched" },
  { id: "connection.sent", label: "connection.sent", desc: "Connection invite" },
  { id: "campaign.completed", label: "campaign.completed", desc: "Sequence completed" },
  { id: "*", label: "* (All Events)", desc: "Wildcard stream" },
]

export function EleInIntegrations() {
  const navigate = useNavigate()
  const { openPaywall } = usePaywall()
  const { activeWorkspaceId } = useWorkspace()

  const [isNavOpen, setIsNavOpen] = useState(true)
  const [searchQuery, setSearchQuery] = useState("")
  const [selectedFilter, setSelectedFilter] = useState<string>("all")

  // Core SWR Data (keyed per workspace + throwing fetcher)
  const {
    data: billingData,
    error: billingError,
    mutate: mutateBilling,
  } = useSWR<{ tier?: string; tier_limits?: any }>(
    activeWorkspaceId ? ["/api/elein/workspaces/billing", activeWorkspaceId] : "/api/elein/workspaces/billing",
    (k: any) => fetcher(Array.isArray(k) ? k[0] : k),
    { revalidateOnFocus: false, shouldRetryOnError: false }
  )
  const isBillingResolved = Boolean(billingData)
  const normalizedTier = normalizeWorkspaceTier(billingData?.tier)
  const isPro = isBillingResolved && isPaidWorkspaceTier(billingData?.tier)

  const maxWebhookQuota =
    normalizedTier === "ENTERPRISE"
      ? 50
      : normalizedTier === "AGENCY"
      ? 20
      : isPro
      ? 5
      : 0

  const { data: hubspotStatus, error: hubspotError, mutate: mutateHubspot } = useSWR(
    activeWorkspaceId ? ["/api/elein/hubspot/status", activeWorkspaceId] : "/api/elein/hubspot/status",
    (k: any) => fetcher(Array.isArray(k) ? k[0] : k),
    { revalidateOnFocus: false, shouldRetryOnError: false }
  )

  const { data: apiKeysData, error: apiKeysError, mutate: mutateApiKeys } = useSWR(
    activeWorkspaceId ? ["/api/integrations/api-keys", activeWorkspaceId] : "/api/integrations/api-keys",
    (k: any) => fetcher(Array.isArray(k) ? k[0] : k),
    { revalidateOnFocus: false, shouldRetryOnError: false }
  )

  const { data: dashboardData } = useSWR(
    activeWorkspaceId ? ["/api/elein/dashboard/stats", activeWorkspaceId] : "/api/elein/dashboard/stats",
    (k: any) => fetcher(Array.isArray(k) ? k[0] : k),
    { revalidateOnFocus: false, shouldRetryOnError: false }
  )

  const { data: webhooksData, error: webhooksError, mutate: mutateWebhooks } = useSWR<{ status: string; data: any[] }>(
    activeWorkspaceId ? ["/api/webhooks", activeWorkspaceId] : "/api/webhooks",
    (k: any) => fetcher(Array.isArray(k) ? k[0] : k),
    { revalidateOnFocus: false, shouldRetryOnError: false }
  )

  const { data: bookingSecretData, mutate: mutateBookingSecret } = useSWR<{ configured: boolean; masked_secret?: string }>(
    activeWorkspaceId ? ["/api/webhooks/booking-secret", activeWorkspaceId] : "/api/webhooks/booking-secret",
    (k: any) => fetcher(Array.isArray(k) ? k[0] : k),
    { revalidateOnFocus: false, shouldRetryOnError: false }
  )

  const campaigns = dashboardData?.campaigns || dashboardData?.recent_campaigns || []
  const activeApiKeyCount = Array.isArray(apiKeysData?.data)
    ? apiKeysData.data.filter((k: any) => k.is_active).length
    : 0
  const activeWebhookCount = Array.isArray(webhooksData?.data)
    ? webhooksData.data.filter((w: any) => w.is_active).length
    : 0

  // Modals state
  const [showHubspotModal, setShowHubspotModal] = useState(false)
  const [showMcpModal, setShowMcpModal] = useState(false)
  const [showCalendlyModal, setShowCalendlyModal] = useState(false)
  const [showWebhookModal, setShowWebhookModal] = useState(false)
  const [showApiKeysModal, setShowApiKeysModal] = useState(false)
  const [showOutboundWebhooksModal, setShowOutboundWebhooksModal] = useState(false)

  // Outbound Webhook Studio State
  const [newWebhookUrl, setNewWebhookUrl] = useState("")
  const [selectedWebhookEvents, setSelectedWebhookEvents] = useState<string[]>([
    "lead.connected",
    "lead.replied",
    "lead.email_discovered",
    "lead.meeting_booked",
  ])
  const [isCreatingWebhook, setIsCreatingWebhook] = useState(false)
  const [newlyCreatedSecret, setNewlyCreatedSecret] = useState<string | null>(null)
  const [copiedNewSecret, setCopiedNewSecret] = useState(false)
  const [testingEndpointId, setTestingEndpointId] = useState<string | null>(null)
  const [testEndpointResults, setTestEndpointResults] = useState<Record<string, any>>({})
  const [observabilityEndpointId, setObservabilityEndpointId] = useState<string | null>(null)
  const [endpointToDelete, setEndpointToDelete] = useState<string | null>(null)
  const [isDeletingEndpoint, setIsDeletingEndpoint] = useState(false)
  const [editingEndpointId, setEditingEndpointId] = useState<string | null>(null)
  const [editEndpointUrl, setEditEndpointUrl] = useState("")
  const [editEndpointEvents, setEditEndpointEvents] = useState<string[]>([])
  const [isSavingEndpointEdit, setIsSavingEndpointEdit] = useState(false)
  const [rotatingEndpointId, setRotatingEndpointId] = useState<string | null>(null)

  const { data: endpointDeliveriesData, mutate: mutateDeliveries } = useSWR<{ status: string; data: any[] }>(
    observabilityEndpointId ? [`/api/webhooks/${observabilityEndpointId}/deliveries`, activeWorkspaceId] : null,
    (k: any) => fetcher(Array.isArray(k) ? k[0] : k),
    { revalidateOnFocus: false, shouldRetryOnError: false }
  )

  const [webhookStudioTab, setWebhookStudioTab] = useState<"endpoints" | "dlq" | "verifier" | "schemas">("endpoints")
  const [replayingDeliveryId, setReplayingDeliveryId] = useState<string | null>(null)
  const [retryingDlqId, setRetryingDlqId] = useState<string | null>(null)

  const { data: dlqData, mutate: mutateDlq } = useSWR<any>(
    showOutboundWebhooksModal && webhookStudioTab === "dlq"
      ? ["/api/webhooks/dead-letter-queue", activeWorkspaceId]
      : null,
    (k: any) => fetcher(Array.isArray(k) ? k[0] : k),
    { revalidateOnFocus: false, shouldRetryOnError: false }
  )
  const dlqItems = Array.isArray(dlqData?.deliveries)
    ? dlqData.deliveries
    : Array.isArray(dlqData?.data)
    ? dlqData.data
    : []

  // HMAC Verifier State
  const [verifySecret, setVerifySecret] = useState("")
  const [verifySignature, setVerifySignature] = useState("")
  const [verifyTimestamp, setVerifyTimestamp] = useState(() => Math.floor(Date.now() / 1000).toString())
  const [verifyPayload, setVerifyPayload] = useState(() =>
    JSON.stringify(
      {
        event: "lead.replied",
        data: {
          lead_id: "lead_892348",
          lead_name: "Sarah Jenkins",
          lead_email: "sarah.j@enterprise.io",
          company: "Stripe",
          sentiment: "positive",
          reply_snippet: "Thanks for reaching out! Let's talk Tuesday.",
        },
      },
      null,
      2
    )
  )
  const [verifyShowSecret, setVerifyShowSecret] = useState(false)
  const [isVerifyingSignature, setIsVerifyingSignature] = useState(false)
  const [signatureVerifyResult, setSignatureVerifyResult] = useState<any | null>(null)

  // Zapier & Make Schema State
  const [schemaEventType, setSchemaEventType] = useState("lead.replied")
  const { data: sampleSchemaData, isLoading: isLoadingSample } = useSWR<{ status: string; event: string; sample: any }>(
    showOutboundWebhooksModal ? [`/api/webhooks/sample?event=${schemaEventType}`, activeWorkspaceId] : null,
    (k: any) => fetcher(Array.isArray(k) ? k[0] : k),
    { revalidateOnFocus: false, shouldRetryOnError: false }
  )
  const [copiedSampleJson, setCopiedSampleJson] = useState(false)

  // MCP Key generation state
  const [isGeneratingKey, setIsGeneratingKey] = useState(false)
  const [generatedKey, setGeneratedKey] = useState<string | null>(null)
  const [copiedKey, setCopiedKey] = useState(false)
  const [copiedJson, setCopiedJson] = useState(false)

  // Inbound Webhook Studio State
  const [webhookCampaignId, setWebhookCampaignId] = useState("")
  const [webhookToken, setWebhookToken] = useState("")
  const [webhookPayloadType, setWebhookPayloadType] = useState<keyof typeof SAMPLE_PAYLOADS>("apollo")
  const [webhookPayloadJson, setWebhookPayloadJson] = useState(
    JSON.stringify(SAMPLE_PAYLOADS.apollo.payload, null, 2)
  )
  const [jsonValidationError, setJsonValidationError] = useState<string | null>(null)
  const [isSafeTestMode, setIsSafeTestMode] = useState(true)
  const [isTestFiring, setIsTestFiring] = useState(false)
  const [testFireResult, setTestFireResult] = useState<any | null>(null)
  const [testFireError, setTestFireError] = useState<string | null>(null)
  const [testFireLatency, setTestFireLatency] = useState<number | null>(null)
  const [copiedWebhookUrl, setCopiedWebhookUrl] = useState(false)
  const [copiedCurlSnippet, setCopiedCurlSnippet] = useState(false)

  // Calendly Booking State
  const [testBookingEmail, setTestBookingEmail] = useState("prospect.demo@enterprise.com")
  const [bookingPlatform, setBookingPlatform] = useState<"calendly" | "calcom" | "hubspot">("calendly")
  const [bookingSecretInput, setBookingSecretInput] = useState("")
  const [revealedBookingSecret, setRevealedBookingSecret] = useState<string | null>(null)
  const [isRotatingBookingSecret, setIsRotatingBookingSecret] = useState(false)
  const [isTestingBooking, setIsTestingBooking] = useState(false)
  const [bookingTestResult, setBookingTestResult] = useState<any | null>(null)
  const [copiedCalendarHook, setCopiedCalendarHook] = useState(false)

  // API Key Vault State
  const [newKeyName, setNewKeyName] = useState("Production Inbound Key")
  const [selectedScopes, setSelectedScopes] = useState<string[]>([
    "campaigns:read",
    "campaigns:write",
    "leads:read",
    "leads:write",
    "browser:execute",
  ])
  const [isCreatingVaultKey, setIsCreatingVaultKey] = useState(false)
  const [vaultGeneratedKey, setVaultGeneratedKey] = useState<string | null>(null)
  const [copiedVaultKey, setCopiedVaultKey] = useState(false)
  const [keyToRevoke, setKeyToRevoke] = useState<string | null>(null)
  const [isRevokingKey, setIsRevokingKey] = useState(false)

  // Workspace change resets modal/token/endpoint state cleanly (no leaks across tenants)
  useEffect(() => {
    setShowHubspotModal(false)
    setShowMcpModal(false)
    setShowCalendlyModal(false)
    setShowWebhookModal(false)
    setShowApiKeysModal(false)
    setShowOutboundWebhooksModal(false)
    setWebhookCampaignId("")
    setWebhookToken("")
    setGeneratedKey(null)
    setVaultGeneratedKey(null)
    setNewlyCreatedSecret(null)
    setRevealedBookingSecret(null)
    setBookingSecretInput("")
    setObservabilityEndpointId(null)
    setEditingEndpointId(null)
    setTestFireResult(null)
    setTestFireError(null)
    setBookingTestResult(null)
  }, [activeWorkspaceId])

  // Proper side-effect in useEffect (not useMemo!) for default campaign selection
  useEffect(() => {
    if (!webhookCampaignId && Array.isArray(campaigns) && campaigns.length > 0) {
      setWebhookCampaignId(campaigns[0].id)
    }
  }, [campaigns, webhookCampaignId])

  // Stack-aware Escape dismissal (topmost modal closes first)
  useEffect(() => {
    if (!showHubspotModal && !showMcpModal && !showCalendlyModal && !showWebhookModal && !showApiKeysModal && !showOutboundWebhooksModal) {
      return
    }
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return
      if (showApiKeysModal) {
        setShowApiKeysModal(false)
        setVaultGeneratedKey(null)
        setKeyToRevoke(null)
      } else if (showOutboundWebhooksModal) {
        setShowOutboundWebhooksModal(false)
        setNewlyCreatedSecret(null)
        setObservabilityEndpointId(null)
        setEditingEndpointId(null)
      } else if (showWebhookModal) {
        setShowWebhookModal(false)
      } else if (showCalendlyModal) {
        setShowCalendlyModal(false)
      } else if (showMcpModal) {
        setShowMcpModal(false)
      } else if (showHubspotModal) {
        setShowHubspotModal(false)
      }
    }
    document.addEventListener("keydown", handleEscape, true)
    return () => document.removeEventListener("keydown", handleEscape, true)
  }, [showHubspotModal, showMcpModal, showCalendlyModal, showWebhookModal, showApiKeysModal, showOutboundWebhooksModal])

  const integrations = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    return BASE_INTEGRATIONS.map((app) => {
      if (app.id === "hubspot" && hubspotStatus?.connected) {
        return { ...app, status: "connected" as const, badge: "Connected" }
      }
      if (app.id === "api_keys" && activeApiKeyCount > 0) {
        return { ...app, status: "connected" as const, badge: `${activeApiKeyCount} Active` }
      }
      if (app.id === "outbound_webhooks" && activeWebhookCount > 0) {
        return { ...app, status: "connected" as const, badge: `${activeWebhookCount} Active` }
      }
      if (app.id === "calendly" && bookingSecretData?.configured) {
        return { ...app, status: "connected" as const, badge: "Secret Armed" }
      }
      return app
    }).filter((app) => {
      const matchesSearch =
        !q ||
        app.name.toLowerCase().includes(q) ||
        app.description.toLowerCase().includes(q) ||
        app.category.toLowerCase().includes(q)
      const matchesFilter = selectedFilter === "all" || app.filterCategory === selectedFilter
      return matchesSearch && matchesFilter
    })
  }, [hubspotStatus, activeApiKeyCount, activeWebhookCount, bookingSecretData, searchQuery, selectedFilter])

  const handleConnect = (id: string) => {
    if (id === "hubspot") {
      if (isBillingResolved && !isPro) {
        openPaywall({ featureName: "HubSpot CRM Integration", minTier: "PRO" })
        toast.info("HubSpot CRM bidirectional sync requires Growth Pro.")
        return
      }
      setShowHubspotModal(true)
    } else if (id === "mcp") {
      setShowMcpModal(true)
    } else if (id === "outbound_webhooks") {
      if (isBillingResolved && !isPro) {
        openPaywall({ featureName: "Real-Time Event Webhook Streaming", minTier: "PRO" })
        toast.info("Real-Time Event Webhook streaming requires Growth Pro.")
        return
      }
      setWebhookStudioTab("endpoints")
      setShowOutboundWebhooksModal(true)
    } else if (id === "zapier") {
      if (isBillingResolved && !isPro) {
        openPaywall({ featureName: "Zapier & Make Automation Hub", minTier: "PRO" })
        toast.info("Zapier & Make workflow triggers require Growth Pro.")
        return
      }
      setWebhookStudioTab("schemas")
      setShowOutboundWebhooksModal(true)
    } else if (id === "calendly") {
      setShowCalendlyModal(true)
    } else if (id === "webhook") {
      setShowWebhookModal(true)
    } else if (id === "apollo_enrichment") {
      handleSelectPreset("apollo")
      setShowWebhookModal(true)
    } else if (id === "api_keys") {
      setShowApiKeysModal(true)
    }
  }

  const handleGenerateApiKey = async () => {
    if (isBillingResolved && !isPro) {
      openPaywall({ featureName: "MCP Server Access", minTier: "PRO" })
      toast.info("API Key generation requires Growth Pro.")
      return
    }
    setIsGeneratingKey(true)
    try {
      const res = await fetchWithAuth("/api/integrations/api-keys", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "MCP Agent Key",
          scopes: ["campaigns:read", "campaigns:write", "leads:read", "leads:write", "browser:execute"],
        }),
      })
      const json = await res.json().catch(() => ({}))
      if (res.ok && json.data?.secret_key) {
        setGeneratedKey(json.data.secret_key)
        setWebhookToken(json.data.secret_key)
        toast.success("New API key generated for MCP Server!")
        mutateApiKeys()
      } else {
        if (res.status === 402 || res.status === 403) {
          openPaywall({ featureName: "MCP Server Access", minTier: "PRO" })
        }
        toast.error(json.detail || "Failed to generate key")
      }
    } catch (e: any) {
      toast.error(e.message || "Network error generating key")
    } finally {
      setIsGeneratingKey(false)
    }
  }

  const handleCreateVaultKey = async () => {
    if (isBillingResolved && !isPro) {
      openPaywall({ featureName: "API Key Vault & Custom Scopes", minTier: "PRO" })
      toast.info("API Key generation requires Growth Pro.")
      return
    }
    if (!newKeyName.trim()) {
      toast.error("Please enter a name for the API key")
      return
    }
    setIsCreatingVaultKey(true)
    try {
      const res = await fetchWithAuth("/api/integrations/api-keys", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: newKeyName.trim(),
          scopes: selectedScopes,
        }),
      })
      const json = await res.json().catch(() => ({}))
      if (res.ok && json.data?.secret_key) {
        setVaultGeneratedKey(json.data.secret_key)
        setWebhookToken(json.data.secret_key)
        toast.success(`Key '${newKeyName}' issued!`)
        mutateApiKeys()
      } else {
        toast.error(json.detail || "Failed to issue key")
      }
    } catch (e: any) {
      toast.error(e.message || "Network error issuing key")
    } finally {
      setIsCreatingVaultKey(false)
    }
  }

  const handleRevokeKey = async (keyId: string) => {
    setIsRevokingKey(true)
    try {
      const res = await fetchWithAuth(`/api/integrations/api-keys/${keyId}`, { method: "DELETE" })
      if (res.ok) {
        toast.success("API key revoked.")
        setKeyToRevoke(null)
        mutateApiKeys()
      } else {
        const json = await res.json().catch(() => ({}))
        toast.error(json.detail || "Failed to revoke key")
      }
    } catch (e: any) {
      toast.error(e.message || "Network error revoking key")
    } finally {
      setIsRevokingKey(false)
    }
  }

  const handleCreateWebhookEndpoint = async () => {
    if (isBillingResolved && !isPro) {
      openPaywall({ featureName: "Real-Time Event Webhook Streaming", minTier: "PRO" })
      return
    }
    const cleanUrl = newWebhookUrl.trim()
    if (!cleanUrl || (!cleanUrl.startsWith("http://") && !cleanUrl.startsWith("https://"))) {
      toast.error("Webhook URL must start with https:// or http://")
      return
    }
    if (selectedWebhookEvents.length === 0) {
      toast.error("Please select at least one subscribed event")
      return
    }

    setIsCreatingWebhook(true)
    try {
      const res = await fetchWithAuth("/api/webhooks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: cleanUrl, event_types: selectedWebhookEvents }),
      })
      const json = await res.json().catch(() => ({}))
      if (res.ok && json.data) {
        setNewlyCreatedSecret(json.data.signing_secret)
        setNewWebhookUrl("")
        toast.success("Webhook endpoint created!")
        mutateWebhooks()
      } else {
        toast.error(json.detail || "Failed to create webhook endpoint")
      }
    } catch (e: any) {
      toast.error(e.message || "Network error creating webhook endpoint")
    } finally {
      setIsCreatingWebhook(false)
    }
  }

  const handleSaveEndpointEdit = async () => {
    if (!editingEndpointId) return
    const cleanUrl = editEndpointUrl.trim()
    if (!cleanUrl.startsWith("http://") && !cleanUrl.startsWith("https://")) {
      toast.error("Webhook URL must start with https:// or http://")
      return
    }
    setIsSavingEndpointEdit(true)
    try {
      const res = await fetchWithAuth(`/api/webhooks/${editingEndpointId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: cleanUrl, event_types: editEndpointEvents }),
      })
      const json = await res.json().catch(() => ({}))
      if (res.ok) {
        toast.success("Webhook endpoint updated!")
        setEditingEndpointId(null)
        mutateWebhooks()
      } else {
        toast.error(json.detail || "Failed to update webhook endpoint")
      }
    } catch (e: any) {
      toast.error(e.message || "Failed to update endpoint")
    } finally {
      setIsSavingEndpointEdit(false)
    }
  }

  const handleRotateWebhookSecret = async (endpointId: string) => {
    setRotatingEndpointId(endpointId)
    try {
      const res = await fetchWithAuth(`/api/webhooks/${endpointId}/rotate-secret`, { method: "POST" })
      const json = await res.json().catch(() => ({}))
      if (res.ok && (json.signing_secret || json.data?.signing_secret)) {
        setNewlyCreatedSecret(json.signing_secret || json.data.signing_secret)
        toast.success("Signing secret rotated! Copy the new secret above.")
      } else {
        toast.error(json.detail || json.message || "Failed to rotate signing secret")
      }
    } catch (e: any) {
      toast.error(e.message || "Network error rotating secret")
    } finally {
      setRotatingEndpointId(null)
    }
  }

  const handleToggleWebhookActive = async (ep: any) => {
    try {
      const res = await fetchWithAuth(`/api/webhooks/${ep.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ is_active: !ep.is_active }),
      })
      if (res.ok) {
        toast.success(`Webhook endpoint ${ep.is_active ? "disabled" : "activated"}`)
        mutateWebhooks()
      } else {
        const json = await res.json().catch(() => ({}))
        toast.error(json.detail || "Failed to update webhook")
      }
    } catch (e: any) {
      toast.error(e.message || "Failed to toggle webhook state")
    }
  }

  const handleDeleteWebhookEndpoint = async (endpointId: string) => {
    setIsDeletingEndpoint(true)
    try {
      const res = await fetchWithAuth(`/api/webhooks/${endpointId}`, { method: "DELETE" })
      if (res.ok) {
        toast.success("Webhook endpoint deleted")
        setEndpointToDelete(null)
        if (observabilityEndpointId === endpointId) setObservabilityEndpointId(null)
        mutateWebhooks()
      } else {
        const json = await res.json().catch(() => ({}))
        toast.error(json.detail || "Failed to delete webhook")
      }
    } catch (e: any) {
      toast.error(e.message || "Network error deleting webhook")
    } finally {
      setIsDeletingEndpoint(false)
    }
  }

  const handleTestWebhookPing = async (endpointId: string) => {
    setTestingEndpointId(endpointId)
    try {
      const res = await fetchWithAuth(`/api/webhooks/${endpointId}/test`, { method: "POST" })
      const json = await res.json().catch(() => ({}))
      setTestEndpointResults((prev) => ({ ...prev, [endpointId]: json }))
      if (json.status === "success") {
        toast.success(`Ping succeeded! HTTP ${json.status_code} in ${json.latency_ms}ms`)
      } else {
        toast.error(`Ping failed: ${json.response_body || json.message || "HTTP Error"}`)
      }
      if (observabilityEndpointId === endpointId) mutateDeliveries()
    } catch (e: any) {
      toast.error(e.message || "Failed to send test ping")
    } finally {
      setTestingEndpointId(null)
    }
  }

  const handleReplayDelivery = async (deliveryId: string) => {
    setReplayingDeliveryId(deliveryId)
    try {
      const res = await fetchWithAuth(`/api/webhooks/deliveries/${deliveryId}/replay`, { method: "POST" })
      const json = await res.json().catch(() => ({}))
      if (res.ok && json.status === "success") {
        toast.success(`Delivery replayed! HTTP ${json.status_code} (${json.latency_ms}ms)`)
      } else {
        toast.error(json.detail || json.message || "Failed to replay delivery")
      }
      mutateDeliveries()
    } catch (e: any) {
      toast.error(e.message || "Network error replaying delivery")
    } finally {
      setReplayingDeliveryId(null)
    }
  }

  const handleRetryDlqDelivery = async (deliveryId: string) => {
    setRetryingDlqId(deliveryId)
    try {
      const res = await fetchWithAuth(`/api/webhooks/deliveries/${deliveryId}/retry-dlq`, { method: "POST" })
      const json = await res.json().catch(() => ({}))
      if (res.ok) {
        toast.success("Delivery re-enqueued from DLQ!")
        mutateDlq()
      } else {
        toast.error(json.detail || json.message || "Failed to retry DLQ delivery")
      }
    } catch (e: any) {
      toast.error(e.message || "Failed to retry DLQ delivery")
    } finally {
      setRetryingDlqId(null)
    }
  }

  const handleVerifySignature = async () => {
    if (!verifySecret.trim() || !verifySignature.trim() || !verifyPayload.trim()) {
      toast.error("Provide signing secret, EleIn-Signature, and payload body.")
      return
    }
    setIsVerifyingSignature(true)
    setSignatureVerifyResult(null)
    try {
      const res = await fetchWithAuth("/api/webhooks/verify-signature", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          payload: verifyPayload,
          secret: verifySecret.trim(),
          signature: verifySignature.trim(),
          timestamp: verifyTimestamp.trim() || Math.floor(Date.now() / 1000).toString(),
          tolerance_seconds: 300,
        }),
      })
      const json = await res.json().catch(() => ({}))
      if (res.ok && json.result) {
        setSignatureVerifyResult(json.result)
        if (json.result.is_valid) {
          toast.success("Signature match verified!")
        } else {
          toast.error(json.result.error || json.result.reason || "Signature verification failed.")
        }
      } else {
        toast.error(json.detail || "Failed to verify signature")
      }
    } catch (e: any) {
      toast.error(e.message || "Network error verifying signature")
    } finally {
      setIsVerifyingSignature(false)
    }
  }

  const handleSelectPreset = (key: keyof typeof SAMPLE_PAYLOADS) => {
    setWebhookPayloadType(key)
    let payload = SAMPLE_PAYLOADS[key].payload
    if (isSafeTestMode) {
      const randomSuffix = Math.floor(1000 + Math.random() * 9000)
      if (Array.isArray(payload)) {
        payload = payload.map((p, i) => ({
          ...p,
          email: `test_lead_${randomSuffix}_${i}@elein-preview.local`,
        }))
      } else {
        payload = {
          ...payload,
          email: `test_lead_${randomSuffix}@elein-preview.local`,
        } as any
      }
    }
    setWebhookPayloadJson(JSON.stringify(payload, null, 2))
    setJsonValidationError(null)
  }

  const handleJsonChange = (val: string) => {
    setWebhookPayloadJson(val)
    try {
      JSON.parse(val)
      setJsonValidationError(null)
    } catch (err: any) {
      setJsonValidationError(err.message)
    }
  }

  const handleToggleSafeMode = () => {
    const nextSafe = !isSafeTestMode
    setIsSafeTestMode(nextSafe)
    try {
      const current = JSON.parse(webhookPayloadJson)
      const randomSuffix = Math.floor(1000 + Math.random() * 9000)
      if (nextSafe) {
        if (Array.isArray(current)) {
          setWebhookPayloadJson(
            JSON.stringify(
              current.map((item, i) => ({ ...item, email: `test_lead_${randomSuffix}_${i}@elein-preview.local` })),
              null,
              2
            )
          )
        } else {
          setWebhookPayloadJson(
            JSON.stringify({ ...current, email: `test_lead_${randomSuffix}@elein-preview.local` }, null, 2)
          )
        }
      }
    } catch {
      // ignore invalid json
    }
  }

  const webhookUrl = useMemo(() => {
    const origin = typeof window !== "undefined" ? window.location.origin : "https://app.ele-in.com"
    const campId = webhookCampaignId || "CAMPAIGN_ID"
    return `${origin}/api/hooks/intent/${campId}`
  }, [webhookCampaignId])

  const curlCommand = useMemo(() => {
    let cleanJson = webhookPayloadJson
    try {
      cleanJson = JSON.stringify(JSON.parse(webhookPayloadJson))
    } catch {
      // keep raw
    }
    const tokenPlaceholder = webhookToken.trim() || "YOUR_FULL_ELEIN_API_KEY"
    return `curl -X POST "${webhookUrl}" \\\n  -H "Content-Type: application/json" \\\n  -H "X-API-Key: ${tokenPlaceholder}" \\\n  -H "X-Webhook-Timestamp: $(date +%s)" \\\n  -d '${cleanJson}'`
  }, [webhookUrl, webhookPayloadJson, webhookToken])

  const handleTestFireWebhook = async () => {
    if (!webhookCampaignId) {
      toast.error("Please select a target campaign first")
      return
    }
    if (!webhookToken.trim()) {
      toast.error("Paste a full active API token (ele_live_...) from API Key Vault")
      return
    }
    if (jsonValidationError) {
      toast.error("Fix JSON syntax errors before firing")
      return
    }

    let parsedBody
    try {
      parsedBody = JSON.parse(webhookPayloadJson)
    } catch (e: any) {
      toast.error("Invalid JSON payload: " + e.message)
      return
    }

    setIsTestFiring(true)
    setTestFireResult(null)
    setTestFireError(null)
    const startTime = performance.now()
    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), 15000)

    try {
      const res = await fetch(`/api/hooks/intent/${webhookCampaignId}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-API-Key": webhookToken.trim(),
          "X-Webhook-Timestamp": Math.floor(Date.now() / 1000).toString(),
        },
        body: JSON.stringify(parsedBody),
        signal: controller.signal,
      })

      const elapsed = Math.round(performance.now() - startTime)
      setTestFireLatency(elapsed)
      const data = await res.json().catch(() => ({ status: res.statusText }))
      if (res.ok) {
        setTestFireResult(data)
        toast.success(`Webhook test passed! (${elapsed}ms)`)
      } else {
        const msg = data.detail || `Server returned HTTP ${res.status}`
        setTestFireError(msg)
        toast.error(`Webhook test failed (${res.status}): ${msg}`)
      }
    } catch (e: any) {
      setTestFireLatency(Math.round(performance.now() - startTime))
      setTestFireError(e.name === "AbortError" ? "Request timed out after 15s." : e.message || "Network error")
      toast.error("Failed to reach inbound webhook endpoint")
    } finally {
      clearTimeout(timeoutId)
      setIsTestFiring(false)
    }
  }

  const handleRotateBookingSecret = async () => {
    setIsRotatingBookingSecret(true)
    try {
      const res = await fetchWithAuth("/api/webhooks/booking-secret/rotate", { method: "POST" })
      const json = await res.json().catch(() => ({}))
      if (res.ok && json.secret) {
        setRevealedBookingSecret(json.secret)
        setBookingSecretInput(json.secret)
        mutateBookingSecret()
        toast.success("Booking webhook secret generated! Copy and store it now.")
      } else {
        toast.error(json.detail || "Failed to generate booking secret")
      }
    } catch (e: any) {
      toast.error(e.message || "Error generating booking secret")
    } finally {
      setIsRotatingBookingSecret(false)
    }
  }

  const handleSimulateBooking = async () => {
    if (!testBookingEmail || !testBookingEmail.includes("@")) {
      toast.error("Please enter a valid prospect email")
      return
    }
    setIsTestingBooking(true)
    setBookingTestResult(null)
    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), 12000)

    let samplePayload: any = {
      event: "invitee.created",
      email: testBookingEmail.trim().toLowerCase(),
      created_at: new Date().toISOString(),
    }
    if (bookingPlatform === "calcom") {
      samplePayload = {
        triggerEvent: "BOOKING_CREATED",
        payload: {
          attendees: [{ email: testBookingEmail.trim().toLowerCase() }],
          booking: { title: "Intro Call" },
        },
      }
    } else if (bookingPlatform === "hubspot") {
      samplePayload = { attendees: [{ email: testBookingEmail.trim().toLowerCase() }] }
    }

    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "X-Webhook-Timestamp": Math.floor(Date.now() / 1000).toString(),
      }
      if (bookingSecretInput.trim()) {
        headers["X-Webhook-Secret"] = bookingSecretInput.trim()
      }
      const res = await fetch(`/api/hooks/booking/${activeWorkspaceId || "test"}`, {
        method: "POST",
        headers,
        body: JSON.stringify(samplePayload),
        signal: controller.signal,
      })
      const data = await res.json().catch(() => ({}))
      setBookingTestResult(data)
      if (!res.ok) {
        toast.error(data.detail || `Rejected (HTTP ${res.status}): verify X-Webhook-Secret`)
      } else if (data.status === "success") {
        toast.success(`Auto-Halt Triggered for '${testBookingEmail}'!`)
      } else {
        toast.info(`Webhook received: ${data.reason || "processed"}`)
      }
    } catch (e: any) {
      toast.error(e.name === "AbortError" ? "Booking simulation timed out" : e.message || "Failed to simulate booking")
    } finally {
      clearTimeout(timeoutId)
      setIsTestingBooking(false)
    }
  }

  const mcpConfigSnippet = JSON.stringify(
    {
      mcpServers: {
        elein: {
          command: "uv",
          args: ["run", "<path-to-elein>/mcp/start.sh"],
          env: {
            ELEIN_API_KEY: generatedKey || webhookToken || "your_elein_api_key_here",
          },
        },
      },
    },
    null,
    2
  )

  const currentTab = CATEGORY_TABS.find((t) => t.id === selectedFilter) || CATEGORY_TABS[0]

  const handleKeyDownTablist = (e: React.KeyboardEvent) => {
    const idx = CATEGORY_TABS.findIndex((t) => t.id === selectedFilter)
    if (e.key === "ArrowDown") {
      e.preventDefault()
      setSelectedFilter(CATEGORY_TABS[(idx + 1) % CATEGORY_TABS.length].id)
    } else if (e.key === "ArrowUp") {
      e.preventDefault()
      setSelectedFilter(CATEGORY_TABS[(idx - 1 + CATEGORY_TABS.length) % CATEGORY_TABS.length].id)
    } else if (e.key === "Home") {
      e.preventDefault()
      setSelectedFilter(CATEGORY_TABS[0].id)
    } else if (e.key === "End") {
      e.preventDefault()
      setSelectedFilter(CATEGORY_TABS[CATEGORY_TABS.length - 1].id)
    }
  }

  const hasAnyError = billingError || hubspotError || apiKeysError || webhooksError

  return (
    <div className="flex h-full min-h-full w-full bg-background text-foreground overflow-hidden font-sans">
      {/* ─── SECONDARY SIDEBAR (CONGRUENT WITH KNOWLEDGE & SETTINGS) ─── */}
      <aside
        className={`hidden md:flex flex-col border-r border-sidebar-border bg-sidebar transition-all duration-300 ease-in-out shrink-0 z-10 ${
          isNavOpen ? "w-[240px]" : "w-16"
        }`}
      >
        <div className="h-[56px] flex items-center justify-between px-4 border-b border-sidebar-border shrink-0">
          {isNavOpen ? (
            <div className="flex items-center gap-2 font-semibold text-[13px] tracking-widest uppercase text-sidebar-foreground min-w-0">
              <ElesiumLogo size={16} />
              <span className="truncate">Integrations</span>
            </div>
          ) : (
            <button
              type="button"
              aria-label="Expand Integrations navigation"
              className="w-full flex justify-center cursor-pointer text-sidebar-foreground/80 hover:text-sidebar-foreground transition-colors"
              onClick={() => setIsNavOpen(true)}
            >
              <ElesiumLogo size={16} />
            </button>
          )}
          {isNavOpen && (
            <button
              type="button"
              onClick={() => setIsNavOpen(false)}
              className="p-1 text-sidebar-foreground/75 hover:text-sidebar-foreground transition-colors cursor-pointer"
              aria-label="Collapse Integrations navigation"
              title="Collapse Sidebar"
            >
              <ChevronLeft size={16} />
            </button>
          )}
        </div>

        <nav
          role="tablist"
          aria-orientation="vertical"
          aria-label="Integration Categories"
          onKeyDown={handleKeyDownTablist}
          className="flex-1 overflow-y-auto custom-scrollbar py-3 px-3 space-y-4"
        >
          <div className="space-y-1">
            {isNavOpen && (
              <p className="px-3 text-[11px] font-semibold text-sidebar-foreground/70 uppercase tracking-widest mb-2">
                Protocol Categories
              </p>
            )}
            <div className="space-y-[1px]">
              {CATEGORY_TABS.map((tab) => {
                const Icon = tab.icon
                const isActive = selectedFilter === tab.id
                return isNavOpen ? (
                  <button
                    key={tab.id}
                    role="tab"
                    id={`tab-${tab.id}`}
                    aria-selected={isActive}
                    tabIndex={isActive ? 0 : -1}
                    type="button"
                    onClick={() => setSelectedFilter(tab.id)}
                    className={`w-full flex items-center gap-3 px-3 py-2 rounded-lg text-xs font-medium transition-colors cursor-pointer text-left ${
                      isActive
                        ? "bg-sidebar-accent text-sidebar-foreground font-semibold"
                        : "text-sidebar-foreground/80 hover:text-sidebar-foreground hover:bg-sidebar-accent/40"
                    }`}
                  >
                    <Icon size={15} className={`shrink-0 ${isActive ? "text-primary" : "text-sidebar-foreground/80"}`} />
                    <span className="truncate">{tab.label}</span>
                  </button>
                ) : (
                  <button
                    key={tab.id}
                    role="tab"
                    id={`tab-compact-${tab.id}`}
                    aria-selected={isActive}
                    tabIndex={isActive ? 0 : -1}
                    type="button"
                    title={tab.label}
                    onClick={() => setSelectedFilter(tab.id)}
                    className={`w-full flex justify-center py-2.5 rounded-lg transition-colors cursor-pointer ${
                      isActive
                        ? "bg-sidebar-accent text-primary font-semibold"
                        : "text-sidebar-foreground/80 hover:text-sidebar-foreground hover:bg-sidebar-accent/40"
                    }`}
                  >
                    <Icon size={15} />
                  </button>
                )
              })}
            </div>
          </div>
        </nav>

        <div className="p-3 border-t border-sidebar-border shrink-0">
          {isNavOpen ? (
            <button
              type="button"
              onClick={() => navigate("/elein/settings")}
              className="w-full flex items-center gap-3 px-3 py-2 text-sidebar-foreground/80 hover:text-foreground hover:bg-sidebar-accent/40 rounded-lg transition-colors text-xs font-medium cursor-pointer"
            >
              <Settings size={15} />
              <span>Enrichment Settings</span>
            </button>
          ) : (
            <button
              type="button"
              aria-label="Open Enrichment Settings"
              onClick={() => navigate("/elein/settings")}
              className="w-full flex justify-center p-2 text-sidebar-foreground/80 hover:text-foreground hover:bg-sidebar-accent/40 rounded-lg transition-colors cursor-pointer"
            >
              <Settings size={16} />
            </button>
          )}
        </div>
      </aside>

      {/* ─── MAIN WORKSPACE CANVAS ─── */}
      <div className="flex-1 min-w-0 h-full flex flex-col overflow-hidden bg-background">
        <header className="h-[56px] border-b border-sidebar-border bg-sidebar/30 backdrop-blur-xs px-6 flex items-center justify-between gap-4 shrink-0 z-10">
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-xs font-medium text-muted-foreground">Integrations</span>
            <span className="text-muted-foreground/40 text-xs">/</span>
            <h1 className="text-xs font-semibold text-foreground tracking-tight truncate">{currentTab.label}</h1>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setShowApiKeysModal(true)}
              className="h-8 inline-flex items-center gap-1.5 px-3 rounded-lg text-xs font-medium bg-card hover:bg-muted border border-border text-foreground transition-colors cursor-pointer whitespace-nowrap"
            >
              <Key size={13} className="text-amber-500" />
              <span>API Key Vault</span>
            </button>
            <button
              type="button"
              onClick={() => setShowWebhookModal(true)}
              className="h-8 inline-flex items-center gap-1.5 px-3.5 rounded-lg text-xs font-semibold bg-primary text-primary-foreground hover:bg-primary/90 transition-colors cursor-pointer whitespace-nowrap"
            >
              <Zap size={13} />
              <span>Inbound Webhook Studio</span>
            </button>
          </div>
        </header>

        {/* Mobile Filter Strip */}
        <div className="md:hidden border-b border-sidebar-border bg-sidebar px-4 py-2.5 shrink-0">
          <div className="flex gap-1.5 overflow-x-auto pb-1 no-scrollbar">
            {CATEGORY_TABS.map((tab) => {
              const Icon = tab.icon
              const isActive = selectedFilter === tab.id
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setSelectedFilter(tab.id)}
                  className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium shrink-0 ${
                    isActive
                      ? "bg-sidebar-accent text-sidebar-foreground font-semibold"
                      : "text-sidebar-foreground/80 hover:text-sidebar-foreground"
                  }`}
                >
                  <Icon size={13} />
                  <span>{tab.label}</span>
                </button>
              )
            })}
          </div>
        </div>

        {/* Scrollable Content */}
        <div className="flex-1 min-w-0 overflow-y-auto custom-scrollbar px-6 lg:px-8 py-6 space-y-6 pb-20">
          {hasAnyError && (
            <div className="p-3.5 rounded-xl border border-destructive/30 bg-destructive/10 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 text-xs text-destructive">
                <AlertTriangle size={15} className="shrink-0" />
                <span>Some integration statuses failed to load.</span>
              </div>
              <button
                type="button"
                onClick={() => {
                  mutateBilling()
                  mutateHubspot()
                  mutateApiKeys()
                  mutateWebhooks()
                }}
                className="px-3 py-1 rounded-lg border border-destructive/30 bg-card text-xs font-semibold text-foreground hover:bg-muted cursor-pointer flex items-center gap-1"
              >
                <RefreshCw size={12} />
                <span>Retry</span>
              </button>
            </div>
          )}

          {isBillingResolved && !isPro && (
            <div className="p-4 rounded-xl border border-primary/30 bg-primary/5 flex flex-col md:flex-row md:items-center justify-between gap-4">
              <div className="flex items-start sm:items-center gap-3">
                <div className="w-10 h-10 rounded-lg bg-primary/10 border border-primary/20 flex items-center justify-center text-primary shrink-0">
                  <Cpu className="w-5 h-5" />
                </div>
                <div>
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-sm font-semibold text-foreground">Developer Protocols &amp; CRM Integrations</span>
                    <span className="text-[11px] px-2 py-0.5 rounded-full font-semibold uppercase bg-primary/10 text-primary border border-primary/20 flex items-center gap-1">
                      <Lock size={10} /> Pro Plan Feature
                    </span>
                  </div>
                  <p className="text-xs text-muted-foreground mt-1 max-w-2xl leading-relaxed">
                    Growth Pro unlocks HubSpot CRM synchronization, real-time outbound webhook streaming, and scoped API keys for MCP agents.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => openPaywall({ featureName: "HubSpot CRM & Developer Protocols", minTier: "PRO" })}
                className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-semibold bg-primary text-primary-foreground hover:bg-primary/90 transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                <span>Unlock All Integrations</span>
                <ArrowRight size={13} />
              </button>
            </div>
          )}

          {/* Search Bar */}
          <div className="flex items-center justify-between gap-3">
            <div className="relative w-full max-w-sm">
              <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search integrations & protocols..."
                aria-label="Search integrations"
                className="w-full bg-card border border-border rounded-lg pl-9 pr-8 py-2 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
              />
              {searchQuery && (
                <button
                  type="button"
                  aria-label="Clear search"
                  onClick={() => setSearchQuery("")}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground cursor-pointer"
                >
                  <X size={12} />
                </button>
              )}
            </div>
            <span className="text-xs text-muted-foreground font-mono whitespace-nowrap">
              {integrations.length} protocol{integrations.length === 1 ? "" : "s"}
            </span>
          </div>

          {/* Grid */}
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
            {integrations.map((app, i) => {
              const isGated = (app.id === "hubspot" || app.id === "outbound_webhooks" || app.id === "zapier") && isBillingResolved && !isPro
              return (
                <motion.div
                  key={app.id}
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ delay: i * 0.03 }}
                >
                  <div className="h-full flex flex-col p-6 rounded-xl border border-border bg-card hover:border-primary/40 transition-all shadow-xs">
                    <div className="flex justify-between items-start gap-2 mb-4">
                      <div className="w-11 h-11 rounded-lg border border-border bg-muted/40 flex items-center justify-center text-primary shrink-0">
                        {app.id === "mcp" ? (
                          <ElesiumLogo size={20} />
                        ) : app.id === "webhook" || app.id === "outbound_webhooks" ? (
                          <Terminal size={20} />
                        ) : app.id === "calendly" ? (
                          <Calendar size={20} />
                        ) : app.id === "api_keys" ? (
                          <Key size={20} />
                        ) : app.id === "hubspot" ? (
                          <Database size={20} />
                        ) : (
                          <Zap size={20} />
                        )}
                      </div>

                      {isGated ? (
                        <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-amber-500/10 text-amber-700 dark:text-amber-400 text-[11px] font-semibold border border-amber-500/20 whitespace-nowrap">
                          <Lock size={10} /> Pro Plan
                        </span>
                      ) : app.status === "connected" ? (
                        <StatusPill status="connected" label={app.badge || "Connected"} size="xs" pulse />
                      ) : (
                        <StatusPill status="ready" label={app.badge || "Available"} size="xs" />
                      )}
                    </div>

                    <h2 className="text-base font-bold text-foreground tracking-tight mb-1">{app.name}</h2>
                    <p className="text-[11px] font-semibold text-primary/80 mb-3 tracking-wider uppercase">{app.category}</p>
                    <p className="text-xs text-muted-foreground leading-relaxed mb-6 flex-1">{app.description}</p>

                    <div className="pt-4 border-t border-border/60 mt-auto">
                      {isGated ? (
                        <button
                          type="button"
                          onClick={() => handleConnect(app.id)}
                          className="w-full flex items-center justify-center gap-1.5 px-3 py-2 bg-primary text-primary-foreground hover:bg-primary/90 rounded-lg text-xs font-semibold transition-colors cursor-pointer"
                        >
                          <Lock size={12} /> Unlock with Pro
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => handleConnect(app.id)}
                          className="w-full flex items-center justify-center gap-1.5 px-3 py-2 bg-primary text-primary-foreground hover:bg-primary/90 rounded-lg text-xs font-semibold transition-colors cursor-pointer"
                        >
                          {app.id === "webhook"
                            ? "Open Inbound Studio"
                            : app.id === "outbound_webhooks"
                            ? "Manage Webhook Stream"
                            : app.id === "api_keys"
                            ? "Manage Key Vault"
                            : app.status === "connected"
                            ? "Manage"
                            : "Configure"}
                        </button>
                      )}
                    </div>
                  </div>
                </motion.div>
              )
            })}
          </div>
        </div>
      </div>

      {/* ── HubSpot Modal ── */}
      {showHubspotModal && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Connect HubSpot CRM"
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowHubspotModal(false)
          }}
          className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-background/80 backdrop-blur-xs"
        >
          <div className="bg-card w-full max-w-md rounded-xl border border-border shadow-2xl p-6 relative">
            <button
              type="button"
              aria-label="Close HubSpot Modal"
              onClick={() => setShowHubspotModal(false)}
              className="absolute top-4 right-4 text-muted-foreground hover:text-foreground p-1 rounded-lg hover:bg-muted cursor-pointer"
            >
              <X size={18} />
            </button>
            <LeadImportProvider>
              <HubSpotImport onClose={() => setShowHubspotModal(false)} mode="connect" />
            </LeadImportProvider>
          </div>
        </div>
      )}

      {/* ── MCP Configuration Modal ── */}
      {showMcpModal && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Model Context Protocol Server"
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowMcpModal(false)
          }}
          className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-background/80 backdrop-blur-xs"
        >
          <div className="bg-card w-full max-w-2xl rounded-xl border border-border shadow-2xl p-6 sm:p-8 relative max-h-[90vh] overflow-y-auto custom-scrollbar">
            <button
              type="button"
              aria-label="Close MCP Server Modal"
              onClick={() => setShowMcpModal(false)}
              className="absolute top-5 right-5 p-2 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted cursor-pointer"
            >
              <X size={18} />
            </button>

            <div className="flex items-center gap-3 mb-6">
              <div className="w-11 h-11 rounded-lg bg-primary/10 border border-primary/20 flex items-center justify-center text-primary">
                <ElesiumLogo size={22} />
              </div>
              <div>
                <h2 className="text-lg font-bold text-foreground">Model Context Protocol (MCP) Server</h2>
                <p className="text-xs text-muted-foreground mt-0.5">
                  Connect Cursor, Claude Code, or Codex agents to Ele-in via stdio JSON-RPC.
                </p>
              </div>
            </div>

            <div className="space-y-6">
              <div className="p-4 rounded-xl bg-muted/30 border border-border">
                <h4 className="text-xs font-bold text-foreground uppercase tracking-wider mb-2.5 flex items-center gap-1.5">
                  <Terminal size={14} className="text-primary" />
                  <span>9 Registered Native MCP Tools</span>
                </h4>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                  {[
                    "elein_list_campaigns",
                    "elein_enroll_leads",
                    "elein_get_campaign_analytics",
                    "elein_pause_campaign",
                    "elein_resume_campaign",
                    "elein_get_lead_status",
                    "elein_score_lead_icp",
                    "elein_get_person_profile",
                    "elein_send_linkedin_message",
                  ].map((t) => (
                    <div
                      key={t}
                      title={t}
                      className="text-[11px] font-mono px-2.5 py-1.5 rounded-lg bg-background border border-border text-foreground flex items-center gap-1.5 break-all"
                    >
                      <Check size={11} className="text-emerald-700 dark:text-emerald-400 shrink-0" />
                      <span>{t}</span>
                    </div>
                  ))}
                </div>
              </div>

              <div className="p-5 rounded-xl border border-border bg-muted/20">
                <div className="flex items-center justify-between mb-3 gap-2">
                  <span className="text-xs font-bold text-foreground flex items-center gap-1.5">
                    <Key size={14} className="text-amber-500" />
                    <span>Agent Authentication Key</span>
                  </span>
                  {isBillingResolved && !isPro ? (
                    <button
                      type="button"
                      onClick={() => openPaywall({ featureName: "MCP Server Access", minTier: "PRO" })}
                      className="px-3 py-1.5 bg-primary hover:bg-primary/90 text-primary-foreground text-xs font-semibold rounded-lg flex items-center gap-1.5 cursor-pointer"
                    >
                      <Lock size={12} />
                      <span>Unlock with Pro</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={handleGenerateApiKey}
                      disabled={isGeneratingKey}
                      className="px-3 py-1.5 bg-primary hover:bg-primary/90 text-primary-foreground text-xs font-semibold rounded-lg flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
                    >
                      {isGeneratingKey ? "Generating..." : "Generate New Key"}
                    </button>
                  )}
                </div>

                {generatedKey ? (
                  <div className="space-y-2">
                    <p className="text-[11px] text-amber-700 dark:text-amber-400 font-semibold">
                      Copy this key now. It will never be displayed again:
                    </p>
                    <div className="flex items-center gap-2 bg-muted p-2.5 rounded-lg border border-border font-mono text-xs">
                      <span className="flex-1 truncate text-foreground">{generatedKey}</span>
                      <button
                        type="button"
                        onClick={() => {
                          navigator.clipboard.writeText(generatedKey)
                          setCopiedKey(true)
                          toast.success("API key copied!")
                          setTimeout(() => setCopiedKey(false), 2000)
                        }}
                        className="px-2.5 py-1 rounded bg-card border border-border hover:bg-muted text-foreground text-xs font-sans font-semibold flex items-center gap-1 cursor-pointer"
                      >
                        {copiedKey ? <Check size={12} className="text-emerald-500" /> : <Copy size={12} />}
                        {copiedKey ? "Copied" : "Copy"}
                      </button>
                    </div>
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    Generate a scoped token above for your MCP client configuration.
                  </p>
                )}
              </div>

              <div>
                <div className="flex items-center justify-between mb-2">
                  <span className="text-xs font-semibold text-muted-foreground">
                    Cursor (~/.cursor/mcp.json) / Claude Desktop Configuration:
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      navigator.clipboard.writeText(mcpConfigSnippet)
                      setCopiedJson(true)
                      toast.success("Configuration snippet copied!")
                      setTimeout(() => setCopiedJson(false), 2000)
                    }}
                    className="text-xs text-primary hover:underline font-semibold flex items-center gap-1 cursor-pointer"
                  >
                    {copiedJson ? <Check size={12} /> : <Copy size={12} />}
                    {copiedJson ? "Copied JSON" : "Copy JSON"}
                  </button>
                </div>
                <pre className="p-4 rounded-xl bg-muted text-foreground text-xs font-mono overflow-x-auto border border-border">
                  {mcpConfigSnippet}
                </pre>
              </div>

              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={() => setShowMcpModal(false)}
                  className="px-5 py-2 rounded-lg bg-muted hover:bg-muted/80 text-foreground text-xs font-semibold cursor-pointer"
                >
                  Done
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ── Inbound Webhook Studio Modal ── */}
      {showWebhookModal && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Inbound Intent Webhook Studio"
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowWebhookModal(false)
          }}
          className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-background/80 backdrop-blur-xs"
        >
          <div className="bg-card w-full max-w-3xl rounded-xl border border-border shadow-2xl relative max-h-[88vh] flex flex-col overflow-hidden">
            <div className="p-6 sm:p-8 overflow-y-auto custom-scrollbar flex-1 relative">
              <button
                type="button"
                aria-label="Close Inbound Intent Webhook Studio"
                onClick={() => setShowWebhookModal(false)}
                className="absolute top-5 right-5 p-2 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted cursor-pointer"
              >
                <X size={18} />
              </button>

              <div className="flex items-center gap-3 mb-6">
                <div className="w-11 h-11 rounded-lg bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center text-emerald-700 dark:text-emerald-400">
                  <Terminal size={22} />
                </div>
                <div>
                  <h2 className="text-lg font-bold text-foreground flex items-center gap-2">
                    Inbound Intent Webhook Studio
                    <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border border-emerald-500/20">
                      X-API-Key + Timestamp Auth
                    </span>
                  </h2>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    Route leads from Apollo, 6sense, Zapier, or Clay via <code className="text-foreground">X-API-Key</code> and <code className="text-foreground">X-Webhook-Timestamp</code>.
                  </p>
                </div>
              </div>

              <div className="space-y-5">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 p-4 rounded-xl bg-muted/20 border border-border">
                  <div>
                    <label className="text-xs font-semibold text-foreground flex items-center gap-1.5 mb-1.5">
                      <Layers size={13} className="text-emerald-700 dark:text-emerald-400" />
                      <span>Target Campaign</span>
                    </label>
                    {campaigns.length === 0 ? (
                      <div className="text-xs text-amber-700 dark:text-amber-400 bg-amber-500/10 p-2.5 rounded-lg border border-amber-500/20">
                        Create a campaign first to target inbound webhooks.
                      </div>
                    ) : (
                      <CustomSelect
                        value={webhookCampaignId}
                        onValueChange={setWebhookCampaignId}
                        size="sm"
                        placeholder="Select target campaign..."
                        triggerClassName="bg-background border-border rounded-lg px-3 py-2 text-xs text-foreground"
                        options={campaigns.map((c: any) => ({
                          value: c.id,
                          label: `${c.name} (${c.status})`,
                        }))}
                      />
                    )}
                  </div>

                  <div>
                    <div className="flex items-center justify-between mb-1.5">
                      <label className="text-xs font-semibold text-foreground flex items-center gap-1.5">
                        <Key size={13} className="text-amber-500" />
                        <span>Full Workspace API Token</span>
                      </label>
                      <button
                        type="button"
                        onClick={() => setShowApiKeysModal(true)}
                        className="text-[11px] text-primary hover:underline font-semibold cursor-pointer"
                      >
                        Open Key Vault
                      </button>
                    </div>
                    <input
                      type="password"
                      value={webhookToken}
                      onChange={(e) => setWebhookToken(e.target.value)}
                      placeholder="Paste full ele_live_... token"
                      className="w-full bg-background border border-border rounded-lg px-3 py-2 text-xs font-mono text-foreground focus:outline-none focus:border-primary"
                    />
                  </div>
                </div>

                <div className="p-4 rounded-xl border border-border bg-muted/20">
                  <div className="flex items-center justify-between mb-2">
                    <span className="text-xs font-semibold text-foreground flex items-center gap-1.5">
                      <Globe size={13} className="text-emerald-700 dark:text-emerald-400" />
                      <span>POST Endpoint &amp; cURL (Header Auth)</span>
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          navigator.clipboard.writeText(webhookUrl)
                          setCopiedWebhookUrl(true)
                          toast.success("Endpoint URL copied!")
                          setTimeout(() => setCopiedWebhookUrl(false), 2000)
                        }}
                        className="text-xs text-primary hover:underline font-semibold flex items-center gap-1 cursor-pointer"
                      >
                        {copiedWebhookUrl ? <Check size={12} /> : <Copy size={12} />}
                        {copiedWebhookUrl ? "Copied URL" : "Copy URL"}
                      </button>
                      <span className="text-muted-foreground/40">|</span>
                      <button
                        type="button"
                        onClick={() => {
                          navigator.clipboard.writeText(curlCommand)
                          setCopiedCurlSnippet(true)
                          toast.success("cURL command copied!")
                          setTimeout(() => setCopiedCurlSnippet(false), 2000)
                        }}
                        className="text-xs text-primary hover:underline font-semibold flex items-center gap-1 cursor-pointer"
                      >
                        {copiedCurlSnippet ? <Check size={12} /> : <Terminal size={12} />}
                        {copiedCurlSnippet ? "Copied cURL" : "Copy cURL"}
                      </button>
                    </div>
                  </div>
                  <div className="bg-background p-2.5 rounded-lg border border-border font-mono text-xs text-foreground truncate select-all">
                    {webhookUrl}
                  </div>
                </div>

                <div className="space-y-3">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-foreground flex items-center gap-1.5">
                      <Code2 size={13} className="text-primary" />
                      <span>Payload Presets</span>
                    </span>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {(Object.keys(SAMPLE_PAYLOADS) as Array<keyof typeof SAMPLE_PAYLOADS>).map((key) => (
                        <button
                          type="button"
                          key={key}
                          onClick={() => handleSelectPreset(key)}
                          className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold transition-colors cursor-pointer ${
                            webhookPayloadType === key
                              ? "bg-primary text-primary-foreground"
                              : "bg-muted text-muted-foreground hover:text-foreground border border-border"
                          }`}
                        >
                          {SAMPLE_PAYLOADS[key].name}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="flex items-center justify-between p-2.5 rounded-lg bg-muted/30 border border-border text-xs">
                    <div className="flex items-center gap-2">
                      <ShieldCheck size={14} className={isSafeTestMode ? "text-emerald-700 dark:text-emerald-400" : "text-muted-foreground"} />
                      <span className="text-muted-foreground">
                        Safe Test Mode: uses isolated <code className="text-foreground">@elein-preview.local</code> emails
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={handleToggleSafeMode}
                      className={`px-2.5 py-0.5 rounded text-[11px] font-semibold cursor-pointer ${
                        isSafeTestMode
                          ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400 border border-emerald-500/30"
                          : "bg-muted text-muted-foreground border border-border"
                      }`}
                    >
                      {isSafeTestMode ? "Safe Mode ON" : "Off"}
                    </button>
                  </div>

                  <div>
                    <textarea
                      rows={7}
                      value={webhookPayloadJson}
                      onChange={(e) => handleJsonChange(e.target.value)}
                      className={`w-full p-3 rounded-xl bg-muted text-foreground text-xs font-mono border focus:outline-none ${
                        jsonValidationError ? "border-destructive" : "border-border focus:border-primary"
                      }`}
                    />
                    {jsonValidationError && (
                      <div className="mt-1 text-[11px] text-destructive flex items-center gap-1 font-mono">
                        <AlertCircle size={12} />
                        JSON Syntax Error: {jsonValidationError}
                      </div>
                    )}
                  </div>
                </div>

                <div className="p-4 rounded-xl bg-muted/20 border border-border space-y-3">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div>
                      <h4 className="text-xs font-bold text-foreground flex items-center gap-1.5">
                        <PlayCircle size={14} className="text-emerald-700 dark:text-emerald-400" />
                        <span>Live Test Fire</span>
                      </h4>
                      <p className="text-[11px] text-muted-foreground">
                        Sends <code className="text-foreground">X-API-Key</code> + current <code className="text-foreground">X-Webhook-Timestamp</code>.
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={handleTestFireWebhook}
                      disabled={isTestFiring || !!jsonValidationError}
                      className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-semibold bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50 cursor-pointer"
                    >
                      {isTestFiring ? <RefreshCw size={13} className="animate-spin" /> : <Zap size={13} />}
                      <span>{isTestFiring ? "Executing..." : "Test Fire Webhook"}</span>
                    </button>
                  </div>

                  {testFireResult && (
                    <div className="p-3 rounded-lg bg-emerald-500/10 border border-emerald-500/30 text-xs space-y-1">
                      <div className="flex items-center justify-between font-semibold text-emerald-700 dark:text-emerald-400">
                        <span>200 OK - Enrolled: {testFireResult.enrolled ?? 0}, Skipped: {testFireResult.skipped ?? 0}</span>
                        {testFireLatency !== null && <span className="font-mono text-[11px]">{testFireLatency}ms</span>}
                      </div>
                    </div>
                  )}

                  {testFireError && (
                    <div className="p-3 rounded-lg bg-destructive/10 border border-destructive/30 text-xs text-destructive">
                      {testFireError}
                    </div>
                  )}
                </div>
              </div>
            </div>

            <div className="flex justify-end px-6 sm:px-8 py-4 border-t border-border bg-card shrink-0">
              <button
                type="button"
                onClick={() => setShowWebhookModal(false)}
                className="px-5 py-2 rounded-lg bg-muted hover:bg-muted/80 text-foreground text-xs font-semibold cursor-pointer"
              >
                Close Studio
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Calendly / Booking Auto-Halt Modal ── */}
      {showCalendlyModal && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Calendar Booking Auto-Halt"
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowCalendlyModal(false)
          }}
          className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-background/80 backdrop-blur-xs"
        >
          <div className="bg-card w-full max-w-2xl rounded-xl border border-border shadow-2xl p-6 sm:p-8 relative max-h-[90vh] overflow-y-auto custom-scrollbar">
            <button
              type="button"
              aria-label="Close Calendar Auto-Halt Modal"
              onClick={() => setShowCalendlyModal(false)}
              className="absolute top-5 right-5 p-2 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted cursor-pointer"
            >
              <X size={18} />
            </button>

            <div className="flex items-center gap-3 mb-6">
              <div className="w-11 h-11 rounded-lg bg-sky-500/10 border border-sky-500/20 flex items-center justify-center text-sky-600 dark:text-sky-400">
                <Calendar size={22} />
              </div>
              <div>
                <h2 className="text-lg font-bold text-foreground">Calendar Booking Auto-Halt</h2>
                <p className="text-xs text-muted-foreground mt-0.5">
                  Auto-halt in-flight outreach for Calendly, Cal.com, HubSpot Meetings, and Acuity.
                </p>
              </div>
            </div>

            <div className="space-y-5">
              {/* Booking Webhook URL */}
              <div className="p-4 rounded-xl border border-border bg-muted/20 space-y-2">
                <span className="text-xs font-bold text-foreground flex items-center gap-1.5">
                  <Terminal size={13} className="text-sky-600 dark:text-sky-400" />
                  <span>Workspace Calendar Webhook URL</span>
                </span>
                <div className="flex items-center gap-2 bg-background p-2.5 rounded-lg border border-border font-mono text-xs">
                  <span className="flex-1 truncate text-foreground">
                    {typeof window !== "undefined" ? window.location.origin : ""}/api/hooks/booking/{activeWorkspaceId || "WORKSPACE_ID"}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      const url = `${typeof window !== "undefined" ? window.location.origin : ""}/api/hooks/booking/${activeWorkspaceId || "WORKSPACE_ID"}`
                      navigator.clipboard.writeText(url)
                      setCopiedCalendarHook(true)
                      toast.success("Booking webhook URL copied!")
                      setTimeout(() => setCopiedCalendarHook(false), 2000)
                    }}
                    className="px-2.5 py-1 rounded bg-muted hover:bg-muted/80 text-foreground text-xs font-sans font-semibold flex items-center gap-1 shrink-0 cursor-pointer"
                  >
                    {copiedCalendarHook ? <Check size={12} className="text-emerald-500" /> : <Copy size={12} />}
                    {copiedCalendarHook ? "Copied" : "Copy"}
                  </button>
                </div>
              </div>

              {/* Booking Signing Secret Setup & Rotation */}
              <div className="p-4 rounded-xl border border-border bg-muted/20 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <h4 className="text-xs font-bold text-foreground flex items-center gap-1.5">
                      <Key size={13} className="text-amber-500" />
                      <span>Workspace Booking Webhook Secret</span>
                    </h4>
                    <p className="text-[11px] text-muted-foreground">
                      {bookingSecretData?.configured
                        ? `Active secret: ${bookingSecretData.masked_secret || "configured"}`
                        : "Generate a signing secret to authenticate incoming calendar webhooks (X-Webhook-Secret)."}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={handleRotateBookingSecret}
                    disabled={isRotatingBookingSecret}
                    className="px-3 py-1.5 rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 text-xs font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                  >
                    <RotateCw size={12} className={isRotatingBookingSecret ? "animate-spin" : ""} />
                    <span>{bookingSecretData?.configured ? "Rotate Secret" : "Generate Secret"}</span>
                  </button>
                </div>

                {revealedBookingSecret && (
                  <div className="p-3 rounded-lg bg-amber-500/10 border border-amber-500/30 text-xs font-mono flex items-center justify-between gap-2">
                    <span className="truncate text-foreground">{revealedBookingSecret}</span>
                    <button
                      type="button"
                      onClick={() => {
                        navigator.clipboard.writeText(revealedBookingSecret)
                        toast.success("Booking secret copied!")
                      }}
                      className="px-2.5 py-1 rounded bg-card border border-border text-xs font-sans font-semibold cursor-pointer shrink-0"
                    >
                      Copy
                    </button>
                  </div>
                )}
              </div>

              {/* Live Auto-Halt Verification Simulator */}
              <div className="p-4 rounded-xl bg-muted/20 border border-border space-y-3">
                <h4 className="text-xs font-bold text-foreground flex items-center gap-1.5">
                  <PlayCircle size={14} className="text-sky-600 dark:text-sky-400" />
                  <span>Live Auto-Halt Verification Simulator</span>
                </h4>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <CustomSelect
                    value={bookingPlatform}
                    onValueChange={(val) => setBookingPlatform(val as any)}
                    size="sm"
                    triggerClassName="bg-background border-border rounded-lg px-3 py-2 text-xs text-foreground"
                    options={[
                      { value: "calendly", label: "Calendly (invitee.created)" },
                      { value: "calcom", label: "Cal.com (BOOKING_CREATED)" },
                      { value: "hubspot", label: "HubSpot Meetings" },
                    ]}
                  />
                  <input
                    type="password"
                    value={bookingSecretInput}
                    onChange={(e) => setBookingSecretInput(e.target.value)}
                    placeholder="X-Webhook-Secret (optional if unset)"
                    className="bg-background border border-border rounded-lg px-3 py-2 text-xs font-mono text-foreground focus:outline-none focus:border-primary"
                  />
                </div>

                <div className="flex flex-col sm:flex-row gap-2">
                  <input
                    type="email"
                    value={testBookingEmail}
                    onChange={(e) => setTestBookingEmail(e.target.value)}
                    placeholder="prospect@enterprise.com"
                    className="flex-1 bg-background border border-border rounded-lg px-3 py-2 text-xs text-foreground focus:outline-none focus:border-primary"
                  />
                  <button
                    type="button"
                    onClick={handleSimulateBooking}
                    disabled={isTestingBooking}
                    className="px-4 py-2 bg-primary hover:bg-primary/90 disabled:opacity-50 text-primary-foreground rounded-lg text-xs font-semibold cursor-pointer shrink-0"
                  >
                    {isTestingBooking ? "Testing..." : "Simulate Booking"}
                  </button>
                </div>

                {bookingTestResult && (
                  <div
                    className={`p-3 rounded-lg text-xs font-mono border ${
                      bookingTestResult.status === "success"
                        ? "bg-emerald-500/10 border-emerald-500/30 text-emerald-700 dark:text-emerald-400"
                        : "bg-amber-500/10 border-amber-500/30 text-amber-700 dark:text-amber-400"
                    }`}
                  >
                    {bookingTestResult.status === "success"
                      ? `Sequence Halted for Lead ID: ${bookingTestResult.lead_id}`
                      : `Status: ${bookingTestResult.status || "rejected"} (${bookingTestResult.reason || bookingTestResult.detail || ""})`}
                  </div>
                )}
              </div>

              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={() => setShowCalendlyModal(false)}
                  className="px-5 py-2 rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 text-xs font-semibold cursor-pointer"
                >
                  Done
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ── API Keys & Vault Modal ── */}
      {showApiKeysModal && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="API Key and Access Token Vault"
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              setShowApiKeysModal(false)
              setVaultGeneratedKey(null)
              setKeyToRevoke(null)
            }
          }}
          className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-background/80 backdrop-blur-xs"
        >
          <div className="bg-card w-full max-w-3xl rounded-xl border border-border shadow-2xl p-6 sm:p-8 relative max-h-[88vh] overflow-y-auto custom-scrollbar">
            <button
              type="button"
              aria-label="Close API Key Vault"
              onClick={() => {
                setShowApiKeysModal(false)
                setVaultGeneratedKey(null)
                setKeyToRevoke(null)
              }}
              className="absolute top-5 right-5 p-2 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted cursor-pointer"
            >
              <X size={18} />
            </button>

            <div className="flex items-center gap-3 mb-6">
              <div className="w-11 h-11 rounded-lg bg-primary/10 border border-primary/20 flex items-center justify-center text-primary">
                <Key size={22} />
              </div>
              <div>
                <h2 className="text-lg font-bold text-foreground">API Key &amp; Access Token Vault</h2>
                <p className="text-xs text-muted-foreground mt-0.5">
                  Cryptographically hashed SHA-256 keys for external agents, MCP, and inbound pipelines.
                </p>
              </div>
            </div>

            <div className="space-y-6">
              <div className="p-5 rounded-xl border border-border bg-muted/20 space-y-4">
                <div className="flex items-center justify-between">
                  <h4 className="text-xs font-bold text-foreground flex items-center gap-1.5">
                    <Sparkles size={13} className="text-amber-500" />
                    <span>Issue New Scoped API Key</span>
                  </h4>
                  {isBillingResolved && !isPro && (
                    <span className="text-[11px] px-2 py-0.5 rounded-full font-semibold uppercase bg-amber-500/10 text-amber-700 dark:text-amber-400 border border-amber-500/20 flex items-center gap-1">
                      <Lock size={10} /> Pro Required
                    </span>
                  )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="text-[11px] font-semibold text-muted-foreground block mb-1">Key Name</label>
                    <input
                      type="text"
                      value={newKeyName}
                      onChange={(e) => setNewKeyName(e.target.value)}
                      placeholder="e.g. Cursor MCP"
                      className="w-full bg-background border border-border rounded-lg px-3 py-2 text-xs text-foreground focus:outline-none focus:border-primary"
                    />
                  </div>
                  <div>
                    <label className="text-[11px] font-semibold text-muted-foreground block mb-1">RBAC Scopes</label>
                    <div className="flex flex-wrap gap-1.5">
                      {["campaigns:read", "campaigns:write", "leads:read", "leads:write", "browser:execute"].map((scope) => {
                        const isSelected = selectedScopes.includes(scope)
                        return (
                          <button
                            key={scope}
                            type="button"
                            onClick={() =>
                              setSelectedScopes(
                                isSelected ? selectedScopes.filter((s) => s !== scope) : [...selectedScopes, scope]
                              )
                            }
                            className={`px-2 py-1 rounded text-[11px] font-mono transition-colors cursor-pointer ${
                              isSelected
                                ? "bg-primary text-primary-foreground font-semibold"
                                : "bg-background text-muted-foreground border border-border"
                            }`}
                          >
                            {scope}
                          </button>
                        )
                      })}
                    </div>
                  </div>
                </div>

                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={handleCreateVaultKey}
                    disabled={isCreatingVaultKey || !newKeyName.trim()}
                    className="px-4 py-2 bg-primary hover:bg-primary/90 disabled:opacity-50 text-primary-foreground rounded-lg text-xs font-semibold cursor-pointer flex items-center gap-1.5"
                  >
                    <Key size={12} />
                    <span>{isCreatingVaultKey ? "Generating..." : "Issue Scoped Key"}</span>
                  </button>
                </div>

                {vaultGeneratedKey && (
                  <div className="p-4 rounded-xl bg-amber-500/10 border border-amber-500/30 space-y-2">
                    <div className="flex items-center gap-1.5 text-amber-700 dark:text-amber-400 text-xs font-bold">
                      <AlertTriangle size={14} /> Copy Secret Key Now (Shown Once)
                    </div>
                    <div className="flex items-center gap-2 bg-background p-2.5 rounded-lg border border-border font-mono text-xs">
                      <span className="flex-1 truncate text-foreground">{vaultGeneratedKey}</span>
                      <button
                        type="button"
                        onClick={() => {
                          navigator.clipboard.writeText(vaultGeneratedKey)
                          setCopiedVaultKey(true)
                          toast.success("API key copied!")
                          setTimeout(() => setCopiedVaultKey(false), 2000)
                        }}
                        className="px-2.5 py-1 rounded bg-muted hover:bg-muted/80 text-foreground text-xs font-sans font-semibold flex items-center gap-1 cursor-pointer"
                      >
                        {copiedVaultKey ? <Check size={12} className="text-emerald-500" /> : <Copy size={12} />}
                        {copiedVaultKey ? "Copied" : "Copy"}
                      </button>
                    </div>
                  </div>
                )}
              </div>

              <div className="p-4 rounded-xl bg-muted/20 border border-border space-y-3">
                <h4 className="text-xs font-bold text-foreground uppercase tracking-wider flex items-center justify-between">
                  <span>Registered Workspace Keys</span>
                  <span className="text-[11px] text-muted-foreground font-mono">{apiKeysData?.data?.length || 0} Total</span>
                </h4>

                {!apiKeysData?.data || apiKeysData.data.length === 0 ? (
                  <div className="text-xs text-muted-foreground text-center py-6">No API keys issued yet.</div>
                ) : (
                  <div className="space-y-2">
                    {apiKeysData.data.map((key: any) => (
                      <div
                        key={key.id}
                        className={`p-3 rounded-xl border flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${
                          key.is_active ? "bg-background border-border" : "bg-muted/10 border-border/40 opacity-60"
                        }`}
                      >
                        <div className="space-y-1">
                          <div className="flex items-center gap-2">
                            <span className="text-xs font-bold text-foreground">{key.name}</span>
                            <span
                              className={`text-[11px] px-2 py-0.5 rounded-full font-semibold border ${
                                key.is_active
                                  ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/20"
                                  : "bg-muted text-muted-foreground border-border"
                              }`}
                            >
                              {key.is_active ? "Active" : "Revoked"}
                            </span>
                          </div>
                          <div className="flex flex-wrap items-center gap-3 text-[11px] font-mono text-muted-foreground">
                            <span>Prefix: {key.key_prefix}•••</span>
                            <span>Created: {new Date(key.created_at).toLocaleDateString()}</span>
                            {key.last_used_at && <span>Last used: {new Date(key.last_used_at).toLocaleDateString()}</span>}
                            {key.expires_at && <span>Expires: {new Date(key.expires_at).toLocaleDateString()}</span>}
                          </div>
                          <div className="flex flex-wrap gap-1">
                            {(key.scopes || []).map((s: string) => (
                              <span key={s} className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-muted text-muted-foreground">
                                {s}
                              </span>
                            ))}
                          </div>
                        </div>

                        {key.is_active && (
                          <div className="shrink-0">
                            {keyToRevoke === key.id ? (
                              <div className="flex items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => handleRevokeKey(key.id)}
                                  disabled={isRevokingKey}
                                  className="px-2.5 py-1 bg-destructive text-destructive-foreground rounded text-[11px] font-semibold cursor-pointer"
                                >
                                  {isRevokingKey ? "Revoking..." : "Confirm"}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setKeyToRevoke(null)}
                                  className="px-2 py-1 bg-muted text-foreground rounded text-[11px] cursor-pointer"
                                >
                                  Cancel
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                onClick={() => setKeyToRevoke(key.id)}
                                className="px-2.5 py-1 bg-destructive/10 hover:bg-destructive/20 text-destructive rounded text-[11px] font-semibold cursor-pointer flex items-center gap-1"
                              >
                                <Trash2 size={12} />
                                <span>Revoke</span>
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={() => setShowApiKeysModal(false)}
                  className="px-5 py-2 rounded-lg bg-muted hover:bg-muted/80 text-foreground text-xs font-semibold cursor-pointer"
                >
                  Done
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ── Outbound Webhook Streaming & DLQ Modal ── */}
      {showOutboundWebhooksModal && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Outbound Webhook Studio and DLQ"
          onClick={(e) => {
            if (e.target === e.currentTarget) {
              setShowOutboundWebhooksModal(false)
              setNewlyCreatedSecret(null)
              setObservabilityEndpointId(null)
              setEditingEndpointId(null)
            }
          }}
          className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-background/80 backdrop-blur-xs"
        >
          <div className="relative w-full max-w-4xl max-h-[90vh] flex flex-col bg-card border border-border rounded-xl shadow-2xl overflow-hidden">
            <div className="flex items-center justify-between p-5 border-b border-border bg-muted/20">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-lg bg-primary/10 border border-primary/20 flex items-center justify-center text-primary">
                  <Radio size={18} />
                </div>
                <div>
                  <h2 className="text-base font-bold text-foreground">Outbound Webhook Studio &amp; DLQ</h2>
                  <p className="text-xs text-muted-foreground">
                    Signed HMAC-SHA256 webhooks, endpoint management, dead-letter queue retry, and Zapier/Make schemas.
                  </p>
                </div>
              </div>
              <button
                type="button"
                aria-label="Close Outbound Webhook Studio"
                onClick={() => {
                  setShowOutboundWebhooksModal(false)
                  setNewlyCreatedSecret(null)
                  setObservabilityEndpointId(null)
                  setEditingEndpointId(null)
                }}
                className="p-2 text-muted-foreground hover:text-foreground hover:bg-muted rounded-lg cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            <div className="flex items-center gap-1 px-5 pt-2 border-b border-border bg-muted/10 overflow-x-auto shrink-0">
              {[
                { id: "endpoints" as const, label: `Endpoints (${(webhooksData?.data || []).length})`, icon: Radio },
                { id: "dlq" as const, label: "Dead-Letter Queue", icon: AlertTriangle },
                { id: "verifier" as const, label: "Signature Verifier", icon: ShieldCheck },
                { id: "schemas" as const, label: "Zapier & Make Schemas", icon: Zap },
              ].map((t) => {
                const Icon = t.icon
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setWebhookStudioTab(t.id)}
                    className={`pb-2.5 px-3 text-xs font-semibold border-b-2 transition-colors flex items-center gap-1.5 cursor-pointer whitespace-nowrap ${
                      webhookStudioTab === t.id
                        ? "border-primary text-primary"
                        : "border-transparent text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    <Icon size={13} />
                    <span>{t.label}</span>
                  </button>
                )
              })}
            </div>

            <div className="flex-1 overflow-y-auto custom-scrollbar p-6 space-y-6">
              {webhookStudioTab === "endpoints" && (
                <div className="space-y-6">
                  {newlyCreatedSecret && (
                    <div className="p-4 rounded-xl bg-amber-500/10 border border-amber-500/30 space-y-2">
                      <div className="flex items-center gap-2 text-amber-700 dark:text-amber-400 text-xs font-bold">
                        <ShieldCheck size={16} />
                        <span>Signing Secret Generated - Copy Now</span>
                      </div>
                      <div className="flex items-center gap-2 bg-background p-2.5 rounded-lg border border-border font-mono text-xs">
                        <span className="flex-1 truncate text-foreground font-semibold">{newlyCreatedSecret}</span>
                        <button
                          type="button"
                          onClick={() => {
                            navigator.clipboard.writeText(newlyCreatedSecret)
                            setCopiedNewSecret(true)
                            toast.success("Signing secret copied!")
                            setTimeout(() => setCopiedNewSecret(false), 2000)
                          }}
                          className="px-3 py-1 rounded bg-muted hover:bg-muted/80 text-foreground text-xs font-sans font-semibold flex items-center gap-1.5 cursor-pointer"
                        >
                          {copiedNewSecret ? <Check size={12} className="text-emerald-500" /> : <Copy size={12} />}
                          <span>{copiedNewSecret ? "Copied" : "Copy Secret"}</span>
                        </button>
                      </div>
                    </div>
                  )}

                  <div className="p-5 rounded-xl border border-border bg-muted/20 space-y-4">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-bold uppercase tracking-wider text-foreground flex items-center gap-1.5">
                        <Plus size={14} className="text-primary" />
                        <span>Register New Endpoint</span>
                      </span>
                      <span className="text-[11px] text-muted-foreground font-mono">
                        Quota: {activeWebhookCount} / {maxWebhookQuota} Active Endpoints ({normalizedTier})
                      </span>
                    </div>

                    <div className="flex items-center gap-2">
                      <input
                        type="url"
                        placeholder="https://api.yourdomain.com/webhooks/elein"
                        value={newWebhookUrl}
                        onChange={(e) => setNewWebhookUrl(e.target.value)}
                        className="flex-1 px-3 py-2 rounded-lg bg-background border border-border text-foreground text-xs font-mono focus:outline-none focus:border-primary"
                      />
                      <button
                        type="button"
                        onClick={handleCreateWebhookEndpoint}
                        disabled={isCreatingWebhook}
                        className="px-4 py-2 bg-primary hover:bg-primary/90 text-primary-foreground text-xs font-semibold rounded-lg flex items-center gap-1.5 disabled:opacity-50 cursor-pointer shrink-0"
                      >
                        <Plus size={13} />
                        <span>{isCreatingWebhook ? "Adding..." : "Add Endpoint"}</span>
                      </button>
                    </div>

                    <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 pt-2 border-t border-border/60">
                      {WEBHOOK_EVENT_OPTIONS.map((ev) => {
                        const isSelected = selectedWebhookEvents.includes(ev.id)
                        return (
                          <button
                            key={ev.id}
                            type="button"
                            onClick={() => {
                              if (ev.id === "*") {
                                setSelectedWebhookEvents(isSelected ? [] : ["*"])
                              } else {
                                const withoutWildcard = selectedWebhookEvents.filter((x) => x !== "*")
                                setSelectedWebhookEvents(
                                  isSelected ? withoutWildcard.filter((x) => x !== ev.id) : [...withoutWildcard, ev.id]
                                )
                              }
                            }}
                            className={`p-2 rounded-lg border text-left cursor-pointer transition-colors ${
                              isSelected ? "bg-primary/10 border-primary text-foreground" : "bg-background border-border text-muted-foreground"
                            }`}
                          >
                            <div className="flex items-center gap-1.5">
                              {isSelected ? <CheckSquare size={12} className="text-primary shrink-0" /> : <div className="w-3 h-3 rounded border border-border shrink-0" />}
                              <span className="text-[11px] font-mono font-semibold truncate">{ev.label}</span>
                            </div>
                            <p className="text-[11px] text-muted-foreground truncate mt-0.5 pl-4">{ev.desc}</p>
                          </button>
                        )
                      })}
                    </div>
                  </div>

                  {/* Configured Endpoints */}
                  <div className="space-y-3">
                    {(webhooksData?.data || []).map((ep: any) => {
                      const isTesting = testingEndpointId === ep.id
                      const testRes = testEndpointResults[ep.id]
                      const isObserving = observabilityEndpointId === ep.id
                      const isEditing = editingEndpointId === ep.id

                      return (
                        <div key={ep.id} className="p-4 rounded-xl border border-border bg-background space-y-3">
                          <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                            <div className="space-y-1 min-w-0">
                              <div className="flex items-center gap-2">
                                <span className={`w-2 h-2 rounded-full shrink-0 ${ep.is_active ? "bg-emerald-500" : "bg-muted-foreground"}`} />
                                <span className="text-xs font-mono font-bold text-foreground truncate">{ep.url}</span>
                                <span className={`text-[11px] px-2 py-0.5 rounded-full font-semibold ${ep.is_active ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400" : "bg-muted text-muted-foreground"}`}>
                                  {ep.is_active ? "Active" : "Disabled"}
                                </span>
                              </div>
                              <div className="flex flex-wrap gap-1 mt-1">
                                {(ep.event_types || []).map((t: string) => (
                                  <span key={t} className="text-[11px] font-mono px-2 py-0.5 rounded bg-muted text-muted-foreground">
                                    {t}
                                  </span>
                                ))}
                              </div>
                            </div>

                            <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                              <button
                                type="button"
                                onClick={() => handleTestWebhookPing(ep.id)}
                                disabled={isTesting || !ep.is_active}
                                className="px-2.5 py-1.5 bg-primary/10 text-primary border border-primary/20 rounded-lg text-xs font-semibold flex items-center gap-1 cursor-pointer disabled:opacity-50"
                              >
                                <PlayCircle size={12} />
                                <span>{isTesting ? "Pinging..." : "Test"}</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => setObservabilityEndpointId(isObserving ? null : ep.id)}
                                className="px-2.5 py-1.5 bg-muted hover:bg-muted/80 text-foreground rounded-lg text-xs font-semibold flex items-center gap-1 cursor-pointer"
                              >
                                <Activity size={12} />
                                <span>{isObserving ? "Hide" : "Deliveries"}</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  if (isEditing) {
                                    setEditingEndpointId(null)
                                  } else {
                                    setEditingEndpointId(ep.id)
                                    setEditEndpointUrl(ep.url || "")
                                    setEditEndpointEvents(Array.isArray(ep.event_types) ? ep.event_types : ["*"])
                                  }
                                }}
                                className="p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted cursor-pointer"
                                aria-label="Edit endpoint"
                                title="Edit URL & Events"
                              >
                                <Pencil size={13} />
                              </button>
                              <button
                                type="button"
                                onClick={() => handleRotateWebhookSecret(ep.id)}
                                disabled={rotatingEndpointId === ep.id}
                                className="p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted cursor-pointer disabled:opacity-50"
                                aria-label="Rotate signing secret"
                                title="Rotate Signing Secret"
                              >
                                <RotateCw size={13} className={rotatingEndpointId === ep.id ? "animate-spin" : ""} />
                              </button>
                              <button
                                type="button"
                                onClick={() => handleToggleWebhookActive(ep)}
                                className="p-1.5 rounded-lg hover:bg-muted cursor-pointer"
                                aria-label={ep.is_active ? "Disable endpoint" : "Enable endpoint"}
                                title={ep.is_active ? "Disable" : "Activate"}
                              >
                                <Radio size={13} className={ep.is_active ? "text-emerald-500" : "text-muted-foreground"} />
                              </button>
                              {endpointToDelete === ep.id ? (
                                <div className="flex items-center gap-1">
                                  <button
                                    type="button"
                                    onClick={() => handleDeleteWebhookEndpoint(ep.id)}
                                    disabled={isDeletingEndpoint}
                                    className="px-2 py-1 bg-destructive text-destructive-foreground rounded text-[11px] font-semibold cursor-pointer"
                                  >
                                    Confirm
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setEndpointToDelete(null)}
                                    className="px-1.5 py-1 bg-muted text-foreground rounded text-[11px] cursor-pointer"
                                  >
                                    Cancel
                                  </button>
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => setEndpointToDelete(ep.id)}
                                  className="p-1.5 text-muted-foreground hover:text-destructive hover:bg-destructive/10 rounded-lg cursor-pointer"
                                  aria-label="Delete endpoint"
                                >
                                  <Trash2 size={13} />
                                </button>
                              )}
                            </div>
                          </div>

                          {isEditing && (
                            <div className="p-3 rounded-lg bg-muted/30 border border-border space-y-3">
                              <input
                                type="url"
                                value={editEndpointUrl}
                                onChange={(e) => setEditEndpointUrl(e.target.value)}
                                className="w-full px-3 py-1.5 rounded bg-background border border-border text-xs font-mono text-foreground"
                              />
                              <div className="flex justify-end gap-2">
                                <button
                                  type="button"
                                  onClick={() => setEditingEndpointId(null)}
                                  className="px-3 py-1 text-xs text-muted-foreground cursor-pointer"
                                >
                                  Cancel
                                </button>
                                <button
                                  type="button"
                                  onClick={handleSaveEndpointEdit}
                                  disabled={isSavingEndpointEdit}
                                  className="px-3 py-1 rounded bg-primary text-primary-foreground text-xs font-semibold cursor-pointer"
                                >
                                  {isSavingEndpointEdit ? "Saving..." : "Save Endpoint"}
                                </button>
                              </div>
                            </div>
                          )}

                          {testRes && (
                            <div className="p-3 rounded-lg bg-muted/30 border border-border text-xs space-y-1">
                              <div className="flex items-center justify-between">
                                <span className="font-mono font-semibold text-foreground">
                                  HTTP {testRes.status_code || "ERR"} ({testRes.latency_ms}ms)
                                </span>
                              </div>
                              <pre className="p-2 rounded bg-muted text-foreground font-mono text-[11px] overflow-x-auto">
                                {testRes.response_body || "(Empty response)"}
                              </pre>
                            </div>
                          )}

                          {isObserving && (
                            <div className="p-3 rounded-lg bg-muted/20 border border-border space-y-2">
                              {!endpointDeliveriesData?.data?.length ? (
                                <p className="text-[11px] text-muted-foreground">No deliveries recorded yet.</p>
                              ) : (
                                endpointDeliveriesData.data.map((d: any) => (
                                  <div key={d.id} className="flex items-center justify-between p-2 rounded bg-background border border-border text-[11px] font-mono gap-2">
                                    <span className="truncate">
                                      <strong>{d.event_type}</strong> ({d.status_code || "---"}): {d.delivery_status}
                                    </span>
                                    <button
                                      type="button"
                                      onClick={() => handleReplayDelivery(d.id)}
                                      disabled={replayingDeliveryId === d.id}
                                      className="px-2 py-0.5 rounded bg-primary/10 text-primary border border-primary/20 font-semibold flex items-center gap-1 cursor-pointer shrink-0"
                                    >
                                      <RotateCcw size={10} />
                                      <span>{replayingDeliveryId === d.id ? "Replaying..." : "Replay"}</span>
                                    </button>
                                  </div>
                                ))
                              )}
                            </div>
                          )}
                        </div>
                      )
                    })}
                  </div>
                </div>
              )}

              {webhookStudioTab === "dlq" && (
                <div className="space-y-4">
                  <div className="flex items-center justify-between">
                    <div>
                      <h3 className="text-sm font-bold text-foreground">Dead-Letter Queue (Failed Deliveries)</h3>
                      <p className="text-xs text-muted-foreground">Quarantined webhook deliveries eligible for manual retry.</p>
                    </div>
                    <button
                      type="button"
                      onClick={() => mutateDlq()}
                      className="px-3 py-1.5 rounded-lg border border-border bg-card hover:bg-muted text-xs font-semibold flex items-center gap-1 cursor-pointer"
                    >
                      <RefreshCw size={12} /> Refresh
                    </button>
                  </div>

                  {dlqItems.length === 0 ? (
                    <div className="p-8 text-center rounded-xl border border-dashed border-border bg-muted/20 text-xs text-muted-foreground">
                      Dead-letter queue is empty.
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {dlqItems.map((item: any) => (
                        <div key={item.id} className="p-3 rounded-xl border border-border bg-background flex items-center justify-between gap-3 text-xs">
                          <div className="min-w-0">
                            <div className="font-mono font-semibold text-foreground truncate">
                              {item.event_type} • HTTP {item.status_code || "ERR"}
                            </div>
                            <div className="text-[11px] text-muted-foreground truncate">
                              Attempts: {item.attempt_count} • {item.response_body || item.error_message || "Delivery failed"}
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => handleRetryDlqDelivery(item.id)}
                            disabled={retryingDlqId === item.id}
                            className="px-3 py-1.5 rounded-lg bg-primary text-primary-foreground text-xs font-semibold cursor-pointer shrink-0 disabled:opacity-50"
                          >
                            {retryingDlqId === item.id ? "Retrying..." : "Retry Now"}
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {webhookStudioTab === "verifier" && (
                <div className="space-y-4">
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label className="text-xs font-semibold text-foreground">Signing Secret</label>
                        {newlyCreatedSecret && (
                          <button type="button" onClick={() => setVerifySecret(newlyCreatedSecret)} className="text-[11px] text-primary hover:underline cursor-pointer">
                            Use Latest Secret
                          </button>
                        )}
                      </div>
                      <div className="relative">
                        <input
                          type={verifyShowSecret ? "text" : "password"}
                          value={verifySecret}
                          onChange={(e) => setVerifySecret(e.target.value)}
                          placeholder="whsec_..."
                          className="w-full pl-3 pr-9 py-2 rounded-lg bg-background border border-border text-xs font-mono text-foreground"
                        />
                        <button
                          type="button"
                          aria-label="Toggle secret visibility"
                          onClick={() => setVerifyShowSecret(!verifyShowSecret)}
                          className="absolute right-2.5 top-2 text-muted-foreground hover:text-foreground cursor-pointer"
                        >
                          <Eye size={14} />
                        </button>
                      </div>
                    </div>
                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label className="text-xs font-semibold text-foreground">EleIn-Timestamp (Unix)</label>
                        <button
                          type="button"
                          onClick={() => setVerifyTimestamp(Math.floor(Date.now() / 1000).toString())}
                          className="text-[11px] text-primary hover:underline cursor-pointer"
                        >
                          Set Current Epoch
                        </button>
                      </div>
                      <input
                        type="text"
                        value={verifyTimestamp}
                        onChange={(e) => setVerifyTimestamp(e.target.value)}
                        className="w-full px-3 py-2 rounded-lg bg-background border border-border text-xs font-mono text-foreground"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="text-xs font-semibold text-foreground block mb-1">EleIn-Signature Header</label>
                    <input
                      type="text"
                      value={verifySignature}
                      onChange={(e) => setVerifySignature(e.target.value)}
                      placeholder="sha256=... or raw hex"
                      className="w-full px-3 py-2 rounded-lg bg-background border border-border text-xs font-mono text-foreground"
                    />
                  </div>

                  <div>
                    <label className="text-xs font-semibold text-foreground block mb-1">Raw Request Body (JSON)</label>
                    <textarea
                      rows={6}
                      value={verifyPayload}
                      onChange={(e) => setVerifyPayload(e.target.value)}
                      className="w-full p-3 rounded-xl bg-muted text-foreground border border-border font-mono text-xs resize-none"
                    />
                  </div>

                  <button
                    type="button"
                    onClick={handleVerifySignature}
                    disabled={isVerifyingSignature}
                    className="px-5 py-2 bg-primary hover:bg-primary/90 text-primary-foreground text-xs font-semibold rounded-lg flex items-center gap-2 disabled:opacity-50 cursor-pointer"
                  >
                    <ShieldCheck size={14} />
                    <span>{isVerifyingSignature ? "Verifying..." : "Verify Signature"}</span>
                  </button>

                  {signatureVerifyResult && (
                    <div
                      className={`p-4 rounded-xl border space-y-2 ${
                        signatureVerifyResult.is_valid
                          ? "bg-emerald-500/10 border-emerald-500/30"
                          : "bg-destructive/10 border-destructive/30"
                      }`}
                    >
                      <div className="flex items-center justify-between text-xs font-mono font-bold">
                        <span className={signatureVerifyResult.is_valid ? "text-emerald-700 dark:text-emerald-400" : "text-destructive"}>
                          {signatureVerifyResult.is_valid ? "SIGNATURE VALID" : "SIGNATURE INVALID"}
                        </span>
                        {(signatureVerifyResult.timestamp_drift_seconds ?? signatureVerifyResult.drift_seconds) !== undefined && (
                          <span className="text-muted-foreground">
                            Drift: {signatureVerifyResult.timestamp_drift_seconds ?? signatureVerifyResult.drift_seconds}s
                          </span>
                        )}
                      </div>
                      {(signatureVerifyResult.error || signatureVerifyResult.reason) && (
                        <p className="text-xs text-foreground">{signatureVerifyResult.error || signatureVerifyResult.reason}</p>
                      )}
                      <div className="space-y-1 text-[11px] font-mono">
                        <div>Expected: {signatureVerifyResult.expected_signature || signatureVerifyResult.computed_signature || "N/A"}</div>
                        <div>Provided: {signatureVerifyResult.provided_signature || "N/A"}</div>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {webhookStudioTab === "schemas" && (
                <div className="space-y-4">
                  <div className="flex flex-wrap gap-2">
                    {[
                      { id: "lead.replied", label: "lead.replied", badge: "Response Detected" },
                      { id: "intent.hot_detected", label: "intent.hot_detected", badge: "Social Radar Hot" },
                      { id: "lead.meeting_booked", label: "lead.meeting_booked", badge: "Calendar Booking" },
                      { id: "lead.connected", label: "lead.connected", badge: "Invite Accepted" },
                      { id: "lead.email_discovered", label: "lead.email_discovered", badge: "Waterfall Match" },
                      { id: "lead.enrolled", label: "lead.enrolled", badge: "Campaign Enroll" },
                      { id: "message.sent", label: "message.sent", badge: "Outreach Dispatched" },
                    ].map((ev) => (
                      <button
                        key={ev.id}
                        type="button"
                        onClick={() => setSchemaEventType(ev.id)}
                        className={`px-3 py-1.5 rounded-lg text-xs font-mono font-semibold flex items-center gap-1.5 cursor-pointer border ${
                          schemaEventType === ev.id
                            ? "bg-primary/10 text-primary border-primary/40"
                            : "bg-muted/40 text-muted-foreground border-border hover:text-foreground"
                        }`}
                      >
                        <span>{ev.label}</span>
                        <span className="text-[11px] px-1.5 py-0.5 rounded bg-background font-sans">{ev.badge}</span>
                      </button>
                    ))}
                  </div>

                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-foreground">Sample Payload ({schemaEventType})</span>
                    <button
                      type="button"
                      onClick={() => {
                        navigator.clipboard.writeText(JSON.stringify(sampleSchemaData?.sample || {}, null, 2))
                        setCopiedSampleJson(true)
                        toast.success("Sample JSON copied!")
                        setTimeout(() => setCopiedSampleJson(false), 2000)
                      }}
                      className="px-3 py-1 rounded bg-muted text-foreground text-xs font-semibold flex items-center gap-1 cursor-pointer"
                    >
                      {copiedSampleJson ? <Check size={12} className="text-emerald-500" /> : <Copy size={12} />}
                      <span>{copiedSampleJson ? "Copied" : "Copy Sample JSON"}</span>
                    </button>
                  </div>

                  <pre className="p-4 rounded-xl bg-muted text-foreground font-mono text-xs max-h-72 overflow-y-auto custom-scrollbar border border-border">
                    {isLoadingSample ? "// Loading event schema..." : JSON.stringify(sampleSchemaData?.sample || {}, null, 2)}
                  </pre>
                </div>
              )}
            </div>

            <div className="flex justify-end px-5 py-4 border-t border-border bg-card shrink-0">
              <button
                type="button"
                onClick={() => {
                  setShowOutboundWebhooksModal(false)
                  setNewlyCreatedSecret(null)
                  setObservabilityEndpointId(null)
                  setEditingEndpointId(null)
                }}
                className="px-5 py-2 rounded-lg bg-muted hover:bg-muted/80 text-foreground text-xs font-semibold cursor-pointer"
              >
                Done
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
