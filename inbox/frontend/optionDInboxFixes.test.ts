import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";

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

import { AI_INTENT_CHIPS, DEAL_STAGES, OUTCOMES, type ThreadSummary } from "./types";

const rootDir = path.resolve(import.meta.dir, "..", "..");

function readRel(relPath: string): string {
  return fs.readFileSync(path.join(rootDir, relPath), "utf8");
}

describe("Option D Inbox & Approvals Hardening", () => {
  it("exposes complete ThreadSummary metadata fields and intent chips", () => {
    const sample: ThreadSummary = {
      sender_name: "Alex Rivera",
      thread_key: "t-1",
      last_message: "Interested in Q2 rollout",
      direction: "inbound",
      created_at: new Date().toISOString(),
      company: "Acme Corp",
      lead_company: "Acme Corp",
      title: "VP Sales",
      lead_title: "VP Sales",
      campaign_name: "Outbound Q2",
    };
    expect(sample.lead_company).toBe("Acme Corp");
    expect(sample.lead_title).toBe("VP Sales");
    expect(AI_INTENT_CHIPS.length).toBeGreaterThanOrEqual(4);
    expect(Object.keys(DEAL_STAGES)).toContain("BATTLECARD_ENGAGED");
    expect(Object.keys(OUTCOMES)).toContain("MEETING_BOOKED");
  });

  it("resolves selectedThreadObj from safeThreads and keeps AI Approvals reachable on empty inbox", () => {
    const src = readRel("inbox/frontend/EleInInbox.tsx");
    expect(src).toContain("safeThreads.find((t) => t.thread_key === selectedThreadKey)");
    expect(src).not.toContain("filteredThreads.find((t) => t.thread_key === selectedThreadKey)");
    expect(src).toContain("h-[56px] px-4 border-b border-border bg-card");
    expect(src).toContain("<Link\n                    to=\"/elein/accounts\"");
    expect(src).not.toContain("href=\"/elein/accounts\"");

    const approvalsTabIdx = src.indexOf("{activeTab === 'approvals' ? (");
    const emptyInboxIdx = src.indexOf("Your inbox is quiet right now");
    expect(approvalsTabIdx).toBeGreaterThan(-1);
    expect(emptyInboxIdx).toBeGreaterThan(approvalsTabIdx);
  });

  it("prevents dual Cmd+K CommandPalette collision via data-inbox-shortcuts guard", () => {
    const inboxSrc = readRel("inbox/frontend/EleInInbox.tsx");
    const globalPaletteSrc = readRel("core/frontend/components/CommandPalette.tsx");
    const hookSrc = readRel("inbox/frontend/hooks/useInboxKeyboardShortcuts.ts");

    expect(inboxSrc).toContain("data-inbox-shortcuts={isInboxShortcutsEnabled ? 'active' : 'inactive'}");
    expect(globalPaletteSrc).toContain("document.querySelector('[data-inbox-shortcuts=\"active\"]')");
    expect(hookSrc).toContain("enabled = true");
    expect(hookSrc).toContain("e.stopPropagation();");
  });

  it("clears useUndoSend timer & undo ref on completion/unmount without premature beforeunload flush", () => {
    const src = readRel("inbox/frontend/hooks/useUndoSend.ts");
    expect(src).toContain("if (onUndoLatestRef.current === triggerUndo)");
    expect(src).not.toContain("beforeunload");
    expect(src).toContain("pendingQueueRef.current.clear()");
  });

  it("keeps VariableFillModal user edits across SWR polls and supports bracket placeholders", () => {
    const src = readRel("inbox/frontend/components/VariableFillModal.tsx");
    expect(src).toContain("defaultValuesRef");
    expect(src).toContain("}, [isOpen, text]);");
    expect(src).toContain("BRACKET_PLACEHOLDER_PATTERN");
    expect(src).toContain("disabled={!allResolved}");
  });

  it("wires TimezoneSlotPickerModal to live /api/elein/inbox/suggested-slots endpoint", () => {
    const src = readRel("inbox/frontend/components/TimezoneSlotPickerModal.tsx");
    expect(src).toContain("/api/elein/inbox/suggested-slots?");
    expect(src).toContain("disabled={selectedCount === 0}");
  });

  it("surfaces Battlecard tones and AI_INTENT_CHIPS inside ComposerStation", () => {
    const src = readRel("inbox/frontend/components/ComposerStation.tsx");
    expect(src).toContain("AI_INTENT_CHIPS.map");
    expect(src).toContain("activeObjection && onApplyBattlecardTone");
    expect(src).toContain("Regenerate");
  });

  it("enforces LinkedIn 2,000-char limit and batch failed_ids resilience in EleInApprovals", () => {
    const src = readRel("inbox/frontend/EleInApprovals.tsx");
    expect(src).toContain("const MAX_LINKEDIN_DRAFT_CHARS = 2000");
    expect(src).toContain("{draftText.length} / 2,000 chars");
    expect(src).not.toContain("/ 3,000 chars");
    expect(src).toContain("failed_ids");
    expect(src).toContain("setIntentFilter('ai_reply')");
    expect(src).toContain("Array.isArray(raw)");
  });

  it("keeps Notification permission honest and separates sibling read-action buttons", () => {
    const teaserSrc = readRel("core/frontend/components/notifications/NotificationPrePermissionTeaser.tsx");
    const bellSrc = readRel("core/frontend/components/NotificationBell.tsx");

    expect(teaserSrc).not.toContain("if (Notification.permission === 'granted' || localEnabled)");
    expect(teaserSrc).toContain("Notification.permission === 'granted'");
    expect(bellSrc).toContain("if (!res.ok)");
    expect(bellSrc).not.toContain("role=\"button\"");
  });
});
