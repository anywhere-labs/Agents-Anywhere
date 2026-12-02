// Cross-device Commit-Reveal + 8-character Crockford Base32 SAS pairing protocol
// Aligned with `docs/v3/next-architecture-proposal.md` §1.9 and `contracts/aa-v3/sas-vectors.json`.

import type {
  ClientDeviceTrustRecord,
  LockBadge,
  PairingErrorCode,
  TrustTier,
} from "@/lib/types/v3"
import { clientTrustTier } from "@/lib/platform/desktop"

export const SAS_COMMIT_DOMAIN = "aa-v3/sas/commit"
export const SAS_CODE_DOMAIN = "aa-v3/sas/code"
export const CROCKFORD_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
export const BASE64URL_32_RE = /^[A-Za-z0-9_-]{43}$/

export class PairingError extends Error {
  readonly code: PairingErrorCode

  constructor(code: PairingErrorCode, message: string) {
    super(message)
    this.name = "PairingError"
    this.code = code
  }
}

export function encodeBase64Url(bytes: Uint8Array): string {
  let binary = ""
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i])
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

export function decodeBase64UrlBytes(encoded: string): Uint8Array<ArrayBuffer> {
  const normalized = encoded.replace(/-/g, "+").replace(/_/g, "/")
  const padding = "=".repeat((4 - (normalized.length % 4)) % 4)
  const binary = atob(normalized + padding)
  const out = new Uint8Array(new ArrayBuffer(binary.length))
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

function encodeLengthPrefixedUtf8(value: string): Uint8Array {
  const utf8 = new TextEncoder().encode(value)
  const out = new Uint8Array(4 + utf8.byteLength)
  const view = new DataView(out.buffer)
  view.setUint32(0, utf8.byteLength, false)
  out.set(utf8, 4)
  return out
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  let total = 0
  for (const c of chunks) total += c.byteLength
  const out = new Uint8Array(new ArrayBuffer(total))
  let offset = 0
  for (const c of chunks) {
    out.set(c, offset)
    offset += c.byteLength
  }
  return out
}

function assert32Bytes(bytes: Uint8Array, label: string): Uint8Array {
  if (bytes.byteLength !== 32) {
    throw new PairingError("invalid_pairing_code", `${label} must be exactly 32 bytes (got ${bytes.byteLength})`)
  }
  return bytes
}

function toRaw32(input: Uint8Array | string, label: string): Uint8Array {
  if (input instanceof Uint8Array) return assert32Bytes(input, label)
  return assert32Bytes(decodeBase64UrlBytes(input), label)
}

/**
 * Step 1 commitment: `SHA-256("aa-v3/sas/commit" || device_id || pairing_id || client_pub || nonce_c)`.
 * All UTF-8 strings use `uint32be(byte_len) || utf8_bytes`; keys and nonces are raw 32 bytes.
 * Returns unpadded base64url digest.
 */
export async function computeSasCommit(params: {
  deviceId: string
  pairingId: string
  clientPub: Uint8Array | string
  nonceC: Uint8Array | string
}): Promise<string> {
  const framed = concatBytes([
    encodeLengthPrefixedUtf8(SAS_COMMIT_DOMAIN),
    encodeLengthPrefixedUtf8(params.deviceId),
    encodeLengthPrefixedUtf8(params.pairingId),
    toRaw32(params.clientPub, "client_pub"),
    toRaw32(params.nonceC, "nonce_c"),
  ])
  const digest = await crypto.subtle.digest("SHA-256", framed)
  return encodeBase64Url(new Uint8Array(digest))
}

/**
 * Encode the first 40 bits (bytes 0..4, big-endian) into 8 Crockford Base32 characters formatted `XXXX-XXXX`.
 */
export function encodeSasFromDigest(digest: Uint8Array): string {
  if (digest.byteLength < 5) {
    throw new PairingError("invalid_pairing_code", "Digest must be at least 5 bytes")
  }
  // 5 bytes = 40 bits -> eight 5-bit unsigned integers (big-endian).
  const b0 = digest[0]
  const b1 = digest[1]
  const b2 = digest[2]
  const b3 = digest[3]
  const b4 = digest[4]
  const indices = [
    (b0 >>> 3) & 0x1f,
    ((b0 & 0x07) << 2) | ((b1 >>> 6) & 0x03),
    (b1 >>> 1) & 0x1f,
    ((b1 & 0x01) << 4) | ((b2 >>> 4) & 0x0f),
    ((b2 & 0x0f) << 1) | ((b3 >>> 7) & 0x01),
    (b3 >>> 2) & 0x1f,
    ((b3 & 0x03) << 3) | ((b4 >>> 5) & 0x07),
    b4 & 0x1f,
  ]
  const chars = indices.map((idx) => CROCKFORD_ALPHABET[idx]).join("")
  return `${chars.slice(0, 4)}-${chars.slice(4, 8)}`
}

/**
 * Step 4 verification code:
 * `SHA-256("aa-v3/sas/code" || device_id || pairing_id || client_pub || device_pub || nonce_c || nonce_d)`
 * formatted as `XXXX-XXXX` in Crockford Base32.
 */
export async function computeSasCode(params: {
  deviceId: string
  pairingId: string
  clientPub: Uint8Array | string
  devicePub: Uint8Array | string
  nonceC: Uint8Array | string
  nonceD: Uint8Array | string
}): Promise<string> {
  const framed = concatBytes([
    encodeLengthPrefixedUtf8(SAS_CODE_DOMAIN),
    encodeLengthPrefixedUtf8(params.deviceId),
    encodeLengthPrefixedUtf8(params.pairingId),
    toRaw32(params.clientPub, "client_pub"),
    toRaw32(params.devicePub, "device_pub"),
    toRaw32(params.nonceC, "nonce_c"),
    toRaw32(params.nonceD, "nonce_d"),
  ])
  const digest = await crypto.subtle.digest("SHA-256", framed)
  return encodeSasFromDigest(new Uint8Array(digest))
}

/** Generate a 128-bit random pairing ID encoded as unpadded base64url. */
export function generatePairingId(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return `pair_${encodeBase64Url(bytes)}`
}

/** Generate a 32-byte cryptographically random nonce. */
export function generateRandomNonce(): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(new ArrayBuffer(32))
  crypto.getRandomValues(bytes)
  return bytes
}

