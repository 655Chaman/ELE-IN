import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import useSWR, { useSWRConfig } from 'swr';
import { fetcher } from '@/lib/apiClient';
import { useAuth } from '@/lib/AuthContext';
import { EleInPaywallModal } from '@campaigns/EleInPaywallModal';
import { CreditTopUpModal } from '@/components/billing/CreditTopUpModal';
import { FirstWinMilestoneModal } from '@/components/billing/FirstWinMilestoneModal';

export interface PaywallTriggerOptions {
  campaignName?: string;
  featureName?: string;
  reason?: string;
  description?: string;
  minTier?: string;
  onSuccess?: () => void;
}

export interface TopUpTriggerOptions {
  neededCredits?: number;
  featureName?: string;
  onSuccess?: () => void;
}

export interface MilestoneTriggerOptions {
  milestoneType?: 'first_reply' | 'first_campaign' | 'first_win';
  prospectName?: string;
  campaignName?: string;
  onSuccess?: () => void;
}

export interface CanBypassPaywallParams {
  tier?: string;
  isPlatformOwner?: boolean;
  requiredMinTier?: string;
  isBetaTestingMode?: boolean;
}

export function canBypassPaywall({
  tier = 'FREE',
  isPlatformOwner = false,
  requiredMinTier = 'PRO',
  isBetaTestingMode = false,
}: CanBypassPaywallParams): boolean {
  if (isPlatformOwner || isBetaTestingMode) return true;

  const currentTier = (tier || 'FREE').toUpperCase();
  const minTier = (requiredMinTier || 'PRO').toUpperCase();

  const isTopEnterprise = currentTier === 'ENTERPRISE' || currentTier === 'SCALE' || currentTier === 'UNLIMITED';
  if (isTopEnterprise) return true;

  if (currentTier === 'AGENCY') {
    // Agency users bypass Pro tier gating, but MUST NOT bypass Enterprise-only gating (e.g. 50+ campaigns, dedicated infrastructure)
    return minTier !== 'ENTERPRISE';
  }

  const isPro = currentTier === 'PRO' || currentTier === 'GROWTH';
  if (isPro) {
    return minTier !== 'ENTERPRISE' && minTier !== 'AGENCY';
  }

  return false;
}

interface PaywallContextType {
  openPaywall: (opts?: PaywallTriggerOptions | string) => void;
  closePaywall: () => void;
  openTopUp: (opts?: TopUpTriggerOptions) => void;
  closeTopUp: () => void;
  openMilestoneModal: (opts?: MilestoneTriggerOptions) => void;
  closeMilestoneModal: () => void;
  isPaywallOpen: boolean;
  isTopUpOpen: boolean;
  isMilestoneOpen: boolean;
  tier: string;
  isPro: boolean;
  isEnterprise: boolean;
  isPlatformOwner: boolean;
}

const PaywallContext = createContext<PaywallContextType | undefined>(undefined);

