import React, { useState } from 'react';
import { motion, useReducedMotion } from 'motion/react';
import {
  Check,
  ArrowRight,
  ShieldCheck,
  Calendar,
  X,
  Loader2,
} from 'lucide-react';
import { useEleInCheckout } from '@/hooks/useEleInCheckout';
import useSWR, { useSWRConfig } from 'swr';
import { fetcher } from '@/lib/apiClient';
import { ElesiumLogo } from '@/components/ElesiumLogo';

interface EleInPaywallModalProps {
  isOpen: boolean;
  onClose: () => void;
  campaignName?: string;
  featureName?: string;
  minTier?: string;
  onSuccess?: () => void;
}

type PaywallTier = 'growth' | 'agency' | 'enterprise';

function resolvePaywallTier(minTier?: string): PaywallTier {
  const upper = (minTier || '').toUpperCase();
  if (upper === 'ENTERPRISE') return 'enterprise';
  if (upper === 'AGENCY') return 'agency';
  return 'growth';
}

interface TierConfig {
  label: string;
  shortLabel: string;
  badge: string;
  heroTag: string;
  potentialLabel: string;
  leftAnchorTitle: string;
  leftAnchorPrice: string;
  leftAnchorSub: string;
  rightAnchorTitle: string;
  rightAnchorPrice: string;
  rightAnchorSub: string;
  ctaDetailsLabel: string;
  matrixSubtitle: string;
  matrixBaseLabel: string;
  matrixRows: [string, string, string][];
  annualMo: string;
  yearlyTotal: string;
  monthlyMo: string;
  packageAnnual: string;
  packageMonthly: string;
  tabActiveClass: string;
  iconBoxClass: string;
  accentTextClass: string;
  calloutBoxClass: string;
  badgeClass: string;
  rightAnchorBoxClass: string;
  primaryBtnClass: string;
  toggleActiveClass: string;
  toggleBadgeClass: string;
}

