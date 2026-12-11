import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { SettingsStore } from "../src/main/settings-store.js"
import {
  applyWindowBackdrop,
  resolveWindowBackdrop,
  resolveWindowChromeColors,
  supportsNativeSidebarTranslucency,
  WINDOWS_TITLEBAR_OVERLAY_HEIGHT,
} from "../src/main/window-chrome.js"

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

test("supportsNativeSidebarTranslucency enables macOS and Windows 11 22H2+ only", () => {
  assert.equal(supportsNativeSidebarTranslucency("darwin", "24.3.0"), true)
  assert.equal(supportsNativeSidebarTranslucency("win32", "10.0.22621"), true)
  assert.equal(supportsNativeSidebarTranslucency("win32", "10.0.26100"), true)
  assert.equal(supportsNativeSidebarTranslucency("win32", "10.0.22000"), false)
  assert.equal(supportsNativeSidebarTranslucency("win32", "10.0.19045"), false)
  assert.equal(supportsNativeSidebarTranslucency("linux", "6.8.0"), false)
})

test("resolveWindowBackdrop activates under-window blur on macOS and Mica on Windows 11 with transparent backing", () => {
  const macOn = resolveWindowBackdrop({
    platform: "darwin",
    osRelease: "24.3.0",
    isDark: true,
    sidebarTranslucency: true,
  })
  assert.equal(macOn.supported, true)
  assert.equal(macOn.active, true)
  assert.equal(macOn.backgroundColor, "#00000000")
  assert.equal(macOn.macVibrancy, "under-window")
  assert.equal(macOn.macVisualEffectState, "followWindow")

  const macOff = resolveWindowBackdrop({
    platform: "darwin",
    osRelease: "24.3.0",
    isDark: false,
    sidebarTranslucency: false,
  })
  assert.equal(macOff.active, false)
  assert.equal(macOff.backgroundColor, "#ffffff")
  assert.equal(macOff.macVibrancy, null)

  const win11On = resolveWindowBackdrop({
    platform: "win32",
    osRelease: "10.0.22631",
    isDark: true,
    sidebarTranslucency: true,
  })
  assert.equal(win11On.supported, true)
  assert.equal(win11On.active, true)
  assert.equal(win11On.backgroundColor, "#00000000")
  assert.equal(win11On.winBackgroundMaterial, "mica")

  const win10On = resolveWindowBackdrop({
    platform: "win32",
    osRelease: "10.0.19045",
    isDark: true,
    sidebarTranslucency: true,
  })
  assert.equal(win10On.supported, false)
  assert.equal(win10On.active, false)
  assert.equal(win10On.backgroundColor, "#000000")
  assert.equal(win10On.winBackgroundMaterial, "none")
})

test("applyWindowBackdrop updates existing windows live for both macOS and Windows 11", () => {
  const macCalls: string[] = []
  applyWindowBackdrop(
    {
      setBackgroundColor: (c) => macCalls.push(`bg:${c}`),
      setVibrancy: (v) => macCalls.push(`vib:${String(v)}`),
    },
    "darwin",
    resolveWindowBackdrop({ platform: "darwin", osRelease: "24.3.0", isDark: true, sidebarTranslucency: true })
  )
  assert.deepEqual(macCalls, ["bg:#00000000", "vib:under-window"])

  const winCalls: string[] = []
  applyWindowBackdrop(
    {
      setBackgroundColor: (c) => winCalls.push(`bg:${c}`),
      setBackgroundMaterial: (m) => winCalls.push(`mat:${m}`),
      setTitleBarOverlay: (o) => winCalls.push(`tbo:${o.color}:${o.symbolColor}`),
    },
    "win32",
    resolveWindowBackdrop({ platform: "win32", osRelease: "10.0.26100", isDark: false, sidebarTranslucency: true })
  )
  assert.deepEqual(winCalls, ["bg:#00000000", "mat:mica", "tbo:#ffffff00:#09090b"])
})

test("SettingsStore defaults sidebarTranslucency to true / 20 and validates 10 | 20 | 30", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-settings-translucent-"))
  try {
    const file = path.join(tmpDir, "desktop-settings.json")
    const store = new SettingsStore(file, {
      controlUrl: "https://v3.agents-anywhere.com",
      sidebarTranslucency: true,
      sidebarTranslucencyLevel: 20,
    })
    assert.equal(store.get().sidebarTranslucency, true)
    assert.equal(store.get().sidebarTranslucencyLevel, 20)

    store.update({
      sidebarTranslucency: false,
      sidebarTranslucencyLevel: 30,
      sidebarTranslucencySupported: true,
    })
    const disk = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>
    assert.equal(disk.sidebarTranslucency, false)
    assert.equal(disk.sidebarTranslucencyLevel, 30)
    assert.equal("sidebarTranslucencySupported" in disk, false)

    // Invalid level should be ignored cleanly.
    store.update({ sidebarTranslucencyLevel: 45 as unknown as 10 | 20 | 30 })
    assert.equal(store.get().sidebarTranslucencyLevel, 30)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
