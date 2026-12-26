/**
 * Embedded `meshcall-router` for the work machine (`LocalMesh` transport, spec §1.1 / §1.10).
 *
 * - Always bound to `127.0.0.1` (random port unless overridden), `dataDir/local-router-auth.json` is `0600`,
 *   written atomically, holds a single random user `local` (PBKDF2-SHA256 hash) and **no anonymous user**.
 * - The `local` user can register the LocalAdmin + 7 business services and call them plus the Router's
 *   Auth / Tunnel / Registry built-ins, so the host itself can mint scoped tokens and local tunnels.
 * - Admin tokens (principal `local_admin`) may call `aa.v3.LocalAdmin`; client tokens / tunnels
 *   (principal `local_client[:x]`) never can, and can never reach `aa.v3.DeviceAdmin`.
 */

import { pbkdf2Sync, randomBytes } from "node:crypto";
import { unlinkSync } from "node:fs";
import * as path from "node:path";

import {
  findRouterBinary,
  InvalidArgumentError,
  LocalRouter,
  Mesh,
  Router,
  RouterCredentials,
  type IssuedToken,
  type OpenedTunnel,
  type RouterScope,
} from "meshcall";

import { ensureSecureDirSync, writeAtomicFileSync } from "../common/paths.js";
import { BUSINESS_SERVICES, LOCAL_ADMIN_SERVICE } from "../security/device-gate.js";

export const LOCAL_ROUTER_AUTH_FILE = "local-router-auth.json";
export const LOCAL_ROUTER_USER = "local";
export const PLUGIN_HOST_ROUTER_USER = "plugin_host";
export const PLUGIN_RUNTIME_SERVICE = "aa.plugin.v1.Runtime";
export const PLUGIN_HOST_SERVICE = "aa.plugin.v1.Host";
export const LOCAL_ADMIN_PRINCIPAL = "local_admin";
export const LOCAL_CLIENT_PRINCIPAL = "local_client";

export interface PluginHostBootstrapAuth {
  readonly username: string;
  readonly password: string;
}

const REGISTRY_SERVICE = "meshcall.router.v1.Registry";
const ROUTER_BUILTIN_CALL_PATTERNS = [
  "meshcall.router.v1.AuthService/*",
  "meshcall.router.v1.TunnelService/*",
  `${REGISTRY_SERVICE}/*`,
] as const;

const PBKDF2_ITERATIONS = 600_000;
const DEFAULT_ADMIN_TOKEN_TTL_SECONDS = 24 * 3600;
const DEFAULT_CLIENT_TOKEN_TTL_SECONDS = 3600;
const DEFAULT_TUNNEL_TTL_SECONDS = 4 * 3600;
const PRINCIPAL_SUFFIX_RE = /^[A-Za-z0-9._-]{1,64}$/;

export interface LocalRouterHostOptions {
  /** Directory holding the 0600 auth file. */
  dataDir: string;
  /** Listen host (defaults to 127.0.0.1). */
  host?: string;
  /** Listen port (defaults to 0 = ephemeral). */
  port?: number;
  /** Explicit `meshcall-router` binary (defaults to meshcall's lookup / `MESHCALL_ROUTER_BINARY`). */
  binaryPath?: string;
  /** Extra CORS origins for browser / WebView HTTP calls to the local Router. */
  httpCorsOrigins?: string[];
}

export interface LocalRouterDescriptor {
  url: string;
  http_url: string;
  pid: number | null;
}

export interface LocalClientTokenOptions {
  /** Subset of the 7 business services (default: all). Never LocalAdmin / DeviceAdmin. */
  scopes?: readonly string[];
  ttlSeconds?: number;
  /** Optional label: principal becomes `local_client` or `local_client:<label>`. */
  principal?: string;
}

export interface OpenLocalTunnelOptions extends LocalClientTokenOptions {
  /** The local business instance (the active `device_id` / machine id the services are mounted under). */
  instanceId: string;
}

/** `pbkdf2-sha256$600000$<salt_hex>$<key_hex>` as expected by `meshcall-router --auth-file`. */
export function hashRouterPassword(password: string, salt: Uint8Array = randomBytes(16)): string {
  const saltBuf = Buffer.from(salt);
  const key = pbkdf2Sync(password, saltBuf, PBKDF2_ITERATIONS, 32, "sha256");
  return `pbkdf2-sha256$${PBKDF2_ITERATIONS}$${saltBuf.toString("hex")}$${key.toString("hex")}`;
}

export function resolveLocalRouterBinary(explicit?: string): string {
  return findRouterBinary(explicit);
}

