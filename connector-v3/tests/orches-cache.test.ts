import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { overrideOrchesCacheLockOptionsForTests } from "../src/cli/orches-cache-lock.js";
import { runOrchesCli } from "../src/cli/orches-cli.js";
import {
  lookupCachedSession,
  lookupCachedSessionOnDevice,
  lookupCachedSessionsById,
  lookupLastSession,
  lookupSessionByHandle,
  lookupSessionByListIndex,
  ORCHES_CACHE_FILE,
  ORCHES_CACHE_LOCK_FILE,
  ORCHES_CACHE_VERSION,
  recordOrchesLastSession,
  recordOrchesSessionList,
  sessionCacheKey,
  upsertOrchesSessionsCache,
} from "../src/cli/orches-client.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_ORCHES_CLIENT = path.resolve(__dirname, "..", "src", "cli", "orches-client.js");
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");

function createMemoryIo(inputText = "") {
  let stdoutText = "";
  let stderrText = "";
  const stdin = new PassThrough();
  stdin.end(inputText);
  return {
    stdout: {
      write(chunk: string | Uint8Array) {
        stdoutText += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
        return true;
      },
    },
    stderr: {
      write(chunk: string | Uint8Array) {
        stderrText += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
        return true;
      },
    },
    stdin,
    isTTY: false,
    out: () => stdoutText,
    err: () => stderrText,
  };
}

test("TS cache keys handles by composite (deviceId, sessionId), preserves last & list indices, and migrates legacy v1", (t) => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "aa-orches-ts-composite-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));

  const devA = "11111111-1111-4111-8111-111111111111";
  const devB = "22222222-2222-4222-8222-222222222222";
  const sharedSid = "codex:copy";

  // Seed legacy v1 cache with bare sessionId key.
  const now = Date.now();
  writeFileSync(
    path.join(dataDir, ORCHES_CACHE_FILE),
    JSON.stringify({
      v: 1,
      next_handle_seq: 2,
      sessions: {
        [sharedSid]: {
          device_id: devA,
          device_name: "mac",
          title: "Legacy Mac Copy",
          agent: "codex",
          handle: "s1",
          updated_at_ms: now,
        },
      },
      last_session: {
        session_id: sharedSid,
        device_id: devA,
        device_name: "mac",
        title: "Legacy Mac Copy",
        agent: "codex",
        handle: "s1",
        updated_at_ms: now,
      },
      last_list: {
        updated_at_ms: now,
        offset: 0,
        items: [
          {
            index: 1,
            session_id: sharedSid,
            device_id: devA,
            device_name: "mac",
            title: "Legacy Mac Copy",
            agent: "codex",
            handle: "s1",
          },
        ],
      },
    }),
  );

  // Legacy v1 reads work immediately without mutating disk.
  const legacyS1 = lookupSessionByHandle(dataDir, "s1");
  assert.equal(legacyS1?.device_id, devA);
  assert.equal(legacyS1?.session_id, sharedSid);
  assert.equal(lookupLastSession(dataDir)?.device_id, devA);
  assert.equal(lookupSessionByListIndex(dataDir, 1)?.device_id, devA);

  // Registering codex:copy on Device B migrates v1->v2 and allocates s2 without touching s1.
  const hB = upsertOrchesSessionsCache(dataDir, [
    { sessionId: sharedSid, deviceId: devB, deviceName: "gpu-box", title: "GPU Copy", agent: "codex" },
  ]);
  assert.deepEqual(hB, ["s2"]);

  const ref1 = lookupSessionByHandle(dataDir, "s1");
  const ref2 = lookupSessionByHandle(dataDir, "s2");
  assert.equal(ref1?.device_id, devA);
  assert.equal(ref1?.session_id, sharedSid);
  assert.equal(ref2?.device_id, devB);
  assert.equal(ref2?.session_id, sharedSid);

  // Device-scoped lookup succeeds; bare single lookup refuses to guess; multi-lookup lists both.
  assert.equal(lookupCachedSessionOnDevice(dataDir, devA, sharedSid)?.handle, "s1");
  assert.equal(lookupCachedSessionOnDevice(dataDir, devB, sharedSid)?.handle, "s2");
  assert.equal(lookupCachedSession(dataDir, sharedSid), null);
  assert.equal(lookupCachedSessionsById(dataDir, sharedSid).length, 2);

  // List index & last_session stay bound to exact (deviceId, sessionId).
  assert.deepEqual(
    recordOrchesSessionList(dataDir, 0, [
      { sessionId: sharedSid, deviceId: devA, deviceName: "mac", title: "Legacy Mac Copy", agent: "codex" },
      { sessionId: sharedSid, deviceId: devB, deviceName: "gpu-box", title: "GPU Copy", agent: "codex" },
    ]),
    ["s1", "s2"],
  );
  assert.equal(lookupSessionByListIndex(dataDir, 1)?.device_id, devA);
  assert.equal(lookupSessionByListIndex(dataDir, 2)?.device_id, devB);

  const lastB = recordOrchesLastSession(dataDir, { sessionId: sharedSid, deviceId: devB });
  assert.equal(lastB?.device_id, devB);
  assert.equal(lastB?.handle, "s2");
  assert.equal(lookupLastSession(dataDir)?.device_id, devB);
  assert.equal(lookupLastSession(dataDir)?.handle, "s2");

  // Persisted JSON upgraded cleanly to v2 composite keys.
  const persisted = JSON.parse(readFileSync(path.join(dataDir, ORCHES_CACHE_FILE), "utf8")) as {
    v: number;
    sessions: Record<string, { session_id?: string; device_id: string; handle?: string }>;
  };
  assert.equal(persisted.v, ORCHES_CACHE_VERSION);
  assert.equal(persisted.sessions[sessionCacheKey(devA, sharedSid)]?.handle, "s1");
  assert.equal(persisted.sessions[sessionCacheKey(devB, sharedSid)]?.handle, "s2");
});

