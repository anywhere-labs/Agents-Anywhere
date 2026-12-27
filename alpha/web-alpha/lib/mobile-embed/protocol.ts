// `aa.native/3` shared protocol types & security validators.
// Single source of truth on the Web side, 100% aligned with:
//   - `docs/v3/mobile-bridge-v3.md`
//   - `ios-v3/Packages/AAClientCore/Sources/AAClientCore/Bridge/NativeWebBridge.swift`
//   - `android-v3` `:core` `BridgeProtocol`

import type { AapSnapshot, AapWatchEvent, TimelineSlice } from "@/lib/aap/web-client"
import type { DeviceRecord } from "@/lib/types/v3"

export const BRIDGE_PROTOCOL_VERSION = 3 as const
export const BRIDGE_PROTOCOL_ID = "aa.native/3" as const
export const MOBILE_EMBED_BUNDLE_VERSION = "3.0.0"

export const ALLOWED_BRIDGE_SERVICES = new Set<string>([
  "aap.v1.Agents",
  "aap.v1.Sessions",
  "aa.v3.Agents",
  "aa.v3.Device",
  "aa.v3.Terminals",
  "aa.v3.Logs",
  "aa.v3.Previews",
])

export const ALLOWED_HTTP_METHODS = new Set<string>([
  "GET",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "HEAD",
])

export const FORBIDDEN_HTTP_HEADERS = new Set<string>(["authorization", "host", "cookie"])

export function isAllowedBridgeService(service: string): boolean {
  return ALLOWED_BRIDGE_SERVICES.has(service)
}

/**
 * Validates that `rawPath` is strictly relative to the native host's `serverUrl`
 * (starts with single `/`, no scheme, no `//`, no `..` traversal, no control bytes).
 */
export function validateBridgeRelativePath(rawPath: string): string {
  const trimmed = rawPath.trim()
  for (let i = 0; i < rawPath.length; i++) {
    const code = rawPath.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) {
      throw new Error(`Invalid control character in bridge HTTP path: ${rawPath}`)
    }
  }
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.includes("://")) {
    throw new Error(`Bridge HTTP path must be strictly relative: ${rawPath}`)
  }
  const qIndex = trimmed.indexOf("?")
  const pathOnly = qIndex >= 0 ? trimmed.slice(0, qIndex) : trimmed
  const segments = pathOnly.split("/")
  if (segments.some((seg) => seg === "..")) {
    throw new Error(`Bridge HTTP path must not contain path traversal: ${rawPath}`)
  }
  return trimmed
}

// ── Shared Types ───────────────────────────────────────────────────────────────────────────────────────────────

export interface BridgeInsets {
  top: number
  bottom: number
  left: number
  right: number
}

export type BridgeColorScheme = "light" | "dark"

export interface BridgeTheme {
  scheme: BridgeColorScheme
  insets: BridgeInsets
  font_scale: number
  reduce_motion: boolean
  high_contrast: boolean
}

export type BridgeRouteKind = "chat" | "device" | "device_settings" | "drive" | "orches" | "panel" | "providers"

export type DeviceSettingsSection = "general" | "lan" | "permissions" | "encryption" | "sharing" | "plugins" | "hidden"

export interface BridgeRoute {
  kind: BridgeRouteKind
  device_id?: string
  session_id?: string
  tab?: string
  path?: string
  slot_id?: string
  terminal_id?: string
  readonly?: boolean
  encrypted?: boolean
  paired?: boolean
  me?: string
  user_id?: string
  /** True when the active device is shared with the current user (collaborator view). */
  is_shared?: boolean
  /** Display name of the device owner when `is_shared` is true. */
  shared_owner_name?: string
  devices?: DeviceRecord[]
  /** Device IDs already paired for E2EE on this native client (used by multi-device routes like `orches`). */
  paired_device_ids?: string[]
  /** Optional web workbench origin resolved by the native host (e.g. for "Open Device in Browser"). */
  web_origin?: string
}

