import React, { useState, useEffect, useRef } from "react"
import { useSearchParams } from "react-router-dom"
import { toast } from "sonner"
import { Check, Copy, ArrowRight } from "lucide-react"
import {
  submitWaitlistSignup,
  isBusinessEmail,
  type WaitlistEntry,
} from "@/lib/waitlistApi"

export function EleInWaitlist() {
  const [searchParams] = useSearchParams()

  const [firstName, setFirstName] = useState("")
  const [lastName, setLastName] = useState("")
  const [email, setEmail] = useState("")
  const [referralCode, setReferralCode] = useState("")
  const [honeypot, setHoneypot] = useState("")

  const [isSubmitting, setIsSubmitting] = useState(false)
  const [activeEntry, setActiveEntry] = useState<WaitlistEntry | null>(null)
  const [hasCopied, setHasCopied] = useState(false)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    const refParam = searchParams.get("ref")
    if (refParam) {
      const cleanRef = refParam.trim().toUpperCase()
      setReferralCode(cleanRef)
      try {
        localStorage.setItem("elein_referrer", cleanRef)
      } catch {}
    } else {
      try {
        const storedRef = localStorage.getItem("elein_referrer")
        if (storedRef) setReferralCode(storedRef)
      } catch {}
    }
  }, [searchParams])

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    }
  }, [])

  const emailTrimmed = email.trim().toLowerCase()
  const hasValidEmailFormat = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailTrimmed)
  const isWorkEmail = hasValidEmailFormat ? isBusinessEmail(emailTrimmed) : false

  const handleJoinSubmit = async (e: React.FormEvent) => {
    e.preventDefault()

    const cleanFirst = firstName.trim()
    const cleanLast = lastName.trim()
    if (!cleanFirst || !cleanLast) {
      toast.error("Please enter both your first and last name.")
      return
    }

    const cleanEmail = emailTrimmed
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
    if (!cleanEmail || !emailRegex.test(cleanEmail)) {
      toast.error("Please enter a valid email address.")
      return
    }

    const combinedFullName = `${cleanFirst} ${cleanLast}`.trim()

    setIsSubmitting(true)
    try {
      const entry = await submitWaitlistSignup({
        email: cleanEmail,
        full_name: combinedFullName,
        first_name: cleanFirst,
        last_name: cleanLast,
        referred_by_code: referralCode || undefined,
        utm_source: searchParams.get("utm_source") || undefined,
        utm_medium: searchParams.get("utm_medium") || undefined,
        utm_campaign: searchParams.get("utm_campaign") || undefined,
        hp_website_security: honeypot || undefined,
      })

      setActiveEntry(entry)
      if (entry.status === "already_registered") {
        toast.info("You’re already on the waitlist.")
      } else {
        toast.success("You’re on the waitlist.")
      }
    } catch (err: any) {
      toast.error(err?.message || "Unable to join right now. Please try again.")
    } finally {
      setIsSubmitting(false)
    }
  }

  const handleCopyLink = () => {
    if (!activeEntry?.referral_code) return
    const link = `https://ele-in.com?ref=${activeEntry.referral_code}`
    const markCopied = () => {
      setHasCopied(true)
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => setHasCopied(false), 2000)
    }
    if (navigator?.clipboard?.writeText) {
      navigator.clipboard
        .writeText(link)
        .then(() => {
          markCopied()
          toast.success("Invite link copied.")
        })
        .catch(() => {
          toast.error("Couldn’t copy automatically. Select the link to copy it.")
        })
    } else {
      toast.info("Select the invite link to copy it.")
    }
  }

  const handleReset = () => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    setHasCopied(false)
    setActiveEntry(null)
    setFirstName("")
    setLastName("")
    setEmail("")
  }

  const hasReferralCode = Boolean(activeEntry?.referral_code)
  const shareUrl = hasReferralCode
    ? `https://ele-in.com?ref=${activeEntry!.referral_code}`
    : "https://ele-in.com"
  const displayShareUrl = hasReferralCode
    ? `ele-in.com?ref=${activeEntry!.referral_code}`
    : "ele-in.com"

  const isAlreadyRegistered = activeEntry?.status === "already_registered"
  const discount = activeEntry?.discount
  const hasDiscount = Boolean(discount?.code && discount?.percent && discount?.duration_months)
  const discountTermLabel =
    discount?.duration_months === 12
      ? "year 1"
      : `${discount?.duration_months} mo`
  const registeredEmail = activeEntry?.email || emailTrimmed

  const xPostText = `I joined the waitlist for @ele_in — scheduled LinkedIn sequences with sender rate limits and a shared reply inbox.\n\n${shareUrl}`

  const linkedInPostText = `I joined the waitlist for Ele-in to run scheduled LinkedIn outreach with built-in sender rate limits and one shared reply inbox.\n\nIf your team runs outbound on LinkedIn:\n${shareUrl}`

  const handleShareLinkedIn = () => {
    if (navigator?.clipboard?.writeText) {
      navigator.clipboard
        .writeText(linkedInPostText)
        .then(() => {
          toast.success("Draft post copied. Opening LinkedIn...")
        })
        .catch(() => {})
    }
    window.open(
      `https://www.linkedin.com/sharing/share-offsite/?url=${encodeURIComponent(shareUrl)}`,
      "_blank",
      "noopener,noreferrer"
    )
  }

  return (
    <div className="min-h-screen bg-[#070809] text-zinc-100 flex flex-col justify-between font-sans selection:bg-emerald-900/60 selection:text-white antialiased overflow-x-hidden relative">
      {/* Subtle Ambient Emerald Aura */}
      <div className="absolute top-0 left-1/2 -translate-x-1/2 w-full max-w-4xl h-96 bg-[radial-gradient(ellipse_at_top,rgba(16,185,129,0.14),transparent_70%)] pointer-events-none -z-10" />

      <main className="w-full max-w-4xl mx-auto px-4 py-12 sm:py-16 text-center my-auto flex flex-col items-center relative z-10">
        <div className="w-full max-w-[380px] sm:max-w-[400px] mx-auto flex flex-col items-center">
        {/* Brand Mark with Ele-in Emerald Glow */}
        <div className="mb-7 flex flex-col items-center justify-center">
          <div className="relative group">
            <div className="absolute -inset-1 rounded-2xl bg-gradient-to-br from-emerald-500/25 to-emerald-700/0 blur-md opacity-80" />
            <div className="relative w-12 h-12 rounded-2xl p-1 bg-[#0a1410] border border-emerald-500/30 flex items-center justify-center overflow-hidden shadow-lg shadow-emerald-950/40">
              <img
                src="/logo-icon.png"
                alt="Ele-in"
                className="w-full h-full object-cover rounded-[10px]"
              />
            </div>
          </div>
          <span className="mt-3 text-xs font-mono tracking-[0.25em] text-emerald-500/80 uppercase font-semibold select-none">
            Ele-in
          </span>
        </div>

        {!activeEntry ? (
          /* ========================================================================= */
          /* 1. PRE-SIGNUP VIEW (Clean Layout with Ele-in Emerald & Obsidian Identity) */
          /* ========================================================================= */
          <>
            <h1 className="text-[28px] sm:text-[32px] font-semibold tracking-tight text-white leading-tight font-sans">
              LinkedIn outreach, automated
            </h1>

            <p className="mt-2.5 text-sm text-zinc-400 max-w-[340px] mx-auto leading-relaxed font-sans">
              Scheduled LinkedIn sequences, sender rate protection, and reply tracking in one workspace.
            </p>

            <form onSubmit={handleJoinSubmit} className="mt-8 w-full space-y-3 text-left">
              <div className="grid grid-cols-2 gap-2.5">
                <div>
                  <label htmlFor="waitlist-first-name" className="sr-only">First name</label>
                  <input
                    id="waitlist-first-name"
                    type="text"
                    value={firstName}
                    onChange={(e) => setFirstName(e.target.value)}
                    placeholder="First name"
                    required
                    className="w-full h-[48px] bg-zinc-900/70 border border-zinc-800 hover:border-zinc-700 focus:border-emerald-500 focus:ring-1 focus:ring-emerald-500/40 focus:outline-none rounded-xl px-4 text-white placeholder-zinc-500 text-base sm:text-sm transition-all font-sans"
                  />
                </div>
                <div>
                  <label htmlFor="waitlist-last-name" className="sr-only">Last name</label>
                  <input
                    id="waitlist-last-name"
                    type="text"
                    value={lastName}
                    onChange={(e) => setLastName(e.target.value)}
                    placeholder="Last name"
                    required
                    className="w-full h-[48px] bg-zinc-900/70 border border-zinc-800 hover:border-zinc-700 focus:border-emerald-500 focus:ring-1 focus:ring-emerald-500/40 focus:outline-none rounded-xl px-4 text-white placeholder-zinc-500 text-base sm:text-sm transition-all font-sans"
                  />
                </div>
              </div>

              <div>
                <label htmlFor="waitlist-work-email" className="sr-only">Work email</label>
                <input
                  id="waitlist-work-email"
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="Enter your work email"
                  required
                  className="w-full h-[48px] bg-zinc-900/70 border border-zinc-800 hover:border-zinc-700 focus:border-emerald-500 focus:ring-1 focus:ring-emerald-500/40 focus:outline-none rounded-xl px-4 text-white placeholder-zinc-500 text-base sm:text-sm transition-all font-sans"
                />
                {hasValidEmailFormat && (
                  <div className="mt-2 text-left px-1">
                    {isWorkEmail ? (
                      <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-emerald-500/10 border border-emerald-500/20 text-xs text-emerald-400 font-sans">
                        <span className="size-1.5 rounded-full bg-emerald-400 shrink-0 motion-safe:animate-pulse" />
                        <span>Work email detected · Priority B2B queue</span>
                      </div>
                    ) : (
                      <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-zinc-900 border border-zinc-800 text-xs text-zinc-400 font-sans">
                        <span className="size-1.5 rounded-full bg-zinc-500 shrink-0" />
                        <span>Personal email · Use work email for priority queue</span>
                      </div>
                    )}
                  </div>
                )}
              </div>

              <input
                type="text"
                name="hp_website_security"
                value={honeypot}
                onChange={(e) => setHoneypot(e.target.value)}
                tabIndex={-1}
                autoComplete="off"
                aria-hidden="true"
                aria-label="Leave blank"
                className="hidden"
              />

              {/* The Signature Ele-in Emerald Primary CTA */}
              <button
                type="submit"
                disabled={isSubmitting}
                className="w-full h-[48px] mt-4 rounded-xl bg-emerald-500 hover:bg-emerald-400 active:scale-[0.99] text-zinc-950 font-semibold text-[15px] shadow-lg shadow-emerald-500/20 hover:shadow-emerald-500/30 transition-all cursor-pointer disabled:opacity-50 font-sans flex items-center justify-center gap-2 group"
              >
                {isSubmitting ? (
                  <span>Reserving spot...</span>
                ) : (
                  <>
                    <span>Join the waitlist</span>
                    <ArrowRight className="size-4 text-zinc-950/80 group-hover:translate-x-0.5 transition-transform" />
                  </>
                )}
              </button>
            </form>
          </>
        ) : (
          /* ========================================================================= */
          /* 2. POST-SIGNUP VIEW (Minimal, Low-Text, Symmetrical Confirmation)         */
          /* ========================================================================= */
          <div className="w-full flex flex-col items-center text-center">
            <div
              aria-hidden="true"
              className="mb-5 w-9 h-9 rounded-full bg-emerald-500/10 border border-emerald-500/25 flex items-center justify-center text-emerald-400"
            >
              <Check className="size-4" strokeWidth={2.25} />
            </div>

            <h1 className="text-[28px] sm:text-[32px] font-semibold tracking-tight text-white leading-tight font-sans">
              {isAlreadyRegistered ? "Already on the list" : "You’re on the list"}
            </h1>

            <p className="mt-2.5 text-sm text-zinc-400 max-w-[340px] mx-auto leading-relaxed font-sans">
              {isAlreadyRegistered ? "We have " : "We’ll email "}
              <span className="text-zinc-200 font-medium break-all" title={registeredEmail}>
                {registeredEmail}
              </span>
              {isAlreadyRegistered ? " saved for early access." : " when access opens."}
            </p>

            {/* Symmetrical 2-column summary strip (collapses to 1 centered cell if no discount) */}
            <div
              className={`mt-8 w-full rounded-xl border border-zinc-800 bg-zinc-900/50 py-3.5 grid ${
                hasDiscount ? "grid-cols-2 divide-x divide-zinc-800" : "grid-cols-1"
              }`}
            >
              <div className="px-4 flex flex-col items-center justify-center text-center">
                <span className="text-xs font-mono uppercase tracking-[0.14em] text-zinc-400">
                  Status
                </span>
                <span className="mt-1 text-[13.5px] font-medium text-white font-sans">
                  Confirmed
                </span>
              </div>

              {hasDiscount && (
                <div className="px-4 flex flex-col items-center justify-center text-center">
                  <span className="text-xs font-mono uppercase tracking-[0.14em] text-zinc-400">
                    {discount!.code}
                  </span>
                  <span className="mt-1 text-[13.5px] font-medium text-emerald-400 font-sans">
                    {discount!.percent}% off {discountTermLabel}
                  </span>
                </div>
              )}
            </div>

            {hasReferralCode && (
              <div className="mt-5 w-full">
                <div className="mb-2 text-xs text-zinc-400 font-sans">
                  Invite a colleague
                </div>
                <div className="w-full h-[48px] bg-zinc-900/70 border border-zinc-800 rounded-xl pl-3.5 pr-1.5 flex items-center gap-2">
                  <code
                    title={shareUrl}
                    className="flex-1 min-w-0 text-left text-[12.5px] text-zinc-300 font-mono truncate select-all"
                  >
                    {displayShareUrl}
                  </code>
                  <button
                    type="button"
                    onClick={handleCopyLink}
                    className="h-[34px] px-3 inline-flex items-center justify-center gap-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-100 text-xs font-medium transition-colors shrink-0 cursor-pointer font-sans focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500/50"
                  >
                    {hasCopied ? (
                      <>
                        <Check className="size-3.5 text-emerald-400" />
                        <span>Copied</span>
                      </>
                    ) : (
                      <>
                        <Copy className="size-3.5 text-zinc-400" />
                        <span>Copy</span>
                      </>
                    )}
                  </button>
                </div>

                <div className="mt-3.5 flex items-center justify-center gap-3 text-xs text-zinc-400 font-sans">
                  <button
                    type="button"
                    onClick={handleShareLinkedIn}
                    className="hover:text-zinc-100 transition-colors cursor-pointer focus-visible:outline-none focus-visible:text-zinc-100"
                  >
                    LinkedIn
                  </button>
                  <span aria-hidden="true" className="text-zinc-700">·</span>
                  <a
                    href={`https://twitter.com/intent/tweet?text=${encodeURIComponent(xPostText)}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="hover:text-zinc-100 transition-colors focus-visible:outline-none focus-visible:text-zinc-100"
                  >
                    X
                  </a>
                </div>
              </div>
            )}

            <button
              type="button"
              onClick={handleReset}
              className="mt-7 py-1.5 px-3 text-xs text-zinc-400 hover:text-zinc-200 transition-colors cursor-pointer font-sans focus-visible:outline-none focus-visible:text-zinc-200"
            >
              Use a different email
            </button>
          </div>
        )}
        </div>

      </main>

      {/* Minimal Symmetrical Footer */}
      <footer className="w-full max-w-[380px] sm:max-w-[400px] mx-auto px-4 pb-8 pt-2 text-center text-xs text-zinc-600 font-sans relative z-10">
        <div>© 2026 Ele-in · All rights reserved</div>
      </footer>
    </div>
  )
}