/** Validates a requested scope list: only the business services may ever be handed to local clients. */
export function resolveLocalClientScopes(scopes?: readonly string[]): string[] {
  const requested = scopes === undefined ? [...BUSINESS_SERVICES] : [...new Set(scopes)];
  if (requested.length === 0) {
    throw new InvalidArgumentError("scopes must not be empty", {
      details: { field: "scopes", reason: "scopes_empty" },
    });
  }
  for (const scope of requested) {
    if (!BUSINESS_SERVICES.has(scope)) {
      throw new InvalidArgumentError(`Scope ${scope} cannot be granted to local clients`, {
        details: { field: "scopes", reason: "scope_not_allowed", service: scope },
      });
    }
  }
  return requested;
}

export function localClientPrincipal(label?: string): string {
  if (label === undefined || label === "") return LOCAL_CLIENT_PRINCIPAL;
  const suffix = label.startsWith(`${LOCAL_CLIENT_PRINCIPAL}:`)
    ? label.slice(LOCAL_CLIENT_PRINCIPAL.length + 1)
    : label;
  if (suffix === LOCAL_CLIENT_PRINCIPAL) return LOCAL_CLIENT_PRINCIPAL;
  if (!PRINCIPAL_SUFFIX_RE.test(suffix)) {
    throw new InvalidArgumentError("principal label must match [A-Za-z0-9._-]{1,64}", {
      details: { field: "principal", reason: "invalid_principal" },
    });
  }
  return `${LOCAL_CLIENT_PRINCIPAL}:${suffix}`;
}

export class LocalRouterHost {
  readonly options: LocalRouterHostOptions;
  readonly authFilePath: string;
  #router: LocalRouter | undefined;
  #adminMesh: Mesh | undefined;
  #password = "";
  #pluginHostPassword = "";
  #starting: Promise<LocalRouterDescriptor> | undefined;

  constructor(options: LocalRouterHostOptions) {
    this.options = options;
    this.authFilePath = path.join(options.dataDir, LOCAL_ROUTER_AUTH_FILE);
  }

  get isRunning(): boolean {
    return this.#router !== undefined && this.#router.isRunning;
  }

  get url(): string {
    return this.#requireRouter().url;
  }

  get httpUrl(): string {
    return this.#requireRouter().httpUrl;
  }

  get pid(): number | undefined {
    return this.#router?.pid;
  }

