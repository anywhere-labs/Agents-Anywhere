// Shared terminal-vs-transient error classifier for auto-reconnecting live streams & status reads
// (`watchSessionSlots`, `useSlotWatch`, `watchLogs`, device page status/agent reconnects).
import { ControlApiError } from "@/lib/api/control-http"
import { SessionExpiredError } from "@/lib/auth/session"
import { inspectRpcError, isMethodNotFound } from "@/lib/errors/rpc-error"
import { PairingError } from "@/lib/mesh/pairing"

/**
 * Returns `true` when retrying automatically in the background cannot succeed without explicit user action
 * (unpaired E2EE, revoked pairing, local E2EE pin mismatch, expired auth, not found, permission denied, or
 * unimplemented method). Transient disconnects, timeouts, router handoffs, and 5xx errors return `false`.
 */
export function isTerminalStreamError(err: unknown): boolean {
  if (err instanceof PairingError && err.code !== "e2e_handshake_failed") {
    return true
  }
  if (err instanceof SessionExpiredError) {
    return true
  }
  if (err instanceof ControlApiError && (err.status === 401 || err.status === 403 || err.status === 404)) {
    return true
  }
  if (isMethodNotFound(err)) {
    return true
  }
  const info = inspectRpcError(err)
  return (
    info.code === "not_found" ||
    info.code === "permission_denied" ||
    info.code === "unauthenticated" ||
    info.code === "invalid_argument" ||
    info.code === "e2e_not_paired" ||
    info.code === "e2e_required_locally" ||
    info.code === "tunnel_revoked"
  )
}
