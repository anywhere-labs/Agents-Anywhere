import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { fetchDriveFile, DeviceOpsError } from "../src/runtime/device/device-ops.js";
import { AgentProcess, type AgentHandle } from "../src/runtime/agents/agent-process.js";
import {
  buildFrpcToml,
  DefaultFrpcRunner,
  PreviewManager,
  type FrpcRunner,
  type PreviewControlApi,
} from "../src/runtime/preview/preview-manager.js";
import { CloudClient, CloudHttpError } from "../src/host/cloud-client.js";
import { ConnectorHost } from "../src/host/connector-host.js";
import { ConnectorLock, lockFilePath } from "../src/storage/lock.js";
import { LogStore } from "../src/storage/log-store.js";

function makeTempDir(t: test.TestContext, prefix = "aa-v3-stab-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("ConnectorLock reclaims stale lock atomically without clobbering a concurrently created live lock", async (t) => {
  const dir = makeTempDir(t);
  const lPath = lockFilePath(dir);
  writeFileSync(
    lPath,
    JSON.stringify({
      v: 1,
      pid: 999_999,
      started_at: new Date(Date.now() - 60_000).toISOString(),
      instance_nonce: "stale-nonce-1",
      mode: "rpc",
      connector_version: "3.0.0",
    }),
  );

  // Two contenders race to reclaim the same stale lock simultaneously; exactly one must win.
  const results = await Promise.allSettled([
    ConnectorLock.acquire({
      dataDir: dir,
      mode: "rpc",
      connectorVersion: "3.0.0",
      isPidAlive: (pid) => pid === process.pid,
      isConnectorProcess: async () => true,
      startupGraceMs: 20,
      pollIntervalMs: 5,
    }),
    ConnectorLock.acquire({
      dataDir: dir,
      mode: "rpc",
      connectorVersion: "3.0.0",
      isPidAlive: (pid) => pid === process.pid,
      isConnectorProcess: async () => true,
      startupGraceMs: 20,
      pollIntervalMs: 5,
    }),
  ]);

  const winners = results.filter(
    (r): r is PromiseFulfilledResult<ConnectorLock> => r.status === "fulfilled",
  );
  const losers = results.filter((r) => r.status === "rejected");
  assert.equal(winners.length, 1);
  assert.equal(losers.length, 1);

  const onDisk = JSON.parse(readFileSync(lPath, "utf8")) as { instance_nonce: string };
  assert.equal(onDisk.instance_nonce, winners[0]!.value.instanceNonce);
  winners[0]!.value.release();
  assert.equal(existsSync(lPath), false);
});

test("fetchDriveFile streams AES-256-GCM decryption across tiny chunk boundaries and honors abort", async (t) => {
  const dir = makeTempDir(t);
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const plaintext = Buffer.from("Hello streaming drive decryption! ".repeat(500), "utf8");
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from("aad-v3", "utf8"));
  const encrypted = Buffer.concat([iv, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  const plainSha = createHash("sha256").update(plaintext).digest("hex");

  // Feed 7-byte chunks so IV prefix (12B), ciphertext, and trailing auth tag (16B) all span chunks.
  const mockFetch: typeof fetch = async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < encrypted.byteLength; i += 7) {
            controller.enqueue(encrypted.subarray(i, Math.min(i + 7, encrypted.byteLength)));
          }
          controller.close();
        },
      }),
      { status: 200 },
    );

  const saved = await fetchDriveFile(dir, {
    downloadUrl: "https://example.test/drive/blob",
    filename: "report.txt",
    sha256Hex: plainSha,
    aesGcmKeyBase64Url: key.toString("base64url"),
    aad: "aad-v3",
    fetchImpl: mockFetch,
  });

  assert.equal(saved.size_bytes, plaintext.byteLength);
  assert.equal(saved.sha256, plainSha);
  assert.deepEqual(readFileSync(saved.path), plaintext);

  // Verify pre-aborted signal rejects cleanly with drive_failed
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () =>
      fetchDriveFile(dir, {
        downloadUrl: "https://example.test/drive/blob",
        filename: "aborted.txt",
        signal: ac.signal,
        fetchImpl: async (_url, init) => {
          if (init?.signal?.aborted) throw new Error("aborted");
          return new Response("ok", { status: 200 });
        },
      }),
    (err: unknown) => err instanceof DeviceOpsError && err.code === "drive_failed",
  );
});