test("TS Orches CLI isolates cross-device same sessionId across handles, list indices, last, explicit device, and rejects bare ambiguity", async (t) => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "aa-orches-ts-crossdev-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));

  const devA = "11111111-1111-4111-8111-111111111111";
  const devB = "22222222-2222-4222-8222-222222222222";
  const sharedSid = "codex:copy";
  const uniqueSid = "codex:only-on-mac-1234";

  const routedCalls: Array<{ tool: string; deviceId: string; sessionId: string }> = [];

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
    const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      id?: number;
      method?: string;
      params?: { name?: string; arguments?: Record<string, unknown> };
    };
    const reply = (result: unknown) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id ?? 1, result }));
    };
    if (rpc.method === "initialize") {
      reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "mock", version: "3.0.0" } });
      return;
    }
    const name = String(rpc.params?.name ?? "");
    const args = rpc.params?.arguments ?? {};
    const ok = (payload: unknown) => reply({ content: [{ type: "text", text: JSON.stringify(payload) }], isError: false });

    if (name === "list_devices") {
      ok({
        devices: [
          { id: devA, name: "mac", platform: "macos", presence: "online" },
          { id: devB, name: "gpu-box", platform: "linux", presence: "online" },
        ],
        total: 2,
      });
      return;
    }
    if (name === "list_sessions") {
      const all = [
        { id: sharedSid, title: "Copy A", agent: "codex", device_id: devA, device_name: "mac", state: "idle", updated_at: new Date().toISOString() },
        { id: sharedSid, title: "Copy B", agent: "codex", device_id: devB, device_name: "gpu-box", state: "idle", updated_at: new Date().toISOString() },
        { id: uniqueSid, title: "Unique A", agent: "codex", device_id: devA, device_name: "mac", state: "idle", updated_at: new Date().toISOString() },
      ];
      const devFilter = Array.isArray(args.device_ids) ? new Set(args.device_ids.map(String)) : null;
      const sessions = devFilter ? all.filter((s) => devFilter.has(s.device_id)) : all;
      ok({ sessions, total: sessions.length, offset: 0, has_more: false });
      return;
    }
    if (name === "read_session" || name === "send_message" || name === "stop_session") {
      const devId = String(args.device_id ?? "");
      const sid = String(args.session_id ?? "");
      routedCalls.push({ tool: name, deviceId: devId, sessionId: sid });
      if (name === "read_session") {
        ok({
          session: { id: sid, device_id: devId, title: devId === devB ? "Copy B" : "Copy A", agent: "codex", status: "idle" },
          turns: [{ seq: 1, status: "completed", items: [{ role: "assistant", text: "ok" }] }],
        });
      } else if (name === "send_message") {
        ok({ outcome: "started", client_msg_id: args.client_msg_id });
      } else {
        ok({ ok: true });
      }
      return;
    }
    ok({ ok: true });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  assert(addr && typeof addr === "object");
  const base = ["--data-dir", dataDir, "--endpoint", `http://127.0.0.1:${addr.port}/mcp`, "--token", "tok"];

  // 1. Cold-cache bare ambiguous sessionId rejects immediately after live list_sessions.
  const coldIo = createMemoryIo();
  assert.equal(await runOrchesCli([...base, "sessions", "read", sharedSid], coldIo), 2);
  assert.match(coldIo.err(), /ambiguous/i);
  assert.match(coldIo.err(), /mac/);
  assert.match(coldIo.err(), /gpu-box/);
  assert.equal(routedCalls.length, 0);

  // 2. `sessions` assigns s1 (mac) and s2 (gpu-box).
  const lsIo = createMemoryIo();
  assert.equal(await runOrchesCli([...base, "sessions"], lsIo), 0, lsIo.err());
  assert.match(lsIo.out(), /\bs1\b/);
  assert.match(lsIo.out(), /\bs2\b/);

  const expectRoute = async (
    wantTool: string,
    wantDev: string,
    wantSid: string,
    argv: string[],
  ) => {
    const before = routedCalls.length;
    const io = createMemoryIo();
    const code = await runOrchesCli([...base, ...argv], io);
    assert.equal(code, 0, `${argv.join(" ")} failed: ${io.err()}`);
    assert.equal(routedCalls.length, before + 1);
    assert.deepEqual(routedCalls[routedCalls.length - 1], { tool: wantTool, deviceId: wantDev, sessionId: wantSid });
  };

  // 3. Handles route read/send/stop to exact bound device.
  await expectRoute("read_session", devA, sharedSid, ["sessions", "read", "s1"]);
  await expectRoute("send_message", devA, sharedSid, ["sessions", "send", "s1", "hi A"]);
  await expectRoute("stop_session", devA, sharedSid, ["sessions", "stop", "s1"]);

  await expectRoute("read_session", devB, sharedSid, ["sessions", "read", "s2"]);
  await expectRoute("send_message", devB, sharedSid, ["sessions", "send", "s2", "hi B"]);
  await expectRoute("stop_session", devB, sharedSid, ["sessions", "stop", "s2"]);

  // 4. Implicit last & list indices stay consistent.
  await expectRoute("read_session", devB, sharedSid, ["sessions", "read"]);
  await expectRoute("read_session", devA, sharedSid, ["sessions", "read", "1"]);
  await expectRoute("send_message", devA, sharedSid, ["sessions", "send", "implicit A"]);
  await expectRoute("read_session", devB, sharedSid, ["sessions", "read", "2"]);

  // 5. Explicit device + bare codex:copy works cleanly.
  await expectRoute("read_session", devA, sharedSid, ["sessions", "read", "-d", "mac", sharedSid]);
  await expectRoute("read_session", devB, sharedSid, ["sessions", "read", "gpu-box", sharedSid]);
  await expectRoute("send_message", devB, sharedSid, ["sessions", "send", "-d", "gpu-box", sharedSid, "to B"]);

  // 6. Bare ambiguous codex:copy fails on read/send/stop with 0 RPC calls.
  const callsBefore = routedCalls.length;
  for (const argv of [
    ["sessions", "read", sharedSid],
    ["sessions", "send", sharedSid, "ambig"],
    ["sessions", "stop", sharedSid],
  ]) {
    const io = createMemoryIo();
    assert.equal(await runOrchesCli([...base, ...argv], io), 2);
    assert.match(io.err(), /ambiguous/i);
    assert.match(io.err(), /mac/);
    assert.match(io.err(), /gpu-box/);
  }
  assert.equal(routedCalls.length, callsBefore);

  // 7. Unambiguous bare ID works without -d.
  await expectRoute("read_session", devA, uniqueSid, ["sessions", "read", uniqueSid]);
  await expectRoute("send_message", devA, uniqueSid, ["sessions", "send", uniqueSid, "hello unique"]);
});

