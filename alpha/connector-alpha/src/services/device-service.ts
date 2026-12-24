/**
 * `aa.v3.Device` MeshCall service: exposes device info/settings, persistent projects, session
 * metadata/layout tabs, filesystem & Git operations, attachment/Cloud Drive transfers, paired
 * client management, and strict 1-hop LAN jump-host relay RPCs (`lan_list_peers`, `lan_relay_*`).
 *
 * Invariants:
 * - Strict 1-hop LAN relay: `assertLanRelayCaller` rejects `lanHop >= 1`, collaborators, MCP, and
 *   `control_plane`; sets `forwardHop = 1` for remote/LAN callers and `0` for local Desktop UI.
 * - Relay calls require BOTH global `lanSettings.allowJumpRelay` and per-peer `peer.allowRelay`.
 *
 * Gotchas:
 * - Extended wire fields on `DeviceInfoSchema` / `DeviceSettingsSchema` (`allow_local_mcp`,
 *   `allow_cloud_mcp`, `terminal_proxy`, `lan_endpoints`, `lan_relay_enabled`) must stay `.optional()`
 *   for mixed-version compatibility; run `corepack yarn contracts:generate` after schema edits.
 */
import os from "node:os";

import { MeshCallError, mutates, query, service, stream, z, type DuplexChannel, type RpcContext } from "meshcall";

import {
  SidebarOrderPartitionSchema,
  SidebarOrderStateSchema,
  type SidebarOrderPartition,
  type SidebarOrderState,
} from "../common/sidebar-order.js";
export { SidebarOrderPartitionSchema, SidebarOrderStateSchema };
export type { SidebarOrderPartition, SidebarOrderState };
import {
  getOrchesSetupStatus,
  installOrchesCli,
  installOrchesSkillsOnHost,
  OrchesCliCommandNameSchema,
  OrchesCliCommandStatusSchema,
  OrchesCliInstallResponseSchema,
  OrchesSetupStatusSchema,
  OrchesSkillInstallEntrySchema,
  OrchesSkillInstallResponseSchema,
  OrchesSkillTargetStatusSchema,
  uninstallOrchesCli,
  type OrchesCliCommandName,
  type OrchesCliCommandStatus,
  type OrchesCliInstallResponse,
  type OrchesInstallerOptions,
  type OrchesSetupStatus,
  type OrchesSkillInstallEntry,
  type OrchesSkillInstallResponse,
  type OrchesSkillTargetStatus,
} from "../cli/orches-installer.js";
export {
  OrchesCliCommandNameSchema,
  OrchesCliCommandStatusSchema,
  OrchesCliInstallResponseSchema,
  OrchesSetupStatusSchema,
  OrchesSkillInstallEntrySchema,
  OrchesSkillInstallResponseSchema,
  OrchesSkillTargetStatusSchema,
};
export type {
  OrchesCliCommandName,
  OrchesCliCommandStatus,
  OrchesCliInstallResponse,
  OrchesInstallerOptions,
  OrchesSetupStatus,
  OrchesSkillInstallEntry,
  OrchesSkillInstallResponse,
  OrchesSkillTargetStatus,
};
import {
  collaboratorForbiddenError,
  defaultResolveCaller,
  lanRelayHopLimitError,
  lanRelayNotPermittedError,
  lanScopeForbiddenError,
  mcpForbiddenError,
  type CallerIdentity,
} from "../common/caller.js";
import { resolveOnlineDeviceName } from "../common/device-name.js";
import {
  DEFAULT_PROXY_CONFIG,
  proxyConfigToWire,
  validateProxyConfigInput,
  type ProxyConfig,
} from "../common/network-proxy.js";
import { TerminalProxySettingsInputSchema, TerminalProxySettingsSchema } from "../common/proxy-schemas.js";
import {
  createUnsupportedRemoteUpdateState,
  DeviceInstallUpdateResponseSchema,
  DeviceRemoteUpdateStateSchema,
  DeviceRemoteUpdateStatusSchema,
  type DeviceRemoteUpdateState,
  type LocalAdminHostUpdateAction,
} from "../common/remote-update-schemas.js";
export {
  DeviceInstallUpdateResponseSchema,
  DeviceRemoteUpdateStateSchema,
  DeviceRemoteUpdateStatusSchema,
};
export type { DeviceRemoteUpdateState };
import { canonicalizePath, resolveScratchWorkspacesDir } from "../common/paths.js";
import { CONNECTOR_VERSION } from "../common/version.js";
import {
  applyCloseSessionTabs,
  applyOpenSessionTab,
  applyReorderSessionTabs,
  applyUpdateSessionTab,
  DeviceModeSchema,
  ProjectRecordSchema,
  sanitizeSessionLayout,
  SessionLayoutSchema,
  SessionLayoutTabPatchSchema,
  SessionLayoutTabSchema,
  SortModeSchema,
  WorkbenchSessionMetaSchema,
  type SessionLayout,
  type SessionLayoutTab,
  type SessionLayoutTabPatch,
  type SortMode,
} from "../contracts/timeline-types.js";
import {
  ExportSessionContextResponseSchema,
  ExportToolCategoriesSchema,
  ExportToolDetailSchema,
  type ExportSessionContextRequest,
  type ExportSessionContextResponse,
} from "../runtime/agents/session-export.js";
export {
  ExportSessionContextResponseSchema,
  ExportToolCategoriesSchema,
  ExportToolDetailSchema,
};
export type { ExportSessionContextRequest, ExportSessionContextResponse };
import {
  devicePlatform,
  fetchDriveFile,
  fsList,
  fsMkdir,
  fsRead,
  fsSearch,
  fsStat,
  fsWrite,
  gitDiff,
  gitStatus,
  MAX_ATTACHMENT_BYTES,
  pushDriveFile,
  resolveUserPath,
  saveAttachment,
  toDeviceMeshCallError,
} from "../runtime/device/device-ops.js";
import {
  LanEndpointSpecSchema,
  LanRelayedPeerInfoSchema,
  type LanEndpointSpec,
  type LanRelayedPeerInfo,
} from "../runtime/lan/types.js";
import type { LanPeerPool } from "../runtime/lan/lan-peer-pool.js";
import { AttachModeSchema } from "./terminals-service.js";
import type { AttachMode } from "../runtime/terminal/terminal-manager.js";
import { isTelemetryDisabledByEnv } from "../runtime/telemetry/telemetry-reporter.js";
import type { StateDb } from "../storage/state-db.js";

const LanRelayTerminalInputFrameSchema = z
  .record(z.string(), z.unknown())
  .meta({ id: "LanRelayTerminalInputFrame" });

const LanRelayTerminalOutputFrameSchema = z
  .record(z.string(), z.unknown())
  .meta({ id: "LanRelayTerminalOutputFrame" });

export const DeviceSettingsSchema = z
  .object({
    idle_sleep_seconds: z.number().int().nonnegative().nullable(),
    sort_mode: SortModeSchema,
    default_cwd: z.string().nullable(),
    device_name: z.string().nullable(),
    device_color: z.string().nullable(),
    /** Outbound proxy policy for newly opened terminals and terminal commands (optional on wire for <=3.0.0-beta.5 Connectors). */
    terminal_proxy: TerminalProxySettingsSchema.optional(),
    /** Product Improvement Program (anonymous telemetry & diagnostics) per-device toggle (optional on wire for older Connectors; defaults to true). */
    telemetry_enabled: z.boolean().optional(),
    /** Read-only indicator: true when AA_TELEMETRY or DO_NOT_TRACK disables telemetry via environment (optional on wire for older Connectors). */
    telemetry_env_disabled: z.boolean().optional(),
  })
  .meta({ id: "DeviceSettings" });

export const DeviceInfoSchema = z
  .object({
    device_id: z.string(),
    device_name: z.string(),
    device_color: z.string().nullable(),
    platform: z.enum(["macos", "linux", "windows"]),
    arch: z.string(),
    hostname: z.string(),
    os_release: z.string(),
    node_version: z.string(),
    uptime_seconds: z.number().int().nonnegative(),
    max_rpc_file_bytes: z.number().int().positive(),
    connector_version: z.string(),
    mode: DeviceModeSchema.nullable(),
    allow_mcp: z.boolean(),
    /** Whether loopback (`127.0.0.1`) Local MCP is enabled on this device (optional on wire for <=3.0.0-beta.5 Connectors). */
    allow_local_mcp: z.boolean().optional(),
    /** Whether Cloud (`/mcp`) access to this device is enabled (`false` offline or in `encrypted` mode; optional on wire for <=3.0.0-beta.5 Connectors). */
    allow_cloud_mcp: z.boolean().optional(),
    /** Root directory under AA's user directory where no-project temporary conversations get their cwd. */
    scratch_root: z.string(),
    settings: DeviceSettingsSchema,
    /** Optional advertised LAN/VPN endpoints for clients connected over `LanMesh` (v3.0.0-beta.9+). */
    lan_endpoints: z.array(LanEndpointSpecSchema).optional(),
    /** Replicated owner sidebar order state (omitted for collaborators, MCP, and control plane). */
    sidebar_order: SidebarOrderStateSchema.optional(),
    /** Optional flag indicating whether this host allows 1-hop LAN jump relay (v3.0.0-beta.9+). */
    lan_relay_enabled: z.boolean().optional(),
  })
  .meta({ id: "DeviceInfo" });

export const LanListPeersResponseSchema = z
  .object({
    peers: z.array(LanRelayedPeerInfoSchema),
  })
  .meta({ id: "LanListPeersResponse" });

export const LanSetPeerRelayResponseSchema = z
  .object({
    peer: LanRelayedPeerInfoSchema,
  })
  .meta({ id: "LanSetPeerRelayResponse" });

export const LanRelayPayloadSchema = z
  .object({
    payload: z.record(z.string(), z.unknown()),
  })
  .meta({ id: "LanRelayPayload" });

export const ProjectsListResponseSchema = z
  .object({
    projects: z.array(ProjectRecordSchema),
  })
  .meta({ id: "ProjectsListResponse" });

export const DeleteProjectResponseSchema = z
  .object({
    id: z.string(),
    deleted: z.boolean(),
  })
  .meta({ id: "DeleteProjectResponse" });