test("AgentProcess.stop during in-flight start closes the late-resolving handle without unhandled rejection", async () => {
  let resolveFactory!: (h: AgentHandle) => void;
  let markFactoryEntered!: () => void;
  const factoryEntered = new Promise<void>((resolve) => {
    markFactoryEntered = resolve;
  });
  let closed = false;
  let aborted = false;

  const proc = new AgentProcess({
    agentId: "slow-agent",
    title: "Slow Agent",
    defaultCwd: process.cwd(),
    startupTimeoutMs: 10_000,
    factory: ({ signal }) => {
      markFactoryEntered();
      signal?.addEventListener("abort", () => {
        aborted = true;
      });
      return new Promise<AgentHandle>((resolve) => {
        resolveFactory = resolve;
      });
    },
  });

  const startPromise = proc.start({
    agentId: "slow-agent",
    name: "Slow Agent",
    protocol: "acp",
    native: null,
    command: "slow",
    args: [],
    env: {},
    fingerprint: "fp-1",
  });
  // Attach rejection handler since stop() cancels start().
  startPromise.catch(() => undefined);

  await factoryEntered;
  await proc.stop();
  assert.equal(aborted, true);

  // Simulate adapter resolving late after stop() already returned.
  resolveFactory({
    handler: {} as AgentHandle["handler"],
    async close() {
      closed = true;
    },
    onExit: () => () => undefined,
  });

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(closed, true);
});

test("LogStore asyncWrite buffers writes cleanly, flushes to disk, and serves ring + async disk reads", async (t) => {
  const dir = makeTempDir(t);
  const logs = new LogStore(dir, {
    asyncWrite: true,
    ringBufferSize: 10,
    maxSegmentBytes: 1024,
    maxSegments: 5,
  });

  for (let i = 0; i < 25; i += 1) {
    logs.info("stab", `async-line-${i}`);
  }

  // Recent items are immediately readable from RAM ring without blocking disk reads.
  const recent = await logs.listAsync({ limit: 5 });
  assert.equal(recent.entries.length, 5);
  assert.equal(recent.entries[4]!.message, "async-line-24");

  await logs.flush();
  // Older items beyond ringBufferSize are read asynchronously from disk segments.
  const older = await logs.listAsync({ limit: 10, before_seq: recent.entries[0]!.seq });
  assert.equal(older.entries.length, 10);
  assert.ok(older.entries[0]!.seq < recent.entries[0]!.seq);
});

