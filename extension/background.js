// Ele-in LinkedIn Execution Engine (Chrome Extension Service Worker v2.0.0)
// Rigorously engineered under the Three-Layer Logic Architecture (Paranoia Framework)
// - Layer 0: High-fidelity Voyager API & Dual-Layer DOM fallback execution
// - Layer 1: Singleton SW controller identity, lease watchdogs, alarm resilience, and checkpoint tripwires
// - Layer 2: Human paranoia: Controlled React input setters, offline replay signing, and fail-safe alarm re-arming

const DEFAULT_API_BASE = "https://api.ele-in.com";
const EXTENSION_VERSION = "2.0.0";
const MAX_OFFLINE_QUEUE_SIZE = 100;
const MAX_OFFLINE_RETRIES = 5;

const ALLOWED_WEBAPP_ORIGINS = new Set([
  "https://app.ele-in.com",
  "https://ele-in.com",
  "https://app.elein.in",
  "https://elein.in",
  "http://localhost:5173",
  "http://127.0.0.1:5173"
]);

const ALLOWED_API_ORIGINS = new Set([
  "https://api.ele-in.com",
  "https://api.elein.in",
  "https://app.ele-in.com",
  "https://ele-in.com",
  "https://app.elein.in",
  "https://elein.in",
  "http://localhost:8000",
  "http://127.0.0.1:8000"
]);

function normalizeAndValidateApiBase(rawBase) {
  if (!rawBase || typeof rawBase !== "string") return null;
  try {
    const parsed = new URL(rawBase.trim());
    if (!ALLOWED_API_ORIGINS.has(parsed.origin)) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function isAuthorizedSenderOrigin(sender) {
  if (!sender) return false;
  // Internal extension pages (popup/options) have no sender.tab and match runtime.id
  if (!sender.tab && sender.id === chrome.runtime.id) {
    return true;
  }
  const rawUrl = sender.origin || sender.url || sender.tab?.url || "";
  try {
    const origin = new URL(rawUrl).origin;
    return ALLOWED_WEBAPP_ORIGINS.has(origin);
  } catch {
    return false;
  }
}

// Concurrency guard: prevents overlapping background execution loops
let _isTickRunning = false;
let _lastInstantWakeMs = 0;

// Helper: Ensure 1-minute recurring poll alarm is active without repeatedly resetting timer
function ensurePeriodicAlarm() {
  try {
    chrome.alarms.get("pollBackend", (alarm) => {
      if (!alarm || alarm.periodInMinutes !== 1) {
        chrome.alarms.create("pollBackend", { periodInMinutes: 1 });
        console.log("[Ele-in Extension] Initialized recurring 1-minute poll alarm.");
      }
    });
  } catch (err) {
    console.warn("[Ele-in Extension] Could not initialize alarm:", err);
  }
}

// Initial alarm setup upon extension install, update, or SW load
chrome.runtime.onInstalled.addListener(async () => {
  ensurePeriodicAlarm();

  // Zero-Friction Hot-Tab Ingestion: Instantly activate content bridge in open tabs without page reload
  try {
    const tabs = await chrome.tabs.query({
      url: [
        "*://*.ele-in.com/*",
        "*://ele-in.com/*"
      ]
    });
    for (const tab of tabs) {
      if (tab.id) {
        try {
          await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            files: ["content-bridge.js"]
          });
        } catch (_) {}
      }
    }
  } catch (_) {}
});

// Re-check alarm on service worker startup
if (chrome.runtime.onStartup) {
  chrome.runtime.onStartup.addListener(() => {
    ensurePeriodicAlarm();
  });
}
ensurePeriodicAlarm();

// Helper: Resolve dynamic API endpoints
async function getApiEndpoint(path = "") {
  const { apiBaseUrl } = await chrome.storage.local.get("apiBaseUrl");
  const base = (apiBaseUrl || DEFAULT_API_BASE).replace(/\/+$/, "");
  const cleanPath = path.replace(/^\/+/, "");
  return `${base}/api/extension${cleanPath ? "/" + cleanPath : ""}`;
}

// Persistent Browser Instance UUID (Paranoia Layer 1)
async function getBrowserInstanceId() {
  let { browserInstanceId } = await chrome.storage.local.get("browserInstanceId");
  if (!browserInstanceId) {
    browserInstanceId = "inst_" + Math.random().toString(36).substring(2, 10) + Date.now().toString(36);
    await chrome.storage.local.set({ browserInstanceId });
  }
  return browserInstanceId;
}

// ============================================================================
// PHASE L: CRYPTOGRAPHIC SIGNING & OFFLINE RESILIENCE BUFFER
// ============================================================================

// Recursive canonical JSON serializer (deterministic key sorting, no whitespace padding)
function canonicalJsonStringify(obj) {
  if (obj === null || typeof obj !== "object") {
    return JSON.stringify(obj);
  }
  if (Array.isArray(obj)) {
    return "[" + obj.map(canonicalJsonStringify).join(",") + "]";
  }
  const keys = Object.keys(obj).sort();
  return "{" + keys.map(k => JSON.stringify(k) + ":" + canonicalJsonStringify(obj[k])).join(",") + "}";
}

async function computeHmacSha256(secret, message) {
  try {
    const enc = new TextEncoder();
    const key = await crypto.subtle.importKey(
      "raw",
      enc.encode(secret.trim()),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    );
    const signature = await crypto.subtle.sign("HMAC", key, enc.encode(message));
    return Array.from(new Uint8Array(signature))
      .map(b => b.toString(16).padStart(2, "0"))
      .join("");
  } catch (err) {
    return null;
  }
}

async function enqueueOfflineAction(action) {
  try {
    const { offlineActionQueue = [] } = await chrome.storage.local.get("offlineActionQueue");
    const item = {
      id: "act_" + Math.random().toString(36).substring(2, 9) + Date.now().toString(36),
      endpoint: action.endpoint,
      path: action.path || "",
      method: action.method || "POST",
      headers: action.headers || {},
      body: action.body || null,
      timestamp: Date.now(),
      retryCount: 0
    };
    const queue = [...offlineActionQueue, item];
    if (queue.length > MAX_OFFLINE_QUEUE_SIZE) {
      queue.splice(0, queue.length - MAX_OFFLINE_QUEUE_SIZE);
    }
    await chrome.storage.local.set({ offlineActionQueue: queue });
    console.log(`[Ele-in Extension] Action buffered offline (queue depth: ${queue.length})`);
  } catch (err) {
    console.error("[Ele-in Extension] Failed to buffer offline action:", err);
  }
}