export const FsEntrySchema = z
  .object({
    name: z.string(),
    path: z.string(),
    kind: z.enum(["dir", "file", "symlink", "other"]),
    is_dir: z.boolean(),
    is_symlink: z.boolean(),
    size_bytes: z.number().int().nonnegative(),
    mtime: z.string().nullable(),
  })
  .meta({ id: "FsEntry" });

export const FsListResponseSchema = z
  .object({
    path: z.string(),
    parent: z.string().nullable(),
    entries: z.array(FsEntrySchema),
    truncated: z.boolean(),
  })
  .meta({ id: "FsListResponse" });

export const FsSearchResponseSchema = z
  .object({
    root: z.string(),
    entries: z.array(FsEntrySchema),
    truncated: z.boolean(),
  })
  .meta({ id: "FsSearchResponse" });

export const FsStatResponseSchema = z
  .object({
    path: z.string(),
    name: z.string(),
    kind: z.enum(["dir", "file", "symlink", "other"]),
    is_dir: z.boolean(),
    is_file: z.boolean(),
    size_bytes: z.number().int().nonnegative(),
    mtime: z.string(),
    sha256: z.string().nullable(),
  })
  .meta({ id: "FsStatResponse" });

export const FsReadResponseSchema = z
  .object({
    path: z.string(),
    encoding: z.enum(["utf8", "base64"]),
    content: z.string(),
    size_bytes: z.number().int().nonnegative(),
    offset_bytes: z.number().int().nonnegative(),
    bytes_read: z.number().int().nonnegative(),
    truncated: z.boolean(),
    eof: z.boolean(),
    mtime: z.string(),
  })
  .meta({ id: "FsReadResponse" });

export const FsWriteResponseSchema = z
  .object({
    path: z.string(),
    size_bytes: z.number().int().nonnegative(),
    mtime: z.string(),
    sha256: z.string(),
  })
  .meta({ id: "FsWriteResponse" });

export const FsMkdirResponseSchema = z
  .object({
    path: z.string(),
    name: z.string(),
    created: z.boolean(),
    mtime: z.string(),
  })
  .meta({ id: "FsMkdirResponse" });

export const GitStatusEntrySchema = z
  .object({
    path: z.string(),
    orig_path: z.string().optional(),
    index: z.string(),
    worktree: z.string(),
    staged: z.boolean(),
    unstaged: z.boolean(),
    untracked: z.boolean(),
    conflicted: z.boolean(),
  })
  .meta({ id: "GitStatusEntry" });

export const GitStatusResponseSchema = z
  .object({
    is_repo: z.boolean(),
    branch: z.string().nullable(),
    upstream: z.string().nullable(),
    ahead: z.number().int().nonnegative(),
    behind: z.number().int().nonnegative(),
    detached: z.boolean(),
    clean: z.boolean(),
    entries: z.array(GitStatusEntrySchema),
    staged: z.array(z.string()),
    modified: z.array(z.string()),
    untracked: z.array(z.string()),
    conflicted: z.array(z.string()),
  })
  .meta({ id: "GitStatusResponse" });

export const GitDiffResponseSchema = z
  .object({
    is_repo: z.boolean(),
    diff: z.string(),
    truncated: z.boolean(),
    bytes: z.number().int().nonnegative(),
  })
  .meta({ id: "GitDiffResponse" });

export const SavedFileResponseSchema = z
  .object({
    path: z.string(),
    uri: z.string(),
    size_bytes: z.number().int().nonnegative(),
    sha256: z.string(),
  })
  .meta({ id: "SavedFileResponse" });

export const PushedDriveFileResponseSchema = z
  .object({
    path: z.string(),
    size_bytes: z.number().int().nonnegative(),
    sha256: z.string(),
    etag: z.string().nullable(),
  })
  .meta({ id: "PushedDriveFileResponse" });

export const PairedClientInfoSchema = z
  .object({
    client_pub_key: z.string(),
    client_label: z.string(),
    platform: z.string().nullable(),
    paired_at: z.string(),
    last_seen_at: z.string().nullable(),
    role: z.enum(["owner", "collaborator"]).optional(),
    share_id: z.string().nullable().optional(),
    user_id: z.string().nullable().optional(),
    user_display_name: z.string().nullable().optional(),
  })
  .meta({ id: "PairedClientInfo" });

export const PairedClientsListResponseSchema = z
  .object({
    profile_id: z.string().nullable(),
    clients: z.array(PairedClientInfoSchema),
  })
  .meta({ id: "PairedClientsListResponse" });

export const RevokePairedClientResponseSchema = z
  .object({
    client_pub_key: z.string(),
    revoked: z.boolean(),
  })
  .meta({ id: "RevokePairedClientResponse" });

export const DeviceWatchEventSchema = z
  .object({
    type: z.enum([
      "snapshot",
      "settings_updated",
      "projects_updated",
      "paired_clients_updated",
      "update_updated",
    ]),
    /** Present on `snapshot` and `settings_updated`. */
    info: DeviceInfoSchema.optional(),
    /** Present on `snapshot` and `projects_updated` (includes hidden/archived projects). */
    projects: z.array(ProjectRecordSchema).optional(),
    /** Present on `paired_clients_updated`. */
    paired_clients: z.array(PairedClientInfoSchema).optional(),
    /** Present on `snapshot` (for owners) and `update_updated`. Optional on wire for older clients. */
    update: DeviceRemoteUpdateStateSchema.optional(),
  })
  .meta({ id: "DeviceWatchEvent" });

export interface DeviceSettingsChangeHints {
  deviceNameChanged?: boolean;
  deviceColorChanged?: boolean;
  telemetryEnabledChanged?: boolean;
}

export interface DeviceServiceOptions {
  stateDb: StateDb;
  dataDir: string;
  connectorVersion?: string;
  deviceName?: string;
  resolveCaller?: (ctx: RpcContext) => CallerIdentity;
  onRevokeClient?: (clientPubKey: string, profileId: string) => void | Promise<void>;
  onSessionMetaChanged?: (sessionId: string) => void | Promise<void>;
  /** Archive or restore a session in AA; `alsoAgent` runs the agent's own archive action too. */
  onSessionArchive?: (sessionId: string, archived: boolean, alsoAgent: boolean) => void | Promise<void>;
  /** Rename a session in AA; `alsoAgent` also renames it in the agent. */
  onSessionRename?: (sessionId: string, title: string, alsoAgent: boolean) => void | Promise<void>;
  /** Build filtered conversation context Markdown directly on this device host. */
  onExportSessionContext?: (
    request: ExportSessionContextRequest,
    deviceName: string | undefined,
    ctx: { signal?: AbortSignal },
  ) => Promise<ExportSessionContextResponse>;
  onSettingsChanged?: (changed?: DeviceSettingsChangeHints) => void | Promise<void>;
  onProjectsChanged?: () => void | Promise<void>;
  getRemoteUpdateState?: () => DeviceRemoteUpdateState;
  onRemoteUpdateCommand?: (
    action: LocalAdminHostUpdateAction,
  ) => DeviceRemoteUpdateState | Promise<DeviceRemoteUpdateState>;
  onDriveUploadProgress?: (event: {
    fileId: string;
    transferredBytes: number;
    totalBytes: number;
    bytesPerSecond: number | null;
  }) => void;
  /** Optional LAN peer pool backing 1-hop LAN jump relay and Desktop direct LAN peer calls. */
  lanPeers?: LanPeerPool;
  /** Optional getter for active LAN advertised endpoints (included in `Device/info` over `LanMesh`). */
  getLanEndpoints?: () => LanEndpointSpec[];
  /** Optional installer option supplier for remote `orches` CLI & Skill setup RPCs (primarily for tests). */
  getOrchesInstallerOptions?: () => OrchesInstallerOptions;
  /** Optional process environment override for telemetry env opt-out detection (primarily for tests). */
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}

interface DeviceWatcher {
  settingsDirty: boolean;
  projectsDirty: boolean;
  pairedClientsDirty: boolean;
  updateDirty: boolean;
  wake: (() => void) | null;
}

@service("aa.v3.Device", {
  targeted: true,
  description:
    "Device info, global settings, live state watch stream, persistent projects, symmetrical filesystem & Git access, attachments/drive transfers, and paired client management.",
})
export class DeviceService {
  private readonly stateDb: StateDb;
  private readonly dataDir: string;
  private readonly connectorVersion: string;
  private readonly deviceName?: string;
  private readonly resolveCaller: (ctx: RpcContext) => CallerIdentity;
  private readonly onRevokeClient?: (
    clientPubKey: string,
    profileId: string,
  ) => void | Promise<void>;
  private readonly onSessionMetaChanged?: (sessionId: string) => void | Promise<void>;
  private readonly onSessionArchive?: (
    sessionId: string,
    archived: boolean,
    alsoAgent: boolean,
  ) => void | Promise<void>;
  private readonly onSessionRename?: (
    sessionId: string,
    title: string,
    alsoAgent: boolean,
  ) => void | Promise<void>;
  private readonly onExportSessionContext?: (
    request: ExportSessionContextRequest,
    deviceName: string | undefined,
    ctx: { signal?: AbortSignal },
  ) => Promise<ExportSessionContextResponse>;
  private readonly onSettingsChanged?: (changed?: DeviceSettingsChangeHints) => void | Promise<void>;
  private readonly onProjectsChanged?: () => void | Promise<void>;
  private readonly getRemoteUpdateStateFn?: () => DeviceRemoteUpdateState;
  private readonly onRemoteUpdateCommandFn?: (
    action: LocalAdminHostUpdateAction,
  ) => DeviceRemoteUpdateState | Promise<DeviceRemoteUpdateState>;
  private readonly onDriveUploadProgressFn?: (event: {
    fileId: string;
    transferredBytes: number;
    totalBytes: number;
    bytesPerSecond: number | null;
  }) => void;
  private readonly lanPeers?: LanPeerPool;
  private readonly getLanEndpointsFn?: () => LanEndpointSpec[];
  private readonly getOrchesInstallerOptionsFn?: () => OrchesInstallerOptions;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly fetchImpl?: typeof fetch;
  private readonly watchers = new Set<DeviceWatcher>();
  private orchesSetupChain: Promise<void> = Promise.resolve();
  private inFlightOrchesStatus: Promise<OrchesSetupStatus> | null = null;

