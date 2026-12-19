import { describe, expect, it } from "bun:test";

if (typeof globalThis.window === "undefined") {
  const store = new Map<string, string>();
  const mockStorage: Storage = {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(k: string) {
      return store.has(k) ? store.get(k)! : null;
    },
    key(i: number) {
      return Array.from(store.keys())[i] ?? null;
    },
    removeItem(k: string) {
      store.delete(k);
    },
    setItem(k: string, v: string) {
      store.set(k, String(v));
    },
  };
  (globalThis as any).window = {
    localStorage: mockStorage,
    dispatchEvent: () => true,
    location: { search: "" },
  };
  (globalThis as any).localStorage = mockStorage;
}

import {
  clampLimitValue,
  computeFleetStats,
  formatHealthCheckDetail,
  getAccountCooldownInfo,
  getAccountStatusMeta,
  isAccountActionRequired,
  isAccountDegraded,
  isAccountPaused,
  mapAccountRow,
  validateProxyConfigInput,
  type LinkedInAccount,
} from "@accounts/eiAccountsStore";
import {
  computeFunnelStepTransitionRate,
  hasAnyConnectedSender,
} from "@/lib/dashboardUtils";

describe("Option C Dashboard & Linked Accounts Frontend Regressions", () => {
  it("formatHealthCheckDetail never stringifies objects to [object Object]", () => {
    expect(formatHealthCheckDetail(null)).toBeNull();
    expect(formatHealthCheckDetail("")).toBeNull();
    expect(formatHealthCheckDetail("Proxy timeout after 3s")).toBe("Proxy timeout after 3s");
    expect(formatHealthCheckDetail({ message: "Checkpoint triggered" })).toBe("Checkpoint triggered");
    expect(formatHealthCheckDetail({ detail: "li_at expired" })).toBe("li_at expired");
    expect(formatHealthCheckDetail({ error: "999 bot wall" })).toBe("999 bot wall");
    const serialized = formatHealthCheckDetail({ code: 999, reason: "captcha" });
    expect(serialized).toBe("captcha");
    const fallbackSerialized = formatHealthCheckDetail({ code: 999, status: "blocked" });
    expect(fallbackSerialized).not.toBe("[object Object]");
    expect(fallbackSerialized).toContain("999");
  });

  it("getAccountCooldownInfo handles active/expired COOLING_DOWN & QUARANTINED windows", () => {
    const futureIso = new Date(Date.now() + 90 * 60 * 1000).toISOString();
    const pastIso = new Date(Date.now() - 60 * 60 * 1000).toISOString();

    const activeCool = getAccountCooldownInfo({
      accountStatus: "COOLING_DOWN",
      coolingUntil: futureIso,
      coolingReason: "LinkedIn 429 throttle",
    } as LinkedInAccount);
    expect(activeCool.until).toBe(futureIso);
    expect(activeCool.reason).toBe("LinkedIn 429 throttle");
    expect(activeCool.remaining).toBeTruthy();

    const activeQuarantine = getAccountCooldownInfo({
      accountStatus: "QUARANTINED",
      quarantinedUntil: futureIso,
      quarantineReason: "Subnet rotation",
    } as LinkedInAccount);
    expect(activeQuarantine.until).toBe(futureIso);
    expect(activeQuarantine.reason).toBe("Subnet rotation");
    expect(activeQuarantine.remaining).toBeTruthy();

    const expiredCool = getAccountCooldownInfo({
      accountStatus: "ACTIVE",
      coolingUntil: pastIso,
    } as LinkedInAccount);
    expect(expiredCool.until).toBeNull();
    expect(expiredCool.remaining).toBeNull();
  });

  it("computeFleetStats & status helpers cover all canonical account statuses", () => {
    const sample = [
      { id: "1", accountStatus: "ACTIVE", dailyLimit: 25, sent: 10 },
      { id: "2", accountStatus: "COOLING_DOWN", dailyLimit: 20, sent: 5 },
      { id: "3", accountStatus: "QUARANTINED", dailyLimit: 20, sent: 0 },
      { id: "4", accountStatus: "CHALLENGE_REQUIRED", dailyLimit: 30, sent: 2 },
      { id: "5", accountStatus: "DISCONNECTED", dailyLimit: 15, sent: 0 },
      { id: "6", accountStatus: "PAUSED", dailyLimit: 25, sent: 3 },
      { id: "7", accountStatus: "MANUAL_MODE", dailyLimit: 25, sent: 4 },
    ] as LinkedInAccount[];

    const stats = computeFleetStats(sample, [
      { action_type: "connection_request", count: 14 },
      { action_type: "message", count: 10 },
    ]);
    // actionRequiredCount covers CHALLENGE_REQUIRED, DISCONNECTED, COOLING_DOWN, and QUARANTINED
    expect(stats.total).toBe(7);
    expect(stats.active).toBe(1);
    expect(stats.actionRequiredCount).toBe(4);
    expect(stats.challenges).toBe(1);
    expect(stats.manual).toBe(2);
    expect(stats.totalConnectsToday).toBe(14);
    expect(stats.totalMessagesToday).toBe(10);
    expect(stats.totalCapacity).toBe(160);
    expect(stats.healthScore).toBeLessThan(100);

    expect(isAccountDegraded("COOLING_DOWN")).toBe(true);
    expect(isAccountDegraded("DISCONNECTED")).toBe(true);
    expect(isAccountDegraded("ACTIVE")).toBe(false);
    expect(isAccountPaused("PAUSED")).toBe(true);
    expect(isAccountPaused("MANUAL_MODE")).toBe(true);
    expect(isAccountActionRequired({ accountStatus: "CHALLENGE_REQUIRED" } as LinkedInAccount)).toBe(true);
    expect(getAccountStatusMeta("RATE_LIMITED").label).toBe("Rate Limited");
  });

  it("validateProxyConfigInput blocks loopback/SSRF hosts and invalid ports", () => {
    expect(validateProxyConfigInput({ host: "", port: "8080", protocol: "http" })).toBeTruthy();
    expect(validateProxyConfigInput({ host: "1.2.3.4", port: "0", protocol: "http" })).toBeTruthy();
    expect(validateProxyConfigInput({ host: "1.2.3.4", port: "70000", protocol: "http" })).toBeTruthy();
    expect(validateProxyConfigInput({ host: "127.0.0.1", port: "8080", protocol: "http" })).toBeTruthy();
    expect(validateProxyConfigInput({ host: "169.254.169.254", port: "80", protocol: "http" })).toBeTruthy();
    expect(validateProxyConfigInput({ host: "proxy.example.net", port: "8080", protocol: "http", username: "u", password: "p" })).toBeNull();
  });

  it("mapAccountRow preserves Option C fields & clampLimitValue bounds safely", () => {
    const mapped = mapAccountRow({
      id: "acc-1",
      name: "Alex Vance",
      status: "COOLING_DOWN",
      proxy_id: "px-9",
      warmup_target_days: 28,
      warmup_max_connections: 35,
      warmup_max_messages: 60,
      cooling_until: "2026-12-03T10:00:00Z",
      cooling_reason: "Safety cooldown",
      created_at: "2026-11-01T00:00:00Z",
      updated_at: "2026-12-02T00:00:00Z",
    });

    expect(mapped.proxyId).toBe("px-9");
    expect(mapped.warmupTargetDays).toBe(28);
    expect(mapped.warmupMaxConnections).toBe(35);
    expect(mapped.warmupMaxMessages).toBe(60);
    expect(mapped.coolingUntil).toBe("2026-12-03T10:00:00Z");
    expect(mapped.coolingReason).toBe("Safety cooldown");
    expect(mapped.createdAt).toBe("2026-11-01T00:00:00Z");
    expect(mapped.updatedAt).toBe("2026-12-02T00:00:00Z");

    expect(clampLimitValue(0, 1, 100, 20)).toBe(1);
    expect(clampLimitValue(999, 1, 100, 20)).toBe(100);
    expect(clampLimitValue(Number.NaN, 1, 100, 20)).toBe(20);
  });

  it("computeFunnelStepTransitionRate & hasAnyConnectedSender prevent shifted funnel % and false empty CTA", () => {
    // Extracted(2) -> Enrolled(2) = 100%; Enrolled(2) -> Connected(0) = 0%; Connected(0) -> Replied(0) = null
    expect(computeFunnelStepTransitionRate(2, 2)).toBe(100);
    expect(computeFunnelStepTransitionRate(2, 0)).toBe(0);
    expect(computeFunnelStepTransitionRate(0, 0)).toBeNull();

    // Workspace with 1 account connected must never trigger Connect Senders prompt even when connections_today is 0
    expect(hasAnyConnectedSender({ fleetAccountsCount: 1, summaryTotalAccounts: 0, filterSendersCount: 0 })).toBe(true);
    expect(hasAnyConnectedSender({ fleetAccountsCount: 0, summaryTotalAccounts: 1, filterSendersCount: 0 })).toBe(true);
    expect(hasAnyConnectedSender({ fleetAccountsCount: 0, summaryTotalAccounts: 0, filterSendersCount: 1 })).toBe(true);
    expect(hasAnyConnectedSender({ fleetAccountsCount: 0, summaryTotalAccounts: 0, filterSendersCount: 0 })).toBe(false);
  });
});
