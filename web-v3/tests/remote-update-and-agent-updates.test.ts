import { describe, expect, it, vi } from "vitest"

import type { DeviceInfo } from "@/lib/generated/device"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { AgentUpdateInfo, DeviceRecord, DeviceRemoteUpdateState } from "@/lib/types/v3"
import { agentUpdatesStore } from "@/lib/workbench/agent-updates"
import { deviceInfoCache } from "@/lib/workbench/device-info"

const FAKE_DEVICE: Pick<DeviceRecord, "id" | "mode_hint" | "presence"> = {
  id: "dev-test-1",
  mode_hint: "normal",
  presence: "online",
}

describe("agentUpdatesStore and deviceInfoCache remoteUpdate + terminal_proxy", () => {
  it("tracks device-wide check, single check, and one-click update state transitions", async () => {
    const codexAvail: AgentUpdateInfo = {
      agent_id: "codex",
      supported: true,
      status: "update_available",
      current_version: "0.177.3",
      latest_version: "0.177.4",
      update_available: true,
      can_update: true,
      update_method: "brew",
      update_command: "brew upgrade --cask codex",
      checked_at: "2026-12-13T12:00:00Z",
      cached: false,
      error: null,
    }

    const fakeTunnel = {
      checkAgentUpdates: vi.fn().mockResolvedValue([codexAvail]),
      updateAgentPackage: vi.fn().mockResolvedValue({
        result: {
          agent_id: "codex",
          method: "brew",
          state: "succeeded",
          exit_code: 0,
          error: null,
          output: "upgraded",
          previous_version: "0.177.3",
          version: "0.177.4",
          restarted: true,
        },
        entry: null,
      }),
    } as unknown as DeviceTunnelManager

    agentUpdatesStore.clearDevice(FAKE_DEVICE.id)
    await agentUpdatesStore.checkDevice(fakeTunnel, FAKE_DEVICE)
    const snap1 = agentUpdatesStore.getSnapshot(FAKE_DEVICE.id)
    expect(snap1.checkedOnce).toBe(true)
    expect(snap1.updates.codex?.update_available).toBe(true)
    expect(snap1.updates.codex?.latest_version).toBe("0.177.4")

    const outcome = await agentUpdatesStore.runUpdate(fakeTunnel, FAKE_DEVICE, "codex")
    expect(outcome.result.state).toBe("succeeded")
    const snap2 = agentUpdatesStore.getSnapshot(FAKE_DEVICE.id)
    expect(snap2.updatingAgentIds.codex).toBeUndefined()
    expect(snap2.updates.codex?.status).toBe("up_to_date")
    expect(snap2.updates.codex?.update_available).toBe(false)
    expect(snap2.updates.codex?.current_version).toBe("0.177.4")
  })

  it("preserves terminal_proxy and tracks live remoteUpdate in deviceInfoCache", () => {
    const manager = {} as DeviceTunnelManager
    const info: DeviceInfo = {
      device_id: "dev-cache-1",
      device_name: "Studio Mac",
      device_color: "blue",
      platform: "macos",
      arch: "arm64",
      hostname: "studio.local",
      os_release: "24.0.0",
      node_version: "v22.15.0",
      uptime_seconds: 120,
      max_rpc_file_bytes: 10_485_760,
      connector_version: "3.0.0-beta.5",
      mode: "normal",
      allow_mcp: true,
      allow_local_mcp: true,
      allow_cloud_mcp: true,
      scratch_root: "/tmp/scratch",
      settings: {
        idle_sleep_seconds: 1800,
        sort_mode: "recent",
        default_cwd: "/tmp/work",
        device_name: "Studio Mac",
        device_color: "blue",
        terminal_proxy: { mode: "custom", url: "http://127.0.0.1:7890", no_proxy: "corp.local" },
      },
    }

    deviceInfoCache.patchFromDeviceInfo(manager, info.device_id, info, "normal")
    expect(deviceInfoCache.get(manager, info.device_id).settings?.terminal_proxy).toEqual({
      mode: "custom",
      url: "http://127.0.0.1:7890",
      no_proxy: "corp.local",
    })

    const updateState: DeviceRemoteUpdateState = {
      supported: true,
      can_auto_install: true,
      status: "downloading",
      current_version: "3.0.0-beta.5",
      latest_version: "3.0.0-beta.6",
      release_notes: "Fixes",
      release_date: "2026-12-13T00:00:00Z",
      progress_percent: 64,
      downloaded_bytes: 64_000_000,
      total_bytes: 100_000_000,
      bytes_per_second: 8_000_000,
      last_checked_at: "2026-12-13T12:00:00Z",
      error: null,
      error_detail: null,
    }
    deviceInfoCache.patchRemoteUpdate(manager, info.device_id, updateState)
    expect(deviceInfoCache.get(manager, info.device_id).remoteUpdate?.progress_percent).toBe(64)
  })
})
