import assert from "node:assert/strict"
import test from "node:test"
import { resolveWindowChromeColors, WINDOWS_TITLEBAR_OVERLAY_HEIGHT } from "../src/main/window-chrome.js"

test("resolveWindowChromeColors uses fully transparent theme-matched RGBA for Windows titleBarOverlay", () => {
  const dark = resolveWindowChromeColors(true)
  assert.equal(dark.isDark, true)
  assert.equal(dark.bg, "#000000")
  assert.equal(dark.symbolColor, "#fafafa")
  assert.deepEqual(dark.titleBarOverlay, {
    color: "#00000000",
    symbolColor: "#fafafa",
    height: WINDOWS_TITLEBAR_OVERLAY_HEIGHT,
  })

  const light = resolveWindowChromeColors(false)
  assert.equal(light.isDark, false)
  assert.equal(light.bg, "#ffffff")
  assert.equal(light.symbolColor, "#09090b")
  assert.deepEqual(light.titleBarOverlay, {
    color: "#ffffff00",
    symbolColor: "#09090b",
    height: WINDOWS_TITLEBAR_OVERLAY_HEIGHT,
  })
})
