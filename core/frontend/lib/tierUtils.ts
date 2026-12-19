/**
 * Canonical workspace tier helpers.
 * Aligns frontend tier checks with backend `normalize_tier()` and `TIER_LIMITS`.
 */

const PAID_TIERS = new Set(['PRO', 'GROWTH', 'GROWTH PRO', 'GROWTH_PRO', 'AGENCY', 'ENTERPRISE']);
const ENTERPRISE_TIERS = new Set(['ENTERPRISE']);

export function normalizeWorkspaceTier(tier?: string | null): string {
  const clean = (tier || 'FREE').trim().toUpperCase();
  if (clean === 'GROWTH' || clean === 'GROWTH PRO' || clean === 'GROWTH_PRO') {
    return 'PRO';
  }
  return clean || 'FREE';
}

export function isPaidWorkspaceTier(tier?: string | null): boolean {
  if (!tier) return false;
  return PAID_TIERS.has(tier.trim().toUpperCase());
}

export function isEnterpriseWorkspaceTier(tier?: string | null): boolean {
  if (!tier) return false;
  return ENTERPRISE_TIERS.has(tier.trim().toUpperCase());
}
