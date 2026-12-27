import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { AapError } from "@anywhere-labs/aap";

import {
  SPAWN_KILL_GRACE_MS,
  compareSemver,
  isLoopbackHost,
  opencodeServiceJsonPath,
  parseServiceRegistration,
  resolveAttachConnection,
  spawnOpenCodeServe,
  type ChildProcessLike,
} from "../src/runtime/agents/opencode/index.js";
import {
  FIXTURE_INFO,
  FIXTURE_PASSWORD,
  FIXTURE_SERVICE_REGISTRATION,
} from "./helpers/opencode-fixtures.js";
import { startFakeOpenCodeServer } from "./helpers/opencode-fake-server.js";

class FakeChild extends EventEmitter {
  pid: number;
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed: string[] = [];
  constructor(pid = 4242) {
    super();
    this.pid = pid;
  }
  emitExit(code: number | null = 0, signal: NodeJS.Signals | null = null): void {
    if (this.exitCode !== null) return;
    this.exitCode = code ?? 0;
    this.signalCode = signal;
    this.emit("exit", code, signal);
  }
}

function makeSpawnHarness(createChild: () => FakeChild): {
  calls: Array<{ command: string; args: string[]; options: Record<string, unknown> }>;
  children: FakeChild[];
  spawnImpl: (...args: any[]) => FakeChild;
  killImpl: (child: ChildProcessLike, signal: "SIGTERM" | "SIGKILL") => void;
} {
  const calls: Array<{ command: string; args: string[]; options: Record<string, unknown> }> = [];
  const children: FakeChild[] = [];
  return {
    calls,
    children,
    spawnImpl: ((command: string, args: string[], options: Record<string, unknown>) => {
      calls.push({ command, args, options });
      const child = createChild();
      children.push(child);
      return child;
    }) as (...args: any[]) => FakeChild,
    killImpl: (child, signal) => {
      const fake = child as FakeChild;
      fake.killed.push(signal);
      if (signal === "SIGTERM") fake.emitExit(0, null);
    },
  };
}

