// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { setLocale } from "@/components/i18n-provider"
import { AgentIcon } from "@/components/workbench/agent-icon"
import {
  AgentPluginFacetsPanel,
  filterPluginItemsForPlatform,
  resolvePluginLocalizedString,
} from "@/components/workbench/agent-plugin-facets-panel"
import { DevicePluginsSection } from "@/components/workbench/device-plugins-section"
import { DeviceSettingsDialog } from "@/components/workbench/device-settings-dialog"
import { createWebKernel, WebKernelInstanceProvider } from "@/lib/kernel"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import {
  buildNotificationIconCacheKey,
  resolveAgentMarkForNotification,
} from "@/lib/notifications/notification-icon"
import { createMockHostServices, MockHostPlugin } from "@/lib/plugins/mock-host-plugin"
import {
  agentIconStore,
  resolveAgentMark,
  validateClientAgentMark,
} from "@/lib/workbench/agent-icon-store"
import { agentLabel } from "@/lib/workbench/tree"

const SAMPLE_MARK = {
  viewBox: "0 0 24 24",
  shapes: [
    "M12 2L20 7V17L12 22L4 17V7Z",
    { d: "M12 9A3 3 0 1 0 12 15A3 3 0 1 0 12 9Z", opacity: 0.8 },
  ],
}

beforeEach(() => {
  setLocale("en")
  agentIconStore.resetForTests()
})

afterEach(() => {
  cleanup()
  agentIconStore.resetForTests()
})

describe("Wave P4-A: dynamic agent icon cache & geometry validation", () => {
  it("validates AgentMark geometry strictly and rejects malformed viewBox, oversized shapes/bytes, or unsafe path data", () => {
    expect(validateClientAgentMark(SAMPLE_MARK)).toEqual(SAMPLE_MARK)
    expect(validateClientAgentMark({ viewBox: "0 0 0 24", shapes: ["M0 0L1 1"] })).toBeNull()
    expect(validateClientAgentMark({ viewBox: "0 0 NaN 24", shapes: ["M0 0L1 1"] })).toBeNull()
    expect(validateClientAgentMark({ viewBox: "0 0 24", shapes: ["M0 0L1 1"] })).toBeNull()
    expect(
      validateClientAgentMark({
        viewBox: "0 0 24 24",
        shapes: Array.from({ length: 65 }, () => "M0 0L1 1"),
      })
    ).toBeNull()
    expect(
      validateClientAgentMark({
        viewBox: "0 0 24 24",
        shapes: ["M0 0; javascript:alert(1)"],
      })
    ).toBeNull()
    expect(
      validateClientAgentMark({
        viewBox: "0 0 24 24",
        shapes: ["M" + "1 ".repeat(5000)],
      })
    ).toBeNull()
  })

  it("batches & deduplicates get_agent_icons fetches, updates AgentIcon, notification-icon, and agentLabel", async () => {
    const fetchIcons = vi.fn(async (ids: readonly string[]) => {
      const out: Record<string, { icon_hash: string; mark: typeof SAMPLE_MARK }> = {}
      for (const id of ids) {
        if (id === "starter-echo") {
          out[id] = { icon_hash: "abc123def456", mark: SAMPLE_MARK }
        }
      }
      return out
    })

    // Register the same agent twice in the same tick -> single batched RPC call
    agentIconStore.registerAgents(
      "dev-1",
      [{ id: "starter-echo", name: "Starter Echo", iconHash: "abc123def456" }],
      fetchIcons
    )
    agentIconStore.registerAgents(
      "dev-1",
      [{ id: "starter-echo", name: "Starter Echo", iconHash: "abc123def456" }],
      fetchIcons
    )

    expect(agentLabel("starter-echo")).toBe("Starter Echo")

    await waitFor(() => {
      expect(fetchIcons).toHaveBeenCalledTimes(1)
      expect(fetchIcons).toHaveBeenCalledWith(["starter-echo"])
    })

    expect(resolveAgentMark("starter-echo")).toEqual(SAMPLE_MARK)
    expect(resolveAgentMarkForNotification("starter-echo")).toEqual(SAMPLE_MARK)

    const { container } = render(<AgentIcon agent="starter-echo" name="Starter Echo" />)
    const paths = container.querySelectorAll("svg path")
    expect(paths.length).toBe(2)
    expect(paths[0]?.getAttribute("d")).toBe("M12 2L20 7V17L12 22L4 17V7Z")
  })

  it("includes dynamic iconHash in notification icon cache keys and isolates same-ID private plugin icons across devices", () => {
    const markA = { viewBox: "0 0 24 24", shapes: ["M2 2H22V22H2Z"] }
    const markB = { viewBox: "0 0 24 24", shapes: ["M12 2L22 22H2Z"] }

    // P2-2: Before dynamic icon loads -> fallback cache key
    expect(
      buildNotificationIconCacheKey({ agent: "priv-agent", deviceId: "dev-a", deviceColor: "blue" })
    ).toBe("priv-agent|blue|fallback")

    // After dynamic icon loads -> cache key updates to hashA (invalidating stale initial PNG)
    agentIconStore.putMark("hash-v1", markA, "priv-agent", "dev-a")
    expect(
      buildNotificationIconCacheKey({ agent: "priv-agent", deviceId: "dev-a", deviceColor: "blue" })
    ).toBe("priv-agent|blue|hash-v1")

    // After hot-update on dev-a -> cache key updates to hash-v2
    agentIconStore.putMark("hash-v2", markB, "priv-agent", "dev-a")
    expect(
      buildNotificationIconCacheKey({ agent: "priv-agent", deviceId: "dev-a", deviceColor: "blue" })
    ).toBe("priv-agent|blue|hash-v2")

    // P2-4: Same agent ID on two devices with distinct versions renders isolated marks without cross-device bleed
    agentIconStore.putMark("hash-dev-a", markA, "shared-priv", "dev-a")
    agentIconStore.putMark("hash-dev-b", markB, "shared-priv", "dev-b")

    const viewA = render(<AgentIcon agent="shared-priv" iconHash="hash-dev-a" deviceId="dev-a" />)
    expect(viewA.container.querySelector("svg path")?.getAttribute("d")).toBe("M2 2H22V22H2Z")
    viewA.unmount()

    const viewB = render(<AgentIcon agent="shared-priv" iconHash="hash-dev-b" deviceId="dev-b" />)
    expect(viewB.container.querySelector("svg path")?.getAttribute("d")).toBe("M12 2L22 22H2Z")
  })
})

