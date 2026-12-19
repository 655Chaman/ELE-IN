import React, { useState, useMemo, useEffect, useRef } from "react"
import { motion, AnimatePresence, useReducedMotion } from "motion/react"
import useSWR from "swr"
import useSWRInfinite from "swr/infinite"
import { useDebounce } from "use-debounce"
import { Users, X, Trash2, Search, Download, CheckSquare, Square, AlertTriangle, Loader2, Lock, ArrowRight, BrainCircuit, Send } from "lucide-react"
import { Linkedin } from "../icons/Linkedin"
import { toast } from "sonner"
import { friendlyToast } from "../FriendlyError"
import { fetchWithAuth, fetcher } from "@/lib/apiClient"
import { isPaidWorkspaceTier } from "@/lib/tierUtils"
import { sanitizeCsvCell } from "@/lib/csvSanitize"
import { usePaywall } from "@/contexts/PaywallContext"
import { useWorkspace } from "@/contexts/WorkspaceContext"
import { useModalFocusTrap } from "@/hooks/useModalFocusTrap"
import { TableSkeleton } from "../EleInSkeleton"
import { Virtuoso } from "react-virtuoso"
import { LeadTraceDrawer } from "./LeadTraceDrawer"
import { EnrollListInCampaignModal } from "./EnrollListInCampaignModal"
import { leadKeys } from "./leadKeys"
import { getSafeDomainUrl } from "../campaigns/studioUtils"

