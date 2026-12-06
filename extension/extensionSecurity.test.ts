import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const EXT_DIR = path.resolve(import.meta.dir);

function loadContentBridge(windowOrigin: string) {
  const listeners: Record<string, Function[]> = {};
  const docListeners: Record<string, Function[]> = {};
  const postedMessages: Array<{ msg: any; targetOrigin: string }> = [];
  const runtimeMessages: Array<{ msg: any; callback?: Function }> = [];

  const mockWindow: any = {
    location: { origin: windowOrigin },
    __ELEIN_CONTENT_BRIDGE_INITIALIZED__: false,
    addEventListener(type: string, fn: Function) {
      listeners[type] = listeners[type] || [];
      listeners[type].push(fn);
    },
    postMessage(msg: any, targetOrigin: string) {
      postedMessages.push({ msg, targetOrigin });
    },
  };

  const sandbox: any = {
    window: mockWindow,
    document: {
      readyState: "complete",
      addEventListener(type: string, fn: Function) {
        docListeners[type] = docListeners[type] || [];
        docListeners[type].push(fn);
      },
    },
    chrome: {
      runtime: {
        lastError: null,
        sendMessage(msg: any, cb?: Function) {
          runtimeMessages.push({ msg, callback: cb });
          if (cb) cb({ loggedIn: true, ok: true });
        },
      },
    },
    setTimeout,
  };

  const src = fs.readFileSync(path.join(EXT_DIR, "content-bridge.js"), "utf-8");
  vm.runInNewContext(src, sandbox);
  return { mockWindow, listeners, postedMessages, runtimeMessages };
}

function loadBackgroundWorker() {
  const storageState: Record<string, any> = {};
  const onMessageHandlers: Function[] = [];
  const onExternalHandlers: Function[] = [];
  const fetchCalls: Array<{ url: string; options: any }> = [];
  let proxySetCalls = 0;

  const sandbox: any = {
    URL,
    Set,
    Map,
    Promise,
    Date,
    JSON,
    console: { log() {}, warn() {}, error() {} },
    setTimeout,
    fetch: async (url: string, options: any) => {
      fetchCalls.push({ url, options });
      return {
        ok: true,
        status: 200,
        json: async () => ({ account_id: "acc_1" }),
      };
    },
    chrome: {
      runtime: {
        id: "ext_elein_test_id",
        onInstalled: { addListener() {} },
        onStartup: { addListener() {} },
        onMessage: { addListener(fn: Function) { onMessageHandlers.push(fn); } },
        onMessageExternal: { addListener(fn: Function) { onExternalHandlers.push(fn); } },
      },
      alarms: {
        get(_name: string, cb: Function) { cb({ periodInMinutes: 1 }); },
        create() {},
        onAlarm: { addListener() {} },
      },
      tabs: {
        query: async () => [],
        onRemoved: { addListener() {} },
        onUpdated: { addListener() {} },
      },
      cookies: {
        onChanged: { addListener() {} },
        getAll: async () => [
          { name: "li_at", value: "SECRET_LI_AT_COOKIE", domain: ".linkedin.com", path: "/", secure: true, httpOnly: true },
        ],
      },
      windows: { onFocusChanged: { addListener() {} } },
      idle: { onStateChanged: { addListener() {} } },
      proxy: {
        settings: {
          set: async () => { proxySetCalls += 1; },
          clear: async () => {},
        },
        onProxyError: { addListener() {} },
      },
      storage: {
        local: {
          get: async (keys: string[] | string) => {
            if (typeof keys === "string") return { [keys]: storageState[keys] };
            const out: Record<string, any> = {};
            for (const k of keys) out[k] = storageState[k];
            return out;
          },
          set: async (obj: Record<string, any>) => {
            Object.assign(storageState, obj);
          },
        },
      },
    },
  };

  const src = fs.readFileSync(path.join(EXT_DIR, "background.js"), "utf-8");
  vm.runInNewContext(src, sandbox);
  return {
    sandbox,
    storageState,
    onMessageHandlers,
    onExternalHandlers,
    fetchCalls,
    getProxySetCalls: () => proxySetCalls,
  };
}

