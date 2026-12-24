import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { enableStrictMode, makeTempDir, waitFor } from "./_helpers/test-helpers.js";

import {
  contractWarnings,
  LocalRouter,
  Mesh,
  MeshCallError,
  renderContract,
  type RpcContext,
} from "meshcall";

import type { CallerIdentity } from "../src/common/caller.js";
import { fsRead, MAX_ATTACHMENT_BYTES, MAX_FS_READ_BYTES, pushDriveFile } from "../src/runtime/device/device-ops.js";
import { isTelemetryDisabledByEnv } from "../src/runtime/telemetry/telemetry-reporter.js";
import { DeviceService } from "../src/services/device-service.js";
import { LogsService } from "../src/services/logs-service.js";
import { LogStore, type LogEntry } from "../src/storage/log-store.js";
import { StateDb } from "../src/storage/state-db.js";

const INSTANCE_ID = "dev-s2b-1";

async function createDeviceRpcHarness(t: test.TestContext, prefix: string) {
  enableStrictMode(t);
  const dataDir = makeTempDir(t, `${prefix}-data-`);
  const workDir = makeTempDir(t, `${prefix}-work-`);
  const stateDb = new StateDb(dataDir);
  t.after(() => stateDb.close());

  const revokedHooks: Array<{ clientPubKey: string; profileId: string }> = [];
  const changedSessionIds: string[] = [];

  const resolveCaller = (ctx: RpcContext): CallerIdentity => {
    if (ctx.metadata["x-caller-kind"] === "mcp") {
      return { surface: "remote", kind: "mcp", clientId: "principal:mcp-bot" };
    }
    return { surface: "local", kind: "local_client", clientId: "local:test" };
  };

  const deviceSvc = new DeviceService({
    stateDb,
    dataDir,
    connectorVersion: "3.0.0-test",
    deviceName: "TestMac",
    resolveCaller,
    onRevokeClient: (clientPubKey, profileId) => {
      revokedHooks.push({ clientPubKey, profileId });
    },
    onSessionMetaChanged: (sessionId) => {
      changedSessionIds.push(sessionId);
    },
  });

  const router = await LocalRouter.start({ port: 0 });
  const serverMesh = new Mesh(router).mount(deviceSvc, {
    instanceId: INSTANCE_ID,
    accessLog: false,
    strict: true,
  });
  const serving = await serverMesh.startServing({
    instanceId: INSTANCE_ID,
    accessLog: false,
    strict: true,
  });
  const clientMesh = await Mesh.connect(router);
  t.after(async () => {
    await clientMesh.close().catch(() => undefined);
    await serving[Symbol.asyncDispose]().catch(() => undefined);
    await router.stop().catch(() => undefined);
  });

  const call = <Req, Res>(method: string, req: Req, metadata?: Record<string, string>) =>
    clientMesh.unary<Req, Res>("aa.v3.Device", method, req, {
      instance: INSTANCE_ID,
      ...(metadata ? { metadata } : {}),
    });

  return { dataDir, workDir, stateDb, deviceSvc, call, revokedHooks, changedSessionIds };
}

test("LogsService list & watch stream with filtering, pagination, and abort cleanup under MESHCALL_STRICT=1", { timeout: 20_000 }, async (t) => {
  enableStrictMode(t);
  const dataDir = makeTempDir(t, "aa-s2b-logs-");
  const logStore = new LogStore(dataDir);
  const logsSvc = new LogsService({ logStore });

  assert.equal(contractWarnings(LogsService).length, 0);
  const contractJson = renderContract([logsSvc]);
  assert.ok(contractJson.includes('"aa.v3.Logs"'));
  assert.ok(contractJson.includes('"LogEntry"'));
  assert.ok(contractJson.includes('"LogsListResponse"'));

  logStore.debug("boot", "debug line 1");
  logStore.info("router", "router ready");
  logStore.warn("frpc", "warn line 1");
  logStore.error("router", "router error token=mt_secret_value");

  await using router = await LocalRouter.start({ port: 0 });
  const serverMesh = new Mesh(router).mount(logsSvc, {
    instanceId: INSTANCE_ID,
    accessLog: false,
    strict: true,
  });
  await using _serving = await serverMesh.startServing({
    instanceId: INSTANCE_ID,
    accessLog: false,
    strict: true,
  });
  await using clientMesh = await Mesh.connect(router);

  // Targeted check: missing instance must fail.
  await assert.rejects(
    () => clientMesh.unary("aa.v3.Logs", "list", {}),
    (err: unknown) => err instanceof MeshCallError && err.code === "invalid_argument",
  );

  // Paginated list with filter
  const page1 = await clientMesh.unary<
    { limit?: number; min_level?: string; source?: string },
    { entries: LogEntry[]; has_more: boolean }
  >("aa.v3.Logs", "list", { limit: 2, min_level: "info" }, { instance: INSTANCE_ID });
  assert.equal(page1.entries.length, 2);
  assert.equal(page1.has_more, true);
  assert.equal(page1.entries[0]!.source, "frpc");
  assert.equal(page1.entries[1]!.source, "router");
  assert.ok(!page1.entries[1]!.message.includes("mt_secret_value"));

  const page2 = await clientMesh.unary<
    { limit?: number; before_seq?: number; min_level?: string },
    { entries: LogEntry[]; has_more: boolean }
  >(
    "aa.v3.Logs",
    "list",
    { limit: 10, before_seq: page1.entries[0]!.seq, min_level: "info" },
    { instance: INSTANCE_ID },
  );
  assert.equal(page2.entries.length, 1);
  assert.equal(page2.has_more, false);
  assert.equal(page2.entries[0]!.message, "router ready");

  // Watch with tail + live emission + cancel cleanup
  const stream = clientMesh.serverStream<
    { tail?: number; min_level?: string; source?: string },
    LogEntry
  >("aa.v3.Logs", "watch", { tail: 1, source: "router" }, { instance: INSTANCE_ID });

  const first = await stream.next();
  assert.equal(first.done, false);
  assert.equal(first.value.source, "router");
  assert.equal(first.value.level, "error");

  // Non-matching source should not be emitted; matching source should be emitted live.
  logStore.info("other", "ignored log");
  logStore.info("router", "live router event");

  const second = await stream.next();
  assert.equal(second.done, false);
  assert.equal(second.value.message, "live router event");

  await stream.cancel("test_done");
  // Wait briefly for server-side abort propagation and verify subscribe cleaned up.
  await new Promise((r) => setTimeout(r, 50));
  const internalSubs = (logStore as unknown as { subscribers: Set<unknown> }).subscribers;
  assert.equal(internalSubs.size, 0);
});