/** spawnOpenCodeServe awaits temp-dir setup before calling spawnImpl; poll instead of sleeping a fixed 5ms. */
async function waitForChild(harness: { children: FakeChild[] }, timeoutMs = 2_000): Promise<FakeChild> {
  const start = Date.now();
  while (harness.children.length === 0) {
    if (Date.now() - start > timeoutMs) throw new Error("spawnImpl was not called within timeout");
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  return harness.children[0]!;
}

function readFrom(content: string): () => Promise<string> {
  return async () => content;
}

test("parseServiceRegistration validates loopback/http/pid/version", () => {
  const parsed = parseServiceRegistration(FIXTURE_SERVICE_REGISTRATION);
  assert.ok(parsed);
  assert.equal(parsed.url, "http://127.0.0.1:28894");
  assert.equal(parsed.pid, 17616);
  assert.equal(parsed.version, "2.6.7");
  assert.equal(parsed.password, FIXTURE_PASSWORD);
  assert.ok(parseServiceRegistration({ ...FIXTURE_SERVICE_REGISTRATION, url: "http://localhost:28894" }));
  assert.ok(parseServiceRegistration({ ...FIXTURE_SERVICE_REGISTRATION, url: "http://[::1]:28894" }));
  assert.equal(parseServiceRegistration({ ...FIXTURE_SERVICE_REGISTRATION, url: "http://10.0.0.5:28894" }), null);
  assert.equal(parseServiceRegistration({ ...FIXTURE_SERVICE_REGISTRATION, url: "http://example.com:28894" }), null);
  assert.equal(parseServiceRegistration({ ...FIXTURE_SERVICE_REGISTRATION, url: "ftp://127.0.0.1:1" }), null);
  assert.equal(parseServiceRegistration({ ...FIXTURE_SERVICE_REGISTRATION, url: "http://user:pw@127.0.0.1:1" }), null);
  assert.equal(parseServiceRegistration({ ...FIXTURE_SERVICE_REGISTRATION, url: "not a url" }), null);
  assert.equal(parseServiceRegistration({ ...FIXTURE_SERVICE_REGISTRATION, pid: 0 }), null);
  assert.equal(parseServiceRegistration({ ...FIXTURE_SERVICE_REGISTRATION, pid: -3 }), null);
  assert.equal(parseServiceRegistration({ ...FIXTURE_SERVICE_REGISTRATION, pid: 1.5 }), null);
  assert.equal(parseServiceRegistration({ ...FIXTURE_SERVICE_REGISTRATION, pid: "17" }), null);
  assert.equal(parseServiceRegistration({ ...FIXTURE_SERVICE_REGISTRATION, version: "" }), null);
  assert.equal(parseServiceRegistration(null), null);
  assert.equal(isLoopbackHost("127.0.0.1"), true);
  assert.equal(isLoopbackHost("localhost"), true);
  assert.equal(isLoopbackHost("::1"), true);
  assert.equal(isLoopbackHost("192.168.1.2"), false);
});

test("opencodeServiceJsonPath honours XDG_STATE_HOME, then HOME/USERPROFILE, then homedir", () => {
  assert.equal(
    opencodeServiceJsonPath({ XDG_STATE_HOME: "/custom/state", HOME: "/home/u" }, "/home/u").replace(/\\/gu, "/"),
    "/custom/state/opencode/service.json",
  );
  assert.equal(
    opencodeServiceJsonPath({ HOME: "/home/u" }, "/other").replace(/\\/gu, "/"),
    "/home/u/.local/state/opencode/service.json",
  );
  assert.equal(
    opencodeServiceJsonPath({ USERPROFILE: "C:\\Users\\u" }, "C:\\other").endsWith(path.join("opencode", "service.json")),
    true,
  );
  assert.equal(opencodeServiceJsonPath({}, "/fallback").replace(/\\/gu, "/"), "/fallback/.local/state/opencode/service.json");
});

test("compareSemver compares major/minor/patch and ignores pre-release suffixes", () => {
  assert.equal(compareSemver("2.6.7", [2, 6, 0]), 1);
  assert.equal(compareSemver("2.6.0", [2, 6, 0]), 0);
  assert.equal(compareSemver("v2.6.0-beta.1", [2, 6, 0]), 0);
  assert.equal(compareSemver("2.5.99", [2, 6, 0]), -1);
  assert.equal(compareSemver("3.0.0", [2, 6, 0]), 1);
});

test("resolveAttachConnection attaches to a valid 2.6.7 service and never writes", async (t) => {
  const server = await startFakeOpenCodeServer({ password: FIXTURE_PASSWORD });
  t.after(() => server.close());
  const reg = JSON.stringify({ ...FIXTURE_SERVICE_REGISTRATION, url: server.url });
  let readPath = "";
  const conn = await resolveAttachConnection({
    env: {},
    homedir: os.tmpdir(),
    readFile: async (filePath) => {
      readPath = filePath;
      return reg;
    },
    timeoutMs: 1_000,
  });
  assert.ok(conn);
  assert.equal(readPath, opencodeServiceJsonPath({}, os.tmpdir()));
  assert.equal(conn.mode, "attached");
  assert.equal(conn.baseUrl, server.url);
  assert.equal(conn.version, "2.6.7");
  assert.equal(conn.pid, 17616);
  assert.equal(conn.password, FIXTURE_PASSWORD);
  const info = await conn.client.info();
  assert.equal(info.version, FIXTURE_INFO.version);
  // only read-only GETs were issued
  assert.ok(server.requests.every((r) => r.method === "GET"));
  assert.equal(server.findRequests("GET", "/api/info").length >= 1, true);
});

test("resolveAttachConnection returns null for stale/mismatched/unauthorized/incompatible services", async (t) => {
  const server = await startFakeOpenCodeServer({ password: FIXTURE_PASSWORD });
  t.after(() => server.close());
  const base = { ...FIXTURE_SERVICE_REGISTRATION, url: server.url };
  const env = {};

  const attach = (registration: Record<string, unknown>, extra: { readFile?: () => Promise<string> } = {}) =>
    resolveAttachConnection({
      env,
      homedir: os.tmpdir(),
      timeoutMs: 500,
      readFile: extra.readFile ?? readFrom(JSON.stringify(registration)),
    });

  // pid mismatch
  assert.equal(await attach({ ...base, pid: 999 }), null);
  // version mismatch with /api/info
  assert.equal(await attach({ ...base, version: "2.6.6" }), null);
  // wrong password -> 401
  assert.equal(await attach({ ...base, password: "wrong" }), null);
  // missing service.json
  assert.equal(
    await attach(base, {
      readFile: async () => {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
    }),
    null,
  );
  // invalid JSON
  assert.equal(await attach(base, { readFile: readFrom("{not json") }), null);
  // non-loopback registration rejected before any request
  const before = server.requests.length;
  assert.equal(await attach({ ...base, url: "http://192.168.0.10:28894" }), null);
  assert.equal(server.requests.length, before);

  // 404 /api/info -> protocol incompatible
  server.route("GET", "/api/info", () => ({ status: 404, body: { _tag: "NotFoundError", message: "nope" } }));
  assert.equal(await attach(base), null);

  // malformed /api/info JSON
  server.route("GET", "/api/info", () => ({ status: 200, rawBody: "not-json" }));
  assert.equal(await attach(base), null);

  // version gate 2.5.x even when pid/version agree
  const oldServer = await startFakeOpenCodeServer({ password: FIXTURE_PASSWORD, version: "2.5.9" });
  t.after(() => oldServer.close());
  assert.equal(await attach({ ...base, url: oldServer.url, version: "2.5.9" }), null);
});

test("resolveAttachConnection falls back to env password variables", async (t) => {
  const server = await startFakeOpenCodeServer({ password: FIXTURE_PASSWORD });
  t.after(() => server.close());
  const { password: _omit, ...noPassword } = FIXTURE_SERVICE_REGISTRATION;
  const reg = JSON.stringify({ ...noPassword, url: server.url });
  const conn = await resolveAttachConnection({
    env: { OPENCODE_SERVER_PASSWORD: FIXTURE_PASSWORD },
    homedir: os.tmpdir(),
    timeoutMs: 500,
    readFile: readFrom(reg),
  });
  assert.equal(conn?.password, FIXTURE_PASSWORD);
  const connLegacy = await resolveAttachConnection({
    env: { OPENCODE_PASSWORD: FIXTURE_PASSWORD, OPENCODE_SERVER_PASSWORD: "other" },
    homedir: os.tmpdir(),
    timeoutMs: 500,
    readFile: readFrom(reg),
  });
  assert.equal(connLegacy?.password, FIXTURE_PASSWORD);
});

const RANDOM_BYTES = (n: number): Buffer => Buffer.alloc(n, 7);
const SPAWN_PASSWORD = RANDOM_BYTES(24).toString("base64url");

test("spawnOpenCodeServe parses ANSI banner, isolates env, probes info and returns SpawnedServe", async (t) => {
  const server = await startFakeOpenCodeServer({ password: SPAWN_PASSWORD });
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "opencode-spawn-test-"));
  t.after(async () => {
    await server.close();
    await rm(tempRoot, { recursive: true, force: true });
  });
  const harness = makeSpawnHarness(() => new FakeChild(4242));
  const baseSpawn = harness.spawnImpl;
  harness.spawnImpl = ((command: string, args: string[], options: Record<string, unknown>) => {
    const child = baseSpawn(command, args, options);
    queueMicrotask(() => child.stdout.write(`\u001b[32mserver listening on ${server.url}\u001b[0m\n`));
    return child;
  }) as (...args: any[]) => FakeChild;
  const stderrLines: string[] = [];
  const spawned = await spawnOpenCodeServe({
    command: "opencode",
    cwd: tempRoot,
    env: {
      ...process.env,
      OPENCODE_PASSWORD: "user-secret-password",
      opencode_server_password: "stale-lower-case",
      XDG_DATA_HOME: "keep-data",
      XDG_CONFIG_HOME: "keep-config",
    },
    onStderr: (line) => stderrLines.push(line),
    spawnImpl: harness.spawnImpl as unknown as typeof import("node:child_process").spawn,
    killImpl: harness.killImpl,
    tempRoot,
    startupTimeoutMs: 2_000,
    randomBytes: RANDOM_BYTES,
  });
  t.after(() => spawned.kill());

  // banner written asynchronously right after spawn returns
  const call = harness.calls[0]!;
  assert.equal(call.args.slice(-5).join(" "), "serve --hostname 127.0.0.1 --port 0");
  assert.equal(call.options.cwd, tempRoot);
  assert.equal(call.options.windowsHide, true);
  assert.deepEqual(call.options.stdio, ["ignore", "pipe", "pipe"]);
  const childEnv = call.options.env as NodeJS.ProcessEnv;
  assert.equal(childEnv.OPENCODE_SERVER_PASSWORD, SPAWN_PASSWORD);
  assert.equal(childEnv.OPENCODE_PASSWORD, undefined);
  assert.equal(childEnv.opencode_server_password, undefined);
  assert.equal(childEnv.XDG_DATA_HOME, "keep-data");
  assert.equal(childEnv.XDG_CONFIG_HOME, "keep-config");
  assert.ok(childEnv.XDG_STATE_HOME?.startsWith(tempRoot));
  assert.ok(childEnv.XDG_STATE_HOME?.includes("aa-opencode-"));
  assert.equal(existsSync(childEnv.XDG_STATE_HOME!), true);

  assert.equal(spawned.baseUrl, server.url);
  assert.equal(spawned.version, "2.6.7");
  assert.equal(spawned.pid, 17616);
  assert.equal(spawned.password, SPAWN_PASSWORD);
  const info = await spawned.client.info();
  assert.equal(info.version, "2.6.7");

  // stderr goes through redaction
  const child = harness.children[0]!;
  child.stderr.write(`server password ${SPAWN_PASSWORD}\nAuthorization: Basic abc\n`);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.ok(stderrLines.length >= 1);
  assert.equal(stderrLines.join("\n").includes(SPAWN_PASSWORD), false);

  // attach mode helper must not kill the shared server; kill only the spawned child
  const exitReasons: string[] = [];
  spawned.onExit((reason) => exitReasons.push(reason));
  const stateDir = childEnv.XDG_STATE_HOME!;
  await spawned.kill();
  assert.deepEqual(child.killed, ["SIGTERM"]);
  assert.equal(exitReasons.length, 0);
  assert.equal(existsSync(path.dirname(stateDir)), false);

  // the ws server is untouched by killing our spawned child
  const still = await fetch(`${server.url}/api/info`, {
    headers: { authorization: `Basic ${Buffer.from(`opencode:${SPAWN_PASSWORD}`).toString("base64")}` },
  });
  assert.equal(still.status, 200);
});

