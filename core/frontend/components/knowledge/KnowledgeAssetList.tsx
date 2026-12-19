import { useState } from "react"
import {
  FileText, LinkIcon, RefreshCw, Trash2, Cpu
} from "lucide-react"
import type { KnowledgeAsset } from "./knowledge.types"
import { SYNTHESIS_STARTER_PRESETS } from "./SynthesisEditor"
import { fetchWithAuth } from "@/lib/apiClient"
import { toast } from "sonner"

interface KnowledgeAssetListProps {
  assets: KnowledgeAsset[]
  onDelete: (id: string) => void
  onRetry: (id: string) => void | Promise<void>
  mutateAssets?: () => void
  mutateSynthesis?: () => void
  mode?: "company" | "code"
  retryingAssetId?: string | null
}

export function KnowledgeAssetList({
  assets,
  onDelete,
  onRetry,
  mutateAssets,
  mutateSynthesis,
  mode = "company",
  retryingAssetId = null
}: KnowledgeAssetListProps) {
  const [loadingPresetId, setLoadingPresetId] = useState<string | null>(null)
  const [localRetryingId, setLocalRetryingId] = useState<string | null>(null)

  const handleApplyPreset = async (preset: typeof SYNTHESIS_STARTER_PRESETS[0]) => {
    if (loadingPresetId !== null) return
    try {
      setLoadingPresetId(preset.id)

      const synthPayload = {
        core_value_prop: preset.valueProp,
        identified_tone: [preset.tone],
        target_customer_profile: preset.targetCustomer,
        key_differentiators: preset.differentiators.split("\n").filter(Boolean),
        proof_points: preset.proofPoints.split("\n").filter(Boolean),
        primary_pain_points_solved: preset.painPoints.split("\n").filter(Boolean),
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
        } catch (_) {
          errMsg = `Synthesis server returned ${synthRes.status}`
        }
        throw new Error(errMsg)
      }

      const textContent = `
Product & Company Synthesis: ${preset.title}
Core Value Prop: ${preset.valueProp}
Tone: ${preset.tone}
Target Customer: ${preset.targetCustomer}
Differentiators:
${preset.differentiators}
Proof Points:
${preset.proofPoints}
Pain Points Solved:
${preset.painPoints}
Objection Playbook:
${preset.objectionPlaybook}
      `.trim()

      const uploadRes = await fetchWithAuth("/api/assets/knowledge/upload/text", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: `${preset.title} (Starter Knowledge)`,
          text: textContent
        })
      })

      if (!uploadRes.ok) {
        let uploadErr = "Failed to upload starter knowledge text"
        try {
          const errData = await uploadRes.json()
          uploadErr = errData.detail || uploadErr
        } catch (_) {
          uploadErr = `Upload server returned ${uploadRes.status}`
        }
        throw new Error(uploadErr)
      }

      toast.success(`Loaded "${preset.title}" into AI memory!`)
      if (mutateAssets) mutateAssets()
      if (mutateSynthesis) mutateSynthesis()

    } catch (err: any) {
      toast.error("Failed to load preset: " + (err.message || "Unknown error"))
    } finally {
      setLoadingPresetId(null)
    }
  }

  const handleRetryClick = async (assetId: string) => {
    if (localRetryingId || retryingAssetId) return
    setLocalRetryingId(assetId)
    try {
      await onRetry(assetId)
    } finally {
      setLocalRetryingId(null)
    }
  }

  // ─── Contextual Empty State ───
  if (assets.length === 0) {
    if (mode === "code") {
      return (
        <div className="py-10 px-6 rounded-xl border border-dashed border-border/60 bg-muted/10 text-center space-y-2.5">
          <div className="w-9 h-9 rounded-lg bg-muted/50 border border-border/50 text-muted-foreground flex items-center justify-center mx-auto">
            <Cpu size={16} />
          </div>
          <div>
            <h4 className="text-xs font-medium text-foreground">No Code Artifacts Indexed Yet</h4>
            <p className="text-[11px] text-muted-foreground mt-0.5 max-w-md mx-auto leading-relaxed">
              Upload a web bundle (.js, .mjs, .ts, .json), Chrome extension (.zip, .crx), or WebAssembly module (.wasm) above, or profile any live target web app URL.
            </p>
          </div>
        </div>
      )
    }

    return (
      <div className="py-8 px-6 rounded-xl border border-dashed border-border/60 bg-muted/10 text-center space-y-3">
        <div className="w-9 h-9 rounded-lg bg-muted/40 border border-border/40 text-muted-foreground flex items-center justify-center mx-auto">
          <FileText size={16} />
        </div>
        <div>
          <h4 className="text-xs font-medium text-foreground">No Knowledge Sources Added Yet</h4>
          <p className="text-[11px] text-muted-foreground mt-0.5 max-w-sm mx-auto">
            Connect your company website or upload a document above so outreach cites real proof points instead of generic templates.
          </p>
        </div>

        {/* Minimalist Starter Chips */}
        <div className="pt-2 flex flex-wrap items-center justify-center gap-2">
          <span className="text-[11px] text-muted-foreground font-medium uppercase tracking-wider">Or start with a template:</span>
          {SYNTHESIS_STARTER_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              disabled={loadingPresetId !== null}
              onClick={() => handleApplyPreset(preset)}
              className="px-2.5 py-1 rounded-md text-[11px] font-medium border border-border/60 bg-card hover:bg-muted text-muted-foreground hover:text-foreground transition-colors disabled:opacity-50 cursor-pointer flex items-center gap-1.5"
            >
              {loadingPresetId === preset.id ? (
                <>
                  <RefreshCw size={10} className="animate-spin" />
                  <span>Loading...</span>
                </>
              ) : (
                <span>{preset.title.split("&")[0].trim()}</span>
              )}
            </button>
          ))}
        </div>
      </div>
    )
  }

  // ─── Active Asset List ───
  return (
    <div className="space-y-2 text-left">
      {assets.map((asset) => {
        const failureReason = asset.error_msg || asset.error_message
        const isRetryingThis = retryingAssetId === asset.id || localRetryingId === asset.id
        const isAnyRetrying = retryingAssetId !== null || localRetryingId !== null
        const isFailed = asset.status === 'failed' || asset.status === 'error'
        return (
          <div
            key={asset.id || asset.name}
            className="flex items-center justify-between gap-3 p-3 rounded-lg border border-border/60 bg-card hover:border-border transition-colors"
          >
            <div className="flex items-center gap-3 min-w-0 flex-1 overflow-hidden">
              <div className="w-7 h-7 rounded-md bg-muted/60 border border-border/40 text-foreground/80 flex items-center justify-center shrink-0">
                {asset.type === 'pdf' ? (
                  <FileText size={14} />
                ) : asset.type === 'code_intelligence' ? (
                  <Cpu size={14} />
                ) : asset.type === 'text' ? (
                  <FileText size={14} />
                ) : (
                  <LinkIcon size={14} />
                )}
              </div>

              <div className="min-w-0 flex-1">
                <p className="text-xs font-medium text-foreground truncate">{asset.name}</p>

                <div className="text-[11px] text-muted-foreground flex flex-wrap items-center gap-1.5 mt-0.5">
                  <span>{asset.type === 'url' ? 'Website' : asset.type === 'pdf' ? 'PDF' : asset.type === 'code_intelligence' ? 'Deep Code & Wasm' : 'Notes'}</span>
                  <span>·</span>
                  {asset.status === 'processing' ? (
                    <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-medium bg-muted/70 text-foreground border border-border/60">
                      Indexing...
                    </span>
                  ) : asset.status === 'queued' ? (
                    <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-medium bg-muted/70 text-foreground border border-border/60">
                      Queued
                    </span>
                  ) : isFailed ? (
                    <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-medium bg-destructive/10 text-destructive border border-destructive/20">
                      Failed
                    </span>
                  ) : (
                    <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[11px] font-medium bg-primary/10 text-primary border border-primary/20">
                      {asset.chunk_count ? `Indexed (${asset.chunk_count} chunks)` : "Indexed"}
                    </span>
                  )}
                </div>

                {isFailed && failureReason && (
                  <p className="text-[11px] text-destructive/90 mt-1 break-words">
                    {failureReason}
                  </p>
                )}
              </div>
            </div>

            {/* Action buttons */}
            <div className="flex items-center gap-1 shrink-0">
              {isFailed && (
                <button
                  type="button"
                  disabled={isAnyRetrying}
                  onClick={() => handleRetryClick(asset.id)}
                  className="px-2 py-1 rounded-md border border-border/60 hover:bg-muted text-xs font-medium flex items-center gap-1 transition-colors disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                  title={isRetryingThis ? "Retrying processing..." : isAnyRetrying ? "Another retry is in progress" : "Retry processing"}
                  aria-label="Retry processing"
                >
                  <RefreshCw size={11} className={isRetryingThis ? "animate-spin" : ""} />
                  <span>{isRetryingThis ? "Retrying..." : "Retry"}</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => onDelete(asset.id)}
                className="w-7 h-7 flex items-center justify-center rounded-md text-muted-foreground hover:text-destructive hover:bg-destructive/10 transition-colors cursor-pointer"
                title="Delete source"
                aria-label="Delete source"
              >
                <Trash2 size={12} />
              </button>
            </div>
          </div>
        )
      })}
    </div>
  )
}
