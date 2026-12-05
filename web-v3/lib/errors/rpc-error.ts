// Uniform RPC error inspection across MeshCallError, AapClientError, and generic Errors.
// Avoids broken `err instanceof MeshCallError` checks when AapWebClient wraps transport errors
// into AapClientError while preserving `details.reason`, `details.aap_code`, and `details.source`.

import { MeshCallError, UnauthenticatedError } from "meshcall/web"

import { AapClientError } from "@/lib/aap/web-client"

export interface InspectedRpcError {
  code?: string
  reason?: string
  aapCode?: string
  source?: string
  message: string
  retryable: boolean
  details?: Record<string, unknown>
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/**
 * True ONLY when the MeshCall Router itself refused the tunnel/router credential
 * (HTTP 401 / close 4401), never for application-level `agent_auth_required` or `client_revoked`.
 */
export function isRouterRefusal(err: unknown): boolean {
  if (!(err instanceof UnauthenticatedError)) return false
  const details = asRecord(err.details)
  return details?.source === "router"
}

export function inspectRpcError(err: unknown): InspectedRpcError {
  if (err instanceof AapClientError) {
    const details = asRecord(err.details)
    const reason = typeof details?.reason === "string" ? details.reason : undefined
    const source = typeof details?.source === "string" ? details.source : undefined
    return {
      code: err.code,
      aapCode: err.code,
      ...(reason ? { reason } : {}),
      ...(source ? { source } : {}),
      message: err.message,
      retryable: err.retryable,
      ...(details ? { details } : {}),
    }
  }
  if (err instanceof MeshCallError) {
    const details = asRecord(err.details)
    const detailReason = typeof details?.reason === "string" ? details.reason : undefined
    const reason = err.reason ?? detailReason
    const aapCode = typeof details?.aap_code === "string" ? details.aap_code : undefined
    const source = typeof details?.source === "string" ? details.source : undefined
    return {
      code: err.code,
      ...(reason ? { reason } : {}),
      ...(aapCode ? { aapCode } : {}),
      ...(source ? { source } : {}),
      message: err.message,
      retryable: err.retryable,
      ...(details ? { details } : {}),
    }
  }
  return {
    message: err instanceof Error ? err.message : String(err),
    retryable: false,
  }
}

const MISSING_CWD_RE =
  /(?:cwd|working directory)\s+(?:does not exist|is not a directory)|because its working directory does not exist/i

const MISSING_PATH_RE = /\bENOENT\b|no such file or directory/i

/** True when an RPC failed specifically because the session or terminal working directory is gone. */
export function isMissingCwdRpcError(err: unknown): boolean {
  const info = inspectRpcError(err)
  if (info.reason === "cwd_not_found") return true
  return MISSING_CWD_RE.test(info.message)
}

/** True when a directory-scoped device RPC (files / git / terminal) failed because the path no longer exists. */
export function isMissingPathRpcError(err: unknown): boolean {
  if (isMissingCwdRpcError(err)) return true
  const info = inspectRpcError(err)
  if (info.reason === "not_found" || info.reason === "not_a_directory") return true
  if (info.code === "not_found" && !info.reason) return true
  return MISSING_PATH_RE.test(info.message)
}
