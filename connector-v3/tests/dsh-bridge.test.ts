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
} from "../src/runtime/agents/dsh-bridge.js";
import { CacheDb } from "../src/storage/cache-db.js";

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
