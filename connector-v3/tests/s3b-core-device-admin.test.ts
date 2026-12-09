import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { LocalRouter, Mesh, MeshCallError, contractWarnings, generateE2EKey, renderContract } from "meshcall";

import type { CallerIdentity } from "../src/common/caller.js";
import { computeSasCode, computeSasCommit } from "../src/common/crockford.js";
import { SasPairingManager } from "../src/security/sas-pairing.js";
import {
  DeviceAdminService,
  type CloseTunnelSessionsInput,
  type DeviceAdminController,
  type DeviceAdminProfile,
} from "../src/services/device-admin-service.js";
import { StateDb } from "../src/storage/state-db.js";

const INSTANCE = "dev-s3b-admin";

function enableStrictMode(t: test.TestContext): void {
  const prev = process.env.MESHCALL_STRICT;
  process.env.MESHCALL_STRICT = "1";
  t.after(() => {
    if (prev === undefined) delete process.env.MESHCALL_STRICT;
    else process.env.MESHCALL_STRICT = prev;
  });
}

function makeStateDb(t: test.TestContext): StateDb {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aa-s3b-devadmin-"));
  const db = new StateDb(dir);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return db;
}

interface FakeController extends DeviceAdminController {
  calls: string[];
  profile: DeviceAdminProfile | null;
  renamed: string[];
  colors: Array<string | null>;
  closed: CloseTunnelSessionsInput[];
}

function makeController(profile: DeviceAdminProfile | null): FakeController {
  const ctl: FakeController = {
    calls: [],
    profile,
    renamed: [],
    colors: [],
    closed: [],
    getActiveProfile() {
      ctl.calls.push("getActiveProfile");
      return ctl.profile;
    },
    renameDevice(name) {
      ctl.calls.push("renameDevice");
      ctl.renamed.push(name);
      if (ctl.profile) ctl.profile = { ...ctl.profile, deviceName: name };
    },
    setDeviceColor(color) {
      ctl.calls.push("setDeviceColor");
      ctl.colors.push(color);
    },
    closeTunnelSessions(input) {
      ctl.calls.push("closeTunnelSessions");
      ctl.closed.push(input);
      return input.clientPubKey || input.tunnelId ? 1 : 7;
    },
    checkUpdate() {
      ctl.calls.push("checkUpdate");
      return {
        current_version: "3.0.0-alpha.1",
        latest_version: "3.0.1",
        update_available: true,
        checked_at: "2026-12-01T00:00:00.000Z",
        release_url: null,
      };
    },
  };
  return ctl;
}

const CONTROL_PLANE: CallerIdentity = { surface: "remote", kind: "control_plane", clientId: "principal:control_plane" };

