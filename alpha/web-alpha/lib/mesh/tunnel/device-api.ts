// Device, FS, Git, Transfers, Paired Clients, Terminals, Logs, and Previews RPC facade over `TunnelRpcHost`.

import type { RpcDuplex } from "meshcall/web"

import { inspectRpcError, isMethodNotFound } from "@/lib/errors/rpc-error"
import { AgentsClient } from "@/lib/generated/agents"
import {
  DeviceClient,
  type DeviceInfo,
  type DeviceWatchEvent,
  type ExportSessionContextResponse,
  type ExportToolCategories,
  type FsMkdirResponse,
  type FsWriteResponse,
  type LanRelayedPeerInfo,
  type OrchesCliInstallResponse,
  type OrchesSetupStatus,
  type OrchesSkillInstallResponse,
  type ProjectRecord,
  type SessionLayout,
  type SessionLayoutTab,
  type SessionLayoutTabPatch,
  type SidebarOrderState as WireSidebarOrderState,
  type WorkbenchSessionMeta,
} from "@/lib/generated/device"
import { LogsClient, type LogEntry, type LogsListResponse } from "@/lib/generated/logs"
import {
  PreviewsClient,
  type ListeningPortsResponse,
  type PreviewEvent,
  type PreviewInfo,
  type PreviewListResponse,
} from "@/lib/generated/previews"
import { TerminalsClient } from "@/lib/generated/terminals"
import {
  isLegacyLayoutFallback,
  mapGeneratedTerminalFrame,
  mapGeneratedTerminalInfo,
} from "@/lib/mesh/tunnel/mappers"
import type { SidebarOrderState } from "@/lib/workbench/drag-reorder"
import type {
  CreateTerminalOptions,
  FetchDriveFilePayload,
  FetchDriveFileResult,
  GitDiffResult,
  GitStatusResult,
  ListLogsParams,
  OpenPreviewParams,
  OpenSessionTabOptions,
  PushDriveFilePayload,
  PushDriveFileResult,
  SaveAttachmentPayload,
  SaveAttachmentResult,
  SearchFilesResult,
  SessionTabFallbackOptions,
  StatFileResult,
  TunnelDeviceRef,
  TunnelDeviceTarget,
  TunnelRpcHost,
  UpdatePreviewParams,
  WatchLogsParams,
} from "@/lib/mesh/tunnel/types"
import { base64ToBytes } from "@/lib/terminal/base64"
import { trackFeatureUsed } from "@/lib/telemetry/client-telemetry"
import type {
  DeviceRemoteUpdateState,
  DeviceSettings,
  DeviceStatus,
  ListDirsResult,
  PairedClientEntry,
  ReadFileResult,
  TerminalAttachRequest,
  TerminalInfo,
  TerminalInputFrame,
  TerminalOutputFrame,
} from "@/lib/types/v3"
import { toSessionLayout } from "@/lib/workbench/panel-tabs"

const DEFAULT_MAX_RPC_FILE_BYTES = 10 * 1024 * 1024
const terminalUtf8Decoder = new TextDecoder()

// ── aa.v3.Device (info, LAN peers, settings, updates, projects, session meta) ──

export function getDeviceInfo(host: TunnelRpcHost, device: TunnelDeviceTarget): Promise<DeviceInfo> {
  return host.withRefresh(device, (mesh) => new DeviceClient(mesh, device.id).info())
}

/**
 * Query local direct peers attached to an owned host device (`aa.v3.Device/lan_list_peers`).
 * Gracefully returns `[]` when talking to older `<= 3.0.0-beta.8` Connectors that do not implement LAN mode.
 */
export async function listDeviceLanPeers(
  host: TunnelRpcHost,
  hostDevice: TunnelDeviceTarget,
  includeDisabled = false
): Promise<{ supported: boolean; peers: LanRelayedPeerInfo[] }> {
  try {
    const res = await host.withRefresh(hostDevice, (mesh) =>
      new DeviceClient(mesh, hostDevice.id).lan_list_peers(includeDisabled ? true : undefined)
    )
    return { supported: true, peers: res.peers ?? [] }
  } catch (err) {
    const info = inspectRpcError(err)
    if (
      info.code === "unimplemented" ||
      info.code === "not_found" ||
      info.reason === "collaborator_forbidden" ||
      info.reason === "lan_scope_forbidden" ||
      info.reason === "lan_relay_hop_limit" ||
      /unknown (?:unary |stream )?method|not.?found|unimplemented/i.test(info.message)
    ) {
      return { supported: false, peers: [] }
    }
    throw err
  }
}

