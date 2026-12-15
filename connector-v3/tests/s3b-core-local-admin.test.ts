import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { LocalRouter, Mesh, MeshCallError, Router, contractWarnings, generateE2EKey, renderContract } from "meshcall";

import type { CallerIdentity } from "../src/common/caller.js";
import { computeSasCommit } from "../src/common/crockford.js";
import { LocalRouterHost } from "../src/host/local-router-host.js";
import { SasPairingManager, type SasPairingResolveResult } from "../src/security/sas-pairing.js";
import { DeviceService } from "../src/services/device-service.js";
import {
  LocalAdminService,
  type LocalAdminAccessToken,
  type LocalAdminAuthStatus,
  type LocalAdminController,
  type LocalAdminLoginState,
  type LocalAdminStatus,
} from "../src/services/local-admin-service.js";
import { LogsService } from "../src/services/logs-service.js";
import { LogStore } from "../src/storage/log-store.js";
import { StateDb, type PairedClientRecord } from "../src/storage/state-db.js";

const INSTANCE = "dev-s3b-local-admin";

function enableStrictMode(t: test.TestContext): void {
  const prev = process.env.MESHCALL_STRICT;
  process.env.MESHCALL_STRICT = "1";
  t.after(() => {
    if (prev === undefined) delete process.env.MESHCALL_STRICT;
    else process.env.MESHCALL_STRICT = prev;
  });
}

function makeTempDir(t: test.TestContext): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aa-s3b-ladmin-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function reasonOf(err: unknown): string | undefined {
  return (err as { details?: { reason?: string } | null }).details?.reason;
}

function baseStatus(): LocalAdminStatus {
  return {
    pid: process.pid,
    instance_nonce: "nonce-1",
    host_mode: "rpc",
    connector_version: "3.0.0-alpha.1",
    data_dir: "/tmp/aa",
    started_at: "2026-12-01T00:00:00.000Z",
    router_url: "ws://127.0.0.1:1",
    http_url: "http://127.0.0.1:1",
    logged_in: false,
    online: false,
    mode: null,
    needs_enrollment_choice: false,
    active_profile_id: null,
    server_url: null,
    user: null,
    device_id: null,
    device_name: null,
    device_color: null,
    allow_mcp: true,
    allow_local_mcp: true,
    allow_cloud_mcp: false,
    mcp_url: "http://127.0.0.1:18940/mcp",
    e2e_public_key: null,
    connection: "offline",
    last_error: null,
    remote_logout_seq: 0,
  };
}

/** In-memory controller; pairing / clients use a real StateDb + SasPairingManager, tokens use a real LocalRouterHost. */
class FakeController implements LocalAdminController {
  status = baseStatus();
  readonly statusListeners = new Set<(s: LocalAdminStatus) => void>();
  readonly calls: string[] = [];
  readonly shutdowns: Array<string | undefined> = [];
  cacheCleared = 0;
  loginPolls = 0;

  constructor(
    readonly stateDb: StateDb,
    readonly pairing: SasPairingManager,
    readonly host: LocalRouterHost,
    readonly profileId: string,
  ) {}

  setStatus(patch: Partial<LocalAdminStatus>): void {
    this.status = { ...this.status, ...patch };
    for (const l of [...this.statusListeners]) l(this.status);
  }

  getStatus() {
    return this.status;
  }
  subscribeStatus(listener: (s: LocalAdminStatus) => void) {
    this.statusListeners.add(listener);
    return () => void this.statusListeners.delete(listener);
  }
  shutdown(reason?: string) {
    this.shutdowns.push(reason);
  }

