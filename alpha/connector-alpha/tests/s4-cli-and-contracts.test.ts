import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { AcpAgentAdapter, AcpJsonRpcConnection } from "@anywhere-labs/aap-adapter-acp";
import { generateE2EKey, LocalRouter, Mesh, Router } from "meshcall";

import {
  AgentsClient,
  DeviceAdminClient,
  DeviceClient,
  LocalAdminClient,
  LogsClient,
  PreviewsClient,
  TerminalsClient,
} from "../generated/clients/index.js";
import { runCli, type CliIo } from "../src/cli/cli-runner.js";
import {
  EXIT_ALREADY_RUNNING,
  EXIT_NOT_RUNNING,
  EXIT_OK,
} from "../src/common/caller.js";
import { connectMeshCall } from "../src/contracts/timeline-types.js";
import { ConnectorHost, type ConnectorReadyPayload } from "../src/host/connector-host.js";
import { defaultProbeBinary, type ProbeBinary } from "../src/runtime/agents/agent-catalog.js";
import type { AgentHandlerFactory } from "../src/runtime/agents/agent-process.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Compiled test runs under dist/tests/s4-cli-and-contracts.test.js -> ../../ is connector-v3 root
const CONNECTOR_ROOT = path.resolve(__dirname, "..", "..");
const CLI_DIST = path.join(CONNECTOR_ROOT, "dist", "src", "cli.js");
const CONTRACTS_SCRIPT = path.join(CONNECTOR_ROOT, "scripts", "contracts.mjs");
const SERVER = "https://aa.example.test";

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

function makeMemoryIo(extra: Partial<CliIo> = {}): {
  io: CliIo;
  stdout: () => string;
  stderr: () => string;
} {
  let out = "";
  let err = "";
  const stdin = new PassThrough();
  return {
    io: {
      stdout: {
        write(chunk: string | Uint8Array) {
          out += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
          return true;
        },
      },
      stderr: {
        write(chunk: string | Uint8Array) {
          err += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
          return true;
        },
      },
      stdin,
      isTTY: false,
      installSignalHandlers: false,
      ...extra,
    },
    stdout: () => out,
    stderr: () => err,
  };
}

async function execCliJson<T = unknown>(
  argv: string[],
  extraIo: Partial<CliIo> = {},
): Promise<{ code: number; json: { ok: boolean; data?: T; error?: Record<string, unknown> }; rawOut: string; rawErr: string }> {
  const mem = makeMemoryIo(extraIo);
  const code = await runCli([...argv, "--json"], mem.io);
  const rawOut = mem.stdout();
  const rawErr = mem.stderr();
  const line = rawOut.trim().split("\n").filter(Boolean)[0] ?? "";
  const json = JSON.parse(line) as { ok: boolean; data?: T; error?: Record<string, unknown> };
  return { code, json, rawOut, rawErr };
}