/**
 * Toggle whether other devices may remotely access a local direct peer through an owned host device.
 */
export async function setDeviceLanPeerRelay(
  host: TunnelRpcHost,
  hostDevice: TunnelDeviceTarget,
  peerDeviceId: string,
  allowRelay: boolean
): Promise<LanRelayedPeerInfo> {
  const res = await host.withRefresh(hostDevice, (mesh) =>
    new DeviceClient(mesh, hostDevice.id).lan_set_peer_relay(peerDeviceId, allowRelay)
  )
  return res.peer
}

export async function* watchDevice(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  signal?: AbortSignal
): AsyncGenerator<DeviceWatchEvent, void, void> {
  const stream = host.streamWithRefresh(
    device,
    (mesh) => new DeviceClient(mesh, device.id).watch(signal ? { signal } : undefined),
    signal
  )
  for await (const ev of stream) {
    if (signal?.aborted) break
    yield ev
  }
}

export async function getDeviceStatus(
  host: TunnelRpcHost,
  device: TunnelDeviceRef
): Promise<DeviceStatus> {
  return host.withRefresh(device, async (mesh) => {
    const [info, agentsRes] = await Promise.all([
      new DeviceClient(mesh, device.id).info(),
      new AgentsClient(mesh, device.id).list().catch(() => ({ agents: [] })),
    ])
    const runtimes = agentsRes.agents
      .filter((a) => a.installed && a.enabled)
      .map((a) => ({ id: a.agent_id, name: a.name, ...(a.usage_supported ? { usage: true } : {}) }))
    const agentScratchDirs: Record<string, string[]> = {}
    for (const a of agentsRes.agents) {
      agentScratchDirs[a.agent_id] = a.scratch_dirs ?? []
    }
    return {
      device_id: info.device_id,
      device_name: info.device_name,
      platform: info.platform,
      hostname: info.hostname,
      cwd: info.settings.default_cwd ?? "~",
      arch: info.arch,
      node_version: info.node_version ?? info.os_release,
      connector_version: info.connector_version,
      uptime_seconds: info.uptime_seconds ?? 0,
      mode: info.mode ?? device.mode_hint,
      allow_mcp: info.allow_mcp,
      allow_local_mcp: typeof info.allow_local_mcp === "boolean" ? info.allow_local_mcp : info.allow_mcp,
      allow_cloud_mcp:
        (info.mode ?? device.mode_hint) === "encrypted"
          ? false
          : typeof info.allow_cloud_mcp === "boolean"
            ? info.allow_cloud_mcp
            : info.allow_mcp,
      scratch_root: info.scratch_root,
      ...(Object.keys(agentScratchDirs).length > 0 ? { agent_scratch_dirs: agentScratchDirs } : {}),
      runtimes,
    }
  })
}

export async function getDeviceSettings(
  host: TunnelRpcHost,
  device: TunnelDeviceRef
): Promise<DeviceSettings> {
  return host.withRefresh(device, async (mesh) => {
    const info = await new DeviceClient(mesh, device.id).info()
    const effectiveMode = info.mode ?? device.mode_hint
    return {
      mode: effectiveMode,
      allow_mcp: info.allow_mcp,
      allow_local_mcp: typeof info.allow_local_mcp === "boolean" ? info.allow_local_mcp : info.allow_mcp,
      allow_cloud_mcp:
        effectiveMode === "encrypted"
          ? false
          : typeof info.allow_cloud_mcp === "boolean"
            ? info.allow_cloud_mcp
            : info.allow_mcp,
      require_pairing_confirm: true,
      max_rpc_file_bytes: info.max_rpc_file_bytes ?? DEFAULT_MAX_RPC_FILE_BYTES,
      device_name: info.device_name,
      device_color: info.device_color ?? info.settings.device_color ?? null,
      idle_sleep_seconds: info.settings.idle_sleep_seconds,
      sort_mode: info.settings.sort_mode,
      default_cwd: info.settings.default_cwd,
      terminal_proxy: info.settings.terminal_proxy ?? { mode: "system", url: null, no_proxy: null },
      ...(typeof info.settings.telemetry_enabled === "boolean"
        ? { telemetry_enabled: info.settings.telemetry_enabled }
        : {}),
      ...(typeof info.settings.telemetry_env_disabled === "boolean"
        ? { telemetry_env_disabled: info.settings.telemetry_env_disabled }
        : {}),
    }
  })
}

