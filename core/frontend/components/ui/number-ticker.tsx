import { useEffect, useRef } from "react"
import { useMotionValue, useSpring } from "motion/react"
import { cn } from "@/lib/utils"

export interface NumberTickerProps {
  value: number | string
  direction?: "up" | "down"
  className?: string
  delay?: number // seconds
  decimalPlaces?: number
  format?: boolean
}

export function NumberTicker({
  value,
  direction = "up",
  delay = 0,
  className,
  decimalPlaces = 0,
  format = true,
}: NumberTickerProps) {
  const ref = useRef<HTMLSpanElement>(null)
  const numValue = typeof value === "number" ? value : parseFloat(String(value))
  const safeValue = Number.isFinite(numValue) ? numValue : 0
  const startValue = direction === "down" ? safeValue : 0
  const prevValueRef = useRef<number | null>(null)

  // Overdamped spring (zeta > 1.1) prevents integer overshoot (e.g. 420 -> 422)
  // No IntersectionObserver gating so horizontally offscreen table cells never freeze at 0
  const motionValue = useMotionValue(startValue)
  const springValue = useSpring(motionValue, {
    damping: 38,
    stiffness: 280,
  })

  useEffect(() => {
    const formatNum = (val: number) =>
      format
        ? Intl.NumberFormat("en-US", {
            minimumFractionDigits: decimalPlaces,
            maximumFractionDigits: decimalPlaces,
          }).format(val)
        : val.toFixed(decimalPlaces)

    // Respect system reduced-motion preference
    if (typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      if (ref.current) {
        ref.current.textContent = formatNum(safeValue)
      }
      prevValueRef.current = safeValue
      return
    }

    const targetVal = direction === "down" ? 0 : safeValue
    if (prevValueRef.current === safeValue && motionValue.get() === targetVal) {
      return
    }
    const timer = setTimeout(() => {
      motionValue.set(targetVal)
      prevValueRef.current = safeValue
    }, delay * 1000)
    return () => clearTimeout(timer)
  }, [delay, safeValue, direction, motionValue, decimalPlaces, format])

  useEffect(() => {
    return springValue.on("change", (latest) => {
      if (ref.current) {
        const clamped =
          direction === "down"
            ? Math.max(0, Math.min(safeValue, latest))
            : Math.max(0, Math.min(safeValue, latest))
        const rounded = Number(clamped.toFixed(decimalPlaces))
        ref.current.textContent = format
          ? Intl.NumberFormat("en-US", {
              minimumFractionDigits: decimalPlaces,
              maximumFractionDigits: decimalPlaces,
            }).format(rounded)
          : rounded.toFixed(decimalPlaces)
      }
    })
  }, [springValue, decimalPlaces, format, direction, safeValue])

  return (
    <span
      ref={ref}
      className={cn("inline-block tabular-nums font-mono tracking-tight", className)}
      aria-label={String(safeValue)}
    >
      {format
        ? Intl.NumberFormat("en-US", {
            minimumFractionDigits: decimalPlaces,
            maximumFractionDigits: decimalPlaces,
          }).format(startValue)
        : startValue.toFixed(decimalPlaces)}
    </span>
  )
}
