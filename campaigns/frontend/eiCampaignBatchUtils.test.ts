import { describe, expect, it } from 'bun:test';
import {
  stripHtmlError,
  extractErrorMessage,
  partitionBatchTargets,
  executeBatchCampaignOperation,
  applyOptimisticBatchStatus,
  reconcileSettledBatchCache,
  formatBatchToastFeedback,
  formatActiveDeleteAlert,
  type BatchCampaignTarget,
  type BatchExecutionSummary,
} from './eiCampaignBatchUtils';

describe('Campaign Batch Operations Paranoia Architecture (Flaw I-02)', () => {
  // ─── Layer 0: Foundational Partitioning & Execution ─────────────────────────
  describe('Layer 0: Foundational Partitioning & Execution Mechanics', () => {
    const mockCampaigns: BatchCampaignTarget[] = [
      { id: 'c-1', name: 'Campaign 1', status: 'ACTIVE', leadsTotal: 50, senders: ['s1'] },
      { id: 'c-2', name: 'Campaign 2', status: 'PAUSED', leadsTotal: 20, senders: ['s1'] },
      { id: 'c-3', name: 'Campaign 3', status: 'DRAFT', leadsTotal: 0, senders: ['s1'] },
      { id: 'c-4', name: 'Campaign 4', status: 'ACTIVE', leadsTotal: 0, senders: ['s1'] },
      { id: 'c-5', name: 'Campaign 5', status: 'PAUSED', leadsTotal: 10, senders: [] }, // 0 senders
    ];

    it('partitions targets for batch pause correctly', () => {
      const result = partitionBatchTargets(mockCampaigns, 'pause');
      expect(result.validTargets.map((c) => c.id)).toEqual(['c-1', 'c-4']);
      expect(result.skippedTargets.length).toBe(3);
      expect(result.skippedTargets[0].reason).toContain('paused');
    });

    it('partitions targets for batch resume with sender preflight check', () => {
      const result = partitionBatchTargets(mockCampaigns, 'resume', {
        maxActiveCampaigns: 10,
        currentActiveCount: 2,
      });
      // c-2 and c-3 have senders > 0 and are not active
      expect(result.validTargets.map((c) => c.id)).toEqual(['c-2', 'c-3']);
      // c-5 is skipped because senders === 0
      const c5Skipped = result.skippedTargets.find((s) => s.target.id === 'c-5');
      expect(c5Skipped?.reason).toBe('0 senders assigned');
      // c-1 and c-4 skipped because already active
      expect(result.skippedTargets.filter((s) => s.reason === 'Already active').length).toBe(2);
    });

    it('detects quota limit breaches during batch resume preflight', () => {
      const result = partitionBatchTargets(mockCampaigns, 'resume', {
        maxActiveCampaigns: 3,
        currentActiveCount: 2,
      });
      // 2 valid candidates (c-2, c-3), but 2 active + 2 requested = 4 > 3
      expect(result.quotaExceeded).toBe(true);
      expect(result.quotaDetails?.requestedCount).toBe(2);
      expect(result.quotaDetails?.maxAllowed).toBe(3);
    });

    it('partitions targets for batch delete isolating active campaigns with leads', () => {
      const result = partitionBatchTargets(mockCampaigns, 'delete');
      // c-1 is ACTIVE with 50 leads -> activeWithLeads
      expect(result.activeWithLeads.map((c) => c.id)).toEqual(['c-1']);
      // c-2, c-3, c-5 are paused/draft, c-4 is active but has 0 leads -> valid targets
      expect(result.validTargets.map((c) => c.id)).toEqual(['c-2', 'c-3', 'c-4', 'c-5']);
    });

    it('executes batch operation and settles succeeded vs failed accurately', async () => {
      const targets = [
        { id: 'c-1', name: 'Alpha', status: 'ACTIVE' },
        { id: 'c-2', name: 'Beta', status: 'ACTIVE' },
        { id: 'c-3', name: 'Gamma', status: 'ACTIVE' },
      ];

      const apiCaller = async (id: string) => {
        if (id === 'c-2') {
          return { success: false, error: 'Failed to pause in DB' };
        }
        return { success: true };
      };

      const summary = await executeBatchCampaignOperation({
        targets,
        action: 'pause',
        apiCaller,
        allSelectedIds: ['c-1', 'c-2', 'c-3', 'c-other'],
      });

      expect(summary.totalRequested).toBe(3);
      expect(summary.succeeded.map((s) => s.id)).toEqual(['c-1', 'c-3']);
      expect(summary.failed.map((f) => f.id)).toEqual(['c-2']);
      expect(summary.failed[0].error).toBe('Failed to pause in DB');

      // Crucial: c-1 and c-3 were succeeded so they are deselected; c-2 failed so it remains selected!
      expect(summary.remainingSelectedIds).toEqual(['c-2', 'c-other']);
    });
  });

  // ─── Layer 1: Environmental Failure Analysis ─────────────────────────────────
  describe('Layer 1: Environmental Failure Analysis & Resilience', () => {
    it('strips raw HTML error pages from 502 / gateway errors', () => {
      const html502 = '<html><head><title>502 Bad Gateway</title></head><body><center>nginx 502 Bad Gateway</center></body></html>';
      expect(stripHtmlError(html502)).toBe('502 Bad Gateway nginx 502 Bad Gateway');
    });

    it('extracts clear error messages across network drops, timeouts, and JSON details', () => {
      expect(extractErrorMessage(new Error('Failed to fetch'))).toBe(
        'Network unreachable (server connection failed)'
      );
      expect(extractErrorMessage({ name: 'AbortError' })).toBe('Request timed out');
      expect(extractErrorMessage({ detail: 'Campaign lease currently locked' })).toBe(
        'Campaign lease currently locked'
      );
      expect(extractErrorMessage('Direct error string')).toBe('Direct error string');
      expect(extractErrorMessage(null, 'Fallback')).toBe('Fallback');
    });

    it('handles per-request timeout aborting without freezing the batch', async () => {
      const targets = [
        { id: 'fast', name: 'Fast Camp', status: 'ACTIVE' },
        { id: 'slow', name: 'Slow Camp', status: 'ACTIVE' },
      ];

      const apiCaller = async (id: string, signal: AbortSignal) => {
        if (id === 'slow') {
          return new Promise<{ success: boolean }>((_, reject) => {
            signal.addEventListener('abort', () => reject(new Error('Request timed out')));
          });
        }
        return { success: true };
      };

      const summary = await executeBatchCampaignOperation({
        targets,
        action: 'pause',
        apiCaller,
        allSelectedIds: ['fast', 'slow'],
        timeoutMs: 50, // Fast timeout for unit test
      });

      expect(summary.succeeded.map((s) => s.id)).toEqual(['fast']);
      expect(summary.failed.map((f) => f.id)).toEqual(['slow']);
      expect(summary.failed[0].error).toContain('timed out');
      expect(summary.remainingSelectedIds).toEqual(['slow']);
    });

    it('applies optimistic batch updates cleanly to SWR cache without mutating unrelated campaigns', () => {
      const initialCache = {
        recent_campaigns: [
          { id: 'c-1', name: 'One', status: 'ACTIVE' },
          { id: 'c-2', name: 'Two', status: 'ACTIVE' },
          { id: 'c-3', name: 'Three', status: 'ACTIVE' },
        ],
        campaigns: [
          { id: 'c-1', name: 'One', status: 'ACTIVE' },
          { id: 'c-2', name: 'Two', status: 'ACTIVE' },
          { id: 'c-3', name: 'Three', status: 'ACTIVE' },
        ],
      };

      const optimistic = applyOptimisticBatchStatus(initialCache, ['c-1', 'c-3'], 'PAUSED');
      expect(optimistic.campaigns.find((c: any) => c.id === 'c-1').status).toBe('PAUSED');
      expect(optimistic.campaigns.find((c: any) => c.id === 'c-2').status).toBe('ACTIVE');
      expect(optimistic.campaigns.find((c: any) => c.id === 'c-3').status).toBe('PAUSED');
    });

    it('reconciles settled cache on partial failure: only updates confirmed succeeded IDs', () => {
      const initialCache = {
        campaigns: [
          { id: 'c-1', name: 'One', status: 'ACTIVE' },
          { id: 'c-2', name: 'Two', status: 'ACTIVE' },
          { id: 'c-3', name: 'Three', status: 'ACTIVE' },
        ],
      };

      // Only c-1 succeeded, c-2 and c-3 failed
      const settled = reconcileSettledBatchCache(initialCache, ['c-1'], 'pause');
      expect(settled.campaigns.find((c: any) => c.id === 'c-1').status).toBe('PAUSED');
      expect(settled.campaigns.find((c: any) => c.id === 'c-2').status).toBe('ACTIVE');
      expect(settled.campaigns.find((c: any) => c.id === 'c-3').status).toBe('ACTIVE');
    });

    it('reconciles settled cache for deletion: removes only confirmed deleted IDs', () => {
      const initialCache = {
        campaigns: [
          { id: 'c-1', name: 'One' },
          { id: 'c-2', name: 'Two' },
          { id: 'c-3', name: 'Three' },
        ],
      };

      // c-1 and c-3 deleted; c-2 delete failed
      const settled = reconcileSettledBatchCache(initialCache, ['c-1', 'c-3'], 'delete');
      expect(settled.campaigns.map((c: any) => c.id)).toEqual(['c-2']);
    });

    it('safely handles null, undefined, or empty caches without throwing', () => {
      expect(applyOptimisticBatchStatus(null, ['c-1'], 'PAUSED')).toBeNull();
      expect(reconcileSettledBatchCache(undefined, ['c-1'], 'delete')).toBeUndefined();
    });
  });

  // ─── Layer 2: Human Paranoia & User Error Prevention ─────────────────────────
  describe('Layer 2: Human Paranoia & Truthful Actionable Feedback', () => {
    it('generates 100% success feedback message cleanly', () => {
      const summary: BatchExecutionSummary = {
        action: 'pause',
        totalRequested: 3,
        succeeded: [
          { id: '1', name: 'One', success: true },
          { id: '2', name: 'Two', success: true },
          { id: '3', name: 'Three', success: true },
        ],
        failed: [],
        remainingSelectedIds: [],
      };

      const feedback = formatBatchToastFeedback(summary);
      expect(feedback.type).toBe('success');
      expect(feedback.message).toBe('Paused 3 campaigns.');
    });

    it('generates 100% failure feedback detailing campaign names and specific reasons', () => {
      const summary: BatchExecutionSummary = {
        action: 'resume',
        totalRequested: 2,
        succeeded: [],
        failed: [
          { id: '1', name: 'North America Enterprise', success: false, error: 'Rate limit reached' },
          { id: '2', name: 'EMEA Series B', success: false, error: 'Server timeout' },
        ],
        remainingSelectedIds: ['1', '2'],
      };

      const feedback = formatBatchToastFeedback(summary);
      expect(feedback.type).toBe('error');
      expect(feedback.message).toContain('Failed to activate 2 campaigns:');
      expect(feedback.message).toContain('"North America Enterprise" (Rate limit reached)');
      expect(feedback.message).toContain('"EMEA Series B" (Server timeout)');
    });

    it('generates partial success feedback explaining what succeeded and what failed', () => {
      const summary: BatchExecutionSummary = {
        action: 'pause',
        totalRequested: 3,
        succeeded: [
          { id: '1', name: 'Campaign 1', success: true },
          { id: '2', name: 'Campaign 2', success: true },
        ],
        failed: [{ id: '3', name: 'Campaign 3', success: false, error: 'Distributed lock timeout' }],
        remainingSelectedIds: ['3'],
      };

      const feedback = formatBatchToastFeedback(summary);
      expect(feedback.type).toBe('warning');
      expect(feedback.message).toContain('Paused 2 campaigns. 1 failed:');
      expect(feedback.message).toContain('"Campaign 3" (Distributed lock timeout)');
      expect(feedback.message).toContain('Failed campaigns remain selected.');
    });

    it('formats prominent active-with-leads delete alert with exact names and lead counts', () => {
      const activeTargets: BatchCampaignTarget[] = [
        { id: 'a-1', name: 'Inbound Inquiries', status: 'ACTIVE', leadsTotal: 340 },
        { id: 'a-2', name: 'VIP Outreach', status: 'ACTIVE', leadsTotal: 12 },
      ];

      const alert = formatActiveDeleteAlert(activeTargets);
      expect(alert).toContain('2 active campaigns');
      expect(alert).toContain('"Inbound Inquiries" (340 leads)');
      expect(alert).toContain('"VIP Outreach" (12 leads)');
      expect(alert).toContain('cannot be deleted while live outreach is running');
    });

    it('returns null for active delete alert when no active campaigns with leads exist', () => {
      expect(formatActiveDeleteAlert([])).toBeNull();
      expect(formatActiveDeleteAlert([{ id: 'd', name: 'Draft', status: 'DRAFT' }])).toBeNull();
    });
  });
});
