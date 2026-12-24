import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

import type { DesktopStateSnapshot } from "@/lib/platform/desktop"
import type { DeviceRecord } from "@/lib/types/v3"
import {
  getDesktopSingleDevice,
  resolveDesktopLocalDeviceId,
} from "@/lib/workbench/desktop-single-device"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

function makeDevice(overrides: Partial<DeviceRecord> & { id: string; name: string }): DeviceRecord {
  return {
    presence: "online",
    mode_hint: "normal",
    platform: "macos",
    connector_version: "3.0.0-beta.4",
    created_at: "2026-12-11T00:00:00Z",
    last_seen_at: "2026-12-11T00:00:00Z",
    ...overrides,
  }
}

describe("Desktop single-device resolution", () => {
  const mac = makeDevice({ id: "dev-mac", name: "MacBook Pro", is_local: true })
  const win = makeDevice({ id: "dev-win", name: "HUAWEI-MateBook-Pro", platform: "windows" })

  it("returns the lone device only on Desktop once devices have finished loading", () => {
    expect(getDesktopSingleDevice({ desktopMode: true, devicesLoaded: true, devices: [mac] })).toBe(mac)
    expect(getDesktopSingleDevice({ desktopMode: true, devicesLoaded: false, devices: [mac] })).toBeNull()
    expect(getDesktopSingleDevice({ desktopMode: true, devicesLoaded: true, devices: [] })).toBeNull()
    expect(getDesktopSingleDevice({ desktopMode: true, devicesLoaded: true, devices: [mac, win] })).toBeNull()
    expect(getDesktopSingleDevice({ desktopMode: false, devicesLoaded: true, devices: [mac] })).toBeNull()
  })

  it("resolves the Desktop local device ID preferentially over remote cloud devices", () => {
    const stateWithStatus = {
      status: { device_id: "dev-mac" },
    } as unknown as DesktopStateSnapshot
    expect(
      resolveDesktopLocalDeviceId({
        desktopState: stateWithStatus,
        devices: [win, mac],
        isLocalDevice: (id) => id === "dev-mac",
      })
    ).toBe("dev-mac")

    const stateWithLocalConn = {
      localConnection: { deviceId: "dev-local-conn" },
    } as unknown as DesktopStateSnapshot
    expect(
      resolveDesktopLocalDeviceId({
        desktopState: stateWithLocalConn,
        devices: [win],
      })
    ).toBe("dev-local-conn")

    expect(
      resolveDesktopLocalDeviceId({
        desktopState: null,
        devices: [win, mac],
        isLocalDevice: (id) => id === "dev-mac",
      })
    ).toBe("dev-mac")

    expect(
      resolveDesktopLocalDeviceId({
        desktopState: null,
        devices: [win],
      })
    ).toBe("dev-win")

    expect(
      resolveDesktopLocalDeviceId({
        desktopState: null,
        devices: [],
      })
    ).toBeNull()
  })
})

