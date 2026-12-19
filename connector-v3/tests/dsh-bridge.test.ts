import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { AapError, cap, type AapHandler, type AgentDescriptor } from "@anywhere-labs/aap";
import { AAP_MESHCALL_AGENTS_SERVICE, AAP_MESHCALL_SESSIONS_SERVICE, createAapMeshServices } from "@anywhere-labs/aap/meshcall";
import { LocalRouter, Mesh, Router, findRouterBinary, method, service, z } from "meshcall";

import { resolveSpawnCommand } from "../src/common/executable.js";
import { AGENT_CATALOG, findCatalogAgent, resolveAgentLaunchSpec, scanAgents } from "../src/runtime/agents/agent-catalog.js";
import { AgentProcess, type AgentHandlerFactory } from "../src/runtime/agents/agent-process.js";
import {
  DshAgentAdapter,
  connectDshBridge,
  parseDshBridgeArgs,
  probeDshBridgeInstallation,
  readDshBridgeEndpoints,
  resolveDshStartupTimeoutMs,
  resolveEffectiveDshBridgeHome,
} from "../src/runtime/agents/dsh-bridge.js";
import { MultiAgentAapHub } from "../src/runtime/agents/multi-agent-aap-hub.js";
import { CacheDb } from "../src/storage/cache-db.js";
import { StateDb } from "../src/storage/state-db.js";

function generateApiKey(id: string): { token: string; id: string; keyHash: string } {
  const secret = randomBytes(32).toString("hex");
  const token = `mk_${id}_${secret}`;
  const keyHash = createHash("sha256").update(token, "utf8").digest("hex");
  return { token, id, keyHash };
}

function minimalAapHandler(agentId: string): AapHandler {
  const descriptor: AgentDescriptor = {
    id: agentId,
    title: "DSH",
    protocol_version: "0.1",
    status: "ready",
    auth: { status: "authenticated", methods: [] },
    capabilities: {
      create_session: cap(true, true),
      get_sessions: cap(true, true),
      watch_sessions: cap(true, true),
      inspect_context: cap(true, true),
    },
  };
  return {
    getAgents: async () => ({ agents: [descriptor] }),
    watchAgents: async function* (_params, ctx) {
      yield { type: "agents_snapshot", agents: [descriptor] };
      await new Promise<void>((resolve) => {
        if (ctx.signal?.aborted) {
          resolve();
          return;
        }
        ctx.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
    },
    authenticate: async () => ({ status: "authenticated" }),
    inspectContext: async (req) => ({
      agent: { id: agentId, title: "DSH" },
      cwd: req.cwd ?? os.homedir(),
      capabilities: {
        send: cap(true, true),
        queue: cap(true, true),
        steer: cap(true, true),
        interrupt: cap(true, true),
        rename: cap(true, true),
        delete: cap(true, true),
        fork: cap(true, true),
        interact: cap(true, true),
        delete_session: cap(true, true),
        rename_session: cap(true, true),
        fork_session: cap(true, true),
        rewind: cap(false, false),
        run_command: cap(true, true),
        set_selections: cap(true, true),
        subagents: cap(true, true),
        slots: cap(true, true),
        input_text: cap(true, true),
        input_image: cap(false, false),
        input_audio: cap(false, false),
        input_file: cap(true, true),
        input_file_host_path: cap(true, true),
      },
      selections: [],
      commands: [],
    }),
    getSessions: async () => ({ sessions: [] }),
    watchSessions: async function* () {
      yield { type: "sessions_snapshot", sessions: [] };
    },
    getSession: async () => {
      throw new AapError("not_found", "not found");
    },
    createSession: async () => {
      throw new AapError("unsupported_capability", "unsupported");
    },
    renameSession: async () => {
      throw new AapError("unsupported_capability", "unsupported");
    },
    deleteSession: async () => ({ ok: true as const }),
    forkSession: async () => {
      throw new AapError("unsupported_capability", "unsupported");
    },
    rewindSession: async () => {
      throw new AapError("unsupported_capability", "unsupported");
    },
    runSessionAction: async () => {
      throw new AapError("unsupported_capability", "unsupported");
    },
    getSnapshot: async () => {
      throw new AapError("unsupported_capability", "unsupported");
    },
    getTimeline: async () => {
      throw new AapError("unsupported_capability", "unsupported");
    },
    watchSession: async function* () {},
    send: async () => {
      throw new AapError("unsupported_capability", "unsupported");
    },
    cancelQueued: async () => ({ ok: true as const }),
    promoteQueued: async () => {
      throw new AapError("unsupported_capability", "unsupported");
    },
    interrupt: async () => ({ ok: true as const }),
    setSelections: async () => ({ selections: [] }),
    runCommand: async () => ({}),
    interact: async () => ({ resolved: true }),
    getCommands: async () => ({ commands: [] }),
    getSlots: async () => ({ slots: [] }),
    watchSlots: async function* () {
      yield { type: "slots_snapshot", slots: [] };
    },
    getSlot: async () => {
      throw new AapError("unsupported_capability", "unsupported");
    },
    watchSlot: async function* () {},
  };
}

test("AGENT_CATALOG registers dsh with protocol aap and native dsh", () => {
  const entry = findCatalogAgent(AGENT_CATALOG, "dsh");
  assert.ok(entry);
  assert.equal(entry.protocol, "aap");
  assert.equal(entry.native, "dsh");
  assert.deepEqual(entry.programs, ["dsh-agent-bridge"]);
  assert.deepEqual(entry.folders, ["~/.agents-anywhere/dsh-agent-bridge/bin"]);
  assert.deepEqual(entry.scratchDirs, ["~/.dsh"]);

  const resolved = resolveAgentLaunchSpec({
    agentId: "dsh",
    catalog: AGENT_CATALOG,
    config: null,
    custom: null,
    program: "/tmp/dsh-agent-bridge",
  });
  assert.equal(resolved.ok, true);
  if (resolved.ok) {
    assert.equal(resolved.spec.protocol, "aap");
    assert.equal(resolved.spec.native, "dsh");
    assert.equal(resolved.spec.command, "/tmp/dsh-agent-bridge");
  }
});

test("readDshBridgeEndpoints sorts valid live endpoints newest-first and filters stale/invalid ones", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "aa-dsh-endpoints-"));
  t.after(async () => {
    await rm(home, { recursive: true, force: true });
  });
  const endpointsDir = path.join(home, "endpoints");
  await mkdir(endpointsDir, { recursive: true });

  const base = {
    v: 1,
    protocol: "meshcall",
    pid: process.pid,
    router_url: "ws://127.0.0.1:41000",
    services: [AAP_MESHCALL_AGENTS_SERVICE, AAP_MESHCALL_SESSIONS_SERVICE],
    token: "mk_client_test_0123456789",
  };
  await writeFile(
    path.join(endpointsDir, "older.json"),
    JSON.stringify({ ...base, instance_id: "older", started_at: "2026-12-06T10:00:00.000Z" }),
  );
  await writeFile(
    path.join(endpointsDir, "newer.json"),
    JSON.stringify({ ...base, instance_id: "newer", started_at: "2026-12-06T12:00:00.000Z" }),
  );
  await writeFile(
    path.join(endpointsDir, "dead-pid.json"),
    JSON.stringify({ ...base, instance_id: "dead-pid", pid: 99999999, started_at: "2026-12-06T13:00:00.000Z" }),
  );
  await writeFile(
    path.join(endpointsDir, "wrong-version.json"),
    JSON.stringify({ ...base, v: 2, instance_id: "wrong-version", started_at: "2026-12-06T13:00:00.000Z" }),
  );
  await writeFile(
    path.join(endpointsDir, "missing-service.json"),
    JSON.stringify({ ...base, instance_id: "missing-service", services: [AAP_MESHCALL_AGENTS_SERVICE], started_at: "2026-12-06T13:00:00.000Z" }),
  );

  const records = await readDshBridgeEndpoints(home);
  assert.deepEqual(
    records.map((r) => r.instance_id),
    ["newer", "older"],
  );
});