  getAuthStatus(): LocalAdminAuthStatus {
    return {
      logged_in: this.status.logged_in,
      profile_id: this.status.active_profile_id,
      server_url: this.status.server_url,
      user: this.status.user,
      access_level: this.status.logged_in ? "full" : null,
      expires_at: this.status.logged_in ? "2026-12-01T01:00:00.000Z" : null,
      needs_enrollment_choice: this.status.needs_enrollment_choice,
      pending_login: null,
    };
  }
  async loginStart(input: { serverUrl?: string; accessLevel: "device" | "full" }) {
    this.calls.push(`loginStart:${input.serverUrl ?? "-"}:${input.accessLevel}`);
    return {
      server_url: input.serverUrl ?? "https://aa.example.com",
      user_code: "K7M2-9P4X",
      verification_uri: "https://aa.example.com/claim",
      verification_uri_complete: "https://aa.example.com/claim?code=K7M2-9P4X",
      access_level: input.accessLevel,
      expires_at: "2026-12-01T00:10:00.000Z",
      interval_seconds: 5,
    };
  }
  async loginHandoffStart(input: { serverUrl: string; userId: string; loginToken: string }) {
    this.calls.push(`loginHandoffStart:${input.serverUrl}:${input.userId}`);
    return {
      server_url: input.serverUrl,
      user_id: input.userId,
      status: "pending_web_confirm" as const,
      expires_at: "2026-12-01T00:05:00.000Z",
      interval_seconds: 2,
    };
  }
  #approved(): LocalAdminLoginState {
    this.setStatus({
      logged_in: true,
      active_profile_id: this.profileId,
      server_url: "https://aa.example.com",
      user: { id: "u-1", email: "a@b.c" },
      needs_enrollment_choice: true,
    });
    return { status: "approved", interval_seconds: null, auth: this.getAuthStatus() };
  }
  async loginPoll(): Promise<LocalAdminLoginState> {
    this.loginPolls++;
    if (this.loginPolls < 2) return { status: "pending", interval_seconds: 5, auth: null };
    return this.#approved();
  }
  async loginCancel(): Promise<{ cancelled: boolean }> {
    this.calls.push("loginCancel");
    return { cancelled: true };
  }
  async *watchLogin(signal: AbortSignal): AsyncIterable<LocalAdminLoginState> {
    yield { status: "pending", interval_seconds: 5, auth: null };
    await new Promise((r) => setTimeout(r, 20));
    if (signal.aborted) return;
    yield { status: "expired", interval_seconds: null, auth: null };
  }
  async getAccessToken(input: { minValiditySeconds?: number }): Promise<LocalAdminAccessToken> {
    this.calls.push(`getAccessToken:${input.minValiditySeconds ?? "-"}`);
    return {
      access_token: "at-full-1",
      access_level: "full",
      expires_at: "2026-12-01T01:00:00.000Z",
      server_url: "https://aa.example.com",
      user_id: "u-1",
    };
  }
  async logout(input: { unbind: boolean }) {
    this.calls.push(`logout:${input.unbind}`);
    this.setStatus({ ...baseStatus(), pid: this.status.pid });
    return { loggedOut: true, unbound: input.unbind };
  }

  async goOnline(input: { mode?: "encrypted" | "normal" }) {
    this.calls.push(`goOnline:${input.mode ?? "-"}`);
    this.setStatus({
      online: true,
      connection: "online",
      needs_enrollment_choice: false,
      mode: input.mode ?? this.status.mode,
      device_id: "dev-uuid-1",
      device_name: "Work Mac",
    });
  }
  async goOffline() {
    this.calls.push("goOffline");
    this.setStatus({ online: false, connection: "offline" });
  }
  async switchMode(mode: "encrypted" | "normal") {
    this.calls.push(`switchMode:${mode}`);
    const nextAllow = mode === "encrypted" ? false : true;
    this.setStatus({
      mode,
      allow_mcp: nextAllow,
      allow_local_mcp: nextAllow,
      allow_cloud_mcp: nextAllow,
      mcp_url: nextAllow ? "http://127.0.0.1:18940/mcp" : null,
    });
  }
  async setMcp(allow: boolean) {
    this.calls.push(`setMcp:${allow}`);
    const allowCloud = this.status.mode === "normal" ? allow : false;
    this.setStatus({
      allow_mcp: allow || allowCloud,
      allow_local_mcp: allow,
      allow_cloud_mcp: allowCloud,
      mcp_url: allow ? "http://127.0.0.1:18940/mcp" : null,
    });
    return this.status.allow_mcp;
  }
  async setMcpPolicy(input: { allowLocalMcp?: boolean; allowCloudMcp?: boolean }) {
    this.calls.push(`setMcpPolicy:${String(input.allowLocalMcp)}:${String(input.allowCloudMcp)}`);
    if (input.allowCloudMcp === true && this.status.mode === "encrypted") {
      throw new MeshCallError("failed_precondition", "Cloud MCP is disabled in encrypted mode", {
        retryable: false,
        details: { reason: "cloud_mcp_forbidden_in_encrypted_mode" },
      });
    }
    const nextLocal = input.allowLocalMcp ?? this.status.allow_local_mcp;
    const nextCloud =
      this.status.mode === "normal" ? (input.allowCloudMcp ?? this.status.allow_cloud_mcp) : false;
    this.setStatus({
      allow_mcp: nextLocal || nextCloud,
      allow_local_mcp: nextLocal,
      allow_cloud_mcp: nextCloud,
      mcp_url: nextLocal ? "http://127.0.0.1:18940/mcp" : null,
    });
    return {
      allowMcp: this.status.allow_mcp,
      allowLocalMcp: this.status.allow_local_mcp,
      allowCloudMcp: this.status.allow_cloud_mcp,
    };
  }
  localMcpToken = "aamcp_local_fake_token_1";
  async getLocalMcpConfig() {
    this.calls.push("getLocalMcpConfig");
    return {
      allow_mcp: this.status.allow_local_mcp,
      mode: this.status.mode,
      url: this.status.allow_local_mcp ? this.status.mcp_url : null,
      token: this.status.allow_local_mcp ? this.localMcpToken : null,
      data_dir: this.status.data_dir,
      stdio_command: "aa-connector",
      stdio_args: ["mcp", "serve"],
      stdio_env: {},
    };
  }
  async rotateLocalMcpToken() {
    this.calls.push("rotateLocalMcpToken");
    this.localMcpToken = "aamcp_local_fake_token_2";
    return this.getLocalMcpConfig();
  }
  serviceProxy: { mode: "system" | "direct" | "custom"; url: string | null; noProxy: string | null } = {
    mode: "system",
    url: null,
    noProxy: null,
  };
  getServiceProxy() {
    this.calls.push("getServiceProxy");
    return { ...this.serviceProxy };
  }
  setServiceProxy(input: { mode: "system" | "direct" | "custom"; url: string | null; noProxy: string | null }) {
    this.calls.push(`setServiceProxy:${input.mode}:${input.url ?? ""}`);
    this.serviceProxy = { ...input };
    return { ...this.serviceProxy };
  }

  async openLocalTunnel(input: { scopes: string[]; ttlSeconds?: number; principal?: string }) {
    const tunnel = await this.host.openLocalTunnel({
      instanceId: INSTANCE,
      scopes: input.scopes,
      ...(input.ttlSeconds !== undefined ? { ttlSeconds: input.ttlSeconds } : {}),
      ...(input.principal !== undefined ? { principal: input.principal } : {}),
    });
    return {
      router_url: this.host.url,
      http_url: this.host.httpUrl,
      credential: tunnel.credential,
      device_id: INSTANCE,
      tunnel_id: tunnel.tunnel_id,
      principal: tunnel.principal,
      expires_at: new Date(tunnel.expires_at_unix_ms).toISOString(),
    };
  }
  async issueLocalToken(input: { scopes: string[]; ttlSeconds?: number; principal?: string }) {
    const token = await this.host.issueLocalClientToken({
      scopes: input.scopes,
      ...(input.ttlSeconds !== undefined ? { ttlSeconds: input.ttlSeconds } : {}),
      ...(input.principal !== undefined ? { principal: input.principal } : {}),
    });
    return {
      token: token.token,
      token_id: token.token_id,
      principal: token.principal ?? "local_client",
      router_url: this.host.url,
      scopes: token.scopes.map((s) => s.service),
      expires_at: new Date(token.expires_at_unix_ms).toISOString(),
    };
  }

  listPairings(includeTerminal: boolean) {
    return this.pairing.listPairings(this.profileId, { includeTerminal });
  }
  watchPairings(listener: Parameters<SasPairingManager["watchPairings"]>[0]) {
    return this.pairing.watchPairings(listener);
  }
  resolvePairing(input: { pairingId: string; decision: "allow" | "approve" | "reject"; expectedSasCode?: string }): SasPairingResolveResult {
    return this.pairing.resolvePairing({
      profileId: this.profileId,
      pairingId: input.pairingId,
      decision: input.decision,
      ...(input.expectedSasCode !== undefined ? { expectedSasCode: input.expectedSasCode } : {}),
    });
  }

  listClients() {
    return { profileId: this.profileId, clients: this.stateDb.listPairedClients(this.profileId) };
  }
  addClient(input: { clientPubKey: string; clientLabel: string; platform?: string }): PairedClientRecord {
    return this.stateDb.upsertPairedClient({
      profileId: this.profileId,
      clientPubKey: input.clientPubKey,
      clientLabel: input.clientLabel,
      platform: input.platform ?? null,
    });
  }
  revokeClient(clientPubKey: string) {
    this.calls.push(`revokeClient:${clientPubKey}`);
    return this.stateDb.revokePairedClient(this.profileId, clientPubKey);
  }
  clearCache() {
    this.cacheCleared++;
  }
  reportHostUpdateState(state: import("../src/services/local-admin-service.js").DeviceRemoteUpdateState) {
    return state;
  }
  watchHostUpdateCommands() {
    return () => undefined;
  }
}

