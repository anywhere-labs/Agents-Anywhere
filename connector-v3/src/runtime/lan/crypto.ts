import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  timingSafeEqual,
} from "node:crypto";

import {
  LAN_TUNNEL_PROOF_DOMAIN,
  resolveDefaultLanPort,
  type LanEndpointKind,
  type LanEndpointSpec,
  type LanPairingUriPayload,
} from "./types.js";

const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

/** Synchronously generates an unpadded base64url 32-byte X25519 keypair matching MeshCall's `generateE2EKey()`. */
export function generateX25519KeypairSync(): { publicKey: string; privateKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  const pubDer = publicKey.export({ format: "der", type: "spki" });
  const privDer = privateKey.export({ format: "der", type: "pkcs8" });
  const pubRaw = pubDer.subarray(pubDer.byteLength - 32);
  const privRaw = privDer.subarray(privDer.byteLength - 32);
  return {
    publicKey: pubRaw.toString("base64url"),
    privateKey: privRaw.toString("base64url"),
  };
}

export function decodeBase64Url32Strict(value: string, field = "key"): Buffer {
  if (typeof value !== "string" || !BASE64URL_RE.test(value)) {
    throw new Error(`${field} must be valid unpadded base64url`);
  }
  const buf = Buffer.from(value, "base64url");
  if (buf.byteLength !== 32 || buf.toString("base64url") !== value) {
    throw new Error(`${field} must decode to exactly 32 bytes`);
  }
  return buf;
}

export function deriveLanTunnelSharedSecret(privateKeyBase64Url: string, peerPublicKeyBase64Url: string): Buffer {
  const privRaw = decodeBase64Url32Strict(privateKeyBase64Url, "private_key");
  const pubRaw = decodeBase64Url32Strict(peerPublicKeyBase64Url, "peer_public_key");
  const privateKey = createPrivateKey({
    key: Buffer.concat([X25519_PKCS8_PREFIX, privRaw]),
    format: "der",
    type: "pkcs8",
  });
  const publicKey = createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, pubRaw]),
    format: "der",
    type: "spki",
  });
  return diffieHellman({ privateKey, publicKey });
}

export interface LanTunnelProofInput {
  privateKeyBase64Url: string;
  peerPublicKeyBase64Url: string;
  deviceId: string;
  clientPubKeyBase64Url: string;
  timestampMs: number;
  nonce: string;
}

/**
 * Deterministic X25519-ECDH + SHA-256 domain key + HMAC-SHA256 proof for `POST /lan/tunnel/open`.
 * Verified against `contracts/aa-v3/lan-tunnel-proof-vectors.json`.
 */
export function computeLanTunnelProof(input: LanTunnelProofInput): string {
  const shared = deriveLanTunnelSharedSecret(input.privateKeyBase64Url, input.peerPublicKeyBase64Url);
  const key = createHash("sha256")
    .update(Buffer.from(LAN_TUNNEL_PROOF_DOMAIN, "utf8"))
    .update(shared)
    .digest();
  const message = Buffer.from(
    `${input.deviceId}\n${input.clientPubKeyBase64Url}\n${String(input.timestampMs)}\n${input.nonce}`,
    "utf8",
  );
  return createHmac("sha256", key).update(message).digest("base64url");
}

export function verifyLanTunnelProof(input: LanTunnelProofInput & { proof: string }): boolean {
  if (typeof input.proof !== "string" || !BASE64URL_RE.test(input.proof)) return false;
  let actual: Buffer;
  let expected: Buffer;
  try {
    actual = Buffer.from(input.proof, "base64url");
    expected = Buffer.from(computeLanTunnelProof(input), "base64url");
  } catch {
    return false;
  }
  if (actual.byteLength !== 32 || expected.byteLength !== 32) return false;
  return timingSafeEqual(actual, expected);
}

export function fingerprintClientPubKey(clientPubKeyBase64Url: string): string {
  return createHash("sha256").update(clientPubKeyBase64Url, "utf8").digest("hex").slice(0, 16);
}

export function formatEndpointHostPort(host: string, port: number): string {
  const cleanHost = host.trim().replace(/^\[|\]$/g, "");
  return cleanHost.includes(":") ? `[${cleanHost}]:${port}` : `${cleanHost}:${port}`;
}

export function formatHttpOrigin(host: string, port: number): string {
  return `http://${formatEndpointHostPort(host, port)}`;
}

export function formatWsMeshUrl(host: string, port: number, wsPath = "/mesh"): string {
  const normalizedPath = wsPath.startsWith("/") ? wsPath : `/${wsPath}`;
  return `ws://${formatEndpointHostPort(host, port)}${normalizedPath}`;
}

/**
 * Parses a user-entered endpoint string (`192.168.1.42:17420`, `100.88.1.9`, `[fd7a::1]:17420`,
 * `http://mac.local:17420`, `gpu.tailnet.ts.net:17420`) into `{ host, port }`.
 */
