import { useState, useMemo } from "react";
import { 
  Activity, Clock, ShieldAlert, Users, User, Megaphone, AlertTriangle, 
  ChevronDown, ChevronUp, Lock, Search, ServerCrash, Zap, Download, FileJson, Calendar, X 
} from "lucide-react";
import useSWR from "swr";
import { fetcher } from "@/lib/apiClient";
import { formatDistanceToNow } from "date-fns";
import { motion, AnimatePresence } from "motion/react";
import { toast } from "sonner";
import { SettingsLoadingSkeleton } from "@/components/SettingsLoadingSkeleton";
import { EmptyState } from "@/components/EmptyState";
import { usePaywall } from "@/contexts/PaywallContext";
import { sanitizeCsvCell } from "@/lib/csvSanitize";

type Category = 'Security' | 'Team' | 'Account' | 'Campaign' | 'Deletion' | 'Other';

const getCategory = (action: string): Category => {
  if (!action || typeof action !== "string") return "Other";
  if (action.includes('deletion_')) return 'Deletion';
  if (action.includes('2fa') || action === 'member.removed') return 'Security';
  if (action.startsWith('member.') || action.startsWith('workspace.invite_')) return 'Team';
  if (action.startsWith('account.')) return 'Account';
  if (action.startsWith('campaign.')) return 'Campaign';
  return 'Other';
};

const getCategoryStyles = (category: Category) => {
  switch (category) {
    case 'Security':
      return { icon: ShieldAlert, color: 'text-destructive', bg: 'bg-destructive/10', border: 'border-destructive/30' };
    case 'Team':
      return { icon: Users, color: 'text-primary', bg: 'bg-primary/10', border: 'border-primary/30' };
    case 'Account':
      return { icon: User, color: 'text-primary/80', bg: 'bg-primary/10', border: 'border-primary/30' };
    case 'Campaign':
      return { icon: Megaphone, color: 'text-success', bg: 'bg-success/10', border: 'border-success/30' };
    case 'Deletion':
      return { icon: AlertTriangle, color: 'text-destructive', bg: 'bg-destructive/20', border: 'border-destructive/50 motion-safe:animate-pulse' };
    default:
      return { icon: Activity, color: 'text-muted-foreground', bg: 'bg-muted/20', border: 'border-border/60' };
  }
};

const parseAction = (entry: any) => {
  const targetId = entry.target_id ? entry.target_id.slice(0, 8) : 'unknown';
  const beforeState = entry.before_state || {};
  const afterState = entry.after_state || {};

  switch (entry.action) {
    case "member.invited":
    case "workspace.invite_sent":
      return `Invited ${afterState.email || 'unknown'} as ${afterState.role || 'member'}`;
    case "member.role_changed":
      return `Changed ${targetId} role from ${beforeState.role || 'unknown'} to ${afterState.role || 'unknown'}`;
    case "member.removed":
      return `Removed ${targetId} from the workspace`;
    case "account.status_updated":
      return `Account ${targetId} status changed to ${afterState.status || 'unknown'}`;
    case "workspace.deletion_requested":
      return `Initiated 14-day workspace deletion sequence`;
    case "workspace.security_updated":
    case "workspace.require_2fa_updated": {
      const enabled = afterState.require_2fa ?? afterState.enabled;
      return `2FA enforcement ${enabled ? 'enabled' : 'disabled'}`;
    }
    case "campaign.created":
      return `Created campaign ${targetId}`;
    case "campaign.paused":
      return `Paused campaign ${targetId}`;
    default: {
      if (!entry.action || typeof entry.action !== 'string') return "Unknown action";
      const str = entry.action.replace(/\./g, ' ').replace(/_/g, ' ');
      return str.charAt(0).toUpperCase() + str.slice(1);
    }
  }
};