export async function updateDeviceSettings(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  patch: Partial<DeviceSettings>
): Promise<DeviceSettings> {
  return host.withRefresh(device, async (mesh) => {
    const devClient = new DeviceClient(mesh, device.id)
    await devClient.update_settings(
      patch.idle_sleep_seconds,
      patch.sort_mode,
      patch.default_cwd,
      patch.device_name,
      patch.device_color,
      patch.terminal_proxy,
      patch.telemetry_enabled
    )
    return getDeviceSettings(host, device)
  })
}

export function getDeviceUpdateState(
  host: TunnelRpcHost,
  device: TunnelDeviceRef
): Promise<DeviceRemoteUpdateState> {
  return host.withRefresh(device, (mesh) => new DeviceClient(mesh, device.id).get_update_state())
}

export function checkDeviceUpdate(
  host: TunnelRpcHost,
  device: TunnelDeviceRef
): Promise<DeviceRemoteUpdateState> {
  return host.withRefresh(device, (mesh) => new DeviceClient(mesh, device.id).check_update())
}

export function startDeviceUpdate(
  host: TunnelRpcHost,
  device: TunnelDeviceRef
): Promise<DeviceRemoteUpdateState> {
  return host.withRefresh(device, (mesh) => new DeviceClient(mesh, device.id).start_update())
}

export function cancelDeviceUpdate(
  host: TunnelRpcHost,
  device: TunnelDeviceRef
): Promise<DeviceRemoteUpdateState> {
  return host.withRefresh(device, (mesh) => new DeviceClient(mesh, device.id).cancel_update())
}

export function installDeviceUpdate(
  host: TunnelRpcHost,
  device: TunnelDeviceRef
): Promise<{ accepted: true; state: DeviceRemoteUpdateState }> {
  return host.withRefresh(device, (mesh) => new DeviceClient(mesh, device.id).install_update(), {
    retryAfterDispatch: "never",
  })
}

// ── Remote Orches CLI & Agent Skill Setup (owner-only) ──

export type { OrchesCliInstallResponse, OrchesSetupStatus, OrchesSkillInstallResponse }

export function getOrchesSetupStatus(
  host: TunnelRpcHost,
  device: TunnelDeviceTarget
): Promise<OrchesSetupStatus> {
  return host.withRefresh(device, (mesh) => new DeviceClient(mesh, device.id).get_orches_setup_status())
}

export function installOrchesCli(
  host: TunnelRpcHost,
  device: TunnelDeviceTarget
): Promise<OrchesCliInstallResponse> {
  return host.withRefresh(device, (mesh) => new DeviceClient(mesh, device.id).install_orches_cli())
}

export function uninstallOrchesCli(
  host: TunnelRpcHost,
  device: TunnelDeviceTarget
): Promise<OrchesCliInstallResponse> {
  return host.withRefresh(device, (mesh) => new DeviceClient(mesh, device.id).uninstall_orches_cli())
}

export function installOrchesSkills(
  host: TunnelRpcHost,
  device: TunnelDeviceTarget,
  targets?: string[]
): Promise<OrchesSkillInstallResponse> {
  return host.withRefresh(device, (mesh) =>
    new DeviceClient(mesh, device.id).install_orches_skills(targets)
  )
}

// ── Projects & Session Metadata / Side-Panel Tabs ──

export function listProjects(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  includeArchived = false,
  sortMode?: "recent" | "manual"
): Promise<{ projects: ProjectRecord[] }> {
  return host.withRefresh(device, (mesh) =>
    new DeviceClient(mesh, device.id).list_projects(includeArchived, sortMode)
  )
}

function isInvalidArgumentFallback(err: unknown): boolean {
  const info = inspectRpcError(err)
  return info.code === "invalid_argument" || /invalid_argument|unrecognized key/i.test(info.message)
}

export async function ensureProject(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  cwd: string,
  name?: string,
  insertAt?: "start" | "chronological" | "end"
): Promise<ProjectRecord> {
  try {
    return await host.withRefresh(device, (mesh) =>
      new DeviceClient(mesh, device.id).ensure_project(cwd, name, insertAt)
    )
  } catch (err) {
    if (insertAt !== undefined && isInvalidArgumentFallback(err)) {
      return host.withRefresh(device, (mesh) =>
        new DeviceClient(mesh, device.id).ensure_project(cwd, name)
      )
    }
    throw err
  }
}