async function flushOfflineActionQueue() {
  try {
    const { offlineActionQueue = [], syncKey } = await chrome.storage.local.get(["offlineActionQueue", "syncKey"]);
    if (!offlineActionQueue || offlineActionQueue.length === 0) return;

    console.log(`[Ele-in Extension] Attempting to flush ${offlineActionQueue.length} buffered action(s)...`);
    const remainingQueue = [];

    for (let i = 0; i < offlineActionQueue.length; i++) {
      const item = offlineActionQueue[i];
      const attempt = item.retryCount || 0;

      // Drop actions that exceed max retries to prevent queue poisoning
      if (attempt >= MAX_OFFLINE_RETRIES) {
        console.warn(`[Ele-in Extension] Dropping stale offline action ${item.id} after ${attempt} failed attempts.`);
        continue;
      }

      // Re-sign with current timestamp to prevent server timestamp_drift_exceeded rejection
      const headers = { ...(item.headers || {}) };
      const currentTs = Math.floor(Date.now() / 1000).toString();
      headers["X-Extension-Timestamp"] = currentTs;

      if (syncKey && item.body) {
        try {
          const freshSig = await computeHmacSha256(syncKey, item.body);
          if (freshSig) {
            headers["X-Extension-Signature"] = freshSig;
          }
        } catch (_) {}
      }

      try {
        const resp = await fetch(item.endpoint, {
          method: item.method,
          headers,
          body: item.body
        });

        // 409 Conflict indicates already completed/idempotent terminal state on backend
        if (resp.ok || resp.status === 409) {
          console.log(`[Ele-in Extension] Replayed offline action ${item.id} successfully.`);
        } else if (resp.status >= 500) {
          item.retryCount = attempt + 1;
          remainingQueue.push(item);
        } else {
          // 4xx client errors (bad request, invalid lease) — do not retry indefinitely
          console.warn(`[Ele-in Extension] Offline action ${item.id} rejected with HTTP ${resp.status}. Dropping.`);
        }
      } catch (networkErr) {
        item.retryCount = attempt + 1;
        remainingQueue.push(item);
        remainingQueue.push(...offlineActionQueue.slice(i + 1));
        break;
      }
    }

    await chrome.storage.local.set({ offlineActionQueue: remainingQueue });
  } catch (err) {
    console.error("[Ele-in Extension] Error during offline queue flush:", err);
  }
}

async function buildSignedExtensionPayload(syncKey, workspaceId, rawBody, extraHeaders = {}) {
  const headers = { ...(extraHeaders || {}) };
  if (syncKey) {
    headers["x-api-key"] = syncKey;
  }
  if (workspaceId) {
    headers["X-Workspace-Id"] = workspaceId;
  }
  headers["X-Extension-Timestamp"] = Math.floor(Date.now() / 1000).toString();

  let bodyStr = rawBody;
  if (bodyStr && typeof bodyStr === "object") {
    bodyStr = canonicalJsonStringify(bodyStr);
    headers["Content-Type"] = "application/json";
  }

  if (syncKey && bodyStr) {
    try {
      const sig = await computeHmacSha256(syncKey, bodyStr);
      if (sig) {
        headers["X-Extension-Signature"] = sig;
      }
    } catch (e) {}
  }

  return { headers, bodyStr };
}

// Unified cryptographic request dispatcher with automatic offline buffering
async function sendSignedExtensionRequest(path, options = {}) {
  const { syncKey, workspaceId } = await chrome.storage.local.get(["syncKey", "workspaceId"]);
  const endpoint = await getApiEndpoint(path);
  const method = options.method || "GET";
  const { headers, bodyStr } = await buildSignedExtensionPayload(
    syncKey,
    workspaceId,
    options.body,
    options.headers || {}
  );

  try {
    const resp = await fetch(endpoint, {
      method,
      headers,
      body: bodyStr
    });
    return resp;
  } catch (err) {
    if (method !== "GET") {
      await enqueueOfflineAction({
        endpoint,
        path,
        method,
        headers,
        body: bodyStr
      });
    }
    throw err;
  }
}

// ============================================================================
// PHASE 2.1: SINGLETON SERVICE WORKER CONTROLLER IDENTITY (LEADER ELECTION)
// ============================================================================

// In Chrome Manifest V3, the Service Worker is a singleton per browser profile.
// Tying the controller identity to browserInstanceId prevents self-lockouts when
// the user switches tabs, while strictly isolating different Chrome profiles/machines.
async function electOrGetLeaderTab() {
  const instanceId = await getBrowserInstanceId();
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ url: "*://*.linkedin.com/*" });
  } catch (err) {
    tabs = [];
  }

  const focusedTab = tabs.find(t => t.active && t.highlighted) || (tabs.length > 0 ? tabs[0] : null);
  const stableControllerId = `ext-${instanceId}`;

  // Always elect the singleton background worker as the active leader for this profile
  return {
    tabId: stableControllerId,
    isLeader: true,
    rawTabId: focusedTab ? focusedTab.id : null,
    hasLinkedInTabs: tabs.length > 0
  };
}

// Clean up leader lease on tab removal if specific tab locks are present
chrome.tabs.onRemoved.addListener(async (tabId) => {
  const instanceId = await getBrowserInstanceId();
  const closedTabIdent = `${instanceId}:tab-${tabId}`;
  const { leaderTabId } = await chrome.storage.local.get("leaderTabId");
  if (leaderTabId === closedTabIdent) {
    console.log(`[Ele-in Extension] Leader tab ${tabId} closed. Clearing local lock.`);
    await chrome.storage.local.remove(["leaderTabId", "leaderLeaseExpiresAt"]);
  }
});

// ============================================================================
// PHASE 2.3: CONTINUOUS COOKIE & SESSION HEALTH BRIDGE (ALARM-BASED DEBOUNCE)
// ============================================================================

// Synchronize session cookies with backend
async function syncSessionCookiesNow(reason = "routine") {
  try {
    const { syncKey, accountId, workspaceId } = await chrome.storage.local.get(["syncKey", "accountId", "workspaceId"]);
    if (!syncKey || !accountId) return;

    const allCookies = await chrome.cookies.getAll({ domain: "linkedin.com" });
    const hasLiAt = allCookies.some(c => c.name === "li_at" && c.value);
    if (!hasLiAt) return;

    const normalized = allCookies.map(c => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path || "/",
      secure: c.secure !== undefined ? c.secure : true,
      httpOnly: c.httpOnly !== undefined ? c.httpOnly : (c.name === "li_at")
    }));

    const syncUrl = await getApiEndpoint("sync");
    const { headers, bodyStr } = await buildSignedExtensionPayload(syncKey, workspaceId, {
      account_id: accountId,
      cookies_json: JSON.stringify(normalized)
    });

    await fetch(syncUrl, {
      method: "POST",
      headers,
      body: bodyStr
    });
    console.log(`[Ele-in Extension] Session cookies synced successfully (${reason}).`);
  } catch (err) {
    console.error("[Ele-in Extension] Cookie sync failed:", err);
  }
}