  constructor(options: DeviceServiceOptions) {
    this.stateDb = options.stateDb;
    this.dataDir = options.dataDir;
    this.connectorVersion = options.connectorVersion ?? CONNECTOR_VERSION;
    this.deviceName = options.deviceName;
    this.resolveCaller = options.resolveCaller ?? defaultResolveCaller;
    this.onRevokeClient = options.onRevokeClient;
    this.onSessionMetaChanged = options.onSessionMetaChanged;
    this.onSessionArchive = options.onSessionArchive;
    this.onSessionRename = options.onSessionRename;
    this.onExportSessionContext = options.onExportSessionContext;
    this.onSettingsChanged = options.onSettingsChanged;
    this.onProjectsChanged = options.onProjectsChanged;
    this.getRemoteUpdateStateFn = options.getRemoteUpdateState;
    this.onRemoteUpdateCommandFn = options.onRemoteUpdateCommand;
    this.onDriveUploadProgressFn = options.onDriveUploadProgress;
    this.lanPeers = options.lanPeers;
    this.getLanEndpointsFn = options.getLanEndpoints;
    this.getOrchesInstallerOptionsFn = options.getOrchesInstallerOptions;
    this.env = options.env;
    this.fetchImpl = options.fetchImpl;
  }

  private runSerializedOrchesSetup<T>(work: () => Promise<T>): Promise<T> {
    this.inFlightOrchesStatus = null;
    const prev = this.orchesSetupChain;
    let release!: () => void;
    this.orchesSetupChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    return prev.then(work).finally(() => {
      this.inFlightOrchesStatus = null;
      release();
    });
  }

  /** Push the latest device info & settings to all active `aa.v3.Device/watch` subscribers. */
  notifySettingsChanged(): void {
    for (const watcher of this.watchers) {
      watcher.settingsDirty = true;
      const wake = watcher.wake;
      watcher.wake = null;
      wake?.();
    }
  }

  /** Push the latest project list (including hidden/archived) to all active `aa.v3.Device/watch` subscribers. */
  notifyProjectsChanged(): void {
    for (const watcher of this.watchers) {
      watcher.projectsDirty = true;
      const wake = watcher.wake;
      watcher.wake = null;
      wake?.();
    }
  }

  /** Push the latest paired E2EE clients list to all active `aa.v3.Device/watch` subscribers. */
  notifyPairedClientsChanged(): void {
    for (const watcher of this.watchers) {
      watcher.pairedClientsDirty = true;
      const wake = watcher.wake;
      watcher.wake = null;
      wake?.();
    }
  }

  /** Push the latest host Desktop remote update state to all owner `aa.v3.Device/watch` subscribers. */
  notifyUpdateChanged(): void {
    for (const watcher of this.watchers) {
      watcher.updateDirty = true;
      const wake = watcher.wake;
      watcher.wake = null;
      wake?.();
    }
  }

  private buildUpdateState(): DeviceRemoteUpdateState {
    return this.getRemoteUpdateStateFn
      ? this.getRemoteUpdateStateFn()
      : createUnsupportedRemoteUpdateState(this.connectorVersion);
  }

  private buildInfo(caller?: CallerIdentity) {
    const isLan = caller?.surface === "lan";
    const activeProfileId = isLan ? null : this.stateDb.getActiveProfileId();
    const activeProfile = activeProfileId ? this.stateDb.getProfile(activeProfileId) : null;
    const binding = activeProfile?.binding ?? null;
    const settings = this.stateDb.getSettings();
    const lanSettings = this.stateDb.getLanSettings();
    const lanIdentity = isLan ? this.stateDb.getOrCreateLanIdentity() : null;
    const lanEndpoints = this.getLanEndpointsFn ? this.getLanEndpointsFn() : undefined;

    return {
      device_id: isLan ? lanIdentity!.deviceId : (binding?.deviceId ?? this.stateDb.getMachineId()),
      device_name: resolveOnlineDeviceName({
        localDeviceName: settings.deviceName,
        bindingDeviceName: isLan ? null : binding?.deviceName,
        optionDeviceName: this.deviceName,
      }),
      device_color: settings.deviceColor,
      platform: devicePlatform(),
      arch: process.arch,
      hostname: os.hostname(),
      os_release: os.release(),
      node_version: process.version,
      uptime_seconds: Math.max(0, Math.floor(process.uptime())),
      max_rpc_file_bytes: MAX_ATTACHMENT_BYTES,
      connector_version: this.connectorVersion,
      mode: isLan ? ("encrypted" as const) : (binding?.mode ?? null),
      allow_mcp: isLan ? false : this.stateDb.getEffectiveAllowMcp(binding),
      allow_local_mcp: isLan ? false : this.stateDb.getEffectiveAllowLocalMcp(binding),
      allow_cloud_mcp: isLan ? false : this.stateDb.getEffectiveAllowCloudMcp(binding),
      scratch_root: resolveScratchWorkspacesDir(this.dataDir),
      settings: {
        idle_sleep_seconds: settings.idleSleepSeconds,
        sort_mode: settings.sortMode,
        default_cwd: settings.defaultCwd,
        device_name: settings.deviceName,
        device_color: settings.deviceColor,
        terminal_proxy: proxyConfigToWire(settings.terminalProxy),
        telemetry_enabled: settings.telemetryEnabled,
        telemetry_env_disabled: isTelemetryDisabledByEnv(this.env ?? process.env),
      },
      ...(lanEndpoints && lanEndpoints.length > 0 ? { lan_endpoints: lanEndpoints } : {}),
      ...(isLan || (caller?.surface === "remote" && caller.role !== "collaborator")
        ? { lan_relay_enabled: lanSettings.allowJumpRelay }
        : {}),
      ...(!caller ||
      (caller.kind !== "mcp" && caller.kind !== "control_plane" && caller.role !== "collaborator")
        ? { sidebar_order: this.stateDb.getSidebarOrder() }
        : {}),
    };
  }

  private buildPairedClients() {
    const profileId = this.stateDb.getActiveProfileId();
    if (!profileId) return [];
    return this.stateDb.listPairedClients(profileId).map((r) => ({
      client_pub_key: r.clientPubKey,
      client_label: r.clientLabel,
      platform: r.platform,
      paired_at: r.pairedAt,
      last_seen_at: r.lastSeenAt,
      role: r.role,
      share_id: r.shareId,
      user_id: r.userId,
      user_display_name: r.userDisplayName,
    }));
  }

  private assertWriteAllowed(ctx: RpcContext): CallerIdentity {
    const caller = this.resolveCaller(ctx);
    if (caller.kind === "mcp" || caller.kind === "control_plane") {
      throw mcpForbiddenError("aa.v3.Device");
    }
    return caller;
  }

  private assertOwnerWriteAllowed(ctx: RpcContext, methodName: string): CallerIdentity {
    const caller = this.assertWriteAllowed(ctx);
    if (caller.role === "collaborator") {
      throw collaboratorForbiddenError("aa.v3.Device", methodName);
    }
    return caller;
  }

  private assertClientOrMcpAllowed(ctx: RpcContext): CallerIdentity {
    const caller = this.resolveCaller(ctx);
    if (caller.kind === "control_plane") {
      throw mcpForbiddenError("aa.v3.Device");
    }
    return caller;
  }

  @query({
    description:
      "Return device identity, platform metadata, active mode, MCP policy, and global settings.",
    output: DeviceInfoSchema,
  })
  async info(ctx: RpcContext) {
    const caller = this.resolveCaller(ctx);
    return this.buildInfo(caller);
  }

  @mutates({
    description:
      "Update device global settings such as idle sleep duration, list sort mode, default working directory, local device name, indicator color, terminal proxy policy, and anonymous telemetry preference.",
    idempotent: true,
    input: {
      idle_sleep_seconds: z.number().int().nonnegative().nullable().optional(),
      sort_mode: SortModeSchema.optional(),
      default_cwd: z.string().nullable().optional(),
      device_name: z.string().trim().min(1).max(120).nullable().optional(),
      device_color: z.string().trim().regex(/^[a-z0-9_-]{1,32}$/).nullable().optional(),
      terminal_proxy: TerminalProxySettingsInputSchema.nullable().optional(),
      telemetry_enabled: z.boolean().optional(),
    },
    output: DeviceSettingsSchema,
  })
  async update_settings(
    idle_sleep_seconds: number | null | undefined,
    sort_mode: SortMode | undefined,
    default_cwd: string | null | undefined,
    device_name: string | null | undefined,
    device_color: string | null | undefined,
    terminal_proxy: z.infer<typeof TerminalProxySettingsInputSchema> | null | undefined,
    telemetry_enabled: boolean | undefined,
    ctx: RpcContext,
  ) {
    this.assertOwnerWriteAllowed(ctx, "update_settings");
    try {
      const prev = this.stateDb.getSettings();
      const normalizedCwd =
        default_cwd === undefined
          ? undefined
          : default_cwd === null || default_cwd.trim() === ""
            ? null
            : resolveUserPath(default_cwd);
      let normalizedTerminalProxy: ProxyConfig | undefined = undefined;
      if (terminal_proxy !== undefined) {
        if (terminal_proxy === null) {
          normalizedTerminalProxy = { ...DEFAULT_PROXY_CONFIG };
        } else {
          try {
            normalizedTerminalProxy = validateProxyConfigInput(terminal_proxy);
          } catch (err) {
            throw new MeshCallError(
              "invalid_argument",
              err instanceof Error ? err.message : "Invalid terminal proxy settings",
              { retryable: false, details: { field: "terminal_proxy", reason: "invalid_proxy" } },
            );
          }
        }
      }
      const updated = this.stateDb.updateSettings({
        ...(idle_sleep_seconds !== undefined ? { idleSleepSeconds: idle_sleep_seconds } : {}),
        ...(sort_mode !== undefined ? { sortMode: sort_mode } : {}),
        ...(normalizedCwd !== undefined ? { defaultCwd: normalizedCwd } : {}),
        ...(device_name !== undefined ? { deviceName: device_name } : {}),
        ...(device_color !== undefined ? { deviceColor: device_color } : {}),
        ...(normalizedTerminalProxy !== undefined ? { terminalProxy: normalizedTerminalProxy } : {}),
        ...(telemetry_enabled !== undefined ? { telemetryEnabled: telemetry_enabled } : {}),
      });
      if (sort_mode === "recent") {
        this.stateDb.clearSelfDeviceProjectsFromSidebarOrder();
      }
      this.notifySettingsChanged();
      if (this.onSettingsChanged) {
        await this.onSettingsChanged({
          deviceNameChanged: device_name !== undefined && updated.deviceName !== prev.deviceName,
          deviceColorChanged: device_color !== undefined && updated.deviceColor !== prev.deviceColor,
          telemetryEnabledChanged:
            telemetry_enabled !== undefined && updated.telemetryEnabled !== prev.telemetryEnabled,
        });
      }
      return {
        idle_sleep_seconds: updated.idleSleepSeconds,
        sort_mode: updated.sortMode,
        default_cwd: updated.defaultCwd,
        device_name: updated.deviceName,
        device_color: updated.deviceColor,
        terminal_proxy: proxyConfigToWire(updated.terminalProxy),
        telemetry_enabled: updated.telemetryEnabled,
        telemetry_env_disabled: isTelemetryDisabledByEnv(this.env ?? process.env),
      };
    } catch (err) {
      throw toDeviceMeshCallError(err);
    }
  }