test("PreviewManager emits loginFailExit=true, terminates frpc on fatal slot rejection, and evicts crashed slots", async (t) => {
  const dir = makeTempDir(t);
  const toml = buildFrpcToml({
    previewId: "pv_x",
    localHost: "127.0.0.1",
    localPort: 3000,
    subdomain: "sub-x",
    frpServerAddr: "frp.example.test:7000",
    previewTicket: "tk",
    onExit: () => undefined,
  });
  assert.ok(toml.includes("loginFailExit = true"));
  assert.ok(toml.includes("poolCount = 3"));

  const closedSlots: string[] = [];
  const controlApi: PreviewControlApi = {
    async createSlot(input) {
      return {
        preview_id: "pv_fatal_1",
        url: "https://pv-fatal.example.test",
        subdomain: "pv-fatal",
        frp_server_addr: "frp.example.test:7000",
        preview_ticket: "tk_fatal",
        visibility: input.visibility,
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      };
    },
    async updateSlot(input) {
      return { preview_id: input.preview_id, visibility: input.visibility ?? "private" };
    },
    async closeSlot(id) {
      closedSlots.push(id);
    },
  };

  // Real child process that first reports proxy ready, then emits the exact frps expired-slot rejection line and stays alive unless killed.
  const fakeFrpc = `
    process.stdout.write("2026/12/09 15:00:00 [I] [proxy_wrapper.go:180] [preview-pv_fatal_1] start proxy success\\n");
    setTimeout(() => {
      process.stderr.write("register control error: preview slot not found or expired\\n");
    }, 80);
    setInterval(() => {}, 1000);
  `;
  const runner: FrpcRunner = new DefaultFrpcRunner({
    dataDir: dir,
    frpcBinary: process.execPath,
    extraArgs: ["-e", fakeFrpc, "--"],
    killGraceMs: 500,
  });

  const mgr = new PreviewManager({ controlApi, frpcRunner: runner, maxPreviews: 1 });
  t.after(async () => {
    await mgr.disposeAll();
  });

  await mgr.open({ local_port: 3000 });
  const deadline = Date.now() + 5_000;
  while (mgr.list().length > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(mgr.list().length, 0, "crashed/rejected preview must be evicted from active slots");
  assert.ok(closedSlots.includes("pv_fatal_1"), "server slot must be closed best-effort");

  // Also verify fatal rejection DURING startup fails open() promptly and closes the server slot cleanly.
  const startupRejectFrpc = `
    process.stderr.write("register control error: invalid preview ticket\\n");
    setInterval(() => {}, 1000);
  `;
  const closedStartup: string[] = [];
  const startupMgr = new PreviewManager({
    controlApi: {
      ...controlApi,
      async createSlot(input) {
        const g = await controlApi.createSlot(input);
        return { ...g, preview_id: "pv_fatal_startup" };
      },
      async closeSlot(id) {
        closedStartup.push(id);
      },
    },
    frpcRunner: new DefaultFrpcRunner({
      dataDir: dir,
      frpcBinary: process.execPath,
      extraArgs: ["-e", startupRejectFrpc, "--"],
      killGraceMs: 500,
    }),
  });
  t.after(async () => {
    await startupMgr.disposeAll();
  });
  await assert.rejects(() => startupMgr.open({ local_port: 3000 }), /frpc_failed/);
  assert.equal(startupMgr.list().length, 0);
  assert.ok(closedStartup.includes("pv_fatal_startup"));
});

test("ConnectorHost clears stored auth on HTTP 401 refresh instead of looping forever", async (t) => {
  const dir = makeTempDir(t);
  let refreshCalls = 0;

  const mockCloud = {
    async refreshAccessToken() {
      refreshCalls += 1;
      throw new CloudHttpError(401, "refresh token revoked", { detail: "revoked" }, "unauthenticated");
    },
    createPreviewControlApi() {
      return {
        createSlot: async () => {
          throw new Error("unused");
        },
        updateSlot: async () => {
          throw new Error("unused");
        },
        closeSlot: async () => undefined,
      };
    },
  } as unknown as CloudClient;

  const host = new ConnectorHost({
    dataDir: dir,
    skipLock: true,
    port: 0,
    mcpPort: 0,
    cloudClient: mockCloud,
    enablePresence: false,
  });
  await host.start();
  t.after(async () => {
    await host.stop();
  });

  // Seed an expired auth session with a refresh token.
  const profileId = "prof_401_test";
  host.stateDb.upsertProfileAuth(profileId, "https://control.example.test", "usr_1", {
    accessToken: "expired-access",
    refreshToken: "revoked-refresh",
    accessLevel: "full",
    expiresAt: new Date(Date.now() - 60_000).toISOString(),
    user: { id: "usr_1", email: "u@example.test", name: "User" },
  });
  host.stateDb.setActiveProfileId(profileId);

  // First call hits /auth/refresh -> 401 -> clears profile.auth immediately.
  await assert.rejects(() => host.getAccessToken({ minValiditySeconds: 60 }));
  assert.equal(refreshCalls, 1);
  assert.equal(host.getAuthStatus().logged_in, false);

  // Subsequent call fails locally with not_logged_in without ever hitting /auth/refresh again!
  await assert.rejects(() => host.getAccessToken({ minValiditySeconds: 60 }));
  assert.equal(refreshCalls, 1);
});