describe("Wave P4-A: declarative AgentPluginFacetsPanel", () => {
  it("resolves localized strings, filters by platform, handles write-only secrets, and invokes actions", async () => {
    expect(
      resolvePluginLocalizedString({ default: "Hello", i18n: { "zh-CN": "你好" } }, "zh-CN")
    ).toBe("你好")
    expect(
      resolvePluginLocalizedString({ default: "Hello", i18n: { "zh-CN": "你好" } }, "en")
    ).toBe("Hello")
    expect(
      filterPluginItemsForPlatform(
        [
          { id: "mac", platforms: ["macos"] },
          { id: "win", platforms: ["windows"] },
          { id: "all" },
        ],
        "macos"
      ).map((x) => x.id)
    ).toEqual(["mac", "all"])

    const onSaveSettings = vi.fn(async () => ({ restartRequired: false }))
    const onRefreshStatus = vi.fn(async () => undefined)
    const invokeAgentAction = vi.fn(async () => ({
      ok: true,
      message: { default: "Checked!" },
      status: {
        rows: [{ key: "state", label: "State", value: "Healthy", tone: "ok" as const }],
      },
    }))
    const fakeTunnel = { invokeAgentAction } as unknown as DeviceTunnelManager

    render(
      <AgentPluginFacetsPanel
        agentId="starter-echo"
        device={{ id: "dev-1", mode_hint: "normal", presence: "online" }}
        tunnelManager={fakeTunnel}
        online
        platform="macos"
        settingsSchema={[
          { key: "verbose_mode", type: "boolean", label: "Verbose Mode", defaultValue: false },
          { key: "api_secret", type: "secret", label: "API Token" },
          { key: "win_only", type: "boolean", label: "Windows Only", platforms: ["windows"] },
        ]}
        settingsValues={{ verbose_mode: false }}
        configuredSecretKeys={["api_secret"]}
        actions={[{ id: "ping_addon", label: "Run Health Check", destructive: false }]}
        addonStatus={{
          rows: [{ key: "state", label: "State", value: "Ready", tone: "ok" }],
        }}
        onSaveSettings={onSaveSettings}
        onRefreshStatus={onRefreshStatus}
      />
    )

    expect(screen.queryByText("Windows Only")).toBeNull()
    expect(screen.getByText("Configured")).toBeTruthy()
    expect(screen.getByText("Ready")).toBeTruthy()

    // Clear configured write-only secret sends `null`
    fireEvent.click(screen.getByRole("button", { name: "Clear" }))
    await waitFor(() => {
      expect(onSaveSettings).toHaveBeenCalledWith({ api_secret: null })
    })

    // Invoke non-destructive action
    fireEvent.click(screen.getByRole("button", { name: "Run Health Check" }))
    await waitFor(() => {
      expect(invokeAgentAction).toHaveBeenCalledWith(
        { id: "dev-1", mode_hint: "normal", presence: "online" },
        "starter-echo",
        "ping_addon"
      )
    })
  })
})