export interface NativeBarAction {
  id: string
  label: string
  symbol: string
  destructive?: boolean
  disabled?: boolean
}

export interface NativeMenuOption {
  id: string
  label: string
  symbol?: string
  destructive?: boolean
  disabled?: boolean
}

export type HapticKind = "light" | "medium" | "selection" | "success" | "warning" | "error"
export type ToastTone = "default" | "success" | "info" | "warning" | "error"

// ── Native → Web Messages ──────────────────────────────────────────────────────────────────────────────────────

export interface BatchMessage {
  v: 3
  type: "batch"
  messages: NativeToWebMessage[]
}

export interface HelloMessage {
  v: 3
  type: "hello"
  /** Optional list of bridge features supported by the native host shell (e.g. `"rpc.unary.cancel"`, `"http.cancel"`). */
  host_capabilities?: string[]
}

export interface ChromeThemeMessage extends BridgeTheme {
  v: 3
  type: "chrome.theme"
  /** Optional list of bridge features supported by the native host shell (e.g. `"nav.open_route"`). */
  host_capabilities?: string[]
}

export interface ChromeLocaleMessage {
  v: 3
  type: "chrome.locale"
  locale: string
}

export interface ChromePrefsMessage {
  v: 3
  type: "chrome.prefs"
  detail?: "minimal" | "compact" | "normal" | "verbose"
  subagent_detail?: "minimal" | "compact" | "normal" | "verbose"
  send_while_running?: "queue" | "steer"
  auto_reorder_session_on_send?: boolean
  auto_reorder_project_on_send?: boolean
  notifications_enabled?: boolean
  notify_only_when_background?: boolean
  notify_sound?: boolean
  notify_question_sound?: boolean
  notify_on_approval?: boolean
  notify_on_question?: boolean
  notify_on_complete?: boolean
  notify_on_error?: boolean
  notify_shared_activity?: boolean
}

export interface ChromeRouteMessage extends BridgeRoute {
  v: 3
  type: "chrome.route"
}

export interface ChromeActionTriggerMessage {
  v: 3
  type: "chrome.action_trigger"
  action_id: string
}

export interface AapSnapshotMessage {
  v: 3
  type: "aap.snapshot"
  device_id: string
  session_id: string
  snapshot: AapSnapshot
}

export interface AapEventMessage {
  v: 3
  type: "aap.event"
  device_id: string
  session_id: string
  event: AapWatchEvent
}

export interface AapOlderMessage {
  v: 3
  type: "aap.older"
  device_id: string
  session_id: string
  slice: TimelineSlice
}

export interface AapCachedMessage {
  v: 3
  type: "aap.cached"
  device_id: string
  session_id: string
  snapshot: AapSnapshot
  stale?: boolean
}

export interface ScrollMessage {
  v: 3
  type: "scroll"
  to: "bottom" | "top"
}

export interface TermKeyMessage {
  v: 3
  type: "term.key"
  key: string
  ctrl?: boolean
  alt?: boolean
  shift?: boolean
}

export interface TermInboundFrameMessage {
  v: 3
  type: "term.snapshot" | "term.output" | "term.control" | "term.rejected" | "term.exit" | "term.closed"
  terminal_id?: string
  id?: string
  [key: string]: unknown
}

export interface RpcUnaryResultMessage {
  v: 3
  type: "rpc.unary.result"
  req_id: string
  ok: boolean
  data?: unknown
  error_code?: string
  error_message?: string
}

export interface RpcStreamFrameMessage {
  v: 3
  type: "rpc.stream.frame"
  stream_id: string
  item: unknown
}

export interface RpcStreamCloseMessage {
  v: 3
  type: "rpc.stream.close"
  stream_id: string
  error_code?: string
  error_message?: string
}

export interface HttpResponseMessage {
  v: 3
  type: "http.response"
  req_id: string
  status: number
  headers: Record<string, string>
  body_base64: string
  body_blob_url?: string
  error?: string
}

export interface UiResultMessage {
  v: 3
  type: "ui.result"
  req_id: string
  result: Record<string, unknown>
}