test("LocalAdmin: strict contract, lifecycle, account, mode rules, local access, pairing and clients", { timeout: 60_000 }, async (t) => {
  enableStrictMode(t);
  const dataDir = makeTempDir(t);
  const stateDb = new StateDb(dataDir);
  t.after(() => stateDb.close());
  const deviceKeys = await generateE2EKey();
  const clientKeys = await generateE2EKey();
  const profileId = "prof-ladmin";
  stateDb.upsertProfileBinding(profileId, "https://aa.example.com", "u-1", {
    enrollOnline: true,
    mode: "encrypted",
    deviceId: "dev-uuid-1",
    e2ePublicKey: deviceKeys.publicKey,
    e2ePrivateKey: deviceKeys.privateKey,
    allowMcp: false,
    deviceName: "Work Mac",
  });
  stateDb.setActiveProfileId(profileId);
  const pairing = new SasPairingManager({ stateDb, enableExpiryTimers: false });
  t.after(() => pairing.dispose());

  const host = new LocalRouterHost({ dataDir });
  await host.start();
  t.after(() => host.stop());

  const controller = new FakeController(stateDb, pairing, host, profileId);
  const admin = new LocalAdminService({ controller, shutdownDelayMs: 20 });

  // Contract: strict clean, and no schema-id clash with the other services of the same mesh.
  assert.equal(contractWarnings(LocalAdminService).length, 0);
  const deviceSvc = new DeviceService({ stateDb, dataDir });
  const contractJson = renderContract([admin, deviceSvc]);
  for (const name of [
    "aa.v3.LocalAdmin",
    "status",
    "watch_status",
    "shutdown",
    "auth_status",
    "login_start",
    "login_poll",
    "login_watch",
    "get_access_token",
    "logout",
    "online",
    "offline",
    "switch_mode",
    "set_mcp",
    "get_local_mcp",
    "rotate_local_mcp_token",
    "open_local_tunnel",
    "issue_local_token",
    "list_pairings",
    "watch_pairings",
    "resolve_pairing",
    "list_clients",
    "add_client",
    "revoke_client",
    "clear_cache",
  ]) {
    assert.ok(contractJson.includes(`"${name}"`), `contract mentions ${name}`);
  }

  // Mount LocalAdmin (untargeted) and Logs (targeted, accepts tunnels) as the local router user.
  const logStore = new LogStore(dataDir);
  const serverMesh = new Mesh(new Router(host.url), { credentials: host.localServerCredentials() });
  serverMesh.mount(admin, { accessLog: false, strict: true });
  serverMesh.mount(new LogsService({ logStore }), {
    instanceId: INSTANCE,
    accessLog: false,
    strict: true,
    acceptTunnels: true,
  });
  await using _serving = await serverMesh.startServing({ instanceId: INSTANCE, accessLog: false, strict: true });

  const adminToken = await host.issueAdminToken(600);
  await using client = await Mesh.connect(new Router(host.url), { token: adminToken.token });
  const call = <Res>(method: string, request: object = {}) => client.unary<object, Res>("aa.v3.LocalAdmin", method, request);

  // ── lifecycle ───────────────────────────────────────────────────────────────
  const status = await call<LocalAdminStatus>("status");
  assert.equal(status.pid, process.pid);
  assert.equal(status.instance_nonce, "nonce-1");
  assert.equal(status.host_mode, "rpc");
  assert.equal(status.logged_in, false);
  assert.equal(status.needs_enrollment_choice, false);

  const watch = client.serverStream<object, LocalAdminStatus>("aa.v3.LocalAdmin", "watch_status", {});
  const first = await watch.next();
  assert.equal(first.done, false);
  assert.equal(first.value.logged_in, false);
  controller.setStatus({ connection: "connecting" });
  const second = await watch.next();
  assert.equal(second.value.connection, "connecting");
  await watch.cancel("done");
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(controller.statusListeners.size, 0, "watch_status unsubscribed on cancel");
  controller.setStatus({ connection: "offline" });

  // ── account ─────────────────────────────────────────────────────────────────
  const authBefore = await call<LocalAdminAuthStatus>("auth_status");
  assert.equal(authBefore.logged_in, false);
  assert.ok(!JSON.stringify(authBefore).includes("token"), "auth_status never carries tokens");

  await assert.rejects(
    () => call("get_access_token"),
    (err: unknown) => reasonOf(err) === "not_logged_in",
  );
  await assert.rejects(
    () => call("online", { mode: "normal" }),
    (err: unknown) => reasonOf(err) === "not_logged_in",
  );
  await assert.rejects(
    () => call("login_start", { server_url: "not a url" }),
    (err: unknown) => err instanceof MeshCallError && err.code === "invalid_argument",
  );

  const started = await call<{ user_code: string; access_level: string; interval_seconds: number }>("login_start", {
    server_url: "https://aa.example.com",
    access_level: "full",
  });
  assert.equal(started.user_code, "K7M2-9P4X");
  assert.equal(started.access_level, "full");
  await call("login_start", {});
  assert.deepEqual(controller.calls.filter((c) => c.startsWith("loginStart")), [
    "loginStart:https://aa.example.com:full",
    "loginStart:-:device",
  ]);

  const loginEvents: string[] = [];
  const loginStream = client.serverStream<object, LocalAdminLoginState>("aa.v3.LocalAdmin", "login_watch", {});
  for await (const ev of loginStream) loginEvents.push(ev.status);
  assert.deepEqual(loginEvents, ["pending", "expired"], "login_watch ends after the terminal state");

  assert.equal((await call<LocalAdminLoginState>("login_poll")).status, "pending");
  const approved = await call<LocalAdminLoginState>("login_poll");
  assert.equal(approved.status, "approved");
  assert.equal(approved.auth?.logged_in, true);
  assert.ok(!JSON.stringify(approved).includes("at-full"), "login state never carries tokens");

  const token = await call<LocalAdminAccessToken>("get_access_token", { min_validity_seconds: 120 });
  assert.equal(token.access_token, "at-full-1");
  assert.ok(controller.calls.includes("getAccessToken:120"));

  // ── online / mode rules ─────────────────────────────────────────────────────
  const afterLogin = await call<LocalAdminStatus>("status");
  assert.equal(afterLogin.needs_enrollment_choice, true);
  await assert.rejects(
    () => call("online", {}),
    (err: unknown) =>
      err instanceof MeshCallError && err.code === "invalid_argument" && reasonOf(err) === "mode_required",
  );
  assert.ok(!controller.calls.some((c) => c.startsWith("goOnline")), "mode_required never reaches the controller");

  const online = await call<LocalAdminStatus>("online", { mode: "encrypted" });
  assert.equal(online.online, true);
  assert.equal(online.mode, "encrypted");
  assert.equal(online.needs_enrollment_choice, false);
  await assert.rejects(
    () => call("online", { mode: "normal" }),
    (err: unknown) => reasonOf(err) === "mode_already_set",
  );
  const onlineAgain = await call<LocalAdminStatus>("online", {});
  assert.equal(onlineAgain.mode, "encrypted");

  // Encrypted mode allows enabling loopback Local MCP (Cloud MCP remains blocked by DeviceGate).
  const encMcpOn = await call<{ allow_mcp: boolean; mcp_url: string | null }>("set_mcp", { allow: true });
  assert.equal(encMcpOn.allow_mcp, true);
  assert.ok(encMcpOn.mcp_url?.startsWith("http://127.0.0.1:"));
  assert.equal((await call<{ allow_mcp: boolean }>("set_mcp", { allow: false })).allow_mcp, false);

  const switched = await call<LocalAdminStatus>("switch_mode", { mode: "normal" });
  assert.equal(switched.mode, "normal");
  const switchedNoop = await call<LocalAdminStatus>("switch_mode", { mode: "normal" });
  assert.equal(switchedNoop.mode, "normal");
  assert.equal(controller.calls.filter((c) => c === "switchMode:normal").length, 1, "same-mode switch is a no-op");
  assert.equal((await call<{ allow_mcp: boolean }>("set_mcp", { allow: true })).allow_mcp, true);

  const offline = await call<LocalAdminStatus>("offline");
  assert.equal(offline.online, false);

  // ── local access (real LocalRouterHost behind the fake controller) ──────────
  await assert.rejects(
    () => call("issue_local_token", { scopes: ["aa.v3.LocalAdmin"] }),
    (err: unknown) => reasonOf(err) === "scope_not_allowed",
  );
  await assert.rejects(
    () => call("open_local_tunnel", { scopes: ["aa.v3.DeviceAdmin"] }),
    (err: unknown) => reasonOf(err) === "scope_not_allowed",
  );
  await assert.rejects(
    () => call("issue_local_token", { principal: "bad principal!" }),
    (err: unknown) => err instanceof MeshCallError && err.code === "invalid_argument",
  );
  await assert.rejects(
    () => call("issue_local_token", { ttl_seconds: 5 }),
    (err: unknown) => err instanceof MeshCallError && err.code === "invalid_argument",
  );

  const localToken = await call<{ token: string; principal: string; scopes: string[] }>("issue_local_token", {
    scopes: ["aa.v3.Logs"],
    principal: "cli",
    ttl_seconds: 300,
  });
  assert.equal(localToken.principal, "local_client:cli");
  assert.deepEqual(localToken.scopes.length, 1);
  await using tokenClient = await Mesh.connect(new Router(host.url), { token: localToken.token });
  const viaToken = await tokenClient.unary<object, { entries: unknown[] }>("aa.v3.Logs", "list", {}, { instance: INSTANCE });
  assert.ok(Array.isArray(viaToken.entries));
  await assert.rejects(() => tokenClient.unary("aa.v3.LocalAdmin", "status", {}));

  const tunnel = await call<{ credential: string; device_id: string; principal: string }>("open_local_tunnel", {
    scopes: ["aa.v3.Logs"],
    principal: "renderer",
  });
  assert.ok(tunnel.credential.startsWith("mtun_"));
  assert.equal(tunnel.device_id, INSTANCE);
  assert.equal(tunnel.principal, "local_client:renderer");
  await using tunnelClient = await Mesh.connect(new Router(host.url), { tunnel: tunnel.credential });
  const viaTunnel = await tunnelClient.unary<object, { entries: unknown[] }>("aa.v3.Logs", "list", {});
  assert.ok(Array.isArray(viaTunnel.entries));

  // ── pairings ────────────────────────────────────────────────────────────────
  assert.deepEqual((await call<{ pairings: unknown[] }>("list_pairings")).pairings, []);
  const pairingStream = client.serverStream<object, { type: string; pairing?: { status: string; sas_code: string | null; pairing_id: string }; pairings?: unknown[] }>(
    "aa.v3.LocalAdmin",
    "watch_pairings",
    {},
  );
  const snapshot = await pairingStream.next();
  assert.equal(snapshot.value.type, "snapshot");
  assert.deepEqual(snapshot.value.pairings, []);

  const pairingId = "pair-ladmin-1";
  const nonceC = new Uint8Array(randomBytes(32));
  const started1 = pairing.pairingStart({
    profileId,
    deviceId: "dev-uuid-1",
    devicePubKeyBase64Url: deviceKeys.publicKey,
    pairingId,
    clientPubKeyBase64Url: clientKeys.publicKey,
    clientLabel: "iPhone",
    platform: "ios",
    commitBase64Url: Buffer.from(
      computeSasCommit({
        deviceId: "dev-uuid-1",
        pairingId,
        clientPub: new Uint8Array(Buffer.from(clientKeys.publicKey, "base64url")),
        nonceC,
      }),
    ).toString("base64url"),
  });
  assert.equal(started1.status, "awaiting_allow");
  const evStart = await pairingStream.next();
  assert.equal(evStart.value.type, "pairing_updated");
  assert.equal(evStart.value.pairing?.status, "awaiting_allow");
  assert.equal(evStart.value.pairing?.sas_code, null);

  const allowed = await call<{ status: string; paired_client: null }>("resolve_pairing", {
    pairing_id: pairingId,
    decision: "allow",
  });
  assert.equal(allowed.status, "pending_reveal");
  assert.equal(allowed.paired_client, null);
  const evAllow = await pairingStream.next();
  assert.equal(evAllow.value.pairing?.status, "pending_reveal");
  assert.equal(evAllow.value.pairing?.sas_code, null);

  pairing.pairingReveal({ profileId, pairingId, nonceCBase64Url: Buffer.from(nonceC).toString("base64url") });
  const evReveal = await pairingStream.next();
  assert.equal(evReveal.value.pairing?.status, "awaiting_approval");
  const sas = evReveal.value.pairing?.sas_code;
  assert.match(sas ?? "", /^[0-9A-Z]{4}-[0-9A-Z]{4}$/, "LocalAdmin (device side) sees the SAS code");

  const listed = await call<{ pairings: Array<{ pairing_id: string; sas_code: string | null }> }>("list_pairings");
  assert.equal(listed.pairings[0]?.pairing_id, pairingId);
  assert.equal(listed.pairings[0]?.sas_code, sas);

  await assert.rejects(
    () => call("resolve_pairing", { pairing_id: pairingId, decision: "approve", sas_code: "0000-0000" }),
    (err: unknown) => err instanceof MeshCallError,
  );
  assert.equal(stateDb.getPairedClient(profileId, clientKeys.publicKey), null, "wrong code approves nothing");
  const resolved = await call<{ status: string; paired_client: { client_pub_key: string; client_label: string } | null }>(
    "resolve_pairing",
    { pairing_id: pairingId, decision: "approve", sas_code: sas },
  );
  assert.equal(resolved.status, "approved");
  assert.equal(resolved.paired_client?.client_pub_key, clientKeys.publicKey);
  assert.equal(resolved.paired_client?.client_label, "iPhone");
  const evApproved = await pairingStream.next();
  assert.equal(evApproved.value.pairing?.status, "approved");
  await pairingStream.cancel("done");
  await new Promise((r) => setTimeout(r, 50));

  // ── paired clients ──────────────────────────────────────────────────────────
  const listedClients = await call<{ profile_id: string | null; clients: Array<{ client_pub_key: string }> }>("list_clients");
  assert.equal(listedClients.profile_id, profileId);
  assert.deepEqual(listedClients.clients.map((c) => c.client_pub_key), [clientKeys.publicKey]);

  await assert.rejects(
    () => call("add_client", { client_pub_key: "short", client_label: "X" }),
    (err: unknown) => err instanceof MeshCallError && err.code === "invalid_argument" && reasonOf(err) === "invalid_client_pub_key",
  );
  const otherKey = Buffer.alloc(32, 9).toString("base64url");
  const added = await call<{ client_pub_key: string; client_label: string; platform: string | null }>("add_client", {
    client_pub_key: otherKey,
    client_label: "  Headless CLI  ",
    platform: "linux",
  });
  assert.equal(added.client_label, "Headless CLI");
  assert.equal(added.platform, "linux");
  assert.equal((await call<{ clients: unknown[] }>("list_clients")).clients.length, 2);

  const revoked = await call<{ revoked: boolean; client_pub_key: string }>("revoke_client", { client_pub_key: otherKey });
  assert.deepEqual(revoked, { client_pub_key: otherKey, revoked: true });
  assert.equal((await call<{ revoked: boolean }>("revoke_client", { client_pub_key: otherKey })).revoked, false);
  assert.ok(controller.calls.includes(`revokeClient:${otherKey}`));

  // ── cache / logout / shutdown ───────────────────────────────────────────────
  assert.deepEqual(await call("clear_cache"), { cleared: true });
  assert.equal(controller.cacheCleared, 1);

  const loggedOut = await call<{ logged_out: boolean; unbound: boolean }>("logout", { unbind: true });
  assert.deepEqual(loggedOut, { logged_out: true, unbound: true });
  assert.ok(controller.calls.includes("logout:true"));
  assert.equal((await call<LocalAdminStatus>("status")).logged_in, false);
  await call("logout", {});
  assert.ok(controller.calls.includes("logout:false"));

  const shut = await call<{ accepted: boolean; pid: number }>("shutdown", { reason: "test" });
  assert.deepEqual(shut, { accepted: true, pid: process.pid });
  assert.deepEqual(controller.shutdowns, [], "shutdown runs after the response, not inline");
  await new Promise((r) => setTimeout(r, 120));
  assert.deepEqual(controller.shutdowns, ["test"]);
});

