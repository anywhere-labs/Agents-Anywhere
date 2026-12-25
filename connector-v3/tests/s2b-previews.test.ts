import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  contractWarnings,
  LocalRouter,
  Mesh,
  MeshCallError,
  renderContract,
} from "meshcall";

import {
  buildFrpcToml,
  DefaultFrpcRunner,
  PreviewError,
  PreviewManager,
  type FrpcProcessHandle,
  type FrpcRunner,
  type FrpcStartParams,
  type PreviewControlApi,
  type PreviewEvent,
  type PreviewInfo,
} from "../src/runtime/preview/preview-manager.js";
import { PreviewsService } from "../src/services/previews-service.js";
import { LogStore } from "../src/storage/log-store.js";

const INSTANCE_ID = "prev-s2b-1";

function makeTempDir(t: test.TestContext): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aa-s2b-prev-"));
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

test("PreviewsService open/list/update/close/watch + rollback & crash notification under MESHCALL_STRICT=1", { timeout: 20_000 }, async (t) => {
  enableStrictMode(t);
  const dataDir = makeTempDir(t);
  const logStore = new LogStore(dataDir);

  let seq = 0;
  const closedSlots: string[] = [];
  const startedParams: FrpcStartParams[] = [];
  const stoppedIds: string[] = [];
  let failNextFrpcStart = false;

  const controlApi: PreviewControlApi = {
    async createSlot(input) {
      seq += 1;
      const id = `pv_${seq}`;
      return {
        preview_id: id,
        url: `https://${id}.aa-preview.test`,
        subdomain: id,
        frp_server_addr: "frp.aa-preview.test:7000",
        frp_tls_config: { enable: true, server_name: "frp.aa-preview.test" },
        preview_ticket: `ticket_${id}`,
        visibility: input.visibility,
        expires_at: new Date(Date.now() + (input.ttl_minutes ?? 60) * 60_000).toISOString(),
        title: input.title,
      };
    },
    async updateSlot(input) {
      return {
        preview_id: input.preview_id,
        visibility: input.visibility ?? "private",
        title: input.title,
      };
    },
    async closeSlot(previewId) {
      closedSlots.push(previewId);
    },
  };

  const frpcRunner: FrpcRunner = {
    async start(params): Promise<FrpcProcessHandle> {
      if (failNextFrpcStart) {
        failNextFrpcStart = false;
        throw new Error("simulated frpc launch error");
      }
      startedParams.push(params);
      return {
        pid: 42_000 + seq,
        async stop() {
          stoppedIds.push(params.previewId);
        },
      };
    },
  };

  const manager = new PreviewManager({ controlApi, frpcRunner, logStore });
  t.after(async () => {
    await manager.disposeAll();
  });

  const svc = new PreviewsService({ previews: manager });
  assert.equal(contractWarnings(PreviewsService).length, 0);
  const contractJson = renderContract([svc]);
  assert.ok(contractJson.includes('"aa.v3.Previews"'));
  assert.ok(contractJson.includes('"PreviewInfo"'));
  assert.ok(contractJson.includes('"PreviewEvent"'));

  await using router = await LocalRouter.start({ port: 0 });
  const serverMesh = new Mesh(router).mount(svc, {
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

  // Start watching BEFORE opening to verify initial snapshot + live events
  const watchStream = clientMesh.serverStream<Record<string, never>, PreviewEvent>(
    "aa.v3.Previews",
    "watch",
    {},
    { instance: INSTANCE_ID },
  );

  const ev0 = await watchStream.next();
  assert.equal(ev0.done, false);
  assert.equal(ev0.value.type, "snapshot");
  assert.deepEqual(ev0.value.previews, []);

  // Open a preview
  const opened = await clientMesh.unary<
    {
      local_port: number;
      local_host?: string;
      visibility?: "private" | "public";
      ttl_minutes?: number;
      title?: string;
    },
    PreviewInfo
  >(
    "aa.v3.Previews",
    "open",
    {
      local_port: 3000,
      local_host: "127.0.0.1",
      visibility: "private",
      ttl_minutes: 30,
      title: "Next.js Dev",
    },
    { instance: INSTANCE_ID },
  );
  assert.equal(opened.preview_id, "pv_1");
  assert.equal(opened.url, "https://pv_1.aa-preview.test");
  assert.equal(opened.status, "active");
  assert.equal(opened.visibility, "private");
  assert.equal(opened.title, "Next.js Dev");
  assert.equal(startedParams.length, 1);
  assert.equal(startedParams[0]!.localPort, 3000);

  const ev1 = await watchStream.next();
  assert.equal(ev1.done, false);
  assert.equal(ev1.value.type, "opened");
  assert.equal(ev1.value.preview?.preview_id, "pv_1");

  // List active previews
  const listed = await clientMesh.unary<Record<string, never>, { previews: PreviewInfo[] }>(
    "aa.v3.Previews",
    "list",
    {},
    { instance: INSTANCE_ID },
  );
  assert.equal(listed.previews.length, 1);
  assert.equal(listed.previews[0]!.preview_id, "pv_1");

  // Update preview visibility & title
  const updated = await clientMesh.unary<
    { preview_id: string; visibility?: "private" | "public"; title?: string },
    PreviewInfo
  >(
    "aa.v3.Previews",
    "update",
    { preview_id: "pv_1", visibility: "public", title: "Public Demo" },
    { instance: INSTANCE_ID },
  );
  assert.equal(updated.visibility, "public");
  assert.equal(updated.title, "Public Demo");

  const ev2 = await watchStream.next();
  assert.equal(ev2.done, false);
  assert.equal(ev2.value.type, "updated");
  assert.equal(ev2.value.preview?.visibility, "public");

  // If frpcRunner.start throws, slot is rolled back via closeSlot
  failNextFrpcStart = true;
  await assert.rejects(
    () =>
      clientMesh.unary(
        "aa.v3.Previews",
        "open",
        { local_port: 8080 },
        { instance: INSTANCE_ID },
      ),
    (err: unknown) =>
      err instanceof MeshCallError &&
      err.code === "unavailable" &&
      err.details?.reason === "frpc_failed",
  );
  assert.ok(closedSlots.includes("pv_2"));

  // Close pv_1 -> stops frpc, calls closeSlot, emits closed event
  const closedRes = await clientMesh.unary<
    { preview_id: string },
    { preview_id: string; closed: boolean }
  >("aa.v3.Previews", "close", { preview_id: "pv_1" }, { instance: INSTANCE_ID });
  assert.equal(closedRes.closed, true);
  assert.ok(stoppedIds.includes("pv_1"));
  assert.ok(closedSlots.includes("pv_1"));

  const ev3 = await watchStream.next();
  assert.equal(ev3.done, false);
  assert.equal(ev3.value.type, "closed");
  assert.equal(ev3.value.preview_id, "pv_1");

  // Open pv_3 and trigger unexpected frpc exit -> watch receives error event
  const pv3 = await clientMesh.unary<{ local_port: number }, PreviewInfo>(
    "aa.v3.Previews",
    "open",
    { local_port: 5173 },
    { instance: INSTANCE_ID },
  );
  const evOpened3 = await watchStream.next();
  assert.equal(evOpened3.value?.type, "opened");

  startedParams[startedParams.length - 1]!.onExit(1, null);
  const evErr = await watchStream.next();
  assert.equal(evErr.done, false);
  assert.equal(evErr.value.type, "error");
  assert.equal(evErr.value.preview?.status, "error");
  assert.equal(evErr.value.preview_id, pv3.preview_id);

  await watchStream.cancel("done");
  await manager.disposeAll();
});

test("DefaultFrpcRunner writes 0600 frpc.toml with TLS/ticket/subdomain/localAddr, pipes stderr to LogStore, and cleans up on stop", { timeout: 15_000 }, async (t) => {
  const dataDir = makeTempDir(t);
  const logStore = new LogStore(dataDir);

  const toml = buildFrpcToml(
    {
      previewId: "pv_toml_1",
      localHost: "127.0.0.1",
      localPort: 4321,
      subdomain: "demo-sub",
      frpServerAddr: "frp.example.com:7443",
      previewTicket: "tk_secret_999",
      tlsConfig: {
        enable: true,
        server_name: "frp.example.com",
        disable_custom_tls_first_byte: true,
      },
      onExit: () => undefined,
    },
    { caPath: "/tmp/ca.pem", certPath: "/tmp/client.pem", keyPath: "/tmp/client.key" },
  );
  assert.ok(toml.includes('serverAddr = "frp.example.com"'));
  assert.ok(toml.includes("serverPort = 7443"));
  assert.ok(toml.includes("[transport]\npoolCount = 3"));
  assert.ok(toml.includes("[transport.tls]"));
  assert.ok(toml.includes("enable = true"));
  assert.ok(toml.includes('serverName = "frp.example.com"'));
  assert.ok(toml.includes('trustedCaFile = "/tmp/ca.pem"'));
  assert.ok(toml.includes('preview_ticket = "tk_secret_999"'));
  assert.ok(toml.includes('localIP = "127.0.0.1"'));
  assert.ok(toml.includes("localPort = 4321"));
  assert.ok(toml.includes('subdomain = "demo-sub"'));
  assert.ok(!toml.includes("hostHeaderRewrite"));

  const rewrittenToml = buildFrpcToml({
    previewId: "pv_toml_2",
    localHost: "127.0.0.1",
    localPort: 5173,
    subdomain: "vite-sub",
    frpServerAddr: "frp.example.com:7000",
    previewTicket: "tk_vite",
    poolCount: 5,
    hostHeaderRewrite: "localhost:5173",
    onExit: () => undefined,
  });
  assert.ok(rewrittenToml.includes("poolCount = 5"));
  assert.ok(rewrittenToml.includes('hostHeaderRewrite = "localhost:5173"'));

  // Spawn a real child process via DefaultFrpcRunner using Node as a mock frpc binary.
  const fakeFrpcScript = `
    const idx = process.argv.indexOf("-c");
    const cfgPath = idx >= 0 ? process.argv[idx + 1] : "";
    process.stderr.write("frpc started with " + cfgPath + "\\n");
    process.stderr.write("auth header Bearer supersecret123\\n");
    process.on("SIGTERM", () => process.exit(0));
    setInterval(() => {}, 1000);
  `;

  const runner = new DefaultFrpcRunner({
    dataDir,
    frpcBinary: process.execPath,
    extraArgs: ["-e", fakeFrpcScript, "--"],
    logStore,
    killGraceMs: 1000,
  });

  const handle = await runner.start({
    previewId: "pv_real_1",
    localHost: "127.0.0.1",
    localPort: 3001,
    subdomain: "live-sub",
    frpServerAddr: "frp.example.com:7000",
    previewTicket: "ticket_live",
    tlsConfig: {
      enable: true,
      ca_cert_pem: "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n",
    },
    onExit: () => undefined,
  });

  assert.ok(handle.configPath);
  assert.equal(existsSync(handle.configPath!), true);
  if (process.platform !== "win32") {
    assert.equal(statSync(handle.configPath!).mode & 0o777, 0o600);
  }
  const writtenToml = readFileSync(handle.configPath!, "utf8");
  assert.ok(writtenToml.includes('subdomain = "live-sub"'));
  assert.ok(writtenToml.includes("localPort = 3001"));
  assert.ok(writtenToml.includes('preview_ticket = "ticket_live"'));
  assert.ok(writtenToml.includes("trustedCaFile = "));

  // Wait for stderr lines to flow into LogStore under source "frpc"
  const deadline = Date.now() + 5000;
  let frpcLogs = logStore.list({ source: "frpc" }).entries;
  while (frpcLogs.length < 2 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
    frpcLogs = logStore.list({ source: "frpc" }).entries;
  }
  assert.ok(frpcLogs.length >= 2);
  assert.ok(frpcLogs.some((e) => e.message.includes("frpc started with")));
  // Verify secret redaction in LogStore still works for frpc stderr
  assert.ok(frpcLogs.every((e) => !e.message.includes("supersecret123")));

  const cfgPath = handle.configPath!;
  const cfgDir = path.dirname(cfgPath);
  await handle.stop();

  assert.equal(existsSync(cfgPath), false);
  assert.equal(existsSync(cfgDir), false);
});

test("DefaultFrpcRunner reports actionable ENOENT message and logs spawn failures to LogStore", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aa-preview-enoent-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const logStore = new LogStore(dir, { stderrEcho: false, asyncWrite: false });
  const missingBin = path.join(dir, "definitely-missing-frpc");
  const runner = new DefaultFrpcRunner({
    dataDir: dir,
    logStore,
    frpcBinary: missingBin,
  });

  await assert.rejects(
    () =>
      runner.start({
        previewId: "pv_enoent",
        localHost: "127.0.0.1",
        localPort: 3001,
        subdomain: "enoent-sub",
        frpServerAddr: "127.0.0.1:7000",
        previewTicket: "ticket_enoent",
        onExit: () => undefined,
      }),
    (err: unknown) =>
      err instanceof PreviewError &&
      err.code === "frpc_failed" &&
      err.message.includes("frpc binary not found") &&
      err.message.includes("AA_FRPC_BIN"),
  );

  const frpcLogs = logStore.list({ source: "frpc" }).entries;
  assert.ok(frpcLogs.some((e) => e.message.includes("frpc binary not found")));
});

test("PreviewManager.update never emits updated after a concurrent close completes", async (t) => {
  const events: PreviewEvent[] = [];
  let updateStartedResolve!: () => void;
  const updateStarted = new Promise<void>((r) => {
    updateStartedResolve = r;
  });
  let releaseUpdate!: () => void;
  const updateGate = new Promise<void>((r) => {
    releaseUpdate = r;
  });

  const controlApi: PreviewControlApi = {
    async createSlot(input) {
      return {
        preview_id: "pv_race_1",
        url: "https://pv-race-1.aa-preview.test",
        subdomain: "pv-race-1",
        frp_server_addr: "frp.aa-preview.test:7000",
        frp_tls_config: { enable: true, server_name: "frp.aa-preview.test" },
        preview_ticket: "ticket_race",
        visibility: input.visibility,
        expires_at: new Date(Date.now() + 30 * 60_000).toISOString(),
        title: input.title,
      };
    },
    async updateSlot(input) {
      updateStartedResolve();
      await updateGate;
      return {
        preview_id: input.preview_id,
        visibility: input.visibility ?? "public",
        title: input.title ?? "Should Not Broadcast",
      };
    },
    async closeSlot() {},
  };

  const frpcRunner: FrpcRunner = {
    async start() {
      return { pid: 55_001, async stop() {} };
    },
  };

  const manager = new PreviewManager({ controlApi, frpcRunner });
  t.after(async () => {
    await manager.disposeAll();
  });

  const unsub = manager.subscribe((ev) => events.push(ev));
  t.after(unsub);

  await manager.open({ local_port: 3000, title: "Initial" });
  const updatePromise = manager.update("pv_race_1", { visibility: "public", title: "After Close" });
  await updateStarted;

  await manager.close("pv_race_1");
  releaseUpdate();

  await assert.rejects(
    updatePromise,
    (err: unknown) => err instanceof PreviewError && err.code === "preview_not_found",
  );
  assert.deepEqual(
    events.map((e) => e.type),
    ["snapshot", "opened", "closed"],
    "closed preview must never emit a trailing updated event",
  );
  assert.equal(manager.list().length, 0);
});