test("DeviceService info, settings update, strict contract, and MCP write rejection", { timeout: 20_000 }, async (t) => {
  const { workDir, deviceSvc, call } = await createDeviceRpcHarness(t, "aa-s2b-info");

  assert.equal(contractWarnings(DeviceService).length, 0);
  const contractJson = renderContract([deviceSvc]);
  assert.ok(contractJson.includes('"aa.v3.Device"'));
  assert.ok(contractJson.includes('"DeviceInfo"'));
  assert.ok(contractJson.includes('"SavedFileResponse"'));

  const initialInfo = await call<Record<string, never>, {
    device_id: string;
    device_name: string;
    platform: string;
    arch: string;
    hostname: string;
    os_release: string;
    connector_version: string;
    mode: string | null;
    allow_mcp: boolean;
    settings: { idle_sleep_seconds: number | null; sort_mode: string; default_cwd: string | null };
  }>("info", {});
  assert.equal(initialInfo.device_name, "TestMac");
  assert.equal(initialInfo.connector_version, "3.0.0-test");
  assert.equal(initialInfo.mode, null);
  assert.equal(initialInfo.allow_mcp, true);
  assert.equal(initialInfo.settings.sort_mode, "recent");
  assert.equal(initialInfo.settings.idle_sleep_seconds, 1800);

  // MCP caller is forbidden from Device write operations
  await assert.rejects(
    () => call("update_settings", { sort_mode: "manual" }, { "x-caller-kind": "mcp" }),
    (err: unknown) =>
      err instanceof MeshCallError &&
      err.code === "permission_denied" &&
      err.details?.reason === "mcp_forbidden",
  );

  const updatedSettings = await call<
    { idle_sleep_seconds?: number | null; sort_mode?: string; default_cwd?: string | null; device_name?: string | null; device_color?: string | null },
    { idle_sleep_seconds: number | null; sort_mode: string; default_cwd: string | null; device_name: string | null; device_color: string | null }
  >("update_settings", {
    idle_sleep_seconds: null,
    sort_mode: "manual",
    default_cwd: workDir,
    device_name: "Studio Mac",
    device_color: "emerald",
  });
  assert.deepEqual(updatedSettings, {
    idle_sleep_seconds: null,
    sort_mode: "manual",
    default_cwd: workDir,
    device_name: "Studio Mac",
    device_color: "emerald",
    terminal_proxy: { mode: "system", url: null, no_proxy: null },
    telemetry_enabled: true,
    telemetry_env_disabled: isTelemetryDisabledByEnv(),
  });
  const renamedInfo = await call<Record<string, never>, { device_name: string; device_color: string | null; node_version: string; uptime_seconds: number; max_rpc_file_bytes: number }>("info", {});
  assert.equal(renamedInfo.device_name, "Studio Mac");
  assert.equal(renamedInfo.device_color, "emerald");
  assert.equal(renamedInfo.node_version, process.version);
  assert.equal(typeof renamedInfo.uptime_seconds, "number");
  assert.equal(renamedInfo.max_rpc_file_bytes, MAX_ATTACHMENT_BYTES);
});