export type NativeToWebMessage =
  | BatchMessage
  | HelloMessage
  | ChromeThemeMessage
  | ChromeLocaleMessage
  | ChromePrefsMessage
  | ChromeRouteMessage
  | ChromeActionTriggerMessage
  | AapSnapshotMessage
  | AapEventMessage
  | AapOlderMessage
  | AapCachedMessage
  | ScrollMessage
  | TermKeyMessage
  | TermInboundFrameMessage
  | RpcUnaryResultMessage
  | RpcStreamFrameMessage
  | RpcStreamCloseMessage
  | HttpResponseMessage
  | UiResultMessage

export type NonBatchNativeMessage = Exclude<NativeToWebMessage, BatchMessage>

// ── Web → Native Messages ──────────────────────────────────────────────────────────────────────────────────────

export interface ReadyMessage {
  v: 3
  type: "ready"
  version: string
  protocol: typeof BRIDGE_PROTOCOL_ID
  capabilities: string[]
}

export interface ScrollStateMessage {
  v: 3
  type: "scroll_state"
  at_bottom: boolean
  distance: number
}

export interface HapticMessage {
  v: 3
  type: "haptic"
  kind: HapticKind
}

export interface CopyMessage {
  v: 3
  type: "copy"
  text: string
}

export interface ChromeActionsMessage {
  v: 3
  type: "chrome.actions"
  title?: string
  subtitle?: string
  actions: NativeBarAction[]
}

export interface ChromeModalMessage {
  v: 3
  type: "chrome.modal"
  open: boolean
}

export interface ChromeGestureLockMessage {
  v: 3
  type: "chrome.gesture_lock"
  horizontal: boolean
}

export interface AapLoadOlderMessage {
  v: 3
  type: "aap.load_older"
  device_id: string
  session_id: string
  before_turn_seq?: number
  epoch?: string
}

export interface AapInteractMessage {
  v: 3
  type: "aap.interact"
  device_id: string
  session_id: string
  interaction_id: string
  action_id: string
  input?: unknown
}

export interface AapOpenSlotMessage {
  v: 3
  type: "aap.open_slot"
  device_id: string
  session_id: string
  slot_id: string
}

export interface NavOpenFileMessage {
  v: 3
  type: "nav.open_file"
  device_id: string
  path: string
  line?: number
}

export interface NavDownloadFileMessage {
  v: 3
  type: "nav.download_file"
  device_id: string
  path: string
  filename?: string
}

export interface NavOpenPanelMessage {
  v: 3
  type: "nav.open_panel"
  tab: string
  path?: string
  slot_id?: string
  terminal_id?: string
}

export interface NavOpenPreviewMessage {
  v: 3
  type: "nav.open_preview"
  url: string
}

export interface NavOpenLinkMessage {
  v: 3
  type: "nav.open_link"
  url: string
}

export interface NavOpenDriveMessage {
  v: 3
  type: "nav.open_drive"
  ref?: string
  path?: string
}

export interface NavOpenSessionMessage {
  v: 3
  type: "nav.open_session"
  device_id: string
  session_id: string
}

export interface NavOpenNewSessionMessage {
  v: 3
  type: "nav.open_new_session"
  device_id?: string
  agent_id?: string
  cwd?: string
}

export interface NavOpenDeviceSettingsMessage {
  v: 3
  type: "nav.open_device_settings"
  device_id: string
  section?: DeviceSettingsSection
}

export interface NavPairDeviceMessage {
  v: 3
  type: "nav.pair_device"
  device_id: string
}

export interface NavExportContextMessage {
  v: 3
  type: "nav.export_context"
  device_id: string
  session_id: string
}

export interface NavOpenRouteMessage {
  v: 3
  type: "nav.open_route"
  kind: "device" | "group" | "orches" | "settings" | "help"
  device_id?: string
  room_id?: string
  tab?: string
  section?: string
  slug?: string
  canonical_url?: string
}

export interface BridgeAnchorRect {
  x: number
  y: number
  width: number
  height: number
}

