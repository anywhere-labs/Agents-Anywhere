import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { generateE2EKey, LocalRouter, Mesh, Router } from "meshcall";

import { LocalAdminClient } from "../generated/local-admin.js";
import {
  ConnectorSupervisor,
  EXPECTED_CONNECTOR_VERSION,
  resolveEffectiveStatusDeviceName,
} from "../src/main/connector-supervisor.js";
import type {
  DesktopConflictInfo,
  DesktopLocalConnection,
  LocalAdminPairing,
} from "../src/shared/bridge.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..", "..");
const CONNECTOR_ROOT =
  (path.basename(DESKTOP_ROOT).endsWith("-alpha") || path.basename(path.resolve(DESKTOP_ROOT, "..")) === "alpha") &&
  existsSync(path.resolve(DESKTOP_ROOT, "..", "connector-alpha"))
    ? path.resolve(DESKTOP_ROOT, "..", "connector-alpha")
    : path.resolve(DESKTOP_ROOT, "..", "connector-v3");
const CONNECTOR_CLI = path.join(CONNECTOR_ROOT, "dist", "src", "cli.js");
const CONNECTOR_INDEX = path.join(CONNECTOR_ROOT, "dist", "src", "index.js");

function makeTempDir(t: test.TestContext, prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function waitFor<T>(fn: () => T | Promise<T>, what: string, timeoutMs = 10_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val as NonNullable<T>;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

function sasCommitBase64Url(deviceId: string, pairingId: string, clientPubB64: string, nonceC: Uint8Array): string {
  const lp = (s: string) => {
    const b = Buffer.from(s, "utf8");
    const h = Buffer.allocUnsafe(4 + b.length);
    h.writeUInt32BE(b.length, 0);
    b.copy(h, 4);
    return h;
  };
  const payload = Buffer.concat([
    lp("aa-v3/sas/commit"),
    lp(deviceId),
    lp(pairingId),
    Buffer.from(clientPubB64, "base64url"),
    nonceC,
  ]);
  return createHash("sha256").update(payload).digest("base64url");
}

async function startMockControlPlane(t: test.TestContext, cloudRouterUrl: string): Promise<{
  baseUrl: string;
  requests: Array<{ method: string; path: string; body: Record<string, unknown> | undefined }>;
}> {
  const requests: Array<{ method: string; path: string; body: Record<string, unknown> | undefined }> = [];
  let polls = 0;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const method = req.method ?? "GET";
      requests.push({ method, path: url.pathname, body });

      const send = (status: number, payload?: unknown) => {
        res.statusCode = status;
        if (payload !== undefined) {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(payload));
        } else {
          res.end();
        }
      };

      const route = `${method} ${url.pathname}`;
      if (route === "POST /auth/device/start") {
        return send(200, {
          device_code: "dc-dsk-1",
          user_code: "DSK3-8M2P",
          verification_uri: `http://127.0.0.1/claim`,
          verification_uri_complete: `http://127.0.0.1/claim?code=DSK3-8M2P`,
          expires_in: 600,
          interval: 1,
        });
      }
      if (route === "POST /auth/device/poll") {
        polls += 1;
        return send(200, {
          access_token: `at-full-${polls}`,
          refresh_token: "rt-dsk-secret",
          expires_in: 3600,
          access_level: "full",
          user: { id: "user-dsk-1", email: "dsk@example.test", name: "Desktop User" },
        });
      }
      if (route === "POST /auth/logout") return send(200, { ok: true });
      if (route === "POST /devices/register") {
        return send(200, {
          device: {
            id: body?.device_id,
            name: body?.name,
            platform: body?.platform,
            connector_version: body?.connector_version,
            mode_hint: body?.mode_hint,
          },
          device_secret: "dsk-dev-secret-1",
        });
      }
      if (route === "POST /devices/router-token") {
        return send(200, {
          device_id: body?.device_id,
          principal: "device",
          tokens: [
            {
              router_id: "r1",
              router_url: cloudRouterUrl,
              token: "mt_unused",
              token_id: "tok-dsk-1",
              expires_at: new Date(Date.now() + 3600_000).toISOString(),
            },
          ],
        });
      }
      if (method === "PATCH" && url.pathname.startsWith("/devices/")) {
        return send(200, { device: { id: url.pathname.split("/").pop() } });
      }
      if (method === "DELETE" && url.pathname.startsWith("/devices/")) {
        return send(204);
      }
      send(404, { detail: "not found" });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { baseUrl: `http://127.0.0.1:${addr.port}`, requests };
}

/** Spawns an external `ConnectorHost` subprocess (with optional custom version for conflict tests). */
async function spawnExternalConnector(
  t: test.TestContext,
  dataDir: string,
  version?: string,
): Promise<{ proc: ChildProcess; ready: { router_url: string; admin_token: string; pid: number } }> {
  const script = `
    import { ConnectorHost } from ${JSON.stringify(CONNECTOR_INDEX)};
    const host = new ConnectorHost({
      dataDir: ${JSON.stringify(dataDir)},
      mode: "cli",
      ${version ? `connectorVersion: ${JSON.stringify(version)},` : ""}
      enablePresence: false,
      hubOptions: { tickIntervalMs: 0 },
      onShutdownRequested: async () => {
        await host.stop();
        process.exit(0);
      },
    });
    const ready = await host.start();
    process.stdout.write(JSON.stringify({ router_url: ready.router_url, admin_token: ready.admin_token, pid: process.pid }) + "\\n");
    process.on("SIGTERM", () => void host.stop().finally(() => process.exit(0)));
  `;
  const proc = spawn(process.execPath, ["--no-warnings=ExperimentalWarning", "--input-type=module", "-e", script], {
    cwd: CONNECTOR_ROOT,
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => {
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.kill("SIGTERM");
      await Promise.race([
        new Promise((r) => proc.once("exit", r)),
        new Promise((r) => setTimeout(r, 3_000)),
      ]);
      if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
    }
  });

  let out = "";
  let err = "";
  const ready = await new Promise<{ router_url: string; admin_token: string; pid: number }>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`External connector timed out: ${err}`)), 15_000);
    proc.stderr?.on("data", (c: Buffer) => (err += c.toString("utf8")));
    proc.stdout?.on("data", (c: Buffer) => {
      out += c.toString("utf8");
      const nl = out.indexOf("\n");
      if (nl >= 0) {
        clearTimeout(timer);
        resolve(JSON.parse(out.slice(0, nl)) as { router_url: string; admin_token: string; pid: number });
      }
    });
    proc.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`External connector exited early (${code}): ${err}`));
    });
  });
  return { proc, ready };
}

// ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────

test("ConnectorSupervisor cleans up and retries failed handshakes after ready", { timeout: 45_000 }, async (t) => {
  await using routerWithoutAdmin = await LocalRouter.start({ port: 0 });
  for (const [stage, routerUrl] of [
    ["Router connection", "ws://127.0.0.1:0"],
    ["LocalAdmin status", routerWithoutAdmin.url],
  ]) {
    await t.test(stage, async (t) => {
      const dataDir = makeTempDir(t, "aa-dsk-handshake-");
      const pidFile = path.join(dataDir, "first-pid");
      const entry = path.join(dataDir, "connector.mjs");
      writeFileSync(entry, [
        'import { existsSync, writeFileSync } from "node:fs";',
        'import { runCli } from ' + JSON.stringify(pathToFileURL(CONNECTOR_CLI).href) + ';',
        'const firstPid = ' + JSON.stringify(pidFile) + ';',
        'if (existsSync(firstPid)) process.exit(await runCli(process.argv.slice(2)));',
        'writeFileSync(firstPid, String(process.pid));',
        'console.log(JSON.stringify({ v: 1, event: "ready", router_url: ' + JSON.stringify(routerUrl) + ' }));',
        'process.stdin.resume();',
        'process.stdin.once("end", () => process.exit(0));',
        'setTimeout(() => process.exit(1), 15000).unref();',
      ].join("\n"));
      const supervisor = new ConnectorSupervisor({ dataDir, entry, execPath: process.execPath, env: () => process.env });
      await using _stopSupervisor = { [Symbol.asyncDispose]: () => supervisor.stopForQuit() };
      const failed = await supervisor.start();
      assert.equal(failed.ownership, "error");
      assert.ok(failed.lastError);
      assert.equal(failed.localConnection, null);
      const firstPid = Number(readFileSync(pidFile, "utf8"));
      assert.throws(() => process.kill(firstPid, 0), { code: "ESRCH" });
      const recovered = await waitFor(() => {
        const state = supervisor.getState();
        return state.ownership === "managed" ? state : null;
      }, "automatic recovery after failed handshake");
      assert.ok(recovered.localConnection);
      assert.notEqual(recovered.status?.pid, firstPid);
    });
  }
});