test("TS cache recovers stale/corrupt locks and falls back to full ID without phantom handles when persistence fails", async (t) => {
  // 1. Dead PID lock recovery
  const deadDir = mkdtempSync(path.join(os.tmpdir(), "aa-orches-ts-stale-"));
  t.after(() => rmSync(deadDir, { recursive: true, force: true }));
  writeFileSync(
    path.join(deadDir, ORCHES_CACHE_LOCK_FILE),
    JSON.stringify({
      v: 1,
      pid: 99999991,
      hostname: os.hostname().trim(),
      nonce: "dead-ts-nonce",
      created_at_ms: Date.now(),
    }),
  );
  const restoreDead = overrideOrchesCacheLockOptionsForTests({ isPidAlive: (pid) => pid !== 99999991 });
  try {
    assert.deepEqual(upsertOrchesSessionsCache(deadDir, [{ sessionId: "codex:r1", deviceId: "dev-a" }]), ["s1"]);
    assert.equal(existsSync(path.join(deadDir, ORCHES_CACHE_LOCK_FILE)), false);
  } finally {
    restoreDead();
  }

  // 2. Old corrupt lock recovery
  const corruptDir = mkdtempSync(path.join(os.tmpdir(), "aa-orches-ts-corrupt-"));
  t.after(() => rmSync(corruptDir, { recursive: true, force: true }));
  const corruptLockPath = path.join(corruptDir, ORCHES_CACHE_LOCK_FILE);
  writeFileSync(corruptLockPath, "{bad-json");
  const past = new Date(Date.now() - 10_000);
  utimesSync(corruptLockPath, past, past);
  assert.deepEqual(upsertOrchesSessionsCache(corruptDir, [{ sessionId: "codex:r2", deviceId: "dev-a" }]), ["s1"]);

  // 3. Live lock timeout -> no phantom handles, peer lock preserved
  const liveDir = mkdtempSync(path.join(os.tmpdir(), "aa-orches-ts-timeout-"));
  t.after(() => rmSync(liveDir, { recursive: true, force: true }));
  const liveLockPath = path.join(liveDir, ORCHES_CACHE_LOCK_FILE);
  writeFileSync(
    liveLockPath,
    JSON.stringify({
      v: 1,
      pid: process.pid,
      hostname: os.hostname().trim(),
      nonce: "live-peer-ts",
      created_at_ms: Date.now(),
    }),
  );
  const restoreTimeout = overrideOrchesCacheLockOptionsForTests({ acquireTimeoutMs: 80 });
  try {
    assert.deepEqual(upsertOrchesSessionsCache(liveDir, [{ sessionId: "codex:unconf", deviceId: "dev-a" }]), [""]);
    assert.deepEqual(recordOrchesSessionList(liveDir, 0, [{ sessionId: "codex:unconf", deviceId: "dev-a" }]), [""]);
    assert.equal(recordOrchesLastSession(liveDir, { sessionId: "codex:unconf", deviceId: "dev-a" })?.handle, undefined);
    assert.equal(JSON.parse(readFileSync(liveLockPath, "utf8")).nonce, "live-peer-ts");
  } finally {
    restoreTimeout();
  }

  // 4. Atomic write failure -> CLI prints full session ID and omits phantom handle
  const failDir = mkdtempSync(path.join(os.tmpdir(), "aa-orches-ts-writefail-"));
  t.after(() => rmSync(failDir, { recursive: true, force: true }));
  const cacheBlocker = path.join(failDir, ORCHES_CACHE_FILE);
  mkdirSync(cacheBlocker, { recursive: true });
  writeFileSync(path.join(cacheBlocker, "blocker"), "x");

  const longSid = "antigravity:d916ffa1-e0f3-46f2-8df5-4aa01d95b54e";
  const devA = "11111111-1111-4111-8111-111111111111";
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
    const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id?: number; params?: { name?: string } };
    const reply = (payload: unknown) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id ?? 1,
          result: { content: [{ type: "text", text: JSON.stringify(payload) }], isError: false },
        }),
      );
    };
    if (rpc.params?.name === "list_sessions") {
      reply({
        sessions: [
          { id: longSid, title: "Persist Fail", agent: "antigravity", device_id: devA, device_name: "mac", state: "idle", updated_at: new Date().toISOString() },
        ],
        total: 1,
        offset: 0,
        has_more: false,
      });
      return;
    }
    reply({ ok: true });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  assert(addr && typeof addr === "object");

  const lsIo = createMemoryIo();
  const code = await runOrchesCli(
    ["--data-dir", failDir, "--endpoint", `http://127.0.0.1:${addr.port}/mcp`, "--token", "tok", "sessions"],
    lsIo,
  );
  assert.equal(code, 0, lsIo.err());
  assert.doesNotMatch(lsIo.out(), /\bs1\b/);
  assert.equal(lsIo.out().includes(longSid), true, `expected full ID in output:\n${lsIo.out()}`);
  assert.equal(existsSync(path.join(failDir, ORCHES_CACHE_LOCK_FILE)), false, "lock must be released after write error");
});

