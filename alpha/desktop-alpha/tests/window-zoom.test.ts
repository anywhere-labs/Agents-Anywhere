import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { SettingsStore } from "../src/main/settings-store.js";
import { isZoomShortcutInput, lockWindowZoom } from "../src/main/window-zoom.js";

describe("Desktop window zoom lock", () => {
  it("matches Ctrl/Cmd +, =, -, _, 0 and numpad zoom shortcuts while ignoring regular input", () => {
    assert.equal(isZoomShortcutInput({ type: "keyDown", key: "+", code: "Equal", control: true, meta: false, alt: false }), true);
    assert.equal(isZoomShortcutInput({ type: "keyDown", key: "=", code: "Equal", control: true, meta: false, alt: false }), true);
    assert.equal(isZoomShortcutInput({ type: "keyDown", key: "-", code: "Minus", control: true, meta: false, alt: false }), true);
    assert.equal(isZoomShortcutInput({ type: "keyDown", key: "_", code: "Minus", control: false, meta: true, alt: false }), true);
    assert.equal(isZoomShortcutInput({ type: "keyDown", key: "0", code: "Digit0", control: false, meta: true, alt: false }), true);
    assert.equal(isZoomShortcutInput({ type: "keyDown", key: "+", code: "NumpadAdd", control: true, meta: false, alt: false }), true);
    assert.equal(isZoomShortcutInput({ type: "keyDown", key: "-", code: "NumpadSubtract", control: true, meta: false, alt: false }), true);

    // Must not block typing normal characters, keyUp, or AltGr combinations
    assert.equal(isZoomShortcutInput({ type: "keyDown", key: "-", code: "Minus", control: false, meta: false, alt: false }), false);
    assert.equal(isZoomShortcutInput({ type: "keyUp", key: "-", code: "Minus", control: true, meta: false, alt: false }), false);
    assert.equal(isZoomShortcutInput({ type: "keyDown", key: "=", code: "Equal", control: true, meta: false, alt: true }), false);
    assert.equal(isZoomShortcutInput({ type: "keyDown", key: "k", code: "KeyK", control: true, meta: false, alt: false }), false);
  });

  it("resets zoom on attach/load and prevents keyboard + wheel zoom events", () => {
    const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
    let zoomFactorCalls = 0;
    let zoomLevelCalls = 0;
    const visualLimits: Array<[number, number]> = [];

    const fakeWc = {
      setZoomFactor(factor: number) {
        assert.equal(factor, 1);
        zoomFactorCalls += 1;
      },
      setZoomLevel(level: number) {
        assert.equal(level, 0);
        zoomLevelCalls += 1;
      },
      setVisualZoomLevelLimits(min: number, max: number) {
        visualLimits.push([min, max]);
        return Promise.resolve();
      },
      on(event: string, listener: (...args: unknown[]) => void) {
        const list = handlers.get(event) ?? [];
        list.push(listener);
        handlers.set(event, list);
      },
    };

    lockWindowZoom(fakeWc as Parameters<typeof lockWindowZoom>[0]);
    assert.equal(zoomFactorCalls, 1);
    assert.equal(zoomLevelCalls, 1);
    assert.deepEqual(visualLimits, [[1, 1]]);

    // Re-resets on dom-ready & did-finish-load (heals persisted zoom prefs)
    handlers.get("dom-ready")?.forEach((fn) => fn());
    handlers.get("did-finish-load")?.forEach((fn) => fn());
    assert.equal(zoomFactorCalls, 3);
    assert.equal(zoomLevelCalls, 3);

    // Blocks Ctrl+- and leaves normal Ctrl+K untouched
    let preventedMinus = false;
    handlers.get("before-input-event")?.forEach((fn) =>
      fn(
        { preventDefault: () => { preventedMinus = true; } },
        { type: "keyDown", key: "-", code: "Minus", control: true, meta: false, alt: false },
      ),
    );
    assert.equal(preventedMinus, true);

    let preventedK = false;
    handlers.get("before-input-event")?.forEach((fn) =>
      fn(
        { preventDefault: () => { preventedK = true; } },
        { type: "keyDown", key: "k", code: "KeyK", control: true, meta: false, alt: false },
      ),
    );
    assert.equal(preventedK, false);

    // Blocks Ctrl+wheel / pinch zoom-changed and resets zoom
    let preventedWheel = false;
    handlers.get("zoom-changed")?.forEach((fn) =>
      fn({ preventDefault: () => { preventedWheel = true; } }, "in"),
    );
    assert.equal(preventedWheel, true);
    assert.equal(zoomFactorCalls, 4);
  });

  it("removes resetZoom/zoomIn/zoomOut menu roles and locks mainWindow zoom in main process", () => {
    const mainDir = path.resolve(import.meta.dirname, "..", "..", "src", "main");
    const sources = [
      fs.readFileSync(path.join(mainDir, "main.ts"), "utf8"),
      fs.readFileSync(path.join(mainDir, "cordis", "window-service.ts"), "utf8"),
      fs.readFileSync(path.join(mainDir, "cordis", "tray-menu-plugin.ts"), "utf8"),
    ].join("\n");
    assert.ok(sources.includes("lockWindowZoom(win.webContents)"));
    assert.equal(sources.includes('role: "zoomIn"'), false);
    assert.equal(sources.includes('role: "zoomOut"'), false);
    assert.equal(sources.includes('role: "resetZoom"'), false);
  });

  it("persists allowDevTools in SettingsStore and wires tray/menu DevTools launch in main process", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-devtools-setting-"));
    try {
      const file = path.join(tmpDir, "settings.json");
      const store = new SettingsStore(file, { controlUrl: "", allowDevTools: false });
      assert.equal(store.get().allowDevTools, false);

      const enabled = store.update({ allowDevTools: true });
      assert.equal(enabled.allowDevTools, true);

      const reloaded = new SettingsStore(file, { controlUrl: "", allowDevTools: false });
      assert.equal(reloaded.get().allowDevTools, true);

      const disabled = reloaded.update({ allowDevTools: false });
      assert.equal(disabled.allowDevTools, false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    const mainDir = path.resolve(import.meta.dirname, "..", "..", "src", "main");
    const sources = [
      fs.readFileSync(path.join(mainDir, "cordis", "window-service.ts"), "utf8"),
      fs.readFileSync(path.join(mainDir, "cordis", "tray-menu-plugin.ts"), "utf8"),
    ].join("\n");
    assert.ok(sources.includes("openMainWindowDevTools"));
    assert.ok(sources.includes('tr("打开浏览器调试工具", "Open DevTools")'));
    assert.ok(sources.includes("Boolean(settings.get().allowDevTools)"));
  });
});
