import { useState, useMemo, useEffect, useRef, useCallback } from "react"
import { motion, useReducedMotion } from "motion/react"
import { Linkedin } from "../icons/Linkedin"
import {
  X, CheckCircle2, AlertCircle, ChevronDown,
  Terminal, Puzzle, ExternalLink, Lock,
  Clipboard, Loader2, RefreshCw
} from "lucide-react"
import { cn } from "@/lib/utils"
import { fetchWithAuth, fetcher } from "@/lib/apiClient"
import useSWR from "swr"
import { usePaywall } from "@/contexts/PaywallContext"
import { useWorkspace } from "@/contexts/WorkspaceContext"
import { useHRAccountsStore } from "@accounts/eiAccountsStore"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { toast } from "sonner"
import { useModalTrapAndStepper } from "@/hooks/useModalTrapAndStepper"

const CONNECT_STEPS = ["token", "extension"] as const
type ConnectTab = typeof CONNECT_STEPS[number]

interface ConnectModalProps {
  onClose: () => void
  onAdd: (account: any) => Promise<void> | void
}

export default function ConnectModal({ onClose, onAdd }: ConnectModalProps) {
  const prefersReducedMotion = useReducedMotion()
  const { activeWorkspaceId } = useWorkspace()
  const fetchAccounts = useHRAccountsStore((s) => s.fetchAccounts)

  const getSavedDraft = () => {
    try {
      sessionStorage.removeItem("elein_connect_modal_draft_cookie")
      localStorage.removeItem("elein_connect_modal_draft_cookie")

      const draft =
        sessionStorage.getItem("elein_connect_modal_draft") ||
        localStorage.getItem("elein_connect_modal_draft")
      if (draft) {
        const parsed = JSON.parse(draft)
        delete parsed.cookieInput
        return parsed
      }
    } catch {
      // Ignore storage errors
    }
    return null
  }

  const [activeTab, setActiveTab] = useState<"token" | "extension">(() => getSavedDraft()?.activeTab || "extension")
  const [cookieInput, setCookieInput] = useState("")
  const [name, setName] = useState(() => getSavedDraft()?.name || "")
  const [isWarmup, setIsWarmup] = useState(true)
  const [proxyId, setProxyId] = useState(() => getSavedDraft()?.proxyId || "auto")
  const [error, setError] = useState("")
  const [validating, setValidating] = useState(false)
  const [validated, setValidated] = useState<{ valid: boolean; profile_url?: string; name?: string } | null>(null)
  const [showGuide, setShowGuide] = useState(false)
  const [showAdvanced, setShowAdvanced] = useState(false)

  // Extension Integration States
  const [extensionDetected, setExtensionDetected] = useState(false)
  const [syncingExtension, setSyncingExtension] = useState(false)
  const [checkingExtension, setCheckingExtension] = useState(false)
  const showProxyControls = import.meta.env.VITE_ENABLE_EXPERIMENTAL_STUDIOS === "true"
  const extensionStoreUrl = (import.meta.env.VITE_CHROME_EXTENSION_URL || "").trim()
  const [extensionLinkedInStatus, setExtensionLinkedInStatus] = useState<{
    loggedIn?: boolean
    cookiesCount?: number
    profile?: { name?: string; headline?: string; avatarUrl?: string }
  } | null>(null)

  const activeControllerRef = useRef<AbortController | null>(null)
  const syncTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const recheckTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastCloseAttemptRef = useRef<number>(0)

  // Stable refs for window bridge handler so typing never rebinds listeners
  const isWarmupRef = useRef(isWarmup)
  const proxyIdRef = useRef(proxyId)
  const activeWorkspaceIdRef = useRef(activeWorkspaceId)
  const onCloseRef = useRef(onClose)
  const fetchAccountsRef = useRef(fetchAccounts)

  isWarmupRef.current = isWarmup
  proxyIdRef.current = proxyId
  activeWorkspaceIdRef.current = activeWorkspaceId
  onCloseRef.current = onClose
  fetchAccountsRef.current = fetchAccounts

  const clearSyncTimeout = useCallback(() => {
    if (syncTimeoutRef.current) {
      clearTimeout(syncTimeoutRef.current)
      syncTimeoutRef.current = null
    }
  }, [])

  // Listen for bi-directional messages from the Ele-in Chrome Extension Content Bridge
  useEffect(() => {
    const handleBridgeMessage = async (event: MessageEvent) => {
      if (event.source !== window || event.origin !== window.location.origin) return
      if (!event.data || event.data.source !== "elein-extension") return

      if (event.data.type === "EXTENSION_READY" || event.data.type === "PONG_EXTENSION") {
        setExtensionDetected(true)
        window.postMessage({ source: "elein-webapp", type: "CHECK_LINKEDIN_STATUS" }, window.location.origin)
      }

      if (event.data.type === "LINKEDIN_STATUS_RESULT") {
        setExtensionLinkedInStatus(event.data.payload)
      }

      if (event.data.type === "SYNC_RESULT") {
        clearSyncTimeout()
        setSyncingExtension(false)
        if (event.data.payload?.success) {
          const rawSyncedId = event.data.payload.account_id
          const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
          const syncedId = typeof rawSyncedId === "string" && uuidRegex.test(rawSyncedId.trim()) ? rawSyncedId.trim() : undefined
          const syncedName = event.data.payload.name || "LinkedIn Account"
          const selectedProxy = proxyIdRef.current && proxyIdRef.current !== "auto" ? proxyIdRef.current : undefined
          const selectedWarmup = isWarmupRef.current

          // Apply optional proxy/warmup choices directly to the synced account (never POST cookieJson: "[]")
          if (syncedId) {
            const safeSyncedId = encodeURIComponent(syncedId)
            try {
              if (selectedProxy) {
                const proxyRes = await fetchWithAuth(`/api/elein/accounts/${safeSyncedId}`, {
                  method: "PATCH",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ proxy_id: selectedProxy }),
                })
                if (!proxyRes.ok) {
                  toast.warning("Account synced, but proxy assignment could not be applied.")
                }
              }
              if (!selectedWarmup) {
                await fetchWithAuth(`/api/elein/accounts/${safeSyncedId}/warmup`, {
                  method: "PATCH",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ is_warmup: false }),
                })
              }
            } catch {
              toast.warning("Account synced, but optional settings could not be applied.")
            }
          }

          await fetchAccountsRef.current(activeWorkspaceIdRef.current)
          toast.success(`Successfully connected ${syncedName}!`)
          try {
            sessionStorage.removeItem("elein_connect_modal_draft")
            localStorage.removeItem("elein_connect_modal_draft")
          } catch {
            // Ignore storage errors
          }
          if (closeTimerRef.current) clearTimeout(closeTimerRef.current)
          closeTimerRef.current = setTimeout(() => onCloseRef.current(), 600)
        } else {
          setError(event.data.payload?.error || "Extension sync failed. Please ensure you are logged into LinkedIn.")
        }
      }
    }

    const pingExtension = () => {
      window.postMessage({ source: "elein-webapp", type: "PING_EXTENSION" }, window.location.origin)
    }
    const handleWindowFocus = () => pingExtension()

    window.addEventListener("message", handleBridgeMessage)
    window.addEventListener("focus", handleWindowFocus)
    pingExtension()
    const pTimer = setTimeout(pingExtension, 400)

    return () => {
      window.removeEventListener("message", handleBridgeMessage)
      window.removeEventListener("focus", handleWindowFocus)
      clearTimeout(pTimer)
    }
  }, [clearSyncTimeout])

  const handleExtensionSync = async () => {
    if (syncingExtension) return
    try {
      setSyncingExtension(true)
      setError("")

      const res = await fetchWithAuth("/api/elein/accounts/extension-credentials", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      })

      if (!res.ok) {
        const errJson = await res.json().catch(() => null)
        throw new Error(errJson?.detail || "Failed to generate extension pairing credentials.")
      }

      const creds = await res.json().catch(() => null)
      if (!creds) {
        throw new Error("Invalid extension pairing response from server.")
      }

      clearSyncTimeout()
      syncTimeoutRef.current = setTimeout(() => {
        setSyncingExtension(false)
        setError("Extension sync timed out after 45s. Verify the Ele-in extension is active and signed into LinkedIn.")
      }, 45000)

      window.postMessage(
        {
          source: "elein-webapp",
          type: "INITIATE_SYNC",
          payload: {
            apiKey: creds.api_key,
            workspaceId: creds.workspace_id,
            workspaceName: creds.workspace_name,
            apiBaseUrl: creds.api_base_url,
            accountName: name.trim() || undefined,
          },
        },
        window.location.origin
      )
    } catch (err: any) {
      clearSyncTimeout()
      setSyncingExtension(false)
      setError(err?.message || "Failed to initiate extension synchronization.")
    }
  }

  useEffect(() => {
    return () => {
      if (activeControllerRef.current) {
        activeControllerRef.current.abort()
      }
      clearSyncTimeout()
      if (closeTimerRef.current) clearTimeout(closeTimerRef.current)
      if (recheckTimerRef.current) clearTimeout(recheckTimerRef.current)
    }
  }, [clearSyncTimeout])

  const wsKey = activeWorkspaceId || "default"
  const { data: proxies } = useSWR(
    showProxyControls ? ["/api/elein/proxies/health", wsKey] : null,
    ([url]: [string, string]) => fetcher(url)
  )
  const safeProxies = Array.isArray(proxies) ? proxies : []
  const { data: billing } = useSWR<{ tier?: string; tier_limits?: { can_use_custom_proxies?: boolean } }>(
    ["/api/elein/workspaces/billing", wsKey],
    ([url]: [string, string]) => fetcher(url)
  )

  const handleRecheckExtension = () => {
    setCheckingExtension(true)
    window.postMessage({ source: "elein-webapp", type: "PING_EXTENSION" }, window.location.origin)
    if (recheckTimerRef.current) clearTimeout(recheckTimerRef.current)
    recheckTimerRef.current = setTimeout(() => {
      setCheckingExtension(false)
    }, 900)
  }
  const { openPaywall } = usePaywall()
  const isProxyLocked = Boolean(billing && !billing.tier_limits?.can_use_custom_proxies)

  useEffect(() => {
    try {
      const payload = JSON.stringify({
        activeTab,
        name,
        proxyId,
      })
      sessionStorage.setItem("elein_connect_modal_draft", payload)
      localStorage.setItem("elein_connect_modal_draft", payload)
    } catch {
      // Ignore storage errors
    }
  }, [activeTab, name, proxyId])

  const isFormDirty = Boolean(
    cookieInput.trim() ||
    name.trim() ||
    (proxyId && proxyId !== "auto") ||
    !isWarmup
  )

  const handleRequestClose = () => {
    if (validating || syncingExtension) return
    if (isFormDirty) {
      const now = Date.now()
      if (now - lastCloseAttemptRef.current > 2500) {
        lastCloseAttemptRef.current = now
        toast.warning("Unsaved account data. Click close again to discard and exit.")
        return
      }
    }
    onClose()
  }

  const handlePrimarySubmit = () => {
    if (parsedCookieInfo?.valid && !validating) {
      handleValidateAndConnect()
    }
  }

  const { containerRef, handleBackdropClick } = useModalTrapAndStepper<ConnectTab>({
    isOpen: true,
    onClose,
    steps: CONNECT_STEPS,
    currentStep: activeTab,
    onStepChange: (tab) => {
      setActiveTab(tab)
      setError("")
    },
    onSubmit: handlePrimarySubmit,
    isLoading: validating || syncingExtension,
    isSubmitting: validating || syncingExtension,
    isDirty: isFormDirty,
    onDirtyDismissPrevented: () => {
      toast.warning("Unsaved account data. Press Esc or click outside again to discard.")
    },
  })

  // ─── Three-Layer Paranoia: Client-side Cookie Normalizer & Live Format Sniffer ───
  const parsedCookieInfo = useMemo(() => {
    if (!cookieInput.trim()) return null
    let cleaned = cookieInput.trim()
    if (cleaned.startsWith("```")) {
      cleaned = cleaned.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim()
    }

    try {
      const parsed = JSON.parse(cleaned)
      if (Array.isArray(parsed)) {
        const hasLiAt = parsed.some((c: any) => c.name === "li_at" && c.value)
        if (!hasLiAt) {
          return {
            valid: false,
            warning: "JSON array detected, but missing 'li_at' cookie. Make sure you exported from linkedin.com.",
            normalized: cleaned,
            type: "json_missing_li_at",
          }
        }
        return {
          valid: true,
          badge: `Valid EditThisCookie JSON export (${parsed.length} cookies, li_at verified)`,
          normalized: cleaned,
          type: "json_array",
          count: parsed.length,
        }
      }
      if (typeof parsed === "object" && parsed !== null) {
        if (parsed.name === "li_at" && parsed.value) {
          const arr = [
            parsed,
            { domain: ".linkedin.com", name: "JSESSIONID", value: '"ajax:0123456789012345678"', path: "/", secure: true },
          ]
          return {
            valid: true,
            badge: "Single cookie object normalized to session array",
            normalized: JSON.stringify(arr),
            type: "single_object",
          }
        }
        if (parsed.li_at) {
          const arr = [
            { domain: ".linkedin.com", name: "li_at", value: String(parsed.li_at), path: "/", secure: true, httpOnly: true },
            { domain: ".linkedin.com", name: "JSESSIONID", value: parsed.JSESSIONID ? String(parsed.JSESSIONID) : '"ajax:0123456789012345678"', path: "/", secure: true },
          ]
          return {
            valid: true,
            badge: "Key-value dictionary normalized to session array",
            normalized: JSON.stringify(arr),
            type: "dict",
          }
        }
      }
    } catch {
      // Non-JSON formats handled below
    }

    if (cleaned.includes("li_at=")) {
      const matches = Array.from(cleaned.matchAll(/([a-zA-Z0-9_-]+)=([^;,\s]+)/g)) as RegExpExecArray[]
      if (matches.length > 0) {
        const cookies = matches.map(([_, cName, val]) => ({
          domain: ".linkedin.com",
          name: cName,
          value: (val || "").replace(/^["']|["']$/g, ""),
          path: "/",
          secure: true,
          httpOnly: cName === "li_at",
        }))
        const hasLiAt = cookies.some((c: any) => c.name === "li_at")
        if (hasLiAt) {
          return {
            valid: true,
            badge: `Extracted ${cookies.length} cookies from header format`,
            normalized: JSON.stringify(cookies),
            type: "cookie_header",
          }
        }
      }
    }

    const token = cleaned.replace(/^["']|["']$/g, "").trim()
    if (token.length >= 20 && !token.includes("{") && !token.includes("[")) {
      const arr = [
        { domain: ".linkedin.com", name: "li_at", value: token, path: "/", secure: true, httpOnly: true },
        { domain: ".linkedin.com", name: "JSESSIONID", value: '"ajax:0123456789012345678"', path: "/", secure: true, httpOnly: false },
      ]
      return {
        valid: true,
        badge: `Raw li_at token detected (${token.length} chars) - auto-formatted`,
        normalized: JSON.stringify(arr),
        type: "raw_token",
      }
    }

    if (token.length > 0 && token.length < 20) {
      return {
        valid: false,
        warning: `Cookie value is too short (${token.length} chars). Real LinkedIn li_at tokens are typically 150+ chars.`,
        normalized: cleaned,
        type: "too_short",
      }
    }

    return {
      valid: false,
      error: "Unrecognized format. Paste your raw li_at token or EditThisCookie JSON export.",
      normalized: cleaned,
      type: "invalid",
    }
  }, [cookieInput])

  const handleValidateAndConnect = async () => {
    if (!parsedCookieInfo?.valid) {
      setError(parsedCookieInfo?.warning || parsedCookieInfo?.error || "Please enter valid LinkedIn session cookies.")
      return
    }

    const payloadJson = parsedCookieInfo.normalized
    setValidating(true)
    setError("")
    setValidated(null)

    const controller = new AbortController()
    activeControllerRef.current = controller
    const timer = setTimeout(() => controller.abort(), 25000)
    const resolvedProxyId = proxyId && proxyId !== "auto" ? proxyId : undefined

    try {
      const res = await fetchWithAuth("/api/elein/accounts/validate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session_cookies_json: payloadJson, proxy_id: resolvedProxyId }),
        signal: controller.signal,
      })
      clearTimeout(timer)
      activeControllerRef.current = null

      if (!res.ok) {
        const errPayload = await res.json().catch(() => null)
        throw new Error(errPayload?.detail || errPayload?.error || `Validation failed (HTTP ${res.status}).`)
      }

      const result = await res.json().catch(() => null)
      if (!result) {
        throw new Error("Invalid validation response from server.")
      }

      if (!result.valid) {
        setValidating(false)
        setValidated({ valid: false })
        if (result.error && (result.error.includes("302") || result.error.includes("redirect"))) {
          setError("LinkedIn session expired or was revoked (HTTP 302 redirect). Please log in to linkedin.com in your browser, copy a fresh li_at cookie, and paste it again.")
        } else {
          setError(result.error || "Cookie session is invalid or expired. Please refresh linkedin.com and re-copy cookies.")
        }
        return
      }

      setValidated(result)
      const accountName = name.trim() || result.name || "LinkedIn Account"
      const profileUrl = result.profile_url || ""

      const account = {
        name: accountName,
        profileUrl,
        cookieJson: payloadJson,
        isWarmup,
        dailyLimit: 20,
        messageLimit: 40,
        sent: 0,
        warmupTargetDays: 30,
        warmupMaxConnections: 20,
        warmupMaxMessages: 40,
        proxyId: resolvedProxyId,
      }

      await onAdd(account)
      try {
        sessionStorage.removeItem("elein_connect_modal_draft")
        localStorage.removeItem("elein_connect_modal_draft")
      } catch {
        // Ignore storage errors
      }
      setValidating(false)

      if (closeTimerRef.current) clearTimeout(closeTimerRef.current)
      closeTimerRef.current = setTimeout(() => onClose(), 600)
    } catch (e: any) {
      clearTimeout(timer)
      setValidating(false)
      setValidated(null)
      if (e?.name === "AbortError") {
        setError("Validation timed out after 25s. The proxy tunnel or LinkedIn took too long to respond.")
      } else {
        setError(e?.message || "Failed to reach server. Please check your network connection.")
      }
    }
  }

  const handlePasteClipboard = async () => {
    try {
      const text = await navigator.clipboard.readText()
      if (text) {
        setCookieInput(text.trim())
        setError("")
        setValidated(null)
      }
    } catch {
      const textarea = document.getElementById("cookie-input-field")
      textarea?.focus()
    }
  }

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/50 backdrop-blur-sm p-4 animate-in fade-in duration-200"
      onClick={handleBackdropClick}
    >
      <motion.div
        ref={containerRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="connect-account-title"
        initial={prefersReducedMotion ? { opacity: 1 } : { opacity: 0, scale: 0.97, y: 8 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.97, y: 8 }}
        transition={{ duration: prefersReducedMotion ? 0 : 0.18, ease: "easeOut" }}
        className="w-full max-w-md outline-none"
      >
        <div className="rounded-2xl bg-card border border-border text-card-foreground shadow-2xl overflow-hidden flex flex-col max-h-[calc(100vh-2rem)]">
          {/* Header */}
          <div className="p-6 pb-4 border-b border-border flex items-center justify-between">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-xl bg-primary/10 flex items-center justify-center text-primary shrink-0">
                <Linkedin size={20} />
              </div>
              <div>
                <h2 id="connect-account-title" className="text-base font-semibold tracking-tight text-foreground">
                  Connect LinkedIn
                </h2>
                <p className="text-xs text-muted-foreground mt-0.5">
                  Link your account to start outreach.
                </p>
              </div>
            </div>

            <button
              type="button"
              aria-label="Close modal"
              disabled={validating || syncingExtension}
              onClick={handleRequestClose}
              className="w-8 h-8 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted flex items-center justify-center transition-colors cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-primary/50 disabled:opacity-50"
            >
              <X size={16} />
            </button>
          </div>

          {/* Modal Body */}
          <div className="p-6 space-y-4 overflow-y-auto custom-scrollbar">
            {/* Method Switcher */}
            <div role="tablist" aria-label="Connection methods" className="flex p-1 bg-muted/50 rounded-xl border border-border/50 text-xs font-medium">
              <button
                type="button"
                role="tab"
                id="tab-extension"
                aria-controls="panel-extension"
                aria-selected={activeTab === "extension"}
                tabIndex={activeTab === "extension" ? 0 : -1}
                onClick={() => { setActiveTab("extension"); setError("") }}
                className={cn(
                  "flex-1 py-1.5 px-3 rounded-lg text-center transition-all cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-primary/50",
                  activeTab === "extension"
                    ? "bg-card text-foreground font-semibold shadow-xs"
                    : "text-muted-foreground hover:text-foreground"
                )}
              >
                1-Click Extension
              </button>

              <button
                type="button"
                role="tab"
                id="tab-token"
                aria-controls="panel-token"
                aria-selected={activeTab === "token"}
                tabIndex={activeTab === "token" ? 0 : -1}
                onClick={() => { setActiveTab("token"); setError("") }}
                className={cn(
                  "flex-1 py-1.5 px-3 rounded-lg text-center transition-all cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-primary/50",
                  activeTab === "token"
                    ? "bg-card text-foreground font-semibold shadow-xs"
                    : "text-muted-foreground hover:text-foreground"
                )}
              >
                Advanced: Manual Cookie
              </button>
            </div>

            {/* TAB 1: Session Cookie */}
            {activeTab === "token" && (
              <div id="panel-token" role="tabpanel" aria-labelledby="tab-token" className="space-y-4">
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <label htmlFor="cookie-input-field" className="text-xs font-medium text-foreground">
                      Session Cookie (li_at)
                    </label>
                    <button
                      type="button"
                      onClick={handlePasteClipboard}
                      className="text-xs font-medium text-primary hover:text-primary/80 flex items-center gap-1 transition-colors cursor-pointer"
                    >
                      <Clipboard size={12} />
                      <span>Paste</span>
                    </button>
                  </div>

                  <textarea
                    id="cookie-input-field"
                    value={cookieInput}
                    onChange={(e) => { setCookieInput(e.target.value); setError(""); setValidated(null) }}
                    rows={3}
                    placeholder="Paste your li_at cookie value here..."
                    className="w-full rounded-xl bg-background border border-border px-3.5 py-2.5 text-xs font-mono text-foreground placeholder:font-sans placeholder:text-muted-foreground/80 focus:outline-none focus:ring-1 focus:ring-primary focus:border-primary resize-none transition-all"
                  />

                  {parsedCookieInfo && (
                    <div
                      className={cn(
                        "text-xs px-2.5 py-1.5 rounded-lg flex items-center gap-2 font-medium transition-all",
                        parsedCookieInfo.valid
                          ? "bg-[var(--success)]/10 text-[var(--success)] border border-[var(--success)]/20"
                          : parsedCookieInfo.warning
                            ? "bg-[var(--warning)]/10 text-[var(--warning)] border border-[var(--warning)]/20"
                            : "bg-destructive/10 text-destructive border border-destructive/20"
                      )}
                    >
                      {parsedCookieInfo.valid ? (
                        <>
                          <CheckCircle2 size={13} className="shrink-0" />
                          <span>Session cookie verified</span>
                        </>
                      ) : (
                        <>
                          <AlertCircle size={13} className="shrink-0" />
                          <span>{parsedCookieInfo.warning || parsedCookieInfo.error}</span>
                        </>
                      )}
                    </div>
                  )}
                </div>

                <div>
                  <button
                    type="button"
                    aria-expanded={showGuide}
                    onClick={() => setShowGuide(!showGuide)}
                    className="text-xs text-muted-foreground hover:text-foreground flex items-center gap-1 transition-colors cursor-pointer"
                  >
                    <span>How do I find my cookie?</span>
                    <ChevronDown size={12} className={cn("transition-transform duration-200", showGuide && "rotate-180")} />
                  </button>

                  {showGuide && (
                    <div className="mt-2.5 p-3 rounded-xl bg-muted/40 border border-border/60 text-xs text-muted-foreground space-y-1.5 leading-relaxed">
                      <p><strong className="text-foreground">1.</strong> Open <a href="https://www.linkedin.com" target="_blank" rel="noreferrer" className="text-primary hover:underline">linkedin.com</a> in your browser.</p>
                      <p><strong className="text-foreground">2.</strong> Press <kbd className="px-1 py-0.5 rounded bg-muted border border-border font-mono text-[11px] text-foreground">F12</kbd> (or right click &gt; Inspect) &gt; Application tab &gt; Cookies.</p>
                      <p><strong className="text-foreground">3.</strong> Double-click the value for <code className="text-primary font-mono font-semibold">li_at</code>, copy, and paste it above.</p>
                    </div>
                  )}
                </div>

                <div>
                  <button
                    type="button"
                    aria-expanded={showAdvanced}
                    onClick={() => setShowAdvanced(!showAdvanced)}
                    className="text-[11px] text-muted-foreground hover:text-foreground flex items-center gap-1 transition-colors cursor-pointer"
                  >
                    <span>{showProxyControls ? "Advanced options (Proxy & Label)" : "Account label & warmup options"}</span>
                    <ChevronDown size={11} className={cn("transition-transform duration-200", showAdvanced && "rotate-180")} />
                  </button>

                  {showAdvanced && (
                    <div className="mt-2.5 p-3 rounded-xl bg-muted/20 border border-border/60 space-y-3">
                      <div className="space-y-1">
                        <label htmlFor="connect-account-label" className="text-xs font-medium text-foreground">
                          Account Label (Optional)
                        </label>
                        <input
                          id="connect-account-label"
                          value={name}
                          onChange={(e) => setName(e.target.value)}
                          placeholder="Auto-detected from LinkedIn"
                          className="w-full rounded-lg bg-background border border-border px-3 py-1.5 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-primary"
                        />
                      </div>

                      {showProxyControls && (
                        <div className="space-y-1">
                          <label htmlFor="connect-proxy-select" className="text-xs font-medium text-foreground flex items-center justify-between">
                            <span>Residential Proxy</span>
                            <span className="text-[11px] text-muted-foreground">Auto-assigned</span>
                          </label>
                          <Select
                            value={proxyId || "auto"}
                            onValueChange={(val) => {
                              if (val !== "auto" && isProxyLocked) {
                                openPaywall({ featureName: "Custom Residential Proxy Rotation", minTier: "PRO" })
                                setProxyId("auto")
                                return
                              }
                              setProxyId(val)
                            }}
                          >
                            <SelectTrigger id="connect-proxy-select" className="w-full bg-background border-border px-3 py-1.5 text-xs text-foreground h-8 rounded-lg">
                              <SelectValue placeholder="Auto-Assign Proxy" />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="auto">Auto-Assign Proxy (Default)</SelectItem>
                              {safeProxies.map((p: any) => (
                                <SelectItem key={p.id} value={p.id}>
                                  {p.provider || "Residential"} - {p.country_code || "US"} ({p.host})
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                      )}

                      <label className="flex items-center gap-2 text-xs text-muted-foreground cursor-pointer pt-1">
                        <input
                          type="checkbox"
                          checked={isWarmup}
                          onChange={(e) => setIsWarmup(e.target.checked)}
                          className="w-3.5 h-3.5 rounded border-border text-primary focus:ring-primary cursor-pointer"
                        />
                        <span>Enable safe warmup ramp</span>
                      </label>
                    </div>
                  )}
                </div>

                {error && (
                  <div className="flex items-center gap-2 p-2.5 rounded-xl bg-destructive/10 border border-destructive/20 text-destructive text-xs">
                    <AlertCircle size={14} className="shrink-0" />
                    <p className="font-medium leading-relaxed">{error}</p>
                  </div>
                )}

                {validated?.valid && (
                  <div className="flex items-center gap-2.5 p-2.5 rounded-xl bg-[var(--success)]/10 border border-[var(--success)]/20 text-[var(--success)] text-xs">
                    <CheckCircle2 size={15} className="shrink-0" />
                    <span className="font-semibold">{validated.name ? `Connected as ${validated.name}` : "Account Connected"}</span>
                  </div>
                )}

                <button
                  type="button"
                  onClick={handleValidateAndConnect}
                  disabled={validating || !parsedCookieInfo?.valid}
                  className="w-full py-2.5 rounded-xl bg-primary hover:bg-primary/90 text-primary-foreground text-xs font-semibold transition-all shadow-xs disabled:bg-muted disabled:text-muted-foreground disabled:hover:bg-muted disabled:cursor-not-allowed cursor-pointer flex items-center justify-center gap-2"
                >
                  {validating ? (
                    <>
                      <Loader2 size={14} className="animate-spin" />
                      <span>Connecting account...</span>
                    </>
                  ) : (
                    <span>Connect Account</span>
                  )}
                </button>
              </div>
            )}

            {/* TAB 2: Chrome Extension */}
            {activeTab === "extension" && (
              <div id="panel-extension" role="tabpanel" aria-labelledby="tab-extension" className="space-y-4 py-1">
                {extensionDetected ? (
                  <div className="p-4 rounded-xl bg-card border border-border space-y-3.5 shadow-xs">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2 text-foreground font-semibold text-xs">
                        <Puzzle size={14} className="text-primary" />
                        <span>Extension Connected</span>
                      </div>
                      <span className="px-2 py-0.5 rounded-md bg-[var(--success)]/10 text-[var(--success)] text-[11px] font-semibold flex items-center gap-1 border border-[var(--success)]/20">
                        <span className="w-1.5 h-1.5 rounded-full bg-[var(--success)]" />
                        Ready
                      </span>
                    </div>

                    <div className="p-3 rounded-xl bg-muted/40 border border-border/60 text-xs">
                      {extensionLinkedInStatus?.loggedIn ? (
                        <div className="space-y-1">
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2 text-foreground font-semibold min-w-0">
                              <CheckCircle2 size={14} className="text-[var(--success)] shrink-0" />
                              <span className="truncate">
                                {extensionLinkedInStatus.profile?.name
                                  ? `Connect as ${extensionLinkedInStatus.profile.name}`
                                  : "LinkedIn account detected"}
                              </span>
                            </div>
                            <a
                              href="https://www.linkedin.com/m/logout"
                              target="_blank"
                              rel="noreferrer"
                              className="text-[11px] text-muted-foreground hover:text-primary transition-colors cursor-pointer shrink-0"
                            >
                              Switch account →
                            </a>
                          </div>
                          {extensionLinkedInStatus.profile?.headline && (
                            <p className="text-[11px] text-muted-foreground truncate pl-5">
                              {extensionLinkedInStatus.profile.headline}
                            </p>
                          )}
                        </div>
                      ) : (
                        <div className="flex items-center justify-between">
                          <div className="flex items-center gap-2 text-muted-foreground font-medium">
                            <AlertCircle size={14} className="shrink-0 text-muted-foreground" />
                            <span>No LinkedIn account detected</span>
                          </div>
                          <a
                            href="https://www.linkedin.com"
                            target="_blank"
                            rel="noreferrer"
                            className="text-[11px] text-primary hover:underline font-medium cursor-pointer"
                          >
                            Sign in →
                          </a>
                        </div>
                      )}
                    </div>

                    {error && (
                      <div className="flex items-center gap-2 p-2.5 rounded-xl bg-destructive/10 border border-destructive/20 text-destructive text-xs">
                        <AlertCircle size={14} className="shrink-0" />
                        <p className="font-medium leading-relaxed">{error}</p>
                      </div>
                    )}

                    {extensionLinkedInStatus?.loggedIn ? (
                      <button
                        type="button"
                        onClick={handleExtensionSync}
                        disabled={syncingExtension}
                        className="w-full py-2.5 rounded-xl bg-primary hover:bg-primary/90 text-primary-foreground text-xs font-semibold transition-all shadow-xs disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer flex items-center justify-center gap-2"
                      >
                        {syncingExtension ? (
                          <>
                            <Loader2 size={14} className="animate-spin" />
                            <span>Connecting...</span>
                          </>
                        ) : (
                          <span>
                            {extensionLinkedInStatus.profile?.name
                              ? `Connect as ${extensionLinkedInStatus.profile.name.split(" ")[0]} →`
                              : "Connect Account →"}
                          </span>
                        )}
                      </button>
                    ) : (
                      <a
                        href="https://www.linkedin.com"
                        target="_blank"
                        rel="noreferrer"
                        className="w-full py-2.5 rounded-xl bg-primary hover:bg-primary/90 text-primary-foreground text-xs font-semibold transition-all shadow-xs flex items-center justify-center gap-2 cursor-pointer text-center"
                      >
                        <span>Sign into LinkedIn First →</span>
                      </a>
                    )}
                  </div>
                ) : (
                  <div className="p-4 rounded-xl bg-card border border-border space-y-3.5 shadow-xs">
                    <div className="flex items-center gap-2 text-foreground font-semibold text-xs">
                      <Puzzle size={14} className="text-primary" />
                      <span>Extension Setup</span>
                    </div>
                    <p className="text-xs text-muted-foreground leading-relaxed">
                      Install the Ele-in Chrome Extension, sign in to LinkedIn in this browser, and return here for 1-click sync.
                    </p>

                    <div className="space-y-2">
                      {extensionStoreUrl ? (
                        <a
                          href={extensionStoreUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="w-full py-2.5 px-3 rounded-xl bg-primary hover:bg-primary/90 text-primary-foreground text-xs font-semibold flex items-center justify-center gap-2 transition-all cursor-pointer text-center"
                        >
                          <span>Get Chrome Extension</span>
                          <ExternalLink size={13} />
                        </a>
                      ) : (
                        <div className="p-3 rounded-lg bg-muted/50 border border-border/70 text-[11px] text-muted-foreground space-y-1 leading-relaxed">
                          <p className="font-semibold text-foreground">Installing locally or via Chrome Web Store:</p>
                          <p>1. Load the Ele-in extension in <code className="font-mono text-foreground">chrome://extensions</code> (or install from the store).</p>
                          <p>2. Keep LinkedIn open in Chrome, then click <strong className="text-foreground">Re-check Extension</strong> below.</p>
                        </div>
                      )}

                      <button
                        type="button"
                        onClick={handleRecheckExtension}
                        disabled={checkingExtension}
                        className="w-full h-9 px-3 rounded-xl bg-muted/60 hover:bg-muted text-foreground border border-border text-xs font-medium flex items-center justify-center gap-1.5 transition-colors cursor-pointer disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                      >
                        <RefreshCw size={12} className={cn(checkingExtension && "animate-spin")} />
                        <span>{checkingExtension ? "Checking browser..." : "I installed it - Re-check Extension"}</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            <p className="text-[11px] text-muted-foreground text-center flex items-center justify-center gap-1.5 pt-1">
              <Lock size={11} className="text-muted-foreground/80" />
              <span>Zero password sharing. Fully encrypted.</span>
            </p>
          </div>
        </div>
      </motion.div>
    </div>
  )
}