test("DeviceService projects: ensure dedup, recent vs manual reorder, pin, archive, and delete", { timeout: 20_000 }, async (t) => {
  const { workDir, call } = await createDeviceRpcHarness(t, "aa-s2b-projects");

  const projA = await call<{ cwd: string; name?: string }, { id: string; name: string; sort_key: string }>(
    "ensure_project",
    { cwd: path.join(workDir, "alpha"), name: "Alpha" },
  );
  const projASame = await call<{ cwd: string; name?: string }, { id: string; name: string }>(
    "ensure_project",
    { cwd: path.join(workDir, "alpha/") },
  );
  assert.equal(projASame.id, projA.id);

  await new Promise((r) => setTimeout(r, 15));
  const projB = await call<{ cwd: string; name?: string }, { id: string; name: string; sort_key: string }>(
    "ensure_project",
    { cwd: path.join(workDir, "beta"), name: "Beta" },
  );
  await new Promise((r) => setTimeout(r, 15));
  const projC = await call<{ cwd: string; name?: string }, { id: string; name: string; sort_key: string }>(
    "ensure_project",
    { cwd: path.join(workDir, "gamma"), name: "Gamma" },
  );

  const recentList = await call<{ sort_mode?: string }, { projects: Array<{ id: string }> }>(
    "list_projects",
    { sort_mode: "recent" },
  );
  assert.deepEqual(
    recentList.projects.map((p) => p.id),
    [projC.id, projB.id, projA.id],
  );

  const manualList1 = await call<{ sort_mode?: string }, { projects: Array<{ id: string }> }>(
    "list_projects",
    { sort_mode: "manual" },
  );
  assert.deepEqual(
    manualList1.projects.map((p) => p.id),
    [projC.id, projB.id, projA.id],
  );

  await call("reorder_project", { id: projC.id, prev_id: projB.id, next_id: projA.id });
  const manualList2 = await call<{ sort_mode?: string }, { projects: Array<{ id: string }> }>(
    "list_projects",
    { sort_mode: "manual" },
  );
  assert.deepEqual(
    manualList2.projects.map((p) => p.id),
    [projB.id, projC.id, projA.id],
  );

  await call("update_project", { id: projB.id, pinned: true, name: "Beta Pinned" });
  await call("update_project", { id: projA.id, archived: true });
  const activeProjects = await call<
    { include_archived?: boolean; sort_mode?: string },
    { projects: Array<{ id: string; name: string }> }
  >("list_projects", { include_archived: false, sort_mode: "manual" });
  assert.deepEqual(
    activeProjects.projects.map((p) => p.id),
    [projB.id, projC.id],
  );
  assert.equal(activeProjects.projects[0]!.name, "Beta Pinned");

  const deleted = await call<{ id: string }, { id: string; deleted: boolean }>("delete_project", {
    id: projA.id,
  });
  assert.equal(deleted.deleted, true);
});