test("connectDshBridge connects to embedded LocalRouter AAP services and fires onExit when stopped", { timeout: 30_000 }, async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "aa-dsh-connect-"));
  const instanceId = "test-dsh-instance";
  const serverKey = generateApiKey("server");
  const clientKey = generateApiKey("client");
  const authPath = path.join(home, "router-auth.json");
  const endpointsDir = path.join(home, "endpoints");
  await mkdir(endpointsDir, { recursive: true });
  await writeFile(
    authPath,
    JSON.stringify({
      api_keys: [
        {
          id: serverKey.id,
          key_hash: serverKey.keyHash,
          roles: ["server"],
          register: [AAP_MESHCALL_AGENTS_SERVICE, AAP_MESHCALL_SESSIONS_SERVICE],
          instance_ids: [instanceId],
        },
        {
          id: clientKey.id,
          key_hash: clientKey.keyHash,
          roles: ["client"],
          call: [`${AAP_MESHCALL_AGENTS_SERVICE}/*`, `${AAP_MESHCALL_SESSIONS_SERVICE}/*`, "meshcall.router.v1.Registry/*"],
        },
      ],
    }),
    { mode: 0o600 },
  );

  let router: LocalRouter | undefined;
  let serverMesh: Mesh | undefined;
  let runningServer: Awaited<ReturnType<Mesh["startServing"]>> | undefined;
  let routerStopped = false;
  t.after(async () => {
    await runningServer?.close({ drain: false }).catch(() => undefined);
    await serverMesh?.close().catch(() => undefined);
    if (!routerStopped) await router?.stop().catch(() => undefined);
    await rm(home, { recursive: true, force: true });
  });

  router = await LocalRouter.start({
    host: "127.0.0.1",
    port: 0,
    authFile: authPath,
    binaryPath: findRouterBinary(),
  });
  const routerUrl = router.url;
  const [agentsSvc, sessionsSvc] = createAapMeshServices(minimalAapHandler("dsh"));
  serverMesh = new Mesh(new Router(routerUrl), {
    token: serverKey.token,
    peerId: instanceId,
  });
  serverMesh.mount(agentsSvc, sessionsSvc, { instanceId });
  runningServer = await serverMesh.startServing();

  await writeFile(
    path.join(endpointsDir, `${instanceId}.json`),
    JSON.stringify({
      v: 1,
      protocol: "meshcall",
      instance_id: instanceId,
      pid: process.pid,
      started_at: new Date().toISOString(),
      router_url: routerUrl,
      services: [AAP_MESHCALL_AGENTS_SERVICE, AAP_MESHCALL_SESSIONS_SERVICE],
      token: clientKey.token,
    }),
  );

  const conn = await connectDshBridge({ home });
  try {
    const { agents } = await conn.client.getAgents();
    assert.equal(agents.length, 1);
    assert.equal(agents[0]?.id, "dsh");

    const exitReasonPromise = new Promise<string>((resolve) => {
      conn.onExit(resolve);
    });

    await runningServer.close({ drain: false });
    runningServer = undefined;
    await serverMesh.close();
    serverMesh = undefined;
    await router.stop();
    routerStopped = true;

    const reason = await exitReasonPromise;
    assert.match(reason, /disconnected|exited/i);
  } finally {
    await conn.close();
  }
});

async function startTestDshRouter(home: string, instanceId: string): Promise<{
  routerUrl: string;
  token: string;
  stop: () => Promise<void>;
}> {
  const serverKey = generateApiKey("server");
  const clientKey = generateApiKey("client");
  const authPath = path.join(home, `router-auth-${instanceId}.json`);
  await writeFile(
    authPath,
    JSON.stringify({
      api_keys: [
        {
          id: serverKey.id,
          key_hash: serverKey.keyHash,
          roles: ["server"],
          register: [AAP_MESHCALL_AGENTS_SERVICE, AAP_MESHCALL_SESSIONS_SERVICE],
          instance_ids: [instanceId],
        },
        {
          id: clientKey.id,
          key_hash: clientKey.keyHash,
          roles: ["client"],
          call: [`${AAP_MESHCALL_AGENTS_SERVICE}/*`, `${AAP_MESHCALL_SESSIONS_SERVICE}/*`, "meshcall.router.v1.Registry/*"],
        },
      ],
    }),
    { mode: 0o600 },
  );

  const router = await LocalRouter.start({
    host: "127.0.0.1",
    port: 0,
    authFile: authPath,
    binaryPath: findRouterBinary(),
  });
  const [agentsSvc, sessionsSvc] = createAapMeshServices(minimalAapHandler("dsh"));
  const serverMesh = new Mesh(new Router(router.url), {
    token: serverKey.token,
    peerId: instanceId,
  });
  serverMesh.mount(agentsSvc, sessionsSvc, { instanceId });
  const runningServer = await serverMesh.startServing();
  return {
    routerUrl: router.url,
    token: clientKey.token,
    stop: async () => {
      await runningServer.close({ drain: false }).catch(() => undefined);
      await serverMesh.close().catch(() => undefined);
      await router.stop().catch(() => undefined);
    },
  };
}

test("connectDshBridge auto-starts DSH via bin/dsh-agent-bridge.json --ensure-started when no endpoint is running", { timeout: 30_000 }, async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "aa-dsh-autostart-"));
  const instanceId = "autostart-instance";
  const server = await startTestDshRouter(home, instanceId);
  t.after(async () => {
    await server.stop();
    await rm(home, { recursive: true, force: true });
  });

  await mkdir(path.join(home, "endpoints"), { recursive: true });
  await mkdir(path.join(home, "bin"), { recursive: true });
  await writeFile(
    path.join(home, "startup.json"),
    JSON.stringify({ enabled: true, mode: "desktop", timeoutSeconds: 30, profile: "" }),
  );

  const endpointPayload = JSON.stringify({
    v: 1,
    protocol: "meshcall",
    instance_id: instanceId,
    pid: process.pid,
    started_at: new Date().toISOString(),
    router_url: server.routerUrl,
    services: [AAP_MESHCALL_AGENTS_SERVICE, AAP_MESHCALL_SESSIONS_SERVICE],
    token: server.token,
  });
  const launcherScriptPath = path.join(home, "fake-launcher.mjs");
  await writeFile(
    launcherScriptPath,
    [
      "import { writeFileSync } from 'node:fs';",
      "import path from 'node:path';",
      "const args = process.argv.slice(2);",
      "if (!args.includes('--ensure-started')) { console.error('missing --ensure-started'); process.exit(2); }",
      "const homeIdx = args.lastIndexOf('--home');",
      "const home = homeIdx >= 0 ? args[homeIdx + 1] : '';",
      "if (!home) { console.error('missing --home'); process.exit(2); }",
      "process.stderr.write('dsh-agent-bridge: booting DSH...\\n');",
      `writeFileSync(path.join(home, 'endpoints', '${instanceId}.json'), ${JSON.stringify(endpointPayload)});`,
      `process.stdout.write(JSON.stringify({ instanceId: '${instanceId}' }) + '\\n');`,
    ].join("\n"),
  );
  await writeFile(
    path.join(home, "bin", "dsh-agent-bridge.json"),
    JSON.stringify({
      version: 1,
      command: process.execPath,
      args: [launcherScriptPath],
      env: {},
    }),
  );

  const stderrLines: string[] = [];
  const conn = await connectDshBridge({
    home,
    onStderr: (line) => stderrLines.push(line),
  });
  try {
    assert.equal(conn.instanceId, instanceId);
    const { agents } = await conn.client.getAgents();
    assert.equal(agents.length, 1);
    assert.ok(stderrLines.some((line) => line.includes("booting DSH...")));
  } finally {
    await conn.close();
  }
});

test("connectDshBridge does not spawn launcher when startup.json has enabled=false", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "aa-dsh-disabled-"));
  t.after(async () => {
    await rm(home, { recursive: true, force: true });
  });

  await mkdir(path.join(home, "endpoints"), { recursive: true });
  await mkdir(path.join(home, "bin"), { recursive: true });
  await writeFile(
    path.join(home, "startup.json"),
    JSON.stringify({ enabled: false, mode: "desktop", timeoutSeconds: 30, profile: "" }),
  );
  const markerPath = path.join(home, "spawned.txt");
  const launcherScriptPath = path.join(home, "should-not-run.mjs");
  await writeFile(
    launcherScriptPath,
    `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(markerPath)}, 'ran');`,
  );
  await writeFile(
    path.join(home, "bin", "dsh-agent-bridge.json"),
    JSON.stringify({ version: 1, command: process.execPath, args: [launcherScriptPath], env: {} }),
  );

  await assert.rejects(
    connectDshBridge({ home }),
    (err: unknown) => {
      assert.ok(err instanceof AapError);
      assert.match(err.message, /No running DSH instance found/);
      return true;
    },
  );
  await assert.rejects(readFile(markerPath), /ENOENT/);
});

test("connectDshBridge surfaces launcher stderr message when auto-start fails", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "aa-dsh-fail-"));
  t.after(async () => {
    await rm(home, { recursive: true, force: true });
  });

  await mkdir(path.join(home, "endpoints"), { recursive: true });
  await mkdir(path.join(home, "bin"), { recursive: true });
  await writeFile(
    path.join(home, "startup.json"),
    JSON.stringify({ enabled: true, mode: "desktop", timeoutSeconds: 30, profile: "" }),
  );
  const launcherScriptPath = path.join(home, "fail-launcher.mjs");
  await writeFile(
    launcherScriptPath,
    "process.stderr.write('dsh-agent-bridge: 无法启动 DeepSeek Harness：mock failure\\n'); process.exit(1);",
  );
  await writeFile(
    path.join(home, "bin", "dsh-agent-bridge.json"),
    JSON.stringify({ version: 1, command: process.execPath, args: [launcherScriptPath], env: {} }),
  );

  await assert.rejects(
    connectDshBridge({ home }),
    (err: unknown) => {
      assert.ok(err instanceof AapError);
      assert.equal(err.code, "internal");
      assert.match(err.message, /无法启动 DeepSeek Harness：mock failure/);
      return true;
    },
  );
});

