// Insecure-context-safe WebCrypto helpers for browsers accessed over non-localhost HTTP
// (e.g. LAN/NAS self-hosted `http://192.168.x.x`), where `crypto.getRandomValues` still exists
// while `crypto.randomUUID` and `crypto.subtle` are undefined.

import { IncrementalSha256 } from "@/lib/crypto/sha256"

export class WebCryptoUnavailableError extends Error {
  readonly code = "webcrypto_unavailable" as const

  constructor(feature = "Encryption") {
    super(
      `${feature} requires a secure context (HTTPS or localhost) because WebCrypto (crypto.subtle) is unavailable on this origin.`
    )
    this.name = "WebCryptoUnavailableError"
  }
}

export function isWebCryptoUnavailableError(err: unknown): err is WebCryptoUnavailableError {
  return (
    err instanceof WebCryptoUnavailableError ||
    (typeof err === "object" &&
      err !== null &&
      "code" in err &&
      (err as { code?: unknown }).code === "webcrypto_unavailable")
  )
}

export function hasSubtleCrypto(): boolean {
  return typeof crypto !== "undefined" && Boolean(crypto.subtle)
}

/** Return `crypto.subtle` or throw a clear actionable error when running on an insecure HTTP origin. */
export function requireSubtleCrypto(feature = "Encryption"): SubtleCrypto {
  if (typeof crypto !== "undefined" && crypto.subtle) {
    return crypto.subtle
  }
  throw new WebCryptoUnavailableError(feature)
}

/**
 * Generate a standard RFC 4122 v4 UUID even on insecure HTTP origins where `crypto.randomUUID` is unavailable.
 * Uses `crypto.randomUUID` when present, else `crypto.getRandomValues`, and falls back to `Math.random` only if
 * the runtime exposes no CSPRNG at all.
 */
export function randomUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID()
  }
  const bytes = new Uint8Array(16)
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < 16; i++) {
      bytes[i] = Math.floor(Math.random() * 256)
    }
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  let hex = ""
  for (let i = 0; i < 16; i++) {
    hex += bytes[i]!.toString(16).padStart(2, "0")
  }
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/**
 * Compute raw 32-byte SHA-256 digest of bytes or UTF-8 string.
 * Uses hardware WebCrypto when available and seamlessly falls back to pure-TS `IncrementalSha256` on HTTP origins.
 */
export async function sha256Bytes(input: Uint8Array | string): Promise<Uint8Array<ArrayBuffer>> {
  const raw = typeof input === "string" ? new TextEncoder().encode(input) : input
  if (typeof crypto !== "undefined" && crypto.subtle) {
    const digest = await crypto.subtle.digest("SHA-256", raw as BufferSource)
    const out = new Uint8Array(new ArrayBuffer(digest.byteLength))
    out.set(new Uint8Array(digest))
    return out
  }
  const digest = new IncrementalSha256().update(raw).digest()
  const out = new Uint8Array(new ArrayBuffer(digest.byteLength))
  out.set(digest)
  return out
}

/** Compute SHA-256 digest as unpadded base64url (used by OAuth PKCE S256 & SAS commits). */
export async function sha256Base64Url(input: Uint8Array | string): Promise<string> {
  const bytes = await sha256Bytes(input)
  let binary = ""
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!)
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}
