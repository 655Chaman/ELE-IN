import { useEffect, useId, useRef, useState } from "react"
import { useReducedMotion } from "motion/react"
import { Pause, Play, RotateCcw, Film, X, Layers, Database, GitBranch } from "lucide-react"
import { useTheme } from "@/components/ThemeProvider"
import { useModalTrapAndStepper } from "@/hooks/useModalTrapAndStepper"
import { cn } from "@/lib/utils"

export type MotionReelId = "sequence" | "orbital" | "sanitizer"

export interface MotionReel {
  id: MotionReelId
  index: string
  label: string
  shortLabel: string
  title: string
  subtitle: string
  duration: string
  metric: string
  darkSrc: string
  lightSrc: string
  darkPoster: string
  lightPoster: string
  aspectClass: string
}

export const MOTION_REELS: readonly MotionReel[] = [
  {
    id: "sequence",
    index: "01",
    label: "Sequence Engine",
    shortLabel: "Sequences",
    title: "Multi-Step LinkedIn Sequences",
    subtitle: "Profile warmup, tailored invite, and follow-up that halts on reply.",
    duration: "6.5s",
    metric: "Stops follow-ups on reply",
    darkSrc: "/motion/elein-campaign-builder.mp4",
    lightSrc: "/motion/elein-campaign-masterpiece.mp4",
    darkPoster: "/motion/poster-sequence-dark.png",
    lightPoster: "/motion/poster-sequence-light.png",
    aspectClass: "aspect-video",
  },
  {
    id: "orbital",
    index: "02",
    label: "Sender Rotation",
    shortLabel: "Senders",
    title: "Multi-Sender Rotation",
    subtitle: "Distributes daily actions across connected accounts within daily caps.",
    duration: "10s",
    metric: "Per-seat daily caps",
    darkSrc: "/motion/elein-orbital-mesh.mp4",
    lightSrc: "/motion/elein-orbital-mesh.mp4",
    darkPoster: "/motion/poster-orbital.png",
    lightPoster: "/motion/poster-orbital.png",
    aspectClass: "aspect-video",
  },
  {
    id: "sanitizer",
    index: "03",
    label: "Data Hygiene",
    shortLabel: "Data Hygiene",
    title: "Lead List Formatting",
    subtitle: "Strips emojis, noisy job tags, and LLC suffixes before message send.",
    duration: "10s",
    metric: "Normalized {{first_name}} & {{company}}",
    darkSrc: "/motion/elein-data-sanitizer.mp4",
    lightSrc: "/motion/elein-data-sanitizer.mp4",
    darkPoster: "/motion/poster-sanitizer.png",
    lightPoster: "/motion/poster-sanitizer.png",
    aspectClass: "aspect-video",
  },
] as const

function getReelIcon(id: MotionReelId) {
  if (id === "sequence") return GitBranch
  if (id === "orbital") return Layers
  return Database
}

export interface MotionVideoFrameProps {
  reel: MotionReel
  forceDark?: boolean
  compact?: boolean
  className?: string
  showCaption?: boolean
}