export function ListLeadsDrawer({ list, onClose, mutateLists }: { list: any; onClose: () => void; mutateLists: () => void }) {
  const prefersReducedMotion = useReducedMotion()
  const [search, setSearch] = useState("")
  const [debouncedSearch] = useDebounce(search, 300)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [showConfirmDelete, setShowConfirmDelete] = useState(false)
  const [showEnrollModal, setShowEnrollModal] = useState(false)
  const [isBatchRemoving, setIsBatchRemoving] = useState(false)
  const [selectedLeadForTrace, setSelectedLeadForTrace] = useState<any | null>(null)

  const drawerRef = useRef<HTMLDivElement>(null)
  const confirmModalRef = useRef<HTMLDivElement>(null)
  const { openPaywall } = usePaywall()
  const { activeWorkspaceId } = useWorkspace()

  useModalFocusTrap(drawerRef, !showConfirmDelete && !selectedLeadForTrace && !showEnrollModal)
  useModalFocusTrap(confirmModalRef, showConfirmDelete)

  const PAGE_SIZE = 50

  const getKey = (pageIndex: number, previousPageData: any) => {
    // Reached the end
    if (previousPageData && (!previousPageData.data || previousPageData.data.length === 0)) return null
    const qParam = debouncedSearch.trim() ? `&q=${encodeURIComponent(debouncedSearch.trim())}` : ""
    const wsParam = activeWorkspaceId ? `&workspace_id=${activeWorkspaceId}` : ""
    return `/api/leads/lists/${list.id}/leads?page=${pageIndex + 1}&page_size=${PAGE_SIZE}${qParam}${wsParam}`
  }

  const { data, error, isLoading, size, setSize, mutate, isValidating } = useSWRInfinite(
    getKey,
    fetcher,
    { revalidateFirstPage: false }
  )

  useEffect(() => {
    setSize(1)
  }, [debouncedSearch, setSize])

  const { data: billingData } = useSWR<{ tier?: string; tier_limits?: any }>(leadKeys.billing(activeWorkspaceId), fetcher)
  const tier = billingData?.tier || 'FREE'
  const isPro = isPaidWorkspaceTier(tier)

  // Hierarchical Escape key dismiss
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (showEnrollModal) {
          setShowEnrollModal(false)
        } else if (selectedLeadForTrace) {
          setSelectedLeadForTrace(null)
        } else if (showConfirmDelete) {
          if (!isBatchRemoving) setShowConfirmDelete(false)
        } else {
          onClose()
        }
      }
    }
    document.addEventListener("keydown", handleKeyDown, true)
    return () => document.removeEventListener("keydown", handleKeyDown, true)
  }, [showEnrollModal, selectedLeadForTrace, showConfirmDelete, isBatchRemoving, onClose])

  const leadList = useMemo(() => {
    return data ? data.flatMap(page => page?.data || []) : []
  }, [data])

  const totalCount = data?.[0]?.total ?? list.row_count ?? leadList.length
  const isReachingEnd = Boolean(data && (data[data.length - 1]?.data?.length === 0 || leadList.length >= totalCount))
  const isLoadingMore = Boolean(isLoading || (size > 0 && data && typeof data[size - 1] === "undefined"))

  // Filtered leads based on search query for instant responsiveness while debounce resolves
  const filteredLeads = useMemo(() => {
    if (!search.trim()) return leadList
    const q = search.toLowerCase()
    return leadList.filter((lead: any) => {
      const name = `${lead.first_name || ""} ${lead.last_name || ""}`.toLowerCase()
      const company = (lead.company_name || "").toLowerCase()
      const title = (lead.job_title || "").toLowerCase()
      const email = (lead.email || "").toLowerCase()
      return name.includes(q) || company.includes(q) || title.includes(q) || email.includes(q)
    })
  }, [leadList, search])

  const allFilteredSelected = filteredLeads.length > 0 && filteredLeads.every((l: any) => selectedIds.has(l.id))

  const toggleSelectAll = () => {
    if (allFilteredSelected) {
      setSelectedIds(new Set())
    } else {
      const next = new Set(selectedIds)
      filteredLeads.forEach((l: any) => next.add(l.id))
      setSelectedIds(next)
    }
  }

  const toggleLead = (id: string) => {
    const next = new Set(selectedIds)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    setSelectedIds(next)
  }

  const handleRemoveLead = async (leadId: string) => {
    const lead = leadList.find((l: any) => l.id === leadId)
    try {
      // Optimistic update across infinite pages
      mutate((currentPages: any) => {
        if (!currentPages) return currentPages
        return currentPages.map((page: any) => ({
          ...page,
          data: (page?.data || []).filter((l: any) => l.id !== leadId),
          total: Math.max(0, (page?.total || 1) - 1)
        }))
      }, false)
      if (selectedIds.has(leadId)) {
        const next = new Set(selectedIds)
        next.delete(leadId)
        setSelectedIds(next)
      }
      const res = await fetchWithAuth(`/api/leads/lists/${list.id}/leads/${leadId}`, { method: 'DELETE' })
      if (!res.ok) {
        const errJson = await res.json().catch(() => ({}))
        throw new Error(errJson.detail || 'Failed to remove lead.')
      }
      mutateLists()
      toast.success(`${lead?.first_name || 'Lead'} ${lead?.last_name || ''}`.trim() + ` removed from "${list.name}"`)
    } catch (e: any) {
      friendlyToast('Failed to remove lead. Please try again.', e)
      mutate()
    }
  }

  const exportSelectedCsv = async () => {
    if (leadList.length === 0) return

    try {
      const selectedQuery = selectedIds.size > 0 ? `?selected_ids=${encodeURIComponent(Array.from(selectedIds).join(","))}` : ""
      // Phase T Scoped Lead Export with RBAC Exfiltration Shield & Tier Enforcement
      const res = await fetchWithAuth(`/api/leads/lists/${list.id}/export${selectedQuery}`)
      if (res.ok) {
        const json = await res.json()
        const exportedData = json.data || []
        
        const headers = ["First Name", "Last Name", "Job Title", "Company", "LinkedIn URL", "Email"]
        const rows = exportedData.map((l: any) => [
          sanitizeCsvCell(l.first_name),
          sanitizeCsvCell(l.last_name),
          sanitizeCsvCell(l.job_title || l.title),
          sanitizeCsvCell(l.company_name || l.company),
          sanitizeCsvCell(l.linkedin_url),
          sanitizeCsvCell(l.email)
        ])
        const csvContent = [headers.map(h => sanitizeCsvCell(h)).join(','), ...rows.map((r: string[]) => r.join(','))].join('\n')
        const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' })
        const url = URL.createObjectURL(blob)
        const link = document.createElement('a')
        link.setAttribute('href', url)
        link.setAttribute('download', `${list.name || 'leads'}_export.csv`)
        document.body.appendChild(link)
        link.click()
        document.body.removeChild(link)
        setTimeout(() => URL.revokeObjectURL(url), 1000)

        if (!isPro) {
          toast.success(`Exported ${exportedData.length} sample leads (Free Plan). Upgrade to Growth Pro for full unmasked email addresses.`)
        } else {
          toast.success(`Exported ${exportedData.length} leads to CSV`)
        }
      } else {
        // Paranoia Layer 1 & 2: Fail-closed security. Never export client-side when unauthorized or errored.
        if (res.status === 403) {
          toast.error("Access denied: Your workspace role lacks permission to export leads.")
        } else if (res.status === 401) {
          toast.error("Session expired. Please sign in again to export leads.")
        } else {
          const errJson = await res.json().catch(() => ({}))
          toast.error(errJson.detail || "Failed to export leads from server. Action aborted.")
        }
      }
    } catch (e: any) {
      toast.error("Failed to export leads. Please try again.")
    }
  }

  const handleBatchRemove = async () => {
    const idsToRemove = Array.from(selectedIds)
    if (idsToRemove.length === 0) return
    setIsBatchRemoving(true)
    try {
      mutate((currentPages: any) => {
        if (!currentPages) return currentPages
        return currentPages.map((page: any) => ({
          ...page,
          data: (page?.data || []).filter((l: any) => !selectedIds.has(l.id)),
          total: Math.max(0, (page?.total || selectedIds.size) - selectedIds.size)
        }))
      }, false)
      
      // Paranoia Layer 1 & 2: Use bulk delete endpoint to eliminate browser socket exhaustion DoS
      const res = await fetchWithAuth(`/api/leads/lists/${list.id}/leads`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lead_ids: idsToRemove })
      })
      let removedCount = idsToRemove.length
      if (!res.ok) {
        // Fallback for backward compatibility
        const batch = idsToRemove.slice(0, 20)
        const fallbackRes = await Promise.all(
          batch.map(id => fetchWithAuth(`/api/leads/lists/${list.id}/leads/${id}`, { method: 'DELETE' }))
        )
        const succeededIds = new Set(batch.filter((_, idx) => fallbackRes[idx]?.ok))
        if (succeededIds.size === 0) {
          throw new Error('Server rejected batch lead removal.')
        }
        removedCount = succeededIds.size
        setSelectedIds(prev => {
          const next = new Set(prev)
          succeededIds.forEach(id => next.delete(id))
          return next
        })
      } else {
        setSelectedIds(new Set())
      }
      mutateLists()
      mutate()
      if (removedCount < idsToRemove.length) {
        toast.warning(`Removed ${removedCount} of ${idsToRemove.length} selected leads from "${list.name}".`)
      } else {
        toast.success(`Removed ${removedCount} leads from "${list.name}"`)
      }
      setShowConfirmDelete(false)
    } catch (e: any) {
      friendlyToast('Failed to remove leads, rolling back changes.', e)
      mutate()
    } finally {
      setIsBatchRemoving(false)
    }
  }

  return (
    <div 
      className="fixed inset-0 z-[60] flex justify-end"
      role="dialog"
      aria-modal="true"
      aria-labelledby="list-leads-drawer-title"
    >
      <motion.div 
        initial={prefersReducedMotion ? false : { opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
        transition={{ duration: prefersReducedMotion ? 0.01 : 0.16 }}
        className="absolute inset-0 bg-background/80 backdrop-blur-sm"
        onClick={onClose}
      />
      <motion.div 
        ref={drawerRef}
        initial={prefersReducedMotion ? false : { x: "100%" }} animate={{ x: 0 }} exit={prefersReducedMotion ? { opacity: 0 } : { x: "100%" }}
        transition={prefersReducedMotion ? { duration: 0.01 } : { type: "spring", damping: 25, stiffness: 200 }}
        className="relative w-full max-w-2xl bg-card border-l border-border h-full flex flex-col shadow-2xl"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-border bg-muted/10">
          <div>
            <h2 id="list-leads-drawer-title" className="text-xl font-bold text-card-foreground flex items-center gap-2">
              <Users size={20} className="text-primary" />
              {list.name}
            </h2>
            <p className="text-[12px] text-muted-foreground mt-0.5 font-medium">
              {list.row_count === -1 ? "Extracting leads..." : `${leadList.length} leads loaded • ${totalCount} total`}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={exportSelectedCsv}
              disabled={leadList.length === 0}
              className="px-3 py-1.5 rounded-lg border border-border text-xs font-semibold text-foreground hover:bg-muted transition-colors flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
              title={!isPro ? "Free Plan: 25 Leads Sample. Upgrade for Unlimited & Unmasked." : "Export to CSV"}
            >
              {!isPro ? <Lock size={12} className="text-amber-600 dark:text-amber-400" /> : <Download size={13} />}
              <span>{!isPro ? "Export CSV (25 Free)" : "Export CSV"}</span>
            </button>
            <button 
              type="button" 
              onClick={onClose} 
              aria-label="Close leads drawer"
              className="p-2 rounded-full hover:bg-muted text-muted-foreground hover:text-foreground transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
            >
              <X size={18} />
            </button>
          </div>
        </div>

        {/* In-situ Pay Ramp Banner inside Drawer */}
        {!isPro && (
          <div className="px-6 py-2.5 bg-gradient-to-r from-amber-500/10 via-sky-500/5 to-transparent border-b border-border/50 flex items-center justify-between gap-3 text-xs">
            <div className="flex items-center gap-2 text-muted-foreground">
              <Lock size={12} className="text-amber-600 dark:text-amber-400 shrink-0" />
              <span>Free tier limits CSV exports to <strong>25 sample leads</strong> with masked emails.</span>
            </div>
            <button
              type="button"
              onClick={() => openPaywall({ featureName: "Unlimited Lead Export & Unmasked Contact Data" })}
              className="text-[11px] font-bold text-primary hover:underline flex items-center gap-1 shrink-0 cursor-pointer"
            >
              <span>Unlock Unlimited</span>
              <ArrowRight size={11} />
            </button>
          </div>
        )}

        {/* Search & Filter Bar */}
        {(leadList.length > 0 || search.trim().length > 0 || debouncedSearch.trim().length > 0) && (
          <div className="px-6 py-3 border-b border-border/60 bg-muted/5 flex items-center justify-between gap-3">
            <div className="relative flex-1">
              <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
              <input
                type="text"
                value={search}
                onChange={e => setSearch(e.target.value)}
                placeholder="Search by name, company, or job title…"
                className="w-full pl-9 pr-8 py-1.5 rounded-lg border border-border/80 bg-background text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
              />
              {search && (
                <button 
                  type="button" 
                  onClick={() => setSearch("")} 
                  aria-label="Clear search"
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground p-0.5 rounded-full hover:bg-muted"
                >
                  <X size={12} />
                </button>
              )}
            </div>

            <button
              type="button"
              onClick={toggleSelectAll}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-border text-xs font-semibold text-muted-foreground hover:text-foreground hover:bg-muted transition-colors shrink-0 cursor-pointer"
            >
              {allFilteredSelected ? (
                <>
                  <CheckSquare size={14} className="text-primary" />
                  <span>Deselect All</span>
                </>
              ) : (
                <>
                  <Square size={14} />
                  <span>
                    {totalCount > leadList.length
                      ? `Select Loaded (${filteredLeads.length})`
                      : `Select All (${filteredLeads.length})`}
                  </span>
                </>
              )}
            </button>
          </div>
        )}

        {/* Leads Virtualized List */}
        <div className="flex-1 min-h-0 flex flex-col p-6 relative">
          {isLoading ? (
            <div className="space-y-3">
              <TableSkeleton rows={5} />
            </div>
          ) : error ? (
            <div className="p-6 text-center text-destructive space-y-3">
              <p className="text-sm font-medium">Failed to load leads.</p>
              <button
                type="button"
                onClick={() => mutate()}
                className="px-3 py-1.5 rounded-lg border border-border text-xs font-semibold text-foreground hover:bg-muted transition-colors cursor-pointer"
              >
                Retry
              </button>
            </div>
          ) : leadList.length === 0 && (isValidating || search !== debouncedSearch) ? (
            <div className="space-y-3">
              <TableSkeleton rows={5} />
            </div>
          ) : leadList.length === 0 && (search.trim() || debouncedSearch.trim()) ? (
            <div className="py-16 flex flex-col items-center justify-center text-muted-foreground text-center">
              <Search size={28} className="opacity-20 mb-2" />
              <p className="text-sm font-medium">No matching leads</p>
              <p className="text-xs mt-1">No leads matched "{search || debouncedSearch}"</p>
              <button
                type="button"
                onClick={() => setSearch("")}
                className="mt-3 px-3 py-1.5 rounded-lg border border-border text-xs font-semibold text-foreground hover:bg-muted transition-colors cursor-pointer"
              >
                Clear search
              </button>
            </div>
          ) : leadList.length === 0 ? (
            <div className="py-20 flex flex-col items-center justify-center text-muted-foreground border-2 border-dashed border-border/50 rounded-xl bg-muted/10">
              <Users size={32} className="opacity-20 mb-3" />
              <p className="text-sm font-medium">No leads found in this list.</p>
              <p className="text-xs mt-1">This list is currently empty.</p>
            </div>
          ) : filteredLeads.length === 0 && (isValidating || search !== debouncedSearch) ? (
            <div className="space-y-3">
              <TableSkeleton rows={4} />
            </div>
          ) : filteredLeads.length === 0 ? (
            <div className="py-16 flex flex-col items-center justify-center text-muted-foreground text-center">
              <Search size={28} className="opacity-20 mb-2" />
              <p className="text-sm font-medium">No matching leads</p>
              <p className="text-xs mt-1">No leads matched "{search}"</p>
            </div>
          ) : (
            // PARANOIA FRAMEWORK: NEVER MAP MASSIVE ARRAYS DIRECTLY INTO THE DOM. ALWAYS USE VIRTUALIZATION TO PREVENT OOM CRASHES AT 10K+ SCALE.
            <div className="flex-1 min-h-0 w-full pb-16">
              <Virtuoso
                className="w-full h-full"
                data={filteredLeads}
                endReached={() => {
                  if (!isReachingEnd && !isLoadingMore && !isValidating) {
                    setSize(prev => prev + 1)
                  }
                }}
                components={{
                  Footer: () => (
                    <div className="py-4 text-center">
                      {isLoadingMore && (
                        <div className="flex items-center justify-center gap-2 text-xs text-muted-foreground">
                          <Loader2 size={14} className="animate-spin text-primary" />
                          <span>Loading more leads...</span>
                        </div>
                      )}
                      {isReachingEnd && leadList.length > 0 && (
                        <span className="text-[11px] text-muted-foreground">
                          All {leadList.length} leads loaded
                        </span>
                      )}
                    </div>
                  )
                }}
                itemContent={(_index, lead: any) => {
                  const isSelected = selectedIds.has(lead.id)
                  const leadFullName = `${lead.first_name || ''} ${lead.last_name || ''}`.trim() || 'lead'
                  return (
                    <div 
                      key={lead.id}
                      onClick={() => toggleLead(lead.id)}
                      className={`flex items-center gap-3.5 p-3.5 mb-2.5 mx-1 rounded-lg border transition-all group relative cursor-pointer ${
                        isSelected 
                          ? "border-primary/50 bg-primary/5 shadow-sm" 
                          : "border-border/60 bg-background hover:bg-muted/40 hover:border-border"
                      }`}
                    >
                      {/* Checkbox */}
                      <button
                        type="button"
                        aria-label={`Select ${leadFullName}`}
                        aria-pressed={isSelected}
                        onClick={(e) => { e.stopPropagation(); toggleLead(lead.id); }}
                        className="text-muted-foreground hover:text-primary transition-colors shrink-0 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                      >
                        {isSelected ? (
                          <CheckSquare size={16} className="text-primary" />
                        ) : (
                          <Square size={16} className="text-muted-foreground/50 group-hover:text-muted-foreground" />
                        )}
                      </button>

                      {/* Avatar */}
                      <div className="w-9 h-9 rounded-full bg-primary/10 text-primary flex items-center justify-center font-bold text-xs shrink-0">
                        {lead.first_name?.[0]}{lead.last_name?.[0]}
                        {!lead.first_name && <Users size={13} />}
                      </div>

                      {/* Info */}
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center justify-between">
                          <div className="flex items-center gap-2 truncate">
                            <p className="text-sm font-semibold text-foreground truncate">
                              {lead.first_name} {lead.last_name}
                            </p>
                            {lead.social_intent_score > 0 && (
                              <span className={`text-[11px] px-1.5 py-0.5 rounded-full font-bold uppercase tracking-wider shrink-0 ${
                                lead.social_intent_tier === 'HOT'
                                  ? 'bg-red-500/10 text-red-700 dark:text-red-400 border border-red-500/25'
                                  : lead.social_intent_tier === 'WARM'
                                  ? 'bg-amber-500/10 text-amber-700 dark:text-amber-400 border border-amber-500/25'
                                  : 'bg-blue-500/10 text-blue-700 dark:text-blue-400 border border-blue-500/25'
                              }`}>
                                {lead.social_intent_score} Intent
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-1.5">
                            {lead.enrollment_id && lead.campaign_id && (
                              <button
                                type="button"
                                aria-label={`View execution trace for ${leadFullName}`}
                                onClick={(e) => {
                                  e.stopPropagation()
                                  setSelectedLeadForTrace(lead)
                                }}
                                className="p-1 rounded text-primary hover:bg-primary/10 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                                title="View Execution DAG Trace"
                              >
                                <BrainCircuit size={14} />
                              </button>
                            )}
                            {lead.linkedin_url && (() => {
                              const safeUrl = getSafeDomainUrl(lead.linkedin_url);
                              if (!safeUrl) return null;
                              return (
                              <a 
                                href={safeUrl} 
                                target="_blank" 
                                rel="noopener noreferrer" 
                                aria-label={`Open LinkedIn profile for ${leadFullName}`}
                                onClick={(e) => e.stopPropagation()}
                                className="text-muted-foreground hover:text-primary transition-colors p-1 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                                title="Open LinkedIn Profile"
                              >
                                <Linkedin size={14} />
                              </a>
                              );
                            })()}
                          </div>
                        </div>
                        <p className="text-[11px] text-muted-foreground truncate mt-0.5">
                          {lead.job_title} {lead.company_name ? `at ${lead.company_name}` : ''}
                        </p>
                      </div>

                      {/* Single Delete */}
                      <button 
                        type="button"
                        aria-label={`Remove ${leadFullName} from list`}
                        onClick={(e) => { e.stopPropagation(); handleRemoveLead(lead.id); }}
                        className="opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 p-1.5 rounded-lg text-muted-foreground hover:text-destructive hover:bg-destructive/10 transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-destructive"
                        title="Remove from list"
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  )
                }}
              />
            </div>
          )}
        </div>

        {/* Sticky Batch Actions Dock (Transcript 1, Invention 2) */}
        <AnimatePresence>
          {selectedIds.size > 0 && (
            <motion.div
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 20 }}
              className="absolute bottom-4 left-6 right-6 z-20 p-3 bg-card/95 backdrop-blur-md border border-border shadow-2xl rounded-xl flex flex-wrap items-center justify-between gap-3"
            >
              <div className="flex items-center gap-2 pl-2">
                <span className="w-2 h-2 rounded-full bg-primary motion-safe:animate-pulse" />
                <span className="text-xs font-bold text-foreground">
                  {selectedIds.size} lead{selectedIds.size !== 1 ? 's' : ''} selected
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => setShowEnrollModal(true)}
                  className="px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold transition-all flex items-center gap-1.5 shadow-xs cursor-pointer"
                  title="Enroll selected leads into an outreach campaign"
                >
                  <Send size={13} />
                  <span>Enroll ({selectedIds.size})</span>
                </button>
                <button
                  type="button"
                  onClick={exportSelectedCsv}
                  className="px-3 py-1.5 rounded-lg border border-border text-xs font-semibold text-foreground hover:bg-muted transition-colors flex items-center gap-1.5 cursor-pointer"
                  title={!isPro && selectedIds.size > 25 ? "Free tier allows 25 export sample" : "Export Selected"}
                >
                  {!isPro && selectedIds.size > 25 ? <Lock size={12} className="text-amber-600 dark:text-amber-400" /> : <Download size={13} />}
                  <span>Export Selected {!isPro && selectedIds.size > 25 ? "(Pro Lock)" : ""}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setShowConfirmDelete(true)}
                  className="px-3.5 py-1.5 rounded-lg bg-destructive hover:bg-destructive/90 text-white text-xs font-bold transition-colors flex items-center gap-1.5 shadow-sm cursor-pointer"
                >
                  <Trash2 size={13} /> Remove ({selectedIds.size})
                </button>
                <button
                  type="button"
                  onClick={() => setSelectedIds(new Set())}
                  className="px-2 py-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
                >
                  Clear
                </button>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Batch Delete Confirmation Modal (Paranoia Framework Layer 1 & 2) */}
        <AnimatePresence>
          {showConfirmDelete && (
            <div 
              className="fixed inset-0 z-[100] flex items-center justify-center bg-background/80 backdrop-blur-sm p-4"
              role="dialog"
              aria-modal="true"
              aria-labelledby="confirm-batch-delete-title"
              onClick={() => !isBatchRemoving && setShowConfirmDelete(false)}
            >
              <motion.div
                ref={confirmModalRef}
                initial={{ opacity: 0, scale: 0.95 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0, scale: 0.95 }}
                onClick={(e) => e.stopPropagation()}
                className="bg-card border border-border shadow-2xl rounded-xl p-6 max-w-md w-full mx-4"
              >
                <div className="flex items-center gap-3 text-destructive mb-3">
                  <AlertTriangle size={24} />
                  <h3 id="confirm-batch-delete-title" className="text-lg font-bold text-foreground">Remove {selectedIds.size} Leads?</h3>
                </div>
                <p className="text-sm text-muted-foreground leading-relaxed mb-6">
                  Are you sure you want to remove <span className="font-semibold text-foreground">{selectedIds.size} leads</span> from <span className="font-semibold text-foreground">"{list.name}"</span>? This will not delete them from active campaigns.
                </p>
                <div className="flex items-center justify-end gap-3">
                  <button
                    type="button"
                    onClick={() => setShowConfirmDelete(false)}
                    disabled={isBatchRemoving}
                    className="px-4 py-2 rounded-lg border border-border text-sm font-semibold text-foreground hover:bg-muted/50 transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={handleBatchRemove}
                    disabled={isBatchRemoving}
                    className="px-4 py-2 rounded-lg bg-destructive hover:bg-destructive/90 text-sm font-bold text-white transition-colors shadow-md flex items-center gap-1.5 cursor-pointer disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-destructive"
                  >
                    {isBatchRemoving ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />}
                    <span>{isBatchRemoving ? "Removing..." : "Remove Leads"}</span>
                  </button>
                </div>
              </motion.div>
            </div>
          )}
        </AnimatePresence>

        {/* Lead Execution DAG Trace Drawer */}
        {selectedLeadForTrace && (
          <LeadTraceDrawer
            campaignId={selectedLeadForTrace.campaign_id}
            enrollmentId={selectedLeadForTrace.enrollment_id}
            leadName={`${selectedLeadForTrace.first_name || ''} ${selectedLeadForTrace.last_name || ''}`.trim() || 'Lead'}
            onClose={() => setSelectedLeadForTrace(null)}
          />
        )}

        {/* Campaign Enrollment Modal for Selected Leads */}
        <EnrollListInCampaignModal
          isOpen={showEnrollModal}
          onClose={() => setShowEnrollModal(false)}
          leadIds={Array.from(selectedIds)}
          listName={list.name}
          onSuccess={() => {
            setSelectedIds(new Set())
            mutate()
            mutateLists()
          }}
        />
      </motion.div>
    </div>
  )
}
