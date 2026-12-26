// Shared interfaces, domain RPC host contract, and re-exported protocol types for `lib/mesh/tunnel/*`.

import type { MeshCallRpc, RpcDuplex } from "meshcall/web"

import type { AapSessionBridgeState } from "@/lib/aap/timeline-adapter"
import type { AgentDescriptor, CommandInvocation, SelectionValue } from "@/lib/aap/web-client"
import type {
  AgentConfigModelSpec,
  InstallAgentResponse,
  ProfileEndpointInput,
  SignInResult,
} from "@/lib/generated/agents"
import type {
  DeviceInfo,
  DeviceLoadSample,
  DeviceWatchEvent,
  FsListResponse,
  FsReadResponse,
  FsWriteResponse,
  LanRelayedPeerInfo,
  ProjectRecord,
  WorkbenchSessionMeta,
} from "@/lib/generated/device"
import type { LogEntry, LogsListResponse } from "@/lib/generated/logs"
import type { ControlPlaneClient } from "@/lib/mesh/control-client"
import type {
  ListeningPortInfo,
  ListeningPortsResponse,
  PreviewEvent,
  PreviewInfo,
  PreviewListResponse,
} from "@/lib/generated/previews"
import type { DesktopLocalConnection } from "@/lib/platform/desktop"
import type {
  DeviceMode,
  DeviceRecord,
  ProviderApiFormat,
  TerminalAttachRequest,
  TerminalInputFrame,
  TerminalOutputFrame,
} from "@/lib/types/v3"
import type { PanelTabSpec } from "@/lib/workbench/panel-tabs"

export type {
  AgentDescriptor,
  DeviceInfo,
  DeviceLoadSample,
  DeviceWatchEvent,
  FsListResponse,
  FsReadResponse,
  FsWriteResponse,
  InstallAgentResponse,
  LanRelayedPeerInfo,
  ListeningPortInfo,
  ListeningPortsResponse,
  LogEntry,
  LogsListResponse,
  PreviewEvent,
  PreviewInfo,
  PreviewListResponse,
  ProjectRecord,
  SignInResult,
  TerminalAttachRequest,
  TerminalInputFrame,
  TerminalOutputFrame,
  WorkbenchSessionMeta,
}

export interface LocalTunnelProvider {
  getConnection: () => DesktopLocalConnection | null
  refreshConnection: () => Promise<DesktopLocalConnection | null>
}

export interface BridgeTunnelTransport {
  createRpc: (device: TunnelDeviceTarget) => MeshCallRpc
  attachTerminal: (
    device: TunnelDeviceTarget,
    request: TerminalAttachRequest,
    signal?: AbortSignal
  ) => Promise<RpcDuplex<TerminalInputFrame, TerminalOutputFrame>>
}

export type TunnelDeviceRef = Pick<DeviceRecord, "id" | "mode_hint" | "presence">

export type TunnelDeviceNamedRef = TunnelDeviceRef & { name?: string }

export type TunnelDeviceTarget = TunnelDeviceRef & {
  e2e_public_key_hint?: string | null
  is_lan?: boolean
  lan_via_cloud?: boolean
  lan_relay_host_id?: string | null
}

export interface PooledTunnel {
  deviceId: string
  mode: DeviceMode | "local" | "lan" | "bridge"
  tunnelId: string
  expiresAtMs: number
  mesh: MeshCallRpc
  pinnedPub?: string
}

export interface RawTunnelHandle {
  mesh: MeshCallRpc
  handleStreamError: (err: unknown) => Promise<never>
}

export interface PendingSasPairing {
  deviceId: string
  nonceC: Uint8Array
  clientPub: string
}

/**
 * Narrow pairing host supplied by `DeviceTunnelManager` to `sas-pairing.ts` so the 4-stage
 * Commit-Reveal SAS handshake and Noise_IK verification stay decoupled from pool internals.
 */
export interface SasPairingHost {
  readonly accountId: string
  readonly control: ControlPlaneClient | null
  readonly pendingPairings: Map<string, PendingSasPairing>
  isClosed(): boolean
  closeDevice(deviceId: string): Promise<void>
  bumpDeviceGen(deviceId: string): number
  getDeviceGen(deviceId: string): number | undefined
  createRemoteTunnelSource(
    deviceId: string,
    initialCredential: string,
    getPooled: () => PooledTunnel | null,
    e2eKey?: string
  ): () => Promise<string>
  setPooledTunnel(deviceId: string, pooled: PooledTunnel): void
}

export interface WithRefreshOptions {
  /**
   * Controls whether `withRefresh` may refresh the tunnel and replay `fn` if a tunnel-refreshable
   * error occurs after an RPC was already dispatched:
   * - `"auto"` (default): replay only if every dispatched RPC carried `idempotent: true` or a
   *   non-empty `idempotencyKey`.
   * - `"never"`: never replay once any RPC has been dispatched (only retries pre-dispatch tunnel
   *   open / HTTP 401 handshake failures, and evicts broken expiring tunnels before rethrowing).
   * - `"always"`: caller guarantees the callback is read-only / idempotent and safe to replay.
   */
  retryAfterDispatch?: "auto" | "always" | "never"
}

/**
 * Lightweight transport host supplied by `DeviceTunnelManager` to per-domain RPC facades so
 * `lib/mesh/tunnel/*` modules stay decoupled from tunnel pool / reconnect / pairing internals
 * without circular imports.
 */