export function MotionVideoFrame({
  reel,
  forceDark = false,
  compact = false,
  className,
  showCaption = true,
}: MotionVideoFrameProps) {
  const prefersReducedMotion = useReducedMotion()
  const { resolvedTheme } = useTheme()
  const useLightAsset = !forceDark && resolvedTheme === "light"

  const videoSrc = useLightAsset ? reel.lightSrc : reel.darkSrc
  const posterSrc = useLightAsset ? reel.lightPoster : reel.darkPoster

  const videoRef = useRef<HTMLVideoElement | null>(null)
  const containerRef = useRef<HTMLDivElement | null>(null)

  const [userPaused, setUserPaused] = useState(false)
  const [isPlaying, setIsPlaying] = useState(false)
  const [hasError, setHasError] = useState(false)
  const [inView, setInView] = useState(false)

  useEffect(() => {
    setHasError(false)
    if (prefersReducedMotion) {
      setUserPaused(true)
    } else {
      setUserPaused(false)
    }
  }, [videoSrc, prefersReducedMotion])

  useEffect(() => {
    const node = containerRef.current
    if (!node) return
    if (typeof IntersectionObserver === "undefined") {
      setInView(true)
      return
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0]
        if (!entry) return
        const isLayoutVisible = Boolean(node.offsetParent || node.getClientRects().length > 0)
        setInView(entry.isIntersecting && isLayoutVisible)
      },
      { threshold: 0.25 }
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    const vid = videoRef.current
    if (!vid || hasError) return
    if (prefersReducedMotion || userPaused || !inView) {
      vid.pause()
      setIsPlaying(false)
      return
    }
    const playPromise = vid.play()
    if (playPromise && typeof playPromise.then === "function") {
      playPromise
        .then(() => setIsPlaying(true))
        .catch(() => setIsPlaying(false))
    }
  }, [videoSrc, prefersReducedMotion, userPaused, inView, hasError])

  const handleTogglePlay = () => {
    setInView(true)
    const vid = videoRef.current
    if (!vid || hasError) return
    if (isPlaying) {
      setUserPaused(true)
      vid.pause()
      setIsPlaying(false)
    } else {
      setUserPaused(false)
      const playPromise = vid.play()
      if (playPromise && typeof playPromise.then === "function") {
        playPromise
          .then(() => setIsPlaying(true))
          .catch(() => setIsPlaying(false))
      } else {
        setIsPlaying(true)
      }
    }
  }

  const handleRestart = () => {
    setInView(true)
    const vid = videoRef.current
    if (!vid || hasError) return
    vid.currentTime = 0
    setUserPaused(false)
    const playPromise = vid.play()
    if (playPromise && typeof playPromise.then === "function") {
      playPromise
        .then(() => setIsPlaying(true))
        .catch(() => setIsPlaying(false))
    } else {
      setIsPlaying(true)
    }
  }

  return (
    <div
      ref={containerRef}
      className={cn(
        "group relative w-full overflow-hidden rounded-xl border",
        forceDark
          ? "border-white/10 bg-[#090B0E] text-white"
          : "border-border bg-card text-foreground",
        className
      )}
    >
      <div className={cn("relative w-full overflow-hidden bg-[#070809]", reel.aspectClass)}>
        {!hasError ? (
          <video
            key={videoSrc}
            ref={videoRef}
            src={inView ? videoSrc : undefined}
            poster={posterSrc}
            muted
            loop
            playsInline
            preload={inView ? "metadata" : "none"}
            aria-label={reel.title}
            onPlay={() => setIsPlaying(true)}
            onPause={() => setIsPlaying(false)}
            onError={() => setHasError(true)}
            className="h-full w-full object-cover"
          />
        ) : (
          <img
            src={posterSrc}
            alt={reel.title}
            className="h-full w-full object-cover"
          />
        )}

        {/* Play overlay when paused or reduced-motion */}
        {!isPlaying && !hasError && (
          <button
            type="button"
            onClick={handleTogglePlay}
            aria-label={`Play ${reel.title}`}
            className="absolute inset-0 flex items-center justify-center bg-black/30 transition-colors hover:bg-black/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/70 cursor-pointer"
          >
            <span className="inline-flex items-center gap-2 rounded-lg border border-white/20 bg-black/80 px-4 py-2 text-xs font-semibold text-white shadow-lg backdrop-blur-md">
              <Play size={14} className="fill-current text-emerald-400" />
              <span>Play preview</span>
            </span>
          </button>
        )}

        {/* Persistent corner transport controls */}
        {!hasError && (
          <div className="absolute bottom-2.5 right-2.5 flex items-center gap-1.5">
            <button
              type="button"
              onClick={handleTogglePlay}
              aria-label={isPlaying ? `Pause ${reel.title}` : `Play ${reel.title}`}
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-white/15 bg-black/70 text-white backdrop-blur-md transition-colors hover:bg-black/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary cursor-pointer"
            >
              {isPlaying ? <Pause size={13} /> : <Play size={13} className="fill-current" />}
            </button>
            <button
              type="button"
              onClick={handleRestart}
              aria-label={`Restart ${reel.title}`}
              className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-white/15 bg-black/70 text-white backdrop-blur-md transition-colors hover:bg-black/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary cursor-pointer"
            >
              <RotateCcw size={13} />
            </button>
          </div>
        )}
      </div>

      {showCaption && (
        <div
          className={cn(
            "flex flex-col gap-1 border-t px-4 py-3 sm:flex-row sm:items-center sm:justify-between",
            forceDark
              ? "border-white/10 bg-white/[0.02]"
              : "border-border bg-muted/20",
            compact && "px-3.5 py-2.5"
          )}
        >
          <div className="min-w-0">
            <p
              className={cn(
                "truncate font-semibold tracking-tight",
                compact ? "text-xs" : "text-sm",
                forceDark ? "text-white" : "text-foreground"
              )}
            >
              {reel.title}
            </p>
            <p
              className={cn(
                "truncate text-[11px]",
                forceDark ? "text-zinc-400" : "text-muted-foreground"
              )}
            >
              {reel.subtitle}
            </p>
          </div>
          <span
            className={cn(
              "shrink-0 self-start font-mono text-[11px] tabular-nums sm:self-center",
              forceDark ? "text-zinc-400" : "text-muted-foreground"
            )}
          >
            {reel.metric} · {reel.duration}
          </span>
        </div>
      )}
    </div>
  )
}

export interface MotionShowcaseDeckProps {
  defaultReel?: MotionReelId
  reelIds?: MotionReelId[]
  compact?: boolean
  forceDark?: boolean
  className?: string
}