test("spawnOpenCodeServe scans ANSI banner line to resolve baseUrl", async (t) => {
  const server = await startFakeOpenCodeServer({ password: SPAWN_PASSWORD });
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "opencode-spawn-banner-"));
  t.after(async () => {
    await server.close();
    await rm(tempRoot, { recursive: true, force: true });
  });
  const harness = makeSpawnHarness(() => new FakeChild(1234));
  const promise = spawnOpenCodeServe({
    command: "opencode",
    cwd: tempRoot,
    env: {},
    onStderr: () => undefined,
    spawnImpl: harness.spawnImpl as unknown as typeof import("node:child_process").spawn,
    killImpl: harness.killImpl,
    tempRoot,
    startupTimeoutMs: 2000,
    randomBytes: RANDOM_BYTES,
  });
  const bannerChild = await waitForChild(harness);
  bannerChild.stdout.write(`\u001b[32mserver listening on ${server.url}\u001b[0m\n`);
  const spawned = await promise;
  assert.equal(spawned.baseUrl, server.url);
  await spawned.kill();
});

test("spawnOpenCodeServe cleans up on timeout, abort, early exit and old version", async (t) => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "opencode-spawn-fail-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));

  // timeout
  {
    const harness = makeSpawnHarness(() => new FakeChild(11));
    await assert.rejects(
      () =>
        spawnOpenCodeServe({
          command: "opencode",
          cwd: tempRoot,
          env: {},
          onStderr: () => undefined,
          spawnImpl: harness.spawnImpl as unknown as typeof import("node:child_process").spawn,
          killImpl: harness.killImpl,
          tempRoot,
          startupTimeoutMs: 30,
          randomBytes: RANDOM_BYTES,
        }),
      (err: unknown) => err instanceof AapError && err.code === "internal" && /did not start/u.test(err.message),
    );
    assert.deepEqual(harness.children[0]!.killed, ["SIGTERM"]);
    assert.deepEqual(await readdir(tempRoot), []);
  }

  // abort
  {
    const harness = makeSpawnHarness(() => new FakeChild(12));
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    await assert.rejects(
      () =>
        spawnOpenCodeServe({
          command: "opencode",
          cwd: tempRoot,
          env: {},
          onStderr: () => undefined,
          signal: controller.signal,
          spawnImpl: harness.spawnImpl as unknown as typeof import("node:child_process").spawn,
          killImpl: harness.killImpl,
          tempRoot,
          startupTimeoutMs: 5_000,
          randomBytes: RANDOM_BYTES,
        }),
      (err: unknown) => err instanceof AapError && err.code === "cancelled",
    );
    assert.deepEqual(harness.children[0]!.killed, ["SIGTERM"]);
    assert.deepEqual(await readdir(tempRoot), []);
  }

  // early exit
  {
    const harness = makeSpawnHarness(() => new FakeChild(13));
    const promise = spawnOpenCodeServe({
      command: "opencode",
      cwd: tempRoot,
      env: {},
      onStderr: () => undefined,
      spawnImpl: harness.spawnImpl as unknown as typeof import("node:child_process").spawn,
      killImpl: harness.killImpl,
      tempRoot,
      startupTimeoutMs: 2_000,
      randomBytes: RANDOM_BYTES,
    });
    const earlyChild = await waitForChild(harness);
    earlyChild.emitExit(1, null);
    await assert.rejects(
      () => promise,
      (err: unknown) => err instanceof AapError && /exited before listening/u.test(err.message),
    );
    assert.deepEqual(await readdir(tempRoot), []);
  }

  // info version too low -> kill + reject
  {
    const server = await startFakeOpenCodeServer({ password: SPAWN_PASSWORD, version: "2.5.9" });
    t.after(() => server.close());
    const harness = makeSpawnHarness(() => new FakeChild(14));
    const promise = spawnOpenCodeServe({
      command: "opencode",
      cwd: tempRoot,
      env: {},
      onStderr: () => undefined,
      spawnImpl: harness.spawnImpl as unknown as typeof import("node:child_process").spawn,
      killImpl: harness.killImpl,
      tempRoot,
      startupTimeoutMs: 2_000,
      randomBytes: RANDOM_BYTES,
    });
    const oldChild = await waitForChild(harness);
    oldChild.stdout.write(`server listening on ${server.url}\n`);
    await assert.rejects(
      () => promise,
      (err: unknown) => err instanceof AapError && /older than 2\.6\.0/u.test(err.message),
    );
    assert.deepEqual(harness.children[0]!.killed, ["SIGTERM"]);
    assert.deepEqual(await readdir(tempRoot), []);
  }
});

