import { inspectRpcError } from "@/lib/errors/rpc-error"
import type { SessionCapabilitiesView } from "@/lib/types/v3"

export const SESSION_LOCKED_BY_OTHER_WRITER = "locked_by_other_writer"
export const SESSION_LOCKED_PROVIDER_UNAVAILABLE = "model_provider_not_configured"
export const LOCKED_SESSION_POLL_INTERVAL_MS = 4500

const LOCKED_MESSAGE_RE = /already has an active writer|locked_by_other_writer|thread_active_writer/i
const PROVIDER_UNAVAILABLE_RE =
  /model_provider_not_configured|modelProviderNotConfigured|model provider.+no longer configured/i

/** True when the session's agent reports that another client currently holds the exclusive writer lock. */
export function isSessionLockedByOtherWriter(capabilities?: Partial<SessionCapabilitiesView>): boolean {
  return (
    capabilities?.send?.supported === true &&
    capabilities.send.available === false &&
    capabilities.send.reason === SESSION_LOCKED_BY_OTHER_WRITER
  )
}

/** True when the session's recorded model provider is no longer configured in the agent (e.g. Codex). */
export function isSessionProviderUnavailable(capabilities?: Partial<SessionCapabilitiesView>): boolean {
  return (
    capabilities?.send?.supported === true &&
    capabilities.send.available === false &&
    capabilities.send.reason === SESSION_LOCKED_PROVIDER_UNAVAILABLE
  )
}

/** True when an RPC error was rejected because another client holds this session's exclusive writer lock. */
export function isLockedByOtherWriterError(err: unknown): boolean {
  const info = inspectRpcError(err)
  if (info.reason === SESSION_LOCKED_BY_OTHER_WRITER || info.reason === "thread_active_writer") {
    return true
  }
  return LOCKED_MESSAGE_RE.test(info.message)
}

/** True when an RPC error was rejected because the thread's Codex model provider is not configured. */
export function isProviderUnavailableError(err: unknown): boolean {
  const info = inspectRpcError(err)
  if (info.reason === SESSION_LOCKED_PROVIDER_UNAVAILABLE) {
    return true
  }
  return PROVIDER_UNAVAILABLE_RE.test(info.message)
}

/** Reads the standard AAP `release` session action capability (absent when unsupported or not held). */
export function readReleaseActionCapability(
  actions?: ReadonlyArray<{ id: string; disabled?: boolean }>,
): { release?: boolean; release_disabled?: boolean } {
  const action = actions?.find((a) => a.id === "release")
  if (!action) return {}
  return { release: true, ...(action.disabled ? { release_disabled: true } : {}) }
}
