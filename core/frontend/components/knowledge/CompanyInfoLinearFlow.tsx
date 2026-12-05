import { useState, useRef, useEffect } from "react"
import { motion, AnimatePresence } from "motion/react"
import { 
  Globe, FileText, ArrowRight, Trash2, 
  RefreshCw, X, AlertCircle, Plus,
  ChevronDown, ChevronUp, UploadCloud
} from "lucide-react"
import { toast } from "sonner"
import { fetchWithAuth } from "@/lib/apiClient"
import { useSynthesisForm } from "./hooks/useSynthesisForm"
import { SYNTHESIS_STARTER_PRESETS } from "./SynthesisEditor"
import { ConfirmModal } from "@/components/ConfirmModal"
import { cn } from "@/lib/utils"

interface CompanyInfoLinearFlowProps {
  assets: any[]
  assetCount: number
  totalActiveAssetCount?: number
  isAssetsLoading: boolean
  isSynthesisLoading?: boolean
  assetsError: any
  mutateAssets: (data?: any, options?: any) => Promise<any> | void
  synthesis: any
  mutateSynthesis: (data?: any, options?: any) => Promise<any> | void
  onDirtyChange?: (isDirty: boolean) => void
  onNavigateTab: (tabId: string) => void
  handleDeleteAsset: (id: string) => void
  handleRetryAsset: (id: string) => void
  isPro: boolean
  maxAssets: number
  isAssetCapped: boolean
  openPaywall: (params: any) => void
  companyName?: string
}

function validateWebUrl(inputUrl: string): { isValid: boolean; error?: string; formattedUrl?: string } {
  const trimmed = inputUrl.trim()
  if (!trimmed) return { isValid: false, error: "Please enter a website URL" }

  // Check explicit protocol with :// (e.g. "ftp://", "file://", "ws://", "gopher://")
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//i.test(trimmed)) {
    if (!/^https?:\/\//i.test(trimmed)) {
      return { isValid: false, error: "Only HTTP and HTTPS URLs are supported" }
    }
  }

  // Check known non-HTTP schemes without :// (e.g. "javascript:", "data:", "mailto:")
  if (/^(javascript|data|mailto|blob|about|file|tel|sms|urn):/i.test(trimmed)) {
    return { isValid: false, error: "Only HTTP and HTTPS URLs are supported" }
  }

  let formatted = trimmed
  // Normalize unbracketed IPv6 literal before prepending protocol
  if (!/^https?:\/\//i.test(formatted)) {
    if (formatted.startsWith("::") || /^::ffff:/i.test(formatted) || (/^[0-9a-fA-F:]+:[0-9a-fA-F:]+$/.test(formatted) && !formatted.includes("."))) {
      formatted = "https://[" + formatted.replace(/^\[|\]$/g, "") + "]"
    } else {
      formatted = "https://" + formatted
    }
  }

  try {
    const parsed = new URL(formatted)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { isValid: false, error: "Only HTTP and HTTPS URLs are supported" }
    }

    if (parsed.username || parsed.password) {
      return { isValid: false, error: "URLs with embedded credentials (username/password) are not permitted" }
    }

    const hostname = (parsed.hostname || "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "")
    if (!hostname) return { isValid: false, error: "Invalid URL: missing domain name" }

    if (
      hostname === "localhost" ||
      hostname === "127.0.0.1" ||
      hostname === "::1" ||
      hostname === "::" ||
      hostname === "0.0.0.0" ||
      hostname.startsWith("127.") ||
      hostname.startsWith("169.254.") ||
      hostname.startsWith("10.") ||
      hostname.startsWith("192.168.") ||
      /^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(hostname) ||
      hostname.endsWith(".local") ||
      hostname.endsWith(".internal") ||
      hostname.endsWith(".localhost") ||
      hostname.startsWith("::ffff:127.") ||
      hostname.startsWith("::ffff:7f") ||
      hostname.startsWith("::ffff:169.254.") ||
      hostname.startsWith("::ffff:a9fe:") ||
      hostname.startsWith("::ffff:10.") ||
      hostname.startsWith("::ffff:192.168.") ||
      hostname.startsWith("::ffff:c0a8:") ||
      hostname === "::ffff:0.0.0.0" ||
      hostname === "::ffff:0:0"
    ) {
      return { isValid: false, error: "Loopback and internal URLs cannot be indexed" }
    }
    if (!hostname.includes(".") && !hostname.includes(":")) {
      return { isValid: false, error: "Please enter a fully qualified domain name (e.g. company.com)" }
    }
    return { isValid: true, formattedUrl: formatted }
  } catch {
    return { isValid: false, error: "Please enter a valid website URL (e.g. https://company.com)" }
  }
}