test("ConnectorSupervisor retries an attach handshake without stopping the external Connector", { timeout: 30_000 }, async (t) => {
  const dataDir = makeTempDir(t, "aa-dsk-attach-retry-");
  const { proc, ready } = await spawnExternalConnector(t, dataDir);
  t.mock.method(LocalAdminClient.prototype, "open_local_tunnel", async () => {
    throw new Error("Local tunnel unavailable during attach");
  }, { times: 1 });
  const supervisor = new ConnectorSupervisor({ dataDir, entry: CONNECTOR_CLI, execPath: process.execPath, env: () => process.env });
  await using _stopSupervisor = { [Symbol.asyncDispose]: () => supervisor.stopForQuit() };
  const failed = await supervisor.start();
  assert.equal(failed.ownership, "error");
  assert.equal(failed.lastError, "Local tunnel unavailable during attach");
  assert.equal(proc.exitCode, null);
  const recovered = await waitFor(() => {
    const state = supervisor.getState();
    return state.ownership === "attached" ? state : null;
  }, "automatic reattach after failed local tunnel");
  assert.ok(recovered.localConnection);
  assert.equal(recovered.status?.pid, ready.pid);
});

test("ConnectorSupervisor managed mode: serve --rpc, local tunnel, SSO login, enrollment tunnel refresh, SAS pairing notification, graceful quit", { timeout: 90_000 }, async (t) => {
  const dataDir = makeTempDir(t, "aa-dsk-managed-");
  await using cloudRouter = await LocalRouter.start({ port: 0 });
  const control = await startMockControlPlane(t, cloudRouter.url);

  const openedUrls: string[] = [];
  const localConns: Array<DesktopLocalConnection | null> = [];
  const notifiedPairings: LocalAdminPairing[] = [];

  const supervisor = new ConnectorSupervisor({
    entry: CONNECTOR_CLI,
    execPath: process.execPath,
    dataDir,
    env: () => ({ ...process.env, MESHCALL_STRICT: "1" }),
    autoRestart: false,
    openExternal: (url) => {
      openedUrls.push(url);
    },
    onPairingApprovalNeeded: (pairing) => {
      notifiedPairings.push(pairing);
    },
  });
  supervisor.on("localConnection", (conn: DesktopLocalConnection | null) => {
    localConns.push(conn);
  });

  const started = await supervisor.start();
  await using _stopSupervisor = { [Symbol.asyncDispose]: () => supervisor.stopForQuit() };

  // 1. Booted in managed mode with ready local tunnel.
  assert.equal(started.ownership, "managed");
  assert.equal(started.status?.host_mode, "rpc");
  assert.equal(started.status?.logged_in, false);
  assert.ok(started.localConnection);
  assert.match(started.localConnection.credential, /^mtun_/);
  const initialDeviceId = started.localConnection.deviceId;

  // Verify the local tunnel works directly from a renderer-style Mesh connection (no pairing).
  {
    await using rendererMesh = await Mesh.connect(new Router(started.localConnection.routerUrl), {
      tunnel: started.localConnection.credential,
      retry: false,
    });
    const info = await rendererMesh.unary<Record<string, never>, { mode: string | null }>(
      "aa.v3.Device",
      "info",
      {},
      { instance: started.localConnection.deviceId },
    );
    assert.equal(info.mode, null);
  }

  // 2. SSO loginStart (access_level=full, opens browser) -> loginPoll -> getAccessToken.
  const login = await supervisor.loginStart({ serverUrl: control.baseUrl, watch: false });
  assert.equal(login.user_code, "DSK3-8M2P");
  assert.equal(login.access_level, "full");
  assert.deepEqual(openedUrls, ["http://127.0.0.1/claim?code=DSK3-8M2P"]);

  const polled = await supervisor.loginPoll();
  assert.equal(polled.status, "approved");
  assert.equal(polled.auth?.logged_in, true);
  assert.equal(polled.auth?.needs_enrollment_choice, true);

  const tok = await supervisor.getAccessToken(120);
  assert.equal(tok.access_level, "full");
  assert.match(tok.access_token, /^at-full-/);

  // 3. Explicit encrypted enrollment -> onLocalConnection pushes a refreshed tunnel for the new device_id!
  const enrolled = await supervisor.enrollOnline("encrypted");
  assert.equal(enrolled.online, true);
  assert.equal(enrolled.mode, "encrypted");
  assert.ok(enrolled.device_id && enrolled.device_id !== initialDeviceId);
  const deviceId = enrolled.device_id;

  const refreshedConn = await waitFor(
    () => localConns.find((c) => c !== null && c.deviceId === deviceId) ?? null,
    "refreshed localConnection after enrollment",
  );
  assert.equal(refreshedConn.deviceId, deviceId);
  assert.match(refreshedConn.credential, /^mtun_/);

  // 3b. Split MCP policy in encrypted mode: Local MCP toggles on/off cleanly while Cloud MCP is rejected.
  await assert.rejects(
    () => supervisor.setMcpPolicy({ allowCloudMcp: true }),
    /encrypted|cloud/i,
  );
  const encLocalOn = await supervisor.setMcpPolicy({ allowLocalMcp: true });
  assert.equal(encLocalOn.allow_local_mcp, true);
  assert.equal(encLocalOn.allow_cloud_mcp, false);
  assert.ok(encLocalOn.mcp_url?.startsWith("http://127.0.0.1:"));
  const encLocalOff = await supervisor.setMcpPolicy({ allowLocalMcp: false });
  assert.equal(encLocalOff.allow_local_mcp, false);
  assert.equal(encLocalOff.allow_cloud_mcp, false);
  assert.equal(encLocalOff.mcp_url, null);

  // 4. Remote 4-stage SAS pairing via DeviceAdmin on cloudRouter -> watch_pairings triggers onPairingApprovalNeeded!
  const clientKeys = await generateE2EKey();
  const pairingId = `pair-dsk-${randomBytes(4).toString("hex")}`;
  const nonceC = new Uint8Array(randomBytes(32));
  const commit = sasCommitBase64Url(deviceId, pairingId, clientKeys.publicKey, nonceC);

  await using controlMesh = await Mesh.connect(cloudRouter);
  await controlMesh.unary(
    "aa.v3.DeviceAdmin",
    "pairing_start",
    {
      pairing_id: pairingId,
      c_pub: clientKeys.publicKey,
      client_label: "My iPhone",
      commit,
      platform: "ios",
    },
    { instance: deviceId },
  );

  const alerted = await waitFor(
    () => notifiedPairings.find((p) => p.pairing_id === pairingId) ?? null,
    "onPairingApprovalNeeded callback on awaiting_allow",
  );
  assert.equal(alerted.status, "awaiting_allow");
  assert.equal(alerted.sas_code, null);
  assert.equal(alerted.client_label, "My iPhone");

  // Host clicks Allow -> unlocks key exchange
  await supervisor.resolvePairing({ pairingId, decision: "allow" });
  const statusAfterAllow = await controlMesh.unary<
    { pairing_id: string },
    { status: string; d_pub: string | null; nonce_d: string | null }
  >(
    "aa.v3.DeviceAdmin",
    "pairing_status",
    { pairing_id: pairingId },
    { instance: deviceId },
  );
  assert.equal(statusAfterAllow.status, "pending_reveal");
  assert.ok(statusAfterAllow.d_pub);
  assert.ok(statusAfterAllow.nonce_d);

  // Client reveals nonce_c -> SAS code now visible on Host
  await controlMesh.unary(
    "aa.v3.DeviceAdmin",
    "pairing_reveal",
    { pairing_id: pairingId, nonce_c: Buffer.from(nonceC).toString("base64url") },
    { instance: deviceId },
  );
  const ready = await waitFor(
    () =>
      supervisor
        .getState()
        .pendingPairings.find((p) => p.pairing_id === pairingId && p.status === "awaiting_approval") ?? null,
    "pairing awaiting_approval with sas_code",
  );
  assert.match(ready.sas_code ?? "", /^[0-9A-Z]{4}-[0-9A-Z]{4}$/);

  // Host clicks Confirm match -> writes client to allowlist
  await supervisor.resolvePairing({ pairingId, decision: "approve", sasCode: ready.sas_code ?? undefined });
  const clients = await supervisor.listClients();
  assert.deepEqual(clients.clients.map((c) => c.client_pub_key), [clientKeys.publicKey]);

  // 5. Graceful quit closes managed child via stdin and cleans up connector.lock.
  await supervisor.stopForQuit();
  assert.equal(supervisor.getState().ownership, "stopped");
  assert.equal(existsSync(path.join(dataDir, "connector.lock")), false);
});

// ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────

test("ConnectorSupervisor attached mode: attaches to external compatible Connector and never kills it on quit", { timeout: 60_000 }, async (t) => {
  const dataDir = makeTempDir(t, "aa-dsk-attached-");
  const ext = await spawnExternalConnector(t, dataDir);

  const supervisor = new ConnectorSupervisor({
    entry: CONNECTOR_CLI,
    execPath: process.execPath,
    dataDir,
    env: () => ({ ...process.env }),
    autoRestart: false,
  });

  const state = await supervisor.start();
  assert.equal(state.ownership, "attached");
  assert.equal(state.status?.pid, ext.ready.pid);
  assert.ok(state.localConnection);
  assert.match(state.localConnection.credential, /^mtun_/);

  // Quitting Desktop detaches cleanly WITHOUT stopping the external Connector!
  await supervisor.stopForQuit();
  assert.equal(supervisor.getState().ownership, "stopped");
  assert.equal(ext.proc.exitCode, null, "external Connector process must still be alive");
  assert.equal(existsSync(path.join(dataDir, "connector.lock")), true);

  await using probeMesh = await Mesh.connect(new Router(ext.ready.router_url), {
    token: ext.ready.admin_token,
    retry: false,
  });
  const aliveStatus = await new LocalAdminClient(probeMesh).status();
  assert.equal(aliveStatus.pid, ext.ready.pid);
});

