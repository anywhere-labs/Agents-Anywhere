/**
 * End-to-end tests for human-first `aa-connector login`, `orches login`, and `aa-connector pair` UX,
 * plus non-interactive / `--json` compatibility and URL normalization / headless browser-launch guards.
 */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { generateE2EKey, LocalRouter, Mesh } from "meshcall";

import { runCli } from "../src/cli/cli-runner.js";
import {
  bareOriginControlFallback,
  canOpenBrowser,
  DEFAULT_CLOUD_SERVER_URL,
  displayServerUrl,
  normalizeCliServerUrl,
} from "../src/cli/cli-interactive.js";
import { EXIT_ERROR, EXIT_OK, EXIT_USAGE } from "../src/common/caller.js";
import { DEFAULT_APP_CHANNEL, getChannelProfile } from "../src/common/channel.js";
import { ConnectorHost } from "../src/host/connector-host.js";
import type { ProbeBinary } from "../src/runtime/agents/agent-catalog.js";
import { computeSasCommit } from "../src/common/crockford.js";

const DEVICE_ADMIN = "aa.v3.DeviceAdmin";

function makeCapture() {
  let out = "";
  let err = "";
  return {
    stdout: { write(chunk: string) { out += chunk; return true; } },
    stderr: { write(chunk: string) { err += chunk; return true; } },
    get out() { return out; },
    get err() { return err; },
  };
}

function makeTempDir(t: test.TestContext): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aa-cli-ux-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function jsonResp(status: number, body?: unknown): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("normalizeCliServerUrl, bareOriginControlFallback, displayServerUrl, and canOpenBrowser guards", () => {
  assert.equal(normalizeCliServerUrl("v3.agents-anywhere.com"), "https://v3.agents-anywhere.com/api/control");
  assert.equal(normalizeCliServerUrl("https://v3.agents-anywhere.com/"), "https://v3.agents-anywhere.com/api/control");
  assert.equal(normalizeCliServerUrl("https://v3.agents-anywhere.com/api/control/"), "https://v3.agents-anywhere.com/api/control");
  assert.equal(normalizeCliServerUrl("alpha.agents-anywhere.com"), "https://alpha.agents-anywhere.com/api/control");
  assert.equal(normalizeCliServerUrl("aa.company.local"), "https://aa.company.local");
  assert.equal(normalizeCliServerUrl("localhost:8000"), "http://localhost:8000");
  assert.equal(normalizeCliServerUrl("127.0.0.1:8080/api/control/"), "http://127.0.0.1:8080/api/control");

  assert.equal(bareOriginControlFallback("https://my.host"), "https://my.host/api/control");
  assert.equal(bareOriginControlFallback("https://my.host/api/control"), null);
  assert.equal(displayServerUrl("https://v3.agents-anywhere.com/api/control"), "https://v3.agents-anywhere.com");

  assert.equal(canOpenBrowser({ SSH_CONNECTION: "1.2.3.4 22 5.6.7.8 22" }, "darwin"), false);
  assert.equal(canOpenBrowser({ SSH_TTY: "/dev/pts/0" }, "linux"), false);
  assert.equal(canOpenBrowser({ CI: "true" }, "darwin"), false);
  assert.equal(canOpenBrowser({}, "linux"), false);
  assert.equal(canOpenBrowser({ WAYLAND_DISPLAY: "wayland-0" }, "linux"), true);
  assert.equal(canOpenBrowser({ DISPLAY: ":0" }, "linux"), true);
  assert.equal(canOpenBrowser({}, "darwin"), true);
  assert.equal(canOpenBrowser({}, "win32"), true);
});

test("aa-connector --help documents login --no-browser and pair allow/approve/reject", async () => {
  const cap = makeCapture();
  const code = await runCli(["--help"], { stdout: cap.stdout, stderr: cap.stderr, isTTY: false });
  assert.equal(code, EXIT_OK);
  assert.match(cap.out, /login \[start\|poll\|status\].*--no-browser/);
  assert.match(cap.out, /pair \[list \[--all\] \| watch \| allow \[id\] \[--wait\] \| approve \[id\] --code XXXX-XXXX \| reject \[id\]\]/);
});