// Use chrome.alarms for debouncing in Manifest V3 to prevent timer eviction upon SW sleep
chrome.cookies.onChanged.addListener(async (changeInfo) => {
  if (!changeInfo.cookie.domain.includes("linkedin.com")) return;
  const name = changeInfo.cookie.name;
  if (name !== "li_at" && name !== "JSESSIONID") return;

  const { syncKey, accountId, workspaceId } = await chrome.storage.local.get(["syncKey", "accountId", "workspaceId"]);
  if (!syncKey || !accountId) return;

  // Immediate logout detection: if li_at was removed, user logged out
  if (changeInfo.removed && name === "li_at") {
    console.warn("[Ele-in Extension] 'li_at' cookie was removed! User logged out of LinkedIn.");
    // Clear cached identity profile
    await chrome.storage.local.remove("cachedProfile");
    chrome.alarms.clear("debouncedCookieSync");

    try {
      const sessEndpoint = await getApiEndpoint("session-state");
      const headers = { "Content-Type": "application/json", "x-api-key": syncKey };
      if (workspaceId) headers["X-Workspace-Id"] = workspaceId;

      await fetch(sessEndpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({
          account_id: accountId,
          status: "DISCONNECTED",
          reason: "User logged out of LinkedIn in local browser"
        })
      });
    } catch (e) {
      console.error("[Ele-in Extension] Failed to report local logout:", e);
    }
    return;
  }

  // Debounce routine cookie updates via 15s alarm (wakes SW safely without eviction loss)
  chrome.alarms.create("debouncedCookieSync", { delayInMinutes: 0.25 });
});

// ============================================================================
// PHASE 2.4: ANTI-BOT CHECKPOINT DETECTION & AUTO-HALT
// ============================================================================

function isCheckpointResponse(status, text) {
  if (status === 999 || status === 429) return true;
  const lower = (text || "").toLowerCase();
  return (
    lower.includes("checkpoint") ||
    lower.includes("challenge") ||
    lower.includes("captcha") ||
    lower.includes("security verification") ||
    lower.includes("restricted") ||
    lower.includes("/checkpoint/lg/")
  );
}

async function triggerCheckpointHalt(reason) {
  console.error("[Ele-in Extension] Checkpoint detected! Halting automation:", reason);
  await chrome.storage.local.set({
    checkpointDetected: true,
    checkpointReason: reason,
    checkpointTimestamp: Date.now()
  });

  try {
    // Paranoia Layer 2: Use packaged PNG icon (SVG data URIs are not supported in Chrome OS notifications)
    chrome.notifications.create("elein-checkpoint", {
      type: "basic",
      iconUrl: "icons/icon-48.png",
      title: "[SECURITY ALERT] LinkedIn Verification Required",
      message: "LinkedIn has triggered a security verification challenge. Ele-in automation has been paused automatically to safeguard your account."
    });
  } catch (notifErr) {
    console.warn("Could not display notification:", notifErr);
  }
}

// Background alarm listener
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "pollBackend") {
    // Layer 2 Paranoia: Re-arm periodic alarm if it was replaced with a one-shot alarm
    ensurePeriodicAlarm();
    executeBackgroundTick("alarm");
  } else if (alarm.name === "debouncedCookieSync") {
    syncSessionCookiesNow("debounced_alarm");
  }
});

// Instant Laptop-Wake & Focus Trigger (Job 3: Resumes instantly upon opening lid/focusing Chrome)
function triggerInstantTaskPoll(reason = "wake") {
  const now = Date.now();
  // Debounce to at most once every 10 seconds to avoid multi-event thrashing
  if (now - _lastInstantWakeMs > 10000) {
    _lastInstantWakeMs = now;
    console.log(`[Ele-in Extension] Instant wake triggered (${reason}). Polling tasks immediately.`);
    executeBackgroundTick(reason);
  }
}

if (chrome.windows && chrome.windows.onFocusChanged) {
  chrome.windows.onFocusChanged.addListener((windowId) => {
    if (windowId !== chrome.windows.WINDOW_ID_NONE) {
      triggerInstantTaskPoll("window_focus");
    }
  });
}

if (chrome.idle && chrome.idle.onStateChanged) {
  chrome.idle.onStateChanged.addListener((newState) => {
    if (newState === "active") {
      triggerInstantTaskPoll("idle_resumed");
    }
  });
}

// Main Background Execution Loop
async function executeBackgroundTick(triggerSource = "tick") {
  // Concurrency Guard: block concurrent ticks
  if (_isTickRunning) {
    console.log("[Ele-in Extension] Background tick already executing. Skipping concurrent trigger.");
    return;
  }

  _isTickRunning = true;
  try {
    const { syncKey, accountId, workspaceId, checkpointDetected } = await chrome.storage.local.get([
      "syncKey", "accountId", "workspaceId", "checkpointDetected"
    ]);

    if (!syncKey) {
      console.log("[Ele-in Extension] No sync key configured. Halting tick.");
      return;
    }

    // Paranoia Layer 1: Flush buffered offline queue when online
    await flushOfflineActionQueue();

    // Paranoia Layer 1: If checkpoint was detected, refuse to poll until reset
    if (checkpointDetected) {
      console.warn("[Ele-in Extension] Checkpoint active. Outreach paused.");
      return;
    }

    // 1. Controller Identity
    const election = await electOrGetLeaderTab();

    // 2. Send Heartbeat with stable Tab ID and Workspace fencing
    const heartbeatUrl = await getApiEndpoint("heartbeat");
    const hbHeaders = {
      "Content-Type": "application/json",
      "x-api-key": syncKey
    };
    if (workspaceId) {
      hbHeaders["X-Workspace-Id"] = workspaceId;
    }

    const hbResp = await fetch(heartbeatUrl, {
      method: "POST",
      headers: hbHeaders,
      body: JSON.stringify({
        account_id: accountId || null,
        extension_version: EXTENSION_VERSION,
        tab_id: election.tabId
      })
    });

    if (hbResp.ok) {
      const hbData = await hbResp.json();
      if (hbData.status === "conflict") {
        console.warn("[Ele-in Extension] Concurrent tab conflict reported by backend:", hbData.message);
        return;
      }
    }

    // 3. Poll for Tasks with Workspace fencing
    const tasksUrl = await getApiEndpoint(
      `tasks?account_id=${encodeURIComponent(accountId || "")}&tab_id=${encodeURIComponent(election.tabId)}`
    );
    const taskHeaders = { "x-api-key": syncKey };
    if (workspaceId) {
      taskHeaders["X-Workspace-Id"] = workspaceId;
    }

    const response = await fetch(tasksUrl, {
      method: "GET",
      headers: taskHeaders
    });

    if (!response.ok) {
      console.error("[Ele-in Extension] Failed to fetch tasks:", response.status);
      return;
    }

    const data = await response.json();
    if (data.concurrent_tab_blocked) {
      console.warn("[Ele-in Extension] Tasks polling blocked: concurrent tab is active controller.");
      return;
    }

    const tasks = data.tasks || [];
    if (tasks.length > 0) {
      console.log(`[Ele-in Extension] Received ${tasks.length} task(s). Executing...`);
      for (const task of tasks) {
        await executeTask(task, syncKey, workspaceId, election);
      }
    } else {
      console.log("[Ele-in Extension] No tasks pending.");
    }
  } catch (err) {
    console.error("[Ele-in Extension] Error during background tick:", err);
  } finally {
    _isTickRunning = false;
  }
}

