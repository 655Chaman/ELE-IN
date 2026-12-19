import { useState, useEffect, useRef } from "react"
import { useDebounce } from "use-debounce"
import { Search, X, Layers, CheckCircle2, FileSpreadsheet, Compass, Globe, Link2, Sliders, Database, Sparkles } from "lucide-react"
import { cn } from "@/lib/utils"

export interface LeadTypeCounts {
  all?: number
  csv?: number
  sales_nav?: number
  search?: number
  linkedin_url?: number
  dynamic?: number
  hubspot?: number
}

export interface CampaignCounts {
  all?: number
  assigned?: number
  unassigned?: number
}

interface LeadFiltersProps {
  search: string
  setSearch: (val: string) => void
  listTypeFilter: string
  setListTypeFilter: (val: string) => void
  campaignFilter: string
  setCampaignFilter: (val: string) => void
  onAddLeads?: () => void
  typeCounts?: LeadTypeCounts
  campaignCounts?: CampaignCounts
  totalFilteredLeads?: number
  totalFilteredLists?: number
}

const LIST_TYPE_TABS = [
  { id: "all", label: "All Lists", icon: Layers },
  { id: "csv", label: "CSV Uploads", icon: FileSpreadsheet },
  { id: "sales_nav", label: "Sales Navigator", icon: Compass },
  { id: "search", label: "Native Search", icon: Search },
  { id: "linkedin_url", label: "Raw URLs", icon: Globe },
  { id: "dynamic", label: "Dynamic", icon: Sliders },
  { id: "hubspot", label: "HubSpot CRM", icon: Database },
]

const CAMPAIGN_TABS = [
  { id: "all", label: "All Statuses" },
  { id: "unassigned", label: "Unassigned" },
  { id: "assigned", label: "In Campaign" },
]

