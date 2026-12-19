import { Routes, Route, useNavigate, Navigate } from "react-router-dom"
import { Toaster } from "sonner"
import { useEffect, lazy, Suspense } from "react"
import { MotionConfig } from "motion/react"
import { AppLayout } from "./components/AppLayout"
import { ErrorBoundary } from "./components/ErrorBoundary"
import { ThemeProvider, useTheme } from "./components/ThemeProvider"
import { buttonVariants } from "./components/ui/button"
import { AuthProvider, useAuth } from "./lib/AuthContext"
import { WorkspaceProvider } from "./contexts/WorkspaceContext"
import { PaywallProvider } from "./contexts/PaywallContext"

// PERF-12: Auto-recovering lazy loader that self-heals from deployment chunk hash mismatches
function lazyWithRetry<T extends React.ComponentType<any>>(
  factory: () => Promise<{ default: T }>
) {
  return lazy(async () => {
    const pageHasBeenRefreshed = Boolean(
      window.sessionStorage.getItem('retry-chunk-refreshed')
    );
    try {
      const component = await factory();
      window.sessionStorage.removeItem('retry-chunk-refreshed');
      return component;
    } catch (error) {
      if (!pageHasBeenRefreshed) {
        window.sessionStorage.setItem('retry-chunk-refreshed', 'true');
        window.location.reload();
        return new Promise<{ default: T }>(() => {});
      }
      throw error;
    }
  });
}

// Lazy-loaded route components with automatic ChunkLoadError recovery
const EleInWaitlist = lazyWithRetry(() => import("./pages/EleInWaitlist").then(m => ({ default: m.EleInWaitlist })))
const Login = lazyWithRetry(() => import("@admin/Login").then(m => ({ default: m.Login })))
const AcceptInvite = lazyWithRetry(() => import("@admin/AcceptInvite").then(m => ({ default: m.AcceptInvite })))
const MFASetupPage = lazyWithRetry(() => import("@admin/MFASetupPage").then(m => ({ default: m.MFASetupPage })))
const OnboardingWizard = lazyWithRetry(() => import("./pages/onboarding/OnboardingWizard").then(m => ({ default: m.OnboardingWizard })))

const ChatInterface = lazyWithRetry(() => import("./core/layout/ChatInterface").then(m => ({ default: m.ChatInterface })))
const EleInDashboard = lazyWithRetry(() => import("@dashboard/EleInDashboard").then(m => ({ default: m.EleInDashboard })))
const EleInAccounts = lazyWithRetry(() => import("@accounts/EleInAccounts").then(m => ({ default: m.EleInAccounts })))
const EleInLeads = lazyWithRetry(() => import("@leads/EleInLeads").then(m => ({ default: m.EleInLeads })))
const EleInCampaigns = lazyWithRetry(() => import("@campaigns/EleInCampaigns").then(m => ({ default: m.EleInCampaigns })))
const EleInCreateCampaign = lazyWithRetry(() => import("@campaigns/EleInCreateCampaign").then(m => ({ default: m.default || m.EleInCreateCampaign })))
const EleInCampaignDetail = lazyWithRetry(() => import("@campaigns/EleInCampaignDetail").then(m => ({ default: m.EleInCampaignDetail })))
const EleInInbox = lazyWithRetry(() => import("@inbox/EleInInbox").then(m => ({ default: m.EleInInbox })))
const EleInTemplates = lazyWithRetry(() => import("./core/layout/EleInTemplates").then(m => ({ default: m.EleInTemplates })))
const EleInKnowledge = lazyWithRetry(() => import("@knowledge/EleInKnowledge"))
const EleInEngagementStudio = lazyWithRetry(() => import("./components/engagement/EleInEngagementStudio").then(m => ({ default: m.EleInEngagementStudio })))
const EleInAdmin = lazyWithRetry(() => import("@admin/EleInAdmin").then(m => ({ default: m.EleInAdmin })))
const EleInIntegrations = lazyWithRetry(() => import("@integrations/EleInIntegrations").then(m => ({ default: m.EleInIntegrations })))
const EleInSettings = lazyWithRetry(() => import("@admin/EleInSettings").then(m => ({ default: m.EleInSettings })))
const EleInAgencySettings = lazyWithRetry(() => import("@admin/EleInAgencySettings").then(m => ({ default: m.EleInAgencySettings })))
const EleInBilling = lazyWithRetry(() => import("@admin/EleInBilling").then(m => ({ default: m.EleInBilling })))

function RouteLoadingFallback() {
  return (
    <div className="flex-1 min-h-[50vh] flex items-center justify-center p-8 text-muted-foreground">
      <div className="flex flex-col items-center gap-3">
        <div className="size-6 rounded-full border-2 border-primary/20 border-t-primary animate-spin" />
        <span className="text-xs font-medium text-muted-foreground">Loading workspace view...</span>
      </div>
    </div>
  )
}

function ProtectedRoute({ children }: { children: React.ReactNode }) {
  const { session, isLoading } = useAuth();
  
  if (isLoading) {
    return <div className="min-h-screen bg-background flex items-center justify-center text-muted-foreground">Loading...</div>;
  }
  
  if (!session) {
    return <Navigate to="/login" replace />;
  }
  
  return <>{children}</>;
}

function AdminRoute({ children }: { children: React.ReactNode }) {
  const { user, session, isLoading } = useAuth();

  if (isLoading) {
    return <div className="min-h-screen bg-background flex items-center justify-center text-muted-foreground">Loading...</div>;
  }

  if (!session) {
    return <Navigate to="/login" replace />;
  }

  const userRole = (user?.app_metadata?.role || '').toLowerCase();
  const isUserAdmin = userRole === 'admin' || userRole === 'superadmin' || user?.app_metadata?.is_admin === true;
  if (!isUserAdmin) {
    return <Navigate to="/elein" replace />;
  }

  return <>{children}</>;
}