  @query({
    description:
      "List device projects ordered by pinned status and either recent activity or manual fractional sort keys.",
    input: {
      include_archived: z.boolean().optional(),
      sort_mode: SortModeSchema.optional(),
    },
    output: ProjectsListResponseSchema,
  })
  async list_projects(
    include_archived: boolean | undefined,
    sort_mode: SortMode | undefined,
    _ctx: RpcContext,
  ) {
    const projects = this.stateDb.listProjects({
      ...(include_archived !== undefined ? { includeArchived: include_archived } : {}),
      ...(sort_mode !== undefined ? { sortMode: sort_mode } : {}),
    });
    return { projects };
  }

  @mutates({
    description:
      "Merge and persist owner sidebar ordering partitions across this Connector using monotonic (revision, updated_at) and optional scoped slot-preserving merge.",
    idempotent: true,
    input: {
      order: SidebarOrderStateSchema,
      scoped_device_ids: z.array(z.string().min(1)).optional(),
    },
    output: SidebarOrderStateSchema,
  })
  async set_sidebar_order(
    order: SidebarOrderState,
    scoped_device_ids: string[] | undefined,
    ctx: RpcContext,
  ) {
    this.assertOwnerWriteAllowed(ctx, "set_sidebar_order");
    const { state, changed } = this.stateDb.mergeSidebarOrder(
      order,
      scoped_device_ids && scoped_device_ids.length > 0 ? { scopedDeviceIds: scoped_device_ids } : undefined,
    );
    if (changed) {
      this.notifySettingsChanged();
    }
    return state;
  }

  @mutates({
    description:
      "Register or retrieve the persistent project entity corresponding to a normalized absolute directory path.",
    idempotent: true,
    input: {
      cwd: z.string().min(1),
      name: z.string().optional(),
      insert_at: z.enum(["start", "chronological", "end"]).optional(),
    },
    output: ProjectRecordSchema,
  })
  async ensure_project(
    cwd: string,
    name: string | undefined,
    insert_at: "start" | "chronological" | "end" | undefined,
    ctx: RpcContext,
  ) {
    this.assertWriteAllowed(ctx);
    try {
      const resolved = canonicalizePath(resolveUserPath(cwd));
      const record = this.stateDb.ensureProjectForCwd(resolved, name, {
        unarchive: true,
        manual: true,
        insertAt: insert_at ?? "start",
      });
      this.notifyProjectsChanged();
      if (this.onProjectsChanged) {
        await this.onProjectsChanged();
      }
      return record;
    } catch (err) {
      throw toDeviceMeshCallError(err);
    }
  }

  @mutates({
    description: "Update a project's display name, pinned status, or archived state.",
    idempotent: true,
    input: {
      id: z.string().min(1),
      name: z.string().optional(),
      pinned: z.boolean().optional(),
      archived: z.boolean().optional(),
    },
    output: ProjectRecordSchema,
  })
  async update_project(
    id: string,
    name: string | undefined,
    pinned: boolean | undefined,
    archived: boolean | undefined,
    ctx: RpcContext,
  ) {
    this.assertWriteAllowed(ctx);
    const updated = this.stateDb.updateProject(id, {
      ...(name !== undefined ? { name } : {}),
      ...(pinned !== undefined ? { pinned } : {}),
      ...(archived !== undefined ? { archived } : {}),
    });
    if (!updated) {
      throw new MeshCallError("not_found", `Project not found: ${id}`, {
        retryable: false,
        details: { reason: "project_not_found", id },
      });
    }
    this.notifyProjectsChanged();
    if (this.onProjectsChanged) {
      await this.onProjectsChanged();
    }
    return updated;
  }

  @mutates({
    description:
      "Reorder a project within its pinned or unpinned partition using fractional indexing or lossless slot-preserving ordered_ids rebalance.",
    idempotent: true,
    input: {
      id: z.string().min(1),
      prev_id: z.string().min(1).nullable().optional(),
      next_id: z.string().min(1).nullable().optional(),
      ordered_ids: z.array(z.string().min(1)).optional(),
    },
    output: ProjectRecordSchema,
  })
  async reorder_project(
    id: string,
    prev_id: string | null | undefined,
    next_id: string | null | undefined,
    ordered_ids: string[] | undefined,
    ctx: RpcContext,
  ) {
    this.assertWriteAllowed(ctx);
    try {
      const updated = this.stateDb.reorderProject(id, prev_id ?? null, next_id ?? null, ordered_ids);
      if (!updated) {
        throw new MeshCallError("not_found", `Project not found: ${id}`, {
          retryable: false,
          details: { reason: "project_not_found", id },
        });
      }
      let sortFlipped = false;
      if (!updated.pinned && this.stateDb.getSettings().sortMode === "recent") {
        this.stateDb.updateSettings({ sortMode: "manual" }, { markCloudSync: false });
        sortFlipped = true;
      }
      const selfDevId = this.stateDb.getEffectiveSelfDeviceId();
      const partitionKeys = this.stateDb
        .listProjects({ sortMode: "manual" })
        .filter((p) => p.pinned === updated.pinned)
        .map((p) => `${selfDevId}:${p.cwd}`);
      const sidebarOrderChanged = this.stateDb.syncSelfDeviceInSidebarOrder(
        updated.pinned ? "pinned_projects" : "projects",
        partitionKeys,
      );
      this.notifyProjectsChanged();
      if (sortFlipped || sidebarOrderChanged) {
        this.notifySettingsChanged();
        if (sortFlipped && this.onSettingsChanged) {
          await this.onSettingsChanged({});
        }
      }
      if (this.onProjectsChanged) {
        await this.onProjectsChanged();
      }
      return updated;
    } catch (err) {
      throw toDeviceMeshCallError(err);
    }
  }

  @mutates({
    description: "Permanently delete a project record from device state.",
    destructive: true,
    input: {
      id: z.string().min(1),
    },
    output: DeleteProjectResponseSchema,
  })
  async delete_project(id: string, ctx: RpcContext) {
    this.assertWriteAllowed(ctx);
    const deleted = this.stateDb.deleteProject(id);
    if (deleted) {
      this.notifyProjectsChanged();
      if (this.onProjectsChanged) {
        await this.onProjectsChanged();
      }
    }
    return { id, deleted };
  }

  @mutates({
    description: "Pin or unpin a workbench session in local device state.",
    idempotent: true,
    input: {
      session_id: z.string().min(1),
      pinned: z.boolean(),
    },
    output: WorkbenchSessionMetaSchema,
  })
  async set_session_pinned(session_id: string, pinned: boolean, ctx: RpcContext) {
    this.assertWriteAllowed(ctx);
    const updated = this.stateDb.updateSessionMeta(session_id, { pinned });
    if (!updated) {
      throw new MeshCallError("not_found", `Session not found: ${session_id}`, {
        retryable: false,
        details: { reason: "session_not_found", session_id },
      });
    }
    if (this.onSessionMetaChanged) {
      await this.onSessionMetaChanged(session_id);
    }
    return updated;
  }

  @mutates({
    description:
      "Reorder a workbench session within its pinned or unpinned partition using fractional indexing or lossless slot-preserving ordered_ids rebalance.",
    idempotent: true,
    input: {
      session_id: z.string().min(1),
      prev_id: z.string().min(1).nullable().optional(),
      next_id: z.string().min(1).nullable().optional(),
      ordered_ids: z.array(z.string().min(1)).optional(),
    },
    output: WorkbenchSessionMetaSchema,
  })
  async reorder_session(
    session_id: string,
    prev_id: string | null | undefined,
    next_id: string | null | undefined,
    ordered_ids: string[] | undefined,
    ctx: RpcContext,
  ) {
    this.assertWriteAllowed(ctx);
    try {
      const updated = this.stateDb.reorderSession(session_id, prev_id ?? null, next_id ?? null, ordered_ids);
      if (!updated) {
        throw new MeshCallError("not_found", `Session not found: ${session_id}`, {
          retryable: false,
          details: { reason: "session_not_found", session_id },
        });
      }
      let sortFlipped = false;
      if (!updated.pinned && this.stateDb.getSettings().sortMode === "recent") {
        this.stateDb.updateSettings({ sortMode: "manual" }, { markCloudSync: false });
        sortFlipped = true;
      }
      let sidebarOrderChanged = false;
      if (updated.pinned) {
        const selfDevId = this.stateDb.getEffectiveSelfDeviceId();
        const pinnedKeys = this.stateDb
          .listSessionsMeta({ sortMode: "manual", excludeHidden: true })
          .filter((s) => s.pinned && !s.archived)
          .map((s) => `${selfDevId}:${s.id}`);
        sidebarOrderChanged = this.stateDb.syncSelfDeviceInSidebarOrder("pinned_sessions", pinnedKeys);
      }
      if (sortFlipped || sidebarOrderChanged) {
        this.notifySettingsChanged();
        if (sortFlipped && this.onSettingsChanged) {
          await this.onSettingsChanged({});
        }
      }
      if (this.onSessionMetaChanged) {
        await this.onSessionMetaChanged(session_id);
      }
      return updated;
    } catch (err) {
      throw toDeviceMeshCallError(err);
    }
  }

