/**
 * Sovereign Paranoia Framework - Batch Campaign Operations Subsystem (Flaw I-02)
 *
 * Layer 0: Foundational Layer
 *   - Typed partition, execution, and settlement for batch campaign actions (pause, resume, delete).
 *   - Concurrency-safe Promise.allSettled execution with per-item timeout.
 *
 * Layer 1: Environmental Failure Analysis
 *   - Network timeout & gateway error isolation (AbortController per request).
 *   - Extraction of server error details (HTTP status, JSON detail, HTML gateway strip).
 *   - Atomic, non-corrupting SWR cache reconciliation (only mutate definitively succeeded IDs).
 *   - Partial failure isolation: Succeeded IDs unselected, failed IDs remain selected for operator retry.
 *
 * Layer 2: Human Paranoia (Human Error Prevention)
 *   - Preflight inspection for zero-sender campaigns & active campaigns with live enrolled leads.
 *   - Clear, non-generic feedback toasts detailing exact campaign names and failure causes.
 *   - Deletion safety validation to prevent accidental mass deletion of live in-flight outreach.
 */

export type BatchActionType = 'pause' | 'resume' | 'delete';

export interface BatchCampaignTarget {
  id: string;
  name: string;
  status: string;
  leadsTotal?: number;
  senders?: any[];
}

export interface BatchActionResult {
  id: string;
  name: string;
  success: boolean;
  error?: string;
  status?: string;
}

export interface BatchPartitionResult {
  validTargets: BatchCampaignTarget[];
  skippedTargets: Array<{ target: BatchCampaignTarget; reason: string }>;
  activeWithLeads: BatchCampaignTarget[];
  quotaExceeded: boolean;
  quotaDetails?: {
    activeCount: number;
    maxAllowed: number;
    requestedCount: number;
  };
}

export interface BatchExecutionSummary {
  action: BatchActionType;
  totalRequested: number;
  succeeded: BatchActionResult[];
  failed: BatchActionResult[];
  remainingSelectedIds: string[];
}

export interface ToastFeedback {
  type: 'success' | 'warning' | 'error' | 'info';
  message: string;
}

// ─── Layer 1: Error Normalization & Message Extraction ───────────────────────

/**
 * Strips HTML tags from server gateway error responses (e.g. Cloudflare / Nginx 502).
 */
