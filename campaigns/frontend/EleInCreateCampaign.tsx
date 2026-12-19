import { fetcher, fetchWithAuth, getActiveWorkspaceId } from "@/lib/apiClient"
import React, { useState, useEffect, useCallback, useRef } from "react"
import { useNavigate, useSearchParams, useLocation, useParams, Link } from "react-router-dom"
import useSWR from "swr"

import { motion, AnimatePresence } from "motion/react"

import { Play, Loader2, Save, MoreHorizontal, ArrowLeft, Plus, UserPlus, FileText, Copy, Undo, Redo, ArrowRight, ChevronLeft, Check, CheckCircle2, ChevronRight, X, Search, Tag, Users, MessageSquare, ArrowUpRight, Eye, AlertTriangle, AlertCircle, Briefcase, Link as LinkIcon , Shield, ShieldCheck, Lock, Globe, Clock, Calendar, Upload, Download} from "lucide-react"
import { usePaywall } from "@/contexts/PaywallContext"
import { cn } from "@/lib/utils"
import { useHRTreeStore, dagToTree, treeToDag, saveDraftToLocalStorage } from "@campaigns/eiTreeStore"
import { normalizeCampaignStatus, resolveCampaignSaveStatus, detectStructuralGraphMutation } from "./eiCampaignSaveUtils"
import { getCampaignDraftKey, getStoredDraft, setStoredDraft, removeStoredDraft } from "./eiCampaignDraftUtils"
import { cleanFallbackLiteral } from "./eiCampaignSpintaxUtils"
import { parseBlueprintFile } from "@/lib/blueprintSchema"
import { validateTree } from "@/lib/treeValidator"
import { useTemplatesStore } from "@campaigns/eiTemplatesStore"
import { HR_TEMPLATES, TEMPLATE_TAGS, TEMPLATE_TAG_LABELS, type EITemplate } from "@/lib/eiTemplates"
import { EITreeNodeConfigPanel } from "@/components/elein/EINodeConfigPanel"
import { EISequenceTree } from "@/components/elein/EISequenceTree"
import { LinearTemplatePreview } from "@/components/elein/LinearTemplatePreview"
import { Linkedin } from "@/components/icons/Linkedin"
import { AdvancedSettingsPanel } from "@/components/AdvancedSettingsPanel"
import SafetyIndicator, { computeSafetyIndicatorLocally } from "@/components/accounts/SafetyIndicator"
import { ElesiumLogo } from "@/components/ElesiumLogo"

import { toast } from "sonner"
import { mutate } from "swr"
import { useTheme } from "@/components/ThemeProvider"
import { WarmupWizard } from "./WarmupWizard"
import { EleInPaywallModal } from "./EleInPaywallModal"
import { CampaignPreflightModal } from "./CampaignPreflightModal"
import { SendTimeOptimizationStudioModal } from "@/components/campaigns/SendTimeOptimizationStudioModal"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"


function stripSearchParams(keys: string[]) {
  try {
    const url = new URL(window.location.href);
    for (const k of keys) {
      url.searchParams.delete(k);
    }
    const nextSearch = url.searchParams.toString();
    const nextUrl = `${url.pathname}${nextSearch ? `?${nextSearch}` : ""}${url.hash || ""}`;
    window.history.replaceState({}, "", nextUrl);
  } catch {
    // Fallback safe no-op
  }
}

function FadeContent({ children, blur = false, duration = 0.5, className = "" }: { children: React.ReactNode, blur?: boolean, duration?: number, className?: string }) {
  return (
    <motion.div
      initial={{ opacity: 0, filter: blur ? 'blur(10px)' : 'none' }}
      animate={{ opacity: 1, filter: 'blur(0px)' }}
      exit={{ opacity: 0, filter: blur ? 'blur(10px)' : 'none' }}
      transition={{ duration }}
      className={className}
    >
      {children}
    </motion.div>
  )
}