  @mutates({
    description:
      "Mark a workbench session as read (or explicitly toggle its unread badge) in local device state.",
    idempotent: true,
    input: {
      session_id: z.string().min(1),
      unread: z.boolean().optional(),
    },
    output: WorkbenchSessionMetaSchema,
  })
  async mark_session_read(session_id: string, unread: boolean | undefined, ctx: RpcContext) {
    this.assertWriteAllowed(ctx);
    const updated = this.stateDb.updateSessionMeta(session_id, { unread: unread ?? false });
    if (!updated) {
      throw new MeshCallError("not_found", `Session not found: ${session_id}`, {
        retryable: false,
        details: { reason: "session_not_found", session_id },
      });
    }
    if (this.onSessionMetaChanged) {
      await this.onSessionMetaChanged(session_id);
    }
    return updated;
  }

  @mutates({
    description:
      "Replace the conversation side panel's synced tab list in local device state (legacy whole-layout fallback; active focus stays client-local).",
    idempotent: true,
    input: {
      session_id: z.string().min(1),
      layout: SessionLayoutSchema,
    },
    output: WorkbenchSessionMetaSchema,
  })
  async set_session_layout(session_id: string, layout: SessionLayout, ctx: RpcContext) {
    this.assertWriteAllowed(ctx);
    const existing = this.stateDb.getSessionMeta(session_id);
    if (!existing) {
      throw new MeshCallError("not_found", `Session not found: ${session_id}`, {
        retryable: false,
        details: { reason: "session_not_found", session_id },
      });
    }
    const nextRevision = (existing.layout?.revision ?? 0) + 1;
    const updated = this.stateDb.updateSessionMeta(session_id, {
      layout: sanitizeSessionLayout(layout, nextRevision),
    });
    if (!updated) {
      throw new MeshCallError("not_found", `Session not found: ${session_id}`, {
        retryable: false,
        details: { reason: "session_not_found", session_id },
      });
    }
    if (this.onSessionMetaChanged) {
      await this.onSessionMetaChanged(session_id);
    }
    return updated;
  }

  @mutates({
    description:
      "Atomically open (or deduplicate / replace in place) a conversation side-panel tab on the device and broadcast the updated tab list to all watching clients.",
    idempotent: true,
    input: {
      session_id: z.string().min(1),
      tab: SessionLayoutTabSchema,
      insert_after_id: z.string().min(1).optional(),
      index: z.number().int().min(0).optional(),
      replace_tab_id: z.string().min(1).optional(),
    },
    output: WorkbenchSessionMetaSchema,
  })
  async open_session_tab(
    session_id: string,
    tab: SessionLayoutTab,
    insert_after_id: string | undefined,
    index: number | undefined,
    replace_tab_id: string | undefined,
    ctx: RpcContext,
  ) {
    this.assertWriteAllowed(ctx);
    const existing = this.stateDb.getSessionMeta(session_id);
    if (!existing) {
      throw new MeshCallError("not_found", `Session not found: ${session_id}`, {
        retryable: false,
        details: { reason: "session_not_found", session_id },
      });
    }
    const nextLayout = applyOpenSessionTab(existing.layout, {
      tab,
      ...(insert_after_id !== undefined ? { insertAfterId: insert_after_id } : {}),
      ...(index !== undefined ? { index } : {}),
      ...(replace_tab_id !== undefined ? { replaceTabId: replace_tab_id } : {}),
    });
    const updated = this.stateDb.updateSessionMeta(session_id, { layout: nextLayout });
    if (!updated) {
      throw new MeshCallError("not_found", `Session not found: ${session_id}`, {
        retryable: false,
        details: { reason: "session_not_found", session_id },
      });
    }
    if (this.onSessionMetaChanged) {
      await this.onSessionMetaChanged(session_id);
    }
    return updated;
  }

  @mutates({
    description:
      "Atomically update one side-panel tab's reconstruction metadata (kind, terminal_id, path, subagent_id, url, title) and broadcast to all watching clients.",
    idempotent: true,
    input: {
      session_id: z.string().min(1),
      tab_id: z.string().min(1),
      patch: SessionLayoutTabPatchSchema,
    },
    output: WorkbenchSessionMetaSchema,
  })
  async update_session_tab(session_id: string, tab_id: string, patch: SessionLayoutTabPatch, ctx: RpcContext) {
    this.assertWriteAllowed(ctx);
    const existing = this.stateDb.getSessionMeta(session_id);
    if (!existing) {
      throw new MeshCallError("not_found", `Session not found: ${session_id}`, {
        retryable: false,
        details: { reason: "session_not_found", session_id },
      });
    }
    const nextLayout = applyUpdateSessionTab(existing.layout, tab_id, patch);
    const updated = this.stateDb.updateSessionMeta(session_id, { layout: nextLayout });
    if (!updated) {
      throw new MeshCallError("not_found", `Session not found: ${session_id}`, {
        retryable: false,
        details: { reason: "session_not_found", session_id },
      });
    }
    if (this.onSessionMetaChanged) {
      await this.onSessionMetaChanged(session_id);
    }
    return updated;
  }

  @mutates({
    description:
      "Atomically close one or more conversation side-panel tabs on the device and broadcast the updated tab list to all watching clients.",
    idempotent: true,
    input: {
      session_id: z.string().min(1),
      tab_ids: z.array(z.string().min(1)).min(1),
    },
    output: WorkbenchSessionMetaSchema,
  })
  async close_session_tabs(session_id: string, tab_ids: string[], ctx: RpcContext) {
    this.assertWriteAllowed(ctx);
    const existing = this.stateDb.getSessionMeta(session_id);
    if (!existing) {
      throw new MeshCallError("not_found", `Session not found: ${session_id}`, {
        retryable: false,
        details: { reason: "session_not_found", session_id },
      });
    }
    const nextLayout = applyCloseSessionTabs(existing.layout, tab_ids);
    const updated = this.stateDb.updateSessionMeta(session_id, { layout: nextLayout });
    if (!updated) {
      throw new MeshCallError("not_found", `Session not found: ${session_id}`, {
        retryable: false,
        details: { reason: "session_not_found", session_id },
      });
    }
    if (this.onSessionMetaChanged) {
      await this.onSessionMetaChanged(session_id);
    }
    return updated;
  }

  @mutates({
    description:
      "Atomically reorder conversation side-panel tabs on the device while preserving any concurrently opened tabs, and broadcast to all watching clients.",
    idempotent: true,
    input: {
      session_id: z.string().min(1),
      ordered_tab_ids: z.array(z.string().min(1)),
    },
    output: WorkbenchSessionMetaSchema,
  })
  async reorder_session_tabs(session_id: string, ordered_tab_ids: string[], ctx: RpcContext) {
    this.assertWriteAllowed(ctx);
    const existing = this.stateDb.getSessionMeta(session_id);
    if (!existing) {
      throw new MeshCallError("not_found", `Session not found: ${session_id}`, {
        retryable: false,
        details: { reason: "session_not_found", session_id },
      });
    }
    const nextLayout = applyReorderSessionTabs(existing.layout, ordered_tab_ids);
    const updated = this.stateDb.updateSessionMeta(session_id, { layout: nextLayout });
    if (!updated) {
      throw new MeshCallError("not_found", `Session not found: ${session_id}`, {
        retryable: false,
        details: { reason: "session_not_found", session_id },
      });
    }
    if (this.onSessionMetaChanged) {
      await this.onSessionMetaChanged(session_id);
    }
    return updated;
  }

  @mutates({
    description:
      "Rename a workbench session. The new title is stored in AA; `also_agent` (the default) additionally asks the agent to rename the conversation, falling back to AA-only when it cannot.",
    idempotent: true,
    input: {
      session_id: z.string().min(1),
      title: z.string().min(1),
      also_agent: z.boolean().optional(),
    },
    output: WorkbenchSessionMetaSchema,
  })
  async rename_session(session_id: string, title: string, also_agent: boolean | undefined, ctx: RpcContext) {
    this.assertWriteAllowed(ctx);
    const trimmed = title.trim();
    if (!trimmed) {
      throw new MeshCallError("invalid_argument", "Session title cannot be empty", { retryable: false });
    }
    if (this.onSessionRename) {
      await this.onSessionRename(session_id, trimmed, also_agent ?? true);
    } else {
      this.stateDb.setSessionCustomTitle(session_id, trimmed);
    }
    const updated = this.stateDb.getSessionMeta(session_id);
    if (!updated) {
      throw new MeshCallError("not_found", `Session not found: ${session_id}`, {
        retryable: false,
        details: { reason: "session_not_found", session_id },
      });
    }
    if (this.onSessionMetaChanged) {
      await this.onSessionMetaChanged(session_id);
    }
    return updated;
  }

  @mutates({
    description:
      "Move a workbench session into or out of the archived group. AA's archive is metadata only; `also_agent` additionally runs the agent's own archive action when the live session offers one.",
    idempotent: true,
    input: {
      session_id: z.string().min(1),
      archived: z.boolean(),
      also_agent: z.boolean().optional(),
    },
    output: WorkbenchSessionMetaSchema,
  })
  async set_session_archived(
    session_id: string,
    archived: boolean,
    also_agent: boolean | undefined,
    ctx: RpcContext,
  ) {
    this.assertWriteAllowed(ctx);
    if (this.onSessionArchive) {
      await this.onSessionArchive(session_id, archived, also_agent ?? false);
    } else {
      this.stateDb.updateSessionMeta(session_id, { archived });
    }
    const updated = this.stateDb.getSessionMeta(session_id);
    if (!updated) {
      throw new MeshCallError("not_found", `Session not found: ${session_id}`, {
        retryable: false,
        details: { reason: "session_not_found", session_id },
      });
    }
    if (this.onSessionMetaChanged) {
      await this.onSessionMetaChanged(session_id);
    }
    return updated;
  }

  @query({
    description: "List files and subdirectories in a directory on this device.",
    input: {
      dir_path: z.string().min(1),
      show_hidden: z.boolean().optional(),
    },
    output: FsListResponseSchema,
  })
  async fs_list(dir_path: string, show_hidden: boolean | undefined, _ctx: RpcContext) {
    try {
      return await fsList(dir_path, { showHidden: show_hidden ?? false });
    } catch (err) {
      throw toDeviceMeshCallError(err);
    }
  }