test("TS multi-process concurrent stress test allocates 0 duplicate handles with 100% accurate reverse lookup", async (t) => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "aa-orches-ts-stress-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));

  const workers = 24;
  const startAtMs = Date.now() + 250;
  const workerScript = `
    import { upsertOrchesSessionsCache } from ${JSON.stringify(DIST_ORCHES_CLIENT)};
    const dataDir = process.env.W_DIR;
    const id = Number(process.env.W_ID);
    const startAt = Number(process.env.W_START);
    const wait = startAt - Date.now();
    if (wait > 0) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
    }
    const devId = "dev-ts-" + String(id).padStart(2, "0");
    const uniqueSid = "codex:ts-unique-" + String(id).padStart(2, "0");
    const handles = upsertOrchesSessionsCache(dataDir, [
      { sessionId: uniqueSid, deviceId: devId, deviceName: "host-" + id, title: "TS " + id, agent: "codex" },
      { sessionId: "codex:copy", deviceId: devId, deviceName: "host-" + id, title: "TS Copy " + id, agent: "codex" },
    ]);
    process.stdout.write(JSON.stringify({ id, devId, uniqueSid, handles }) + "\\n");
  `;

  const runs = Array.from({ length: workers }, (_, id) =>
    new Promise<{ id: number; devId: string; uniqueSid: string; handles: string[] }>((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", workerScript], {
        env: { ...process.env, W_DIR: dataDir, W_ID: String(id), W_START: String(startAtMs) },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      child.stdout.on("data", (d) => { out += d.toString("utf8"); });
      child.stderr.on("data", (d) => { err += d.toString("utf8"); });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code !== 0) {
          reject(new Error(`TS worker ${id} exited ${code}: ${err} ${out}`));
          return;
        }
        try {
          resolve(JSON.parse(out.trim()));
        } catch (parseErr) {
          reject(new Error(`TS worker ${id} invalid JSON (${String(parseErr)}): ${out}`));
        }
      });
    }),
  );

  const results = await Promise.all(runs);
  const seen = new Map<string, { devId: string; sid: string }>();
  for (const r of results) {
    assert.equal(r.handles.length, 2);
    const pairs: Array<[string, string]> = [
      [r.handles[0]!, r.uniqueSid],
      [r.handles[1]!, "codex:copy"],
    ];
    for (const [h, sid] of pairs) {
      assert.ok(h, `empty handle for worker ${r.id} (${sid})`);
      assert.equal(seen.has(h), false, `duplicate handle ${h} allocated across workers`);
      seen.set(h, { devId: r.devId, sid });
    }
  }
  assert.equal(seen.size, workers * 2);

  for (const [handle, want] of seen.entries()) {
    const got = lookupSessionByHandle(dataDir, handle);
    assert.ok(got, `reverse lookup miss for handle ${handle}`);
    assert.equal(got.device_id, want.devId);
    assert.equal(got.session_id, want.sid);
    assert.equal(got.handle, handle);
  }
  assert.equal(lookupCachedSessionsById(dataDir, "codex:copy").length, workers);
  assert.deepEqual(readdirSync(dataDir), [ORCHES_CACHE_FILE]);
});

