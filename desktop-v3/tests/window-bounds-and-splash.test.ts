import assert from "node:assert/strict";
import test from "node:test";

import { buildSplashOverlayDataUrl, buildSplashOverlayHtml, SPLASH_WORDMARK } from "../src/main/splash-html.js";
import {
  captureWindowBounds,
  clampBoundsToWorkAreas,
  DEFAULT_WINDOW_HEIGHT,
  DEFAULT_WINDOW_WIDTH,
  type DisplayWorkArea,
  type WindowBoundsReadable,
} from "../src/main/window-bounds.js";

const PRIMARY: DisplayWorkArea = { workArea: { x: 0, y: 25, width: 1512, height: 920 } };
const SECONDARY: DisplayWorkArea = { workArea: { x: 1512, y: 0, width: 2560, height: 1400 } };

test("clampBoundsToWorkAreas falls back to default size clamped to primary display", () => {
  assert.deepEqual(clampBoundsToWorkAreas(undefined, [PRIMARY]), {
    width: DEFAULT_WINDOW_WIDTH,
    height: DEFAULT_WINDOW_HEIGHT,
    maximized: false,
  });

  const tinyDisplay: DisplayWorkArea = { workArea: { x: 0, y: 0, width: 1200, height: 720 } };
  assert.deepEqual(clampBoundsToWorkAreas(undefined, [tinyDisplay]), {
    width: 1200,
    height: 720,
    maximized: false,
  });
});

test("clampBoundsToWorkAreas restores exact position and size across primary & secondary displays", () => {
  const onPrimary = clampBoundsToWorkAreas(
    { x: 120, y: 80, width: 1280, height: 820, maximized: false },
    [PRIMARY, SECONDARY],
  );
  assert.deepEqual(onPrimary, { x: 120, y: 80, width: 1280, height: 820, maximized: false });

  const onSecondary = clampBoundsToWorkAreas(
    { x: 1800, y: 120, width: 1600, height: 960, maximized: true },
    [PRIMARY, SECONDARY],
  );
  assert.deepEqual(onSecondary, { x: 1800, y: 120, width: 1600, height: 960, maximized: true });
});

test("clampBoundsToWorkAreas re-centers cleanly when a previously used external monitor is unplugged", () => {
  const unplugged = clampBoundsToWorkAreas(
    { x: 2200, y: 200, width: 1200, height: 800, maximized: false },
    [PRIMARY],
  );
  assert.deepEqual(unplugged, {
    x: 156,
    y: 85,
    width: 1200,
    height: 800,
    maximized: false,
  });
});

test("clampBoundsToWorkAreas rejects Windows minimized sentinel coordinates (-32000, -32000)", () => {
  const restored = clampBoundsToWorkAreas(
    { x: -32000, y: -32000, width: 1240, height: 800, maximized: false },
    [PRIMARY],
  );
  assert.equal(restored.x, undefined);
  assert.equal(restored.y, undefined);
  assert.equal(restored.width, 1240);
  assert.equal(restored.height, 800);
});

test("captureWindowBounds preserves normal bounds when maximized and ignores minimized/fullscreen states", () => {
  const makeWin = (overrides: Partial<WindowBoundsReadable>): WindowBoundsReadable => ({
    isDestroyed: () => false,
    isMinimized: () => false,
    isMaximized: () => false,
    isFullScreen: () => false,
    getBounds: () => ({ x: 140, y: 90, width: 1280, height: 800 }),
    getNormalBounds: () => ({ x: 140, y: 90, width: 1280, height: 800 }),
    ...overrides,
  });

  // Normal window
  assert.deepEqual(captureWindowBounds(makeWin({})), {
    x: 140,
    y: 90,
    width: 1280,
    height: 800,
    maximized: false,
  });

  // Maximized window must persist normalBounds (not full monitor bounds) + maximized: true
  assert.deepEqual(
    captureWindowBounds(
      makeWin({
        isMaximized: () => true,
        getBounds: () => ({ x: 0, y: 0, width: 1920, height: 1040 }),
        getNormalBounds: () => ({ x: 160, y: 100, width: 1260, height: 780 }),
      }),
    ),
    {
      x: 160,
      y: 100,
      width: 1260,
      height: 780,
      maximized: true,
    },
  );

  // Minimized window on Windows reports (-32000, -32000) -> must return null
  assert.equal(
    captureWindowBounds(
      makeWin({
        isMinimized: () => true,
        getBounds: () => ({ x: -32000, y: -32000, width: 160, height: 28 }),
      }),
    ),
    null,
  );

  // Full-screen window must not overwrite normal bounds
  assert.equal(captureWindowBounds(makeWin({ isFullScreen: () => true })), null);

  // Destroyed window must return null
  assert.equal(captureWindowBounds(makeWin({ isDestroyed: () => true })), null);

  // Sentinel coords even when isMinimized() transiently lags
  assert.equal(
    captureWindowBounds(makeWin({ getBounds: () => ({ x: -32000, y: -32000, width: 1000, height: 700 }) })),
    null,
  );
});

test("buildSplashOverlayHtml renders theme-matched Wordmark SVG with comfortable proportions and strict CSP", () => {
  const darkHtml = buildSplashOverlayHtml(true);
  assert.match(darkHtml, /background:\s*#000000/);
  assert.match(darkHtml, /color:\s*#fafafa/);
  assert.match(darkHtml, /width:\s*clamp\(220px,\s*24vw,\s*320px\)/);
  assert.match(darkHtml, /prefers-reduced-motion:\s*reduce/);
  assert.match(darkHtml, /default-src 'none'/);
  assert.ok(darkHtml.includes(SPLASH_WORDMARK.viewBox));
  assert.ok(darkHtml.includes(SPLASH_WORDMARK.path));

  const lightHtml = buildSplashOverlayHtml(false);
  assert.match(lightHtml, /background:\s*#ffffff/);
  assert.match(lightHtml, /color:\s*#09090b/);

  const dataUrl = buildSplashOverlayDataUrl(true);
  assert.ok(dataUrl.startsWith("data:text/html;charset=utf-8,"));
});
