import { AsyncLocalStorage } from "node:async_hooks";

import { InvalidArgumentError, MeshCallError, type RpcContext } from "meshcall";

export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
export const EXIT_USAGE = 2;
export const EXIT_NOT_RUNNING = 3;
export const EXIT_ALREADY_RUNNING = 4;
export const EXIT_LOCK_UNRESPONSIVE = 5;

export type MeshSurface = "local" | "remote" | "lan";

export type CallerKind =
  | "local_admin"
  | "local_client"
  | "remote_e2e_client"
  | "remote_plain_client"
  | "lan_e2e_client"
  | "mcp"
  | "control_plane";

export type ClientAuthorPlatform =
  | "desktop"
  | "web"
  | "web_mobile"
  | "ios"
  | "android"
  | "cli"
  | "mcp";

export type CallerRole = "owner" | "collaborator";

export const CLIENT_PLATFORM_METADATA_KEY = "aa-client-platform";
export const CLIENT_USER_NAME_METADATA_KEY = "aa-client-user-name";

const ALLOWED_CLIENT_PLATFORMS: ReadonlySet<string> = new Set([
  "desktop",
  "web",
  "web_mobile",
  "ios",
  "android",
  "cli",
  "mcp",
]);

export function parseClientAuthorPlatform(raw: unknown): ClientAuthorPlatform | undefined {
  if (typeof raw !== "string") return undefined;
  const normalized = raw.trim().toLowerCase();
  return ALLOWED_CLIENT_PLATFORMS.has(normalized) ? (normalized as ClientAuthorPlatform) : undefined;
}

export function parseClientUserName(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().replace(/\s+/gu, " ");
  if (!trimmed) return undefined;
  return trimmed.slice(0, 64);
}

export interface ParsedSharePrincipal {
  shareId: string;
  userId: string;
  clientId: string;
}

const SHARE_PRINCIPAL_RE = /^share:([^/]+)\/user:([^/]+)\/client:(.+)$/;

/** Parse a router-verified collaborator tunnel principal (`share:<shareId>/user:<uid>/client:<cid>`). */
export function parseSharePrincipal(principal: string | null | undefined): ParsedSharePrincipal | null {
  if (typeof principal !== "string" || !principal.startsWith("share:")) return null;
  const match = SHARE_PRINCIPAL_RE.exec(principal.trim());
  if (!match) return null;
  const [, shareId, userId, clientId] = match;
  if (!shareId || !userId || !clientId) return null;
  return { shareId, userId, clientId };
}

export interface CallerIdentity {
  surface: MeshSurface;
  kind: CallerKind;
  /** Stable attribution id: `local:<machine_id>` | `e2e:<peer_key>` | `principal:<token_principal>` */
  clientId: string;
  label?: string;
  /** Validated client surface that initiated this call (`desktop` / `web` / `web_mobile` / `ios` / `android` / `cli` / `mcp`). */
  clientPlatform?: ClientAuthorPlatform;
  /** Authorization role (`owner` default; `collaborator` for shared-device access). */
  role?: CallerRole;
  /** Active device share id when `role === "collaborator"`. */
  shareId?: string;
  /** Account user id of the caller when known from router principal / paired client / profile. */
  userId?: string;
  /** Human-readable display name of the caller when known. */
  userDisplayName?: string;
  e2ePeerKey?: string;
  tunnelId?: string;
  tunnelSealed?: boolean;
  tokenPrincipal?: string;
  /** Jump hop depth on `surface === "lan"` (`0` direct client, `>= 1` relayed via a 1-hop jump host). */
  lanHop?: number;
}

export function isCollaboratorCaller(caller: CallerIdentity | undefined): boolean {
  return caller?.role === "collaborator";
}

const callerStorage = new AsyncLocalStorage<CallerIdentity>();

export function runWithCaller<T>(caller: CallerIdentity, fn: () => T): T {
  return callerStorage.run(caller, fn);
}

export function getCurrentCaller(): CallerIdentity | undefined {
  return callerStorage.getStore();
}

/**
 * Default caller resolution shared by Connector v3 business services (`Device`, `Agents`,
 * `Terminals`, `Logs`, `Previews`) when invoked directly outside the full `DeviceGate` wrapper.
 */
