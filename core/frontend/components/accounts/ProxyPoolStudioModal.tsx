import React, { useState, useRef } from "react"
import useSWR from "swr"
import { motion, AnimatePresence, useReducedMotion } from "motion/react"
import {
  X, AlertTriangle, RefreshCw, Plus, CheckCircle2, Trash2
} from "lucide-react"
import { toast } from "sonner"
import { fetcher, fetchWithAuth } from "@/lib/apiClient"
import { usePaywall } from "@/contexts/PaywallContext"
import { useWorkspace } from "@/contexts/WorkspaceContext"
import { validateProxyConfigInput } from "@accounts/eiAccountsStore"
import { cn } from "@/lib/utils"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"

export type ProxyStatus =
  | "healthy"
  | "active"
  | "degraded"
  | "quarantined"
  | "auth_failed"
  | "quota_exceeded"
  | "rotating_flapping"
  | "banned"
  | "failed"
  | string

interface ProxyItem {
  id: string
  provider: string
  host: string
  port: number
  protocol: string
  username?: string
  status: ProxyStatus
  country_code?: string
  latency_ms?: number
  exit_ip?: string
  last_checked_at?: string
  quarantined_until?: string
  quarantine_reason?: string
  is_system?: boolean
  assigned_accounts_count?: number
}

interface ProxyPoolStudioModalProps {
  onClose: () => void
}

const PROXY_STATUS_LABEL: Record<string, { label: string; dot: string }> = {
  healthy: { label: "Healthy", dot: "bg-emerald-500" },
  active: { label: "Active", dot: "bg-emerald-500" },
  degraded: { label: "Slow", dot: "bg-amber-500" },
  quarantined: { label: "Paused", dot: "bg-amber-500" },
  rotating_flapping: { label: "Unstable IP", dot: "bg-amber-500" },
  auth_failed: { label: "Auth Error", dot: "bg-destructive" },
  quota_exceeded: { label: "Quota Full", dot: "bg-destructive" },
  banned: { label: "Blocked", dot: "bg-destructive" },
  failed: { label: "Offline", dot: "bg-destructive" },
}