test("DeviceAdmin: strict contract, ping without waking agents, rename, update check and tunnel teardown", { timeout: 30_000 }, async (t) => {
  enableStrictMode(t);
  const stateDb = makeStateDb(t);
  const deviceKeys = await generateE2EKey();
  const controller = makeController({
    profileId: "prof-1",
    deviceId: "dev-uuid-1",
    deviceName: "Work Mac",
    mode: "encrypted",
    devicePublicKey: deviceKeys.publicKey,
  });
  const pairing = new SasPairingManager({ stateDb, enableExpiryTimers: false });
  t.after(() => pairing.dispose());

  let caller: CallerIdentity = CONTROL_PLANE;
  const svc = new DeviceAdminService({
    pairing,
    controller,
    connectorVersion: "3.0.0-alpha.1",
    resolveCaller: () => caller,
  });
  assert.equal(contractWarnings(DeviceAdminService).length, 0);
  const contractJson = renderContract([svc]);
  for (const name of [
    "aa.v3.DeviceAdmin",
    "ping",
    "close_tunnel_sessions",
    "check_update",
    "rename",
    "pairing_start",
    "pairing_reveal",
    "pairing_status",
  ]) {
    assert.ok(contractJson.includes(`"${name}"`), `contract mentions ${name}`);
  }
  assert.ok(!contractJson.includes("sas_code"), "no method may expose the SAS code");

  await using router = await LocalRouter.start({ port: 0 });
  const serverMesh = new Mesh(router).mount(svc, { instanceId: INSTANCE, accessLog: false, strict: true });
  await using _serving = await serverMesh.startServing({ instanceId: INSTANCE, accessLog: false, strict: true });
  await using client = await Mesh.connect(router);
  const call = <Req, Res>(method: string, request: Req) =>
    client.unary<Req, Res>("aa.v3.DeviceAdmin", method, request, { instance: INSTANCE });

  // targeted: a call without `instance` is refused.
  await assert.rejects(() => client.unary("aa.v3.DeviceAdmin", "ping", {}));

  controller.calls.length = 0;
  const ping = await call<object, { ok: boolean; device_id: string | null; mode: string | null; connector_version: string; uptime_seconds: number; server_time: string; device_name: string | null }>("ping", {});
  assert.equal(ping.ok, true);
  assert.equal(ping.device_id, "dev-uuid-1");
  assert.equal(ping.device_name, "Work Mac");
  assert.equal(ping.mode, "encrypted");
  assert.equal(ping.connector_version, "3.0.0-alpha.1");
  assert.ok(ping.uptime_seconds >= 0);
  assert.ok(!Number.isNaN(Date.parse(ping.server_time)));
  assert.deepEqual(controller.calls, ["getActiveProfile"], "ping only reads the cheap in-memory profile (never wakes agents)");

  const closedOne = await call<object, { closed: number }>("close_tunnel_sessions", {
    client_pub_key: "pk-1",
    reason: "revoked",
  });
  assert.equal(closedOne.closed, 1);
  assert.deepEqual(controller.closed.at(-1), { clientPubKey: "pk-1", reason: "revoked" });
  const closedTunnel = await call<object, { closed: number }>("close_tunnel_sessions", { tunnel_id: "mtun-1" });
  assert.equal(closedTunnel.closed, 1);
  assert.deepEqual(controller.closed.at(-1), { tunnelId: "mtun-1" });
  const closedAll = await call<object, { closed: number }>("close_tunnel_sessions", {});
  assert.equal(closedAll.closed, 7);
  assert.deepEqual(controller.closed.at(-1), {});

  const update = await call<object, { update_available: boolean; latest_version: string | null }>("check_update", {});
  assert.equal(update.update_available, true);
  assert.equal(update.latest_version, "3.0.1");

  const renamed = await call<object, { device_name: string }>("rename", { device_name: "  Studio Mac  " });
  assert.equal(renamed.device_name, "Studio Mac");
  assert.deepEqual(controller.renamed, ["Studio Mac"]);
  await assert.rejects(
    () => call("rename", { device_name: "   " }),
    (err: unknown) => err instanceof MeshCallError && err.code === "invalid_argument",
  );
  await assert.rejects(
    () => call("rename", { device_name: "x".repeat(129) }),
    (err: unknown) => err instanceof MeshCallError && err.code === "invalid_argument",
  );
  assert.equal(controller.renamed.length, 1);

  const colored = await call<object, { device_color: string | null }>("set_color", { device_color: "violet" });
  assert.equal(colored.device_color, "violet");
  const clearedColor = await call<object, { device_color: string | null }>("set_color", { device_color: null });
  assert.equal(clearedColor.device_color, null);
  assert.deepEqual(controller.colors, ["violet", null]);

  // Not enrolled: rename / pairing refuse, ping still answers.
  controller.profile = null;
  await assert.rejects(
    () => call("rename", { device_name: "X" }),
    (err: unknown) => (err as MeshCallError).details?.["reason"] === "device_not_enrolled",
  );
  await assert.rejects(
    () => call("pairing_status", { pairing_id: "p" }),
    (err: unknown) => (err as MeshCallError).details?.["reason"] === "device_not_enrolled",
  );
  const bare = await call<object, { device_id: string | null; mode: string | null }>("ping", {});
  assert.equal(bare.device_id, null);
  assert.equal(bare.mode, null);
});