  async start(): Promise<LocalRouterDescriptor> {
    if (this.#router) return this.#descriptor();
    this.#starting ??= this.#doStart().finally(() => {
      this.#starting = undefined;
    });
    return this.#starting;
  }

  async #doStart(): Promise<LocalRouterDescriptor> {
    ensureSecureDirSync(this.options.dataDir);
    this.#password = randomBytes(24).toString("base64url");
    this.#pluginHostPassword = randomBytes(24).toString("base64url");

    const localRegisterServices = [LOCAL_ADMIN_SERVICE, ...BUSINESS_SERVICES, PLUGIN_HOST_SERVICE];
    const authPayload = {
      users: [
        {
          username: LOCAL_ROUTER_USER,
          password_hash: hashRouterPassword(this.#password),
          roles: ["client", "server"],
          register: localRegisterServices,
          call: [
            ...localRegisterServices.map((service) => `${service}/*`),
            `${PLUGIN_RUNTIME_SERVICE}/*`,
            ...ROUTER_BUILTIN_CALL_PATTERNS,
          ],
        },
        {
          username: PLUGIN_HOST_ROUTER_USER,
          password_hash: hashRouterPassword(this.#pluginHostPassword),
          roles: ["client", "server"],
          register: [PLUGIN_RUNTIME_SERVICE],
          call: [`${PLUGIN_HOST_SERVICE}/*`],
        },
      ],
    };
    writeAtomicFileSync(this.authFilePath, `${JSON.stringify(authPayload, null, 2)}\n`, 0o600);

    let router: LocalRouter | undefined;
    try {
      // Disable circuit breaking on the single-instance local router (`aa.v3.LocalAdmin` etc.):
      // meshcall-router v0.5.0 requires threshold >= 1, so Int32 max effectively disables tripping.
      // Scope the env override strictly to `LocalRouter.start` so it does not leak to other children.
      const prevThreshold = process.env.MESHCALL_ROUTER_BREAKER_THRESHOLD;
      const prevCooldown = process.env.MESHCALL_ROUTER_BREAKER_COOLDOWN;
      process.env.MESHCALL_ROUTER_BREAKER_THRESHOLD ??= "2147483647";
      process.env.MESHCALL_ROUTER_BREAKER_COOLDOWN ??= "1ms";
      try {
        router = await LocalRouter.start({
          host: this.options.host ?? "127.0.0.1",
          port: this.options.port ?? 0,
          authFile: this.authFilePath,
          binaryPath: findRouterBinary(this.options.binaryPath),
          ...(this.options.httpCorsOrigins ? { httpCorsOrigins: this.options.httpCorsOrigins } : {}),
        });
      } finally {
        if (prevThreshold === undefined) delete process.env.MESHCALL_ROUTER_BREAKER_THRESHOLD;
        else process.env.MESHCALL_ROUTER_BREAKER_THRESHOLD = prevThreshold;
        if (prevCooldown === undefined) delete process.env.MESHCALL_ROUTER_BREAKER_COOLDOWN;
        else process.env.MESHCALL_ROUTER_BREAKER_COOLDOWN = prevCooldown;
      }
      this.#router = router;
      this.#adminMesh = await Mesh.connect(new Router(router.url), {
        credentials: this.localServerCredentials(),
      });
    } catch (error) {
      this.#router = undefined;
      this.#adminMesh = undefined;
      this.#password = "";
      this.#pluginHostPassword = "";
      await router?.close().catch(() => undefined);
      try {
        unlinkSync(this.authFilePath);
      } catch {
        // already gone
      }
      throw error;
    }
    return this.#descriptor();
  }

  /** Credentials of the `local` router user: used by the Connector to mount `LocalMesh` services. */
  localServerCredentials(): RouterCredentials {
    if (this.#password === "") throw new Error("LocalRouterHost is not started");
    return RouterCredentials.basic(LOCAL_ROUTER_USER, this.#password);
  }

  /** Least-privilege credentials for the isolated Plugin Host subprocess (`aa.plugin.v1.*` only). */
  pluginHostCredentials(): RouterCredentials {
    const auth = this.pluginHostBootstrapAuth();
    return RouterCredentials.basic(auth.username, auth.password);
  }

  /** In-memory bootstrap credentials delivered once over stdin to the isolated Plugin Host subprocess. */
  pluginHostBootstrapAuth(): PluginHostBootstrapAuth {
    if (this.#pluginHostPassword === "") throw new Error("LocalRouterHost is not started");
    return { username: PLUGIN_HOST_ROUTER_USER, password: this.#pluginHostPassword };
  }

  /**
   * Token (principal `local_admin`) that may call `aa.v3.LocalAdmin` plus the business services.
   * Note: meshcall@0.5.0 refuses `meshcall.router.v1.*` built-ins as token scopes
   * ("scopes require unique, concrete business service names"), so tokens cannot carry Registry access;
   * only the `local` router user (see `localServerCredentials()`) can call `meshcall.router.v1.Registry`.
   */
  async issueAdminToken(ttlSeconds: number = DEFAULT_ADMIN_TOKEN_TTL_SECONDS): Promise<IssuedToken> {
    const scopes: RouterScope[] = [
      { service: LOCAL_ADMIN_SERVICE, methods: ["*"] },
      ...[...BUSINESS_SERVICES].map((service): RouterScope => ({ service, methods: ["*"] })),
    ];
    return this.#requireAdmin().auth.issueToken(scopes, ttlSeconds, {
      principal: LOCAL_ADMIN_PRINCIPAL,
    });
  }

  /** Scoped token (principal `local_client[:x]`) for the business services only: never LocalAdmin / DeviceAdmin. */
  async issueLocalClientToken(options: LocalClientTokenOptions = {}): Promise<IssuedToken> {
    const services = resolveLocalClientScopes(options.scopes);
    const principal = localClientPrincipal(options.principal);
    const scopes: RouterScope[] = services.map((service): RouterScope => ({
      service,
      methods: ["*"],
    }));
    return this.#requireAdmin().auth.issueToken(
      scopes,
      options.ttlSeconds ?? DEFAULT_CLIENT_TOKEN_TTL_SECONDS,
      { principal },
    );
  }

  /** Plain local tunnel (`mtun_…`) to the business instance, scopes ⊆ business services. */
  async openLocalTunnel(options: OpenLocalTunnelOptions): Promise<OpenedTunnel> {
    const services = resolveLocalClientScopes(options.scopes);
    const principal = localClientPrincipal(options.principal);
    return this.#requireAdmin().tunnels.open({
      instance: options.instanceId,
      scopes: services,
      principal,
      ttlSeconds: options.ttlSeconds ?? DEFAULT_TUNNEL_TTL_SECONDS,
    });
  }

  async stop(): Promise<void> {
    const mesh = this.#adminMesh;
    const router = this.#router;
    this.#adminMesh = undefined;
    this.#router = undefined;
    this.#password = "";
    this.#pluginHostPassword = "";
    if (mesh) await mesh.close().catch(() => undefined);
    if (router) await router.close().catch(() => undefined);
    try {
      unlinkSync(this.authFilePath);
    } catch {
      // already gone
    }
  }

  #descriptor(): LocalRouterDescriptor {
    const router = this.#requireRouter();
    return { url: router.url, http_url: router.httpUrl, pid: router.pid ?? null };
  }

  #requireRouter(): LocalRouter {
    if (!this.#router) throw new Error("LocalRouterHost is not started");
    return this.#router;
  }

  #requireAdmin(): Mesh {
    if (!this.#adminMesh) throw new Error("LocalRouterHost is not started");
    return this.#adminMesh;
  }
}
