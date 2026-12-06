import assert from "node:assert/strict";
import test from "node:test";

import {
  SIDE_BROWSER_PARTITION,
  computeSideBrowserBounds,
  isAllowedSideBrowserNavigation,
  normalizeSideBrowserUrl,
} from "../src/main/side-browser-utils.js";

test("normalizeSideBrowserUrl expands developer shorthands and enforces http(s) only", () => {
  assert.equal(SIDE_BROWSER_PARTITION, "persist:aa-side-browser");
  assert.equal(normalizeSideBrowserUrl(":3000"), "http://127.0.0.1:3000/");
  assert.equal(normalizeSideBrowserUrl(":13099/admin"), "http://127.0.0.1:13099/admin");
  assert.equal(normalizeSideBrowserUrl("localhost:5173/app"), "http://localhost:5173/app");
  assert.equal(normalizeSideBrowserUrl("127.0.0.1:8080/docs"), "http://127.0.0.1:8080/docs");
  assert.equal(normalizeSideBrowserUrl("v3.agents-anywhere.com/admin"), "https://v3.agents-anywhere.com/admin");
  assert.equal(normalizeSideBrowserUrl("https://example.com/a?b=1"), "https://example.com/a?b=1");
  assert.equal(normalizeSideBrowserUrl("about:blank"), "about:blank");

  for (const dangerous of [
    "",
    "   ",
    ":0",
    ":99999",
    "file:///etc/passwd",
    "app://aa/settings",
    "javascript:alert(1)",
    "data:text/html,<h1>hi</h1>",
    "chrome://settings",
    "dev.agentsanywhere.desktop.v3://settings",
    "ftp://files.example.com",
    "not a url",
  ]) {
    assert.throws(() => normalizeSideBrowserUrl(dangerous), `expected rejection for ${dangerous}`);
  }

  assert.equal(isAllowedSideBrowserNavigation("https://example.com"), true);
  assert.equal(isAllowedSideBrowserNavigation("http://127.0.0.1:3000"), true);
  assert.equal(isAllowedSideBrowserNavigation("about:blank"), true);
  assert.equal(isAllowedSideBrowserNavigation("file:///etc/passwd"), false);
  assert.equal(isAllowedSideBrowserNavigation("app://aa/"), false);
  assert.equal(isAllowedSideBrowserNavigation("javascript:alert(1)"), false);
});

test("computeSideBrowserBounds rounds coordinates and centers mobile/tablet presets safely", () => {
  assert.deepEqual(
    computeSideBrowserBounds({ x: 640.4, y: 95.6, width: 599.7, height: 700.2 }, "responsive"),
    { x: 640, y: 96, width: 600, height: 700 },
  );

  // Mobile preset (390x844) centered inside 600x700 -> clamped height 700, offsetX = (600-390)/2 = 105
  assert.deepEqual(
    computeSideBrowserBounds({ x: 640, y: 96, width: 600, height: 700 }, "mobile"),
    { x: 745, y: 96, width: 390, height: 700 },
  );

  // Tablet preset (768x1024) clamped cleanly when container is smaller (500x600)
  assert.deepEqual(
    computeSideBrowserBounds({ x: 640, y: 96, width: 500, height: 600 }, "tablet"),
    { x: 640, y: 96, width: 500, height: 600 },
  );

  // Negative coordinates clamped to >= 0
  assert.deepEqual(
    computeSideBrowserBounds({ x: -10, y: -5, width: 0, height: -2 }, "responsive"),
    { x: 0, y: 0, width: 0, height: 0 },
  );
});
