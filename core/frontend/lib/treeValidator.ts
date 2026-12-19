import { HR_NODE_DEFS } from './eiNodeDefs';
import type { SeqTreeNode } from "@campaigns/eiTreeStore";

const _TERMINAL_NODES = ['sequence_end', 'mark_converted', 'mark_not_interested', 'mark_opted_out'];

const BRANCH_SYNONYMS: Record<string, string[]> = {
  accepted: ['connected', 'accepted'],
  connected: ['accepted', 'connected'],
  yes: ['connected', 'accepted'],
  ignored: ['notacceptedyet', 'pending', 'notconnected'],
  notaccepted: ['notacceptedyet', 'pending', 'notconnected'],
  notacceptedyet: ['notacceptedyet', 'pending', 'notconnected'],
  pending: ['notacceptedyet', 'pending', 'notconnected'],
  notconnected: ['notacceptedyet', 'notconnected', 'pending'],
  no: ['notconnected', 'notacceptedyet', 'pending'],
  replied: ['replied', 'positive'],
  notreplied: ['noreply', 'timeout', 'noreplyyet'],
  noreply: ['noreply', 'timeout', 'noreplyyet'],
};

function pushUnique(map: Record<string, string[]>, nodeId: string, messages: string[]): void {
  if (messages.length === 0) return;
  if (!map[nodeId]) map[nodeId] = [];
  for (const msg of messages) {
    if (!map[nodeId].includes(msg)) {
      map[nodeId].push(msg);
    }
  }
}

function resolveExpectedBranchKey(rawNorm: string, lowerExpectedMap: Map<string, string>): string {
  if (lowerExpectedMap.has(rawNorm)) return rawNorm;
  const candidates = BRANCH_SYNONYMS[rawNorm];
  if (candidates) {
    for (const candidate of candidates) {
      if (lowerExpectedMap.has(candidate)) return candidate;
    }
  }
  return rawNorm;
}

function resolveDelayDays(nodeData: Record<string, any>): number {
  const rawUnit = String(nodeData.delayUnit || '').trim().toLowerCase();
  const rawDelay = nodeData.delay ?? nodeData.delayDays ?? nodeData.delay_days;

  if (rawDelay === undefined || rawDelay === null || rawDelay === '') {
    if (nodeData.delay_hours !== undefined && nodeData.delay_hours !== null && nodeData.delay_hours !== '') {
      const h = Number(nodeData.delay_hours);
      return Number.isFinite(h) ? h / 24 : 1;
    }
    if (nodeData.delay_minutes !== undefined && nodeData.delay_minutes !== null && nodeData.delay_minutes !== '') {
      const m = Number(nodeData.delay_minutes);
      return Number.isFinite(m) ? m / 1440 : 1;
    }
    return 1;
  }

  const parsed = Number(rawDelay);
  if (!Number.isFinite(parsed)) return 1;
  if (rawUnit === 'minutes' || rawUnit === 'minute') return parsed / 1440;
  if (rawUnit === 'hours' || rawUnit === 'hour') return parsed / 24;
  if (rawUnit === 'weeks' || rawUnit === 'week') return parsed * 7;
  return parsed;
}

function isPrivateOrLocalHostname(rawHost: string): boolean {
  const host = rawHost.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host === '::' ||
    host.startsWith('fe80:') ||
    host.startsWith('fc') ||
    host.startsWith('fd')
  ) {
    return true;
  }
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const [, aStr, bStr, cStr, dStr] = ipv4Match;
    const a = Number(aStr);
    const b = Number(bStr);
    const c = Number(cStr);
    const d = Number(dStr);
    if ([a, b, c, d].some(n => n > 255)) return true;
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

function isSafeWebhookUrl(rawUrl: string): { safe: boolean; reason?: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed) return { safe: false, reason: 'Webhook URL is empty.' };
  if (/^\{\{[^}]+\}\}$/.test(trimmed)) return { safe: true };

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { safe: false, reason: 'Webhook URL is not a valid URL.' };
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { safe: false, reason: 'Webhook URL must use https:// or http://.' };
  }
  if (parsed.username || parsed.password) {
    return { safe: false, reason: 'Webhook URL must not contain embedded credentials.' };
  }
  if (isPrivateOrLocalHostname(parsed.hostname)) {
    return { safe: false, reason: 'Webhook URL cannot target localhost or private/internal network addresses.' };
  }
  return { safe: true };
}