  @query({
    description:
      "Search this device for files and directories whose name contains the query, under a directory (bounded depth and result count; heavy folders such as node_modules and .git are skipped).",
    input: {
      cwd: z.string().min(1),
      query: z.string().min(1),
      max_results: z.number().int().positive().optional(),
    },
    output: FsSearchResponseSchema,
  })
  async fs_search(
    cwd: string,
    query: string,
    max_results: number | undefined,
    _ctx: RpcContext,
  ) {
    try {
      return await fsSearch(cwd, query, { maxResults: max_results });
    } catch (err) {
      throw toDeviceMeshCallError(err);
    }
  }

  @query({
    description:
      "Inspect basic metadata (type, size, mtime, and optional streaming SHA-256) for a path on this device without returning its contents.",
    input: {
      file_path: z.string().min(1),
      include_sha256: z.boolean().optional(),
    },
    output: FsStatResponseSchema,
  })
  async fs_stat(file_path: string, include_sha256: boolean | undefined, _ctx: RpcContext) {
    try {
      return await fsStat(file_path, { includeSha256: include_sha256 === true });
    } catch (err) {
      throw toDeviceMeshCallError(err);
    }
  }

  @query({
    description:
      "Read a regular file on this device (capped at 5 MiB per chunk, supporting offset_bytes for chunked downloads), returning UTF-8 text or base64 for binary files.",
    input: {
      file_path: z.string().min(1),
      max_bytes: z.number().int().positive().optional(),
      offset_bytes: z.number().int().nonnegative().optional(),
    },
    output: FsReadResponseSchema,
  })
  async fs_read(
    file_path: string,
    max_bytes: number | undefined,
    offset_bytes: number | undefined,
    _ctx: RpcContext,
  ) {
    try {
      return await fsRead(file_path, max_bytes, offset_bytes);
    } catch (err) {
      throw toDeviceMeshCallError(err);
    }
  }

  @mutates({
    description: "Atomically write UTF-8 or base64 content to a file path on this device.",
    input: {
      file_path: z.string().min(1),
      content: z.string(),
      encoding: z.enum(["utf8", "base64"]).optional(),
    },
    output: FsWriteResponseSchema,
  })
  async fs_write(
    file_path: string,
    content: string,
    encoding: "utf8" | "base64" | undefined,
    ctx: RpcContext,
  ) {
    this.assertClientOrMcpAllowed(ctx);
    try {
      return await fsWrite(file_path, content, encoding ?? "utf8");
    } catch (err) {
      throw toDeviceMeshCallError(err);
    }
  }

  @mutates({
    description: "Create a new directory on this device.",
    input: {
      dir_path: z.string().min(1),
      recursive: z.boolean().optional(),
    },
    output: FsMkdirResponseSchema,
  })
  async fs_mkdir(
    dir_path: string,
    recursive: boolean | undefined,
    ctx: RpcContext,
  ) {
    this.assertClientOrMcpAllowed(ctx);
    try {
      return await fsMkdir(dir_path, { recursive: recursive === true });
    } catch (err) {
      throw toDeviceMeshCallError(err);
    }
  }

  @query({
    description: "Inspect Git branch, tracking status, and working tree changes for a directory.",
    input: {
      cwd: z.string().min(1),
    },
    output: GitStatusResponseSchema,
  })
  async git_status(cwd: string, _ctx: RpcContext) {
    try {
      return await gitStatus(cwd);
    } catch (err) {
      throw toDeviceMeshCallError(err);
    }
  }

  @query({
    description:
      "Return a bounded unified Git diff for a repository, optionally scoped to a single file path or staged changes.",
    input: {
      cwd: z.string().min(1),
      file_path: z.string().min(1).optional(),
      staged: z.boolean().optional(),
    },
    output: GitDiffResponseSchema,
  })
  async git_diff(
    cwd: string,
    file_path: string | undefined,
    staged: boolean | undefined,
    _ctx: RpcContext,
  ) {
    try {
      return await gitDiff(cwd, {
        ...(file_path !== undefined ? { filePath: file_path } : {}),
        ...(staged !== undefined ? { staged } : {}),
      });
    } catch (err) {
      throw toDeviceMeshCallError(err);
    }
  }

  @mutates({
    description:
      "Save a base64-encoded attachment (up to 10 MiB decoded) with 0600 permissions inside <cwd>/.agents-anywhere/attachments when cwd is given, or under the Connector data directory.",
    input: {
      filename: z.string().min(1),
      data_base64: z.string(),
      session_id: z.string().min(1).optional(),
      cwd: z.string().min(1).optional(),
    },
    output: SavedFileResponseSchema,
  })
  async save_attachment(
    filename: string,
    data_base64: string,
    session_id: string | undefined,
    cwd: string | undefined,
    ctx: RpcContext,
  ) {
    this.assertWriteAllowed(ctx);
    try {
      return await saveAttachment(this.dataDir, {
        filename,
        dataBase64: data_base64,
        ...(session_id !== undefined ? { sessionId: session_id } : {}),
        ...(cwd !== undefined ? { cwd } : {}),
      });
    } catch (err) {
      throw toDeviceMeshCallError(err);
    }
  }

  @mutates({
    description:
      "Download a file from a cloud drive URL, optionally decrypt AES-256-GCM and verify SHA-256, and save with 0600 permissions under transfers.",
    destructive: false,
    input: {
      download_url: z.string().min(1),
      filename: z.string().min(1),
      sha256_hex: z.string().optional(),
      aes_gcm_key_base64url: z.string().optional(),
      iv_base64url: z.string().optional(),
      aad: z.string().optional(),
    },
    output: SavedFileResponseSchema,
  })
  async fetch_drive_file(
    download_url: string,
    filename: string,
    sha256_hex: string | undefined,
    aes_gcm_key_base64url: string | undefined,
    iv_base64url: string | undefined,
    aad: string | undefined,
    ctx: RpcContext,
  ) {
    this.assertWriteAllowed(ctx);
    try {
      return await fetchDriveFile(this.dataDir, {
        downloadUrl: download_url,
        filename,
        ...(sha256_hex !== undefined ? { sha256Hex: sha256_hex } : {}),
        ...(aes_gcm_key_base64url !== undefined
          ? { aesGcmKeyBase64Url: aes_gcm_key_base64url }
          : {}),
        ...(iv_base64url !== undefined ? { ivBase64Url: iv_base64url } : {}),
        ...(aad !== undefined ? { aad } : {}),
        signal: ctx.signal,
        ...(this.fetchImpl !== undefined ? { fetchImpl: this.fetchImpl } : {}),
      });
    } catch (err) {
      throw toDeviceMeshCallError(err);
    }
  }

  @mutates({
    description:
      "Upload a local regular file directly to a presigned cloud drive PUT URL and return its size, SHA-256, and ETag.",
    destructive: false,
    input: {
      file_path: z.string().min(1),
      upload_url: z.string().min(1),
      headers: z.record(z.string(), z.string()).optional(),
      file_id: z.string().min(1).max(128).optional(),
      expected_sha256: z.string().regex(/^[0-9a-f]{64}$/i).optional(),
    },
    output: PushedDriveFileResponseSchema,
  })
  async push_drive_file(
    file_path: string,
    upload_url: string,
    headers: Record<string, string> | undefined,
    file_id: string | undefined,
    expected_sha256: string | undefined,
    ctx: RpcContext,
  ) {
    this.assertClientOrMcpAllowed(ctx);
    const trimmedFileId = typeof file_id === "string" && file_id.trim() ? file_id.trim() : null;
    try {
      return await pushDriveFile({
        filePath: file_path,
        uploadUrl: upload_url,
        ...(headers !== undefined ? { headers } : {}),
        ...(expected_sha256 !== undefined ? { expectedSha256: expected_sha256 } : {}),
        ...(trimmedFileId && this.onDriveUploadProgressFn
          ? {
              onProgress: (progress) => {
                this.onDriveUploadProgressFn?.({
                  fileId: trimmedFileId,
                  transferredBytes: progress.transferredBytes,
                  totalBytes: progress.totalBytes,
                  bytesPerSecond: progress.bytesPerSecond,
                });
              },
            }
          : {}),
        signal: ctx.signal,
        ...(this.fetchImpl !== undefined ? { fetchImpl: this.fetchImpl } : {}),
      });
    } catch (err) {
      throw toDeviceMeshCallError(err);
    }
  }

  @query({
    description: "List paired E2E client public keys authorized for the active device profile.",
    output: PairedClientsListResponseSchema,
  })
  async list_paired_clients(_ctx: RpcContext) {
    const profileId = this.stateDb.getActiveProfileId();
    if (!profileId) {
      return { profile_id: null, clients: [] };
    }
    const records = this.stateDb.listPairedClients(profileId);
    return {
      profile_id: profileId,
      clients: records.map((r) => ({
        client_pub_key: r.clientPubKey,
        client_label: r.clientLabel,
        platform: r.platform,
        paired_at: r.pairedAt,
        last_seen_at: r.lastSeenAt,
        role: r.role,
        share_id: r.shareId,
        user_id: r.userId,
        user_display_name: r.userDisplayName,
      })),
    };
  }

  @mutates({
    description:
      "Revoke a paired E2E client public key from the active profile and notify runtime hooks to sever its live sessions.",
    destructive: true,
    input: {
      client_pub_key: z.string().min(1),
    },
    output: RevokePairedClientResponseSchema,
  })
  async revoke_paired_client(client_pub_key: string, ctx: RpcContext) {
    this.assertWriteAllowed(ctx);
    const profileId = this.stateDb.getActiveProfileId();
    const revoked = profileId
      ? this.stateDb.revokePairedClient(profileId, client_pub_key)
      : false;
    if (this.onRevokeClient) {
      await this.onRevokeClient(client_pub_key, profileId ?? "");
    }
    this.notifyPairedClientsChanged();
    return { client_pub_key, revoked };
  }

  // ── Remote host Desktop updates (owner-only) ───────────────────────────────────────────────────────────────────

  private async dispatchUpdateCommand(action: LocalAdminHostUpdateAction): Promise<DeviceRemoteUpdateState> {
    if (!this.onRemoteUpdateCommandFn) {
      throw new MeshCallError(
        "failed_precondition",
        "Remote updates require Agents Anywhere Desktop on this device",
        { retryable: false, details: { reason: "remote_update_unsupported" } },
      );
    }
    return await this.onRemoteUpdateCommandFn(action);
  }

