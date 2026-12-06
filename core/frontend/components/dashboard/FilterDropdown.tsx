import { useState, useRef, useEffect, useId } from 'react'
import { motion, AnimatePresence, useReducedMotion } from 'motion/react'
import { ChevronDown, Check } from 'lucide-react'
import { cn } from '@/lib/utils'

interface Option {
  id: string
  name: string
}

interface FilterDropdownProps {
  label: string
  icon?: any
  options: Option[]
  selectedIds: string[]
  onChange: (ids: string[]) => void
  placeholder?: string
}

export function FilterDropdown({ label, options, selectedIds, onChange, placeholder = "All" }: FilterDropdownProps) {
  const [isOpen, setIsOpen] = useState(false)
  const dropdownRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([])
  const listboxId = useId()
  const prefersReducedMotion = useReducedMotion()

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setIsOpen(false)
      }
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && isOpen) {
        event.stopPropagation()
        setIsOpen(false)
        triggerRef.current?.focus()
      }
    }
    document.addEventListener('mousedown', handleClickOutside)
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handleClickOutside)
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [isOpen])

  const handleOptionKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, idx: number) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      optionRefs.current[(idx + 1) % Math.max(1, options.length)]?.focus()
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      optionRefs.current[(idx - 1 + options.length) % Math.max(1, options.length)]?.focus()
    } else if (e.key === 'Home') {
      e.preventDefault()
      optionRefs.current[0]?.focus()
    } else if (e.key === 'End') {
      e.preventDefault()
      optionRefs.current[options.length - 1]?.focus()
    }
  }

  const toggleOption = (id: string) => {
    if (selectedIds.includes(id)) {
      onChange(selectedIds.filter(x => x !== id))
    } else {
      onChange([...selectedIds, id])
    }
  }

  const cleanLabel = label.replace(/:$/, '')

  return (
    <div className="relative" ref={dropdownRef}>
      <button
        ref={triggerRef}
        type="button"
        aria-expanded={isOpen}
        aria-haspopup="listbox"
        aria-controls={listboxId}
        onClick={() => setIsOpen(!isOpen)}
        className={cn(
          "flex items-center gap-2 h-9 px-3 bg-card border border-border rounded-lg cursor-pointer hover:border-foreground/30 hover:bg-muted/40 transition-colors text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
          isOpen && "border-primary/50 bg-muted/40"
        )}
      >
        <span className="text-muted-foreground font-medium">{cleanLabel}</span>
        <span className="w-px h-3.5 bg-border" />
        <span className="font-semibold text-foreground whitespace-nowrap">
          {selectedIds.length === 0 ? placeholder : `${selectedIds.length} Selected`}
        </span>
        <ChevronDown size={13} className={cn("text-muted-foreground ml-0.5 transition-transform duration-150", isOpen && "rotate-180")} />
      </button>

      <AnimatePresence>
        {isOpen && (
          <motion.div
            id={listboxId}
            role="listbox"
            aria-multiselectable="true"
            initial={prefersReducedMotion ? { opacity: 1 } : { opacity: 0, y: 4, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, y: 4, scale: 0.98 }}
            transition={{ duration: prefersReducedMotion ? 0 : 0.14, ease: [0.16, 1, 0.3, 1] }}
            className="absolute top-full left-0 mt-1.5 w-64 bg-popover text-popover-foreground border border-border rounded-xl shadow-xl z-50 overflow-hidden"
          >
            <div className="max-h-60 overflow-y-auto custom-scrollbar p-1.5 flex flex-col gap-0.5">
              {options.length === 0 ? (
                <div className="px-3 py-3 text-xs text-muted-foreground text-center">No options available</div>
              ) : (
                options.map((opt, idx) => {
                  const isSelected = selectedIds.includes(opt.id)
                  return (
                    <button
                      ref={(el) => { optionRefs.current[idx] = el }}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      key={opt.id}
                      onClick={() => toggleOption(opt.id)}
                      onKeyDown={(e) => handleOptionKeyDown(e, idx)}
                      className={cn(
                        "w-full flex items-center justify-between px-3 py-2 min-h-[34px] rounded-lg cursor-pointer text-xs text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
                        isSelected ? 'bg-primary/10 text-primary font-semibold' : 'hover:bg-muted text-popover-foreground'
                      )}
                    >
                      <span className="truncate pr-3">{opt.name}</span>
                      {isSelected && <Check size={13} className="shrink-0" />}
                    </button>
                  )
                })
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}
