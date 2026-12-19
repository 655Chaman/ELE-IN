import { useState, useRef } from "react"
import {
  Cpu,
  Terminal,
  Shield,
  Binary,
  Lock,
  CheckCircle2,
  Globe,
  Sparkles,
  FileText,
  ChevronDown,
  ChevronUp
} from "lucide-react"
import { toast } from "sonner"
import { friendlyToast } from "../FriendlyError"
import { fetchWithAuth, fetcher } from "@/lib/apiClient"
import { isPaidWorkspaceTier, isEnterpriseWorkspaceTier } from "@/lib/tierUtils"
import { usePaywall } from "@/contexts/PaywallContext"
import { cn } from "@/lib/utils"
import useSWR from "swr"

const ALLOWED_EXTENSIONS = [".js", ".mjs", ".ts", ".wasm", ".zip", ".crx", ".json"]

export function UploadCodeModal({
  mutateAssets,
  mutateObjections
}: {
  mutateAssets: () => void
  mutateObjections?: () => void
}) {
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [isUploading, setIsUploading] = useState(false)
  const [isDragging, setIsDragging] = useState(false)
  const [targetUrl, setTargetUrl] = useState("")
  const [isProfiling, setIsProfiling] = useState(false)
  const [showMarkdownDossier, setShowMarkdownDossier] = useState(false)
  const [profileResult, setProfileResult] = useState<{
    profile: {
      domain: string
      url: string
      frameworks: string[]
      integrations: string[]
      storage_mechanisms: string[]
      discovered_endpoints: string[]
      wasm_detected: boolean
      markdown_profile?: string
    }
    battlecards: Array<{
      trigger: string
      playbook: string
    }>
  } | null>(null)

  const { openPaywall } = usePaywall()

  const { data: billingData } = useSWR<{ tier?: string }>('/api/elein/workspaces/billing', fetcher)
  const isBillingResolved = Boolean(billingData)
  const tier = billingData?.tier || 'FREE'
  const isPro = isBillingResolved && isPaidWorkspaceTier(tier)
  const isEnterprise = isBillingResolved && isEnterpriseWorkspaceTier(tier)
  const maxAssets = isPro ? (isEnterprise ? 100 : 25) : 3

  const { data: assets } = useSWR<any[]>('/api/assets/knowledge/assets', fetcher)
  const activeAssets = Array.isArray(assets)
    ? assets.filter((a: any) => a.status !== "failed" && a.status !== "error")
    : []
  const currentCount = activeAssets.length
  const isCapped = isBillingResolved && !isPro && currentCount >= maxAssets

  const handleZoneClick = () => {
    if (isUploading) return
    if (isCapped) {
      openPaywall({ featureName: "Codebase Knowledge Engine" })
      toast.info(`Free plan limit reached (${currentCount}/${maxAssets} sources). Upgrade to Growth Pro to ingest full technical codebases.`)
      return
    }
    fileInputRef.current?.click()
  }

  const uploadCodeFile = async (file: File) => {
    if (isCapped) {
      openPaywall({ featureName: "Codebase Knowledge Engine" })
      toast.info(`Free plan limit reached (${currentCount}/${maxAssets} sources). Upgrade to Growth Pro to ingest technical codebases.`)
      return
    }

    const dotIdx = file.name.lastIndexOf('.')
    const ext = dotIdx > 0 ? file.name.substring(dotIdx).toLowerCase() : ''
    if (!ext || !ALLOWED_EXTENSIONS.includes(ext)) {
      toast.error(`Unsupported file type '${ext || "unknown"}'. Allowed: .js, .mjs, .ts, .wasm, .zip, .crx, .json`)
      return
    }

    if (file.size < 8) {
      toast.error("Uploaded artifact is empty or corrupt (minimum 8 bytes required).")
      return
    }

    if (file.size > 25 * 1024 * 1024) {
      toast.error("File exceeds maximum allowed size of 25MB.")
      return
    }

    setIsUploading(true)

    try {
      const formData = new FormData()
      formData.append("file", file)

      const res = await fetchWithAuth("/api/assets/knowledge/upload/code", {
        method: "POST",
        body: formData
      })

      if (!res.ok) {
        if (res.status === 402 || res.status === 403) {
          openPaywall({ featureName: "Codebase Knowledge Engine" })
          toast.info(`Knowledge Base limit reached (${currentCount}/${maxAssets} sources). Upgrade to Growth Pro for up to 25 sources.`)
          return
        }
        const errorText = await res.text()
        let detail = errorText
        try {
          const parsed = JSON.parse(errorText)
          detail = parsed.detail || detail
        } catch (_) {}
        throw new Error(detail)
      }

      toast.success(`Queued ${file.name} for technical analysis!`)
      mutateAssets()
    } catch (e: any) {
      friendlyToast('Failed to upload technical artifact. Please try again.', e)
    } finally {
      setIsUploading(false)
      if (fileInputRef.current) fileInputRef.current.value = ""
    }
  }

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    uploadCodeFile(file)
  }

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault()
    setIsDragging(false)
    if (isUploading) return
    const file = e.dataTransfer.files?.[0]
    if (!file) return
    uploadCodeFile(file)
  }

  const handleProfileUrl = async (e?: React.FormEvent) => {
    if (e) e.preventDefault()
    if (isCapped) {
      openPaywall({ featureName: "Codebase Knowledge Engine" })
      toast.info(`Free plan limit reached (${currentCount}/${maxAssets} sources). Upgrade to Growth Pro to ingest technical codebases.`)
      return
    }
    const clean = targetUrl.trim()
    if (!clean) {
      toast.error("Please enter a target URL to profile.")
      return
    }
    if (!clean.startsWith("http://") && !clean.startsWith("https://")) {
      toast.error("Invalid URL: must start with http:// or https://")
      return
    }

    setIsProfiling(true)
    setShowMarkdownDossier(false)
    try {
      const res = await fetchWithAuth("/api/assets/knowledge/profile-url", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: clean })
      })

      if (!res.ok) {
        if (res.status === 402 || res.status === 403) {
          openPaywall({ featureName: "Codebase Knowledge Engine" })
          toast.info(`Knowledge Base limit reached (${currentCount}/${maxAssets} sources). Upgrade to Growth Pro for up to 25 sources.`)
          return
        }
        const errorText = await res.text()
        let detail = errorText
        try {
          const parsed = JSON.parse(errorText)
          detail = parsed.detail || detail
        } catch (_) {}
        throw new Error(detail)
      }

      const data = await res.json()
      setProfileResult(data)
      toast.success(`Profiled ${data.profile?.domain || clean} and saved ${data.battlecards?.length || 0} battlecards to Objection Playbooks.`)
      mutateAssets()
      if (mutateObjections) mutateObjections()
    } catch (err: any) {
      friendlyToast("Failed to profile target URL", err)
    } finally {
      setIsProfiling(false)
    }
  }

  return (
    <div className="space-y-6">
      {/* ── Capabilities Header Cards ── */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-left">
        <div className="p-3.5 rounded-lg border border-border bg-card shadow-xs flex items-start gap-3">
          <div className="w-8 h-8 rounded-lg bg-muted/60 border border-border/50 text-foreground/80 flex items-center justify-center shrink-0">
            <Terminal size={15} />
          </div>
          <div>
            <h4 className="text-xs font-semibold text-foreground">Framework &amp; Route Detection</h4>
            <p className="text-[11px] text-muted-foreground mt-0.5 leading-relaxed">
              Identifies frontend frameworks, API routes, and client integrations inside web bundles.
            </p>
          </div>
        </div>

        <div className="p-3.5 rounded-lg border border-border bg-card shadow-xs flex items-start gap-3">
          <div className="w-8 h-8 rounded-lg bg-muted/60 border border-border/50 text-foreground/80 flex items-center justify-center shrink-0">
            <Binary size={15} />
          </div>
          <div>
            <h4 className="text-xs font-semibold text-foreground">Extension &amp; Wasm Inspection</h4>
            <p className="text-[11px] text-muted-foreground mt-0.5 leading-relaxed">
              Unpacks Chrome extension manifests and WebAssembly sections into searchable technical context.
            </p>
          </div>
        </div>

        <div className="p-3.5 rounded-lg border border-border bg-card shadow-xs flex items-start gap-3">
          <div className="w-8 h-8 rounded-lg bg-primary/10 border border-primary/20 text-primary flex items-center justify-center shrink-0">
            <Shield size={15} />
          </div>
          <div>
            <h4 className="text-xs font-semibold text-foreground">Secret &amp; Credential Masking</h4>
            <p className="text-[11px] text-muted-foreground mt-0.5 leading-relaxed">
              Redacts API keys, JWTs, Stripe/Slack tokens, and private credentials before RAG indexing.
            </p>
          </div>
        </div>
      </div>

      {/* ── Dropzone Area ── */}
      <div
        role="button"
        tabIndex={isUploading ? -1 : 0}
        onClick={handleZoneClick}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            handleZoneClick()
          }
        }}
        onDragOver={(e) => { e.preventDefault(); setIsDragging(true) }}
        onDragLeave={() => setIsDragging(false)}
        onDrop={handleDrop}
        className={cn(
          "relative group border border-dashed rounded-xl p-8 text-center transition-all cursor-pointer flex flex-col items-center justify-center gap-3 overflow-hidden",
          isDragging
            ? "border-primary bg-primary/5 ring-2 ring-primary/20"
            : isCapped
            ? "border-border/50 bg-muted/10 opacity-85"
            : "border-border/70 hover:border-foreground/40 hover:bg-muted/15",
          isUploading && "pointer-events-none opacity-60"
        )}
      >
        <input
          ref={fileInputRef}
          type="file"
          accept=".js,.mjs,.ts,.wasm,.zip,.crx,.json"
          onChange={handleFileUpload}
          disabled={isUploading}
          className="hidden"
          aria-label="Upload code intelligence artifact"
        />

        <div className={cn(
          "w-11 h-11 rounded-xl flex items-center justify-center transition-colors border",
          isDragging
            ? "bg-primary/10 border-primary/30 text-primary"
            : "bg-muted/50 border-border/50 text-muted-foreground group-hover:text-foreground"
        )}>
          {isCapped ? (
            <Lock size={18} className="text-amber-500" />
          ) : isUploading ? (
            <div className="w-5 h-5 rounded-full border-2 border-foreground border-t-transparent animate-spin" />
          ) : (
            <Cpu size={18} />
          )}
        </div>

        <div className="space-y-1 max-w-md">
          <p className="text-xs font-semibold text-foreground">
            {isUploading ? "Uploading & Analyzing Artifact..." : isCapped ? "Knowledge Storage Limit Reached" : "Upload Code Artifact or Binary"}
          </p>
          <p className="text-[11px] text-muted-foreground leading-relaxed">
            {isCapped
              ? `You've reached the free tier limit of ${maxAssets} active sources across Knowledge Base. Upgrade to Growth Pro for up to 25 sources.`
              : "Drag & drop web bundles (.js, .mjs, .ts, .json), WebAssembly binaries (.wasm), or extensions (.crx, .zip)."}
          </p>
        </div>

        <div className="flex flex-wrap items-center justify-center gap-1.5 pt-1 text-[11px] text-muted-foreground font-mono">
          <span className="px-2 py-0.5 rounded-md bg-muted/60 border border-border/40">.wasm</span>
          <span className="px-2 py-0.5 rounded-md bg-muted/60 border border-border/40">.zip / .crx</span>
          <span className="px-2 py-0.5 rounded-md bg-muted/60 border border-border/40">.js / .mjs / .ts</span>
          <span className="px-2 py-0.5 rounded-md bg-muted/60 border border-border/40">.json</span>
          <span>·</span>
          <span>Max 25MB</span>
        </div>
      </div>

      {/* ── Live Target Web-App Profiler Card ── */}
      <div className="rounded-lg border border-border bg-card p-5 space-y-4 text-left shadow-xs">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-muted/60 border border-border/50 text-foreground/80 flex items-center justify-center shrink-0">
              <Globe size={16} />
            </div>
            <div>
              <h3 className="text-xs font-semibold text-foreground flex flex-wrap items-center gap-2">
                <span>Live Target Web-App Profiler</span>
                <span className="text-[11px] font-medium px-2 py-0.5 rounded-md bg-primary/10 text-primary border border-primary/20">
                  Bundle &amp; Stack Fingerprint
                </span>
              </h3>
              <p className="text-[11px] text-muted-foreground mt-0.5">
                Inspect a prospect or competitor web app URL to catalog client tech stacks into RAG and generate grounded objection playbooks.
              </p>
            </div>
          </div>
        </div>

        <form onSubmit={handleProfileUrl} className="flex flex-col sm:flex-row gap-2">
          <div className="relative flex-1 min-w-0">
            <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none text-muted-foreground">
              <Globe size={14} />
            </div>
            <input
              type="url"
              value={targetUrl}
              onChange={(e) => setTargetUrl(e.target.value)}
              placeholder="https://app.prospect-or-competitor.com"
              disabled={isProfiling}
              className="w-full h-9 bg-background border border-border/70 rounded-lg pl-9 pr-3 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring disabled:opacity-50"
            />
          </div>
          <button
            type="submit"
            disabled={isProfiling || !targetUrl.trim()}
            className="h-9 px-4 rounded-lg bg-foreground hover:bg-foreground/90 text-background text-xs font-medium flex items-center justify-center gap-2 transition-colors disabled:opacity-50 disabled:pointer-events-none shrink-0 cursor-pointer whitespace-nowrap"
          >
            {isProfiling ? (
              <>
                <div className="w-3.5 h-3.5 border-2 border-background border-t-transparent rounded-full animate-spin" />
                <span>Profiling Stack...</span>
              </>
            ) : (
              <>
                <Sparkles size={13} />
                <span>Profile &amp; Generate Battlecards</span>
              </>
            )}
          </button>
        </form>

        {/* Profiler Output Results */}
        {profileResult && (
          <div className="mt-4 pt-4 border-t border-border/60 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="text-xs font-semibold text-foreground">
                  Architecture Fingerprint:
                </span>
                <span className="text-xs font-mono text-foreground bg-muted px-2 py-0.5 rounded border border-border">
                  {profileResult.profile.domain}
                </span>
              </div>
              <div className="flex items-center gap-3">
                {profileResult.profile.markdown_profile && (
                  <button
                    type="button"
                    onClick={() => setShowMarkdownDossier(!showMarkdownDossier)}
                    className="text-[11px] font-medium text-foreground hover:text-primary flex items-center gap-1 cursor-pointer"
                  >
                    <FileText size={12} />
                    <span>{showMarkdownDossier ? "Hide Dossier" : "View Dossier"}</span>
                    {showMarkdownDossier ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setProfileResult(null)
                    setShowMarkdownDossier(false)
                  }}
                  className="text-[11px] text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
                >
                  Clear
                </button>
              </div>
            </div>

            {/* Badges */}
            <div className="flex flex-wrap items-center gap-1.5">
              {profileResult.profile.wasm_detected ? (
                <span className="px-2 py-0.5 rounded-md bg-primary/10 border border-primary/20 text-primary text-[11px] font-mono flex items-center gap-1">
                  <Binary size={11} /> Wasm Module Detected
                </span>
              ) : (
                <span className="px-2 py-0.5 rounded-md bg-muted border border-border/60 text-muted-foreground text-[11px] font-mono">
                  JS Client Stack
                </span>
              )}

              {profileResult.profile.frameworks.map((fw) => (
                <span key={fw} className="px-2 py-0.5 rounded-md bg-muted text-foreground border border-border text-[11px] font-mono">
                  {fw}
                </span>
              ))}

              {profileResult.profile.integrations.map((itg) => (
                <span key={itg} className="px-2 py-0.5 rounded-md bg-muted/60 border border-border/60 text-foreground text-[11px] font-mono">
                  {itg}
                </span>
              ))}

              {profileResult.profile.discovered_endpoints?.length > 0 && (
                <span className="px-2 py-0.5 rounded-md bg-muted/60 border border-border/60 text-muted-foreground text-[11px] font-mono">
                  {profileResult.profile.discovered_endpoints.length} API Routes Mapped
                </span>
              )}
            </div>

            {showMarkdownDossier && profileResult.profile.markdown_profile && (
              <pre className="p-3 rounded-lg bg-muted/30 border border-border text-[11px] font-mono text-foreground whitespace-pre-wrap max-h-60 overflow-y-auto custom-scrollbar leading-relaxed">
                {profileResult.profile.markdown_profile}
              </pre>
            )}

            {/* Generated Battlecards */}
            {profileResult.battlecards?.length > 0 && (
              <div className="space-y-2 pt-2">
                <div className="flex items-center gap-1.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                  <CheckCircle2 size={13} />
                  <span>Indexed into Knowledge Base &amp; Saved to Objection Playbooks:</span>
                </div>
                <div className="space-y-2">
                  {profileResult.battlecards.map((b, idx) => (
                    <div key={idx} className="p-3 rounded-lg bg-background border border-border/60 text-xs space-y-1">
                      <div className="font-semibold text-foreground flex items-center justify-between gap-2">
                        <span>Trigger: {b.trigger}</span>
                        <span className="text-[11px] font-medium text-primary bg-primary/10 px-1.5 py-0.5 rounded border border-primary/20 shrink-0">Saved</span>
                      </div>
                      <p className="text-[11px] text-muted-foreground leading-relaxed">
                        {b.playbook}
                      </p>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
