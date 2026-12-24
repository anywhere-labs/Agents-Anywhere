import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  ActiveNotificationTracker,
  formatDockBadge,
  isDesktopWindowFocused,
  resolveNotificationDedupEventId,
  sanitizeNotificationCount,
  sanitizeNotificationIconDataUrl,
  sanitizeNotificationPayload,
  sanitizeNotificationRoute,
  type TrackableNotification,
} from "../src/main/notifications.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

test("sanitizeNotificationRoute allows workbench routes and rejects external or traversal paths", () => {
  assert.equal(sanitizeNotificationRoute("/"), "/");
  assert.equal(sanitizeNotificationRoute("/settings"), "/settings");
  assert.equal(sanitizeNotificationRoute("/orches"), "/orches");
  assert.equal(sanitizeNotificationRoute("/orches/conv-1"), "/orches/conv-1");
  assert.equal(sanitizeNotificationRoute("/devices/dev_1"), "/devices/dev_1");
  assert.equal(
    sanitizeNotificationRoute("/sessions/dev_1/claude%3Asess-1"),
    "/sessions/dev_1/claude%3Asess-1",
  );

  // Reject unsafe routes
  assert.equal(sanitizeNotificationRoute(""), undefined);
  assert.equal(sanitizeNotificationRoute("https://evil.test/sessions/a/b"), undefined);
  assert.equal(sanitizeNotificationRoute("//evil.test/sessions/a/b"), undefined);
  assert.equal(sanitizeNotificationRoute("/sessions/a/../../etc/passwd"), undefined);
  assert.equal(sanitizeNotificationRoute("/sessions/a/b\\c"), undefined);
  assert.equal(sanitizeNotificationRoute("/sessions/a/b\0"), undefined);
  assert.equal(sanitizeNotificationRoute("/unknown/route"), undefined);
  assert.equal(sanitizeNotificationRoute(123), undefined);
});

test("sanitizeNotificationCount and formatDockBadge clamp and cap cleanly", () => {
  assert.equal(sanitizeNotificationCount(0), 0);
  assert.equal(sanitizeNotificationCount(-5), 0);
  assert.equal(sanitizeNotificationCount(Number.NaN), 0);
  assert.equal(sanitizeNotificationCount("3"), 0);
  assert.equal(sanitizeNotificationCount(4.9), 4);
  assert.equal(sanitizeNotificationCount(5000), 999);

  assert.equal(formatDockBadge(0), "");
  assert.equal(formatDockBadge(1), "1");
  assert.equal(formatDockBadge(99), "99");
  assert.equal(formatDockBadge(100), "99+");
});

test("sanitizeNotificationPayload trims fields, drops unsafe routes, and rejects blank titles", () => {
  assert.equal(sanitizeNotificationPayload(null), null);
  assert.equal(sanitizeNotificationPayload({ title: "   " }), null);

  const valid = sanitizeNotificationPayload({
    title: "  等待审批  ",
    body: "  Claude Code · Mac  ",
    route: "/sessions/dev_1/claude%3As1",
    silent: true,
    urgent: true,
  });
  assert.deepEqual(valid, {
    title: "等待审批",
    body: "Claude Code · Mac",
    route: "/sessions/dev_1/claude%3As1",
    silent: true,
    urgent: true,
  });

  const strippedRoute = sanitizeNotificationPayload({
    title: "Hello",
    route: "https://evil.test",
  });
  assert.deepEqual(strippedRoute, {
    title: "Hello",
    silent: false,
    urgent: false,
  });

  const validPng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
  assert.equal(sanitizeNotificationIconDataUrl(validPng), validPng);
  assert.equal(sanitizeNotificationIconDataUrl("data:image/svg+xml;base64,PHN2Zz4="), undefined);
  assert.equal(sanitizeNotificationIconDataUrl("https://evil.test/icon.png"), undefined);
  assert.equal(sanitizeNotificationIconDataUrl(`data:image/png;base64,${"A".repeat(100_000)}`), undefined);

  const withIcon = sanitizeNotificationPayload({
    title: "Reply done",
    iconDataUrl: validPng,
  });
  assert.equal(withIcon?.iconDataUrl, validPng);
});