const PAYWALL_TIERS: Record<PaywallTier, TierConfig> = {
  growth: {
    label: 'Growth',
    shortLabel: 'Growth Plan',
    badge: 'Most Popular',
    heroTag: 'Upgrade Plan',
    potentialLabel: 'What You Unlock',
    leftAnchorTitle: 'Free Plan',
    leftAnchorPrice: '1 campaign',
    leftAnchorSub: '500 monthly credits • 1 sender',
    rightAnchorTitle: 'Ele-in Growth',
    rightAnchorPrice: '₹6,499 / mo',
    rightAnchorSub: 'Up to 20 campaigns • 5,000 credits/mo',
    ctaDetailsLabel: 'Growth Plan',
    matrixSubtitle: 'Run more campaigns and connect more sender accounts',
    matrixBaseLabel: 'Free Plan',
    matrixRows: [
      ['Active Campaigns', '1 Max', '20 Active'],
      ['Monthly Credits', '500', '5,000 / mo'],
      ['Webhooks & Enrichment', 'Limited', 'Full Access'],
      ['Sending Accounts', '1 Account', 'Up to 5 Accounts'],
    ],
    annualMo: '₹6,499',
    yearlyTotal: '₹77,988 billed yearly',
    monthlyMo: '₹7,999',
    packageAnnual: 'growth_tier_annual',
    packageMonthly: 'growth_tier',
    tabActiveClass: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-400 border-emerald-500/40 shadow-xs',
    iconBoxClass: 'bg-primary/10 text-primary border-primary/20',
    accentTextClass: 'text-primary',
    calloutBoxClass: 'bg-primary/5 border-primary/20',
    badgeClass: 'bg-primary/20 text-primary',
    rightAnchorBoxClass: 'bg-primary/10 border-primary/30 text-primary',
    primaryBtnClass: 'bg-primary text-primary-foreground hover:bg-primary/90',
    toggleActiveClass: 'border-primary bg-primary/5 ring-1 ring-primary',
    toggleBadgeClass: 'bg-primary text-primary-foreground',
  },
  agency: {
    label: 'Agency',
    shortLabel: 'Agency Plan',
    badge: 'Multi-Client',
    heroTag: 'Upgrade Plan',
    potentialLabel: 'What You Unlock',
    leftAnchorTitle: 'Managing Separate Tools',
    leftAnchorPrice: 'Multiple seats',
    leftAnchorSub: 'Manual client reporting & switching',
    rightAnchorTitle: 'Ele-in Agency',
    rightAnchorPrice: '₹16,249 / mo',
    rightAnchorSub: 'Up to 50 campaigns • 25,000 credits/mo',
    ctaDetailsLabel: 'Agency Plan',
    matrixSubtitle: 'Built for teams managing outreach across multiple clients',
    matrixBaseLabel: 'Growth Plan',
    matrixRows: [
      ['Active Campaigns', '20 Active', '50 Active'],
      ['Monthly Credits', '5,000 / mo', '25,000 / mo'],
      ['Client Workspaces', 'Single', 'Multi-Workspace'],
      ['Sending Accounts', 'Up to 5', 'Up to 15 Accounts'],
    ],
    annualMo: '₹16,249',
    yearlyTotal: '₹1,94,990 billed yearly',
    monthlyMo: '₹19,999',
    packageAnnual: 'agency_tier_annual',
    packageMonthly: 'agency_tier',
    tabActiveClass: 'bg-sky-500/15 text-sky-700 dark:text-sky-400 border-sky-500/40 shadow-xs',
    iconBoxClass: 'bg-sky-500/10 text-sky-700 dark:text-sky-400 border-sky-500/30',
    accentTextClass: 'text-sky-700 dark:text-sky-400',
    calloutBoxClass: 'bg-sky-500/5 border-sky-500/30',
    badgeClass: 'bg-sky-500/20 text-sky-700 dark:text-sky-300',
    rightAnchorBoxClass: 'bg-sky-500/10 border-sky-500/30 text-sky-700 dark:text-sky-400',
    primaryBtnClass: 'bg-sky-600 text-white hover:bg-sky-700',
    toggleActiveClass: 'border-sky-500 bg-sky-500/5 ring-1 ring-sky-500',
    toggleBadgeClass: 'bg-sky-600 text-white',
  },
  enterprise: {
    label: 'Enterprise',
    shortLabel: 'Enterprise Plan',
    badge: 'High Volume',
    heroTag: 'Upgrade Plan',
    potentialLabel: 'What You Unlock',
    leftAnchorTitle: 'Agency Plan',
    leftAnchorPrice: '₹16,249 / mo',
    leftAnchorSub: '50 campaigns • 15 accounts',
    rightAnchorTitle: 'Ele-in Enterprise',
    rightAnchorPrice: '₹41,666 / mo',
    rightAnchorSub: '100+ campaigns • 100,000 credits/mo',
    ctaDetailsLabel: 'Enterprise Plan',
    matrixSubtitle: 'Higher sending capacity, audit logs, and IP allowlist controls',
    matrixBaseLabel: 'Agency Plan',
    matrixRows: [
      ['Active Campaigns', '50 Active', '100+ Active'],
      ['Monthly Credits', '25,000 / mo', '100,000 / mo'],
      ['IP Allowlist & Security', 'Standard', 'Enforced IP Allowlist'],
      ['Sending Accounts', 'Up to 15', '25+ Accounts'],
      ['Audit Logs & Access', 'Standard', 'Full Audit Trail & RBAC'],
    ],
    annualMo: '₹41,666',
    yearlyTotal: '₹4,99,990 billed yearly',
    monthlyMo: '₹49,999',
    packageAnnual: 'enterprise_tier_annual',
    packageMonthly: 'enterprise_tier',
    tabActiveClass: 'bg-amber-500/15 text-amber-700 dark:text-amber-400 border-amber-500/40 shadow-xs',
    iconBoxClass: 'bg-amber-500/10 text-amber-700 dark:text-amber-400 border-amber-500/30',
    accentTextClass: 'text-amber-700 dark:text-amber-400',
    calloutBoxClass: 'bg-amber-500/5 border-amber-500/30',
    badgeClass: 'bg-amber-500/20 text-amber-700 dark:text-amber-300',
    rightAnchorBoxClass: 'bg-amber-500/10 border-amber-500/30 text-amber-700 dark:text-amber-400',
    primaryBtnClass: 'bg-amber-600 text-white hover:bg-amber-700',
    toggleActiveClass: 'border-amber-500 bg-amber-500/5 ring-1 ring-amber-500',
    toggleBadgeClass: 'bg-amber-600 text-white',
  },
};