test("DeviceService symmetrical FS: list, write, chunked 5 MiB read, fs_mkdir, and workspace attachments", { timeout: 20_000 }, async (t) => {
  const { workDir, call } = await createDeviceRpcHarness(t, "aa-s2b-fs");
  const fsDir = path.join(workDir, "fs-test");
  await call("fs_write", {
    file_path: path.join(fsDir, "hello.txt"),
    content: "Hello v3!\nLine 2\n",
  });
  await call("fs_write", {
    file_path: path.join(fsDir, ".secret"),
    content: "hidden",
  });
  const binBytes = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe]);
  await call("fs_write", {
    file_path: path.join(fsDir, "bin.dat"),
    content: binBytes.toString("base64"),
    encoding: "base64",
  });

  const listedNoHidden = await call<
    { dir_path: string; show_hidden?: boolean },
    { entries: Array<{ name: string }> }
  >("fs_list", { dir_path: fsDir, show_hidden: false });
  assert.deepEqual(
    listedNoHidden.entries.map((e) => e.name),
    ["bin.dat", "hello.txt"],
  );

  const listedWithHidden = await call<
    { dir_path: string; show_hidden?: boolean },
    { entries: Array<{ name: string }> }
  >("fs_list", { dir_path: fsDir, show_hidden: true });
  assert.ok(listedWithHidden.entries.some((e) => e.name === ".secret"));

  const readUtf8 = await call<
    { file_path: string; max_bytes?: number },
    { encoding: string; content: string; truncated: boolean }
  >("fs_read", { file_path: path.join(fsDir, "hello.txt") });
  assert.equal(readUtf8.encoding, "utf8");
  assert.equal(readUtf8.content, "Hello v3!\nLine 2\n");
  assert.equal(readUtf8.truncated, false);

  const readBin = await call<
    { file_path: string },
    { encoding: string; content: string; size_bytes: number }
  >("fs_read", { file_path: path.join(fsDir, "bin.dat") });
  assert.equal(readBin.encoding, "base64");
  assert.deepEqual(Buffer.from(readBin.content, "base64"), binBytes);

  // Verify 5 MiB cap and offset_bytes chunked reads on fs_read
  const bigFilePath = path.join(fsDir, "big.txt");
  const bigBuf = Buffer.concat([
    Buffer.alloc(MAX_FS_READ_BYTES, 0x41),
    Buffer.alloc(1024, 0x42),
  ]);
  writeFileSync(bigFilePath, bigBuf);
  const readBig = await call<
    { file_path: string; max_bytes?: number; offset_bytes?: number },
    { bytes_read: number; size_bytes: number; offset_bytes: number; truncated: boolean; eof: boolean; encoding: string }
  >("fs_read", { file_path: bigFilePath, max_bytes: MAX_FS_READ_BYTES + 4096 });
  assert.equal(readBig.bytes_read, MAX_FS_READ_BYTES);
  assert.equal(readBig.size_bytes, MAX_FS_READ_BYTES + 1024);

  // 3b. fs_mkdir: create, duplicate error, recursive idempotency, conflict with existing file
  const createdSubDir = path.join(fsDir, "new-folder");
  const mkdirRes = await call<
    { dir_path: string; recursive?: boolean },
    { path: string; name: string; created: boolean; mtime: string }
  >("fs_mkdir", { dir_path: createdSubDir });
  assert.equal(mkdirRes.created, true);
  assert.equal(mkdirRes.name, "new-folder");
  assert.ok(mkdirRes.path.endsWith("new-folder"));
  assert.ok(mkdirRes.mtime.length > 0);

  await assert.rejects(
    () => call("fs_mkdir", { dir_path: createdSubDir }),
    (err: unknown) => err instanceof MeshCallError && err.code === "failed_precondition" && err.details?.reason === "already_exists",
  );

  const mkdirIdempotent = await call<
    { dir_path: string; recursive?: boolean },
    { path: string; name: string; created: boolean; mtime: string }
  >("fs_mkdir", { dir_path: createdSubDir, recursive: true });
  assert.equal(mkdirIdempotent.created, false);
  assert.equal(mkdirIdempotent.name, "new-folder");

  const nestedDir = path.join(fsDir, "nested", "deep");
  const mkdirNested = await call<
    { dir_path: string; recursive?: boolean },
    { path: string; name: string; created: boolean; mtime: string }
  >("fs_mkdir", { dir_path: nestedDir, recursive: true });
  assert.equal(mkdirNested.created, true);
  assert.equal(mkdirNested.name, "deep");

  await assert.rejects(
    () => call("fs_mkdir", { dir_path: path.join(fsDir, "hello.txt"), recursive: true }),
    (err: unknown) => err instanceof MeshCallError && err.code === "failed_precondition" && err.details?.reason === "already_exists",
  );
  assert.equal(readBig.offset_bytes, 0);
  assert.equal(readBig.truncated, true);
  assert.equal(readBig.eof, false);
  assert.equal(readBig.encoding, "utf8");

  const readBigTail = await call<
    { file_path: string; max_bytes?: number; offset_bytes?: number },
    { bytes_read: number; size_bytes: number; offset_bytes: number; truncated: boolean; eof: boolean; encoding: string; content: string }
  >("fs_read", { file_path: bigFilePath, offset_bytes: MAX_FS_READ_BYTES });
  assert.equal(readBigTail.offset_bytes, MAX_FS_READ_BYTES);
  assert.equal(readBigTail.bytes_read, 1024);
  assert.equal(readBigTail.truncated, false);
  assert.equal(readBigTail.eof, true);
  assert.equal(readBigTail.encoding, "base64");
  assert.deepEqual(Buffer.from(readBigTail.content, "base64"), Buffer.alloc(1024, 0x42));

  // Verify save_attachment with workspace cwd places file inside <cwd>/.agents-anywhere/attachments/<session_id>/
  const savedWorkspaceAttachment = await call<
    { filename: string; data_base64: string; session_id?: string; cwd?: string },
    { path: string; size_bytes: number }
  >("save_attachment", {
    filename: "note.txt",
    data_base64: Buffer.from("workspace-note", "utf8").toString("base64"),
    session_id: "sess-1",
    cwd: fsDir,
  });
  assert.ok(savedWorkspaceAttachment.path.startsWith(path.join(fsDir, ".agents-anywhere", "attachments", "sess-1")));
  assert.equal(savedWorkspaceAttachment.size_bytes, 14);
});

test("fs_read ends a partial chunk on a UTF-8 character boundary and stays lossless for any bytes", async (t) => {
  const dir = makeTempDir(t, "aa-s2b-utf8-");
  const readChunks = async (name: string, data: Buffer, maxBytes: number) => {
    const file = path.join(dir, name);
    writeFileSync(file, data);
    const chunks: Array<{ encoding: string; bytes: Buffer }> = [];
    let offset = 0;
    let eof = false;
    while (!eof) {
      const res = await fsRead(file, maxBytes, offset);
      assert.ok(res.bytes_read > 0, `no progress at offset ${offset}`);
      const bytes = Buffer.from(res.content, res.encoding);
      assert.equal(bytes.byteLength, res.bytes_read);
      assert.equal(res.truncated, !res.eof);
      chunks.push({ encoding: res.encoding, bytes });
      offset += res.bytes_read;
      eof = res.eof;
    }
    assert.deepEqual(Buffer.concat(chunks.map((c) => c.bytes)), data);
    return chunks;
  };

  const strict = new TextDecoder("utf-8", { fatal: true });
  for (const char of ["é", "中", "😀"]) {
    for (const prefix of ["", "a", "ab", "abc"]) {
      const chunks = await readChunks("text.txt", Buffer.from(prefix + char.repeat(50)), 32);
      assert.equal(chunks[0]!.encoding, "utf8", `${prefix}${char}`);
      for (const chunk of chunks) strict.decode(chunk.bytes);
    }
  }

  // A limit smaller than the character still makes progress, and non-UTF-8 bytes are not lost.
  await readChunks("tiny.txt", Buffer.from("中文"), 2);
  const binary = await readChunks("binary.dat", Buffer.from(Array.from({ length: 256 }, (_, i) => 255 - i)), 32);
  assert.equal(binary[0]!.encoding, "base64");
});

