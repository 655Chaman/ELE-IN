import { useState, useEffect } from "react"
import { useNavigate } from "react-router-dom"
import { supabase } from "@/lib/supabase"
import { useAuth } from "@/lib/AuthContext"
import { fetchWithAuth, setActiveWorkspaceStorage } from "@/lib/apiClient"
import { Eye, EyeOff, Loader2, CheckCircle2, Shield, AlertCircle, Check } from "lucide-react"
import { motion, AnimatePresence, useReducedMotion } from "motion/react"
import { MotionShowcaseDeck } from "@/components/MotionShowcasePlayer"

export function Login() {
  const [email, setEmail] = useState("")
  const [password, setPassword] = useState("")
  const [companyName, setCompanyName] = useState("")
  const [isSignUp, setIsSignUp] = useState(false)
  const [isLoading, setIsLoading] = useState(false)
  const [showPassword, setShowPassword] = useState(false)
  const [errorMessage, setErrorMessage] = useState("")
  const [isResetting, setIsResetting] = useState(false)
  const [resetSent, setResetSent] = useState(false)
  const [isCapsLockOn, setIsCapsLockOn] = useState(false)
  const navigate = useNavigate()
  const { session } = useAuth()
  const prefersReducedMotion = useReducedMotion()

  useEffect(() => {
    if (session) {
      // Paranoia Layer 1 & 2: Loop breaker prevents infinite bouncing between /login and /elein
      const lastRedirect = sessionStorage.getItem("elein_last_login_redirect");
      const now = Date.now();
      if (lastRedirect && now - parseInt(lastRedirect, 10) < 3000) {
        console.warn("[Login] Redirect loop detected; pausing auto-redirect to avoid flashing");
        return;
      }
      sessionStorage.setItem("elein_last_login_redirect", String(now));
      const hasCompleted = localStorage.getItem("elein_has_completed_onboarding") === "true" || localStorage.getItem("onboarding_dismissed") === "true";
      navigate(hasCompleted ? '/elein' : '/onboarding', { replace: true });
    }
  }, [session, navigate])

  const calculateStrength = (pass: string) => {
    let score = 0;
    if (pass.length >= 8) score++;
    if (/[A-Z]/.test(pass)) score++;
    if (/[0-9]/.test(pass)) score++;
    if (/[^A-Za-z0-9]/.test(pass)) score++;
    return score;
  }

  const passwordCriteria = [
    { label: "8+ characters", met: password.length >= 8 },
    { label: "Uppercase letter", met: /[A-Z]/.test(password) },
    { label: "Number", met: /[0-9]/.test(password) },
    { label: "Special symbol", met: /[^A-Za-z0-9]/.test(password) },
  ]

  const handlePasswordKeyEvents = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.getModifierState) {
      setIsCapsLockOn(e.getModifierState("CapsLock"))
    }
  }

  const handleAuth = async (e: React.FormEvent) => {
    e.preventDefault()
    setErrorMessage("")
    
    if (isSignUp && !companyName.trim()) return setErrorMessage("Company name is required")
    if (!email.trim()) return setErrorMessage("Email is required")
    if (!password.trim()) return setErrorMessage("Password is required")
    
    if (isSignUp && password.length < 8) {
      return setErrorMessage("Password must be at least 8 characters long")
    }

    setIsLoading(true)
    try {
      if (isSignUp) {
        localStorage.setItem("ele_company_name", companyName.trim())
        const { data, error } = await supabase.auth.signUp({ email, password })
        if (error) throw error
        
        // C-02: Try to auto-create workspace if company name exists
        if (companyName.trim() && data.session?.access_token) {
          try {
            const wsRes = await fetchWithAuth("/api/workspaces", {
              method: "POST",
              headers: { "Content-Type": "application/json", "Authorization": `Bearer ${data.session.access_token}` },
              body: JSON.stringify({ name: companyName.trim() })
            })
            if (wsRes.ok) {
              const wsData = await wsRes.json().catch(() => ({}))
              if (wsData?.id) {
                setActiveWorkspaceStorage(wsData.id)
              }
              localStorage.removeItem("ele_company_name")
              localStorage.removeItem("ele_company_domain")
            }
          } catch (err) {
            console.error("Auto-create workspace on signup failed:", err)
          }
        }
        
        setErrorMessage("Check your email for the confirmation link, then sign in.")
        setIsSignUp(false)
      } else {
        const { data: signInData, error } = await supabase.auth.signInWithPassword({ email, password })
        if (error) throw error

        // If user has a pending company name from signup confirmation, create their initial workspace
        const savedCompany = localStorage.getItem("ele_company_name")
        const token = signInData.session?.access_token
        if (savedCompany && token) {
          try {
            const wsRes = await fetchWithAuth("/api/workspaces", {
              method: "POST",
              headers: { "Content-Type": "application/json", "Authorization": `Bearer ${token}` },
              body: JSON.stringify({ name: savedCompany.trim() })
            })
            if (wsRes.ok) {
              const wsData = await wsRes.json().catch(() => ({}))
              if (wsData?.id) {
                setActiveWorkspaceStorage(wsData.id)
              }
              localStorage.removeItem("ele_company_name")
              localStorage.removeItem("ele_company_domain")
            }
          } catch (err) {
            console.error("Auto-create workspace on signin failed:", err)
          }
        }
        const hasCompleted = localStorage.getItem("elein_has_completed_onboarding") === "true" || localStorage.getItem("onboarding_dismissed") === "true"
        navigate(hasCompleted ? "/elein" : "/onboarding")
      }
    } catch (error: any) {
      if (error.message.includes("fetch")) {
        setErrorMessage("Network error. Please check your connection.")
      } else {
        setErrorMessage(error.message || "Authentication failed. Please check your credentials.")
      }
    } finally {
      setIsLoading(false)
    }
  }

  const handleResetPassword = async () => {
    if (!email.trim()) return setErrorMessage("Enter your email address above to reset your password.")
    setIsResetting(true)
    try {
      const { error } = await supabase.auth.resetPasswordForEmail(email)
      if (error) throw error
      setResetSent(true)
      setTimeout(() => setResetSent(false), 30000)
    } catch (error: any) {
      setErrorMessage(error.message)
    } finally {
      setIsResetting(false)
    }
  }

  return (
    <div className="dark min-h-screen flex flex-col lg:flex-row bg-[#09090b] text-white font-sans">
      
      {/* Left Column: Product Showcase */}
      <div className="hidden lg:flex lg:w-[55%] relative overflow-hidden flex-col justify-between p-8 xl:p-10 border-r border-border/40">
        <div className="absolute inset-0 bg-[radial-gradient(circle_at_30%_50%,rgba(16,185,129,0.06),transparent_55%)] pointer-events-none" />
        
        <div className="relative z-10">
          <p className="text-xs font-mono uppercase tracking-[0.18em] text-emerald-400 mb-3">
            Ele-in Workspace
          </p>
          <h1 className="text-3xl xl:text-4xl font-bold text-white leading-[1.12] tracking-tight mb-3 max-w-xl">
            Run multi-step LinkedIn campaigns directly from your team&apos;s accounts.
          </h1>
          <p className="text-zinc-400 text-sm xl:text-base measure-card leading-relaxed">
            Manage daily sender limits, personalize outreach from your workspace knowledge base, and handle replies in one inbox.
          </p>
        </div>

        {/* Live Product Motion Showcase */}
        <div className="relative z-10 w-full max-w-md xl:max-w-lg my-4">
          <MotionShowcaseDeck
            compact
            forceDark
            reelIds={["sequence", "orbital", "sanitizer"]}
          />
        </div>

        <div className="relative z-10 flex gap-8 mt-2 border-t border-white/10 pt-5">
          <div>
            <p className="text-xl font-black text-white">1-Click</p>
            <p className="text-xs text-white/50 uppercase tracking-wider font-bold mt-1">Chrome Extension</p>
          </div>
          <div>
            <p className="text-xl font-black text-white">Local IP</p>
            <p className="text-xs text-white/50 uppercase tracking-wider font-bold mt-1">Zero Proxy Cost</p>
          </div>
          <div>
            <p className="text-xl font-black text-white">Smart Caps</p>
            <p className="text-xs text-white/50 uppercase tracking-wider font-bold mt-1">Human Pacing</p>
          </div>
        </div>
      </div>

      {/* Right Column: Auth Card */}
      <div className="flex-1 flex flex-col justify-center items-center p-6 relative">
        <div className="w-full max-w-[400px]">
          
          <div className="mb-8 text-center">
            <h2 className="text-3xl font-bold text-white mb-2 tracking-tight">{isSignUp ? "Create Workspace" : "Welcome Back"}</h2>
            <p className="text-sm text-zinc-400">{isSignUp ? "Create an account to set up your outbound workspace." : "Enter your credentials to access your pipeline."}</p>
          </div>

          <div className="flex bg-white/5 p-1 rounded-xl mb-7 border border-white/10 relative">
            <button 
              type="button"
              onClick={() => { setIsSignUp(false); setErrorMessage(""); }} 
              className={`flex-1 min-h-[38px] py-2 text-sm font-semibold rounded-lg transition-colors relative cursor-pointer z-10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60 ${
                !isSignUp ? "text-white" : "text-zinc-400 hover:text-white"
              }`}
            >
              {!isSignUp && (
                <motion.div
                  layoutId={prefersReducedMotion ? undefined : "auth-tab-pill"}
                  className="absolute inset-0 bg-white/15 rounded-lg shadow-sm border border-white/10"
                  transition={{ duration: prefersReducedMotion ? 0 : 0.22, ease: [0.16, 1, 0.3, 1] }}
                />
              )}
              <span className="relative z-10">Sign In</span>
            </button>
            <button 
              type="button"
              onClick={() => { setIsSignUp(true); setErrorMessage(""); }} 
              className={`flex-1 min-h-[38px] py-2 text-sm font-semibold rounded-lg transition-colors relative cursor-pointer z-10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60 ${
                isSignUp ? "text-white" : "text-zinc-400 hover:text-white"
              }`}
            >
              {isSignUp && (
                <motion.div
                  layoutId={prefersReducedMotion ? undefined : "auth-tab-pill"}
                  className="absolute inset-0 bg-white/15 rounded-lg shadow-sm border border-white/10"
                  transition={{ duration: prefersReducedMotion ? 0 : 0.22, ease: [0.16, 1, 0.3, 1] }}
                />
              )}
              <span className="relative z-10">Create Account</span>
            </button>
          </div>

          <form onSubmit={handleAuth} className="space-y-4">
            {isSignUp && (
              <div>
                <label htmlFor="auth-company" className="block text-xs font-semibold text-zinc-300 uppercase tracking-wider mb-2">Company Name</label>
                <input 
                  id="auth-company"
                  type="text" 
                  value={companyName} 
                  onChange={(e) => setCompanyName(e.target.value)}
                  className="w-full h-11 bg-black/50 border border-white/15 rounded-xl px-4 text-white placeholder-zinc-500 focus-visible:outline-none focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/40 transition-colors"
                  placeholder="Acme Corp"
                  required
                />
              </div>
            )}
            <div>
              <label htmlFor="auth-email" className="block text-xs font-semibold text-zinc-300 uppercase tracking-wider mb-2">Work Email</label>
              <input 
                id="auth-email"
                type="email" 
                autoComplete="email"
                value={email} 
                onChange={(e) => setEmail(e.target.value)}
                className="w-full h-11 bg-black/50 border border-white/15 rounded-xl px-4 text-white placeholder-zinc-500 focus-visible:outline-none focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/40 transition-colors"
                placeholder="you@company.com"
                required
              />
            </div>
            <div>
              <div className="flex justify-between items-center mb-2">
                <label htmlFor="auth-password" className="block text-xs font-semibold text-zinc-300 uppercase tracking-wider">Password</label>
              </div>
              <div className="relative">
                <input 
                  id="auth-password"
                  type={showPassword ? "text" : "password"} 
                  autoComplete={isSignUp ? "new-password" : "current-password"}
                  value={password} 
                  onChange={(e) => setPassword(e.target.value)}
                  onKeyDown={handlePasswordKeyEvents}
                  onKeyUp={handlePasswordKeyEvents}
                  className="w-full h-11 bg-black/50 border border-white/15 rounded-xl px-4 text-white placeholder-zinc-500 focus-visible:outline-none focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/40 transition-colors pr-11"
                  placeholder="••••••••"
                  required
                />
                <button type="button" onClick={() => setShowPassword(!showPassword)} aria-label={showPassword ? "Hide password" : "Show password"} className="absolute right-2 top-1/2 -translate-y-1/2 size-8 rounded-lg flex items-center justify-center text-zinc-400 hover:text-white transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60">
                  {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
                </button>
              </div>

              {isCapsLockOn && (
                <div className="flex items-center gap-1.5 text-xs text-amber-400 mt-1.5 font-medium">
                  <AlertCircle size={13} className="shrink-0" />
                  <span>Caps Lock is on. Check your keystrokes.</span>
                </div>
              )}

              {isSignUp && password.length > 0 && (
                <div className="mt-3 space-y-2.5">
                  <div className="flex gap-1.5">
                    {[1, 2, 3, 4].map(i => (
                      <div key={i} className={`h-1 flex-1 rounded-full transition-all duration-300 ${
                        calculateStrength(password) >= i 
                          ? (calculateStrength(password) > 2 ? 'bg-emerald-500' : 'bg-amber-500') 
                          : 'bg-white/10'
                      }`} />
                    ))}
                  </div>
                  <div className="grid grid-cols-2 gap-1.5 pt-1">
                    {passwordCriteria.map((crit, idx) => (
                      <div key={idx} className="flex items-center gap-1.5 text-[11px]">
                        <span className={`size-3.5 rounded-full flex items-center justify-center transition-colors shrink-0 ${
                          crit.met ? "bg-emerald-500/20 text-emerald-400 border border-emerald-500/40" : "bg-white/5 text-white/30 border border-white/10"
                        }`}>
                          <Check size={9} strokeWidth={3} />
                        </span>
                        <span className={crit.met ? "text-white/80 font-medium" : "text-white/30"}>
                          {crit.label}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            <AnimatePresence>
              {errorMessage && (
                <motion.div 
                  initial={prefersReducedMotion ? { opacity: 1 } : { opacity: 0, height: 0, y: -4 }} 
                  animate={{ opacity: 1, height: 'auto', y: 0 }} 
                  exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, height: 0 }} 
                  transition={{ duration: prefersReducedMotion ? 0 : 0.18 }}
                  className="overflow-hidden"
                >
                  <div className={`p-3 rounded-xl text-sm font-medium mt-2 flex items-center gap-2 ${
                    errorMessage.includes('confirmation') 
                      ? 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/20' 
                      : 'bg-destructive/10 text-destructive border border-destructive/20'
                  }`}>
                    {errorMessage.includes('confirmation') ? <CheckCircle2 size={16} className="shrink-0" /> : <Shield size={16} className="shrink-0" />}
                    <span>{errorMessage}</span>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>

            <button disabled={isLoading} className="w-full h-11 mt-4 bg-primary text-primary-foreground font-semibold rounded-xl hover:bg-primary/90 transition-colors shadow-xs flex items-center justify-center gap-2 disabled:opacity-50 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60 focus-visible:ring-offset-2 focus-visible:ring-offset-[#09090b]">
              {isLoading ? <Loader2 size={18} className="animate-spin" /> : (isSignUp ? "Create Workspace" : "Sign In to Pipeline")}
            </button>
          </form>

          {!isSignUp && (
            <div className="mt-6 text-center">
              <button 
                type="button"
                onClick={handleResetPassword} 
                disabled={isResetting || resetSent}
                className="text-sm font-medium text-zinc-400 hover:text-white transition-colors disabled:opacity-50 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60 rounded px-2 py-1"
              >
                {resetSent ? "Reset link sent. Check your email." : isResetting ? "Sending..." : "Forgot your password?"}
              </button>
            </div>
          )}

          {import.meta.env.DEV &&
            Boolean(import.meta.env.VITE_DEMO_EMAIL && import.meta.env.VITE_DEMO_PASSWORD) && (
              <div className="mt-12 pt-6 border-t border-white/5 flex flex-col items-center">
                <button
                  type="button"
                  onClick={() => {
                    setEmail(import.meta.env.VITE_DEMO_EMAIL || '');
                    setPassword(import.meta.env.VITE_DEMO_PASSWORD || '');
                  }}
                  className="text-xs font-medium text-white/30 hover:text-white transition-colors bg-white/5 px-3 py-1.5 rounded-lg border border-white/10 cursor-pointer"
                >
                  Auto-fill Demo Credentials (Dev)
                </button>
              </div>
          )}

        </div>
      </div>
    </div>
  )
}