test("aa-connector login defaults to official cloud server, auto-opens browser, avoids pending spam, and respects --no-browser", async (t) => {
  const dataDir = makeTempDir(t);
  const requests: string[] = [];
  let pollCalls = 0;

  const fetchImpl = (async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    requests.push(`${(init?.method ?? "GET").toUpperCase()} ${url}`);
    if (url === `${DEFAULT_CLOUD_SERVER_URL}/auth/device/start`) {
      return jsonResp(200, {
        device_code: "dc-official-1",
        user_code: "ABCD-EFGH",
        verification_uri: "https://v3.agents-anywhere.com/claim",
        verification_uri_complete: "https://v3.agents-anywhere.com/claim?code=ABCD-EFGH",
        access_level: "device",
        expires_at: new Date(Date.now() + 300_000).toISOString(),
        interval: 0.02,
      });
    }
    if (url === `${DEFAULT_CLOUD_SERVER_URL}/auth/device/poll`) {
      pollCalls += 1;
      if (pollCalls === 1) {
        return jsonResp(428, { error: "authorization_pending", interval: 0.02 });
      }
      return jsonResp(200, {
        access_token: "at-official",
        refresh_token: "rt-official",
        token_type: "bearer",
        expires_in: 3600,
        access_level: "device",
        user: { id: "u-official", email: "alice@example.com", display_name: "Alice" },
      });
    }
    return jsonResp(404, { detail: "not found" });
  }) as typeof fetch;

  // 1. Default interactive TTY login: no --server needed, opens browser once, clean output without pending spam.
  const openedUrls: string[] = [];
  const cap = makeCapture();
  const code = await runCli(["--data-dir", dataDir, "login"], {
    stdout: cap.stdout,
    stderr: cap.stderr,
    isTTY: true,
    env: { NO_COLOR: "1" },
    fetchImpl,
    installSignalHandlers: false,
    openUrl: (target) => {
      openedUrls.push(target);
      return true;
    },
  });

  assert.equal(code, EXIT_OK, cap.err);
  assert.equal(requests[0], `POST ${DEFAULT_CLOUD_SERVER_URL}/auth/device/start`);
  assert.deepEqual(openedUrls, ["https://v3.agents-anywhere.com/claim?code=ABCD-EFGH"]);
  assert.match(cap.out, /Sign in to Agents Anywhere/);
  assert.match(cap.out, /ABCD-EFGH/);
  assert.match(cap.out, /Opened your browser automatically/);
  assert.equal(cap.out.includes("Login status: pending"), false, "must never spam Login status: pending");
  const defaultProfile = getChannelProfile(DEFAULT_APP_CHANNEL);
  assert.match(cap.out, /Signed in as alice@example\.com \(device access\)/);
  assert.ok(cap.out.includes(`${defaultProfile.cliCommandNames[1]} online`));

  // 2. --no-browser suppresses browser launch; `orches login` gives `orches devices` next-step hint.
  pollCalls = 0;
  openedUrls.length = 0;
  const capOrches = makeCapture();
  const orchesCode = await runCli(["--data-dir", dataDir, "orches", "login", "--no-browser"], {
    stdout: capOrches.stdout,
    stderr: capOrches.stderr,
    isTTY: true,
    env: { NO_COLOR: "1" },
    fetchImpl,
    installSignalHandlers: false,
    openUrl: (target) => {
      openedUrls.push(target);
      return true;
    },
  });
  assert.equal(orchesCode, EXIT_OK, capOrches.err);
  assert.deepEqual(openedUrls, [], "--no-browser must skip browser launch");
  assert.match(capOrches.out, /Open the URL above on any device/);
  assert.ok(capOrches.out.includes(`${defaultProfile.cliCommandNames[0]} devices`));
});

test("aa-connector login --server <bare-self-host> automatically retries /api/control on 404/405/HTML", async (t) => {
  const dataDir = makeTempDir(t);
  const triedUrls: string[] = [];

  const fetchImpl = (async (input) => {
    const url = typeof input === "string" ? input : input.toString();
    triedUrls.push(url);
    if (url === "https://selfhost.example/auth/device/start") {
      // Simulate Next.js / reverse proxy returning 405 Method Not Allowed on root.
      return new Response("<html>Method Not Allowed</html>", {
        status: 405,
        headers: { "content-type": "text/html" },
      });
    }
    if (url === "https://selfhost.example/api/control/auth/device/start") {
      return jsonResp(200, {
        device_code: "dc-sh-1",
        user_code: "SELF-HOST",
        verification_uri: "https://selfhost.example/claim",
        access_level: "device",
        expires_at: new Date(Date.now() + 300_000).toISOString(),
        interval: 1,
      });
    }
    return jsonResp(404);
  }) as typeof fetch;

  const cap = makeCapture();
  const code = await runCli(
    ["--data-dir", dataDir, "--json", "login", "start", "--server", "selfhost.example"],
    {
      stdout: cap.stdout,
      stderr: cap.stderr,
      isTTY: false,
      fetchImpl,
      installSignalHandlers: false,
    },
  );
  assert.equal(code, EXIT_OK, cap.err);
  assert.deepEqual(triedUrls, [
    "https://selfhost.example/auth/device/start",
    "https://selfhost.example/api/control/auth/device/start",
  ]);
  const parsed = JSON.parse(cap.out) as { ok: boolean; data: { server_url: string; user_code: string } };
  assert.equal(parsed.ok, true);
  assert.equal(parsed.data.server_url, "https://selfhost.example/api/control");
  assert.equal(parsed.data.user_code, "SELF-HOST");
});