test("DeviceService Git status & diff (staged, unstaged, and non-repo dirs)", { timeout: 20_000 }, async (t) => {
  const { workDir, call } = await createDeviceRpcHarness(t, "aa-s2b-git");
  const fsDir = path.join(workDir, "non-repo");
  await call("fs_write", { file_path: path.join(fsDir, "hello.txt"), content: "plain\n" });

  const repoDir = path.join(workDir, "git-repo");
  await call("fs_write", { file_path: path.join(repoDir, "a.txt"), content: "v1\n" });
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, env: gitEnv });
  execFileSync("git", ["add", "a.txt"], { cwd: repoDir, env: gitEnv });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, env: gitEnv });

  // Modify a.txt unstaged, add staged.txt staged, add untracked.txt untracked
  await call("fs_write", { file_path: path.join(repoDir, "a.txt"), content: "v2\n" });
  await call("fs_write", { file_path: path.join(repoDir, "staged.txt"), content: "staged\n" });
  execFileSync("git", ["add", "staged.txt"], { cwd: repoDir, env: gitEnv });
  await call("fs_write", { file_path: path.join(repoDir, "untracked.txt"), content: "new\n" });

  const status = await call<
    { cwd: string },
    {
      is_repo: boolean;
      branch: string | null;
      clean: boolean;
      staged: string[];
      modified: string[];
      untracked: string[];
    }
  >("git_status", { cwd: repoDir });
  assert.equal(status.is_repo, true);
  assert.equal(status.branch, "main");
  assert.equal(status.clean, false);
  assert.deepEqual(status.staged, ["staged.txt"]);
  assert.deepEqual(status.modified, ["a.txt"]);
  assert.deepEqual(status.untracked, ["untracked.txt"]);

  const unstagedDiff = await call<
    { cwd: string; file_path?: string; staged?: boolean },
    { is_repo: boolean; diff: string }
  >("git_diff", { cwd: repoDir, file_path: "a.txt", staged: false });
  assert.equal(unstagedDiff.is_repo, true);
  assert.ok(unstagedDiff.diff.includes("-v1"));
  assert.ok(unstagedDiff.diff.includes("+v2"));

  const stagedDiff = await call<
    { cwd: string; staged?: boolean },
    { is_repo: boolean; diff: string }
  >("git_diff", { cwd: repoDir, staged: true });
  assert.equal(stagedDiff.is_repo, true);
  assert.ok(stagedDiff.diff.includes("+staged"));

  const nonRepo = await call<{ cwd: string }, { is_repo: boolean }>("git_status", { cwd: fsDir });
  assert.equal(nonRepo.is_repo, false);

  const nonRepoUnstagedDiff = await call<
    { cwd: string; staged?: boolean },
    { is_repo: boolean; diff: string; bytes: number }
  >("git_diff", { cwd: fsDir, staged: false });
  assert.equal(nonRepoUnstagedDiff.is_repo, false);
  assert.equal(nonRepoUnstagedDiff.diff, "");
  assert.equal(nonRepoUnstagedDiff.bytes, 0);

  const nonRepoStagedDiff = await call<
    { cwd: string; staged?: boolean },
    { is_repo: boolean; diff: string; bytes: number }
  >("git_diff", { cwd: fsDir, staged: true });
  assert.equal(nonRepoStagedDiff.is_repo, false);
  assert.equal(nonRepoStagedDiff.diff, "");
  assert.equal(nonRepoStagedDiff.bytes, 0);
});