export interface UiConfirmMessage {
  v: 3
  type: "ui.confirm"
  req_id: string
  title: string
  message?: string
  confirm_label: string
  cancel_label?: string
  destructive: boolean
  anchor?: BridgeAnchorRect
}

export interface UiMenuMessage {
  v: 3
  type: "ui.menu"
  req_id: string
  title?: string
  options: NativeMenuOption[]
  anchor?: BridgeAnchorRect
}

export interface UiPromptMessage {
  v: 3
  type: "ui.prompt"
  req_id: string
  title: string
  message?: string
  placeholder?: string
  initial_value?: string
  confirm_label?: string
}

export interface UiToastMessage {
  v: 3
  type: "ui.toast"
  message: string
  tone: ToastTone
}

export interface UiImageViewerMessage {
  v: 3
  type: "ui.image_viewer"
  title?: string
  data_base64?: string
  path?: string
  device_id?: string
}

export interface RpcUnaryMessage {
  v: 3
  type: "rpc.unary"
  req_id: string
  device_id: string
  service: string
  method: string
  payload: Record<string, unknown>
}

export interface RpcUnaryCancelMessage {
  v: 3
  type: "rpc.unary.cancel"
  /** Matches the `req_id` of the in-flight `rpc.unary` request. */
  id: string
}

export interface RpcStreamOpenMessage {
  v: 3
  type: "rpc.stream.open"
  stream_id: string
  device_id: string
  service: string
  method: string
  payload: Record<string, unknown>
}

export interface RpcStreamCancelMessage {
  v: 3
  type: "rpc.stream.cancel"
  stream_id: string
}

export interface HttpRequestMessage {
  v: 3
  type: "http.request"
  req_id: string
  method: string
  path: string
  headers: Record<string, string>
  body_base64?: string
}

export interface HttpCancelMessage {
  v: 3
  type: "http.cancel"
  /** Matches the `req_id` of the in-flight `http.request`. */
  id: string
}

export interface TermOutboundMessage {
  v: 3
  type: "term.attach" | "term.detach" | "term.input" | "term.resize" | "term.claim" | "term.release"
  terminal_id: string
  device_id?: string
  [key: string]: unknown
}

export type WebToNativeMessage =
  | ReadyMessage
  | ScrollStateMessage
  | HapticMessage
  | CopyMessage
  | ChromeActionsMessage
  | ChromeModalMessage
  | ChromeGestureLockMessage
  | AapLoadOlderMessage
  | AapInteractMessage
  | AapOpenSlotMessage
  | NavOpenFileMessage
  | NavDownloadFileMessage
  | NavOpenPanelMessage
  | NavOpenPreviewMessage
  | NavOpenLinkMessage
  | NavOpenDriveMessage
  | NavOpenSessionMessage
  | NavOpenNewSessionMessage
  | NavOpenDeviceSettingsMessage
  | NavPairDeviceMessage
  | NavExportContextMessage
  | NavOpenRouteMessage
  | UiConfirmMessage
  | UiMenuMessage
  | UiPromptMessage
  | UiToastMessage
  | UiImageViewerMessage
  | RpcUnaryMessage
  | RpcUnaryCancelMessage
  | RpcStreamOpenMessage
  | RpcStreamCancelMessage
  | HttpRequestMessage
  | HttpCancelMessage
  | TermOutboundMessage

export type WebToNativePayload = WebToNativeMessage extends infer M
  ? M extends { v: 3 }
    ? Omit<M, "v">
    : never
  : never

export function parseNativeMessage(raw: unknown): NativeToWebMessage | null {
  let obj: unknown = raw
  if (typeof raw === "string") {
    try {
      obj = JSON.parse(raw)
    } catch {
      return null
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null
  const rec = obj as Record<string, unknown>
  if (rec.v !== BRIDGE_PROTOCOL_VERSION || typeof rec.type !== "string" || !rec.type) {
    return null
  }
  return rec as unknown as NativeToWebMessage
}