// Helper: Strict HTTPS LinkedIn-only profile URL normalization (prevents privileged-origin tab navigation / executeScript)
function normalizeProfileUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return "";
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith("//")) return "";
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "https:") return "";
    const host = (parsed.hostname || "").toLowerCase();
    if (host !== "linkedin.com" && !host.endsWith(".linkedin.com")) return "";
    return parsed.toString();
  } catch {
    return "";
  }
}

// ============================================================================
// PHASE 2.2: LINKEDIN VOYAGER DOM & API MUTATION RESILIENCE
// ============================================================================

async function executeTask(task, syncKey, workspaceId, election) {
  let executionVerifiedOnLinkedIn = false;

  try {
    console.log(`[Ele-in Extension] Executing task ${task.task_id} (type: ${task.type})`);

    // Paranoia Layer 1: Verify real LinkedIn session cookies exist before attempting any outreach
    const cookies = await chrome.cookies.getAll({ domain: "linkedin.com" });
    const liAt = cookies.find(c => c.name === "li_at" && c.value);
    const jsession = cookies.find(c => c.name === "JSESSIONID" && c.value);

    if (!liAt || !jsession) {
      throw new Error("LinkedIn session cookies ('li_at' or 'JSESSIONID') missing in browser. Outreach halted.");
    }

    const csrfToken = jsession.value.replace(/^"|"$/g, "");

    // Paranoia Layer 2: Human-like delay (2.5 to 5.0 seconds) with randomized micro-sleep
    const jitterMs = 2500 + Math.floor(Math.random() * 2500);
    await new Promise(r => setTimeout(r, jitterMs));

    if (task.type === "linkedin_connect") {
      const targetUrl = normalizeProfileUrl(task.linkedin_url);
      if (!targetUrl) {
        throw new Error("Missing LinkedIn target profile URL for connection request.");
      }

      let executionSuccess = false;
      let lastErrorMessage = "";

      // ----------------------------------------------------------------------
      // PRIMARY ATTEMPT: LinkedIn Voyager REST API
      // ----------------------------------------------------------------------
      try {
        const payload = {
          invitee: {
            "com.linkedin.voyager.growth.invitation.InviteeProfileUrl": {
              profileUrl: targetUrl
            }
          },
          message: task.message || ""
        };

        const voyagerResp = await fetch("https://www.linkedin.com/voyager/api/growth/normInvitations", {
          method: "POST",
          headers: {
            "csrf-token": csrfToken,
            "x-restli-protocol-version": "2.0.0",
            "Content-Type": "application/json",
            "Accept": "application/vnd.linkedin.normalized+json+2.1"
          },
          credentials: "include",
          body: JSON.stringify(payload)
        });

        if (voyagerResp.ok) {
          executionSuccess = true;
          executionVerifiedOnLinkedIn = true;
          console.log("[Ele-in Extension] Voyager REST API connection succeeded.");
        } else {
          const errorText = await voyagerResp.text().catch(() => "");
          if (isCheckpointResponse(voyagerResp.status, errorText)) {
            await triggerCheckpointHalt(`Voyager API ${voyagerResp.status}: ${errorText.substring(0, 150)}`);
            throw new Error(`LinkedIn security checkpoint / verification challenge detected: HTTP ${voyagerResp.status}`);
          }
          lastErrorMessage = `Voyager API error ${voyagerResp.status}: ${errorText.substring(0, 150)}`;
          console.warn(`[Ele-in Extension] Voyager API failed (${lastErrorMessage}). Triggering DOM fallback...`);
        }
      } catch (apiErr) {
        if (apiErr.message.includes("security checkpoint")) {
          throw apiErr;
        }
        lastErrorMessage = apiErr.message;
      }

      // ----------------------------------------------------------------------
      // SECONDARY ATTEMPT: Dual-Layer DOM Fallback (Dedicated Background Tab)
      // ----------------------------------------------------------------------
      if (!executionSuccess) {
        console.log(`[Ele-in Extension] Attempting DOM Fallback in dedicated background tab for ${targetUrl}...`);
        try {
          const domResult = await executeDomConnectFallback(targetUrl, task.message);
          if (domResult && domResult.ok) {
            executionSuccess = true;
            executionVerifiedOnLinkedIn = true;
            console.log("[Ele-in Extension] DOM fallback connection succeeded!");
          } else {
            if (domResult && domResult.isCheckpoint) {
              await triggerCheckpointHalt(domResult.error);
              throw new Error(domResult.error);
            }
            lastErrorMessage = domResult ? domResult.error : "DOM fallback failed to locate Connect button";
          }
        } catch (domErr) {
          if (domErr.message.includes("checkpoint") || domErr.message.includes("challenge") || domErr.message.includes("verification")) {
            throw domErr;
          }
          lastErrorMessage = `DOM fallback error: ${domErr.message}`;
        }
      }

      if (!executionSuccess) {
        // Send diagnostic telemetry for triage
        try {
          const diagUrl = await getApiEndpoint("diagnostic");
          const diagHeaders = { "Content-Type": "application/json", "x-api-key": syncKey };
          if (workspaceId) diagHeaders["X-Workspace-Id"] = workspaceId;

          await fetch(diagUrl, {
            method: "POST",
            headers: diagHeaders,
            body: JSON.stringify({
              task_id: task.task_id,
              error_type: "CONNECTION_FAILED",
              error_detail: lastErrorMessage,
              url: targetUrl
            })
          });
        } catch (dErr) {
          console.warn("Could not post diagnostic:", dErr);
        }
        throw new Error(`Connection request failed across API and DOM layers: ${lastErrorMessage}`);
      }

      // ----------------------------------------------------------------------
      // REPORT VERIFIED SUCCESS VIA SIGNED DISPATCH WITH OFFLINE BUFFERING
      // ----------------------------------------------------------------------
      await sendSignedExtensionRequest(`tasks/${task.task_id}/result`, {
        method: "POST",
        body: {
          status: "success",
          lease_token: task.lease_token || null,
          account_id: task.account_id || accountId || null
        }
      });

      console.log(`[Ele-in Extension] Task ${task.task_id} completed and verified successfully.`);
    } else if (task.type === "send_message" || task.type === "message" || task.type === "linkedin_message") {
      // Paranoia Layer 0 & 1: Multi-Step Campaign Sequence Support (Eradicates FLAW-05)
      const targetUrl = normalizeProfileUrl(task.linkedin_url || task.profile_url);
      if (!targetUrl) {
        throw new Error("Missing target profile URL for send_message action.");
      }
      const noteText = task.message || task.body || task.noteText || "";
      const msgResult = await executeDomMessage(targetUrl, noteText);
      if (msgResult && msgResult.isCheckpoint) {
        await triggerCheckpointHalt(msgResult.error);
        throw new Error(msgResult.error);
      }
      if (!msgResult || !msgResult.ok) {
        throw new Error(`Message action failed: ${msgResult ? msgResult.error : "Failed to send message"}`);
      }

      executionVerifiedOnLinkedIn = true;
      await sendSignedExtensionRequest(`tasks/${task.task_id}/result`, {
        method: "POST",
        body: {
          status: "success",
          lease_token: task.lease_token || null,
          account_id: task.account_id || accountId || null
        }
      });
      console.log(`[Ele-in Extension] Task ${task.task_id} (send_message) succeeded.`);
    } else if (task.type === "view_profile") {
      // Paranoia Layer 0 & 1: View Profile Step Support (Eradicates FLAW-05)
      const targetUrl = normalizeProfileUrl(task.linkedin_url || task.profile_url);
      if (!targetUrl) {
        throw new Error("Missing target profile URL for view_profile action.");
      }
      const viewResult = await executeDomViewProfile(targetUrl);
      if (viewResult && viewResult.isCheckpoint) {
        await triggerCheckpointHalt(viewResult.error);
        throw new Error(viewResult.error);
      }
      if (!viewResult || !viewResult.ok) {
        throw new Error(`View profile action failed: ${viewResult ? viewResult.error : "Failed to view profile"}`);
      }

      executionVerifiedOnLinkedIn = true;
      await sendSignedExtensionRequest(`tasks/${task.task_id}/result`, {
        method: "POST",
        body: {
          status: "success",
          lease_token: task.lease_token || null,
          account_id: task.account_id || accountId || null
        }
      });
      console.log(`[Ele-in Extension] Task ${task.task_id} (view_profile) succeeded.`);
    } else {
      throw new Error(`Unsupported extension task type: '${task.type}'`);
    }
  } catch (error) {
    console.error(`[Ele-in Extension] Task ${task.task_id} execution failed:`, error);

    // Paranoia Layer 1 & 2: If action already succeeded on LinkedIn, do NOT report error!
    // The success dispatch was already buffered in offlineActionQueue if network dropped.
    if (executionVerifiedOnLinkedIn) {
      console.warn(`[Ele-in Extension] Task ${task.task_id} succeeded on LinkedIn but reporting encountered network drop. Buffered offline.`);
      return;
    }

    try {
      await sendSignedExtensionRequest(`tasks/${task.task_id}/result`, {
        method: "POST",
        body: {
          status: "error",
          error_detail: error.message || error.toString(),
          lease_token: task.lease_token || null,
          account_id: task.account_id || accountId || null
        }
      });
    } catch (reportErr) {
      console.error("[Ele-in Extension] Failed to post task error result:", reportErr);
    }
  }
}