  @query({
    description:
      "Read the attached Desktop host's current update state and download progress (owner-only; returns supported=false on standalone CLI devices).",
    output: DeviceRemoteUpdateStateSchema,
  })
  async get_update_state(ctx: RpcContext) {
    this.assertOwnerWriteAllowed(ctx, "get_update_state");
    return this.buildUpdateState();
  }

  @mutates({
    description: "Ask the attached Desktop host to check for application updates (owner-only).",
    idempotent: true,
    output: DeviceRemoteUpdateStateSchema,
  })
  async check_update(ctx: RpcContext) {
    this.assertOwnerWriteAllowed(ctx, "check_update");
    return this.dispatchUpdateCommand("check");
  }

  @mutates({
    description:
      "Trigger a remote update on the attached Desktop host: checks if needed and starts downloading the installer (owner-only).",
    idempotent: true,
    output: DeviceRemoteUpdateStateSchema,
  })
  async start_update(ctx: RpcContext) {
    this.assertOwnerWriteAllowed(ctx, "start_update");
    return this.dispatchUpdateCommand("start");
  }

  @mutates({
    description: "Cancel an in-progress update download on the attached Desktop host (owner-only).",
    idempotent: true,
    output: DeviceRemoteUpdateStateSchema,
  })
  async cancel_update(ctx: RpcContext) {
    this.assertOwnerWriteAllowed(ctx, "cancel_update");
    return this.dispatchUpdateCommand("cancel");
  }

  @mutates({
    description:
      "Restart the attached Desktop host into the already-downloaded latest version (owner-only; responds before the host quits).",
    output: DeviceInstallUpdateResponseSchema,
  })
  async install_update(ctx: RpcContext) {
    this.assertOwnerWriteAllowed(ctx, "install_update");
    const state = await this.dispatchUpdateCommand("install");
    return { accepted: true as const, state };
  }

  // ── Remote Orches CLI & Agent Skill setup (owner-only; denied to collaborators, MCP, and control plane) ──

  @query({
    description:
      "Inspect `orches` / `anywhere-cli` PATH shim installation and bundled Agent Skill sync status on this device (owner-only).",
    output: OrchesSetupStatusSchema,
  })
  async get_orches_setup_status(ctx: RpcContext): Promise<OrchesSetupStatus> {
    this.assertOwnerWriteAllowed(ctx, "get_orches_setup_status");
    if (this.inFlightOrchesStatus) {
      return this.inFlightOrchesStatus;
    }
    const probe = (async () => {
      try {
        return await getOrchesSetupStatus(this.getOrchesInstallerOptionsFn?.());
      } catch (err) {
        throw toDeviceMeshCallError(err);
      }
    })().finally(() => {
      if (this.inFlightOrchesStatus === probe) {
        this.inFlightOrchesStatus = null;
      }
    });
    this.inFlightOrchesStatus = probe;
    return probe;
  }

  @mutates({
    description:
      "Install or update managed `orches` and `anywhere-cli` PATH shims on this device without overwriting non-managed binaries (owner-only).",
    idempotent: true,
    output: OrchesCliInstallResponseSchema,
  })
  async install_orches_cli(ctx: RpcContext): Promise<OrchesCliInstallResponse> {
    this.assertOwnerWriteAllowed(ctx, "install_orches_cli");
    return this.runSerializedOrchesSetup(async () => {
      try {
        return await installOrchesCli(this.getOrchesInstallerOptionsFn?.());
      } catch (err) {
        throw toDeviceMeshCallError(err);
      }
    });
  }

  @mutates({
    description:
      "Remove managed `orches` and `anywhere-cli` PATH shims previously installed by Agents Anywhere on this device (owner-only).",
    idempotent: true,
    output: OrchesCliInstallResponseSchema,
  })
  async uninstall_orches_cli(ctx: RpcContext): Promise<OrchesCliInstallResponse> {
    this.assertOwnerWriteAllowed(ctx, "uninstall_orches_cli");
    return this.runSerializedOrchesSetup(async () => {
      try {
        return await uninstallOrchesCli(this.getOrchesInstallerOptionsFn?.());
      } catch (err) {
        throw toDeviceMeshCallError(err);
      }
    });
  }

