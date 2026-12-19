import React, { useState, useMemo, useRef } from 'react'
import { motion, useReducedMotion } from 'motion/react'
import { X, AlertTriangle, RefreshCw, Server } from 'lucide-react'
import useSWR from 'swr'
import { toast } from 'sonner'
import { fetcher } from '@/lib/apiClient'
import { useHRAccountsStore, type LinkedInAccount } from '@accounts/eiAccountsStore'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { usePaywall } from '@/contexts/PaywallContext'
import { useWorkspace } from '@/contexts/WorkspaceContext'
import { cn } from '@/lib/utils'

interface EditAccountSettingsModalProps {
  account: LinkedInAccount
  onClose: () => void
  onSuccess?: () => void
}

function clampInt(raw: string, min: number, max: number, fallback: number): number {
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed)) return fallback
  return Math.max(min, Math.min(max, parsed))
}

export function EditAccountSettingsModal({ account, onClose, onSuccess }: EditAccountSettingsModalProps) {
  const prefersReducedMotion = useReducedMotion()
  const { updateAccount } = useHRAccountsStore()
  const { openPaywall } = usePaywall()
  const { activeWorkspaceId } = useWorkspace()
  const wsKey = activeWorkspaceId || 'default'

  const [name, setName] = useState(account.name || '')
  const [dailyLimitInput, setDailyLimitInput] = useState(String(account.dailyLimit || 20))
  const [messageLimitInput, setMessageLimitInput] = useState(String(account.messageLimit || 40))
  const [proxyId, setProxyId] = useState<string>(account.proxyId || 'none')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const parsedDailyLimit = Number.parseInt(dailyLimitInput, 10)
  const parsedMessageLimit = Number.parseInt(messageLimitInput, 10)
  const effectiveDailyLimit = clampInt(dailyLimitInput, 1, 100, account.dailyLimit || 20)
  const effectiveMessageLimit = clampInt(messageLimitInput, 1, 150, account.messageLimit || 40)

  const showProxyControls = import.meta.env.VITE_ENABLE_EXPERIMENTAL_STUDIOS === 'true'
  // Fetch available workspace proxies only when legacy proxy mode is enabled
  const { data: proxies } = useSWR<any[]>(
    showProxyControls ? ['/api/elein/proxies/health', wsKey] : null,
    ([url]: [string, string]) => fetcher(url)
  )
  const safeProxies = Array.isArray(proxies) ? proxies : []
  const { data: billing } = useSWR<{ tier?: string; tier_limits?: { can_use_custom_proxies?: boolean } }>(
    ['/api/elein/workspaces/billing', wsKey],
    ([url]: [string, string]) => fetcher(url)
  )
  const isProxyLocked = Boolean(billing && !billing.tier_limits?.can_use_custom_proxies)

  const modalContainerRef = useRef<HTMLDivElement>(null)
  const previousActiveElement = useRef<HTMLElement | null>(null)

  // Layer 2 Paranoia: Close on Escape key when not loading, Tab focus trapping & Focus restoration
  React.useEffect(() => {
    previousActiveElement.current = document.activeElement as HTMLElement | null

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !loading) {
        e.preventDefault()
        e.stopPropagation()
        onClose()
        return
      }

      if (e.key === 'Tab' && modalContainerRef.current) {
        const focusable = Array.from(
          modalContainerRef.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]):not([disabled])'
          )
        ).filter((el: HTMLElement) => el.offsetParent !== null)

        if (focusable.length === 0) {
          e.preventDefault()
          return
        }

        const first = focusable[0]
        const last = focusable[focusable.length - 1]

        if (e.shiftKey) {
          if (document.activeElement === first) {
            e.preventDefault()
            last.focus()
          }
        } else {
          if (document.activeElement === last) {
            e.preventDefault()
            first.focus()
          }
        }
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      if (
        previousActiveElement.current &&
        document.contains(previousActiveElement.current) &&
        typeof previousActiveElement.current.focus === "function"
      ) {
        previousActiveElement.current.focus({ preventScroll: true })
      }
    }
  }, [onClose, loading])

  // Paranoia Layer 2: Detect unsaved changes (dirty checking)
  const isDirty = useMemo(() => {
    const currentProxy = account.proxyId || 'none'
    return (
      name.trim() !== (account.name || '').trim() ||
      parsedDailyLimit !== (account.dailyLimit || 20) ||
      parsedMessageLimit !== (account.messageLimit || 40) ||
      proxyId !== currentProxy
    )
  }, [name, parsedDailyLimit, parsedMessageLimit, proxyId, account])

  const isHighConnectVolume = effectiveDailyLimit > 40
  const isHighMessageVolume = effectiveMessageLimit > 80

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!name.trim()) {
      setError('Account name cannot be empty')
      return
    }

    if (!Number.isFinite(parsedDailyLimit) || parsedDailyLimit < 1 || parsedDailyLimit > 100) {
      setError('Daily connection limit must be between 1 and 100')
      return
    }

    if (!Number.isFinite(parsedMessageLimit) || parsedMessageLimit < 1 || parsedMessageLimit > 150) {
      setError('Daily message limit must be between 1 and 150')
      return
    }

    if (!isDirty) {
      onClose()
      return
    }

    setLoading(true)
    setError(null)

    try {
      await updateAccount(account.id, {
        name: name.trim(),
        dailyLimit: parsedDailyLimit,
        messageLimit: parsedMessageLimit,
        proxyId: proxyId === 'none' ? 'none' : proxyId,
      })

      toast.success('Account settings updated successfully', {
        description: `Daily limits set to ${parsedDailyLimit} connects / ${parsedMessageLimit} messages.`
      })
      onSuccess?.()
      onClose()
    } catch (err: any) {
      setError(err?.message || 'Failed to update account settings')
    } finally {
      setLoading(false)
    }
  }

  return (
    <div
      onClick={() => { if (!loading) onClose() }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-xs p-4 font-sans"
    >
      <motion.div
        initial={prefersReducedMotion ? { opacity: 1 } : { opacity: 0, scale: 0.98 }}
        animate={{ opacity: 1, scale: 1 }}
        exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.98 }}
        transition={{ duration: prefersReducedMotion ? 0 : 0.14 }}
        onClick={(e) => e.stopPropagation()}
        ref={modalContainerRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="edit-account-title"
        className="w-full max-w-lg rounded-xl bg-card border border-border shadow-2xl overflow-hidden flex flex-col max-h-[calc(100vh-2rem)]"
      >
        {/* Modal Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-border">
          <div className="min-w-0">
            <h2 id="edit-account-title" className="text-base font-semibold tracking-tight text-foreground">Account Settings</h2>
            <p className="text-xs text-muted-foreground truncate mt-0.5">
              {account.name}
            </p>
          </div>
          <button
            type="button"
            disabled={loading}
            onClick={onClose}
            aria-label="Close dialog"
            className="w-8 h-8 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted transition-colors flex items-center justify-center cursor-pointer disabled:opacity-50"
          >
            <X size={16} />
          </button>
        </div>

        {/* Modal Body */}
        <form onSubmit={handleSave} className="p-6 space-y-5 overflow-y-auto custom-scrollbar">
          {error && (
            <div className="p-3 rounded-lg bg-destructive/10 border border-destructive/20 text-destructive text-xs flex items-center gap-2">
              <AlertTriangle size={14} className="shrink-0" />
              <span>{error}</span>
            </div>
          )}

          {/* Account Display Name */}
          <div className="space-y-1.5">
            <label htmlFor="edit-sender-name" className="text-xs font-medium text-foreground block">Sender Name</label>
            <input
              id="edit-sender-name"
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Alex Vance"
              className="w-full h-9 rounded-lg bg-background border border-border px-3 text-xs text-foreground focus:outline-none focus:ring-1 focus:ring-foreground/30 transition-all"
              maxLength={255}
            />
          </div>

          {/* Daily Connection Requests Limit */}
          <div className="space-y-2.5 p-4 rounded-xl bg-background/40 border border-border">
            <div className="flex items-center justify-between">
              <div>
                <label htmlFor="edit-daily-limit" className="text-xs font-medium text-foreground block">Daily Connection Limit</label>
                <p className="text-[11px] text-muted-foreground">Recommended: 20-30/day</p>
              </div>
              <div className="flex items-center gap-1.5 tabular-nums">
                <input
                  id="edit-daily-limit"
                  type="number"
                  min={1}
                  max={100}
                  value={dailyLimitInput}
                  onChange={(e) => setDailyLimitInput(e.target.value)}
                  onBlur={() => setDailyLimitInput(String(clampInt(dailyLimitInput, 1, 100, account.dailyLimit || 20)))}
                  className="w-14 h-8 rounded-md bg-background border border-border text-center text-xs font-semibold text-foreground focus:outline-none focus:ring-1 focus:ring-foreground/30"
                />
                <span className="text-xs text-muted-foreground">/day</span>
              </div>
            </div>

            <input
              type="range"
              aria-label="Daily Connection Limit slider"
              min={1}
              max={100}
              value={effectiveDailyLimit}
              onChange={(e) => setDailyLimitInput(String(clampInt(e.target.value, 1, 100, 20)))}
              className="w-full accent-foreground h-1.5 bg-muted rounded-lg cursor-pointer"
            />

            {isHighConnectVolume && (
              <div className="p-2.5 rounded-lg bg-amber-500/10 border border-amber-500/20 text-amber-600 dark:text-amber-400 text-[11px] flex items-start gap-2">
                <AlertTriangle size={13} className="shrink-0 mt-0.5" />
                <span>
                  Sending over 40 invites/day increases LinkedIn restriction risk.
                </span>
              </div>
            )}
          </div>

          {/* Daily Direct Message Limit */}
          <div className="space-y-2.5 p-4 rounded-xl bg-background/40 border border-border">
            <div className="flex items-center justify-between">
              <div>
                <label htmlFor="edit-message-limit" className="text-xs font-medium text-foreground block">Daily Message Limit</label>
                <p className="text-[11px] text-muted-foreground">Recommended: 30-50/day</p>
              </div>
              <div className="flex items-center gap-1.5 tabular-nums">
                <input
                  id="edit-message-limit"
                  type="number"
                  min={1}
                  max={150}
                  value={messageLimitInput}
                  onChange={(e) => setMessageLimitInput(e.target.value)}
                  onBlur={() => setMessageLimitInput(String(clampInt(messageLimitInput, 1, 150, account.messageLimit || 40)))}
                  className="w-14 h-8 rounded-md bg-background border border-border text-center text-xs font-semibold text-foreground focus:outline-none focus:ring-1 focus:ring-foreground/30"
                />
                <span className="text-xs text-muted-foreground">/day</span>
              </div>
            </div>

            <input
              type="range"
              aria-label="Daily Message Limit slider"
              min={1}
              max={150}
              value={effectiveMessageLimit}
              onChange={(e) => setMessageLimitInput(String(clampInt(e.target.value, 1, 150, 40)))}
              className="w-full accent-foreground h-1.5 bg-muted rounded-lg cursor-pointer"
            />

            {isHighMessageVolume && (
              <div className="p-2.5 rounded-lg bg-amber-500/10 border border-amber-500/20 text-amber-600 dark:text-amber-400 text-[11px] flex items-start gap-2">
                <AlertTriangle size={13} className="shrink-0 mt-0.5" />
                <span>
                  Sending over 80 messages/day may trigger LinkedIn rate limits.
                </span>
              </div>
            )}
          </div>

          {/* Proxy Assignment (gated in Extension-Only mode) */}
          {showProxyControls && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label htmlFor="edit-proxy-select" className="text-xs font-medium text-foreground flex items-center gap-1.5">
                  <Server size={13} className="text-muted-foreground" />
                  <span>Assigned Proxy</span>
                </label>
                {isProxyLocked && (
                  <button
                    type="button"
                    onClick={() => openPaywall({ featureName: "Dedicated Proxy Pool Routing" })}
                    className="text-[11px] font-medium text-muted-foreground hover:text-foreground hover:underline cursor-pointer"
                  >
                    Pro Feature
                  </button>
                )}
              </div>

              <Select
                value={proxyId}
                onValueChange={(val) => {
                  if (isProxyLocked && val !== 'none') {
                    openPaywall({ featureName: "Dedicated Proxy Pool Routing" })
                    return
                  }
                  setProxyId(val)
                }}
              >
                <SelectTrigger id="edit-proxy-select" className="w-full bg-background border-border px-3 py-2 text-xs text-foreground h-9">
                  <SelectValue placeholder="Select Proxy" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">No Proxy (Local Extension IP)</SelectItem>
                  {safeProxies.map((p: any) => (
                    <SelectItem key={p.id} value={p.id}>
                      {p.provider || "Residential"} - {p.country_code || "US"} ({p.host})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}

          {/* Footer Actions */}
          <div className="flex items-center justify-end gap-2 pt-3 border-t border-border">
            <button
              type="button"
              disabled={loading}
              onClick={onClose}
              className="h-8 px-3 text-xs font-medium text-muted-foreground hover:text-foreground hover:bg-muted rounded-lg transition-colors cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={loading || !isDirty || !name.trim()}
              className={cn(
                "h-8 px-4 text-xs font-medium rounded-lg transition-colors inline-flex items-center gap-1.5 cursor-pointer",
                isDirty && name.trim() && !loading
                  ? "bg-foreground text-background hover:bg-foreground/90"
                  : "bg-muted text-muted-foreground cursor-not-allowed opacity-60"
              )}
            >
              {loading ? (
                <>
                  <RefreshCw size={12} className="animate-spin" />
                  <span>Saving...</span>
                </>
              ) : (
                <span>Save Changes</span>
              )}
            </button>
          </div>
        </form>
      </motion.div>
    </div>
  )
}