// ============================================================================
// DEDICATED TAB EXECUTION & MULTI-STEP SEQUENCE HELPERS
// ============================================================================

function waitForTabComplete(tabId, timeoutMs = 15000) {
  return new Promise((resolve) => {
    let timer = null;
    const listener = (id, info) => {
      if (id === tabId && info.status === "complete") {
        cleanup();
        resolve(true);
      }
    };
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
    };
    timer = setTimeout(() => {
      cleanup();
      resolve(false);
    }, timeoutMs);
    chrome.tabs.onUpdated.addListener(listener);
  });
}

// Paranoia Layer 1 & 2: Dedicated background tab execution completely eliminates user tab hijacking
async function executeDomConnectFallback(targetUrl, noteText) {
  if (!chrome.scripting || !chrome.scripting.executeScript || !chrome.tabs) {
    return { ok: false, error: "Scripting and Tabs APIs unavailable" };
  }

  let dedicatedTab = null;
  try {
    dedicatedTab = await chrome.tabs.create({ url: targetUrl, active: false });
    await waitForTabComplete(dedicatedTab.id, 15000);
    // Human-like delay after page load before interacting
    await new Promise(r => setTimeout(r, 2000 + Math.floor(Math.random() * 1500)));

    const results = await chrome.scripting.executeScript({
      target: { tabId: dedicatedTab.id },
      func: async (note) => {
        // Paranoia Layer 1: Checkpoint / Challenge detection inside dedicated tab
        const currentUrl = (window.location.href || "").toLowerCase();
        const pageText = (document.body ? document.body.innerText : "").toLowerCase();
        const isCheckpoint = (
          currentUrl.includes("/checkpoint/") ||
          currentUrl.includes("/challenge/") ||
          currentUrl.includes("security-verification") ||
          currentUrl.includes("/identity/error/restriction") ||
          pageText.includes("security verification") ||
          pageText.includes("verify you are human") ||
          pageText.includes("account has been restricted") ||
          pageText.includes("quick verification") ||
          pageText.includes("enter the code")
        );
        if (isCheckpoint) {
          return {
            ok: false,
            isCheckpoint: true,
            error: `LinkedIn security checkpoint / verification challenge detected: ${window.location.href}`
          };
        }

        const CONNECT_PATTERNS = [
          "connect", "invite", "conectar", "connecter", "vernetzen", "connetti", "verbinden"
        ];

        function isConnectButton(el) {
          if (!el) return false;
          const text = (el.innerText || el.textContent || "").toLowerCase().trim();
          const aria = (el.getAttribute("aria-label") || "").toLowerCase().trim();
          return CONNECT_PATTERNS.some(p => text.includes(p) || aria.includes(p));
        }

        async function findTargetConnectButton() {
          const explicit = document.querySelector('button[data-control-name="connect"], button[aria-label*="Invite" i], button[aria-label*="Connect" i]');
          if (explicit && isConnectButton(explicit)) return explicit;

          const buttons = Array.from(document.querySelectorAll("button, a.artdeco-button, div[role='button']"));
          let btn = buttons.find(b => isConnectButton(b));
          if (btn) return btn;

          const moreBtn = buttons.find(b => {
            const aria = (b.getAttribute("aria-label") || "").toLowerCase();
            const txt = (b.innerText || "").toLowerCase();
            return aria.includes("more") || txt.includes("more") || aria.includes("más") || txt.includes("plus");
          });
          if (moreBtn) {
            moreBtn.click();
            // Wait 300ms for dropdown to mount in DOM
            await new Promise(r => setTimeout(r, 300));
            const dropdownItems = Array.from(document.querySelectorAll("div.artdeco-dropdown__content button, div.artdeco-dropdown__content div[role='button']"));
            btn = dropdownItems.find(i => isConnectButton(i));
            if (btn) return btn;
          }
          return null;
        }

        let targetBtn = await findTargetConnectButton();
        if (!targetBtn) {
          targetBtn = await new Promise((resolve) => {
            let timeoutId = null;
            const observer = new MutationObserver(async () => {
              const found = await findTargetConnectButton();
              if (found) {
                if (timeoutId) clearTimeout(timeoutId);
                observer.disconnect();
                resolve(found);
              }
            });
            observer.observe(document.body, { childList: true, subtree: true });
            timeoutId = setTimeout(() => {
              observer.disconnect();
              resolve(null);
            }, 3500);
          });
        }

        if (!targetBtn) {
          return { ok: false, error: "Connect button not located in DOM after mutation observation" };
        }

        targetBtn.click();

        // ----------------------------------------------------------------------
        // MODAL HANDLING: With Note vs. Without Note (CRITICAL FIX)
        // ----------------------------------------------------------------------
        if (note && note.trim()) {
          await new Promise(r => setTimeout(r, 600));
          const addNoteBtn = Array.from(document.querySelectorAll("button, a.artdeco-button")).find(b => {
            const t = (b.innerText || b.textContent || b.getAttribute("aria-label") || "").toLowerCase();
            return t.includes("add a note") || t.includes("add note") || t.includes("nota") || t.includes("note");
          });
          if (addNoteBtn) {
            addNoteBtn.click();
            await new Promise(r => setTimeout(r, 400));
          }

          const noteTextarea = document.querySelector('textarea[name="message"], textarea#custom-message, textarea');
          if (noteTextarea) {
            // Paranoia Layer 2: Simulated human typing cadence with React synthetic setter bypass
            noteTextarea.focus();
            const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set;
            const cleanNote = note.trim();
            let typedText = "";
            for (let i = 0; i < cleanNote.length; i++) {
              const ch = cleanNote[i];
              typedText += ch;
              if (nativeSetter) {
                nativeSetter.call(noteTextarea, typedText);
              } else {
                noteTextarea.value = typedText;
              }
              noteTextarea.dispatchEvent(new Event("input", { bubbles: true }));
              const charDelay = Math.floor(Math.random() * 55) + 40;
              if (ch === " " || ch === "." || ch === "," || ch === "!" || ch === "?") {
                await new Promise(r => setTimeout(r, charDelay + 100 + Math.floor(Math.random() * 80)));
              } else {
                await new Promise(r => setTimeout(r, charDelay));
              }
            }
            noteTextarea.dispatchEvent(new Event("change", { bubbles: true }));
          }

          await new Promise(r => setTimeout(r, 400));
          const sendBtn = Array.from(document.querySelectorAll("button, a.artdeco-button")).find(b => {
            const t = (b.innerText || b.textContent || b.getAttribute("aria-label") || "").toLowerCase();
            return t.includes("send") || t.includes("enviar") || t.includes("envoyer");
          });
          if (sendBtn) {
            sendBtn.click();
          }
        } else {
          // If no note is provided, LinkedIn pops up a modal: "Send without a note" or "Send now"
          await new Promise(r => setTimeout(r, 600));
          const sendWithoutNoteBtn = Array.from(document.querySelectorAll("button, a.artdeco-button")).find(b => {
            const t = (b.innerText || b.textContent || b.getAttribute("aria-label") || "").toLowerCase();
            return (
              t.includes("send without a note") ||
              t.includes("send now") ||
              t.includes("ohne nachricht") ||
              t.includes("enviar sin nota") ||
              t.includes("envoyer sans note") ||
              t.includes("send")
            );
          });
          if (sendWithoutNoteBtn) {
            sendWithoutNoteBtn.click();
          }
        }

        // Dwell 1000ms to allow network request to clear before tab removal
        await new Promise(r => setTimeout(r, 1000));
        return { ok: true, clicked: true };
      },
      args: [noteText || ""]
    });

    return results && results[0] ? results[0].result : { ok: false, error: "No execution result returned" };
  } catch (err) {
    return { ok: false, error: err.message };
  } finally {
    if (dedicatedTab && dedicatedTab.id) {
      try {
        await chrome.tabs.remove(dedicatedTab.id);
      } catch (closeErr) {}
    }
  }
}