test("connectDshBridge aborts and kills in-flight launcher child when signal aborts", { timeout: 15_000 }, async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "aa-dsh-abort-"));
  t.after(async () => {
    await rm(home, { recursive: true, force: true });
  });

  await mkdir(path.join(home, "endpoints"), { recursive: true });
  await mkdir(path.join(home, "bin"), { recursive: true });
  await writeFile(
    path.join(home, "startup.json"),
    JSON.stringify({ enabled: true, mode: "desktop", timeoutSeconds: 30, profile: "" }),
  );
  const pidPath = path.join(home, "launcher.pid");
  const launcherScriptPath = path.join(home, "slow-launcher.mjs");
  await writeFile(
    launcherScriptPath,
    `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(pidPath)}, String(process.pid)); setInterval(() => {}, 1000);`,
  );
  await writeFile(
    path.join(home, "bin", "dsh-agent-bridge.json"),
    JSON.stringify({ version: 1, command: process.execPath, args: [launcherScriptPath], env: {} }),
  );

  const ac = new AbortController();
  const promise = connectDshBridge({ home, signal: ac.signal });

  // Wait for launcher to write its pid file before aborting.
  let childPid = 0;
  for (let i = 0; i < 100; i++) {
    try {
      childPid = Number((await readFile(pidPath, "utf8")).trim());
      if (childPid > 0) break;
    } catch {
      // Wait for spawn.
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(childPid > 0, "launcher process should have spawned");

  ac.abort();
  await assert.rejects(
    promise,
    (err: unknown) => {
      assert.ok(err instanceof AapError);
      assert.equal(err.code, "cancelled");
      return true;
    },
  );

  // Confirm child process terminates promptly.
  let exited = false;
  for (let i = 0; i < 50; i++) {
    try {
      process.kill(childPid, 0);
    } catch {
      exited = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(exited, true, "aborted launcher child should exit");
});

test("connectDshBridge prefers endpoint matching startup.json defaultApp over newer non-matching endpoint", { timeout: 30_000 }, async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "aa-dsh-defaultapp-"));
  const preferredId = "preferred-app-instance";
  const newerOtherId = "newer-other-instance";
  const preferredServer = await startTestDshRouter(home, preferredId);
  const otherServer = await startTestDshRouter(home, newerOtherId);
  t.after(async () => {
    await preferredServer.stop();
    await otherServer.stop();
    await rm(home, { recursive: true, force: true });
  });

  await mkdir(path.join(home, "endpoints"), { recursive: true });
  await writeFile(
    path.join(home, "startup.json"),
    JSON.stringify({
      enabled: true,
      mode: "desktop",
      timeoutSeconds: 30,
      profile: "",
      defaultApp: "1fcb5d941778fcee77e5e5bd",
    }),
  );
  await writeFile(
    path.join(home, "endpoints", `${preferredId}.json`),
    JSON.stringify({
      v: 1,
      protocol: "meshcall",
      instance_id: preferredId,
      pid: process.pid,
      started_at: "2026-12-06T10:00:00.000Z",
      router_url: preferredServer.routerUrl,
      services: [AAP_MESHCALL_AGENTS_SERVICE, AAP_MESHCALL_SESSIONS_SERVICE],
      token: preferredServer.token,
      application: { id: "1fcb5d941778fcee77e5e5bd" },
    }),
  );
  await writeFile(
    path.join(home, "endpoints", `${newerOtherId}.json`),
    JSON.stringify({
      v: 1,
      protocol: "meshcall",
      instance_id: newerOtherId,
      pid: process.pid,
      started_at: "2026-12-06T12:00:00.000Z",
      router_url: otherServer.routerUrl,
      services: [AAP_MESHCALL_AGENTS_SERVICE, AAP_MESHCALL_SESSIONS_SERVICE],
      token: otherServer.token,
      application: { id: "aaaaaaaaaaaaaaaaaaaaaaaa" },
    }),
  );

  const conn = await connectDshBridge({ home });
  try {
    assert.equal(conn.instanceId, preferredId);
  } finally {
    await conn.close();
  }
});

test("connectDshBridge respects --no-start in args even when startup.json enables auto-start", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "aa-dsh-nostart-"));
  t.after(async () => {
    await rm(home, { recursive: true, force: true });
  });
  await mkdir(path.join(home, "endpoints"), { recursive: true });
  await mkdir(path.join(home, "bin"), { recursive: true });
  await writeFile(
    path.join(home, "startup.json"),
    JSON.stringify({ enabled: true, mode: "desktop", timeoutSeconds: 30, profile: "" }),
  );
  const markerPath = path.join(home, "spawned.txt");
  const launcherScriptPath = path.join(home, "should-not-run.mjs");
  await writeFile(
    launcherScriptPath,
    `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(markerPath)}, 'ran');`,
  );
  await writeFile(
    path.join(home, "bin", "dsh-agent-bridge.json"),
    JSON.stringify({ version: 1, command: process.execPath, args: [launcherScriptPath], env: {} }),
  );

  await assert.rejects(
    connectDshBridge({ home, args: ["--no-start"] }),
    (err: unknown) => {
      assert.ok(err instanceof AapError);
      assert.match(err.message, /No running DSH instance found/);
      return true;
    },
  );
  await assert.rejects(readFile(markerPath), /ENOENT/);
});

test("connectDshBridge honors --app for live endpoint selection and forwards --app to --ensure-started", { timeout: 30_000 }, async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "aa-dsh-app-arg-"));
  const targetAppId = "1fcb5d941778fcee77e5e5bd";
  const otherAppId = "3a950a4f251bde95b81a2642";
  const targetInstanceId = "app-target-instance";
  const newerOtherInstanceId = "app-other-instance";
  const targetServer = await startTestDshRouter(home, targetInstanceId);
  const otherServer = await startTestDshRouter(home, newerOtherInstanceId);
  t.after(async () => {
    await targetServer.stop();
    await otherServer.stop();
    await rm(home, { recursive: true, force: true });
  });

  await mkdir(path.join(home, "endpoints"), { recursive: true });
  await mkdir(path.join(home, "bin"), { recursive: true });
  await writeFile(
    path.join(home, "startup.json"),
    JSON.stringify({ enabled: true, mode: "desktop", timeoutSeconds: 30, profile: "", defaultApp: otherAppId }),
  );
  await writeFile(
    path.join(home, "endpoints", `${newerOtherInstanceId}.json`),
    JSON.stringify({
      v: 1,
      protocol: "meshcall",
      instance_id: newerOtherInstanceId,
      pid: process.pid,
      started_at: "2026-12-06T12:00:00.000Z",
      router_url: otherServer.routerUrl,
      services: [AAP_MESHCALL_AGENTS_SERVICE, AAP_MESHCALL_SESSIONS_SERVICE],
      token: otherServer.token,
      application: { id: otherAppId, kind: "next" },
    }),
  );

  // 1. When target app has no live endpoint yet, auto-start must run with `--app <targetAppId>` forwarded.
  const targetPayload = JSON.stringify({
    v: 1,
    protocol: "meshcall",
    instance_id: targetInstanceId,
    pid: process.pid,
    started_at: "2026-12-06T10:00:00.000Z",
    router_url: targetServer.routerUrl,
    services: [AAP_MESHCALL_AGENTS_SERVICE, AAP_MESHCALL_SESSIONS_SERVICE],
    token: targetServer.token,
    application: { id: targetAppId, kind: "official" },
  });
  const launcherScriptPath = path.join(home, "app-launcher.mjs");
  await writeFile(
    launcherScriptPath,
    [
      "import { writeFileSync } from 'node:fs';",
      "import path from 'node:path';",
      "const args = process.argv.slice(2);",
      `const appIdx = args.indexOf('--app'); if (appIdx < 0 || args[appIdx + 1] !== '${targetAppId}') { console.error('missing --app'); process.exit(2); }`,
      "const home = args[args.lastIndexOf('--home') + 1];",
      `writeFileSync(path.join(home, 'endpoints', '${targetInstanceId}.json'), ${JSON.stringify(targetPayload)});`,
      `process.stdout.write(JSON.stringify({ instanceId: '${targetInstanceId}' }) + '\\n');`,
    ].join("\n"),
  );
  await writeFile(
    path.join(home, "bin", "dsh-agent-bridge.json"),
    JSON.stringify({ version: 1, command: process.execPath, args: [launcherScriptPath], env: {} }),
  );

  const startedConn = await connectDshBridge({ home, args: ["--app", targetAppId] });
  try {
    assert.equal(startedConn.instanceId, targetInstanceId);
  } finally {
    await startedConn.close();
  }

  // 2. When both are live, `--app official` still picks targetAppId even though otherAppId is newer and defaultApp.
  const liveConn = await connectDshBridge({ home, args: ["--app", "official"] });
  try {
    assert.equal(liveConn.instanceId, targetInstanceId);
  } finally {
    await liveConn.close();
  }
});

