import { createHash } from "node:crypto";

export const CROCKFORD_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

const DECODE_MAP = new Map<string, number>();
for (let i = 0; i < CROCKFORD_ALPHABET.length; i += 1) {
  DECODE_MAP.set(CROCKFORD_ALPHABET[i]!, i);
}
DECODE_MAP.set("O", 0);
DECODE_MAP.set("I", 1);
DECODE_MAP.set("L", 1);

/**
 * Encodes big-endian bits of `bytes` into Crockford Base32.
 * When `charCount` is provided (e.g. 8 for 40 bits), encodes exactly that many
 * 5-bit symbols from the front of `bytes`.
 */
export function encodeCrockfordBase32(bytes: Uint8Array, charCount?: number): string {
  const totalBits = bytes.length * 8;
  const targetChars = charCount ?? Math.ceil(totalBits / 5);
  if (targetChars < 0) {
    throw new RangeError("charCount must be non-negative");
  }
  if (charCount !== undefined && charCount * 5 > totalBits) {
    throw new RangeError(`Not enough bytes (${bytes.length}) for ${charCount} Crockford Base32 chars`);
  }

  let out = "";
  let buffer = 0;
  let bitsInBuffer = 0;
  let byteIndex = 0;

  while (out.length < targetChars) {
    while (bitsInBuffer < 5) {
      buffer = (buffer << 8) | (byteIndex < bytes.length ? bytes[byteIndex]! : 0);
      byteIndex += 1;
      bitsInBuffer += 8;
    }
    bitsInBuffer -= 5;
    const value = (buffer >>> bitsInBuffer) & 0x1f;
    out += CROCKFORD_ALPHABET[value]!;
  }
  return out;
}

export function formatSasCode(code8: string): string {
  const normalized = normalizeSasCode(code8);
  return `${normalized.slice(0, 4)}-${normalized.slice(4, 8)}`;
}

export function normalizeSasCode(input: string): string {
  const cleaned = input.replace(/[\s-]+/g, "").toUpperCase();
  if (cleaned.length !== 8) {
    throw new RangeError(`Expected 8-character SAS code, got length ${cleaned.length}`);
  }
  let normalized = "";
  for (const ch of cleaned) {
    const value = DECODE_MAP.get(ch);
    if (value === undefined) {
      throw new RangeError(`Invalid Crockford Base32 character: ${ch}`);
    }
    normalized += CROCKFORD_ALPHABET[value]!;
  }
  return normalized;
}

function encodeLengthPrefixedUtf8(value: string): Uint8Array {
  const utf8 = Buffer.from(value, "utf8");
  const framed = Buffer.allocUnsafe(4 + utf8.length);
  framed.writeUInt32BE(utf8.length, 0);
  utf8.copy(framed, 4);
  return framed;
}

/**
 * Deterministic framing per architecture spec §1.9:
 * - Domain tag and every variable-length string field: `uint32be(byte_len) || utf8_bytes`
 * - Fixed 32-byte raw keys / nonces (`Uint8Array`): appended as raw 32 bytes.
 */
export function encodeLengthPrefixedFields(
  tag: string,
  fields: ReadonlyArray<string | Uint8Array>,
): Uint8Array {
  const chunks: Uint8Array[] = [encodeLengthPrefixedUtf8(tag)];
  for (const field of fields) {
    if (typeof field === "string") {
      chunks.push(encodeLengthPrefixedUtf8(field));
    } else {
      chunks.push(field);
    }
  }
  return Buffer.concat(chunks);
}

function assertFixed32(label: string, bytes: Uint8Array): void {
  if (bytes.byteLength !== 32) {
    throw new RangeError(`${label} must be exactly 32 bytes, got ${bytes.byteLength}`);
  }
}

export interface SasCommitInput {
  deviceId: string;
  pairingId: string;
  clientPub: Uint8Array;
  nonceC: Uint8Array;
}

export interface SasCodeInput extends SasCommitInput {
  devicePub: Uint8Array;
  nonceD: Uint8Array;
}

export function computeSasCommit(input: SasCommitInput): Uint8Array {
  assertFixed32("clientPub", input.clientPub);
  assertFixed32("nonceC", input.nonceC);
  const payload = encodeLengthPrefixedFields("aa-v3/sas/commit", [
    input.deviceId,
    input.pairingId,
    input.clientPub,
    input.nonceC,
  ]);
  return new Uint8Array(createHash("sha256").update(payload).digest());
}

export function computeSasCode(input: SasCodeInput): string {
  assertFixed32("clientPub", input.clientPub);
  assertFixed32("devicePub", input.devicePub);
  assertFixed32("nonceC", input.nonceC);
  assertFixed32("nonceD", input.nonceD);
  const payload = encodeLengthPrefixedFields("aa-v3/sas/code", [
    input.deviceId,
    input.pairingId,
    input.clientPub,
    input.devicePub,
    input.nonceC,
    input.nonceD,
  ]);
  const digest = new Uint8Array(createHash("sha256").update(payload).digest());
  return formatSasCode(encodeCrockfordBase32(digest, 8));
}