test("DeviceService save_attachment (sanitization, 0600, 8 MiB cap) and fetch_drive_file (plain, AES-256-GCM, integrity)", { timeout: 20_000 }, async (t) => {
  const { dataDir, call } = await createDeviceRpcHarness(t, "aa-s2b-transfers");

  const payload = Buffer.from("attachment-hello-world", "utf8");
  const saved = await call<
    { filename: string; data_base64: string; session_id?: string },
    { path: string; uri: string; size_bytes: number; sha256: string }
  >("save_attachment", {
    filename: "../../evil/report?.txt",
    data_base64: payload.toString("base64"),
    session_id: "sess-123",
  });
  assert.ok(saved.path.startsWith(path.join(dataDir, "attachments", "sess-123")));
  assert.ok(saved.uri.startsWith("file://"));
  assert.equal(saved.size_bytes, payload.byteLength);
  assert.equal(saved.sha256, createHash("sha256").update(payload).digest("hex"));
  assert.deepEqual(readFileSync(saved.path), payload);
  if (process.platform !== "win32") {
    assert.equal(statSync(saved.path).mode & 0o777, 0o600);
  }

  const tooLargeBase64 = Buffer.alloc(MAX_ATTACHMENT_BYTES + 64, 0x42).toString("base64");
  await assert.rejects(
    () =>
      call("save_attachment", {
        filename: "oversized.bin",
        data_base64: tooLargeBase64,
      }),
    (err: unknown) =>
      err instanceof MeshCallError &&
      err.code === "resource_exhausted" &&
      err.details?.reason === "attachment_too_large",
  );

  // 6. fetch_drive_file over real local HTTP server (plain + AES-256-GCM prefix IV + explicit IV + SHA-256)
  const plainData = Buffer.from("large-drive-file-content-plaintext", "utf8");
  const plainSha = createHash("sha256").update(plainData).digest("hex");

  const aesKey = randomBytes(32);
  const iv1 = randomBytes(12);
  const aad = "drive-aad-v3";
  const cipher1 = createCipheriv("aes-256-gcm", aesKey, iv1);
  cipher1.setAAD(Buffer.from(aad, "utf8"));
  const ct1 = Buffer.concat([cipher1.update(plainData), cipher1.final()]);
  const tag1 = cipher1.getAuthTag();
  const prefixedPayload = Buffer.concat([iv1, ct1, tag1]);

  const iv2 = randomBytes(12);
  const cipher2 = createCipheriv("aes-256-gcm", aesKey, iv2);
  const ct2 = Buffer.concat([cipher2.update(plainData), cipher2.final()]);
  const tag2 = cipher2.getAuthTag();
  const explicitIvPayload = Buffer.concat([ct2, tag2]);

  const httpServer = http.createServer((req, res) => {
    if (req.url === "/plain") {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(plainData);
    } else if (req.url === "/enc-prefixed") {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(prefixedPayload);
    } else if (req.url === "/enc-explicit") {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(explicitIvPayload);
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => httpServer.close(() => resolve())));
  const port = (httpServer.address() as { port: number }).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  // 6a. Plain download with SHA-256 check
  const dlPlain = await call<
    { download_url: string; filename: string; sha256_hex?: string },
    { path: string; uri: string; size_bytes: number; sha256: string }
  >("fetch_drive_file", {
    download_url: `${baseUrl}/plain`,
    filename: "plain.txt",
    sha256_hex: plainSha,
  });
  assert.ok(dlPlain.path.startsWith(path.join(dataDir, "transfers")));
  assert.equal(dlPlain.sha256, plainSha);
  assert.deepEqual(readFileSync(dlPlain.path), plainData);
  if (process.platform !== "win32") {
    assert.equal(statSync(dlPlain.path).mode & 0o777, 0o600);
  }

  // 6b. AES-256-GCM with 12-byte IV prefix + AAD + plaintext SHA-256
  const dlEnc1 = await call<
    {
      download_url: string;
      filename: string;
      sha256_hex?: string;
      aes_gcm_key_base64url?: string;
      aad?: string;
    },
    { path: string; size_bytes: number; sha256: string }
  >("fetch_drive_file", {
    download_url: `${baseUrl}/enc-prefixed`,
    filename: "secret-prefixed.txt",
    sha256_hex: plainSha,
    aes_gcm_key_base64url: aesKey.toString("base64url"),
    aad,
  });
  assert.equal(dlEnc1.sha256, plainSha);
  assert.deepEqual(readFileSync(dlEnc1.path), plainData);

  // 6c. AES-256-GCM with explicit iv_base64url
  const dlEnc2 = await call<
    {
      download_url: string;
      filename: string;
      aes_gcm_key_base64url?: string;
      iv_base64url?: string;
    },
    { path: string; sha256: string }
  >("fetch_drive_file", {
    download_url: `${baseUrl}/enc-explicit`,
    filename: "secret-explicit.txt",
    aes_gcm_key_base64url: aesKey.toString("base64url"),
    iv_base64url: iv2.toString("base64url"),
  });
  assert.equal(dlEnc2.sha256, plainSha);
  assert.deepEqual(readFileSync(dlEnc2.path), plainData);

  // 6d. Wrong SHA-256 and wrong AES key both fail with integrity_failed
  await assert.rejects(
    () =>
      call("fetch_drive_file", {
        download_url: `${baseUrl}/plain`,
        filename: "bad.txt",
        sha256_hex: "0".repeat(64),
      }),
    (err: unknown) =>
      err instanceof MeshCallError &&
      err.code === "failed_precondition" &&
      err.details?.reason === "integrity_failed",
  );

  await assert.rejects(
    () =>
      call("fetch_drive_file", {
        download_url: `${baseUrl}/enc-prefixed`,
        filename: "badkey.txt",
        aes_gcm_key_base64url: randomBytes(32).toString("base64url"),
        aad,
      }),
    (err: unknown) =>
      err instanceof MeshCallError &&
      err.code === "failed_precondition" &&
      err.details?.reason === "integrity_failed",
  );
});

test("DeviceService paired clients list/revoke and workbench session metadata overlays", { timeout: 20_000 }, async (t) => {
  const { workDir, stateDb, call, revokedHooks, changedSessionIds } = await createDeviceRpcHarness(t, "aa-s2b-overlays");

  const profileId = "prof-test-1";
  stateDb.upsertProfileBinding(profileId, "https://aa.example.com", "user-1", {
    enrollOnline: true,
    mode: "encrypted",
    deviceId: "dev-uuid-1",
    e2ePublicKey: "dev-pub",
    e2ePrivateKey: "dev-priv",
    allowMcp: false,
    deviceName: "EncryptedMac",
  });
  stateDb.setActiveProfileId(profileId);
  stateDb.upsertPairedClient({
    profileId,
    clientPubKey: "client-pub-key-1",
    clientLabel: "iPhone 16",
    platform: "ios",
  });

  const infoAfterBind = await call<Record<string, never>, { device_id: string; mode: string | null }>(
    "info",
    {},
  );
  assert.equal(infoAfterBind.device_id, "dev-uuid-1");
  assert.equal(infoAfterBind.mode, "encrypted");

  const pairedList = await call<
    Record<string, never>,
    { profile_id: string | null; clients: Array<{ client_pub_key: string; client_label: string }> }
  >("list_paired_clients", {});
  assert.equal(pairedList.profile_id, profileId);
  assert.equal(pairedList.clients.length, 1);
  assert.equal(pairedList.clients[0]!.client_label, "iPhone 16");

  const revokeRes = await call<
    { client_pub_key: string },
    { client_pub_key: string; revoked: boolean }
  >("revoke_paired_client", { client_pub_key: "client-pub-key-1" });
  assert.equal(revokeRes.revoked, true);
  assert.deepEqual(revokedHooks, [{ clientPubKey: "client-pub-key-1", profileId }]);

  const pairedAfter = await call<Record<string, never>, { clients: unknown[] }>(
    "list_paired_clients",
    {},
  );
  assert.equal(pairedAfter.clients.length, 0);

  // 8. Workbench session metadata overlay mutations (pin, reorder, read) + MCP rejection
  const sessA = stateDb.upsertSessionMeta({
    nativeSessionId: "nat-a",
    agentId: "claude",
    cwd: workDir,
    title: "Session A",
    unread: true,
  });
  const sessB = stateDb.upsertSessionMeta({
    nativeSessionId: "nat-b",
    agentId: "codex",
    cwd: workDir,
    title: "Session B",
    unread: true,
  });

  // MCP caller is forbidden from session metadata mutations
  await assert.rejects(
    () => call("set_session_pinned", { session_id: sessA.id, pinned: true }, { "x-caller-kind": "mcp" }),
    (err: unknown) => err instanceof MeshCallError && err.code === "permission_denied",
  );

  // Unknown session returns not_found
  await assert.rejects(
    () => call("mark_session_read", { session_id: "claude:does-not-exist" }),
    (err: unknown) => err instanceof MeshCallError && err.code === "not_found",
  );

  // Reorder sessB before sessA
  const reorderedB = await call<
    { session_id: string; prev_id?: string | null; next_id?: string | null },
    { id: string; sort_key: string }
  >("reorder_session", { session_id: sessB.id, prev_id: null, next_id: sessA.id });
  assert.equal(reorderedB.id, sessB.id);
  assert.deepEqual(
    stateDb.listSessionsMeta({ cwd: workDir, sortMode: "manual" }).map((s) => s.id),
    [sessB.id, sessA.id],
  );

  // Pin sessA and mark it read
  const pinnedA = await call<
    { session_id: string; pinned: boolean },
    { id: string; pinned: boolean }
  >("set_session_pinned", { session_id: sessA.id, pinned: true });
  assert.equal(pinnedA.pinned, true);
  assert.equal(stateDb.listSessionsMeta({ cwd: workDir, sortMode: "manual" })[0]?.id, sessA.id);

  const readA = await call<
    { session_id: string; unread?: boolean },
    { id: string; unread: boolean }
  >("mark_session_read", { session_id: sessA.id });
  assert.equal(readA.unread, false);
  assert.deepEqual(changedSessionIds, [sessB.id, sessA.id, sessA.id]);
});

test("pushDriveFile streams file body with Content-Length and SHA-256 without a hardcoded small client cap", async (t) => {
  const dir = makeTempDir(t, "aa-v3-push-stream-");
  const filePath = path.join(dir, "artifact.bin");
  const payload = randomBytes(256 * 1024 + 37);
  writeFileSync(filePath, payload);

  let receivedContentLength: string | undefined;
  const receivedChunks: Buffer[] = [];
  const srv = http.createServer((req, res) => {
    receivedContentLength = req.headers["content-length"];
    req.on("data", (chunk: Buffer) => receivedChunks.push(chunk));
    req.on("end", () => {
      res.writeHead(200, { ETag: '"stream-etag-1"' });
      res.end();
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => srv.close(() => resolve())));
  const addr = srv.address();
  assert.ok(addr && typeof addr === "object");
  const uploadUrl = `http://127.0.0.1:${addr.port}/upload`;

  const result = await pushDriveFile({ filePath, uploadUrl });
  assert.equal(result.size_bytes, payload.byteLength);
  assert.equal(result.etag, "stream-etag-1");
  assert.equal(result.sha256, createHash("sha256").update(payload).digest("hex"));
  assert.equal(receivedContentLength, String(payload.byteLength));
  assert.deepEqual(Buffer.concat(receivedChunks), payload);

  // Explicit maxBytes cap is still enforced when provided.
  await assert.rejects(
    () => pushDriveFile({ filePath, uploadUrl, maxBytes: 1024 }),
    /exceeding the 1024-byte cap/,
  );
});

test("Device/watch streams initial snapshot, settings updates, project mutations, and paired client changes", async (t) => {
  const dir = makeTempDir(t, "aa-v3-device-watch-");
  const workDir = path.join(dir, "work");
  mkdirSync(workDir, { recursive: true });
  const stateDb = new StateDb(dir);
  t.after(() => stateDb.close());

  const profileId = "prof-watch-1";
  stateDb.upsertProfileBinding(profileId, "https://aa.example.test", "usr-1", {
    enrollOnline: true,
    mode: "encrypted",
    deviceId: "dev-watch-1",
    deviceSecret: "sec-1",
    e2ePublicKey: "pub-dev-1",
    e2ePrivateKey: "priv-dev-1",
    allowMcp: false,
    deviceName: "Watch Mac",
  });
  stateDb.setActiveProfileId(profileId);
  stateDb.upsertPairedClient({
    profileId,
    clientPubKey: "cli-pub-1",
    clientLabel: "iPhone",
    platform: "ios",
  });

  await using router = await LocalRouter.start({ port: 0 });

  const resolveCaller = (ctx: RpcContext): CallerIdentity => {
    if (ctx.metadata["x-caller-kind"] === "mcp") {
      return { surface: "remote", kind: "mcp", clientId: "principal:mcp-bot" };
    }
    return { surface: "local", kind: "local_client", clientId: "local:test" };
  };

  const deviceService = new DeviceService({
    stateDb,
    dataDir: dir,
    connectorVersion: "3.0.0-test",
    resolveCaller,
    onRevokeClient: (pubKey, pid) => {
      stateDb.revokePairedClient(pid, pubKey);
    },
  });
  const server = new Mesh(router);
  server.mount(deviceService, { instanceId: "dev-watch-1", accessLog: false, strict: true });
  await using _serving = await server.startServing({ instanceId: "dev-watch-1", accessLog: false, strict: true });

  await using client = await Mesh.connect(router);

  // MCP caller must be rejected from Device/watch.
  await assert.rejects(async () => {
    for await (const _ev of client.serverStream(
      "aa.v3.Device",
      "watch",
      {},
      { instance: "dev-watch-1", metadata: { "x-caller-kind": "mcp" } },
    )) {
      break;
    }
  }, (err: unknown) => err instanceof MeshCallError && err.code === "permission_denied");

  const ac = new AbortController();
  t.after(() => ac.abort());
  const events: Array<{
    type: string;
    info?: { device_name: string; settings: { sort_mode: string; device_color: string | null } };
    projects?: Array<{ id: string; name: string; archived: boolean }>;
    paired_clients?: Array<{ client_pub_key: string }>;
  }> = [];

  const streamTask = (async () => {
    try {
      for await (const ev of client.serverStream<Record<string, never>, (typeof events)[number]>(
        "aa.v3.Device",
        "watch",
        {},
        { instance: "dev-watch-1", signal: ac.signal },
      )) {
        events.push(ev);
      }
    } catch {
      // expected on abort
    }
  })();

  const waitForWatch = (predicate: () => boolean, label: string) =>
    waitFor(predicate, `${label} (got ${JSON.stringify(events.map((e) => e.type))})`, 3_000);

  await waitForWatch(() => events.some((e) => e.type === "snapshot"), "initial snapshot");
  assert.equal(events[0]?.type, "snapshot");
  assert.equal(events[0]?.info?.device_name, "Watch Mac");
  assert.deepEqual(events[0]?.projects, []);

  // Project create -> projects_updated
  const proj = await client.unary<{ cwd: string; name?: string }, { id: string }>(
    "aa.v3.Device",
    "ensure_project",
    { cwd: path.join(workDir, "alpha"), name: "Alpha" },
    { instance: "dev-watch-1" },
  );
  await waitForWatch(
    () => events.some((e) => e.type === "projects_updated" && e.projects?.some((p) => p.id === proj.id)),
    "projects_updated after ensure_project",
  );

  // Settings update -> settings_updated
  await client.unary(
    "aa.v3.Device",
    "update_settings",
    { device_name: "Renamed Watch Mac", device_color: "amber" },
    { instance: "dev-watch-1" },
  );
  await waitFor(
    () =>
      events.some(
        (e) =>
          e.type === "settings_updated" &&
          e.info?.device_name === "Renamed Watch Mac" &&
          e.info?.settings.device_color === "amber",
      ),
    "settings_updated after update_settings",
  );

  // Reorder project while in `recent` mode flips sort_mode -> `manual` AND emits settings_updated + projects_updated
  const proj2 = await client.unary<{ cwd: string; name?: string }, { id: string }>(
    "aa.v3.Device",
    "ensure_project",
    { cwd: path.join(workDir, "beta"), name: "Beta" },
    { instance: "dev-watch-1" },
  );
  await client.unary(
    "aa.v3.Device",
    "reorder_project",
    { id: proj2.id, prev_id: null, next_id: proj.id },
    { instance: "dev-watch-1" },
  );
  await waitFor(
    () => events.some((e) => e.type === "settings_updated" && e.info?.settings.sort_mode === "manual"),
    "settings_updated after reorder_project sort_mode flip",
  );

  // Revoke paired client -> paired_clients_updated
  await client.unary(
    "aa.v3.Device",
    "revoke_paired_client",
    { client_pub_key: "cli-pub-1" },
    { instance: "dev-watch-1" },
  );
  await waitFor(
    () => events.some((e) => e.type === "paired_clients_updated" && e.paired_clients?.length === 0),
    "paired_clients_updated after revoke_paired_client",
  );

  ac.abort();
  await streamTask;
});