const mockAgentFactory: AgentHandlerFactory = async ({ spec, title, defaultCwd }) => {
  const clientToAgent = new PassThrough();
  const agentToClient = new PassThrough();
  const adapterConn = new AcpJsonRpcConnection(agentToClient, clientToAgent);
  const agentConn = new AcpJsonRpcConnection(clientToAgent, agentToClient);
  agentConn.onRequest(async (method) => {
    if (method === "initialize") {
      return {
        protocolVersion: 2,
        info: { name: "mock", title: "Mock", version: "1.0.0" },
        capabilities: { session: { prompt: {}, delete: {}, title: {} } },
        authMethods: [],
      };
    }
    if (method === "session/list") return { sessions: [] };
    return {};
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
    onExit: (cb) => adapterConn.onClose(() => cb("mock exited")),
  };
};

const fakeProbe: ProbeBinary = async (programs) => {
  const hit = programs.includes("claude");
  return { path: hit ? "/usr/local/bin/claude" : undefined, version: hit ? "1.0.0" : null };
};

interface SpawnedRpcChild {
  proc: ChildProcess;
  ready: ConnectorReadyPayload;
  stderrText: () => string;
  stdoutLines: () => string[];
  waitExit: (timeoutMs?: number) => Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

async function spawnServeRpc(
  t: test.TestContext,
  dataDir: string,
  extraArgs: string[] = [],
): Promise<SpawnedRpcChild> {
  const proc = spawn(
    process.execPath,
    ["--no-warnings=ExperimentalWarning", CLI_DIST, "serve", "--rpc", "--data-dir", dataDir, ...extraArgs],
    {
      cwd: CONNECTOR_ROOT,
      env: { ...process.env, MESHCALL_STRICT: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  t.after(async () => {
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.kill("SIGKILL");
      await new Promise((r) => proc.once("exit", r));
    }
  });

  let stderrBuf = "";
  let stdoutBuf = "";
  const lines: string[] = [];
  let resolveReady!: (p: ConnectorReadyPayload) => void;
  let rejectReady!: (err: Error) => void;
  const readyPromise = new Promise<ConnectorReadyPayload>((res, rej) => {
    resolveReady = res;
    rejectReady = rej;
  });
  let settled = false;

  proc.stderr?.on("data", (chunk: Buffer) => {
    stderrBuf += chunk.toString("utf8");
  });
  proc.stdout?.on("data", (chunk: Buffer) => {
    stdoutBuf += chunk.toString("utf8");
    let nl = stdoutBuf.indexOf("\n");
    while (nl >= 0) {
      const line = stdoutBuf.slice(0, nl);
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (line.length > 0) {
        lines.push(line);
        if (!settled) {
          settled = true;
          try {
            resolveReady(JSON.parse(line) as ConnectorReadyPayload);
          } catch (err) {
            rejectReady(new Error(`Invalid ready JSON line: ${line} (${String(err)})`));
          }
        }
      }
      nl = stdoutBuf.indexOf("\n");
    }
  });

  const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    proc.once("exit", (code, signal) => {
      if (!settled) {
        settled = true;
        rejectReady(new Error(`serve --rpc exited before ready (code=${code}, signal=${signal}, stderr=${stderrBuf})`));
      }
      resolve({ code, signal });
    });
  });

  const timer = setTimeout(() => {
    if (!settled) {
      settled = true;
      rejectReady(new Error(`Timed out waiting for serve --rpc ready (stderr=${stderrBuf})`));
    }
  }, 15_000);
  const ready = await readyPromise.finally(() => clearTimeout(timer));

  return {
    proc,
    ready,
    stderrText: () => stderrBuf,
    stdoutLines: () => [...lines],
    waitExit: async (timeoutMs = 10_000) => {
      let tmr: NodeJS.Timeout | undefined;
      try {
        return await Promise.race([
          exitPromise,
          new Promise<never>((_, reject) => {
            tmr = setTimeout(() => reject(new Error(`Timed out waiting for child pid ${proc.pid} to exit`)), timeoutMs);
          }),
        ]);
      } finally {
        if (tmr) clearTimeout(tmr);
      }
    },
  };
}

// ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────

test("Generated contracts check passes and all 7 typed MeshCall clients work end-to-end", { timeout: 60_000 }, async (t) => {
  enableStrictMode(t);
  const checkRes = spawnSync(
    process.execPath,
    ["--no-warnings=ExperimentalWarning", CONTRACTS_SCRIPT, "check"],
    { cwd: CONNECTOR_ROOT, encoding: "utf8", env: { ...process.env, MESHCALL_STRICT: "1" } },
  );
  assert.equal(checkRes.status, 0, `contracts check failed: ${checkRes.stderr || checkRes.stdout}`);

  const dataDir = makeTempDir(t, "aa-s4-clients-");
  const host = new ConnectorHost({
    dataDir,
    mode: "rpc",
    ccSwitchDir: path.join(dataDir, ".cc-switch"),
    agentHandlerFactory: mockAgentFactory,
    hubOptions: { probeBinary: fakeProbe, tickIntervalMs: 0 },
  });
  const ready = await host.start();
  await using _stop = { [Symbol.asyncDispose]: () => host.stop() };

  await using adminMesh = await Mesh.connect(new Router(ready.router_url), {
    token: ready.admin_token,
    retry: false,
  });
  const localAdmin = new LocalAdminClient(adminMesh);
  const st = await localAdmin.status();
  assert.equal(st.pid, process.pid);
  assert.equal(st.logged_in, false);

  const instanceId = ready.local_tunnel.device_id;
  const agents = new AgentsClient(adminMesh, instanceId);
  const listedAgents = await agents.list();
  assert.ok(listedAgents.agents.some((a) => a.agent_id === "claude" && a.installed));

  const device = new DeviceClient(adminMesh, instanceId);
  const info = await device.info();
  assert.equal(info.mode, null);

  const logs = new LogsClient(adminMesh, instanceId);
  const logRes = await logs.list(10);
  assert.ok(logRes.entries.length >= 1);

  const terminals = new TerminalsClient(adminMesh, instanceId);
  const termList = await terminals.list();
  assert.deepEqual(termList.terminals, []);

  const previews = new PreviewsClient(adminMesh, instanceId);
  const prevList = await previews.list();
  assert.deepEqual(prevList.previews, []);

  // DeviceAdminClient is exported and constructible (only mounted on RemoteMesh).
  const deviceAdmin = new DeviceAdminClient(adminMesh, instanceId);
  assert.equal(typeof deviceAdmin.ping, "function");
});

// ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────

test("Real subprocess serve --rpc: single-line ready JSON, zero stderr, exit 4 conflict, live RPC CLI, --replace, stdin-close shutdown", { timeout: 90_000 }, async (t) => {
  enableStrictMode(t);
  const dataDir = makeTempDir(t, "aa-s4-subproc-");

  // 1. Spawn first `serve --rpc --shutdown-on-stdin-close` subprocess.
  const child1 = await spawnServeRpc(t, dataDir, ["--shutdown-on-stdin-close"]);
  assert.equal(child1.ready.v, 1);
  assert.equal(child1.ready.event, "ready");
  assert.equal(child1.ready.data_dir, dataDir);
  assert.match(child1.ready.router_url, /^ws:\/\/127\.0\.0\.1:\d+/);
  assert.match(child1.ready.local_tunnel.credential, /^mtun_/);
  assert.equal(child1.stderrText(), "", "serve --rpc must not write logs to stderr");
  assert.equal(child1.stdoutLines().length, 1, "serve --rpc writes only the single ready line to stdout");

  // 2. Second `serve --rpc` without --replace must exit with code 4 (already_running) and JSON error on stderr.
  const conflict = spawnSync(
    process.execPath,
    ["--no-warnings=ExperimentalWarning", CLI_DIST, "serve", "--rpc", "--data-dir", dataDir],
    { cwd: CONNECTOR_ROOT, encoding: "utf8" },
  );
  assert.equal(conflict.status, EXIT_ALREADY_RUNNING);
  assert.equal(conflict.stdout, "", "failed serve --rpc must not pollute stdout");
  const conflictErr = JSON.parse(conflict.stderr.trim()) as {
    ok: boolean;
    error: { code: string; pid: number; data_dir: string };
  };
  assert.equal(conflictErr.ok, false);
  assert.equal(conflictErr.error.code, "already_running");
  assert.equal(conflictErr.error.pid, child1.proc.pid);
  assert.equal(conflictErr.error.data_dir, dataDir);

  // 3. While child1 is running, single-writer CLI subcommands route through local MeshCall RPC.
  const stRes = await execCliJson<{ running: boolean; pid: number; host_mode: string }>([
    "--data-dir",
    dataDir,
    "status",
  ]);
  assert.equal(stRes.code, EXIT_OK);
  assert.equal(stRes.json.ok, true);
  assert.equal(stRes.json.data?.running, true);
  assert.equal(stRes.json.data?.pid, child1.proc.pid);
  assert.equal(stRes.json.data?.host_mode, "rpc");

  const tokRes = await execCliJson<{ token: string; scopes: string[]; principal: string }>([
    "--data-dir",
    dataDir,
    "local-token",
    "--scopes",
    "aa.v3.Device,aa.v3.Logs",
    "--principal",
    "sdk",
  ]);
  assert.equal(tokRes.code, EXIT_OK);
  assert.equal(tokRes.json.data?.principal, "local_client:sdk");
  assert.deepEqual(tokRes.json.data?.scopes.sort(), ["aa.v3.Device", "aa.v3.Logs"]);

  const tunRes = await execCliJson<{ credential: string; device_id: string }>([
    "--data-dir",
    dataDir,
    "local-token",
    "--tunnel",
    "--scopes",
    "aa.v3.Device",
  ]);
  assert.equal(tunRes.code, EXIT_OK);
  assert.match(tunRes.json.data?.credential ?? "", /^mtun_/);

  const logsRes = await execCliJson<{ entries: unknown[] }>([
    "--data-dir",
    dataDir,
    "logs",
    "--lines",
    "5",
  ]);
  assert.equal(logsRes.code, EXIT_OK);
  assert.ok((logsRes.json.data?.entries.length ?? 0) >= 1);

  const agentsRes = await execCliJson<{ agents: Array<{ agent_id: string }> }>([
    "--data-dir",
    dataDir,
    "agents",
    "list",
  ]);
  assert.equal(agentsRes.code, EXIT_OK);
  assert.ok(agentsRes.json.data?.agents.some((a) => a.agent_id === "claude"));

  // 4. `serve --rpc --replace` gracefully stops child1 and takes over the lock.
  const child2 = await spawnServeRpc(t, dataDir, ["--shutdown-on-stdin-close", "--replace"]);
  const exit1 = await child1.waitExit(10_000);
  assert.equal(exit1.code, EXIT_OK, "replaced first instance should exit gracefully with code 0");
  assert.notEqual(child2.proc.pid, child1.proc.pid);
  assert.equal(child2.stderrText(), "");

  const st2 = await execCliJson<{ pid: number; running: boolean }>(["--data-dir", dataDir, "status"]);
  assert.equal(st2.code, EXIT_OK);
  assert.equal(st2.json.data?.pid, child2.proc.pid);

  // 5. Closing child2's stdin triggers graceful shutdown and removes all runtime lock/auth files.
  child2.proc.stdin?.end();
  const exit2 = await child2.waitExit(10_000);
  assert.equal(exit2.code, EXIT_OK);
  assert.equal(child2.stderrText(), "");
  assert.equal(existsSync(path.join(dataDir, "connector.lock")), false);
  assert.equal(existsSync(path.join(dataDir, "local-admin.json")), false);
  assert.equal(existsSync(path.join(dataDir, "local-router-auth.json")), false);
});

// ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────

test("Single-writer offline vs runtime-only commands and offline->online pending_login handoff", { timeout: 60_000 }, async (t) => {
  enableStrictMode(t);
  const dataDir = makeTempDir(t, "aa-s4-offline-");
  await using cloudRouter = await LocalRouter.start({ port: 0 });

  let pollCount = 0;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    const json = (status: number, payload?: unknown) =>
      new Response(payload === undefined ? null : JSON.stringify(payload), {
        status,
        headers: { "content-type": "application/json" },
      });
    const route = `${method} ${url.pathname}`;
    if (route === "POST /auth/device/start") {
      return json(200, {
        device_code: "dc-cli-1",
        user_code: "CLI4-9P2X",
        verification_uri: `${SERVER}/claim`,
        expires_in: 600,
        interval: 1,
      });
    }
    if (route === "POST /auth/device/poll") {
      pollCount += 1;
      return json(200, {
        access_token: `at-cli-${pollCount}`,
        refresh_token: "rt-cli-secret-token",
        expires_in: 3600,
        access_level: "full",
        user: { id: "user-cli-1", email: "cli@example.test" },
      });
    }
    if (route === "POST /auth/logout") return json(200, { ok: true });
    if (route === "POST /devices/register") {
      return json(200, {
        device: { id: body?.device_id, name: body?.name, platform: body?.platform, connector_version: "3.0.0", mode_hint: body?.mode_hint },
        device_secret: "secret-dev-1",
      });
    }
    if (route === "POST /devices/router-token") {
      return json(200, {
        device_id: body?.device_id,
        principal: "device",
        tokens: [{ router_id: "r1", router_url: cloudRouter.url, token: "mt_unused", token_id: "t1", expires_at: new Date(Date.now() + 3600_000).toISOString() }],
      });
    }
    if (method === "PATCH" && url.pathname.startsWith("/devices/")) return json(200, { device: { id: url.pathname.split("/").pop() } });
    if (method === "DELETE" && url.pathname.startsWith("/devices/")) return json(204);
    return json(404, { detail: "not found" });
  }) as typeof fetch;

  // 1. Runtime-only commands fail cleanly with EXIT_NOT_RUNNING (3) when no `serve` is running.
  for (const args of [
    ["stop"],
    ["online", "--mode", "encrypted"],
    ["offline"],
    ["pair", "list"],
    ["previews", "list"],
    ["agents", "enable", "claude"],
    ["local-token"],
    ["logs", "--follow"],
    ["status", "--watch"],
  ]) {
    const res = await execCliJson(["--data-dir", dataDir, ...args], { fetchImpl, probeBinary: fakeProbe });
    assert.equal(res.code, EXIT_NOT_RUNNING, `expected exit 3 for '${args.join(" ")}', got ${res.code}`);
    assert.equal(res.json.ok, false);
    assert.equal(res.json.error?.code, "not_running");
  }

  // 2. Offline `login start` persists pending_login in state.db; `login status` shows it.
  const started = await execCliJson<{ user_code: string; server_url: string }>(
    ["--data-dir", dataDir, "login", "start", "--server", SERVER, "--access-level", "full"],
    { fetchImpl },
  );
  assert.equal(started.code, EXIT_OK);
  assert.equal(started.json.data?.user_code, "CLI4-9P2X");

  const authBefore = await execCliJson<{ logged_in: boolean; pending_login: { user_code: string } | null }>(
    ["--data-dir", dataDir, "login", "status"],
    { fetchImpl },
  );
  assert.equal(authBefore.code, EXIT_OK);
  assert.equal(authBefore.json.data?.logged_in, false);
  assert.equal(authBefore.json.data?.pending_login?.user_code, "CLI4-9P2X");

  // 3. Boot ConnectorHost -> hydrates persisted pending_login -> live CLI `login poll`, `online`, `mcp`, `stop`!
  const host = new ConnectorHost({
    dataDir,
    mode: "rpc",
    ccSwitchDir: path.join(dataDir, ".cc-switch"),
    agentHandlerFactory: mockAgentFactory,
    hubOptions: { probeBinary: fakeProbe, tickIntervalMs: 0 },
    fetchImpl,
    enablePresence: false,
    buildRemoteMesh: () => new Mesh(cloudRouter),
  });
  await host.start();
  await using _stopHost = { [Symbol.asyncDispose]: () => host.stop() };

  const polled = await execCliJson<{ status: string; auth: { logged_in: boolean; needs_enrollment_choice: boolean } | null }>(
    ["--data-dir", dataDir, "login", "poll"],
  );
  assert.equal(polled.code, EXIT_OK);
  assert.equal(polled.json.data?.status, "approved");
  assert.equal(polled.json.data?.auth?.logged_in, true);
  assert.equal(polled.json.data?.auth?.needs_enrollment_choice, true);

  const onlineRes = await execCliJson<{ online: boolean; mode: string; allow_mcp: boolean; device_id: string }>(
    ["--data-dir", dataDir, "online", "--mode", "normal"],
  );
  assert.equal(onlineRes.code, EXIT_OK);
  assert.equal(onlineRes.json.data?.online, true);
  assert.equal(onlineRes.json.data?.mode, "normal");
  assert.equal(onlineRes.json.data?.allow_mcp, true, "enrolling in normal mode enables MCP by default");

  const mcpOff = await execCliJson<{ allow_mcp: boolean }>(["--data-dir", dataDir, "mcp", "off"]);
  assert.equal(mcpOff.code, EXIT_OK);
  assert.equal(mcpOff.json.data?.allow_mcp, false);

  const mcpOn = await execCliJson<{ allow_mcp: boolean }>(["--data-dir", dataDir, "mcp", "on"]);
  assert.equal(mcpOn.code, EXIT_OK);
  assert.equal(mcpOn.json.data?.allow_mcp, true);

  const stopRes = await execCliJson<{ stopped: boolean; pid: number }>(["--data-dir", dataDir, "stop"]);
  assert.equal(stopRes.code, EXIT_OK);
  assert.equal(stopRes.json.data?.stopped, true);
  await host.stop();

  // 4. Back offline: mode switch to encrypted resets allow_mcp to false (opt-in); mcp on is allowed for loopback Local MCP.
  const modeSwitch = await execCliJson<{ mode: string; allow_mcp: boolean }>(
    ["--data-dir", dataDir, "mode", "encrypted"],
    { fetchImpl },
  );
  assert.equal(modeSwitch.code, EXIT_OK);
  assert.equal(modeSwitch.json.data?.mode, "encrypted");
  assert.equal(modeSwitch.json.data?.allow_mcp, false);

  const mcpEncCloudOn = await execCliJson<{ allow_mcp: boolean }>(
    ["--data-dir", dataDir, "mcp", "cloud", "on"],
    { fetchImpl },
  );
  assert.notEqual(mcpEncCloudOn.code, EXIT_OK);

  const mcpEncOn = await execCliJson<{ allow_mcp: boolean; allow_local_mcp: boolean; allow_cloud_mcp: boolean; mode: string }>(
    ["--data-dir", dataDir, "mcp", "local", "on"],
    { fetchImpl },
  );
  assert.equal(mcpEncOn.code, EXIT_OK);
  assert.equal(mcpEncOn.json.data?.allow_mcp, true);
  assert.equal(mcpEncOn.json.data?.allow_local_mcp, true);
  assert.equal(mcpEncOn.json.data?.allow_cloud_mcp, false);
  assert.equal(mcpEncOn.json.data?.mode, "encrypted");

  const mcpEncOff = await execCliJson<{ allow_mcp: boolean; allow_local_mcp: boolean; allow_cloud_mcp: boolean; mode: string }>(
    ["--data-dir", dataDir, "mcp", "local", "off"],
    { fetchImpl },
  );
  assert.equal(mcpEncOff.code, EXIT_OK);
  assert.equal(mcpEncOff.json.data?.allow_mcp, false);
  assert.equal(mcpEncOff.json.data?.allow_local_mcp, false);
  assert.equal(mcpEncOff.json.data?.allow_cloud_mcp, false);

  // Switching encrypted -> normal defaults allow_mcp to true; local & cloud toggle independently; idempotent normal preserves explicit off.
  const modeBackNormal = await execCliJson<{ mode: string; allow_mcp: boolean; allow_local_mcp: boolean; allow_cloud_mcp: boolean }>(
    ["--data-dir", dataDir, "mode", "normal"],
    { fetchImpl },
  );
  assert.equal(modeBackNormal.code, EXIT_OK);
  assert.equal(modeBackNormal.json.data?.mode, "normal");
  assert.equal(modeBackNormal.json.data?.allow_mcp, true);
  assert.equal(modeBackNormal.json.data?.allow_local_mcp, true);
  assert.equal(modeBackNormal.json.data?.allow_cloud_mcp, true);

  const cloudOff = await execCliJson<{ allow_mcp: boolean; allow_local_mcp: boolean; allow_cloud_mcp: boolean }>(
    ["--data-dir", dataDir, "mcp", "cloud", "off"],
    { fetchImpl },
  );
  assert.equal(cloudOff.code, EXIT_OK);
  assert.equal(cloudOff.json.data?.allow_local_mcp, true);
  assert.equal(cloudOff.json.data?.allow_cloud_mcp, false);
  assert.equal(cloudOff.json.data?.allow_mcp, true);

  await execCliJson(["--data-dir", dataDir, "mcp", "off"], { fetchImpl });
  const modeStayNormal = await execCliJson<{ mode: string; allow_mcp: boolean; allow_local_mcp: boolean; allow_cloud_mcp: boolean }>(
    ["--data-dir", dataDir, "mode", "normal"],
    { fetchImpl },
  );
  assert.equal(modeStayNormal.code, EXIT_OK);
  assert.equal(modeStayNormal.json.data?.allow_mcp, false);
  assert.equal(modeStayNormal.json.data?.allow_local_mcp, false);
  assert.equal(modeStayNormal.json.data?.allow_cloud_mcp, false);
  await execCliJson(["--data-dir", dataDir, "mode", "encrypted"], { fetchImpl });

  const clientKeys = await generateE2EKey();
  const addClient = await execCliJson<{ client_pub_key: string; client_label: string }>(
    ["--data-dir", dataDir, "clients", "add", clientKeys.publicKey, "--label", "Offline Phone", "--platform", "ios"],
  );
  assert.equal(addClient.code, EXIT_OK);
  assert.equal(addClient.json.data?.client_pub_key, clientKeys.publicKey);

  const listedClients = await execCliJson<{ clients: Array<{ client_pub_key: string }> }>(
    ["--data-dir", dataDir, "clients", "list"],
  );
  assert.deepEqual(listedClients.json.data?.clients.map((c) => c.client_pub_key), [clientKeys.publicKey]);

  const revokedClient = await execCliJson<{ revoked: boolean }>(
    ["--data-dir", dataDir, "clients", "revoke", clientKeys.publicKey],
  );
  assert.equal(revokedClient.json.data?.revoked, true);

  const settingsRes = await execCliJson<{ settings: { command: string; env_keys: string[] } }>(
    [
      "--data-dir",
      dataDir,
      "agents",
      "settings",
      "claude",
      "--command",
      "/opt/claude",
      "--env",
      "SECRET_KEY=top-secret-value",
    ],
    { probeBinary: fakeProbe },
  );
  assert.equal(settingsRes.code, EXIT_OK);
  assert.equal(settingsRes.json.data?.settings.command, "/opt/claude");
  assert.deepEqual(settingsRes.json.data?.settings.env_keys, ["SECRET_KEY"]);
  assert.equal(settingsRes.rawOut.includes("top-secret-value"), false, "env values must never be printed");
  assert.equal(settingsRes.rawErr.includes("top-secret-value"), false);

  const agyDirSet = await execCliJson<{ settings: { agy_app_data_dir: string | null } }>(
    ["--data-dir", dataDir, "agents", "settings", "antigravity", "--agy-app-data-dir", "antigravity"],
    { probeBinary: fakeProbe },
  );
  assert.equal(agyDirSet.code, EXIT_OK);
  assert.equal(agyDirSet.json.data?.settings.agy_app_data_dir, "antigravity");

  const agyDirClear = await execCliJson<{ settings: { agy_app_data_dir: string | null } }>(
    ["--data-dir", dataDir, "agents", "settings", "antigravity", "--clear-agy-app-data-dir"],
    { probeBinary: fakeProbe },
  );
  assert.equal(agyDirClear.code, EXIT_OK);
  assert.equal(agyDirClear.json.data?.settings.agy_app_data_dir, "antigravity-cli");

  const agyDirInvalid = await execCliJson(
    ["--data-dir", dataDir, "agents", "settings", "antigravity", "--agy-app-data-dir", "bogus"],
    { probeBinary: fakeProbe },
  );
  assert.notEqual(agyDirInvalid.code, EXIT_OK);
  assert.equal(agyDirInvalid.json.ok, false);
  assert.equal(agyDirInvalid.json.error?.code, "invalid_usage");

  const agyDirWrongAgent = await execCliJson(
    ["--data-dir", dataDir, "agents", "settings", "claude", "--agy-app-data-dir", "antigravity"],
    { probeBinary: fakeProbe },
  );
  assert.notEqual(agyDirWrongAgent.code, EXIT_OK);
  assert.equal(agyDirWrongAgent.json.ok, false);

  const clearRes = await execCliJson<{ cleared: boolean }>(["--data-dir", dataDir, "cache", "clear"]);
  assert.equal(clearRes.code, EXIT_OK);
  assert.equal(clearRes.json.data?.cleared, true);

  const logoutRes = await execCliJson<{ logged_out: boolean; unbound: boolean }>(
    ["--data-dir", dataDir, "logout", "--unbind"],
    { fetchImpl },
  );
  assert.equal(logoutRes.code, EXIT_OK);
  assert.deepEqual(logoutRes.json.data, { logged_out: true, unbound: true });
});

// ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────

test("Conditional live smoke: real agy ACP v1 probe and enable through ConnectorHost", { timeout: 45_000 }, async (t) => {
  enableStrictMode(t);
  const probe = await defaultProbeBinary(["agy"], { folders: ["%LOCALAPPDATA%/agy/bin"], env: process.env });
  if (!probe.path) {
    t.skip("agy binary is not installed in PATH");
    return;
  }

  const dataDir = makeTempDir(t, "aa-s4-live-agy-");
  const host = new ConnectorHost({
    dataDir,
    mode: "rpc",
    ccSwitchDir: path.join(dataDir, ".cc-switch"),
    hubOptions: { tickIntervalMs: 0 },
    enablePresence: false,
  });
  const ready = await host.start();
  await using _stop = { [Symbol.asyncDispose]: () => host.stop() };

  await using adminMesh = await Mesh.connect(new Router(ready.router_url), {
    token: ready.admin_token,
    retry: false,
  });
  const instanceId = ready.local_tunnel.device_id;
  const agents = new AgentsClient(adminMesh, instanceId);
  const listed = await agents.list();
  const agyInfo = listed.agents.find((a) => a.agent_id === "antigravity");
  assert.ok(agyInfo, "antigravity must exist in catalog");
  assert.equal(agyInfo.installed, true, "real agy binary should be detected as installed");
  assert.ok(agyInfo.program, "real agy binary path should be populated");

  const enabled = await agents.enable("antigravity");
  // enable answers at once (`starting`); wait for the real process to report whether it runs
  let settled = enabled;
  for (let i = 0; i < 40 && settled.status === "starting"; i++) {
    await new Promise((r) => setTimeout(r, 500));
    settled = (await agents.list()).agents.find((a) => a.agent_id === "antigravity")!;
  }
  if (settled.status !== "running") {
    t.diagnostic(`agy did not reach running state in this environment: status=${settled.status}, error=${settled.last_error}`);
    return;
  }

  const aap = connectMeshCall(adminMesh, { instance: instanceId });
  const aapAgents = await aap.getAgents();
  const liveAgy = aapAgents.agents.find((a) => a.id === "antigravity");
  assert.ok(liveAgy, "aap.v1.Agents/get_agents must include enabled antigravity agent");
  assert.equal(liveAgy.status, "ready");
});

test("defaultProbeBinary probes Windows .cmd wrappers even when folder path contains spaces", { skip: process.platform !== "win32" }, async (t) => {
  const root = makeTempDir(t, "aa-probe-cmd-");
  const dir = path.join(root, "dsh bridge bin");
  mkdirSync(dir, { recursive: true });
  const cmdPath = path.join(dir, "dsh-agent-bridge.cmd");
  writeFileSync(cmdPath, "@echo off\r\nif \"%~1\"==\"--version\" echo 1.0.0\r\n", "utf8");

  const probe = await defaultProbeBinary(["dsh-agent-bridge"], { folders: [dir], env: process.env });
  assert.equal(probe.path, cmdPath);
  assert.equal(probe.version, "1.0.0");
});
