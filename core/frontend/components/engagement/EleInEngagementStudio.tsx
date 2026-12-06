import React, { useState, useMemo, useEffect } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import useSWR from 'swr';
import {
  Sparkles, MessageSquare, Clock, ShieldCheck,
  Send, RefreshCw, Copy, Calendar, ArrowRight,
  AlertTriangle, Filter, CheckCircle2,
  ExternalLink, Flame, Mail, Radio, Compass,
  Lock, Trash2, Download, ChevronLeft, Pencil, X
} from 'lucide-react';
import { toast } from 'sonner';
import { fetcher, fetchWithAuth, getActiveWorkspaceId } from '@/lib/apiClient';
import { isPaidWorkspaceTier, normalizeWorkspaceTier } from '@/lib/tierUtils';
import { usePaywall } from '@/contexts/PaywallContext';
import { ElesiumLogo } from '@/components/ElesiumLogo';
import { ConfirmModal } from '@/components/ConfirmModal';
import { CustomSelect } from '@/components/ui/select';
import { buildSafeCsv } from '@/lib/csvSanitize';

const HOOK_FRAMEWORKS = [
  {
    id: 'CONTRARIAN_TRUTH',
    name: 'Contrarian Truth',
    tag: 'High Engagement',
    badgeClass: 'bg-red-500/10 text-red-700 dark:text-red-400 border-red-500/20',
    description: 'Challenge an accepted B2B industry dogma with real data or counter-intuitive findings.',
    example: "Unpopular opinion: Cold email isn't dead, but 90% of SDR sequences deserve to bounce...",
  },
  {
    id: 'CASE_STUDY_METRIC',
    name: 'Case Study Metric Breakdown',
    tag: 'Case Proof',
    badgeClass: 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/20',
    description: 'Highlight a painful operational bottleneck, the turning point, and the resulting revenue transformation.',
    example: 'How a 3-person sales pod generated $280k pipeline in 45 days (without cold calling)...',
  },
  {
    id: 'UNPOPULAR_OPINION',
    name: 'Unpopular Industry Opinion',
    tag: 'Debate Driver',
    badgeClass: 'bg-blue-500/10 text-blue-700 dark:text-blue-400 border-blue-500/20',
    description: 'Bold, polarizing perspective that drives comments, conversation, and network shares.',
    example: "Buying static contact lists for outbound is wasting 15+ hours a week of your SDRs' time...",
  },
  {
    id: 'MISTAKE_AUDIT',
    name: 'The 3 Subtle Mistakes',
    tag: 'Actionable',
    badgeClass: 'bg-cyan-500/10 text-cyan-700 dark:text-cyan-400 border-cyan-500/20',
    description: "Diagnose silent conversion killers prospects didn't realize they had in their outbound pipeline.",
    example: "The 3 subtle mistakes killing your team's conversion before prospects even open your message:",
  },
  {
    id: 'FRAMEWORK_TEARDOWN',
    name: 'Step-by-Step Playbook',
    tag: 'Save Worthy',
    badgeClass: 'bg-amber-500/10 text-amber-700 dark:text-amber-400 border-amber-500/20',
    description: 'Clear, sequential SOP that prospects can screenshot, save, and implement immediately.',
    example: 'The exact 3-layer architecture modern revenue teams use to turn cold prospects into confirmed meetings:',
  },
  {
    id: 'BEHIND_THE_CURTAIN',
    name: 'Behind the Curtain Experiment',
    tag: 'Empirical Proof',
    badgeClass: 'bg-teal-500/10 text-teal-700 dark:text-teal-400 border-teal-500/20',
    description: 'Firsthand laboratory experiment comparing two outbound methods across real touches.',
    example: 'We tested 1,000 cold outreach invites with standard cloud scrapers vs residential IP jitter...',
  },
];

function formatLocalDateTimeMin(): string {
  const now = new Date();
  const offsetMs = now.getTimezoneOffset() * 60_000;
  return new Date(now.getTime() - offsetMs).toISOString().slice(0, 16);
}

function toIsoDateTime(localDateTimeStr: string): string | undefined {
  if (!localDateTimeStr) return undefined;
  const parsed = new Date(localDateTimeStr);
  if (Number.isNaN(parsed.getTime())) return undefined;
  return parsed.toISOString();
}

function safeExternalUrl(rawUrl?: string | null): string | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : null;
}

function sanitizeProfileUrl(url: string): string {
  let clean = url.trim();
  const lower = clean.toLowerCase();
  if (lower.startsWith('javascript:') || lower.startsWith('data:') || lower.startsWith('vbscript:')) {
    return '';
  }
  if (clean && !clean.startsWith('http://') && !clean.startsWith('https://')) {
    if (clean.includes('.') || clean.includes('/')) {
      clean = `https://${clean}`;
    } else {
      clean = `https://www.linkedin.com/in/${clean}`;
    }
  }
  return clean;
}