class FakeNotification implements TrackableNotification {
  readonly #listeners = new Map<string, Array<() => void>>();
  closed = false;
  on(event: "click" | "close" | "failed", listener: () => void): this {
    const list = this.#listeners.get(event) ?? [];
    list.push(listener);
    this.#listeners.set(event, list);
    return this;
  }
  close(): void {
    this.closed = true;
  }
  emit(event: "click" | "close" | "failed"): void {
    for (const fn of [...(this.#listeners.get(event) ?? [])]) fn();
  }
}

test("ActiveNotificationTracker strongly retains notifications until click/close/failed and enforces FIFO cap", () => {
  const tracker = new ActiveNotificationTracker<FakeNotification>(2);
  const clicked: string[] = [];

  const n1 = tracker.track(new FakeNotification(), () => clicked.push("n1"));
  const n2 = tracker.track(new FakeNotification(), () => clicked.push("n2"));
  assert.equal(tracker.size, 2);
  assert.equal(tracker.has(n1), true);
  assert.equal(tracker.has(n2), true);

  // Exceeding cap evicts oldest (n1) while keeping n2 and n3
  const n3 = tracker.track(new FakeNotification(), () => clicked.push("n3"));
  assert.equal(tracker.size, 2);
  assert.equal(tracker.has(n1), false);
  assert.equal(tracker.has(n2), true);
  assert.equal(tracker.has(n3), true);

  // Click releases entry and fires callback
  n2.emit("click");
  assert.deepEqual(clicked, ["n2"]);
  assert.equal(tracker.has(n2), false);
  assert.equal(tracker.size, 1);

  // Close and failed release without invoking click
  n3.emit("close");
  assert.equal(tracker.size, 0);
  const n4 = tracker.track(new FakeNotification(), () => clicked.push("n4"));
  n4.emit("failed");
  assert.equal(tracker.size, 0);
  assert.deepEqual(clicked, ["n2"]);
});

test("main process retains active Notification instances and does not reset deep-link readiness on subframe did-start-loading", () => {
  const mainSrc = [
    readFileSync(path.join(REPO_ROOT, "src/main/main.ts"), "utf8"),
    readFileSync(path.join(REPO_ROOT, "src/main/cordis/window-service.ts"), "utf8"),
    readFileSync(path.join(REPO_ROOT, "src/main/cordis/notifications-plugin.ts"), "utf8"),
  ].join("\n");
  assert.ok(mainSrc.includes("activeNotifications.track("), "Notifications must be strongly retained against GC");
  assert.ok(mainSrc.includes("activeNotifications.claimPayload(payload)"), "Notifications must deduplicate by eventId/tag");
  assert.ok(mainSrc.includes("isDesktopWindowFocused(mainWindow, sideBrowser)"), "Focus checks must include embedded sideBrowser");
  assert.ok(!mainSrc.includes('on("did-start-loading"'), "did-start-loading must not reset rendererReadyForDeepLinks on subframe loads");
  assert.ok(mainSrc.includes("isLoadingMainFrame()"), "showWindow should check isLoadingMainFrame() instead of subframe isLoading()");
  assert.ok(mainSrc.includes('on("did-finish-load"'), "did-finish-load should flush queued deep links when renderer is ready");
});

test("sanitizeNotificationPayload preserves optional tag, eventId, and silent flags for #1263", () => {
  const questionPayload = sanitizeNotificationPayload({
    title: "Agent 提问 · Choose env",
    body: "Codex · Mac",
    route: "/sessions/dev_1/codex%3As1",
    silent: true,
    urgent: false,
    tag: "  aa-ev-int:dev_1:codex:s1:q_1\n ",
    eventId: "  int:dev_1:codex:s1:q_1\u0000 ",
  });
  assert.deepEqual(questionPayload, {
    title: "Agent 提问 · Choose env",
    body: "Codex · Mac",
    route: "/sessions/dev_1/codex%3As1",
    tag: "aa-ev-int:dev_1:codex:s1:q_1",
    eventId: "int:dev_1:codex:s1:q_1",
    silent: true,
    urgent: false,
  });

  // Derive dedup eventId from explicit eventId or aa-ev-* tag
  assert.equal(
    resolveNotificationDedupEventId({ eventId: "int:dev_1:s1:a1", tag: "aa-ev-other" }),
    "int:dev_1:s1:a1",
  );
  assert.equal(
    resolveNotificationDedupEventId({ tag: "aa-ev-int:dev_1:s1:a2" }),
    "int:dev_1:s1:a2",
  );
  assert.equal(resolveNotificationDedupEventId({ tag: "aa:complete:/sessions/dev_1/s1" }), undefined);
});

test("ActiveNotificationTracker deduplicates identical eventIds within TTL, allows distinct eventIds immediately, and replaces same-tag notifications", () => {
  const tracker = new ActiveNotificationTracker<FakeNotification>({
    maxSize: 8,
    eventDedupTtlMs: 60_000,
    maxEventDedupEntries: 3,
  });

  // Back-to-back distinct approvals 2s apart both pass
  assert.equal(tracker.claimPayload({ eventId: "int:dev_1:claude:s1:int_101" }, 1_000), true);
  assert.equal(tracker.claimPayload({ eventId: "int:dev_1:claude:s1:int_102" }, 3_000), true);

  // Same eventId retransmitted repeatedly within TTL is suppressed (both explicit eventId and aa-ev-* tag)
  assert.equal(tracker.claimPayload({ eventId: "int:dev_1:claude:s1:int_101" }, 4_000), false);
  assert.equal(tracker.claimPayload({ tag: "aa-ev-int:dev_1:claude:s1:int_101" }, 10_000), false);

  // Once TTL expires, the eventId can be claimed again
  assert.equal(tracker.claimPayload({ eventId: "int:dev_1:claude:s1:int_101" }, 65_000), true);

  // Bounded cache evicts oldest when exceeding maxEventDedupEntries (3)
  assert.equal(tracker.claimPayload({ eventId: "ev-a" }, 70_000), true);
  assert.equal(tracker.claimPayload({ eventId: "ev-b" }, 70_001), true);
  assert.equal(tracker.claimPayload({ eventId: "ev-c" }, 70_002), true);
  assert.equal(tracker.claimPayload({ eventId: "ev-d" }, 70_003), true);
  // ev-a was evicted because cap=3 holds ev-b, ev-c, ev-d
  assert.equal(tracker.claimPayload({ eventId: "ev-a" }, 70_004), true);

  // Same-tag active notification replacement closes prior notification cleanly
  const first = tracker.track(new FakeNotification(), undefined, { tag: "aa:complete:/sessions/d/s" });
  const second = tracker.track(new FakeNotification(), undefined, { tag: "aa:complete:/sessions/d/s" });
  assert.equal(first.closed, true);
  assert.equal(tracker.has(first), false);
  assert.equal(tracker.has(second), true);
});

test("isDesktopWindowFocused treats embedded sideBrowser focus inside a visible mainWindow as foreground", () => {
  const makeWin = (opts: { destroyed?: boolean; visible?: boolean; focused?: boolean; minimized?: boolean }) => ({
    isDestroyed: () => opts.destroyed ?? false,
    isVisible: () => opts.visible ?? true,
    isFocused: () => opts.focused ?? false,
    isMinimized: () => opts.minimized ?? false,
  });

  // Main renderer focused -> foreground
  assert.equal(
    isDesktopWindowFocused(makeWin({ focused: true }), { hasFocusedView: () => false }),
    true,
  );

  // Main renderer blurred because embedded sideBrowser WebContentsView has focus -> still foreground!
  assert.equal(
    isDesktopWindowFocused(makeWin({ focused: false }), { hasFocusedView: () => true }),
    true,
  );

  // Another OS app focused (neither mainWindow nor sideBrowser focused) -> background
  assert.equal(
    isDesktopWindowFocused(makeWin({ focused: false }), { hasFocusedView: () => false }),
    false,
  );

  // Hidden, minimized, destroyed, or null window -> always background even if child reports focus
  assert.equal(
    isDesktopWindowFocused(makeWin({ visible: false, focused: true }), { hasFocusedView: () => true }),
    false,
  );
  assert.equal(
    isDesktopWindowFocused(makeWin({ minimized: true, focused: true }), { hasFocusedView: () => true }),
    false,
  );
  assert.equal(
    isDesktopWindowFocused(makeWin({ destroyed: true, focused: true }), { hasFocusedView: () => true }),
    false,
  );
  assert.equal(isDesktopWindowFocused(null, { hasFocusedView: () => true }), false);
});
