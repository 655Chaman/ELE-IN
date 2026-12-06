import { useState, useMemo, useEffect, useRef } from 'react';
import useSWR, { mutate } from 'swr';
import {
  Search, Plus, Paperclip, Sparkles, MessageSquare, PanelLeftClose, PanelLeftOpen,
  Home, ChevronRight, Check, Copy, RefreshCw, AlertTriangle, Square, Trash2, BookOpen
} from 'lucide-react';
import { toast } from 'sonner';
import { fetcher, fetchWithAuth } from '@/lib/apiClient';
import { friendlyToast } from '../../components/FriendlyError';
import { ElesiumLogo } from '@/components/ElesiumLogo';
import { CustomSelect } from '@/components/ui/select';
import { ConfirmModal } from '@/components/ConfirmModal';
import { useAuth } from '@/lib/AuthContext';
import { useWorkspace } from '@/contexts/WorkspaceContext';

const API_BASE = '/api/elein/inbox';

interface ConversationLead {
  id: string;
  sender_name: string;
  company_name: string;
  kdm_first: string;
  job_title: string;
  company_description: string;
  status: string;
  last_message?: string;
  isCustom?: boolean;
  isPreviewOnly?: boolean;
}

interface HistoryRecord {
  id: string;
  prospect_message: string;
  ai_draft: string;
  channel: string;
  objection_type: string;
  created_at: string;
  error?: string;
}

const PREVIEW_SCENARIO: ConversationLead = {
  id: 'preview-sample-thread',
  sender_name: 'Elena Rostova',
  company_name: 'FinPulse Labs',
  kdm_first: 'Elena',
  job_title: 'VP of Product',
  company_description: 'Sample preview scenario (local only, does not bill workspace credits).',
  status: 'PREVIEW_SAMPLE',
  last_message: 'We are locked into another vendor until Q3. Can we revisit in a few months?',
  isPreviewOnly: true,
};

function getCustomChatsKey(wsId?: string | null) {
  return `elein_chat_custom_threads:${wsId || 'default'}`;
}

function getLocalHistoryKey(wsId?: string | null) {
  return `elein_chat_local_history:${wsId || 'default'}`;
}