test("DeviceAdmin: only the control plane may call it (local host, tunnel clients and MCP are refused)", { timeout: 30_000 }, async (t) => {
  const stateDb = makeStateDb(t);
  const controller = makeController({
    profileId: "prof-1",
    deviceId: "dev-uuid-1",
    deviceName: "Work Mac",
    mode: "normal",
    devicePublicKey: Buffer.alloc(32, 7).toString("base64url"),
  });
  const pairing = new SasPairingManager({ stateDb, enableExpiryTimers: false });
  t.after(() => pairing.dispose());
  let caller: CallerIdentity = CONTROL_PLANE;
  const svc = new DeviceAdminService({ pairing, controller, resolveCaller: () => caller });

  await using router = await LocalRouter.start({ port: 0 });
  const serverMesh = new Mesh(router).mount(svc, { instanceId: INSTANCE, accessLog: false });
  await using _serving = await serverMesh.startServing({ instanceId: INSTANCE, accessLog: false });
  await using client = await Mesh.connect(router);
  const ping = () => client.unary("aa.v3.DeviceAdmin", "ping", {}, { instance: INSTANCE });

  await ping();
  controller.calls.length = 0;
  const denied: Array<[CallerIdentity, string]> = [
    [{ surface: "local", kind: "local_admin", clientId: "local:m" }, "control_plane_only"],
    [{ surface: "local", kind: "local_client", clientId: "local:m" }, "control_plane_only"],
    [{ surface: "remote", kind: "remote_e2e_client", clientId: "e2e:k", e2ePeerKey: "k" }, "control_plane_only"],
    [{ surface: "remote", kind: "remote_plain_client", clientId: "principal:x" }, "control_plane_only"],
    [{ surface: "remote", kind: "mcp", clientId: "principal:mcp:x" }, "mcp_forbidden"],
  ];
  for (const [who, reason] of denied) {
    caller = who;
    await assert.rejects(
      () => ping(),
      (err: unknown) =>
        err instanceof MeshCallError &&
        err.code === "permission_denied" &&
        (err.details as { reason?: string } | null)?.reason === reason,
      `${who.kind} must be refused`,
    );
  }
  assert.deepEqual(controller.calls, [], "refused callers never reach the controller");

  // Normal-mode devices accept tunnels directly, so SAS pairing is refused as not required.
  caller = CONTROL_PLANE;
  await assert.rejects(
    () =>
      client.unary(
        "aa.v3.DeviceAdmin",
        "pairing_start",
        {
          pairing_id: "p-normal",
          c_pub: Buffer.alloc(32, 1).toString("base64url"),
          client_label: "Browser",
          commit: Buffer.alloc(32, 2).toString("base64url"),
        },
        { instance: INSTANCE },
      ),
    (err: unknown) => (err as MeshCallError).details?.["reason"] === "pairing_not_required",
  );
});

