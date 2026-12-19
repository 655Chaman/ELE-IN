import { ShieldCheck, AlertTriangle, ShieldAlert, Clock, Loader2 } from "lucide-react"
import { cn } from "@/lib/utils"
import type { LinkedInAccount } from "@accounts/eiAccountsStore"

type SafetyStatus = "critical" | "warning" | "watch" | "healthy" | "loading"

interface SafetyIndicatorProps {
  status: LinkedInAccount["accountStatus"]
  className?: string
}

export function computeSafetyIndicatorLocally(status: string): { level: SafetyStatus; label: string; desc: string } {
  switch ((status || "").toUpperCase()) {
    case "CHALLENGE_REQUIRED":
      return { level: "critical", label: "Security Challenge", desc: "LinkedIn checkpoint or CAPTCHA challenge detected. Action required to resume outreach." }
    case "SUSPENDED":
      return { level: "critical", label: "Suspended", desc: "Account temporarily suspended by LinkedIn. Outreach paused." }
    case "RESTRICTED":
      return { level: "critical", label: "Restricted", desc: "LinkedIn temporarily restricted this account. Pause outreach and review account warnings." }
    case "BANNED":
      return { level: "critical", label: "Banned", desc: "Account restricted by LinkedIn. Outreach halted." }
    case "DISCONNECTED":
      return { level: "critical", label: "Disconnected", desc: "Outreach paused to preserve account safety." }
    case "PROXY_ERROR":
      return { level: "warning", label: "Proxy Error", desc: "Assigned proxy failed health or authentication checks. Switch or test proxy to resume." }
    case "QUARANTINED":
      return { level: "warning", label: "Quarantined", desc: "Account isolated in safety quarantine to protect fleet reputation." }
    case "NEEDS_ATTENTION":
      return { level: "warning", label: "Needs Attention", desc: "Configuration, proxy, or session warning detected." }
    case "COOLING":
    case "COOLING_DOWN":
      return { level: "warning", label: "Cooling Down", desc: "Account is resting in an automated safety cooldown before resuming outreach." }
    case "RATE_LIMITED":
      return { level: "warning", label: "Rate Limited", desc: "LinkedIn rate limit detected. Outreach is paused for safety and will auto-resume after cooling." }
    case "MANUAL_MODE":
      return { level: "watch", label: "Manual Mode", desc: "Actions require human sign-off." }
    case "PAUSED":
      return { level: "watch", label: "Paused", desc: "Outreach automation paused by user." }
    case "DISABLED":
      return { level: "watch", label: "Disabled", desc: "Account outreach disabled." }
    case "WARMING":
    case "PENDING":
      return { level: "watch", label: "Warming Up", desc: "Gradually ramping up send volume according to safety curve." }
    case "ACTIVE":
      return { level: "healthy", label: "100% Safe Zone", desc: "Within safe residential limits & human jitter curve." }
    default:
      return { level: "watch", label: "Monitoring", desc: "Active background health monitoring." }
  }
}

const LEVEL_CONFIG: Record<
  SafetyStatus,
  { pillClass: string; textClass: string; icon: any; dotClass: string }
> = {
  critical: {
    pillClass: "bg-destructive/10 border-destructive/30 text-destructive",
    textClass: "text-destructive",
    icon: ShieldAlert,
    dotClass: "bg-destructive",
  },
  warning: {
    pillClass: "bg-[var(--warning)]/10 border-[var(--warning)]/30 text-[var(--warning)]",
    textClass: "text-[var(--warning)]",
    icon: AlertTriangle,
    dotClass: "bg-[var(--warning)]",
  },
  watch: {
    pillClass: "bg-[var(--info)]/10 border-[var(--info)]/30 text-[var(--info)]",
    textClass: "text-[var(--info)]",
    icon: Clock,
    dotClass: "bg-[var(--info)]",
  },
  healthy: {
    pillClass: "bg-[var(--success)]/10 border-[var(--success)]/30 text-[var(--success)]",
    textClass: "text-[var(--success)]",
    icon: ShieldCheck,
    dotClass: "bg-[var(--success)]",
  },
  loading: {
    pillClass: "bg-muted/60 border-border text-muted-foreground",
    textClass: "text-muted-foreground",
    icon: Loader2,
    dotClass: "bg-muted-foreground motion-safe:animate-pulse",
  },
}

export default function SafetyIndicator({ status, className }: SafetyIndicatorProps) {
  const computed = computeSafetyIndicatorLocally(status)
  const cfg = LEVEL_CONFIG[computed.level]
  const Icon = cfg.icon

  return (
    <div
      title={computed.desc}
      className={cn(
        "inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-[11px] font-semibold transition-all shadow-2xs backdrop-blur-md cursor-help whitespace-nowrap shrink-0",
        cfg.pillClass,
        className
      )}
    >
      <Icon size={12} className={cn("shrink-0", computed.level === "loading" && "animate-spin")} />
      <span>{computed.label}</span>
    </div>
  )
}