function getNodeLabel(node: SeqTreeNode): string {
  const nodeData = (node.data && typeof node.data === 'object') ? node.data : {};
  const customLabel = nodeData.label as string | undefined;
  if (customLabel && customLabel.trim().length > 0) return customLabel.trim();
  const def = HR_NODE_DEFS[node.type as keyof typeof HR_NODE_DEFS];
  if (def?.label) return def.label;
  return String(node.type || 'step').replace(/_/g, ' ');
}

export function validateTree(rootNodes: SeqTreeNode[]): { errors: Record<string, string[]>, warnings: Record<string, string[]> } {
  const errors: Record<string, string[]> = {};
  const warnings: Record<string, string[]> = {};
  if (!Array.isArray(rootNodes)) return { errors, warnings };

  interface PathState {
    connectionStatus: 'unknown' | 'pending' | 'accepted' | 'withdrawn' | 'not_connected';
    autoWithdrawEnabled?: boolean;
    lastAction: string | null;
    lastMessageDelayAccumulator: number;
    hasSentMessage: boolean;
  }

  const memoVisited = new Set<string>();

  function traverse(node: SeqTreeNode, state: PathState, prevNode: SeqTreeNode | null, activePath: Set<string> = new Set()) {
    if (!node || !node.id || activePath.has(node.id)) {
      return;
    }
    const stateSig = `${node.id}::${state.connectionStatus}::${Boolean(state.autoWithdrawEnabled)}::${state.lastAction ?? ''}::${state.hasSentMessage}::${state.lastMessageDelayAccumulator >= 1 ? '1+' : '0'}`;
    if (memoVisited.has(stateSig) || memoVisited.size > 5000) {
      return;
    }
    memoVisited.add(stateSig);
    const visited = new Set(activePath);
    visited.add(node.id);
    const nodeErrors: string[] = [];
    const nodeWarnings: string[] = [];
    const stepLabel = getNodeLabel(node);
    const nodeType = typeof node.type === 'string' ? node.type : '';
    const nodeData = (node.data && typeof node.data === 'object') ? node.data : {};

    const exemptIdentical = ['send_message', 'send_message_with_doc', 'send_message_with_image', 'sequence_end'];
    if (nodeType === state.lastAction && !exemptIdentical.includes(nodeType)) {
      nodeErrors.push(`Step "${stepLabel}": This step is identical to the immediate previous step. This is usually a mistake. How to correct: Delete this node or change its action type.`);
    }

    const isMessageNode = nodeType.startsWith('send_message') || nodeType.startsWith('send_ai_message') || nodeType === 'send_meeting_invite' || nodeType === 'send_intro_call_invite' || nodeType === 'send_inmail' || nodeType === 'send_paid_inmail' || nodeType === 'send_voice_note';

    const nodeDelay = resolveDelayDays(nodeData);
    const prevNodeType = prevNode && typeof prevNode.type === 'string' ? prevNode.type : '';
    const prevOutputs = (HR_NODE_DEFS[prevNodeType as keyof typeof HR_NODE_DEFS]?.outputs as unknown as string[] | undefined) || [];
    const prevIsBranch = prevOutputs.length > 1;
    const currentDef = HR_NODE_DEFS[nodeType as keyof typeof HR_NODE_DEFS];
    const exemptZeroDelay = _TERMINAL_NODES.includes(nodeType) || currentDef?.hasDelay === false || prevIsBranch;

    if (nodeDelay < 0) {
      nodeErrors.push(`Step "${stepLabel}": Delay cannot be negative.`);
    } else if (prevNode !== null && nodeDelay < 1 && !exemptZeroDelay) {
      nodeErrors.push(`Step "${stepLabel}": Delay must be at least 1 day to protect your account.`);
    }

    if (['send_message', 'send_message_with_doc', 'send_message_with_image', 'send_intro_message', 'send_followup', 'send_breakup_message', 'send_reengage_message'].includes(nodeType)) {
      const bodyText = nodeData.body || nodeData.message || '';
      if (typeof bodyText !== 'string' || bodyText.trim() === '') {
        nodeErrors.push(`Step "${stepLabel}": Your message body is empty! Leads will receive a blank message. How to correct: Click this node and write a message.`);
      }
    } else if (nodeType === 'send_message_ab') {
      const bodyA = nodeData.body_a || nodeData.body || nodeData.message || '';
      const bodyB = nodeData.body_b || nodeData.variant_b || '';
      if (typeof bodyA !== 'string' || bodyA.trim() === '') {
        nodeErrors.push(`Step "${stepLabel}": Variant A message body is empty.`);
      }
      if (typeof bodyB !== 'string' || bodyB.trim() === '') {
        nodeErrors.push(`Step "${stepLabel}": Variant B message body is empty.`);
      }
    } else if (nodeType === 'send_ai_message') {
      const pitchText = nodeData.pitch || nodeData.prompt || '';
      if (typeof pitchText !== 'string' || pitchText.trim() === '') {
        nodeErrors.push(`Step "${stepLabel}": AI message goal / pitch prompt is empty.`);
      }
    } else if (nodeType === 'send_email') {
      const subjectText = nodeData.subject_template || nodeData.subject || '';
      const bodyText = nodeData.body_template || nodeData.body || nodeData.message || '';
      if (typeof subjectText !== 'string' || subjectText.trim() === '') {
        nodeErrors.push(`Step "${stepLabel}": Email subject line is empty.`);
      }
      if (typeof bodyText !== 'string' || bodyText.trim() === '') {
        nodeErrors.push(`Step "${stepLabel}": Email body is empty.`);
      }
    } else if (nodeType === 'fallback_to_inmail') {
      const subjectText = nodeData.subject || '';
      const bodyText = nodeData.message || nodeData.body || '';
      if (typeof subjectText !== 'string' || subjectText.trim() === '') {
        nodeErrors.push(`Step "${stepLabel}": Fallback InMail subject is empty.`);
      }
      if (typeof bodyText !== 'string' || bodyText.trim() === '') {
        nodeErrors.push(`Step "${stepLabel}": Fallback InMail message body is empty.`);
      }
    } else if (nodeType === 'send_meeting_invite' || nodeType === 'send_intro_call_invite') {
      const bodyText = nodeData.body || nodeData.message || '';
      if (typeof bodyText !== 'string' || bodyText.trim() === '') {
        nodeErrors.push(`Step "${stepLabel}": Meeting invite message body is empty.`);
      }
      if (typeof nodeData.calendly_url === 'string' && nodeData.calendly_url.trim() !== '') {
        const calUrl = nodeData.calendly_url.trim();
        if (!/^\{\{[^}]+\}\}$/.test(calUrl) && !calUrl.startsWith('https://') && !calUrl.startsWith('http://')) {
          nodeErrors.push(`Step "${stepLabel}": Booking URL must start with https:// or http://.`);
        }
      }
    } else if (nodeType === 'send_webhook') {
      const webhookUrl = typeof (nodeData.url ?? nodeData.webhook_url) === 'string'
        ? String(nodeData.url ?? nodeData.webhook_url)
        : '';
      const urlCheck = isSafeWebhookUrl(webhookUrl);
      if (!urlCheck.safe) {
        nodeErrors.push(`Step "${stepLabel}": ${urlCheck.reason || 'Invalid webhook destination URL.'}`);
      }
    } else if (nodeType === 'connection_request') {
      const isNoNote = typeof nodeData.note_strategy === 'string' && nodeData.note_strategy.toLowerCase().includes('no note');
      if (nodeData.note_strategy === 'Fixed note') {
        if (!nodeData.note || typeof nodeData.note !== 'string' || nodeData.note.trim() === '') {
          nodeErrors.push(`Step "${stepLabel}": Your connection request is set to 'Fixed note' but has no note. Click this step and write a short note.`);
        }
      }
      if (!isNoNote && typeof nodeData.note === 'string' && nodeData.note.length > 300) {
        nodeErrors.push(`Step "${stepLabel}": Connection notes cannot exceed 300 characters. Click this step and shorten your note.`);
      }
    } else if (nodeType === 'send_inmail' || nodeType === 'send_paid_inmail') {
      if (!nodeData.subject || typeof nodeData.subject !== 'string' || nodeData.subject.trim() === '') {
        nodeErrors.push(`Step "${stepLabel}": InMail subject is empty! How to correct: Click this node and write a subject line.`);
      } else if (nodeData.subject.length > 200) {
        const len = nodeData.subject.length;
        const diff = len - 200;
        nodeErrors.push(`Step "${stepLabel}": InMail subject is ${new Intl.NumberFormat('en-US').format(len)} characters. LinkedIn's hard limit is 200. Trim ${new Intl.NumberFormat('en-US').format(diff)} characters.`);
      }
      if (!nodeData.body || typeof nodeData.body !== 'string' || nodeData.body.trim() === '') {
        nodeErrors.push(`Step "${stepLabel}": InMail body is empty! How to correct: Click this node and write a message body.`);
      } else if (nodeData.body.length > 1900) {
        const len = nodeData.body.length;
        const diff = len - 1900;
        nodeErrors.push(`Step "${stepLabel}": InMail body is ${new Intl.NumberFormat('en-US').format(len)} characters. LinkedIn's hard limit is 1,900. Trim ${new Intl.NumberFormat('en-US').format(diff)} characters.`);
      }
    } else if (nodeType === 'send_voice_note') {
      if (!nodeData.audio_url || typeof nodeData.audio_url !== 'string' || nodeData.audio_url.trim() === '') {
        nodeErrors.push(`Step "${stepLabel}": Voice note node has no audio URL configured.`);
      } else {
        const url = nodeData.audio_url.trim();
        const isSecureOrLocal = url.startsWith('https://') || url.startsWith('http://localhost') || url.startsWith('http://127.0.0.1') || url.startsWith('/api/') || url.startsWith('blob:');
        if (!isSecureOrLocal) {
          nodeErrors.push(`Step "${stepLabel}": Audio URL must start with https:// (or http:// for local instances). Insecure external URLs are not supported.`);
        } else {
          const validExts = ['.mp3', '.mp4', '.wav', '.ogg', '.m4a', '.webm'];
          const validCDNs = ['drive.google.com', 'dropbox.com', 'loom.com'];
          const lowerUrl = url.toLowerCase();

          let hasValidExt = false;
          try {
            const parsedUrl = new URL(url.startsWith('/') ? `http://localhost${url}` : url);
            const pathname = parsedUrl.pathname.toLowerCase();
            hasValidExt = validExts.some(ext => pathname.endsWith(ext));
          } catch {
            hasValidExt = validExts.some(ext => lowerUrl.endsWith(ext) || lowerUrl.includes(ext + '?'));
          }

          const hasValidCDN = validCDNs.some(cdn => lowerUrl.includes(cdn));
          if (!hasValidExt && !hasValidCDN && !url.startsWith('blob:') && !url.startsWith('/api/')) {
            nodeWarnings.push(`Step "${stepLabel}": Audio URL does not appear to point to an audio file. Verify it is a direct audio link.`);
          }
        }
      }
    }

    if (['remove_connection', 'endorse_skill', 'endorse_3_skills', 'recommendation'].includes(nodeType) || (isMessageNode && !['send_inmail', 'send_paid_inmail'].includes(nodeType))) {
      if (nodeData.fallback_to_connection_request) {
        if (state.connectionStatus === 'unknown' || state.connectionStatus === 'not_connected') {
          nodeWarnings.push(`Step "${stepLabel}": Requires a 1st-degree connection. Auto-fallback to Connection Request is active if lead is not connected.`);
        }
      } else if (state.connectionStatus === 'unknown') {
         nodeErrors.push(`Step "${stepLabel}": This action requires a 1st-degree connection. How to correct: If your campaign audience isn't exclusively 1st-degree connections, add a 'Connection Request' or 'If Connected?' check before this step.`);
      } else if (state.connectionStatus === 'not_connected') {
         nodeErrors.push(`Step "${stepLabel}": Prospect is not connected on LinkedIn in this branch ('Not connected'). Add a 'Connection Request', enable Auto-fallback, or route to Email/InMail instead.`);
      } else if (state.connectionStatus === 'pending') {
         nodeErrors.push(`Step "${stepLabel}": You cannot use this action here because the connection request is still pending. How to correct: Add it inside the 'ACCEPTED' branch of the Connection Request.`);
      } else if (state.connectionStatus === 'withdrawn') {
         nodeErrors.push(`Step "${stepLabel}": You cannot use this action here because the connection request was withdrawn. How to correct: Send a new connection request first.`);
      }
    }

    if (nodeType === 'withdraw_request') {
      if (state.connectionStatus === 'accepted') {
        nodeErrors.push(`Step "${stepLabel}": You cannot withdraw a connection request that has already been accepted. How to correct: Use 'Remove Connection' instead.`);
      } else if (state.connectionStatus === 'unknown' || state.connectionStatus === 'withdrawn' || state.connectionStatus === 'not_connected') {
        nodeErrors.push(`Step "${stepLabel}": You can only withdraw a connection request if one is currently pending. How to correct: Place this node inside the 'NOT ACCEPTED YET' branch of a Connection Request.`);
      } else if (state.autoWithdrawEnabled) {
        nodeErrors.push(`Step "${stepLabel}": You already enabled 'Withdraw connection request' inside the Connection Request node settings. Adding a physical 'Withdraw Request' node is redundant.`);
      }
    }

    if (nodeType === 'if_connected' || nodeType === 'seamless_identity_matching' || nodeType === 'if_connection_accepted') {
      if (state.connectionStatus === 'accepted') {
         nodeErrors.push(`Step "${stepLabel}": The lead is already connected in this path, so checking their status again is redundant. How to correct: Delete this node.`);
      }
    }

    if (nodeType === 'connection_request' || nodeType === 'connection_no_note' || nodeType === 'connection_ai_note') {
      if (state.connectionStatus === 'pending') {
        nodeErrors.push(`Step "${stepLabel}": You already have a pending connection request in this path. Sending another one immediately is invalid.`);
      } else if (state.connectionStatus === 'accepted') {
        nodeErrors.push(`Step "${stepLabel}": You are already connected to leads in this path. Sending a connection request is invalid.`);
      }
    }

    if (isMessageNode) {
      if (state.hasSentMessage) {
        const totalDelaySinceLastMsg = state.lastMessageDelayAccumulator + nodeDelay;
        if (totalDelaySinceLastMsg < 1) {
          nodeErrors.push(`Step "${stepLabel}": Sending multiple messages back-to-back with 0 delay risks flagging your account for spam. How to correct: Set Delay to 1 day or more.`);
        }
      }
    }

    const branches = Object.entries(node.children || {});

    const defOutputs = HR_NODE_DEFS[nodeType as keyof typeof HR_NODE_DEFS]?.outputs as unknown as string[] || [];
    const expectedBranches: string[] = defOutputs.length > 0 ? defOutputs : (_TERMINAL_NODES.includes(nodeType) ? [] as string[] : ['then'] as string[]);
    const lowerExpectedMap = new Map(expectedBranches.map(b => [b.toLowerCase().replace(/[\s_]+/g, ''), b]));

    // Layer 0 & 1: Check for invalid edge labels (case-and-format resilient via shared synonym resolver)
    for (const [branchName, childNodes] of branches) {
      const rawNorm = branchName.toLowerCase().replace(/[\s_]+/g, '');
      const normKey = resolveExpectedBranchKey(rawNorm, lowerExpectedMap);
      if (!lowerExpectedMap.has(normKey) && Array.isArray(childNodes) && childNodes.length > 0) {
        const labelStr = HR_NODE_DEFS[nodeType as keyof typeof HR_NODE_DEFS]?.label || nodeType;
        const expectedList = expectedBranches.map(b => `'${b}'`).join(', ');
        nodeErrors.push(`The '${labelStr}' node's output must be connected using a ${expectedList} branch — not a generic connection. Delete and re-draw your connection.`);
      }
    }

    // Layer 2: Check for missing connections (WARNING)
    if (expectedBranches.length > 1) {
      for (const expBranch of expectedBranches) {
        const expNorm = expBranch.toLowerCase().replace(/[\s_]+/g, '');
        const matchingKey = Object.keys(node.children || {}).find(k => {
          const kNorm = k.toLowerCase().replace(/[\s_]+/g, '');
          return resolveExpectedBranchKey(kNorm, lowerExpectedMap) === expNorm;
        });
        const childList = matchingKey ? node.children?.[matchingKey] : undefined;
        if (!childList || childList.length === 0) {
          const labelStr = HR_NODE_DEFS[nodeType as keyof typeof HR_NODE_DEFS]?.label || nodeType;
          nodeWarnings.push(`The '${labelStr}' node has a '${expBranch}' branch with no connection. Leads that match this branch will stop here.`);
        }
      }
    }

    // Check pure leaf nodes (empty children map or all branches empty)
    const hasAnyChild = branches.some(([, childNodes]) => Array.isArray(childNodes) && childNodes.length > 0);
    if (!hasAnyChild) {
      let isPendingAtEnd = state.connectionStatus === 'pending' && !state.autoWithdrawEnabled;
      if (nodeType === 'connection_request' || nodeType === 'connection_no_note' || nodeType === 'connection_ai_note') {
        isPendingAtEnd = !nodeData.withdraw_enabled;
      } else if (nodeType === 'withdraw_request') {
        isPendingAtEnd = false;
      }
      if (isPendingAtEnd) {
        nodeWarnings.push("Infinite Pending Trap: This sequence path ends with a pending connection request that is never withdrawn. LinkedIn limits you to ~1,000 pending requests before shadow-banning your account. How to correct: Enable 'Withdraw connection request' in the connection node settings, OR add a 'Withdraw Request' node at the end of this path.");
      }
    }

    // Variable Validation & Semantic Normalization
    const CANONICAL_VARIABLES = new Set([
      'first_name', 'last_name', 'company', 'job_title', 'location', 'industry', 'mutual_connections',
      // AI & Enrichment Variables
      'ai_icebreaker', 'ai_hook', 'ai_sentiment', 'ai_brain_reply', 'ai_objection_handler', 'ai_translated',
      'best_send_time', 'work_email', 'email', 'phone', 'competitor_detected', 'buying_signal', 'profile_summary',
      'icp_score', 'tech_stack', 'funding_round', 'headcount', 'mutual_connections_count',
      // Horizon 32 Trigger Radar
      'trigger_icebreaker', 'trigger_hook', 'trigger_event_type',
      // Horizon 34A & 34B Enterprise Studios
      'abm_peer_reference', 'boomerang_hook', 'calendar_proposed_slots',
      // Horizon 35A Competitive Displacement Battlecards
      'displacement_wedge', 'displacement_hook', 'buyout_offer', 'annual_savings', 'competitor_name',
      // Horizon 35B Social Pre-Warm & 35C Event Harvester
      'prewarm_comment', 'prewarm_theme', 'event_icebreaker', 'multimodal_asset_url', 'multimodal_script', 'multimodal_duration'
    ]);

    const VARIABLE_ALIASES: Record<string, string> = {
      firstname: 'first_name',
      first_name: 'first_name',
      first: 'first_name',
      name: 'first_name',
      fullname: 'first_name',
      full_name: 'first_name',
      contact_name: 'first_name',
      contactname: 'first_name',
      lead_name: 'first_name',
      prospect_name: 'first_name',
      lastname: 'last_name',
      last_name: 'last_name',
      last: 'last_name',
      company: 'company',
      companyname: 'company',
      company_name: 'company',
      org: 'company',
      organization: 'company',
      organization_name: 'company',
      organizationname: 'company',
      account: 'company',
      account_name: 'company',
      accountname: 'company',
      website: 'company',
      domain: 'company',
      company_domain: 'company',
      companydomain: 'company',
      title: 'job_title',
      jobtitle: 'job_title',
      job_title: 'job_title',
      role: 'job_title',
      position: 'job_title',
      headline: 'job_title',
      location: 'location',
      city: 'location',
      state: 'location',
      country: 'location',
      industry: 'industry',
      sector: 'industry',
      email: 'email',
      email_address: 'email',
      emailaddress: 'email',
      work_email: 'work_email',
      workemail: 'work_email',
      phone: 'phone',
      phonenumber: 'phone',
      phone_number: 'phone',
      telephone: 'phone',
      mobile: 'phone',
      mobile_number: 'phone',
      mobilenumber: 'phone',
      cell: 'phone',
      tech_stack: 'tech_stack',
      techstack: 'tech_stack',
      funding: 'funding_round',
      funding_round: 'funding_round',
      headcount: 'headcount',
      employees: 'headcount',
      mutual_connections: 'mutual_connections',
      mutuals: 'mutual_connections',
      mutual_connections_count: 'mutual_connections_count',
      linkedin: 'profile_summary',
      linkedin_url: 'profile_summary',
      linkedinurl: 'profile_summary',
      profile_url: 'profile_summary',
      profileurl: 'profile_summary'
    };

    function normalizeVar(raw: string): string {
      const decamel = raw.trim().replace(/([a-z0-9])([A-Z])/g, '$1_$2');
      const clean = decamel.toLowerCase().replace(/[\s-]+/g, '_');
      const stripped = clean.replace(/^(lead|prospect|contact|recipient)\./, '');
      return VARIABLE_ALIASES[stripped] || VARIABLE_ALIASES[clean] || (CANONICAL_VARIABLES.has(stripped) ? stripped : clean);
    }
    
    function extractAllStringValues(obj: Record<string, unknown>): string[] {
      const results: string[] = [];
      for (const val of Object.values(obj)) {
        if (typeof val === 'string') results.push(val);
        else if (val && typeof val === 'object') results.push(...extractAllStringValues(val as Record<string, unknown>));
      }
      return results;
    }

    function checkVariablesInString(text: string | undefined, fieldName: string, customError?: (varName: string) => string) {
      if (!text || typeof text !== 'string') return;
      const matches = [...text.matchAll(/{{\s*([\w.]+)(?:\|.*?)?\s*}}/g)];
      for (const match of matches) {
        let rawVar = match[1].trim();
        const hasFallback = match[0].includes('|') || rawVar.includes('|');
        if (rawVar.includes('|')) {
          rawVar = rawVar.split('|')[0].trim();
        }
        const normalized = normalizeVar(rawVar);
        const isCanonical = CANONICAL_VARIABLES.has(normalized);
        const isCustomWithFallback = hasFallback || normalized.startsWith('custom_') || normalized.startsWith('csv_') || normalized.startsWith('crm_');

        if (!isCanonical && !isCustomWithFallback) {
           if (customError) {
             nodeErrors.push(customError(rawVar));
           } else {
             nodeErrors.push(`Step "${stepLabel}": Unrecognized variable '{{${rawVar}}}' in ${fieldName}. To use custom lead attributes safely, provide a fallback: '{{${rawVar} | fallback: text}}', or choose from standard variables: first_name, company, title.`);
           }
        }
      }
    }

    const allStringValues = extractAllStringValues((node.data || {}) as Record<string, unknown>);
    for (const str of allStringValues) {
      checkVariablesInString(str, 'node data');
    }

    // ISSUE #5: Check unprotected variables in messaging fields
    function findUnprotectedVariables(text: string): string[] {
      if (!text) return [];
      const matches = [...text.matchAll(/{{\s*([\w.]+)(?:\|(.*?))?\s*}}/g)];
      const unprotected: string[] = [];
      for (const match of matches) {
        const hasFallback = match[0].includes('|') && match[2] !== undefined && match[2].trim().length > 0;
        if (!hasFallback) {
          unprotected.push(match[1]);
        }
      }
      return unprotected;
    }

    function findSingleBraceVariables(text: string): string[] {
      if (!text) return [];
      const matches = [...text.matchAll(/(?<!\{)\{([a-zA-Z_][a-zA-Z0-9_]*)\}(?!\})/g)];
      return matches.map(m => m[1]);
    }

    const messageFields = [
      'body', 'body_a', 'body_b', 'body_c', 'body_template',
      'subject', 'subject_template', 'note', 'message',
      'pitch', 'prompt', 'script', 'fallback', 'variant_b', 'variant_c'
    ];
    for (const field of messageFields) {
      if (typeof nodeData[field] === 'string') {
        const textVal = nodeData[field] as string;
        const unprotected = findUnprotectedVariables(textVal);
        for (const varName of unprotected) {
          nodeWarnings.push(`Step "${stepLabel}": Message contains {{${varName}}} without a fallback value. If a lead is missing this field, blank text will be sent. Recommended: {{${varName} | fallback: there}}`);
        }
        const singleBraceVars = findSingleBraceVariables(textVal);
        for (const singleVar of singleBraceVars) {
          const canonical = normalizeVar(singleVar);
          if (CANONICAL_VARIABLES.has(canonical)) {
            nodeWarnings.push(`Step "${stepLabel}": Detected single brace variable '{${singleVar}}'. Outreach variables require double curly braces: '{{${canonical}}}'.`);
          }
        }
      }
    }

    if (typeof nodeData.fallback_message === 'string' && nodeData.fallback_message) {
      checkVariablesInString(nodeData.fallback_message, 'fallback_message', (badVar) => `Step "${stepLabel}": fallback_message contains invalid variable {{${badVar}}}. The fallback will crash if the AI fails.`);
    }
    if (typeof nodeData.custom_persona === 'string' && nodeData.custom_persona) {
      checkVariablesInString(nodeData.custom_persona, 'custom_persona', (badVar) => `Step "${stepLabel}": custom_persona contains invalid variable {{${badVar}}}. The fallback will crash if the AI fails.`);
    }

    let nextNodeState = { ...state };
    nextNodeState.lastAction = node.type;
    
    if (isMessageNode) {
      nextNodeState.hasSentMessage = true;
      nextNodeState.lastMessageDelayAccumulator = 0;
    } else {
      nextNodeState.lastMessageDelayAccumulator += nodeDelay;
    }

    if (node.type === 'withdraw_request') {
      nextNodeState.connectionStatus = 'withdrawn';
      nextNodeState.autoWithdrawEnabled = false;
    } else if (node.type === 'remove_connection') {
      nextNodeState.connectionStatus = 'unknown';
      nextNodeState.autoWithdrawEnabled = false;
    } else if (nodeType === 'connection_request' || nodeType === 'connection_no_note' || nodeType === 'connection_ai_note') {
      nextNodeState.autoWithdrawEnabled = !!nodeData.withdraw_enabled;
    }

    for (const [branchName, childNodes] of branches) {
      let nextState = { ...nextNodeState };
      
      const upperBranch = branchName.toUpperCase();
      if (nodeType === 'connection_request' || nodeType === 'connection_no_note' || nodeType === 'connection_ai_note') {
        if (upperBranch === 'ACCEPTED') {
          nextState.connectionStatus = 'accepted';
          nextState.autoWithdrawEnabled = false;
        } else if (upperBranch === 'NOT ACCEPTED YET' || upperBranch === 'NOT ACCEPTED' || upperBranch === 'IGNORED') {
          nextState.connectionStatus = 'pending';
        }
      } else if (nodeType === 'if_connection_accepted') {
        if (upperBranch === 'ACCEPTED') {
          nextState.connectionStatus = 'accepted';
          nextState.autoWithdrawEnabled = false;
        } else if (upperBranch === 'PENDING' || upperBranch === 'IGNORED' || upperBranch === 'NOT ACCEPTED YET' || upperBranch === 'NOT ACCEPTED') {
          nextState.connectionStatus = 'pending';
        }
      } else if (nodeType === 'if_connected' || nodeType === 'seamless_identity_matching') {
        if (upperBranch === 'YES' || upperBranch === 'CONNECTED') {
          nextState.connectionStatus = 'accepted';
          nextState.autoWithdrawEnabled = false;
        } else if (upperBranch === 'EMAIL DISCOVERED' || upperBranch === 'NOT CONNECTED' || upperBranch === 'NO') {
          nextState.connectionStatus = 'not_connected';
        }
      }

      if (!Array.isArray(childNodes) || childNodes.length === 0) {
        if (nextState.connectionStatus === 'pending' && !nextState.autoWithdrawEnabled) {
          nodeWarnings.push(`Infinite Pending Trap: The '${branchName}' branch ends with a pending connection request that is never withdrawn. LinkedIn limits you to ~1,000 pending requests before shadow-banning your account. How to correct: Enable 'Withdraw connection request' in the connection node settings, OR add a 'Withdraw Request' node to this empty branch.`);
        }
      } else {
        for (const child of childNodes) {
          traverse(child, nextState, node, visited);
        }
      }
    }

    // Paranoia Layer 0 & 1: Merge unique node errors & warnings across diamond paths
    pushUnique(errors, node.id, nodeErrors);
    pushUnique(warnings, node.id, nodeWarnings);
  }

  for (const root of rootNodes) {
    traverse(root, { connectionStatus: 'unknown', lastAction: null, lastMessageDelayAccumulator: 0, hasSentMessage: false }, null, new Set());
  }

  // Paranoia Layer 2 (VULN-21): Prevent disconnected multiple entry roots on canvas
  if (rootNodes.length > 1) {
    for (let i = 1; i < rootNodes.length; i++) {
      const detached = rootNodes[i];
      if (detached && detached.id) {
        if (!errors[detached.id]) errors[detached.id] = [];
        errors[detached.id].push(
          `Disconnected Step: "${getNodeLabel(detached)}" is not connected to the main sequence. Campaigns must follow a single connected flow. How to correct: Connect this step to a parent node or delete it.`
        );
      }
    }
  }

  return { errors, warnings };
}