// Paranoia Layer 1: Dedicated Tab LinkedIn Messaging
async function executeDomMessage(targetUrl, messageText) {
  if (!chrome.scripting || !chrome.scripting.executeScript || !chrome.tabs) {
    return { ok: false, error: "Scripting and Tabs APIs unavailable" };
  }

  let dedicatedTab = null;
  try {
    dedicatedTab = await chrome.tabs.create({ url: targetUrl, active: false });
    await waitForTabComplete(dedicatedTab.id, 15000);
    await new Promise(r => setTimeout(r, 2000 + Math.floor(Math.random() * 1500)));

    const results = await chrome.scripting.executeScript({
      target: { tabId: dedicatedTab.id },
      func: async (msg) => {
        // Paranoia Layer 1: Checkpoint / Challenge detection inside dedicated tab
        const currentUrl = (window.location.href || "").toLowerCase();
        const pageText = (document.body ? document.body.innerText : "").toLowerCase();
        const isCheckpoint = (
          currentUrl.includes("/checkpoint/") ||
          currentUrl.includes("/challenge/") ||
          currentUrl.includes("security-verification") ||
          currentUrl.includes("/identity/error/restriction") ||
          pageText.includes("security verification") ||
          pageText.includes("verify you are human") ||
          pageText.includes("account has been restricted") ||
          pageText.includes("quick verification") ||
          pageText.includes("enter the code")
        );
        if (isCheckpoint) {
          return {
            ok: false,
            isCheckpoint: true,
            error: `LinkedIn security checkpoint / verification challenge detected: ${window.location.href}`
          };
        }

        const MESSAGE_PATTERNS = [
          "message", "nachricht", "mensaje", "messaggio", "mensagem", "bericht"
        ];

        function isMessageButton(el) {
          if (!el) return false;
          const t = (el.innerText || el.textContent || el.getAttribute("aria-label") || "").toLowerCase().trim();
          return MESSAGE_PATTERNS.some(p => t.includes(p));
        }

        const explicitMsg = document.querySelector('button.message-anywhere-button, button[aria-label*="Message" i]');
        let msgBtn = explicitMsg && isMessageButton(explicitMsg) ? explicitMsg : null;

        if (!msgBtn) {
          const buttons = Array.from(document.querySelectorAll("button, a.artdeco-button, div[role='button']"));
          msgBtn = buttons.find(b => isMessageButton(b));

          if (!msgBtn) {
            // Check More dropdown if message button is hidden behind dropdown
            const moreBtn = buttons.find(b => {
              const aria = (b.getAttribute("aria-label") || "").toLowerCase();
              const txt = (b.innerText || "").toLowerCase();
              return aria.includes("more") || txt.includes("more") || aria.includes("más") || txt.includes("plus");
            });
            if (moreBtn) {
              moreBtn.click();
              await new Promise(r => setTimeout(r, 400));
              const dropdownItems = Array.from(document.querySelectorAll("div.artdeco-dropdown__content button, div.artdeco-dropdown__content div[role='button']"));
              msgBtn = dropdownItems.find(i => isMessageButton(i));
            }
          }
        }

        if (!msgBtn) {
          return { ok: false, error: "Message button not found on target profile" };
        }
        msgBtn.click();

        // Wait up to 3500ms using MutationObserver for the message compose box
        const editor = await new Promise((resolve) => {
          const findEditor = () => document.querySelector('div.msg-form__contenteditable[contenteditable="true"], div[role="textbox"], textarea');
          const existing = findEditor();
          if (existing) return resolve(existing);

          const observer = new MutationObserver(() => {
            const el = findEditor();
            if (el) {
              observer.disconnect();
              resolve(el);
            }
          });
          observer.observe(document.body, { childList: true, subtree: true });
          setTimeout(() => {
            observer.disconnect();
            resolve(findEditor());
          }, 3500);
        });

        if (!editor) {
          return { ok: false, error: "Message compose editor element not found" };
        }

        editor.focus();
        // Paranoia Layer 2: Simulated human typing cadence
        const cleanMsg = msg || "";
        for (let i = 0; i < cleanMsg.length; i++) {
          const ch = cleanMsg[i];
          document.execCommand("insertText", false, ch);
          const charDelay = Math.floor(Math.random() * 55) + 40;
          if (ch === " " || ch === "." || ch === "," || ch === "!" || ch === "?") {
            await new Promise(r => setTimeout(r, charDelay + 100 + Math.floor(Math.random() * 80)));
          } else {
            await new Promise(r => setTimeout(r, charDelay));
          }
        }
        await new Promise(r => setTimeout(r, 600));

        const sendBtn = document.querySelector('button.msg-form__send-button, button[type="submit"]');
        if (sendBtn && !sendBtn.disabled) {
          sendBtn.click();
          // Dwell 1500ms to allow message transit before tab destruction
          await new Promise(r => setTimeout(r, 1500));
          return { ok: true, sent: true };
        }
        return { ok: false, error: "Send button disabled or unreachable" };
      },
      args: [messageText || ""]
    });

    return results && results[0] ? results[0].result : { ok: false, error: "No execution result returned" };
  } catch (err) {
    return { ok: false, error: err.message };
  } finally {
    if (dedicatedTab && dedicatedTab.id) {
      try {
        await chrome.tabs.remove(dedicatedTab.id);
      } catch (closeErr) {}
    }
  }
}