test("Go orches-cli and TS connector-v3 share lock & composite cache cleanly under concurrent cross-runtime contention", async (t) => {
  const orchesGoDir = [
    path.join(REPO_ROOT, "orches-cli-alpha"),
    path.join(REPO_ROOT, "orches-cli"),
  ].find((dir) => existsSync(path.join(dir, "go.mod")));
  if (!orchesGoDir) {
    t.skip("orches-cli directory not present");
    return;
  }
  const goCheck = spawnSync("go", ["version"], { encoding: "utf8" });
  if (goCheck.status !== 0) {
    t.skip("go toolchain not installed");
    return;
  }

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "aa-orches-interop-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  const dataDir = path.join(tmpDir, "data");
  mkdirSync(dataDir, { recursive: true });
  const goBin = path.join(tmpDir, process.platform === "win32" ? "orches.exe" : "orches");

  const build = spawnSync("go", ["build", "-o", goBin, "./cmd/orches"], {
    cwd: orchesGoDir,
    encoding: "utf8",
  });
  assert.equal(build.status, 0, `failed to build Go orches: ${build.stderr}`);

  // Mock MCP server that returns a deterministic session keyed by the worker's `--query` tag.
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
    const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      id?: number;
      method?: string;
      params?: { name?: string; arguments?: Record<string, unknown> };
    };
    const reply = (result: unknown) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id ?? 1, result }));
    };
    if (rpc.method === "initialize") {
      reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "interop", version: "3.0.0" } });
      return;
    }
    const name = String(rpc.params?.name ?? "");
    const args = rpc.params?.arguments ?? {};
    const ok = (payload: unknown) => reply({ content: [{ type: "text", text: JSON.stringify(payload) }], isError: false });

    if (name === "list_sessions") {
      const tag = String(args.query ?? "go-0");
      ok({
        sessions: [
          {
            id: "codex:copy",
            title: `Interop ${tag}`,
            agent: "codex",
            device_id: `dev-${tag}`,
            device_name: tag,
            state: "idle",
            updated_at: new Date().toISOString(),
          },
        ],
        total: 1,
        offset: 0,
        has_more: false,
      });
      return;
    }
    if (name === "read_session") {
      ok({
        session: {
          id: String(args.session_id ?? ""),
          device_id: String(args.device_id ?? ""),
          title: "Verified",
          agent: "codex",
          status: "idle",
        },
        turns: [],
      });
      return;
    }
    ok({ ok: true });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  assert(addr && typeof addr === "object");
  const endpoint = `http://127.0.0.1:${addr.port}/mcp`;

  const goWorkers = 8;
  const tsWorkers = 8;
  const startAtMs = Date.now() + 200;

  const tsWorkerScript = `
    import { upsertOrchesSessionsCache } from ${JSON.stringify(DIST_ORCHES_CLIENT)};
    const dataDir = process.env.W_DIR;
    const tag = process.env.W_TAG;
    const wait = Number(process.env.W_START) - Date.now();
    if (wait > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
    const handles = upsertOrchesSessionsCache(dataDir, [
      { sessionId: "codex:copy", deviceId: "dev-" + tag, deviceName: tag, title: "Interop " + tag, agent: "codex" },
    ]);
    process.stdout.write(JSON.stringify({ devId: "dev-" + tag, sid: "codex:copy", handle: handles[0] }) + "\\n");
  `;

  type InteropOut = { devId: string; sid: string; handle: string };
  const promises: Array<Promise<InteropOut>> = [];

  for (let i = 0; i < goWorkers; i += 1) {
    const tag = `go-${i}`;
    promises.push(
      new Promise<InteropOut>((resolve, reject) => {
        const waitMs = Math.max(0, startAtMs - Date.now());
        setTimeout(() => {
          const child = spawn(
            goBin,
            ["--data-dir", dataDir, "--endpoint", endpoint, "--token", "tok", "sessions", "-q", tag, "--json"],
            { stdio: ["ignore", "pipe", "pipe"] },
          );
          let out = "";
          let err = "";
          child.stdout.on("data", (d) => { out += d.toString("utf8"); });
          child.stderr.on("data", (d) => { err += d.toString("utf8"); });
          child.on("error", reject);
          child.on("close", (code) => {
            if (code !== 0) {
              reject(new Error(`Go worker ${tag} exited ${code}: ${err} ${out}`));
              return;
            }
            const parsed = JSON.parse(out) as { data: { sessions: Array<{ id: string; device_id: string; handle?: string }> } };
            const s = parsed.data.sessions[0]!;
            resolve({ devId: s.device_id, sid: s.id, handle: s.handle ?? "" });
          });
        }, waitMs);
      }),
    );
  }

  for (let i = 0; i < tsWorkers; i += 1) {
    const tag = `ts-${i}`;
    promises.push(
      new Promise<InteropOut>((resolve, reject) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", tsWorkerScript], {
          env: { ...process.env, W_DIR: dataDir, W_TAG: tag, W_START: String(startAtMs) },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let out = "";
        let err = "";
        child.stdout.on("data", (d) => { out += d.toString("utf8"); });
        child.stderr.on("data", (d) => { err += d.toString("utf8"); });
        child.on("error", reject);
        child.on("close", (code) => {
          if (code !== 0) {
            reject(new Error(`TS worker ${tag} exited ${code}: ${err} ${out}`));
            return;
          }
          resolve(JSON.parse(out.trim()) as InteropOut);
        });
      }),
    );
  }

  const results = await Promise.all(promises);
  const seen = new Map<string, { devId: string; sid: string }>();
  for (const r of results) {
    assert.ok(r.handle, `empty handle for ${r.devId}`);
    assert.equal(seen.has(r.handle), false, `Go+TS handle collision on ${r.handle}`);
    seen.set(r.handle, { devId: r.devId, sid: r.sid });
  }
  assert.equal(seen.size, goWorkers + tsWorkers);

  // Verify TS reads every handle accurately (both Go-allocated and TS-allocated).
  for (const [handle, want] of seen.entries()) {
    const got = lookupSessionByHandle(dataDir, handle);
    assert.ok(got, `TS lookup miss for ${handle}`);
    assert.equal(got.device_id, want.devId);
    assert.equal(got.session_id, want.sid);
  }

  // Verify Go binary accurately resolves a TS-allocated handle too (async spawn so our in-process HTTP server responds!).
  const tsEntry = results.find((r) => r.devId.startsWith("dev-ts-"))!;
  const goRead = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(
      goBin,
      ["--data-dir", dataDir, "--endpoint", endpoint, "--token", "tok", "sessions", "read", tsEntry.handle, "--json"],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
  assert.equal(goRead.code, 0, `Go read of TS handle failed: ${goRead.stderr} ${goRead.stdout}`);
  const goReadParsed = JSON.parse(goRead.stdout) as { data: { session: { id: string; device_id: string } } };
  assert.equal(goReadParsed.data.session.device_id, tsEntry.devId);
  assert.equal(goReadParsed.data.session.id, tsEntry.sid);
  assert.deepEqual(readdirSync(dataDir), [ORCHES_CACHE_FILE]);
});