export function ChatInterface() {
  const { user } = useAuth();
  const { workspaces, activeWorkspaceId } = useWorkspace();
  const currentWorkspaceName = workspaces.find((w) => w.id === activeWorkspaceId)?.name || 'Workspace';
  const currentUserName =
    user?.user_metadata?.first_name ||
    user?.user_metadata?.name ||
    (user?.email ? user.email.split('@')[0] : null) ||
    'Workspace Operator';

  const [isSidebarOpen, setIsSidebarOpen] = useState(true);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [selectedLeadId, setSelectedLeadId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [showPreviewSample, setShowPreviewSample] = useState(false);

  const [customChats, setCustomChats] = useState<ConversationLead[]>([]);
  const [localHistory, setLocalHistory] = useState<Record<string, HistoryRecord[]>>({});
  const [showContextBar, setShowContextBar] = useState(false);

  const [inputText, setInputText] = useState('');
  const [isDrafting, setIsDrafting] = useState(false);
  const [streamingDraft, setStreamingDraft] = useState('');
  const [streamingPrompt, setStreamingPrompt] = useState('');
  const [channel, setChannel] = useState('email');
  const [objectionType, setObjectionType] = useState('none');
  const [selectedAssetId, setSelectedAssetId] = useState('');
  const [selectedModel, setSelectedModel] = useState('');
  const [confirmClearId, setConfirmClearId] = useState<string | null>(null);

  // Editable custom context fields for ad-hoc chats
  const [customName, setCustomName] = useState('');
  const [customCompany, setCustomCompany] = useState('');
  const [customRole, setCustomRole] = useState('');

  const isDraftingRef = useRef(false);
  const abortControllerRef = useRef<AbortController | null>(null);

  // Real workspace threads
  const {
    data: threadsData,
    error: threadsError,
    isLoading: threadsLoading,
    mutate: mutateThreads,
  } = useSWR<any[]>(
    activeWorkspaceId ? ['/api/elein/inbox/threads', activeWorkspaceId] : '/api/elein/inbox/threads',
    (k: any) => fetcher(Array.isArray(k) ? k[0] : k),
    { revalidateOnFocus: false, shouldRetryOnError: false }
  );

  // Ready Knowledge Docs for grounding
  const { data: kbAssetsData } = useSWR<any[]>(
    activeWorkspaceId ? ['/api/assets/knowledge/assets', activeWorkspaceId] : '/api/assets/knowledge/assets',
    (k: any) => fetcher(Array.isArray(k) ? k[0] : k),
    { revalidateOnFocus: false, shouldRetryOnError: false }
  );
  const readyKbAssets = useMemo(
    () => (Array.isArray(kbAssetsData) ? kbAssetsData.filter((a: any) => a.status === 'ready' || a.status === 'completed') : []),
    [kbAssetsData]
  );

  // Load workspace-scoped custom chats & local history cleanly on workspace change
  useEffect(() => {
    abortControllerRef.current?.abort();
    isDraftingRef.current = false;
    setIsDrafting(false);
    setStreamingDraft('');
    setStreamingPrompt('');
    setSelectedLeadId(null);
    setShowPreviewSample(false);
    setInputText('');

    try {
      const savedChats = localStorage.getItem(getCustomChatsKey(activeWorkspaceId));
      setCustomChats(savedChats ? JSON.parse(savedChats) : []);
    } catch {
      setCustomChats([]);
    }

    try {
      const savedHist = localStorage.getItem(getLocalHistoryKey(activeWorkspaceId));
      setLocalHistory(savedHist ? JSON.parse(savedHist) : {});
    } catch {
      setLocalHistory({});
    }
  }, [activeWorkspaceId]);

  const persistCustomChats = (next: ConversationLead[]) => {
    setCustomChats(next);
    try {
      localStorage.setItem(getCustomChatsKey(activeWorkspaceId), JSON.stringify(next));
    } catch {
      // ignore quota errors
    }
  };

  const persistLocalHistory = (next: Record<string, HistoryRecord[]>) => {
    setLocalHistory(next);
    try {
      localStorage.setItem(getLocalHistoryKey(activeWorkspaceId), JSON.stringify(next));
    } catch {
      // ignore quota errors
    }
  };

  const serverLeads: ConversationLead[] = useMemo(() => {
    if (!Array.isArray(threadsData)) return [];
    return threadsData.map((t: any, idx: number) => ({
      id: String(t.lead_id || t.thread_key || `thread-${idx}`),
      sender_name: t.sender_name || 'Prospect',
      company_name: t.lead_company || t.company || t.sender_name || 'Prospect Company',
      kdm_first: (t.sender_name || 'Prospect').split(' ')[0],
      job_title: t.lead_title || t.job_title || t.title || 'Decision Maker',
      company_description: t.last_message ? `Latest message: "${t.last_message}"` : 'Active prospect thread',
      status: t.deal_stage || 'NEW_REPLY',
      last_message: t.last_message,
    }));
  }, [threadsData]);

  const allLeads = useMemo(() => {
    const combined = [...customChats, ...serverLeads];
    if (showPreviewSample) combined.push(PREVIEW_SCENARIO);
    return combined;
  }, [customChats, serverLeads, showPreviewSample]);

  const filteredLeads = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return allLeads;
    return allLeads.filter(
      (lead) =>
        (lead.company_name || '').toLowerCase().includes(q) ||
        (lead.kdm_first || '').toLowerCase().includes(q) ||
        (lead.sender_name || '').toLowerCase().includes(q)
    );
  }, [allLeads, searchQuery]);

  const selectedLead = allLeads.find((l) => l.id === selectedLeadId) || null;

  // Fetch thread messages for real server leads
  const threadMessagesKey =
    selectedLead && !selectedLead.isCustom && !selectedLead.isPreviewOnly
      ? [
          `/api/elein/inbox/threads/${encodeURIComponent(selectedLead.sender_name)}?lead_id=${encodeURIComponent(
            selectedLead.id
          )}`,
          activeWorkspaceId,
        ]
      : null;

  const {
    data: serverThreadMessages,
    error: threadMessagesError,
    mutate: mutateThreadMessages,
  } = useSWR<any[]>(
    threadMessagesKey,
    (k: any) => fetcher(Array.isArray(k) ? k[0] : k),
    { revalidateOnFocus: false, shouldRetryOnError: false }
  );

  const activeHistory: HistoryRecord[] = useMemo(() => {
    if (!selectedLead) return [];
    const local = localHistory[selectedLead.id] || [];
    const serverRecords: HistoryRecord[] = (Array.isArray(serverThreadMessages) ? serverThreadMessages : [])
      .map((m: any) => ({
        id: m.id || `srv-${Math.random().toString(36).slice(2, 8)}`,
        prospect_message: m.direction === 'inbound' ? m.message_text : '',
        ai_draft: m.direction === 'outbound' ? m.message_text : '',
        channel: m.channel || 'email',
        objection_type: 'none',
        created_at: m.created_at || new Date().toISOString(),
      }))
      .filter((r) => r.prospect_message || r.ai_draft);

    return [...serverRecords, ...local];
  }, [selectedLead, serverThreadMessages, localHistory]);

  // Escape stops active streaming or closes confirm modal
  useEffect(() => {
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (confirmClearId) {
        setConfirmClearId(null);
      } else if (isDraftingRef.current) {
        abortControllerRef.current?.abort();
        isDraftingRef.current = false;
        setIsDrafting(false);
        toast.info('Generation stopped.');
      }
    };
    window.addEventListener('keydown', handleEsc);
    return () => window.removeEventListener('keydown', handleEsc);
  }, [confirmClearId]);

  const handleStartNewCustomChat = () => {
    const id = `custom-${Date.now()}`;
    const newChat: ConversationLead = {
      id,
      sender_name: 'Custom Prospect',
      company_name: `Ad-Hoc Draft #${customChats.length + 1}`,
      kdm_first: 'Prospect',
      job_title: 'Decision Maker',
      company_description: 'Custom reply drafting session grounded in your workspace Knowledge Base.',
      status: 'CUSTOM_DRAFT',
      isCustom: true,
    };
    persistCustomChats([newChat, ...customChats]);
    setSelectedLeadId(id);
    setCustomName('');
    setCustomCompany('');
    setCustomRole('');
    setInputText('');
    setShowContextBar(true);
  };

  const handleApplyCustomProfile = () => {
    if (!selectedLead?.isCustom) return;
    const next = customChats.map((c) => {
      if (c.id !== selectedLead.id) return c;
      const cleanName = customName.trim() || 'Prospect';
      const cleanComp = customCompany.trim() || c.company_name;
      const cleanRole = customRole.trim() || c.job_title;
      return {
        ...c,
        sender_name: cleanName,
        kdm_first: cleanName.split(' ')[0],
        company_name: cleanComp,
        job_title: cleanRole,
      };
    });
    persistCustomChats(next);
    toast.success('Updated prospect context for this draft.');
  };

  const handleCopy = (id: string, text: string) => {
    navigator.clipboard.writeText(text);
    setCopiedId(id);
    toast.success('Draft copied to clipboard!');
    setTimeout(() => setCopiedId(null), 2000);
  };

  const runDraftGeneration = async (promptMessage: string) => {
    if (!selectedLead || !promptMessage.trim() || isDraftingRef.current) return;

    if (selectedLead.isPreviewOnly) {
      const sampleReply = `Hi Elena,\n\nTotally respect existing commitments through Q3. Most VP of Product teams we speak with set up a lightweight pilot sandbox 45 days before renewal so engineering has zero migration scramble when contracts open up.\n\nWant me to circle back early Q3 or send a 2-minute architecture overview now?`;
      const record: HistoryRecord = {
        id: `prev-${Date.now()}`,
        prospect_message: promptMessage,
        ai_draft: sampleReply,
        channel,
        objection_type: objectionType,
        created_at: new Date().toISOString(),
      };
      persistLocalHistory({
        ...localHistory,
        [selectedLead.id]: [...(localHistory[selectedLead.id] || []), record],
      });
      setInputText('');
      toast.success('Preview reply generated (no credits consumed).');
      return;
    }

    isDraftingRef.current = true;
    setIsDrafting(true);
    setStreamingPrompt(promptMessage);
    setStreamingDraft('');

    const controller = new AbortController();
    abortControllerRef.current = controller;

    // Include recent conversation history + current prompt
    const priorMessages = activeHistory.slice(-6).flatMap((r) => {
      const msgs: Array<{ message_text: string; direction: string }> = [];
      if (r.prospect_message) msgs.push({ message_text: r.prospect_message, direction: 'inbound' });
      if (r.ai_draft && !r.error) msgs.push({ message_text: r.ai_draft, direction: 'outbound' });
      return msgs;
    });
    priorMessages.push({ message_text: promptMessage, direction: 'inbound' });

    try {
      const res = await fetchWithAuth(`${API_BASE}/ai-suggest`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          sender_name: currentUserName,
          channel,
          intent: objectionType,
          knowledge_asset_id: selectedAssetId || undefined,
          ai_model: selectedModel || undefined,
          thread_messages: priorMessages,
          lead_profile: {
            company_name: selectedLead.company_name,
            kdm_first: selectedLead.kdm_first,
            job_title: selectedLead.job_title,
            company_description: selectedLead.company_description,
          },
          campaign_context: '',
        }),
      });

      if (!res.ok) {
        const errJson = await res.json().catch(() => null);
        throw new Error(errJson?.detail || `Failed to generate AI draft (HTTP ${res.status})`);
      }

      const reader = res.body?.getReader();
      const decoder = new TextDecoder();
      let draftText = '';

      if (reader) {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            const tail = decoder.decode();
            if (tail) draftText += tail;
            break;
          }
          const chunk = decoder.decode(value, { stream: true });
          draftText += chunk;
          setStreamingDraft(draftText);
        }
      }

      const cleanedDraft = draftText.trim();
      const isStreamError =
        !cleanedDraft ||
        cleanedDraft.startsWith('AI Error:') ||
        cleanedDraft.startsWith('ERROR:');

      if (isStreamError) {
        throw new Error(cleanedDraft || 'AI service returned an empty draft.');
      }

      const newRecord: HistoryRecord = {
        id: `draft-${Date.now()}`,
        prospect_message: promptMessage,
        ai_draft: cleanedDraft,
        channel,
        objection_type: objectionType,
        created_at: new Date().toISOString(),
      };

      persistLocalHistory({
        ...localHistory,
        [selectedLead.id]: [...(localHistory[selectedLead.id] || []), newRecord],
      });
      setInputText('');
      mutate('/api/elein/billing/credits/balance');
      mutate('/api/elein/workspaces/billing');
      toast.success('AI reply draft generated!');
    } catch (err: any) {
      if (err?.name !== 'AbortError') {
        friendlyToast('Message drafting failed. Please inspect settings and try again.', err);
      }
    } finally {
      isDraftingRef.current = false;
      abortControllerRef.current = null;
      setIsDrafting(false);
      setStreamingDraft('');
      setStreamingPrompt('');
    }
  };

  const handleStopGeneration = () => {
    abortControllerRef.current?.abort();
    isDraftingRef.current = false;
    setIsDrafting(false);
    setStreamingDraft('');
    setStreamingPrompt('');
    toast.info('Draft generation stopped.');
  };

  const handleConfirmClearChat = () => {
    if (!confirmClearId) return;
    const nextHist = { ...localHistory };
    delete nextHist[confirmClearId];
    persistLocalHistory(nextHist);

    if (customChats.some((c) => c.id === confirmClearId)) {
      persistCustomChats(customChats.filter((c) => c.id !== confirmClearId));
      if (selectedLeadId === confirmClearId) setSelectedLeadId(null);
    }
    if (confirmClearId === PREVIEW_SCENARIO.id) {
      setShowPreviewSample(false);
      if (selectedLeadId === PREVIEW_SCENARIO.id) setSelectedLeadId(null);
    }
    setConfirmClearId(null);
    toast.success('Conversation history cleared.');
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      runDraftGeneration(inputText);
    }
  };

  return (
    <div className="flex h-full min-h-full w-full bg-background text-foreground overflow-hidden text-sm font-sans">
      {/* ─── SECONDARY SIDEBAR: CONVERSATIONS (CONGRUENT WITH KNOWLEDGE & SETTINGS) ─── */}
      <aside
        className={`${
          isSidebarOpen ? 'w-[260px] flex' : 'w-0 overflow-hidden border-none hidden'
        } md:flex flex-col bg-sidebar border-r border-sidebar-border shrink-0 transition-all duration-200 ${
          !isSidebarOpen ? 'md:w-0 md:overflow-hidden md:border-none' : ''
        }`}
      >
        <div className="h-[56px] flex items-center justify-between px-4 border-b border-sidebar-border shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <ElesiumLogo size={16} />
            <div className="flex flex-col min-w-0">
              <span className="font-semibold text-[13px] tracking-widest uppercase text-sidebar-foreground truncate">
                AI Copilot
              </span>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setIsSidebarOpen(false)}
            aria-label="Collapse conversations panel"
            className="text-sidebar-foreground/75 hover:text-sidebar-foreground p-1 rounded-md hover:bg-sidebar-accent/40 transition-colors cursor-pointer"
          >
            <PanelLeftClose size={16} />
          </button>
        </div>

        <div className="p-3 space-y-3 shrink-0">
          <button
            type="button"
            onClick={handleStartNewCustomChat}
            className="w-full flex items-center justify-center gap-2 py-2 bg-primary text-primary-foreground hover:bg-primary/90 rounded-lg text-xs font-semibold transition-colors cursor-pointer shadow-xs"
          >
            <Plus size={14} />
            <span>New Custom Draft</span>
          </button>

          <div className="relative">
            <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
            <input
              type="text"
              placeholder="Search conversations..."
              aria-label="Search conversations"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="w-full bg-background border border-border rounded-lg py-1.5 pl-9 pr-3 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none focus:border-primary"
            />
          </div>
        </div>

        <div className="flex-1 overflow-y-auto custom-scrollbar px-2 space-y-1 pb-4">
          {threadsLoading ? (
            <div className="space-y-2 px-2 py-2">
              {[0, 1, 2].map((i) => (
                <div key={i} className="h-12 rounded-lg bg-muted/50 motion-safe:animate-pulse" />
              ))}
            </div>
          ) : filteredLeads.length === 0 ? (
            <div className="text-center text-xs text-muted-foreground py-6 px-3 space-y-2">
              <p>No active inbox threads in this workspace yet.</p>
              <button
                type="button"
                onClick={() => {
                  setShowPreviewSample(true);
                  setSelectedLeadId(PREVIEW_SCENARIO.id);
                }}
                className="text-primary hover:underline font-medium cursor-pointer"
              >
                Load sample preview
              </button>
            </div>
          ) : (
            filteredLeads.map((lead) => (
              <button
                key={lead.id}
                type="button"
                onClick={() => setSelectedLeadId(lead.id)}
                className={`w-full flex items-center gap-3 px-3 py-2 rounded-lg text-left transition-colors cursor-pointer ${
                  selectedLeadId === lead.id
                    ? 'bg-sidebar-accent text-sidebar-foreground font-semibold'
                    : 'text-sidebar-foreground/80 hover:bg-sidebar-accent/40 hover:text-sidebar-foreground'
                }`}
              >
                <MessageSquare size={14} className={`shrink-0 ${selectedLeadId === lead.id ? 'text-primary' : ''}`} />
                <div className="flex flex-col truncate w-full">
                  <span className="truncate text-xs">{lead.company_name}</span>
                  <span className="text-[11px] text-muted-foreground truncate">
                    {lead.kdm_first} • {lead.job_title}
                  </span>
                </div>
              </button>
            ))
          )}
        </div>
      </aside>

      {/* ─── MAIN CHAT & DRAFTING CANVAS ─── */}
      <div className="flex-1 min-w-0 bg-background flex flex-col relative overflow-hidden">
        {/* Top Bar (h-[56px] Congruent) */}
        <header className="h-[56px] border-b border-sidebar-border bg-sidebar/30 backdrop-blur-xs px-5 flex items-center justify-between gap-3 shrink-0 z-10">
          <div className="flex items-center gap-2 min-w-0">
            {!isSidebarOpen && (
              <button
                type="button"
                onClick={() => setIsSidebarOpen(true)}
                aria-label="Open conversations panel"
                className="p-1.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-muted transition-colors cursor-pointer shrink-0"
              >
                <PanelLeftOpen size={16} />
              </button>
            )}
            <Home size={12} className="text-muted-foreground shrink-0 hidden sm:inline" />
            <ChevronRight size={12} className="text-muted-foreground/50 shrink-0 hidden sm:inline" />
            <span className="text-xs font-medium text-muted-foreground truncate hidden sm:inline">
              {currentWorkspaceName}
            </span>
            <ChevronRight size={12} className="text-muted-foreground/50 shrink-0 hidden sm:inline" />
            <h1 className="text-xs font-semibold text-foreground truncate">
              {selectedLead ? `${selectedLead.company_name} (${selectedLead.kdm_first})` : 'AI Reply Copilot'}
            </h1>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <CustomSelect
              value={channel}
              onValueChange={setChannel}
              size="sm"
              className="w-24 sm:w-28"
              triggerClassName="bg-card border-border text-xs rounded-lg px-2.5 py-1.5 h-8 text-foreground"
              options={[
                { value: 'email', label: 'Email' },
                { value: 'linkedin', label: 'LinkedIn' },
              ]}
            />
            <CustomSelect
              value={objectionType}
              onValueChange={setObjectionType}
              size="sm"
              className="w-32 sm:w-36"
              triggerClassName="bg-card border-border text-xs rounded-lg px-2.5 py-1.5 h-8 text-foreground"
              options={[
                { value: 'none', label: 'No Objection' },
                { value: 'timing', label: 'Timing' },
                { value: 'competitor', label: 'Competitor' },
                { value: 'price', label: 'Price' },
                { value: 'not_interested', label: 'Not Interested' },
              ]}
            />
            {selectedLead && (
              <button
                type="button"
                onClick={() => setConfirmClearId(selectedLead.id)}
                aria-label="Clear or remove conversation"
                title="Clear conversation"
                className="p-1.5 rounded-lg border border-border bg-card hover:bg-muted text-muted-foreground hover:text-destructive cursor-pointer"
              >
                <Trash2 size={14} />
              </button>
            )}
          </div>
        </header>

        {threadsError && (
          <div className="mx-6 mt-4 p-3 rounded-xl border border-destructive/30 bg-destructive/10 flex items-center justify-between gap-3 text-xs text-destructive shrink-0">
            <span className="flex items-center gap-2">
              <AlertTriangle size={14} />
              <span>Failed to load workspace inbox threads: {threadsError.message}</span>
            </span>
            <button
              type="button"
              onClick={() => mutateThreads()}
              className="px-2.5 py-1 rounded border border-destructive/30 bg-card text-foreground font-semibold cursor-pointer flex items-center gap-1"
            >
              <RefreshCw size={11} />
              <span>Retry</span>
            </button>
          </div>
        )}

        {selectedLead ? (
          <>
            <div className="flex-1 overflow-y-auto custom-scrollbar px-5 sm:px-8 py-6">
              <div className="max-w-[820px] mx-auto space-y-5">
                {/* Lead Intelligence Card */}
                <div className="bg-card border border-border rounded-xl p-4 text-xs leading-relaxed shadow-xs space-y-2">
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <span className="font-bold text-foreground">
                      {selectedLead.company_name} • {selectedLead.kdm_first} ({selectedLead.job_title})
                    </span>
                    <span className="px-2 py-0.5 rounded-full bg-muted border border-border text-[11px] font-semibold uppercase text-muted-foreground">
                      {selectedLead.isPreviewOnly
                        ? 'Preview (No Credits)'
                        : selectedLead.isCustom
                        ? 'Custom Draft'
                        : selectedLead.status.replace(/_/g, ' ')}
                    </span>
                  </div>
                  <p className="text-muted-foreground">{selectedLead.company_description}</p>

                  {selectedLead.isCustom && (
                    <div className="pt-2 border-t border-border/60 grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1fr)_auto] gap-2">
                      <input
                        type="text"
                        value={customName}
                        onChange={(e) => setCustomName(e.target.value)}
                        placeholder="Prospect name"
                        className="bg-background border border-border rounded-lg px-2.5 py-1.5 text-xs"
                      />
                      <input
                        type="text"
                        value={customCompany}
                        onChange={(e) => setCustomCompany(e.target.value)}
                        placeholder="Company"
                        className="bg-background border border-border rounded-lg px-2.5 py-1.5 text-xs"
                      />
                      <input
                        type="text"
                        value={customRole}
                        onChange={(e) => setCustomRole(e.target.value)}
                        placeholder="Job title"
                        className="bg-background border border-border rounded-lg px-2.5 py-1.5 text-xs"
                      />
                      <button
                        type="button"
                        onClick={handleApplyCustomProfile}
                        className="px-3 py-1.5 rounded-lg bg-muted hover:bg-muted/80 text-foreground text-xs font-semibold whitespace-nowrap cursor-pointer"
                      >
                        Apply Context
                      </button>
                    </div>
                  )}
                </div>

                {threadMessagesError && (
                  <div className="p-3 rounded-xl border border-destructive/30 bg-destructive/10 text-xs text-destructive flex items-center justify-between">
                    <span>Could not load thread history: {threadMessagesError.message}</span>
                    <button type="button" onClick={() => mutateThreadMessages()} className="underline font-semibold cursor-pointer">
                      Retry
                    </button>
                  </div>
                )}

                {/* History & Streamed Bubbles */}
                {activeHistory.length === 0 && !isDrafting ? (
                  <div className="p-8 text-center border border-dashed border-border rounded-xl bg-muted/10 space-y-2">
                    <MessageSquare size={24} className="mx-auto text-muted-foreground/50" />
                    <p className="text-xs text-muted-foreground">
                      Paste a prospect message below to stream an objection-aware AI reply draft.
                    </p>
                  </div>
                ) : (
                  <>
                    {activeHistory.map((msg) => (
                      <div key={msg.id} className="space-y-4">
                        {msg.prospect_message && (
                          <div className="flex justify-end">
                            <div className="bg-muted/80 border border-border text-foreground px-4 py-3 rounded-xl max-w-[85%] whitespace-pre-wrap leading-relaxed shadow-xs text-xs">
                              {msg.prospect_message}
                            </div>
                          </div>
                        )}

                        {msg.ai_draft && (
                          <div className="flex justify-start items-start gap-3">
                            <div className="w-8 h-8 rounded-lg bg-primary/10 flex items-center justify-center border border-primary/20 shrink-0 mt-0.5 text-primary">
                              <ElesiumLogo size={14} />
                            </div>
                            <div className="flex flex-col items-start max-w-[85%] relative group">
                              <div className="bg-card border border-border text-foreground px-4 py-3 rounded-xl whitespace-pre-wrap leading-relaxed shadow-xs text-xs">
                                {msg.ai_draft}
                              </div>
                              <div className="flex flex-wrap items-center gap-2 mt-2">
                                <span className="text-[11px] text-muted-foreground bg-muted px-2 py-0.5 rounded border border-border uppercase font-mono">
                                  {msg.channel}
                                </span>
                                {msg.objection_type && msg.objection_type !== 'none' && (
                                  <span className="text-[11px] text-muted-foreground bg-muted/60 px-2 py-0.5 rounded border border-border uppercase font-mono">
                                    Obj: {msg.objection_type}
                                  </span>
                                )}
                                <button
                                  type="button"
                                  onClick={() => handleCopy(msg.id, msg.ai_draft)}
                                  className="text-[11px] text-muted-foreground bg-muted hover:text-foreground px-2 py-0.5 rounded border border-border uppercase flex items-center gap-1 cursor-pointer"
                                >
                                  {copiedId === msg.id ? (
                                    <>
                                      <Check size={10} className="text-emerald-500" />
                                      <span className="text-emerald-600 dark:text-emerald-400 font-semibold">Copied</span>
                                    </>
                                  ) : (
                                    <>
                                      <Copy size={10} />
                                      <span>Copy Draft</span>
                                    </>
                                  )}
                                </button>
                                {msg.prospect_message && (
                                  <button
                                    type="button"
                                    disabled={isDrafting}
                                    onClick={() => runDraftGeneration(msg.prospect_message)}
                                    className="text-[11px] text-muted-foreground bg-muted hover:text-foreground px-2 py-0.5 rounded border border-border uppercase flex items-center gap-1 cursor-pointer disabled:opacity-50"
                                  >
                                    <RefreshCw size={10} />
                                    <span>Regenerate</span>
                                  </button>
                                )}
                              </div>
                            </div>
                          </div>
                        )}
                      </div>
                    ))}

                    {isDrafting && (
                      <div className="space-y-4">
                        {streamingPrompt && (
                          <div className="flex justify-end">
                            <div className="bg-muted/80 border border-border text-foreground px-4 py-3 rounded-xl max-w-[85%] whitespace-pre-wrap leading-relaxed text-xs">
                              {streamingPrompt}
                            </div>
                          </div>
                        )}
                        <div className="flex justify-start items-start gap-3">
                          <div className="w-8 h-8 rounded-lg bg-primary/10 flex items-center justify-center border border-primary/20 shrink-0 mt-0.5 text-primary">
                            <ElesiumLogo size={14} />
                          </div>
                          <div className="bg-card border border-primary/30 text-foreground px-4 py-3 rounded-xl max-w-[85%] whitespace-pre-wrap leading-relaxed text-xs">
                            {streamingDraft || 'Thinking...'}
                          </div>
                        </div>
                      </div>
                    )}
                  </>
                )}
              </div>
            </div>

            {/* Composer */}
            <div className="p-4 sm:p-5 shrink-0 bg-background border-t border-border/60">
              <div className="max-w-[820px] mx-auto space-y-2.5">
                {showContextBar && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 p-3 rounded-xl border border-border bg-muted/20">
                    <div>
                      <label className="text-[11px] font-semibold text-muted-foreground flex items-center gap-1 mb-1">
                        <BookOpen size={11} /> Ground in Knowledge Document
                      </label>
                      <CustomSelect
                        value={selectedAssetId}
                        onValueChange={setSelectedAssetId}
                        size="sm"
                        triggerClassName="bg-card border-border text-xs h-8"
                        options={[
                          { value: '', label: 'All Ready Knowledge Docs (Auto)' },
                          ...readyKbAssets.map((a: any) => ({ value: String(a.id), label: a.name })),
                        ]}
                      />
                    </div>
                    <div>
                      <label className="text-[11px] font-semibold text-muted-foreground block mb-1">AI Model Override</label>
                      <CustomSelect
                        value={selectedModel}
                        onValueChange={setSelectedModel}
                        size="sm"
                        triggerClassName="bg-card border-border text-xs h-8"
                        options={[
                          { value: '', label: 'Workspace Default Model' },
                          { value: 'llama-3.3-70b-versatile', label: 'Llama 3.3 70B Versatile' },
                          { value: 'gpt-4o-mini', label: 'GPT-4o Mini' },
                          { value: 'claude-3-5-sonnet-latest', label: 'Claude 3.5 Sonnet' },
                        ]}
                      />
                    </div>
                  </div>
                )}

                <div className="relative flex items-end bg-card border border-border rounded-xl p-2.5 pl-3.5 shadow-sm focus-within:border-primary/50 gap-2">
                  <button
                    type="button"
                    aria-label="Toggle Knowledge and Model Context"
                    onClick={() => setShowContextBar((v) => !v)}
                    className={`p-1.5 rounded-lg mb-0.5 shrink-0 transition-colors cursor-pointer ${
                      showContextBar || selectedAssetId || selectedModel
                        ? 'text-primary bg-primary/10'
                        : 'text-muted-foreground hover:text-foreground hover:bg-muted'
                    }`}
                    title="Attach Knowledge Doc or select Model"
                  >
                    <Paperclip size={15} />
                  </button>

                  <textarea
                    value={inputText}
                    onChange={(e) => setInputText(e.target.value)}
                    onKeyDown={handleKeyDown}
                    disabled={isDrafting}
                    rows={2}
                    placeholder="Paste prospect's message here (Enter to draft, Shift+Enter for new line)..."
                    className="flex-1 bg-transparent border-none text-foreground focus:outline-none placeholder:text-muted-foreground py-1 resize-none text-xs leading-relaxed max-h-32 disabled:opacity-50"
                  />

                  {isDrafting ? (
                    <button
                      type="button"
                      onClick={handleStopGeneration}
                      className="h-8 px-3 shrink-0 rounded-lg bg-destructive text-destructive-foreground hover:bg-destructive/90 flex items-center gap-1.5 font-semibold text-xs cursor-pointer mb-0.5"
                      aria-label="Stop AI Generation"
                    >
                      <Square size={12} />
                      <span>Stop</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => runDraftGeneration(inputText)}
                      disabled={!inputText.trim()}
                      className="h-8 px-3 shrink-0 rounded-lg bg-primary hover:bg-primary/90 disabled:bg-muted disabled:text-muted-foreground flex items-center gap-1.5 text-primary-foreground font-semibold text-xs transition-colors shadow-xs cursor-pointer disabled:cursor-not-allowed mb-0.5"
                      aria-label="Generate AI Reply"
                    >
                      <Sparkles size={13} />
                      <span className="hidden sm:inline">Draft Reply</span>
                    </button>
                  )}
                </div>

                <div className="text-center text-[11px] text-muted-foreground">
                  AI drafts incorporate recent conversation history, selected channel, objection playbook, and workspace knowledge.
                </div>
              </div>
            </div>
          </>
        ) : (
          <div className="flex-1 flex flex-col items-center justify-center text-muted-foreground p-8 text-center">
            <div className="w-14 h-14 rounded-xl bg-card border border-border flex items-center justify-center mb-4 shadow-sm">
              <MessageSquare size={22} className="text-primary" />
            </div>
            <h2 className="text-sm font-bold text-foreground mb-1">Start Drafting with AI Copilot</h2>
            <p className="text-xs text-muted-foreground max-w-sm leading-relaxed mb-5">
              Select a prospect conversation from the sidebar, launch a custom draft, or preview a sample scenario without using workspace credits.
            </p>
            <div className="flex flex-wrap items-center justify-center gap-2">
              <button
                type="button"
                onClick={handleStartNewCustomChat}
                className="px-4 py-2 rounded-lg bg-primary text-primary-foreground hover:bg-primary/90 text-xs font-semibold flex items-center gap-1.5 cursor-pointer"
              >
                <Plus size={13} />
                <span>New Custom Draft</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowPreviewSample(true);
                  setSelectedLeadId(PREVIEW_SCENARIO.id);
                }}
                className="px-4 py-2 rounded-lg border border-border bg-card hover:bg-muted text-foreground text-xs font-semibold cursor-pointer"
              >
                Try Sample Scenario (Free)
              </button>
            </div>
          </div>
        )}
      </div>

      <ConfirmModal
        isOpen={Boolean(confirmClearId)}
        onClose={() => setConfirmClearId(null)}
        onConfirm={handleConfirmClearChat}
        title="Clear Conversation Drafts"
        message="This removes local AI draft history for this conversation in this workspace."
        confirmText="Clear History"
        cancelText="Keep"
      />
    </div>
  );
}
export default ChatInterface;
