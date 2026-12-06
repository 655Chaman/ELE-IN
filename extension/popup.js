// Ele-in Chrome Extension Popup Controller (v2.0.0)
// High-fidelity profile identity preview, seamless 1-click synchronization,
// resilient multi-state lifecycle management, and zero-jargon user experience.

function setConnectedPill(el) {
  if (!el) return;
  el.className = "status-badge connected";
  el.textContent = "";
  const dot = document.createElement("span");
  dot.className = "dot-green";
  el.appendChild(dot);
  el.appendChild(document.createTextNode(" Connected"));
}

function setSvgIcon(el, paths, circles = []) {
  if (!el) return;
  el.textContent = "";
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("width", "20");
  svg.setAttribute("height", "20");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  for (const d of paths) {
    const p = document.createElementNS(ns, "path");
    p.setAttribute("d", d);
    svg.appendChild(p);
  }
  for (const c of circles) {
    const circ = document.createElementNS(ns, "circle");
    circ.setAttribute("cx", c.cx);
    circ.setAttribute("cy", c.cy);
    circ.setAttribute("r", c.r);
    svg.appendChild(circ);
  }
  el.appendChild(svg);
}

document.addEventListener("DOMContentLoaded", async () => {
  // DOM References
  const syncBtn = document.getElementById("sync-btn");
  const syncBtnText = document.getElementById("sync-btn-text");
  const syncBtnSpinner = document.getElementById("sync-btn-spinner");
  const statusPill = document.getElementById("status-pill");
  const resyncWrap = document.getElementById("resync-wrap");
  const resyncBtn = document.getElementById("resync-btn");
  const statusMsg = document.getElementById("status-message");
  const wsPill = document.getElementById("workspace-pill");
  const wsDot = document.getElementById("ws-dot");
  const wsName = document.getElementById("ws-name");
  const wsAction = document.getElementById("ws-action");
  const profileName = document.getElementById("profile-name");
  const profileSub = document.getElementById("profile-sub");
  const avatarWrap = document.getElementById("avatar-wrap");
  const avatarInitials = document.getElementById("avatar-initials");
  const avatarImg = document.getElementById("avatar-img");
  const lastSyncTime = document.getElementById("last-sync-time");
  const dashboardLink = document.getElementById("dashboard-link");
  const advancedToggle = document.getElementById("advanced-toggle");
  const advancedSection = document.getElementById("advanced-section");
  const syncKeyInput = document.getElementById("sync-key");
  const apiBaseUrlInput = document.getElementById("api-base-url");
  const accountNameInput = document.getElementById("account-name");
  const saveSettingsBtn = document.getElementById("save-settings-btn");
  const unpairBtn = document.getElementById("unpair-btn");
  const checkpointCard = document.getElementById("checkpoint-card");
  const checkpointReasonText = document.getElementById("checkpoint-reason-text");
  const resetCheckpointBtn = document.getElementById("reset-checkpoint-btn");
  const sessionExpiredCard = document.getElementById("session-expired-card");
  const sessionExpiredDesc = document.getElementById("session-expired-desc");
  const offlineCard = document.getElementById("offline-card");
  const identityPrompt = document.getElementById("identity-prompt");
  const switchAccountWrap = document.getElementById("switch-account-wrap");
  const metricCard = document.getElementById("metric-card");
  const metricCounts = document.getElementById("metric-counts");
  const progressBarFill = document.getElementById("progress-bar-fill");
  const workingHoursText = document.getElementById("working-hours-text");
  const warmupBadge = document.getElementById("warmup-badge");

  // Constants
  const DEFAULT_PROD_API = "https://api.ele-in.com";
  const DEFAULT_DEV_API = DEFAULT_PROD_API;

  // Application State
  let isAlreadyActive = false;
  let isSessionExpired = false;
  let isSyncing = false;
  let detectedLiAt = null;
  let detectedProfile = null;
  let currentStored = {};

  // Status message presentation helper (safe textContent — avoids DOM XSS)
  function showStatus(text, type = "info") {
    if (!statusMsg) return;
    statusMsg.className = `status-msg visible ${type}`;
    statusMsg.textContent = text;
  }

  function hideStatus() {
    if (!statusMsg) return;
    statusMsg.className = "status-msg";
    statusMsg.textContent = "";
  }

  // User-facing friendly error formatter (Translates raw fetch failures & JSON errors)
  function formatErrorMessage(err, apiBase) {
    if (!navigator.onLine) {
      return "Internet connection is offline. Please check your network.";
    }
    const raw = err?.message || String(err || "");
    if (raw.includes("Failed to fetch") || raw.includes("NetworkError") || raw.includes("fetch failed")) {
      return `Cannot reach Ele-in server at ${apiBase}. Ensure the backend is running (./backend/start.sh).`;
    }
    if (raw.includes("401") || raw.includes("403") || raw.includes("unauthorized") || raw.includes("Invalid API key")) {
      return "Workspace Sync Key is invalid or expired. Please re-pair your extension from Ele-in.";
    }
    if (raw.includes("502") || raw.includes("503") || raw.includes("504")) {
      return "Ele-in backend service is restarting or temporarily unavailable. Please retry shortly.";
    }
    return raw || "An unexpected error occurred during sync.";
  }

  function parseResponseError(json, status) {
    if (!json) return `Server returned HTTP ${status}`;
    if (typeof json.detail === "string") return json.detail;
    if (Array.isArray(json.detail) && json.detail.length > 0) {
      return json.detail.map((d) => (d && typeof d === "object" ? d.msg || JSON.stringify(d) : String(d))).join(", ");
    }
    if (typeof json.error === "string") return json.error;
    if (json.error && typeof json.error === "object" && json.error.message) return json.error.message;
    return `Server returned HTTP ${status}`;
  }

  // Network Offline / Online Monitor
  function updateNetworkState() {
    if (!navigator.onLine) {
      if (offlineCard) offlineCard.style.display = "block";
      if (wsDot && !isAlreadyActive) wsDot.className = "status-dot dot-warning";
    } else {
      if (offlineCard) offlineCard.style.display = "none";
      if (wsDot && currentStored.syncKey) wsDot.className = "status-dot dot-green";
    }
  }
  window.addEventListener("online", () => {
    updateNetworkState();
    loadAll();
  });
  window.addEventListener("offline", updateNetworkState);

  // Avatar Image Fail-Safe (Falls back to styled initials on CORS / 404 / 403)
  if (avatarImg) {
    avatarImg.onerror = () => {
      avatarImg.style.display = "none";
      if (avatarInitials) avatarInitials.style.display = "flex";
    };
  }

  // Dynamic Web App Navigation
  const ALLOWED_POPUP_API_ORIGINS = new Set([
    "https://api.ele-in.com",
    "https://api.elein.in",
    "https://app.ele-in.com",
    "https://ele-in.com",
    "https://app.elein.in",
    "https://elein.in",
    "http://localhost:8000",
    "http://127.0.0.1:8000"
  ]);

  function openWebApp(path = "/elein/accounts") {
    const rawBase = apiBaseUrlInput?.value?.trim() || currentStored.apiBaseUrl || DEFAULT_DEV_API;
    let isLocal = false;
    try {
      const host = new URL(rawBase).hostname;
      isLocal = host === "127.0.0.1" || host === "localhost";
    } catch {
      isLocal = false;
    }
    const targetUrl = isLocal
      ? `http://localhost:5173${path}`
      : `https://app.ele-in.com${path}`;
    chrome.tabs.create({ url: targetUrl });
  }

  if (dashboardLink) {
    dashboardLink.addEventListener("click", (e) => {
      e.preventDefault();
      openWebApp("/elein");
    });
  }

  if (wsAction) {
    wsAction.addEventListener("click", () => {
      openWebApp("/elein/accounts");
    });
  }

  // Toggle Technical Settings Drawer
  if (advancedToggle && advancedSection) {
    advancedToggle.addEventListener("click", () => {
      advancedSection.classList.toggle("open");
    });
  }

  // Manual Save Settings
  if (saveSettingsBtn) {
    saveSettingsBtn.addEventListener("click", async () => {
      const newKey = syncKeyInput.value.trim();
      const rawNewUrl = (apiBaseUrlInput.value.trim() || DEFAULT_DEV_API).replace(/\/+$/, "");
      let newUrl;
      try {
        const parsed = new URL(rawNewUrl);
        if (!ALLOWED_POPUP_API_ORIGINS.has(parsed.origin)) {
          showStatus("Untrusted API Base URL. Use an official Ele-in API origin.", "error");
          return;
        }
        newUrl = parsed.origin;
      } catch {
        showStatus("Invalid API Base URL.", "error");
        return;
      }
      const newAccount = accountNameInput.value.trim();

      await chrome.storage.local.set({
        syncKey: newKey || null,
        apiBaseUrl: newUrl,
        accountName: newAccount || null
      });

      showStatus("Settings saved successfully", "success");
      setTimeout(hideStatus, 3500);
      await loadAll();
    });
  }

  // Unpair Workspace
  if (unpairBtn) {
    unpairBtn.addEventListener("click", async () => {
      if (!confirm("Are you sure you want to unpair this extension from the current workspace?")) return;
      await chrome.storage.local.remove([
        "syncKey",
        "workspaceId",
        "workspaceName",
        "accountId"
      ]);
      if (syncKeyInput) syncKeyInput.value = "";
      showStatus("Workspace unpaired.", "warning");
      setTimeout(hideStatus, 3500);
      await loadAll();
    });
  }

  // Clear Checkpoint Lockout and notify service worker
  if (resetCheckpointBtn) {
    resetCheckpointBtn.addEventListener("click", async () => {
      try {
        await chrome.storage.local.set({ checkpointDetected: false, checkpointReason: null });
        try {
          chrome.runtime.sendMessage({ type: "RESET_CHECKPOINT" });
        } catch (_) {}
        try {
          chrome.runtime.sendMessage({ type: "TRIGGER_IMMEDIATE_POLL" });
        } catch (_) {}

        if (checkpointCard) checkpointCard.style.display = "none";
        showStatus("Security challenge cleared. Sync resumed.", "success");
        setTimeout(hideStatus, 4000);
        await loadAll();
      } catch (err) {
        showStatus(`Failed to reset challenge: ${err.message}`, "error");
      }
    });
  }

  // Checkpoint Challenge Banner Helper
  function renderCheckpointBanner(stored) {
    if (!checkpointCard) return;
    if (stored.checkpointDetected) {
      checkpointCard.style.display = "block";
      if (checkpointReasonText) {
        checkpointReasonText.innerText = stored.checkpointReason
          ? `Challenge: ${stored.checkpointReason}. Complete verification in LinkedIn, then resume.`
          : "LinkedIn requested identity verification. Complete it in LinkedIn, then click resume below.";
      }
    } else {
      checkpointCard.style.display = "none";
    }
  }

  // Render Last Sync Timestamp
  function renderSyncTimestamp(timestamp) {
    if (!lastSyncTime) return;
    if (!timestamp) {
      lastSyncTime.innerText = "Never synced";
      return;
    }
    const elapsedMinutes = Math.floor((Date.now() - timestamp) / 60000);
    if (elapsedMinutes < 1) {
      lastSyncTime.innerText = "Synced just now";
    } else if (elapsedMinutes < 60) {
      lastSyncTime.innerText = `Synced ${elapsedMinutes}m ago`;
    } else {
      const hours = Math.floor(elapsedMinutes / 60);
      lastSyncTime.innerText = `Synced ${hours}h ago`;
    }
  }

  // 1. Fetch live account outreach metrics from backend
  async function loadAccountMetrics(base, key, accId) {
    if (!key || !navigator.onLine) return;
    try {
      const url = `${base.replace(/\/+$/, "")}/api/extension/account-metrics${accId ? `?account_id=${encodeURIComponent(accId)}` : ""}`;
      const res = await fetch(url, {
        headers: { "x-api-key": key }
      });
      if (!res.ok) return;
      const data = await res.json();
      if (!data || data.status === "NOT_CONFIGURED" || data.status === "NOT_CONNECTED") {
        if (metricCard) metricCard.style.display = "none";
        return;
      }

      if (metricCard) metricCard.style.display = "block";
      if (metricCounts) metricCounts.innerText = `${data.sent_today || 0} / ${data.daily_limit || 20} sent`;
      if (progressBarFill) {
        const pct = Math.min(100, Math.round(((data.sent_today || 0) / (data.daily_limit || 20)) * 100));
        progressBarFill.style.width = `${pct}%`;
      }
      if (workingHoursText) {
        workingHoursText.innerText = `Hours: ${data.working_hours || "08:00 - 18:00"} (${data.timezone || "UTC"})`;
      }
      if (warmupBadge) {
        if (data.is_warmup) {
          warmupBadge.style.display = "inline-flex";
          warmupBadge.innerText = `Ramp (Day ${data.warmup_days || 30})`;
        } else {
          warmupBadge.style.display = "none";
        }
      }

      // Check account health & sync state
      const upperStatus = (data.status || "").toUpperCase();
      if (upperStatus === "ACTIVE") {
        isAlreadyActive = true;
        isSessionExpired = false;
        setConnectedPill(statusPill);
        if (avatarWrap) avatarWrap.className = "avatar-wrap connected";
        syncBtn.className = "btn-primary";
        syncBtnText.innerText = "Open Ele-in Dashboard →";
        syncBtn.disabled = false;
        if (syncBtnSpinner) syncBtnSpinner.style.display = "none";
        if (resyncWrap) resyncWrap.style.display = "block";
        if (profileSub) {
          profileSub.innerText = `LinkedIn connected to ${currentStored.workspaceName || "Ele-in"}`;
        }
        if (sessionExpiredCard) sessionExpiredCard.style.display = "none";
      } else if (["DISCONNECTED", "EXPIRED", "SESSION_EXPIRED"].includes(upperStatus)) {
        isSessionExpired = true;
        isAlreadyActive = false;
        if (statusPill) {
          statusPill.className = "status-badge";
          statusPill.innerText = "Session Expired";
        }
        if (sessionExpiredCard) sessionExpiredCard.style.display = "block";
        if (resyncWrap) resyncWrap.style.display = "none";
        syncBtn.className = "btn-primary";
        syncBtnText.innerText = "1-Click Reconnect Session";
        syncBtn.disabled = false;
        if (syncBtnSpinner) syncBtnSpinner.style.display = "none";
        if (profileSub) {
          profileSub.innerText = "Session expired — click to reconnect";
        }
        showStatus("Session expired or was revoked. Click above to re-sync.", "warning");
      } else if (["RATE_LIMITED", "RESTRICTED", "CHALLENGE_REQUIRED"].includes(upperStatus)) {
        if (checkpointCard) {
          checkpointCard.style.display = "block";
          if (checkpointReasonText) {
            checkpointReasonText.innerText = `Account is currently ${data.status}. Outreach paused. Verify your identity in LinkedIn.`;
          }
        }
      }
    } catch (_) {
      // Non-blocking network error in background polling
    }
  }

  // 2. Comprehensive State Loader
  async function loadAll() {
    updateNetworkState();

    currentStored = await chrome.storage.local.get([
      "syncKey",
      "workspaceId",
      "workspaceName",
      "apiBaseUrl",
      "accountName",
      "accountId",
      "lastSyncTimestamp",
      "cachedProfile",
      "checkpointDetected",
      "checkpointReason"
    ]);

    const resolvedApi = currentStored.apiBaseUrl || (window.location.protocol === "chrome-extension:" ? DEFAULT_DEV_API : DEFAULT_PROD_API);
    if (apiBaseUrlInput) apiBaseUrlInput.value = resolvedApi;
    if (syncKeyInput && currentStored.syncKey) syncKeyInput.value = currentStored.syncKey;
    if (accountNameInput && currentStored.accountName) accountNameInput.value = currentStored.accountName;

    // Render workspace connection pill if present
    if (wsPill) {
      if (currentStored.syncKey && currentStored.workspaceName) {
        wsPill.className = "workspace-pill connected";
        if (wsDot) wsDot.className = "status-dot dot-green";
        if (wsName) wsName.innerText = `Workspace: ${currentStored.workspaceName}`;
        if (wsAction) wsAction.innerText = "Switch";
      } else if (currentStored.syncKey) {
        wsPill.className = "workspace-pill connected";
        if (wsDot) wsDot.className = "status-dot dot-green";
        if (wsName) wsName.innerText = "Ele-in Workspace: Connected";
        if (wsAction) wsAction.innerText = "Change";
      } else {
        wsPill.className = "workspace-pill";
        if (wsDot) wsDot.className = "status-dot dot-gray";
        if (wsName) wsName.innerText = "Workspace: Not Paired";
        if (wsAction) wsAction.innerText = "Pair Web App";
      }
    }

    // Render sync timestamp
    renderSyncTimestamp(currentStored.lastSyncTimestamp);

    // Render checkpoint challenge lockout banner
    renderCheckpointBanner(currentStored);

    // If not paired to an Ele-in workspace yet, present single obvious pairing CTA
    if (!currentStored.syncKey) {
      if (statusPill) {
        statusPill.className = "status-badge";
        statusPill.innerText = "Unpaired";
      }
      if (profileName) profileName.innerText = "Connect to Ele-in";
      if (profileSub) {
        profileSub.innerText = "Link this browser to your workspace";
      }
      if (avatarWrap) avatarWrap.className = "avatar-wrap";
      if (avatarInitials) {
        setSvgIcon(avatarInitials, [
          "M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71",
          "M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"
        ]);
        avatarInitials.style.display = "flex";
      }
      if (avatarImg) avatarImg.style.display = "none";
      if (switchAccountWrap) switchAccountWrap.style.display = "none";
      if (resyncWrap) resyncWrap.style.display = "none";
      if (metricCard) metricCard.style.display = "none";

      syncBtn.disabled = false;
      syncBtn.className = "btn-primary";
      syncBtnText.innerText = "Open Ele-in to Connect →";
      hideStatus();
      return;
    }

    // 3. Inspect LinkedIn Cookies & Session
    detectedProfile = currentStored.cachedProfile || null;

    try {
      const cookies = await chrome.cookies.getAll({ domain: "linkedin.com" });
      const liAt = cookies.find((c) => c.name === "li_at" && c.value);
      const jsessionId = cookies.find((c) => c.name === "JSESSIONID" && c.value);

      if (liAt) {
        detectedLiAt = liAt.value;

        // Attempt live profile extraction via Voyager API
        if (navigator.onLine) {
          try {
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
              const fullName = `${firstName} ${lastName}`.trim() || "Active LinkedIn Profile";
              const occupation = meData.miniProfile?.occupation || "LinkedIn Member";
              const pictureObj = meData.miniProfile?.picture?.["com.linkedin.common.VectorImage"];
              let avatarUrl = null;

              if (pictureObj && pictureObj.rootUrl && pictureObj.artifacts?.length) {
                const lastArt = pictureObj.artifacts[pictureObj.artifacts.length - 1];
                avatarUrl = pictureObj.rootUrl + lastArt.fileIdentifyingUrlPathSegment;
              }

              detectedProfile = {
                name: fullName,
                headline: occupation,
                avatarUrl,
                profileUrl: meData.miniProfile?.publicIdentifier
                  ? `https://www.linkedin.com/in/${meData.miniProfile.publicIdentifier}`
                  : "https://www.linkedin.com"
              };

              await chrome.storage.local.set({ cachedProfile: detectedProfile });
            }
          } catch (_) {
            // Non-blocking fallback to cached profile or generic label
          }
        }

        // Render detected profile identity card
        const displayName = detectedProfile?.name || currentStored.accountName || "Active LinkedIn Profile";
        const displayHeadline = detectedProfile?.headline || "Ready to synchronize";
        const firstName = displayName.split(" ")[0];

        profileName.innerText = displayName;

        if (detectedProfile?.avatarUrl) {
          avatarImg.src = detectedProfile.avatarUrl;
          avatarImg.style.display = "block";
          avatarInitials.style.display = "none";
        } else {
          const initials = displayName.split(" ").map((w) => w[0]).join("").substring(0, 2).toUpperCase() || "LI";
          avatarInitials.innerText = initials;
          avatarInitials.style.display = "flex";
          avatarImg.style.display = "none";
        }

        if (switchAccountWrap) {
          switchAccountWrap.style.display = "block";
        }

        if (!isAlreadyActive && !isSessionExpired) {
          if (statusPill) {
            statusPill.className = "status-badge";
            statusPill.innerText = "Ready to Connect";
          }
          profileSub.innerText = "Ready to connect to Ele-in";
          if (avatarWrap) avatarWrap.className = "avatar-wrap connected";
          syncBtn.disabled = false;
          syncBtn.className = "btn-primary";
          syncBtnText.innerText = `Connect ${firstName} (1-Click) →`;
          if (resyncWrap) resyncWrap.style.display = "none";
          hideStatus();
        }

      } else {
        // Paired, but no LinkedIn cookies found in Chrome
        detectedLiAt = null;
        if (statusPill) {
          statusPill.className = "status-badge";
          statusPill.innerText = "Not Connected";
        }
        profileName.innerText = "Log into LinkedIn";
        profileSub.innerText = "Sign in on Chrome to start sync";
        
        if (avatarWrap) avatarWrap.className = "avatar-wrap";
        setSvgIcon(
          avatarInitials,
          ["M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"],
          [{ cx: "12", cy: "7", r: "4" }]
        );
        avatarInitials.style.display = "flex";
        avatarImg.style.display = "none";

        syncBtn.disabled = false;
        syncBtn.className = "btn-primary";
        syncBtnText.innerText = "Log into LinkedIn →";
        if (resyncWrap) resyncWrap.style.display = "none";

        if (switchAccountWrap) {
          switchAccountWrap.style.display = "none";
        }

        hideStatus();
      }
    } catch (cookieErr) {
      profileName.innerText = "Cookie Access Restricted";
      profileSub.innerText = "Ensure Chrome extension permissions are granted";
      syncBtn.disabled = false;
      syncBtn.className = "btn-primary";
      syncBtnText.innerText = "Check Permissions";
    }

    // 4. Query live account metrics if paired
    if (currentStored.syncKey) {
      await loadAccountMetrics(resolvedApi, currentStored.syncKey, currentStored.accountId);
    }
  }

  // 3. Handle 1-Click Sync Execution
  async function performSync() {
    if (isSyncing) return;

    // If already connected, take user directly to their Ele-in dashboard
    if (isAlreadyActive) {
      openWebApp("/elein");
      window.close();
      return;
    }

    // If not paired to an Ele-in workspace yet, open web app to pair in 1-click
    if (!currentStored.syncKey) {
      openWebApp("/elein/accounts");
      window.close();
      return;
    }

    // If not logged into LinkedIn yet, take user directly to LinkedIn to sign in
    if (!detectedLiAt) {
      chrome.tabs.create({ url: "https://www.linkedin.com" });
      window.close();
      return;
    }

    isSyncing = true;

    const rawApiInput = (apiBaseUrlInput?.value?.trim() || currentStored.apiBaseUrl || DEFAULT_DEV_API).replace(/\/+$/, "");
    let resolvedApi;
    try {
      const parsedApi = new URL(rawApiInput);
      if (!ALLOWED_POPUP_API_ORIGINS.has(parsedApi.origin)) {
        throw new Error("Origin not allowlisted");
      }
      resolvedApi = parsedApi.origin;
    } catch (_) {
      showStatus(
        "Untrusted API Endpoint URL blocked. Only official Ele-in production or local dev origins are permitted.",
        "error"
      );
      isSyncing = false;
      return;
    }
    let syncKey = syncKeyInput?.value?.trim() || currentStored.syncKey;
    const resolvedAccountName = accountNameInput?.value?.trim() || detectedProfile?.name || "LinkedIn Sender";

    if (!syncKey) {
      showStatus(
        "Extension is not paired to an Ele-in workspace yet.<br/><a href='#' id='click-pair-link'>Click here to pair in 1-click →</a>",
        "warning",
        true
      );
      document.getElementById("click-pair-link")?.addEventListener("click", (e) => {
        e.preventDefault();
        openWebApp("/elein/accounts");
      });
      isSyncing = false;
      return;
    }

    syncBtn.disabled = true;
    if (syncBtnSpinner) syncBtnSpinner.style.display = "inline-block";
    syncBtnText.innerText = "Syncing with Ele-in...";
    showStatus("Extracting verified session cookies...", "info");

    try {
      const cookies = await chrome.cookies.getAll({ domain: "linkedin.com" });
      const liAt = cookies.find((c) => c.name === "li_at" && c.value);

      if (!liAt) {
        throw new Error("LinkedIn session cookie (li_at) missing. Please log into LinkedIn in Chrome and retry.");
      }

      const normalizedCookies = cookies.map((c) => ({
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path || "/",
        secure: c.secure !== undefined ? c.secure : true,
        httpOnly: c.httpOnly !== undefined ? c.httpOnly : c.name === "li_at"
      }));

      showStatus("Securing session in your Ele-in workspace...", "info");

      const endpoint = `${resolvedApi}/api/extension/sync`;
      const syncHeaders = {
        "Content-Type": "application/json",
        "x-api-key": syncKey
      };
      if (currentStored.workspaceId) {
        syncHeaders["X-Workspace-Id"] = currentStored.workspaceId;
      }

      const res = await fetch(endpoint, {
        method: "POST",
        headers: syncHeaders,
        body: JSON.stringify({
          account_id: currentStored.accountId || null,
          account_name: resolvedAccountName,
          cookies_json: JSON.stringify(normalizedCookies)
        })
      });

      const json = await res.json().catch(() => null);

      if (!res.ok) {
        const errorMsg = parseResponseError(json, res.status);
        throw new Error(errorMsg);
      }

      const assignedAccountId = json?.account_id || currentStored.accountId;
      const nowTs = Date.now();

      await chrome.storage.local.set({
        accountId: assignedAccountId,
        accountName: resolvedAccountName,
        lastSyncTimestamp: nowTs,
        syncKey,
        apiBaseUrl: resolvedApi
      });

      renderSyncTimestamp(nowTs);
      showStatus(`Successfully linked ${resolvedAccountName} to Ele-in!`, "success");

      // Update to connected state
      isAlreadyActive = true;
      isSessionExpired = false;
      setConnectedPill(statusPill);
      if (avatarWrap) avatarWrap.className = "avatar-wrap connected";
      syncBtn.className = "btn-primary";
      syncBtnText.innerText = "Open Ele-in Dashboard →";
      syncBtn.disabled = false;
      if (syncBtnSpinner) syncBtnSpinner.style.display = "none";
      if (resyncWrap) resyncWrap.style.display = "block";
      if (sessionExpiredCard) sessionExpiredCard.style.display = "none";

      // Refresh live metrics
      await loadAccountMetrics(resolvedApi, syncKey, assignedAccountId);

      // Trigger background immediate tick
      try {
        chrome.runtime.sendMessage({ type: "TRIGGER_IMMEDIATE_POLL" });
      } catch (_) {}

    } catch (err) {
      const friendlyMsg = formatErrorMessage(err, resolvedApi);
      showStatus(`Sync failed: ${friendlyMsg}`, "error");
      syncBtnText.innerText = "Retry 1-Click Sync";
      syncBtn.disabled = false;
      syncBtn.className = isSessionExpired ? "btn-sync btn-reconnect" : "btn-sync";
      if (syncBtnSpinner) syncBtnSpinner.style.display = "none";
    } finally {
      isSyncing = false;
    }
  }

  syncBtn.addEventListener("click", performSync);

  // Secondary Force Re-sync click
  if (resyncBtn) {
    resyncBtn.addEventListener("click", () => {
      isAlreadyActive = false;
      performSync();
    });
  }

  // 4. Listen to real-time storage updates across tabs & background
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === "local") {
      const relevant = ["syncKey", "workspaceName", "workspaceId", "checkpointDetected", "cachedProfile", "accountId"];
      const hasRelevant = Object.keys(changes).some((k) => relevant.includes(k));
      if (hasRelevant) {
        loadAll();
      }
    }
  });

  // Initial Boot
  await loadAll();
});