export function parseEndpointString(
  raw: string,
  defaultPort: number = resolveDefaultLanPort(),
  kind: LanEndpointKind = "custom",
): LanEndpointSpec | null {
  let trimmed = raw.trim();
  if (!trimmed) return null;

  // Strip optional http(s)/ws(s) prefix and path
  if (/^(?:https?|wss?):\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const host = parsed.hostname.replace(/^\[|\]$/g, "");
      if (!host) return null;
      const port = parsed.port ? Number.parseInt(parsed.port, 10) : defaultPort;
      if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
      return { host, port, kind };
    } catch {
      return null;
    }
  }

  // Strip trailing slash/path if pasted without scheme
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx >= 0) {
    trimmed = trimmed.slice(0, slashIdx).trim();
  }
  if (!trimmed) return null;

  // Bracketed IPv6: [fd7a::1]:17420 or [fd7a::1]
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx <= 1) return null;
    const host = trimmed.slice(1, closeIdx).trim();
    const rest = trimmed.slice(closeIdx + 1).trim();
    if (!rest) return { host, port: defaultPort, kind };
    if (!rest.startsWith(":")) return null;
    const port = Number.parseInt(rest.slice(1), 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host, port, kind };
  }

  // Bare IPv6 (more than one colon)
  const firstColon = trimmed.indexOf(":");
  const lastColon = trimmed.lastIndexOf(":");
  if (firstColon !== -1 && firstColon !== lastColon) {
    return { host: trimmed, port: defaultPort, kind };
  }

  // IPv4 or hostname with optional :port
  if (firstColon > 0) {
    const host = trimmed.slice(0, firstColon).trim();
    const port = Number.parseInt(trimmed.slice(firstColon + 1).trim(), 10);
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host, port, kind };
  }

  return { host: trimmed, port: defaultPort, kind };
}

export function encodeLanPairingUri(payload: LanPairingUriPayload): string {
  const params = new URLSearchParams();
  params.set("id", payload.deviceId);
  params.set("pk", payload.e2ePublicKey);
  params.set("p", String(payload.port));
  const encodedHosts = payload.endpoints.map((ep) => {
    const cleanHost = ep.host.replace(/^\[|\]$/g, "");
    const hostPart = cleanHost.includes(":") ? `[${cleanHost}]` : cleanHost;
    return ep.port === payload.port ? hostPart : `${hostPart}:${ep.port}`;
  });
  params.set("h", encodedHosts.join(","));
  if (payload.deviceName) params.set("n", payload.deviceName);
  if (payload.deviceColor) params.set("c", payload.deviceColor);
  if (payload.pairToken) params.set("t", payload.pairToken);
  return `aa-lan://v1?${params.toString()}`;
}

export function parseLanPairingUri(raw: string): LanPairingUriPayload | null {
  const trimmed = raw.trim();
  if (!trimmed.toLowerCase().startsWith("aa-lan://")) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  const versionHost = url.hostname.toLowerCase();
  if (versionHost !== "v1") return null;

  const deviceId = url.searchParams.get("id")?.trim() ?? "";
  const e2ePublicKey = url.searchParams.get("pk")?.trim() ?? "";
  const portRaw = url.searchParams.get("p")?.trim() ?? "";
  const hostsRaw = url.searchParams.get("h")?.trim() ?? "";
  const port = Number.parseInt(portRaw || String(resolveDefaultLanPort()), 10);
  if (!deviceId || !e2ePublicKey || !Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }
  try {
    decodeBase64Url32Strict(e2ePublicKey, "pk");
  } catch {
    return null;
  }

  const endpoints: LanEndpointSpec[] = [];
  const seen = new Set<string>();
  for (const part of hostsRaw.split(",")) {
    const parsed = parseEndpointString(part, port, part.endsWith(".local") ? "mdns" : "lan");
    if (!parsed) continue;
    const key = formatEndpointHostPort(parsed.host, parsed.port);
    if (seen.has(key)) continue;
    seen.add(key);
    endpoints.push(parsed);
  }
  if (endpoints.length === 0) return null;

  const deviceName = url.searchParams.get("n")?.trim() || undefined;
  const deviceColor = url.searchParams.get("c")?.trim() || undefined;
  const pairToken = url.searchParams.get("t")?.trim() || undefined;
  return {
    version: 1,
    deviceId,
    e2ePublicKey,
    port,
    endpoints,
    ...(deviceName ? { deviceName } : {}),
    ...(deviceColor ? { deviceColor } : {}),
    ...(pairToken ? { pairToken } : {}),
  };
}

export function dedupeEndpoints(endpoints: readonly LanEndpointSpec[]): LanEndpointSpec[] {
  const result: LanEndpointSpec[] = [];
  const seen = new Set<string>();
  for (const ep of endpoints) {
    const key = formatEndpointHostPort(ep.host, ep.port).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({
      host: ep.host.trim().replace(/^\[|\]$/g, ""),
      port: ep.port,
      kind: ep.kind,
      ...(ep.label ? { label: ep.label } : {}),
      ...(ep.interface_name ? { interface_name: ep.interface_name } : {}),
    });
  }
  return result;
}
