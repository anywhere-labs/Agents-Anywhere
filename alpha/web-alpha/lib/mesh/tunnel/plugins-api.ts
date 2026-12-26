// Dynamic agent icon, declarative action, and Owner-only plugin management RPCs (`aa.v3.Agents`).

import {
  AgentsClient,
  type ExitSafeModeResponse,
  type GetAgentIconsResponse,
  type ListPluginsResponse,
  type PluginActionResult,
  type PluginMutationResponse,
  type UninstallPluginResponse,
} from "@/lib/generated/agents"
import type { TunnelDeviceRef, TunnelRpcHost } from "@/lib/mesh/tunnel/types"

export function getAgentIcons(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  agentIds: readonly string[]
): Promise<GetAgentIconsResponse> {
  return host.withRefresh(device, (mesh) =>
    new AgentsClient(mesh, device.id).get_agent_icons([...agentIds], { timeoutMs: 15_000 })
  )
}

export function invokeAgentAction(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  agentId: string,
  actionId: string,
  input?: Record<string, unknown>
): Promise<PluginActionResult> {
  return host.withRefresh(
    device,
    (mesh) =>
      new AgentsClient(mesh, device.id).invoke_agent_action(agentId, actionId, input, {
        timeoutMs: 60_000,
      }),
    { retryAfterDispatch: "never" }
  )
}

export function listPlugins(
  host: TunnelRpcHost,
  device: TunnelDeviceRef
): Promise<ListPluginsResponse> {
  return host.withRefresh(device, (mesh) =>
    new AgentsClient(mesh, device.id).list_plugins({ timeoutMs: 15_000 })
  )
}

export interface InstallPluginInput {
  source_path?: string
  archive_base64?: string
  filename?: string
  overwrite?: boolean
}

export function installPlugin(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  input: InstallPluginInput
): Promise<PluginMutationResponse> {
  return host.withRefresh(
    device,
    (mesh) =>
      new AgentsClient(mesh, device.id).install_plugin(
        input.source_path,
        input.archive_base64,
        input.filename,
        input.overwrite,
        { timeoutMs: 60_000 }
      ),
    { retryAfterDispatch: "never" }
  )
}

export function uninstallPlugin(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  pluginId: string
): Promise<UninstallPluginResponse> {
  return host.withRefresh(
    device,
    (mesh) => new AgentsClient(mesh, device.id).uninstall_plugin(pluginId, { timeoutMs: 30_000 }),
    { retryAfterDispatch: "never" }
  )
}

export function enablePlugin(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  pluginId: string
): Promise<PluginMutationResponse> {
  return host.withRefresh(device, (mesh) =>
    new AgentsClient(mesh, device.id).enable_plugin(pluginId, { timeoutMs: 30_000 })
  )
}

export function disablePlugin(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  pluginId: string
): Promise<PluginMutationResponse> {
  return host.withRefresh(device, (mesh) =>
    new AgentsClient(mesh, device.id).disable_plugin(pluginId, { timeoutMs: 30_000 })
  )
}

export function reloadPlugin(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  pluginId: string
): Promise<PluginMutationResponse> {
  return host.withRefresh(device, (mesh) =>
    new AgentsClient(mesh, device.id).reload_plugin(pluginId, { timeoutMs: 30_000 })
  )
}

export function exitSafeMode(
  host: TunnelRpcHost,
  device: TunnelDeviceRef
): Promise<ExitSafeModeResponse> {
  return host.withRefresh(device, (mesh) =>
    new AgentsClient(mesh, device.id).exit_safe_mode({ timeoutMs: 30_000 })
  )
}