describe("Desktop single-device & bottom-left footer wiring", () => {
  const sidebarSrc = readFileSync(path.join(root, "components/workbench/workbench-sidebar.tsx"), "utf8")
  const footerSrc = readFileSync(path.join(root, "components/workbench/sidebar/sidebar-footer.tsx"), "utf8")
  const shellSrc = readFileSync(path.join(root, "components/workbench/workbench-shell.tsx"), "utf8")
  const newConvSrc = readFileSync(path.join(root, "components/workbench/new-conversation.tsx"), "utf8")

  it("always renders the sidebar Devices section even with a single Desktop device, while keeping footer Open device settings single-line and second-to-last", () => {
    expect(sidebarSrc).toContain("{renderDevicesSection(false)}")
    expect(sidebarSrc).not.toContain("{!isDesktopSingleDevice &&")
    expect(footerSrc).toContain('data-sidebar-device-settings=""')
    expect(footerSrc).toContain('t("shell.openDeviceSettings")')
    expect(footerSrc).not.toContain('t("shell.openDeviceSettingsHint")')

    // In the offline Desktop footer menu (`if (!activeAccount)`), "Open device settings" is second-to-last
    // (between Settings and Sign in); in the signed-in footer return below it, it appears AFTER OpenWebApp
    // and BEFORE Add account / Sign out.
    const offlineStart = footerSrc.indexOf("if (!activeAccount)")
    const signedInStart = footerSrc.indexOf('<SidebarFooter className="p-2">')
    expect(offlineStart).toBeGreaterThan(-1)
    expect(signedInStart).toBeGreaterThan(offlineStart)

    const offlineFooter = footerSrc.slice(offlineStart, signedInStart)
    const offSettingsIdx = offlineFooter.indexOf('t("shell.navSettings")')
    const offDevSettingsIdx = offlineFooter.indexOf('t("shell.openDeviceSettings")')
    const offSignInIdx = offlineFooter.indexOf('data-sidebar-signin=""')
    expect(offSettingsIdx).toBeGreaterThan(-1)
    expect(offDevSettingsIdx).toBeGreaterThan(offSettingsIdx)
    expect(offSignInIdx).toBeGreaterThan(offDevSettingsIdx)

    const signedInFooter = footerSrc.slice(signedInStart)
    const openWebIdx = signedInFooter.indexOf('t("shell.openWebApp")')
    const devSettingsIdx = signedInFooter.indexOf('t("shell.openDeviceSettings")')
    const addAccountIdx = signedInFooter.indexOf('t("shell.addAccount")')
    expect(openWebIdx).toBeGreaterThan(-1)
    expect(devSettingsIdx).toBeGreaterThan(openWebIdx)
    expect(addAccountIdx).toBeGreaterThan(devSettingsIdx)
  })

  it("renders a bottom-left This Device Settings shortcut with ArrowUpRightIcon inside SettingsDialog on Desktop", () => {
    const settingsSrc = readFileSync(path.join(root, "components/workbench/settings-dialog.tsx"), "utf8")
    const splitSrc = readFileSync(path.join(root, "components/workbench/split-dialog.tsx"), "utf8")
    expect(splitSrc).toContain("navFooter?: React.ReactNode")
    expect(splitSrc).toContain('data-slot="split-dialog-nav-footer"')
    expect(settingsSrc).toContain('data-settings-device-shortcut=""')
    expect(settingsSrc).toContain("<ArrowUpRightIcon")
    expect(settingsSrc).toContain('t("settings.openThisDeviceSettings")')
    expect(settingsSrc).toContain('buildDeviceSettingsDeepLink(localDeviceId, "general")')
  })

  it("elevates the single device into the New Conversation top-left header above the drag strip and hides the inline device selector", () => {
    expect(shellSrc).toContain('data-slot="new-conv-single-device"')
    expect(shellSrc).toContain("FloatingTopLeftControls")
    const dragIdx = shellSrc.indexOf("desktop-top-drag-strip")
    const topLeftIdx = shellSrc.indexOf("<FloatingTopLeftControls")
    expect(dragIdx).toBeGreaterThan(-1)
    expect(topLeftIdx).toBeGreaterThan(dragIdx)

    expect(newConvSrc).toContain("{!isDesktopSingleDevice && (")
    expect(newConvSrc).toContain('t("newConv.subtitleSingleDevice")')
  })

  it("uses a steeper slash icon in the composer command menu and exposes allowDevTools in Developer Options", () => {
    const composerSrc = readFileSync(path.join(root, "components/conversation/composer.tsx"), "utf8")
    expect(composerSrc).not.toContain("<SlashIcon")
    expect(composerSrc).toContain("<CommandSlashIcon />")
    expect(composerSrc).toContain('d="M15 4 9 20"')

    const devSettingsSrc = readFileSync(path.join(root, "components/workbench/settings-developer.tsx"), "utf8")
    expect(devSettingsSrc).toContain('data-developer-allow-devtools=""')
    expect(devSettingsSrc).toContain("allowDevTools")
    expect(devSettingsSrc).toContain('t("settings.developer.allowDevTools")')
  })
})