function NotFound() {
  const navigate = useNavigate();
  return (
    <div className="min-h-screen flex flex-col items-center justify-center bg-background text-foreground p-6 text-center">
      <div className="size-14 rounded-2xl bg-muted/60 border border-border flex items-center justify-center mb-6">
        <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" className="text-muted-foreground"><circle cx="12" cy="12" r="10"/><path d="M16 16s-1.5-2-4-2-4 2-4 2"/><line x1="9" x2="9.01" y1="9" y2="9"/><line x1="15" x2="15.01" y1="9" y2="9"/></svg>
      </div>
      <h1 className="text-2xl font-bold mb-2">Page not found</h1>
      <p className="text-sm text-muted-foreground measure-card mb-7 leading-relaxed">
        The route you requested does not exist or has been moved.
      </p>
      <button
        type="button"
        onClick={() => navigate('/elein')}
        className={buttonVariants({ variant: "default", size: "lg" })}
      >
        Back to Dashboard
      </button>
    </div>
  );
}

function ThemedToaster() {
  const { resolvedTheme } = useTheme()
  return <Toaster theme={resolvedTheme} position="bottom-right" offset={72} richColors closeButton />
}

export default function App() {
  const navigate = useNavigate()

  useEffect(() => {
    const handleAuthRedirect = (e: CustomEvent) => {
      navigate(e.detail.path)
    }
    const handleAuthError = () => {
      navigate('/login', { replace: true })
    }
    window.addEventListener('auth:redirect', handleAuthRedirect as EventListener)
    window.addEventListener('elein-auth-error', handleAuthError)
    return () => {
      window.removeEventListener('auth:redirect', handleAuthRedirect as EventListener)
      window.removeEventListener('elein-auth-error', handleAuthError)
    }
  }, [navigate])

  return (
    <MotionConfig reducedMotion="user">
    <ThemeProvider defaultTheme="dark" storageKey="elein-ui-theme">
      <ThemedToaster />
      <ErrorBoundary>
      <AuthProvider>
        <WorkspaceProvider>
          <PaywallProvider>
            <Suspense fallback={<RouteLoadingFallback />}>
              <Routes>
                {/* Public Waitlist Isolation: waitlist is strictly on /waitlist and never hijacks root / */}
                <Route path="/waitlist" element={<EleInWaitlist />} />

                <Route path="/login" element={<Login />} />
                <Route path="/accept-invite" element={<AcceptInvite />} />
                
                <Route element={<ProtectedRoute><AppLayout /></ProtectedRoute>}>
                  <Route path="/" element={<Navigate to="/elein" replace />} />
                  <Route path="/dashboard" element={<Navigate to="/elein" replace />} />
                  <Route path="/elein/dashboard" element={<Navigate to="/elein" replace />} />
                  <Route path="/chat" element={<ChatInterface />} />

                  <Route path="/elein" element={<EleInDashboard />} />
                  <Route path="/elein/accounts" element={<EleInAccounts />} />
                  <Route path="/elein/leads" element={<EleInLeads />} />
                  <Route path="/elein/campaigns" element={<EleInCampaigns />} />
                  <Route path="/elein/campaigns/:id" element={<EleInCampaignDetail />} />
                  <Route path="/elein/inbox" element={<EleInInbox />} />
                  
                  {/* New Premium Sidebar Routes */}
                  <Route path="/elein/knowledge" element={<EleInKnowledge />} />
                  <Route path="/elein/templates" element={<EleInTemplates />} />
                  <Route path="/elein/engagement" element={<EleInEngagementStudio />} />
                  <Route path="/elein/content-studio" element={<Navigate to="/elein/engagement" replace />} />
                  <Route path="/elein/admin" element={<AdminRoute><EleInAdmin /></AdminRoute>} />
                  <Route path="/elein/integrations" element={<EleInIntegrations />} />
                  <Route path="/elein/settings" element={<EleInSettings />} />
                  <Route path="/elein/agency" element={<EleInAgencySettings />} />
                  <Route path="/elein/billing" element={<EleInBilling />} />
                </Route>
                <Route path="/elein/campaigns/new" element={<ProtectedRoute><EleInCreateCampaign /></ProtectedRoute>} />
                <Route path="/campaigns/new" element={<ProtectedRoute><EleInCreateCampaign /></ProtectedRoute>} />
                <Route path="/elein/campaigns/:id/edit" element={<ProtectedRoute><EleInCreateCampaign /></ProtectedRoute>} />
                <Route path="/campaigns/:id/edit" element={<ProtectedRoute><EleInCreateCampaign /></ProtectedRoute>} />
                <Route path="/onboarding" element={<ProtectedRoute><OnboardingWizard /></ProtectedRoute>} />
                <Route path="/elein/welcome" element={<ProtectedRoute><OnboardingWizard /></ProtectedRoute>} />
                
                {/* Public route: users must reach this even when their 403 MFA_REQUIRED gate is active */}
                <Route path="/mfa-setup" element={<MFASetupPage />} />

                {/* Catch-all route to display helpful 404 page */}
                <Route path="*" element={<NotFound />} />
              </Routes>
            </Suspense>
          </PaywallProvider>
        </WorkspaceProvider>
      </AuthProvider>
      </ErrorBoundary>
    </ThemeProvider>
    </MotionConfig>
  )
}