export interface TunnelRpcHost {
  withRefresh<T>(
    device: TunnelDeviceTarget,
    fn: (mesh: MeshCallRpc) => Promise<T>,
    options?: WithRefreshOptions
  ): Promise<T>
  streamWithRefresh<T>(
    device: TunnelDeviceTarget,
    open: (mesh: MeshCallRpc) => AsyncIterable<T>,
    signal?: AbortSignal
  ): AsyncGenerator<T, void, void>
  openRawTunnel(device: TunnelDeviceTarget): Promise<RawTunnelHandle>
  readonly bridgeTransport?: BridgeTunnelTransport
  readonly sessionBridges: Map<string, AapSessionBridgeState>
  bridgeKey(deviceId: string, sessionId: string): string
}

export interface PrepareSessionPayload {
  agent: string
  cwd?: string
  draft_selections?: Record<string, SelectionValue>
}

export interface CreateSessionPayload {
  agent: string
  cwd?: string
  config?: Record<string, SelectionValue>
  prepared_id?: string
  initial_send?: {
    client_msg_id: string
    content?: string
    command?: CommandInvocation
    delivery?: "auto" | "steer" | "queue"
    attachments?: { path: string; name?: string; mime?: string; size?: number }[]
    file_refs?: { path: string; label?: string; start_line?: number; end_line?: number }[]
  }
}

export interface ListMessagesParams {
  id: string
  before_seq?: number
  limit?: number
}

export interface SendMessagePayload {
  id: string
  client_msg_id: string
  content?: string
  command?: CommandInvocation
  delivery?: "auto" | "steer" | "queue"
  attachments?: { path: string; name?: string; mime?: string; size?: number }[]
  file_refs?: { path: string; label?: string; start_line?: number; end_line?: number }[]
}

export interface SendMessageResult {
  message_id: string
  session_id: string
  delivered: "started" | "steered" | "queued"
}

export interface InteractSessionPayload {
  session_id: string
  interaction_id: string
  action_id: string
  input?: unknown
}

export interface SessionTabFallbackOptions {
  fallbackTabs?: readonly PanelTabSpec[]
}

export interface OpenSessionTabOptions extends SessionTabFallbackOptions {
  insertAfterId?: string
  index?: number
  replaceTabId?: string
}

export interface SearchFilesResult {
  root: string
  entries: { name: string; path: string; is_dir: boolean; size: number }[]
  truncated: boolean
}

export interface StatFileResult {
  path: string
  name: string
  kind: "dir" | "file" | "symlink" | "other"
  is_dir: boolean
  is_file: boolean
  size: number
  mtime: string
  sha256: string | null
}

export interface GitStatusResult {
  is_repo: boolean
  branch: string | null
  clean: boolean
  staged: string[]
  modified: string[]
  untracked: string[]
  conflicted: string[]
  [k: string]: unknown
}

export interface GitDiffResult {
  is_repo: boolean
  diff?: string
  truncated?: boolean
  bytes?: number
}

export interface SaveAttachmentPayload {
  name: string
  base64: string
  mime?: string
  session_id?: string
  cwd?: string
}

export interface SaveAttachmentResult {
  id: string
  path: string
  name: string
  mime: string
  size: number
}

export interface FetchDriveFilePayload {
  session_id: string
  file_id: string
  name: string
  mime?: string
  sha256?: string
  file_key?: string
  download_url?: string
  iv_base64url?: string
  aad?: string
}

export interface FetchDriveFileResult {
  path: string
  name: string
  mime: string
  size: number
}

export interface PushDriveFilePayload {
  filePath: string
  uploadUrl: string
  headers?: Record<string, string>
  fileId?: string
  expectedSha256?: string
}

export interface PushDriveFileResult {
  path: string
  size_bytes: number
  sha256: string
  etag: string | null
}

export interface CreateTerminalOptions {
  cwd?: string
  shell?: string
  args?: string[]
  cols?: number
  rows?: number
  title?: string
}

export interface ListLogsParams {
  limit?: number
  before_seq?: number
  min_level?: "debug" | "info" | "warn" | "error"
  source?: string
}

export interface WatchLogsParams {
  tail?: number
  after_seq?: number
  min_level?: "debug" | "info" | "warn" | "error"
  source?: string
}

export interface OpenPreviewParams {
  local_port: number
  local_host?: string
  visibility?: "private" | "public"
  ttl_minutes?: number
  title?: string
}

export interface UpdatePreviewParams {
  preview_id: string
  visibility?: "private" | "public"
  title?: string
}

export interface UpsertLocalProfileInput {
  id?: string
  name: string
  default_api_key?: string | null
  endpoints: ProfileEndpointInput[]
  models?: AgentConfigModelSpec[]
}

export interface AgentConfigMutationInput {
  profile_id?: string | null
  profile_name?: string | null
  base_url?: string | null
  api_key?: string | null
  api_format?: ProviderApiFormat | null
  endpoints?: ProfileEndpointInput[] | null
  models?: AgentConfigModelSpec[] | null
  default_model?: string | null
  vendors?:
    | ("anthropic" | "openai" | "google" | "deepseek" | "moonshot" | "minimax" | "qwen" | "zhipu" | "other")[]
    | null
  model_ids?: string[] | null
  best_only?: boolean
}
