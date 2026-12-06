import { useEffect, useMemo, useRef, useState } from "react"
import type { KeyboardEvent } from "react"
import { Check, Plus, X } from "lucide-react"
import { fetchWithAuth } from "@/lib/apiClient"
import { cn } from "@/lib/utils"

interface AccountTagsProps {
  accountId: string
  initialTags?: string[]
  availableTags?: string[]
  activeFilterTag?: string | null
  onTagClick?: (tag: string) => void
  onTagsChange?: (tags: string[]) => void
  compact?: boolean
}

export default function AccountTags({
  accountId,
  initialTags,
  availableTags = [],
  activeFilterTag = null,
  onTagClick,
  onTagsChange,
  compact = false,
}: AccountTagsProps) {
  const [tags, setTags] = useState<string[]>(initialTags || [])
  const [isOpen, setIsOpen] = useState(false)
  const [input, setInput] = useState("")
  const [highlightedIndex, setHighlightedIndex] = useState(0)
  const [saving, setSaving] = useState(false)
  const [validationError, setValidationError] = useState<string | null>(null)

  const containerRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)

  useEffect(() => {
    const next = initialTags || []
    setTags(prev =>
      prev.length === next.length && prev.every((v, i) => v === next[i]) ? prev : next
    )
  }, [initialTags])

  useEffect(() => {
    if (!isOpen) return
    const handleOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setIsOpen(false)
        setInput("")
        setValidationError(null)
      }
    }
    const handleEscape = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault()
        e.stopPropagation()
        setIsOpen(false)
        setInput("")
        setValidationError(null)
      }
    }
    document.addEventListener("mousedown", handleOutside)
    window.addEventListener("keydown", handleEscape, true)
    return () => {
      document.removeEventListener("mousedown", handleOutside)
      window.removeEventListener("keydown", handleEscape, true)
    }
  }, [isOpen])

  useEffect(() => {
    if (isOpen) {
      requestAnimationFrame(() => inputRef.current?.focus())
    }
  }, [isOpen])

  const allKnownTags = useMemo(() => {
    const map = new Map<string, string>()
    for (const t of [...tags, ...availableTags]) {
      const trimmed = t.trim()
      if (!trimmed) continue
      const key = trimmed.toLowerCase()
      if (!map.has(key)) map.set(key, trimmed)
    }
    return Array.from(map.values()).sort((a, b) => {
      const aAssigned = tags.some(t => t.toLowerCase() === a.toLowerCase())
      const bAssigned = tags.some(t => t.toLowerCase() === b.toLowerCase())
      if (aAssigned !== bAssigned) return aAssigned ? -1 : 1
      return a.localeCompare(b)
    })
  }, [tags, availableTags])

  const trimmedInput = input.trim()

  const filteredSuggestions = useMemo(() => {
    if (!trimmedInput) return allKnownTags
    const q = trimmedInput.toLowerCase()
    return allKnownTags.filter(t => t.toLowerCase().includes(q))
  }, [allKnownTags, trimmedInput])

  const exactMatchExists = useMemo(() => {
    if (!trimmedInput) return false
    const q = trimmedInput.toLowerCase()
    return allKnownTags.some(t => t.toLowerCase() === q)
  }, [allKnownTags, trimmedInput])

  const canCreate = Boolean(trimmedInput) && trimmedInput.length <= 50 && !exactMatchExists
  const totalNavigable = filteredSuggestions.length + (canCreate ? 1 : 0)

  useEffect(() => {
    setHighlightedIndex(0)
  }, [input, isOpen])

  const commitAdd = async (rawTag: string, closeAfter: boolean) => {
    const trimmed = rawTag.trim()
    if (!trimmed) {
      setValidationError("Tag cannot be empty")
      return
    }
    if (trimmed.length > 50) {
      setValidationError("Max 50 characters")
      return
    }
    if (tags.some(t => t.toLowerCase() === trimmed.toLowerCase())) {
      setValidationError("Already added")
      return
    }

    const prevTags = tags
    const nextTags = [...prevTags, trimmed]
    setTags(nextTags)
    onTagsChange?.(nextTags)
    setValidationError(null)
    if (closeAfter) {
      setInput("")
      setIsOpen(false)
    }

    setSaving(true)
    try {
      const res = await fetchWithAuth("/api/elein/accounts/bulk/add-tag", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ account_ids: [accountId], tag: trimmed }),
      })
      if (!res.ok) {
        const err = await res.json().catch(() => null)
        throw new Error(err?.detail || "Failed to add tag")
      }
    } catch (e: unknown) {
      setTags(prevTags)
      onTagsChange?.(prevTags)
      setValidationError(e instanceof Error ? e.message : "Failed to add tag")
      setIsOpen(true)
    } finally {
      setSaving(false)
    }
  }

  const commitRemove = async (tag: string) => {
    const prevTags = tags
    const nextTags = prevTags.filter(t => t !== tag)
    setTags(nextTags)
    onTagsChange?.(nextTags)
    setValidationError(null)

    setSaving(true)
    try {
      const res = await fetchWithAuth("/api/elein/accounts/bulk/remove-tag", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ account_ids: [accountId], tag }),
      })
      if (!res.ok) {
        const err = await res.json().catch(() => null)
        throw new Error(err?.detail || "Failed to remove tag")
      }
    } catch (e: unknown) {
      setTags(prevTags)
      onTagsChange?.(prevTags)
      setValidationError(e instanceof Error ? e.message : "Failed to remove tag")
    } finally {
      setSaving(false)
    }
  }

  const toggleExistingTag = (option: string) => {
    const existing = tags.find(t => t.toLowerCase() === option.toLowerCase())
    if (existing) {
      void commitRemove(existing)
    } else {
      void commitAdd(option, false)
    }
  }

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault()
      if (totalNavigable > 0) {
        setHighlightedIndex(prev => (prev + 1) % totalNavigable)
      }
      return
    }
    if (e.key === "ArrowUp") {
      e.preventDefault()
      if (totalNavigable > 0) {
        setHighlightedIndex(prev => (prev - 1 + totalNavigable) % totalNavigable)
      }
      return
    }
    if (e.key === "Enter") {
      e.preventDefault()
      if (saving) return
      if (highlightedIndex < filteredSuggestions.length && filteredSuggestions[highlightedIndex]) {
        const target = filteredSuggestions[highlightedIndex]
        const isAssigned = tags.some(t => t.toLowerCase() === target.toLowerCase())
        if (!trimmedInput || isAssigned) {
          toggleExistingTag(target)
        } else {
          void commitAdd(target, true)
        }
        return
      }
      if (canCreate) {
        void commitAdd(trimmedInput, true)
        return
      }
      if (trimmedInput) {
        void commitAdd(trimmedInput, true)
      }
      return
    }
    if (e.key === "Escape") {
      e.preventDefault()
      e.stopPropagation()
      setIsOpen(false)
      setInput("")
      setValidationError(null)
    }
  }

  const hasTags = tags.length > 0

  return (
    <div ref={containerRef} className={cn("relative", compact ? "mt-1.5" : "mt-2.5")}>
      <div className="flex flex-wrap items-center gap-1">
        {tags.map((t) => {
          const isActiveFilter = Boolean(activeFilterTag && activeFilterTag.toLowerCase() === t.toLowerCase())
          return (
            <span
              key={t}
              className={cn(
                "group/tag inline-flex items-center h-5 rounded-md px-1.5 text-[11px] font-medium leading-none transition-colors select-none",
                isActiveFilter
                  ? "bg-foreground text-background"
                  : "bg-muted/80 hover:bg-muted text-foreground/85"
              )}
            >
              {onTagClick ? (
                <button
                  type="button"
                  onClick={() => onTagClick(t)}
                  title={isActiveFilter ? `Clear "${t}" filter` : `Filter by "${t}"`}
                  className="truncate max-w-[140px] cursor-pointer focus:outline-none"
                >
                  {t}
                </button>
              ) : (
                <span className="truncate max-w-[140px]">{t}</span>
              )}
              <button
                type="button"
                disabled={saving}
                onClick={(e) => {
                  e.stopPropagation()
                  void commitRemove(t)
                }}
                aria-label={`Remove tag ${t}`}
                className={cn(
                  "inline-flex items-center justify-center rounded-sm overflow-hidden transition-all duration-100 cursor-pointer focus:outline-none disabled:opacity-50 disabled:cursor-not-allowed",
                  "max-w-[14px] ml-1 opacity-60 sm:max-w-0 sm:ml-0 sm:opacity-0",
                  "sm:group-hover/tag:max-w-[14px] sm:group-hover/tag:ml-1 sm:group-hover/tag:opacity-65",
                  "sm:group-focus-within/tag:max-w-[14px] sm:group-focus-within/tag:ml-1 sm:group-focus-within/tag:opacity-65",
                  "hover:!opacity-100",
                  isActiveFilter ? "text-background/80 hover:text-background" : "text-muted-foreground hover:text-foreground"
                )}
              >
                <X size={10} />
              </button>
            </span>
          )
        })}

        <div className="relative inline-flex items-center">
          <button
            type="button"
            onClick={() => {
              setIsOpen(prev => !prev)
              setValidationError(null)
            }}
            aria-expanded={isOpen}
            aria-label={hasTags ? "Add or manage tags" : "Add tag"}
            title={hasTags ? "Add or manage tags" : "Add tag"}
            className={cn(
              "inline-flex items-center justify-center h-5 rounded-md text-[11px] font-medium transition-all cursor-pointer",
              hasTags
                ? "w-5 text-muted-foreground hover:text-foreground hover:bg-muted opacity-75 group-hover/row:opacity-100 focus-visible:opacity-100"
                : "px-1.5 gap-1 text-muted-foreground hover:text-foreground hover:bg-muted opacity-75 group-hover/row:opacity-100 focus-visible:opacity-100",
              isOpen && "!opacity-100 bg-muted text-foreground"
            )}
          >
            <Plus size={11} />
            {!hasTags && <span>Tag</span>}
          </button>

          {isOpen && (
            <div
              role="dialog"
              aria-label="Manage account tags"
              className="absolute left-0 top-full mt-1.5 w-56 rounded-xl border border-border bg-popover text-popover-foreground shadow-lg p-1.5 z-50"
            >
              <div className="px-1.5 pb-1.5 mb-1 border-b border-border/60">
                <input
                  ref={inputRef}
                  type="text"
                  value={input}
                  onChange={(e) => {
                    setInput(e.target.value)
                    setValidationError(null)
                  }}
                  onKeyDown={handleKeyDown}
                  placeholder="Find or create tag..."
                  maxLength={50}
                  disabled={saving}
                  aria-label="Find or create tag"
                  className="w-full h-7 px-1 text-xs bg-transparent text-foreground placeholder:text-muted-foreground focus:outline-none disabled:opacity-50"
                />
              </div>

              <div className="max-h-44 overflow-y-auto custom-scrollbar space-y-0.5">
                {filteredSuggestions.map((option, idx) => {
                  const isAssigned = tags.some(t => t.toLowerCase() === option.toLowerCase())
                  const isHighlighted = idx === highlightedIndex
                  return (
                    <button
                      key={option}
                      type="button"
                      disabled={saving}
                      onMouseEnter={() => setHighlightedIndex(idx)}
                      onClick={() => toggleExistingTag(option)}
                      className={cn(
                        "w-full h-7 px-2 rounded-lg text-xs flex items-center justify-between gap-2 text-left transition-colors cursor-pointer disabled:opacity-50",
                        isHighlighted ? "bg-muted text-foreground" : "text-foreground/85 hover:bg-muted/70"
                      )}
                    >
                      <span className="truncate">{option}</span>
                      {isAssigned && <Check size={12} className="shrink-0 text-foreground" />}
                    </button>
                  )
                })}

                {canCreate && (
                  <button
                    type="button"
                    disabled={saving}
                    onMouseEnter={() => setHighlightedIndex(filteredSuggestions.length)}
                    onClick={() => void commitAdd(trimmedInput, true)}
                    className={cn(
                      "w-full h-7 px-2 rounded-lg text-xs flex items-center justify-between gap-2 text-left transition-colors cursor-pointer disabled:opacity-50",
                      highlightedIndex === filteredSuggestions.length
                        ? "bg-muted text-foreground"
                        : "text-foreground/85 hover:bg-muted/70"
                    )}
                  >
                    <span className="inline-flex items-center gap-1.5 truncate">
                      <Plus size={12} className="shrink-0 text-muted-foreground" />
                      <span className="truncate">Create &ldquo;{trimmedInput}&rdquo;</span>
                    </span>
                    <span className="text-[11px] text-muted-foreground shrink-0">↵</span>
                  </button>
                )}

                {filteredSuggestions.length === 0 && !canCreate && (
                  <div className="px-2 py-2 text-[11px] text-muted-foreground text-center">
                    {trimmedInput ? "Already exists" : "Type a tag and press Enter"}
                  </div>
                )}
              </div>

              {validationError && (
                <div className="px-2 pt-1.5 mt-1 border-t border-border/60 text-[11px] text-destructive">
                  {validationError}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {!isOpen && validationError && (
        <div className="text-[11px] text-destructive mt-1">{validationError}</div>
      )}
    </div>
  )
}
