// @vitest-environment happy-dom
import { useState, type ContextType } from "react"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { setLocale } from "@/components/i18n-provider"
import { Composer } from "@/components/conversation/composer"
import { TooltipProvider } from "@/components/ui/tooltip"
import { WorkbenchContext } from "@/lib/state/workbench-context"
import { cliBlock, installCli } from "@/lib/orches/access"
import { deviceRecordVisuallyEqual } from "@/lib/workbench/device-sync"
import { buildDeviceRouteTable, patchCliStatus } from "@/lib/kernel/services/route-table"
import type { DeviceRecord } from "@/lib/types/v3"

const online: DeviceRecord = {
  id: "mac", name: "Studio", presence: "online", platform: "macos", mode_hint: "normal",
  connector_version: "3", created_at: "", last_seen_at: "",
}
const manager = {
  installOrchesCli: vi.fn().mockResolvedValue({ ok: true, status: { cli_installed: true } }),
  installOrchesSkills: vi.fn().mockResolvedValue({ ok: true }),
}
const send = vi.fn(() => true)
function Harness({ device = online, assistant = false }: { device?: DeviceRecord; assistant?: boolean }) {
  const [installed, setInstalled] = useState<boolean>()
  const current = installed === undefined ? device : { ...device, orches_cli_installed: installed }
  const value = {
    devices: [current],
    tunnelManager: current.orches_cli_installed || assistant ? null : manager,
    setOrchesCliInstalled: (id: string, installed: boolean) =>
      id === device.id && setInstalled(installed),
  } as unknown as ContextType<typeof WorkbenchContext>
  return (
    <WorkbenchContext.Provider value={value}>
      <TooltipProvider>
        <Composer agent="codex" onConfig={vi.fn()} onSubmit={send} onStop={vi.fn()}
          mentionContext={{ deviceId: current.id, isOrchesAssistant: assistant }} />
      </TooltipProvider>
    </WorkbenchContext.Provider>
  )
}

function typeText(text: string) {
  const editor = screen.getByRole("textbox")
  editor.textContent = text
  window.getSelection()?.collapse(editor.firstChild, text.length)
  fireEvent.input(editor)
  return editor
}

beforeEach(() => { setLocale("zh-CN") })
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe("Orches device state", () => {
  it("distinguishes a missing legacy flag and subsequent watch updates", () => {
    const ready = { ...online, orches_cli_installed: true }
    expect(cliBlock(online)).toBe("install")
    expect(cliBlock(ready)).toBeUndefined()
    expect(deviceRecordVisuallyEqual(online, ready)).toBe(false)
    expect(deviceRecordVisuallyEqual(ready, { ...ready, orches_cli_installed: false })).toBe(false)
    const input = {
      localDevice: { ...online, is_local: true }, hasLocalStatus: true,
      cloudDevices: [], lanPeers: [], cloudRelayedPeersByHost: {},
    }
    const routes = buildDeviceRouteTable(input)
    const patch = patchCliStatus({ ...routes, cloudDevices: [] }, online.id, true)!
    expect(patch.routeTable.mac.device).toBe(patch.devices[0])
    const refresh = { ...input, previousRoutes: patch.routeTable }
    expect(buildDeviceRouteTable(refresh).devices[0].orches_cli_installed).toBe(true)
    expect(buildDeviceRouteTable({ ...refresh, cloudDevices: [online] }).devices[0].orches_cli_installed).toBeUndefined()
  })

  it("shares concurrent installs, never marks failed installs ready and reports partial success", async () => {
    manager.installOrchesCli.mockRejectedValueOnce(Error("unsupported"))
    const a = installCli(manager, online)
    expect(installCli(manager, online)).toBe(a)
    expect(await a).toEqual({ installed: false, error: "orches.cliInstallFailed" })
    expect(manager.installOrchesSkills).not.toHaveBeenCalled()
    manager.installOrchesSkills.mockRejectedValueOnce(Error("offline"))
    expect(await installCli(manager, online)).toEqual({ installed: true, error: "orches.skillInstallFailed" })
  })
})

