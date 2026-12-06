import { useState } from 'react'
import { useNavigate, useSearchParams, Link } from 'react-router-dom'
import { supabase } from "@/lib/supabase"
import { Check, ArrowLeft } from "lucide-react"
import { cn } from "@/lib/utils"
import { buttonVariants } from "@/components/ui/button"

export function MFASetupPage() {
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const isForcedByAdmin = searchParams.get('required') === '1' || searchParams.get('required') === 'true'
  const rawReturnUrl = searchParams.get('returnUrl') || '/elein'
  const safeReturnUrl = rawReturnUrl.startsWith('/') && !rawReturnUrl.startsWith('//') ? rawReturnUrl : '/elein'
  const [loading, setLoading] = useState(false)
  const [qrCode, setQrCode] = useState<string | null>(null)
  const [totpCode, setTotpCode] = useState('')
  const [factorId, setFactorId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [step, setStep] = useState<'intro' | 'scan' | 'verify' | 'done'>('intro')

  const startEnrollment = async () => {
    setLoading(true)
    setError(null)
    try {
      const { data, error: err } = await supabase.auth.mfa.enroll({ factorType: 'totp' })
      if (err) throw err
      setQrCode(data.totp.qr_code)
      setFactorId(data.id)
      setStep('scan')
    } catch {
      setError('Enrollment failed. Please try again.')
    } finally {
      setLoading(false)
    }
  }

  const verifyTotp = async () => {
    if (!factorId || !totpCode) return
    setLoading(true)
    setError(null)
    try {
      const { data: challengeData, error: challengeErr } = await supabase.auth.mfa.challenge({ factorId })
      if (challengeErr) throw challengeErr
      const { error: verifyErr } = await supabase.auth.mfa.verify({
        factorId,
        challengeId: challengeData.id,
        code: totpCode,
      })
      if (verifyErr) throw verifyErr
      setStep('done')
      setTimeout(() => {
        navigate(safeReturnUrl)
      }, 1800)
    } catch {
      setError('Invalid code. Check your authenticator app and try again.')
    } finally {
      setLoading(false)
    }
  }

  const handleTotpChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = e.target.value.replace(/\D/g, '')
    setTotpCode(val)
  }

  return (
    <div className="min-h-screen bg-background flex items-center justify-center p-4">
      <div className="max-w-md w-full bg-card border border-border rounded-xl p-6 sm:p-8 shadow-xl">
        {step !== 'done' && (
          <div className="mb-5 flex items-center justify-between gap-2 text-xs">
            <Link
              to={safeReturnUrl}
              className="inline-flex items-center gap-1.5 text-muted-foreground hover:text-foreground transition-colors rounded px-1.5 py-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
            >
              <ArrowLeft size={13} />
              <span>Back to Dashboard</span>
            </Link>
            <Link
              to="/elein/settings"
              className="text-muted-foreground hover:text-foreground transition-colors rounded px-1.5 py-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
            >
              Settings
            </Link>
          </div>
        )}
        <h1 className="text-2xl font-bold text-foreground mb-2">Set Up 2FA</h1>
        <p className="text-sm text-muted-foreground leading-relaxed measure-card mb-6">
          {isForcedByAdmin
            ? "Your workspace administrator requires two-factor authentication. Set up an authenticator app to continue."
            : "Add an extra layer of protection to your workspace account using an authenticator app."}
        </p>

        {error && (
          <div role="alert" className="mb-5 p-3 bg-destructive/10 border border-destructive/25 rounded-lg text-sm text-destructive">
            {error}
          </div>
        )}

        {step === 'intro' && (
          <button
            type="button"
            onClick={startEnrollment}
            disabled={loading}
            className={cn(buttonVariants({ variant: 'default', size: 'lg' }), 'w-full h-11 font-semibold')}
          >
            {loading ? 'Starting...' : 'Set Up Authenticator App'}
          </button>
        )}

        {step === 'scan' && qrCode && (
          <div>
            <p className="text-sm text-muted-foreground leading-relaxed mb-4">
              Scan this QR code with your authenticator app (Google Authenticator, Authy, or 1Password):
            </p>
            <div className="p-3 rounded-xl bg-white border border-border w-fit mx-auto mb-6">
              <img
                src={qrCode}
                alt="TOTP QR Code"
                className="w-44 h-44 rounded-md"
              />
            </div>
            <label htmlFor="totp-code-input" className="block text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-2">
              Verification Code
            </label>
            <input
              id="totp-code-input"
              type="text"
              inputMode="numeric"
              pattern="[0-9]*"
              autoComplete="one-time-code"
              value={totpCode}
              onChange={handleTotpChange}
              placeholder="000000"
              maxLength={6}
              className="w-full h-12 px-3 py-2 bg-background border border-input rounded-lg text-center text-2xl font-mono tracking-[0.35em] mb-4 focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
            />
            <button
              type="button"
              onClick={verifyTotp}
              disabled={loading || totpCode.length !== 6}
              className={cn(buttonVariants({ variant: 'default', size: 'lg' }), 'w-full h-11 font-semibold')}
            >
              {loading ? 'Verifying...' : 'Verify & Enable 2FA'}
            </button>
          </div>
        )}

        {step === 'done' && (
          <div className="text-center py-4">
            <div className="size-14 bg-success/10 border border-success/25 rounded-full flex items-center justify-center mx-auto mb-4 text-success">
              <Check className="size-7" />
            </div>
            <p className="text-sm text-muted-foreground">2FA enabled. Redirecting you back...</p>
          </div>
        )}
      </div>
    </div>
  )
}