export function LeadFilters({
  search,
  setSearch,
  listTypeFilter,
  setListTypeFilter,
  campaignFilter,
  setCampaignFilter,
  onAddLeads: _onAddLeads,
  typeCounts,
  campaignCounts,
  totalFilteredLeads = 0,
  totalFilteredLists = 0,
}: LeadFiltersProps) {
  // Paranoia Layer 1 & 2: Local search state with 300ms debounce to eliminate keystroke API spam and URL thrashing
  const [localSearch, setLocalSearch] = useState(search)
  const [debouncedSearch] = useDebounce(localSearch, 300)
  const lastEmittedSearchRef = useRef(search)

  useEffect(() => {
    setLocalSearch(search)
    lastEmittedSearchRef.current = search
  }, [search])

  useEffect(() => {
    if (debouncedSearch !== lastEmittedSearchRef.current) {
      lastEmittedSearchRef.current = debouncedSearch
      setSearch(debouncedSearch)
    }
  }, [debouncedSearch, setSearch])

  return (
    <div className="space-y-3.5 mb-6">
      {/* ─── Top Row: Search Input + Status Segmented Control ─── */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3">
        {/* Search Bar */}
        <div className="relative flex-1 max-w-md min-h-[38px] flex items-center rounded-xl border border-border bg-card px-3.5 py-2 shadow-2xs focus-within:border-primary/60 focus-within:ring-2 focus-within:ring-ring/30 transition-all">
          <Search size={14} className="text-muted-foreground shrink-0 mr-2.5" />
          <input
            aria-label="Search lead lists"
            value={localSearch}
            onChange={(e) => setLocalSearch(e.target.value)}
            placeholder="Search lists by name, type, or tags..."
            className="flex-1 bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
          />
          {localSearch && (
            <button
              type="button"
              onClick={() => {
                lastEmittedSearchRef.current = ""
                setLocalSearch("")
                setSearch("")
              }}
              className="text-muted-foreground hover:text-foreground p-1 rounded-full hover:bg-muted transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
              aria-label="Clear search"
            >
              <X size={13} />
            </button>
          )}
        </div>

        {/* Campaign Assignment Status Segmented Control */}
        <div className="flex items-center gap-1 p-1 rounded-xl bg-muted/50 border border-border/60 self-start sm:self-auto shrink-0 max-w-full overflow-x-auto whitespace-nowrap">
          {CAMPAIGN_TABS.map((tab) => {
            const active = campaignFilter === tab.id
            const count = campaignCounts ? (campaignCounts as any)[tab.id] : undefined
            return (
              <button
                key={tab.id}
                type="button"
                aria-pressed={active}
                onClick={() => setCampaignFilter(tab.id)}
                className={cn(
                  "flex items-center gap-1.5 min-h-[30px] px-3 py-1 rounded-lg text-xs font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60",
                  active
                    ? "bg-card text-foreground font-semibold shadow-2xs border border-border/60"
                    : "text-muted-foreground hover:text-foreground hover:bg-card/40"
                )}
              >
                {tab.id === "assigned" && <Link2 size={12} className={active ? "text-primary" : "text-muted-foreground/70"} />}
                {tab.id === "unassigned" && <CheckCircle2 size={12} className={active ? "text-primary" : "text-muted-foreground/70"} />}
                <span>{tab.label}</span>
                {count !== undefined && (
                  <span className={cn(
                    "text-[11px] px-1.5 py-0.5 rounded-md font-mono font-semibold",
                    active ? "bg-primary/15 text-primary" : "bg-muted text-muted-foreground"
                  )}>
                    {count}
                  </span>
                )}
              </button>
            )
          })}
        </div>
      </div>

      {/* ─── Middle Row: Source Type Pills ─── */}
      <div className="flex flex-wrap items-center gap-1.5 py-0.5 border-t border-border/40 pt-3">
        {LIST_TYPE_TABS.map((tab) => {
          const Icon = tab.icon
          const active = listTypeFilter === tab.id
          const count = typeCounts ? (typeCounts as any)[tab.id] : undefined

          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setListTypeFilter(tab.id)}
              className={cn(
                "flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap transition-all border shrink-0 cursor-pointer",
                active
                  ? "bg-primary/10 border-primary/30 text-primary font-semibold shadow-2xs"
                  : "bg-card/50 border-border/50 text-muted-foreground hover:text-foreground hover:bg-muted/40"
              )}
            >
              <Icon size={12} className={cn(active ? "text-primary" : "text-muted-foreground/70")} />
              <span>{tab.label}</span>
              {count !== undefined && count > 0 && (
                <span
                  className={cn(
                    "text-[11px] px-1.5 py-0.5 rounded-md font-mono font-bold ml-0.5",
                    active
                      ? "bg-primary/20 text-primary"
                      : "bg-muted text-muted-foreground"
                  )}
                >
                  {count}
                </span>
              )}
            </button>
          )
        })}
      </div>

      {/* ─── Bottom Yield Summary Bar ─── */}
      <div className="flex items-center justify-between text-xs text-muted-foreground px-0.5 pt-0.5">
        <div className="flex items-center gap-2">
          <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 motion-safe:animate-pulse shrink-0" />
          <span>
            Showing <strong className="text-foreground font-semibold">{totalFilteredLists}</strong> {totalFilteredLists === 1 ? "list" : "lists"}
            {totalFilteredLeads > 0 ? (
              <> containing <strong className="text-foreground font-semibold">{totalFilteredLeads.toLocaleString()}</strong> leads</>
            ) : null}
          </span>
        </div>
        {campaignFilter === "unassigned" && totalFilteredLeads > 0 && (
          <span className="text-xs font-semibold text-emerald-700 dark:text-emerald-400 flex items-center gap-1.5 bg-emerald-500/10 px-2 py-0.5 rounded-md border border-emerald-500/20 shadow-2xs">
            <Sparkles size={11} />
            <span>Ready to enroll into a campaign</span>
          </span>
        )}
      </div>
    </div>
  )
}