function LogEntryRow({ entry, isLatest }: { entry: any; isLatest: boolean }) {
  const [isExpanded, setIsExpanded] = useState(false);
  const category = getCategory(entry.action);
  const styles = getCategoryStyles(category);
  const Icon = styles.icon;

  const actorLabel = entry.actor_id ? entry.actor_id.slice(0, 8) : 'system';

  return (
    <>
      <tr 
        className={`group hover:bg-muted/40 transition-colors cursor-pointer ${isLatest ? 'bg-primary/5' : ''}`}
        onClick={() => setIsExpanded(!isExpanded)}
      >
        <td className="px-6 py-4 whitespace-nowrap">
          <div className="flex items-center gap-3">
            <div className={`p-1.5 rounded-md ${styles.bg} ${styles.color}`}>
              <Icon size={16} />
            </div>
            <div className="flex flex-col">
              <span className="font-medium text-sm text-foreground flex items-center gap-2">
                {parseAction(entry)}
                {isLatest && (
                  <span className="px-1.5 py-0.5 rounded-full bg-primary/20 text-primary text-[11px] font-bold uppercase tracking-wider">
                    Latest
                  </span>
                )}
              </span>
            </div>
          </div>
        </td>
        <td className="px-6 py-4 whitespace-nowrap">
          <span className="inline-flex items-center gap-1.5 font-mono bg-muted/60 px-2 py-1 rounded-md border border-border/60 text-xs text-muted-foreground">
            <User size={12} className="opacity-70" />
            {actorLabel}
          </span>
        </td>
        <td className="px-6 py-4 whitespace-nowrap">
          <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Clock size={12} className="opacity-70" /> 
            {formatDistanceToNow(new Date(entry.created_at), { addSuffix: true })}
          </span>
        </td>
        <td className="px-6 py-4 whitespace-nowrap text-right">
          <button 
            type="button"
            className="p-1.5 rounded-lg text-muted-foreground group-hover:text-foreground transition-colors"
            aria-label="Toggle details"
          >
            {isExpanded ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
          </button>
        </td>
      </tr>
      
      <AnimatePresence>
        {isExpanded && (
          <tr>
            <td colSpan={4} className="p-0 border-b-0">
              <motion.div
                initial={{ height: 0, opacity: 0 }}
                animate={{ height: "auto", opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                transition={{ duration: 0.2 }}
                className="overflow-hidden bg-muted/20"
              >
                <div className="p-6 grid grid-cols-1 lg:grid-cols-2 gap-4 text-xs font-mono border-b border-border/60 shadow-inner">
                  {entry.before_state && Object.keys(entry.before_state).length > 0 && (
                    <div className="bg-background rounded-lg p-4 border border-border overflow-x-auto">
                      <div className="text-[11px] uppercase text-muted-foreground mb-3 font-semibold tracking-wider">Before</div>
                      <pre className="text-muted-foreground">{JSON.stringify(entry.before_state, null, 2)}</pre>
                    </div>
                  )}
                  {entry.after_state && Object.keys(entry.after_state).length > 0 && (
                    <div className="bg-background rounded-lg p-4 border border-border overflow-x-auto">
                      <div className="text-[11px] uppercase text-muted-foreground mb-3 font-semibold tracking-wider">After</div>
                      <pre className="text-foreground">{JSON.stringify(entry.after_state, null, 2)}</pre>
                    </div>
                  )}
                  {(!entry.before_state || Object.keys(entry.before_state).length === 0) && (!entry.after_state || Object.keys(entry.after_state).length === 0) && (
                    <div className="text-muted-foreground italic col-span-full py-2">No additional state details available.</div>
                  )}
                </div>
              </motion.div>
            </td>
          </tr>
        )}
      </AnimatePresence>
    </>
  );
}

export function AuditLogSettings({ workspaceId }: { workspaceId: string | null }) {
  const [filter, setFilter] = useState<Category | 'All'>('All');
  const [searchQuery, setSearchQuery] = useState("");
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [actorFilter, setActorFilter] = useState("");
  const [offset, setOffset] = useState(0);
  const pageSize = 50;
  
  const categoryParam = filter !== 'All' ? `&category=${encodeURIComponent(filter)}` : '';
  const queryParam = searchQuery.trim() ? `&q=${encodeURIComponent(searchQuery.trim())}` : '';
  
  const { data, mutate, isLoading, error } = useSWR(
    workspaceId ? `/api/workspaces/${workspaceId}/audit-log?limit=${pageSize}&offset=${offset}${categoryParam}${queryParam}` : null,
    fetcher
  );

  const { data: billing } = useSWR<{ tier?: string; tier_limits?: { can_view_audit_logs?: boolean } }>(
    workspaceId ? `/api/elein/workspaces/billing?workspace_id=${workspaceId}` : null,
    fetcher
  );
  const { openPaywall } = usePaywall();
  const isAuditLocked = Boolean(billing && !billing.tier_limits?.can_view_audit_logs) || Boolean(error && (error.status === 403 || String(error).includes('403')));

  const rawEntries = data?.entries || data?.audit_logs || [];
  const total = data?.total !== undefined ? data.total : rawEntries.length;
  const entries = useMemo(() => {
    return rawEntries.map((e: any) => ({
      ...e,
      target_type: e.resource_type || e.target_type,
      target_id: e.resource_id || e.target_id,
      after_state: e.details || e.after_state,
    }));
  }, [rawEntries]);

  const filteredEntries = useMemo(() => {
    return entries.filter((e: any) => {
      const matchesCategory = filter === 'All' || getCategory(e.action) === filter;
      if (!matchesCategory) return false;
      if (startDate && new Date(e.created_at) < new Date(startDate)) return false;
      if (endDate && new Date(e.created_at) > new Date(endDate + "T23:59:59")) return false;
      if (actorFilter && !(e.actor_id || "system").toLowerCase().includes(actorFilter.toLowerCase())) return false;
      if (!searchQuery.trim()) return true;
      const q = searchQuery.toLowerCase().trim();
      const actionText = parseAction(e).toLowerCase();
      const rawAction = String(e.action || "").toLowerCase();
      const actorText = String(e.actor_id || "").toLowerCase();
      const targetText = String(e.target_id || "").toLowerCase();
      return actionText.includes(q) || rawAction.includes(q) || actorText.includes(q) || targetText.includes(q);
    });
  }, [entries, filter, searchQuery, startDate, endDate, actorFilter]);

  const handleExportJson = () => {
    if (filteredEntries.length === 0) {
      toast.info("No audit logs to export");
      return;
    }
    const jsonStr = JSON.stringify(filteredEntries, null, 2);
    const blob = new Blob([jsonStr], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `elein-audit-log-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    toast.success("Audit log exported to JSON");
  };

  const handleExportCsv = () => {
    if (filteredEntries.length === 0) {
      toast.info("No audit logs to export");
      return;
    }
    const headers = ["Timestamp", "Category", "Event Action", "Actor ID", "Target Type", "Target ID", "Details"];
    const rows = filteredEntries.map((e: any) => [
      sanitizeCsvCell(e.created_at),
      sanitizeCsvCell(getCategory(e.action)),
      sanitizeCsvCell(parseAction(e)),
      sanitizeCsvCell(e.actor_id || "system"),
      sanitizeCsvCell(e.target_type || ""),
      sanitizeCsvCell(e.target_id || ""),
      sanitizeCsvCell(JSON.stringify(e.after_state || e.before_state || {}))
    ]);
    const csvContent = [headers.map(h => sanitizeCsvCell(h)).join(","), ...rows.map((r: string[]) => r.join(","))].join("\n");
    const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
    const blobUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = blobUrl;
    link.setAttribute("download", `elein-audit-log-${new Date().toISOString().slice(0, 10)}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(blobUrl);
    toast.success("Audit log exported to CSV");
  };

  if (!workspaceId) {
    return <EmptyState title="No Workspace Selected" description="Please select a workspace to view its audit trail." icon={Activity} />;
  }

  return (
    <div className="space-y-6">
      <div className="p-6 md:p-8 rounded-xl border border-border bg-card relative overflow-hidden shadow-sm">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-6 mb-6 relative z-10">
          <div className="flex items-center gap-4">
            <div className="p-3 bg-primary/10 rounded-xl border border-primary/20 shadow-inner">
              <Activity className="text-primary" size={24} />
            </div>
            <div>
              <div className="flex items-center gap-3">
                <h2 className="text-2xl font-bold tracking-tight text-foreground">Audit Trail</h2>
                <div className="flex items-center gap-1.5 px-2 py-0.5 rounded bg-muted/60 border border-border/60 text-[11px] font-medium text-muted-foreground uppercase tracking-widest">
                  <Lock size={10} /> Read Only
                </div>
              </div>
              <p className="text-sm text-muted-foreground mt-1">
                Immutable, reverse-chronological record of all critical events.
              </p>
            </div>
          </div>
          
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleExportCsv}
              disabled={isAuditLocked || filteredEntries.length === 0}
              className="px-3 py-1.5 rounded-xl border border-border bg-background hover:bg-muted text-xs font-semibold text-foreground flex items-center gap-1.5 transition-colors disabled:opacity-40 disabled:cursor-not-allowed shadow-2xs cursor-pointer"
              title="Export displayed audit events to spreadsheet CSV"
            >
              <Download size={13} />
              <span>CSV</span>
            </button>
            <button
              type="button"
              onClick={handleExportJson}
              disabled={isAuditLocked || filteredEntries.length === 0}
              className="px-3 py-1.5 rounded-xl border border-border bg-background hover:bg-muted text-xs font-semibold text-foreground flex items-center gap-1.5 transition-colors disabled:opacity-40 disabled:cursor-not-allowed shadow-2xs cursor-pointer"
              title="Export complete structured audit events to JSON"
            >
              <FileJson size={13} />
              <span>JSON</span>
            </button>
          </div>
        </div>

        {/* Date and Actor Filters */}
        <div className="flex flex-wrap items-center gap-3 mb-6 p-3 rounded-xl bg-muted/20 border border-border text-xs">
          <div className="flex items-center gap-1.5 text-muted-foreground font-medium">
            <Calendar size={13} />
            <span>Date Range:</span>
          </div>
          <input
            type="date"
            value={startDate}
            onChange={(e) => setStartDate(e.target.value)}
            className="px-2.5 py-1 bg-background border border-border rounded-lg text-xs text-foreground focus:outline-hidden"
          />
          <span className="text-muted-foreground">to</span>
          <input
            type="date"
            value={endDate}
            onChange={(e) => setEndDate(e.target.value)}
            className="px-2.5 py-1 bg-background border border-border rounded-lg text-xs text-foreground focus:outline-hidden"
          />
          {(startDate || endDate) && (
            <button
              type="button"
              onClick={() => { setStartDate(""); setEndDate(""); }}
              className="p-1 hover:bg-muted text-muted-foreground rounded cursor-pointer"
              title="Clear date filter"
            >
              <X size={13} />
            </button>
          )}

          <div className="ml-auto flex items-center gap-2">
            <span className="text-muted-foreground font-medium">Actor:</span>
            <input
              type="text"
              placeholder="Filter actor ID..."
              value={actorFilter}
              onChange={(e) => setActorFilter(e.target.value)}
              className="px-2.5 py-1 bg-background border border-border rounded-lg text-xs text-foreground focus:outline-hidden w-32"
            />
          </div>
        </div>

        {/* Filter and Search Bar */}
        <div className="flex flex-col lg:flex-row items-stretch lg:items-center justify-between gap-3 mb-6">
          <div className="relative flex-1 min-w-[200px]">
            <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
            <input
              type="text"
              placeholder="Search events or actors..."
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                setOffset(0);
              }}
              disabled={isAuditLocked}
              className="w-full pl-9 pr-3 py-2 bg-background border border-border rounded-xl text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-primary/50 transition-all disabled:opacity-50"
            />
          </div>

          <div className="flex flex-wrap items-center gap-1 bg-background/50 p-1 rounded-xl border border-border/60">
            {(['All', 'Security', 'Team', 'Account', 'Campaign', 'Deletion', 'Other'] as const).map((f) => (
              <button
                type="button"
                key={f}
                disabled={isAuditLocked}
                onClick={() => {
                  setFilter(f);
                  setOffset(0);
                }}
                className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap ${
                  filter === f 
                    ? 'bg-primary text-primary-foreground shadow-sm' 
                    : 'text-muted-foreground hover:text-foreground hover:bg-muted/40'
                } disabled:opacity-50`}
              >
                {f}
              </button>
            ))}
          </div>
        </div>

        {/* Unmigrated Schema Warning Banner */}
        {data?.unmigrated && (
          <div className="mb-6 p-4 rounded-xl border border-amber-500/30 bg-amber-500/10 flex items-center gap-3">
            <AlertTriangle size={18} className="text-amber-500 shrink-0" />
            <p className="text-xs text-amber-700 dark:text-amber-400">
              The <strong>audit_log</strong> database table is pending final Supabase migration. Activity will begin recording as soon as the consolidated SQL script is executed.
            </p>
          </div>
        )}

        {/* In-Situ Pay Ramp Banner */}
        {isAuditLocked && (
          <div className="mb-8 p-5 rounded-xl bg-gradient-to-r from-amber-500/10 via-primary/10 to-amber-500/5 border border-amber-500/30 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
            <div className="flex items-start gap-3.5">
              <div className="p-2.5 bg-amber-500/10 rounded-xl text-amber-700 dark:text-amber-400 shrink-0 mt-0.5">
                <Lock size={20} />
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <h3 className="text-sm font-bold text-foreground">
                    Growth Pro Feature: Real-time Compliance Audit Trail
                  </h3>
                  <span className="text-[11px] font-extrabold uppercase px-2 py-0.5 bg-amber-500/20 text-amber-700 dark:text-amber-400 rounded-full border border-amber-500/30">
                    Pro Gated
                  </span>
                </div>
                <p className="text-xs text-muted-foreground mt-1 max-w-xl leading-relaxed">
                  Free tier workspaces do not record or display historical compliance audit trails. Upgrade to Growth Pro to access immutable actor logs, security event history, role changes, and member access tracking.
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => openPaywall({ featureName: "Workspace Compliance Audit Logs" })}
              className="px-4 py-2 bg-gradient-to-r from-amber-500 to-amber-600 hover:from-amber-600 hover:to-amber-700 text-white rounded-xl text-xs font-bold shadow-sm shadow-amber-500/25 shrink-0 flex items-center gap-1.5 transition-all cursor-pointer"
            >
              <Zap size={13} className="fill-current" />
              Upgrade to Growth Pro
            </button>
          </div>
        )}

        {isAuditLocked ? (
          <div className="relative rounded-xl border border-border/60 overflow-hidden bg-background/50 p-8 text-center flex flex-col items-center justify-center min-h-[300px]">
            <div className="p-3.5 bg-amber-500/10 text-amber-500 rounded-xl mb-4">
              <Lock size={28} />
            </div>
            <h3 className="text-base font-bold text-foreground mb-1">Audit Trail Locked on Free Tier</h3>
            <p className="text-xs text-muted-foreground max-w-md mb-6 leading-relaxed">
              Every sensitive action (invites, role delegations, security changes, deletions) is captured securely on our Pro and Enterprise infrastructure for regulatory and compliance transparency.
            </p>
            <button
              type="button"
              onClick={() => openPaywall({ featureName: "Workspace Compliance Audit Logs" })}
              className="px-6 py-2.5 bg-primary text-primary-foreground text-xs font-bold rounded-xl shadow-md shadow-primary/20 hover:bg-primary/90 transition-colors flex items-center gap-2 cursor-pointer"
            >
              <Zap size={14} className="fill-current" />
              Unlock Compliance Audit Trail
            </button>
          </div>
        ) : error ? (
          <div className="flex flex-col items-center justify-center py-16 text-center border border-destructive/20 rounded-xl bg-destructive/5 gap-2">
            <ServerCrash className="text-destructive mb-1" size={32} />
            <h3 className="text-base font-semibold text-destructive">Failed to load audit logs</h3>
            <p className="text-sm text-destructive/70">There was an error communicating with the server.</p>
            <button
              type="button"
              onClick={() => mutate()}
              className="mt-2 px-4 py-1.5 rounded-lg bg-destructive text-destructive-foreground text-xs font-semibold hover:bg-destructive/90 transition-colors cursor-pointer"
            >
              Retry
            </button>
          </div>
        ) : isLoading ? (
          <SettingsLoadingSkeleton />
        ) : filteredEntries.length === 0 ? (
          <EmptyState 
            title="No activity found" 
            description={filter === 'All' && !searchQuery ? "No audit logs have been recorded in this workspace yet." : `No events matching your search or "${filter}" filter were found.`} 
            icon={Search} 
          />
        ) : (
          <div className="flex flex-col gap-6">
            <div className="w-full overflow-x-auto rounded-xl border border-border/60 bg-card shadow-sm relative">
              <table className="w-full text-sm text-left">
                <thead className="text-xs text-muted-foreground uppercase bg-muted/40 sticky top-0 z-10 border-b border-border/60">
                  <tr>
                    <th className="px-6 py-4 font-semibold tracking-wider">Event</th>
                    <th className="px-6 py-4 font-semibold tracking-wider">Actor</th>
                    <th className="px-6 py-4 font-semibold tracking-wider">Time</th>
                    <th className="px-6 py-4 font-semibold tracking-wider text-right">Details</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/30">
                  {filteredEntries.map((entry: any, i: number) => (
                    <LogEntryRow 
                      key={entry.id || i} 
                      entry={entry} 
                      isLatest={i === 0 && filter === 'All' && !searchQuery && offset === 0} 
                    />
                  ))}
                </tbody>
              </table>
            </div>
            
            {/* Pagination Controls */}
            <div className="flex items-center justify-between pt-2">
              <span className="text-xs text-muted-foreground">
                Showing {entries.length > 0 ? offset + 1 : 0}-{Math.min(offset + entries.length, total)} of {total} {total === 1 ? 'event' : 'events'} (Page {Math.floor(offset / pageSize) + 1})
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={offset === 0}
                  onClick={() => setOffset(prev => Math.max(0, prev - pageSize))}
                  className="px-4 py-2 rounded-xl border border-border bg-background hover:bg-muted/40 text-xs font-medium text-foreground transition-colors disabled:opacity-40 disabled:cursor-not-allowed shadow-xs cursor-pointer"
                >
                  Previous
                </button>
                <button
                  type="button"
                  disabled={offset + entries.length >= total || entries.length < pageSize}
                  onClick={() => setOffset(prev => prev + pageSize)}
                  className="px-4 py-2 rounded-xl border border-border bg-background hover:bg-muted/40 text-xs font-medium text-foreground transition-colors disabled:opacity-40 disabled:cursor-not-allowed shadow-xs cursor-pointer"
                >
                  Next
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