export function EleInEngagementStudio() {
  const { openPaywall } = usePaywall();
  const activeWorkspaceId = getActiveWorkspaceId();

  const [isNavOpen, setIsNavOpen] = useState(true);
  const [activeTab, setActiveTab] = useState<'content' | 'prewarm' | 'omnichannel'>('content');

  // Billing / Tier status
  const {
    data: billingData,
    error: billingError,
    mutate: mutateBilling,
  } = useSWR<{ tier?: string }>(
    activeWorkspaceId ? ['/api/elein/workspaces/billing', activeWorkspaceId] : '/api/elein/workspaces/billing',
    (k: any) => fetcher(Array.isArray(k) ? k[0] : k),
    { revalidateOnFocus: false, shouldRetryOnError: false }
  );
  const isBillingResolved = Boolean(billingData);
  const normalizedTier = normalizeWorkspaceTier(billingData?.tier);
  const isPro = isBillingResolved && isPaidWorkspaceTier(billingData?.tier);

  const planBadgeLabel = !isBillingResolved
    ? 'Checking Plan'
    : normalizedTier === 'ENTERPRISE'
    ? 'Enterprise'
    : normalizedTier === 'AGENCY'
    ? 'Agency'
    : isPro
    ? 'Growth Pro'
    : 'Free Preview';

  // Workspace Accounts & Lead Lists
  const {
    data: accountsData,
    error: accountsError,
    mutate: mutateAccounts,
  } = useSWR<any[]>(
    activeWorkspaceId ? ['/api/elein/accounts', activeWorkspaceId] : '/api/elein/accounts',
    (k: any) => fetcher(Array.isArray(k) ? k[0] : k),
    { revalidateOnFocus: false, shouldRetryOnError: false }
  );
  const accounts = Array.isArray(accountsData) ? accountsData : [];

  const { data: leadListsData } = useSWR<any>(
    activeWorkspaceId ? `/api/elein/leads/lists?workspace_id=${encodeURIComponent(activeWorkspaceId)}` : null,
    fetcher,
    { revalidateOnFocus: false, shouldRetryOnError: false }
  );
  const leadLists = Array.isArray(leadListsData) ? leadListsData : (Array.isArray(leadListsData?.lists) ? leadListsData.lists : []);
  const [selectedLeadListId, setSelectedLeadListId] = useState<string>('');

  const { data: listLeadsData } = useSWR<any>(
    selectedLeadListId ? `/api/elein/leads/lists/${selectedLeadListId}/leads` : null,
    fetcher,
    { revalidateOnFocus: false, shouldRetryOnError: false }
  );
  const workspaceLeads = Array.isArray(listLeadsData?.leads) ? listLeadsData.leads : [];

  // Scheduled Posts Queue
  const {
    data: postsData,
    error: postsError,
    isLoading: postsLoading,
    mutate: mutatePosts,
  } = useSWR<any>(
    isPro ? ['/api/elein/content/posts', activeWorkspaceId] : null,
    (k: any) => fetcher(Array.isArray(k) ? k[0] : k),
    { revalidateOnFocus: false, shouldRetryOnError: false }
  );
  const scheduledPosts = Array.isArray(postsData?.posts) ? postsData.posts : [];

  // Pre-Warm Queue
  const {
    data: prewarmQueueData,
    error: prewarmError,
    isLoading: prewarmLoading,
    mutate: mutatePrewarmQueue,
  } = useSWR<any>(
    isPro ? ['/api/elein/prewarm/queue', activeWorkspaceId] : null,
    (k: any) => fetcher(Array.isArray(k) ? k[0] : k),
    { revalidateOnFocus: false, shouldRetryOnError: false }
  );
  const prewarmEvents = Array.isArray(prewarmQueueData?.events) ? prewarmQueueData.events : [];

  // Persistent Omnichannel Cascade Logs
  const {
    data: omnichannelLogsData,
    error: omnichannelLogsError,
    mutate: mutateOmnichannelLogs,
  } = useSWR<any>(
    isPro ? ['/api/elein/omnichannel/logs', activeWorkspaceId] : null,
    (k: any) => fetcher(Array.isArray(k) ? k[0] : k),
    { revalidateOnFocus: false, shouldRetryOnError: false }
  );

  // ── Tab 1: Thought Leadership State ──
  const [selectedFramework, setSelectedFramework] = useState(HOOK_FRAMEWORKS[0].id);
  const [postTopic, setPostTopic] = useState('SDR Burnout & Deliverability Drops');
  const [targetAudience, setTargetAudience] = useState('Revenue Leaders & CROs');
  const [keyTakeaway, setKeyTakeaway] = useState('Outbound pipelines need residential jitter, not brute volume.');
  const [generatedPost, setGeneratedPost] = useState<string>('');
  const [isGeneratingPost, setIsGeneratingPost] = useState(false);
  const [scheduledDate, setScheduledDate] = useState<string>('');
  const [selectedAccountId, setSelectedAccountId] = useState<string>('');
  const [isScheduling, setIsScheduling] = useState(false);
  const [deletingPostId, setDeletingPostId] = useState<string | null>(null);
  const [confirmDeletePostId, setConfirmDeletePostId] = useState<string | null>(null);
  const [editingPost, setEditingPost] = useState<any | null>(null);
  const [editPostBody, setEditPostBody] = useState('');
  const [editPostScheduledAt, setEditPostScheduledAt] = useState('');
  const [isSavingPostEdit, setIsSavingPostEdit] = useState(false);

  // ── Tab 2: Social Pre-Warm State ──
  const [prospectPostText, setProspectPostText] = useState('');
  const [isAnalyzingPost, setIsAnalyzingPost] = useState(false);
  const [postAnalysis, setPostAnalysis] = useState<any>(null);
  const [selectedCommentTone, setSelectedCommentTone] = useState<'insightful_query' | 'benchmark_data' | 'contrarian_value_add'>('insightful_query');
  const [generatedComment, setGeneratedComment] = useState<string>('');
  const [isGeneratingComment, setIsGeneratingComment] = useState(false);
  const [selectedLeadId, setSelectedLeadId] = useState<string>('');
  const [prewarmLeadUrl, setPrewarmLeadUrl] = useState('');
  const [prewarmLeadName, setPrewarmLeadName] = useState('');
  const [touchCount, setTouchCount] = useState<2 | 3>(3);
  const [isSchedulingPrewarm, setIsSchedulingPrewarm] = useState(false);
  const [prewarmLeadIdInput, setPrewarmLeadIdInput] = useState('');
  const [prewarmStatusResult, setPrewarmStatusResult] = useState<any>(null);
  const [isCheckingPrewarmStatus, setIsCheckingPrewarmStatus] = useState(false);
  const [confirmCancelPrewarmId, setConfirmCancelPrewarmId] = useState<string | null>(null);
  const [cancelingPrewarmId, setCancelingPrewarmId] = useState<string | null>(null);

  // ── Tab 3: Omnichannel Fallback State ──
  const [fallbackDaysThreshold, setFallbackDaysThreshold] = useState<number>(7);
  const [isEvaluatingFallback, setIsEvaluatingFallback] = useState(false);
  const [evaluatedLeads, setEvaluatedLeads] = useState<any[]>([]);
  const [executingFallbackId, setExecutingFallbackId] = useState<string | null>(null);
  const [localSessionLogs, setLocalSessionLogs] = useState<any[]>([]);

  const executedLogs = useMemo(() => {
    const serverLogs = Array.isArray(omnichannelLogsData?.logs) ? omnichannelLogsData.logs : [];
    const seen = new Set(serverLogs.map((l: any) => l.id));
    return [...localSessionLogs.filter((l) => !seen.has(l.id)), ...serverLogs];
  }, [omnichannelLogsData, localSessionLogs]);

  useEffect(() => {
    setSelectedAccountId('');
    setSelectedLeadListId('');
    setSelectedLeadId('');
    setEvaluatedLeads([]);
    setLocalSessionLogs([]);
    setEditingPost(null);
    setConfirmDeletePostId(null);
    setConfirmCancelPrewarmId(null);
  }, [activeWorkspaceId]);

  // Escape closes Edit Post modal cleanly
  useEffect(() => {
    if (!editingPost) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setEditingPost(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editingPost]);

  const handleSelectWorkspaceLead = (leadId: string) => {
    setSelectedLeadId(leadId);
    const match = workspaceLeads.find((l: any) => String(l.id) === leadId);
    if (match) {
      const fullName = [match.first_name, match.last_name].filter(Boolean).join(' ').trim() || match.name || '';
      setPrewarmLeadName(fullName);
      if (match.linkedin_url) {
        setPrewarmLeadUrl(sanitizeProfileUrl(match.linkedin_url));
      }
      setPrewarmLeadIdInput(String(match.id));
    }
  };

  // ── Tab 1 Actions ──
  const handleGeneratePost = async () => {
    if (!isPro) {
      openPaywall({
        featureName: 'AI Thought Leadership Content Studio',
        description: 'Generate high-engagement LinkedIn posts formatted with tested B2B hook frameworks and direct post scheduling.',
        minTier: 'PRO',
      });
      return;
    }

    setIsGeneratingPost(true);
    try {
      const res = await fetchWithAuth('/api/elein/content/generate-post', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          topic: postTopic,
          framework_id: selectedFramework,
          audience: targetAudience,
          key_takeaway: keyTakeaway,
        }),
      });

      if (!res.ok) {
        if (res.status === 402 || res.status === 403) {
          openPaywall({ featureName: 'AI Thought Leadership Content Studio', minTier: 'PRO' });
          return;
        }
        const err = await res.json().catch(() => ({}));
        throw new Error(err?.detail?.message || err?.detail || 'Failed to generate post');
      }

      const json = await res.json();
      setGeneratedPost(json.post_content || '');
      toast.success(
        json.generation_mode === 'llm'
          ? 'Generated knowledge-grounded post draft!'
          : 'Generated post draft using framework template!'
      );
    } catch (e: any) {
      toast.error(e?.message || 'Error generating post');
    } finally {
      setIsGeneratingPost(false);
    }
  };

  const handleSchedulePost = async () => {
    if (!generatedPost.trim()) {
      toast.error('Please generate or enter post content first.');
      return;
    }
    if (!isPro) {
      openPaywall({
        featureName: 'Automated Post Scheduling',
        description: 'Schedule B2B thought leadership directly to your connected sender fleet.',
        minTier: 'PRO',
      });
      return;
    }

    setIsScheduling(true);
    try {
      const res = await fetchWithAuth('/api/elein/content/schedule-post', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          post_content: generatedPost,
          topic: postTopic,
          framework_id: selectedFramework,
          scheduled_at: toIsoDateTime(scheduledDate),
          account_id: selectedAccountId || (accounts[0]?.id || undefined),
        }),
      });

      const json = await res.json().catch(() => ({}));
      if (res.ok && json.db_persisted !== false) {
        toast.success('Post scheduled in publication queue!');
        mutatePosts();
      } else {
        toast.error(json?.message || json?.detail?.message || json?.detail || 'Failed to persist scheduled post');
      }
    } catch (e: any) {
      toast.error(e?.message || 'Error scheduling post');
    } finally {
      setIsScheduling(false);
    }
  };

  const openEditPostModal = (post: any) => {
    setEditingPost(post);
    setEditPostBody(post.post_content || '');
    if (post.scheduled_at) {
      const d = new Date(post.scheduled_at);
      if (!Number.isNaN(d.getTime())) {
        const offsetMs = d.getTimezoneOffset() * 60_000;
        setEditPostScheduledAt(new Date(d.getTime() - offsetMs).toISOString().slice(0, 16));
      } else {
        setEditPostScheduledAt('');
      }
    } else {
      setEditPostScheduledAt('');
    }
  };

  const handleSavePostEdit = async (requeue = false) => {
    if (!editingPost) return;
    setIsSavingPostEdit(true);
    try {
      const res = await fetchWithAuth(`/api/elein/content/posts/${encodeURIComponent(editingPost.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          post_content: editPostBody,
          scheduled_at: toIsoDateTime(editPostScheduledAt),
          status: requeue ? 'scheduled' : undefined,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (res.ok && json.status !== 'error') {
        toast.success(requeue ? 'Post re-queued for publication!' : 'Scheduled post updated!');
        setEditingPost(null);
        mutatePosts();
      } else {
        toast.error(json?.message || json?.detail || 'Failed to update post');
      }
    } catch (e: any) {
      toast.error(e?.message || 'Error updating post');
    } finally {
      setIsSavingPostEdit(false);
    }
  };

  const executeDeletePost = async (postId: string) => {
    setDeletingPostId(postId);
    try {
      const res = await fetchWithAuth(`/api/elein/content/posts/${encodeURIComponent(postId)}`, {
        method: 'DELETE',
      });
      if (res.ok) {
        toast.success('Post removed from queue!');
        setConfirmDeletePostId(null);
        mutatePosts();
      } else {
        const err = await res.json().catch(() => ({}));
        toast.error(err?.detail || 'Failed to cancel scheduled post');
      }
    } catch (e: any) {
      toast.error(e?.message || 'Error deleting post');
    } finally {
      setDeletingPostId(null);
    }
  };

  // ── Tab 2 Actions ──
  const handleAnalyzePost = async () => {
    if (!prospectPostText.trim()) {
      toast.error('Please paste prospect post text first.');
      return;
    }

    setIsAnalyzingPost(true);
    try {
      const res = await fetchWithAuth('/api/elein/prewarm/analyze-post', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ post_text: prospectPostText }),
      });

      if (res.ok) {
        const json = await res.json();
        setPostAnalysis(json.data);
        toast.success('Analyzed sentiment & engagement safety!');
      } else {
        const err = await res.json().catch(() => ({}));
        throw new Error(err?.detail || 'Failed to analyze post');
      }
    } catch (e: any) {
      toast.error(e?.message || 'Error analyzing post');
    } finally {
      setIsAnalyzingPost(false);
    }
  };

  const handleGenerateComment = async () => {
    if (!prospectPostText.trim()) {
      toast.error('Please paste prospect post text first.');
      return;
    }
    if (!isPro) {
      openPaywall({
        featureName: 'Contextual Comment Generator & Pre-Warmer',
        description: 'Generate non-slop, value-add comments tailored to prospect premises before launching connection requests.',
        minTier: 'PRO',
      });
      return;
    }

    setIsGeneratingComment(true);
    try {
      const res = await fetchWithAuth('/api/elein/prewarm/generate-comment', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          post_text: prospectPostText,
          tone: selectedCommentTone,
        }),
      });

      if (!res.ok) {
        if (res.status === 402 || res.status === 403) {
          openPaywall({ featureName: 'Contextual Comment Generator & Pre-Warmer', minTier: 'PRO' });
          return;
        }
        const err = await res.json().catch(() => ({}));
        throw new Error(err?.detail?.message || err?.detail || 'Failed to generate comment');
      }

      const json = await res.json();
      setGeneratedComment(json.data?.comment || '');
      toast.success('Generated contextual comment!');
    } catch (e: any) {
      toast.error(e?.message || 'Error generating comment');
    } finally {
      setIsGeneratingComment(false);
    }
  };

  const handleSchedulePrewarmSequence = async () => {
    const cleanUrl = sanitizeProfileUrl(prewarmLeadUrl);
    if (!cleanUrl && !selectedLeadId) {
      toast.error('Select a workspace lead or enter a valid LinkedIn profile URL (https://...).');
      return;
    }
    if (!isPro) {
      openPaywall({
        featureName: 'Social Feed Pre-Warmer',
        description: 'Automate Profile View, Post Like, and AI Comment touches before cold connection requests.',
        minTier: 'PRO',
      });
      return;
    }

    setIsSchedulingPrewarm(true);
    const targetLeadId = selectedLeadId || `lead-${Date.now().toString().slice(-6)}`;
    const actions = touchCount === 2 ? ['profile_view', 'like_post'] : ['profile_view', 'like_post', 'ai_comment'];

    try {
      const res = await fetchWithAuth('/api/elein/prewarm/schedule', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          lead_id: targetLeadId,
          lead_url: cleanUrl || undefined,
          lead_name: prewarmLeadName.trim() || undefined,
          account_id: selectedAccountId || (accounts[0]?.id || undefined),
          generated_comment: generatedComment.trim() || undefined,
          post_snippet: prospectPostText.slice(0, 120) || undefined,
          tone: selectedCommentTone,
          touch_count: touchCount,
          actions,
        }),
      });

      const json = await res.json().catch(() => ({}));
      if (res.ok && json.db_persisted !== false) {
        toast.success(`Enqueued ${touchCount}-touch prewarm sequence for ${prewarmLeadName || 'prospect'}!`);
        setPrewarmLeadIdInput(json.lead_id || targetLeadId);
        mutatePrewarmQueue();
      } else {
        toast.error(json?.message || json?.detail?.message || json?.detail || 'Failed to persist prewarm sequence');
      }
    } catch (e: any) {
      toast.error(e?.message || 'Error scheduling prewarm sequence');
    } finally {
      setIsSchedulingPrewarm(false);
    }
  };

  const handleCheckPrewarmStatus = async () => {
    if (!prewarmLeadIdInput.trim()) {
      toast.error('Please enter a Lead ID to inspect.');
      return;
    }

    setIsCheckingPrewarmStatus(true);
    try {
      const res = await fetchWithAuth(`/api/elein/prewarm/leads/${encodeURIComponent(prewarmLeadIdInput)}/status`);
      if (res.ok) {
        const json = await res.json();
        setPrewarmStatusResult(json);
        toast.success('Retrieved prewarm timeline for lead!');
      } else {
        throw new Error('Lead prewarm record not found');
      }
    } catch (e: any) {
      toast.error(e?.message || 'Could not retrieve status');
    } finally {
      setIsCheckingPrewarmStatus(false);
    }
  };

  const executeCancelPrewarmEvent = async (eventId: string) => {
    setCancelingPrewarmId(eventId);
    try {
      const res = await fetchWithAuth(`/api/elein/prewarm/${encodeURIComponent(eventId)}`, {
        method: 'DELETE',
      });
      if (res.ok) {
        toast.success('Cancelled pre-warm touchpoint!');
        setConfirmCancelPrewarmId(null);
        mutatePrewarmQueue();
      } else {
        const err = await res.json().catch(() => ({}));
        toast.error(err?.detail || 'Failed to cancel touchpoint');
      }
    } catch (e: any) {
      toast.error(e?.message || 'Error cancelling touchpoint');
    } finally {
      setCancelingPrewarmId(null);
    }
  };

  // ── Tab 3 Actions ──
  const handleEvaluateFallback = async () => {
    if (!isPro) {
      openPaywall({
        featureName: 'Omnichannel Fallback Cascade',
        description: 'Identify stalled LinkedIn connection requests and execute omnichannel bridge follow-ups via verified Email and InMail.',
        minTier: 'PRO',
      });
      return;
    }

    setIsEvaluatingFallback(true);
    try {
      const res = await fetchWithAuth('/api/elein/omnichannel/evaluate-fallback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ days_threshold: fallbackDaysThreshold }),
      });

      if (res.ok) {
        const json = await res.json();
        const leads = json.stuck_leads || [];
        setEvaluatedLeads(leads);
        toast.success(`Found ${leads.length} stalled prospect connection${leads.length === 1 ? '' : 's'}.`);
      } else {
        const err = await res.json().catch(() => ({}));
        throw new Error(err?.detail?.message || err?.detail || 'Failed to evaluate fallback');
      }
    } catch (e: any) {
      toast.error(e?.message || 'Error evaluating fallback');
    } finally {
      setIsEvaluatingFallback(false);
    }
  };

  const handleExecuteFallback = async (lead: any) => {
    if (!isPro) {
      openPaywall({
        featureName: 'Omnichannel Fallback Cascade',
        description: 'Bridge stalled LinkedIn leads into email or InMail sequences automatically.',
        minTier: 'PRO',
      });
      return;
    }
    if (lead.is_suppressed || lead.recommended_channel === 'suppressed') {
      toast.error('Prospect is suppressed / on Do-Not-Contact list. Cascade blocked.');
      return;
    }

    const displayName = lead.name || [lead.first_name, lead.last_name].filter(Boolean).join(' ') || 'Prospect';
    const targetChannel = lead.recommended_channel === 'inmail' ? 'inmail' : 'email';
    setExecutingFallbackId(lead.lead_id);

    try {
      const res = await fetchWithAuth('/api/elein/omnichannel/execute-fallback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          lead_id: lead.lead_id,
          campaign_id: lead.campaign_id || undefined,
          target_channel: targetChannel,
          lead_name: displayName,
          company: lead.company,
        }),
      });

      const json = await res.json().catch(() => ({}));
      if (res.ok && json.status === 'success' && json.db_persisted !== false) {
        toast.success(`Dispatched fallback bridge to ${displayName} via ${targetChannel.toUpperCase()}!`);
        setEvaluatedLeads((prev) => prev.filter((l) => l.lead_id !== lead.lead_id));
        setLocalSessionLogs((prev) => [
          {
            id: json.cascade_id || `log-${Date.now()}`,
            lead_name: displayName,
            original_channel: 'linkedin',
            target_channel: targetChannel,
            trigger_reason: `linkedin_pending_timeout_${fallbackDaysThreshold}d`,
            status: 'completed',
            created_at: new Date().toISOString(),
          },
          ...prev,
        ]);
        mutateOmnichannelLogs();
      } else {
        toast.error(json?.error || json?.detail?.message || json?.detail || 'Fallback execution failed');
      }
    } catch (e: any) {
      toast.error(e?.message || 'Error executing fallback');
    } finally {
      setExecutingFallbackId(null);
    }
  };

  const handleExportStalledCsv = () => {
    if (evaluatedLeads.length === 0) {
      toast.info('No stalled leads to export.');
      return;
    }
    const headers = ['Lead ID', 'Name', 'Company', 'Days Pending', 'Recommended Channel', 'Email', 'Status'];
    const rows = evaluatedLeads.map((l) => [
      l.lead_id,
      l.name || `${l.first_name || ''} ${l.last_name || ''}`.trim(),
      l.company,
      l.days_pending,
      l.recommended_channel,
      l.email || '',
      l.is_suppressed ? 'suppressed' : l.status || 'stalled',
    ]);
    const csvContent = buildSafeCsv(headers, rows);
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.setAttribute('download', `stalled_invitations_${Date.now()}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    toast.success('Exported stalled leads to CSV!');
  };

  const wordCount = useMemo(() => {
    if (!generatedPost.trim()) return 0;
    return generatedPost.trim().split(/\s+/).length;
  }, [generatedPost]);

  const tabs = [
    {
      id: 'content' as const,
      label: 'Thought Leadership',
      icon: <MessageSquare size={15} strokeWidth={1.5} />,
      count: scheduledPosts.length > 0 ? `${scheduledPosts.length}` : isBillingResolved && !isPro ? 'PRO' : null,
    },
    {
      id: 'prewarm' as const,
      label: 'Social Pre-Warmer',
      icon: <Flame size={15} strokeWidth={1.5} />,
      count: prewarmEvents.length > 0 ? `${prewarmEvents.length}` : isBillingResolved && !isPro ? 'PRO' : null,
    },
    {
      id: 'omnichannel' as const,
      label: 'Omnichannel Fallback',
      icon: <Radio size={15} strokeWidth={1.5} />,
      count: executedLogs.length > 0 ? `${executedLogs.length}` : isBillingResolved && !isPro ? 'PRO' : null,
    },
  ];

  const currentTab = tabs.find((t) => t.id === activeTab) || tabs[0];

  const handleKeyDownTablist = (e: React.KeyboardEvent) => {
    const idx = tabs.findIndex((t) => t.id === activeTab);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveTab(tabs[(idx + 1) % tabs.length].id);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveTab(tabs[(idx - 1 + tabs.length) % tabs.length].id);
    } else if (e.key === 'Home') {
      e.preventDefault();
      setActiveTab(tabs[0].id);
    } else if (e.key === 'End') {
      e.preventDefault();
      setActiveTab(tabs[tabs.length - 1].id);
    }
  };

  return (
    <div className="flex h-full min-h-full w-full bg-background text-foreground overflow-hidden font-sans">
      {/* ─── SECONDARY SIDEBAR (CONGRUENT WITH KNOWLEDGE & SETTINGS) ─── */}
      <aside
        className={`hidden md:flex flex-col border-r border-sidebar-border bg-sidebar transition-all duration-300 ease-in-out shrink-0 z-10 ${
          isNavOpen ? 'w-[240px]' : 'w-16'
        }`}
      >
        <div className="h-[56px] flex items-center justify-between px-4 border-b border-sidebar-border shrink-0">
          {isNavOpen ? (
            <div className="flex items-center gap-2 font-semibold text-[13px] tracking-widest uppercase text-sidebar-foreground min-w-0">
              <ElesiumLogo size={16} />
              <span className="truncate">Engagement</span>
            </div>
          ) : (
            <button
              type="button"
              aria-label="Expand Engagement navigation"
              className="w-full flex justify-center cursor-pointer text-sidebar-foreground/80 hover:text-sidebar-foreground transition-colors"
              onClick={() => setIsNavOpen(true)}
            >
              <ElesiumLogo size={16} />
            </button>
          )}
          {isNavOpen && (
            <button
              type="button"
              onClick={() => setIsNavOpen(false)}
              className="p-1 text-sidebar-foreground/75 hover:text-sidebar-foreground transition-colors cursor-pointer"
              aria-label="Collapse Engagement navigation"
              title="Collapse Sidebar"
            >
              <ChevronLeft size={16} />
            </button>
          )}
        </div>

        <nav
          role="tablist"
          aria-orientation="vertical"
          aria-label="Engagement Studio Modules"
          onKeyDown={handleKeyDownTablist}
          className="flex-1 overflow-y-auto custom-scrollbar py-3 px-3 space-y-4"
        >
          <div className="space-y-1">
            {isNavOpen && (
              <p className="px-3 text-[11px] font-semibold text-sidebar-foreground/70 uppercase tracking-widest mb-2">
                Studio Modules
              </p>
            )}
            <div className="space-y-[1px]">
              {tabs.map((tab) => {
                const isActive = activeTab === tab.id;
                return isNavOpen ? (
                  <button
                    key={tab.id}
                    role="tab"
                    id={`tab-${tab.id}`}
                    aria-selected={isActive}
                    aria-controls={`panel-${tab.id}`}
                    tabIndex={isActive ? 0 : -1}
                    type="button"
                    onClick={() => setActiveTab(tab.id)}
                    className={`w-full flex items-center justify-between px-3 py-2 rounded-lg text-xs font-medium transition-colors cursor-pointer text-left ${
                      isActive
                        ? 'bg-sidebar-accent text-sidebar-foreground font-semibold'
                        : 'text-sidebar-foreground/80 hover:text-sidebar-foreground hover:bg-sidebar-accent/40'
                    }`}
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <span className={`shrink-0 ${isActive ? 'text-primary' : 'text-sidebar-foreground/80'}`}>
                        {tab.icon}
                      </span>
                      <span className="truncate">{tab.label}</span>
                    </div>
                    {tab.count && (
                      <span
                        className={`text-[11px] px-2 py-0.5 rounded font-medium shrink-0 border whitespace-nowrap ${
                          tab.count === 'PRO'
                            ? 'bg-primary/10 text-primary border-primary/20'
                            : 'bg-muted text-muted-foreground border-border/60'
                        }`}
                      >
                        {tab.count}
                      </span>
                    )}
                  </button>
                ) : (
                  <button
                    key={tab.id}
                    role="tab"
                    id={`tab-compact-${tab.id}`}
                    aria-selected={isActive}
                    aria-controls={`panel-${tab.id}`}
                    tabIndex={isActive ? 0 : -1}
                    type="button"
                    title={`${tab.label}${tab.count ? ` (${tab.count})` : ''}`}
                    onClick={() => setActiveTab(tab.id)}
                    className={`w-full flex justify-center py-2.5 rounded-lg transition-colors cursor-pointer ${
                      isActive
                        ? 'bg-sidebar-accent text-primary font-semibold'
                        : 'text-sidebar-foreground/80 hover:text-sidebar-foreground hover:bg-sidebar-accent/40'
                    }`}
                  >
                    <span className={isActive ? 'text-primary' : 'text-sidebar-foreground/80'}>{tab.icon}</span>
                  </button>
                );
              })}
            </div>
          </div>
        </nav>
      </aside>

      {/* ─── MAIN WORKSPACE CANVAS ─── */}
      <div className="flex-1 min-w-0 h-full flex flex-col overflow-hidden bg-background">
        <header className="h-[56px] border-b border-sidebar-border bg-sidebar/30 backdrop-blur-xs px-6 flex items-center justify-between gap-4 shrink-0 z-10">
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-xs font-medium text-muted-foreground">Engagement Studio</span>
            <span className="text-muted-foreground/40 text-xs">/</span>
            <h1 className="text-xs font-semibold text-foreground tracking-tight truncate">
              {currentTab.label}
            </h1>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <span className="text-[11px] uppercase font-semibold tracking-wider px-2.5 py-0.5 rounded-full bg-primary/10 text-primary border border-primary/20 whitespace-nowrap">
              {planBadgeLabel}
            </span>
          </div>
        </header>

        {/* Mobile Tab Switcher */}
        <div className="md:hidden border-b border-sidebar-border bg-sidebar px-4 py-2.5 shrink-0">
          <div className="flex gap-1.5 overflow-x-auto pb-1 no-scrollbar">
            {tabs.map((tab) => {
              const isActive = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveTab(tab.id)}
                  className={`flex items-center gap-2 px-3 py-1.5 rounded-lg text-xs font-medium shrink-0 transition-colors ${
                    isActive
                      ? 'bg-sidebar-accent text-sidebar-foreground font-semibold'
                      : 'text-sidebar-foreground/80 hover:text-sidebar-foreground hover:bg-sidebar-accent/40'
                  }`}
                >
                  <span className={isActive ? 'text-primary' : 'text-sidebar-foreground/80'}>{tab.icon}</span>
                  <span>{tab.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Scrollable Content */}
        <div className="flex-1 min-w-0 overflow-y-auto custom-scrollbar px-6 lg:px-8 py-6 space-y-6 pb-20">
          {/* Error banners with Retry */}
          {(billingError || accountsError) && (
            <div className="p-3.5 rounded-xl border border-destructive/30 bg-destructive/10 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 text-xs text-destructive">
                <AlertTriangle size={15} className="shrink-0" />
                <span>Some workspace settings could not load right now.</span>
              </div>
              <button
                type="button"
                onClick={() => {
                  mutateBilling();
                  mutateAccounts();
                }}
                className="px-3 py-1 rounded-lg border border-destructive/30 bg-card text-xs font-semibold text-foreground hover:bg-muted cursor-pointer flex items-center gap-1"
              >
                <RefreshCw size={12} />
                <span>Retry</span>
              </button>
            </div>
          )}

          {/* Free Plan Preview Banner */}
          {isBillingResolved && !isPro && (
            <div className="p-4 rounded-xl border border-primary/30 bg-primary/5 flex flex-col md:flex-row items-start md:items-center justify-between gap-4 shadow-2xs">
              <div className="flex items-center gap-3">
                <div className="w-9 h-9 rounded-lg bg-primary/10 border border-primary/20 flex items-center justify-center text-primary shrink-0">
                  <Sparkles size={18} />
                </div>
                <div>
                  <h4 className="text-xs font-bold text-foreground">Free Plan: Engagement Studio Preview Mode</h4>
                  <p className="text-[11px] text-muted-foreground mt-0.5">
                    Upgrade to Growth Pro to automate LinkedIn post scheduling, social pre-warming, and omnichannel fallback cascades.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => openPaywall({ featureName: 'AI Engagement Studio', minTier: 'PRO' })}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-semibold bg-primary text-primary-foreground hover:bg-primary/90 transition-colors shrink-0 cursor-pointer whitespace-nowrap"
              >
                <span>Unlock Full Studio</span>
                <ArrowRight size={13} />
              </button>
            </div>
          )}

          {/* KPI Metrics Ribbon */}
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            <div className="p-4 rounded-xl bg-card border border-border/60 shadow-xs">
              <div className="flex items-center justify-between text-muted-foreground text-xs mb-1">
                <span>Scheduled Posts</span>
                <Calendar size={14} className="text-primary" />
              </div>
              <div className="text-xl font-bold text-foreground">{scheduledPosts.length}</div>
              <span className="text-[11px] text-emerald-700 dark:text-emerald-400 font-medium">
                {scheduledPosts.length > 0 ? 'Content Queue Active' : 'Queue Empty'}
              </span>
            </div>

            <div className="p-4 rounded-xl bg-card border border-border/60 shadow-xs">
              <div className="flex items-center justify-between text-muted-foreground text-xs mb-1">
                <span>Pre-Warm Touches</span>
                <Flame size={14} className="text-amber-500" />
              </div>
              <div className="text-xl font-bold text-foreground">{prewarmEvents.length}</div>
              <span className="text-[11px] text-amber-700 dark:text-amber-400 font-medium">
                {prewarmEvents.length > 0 ? `${prewarmEvents.length} Touches Staged` : 'No Touches Staged'}
              </span>
            </div>

            <div className="p-4 rounded-xl bg-card border border-border/60 shadow-xs">
              <div className="flex items-center justify-between text-muted-foreground text-xs mb-1">
                <span>Fallback Bridges</span>
                <Mail size={14} className="text-blue-500" />
              </div>
              <div className="text-xl font-bold text-foreground">{executedLogs.length}</div>
              <span className="text-[11px] text-blue-700 dark:text-blue-400 font-medium">
                {executedLogs.length > 0 ? `${executedLogs.length} Cascaded` : 'Awaiting Fallback Trigger'}
              </span>
            </div>

            <div className="p-4 rounded-xl bg-card border border-border/60 shadow-xs">
              <div className="flex items-center justify-between text-muted-foreground text-xs mb-1">
                <span>Connected Senders</span>
                <ShieldCheck size={14} className="text-emerald-700 dark:text-emerald-400" />
              </div>
              <div className="text-xl font-bold text-foreground">{accounts.length}</div>
              <span className="text-[11px] text-emerald-700 dark:text-emerald-400 font-medium">
                {accounts.length > 0 ? `${accounts.length} Sender${accounts.length === 1 ? '' : 's'} Ready` : 'No Senders Connected'}
              </span>
            </div>
          </div>

          {/* ── TAB 1: THOUGHT LEADERSHIP STUDIO ── */}
          <AnimatePresence mode="wait">
            {activeTab === 'content' && (
              <motion.section
                key="content"
                id="panel-content"
                role="tabpanel"
                aria-labelledby="tab-content"
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -6 }}
                className="space-y-6"
              >
                <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
                  <div className="lg:col-span-5 space-y-4">
                    <div className="p-5 rounded-xl bg-card border border-border space-y-4">
                      <div className="flex items-center justify-between">
                        <h2 className="text-sm font-bold text-foreground flex items-center gap-1.5">
                          <Compass size={15} className="text-primary" />
                          <span>Hook Frameworks</span>
                        </h2>
                        <span className="text-[11px] text-muted-foreground font-mono whitespace-nowrap">6 SOPs</span>
                      </div>

                      <div className="space-y-2">
                        {HOOK_FRAMEWORKS.map((fw) => {
                          const isSelected = selectedFramework === fw.id;
                          return (
                            <button
                              key={fw.id}
                              type="button"
                              onClick={() => setSelectedFramework(fw.id)}
                              className={`w-full text-left p-3 rounded-xl border transition-all cursor-pointer ${
                                isSelected
                                  ? 'bg-primary/10 border-primary shadow-xs'
                                  : 'bg-muted/20 border-border/60 hover:bg-muted/40'
                              }`}
                            >
                              <div className="flex items-center justify-between gap-2 mb-1">
                                <span className="text-xs font-bold text-foreground truncate">{fw.name}</span>
                                <span className={`text-[11px] px-2 py-0.5 rounded font-semibold border whitespace-nowrap shrink-0 ${fw.badgeClass}`}>
                                  {fw.tag}
                                </span>
                              </div>
                              <p className="text-[11px] text-muted-foreground leading-relaxed">{fw.description}</p>
                            </button>
                          );
                        })}
                      </div>

                      <div className="pt-2 border-t border-border/60 space-y-3">
                        <div>
                          <label className="text-xs font-semibold text-foreground block mb-1">Post Topic or Premise</label>
                          <input
                            type="text"
                            value={postTopic}
                            onChange={(e) => setPostTopic(e.target.value)}
                            placeholder="e.g. SDR Burnout, Domain Blacklists"
                            className="w-full bg-background border border-border rounded-lg px-3 py-2 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
                          />
                        </div>
                        <div>
                          <label className="text-xs font-semibold text-foreground block mb-1">Target Audience</label>
                          <input
                            type="text"
                            value={targetAudience}
                            onChange={(e) => setTargetAudience(e.target.value)}
                            placeholder="e.g. CROs, VPs of Sales"
                            className="w-full bg-background border border-border rounded-lg px-3 py-2 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
                          />
                        </div>
                        <div>
                          <label className="text-xs font-semibold text-foreground block mb-1">Core Takeaway</label>
                          <input
                            type="text"
                            value={keyTakeaway}
                            onChange={(e) => setKeyTakeaway(e.target.value)}
                            placeholder="Key operational takeaway"
                            className="w-full bg-background border border-border rounded-lg px-3 py-2 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
                          />
                        </div>

                        <button
                          type="button"
                          onClick={handleGeneratePost}
                          disabled={isGeneratingPost}
                          className="w-full py-2.5 rounded-lg text-xs font-semibold bg-primary text-primary-foreground hover:bg-primary/90 transition-colors flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
                        >
                          {isGeneratingPost ? (
                            <RefreshCw size={14} className="animate-spin" />
                          ) : (
                            <>
                              <ElesiumLogo size={14} />
                              <span>Generate Elesium Post</span>
                              {!isPro && <Lock size={12} className="text-primary-foreground/90" />}
                            </>
                          )}
                        </button>
                      </div>
                    </div>
                  </div>

                  <div className="lg:col-span-7 space-y-4">
                    <div className="p-5 rounded-xl bg-card border border-border space-y-4">
                      <div className="flex items-center justify-between flex-wrap gap-2">
                        <div className="flex items-center gap-2">
                          <div className="w-6 h-6 rounded-full bg-blue-500/15 text-blue-600 dark:text-blue-400 flex items-center justify-center font-bold text-xs">
                            in
                          </div>
                          <h2 className="text-sm font-bold text-foreground">LinkedIn Post Preview</h2>
                        </div>
                        <div className="flex items-center gap-2">
                          {generatedPost && (
                            <span
                              className={`text-[11px] font-mono px-2 py-0.5 rounded border whitespace-nowrap ${
                                generatedPost.length > 2800
                                  ? 'bg-destructive/10 text-destructive border-destructive/20'
                                  : 'bg-muted text-muted-foreground border-border'
                              }`}
                            >
                              {generatedPost.length.toLocaleString()}/3,000 chars
                            </span>
                          )}
                          {wordCount > 0 && (
                            <span className="text-[11px] font-semibold px-2 py-0.5 rounded bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border border-emerald-500/20 whitespace-nowrap">
                              {wordCount} words
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="bg-muted/30 border border-border rounded-xl p-4 min-h-[260px] flex flex-col justify-between">
                        {generatedPost ? (
                          <textarea
                            value={generatedPost}
                            onChange={(e) => setGeneratedPost(e.target.value)}
                            rows={12}
                            maxLength={3000}
                            className="w-full bg-transparent text-xs text-foreground leading-relaxed resize-none focus:outline-none font-sans"
                          />
                        ) : (
                          <div className="flex-1 flex flex-col items-center justify-center text-center p-8 text-muted-foreground space-y-2">
                            <MessageSquare size={30} className="opacity-30 text-primary" />
                            <p className="text-xs max-w-sm">
                              Select a hook framework and click "Generate Elesium Post" to create grounded thought leadership copy.
                            </p>
                          </div>
                        )}

                        {generatedPost && (
                          <div className="pt-3 border-t border-border/60 flex items-center justify-between gap-2 mt-2">
                            <span className="text-[11px] text-muted-foreground">Editable before scheduling</span>
                            <button
                              type="button"
                              onClick={() => {
                                navigator.clipboard.writeText(generatedPost);
                                toast.success('Post copied to clipboard!');
                              }}
                              className="px-2.5 py-1 rounded-lg text-xs bg-card hover:bg-muted border border-border text-foreground transition-colors flex items-center gap-1.5 cursor-pointer font-medium"
                            >
                              <Copy size={12} />
                              <span>Copy Post</span>
                            </button>
                          </div>
                        )}
                      </div>

                      {/* Scheduling Controls */}
                      <div className="p-4 bg-muted/20 border border-border rounded-xl space-y-3">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-bold text-foreground flex items-center gap-1.5">
                            <Calendar size={13} className="text-primary" />
                            <span>Schedule to LinkedIn Account</span>
                          </span>
                          <span className="text-[11px] text-muted-foreground">Scheduled Queue</span>
                        </div>

                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                          <div>
                            <label className="text-[11px] text-muted-foreground block mb-1">Sender Account</label>
                            <CustomSelect
                              value={selectedAccountId}
                              onValueChange={setSelectedAccountId}
                              size="sm"
                              placeholder="Select Sender Account..."
                              triggerClassName="bg-card border-border text-xs"
                              options={
                                accounts.length > 0
                                  ? accounts.map((a: any) => ({
                                      value: String(a.id),
                                      label: `${a.name} (${a.email || 'LinkedIn'})`,
                                    }))
                                  : [{ value: '', label: 'Default Primary Sender' }]
                              }
                            />
                          </div>
                          <div>
                            <label className="text-[11px] text-muted-foreground block mb-1">Publish Date & Time (Local)</label>
                            <input
                              type="datetime-local"
                              value={scheduledDate}
                              min={formatLocalDateTimeMin()}
                              onChange={(e) => setScheduledDate(e.target.value)}
                              className="w-full bg-card border border-border rounded-lg px-2.5 py-1.5 text-xs text-foreground focus:outline-none focus:border-primary"
                            />
                          </div>
                        </div>

                        <div className="flex justify-end pt-1">
                          <button
                            type="button"
                            onClick={handleSchedulePost}
                            disabled={isScheduling || !generatedPost.trim()}
                            className="px-4 py-2 rounded-lg text-xs font-semibold bg-primary text-primary-foreground hover:bg-primary/90 transition-colors flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                          >
                            {isScheduling ? <RefreshCw size={13} className="animate-spin" /> : <Send size={13} />}
                            <span>Confirm &amp; Schedule Post</span>
                            {!isPro && <Lock size={11} className="text-primary-foreground/90" />}
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>

                {/* Scheduled Posts Table */}
                <div className="p-5 rounded-xl bg-card border border-border space-y-4">
                  <div className="flex items-center justify-between flex-wrap gap-2">
                    <div>
                      <h3 className="text-sm font-bold text-foreground flex items-center gap-1.5">
                        <Calendar size={15} className="text-primary" />
                        <span>Scheduled &amp; Draft Thought Leadership Queue</span>
                      </h3>
                      <p className="text-xs text-muted-foreground mt-0.5">
                        Track, edit, reschedule, or remove posts staged across your sender fleet.
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => mutatePosts()}
                        className="p-1.5 rounded-lg border border-border bg-card hover:bg-muted text-muted-foreground hover:text-foreground cursor-pointer"
                        aria-label="Refresh posts queue"
                      >
                        <RefreshCw size={13} />
                      </button>
                      <span className="text-xs text-muted-foreground font-mono">{scheduledPosts.length} posts</span>
                    </div>
                  </div>

                  {postsError && (
                    <div className="p-3 rounded-lg border border-destructive/30 bg-destructive/10 text-xs text-destructive flex items-center justify-between">
                      <span>Failed to load posts queue: {postsError.message}</span>
                      <button type="button" onClick={() => mutatePosts()} className="underline font-semibold cursor-pointer">
                        Retry
                      </button>
                    </div>
                  )}

                  <div className="overflow-x-auto rounded-xl border border-border">
                    <table className="w-full text-xs text-left">
                      <thead className="bg-muted/40 text-muted-foreground border-b border-border font-semibold">
                        <tr>
                          <th className="p-3">Topic &amp; Hook</th>
                          <th className="p-3">Snippet Preview</th>
                          <th className="p-3">Status</th>
                          <th className="p-3">Scheduled At</th>
                          <th className="p-3 text-right">Actions</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border/60">
                        {postsLoading ? (
                          <tr>
                            <td colSpan={5} className="p-6 text-center text-muted-foreground">
                              Loading scheduled posts...
                            </td>
                          </tr>
                        ) : scheduledPosts.length === 0 ? (
                          <tr>
                            <td colSpan={5} className="p-6 text-center text-muted-foreground">
                              No thought leadership posts queued yet. Generate and schedule your first post above.
                            </td>
                          </tr>
                        ) : (
                          scheduledPosts.map((p: any) => (
                            <tr key={p.id} className="hover:bg-muted/20 transition-colors">
                              <td className="p-3 max-w-[200px]">
                                <div className="font-semibold text-foreground truncate">{p.topic || 'Outbound Pipeline'}</div>
                                <span className="text-[11px] text-primary font-mono">{p.hook_framework || 'CONTRARIAN_TRUTH'}</span>
                              </td>
                              <td className="p-3 max-w-[320px]">
                                <p className="text-muted-foreground text-[11px] line-clamp-2">{p.post_content}</p>
                              </td>
                              <td className="p-3">
                                <span
                                  className={`px-2 py-0.5 rounded-full text-[11px] font-semibold uppercase border whitespace-nowrap ${
                                    p.status === 'published' || p.status === 'scheduled'
                                      ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/20'
                                      : p.status === 'failed'
                                      ? 'bg-destructive/10 text-destructive border-destructive/20'
                                      : 'bg-muted text-muted-foreground border-border'
                                  }`}
                                >
                                  {p.status || 'draft'}
                                </span>
                              </td>
                              <td className="p-3 text-[11px] text-muted-foreground tabular-nums whitespace-nowrap">
                                {p.scheduled_at ? new Date(p.scheduled_at).toLocaleString() : 'Draft'}
                              </td>
                              <td className="p-3 text-right space-x-1.5 whitespace-nowrap">
                                <button
                                  type="button"
                                  onClick={() => {
                                    navigator.clipboard.writeText(p.post_content);
                                    toast.success('Post copied to clipboard!');
                                  }}
                                  className="p-1.5 rounded-lg bg-muted/40 hover:bg-muted text-foreground transition-colors cursor-pointer inline-flex items-center"
                                  aria-label="Copy post"
                                  title="Copy Post"
                                >
                                  <Copy size={12} />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => openEditPostModal(p)}
                                  className="p-1.5 rounded-lg bg-muted/40 hover:bg-muted text-foreground transition-colors cursor-pointer inline-flex items-center"
                                  aria-label="Edit or reschedule post"
                                  title="Edit / Reschedule Post"
                                >
                                  <Pencil size={12} />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setConfirmDeletePostId(p.id)}
                                  disabled={deletingPostId === p.id}
                                  className="p-1.5 rounded-lg bg-destructive/10 hover:bg-destructive/20 text-destructive transition-colors cursor-pointer disabled:opacity-50 inline-flex items-center"
                                  aria-label="Delete post"
                                  title="Cancel / Delete Post"
                                >
                                  {deletingPostId === p.id ? <RefreshCw size={12} className="animate-spin" /> : <Trash2 size={12} />}
                                </button>
                              </td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              </motion.section>
            )}

            {/* ── TAB 2: SOCIAL PRE-WARMER ── */}
            {activeTab === 'prewarm' && (
              <motion.section
                key="prewarm"
                id="panel-prewarm"
                role="tabpanel"
                aria-labelledby="tab-prewarm"
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -6 }}
                className="space-y-6"
              >
                <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
                  {/* Comment Radar */}
                  <div className="lg:col-span-6 space-y-4">
                    <div className="p-5 rounded-xl bg-card border border-border space-y-4">
                      <div className="flex items-center justify-between gap-2">
                        <h2 className="text-sm font-bold text-foreground flex items-center gap-1.5">
                          <Flame size={15} className="text-amber-500" />
                          <span>Prospect Post Radar &amp; Commenter</span>
                        </h2>
                        <span className="text-[11px] text-emerald-700 dark:text-emerald-400 font-mono whitespace-nowrap">Anti-Slop Check</span>
                      </div>

                      <div>
                        <label className="text-xs font-semibold text-foreground block mb-1">Prospect Post Content</label>
                        <textarea
                          value={prospectPostText}
                          onChange={(e) => setProspectPostText(e.target.value)}
                          rows={4}
                          placeholder="Paste the text of the prospect's recent LinkedIn post..."
                          className="w-full bg-background border border-border rounded-lg p-3 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
                        />
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          onClick={handleAnalyzePost}
                          disabled={isAnalyzingPost}
                          className="px-3.5 py-2 rounded-lg text-xs font-semibold border border-border bg-card hover:bg-muted text-foreground transition-colors flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                        >
                          {isAnalyzingPost ? <RefreshCw size={13} className="animate-spin" /> : <ShieldCheck size={13} className="text-emerald-700 dark:text-emerald-400" />}
                          <span>Analyze Safety &amp; Themes</span>
                        </button>

                        <button
                          type="button"
                          onClick={handleGenerateComment}
                          disabled={isGeneratingComment}
                          className="px-4 py-2 rounded-lg text-xs font-semibold bg-primary text-primary-foreground hover:bg-primary/90 transition-colors flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                        >
                          {isGeneratingComment ? (
                            <RefreshCw size={13} className="animate-spin" />
                          ) : (
                            <>
                              <ElesiumLogo size={14} />
                              <span>Generate Comment</span>
                              {!isPro && <Lock size={11} className="text-primary-foreground/90" />}
                            </>
                          )}
                        </button>
                      </div>

                      {postAnalysis && (
                        <div className="p-3 bg-muted/30 border border-border rounded-xl space-y-2 text-xs">
                          <div className="flex items-center justify-between flex-wrap gap-1">
                            <span className="font-semibold text-foreground flex items-center gap-1.5">
                              <CheckCircle2 size={13} className={postAnalysis.is_safe_to_engage ? 'text-emerald-700 dark:text-emerald-400' : 'text-destructive'} />
                              <span>{postAnalysis.is_safe_to_engage ? 'SAFE TO ENGAGE' : 'CONTROVERSIAL / SKIP'}</span>
                            </span>
                            <span className="text-[11px] font-mono text-muted-foreground">Sentiment: {postAnalysis.sentiment}</span>
                          </div>
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="text-[11px] text-muted-foreground font-semibold uppercase">Themes:</span>
                            {(postAnalysis.detected_themes || []).map((th: string, idx: number) => (
                              <span key={idx} className="text-[11px] bg-primary/10 text-primary border border-primary/20 px-1.5 py-0.5 rounded font-mono">
                                {th}
                              </span>
                            ))}
                          </div>
                        </div>
                      )}

                      <div className="space-y-1.5 pt-2 border-t border-border/60">
                        <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground block">
                          Comment Strategic Posture
                        </span>
                        <div className="grid grid-cols-3 gap-2">
                          {[
                            { id: 'insightful_query' as const, title: 'Insightful Query', sub: 'High-level follow-up' },
                            { id: 'benchmark_data' as const, title: 'Benchmark Data', sub: 'Share industry stat' },
                            { id: 'contrarian_value_add' as const, title: 'Contrarian Add', sub: 'Polite counter-angle' },
                          ].map((tone) => (
                            <button
                              key={tone.id}
                              type="button"
                              onClick={() => setSelectedCommentTone(tone.id)}
                              className={`p-2 rounded-lg text-left border transition-colors cursor-pointer ${
                                selectedCommentTone === tone.id
                                  ? 'bg-primary/10 border-primary text-foreground font-semibold'
                                  : 'bg-muted/20 border-border text-muted-foreground hover:text-foreground'
                              }`}
                            >
                              <div className="text-[11px] font-semibold">{tone.title}</div>
                              <div className="text-[11px] text-muted-foreground mt-0.5">{tone.sub}</div>
                            </button>
                          ))}
                        </div>
                      </div>

                      {generatedComment && (
                        <div className="p-3 bg-primary/5 border border-primary/20 rounded-xl space-y-2">
                          <div className="flex items-center justify-between text-[11px]">
                            <span className="font-semibold text-primary flex items-center gap-1.5">
                              <ElesiumLogo size={12} />
                              <span>Generated Contextual Comment</span>
                            </span>
                            <button
                              type="button"
                              onClick={() => {
                                navigator.clipboard.writeText(generatedComment);
                                toast.success('Comment copied to clipboard!');
                              }}
                              className="text-primary hover:underline flex items-center gap-1 text-[11px] font-medium cursor-pointer"
                            >
                              <Copy size={11} /> Copy
                            </button>
                          </div>
                          <textarea
                            rows={3}
                            value={generatedComment}
                            onChange={(e) => setGeneratedComment(e.target.value)}
                            className="w-full bg-background border border-border rounded-lg p-2.5 text-xs text-foreground leading-relaxed focus:outline-none focus:border-primary resize-none"
                          />
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Prewarm Cadence Enqueuer */}
                  <div className="lg:col-span-6 space-y-4">
                    <div className="p-5 rounded-xl bg-card border border-border space-y-4">
                      <div className="flex items-center justify-between">
                        <h2 className="text-sm font-bold text-foreground flex items-center gap-1.5">
                          <Clock size={15} className="text-primary" />
                          <span>Multi-Touch Prewarm Enqueuer</span>
                        </h2>
                        <div className="flex items-center gap-1 bg-muted p-0.5 rounded-lg border border-border">
                          {[2, 3].map((n) => (
                            <button
                              key={n}
                              type="button"
                              onClick={() => setTouchCount(n as 2 | 3)}
                              className={`px-2 py-0.5 rounded-md text-[11px] font-semibold cursor-pointer ${
                                touchCount === n ? 'bg-card text-foreground shadow-xs' : 'text-muted-foreground'
                              }`}
                            >
                              {n}-Touch
                            </button>
                          ))}
                        </div>
                      </div>

                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-center text-[11px]">
                        <div className="p-2 rounded-lg bg-muted/30 border border-border">
                          <span className="font-bold text-primary block">Step 1</span>
                          <span className="text-muted-foreground">Profile View</span>
                          <span className="text-[11px] text-muted-foreground block font-mono">Day 1 (0h)</span>
                        </div>
                        <div className="p-2 rounded-lg bg-muted/30 border border-border">
                          <span className="font-bold text-primary block">Step 2</span>
                          <span className="text-muted-foreground">Post Like</span>
                          <span className="text-[11px] text-muted-foreground block font-mono">Day 2 (+24h)</span>
                        </div>
                        <div className={`p-2 rounded-lg border ${touchCount === 3 ? 'bg-muted/30 border-border' : 'bg-muted/10 border-dashed border-border opacity-50'}`}>
                          <span className="font-bold text-primary block">Step 3</span>
                          <span className="text-muted-foreground">AI Comment</span>
                          <span className="text-[11px] text-muted-foreground block font-mono">Day 3 (+48h)</span>
                        </div>
                        <div className="p-2 rounded-lg bg-emerald-500/10 border border-emerald-500/20 text-emerald-700 dark:text-emerald-400">
                          <span className="font-bold block">Outreach</span>
                          <span>Invite Ready</span>
                          <span className="text-[11px] block font-mono">Day 4 (+72h)</span>
                        </div>
                      </div>

                      {/* Real Workspace Leads Picker */}
                      {leadLists.length > 0 && (
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 p-3 rounded-xl bg-muted/20 border border-border">
                          <div>
                            <label className="text-[11px] font-medium text-muted-foreground block mb-1">Lead List (Optional)</label>
                            <CustomSelect
                              value={selectedLeadListId}
                              onValueChange={(val) => {
                                setSelectedLeadListId(val);
                                setSelectedLeadId('');
                              }}
                              size="sm"
                              placeholder="Choose lead list..."
                              triggerClassName="bg-card border-border text-xs"
                              options={leadLists.map((l: any) => ({ value: String(l.id), label: l.name }))}
                            />
                          </div>
                          <div>
                            <label className="text-[11px] font-medium text-muted-foreground block mb-1">Select Lead</label>
                            <CustomSelect
                              value={selectedLeadId}
                              onValueChange={handleSelectWorkspaceLead}
                              size="sm"
                              placeholder={selectedLeadListId ? 'Pick a lead...' : 'Select a list first'}
                              triggerClassName="bg-card border-border text-xs"
                              options={workspaceLeads.map((l: any) => ({
                                value: String(l.id),
                                label: `${[l.first_name, l.last_name].filter(Boolean).join(' ') || l.email || l.id}${l.company ? ` — ${l.company}` : ''}`,
                              }))}
                            />
                          </div>
                        </div>
                      )}

                      <div className="space-y-3">
                        <div>
                          <label className="text-xs font-semibold text-foreground block mb-1">Prospect LinkedIn Profile URL</label>
                          <input
                            type="url"
                            value={prewarmLeadUrl}
                            onChange={(e) => setPrewarmLeadUrl(e.target.value)}
                            onBlur={() => setPrewarmLeadUrl(sanitizeProfileUrl(prewarmLeadUrl))}
                            placeholder="https://www.linkedin.com/in/prospect-handle"
                            className="w-full bg-background border border-border rounded-lg px-3 py-2 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
                          />
                        </div>

                        <div>
                          <label className="text-xs font-semibold text-foreground block mb-1">Prospect Full Name</label>
                          <input
                            type="text"
                            value={prewarmLeadName}
                            onChange={(e) => setPrewarmLeadName(e.target.value)}
                            placeholder="e.g. Sarah Connor"
                            className="w-full bg-background border border-border rounded-lg px-3 py-2 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
                          />
                        </div>

                        <button
                          type="button"
                          onClick={handleSchedulePrewarmSequence}
                          disabled={isSchedulingPrewarm}
                          className="w-full py-2.5 rounded-lg text-xs font-semibold bg-primary text-primary-foreground hover:bg-primary/90 transition-colors flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                        >
                          {isSchedulingPrewarm ? <RefreshCw size={14} className="animate-spin" /> : <Flame size={14} />}
                          <span>Enqueue {touchCount}-Touch Prewarm Sequence</span>
                          {!isPro && <Lock size={12} className="text-primary-foreground/90" />}
                        </button>
                      </div>

                      <div className="pt-3 border-t border-border/60 space-y-2">
                        <span className="text-[11px] font-semibold text-muted-foreground block">Inspect Lead Prewarm Readiness</span>
                        <div className="flex items-center gap-2">
                          <input
                            type="text"
                            value={prewarmLeadIdInput}
                            onChange={(e) => setPrewarmLeadIdInput(e.target.value)}
                            placeholder="Enter Lead ID..."
                            className="flex-1 bg-background border border-border rounded-lg px-3 py-1.5 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
                          />
                          <button
                            type="button"
                            onClick={handleCheckPrewarmStatus}
                            disabled={isCheckingPrewarmStatus}
                            className="px-3 py-1.5 rounded-lg text-xs font-semibold border border-border bg-card hover:bg-muted text-foreground transition-colors cursor-pointer"
                          >
                            {isCheckingPrewarmStatus ? <RefreshCw size={12} className="animate-spin" /> : 'Check'}
                          </button>
                        </div>

                        {prewarmStatusResult && (
                          <div className="p-2.5 bg-muted/30 rounded-lg border border-border text-xs text-foreground">
                            <div>
                              Status:{' '}
                              <span className="font-semibold text-emerald-700 dark:text-emerald-400">
                                {prewarmStatusResult.prewarm_readiness || 'READY'}
                              </span>
                            </div>
                            <div>
                              Completed touches:{' '}
                              {prewarmStatusResult.completed_touchpoints_count ?? prewarmStatusResult.completed_events ?? 0} /{' '}
                              {prewarmStatusResult.total_events || touchCount}
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                </div>

                {/* Pre-Warm Queue Table */}
                <div className="p-5 rounded-xl bg-card border border-border space-y-4">
                  <div className="flex items-center justify-between flex-wrap gap-2">
                    <div>
                      <h3 className="text-sm font-bold text-foreground flex items-center gap-1.5">
                        <Flame size={15} className="text-amber-500" />
                        <span>Active Pre-Warm Queue</span>
                      </h3>
                      <p className="text-xs text-muted-foreground mt-0.5">
                        Multi-touch profile warmups scheduled before connection outreach.
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => mutatePrewarmQueue()}
                        className="p-1.5 rounded-lg border border-border bg-card hover:bg-muted text-muted-foreground hover:text-foreground cursor-pointer"
                        aria-label="Refresh prewarm queue"
                      >
                        <RefreshCw size={13} />
                      </button>
                      <span className="text-xs text-muted-foreground font-mono">{prewarmEvents.length} touches</span>
                    </div>
                  </div>

                  {prewarmError && (
                    <div className="p-3 rounded-lg border border-destructive/30 bg-destructive/10 text-xs text-destructive flex items-center justify-between">
                      <span>Failed to load pre-warm queue: {prewarmError.message}</span>
                      <button type="button" onClick={() => mutatePrewarmQueue()} className="underline font-semibold cursor-pointer">
                        Retry
                      </button>
                    </div>
                  )}

                  <div className="overflow-x-auto rounded-xl border border-border">
                    <table className="w-full text-xs text-left">
                      <thead className="bg-muted/40 text-muted-foreground border-b border-border font-semibold">
                        <tr>
                          <th className="p-3">Prospect Target</th>
                          <th className="p-3">Touch Action</th>
                          <th className="p-3">Status</th>
                          <th className="p-3">Scheduled For</th>
                          <th className="p-3">Touch Snippet</th>
                          <th className="p-3 text-right">Actions</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border/60">
                        {prewarmLoading ? (
                          <tr>
                            <td colSpan={6} className="p-6 text-center text-muted-foreground">
                              Loading pre-warm touches...
                            </td>
                          </tr>
                        ) : prewarmEvents.length === 0 ? (
                          <tr>
                            <td colSpan={6} className="p-6 text-center text-muted-foreground">
                              No active pre-warm touchpoints enqueued. Schedule a sequence above.
                            </td>
                          </tr>
                        ) : (
                          prewarmEvents.map((evt: any) => {
                            const profileHref = safeExternalUrl(evt.metadata?.lead_url);
                            return (
                              <tr key={evt.id} className="hover:bg-muted/20 transition-colors">
                                <td className="p-3">
                                  <div className="font-semibold text-foreground">
                                    {evt.metadata?.lead_name || evt.metadata?.raw_lead_id || evt.lead_id}
                                  </div>
                                  {profileHref && (
                                    <a
                                      href={profileHref}
                                      target="_blank"
                                      rel="noreferrer noopener"
                                      className="text-[11px] text-primary hover:underline inline-flex items-center gap-1"
                                    >
                                      <span>View Profile</span>
                                      <ExternalLink size={10} />
                                    </a>
                                  )}
                                </td>
                                <td className="p-3">
                                  <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold uppercase bg-primary/10 text-primary border border-primary/20 whitespace-nowrap">
                                    {evt.action_type?.replace(/_/g, ' ')}
                                  </span>
                                </td>
                                <td className="p-3">
                                  <span
                                    className={`px-2 py-0.5 rounded-full text-[11px] font-semibold uppercase border whitespace-nowrap ${
                                      evt.status === 'completed'
                                        ? 'bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/20'
                                        : evt.status === 'cancelled' || evt.status === 'failed'
                                        ? 'bg-destructive/10 text-destructive border-destructive/20'
                                        : 'bg-amber-500/10 text-amber-700 dark:text-amber-400 border-amber-500/20'
                                    }`}
                                  >
                                    {evt.status || 'pending'}
                                  </span>
                                </td>
                                <td className="p-3 text-[11px] text-muted-foreground tabular-nums whitespace-nowrap">
                                  {evt.scheduled_for ? new Date(evt.scheduled_for).toLocaleString() : 'Immediate'}
                                </td>
                                <td className="p-3 max-w-[260px]">
                                  <p className="text-[11px] text-muted-foreground truncate">
                                    {evt.generated_comment ||
                                      (evt.action_type === 'profile_view' ? 'Stealth profile view' : 'Recent post reaction')}
                                  </p>
                                </td>
                                <td className="p-3 text-right">
                                  {evt.status !== 'completed' && evt.status !== 'cancelled' && (
                                    <button
                                      type="button"
                                      onClick={() => setConfirmCancelPrewarmId(evt.id)}
                                      disabled={cancelingPrewarmId === evt.id}
                                      className="p-1.5 rounded-lg bg-destructive/10 hover:bg-destructive/20 text-destructive transition-colors cursor-pointer disabled:opacity-50 inline-flex items-center"
                                      aria-label="Cancel prewarm event"
                                      title="Cancel Touch"
                                    >
                                      {cancelingPrewarmId === evt.id ? <RefreshCw size={12} className="animate-spin" /> : <Trash2 size={12} />}
                                    </button>
                                  )}
                                </td>
                              </tr>
                            );
                          })
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              </motion.section>
            )}

            {/* ── TAB 3: OMNICHANNEL FALLBACK ── */}
            {activeTab === 'omnichannel' && (
              <motion.section
                key="omnichannel"
                id="panel-omnichannel"
                role="tabpanel"
                aria-labelledby="tab-omnichannel"
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -6 }}
                className="space-y-6"
              >
                <div className="p-5 rounded-xl bg-card border border-border space-y-4">
                  <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-3">
                    <div>
                      <h2 className="text-sm font-bold text-foreground flex items-center gap-1.5">
                        <Radio size={16} className="text-primary" />
                        <span>Stuck LinkedIn Connection Fallback Radar</span>
                      </h2>
                      <p className="text-xs text-muted-foreground mt-0.5">
                        When LinkedIn connection requests sit unaccepted beyond your threshold, bridge to Email or InMail safely.
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                      <span className="text-xs text-muted-foreground font-medium">Threshold:</span>
                      <CustomSelect
                        value={String(fallbackDaysThreshold)}
                        onValueChange={(val) => setFallbackDaysThreshold(Number(val))}
                        size="sm"
                        className="w-48 shrink-0"
                        triggerClassName="bg-card border-border text-xs h-8 whitespace-nowrap"
                        options={[
                          { value: '5', label: '5 Days' },
                          { value: '7', label: '7 Days (Recommended)' },
                          { value: '10', label: '10 Days' },
                          { value: '14', label: '14 Days' },
                        ]}
                      />

                      <button
                        type="button"
                        onClick={handleEvaluateFallback}
                        disabled={isEvaluatingFallback}
                        className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-primary text-primary-foreground hover:bg-primary/90 transition-colors flex items-center gap-1.5 cursor-pointer disabled:opacity-50 whitespace-nowrap"
                      >
                        {isEvaluatingFallback ? <RefreshCw size={12} className="animate-spin" /> : <Filter size={12} />}
                        <span>Evaluate Stalled Invites</span>
                        {!isPro && <Lock size={11} className="text-primary-foreground/90" />}
                      </button>

                      <button
                        type="button"
                        onClick={handleExportStalledCsv}
                        className="px-3 py-1.5 rounded-lg text-xs font-semibold border border-border bg-card hover:bg-muted text-foreground transition-colors flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                      >
                        <Download size={12} />
                        <span>Export CSV</span>
                      </button>
                    </div>
                  </div>

                  <div className="overflow-x-auto rounded-xl border border-border">
                    <table className="w-full text-xs text-left">
                      <thead className="bg-muted/40 text-muted-foreground border-b border-border font-semibold">
                        <tr>
                          <th className="p-3">Prospect &amp; Company</th>
                          <th className="p-3">Days Pending</th>
                          <th className="p-3">Recommended Channel</th>
                          <th className="p-3 text-right">Action</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border/60">
                        {evaluatedLeads.length === 0 ? (
                          <tr>
                            <td colSpan={4} className="p-6 text-center text-muted-foreground">
                              No connection requests stalled beyond {fallbackDaysThreshold} days. Click "Evaluate Stalled Invites" to scan.
                            </td>
                          </tr>
                        ) : (
                          evaluatedLeads.map((lead) => {
                            const isBlocked = Boolean(lead.is_suppressed || lead.recommended_channel === 'suppressed');
                            return (
                              <tr key={lead.lead_id} className="hover:bg-muted/20 transition-colors">
                                <td className="p-3">
                                  <div className="font-semibold text-foreground">
                                    {lead.name || [lead.first_name, lead.last_name].filter(Boolean).join(' ') || 'Prospect'}
                                  </div>
                                  <div className="text-[11px] text-muted-foreground">{lead.company || 'Unknown Company'}</div>
                                </td>
                                <td className="p-3">
                                  <span className="px-2 py-0.5 rounded-md text-[11px] font-mono font-semibold bg-amber-500/10 text-amber-700 dark:text-amber-400 border border-amber-500/20">
                                    {lead.days_pending} days
                                  </span>
                                </td>
                                <td className="p-3">
                                  {isBlocked ? (
                                    <span className="inline-flex items-center gap-1 text-[11px] font-semibold uppercase px-2 py-0.5 rounded-full bg-destructive/10 text-destructive border border-destructive/20">
                                      Suppressed (Blocked)
                                    </span>
                                  ) : (
                                    <span className="inline-flex items-center gap-1 text-[11px] font-semibold uppercase px-2 py-0.5 rounded-full bg-blue-500/10 text-blue-700 dark:text-blue-400 border border-blue-500/20">
                                      <Mail size={10} />
                                      <span>{lead.recommended_channel}</span>
                                    </span>
                                  )}
                                </td>
                                <td className="p-3 text-right">
                                  <button
                                    type="button"
                                    onClick={() => handleExecuteFallback(lead)}
                                    disabled={isBlocked || executingFallbackId === lead.lead_id}
                                    className="px-2.5 py-1 rounded-lg text-xs font-semibold bg-primary/15 text-primary hover:bg-primary/25 border border-primary/30 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed inline-flex items-center gap-1"
                                  >
                                    {executingFallbackId === lead.lead_id ? (
                                      <RefreshCw size={11} className="animate-spin" />
                                    ) : (
                                      <Send size={11} />
                                    )}
                                    <span>{isBlocked ? 'Blocked (DNC)' : 'Cascade Now'}</span>
                                  </button>
                                </td>
                              </tr>
                            );
                          })
                        )}
                      </tbody>
                    </table>
                  </div>

                  {/* Persistent Fallback Audit Stream */}
                  <div className="pt-3 border-t border-border/60 space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-bold text-foreground">Fallback Audit Stream</span>
                      {omnichannelLogsError && (
                        <button type="button" onClick={() => mutateOmnichannelLogs()} className="text-[11px] text-destructive underline cursor-pointer">
                          Retry Logs
                        </button>
                      )}
                    </div>
                    {executedLogs.length === 0 ? (
                      <p className="text-xs text-muted-foreground py-2">No fallback cascades executed yet in this workspace.</p>
                    ) : (
                      <div className="space-y-1.5 max-h-48 overflow-y-auto custom-scrollbar">
                        {executedLogs.map((log: any) => (
                          <div key={log.id} className="p-2.5 bg-muted/30 rounded-lg border border-border/60 flex items-center justify-between gap-2 text-xs">
                            <div className="flex items-center gap-2 min-w-0">
                              <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 shrink-0" />
                              <span className="font-semibold text-foreground truncate">{log.lead_name || log.lead_id}</span>
                              <span className="text-[11px] text-muted-foreground uppercase">
                                {(log.original_channel || 'linkedin').toUpperCase()} &rarr; {(log.target_channel || 'email').toUpperCase()}
                              </span>
                            </div>
                            <div className="flex items-center gap-2 text-[11px] text-muted-foreground font-mono shrink-0">
                              <span>{log.trigger_reason || 'fallback'}</span>
                              <span>•</span>
                              <span>{log.created_at ? new Date(log.created_at).toLocaleTimeString() : log.timestamp || ''}</span>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              </motion.section>
            )}
          </AnimatePresence>
        </div>
      </div>

      {/* Edit / Reschedule Post Modal */}
      {editingPost && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="edit-post-title"
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-background/80 backdrop-blur-xs"
          onClick={(e) => {
            if (e.target === e.currentTarget) setEditingPost(null);
          }}
        >
          <div className="w-full max-w-lg bg-card border border-border rounded-xl shadow-2xl overflow-hidden">
            <div className="px-5 py-4 border-b border-border flex items-center justify-between bg-muted/20">
              <h2 id="edit-post-title" className="text-sm font-bold text-foreground">
                Edit or Reschedule Post
              </h2>
              <button
                type="button"
                aria-label="Close post editor"
                onClick={() => setEditingPost(null)}
                className="p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted cursor-pointer"
              >
                <X size={16} />
              </button>
            </div>
            <div className="p-5 space-y-4">
              <div>
                <label className="text-xs font-semibold text-foreground block mb-1.5">Post Copy</label>
                <textarea
                  rows={8}
                  value={editPostBody}
                  onChange={(e) => setEditPostBody(e.target.value)}
                  className="w-full bg-background border border-border rounded-lg p-3 text-xs text-foreground focus:outline-none focus:border-primary resize-none"
                />
              </div>
              <div>
                <label className="text-xs font-semibold text-foreground block mb-1.5">Scheduled Publish Time (Local)</label>
                <input
                  type="datetime-local"
                  value={editPostScheduledAt}
                  min={formatLocalDateTimeMin()}
                  onChange={(e) => setEditPostScheduledAt(e.target.value)}
                  className="w-full bg-background border border-border rounded-lg px-3 py-2 text-xs text-foreground focus:outline-none focus:border-primary"
                />
              </div>
            </div>
            <div className="px-5 py-3.5 border-t border-border bg-muted/20 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setEditingPost(null)}
                className="px-3.5 py-1.5 text-xs font-semibold text-muted-foreground hover:text-foreground cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isSavingPostEdit}
                onClick={() => handleSavePostEdit(editingPost.status === 'failed' || editingPost.status === 'draft')}
                className="px-4 py-1.5 rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 text-xs font-semibold cursor-pointer disabled:opacity-50"
              >
                {isSavingPostEdit ? 'Saving...' : editingPost.status === 'failed' ? 'Save & Retry' : 'Save Schedule'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete Scheduled Post Confirm */}
      <ConfirmModal
        isOpen={Boolean(confirmDeletePostId)}
        onClose={() => setConfirmDeletePostId(null)}
        onConfirm={() => {
          if (confirmDeletePostId) executeDeletePost(confirmDeletePostId);
        }}
        title="Remove Scheduled Post"
        message="Are you sure you want to remove this scheduled post from the publication queue?"
        confirmText="Remove Post"
        cancelText="Keep Post"
      />

      {/* Cancel Prewarm Event Confirm */}
      <ConfirmModal
        isOpen={Boolean(confirmCancelPrewarmId)}
        onClose={() => setConfirmCancelPrewarmId(null)}
        onConfirm={() => {
          if (confirmCancelPrewarmId) executeCancelPrewarmEvent(confirmCancelPrewarmId);
        }}
        title="Cancel Pre-Warm Touchpoint"
        message="Are you sure you want to cancel this pending pre-warm touchpoint?"
        confirmText="Cancel Touch"
        cancelText="Keep Touch"
      />
    </div>
  );
}

export default EleInEngagementStudio;
