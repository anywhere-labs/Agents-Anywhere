import assert from "node:assert/strict";
import test from "node:test";

import { windowMaterial, windowMaterialOptions } from "../src/main/window-material.js";

test("macOS uses native sidebar vibrancy with transparent backdrop", () => {
  assert.equal(windowMaterial("darwin", "25.0.0"), "transparent");
  const opts = windowMaterialOptions("#ffffff", "darwin", "25.0.0");
  assert.equal(opts.transparent, true);
  assert.equal(opts.backgroundColor, "#00000000");
  assert.equal(opts.vibrancy, "sidebar");
  assert.equal(opts.visualEffectState, "followWindow");
});

test("Windows 11 (build >= 22621) uses Mica while Windows 10 stays opaque", () => {
  assert.equal(windowMaterial("win32", "10.0.19045"), "opaque");
  assert.equal(windowMaterialOptions("#000000", "win32", "10.0.19045").backgroundMaterial, undefined);
  assert.equal(windowMaterialOptions("#000000", "win32", "10.0.19045").backgroundColor, "#000000");

  assert.equal(windowMaterial("win32", "10.0.22621"), "mica");
  const win11 = windowMaterialOptions("#000000", "win32", "10.0.22621");
  assert.equal(win11.backgroundMaterial, "mica");
  assert.equal(win11.backgroundColor, "#00000000");
  assert.equal(win11.transparent, undefined);
});

test("Linux keeps opaque canvas fallback matching active theme", () => {
  assert.equal(windowMaterial("linux", "6.8.0"), "opaque");
  const linux = windowMaterialOptions("#ffffff", "linux", "6.8.0");
  assert.equal(linux.backgroundColor, "#ffffff");
  assert.equal(linux.vibrancy, undefined);
  assert.equal(linux.backgroundMaterial, undefined);
});