export function stripHtmlError(html: string): string {
  if (!html || typeof html !== 'string') return '';
  return html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Robust error message extractor that unwraps JSON detail, statusText, or network drop.
 */
export function extractErrorMessage(error: any, fallbackMessage: string = 'Operation failed'): string {
  if (!error) return fallbackMessage;

  if (typeof error === 'string') {
    const stripped = stripHtmlError(error);
    return stripped.length > 0 ? stripped.slice(0, 180) : fallbackMessage;
  }

  // Handle AbortController / Timeout
  if (error.name === 'AbortError' || error.message?.includes('aborted') || error.message?.includes('timeout')) {
    return 'Request timed out';
  }

  // Handle Network Connection Drops
  if (error.message === 'Failed to fetch' || error.message?.includes('NetworkError')) {
    return 'Network unreachable (server connection failed)';
  }

  // Handle FastAPI JSON response `{ detail: string }` or gateway `{ error: { message: string } }`
  if (error.detail && typeof error.detail === 'string') {
    return stripHtmlError(error.detail).slice(0, 180);
  }
  if (error.error?.message && typeof error.error.message === 'string') {
    return stripHtmlError(error.error.message).slice(0, 180);
  }

  // Handle Standard Error object
  if (error.message && typeof error.message === 'string') {
    return stripHtmlError(error.message).slice(0, 180);
  }

  return fallbackMessage;
}

// ─── Layer 0: Partitioning & Candidate Validation ────────────────────────────

/**
 * Partitions selected campaigns into valid action targets, skipped targets, and active-with-leads.
 */
export function partitionBatchTargets(
  targets: BatchCampaignTarget[],
  action: BatchActionType,
  options?: {
    maxActiveCampaigns?: number;
    currentActiveCount?: number;
  }
): BatchPartitionResult {
  const validTargets: BatchCampaignTarget[] = [];
  const skippedTargets: Array<{ target: BatchCampaignTarget; reason: string }> = [];
  const activeWithLeads: BatchCampaignTarget[] = [];

  const maxActive = options?.maxActiveCampaigns ?? Infinity;
  const currentActive = options?.currentActiveCount ?? 0;

  for (const target of targets) {
    const rawStatus = (target.status || 'DRAFT').toUpperCase().trim();
    const leadsCount = Number(target.leadsTotal) || 0;
    const sendersCount = Array.isArray(target.senders)
      ? target.senders.length
      : Number((target as any).senders_count) || 0;

    if (action === 'pause') {
      if (rawStatus === 'ACTIVE') {
        validTargets.push(target);
      } else {
        skippedTargets.push({
          target,
          reason: `Already ${rawStatus.toLowerCase()}`,
        });
      }
    } else if (action === 'resume') {
      if (rawStatus === 'ACTIVE') {
        skippedTargets.push({
          target,
          reason: 'Already active',
        });
      } else if (rawStatus === 'COMPLETED') {
        skippedTargets.push({
          target,
          reason: 'Already completed',
        });
      } else if (sendersCount === 0) {
        // Preflight safety gate: Cannot launch campaigns without senders
        skippedTargets.push({
          target,
          reason: '0 senders assigned',
        });
      } else {
        validTargets.push(target);
      }
    } else if (action === 'delete') {
      // Backend forbids deleting ACTIVE campaigns with live enrolled leads
      if (rawStatus === 'ACTIVE' && leadsCount > 0) {
        activeWithLeads.push(target);
      } else {
        validTargets.push(target);
      }
    }
  }

  // Quota verification for resume action
  let quotaExceeded = false;
  let quotaDetails: BatchPartitionResult['quotaDetails'];

  if (action === 'resume') {
    if (currentActive + validTargets.length > maxActive) {
      quotaExceeded = true;
      quotaDetails = {
        activeCount: currentActive,
        maxAllowed: maxActive,
        requestedCount: validTargets.length,
      };
    }
  }

  return {
    validTargets,
    skippedTargets,
    activeWithLeads,
    quotaExceeded,
    quotaDetails,
  };
}

// ─── Layer 0 & 1: Resilient Execution Engine ─────────────────────────────────

/**
 * Executes a batch operation across an array of targets using Promise.allSettled with timeout defense.
 */
export async function executeBatchCampaignOperation(params: {
  targets: BatchCampaignTarget[];
  action: BatchActionType;
  apiCaller: (id: string, signal: AbortSignal) => Promise<{ success: boolean; error?: string; status?: string }>;
  allSelectedIds: string[];
  timeoutMs?: number;
  concurrencyLimit?: number;
}): Promise<BatchExecutionSummary> {
  const { targets, action, apiCaller, allSelectedIds, timeoutMs = 15000, concurrencyLimit = 5 } = params;

  if (!targets || targets.length === 0) {
    return {
      action,
      totalRequested: 0,
      succeeded: [],
      failed: [],
      remainingSelectedIds: Array.from(allSelectedIds),
    };
  }

  const orderedResults: PromiseSettledResult<BatchActionResult>[] = new Array(targets.length);
  let nextIdx = 0;
  const workerCount = Math.min(Math.max(1, concurrencyLimit), targets.length);

  const runWorker = async () => {
    while (nextIdx < targets.length) {
      const idx = nextIdx++;
      const target = targets[idx];
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const res = await apiCaller(target.id, controller.signal);
        clearTimeout(timer);

        if (!res.success) {
          throw new Error(res.error || 'Operation failed');
        }

        orderedResults[idx] = {
          status: 'fulfilled',
          value: {
            id: target.id,
            name: target.name || 'Untitled Campaign',
            success: true,
            status: res.status,
          },
        };
      } catch (err: any) {
        clearTimeout(timer);
        const parsedError = extractErrorMessage(err, 'Operation failed');
        orderedResults[idx] = {
          status: 'fulfilled',
          value: {
            id: target.id,
            name: target.name || 'Untitled Campaign',
            success: false,
            error: parsedError,
          },
        };
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  const results = orderedResults;

  const succeeded: BatchActionResult[] = [];
  const failed: BatchActionResult[] = [];

  for (const r of results) {
    if (r.status === 'fulfilled') {
      if (r.value.success) {
        succeeded.push(r.value);
      } else {
        failed.push(r.value);
      }
    } else {
      failed.push({
        id: 'unknown',
        name: 'Unknown Campaign',
        success: false,
        error: extractErrorMessage(r.reason, 'Unexpected failure'),
      });
    }
  }

  // Derive remaining selected IDs: only succeeded items are deselected!
  const succeededIdSet = new Set(succeeded.map((s) => s.id));
  const remainingSelectedIds = allSelectedIds.filter((id) => !succeededIdSet.has(id));

  return {
    action,
    totalRequested: targets.length,
    succeeded,
    failed,
    remainingSelectedIds,
  };
}

// ─── Layer 1: Cache Mutation & Synchronization ──────────────────────────────

/**
 * Pure function to apply optimistic status updates to target IDs in SWR cache.
 */
export function applyOptimisticBatchStatus(
  currentCache: any,
  targetIds: string[],
  targetStatus: string
): any {
  if (!currentCache || typeof currentCache !== 'object') return currentCache;

  const targetSet = new Set(targetIds);
  const updateList = (list: any) =>
    Array.isArray(list)
      ? list.map((c) => (c && targetSet.has(c.id) ? { ...c, status: targetStatus } : c))
      : list;

  return {
    ...currentCache,
    recent_campaigns: updateList(currentCache.recent_campaigns),
    campaigns: updateList(currentCache.campaigns),
  };
}

/**
 * Pure function to reconcile SWR cache after batch operation settles:
 * - For pause/resume: Only succeeded IDs are updated to targetStatus.
 * - For delete: Succeeded IDs are filtered out of lists entirely.
 * - Preserves all other campaigns exactly as they were.
 */
export function reconcileSettledBatchCache(
  currentCache: any,
  succeededIds: string[],
  action: BatchActionType,
  rollbackStatuses?: Record<string, string>
): any {
  if (!currentCache || typeof currentCache !== 'object') return currentCache;

  const succeededSet = new Set(succeededIds || []);
  const hasRollback = Boolean(rollbackStatuses && Object.keys(rollbackStatuses).length > 0);
  if (succeededSet.size === 0 && !hasRollback) return currentCache;

  if (action === 'delete') {
    if (succeededSet.size === 0) return currentCache;
    const filterList = (list: any) =>
      Array.isArray(list) ? list.filter((c) => !c || !succeededSet.has(c.id)) : list;

    return {
      ...currentCache,
      recent_campaigns: filterList(currentCache.recent_campaigns),
      campaigns: filterList(currentCache.campaigns),
    };
  }

  const targetStatus = action === 'pause' ? 'PAUSED' : 'ACTIVE';
  const updateList = (list: any) =>
    Array.isArray(list)
      ? list.map((c) => {
          if (!c) return c;
          if (succeededSet.has(c.id)) {
            return { ...c, status: targetStatus };
          }
          if (rollbackStatuses && c.id in rollbackStatuses) {
            return { ...c, status: rollbackStatuses[c.id] };
          }
          return c;
        })
      : list;

  return {
    ...currentCache,
    recent_campaigns: updateList(currentCache.recent_campaigns),
    campaigns: updateList(currentCache.campaigns),
  };
}

// ─── Layer 2: Human Paranoia & Actionable Feedback ───────────────────────────

/**
 * Formats truthful, specific toast feedback summarizing the batch outcome.
 */
export function formatBatchToastFeedback(summary: BatchExecutionSummary): ToastFeedback {
  const { action, succeeded, failed } = summary;
  const succCount = succeeded.length;
  const failCount = failed.length;

  const actionVerbPast =
    action === 'pause' ? 'Paused' : action === 'resume' ? 'Activated' : 'Deleted';
  const actionVerbPresent =
    action === 'pause' ? 'pause' : action === 'resume' ? 'activate' : 'delete';

  // 100% Success
  if (failCount === 0 && succCount > 0) {
    return {
      type: 'success',
      message: `${actionVerbPast} ${succCount} campaign${succCount === 1 ? '' : 's'}.`,
    };
  }

  // 100% Failure
  if (succCount === 0 && failCount > 0) {
    const errorDetails = failed
      .slice(0, 3)
      .map((f) => `"${f.name}" (${f.error || 'Failed'})`)
      .join(', ');
    const moreSuffix = failCount > 3 ? ` and ${failCount - 3} more` : '';

    return {
      type: 'error',
      message: `Failed to ${actionVerbPresent} ${failCount} campaign${
        failCount === 1 ? '' : 's'
      }: ${errorDetails}${moreSuffix}.`,
    };
  }

  // Partial Success / Partial Failure
  if (succCount > 0 && failCount > 0) {
    const errorDetails = failed
      .slice(0, 2)
      .map((f) => `"${f.name}" (${f.error || 'Failed'})`)
      .join(', ');
    const moreSuffix = failCount > 2 ? ` (+${failCount - 2} more)` : '';

    return {
      type: 'warning',
      message: `${actionVerbPast} ${succCount} campaign${
        succCount === 1 ? '' : 's'
      }. ${failCount} failed: ${errorDetails}${moreSuffix}. Failed campaigns remain selected.`,
    };
  }

  // Zero targets attempted
  return {
    type: 'info',
    message: 'No eligible campaigns selected for this action.',
  };
}

/**
 * Formats a prominent alert message if active campaigns with leads are queued for deletion.
 * Paranoia Layer 2: Even if passed raw unpartitioned targets, filters down to active with leads > 0.
 */
export function formatActiveDeleteAlert(targets: BatchCampaignTarget[]): string | null {
  if (!targets || targets.length === 0) return null;

  const activeWithLeads = targets.filter(
    (c) => (c.status || '').toUpperCase().trim() === 'ACTIVE' && (Number(c.leadsTotal) || 0) > 0
  );

  if (activeWithLeads.length === 0) return null;

  const count = activeWithLeads.length;
  const names = activeWithLeads
    .slice(0, 3)
    .map((c) => `"${c.name}" (${c.leadsTotal || 0} leads)`)
    .join(', ');
  const more = count > 3 ? ` and ${count - 3} others` : '';

  return `${count} active campaign${
    count === 1 ? '' : 's'
  } (${names}${more}) cannot be deleted while live outreach is running. Please pause ${
    count === 1 ? 'it' : 'them'
  } before deleting, or they will be skipped.`;
}
