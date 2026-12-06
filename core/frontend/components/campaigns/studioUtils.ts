import { canBypassPaywall } from '../../contexts/PaywallContext';

/**
 * Sanitizes URLs to prevent XSS (javascript:, data:, vbscript:) and returns a clean URL.
 */
export function getSafeDomainUrl(rawUrl: string, fallback: string = ''): string {
  if (!rawUrl || typeof rawUrl !== 'string') return fallback;
  const trimmed = rawUrl.replace(/[\u0000-\u001F\u007F]/g, '').trim();
  if (!trimmed || trimmed.startsWith('//') || trimmed.includes('\\')) {
    return fallback;
  }
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('http://') || lower.startsWith('https://')) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return fallback;
      }
      return trimmed;
    } catch {
      return fallback;
    }
  }
  // Allow single-slash app-relative paths (e.g. /elein), block scheme-prefixed URIs (javascript:, data:, vbscript:, file:, etc.)
  if (trimmed.startsWith('/')) {
    return trimmed;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    return fallback;
  }
  try {
    const candidate = `https://${trimmed}`;
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'https:') return fallback;
    return candidate;
  } catch {
    return fallback;
  }
}

/**
 * Safely copies text to the clipboard with fallbacks and error handling.
 */
export async function safeCopyToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (err) {
    console.warn('Modern clipboard API failed, attempting fallback', err);
  }

  try {
    if (typeof document !== 'undefined') {
      const textArea = document.createElement('textarea');
      textArea.value = text;
      if (textArea.style) {
        textArea.style.position = 'fixed';
        textArea.style.left = '-999999px';
        textArea.style.top = '-999999px';
      }
      if (document.body && typeof document.body.appendChild === 'function') {
        document.body.appendChild(textArea);
      }
      if (typeof textArea.focus === 'function') textArea.focus();
      if (typeof textArea.select === 'function') textArea.select();
      const successful = typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
      if (typeof textArea.remove === 'function') textArea.remove();
      return successful;
    }
  } catch (fallbackErr) {
    console.error('Fallback clipboard copy failed', fallbackErr);
  }
  return false;
}

/**
 * Normalizes FastAPI 422 error structures into clean human-readable strings.
 * Prevents [object Object] in toast notifications.
 */
export function formatFastApiError(detail: any, defaultMsg: string = 'Operation failed'): string {
  if (!detail) return defaultMsg;
  if (typeof detail === 'string') return detail;
  if (Array.isArray(detail)) {
    return detail
      .map((item: any) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object') {
          return item.msg || item.message || JSON.stringify(item);
        }
        return String(item);
      })
      .filter(Boolean)
      .join(', ');
  }
  if (typeof detail === 'object') {
    return detail.msg || detail.message || JSON.stringify(detail);
  }
  return String(detail);
}

/**
 * Safe client-side file download preventing Safari / WebKit drops by delaying URL revocation.
 */
export function downloadBlobSafely(content: BlobPart, filename: string, mimeType: string = 'text/csv;charset=utf-8;'): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  const blob = content instanceof Blob ? content : new Blob([content], { type: mimeType });
  const url = window.URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.setAttribute('download', filename);
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    try {
      a.remove();
      window.URL.revokeObjectURL(url);
    } catch {
      // Ignored if already cleaned up
    }
  }, 1000);
}

/**
 * Safely encodes UTF-8 and non-ASCII strings into base64 without throwing DOMException.
 */
export function safeBase64Snippet(str: string, maxLength: number = 16): string {
  if (!str) return '';
  try {
    return btoa(encodeURIComponent(str).replace(/%([0-9A-F]{2})/g, (_, p1) => {
      return String.fromCharCode(parseInt(p1, 16));
    })).substring(0, maxLength);
  } catch {
    try {
      // Fallback: strip non-ascii
      return btoa(str.replace(/[^\u0020-\u007E]/g, '')).substring(0, maxLength);
    } catch {
      return 'snippet';
    }
  }
}

/**
 * Clamps numeric values within a safe [min, max] range.
 */
export function clamp(val: number, min: number, max: number): number {
  if (isNaN(val)) return min;
  return Math.min(Math.max(val, min), max);
}

/**
 * Validates whether a tier has Pro-level permissions without locking out Growth, Agency, or Enterprise.
 */
export function isProTierOrHigher(tier?: string, isPlatformOwner?: boolean): boolean {
  return canBypassPaywall({
    tier,
    isPlatformOwner,
    requiredMinTier: 'PRO',
  });
}

/**
 * Resolves target campaign ID across props, selection, and available campaign list.
 * Prevents standalone modal launch deadlock when campaignId prop is omitted.
 */
export function resolveTargetCampaignId(
  campaignId?: string,
  selectedCampaignId?: string,
  campaignList: Array<{ id: string }> = []
): string {
  if (selectedCampaignId && selectedCampaignId.trim()) return selectedCampaignId.trim();
  if (campaignId && campaignId.trim()) return campaignId.trim();
  if (campaignList.length > 0 && campaignList[0]?.id) return campaignList[0].id;
  return "";
}

/**
 * Constructs the canonical Bandit Trigger Radar query path with validated filter parameters.
 */
export function buildBanditRadarQuery(statusFilter: string, eventTypeFilter: string): string {
  const params = new URLSearchParams();
  if (statusFilter && statusFilter !== "ALL") params.append("status", statusFilter);
  if (eventTypeFilter && eventTypeFilter !== "ALL") params.append("event_type", eventTypeFilter);
  const qs = params.toString();
  return `/api/elein/bandit/triggers/radar${qs ? `?${qs}` : ''}`;
}

/**
 * Robust extractor for Bandit Trigger Radar events handling .events, .triggers, or .data payloads.
 */
export function extractBanditRadarEvents(response: any): any[] {
  if (!response) return [];
  if (Array.isArray(response.events)) return response.events;
  if (Array.isArray(response.triggers)) return response.triggers;
  if (Array.isArray(response.data)) return response.data;
  return [];
}

/**
 * Transforms raw live experiment arms from backend into UI variation objects.
 */
export function hydrateBanditExperimentArms(experimentsData: any): any[] {
  const liveArms = experimentsData?.data?.all_arms;
  if (!Array.isArray(liveArms)) return [];
  return liveArms.map((a: any) => ({
    id: a.id,
    name: a.name || a.theme || "Variant",
    arm_type: a.arm_type || "full_message",
    template_text: a.template_text || "",
    impressions: a.impressions ?? 0,
    positive_replies: a.positive_replies ?? 0,
    objections: a.objections ?? 0,
    unsubscribes: a.unsubscribes ?? 0,
    expected_cvr: a.conversion_rate ?? a.expected_cvr ?? 0.35,
    win_probability: a.win_probability ?? 0.2,
    status: a.status || "active",
    is_winner: !!a.is_winner,
    traffic_allocation: a.win_probability ? `${Math.round(a.win_probability * 100)}%` : "20%"
  }));
}
