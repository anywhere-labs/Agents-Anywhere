import { ControlApiError } from "@/lib/api/control-http"
import { SessionExpiredError } from "@/lib/auth/session"
import { inspectRpcError } from "@/lib/errors/rpc-error"
import { PairingError } from "@/lib/mesh/pairing"
import type { Control, Message, Session, ToolPart } from "@/lib/types/v3"
import { canonicalFileTabPathKey, resolveDevicePath } from "@/lib/workbench/tree"

/** Connection error tracked by the live session watch loop. */
export interface SessionConnectError {
  code: string
  message: string
  terminal?: boolean
}

/** Injected composer text payload (nonce forces re-injection of identical text). */
export interface SessionInjectState {
  text: string
  nonce: number
}

/** Pending rewind / regenerate confirmation target. */
export interface RewindTargetState {
  id: string
  content?: string
  filesRestorable?: boolean
  restoreFiles?: boolean
}

/** Coarse timeline metadata slice subscribed by the session workspace shell. */
export interface TimelineMeta {
  session: Session | null
  control: Control | null
  has_more: boolean
  loadingOlder: boolean
  noMessages: boolean
  hasMessages: boolean
  lastAssistantId: string | null
}

/** Side-panel storage prefixes and layout bounds (persisted per session). */
export const PANEL_OPEN_KEY_PREFIX = "aa.conversation.panel.open"
export const PANEL_WIDTH_KEY_PREFIX = "aa.conversation.panel.width"
export const PANEL_WIDTH_INITIAL = 480
export const PANEL_WIDTH_MIN = 320
export const PANEL_WIDTH_MAX_FLOOR = 900
export const MIN_THREAD = 520

/** Extract a displayable message string from an unknown thrown value. */
export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * Classify a `watchSession` failure as terminal (requires user intervention) or retryable.
 * Pairing, auth, and terminal not-found / permission errors stop automatic reconnection.
 */
export function classifyWatchError(err: unknown): SessionConnectError {
  if (err instanceof PairingError && err.code !== "e2e_handshake_failed") {
    return { code: err.code, message: err.message, terminal: true }
  }
  const rpcInfo = inspectRpcError(err)
  if (
    err instanceof SessionExpiredError ||
    (err instanceof ControlApiError && (err.status === 401 || err.status === 403 || err.status === 404)) ||
    rpcInfo.code === "not_found" ||
    rpcInfo.code === "permission_denied"
  ) {
    return { code: rpcInfo.code ?? "watch_error", message: errorText(err), terminal: true }
  }
  return err instanceof PairingError
    ? { code: err.code, message: err.message, terminal: false }
    : { code: "watch_error", message: errorText(err), terminal: false }
}

/**
 * Count completed assistant tool diffs touching `targetPath`, used as a primitive version counter
 * so an open file tab only re-fetches when an edit touching that specific file finishes.
 */
export function countCompletedFileEdits(
  messages: readonly Message[],
  targetPath: string,
  cwd?: string
): number {
  const targetKey = canonicalFileTabPathKey(resolveDevicePath(targetPath, cwd))
  if (!targetKey) return 0
  let count = 0
  for (const m of messages) {
    if (m.role !== "assistant" || !m.done) continue
    const part = m.parts[0]
    if (!part || part.type !== "tool") continue
    const diffs = (part as ToolPart).diffs
    if (!diffs || diffs.length === 0) continue
    for (const d of diffs) {
      if (canonicalFileTabPathKey(resolveDevicePath(d.path, cwd)) === targetKey) {
        count += 1
      }
    }
  }
  return count
}

/** Sanitize a conversation title (or fallback session id) into a JSON export filename. */
export function buildSessionExportFilename(title: string, sessionId: string): string {
  return `${(title || sessionId).replace(/[\\/:*?"<>|]+/g, "_")}.json`
}

/** Derived capability flags for a session workspace, defaulting to available when omitted. */
export interface SessionCapabilitiesView {
  canRename: boolean
  canFork: boolean
  canRewind: boolean
  canQueue: boolean
  canInterrupt: boolean
  canSetSelections: boolean
  canAttachImage: boolean
  canAttachFile: boolean
  canCompact: boolean
}

/** Derive effective session capability flags from the live session snapshot and control state. */
export function deriveSessionCapabilities(
  session: Session | null,
  control: Control | null
): SessionCapabilitiesView {
  const caps = session?.capabilities
  return {
    canRename: caps?.rename ? caps.rename.available : true,
    canFork: caps?.fork ? caps.fork.available : true,
    canRewind: caps?.rewind ? caps.rewind.available : true,
    canQueue: caps?.queue ? caps.queue.available : true,
    canInterrupt: caps?.interrupt ? caps.interrupt.available : true,
    canSetSelections: caps?.set_selections ? caps.set_selections.available : true,
    canAttachImage: caps?.input_image ? caps.input_image.available : true,
    canAttachFile: caps?.input_file ? caps.input_file.available : true,
    canCompact: Boolean(control?.capabilities?.compact),
  }
}