describe("composer CLI gate", () => {
  it("installs from the @ button without editing the draft, then shows real candidates", async () => {
    render(<Harness />)
    const editor = typeText("draft")
    fireEvent.click(screen.getByRole("button", { name: "引用资源" }))
    expect(screen.queryByRole("listbox")).toBeNull()
    expect(editor.textContent).toBe("draft")
    expect(screen.getByRole("link", { name: "前往设置" }).getAttribute("href")).toBe("/orches?settings=orches")
    fireEvent.click(screen.getByRole("button", { name: "一键安装" }))
    await screen.findByRole("listbox")
    expect(screen.queryByText("安装 Orches CLI")).toBeNull()
    expect(manager.installOrchesCli).toHaveBeenCalledWith(online)
    expect(manager.installOrchesSkills).toHaveBeenCalledWith(online)
  })

  it("closes the picker immediately if the device loses its CLI", async () => {
    const view = render(<Harness device={{ ...online, orches_cli_installed: true }} />)
    typeText("@")
    expect(screen.getByRole("listbox")).toBeTruthy()
    view.rerender(<Harness device={{ ...online, orches_cli_installed: false }} />)
    expect(screen.queryByRole("listbox")).toBeNull()
    expect(screen.getByText("安装 Orches CLI")).toBeTruthy()
  })

  it("also gates the + menu", async () => {
    render(<Harness />)
    const add = screen.getByRole("button", { name: "添加" })
    fireEvent.keyDown(add, { key: "ArrowDown" })
    fireEvent.click(await screen.findByRole("menuitem", { name: "引用资源" }))
    expect(await screen.findByText("安装 Orches CLI")).toBeTruthy()
  })

  it.each([
    [{ ...online, ownership: "shared" as const }, "请让设备拥有者先安装 Orches CLI。"],
    [{ ...online, presence: "offline" as const }, "设备当前离线，上线后即可远程安装。"],
  ] as const)("explains locked devices and never offers installation on %s", async (device, reason) => {
    render(<Harness device={device} />)
    typeText("@")
    expect(screen.getByText(reason)).toBeTruthy()
    expect(screen.queryByRole("button", { name: "一键安装" })).toBeNull()
    expect((await installCli(manager, device)).installed).toBe(false)
    expect(manager.installOrchesCli).not.toHaveBeenCalled()
  })

  it("keeps email, Escape, space, IME confirmation and ordinary Enter usable", async () => {
    render(<Harness />)
    typeText("user@example.com")
    expect(screen.queryByText("安装 Orches CLI")).toBeNull()
    const editor = typeText("@")
    expect(screen.getByText("安装 Orches CLI")).toBeTruthy()
    fireEvent.keyDown(editor, { key: "Escape" })
    expect(screen.queryByText("安装 Orches CLI")).toBeNull()
    typeText("abc")
    typeText("abc @")
    expect(fireEvent.keyDown(editor, { key: " " })).toBe(true)
    expect(screen.queryByText("安装 Orches CLI")).toBeNull()
    typeText("abc ")
    typeText("@decorator")
    expect(screen.getByText("安装 Orches CLI")).toBeTruthy()
    fireEvent.keyDown(editor, { key: "Enter", keyCode: 229 })
    expect(send).not.toHaveBeenCalled()
    fireEvent.keyDown(editor, { key: "Enter" })
    await waitFor(() => expect(send).toHaveBeenCalledWith("@decorator", "auto"))
  })

  it("lets the built-in assistant reference resources without a device CLI", () => {
    render(<Harness assistant />)
    typeText("@")
    expect(screen.getByRole("listbox")).toBeTruthy()
    expect(screen.queryByText("安装 Orches CLI")).toBeNull()
  })
})