export function updateProject(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  id: string,
  patch: { name?: string; pinned?: boolean; archived?: boolean }
): Promise<ProjectRecord> {
  return host.withRefresh(device, (mesh) =>
    new DeviceClient(mesh, device.id).update_project(id, patch.name, patch.pinned, patch.archived)
  )
}

export async function reorderProject(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  id: string,
  prevId?: string | null,
  nextId?: string | null,
  orderedIds?: readonly string[]
): Promise<ProjectRecord> {
  const wireOrdered = orderedIds && orderedIds.length > 0 ? [...orderedIds] : undefined
  try {
    return await host.withRefresh(device, (mesh) =>
      new DeviceClient(mesh, device.id).reorder_project(id, prevId, nextId, wireOrdered)
    )
  } catch (err) {
    if (wireOrdered && isInvalidArgumentFallback(err)) {
      return host.withRefresh(device, (mesh) =>
        new DeviceClient(mesh, device.id).reorder_project(id, prevId, nextId)
      )
    }
    throw err
  }
}

export type SetSidebarOrderCallResult =
  | { supported: true; order: SidebarOrderState }
  | { supported: false }

export async function setSidebarOrder(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  order: SidebarOrderState,
  scopedDeviceIds?: readonly string[]
): Promise<SetSidebarOrderCallResult> {
  const wireScoped =
    scopedDeviceIds && scopedDeviceIds.length > 0 ? [...scopedDeviceIds] : undefined
  try {
    const saved = await host.withRefresh(device, (mesh) =>
      new DeviceClient(mesh, device.id).set_sidebar_order(
        order as WireSidebarOrderState,
        wireScoped
      )
    )
    return { supported: true, order: saved as SidebarOrderState }
  } catch (err) {
    const info = inspectRpcError(err)
    if (
      isMethodNotFound(err) ||
      info.reason === "collaborator_forbidden" ||
      info.reason === "lan_scope_forbidden" ||
      /unknown (?:unary |stream )?method|method.+not found|unimplemented/i.test(info.message)
    ) {
      return { supported: false }
    }
    throw err
  }
}

export function deleteProject(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  id: string
): Promise<{ id: string; deleted: boolean }> {
  return host.withRefresh(device, (mesh) => new DeviceClient(mesh, device.id).delete_project(id), {
    retryAfterDispatch: "never",
  })
}

export function setSessionPinned(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  sessionId: string,
  pinned: boolean
): Promise<WorkbenchSessionMeta> {
  return host.withRefresh(device, (mesh) =>
    new DeviceClient(mesh, device.id).set_session_pinned(sessionId, pinned)
  )
}

/** Hide or restore a conversation in AA metadata without touching the underlying agent session. */
export function setSessionHidden(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  sessionId: string,
  hidden: boolean,
  opts?: { unpin?: boolean }
): Promise<WorkbenchSessionMeta> {
  return host.withRefresh(device, async (mesh) => {
    const client = new DeviceClient(mesh, device.id)
    if (hidden && opts?.unpin) {
      await client.set_session_pinned(sessionId, false).catch(() => undefined)
    }
    return client.set_session_archived(sessionId, hidden, false)
  })
}

/** Save the conversation's side panel tabs on the device (legacy whole-layout fallback; active focus stays client-local). */
export function setSessionLayout(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  sessionId: string,
  layout: SessionLayout
): Promise<WorkbenchSessionMeta> {
  return host.withRefresh(device, (mesh) =>
    new DeviceClient(mesh, device.id).set_session_layout(sessionId, layout)
  )
}

export interface ExportSessionContextParams {
  session_id: string
  /** Omit to let the Connector choose the ~50% midpoint default stop; pass `0` for all turns or `>= 1` for recent turns. */
  max_turns?: number
  include_metadata?: boolean
  include_user_attachments?: boolean
  include_thinking?: boolean
  include_plans?: boolean
  include_compactions?: boolean
  include_tools?: boolean
  tool_detail?: "compact" | "summary" | "full"
  max_tool_chars?: number
  tool_categories?: ExportToolCategories
}

export type ExportSessionContextCallResult =
  | { supported: true; data: ExportSessionContextResponse }
  | { supported: false }

/**
 * Export filtered conversation context Markdown directly on the device host (`aa.v3.Device/export_session_context`).
 * Returns `{ supported: false }` when talking to older Connectors that do not implement backend export yet.
 */
