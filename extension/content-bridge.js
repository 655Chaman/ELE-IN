// Ele-in Chrome Extension Content Script Bridge (v2.0.0)
// Establishes a zero-friction, bi-directional postMessage communication bridge
// between the Ele-in Web Application and the Extension Background Service Worker.

(function () {
  "use strict";

  const EXTENSION_VERSION = "2.0.0";

  // Prevent duplicate execution / listener stacking if script is injected multiple times (Hot-Tab Ingestion guard)
  if (window.__ELEIN_CONTENT_BRIDGE_INITIALIZED__) {
    // Re-announce ready in case this was a re-injection triggered by extension reload
    window.postMessage(
      {
        source: "elein-extension",
        type: "EXTENSION_READY",
        version: EXTENSION_VERSION,
        installed: true
      },
      window.location.origin
    );
    return;
  }
  window.__ELEIN_CONTENT_BRIDGE_INITIALIZED__ = true;

  // Notify the web application that the extension is installed and ready
  function broadcastReady() {
    window.postMessage(
      {
        source: "elein-extension",
        type: "EXTENSION_READY",
        version: EXTENSION_VERSION,
        installed: true
      },
      window.location.origin
    );
  }

  const ALLOWED_WEBAPP_ORIGINS = new Set([
    "https://app.ele-in.com",
    "https://ele-in.com",
    "https://app.elein.in",
    "https://elein.in",
    "http://localhost:5173",
    "http://127.0.0.1:5173"
  ]);

  if (!ALLOWED_WEBAPP_ORIGINS.has(window.location.origin)) {
    return;
  }

  // Listen for messages dispatched by the Ele-in Web Application
  window.addEventListener("message", async (event) => {
    // Only accept messages originating from the current window, exact allowed origin, and explicitly marked from elein-webapp
    if (
      event.source !== window ||
      !ALLOWED_WEBAPP_ORIGINS.has(event.origin) ||
      !event.data ||
      event.data.source !== "elein-webapp"
    ) {
      return;
    }

    const { type, payload } = event.data;

    switch (type) {
      case "PING_EXTENSION": {
        window.postMessage(
          {
            source: "elein-extension",
            type: "PONG_EXTENSION",
            version: EXTENSION_VERSION,
            installed: true
          },
          window.location.origin
        );
        break;
      }

      case "CHECK_LINKEDIN_STATUS": {
        try {
          chrome.runtime.sendMessage(
            { action: "GET_LINKEDIN_STATUS" },
            (response) => {
              const lastErr = chrome.runtime.lastError;
              if (lastErr) {
                window.postMessage(
                  {
                    source: "elein-extension",
                    type: "LINKEDIN_STATUS_RESULT",
                    payload: { loggedIn: false, error: lastErr.message }
                  },
                  window.location.origin
                );
                return;
              }
              window.postMessage(
                {
                  source: "elein-extension",
                  type: "LINKEDIN_STATUS_RESULT",
                  payload: response || { loggedIn: false }
                },
                window.location.origin
              );
            }
          );
        } catch (err) {
          window.postMessage(
            {
              source: "elein-extension",
              type: "LINKEDIN_STATUS_RESULT",
              payload: { loggedIn: false, error: err.message }
            },
            window.location.origin
          );
        }
        break;
      }

      case "INITIATE_SYNC": {
        try {
          chrome.runtime.sendMessage(
            {
              action: "SYNC_FROM_WEBAPP",
              payload: payload || {}
            },
            (response) => {
              const lastErr = chrome.runtime.lastError;
              if (lastErr) {
                window.postMessage(
                  {
                    source: "elein-extension",
                    type: "SYNC_RESULT",
                    payload: { success: false, error: lastErr.message }
                  },
                  window.location.origin
                );
                return;
              }
              window.postMessage(
                {
                  source: "elein-extension",
                  type: "SYNC_RESULT",
                  payload: response || { success: false, error: "No response from extension background worker" }
                },
                window.location.origin
              );
            }
          );
        } catch (err) {
          window.postMessage(
            {
              source: "elein-extension",
              type: "SYNC_RESULT",
              payload: { success: false, error: err.message }
            },
            window.location.origin
          );
        }
        break;
      }

      default:
        break;
    }
  });

  // Announce presence immediately upon script injection
  broadcastReady();

  // Re-announce after DOM fully loads to catch any delayed React hydration
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", broadcastReady);
  } else {
    setTimeout(broadcastReady, 250);
  }
})();