test("aa-connector pair interactive TTY wizard and non-interactive subcommands end-to-end", async (t) => {
  const dataDir = makeTempDir(t);
  const SERVER = "https://aa.pair.test";
  await using cloudRouter = await LocalRouter.start({ port: 0, host: "127.0.0.1" });
  const probe: ProbeBinary = async () => ({ path: undefined, version: null });

  let registeredDeviceId = "";
  const fetchImpl = (async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    if (method === "POST" && url.pathname === "/auth/device/start") {
      return jsonResp(200, {
        device_code: "dc-pair",
        user_code: "PAIR-1234",
        verification_uri: `${SERVER}/claim`,
        access_level: "full",
        expires_at: new Date(Date.now() + 300_000).toISOString(),
        interval: 1,
      });
    }
    if (method === "POST" && url.pathname === "/auth/device/poll") {
      return jsonResp(200, {
        access_token: "at-pair",
        refresh_token: "rt-pair",
        token_type: "bearer",
        expires_in: 3600,
        access_level: "full",
        user: { id: "user-pair", email: "pair@example.test" },
      });
    }
    if (method === "POST" && url.pathname === "/devices/register") {
      registeredDeviceId = String(body?.device_id ?? "dev-pair");
      return jsonResp(200, { device: { id: registeredDeviceId }, device_secret: "secret-pair" });
    }
    if (method === "POST" && url.pathname === "/devices/router-token") {
      return jsonResp(200, {
        device_id: registeredDeviceId,
        principal: `device:${registeredDeviceId}`,
        tokens: [
          {
            router_id: "r1",
            router_url: cloudRouter.url,
            token: "t1",
            token_id: "tid-1",
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
          },
        ],
      });
    }
    if (method === "PATCH" && url.pathname.startsWith("/devices/")) {
      return jsonResp(200, { device: { id: registeredDeviceId } });
    }
    return jsonResp(404);
  }) as typeof fetch;

  const host = new ConnectorHost({
    dataDir,
    mode: "rpc",
    ccSwitchDir: path.join(dataDir, ".cc-switch"),
    hubOptions: { probeBinary: probe, tickIntervalMs: 0, turnEndRefreshDelayMs: 3_600_000 },
    fetchImpl,
    defaultServerUrl: SERVER,
    enablePresence: false,
    buildRemoteMesh: () => new Mesh(cloudRouter),
  });
  await host.start();
  t.after(async () => {
    await host.stop().catch(() => undefined);
  });

  // Log in and go online in encrypted mode so SAS pairing is active.
  await host.loginStart({ serverUrl: SERVER, accessLevel: "full" });
  const polled = await host.loginPoll();
  assert.equal(polled.status, "approved");
  await host.goOnline({ mode: "encrypted" });
  const deviceId = host.getStatus().device_id!;
  assert.ok(deviceId);

  await using control = await Mesh.connect(cloudRouter);

  const startRemotePairing = async (label: string, platform: string) => {
    const clientKeys = await generateE2EKey();
    const pairingId = `pair-${randomBytes(6).toString("hex")}`;
    const nonceC = new Uint8Array(randomBytes(32));
    const commit = Buffer.from(
      computeSasCommit({
        deviceId,
        pairingId,
        clientPub: new Uint8Array(Buffer.from(clientKeys.publicKey, "base64url")),
        nonceC,
      }),
    ).toString("base64url");
    await control.unary(
      DEVICE_ADMIN,
      "pairing_start",
      { pairing_id: pairingId, c_pub: clientKeys.publicKey, client_label: label, commit, platform },
      { instance: deviceId },
    );
    const revealWhenAllowed = async () => {
      for (let i = 0; i < 60; i += 1) {
        const st = await control.unary<Record<string, unknown>, { status: string }>(
          DEVICE_ADMIN,
          "pairing_status",
          { pairing_id: pairingId },
          { instance: deviceId },
        );
        if (st.status === "pending_reveal") {
          await control.unary(
            DEVICE_ADMIN,
            "pairing_reveal",
            { pairing_id: pairingId, nonce_c: Buffer.from(nonceC).toString("base64url") },
            { instance: deviceId },
          );
          return;
        }
        if (st.status !== "awaiting_allow") return;
        await new Promise((r) => setTimeout(r, 25));
      }
    };
    return { pairingId, clientPub: clientKeys.publicKey, revealWhenAllowed };
  };

  // ── Case 1: Interactive TTY wizard happy path (`aa-connector pair` with no args) ──────────────────────────
  {
    const remote = await startRemotePairing("Chrome on macOS", "web");
    const revealTask = remote.revealWhenAllowed();
    const stdin = new PassThrough();
    const cap = makeCapture();

    const runTask = runCli(["--data-dir", dataDir, "pair"], {
      stdin,
      stdout: cap.stdout,
      stderr: cap.stderr,
      isTTY: true,
      env: { NO_COLOR: "1" },
      installSignalHandlers: false,
    });

    // Wait until stage 1 prompt appears, then answer `y`.
    for (let i = 0; i < 40 && !cap.out.includes("Allow this device to start key exchange?"); i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.match(cap.out, /Incoming encrypted pairing request/);
    assert.match(cap.out, /Chrome on macOS \(web\)/);
    stdin.write("y\n");

    // Wait until SAS code prompt appears, then answer `y`.
    for (let i = 0; i < 80 && !cap.out.includes("Does the code on the other device match?"); i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.match(cap.out, /[0-9A-Z]{4}-[0-9A-Z]{4}/);
    stdin.write("y\n");

    const [code] = await Promise.all([runTask, revealTask]);
    assert.equal(code, EXIT_OK, cap.err);
    assert.match(cap.out, /Paired with Chrome on macOS \(web\)/);
    const { clients } = host.listClients();
    assert.equal(clients.some((c) => c.clientPubKey === remote.clientPub), true);
  }

  // ── Case 2: Interactive wizard started BEFORE client requests pairing, then rejected at stage 2 ───────────
  {
    const stdin = new PassThrough();
    const cap = makeCapture();
    const runTask = runCli(["--data-dir", dataDir, "pair"], {
      stdin,
      stdout: cap.stdout,
      stderr: cap.stderr,
      isTTY: true,
      env: { NO_COLOR: "1" },
      installSignalHandlers: false,
    });

    for (let i = 0; i < 40 && !cap.out.includes("Waiting for a pairing request"); i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.match(cap.out, /Waiting for a pairing request/);

    const remote = await startRemotePairing("Unknown Browser", "web");
    const revealTask = remote.revealWhenAllowed();

    for (let i = 0; i < 60 && !cap.out.includes("Allow this device to start key exchange?"); i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    stdin.write("y\n");

    for (let i = 0; i < 80 && !cap.out.includes("Does the code on the other device match?"); i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    stdin.write("n\n");

    const [code] = await Promise.all([runTask, revealTask]);
    assert.equal(code, EXIT_OK, cap.err);
    assert.match(cap.out, /Pairing rejected/);
    const { clients } = host.listClients();
    assert.equal(clients.some((c) => c.clientPubKey === remote.clientPub), false);
  }

  // ── Case 3: Non-interactive subcommands (omitted ID, --wait, --code requirement, human table & --json) ────
  {
    const remote = await startRemotePairing("iPhone App", "ios");

    // Non-TTY bare `pair` defaults to `list` table without hanging.
    const listCap = makeCapture();
    const listCode = await runCli(["--data-dir", dataDir, "pair"], {
      stdout: listCap.stdout,
      stderr: listCap.stderr,
      isTTY: false,
      env: { NO_COLOR: "1" },
      installSignalHandlers: false,
    });
    assert.equal(listCode, EXIT_OK, listCap.err);
    assert.match(listCap.out, /STATUS\s+CLIENT\s+CODE\s+EXPIRES\s+ID/);
    assert.match(listCap.out, /iPhone App \(ios\)/);

    // `pair allow --wait` without ID auto-resolves unique active pairing and waits for SAS code.
    const revealTask = remote.revealWhenAllowed();
    const allowCap = makeCapture();
    const [allowCode] = await Promise.all([
      runCli(["--data-dir", dataDir, "--json", "pair", "allow", "--wait"], {
        stdout: allowCap.stdout,
        stderr: allowCap.stderr,
        isTTY: false,
        installSignalHandlers: false,
      }),
      revealTask,
    ]);
    assert.equal(allowCode, EXIT_OK, allowCap.err);
    const allowJson = JSON.parse(allowCap.out) as {
      ok: boolean;
      data: { status: string; pairing: { sas_code: string } };
    };
    assert.equal(allowJson.ok, true);
    assert.equal(allowJson.data.status, "awaiting_approval");
    const sasCode = allowJson.data.pairing.sas_code;
    assert.match(sasCode, /^[0-9A-Z]{4}-[0-9A-Z]{4}$/);

    // `pair approve` without --code or --yes is rejected cleanly with EXIT_USAGE.
    const noCodeCap = makeCapture();
    const noCodeExit = await runCli(["--data-dir", dataDir, "pair", "approve"], {
      stdout: noCodeCap.stdout,
      stderr: noCodeCap.stderr,
      isTTY: false,
      installSignalHandlers: false,
    });
    assert.equal(noCodeExit, EXIT_USAGE);
    assert.match(noCodeCap.err, /requires --code/);

    // Wrong --code fails with EXIT_ERROR.
    const wrongCap = makeCapture();
    const wrongExit = await runCli(["--data-dir", dataDir, "pair", "approve", "--code", "0000-0000"], {
      stdout: wrongCap.stdout,
      stderr: wrongCap.stderr,
      isTTY: false,
      installSignalHandlers: false,
    });
    assert.equal(wrongExit, EXIT_ERROR);

    // Correct --code with omitted ID succeeds!
    const okCap = makeCapture();
    const okExit = await runCli(["--data-dir", dataDir, "pair", "approve", "--code", sasCode], {
      stdout: okCap.stdout,
      stderr: okCap.stderr,
      isTTY: false,
      env: { NO_COLOR: "1" },
      installSignalHandlers: false,
    });
    assert.equal(okExit, EXIT_OK, okCap.err);
    assert.match(okCap.out, /Paired with iPhone App \(ios\)/);
    assert.equal(host.listClients().clients.some((c) => c.clientPubKey === remote.clientPub), true);
  }

  // ── Case 4: `pair reject` with omitted ID & prefix resolution ─────────────────────────────────────────────
  {
    const remote = await startRemotePairing("Tablet", "android");
    const rejCap = makeCapture();
    const rejCode = await runCli(["--data-dir", dataDir, "pair", "reject", remote.pairingId.slice(0, 9)], {
      stdout: rejCap.stdout,
      stderr: rejCap.stderr,
      isTTY: false,
      env: { NO_COLOR: "1" },
      installSignalHandlers: false,
    });
    assert.equal(rejCode, EXIT_OK, rejCap.err);
    assert.match(rejCap.out, /Rejected pairing request from Tablet/);
  }
});

test("ConnectorHost loginHandoffStart + loginPoll completes Web-to-Desktop deep-link login and handles denial", async (t) => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "aa-v3-handoff-login-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));

  const SERVER = "https://v3.example.test/api/control";
  const TOKEN_OK = "aaml_desktop_handoff_token_1234567890";
  const TOKEN_REJECT = "aaml_desktop_handoff_reject_1234567890";
  const TOKEN_UPGRADE = "aaml_desktop_handoff_upgrade_12345678";
  let handoffPhase: "pending_web_confirm" | "approved" | "rejected" = "pending_web_confirm";
  const capturedRequests: Record<string, unknown>[] = [];

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
    const jsonResp = (obj: unknown, status = 200) =>
      new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });

    if (url === `${SERVER}/auth/mobile-login/request`) {
      capturedRequests.push(body);
      return jsonResp({
        status: "pending_web_confirm",
        request_secret: "aamr_claimant_secret_0987654321",
        expires_at: new Date(Date.now() + 5 * 60_000).toISOString(),
        server_time: new Date().toISOString(),
      });
    }
    if (url === `${SERVER}/auth/mobile-login/status`) {
      assert.equal(body.request_secret, "aamr_claimant_secret_0987654321");
      return jsonResp({
        status: handoffPhase,
        user_id: "usr-handoff",
        device_name: "Studio Mac",
        client_platform: "desktop",
        expires_at: new Date(Date.now() + 5 * 60_000).toISOString(),
        server_time: new Date().toISOString(),
      });
    }
    if (url === `${SERVER}/auth/device/start`) {
      return jsonResp({
        device_code: "dev_code_cli_upgrade",
        user_code: "ABCD-EFGH",
        verification_uri: `${SERVER}/claim`,
        verification_uri_complete: `${SERVER}/claim?code=ABCD-EFGH`,
        access_level: "device",
        expires_in: 600,
        interval: 1,
      });
    }
    if (url === `${SERVER}/auth/device/poll`) {
      return jsonResp({
        access_token: "at_cli_device_tier",
        refresh_token: "rt_cli_device_tier",
        access_level: "device",
        expires_in: 3600,
        user: { id: "usr-handoff", email: "handoff@example.test", display_name: "Handoff User" },
      });
    }
    if (url === `${SERVER}/auth/mobile-login/exchange`) {
      assert.equal(body.user_id, "usr-handoff");
      assert.ok(body.login_token === TOKEN_OK || body.login_token === TOKEN_UPGRADE);
      assert.equal(body.request_secret, "aamr_claimant_secret_0987654321");
      return jsonResp({
        access_token: body.login_token === TOKEN_UPGRADE ? "at_handoff_upgraded_full" : "at_handoff_full",
        refresh_token: body.login_token === TOKEN_UPGRADE ? "rt_handoff_upgraded_full" : "rt_handoff_full",
        access_level: "full",
        expires_in: 3600,
        user: { id: "usr-handoff", email: "handoff@example.test", display_name: "Handoff User" },
      });
    }
    return jsonResp({ detail: `unexpected ${url}` }, 404);
  };

  const host = new ConnectorHost({
    dataDir,
    deviceName: "Studio Mac",
    defaultServerUrl: SERVER,
    fetchImpl,
    enablePresence: false,
  });
  await host.start();
  t.after(async () => {
    await host.stop().catch(() => undefined);
  });

  // Case 1: Web rejects sign-in -> loginPoll returns denied and clears pending state.
  handoffPhase = "rejected";
  const startedRej = await host.loginHandoffStart({
    serverUrl: SERVER,
    userId: "usr-handoff",
    loginToken: TOKEN_REJECT,
  });
  assert.equal(startedRej.status, "pending_web_confirm");
  assert.equal(capturedRequests[0]?.client_platform, "desktop");
  assert.equal(capturedRequests[0]?.device_name, "Studio Mac");
  const denied = await host.loginPoll();
  assert.equal(denied.status, "denied");
  assert.equal(host.getStatus().logged_in, false);

  // Case 2: Pending -> Web approves -> loginPoll exchanges credentials and sets needs_enrollment_choice.
  handoffPhase = "pending_web_confirm";
  await host.loginHandoffStart({
    serverUrl: SERVER,
    userId: "usr-handoff",
    loginToken: TOKEN_OK,
  });
  const pending = await host.loginPoll();
  assert.equal(pending.status, "pending");
  assert.equal(host.getStatus().logged_in, false);

  handoffPhase = "approved";
  const approved = await host.loginPoll();
  assert.equal(approved.status, "approved");
  assert.equal(approved.auth?.logged_in, true);
  assert.equal(approved.auth?.access_level, "full");
  assert.equal(approved.auth?.user?.id, "usr-handoff");
  assert.equal(approved.auth?.user?.email, "handoff@example.test");
  assert.equal(approved.auth?.needs_enrollment_choice, true);
  assert.equal(host.getStatus().logged_in, true);
  assert.equal(host.getStatus().needs_enrollment_choice, true);
  assert.equal((await host.getAccessToken({})).access_level, "full");

  // Case 3: Existing device-tier CLI session for the same user is upgraded in place to full access by handoff login.
  await host.loginStart({ serverUrl: SERVER, accessLevel: "device" });
  const cliApproved = await host.loginPoll();
  assert.equal(cliApproved.status, "approved");
  assert.equal(host.getAuthStatus().access_level, "device");

  handoffPhase = "approved";
  await host.loginHandoffStart({
    serverUrl: SERVER,
    userId: "usr-handoff",
    loginToken: TOKEN_UPGRADE,
  });
  const upgraded = await host.loginPoll();
  assert.equal(upgraded.status, "approved");
  assert.equal(upgraded.auth?.access_level, "full");
  assert.equal(host.getAuthStatus().access_level, "full");
  const fullTok = await host.getAccessToken({});
  assert.equal(fullTok.access_level, "full");
  assert.equal(fullTok.access_token, "at_handoff_upgraded_full");
});