test("ConnectorSupervisor attached mode: seamlessly takes over as managed when external Connector yields/exits", { timeout: 60_000 }, async (t) => {
  const dataDir = makeTempDir(t, "aa-dsk-attached-takeover-");
  const ext = await spawnExternalConnector(t, dataDir);
  const conflicts: DesktopConflictInfo[] = [];

  const supervisor = new ConnectorSupervisor({
    entry: CONNECTOR_CLI,
    execPath: process.execPath,
    dataDir,
    env: () => ({ ...process.env }),
    autoRestart: true,
    onConflict: (c) => conflicts.push(c),
  });
  await using _stopSupervisor = { [Symbol.asyncDispose]: () => supervisor.stopForQuit() };

  const initial = await supervisor.start();
  assert.equal(initial.ownership, "attached");
  assert.equal(initial.status?.pid, ext.ready.pid);

  // External Connector yields gracefully (e.g. DSH plugin stopping its embedded Connector for Desktop).
  ext.proc.kill("SIGTERM");
  await new Promise<void>((resolve) => {
    if (ext.proc.exitCode !== null || ext.proc.signalCode !== null) {
      resolve();
      return;
    }
    ext.proc.once("exit", () => resolve());
  });

  const takenOver = await waitFor(() => {
    const st = supervisor.getState();
    return st.ownership === "managed" && st.localConnection ? st : null;
  }, "automatic takeover from attached to managed", 20_000);

  assert.equal(conflicts.length, 0, "graceful external exit must not trigger a conflict prompt");
  assert.equal(takenOver.ownership, "managed");
  assert.ok(takenOver.status?.pid && takenOver.status.pid !== ext.ready.pid);
  assert.ok(takenOver.localConnection);
  assert.match(takenOver.localConnection.credential, /^mtun_/);
});

// ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────

test("ConnectorSupervisor incompatible version conflict -> user-confirmed resolveConflict('replace') takes over", { timeout: 60_000 }, async (t) => {
  const dataDir = makeTempDir(t, "aa-dsk-conflict-");
  const ext = await spawnExternalConnector(t, dataDir, "2.1.0");
  const conflicts: DesktopConflictInfo[] = [];

  const supervisor = new ConnectorSupervisor({
    entry: CONNECTOR_CLI,
    execPath: process.execPath,
    dataDir,
    env: () => ({ ...process.env }),
    autoRestart: false,
    onConflict: (c) => conflicts.push(c),
  });

  const state1 = await supervisor.start();
  await using _stopSupervisor = { [Symbol.asyncDispose]: () => supervisor.stopForQuit() };

  assert.equal(state1.ownership, "conflict");
  assert.equal(state1.conflict?.kind, "incompatible_version");
  assert.equal(state1.conflict?.foundVersion, "2.1.0");
  assert.equal(conflicts.length, 1);
  assert.equal(ext.proc.exitCode, null, "conflicting Connector must not be killed before user confirms");

  // User clicks "停止旧进程并接管"
  const state2 = await supervisor.resolveConflict("replace");
  assert.equal(state2.ownership, "managed");
  assert.equal(state2.conflict, null);
  assert.equal(state2.status?.connector_version, EXPECTED_CONNECTOR_VERSION);
  assert.notEqual(state2.status?.pid, ext.ready.pid);
});

// ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────

test("Bundled build/connector/desktop-entry.mjs strips ELECTRON_RUN_AS_NODE and boots cleanly", { timeout: 90_000 }, async (t) => {
  const bundle = spawnSync(process.execPath, [path.join(DESKTOP_ROOT, "scripts", "bundle-connector.mjs")], {
    cwd: DESKTOP_ROOT,
    encoding: "utf8",
  });
  assert.equal(bundle.status, 0, `bundle-connector failed:\n${bundle.stderr || bundle.stdout}`);

  const desktopEntry = path.join(DESKTOP_ROOT, "build", "connector", "desktop-entry.mjs");
  assert.equal(existsSync(desktopEntry), true);

  // Pure-JS `@anthropic-ai/claude-agent-sdk` stays staged, while ~400 MiB/arch platform binary
  // packages (`@anthropic-ai/claude-agent-sdk-*`) are excluded so Desktop uses the user's own `claude` CLI.
  const anthropicDir = path.join(DESKTOP_ROOT, "build", "connector", "node_modules", "@anthropic-ai");
  assert.equal(existsSync(path.join(anthropicDir, "claude-agent-sdk", "package.json")), true);
  const bundledAnthropicPkgs = readdirSync(anthropicDir).sort();
  assert.deepEqual(
    bundledAnthropicPkgs.filter((name) => name.startsWith("claude-agent-sdk-")),
    [],
    `unexpected bundled Claude SDK native binaries: ${bundledAnthropicPkgs.join(", ")}`,
  );

  const dataDir = makeTempDir(t, "aa-dsk-bundled-");
  const supervisor = new ConnectorSupervisor({
    entry: desktopEntry,
    execPath: process.execPath,
    dataDir,
    env: () => ({ ...process.env }),
    autoRestart: false,
  });

  const state = await supervisor.start();
  await using _stop = { [Symbol.asyncDispose]: () => supervisor.stopForQuit() };

  assert.equal(state.ownership, "managed");
  assert.equal(state.status?.host_mode, "rpc");
  assert.ok(state.localConnection);
  assert.match(state.localConnection.credential, /^mtun_/);
});

// ───────────────────────────────────────────────────────────────────────────────────────────────────────────────────

