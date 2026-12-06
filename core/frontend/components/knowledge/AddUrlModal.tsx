import { LinkIcon, Lock, CheckCircle2, AlertTriangle, ArrowRight, RefreshCw } from "lucide-react"
import { useState, useEffect, useRef } from "react"
import { toast } from "sonner"
import { friendlyToast } from "../FriendlyError"
import { fetchWithAuth, fetcher } from "@/lib/apiClient"
import { isPaidWorkspaceTier } from "@/lib/tierUtils"
import { usePaywall } from "@/contexts/PaywallContext"
import { cn } from "@/lib/utils"
import useSWR from "swr"

function validateWebUrl(inputUrl: string): { isValid: boolean; error?: string; formattedUrl?: string } {
  const trimmed = inputUrl.trim()
  if (!trimmed) {
    return { isValid: false, error: "Please enter a website URL" }
  }

  let formatted = trimmed
  if (!/^https?:\/\//i.test(formatted)) {
    formatted = "https://" + formatted
  }

  let parsed: URL
  try {
    parsed = new URL(formatted)
  } catch {
    return { isValid: false, error: "Please enter a valid website URL (e.g. https://company.com)" }
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { isValid: false, error: "Only HTTP and HTTPS URLs are supported" }
  }

  const hostname = (parsed.hostname || "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "")
  if (!hostname) {
    return { isValid: false, error: "Invalid URL: missing domain name" }
  }

  if (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "0.0.0.0" ||
    hostname.startsWith("127.") ||
    hostname.startsWith("169.254.") ||
    hostname.startsWith("10.") ||
    hostname.startsWith("192.168.") ||
    /^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(hostname) ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    hostname.endsWith(".localhost")
  ) {
    return { isValid: false, error: "Loopback and internal URLs cannot be indexed" }
  }

  if (!hostname.includes(".") && !hostname.includes(":")) {
    return { isValid: false, error: "Please enter a fully qualified domain name (e.g. company.com)" }
  }

  return { isValid: true, formattedUrl: formatted }
}

export function AddUrlModal({ mutateAssets }: { mutateAssets?: () => void }) {
  const [scrapeUrl, setScrapeUrl] = useState("")
  const [isScraping, setIsScraping] = useState(false)
  const [scrapeError, setScrapeError] = useState<string | null>(null)
  const [scrapeSuccess, setScrapeSuccess] = useState(false)
  const successTimeoutRef = useRef<NodeJS.Timeout | null>(null)
  const { openPaywall } = usePaywall()

  useEffect(() => {
    return () => {
      if (successTimeoutRef.current) clearTimeout(successTimeoutRef.current)
    }
  }, [])

  const { data: billingData } = useSWR<{ tier?: string }>('/api/elein/workspaces/billing', fetcher)
  const tier = billingData?.tier || 'FREE'
  const isPro = isPaidWorkspaceTier(tier)
  const maxAssets = isPro ? (tier.toUpperCase() === 'ENTERPRISE' ? 100 : 25) : 3

  const { data: assets } = useSWR<any[]>('/api/assets/knowledge/assets', fetcher)
  const currentCount = Array.isArray(assets) ? assets.length : 0
  const isCapped = !isPro && currentCount >= maxAssets

  const handleScrape = async () => {
    if (isCapped) {
      openPaywall({ featureName: "Knowledge Base Storage" })
      toast.info(`Free plan limit reached (${currentCount}/${maxAssets} documents). Upgrade to Growth Pro to add up to 25 documents.`)
      return
    }

    const { isValid, error, formattedUrl } = validateWebUrl(scrapeUrl)
    if (!isValid || !formattedUrl) {
      const errMsg = error || "Please enter a valid website URL"
      setScrapeError(errMsg)
      toast.error(errMsg)
      return
    }

    setIsScraping(true)
    setScrapeError(null)
    setScrapeSuccess(false)

    try {
      const res = await fetchWithAuth("/api/assets/knowledge/upload/url", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: formattedUrl })
      })

      if (!res.ok) {
        if (res.status === 403) {
          openPaywall({ featureName: "Knowledge Base Storage" })
          toast.info("Free plan document limit reached. Upgrade to Growth Pro for up to 25 documents.")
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

      await res.json()
      setScrapeSuccess(true)
      toast.success("Website queued for background indexing!")
      setScrapeUrl("")
      if (mutateAssets) mutateAssets()

      // Reset success state after brief feedback
      if (successTimeoutRef.current) clearTimeout(successTimeoutRef.current)
      successTimeoutRef.current = setTimeout(() => {
        setScrapeSuccess(false)
        setIsScraping(false)
      }, 2500)

    } catch (e: any) {
      setIsScraping(false)
      const msg = e.message || "Failed to reach website"
      setScrapeError(msg)
      friendlyToast("Scraping encountered an obstacle", e)
    }
  }

  return (
    <div className="border border-border/50 bg-card/40 hover:bg-card/70 hover:border-border/80 transition-all rounded-xl p-5 flex flex-col justify-between min-h-[200px]">
      <div>
        <div className="flex items-center justify-between mb-3">
          <div className="w-8 h-8 rounded-lg bg-muted/60 border border-border/40 flex items-center justify-center text-foreground/80">
            {isCapped ? <Lock size={15} className="text-amber-500" /> : <LinkIcon size={15} />}
          </div>
          {isScraping && (
            <span className="text-[11px] font-mono px-2 py-0.5 rounded-md bg-muted border border-border/60 text-muted-foreground font-medium flex items-center gap-1">
              <RefreshCw size={10} className="animate-spin" />
              <span>Indexing</span>
            </span>
          )}
        </div>
        <h3 className="font-medium text-sm text-foreground flex items-center gap-1.5">
          <span>Connect Website</span>
          {scrapeSuccess && <CheckCircle2 size={14} className="text-emerald-500" />}
        </h3>
        <p className="text-xs text-muted-foreground mt-1 mb-3 leading-relaxed">
          {isCapped ? `Plan limit reached (${currentCount}/${maxAssets} docs)` : "Extract company positioning and offerings directly from your URL."}
        </p>
      </div>

      <div className="space-y-2">
        {/* URL Input */}
        {!isScraping && !scrapeSuccess && (
          <div>
            <label htmlFor="website-url-input" className="sr-only">
              Website URL
            </label>
            <input
              id="website-url-input"
              aria-label="Website URL"
              type="url"
              value={scrapeUrl}
              onChange={(e) => {
                setScrapeUrl(e.target.value)
                if (scrapeError) setScrapeError(null)
              }}
              onKeyDown={(e) => { if (e.key === 'Enter') handleScrape() }}
              placeholder="https://company.com"
              className="bg-background/80 border border-border/70 rounded-lg px-3 py-1.5 text-xs text-foreground placeholder:text-muted-foreground/60 focus:outline-none focus:border-foreground/40 w-full"
            />
          </div>
        )}

        {/* Honest Progress Telemetry */}
        {isScraping && (
          <div className="p-3 rounded-xl border border-border/60 bg-muted/30 space-y-1.5 text-left">
            <div className="flex items-center gap-2 text-xs text-foreground">
              <RefreshCw size={13} className="animate-spin text-muted-foreground shrink-0" />
              <span className="font-medium">Submitting URL for background processing...</span>
            </div>
            <p className="text-[11px] text-muted-foreground leading-relaxed">
              Enqueuing website for background indexing and AI knowledge synthesis.
            </p>
          </div>
        )}

        {/* Success State Confirmation */}
        {scrapeSuccess && (
          <div className="p-2.5 rounded-lg border border-emerald-500/20 bg-emerald-500/10 text-emerald-500 text-xs flex items-center gap-2">
            <CheckCircle2 size={15} className="shrink-0" />
            <span className="text-[11px] font-medium">Website queued for background indexing</span>
          </div>
        )}

        {/* Error / Anti-Bot Fallback Notice */}
        {scrapeError && !isScraping && (
          <div className="p-2.5 rounded-lg border border-amber-500/20 bg-amber-500/10 text-left space-y-1">
            <div className="flex items-center gap-1.5 text-xs font-medium text-amber-500">
              <AlertTriangle size={13} className="shrink-0" />
              <span>Scraping Notice</span>
            </div>
            <p className="text-[11px] text-muted-foreground leading-relaxed">
              {scrapeError}
            </p>
          </div>
        )}

        {/* Action Button */}
        {!scrapeSuccess && (
          <button
            type="button"
            disabled={isScraping || !scrapeUrl.trim()}
            onClick={handleScrape}
            className={cn(
              "py-1.5 rounded-lg text-xs font-medium transition-colors w-full disabled:opacity-40 flex items-center justify-center gap-1.5 cursor-pointer",
              isCapped
                ? "border border-border/60 bg-muted/40 text-muted-foreground hover:bg-muted/60"
                : scrapeUrl.trim()
                ? "bg-foreground text-background hover:bg-foreground/90 shadow-2xs"
                : "border border-border/70 bg-background/60 hover:bg-muted/60 text-foreground"
            )}
          >
            {isScraping ? (
              <>
                <RefreshCw size={12} className="animate-spin" />
                <span>Submitting...</span>
              </>
            ) : isCapped ? (
              <>
                <Lock size={12} className="text-amber-500" />
                <span>Quota Reached</span>
              </>
            ) : (
              <>
                <span>Scan Website</span>
                <ArrowRight size={12} />
              </>
            )}
          </button>
        )}
      </div>
    </div>
  )
}