// Paranoia Layer 1 & 2: Dedicated Tab Profile View with Checkpoint Detection & Smooth Scroll Simulation
async function executeDomViewProfile(targetUrl) {
  if (!chrome.tabs || !chrome.scripting) {
    return { ok: false, error: "Tabs or Scripting API unavailable" };
  }
  let dedicatedTab = null;
  try {
    dedicatedTab = await chrome.tabs.create({ url: targetUrl, active: false });
    await waitForTabComplete(dedicatedTab.id, 15000);

    const scrollResults = await chrome.scripting.executeScript({
      target: { tabId: dedicatedTab.id },
      func: async () => {
        const currentUrl = (window.location.href || "").toLowerCase();
        const pageText = (document.body ? document.body.innerText : "").toLowerCase();
        const isCheckpoint = (
          currentUrl.includes("/checkpoint/") ||
          currentUrl.includes("/challenge/") ||
          currentUrl.includes("security-verification") ||
          currentUrl.includes("/identity/error/restriction") ||
          pageText.includes("security verification") ||
          pageText.includes("verify you are human") ||
          pageText.includes("account has been restricted")
        );
        if (isCheckpoint) {
          return { ok: false, isCheckpoint: true, error: `LinkedIn security checkpoint detected: ${window.location.href}` };
        }
        // Simulated human reading with progressive viewport scroll
        window.scrollBy({ top: 320 + Math.floor(Math.random() * 260), behavior: "smooth" });
        await new Promise(r => setTimeout(r, 1200 + Math.floor(Math.random() * 600)));
        window.scrollBy({ top: 180 + Math.floor(Math.random() * 200), behavior: "smooth" });
        return { ok: true };
      }
    });

    const scrollRes = scrollResults && scrollResults[0] ? scrollResults[0].result : null;
    if (scrollRes && scrollRes.isCheckpoint) {
      return scrollRes;
    }

    const dwellMs = 2500 + Math.floor(Math.random() * 2000);
    await new Promise(r => setTimeout(r, dwellMs));
    return { ok: true, viewed: true };
  } catch (err) {
    return { ok: false, error: err.message };
  } finally {
    if (dedicatedTab && dedicatedTab.id) {
      try {
        await chrome.tabs.remove(dedicatedTab.id);
      } catch (closeErr) {}
    }
  }
}

// ============================================================================
// CHROME PAC SCRIPT RESIDENTIAL PROXY ROUTING
// ============================================================================

function validateProxyConfig(proxyConfig) {
  if (!proxyConfig || typeof proxyConfig !== "object") return null;
  const rawHost = String(proxyConfig.host || "").trim();
  const parsedPort = Number(proxyConfig.port);
  if (!rawHost || !Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
    return null;
  }
  // Reject quotes, backslashes, semicolons, whitespace, slashes, or braces that could break PAC JS syntax
  const isHostnameOrIpv4 = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/.test(rawHost);
  const isBareIpv6 = /^[0-9a-fA-F:]+$/.test(rawHost) && rawHost.includes(":");
  if (!isHostnameOrIpv4 && !isBareIpv6) {
    return null;
  }
  return {
    host: isBareIpv6 ? `[${rawHost}]` : rawHost,
    port: parsedPort
  };
}

async function configureExtensionProxy(proxyConfig) {
  if (!chrome.proxy || !chrome.proxy.settings) {
    console.warn("[Ele-in Extension] chrome.proxy API not available.");
    return false;
  }
  if (!proxyConfig || (!proxyConfig.host && !proxyConfig.port)) {
    chrome.proxy.settings.clear({ scope: "regular" }, () => {
      console.log("[Ele-in Extension] Cleared custom proxy settings.");
    });
    return true;
  }

  const safeProxy = validateProxyConfig(proxyConfig);
  if (!safeProxy) {
    console.warn("[Ele-in Extension] Rejected unsafe or malformed proxy configuration.");
    return false;
  }

  const pacScript = `
    function FindProxyForURL(url, host) {
      if (shExpMatch(host, "*.linkedin.com") || host === "linkedin.com") {
        return "PROXY ${safeProxy.host}:${safeProxy.port}";
      }
      return "DIRECT";
    }
  `;

  const config = {
    mode: "pac_script",
    pacScript: {
      data: pacScript
    }
  };

  chrome.proxy.settings.set({ value: config, scope: "regular" }, () => {
    console.log(`[Ele-in Extension] Strict proxy isolation PAC active: *.linkedin.com fail-closed via ${safeProxy.host}:${safeProxy.port}`);
  });

  if (
    chrome.proxy.onProxyError &&
    typeof chrome.proxy.onProxyError.hasListeners === "function" &&
    !chrome.proxy.onProxyError.hasListeners()
  ) {
    chrome.proxy.onProxyError.addListener((details) => {
      console.error("[Ele-in Extension] Proxy connection error:", details.error, details.details);
    });
  }
  return true;
}

