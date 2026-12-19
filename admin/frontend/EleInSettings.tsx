import { useState } from "react";
import { motion, AnimatePresence } from "motion/react";
import {
  Users,
  Building2,
  Send,
  Ban,
  Bell,
  Shield,
  Activity,
  AlertTriangle,
  Settings2,
  ChevronLeft,
  CreditCard,
} from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import { useWorkspace } from "@/contexts/WorkspaceContext";
import { EmptyState } from "@/components/EmptyState";

// Modularized Settings sections
import { TeamSettings } from "@/pages/settings/TeamSettings";
import { WorkspaceProfile } from "@/pages/settings/WorkspaceProfile";
import { SendingDefaults } from "@/pages/settings/SendingDefaults";
import { ExclusionsSettings } from "@/pages/settings/ExclusionsSettings";
import { NotificationSettings } from "@/pages/settings/NotificationSettings";
import { SecuritySettings } from "@/pages/settings/SecuritySettings";
import { AuditLogSettings } from "@/pages/settings/AuditLogSettings";
import { DangerZone } from "@/pages/settings/DangerZone";

export function EleInSettings() {
  const { activeWorkspaceId, activeWorkspace } = useWorkspace();
  const [searchParams, setSearchParams] = useSearchParams();
  const [isNavOpen, setIsNavOpen] = useState(true);

  const validTabs = ["profile", "team", "sending", "exclusions", "notifications", "security", "audit", "danger"];
  const tabParam = searchParams.get("tab");
  const activeTab = validTabs.includes(tabParam || "") ? (tabParam as string) : "profile";

  const handleTabChange = (newTab: string) => {
    setSearchParams({ tab: newTab });
  };

  const tabs = [
    { id: "profile", label: "Workspace Profile", icon: Building2 },
    { id: "team", label: "Team & Access", icon: Users },
    { id: "sending", label: "Sending Defaults", icon: Send },
    { id: "exclusions", label: "Exclusions & DNC", icon: Ban },
    { id: "notifications", label: "Notifications", icon: Bell },
    { id: "security", label: "Security", icon: Shield },
    { id: "audit", label: "Audit Log", icon: Activity },
    { id: "danger", label: "Danger Zone", icon: AlertTriangle },
  ];

  const currentTab = tabs.find((t) => t.id === activeTab) || tabs[0];

  const handleKeyDownTablist = (e: React.KeyboardEvent) => {
    const currentIndex = tabs.findIndex((t) => t.id === activeTab);
    let nextIndex = currentIndex;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      nextIndex = (currentIndex + 1) % tabs.length;
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      nextIndex = (currentIndex - 1 + tabs.length) % tabs.length;
    } else if (e.key === "Home") {
      e.preventDefault();
      nextIndex = 0;
    } else if (e.key === "End") {
      e.preventDefault();
      nextIndex = tabs.length - 1;
    } else {
      return;
    }
    const nextTab = tabs[nextIndex];
    handleTabChange(nextTab.id);
    document.getElementById(`settings-tab-${nextTab.id}`)?.focus();
  };

  if (!activeWorkspaceId) {
    return (
      <div className="max-w-3xl mx-auto p-6 sm:p-8 font-sans">
        <EmptyState
          title="No Workspace Selected"
          description="Please select or create an active workspace from the top navigation to view and manage settings."
          icon={Building2}
        />
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-full w-full bg-background text-foreground overflow-hidden font-sans">
      {/* ─── COLUMN 2: SECONDARY SIDEBAR FOR SETTINGS (DESKTOP) ─── */}
      <aside
        className={`hidden md:flex flex-col border-r border-sidebar-border bg-sidebar transition-all duration-300 ease-in-out shrink-0 z-10 ${
          isNavOpen ? "w-[240px]" : "w-16"
        }`}
      >
        {/* Area Header: Continuous 56px hairline matching Column 1 */}
        <div className="h-[56px] flex items-center justify-between px-4 border-b border-sidebar-border shrink-0">
          {isNavOpen ? (
            <div className="flex items-center gap-2 font-semibold text-[13px] tracking-widest uppercase text-sidebar-foreground min-w-0">
              <Settings2 size={16} strokeWidth={1.75} className="shrink-0" />
              <span className="truncate">Settings</span>
            </div>
          ) : (
            <button
              type="button"
              aria-label="Expand Settings navigation"
              className="w-full flex justify-center cursor-pointer text-sidebar-foreground/80 hover:text-sidebar-foreground transition-colors"
              onClick={() => setIsNavOpen(true)}
            >
              <Settings2 size={16} strokeWidth={1.75} />
            </button>
          )}

          {isNavOpen && (
            <button
              type="button"
              onClick={() => setIsNavOpen(false)}
              className="p-1 text-sidebar-foreground/75 hover:text-sidebar-foreground transition-colors cursor-pointer"
              title="Collapse Settings Sidebar"
              aria-label="Collapse Settings navigation"
            >
              <ChevronLeft size={16} />
            </button>
          )}
        </div>

        {/* Vertical Nav Items matching Knowledge Areas */}
        <nav
          role="tablist"
          aria-orientation="vertical"
          aria-label="Workspace Settings Sections"
          onKeyDown={handleKeyDownTablist}
          className="flex-1 overflow-y-auto custom-scrollbar py-3 px-3 space-y-4"
        >
          <div className="space-y-1">
            {isNavOpen && (
              <p className="px-3 text-[11px] font-semibold text-sidebar-foreground/70 uppercase tracking-widest mb-2">
                Settings Areas
              </p>
            )}

            <div className="space-y-[1px]">
              {tabs.map((tab) => {
                const Icon = tab.icon;
                const isActive = activeTab === tab.id;
                const isDanger = tab.id === "danger";

                return isNavOpen ? (
                  <button
                    key={tab.id}
                    id={`settings-tab-${tab.id}`}
                    role="tab"
                    type="button"
                    aria-selected={isActive}
                    aria-controls={`settings-tabpanel-${tab.id}`}
                    tabIndex={isActive ? 0 : -1}
                    onClick={() => handleTabChange(tab.id)}
                    className={`w-full flex items-center justify-between px-3 py-2 rounded-lg text-xs font-medium transition-colors cursor-pointer text-left ${
                      isActive
                        ? isDanger
                          ? "bg-destructive/10 text-destructive font-semibold"
                          : "bg-sidebar-accent text-sidebar-foreground font-semibold"
                        : isDanger
                          ? "text-sidebar-foreground/75 hover:text-destructive hover:bg-destructive/5"
                          : "text-sidebar-foreground/80 hover:text-sidebar-foreground hover:bg-sidebar-accent/40"
                    }`}
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <Icon
                        size={15}
                        strokeWidth={1.5}
                        className={`shrink-0 ${
                          isActive
                            ? isDanger
                              ? "text-destructive"
                              : "text-primary"
                            : "text-sidebar-foreground/80"
                        }`}
                      />
                      <span className="truncate">{tab.label}</span>
                    </div>
                  </button>
                ) : (
                  <button
                    key={tab.id}
                    id={`settings-tab-${tab.id}`}
                    role="tab"
                    type="button"
                    aria-selected={isActive}
                    aria-controls={`settings-tabpanel-${tab.id}`}
                    tabIndex={isActive ? 0 : -1}
                    title={tab.label}
                    onClick={() => handleTabChange(tab.id)}
                    className={`w-full flex justify-center py-2.5 rounded-lg transition-colors cursor-pointer ${
                      isActive
                        ? isDanger
                          ? "bg-destructive/10 text-destructive font-semibold"
                          : "bg-sidebar-accent text-primary font-semibold"
                        : "text-sidebar-foreground/80 hover:text-sidebar-foreground hover:bg-sidebar-accent/40"
                    }`}
                  >
                    <Icon size={15} strokeWidth={1.5} />
                  </button>
                );
              })}
            </div>
          </div>
        </nav>

        {/* Bottom Utility Link matching Knowledge footer */}
        <div className="p-3 border-t border-sidebar-border shrink-0">
          {isNavOpen ? (
            <Link
              to="/elein/billing"
              className="w-full flex items-center gap-3 px-3 py-2 text-sidebar-foreground/80 hover:text-foreground hover:bg-sidebar-accent/40 rounded-lg transition-colors text-xs font-medium"
            >
              <CreditCard size={15} strokeWidth={1.5} />
              <span>Billing &amp; Plan</span>
            </Link>
          ) : (
            <div className="flex flex-col items-center">
              <Link
                to="/elein/billing"
                title="Billing & Plan"
                className="p-2 text-sidebar-foreground/80 hover:text-foreground hover:bg-sidebar-accent/40 rounded-lg transition-colors"
              >
                <CreditCard size={16} strokeWidth={1.5} />
              </Link>
            </div>
          )}
        </div>
      </aside>

      {/* ─── COLUMN 3: MAIN SETTINGS WORKSPACE CANVAS ─── */}
      <div className="flex-1 min-w-0 h-full flex flex-col overflow-hidden bg-background">
        {/* Continuous 56px Top Header Bar */}
        <header className="h-[56px] border-b border-sidebar-border bg-sidebar/30 backdrop-blur-xs px-6 flex items-center justify-between shrink-0 z-10">
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-xs font-medium text-muted-foreground">Settings</span>
            <span className="text-muted-foreground/40 text-xs">/</span>
            <h1 className="text-xs font-semibold text-foreground tracking-tight truncate">
              {currentTab.label}
            </h1>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {activeWorkspace?.name && (
              <span className="hidden sm:inline-flex items-center px-2.5 py-1 rounded-md border border-border bg-card text-[11px] font-medium text-muted-foreground max-w-[200px] truncate">
                {activeWorkspace.name}
              </span>
            )}
          </div>
        </header>

        {/* Mobile Navigation Header (< md) */}
        <div className="md:hidden border-b border-sidebar-border bg-sidebar px-4 py-2.5 shrink-0">
          <div className="flex items-center justify-between mb-2">
            <span className="text-[11px] font-semibold uppercase tracking-widest text-sidebar-foreground/80">
              Section
            </span>
            <span className="text-xs font-semibold text-sidebar-foreground">{currentTab.label}</span>
          </div>
          <div className="flex gap-1.5 overflow-x-auto pb-1 no-scrollbar">
            {tabs.map((tab) => {
              const Icon = tab.icon;
              const isActive = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => handleTabChange(tab.id)}
                  className={`flex items-center gap-2 px-3 py-1.5 rounded-lg text-xs font-medium shrink-0 transition-colors cursor-pointer ${
                    isActive
                      ? "bg-sidebar-accent text-sidebar-foreground font-semibold"
                      : "text-sidebar-foreground/80 hover:text-sidebar-foreground hover:bg-sidebar-accent/40"
                  }`}
                >
                  <Icon size={14} strokeWidth={1.5} className={isActive ? "text-primary" : "text-sidebar-foreground/80"} />
                  <span>{tab.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Main Workspace Body */}
        <div className="flex-1 min-w-0 overflow-y-auto custom-scrollbar px-6 lg:px-8 py-6 pb-20">
          <div className="max-w-4xl mx-auto">
            <section
              id={`settings-tabpanel-${activeTab}`}
              role="tabpanel"
              aria-labelledby={`settings-tab-${activeTab}`}
              className="min-w-0 w-full"
            >
              <AnimatePresence mode="wait">
                <motion.div
                  key={activeTab}
                  initial={{ opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, y: -6 }}
                  transition={{ duration: 0.18, ease: "easeOut" }}
                >
                  {activeTab === "profile" && <WorkspaceProfile workspaceId={activeWorkspaceId} />}
                  {activeTab === "team" && <TeamSettings workspaceId={activeWorkspaceId} />}
                  {activeTab === "sending" && <SendingDefaults workspaceId={activeWorkspaceId} />}
                  {activeTab === "exclusions" && <ExclusionsSettings workspaceId={activeWorkspaceId} />}
                  {activeTab === "notifications" && <NotificationSettings workspaceId={activeWorkspaceId} />}
                  {activeTab === "security" && <SecuritySettings workspaceId={activeWorkspaceId} />}
                  {activeTab === "audit" && <AuditLogSettings workspaceId={activeWorkspaceId} />}
                  {activeTab === "danger" && <DangerZone workspaceId={activeWorkspaceId} />}
                </motion.div>
              </AnimatePresence>
            </section>
          </div>
        </div>
      </div>
    </div>
  );
}
