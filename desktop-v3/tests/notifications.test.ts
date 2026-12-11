import assert from "node:assert/strict";
import test from "node:test";

import {
  formatDockBadge,
  sanitizeNotificationCount,
  sanitizeNotificationIconDataUrl,
  sanitizeNotificationPayload,
  sanitizeNotificationRoute,
} from "../src/main/notifications.js";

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
