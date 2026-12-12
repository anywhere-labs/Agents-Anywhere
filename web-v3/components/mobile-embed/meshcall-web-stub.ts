// Compile-time lightweight `meshcall/web` implementation substituted under `AA_MOBILE_EMBED=1`.
//
// In mobile WebViews (`aa-app://app/` on iOS, `WebViewAssetLoader` on Android), the host runs under
// strict CSP without `'unsafe-eval'` (`script-src 'self' aa-app: 'unsafe-inline'; connect-src 'none'`).
// Stock `meshcall/web` eagerly instantiates Ajv (JSON Schema 2020-12) at module load time, which calls
// `new Function(...)` and throws `EvalError` under WKWebView's CSP, and also pulls in WebSocket/Noise
// client transports that the mobile WebView is forbidden from using directly.
//
// This module provides the exact `MeshCallError` hierarchy and `ErrorCode` constants (zero `eval` /
// zero `new Function` / zero Ajv / zero WebSocket), while failing loudly if any dead code path ever
// attempts to instantiate direct `Mesh`, `Router`, or client-side E2E key generation inside `/embed`.

export const ErrorCode = {
  INVALID_ARGUMENT: "invalid_argument",
  METHOD_NOT_FOUND: "method_not_found",
  UNAUTHENTICATED: "unauthenticated",
  PERMISSION_DENIED: "permission_denied",
  DEADLINE_EXCEEDED: "deadline_exceeded",
  CANCELLED: "cancelled",
  UNAVAILABLE: "unavailable",
  RESOURCE_EXHAUSTED: "resource_exhausted",
  PROTOCOL_ERROR: "protocol_error",
  INTERNAL: "internal",
} as const

export interface Violation {
  readonly path: string
  readonly code: string
  readonly message: string
}

export interface MeshCallErrorOptions {
  readonly retryable?: boolean
  readonly details?: Record<string, unknown> | null
}

export class MeshCallError extends Error {
  readonly code: string
  readonly retryable: boolean
  readonly details: Record<string, unknown> | null

  constructor(code: string, message: string, options: MeshCallErrorOptions = {}) {
    super(message)
    this.name = "MeshCallError"
    this.code = code
    this.retryable = options.retryable ?? false
    this.details = options.details ?? null
  }

  static fromCode(code: string, message: string, options: MeshCallErrorOptions = {}): MeshCallError {
    const factory = BY_CODE.get(code)
    return factory === undefined ? new MeshCallError(code, message, options) : factory(message, options)
  }

  get source(): string | undefined {
    const value = this.details?.source
    return typeof value === "string" ? value : undefined
  }

  get reason(): string | undefined {
    const value = this.details?.reason
    return typeof value === "string" ? value : undefined
  }
}

export class InvalidArgumentError extends MeshCallError {
  constructor(message: string, options: MeshCallErrorOptions = {}) {
    super(ErrorCode.INVALID_ARGUMENT, message, options)
    this.name = "InvalidArgumentError"
  }

  get violations(): Violation[] {
    const raw = this.details?.violations
    if (!Array.isArray(raw)) return []
    return raw.flatMap((item) => {
      if (typeof item !== "object" || item === null) return []
      const record = item as Record<string, unknown>
      return [
        {
          path: String(record.path ?? ""),
          code: String(record.code ?? ""),
          message: String(record.message ?? ""),
        },
      ]
    })
  }
}

export class MethodNotFoundError extends MeshCallError {
  constructor(message: string, options: MeshCallErrorOptions = {}) {
    super(ErrorCode.METHOD_NOT_FOUND, message, options)
    this.name = "MethodNotFoundError"
  }
}

export class UnauthenticatedError extends MeshCallError {
  constructor(message: string, options: MeshCallErrorOptions = {}) {
    super(ErrorCode.UNAUTHENTICATED, message, options)
    this.name = "UnauthenticatedError"
  }
}

export class PermissionDeniedError extends MeshCallError {
  constructor(message: string, options: MeshCallErrorOptions = {}) {
    super(ErrorCode.PERMISSION_DENIED, message, options)
    this.name = "PermissionDeniedError"
  }
}

export class DeadlineExceededError extends MeshCallError {
  constructor(message: string, options: MeshCallErrorOptions = {}) {
    super(ErrorCode.DEADLINE_EXCEEDED, message, options)
    this.name = "DeadlineExceededError"
  }
}

export class CallCancelledError extends MeshCallError {
  constructor(message: string, options: MeshCallErrorOptions = {}) {
    super(ErrorCode.CANCELLED, message, options)
    this.name = "CallCancelledError"
  }
}

export class UnavailableError extends MeshCallError {
  constructor(message: string, options: MeshCallErrorOptions = {}) {
    super(ErrorCode.UNAVAILABLE, message, options)
    this.name = "UnavailableError"
  }
}

export class ResourceExhaustedError extends MeshCallError {
  constructor(message: string, options: MeshCallErrorOptions = {}) {
    super(ErrorCode.RESOURCE_EXHAUSTED, message, options)
    this.name = "ResourceExhaustedError"
  }
}

export class ProtocolError extends MeshCallError {
  constructor(message: string, options: MeshCallErrorOptions = {}) {
    super(ErrorCode.PROTOCOL_ERROR, message, options)
    this.name = "ProtocolError"
  }
}

export class InternalError extends MeshCallError {
  constructor(message: string, options: MeshCallErrorOptions = {}) {
    super(ErrorCode.INTERNAL, message, options)
    this.name = "InternalError"
  }
}

const BY_CODE = new Map<string, (m: string, o: MeshCallErrorOptions) => MeshCallError>([
  [ErrorCode.INVALID_ARGUMENT, (m, o) => new InvalidArgumentError(m, o)],
  [ErrorCode.METHOD_NOT_FOUND, (m, o) => new MethodNotFoundError(m, o)],
  [ErrorCode.UNAUTHENTICATED, (m, o) => new UnauthenticatedError(m, o)],
  [ErrorCode.PERMISSION_DENIED, (m, o) => new PermissionDeniedError(m, o)],
  [ErrorCode.DEADLINE_EXCEEDED, (m, o) => new DeadlineExceededError(m, o)],
  [ErrorCode.CANCELLED, (m, o) => new CallCancelledError(m, o)],
  [ErrorCode.UNAVAILABLE, (m, o) => new UnavailableError(m, o)],
  [ErrorCode.RESOURCE_EXHAUSTED, (m, o) => new ResourceExhaustedError(m, o)],
  [ErrorCode.PROTOCOL_ERROR, (m, o) => new ProtocolError(m, o)],
  [ErrorCode.INTERNAL, (m, o) => new InternalError(m, o)],
])

export class Router {
  constructor() {
    throw new Error("Direct MeshCall Router is disabled in AA_MOBILE_EMBED mode; use aa.native/3 bridge.")
  }
}

export class Mesh {
  constructor() {
    throw new Error("Direct MeshCall Mesh transport is disabled in AA_MOBILE_EMBED mode; use aa.native/3 bridge.")
  }
  static connect(): Promise<never> {
    return Promise.reject(
      new Error("Direct MeshCall Mesh transport is disabled in AA_MOBILE_EMBED mode; use aa.native/3 bridge.")
    )
  }
}

export function generateE2EKey(): never {
  throw new Error("Client-side Noise key generation is disabled in AA_MOBILE_EMBED mode; native host owns E2EE keys.")
}