export async function exportSessionContext(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  params: ExportSessionContextParams,
  signal?: AbortSignal
): Promise<ExportSessionContextCallResult> {
  try {
    const data = await host.withRefresh(device, (mesh) =>
      new DeviceClient(mesh, device.id).export_session_context(
        params.session_id,
        params.max_turns,
        params.include_metadata,
        params.include_user_attachments,
        params.include_thinking,
        params.include_plans,
        params.include_compactions,
        params.include_tools,
        params.tool_detail,
        params.max_tool_chars,
        params.tool_categories,
        signal ? { signal, timeoutMs: 30_000 } : { timeoutMs: 30_000 }
      )
    )
    trackFeatureUsed("export_context")
    return { supported: true, data }
  } catch (err) {
    if (signal?.aborted) throw err
    const info = inspectRpcError(err)
    if (
      isMethodNotFound(err) ||
      info.reason === "collaborator_forbidden" ||
      info.reason === "lan_scope_forbidden" ||
      /unknown (?:unary |stream )?method|method.+not found|unimplemented/i.test(info.message)
    ) {
      return { supported: false }
    }
    throw err
  }
}

/** Atomically open (or deduplicate / replace in place) one conversation side-panel tab on the device. */
export async function openSessionTab(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  sessionId: string,
  tab: SessionLayoutTab,
  options?: OpenSessionTabOptions
): Promise<WorkbenchSessionMeta> {
  if (tab.kind === "files" || tab.kind === "file") {
    trackFeatureUsed("files")
  } else if (tab.kind === "diff") {
    trackFeatureUsed("git_diff")
  } else if (tab.kind === "browser") {
    trackFeatureUsed("side_browser")
  }
  try {
    return await host.withRefresh(device, (mesh) =>
      new DeviceClient(mesh, device.id).open_session_tab(
        sessionId,
        tab,
        options?.insertAfterId,
        options?.index,
        options?.replaceTabId
      )
    )
  } catch (err) {
    if (options?.fallbackTabs && isLegacyLayoutFallback(err)) {
      return setSessionLayout(host, device, sessionId, toSessionLayout(options.fallbackTabs))
    }
    throw err
  }
}

/** Atomically update one side-panel tab's reconstruction metadata (kind, terminal_id, path, subagent_id, url, title). */
export async function updateSessionTab(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  sessionId: string,
  tabId: string,
  patch: SessionLayoutTabPatch,
  options?: SessionTabFallbackOptions
): Promise<WorkbenchSessionMeta> {
  try {
    return await host.withRefresh(device, (mesh) =>
      new DeviceClient(mesh, device.id).update_session_tab(sessionId, tabId, patch)
    )
  } catch (err) {
    if (options?.fallbackTabs && isLegacyLayoutFallback(err)) {
      return setSessionLayout(host, device, sessionId, toSessionLayout(options.fallbackTabs))
    }
    throw err
  }
}

/** Atomically close one or more conversation side-panel tabs on the device. */
export async function closeSessionTabs(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  sessionId: string,
  tabIds: readonly string[],
  options?: SessionTabFallbackOptions
): Promise<WorkbenchSessionMeta> {
  try {
    return await host.withRefresh(device, (mesh) =>
      new DeviceClient(mesh, device.id).close_session_tabs(sessionId, [...tabIds])
    )
  } catch (err) {
    if (options?.fallbackTabs && isLegacyLayoutFallback(err)) {
      return setSessionLayout(host, device, sessionId, toSessionLayout(options.fallbackTabs))
    }
    throw err
  }
}

/** Atomically reorder conversation side-panel tabs on the device while preserving concurrently opened tabs. */
export async function reorderSessionTabs(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  sessionId: string,
  orderedTabIds: readonly string[],
  options?: SessionTabFallbackOptions
): Promise<WorkbenchSessionMeta> {
  try {
    return await host.withRefresh(device, (mesh) =>
      new DeviceClient(mesh, device.id).reorder_session_tabs(sessionId, [...orderedTabIds])
    )
  } catch (err) {
    if (options?.fallbackTabs && isLegacyLayoutFallback(err)) {
      return setSessionLayout(host, device, sessionId, toSessionLayout(options.fallbackTabs))
    }
    throw err
  }
}

export async function reorderSession(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  sessionId: string,
  prevId?: string | null,
  nextId?: string | null,
  orderedIds?: readonly string[]
): Promise<WorkbenchSessionMeta> {
  const wireOrdered = orderedIds && orderedIds.length > 0 ? [...orderedIds] : undefined
  try {
    return await host.withRefresh(device, (mesh) =>
      new DeviceClient(mesh, device.id).reorder_session(sessionId, prevId, nextId, wireOrdered)
    )
  } catch (err) {
    if (wireOrdered && isInvalidArgumentFallback(err)) {
      return host.withRefresh(device, (mesh) =>
        new DeviceClient(mesh, device.id).reorder_session(sessionId, prevId, nextId)
      )
    }
    throw err
  }
}