/** Normalize an 8-character Crockford Base32 code (SAS or Device Flow user_code): upper-case, O->0, I/L->1. */
export function normalizeCrockfordCode8(input: string): string | null {
  const value = input.toUpperCase().replace(/[\s-]/g, "").replaceAll("O", "0").replace(/[IL]/g, "1")
  if (value.length !== 8) return null
  for (const ch of value) {
    if (!CROCKFORD_ALPHABET.includes(ch)) return null
  }
  return value
}

export function formatCrockfordCode8(input: string): string | null {
  const normalized = normalizeCrockfordCode8(input)
  if (!normalized) return null
  return `${normalized.slice(0, 4)}-${normalized.slice(4)}`
}

/**
 * Derive a human-verifiable SHA-256 hex fingerprint (grouped 4-char blocks)
 * from a 32-byte base64url X25519 public key.
 */
export async function formatKeyFingerprint(publicKeyB64Url: string): Promise<string> {
  const bytes = decodeBase64UrlBytes(publicKeyB64Url)
  const digest = await crypto.subtle.digest("SHA-256", bytes)
  const hex = Array.from(new Uint8Array(digest).slice(0, 16), (b) =>
    b.toString(16).padStart(2, "0").toUpperCase()
  ).join("")
  return hex.match(/.{1,4}/g)?.join(" ") ?? hex
}

export function trustTierToBadge(tier: TrustTier): LockBadge {
  return tier === "verified_app" ? "green" : "grey"
}

export function buildTrustRecord(params: {
  deviceId: string
  devicePub: string
  deviceNameHint?: string
}): ClientDeviceTrustRecord {
  return {
    device_id: params.deviceId,
    device_pub: params.devicePub,
    require_e2ee: true,
    trust_tier: clientTrustTier(),
    paired_at: new Date().toISOString(),
    ...(params.deviceNameHint ? { device_name_hint: params.deviceNameHint } : {}),
  }
}
