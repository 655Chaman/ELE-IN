import { useState, useEffect } from 'react';
import { Outlet, Link, useLocation, useNavigate } from 'react-router-dom';
import { 
  ChevronRight, ChevronLeft, Target, 
  Settings, User, Mail, Users, LayoutDashboard,
  Copy, Link as LinkIcon, Plug, CreditCard,
  CheckCircle, AlertTriangle, Shield, Share2, RefreshCw,
  Search, Menu, X
} from 'lucide-react';

import { ApiKeyModal } from './ApiKeyModal';
import { CommandPalette } from './CommandPalette';
import { useKeys } from "@/hooks/useDashboard";
import { useAuth } from "@/lib/AuthContext";
import { useTheme } from './ThemeProvider';
import { useWorkspace } from '../contexts/WorkspaceContext';
import { AnimatedThemeToggler } from './ui/animated-theme-toggler';
import { OfflineBanner } from './OfflineBanner';

import { toast } from 'sonner';
import { fetchWithAuth } from '@/lib/apiClient';
import { PauseOctagon, Building2, ChevronDown } from 'lucide-react';
import { CreditBadge } from './billing/CreditBadge';
import { OnboardingChecklistWidget } from './onboarding/OnboardingChecklistWidget';
import { ElesiumLogo } from './ElesiumLogo';