export function markSessionRead(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  sessionId: string,
  unread = false
): Promise<WorkbenchSessionMeta> {
  return host.withRefresh(device, (mesh) =>
    new DeviceClient(mesh, device.id).mark_session_read(sessionId, unread)
  )
}

// ── FS, Git, Transfers, Paired Clients (`aa.v3.Device`) ──

export async function listDirs(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  dirPath?: string,
  showHidden = false
): Promise<ListDirsResult> {
  return host.withRefresh(device, async (mesh) => {
    const res = await new DeviceClient(mesh, device.id).fs_list(
      dirPath && dirPath.trim() ? dirPath : "~",
      showHidden
    )
    return {
      path: res.path,
      parent: res.parent,
      entries: res.entries.map((e) => ({
        name: e.name,
        path: e.path,
        is_dir: e.is_dir,
        is_symlink: e.is_symlink,
        size: e.size_bytes,
        mtime: e.mtime,
      })),
      truncated: res.truncated,
    }
  })
}

/** Files and folders whose name matches `query` under `cwd` on the device (bounded on the device side). */
export async function searchFiles(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  cwd: string,
  query: string
): Promise<SearchFilesResult> {
  return host.withRefresh(device, async (mesh) => {
    const res = await new DeviceClient(mesh, device.id).fs_search(cwd, query)
    return {
      root: res.root,
      entries: res.entries.map((e) => ({
        name: e.name,
        path: e.path,
        is_dir: e.is_dir,
        size: e.size_bytes,
      })),
      truncated: res.truncated,
    }
  })
}

export async function statFile(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  filePath: string,
  includeSha256 = false,
  options?: { timeoutMs?: number; signal?: AbortSignal }
): Promise<StatFileResult> {
  return host.withRefresh(device, async (mesh) => {
    const res = await new DeviceClient(mesh, device.id).fs_stat(filePath, includeSha256, options)
    return {
      path: res.path,
      name: res.name,
      kind: res.kind,
      is_dir: res.is_dir,
      is_file: res.is_file,
      size: res.size_bytes,
      mtime: res.mtime,
      sha256: res.sha256,
    }
  })
}

export async function readFile(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  filePath: string,
  options?: { offsetBytes?: number; maxBytes?: number }
): Promise<ReadFileResult> {
  return host.withRefresh(device, async (mesh) => {
    const res = await new DeviceClient(mesh, device.id).fs_read(
      filePath,
      options?.maxBytes,
      options?.offsetBytes
    )
    return {
      path: res.path,
      size: res.size_bytes,
      offset: res.offset_bytes,
      bytes_read: res.bytes_read,
      eof: res.eof,
      encoding: res.encoding,
      content: res.content,
      mtime: res.mtime,
    }
  })
}

export function writeFile(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  filePath: string,
  content: string,
  encoding: "utf8" | "base64" = "utf8"
): Promise<FsWriteResponse> {
  return host.withRefresh(
    device,
    (mesh) => new DeviceClient(mesh, device.id).fs_write(filePath, content, encoding),
    { retryAfterDispatch: "never" }
  )
}

export function makeDir(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  dirPath: string,
  recursive = false
): Promise<FsMkdirResponse> {
  return host.withRefresh(
    device,
    (mesh) => new DeviceClient(mesh, device.id).fs_mkdir(dirPath, recursive),
    { retryAfterDispatch: "never" }
  )
}

export function gitStatus(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  cwd: string
): Promise<GitStatusResult> {
  return host.withRefresh(device, async (mesh) => {
    const res = await new DeviceClient(mesh, device.id).git_status(cwd)
    return res as unknown as GitStatusResult
  })
}

export function gitDiff(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  cwd: string,
  options?: { filePath?: string; staged?: boolean }
): Promise<GitDiffResult> {
  return host.withRefresh(device, (mesh) =>
    new DeviceClient(mesh, device.id).git_diff(cwd, options?.filePath, options?.staged)
  )
}

export async function saveAttachment(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  payload: SaveAttachmentPayload,
  options?: { timeoutMs?: number; signal?: AbortSignal }
): Promise<SaveAttachmentResult> {
  return host.withRefresh(
    device,
    async (mesh) => {
      const res = await new DeviceClient(mesh, device.id).save_attachment(
        payload.name,
        payload.base64,
        payload.session_id,
        payload.cwd,
        options
      )
      return {
        id: res.sha256.slice(0, 16),
        path: res.path,
        name: payload.name,
        mime: payload.mime ?? "application/octet-stream",
        size: res.size_bytes,
      }
    },
    { retryAfterDispatch: "never" }
  )
}