export const EleInPaywallModal: React.FC<EleInPaywallModalProps> = ({
  isOpen,
  onClose,
  campaignName,
  featureName,
  minTier,
  onSuccess,
}) => {
  const { data: billingData } = useSWR<{ tier?: string; is_platform_owner?: boolean }>(isOpen ? '/api/elein/workspaces/billing' : null, fetcher);
  const isOwner = Boolean(billingData?.is_platform_owner);

  // All hooks must execute unconditionally on every render before any early return
  const prefersReducedMotion = useReducedMotion();
  const [step, setStep] = useState<0 | 1 | 2>(0);
  const [isAnnual, setIsAnnual] = useState(true);
  const [selectedTier, setSelectedTier] = useState<PaywallTier>(() => resolvePaywallTier(minTier));
  const [showExitIntent, setShowExitIntent] = useState(false);
  const { startCheckout, isProcessing, isVerifying } = useEleInCheckout();
  const { mutate } = useSWRConfig();
  const modalContainerRef = React.useRef<HTMLDivElement>(null);
  const previousActiveElement = React.useRef<HTMLElement | null>(null);

  // Owner auto-bypass: If mounted directly, complete without rendering paywall
  React.useEffect(() => {
    if (isOpen && isOwner) {
      if (onSuccess) onSuccess();
      onClose();
    }
  }, [isOpen, isOwner, onSuccess, onClose]);

  // Reset modal navigation and align tier whenever opened or minTier changes
  React.useEffect(() => {
    if (isOpen) {
      setSelectedTier(resolvePaywallTier(minTier));
      setStep(0);
      setShowExitIntent(false);
    }
  }, [isOpen, minTier]);

  const handleCloseClick = () => {
    // Paranoia Layer 2: Prevent closing while payment verification is underway
    if (isVerifying) return;

    // Paranoia Layer 2: Catch accidental drop-off with exit-intent downsell
    if (!showExitIntent && step > 0) {
      setShowExitIntent(true);
    } else {
      setShowExitIntent(false);
      setStep(0);
      onClose();
    }
  };

  // Paranoia Layer 1 & 2 (FLAW-FE-16): Handle Escape key dismissal, Tab focus trap & Focus restoration
  React.useEffect(() => {
    if (!isOpen || isOwner) {
      if (
        previousActiveElement.current &&
        document.contains(previousActiveElement.current) &&
        typeof previousActiveElement.current.focus === 'function'
      ) {
        previousActiveElement.current.focus({ preventScroll: true });
      }
      previousActiveElement.current = null;
      return;
    }

    previousActiveElement.current = document.activeElement as HTMLElement | null;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        handleCloseClick();
        return;
      }

      if (e.key === 'Tab' && modalContainerRef.current) {
        const focusable = Array.from(
          modalContainerRef.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]):not([disabled])'
          )
        ).filter((el: HTMLElement) => el.offsetParent !== null);

        if (focusable.length === 0) {
          e.preventDefault();
          return;
        }

        const first = focusable[0];
        const last = focusable[focusable.length - 1];

        if (e.shiftKey) {
          if (document.activeElement === first) {
            e.preventDefault();
            last.focus();
          }
        } else {
          if (document.activeElement === last) {
            e.preventDefault();
            first.focus();
          }
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
      if (
        previousActiveElement.current &&
        document.contains(previousActiveElement.current) &&
        typeof previousActiveElement.current.focus === 'function'
      ) {
        previousActiveElement.current.focus({ preventScroll: true });
      }
    };
  }, [isOpen, isOwner, isVerifying, showExitIntent, step]);

  if (!isOpen || isOwner) return null;

  const tierCfg = PAYWALL_TIERS[selectedTier];

  const handleBackdropClick = (e: React.MouseEvent<HTMLDivElement>) => {
    // Dismiss only when the click is on the backdrop itself, not inside the modal container
    if (e.target === e.currentTarget) {
      handleCloseClick();
    }
  };

  const handleUpgrade = (packageId: string) => {
    startCheckout({
      provider: 'razorpay',
      action: 'upgrade',
      packageId,
      onSuccess: () => {
        // Refresh workspace limits & campaign data across the app
        mutate('/api/elein/workspaces/billing');
        mutate('/api/elein/dashboard/stats');
        mutate('/api/elein/campaigns');
        setShowExitIntent(false);
        setStep(0);
        if (onSuccess) {
          onSuccess();
        }
        onClose();
      },
    });
  };

  return (
    <div
      onClick={handleBackdropClick}
      className="fixed inset-0 z-[200] flex items-center justify-center bg-black/80 backdrop-blur-md p-4 cursor-default"
      role="dialog"
      aria-modal="true"
      aria-labelledby="paywall-title"
    >
      <motion.div 
        ref={modalContainerRef}
        initial={prefersReducedMotion ? false : { opacity: 0, scale: 0.96, y: 10 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={prefersReducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96, y: 10 }}
        transition={{ duration: prefersReducedMotion ? 0.01 : 0.22, ease: [0.16, 1, 0.3, 1] }}
        onClick={(e) => e.stopPropagation()}
        className="relative w-full max-w-xl rounded-xl bg-card border border-border/80 shadow-2xl p-6 md:p-8 text-foreground overflow-hidden"
      >
        {/* Close Button */}
        <button
          type="button"
          onClick={handleCloseClick}
          className="absolute top-6 right-6 text-muted-foreground hover:text-foreground p-2 rounded-full hover:bg-muted/50 transition z-10 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
          aria-label="Close"
        >
          <X size={18} />
        </button>

        {/* EXIT INTENT SHEET (Downsell & Sunk Cost Protection) */}
        {showExitIntent ? (
          <div className="py-4 space-y-6 text-center animate-in fade-in duration-200">
            <div>
              <h3 className="text-xl font-semibold tracking-tight">Save your progress as a draft?</h3>
              <p className="text-sm text-muted-foreground mt-2 max-w-sm mx-auto leading-relaxed">
                You can keep editing your draft now, or upgrade to a monthly plan with no annual commitment.
              </p>
            </div>

            <div className="p-4 rounded-lg bg-muted/30 border border-border/50 text-left space-y-2 text-xs">
              <div className="flex items-center gap-2 text-foreground font-medium">
                <Check size={14} className="text-primary" />
                <span>Monthly plan starts at ₹7,999/mo.</span>
              </div>
              <div className="flex items-center gap-2 text-foreground font-medium">
                <Check size={14} className="text-primary" />
                <span>Your campaign steps and leads stay saved in your workspace.</span>
              </div>
            </div>

            <div className="space-y-3 pt-2">
              <button
                type="button"
                disabled={isProcessing}
                onClick={() => handleUpgrade('growth_tier')}
                className="w-full py-3 px-4 rounded-lg bg-primary text-primary-foreground font-semibold hover:bg-primary/90 transition shadow-sm flex items-center justify-center gap-2 cursor-pointer"
              >
                {isProcessing && <Loader2 size={16} className="animate-spin" />}
                Start Monthly Plan (₹7,999/mo) <ArrowRight size={16} />
              </button>

              <button
                type="button"
                onClick={() => {
                  setShowExitIntent(false);
                  setStep(0);
                  onClose();
                }}
                className="text-xs text-muted-foreground/70 hover:text-foreground transition pt-2 block mx-auto cursor-pointer"
              >
                Keep editing draft
              </button>
            </div>
          </div>
        ) : (
          <>
            {/* Tier Switcher Pill Navigation */}
            <div role="tablist" aria-label="Subscription plan tiers" className="flex items-center justify-center gap-2 mb-4">
              {(['growth', 'agency', 'enterprise'] as const).map((tierKey) => {
                const cfg = PAYWALL_TIERS[tierKey];
                const isSelected = selectedTier === tierKey;
                return (
                  <button
                    key={tierKey}
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    tabIndex={isSelected ? 0 : -1}
                    onClick={() => setSelectedTier(tierKey)}
                    className={`px-3 py-1 rounded-full text-xs font-bold transition-all border cursor-pointer ${
                      isSelected
                        ? cfg.tabActiveClass
                        : 'bg-muted/40 text-muted-foreground border-border hover:text-foreground'
                    }`}
                  >
                    {cfg.label}
                  </button>
                );
              })}
            </div>

            {/* STEP 0: Plan Summary */}
            {step === 0 && (
              <div className="space-y-5 py-2">
                <div>
                  <h2 id="paywall-title" className="text-xl font-semibold tracking-tight">
                    {featureName ? `Unlock ${featureName}` : campaignName ? `Launch "${campaignName}"` : `Upgrade to ${tierCfg.shortLabel}`}
                  </h2>
                  <p className="text-xs text-muted-foreground mt-1">
                    {tierCfg.matrixSubtitle}
                  </p>
                </div>

                <div className={`p-4 rounded-lg border space-y-2 ${tierCfg.calloutBoxClass}`}>
                  <div className="flex items-center justify-between text-xs font-semibold">
                    <span className={tierCfg.accentTextClass}>
                      {tierCfg.potentialLabel}
                    </span>
                  </div>
                  <p className="text-sm text-foreground leading-relaxed">
                    {selectedTier === 'enterprise' ? (
                      <>
                        Run up to <strong className="text-teal-400">100+ active campaigns</strong> with 25+ sending accounts, enforced IP allowlists, full audit logs, and <strong className="text-teal-400">100,000 monthly credits</strong>.
                      </>
                    ) : selectedTier === 'agency' ? (
                      <>
                        Run up to <strong className="text-sky-400">50 active campaigns</strong> across client workspaces, up to 15 sending accounts, and <strong className="text-sky-400">25,000 monthly credits</strong>.
                      </>
                    ) : (
                      <>
                        Run up to <strong className="text-primary">20 active campaigns</strong> with up to 5 sending accounts, webhooks, and <strong className="text-primary">5,000 monthly credits</strong>.
                      </>
                    )}
                  </p>
                </div>

                <div className="space-y-2 text-xs text-muted-foreground">
                  {selectedTier === 'enterprise' ? (
                    <>
                      <div className="flex items-center gap-2">
                        <Check size={14} className="text-teal-400 shrink-0" />
                        <span>25+ sending accounts with workspace-wide IP allowlist & audit logs.</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <Check size={14} className="text-teal-400 shrink-0" />
                        <span>100,000 monthly credits for AI personalization and enrichment.</span>
                      </div>
                    </>
                  ) : selectedTier === 'agency' ? (
                    <>
                      <div className="flex items-center gap-2">
                        <Check size={14} className="text-sky-400 shrink-0" />
                        <span>Run up to 50 active campaigns across client workspaces.</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <Check size={14} className="text-sky-400 shrink-0" />
                        <span>Includes 25,000 monthly credits for AI messages and replies.</span>
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="flex items-center gap-2">
                        <Check size={14} className="text-primary shrink-0" />
                        <span>Free plan includes 1 active campaign. Growth unlocks up to 20.</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <Check size={14} className="text-primary shrink-0" />
                        <span>Includes 5,000 monthly credits for AI messages and email discovery.</span>
                      </div>
                    </>
                  )}
                </div>

                <button
                  type="button"
                  onClick={() => setStep(1)}
                  className={`w-full py-3.5 px-4 rounded-lg font-bold transition shadow-sm flex items-center justify-center gap-2 mt-3 cursor-pointer ${tierCfg.primaryBtnClass}`}
                >
                  See {tierCfg.ctaDetailsLabel} Details <ArrowRight size={16} />
                </button>
              </div>
            )}

            {/* STEP 1: Feature Matrix & Proof */}
            {step === 1 && (
              <div className="space-y-5 py-2">
                <div className="text-center">
                  <h2 className="text-xl font-bold">
                    {tierCfg.matrixBaseLabel} vs. {tierCfg.shortLabel}
                  </h2>
                  <p className="text-xs text-muted-foreground mt-1">
                    {tierCfg.matrixSubtitle}
                  </p>
                </div>

                <div className="rounded-lg border border-border bg-muted/20 overflow-hidden divide-y divide-border text-xs">
                  <div className="grid grid-cols-3 p-3 font-semibold bg-muted/40 text-muted-foreground">
                    <span>Feature</span>
                    <span className="text-center">{tierCfg.matrixBaseLabel}</span>
                    <span className={`text-center font-bold ${tierCfg.accentTextClass}`}>
                      {tierCfg.shortLabel}
                    </span>
                  </div>
                  {tierCfg.matrixRows.map(([feat, baseVal, tierVal]) => (
                    <div key={feat} className="grid grid-cols-3 p-3 items-center">
                      <span className="font-medium text-foreground">{feat}</span>
                      <span className="text-center text-muted-foreground">{baseVal}</span>
                      <span className={`text-center font-bold ${tierCfg.accentTextClass}`}>{tierVal}</span>
                    </div>
                  ))}
                </div>

                <div className="flex gap-3">
                  <button
                    type="button"
                    onClick={() => setStep(0)}
                    className="px-4 py-3 rounded-lg border border-border text-muted-foreground hover:text-foreground text-xs font-semibold transition cursor-pointer"
                  >
                    Back
                  </button>
                  <button
                    type="button"
                    onClick={() => setStep(2)}
                    className={`flex-1 py-3 px-4 rounded-lg font-bold transition shadow-sm flex items-center justify-center gap-2 text-sm cursor-pointer ${tierCfg.primaryBtnClass}`}
                  >
                    Select Plan & Launch <ArrowRight size={16} />
                  </button>
                </div>
              </div>
            )}

            {/* STEP 2: Risk Reversal Timeline & Plan Selector */}
            {step === 2 && (
              <div className="space-y-6">
                <div>
                  <h2 className="text-xl font-bold tracking-tight">
                    Upgrade to {tierCfg.shortLabel}
                  </h2>
                  <p className="text-xs text-muted-foreground mt-1">Activate instantly and launch your campaigns right now.</p>
                </div>

                {/* Risk Reversal Timeline */}
                <div className="bg-muted/30 border border-border/60 rounded-lg p-4 space-y-3">
                  <div className="flex items-start gap-3">
                    <div className={`p-1.5 rounded-md shrink-0 mt-0.5 ${tierCfg.iconBoxClass}`}>
                      <Check size={14} />
                    </div>
                    <div className="text-xs">
                      <div className="font-semibold text-foreground">Immediate Activation</div>
                      <div className="text-muted-foreground text-[11px]">Your campaign &quot;{campaignName}&quot; starts once payment completes.</div>
                    </div>
                  </div>
                  <div className="flex items-start gap-3">
                    <div className="p-1.5 bg-emerald-500/20 text-emerald-400 rounded-md shrink-0 mt-0.5">
                      <ShieldCheck size={14} />
                    </div>
                    <div className="text-xs">
                      <div className="font-semibold text-foreground flex items-center gap-1.5">
                        <ElesiumLogo size={12} />
                        <span>Overdraft Protection Included</span>
                      </div>
                      <div className="text-muted-foreground text-[11px]">Overdraft buffer covers up to -500 credits so active replies finish.</div>
                    </div>
                  </div>
                  <div className="flex items-start gap-3">
                    <div className="p-1.5 bg-amber-500/20 text-amber-400 rounded-md shrink-0 mt-0.5">
                      <Calendar size={14} />
                    </div>
                    <div className="text-xs">
                      <div className="font-semibold text-foreground">Cancel Anytime</div>
                      <div className="text-muted-foreground text-[11px]">Change plans or cancel renewal anytime from Billing settings.</div>
                    </div>
                  </div>
                </div>

                {/* Annual vs Monthly Toggle */}
                <div className="grid grid-cols-2 gap-3">
                  <button
                    type="button"
                    onClick={() => setIsAnnual(true)}
                    className={`w-full text-left p-4 rounded-lg border cursor-pointer transition relative ${
                      isAnnual ? tierCfg.toggleActiveClass : 'border-border bg-card hover:border-foreground/20'
                    }`}
                  >
                    <span className={`absolute -top-2.5 right-3 text-[11px] font-bold px-2 py-0.5 rounded-md uppercase tracking-wider shadow-xs ${tierCfg.toggleBadgeClass}`}>
                      Save 2 Months
                    </span>
                    <div className="font-bold text-sm text-foreground">Annual Plan</div>
                    <div className={`text-xs font-bold mt-1 ${tierCfg.accentTextClass}`}>
                      {tierCfg.annualMo} <span className="text-muted-foreground font-normal">/ mo</span>
                    </div>
                    <div className="text-[11px] text-muted-foreground mt-0.5">
                      {tierCfg.yearlyTotal}
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => setIsAnnual(false)}
                    className={`w-full text-left p-4 rounded-lg border cursor-pointer transition ${
                      !isAnnual ? tierCfg.toggleActiveClass : 'border-border bg-card hover:border-foreground/20'
                    }`}
                  >
                    <div className="font-bold text-sm text-foreground">Monthly Plan</div>
                    <div className="text-xs text-foreground font-bold mt-1">
                      {tierCfg.monthlyMo} <span className="text-muted-foreground font-normal">/ mo</span>
                    </div>
                    <div className="text-[11px] text-muted-foreground mt-0.5">Billed monthly</div>
                  </button>
                </div>

                {/* CTA with Right Chevron & Trust Subtitle */}
                <div className="space-y-2.5 text-center pt-1">
                  <button
                    type="button"
                    disabled={isProcessing || isVerifying}
                    onClick={() => {
                      const targetPkg = isAnnual ? tierCfg.packageAnnual : tierCfg.packageMonthly;
                      handleUpgrade(targetPkg);
                    }}
                    className={`w-full py-4 px-4 rounded-lg font-bold disabled:opacity-50 transition shadow-sm flex items-center justify-center gap-2 group cursor-pointer ${tierCfg.primaryBtnClass}`}
                  >
                    {isProcessing ? (
                      <>
                        <Loader2 size={18} className="animate-spin" />
                        <span>Opening checkout...</span>
                      </>
                    ) : isVerifying ? (
                      <>
                        <Loader2 size={18} className="animate-spin text-primary-foreground/90" />
                        <span>Confirming Payment & Upgrading...</span>
                      </>
                    ) : (
                      <>
                        <span>Upgrade to {tierCfg.label}</span>
                        <ArrowRight size={18} className="group-hover:translate-x-1 transition-transform" />
                      </>
                    )}
                  </button>
                  <p className="text-[11px] text-muted-foreground flex items-center justify-center gap-1.5">
                    <ShieldCheck size={12} className={tierCfg.accentTextClass} />
                    <span>Processed via Razorpay</span>
                  </p>
                </div>
              </div>
            )}
          </>
        )}
      </motion.div>
    </div>
  );
};