test("spawnOpenCodeServe onExit fires once on unexpected exit, never on kill()", async (t) => {
  const server = await startFakeOpenCodeServer({ password: SPAWN_PASSWORD });
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "opencode-spawn-exit-"));
  t.after(async () => {
    await server.close();
    await rm(tempRoot, { recursive: true, force: true });
  });

  const spawnOne = async () => {
    const harness = makeSpawnHarness(() => new FakeChild(21));
    const promise = spawnOpenCodeServe({
      command: "opencode",
      cwd: tempRoot,
      env: {},
      onStderr: () => undefined,
      spawnImpl: harness.spawnImpl as unknown as typeof import("node:child_process").spawn,
      killImpl: harness.killImpl,
      tempRoot,
      startupTimeoutMs: 2_000,
      randomBytes: RANDOM_BYTES,
    });
    const exitChild = await waitForChild(harness);
    exitChild.stdout.write(`server listening on ${server.url}\n`);
    const spawned = await promise;
    return { harness, spawned };
  };

  // unexpected exit fires once; late subscriber receives the same reason
  {
    const { harness, spawned } = await spawnOne();
    const reasons: string[] = [];
    spawned.onExit((reason) => reasons.push(reason));
    harness.children[0]!.emitExit(2, null);
    harness.children[0]!.emit("exit", 3, null);
    assert.equal(reasons.length, 1);
    assert.match(reasons[0]!, /the OpenCode server process exited \(code 2\)/u);
    const late: string[] = [];
    spawned.onExit((reason) => late.push(reason));
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(late, [reasons[0]]);
    await spawned.kill();
  }

  // kill() does not fire onExit
  {
    const { spawned } = await spawnOne();
    const reasons: string[] = [];
    spawned.onExit((reason) => reasons.push(reason));
    await spawned.kill();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(reasons, []);
    assert.ok(SPAWN_KILL_GRACE_MS >= 2_000);
  }
});