export async function fetchDriveFile(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  payload: FetchDriveFilePayload,
  options?: { timeoutMs?: number; signal?: AbortSignal }
): Promise<FetchDriveFileResult> {
  return host.withRefresh(
    device,
    async (mesh) => {
      const res = await new DeviceClient(mesh, device.id).fetch_drive_file(
        payload.download_url ?? payload.file_id,
        payload.name,
        payload.sha256,
        payload.file_key,
        payload.iv_base64url,
        payload.aad,
        options
      )
      return {
        path: res.path,
        name: payload.name,
        mime: payload.mime ?? "application/octet-stream",
        size: res.size_bytes,
      }
    },
    { retryAfterDispatch: "never" }
  )
}

export async function pushDriveFile(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  payload: PushDriveFilePayload,
  options?: { timeoutMs?: number; signal?: AbortSignal }
): Promise<PushDriveFileResult> {
  return host.withRefresh(
    device,
    async (mesh) => {
      const res = await new DeviceClient(mesh, device.id).push_drive_file(
        payload.filePath,
        payload.uploadUrl,
        payload.headers,
        payload.fileId,
        payload.expectedSha256,
        options
      )
      return {
        path: res.path,
        size_bytes: res.size_bytes,
        sha256: res.sha256,
        etag: res.etag,
      }
    },
    { retryAfterDispatch: "never" }
  )
}

export async function listPairedClients(
  host: TunnelRpcHost,
  device: TunnelDeviceRef
): Promise<{ clients: PairedClientEntry[] }> {
  return host.withRefresh(device, async (mesh) => {
    const res = await new DeviceClient(mesh, device.id).list_paired_clients()
    return {
      clients: res.clients.map((c) => ({
        client_pub: c.client_pub_key,
        label: c.client_label,
        platform: (c.platform as PairedClientEntry["platform"]) ?? "web",
        paired_at: c.paired_at,
        ...(c.last_seen_at ? { last_seen_at: c.last_seen_at } : {}),
        ...(c.role ? { role: c.role } : {}),
        ...(c.share_id !== undefined ? { share_id: c.share_id } : {}),
        ...(c.user_id !== undefined ? { user_id: c.user_id } : {}),
        ...(c.user_display_name !== undefined ? { user_display_name: c.user_display_name } : {}),
      })),
    }
  })
}

export async function revokePairedClient(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  clientPub: string
): Promise<{ ok: true; revoked: boolean }> {
  return host.withRefresh(
    device,
    async (mesh) => {
      const res = await new DeviceClient(mesh, device.id).revoke_paired_client(clientPub)
      return { ok: true, revoked: res.revoked }
    },
    { retryAfterDispatch: "never" }
  )
}

// ── aa.v3.Terminals ──

export async function listTerminals(
  host: TunnelRpcHost,
  device: TunnelDeviceRef
): Promise<{ terminals: TerminalInfo[] }> {
  return host.withRefresh(device, async (mesh) => {
    const res = await new TerminalsClient(mesh, device.id).list()
    return { terminals: res.terminals.map(mapGeneratedTerminalInfo) }
  })
}

export async function createTerminal(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  options?: CreateTerminalOptions
): Promise<TerminalInfo> {
  return host.withRefresh(
    device,
    async (mesh) => {
      const info = await new TerminalsClient(mesh, device.id).create(
        options?.cwd,
        options?.cols,
        options?.rows,
        options?.shell,
        undefined,
        options?.title,
        "user",
        options?.args
      )
      trackFeatureUsed("terminal")
      return mapGeneratedTerminalInfo(info)
    },
    { retryAfterDispatch: "never" }
  )
}

export async function resizeTerminal(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  id: string,
  cols: number,
  rows: number
): Promise<TerminalInfo> {
  return host.withRefresh(device, async (mesh) => {
    const info = await new TerminalsClient(mesh, device.id).resize(id, cols, rows)
    return mapGeneratedTerminalInfo(info)
  })
}

export async function closeTerminal(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  id: string
): Promise<{ ok: true }> {
  await host.withRefresh(device, (mesh) => new TerminalsClient(mesh, device.id).close(id), {
    retryAfterDispatch: "never",
  })
  return { ok: true }
}