export function MotionShowcaseDeck({
  defaultReel = "sequence",
  reelIds,
  compact = false,
  forceDark = false,
  className,
}: MotionShowcaseDeckProps) {
  const availableReels = reelIds
    ? MOTION_REELS.filter((r) => reelIds.includes(r.id))
    : MOTION_REELS

  const deckId = useId()
  const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({})

  const [activeId, setActiveId] = useState<MotionReelId>(
    availableReels.some((r) => r.id === defaultReel)
      ? defaultReel
      : availableReels[0]?.id ?? "sequence"
  )

  useEffect(() => {
    if (availableReels.some((r) => r.id === defaultReel)) {
      setActiveId(defaultReel)
    }
  }, [defaultReel])

  const activeReel =
    availableReels.find((r) => r.id === activeId) ?? availableReels[0]

  if (!activeReel) return null

  const handleTabKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
    let nextIndex = -1
    if (e.key === "ArrowRight" || e.key === "ArrowDown") {
      nextIndex = (currentIndex + 1) % availableReels.length
    } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
      nextIndex = (currentIndex - 1 + availableReels.length) % availableReels.length
    } else if (e.key === "Home") {
      nextIndex = 0
    } else if (e.key === "End") {
      nextIndex = availableReels.length - 1
    }
    if (nextIndex < 0) return
    e.preventDefault()
    const nextReel = availableReels[nextIndex]
    if (!nextReel) return
    setActiveId(nextReel.id)
    requestAnimationFrame(() => tabRefs.current[nextReel.id]?.focus())
  }

  return (
    <div className={cn("w-full space-y-3", className)}>
      {availableReels.length > 1 && (
        <div
          role="tablist"
          aria-label="Ele-in engine motion chapters"
          className={cn(
            "grid gap-1.5 rounded-xl border p-1",
            availableReels.length === 2 ? "grid-cols-2" : "grid-cols-1 sm:grid-cols-3",
            forceDark
              ? "border-white/10 bg-white/[0.03]"
              : "border-border bg-muted/40"
          )}
        >
          {availableReels.map((reel, idx) => {
            const Icon = getReelIcon(reel.id)
            const selected = reel.id === activeReel.id
            return (
              <button
                key={reel.id}
                ref={(el) => {
                  tabRefs.current[reel.id] = el
                }}
                id={`${deckId}-tab-${reel.id}`}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-controls={`${deckId}-panel-${reel.id}`}
                tabIndex={selected ? 0 : -1}
                onClick={() => setActiveId(reel.id)}
                onKeyDown={(e) => handleTabKeyDown(e, idx)}
                className={cn(
                  "flex items-center justify-center sm:justify-start gap-2 rounded-lg px-3 py-2 text-left text-xs font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60",
                  selected
                    ? forceDark
                      ? "border border-white/15 bg-white/10 text-white shadow-xs"
                      : "border border-border bg-card text-foreground shadow-xs"
                    : forceDark
                      ? "border border-transparent text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-200"
                      : "border border-transparent text-muted-foreground hover:bg-muted/60 hover:text-foreground"
                )}
              >
                <Icon
                  size={14}
                  className={cn(
                    "shrink-0",
                    selected
                      ? forceDark
                        ? "text-emerald-400"
                        : "text-primary"
                      : "opacity-70"
                  )}
                />
                <span className="truncate">{compact ? reel.shortLabel : reel.label}</span>
                {!compact && (
                  <span
                    className={cn(
                      "ml-auto hidden font-mono text-[11px] tabular-nums lg:inline",
                      forceDark ? "text-zinc-500" : "text-muted-foreground"
                    )}
                  >
                    {reel.duration}
                  </span>
                )}
              </button>
            )
          })}
        </div>
      )}

      <div
        role="tabpanel"
        id={`${deckId}-panel-${activeReel.id}`}
        aria-labelledby={`${deckId}-tab-${activeReel.id}`}
      >
        <MotionVideoFrame
          reel={activeReel}
          forceDark={forceDark}
          compact={compact}
        />
      </div>
    </div>
  )
}

export interface MotionShowcaseModalProps {
  isOpen: boolean
  onClose: () => void
  initialReel?: MotionReelId
}

export function MotionShowcaseModal({
  isOpen,
  onClose,
  initialReel = "sequence",
}: MotionShowcaseModalProps) {
  const titleId = useId()
  const { containerRef, handleBackdropClick } = useModalTrapAndStepper({
    isOpen,
    onClose,
    preventBodyScroll: true,
  })

  if (!isOpen) return null

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs"
      onClick={handleBackdropClick}
    >
      <div
        ref={containerRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-3xl overflow-hidden rounded-2xl border border-border bg-card text-foreground shadow-2xl"
      >
        <div className="flex items-center justify-between gap-4 border-b border-border px-5 py-3.5">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-primary/20 bg-primary/10">
              <Film size={15} className="text-primary" />
            </div>
            <div className="min-w-0">
              <h2 id={titleId} className="truncate text-sm font-semibold tracking-tight text-foreground">
                Ele-in Engine in Motion
              </h2>
              <p className="truncate text-[11px] text-muted-foreground">
                Sequence automation, multi-sender rotation, and lead formatting previews
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close motion showcase"
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-border bg-background text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 cursor-pointer"
          >
            <X size={15} />
          </button>
        </div>

        <div className="p-4 sm:p-5">
          <MotionShowcaseDeck defaultReel={initialReel} />
        </div>
      </div>
    </div>
  )
}