export function defaultResolveCaller(ctx: RpcContext): CallerIdentity {
  const current = getCurrentCaller();
  if (current) return current;
  const clientPlatform = parseClientAuthorPlatform(ctx.metadata[CLIENT_PLATFORM_METADATA_KEY]);
  if (ctx.e2e?.peerKey) {
    return {
      surface: "remote",
      kind: "remote_e2e_client",
      clientId: `e2e:${ctx.e2e.peerKey}`,
      ...(clientPlatform ? { clientPlatform } : {}),
      e2ePeerKey: ctx.e2e.peerKey,
      ...(ctx.tunnel ? { tunnelId: ctx.tunnel.id, tunnelSealed: ctx.tunnel.sealed } : {}),
      ...(ctx.tokenPrincipal ? { tokenPrincipal: ctx.tokenPrincipal } : {}),
    };
  }
  const principal = ctx.tunnel?.principal || ctx.tokenPrincipal || undefined;
  if (principal) {
    const parsedShare = ctx.tunnel ? parseSharePrincipal(ctx.tunnel.principal) : null;
    const declaredUserName = parseClientUserName(ctx.metadata[CLIENT_USER_NAME_METADATA_KEY]);
    return {
      surface: ctx.tunnel ? "remote" : "local",
      kind: ctx.tunnel ? "remote_plain_client" : "local_client",
      clientId: `principal:${principal}`,
      ...(clientPlatform ? { clientPlatform } : {}),
      ...(parsedShare
        ? {
            role: "collaborator" as const,
            shareId: parsedShare.shareId,
            userId: parsedShare.userId,
            ...(declaredUserName ? { userDisplayName: declaredUserName } : {}),
          }
        : {}),
      ...(ctx.tunnel ? { tunnelId: ctx.tunnel.id, tunnelSealed: ctx.tunnel.sealed } : {}),
      tokenPrincipal: principal,
    };
  }
  return {
    surface: "local",
    kind: "local_client",
    clientId: "local:default",
    ...(clientPlatform ? { clientPlatform } : {}),
  };
}

const X25519_PUB_KEY_RE = /^[A-Za-z0-9_-]{43}$/;

/**
 * Validate a canonical unpadded base64url-encoded 32-byte X25519 public key.
 * Rejects malformed characters, wrong byte lengths, and non-canonical trailing bits.
 */
export function assertX25519PublicKey(
  raw: string,
  options: { field?: string; reason?: string } = {},
): string {
  const trimmed = raw.trim();
  const field = options.field ?? "client_pub_key";
  const reason = options.reason ?? "invalid_client_pub_key";
  if (!X25519_PUB_KEY_RE.test(trimmed)) {
    throw new InvalidArgumentError(`${field} must be a canonical 32-byte base64url X25519 public key`, {
      details: { field, reason },
    });
  }
  const bytes = Buffer.from(trimmed, "base64url");
  if (bytes.byteLength !== 32 || bytes.toString("base64url") !== trimmed) {
    throw new InvalidArgumentError(`${field} must be a canonical 32-byte base64url X25519 public key`, {
      details: { field, reason },
    });
  }
  return trimmed;
}

export function epochMismatchError(expectedEpoch: string, actualEpoch: string): MeshCallError {
  return new MeshCallError("failed_precondition", "Timeline epoch mismatch; reload snapshot", {
    retryable: false,
    details: {
      reason: "epoch_mismatch",
      expected_epoch: expectedEpoch,
      actual_epoch: actualEpoch,
    },
  });
}

export function notControllerError(controllerId?: string | null): MeshCallError {
  return new MeshCallError("failed_precondition", "Caller is not the active terminal controller", {
    retryable: false,
    details: {
      reason: "not_controller",
      ...(controllerId ? { controller_id: controllerId } : {}),
    },
  });
}

export function e2ePeerRequiredError(message = "Authenticated E2E peer is required"): MeshCallError {
  return new MeshCallError("permission_denied", message, {
    retryable: false,
    details: { reason: "e2e_peer_required" },
  });
}

export function mcpForbiddenError(serviceName: string): MeshCallError {
  return new MeshCallError(
    "permission_denied",
    `${serviceName} does not allow MCP or control-plane direct calls`,
    {
      retryable: false,
      details: { reason: "mcp_forbidden", service: serviceName },
    },
  );
}

export function pairingRateLimitedError(retryAfterSeconds: number): MeshCallError {
  return new MeshCallError("resource_exhausted", "Pairing temporarily paused due to repeated failures", {
    retryable: true,
    details: { reason: "pairing_rate_limited", retry_after_seconds: retryAfterSeconds },
  });
}

export function collaboratorForbiddenError(serviceName: string, methodName: string): MeshCallError {
  return new MeshCallError(
    "permission_denied",
    `Collaborator access does not permit ${serviceName}/${methodName}`,
    {
      retryable: false,
      details: { reason: "collaborator_forbidden", service: serviceName, method: methodName },
    },
  );
}

export function lanScopeForbiddenError(serviceName: string, methodName: string): MeshCallError {
  return new MeshCallError(
    "permission_denied",
    `LAN service access does not permit ${serviceName}/${methodName}`,
    {
      retryable: false,
      details: { reason: "lan_scope_forbidden", service: serviceName, method: methodName },
    },
  );
}

export function lanRelayHopLimitError(): MeshCallError {
  return new MeshCallError(
    "permission_denied",
    "LAN jump relay is strictly limited to 1 hop; chained relays are not permitted",
    {
      retryable: false,
      details: { reason: "lan_relay_hop_limit" },
    },
  );
}

export function lanRelayNotPermittedError(
  reason: "lan_relay_disabled" | "lan_relay_not_permitted_by_target" = "lan_relay_disabled",
  message = "LAN jump relay is not enabled for this device",
): MeshCallError {
  return new MeshCallError("permission_denied", message, {
    retryable: false,
    details: { reason },
  });
}