export function AppLayout() {
  const [isSidebarOpen, setIsSidebarOpen] = useState(true);
  const [isMobileSidebarOpen, setIsMobileSidebarOpen] = useState(false);
  const [showPanicConfirm, setShowPanicConfirm] = useState(false);
  const [isPausing, setIsPausing] = useState(false);
  const [activeMarket, setActiveMarket] = useState("biotech");
  const [isModalOpen, setModalOpen] = useState(false);
  const [isWorkspaceDropdownOpen, setIsWorkspaceDropdownOpen] = useState(false);

  const navigate = useNavigate();
  const { signOut, user } = useAuth();
  const { resolvedTheme, setTheme } = useTheme();
  // Security: strictly derive admin status from server-controlled app_metadata (never user-writable user_metadata)
  const userRole = (user?.app_metadata?.role || '').toLowerCase();
  const isUserAdmin = userRole === 'admin' || userRole === 'superadmin' || user?.app_metadata?.is_admin === true;
  const { keys, saveKeys } = useKeys(isUserAdmin && isModalOpen);
  const { workspaces, activeWorkspaceId, activeWorkspaceTier, setActiveWorkspaceId, isPendingDeletion, myAgencies, refreshWorkspaces } = useWorkspace();
  const [isRestoringWorkspace, setIsRestoringWorkspace] = useState(false);
  const location = useLocation();

  const handleCancelDeletion = async () => {
    if (!activeWorkspaceId) return;
    setIsRestoringWorkspace(true);
    try {
      const res = await fetchWithAuth(`/api/workspaces/${activeWorkspaceId}/cancel-deletion`, {
        method: 'POST'
      });
      if (!res.ok) {
        const errPayload = await res.json().catch(() => null);
        throw new Error(errPayload?.detail || 'Failed to cancel workspace deletion');
      }
      await refreshWorkspaces();
      toast.success('Workspace deletion cancelled! All data mutations are now active.');
    } catch (e: any) {
      toast.error(e?.message || 'Could not cancel deletion.');
    } finally {
      setIsRestoringWorkspace(false);
    }
  };

  // Auto-close mobile drawer on navigation (PERF-16)
  useEffect(() => {
    setIsMobileSidebarOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Guard against typing in text inputs, textareas, contenteditable, or ARIA textboxes (PERF-11 / INB-09)
      const target = e.target as HTMLElement | null;
      if (
        target &&
        target instanceof HTMLElement && (
          target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.isContentEditable ||
          (typeof target.getAttribute === 'function' && target.getAttribute('role') === 'textbox')
        )
      ) {
        return;
      }

      // Sidebar toggle shortcut: Cmd+B / Ctrl+B or Cmd+\ (VS Code / Linear convention; never hijacks Cmd+X Cut)
      if ((e.metaKey || e.ctrlKey) && (e.key.toLowerCase() === 'b' || e.key === '\\')) {
        e.preventDefault();
        setIsSidebarOpen(prev => !prev);
      }
      if (e.key === 'Escape') {
        if (isWorkspaceDropdownOpen) {
          setIsWorkspaceDropdownOpen(false);
        }
        if (isMobileSidebarOpen) {
          setIsMobileSidebarOpen(false);
        }
        if (showPanicConfirm && !isPausing) {
          setShowPanicConfirm(false);
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isWorkspaceDropdownOpen, isMobileSidebarOpen, showPanicConfirm, isPausing]);

  const handleSelectWorkspace = (ws: { id: string; name: string }) => {
    if (ws.id !== activeWorkspaceId) {
      const currentPath = location.pathname.replace(/\/+$/, '');
      setActiveWorkspaceId(ws.id);
      if (currentPath.startsWith('/elein/campaigns/') && currentPath !== '/elein/campaigns/new') {
        navigate('/elein/campaigns', { replace: true });
      } else if (currentPath.startsWith('/elein/leads/')) {
        navigate('/elein/leads', { replace: true });
      }
      toast.success(`Switched to ${ws.name}`, { duration: 1800 });
    }
    setIsWorkspaceDropdownOpen(false);
  };

  const navCategories = [
    {
      title: "MAIN",
      items: [
        { label: 'Dashboard', icon: <LayoutDashboard size={15} strokeWidth={1.75} />, href: '/elein' },
        { label: 'Inbox', icon: <Mail size={15} strokeWidth={1.75} />, href: '/elein/inbox' },
        { label: 'Campaigns', icon: <Target size={15} strokeWidth={1.75} />, href: '/elein/campaigns' },
        { label: 'Leads', icon: <Users size={15} strokeWidth={1.75} />, href: '/elein/leads' },
        ...(isUserAdmin ? [{ label: 'Admin', icon: <Shield size={15} strokeWidth={1.75} />, href: '/elein/admin' }] : []),
      ]
    },
    {
      title: "ASSETS",
      items: [
        { label: 'Elesium Knowledge', icon: <ElesiumLogo size={15} />, href: '/elein/knowledge' },
        { label: 'Templates', icon: <Copy size={15} strokeWidth={1.75} />, href: '/elein/templates' },
        { label: 'Engagement & Content', icon: <Share2 size={15} strokeWidth={1.75} />, href: '/elein/engagement' },
        ...(import.meta.env.VITE_ENABLE_EXPERIMENTAL_STUDIOS === 'true'
          ? [{ label: 'Elesium Growth Tools', icon: <ElesiumLogo size={15} />, href: '/elein/campaigns?tools=true' }]
          : []),
      ]
    },
    {
      title: "INFRASTRUCTURE",
      items: [
        { label: 'Linked Accounts', icon: <LinkIcon size={15} strokeWidth={1.75} />, href: '/elein/accounts' },
        { label: 'Integrations', icon: <Plug size={15} strokeWidth={1.75} />, href: '/elein/integrations' },
      ]
    },
    {
      title: "WORKSPACE",
      items: [
        { label: 'Settings', icon: <Settings size={15} strokeWidth={1.75} />, href: '/elein/settings' },
        { label: 'Billing', icon: <CreditCard size={15} strokeWidth={1.75} />, href: '/elein/billing' },
        { label: 'Security (2FA)', icon: <Shield size={15} strokeWidth={1.75} />, href: '/mfa-setup' },
        { label: 'API & Webhooks', icon: <Plug size={15} strokeWidth={1.75} />, onClick: () => setModalOpen(true) },
      ]
    }
  ];

  return (
    <div className="h-[100dvh] bg-background text-foreground flex flex-col overflow-hidden text-sm font-sans selection:bg-primary/30">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-[9999] focus:px-4 focus:py-2 focus:bg-primary focus:text-primary-foreground focus:rounded-lg focus:shadow-2xl focus:font-semibold focus:outline-none focus:ring-2 focus:ring-ring"
      >
        Skip to main content
      </a>
      <OfflineBanner />
      {isPendingDeletion && (
        <div className="w-full bg-destructive/95 text-white text-xs font-semibold flex items-center justify-between gap-3 py-2.5 px-4 sticky top-0 z-50 backdrop-blur-md">
          <div className="flex items-center gap-2">
            <AlertTriangle size={16} className="shrink-0 motion-safe:animate-pulse text-white" />
            <span>
              This workspace is scheduled for statutory deletion (14-day grace period). All data mutations are locked.
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleCancelDeletion}
              disabled={isRestoringWorkspace}
              className="px-3 py-1 rounded bg-white text-destructive hover:bg-white/90 font-bold transition-all shadow-xs cursor-pointer disabled:opacity-50 flex items-center gap-1.5"
            >
              <RefreshCw size={11} className={isRestoringWorkspace ? "animate-spin" : ""} />
              <span>{isRestoringWorkspace ? "Restoring..." : "Cancel Deletion & Restore"}</span>
            </button>
            <Link to="/elein/settings" className="underline hover:opacity-80 transition-opacity text-xs ml-1 font-medium">
              View Settings
            </Link>
          </div>
        </div>
      )}
      {/* Mobile Top Navigation Bar (PERF-16) */}
      <header className="md:hidden h-14 border-b border-sidebar-border bg-sidebar/95 backdrop-blur-md px-3.5 flex items-center justify-between shrink-0 z-20">
        <div className="flex items-center gap-2.5">
          <button
            type="button"
            onClick={() => setIsMobileSidebarOpen(true)}
            aria-label="Open navigation menu"
            className="size-9 rounded-lg border border-border text-foreground hover:bg-muted transition-colors flex items-center justify-center cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
          >
            <Menu size={18} />
          </button>
          <div className="flex items-center gap-2 font-semibold text-[13px] tracking-widest uppercase text-sidebar-foreground">
            <img src="/logo-icon.png" alt="Ele-in" width={20} height={20} className="w-5 h-5 object-cover rounded-md" />
            <span>ELE-IN</span>
          </div>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true }))}
            aria-label="Quick search"
            title="Quick search (⌘K)"
            className="size-9 rounded-lg hover:bg-muted text-sidebar-foreground/80 hover:text-sidebar-foreground transition-colors flex items-center justify-center cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
          >
            <Search size={17} />
          </button>
          <AnimatedThemeToggler variant="circle" theme={resolvedTheme} onThemeChange={setTheme} />
        </div>
      </header>

      {/* Mobile Sidebar Overlay Drawer (PERF-16) */}
      {isMobileSidebarOpen && (
        <div className="fixed inset-0 z-50 md:hidden flex">
          <div 
            className="fixed inset-0 bg-background/80 backdrop-blur-xs transition-opacity"
            onClick={() => setIsMobileSidebarOpen(false)}
            role="presentation"
            aria-hidden="true"
          />
          <aside className="relative w-72 max-w-[82vw] bg-sidebar border-r border-sidebar-border shadow-2xl flex flex-col z-50 h-full animate-in slide-in-from-left duration-200">
            <div className="h-[56px] flex items-center justify-between px-4 border-b border-sidebar-border shrink-0">
              <div className="flex items-center gap-2 font-semibold text-[13px] tracking-widest uppercase text-sidebar-foreground">
                <img src="/logo-icon.png" alt="Ele-in" width={24} height={24} className="w-6 h-6 object-cover rounded-md" />
                ELE-IN
              </div>
              <button
                type="button"
                onClick={() => setIsMobileSidebarOpen(false)}
                className="size-9 rounded-lg text-sidebar-foreground/75 hover:text-sidebar-foreground hover:bg-sidebar-accent/60 transition-colors flex items-center justify-center cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring"
                aria-label="Close navigation menu"
              >
                <X size={18} />
              </button>
            </div>

            {workspaces.length > 0 && (
              <div className="px-3 py-3 border-b border-sidebar-border shrink-0 space-y-1.5">
                <label
                  htmlFor="mobile-workspace-switcher"
                  className="block px-1 text-[11px] font-semibold text-muted-foreground uppercase tracking-wider"
                >
                  Workspace
                </label>
                <select
                  id="mobile-workspace-switcher"
                  value={activeWorkspaceId || workspaces[0]?.id || ''}
                  onChange={(e) => {
                    const picked = workspaces.find((w) => w.id === e.target.value);
                    if (picked) {
                      handleSelectWorkspace(picked);
                      setIsMobileSidebarOpen(false);
                    }
                  }}
                  aria-label="Switch workspace"
                  className="w-full h-9 rounded-lg border border-sidebar-border bg-background px-2.5 text-sm font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring"
                >
                  {workspaces.map((ws) => (
                    <option key={ws.id} value={ws.id}>
                      {ws.name} ({ws.account_count || 0} account{ws.account_count !== 1 ? 's' : ''})
                    </option>
                  ))}
                </select>
              </div>
            )}

            <nav className="flex-1 overflow-y-auto custom-scrollbar py-4 px-3 space-y-5">
              {navCategories.map((category, idx) => (
                <div key={idx} className="space-y-1">
                  <p className="px-3 text-[11px] font-semibold text-muted-foreground uppercase tracking-wider mb-1.5">
                    {category.title}
                  </p>
                  <div className="space-y-0.5">
                    {category.items.map(item => {
                      const normalizedPath = location.pathname.replace(/\/$/, '') || '/';
                      const isActive = item.href ? ((item.href === '/' || item.href === '/elein') ? normalizedPath === item.href : normalizedPath.startsWith(item.href)) : false;
                      return item.href ? (
                        <Link
                          key={item.label}
                          to={item.href}
                          aria-current={isActive ? 'page' : undefined}
                          onClick={() => setIsMobileSidebarOpen(false)}
                          className={`w-full min-h-[40px] flex items-center gap-3 px-3 py-2 rounded-lg text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring ${
                            isActive 
                              ? 'bg-sidebar-accent text-sidebar-foreground font-semibold' 
                              : 'text-sidebar-foreground/80 hover:text-sidebar-foreground hover:bg-sidebar-accent/50'
                          }`}
                        >
                          <div className={`shrink-0 ${isActive ? 'text-primary' : 'text-sidebar-foreground/75'}`}>
                            {item.icon}
                          </div>
                          <span>{item.label}</span>
                        </Link>
                      ) : (
                        <button
                          key={item.label}
                          type="button"
                          onClick={() => {
                            item.onClick?.();
                            setIsMobileSidebarOpen(false);
                          }}
                          className="w-full min-h-[40px] flex items-center gap-3 px-3 py-2 rounded-lg text-sm font-medium text-sidebar-foreground/80 hover:text-sidebar-foreground hover:bg-sidebar-accent/50 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring"
                        >
                          <div className="shrink-0 text-sidebar-foreground/75">{item.icon}</div>
                          <span>{item.label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
            </nav>

            <div className="p-3 border-t border-sidebar-border space-y-1">
              <button 
                type="button"
                onClick={() => {
                  signOut();
                  setIsMobileSidebarOpen(false);
                }}
                className="w-full min-h-[40px] flex items-center gap-3 px-3 py-2 text-sidebar-foreground/80 hover:text-destructive hover:bg-destructive/10 rounded-lg transition-colors text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring"
              >
                <User size={15} strokeWidth={1.75} />
                <span>Sign Out</span>
              </button>
            </div>
          </aside>
        </div>
      )}

      <div className="flex-1 flex overflow-hidden min-w-0 w-full">
        {/* Global Left Sidebar (Desktop) */}
        <aside className={`hidden md:flex flex-col border-r border-sidebar-border bg-sidebar transition-[width] duration-150 ease-out shrink-0 z-20 ${isSidebarOpen ? 'w-[244px]' : 'w-14'}`}>
          
          {/* Brand Header */}
          <div className={`h-[56px] flex items-center border-b border-sidebar-border shrink-0 ${isSidebarOpen ? 'justify-between px-3.5 gap-2' : 'justify-center px-0'}`}>
            {isSidebarOpen && (
              <div className="flex items-center gap-2 font-semibold text-[13px] tracking-widest uppercase text-sidebar-foreground min-w-0">
                <img src="/logo-icon.png" alt="Ele-in" width={22} height={22} className="w-5.5 h-5.5 object-cover rounded-md shrink-0" />
                <span className="truncate">ELE-IN</span>
              </div>
            )}
            
            <button 
              type="button"
              onClick={() => setIsSidebarOpen(prev => !prev)}
              className="size-8 rounded-lg border border-sidebar-border bg-background hover:bg-muted text-foreground flex items-center justify-center transition-colors cursor-pointer shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring"
              title={isSidebarOpen ? "Collapse sidebar (⌘B)" : "Expand sidebar (⌘B)"}
              aria-label={isSidebarOpen ? "Collapse sidebar" : "Expand sidebar"}
            >
              {isSidebarOpen ? <ChevronLeft size={14} /> : <ChevronRight size={14} />}
            </button>
          </div>

          {/* Workspace Switcher */}
          {isSidebarOpen ? (
            <div className="px-3 pt-2 pb-1">
              <div className="flex items-center justify-between px-1 mb-1">
                <p className="text-[11px] font-semibold text-sidebar-foreground/70 uppercase tracking-widest">
                  Current Workspace
                </p>
                {myAgencies && myAgencies.some(a => a.role === 'owner' || a.role === 'admin') && (
                  <button 
                    type="button"
                    onClick={(e) => {
                      e.preventDefault();
                      navigate('/elein/agency');
                    }}
                    className="text-sidebar-foreground/80 hover:text-primary transition-colors flex items-center gap-1 text-[11px] font-semibold uppercase tracking-widest cursor-pointer"
                    title="Agency Management"
                  >
                    <Building2 size={10} />
                    Agency
                  </button>
                )}
              </div>

              <div className="relative w-full" id="workspace-dropdown-container">
                {/* Invisible backdrop for closing when clicking outside */}
                {isWorkspaceDropdownOpen && (
                  <div 
                    className="fixed inset-0 z-40" 
                    onClick={() => setIsWorkspaceDropdownOpen(false)}
                    role="presentation"
                    aria-hidden="true"
                  />
                )}
                
                <button 
                  type="button"
                  onClick={() => setIsWorkspaceDropdownOpen(!isWorkspaceDropdownOpen)}
                  aria-expanded={isWorkspaceDropdownOpen}
                  aria-haspopup="listbox"
                  aria-label="Switch workspace"
                  className="w-full flex items-center justify-between p-1.5 rounded-lg hover:bg-sidebar-accent/40 transition-colors border border-transparent hover:border-sidebar-border/50 group relative z-50 cursor-pointer"
                >
                  <div className="flex items-center gap-2.5 min-w-0 flex-1">
                    {(() => {
                      const activeWs = workspaces.find(w => w.id === activeWorkspaceId) || workspaces[0];
                      const wsTier = (activeWs?.tier || activeWorkspaceTier || 'FREE').toUpperCase();
                      const isEnt = wsTier === 'ENTERPRISE' || Boolean(activeWs?.is_platform_owner);
                      const isAg = wsTier === 'AGENCY';
                      const isPr = wsTier === 'PRO' || wsTier === 'GROWTH';
                      return (
                        <>
                          <div className={`w-8 h-8 rounded-md flex items-center justify-center text-[11px] font-bold tracking-wider shrink-0 shadow-xs ${
                            isEnt ? 'bg-amber-500/15 border border-amber-500/30 text-amber-700 dark:text-amber-400' :
                            isAg ? 'bg-sky-500/15 border border-sky-500/30 text-sky-700 dark:text-sky-400' :
                            isPr ? 'bg-emerald-500/15 border border-emerald-500/30 text-emerald-600 dark:text-emerald-400' :
                            'bg-primary/10 border border-primary/20 text-primary'
                          }`}>
                            {activeWs?.name?.substring(0, 2).toUpperCase() || "WS"}
                          </div>
                          <div className="flex flex-col items-start min-w-0 flex-1">
                            <span className="text-[13px] font-semibold text-sidebar-foreground truncate w-full text-left leading-tight">
                              {activeWs?.name || "Loading..."}
                            </span>
                            <div className="flex items-center gap-1.5 mt-0.5 max-w-full">
                              <span className={`px-1.5 py-px rounded text-[11px] font-bold uppercase tracking-wider shrink-0 border ${
                                isEnt ? 'bg-amber-500/10 text-amber-700 dark:text-amber-400 border-amber-500/25' :
                                isAg ? 'bg-sky-500/10 text-sky-700 dark:text-sky-400 border-sky-500/25' :
                                isPr ? 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/25' :
                                'bg-muted text-muted-foreground border-border/60'
                              }`}>
                                {isEnt ? 'Enterprise' : isAg ? 'Agency' : isPr ? 'Pro' : 'Free'}
                              </span>
                              <span className="text-[11px] text-sidebar-foreground/70 font-medium truncate">
                                {activeWs?.account_count || 0} account{activeWs?.account_count !== 1 ? 's' : ''}
                              </span>
                            </div>
                          </div>
                        </>
                      );
                    })()}
                  </div>
                  <ChevronDown size={14} className={`text-sidebar-foreground/70 transition-transform duration-200 group-hover:text-sidebar-foreground shrink-0 ml-1 ${isWorkspaceDropdownOpen ? 'rotate-180' : ''}`} />
                </button>
                
                {isWorkspaceDropdownOpen && (
                  <div className="absolute z-50 w-[260px] left-0 mt-2 bg-popover border border-border rounded-lg shadow-xl overflow-hidden py-1 animate-in fade-in zoom-in-95 duration-100">
                    <div className="px-3 py-2 border-b border-border/50">
                      <span className="text-[11px] font-bold text-muted-foreground uppercase tracking-wider">Switch Workspace</span>
                    </div>
                    <div className="max-h-[300px] overflow-y-auto custom-scrollbar p-1.5 space-y-0.5">
                      {workspaces.map(ws => (
                        <button
                          type="button"
                          key={ws.id}
                          onClick={() => handleSelectWorkspace(ws)}
                          className={`w-full flex items-center gap-3 p-2 rounded-lg text-left transition-all ${ws.id === activeWorkspaceId ? 'bg-primary/10' : 'hover:bg-muted'}`}
                        >
                          <div className={`w-8 h-8 rounded-md flex items-center justify-center text-[11px] font-bold shrink-0 ${ws.id === activeWorkspaceId ? 'bg-primary text-primary-foreground shadow-sm' : 'bg-muted-foreground/10 text-muted-foreground'}`}>
                            {ws.name.substring(0, 2).toUpperCase()}
                          </div>
                          <div className="flex flex-col truncate">
                            <span className={`text-sm truncate ${ws.id === activeWorkspaceId ? 'font-bold text-foreground' : 'font-medium text-foreground/80'}`}>{ws.name}</span>
                            <span className="text-[11px] text-muted-foreground">{ws.account_count} account{ws.account_count !== 1 ? 's' : ''}</span>
                          </div>
                          {ws.id === activeWorkspaceId && (
                             <div className="ml-auto shrink-0 text-primary">
                               <CheckCircle size={14} strokeWidth={2.5} />
                             </div>
                          )}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="px-2 pt-3 pb-2 flex justify-center">
              {(() => {
                const activeWs = workspaces.find(w => w.id === activeWorkspaceId);
                const name = activeWs?.name || "WS";
                const initials = name.substring(0, 2).toUpperCase();
                return (
                  <button
                    type="button"
                    onClick={() => setIsSidebarOpen(true)}
                    className="w-9 h-9 rounded-lg bg-primary/10 border border-primary/20 text-primary flex items-center justify-center text-[11px] font-bold tracking-wider hover:bg-primary/20 transition-colors cursor-pointer shrink-0"
                    title={name}
                    aria-label={`Current workspace: ${name}. Click to expand sidebar.`}
                  >
                    {initials}
                  </button>
                );
              })()}
            </div>
          )}

          <CreditBadge key={activeWorkspaceId || 'default'} workspaceId={activeWorkspaceId || ''} isSidebarOpen={isSidebarOpen} />
          
          {/* Quick Search & Command Palette Trigger (Cmd+K) */}
          <div className="px-3 py-1.5">
            {isSidebarOpen ? (
              <button
                type="button"
                onClick={() => {
                  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true }))
                }}
                className="w-full min-h-[34px] flex items-center justify-between px-2.5 py-1.5 rounded-lg bg-sidebar-accent/40 hover:bg-sidebar-accent/70 border border-sidebar-border/60 text-sidebar-foreground/80 hover:text-sidebar-foreground transition-colors text-xs cursor-pointer group shadow-2xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring"
                title="Search or execute actions (⌘K)"
              >
                <div className="flex items-center gap-2">
                  <Search size={13} className="text-sidebar-foreground/75 group-hover:text-sidebar-foreground transition-colors" />
                  <span className="text-xs font-medium">Quick search...</span>
                </div>
                <kbd className="text-[11px] font-mono font-semibold bg-sidebar-border/50 px-1.5 py-0.5 rounded text-sidebar-foreground/80 border border-sidebar-border/70">
                  ⌘K
                </kbd>
              </button>
            ) : (
              <div className="flex justify-center">
                <button
                  type="button"
                  onClick={() => {
                    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true }))
                  }}
                  className="size-9 rounded-lg hover:bg-sidebar-accent/60 text-sidebar-foreground/80 hover:text-sidebar-foreground flex items-center justify-center transition-colors cursor-pointer border border-transparent hover:border-sidebar-border/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring"
                  title="Quick search (⌘K)"
                  aria-label="Quick search (⌘K)"
                >
                  <Search size={15} />
                </button>
              </div>
            )}
          </div>

          <nav className="flex-1 overflow-y-auto custom-scrollbar py-2 px-2.5 space-y-4">
            {navCategories.map((category, idx) => (
              <div key={idx} className="space-y-1">
                {isSidebarOpen && (
                  <p className="px-2.5 text-[11px] font-semibold text-muted-foreground/85 uppercase tracking-wider mb-1">
                    {category.title}
                  </p>
                )}
                <div className="space-y-0.5">
                  {category.items.map(item => {
                    const normalizedPath = location.pathname.replace(/\/$/, '') || '/';
                const isActive = item.href ? ((item.href === '/' || item.href === '/elein') ? normalizedPath === item.href : normalizedPath.startsWith(item.href)) : false;
                    
                    const className = `w-full min-h-[34px] flex items-center ${isSidebarOpen ? 'gap-2.5 px-2.5' : 'justify-center px-0'} py-1.5 group rounded-lg transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring ${
                      isActive 
                        ? 'bg-sidebar-accent text-sidebar-foreground font-semibold' 
                        : 'text-sidebar-foreground/80 hover:text-sidebar-foreground hover:bg-sidebar-accent/55'
                    }`;

                    const innerContent = (
                      <>
                        <div className={`shrink-0 ${isActive ? 'text-primary' : 'text-sidebar-foreground/75 group-hover:text-sidebar-foreground'}`}>
                          {item.icon}
                        </div>
                        {isSidebarOpen && <span className="whitespace-nowrap truncate text-[13px]">{item.label}</span>}
                      </>
                    );

                    return item.onClick ? (
                      <button
                        type="button"
                        key={item.label}
                        onClick={item.onClick}
                        className={className}
                        title={!isSidebarOpen ? item.label : undefined}
                      >
                        {innerContent}
                      </button>
                    ) : (
                      <Link
                        key={item.label}
                        to={item.href!}
                        aria-current={isActive ? 'page' : undefined}
                        className={className}
                        title={!isSidebarOpen ? item.label : undefined}
                      >
                        {innerContent}
                      </Link>
                    );
                  })}
                </div>
              </div>
            ))}
            

          </nav>

          {/* Compact Sidebar Footer */}
          <div className="p-2.5 border-t border-sidebar-border shrink-0 space-y-2">
            {(() => {
              const activeWs = workspaces.find(w => w.id === activeWorkspaceId) || workspaces[0];
              const hasConnectedAccounts = (activeWs?.account_count || 0) > 0;
              if (!hasConnectedAccounts) return null;
              return (
                <button 
                  type="button"
                  onClick={() => setShowPanicConfirm(true)}
                  className="w-full min-h-[34px] flex items-center justify-center gap-2 px-2.5 py-1.5 text-muted-foreground bg-muted/50 hover:bg-destructive/10 hover:text-destructive border border-border hover:border-destructive/30 rounded-lg transition-colors font-medium cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring"
                  title="Emergency Pause All Active Campaigns"
                >
                  <PauseOctagon size={14} strokeWidth={2} className="shrink-0" />
                  {isSidebarOpen && <span className="text-xs">Pause All Campaigns</span>}
                </button>
              );
            })()}
            <div className={`w-full flex items-center ${isSidebarOpen ? 'justify-between gap-1 px-0.5' : 'flex-col gap-2'}`}>
              <button 
                type="button"
                onClick={() => signOut()}
                className={`min-h-[34px] shrink-0 flex items-center gap-2 px-2 py-1.5 text-sidebar-foreground/80 hover:text-destructive hover:bg-destructive/10 rounded-lg transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring ${isSidebarOpen ? '' : 'justify-center'}`}
                title="Sign Out"
              >
                <User size={14} strokeWidth={1.75} className="shrink-0" />
                {isSidebarOpen && <span className="text-xs font-medium whitespace-nowrap">Sign Out</span>}
              </button>
              <div className="flex items-center gap-1.5 shrink-0">
                <OnboardingChecklistWidget variant="docked" compact={!isSidebarOpen} />
                <AnimatedThemeToggler variant="circle" theme={resolvedTheme} onThemeChange={setTheme} />
              </div>
            </div>
          </div>
        </aside>

        {/* Main Content Area */}
        <main id="main-content" tabIndex={-1} className="flex-1 min-w-0 w-full h-full overflow-y-auto custom-scrollbar overflow-x-hidden bg-background relative focus:outline-none">
          <Outlet key={activeWorkspaceId || 'default'} context={{ activeMarket, setActiveMarket }} />
        </main>
      </div>

      <CommandPalette />

      <ApiKeyModal 
        isOpen={isModalOpen} 
        onClose={() => setModalOpen(false)} 
        onSave={saveKeys}
        initialKeys={keys}
      />

      {/* Panic Pause Confirmation Modal */}
      {showPanicConfirm && (
        <div 
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-background/80 backdrop-blur-md"
          onClick={() => { if (!isPausing) setShowPanicConfirm(false); }}
          role="dialog"
          aria-modal="true"
          aria-labelledby="panic-dialog-title"
        >
          <div className="p-6 max-w-md w-full rounded-xl border border-border bg-card shadow-2xl" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-start gap-4">
              <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-destructive/15 border border-destructive/30 text-destructive">
                <PauseOctagon size={24} strokeWidth={2.5} />
              </div>
              <div className="space-y-1.5 flex-1">
                <h3 id="panic-dialog-title" className="text-base font-bold text-foreground">
                  Panic Pause All Campaigns?
                </h3>
                <p className="text-xs text-muted-foreground leading-relaxed">
                  This will immediately halt all active outreach sequences, pending message dispatches, and connection requests across all accounts in this workspace.
                </p>
              </div>
            </div>

            <div className="mt-6 flex items-center justify-end gap-3 pt-4 border-t border-border/40">
              <button
                type="button"
                onClick={() => setShowPanicConfirm(false)}
                disabled={isPausing}
                className="px-4 py-2 text-xs font-semibold text-muted-foreground hover:text-foreground rounded-lg border border-border hover:bg-muted transition-colors cursor-pointer disabled:opacity-50"
              >
                Keep Running
              </button>
              <button
                type="button"
                disabled={isPausing}
                onClick={async () => {
                  setIsPausing(true);
                  try {
                    const res = await fetchWithAuth("/api/elein/campaigns/pause-all", { method: "POST" });
                    if (!res.ok) throw new Error("Failed to pause");
                    toast.success("All active campaigns have been paused.");
                    setShowPanicConfirm(false);
                    window.dispatchEvent(new CustomEvent("campaigns:refresh"));
                  } catch {
                    toast.error("Failed to pause campaigns.");
                  } finally {
                    setIsPausing(false);
                  }
                }}
                className="flex items-center gap-2 px-4 py-2 text-xs font-bold text-destructive-foreground bg-destructive hover:bg-destructive/90 rounded-lg transition-colors cursor-pointer shadow-xs disabled:opacity-50"
              >
                {isPausing ? (
                  <>
                    <span className="w-3.5 h-3.5 border-2 border-white/20 border-t-white rounded-full animate-spin" />
                    <span>Pausing Fleet...</span>
                  </>
                ) : (
                  <>
                    <PauseOctagon size={14} />
                    <span>Pause All Campaigns</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