test("connectDshBridge honors --instance prefix strictly without auto-starting", { timeout: 30_000 }, async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "aa-dsh-instance-"));
  const instanceId = "inst-abc12345";
  const otherId = "inst-zzz99999";
  const server = await startTestDshRouter(home, instanceId);
  const otherServer = await startTestDshRouter(home, otherId);
  t.after(async () => {
    await server.stop();
    await otherServer.stop();
    await rm(home, { recursive: true, force: true });
  });

  await mkdir(path.join(home, "endpoints"), { recursive: true });
  await mkdir(path.join(home, "bin"), { recursive: true });
  await writeFile(
    path.join(home, "endpoints", `${instanceId}.json`),
    JSON.stringify({
      v: 1,
      protocol: "meshcall",
      instance_id: instanceId,
      pid: process.pid,
      started_at: "2026-12-06T10:00:00.000Z",
      router_url: server.routerUrl,
      services: [AAP_MESHCALL_AGENTS_SERVICE, AAP_MESHCALL_SESSIONS_SERVICE],
      token: server.token,
    }),
  );
  await writeFile(
    path.join(home, "endpoints", `${otherId}.json`),
    JSON.stringify({
      v: 1,
      protocol: "meshcall",
      instance_id: otherId,
      pid: process.pid,
      started_at: "2026-12-06T12:00:00.000Z",
      router_url: otherServer.routerUrl,
      services: [AAP_MESHCALL_AGENTS_SERVICE, AAP_MESHCALL_SESSIONS_SERVICE],
      token: otherServer.token,
    }),
  );
  const markerPath = path.join(home, "spawned.txt");
  const launcherScriptPath = path.join(home, "should-not-run.mjs");
  await writeFile(
    launcherScriptPath,
    `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(markerPath)}, 'ran');`,
  );
  await writeFile(
    path.join(home, "bin", "dsh-agent-bridge.json"),
    JSON.stringify({ version: 1, command: process.execPath, args: [launcherScriptPath], env: {} }),
  );

  const conn = await connectDshBridge({ home, args: ["--instance", "inst-abc"] });
  try {
    assert.equal(conn.instanceId, instanceId);
  } finally {
    await conn.close();
  }

  await assert.rejects(
    connectDshBridge({ home, args: ["--instance", "inst-missing"] }),
    /No running DSH instance matching 'inst-missing' found/,
  );
  await assert.rejects(readFile(markerPath), /ENOENT/);
});

test("parseDshBridgeArgs & resolveDshStartupTimeoutMs honor --home and --start-timeout", async (t) => {
  const defaultHome = await mkdtemp(path.join(os.tmpdir(), "aa-dsh-defhome-"));
  const customHome = await mkdtemp(path.join(os.tmpdir(), "aa-dsh-custhome-"));
  t.after(async () => {
    await rm(defaultHome, { recursive: true, force: true });
    await rm(customHome, { recursive: true, force: true });
  });
  await writeFile(
    path.join(defaultHome, "startup.json"),
    JSON.stringify({ enabled: true, mode: "desktop", timeoutSeconds: 90, profile: "" }),
  );
  await writeFile(
    path.join(customHome, "startup.json"),
    JSON.stringify({ enabled: false, mode: "desktop", timeoutSeconds: 90, profile: "" }),
  );

  const parsed = parseDshBridgeArgs(["--home", customHome, "--start-timeout=120", "--app", "official", "--check"]);
  assert.equal(parsed.home, customHome);
  assert.equal(parsed.startTimeoutSeconds, 120);
  assert.equal(parsed.app, "official");
  assert.deepEqual(parsed.forwardArgs, ["--start-timeout", "120", "--app", "official"]);

  assert.equal(await resolveDshStartupTimeoutMs(defaultHome, 60_000, ["--start-timeout", "120"]), 135_000);
  assert.equal(await resolveDshStartupTimeoutMs(defaultHome, 60_000, ["--no-start"]), 60_000);
  assert.equal(await resolveDshStartupTimeoutMs(defaultHome, 60_000, ["--home", customHome]), 60_000);
});

test("connectDshBridge uses custom command override instead of bin/dsh-agent-bridge.json", { timeout: 30_000 }, async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "aa-dsh-cmd-"));
  const instanceId = "custom-cmd-instance";
  const server = await startTestDshRouter(home, instanceId);
  t.after(async () => {
    await server.stop();
    await rm(home, { recursive: true, force: true });
  });

  await mkdir(path.join(home, "endpoints"), { recursive: true });
  await mkdir(path.join(home, "bin"), { recursive: true });
  await writeFile(
    path.join(home, "startup.json"),
    JSON.stringify({ enabled: true, mode: "desktop", timeoutSeconds: 30, profile: "" }),
  );
  const endpointPayload = JSON.stringify({
    v: 1,
    protocol: "meshcall",
    instance_id: instanceId,
    pid: process.pid,
    started_at: new Date().toISOString(),
    router_url: server.routerUrl,
    services: [AAP_MESHCALL_AGENTS_SERVICE, AAP_MESHCALL_SESSIONS_SERVICE],
    token: server.token,
  });
  const customBin = path.join(home, "custom-bridge.mjs");
  await writeFile(
    customBin,
    [
      `#!${process.execPath}`,
      "import { writeFileSync } from 'node:fs';",
      "import path from 'node:path';",
      "const args = process.argv.slice(2);",
      "if (!args.includes('--ensure-started')) process.exit(2);",
      "const home = args[args.lastIndexOf('--home') + 1];",
      `writeFileSync(path.join(home, 'endpoints', '${instanceId}.json'), ${JSON.stringify(endpointPayload)});`,
      `process.stdout.write(JSON.stringify({ instanceId: '${instanceId}' }) + '\\n');`,
    ].join("\n"),
    { mode: 0o755 },
  );
  // bin/dsh-agent-bridge.json intentionally points to non-existent binary so only custom command succeeds.
  await writeFile(
    path.join(home, "bin", "dsh-agent-bridge.json"),
    JSON.stringify({ version: 1, command: "/nonexistent/dsh-launcher", args: [], env: {} }),
  );

  const conn = await connectDshBridge({ home, command: customBin });
  try {
    assert.equal(conn.instanceId, instanceId);
  } finally {
    await conn.close();
  }
});

test("resolveSpawnCommand wraps Windows .cmd/.bat launchers with cmd.exe", () => {
  assert.deepEqual(resolveSpawnCommand("/usr/bin/dsh", ["--check"], {}, "darwin"), {
    file: "/usr/bin/dsh",
    args: ["--check"],
    windowsVerbatimArguments: false,
  });
  assert.deepEqual(resolveSpawnCommand("C:\\bin\\dsh.exe", ["--check"], {}, "win32"), {
    file: "C:\\bin\\dsh.exe",
    args: ["--check"],
    windowsVerbatimArguments: false,
  });
  const batch = resolveSpawnCommand(
    "C:\\Users\\My Name\\dsh-agent-bridge.cmd",
    ["--home", "C:\\Data Dir\\dsh", "--check"],
    { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
    "win32",
  );
  assert.equal(batch.file, "C:\\Windows\\System32\\cmd.exe");
  assert.equal(batch.windowsVerbatimArguments, true);
  assert.deepEqual(batch.args, [
    "/d",
    "/s",
    "/c",
    '""C:\\Users\\My Name\\dsh-agent-bridge.cmd" --home "C:\\Data Dir\\dsh" --check"',
  ]);
});

test("resolveSpawnCommand unwraps Windows pass-through .cmd shims pointing to native .exe directly without cmd.exe", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "aa-resolve-spawn-exe-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const targetExe = path.join(dir, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
  await mkdir(path.dirname(targetExe), { recursive: true });
  await writeFile(targetExe, "MZ-stub");
  const shimCmd = path.join(dir, "claude.cmd");
  await writeFile(
    shimCmd,
    [
      "@ECHO off",
      "GOTO start",
      ":find_dp0",
      "SET dp0=%~dp0",
      "EXIT /b",
      ":start",
      "SETLOCAL",
      "CALL :find_dp0",
      '"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*',
      "",
    ].join("\r\n"),
  );
  assert.deepEqual(resolveSpawnCommand(shimCmd, ["--version"], {}, "win32"), {
    file: targetExe,
    args: ["--version"],
    windowsVerbatimArguments: false,
  });
});

test("parseDshBridgeArgs validates --protocol values", () => {
  assert.deepEqual(parseDshBridgeArgs(["--protocol", "auto"]).forwardArgs, ["--protocol", "auto"]);
  assert.deepEqual(parseDshBridgeArgs(["--protocol=AAP"]).forwardArgs, ["--protocol", "aap"]);
  assert.throws(
    () => parseDshBridgeArgs(["--protocol", "acp"]),
    (err) => err instanceof AapError && err.code === "invalid_argument",
  );
  assert.throws(
    () => parseDshBridgeArgs(["--protocol", "unknown"]),
    (err) => err instanceof AapError && err.code === "invalid_argument",
  );
});

test("DshAgentAdapter.connect implements AapHandler and fires onExit when router stops", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "aa-dsh-adapter-"));
  const instanceId = "adapter-instance";
  const server = await startTestDshRouter(home, instanceId);
  t.after(async () => {
    await server.stop().catch(() => undefined);
    await rm(home, { recursive: true, force: true });
  });

  await mkdir(path.join(home, "endpoints"), { recursive: true });
  await writeFile(
    path.join(home, "endpoints", `${instanceId}.json`),
    JSON.stringify({
      v: 1,
      protocol: "meshcall",
      instance_id: instanceId,
      pid: process.pid,
      started_at: new Date().toISOString(),
      router_url: server.routerUrl,
      services: [AAP_MESHCALL_AGENTS_SERVICE, AAP_MESHCALL_SESSIONS_SERVICE],
      token: server.token,
    }),
  );

  let resolveExit!: (reason: string) => void;
  const exitReason = new Promise<string>((resolve) => {
    resolveExit = resolve;
  });
  const adapter = await DshAgentAdapter.connect({ home, onExit: resolveExit });
  try {
    assert.equal(adapter.instanceId, instanceId);
    const res = await adapter.getAgents({}, {});
    assert.equal(res.agents[0]?.id, "dsh");
    await server.stop();
    const reason = await exitReason;
    assert.match(reason, /disconnected|exited/i);
  } finally {
    await adapter.close();
  }
});