test("LocalAdmin: refuses non-admin callers (local client, tunnel, MCP, control plane) and router scopes never grant it", { timeout: 30_000 }, async (t) => {
  const dataDir = makeTempDir(t);
  const stateDb = new StateDb(dataDir);
  t.after(() => stateDb.close());
  const pairing = new SasPairingManager({ stateDb, enableExpiryTimers: false });
  t.after(() => pairing.dispose());
  const host = new LocalRouterHost({ dataDir });
  await host.start();
  t.after(() => host.stop());
  const controller = new FakeController(stateDb, pairing, host, "prof-x");

  // Service-level defense in depth (custom caller classification).
  let caller: CallerIdentity = { surface: "local", kind: "local_admin", clientId: "local:m" };
  const svc = new LocalAdminService({ controller, resolveCaller: () => caller });
  await using router = await LocalRouter.start({ port: 0 });
  const serverMesh = new Mesh(router).mount(svc, { accessLog: false });
  await using _serving = await serverMesh.startServing({ accessLog: false });
  await using client = await Mesh.connect(router);
  await client.unary("aa.v3.LocalAdmin", "status", {});
  const methods: Array<[string, object]> = [
    ["status", {}],
    ["auth_status", {}],
    ["login_cancel", {}],
    ["get_access_token", {}],
    ["logout", {}],
    ["online", { mode: "normal" }],
    ["offline", {}],
    ["issue_local_token", {}],
    ["resolve_pairing", { pairing_id: "p", decision: "approve" }],
    ["list_clients", {}],
    ["clear_cache", {}],
    ["shutdown", {}],
  ];
  const denied: Array<[CallerIdentity, string]> = [
    [{ surface: "local", kind: "local_client", clientId: "local:m" }, "local_admin_only"],
    [{ surface: "remote", kind: "remote_plain_client", clientId: "principal:x" }, "local_admin_only"],
    [{ surface: "remote", kind: "remote_e2e_client", clientId: "e2e:k" }, "local_admin_only"],
    [{ surface: "remote", kind: "mcp", clientId: "principal:mcp:x" }, "mcp_forbidden"],
    [{ surface: "remote", kind: "control_plane", clientId: "principal:cp" }, "mcp_forbidden"],
  ];
  const before = controller.calls.length;
  for (const [who, reason] of denied) {
    caller = who;
    for (const [method, request] of methods) {
      await assert.rejects(
        () => client.unary("aa.v3.LocalAdmin", method, request),
        (err: unknown) => err instanceof MeshCallError && err.code === "permission_denied" && reasonOf(err) === reason,
        `${who.kind} must not call ${method}`,
      );
    }
    // streams too
    await assert.rejects(async () => {
      for await (const _ of client.serverStream("aa.v3.LocalAdmin", "watch_status", {})) break;
    }, (err: unknown) => err instanceof MeshCallError && err.code === "permission_denied");
  }
  assert.equal(controller.calls.length, before, "denied callers never reach the controller");
  assert.deepEqual(controller.shutdowns, []);
  assert.equal(controller.cacheCleared, 0);
});