export async function attachTerminal(
  host: TunnelRpcHost,
  device: TunnelDeviceTarget,
  request: TerminalAttachRequest,
  signal?: AbortSignal
): Promise<RpcDuplex<TerminalInputFrame, TerminalOutputFrame>> {
  if (host.bridgeTransport) {
    return host.bridgeTransport.attachTerminal(device, request, signal)
  }
  const { mesh, handleStreamError } = await host.openRawTunnel(device)
  const client = new TerminalsClient(mesh, device.id)
  const duplex = client.attach(
    request.id,
    request.mode,
    request.cols,
    request.rows,
    request.resume_seq,
    request.label,
    signal ? { signal } : undefined
  )
  const wrapped: RpcDuplex<TerminalInputFrame, TerminalOutputFrame> = {
    get trailers() {
      return duplex.trailers
    },
    send: async (item) => {
      try {
        return await duplex.send(
          item.type === "input"
            ? { ...item, data: terminalUtf8Decoder.decode(base64ToBytes(item.data)) }
            : item
        )
      } catch (err) {
        return handleStreamError(err)
      }
    },
    closeSend: () => duplex.closeSend(),
    cancel: (reason) => duplex.cancel(reason),
    next: async () => {
      try {
        const res = await duplex.next()
        if (res.done) return { done: true, value: undefined }
        return { done: false, value: mapGeneratedTerminalFrame(res.value) }
      } catch (err) {
        return handleStreamError(err)
      }
    },
    return: async (value?: unknown): Promise<IteratorResult<TerminalOutputFrame, unknown>> => {
      if (duplex.return) await duplex.return(value)
      return { done: true, value: undefined }
    },
    [Symbol.asyncIterator]() {
      return wrapped
    },
  }
  return wrapped
}

// ── aa.v3.Logs ──

export function listLogs(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  params?: ListLogsParams
): Promise<LogsListResponse> {
  return host.withRefresh(device, (mesh) =>
    new LogsClient(mesh, device.id).list(
      params?.limit,
      params?.before_seq,
      params?.min_level,
      params?.source
    )
  )
}

export async function* watchLogs(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  params?: WatchLogsParams,
  signal?: AbortSignal
): AsyncGenerator<LogEntry, void, void> {
  const stream = host.streamWithRefresh(
    device,
    (mesh) =>
      new LogsClient(mesh, device.id).watch(
        params?.tail,
        params?.after_seq,
        params?.min_level,
        params?.source,
        signal ? { signal } : undefined
      ),
    signal
  )
  for await (const entry of stream) {
    if (signal?.aborted) break
    yield entry
  }
}

// ── aa.v3.Previews ──

export function listPreviews(
  host: TunnelRpcHost,
  device: TunnelDeviceRef
): Promise<PreviewListResponse> {
  return host.withRefresh(device, (mesh) => new PreviewsClient(mesh, device.id).list())
}

export function listListeningPorts(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  params?: { min_port?: number; max_port?: number }
): Promise<ListeningPortsResponse> {
  return host.withRefresh(device, (mesh) =>
    new PreviewsClient(mesh, device.id).list_ports(params?.min_port, params?.max_port)
  )
}

export function openPreview(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  params: OpenPreviewParams
): Promise<PreviewInfo> {
  trackFeatureUsed("port_preview")
  return host.withRefresh(
    device,
    (mesh) =>
      new PreviewsClient(mesh, device.id).open(
        params.local_port,
        params.local_host,
        params.visibility,
        params.ttl_minutes,
        params.title
      ),
    { retryAfterDispatch: "never" }
  )
}

export function updatePreview(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  params: UpdatePreviewParams
): Promise<PreviewInfo> {
  return host.withRefresh(device, (mesh) =>
    new PreviewsClient(mesh, device.id).update(params.preview_id, params.visibility, params.title)
  )
}

export function closePreview(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  previewId: string
): Promise<{ preview_id: string; closed: boolean }> {
  return host.withRefresh(device, (mesh) =>
    new PreviewsClient(mesh, device.id).close(previewId)
  )
}

export async function* watchPreviews(
  host: TunnelRpcHost,
  device: TunnelDeviceRef,
  signal?: AbortSignal
): AsyncGenerator<PreviewEvent, void, void> {
  const stream = host.streamWithRefresh(
    device,
    (mesh) => new PreviewsClient(mesh, device.id).watch(signal ? { signal } : undefined),
    signal
  )
  for await (const ev of stream) {
    if (signal?.aborted) break
    yield ev
  }
}
