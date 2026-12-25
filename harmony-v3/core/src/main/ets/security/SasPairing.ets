import { base64UrlDecode, base64UrlEncode, HarmonyCrypto, utf8Encode } from "meshcall";

export class PairingError extends Error implements Error {
  public readonly code: string;

  public constructor(code: string, message: string) {
    super(message);
    this.name = "PairingError";
    this.code = code;
  }
}

const COMMIT_DOMAIN: string = "aa-v3/sas/commit";
const CODE_DOMAIN: string = "aa-v3/sas/code";
const CROCKFORD: string = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

function frameUtf8(value: string): Uint8Array {
  const utf8: Uint8Array = utf8Encode(value);
  const out: Uint8Array = new Uint8Array(4 + utf8.length);
  const len: number = utf8.length;
  out[0] = (len >>> 24) & 0xff;
  out[1] = (len >>> 16) & 0xff;
  out[2] = (len >>> 8) & 0xff;
  out[3] = len & 0xff;
  for (let i = 0; i < utf8.length; i++) {
    out[4 + i] = utf8[i];
  }
  return out;
}

function concatParts(parts: Array<Uint8Array>): Uint8Array {
  let total: number = 0;
  for (let i = 0; i < parts.length; i++) {
    total += parts[i].length;
  }
  const out: Uint8Array = new Uint8Array(total);
  let off: number = 0;
  for (let i = 0; i < parts.length; i++) {
    const p: Uint8Array = parts[i];
    for (let j = 0; j < p.length; j++) {
      out[off + j] = p[j];
    }
    off += p.length;
  }
  return out;
}

function decode32(b64: string, label: string): Uint8Array {
  const raw: Uint8Array | null = base64UrlDecode(b64);
  if (raw === null || raw.length !== 32) {
    throw new PairingError("invalid_pairing_code", label + " must be 32-byte base64url");
  }
  return raw;
}

/**
 * Cross-device Commit-Reveal + 8-character Crockford Base32 SAS protocol (`aa-v3/sas`),
 * aligned byte-for-byte with `contracts/aa-v3/sas-vectors.json`.
 */
export class SasProtocol {
  public static async computeCommit(
    deviceId: string,
    pairingId: string,
    clientPubB64: string,
    nonceCB64: string,
  ): Promise<string> {
    const framed: Uint8Array = concatParts([
      frameUtf8(COMMIT_DOMAIN),
      frameUtf8(deviceId),
      frameUtf8(pairingId),
      decode32(clientPubB64, "client_pub"),
      decode32(nonceCB64, "nonce_c"),
    ]);
    const digest: Uint8Array = await HarmonyCrypto.INSTANCE.sha256(framed);
    return base64UrlEncode(digest);
  }

  public static async deriveSasCode(
    deviceId: string,
    pairingId: string,
    clientPubB64: string,
    devicePubB64: string,
    nonceCB64: string,
    nonceDB64: string,
  ): Promise<string> {
    const framed: Uint8Array = concatParts([
      frameUtf8(CODE_DOMAIN),
      frameUtf8(deviceId),
      frameUtf8(pairingId),
      decode32(clientPubB64, "client_pub"),
      decode32(devicePubB64, "device_pub"),
      decode32(nonceCB64, "nonce_c"),
      decode32(nonceDB64, "nonce_d"),
    ]);
    const digest: Uint8Array = await HarmonyCrypto.INSTANCE.sha256(framed);
    // First 40 bits (bytes 0..4, big-endian) split into eight 5-bit unsigned integers
    const b0: number = digest[0];
    const b1: number = digest[1];
    const b2: number = digest[2];
    const b3: number = digest[3];
    const b4: number = digest[4];
    const indices: Array<number> = [
      (b0 >>> 3) & 0x1f,
      ((b0 & 0x07) << 2) | ((b1 >>> 6) & 0x03),
      (b1 >>> 1) & 0x1f,
      ((b1 & 0x01) << 4) | ((b2 >>> 4) & 0x0f),
      ((b2 & 0x0f) << 1) | ((b3 >>> 7) & 0x01),
      (b3 >>> 2) & 0x1f,
      ((b3 & 0x03) << 3) | ((b4 >>> 5) & 0x07),
      b4 & 0x1f,
    ];
    let chars: string = "";
    for (let i = 0; i < 8; i++) {
      if (i === 4) {
        chars += "-";
      }
      chars += CROCKFORD.charAt(indices[i]);
    }
    return chars;
  }

  public static generateNonceBase64Url(): string {
    return base64UrlEncode(HarmonyCrypto.INSTANCE.randomBytes(32));
  }
}