// ─── Unsaved Changes Confirmation Dialog ─────────────────────────────────────
function UnsavedChangesModal({
  isOpen,
  onClose,
  onDiscard,
  onSaveDraft,
  isExistingActive = false
}: {
  isOpen: boolean
  onClose: () => void
  onDiscard: () => void
  onSaveDraft: () => Promise<void> | void
  isExistingActive?: boolean
}) {
  const [isSaving, setIsSaving] = useState(false)

  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && isOpen && !isSaving) {
        onClose()
      }
    }
    window.addEventListener("keydown", handleKey)
    return () => window.removeEventListener("keydown", handleKey)
  }, [isOpen, isSaving, onClose])

  if (!isOpen) return null

  return (
    <div 
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-background/80 backdrop-blur-md"
      onClick={() => { if (!isSaving) onClose() }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="unsaved-modal-title"
    >
      <motion.div
        initial={{ opacity: 0, scale: 0.95, y: 10 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={{ opacity: 0, scale: 0.95, y: 10 }}
        transition={{ duration: 0.16, ease: "easeOut" }}
        onClick={(e) => e.stopPropagation()}
        className="relative w-full max-w-md overflow-hidden rounded-2xl border border-border bg-card/95 p-6 shadow-2xl backdrop-blur-xl"
      >
        {/* Header */}
        <div className="flex items-start gap-4">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-amber-500/15 border border-amber-500/30 text-amber-600 dark:text-amber-400">
            <AlertTriangle className="h-5 w-5" />
          </div>
          <div className="flex-1">
            <h3 id="unsaved-modal-title" className="text-base font-semibold text-foreground">
              Unsaved Campaign Changes
            </h3>
            <p className="mt-1 text-xs text-muted-foreground leading-relaxed">
              {isExistingActive
                ? "You have unsaved changes on your active campaign canvas. If you leave now without saving, recent modifications will not be applied to live outreach."
                : "You have active changes on your campaign canvas. If you leave now without saving, recent modifications may not be synced to your workspace."}
            </p>
          </div>
        </div>

        {/* Action Buttons */}
        <div className="mt-6 flex flex-col-reverse sm:flex-row items-center justify-end gap-2.5 pt-4 border-t border-border/60">
          <button
            type="button"
            onClick={onClose}
            disabled={isSaving}
            className="w-full sm:w-auto px-4 py-2 text-xs font-semibold rounded-lg border border-border text-foreground hover:bg-muted/80 transition-colors cursor-pointer disabled:opacity-50"
          >
            Keep Editing
          </button>
          <button
            type="button"
            onClick={onDiscard}
            disabled={isSaving}
            className="w-full sm:w-auto px-4 py-2 text-xs font-semibold rounded-lg bg-destructive/10 text-destructive hover:bg-destructive hover:text-destructive-foreground border border-destructive/20 transition-all cursor-pointer disabled:opacity-50"
          >
            Discard & Exit
          </button>
          <button
            type="button"
            onClick={async () => {
              setIsSaving(true)
              try {
                await onSaveDraft()
              } finally {
                setIsSaving(false)
              }
            }}
            disabled={isSaving}
            className="w-full sm:w-auto flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 transition-all cursor-pointer shadow-sm disabled:opacity-50"
          >
            {isSaving ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>Saving...</span>
              </>
            ) : (
              <>
                <Save className="h-3.5 w-3.5" />
                <span>{isExistingActive ? "Save Changes & Exit" : "Save Draft & Exit"}</span>
              </>
            )}
          </button>
        </div>
      </motion.div>
    </div>
  )
}

// ─── Active Campaign Structural Mutation Safety Dialog (Layer 2 Paranoia) ─────
function StructuralMutationModal({
  isOpen,
  onClose,
  onConfirm,
  deletedNodeIds,
  typeMutatedNodes
}: {
  isOpen: boolean
  onClose: () => void
  onConfirm: () => void
  deletedNodeIds: string[]
  typeMutatedNodes: Array<{ nodeId: string; oldType: string; newType: string }>
}) {
  const [isConfirming, setIsConfirming] = useState(false)

  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && isOpen && !isConfirming) {
        onClose()
      }
    }
    window.addEventListener("keydown", handleKey)
    return () => window.removeEventListener("keydown", handleKey)
  }, [isOpen, isConfirming, onClose])

  if (!isOpen) return null

  return (
    <div 
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-background/80 backdrop-blur-md"
      onClick={() => { if (!isConfirming) onClose() }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="structural-mutation-title"
    >
      <motion.div
        initial={{ opacity: 0, scale: 0.95, y: 10 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={{ opacity: 0, scale: 0.95, y: 10 }}
        transition={{ duration: 0.16, ease: "easeOut" }}
        onClick={(e) => e.stopPropagation()}
        className="relative w-full max-w-lg overflow-hidden rounded-2xl border border-destructive/40 bg-card/95 p-6 shadow-2xl backdrop-blur-xl"
      >
        <div className="flex items-start gap-4">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-destructive/15 border border-destructive/30 text-destructive">
            <AlertTriangle className="h-5 w-5" />
          </div>
          <div className="flex-1">
            <div className="flex items-center gap-2 mb-1">
              <span className="text-[11px] font-bold tracking-wider uppercase px-2 py-0.5 rounded-md bg-destructive/15 text-destructive border border-destructive/20">
                Active Campaign Safety Lock
              </span>
            </div>
            <h3 id="structural-mutation-title" className="text-base font-semibold text-foreground">
              Live Sequence Mutation Detected
            </h3>
            <p className="mt-1 text-xs text-muted-foreground leading-relaxed">
              This campaign is currently <strong className="text-emerald-500 font-semibold">ACTIVE</strong> with live outreach. Modifying sequence structure on an active campaign can orphan prospects currently executing at those nodes.
            </p>
          </div>
        </div>

        {/* Mutation Details */}
        <div className="mt-4 space-y-2 rounded-xl bg-muted/40 border border-border/60 p-3 text-xs">
          {deletedNodeIds.length > 0 && (
            <div>
              <span className="font-semibold text-destructive block mb-0.5">
                Deleted Nodes ({deletedNodeIds.length}):
              </span>
              <p className="font-mono text-[11px] text-muted-foreground break-all">
                {deletedNodeIds.join(", ")}
              </p>
            </div>
          )}
          {typeMutatedNodes.length > 0 && (
            <div className={deletedNodeIds.length > 0 ? "pt-2 border-t border-border/40" : ""}>
              <span className="font-semibold text-amber-500 block mb-0.5">
                Retyped Nodes ({typeMutatedNodes.length}):
              </span>
              <ul className="space-y-1 font-mono text-[11px] text-muted-foreground">
                {typeMutatedNodes.map(m => (
                  <li key={m.nodeId}>
                    Node <span className="text-foreground">{m.nodeId}</span>: {m.oldType} → <span className="text-primary font-bold">{m.newType}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>

        <div className="mt-6 flex flex-col-reverse sm:flex-row items-center justify-end gap-2.5 pt-4 border-t border-border/60">
          <button
            type="button"
            onClick={onClose}
            disabled={isConfirming}
            className="w-full sm:w-auto px-4 py-2 text-xs font-semibold rounded-lg border border-border text-foreground hover:bg-muted/80 transition-colors cursor-pointer disabled:opacity-50"
          >
            Cancel & Keep Editing
          </button>
          <button
            type="button"
            onClick={async () => {
              setIsConfirming(true)
              try {
                await onConfirm()
              } finally {
                setIsConfirming(false)
              }
            }}
            disabled={isConfirming}
            className="w-full sm:w-auto flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-lg bg-destructive text-destructive-foreground hover:bg-destructive/90 transition-all cursor-pointer shadow-sm disabled:opacity-50"
          >
            {isConfirming ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                <span>Applying Mutation...</span>
              </>
            ) : (
              <span>Proceed with Mutation</span>
            )}
          </button>
        </div>
      </motion.div>
    </div>
  )
}

// ─── Step progress header ─────────────────────────────────────────────────────
const STEPS = [
  { id: "sequence", label: "Sequence" },
  { id: "leads", label: "Audience" },
  { id: "senders", label: "LinkedIn Senders" },
  { id: "schedule", label: "Schedule" },
  { id: "preview", label: "Preview" },
]

function StepHeader({ 
  current, 
  maxStepReached = current, 
  onBack, 
  onStepClick,
  isSaving = false,
  lastSavedAt = null
}: { 
  current: number, 
  maxStepReached?: number, 
  onBack: () => void, 
  onStepClick?: (step: number) => void,
  isSaving?: boolean,
  lastSavedAt?: string | null
}) {
  return (
    <div className="flex items-center justify-between gap-2 px-3 sm:px-6 py-3 sm:py-4 border-b border-border/50 bg-background/50 z-10 shrink-0 min-w-0">
      {/* Top Left Back Button */}
      <button
        type="button"
        onClick={onBack}
        className="shrink-0 flex items-center gap-1.5 px-2.5 sm:px-3.5 py-1.5 rounded-lg border border-border/50 hover:border-border text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/40 hover:text-foreground cursor-pointer"
      >
        <ChevronLeft size={14} /> <span className="hidden xs:inline">Back</span>
      </button>

      <div className="flex items-center justify-center gap-0 overflow-x-auto no-scrollbar min-w-0">
        {STEPS.map((step, i) => {
          const isReached = i <= maxStepReached
          const done = i < current || (isReached && i !== current)
          const active = i === current
          const clickable = isReached && !active
          return (
            <div key={step.id} className="flex items-center relative shrink-0">
              <button
                type="button"
                onClick={() => { if (clickable && onStepClick) onStepClick(i) }}
                disabled={!clickable}
                className={cn(
                  "relative flex items-center gap-1.5 sm:gap-2 px-2 sm:px-3 py-1.5 rounded-full text-xs font-semibold transition-all outline-none",
                  clickable ? "text-foreground cursor-pointer hover:bg-muted/50" : active ? "text-foreground" : "text-muted-foreground/40",
                  !clickable && !active && "cursor-not-allowed"
                )}>
                {active && (
                  <motion.div
                    layoutId="step-header-active"
                    className="absolute inset-0 bg-muted rounded-full border border-border/80 shadow-2xs"
                    transition={{ type: "spring", bounce: 0.15, duration: 0.35 }}
                  />
                )}
                <div className={cn(
                  "w-5 h-5 rounded-full flex items-center justify-center border-2 transition-all relative z-10 shrink-0",
                  done ? "bg-foreground/20 border-foreground/20" : active ? "border-primary bg-primary text-primary-foreground" : "border-border"
                )}>
                  {done
                    ? <CheckCircle2 size={11} className="text-foreground" />
                    : <span className={cn("text-[11px] font-bold leading-none", active ? "text-primary-foreground" : "text-muted-foreground/60")}>{i + 1}</span>
                  }
                </div>
                <span className={cn("relative z-10 whitespace-nowrap", !active && "hidden sm:inline")}>{step.label}</span>
              </button>
              {i < STEPS.length - 1 && (
                <div className={cn("w-3 sm:w-8 h-px mx-0.5 sm:mx-1 transition-colors shrink-0", done ? "bg-foreground/20" : "bg-border")} />
              )}
            </div>
          )
        })}
      </div>

      <div className="shrink-0 hidden md:flex items-center justify-end gap-3 min-w-[84px]">
        <span className="text-[11px] font-medium text-muted-foreground">
          {isSaving ? "Saving..." : lastSavedAt ? "Saved" : "Unsaved draft"}
        </span>
      </div>
    </div>
  )
}

// ─── Step 2: Audience ─────────────────────────────────────────────────────────

function describeLeadListCount(rowCount: unknown): { label: string; usable: boolean; reason?: string } {
  const n = typeof rowCount === "number" ? rowCount : Number(rowCount ?? 0)
  if (!Number.isFinite(n) || n === 0) {
    return { label: "Empty", usable: false, reason: "This list has 0 contacts. Add contacts in Leads or pick another list." }
  }
  if (n === -1) {
    return { label: "Importing...", usable: false, reason: "This list is still importing. Wait a moment and click Refresh, or pick another list." }
  }
  if (n <= -2) {
    return { label: "Import failed", usable: false, reason: "This list failed to import. Fix or re-import it on the Leads page, or pick another list." }
  }
  return { label: `${n.toLocaleString()} ${n === 1 ? "contact" : "contacts"}`, usable: true }
}

function sequenceHasIfRepliedNode(nodes: any[]): boolean {
  return (nodes || []).some(function search(node: any): boolean {
    if (node?.type && String(node.type).startsWith("if_replied")) return true
    for (const branch of Object.values(node?.children || {})) {
      if (Array.isArray(branch) && branch.some(search)) return true
    }
    return false
  })
}

function StepLeads({ state, onChange, onNext, showErrors }: { state: any; onChange: (k: string, v: any) => void; onNext?: () => void; showErrors?: boolean }) {
  const { data, error, isLoading, mutate } = useSWR("/api/elein/leads/lists?limit=200", fetcher, { revalidateOnFocus: true })
  const rootNodes = useHRTreeStore(s => s.rootNodes)
  const lists = Array.isArray(data) ? data : []
  const listsLoaded = data !== undefined && !isLoading && !error
  const listPageTruncated = lists.length >= 200
  const usableLists = lists.filter((l: any) => describeLeadListCount(l.row_count).usable)
  const hasIfReplied = sequenceHasIfRepliedNode(rootNodes)

  // Auto-select only if there is exactly 1 usable (> 0 contacts) list
  useEffect(() => {
    if (listsLoaded && usableLists.length === 1 && !state.leadListId) {
      onChange("leadListId", usableLists[0].id)
    }
  }, [listsLoaded, usableLists.length, state.leadListId, onChange])

  // Only auto-clear excludeListId when it matches the newly chosen leadListId; never silently drop a deleted exclude list
  useEffect(() => {
    if (!state.excludeListId || !state.leadListId) return
    if (state.excludeListId === state.leadListId) {
      onChange("excludeListId", "")
      toast.info("Exclude list cleared", {
        description: "Your exclude list matched your target audience list, so it was cleared."
      })
    }
  }, [state.excludeListId, state.leadListId, onChange])

  const selectedList = lists.find((l: any) => l.id === state.leadListId)
  const isSelectedListMissing = Boolean(listsLoaded && !listPageTruncated && state.leadListId && !selectedList)
  const isSelectedListBeyondPage = Boolean(listsLoaded && listPageTruncated && state.leadListId && !selectedList)
  const isExcludeListMissing = Boolean(
    listsLoaded && !listPageTruncated && state.excludeListId && !lists.some((l: any) => l.id === state.excludeListId)
  )
  const selectedStatus = selectedList ? describeLeadListCount(selectedList.row_count) : null

  const nameMissing = Boolean(showErrors && !state.campaignName?.trim())
  const listInvalid = Boolean(
    showErrors && (!state.leadListId || isSelectedListMissing || (selectedStatus && !selectedStatus.usable))
  )

  const activeConflictCampaign =
    selectedList?.campaign &&
    selectedList.campaign.id !== state.campaignId &&
    String(selectedList.campaign.status || "").toUpperCase() === "ACTIVE"
      ? selectedList.campaign
      : null

  const originalLeadListId =
    state.originalCampaign?.lead_list_id || state.originalCampaign?.metadata?.lead_list_id || ""
  const isSwappingExistingList = Boolean(
    state.campaignId && originalLeadListId && state.leadListId && originalLeadListId !== state.leadListId
  )

  const excludeCandidates = lists.filter(
    (l: any) => l.id !== state.leadListId && describeLeadListCount(l.row_count).usable
  )

  const stopOnReplyEnabled = state.stopOnReply ?? true

  return (
    <div className="w-full max-w-xl mx-auto py-4 px-4 space-y-6">
      {/* 1. Campaign Name */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <label htmlFor="campaign-name-input" className="text-xs font-semibold text-foreground">
            Campaign name
          </label>
          {!state.campaignName && (
            <button
              type="button"
              onClick={() => {
                const month = new Date().toLocaleString("default", { month: "short" })
                onChange("campaignName", `${month} LinkedIn Outreach`)
              }}
              className="text-[11px] text-primary hover:underline font-medium cursor-pointer"
            >
              Suggest a name
            </button>
          )}
        </div>
        <input
          id="campaign-name-input"
          value={state.campaignName || ""}
          onChange={e => onChange("campaignName", e.target.value)}
          onKeyDown={e => {
            if (e.key === "Enter" && onNext) {
              e.preventDefault()
              onNext()
            }
          }}
          placeholder="e.g. Founders in Austin"
          className={cn(
            "w-full rounded-lg bg-card border px-3.5 py-2.5 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none transition-colors",
            nameMissing
              ? "border-destructive focus:border-destructive"
              : "border-border focus:border-primary"
          )}
        />
        {nameMissing && (
          <p className="text-xs text-destructive">Please enter a name for this campaign.</p>
        )}
      </div>

      {/* 2. Target Lead List */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <label className="text-xs font-semibold text-foreground">
            Who should receive this campaign?
          </label>
          {!(listsLoaded && lists.length === 0) && (
            <button
              type="button"
              onClick={() => mutate()}
              className="text-[11px] text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
            >
              Refresh lists
            </button>
          )}
        </div>
        <p className="text-xs text-muted-foreground">
          Pick a list of LinkedIn contacts to message.
        </p>

        {error ? (
          <div className="p-4 rounded-lg border border-destructive/40 bg-destructive/5 flex items-center justify-between gap-3">
            <p className="text-xs text-destructive">Could not load your lead lists. Check your connection and try again.</p>
            <button
              type="button"
              onClick={() => mutate()}
              className="px-3 py-1.5 rounded-md bg-destructive text-destructive-foreground text-xs font-medium shrink-0 cursor-pointer"
            >
              Retry
            </button>
          </div>
        ) : listsLoaded && lists.length === 0 ? (
          <div className="p-5 rounded-xl border border-border bg-card text-center space-y-3">
            <p className="text-sm font-medium text-foreground">You don&apos;t have any lead lists yet</p>
            <p className="text-xs text-muted-foreground">
              Import a CSV or add LinkedIn contacts in Leads first, then come back here.
            </p>
            <div className="flex items-center justify-center gap-3 pt-1">
              <Link
                to="/elein/leads"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-primary text-primary-foreground text-xs font-semibold hover:bg-primary/90 transition-colors"
              >
                Create a Lead List <ArrowUpRight size={12} />
              </Link>
              <button
                type="button"
                onClick={() => mutate()}
                className="px-3.5 py-2 rounded-lg border border-border text-xs font-medium text-foreground hover:bg-muted transition-colors cursor-pointer"
              >
                Refresh
              </button>
            </div>
          </div>
        ) : (
          <>
            <Select
              value={selectedList ? selectedList.id : (isSelectedListBeyondPage && state.leadListId ? state.leadListId : "none")}
              onValueChange={val => {
                const nextVal = val === "none" ? "" : val
                onChange("leadListId", nextVal)
                if (nextVal && nextVal === state.excludeListId) {
                  onChange("excludeListId", "")
                }
              }}
              disabled={isLoading || lists.length === 0}
            >
              <SelectTrigger
                className={cn(
                  "w-full bg-card py-2.5 text-sm h-10",
                  listInvalid ? "border-destructive" : "border-border"
                )}
              >
                <SelectValue
                  placeholder={isLoading ? "Loading your lists..." : "Select a lead list..."}
                />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="none">Select a lead list...</SelectItem>
                {isSelectedListBeyondPage && state.leadListId && (
                  <SelectItem value={state.leadListId}>
                    Previously attached list (beyond page 200)
                  </SelectItem>
                )}
                {lists.map((list: any) => {
                  const info = describeLeadListCount(list.row_count)
                  const inOtherActive =
                    list.campaign &&
                    list.campaign.id !== state.campaignId &&
                    String(list.campaign.status || "").toUpperCase() === "ACTIVE"
                  return (
                    <SelectItem key={list.id} value={list.id} disabled={!info.usable}>
                      {list.name} ({info.label}{inOtherActive ? ` · Active in ${list.campaign.name}` : ""})
                    </SelectItem>
                  )
                })}
              </SelectContent>
            </Select>

            {isSelectedListMissing && (
              <p className="text-xs text-destructive">
                The previously selected lead list was deleted. Please choose another list.
              </p>
            )}

            {isSelectedListBeyondPage && (
              <p className="text-xs text-muted-foreground">
                Showing your 200 most recent lists; your previously selected list is still attached.
              </p>
            )}

            {selectedStatus && !selectedStatus.usable && (
              <p className="text-xs text-destructive">{selectedStatus.reason}</p>
            )}

            {listInvalid && !isSelectedListMissing && (!selectedStatus || selectedStatus.usable) && (
              <p className="text-xs text-destructive">Please select a lead list with at least 1 contact.</p>
            )}

            {isExcludeListMissing && (
              <div className="p-3 rounded-lg border border-destructive/40 bg-destructive/10 flex items-center justify-between gap-3 text-xs text-destructive">
                <span>
                  Your previously selected exclude list was deleted. Remove it or choose a replacement before continuing.
                </span>
                <button
                  type="button"
                  onClick={() => onChange("excludeListId", "")}
                  className="px-2.5 py-1 rounded bg-destructive text-destructive-foreground text-[11px] font-semibold shrink-0 cursor-pointer"
                >
                  Remove deleted exclude list
                </button>
              </div>
            )}

            {activeConflictCampaign && (
              <div className="p-3 rounded-lg border border-amber-500/30 bg-amber-500/10 text-xs text-amber-800 dark:text-amber-300 leading-relaxed">
                This list is already running in <strong>{activeConflictCampaign.name}</strong>. Contacts already in that campaign will be skipped automatically.
              </div>
            )}

            {isSwappingExistingList && (
              <div className="p-3 rounded-lg border border-border bg-muted/40 text-xs text-muted-foreground leading-relaxed">
                Contacts already enrolled from the previous list will stay in this campaign. New contacts from this list will be added when you save.
              </div>
            )}
          </>
        )}
      </div>

      {/* 3. Reply & Duplicate Protection */}
      <div className="rounded-xl border border-border bg-card p-4 space-y-3.5">
        <label className="flex items-start gap-3 cursor-pointer">
          <input
            type="checkbox"
            checked={stopOnReplyEnabled}
            onChange={e => {
              const nextChecked = e.target.checked
              if (!nextChecked && !hasIfReplied) {
                toast.info("Keeping this on", {
                  description: "Add an 'If Replied' step in Step 1 if you want to keep messaging after someone answers."
                })
                return
              }
              onChange("stopOnReply", nextChecked)
            }}
            className="mt-0.5 h-4 w-4 rounded border-border text-primary focus:ring-primary cursor-pointer"
          />
          <span className="space-y-0.5">
            <span className="text-xs font-semibold text-foreground block">
              Stop when someone replies
            </span>
            <span className="text-[11px] text-muted-foreground block leading-relaxed">
              Automatically pauses follow-ups for anyone who answers you.
              {!hasIfReplied && " Required unless your sequence has an 'If Replied' step."}
            </span>
          </span>
        </label>

        {!stopOnReplyEnabled && !hasIfReplied && (
          <div className="p-2.5 rounded-lg border border-destructive/30 bg-destructive/10 flex items-center justify-between gap-2 text-xs text-destructive">
            <span>Your sequence has no &apos;If Replied&apos; step, so this must be turned on.</span>
            <button
              type="button"
              onClick={() => onChange("stopOnReply", true)}
              className="px-2.5 py-1 rounded bg-destructive text-destructive-foreground text-[11px] font-semibold shrink-0 cursor-pointer"
            >
              Turn on
            </button>
          </div>
        )}

        <div className="h-px bg-border/60" />

        <label className="flex items-start gap-3 cursor-pointer">
          <input
            type="checkbox"
            checked={Boolean(state.excludeOtherCampaigns)}
            onChange={e => onChange("excludeOtherCampaigns", e.target.checked)}
            className="mt-0.5 h-4 w-4 rounded border-border text-primary focus:ring-primary cursor-pointer"
          />
          <span className="space-y-0.5">
            <span className="text-xs font-semibold text-foreground block">
              Skip people contacted in past campaigns
            </span>
            <span className="text-[11px] text-muted-foreground block leading-relaxed">
              People currently active in another campaign are always skipped automatically.
            </span>
          </span>
        </label>
      </div>

      {/* 4. Optional Settings (collapsed by default) */}
      <AdvancedSettingsPanel label="Optional settings (exclude list, webhook)">
        <div className="space-y-5 pt-2">
          <div className="space-y-1.5">
            <label className="block text-xs font-semibold text-foreground">
              Exclude a list <span className="text-muted-foreground font-normal">(optional)</span>
            </label>
            <p className="text-[11px] text-muted-foreground">
              Skip anyone who appears on this list.
            </p>
            <Select
              value={state.excludeListId || "none"}
              onValueChange={val => onChange("excludeListId", val === "none" ? "" : val)}
              disabled={isLoading || Boolean(error) || excludeCandidates.length === 0}
            >
              <SelectTrigger className="w-full bg-card border-border py-2 text-xs h-9">
                <SelectValue
                  placeholder={
                    excludeCandidates.length === 0
                      ? "No other lists available"
                      : "None"
                  }
                />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="none">None</SelectItem>
                {excludeCandidates.map((list: any) => (
                  <SelectItem key={list.id} value={list.id}>
                    {list.name} ({describeLeadListCount(list.row_count).label})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <div className="pt-4 border-t border-border/60 space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-foreground">
                Add contacts automatically via webhook
              </span>
              <Link
                to="/elein/integrations"
                target="_blank"
                rel="noopener noreferrer"
                className="text-[11px] text-primary hover:underline font-medium"
              >
                API Keys
              </Link>
            </div>
            <p className="text-[11px] text-muted-foreground leading-relaxed">
              Send new contacts straight into this campaign from Zapier, Make, or Clay.
            </p>
            {state.campaignId ? (
              <div className="space-y-1.5">
                <div className="flex items-center gap-2">
                  <div className="flex-1 font-mono text-[11px] bg-muted/40 border border-border rounded-lg px-3 py-2 text-foreground truncate select-all">
                    {window.location.origin}/api/hooks/intent/{state.campaignId}
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      navigator.clipboard.writeText(`${window.location.origin}/api/hooks/intent/${state.campaignId}`)
                      toast.success("Webhook URL copied")
                    }}
                    className="px-3 py-2 rounded-lg border border-border bg-card hover:bg-muted text-xs font-medium text-foreground shrink-0 cursor-pointer"
                  >
                    Copy
                  </button>
                </div>
                <p className="text-[11px] text-muted-foreground leading-relaxed">
                  Send a POST request with headers{" "}
                  <code className="text-foreground">X-API-Key: &lt;your key&gt;</code> (or{" "}
                  <code className="text-foreground">Authorization: Bearer &lt;your key&gt;</code>) and{" "}
                  <code className="text-foreground">X-Webhook-Timestamp: &lt;unix_epoch_seconds&gt;</code>.
                </p>
              </div>
            ) : (
              <p className="text-[11px] text-muted-foreground italic">
                Save this campaign as a draft first to generate its webhook URL.
              </p>
            )}
          </div>
        </div>
      </AdvancedSettingsPanel>
    </div>
  )
}

// ─── Template browser modal ───────────────────────────────────────────────────

function TemplateBrowser({ onClose, onImport }: {
  onClose: () => void
  onImport: (templateId: string) => void
}) {
  const activeWsId = getActiveWorkspaceId()
  const customTemplates = useTemplatesStore(s => s.customTemplates).filter(
    t => !t.workspaceId || !activeWsId || t.workspaceId === activeWsId
  )
  const { data: serverMine } = useSWR<any[]>("/api/assets/templates/mine", fetcher, {
    revalidateOnFocus: false,
    shouldRetryOnError: false,
  })
  const { data: serverCommunity } = useSWR<any[]>("/api/assets/templates/community", fetcher, {
    revalidateOnFocus: false,
    shouldRetryOnError: false,
  })

  const allTemplates: EITemplate[] = (() => {
    const map = new Map<string, EITemplate>()
    for (const t of HR_TEMPLATES) map.set(t.id, t)
    for (const t of customTemplates) map.set(t.id, t)
    const mapServer = (arr: any[] | undefined, defaultTag: string) => {
      if (!Array.isArray(arr)) return
      for (const c of arr) {
        if (!c?.id || map.has(c.id)) continue
        map.set(c.id, {
          id: c.id,
          name: c.name || "Untitled Template",
          description: c.description || "",
          connectionRate: c.connection_rate ?? c.connectionRate ?? 0,
          replyRate: c.reply_rate ?? c.replyRate ?? 0,
          uses: c.downloads ?? c.uses ?? 0,
          difficulty: (c.difficulty as any) || "intermediate",
          tags: Array.isArray(c.tags) && c.tags.length ? c.tags : [defaultTag],
          nodes: c.nodes_json || c.nodes || [],
          edges: c.edges_json || c.edges || [],
        })
      }
    }
    mapServer(serverMine, "custom")
    mapServer(serverCommunity, "community")
    return Array.from(map.values())
  })()

  const getInitialSelection = () => {
    if (allTemplates.length === 1) return allTemplates[0].id;
    const recommended = allTemplates.find(t => t.tags && (t.tags.includes("blue-ocean") || t.tags.includes("recommended") || t.tags.includes("onboarding")));
    if (recommended) return recommended.id;
    return allTemplates.length > 0 ? allTemplates[0].id : "";
  };
  const [selected, setSelected] = useState(getInitialSelection())
  const [search, setSearch] = useState("")
  const [activeTag, setActiveTag] = useState("all")

  const selectedTemplate = allTemplates.find(t => t.id === selected) || allTemplates[0] || null
  const filtered = allTemplates.filter(t => {
    const matchesSearch = t.name.toLowerCase().includes(search.toLowerCase()) ||
      t.description.toLowerCase().includes(search.toLowerCase())
    const matchesTag = activeTag === "all" || t.tags.includes(activeTag)
    return matchesSearch && matchesTag
  })

  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation()
        onClose()
      }
    }
    window.addEventListener("keydown", handleKey)
    return () => window.removeEventListener("keydown", handleKey)
  }, [onClose])

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
      role="dialog"
      aria-modal="true"
      aria-label="Templates"
    >
      <motion.div
        initial={{ opacity: 0, scale: 0.96 }}
        animate={{ opacity: 1, scale: 1 }}
        exit={{ opacity: 0, scale: 0.96 }}
        className="w-full max-w-5xl h-[88vh] rounded-xl bg-background border border-border/50 shadow-2xl flex flex-col overflow-hidden"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-border/50 shrink-0">
          <div>
            <h2 className="text-base font-semibold text-foreground">Templates</h2>
            <p className="text-xs text-muted-foreground mt-0.5">Pick a starting sequence. You can edit every step afterwards.</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close templates dialog"
            className="p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          >
            <X size={18} />
          </button>
        </div>

        <div className="flex flex-col md:flex-row flex-1 overflow-hidden">
          {/* Left list */}
          <div className="w-full md:w-72 border-b md:border-b-0 md:border-r border-border/50 flex flex-col shrink-0 h-[40%] md:h-auto">
            {/* Search */}
            <div className="flex items-center gap-2 mx-4 mt-4 mb-2 rounded-lg bg-muted/20 border border-border/50 px-3 py-2">
              <Search size={12} className="text-muted-foreground shrink-0" />
              <input
                value={search}
                onChange={e => setSearch(e.target.value)}
                placeholder="Search templates…"
                aria-label="Search templates"
                className="flex-1 bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
              />
            </div>

            {/* Tag filters */}
            <div className="px-4 pb-3 flex flex-wrap gap-1">
              {TEMPLATE_TAGS.map(tag => (
                <button
                  type="button"
                  key={tag}
                  onClick={() => setActiveTag(tag)}
                  className={cn(
                    "flex items-center gap-1 text-[11px] px-2 py-1 rounded-md font-semibold transition-all cursor-pointer",
                    activeTag === tag
                      ? "bg-primary/20 text-primary border border-primary/30"
                      : "text-muted-foreground border border-transparent hover:text-foreground hover:bg-muted/30"
                  )}
                >
                  {tag !== "all" && <Tag size={9} />}
                  {TEMPLATE_TAG_LABELS[tag]}
                </button>
              ))}
            </div>

            {/* Template list */}
            <div className="flex-1 overflow-y-auto custom-scrollbar px-3 pb-4 space-y-1 border-t border-border/50">
              {filtered.length === 0 ? (
                <div className="text-center py-8 text-xs text-muted-foreground">No templates match your filter</div>
              ) : filtered.map(t => (
                <button
                  type="button"
                  key={t.id}
                  onClick={() => setSelected(t.id)}
                  className={cn(
                    "w-full text-left p-3.5 rounded-lg border transition-all mt-2 cursor-pointer",
                    selected === t.id
                      ? "border-border bg-muted/30"
                      : "border-transparent hover:border-border/50 hover:bg-muted/20"
                  )}
                >
                  <div className="flex items-center gap-1.5 mb-1.5">
                    <span className={cn(
                      "text-[11px] font-bold px-1.5 py-0.5 rounded uppercase tracking-wider",
                      t.difficulty === "beginner" ? "bg-success/15 text-success" :
                      t.difficulty === "intermediate" ? "bg-primary/15 text-primary" :
                      "bg-destructive/15 text-destructive"
                    )}>
                      {t.difficulty}
                    </span>
                    {(t.tags.includes("blue-ocean") || t.tags.includes("recommended")) && (
                      <span className="text-[11px] text-primary bg-primary/10 px-1.5 py-0.5 rounded font-bold">Top pick</span>
                    )}
                  </div>
                  <p className="text-xs font-semibold text-foreground mb-1 leading-tight">{t.name}</p>
                  <p className="text-[11px] text-muted-foreground line-clamp-2 leading-relaxed">{t.description}</p>
                </button>
              ))}
            </div>
          </div>

          {/* Right: linear step-by-step preview with sticky notes */}
          <div className="flex-1 relative bg-muted/10">
            {selectedTemplate ? (
              <LinearTemplatePreview template={selectedTemplate} />
            ) : (
              <div className="w-full h-full flex flex-col items-center justify-center text-muted-foreground p-8 text-center">
                <FileText size={48} className="mb-4 opacity-20" />
                <h3 className="text-lg font-semibold text-foreground mb-2">No matching templates</h3>
                <p className="text-sm max-w-sm">Try clearing your search or category filter, or build a custom sequence directly in the canvas.</p>
              </div>
            )}
          </div>
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between px-6 py-4 border-t border-border/50 shrink-0">
          <div className="text-xs text-muted-foreground">
            You can edit or remove any step after loading.
          </div>
          <div className="flex items-center gap-3">
            <button type="button" onClick={onClose} className="px-4 py-2 rounded-lg border border-border/50 hover:border-border text-xs text-muted-foreground hover:text-foreground transition-all">
              Close
            </button>
            {selectedTemplate && (
              <button
                type="button"
                onClick={() => { onImport(selected); onClose() }}
                className="flex items-center gap-2 px-5 py-2.5 rounded-lg bg-primary hover:bg-primary/90 text-xs font-bold text-primary-foreground transition-all"
              >
                Use this template <ArrowUpRight size={12} />
              </button>
            )}
          </div>
        </div>
      </motion.div>
    </div>
  )
}


// ─── Step 2: Sequence (canvas + entry point chooser) ─────────────────────────
function StepSequence({ onSave, onChooserActiveChange }: { onSave?: () => void | Promise<void>; onChooserActiveChange?: (isChooser: boolean) => void }) {
  const { loadTree, rootNodes } = useHRTreeStore()
  const isBlank = new URLSearchParams(window.location.search).get("blank") === "true";
  const startParam = new URLSearchParams(window.location.search).get("start");
  const goalParam = new URLSearchParams(window.location.search).get("goal");
  // Fix: correct operator precedence  -  only go to 'preview' if rootNodes has data AND no new goal/start was requested
  const initialMode = isBlank
    ? "build"
    : goalParam
      ? "template_choice"
      : startParam || rootNodes.length > 0
        ? "preview"
        : "choose";
  const [mode, setMode] = useState<"choose" | "build" | "template" | "wizard" | "preview" | "template_choice">(initialMode as any)
  const [selectedTemplateId, setSelectedTemplateId] = useState<string | null>(goalParam)
  const [showBrowser, setShowBrowser] = useState(false)
  const [pendingTemplateId, setPendingTemplateId] = useState<string | null>(null)
  const fileInputRef = React.useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (isBlank) {
      loadTree([]);
      setMode("build");
    }
  }, [isBlank, loadTree]);

  // Automatically switch to build mode when a draft or existing campaign populates rootNodes
  useEffect(() => {
    if (rootNodes.length > 0 && mode === "choose") {
      setMode("build");
    }
  }, [rootNodes.length, mode]);

  useEffect(() => {
    onChooserActiveChange?.(mode === "choose" || mode === "template_choice");
  }, [mode, onChooserActiveChange]);

  // Clear ?goal= from URL on mount without page reload while preserving current pathname & other query params
  useEffect(() => {
    if (goalParam) {
      stripSearchParams(["goal"])
    }
  }, [goalParam])
  
  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    e.target.value = "" // reset
    try {
      const blueprint = await parseBlueprintFile(file)
      const importedRoots = blueprint.sequence?.rootNodes || []
      const importedNotes = blueprint.sequence?.stickyNotes || []
      loadTree(importedRoots, importedNotes)
      setMode("build")
      toast.success(`Blueprint "${blueprint.metadata?.name || file.name}" imported successfully (${importedRoots.length} steps)`)
    } catch (err: any) {
      toast.error("Failed to parse template file", { description: err.message || "Invalid JSON or unsupported schema." })
    }
  }

  const applyTemplateNow = (templateId: string) => {
    const allTemplates = [...HR_TEMPLATES, ...useTemplatesStore.getState().customTemplates]
    const template = allTemplates.find(t => t.id === templateId)
    if (template) {
      const tree = dagToTree(template.nodes, template.edges)
      loadTree(tree)
      toast.success(`Template "${template.name}" loaded.`)
    }
    setMode("build")
    setShowBrowser(false)
    setPendingTemplateId(null)
  }

  const handleImportTemplate = (templateId: string) => {
    if (rootNodes.length > 0) {
      setPendingTemplateId(templateId)
      setShowBrowser(false)
      return
    }
    applyTemplateNow(templateId)
  }

  if (mode === "wizard") {
    return (
      <WarmupWizard 
        onComplete={(nodes) => {
          loadTree(nodes);
          setMode("build");
        }}
        onCancel={() => setMode("choose")}
      />
    );
  }

  if (mode === "choose") {
    const starterFlows = [
      {
        id: "simple_outreach",
        title: "Simple LinkedIn Outreach",
        description: "Visit their profile, send a connection request, and follow up with a short message once they accept.",
        steps: ["1. View profile", "2. Wait 1 day & send connection request", "3. Send follow-up message"],
        cta: "Use this flow",
        onSelect: () => handleImportTemplate("get_customers")
      },
      {
        id: "warmup_connect",
        title: "Warm Up, Then Connect",
        description: "View their profile and like a recent post first so they recognize your name before you reach out.",
        steps: ["1. View profile & like a post", "2. Wait 2 days", "3. Send connection request & message"],
        cta: "Use this flow",
        onSelect: () => handleImportTemplate("social_warmer_inbound")
      },
      {
        id: "linkedin_email",
        title: "LinkedIn + Email Follow-Up",
        description: "Start on LinkedIn. If they don't accept, automatically look up their work email and follow up there.",
        steps: ["1. Send LinkedIn connection request", "2. If no reply, find work email", "3. Send follow-up email"],
        cta: "Use this flow",
        onSelect: () => handleImportTemplate("omnichannel_waterfall")
      },
      {
        id: "blank",
        title: "Start from Scratch",
        description: "Open an empty sequence and add your own steps one by one in the exact order you want.",
        steps: ["Add only the steps you need", "Full control over delays & messages", "Save as draft anytime"],
        cta: "Open blank canvas",
        onSelect: () => {
          loadTree([])
          setMode("build")
        }
      }
    ];

    return (
      <div className="flex-1 flex flex-col items-center justify-center p-6 md:p-10 bg-background relative z-10 min-h-full">
        <div className="max-w-4xl w-full space-y-8">
          <div className="text-center space-y-2 max-w-xl mx-auto">
            <h2 className="text-2xl sm:text-3xl font-medium tracking-tight text-foreground">
              How would you like to start?
            </h2>
            <p className="text-sm text-muted-foreground">
              Pick a simple starting flow or build from scratch. You can edit or remove any step next.
            </p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {starterFlows.map((flow) => (
              <button
                key={flow.id}
                type="button"
                onClick={flow.onSelect}
                className="p-5 rounded-xl border border-border/70 bg-card/50 hover:bg-card hover:border-foreground/30 transition-all text-left flex flex-col justify-between group cursor-pointer"
              >
                <div className="space-y-3">
                  <div>
                    <h3 className="text-base font-semibold text-foreground group-hover:text-primary transition-colors">
                      {flow.title}
                    </h3>
                    <p className="text-xs text-muted-foreground mt-1 leading-relaxed">
                      {flow.description}
                    </p>
                  </div>
                  <ul className="space-y-1 pt-2 border-t border-border/40">
                    {flow.steps.map((s, idx) => (
                      <li key={idx} className="text-xs text-foreground/80">
                        {s}
                      </li>
                    ))}
                  </ul>
                </div>
                <div className="mt-4 pt-3 border-t border-border/40 flex items-center justify-end">
                  <span className="inline-flex items-center gap-1 text-xs font-semibold text-primary group-hover:translate-x-0.5 transition-transform">
                    {flow.cta} <ArrowRight size={12} />
                  </span>
                </div>
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center justify-center gap-6 pt-2 text-xs text-muted-foreground">
            <input
              type="file"
              ref={fileInputRef}
              onChange={handleFileUpload}
              accept=".elein,.json"
              className="hidden"
            />
            <button
              type="button"
              onClick={() => setShowBrowser(true)}
              className="hover:text-foreground underline-offset-4 hover:underline transition-colors cursor-pointer"
            >
              Browse more templates
            </button>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="hover:text-foreground underline-offset-4 hover:underline transition-colors cursor-pointer"
            >
              Import saved sequence (.json, .elein)
            </button>
          </div>
        </div>

        <AnimatePresence>
          {showBrowser && (
            <TemplateBrowser
              onClose={() => setShowBrowser(false)}
              onImport={handleImportTemplate}
            />
          )}
        </AnimatePresence>
      </div>
    )
  }

  if (mode === "template_choice") {
    const goalNames: Record<string, string> = {
      get_customers: "Get customers",
      hire_people: "Hire people",
      get_intros: "Get intros",
    }
    const goalName = selectedTemplateId ? (goalNames[selectedTemplateId] ?? selectedTemplateId) : ""
    return (
      <div className="flex-1 flex items-center justify-center p-8 bg-background relative z-10 h-full">
        <div className="max-w-3xl w-full">
          <input
            type="file"
            ref={fileInputRef}
            onChange={handleFileUpload}
            accept=".elein,.json"
            className="hidden"
          />

          <div className="text-center mb-10">
            <h2 className="text-3xl font-light tracking-tight text-foreground mb-3">How do you want to build this?</h2>
            <p className="text-sm text-muted-foreground">Choose your starting point for <span className="font-medium text-foreground">{goalName}</span></p>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
            <button
              type="button"
              className="p-7 border border-border bg-card/50 hover:bg-card hover:border-foreground/30 rounded-xl cursor-pointer transition-colors flex flex-col items-center justify-center text-center group"
              onClick={() => {
                loadTree([]);
                setMode("build");
              }}
            >
              <div className="w-12 h-12 rounded-full bg-muted flex items-center justify-center mb-4">
                <Plus size={20} className="text-foreground" />
              </div>
              <h3 className="text-base font-semibold text-foreground mb-1.5">Start from Blank</h3>
              <p className="text-xs text-muted-foreground">Start with an empty canvas and build your own sequence.</p>
            </button>

            <button
              type="button"
              className="p-7 border border-border bg-card/50 hover:bg-card hover:border-foreground/30 rounded-xl cursor-pointer transition-colors flex flex-col items-center justify-center text-center group"
              onClick={() => setShowBrowser(true)}
            >
              <div className="w-12 h-12 rounded-full bg-muted flex items-center justify-center mb-4">
                <FileText size={20} className="text-foreground" />
              </div>
              <h3 className="text-base font-semibold text-foreground mb-1.5">Use a Template</h3>
              <p className="text-xs text-muted-foreground">Browse ready-made sequences tailored to this goal.</p>
            </button>

            <button
              type="button"
              className="p-7 border border-border bg-card/50 hover:bg-card hover:border-foreground/30 rounded-xl cursor-pointer transition-colors flex flex-col items-center justify-center text-center group"
              onClick={() => fileInputRef.current?.click()}
            >
              <div className="w-12 h-12 rounded-full bg-muted flex items-center justify-center mb-4">
                <Upload size={20} className="text-foreground" />
              </div>
              <h3 className="text-base font-semibold text-foreground mb-1.5">Import Sequence</h3>
              <p className="text-xs text-muted-foreground">Upload an existing .elein or JSON sequence file.</p>
            </button>
          </div>

          <div className="mt-8 text-center">
            <button
              type="button"
              onClick={() => setMode("choose")}
              className="inline-flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
            >
              <ArrowLeft size={13} />
              <span>Back to goal selection</span>
            </button>
          </div>
        </div>

        <AnimatePresence>
          {showBrowser && (
            <TemplateBrowser
              onClose={() => setShowBrowser(false)}
              onImport={handleImportTemplate}
            />
          )}
        </AnimatePresence>
      </div>
    )
  }


  // Build mode
  return (
    <div className="flex-1 flex flex-col overflow-hidden relative" style={{ height: "100%" }}>
      <div className="flex-1 flex overflow-hidden">
        <div className="flex-1 overflow-auto relative">
          <EISequenceTree 
            onSave={onSave}
            onTemplatesClick={() => setShowBrowser(true)}
          />
        </div>
      </div>

      <AnimatePresence>
        {showBrowser && (
          <TemplateBrowser
            onClose={() => setShowBrowser(false)}
            onImport={handleImportTemplate}
          />
        )}
      </AnimatePresence>

      <AnimatePresence>
        {pendingTemplateId && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-background/80 backdrop-blur-xs"
            onClick={() => setPendingTemplateId(null)}
            role="dialog"
            aria-modal="true"
            aria-labelledby="replace-template-title"
          >
            <motion.div
              initial={{ opacity: 0, scale: 0.96 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.96 }}
              onClick={e => e.stopPropagation()}
              className="w-full max-w-md rounded-xl border border-border bg-card p-6 shadow-xl space-y-4"
            >
              <div className="space-y-1">
                <h3 id="replace-template-title" className="text-base font-semibold text-foreground">
                  Replace current sequence?
                </h3>
                <p className="text-xs text-muted-foreground leading-relaxed">
                  Loading this template will replace the steps currently on your canvas. You can still undo right afterwards.
                </p>
              </div>
              <div className="flex items-center justify-end gap-2.5 pt-2">
                <button
                  type="button"
                  onClick={() => setPendingTemplateId(null)}
                  className="px-4 py-2 rounded-lg border border-border text-xs font-medium text-foreground hover:bg-muted transition-colors cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => applyTemplateNow(pendingTemplateId)}
                  className="px-4 py-2 rounded-lg bg-primary text-primary-foreground text-xs font-semibold hover:bg-primary/90 transition-colors cursor-pointer"
                >
                  Replace sequence
                </button>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>
    </div>
  )
}

// ─── Main wizard ──────────────────────────────────────────────────────────────

// ─── Reconstructed Missing Steps ────────────────────────────────────────────────
function calculateDailyLimits(acc: any) {
  let connLimit = acc.daily_connection_limit ?? acc.warmup_max_connections ?? 20;
  let msgLimit = acc.daily_message_limit ?? acc.warmup_max_messages ?? 40;

  if (acc.is_warmup && acc.warmup_start_date) {
    const daysActive = Math.floor((new Date().getTime() - new Date(acc.warmup_start_date).getTime()) / (1000 * 3600 * 24));
    // Start at 15 actions, +5 every 3 days. Max out at their configured limits.
    const maxActions = connLimit + msgLimit;
    if (maxActions <= 0) {
      return { connLimit: 0, msgLimit: 0 };
    }
    const currentActions = Math.min(15 + Math.floor(Math.max(0, daysActive) / 3) * 5, maxActions);
    
    const connRatio = connLimit / maxActions;
    connLimit = Math.floor(currentActions * connRatio);
    msgLimit = currentActions - connLimit;
  }
  return { connLimit, msgLimit };
}

function describeAccountAvailability(acc: any): {
  usable: boolean
  statusLabel: string
  tone: "healthy" | "watch" | "warning" | "critical"
  reason?: string
} {
  const status = String(acc?.status || "").trim().toUpperCase()
  if (acc?.is_active === false || status === "DISABLED" || status === "INACTIVE") {
    return { usable: false, statusLabel: "Disabled", tone: "critical", reason: "Enable this account in LinkedIn Accounts before using it." }
  }
  if (status === "BANNED") {
    return { usable: false, statusLabel: "Restricted", tone: "critical", reason: "Restricted by LinkedIn." }
  }
  if (status === "SUSPENDED" || status === "RESTRICTED") {
    return { usable: false, statusLabel: "Suspended", tone: "critical", reason: "Temporarily restricted by LinkedIn." }
  }
  if (status === "CHALLENGE_REQUIRED") {
    return { usable: false, statusLabel: "Security check needed", tone: "critical", reason: "Complete the LinkedIn verification checkpoint in Accounts first." }
  }
  if (status === "DISCONNECTED" || status === "REVOKED" || acc?.has_valid_session === false) {
    return { usable: false, statusLabel: "Disconnected", tone: "critical", reason: "Reconnect this LinkedIn account in Accounts to send from it." }
  }
  if (status === "PAUSED") {
    return { usable: false, statusLabel: "Paused", tone: "warning", reason: "Resume this account in Accounts before selecting it." }
  }
  if (status === "NEEDS_ATTENTION" || status === "ERROR" || status === "COOLING") {
    return { usable: false, statusLabel: "Needs attention", tone: "warning", reason: "Check this account's status in Accounts before using it." }
  }
  if (status === "PENDING" || acc?.is_warmup) {
    return { usable: true, statusLabel: "Warming up", tone: "watch" }
  }
  return { usable: true, statusLabel: "Connected", tone: "healthy" }
}

function StepSenders({ state, onChange, showErrors }: { state: any; onChange: (k: string, v: any) => void; showErrors?: boolean }) {
  const { data: accounts, error, isLoading, mutate } = useSWR("/api/elein/accounts", fetcher, { revalidateOnFocus: true })
  const accountList = Array.isArray(accounts) ? accounts : []
  const usableAccounts = accountList.filter((a: any) => a?.id && describeAccountAvailability(a).usable)
  const lastPrunedKeyRef = useRef<string>("")

  useEffect(() => {
    if (!Array.isArray(accounts)) return
    const usableIds = new Set(usableAccounts.map((a: any) => a.id))
    if (state.senderIds && state.senderIds.length > 0) {
      const removedIds = state.senderIds.filter((id: string) => !usableIds.has(id))
      if (removedIds.length > 0) {
        const pruned = state.senderIds.filter((id: string) => usableIds.has(id))
        const prunedKey = removedIds.slice().sort().join(",")
        onChange("senderIds", pruned)
        if (lastPrunedKeyRef.current !== prunedKey) {
          lastPrunedKeyRef.current = prunedKey
          const removedNames = removedIds
            .map((id: string) => accountList.find((a: any) => a.id === id)?.name)
            .filter(Boolean)
          toast.warning("Unavailable LinkedIn account deselected", {
            description: removedNames.length > 0
              ? `${removedNames.join(", ")} is disconnected or paused and was removed from this campaign.`
              : `${removedIds.length} unavailable account${removedIds.length > 1 ? "s were" : " was"} removed from this campaign.`
          })
        }
      } else {
        lastPrunedKeyRef.current = ""
      }
    } else if (usableAccounts.length === 1) {
      onChange("senderIds", [usableAccounts[0].id])
    }
  }, [accounts, usableAccounts.length, state.senderIds, onChange])

  const toggleSender = (acc: any) => {
    const avail = describeAccountAvailability(acc)
    if (!avail.usable) return
    const current = state.senderIds || []
    if (current.includes(acc.id)) {
      onChange("senderIds", current.filter((x: string) => x !== acc.id))
    } else {
      onChange("senderIds", [...current, acc.id])
    }
  }

  const selectedAccounts = usableAccounts.filter((a: any) => (state.senderIds || []).includes(a.id))
  const totalConnPerDay = selectedAccounts.reduce((sum: number, a: any) => sum + calculateDailyLimits(a).connLimit, 0)
  const totalMsgPerDay = selectedAccounts.reduce((sum: number, a: any) => sum + calculateDailyLimits(a).msgLimit, 0)
  const noSendersError = Boolean(showErrors && selectedAccounts.length === 0)

  return (
    <div className="flex-1 overflow-auto pt-6 pb-10 px-4 flex flex-col items-center min-h-0">
      <div className="w-full max-w-2xl mx-auto space-y-6">
        <div className="text-center space-y-1.5">
          <h2 className="text-2xl font-medium tracking-tight text-foreground">LinkedIn Senders</h2>
          <p className="text-sm text-muted-foreground">
            Choose which LinkedIn {accountList.length > 1 ? "account(s)" : "account"} will send this campaign.
          </p>
        </div>

        {error ? (
          <div className="p-5 rounded-xl border border-destructive/40 bg-destructive/5 flex items-center justify-between gap-4">
            <div>
              <p className="text-sm font-medium text-destructive">Could not load your LinkedIn accounts</p>
              <p className="text-xs text-muted-foreground mt-0.5">{error.message || "Check your connection and try again."}</p>
            </div>
            <button
              type="button"
              onClick={() => mutate()}
              className="px-3.5 py-2 rounded-lg bg-destructive text-destructive-foreground text-xs font-semibold shrink-0 cursor-pointer"
            >
              Retry
            </button>
          </div>
        ) : isLoading && !accounts ? (
          <div className="flex justify-center py-12">
            <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
          </div>
        ) : accountList.length === 0 ? (
          <div className="p-8 rounded-xl border border-border bg-card text-center space-y-3">
            <div className="w-12 h-12 rounded-xl bg-muted/50 border border-border mx-auto flex items-center justify-center">
              <Linkedin size={20} className="text-muted-foreground" />
            </div>
            <div className="space-y-1">
              <h3 className="text-sm font-semibold text-foreground">No LinkedIn accounts connected</h3>
              <p className="text-xs text-muted-foreground">Connect at least one LinkedIn account first, then return here.</p>
            </div>
            <div className="flex items-center justify-center gap-3 pt-2">
              <Link
                to="/elein/accounts"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-primary text-primary-foreground text-xs font-semibold hover:bg-primary/90 transition-colors"
              >
                Connect LinkedIn Account <ArrowUpRight size={12} />
              </Link>
              <button
                type="button"
                onClick={() => mutate()}
                className="px-3.5 py-2 rounded-lg border border-border text-xs font-medium text-foreground hover:bg-muted transition-colors cursor-pointer"
              >
                Refresh
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="flex items-center justify-between text-xs">
              <span className="text-muted-foreground">
                {selectedAccounts.length > 0
                  ? `${selectedAccounts.length} ${selectedAccounts.length === 1 ? "account" : "accounts"} selected · up to ${totalConnPerDay} connections and ${totalMsgPerDay} messages/day`
                  : "Select at least 1 connected account"}
              </span>
              <button
                type="button"
                onClick={() => mutate()}
                className="text-[11px] text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
              >
                Refresh
              </button>
            </div>

            {noSendersError && (
              <div className="p-3 rounded-lg border border-destructive/40 bg-destructive/5 text-xs text-destructive">
                Please select at least one connected LinkedIn account to continue.
              </div>
            )}

            <div className="space-y-2.5">
              {accountList.map((acc: any) => {
                const avail = describeAccountAvailability(acc)
                const isSelected = avail.usable && (state.senderIds || []).includes(acc.id)
                const displayName = String(acc.name || acc.email || "LinkedIn Account").trim()
                const initials = displayName.replace(/[^a-zA-Z0-9]/g, "").substring(0, 2).toUpperCase() || "LI"
                const limits = calculateDailyLimits(acc)
                const maxConn = acc.daily_connection_limit ?? acc.warmup_max_connections ?? 20
                const maxMsg = acc.daily_message_limit ?? acc.warmup_max_messages ?? 40
                const isWarmupRestricted =
                  Boolean(acc.is_warmup) &&
                  (limits.connLimit + limits.msgLimit) < (maxConn + maxMsg)

                const pillClasses =
                  avail.tone === "healthy"
                    ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/20"
                    : avail.tone === "watch"
                    ? "bg-sky-500/10 text-sky-700 dark:text-sky-400 border-sky-500/20"
                    : avail.tone === "warning"
                    ? "bg-amber-500/10 text-amber-700 dark:text-amber-400 border-amber-500/20"
                    : "bg-destructive/10 text-destructive border-destructive/20"

                return (
                  <div
                    key={acc.id}
                    role={avail.usable ? "button" : undefined}
                    tabIndex={avail.usable ? 0 : undefined}
                    aria-pressed={avail.usable ? isSelected : undefined}
                    aria-disabled={!avail.usable}
                    onClick={() => toggleSender(acc)}
                    onKeyDown={(e) => {
                      if (avail.usable && (e.key === "Enter" || e.key === " ")) {
                        e.preventDefault()
                        toggleSender(acc)
                      }
                    }}
                    className={cn(
                      "p-4 rounded-xl border transition-colors flex flex-col gap-3",
                      !avail.usable
                        ? "bg-muted/20 border-border/60 opacity-75"
                        : isSelected
                        ? "bg-primary/5 border-primary cursor-pointer"
                        : noSendersError
                        ? "bg-card border-destructive/40 hover:border-primary/50 cursor-pointer"
                        : "bg-card border-border hover:border-foreground/30 cursor-pointer"
                    )}
                  >
                    <div className="flex items-center justify-between gap-3">
                      <div className="flex items-center gap-3 min-w-0">
                        <div className="w-10 h-10 rounded-lg bg-muted/60 border border-border flex items-center justify-center text-xs font-semibold text-foreground shrink-0">
                          {initials}
                        </div>
                        <div className="min-w-0">
                          <div className="flex items-center gap-2 flex-wrap">
                            <h4 className="text-sm font-semibold text-foreground truncate">{displayName}</h4>
                            <span className={cn("text-[11px] font-medium px-2 py-0.5 rounded-md border shrink-0", pillClasses)}>
                              {avail.statusLabel}
                            </span>
                          </div>
                          <p className="text-xs text-muted-foreground truncate mt-0.5">
                            {avail.usable
                              ? `${limits.connLimit} connections/day · ${limits.msgLimit} messages/day`
                              : avail.reason}
                          </p>
                        </div>
                      </div>

                      {avail.usable ? (
                        <div
                          className={cn(
                            "w-5 h-5 rounded-full border flex items-center justify-center shrink-0 transition-colors",
                            isSelected
                              ? "bg-primary border-primary text-primary-foreground"
                              : "border-muted-foreground/40"
                          )}
                        >
                          {isSelected && <Check size={12} strokeWidth={3} />}
                        </div>
                      ) : (
                        <Link
                          to="/elein/accounts"
                          target="_blank"
                          rel="noopener noreferrer"
                          onClick={e => e.stopPropagation()}
                          className="text-xs font-medium text-primary hover:underline shrink-0 inline-flex items-center gap-1"
                        >
                          Fix in Accounts <ArrowUpRight size={11} />
                        </Link>
                      )}
                    </div>

                    {avail.usable && isWarmupRestricted && (
                      <p className="text-[11px] text-amber-700 dark:text-amber-300 bg-amber-500/10 border border-amber-500/20 px-3 py-2 rounded-lg">
                        Warming up: daily limits are temporarily reduced to keep your account safe.
                      </p>
                    )}
                  </div>
                )
              })}
            </div>

            <p className="text-xs text-muted-foreground text-center leading-relaxed pt-1">
              {selectedAccounts.length > 1
                ? "Contacts are split automatically across your selected accounts. Avoid sending manual connection requests on LinkedIn while this campaign runs."
                : "Avoid sending manual connection requests on LinkedIn while this campaign runs so you stay within daily limits."}
            </p>
          </div>
        )}
      </div>
    </div>
  )
}

// Added timezone support
const COMMON_TIMEZONES = [
  "UTC",
  "America/Los_Angeles", "America/Denver", "America/Chicago", "America/New_York", "America/Toronto", "America/Sao_Paulo",
  "Europe/London", "Europe/Paris", "Europe/Berlin",
  "Asia/Dubai", "Asia/Kolkata", "Asia/Singapore", "Asia/Shanghai", "Asia/Tokyo",
  "Australia/Sydney", "Pacific/Auckland"
]

const HOUR_OPTIONS = Array.from({ length: 24 }, (_, h) => h)

const formatHourLabel = (hour: number): string => {
  const h = Math.max(0, Math.min(23, Math.floor(hour)))
  const suffix = h < 12 ? "AM" : "PM"
  const display = h % 12 === 0 ? 12 : h % 12
  return `${display}:00 ${suffix}`
}

const formatCurrentTimeInTz = (tzName: string): string => {
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: tzName,
      hour: "numeric",
      minute: "2-digit",
    }).format(new Date())
  } catch {
    return ""
  }
}

const formatTimezone = (tzName: string) => {
  try {
    const formatter = new Intl.DateTimeFormat('en', { timeZone: tzName, timeZoneName: 'shortOffset' });
    const offset = formatter.formatToParts(new Date()).find(p => p.type === 'timeZoneName')?.value;
    return offset ? `(${offset}) ${tzName}` : tzName;
  } catch {
    return tzName;
  }
};

const parseHourFromTime = (t: string | undefined, fallback: number): number => {
  if (!t || typeof t !== "string") return fallback;
  const h = parseInt(t.split(":")[0], 10);
  return Number.isFinite(h) && h >= 0 && h <= 23 ? h : fallback;
};

const parseTimeToMinutes = (t: string | undefined, fallback: number = 0): number => {
  if (!t || typeof t !== "string") return fallback;
  const parts = t.trim().split(":");
  const h = parseInt(parts[0], 10);
  const m = parseInt(parts[1], 10);
  return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : fallback;
};

const isScheduleWindowValid = (schedule: any): boolean => {
  const startTime = schedule?.startTime || "09:00"
  const endTime = schedule?.endTime || "17:00"
  const startHour = typeof schedule?.start_hour === "number" ? schedule.start_hour : parseHourFromTime(startTime, 9)
  const endHour = typeof schedule?.end_hour === "number" ? schedule.end_hour : parseHourFromTime(endTime, 17)
  return startHour < endHour && parseTimeToMinutes(startTime, startHour * 60) < parseTimeToMinutes(endTime, endHour * 60)
}

function StepSchedule({ state, onChange }: { state: any; onChange: (k: string, v: any) => void }) {
  const [localTz, setLocalTz] = useState<string>("");
  const [isStoStudioOpen, setIsStoStudioOpen] = useState<boolean>(false);
  const { data: billing } = useSWR<{ plan?: string; tier?: string; tier_limits?: { can_lead_local_timezone?: boolean; can_schedule_curfews?: boolean; can_ai_sto?: boolean } }>(
    '/api/elein/workspaces/billing',
    fetcher
  );
  const { openPaywall } = usePaywall();
  const billingLoaded = billing !== undefined;
  const canLeadLocalTz = Boolean(billing?.tier_limits?.can_lead_local_timezone);
  const canScheduleCurfews = Boolean(billing?.tier_limits?.can_schedule_curfews);
  const canAiSto = Boolean(billing?.tier_limits?.can_ai_sto);

  useEffect(() => {
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      setLocalTz(tz);
      if (!state.timezone) {
        onChange("timezone", tz);
      }
    } catch (e) {
      console.error(e);
    }
  }, [onChange, state.timezone]);

  const currentMode = state.scheduling_mode || "campaign_timezone";
  const weekendSending = Boolean(state.schedule?.weekend_sending);
  const startHour = typeof state.schedule?.start_hour === "number" ? state.schedule.start_hour : parseHourFromTime(state.schedule?.startTime, 9);
  const endHour = typeof state.schedule?.end_hour === "number" ? state.schedule.end_hour : parseHourFromTime(state.schedule?.endTime, 17);
  const isWindowInvalid = startHour >= endHour;
  const activeTimezone = state.timezone || localTz || "America/New_York";
  const currentTimeInTz = formatCurrentTimeInTz(activeTimezone);

  const timezoneOptions = React.useMemo(() => {
    const list = [...COMMON_TIMEZONES];
    if (localTz && !list.includes(localTz)) list.unshift(localTz);
    if (state.timezone && !list.includes(state.timezone)) list.unshift(state.timezone);
    return list;
  }, [localTz, state.timezone]);

  const hasLockedProSetting = Boolean(
    billingLoaded && (
      (currentMode === "lead_local_time" && !canLeadLocalTz) ||
      (currentMode === "ai_sto" && !canAiSto) ||
      (weekendSending && !canScheduleCurfews)
    )
  );

  const handleSelectMode = (mode: string) => {
    if (mode !== "campaign_timezone" && !billingLoaded) {
      toast.info("Checking your plan permissions...", { duration: 1500 });
      return;
    }
    if (mode === "lead_local_time" && !canLeadLocalTz) {
      openPaywall({ featureName: "Contact's Local Time Scheduling" });
      return;
    }
    if (mode === "ai_sto" && !canAiSto) {
      openPaywall({
        featureName: "Smart Send-Time",
        minTier: "PRO",
        description:
          "Automatically send messages when each contact is most likely to be online in their local timezone.",
      });
      return;
    }
    onChange("scheduling_mode", mode);
  };

  const handleToggleWeekend = (checked: boolean) => {
    if (checked && !billingLoaded) {
      toast.info("Checking your plan permissions...", { duration: 1500 });
      return;
    }
    if (checked && !canScheduleCurfews) {
      openPaywall({ featureName: "Weekend Sending" });
      return;
    }
    onChange("schedule", { ...state.schedule, weekend_sending: checked });
  };

  const handleResetToFreeSchedule = () => {
    onChange("scheduling_mode", "campaign_timezone");
    onChange("schedule", { ...state.schedule, weekend_sending: false });
    toast.success("Switched to standard weekday schedule");
  };

  return (
    <div className="flex-1 overflow-auto pt-6 pb-10 px-4 flex flex-col items-center min-h-0">
      <div className="w-full max-w-2xl mx-auto space-y-6">
        <div className="text-center space-y-1.5">
          <h2 className="text-2xl font-medium tracking-tight text-foreground">Schedule</h2>
          <p className="text-sm text-muted-foreground">Choose when your campaign sends messages.</p>
        </div>

        {hasLockedProSetting && (
          <div className="p-3.5 rounded-xl border border-amber-500/35 bg-amber-500/10 flex flex-wrap items-center justify-between gap-3 text-xs text-amber-800 dark:text-amber-300">
            <span>
              This campaign uses a Pro schedule setting that isn&apos;t active on your current plan. Switch to the standard schedule or upgrade before launching.
            </span>
            <button
              type="button"
              onClick={handleResetToFreeSchedule}
              className="px-2.5 py-1 rounded bg-amber-600 text-white text-[11px] font-semibold shrink-0 cursor-pointer hover:bg-amber-700 transition-colors"
            >
              Switch to standard schedule
            </button>
          </div>
        )}

        <div className="bg-card border border-border rounded-xl p-6 space-y-6 text-left">
          {/* 1. Timing Mode */}
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="text-xs font-semibold text-foreground flex items-center gap-1.5">
                <Clock size={14} className="text-primary" />
                Timing Mode
              </label>
              <button
                type="button"
                onClick={() => setIsStoStudioOpen(true)}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-muted hover:bg-muted/80 border border-border text-foreground text-xs font-medium transition-colors cursor-pointer"
              >
                <ElesiumLogo size={12} />
                Preview Best Send Times
              </button>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div
                role="button"
                tabIndex={0}
                aria-pressed={currentMode === "campaign_timezone"}
                onClick={() => handleSelectMode("campaign_timezone")}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleSelectMode("campaign_timezone"); } }}
                className={cn(
                  "p-3.5 rounded-lg border transition-colors cursor-pointer focus:outline-none focus:ring-1 focus:ring-primary/40",
                  currentMode === "campaign_timezone"
                    ? "border-primary bg-primary/5"
                    : "border-border bg-background/50 hover:border-foreground/30"
                )}
              >
                <div className="flex items-center justify-between mb-1">
                  <span className="text-xs font-semibold text-foreground flex items-center gap-1.5">
                    <Globe size={13} className="text-primary" />
                    Campaign Timezone
                  </span>
                  {currentMode === "campaign_timezone" && (
                    <span className="w-2 h-2 rounded-full bg-primary" />
                  )}
                </div>
                <p className="text-[11px] text-muted-foreground leading-relaxed">
                  Send to everyone using the single timezone below.
                </p>
              </div>

              <div
                role="button"
                tabIndex={0}
                aria-pressed={currentMode === "lead_local_time"}
                onClick={() => handleSelectMode("lead_local_time")}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleSelectMode("lead_local_time"); } }}
                className={cn(
                  "p-3.5 rounded-lg border transition-colors cursor-pointer relative focus:outline-none focus:ring-1 focus:ring-primary/40",
                  currentMode === "lead_local_time"
                    ? "border-primary bg-primary/5"
                    : "border-border bg-background/50 hover:border-foreground/30"
                )}
              >
                <div className="flex items-center justify-between mb-1">
                  <span className="text-xs font-semibold text-foreground flex items-center gap-1.5">
                    <Globe size={13} className="text-amber-500" />
                    Contact&apos;s Local Time
                  </span>
                  {billingLoaded && !canLeadLocalTz ? (
                    <span className="flex items-center gap-1 text-[11px] font-semibold text-amber-700 dark:text-amber-400 bg-amber-500/10 px-1.5 py-0.5 rounded border border-amber-500/20">
                      <Lock size={10} /> Pro
                    </span>
                  ) : currentMode === "lead_local_time" ? (
                    <span className="w-2 h-2 rounded-full bg-primary" />
                  ) : null}
                </div>
                <p className="text-[11px] text-muted-foreground leading-relaxed">
                  Send during each contact&apos;s own {formatHourLabel(startHour)} – {formatHourLabel(endHour)} window.
                </p>
              </div>

              <div
                role="button"
                tabIndex={0}
                aria-pressed={currentMode === "ai_sto"}
                onClick={() => handleSelectMode("ai_sto")}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleSelectMode("ai_sto"); } }}
                className={cn(
                  "p-3.5 rounded-lg border transition-colors cursor-pointer relative focus:outline-none focus:ring-1 focus:ring-primary/40",
                  currentMode === "ai_sto"
                    ? "border-primary bg-primary/5"
                    : "border-border bg-background/50 hover:border-foreground/30"
                )}
              >
                <div className="flex items-center justify-between mb-1">
                  <span className="text-xs font-semibold text-foreground flex items-center gap-1.5">
                    <Clock size={13} className="text-primary" />
                    Smart Send-Time
                  </span>
                  {billingLoaded && !canAiSto ? (
                    <span className="flex items-center gap-1 text-[11px] font-semibold text-amber-700 dark:text-amber-400 bg-amber-500/10 px-1.5 py-0.5 rounded border border-amber-500/20">
                      <Lock size={10} /> Pro
                    </span>
                  ) : currentMode === "ai_sto" ? (
                    <span className="w-2 h-2 rounded-full bg-primary" />
                  ) : null}
                </div>
                <p className="text-[11px] text-muted-foreground leading-relaxed">
                  Sends when each contact is most likely to be online.
                </p>
              </div>
            </div>
          </div>

          {/* 2. Timezone Selector */}
          <div className="space-y-1.5 pt-5 border-t border-border/60">
            <div className="flex items-center justify-between gap-2">
              <label className="text-xs font-semibold text-foreground">
                {currentMode === "campaign_timezone" ? "Timezone" : "Fallback Timezone"}
              </label>
              {currentMode !== "campaign_timezone" && (
                <span className="text-[11px] text-muted-foreground">Used when a contact&apos;s location is unknown</span>
              )}
            </div>
            <Select
              value={activeTimezone}
              onValueChange={(val) => onChange("timezone", val)}
            >
              <SelectTrigger className="w-full bg-background border-border h-10 text-sm">
                <SelectValue placeholder="Select a timezone..." />
              </SelectTrigger>
              <SelectContent>
                {timezoneOptions.map(tz => (
                  <SelectItem key={tz} value={tz}>
                    {formatTimezone(tz)}{tz === localTz ? " · Your timezone" : ""}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {/* 3. Sending Hours (whole-hour parity with backend scheduler) */}
          <div className="space-y-2 pt-5 border-t border-border/60">
            <label className="text-xs font-semibold text-foreground block">
              Sending Hours
            </label>
            <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-3">
              <Select
                value={String(startHour)}
                onValueChange={(val) => {
                  const nextHour = parseInt(val, 10);
                  if (!Number.isFinite(nextHour)) return;
                  onChange("schedule", {
                    ...state.schedule,
                    startTime: `${String(nextHour).padStart(2, "0")}:00`,
                    start_hour: nextHour,
                    endTime: `${String(endHour).padStart(2, "0")}:00`,
                    end_hour: endHour,
                  });
                }}
              >
                <SelectTrigger className={cn("w-full bg-background h-10 text-sm", isWindowInvalid ? "border-destructive" : "border-border")}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {HOUR_OPTIONS.map(h => (
                    <SelectItem key={h} value={String(h)}>{formatHourLabel(h)}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <span className="text-muted-foreground text-xs font-medium">to</span>
              <Select
                value={String(endHour)}
                onValueChange={(val) => {
                  const nextHour = parseInt(val, 10);
                  if (!Number.isFinite(nextHour)) return;
                  onChange("schedule", {
                    ...state.schedule,
                    startTime: `${String(startHour).padStart(2, "0")}:00`,
                    start_hour: startHour,
                    endTime: `${String(nextHour).padStart(2, "0")}:00`,
                    end_hour: nextHour,
                  });
                }}
              >
                <SelectTrigger className={cn("w-full bg-background h-10 text-sm", isWindowInvalid ? "border-destructive" : "border-border")}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {HOUR_OPTIONS.map(h => (
                    <SelectItem key={h} value={String(h)}>{formatHourLabel(h)}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {isWindowInvalid && (
              <div className="flex items-center justify-between p-3 rounded-lg bg-destructive/10 border border-destructive/25 text-destructive text-xs">
                <div className="flex items-center gap-2">
                  <AlertCircle size={14} className="shrink-0" />
                  <span>Start hour ({formatHourLabel(startHour)}) must be earlier than end hour ({formatHourLabel(endHour)}).</span>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    onChange("schedule", {
                      ...state.schedule,
                      startTime: "09:00",
                      endTime: "17:00",
                      start_hour: 9,
                      end_hour: 17,
                    });
                  }}
                  className="shrink-0 underline font-semibold text-[11px] cursor-pointer ml-2"
                >
                  Reset to 9 AM – 5 PM
                </button>
              </div>
            )}
            <p className="text-[11px] text-muted-foreground">Messages pause automatically outside these hours.</p>
          </div>

          {/* 4. Weekend Sending */}
          <div className="pt-5 border-t border-border/60 flex items-center justify-between gap-4">
            <div className="space-y-0.5">
              <label className="text-xs font-semibold text-foreground flex items-center gap-2">
                <Calendar size={14} className="text-primary" />
                <span>Send on weekends</span>
                {billingLoaded && !canScheduleCurfews && (
                  <span className="flex items-center gap-1 text-[11px] font-semibold text-amber-700 dark:text-amber-400 bg-amber-500/10 px-1.5 py-0.5 rounded border border-amber-500/20">
                    <Lock size={10} /> Pro
                  </span>
                )}
              </label>
              <p className="text-[11px] text-muted-foreground">
                Also send on Saturdays and Sundays. Off by default to keep your LinkedIn account safe.
              </p>
            </div>
            <label className="relative inline-flex items-center cursor-pointer shrink-0">
              <input
                type="checkbox"
                checked={weekendSending}
                onChange={(e) => handleToggleWeekend(e.target.checked)}
                className="sr-only peer"
              />
              <div className="w-11 h-6 bg-muted peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-border after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-primary"></div>
            </label>
          </div>

          {/* 5. Plain-English Live Schedule Summary */}
          <div className="pt-4 border-t border-border/60 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>
              Sends <strong className="text-foreground">{weekendSending ? "Mon–Sun" : "Mon–Fri"}</strong>,{" "}
              <strong className="text-foreground">{formatHourLabel(startHour)} – {formatHourLabel(endHour)}</strong>
              {currentMode === "campaign_timezone" ? ` · ${activeTimezone}` : " · Contact's local time"}
            </span>
            {currentTimeInTz && (
              <span className="text-[11px]">Currently {currentTimeInTz} in {activeTimezone}</span>
            )}
          </div>
        </div>
      </div>

      <SendTimeOptimizationStudioModal
        isOpen={isStoStudioOpen}
        onClose={() => setIsStoStudioOpen(false)}
        initialTimezone={activeTimezone}
        initialStartHour={startHour}
        initialEndHour={endHour}
        initialWeekendSending={weekendSending}
        canAiSto={canAiSto}
        canScheduleCurfews={canScheduleCurfews}
        isSchedulingModeSto={currentMode === "ai_sto"}
        onApplyStoMode={({ scheduling_mode, timezone: nextTz, start_hour, end_hour, weekend_sending }) => {
          onChange("scheduling_mode", scheduling_mode);
          if (nextTz) onChange("timezone", nextTz);
          onChange("schedule", {
            ...state.schedule,
            startTime: `${String(start_hour).padStart(2, "0")}:00`,
            endTime: `${String(end_hour).padStart(2, "0")}:00`,
            start_hour,
            end_hour,
            ...(typeof weekend_sending === "boolean" && (canScheduleCurfews || !weekend_sending)
              ? { weekend_sending }
              : {}),
          });
        }}
      />
    </div>
  )
}

function countOutreachTouchpoints(nodes: any[], visited = new Set<string>()): number {
  let count = 0
  for (const n of nodes || []) {
    if (!n || (n.id && visited.has(n.id))) continue
    if (n.id) visited.add(n.id)
    const type = String(n.type || "").toLowerCase()
    if (
      type.includes("message") ||
      type.includes("connection") ||
      type.includes("inmail") ||
      type === "send_followup" ||
      type === "send_email" ||
      type === "send_voice_note" ||
      type === "fallback_to_inmail" ||
      type === "send_meeting_invite" ||
      type === "send_intro_call_invite"
    ) {
      count++
    }
    for (const k in n.children || {}) {
      count += countOutreachTouchpoints(n.children[k] || [], visited)
    }
  }
  return count
}

function StepPreview({ 
  state, 
  onChange, 
  onJumpToStep,
  onOpenPreflightModal
}: { 
  state: any; 
  onChange: (k: string, v: any) => void; 
  onJumpToStep?: (step: number) => void;
  onOpenPreflightModal?: () => void;
}) {
  const { rootNodes } = useHRTreeStore()
  const { data: allLists } = useSWR<any[]>("/api/elein/leads/lists?limit=200", fetcher)
  const { data: accounts } = useSWR<any[]>("/api/elein/accounts", fetcher)

  const listsLoaded = Array.isArray(allLists)
  const listPageTruncated = listsLoaded && allLists.length >= 200
  const selectedList = (allLists || []).find((l: any) => l.id === state.leadListId)
  const selectedListInfo = selectedList ? describeLeadListCount(selectedList.row_count) : null
  const isSelectedListBeyondPage = Boolean(listsLoaded && listPageTruncated && state.leadListId && !selectedList)
  const excludeList = (allLists || []).find((l: any) => l.id === state.excludeListId)
  const isExcludeListMissing = Boolean(
    listsLoaded && !listPageTruncated && state.excludeListId && !excludeList
  )
  const isExcludeSameAsLead = Boolean(state.excludeListId && state.leadListId && state.excludeListId === state.leadListId)
  const selectedSenders = (accounts || []).filter((a: any) => (state.senderIds || []).includes(a.id) && describeAccountAvailability(a).usable)

  const touchPoints = countOutreachTouchpoints(rootNodes)
  const stopOnReplyValid = Boolean((state.stopOnReply ?? true) || sequenceHasIfRepliedNode(rootNodes || []))

  const startHour = typeof state.schedule?.start_hour === "number" ? state.schedule.start_hour : parseHourFromTime(state.schedule?.startTime, 9)
  const endHour = typeof state.schedule?.end_hour === "number" ? state.schedule.end_hour : parseHourFromTime(state.schedule?.endTime, 17)
  const hoursLabel = `${formatHourLabel(startHour)} – ${formatHourLabel(endHour)}`
  const scheduleValid = isScheduleWindowValid(state.schedule)

  const treeValidation = validateTree(rootNodes || [])
  const treeErrorCount = Object.values(treeValidation.errors).reduce((acc, arr) => acc + arr.length, 0)
  const treeWarningCount = Object.values(treeValidation.warnings).reduce((acc, arr) => acc + arr.length, 0)

  const totalDailyConn = selectedSenders.reduce((acc: number, s: any) => acc + calculateDailyLimits(s).connLimit, 0)
  const totalDailyMsg = selectedSenders.reduce((acc: number, s: any) => acc + calculateDailyLimits(s).msgLimit, 0)

  const audienceValid = Boolean(
    state.leadListId &&
    ((selectedList && selectedListInfo?.usable) || isSelectedListBeyondPage) &&
    !isExcludeListMissing &&
    !isExcludeSameAsLead
  )

  const checks = [
    {
      title: "Sequence",
      passed: rootNodes.length > 0 && touchPoints > 0 && treeErrorCount === 0,
      stepIndex: 0,
    },
    {
      title: "Audience",
      passed: audienceValid,
      stepIndex: 1,
    },
    {
      title: "Senders",
      passed: selectedSenders.length > 0,
      stepIndex: 2,
    },
    {
      title: "Schedule",
      passed: scheduleValid,
      stepIndex: 3,
    },
    {
      title: "Reply & Message Safety",
      passed: treeErrorCount === 0 && stopOnReplyValid,
      stepIndex: stopOnReplyValid ? 0 : 1,
    },
  ]

  const passedCount = checks.filter(c => c.passed).length
  const allPassed = passedCount === checks.length

  return (
    <div className="flex-1 overflow-auto py-8 px-4 flex flex-col items-center min-h-0 relative z-10">
      <div className="w-full max-w-3xl mx-auto space-y-6">
        <div className="text-center space-y-1.5">
          <h2 className="text-2xl font-medium tracking-tight text-foreground">Review &amp; Launch</h2>
          <p className="text-sm text-muted-foreground">Double-check your sequence, audience, senders, and schedule before starting.</p>
        </div>

        {/* Status Banner */}
        <div className={cn(
          "p-4 rounded-xl border flex flex-col sm:flex-row items-center justify-between gap-4 transition-colors",
          allPassed
            ? "bg-emerald-500/10 border-emerald-500/30"
            : "bg-amber-500/10 border-amber-500/30"
        )}>
          <div className="flex items-center gap-3">
            <div className={cn(
              "w-9 h-9 rounded-lg flex items-center justify-center shrink-0 border",
              allPassed
                ? "bg-emerald-500/15 border-emerald-500/30 text-emerald-600 dark:text-emerald-400"
                : "bg-amber-500/15 border-amber-500/30 text-amber-600 dark:text-amber-400"
            )}>
              {allPassed ? <CheckCircle2 size={18} /> : <AlertTriangle size={18} />}
            </div>
            <div>
              <h3 className="font-semibold text-sm text-foreground">
                {allPassed ? "Ready to launch" : "A few items need attention"}
              </h3>
              <p className="text-xs text-muted-foreground mt-0.5">
                {allPassed
                  ? (treeWarningCount > 0 ? `All 5 checks passed (${treeWarningCount} optional warning${treeWarningCount > 1 ? "s" : ""}).` : "All 5 checks passed.")
                  : `${passedCount} of ${checks.length} checks passed. Fix the highlighted step below before launching.`}
              </p>
            </div>
          </div>
          {onOpenPreflightModal && (
            <button
              type="button"
              onClick={onOpenPreflightModal}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-border bg-card hover:bg-muted text-xs font-semibold text-foreground transition-colors cursor-pointer shrink-0"
            >
              <Eye size={13} />
              <span>Run Launch Check</span>
            </button>
          )}
        </div>

        {/* 4 Summary Cards */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {/* Step 1: Sequence */}
          <div className="bg-card border border-border rounded-xl p-5 flex flex-col justify-between">
            <div>
              <div className="flex items-center justify-between mb-2.5">
                <span className="text-xs font-semibold text-muted-foreground flex items-center gap-1.5">
                  <FileText size={13} className="text-primary" /> Step 1 · Sequence
                </span>
                {onJumpToStep && (
                  <button
                    type="button"
                    onClick={() => onJumpToStep(0)}
                    className="text-xs font-medium text-primary hover:underline cursor-pointer"
                  >
                    Edit &rarr;
                  </button>
                )}
              </div>
              <h4 className="text-sm font-semibold text-foreground mb-1">
                {touchPoints > 0
                  ? `${touchPoints} outreach ${touchPoints === 1 ? "step" : "steps"}`
                  : rootNodes.length > 0
                  ? "No outreach actions added"
                  : "Empty sequence"}
              </h4>
              <p className="text-xs text-muted-foreground leading-relaxed">
                {treeErrorCount > 0
                  ? `${treeErrorCount} step ${treeErrorCount === 1 ? "issue" : "issues"} to fix in the sequence editor.`
                  : touchPoints > 0
                  ? `${rootNodes.length} starting ${rootNodes.length === 1 ? "branch" : "branches"} configured and validated.`
                  : "Add at least one connection request, message, or email in Step 1."}
              </p>
            </div>
            <div className="mt-4 pt-3 border-t border-border/60 flex items-center gap-2 text-xs text-muted-foreground">
              <span className={cn("w-2 h-2 rounded-full shrink-0", treeErrorCount === 0 && touchPoints > 0 ? "bg-emerald-500" : "bg-destructive")} />
              <span>{treeErrorCount === 0 && touchPoints > 0 ? "Sequence validated" : "Action needed in Step 1"}</span>
            </div>
          </div>

          {/* Step 2: Audience */}
          <div className={cn(
            "bg-card border rounded-xl p-5 flex flex-col justify-between",
            !selectedList && !isSelectedListBeyondPage ? "border-destructive/50 ring-1 ring-destructive/20" : "border-border"
          )}>
            <div>
              <div className="flex items-center justify-between mb-2.5">
                <span className="text-xs font-semibold text-muted-foreground flex items-center gap-1.5">
                  <Users size={13} className="text-primary" /> Step 2 · Audience
                </span>
                {onJumpToStep && (
                  <button
                    type="button"
                    onClick={() => onJumpToStep(1)}
                    className="text-xs font-medium text-primary hover:underline cursor-pointer"
                  >
                    Change &rarr;
                  </button>
                )}
              </div>
              <h4 className="text-sm font-semibold text-foreground mb-1">
                {selectedList ? selectedList.name : isSelectedListBeyondPage ? "Attached lead list" : "No lead list selected"}
              </h4>
              <p className="text-xs text-muted-foreground leading-relaxed">
                {selectedList && selectedListInfo
                  ? (selectedListInfo.usable ? `${selectedListInfo.label} ready to enroll.` : (selectedListInfo.reason || selectedListInfo.label))
                  : isSelectedListBeyondPage
                  ? "Your previously selected list is attached."
                  : "Select a lead list with at least 1 contact in Step 2."}
              </p>
            </div>
            <div className="mt-4 pt-3 border-t border-border/60 flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
              <span>
                Exclude:{" "}
                {isExcludeListMissing ? (
                  <strong className="text-destructive">Deleted list: fix in Step 2</strong>
                ) : isExcludeSameAsLead ? (
                  <strong className="text-destructive">Matches target list</strong>
                ) : (
                  <strong className="text-foreground">{excludeList ? excludeList.name : "None"}</strong>
                )}
              </span>
              <span>·</span>
              <span>
                Stop on reply:{" "}
                <strong className={stopOnReplyValid ? "text-foreground" : "text-destructive"}>
                  {state.stopOnReply !== false ? "On" : stopOnReplyValid ? "Handled in sequence" : "Off (fix in Step 2)"}
                </strong>
              </span>
            </div>
          </div>

          {/* Step 3: Senders */}
          <div className={cn(
            "bg-card border rounded-xl p-5 flex flex-col justify-between",
            selectedSenders.length === 0 ? "border-destructive/50 ring-1 ring-destructive/20" : "border-border"
          )}>
            <div>
              <div className="flex items-center justify-between mb-2.5">
                <span className="text-xs font-semibold text-muted-foreground flex items-center gap-1.5">
                  <Linkedin size={13} className="text-primary" /> Step 3 · Senders
                </span>
                {onJumpToStep && (
                  <button
                    type="button"
                    onClick={() => onJumpToStep(2)}
                    className="text-xs font-medium text-primary hover:underline cursor-pointer"
                  >
                    Manage &rarr;
                  </button>
                )}
              </div>
              <h4 className="text-sm font-semibold text-foreground mb-1">
                {selectedSenders.length > 0
                  ? `${selectedSenders.length} connected ${selectedSenders.length === 1 ? "account" : "accounts"}`
                  : "No connected senders"}
              </h4>
              <p className="text-xs text-muted-foreground leading-relaxed">
                {selectedSenders.length > 0
                  ? selectedSenders.map(s => s.name).join(", ")
                  : "Select at least 1 connected LinkedIn account in Step 3."}
              </p>
            </div>
            <div className="mt-4 pt-3 border-t border-border/60 text-xs text-muted-foreground">
              Daily capacity: <strong className="text-foreground">{totalDailyConn} connections / {totalDailyMsg} messages</strong>
            </div>
          </div>

          {/* Step 4: Schedule */}
          <div className="bg-card border border-border rounded-xl p-5 flex flex-col justify-between">
            <div>
              <div className="flex items-center justify-between mb-2.5">
                <span className="text-xs font-semibold text-muted-foreground flex items-center gap-1.5">
                  <Clock size={13} className="text-primary" /> Step 4 · Schedule
                </span>
                {onJumpToStep && (
                  <button
                    type="button"
                    onClick={() => onJumpToStep(3)}
                    className="text-xs font-medium text-primary hover:underline cursor-pointer"
                  >
                    Edit &rarr;
                  </button>
                )}
              </div>
              <h4 className="text-sm font-semibold text-foreground mb-1">
                {hoursLabel}
                {state.scheduling_mode === "ai_sto" ? " · Smart Send-Time" : state.scheduling_mode === "lead_local_time" ? " · Contact's Local Time" : ""}
              </h4>
              <p className="text-xs text-muted-foreground leading-relaxed">
                {state.scheduling_mode === "ai_sto"
                  ? `Fallback timezone: ${state.timezone || "UTC"} · ${state.schedule?.weekend_sending ? "Mon–Sun" : "Mon–Fri"}`
                  : `${state.timezone || "Auto-detected timezone"} · ${state.schedule?.weekend_sending ? "Mon–Sun" : "Mon–Fri"}`}
              </p>
            </div>
            <div className="mt-4 pt-3 border-t border-border/60 flex items-center gap-2 text-xs text-muted-foreground">
              <span className={cn("w-2 h-2 rounded-full shrink-0", scheduleValid ? "bg-emerald-500" : "bg-destructive")} />
              <span>{scheduleValid ? "Active hours valid" : "Invalid sending window: fix in Step 4"}</span>
            </div>
          </div>
        </div>

        {/* Campaign Name Card */}
        <div className="bg-card border border-border rounded-xl p-5 flex flex-col sm:flex-row items-center justify-between gap-4">
          <div className="space-y-1 w-full sm:w-auto">
            <label className="text-xs font-semibold text-foreground">Campaign Name</label>
            <input
              value={state.campaignName || ""}
              onChange={e => onChange("campaignName", e.target.value)}
              placeholder="e.g. Q4 Founders Outreach"
              className="w-full sm:w-80 rounded-lg bg-background border border-border px-3.5 py-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-primary/30"
            />
          </div>
          <p className="text-xs text-muted-foreground sm:text-right max-w-xs leading-relaxed">
            Shown in your Campaigns list and analytics.
          </p>
        </div>
      </div>
    </div>
  )
}

class CampaignErrorBoundary extends React.Component<{children: React.ReactNode}, {hasError: boolean}> {
  constructor(props: {children: React.ReactNode}) {
    super(props);
    this.state = { hasError: false };
  }
  static getDerivedStateFromError() {
    return { hasError: true };
  }
  componentDidCatch(error: any, errorInfo: any) {
    console.error("Campaign load error:", error, errorInfo);
  }
  render() {
    if (this.state.hasError) {
      return (
        <div className="h-[100dvh] bg-background text-foreground flex flex-col items-center justify-center">
          <div className="bg-destructive/10 border border-destructive/50 p-8 rounded-xl text-center max-w-md">
            <h2 className="text-xl font-bold text-destructive mb-2">Something went wrong</h2>
            <p className="text-sm text-destructive mb-6">Something went wrong loading this campaign. Click here to go back.</p>
            {/* Kept as window.location.href because CampaignErrorBoundary is a class component without hook access */}
            <button type="button" onClick={() => window.location.href = '/elein/campaigns'} className="px-6 py-2 bg-destructive hover:bg-destructive/90 text-white rounded-lg font-medium transition-colors">
              Go Back
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

function EleInCreateCampaignInner() {
  const navigate = useNavigate()
  const location = useLocation()
  const { id: routeId } = useParams<{ id?: string }>()
  const [showErrors, setShowErrors] = useState(false)
  const step = useHRTreeStore(s => s.campaignStep);
  const setStep = useHRTreeStore(s => s.setCampaignStep);
  const state = useHRTreeStore(s => s.formState);
  const setFormState = useHRTreeStore(s => s.setFormState);

  const setState = (updater: any) => {
    useHRTreeStore.setState((state) => ({
      formState: typeof updater === 'function' ? updater(state.formState) : { ...state.formState, ...updater }
    }));
  };

  const [draftErrors, setDraftErrors] = useState<string[]>([])
  const [activationErrors, setActivationErrors] = useState<string[]>([])

  useEffect(() => {
    if (activationErrors.length === 0) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setActivationErrors([]);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [activationErrors.length]);

  const canUndo = useHRTreeStore(s => s.history.length > 0)
  const canRedo = useHRTreeStore(s => s.future.length > 0)
  const [showBrowser, setShowBrowser] = useState(false)
  const [isSaving, setIsSaving] = useState(false)
  const [showUpgradeModal, setShowUpgradeModal] = useState(false)
  const [showPreflightModal, setShowPreflightModal] = useState(false)
  const [showUnsavedModal, setShowUnsavedModal] = useState(false)
  const [isSequenceChooserActive, setIsSequenceChooserActive] = useState(false)
  const [crossTabDraftAlert, setCrossTabDraftAlert] = useState<{ timestamp: number } | null>(null)

  const activeWsId = getActiveWorkspaceId()
  const currentEditId = new URLSearchParams(location.search).get("edit") || routeId || state.campaignId
  const targetDraftKey = getCampaignDraftKey(activeWsId, currentEditId)

  // Layer 2 Paranoia: Cross-tab draft sync and overwrite guard scoped to specific campaign
  useEffect(() => {
    const handleStorage = (e: StorageEvent) => {
      if (e.key === targetDraftKey && e.newValue) {
        try {
          const parsed = JSON.parse(e.newValue)
          if (parsed && typeof parsed.timestamp === "number") {
            setCrossTabDraftAlert({ timestamp: parsed.timestamp })
          }
        } catch {}
      }
    }
    window.addEventListener("storage", handleStorage)
    return () => window.removeEventListener("storage", handleStorage)
  }, [targetDraftKey])

  const [maxStepReached, setMaxStepReached] = useState(step)
  useEffect(() => {
    setMaxStepReached(prev => Math.max(prev, step))
  }, [step])

  useEffect(() => {
    setMaxStepReached(step)
  }, [routeId, currentEditId])

  const { data: allLists } = useSWR<any[]>("/api/elein/leads/lists?limit=200", fetcher)
  const { data: allAccounts } = useSWR<any[]>("/api/elein/accounts", fetcher)
  const listsLoadedMain = Array.isArray(allLists)
  const accountsLoadedMain = Array.isArray(allAccounts)
  const listPageTruncatedMain = listsLoadedMain && allLists.length >= 200
  const selectedListInfo = (allLists || []).find((l: any) => l.id === state.leadListId)
  const isExcludeListMissingMain = Boolean(
    listsLoadedMain && !listPageTruncatedMain && state.excludeListId && !allLists.some((l: any) => l.id === state.excludeListId)
  )
  const usableSelectedSenders = accountsLoadedMain
    ? allAccounts.filter((a: any) => (state.senderIds || []).includes(a.id) && describeAccountAvailability(a).usable)
    : []
  const rootNodes = useHRTreeStore(s => s.rootNodes)
  const sequenceHasNodes = (rootNodes || []).length > 0
  const sequenceHasTouchpoint = countOutreachTouchpoints(rootNodes || []) > 0
  const stopOnReplyValidMain = Boolean((state.stopOnReply ?? true) || sequenceHasIfRepliedNode(rootNodes || []))
  const audienceReady = Boolean(
    listsLoadedMain &&
    state.leadListId &&
    ((selectedListInfo && describeLeadListCount(selectedListInfo.row_count).usable) || (listPageTruncatedMain && !selectedListInfo)) &&
    !isExcludeListMissingMain &&
    (!state.excludeListId || state.excludeListId !== state.leadListId)
  )
  const sendersReady = accountsLoadedMain && usableSelectedSenders.length > 0
  const scheduleValid = isScheduleWindowValid(state.schedule)
  const treeErrCount = Object.values(validateTree(rootNodes || []).errors).reduce((acc, arr) => acc + arr.length, 0)
  const isPreflightClear = sequenceHasNodes && sequenceHasTouchpoint && stopOnReplyValidMain && audienceReady && sendersReady && treeErrCount === 0 && scheduleValid

  // Paranoia Layer 2 (UI-16): Guarded step navigation validating prerequisites
  const validateStepPrerequisites = (targetStep: number): { allowed: boolean; maxAllowedStep: number; reason?: string } => {
    if (targetStep <= 0) return { allowed: true, maxAllowedStep: 0 }

    // Prerequisite for Step 1+: Sequence must have at least one valid node
    const currentRootNodes = useHRTreeStore.getState().rootNodes
    if (!currentRootNodes || currentRootNodes.length === 0) {
      return { allowed: false, maxAllowedStep: 0, reason: "Please configure at least one outreach node in your sequence canvas." }
    }
    const { errors } = validateTree(currentRootNodes)
    const errEntries = Object.entries(errors).filter(([_, errList]) => errList.length > 0)
    if (errEntries.length > 0) {
      const [firstErrNodeId, firstErrMsgs] = errEntries[0]
      useHRTreeStore.getState().selectNode(firstErrNodeId)
      return {
        allowed: false,
        maxAllowedStep: 0,
        reason: firstErrMsgs[0] || "Please finish configuring the highlighted step."
      }
    }

    if (targetStep === 1) return { allowed: true, maxAllowedStep: 1 }

    // Prerequisite for Step 2+: Campaign name and lead list must be configured with > 0 leads
    const form = useHRTreeStore.getState().formState
    if (!form.campaignName || !form.campaignName.trim() || !form.leadListId) {
      return { allowed: false, maxAllowedStep: 1, reason: "Please enter a campaign name and select a lead list." }
    }
    const currentList = (allLists || []).find((l: any) => l.id === form.leadListId)
    if (listsLoadedMain && !listPageTruncatedMain && !currentList) {
      return { allowed: false, maxAllowedStep: 1, reason: "The previously selected lead list was deleted. Please choose another list." }
    }
    if (currentList) {
      const listInfo = describeLeadListCount(currentList.row_count)
      if (!listInfo.usable) {
        return { allowed: false, maxAllowedStep: 1, reason: listInfo.reason || "Please choose a lead list with at least 1 contact." }
      }
    }
    if (form.excludeListId && form.excludeListId === form.leadListId) {
      return { allowed: false, maxAllowedStep: 1, reason: "Your exclude list cannot be the same as your audience list." }
    }
    if (listsLoadedMain && !listPageTruncatedMain && form.excludeListId && !allLists.some((l: any) => l.id === form.excludeListId)) {
      return { allowed: false, maxAllowedStep: 1, reason: "Your previously selected exclude list was deleted. Remove it or choose another exclude list before continuing." }
    }
    if (!(form.stopOnReply ?? true) && !sequenceHasIfRepliedNode(currentRootNodes)) {
      return { allowed: false, maxAllowedStep: 1, reason: "Turn on 'Stop when someone replies' or add an 'If Replied' step to your sequence." }
    }

    if (targetStep === 2) return { allowed: true, maxAllowedStep: 2 }

    // Prerequisite for Step 3+: At least one usable sender must be assigned
    if (!form.senderIds || form.senderIds.length === 0) {
      return { allowed: false, maxAllowedStep: 2, reason: "Please select at least one connected LinkedIn account." }
    }
    if (Array.isArray(allAccounts)) {
      const hasUsable = allAccounts.some((a: any) => form.senderIds.includes(a.id) && describeAccountAvailability(a).usable)
      if (!hasUsable) {
        return { allowed: false, maxAllowedStep: 2, reason: "Your selected LinkedIn account is disconnected or needs attention. Select a connected account." }
      }
    }

    if (targetStep === 3) return { allowed: true, maxAllowedStep: 3 }

    // Prerequisite for Step 4 (Preview/Launch): Sending window must have a valid whole-hour range
    const startTime = form.schedule?.startTime || "09:00"
    const endTime = form.schedule?.endTime || "17:00"
    if (!isScheduleWindowValid(form.schedule)) {
      return {
        allowed: false,
        maxAllowedStep: 3,
        reason: `Sending window is invalid: start hour (${startTime}) must be earlier than end hour (${endTime}).`
      }
    }

    return { allowed: true, maxAllowedStep: 4 }
  }

  const navigateToStep = (targetStep: number) => {
    const check = validateStepPrerequisites(targetStep)
    if (!check.allowed && targetStep > check.maxAllowedStep) {
      toast.error("Prerequisites Incomplete", { description: check.reason })
      setStep(check.maxAllowedStep)
      return
    }
    setStep(targetStep)
    try {
      const nextParams = new URLSearchParams(window.location.search)
      nextParams.set("step", String(targetStep))
      const qs = nextParams.toString()
      window.history.replaceState(null, "", qs ? `${window.location.pathname}?${qs}` : window.location.pathname)
    } catch {}
  }

  // ─── Route params & Edit / Load state ──────────────────────────────────────
  const initialParams = new URLSearchParams(location.search)
  const initialEditId = initialParams.get("edit") || routeId

  const [isLoadingCampaign, setIsLoadingCampaign] = useState<boolean>(Boolean(initialEditId))
  const isLoadingCampaignRef = React.useRef<boolean>(Boolean(initialEditId))
  const isSavingRef = React.useRef<boolean>(false)
  const isRestoringRef = React.useRef<boolean>(true)
  const isHydratedRef = React.useRef<boolean>(false)
  const hasDirtyEditsRef = React.useRef<boolean>(false)
  const lastSavedSnapshotRef = React.useRef<string | null>(null)

  const getEditableCampaignSnapshot = (storeState: ReturnType<typeof useHRTreeStore.getState>) => {
    try {
      const f = storeState.formState || {}
      return JSON.stringify({
        rootNodes: storeState.rootNodes || [],
        stickyNotes: storeState.stickyNotes || [],
        campaignName: String(f.campaignName || ""),
        leadListId: String(f.leadListId || ""),
        excludeListId: String(f.excludeListId || ""),
        senderIds: Array.isArray(f.senderIds) ? f.senderIds : [],
        limit: f.limit ?? 50,
        schedule: f.schedule || {},
        scheduling_mode: f.scheduling_mode || "campaign_timezone",
        stopOnReply: f.stopOnReply ?? true,
        timezone: String(f.timezone || ""),
      })
    } catch {
      return ""
    }
  }
  const idempotencyKeyRef = React.useRef<string>(
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `idemp_${Date.now()}_${Math.random().toString(36).slice(2)}`
  )

  // Layer 0, 1 & 2 Paranoia: Preserve original campaign state, nodes, edges and mutation handling
  const [originalCampaign, setOriginalCampaign] = useState<any>(null)
  const originalCampaignRef = React.useRef<any>(null)
  const originalNodesRef = React.useRef<any[]>([])
  const originalEdgesRef = React.useRef<any[]>([])
  const savedCampaignIdRef = React.useRef<string | null>(initialEditId || null)
  const hasPushedGuardRef = React.useRef<boolean>(false)
  const [mutationWarning, setMutationWarning] = useState<{
    isOpen: boolean
    deletedNodeIds: string[]
    typeMutatedNodes: Array<{ nodeId: string; oldType: string; newType: string }>
    onConfirm: () => void
  }>({
    isOpen: false,
    deletedNodeIds: [],
    typeMutatedNodes: [],
    onConfirm: () => {}
  })

  const markHydrationComplete = (captureSavedBaseline: boolean = false) => {
    setTimeout(() => {
      if (captureSavedBaseline) {
        lastSavedSnapshotRef.current = getEditableCampaignSnapshot(useHRTreeStore.getState())
        hasDirtyEditsRef.current = false
      }
      isRestoringRef.current = false
      isHydratedRef.current = true
    }, 100)
  }

  useEffect(() => {
    isLoadingCampaignRef.current = isLoadingCampaign
  }, [isLoadingCampaign])

  // R5 (UI-02): Scoped autosave subscription - active ONLY while EleInCreateCampaign is mounted and hydrated
  useEffect(() => {
    const unsubscribe = useHRTreeStore.subscribe((storeState) => {
      // Paranoia Layer 1 & 2: Do not overwrite draft if unhydrated, restoring, saving/launching, or campaign is loading
      if (!isHydratedRef.current || isRestoringRef.current || isSavingRef.current || isLoadingCampaignRef.current) return
      const snap = getEditableCampaignSnapshot(storeState)
      if (lastSavedSnapshotRef.current !== null && snap === lastSavedSnapshotRef.current) {
        hasDirtyEditsRef.current = false
        return
      }
      hasDirtyEditsRef.current = true
      saveDraftToLocalStorage(storeState, state.campaignId || currentEditId, activeWsId)
    })

    return () => {
      unsubscribe()
    }
  }, [state.campaignId, currentEditId, activeWsId])

  // Paranoia Layer 2 (UI-12): Prevent accidental loss of unsaved canvas edits on browser close / reload / tab switch
  useEffect(() => {
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      const state = useHRTreeStore.getState()
      const hasUnsavedWork = (state.rootNodes && state.rootNodes.length > 0) || (state.stickyNotes && state.stickyNotes.length > 0) || Boolean(state.formState.campaignName?.trim())
      if (hasUnsavedWork && !isSavingRef.current) {
        e.preventDefault()
        e.returnValue = ""
      }
    }
    window.addEventListener("beforeunload", handleBeforeUnload)
    return () => window.removeEventListener("beforeunload", handleBeforeUnload)
  }, [])

  // Paranoia Layer 1 & 2 (FLAW-FE-14): Only push browser history guard once unsaved work actually exists
  const stickyNotesForGuard = useHRTreeStore(s => s.stickyNotes)
  const hasUnsavedWorkNow =
    (rootNodes && rootNodes.length > 0) ||
    (stickyNotesForGuard && stickyNotesForGuard.length > 0) ||
    Boolean(state.campaignName?.trim())

  useEffect(() => {
    if (hasUnsavedWorkNow && !hasPushedGuardRef.current && !isSavingRef.current) {
      window.history.pushState({ eleinGuard: true }, "", window.location.href)
      hasPushedGuardRef.current = true
    }
  }, [hasUnsavedWorkNow])

  useEffect(() => {
    const handlePopState = () => {
      const storeState = useHRTreeStore.getState()
      const hasUnsavedWork =
        (storeState.rootNodes && storeState.rootNodes.length > 0) ||
        (storeState.stickyNotes && storeState.stickyNotes.length > 0) ||
        Boolean(storeState.formState.campaignName?.trim())
      if (hasUnsavedWork && !isSavingRef.current) {
        // Reinstate location to stay on current wizard view and present the confirmation dialog
        window.history.pushState({ eleinGuard: true }, "", window.location.href)
        hasPushedGuardRef.current = true
        setShowUnsavedModal(true)
      }
    }

    window.addEventListener("popstate", handlePopState)
    return () => window.removeEventListener("popstate", handlePopState)
  }, [])

  const skipNextResetRef = useRef(false)

  // On mount or route change: if ?resume=true, restore from localStorage. If edit mode, load from API
  useEffect(() => {
    if (skipNextResetRef.current) {
      skipNextResetRef.current = false
      return
    }
    const params = new URLSearchParams(location.search)
    const currentEditId = params.get("edit") || routeId
    const startId = params.get("start")
    const stepParam = params.get("step")
    const parsedStepParam = stepParam !== null ? parseInt(stepParam, 10) : NaN
    const hasValidStepParam = Number.isInteger(parsedStepParam) && parsedStepParam >= 0 && parsedStepParam <= 4

    const applyDraftOverlay = (draft: any) => {
      const loadedNodes = (draft.nodes && draft.nodes.length > 0)
        ? dagToTree(draft.nodes, draft.edges || [], {
            onCycleDetected: () => {
              toast.warning("Sequence Loop Resolved", { description: "A loop in the draft sequence was automatically resolved." })
            }
          })
        : []
      if (loadedNodes.length > 0 || (draft.stickyNotes && draft.stickyNotes.length > 0)) {
        useHRTreeStore.getState().loadTree(loadedNodes, draft.stickyNotes || [])
      }
      if (draft.formState) {
        useHRTreeStore.getState().setFormState(draft.formState)
      }
      if (typeof draft.step === "number") {
        const clampedStep = Math.max(0, Math.min(4, draft.step))
        setStep(clampedStep)
        setMaxStepReached(clampedStep)
      }
    }

    if (params.get("blank") === "true") {
      setIsLoadingCampaign(false)
      isLoadingCampaignRef.current = false
      savedCampaignIdRef.current = null
      originalNodesRef.current = []
      originalEdgesRef.current = []
      useHRTreeStore.getState().reset()
      setFormState({
        campaignName: '',
        senders: [],
        senderIds: [],
        leads: [],
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
        schedule: {},
        limit: 50,
        provider: 'any',
        leadListId: '',
        excludeListId: ''
      })
      setStep(0)
      setMaxStepReached(0)
      removeStoredDraft(activeWsId, currentEditId)
      markHydrationComplete()
      stripSearchParams(["blank"])
      return
    }
    
    if (startId) {
      setIsLoadingCampaign(false)
      isLoadingCampaignRef.current = false
      const localTemplates = [...HR_TEMPLATES, ...useTemplatesStore.getState().customTemplates]
      const applyStartTemplate = (tpl: EITemplate | undefined) => {
        if (tpl && Array.isArray(tpl.nodes) && tpl.nodes.length > 0) {
          useHRTreeStore.getState().reset()
          useHRTreeStore.getState().loadTree(dagToTree(tpl.nodes, tpl.edges || [], {
            onCycleDetected: () => {
              toast.warning("Sequence Loop Resolved", { description: "A loop in the template was automatically resolved to prevent canvas corruption." })
            }
          }), [])
          setState((prev: any) => ({ ...prev, campaignName: tpl.name }))
        }
        markHydrationComplete()
        skipNextResetRef.current = true
        stripSearchParams(["start"])
      }
      const localMatch = localTemplates.find(t => t.id === startId)
      if (localMatch) {
        applyStartTemplate(localMatch)
        return
      }
      Promise.all([
        fetchWithAuth("/api/assets/templates/mine").then(r => (r.ok ? r.json() : [])).catch(() => []),
        fetchWithAuth("/api/assets/templates/community").then(r => (r.ok ? r.json() : [])).catch(() => []),
      ]).then(([mine, community]) => {
        const combined = [...(Array.isArray(mine) ? mine : []), ...(Array.isArray(community) ? community : [])]
        const found = combined.find((c: any) => c.id === startId)
        if (found) {
          applyStartTemplate({
            id: found.id,
            name: found.name || "Template",
            description: found.description || "",
            connectionRate: found.connection_rate ?? 0,
            replyRate: found.reply_rate ?? 0,
            uses: found.downloads ?? 0,
            difficulty: (found.difficulty as any) || "intermediate",
            tags: Array.isArray(found.tags) ? found.tags : [],
            nodes: found.nodes_json || found.nodes || [],
            edges: found.edges_json || found.edges || [],
          })
        } else {
          markHydrationComplete()
        }
      })
      return
    }
    
    if (currentEditId) {
      // Edit mode: ALWAYS fetch authoritative campaign state from API first
      setIsLoadingCampaign(true)
      isLoadingCampaignRef.current = true
      savedCampaignIdRef.current = currentEditId
      setState((prev: any) => ({ ...prev, campaignId: currentEditId }))
      fetchWithAuth(`/api/elein/campaigns/${currentEditId}/detail`)
        .then(res => {
          if (!res.ok) {
            throw new Error(res.status === 404 ? "Not found" : "API error")
          }
          return res.json()
        })
        .then(data => {
          if (!data || !data.id) {
            toast.error("Campaign not found. It may have been deleted.")
            setIsLoadingCampaign(false)
            isLoadingCampaignRef.current = false
            markHydrationComplete()
            navigate("/elein/campaigns")
            return
          }

          const rawNodes = data.nodes || data.nodes_json || []
          const nodes = typeof rawNodes === "string" ? JSON.parse(rawNodes) : rawNodes
          const rawEdges = data.edges || data.edges_json || []
          const edges = typeof rawEdges === "string" ? JSON.parse(rawEdges) : rawEdges
          const rawSenders = data.sender_account_ids || data.sender_account_ids_json || []
          const senderIds = typeof rawSenders === "string" ? JSON.parse(rawSenders) : rawSenders
          const stickyNotes = data.metadata?.sticky_notes || data.sticky_notes || []

          const parsedTree = (Array.isArray(nodes) && nodes.length > 0)
            ? dagToTree(nodes, Array.isArray(edges) ? edges : [], {
                onCycleDetected: () => {
                  toast.warning("Sequence Loop Resolved", { description: "A loop in the campaign sequence was automatically resolved." })
                }
              })
            : []
          useHRTreeStore.getState().loadTree(parsedTree, Array.isArray(stickyNotes) ? stickyNotes : [])

          const normalizedStatus = normalizeCampaignStatus(data.status);
          originalCampaignRef.current = data;
          originalNodesRef.current = Array.isArray(nodes) ? nodes : [];
          originalEdgesRef.current = Array.isArray(edges) ? edges : [];
          savedCampaignIdRef.current = currentEditId;
          setOriginalCampaign(data);

          setState((prev: any) => ({
            ...prev,
            campaignId: currentEditId,
            campaignName: data.name || "Untitled Campaign",
            campaignStatus: normalizedStatus,
            originalStatus: normalizedStatus,
            originalCampaign: data,
            senderIds: Array.isArray(senderIds) ? senderIds : [],
            timezone: data.metadata?.timezone || data.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
            scheduling_mode: data.metadata?.scheduling_mode || (data.metadata?.ai_sto_enabled ? "ai_sto" : "campaign_timezone"),
            leadListId: data.lead_list_id || data.metadata?.lead_list_id || "",
            excludeListId: data.exclude_list_id || data.metadata?.exclude_list_id || "",
            excludeOtherCampaigns: Boolean(data.metadata?.exclude_other_campaigns),
            excludeOtherSenders: Boolean(data.metadata?.exclude_other_senders),
            excludeSameSender: Boolean(data.metadata?.exclude_same_sender),
            searchUrl: data.sales_nav_url || data.metadata?.sales_nav_url || "",
            limit: data.metadata?.limit ?? data.limit ?? 50,
            schedule: (() => {
              const rawSched = data.metadata?.schedule || data.schedule || {};
              const hStart = typeof rawSched.start_hour === "number" ? rawSched.start_hour : parseHourFromTime(rawSched.startTime, 9);
              const hEnd = typeof rawSched.end_hour === "number" ? rawSched.end_hour : parseHourFromTime(rawSched.endTime, 17);
              return {
                ...rawSched,
                start_hour: hStart,
                end_hour: hEnd,
                startTime: rawSched.startTime || `${String(hStart).padStart(2, "0")}:00`,
                endTime: rawSched.endTime || `${String(hEnd).padStart(2, "0")}:00`,
                weekend_sending: Boolean(rawSched.weekend_sending ?? rawSched.weekend_sending_enabled ?? data.metadata?.weekend_sending_enabled),
              };
            })(),
            stopOnReply: data.metadata?.stop_on_reply ?? true,
            campaignVersion: data.version,
            campaignUpdatedAt: data.updated_at
          }))

          const targetInitialStep = hasValidStepParam ? parsedStepParam : 0
          setStep(targetInitialStep)
          setMaxStepReached(targetInitialStep)

          // Overlay local autosave draft AFTER server concurrency metadata is hydrated when ?resume=true
          if (params.get("resume") === "true") {
            const editDraft = getStoredDraft(activeWsId, currentEditId)
            if (editDraft) {
              try {
                applyDraftOverlay(editDraft)
                // Re-anchor authoritative server identifiers & concurrency tokens so updates don't regress
                setState((prev: any) => ({
                  ...prev,
                  campaignId: currentEditId,
                  campaignStatus: normalizedStatus,
                  originalStatus: normalizedStatus,
                  originalCampaign: data,
                  campaignVersion: data.version,
                  campaignUpdatedAt: data.updated_at,
                }))
                if (hasValidStepParam) {
                  setStep(parsedStepParam)
                  setMaxStepReached(parsedStepParam)
                }
              } catch (e) {
                console.error("Failed to overlay edit draft:", e)
              }
            }
          }

          setIsLoadingCampaign(false)
          isLoadingCampaignRef.current = false
          markHydrationComplete(true)
        })
        .catch(err => {
          console.error("Failed to load campaign:", err)
          toast.error("Campaign not found. It may have been deleted.")
          setIsLoadingCampaign(false)
          isLoadingCampaignRef.current = false
          markHydrationComplete(true)
          navigate("/elein/campaigns")
        })
      return
    }

    setIsLoadingCampaign(false)
    isLoadingCampaignRef.current = false

    if (params.get("resume") !== "true") {
      // Clear leftover edit/builder state when opening /elein/campaigns/new directly (e.g. via Command Palette)
      savedCampaignIdRef.current = null
      originalCampaignRef.current = null
      originalNodesRef.current = []
      originalEdgesRef.current = []
      setOriginalCampaign(null)
      useHRTreeStore.getState().reset()
      setFormState({
        campaignId: undefined,
        campaignName: "",
        senders: [],
        senderIds: [],
        leads: [],
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
        schedule: {},
        limit: 50,
        provider: "any",
        leadListId: "",
        excludeListId: "",
      })
      setMaxStepReached(0)
      if (hasValidStepParam) {
        navigateToStep(parsedStepParam)
      }
      markHydrationComplete()
      return
    }
    
    // LAYER 0 + LAYER 2 Paranoia: Scoped Draft Restore with Workspace Isolation
    const draft = getStoredDraft(activeWsId, currentEditId)
    if (draft) {
      try {
        applyDraftOverlay(draft)
        if (typeof draft.step !== "number") {
          setStep(0)
        }
      } catch (e) {
        console.error("Failed to parse or restore draft:", e)
        setStep(0)
      } finally {
        markHydrationComplete()
      }
    } else {
      setStep(0)
      markHydrationComplete()
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.search, routeId])
  
  const rollbackDraftEnrollment = async (targetCampaignId: string, leadIds?: string[]) => {
    try {
      await fetchWithAuth(`/api/elein/campaigns/${targetCampaignId}/rollback_draft_enrollment`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ lead_ids: leadIds && leadIds.length > 0 ? leadIds : undefined }),
      });
    } catch (rbErr) {
      console.warn("Draft enrollment rollback failed after activation error:", rbErr);
    }
  };

  const enrollAudienceForCampaign = async (
    targetCampaignId: string,
    leadListId: string,
    formSnapshot?: {
      excludeListId?: string;
      excludeOtherCampaigns?: boolean;
      excludeOtherSenders?: boolean;
      excludeSameSender?: boolean;
    }
  ): Promise<{ ok: boolean; errorMsg?: string; enrolledLeadIds?: string[] }> => {
    const snap = formSnapshot || useHRTreeStore.getState().formState;
    try {
      const enrollRes = await fetchWithAuth(`/api/elein/campaigns/${targetCampaignId}/enroll_list`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          list_id: leadListId,
          exclude_list_id: snap.excludeListId || null,
          excludeListId: snap.excludeListId || null,
          excludeOtherCampaigns: Boolean(snap.excludeOtherCampaigns),
          excludeOtherSenders: Boolean(snap.excludeOtherSenders),
          excludeSameSender: Boolean(snap.excludeSameSender),
        }),
      });
      if (!enrollRes.ok) {
        const errJson = await enrollRes.json().catch(() => ({}));
        const msg = errJson?.error?.message || errJson?.detail || errJson?.error || errJson?.message || "Enrollment rejected by server";
        return { ok: false, errorMsg: msg };
      }
      const enrollData = await enrollRes.json().catch(() => ({}));
      const enrolledCount = enrollData.enrolled ?? 0;
      const enrolledLeadIds: string[] = Array.isArray(enrollData.enrolled_lead_ids)
        ? enrollData.enrolled_lead_ids.map((x: unknown) => String(x)).filter(Boolean)
        : [];
      const skippedCount = enrollData.skipped ?? 0;
      const collisionCount = enrollData.collisions ?? 0;
      if (skippedCount > 0 || collisionCount > 0) {
        toast.info(
          `Enrolled ${enrolledCount} leads (${skippedCount + collisionCount} skipped: ${collisionCount} active elsewhere, ${skippedCount} on DNC/suppressed).`,
          { duration: 6000 }
        );
      }
      return { ok: true, enrolledLeadIds };
    } catch (enrollErr: any) {
      return { ok: false, errorMsg: enrollErr?.message || "Network error during enrollment" };
    }
  };

  const handleSaveDraft = async (
    targetStatus?: string,
    exitAfter = false,
    options?: {
      isExplicitDraft?: boolean;
      allowActiveGraphMutation?: boolean;
      rethrowOnError?: boolean;
    }
  ) => {
    if (isSavingRef.current) return;

    const effectiveCampaignId = state.campaignId || savedCampaignIdRef.current || undefined;
    const isEditMode = Boolean(effectiveCampaignId);

    // Layer 1 Environmental Guard: Block saving during in-flight hydration
    if (Boolean(initialEditId || effectiveCampaignId) && (!isHydratedRef.current || isLoadingCampaignRef.current)) {
      toast.info("Campaign data is still loading. Please wait a moment before saving.");
      return;
    }

    isSavingRef.current = true;
    setIsSaving(true);
    // Paranoia Layer 1 (FLAW-FE-08): Regenerate idempotency key per distinct save operation
    idempotencyKeyRef.current = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `idemp_${Date.now()}_${Math.random().toString(36).slice(2)}`;
    const { rootNodes, stickyNotes } = useHRTreeStore.getState();
    const campaignName = state.campaignName?.trim() || "Untitled Campaign";

    const { errors: treeErrs } = validateTree(rootNodes);
    const criticalErrors = Object.values(treeErrs).flat();

    const hasIfRepliedNode = rootNodes.some(function search(node: any): boolean {
      if (node.type.startsWith("if_replied")) return true;
      for (const branch of Object.values(node.children || {})) {
        if ((branch as any[]).some(search)) return true;
      }
      return false;
    });

    if (!(state.stopOnReply ?? true) && !hasIfRepliedNode) {
      criticalErrors.push("Safety Violation: 'Stop campaign on reply' is DISABLED, but you have no 'If Replied' nodes in your sequence. You must either handle replies in the sequence or re-enable the safety switch.");
    }

    // Layer 0 & Layer 1: Resolve Status with Status Preservation Engine
    const rawOrigStatus = originalCampaignRef.current?.status 
      ?? originalCampaign?.status 
      ?? state.campaignStatus 
      ?? state.originalStatus;

    const resolvedStatus = resolveCampaignSaveStatus({
      isEditMode,
      requestedStatus: targetStatus,
      originalStatus: rawOrigStatus,
      isExplicitDraft: options?.isExplicitDraft
    });

    const normalizedOrig = typeof rawOrigStatus === "string" && rawOrigStatus.trim()
      ? normalizeCampaignStatus(rawOrigStatus)
      : null;

    // Is this an already-active campaign being updated?
    const isExistingActive = isEditMode && (normalizedOrig === "ACTIVE" || (!normalizedOrig && resolvedStatus === "ACTIVE"));
    // Is this a newly launching campaign (creating new as ACTIVE, or promoting an existing draft to ACTIVE)?
    const isActivating = resolvedStatus === "ACTIVE" && (!isEditMode || normalizedOrig === "DRAFT");

    if (resolvedStatus === "DRAFT" && criticalErrors.length > 0) {
      setDraftErrors(criticalErrors);
    } else {
      setDraftErrors([]);
    }

    if (resolvedStatus === "ACTIVE") {
      if (rootNodes.length === 0) {
        toast.error("Cannot launch: Your sequence is empty.");
        isSavingRef.current = false;
        setIsSaving(false);
        throw new Error("Cannot launch: Your sequence is empty.");
      }
      
      const allErrors = [...criticalErrors];
      if (!state.senderIds || state.senderIds.length === 0) {
        allErrors.push("You must select at least one connected LinkedIn account.");
      } else if (Array.isArray(allAccounts)) {
        const hasUsable = allAccounts.some((a: any) => state.senderIds.includes(a.id) && describeAccountAvailability(a).usable);
        if (!hasUsable) {
          allErrors.push("Your selected LinkedIn account is disconnected or needs attention. Reconnect it or choose another account.");
        }
      }

      // Paranoia Layer 1 & 2: Audience verification required when newly launching/activating
      if (isActivating) {
        if (!state.leadListId) {
          allErrors.push("You must select a lead list to enroll.");
        } else {
          const selectedList = (allLists || []).find((l: any) => l.id === state.leadListId);
          if (listsLoadedMain && !listPageTruncatedMain && !selectedList) {
            allErrors.push("The selected lead list was deleted. Please choose another lead list before launching.");
          } else if (selectedList) {
            const listInfo = describeLeadListCount(selectedList.row_count);
            if (!listInfo.usable) {
              allErrors.push(listInfo.reason || "The selected audience list has no usable contacts.");
            }
          }
          if (state.excludeListId && state.excludeListId === state.leadListId) {
            allErrors.push("Your exclude list cannot be the same as your target lead list.");
          }
          if (isExcludeListMissingMain) {
            allErrors.push("Your previously selected exclude list was deleted. Remove it or pick another exclude list before launching.");
          }
        }
      }

      if (allErrors.length > 0) {
        setActivationErrors(allErrors);
        setShowPreflightModal(false);
        isSavingRef.current = false;
        setIsSaving(false);
        const blockerMsg = allErrors[0] || "Campaign configuration has validation errors.";
        toast.error(isExistingActive ? "Cannot update active campaign" : "Cannot launch campaign", {
          description: blockerMsg
        });
        const err: any = new Error(blockerMsg);
        err._toastShown = true;
        throw err;
      }
    }

    const { nodes, edges } = treeToDag(rootNodes);

    // Layer 2: Human Paranoia & Structural Graph Mutation Guard on ACTIVE campaigns
    if (isExistingActive && !options?.allowActiveGraphMutation) {
      const origNodes = originalNodesRef.current?.length > 0
        ? originalNodesRef.current
        : (originalCampaignRef.current?.nodes || originalCampaignRef.current?.nodes_json || []);
      const origEdges = originalEdgesRef.current?.length > 0
        ? originalEdgesRef.current
        : (originalCampaignRef.current?.edges || originalCampaignRef.current?.edges_json || []);
      const mutationReport = detectStructuralGraphMutation(origNodes, nodes, origEdges, edges);
      if (!mutationReport.isSafe) {
        isSavingRef.current = false;
        setIsSaving(false);
        setShowPreflightModal(false);
        setMutationWarning({
          isOpen: true,
          deletedNodeIds: mutationReport.deletedNodeIds,
          typeMutatedNodes: mutationReport.typeMutatedNodes,
          onConfirm: async () => {
            setMutationWarning(prev => ({ ...prev, isOpen: false }));
            await handleSaveDraft(targetStatus, exitAfter, {
              ...options,
              allowActiveGraphMutation: true
            });
          }
        });
        return;
      }
    }
    
    const buildSaveMetadata = (includeMutationFlag: boolean) => ({
      lead_list_id: state.leadListId || null,
      exclude_list_id: state.excludeListId || null,
      exclude_other_campaigns: Boolean(state.excludeOtherCampaigns),
      exclude_other_senders: Boolean(state.excludeOtherSenders),
      exclude_same_sender: Boolean(state.excludeSameSender),
      sticky_notes: Array.isArray(stickyNotes) ? stickyNotes : [],
      stop_on_reply: state.stopOnReply ?? true,
      scheduling_mode: state.scheduling_mode || "campaign_timezone",
      ai_sto_enabled: (state.scheduling_mode === "ai_sto"),
      weekend_sending_enabled: Boolean(state.schedule?.weekend_sending),
      ...(includeMutationFlag ? { allow_active_graph_mutation: true } : {}),
    });

    let persistedCampaignId = effectiveCampaignId;
    const resolvedStartHour = typeof state.schedule?.start_hour === "number"
      ? state.schedule.start_hour
      : parseHourFromTime(state.schedule?.startTime, 9);
    const resolvedEndHour = typeof state.schedule?.end_hour === "number"
      ? state.schedule.end_hour
      : parseHourFromTime(state.schedule?.endTime, 17);

    try {
      // Atomic Launch Guard: When newly launching with a lead list, persist as DRAFT first, enroll leads,
      // and only activate after enrollment succeeds so a failed enrollment never leaves an ACTIVE 0-lead campaign.
      const useAtomicDraftEnrollActivate = Boolean(isActivating && state.leadListId);
      const initialRequestStatus = useAtomicDraftEnrollActivate ? "DRAFT" : resolvedStatus;

      const url = effectiveCampaignId ? `/api/elein/campaigns/${effectiveCampaignId}` : "/api/elein/campaigns";
      const method = effectiveCampaignId ? "PUT" : "POST";
      const res = await fetchWithAuth(url, {
        method,
        headers: { 
          "Content-Type": "application/json",
          "Idempotency-Key": idempotencyKeyRef.current
        },
        body: JSON.stringify({
          name: campaignName,
          nodes,
          edges,
          senders: state.senderIds || [],
          timezone: state.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone,
          status: initialRequestStatus,
          schedule: {
            ...(state.schedule || {}),
            start_hour: resolvedStartHour,
            end_hour: resolvedEndHour,
            timezone: state.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
          },
          limit: state.limit,
          lead_list_id: state.leadListId || null,
          exclude_list_id: state.excludeListId || null,
          expected_version: state.campaignVersion,
          expected_updated_at: state.campaignUpdatedAt,
          allow_active_graph_mutation: Boolean(options?.allowActiveGraphMutation),
          metadata: buildSaveMetadata(Boolean(options?.allowActiveGraphMutation))
        })
      });
      if (!res.ok) {
        let errorDetail = `API Error ${res.status}`;
        try {
          const jsonBody = await res.json();
          errorDetail =
            jsonBody?.error?.message ||
            jsonBody?.detail ||
            (typeof jsonBody?.error === "string" ? jsonBody.error : undefined) ||
            jsonBody?.message ||
            JSON.stringify(jsonBody);
        } catch (_) {
          const rawText = await res.text().catch(() => "");
          if (rawText) errorDetail = rawText;
        }

        if (res.status === 409) {
          if (errorDetail.includes("Structural graph mutation blocked on ACTIVE campaign")) {
            throw new Error("Active Campaign Safety Lock: You removed or changed node types in an active sequence. Pause the campaign or confirm structural mutation to proceed.");
          }
          throw new Error("Campaign modification conflict (HTTP 409): This campaign was modified in another session or has active leads running. Please pause the campaign or refresh.");
        }
        if (res.status === 502 || res.status === 503) {
          errorDetail = "Backend server is temporarily unreachable (HTTP 502/503). Ensure backend service is running.";
        }
        throw new Error(errorDetail);
      }
      const data = await res.json();
      const campaignIdToEnroll = effectiveCampaignId || data.id;
      const preSaveCampaignId = effectiveCampaignId;
      if (campaignIdToEnroll) {
        persistedCampaignId = campaignIdToEnroll;
        savedCampaignIdRef.current = campaignIdToEnroll;
      }

      // Synchronize optimistic state and server payload (Layer 1 Paranoia)
      let serverStatus = normalizeCampaignStatus(data.status || initialRequestStatus);
      const serverVersion = data.version ?? (state.campaignVersion ? state.campaignVersion + 1 : 1);
      const serverUpdatedAt = data.updated_at || new Date().toISOString();

      originalCampaignRef.current = {
        ...(originalCampaignRef.current || {}),
        ...data,
        status: serverStatus
      };
      originalNodesRef.current = nodes;
      originalEdgesRef.current = edges;
      setOriginalCampaign(originalCampaignRef.current);

      setState((prev: any) => ({
        ...prev,
        campaignId: campaignIdToEnroll,
        campaignStatus: serverStatus,
        originalStatus: serverStatus,
        campaignVersion: serverVersion,
        campaignUpdatedAt: serverUpdatedAt,
        originalCampaign: originalCampaignRef.current
      }));

      let enrollmentFailed = false;
      let enrollmentErrorMsg = "";
      let enrolledLeadIdsFromLaunch: string[] = [];
      const leadListToEnroll = state.leadListId;
      const shouldEnroll = Boolean((useAtomicDraftEnrollActivate || serverStatus !== "DRAFT") && leadListToEnroll && campaignIdToEnroll);

      if (shouldEnroll) {
        const enrollOutcome = await enrollAudienceForCampaign(campaignIdToEnroll, leadListToEnroll, state);
        if (!enrollOutcome.ok) {
          enrollmentFailed = true;
          enrollmentErrorMsg = enrollOutcome.errorMsg || "Enrollment failed";
        } else {
          enrolledLeadIdsFromLaunch = enrollOutcome.enrolledLeadIds || [];
        }
      }

      // Paranoia Layer 1 & 2 (FLAW-PAR-03): If lead enrollment failed, keep campaign safely in DRAFT & preserve under real campaign ID
      if (enrollmentFailed) {
        isSavingRef.current = false;
        if (!preSaveCampaignId) {
          removeStoredDraft(activeWsId, null);
        }
        saveDraftToLocalStorage(useHRTreeStore.getState(), campaignIdToEnroll, activeWsId);
        toast.error(`Campaign saved as draft, but lead enrollment failed: ${enrollmentErrorMsg}`, {
          description: "Your campaign was not activated. Click Retry to enroll your audience and launch.",
          duration: 9000,
          action: {
            label: useAtomicDraftEnrollActivate ? "Retry & Launch" : "Retry Enrollment",
            onClick: async () => {
              const retryRes = await enrollAudienceForCampaign(campaignIdToEnroll, leadListToEnroll, state);
              if (!retryRes.ok) {
                toast.error(`Retry enrollment failed: ${retryRes.errorMsg || "Unknown error"}`);
                return;
              }
              if (useAtomicDraftEnrollActivate) {
                const actRes = await fetchWithAuth(`/api/elein/campaigns/${campaignIdToEnroll}/activate`, {
                  method: "PATCH",
                  headers: { "Idempotency-Key": `${idempotencyKeyRef.current}_retry_act` },
                });
                if (!actRes.ok) {
                  await rollbackDraftEnrollment(campaignIdToEnroll, retryRes.enrolledLeadIds);
                  const actErr = await actRes.json().catch(() => ({}));
                  toast.error(actErr?.detail || actErr?.error?.message || "Activation failed; enrolled leads were released back to available. Please click Launch again.");
                  return;
                }
                toast.success(`Campaign "${campaignName}" launched!`);
              } else {
                toast.success("Audience list enrolled successfully!");
              }
              removeStoredDraft(activeWsId, campaignIdToEnroll);
              mutate("/api/elein/dashboard/stats");
              mutate("/api/elein/campaigns");
              useHRTreeStore.getState().reset();
              navigate("/elein/campaigns");
            },
          },
        });
        if (options?.rethrowOnError) {
          const enrollErr: any = new Error(`Enrollment failed: ${enrollmentErrorMsg}`);
          enrollErr._toastShown = true;
          throw enrollErr;
        }
        return;
      }

      // Activate campaign only after audience enrollment has succeeded
      if (useAtomicDraftEnrollActivate && campaignIdToEnroll) {
        const actRes = await fetchWithAuth(`/api/elein/campaigns/${campaignIdToEnroll}/activate`, {
          method: "PATCH",
          headers: { "Idempotency-Key": `${idempotencyKeyRef.current}_activate` },
        });
        if (!actRes.ok) {
          if (shouldEnroll) {
            await rollbackDraftEnrollment(campaignIdToEnroll, enrolledLeadIdsFromLaunch);
          }
          let actDetail = `Activation failed (HTTP ${actRes.status})`;
          try {
            const actBody = await actRes.json();
            actDetail = actBody?.error?.message || actBody?.detail || actBody?.message || actDetail;
          } catch (_) {
            const rawText = await actRes.text().catch(() => "");
            if (rawText) actDetail = rawText;
          }
          throw new Error(actDetail);
        }
        serverStatus = "ACTIVE";
        originalCampaignRef.current = { ...(originalCampaignRef.current || {}), status: "ACTIVE" };
        setOriginalCampaign(originalCampaignRef.current);
        setState((prev: any) => ({
          ...prev,
          campaignStatus: "ACTIVE",
          originalStatus: "ACTIVE",
          originalCampaign: originalCampaignRef.current,
        }));
      }

      let toastMessage = "";
      let toastDesc = "";

      if (isActivating) {
        toastMessage = `Campaign "${campaignName}" launched!`;
        toastDesc = "You can find it in your Campaigns dashboard.";
      } else if (isExistingActive) {
        toastMessage = `Campaign "${campaignName}" updated!`;
        toastDesc = "Your changes have been saved and live outreach remains active.";
      } else if (resolvedStatus === "PAUSED") {
        toastMessage = `Campaign "${campaignName}" updated!`;
        toastDesc = "Campaign remains paused. You can resume it anytime.";
      } else {
        toastMessage = `Campaign "${campaignName}" saved as draft.`;
        toastDesc = exitAfter ? "You can find it in your Campaigns dashboard." : "Your progress has been saved.";
      }

      toast.success(toastMessage, { description: toastDesc });

      mutate("/api/elein/dashboard/stats");
      mutate("/api/elein/campaigns");

      // CMP-11: Only reset tree and navigate away if activating newly or explicitly exiting
      lastSavedSnapshotRef.current = getEditableCampaignSnapshot(useHRTreeStore.getState());
      hasDirtyEditsRef.current = false;
      const shouldNavigateAway = exitAfter || isActivating;
      if (!preSaveCampaignId) {
        removeStoredDraft(activeWsId, null);
      }
      removeStoredDraft(activeWsId, campaignIdToEnroll || currentEditId);

      if (shouldNavigateAway) {
        isRestoringRef.current = true;
        useHRTreeStore.getState().reset();
        navigate("/elein/campaigns");
      }
    } catch (e: any) {
      const msg = e instanceof Error ? e.message : String(e)
      if (msg.includes("exceeds limit") || msg.includes("403") || msg.toLowerCase().includes("forbidden") || msg.includes("Free Tier")) {
        // Fallback save as draft ONLY if no campaign record has been persisted yet (prevents duplicate drafts when PATCH /activate returns 403)
        if (targetStatus === "ACTIVE" && !persistedCampaignId) {
          try {
            const draftRes = await fetchWithAuth("/api/elein/campaigns", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                name: campaignName,
                nodes,
                edges,
                senders: state.senderIds || [],
                timezone: state.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone,
                status: "DRAFT",
                schedule: {
                  ...(state.schedule || {}),
                  start_hour: resolvedStartHour,
                  end_hour: resolvedEndHour,
                  timezone: state.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
                },
                limit: state.limit,
                lead_list_id: state.leadListId || null,
                exclude_list_id: state.excludeListId || null,
                metadata: buildSaveMetadata(false)
              })
            });
            if (draftRes.ok) {
              const draftData = await draftRes.json().catch(() => ({}));
              if (draftData.id) {
                savedCampaignIdRef.current = draftData.id;
                handleStateChange("campaignId", draftData.id);
              }
              removeStoredDraft(activeWsId, null);
              removeStoredDraft(activeWsId, draftData.id || currentEditId);
              mutate("/api/elein/dashboard/stats");
            }
          } catch (err) {
            console.error("Fallback draft save failed", err);
          }
        }
        setShowPreflightModal(false);
        setShowUpgradeModal(true);
      } else if (e instanceof TypeError || (e instanceof Error && e.name === 'AbortError') || msg === 'Failed to fetch' || msg.includes('ERR_CONNECTION_REFUSED') || msg.includes('NetworkError')) {
        toast.error("Unable to connect to server", {
          description: "We couldn't reach the server. Please check your network connection and try again."
        })
        if (options?.rethrowOnError) {
          const netErr: any = new Error("Unable to connect to server. Please check your connection and try again.");
          netErr._toastShown = true;
          throw netErr;
        }
      } else {
        toast.error("Failed to save campaign: " + msg)
        if (options?.rethrowOnError) {
          const wrappedErr: any = new Error(msg);
          wrappedErr._toastShown = true;
          throw wrappedErr;
        }
      }
    } finally {
      setIsSaving(false);
      isSavingRef.current = false;
    }
  }

  const handleDiscardAndExit = () => {
    isRestoringRef.current = true;
    hasDirtyEditsRef.current = false;
    removeStoredDraft(activeWsId, state.campaignId || currentEditId);
    removeStoredDraft(activeWsId, null);
    useHRTreeStore.getState().reset();
    setShowUnsavedModal(false);
    navigate("/elein/campaigns");
  };

  const handleSaveDraftAndExit = async () => {
    setShowUnsavedModal(false);
    await handleSaveDraft(undefined, true);
  };

  const handleNext = () => {
    if (step === 0) {
      const { rootNodes } = useHRTreeStore.getState()
      if (rootNodes.length === 0) {
        toast.error("Please add at least one node.", { position: "top-center" })
        return
      }
      const { errors } = validateTree(rootNodes)
      const hasErrors = Object.values(errors).some(e => e.length > 0)
      
      const hasIfRepliedNode = rootNodes.some(function search(node: any): boolean {
        if (node.type.startsWith("if_replied")) return true;
        for (const branch of Object.values(node.children || {})) {
          if ((branch as any[]).some(search)) return true;
        }
        return false;
      });

      if (!(state.stopOnReply ?? true) && !hasIfRepliedNode) {
        toast.error("Safety Violation", { description: "'Stop campaign on reply' is DISABLED in settings, but you have no 'If Replied' nodes in your sequence. You must either handle replies in the sequence or re-enable the safety switch." })
        return
      }

      if (hasErrors) {
        const errEntries = Object.entries(errors).filter(([_, errList]) => errList.length > 0)
        if (errEntries.length > 0) {
          const [firstErrNodeId, firstErrMsgs] = errEntries[0]
          useHRTreeStore.getState().selectNode(firstErrNodeId)
          toast.error("Sequence Validation Incomplete", {
            description: firstErrMsgs[0] || "Incomplete node configuration. Please check the highlighted step."
          })
        } else {
          toast.error("There are unmet prerequisites in your sequence.", { description: "Please fix the red errors on the nodes before continuing." })
        }
        return
      }
    }
    if (step === 1) {
      if (!state.campaignName || !state.campaignName.trim() || !state.leadListId) {
        setShowErrors(true);
        toast.error("Please enter a campaign name and choose a lead list.");
        return;
      }
      if (listsLoadedMain && !listPageTruncatedMain && !selectedListInfo) {
        setShowErrors(true);
        toast.error("The previously selected lead list was deleted. Please choose another list.");
        return;
      }
      if (selectedListInfo) {
        const listInfo = describeLeadListCount(selectedListInfo.row_count);
        if (!listInfo.usable) {
          setShowErrors(true);
          toast.error(listInfo.reason || "Please choose a lead list with at least 1 contact.");
          return;
        }
      }
      if (state.excludeListId && state.excludeListId === state.leadListId) {
        setShowErrors(true);
        toast.error("Your exclude list cannot be the same as your audience list.");
        return;
      }
      if (!(state.stopOnReply ?? true) && !sequenceHasIfRepliedNode(useHRTreeStore.getState().rootNodes)) {
        setShowErrors(true);
        toast.error("Turn on 'Stop when someone replies' or add an 'If Replied' step in Step 1.");
        return;
      }
      setShowErrors(false);
    }
    if (step === 2) {
      if (!state.senderIds || state.senderIds.length === 0) {
        setShowErrors(true);
        toast.error("Please select at least one connected LinkedIn account.");
        return
      }
      if (Array.isArray(allAccounts)) {
        const hasUsable = allAccounts.some((a: any) => state.senderIds.includes(a.id) && describeAccountAvailability(a).usable);
        if (!hasUsable) {
          setShowErrors(true);
          toast.error("Your selected LinkedIn account is disconnected or needs attention. Choose a connected account.");
          return
        }
      }
      setShowErrors(false);
    }
    if (step === 3) {
      const startTime = state.schedule?.startTime || "09:00";
      const endTime = state.schedule?.endTime || "17:00";
      if (!isScheduleWindowValid(state.schedule)) {
        toast.error("Invalid Sending Hours", {
          description: `Start hour (${startTime}) must be earlier than end hour (${endTime}).`
        });
        return;
      }
    }
    if (step < STEPS.length - 1) setStep(step + 1)
  }

  const handleStateChange = useCallback((k: string, v: any) => {
    setState((prev: any) => ({ ...prev, [k]: v }))
  }, [])

  if (isLoadingCampaign) {
    return (
      <div className="h-[100dvh] bg-background text-foreground flex flex-col items-center justify-center">
        <Loader2 className="w-8 h-8 animate-spin text-primary mb-4" />
        <p className="text-sm text-muted-foreground font-medium">Loading campaign sequence...</p>
      </div>
    );
  }

  return (
    <div className="h-[100dvh] bg-background text-foreground flex flex-col overflow-hidden relative">


      {draftErrors.length > 0 && (
        <div className="bg-warning/10 border-b border-warning/50 p-3 z-50">
          <div className="max-w-4xl mx-auto flex items-start gap-3">
            <AlertTriangle className="text-warning shrink-0 mt-0.5" size={16} />
            <div className="text-xs text-warning dark:text-warning">
              <span className="font-bold">Your draft has issues that must be fixed before activating:</span>
              <ul className="list-disc pl-4 mt-1">
                {draftErrors.map((err, i) => <li key={i}>{err}</li>)}
              </ul>
            </div>
          </div>
        </div>
      )}

      <AnimatePresence>
        {activationErrors.length > 0 && (
          <div
            className="fixed inset-0 z-[100] flex items-center justify-center bg-background/80 backdrop-blur-sm p-4"
            onClick={(e) => {
              if (e.target === e.currentTarget) setActivationErrors([]);
            }}
          >
            <motion.div
              role="dialog"
              aria-modal="true"
              aria-labelledby="activation-error-title"
              initial={{ opacity: 0, scale: 0.96 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: 0.96 }}
              className="w-full max-w-lg rounded-xl bg-background border border-destructive/50 shadow-2xl overflow-hidden p-6"
            >
              <div className="flex items-center gap-3 mb-4">
                <div className="w-10 h-10 rounded-full bg-destructive/10 flex items-center justify-center shrink-0">
                  <AlertTriangle className="text-destructive" size={20} />
                </div>
                <div>
                  <h2 id="activation-error-title" className="text-lg font-bold text-foreground">Cannot Launch Campaign</h2>
                  <p className="text-xs text-muted-foreground">Please resolve the following pre-flight requirements before launch:</p>
                </div>
              </div>
              <ul className="space-y-2 mb-6 max-h-64 overflow-y-auto custom-scrollbar">
                {activationErrors.map((err, i) => {
                  let targetStep: number | null = null;
                  let targetLabel = "";
                  const lowerErr = err.toLowerCase();
                  if (lowerErr.includes("schedule") || lowerErr.includes("window") || lowerErr.includes("weekend") || lowerErr.includes("timezone") || lowerErr.includes("send-time")) {
                    targetStep = 3;
                    targetLabel = "Fix Schedule (Step 4)";
                  } else if (lowerErr.includes("sender") || lowerErr.includes("account")) {
                    targetStep = 2;
                    targetLabel = "Fix Senders (Step 3)";
                  } else if (lowerErr.includes("lead") || lowerErr.includes("audience") || lowerErr.includes("exclude")) {
                    targetStep = 1;
                    targetLabel = "Fix Audience (Step 2)";
                  } else if (lowerErr.includes("sequence") || lowerErr.includes("empty") || lowerErr.includes("node") || lowerErr.includes("replied")) {
                    targetStep = 0;
                    targetLabel = "Fix Sequence (Step 1)";
                  }

                  return (
                    <li key={i} className="text-xs text-destructive flex items-center justify-between gap-3 bg-destructive/10 p-3 rounded-lg border border-destructive/20">
                      <div className="flex items-start gap-2 flex-1">
                        <span className="shrink-0 font-bold">•</span>
                        <span className="leading-relaxed font-medium">{err}</span>
                      </div>
                      {targetStep !== null && (
                        <button
                          type="button"
                          onClick={() => {
                            setActivationErrors([]);
                            navigateToStep(targetStep!);
                          }}
                          className="shrink-0 px-2.5 py-1.5 bg-destructive hover:bg-destructive/90 text-white font-bold text-[11px] rounded-lg transition-all flex items-center gap-1 cursor-pointer whitespace-nowrap shadow-xs"
                        >
                          <span>{targetLabel}</span>
                          <ArrowRight size={11} />
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setActivationErrors([])}
                  className="px-5 py-2.5 bg-muted hover:bg-muted/80 text-foreground font-semibold text-xs rounded-lg transition-all cursor-pointer"
                >
                  Dismiss
                </button>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* High-Converting In-Situ Paywall Modal */}
      <EleInPaywallModal
        isOpen={showUpgradeModal}
        onClose={() => {
          // Paranoia Layer 2 (UI-21): Save draft state before dismissing modal
          saveDraftToLocalStorage(useHRTreeStore.getState(), state.campaignId || currentEditId, activeWsId);
          setShowUpgradeModal(false);
        }}
        campaignName={state.campaignName || "Untitled Campaign"}
        minTier="GROWTH"
        onSuccess={async () => {
          toast.success("Account upgraded to Growth Tier! Activating your campaign...");
          try {
            await handleSaveDraft("ACTIVE");
          } catch (err: any) {
            toast.error(err?.message || "Failed to activate campaign after upgrade");
          }
        }}
      />

      {/* Pre-Launch Check Modal */}
      <CampaignPreflightModal
        isOpen={showPreflightModal}
        onClose={() => setShowPreflightModal(false)}
        onConfirmLaunch={() => handleSaveDraft("ACTIVE", true, { rethrowOnError: true })}
        campaignId={state.campaignId}
        campaignName={state.campaignName || "Untitled Campaign"}
        primarySenderName={(allAccounts || []).find((a: any) => a.id === state.senderIds?.[0])?.name}
        isExistingActive={
          Boolean(state.campaignId) &&
          resolveCampaignSaveStatus({
            isEditMode: true,
            originalStatus: originalCampaignRef.current?.status ?? originalCampaign?.status ?? state.campaignStatus ?? state.originalStatus
          }) === "ACTIVE"
        }
        inFlightPayload={{
          nodes: treeToDag(useHRTreeStore.getState().rootNodes).nodes,
          edges: treeToDag(useHRTreeStore.getState().rootNodes).edges,
          senderIds: state.senderIds || [],
          leadListId: state.leadListId || undefined,
          excludeListId: state.excludeListId || undefined,
          timezone: state.timezone,
          schedule: {
            ...state.schedule,
            start_hour: typeof state.schedule?.start_hour === "number" ? state.schedule.start_hour : parseHourFromTime(state.schedule?.startTime, 9),
            end_hour: typeof state.schedule?.end_hour === "number" ? state.schedule.end_hour : parseHourFromTime(state.schedule?.endTime, 17),
            mode: state.scheduling_mode || "campaign_timezone",
            scheduling_mode: state.scheduling_mode || "campaign_timezone",
            weekend_sending: Boolean(state.schedule?.weekend_sending),
            weekend_sending_enabled: Boolean(state.schedule?.weekend_sending)
          },
          stopOnReply: state.stopOnReply ?? true
        }}
        onJumpToStep={(s) => navigateToStep(s)}
      />

      {/* Unsaved Changes Confirmation Modal */}
      <UnsavedChangesModal
        isOpen={showUnsavedModal}
        onClose={() => setShowUnsavedModal(false)}
        onDiscard={handleDiscardAndExit}
        onSaveDraft={handleSaveDraftAndExit}
        isExistingActive={
          Boolean(state.campaignId) &&
          resolveCampaignSaveStatus({
            isEditMode: true,
            originalStatus: originalCampaignRef.current?.status ?? originalCampaign?.status ?? state.campaignStatus ?? state.originalStatus
          }) === "ACTIVE"
        }
      />

      {/* Structural Graph Mutation Safety Modal (Layer 2 Paranoia) */}
      <StructuralMutationModal
        isOpen={mutationWarning.isOpen}
        onClose={() => setMutationWarning(prev => ({ ...prev, isOpen: false }))}
        onConfirm={mutationWarning.onConfirm}
        deletedNodeIds={mutationWarning.deletedNodeIds}
        typeMutatedNodes={mutationWarning.typeMutatedNodes}
      />

      {/* Layer 2 Paranoia: Cross-Tab Autosave Stomp Guard Floating Banner */}
      {crossTabDraftAlert && (
        <div className="fixed top-16 left-1/2 -translate-x-1/2 z-[80] max-w-lg w-full px-4 animate-in fade-in slide-in-from-top-3 duration-200">
          <div className="p-3.5 rounded-xl bg-card border border-amber-500/40 shadow-2xl flex items-center justify-between gap-3 text-xs">
            <div className="flex items-center gap-2.5">
              <AlertTriangle size={16} className="text-amber-400 shrink-0" />
              <div>
                <span className="font-bold text-foreground block">Draft Updated in Another Tab</span>
                <span className="text-[11px] text-muted-foreground">
                  A newer campaign draft was saved in another window.
                </span>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => setCrossTabDraftAlert(null)}
                className="px-2.5 py-1 text-xs text-muted-foreground hover:text-foreground cursor-pointer"
              >
                Dismiss
              </button>
              <button
                type="button"
                onClick={() => {
                  setCrossTabDraftAlert(null)
                  const draft = getStoredDraft(activeWsId, state.campaignId || currentEditId)
                  if (draft) {
                    try {
                      const loadedNodes = (draft.nodes && draft.nodes.length > 0)
                        ? dagToTree(draft.nodes, draft.edges || [])
                        : []
                      useHRTreeStore.getState().loadTree(loadedNodes, draft.stickyNotes || [])
                      if (draft.formState) {
                        useHRTreeStore.getState().setFormState(draft.formState)
                      }
                      if (typeof draft.step === "number") {
                        setStep(Math.max(0, Math.min(4, draft.step)))
                      }
                      toast.success("Synchronized canvas with latest draft from other tab")
                    } catch {
                      toast.error("Failed to parse draft from other tab")
                    }
                  }
                }}
                className="px-3 py-1 bg-primary text-primary-foreground font-semibold rounded-lg hover:bg-primary/90 text-xs cursor-pointer shadow-xs"
              >
                Sync Latest
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Step Header */}
      <StepHeader 
        current={step} 
        maxStepReached={maxStepReached}
        isSaving={isSaving}
        lastSavedAt={state.campaignUpdatedAt || null}
        onBack={() => {
          if (step > 0) {
            navigateToStep(step - 1)
          } else {
            const currentStoreState = useHRTreeStore.getState()
            const currentSnap = getEditableCampaignSnapshot(currentStoreState)
            const hasNeverBeenSavedWork =
              lastSavedSnapshotRef.current === null &&
              !state.campaignId &&
              !state.campaignUpdatedAt &&
              ((currentStoreState.rootNodes && currentStoreState.rootNodes.length > 0) ||
                Boolean(currentStoreState.formState.campaignName?.trim()))
            const isDirtySinceLastSave =
              lastSavedSnapshotRef.current !== null && currentSnap !== lastSavedSnapshotRef.current
            if (isDirtySinceLastSave || hasNeverBeenSavedWork) {
              setShowUnsavedModal(true)
              return
            }
            navigate("/elein/campaigns")
          }
        }} 
        onStepClick={(i) => navigateToStep(i)} 
      />
      
      <div className="flex-1 overflow-y-auto custom-scrollbar relative">
        {/* Step 0: Sequence Canvas - Permanently mounted in DOM to preserve pan/zoom and node selection state */}
        <div className={cn("absolute inset-0 flex flex-col", step !== 0 && "hidden")}>
          <StepSequence onSave={() => handleSaveDraft()} onChooserActiveChange={setIsSequenceChooserActive} />
        </div>

        {step !== 0 && (
          <AnimatePresence mode="wait">
            <motion.div
              key={step}
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -6 }}
              transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
              className="absolute inset-0 flex flex-col"
            >
              {step === 1 && (
                <div className="flex-1 overflow-auto py-8 px-4 relative z-10 flex flex-col items-center min-h-0">
                  <div className="w-full max-w-xl mx-auto">
                    <div className="mb-6 text-center space-y-1.5">
                      <h1 className="text-2xl font-medium tracking-tight text-foreground">Audience</h1>
                      <p className="text-sm text-muted-foreground">Name your campaign and pick who should receive it.</p>
                    </div>
                    <StepLeads state={state} onChange={handleStateChange} onNext={handleNext} showErrors={showErrors} />
                  </div>
                </div>
              )}
              {step === 2 && <StepSenders state={state} onChange={handleStateChange} showErrors={showErrors} />}
              {step === 3 && <StepSchedule state={state} onChange={handleStateChange} />}
              {step === 4 && (
                <StepPreview 
                  state={state} 
                  onChange={handleStateChange} 
                  onJumpToStep={(s) => navigateToStep(s)} 
                  onOpenPreflightModal={() => setShowPreflightModal(true)}
                />
              )}
            </motion.div>
          </AnimatePresence>
        )}
      </div>

      {/* ─── Sticky Bottom Action Dock ─── */}
      {!(step === 0 && isSequenceChooserActive) && (
      <div className="relative z-20 flex items-center justify-between gap-3 px-6 py-3.5 border-t border-border/50 bg-background/85 backdrop-blur-md shrink-0 shadow-lg">
        {step > 0 ? (
          <button
            type="button"
            onClick={() => navigateToStep(step - 1)}
            className="flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-xl border border-border/50 bg-background/50 hover:bg-muted text-muted-foreground hover:text-foreground transition-all cursor-pointer"
          >
            <ArrowLeft size={13} />
            <span>Back</span>
          </button>
        ) : (
          <div />
        )}

        {/* Right: Actions (Save Draft + Next / Launch CTA) */}
        <div className="flex items-center gap-2.5">
          {step < STEPS.length - 1 && isPreflightClear && (
            <button
              type="button"
              onClick={() => setShowPreflightModal(true)}
              className="flex items-center gap-1.5 px-3.5 py-2 text-xs font-bold rounded-xl bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30 transition-all cursor-pointer shadow-xs"
              title="All requirements satisfied. Launch immediately without stepping through remaining screens."
            >
              <Play size={13} className="text-emerald-500 fill-emerald-500" />
              <span>Express Launch</span>
            </button>
          )}

          {(() => {
            const isNonDraftEdit =
              Boolean(state.campaignId) &&
              resolveCampaignSaveStatus({
                isEditMode: true,
                originalStatus: originalCampaignRef.current?.status ?? originalCampaign?.status ?? state.campaignStatus ?? state.originalStatus
              }) !== "DRAFT";
            return (
              <button
                type="button"
                onClick={() =>
                  isNonDraftEdit
                    ? handleSaveDraft()
                    : handleSaveDraft("DRAFT", false, { isExplicitDraft: true })
                }
                disabled={isSaving}
                className="flex items-center gap-1.5 px-4 py-2 text-xs font-semibold rounded-xl border border-border/50 bg-background/50 hover:bg-muted/50 text-foreground transition-all hover:border-border disabled:opacity-50"
              >
                <Save size={13} />
                <span>
                  {isSaving
                    ? "Saving..."
                    : isNonDraftEdit
                    ? "Save Changes"
                    : "Save Draft"}
                </span>
              </button>
            );
          })()}

          <button
            type="button"
            onClick={step === STEPS.length - 1 ? () => setShowPreflightModal(true) : handleNext}
            disabled={isSaving}
            className={cn(
              "flex items-center gap-2 px-5 py-2 text-xs font-bold rounded-xl transition-all shadow-md disabled:opacity-50 whitespace-nowrap cursor-pointer",
              step === STEPS.length - 1
                ? isPreflightClear
                  ? "bg-emerald-600 hover:bg-emerald-500 text-white shadow-emerald-500/20"
                  : "bg-amber-600 hover:bg-amber-500 text-white shadow-amber-500/20"
                : "bg-primary hover:bg-primary/90 text-primary-foreground shadow-primary/20"
            )}
          >
            {step === STEPS.length - 1 ? (
              (() => {
                const isEditingLive =
                  Boolean(state.campaignId) &&
                  resolveCampaignSaveStatus({
                    isEditMode: true,
                    originalStatus: originalCampaignRef.current?.status ?? originalCampaign?.status ?? state.campaignStatus ?? state.originalStatus
                  }) === "ACTIVE";
                if (isSaving) {
                  return (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      <span>{isEditingLive ? "Updating..." : "Launching..."}</span>
                    </>
                  );
                }
                if (isPreflightClear) {
                  return (
                    <>
                      <Play size={14} className="text-primary-foreground fill-primary-foreground" />
                      <span>{isEditingLive ? "Save & Update Campaign" : "Launch Campaign"}</span>
                    </>
                  );
                }
                return (
                  <>
                    <AlertTriangle size={14} className="text-primary-foreground" />
                    <span>Review &amp; Fix Requirements</span>
                  </>
                );
              })()
            ) : (
              <>
                <span>Continue to {STEPS[step + 1]?.label || "Next"}</span>
                <ArrowRight size={13} />
              </>
            )}
          </button>
        </div>
      </div>
      )}
    </div>
  )
}

export function EleInCreateCampaign() {
  return (
    <CampaignErrorBoundary>
      <EleInCreateCampaignInner />
    </CampaignErrorBoundary>
  )
}

export default EleInCreateCampaign;