export function ProxyPoolStudioModal({ onClose }: ProxyPoolStudioModalProps) {
  const prefersReducedMotion = useReducedMotion()
  const { activeWorkspaceId } = useWorkspace()
  const { data: proxies, error: proxiesError, mutate, isLoading } = useSWR<ProxyItem[]>(
    activeWorkspaceId ? ["/api/proxies", activeWorkspaceId] : "/api/proxies",
    (key: any) => fetcher(Array.isArray(key) ? key[0] : key)
  )
  const { data: billingData } = useSWR<{ tier?: string; tier_limits?: { can_use_custom_proxies?: boolean } }>(
    activeWorkspaceId ? ["/api/elein/workspaces/billing", activeWorkspaceId] : "/api/elein/workspaces/billing",
    (key: any) => fetcher(Array.isArray(key) ? key[0] : key)
  )
  const { openPaywall } = usePaywall()
  const tier = (billingData?.tier || "FREE").toUpperCase()
  const isFreeTier = billingData ? !(billingData.tier_limits?.can_use_custom_proxies ?? (tier !== "FREE")) : tier === "FREE"

  const [testingId, setTestingId] = useState<string | null>(null)
  const [isTestingAll, setIsTestingAll] = useState(false)
  const [isSyncingWebshare, setIsSyncingWebshare] = useState(false)
  const [showAddForm, setShowAddForm] = useState(false)

  const [host, setHost] = useState("")
  const [portInput, setPortInput] = useState("8080")
  const [protocol, setProtocol] = useState("http")
  const [username, setUsername] = useState("")
  const [password, setPassword] = useState("")
  const [provider, setProvider] = useState("custom")
  const [isPreflightTesting, setIsPreflightTesting] = useState(false)
  const [preflightResult, setPreflightResult] = useState<{ ok: boolean; latency_ms: number; exit_ip?: string; error?: string } | null>(null)
  const [isSubmitting, setIsSubmitting] = useState(false)

  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [proxyToDelete, setProxyToDelete] = useState<ProxyItem | null>(null)
  const [conflictError, setConflictError] = useState<string | null>(null)
  const modalRef = useRef<HTMLDivElement>(null)
  const isBusy = isSubmitting || isTestingAll || isSyncingWebshare || deletingId !== null

  React.useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation()
        if (isBusy) return
        if (proxyToDelete) {
          setProxyToDelete(null)
          setConflictError(null)
          return
        }
        if (showAddForm) {
          setShowAddForm(false)
          setPreflightResult(null)
          return
        }
        onClose()
        return
      }
      if (e.key === "Tab" && modalRef.current) {
        const focusables = Array.from(
          modalRef.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"]):not([disabled])'
          )
        ).filter((el) => el.offsetParent !== null)
        if (focusables.length === 0) return
        const first = focusables[0]
        const last = focusables[focusables.length - 1]
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault()
          last.focus()
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault()
          first.focus()
        }
      }
    }
    window.addEventListener("keydown", onKeyDown, true)
    return () => window.removeEventListener("keydown", onKeyDown, true)
  }, [proxyToDelete, showAddForm, onClose, isBusy])

  const handleTestProxy = async (id: string) => {
    setTestingId(id)
    try {
      const res = await fetchWithAuth(`/api/proxies/${id}/test`, { method: "POST" })
      const data = await res.json().catch(() => null)
      if (res.ok && data?.ok) {
        toast.success(`Proxy responded in ${data.latency_ms}ms`, {
          description: data.exit_ip ? `Exit IP: ${data.exit_ip}` : undefined
        })
      } else {
        toast.error(data?.error || data?.detail || `Connection timed out (HTTP ${res.status})`)
      }
      mutate()
    } catch (e: any) {
      toast.error(e?.message || "Failed to test proxy")
    } finally {
      setTestingId(null)
    }
  }

  const handleTestAll = async () => {
    if (!proxies || proxies.length === 0) return
    setIsTestingAll(true)
    let passed = 0
    let failed = 0

    const results = await Promise.allSettled(
      proxies.map(async (p) => {
        const res = await fetchWithAuth(`/api/proxies/${p.id}/test`, { method: "POST" })
        const data = await res.json().catch(() => null)
        return res.ok && Boolean(data?.ok)
      })
    )

    for (const r of results) {
      if (r.status === "fulfilled" && r.value) passed++
      else failed++
    }

    setIsTestingAll(false)
    mutate()
    toast.info(`Tested ${proxies.length}: ${passed} online, ${failed} failed`)
  }

  const handleDeleteProxy = async (id: string, force = false) => {
    setDeletingId(id)
    try {
      const res = await fetchWithAuth(`/api/proxies/${id}${force ? "?force=true" : ""}`, {
        method: "DELETE"
      })
      if (res.ok) {
        toast.success("Proxy removed")
        setProxyToDelete(null)
        setConflictError(null)
        mutate()
      } else {
        const err = await res.json().catch(() => null)
        const detail = err?.detail || "Failed to delete proxy"
        if (res.status === 409 || detail.includes("assigned to") || detail.includes("force=true")) {
          setConflictError(detail)
        } else {
          toast.error(detail)
          setProxyToDelete(null)
        }
      }
    } catch (e: any) {
      toast.error(e?.message || "Network error deleting proxy")
    } finally {
      setDeletingId(null)
    }
  }

  const handleSyncWebshare = async () => {
    setIsSyncingWebshare(true)
    try {
      const res = await fetchWithAuth("/api/proxies/sync/webshare", { method: "POST" })
      const data = await res.json().catch(() => null)
      if (res.ok) {
        toast.success(data?.synced ? `Synced ${data.synced} proxies` : (data?.message || "Pool updated"))
        mutate()
      } else {
        toast.error(data?.detail || data?.error || `Webshare sync failed (HTTP ${res.status})`)
      }
    } catch (e: any) {
      toast.error(e?.message || "Webshare sync failed")
    } finally {
      setIsSyncingWebshare(false)
    }
  }

  const validateProxyFields = () => {
    const validationError = validateProxyConfigInput({
      host,
      port: portInput,
      protocol,
      username,
      password,
    })
    if (validationError) {
      toast.error(validationError)
      return null
    }
    return {
      normalizedHost: host.trim().toLowerCase().replace(/^\[|\]$/g, ""),
    }
  }

  const handlePreflightTest = async () => {
    const check = validateProxyFields()
    if (!check) return
    setIsPreflightTesting(true)
    setPreflightResult(null)
    try {
      const res = await fetchWithAuth("/api/proxies/test-config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          host: check.normalizedHost || host.trim(),
          port: Number(portInput),
          protocol,
          username: username.trim() || undefined,
          password: password || undefined,
          provider
        })
      })
      const data = await res.json().catch(() => null)
      const normalized = data || { ok: false, latency_ms: 5000, error: `HTTP ${res.status} test failed` }
      setPreflightResult(normalized)
      if (res.ok && data?.ok) {
        toast.success(`Connected in ${data.latency_ms}ms`)
      } else {
        toast.error(data?.error || data?.detail || "Connection refused")
      }
    } catch (e: any) {
      setPreflightResult({ ok: false, latency_ms: 5000, error: e?.message || "Test failed" })
    } finally {
      setIsPreflightTesting(false)
    }
  }

  const handleCreateProxy = async (e: React.FormEvent) => {
    e.preventDefault()
    const check = validateProxyFields()
    if (!check) return
    setIsSubmitting(true)
    try {
      const res = await fetchWithAuth("/api/proxies", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          provider,
          host: check.normalizedHost || host.trim(),
          port: Number(portInput),
          protocol,
          username: username.trim() || undefined,
          password: password || undefined
        })
      })
      if (res.ok) {
        toast.success("Proxy saved")
        setShowAddForm(false)
        setHost("")
        setPortInput("8080")
        setUsername("")
        setPassword("")
        setPreflightResult(null)
        mutate()
      } else {
        const err = await res.json().catch(() => null)
        toast.error(err?.detail || err?.error || `Failed to save proxy (HTTP ${res.status})`)
      }
    } catch (e: any) {
      toast.error(e?.message || "Error saving proxy")
    } finally {
      setIsSubmitting(false)
    }
  }

  const safeProxies = Array.isArray(proxies) ? proxies : []
  const healthyCount = safeProxies.filter(p => p.status === "healthy" || p.status === "active").length
  const latencies = safeProxies.map(p => p.latency_ms).filter((l): l is number => typeof l === "number" && l > 0)
  const avgLatency = latencies.length > 0 ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length) : null

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="proxy-studio-title"
      onClick={() => { if (!isBusy) onClose() }}
      className="fixed inset-0 z-[120] flex items-center justify-center bg-black/60 backdrop-blur-xs p-4"
    >
      <motion.div
        ref={modalRef}
        initial={prefersReducedMotion ? { opacity: 1 } : { opacity: 0, scale: 0.98 }}
        animate={{ opacity: 1, scale: 1 }}
        exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.98 }}
        transition={{ duration: prefersReducedMotion ? 0 : 0.14 }}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-3xl rounded-xl bg-card border border-border shadow-2xl overflow-hidden flex flex-col max-h-[88dvh] text-foreground relative"
      >
        {/* Header */}
        <div className="px-6 py-5 border-b border-border flex items-center justify-between gap-4 shrink-0">
          <div className="min-w-0">
            <div className="flex items-center gap-2.5">
              <h2 id="proxy-studio-title" className="text-base font-semibold tracking-tight text-foreground">
                Proxies
              </h2>
              {safeProxies.length > 0 && (
                <span className="text-xs font-mono tabular-nums text-muted-foreground">
                  {healthyCount}/{safeProxies.length} online
                </span>
              )}
            </div>
            <p className="text-xs text-muted-foreground mt-0.5">
              Optional dedicated IPs. Without proxies, senders use your browser IP.
            </p>
          </div>
          <button
            type="button"
            onClick={() => { if (!isBusy) onClose() }}
            disabled={isBusy}
            aria-label="Close modal"
            className="h-8 w-8 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted flex items-center justify-center transition-colors cursor-pointer shrink-0 disabled:opacity-50"
          >
            <X size={16} />
          </button>
        </div>

        {/* Summary & Actions Bar */}
        <div className="px-6 py-3 border-b border-border bg-muted/20 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs shrink-0">
          <div className="flex items-center gap-4 tabular-nums text-muted-foreground">
            <span>
              Configured: <strong className="text-foreground font-medium">{safeProxies.length}</strong>
            </span>
            {avgLatency !== null && (
              <>
                <span>&middot;</span>
                <span>
                  Avg ping: <strong className="text-foreground font-medium">{avgLatency}ms</strong>
                </span>
              </>
            )}
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            {safeProxies.length > 0 && (
              <button
                type="button"
                onClick={handleTestAll}
                disabled={isTestingAll}
                className="h-7 px-2.5 rounded-md border border-border bg-background hover:bg-muted text-xs font-medium text-foreground inline-flex items-center gap-1.5 disabled:opacity-50 cursor-pointer transition-colors"
              >
                <RefreshCw size={11} className={isTestingAll ? "animate-spin" : ""} />
                <span>{isTestingAll ? "Testing..." : "Test All"}</span>
              </button>
            )}

            <button
              type="button"
              onClick={handleSyncWebshare}
              disabled={isSyncingWebshare}
              className="h-7 px-2.5 rounded-md border border-border bg-background hover:bg-muted text-xs font-medium text-foreground inline-flex items-center gap-1.5 disabled:opacity-50 cursor-pointer transition-colors"
            >
              <RefreshCw size={11} className={isSyncingWebshare ? "animate-spin" : ""} />
              <span>{isSyncingWebshare ? "Syncing..." : "Sync Webshare"}</span>
            </button>

            {!showAddForm && (
              <button
                type="button"
                onClick={() => {
                  if (isFreeTier) {
                    openPaywall({ featureName: "Custom Residential Proxies", minTier: "PRO" })
                    toast.info("Custom proxies require Growth Pro, Agency, or Enterprise.")
                    return
                  }
                  setShowAddForm(true)
                }}
                className="h-7 px-3 rounded-md bg-foreground hover:bg-foreground/90 text-background text-xs font-medium inline-flex items-center gap-1 transition-colors cursor-pointer"
              >
                <Plus size={12} />
                <span>Add Proxy</span>
              </button>
            )}
          </div>
        </div>

        {/* Body */}
        <div className="p-6 overflow-y-auto custom-scrollbar flex-1 space-y-4">
          <AnimatePresence>
            {showAddForm && (
              <motion.form
                initial={{ opacity: 0, height: 0 }}
                animate={{ opacity: 1, height: "auto" }}
                exit={{ opacity: 0, height: 0 }}
                onSubmit={handleCreateProxy}
                className="p-4 rounded-xl bg-muted/25 border border-border space-y-4 overflow-hidden"
              >
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-semibold text-foreground">New Proxy</h3>
                  <button
                    type="button"
                    onClick={() => { setShowAddForm(false); setPreflightResult(null) }}
                    className="text-xs text-muted-foreground hover:text-foreground cursor-pointer"
                  >
                    Cancel
                  </button>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 text-xs">
                  <div className="sm:col-span-2 space-y-1">
                    <label htmlFor="proxy-host-input" className="text-[11px] text-muted-foreground font-medium">Host / IP</label>
                    <input
                      id="proxy-host-input"
                      value={host}
                      onChange={e => { setHost(e.target.value); setPreflightResult(null) }}
                      placeholder="proxy.provider.com"
                      required
                      className="w-full h-8 px-2.5 rounded-md bg-background border border-border text-foreground focus:outline-none focus:ring-1 focus:ring-foreground/30 text-xs font-mono"
                    />
                  </div>

                  <div className="space-y-1">
                    <label htmlFor="proxy-port-input" className="text-[11px] text-muted-foreground font-medium">Port</label>
                    <input
                      id="proxy-port-input"
                      type="number"
                      value={portInput}
                      onChange={e => { setPortInput(e.target.value); setPreflightResult(null) }}
                      required
                      min={1}
                      max={65535}
                      className="w-full h-8 px-2.5 rounded-md bg-background border border-border text-foreground focus:outline-none focus:ring-1 focus:ring-foreground/30 text-xs font-mono"
                    />
                  </div>

                  <div className="space-y-1">
                    <label htmlFor="proxy-protocol-select" className="text-[11px] text-muted-foreground font-medium">Protocol</label>
                    <Select value={protocol} onValueChange={val => { setProtocol(val); setPreflightResult(null) }}>
                      <SelectTrigger id="proxy-protocol-select" className="w-full h-8 px-2.5 rounded-md bg-background border-border text-foreground text-xs">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="http">HTTP</SelectItem>
                        <SelectItem value="https">HTTPS</SelectItem>
                        <SelectItem value="socks5">SOCKS5</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>

                  <div className="space-y-1">
                    <label htmlFor="proxy-user-input" className="text-[11px] text-muted-foreground font-medium">Username</label>
                    <input
                      id="proxy-user-input"
                      value={username}
                      onChange={e => { setUsername(e.target.value); setPreflightResult(null) }}
                      placeholder="Optional"
                      className="w-full h-8 px-2.5 rounded-md bg-background border border-border text-foreground focus:outline-none focus:ring-1 focus:ring-foreground/30 text-xs font-mono"
                    />
                  </div>

                  <div className="space-y-1">
                    <label htmlFor="proxy-pass-input" className="text-[11px] text-muted-foreground font-medium">Password</label>
                    <input
                      id="proxy-pass-input"
                      type="password"
                      value={password}
                      onChange={e => { setPassword(e.target.value); setPreflightResult(null) }}
                      placeholder="Optional"
                      className="w-full h-8 px-2.5 rounded-md bg-background border border-border text-foreground focus:outline-none focus:ring-1 focus:ring-foreground/30 text-xs font-mono"
                    />
                  </div>

                  <div className="sm:col-span-2 space-y-1">
                    <label htmlFor="proxy-provider-input" className="text-[11px] text-muted-foreground font-medium">Label</label>
                    <input
                      id="proxy-provider-input"
                      value={provider}
                      onChange={e => { setProvider(e.target.value); setPreflightResult(null) }}
                      placeholder="Webshare, BrightData..."
                      className="w-full h-8 px-2.5 rounded-md bg-background border border-border text-foreground focus:outline-none focus:ring-1 focus:ring-foreground/30 text-xs"
                    />
                  </div>
                </div>

                {preflightResult && (
                  <div className={cn(
                    "px-3 py-2 rounded-lg border text-xs flex items-center gap-2",
                    preflightResult.ok
                      ? "border-border bg-background text-foreground"
                      : "border-destructive/30 bg-destructive/5 text-destructive"
                  )}>
                    {preflightResult.ok
                      ? <CheckCircle2 size={14} className="text-emerald-500 shrink-0" />
                      : <AlertTriangle size={14} className="shrink-0" />}
                    <span>
                      {preflightResult.ok
                        ? `Connected: ${preflightResult.latency_ms}ms${preflightResult.exit_ip ? ` · ${preflightResult.exit_ip}` : ""}`
                        : (preflightResult.error || "Connection timed out")}
                    </span>
                  </div>
                )}

                <div className="flex items-center justify-end gap-2">
                  <button
                    type="button"
                    onClick={handlePreflightTest}
                    disabled={isPreflightTesting || !host.trim()}
                    className="h-8 px-3 rounded-lg border border-border bg-background hover:bg-muted text-foreground text-xs font-medium inline-flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
                  >
                    <RefreshCw size={11} className={isPreflightTesting ? "animate-spin" : ""} />
                    <span>{isPreflightTesting ? "Testing..." : "Test"}</span>
                  </button>
                  <button
                    type="submit"
                    disabled={isSubmitting || !host.trim() || (preflightResult !== null && !preflightResult.ok)}
                    className="h-8 px-3.5 rounded-lg bg-foreground hover:bg-foreground/90 text-background text-xs font-medium disabled:opacity-50 cursor-pointer"
                  >
                    Save
                  </button>
                </div>
              </motion.form>
            )}
          </AnimatePresence>

          {proxiesError ? (
            <div className="p-4 rounded-xl border border-destructive/30 bg-destructive/5 flex items-center justify-between gap-3 text-xs text-destructive">
              <span>Failed to load proxy pool: {proxiesError.message || "Unexpected error"}</span>
              <button
                type="button"
                onClick={() => mutate()}
                className="h-7 px-2.5 rounded-md border border-destructive/30 bg-card text-foreground hover:bg-muted text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer shrink-0"
              >
                <RefreshCw size={11} />
                <span>Retry</span>
              </button>
            </div>
          ) : isLoading ? (
            <div className="py-12 text-center text-xs text-muted-foreground">Loading proxies...</div>
          ) : safeProxies.length === 0 ? (
            <div className="py-14 px-6 rounded-xl border border-border bg-background/40 text-center space-y-1">
              <p className="text-sm font-medium text-foreground">No proxies added</p>
              <p className="text-xs text-muted-foreground">
                Senders currently connect directly through your Chrome Extension IP.
              </p>
            </div>
          ) : (
            <div className="border border-border rounded-xl divide-y divide-border bg-card overflow-hidden">
              {safeProxies.map(p => {
                const isTesting = testingId === p.id
                const meta = PROXY_STATUS_LABEL[p.status] || { label: p.status, dot: "bg-muted-foreground" }

                return (
                  <div
                    key={p.id}
                    className="px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs hover:bg-muted/20 transition-colors"
                  >
                    <div className="flex items-start gap-3 min-w-0">
                      <span className={cn("size-2 rounded-full shrink-0 mt-1.5", meta.dot)} />
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-mono font-medium text-foreground">{p.host}:{p.port}</span>
                          <span className="text-[11px] uppercase text-muted-foreground">{p.protocol}</span>
                          {p.country_code && (
                            <span className="text-[11px] text-muted-foreground">&middot; {p.country_code}</span>
                          )}
                          {p.provider && (
                            <span className="text-[11px] text-muted-foreground">&middot; {p.provider}</span>
                          )}
                        </div>

                        <div className="flex items-center gap-2 mt-0.5 text-[11px] text-muted-foreground flex-wrap tabular-nums">
                          <span>{meta.label}</span>
                          <span>&middot;</span>
                          <span>IP {p.exit_ip || p.host}</span>
                          <span>&middot;</span>
                          <span>{p.latency_ms ? `${p.latency_ms}ms` : "Untested"}</span>
                          {p.assigned_accounts_count !== undefined && p.assigned_accounts_count > 0 && (
                            <>
                              <span>&middot;</span>
                              <span className="text-foreground">{p.assigned_accounts_count} bound</span>
                            </>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0 self-end sm:self-center">
                      <button
                        type="button"
                        onClick={() => handleTestProxy(p.id)}
                        disabled={isTesting || deletingId === p.id}
                        className="h-7 px-2.5 rounded-md border border-border bg-background hover:bg-muted text-foreground text-[11px] font-medium inline-flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
                      >
                        <RefreshCw size={11} className={isTesting ? "animate-spin" : ""} />
                        <span>{isTesting ? "Testing..." : "Test"}</span>
                      </button>

                      {!p.is_system && (
                        <button
                          type="button"
                          onClick={() => {
                            setConflictError(null)
                            setProxyToDelete(p)
                          }}
                          disabled={isTesting || deletingId === p.id}
                          aria-label={`Delete proxy ${p.host}:${p.port}`}
                          className="h-7 w-7 rounded-md text-muted-foreground hover:text-destructive hover:bg-destructive/10 inline-flex items-center justify-center disabled:opacity-50 cursor-pointer transition-colors"
                        >
                          <Trash2 size={13} />
                        </button>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>

        {/* Delete Confirmation */}
        <AnimatePresence>
          {proxyToDelete && (
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby="delete-proxy-title"
              onClick={() => {
                if (deletingId === null) {
                  setProxyToDelete(null)
                  setConflictError(null)
                }
              }}
              className="absolute inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-xs p-4"
            >
              <motion.div
                initial={{ opacity: 0, scale: 0.97 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0, scale: 0.97 }}
                onClick={(e) => e.stopPropagation()}
                className="w-full max-w-md rounded-xl bg-card border border-border p-5 shadow-xl text-foreground space-y-4"
              >
                <div className="flex items-start gap-3">
                  <AlertTriangle size={18} className="text-destructive shrink-0 mt-0.5" />
                  <div>
                    <h3 id="delete-proxy-title" className="text-sm font-semibold text-foreground">
                      {conflictError ? "Proxy Assigned to Senders" : `Remove ${proxyToDelete.host}:${proxyToDelete.port}?`}
                    </h3>
                    <p className="text-xs text-muted-foreground mt-1 leading-relaxed">
                      {conflictError || "Bound senders will revert to direct connection."}
                    </p>
                  </div>
                </div>

                <div className="flex justify-end gap-2">
                  <button
                    type="button"
                    disabled={deletingId !== null}
                    onClick={() => {
                      setProxyToDelete(null)
                      setConflictError(null)
                    }}
                    className="h-8 px-3 rounded-lg border border-border bg-background hover:bg-muted text-foreground text-xs font-medium cursor-pointer disabled:opacity-50"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={deletingId !== null}
                    onClick={() => handleDeleteProxy(proxyToDelete.id, Boolean(conflictError))}
                    className="h-8 px-3.5 rounded-lg bg-destructive hover:bg-destructive/90 text-white text-xs font-medium inline-flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
                  >
                    {deletingId === proxyToDelete.id ? (
                      <>
                        <RefreshCw size={11} className="animate-spin" />
                        <span>Removing...</span>
                      </>
                    ) : (
                      <span>{conflictError ? "Force Remove" : "Remove"}</span>
                    )}
                  </button>
                </div>
              </motion.div>
            </div>
          )}
        </AnimatePresence>
      </motion.div>
    </div>
  )
}
