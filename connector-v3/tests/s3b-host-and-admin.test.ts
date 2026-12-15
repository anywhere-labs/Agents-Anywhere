import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { AcpAgentAdapter, AcpJsonRpcConnection } from "@anywhere-labs/aap-adapter-acp";
import {
  LocalRouter,
  Mesh,
  MeshCallError,
  PermissionDeniedError,
  Router,
  UnauthenticatedError,
  generateE2EKey,
} from "meshcall";

import { computeSasCommit } from "../src/common/crockford.js";
import { connectMeshCall } from "../src/contracts/timeline-types.js";
import { ConnectorHost, probeLocalAdminOverMesh } from "../src/host/connector-host.js";
import type { ProbeBinary } from "../src/runtime/agents/agent-catalog.js";
import type { AgentHandlerFactory } from "../src/runtime/agents/agent-process.js";
import { ConnectorLockError } from "../src/storage/lock.js";

const LOCAL_ADMIN = "aa.v3.LocalAdmin";
const DEVICE_ADMIN = "aa.v3.DeviceAdmin";
const SERVER = "https://aa.example.test";
const AGENT_REPLY = "HOST-AGENT-REPLY";

function makeTempDir(t: test.TestContext, prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function enableStrictMode(t: test.TestContext): void {
  const prev = process.env.MESHCALL_STRICT;
  process.env.MESHCALL_STRICT = "1";
  t.after(() => {
    if (prev === undefined) delete process.env.MESHCALL_STRICT;
    else process.env.MESHCALL_STRICT = prev;
  });
}

async function waitFor<T>(fn: () => T | Promise<T>, what: string, timeoutMs = 5000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value as NonNullable<T>;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** A minimal ACP v2 agent over in-memory streams (real `AcpAgentAdapter` on the other end). */
const mockAgentFactory: AgentHandlerFactory = async ({ spec, title, defaultCwd }) => {
  const clientToAgent = new PassThrough();
  const agentToClient = new PassThrough();
  const adapterConn = new AcpJsonRpcConnection(agentToClient, clientToAgent);
  const agentConn = new AcpJsonRpcConnection(clientToAgent, agentToClient);
  let n = 0;
  agentConn.onRequest(async (method, raw) => {
    const params = (raw ?? {}) as Record<string, unknown>;
    switch (method) {
      case "initialize":
        return {
          protocolVersion: 2,
          info: { name: "mock", title: "Mock", version: "1.0.0" },
          capabilities: { session: { prompt: {}, delete: {}, title: {} } },
          authMethods: [],
        };
      case "session/list":
        return { sessions: [] };
      case "session/new":
        return { sessionId: `mock_${++n}`, configOptions: [] };
      case "session/prompt": {
        const sid = String(params.sessionId);
        setImmediate(() => {
          agentConn.notify("session/update", {
            sessionId: sid,
            update: { sessionUpdate: "agent_message_chunk", messageId: `a_${n}`, content: { type: "text", text: AGENT_REPLY } },
          });
          agentConn.notify("session/update", { sessionId: sid, update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" } });
        });
        return { messageId: `u_${n}` };
      }
      default:
        return {};
    }
  });
  const adapter = await AcpAgentAdapter.connect(adapterConn, {
    agentId: spec.agentId,
    agentTitle: title,
    defaultCwd,
    preferredVersion: "auto",
    strictHardGate: true,
  });
  return {
    handler: adapter,
    protocolVersion: adapter.negotiatedProtocolVersion,
    close: async () => {
      await adapter.close();
      clientToAgent.end();
    },
    onExit: (cb) => adapterConn.onClose(() => cb("mock agent exited")),
  };
};

const probe: ProbeBinary = async (programs) => {
  const hit = programs.includes("claude");
  return { path: hit ? "/usr/local/bin/claude" : undefined, version: hit ? "1.0.0" : null };
};

function modeBits(file: string): number {
  return statSync(file).mode & 0o777;
}

// ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────

test("ConnectorHost offline-first boot: ready payload, 0600 files, single instance, LocalAdmin vs local tunnel / token boundary, clean stop", { timeout: 60_000 }, async (t) => {
  enableStrictMode(t);
  const dataDir = makeTempDir(t, "aa-s3b-host-");
  const host = new ConnectorHost({
    dataDir,
    mode: "rpc",
    ccSwitchDir: path.join(dataDir, ".cc-switch"),
    agentHandlerFactory: mockAgentFactory,
    hubOptions: { probeBinary: probe, tickIntervalMs: 0 },
    skipLock: false,
  });
  const ready = await host.start();
  let stopped = false;
  t.after(async () => {
    if (!stopped) await host.stop();
  });

  assert.equal(ready.event, "ready");
  assert.equal(ready.v, 1);
  assert.equal(ready.logged_in, false);
  assert.equal(ready.online, false);
  assert.equal(ready.mode, null);
  assert.equal(ready.data_dir, dataDir);
  assert.match(ready.local_tunnel.credential, /^mtun_/);
  assert.equal(ready.local_tunnel.device_id, host.stateDb.getMachineId());
  assert.equal(modeBits(path.join(dataDir, "connector.lock")), 0o600);
  assert.equal(modeBits(path.join(dataDir, "local-admin.json")), 0o600);
  assert.equal(modeBits(path.join(dataDir, "local-router-auth.json")), 0o600);

  // A second Connector on the same data dir is refused (exit code 4, already_running).
  const second = new ConnectorHost({ dataDir, mode: "cli", agentHandlerFactory: mockAgentFactory });
  await assert.rejects(
    () => second.start(),
    (err: unknown) => err instanceof ConnectorLockError && err.code === "already_running" && err.exitCode === 4,
  );
  assert.ok(existsSync(path.join(dataDir, "connector.lock")), "the first instance keeps its lock");

  // The discovery probe works with the admin token.
  const discovery = JSON.parse(await (await import("node:fs/promises")).readFile(path.join(dataDir, "local-admin.json"), "utf8"));
  const probed = await probeLocalAdminOverMesh(discovery, 2000);
  assert.equal(probed?.pid, process.pid);

  // LocalAdmin with the admin token.
  await using admin = await Mesh.connect(new Router(ready.router_url), { token: ready.admin_token, retry: false });
  const status = await admin.unary<Record<string, never>, { logged_in: boolean; instance_nonce: string; host_mode: string; needs_enrollment_choice: boolean }>(LOCAL_ADMIN, "status", {});
  assert.equal(status.logged_in, false);
  assert.equal(status.host_mode, "rpc");
  assert.equal(status.needs_enrollment_choice, false);
  assert.equal(status.instance_nonce, host.instanceNonce);

  const tunnel = await admin.unary<{ scopes: string[]; principal: string }, { credential: string; device_id: string }>(LOCAL_ADMIN, "open_local_tunnel", {
    scopes: ["aa.v3.Device", "aap.v1.Sessions"],
    principal: "cli",
  } as never);
  assert.match(tunnel.credential, /^mtun_/);
  const issued = await admin.unary<{ scopes: string[] }, { token: string; principal: string }>(LOCAL_ADMIN, "issue_local_token", {
    scopes: ["aa.v3.Device", "aa.v3.Agents", "aap.v1.Agents", "aap.v1.Sessions", "aa.v3.Logs", "aa.v3.Terminals"],
  } as never);
  assert.equal(issued.principal, "local_client");

  // Local tunnel: business services without pairing, never LocalAdmin.
  {
    await using viaTunnel = await Mesh.connect(new Router(ready.router_url), { tunnel: ready.local_tunnel.credential, retry: false });
    const info = await viaTunnel.unary<Record<string, never>, { device_id: string; mode: string | null }>("aa.v3.Device", "info", {}, { instance: ready.local_tunnel.device_id });
    assert.equal(info.mode, null);
    await assert.rejects(() => viaTunnel.unary(LOCAL_ADMIN, "status", {}, { instance: ready.local_tunnel.device_id }), (err: unknown) => err instanceof PermissionDeniedError);
  }

  // Local client token: business services yes (Agents / Logs / Terminals list), LocalAdmin never.
  {
    await using viaToken = await Mesh.connect(new Router(ready.router_url), { token: issued.token, retry: false });
    const instance = ready.local_tunnel.device_id;
    const agents = await connectMeshCall(viaToken, { instance }).getAgents();
    assert.ok(Array.isArray(agents.agents));
    const logs = await viaToken.unary<Record<string, unknown>, { entries: unknown[] }>("aa.v3.Logs", "list", {}, { instance });
    assert.ok(logs.entries.length >= 1);
    const aaAgents = await viaToken.unary<Record<string, never>, { agents: Array<{ agent_id: string }> }>("aa.v3.Agents", "list", {}, { instance });
    assert.ok(aaAgents.agents.some((a) => a.agent_id === "claude"));
    await assert.rejects(() => viaToken.unary(LOCAL_ADMIN, "status", {}), (err: unknown) => err instanceof PermissionDeniedError || err instanceof MeshCallError);
    // DeviceAdmin is not mounted on LocalMesh at all.
    await assert.rejects(() => viaToken.unary(DEVICE_ADMIN, "ping", {}, { instance }));
  }

  // Shutdown via LocalAdmin (graceful, removes lock / discovery / auth file).
  stopped = true;
  const shut = await admin.unary<{ reason: string }, { accepted: boolean }>(LOCAL_ADMIN, "shutdown", { reason: "test" });
  assert.equal(shut.accepted, true);
  await waitFor(() => !existsSync(path.join(dataDir, "connector.lock")), "connector.lock removal");
  assert.ok(!existsSync(path.join(dataDir, "local-admin.json")));
  assert.ok(!existsSync(path.join(dataDir, "local-router-auth.json")));
});

// ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────

test("ConnectorHost login → explicit enrollment → remote encrypted E2E (SAS pairing, AAP, revoke) → mode switch → logout / unbind", { timeout: 120_000 }, async (t) => {
  enableStrictMode(t);
  const dataDir = makeTempDir(t, "aa-s3b-host2-");
  const workDir = makeTempDir(t, "aa-s3b-work-");
  await using cloudRouter = await LocalRouter.start({ port: 0 });

  // Mock control plane (HTTP only; the Router is a real one).
  const requests: Array<{ method: string; path: string; body: Record<string, unknown> | undefined }> = [];
  let polls = 0;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    const method = init?.method ?? "GET";
    requests.push({ method, path: url.pathname, body });
    const json = (status: number, payload?: unknown) =>
      new Response(payload === undefined ? null : JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
    const route = `${method} ${url.pathname}`;
    if (route === "POST /auth/device/start") {
      return json(200, { device_code: "dc-1", user_code: "K7M2-9P4X", verification_uri: `${SERVER}/claim`, expires_in: 600, interval: 1 });
    }
    if (route === "POST /auth/device/poll") {
      polls += 1;
      if (polls % 2 === 1) return json(202, { status: "pending" });
      return json(200, { access_token: `at-${polls}`, refresh_token: "rt-aaaaaaaaaaaaaaaa", expires_in: 3600, access_level: "full", user: { id: "user-1", email: "u@example.test" } });
    }
    if (route === "POST /auth/logout") return json(200, { ok: true });
    if (route === "POST /devices/register") {
      return json(200, { device: { id: body?.device_id, name: body?.name, platform: body?.platform, connector_version: "x", mode_hint: body?.mode_hint }, device_secret: "device-secret-1" });
    }
    if (route === "POST /devices/router-token") {
      return json(200, {
        device_id: body?.device_id,
        principal: "device",
        tokens: [{ router_id: "r1", router_url: cloudRouter.url, token: "mt_unused", token_id: "tok-1", expires_at: new Date(Date.now() + 3600_000).toISOString() }],
      });
    }
    if (method === "PATCH" && url.pathname.startsWith("/devices/")) return json(200, { device: { id: url.pathname.split("/").pop() } });
    if (method === "DELETE" && url.pathname.startsWith("/devices/")) return json(204);
    return json(404, { detail: "no route" });
  }) as typeof fetch;

  const host = new ConnectorHost({
    dataDir,
    mode: "rpc",
    ccSwitchDir: path.join(dataDir, ".cc-switch"),
    agentHandlerFactory: mockAgentFactory,
    hubOptions: { probeBinary: probe, tickIntervalMs: 0, turnEndRefreshDelayMs: 3_600_000 },
    fetchImpl,
    defaultServerUrl: SERVER,
    enablePresence: false,
    buildRemoteMesh: () => new Mesh(cloudRouter),
  });
  const ready = await host.start();
  await using _hostStop = { [Symbol.asyncDispose]: () => host.stop() };
  await using admin = await Mesh.connect(new Router(ready.router_url), { token: ready.admin_token, retry: false });
  const la = <T>(method: string, params: Record<string, unknown> = {}) => admin.unary<Record<string, unknown>, T>(LOCAL_ADMIN, method, params);

  // 1. Two-phase login: nothing goes online, enrollment choice is pending.
  const started = await la<{ user_code: string }>("login_start", { server_url: SERVER, access_level: "full" });
  assert.equal(started.user_code, "K7M2-9P4X");
  const pending = await la<{ status: string }>("login_poll");
  assert.equal(pending.status, "pending");
  const approved = await la<{ status: string; auth: { logged_in: boolean } | null }>("login_poll");
  assert.equal(approved.status, "approved");
  assert.equal(approved.auth?.logged_in, true);
  let status = await la<{ logged_in: boolean; online: boolean; needs_enrollment_choice: boolean; mode: string | null; allow_mcp: boolean; device_id: string | null }>("status");
  assert.equal(status.logged_in, true);
  assert.equal(status.online, false);
  assert.equal(status.needs_enrollment_choice, true);
  assert.equal(host.remoteConnected, false);
  assert.ok(!requests.some((r) => r.path === "/devices/register"), "nothing registered before the user chooses");

  // 2. First enrollment has no default mode.
  await assert.rejects(
    () => la("online"),
    (err: unknown) => err instanceof MeshCallError && err.code === "invalid_argument" && err.reason === "mode_required",
  );

  // 3. Explicit encrypted enrollment registers a fresh device id and goes online.
  const machineId = host.stateDb.getMachineId();
  await la("online", { mode: "encrypted" });
  status = await la("status");
  assert.equal(status.online, true);
  assert.equal(status.mode, "encrypted");
  assert.equal(status.allow_mcp, false, "encrypted enrollment keeps allow_mcp disabled");
  assert.ok(status.device_id && status.device_id !== machineId, "device id is per profile, never the machine id");
  const register = requests.find((r) => r.path === "/devices/register");
  assert.equal(register?.body?.mode_hint, "encrypted");
  assert.equal(register?.body?.device_id, status.device_id);
  assert.equal(JSON.stringify(requests).includes(machineId), false, "machine_id is never reported to the server");
  const deviceId = status.device_id as string;
  const profile = host.stateDb.getProfile(host.stateDb.getActiveProfileId() as string)!;
  const devicePub = profile.binding!.e2ePublicKey;

  // LocalMesh follows the device id (local tunnel instance = device id).
  const tunnel = await la<{ device_id: string; credential: string }>("open_local_tunnel", { scopes: ["aa.v3.Device"] });
  assert.equal(tunnel.device_id, deviceId);

  // 3b. High-trust encrypted devices may opt in to loopback Local MCP (`127.0.0.1`) while Cloud MCP remains strictly blocked.
  await assert.rejects(
    () => la("set_mcp_policy", { allow_cloud_mcp: true }),
    (err: unknown) =>
      err instanceof MeshCallError &&
      err.code === "failed_precondition" &&
      err.reason === "cloud_mcp_forbidden_in_encrypted_mode",
  );
  const encLocalMcpOn = await la<{
    allow_mcp: boolean;
    allow_local_mcp: boolean;
    allow_cloud_mcp: boolean;
    mcp_url: string | null;
  }>("set_mcp_policy", { allow_local_mcp: true });
  assert.equal(encLocalMcpOn.allow_mcp, true);
  assert.equal(encLocalMcpOn.allow_local_mcp, true);
  assert.equal(encLocalMcpOn.allow_cloud_mcp, false);
  assert.ok(encLocalMcpOn.mcp_url?.startsWith("http://127.0.0.1:"), "loopback local MCP starts in encrypted mode");
  const encLocalCfg = await la<{ allow_mcp: boolean; mode: string | null; url: string | null; token: string | null }>("get_local_mcp");
  assert.equal(encLocalCfg.allow_mcp, true);
  assert.equal(encLocalCfg.mode, "encrypted");
  assert.ok(encLocalCfg.url && encLocalCfg.token);
  const encMcpResp = await fetch(encLocalCfg.url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${encLocalCfg.token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  assert.equal(encMcpResp.status, 200);
  const encMcpBody = (await encMcpResp.json()) as { result?: { tools?: unknown[] } };
  assert.ok(Array.isArray(encMcpBody.result?.tools) && encMcpBody.result.tools.length > 0);

  // 4. Control plane: ping works (and does not wake agents), business services & Cloud MCP are STILL refused
  //    without a sealed paired tunnel even when local loopback `allow_mcp` is true!
  await using control = await Mesh.connect(cloudRouter);
  const ping = await control.unary<Record<string, never>, { ok: boolean; device_id: string; mode: string }>(DEVICE_ADMIN, "ping", {}, { instance: deviceId });
  assert.equal(ping.device_id, deviceId);
  assert.equal(ping.mode, "encrypted");
  await assert.rejects(
    () => control.unary("aap.v1.Sessions", "get_sessions", {}, { instance: deviceId }),
    (err: unknown) => err instanceof PermissionDeniedError,
  );
  await assert.rejects(
    () => control.unary("aap.v1.Sessions", "get_sessions", {}, { instance: deviceId, metadata: { "aa-caller": "mcp" } }),
    (err: unknown) => err instanceof PermissionDeniedError,
  );
  await assert.rejects(
    () => control.tunnels.open({ instance: deviceId, scopes: ["aap.v1.Sessions"], principal: "plain-attacker" }),
    (err: unknown) => err instanceof PermissionDeniedError,
  );
  // Turn local MCP back off cleanly before continuing the rest of the lifecycle test.
  const encLocalMcpOff = await la<{ allow_mcp: boolean; mcp_url: string | null }>("set_mcp", { allow: false });
  assert.equal(encLocalMcpOff.allow_mcp, false);
  assert.equal(encLocalMcpOff.mcp_url, null);

  // 5. SAS Commit-Reveal pairing relayed through DeviceAdmin; approval only via LocalAdmin.
  const clientKeys = await generateE2EKey();
  const pairingId = `pair-${randomBytes(6).toString("hex")}`;
  const nonceC = new Uint8Array(randomBytes(32));
  const commit = Buffer.from(
    computeSasCommit({ deviceId, pairingId, clientPub: new Uint8Array(Buffer.from(clientKeys.publicKey, "base64url")), nonceC }),
  ).toString("base64url");
  const pstart = await control.unary<Record<string, unknown>, { device_id: string; status: string }>(
    DEVICE_ADMIN,
    "pairing_start",
    { pairing_id: pairingId, c_pub: clientKeys.publicKey, client_label: "Test Phone", commit, platform: "ios" },
    { instance: deviceId },
  );
  assert.equal(pstart.status, "awaiting_allow");
  await la("resolve_pairing", { pairing_id: pairingId, decision: "allow" });
  const pstatus = await control.unary<Record<string, unknown>, { status: string; d_pub: string | null; nonce_d: string | null }>(
    DEVICE_ADMIN,
    "pairing_status",
    { pairing_id: pairingId },
    { instance: deviceId },
  );
  assert.equal(pstatus.status, "pending_reveal");
  assert.equal(pstatus.d_pub, devicePub);
  assert.ok(pstatus.nonce_d);
  const preveal = await control.unary<Record<string, unknown>, Record<string, unknown>>(
    DEVICE_ADMIN,
    "pairing_reveal",
    { pairing_id: pairingId, nonce_c: Buffer.from(nonceC).toString("base64url") },
    { instance: deviceId },
  );
  assert.equal("sas_code" in preveal, false, "the relay never sees the SAS code");
  const pairings = await la<{ pairings: Array<{ pairing_id: string; status: string; sas_code: string | null }> }>("list_pairings");
  const mine = pairings.pairings.find((p) => p.pairing_id === pairingId);
  assert.equal(mine?.status, "awaiting_approval");
  assert.match(mine?.sas_code ?? "", /^[0-9A-Z]{4}-[0-9A-Z]{4}$/);
  await la("resolve_pairing", { pairing_id: pairingId, decision: "approve" });
  const clients = await la<{ clients: Array<{ client_pub_key: string; client_label: string }> }>("list_clients");
  assert.deepEqual(clients.clients.map((c) => c.client_pub_key), [clientKeys.publicKey]);

  // 6. Paired client over the sealed Noise_IK tunnel: full AAP round trip with caller attribution.
  await host.hub.enableAgent("claude");
  const opened = await control.tunnels.open({
    instance: deviceId,
    scopes: ["aap.v1.Agents", "aap.v1.Sessions", "aa.v3.Device"],
    principal: "user-1",
    e2eKey: devicePub,
  });
  await using clientMesh = await Mesh.connect(cloudRouter, {
    tunnel: opened.credential,
    e2eKey: devicePub,
    e2eIdentity: { privateKey: clientKeys.privateKey, instanceId: deviceId },
    retry: false,
  });
  const aap = connectMeshCall(clientMesh, { instance: deviceId });
  const created = await aap.createSession({ agent: "claude", cwd: workDir, title: "E2E" });
  assert.ok(created.session.id.startsWith("claude:"));
  const sendRes = await aap.send({ session_id: created.session.id, client_msg_id: "cmsg-1", parts: [{ type: "text", text: "hello host" }] });
  assert.equal(sendRes.outcome, "started");
  const snapshot = await waitFor(async () => {
    const snap = await aap.getSnapshot({ session_id: created.session.id });
    const done = snap.turns[0]?.status === "completed";
    return done ? snap : null;
  }, "completed turn");
  const userItem = snapshot.turns[0]!.items.find((i) => i.type === "user");
  assert.equal(userItem?.ext?.["aa/author_device_id"], `e2e:${clientKeys.publicKey}`);
  assert.equal(userItem?.ext?.["aa/author_label"], "Test Phone");
  const info = await clientMesh.unary<Record<string, never>, { device_id: string }>("aa.v3.Device", "info", {}, { instance: deviceId });
  assert.equal(info.device_id, deviceId);

  // Unpaired client keys are rejected at the handshake.
  const strangerKeys = await generateE2EKey();
  await assert.rejects(async () => {
    const stranger = await Mesh.connect(cloudRouter, {
      tunnel: opened.credential,
      e2eKey: devicePub,
      e2eIdentity: { privateKey: strangerKeys.privateKey, instanceId: deviceId },
      retry: false,
    });
    try {
      await stranger.unary("aa.v3.Device", "info", {}, { instance: deviceId });
    } finally {
      await stranger.close().catch(() => undefined);
    }
  }, (err: unknown) => err instanceof UnauthenticatedError);

  // 7. Revoking the client cuts its live access immediately.
  await la("revoke_client", { client_pub_key: clientKeys.publicKey });
  await assert.rejects(
    () => clientMesh.unary("aa.v3.Device", "info", {}, { instance: deviceId }),
    (err: unknown) => err instanceof UnauthenticatedError,
  );
  const afterRevoke = await la<{ clients: unknown[] }>("list_clients");
  assert.equal(afterRevoke.clients.length, 0);

  // 8. Mode switch to normal (plain tunnels accepted), MCP defaults to true and remains toggleable.
  await la("switch_mode", { mode: "normal" });
  status = await la("status");
  assert.equal(status.mode, "normal");
  assert.equal(status.allow_mcp, true, "switching encrypted -> normal defaults allow_mcp to true");
  assert.equal(status.online, true);
  assert.ok(requests.some((r) => r.method === "PATCH" && r.body?.mode_hint === "normal"));
  const plain = await control.tunnels.open({ instance: deviceId, scopes: ["aa.v3.Device"], principal: "web-user" });
  await using plainClient = await Mesh.connect(cloudRouter, { tunnel: plain.credential, retry: false });
  const plainInfo = await plainClient.unary<
    Record<string, never>,
    { device_id: string; mode: string; allow_mcp: boolean; allow_local_mcp: boolean; allow_cloud_mcp: boolean }
  >("aa.v3.Device", "info", {}, { instance: deviceId });
  assert.equal(plainInfo.mode, "normal");
  assert.equal(plainInfo.allow_mcp, true);
  assert.equal(plainInfo.allow_local_mcp, true);
  assert.equal(plainInfo.allow_cloud_mcp, true);

  // Independent split policy in normal mode: Local OFF + Cloud ON keeps RemoteMesh Cloud MCP allowed while shutting down loopback HTTP.
  const localOffCloudOn = await la<{
    allow_mcp: boolean;
    allow_local_mcp: boolean;
    allow_cloud_mcp: boolean;
    mcp_url: string | null;
  }>("set_mcp_policy", { allow_local_mcp: false });
  assert.equal(localOffCloudOn.allow_local_mcp, false);
  assert.equal(localOffCloudOn.allow_cloud_mcp, true);
  assert.equal(localOffCloudOn.allow_mcp, true);
  assert.equal(localOffCloudOn.mcp_url, null);
  const cloudMcpAllowed = await control.unary<Record<string, never>, { device_id: string }>(
    "aa.v3.Device",
    "info",
    {},
    { instance: deviceId, metadata: { "aa-caller": "mcp" } },
  );
  assert.equal(cloudMcpAllowed.device_id, deviceId);

  // Local ON + Cloud OFF restarts loopback HTTP while rejecting RemoteMesh Cloud MCP with mcp_disabled.
  const localOnCloudOff = await la<{
    allow_mcp: boolean;
    allow_local_mcp: boolean;
    allow_cloud_mcp: boolean;
    mcp_url: string | null;
  }>("set_mcp_policy", { allow_local_mcp: true, allow_cloud_mcp: false });
  assert.equal(localOnCloudOff.allow_local_mcp, true);
  assert.equal(localOnCloudOff.allow_cloud_mcp, false);
  assert.equal(localOnCloudOff.allow_mcp, true);
  assert.ok(localOnCloudOff.mcp_url?.startsWith("http://127.0.0.1:"));
  await assert.rejects(
    () =>
      control.unary("aa.v3.Device", "info", {}, { instance: deviceId, metadata: { "aa-caller": "mcp" } }),
    (err: unknown) => err instanceof PermissionDeniedError && err.reason === "mcp_disabled",
  );

  const mcpOff = await la<{ allow_mcp: boolean; allow_local_mcp: boolean; allow_cloud_mcp: boolean }>("set_mcp", {
    allow: false,
  });
  assert.equal(mcpOff.allow_mcp, false);
  assert.equal(mcpOff.allow_local_mcp, false);
  assert.equal(mcpOff.allow_cloud_mcp, false);
  const mcp = await la<{ allow_mcp: boolean; allow_local_mcp: boolean; allow_cloud_mcp: boolean }>("set_mcp", {
    allow: true,
  });
  assert.equal(mcp.allow_mcp, true);
  assert.equal(mcp.allow_local_mcp, true);
  assert.equal(mcp.allow_cloud_mcp, true);

  // 9. Normal logout keeps binding + device id; re-login re-uses them without a new choice.
  const logout = await la<{ logged_out: boolean; unbound: boolean }>("logout");
  assert.deepEqual(logout, { logged_out: true, unbound: false });
  status = await la("status");
  assert.equal(status.logged_in, false);
  assert.equal(status.online, false);
  assert.equal(status.device_id, null);
  assert.ok(host.stateDb.getProfile(profile.profileId)?.binding, "binding kept after normal logout");

  await la("login_start", { server_url: SERVER, access_level: "full" });
  await waitFor(async () => (await la<{ status: string }>("login_poll")).status === "approved", "second login");
  status = await la("status");
  assert.equal(status.needs_enrollment_choice, false);
  assert.equal(status.device_id, deviceId);
  await la("online");
  assert.equal((await la<{ online: boolean }>("status")).online, true);

  // 10. Logout + unbind deletes the profile (and its paired clients).
  const unbind = await la<{ logged_out: boolean; unbound: boolean }>("logout", { unbind: true });
  assert.deepEqual(unbind, { logged_out: true, unbound: true });
  assert.equal(host.stateDb.getProfile(profile.profileId), null);
  assert.ok(requests.some((r) => r.method === "DELETE" && r.path === `/devices/${deviceId}`));
  status = await la("status");
  assert.equal(status.device_id, null);
  const afterTunnel = await la<{ device_id: string }>("open_local_tunnel", { scopes: ["aa.v3.Device"] });
  assert.equal(afterTunnel.device_id, machineId, "local instance falls back to the machine id");
});

test("ConnectorHost goOnline, switchMode, goOffline, logout, and stop complete promptly with active watch streams", { timeout: 15_000 }, async (t) => {
  enableStrictMode(t);
  const dataDir = makeTempDir(t, "aa-v3-fast-enroll-");
  await using cloudRouter = await LocalRouter.start({ port: 0, host: "127.0.0.1" });
  const probe: ProbeBinary = async () => ({ path: undefined, version: null });

  const json = (status: number, body?: unknown) =>
    new Response(body === undefined ? null : JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });

  let registeredDeviceId = "";
  const fetchImpl = (async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    if (method === "POST" && url.pathname === "/auth/device/start") {
      return json(200, {
        device_code: "devcode-fast-enroll",
        user_code: "FAST-1234",
        verification_uri: `${SERVER}/claim`,
        verification_uri_complete: `${SERVER}/claim?code=FAST-1234`,
        access_level: "full",
        expires_at: new Date(Date.now() + 300_000).toISOString(),
        expires_in: 300,
        interval: 1,
      });
    }
    if (method === "POST" && url.pathname === "/auth/device/poll") {
      return json(200, {
        access_token: "at-fast",
        refresh_token: "rt-fast",
        token_type: "bearer",
        expires_in: 3600,
        access_level: "full",
        user: { id: "user-fast", email: "fast@example.test", display_name: "Fast" },
      });
    }
    if (method === "POST" && url.pathname === "/devices/register") {
      registeredDeviceId = String(body?.device_id ?? "dev-fast");
      return json(200, { device: { id: registeredDeviceId }, device_secret: "secret-fast" });
    }
    if (method === "POST" && url.pathname === "/devices/router-token") {
      return json(200, {
        device_id: registeredDeviceId,
        principal: `device:${registeredDeviceId}`,
        tokens: [{ router_id: "r1", router_url: cloudRouter.url, token: "t1", token_id: "tid-1", expires_at: new Date(Date.now() + 3600_000).toISOString() }],
      });
    }
    if (method === "PATCH" && url.pathname.startsWith("/devices/")) return json(200, { device: { id: registeredDeviceId } });
    if (method === "DELETE" && url.pathname.startsWith("/devices/")) return json(204);
    return json(404, { detail: "no route" });
  }) as typeof fetch;

  const host = new ConnectorHost({
    dataDir,
    mode: "rpc",
    ccSwitchDir: path.join(dataDir, ".cc-switch"),
    hubOptions: { probeBinary: probe, tickIntervalMs: 0, turnEndRefreshDelayMs: 3_600_000 },
    fetchImpl,
    defaultServerUrl: SERVER,
    enablePresence: false,
    buildRemoteMesh: () => new Mesh(cloudRouter),
  });
  const ready = await host.start();
  let stopped = false;
  t.after(async () => {
    if (!stopped) await host.stop().catch(() => undefined);
  });

  await using admin = await Mesh.connect(new Router(ready.router_url), { token: ready.admin_token, retry: false });
  const la = <T>(method: string, params: Record<string, unknown> = {}) =>
    admin.unary<Record<string, unknown>, T>(LOCAL_ADMIN, method, params);

  // Hold an active LocalAdmin watch_status stream (just like Desktop ConnectorSupervisor does).
  const statusAc = new AbortController();
  t.after(() => statusAc.abort());
  const statusStream = admin.serverStream<Record<string, never>, { running: boolean }>(
    LOCAL_ADMIN,
    "watch_status",
    {},
    { signal: statusAc.signal },
  );
  const firstStatus = await statusStream[Symbol.asyncIterator]().next();
  assert.equal(firstStatus.done, false);

  // Hold an active LocalBusiness watch_sessions stream on the pre-enrollment machineId tunnel
  // (just like Desktop Renderer does before the user clicks "Enable remote access").
  const preTunnel = await la<{ router_url: string; credential: string; device_id: string }>("open_local_tunnel", {
    scopes: ["aap.v1.Sessions", "aap.v1.Agents", "aa.v3.Device"],
  });
  await using localClient = await Mesh.connect(new Router(preTunnel.router_url), {
    tunnel: preTunnel.credential,
    retry: false,
  });
  const localWatchAc = new AbortController();
  t.after(() => localWatchAc.abort());
  const localWatch = localClient.serverStream<Record<string, never>, unknown>(
    "aap.v1.Sessions",
    "watch_sessions",
    {},
    { instance: preTunnel.device_id, signal: localWatchAc.signal },
  );
  const localFirst = await localWatch[Symbol.asyncIterator]().next();
  assert.equal(localFirst.done, false);

  // Log in, then enroll online: must switch machineId -> deviceId without waiting for 30s drain!
  await la("login_start", { server_url: SERVER, access_level: "full" });
  const polled = await la<{ status: string }>("login_poll");
  assert.equal(polled.status, "approved");

  const tOnline = performance.now();
  await la("online", { mode: "normal" });
  const onlineMs = performance.now() - tOnline;
  assert.ok(onlineMs < 3_000, `goOnline took ${Math.round(onlineMs)}ms (expected < 3000ms without 30s drain stall)`);

  // Hold an active RemoteMesh watch_sessions stream, then switch_mode -> encrypted and go offline.
  await using control = await Mesh.connect(cloudRouter);
  const remoteTun = await control.tunnels.open({
    instance: registeredDeviceId,
    scopes: ["aap.v1.Sessions"],
    principal: "web-user",
  });
  await using remoteClient = await Mesh.connect(cloudRouter, { tunnel: remoteTun.credential, retry: false });
  const remoteWatchAc = new AbortController();
  t.after(() => remoteWatchAc.abort());
  const remoteWatch = remoteClient.serverStream<Record<string, never>, unknown>(
    "aap.v1.Sessions",
    "watch_sessions",
    {},
    { instance: registeredDeviceId, signal: remoteWatchAc.signal },
  );
  const remoteFirst = await remoteWatch[Symbol.asyncIterator]().next();
  assert.equal(remoteFirst.done, false);

  const tSwitch = performance.now();
  await la("switch_mode", { mode: "encrypted" });
  const switchMs = performance.now() - tSwitch;
  assert.ok(switchMs < 3_000, `switchMode took ${Math.round(switchMs)}ms (expected < 3000ms)`);

  const tOffline = performance.now();
  await la("offline");
  const offlineMs = performance.now() - tOffline;
  assert.ok(offlineMs < 3_000, `goOffline took ${Math.round(offlineMs)}ms (expected < 3000ms)`);

  const tLogout = performance.now();
  await la("logout", { unbind: true });
  const logoutMs = performance.now() - tLogout;
  assert.ok(logoutMs < 3_000, `logout took ${Math.round(logoutMs)}ms (expected < 3000ms)`);

  const tStop = performance.now();
  stopped = true;
  await host.stop();
  const stopMs = performance.now() - tStop;
  assert.ok(stopMs < 3_000, `host.stop took ${Math.round(stopMs)}ms (expected < 3000ms even with watch_status open)`);
});

test("ConnectorHost recovers from revoked/deleted server device binding on auto-connect and goOnline", { timeout: 20_000 }, async (t) => {
  enableStrictMode(t);
  const dataDir = makeTempDir(t, "aa-revoked-recovery-");
  await using cloudRouter = await LocalRouter.start({ port: 0, host: "127.0.0.1" });
  const probe: ProbeBinary = async () => ({ path: undefined, version: null });

  const SERVER = "https://revoked-recovery.test";
  const activeDeviceIds = new Set<string>();
  const requestOrder: string[] = [];
  let registerCalls = 0;
  let forceRouterToken503 = false;

  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" && init.body ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    const json = (status: number, payload?: unknown) =>
      new Response(payload === undefined ? null : JSON.stringify(payload), {
        status,
        headers: { "content-type": "application/json" },
      });

    if (method === "POST" && url.pathname === "/auth/device/start") {
      return json(200, {
        device_code: "dc-revoked",
        user_code: "ABCD-EFGH",
        verification_uri: `${SERVER}/claim`,
        access_level: "full",
        expires_in: 600,
        interval: 1,
      });
    }
    if (method === "POST" && url.pathname === "/auth/device/poll") {
      return json(200, {
        access_token: "at-revoked",
        refresh_token: "rt-revoked",
        access_level: "full",
        expires_in: 3600,
        user: { id: "u-revoked", email: "revoked@example.test", name: "Revoked" },
      });
    }
    if (method === "POST" && url.pathname === "/auth/logout") {
      requestOrder.push("auth/logout");
      return json(204);
    }
    if (method === "DELETE" && url.pathname.startsWith("/devices/")) {
      requestOrder.push("devices/delete");
      const id = url.pathname.slice("/devices/".length);
      activeDeviceIds.delete(id);
      return json(204);
    }
    if (method === "POST" && url.pathname === "/devices/register") {
      registerCalls += 1;
      const id = String(body.device_id);
      activeDeviceIds.add(id);
      return json(201, {
        device: { id, name: body.name ?? "mac", platform: "macos", mode_hint: body.mode_hint ?? "encrypted" },
        device_secret: `sec-${registerCalls}`,
      });
    }
    if (method === "PATCH" && url.pathname.startsWith("/devices/")) {
      const id = url.pathname.slice("/devices/".length);
      if (!activeDeviceIds.has(id)) {
        return json(404, { detail: `device ${id} not found` });
      }
      return json(200, { device: { id } });
    }
    if (method === "POST" && url.pathname === "/devices/router-token") {
      if (forceRouterToken503) {
        return json(503, { detail: "control plane temporarily unavailable" });
      }
      const id = String(body.device_id);
      if (!activeDeviceIds.has(id)) {
        return json(401, { detail: "unknown or revoked device credentials" });
      }
      return json(200, {
        tokens: [{ router_url: cloudRouter.url, token: "rt", expires_at: new Date(Date.now() + 3600_000).toISOString() }],
      });
    }
    return json(404, { detail: "no route" });
  }) as typeof fetch;

  const host = new ConnectorHost({
    dataDir,
    mode: "rpc",
    ccSwitchDir: path.join(dataDir, ".cc-switch"),
    hubOptions: { probeBinary: probe, tickIntervalMs: 0, turnEndRefreshDelayMs: 3_600_000 },
    fetchImpl,
    defaultServerUrl: SERVER,
    enablePresence: false,
    buildRemoteMesh: () => new Mesh(cloudRouter),
  });
  const ready = await host.start();
  t.after(async () => {
    await host.stop().catch(() => undefined);
  });

  await using admin = await Mesh.connect(new Router(ready.router_url), { token: ready.admin_token, retry: false });
  const la = <T>(method: string, params: Record<string, unknown> = {}) =>
    admin.unary<Record<string, unknown>, T>(LOCAL_ADMIN, method, params);

  // 1. Initial login + enroll in encrypted mode.
  await la("login_start", { server_url: SERVER, access_level: "full" });
  assert.equal((await la<{ status: string }>("login_poll")).status, "approved");
  await la("online", { mode: "encrypted" });
  const firstStatus = await la<{ online: boolean; device_id: string | null; mode: string | null }>("status");
  assert.equal(firstStatus.online, true);
  assert.equal(firstStatus.mode, "encrypted");
  const firstDeviceId = firstStatus.device_id!;
  assert.ok(firstDeviceId);

  // 2. Simulate device being deleted on the server while offline, then explicit goOnline() must re-register seamlessly.
  await la("offline");
  activeDeviceIds.clear();
  await la("online");
  const recoveredStatus = await la<{ online: boolean; device_id: string | null; mode: string | null }>("status");
  assert.equal(recoveredStatus.online, true);
  assert.equal(recoveredStatus.mode, "encrypted");
  assert.ok(recoveredStatus.device_id && recoveredStatus.device_id !== firstDeviceId, "must re-register a new device_id");

  // 3. Simulate logout, server revokes device, then user logs back in: background auto-connect must clear stale binding
  //    so `needs_enrollment_choice` becomes true and Desktop shows the post-login enrollment dialog.
  await la("logout", { unbind: false });
  activeDeviceIds.clear();
  await la("login_start", { server_url: SERVER, access_level: "full" });
  assert.equal((await la<{ status: string }>("login_poll")).status, "approved");
  let clearedStatus = await la<{ logged_in: boolean; online: boolean; mode: string | null; needs_enrollment_choice: boolean }>("status");
  const deadline = Date.now() + 5_000;
  while (clearedStatus.mode !== null && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
    clearedStatus = await la<{ logged_in: boolean; online: boolean; mode: string | null; needs_enrollment_choice: boolean }>("status");
  }
  assert.equal(clearedStatus.logged_in, true);
  assert.equal(clearedStatus.online, false);
  assert.equal(clearedStatus.mode, null);
  assert.equal(clearedStatus.needs_enrollment_choice, true);

  // 4. Non-revocation cloud 503 error on goOnline must surface as UnavailableError (not opaque InternalError).
  forceRouterToken503 = true;
  await assert.rejects(
    () => la("online", { mode: "normal" }),
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      assert.ok(!msg.includes("Internal service error"), `expected classified error, got: ${msg}`);
      assert.ok(msg.includes("temporarily unavailable"), `expected cloud message, got: ${msg}`);
      return true;
    },
  );

  // 5. Logout with unbind=true must delete the server device BEFORE revoking the auth token.
  forceRouterToken503 = false;
  await la("online", { mode: "normal" });
  requestOrder.length = 0;
  const logoutRes = await la<{ logged_out: boolean; unbound: boolean }>("logout", { unbind: true });
  assert.equal(logoutRes.logged_out, true);
  assert.equal(logoutRes.unbound, true);
  assert.deepEqual(requestOrder, ["devices/delete", "auth/logout"]);
  assert.equal(activeDeviceIds.size, 0);
});
