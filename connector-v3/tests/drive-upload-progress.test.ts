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

test("pushDriveFile streams single-pass SHA-256 and emits throttled upload progress", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "aa-v3-drive-progress-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  // 2 MiB random payload so multiple stream chunks flow through the HTTP server.
  const payload = randomBytes(2 * 1024 * 1024);
  const expectedSha = createHash("sha256").update(payload).digest("hex");
  const filePath = path.join(dir, "payload.bin");
  await fs.writeFile(filePath, payload);

  const receivedChunks: Buffer[] = [];
  let contentLengthHeader: string | undefined;
  const server = http.createServer((req, res) => {
    contentLengthHeader = req.headers["content-length"];
    req.on("data", (chunk: Buffer) => {
      receivedChunks.push(chunk);
      // Throttle reads slightly so the interval progress callback fires mid-stream.
      req.pause();
      setTimeout(() => req.resume(), 12);
    });
    req.on("end", () => {
      res.writeHead(200, { ETag: '"etag-stream-1"' });
      res.end("ok");
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");

  const progressEvents: PushDriveFileProgress[] = [];
  const result = await pushDriveFile({
    filePath,
    uploadUrl: `http://127.0.0.1:${addr.port}/upload`,
    expectedSha256: expectedSha,
    progressIntervalMs: 80,
    onProgress: (p) => progressEvents.push(p),
  });

  assert.equal(contentLengthHeader, String(payload.length));
  assert.equal(Buffer.concat(receivedChunks).equals(payload), true);
  assert.equal(result.size_bytes, payload.length);
  assert.equal(result.sha256, expectedSha);
  assert.equal(result.etag, "etag-stream-1");

  // At least one intermediate tick + final completion tick, monotonically non-decreasing.
  assert.ok(progressEvents.length >= 2, `expected >= 2 progress ticks, got ${progressEvents.length}`);
  for (let i = 1; i < progressEvents.length; i++) {
    assert.ok(progressEvents[i]!.transferredBytes >= progressEvents[i - 1]!.transferredBytes);
    assert.equal(progressEvents[i]!.totalBytes, payload.length);
  }
  assert.equal(progressEvents[progressEvents.length - 1]!.transferredBytes, payload.length);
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