test("ensureDshStarted escalates SIGTERM to SIGKILL when launcher ignores SIGTERM", { timeout: 10_000 }, async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "aa-dsh-sigkill-"));
  let childPid: number | undefined;
  t.after(async () => {
    if (childPid) {
      try {
        process.kill(childPid, "SIGKILL");
      } catch {
        // Already dead.
      }
    }
    await rm(home, { recursive: true, force: true });
  });

  await mkdir(path.join(home, "endpoints"), { recursive: true });
  await mkdir(path.join(home, "bin"), { recursive: true });
  await writeFile(
    path.join(home, "startup.json"),
    JSON.stringify({ enabled: true, mode: "desktop", timeoutSeconds: 30, profile: "" }),
  );
  const pidFile = path.join(home, "child.pid");
  const launcherScriptPath = path.join(home, "trap-sigterm.mjs");
  await writeFile(
    launcherScriptPath,
    [
      "import { writeFileSync } from 'node:fs';",
      "process.on('SIGTERM', () => {});",
      `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
      "setInterval(() => {}, 10_000);",
    ].join("\n"),
  );
  await writeFile(
    path.join(home, "bin", "dsh-agent-bridge.json"),
    JSON.stringify({ version: 1, command: process.execPath, args: [launcherScriptPath], env: {} }),
  );

  const ac = new AbortController();
  const connectPromise = connectDshBridge({ home, killGraceMs: 150, signal: ac.signal });

  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    try {
      const raw = (await readFile(pidFile, "utf8")).trim();
      if (raw) {
        childPid = Number(raw);
        break;
      }
    } catch {
      // Wait for child to write pidFile.
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(childPid && Number.isInteger(childPid), "child should have written its PID");

  ac.abort();
  await assert.rejects(connectPromise, (err) => err instanceof AapError && err.code === "cancelled");

  const killDeadline = Date.now() + 3_000;
  let dead = false;
  while (Date.now() < killDeadline) {
    try {
      process.kill(childPid, 0);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ESRCH") {
        dead = true;
        break;
      }
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(dead, true, "child process ignoring SIGTERM should be terminated via SIGKILL");
});

test("AgentProcess honors factory.resolveStartupTimeoutMs unless startupTimeoutMs is explicit", async () => {
  const seenTimeouts: number[] = [];
  const makeFactory = (): AgentHandlerFactory => {
    const fn: AgentHandlerFactory = async ({ signal }) => {
      await new Promise<void>((resolve) => {
        signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return {
        handler: minimalAapHandler("dsh"),
        close: async () => undefined,
        onExit: () => () => undefined,
      };
    };
    fn.resolveStartupTimeoutMs = async (_spec, defaultMs) => {
      seenTimeouts.push(defaultMs);
      return 30;
    };
    return fn;
  };

  const resolvedSpec = resolveAgentLaunchSpec({
    agentId: "dsh",
    catalog: AGENT_CATALOG,
    config: null,
    custom: null,
    program: "/tmp/dsh-agent-bridge",
  });
  assert.equal(resolvedSpec.ok, true);
  if (!resolvedSpec.ok) return;

  const implicitProc = new AgentProcess({
    agentId: "dsh",
    title: "DSH",
    factory: makeFactory(),
    defaultCwd: os.tmpdir(),
  });
  await assert.rejects(implicitProc.start(resolvedSpec.spec), /did not finish starting/);
  assert.deepEqual(seenTimeouts, [60_000]);

  const explicitProc = new AgentProcess({
    agentId: "dsh",
    title: "DSH",
    factory: makeFactory(),
    defaultCwd: os.tmpdir(),
    startupTimeoutMs: 40,
  });
  await assert.rejects(explicitProc.start(resolvedSpec.spec), /did not finish starting/);
  assert.deepEqual(seenTimeouts, [60_000]);
});

test("probeDshBridgeInstallation validates proof files, rejects stale launchers, and recognizes live endpoints", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "aa-dsh-install-probe-"));
  const home = path.join(root, "dsh-agent-bridge");
  const binDir = path.join(home, "bin");
  const endpointsDir = path.join(home, "endpoints");
  await mkdir(binDir, { recursive: true });
  await mkdir(endpointsDir, { recursive: true });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  // 1. Empty home -> missing_proof
  const empty = await probeDshBridgeInstallation({ home });
  assert.equal(empty.path, undefined);
  assert.equal(empty.reason, "missing_proof");

  // 2. Stale launcher shell script alone (without dsh-agent-bridge.json) -> still rejected as missing_proof
  const launcherFile = path.join(binDir, process.platform === "win32" ? "dsh-agent-bridge.cmd" : "dsh-agent-bridge");
  await writeFile(launcherFile, "#!/bin/sh\necho stale\n");
  if (process.platform !== "win32") await chmod(launcherFile, 0o755);
  const staleScriptOnly = await probeDshBridgeInstallation({ home });
  assert.equal(staleScriptOnly.path, undefined);
  assert.equal(staleScriptOnly.reason, "missing_proof");

  // 3. Malformed dsh-agent-bridge.json -> invalid_launch_info
  const infoPath = path.join(binDir, "dsh-agent-bridge.json");
  await writeFile(infoPath, "{broken-json");
  const malformed = await probeDshBridgeInstallation({ home });
  assert.equal(malformed.path, undefined);
  assert.equal(malformed.reason, "invalid_launch_info");

  // 4. Schema valid but missing plugin script (args[0]) -> missing_plugin_script
  const missingScript = path.join(root, "deleted-stdio.mjs");
  await writeFile(
    infoPath,
    JSON.stringify({ version: 1, command: process.execPath, args: [missingScript, "--home", home], env: {} }),
  );
  const missingScriptProbe = await probeDshBridgeInstallation({ home });
  assert.equal(missingScriptProbe.path, undefined);
  assert.equal(missingScriptProbe.reason, "missing_plugin_script");

  // 5. Script exists, but DSH runtime command was removed -> missing_runtime
  const realScript = path.join(root, "stdio.mjs");
  await writeFile(
    realScript,
    "if (process.argv.includes('--version')) { process.stdout.write('1.1.0\\n'); process.exit(0); }\n",
  );
  await writeFile(
    infoPath,
    JSON.stringify({ version: 1, command: path.join(root, "missing-dsh-binary"), args: [realScript], env: {} }),
  );
  const missingRuntimeProbe = await probeDshBridgeInstallation({ home });
  assert.equal(missingRuntimeProbe.path, undefined);
  assert.equal(missingRuntimeProbe.reason, "missing_runtime");

  // 6. Both runtime and plugin script exist -> valid_launch_info with parsed version
  await writeFile(
    infoPath,
    JSON.stringify({ version: 1, command: process.execPath, args: [realScript, "--home", home], env: {} }),
  );
  const validProbe = await probeDshBridgeInstallation({ home });
  assert.equal(validProbe.path, launcherFile);
  assert.equal(validProbe.version, "1.1.0");
  assert.equal(validProbe.reason, "valid_launch_info");

  // 7. Integration with scanAgents(catalog: [dsh]) via DSH_AGENT_BRIDGE_HOME
  const cacheDir = path.join(root, "cache");
  await mkdir(cacheDir, { recursive: true });
  const cacheDb = new CacheDb(cacheDir);
  t.after(() => cacheDb.close());
  const dshCatalog = [findCatalogAgent(AGENT_CATALOG, "dsh")!];

  const scannedValid = await scanAgents({
    catalog: dshCatalog,
    customAgents: [],
    cacheDb,
    forceRefresh: true,
    env: { ...process.env, DSH_AGENT_BRIDGE_HOME: home },
  });
  assert.equal(scannedValid[0]?.installed, true);
  assert.equal(scannedValid[0]?.version, "1.1.0");
  assert.equal(scannedValid[0]?.program, launcherFile);

  // Removing the plugin script makes scanAgents report installed: false even while launcherFile remains.
  await rm(realScript, { force: true });
  const scannedBroken = await scanAgents({
    catalog: dshCatalog,
    customAgents: [],
    cacheDb,
    forceRefresh: true,
    env: { ...process.env, DSH_AGENT_BRIDGE_HOME: home },
  });
  assert.equal(scannedBroken[0]?.installed, false);
  assert.equal(scannedBroken[0]?.program, null);

  // 8. Live AAP endpoint record proves installation even without a valid dsh-agent-bridge.json
  await rm(infoPath, { force: true });
  await writeFile(
    path.join(endpointsDir, "live-instance.json"),
    JSON.stringify({
      v: 1,
      protocol: "meshcall",
      instance_id: "live-instance",
      pid: process.pid,
      started_at: new Date().toISOString(),
      router_url: "ws://127.0.0.1:45555",
      services: [AAP_MESHCALL_AGENTS_SERVICE, AAP_MESHCALL_SESSIONS_SERVICE],
      token: "mk_test_secret",
      bridge_version: "1.1.0",
    }),
  );
  const liveProbe = await probeDshBridgeInstallation({ home });
  assert.equal(liveProbe.path, launcherFile);
  assert.equal(liveProbe.version, "1.1.0");
  assert.equal(liveProbe.reason, "live_endpoint");

  // Dead PID endpoint record does NOT count as live proof.
  await writeFile(
    path.join(endpointsDir, "live-instance.json"),
    JSON.stringify({
      v: 1,
      protocol: "meshcall",
      instance_id: "live-instance",
      pid: 999_999_999,
      started_at: new Date().toISOString(),
      router_url: "ws://127.0.0.1:45555",
      services: [AAP_MESHCALL_AGENTS_SERVICE, AAP_MESHCALL_SESSIONS_SERVICE],
      token: "mk_test_secret",
      bridge_version: "1.1.0",
    }),
  );
  const deadEndpointProbe = await probeDshBridgeInstallation({ home });
  assert.equal(deadEndpointProbe.path, undefined);
  assert.equal(deadEndpointProbe.reason, "missing_proof");
});

test("DshAgentAdapter gracefully falls back on legacy DSH lacking get_commands/get_slots/watch_slots without premature EOF", { timeout: 30_000 }, async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "aa-dsh-legacy-slots-"));
  const instanceId = "legacy-dsh-instance";
  const serverKey = generateApiKey("server");
  const clientKey = generateApiKey("client");
  const authPath = path.join(home, "router-auth.json");
  const endpointsDir = path.join(home, "endpoints");
  await mkdir(endpointsDir, { recursive: true });
  await writeFile(
    authPath,
    JSON.stringify({
      api_keys: [
        {
          id: serverKey.id,
          key_hash: serverKey.keyHash,
          roles: ["server"],
          register: [AAP_MESHCALL_AGENTS_SERVICE, AAP_MESHCALL_SESSIONS_SERVICE],
          instance_ids: [instanceId],
        },
        {
          id: clientKey.id,
          key_hash: clientKey.keyHash,
          roles: ["client"],
          call: [`${AAP_MESHCALL_AGENTS_SERVICE}/*`, `${AAP_MESHCALL_SESSIONS_SERVICE}/*`, "meshcall.router.v1.Registry/*"],
        },
      ],
    }),
    { mode: 0o600 },
  );

  // Legacy AAP Sessions service omitting `get_commands`, `get_slots`, and `watch_slots`
  // (reproducing dsh-agent-bridge v1.1.0 returning `Unknown method aap.v1.Sessions.watch_slots`).
  const legacySession = {
    id: "s1",
    agent: { id: "dsh", title: "DSH" },
    cwd: home,
    title: "Legacy DSH Session",
    status: "idle",
    created_at: "2026-12-10T00:00:00Z",
    updated_at: "2026-12-10T00:00:00Z",
    turn_count: 1,
    capabilities: {
      send: cap(true, true),
      queue: cap(true, true),
      steer: cap(true, true),
      interrupt: cap(true, true),
      rename: cap(true, true),
      delete: cap(true, true),
      fork: cap(false, false),
      interact: cap(true, true),
      delete_session: cap(true, true),
      rename_session: cap(true, true),
      fork_session: cap(false, false),
      rewind: cap(false, false),
      run_command: cap(true, true),
      set_selections: cap(true, true),
      subagents: cap(true, true),
      slots: cap(true, true),
      input_text: cap(true, true),
      input_image: cap(false, false),
      input_audio: cap(false, false),
      input_file: cap(false, false),
      input_file_host_path: cap(false, false),
    },
    selections: [],
    commands: [
      { id: "compact", name: "compact", title: "Compact", description: "Compact context", execution: "immediate" },
    ],
  };
  const legacySlots = [
    { id: "sub1", kind: "timeline", role: "subagent", title: "Subagent", status: "completed", updated_at: "2026-12-10T00:00:00Z" },
    { id: "plan", kind: "document", role: "plan", title: "Plan", status: "ready", updated_at: "2026-12-10T00:00:00Z" },
  ];

  @service(AAP_MESHCALL_SESSIONS_SERVICE, { description: "Legacy AAP sessions test double", targeted: true })
  class LegacySessionsService {
    @method({ description: "Get session", request: z.object({ session_id: z.string() }), response: z.any() })
    async get_session() {
      return { session: legacySession };
    }

    @method({ description: "Get snapshot", request: z.object({ session_id: z.string(), max_turns: z.number().optional() }), response: z.any() })
    async get_snapshot() {
      return {
        session: legacySession,
        load: { state: "ready" },
        epoch: "ep_1",
        turns: [],
        has_more: false,
        queued: [],
        interactions: [],
        slots: legacySlots,
      };
    }
  }

  let router: LocalRouter | undefined;
  let serverMesh: Mesh | undefined;
  let runningServer: Awaited<ReturnType<Mesh["startServing"]>> | undefined;
  let adapter: DshAgentAdapter | undefined;
  t.after(async () => {
    await adapter?.close().catch(() => undefined);
    await runningServer?.close({ drain: false }).catch(() => undefined);
    await serverMesh?.close().catch(() => undefined);
    await router?.stop().catch(() => undefined);
    await rm(home, { recursive: true, force: true });
  });

  router = await LocalRouter.start({
    host: "127.0.0.1",
    port: 0,
    authFile: authPath,
    binaryPath: findRouterBinary(),
  });
  const [agentsSvc] = createAapMeshServices(minimalAapHandler("dsh"));
  serverMesh = new Mesh(new Router(router.url), { token: serverKey.token, peerId: instanceId });
  serverMesh.mount(agentsSvc, new LegacySessionsService(), { instanceId });
  runningServer = await serverMesh.startServing();

  await writeFile(
    path.join(endpointsDir, `${instanceId}.json`),
    JSON.stringify({
      v: 1,
      protocol: "meshcall",
      instance_id: instanceId,
      pid: process.pid,
      started_at: new Date().toISOString(),
      router_url: router.url,
      services: [AAP_MESHCALL_AGENTS_SERVICE, AAP_MESHCALL_SESSIONS_SERVICE],
      token: clientKey.token,
    }),
  );

  adapter = await DshAgentAdapter.connect({ home });

  const { commands } = await adapter.getCommands({ session_id: "s1" }, {});
  assert.deepEqual(commands.map((c) => c.id), ["compact"]);

  const { slots } = await adapter.getSlots({ session_id: "s1", kinds: ["document"] }, {});
  assert.deepEqual(slots.map((s) => s.id), ["plan"]);

  const ac = new AbortController();
  const iter = adapter
    .watchSlots({ session_id: "s1", kinds: ["document"] }, { signal: ac.signal })
    [Symbol.asyncIterator]();

  const first = await iter.next();
  assert.equal(first.done, false);
  assert.equal(first.value.type, "slots_snapshot");
  assert.deepEqual(first.value.slots.map((s) => s.id), ["plan"]);

  // Stream MUST remain open (no premature EOF that triggers web reconnect spinner loop).
  const secondPromise = iter.next();
  const raced = await Promise.race([
    secondPromise.then((res) => ({ kind: "settled" as const, res })),
    new Promise<{ kind: "still_open" }>((resolve) => {
      const timer = setTimeout(() => resolve({ kind: "still_open" }), 60);
      timer.unref?.();
    }),
  ]);
  assert.equal(raced.kind, "still_open", "watchSlots fallback must stay open until caller aborts");

  ac.abort();
  const afterAbort = await secondPromise;
  assert.equal(afterAbort.done, true);
});

test("DSH scan parity with custom --home / DSH_AGENT_BRIDGE_HOME, live-running protection, and fresh probe on restart (P1-14)", { timeout: 25_000 }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "aa-dsh-p1-14-"));
  const defaultEmptyHome = path.join(root, "empty-default-home");
  const customArgHome = path.join(root, "custom-arg-home");
  const customEnvHome = path.join(root, "custom-env-home");
  await mkdir(defaultEmptyHome, { recursive: true });
  await mkdir(path.join(customArgHome, "bin"), { recursive: true });
  await mkdir(path.join(customArgHome, "endpoints"), { recursive: true });
  await mkdir(path.join(customEnvHome, "bin"), { recursive: true });
  await mkdir(path.join(customEnvHome, "endpoints"), { recursive: true });

  const stateDir = path.join(root, "aa-state");
  await mkdir(stateDir, { recursive: true });
  const stateDb = new StateDb(stateDir);
  const cacheDb = new CacheDb(stateDir);
  let activeRouter: Awaited<ReturnType<typeof startTestDshRouter>> | undefined;
  t.after(async () => {
    await activeRouter?.stop().catch(() => undefined);
    cacheDb.close();
    stateDb.close();
    await rm(root, { recursive: true, force: true });
  });

  // 1. Custom `--home` in agent args AND `DSH_AGENT_BRIDGE_HOME` in agent env both resolve identically for scan & launch
  const fakeScript = path.join(root, "fake-dsh-stdio.mjs");
  await writeFile(fakeScript, "if (process.argv.includes('--version')) { process.stdout.write('1.2.3\\n'); }\n");
  await writeFile(
    path.join(customArgHome, "bin", "dsh-agent-bridge.json"),
    JSON.stringify({ version: 1, command: process.execPath, args: [fakeScript], env: {} }),
  );
  await writeFile(
    path.join(customEnvHome, "bin", "dsh-agent-bridge.json"),
    JSON.stringify({ version: 1, command: process.execPath, args: [fakeScript], env: {} }),
  );

  assert.equal(
    resolveEffectiveDshBridgeHome({
      args: ["--home", customArgHome],
      env: { DSH_AGENT_BRIDGE_HOME: defaultEmptyHome },
      agentEnv: { DSH_AGENT_BRIDGE_HOME: customEnvHome },
    }),
    customArgHome,
  );
  assert.equal(
    resolveEffectiveDshBridgeHome({
      env: { DSH_AGENT_BRIDGE_HOME: defaultEmptyHome },
      agentEnv: { DSH_AGENT_BRIDGE_HOME: customEnvHome },
    }),
    customEnvHome,
  );

  const dshCatalog = [findCatalogAgent(AGENT_CATALOG, "dsh")!];
  const hub = new MultiAgentAapHub({
    stateDb,
    cacheDb,
    dataDir: stateDir,
    catalog: dshCatalog,
    tickIntervalMs: 0,
    env: { ...process.env, HOME: defaultEmptyHome, DSH_AGENT_BRIDGE_HOME: defaultEmptyHome },
  });
  t.after(async () => {
    await hub.dispose();
  });

  // Configure `--home <customArgHome>` in agent_configs -> hub.scan discovers it even though default home is empty!
  stateDb.upsertAgentConfig("dsh", { enabled: true, args: ["--home", customArgHome], env: {} });
  const scanByArg = await hub.scan(true);
  assert.equal(scanByArg[0]?.installed, true);
  assert.equal(scanByArg[0]?.version, "1.2.3");

  // Switch to `DSH_AGENT_BRIDGE_HOME` in agent_configs.env -> hub.scan discovers customEnvHome!
  stateDb.upsertAgentConfig("dsh", { enabled: true, args: [], env: { DSH_AGENT_BRIDGE_HOME: customEnvHome } });
  const scanByEnv = await hub.scan(true);
  assert.equal(scanByEnv[0]?.installed, true);
  assert.equal(scanByEnv[0]?.version, "1.2.3");

  // 2. Plugin reload briefly hides discovery -> scan caches installed:false -> discovery returns -> restartAgent forces fresh probe & succeeds!
  await rm(path.join(customEnvHome, "bin", "dsh-agent-bridge.json"), { force: true });
  const staleScan = await hub.scan(true);
  assert.equal(staleScan[0]?.installed, false, "without proof or live endpoint, scan caches installed:false");

  // Now DSH plugin finishes reloading and writes a live endpoint file while the 30s scan cache still says installed:false!
  const instanceId = "dsh-reload-recover-1";
  activeRouter = await startTestDshRouter(customEnvHome, instanceId);
  const epPath = path.join(customEnvHome, "endpoints", `${instanceId}.json`);
  await writeFile(
    epPath,
    JSON.stringify({
      v: 1,
      protocol: "meshcall",
      instance_id: instanceId,
      pid: process.pid,
      started_at: new Date().toISOString(),
      router_url: activeRouter.routerUrl,
      services: [AAP_MESHCALL_AGENTS_SERVICE, AAP_MESHCALL_SESSIONS_SERVICE],
      token: activeRouter.token,
      bridge_version: "1.2.4",
    }),
  );

  const restarted = await hub.restartAgent("dsh");
  assert.equal(restarted.status, "running", `expected DSH restart to probe fresh discovery, got error=${restarted.last_error}`);

  // 3. While DSH runtime is connected & running, transient removal of discovery file MUST NOT misreport installed:false in scan!
  await rm(epPath, { force: true });
  const liveScan = await hub.scan(true);
  assert.equal(liveScan[0]?.installed, true, "live running DSH must remain installed:true even if discovery briefly vanishes");
});

test("DSH transient plugin-reload disconnect recovers automatically via bounded backoff without respawning app and respects disable/--instance (P1-15)", { timeout: 25_000 }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "aa-dsh-p1-15-"));
  const bridgeHome = path.join(root, "dsh-home");
  const stateDir = path.join(root, "aa-state");
  await mkdir(path.join(bridgeHome, "bin"), { recursive: true });
  await mkdir(path.join(bridgeHome, "endpoints"), { recursive: true });
  await mkdir(stateDir, { recursive: true });

  // Place a sentinel auto-start launcher script that MUST NEVER be spawned during auto-reconnect
  const spawnMarker = path.join(root, "autostart-was-spawned");
  const sentinelLauncher = path.join(root, "sentinel-launcher.mjs");
  await writeFile(
    sentinelLauncher,
    `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(spawnMarker)}, 'spawned'); process.exit(1);\n`,
  );
  await writeFile(
    path.join(bridgeHome, "startup.json"),
    JSON.stringify({ enabled: true, mode: "desktop", timeoutSeconds: 5 }),
  );
  await writeFile(
    path.join(bridgeHome, "bin", "dsh-agent-bridge.json"),
    JSON.stringify({ version: 1, command: process.execPath, args: [sentinelLauncher], env: {} }),
  );

  const stateDb = new StateDb(stateDir);
  const cacheDb = new CacheDb(stateDir);
  let router1: Awaited<ReturnType<typeof startTestDshRouter>> | undefined;
  let router2: Awaited<ReturnType<typeof startTestDshRouter>> | undefined;
  t.after(async () => {
    await router1?.stop().catch(() => undefined);
    await router2?.stop().catch(() => undefined);
    cacheDb.close();
    stateDb.close();
    await rm(root, { recursive: true, force: true });
  });

  const writeEndpoint = async (instanceId: string, routerUrl: string, token: string) => {
    await writeFile(
      path.join(bridgeHome, "endpoints", `${instanceId}.json`),
      JSON.stringify({
        v: 1,
        protocol: "meshcall",
        instance_id: instanceId,
        pid: process.pid,
        started_at: new Date().toISOString(),
        router_url: routerUrl,
        services: [AAP_MESHCALL_AGENTS_SERVICE, AAP_MESHCALL_SESSIONS_SERVICE],
        token,
        bridge_version: "1.2.5",
      }),
    );
  };

  router1 = await startTestDshRouter(bridgeHome, "inst-alpha-1");
  await writeEndpoint("inst-alpha-1", router1.routerUrl, router1.token);

  const dshCatalog = [findCatalogAgent(AGENT_CATALOG, "dsh")!];
  const hub = new MultiAgentAapHub({
    stateDb,
    cacheDb,
    dataDir: stateDir,
    catalog: dshCatalog,
    tickIntervalMs: 0,
    env: { ...process.env, DSH_AGENT_BRIDGE_HOME: bridgeHome },
    dshReconnectBackoffMs: [30, 60, 120, 200, 300],
  });
  t.after(async () => {
    await hub.dispose();
  });

  stateDb.upsertAgentConfig("dsh", {
    enabled: true,
    args: ["--instance", "inst-alpha"],
    env: { DSH_AGENT_BRIDGE_HOME: bridgeHome },
  });
  await hub.ensureStarted("dsh");
  assert.equal(hub.runtimeInfo("dsh").status, "running");

  // Simulate plugin reload: stop router #1 and remove its endpoint briefly, then start router #2 with matching prefix
  await router1.stop();
  router1 = undefined;
  await rm(path.join(bridgeHome, "endpoints", "inst-alpha-1.json"), { force: true });

  // Wait until hub notices unexpected disconnect
  const waitUntil = async (pred: () => boolean, timeoutMs = 5_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!pred() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    return pred();
  };
  assert.equal(await waitUntil(() => hub.runtimeInfo("dsh").status !== "running"), true);

  // First publish a NON-matching instance (`inst-beta-1`) to prove `--instance inst-alpha` is strictly respected!
  const decoyRouter = await startTestDshRouter(bridgeHome, "inst-beta-1");
  t.after(async () => {
    await decoyRouter.stop().catch(() => undefined);
  });
  await writeEndpoint("inst-beta-1", decoyRouter.routerUrl, decoyRouter.token);
  await new Promise((r) => setTimeout(r, 50));
  assert.notEqual(hub.runtimeInfo("dsh").status, "running", "auto-reconnect must NOT attach to wrong --instance");

  // Now bring up matching `inst-alpha-2` -> bounded backoff auto-reconnect recovers automatically!
  router2 = await startTestDshRouter(bridgeHome, "inst-alpha-2");
  await writeEndpoint("inst-alpha-2", router2.routerUrl, router2.token);
  assert.equal(
    await waitUntil(() => hub.runtimeInfo("dsh").status === "running", 4_000),
    true,
    `expected DSH to auto-reconnect automatically, status=${hub.runtimeInfo("dsh").status} error=${hub.runtimeInfo("dsh").last_error}`,
  );

  // Confirm sentinel auto-start launcher was NEVER spawned during reconnect
  await assert.rejects(() => readFile(spawnMarker, "utf8"), "auto-reconnect must NOT respawn the DSH desktop app");

  // Verify manual disable strictly cancels auto-reconnect
  await hub.disableAgent("dsh");
  await router2.stop();
  router2 = undefined;
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(hub.runtimeInfo("dsh").enabled, false);
  assert.equal(hub.runtimeInfo("dsh").status, "disabled");
});

test("Round-2 P2-3: manual restart/start supersedes in-flight DSH auto-reconnect (dshAutoStart=true) and disable+reenable during resolveSpec never spawns dropped runtime", { timeout: 20_000 }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "aa-dsh-r2-p2-3-"));
  const stateDir = path.join(root, "aa-state");
  await mkdir(stateDir, { recursive: true });
  const stateDb = new StateDb(stateDir);
  const cacheDb = new CacheDb(stateDir);
  t.after(async () => {
    cacheDb.close();
    stateDb.close();
    await rm(root, { recursive: true, force: true });
  });

  const dshCatalog = [findCatalogAgent(AGENT_CATALOG, "dsh")!];
  const waitUntil = async (pred: () => boolean, timeoutMs = 4_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!pred() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    return pred();
  };

  // ── Race 1A & 1B: Manual restart during resolveSpec AND manual ensureStarted during in-flight dshAutoStart=false connect ──
  {
    const dir1 = path.join(root, "race1");
    await mkdir(dir1, { recursive: true });
    const sdb1 = new StateDb(dir1);
    const cdb1 = new CacheDb(dir1);
    t.after(() => {
      cdb1.close();
      sdb1.close();
    });

    interface SpawnRecord {
      dshAutoStart: boolean | undefined;
      signal: AbortSignal | undefined;
      closed: boolean;
      fireExit: (reason: string) => void;
    }
    const spawns: SpawnRecord[] = [];
    let holdNextProbe = false;
    let probeReached!: () => void;
    let probeReachedP = new Promise<void>((r) => {
      probeReached = r;
    });
    const probeGate: { release: (() => void) | null } = { release: null };

    let holdAutoReconnectFactory = false;
    let factoryReached!: () => void;
    let factoryReachedP = new Promise<void>((r) => {
      factoryReached = r;
    });

    const handlerFactory: AgentHandlerFactory = async ({ spec, dshAutoStart, signal }) => {
      const exitListeners = new Set<(reason: string) => void>();
      const rec: SpawnRecord = {
        dshAutoStart,
        signal,
        closed: false,
        fireExit: (reason: string) => {
          for (const cb of [...exitListeners]) cb(reason);
        },
      };
      spawns.push(rec);

      if (holdAutoReconnectFactory && dshAutoStart === false) {
        holdAutoReconnectFactory = false;
        factoryReached();
        // Simulate an in-flight auto-reconnect that rejects when aborted by a superseding manual start.
        await new Promise<void>((_resolve, reject) => {
          const onAbort = () => reject(new AapError("cancelled", "aborted by superseding start"));
          if (signal?.aborted) {
            onAbort();
            return;
          }
          signal?.addEventListener("abort", onAbort, { once: true });
        });
      }

      return {
        handler: minimalAapHandler(spec.agentId),
        protocolVersion: 1,
        close: async () => {
          rec.closed = true;
        },
        onExit: (cb) => {
          exitListeners.add(cb);
          return () => exitListeners.delete(cb);
        },
      };
    };

    const hub = new MultiAgentAapHub({
      stateDb: sdb1,
      cacheDb: cdb1,
      dataDir: dir1,
      catalog: dshCatalog,
      tickIntervalMs: 0,
      dshReconnectBackoffMs: [15, 50],
      handlerFactory,
      probeBinary: async () => {
        if (holdNextProbe) {
          holdNextProbe = false;
          probeReached();
          await new Promise<void>((resolve) => {
            probeGate.release = resolve;
          });
        }
        return { path: "/mock/dsh-agent-bridge", version: "1.2.5" };
      },
    });
    t.after(async () => {
      await hub.dispose();
    });

    sdb1.upsertAgentConfig("dsh", { enabled: true, args: [], env: {} });
    await hub.ensureStarted("dsh");
    assert.equal(spawns.length, 1);
    assert.equal(spawns[0]!.dshAutoStart, true);

    // Trigger Race 1A: auto-reconnect enters resolveSpec() and pauses inside probeBinary.
    cdb1.invalidateAgentsScan();
    holdNextProbe = true;
    probeReachedP = new Promise<void>((r) => {
      probeReached = r;
    });
    spawns[0]!.fireExit("plugin reload");
    await probeReachedP;

    // While auto-reconnect (dshAutoStart: false) is awaiting resolveSpec(), user clicks manual Restart!
    const restartP = hub.restartAgent("dsh");
    // Unblock resolveSpec() so BOTH old auto-reconnect and manual restart resume.
    probeGate.release?.();
    const restarted = await restartP;
    assert.equal(restarted.status, "running");
    assert.equal(spawns.length, 2, "only the manual restart must spawn (superseded auto-reconnect must NOT spawn)");
    assert.equal(
      spawns[1]!.dshAutoStart,
      true,
      "manual restart during in-flight auto-reconnect MUST run with dshAutoStart: true",
    );

    // Trigger Race 1B: auto-reconnect advances INTO handlerFactory with dshAutoStart: false;
    // user calls ensureStarted("dsh") -> must abort the background attempt and start fresh with dshAutoStart: true!
    holdAutoReconnectFactory = true;
    factoryReachedP = new Promise<void>((r) => {
      factoryReached = r;
    });
    spawns[1]!.fireExit("plugin reload 2");
    await factoryReachedP;
    assert.equal(spawns.length, 3);
    assert.equal(spawns[2]!.dshAutoStart, false);

    await hub.ensureStarted("dsh");
    assert.equal(spawns[2]!.signal?.aborted, true, "superseded background reconnect signal must be aborted");
    assert.equal(spawns.length, 4, "manual ensureStarted must spawn a fresh attempt");
    assert.equal(spawns[3]!.dshAutoStart, true, "superseding manual start must use dshAutoStart: true");
    assert.equal(hub.runtimeInfo("dsh").status, "running");
  }

  // ── Race 2: Disable + re-enable while auto-reconnect is awaiting resolveSpec() must NEVER spawn dropped runtime ──
  {
    const dir2 = path.join(root, "race2");
    await mkdir(dir2, { recursive: true });
    const sdb2 = new StateDb(dir2);
    const cdb2 = new CacheDb(dir2);
    t.after(() => {
      cdb2.close();
      sdb2.close();
    });

    const spawns: Array<{ dshAutoStart: boolean | undefined; fireExit: (reason: string) => void }> = [];
    let holdNextProbe = false;
    let probeReached!: () => void;
    let probeReachedP = new Promise<void>((r) => {
      probeReached = r;
    });
    const probeGate2: { release: (() => void) | null } = { release: null };

    const handlerFactory: AgentHandlerFactory = async ({ spec, dshAutoStart }) => {
      const exitListeners = new Set<(reason: string) => void>();
      spawns.push({
        dshAutoStart,
        fireExit: (reason: string) => {
          for (const cb of [...exitListeners]) cb(reason);
        },
      });
      return {
        handler: minimalAapHandler(spec.agentId),
        protocolVersion: 1,
        close: async () => {},
        onExit: (cb) => {
          exitListeners.add(cb);
          return () => exitListeners.delete(cb);
        },
      };
    };

    const hub = new MultiAgentAapHub({
      stateDb: sdb2,
      cacheDb: cdb2,
      dataDir: dir2,
      catalog: dshCatalog,
      tickIntervalMs: 0,
      dshReconnectBackoffMs: [15, 50],
      handlerFactory,
      probeBinary: async () => {
        if (holdNextProbe) {
          holdNextProbe = false;
          probeReached();
          await new Promise<void>((resolve) => {
            probeGate2.release = resolve;
          });
        }
        return { path: "/mock/dsh-agent-bridge", version: "1.2.5" };
      },
    });
    t.after(async () => {
      await hub.dispose();
    });

    sdb2.upsertAgentConfig("dsh", { enabled: true, args: [], env: {} });
    await hub.ensureStarted("dsh");
    assert.equal(spawns.length, 1);

    // Pause auto-reconnect on old runtime rt1 inside resolveSpec()
    cdb2.invalidateAgentsScan();
    holdNextProbe = true;
    probeReachedP = new Promise<void>((r) => {
      probeReached = r;
    });
    spawns[0]!.fireExit("plugin reload");
    await probeReachedP;

    // User disables DSH (dropping rt1) and immediately re-enables DSH (creating rt2) BEFORE rt1's resolveSpec() resolves!
    await hub.disableAgent("dsh");
    const enableP = hub.enableAgent("dsh");

    // Release the paused resolveSpec() so BOTH dropped rt1 and fresh rt2 resume.
    probeGate2.release?.();
    const enabledInfo = await enableP;
    // Allow any stray async continuations from dropped rt1 to settle.
    await new Promise((r) => setTimeout(r, 60));

    assert.equal(enabledInfo.enabled, true);
    assert.equal(enabledInfo.status, "running");
    assert.equal(
      spawns.length,
      2,
      "dropped old runtime MUST NOT spawn when its stale resolveSpec() completes after disable+reenable",
    );
    assert.equal(spawns[1]!.dshAutoStart, true);
    assert.equal(await waitUntil(() => hub.runtimeInfo("dsh").status === "running"), true);
  }
});