test("ConnectorSupervisor.restart() restarts a managed Connector with a fresh PID and local tunnel", { timeout: 60_000 }, async (t) => {
  const dataDir = makeTempDir(t, "aa-dsk-restart-");
  const supervisor = new ConnectorSupervisor({
    entry: CONNECTOR_CLI,
    execPath: process.execPath,
    dataDir,
    env: () => ({ ...process.env }),
    autoRestart: false,
  });

  const started = await supervisor.start();
  await using _stop = { [Symbol.asyncDispose]: () => supervisor.stopForQuit() };

  assert.equal(started.ownership, "managed");
  const firstPid = started.status?.pid;
  assert.ok(firstPid && firstPid > 0);

  const restarted = await supervisor.restart();
  assert.equal(restarted.ownership, "managed");
  assert.ok(restarted.status?.pid && restarted.status.pid > 0);
  assert.notEqual(restarted.status.pid, firstPid);
  assert.ok(restarted.localConnection);
  assert.match(restarted.localConnection.credential, /^mtun_/);
});

test("resolveEffectiveStatusDeviceName replaces null or placeholder names with cleaned OS hostname", () => {
  assert.equal(resolveEffectiveStatusDeviceName("Studio Mac", "Work-Mac.local"), "Studio Mac");
  assert.equal(resolveEffectiveStatusDeviceName(null, "HUAWEI-MateBook-Pro.local"), "HUAWEI-MateBook-Pro");
  assert.equal(resolveEffectiveStatusDeviceName("This Computer", "HUAWEI-MateBook-Pro"), "HUAWEI-MateBook-Pro");
  assert.equal(resolveEffectiveStatusDeviceName("这台电脑", "DevBox.local"), "DevBox");
});

test("ConnectorSupervisor.setTelemetry() updates local Connector preference and refreshes snapshot", { timeout: 60_000 }, async (t) => {
  const dataDir = makeTempDir(t, "aa-dsk-telemetry-");
  const supervisor = new ConnectorSupervisor({
    entry: CONNECTOR_CLI,
    execPath: process.execPath,
    dataDir,
    env: () => {
      const clean = { ...process.env };
      delete clean.AA_TELEMETRY;
      delete clean.DO_NOT_TRACK;
      return clean;
    },
    autoRestart: false,
  });

  const started = await supervisor.start();
  await using _stop = { [Symbol.asyncDispose]: () => supervisor.stopForQuit() };

  assert.equal(started.ownership, "managed");
  assert.equal(started.status?.telemetry_enabled, true);
  assert.equal(started.status?.telemetry_env_disabled, false);

  const disabled = await supervisor.setTelemetry(false);
  assert.deepEqual(disabled, { telemetry_enabled: false, telemetry_env_disabled: false });
  assert.equal(supervisor.getState().status?.telemetry_enabled, false);

  const enabled = await supervisor.setTelemetry(true);
  assert.deepEqual(enabled, { telemetry_enabled: true, telemetry_env_disabled: false });
  assert.equal(supervisor.getState().status?.telemetry_enabled, true);
});

test("ConnectorSupervisor prefers bundledNodeBin and omits ELECTRON_RUN_AS_NODE when spawning managed Connector", { timeout: 30_000 }, async (t) => {
  if (process.platform === "win32") return;
  const dataDir = makeTempDir(t, "aa-dsk-bundled-node-spawn-");
  const markerPath = path.join(dataDir, "observed-env.json");
  const probeEntry = path.join(dataDir, "probe-connector.mjs");
  writeFileSync(
    probeEntry,
    `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(markerPath)}, JSON.stringify({
  execPath: process.execPath,
  electronRunAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null,
}));
process.stderr.write(JSON.stringify({ ok: false, error: { code: "probe_exit", message: "probe completed" } }) + "\\n");
process.exit(1);
`,
    "utf8",
  );

  const supervisor = new ConnectorSupervisor({
    entry: probeEntry,
    execPath: "/nonexistent/electron-should-not-be-used",
    bundledNodeBin: process.execPath,
    dataDir,
    env: () => ({ ...process.env, ELECTRON_RUN_AS_NODE: "1" }),
    autoRestart: false,
  });

  const snap = await supervisor.start();
  await supervisor.stopForQuit();

  assert.equal(snap.ownership, "error");
  const observed = JSON.parse(readFileSync(markerPath, "utf8")) as {
    execPath: string;
    electronRunAsNode: string | null;
  };
  assert.equal(observed.electronRunAsNode, null, "bundledNodeBin spawn must strip ELECTRON_RUN_AS_NODE");
});