  @mutates({
    description:
      "Install or update the bundled `agents-anywhere` Agent Skill across detected or explicitly requested agent skill directories on this device (owner-only).",
    idempotent: true,
    input: {
      targets: z.array(z.string().min(1).max(32)).max(32).optional(),
    },
    output: OrchesSkillInstallResponseSchema,
  })
  async install_orches_skills(
    targets: string[] | undefined,
    ctx: RpcContext,
  ): Promise<OrchesSkillInstallResponse> {
    this.assertOwnerWriteAllowed(ctx, "install_orches_skills");
    return this.runSerializedOrchesSetup(async () => {
      try {
        return await installOrchesSkillsOnHost(this.getOrchesInstallerOptionsFn?.(), targets);
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("Unknown skill target")) {
          throw new MeshCallError("invalid_argument", err.message, {
            retryable: false,
            details: { field: "targets", reason: "unknown_skill_target" },
          });
        }
        throw toDeviceMeshCallError(err);
      }
    });
  }

  // ── 1-hop LAN / Cloud-Account jump relay (local Desktop UI, owner Cloud tunnel, and direct hop=0 LanMesh clients) ──

  private resolveRelayHostDeviceId(caller: CallerIdentity): string {
    if (caller.surface === "lan") {
      return this.stateDb.getOrCreateLanIdentity().deviceId;
    }
    const activeProfileId = this.stateDb.getActiveProfileId();
    const binding = activeProfileId ? this.stateDb.getProfile(activeProfileId)?.binding ?? null : null;
    return binding?.deviceId ?? this.stateDb.getMachineId();
  }

  private assertLanRelayCaller(
    ctx: RpcContext,
    methodName: string,
    peerDeviceId?: string,
  ): { caller: CallerIdentity; forwardHop: number } {
    const caller = this.resolveCaller(ctx);
    if (caller.kind === "mcp" || caller.kind === "control_plane") {
      throw mcpForbiddenError("aa.v3.Device");
    }
    if (caller.surface === "remote") {
      if (caller.role === "collaborator") {
        throw collaboratorForbiddenError("aa.v3.Device", methodName);
      }
      const lanSettings = this.stateDb.getLanSettings();
      if (!lanSettings.allowJumpRelay) {
        throw lanRelayNotPermittedError("lan_relay_disabled", "Remote access to local direct devices is disabled on this host");
      }
      if (peerDeviceId !== undefined) {
        const peer = this.stateDb.getLanPeer(peerDeviceId);
        if (!peer || !peer.allowRelay) {
          throw lanRelayNotPermittedError(
            "lan_relay_disabled",
            "Remote access is not enabled for the requested local direct device",
          );
        }
      }
      return { caller, forwardHop: 1 };
    }
    if (caller.surface === "lan") {
      if ((caller.lanHop ?? 0) >= 1) {
        throw lanRelayHopLimitError();
      }
      const lanSettings = this.stateDb.getLanSettings();
      if (!lanSettings.allowJumpRelay) {
        throw lanRelayNotPermittedError("lan_relay_disabled", "Jump-host relay is disabled on this device");
      }
      if (peerDeviceId !== undefined) {
        const peer = this.stateDb.getLanPeer(peerDeviceId);
        if (!peer || !peer.allowRelay) {
          throw lanRelayNotPermittedError(
            "lan_relay_disabled",
            "Jump-host relay is not enabled for the requested LAN peer",
          );
        }
      }
      return { caller, forwardHop: 1 };
    }
    // surface === "local": machine's own Desktop UI directly reaching its paired LAN peers (hop 0)
    return { caller, forwardHop: 0 };
  }

  @query({
    description:
      "List local direct peers added on this machine (local Desktop UI & remote owner with include_disabled=true see all; remote owner default and direct hop=0 LAN clients see only relay-enabled peers; collaborators, MCP, and chained hop>=1 callers are always rejected).",
    input: {
      include_disabled: z.boolean().optional(),
    },
    output: LanListPeersResponseSchema,
  })
  async lan_list_peers(
    include_disabled: boolean | undefined,
    ctx: RpcContext,
  ): Promise<{ peers: LanRelayedPeerInfo[] }> {
    const caller = this.resolveCaller(ctx);
    if (caller.kind === "mcp" || caller.kind === "control_plane") {
      throw mcpForbiddenError("aa.v3.Device");
    }
    const relayHostDeviceId = this.resolveRelayHostDeviceId(caller);
    if (caller.surface === "remote") {
      if (caller.role === "collaborator") {
        throw collaboratorForbiddenError("aa.v3.Device", "lan_list_peers");
      }
      if (include_disabled === true) {
        return {
          peers: this.lanPeers ? this.lanPeers.listRelayedPeers({ includeDisabled: true, relayHostDeviceId }) : [],
        };
      }
      if (!this.stateDb.getLanSettings().allowJumpRelay) {
        return { peers: [] };
      }
      return {
        peers: this.lanPeers ? this.lanPeers.listRelayedPeers({ includeDisabled: false, relayHostDeviceId }) : [],
      };
    }
    if (caller.surface === "lan") {
      if ((caller.lanHop ?? 0) >= 1) {
        throw lanRelayHopLimitError();
      }
      if (!this.stateDb.getLanSettings().allowJumpRelay) {
        return { peers: [] };
      }
      return {
        peers: this.lanPeers ? this.lanPeers.listRelayedPeers({ includeDisabled: false, relayHostDeviceId }) : [],
      };
    }
    return {
      peers: this.lanPeers
        ? this.lanPeers.listRelayedPeers({ includeDisabled: include_disabled !== false, relayHostDeviceId })
        : [],
    };
  }

  @mutates({
    description:
      "Toggle whether other devices may remotely access a local direct peer through this host (owner-only: local Desktop UI or remote cloud owner; never exposed to collaborators, MCP, or LAN-only clients).",
    idempotent: true,
    input: {
      peer_device_id: z.string().min(1),
      allow_relay: z.boolean(),
    },
    output: LanSetPeerRelayResponseSchema,
  })
  async lan_set_peer_relay(
    peer_device_id: string,
    allow_relay: boolean,
    ctx: RpcContext,
  ): Promise<{ peer: LanRelayedPeerInfo }> {
    const caller = this.resolveCaller(ctx);
    if (caller.kind === "mcp" || caller.kind === "control_plane") {
      throw mcpForbiddenError("aa.v3.Device");
    }
    if (caller.surface === "lan") {
      throw lanScopeForbiddenError("aa.v3.Device", "lan_set_peer_relay");
    }
    if (caller.surface === "remote" && caller.role === "collaborator") {
      throw collaboratorForbiddenError("aa.v3.Device", "lan_set_peer_relay");
    }
    if (!this.lanPeers) {
      throw new MeshCallError("unimplemented", "LAN peer pool is not configured", { retryable: false });
    }
    const peer = this.lanPeers.setPeerAllowRelay(peer_device_id, allow_relay, this.resolveRelayHostDeviceId(caller));
    return { peer };
  }

  @mutates({
    description:
      "Forward a unary business RPC to a directly paired LAN peer (strictly 1 hop; never chains relay/admin/cloud methods).",
    idempotent: false,
    input: {
      peer_device_id: z.string().min(1),
      service: z.string().min(1),
      method: z.string().min(1),
      payload: z.record(z.string(), z.unknown()).optional(),
      timeout_ms: z.number().int().min(500).max(300_000).optional(),
    },
    output: LanRelayPayloadSchema,
  })
  async lan_relay_unary(
    peer_device_id: string,
    serviceName: string,
    methodName: string,
    payload: Record<string, unknown> | undefined,
    timeout_ms: number | undefined,
    ctx: RpcContext,
  ): Promise<{ payload: Record<string, unknown> }> {
    const { forwardHop } = this.assertLanRelayCaller(ctx, "lan_relay_unary", peer_device_id);
    if (!this.lanPeers) {
      throw new MeshCallError("unimplemented", "LAN peer pool is not configured", { retryable: false });
    }
    const result = await this.lanPeers.relayUnary({
      peerDeviceId: peer_device_id,
      service: serviceName,
      method: methodName,
      payload: payload ?? {},
      hop: forwardHop,
      ...(timeout_ms !== undefined ? { timeoutMs: timeout_ms } : {}),
      callerMetadata: ctx.metadata,
      signal: ctx.signal,
    });
    return {
      payload:
        result && typeof result === "object" && !Array.isArray(result)
          ? (result as Record<string, unknown>)
          : { value: result },
    };
  }

  @stream({
    description:
      "Forward a server-streaming business RPC to a directly paired LAN peer (strictly 1 hop; never chains relay/admin/cloud methods).",
    input: {
      peer_device_id: z.string().min(1),
      service: z.string().min(1),
      method: z.string().min(1),
      payload: z.record(z.string(), z.unknown()).optional(),
    },
    output: LanRelayPayloadSchema,
  })
  async *lan_relay_stream(
    peer_device_id: string,
    serviceName: string,
    methodName: string,
    payload: Record<string, unknown> | undefined,
    ctx: RpcContext,
  ): AsyncIterable<{ payload: Record<string, unknown> }> {
    const { forwardHop } = this.assertLanRelayCaller(ctx, "lan_relay_stream", peer_device_id);
    if (!this.lanPeers) {
      throw new MeshCallError("unimplemented", "LAN peer pool is not configured", { retryable: false });
    }
    for await (const item of this.lanPeers.relayStream({
      peerDeviceId: peer_device_id,
      service: serviceName,
      method: methodName,
      payload: payload ?? {},
      hop: forwardHop,
      callerMetadata: ctx.metadata,
      signal: ctx.signal,
    })) {
      yield {
        payload:
          item && typeof item === "object" && !Array.isArray(item)
            ? (item as Record<string, unknown>)
            : { value: item },
      };
    }
  }

  @mutates({
    description:
      "Attach interactively to a terminal on a directly paired LAN peer over a 1-hop relayed duplex stream.",
    reason: "Interactive terminal I/O requires concurrent low-latency interleaving of input and PTY output frames.",
    destructive: false,
    input: {
      peer_device_id: z.string().min(1),
      terminal_id: z.string().min(1),
      mode: AttachModeSchema.optional(),
      cols: z.number().int().min(1).max(1000).optional(),
      rows: z.number().int().min(1).max(1000).optional(),
      resume_seq: z.number().int().nonnegative().optional(),
      label: z.string().max(80).optional(),
    },
    streamInput: LanRelayTerminalInputFrameSchema,
    streamOutput: LanRelayTerminalOutputFrameSchema,
  })
  async lan_relay_terminal_attach(
    peer_device_id: string,
    terminal_id: string,
    mode: AttachMode | undefined,
    cols: number | undefined,
    rows: number | undefined,
    resume_seq: number | undefined,
    label: string | undefined,
    channel: DuplexChannel<
      z.infer<typeof LanRelayTerminalInputFrameSchema>,
      z.infer<typeof LanRelayTerminalOutputFrameSchema>
    >,
    ctx: RpcContext,
  ): Promise<void> {
    const { forwardHop } = this.assertLanRelayCaller(ctx, "lan_relay_terminal_attach", peer_device_id);
    if (!this.lanPeers) {
      throw new MeshCallError("unimplemented", "LAN peer pool is not configured", { retryable: false });
    }
    await this.lanPeers.relayTerminalAttach({
      peerDeviceId: peer_device_id,
      request: {
        terminal_id,
        ...(mode !== undefined ? { mode } : {}),
        ...(cols !== undefined ? { cols } : {}),
        ...(rows !== undefined ? { rows } : {}),
        ...(resume_seq !== undefined ? { resume_seq } : {}),
        ...(label !== undefined ? { label } : {}),
      },
      hop: forwardHop,
      callerMetadata: ctx.metadata,
      channel,
      signal: ctx.signal,
    });
  }

  @query({
    description:
      "Export filtered conversation context Markdown directly on this device host with smart adaptive turn stops.",
    input: {
      session_id: z.string().min(1),
      max_turns: z.number().int().nonnegative().optional(),
      include_metadata: z.boolean().optional(),
      include_user_attachments: z.boolean().optional(),
      include_thinking: z.boolean().optional(),
      include_plans: z.boolean().optional(),
      include_compactions: z.boolean().optional(),
      include_tools: z.boolean().optional(),
      tool_detail: ExportToolDetailSchema.optional(),
      max_tool_chars: z.number().int().nonnegative().optional(),
      tool_categories: ExportToolCategoriesSchema.optional(),
    },
    output: ExportSessionContextResponseSchema,
  })
  async export_session_context(
    session_id: string,
    max_turns: number | undefined,
    include_metadata: boolean | undefined,
    include_user_attachments: boolean | undefined,
    include_thinking: boolean | undefined,
    include_plans: boolean | undefined,
    include_compactions: boolean | undefined,
    include_tools: boolean | undefined,
    tool_detail: ExportSessionContextRequest["tool_detail"],
    max_tool_chars: number | undefined,
    tool_categories: ExportSessionContextRequest["tool_categories"],
    ctx: RpcContext,
  ) {
    const caller = this.assertWriteAllowed(ctx);
    if (!this.onExportSessionContext) {
      throw new MeshCallError("unimplemented", "Session context export is unavailable on this host.", {
        retryable: false,
      });
    }
    const info = this.buildInfo(caller);
    return this.onExportSessionContext(
      {
        session_id,
        ...(max_turns !== undefined ? { max_turns } : {}),
        ...(include_metadata !== undefined ? { include_metadata } : {}),
        ...(include_user_attachments !== undefined ? { include_user_attachments } : {}),
        ...(include_thinking !== undefined ? { include_thinking } : {}),
        ...(include_plans !== undefined ? { include_plans } : {}),
        ...(include_compactions !== undefined ? { include_compactions } : {}),
        ...(include_tools !== undefined ? { include_tools } : {}),
        ...(tool_detail !== undefined ? { tool_detail } : {}),
        ...(max_tool_chars !== undefined ? { max_tool_chars } : {}),
        ...(tool_categories !== undefined ? { tool_categories } : {}),
      },
      info.device_name,
      { signal: ctx.signal },
    );
  }

  @stream({
    description:
      "Stream live device state updates: an initial snapshot of device info, persistent projects, and (for owners) remote update state, followed by coalesced settings_updated, projects_updated, paired_clients_updated, and update_updated events.",
    output: DeviceWatchEventSchema,
  })
  async *watch(ctx: RpcContext) {
    const caller = this.assertWriteAllowed(ctx);
    const isCollaborator = caller.role === "collaborator";
    const isLan = caller.surface === "lan";
    if (ctx.signal.aborted) return;
    const watcher: DeviceWatcher = {
      settingsDirty: false,
      projectsDirty: false,
      pairedClientsDirty: false,
      updateDirty: false,
      wake: null,
    };
    this.watchers.add(watcher);
    const onAbort = () => {
      const wake = watcher.wake;
      watcher.wake = null;
      wake?.();
    };
    ctx.signal.addEventListener("abort", onAbort, { once: true });
    try {
      yield {
        type: "snapshot" as const,
        info: this.buildInfo(caller),
        projects: this.stateDb.listProjects({ includeArchived: true }),
        ...(!isCollaborator && !isLan ? { update: this.buildUpdateState() } : {}),
      };
      while (!ctx.signal.aborted) {
        if (watcher.settingsDirty) {
          watcher.settingsDirty = false;
          yield { type: "settings_updated" as const, info: this.buildInfo(caller) };
          continue;
        }
        if (watcher.projectsDirty) {
          watcher.projectsDirty = false;
          yield {
            type: "projects_updated" as const,
            projects: this.stateDb.listProjects({ includeArchived: true }),
          };
          continue;
        }
        if (watcher.pairedClientsDirty) {
          watcher.pairedClientsDirty = false;
          if (!isCollaborator && !isLan) {
            yield {
              type: "paired_clients_updated" as const,
              paired_clients: this.buildPairedClients(),
            };
          }
          continue;
        }
        if (watcher.updateDirty) {
          watcher.updateDirty = false;
          if (!isCollaborator) {
            yield {
              type: "update_updated" as const,
              update: this.buildUpdateState(),
            };
          }
          continue;
        }
        await new Promise<void>((resolve) => {
          watcher.wake = resolve;
        });
      }
    } finally {
      this.watchers.delete(watcher);
      ctx.signal.removeEventListener("abort", onAbort);
    }
  }
}
