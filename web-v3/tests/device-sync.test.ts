import { describe, expect, it } from "vitest"

import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { deviceInfoCache } from "@/lib/workbench/device-info"
import {
  classifyDeviceUpsertTransition,
  reconcileDeviceColorPreferences,
  resolveEmbedDeviceName,
  resolveTrustedDeviceLabel,
  stripLocalHostnameSuffix,
} from "@/lib/workbench/device-sync"

describe("device-sync helpers", () => {
  it("classifies encrypted offline->online reconnect, unpaired encryption downgrade purge, and local rename", () => {
    const wentOffline = classifyDeviceUpsertTransition(
      { presence: "online", mode_hint: "encrypted", name: "Mac", color: "blue" },
      { presence: "offline", mode_hint: "encrypted", name: "Mac", color: "blue" },
      { isLocal: false, hasTrust: true, isActivatedEncrypted: true }
    )
    expect(wentOffline.wentOffline).toBe(true)
    expect(wentOffline.shouldAutoReconnectEncrypted).toBe(false)

    const cameOnlineEncrypted = classifyDeviceUpsertTransition(
      { presence: "offline", mode_hint: "encrypted", name: "Mac", color: "blue" },
      { presence: "online", mode_hint: "encrypted", name: "Studio Mac", color: "blue" },
      { isLocal: false, hasTrust: true, isActivatedEncrypted: true }
    )
    expect(cameOnlineEncrypted.cameOnline).toBe(true)
    expect(cameOnlineEncrypted.shouldAutoReconnectEncrypted).toBe(true)
    expect(cameOnlineEncrypted.appearanceChanged).toBe(true)

    const switchedEncryptedUnpaired = classifyDeviceUpsertTransition(
      { presence: "online", mode_hint: "normal", name: "Linux", color: null },
      { presence: "online", mode_hint: "encrypted", name: "Linux", color: null },
      { isLocal: false, hasTrust: false, isActivatedEncrypted: false }
    )
    expect(switchedEncryptedUnpaired.switchedToEncryptedUnpaired).toBe(true)

    const switchedNormal = classifyDeviceUpsertTransition(
      { presence: "online", mode_hint: "encrypted", name: "Linux", color: null },
      { presence: "online", mode_hint: "normal", name: "Linux", color: null },
      { isLocal: false, hasTrust: true, isActivatedEncrypted: true }
    )
    expect(switchedNormal.switchedToNormal).toBe(true)

    const localRenamed = classifyDeviceUpsertTransition(
      { presence: "online", mode_hint: "encrypted", name: "Old Mac", color: "blue" },
      { presence: "online", mode_hint: "encrypted", name: "New Mac", color: "blue" },
      { isLocal: true, hasTrust: false, isActivatedEncrypted: false }
    )
    expect(localRenamed.wentOffline).toBe(false)
    expect(localRenamed.appearanceChanged).toBe(true)
  })

  it("prefers live device name over frozen device_name_hint in trusted devices list", () => {
    expect(
      resolveTrustedDeviceLabel(
        { device_id: "dev-1", device_name_hint: "Old Name" },
        [{ id: "dev-1", name: "Renamed Mac" }]
      )
    ).toBe("Renamed Mac")

    expect(
      resolveTrustedDeviceLabel(
        { device_id: "dev-1", device_name_hint: "Hint Name" },
        [{ id: "dev-2", name: "Other Mac" }]
      )
    ).toBe("Hint Name")

    expect(resolveTrustedDeviceLabel({ device_id: "dev-1" }, [])).toBe("dev-1")
  })

  it("resolves mobile-embed device name without prioritizing .local hostname over device.name", () => {
    expect(stripLocalHostnameSuffix("Alice-MBP.local")).toBe("Alice-MBP")
    expect(
      resolveEmbedDeviceName({
        settingsName: null,
        deviceName: "Studio Mac",
        statusName: "Fallback",
        hostname: "Alice-MBP.local",
        deviceId: "dev-1",
      })
    ).toBe("Studio Mac")
    expect(
      resolveEmbedDeviceName({
        settingsName: "Explicit Settings Name",
        deviceName: "Studio Mac",
        statusName: "Status Name",
        hostname: "Alice-MBP.local",
        deviceId: "dev-1",
      })
    ).toBe("Explicit Settings Name")
    expect(
      resolveEmbedDeviceName({
        settingsName: null,
        deviceName: null,
        statusName: null,
        hostname: "Alice-MBP.local",
        deviceId: "dev-1",
      })
    ).toBe("Alice-MBP")
  })

  it("reconciles server device color changes and clears stale local colors on null", () => {
    expect(
      reconcileDeviceColorPreferences(
        { "dev-1": "blue", "dev-2": "emerald" },
        [
          { id: "dev-1", color: null },
          { id: "dev-2", color: "amber" },
          { id: "dev-3", color: undefined },
        ]
      )
    ).toEqual({ "dev-2": "amber" })

    expect(
      reconcileDeviceColorPreferences({ "dev-1": "blue" }, [{ id: "dev-1", color: "blue" }])
    ).toBeNull()
  })

  it("patches DeviceInfo from Device/watch without wiping runtimes or scratch dirs and tracks paired client bumps", async () => {
    const fakeManager = {
      getDeviceStatus: async () => ({
        device_id: "dev-1",
        device_name: "Initial Mac",
        platform: "macos",
        hostname: "initial.local",
        cwd: "/Users/alice",
        arch: "arm64",
        node_version: "v22.0.0",
        connector_version: "3.0.0",
        uptime_seconds: 10,
        mode: "encrypted",
        allow_mcp: false,
        scratch_root: "/Users/alice/.aa/scratch",
        agent_scratch_dirs: { claude: ["/tmp/claude"] },
        runtimes: [{ id: "claude", name: "Claude Code" }],
      }),
      getDeviceSettings: async () => ({
        mode: "encrypted",
        allow_mcp: false,
        require_pairing_confirm: true,
        max_rpc_file_bytes: 10_000_000,
        device_name: "Initial Mac",
        device_color: "blue",
        idle_sleep_seconds: 1800,
        sort_mode: "recent",
        default_cwd: "/Users/alice",
      }),
    } as unknown as DeviceTunnelManager

    await deviceInfoCache.load(
      fakeManager,
      { id: "dev-1", mode_hint: "encrypted", presence: "online" },
      true
    )

    deviceInfoCache.patchFromDeviceInfo(
      fakeManager,
      "dev-1",
      {
        device_id: "dev-1",
        device_name: "Live Watch Mac",
        device_color: null,
        platform: "macos",
        arch: "arm64",
        hostname: "initial.local",
        os_release: "24.0.0",
        node_version: "v22.0.0",
        uptime_seconds: 99,
        max_rpc_file_bytes: 10_000_000,
        connector_version: "3.0.1",
        mode: "encrypted",
        allow_mcp: true,
        allow_local_mcp: true,
        allow_cloud_mcp: false,
        scratch_root: "/Users/alice/.aa/scratch",
        settings: {
          idle_sleep_seconds: 3600,
          sort_mode: "manual",
          default_cwd: "/Users/alice/code",
          device_name: "Live Watch Mac",
          device_color: null,
        },
      },
      "encrypted"
    )

    const after = deviceInfoCache.get(fakeManager, "dev-1")
    expect(after.status?.device_name).toBe("Live Watch Mac")
    expect(after.status?.runtimes).toEqual([{ id: "claude", name: "Claude Code" }])
    expect(after.status?.agent_scratch_dirs).toEqual({ claude: ["/tmp/claude"] })
    expect(after.settings?.sort_mode).toBe("manual")
    expect(after.settings?.device_color).toBeNull()
    expect(after.settings?.allow_mcp).toBe(true)
    expect(after.settings?.allow_local_mcp).toBe(true)
    expect(after.settings?.allow_cloud_mcp).toBe(false)

    deviceInfoCache.patchAppearance(fakeManager, "dev-1", { name: "Cloud Renamed", color: "rose" })
    const afterAppearance = deviceInfoCache.get(fakeManager, "dev-1")
    expect(afterAppearance.status?.device_name).toBe("Cloud Renamed")
    expect(afterAppearance.settings?.device_name).toBe("Cloud Renamed")
    expect(afterAppearance.settings?.device_color).toBe("rose")

    const beforePaired = deviceInfoCache.getPairedClientsRevision(fakeManager, "dev-1")
    deviceInfoCache.bumpPairedClients(fakeManager, "dev-1")
    expect(deviceInfoCache.getPairedClientsRevision(fakeManager, "dev-1")).toBe(beforePaired + 1)

    deviceInfoCache.syncAgentInfos(fakeManager, "dev-1", [
      {
        agent_id: "codex",
        name: "Codex",
        kind: "builtin",
        protocol: "acp",
        enabled: true,
        installed: true,
        customized: false,
        status: "running",
        sleeping: false,
        restart_required: false,
        last_error: null,
        protocol_version: 2,
        started_at: null,
        provider_id: null,
        session_count: 1,
        program: "codex",
        missing: null,
        website: null,
        version: "1.0.0",
        install_methods: [],
        login: null,
        can_sign_out: false,
        cc_switch_supported: false,
        usage_supported: true,
        scratch_dirs: ["/tmp/codex"],
        default_scratch_dirs: [],
        agy_app_data_dir: null,
      },
    ])
    const afterAgents = deviceInfoCache.get(fakeManager, "dev-1")
    expect(afterAgents.status?.runtimes).toEqual([{ id: "codex", name: "Codex", usage: true }])
    expect(afterAgents.status?.agent_scratch_dirs?.codex).toEqual(["/tmp/codex"])

    // Clearing color to null on patchAppearance must clear settings.device_color to null cleanly.
    deviceInfoCache.patchAppearance(fakeManager, "dev-1", { color: null })
    expect(deviceInfoCache.get(fakeManager, "dev-1").settings?.device_color).toBeNull()
  })
})
