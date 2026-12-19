import { useState, useEffect, useRef, useMemo } from "react"
import { useNavigate } from "react-router-dom"
import { motion, AnimatePresence, useReducedMotion } from "motion/react"
import {
  Search,
  Plus,
  UserPlus,
  Inbox,
  BookOpen,
  LayoutDashboard,
  Target,
  Users,
  Shield,
  Settings,
  CreditCard,
  CornerDownLeft,
  Clock,
  Calendar,
  Sparkles,
  Flame,
  Repeat,
  Video,
  UserCheck,
  Layers,
  Activity,
  Link as LinkIcon,
  Plug,
  Copy,
  Share2,
  Sun,
  Moon,
} from "lucide-react"
import { useTheme } from "./ThemeProvider"
import { cn } from "@/lib/utils"

interface PaletteItem {
  id: string
  title: string
  keywords?: string
  category: "Actions" | "Navigation" | "Studios"
  icon: any
  path?: string
  action?: () => void
  shortcut?: string
}

export function CommandPalette() {
  const [isOpen, setIsOpen] = useState(false)
  const [search, setSearch] = useState("")
  const [selectedIndex, setSelectedIndex] = useState(0)
  const navigate = useNavigate()
  const { resolvedTheme, setTheme } = useTheme()
  const prefersReducedMotion = useReducedMotion()
  const inputRef = useRef<HTMLInputElement>(null)
  const previousActiveElement = useRef<HTMLElement | null>(null)

  const experimentalStudiosEnabled = import.meta.env.VITE_ENABLE_EXPERIMENTAL_STUDIOS === "true"

  const allItems: PaletteItem[] = useMemo(() => {
    const base: PaletteItem[] = [
      // Actions
      {
        id: "new_campaign",
        title: "New Campaign",
        keywords: "create launch outreach sequence",
        category: "Actions",
        icon: Plus,
        path: "/elein/campaigns/new",
      },
      {
        id: "import_leads",
        title: "Import Leads",
        keywords: "csv upload sales navigator prospects",
        category: "Actions",
        icon: UserPlus,
        path: "/elein/leads",
      },
      {
        id: "connect_account",
        title: "Connect LinkedIn Account",
        keywords: "sender profile warmup proxy",
        category: "Actions",
        icon: LinkIcon,
        path: "/elein/accounts",
      },
      {
        id: "review_replies",
        title: "Review Pending Replies",
        keywords: "inbox approvals drafts messages",
        category: "Actions",
        icon: Inbox,
        path: "/elein/inbox",
      },
      {
        id: "toggle_theme",
        title: resolvedTheme === "dark" ? "Switch to Light Mode" : "Switch to Dark Mode",
        keywords: "theme appearance dark light mode",
        category: "Actions",
        icon: resolvedTheme === "dark" ? Sun : Moon,
        action: () => setTheme(resolvedTheme === "dark" ? "light" : "dark"),
      },

      // Navigation
      {
        id: "nav_dashboard",
        title: "Dashboard",
        keywords: "home analytics overview",
        category: "Navigation",
        icon: LayoutDashboard,
        path: "/elein",
      },
      {
        id: "nav_inbox",
        title: "Inbox",
        keywords: "messages replies",
        category: "Navigation",
        icon: Inbox,
        path: "/elein/inbox",
      },
      {
        id: "nav_campaigns",
        title: "Campaigns",
        keywords: "sequences outreach",
        category: "Navigation",
        icon: Target,
        path: "/elein/campaigns",
      },
      {
        id: "nav_leads",
        title: "Leads",
        keywords: "contacts prospects lists",
        category: "Navigation",
        icon: Users,
        path: "/elein/leads",
      },
      {
        id: "nav_knowledge",
        title: "Elesium Knowledge",
        keywords: "brand voice personas docs",
        category: "Navigation",
        icon: BookOpen,
        path: "/elein/knowledge",
      },
      {
        id: "nav_templates",
        title: "Templates",
        keywords: "copy snippets",
        category: "Navigation",
        icon: Copy,
        path: "/elein/templates",
      },
      {
        id: "nav_engagement",
        title: "Engagement & Content",
        keywords: "social posts comments",
        category: "Navigation",
        icon: Share2,
        path: "/elein/engagement",
      },
      {
        id: "nav_accounts",
        title: "Linked Accounts",
        keywords: "senders warmup proxies",
        category: "Navigation",
        icon: LinkIcon,
        path: "/elein/accounts",
      },
      {
        id: "nav_integrations",
        title: "Integrations",
        keywords: "webhooks crm slack hubspot",
        category: "Navigation",
        icon: Plug,
        path: "/elein/integrations",
      },
      {
        id: "nav_settings",
        title: "Settings",
        keywords: "workspace preferences limits team",
        category: "Navigation",
        icon: Settings,
        path: "/elein/settings",
      },
      {
        id: "nav_billing",
        title: "Billing",
        keywords: "credits plan invoices",
        category: "Navigation",
        icon: CreditCard,
        path: "/elein/billing",
      },
      {
        id: "nav_security",
        title: "Security (2FA)",
        keywords: "mfa authentication",
        category: "Navigation",
        icon: Shield,
        path: "/mfa-setup",
      },
    ]

    if (experimentalStudiosEnabled) {
      base.push(
        { id: "studio_sto", title: "Send-Time Optimization", category: "Studios", icon: Clock, path: "/elein/campaigns?studio=sto" },
        { id: "studio_calendar", title: "Calendar Concierge", category: "Studios", icon: Calendar, path: "/elein/campaigns?studio=calendar" },
        { id: "studio_bandit", title: "Copy Optimizer", category: "Studios", icon: Sparkles, path: "/elein/campaigns?studio=bandit" },
        { id: "studio_sentiment", title: "Sentiment Classifier", category: "Studios", icon: Activity, path: "/elein/campaigns?studio=sentiment" },
        { id: "studio_prewarm", title: "Social Pre-Warmer", category: "Studios", icon: Flame, path: "/elein/campaigns?studio=prewarm" },
        { id: "studio_boomerang", title: "Champion Revival", category: "Studios", icon: Repeat, path: "/elein/campaigns?studio=boomerang" },
        { id: "studio_event", title: "Event Harvester", category: "Studios", icon: Video, path: "/elein/campaigns?studio=event" },
        { id: "studio_abm", title: "ABM Multithreading", category: "Studios", icon: UserCheck, path: "/elein/campaigns?studio=abm" },
        { id: "studio_retargeting", title: "Omnichannel Fallback", category: "Studios", icon: Layers, path: "/elein/campaigns?studio=retargeting" }
      )
    }

    return base
  }, [resolvedTheme, setTheme, experimentalStudiosEnabled])

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        // Yield to Inbox's contextual Cmd+K command palette when active on Conversations view
        if (document.querySelector('[data-inbox-shortcuts="active"]')) {
          return
        }
        e.preventDefault()
        setIsOpen((open) => {
          if (!open) {
            previousActiveElement.current = document.activeElement as HTMLElement | null
          }
          return !open
        })
      }
      if (e.key === "Escape" && isOpen) {
        e.preventDefault()
        e.stopPropagation()
        setIsOpen(false)
      }
    }
    window.addEventListener("keydown", handleKeyDown, true)
    return () => window.removeEventListener("keydown", handleKeyDown, true)
  }, [isOpen])

  useEffect(() => {
    if (isOpen) {
      setSearch("")
      setSelectedIndex(0)
      requestAnimationFrame(() => inputRef.current?.focus())
    } else if (
      previousActiveElement.current &&
      document.contains(previousActiveElement.current) &&
      typeof previousActiveElement.current.focus === "function"
    ) {
      previousActiveElement.current.focus({ preventScroll: true })
      previousActiveElement.current = null
    }
  }, [isOpen])

  const filteredItems = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return allItems
    return allItems.filter(
      (item) =>
        item.title.toLowerCase().includes(q) ||
        item.category.toLowerCase().includes(q) ||
        (item.keywords && item.keywords.includes(q))
    )
  }, [search, allItems])

  useEffect(() => {
    setSelectedIndex(0)
  }, [search])

  const handleExecute = (item: PaletteItem) => {
    setIsOpen(false)
    if (item.action) {
      item.action()
      return
    }
    if (!item.path) return

    if (item.path.startsWith("http://") || item.path.startsWith("https://")) {
      window.open(item.path, "_blank", "noopener,noreferrer")
      return
    }

    try {
      const url = new URL(item.path, window.location.origin)
      const studioKey = url.searchParams.get("studio")
      const toolsParam = url.searchParams.get("tools")
      if (window.location.pathname.includes("/elein/campaigns") && (studioKey || toolsParam)) {
        window.dispatchEvent(
          new CustomEvent("open-ai-studio", {
            detail: { studio: studioKey, tools: toolsParam === "true" },
          })
        )
        return
      }
    } catch {
      // Fallback to direct navigation
    }
    navigate(item.path)
  }

  useEffect(() => {
    if (!isOpen) return
    const handleNavigation = (e: KeyboardEvent) => {
      if (e.key === "ArrowDown") {
        e.preventDefault()
        setSelectedIndex((i) => (i + 1) % Math.max(filteredItems.length, 1))
      } else if (e.key === "ArrowUp") {
        e.preventDefault()
        setSelectedIndex((i) => (i - 1 + filteredItems.length) % Math.max(filteredItems.length, 1))
      } else if (e.key === "Enter" && filteredItems.length > 0) {
        e.preventDefault()
        handleExecute(filteredItems[selectedIndex])
      }
    }
    window.addEventListener("keydown", handleNavigation)
    return () => window.removeEventListener("keydown", handleNavigation)
  }, [isOpen, filteredItems, selectedIndex])

  useEffect(() => {
    if (!isOpen || filteredItems.length === 0) return
    const activeItem = filteredItems[selectedIndex]
    if (activeItem) {
      const el = document.getElementById(`cmd-item-${activeItem.id}`)
      el?.scrollIntoView({ block: "nearest" })
    }
  }, [selectedIndex, filteredItems, isOpen])

  return (
    <AnimatePresence>
      {isOpen && (
        <div
          className="fixed inset-0 z-[100] flex items-start justify-center pt-[14vh] px-4 bg-black/50 backdrop-blur-xs"
          onClick={() => setIsOpen(false)}
        >
          <motion.div
            role="dialog"
            aria-modal="true"
            aria-label="Command menu"
            initial={prefersReducedMotion ? { opacity: 1 } : { opacity: 0, scale: 0.98, y: -6 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.98, y: -6 }}
            transition={{ duration: prefersReducedMotion ? 0 : 0.14, ease: [0.16, 1, 0.3, 1] }}
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-lg bg-card border border-border shadow-2xl rounded-xl overflow-hidden text-foreground"
          >
            {/* Search Bar */}
            <div className="flex items-center px-3.5 h-12 border-b border-border gap-2.5">
              <Search size={15} className="text-muted-foreground shrink-0" />
              <input
                ref={inputRef}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Type a command or search..."
                role="combobox"
                aria-expanded={isOpen}
                aria-controls="command-listbox"
                aria-activedescendant={
                  filteredItems[selectedIndex] ? `cmd-item-${filteredItems[selectedIndex].id}` : undefined
                }
                className="flex-1 bg-transparent text-sm text-foreground placeholder:text-muted-foreground focus:outline-none min-w-0"
              />
              <button
                type="button"
                onClick={() => setIsOpen(false)}
                className="px-1.5 py-0.5 bg-muted/70 hover:bg-muted border border-border rounded text-[11px] font-mono text-muted-foreground hover:text-foreground transition-colors cursor-pointer shrink-0"
              >
                esc
              </button>
            </div>

            {/* Results List */}
            <div id="command-listbox" role="listbox" className="max-h-[52vh] overflow-y-auto custom-scrollbar p-1.5">
              {filteredItems.length === 0 ? (
                <div className="py-10 text-center text-xs text-muted-foreground">
                  No results for &ldquo;{search}&rdquo;
                </div>
              ) : (
                filteredItems.map((item, index) => {
                  const Icon = item.icon
                  const isSelected = index === selectedIndex
                  const isFirstOfCategory =
                    index === 0 || filteredItems[index - 1].category !== item.category

                  return (
                    <div key={item.id}>
                      {isFirstOfCategory && (
                        <div className="px-2.5 pt-2.5 pb-1 text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                          {item.category}
                        </div>
                      )}
                      <button
                        type="button"
                        id={`cmd-item-${item.id}`}
                        role="option"
                        aria-selected={isSelected}
                        onClick={() => handleExecute(item)}
                        onMouseEnter={() => setSelectedIndex(index)}
                        className={cn(
                          "w-full h-9 px-2.5 rounded-lg flex items-center justify-between gap-3 text-left transition-colors cursor-pointer",
                          isSelected
                            ? "bg-muted text-foreground"
                            : "text-foreground/80 hover:bg-muted/50"
                        )}
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <Icon
                            size={14}
                            className={cn(
                              "shrink-0",
                              isSelected ? "text-foreground" : "text-muted-foreground"
                            )}
                          />
                          <span className="text-[13px] font-medium truncate">
                            {item.title}
                          </span>
                        </div>

                        {isSelected && (
                          <CornerDownLeft size={13} className="text-muted-foreground shrink-0" />
                        )}
                      </button>
                    </div>
                  )
                })
              )}
            </div>

            {/* Minimal Footer */}
            <div className="px-3.5 py-2 border-t border-border bg-muted/20 flex items-center justify-between text-[11px] text-muted-foreground">
              <div className="flex items-center gap-3">
                <span className="inline-flex items-center gap-1">
                  <kbd className="px-1 py-0.5 rounded bg-muted border border-border text-[11px] font-mono">↑↓</kbd>
                  <span>Move</span>
                </span>
                <span className="inline-flex items-center gap-1">
                  <kbd className="px-1 py-0.5 rounded bg-muted border border-border text-[11px] font-mono">↵</kbd>
                  <span>Open</span>
                </span>
              </div>
              <span className="font-mono text-[11px]">⌘K</span>
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  )
}
