import { useState, useMemo, useEffect, useCallback } from "react"
import { motion, AnimatePresence } from "motion/react"
import useSWR from "swr"
import { fetcher, fetchWithAuth, getActiveWorkspaceId } from "@/lib/apiClient"
import { toast } from "sonner"
import { friendlyToast } from "../../components/FriendlyError"
import { useNavigate } from "react-router-dom"
import {
  LayoutTemplate, Search, Copy, User, Download, Clock,
  ArrowRight, Layers, Eye, Trash2, FileCode, TrendingUp,
  X, Info, Flame, MessageSquare, Mail, UserCheck, Globe,
  Plus, Pencil, ChevronLeft, AlertTriangle, RefreshCw, Loader2
} from "lucide-react"
import { ElesiumLogo } from "@/components/ElesiumLogo"
import { ConfirmModal } from "@/components/ConfirmModal"
import { CustomSelect } from "@/components/ui/select"
import { HR_TEMPLATES, TEMPLATE_TAGS, TEMPLATE_TAG_LABELS, type EITemplate } from "@/lib/eiTemplates"
import { useTemplatesStore, validateSpintax } from "@campaigns/eiTemplatesStore"
import { useHRTreeStore, dagToTree } from "@campaigns/eiTreeStore"
import { setStoredDraft } from "@campaigns/eiCampaignDraftUtils"

