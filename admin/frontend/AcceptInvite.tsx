import { useEffect, useRef, useState } from "react"
import { useNavigate, useSearchParams } from "react-router-dom"
import { useAuth } from "@/lib/AuthContext"
import { fetchWithAuth } from "@/lib/apiClient"
import { CheckCircle2, XCircle, Loader2, ArrowRight } from "lucide-react"
import { motion, useReducedMotion } from "motion/react"
import { Button } from "@/components/ui/button"

export function AcceptInvite() {
  const [searchParams] = useSearchParams()
  const navigate = useNavigate()
  const { user, isLoading } = useAuth()
  const prefersReducedMotion = useReducedMotion()

  const token = searchParams.get("token") || sessionStorage.getItem("pending_invite_token")

  const [status, setStatus] = useState<"loading" | "success" | "error" | "invalid">("loading")
  const [errorMessage, setErrorMessage] = useState("")
  const isAttempted = useRef(false)

  useEffect(() => {
    if (!token) {
      setStatus("invalid")
      return
    }

    if (isLoading) return

    if (!user) {
      sessionStorage.setItem("pending_invite_token", token)
      navigate("/login")
      return
    }

    if (isAttempted.current) return
    isAttempted.current = true

    const acceptInvite = async () => {
      try {
        const res = await fetchWithAuth("/api/workspaces/invites/accept", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token }),
        })

        if (!res.ok) {
          const errData = await res.json().catch(() => ({}))
          throw new Error(errData.detail || "Failed to accept invite")
        }

        const data = await res.json()

        if (data.workspace_id) {
          localStorage.setItem("elein_active_workspace", data.workspace_id)
        }

        sessionStorage.removeItem("pending_invite_token")
        setStatus("success")

        setTimeout(() => {
          navigate("/elein")
        }, 2000)
      } catch {
        setStatus("error")
        setErrorMessage("Failed to accept the invite. The link may have expired; request a new invitation.")
        sessionStorage.removeItem("pending_invite_token")
      }
    }

    acceptInvite()
  }, [token, user, isLoading, navigate])

  if (status === "loading") {
    return (
      <div className="min-h-screen bg-background text-foreground flex flex-col items-center justify-center p-4">
        <Loader2 className="h-8 w-8 animate-spin text-muted-foreground mb-4" />
        <p className="text-muted-foreground text-sm font-medium">Accepting invite...</p>
      </div>
    )
  }

  if (status === "invalid") {
    return (
      <div className="min-h-screen bg-background text-foreground flex items-center justify-center p-4">
        <motion.div
          initial={prefersReducedMotion ? { opacity: 1 } : { opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: prefersReducedMotion ? 0 : 0.18 }}
          className="bg-card border border-border rounded-xl p-8 max-w-md w-full text-center shadow-xl"
        >
          <XCircle className="h-12 w-12 text-destructive mx-auto mb-4" />
          <h2 className="text-xl font-bold text-foreground mb-2">Invalid Invite Link</h2>
          <p className="text-muted-foreground text-sm measure-card mx-auto mb-6 leading-relaxed">
            This invite link is missing or malformed.
          </p>
          <Button size="lg" onClick={() => navigate("/")} className="w-full">
            Go to Homepage <ArrowRight className="ml-2 h-4 w-4" />
          </Button>
        </motion.div>
      </div>
    )
  }

  if (status === "error") {
    return (
      <div className="min-h-screen bg-background text-foreground flex items-center justify-center p-4">
        <motion.div
          initial={prefersReducedMotion ? { opacity: 1 } : { opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: prefersReducedMotion ? 0 : 0.18 }}
          className="bg-card border border-border rounded-xl p-8 max-w-md w-full text-center shadow-xl"
        >
          <XCircle className="h-12 w-12 text-destructive mx-auto mb-4" />
          <h2 className="text-xl font-bold text-foreground mb-2">Invite Failed</h2>
          <p className="text-muted-foreground text-sm measure-card mx-auto mb-6 leading-relaxed">
            {errorMessage}
          </p>
          <Button size="lg" onClick={() => navigate("/")} className="w-full">
            Go to Homepage <ArrowRight className="ml-2 h-4 w-4" />
          </Button>
        </motion.div>
      </div>
    )
  }

  return (
    <div className="min-h-screen bg-background text-foreground flex items-center justify-center p-4">
      <motion.div
        initial={prefersReducedMotion ? { opacity: 1 } : { opacity: 0, scale: 0.96 }}
        animate={{ opacity: 1, scale: 1 }}
        transition={{ duration: prefersReducedMotion ? 0 : 0.2 }}
        className="bg-card border border-border rounded-xl p-8 max-w-md w-full text-center shadow-xl"
      >
        <motion.div
          initial={prefersReducedMotion ? { scale: 1 } : { scale: 0.85 }}
          animate={{ scale: 1 }}
          transition={{ duration: prefersReducedMotion ? 0 : 0.25, ease: [0.16, 1, 0.3, 1] }}
        >
          <CheckCircle2 className="h-14 w-14 text-success mx-auto mb-5" />
        </motion.div>
        <h2 className="text-2xl font-bold text-foreground mb-2">You&apos;re in</h2>
        <p className="text-muted-foreground text-sm">You&apos;ve joined the workspace. Redirecting...</p>
      </motion.div>
    </div>
  )
}
