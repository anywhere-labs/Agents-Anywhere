import { describe, expect, it } from "vitest"

import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { AgentEntry, DeviceStatus } from "@/lib/types/v3"
import { deviceInfoCache } from "@/lib/workbench/device-info"

const status = (runtimes: DeviceStatus["runtimes"]): DeviceStatus => ({
  device_id: "dev-1",
  device_name: "Mac",
  platform: "macos",
  hostname: "mac",
  cwd: "~",
  arch: "arm64",
  node_version: "",
  connector_version: "3.0.0",
  uptime_seconds: 0,
  mode: "normal",
  allow_mcp: false,
  runtimes,
})

const entry = (id: string, extra: Partial<AgentEntry> = {}): AgentEntry => ({
  id,
  name: id,
  builtin: true,
  enabled: true,
  command: id,
  args: [],
  env_keys: [],
  customized: false,
  running: 0,
  busy: 0,
  installed: true,
  ...extra,
})

async function loaded(runtimes: DeviceStatus["runtimes"]) {
  const manager = {
    getDeviceStatus: async () => status(runtimes),
    getDeviceSettings: async () => null,
  } as unknown as DeviceTunnelManager
  await deviceInfoCache.load(manager, { id: "dev-1", mode_hint: "normal", presence: "online" } as never)
  return manager
}

describe("the device's agents, as the conversation page reads them", () => {
  it("keeps which agents take side questions when the agent list is synced in", async () => {
    const manager = await loaded([{ id: "claude", name: "Claude Code", side_question: true }])
    deviceInfoCache.syncAgentEntries(manager, "dev-1", [
      entry("claude", { name: "Claude Code", side_question: true, usage: true }),
      entry("codex", { name: "Codex" }),
    ])
    expect(deviceInfoCache.get(manager, "dev-1").status?.runtimes).toEqual([
      { id: "claude", name: "Claude Code", usage: true, side_question: true },
      { id: "codex", name: "Codex" },
    ])
  })

  it("follows the capability when only it changes", async () => {
    const manager = await loaded([{ id: "claude", name: "Claude Code" }])
    deviceInfoCache.syncAgentEntries(manager, "dev-1", [entry("claude", { name: "Claude Code", side_question: true })])
    expect(deviceInfoCache.get(manager, "dev-1").status?.runtimes).toEqual([
      { id: "claude", name: "Claude Code", side_question: true },
    ])
    deviceInfoCache.syncAgentEntries(manager, "dev-1", [entry("claude", { name: "Claude Code" })])
    expect(deviceInfoCache.get(manager, "dev-1").status?.runtimes).toEqual([{ id: "claude", name: "Claude Code" }])
  })
})
