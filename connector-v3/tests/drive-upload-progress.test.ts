import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { CloudClient } from "../src/host/cloud-client.js";
import { pushDriveFile, type PushDriveFileProgress } from "../src/runtime/device/device-ops.js";
import { DeviceService } from "../src/services/device-service.js";
import { StateDb } from "../src/storage/state-db.js";

test("pushDriveFile reports only consumed bytes once per second and flushes the last chunk", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"] });
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "aa-v3-drive-progress-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const payload = randomBytes(2 * 1024 * 1024);
  const expectedSha = createHash("sha256").update(payload).digest("hex");
  const filePath = path.join(dir, "payload.bin");
  await fs.writeFile(filePath, payload);

  // A slow HTTP server may still buffer the entire PUT locally. Control reads at the
  // fetch boundary so the test doesn't depend on socket sizes or filesystem speed.
  const receivedChunks: Uint8Array[] = [];
  const progressEvents: PushDriveFileProgress[] = [];
  const result = await pushDriveFile({
    filePath,
    uploadUrl: "https://example.test/upload",
    fetchImpl: async (_, init) => {
      assert.equal(new Headers(init?.headers).get("content-length"), String(payload.length));
      assert.ok(init?.body instanceof ReadableStream);
      const reader = init.body.getReader();
      let received = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        receivedChunks.push(value);
        received += value.byteLength;
        if (receivedChunks.length <= 2) {
          t.mock.timers.tick(999);
          assert.equal(progressEvents.length, receivedChunks.length - 1);
          t.mock.timers.tick(1);
          assert.deepEqual(progressEvents.at(-1), {
            transferredBytes: received,
            totalBytes: payload.length,
            bytesPerSecond: value.byteLength,
          });
        }
      }
      // The PUT is still pending even when fetch has pulled the entire file.
      t.mock.timers.tick(1000);
      assert.equal(progressEvents.length, 2);
      assert.ok(progressEvents[1]!.transferredBytes < payload.length);
      return new Response(null, { headers: { ETag: '"etag-stream-1"' } });
    },
    onProgress: (p) => progressEvents.push(p),
  });

  assert.equal(Buffer.concat(receivedChunks).equals(payload), true);
  assert.equal(result.size_bytes, payload.length);
  assert.equal(result.sha256, expectedSha);
  assert.equal(result.etag, "etag-stream-1");
  t.mock.timers.tick(1000);
  assert.equal(progressEvents.length, 3);
  assert.equal(progressEvents.at(-1)!.transferredBytes, payload.length);
});

test("pushDriveFile never reports completion on a failed or truncated PUT", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"] });
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "aa-v3-drive-failure-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, "payload.bin");
  const payload = randomBytes(256 * 1024);
  await fs.writeFile(filePath, payload);

  for (const status of [503, 200]) {
    const progressEvents: PushDriveFileProgress[] = [];
    await assert.rejects(
      pushDriveFile({
        filePath,
        uploadUrl: "https://example.test/upload",
        expectedSha256: createHash("sha256").update(payload).digest("hex"),
        fetchImpl: async (_, init) => {
          assert.ok(init?.body instanceof ReadableStream);
          if (status === 503) {
            await new Response(init.body).arrayBuffer();
          } else {
            await init.body.getReader().read();
          }
          t.mock.timers.tick(1000);
          return new Response(null, { status });
        },
        onProgress: (p) => progressEvents.push(p),
      }),
      status === 503 ? /HTTP 503/ : /entire file/,
    );
    t.mock.timers.tick(2000);
    assert.equal(progressEvents.length, status === 503 ? 0 : 1);
    assert.ok(progressEvents.every((p) => p.transferredBytes < p.totalBytes));
  }
});

test("DeviceService.push_drive_file forwards file_id progress events to onDriveUploadProgress", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "aa-v3-dev-push-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const dataDir = path.join(dir, "state");
  await fs.mkdir(dataDir, { recursive: true });
  const stateDb = new StateDb(dataDir);
  t.after(() => stateDb.close());

  const payload = randomBytes(256 * 1024);
  const sha = createHash("sha256").update(payload).digest("hex");
  const filePath = path.join(dir, "clip.bin");
  await fs.writeFile(filePath, payload);

  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { ETag: '"etag-dev-2"' });
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");

  const reported: Array<{ fileId: string; transferredBytes: number; totalBytes: number }> = [];
  const svc = new DeviceService({
    stateDb,
    dataDir,
    onDriveUploadProgress: (ev) => {
      reported.push({
        fileId: ev.fileId,
        transferredBytes: ev.transferredBytes,
        totalBytes: ev.totalBytes,
      });
    },
  });

  const res = await svc.push_drive_file(
    filePath,
    `http://127.0.0.1:${addr.port}/put`,
    undefined,
    "drv_test_123",
    sha,
    { metadata: {}, signal: new AbortController().signal } as never,
  );
  assert.equal(res.sha256, sha);
  assert.equal(res.etag, "etag-dev-2");
  assert.ok(reported.length >= 1);
  assert.equal(reported[reported.length - 1]!.fileId, "drv_test_123");
  assert.equal(reported[reported.length - 1]!.transferredBytes, payload.length);
  assert.equal(reported[reported.length - 1]!.totalBytes, payload.length);
});

test("CloudClient.reportDriveUploadProgress posts device-authenticated progress payload", async () => {
  const seen: Array<{ url: string; method: string; headers: Headers; body: Record<string, unknown> }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    seen.push({
      url,
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
    });
    return new Response(JSON.stringify({ id: "drv_abc", status: "uploading" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  const client = new CloudClient({ fetchImpl });
  await client.reportDriveUploadProgress("https://api.example.test/", {
    deviceId: "dev-1",
    deviceSecret: "sec-xyz",
    fileId: "drv_abc",
    phase: "uploading",
    transferredBytes: 123456.9,
    totalBytes: 500000,
    bytesPerSecond: 65536.4,
  });

  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.method, "POST");
  assert.equal(seen[0]!.url, "https://api.example.test/drive/uploads/drv_abc/progress");
  assert.equal(seen[0]!.headers.get("X-AA-Device-Id"), "dev-1");
  assert.equal(seen[0]!.headers.get("X-AA-Device-Secret"), "sec-xyz");
  assert.deepEqual(seen[0]!.body, {
    phase: "uploading",
    transferred_bytes: 123456,
    total_bytes: 500000,
    bytes_per_second: 65536,
  });
});