describe("Wave P4-A: Owner-only DevicePluginsSection & collaborator isolation", () => {
  it("renders Safe Mode recovery, enforces mandatory ConfirmDialog before third-party install, and hides uninstall for built-in plugins", async () => {
    const listPlugins = vi.fn(async () => ({
      plugins: [
        {
          id: "builtin-codex",
          name: "Codex",
          version: "1.0.0",
          source: "builtin" as const,
          enabled: true,
          status: "loaded" as const,
          error: null,
        },
        {
          id: "starter-agent",
          name: "Starter Echo Agent",
          version: "1.0.0",
          source: "user" as const,
          enabled: false,
          status: "disabled" as const,
          error: "Skipped in Safe Mode",
        },
      ],
      plugin_host: { state: "running", safe_mode: true, last_error: "crash threshold reached" },
    }))
    const exitSafeMode = vi.fn(async () => ({
      plugin_host: { state: "running", safe_mode: false, last_error: null },
    }))
    const installPlugin = vi.fn(async () => ({
      plugin: {
        id: "new-plugin",
        name: "New Plugin",
        version: "1.0.0",
        source: "user" as const,
        enabled: true,
        status: "loaded" as const,
        error: null,
      },
    }))
    const fakeTunnel = {
      listPlugins,
      exitSafeMode,
      installPlugin,
    } as unknown as DeviceTunnelManager

    render(
      <DevicePluginsSection
        tunnelManager={fakeTunnel}
        device={{ id: "dev-1", mode_hint: "normal", presence: "online" }}
        online
      />
    )

    await waitFor(() => {
      expect(screen.getByText("Safe Mode Active")).toBeTruthy()
      expect(screen.getByText("Starter Echo Agent")).toBeTruthy()
      expect(screen.getByText("Codex")).toBeTruthy()
    })

    // Built-in plugins have no uninstall button; user plugins do.
    expect(screen.queryByRole("button", { name: "Uninstall Codex" })).toBeNull()
    expect(screen.getByRole("button", { name: "Uninstall Starter Echo Agent" })).toBeTruthy()

    // Exit Safe Mode button calls exitSafeMode
    fireEvent.click(screen.getByRole("button", { name: "Exit Safe Mode & Reload" }))
    await waitFor(() => {
      expect(exitSafeMode).toHaveBeenCalledTimes(1)
    })

    // Installing via path opens mandatory confirmation dialog before invoking installPlugin
    fireEvent.click(screen.getByRole("button", { name: "Path on This Computer" }))
    const pathInput = screen.getByLabelText("Directory or .tgz path on this computer")
    fireEvent.change(pathInput, { target: { value: "/tmp/my-plugin" } })
    fireEvent.click(screen.getByRole("button", { name: "Install Plugin" }))

    expect(installPlugin).not.toHaveBeenCalled()
    expect(screen.getByText("Install this third-party plugin?")).toBeTruthy()
    const buttons = screen.getAllByRole("button", { name: "Install Plugin" })
    fireEvent.click(buttons[buttons.length - 1]!)
    await waitFor(() => {
      expect(installPlugin).toHaveBeenCalledWith(
        { id: "dev-1", mode_hint: "normal", presence: "online" },
        { source_path: "/tmp/my-plugin", overwrite: false }
      )
    })
  })

  it("hides the Plugins tab completely from shared collaborator devices in DeviceSettingsDialog", async () => {
    const mock = createMockHostServices({
      initialMirror: { accountId: "acc-1", userId: "usr-1" },
    })
    const kernel = createWebKernel({ mode: "web" })
    const mounted = await kernel.usePlugin(MockHostPlugin, { handle: mock })
    const fakeTunnel = {
      listPlugins: vi.fn(async () => ({
        plugins: [],
        plugin_host: { state: "running", safe_mode: false, last_error: null },
      })),
      getDeviceUpdateState: vi.fn(async () => null),
      getDeviceSettings: vi.fn(async () => null),
      listPairedClients: vi.fn(async () => []),
    } as unknown as DeviceTunnelManager

    try {
      const { rerender } = render(
        <WebKernelInstanceProvider kernel={kernel}>
          <DeviceSettingsDialog
            open
            inline
            onOpenChange={() => undefined}
            section={null}
            onSection={() => undefined}
            name="Owned Mac"
            tunnelManager={fakeTunnel}
            device={{ id: "dev-owned", mode_hint: "normal", presence: "online", ownership: "owned" }}
            encrypted={false}
            trust={null}
            fingerprint={null}
            settings={null}
            details={[]}
            onSettings={() => undefined}
            onPair={() => undefined}
            onUnpin={async () => undefined}
          />
        </WebKernelInstanceProvider>
      )

      expect(screen.getByRole("button", { name: "Plugins" })).toBeTruthy()

      rerender(
        <WebKernelInstanceProvider kernel={kernel}>
          <DeviceSettingsDialog
            open
            inline
            onOpenChange={() => undefined}
            section={null}
            onSection={() => undefined}
            name="Shared Mac"
            tunnelManager={fakeTunnel}
            device={{ id: "dev-shared", mode_hint: "normal", presence: "online", ownership: "shared" }}
            encrypted={false}
            trust={null}
            fingerprint={null}
            settings={null}
            details={[]}
            onSettings={() => undefined}
            onPair={() => undefined}
            onUnpin={async () => undefined}
          />
        </WebKernelInstanceProvider>
      )

      expect(screen.queryByRole("button", { name: "Plugins" })).toBeNull()
    } finally {
      await mounted.dispose()
      await kernel.dispose()
    }
  })
})
