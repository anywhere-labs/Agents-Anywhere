// @vitest-environment happy-dom

/**
 * Unit & DOM regression suite for Desktop single-device resolution, SplitDialog navFooter,
 * and Settings › Developer Options allowDevTools toggle.
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { Settings2Icon, TerminalIcon } from "lucide-react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { setLocale } from "@/components/i18n-provider"
import { SettingsDeveloperSection } from "@/components/workbench/settings-developer"
import { SplitDialog } from "@/components/workbench/split-dialog"
import type { DesktopStateSnapshot } from "@/lib/platform/desktop"
import { WorkbenchContext, type WorkbenchContextValue } from "@/lib/state/workbench-context"
import type { DeviceRecord } from "@/lib/types/v3"
import {
  getDesktopSingleDevice,
  resolveDesktopLocalDeviceId,
} from "@/lib/workbench/desktop-single-device"

afterEach(() => {
  cleanup()
  delete (window as unknown as { aaDesktop?: unknown }).aaDesktop
})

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

describe("SplitDialog navFooter & Developer Options allowDevTools (DOM)", () => {
  it("renders navFooter inside [data-slot=split-dialog-nav-footer] and switches sections cleanly", () => {
    setLocale("en")
    const onSection = vi.fn()
    const onShortcut = vi.fn()

    render(
      <SplitDialog
        open
        onOpenChange={() => undefined}
        title="Settings"
        description="Application settings"
        sections={[
          { id: "general", label: "General", Icon: Settings2Icon },
          { id: "developer", label: "Developer", Icon: TerminalIcon },
        ]}
        section="general"
        onSection={onSection}
        navFooter={
          <button type="button" data-settings-device-shortcut="" onClick={onShortcut}>
            This Device Settings
          </button>
        }
      >
        <div>General Body</div>
      </SplitDialog>
    )

    const footerSlot = document.querySelector('[data-slot="split-dialog-nav-footer"]')
    expect(footerSlot).toBeTruthy()
    const shortcutBtn = screen.getByRole("button", { name: "This Device Settings" })
    expect(footerSlot?.contains(shortcutBtn)).toBe(true)
    fireEvent.click(shortcutBtn)
    expect(onShortcut).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole("button", { name: "Developer" }))
    expect(onSection).toHaveBeenCalledWith("developer")
  })

  it("loads and persists allowDevTools via Desktop bridge in SettingsDeveloperSection", async () => {
    setLocale("en")
    const getSettings = vi.fn(async () => ({ controlUrl: "", allowDevTools: false }))
    const updateSettings = vi.fn(async (patch: { allowDevTools?: boolean }) => ({
      controlUrl: "",
      allowDevTools: Boolean(patch.allowDevTools),
    }))

    ;(window as unknown as { aaDesktop?: unknown }).aaDesktop = {
      platform: "darwin",
      settings: {
        get: getSettings,
        update: updateSettings,
      },
      connector: {
        start: vi.fn(),
        restart: vi.fn(),
        reconnect: vi.fn(),
      },
      shell: {
        openPath: vi.fn(),
      },
    }

    const wbValue = {
      activeAccount: null,
      desktopState: null,
      devices: [],
      tunnelManager: null,
      meshConnected: false,
      meshReconnecting: false,
      meshError: null,
      retryMesh: vi.fn(),
      preferences: {
        orchesEnabled: true,
        orchesAssistantEnabled: false,
        assistantPrimary: false,
        assistantExperimental: { jsExecution: false, controlledMode: false },
      },
      refreshDesktopState: vi.fn(async () => undefined),
      refreshDevices: vi.fn(async () => undefined),
      setOrchesAssistantEnabled: vi.fn(async () => undefined),
      setAssistantPrimary: vi.fn(async () => undefined),
      updatePreferences: vi.fn(async () => ({})),
    } as unknown as WorkbenchContextValue

    render(
      <WorkbenchContext.Provider value={wbValue}>
        <SettingsDeveloperSection />
      </WorkbenchContext.Provider>
    )

    await waitFor(() => expect(getSettings).toHaveBeenCalledTimes(1))
    const devToolsSwitch = await waitFor(() => {
      const el = document.querySelector("[data-developer-allow-devtools]") as HTMLElement | null
      if (!el || el.hasAttribute("data-disabled")) throw new Error("waiting for enabled switch")
      return el
    })
    fireEvent.click(devToolsSwitch)

    await waitFor(() => {
      expect(updateSettings).toHaveBeenCalledWith({ allowDevTools: true })
    })
  })
})