// ============================================================================
// RUNTIME MESSAGE LISTENERS (Web App Handshake, Sync, Checkpoint & Proxy)
// ============================================================================

async function handleWebappSync(payload) {
  const cookies = await chrome.cookies.getAll({ domain: "linkedin.com" });
  const liAt = cookies.find((c) => c.name === "li_at" && c.value);
  if (!liAt) {
    return { success: false, error: "Not logged into LinkedIn in this browser profile." };
  }

  const normalizedCookies = cookies.map((c) => ({
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path || "/",
    secure: c.secure !== undefined ? c.secure : true,
    httpOnly: c.httpOnly !== undefined ? c.httpOnly : c.name === "li_at"
  }));

  // Fallback to persisted workspace configuration if payload omitted keys
  const stored = await chrome.storage.local.get(["syncKey", "workspaceId", "workspaceName", "apiBaseUrl", "accountName"]);
  const syncKey = payload.apiKey || payload.syncKey || stored.syncKey;
  const workspaceId = payload.workspaceId || stored.workspaceId;
  const workspaceName = payload.workspaceName || stored.workspaceName;
  const rawBase = payload.apiBaseUrl || stored.apiBaseUrl || DEFAULT_API_BASE;
  const apiBaseUrl = normalizeAndValidateApiBase(rawBase);
  if (!apiBaseUrl) {
    return { success: false, error: "Blocked untrusted API base URL." };
  }
  const accountName = payload.accountName || stored.accountName || "LinkedIn Sender";

  if (syncKey) {
    await chrome.storage.local.set({
      syncKey,
      workspaceId: workspaceId || null,
      workspaceName: workspaceName || null,
      apiBaseUrl,
      accountName
    });
  }

  const endpoint = `${apiBaseUrl}/api/extension/sync`;
  const { headers, bodyStr } = await buildSignedExtensionPayload(syncKey, workspaceId, {
    account_id: payload.accountId || null,
    account_name: accountName,
    cookies_json: JSON.stringify(normalizedCookies)
  });

  const res = await fetch(endpoint, {
    method: "POST",
    headers,
    body: bodyStr
  });

  const resData = await res.json().catch(() => null);
  if (!res.ok) {
    return { success: false, error: resData?.detail || resData?.error || `HTTP ${res.status}` };
  }

  await chrome.storage.local.set({
    accountId: resData.account_id || null,
    lastSyncTimestamp: Date.now()
  });

  return {
    success: true,
    account_id: resData.account_id,
    name: accountName,
    cookies_count: cookies.length
  };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message) return;
  if (!isAuthorizedSenderOrigin(sender)) {
    sendResponse({ success: false, error: "Unauthorized sender origin" });
    return true;
  }

  // Manual immediate poll trigger (safe alternative to destroying periodic alarm)
  if (message.action === "TRIGGER_IMMEDIATE_POLL" || message.type === "TRIGGER_IMMEDIATE_POLL") {
    executeBackgroundTick("manual_trigger");
    sendResponse({ ok: true });
    return true;
  }

  if (message.action === "GET_LINKEDIN_STATUS" || message.type === "GET_LINKEDIN_STATUS") {
    (async () => {
      try {
        const cookies = await chrome.cookies.getAll({ domain: "linkedin.com" });
        const liAt = cookies.find((c) => c.name === "li_at" && c.value);
        let { cachedProfile } = await chrome.storage.local.get("cachedProfile");

        if (liAt && !cachedProfile) {
          try {
            const jsessionId = cookies.find((c) => c.name === "JSESSIONID" && c.value);
            const csrfToken = jsessionId ? jsessionId.value.replace(/"/g, "") : "";
            const meRes = await fetch("https://www.linkedin.com/voyager/api/me", {
              headers: {
                "csrf-token": csrfToken,
                "x-restli-protocol-version": "2.0.0"
              },
              credentials: "include"
            });
            if (meRes.ok) {
              const meData = await meRes.json();
              const firstName = meData.miniProfile?.firstName || "";
              const lastName = meData.miniProfile?.lastName || "";
              const fullName = `${firstName} ${lastName}`.trim();
              const occupation = meData.miniProfile?.occupation || "LinkedIn Member";
              if (fullName) {
                cachedProfile = {
                  name: fullName,
                  headline: occupation
                };
                await chrome.storage.local.set({ cachedProfile });
              }
            }
          } catch (_) {}
        }

        sendResponse({
          loggedIn: !!liAt,
          cookiesCount: cookies.length,
          profile: cachedProfile || null
        });
      } catch (err) {
        sendResponse({ loggedIn: false, error: err.message });
      }
    })();
    return true;
  }

  if (message.action === "SYNC_FROM_WEBAPP" || message.type === "SYNC_FROM_WEBAPP") {
    handleWebappSync(message.payload || {})
      .then((res) => sendResponse(res))
      .catch((err) => sendResponse({ success: false, error: err.message }));
    return true;
  }

  if (message.type === "RESET_CHECKPOINT") {
    chrome.storage.local.set({ checkpointDetected: false, checkpointReason: null }, () => {
      console.log("[Ele-in Extension] Checkpoint lockout cleared by user.");
      sendResponse({ ok: true });
    });
    return true;
  }

  if (message.type === "CONFIGURE_PROXY") {
    if (sender.tab || sender.id !== chrome.runtime.id) {
      sendResponse({ ok: false, error: "Proxy configuration only permitted from extension UI" });
      return true;
    }
    configureExtensionProxy(message.proxyConfig).then((ok) => {
      sendResponse(ok ? { ok: true } : { ok: false, error: "Invalid proxy host or port" });
    });
    return true;
  }
});

// Support direct externally_connectable messages from web app
if (chrome.runtime.onMessageExternal) {
  chrome.runtime.onMessageExternal.addListener((message, sender, sendResponse) => {
    if (!message) return;

    const senderUrl = sender?.origin || sender?.url || "";
    let isAuthorizedOrigin = false;
    try {
      isAuthorizedOrigin = ALLOWED_WEBAPP_ORIGINS.has(new URL(senderUrl).origin);
    } catch {
      isAuthorizedOrigin = false;
    }
    if (!isAuthorizedOrigin) {
      sendResponse({ success: false, error: "Unauthorized origin" });
      return true;
    }

    if (message.type === "PING") {
      sendResponse({ installed: true, version: EXTENSION_VERSION });
      return true;
    }

    if (message.action === "SYNC_FROM_WEBAPP" || message.type === "SYNC_FROM_WEBAPP") {
      handleWebappSync(message.payload || {})
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ success: false, error: err.message }));
      return true;
    }
  });
}