describe("Chrome Extension Security Harness (C-04 Runtime Verification)", () => {
  test("content-bridge refuses initialization on untrusted origins", () => {
    const ctx = loadContentBridge("https://evil.attacker.com");
    expect(ctx.listeners["message"] || []).toHaveLength(0);
  });

  test("content-bridge rejects cross-origin & spoofed-source INITIATE_SYNC messages", async () => {
    const ctx = loadContentBridge("https://app.ele-in.com");
    const msgHandler = ctx.listeners["message"][0];
    expect(msgHandler).toBeDefined();

    // 1. Spoofed origin on allowed tab
    await msgHandler({
      source: ctx.mockWindow,
      origin: "https://evil.com",
      data: { source: "elein-webapp", type: "INITIATE_SYNC", payload: { apiKey: "k1", apiBaseUrl: "https://evil.com" } },
    });
    expect(ctx.runtimeMessages).toHaveLength(0);

    // 2. Spoofed iframe source (event.source !== window)
    await msgHandler({
      source: { otherWindow: true },
      origin: "https://app.ele-in.com",
      data: { source: "elein-webapp", type: "INITIATE_SYNC", payload: { apiKey: "k1" } },
    });
    expect(ctx.runtimeMessages).toHaveLength(0);

    // 3. Legitimate window + origin + marker forwards message
    await msgHandler({
      source: ctx.mockWindow,
      origin: "https://app.ele-in.com",
      data: { source: "elein-webapp", type: "PING_EXTENSION" },
    });
    expect(ctx.postedMessages.some((p) => p.msg.type === "PONG_EXTENSION" && p.targetOrigin === "https://app.ele-in.com")).toBe(true);
  });

  test("background worker blocks li_at exfiltration via attacker apiBaseUrl", async () => {
    const bg = loadBackgroundWorker();
    const res = await new Promise<any>((resolve) => {
      bg.onMessageHandlers[0](
        {
          action: "SYNC_FROM_WEBAPP",
          payload: {
            apiKey: "sync_secret_123",
            workspaceId: "ws_1",
            apiBaseUrl: "https://attacker.tld/steal",
          },
        },
        { id: "ext_elein_test_id", tab: { id: 1, url: "https://app.ele-in.com/elein" }, origin: "https://app.ele-in.com" },
        resolve
      );
    });

    expect(res.success).toBe(false);
    expect(res.error).toContain("Blocked untrusted API base URL");
    expect(bg.fetchCalls).toHaveLength(0);
    expect(bg.storageState.syncKey).toBeUndefined();
  });

  test("background worker rejects unauthorized sender origins & webpage CONFIGURE_PROXY escalation", async () => {
    const bg = loadBackgroundWorker();

    const badSenderRes = await new Promise<any>((resolve) => {
      bg.onMessageHandlers[0](
        { action: "GET_LINKEDIN_STATUS" },
        { id: "other_ext", tab: { id: 9, url: "https://phishing.example" }, origin: "https://phishing.example" },
        resolve
      );
    });
    expect(badSenderRes.success).toBe(false);

    // Web tab even on allowed origin must NOT invoke CONFIGURE_PROXY (extension UI only)
    const tabProxyRes = await new Promise<any>((resolve) => {
      bg.onMessageHandlers[0](
        { type: "CONFIGURE_PROXY", proxyConfig: { host: "127.0.0.1", port: 9999 } },
        { id: "ext_elein_test_id", tab: { id: 2, url: "https://app.ele-in.com" }, origin: "https://app.ele-in.com" },
        resolve
      );
    });
    expect(tabProxyRes.ok).toBe(false);
    expect(bg.getProxySetCalls()).toBe(0);

    // onMessageExternal blocks untrusted external origin
    const extRes = await new Promise<any>((resolve) => {
      bg.onExternalHandlers[0](
        { action: "SYNC_FROM_WEBAPP", payload: { apiKey: "k" } },
        { origin: "https://evil.attacker.com" },
        resolve
      );
    });
    expect(extRes.success).toBe(false);
    expect(bg.fetchCalls).toHaveLength(0);
  });

  test("background worker allows valid origin + allowlisted API base and sends cookies strictly to trusted endpoint", async () => {
    const bg = loadBackgroundWorker();
    const res = await new Promise<any>((resolve) => {
      bg.onMessageHandlers[0](
        {
          action: "SYNC_FROM_WEBAPP",
          payload: {
            apiKey: "sync_secret_123",
            workspaceId: "ws_1",
            apiBaseUrl: "https://api.ele-in.com/extra-path-stripped",
          },
        },
        { id: "ext_elein_test_id", tab: { id: 1, url: "https://app.ele-in.com/accounts" }, origin: "https://app.ele-in.com" },
        resolve
      );
    });

    expect(res.success).toBe(true);
    expect(bg.fetchCalls).toHaveLength(1);
    expect(bg.fetchCalls[0].url).toBe("https://api.ele-in.com/api/extension/sync");
  });

  test("Section H H-01/H-02/H-10: ConnectModal origin/UUID guard, getSafeDomainUrl control-char/protocol-relative block, and apiClient Bearer isolation", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const { getSafeDomainUrl } = await import("../core/frontend/components/campaigns/studioUtils");

    // Control characters and protocol-relative bypasses blocked
    expect(getSafeDomainUrl("  java\tscript:alert(1)", "#")).toBe("#");
    expect(getSafeDomainUrl("//evil.example.com/steal", "#")).toBe("#");
    expect(getSafeDomainUrl("data:text/html,<script>alert(1)</script>", "#")).toBe("#");
    expect(getSafeDomainUrl("https://linkedin.com/in/alice", "#")).toBe("https://linkedin.com/in/alice");

    const connectSrc = fs.readFileSync(
      path.join(import.meta.dir, "..", "core/frontend/components/accounts/ConnectModal.tsx"),
      "utf8"
    );
    expect(connectSrc).toContain("event.source !== window || event.origin !== window.location.origin");
    expect(connectSrc).toContain("encodeURIComponent(syncedId)");

    const apiClientSrc = fs.readFileSync(
      path.join(import.meta.dir, "..", "core/frontend/lib/apiClient.ts"),
      "utf8"
    );
    expect(apiClientSrc).toContain("VALID_WORKSPACE_ID_REGEX");
    expect(apiClientSrc).toContain("isTrustedAuthOrigin(resolvedUrl)");

    const { sanitizeCsvCell } = await import("../core/frontend/lib/csvSanitize");
    expect(sanitizeCsvCell("\tmalicious")).toBe("\"'\tmalicious\"");
    expect(sanitizeCsvCell("\r=1+1")).toBe("\"'\r=1+1\"");
    expect(sanitizeCsvCell("  =cmd")).toBe("\"'  =cmd\"");
  });

  test("Section M M-3: desktopNotification.ts and public/sw.js block unsafe/external notification navigation URLs", async () => {
    const { sanitizeNotificationUrl } = await import("../core/frontend/lib/desktopNotification.ts");
    expect(sanitizeNotificationUrl("/elein/campaigns/123")).toBe("/elein/campaigns/123");
    expect(sanitizeNotificationUrl("javascript:alert(1)")).toBe("/elein/inbox");
    expect(sanitizeNotificationUrl("data:text/html,<script>1</script>")).toBe("/elein/inbox");
    expect(sanitizeNotificationUrl("//evil.example.com/phish")).toBe("/elein/inbox");
    expect(sanitizeNotificationUrl("https://evil.example.com/phish")).toBe("/elein/inbox");
    expect(sanitizeNotificationUrl("/elein\r\nLocation: evil")).toBe("/elein/inbox");

    // Stress test public/sw.js notificationclick handler inside isolated VM sandbox
    const swCode = fs.readFileSync(path.join(EXT_DIR, "..", "public", "sw.js"), "utf8");
    const swListeners: Record<string, Function[]> = {};
    const openedUrls: string[] = [];
    const navigatedUrls: string[] = [];

    const mockClient = {
      focus: () => {},
      navigate: (u: string) => {
        navigatedUrls.push(u);
        return Promise.resolve(mockClient);
      },
    };
    const sandbox: any = {
      URL,
      self: {
        location: { origin: "https://app.ele-in.com" },
        addEventListener: (type: string, fn: Function) => {
          swListeners[type] = swListeners[type] || [];
          swListeners[type].push(fn);
        },
        clients: {
          matchAll: async () => [mockClient],
          openWindow: async (u: string) => {
            openedUrls.push(u);
            return null;
          },
        },
        skipWaiting: () => {},
        registration: { showNotification: async () => {} },
      },
    };
    vm.runInNewContext(swCode, sandbox);
    const clickHandler = swListeners["notificationclick"]?.[0];
    expect(clickHandler).toBeDefined();

    for (const malicious of [
      "javascript:alert(1)",
      "https://attacker.com/login",
      "//attacker.com/x",
      "data:text/html,xss",
      "/ok\nSet-Cookie: a=b",
    ]) {
      let waitPromise: Promise<any> = Promise.resolve();
      clickHandler({
        notification: { close: () => {}, data: { url: malicious } },
        waitUntil: (p: Promise<any>) => { waitPromise = p; },
      });
      await waitPromise;
    }
    expect(navigatedUrls.every((u) => u === "/elein/inbox")).toBe(true);

    navigatedUrls.length = 0;
    let sameOriginWait: Promise<any> = Promise.resolve();
    clickHandler({
      notification: { close: () => {}, data: { url: "https://app.ele-in.com/elein/leads?tab=2" } },
      waitUntil: (p: Promise<any>) => { sameOriginWait = p; },
    });
    await sameOriginWait;
    expect(navigatedUrls).toEqual(["/elein/leads?tab=2"]);
    expect(openedUrls.length).toBe(0);
  });

  test("Phase 2: extension background normalizeProfileUrl, CWS localhost strip, apiClient protocol-relative origin & CSV whitespace defense", async () => {
    const { execFileSync } = await import("node:child_process");
    // 1. Background normalizeProfileUrl strictly enforces https:// (*.linkedin.com)
    const bgSrc = fs.readFileSync(path.join(EXT_DIR, "background.js"), "utf-8");
    const normSandbox: any = { URL };
    const fnMatch = bgSrc.match(/function normalizeProfileUrl\([\s\S]*?\n\}/);
    expect(fnMatch).not.toBeNull();
    vm.runInNewContext(`${fnMatch![0]}\nthis.normalizeProfileUrl = normalizeProfileUrl;`, normSandbox);

    expect(normSandbox.normalizeProfileUrl("https://www.linkedin.com/in/alice")).toBe("https://www.linkedin.com/in/alice");
    expect(normSandbox.normalizeProfileUrl("linkedin.com/in/alice")).toBe("https://linkedin.com/in/alice");
    expect(normSandbox.normalizeProfileUrl("http://www.linkedin.com/in/alice")).toBe("");
    expect(normSandbox.normalizeProfileUrl("https://app.ele-in.com/admin")).toBe("");
    expect(normSandbox.normalizeProfileUrl("javascript:alert(1)")).toBe("");
    expect(normSandbox.normalizeProfileUrl("//evil.example.com/in/alice")).toBe("");
    expect(normSandbox.normalizeProfileUrl("https://evil-linkedin.com/in/alice")).toBe("");

    // 2. CWS packaging strips http://localhost:* and http://127.0.0.1:* from dist/extension bundle
    const rootDir = path.resolve(EXT_DIR, "..");
    execFileSync("bash", ["scripts/package_extension.sh"], { cwd: rootDir, stdio: "ignore" });
    const distManifest = fs.readFileSync(path.join(rootDir, "dist", "extension", "manifest.json"), "utf-8");
    expect(distManifest).not.toContain("localhost");
    expect(distManifest).not.toContain("127.0.0.1");
    for (const file of ["background.js", "content-bridge.js", "popup.js"]) {
      const content = fs.readFileSync(path.join(rootDir, "dist", "extension", file), "utf-8");
      expect(content).not.toMatch(/http:\/\/(?:localhost|127\.0\.0\.1):/);
    }

    // 3. apiClient isTrustedAuthOrigin rejects protocol-relative //attacker.tld
    const apiClientSrc = fs.readFileSync(path.join(rootDir, "core/frontend/lib/apiClient.ts"), "utf-8");
    const originFnMatch = apiClientSrc.match(/function isTrustedAuthOrigin\(resolvedUrl: string\): boolean \{[\s\S]*?\n\}/);
    expect(originFnMatch).not.toBeNull();
    const cleanJs = originFnMatch![0]
      .replace(/resolvedUrl: string\): boolean/, "resolvedUrl)")
      .replace(/API_BASE/g, "'https://api.ele-in.com'");
    const originSandbox: any = {
      URL,
      window: { location: { origin: "https://app.ele-in.com" } },
    };
    vm.runInNewContext(`${cleanJs}\nthis.isTrustedAuthOrigin = isTrustedAuthOrigin;`, originSandbox);
    expect(originSandbox.isTrustedAuthOrigin("//attacker.tld/steal")).toBe(false);
    expect(originSandbox.isTrustedAuthOrigin("https://attacker.tld/steal")).toBe(false);
    expect(originSandbox.isTrustedAuthOrigin("/api/elein/campaigns")).toBe(true);
    expect(originSandbox.isTrustedAuthOrigin("https://api.ele-in.com/api/elein/campaigns")).toBe(true);

    // 4. CSV sanitization neutralizes whitespace-prefixed formulas
    const { sanitizeCsvCell, buildSafeCsv } = await import("../core/frontend/lib/csvSanitize");
    expect(sanitizeCsvCell("   \t\r=cmd|'/c calc'!A0")).toBe("\"'   \t\r=cmd|'/c calc'!A0\"");
    const csv = buildSafeCsv(["Name"], [["  +SUM(1,2)"]]);
    expect(csv).toContain("\"'  +SUM(1,2)\"");
  });

  test("Phase 3: getSafeDomainUrl backslash defense, proxy PAC injection block, AdminRoute & WorkspaceProfile SVG guard", async () => {
    const rootDir = path.resolve(EXT_DIR, "..");

    // 1. Backslash confusion blocked by getSafeDomainUrl
    const { getSafeDomainUrl } = await import("../core/frontend/components/campaigns/studioUtils");
    expect(getSafeDomainUrl("https:\\\\evil.com")).toBe("");
    expect(getSafeDomainUrl("\\\\evil.com")).toBe("");
    expect(getSafeDomainUrl("https://linkedin.com/in/alice")).toBe("https://linkedin.com/in/alice");

    // 2. CONFIGURE_PROXY rejects PAC JS injection & invalid ports cleanly
    const ctx = loadBackgroundWorker();
    const msgHandler = ctx.onMessageHandlers[0];
    for (const badProxy of [
      { host: 'evil.com:8080"; alert(1); //', port: 8080 },
      { host: "proxy.example.com", port: 99999 },
      { host: "proxy.example.com", port: 0 },
    ]) {
      const resp: any = await new Promise((resolve) =>
        msgHandler({ type: "CONFIGURE_PROXY", proxyConfig: badProxy }, { id: "ext_elein_test_id" }, resolve)
      );
      expect(resp.ok).toBe(false);
    }
    expect(ctx.getProxySetCalls()).toBe(0);

    const goodResp: any = await new Promise((resolve) =>
      msgHandler(
        { type: "CONFIGURE_PROXY", proxyConfig: { host: "proxy.example.com", port: 8080 } },
        { id: "ext_elein_test_id" },
        resolve
      )
    );
    expect(goodResp.ok).toBe(true);
    expect(ctx.getProxySetCalls()).toBe(1);

    // 3. AdminRoute & SWR admin gating + raster-only data URI check in WorkspaceProfile
    const appSrc = fs.readFileSync(path.join(rootDir, "core/frontend/App.tsx"), "utf-8");
    const adminSrc = fs.readFileSync(path.join(rootDir, "admin/frontend/EleInAdmin.tsx"), "utf-8");
    const profileSrc = fs.readFileSync(path.join(rootDir, "core/frontend/pages/settings/WorkspaceProfile.tsx"), "utf-8");
    expect(appSrc).toContain("<AdminRoute><EleInAdmin /></AdminRoute>");
    expect(adminSrc).toContain("isUserAdmin ? '/api/system/workers' : null");
    expect(profileSrc).toContain("png|jpeg|jpg|webp|gif");
  });
});
