import { useEffect, type RefObject } from "react"

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'

export function useModalFocusTrap(containerRef: RefObject<HTMLElement | null>, isOpen: boolean) {
  useEffect(() => {
    if (!isOpen) return
    const previousFocus = document.activeElement as HTMLElement | null
    const container = containerRef.current

    const focusTimer = window.setTimeout(() => {
      const root = containerRef.current
      if (!root) return
      const focusables = Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
      if (focusables.length > 0 && !root.contains(document.activeElement)) {
        focusables[0].focus()
      }
    }, 0)

    const handleTab = (e: KeyboardEvent) => {
      if (e.key !== "Tab") return
      const root = containerRef.current
      if (!root) return
      const focusables = Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
        el => el.offsetParent !== null || el.getClientRects().length > 0
      )
      if (focusables.length === 0) return
      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      if (e.shiftKey) {
        if (document.activeElement === first || !root.contains(document.activeElement)) {
          e.preventDefault()
          last.focus()
        }
      } else if (document.activeElement === last || !root.contains(document.activeElement)) {
        e.preventDefault()
        first.focus()
      }
    }

    document.addEventListener("keydown", handleTab)
    return () => {
      window.clearTimeout(focusTimer)
      document.removeEventListener("keydown", handleTab)
      if (container && previousFocus && typeof previousFocus.focus === "function") {
        previousFocus.focus()
      }
    }
  }, [containerRef, isOpen])
}