interface ServerTemplateItem {
  id: string
  name: string
  description: string
  status?: "private" | "pending" | "public"
  difficulty?: "beginner" | "intermediate" | "advanced"
  tags?: string[]
  downloads?: number
  created_at?: string
  nodes?: any[]
  edges?: any[]
  nodes_json?: any[]
  edges_json?: any[]
  connection_rate?: number
  reply_rate?: number
  is_server?: boolean
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const DEFAULT_CUSTOM_NODES = [
  {
    id: "custom_1",
    type: "connection_request",
    position: { x: 250, y: 100 },
    data: {
      delay: 0,
      delayUnit: "days",
      note_strategy: "Fixed note",
      note: "Hi {{first_name | fallback: there}}, came across your work at {{company | fallback: your company}} and would love to connect.",
      withdraw_enabled: true,
      withdraw_days: 14,
    },
  },
  {
    id: "custom_2",
    type: "send_message",
    position: { x: 250, y: 280 },
    data: {
      delay: 1,
      delayUnit: "days",
      body: "Thanks for connecting, {{first_name | fallback: there}}! Happy to share how similar teams streamline outbound.",
    },
  },
]

const DEFAULT_CUSTOM_EDGES = [
  { id: "e_custom_1_2", source: "custom_1", target: "custom_2", sourceHandle: "Accepted" },
]

function sanitizeTemplateForExport(template: EITemplate) {
  const scrub = (val: unknown): unknown => {
    if (typeof val === "string") {
      return val.replace(/https?:\/\/[^\s"'<>]+/gi, "https://example.com")
    }
    if (Array.isArray(val)) return val.map(scrub)
    if (val && typeof val === "object") {
      const out: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(val)) {
        if (/secret|token|password|api_?key/i.test(k)) continue
        out[k] = scrub(v)
      }
      return out
    }
    return val
  }
  return {
    name: template.name,
    description: template.description,
    difficulty: template.difficulty,
    tags: template.tags,
    nodes: scrub(template.nodes || []),
    edges: template.edges || [],
  }
}

function getNodeIcon(type: string) {
  switch (type) {
    case "connection_request":
    case "connection_no_note":
    case "connection_ai_note":
      return <UserCheck size={14} className="text-emerald-700 dark:text-emerald-400" />
    case "send_message":
    case "send_message_ab":
    case "send_ai_message":
    case "wait_for_reply":
      return <MessageSquare size={14} className="text-primary" />
    case "send_email":
    case "find_email":
    case "seamless_identity_matching":
    case "zero_cost_discovery":
      return <Mail size={14} className="text-amber-700 dark:text-amber-400" />
    default:
      return <Layers size={14} className="text-blue-600 dark:text-blue-400" />
  }
}

function getNodeLabel(type: string, data?: any) {
  if (data?.label) return data.label
  switch (type) {
    case "connection_request":
      return "Connection Request"
    case "connection_no_note":
      return "Blank Connection Request"
    case "connection_ai_note":
      return "AI Connection Note"
    case "send_message":
      return "Send Personalized Message"
    case "send_message_ab":
      return "A/B Test Message"
    case "send_ai_message":
      return "AI Message Step"
    case "send_email":
      return "Work Email Touchpoint"
    case "find_email":
      return "Find Work Email"
    case "view_profile":
      return "View Profile"
    case "like_post":
      return "Like Recent Post"
    case "comment_on_post":
      return "Leave Strategic Comment"
    case "if_connected":
      return "If Connected Branch"
    case "wait_for_reply":
      return "Wait for Reply (Auto-Halt)"
    case "seamless_identity_matching":
      return "Identity Match & Email Discovery"
    case "zero_cost_discovery":
      return "Zero-Cost SMTP Discovery"
    case "icp_score_gate":
      return "ICP Score Qualification Gate"
    case "sequence_end":
      return "Sequence Exit"
    default:
      return type.replace(/_/g, " ")
  }
}

function extractNodeCopyBlocks(node: any): Array<{ label: string; text: string }> {
  const data = node?.data || {}
  const blocks: Array<{ label: string; text: string }> = []
  const subject = data.subject_template || data.subject
  if (subject) blocks.push({ label: "Email Subject", text: String(subject) })
  const note = data.note || data.invite_note
  if (note) blocks.push({ label: "Connection Note", text: String(note) })
  const primary = data.body_template || data.body || data.message || data.body_a
  if (primary) blocks.push({ label: data.body_b || data.variant_b ? "Variant A" : "Message Body", text: String(primary) })
  const varB = data.body_b || data.variant_b
  if (varB) blocks.push({ label: "Variant B", text: String(varB) })
  const prompt = data.pitch || data.prompt || data.comment
  if (prompt) blocks.push({ label: "AI Prompt / Comment", text: String(prompt) })
  const fallback = data.fallback_message || data.fallback
  if (fallback) blocks.push({ label: "Fallback", text: String(fallback) })
  return blocks
}

function getBranchSummary(type: string): Array<{ label: string; tone: string; desc: string }> {
  if (type === "if_connected" || type === "connection_request" || type === "connection_no_note") {
    return [
      { label: "Accepted", tone: "text-emerald-700 dark:text-emerald-400", desc: "Follow up via LinkedIn message" },
      { label: "Not Accepted Yet", tone: "text-amber-700 dark:text-amber-400", desc: "Fallback or auto-withdraw" },
    ]
  }
  if (type === "icp_score_gate") {
    return [
      { label: "Strong Fit", tone: "text-emerald-700 dark:text-emerald-400", desc: "Continue to outreach" },
      { label: "Weak Fit", tone: "text-destructive", desc: "Exit sequence early" },
    ]
  }
  if (type === "find_email") {
    return [
      { label: "Found", tone: "text-emerald-700 dark:text-emerald-400", desc: "Send verified email touchpoint" },
      { label: "Not Found", tone: "text-muted-foreground", desc: "End or stay on LinkedIn" },
    ]
  }
  return []
}

function orderTemplateNodes(template: EITemplate) {
  const nodes = template.nodes || []
  const edges = template.edges || []
  if (nodes.length === 0) return []
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const incoming = new Set(edges.map((e) => e.target))
  const roots = nodes.filter((n) => !incoming.has(n.id))
  const ordered: Array<{ node: any; viaHandle?: string }> = []
  const seen = new Set<string>()
  const queue: Array<{ node: any; viaHandle?: string }> = (roots.length ? roots : [nodes[0]]).map((n) => ({ node: n }))
  while (queue.length > 0) {
    const item = queue.shift()!
    if (!item.node || seen.has(item.node.id)) continue
    seen.add(item.node.id)
    ordered.push(item)
    for (const edge of edges.filter((e) => e.source === item.node.id)) {
      const target = byId.get(edge.target)
      if (target && !seen.has(target.id)) {
        queue.push({
          node: target,
          viaHandle: edge.sourceHandle && edge.sourceHandle !== "then" ? edge.sourceHandle : undefined,
        })
      }
    }
  }
  for (const n of nodes) {
    if (!seen.has(n.id)) ordered.push({ node: n })
  }
  return ordered
}

export function EleInTemplates() {
  const navigate = useNavigate()
  const activeWorkspaceId = getActiveWorkspaceId()
  const [isNavOpen, setIsNavOpen] = useState(true)
  const [activeTab, setActiveTab] = useState<"curated" | "workspace" | "community">("curated")
  const [search, setSearch] = useState("")
  const [selectedTag, setSelectedTag] = useState("all")
  const [selectedTemplate, setSelectedTemplate] = useState<(EITemplate & { isServer?: boolean }) | null>(null)
  const [pendingLaunchTemplate, setPendingLaunchTemplate] = useState<EITemplate | null>(null)
  const [pendingDeleteTemplate, setPendingDeleteTemplate] = useState<(EITemplate & { isServer?: boolean }) | null>(null)
  const [isDeleting, setIsDeleting] = useState(false)
  const [isCloningId, setIsCloningId] = useState<string | null>(null)

  // Create / Edit custom template modal state
  const [editorMode, setEditorMode] = useState<"create" | "edit" | null>(null)
  const [editingTarget, setEditingTarget] = useState<(EITemplate & { isServer?: boolean }) | null>(null)
  const [formName, setFormName] = useState("")
  const [formDescription, setFormDescription] = useState("")
  const [formDifficulty, setFormDifficulty] = useState<"beginner" | "intermediate" | "advanced">("intermediate")
  const [formTags, setFormTags] = useState("cold-outreach, custom")
  const [formFirstStepNote, setFormFirstStepNote] = useState(DEFAULT_CUSTOM_NODES[0].data.note || "")
  const [formFollowupBody, setFormFollowupBody] = useState(DEFAULT_CUSTOM_NODES[1].data.body || "")
  const [formNodesJson, setFormNodesJson] = useState("")
  const [formEdgesJson, setFormEdgesJson] = useState("")
  const [showAdvancedJson, setShowAdvancedJson] = useState(false)
  const [isSavingEditor, setIsSavingEditor] = useState(false)

  // SWR for community & backend workspace templates
  const {
    data: communityTemplates,
    error: communityError,
    isLoading: communityLoading,
    mutate: mutateCommunity,
  } = useSWR<ServerTemplateItem[]>(
    activeWorkspaceId ? ["/api/assets/templates/community", activeWorkspaceId] : "/api/assets/templates/community",
    (k: any) => fetcher(Array.isArray(k) ? k[0] : k),
    { revalidateOnFocus: false, shouldRetryOnError: false }
  )

  const {
    data: serverWorkspaceTemplates,
    error: workspaceError,
    isLoading: workspaceLoading,
    mutate: mutateServerWorkspace,
  } = useSWR<ServerTemplateItem[]>(
    activeWorkspaceId ? ["/api/assets/templates/mine", activeWorkspaceId] : "/api/assets/templates/mine",
    (k: any) => fetcher(Array.isArray(k) ? k[0] : k),
    { revalidateOnFocus: false, shouldRetryOnError: false }
  )

  // Local/Zustand custom templates scoped to active workspace
  const allLocalCustomTemplates = useTemplatesStore((s) => s.customTemplates)
  const addCustomTemplate = useTemplatesStore((s) => s.addTemplate)
  const updateCustomTemplate = useTemplatesStore((s) => s.updateTemplate)
  const removeCustomTemplate = useTemplatesStore((s) => s.removeTemplate)

  const customTemplates = useMemo(
    () =>
      allLocalCustomTemplates.filter(
        (t) => !t.workspaceId || !activeWorkspaceId || t.workspaceId === activeWorkspaceId
      ),
    [allLocalCustomTemplates, activeWorkspaceId]
  )

  // Reset modal/search context cleanly when switching workspace
  useEffect(() => {
    setSelectedTemplate(null)
    setPendingDeleteTemplate(null)
    setPendingLaunchTemplate(null)
    setEditorMode(null)
  }, [activeWorkspaceId])

  const workspaceTemplatesList: Array<EITemplate & { isServer?: boolean }> = useMemo(() => {
    const serverItems = Array.isArray(serverWorkspaceTemplates)
      ? serverWorkspaceTemplates.map((c) => ({
          id: c.id,
          name: c.name,
          description: c.description || "",
          connectionRate: c.connection_rate ?? (c as any).connectionRate ?? 0,
          replyRate: c.reply_rate ?? (c as any).replyRate ?? 0,
          uses: c.downloads ?? 0,
          difficulty: (c.difficulty as any) || ("intermediate" as const),
          tags: Array.isArray(c.tags) && c.tags.length ? c.tags : ["custom"],
          nodes: c.nodes_json || c.nodes || [],
          edges: c.edges_json || c.edges || [],
          isServer: true,
        }))
      : []
    const serverIds = new Set(serverItems.map((t) => t.id))
    const localOnly = customTemplates.filter((t) => !serverIds.has(t.id))
    return [...serverItems, ...localOnly]
  }, [serverWorkspaceTemplates, customTemplates])

  const communityTemplatesList: Array<EITemplate & { isServer?: boolean }> = useMemo(() => {
    if (!Array.isArray(communityTemplates)) return []
    return communityTemplates.map((c) => ({
      id: c.id,
      name: c.name,
      description: c.description || "",
      connectionRate: c.connection_rate ?? (c as any).connectionRate ?? 0,
      replyRate: c.reply_rate ?? (c as any).replyRate ?? 0,
      uses: c.downloads ?? (c as any).uses ?? 0,
      difficulty: (c.difficulty as any) || ("intermediate" as const),
      tags: Array.isArray(c.tags) && c.tags.length ? c.tags : ["community"],
      nodes: c.nodes_json || c.nodes || [],
      edges: c.edges_json || c.edges || [],
      isServer: true,
    }))
  }, [communityTemplates])

  const displayTemplates = useMemo(() => {
    if (activeTab === "curated") return HR_TEMPLATES
    if (activeTab === "workspace") return workspaceTemplatesList
    return communityTemplatesList
  }, [activeTab, workspaceTemplatesList, communityTemplatesList])

  const filteredTemplates = useMemo(() => {
    const q = search.trim().toLowerCase()
    return displayTemplates.filter((t) => {
      const matchesSearch =
        !q ||
        t.name.toLowerCase().includes(q) ||
        (t.description || "").toLowerCase().includes(q) ||
        t.tags?.some((tag) => tag.toLowerCase().includes(q))

      const matchesTag = selectedTag === "all" || t.tags?.includes(selectedTag)
      return matchesSearch && matchesTag
    })
  }, [displayTemplates, search, selectedTag])

  const openCreateModal = () => {
    setEditorMode("create")
    setEditingTarget(null)
    setFormName("")
    setFormDescription("")
    setFormDifficulty("intermediate")
    setFormTags("cold-outreach, custom")
    setFormFirstStepNote(DEFAULT_CUSTOM_NODES[0].data.note || "")
    setFormFollowupBody(DEFAULT_CUSTOM_NODES[1].data.body || "")
    setFormNodesJson(JSON.stringify(DEFAULT_CUSTOM_NODES, null, 2))
    setFormEdgesJson(JSON.stringify(DEFAULT_CUSTOM_EDGES, null, 2))
    setShowAdvancedJson(false)
  }

  const openEditModal = (tpl: EITemplate & { isServer?: boolean }) => {
    setEditorMode("edit")
    setEditingTarget(tpl)
    setFormName(tpl.name)
    setFormDescription(tpl.description || "")
    setFormDifficulty(tpl.difficulty || "intermediate")
    setFormTags((tpl.tags || ["custom"]).join(", "))
    const nodes = tpl.nodes || []
    const connNode = nodes.find((n) => n.type === "connection_request")
    const msgNode = nodes.find((n) => n.type === "send_message")
    setFormFirstStepNote(connNode?.data?.note || "")
    setFormFollowupBody(msgNode?.data?.body || msgNode?.data?.message || "")
    setFormNodesJson(JSON.stringify(nodes.length ? nodes : DEFAULT_CUSTOM_NODES, null, 2))
    setFormEdgesJson(JSON.stringify(tpl.edges || [], null, 2))
    setShowAdvancedJson(false)
  }

  const handleSaveEditor = useCallback(async () => {
    if (isSavingEditor) return
    const cleanName = formName.trim()
    if (!cleanName) {
      toast.error("Please enter a template name.")
      return
    }

    let finalNodes = JSON.parse(JSON.stringify(editingTarget?.nodes?.length ? editingTarget.nodes : DEFAULT_CUSTOM_NODES))
    let finalEdges = JSON.parse(JSON.stringify(editingTarget?.edges || DEFAULT_CUSTOM_EDGES))

    if (showAdvancedJson) {
      try {
        const parsedNodes = JSON.parse(formNodesJson || "[]")
        const parsedEdges = JSON.parse(formEdgesJson || "[]")
        if (!Array.isArray(parsedNodes) || parsedNodes.length === 0) {
          toast.error("Template sequence must contain at least 1 step.")
          return
        }
        finalNodes = parsedNodes
        finalEdges = Array.isArray(parsedEdges) ? parsedEdges : []
      } catch (e: any) {
        toast.error(`Invalid JSON sequence: ${e.message}`)
        return
      }
    } else {
      const connIdx = finalNodes.findIndex((n: any) => n.type === "connection_request")
      if (connIdx !== -1) {
        finalNodes[connIdx] = {
          ...finalNodes[connIdx],
          data: {
            ...(finalNodes[connIdx].data || {}),
            note: formFirstStepNote,
            note_strategy: formFirstStepNote.trim() ? "Fixed note" : "No note",
          },
        }
      }
      const msgIdx = finalNodes.findIndex((n: any) => n.type === "send_message")
      if (msgIdx !== -1) {
        finalNodes[msgIdx] = {
          ...finalNodes[msgIdx],
          data: {
            ...(finalNodes[msgIdx].data || {}),
            body: formFollowupBody,
          },
        }
      }
    }

    // Validate spintax & bounds upfront before calling API
    const noteCheck = validateSpintax(formFirstStepNote)
    if (!noteCheck.valid) {
      toast.error(noteCheck.error || "Invalid connection note syntax.")
      return
    }
    const bodyCheck = validateSpintax(formFollowupBody)
    if (!bodyCheck.valid) {
      toast.error(bodyCheck.error || "Invalid message copy syntax.")
      return
    }

    const parsedTags = formTags
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
    const tags = parsedTags.length ? Array.from(new Set(parsedTags)) : ["custom"]

    setIsSavingEditor(true)
    try {
      if (editorMode === "edit" && editingTarget) {
        if (editingTarget.isServer && UUID_REGEX.test(editingTarget.id)) {
          const res = await fetchWithAuth(`/api/assets/templates/${editingTarget.id}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              name: cleanName,
              description: formDescription.trim(),
              tags,
              nodes_json: finalNodes,
              edges_json: finalEdges,
            }),
          })
          if (!res.ok) {
            const err = await res.json().catch(() => ({}))
            throw new Error(err?.detail || "Failed to update workspace template")
          }
          await mutateServerWorkspace()
        } else {
          updateCustomTemplate(
            editingTarget.id,
            {
              name: cleanName,
              description: formDescription.trim(),
              difficulty: formDifficulty,
              tags,
              nodes: finalNodes,
              edges: finalEdges,
            },
            activeWorkspaceId || undefined
          )
        }
        toast.success(`Updated "${cleanName}"`)
      } else {
        const res = await fetchWithAuth("/api/assets/templates", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: cleanName,
            description: formDescription.trim() || "Custom workspace outreach sequence.",
            tags,
            nodes_json: finalNodes,
            edges_json: finalEdges,
            status: "private",
          }),
        })
        if (res.ok) {
          await mutateServerWorkspace()
          toast.success(`Saved "${cleanName}" to Workspace Custom!`)
        } else {
          const err = await res.json().catch(() => ({}))
          throw new Error(err?.detail || "Failed to create template")
        }
      }
      setEditorMode(null)
      setEditingTarget(null)
      setActiveTab("workspace")
    } catch (e: any) {
      friendlyToast("Could not save template.", e)
    } finally {
      setIsSavingEditor(false)
    }
  }, [
    isSavingEditor,
    formName,
    formDescription,
    formDifficulty,
    formTags,
    formFirstStepNote,
    formFollowupBody,
    formNodesJson,
    formEdgesJson,
    showAdvancedJson,
    editorMode,
    editingTarget,
    activeWorkspaceId,
    mutateServerWorkspace,
    updateCustomTemplate,
  ])

  // Keyboard shortcuts: Esc respects modal stacking; Cmd/Ctrl+S saves active editor
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s" && editorMode) {
        e.preventDefault()
        handleSaveEditor()
        return
      }
      if (e.key === "Escape") {
        if (pendingDeleteTemplate) {
          setPendingDeleteTemplate(null)
        } else if (pendingLaunchTemplate) {
          setPendingLaunchTemplate(null)
        } else if (editorMode) {
          setEditorMode(null)
        } else if (selectedTemplate) {
          setSelectedTemplate(null)
        }
      }
    }
    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [editorMode, pendingDeleteTemplate, pendingLaunchTemplate, selectedTemplate, handleSaveEditor])

  const executeLaunchInBuilder = (template: EITemplate) => {
    try {
      if (template.nodes && template.nodes.length > 0) {
        useHRTreeStore.getState().reset()
        useHRTreeStore.getState().loadTree(dagToTree(template.nodes, template.edges || []), [])
        const campaignName = `${template.name} - ${new Date().toLocaleDateString()}`
        useHRTreeStore.getState().setFormState({ campaignName })
        useHRTreeStore.getState().setCampaignStep(0)

        setStoredDraft(
          {
            nodes: template.nodes,
            edges: template.edges || [],
            formState: { campaignName },
            step: 0,
            timestamp: Date.now(),
          },
          activeWorkspaceId,
          null
        )
      }
      toast.success(`Loaded "${template.name}" into Campaign Builder!`)
      navigate("/elein/campaigns/new?resume=true&step=0")
    } catch (e: any) {
      friendlyToast("Failed to load template into sequence builder.", e)
    }
  }

  const handleLaunchInBuilder = (template: EITemplate) => {
    const currentRoots = useHRTreeStore.getState().rootNodes
    if (currentRoots && currentRoots.length > 0) {
      setPendingLaunchTemplate(template)
      return
    }
    executeLaunchInBuilder(template)
  }

  const handleCloneToWorkspace = async (template: EITemplate) => {
    if (isCloningId) return
    setIsCloningId(template.id)
    try {
      const isCommunityUuid = activeTab === "community" && UUID_REGEX.test(template.id)
      const res = isCommunityUuid
        ? await fetchWithAuth(`/api/assets/templates/${template.id}/clone`, { method: "POST" })
        : await fetchWithAuth("/api/assets/templates", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              name: `${template.name} (Copy)`,
              description: template.description || "",
              tags: Array.from(new Set([...(template.tags || []), "custom"])),
              nodes_json: template.nodes || [],
              edges_json: template.edges || [],
              status: "private",
            }),
          })

      if (res.ok) {
        await Promise.all([mutateCommunity(), mutateServerWorkspace()])
        toast.success(`"${template.name}" saved to Workspace Custom!`)
        setActiveTab("workspace")
        return
      }

      const err = await res.json().catch(() => ({}))
      throw new Error(err?.detail || "Server rejected template clone")
    } catch (e: any) {
      friendlyToast("Failed to clone playbook to workspace.", e)
    } finally {
      setIsCloningId(null)
    }
  }

  const handleCopyPlaybookJson = async (template: EITemplate) => {
    try {
      const payload = JSON.stringify(sanitizeTemplateForExport(template), null, 2)
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(payload)
        toast.success("Sanitized playbook JSON copied to clipboard!")
      } else {
        throw new Error("Clipboard API unavailable")
      }
    } catch {
      toast.error("Could not access clipboard")
    }
  }

  const handleDownloadPlaybookJson = (template: EITemplate) => {
    try {
      const payload = JSON.stringify(sanitizeTemplateForExport(template), null, 2)
      const blob = new Blob([payload], { type: "application/json;charset=utf-8;" })
      const url = URL.createObjectURL(blob)
      const slug = template.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "playbook"
      const a = document.createElement("a")
      a.href = url
      a.setAttribute("download", `${slug}-template.json`)
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      URL.revokeObjectURL(url)
      toast.success("Downloaded sanitized playbook JSON")
    } catch {
      toast.error("Failed to download playbook JSON")
    }
  }

  const executeDeleteTemplate = async () => {
    if (!pendingDeleteTemplate || isDeleting) return
    const target = pendingDeleteTemplate
    setIsDeleting(true)
    try {
      if (target.isServer && UUID_REGEX.test(target.id)) {
        const res = await fetchWithAuth(`/api/assets/templates/${target.id}`, { method: "DELETE" })
        if (!res.ok) {
          const err = await res.json().catch(() => ({}))
          throw new Error(err?.detail || "Failed to delete workspace template")
        }
        await mutateServerWorkspace()
      } else {
        removeCustomTemplate(target.id, activeWorkspaceId || undefined)
      }
      if (selectedTemplate?.id === target.id) setSelectedTemplate(null)
      setPendingDeleteTemplate(null)
      toast.success(`Removed "${target.name}" from Workspace Custom`)
    } catch (e: any) {
      friendlyToast("Could not delete template.", e)
    } finally {
      setIsDeleting(false)
    }
  }

  const tabs = [
    {
      id: "curated" as const,
      label: "Curated Playbooks",
      icon: <Flame size={15} strokeWidth={1.5} />,
      count: `${HR_TEMPLATES.length}`,
    },
    {
      id: "workspace" as const,
      label: "Workspace Custom",
      icon: <User size={15} strokeWidth={1.5} />,
      count: workspaceTemplatesList.length > 0 ? `${workspaceTemplatesList.length}` : null,
    },
    {
      id: "community" as const,
      label: "Community Feed",
      icon: <Globe size={15} strokeWidth={1.5} />,
      count: communityTemplatesList.length > 0 ? `${communityTemplatesList.length}` : null,
    },
  ]

  const currentTab = tabs.find((t) => t.id === activeTab) || tabs[0]

  const handleTabSwitch = (tabId: "curated" | "workspace" | "community") => {
    setActiveTab(tabId)
    setSelectedTag("all")
  }

  const handleKeyDownTablist = (e: React.KeyboardEvent) => {
    const idx = tabs.findIndex((t) => t.id === activeTab)
    if (e.key === "ArrowDown") {
      e.preventDefault()
      handleTabSwitch(tabs[(idx + 1) % tabs.length].id)
    } else if (e.key === "ArrowUp") {
      e.preventDefault()
      handleTabSwitch(tabs[(idx - 1 + tabs.length) % tabs.length].id)
    } else if (e.key === "Home") {
      e.preventDefault()
      handleTabSwitch(tabs[0].id)
    } else if (e.key === "End") {
      e.preventDefault()
      handleTabSwitch(tabs[tabs.length - 1].id)
    }
  }

  const isLoadingTab =
    (activeTab === "community" && communityLoading && !communityTemplates) ||
    (activeTab === "workspace" && workspaceLoading && !serverWorkspaceTemplates && customTemplates.length === 0)
  const activeTabError =
    activeTab === "community" ? communityError : activeTab === "workspace" ? workspaceError : null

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
              <span className="truncate">Templates</span>
            </div>
          ) : (
            <button
              type="button"
              aria-label="Expand Templates navigation"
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
              aria-label="Collapse Templates navigation"
              title="Collapse Sidebar"
            >
              <ChevronLeft size={16} />
            </button>
          )}
        </div>

        <nav
          role="tablist"
          aria-orientation="vertical"
          aria-label="Templates Categories"
          onKeyDown={handleKeyDownTablist}
          className="flex-1 overflow-y-auto custom-scrollbar py-3 px-3 space-y-4"
        >
          <div className="space-y-1">
            {isNavOpen && (
              <p className="px-3 text-[11px] font-semibold text-sidebar-foreground/70 uppercase tracking-widest mb-2">
                Playbook Libraries
              </p>
            )}
            <div className="space-y-[1px]">
              {tabs.map((tab) => {
                const isActive = activeTab === tab.id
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
                      <div className={`shrink-0 ${isActive ? "text-primary" : "text-sidebar-foreground/80"}`}>
                        {tab.icon}
                      </div>
                      <span className="truncate">{tab.label}</span>
                    </div>
                    {tab.count && (
                      <span className="text-[11px] px-2 py-0.5 rounded font-medium shrink-0 border bg-muted text-muted-foreground border-border/60">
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
                    <div className={isActive ? "text-primary" : "text-sidebar-foreground/80"}>{tab.icon}</div>
                  </button>
                )
              })}
            </div>
          </div>
        </nav>

        <div className="p-3 border-t border-sidebar-border shrink-0 space-y-1">
          {isNavOpen ? (
            <button
              type="button"
              onClick={openCreateModal}
              className="w-full flex items-center gap-3 px-3 py-2 text-sidebar-foreground/80 hover:text-foreground hover:bg-sidebar-accent/40 rounded-lg transition-colors text-xs font-medium cursor-pointer"
            >
              <Plus size={15} strokeWidth={1.5} />
              <span>New Custom Template</span>
            </button>
          ) : (
            <div className="flex flex-col items-center">
              <button
                type="button"
                aria-label="Create New Custom Template"
                onClick={openCreateModal}
                title="New Custom Template"
                className="p-2 text-sidebar-foreground/80 hover:text-foreground hover:bg-sidebar-accent/40 rounded-lg transition-colors cursor-pointer"
              >
                <Plus size={16} strokeWidth={1.5} />
              </button>
            </div>
          )}
        </div>
      </aside>

      {/* ─── MAIN WORKSPACE CANVAS ─── */}
      <div className="flex-1 min-w-0 h-full flex flex-col overflow-hidden bg-background">
        <header className="h-[56px] border-b border-sidebar-border bg-sidebar/30 backdrop-blur-xs px-6 flex items-center justify-between gap-4 shrink-0 z-10">
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-xs font-medium text-muted-foreground shrink-0">Templates</span>
            <span className="text-muted-foreground/40 text-xs shrink-0">/</span>
            <h1 className="text-xs font-semibold text-foreground tracking-tight truncate">
              {currentTab.label}
            </h1>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={openCreateModal}
              className="h-8 flex items-center gap-1.5 px-3 rounded-lg border border-border bg-card hover:bg-muted text-xs font-medium text-foreground transition-colors cursor-pointer whitespace-nowrap"
            >
              <Plus size={13} />
              <span>New Template</span>
            </button>
            <button
              type="button"
              onClick={() => navigate("/elein/campaigns/new")}
              className="h-8 flex items-center gap-1.5 px-3.5 rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 text-xs font-medium shadow-xs transition-colors cursor-pointer whitespace-nowrap"
            >
              <ElesiumLogo size={13} />
              <span>Build Custom Campaign</span>
            </button>
          </div>
        </header>

        {/* Mobile Tab Switcher */}
        <div className="md:hidden border-b border-sidebar-border bg-sidebar px-4 py-2.5 shrink-0">
          <div className="flex gap-1.5 overflow-x-auto pb-1 no-scrollbar">
            {tabs.map((tab) => {
              const isActive = activeTab === tab.id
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
                  <span className={isActive ? "text-primary" : "text-sidebar-foreground/80"}>{tab.icon}</span>
                  <span>{tab.label}</span>
                  {tab.count && <span className="text-[11px] font-medium opacity-80">{tab.count}</span>}
                </button>
              )
            })}
          </div>
        </div>

        {/* Scrollable Content Body */}
        <div className="flex-1 min-w-0 overflow-y-auto custom-scrollbar px-6 lg:px-8 py-6 space-y-6 pb-20">
          <section id={`panel-${activeTab}`} role="tabpanel" aria-labelledby={`tab-${activeTab}`} className="space-y-5">
            {/* Search & Category Strip */}
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-1.5">
                {TEMPLATE_TAGS.map((tag) => {
                  const label = TEMPLATE_TAG_LABELS[tag] || tag
                  const isSelected = selectedTag === tag
                  return (
                    <button
                      key={tag}
                      type="button"
                      onClick={() => setSelectedTag(tag)}
                      className={`px-3 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap transition-colors cursor-pointer border ${
                        isSelected
                          ? "bg-primary text-primary-foreground border-primary shadow-xs"
                          : "bg-card text-muted-foreground border-border hover:text-foreground hover:bg-muted/40"
                      }`}
                    >
                      {label}
                    </button>
                  )
                })}
              </div>

              <div className="flex items-center gap-2 w-full sm:w-64 rounded-lg border border-border bg-card px-3 py-1.5 shrink-0">
                <Search size={14} className="text-muted-foreground shrink-0" />
                <input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={`Search ${currentTab.label.toLowerCase()}...`}
                  aria-label="Search templates"
                  className="flex-1 bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
                />
                {search && (
                  <button
                    type="button"
                    aria-label="Clear search"
                    onClick={() => setSearch("")}
                    className="text-muted-foreground hover:text-foreground cursor-pointer"
                  >
                    <X size={12} />
                  </button>
                )}
              </div>
            </div>

            {/* Error State */}
            {activeTabError && (
              <div className="p-4 rounded-xl border border-destructive/30 bg-destructive/10 flex items-center justify-between gap-4">
                <div className="flex items-center gap-2.5 text-xs text-destructive">
                  <AlertTriangle size={15} className="shrink-0" />
                  <span>Failed to load {currentTab.label.toLowerCase()}: {activeTabError.message || "Network error"}</span>
                </div>
                <button
                  type="button"
                  onClick={() => (activeTab === "community" ? mutateCommunity() : mutateServerWorkspace())}
                  className="px-3 py-1.5 rounded-lg border border-destructive/30 bg-card hover:bg-muted text-xs font-semibold text-foreground flex items-center gap-1.5 cursor-pointer shrink-0"
                >
                  <RefreshCw size={12} />
                  <span>Retry</span>
                </button>
              </div>
            )}

            {/* Loading Skeleton */}
            {isLoadingTab ? (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
                {[0, 1, 2].map((idx) => (
                  <div key={idx} className="h-64 rounded-xl border border-border bg-card p-6 motion-safe:animate-pulse space-y-4">
                    <div className="flex justify-between">
                      <div className="w-10 h-10 rounded-lg bg-muted" />
                      <div className="w-24 h-5 rounded-full bg-muted" />
                    </div>
                    <div className="w-3/4 h-4 rounded bg-muted" />
                    <div className="w-full h-3 rounded bg-muted/70" />
                    <div className="w-2/3 h-3 rounded bg-muted/70" />
                  </div>
                ))}
              </div>
            ) : filteredTemplates.length === 0 ? (
              <div className="py-16 text-center flex flex-col items-center justify-center rounded-xl border border-dashed border-border bg-muted/20 p-8">
                <LayoutTemplate size={34} className="text-muted-foreground/40 mb-3" />
                <h3 className="text-sm font-semibold text-foreground mb-1">
                  {search.trim()
                    ? "No matching playbooks found"
                    : activeTab === "workspace"
                    ? "No custom templates in this workspace yet"
                    : activeTab === "community"
                    ? "Community feed is empty right now"
                    : "No playbooks in this category"}
                </h3>
                <p className="text-xs text-muted-foreground max-w-sm mb-4 leading-relaxed">
                  {search.trim()
                    ? `No results found for "${search}". Try clearing your search or switching category.`
                    : activeTab === "workspace"
                    ? "Create a new custom template from scratch, or clone any curated playbook to customize copy for your team."
                    : activeTab === "community"
                    ? "No public community templates have been published yet. Browse curated playbooks or save your own workspace template."
                    : "No templates match the selected category filter."}
                </p>
                <div className="flex items-center gap-2">
                  {activeTab === "workspace" && (
                    <button
                      type="button"
                      onClick={openCreateModal}
                      className="px-4 py-2 bg-primary text-primary-foreground rounded-lg text-xs font-semibold hover:bg-primary/90 transition-colors cursor-pointer"
                    >
                      Create Workspace Template
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => handleTabSwitch("curated")}
                    className="px-4 py-2 border border-border bg-card text-foreground rounded-lg text-xs font-semibold hover:bg-muted transition-colors cursor-pointer"
                  >
                    Browse Curated Playbooks
                  </button>
                </div>
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
                {filteredTemplates.map((tpl: any, i) => {
                  const nodeCount = tpl.nodes?.filter((n: any) => n.type !== "sequence_end")?.length || 0
                  const isCustom = activeTab === "workspace"

                  return (
                    <motion.div
                      key={tpl.id}
                      initial={{ opacity: 0, y: 8 }}
                      animate={{ opacity: 1, y: 0 }}
                      transition={{ delay: i * 0.03 }}
                      className="flex flex-col"
                    >
                      <div className="h-full flex flex-col p-6 rounded-xl border border-border bg-card hover:border-primary/40 transition-all shadow-xs">
                        <div className="flex justify-between items-start gap-2 mb-4">
                          <div className="w-10 h-10 rounded-lg bg-primary/10 border border-primary/20 flex items-center justify-center text-primary shrink-0">
                            <Layers size={18} />
                          </div>
                          <div className="flex items-center gap-1.5 flex-wrap justify-end">
                            <span
                              className={`text-[11px] font-semibold px-2 py-0.5 rounded-full capitalize whitespace-nowrap border ${
                                tpl.difficulty === "beginner"
                                  ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/20"
                                  : tpl.difficulty === "advanced"
                                  ? "bg-destructive/10 text-destructive border-destructive/20"
                                  : "bg-primary/10 text-primary border-primary/20"
                              }`}
                            >
                              {tpl.difficulty || "intermediate"}
                            </span>
                            <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-muted text-muted-foreground border border-border/60 whitespace-nowrap">
                              {nodeCount} Steps
                            </span>
                          </div>
                        </div>

                        <h3 className="text-base font-semibold text-foreground tracking-tight mb-1.5">
                          {tpl.name}
                        </h3>
                        <p className="text-xs text-muted-foreground leading-relaxed mb-4 line-clamp-2">
                          {tpl.description || "Sequence architecture ready to customize and deploy."}
                        </p>

                        <div className="mb-4 p-3 bg-muted/30 rounded-lg border border-border/60 flex items-center justify-between text-xs">
                          <div className="flex items-center gap-1.5">
                            <TrendingUp size={13} className="text-emerald-700 dark:text-emerald-400" />
                            <span className="font-medium text-muted-foreground">Connect:</span>
                            <span className="font-semibold text-emerald-700 dark:text-emerald-400 font-mono">
                              {tpl.connectionRate ? `${tpl.connectionRate}%` : "-"}
                            </span>
                          </div>
                          <div className="h-3 w-px bg-border" />
                          <div className="flex items-center gap-1.5">
                            <MessageSquare size={13} className="text-primary" />
                            <span className="font-medium text-muted-foreground">Reply:</span>
                            <span className="font-semibold text-primary font-mono">
                              {tpl.replyRate ? `${tpl.replyRate}%` : "-"}
                            </span>
                          </div>
                        </div>

                        <div className="flex flex-wrap gap-1.5 mb-5">
                          {tpl.tags?.slice(0, 3).map((tag: string) => (
                            <span key={tag} className="px-2 py-0.5 rounded-md bg-muted text-[11px] text-muted-foreground font-medium border border-border/40">
                              #{tag}
                            </span>
                          ))}
                          {(tpl.tags?.length || 0) > 3 && (
                            <span className="px-1.5 py-0.5 text-[11px] text-muted-foreground font-semibold">
                              +{tpl.tags.length - 3}
                            </span>
                          )}
                        </div>

                        <div className="mb-5 pt-3 border-t border-border/60">
                          <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground block mb-2">
                            Sequence Cascade
                          </span>
                          <div className="flex items-center gap-1.5 flex-wrap">
                            {tpl.nodes?.slice(0, 4).map((node: any, nIdx: number) => (
                              <div
                                key={node.id || nIdx}
                                className="flex items-center gap-1 text-[11px] text-foreground bg-muted/30 px-2 py-1 rounded-md border border-border/60"
                                title={getNodeLabel(node.type, node.data)}
                              >
                                {getNodeIcon(node.type)}
                                <span className="truncate max-w-[130px] font-medium">
                                  {getNodeLabel(node.type, node.data)}
                                </span>
                              </div>
                            ))}
                            {(tpl.nodes?.length || 0) > 4 && (
                              <span className="text-[11px] font-semibold text-muted-foreground px-1">
                                +{tpl.nodes.length - 4} more
                              </span>
                            )}
                          </div>
                        </div>

                        <div className="flex items-center justify-between pt-4 border-t border-border mt-auto gap-2">
                          <button
                            type="button"
                            onClick={() => setSelectedTemplate(tpl)}
                            className="flex items-center gap-1.5 px-3 py-1.5 bg-muted hover:bg-muted/80 rounded-lg text-xs font-medium text-foreground transition-colors cursor-pointer"
                          >
                            <Eye size={12} />
                            <span>Inspect</span>
                          </button>

                          <div className="flex items-center gap-1.5">
                            {isCustom ? (
                              <>
                                <button
                                  type="button"
                                  onClick={() => openEditModal(tpl)}
                                  className="p-2 text-muted-foreground hover:text-foreground hover:bg-muted rounded-lg transition-colors cursor-pointer"
                                  aria-label={`Edit ${tpl.name}`}
                                  title="Edit template"
                                >
                                  <Pencil size={13} />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setPendingDeleteTemplate(tpl)}
                                  className="p-2 text-muted-foreground hover:text-destructive hover:bg-destructive/10 rounded-lg transition-colors cursor-pointer"
                                  aria-label={`Delete ${tpl.name}`}
                                  title="Delete template"
                                >
                                  <Trash2 size={13} />
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                onClick={() => handleCloneToWorkspace(tpl)}
                                disabled={isCloningId === tpl.id}
                                className="p-2 text-muted-foreground hover:text-foreground hover:bg-muted rounded-lg transition-colors cursor-pointer disabled:opacity-50"
                                aria-label={`Clone ${tpl.name} to Workspace`}
                                title="Clone to Workspace"
                              >
                                {isCloningId === tpl.id ? <Loader2 size={13} className="animate-spin" /> : <Copy size={13} />}
                              </button>
                            )}

                            <button
                              type="button"
                              onClick={() => handleLaunchInBuilder(tpl)}
                              className="flex items-center gap-1.5 px-3.5 py-1.5 bg-primary hover:bg-primary/90 text-primary-foreground rounded-lg text-xs font-semibold transition-colors shadow-xs cursor-pointer whitespace-nowrap"
                            >
                              <span>Launch</span>
                              <ArrowRight size={12} />
                            </button>
                          </div>
                        </div>
                      </div>
                    </motion.div>
                  )
                })}
              </div>
            )}
          </section>
        </div>
      </div>

      {/* Interactive DAG Inspector Modal */}
      <AnimatePresence>
        {selectedTemplate && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6 bg-background/80 backdrop-blur-xs"
            role="dialog"
            aria-modal="true"
            aria-labelledby="template-modal-title"
            onClick={(e) => {
              if (e.target === e.currentTarget) setSelectedTemplate(null)
            }}
          >
            <motion.div
              initial={{ opacity: 0, scale: 0.96, y: 10 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.96, y: 10 }}
              className="w-full max-w-3xl max-h-[90vh] bg-card text-card-foreground rounded-xl shadow-2xl border border-border flex flex-col overflow-hidden"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="p-6 border-b border-border flex items-start justify-between gap-4 bg-muted/20">
                <div className="flex items-start gap-3.5">
                  <div className="p-3 bg-primary/10 rounded-lg text-primary shrink-0 mt-0.5">
                    <Layers size={22} />
                  </div>
                  <div>
                    <div className="flex items-center gap-2 flex-wrap">
                      <h2 id="template-modal-title" className="text-lg font-bold text-foreground">
                        {selectedTemplate.name}
                      </h2>
                      <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border border-emerald-500/20 capitalize">
                        {selectedTemplate.difficulty}
                      </span>
                    </div>
                    <p className="text-xs text-muted-foreground mt-1 max-w-xl leading-relaxed">
                      {selectedTemplate.description}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setSelectedTemplate(null)}
                  className="p-2 text-muted-foreground hover:text-foreground rounded-lg hover:bg-muted transition-colors cursor-pointer"
                  aria-label="Close template inspector"
                >
                  <X size={18} />
                </button>
              </div>

              <div className="p-6 overflow-y-auto custom-scrollbar space-y-6 flex-1">
                <div className="grid grid-cols-3 gap-3 p-4 bg-muted/30 rounded-lg border border-border text-center">
                  <div>
                    <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground block mb-0.5">
                      Connection Rate
                    </span>
                    <span className="text-lg font-bold text-emerald-700 dark:text-emerald-400 font-mono">
                      {selectedTemplate.connectionRate ? `${selectedTemplate.connectionRate}%` : "-"}
                    </span>
                  </div>
                  <div className="border-x border-border">
                    <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground block mb-0.5">
                      Reply Rate
                    </span>
                    <span className="text-lg font-bold text-primary font-mono">
                      {selectedTemplate.replyRate ? `${selectedTemplate.replyRate}%` : "-"}
                    </span>
                  </div>
                  <div>
                    <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground block mb-0.5">
                      Total Steps
                    </span>
                    <span className="text-lg font-bold text-foreground font-mono">
                      {selectedTemplate.nodes?.filter((n) => n.type !== "sequence_end").length || 0} Touchpoints
                    </span>
                  </div>
                </div>

                <div>
                  <h4 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-3 flex items-center gap-1.5">
                    <Clock size={13} />
                    Step-by-Step Sequence Timeline
                  </h4>

                  <div className="space-y-3 relative before:absolute before:top-4 before:bottom-4 before:left-[19px] before:w-0.5 before:bg-border">
                    {orderTemplateNodes(selectedTemplate).map(({ node, viaHandle }, idx) => {
                      const data = node.data || {}
                      const delayDays = data.delay ?? data.delayDays ?? 0
                      const copyBlocks = extractNodeCopyBlocks(node)
                      const branches = getBranchSummary(node.type)

                      return (
                        <div key={node.id || idx} className="relative flex items-start gap-4">
                          <div className="w-10 h-10 rounded-lg bg-card border-2 border-primary flex items-center justify-center shrink-0 z-10 shadow-xs text-primary">
                            {getNodeIcon(node.type)}
                          </div>

                          <div className="flex-1 p-4 bg-muted/30 rounded-lg border border-border">
                            <div className="flex items-center justify-between gap-2 mb-1.5 flex-wrap">
                              <div className="flex items-center gap-2 flex-wrap">
                                <span className="text-xs font-bold text-foreground">
                                  {getNodeLabel(node.type, data)}
                                </span>
                                {viaHandle && (
                                  <span className="text-[11px] font-medium px-2 py-0.5 rounded bg-primary/10 text-primary border border-primary/20">
                                    Branch: {viaHandle}
                                  </span>
                                )}
                              </div>
                              <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-muted text-muted-foreground border border-border/60">
                                {delayDays === 0 ? "Immediate (Day 0)" : `Wait ${delayDays} Day${delayDays > 1 ? "s" : ""}`}
                              </span>
                            </div>

                            {copyBlocks.map((blk) => (
                              <div key={blk.label} className="mt-2 p-2.5 bg-card rounded-md border border-border text-xs font-mono text-foreground leading-relaxed whitespace-pre-wrap">
                                <span className="text-[11px] font-sans font-semibold uppercase tracking-wider text-muted-foreground block mb-1">
                                  {blk.label}
                                </span>
                                {blk.text}
                              </div>
                            ))}

                            {branches.length > 0 && (
                              <div className="mt-2 text-[11px] text-muted-foreground flex items-center gap-2 flex-wrap">
                                {branches.map((br, bIdx) => (
                                  <span key={br.label} className="inline-flex items-center gap-1">
                                    {bIdx > 0 && <span className="text-muted-foreground/40 mr-1">•</span>}
                                    <span className={`font-semibold ${br.tone}`}>{br.label}:</span>
                                    <span>{br.desc}</span>
                                  </span>
                                ))}
                              </div>
                            )}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                </div>

                <div className="p-4 bg-primary/5 border border-primary/20 rounded-lg flex items-start gap-3">
                  <Info size={16} className="text-primary shrink-0 mt-0.5" />
                  <div className="text-xs text-foreground/90 leading-relaxed">
                    Variables like <code className="text-primary font-semibold">{"{{first_name | fallback: there}}"}</code> and <code className="text-primary font-semibold">{"{{company | fallback: your team}}"}</code> are validated before dispatch.
                  </div>
                </div>
              </div>

              <div className="p-5 border-t border-border bg-muted/20 flex flex-col sm:flex-row items-center justify-between gap-3">
                <div className="flex items-center gap-2 flex-wrap">
                  <button
                    type="button"
                    onClick={() => handleCopyPlaybookJson(selectedTemplate)}
                    className="flex items-center gap-1.5 px-3 py-2 bg-card hover:bg-muted border border-border rounded-lg text-xs font-semibold text-foreground transition-colors cursor-pointer"
                  >
                    <FileCode size={13} />
                    <span>Copy JSON</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDownloadPlaybookJson(selectedTemplate)}
                    className="flex items-center gap-1.5 px-3 py-2 bg-card hover:bg-muted border border-border rounded-lg text-xs font-semibold text-foreground transition-colors cursor-pointer"
                  >
                    <Download size={13} />
                    <span>Export JSON</span>
                  </button>
                  {activeTab !== "workspace" && (
                    <button
                      type="button"
                      onClick={() => handleCloneToWorkspace(selectedTemplate)}
                      disabled={isCloningId === selectedTemplate.id}
                      className="flex items-center gap-1.5 px-3 py-2 bg-card hover:bg-muted border border-border rounded-lg text-xs font-semibold text-foreground transition-colors cursor-pointer disabled:opacity-50"
                    >
                      <Copy size={13} />
                      <span>Save to Workspace</span>
                    </button>
                  )}
                </div>

                <div className="flex items-center gap-2 w-full sm:w-auto">
                  <button
                    type="button"
                    onClick={() => setSelectedTemplate(null)}
                    className="px-4 py-2 text-xs font-semibold text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
                  >
                    Close
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const target = selectedTemplate
                      setSelectedTemplate(null)
                      handleLaunchInBuilder(target)
                    }}
                    className="flex-1 sm:flex-initial flex items-center justify-center gap-2 px-5 py-2.5 bg-primary text-primary-foreground hover:bg-primary/90 text-xs font-semibold rounded-lg shadow-xs transition-colors cursor-pointer whitespace-nowrap"
                  >
                    <ElesiumLogo size={14} />
                    <span>Launch in Campaign Builder</span>
                  </button>
                </div>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* Create / Edit Workspace Template Modal */}
      {editorMode && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-background/80 backdrop-blur-xs"
          role="dialog"
          aria-modal="true"
          aria-labelledby="template-editor-title"
          onClick={(e) => {
            if (e.target === e.currentTarget) setEditorMode(null)
          }}
        >
          <div className="w-full max-w-2xl max-h-[90vh] bg-card border border-border rounded-xl shadow-2xl flex flex-col overflow-hidden">
            <div className="px-6 py-4 border-b border-border flex items-center justify-between bg-muted/20">
              <div>
                <h2 id="template-editor-title" className="text-base font-bold text-foreground">
                  {editorMode === "edit" ? "Edit Workspace Template" : "Create Workspace Template"}
                </h2>
                <p className="text-xs text-muted-foreground mt-0.5">
                  Saved privately to this workspace. Press ⌘S / Ctrl+S to save or Esc to close.
                </p>
              </div>
              <button
                type="button"
                aria-label="Close template editor"
                onClick={() => setEditorMode(null)}
                className="p-2 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            <div className="p-6 overflow-y-auto custom-scrollbar space-y-4 flex-1">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="text-xs font-semibold text-foreground block mb-1.5">Template Name</label>
                  <input
                    type="text"
                    value={formName}
                    onChange={(e) => setFormName(e.target.value)}
                    placeholder="e.g. SaaS CTO Warm Outreach"
                    className="w-full bg-background border border-border rounded-lg px-3 py-2 text-xs text-foreground focus:outline-none focus:border-primary"
                  />
                </div>
                <div>
                  <label className="text-xs font-semibold text-foreground block mb-1.5">Difficulty</label>
                  <CustomSelect
                    value={formDifficulty}
                    onValueChange={(val) => setFormDifficulty(val as any)}
                    size="sm"
                    triggerClassName="w-full bg-background border-border rounded-lg text-xs text-foreground h-9"
                    options={[
                      { value: "beginner", label: "Beginner" },
                      { value: "intermediate", label: "Intermediate" },
                      { value: "advanced", label: "Advanced" },
                    ]}
                  />
                </div>
              </div>

              <div>
                <label className="text-xs font-semibold text-foreground block mb-1.5">Description</label>
                <input
                  type="text"
                  value={formDescription}
                  onChange={(e) => setFormDescription(e.target.value)}
                  placeholder="Describe who this sequence is built for and when to launch it"
                  className="w-full bg-background border border-border rounded-lg px-3 py-2 text-xs text-foreground focus:outline-none focus:border-primary"
                />
              </div>

              <div>
                <label className="text-xs font-semibold text-foreground block mb-1.5">Tags (comma-separated)</label>
                <input
                  type="text"
                  value={formTags}
                  onChange={(e) => setFormTags(e.target.value)}
                  placeholder="cold-outreach, agency"
                  className="w-full bg-background border border-border rounded-lg px-3 py-2 text-xs text-foreground focus:outline-none focus:border-primary"
                />
              </div>

              {!showAdvancedJson ? (
                <>
                  <div>
                    <label className="text-xs font-semibold text-foreground block mb-1.5">Connection Note</label>
                    <textarea
                      rows={2}
                      value={formFirstStepNote}
                      onChange={(e) => setFormFirstStepNote(e.target.value)}
                      maxLength={300}
                      className="w-full bg-background border border-border rounded-lg p-3 text-xs text-foreground focus:outline-none focus:border-primary resize-none"
                    />
                  </div>
                  <div>
                    <label className="text-xs font-semibold text-foreground block mb-1.5">Follow-up Message Copy</label>
                    <textarea
                      rows={4}
                      value={formFollowupBody}
                      onChange={(e) => setFormFollowupBody(e.target.value)}
                      className="w-full bg-background border border-border rounded-lg p-3 text-xs text-foreground focus:outline-none focus:border-primary resize-none"
                    />
                  </div>
                </>
              ) : (
                <div className="space-y-3">
                  <div>
                    <label className="text-xs font-semibold text-foreground block mb-1">Nodes JSON</label>
                    <textarea
                      rows={6}
                      value={formNodesJson}
                      onChange={(e) => setFormNodesJson(e.target.value)}
                      className="w-full bg-background border border-border rounded-lg p-3 font-mono text-xs text-foreground focus:outline-none focus:border-primary"
                    />
                  </div>
                  <div>
                    <label className="text-xs font-semibold text-foreground block mb-1">Edges JSON</label>
                    <textarea
                      rows={4}
                      value={formEdgesJson}
                      onChange={(e) => setFormEdgesJson(e.target.value)}
                      className="w-full bg-background border border-border rounded-lg p-3 font-mono text-xs text-foreground focus:outline-none focus:border-primary"
                    />
                  </div>
                </div>
              )}

              <button
                type="button"
                onClick={() => setShowAdvancedJson(!showAdvancedJson)}
                className="text-xs text-primary hover:underline font-medium cursor-pointer"
              >
                {showAdvancedJson ? "Switch to Simple Step Editor" : "Edit Raw Sequence JSON"}
              </button>
            </div>

            <div className="px-6 py-4 border-t border-border bg-muted/20 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setEditorMode(null)}
                className="px-4 py-2 text-xs font-semibold text-muted-foreground hover:text-foreground cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSaveEditor}
                disabled={isSavingEditor}
                className="px-5 py-2 rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 text-xs font-semibold flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                {isSavingEditor && <Loader2 size={13} className="animate-spin" />}
                <span>{editorMode === "edit" ? "Save Changes" : "Save Template"}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Confirmation Modals (Replacing window.confirm and vanishing 4s delete toggle) */}
      <ConfirmModal
        isOpen={Boolean(pendingLaunchTemplate)}
        onClose={() => setPendingLaunchTemplate(null)}
        onConfirm={() => {
          if (pendingLaunchTemplate) {
            const tpl = pendingLaunchTemplate
            setPendingLaunchTemplate(null)
            executeLaunchInBuilder(tpl)
          }
        }}
        title="Replace Unsaved Campaign Draft?"
        message={`Loading "${pendingLaunchTemplate?.name || "this template"}" will replace the sequence currently open in your Campaign Builder draft.`}
        confirmText="Load Template"
        cancelText="Keep Current Draft"
        isDestructive={false}
      />

      <ConfirmModal
        isOpen={Boolean(pendingDeleteTemplate)}
        onClose={() => setPendingDeleteTemplate(null)}
        onConfirm={executeDeleteTemplate}
        title="Delete Custom Template"
        message={`Are you sure you want to permanently remove "${pendingDeleteTemplate?.name || "this template"}" from your workspace library?`}
        confirmText={isDeleting ? "Deleting..." : "Delete Template"}
        cancelText="Keep Template"
        isDestructive
      />
    </div>
  )
}