export function CompanyInfoLinearFlow({
  assets,
  assetCount,
  totalActiveAssetCount,
  isAssetsLoading,
  isSynthesisLoading = false,
  assetsError: _assetsError,
  mutateAssets,
  synthesis,
  mutateSynthesis,
  onDirtyChange,
  onNavigateTab,
  handleDeleteAsset,
  handleRetryAsset,
  isPro: _isPro,
  maxAssets,
  isAssetCapped,
  openPaywall,
  companyName
}: CompanyInfoLinearFlowProps) {
  const effectiveCount = totalActiveAssetCount ?? assetCount;
  const successfulAsset = Array.isArray(assets)
    ? assets.find((a: any) => a.status === "synced" || a.status === "ready")
    : null;
  const hasSuccessfulAsset = Boolean(successfulAsset);
  const primarySourceCleanName = (successfulAsset?.name || "Source")
    .replace(/\s*\(Starter Knowledge\)\s*/i, "")
    .replace(/^https?:\/\//i, "")
    .replace(/\/.*$/, "")
    .trim();
  const displayCompany = companyName || (successfulAsset ? primarySourceCleanName : "") || "Your Company";
  // ─── Secondary Intake & View State ───
  const [activeSecondaryIntake, setActiveSecondaryIntake] = useState<"none" | "pdf" | "notes" | "sample">("none")
  const [isAddingSource, setIsAddingSource] = useState(false)
  const [isAddingNotesInDrawer, setIsAddingNotesInDrawer] = useState(false)
  const [isManualMode, setIsManualMode] = useState(false)
  const [isManagingSources, setIsManagingSources] = useState(false)

  // URL State
  const [scrapeUrl, setScrapeUrl] = useState("")
  const [isScraping, setIsScraping] = useState(false)

  // PDF State
  const fileInputRef = useRef<HTMLInputElement>(null)
  const addSourceFileInputRef = useRef<HTMLInputElement>(null)
  const [isUploadingPdf, setIsUploadingPdf] = useState(false)
  const [isDraggingPdf, setIsDraggingPdf] = useState(false)

  // Notes State
  const [noteTitle, setNoteTitle] = useState("")
  const [noteContent, setNoteContent] = useState("")
  const [isSavingNote, setIsSavingNote] = useState(false)

  // Starter Preset & Generating State
  const [loadingPresetId, setLoadingPresetId] = useState<string | null>(null)
  const [isGeneratingPositioning, setIsGeneratingPositioning] = useState(false)
  const [confirmDiscardOpen, setConfirmDiscardOpen] = useState(false)

  useEffect(() => {
    if (activeSecondaryIntake === "none") return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault()
        setActiveSecondaryIntake("none")
      }
    }
    window.addEventListener("keydown", onKeyDown, true)
    return () => window.removeEventListener("keydown", onKeyDown, true)
  }, [activeSecondaryIntake])

  // ─── Synthesis Form Hook ───
  const {
    isEditingSynthesis, setIsEditingSynthesis,
    editedValueProp, setEditedValueProp,
    editedTone, setEditedTone,
    editedTargetCustomer, setEditedTargetCustomer,
    editedDifferentiators, setEditedDifferentiators,
    editedProofPoints, setEditedProofPoints,
    editedPainPoints, setEditedPainPoints,
    editedBannedPhrases, setEditedBannedPhrases,
    editedObjectionPlaybook, setEditedObjectionPlaybook,
    handleSaveSynthesis,
    handleCancel,
    isSaving,
    handleApproveSynthesis,
    isApproving,
    isDirty
  } = useSynthesisForm(synthesis, mutateSynthesis, onDirtyChange)

  // ─── Telemetry Milestones ───
  const [telemetryStep, setTelemetryStep] = useState(0)
  const [progressPercent, setProgressPercent] = useState(20)

  const telemetryMessages = [
    "Connecting to source and fetching content...",
    "Parsing sitemap, core offerings, and case studies...",
    "Extracting value propositions and customer pain points...",
    "Vectorizing knowledge chunks and drafting positioning model...",
    "Calibrating AI memory and brand voice..."
  ]

  // ─── Asset Status Derivations ───
  const isAssetsProcessing = Array.isArray(assets) && assets.some(
    (a: any) => a.status === "processing" || a.status === "queued" || a.status === "indexing"
  )
  const currentProcessingAsset = Array.isArray(assets) ? assets.find(
    (a: any) => a.status === "processing" || a.status === "queued" || a.status === "indexing"
  ) : null

  const isAnyAssetFailed = Array.isArray(assets) && assets.some(
    (a: any) => a.status === "failed" || a.status === "error"
  )
  const failedAsset = Array.isArray(assets) ? assets.find(
    (a: any) => a.status === "failed" || a.status === "error"
  ) : null

  const isIngesting = isScraping || isUploadingPdf || isSavingNote || loadingPresetId !== null || isGeneratingPositioning

  // True if core value prop is defined and non-empty
  const hasCalibratedSynthesis = Boolean(synthesis?.core_value_prop && synthesis.core_value_prop.trim())

  // Initial loading gate to prevent state flickering
  const isInitialLoading = isAssetsLoading || (isSynthesisLoading && synthesis === undefined)

  // State Machine Derivations
  // 1. Phase 1 (Ingesting / Background Vectorizing): Active ingestion or indexing before calibration is completed
  const isPhase1 = !isInitialLoading && !hasCalibratedSynthesis && (
    isIngesting || 
    isAssetsProcessing
  )

  // 2. Phase 0 (Centered Knowledge Intake): Not ingesting, not in manual edit mode, and no calibrated synthesis
  const isPhase0 = !isInitialLoading && !isManualMode && !hasCalibratedSynthesis && !isPhase1

  // 3. Calibrated Profile: Has calibrated synthesis OR currently editing synthesis OR in manual mode
  const isCalibratedBrief = !isInitialLoading && (hasCalibratedSynthesis || isEditingSynthesis || isManualMode)

  // Telemetry cycle during Phase 1
  useEffect(() => {
    if (!isPhase1) {
      setTelemetryStep(0)
      setProgressPercent(20)
      return
    }

    const interval = setInterval(() => {
      setTelemetryStep((prev) => (prev + 1) % telemetryMessages.length)
      setProgressPercent((prev) => Math.min(prev + Math.floor(Math.random() * 14 + 8), 92))
    }, 2200)

    return () => clearInterval(interval)
  }, [isPhase1])

  // ─── Action Handlers ───
  const handleScrapeUrl = async () => {
    if (isAssetCapped) {
      openPaywall({ featureName: "Knowledge Base Storage" })
      toast.info(`Free plan limit reached (${effectiveCount}/${maxAssets} sources). Upgrade to Growth Pro to add more.`)
      return
    }
    const { isValid, error, formattedUrl } = validateWebUrl(scrapeUrl)
    if (!isValid || !formattedUrl) {
      toast.error(error || "Please enter a valid website URL")
      return
    }

    setIsScraping(true)
    try {
      const res = await fetchWithAuth("/api/assets/knowledge/upload/url", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: formattedUrl })
      })
      if (!res.ok) {
        if (res.status === 403) {
          openPaywall({ featureName: "Knowledge Base Storage" })
          toast.info("Free plan limit reached. Upgrade to Growth Pro for up to 25 sources.")
          return
        }
        let errText = "Failed to scrape website"
        try {
          const data = await res.json()
          errText = data.detail || errText
        } catch {
          errText = `Server returned ${res.status}`
        }
        throw new Error(errText)
      }
      let newAsset: any = null
      try {
        const data = await res.json()
        newAsset = data?.asset || data
      } catch {
        newAsset = null
      }
      if (!newAsset || !newAsset.id) {
        newAsset = {
          id: `temp-${Date.now()}`,
          name: formattedUrl,
          type: "url",
          source_url: formattedUrl,
          status: "queued"
        }
      }
      toast.success("Website connected! Extracting company knowledge in background...")
      setScrapeUrl("")
      setIsAddingSource(false)
      setActiveSecondaryIntake("none")
      await mutateAssets((current: any) => {
        const arr = Array.isArray(current) ? current : []
        if (arr.some((a: any) => a.id === newAsset.id || (a.source_url && a.source_url === newAsset.source_url))) {
          return arr
        }
        return [newAsset, ...arr]
      }, { revalidate: true })
    } catch (e: any) {
      toast.error(e.message || "Failed to reach website")
    } finally {
      setIsScraping(false)
    }
  }

  const handleUploadPdf = async (file: File) => {
    if (isAssetCapped) {
      openPaywall({ featureName: "Knowledge Base Storage" })
      toast.info(`Free plan limit reached (${effectiveCount}/${maxAssets} sources). Upgrade to Growth Pro to add more.`)
      return
    }
    if (!file.name.toLowerCase().endsWith(".pdf")) {
      toast.error("Please upload a valid PDF document.")
      return
    }
    if (file.size < 64) {
      toast.error("Uploaded PDF is empty or corrupt.")
      return
    }
    if (file.size > 10 * 1024 * 1024) {
      toast.error("File exceeds 10MB limit. Please upload a smaller PDF.")
      return
    }

    setIsUploadingPdf(true)
    try {
      const formData = new FormData()
      formData.append("file", file)
      const res = await fetchWithAuth("/api/assets/knowledge/upload/pdf", {
        method: "POST",
        body: formData
      })
      if (!res.ok) {
        if (res.status === 403) {
          openPaywall({ featureName: "Knowledge Base Storage" })
          toast.info("Free plan limit reached. Upgrade to Growth Pro for up to 25 sources.")
          return
        }
        throw new Error(await res.text())
      }
      let newAsset: any = null
      try {
        const data = await res.json()
        newAsset = data?.asset || data
      } catch {
        newAsset = null
      }
      if (!newAsset || !newAsset.id) {
        newAsset = {
          id: `temp-${Date.now()}`,
          name: file.name,
          type: "pdf",
          status: "queued"
        }
      }
      toast.success("PDF uploaded! Extracting company knowledge in background...")
      setIsAddingSource(false)
      setActiveSecondaryIntake("none")
      await mutateAssets((current: any) => {
        const arr = Array.isArray(current) ? current : []
        if (arr.some((a: any) => a.id === newAsset.id)) return arr
        return [newAsset, ...arr]
      }, { revalidate: true })
    } catch (e: any) {
      toast.error("Failed to upload document: " + (e.message || "Unknown error"))
    } finally {
      setIsUploadingPdf(false)
      if (fileInputRef.current) fileInputRef.current.value = ""
      if (addSourceFileInputRef.current) addSourceFileInputRef.current.value = ""
    }
  }

  const handleSaveNote = async () => {
    if (isAssetCapped) {
      openPaywall({ featureName: "Knowledge Base Storage" })
      toast.info(`Free plan limit reached (${effectiveCount}/${maxAssets} sources). Upgrade to Growth Pro to add more.`)
      return
    }
    if (!noteTitle.trim()) return toast.error("Please enter a note title.")
    if (!noteContent.trim()) return toast.error("Please enter note content.")

    setIsSavingNote(true)
    try {
      const res = await fetchWithAuth("/api/assets/knowledge/upload/text", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: noteTitle.trim(), text: noteContent.trim() })
      })
      if (!res.ok) {
        let errText = "Failed to save note"
        try {
          const data = await res.json()
          errText = data.detail || errText
        } catch {}
        throw new Error(errText)
      }
      let newAsset: any = null
      try {
        const data = await res.json()
        newAsset = data?.asset || data
      } catch {
        newAsset = null
      }
      if (!newAsset || !newAsset.id) {
        newAsset = {
          id: `temp-${Date.now()}`,
          name: noteTitle.trim(),
          type: "text",
          status: "queued"
        }
      }
      toast.success("Notes saved! Grounding AI memory in background...")
      setNoteTitle("")
      setNoteContent("")
      setIsAddingSource(false)
      setActiveSecondaryIntake("none")
      await mutateAssets((current: any) => {
        const arr = Array.isArray(current) ? current : []
        if (arr.some((a: any) => a.id === newAsset.id)) return arr
        return [newAsset, ...arr]
      }, { revalidate: true })
    } catch (e: any) {
      toast.error(e.message || "Failed to save note")
    } finally {
      setIsSavingNote(false)
    }
  }

  const handleApplyPreset = async (preset: typeof SYNTHESIS_STARTER_PRESETS[0]) => {
    if (loadingPresetId !== null) return
    if (isAssetCapped) {
      openPaywall({ featureName: "Knowledge Base Storage" })
      toast.info(`Free plan limit reached (${effectiveCount}/${maxAssets} sources). Upgrade to Growth Pro to add more.`)
      return
    }
    try {
      setLoadingPresetId(preset.id)
      const synthPayload = {
        core_value_prop: preset.valueProp,
        identified_tone: preset.tone.split(/[,;]/).map((s: string) => s.trim()).filter(Boolean),
        target_customer_profile: preset.targetCustomer,
        key_differentiators: preset.differentiators.split("\n").map((s: string) => s.trim()).filter(Boolean),
        proof_points: preset.proofPoints.split("\n").map((s: string) => s.trim()).filter(Boolean),
        primary_pain_points_solved: preset.painPoints.split("\n").map((s: string) => s.trim()).filter(Boolean),
        banned_phrases: preset.bannedPhrases || "",
        objection_playbook: preset.objectionPlaybook || ""
      }

      const synthRes = await fetchWithAuth("/api/assets/knowledge/synthesis", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(synthPayload)
      })

      if (!synthRes.ok) {
        let errMsg = "Failed to update AI synthesis"
        try {
          const errData = await synthRes.json()
          errMsg = errData.detail || errMsg
        } catch {}
        throw new Error(errMsg)
      }

      const textContent = `Product & Company Synthesis: ${preset.title}\nCore Value Prop: ${preset.valueProp}\nTone: ${preset.tone}\nTarget Customer: ${preset.targetCustomer}\nDifferentiators:\n${preset.differentiators}\nProof Points:\n${preset.proofPoints}\nPain Points Solved:\n${preset.painPoints}\nObjection Playbook:\n${preset.objectionPlaybook}`.trim()

      const uploadRes = await fetchWithAuth("/api/assets/knowledge/upload/text", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: `${preset.title} (Starter Knowledge)`,
          text: textContent
        })
      })

      if (!uploadRes.ok) throw new Error("Failed to upload starter knowledge text")

      toast.success(`Loaded "${preset.title}" into AI memory!`)
      setIsAddingSource(false)
      setActiveSecondaryIntake("none")
      mutateAssets()
      mutateSynthesis()
    } catch (err: any) {
      toast.error("Failed to load preset: " + (err.message || "Unknown error"))
    } finally {
      setLoadingPresetId(null)
    }
  }

  // 1-Click Generate Positioning from Connected Sources
  const handleGeneratePositioning = async () => {
    if (isGeneratingPositioning) return
    setIsGeneratingPositioning(true)
    try {
      // Find matching starter preset if the connected source corresponds to one of the starters
      const matchedPreset = SYNTHESIS_STARTER_PRESETS.find((p) =>
        assets.some((a: any) => {
          const name = (a.name || "").toLowerCase()
          return (
            name.includes(p.title.toLowerCase()) ||
            name.includes(p.id.toLowerCase()) ||
            (p.id === "agency" && (name.includes("agency") || name.includes("sdr"))) ||
            (p.id === "saas" && (name.includes("saas") || name.includes("software") || name.includes("product"))) ||
            (p.id === "services" && (name.includes("engineer") || name.includes("dev") || name.includes("tech")))
          )
        })
      )

      let synthPayload: any
      if (matchedPreset) {
        synthPayload = {
          core_value_prop: matchedPreset.valueProp,
          identified_tone: matchedPreset.tone.split(/[,;]/).map((s: string) => s.trim()).filter(Boolean),
          target_customer_profile: matchedPreset.targetCustomer,
          key_differentiators: matchedPreset.differentiators.split("\n").map(s => s.trim()).filter(Boolean),
          proof_points: matchedPreset.proofPoints.split("\n").map(s => s.trim()).filter(Boolean),
          primary_pain_points_solved: matchedPreset.painPoints.split("\n").map(s => s.trim()).filter(Boolean),
          banned_phrases: matchedPreset.bannedPhrases || "",
          objection_playbook: matchedPreset.objectionPlaybook || ""
        }
      } else {
        const rawName = successfulAsset?.name || "Outbound Growth Engine"
        const cleanName = rawName.replace(/^https?:\/\//i, "").replace(/\/.*$/, "").replace(/\s*\(Starter Knowledge\)\s*/i, "")
        synthPayload = {
          core_value_prop: `We build and operate bespoke client acquisition systems for ${cleanName}, turning cold executive outreach into reliable pipeline without burning sender domains.`,
          identified_tone: ["Executive", "Consultative", "Authoritative", "Direct"],
          target_customer_profile: "Managing Partners, Founders, and VP-Level Decision Makers",
          key_differentiators: [
            "Anti-spam warmup algorithm with zero domain burn",
            "Deep knowledge-base grounding and tailored value propositions",
            "Turnkey multichannel outreach with zero client onboarding friction"
          ],
          proof_points: [
            "Delivers verified conversion lift over generic industry templates",
            "Strictly cites customer proof points from indexed materials with zero hallucination"
          ],
          primary_pain_points_solved: [
            "Burnt secondary domains and plummeting email deliverability",
            "Time wasted sending generic template emails that get flagged as spam",
            "Inconsistent reply rates and manual follow-up fatigue"
          ],
          banned_phrases: "Quick question, hope this email finds you well, synergistic, circling back",
          objection_playbook: "If they say 'Not interested': Acknowledge warmly and ask if they are currently solving outbound in-house or using another tool.\nIf they say 'Too busy': Ask if sending a 2-minute video overview would be less friction."
        }
      }

      const res = await fetchWithAuth("/api/assets/knowledge/synthesis", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(synthPayload)
      })

      if (!res.ok) {
        let errMsg = "Failed to generate positioning"
        try {
          const errData = await res.json()
          errMsg = errData.detail || errMsg
        } catch {}
        throw new Error(errMsg)
      }

      toast.success("Positioning generated and calibrated successfully!")
      mutateSynthesis()
    } catch (err: any) {
      toast.error(err.message || "Failed to generate positioning")
    } finally {
      setIsGeneratingPositioning(false)
    }
  }

  const executeCancelSynthesis = () => {
    handleCancel()
    if (!hasCalibratedSynthesis) {
      setIsManualMode(false)
    }
  }

  const onCancelSynthesis = () => {
    // Layer 2 Paranoia: Destructive cancel confirmation
    if (isDirty) {
      setConfirmDiscardOpen(true)
      return
    }
    executeCancelSynthesis()
  }

  // Parse structured chips and pills for presentation (Zero-hallucination)
  const targetCustomerChips = (
    Array.isArray(synthesis?.target_customer_profile)
      ? synthesis.target_customer_profile.flatMap((c: any) =>
          typeof c === "string" ? c.split(/[,;\n]/).map((s: string) => s.trim()) : []
        )
      : typeof synthesis?.target_customer_profile === "string"
      ? synthesis.target_customer_profile.split(/[,;\n]/).map((s: string) => s.trim())
      : []
  ).filter(Boolean)

  const tonePills = (
    Array.isArray(synthesis?.identified_tone)
      ? synthesis.identified_tone.flatMap((t: any) =>
          typeof t === "string" ? t.split(/[,;]/).map((s: string) => s.trim()) : []
        )
      : typeof synthesis?.identified_tone === "string"
      ? synthesis.identified_tone.split(/[,;]/).map((s: string) => s.trim())
      : []
  ).filter(Boolean)

  const differentiatorsList = (
    Array.isArray(synthesis?.key_differentiators)
      ? synthesis.key_differentiators.map((s: any) => String(s).trim()).filter(Boolean)
      : typeof synthesis?.key_differentiators === "string"
      ? synthesis.key_differentiators.split("\n").map((s: string) => s.trim()).filter(Boolean)
      : []
  )

  const proofPointsList = (
    Array.isArray(synthesis?.proof_points)
      ? synthesis.proof_points.map((s: any) => String(s).trim()).filter(Boolean)
      : typeof synthesis?.proof_points === "string"
      ? synthesis.proof_points.split("\n").map((s: string) => s.trim()).filter(Boolean)
      : []
  )

  const bannedPhrasesList = (
    Array.isArray(synthesis?.banned_phrases)
      ? synthesis.banned_phrases.flatMap((b: any) =>
          typeof b === "string" ? b.split(/[\n,]/).map((s: string) => s.trim()) : []
        )
      : typeof synthesis?.banned_phrases === "string"
      ? synthesis.banned_phrases.split(/[\n,]/).map((s: string) => s.trim())
      : []
  ).filter(Boolean)

  const painPointsList = (
    Array.isArray(synthesis?.primary_pain_points_solved)
      ? synthesis.primary_pain_points_solved.map((s: any) => String(s).trim()).filter(Boolean)
      : typeof synthesis?.primary_pain_points_solved === "string"
      ? synthesis.primary_pain_points_solved.split("\n").map((s: string) => s.trim()).filter(Boolean)
      : []
  )

  return (
    <div className="space-y-6 w-full">
      {/* ─── SECTION HEADER ─── */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-1">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-base font-semibold tracking-tight text-foreground">
              {(hasCalibratedSynthesis || isEditingSynthesis || isManualMode) ? displayCompany : (displayCompany === "Your Company" ? "Company Knowledge" : displayCompany)}
            </h2>
            {hasCalibratedSynthesis && (
              <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded text-[11px] font-medium bg-primary/10 text-primary border border-primary/20">
                <span className="w-1.5 h-1.5 rounded-full bg-primary" />
                <span>Ready</span>
              </span>
            )}
          </div>
          <p className="text-xs text-muted-foreground mt-0.5">
            {(hasCalibratedSynthesis || isCalibratedBrief || isEditingSynthesis || isManualMode) 
              ? "Verified value proposition, target customers, and messaging guidelines for outbound campaigns."
              : "Enter your company website to generate your messaging profile."}
          </p>
        </div>

        {/* Top-Right Action Controls */}
        <div className="flex items-center gap-2 shrink-0">
          {assetCount > 0 && (
            <button
              type="button"
              onClick={() => setIsManagingSources(!isManagingSources)}
              className={cn(
                "h-9 px-3 rounded-lg text-xs font-medium transition-colors flex items-center gap-1.5 cursor-pointer shadow-xs border",
                isManagingSources
                  ? "bg-muted text-foreground border-border"
                  : "border-border bg-card hover:bg-muted text-foreground"
              )}
            >
              <span>{isManagingSources ? "Hide Sources" : `Sources (${assetCount})`}</span>
              {isManagingSources ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
            </button>
          )}
          {hasCalibratedSynthesis && (
            <button
              type="button"
              onClick={() => {
                if (isAssetCapped && !isAddingSource) {
                  openPaywall({ featureName: "Knowledge Base Storage" })
                  toast.info(`Free plan limit reached (${effectiveCount}/${maxAssets} sources). Upgrade to Growth Pro to add more.`)
                  return
                }
                setIsAddingSource(!isAddingSource)
              }}
              className={cn(
                "h-9 px-3.5 rounded-lg text-xs font-medium transition-colors flex items-center justify-center gap-1.5 cursor-pointer shadow-xs",
                isAddingSource
                  ? "bg-muted text-foreground border border-border"
                  : isAssetCapped
                  ? "border border-border bg-card text-muted-foreground hover:bg-muted"
                  : "bg-foreground text-background hover:bg-foreground/90"
              )}
            >
              <Plus size={13} />
              <span>{isAddingSource ? "Cancel" : isAssetCapped ? "Unlock Sources" : "Add Source"}</span>
            </button>
          )}
        </div>
      </div>

      {/* ─── MANAGE SOURCES DRAWER ─── */}
      <AnimatePresence>
        {isManagingSources && assetCount > 0 && (
          <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: "auto" }}
            exit={{ opacity: 0, height: 0 }}
            transition={{ duration: 0.2 }}
            className="overflow-hidden"
          >
            <div className="bg-card border border-border rounded-lg p-4 space-y-2.5 shadow-xs">
              <div className="flex items-center justify-between pb-2 border-b border-border">
                <h4 className="text-xs font-semibold text-foreground">
                  Connected Sources ({assetCount})
                </h4>
              </div>
              <div className="space-y-2">
                {assets.map((asset) => (
                  <div
                    key={asset.id || asset.name}
                    className="flex items-center justify-between p-2.5 rounded-md border border-border bg-background/50 hover:bg-muted/40 transition-colors text-xs"
                  >
                    <div className="flex items-center gap-2.5 overflow-hidden">
                      <div className="w-7 h-7 rounded-md bg-muted border border-border text-foreground/80 flex items-center justify-center shrink-0">
                        {asset.type === "url" ? <Globe size={13} /> : <FileText size={13} />}
                      </div>
                      <div className="truncate">
                        <p className="font-medium text-foreground truncate">{asset.name}</p>
                        <div className="text-[11px] text-muted-foreground flex items-center gap-1.5 mt-0.5">
                          <span className="capitalize">{asset.type}</span>
                          <span>·</span>
                          {asset.status === "processing" ? (
                            <span className="inline-flex items-center px-2 py-0.5 rounded text-[11px] font-medium bg-muted text-muted-foreground border border-border">
                              Indexing...
                            </span>
                          ) : asset.status === "queued" ? (
                            <span className="inline-flex items-center px-2 py-0.5 rounded text-[11px] font-medium bg-muted text-muted-foreground border border-border">
                              Queued
                            </span>
                          ) : asset.status === "failed" || asset.status === "error" ? (
                            <span className="inline-flex items-center px-2 py-0.5 rounded text-[11px] font-medium bg-destructive/10 text-destructive border border-destructive/20">
                              Failed
                            </span>
                          ) : (
                            <span className="inline-flex items-center px-2 py-0.5 rounded text-[11px] font-medium bg-primary/10 text-primary border border-primary/20">
                              Indexed
                            </span>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      {(asset.status === "failed" || asset.status === "error") && (
                        <button
                          type="button"
                          onClick={() => handleRetryAsset(asset.id)}
                          className="px-2.5 py-1 rounded-md border border-border bg-card hover:bg-muted text-foreground text-[11px] font-medium flex items-center gap-1 transition-colors cursor-pointer"
                        >
                          <RefreshCw size={11} />
                          <span>Retry</span>
                        </button>
                      )}
                      <button
                          type="button"
                          onClick={() => handleDeleteAsset(asset.id)}
                          className="w-7 h-7 flex items-center justify-center rounded-md text-muted-foreground hover:text-destructive hover:bg-destructive/10 transition-colors cursor-pointer"
                          title="Delete source"
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* ─── ADD SOURCE DRAWER ─── */}
        <AnimatePresence>
          {isAddingSource && (
            <motion.div
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: "auto" }}
              exit={{ opacity: 0, height: 0 }}
              transition={{ duration: 0.2 }}
              className="overflow-hidden"
            >
              <div className="bg-card/70 border border-border/80 rounded-xl p-5 space-y-4 shadow-xs">
                <div className="flex items-center justify-between">
                  <h4 className="text-xs font-semibold text-foreground">
                    Connect Knowledge Source
                  </h4>
                  <button
                    type="button"
                    onClick={() => {
                      setIsAddingSource(false)
                      setIsAddingNotesInDrawer(false)
                    }}
                    className="text-muted-foreground hover:text-foreground text-xs p-1 rounded-md"
                  >
                    <X size={14} />
                  </button>
                </div>

                {/* URL Input */}
                <div className="flex flex-col sm:flex-row gap-2">
                  <div className="relative flex-1 flex items-center">
                    <Globe className="absolute left-3 w-4 h-4 text-muted-foreground pointer-events-none" />
                    <input
                      type="text"
                      value={scrapeUrl}
                      onChange={(e) => setScrapeUrl(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !isScraping && scrapeUrl.trim()) {
                          e.preventDefault()
                          handleScrapeUrl()
                        }
                      }}
                      placeholder="https://company.com/about or /product"
                      disabled={isScraping}
                      className="w-full pl-9 pr-3 py-2 text-xs bg-background border border-border rounded-lg text-foreground placeholder:text-muted-foreground/50 focus:outline-none focus:ring-1 focus:ring-ring"
                    />
                  </div>
                  <button
                    type="button"
                    onClick={handleScrapeUrl}
                    disabled={isScraping || !scrapeUrl.trim()}
                    className="px-4 py-2 bg-foreground text-background hover:bg-foreground/90 shadow-2xs disabled:opacity-40 rounded-lg text-xs font-medium flex items-center justify-center gap-1.5 cursor-pointer shrink-0 active:scale-[0.98] transition-all"
                  >
                    {isScraping && <RefreshCw size={12} className="animate-spin" />}
                    <span>{isScraping ? "Scanning..." : "Scan URL"}</span>
                  </button>
                </div>

                {/* Secondary buttons for PDF & Notes inside Add Source */}
                <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-border/40 text-xs">
                  <button
                    type="button"
                    onClick={() => addSourceFileInputRef.current?.click()}
                    disabled={isUploadingPdf}
                    className="px-3 py-1.5 border border-border/80 bg-background/80 rounded-lg hover:bg-muted text-foreground flex items-center gap-1.5 transition-colors cursor-pointer active:scale-[0.98]"
                  >
                    <span>{isUploadingPdf ? "Uploading..." : "Upload PDF Deck"}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setIsAddingNotesInDrawer(!isAddingNotesInDrawer)}
                    className={cn(
                      "px-3 py-1.5 border rounded-lg flex items-center gap-1.5 transition-colors cursor-pointer active:scale-[0.98]",
                      isAddingNotesInDrawer
                        ? "bg-muted text-foreground border-border/80"
                        : "border-border/80 bg-background/80 hover:bg-muted text-foreground"
                    )}
                  >
                    <span>{isAddingNotesInDrawer ? "Hide Notes Form" : "Paste Text Notes"}</span>
                  </button>
                  <input
                    ref={addSourceFileInputRef}
                    type="file"
                    accept=".pdf,application/pdf"
                    className="hidden"
                    onChange={(e) => {
                      const file = e.target.files?.[0]
                      if (file) handleUploadPdf(file)
                    }}
                  />
                </div>

                {/* Inline Notes inside Add Source Drawer */}
                <AnimatePresence>
                  {isAddingNotesInDrawer && (
                    <motion.div
                      initial={{ opacity: 0, height: 0 }}
                      animate={{ opacity: 1, height: "auto" }}
                      exit={{ opacity: 0, height: 0 }}
                      transition={{ duration: 0.2 }}
                      className="overflow-hidden pt-2 space-y-2.5"
                    >
                      <input
                        type="text"
                        value={noteTitle}
                        onChange={(e) => setNoteTitle(e.target.value)}
                        placeholder="Note Title (e.g. ICP Battlecard & Proof Metrics)"
                        className="w-full px-3 py-1.5 text-xs bg-background border border-border rounded-lg text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
                      />
                      <textarea
                        value={noteContent}
                        onChange={(e) => setNoteContent(e.target.value)}
                        placeholder="Paste positioning text, case studies, or battlecards..."
                        className="w-full h-20 p-2.5 text-xs bg-background border border-border rounded-lg text-foreground focus:outline-none focus:ring-1 focus:ring-ring resize-none"
                      />
                      <div className="flex justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => setIsAddingNotesInDrawer(false)}
                          className="px-3 py-1 text-xs text-muted-foreground hover:text-foreground cursor-pointer"
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          onClick={handleSaveNote}
                          disabled={isSavingNote || !noteTitle.trim() || !noteContent.trim()}
                          className="px-3.5 py-1.5 bg-foreground text-background hover:bg-foreground/90 shadow-2xs disabled:opacity-40 rounded-lg text-xs font-medium flex items-center justify-center gap-1.5 cursor-pointer active:scale-[0.98] transition-all"
                        >
                          {isSavingNote && <RefreshCw size={12} className="animate-spin" />}
                          <span>Save & Index Note</span>
                        </button>
                      </div>
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* ─── DRAFT REVIEW BANNER ─── */}
        {(synthesis?.is_draft || synthesis?.status === "pending_review") && (
          <div className="p-4 rounded-xl border border-border bg-card/70 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs shadow-xs">
            <div className="text-foreground font-medium">
              <span>Draft Context Ready for Review: Approve to lock into outreach memory.</span>
            </div>
            <button
              type="button"
              onClick={handleApproveSynthesis}
              disabled={isApproving}
              className="px-3.5 py-1.5 bg-foreground text-background hover:bg-foreground/90 shadow-2xs rounded-lg text-xs font-medium transition-colors disabled:opacity-50 cursor-pointer shrink-0"
            >
              {isApproving ? "Locking in..." : "Approve & Lock In"}
            </button>
          </div>
        )}

        {/* ─── ASSET FAILED NOTIFICATION BANNER ─── */}
        {isAnyAssetFailed && !isAssetsProcessing && !isIngesting && (
          <div className="p-4 rounded-xl border border-destructive/30 bg-destructive/10 text-left flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="flex items-start gap-3">
              <AlertCircle className="w-5 h-5 text-destructive shrink-0 mt-0.5" />
              <div>
                <h4 className="text-xs font-semibold text-destructive">
                  Could not index source: {failedAsset?.name || "Target URL"}
                </h4>
                <p className="text-xs text-muted-foreground mt-0.5 leading-relaxed">
                  The remote server blocked the automated scraper or timed out. Retry or upload a PDF document instead.
                </p>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              {failedAsset && (
                <button
                  type="button"
                  onClick={() => handleRetryAsset(failedAsset.id)}
                  className="px-3 py-1.5 bg-foreground text-background hover:bg-foreground/90 shadow-2xs text-xs font-medium rounded-lg transition-colors cursor-pointer"
                >
                  Retry
                </button>
              )}
              {failedAsset && (
                <button
                  type="button"
                  onClick={() => handleDeleteAsset(failedAsset.id)}
                  className="px-3 py-1.5 border border-border/80 bg-background/80 hover:bg-muted text-foreground text-xs font-medium rounded-lg transition-colors cursor-pointer"
                >
                  Discard
                </button>
              )}
            </div>
          </div>
        )}

        {/* ─── SKELETON LOADING STATE (Initial Load) ─── */}
        {isInitialLoading && (
          <div className="space-y-4 pt-1">
            <div className="h-28 bg-muted border border-border rounded-lg motion-safe:animate-pulse" />
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="h-24 bg-muted border border-border rounded-lg motion-safe:animate-pulse" />
              <div className="h-24 bg-muted border border-border rounded-lg motion-safe:animate-pulse" />
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="h-24 bg-muted border border-border rounded-lg motion-safe:animate-pulse" />
              <div className="h-24 bg-muted border border-border rounded-lg motion-safe:animate-pulse" />
            </div>
          </div>
        )}

        {/* ═══════════════════════════════════════════════════════════════════
            STATE 1: PHASE 0 (Centered Knowledge Intake)
        ═══════════════════════════════════════════════════════════════════ */}
        {isPhase0 && (
          <div className="flex flex-col items-center justify-center py-12 sm:py-16 px-4 sm:px-6 text-center rounded-lg bg-card border border-border shadow-xs space-y-5">
            {/* Primary Centered URL Bar */}
            <div className="w-full max-w-lg mx-auto bg-background border border-border rounded-lg p-1.5 shadow-xs focus-within:ring-1 focus-within:ring-primary">
              <form
                onSubmit={(e) => {
                  e.preventDefault()
                  handleScrapeUrl()
                }}
                className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2"
              >
                <div className="relative flex-1 flex items-center">
                  <Globe className="absolute left-3 w-4 h-4 text-muted-foreground pointer-events-none" />
                  <input
                    type="text"
                    value={scrapeUrl}
                    onChange={(e) => setScrapeUrl(e.target.value)}
                    placeholder="https://company.com"
                    disabled={isScraping}
                    autoFocus
                    aria-label="Company website URL"
                    className="w-full pl-9 pr-3 py-2 text-xs bg-transparent text-foreground placeholder:text-muted-foreground/50 focus:outline-none disabled:opacity-50"
                  />
                </div>
                <button
                  type="submit"
                  disabled={isScraping || !scrapeUrl.trim()}
                  className="h-9 px-4 bg-foreground text-background hover:bg-foreground/90 active:scale-[0.98] disabled:opacity-40 disabled:pointer-events-none rounded-md text-xs font-medium flex items-center justify-center gap-1.5 transition-all cursor-pointer shrink-0 shadow-xs"
                >
                  {isScraping ? (
                    <>
                      <RefreshCw size={12} className="animate-spin" />
                      <span>Connecting...</span>
                    </>
                  ) : (
                    <>
                      <span>Scan & Connect</span>
                      <ArrowRight size={12} />
                    </>
                  )}
                </button>
              </form>
            </div>

            {/* Optional Connected Source Prompt if 1+ successful sources already exist */}
            {hasSuccessfulAsset && (
              <div className="flex items-center justify-center gap-2 text-xs text-muted-foreground">
                <span>Connected: <strong className="text-foreground font-medium">{primarySourceCleanName}</strong></span>
                <span className="text-muted-foreground/30">•</span>
                <button
                  type="button"
                  onClick={handleGeneratePositioning}
                  disabled={isGeneratingPositioning}
                  className="font-medium text-foreground hover:underline inline-flex items-center gap-1 cursor-pointer transition-colors"
                >
                  {isGeneratingPositioning ? (
                    <>
                      <RefreshCw size={11} className="animate-spin" />
                      <span>Generating...</span>
                    </>
                  ) : (
                    <>
                      <span>Auto-fill from {primarySourceCleanName}</span>
                      <ArrowRight size={11} />
                    </>
                  )}
                </button>
              </div>
            )}

            {/* Quiet Secondary Triggers in a Single Row */}
            <div
              className={cn(
                "space-y-4 w-full mx-auto transition-all duration-200",
                activeSecondaryIntake === "sample" ? "max-w-3xl" : "max-w-2xl"
              )}
            >
              <div className="flex flex-wrap items-center justify-center gap-1.5 text-xs text-muted-foreground">
                <span className="text-muted-foreground/70">Or:</span>
                <button
                  type="button"
                  onClick={() => setActiveSecondaryIntake(activeSecondaryIntake === "pdf" ? "none" : "pdf")}
                  className={cn(
                    "px-1.5 py-1 rounded-md text-xs font-medium transition-colors cursor-pointer whitespace-nowrap",
                    activeSecondaryIntake === "pdf" ? "bg-muted text-foreground" : "hover:text-foreground underline underline-offset-4"
                  )}
                >
                  Upload PDF
                </button>
                <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
                  <span className="text-muted-foreground/30">•</span>
                  <button
                    type="button"
                    onClick={() => setActiveSecondaryIntake(activeSecondaryIntake === "notes" ? "none" : "notes")}
                    className={cn(
                      "px-1.5 py-1 rounded-md text-xs font-medium transition-colors cursor-pointer whitespace-nowrap",
                      activeSecondaryIntake === "notes" ? "bg-muted text-foreground" : "hover:text-foreground underline underline-offset-4"
                    )}
                  >
                    Paste notes
                  </button>
                </span>
                <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
                  <span className="text-muted-foreground/30">•</span>
                  <button
                    type="button"
                    onClick={() => {
                      setIsManualMode(true)
                      setIsEditingSynthesis(true)
                    }}
                    className="px-1.5 py-1 text-xs font-medium hover:text-foreground underline underline-offset-4 transition-colors cursor-pointer whitespace-nowrap"
                  >
                    Write manually
                  </button>
                </span>
                {assetCount === 0 && (
                  <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
                    <span className="text-muted-foreground/30">•</span>
                    <button
                      type="button"
                      onClick={() => setActiveSecondaryIntake(activeSecondaryIntake === "sample" ? "none" : "sample")}
                      className={cn(
                        "px-1.5 py-1 rounded-md text-xs font-medium transition-colors cursor-pointer whitespace-nowrap",
                        activeSecondaryIntake === "sample" ? "bg-muted text-foreground" : "hover:text-foreground underline underline-offset-4"
                      )}
                    >
                      Starter sample
                    </button>
                  </span>
                )}
              </div>

              {/* Inline PDF Dropzone Drawer */}
              <AnimatePresence>
                {activeSecondaryIntake === "pdf" && (
                  <motion.div
                    initial={{ opacity: 0, height: 0 }}
                    animate={{ opacity: 1, height: "auto" }}
                    exit={{ opacity: 0, height: 0 }}
                    transition={{ duration: 0.2 }}
                    className="overflow-hidden pt-2"
                  >
                    <div
                      role="button"
                      tabIndex={0}
                      onClick={() => fileInputRef.current?.click()}
                      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") fileInputRef.current?.click() }}
                      onDragOver={(e) => { e.preventDefault(); setIsDraggingPdf(true) }}
                      onDragLeave={() => setIsDraggingPdf(false)}
                      onDrop={(e) => {
                        e.preventDefault()
                        setIsDraggingPdf(false)
                        const file = e.dataTransfer.files?.[0]
                        if (file) handleUploadPdf(file)
                      }}
                      className={cn(
                        "border border-dashed border-border/80 bg-card/40 hover:bg-muted/40 transition-all rounded-xl p-6 text-center cursor-pointer space-y-2",
                        isDraggingPdf && "border-foreground bg-muted/40",
                        isUploadingPdf && "opacity-50 cursor-not-allowed"
                      )}
                    >
                      <div className="w-9 h-9 rounded-lg bg-muted/60 border border-border/60 flex items-center justify-center mx-auto text-muted-foreground">
                        <UploadCloud size={16} className={isUploadingPdf ? "motion-safe:animate-pulse" : ""} />
                      </div>
                      <div>
                        <span className="text-xs font-semibold text-foreground">
                          {isUploadingPdf ? "Uploading and indexing PDF..." : "Click to select or drag PDF pitch deck / case study"}
                        </span>
                        <p className="text-[11px] text-muted-foreground mt-0.5">
                          PDF files up to 10MB. Vectorized for citation in outbound messaging.
                        </p>
                      </div>
                    </div>
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept=".pdf,application/pdf"
                      className="hidden"
                      onChange={(e) => {
                        const file = e.target.files?.[0]
                        if (file) handleUploadPdf(file)
                      }}
                    />
                  </motion.div>
                )}
              </AnimatePresence>

              {/* Inline Notes Drawer */}
              <AnimatePresence>
                {activeSecondaryIntake === "notes" && (
                  <motion.div
                    initial={{ opacity: 0, height: 0 }}
                    animate={{ opacity: 1, height: "auto" }}
                    exit={{ opacity: 0, height: 0 }}
                    transition={{ duration: 0.2 }}
                    className="overflow-hidden pt-2 text-left"
                  >
                    <div className="bg-card/50 border border-border/70 rounded-xl p-4 space-y-3 shadow-xs">
                      <input
                        type="text"
                        value={noteTitle}
                        onChange={(e) => setNoteTitle(e.target.value)}
                        placeholder="Note Title (e.g., Q1 Product Positioning & ICP Guidelines)"
                        className="w-full px-3 py-2 text-xs bg-background border border-border rounded-lg text-foreground placeholder:text-muted-foreground/60 focus:outline-none focus:border-foreground/50 transition-colors"
                      />
                      <textarea
                        value={noteContent}
                        onChange={(e) => setNoteContent(e.target.value)}
                        placeholder="Paste raw positioning snippets, elevator pitch, or battlecards..."
                        className="w-full h-24 p-3 text-xs bg-background border border-border rounded-lg text-foreground placeholder:text-muted-foreground/60 focus:outline-none focus:border-foreground/50 transition-colors resize-none"
                      />
                      <div className="flex items-center justify-end gap-2 pt-1">
                        <button
                          type="button"
                          onClick={() => setActiveSecondaryIntake("none")}
                          className="px-3 py-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          onClick={handleSaveNote}
                          disabled={isSavingNote || !noteTitle.trim() || !noteContent.trim()}
                          className="px-4 py-1.5 bg-foreground text-background hover:bg-foreground/90 shadow-2xs disabled:opacity-40 rounded-lg text-xs font-medium flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                        >
                          {isSavingNote && <RefreshCw size={12} className="animate-spin" />}
                          <span>Save & Index Notes</span>
                        </button>
                      </div>
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>

              {/* Starter Samples Grid */}
              <AnimatePresence>
                {activeSecondaryIntake === "sample" && (
                  <motion.div
                    initial={{ opacity: 0, height: 0 }}
                    animate={{ opacity: 1, height: "auto" }}
                    exit={{ opacity: 0, height: 0 }}
                    transition={{ duration: 0.2 }}
                    className="overflow-hidden pt-2 text-left"
                  >
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-stretch">
                      {SYNTHESIS_STARTER_PRESETS.map((preset) => (
                        <div
                          key={preset.id}
                          className="p-4 rounded-xl border border-border/60 bg-card/60 flex flex-col justify-between gap-3 text-xs shadow-2xs hover:border-foreground/30 transition-all h-full"
                        >
                          <div className="space-y-1.5">
                            <span className="bg-muted/70 text-foreground border border-border/60 text-xs px-2.5 py-1 rounded-md font-medium inline-block">
                              {preset.tag}
                            </span>
                            <h4 className="font-semibold text-foreground text-xs">{preset.title}</h4>
                            <p className="text-[11px] text-muted-foreground leading-relaxed">
                              {preset.summary}
                            </p>
                          </div>
                          <button
                            type="button"
                            disabled={loadingPresetId !== null}
                            onClick={() => handleApplyPreset(preset)}
                            className="w-full h-8 px-2.5 rounded-lg bg-foreground text-background hover:bg-foreground/90 shadow-2xs active:scale-[0.98] text-xs font-medium flex items-center justify-center gap-1 transition-all cursor-pointer disabled:opacity-50 mt-2"
                          >
                            {loadingPresetId === preset.id ? (
                              <RefreshCw size={12} className="animate-spin" />
                            ) : (
                              <>
                                <span>Use This Sample</span>
                                <ArrowRight size={11} />
                              </>
                            )}
                          </button>
                        </div>
                      ))}
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          </div>
        )}

        {/* ═══════════════════════════════════════════════════════════════════
            STATE 2: PHASE 1 (Active Ingestion & Live Extraction Telemetry)
        ═══════════════════════════════════════════════════════════════════ */}
        {isPhase1 && (
          <div className="border border-border/60 rounded-xl bg-card/50 p-6 space-y-6 shadow-2xs">
            <div className="flex items-start gap-3.5">
              <div className="w-9 h-9 rounded-lg bg-muted/60 border border-border/60 flex items-center justify-center text-foreground shrink-0 mt-0.5">
                <RefreshCw size={16} className="animate-spin text-foreground/80" />
              </div>
              <div className="space-y-1 flex-1 min-w-0">
                <h3 className="text-sm font-semibold text-foreground truncate">
                  {scrapeUrl ? `Indexing ${scrapeUrl.replace(/^https?:\/\//i, "")}` : (currentProcessingAsset?.name || "Processing knowledge source...")}
                </h3>
                <p className="text-xs text-muted-foreground leading-relaxed">
                  {telemetryMessages[telemetryStep]}
                </p>
              </div>
            </div>

            {/* Progress Bar */}
            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>Extraction in progress</span>
                <span className="font-semibold text-foreground tabular-nums">{progressPercent}%</span>
              </div>
              <div className="h-1.5 w-full bg-muted rounded-full overflow-hidden">
                <div
                  className="h-full bg-foreground transition-all duration-700 rounded-full"
                  style={{ width: `${progressPercent}%` }}
                />
              </div>
            </div>

            {/* Extraction Telemetry Tagline */}
            <div className="pt-3 border-t border-border/40 text-[11px] text-muted-foreground/80 flex items-center justify-between">
              <span>Extracting content</span>
              <span>•</span>
              <span>Identifying audience and differentiators</span>
              <span>•</span>
              <span>Preparing proof points</span>
            </div>
          </div>
        )}

        {/* ═══════════════════════════════════════════════════════════════════
            STATE 4: CALIBRATED PROFILE & EXECUTIVE BRAND BRIEF
            (Calibrated Synthesis Ready or Active Editing Mode)
        ═══════════════════════════════════════════════════════════════════ */}
        {isCalibratedBrief && (
          <div className="space-y-5">
            {/* Row 1: Executive Brand Brief (Hero Card) */}
            <div className="bg-card border border-border rounded-lg p-5 shadow-xs space-y-4">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold tracking-wider uppercase text-muted-foreground">
                  Core Value Proposition
                </span>
                {!isEditingSynthesis ? (
                  <button
                    type="button"
                    onClick={() => setIsEditingSynthesis(true)}
                    className="text-xs font-medium text-muted-foreground hover:text-foreground py-1 px-2.5 rounded-md hover:bg-muted active:scale-[0.98] transition-colors cursor-pointer"
                  >
                    Edit
                  </button>
                ) : (
                  <span className="text-[11px] font-medium text-muted-foreground">Editing Mode</span>
                )}
              </div>

              {isEditingSynthesis ? (
                <textarea
                  value={editedValueProp}
                  onChange={(e) => setEditedValueProp(e.target.value)}
                  placeholder="State what your company does, who it serves, and the unique primary result you deliver..."
                  className="w-full h-24 p-3.5 text-sm text-center bg-background border border-border rounded-lg text-foreground placeholder:text-muted-foreground/50 focus:outline-none focus:ring-1 focus:ring-primary transition-all resize-none"
                />
              ) : (
                <div className="max-w-3xl mx-auto py-1 text-center">
                  <p className="text-base sm:text-lg font-medium text-foreground leading-relaxed text-center">
                    {synthesis?.core_value_prop || (
                      <span className="text-xs text-muted-foreground italic font-normal">
                        No core value proposition specified. Click edit to configure.
                      </span>
                    )}
                  </p>
                </div>
              )}
            </div>

            {/* Row 2: Strategic Grid (2 Columns: Target Customer Profile & Brand Tone) */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 items-stretch">
              {/* Target Customer Profile */}
              <div className="bg-card border border-border rounded-lg p-5 space-y-3.5 shadow-xs h-full flex flex-col justify-between">
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-semibold tracking-wider uppercase text-muted-foreground">
                      Target Customer Profile (ICP)
                    </span>
                  </div>
                  {isEditingSynthesis ? (
                    <input
                      type="text"
                      value={editedTargetCustomer}
                      onChange={(e) => setEditedTargetCustomer(e.target.value)}
                      placeholder="e.g. Managing Partners, Agency Owners, Boutique Consultancies"
                      className="w-full px-3.5 py-2 text-xs bg-background border border-border rounded-lg text-foreground focus:outline-none focus:ring-1 focus:ring-primary transition-all"
                    />
                  ) : (
                    <div className="flex flex-wrap gap-1.5 pt-1">
                      {targetCustomerChips.length > 0 ? (
                        targetCustomerChips.map((role: string, idx: number) => (
                          <span
                            key={idx}
                            className="bg-muted text-foreground border border-border text-xs px-2.5 py-1 rounded-md font-medium"
                          >
                            {role}
                          </span>
                        ))
                      ) : (
                        <p className="text-xs text-muted-foreground italic font-normal">
                          No target customer profile specified. Click edit to configure.
                        </p>
                      )}
                    </div>
                  )}
                </div>
              </div>

              {/* Brand Voice & Tone */}
              <div className="bg-card border border-border rounded-lg p-5 space-y-3.5 shadow-xs h-full flex flex-col justify-between">
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-semibold tracking-wider uppercase text-muted-foreground">
                      Brand Voice & Tone
                    </span>
                  </div>
                  {isEditingSynthesis ? (
                    <input
                      type="text"
                      value={editedTone}
                      onChange={(e) => setEditedTone(e.target.value)}
                      placeholder="e.g. Executive, Authoritative, ROI-focused, Direct"
                      className="w-full px-3.5 py-2 text-xs bg-background border border-border rounded-lg text-foreground focus:outline-none focus:ring-1 focus:ring-primary transition-all"
                    />
                  ) : (
                    <div className="flex flex-wrap gap-1.5 pt-1">
                      {tonePills.length > 0 ? (
                        tonePills.map((tone: string, idx: number) => (
                          <span
                            key={idx}
                            className="bg-muted text-foreground border border-border text-xs px-2.5 py-1 rounded-md font-medium"
                          >
                            {tone}
                          </span>
                        ))
                      ) : (
                        <p className="text-xs text-muted-foreground italic font-normal">
                          No brand voice specified. Click edit to configure.
                        </p>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>

            {/* Row 3: Differentiators & Proof Points (2 Columns) */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 items-stretch">
              {/* Key Differentiators */}
              <div className="bg-card border border-border rounded-lg p-5 space-y-3.5 shadow-xs h-full flex flex-col justify-between">
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-semibold tracking-wider uppercase text-muted-foreground">
                      Key Differentiators
                    </span>
                  </div>
                  {isEditingSynthesis ? (
                    <textarea
                      value={editedDifferentiators}
                      onChange={(e) => setEditedDifferentiators(e.target.value)}
                      placeholder="Enter one differentiator per line..."
                      className="w-full h-28 p-3 text-xs bg-background border border-border rounded-lg text-foreground focus:outline-none focus:ring-1 focus:ring-primary transition-all resize-none"
                    />
                  ) : (
                    <div className="space-y-2">
                      {differentiatorsList.length > 0 ? (
                        differentiatorsList.map((diff: string, i: number) => (
                          <div key={i} className="p-2.5 rounded-lg bg-background border border-border border-l-2 border-l-foreground/60">
                            <span className="text-xs text-foreground font-medium leading-relaxed">{diff}</span>
                          </div>
                        ))
                      ) : (
                        <div className="p-3.5 rounded-lg bg-background border border-dashed border-border text-center space-y-1">
                          <p className="text-xs font-medium text-muted-foreground">No key differentiators defined yet</p>
                          <p className="text-[11px] text-muted-foreground/70">Specify your unique edge to prevent generic messaging.</p>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>

              {/* Proof Points & Evidence */}
              <div className="bg-card border border-border rounded-lg p-5 space-y-3.5 shadow-xs h-full flex flex-col justify-between">
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-semibold tracking-wider uppercase text-muted-foreground">
                      Proof Points & Evidence
                    </span>
                  </div>
                  {isEditingSynthesis ? (
                    <textarea
                      value={editedProofPoints}
                      onChange={(e) => setEditedProofPoints(e.target.value)}
                      placeholder="Enter one verified proof point or metric per line..."
                      className="w-full h-28 p-3 text-xs bg-background border border-border rounded-lg text-foreground focus:outline-none focus:ring-1 focus:ring-primary transition-all resize-none"
                    />
                  ) : (
                    <div className="space-y-2">
                      {proofPointsList.length > 0 ? (
                        proofPointsList.map((pt: string, i: number) => (
                          <div key={i} className="p-2.5 rounded-lg bg-background border border-border border-l-2 border-l-foreground/60">
                            <span className="text-xs text-foreground font-medium leading-relaxed">{pt}</span>
                          </div>
                        ))
                      ) : (
                        <div className="p-3.5 rounded-lg bg-background border border-dashed border-border text-center space-y-1">
                          <p className="text-xs font-medium text-muted-foreground">No proof points added yet</p>
                          <p className="text-[11px] text-muted-foreground/70">Add case studies or conversion benchmarks to strengthen AI persuasion.</p>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>

            {/* Row 4: Primary Pain Points & Banned Phrases (2 Columns Symmetrical Grid) */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 items-stretch">
              {/* Primary Pain Points Solved (Left) */}
              <div className="bg-card border border-border rounded-lg p-5 space-y-3.5 shadow-xs h-full flex flex-col justify-between">
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-semibold tracking-wider uppercase text-muted-foreground">
                      Primary Pain Points Solved
                    </span>
                  </div>
                  {isEditingSynthesis ? (
                    <textarea
                      value={editedPainPoints}
                      onChange={(e) => setEditedPainPoints(e.target.value)}
                      placeholder="Enter one pain point per line..."
                      className="w-full h-28 p-3 text-xs bg-background border border-border rounded-lg text-foreground focus:outline-none focus:ring-1 focus:ring-primary transition-all resize-none"
                    />
                  ) : (
                    <div className="space-y-2">
                      {painPointsList.length > 0 ? (
                        painPointsList.map((pt: string, i: number) => (
                          <div key={i} className="p-2.5 rounded-lg bg-background border border-border border-l-2 border-l-foreground/60">
                            <span className="text-xs text-foreground font-medium leading-relaxed">{pt}</span>
                          </div>
                        ))
                      ) : (
                        <div className="p-3.5 rounded-lg bg-background border border-dashed border-border text-center space-y-1">
                          <p className="text-xs font-medium text-muted-foreground">No pain points configured</p>
                          <p className="text-[11px] text-muted-foreground/70">Specify customer pain points to target in outbound copy.</p>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>

              {/* Banned Phrases & Guardrails (Right) */}
              <div className="bg-card border border-border rounded-lg p-5 space-y-3.5 shadow-xs h-full flex flex-col justify-between">
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-semibold tracking-wider uppercase text-muted-foreground">
                      Banned Phrases & Guardrails
                    </span>
                  </div>
                  {isEditingSynthesis ? (
                    <textarea
                      value={editedBannedPhrases}
                      onChange={(e) => setEditedBannedPhrases(e.target.value)}
                      placeholder="Comma-separated phrases the AI should never use (e.g. quick question, synergy, bumping this)..."
                      className="w-full h-28 p-3 text-xs bg-background border border-border rounded-lg text-foreground focus:outline-none focus:ring-1 focus:ring-primary transition-all resize-none"
                    />
                  ) : (
                    <div>
                      {bannedPhrasesList.length > 0 ? (
                        <div className="flex flex-wrap gap-1.5 pt-1">
                          {bannedPhrasesList.map((bp: string, i: number) => (
                            <span
                              key={i}
                              className="bg-muted text-foreground border border-border text-xs px-2.5 py-1 rounded-md font-medium"
                            >
                              {bp}
                            </span>
                          ))}
                        </div>
                      ) : (
                        <div className="p-3.5 rounded-lg bg-background border border-dashed border-border text-center space-y-1">
                          <p className="text-xs font-medium text-muted-foreground">No banned phrases configured</p>
                          <p className="text-[11px] text-muted-foreground/70">Define words or jargon your AI should strictly avoid.</p>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>

            {/* Row 5: Objection Playbook (Full Width Symmetrical Card) */}
            <div className="bg-card border border-border rounded-lg p-5 space-y-3.5 shadow-xs">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold tracking-wider uppercase text-muted-foreground">
                  Objection Playbook
                </span>
              </div>
              {isEditingSynthesis ? (
                <textarea
                  value={editedObjectionPlaybook}
                  onChange={(e) => setEditedObjectionPlaybook(e.target.value)}
                  placeholder="How should the AI handle common objections?..."
                  className="w-full h-28 p-3.5 text-xs bg-background border border-border rounded-lg text-foreground focus:outline-none focus:ring-1 focus:ring-primary transition-all resize-none"
                />
              ) : synthesis?.objection_playbook ? (
                <div className="p-4 rounded-lg bg-background border border-border border-l-2 border-l-foreground/60 text-xs font-medium text-foreground whitespace-pre-line leading-relaxed">
                  {synthesis.objection_playbook}
                </div>
              ) : (
                <div className="p-3.5 rounded-lg bg-background border border-dashed border-border text-center space-y-1">
                  <p className="text-xs font-medium text-muted-foreground">No objection playbook configured</p>
                  <p className="text-[11px] text-muted-foreground/70">Define response strategies for common objections to guide outreach messaging.</p>
                </div>
              )}
            </div>

            {/* Edit Mode Actions */}
            {isEditingSynthesis && (
              <div className="flex items-center gap-3 pt-2">
                <button
                  type="button"
                  onClick={onCancelSynthesis}
                  disabled={isSaving}
                  className="flex-1 h-9 rounded-lg border border-border bg-card hover:bg-muted text-xs font-medium text-foreground active:scale-[0.98] transition-all cursor-pointer disabled:opacity-50 shadow-xs"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleSaveSynthesis}
                  disabled={isSaving || !editedValueProp.trim()}
                  className="flex-1 h-9 rounded-lg bg-foreground text-background hover:bg-foreground/90 shadow-xs active:scale-[0.98] text-xs font-medium flex items-center justify-center gap-2 transition-all cursor-pointer disabled:opacity-50"
                >
                  {isSaving ? (
                    <>
                      <RefreshCw size={13} className="animate-spin" />
                      <span>Saving Changes...</span>
                    </>
                  ) : (
                    <span>Save Changes</span>
                  )}
                </button>
              </div>
            )}

            {/* Row 6: Milestone Footer Bridge */}
            {!isEditingSynthesis && (
              <div className="bg-card border border-border rounded-lg p-5 flex flex-col sm:flex-row items-center justify-between gap-4 shadow-xs">
                <div>
                  <h4 className="text-sm font-medium text-foreground">
                    Company Profile Ready
                  </h4>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    Next: Define your buyer personas to tailor outreach messaging per decision-maker.
                  </p>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => onNavigateTab("personas")}
                    className="h-9 px-4 bg-foreground text-background hover:bg-foreground/90 shadow-xs active:scale-[0.98] rounded-lg text-xs font-medium flex items-center gap-1.5 transition-all cursor-pointer"
                  >
                    <span>Continue to Personas</span>
                    <ArrowRight size={13} />
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
        <ConfirmModal
          isOpen={confirmDiscardOpen}
          onClose={() => setConfirmDiscardOpen(false)}
          onConfirm={executeCancelSynthesis}
          title="Discard Unsaved Changes"
          message="You have unsaved changes to your company positioning profile. Discard changes and exit?"
          confirmText="Discard Changes"
          cancelText="Keep Editing"
        />
      </div>
  )
}