test("DeviceAdmin: full SAS pairing relay never leaks the SAS code and only local approval writes the allow-list", { timeout: 30_000 }, async (t) => {
  enableStrictMode(t);
  const stateDb = makeStateDb(t);
  const deviceKeys = await generateE2EKey();
  const clientKeys = await generateE2EKey();
  const profile: DeviceAdminProfile = {
    profileId: "prof-sas",
    deviceId: "dev-uuid-sas",
    deviceName: "Work Mac",
    mode: "encrypted",
    devicePublicKey: deviceKeys.publicKey,
  };
  // The allow-list rows reference a real profile row.
  stateDb.upsertProfileBinding(profile.profileId, "https://aa.example.com", "user-1", {
    enrollOnline: true,
    mode: "encrypted",
    deviceId: profile.deviceId,
    e2ePublicKey: deviceKeys.publicKey,
    e2ePrivateKey: deviceKeys.privateKey,
    allowMcp: false,
    deviceName: profile.deviceName,
  });
  stateDb.setActiveProfileId(profile.profileId);
  const controller = makeController(profile);
  const pairing = new SasPairingManager({ stateDb, enableExpiryTimers: false });
  t.after(() => pairing.dispose());
  const svc = new DeviceAdminService({ pairing, controller, resolveCaller: () => CONTROL_PLANE });

  await using router = await LocalRouter.start({ port: 0 });
  const serverMesh = new Mesh(router).mount(svc, { instanceId: INSTANCE, accessLog: false, strict: true });
  await using _serving = await serverMesh.startServing({ instanceId: INSTANCE, accessLog: false, strict: true });
  await using client = await Mesh.connect(router);
  const call = <Res>(method: string, request: object) =>
    client.unary<object, Res>("aa.v3.DeviceAdmin", method, request, { instance: INSTANCE });

  const commitFor = (pairingId: string, nonceC: Uint8Array) =>
    Buffer.from(
      computeSasCommit({
        deviceId: profile.deviceId,
        pairingId,
        clientPub: new Uint8Array(Buffer.from(clientKeys.publicKey, "base64url")),
        nonceC,
      }),
    ).toString("base64url");

  // ── happy path (4-stage SAS pairing) ────────────────────────────────────────
  const pairingId = "pair-relay-1";
  const nonceC = new Uint8Array(randomBytes(32));
  const started = await call<{ device_id: string; status: string; expires_at: string }>("pairing_start", {
    pairing_id: pairingId,
    c_pub: clientKeys.publicKey,
    client_label: "iPhone 16 Pro",
    platform: "ios",
    commit: commitFor(pairingId, nonceC),
  });
  assert.equal(started.device_id, profile.deviceId);
  assert.equal(started.status, "awaiting_allow");
  assert.ok(!("sas_code" in started));
  assert.ok(!("d_pub" in started));
  assert.ok(!("nonce_d" in started));

  const awaitingAllow = await call<Record<string, unknown>>("pairing_status", { pairing_id: pairingId });
  assert.equal(awaitingAllow["status"], "awaiting_allow");
  assert.equal(awaitingAllow["d_pub"], null);
  assert.equal(awaitingAllow["nonce_d"], null);
  assert.equal("sas_code" in awaitingAllow, false);

  // Reveal before host Allow is rejected
  await assert.rejects(
    () => call("pairing_reveal", { pairing_id: pairingId, nonce_c: Buffer.from(nonceC).toString("base64url") }),
    (err: unknown) => err instanceof MeshCallError && err.code === "failed_precondition",
  );

  // Concurrent pairing_start is rejected over the wire during awaiting_allow
  const assertBlockedStart = async (blockedId: string) => {
    await assert.rejects(
      () =>
        call("pairing_start", {
          pairing_id: blockedId,
          c_pub: clientKeys.publicKey,
          client_label: "Competing Browser",
          platform: "web",
          commit: commitFor(blockedId, nonceC),
        }),
      (err: unknown) =>
        err instanceof MeshCallError &&
        err.code === "resource_exhausted" &&
        err.reason === "pairing_in_progress",
    );
  };
  await assertBlockedStart("pair-relay-dup-allow");

  // Host clicks Allow -> key exchange unlocked (pending_reveal)
  pairing.resolvePairing({ profileId: profile.profileId, pairingId, decision: "allow" });
  await assertBlockedStart("pair-relay-dup-reveal");
  const pending = await call<{ status: string; d_pub: string | null; nonce_d: string | null }>("pairing_status", {
    pairing_id: pairingId,
  });
  assert.equal(pending.status, "pending_reveal");
  assert.equal(pending.d_pub, deviceKeys.publicKey);
  assert.ok(pending.nonce_d);
  assert.equal(Buffer.from(pending.nonce_d, "base64url").byteLength, 32);
  assert.equal("sas_code" in pending, false);

  const revealed = await call<Record<string, unknown>>("pairing_reveal", {
    pairing_id: pairingId,
    nonce_c: Buffer.from(nonceC).toString("base64url"),
  });
  assert.equal(revealed["status"], "awaiting_approval");
  await assertBlockedStart("pair-relay-dup-approval");
  assert.equal("sas_code" in revealed, false, "reveal response must not contain the SAS code");
  assert.doesNotMatch(JSON.stringify(revealed), /\b[0-9A-Z]{4}-[0-9A-Z]{4}\b/, "no XXXX-XXXX code anywhere in the reveal response");

  const view = pairing.listPairings(profile.profileId)[0]!;
  const expectedSas = computeSasCode({
    deviceId: profile.deviceId,
    pairingId,
    clientPub: new Uint8Array(Buffer.from(clientKeys.publicKey, "base64url")),
    devicePub: new Uint8Array(Buffer.from(deviceKeys.publicKey, "base64url")),
    nonceC,
    nonceD: new Uint8Array(Buffer.from(pending.nonce_d, "base64url")),
  });
  assert.equal(view.sas_code, expectedSas, "device-side view (LocalAdmin) holds the code the client computes");

  // Not trusted yet: nothing written before the local user approves.
  assert.equal(stateDb.getPairedClient(profile.profileId, clientKeys.publicKey), null);
  const awaiting = await call<Record<string, unknown>>("pairing_status", { pairing_id: pairingId });
  assert.equal(awaiting["status"], "awaiting_approval");

  pairing.resolvePairing({ profileId: profile.profileId, pairingId, decision: "approve", expectedSasCode: expectedSas });
  const approved = await call<Record<string, unknown>>("pairing_status", { pairing_id: pairingId });
  assert.equal(approved["status"], "approved");
  assert.equal("sas_code" in approved, false);
  assert.equal(stateDb.getPairedClient(profile.profileId, clientKeys.publicKey)?.clientLabel, "iPhone 16 Pro");

  // Single use: a second reveal is refused.
  await assert.rejects(() =>
    call("pairing_reveal", { pairing_id: pairingId, nonce_c: Buffer.from(nonceC).toString("base64url") }),
  );

  // ── commit mismatch invalidates the pairing ────────────────────────────────
  const badId = "pair-relay-bad";
  const realNonce = new Uint8Array(randomBytes(32));
  await call("pairing_start", {
    pairing_id: badId,
    c_pub: clientKeys.publicKey,
    client_label: "Attacker",
    commit: commitFor(badId, realNonce),
  });
  pairing.resolvePairing({ profileId: profile.profileId, pairingId: badId, decision: "allow" });
  await assert.rejects(
    () => call("pairing_reveal", { pairing_id: badId, nonce_c: Buffer.from(randomBytes(32)).toString("base64url") }),
    (err: unknown) => err instanceof MeshCallError,
  );
  const invalidated = await call<Record<string, unknown>>("pairing_status", { pairing_id: badId });
  assert.equal(invalidated["status"], "invalidated");

  // Unknown pairing id → not_found.
  await assert.rejects(
    () => call("pairing_status", { pairing_id: "nope" }),
    (err: unknown) => err instanceof MeshCallError && err.code === "not_found",
  );
  // Malformed keys are rejected by the manager as invalid_argument.
  await assert.rejects(
    () =>
      call("pairing_start", {
        pairing_id: "pair-bad-key",
        c_pub: "short",
        client_label: "X",
        commit: Buffer.alloc(32).toString("base64url"),
      }),
    (err: unknown) => err instanceof MeshCallError && err.code === "invalid_argument",
  );
});