export const PaywallProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [isPaywallOpen, setIsPaywallOpen] = useState(false);
  const [paywallOptions, setPaywallOptions] = useState<PaywallTriggerOptions>({});

  const [isTopUpOpen, setIsTopUpOpen] = useState(false);
  const [topUpOptions, setTopUpOptions] = useState<TopUpTriggerOptions>({});

  const [isMilestoneOpen, setIsMilestoneOpen] = useState(false);
  const [milestoneOptions, setMilestoneOptions] = useState<MilestoneTriggerOptions>({});

  const { session } = useAuth();
  const { mutate } = useSWRConfig();
  const [activeWsKey, setActiveWsKey] = useState<string>(() => localStorage.getItem('elein_active_workspace') || '');
  useEffect(() => {
    const syncWs = () => {
      const next = localStorage.getItem('elein_active_workspace') || '';
      setActiveWsKey((prev) => (prev === next ? prev : next));
    };
    window.addEventListener('storage', syncWs);
    window.addEventListener('elein:workspace-changed', syncWs);
    return () => {
      window.removeEventListener('storage', syncWs);
      window.removeEventListener('elein:workspace-changed', syncWs);
    };
  }, []);
  const { data: balanceData } = useSWR(session ? ['/api/elein/billing/credits/balance', activeWsKey] : null, ([url]: [string, string]) => fetcher(url));
  const { data: billingData } = useSWR<{ tier?: string; is_platform_owner?: boolean }>(session ? ['/api/elein/workspaces/billing', activeWsKey] : null, ([url]: [string, string]) => fetcher(url));
  const currentCredits = Number(balanceData?.balance ?? balanceData?.data_cleaning_credits ?? 0);
  const rawTier = (billingData?.tier || balanceData?.tier || 'FREE').toUpperCase();
  const tier = rawTier;
  const isPlatformOwner = Boolean(billingData?.is_platform_owner || balanceData?.is_platform_owner);
  const isTopEnterprise = tier === 'ENTERPRISE' || tier === 'SCALE' || tier === 'UNLIMITED';
  const isEnterprise = isTopEnterprise || tier === 'AGENCY' || isPlatformOwner;
  const isPro = tier === 'PRO' || tier === 'GROWTH' || isEnterprise;

  // Standard production beta testing flag (set to false so system behavior is restored for all normal accounts)
  const isBetaTestingMode = false;

  // Paranoia Layer 1: Concurrency Lock to prevent duplicate modal spam from parallel requests
  const isLockedRef = useRef(false);

  const openPaywall = useCallback((opts: PaywallTriggerOptions | string = {}) => {
    const normalizedOpts: PaywallTriggerOptions = typeof opts === 'string' ? { featureName: opts } : opts;
    const requiredMinTier = (normalizedOpts.minTier || (
      normalizedOpts.featureName?.toLowerCase().includes('enterprise') ||
      normalizedOpts.featureName?.toLowerCase().includes('pod') ||
      normalizedOpts.featureName?.toLowerCase().includes('canary') ||
      normalizedOpts.featureName?.toLowerCase().includes('ghidra') ||
      normalizedOpts.featureName?.toLowerCase().includes('soc2') ||
      normalizedOpts.featureName?.toLowerCase().includes('cname')
        ? 'ENTERPRISE'
        : 'PRO'
    )).toUpperCase();

    if (canBypassPaywall({ tier, isPlatformOwner, requiredMinTier, isBetaTestingMode })) {
      if (normalizedOpts.onSuccess) normalizedOpts.onSuccess();
      return;
    }

    if (isPaywallOpen || isTopUpOpen || isMilestoneOpen || isLockedRef.current) return;
    isLockedRef.current = true;
    setPaywallOptions(normalizedOpts);
    setIsPaywallOpen(true);
    setTimeout(() => {
      isLockedRef.current = false;
    }, 400);
  }, [tier, isPlatformOwner, isBetaTestingMode, isPaywallOpen, isTopUpOpen, isMilestoneOpen]);

  const closePaywall = useCallback(() => {
    setIsPaywallOpen(false);
    setPaywallOptions({});
  }, []);

  const openTopUp = useCallback((opts: TopUpTriggerOptions = {}) => {
    // Platform owner bypass: Developer account has unlimited credits
    if (isPlatformOwner || isBetaTestingMode) {
      if (opts.onSuccess) {
        opts.onSuccess();
      }
      return;
    }
    if (isTopUpOpen || isPaywallOpen || isMilestoneOpen || isLockedRef.current) return;
    isLockedRef.current = true;
    setTopUpOptions(opts);
    setIsTopUpOpen(true);
    setTimeout(() => {
      isLockedRef.current = false;
    }, 400);
  }, [isPlatformOwner, isBetaTestingMode, isTopUpOpen, isPaywallOpen, isMilestoneOpen]);

  const closeTopUp = useCallback(() => {
    setIsTopUpOpen(false);
    setTopUpOptions({});
  }, []);

  const openMilestoneModal = useCallback((opts: MilestoneTriggerOptions = {}) => {
    if (isPlatformOwner || isBetaTestingMode) {
      if (opts.onSuccess) {
        opts.onSuccess();
      }
      return;
    }
    if (isMilestoneOpen || isPaywallOpen || isTopUpOpen || isLockedRef.current) return;
    isLockedRef.current = true;
    setMilestoneOptions(opts);
    setIsMilestoneOpen(true);
    setTimeout(() => {
      isLockedRef.current = false;
    }, 400);
  }, [isPlatformOwner, isBetaTestingMode, isMilestoneOpen, isPaywallOpen, isTopUpOpen]);

  const closeMilestoneModal = useCallback(() => {
    setIsMilestoneOpen(false);
    setMilestoneOptions({});
  }, []);

  // Paranoia Layer 1: Listen for global API Interceptor and milestone events
  useEffect(() => {
    const handleGlobalPaywallTrigger = (e: Event) => {
      const customEvent = e as CustomEvent<{
        type?: 'tier' | 'credits';
        reason?: string;
        featureName?: string;
        neededCredits?: number;
        minTier?: string;
      }>;

      const detail = customEvent.detail || {};
      if (detail.type === 'credits') {
        openTopUp({
          neededCredits: detail.neededCredits,
          featureName: detail.featureName || 'Credit Balance',
        });
      } else {
        openPaywall({
          featureName: detail.featureName,
          reason: detail.reason,
          minTier: detail.minTier,
          campaignName: 'Your Campaign',
        });
      }
    };

    const handleGlobalMilestoneTrigger = (e: Event) => {
      const customEvent = e as CustomEvent<MilestoneTriggerOptions>;
      openMilestoneModal(customEvent.detail || {});
    };

    window.addEventListener('elein:paywall-trigger', handleGlobalPaywallTrigger);
    window.addEventListener('elein:milestone-trigger', handleGlobalMilestoneTrigger);
    return () => {
      window.removeEventListener('elein:paywall-trigger', handleGlobalPaywallTrigger);
      window.removeEventListener('elein:milestone-trigger', handleGlobalMilestoneTrigger);
    };
  }, [openPaywall, openTopUp, openMilestoneModal]);

  const handlePaywallSuccess = useCallback(() => {
    // Paranoia Layer 1 & 2: Invalidate both canonical and any param-variant billing SWR keys app-wide
    mutate((key: any) => typeof key === 'string' && key.startsWith('/api/elein/billing/credits/balance'));
    mutate('/api/elein/workspaces/billing');
    mutate('/api/elein/billing/credits/balance');
    mutate('/api/elein/billing/history');
    if (paywallOptions.onSuccess) {
      paywallOptions.onSuccess();
    }
  }, [mutate, paywallOptions]);

  const handleTopUpSuccess = useCallback(() => {
    mutate((key: any) => typeof key === 'string' && key.startsWith('/api/elein/billing/credits/balance'));
    mutate('/api/elein/workspaces/billing');
    mutate('/api/elein/billing/credits/balance');
    mutate('/api/elein/billing/history');
    if (topUpOptions.onSuccess) {
      topUpOptions.onSuccess();
    }
  }, [mutate, topUpOptions]);

  const handleMilestoneSuccess = useCallback(() => {
    mutate((key: any) => typeof key === 'string' && key.startsWith('/api/elein/billing/credits/balance'));
    mutate('/api/elein/workspaces/billing');
    mutate('/api/elein/billing/credits/balance');
    mutate('/api/elein/billing/history');
    mutate('/api/elein/dashboard/stats');
    if (milestoneOptions.onSuccess) {
      milestoneOptions.onSuccess();
    }
  }, [mutate, milestoneOptions]);

  return (
    <PaywallContext.Provider
      value={{
        openPaywall,
        closePaywall,
        openTopUp,
        closeTopUp,
        openMilestoneModal,
        closeMilestoneModal,
        isPaywallOpen,
        isTopUpOpen,
        isMilestoneOpen,
        tier,
        isPro,
        isEnterprise,
        isPlatformOwner,
      }}
    >
      {children}

      {/* Global In-Situ Paywall Modal (Active for non-top-enterprise, non-platform-owner accounts) */}
      {!isTopEnterprise && !isPlatformOwner && (
        <EleInPaywallModal
          isOpen={isPaywallOpen}
          onClose={closePaywall}
          campaignName={paywallOptions.campaignName || 'Your Outreach'}
          featureName={paywallOptions.featureName}
          minTier={paywallOptions.minTier}
          onSuccess={handlePaywallSuccess}
        />
      )}

      {/* Global In-Situ Micro-Monetization Top-Up Modal (Active for non-platform-owner accounts) */}
      {!isPlatformOwner && (
        <CreditTopUpModal
          isOpen={isTopUpOpen}
          onClose={closeTopUp}
          currentBalance={currentCredits}
          onSuccess={handleTopUpSuccess}
        />
      )}

      {/* Global First-Win Milestone OTO Expansion Modal (Active for non-platform-owner accounts) */}
      {!isPlatformOwner && (
        <FirstWinMilestoneModal
          isOpen={isMilestoneOpen}
          onClose={closeMilestoneModal}
          prospectName={milestoneOptions.prospectName}
          campaignName={milestoneOptions.campaignName}
          onSuccess={handleMilestoneSuccess}
        />
      )}
    </PaywallContext.Provider>
  );
};

export function usePaywall(): PaywallContextType {
  const context = useContext(PaywallContext);
  if (!context) {
    // Return safe defensive fallback instead of throwing fatal uncaught error that unmounts app (PERF-13)
    return {
      openPaywall: () => {},
      closePaywall: () => {},
      openTopUp: () => {},
      closeTopUp: () => {},
      openMilestoneModal: () => {},
      closeMilestoneModal: () => {},
      isPaywallOpen: false,
      isTopUpOpen: false,
      isMilestoneOpen: false,
      tier: 'FREE',
      isPro: false,
      isEnterprise: false,
      isPlatformOwner: false,
    };
  }
  return context;
}
