import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  ActiveNotificationTracker,
  formatDockBadge,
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
  on(event: "click" | "close" | "failed", listener: () => void): this {
    const list = this.#listeners.get(event) ?? [];
    list.push(listener);
    this.#listeners.set(event, list);
    return this;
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

test("main.ts retains active Notification instances and does not reset deep-link readiness on subframe did-start-loading", () => {
  const mainSrc = readFileSync(path.join(REPO_ROOT, "src/main/main.ts"), "utf8");
  assert.ok(mainSrc.includes("activeNotifications.track(note,"), "Notifications must be strongly retained against GC");
  assert.ok(!mainSrc.includes('on("did-start-loading"'), "did-start-loading must not reset rendererReadyForDeepLinks on subframe loads");
  assert.ok(mainSrc.includes("isLoadingMainFrame()"), "showWindow should check isLoadingMainFrame() instead of subframe isLoading()");
  assert.ok(mainSrc.includes('on("did-finish-load"'), "did-finish-load should flush queued deep links when renderer is ready");
});
