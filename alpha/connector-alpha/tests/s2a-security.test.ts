import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  InvalidArgumentError,
  Mesh,
  MeshCallError,
  PermissionDeniedError,
  ResourceExhaustedError,
  UnauthenticatedError,
  WebSocketRouter,
  generateE2EKey,
  generateE2EPsk,
  query,
  service,
  stream,
  z,
  type E2EPeer,
  type RpcContext,
  type RpcLogger,
  type Tunnel,
} from "meshcall";

import { getCurrentCaller } from "../src/common/caller.js";
import {
  computeSasCode,
  computeSasCommit,
  formatSasCode,
  normalizeSasCode,
} from "../src/common/crockford.js";
import {
  AAP_MESHCALL_AGENTS_SERVICE,
  AAP_MESHCALL_SESSIONS_SERVICE,
} from "../src/contracts/timeline-types.js";
import {
  DeviceGate,
  SasPairingManager,
  type RevokedPeerEvent,
  type SasPairingEvent,
} from "../src/security/index.js";
import { StateDb } from "../src/storage/state-db.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");

function makeTempDir(t: test.TestContext, prefix = "aa-v3-s2a-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeStateDbWithProfile(
  t: test.TestContext,
  opts?: {
    profileId?: string;
    deviceId?: string;
    mode?: "encrypted" | "normal";
    allowMcp?: boolean;
    e2ePublicKey?: string;
    e2ePrivateKey?: string;
  },
): { stateDb: StateDb; profileId: string; deviceId: string } {
  const dir = makeTempDir(t);
  const stateDb = new StateDb(dir);
  t.after(() => stateDb.close());

  const profileId = opts?.profileId ?? "prof-test-1";
  const deviceId = opts?.deviceId ?? "dev-test-1";
  stateDb.upsertProfileBinding(profileId, "https://aa.example.com", "user-1", {
    enrollOnline: true,
    mode: opts?.mode ?? "encrypted",
    deviceId,
    e2ePublicKey: opts?.e2ePublicKey ?? Buffer.alloc(32, 0x22).toString("base64url"),
    e2ePrivateKey: opts?.e2ePrivateKey ?? Buffer.alloc(32, 0x11).toString("base64url"),
    allowMcp: opts?.allowMcp ?? false,
    deviceName: "Test Mac",
  });
  stateDb.setActiveProfileId(profileId);
  return { stateDb, profileId, deviceId };
}

function makeFakeLogger(): RpcLogger {
  const logger: RpcLogger = {
    debug: () => undefined,
    info: () => undefined,
    warning: () => undefined,
    error: () => undefined,
    log: () => undefined,
    bind: () => logger,
  };
  return logger;
}

function makeMockCtx(overrides: {
  service: string;
  method: string;
  tunnel?: Tunnel | null;
  e2e?: E2EPeer | null;
  tokenPrincipal?: string | null;
  metadata?: Record<string, string>;
}): RpcContext {
  const controller = new AbortController();
  const trailers: Record<string, string> = {};
  return {
    signal: controller.signal,
    deadlineMs: null,
    remainingMs: () => null,
    callId: "call-1",
    service: overrides.service,
    method: overrides.method,
    metadata: Object.freeze({ ...(overrides.metadata ?? {}) }),
    idempotencyKey: null,
    instanceId: "dev-test-1",
    tunnel: overrides.tunnel ?? null,
    e2e: overrides.e2e ?? null,
    tokenPrincipal: overrides.tokenPrincipal ?? null,
    setTrailer: (k, v) => {
      trailers[k] = v;
    },
    get trailers() {
      return { ...trailers };
    },
    logger: makeFakeLogger(),
  };
}

function makeCommitBase64Url(
  deviceId: string,
  pairingId: string,
  clientPubBase64Url: string,
  nonceC: Uint8Array,
): string {
  const commit = computeSasCommit({
    deviceId,
    pairingId,
    clientPub: new Uint8Array(Buffer.from(clientPubBase64Url, "base64url")),
    nonceC,
  });
  return Buffer.from(commit).toString("base64url");
}

// ---------------------------------------------------------------------------
// 1. SasPairingManager — full Commit-Reveal happy path
// ---------------------------------------------------------------------------

test("SasPairingManager completes full Commit-Reveal + SAS approval flow and writes allowlist", async (t) => {
  const deviceKeys = await generateE2EKey();
  const clientKeys = await generateE2EKey();
  const { stateDb, profileId, deviceId } = makeStateDbWithProfile(t, {
    e2ePublicKey: deviceKeys.publicKey,
    e2ePrivateKey: deviceKeys.privateKey,
  });

  let fakeNow = Date.parse("2026-12-01T10:00:00.000Z");
  const manager = new SasPairingManager({
    stateDb,
    now: () => fakeNow,
    enableExpiryTimers: false,
  });
  t.after(() => manager.dispose());

  const events: SasPairingEvent[] = [];
  const unsub = manager.watchPairings((ev) => events.push(ev));
  t.after(unsub);

  const pairingId = "pair-happy-001";
  const nonceC = new Uint8Array(randomBytes(32));
  const commitBase64Url = makeCommitBase64Url(deviceId, pairingId, clientKeys.publicKey, nonceC);

  // Step 1: pairingStart enters awaiting_allow and withholds d_pub & nonce_d until host allows
  const started = manager.pairingStart({
    profileId,
    deviceId,
    devicePubKeyBase64Url: deviceKeys.publicKey,
    pairingId,
    clientPubKeyBase64Url: clientKeys.publicKey,
    clientLabel: "iPhone 16 Pro",
    platform: "ios",
    commitBase64Url,
  });
  assert.equal(started.device_id, deviceId);
  assert.equal(started.status, "awaiting_allow");
  assert.equal(started.expires_at, new Date(fakeNow + 120_000).toISOString());

  // Advisory status before allow exposes neither d_pub/nonce_d nor sas_code
  const statusAwaitingAllow = manager.pairingStatus({ profileId, pairingId });
  assert.deepEqual(statusAwaitingAllow, {
    pairing_id: pairingId,
    device_id: deviceId,
    status: "awaiting_allow",
    expires_at: started.expires_at,
    d_pub: null,
    nonce_d: null,
  });
  assert.equal("sas_code" in statusAwaitingAllow, false);

  // Cannot reveal or approve before host clicks Allow
  assert.throws(
    () =>
      manager.pairingReveal({
        profileId,
        pairingId,
        nonceCBase64Url: Buffer.from(nonceC).toString("base64url"),
      }),
    (err: unknown) =>
      err instanceof MeshCallError &&
      err.code === "failed_precondition" &&
      err.reason === "pairing_not_allowed",
  );
  assert.throws(
    () => manager.resolvePairing({ profileId, pairingId, decision: "approve" }),
    (err: unknown) =>
      err instanceof MeshCallError &&
      err.code === "failed_precondition" &&
      err.reason === "pairing_not_awaiting_approval",
  );
  assert.equal(stateDb.getPairedClient(profileId, clientKeys.publicKey), null);

  // Step 2: Host clicks Allow -> unlocks d_pub + nonce_d (pending_reveal), still NOT in allowlist
  fakeNow += 2_000;
  const allowed = manager.resolvePairing({ profileId, pairingId, decision: "allow" });
  assert.equal(allowed.status, "pending_reveal");
  assert.equal(allowed.paired_client, null);
  assert.equal(stateDb.getPairedClient(profileId, clientKeys.publicKey), null);

  const statusPending = manager.pairingStatus({ profileId, pairingId });
  assert.equal(statusPending.status, "pending_reveal");
  assert.equal(statusPending.d_pub, deviceKeys.publicKey);
  assert.ok(statusPending.nonce_d);
  assert.equal(Buffer.from(statusPending.nonce_d, "base64url").byteLength, 32);
  assert.equal("sas_code" in statusPending, false);

  // Step 3: pairingReveal
  fakeNow += 3_000;
  const revealed = manager.pairingReveal({
    profileId,
    pairingId,
    nonceCBase64Url: Buffer.from(nonceC).toString("base64url"),
  });
  assert.equal(revealed.pairing_id, pairingId);
  assert.equal(revealed.status, "awaiting_approval");

  // Client computes the exact same SAS code independently
  const clientExpectedSas = computeSasCode({
    deviceId,
    pairingId,
    clientPub: new Uint8Array(Buffer.from(clientKeys.publicKey, "base64url")),
    devicePub: new Uint8Array(Buffer.from(statusPending.d_pub, "base64url")),
    nonceC,
    nonceD: new Uint8Array(Buffer.from(statusPending.nonce_d, "base64url")),
  });

  const revealEvent = events.find(
    (ev) => ev.type === "pairing_updated" && ev.status === "awaiting_approval",
  );
  assert.ok(revealEvent && revealEvent.type === "pairing_updated");
  assert.equal(revealEvent.sas_code, clientExpectedSas);
  assert.equal(revealEvent.client_label, "iPhone 16 Pro");
  assert.equal(revealEvent.platform, "ios");
  assert.equal(revealEvent.expires_at, allowed.expires_at);

  // Single-use reveal: second reveal must be rejected
  assert.throws(
    () =>
      manager.pairingReveal({
        profileId,
        pairingId,
        nonceCBase64Url: Buffer.from(nonceC).toString("base64url"),
      }),
    (err: unknown) =>
      err instanceof MeshCallError &&
      err.code === "failed_precondition" &&
      err.reason === "pairing_already_revealed",
  );

  // Active list shows awaiting_approval pairing with SAS code
  const listed = manager.listPairings(profileId);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.sas_code, clientExpectedSas);
  assert.equal(listed[0]?.status, "awaiting_approval");

  // Wrong expectedSasCode rejected without touching allowlist
  assert.throws(
    () =>
      manager.resolvePairing({
        profileId,
        pairingId,
        decision: "approve",
        expectedSasCode: clientExpectedSas === "0000-0000" ? "1111-1111" : "0000-0000",
      }),
    (err: unknown) => err instanceof InvalidArgumentError && err.reason === "sas_code_mismatch",
  );
  assert.equal(stateDb.getPairedClient(profileId, clientKeys.publicKey), null);

  // Step 5: local approve (also verifying Crockford alias normalization works)
  const aliasedSas = clientExpectedSas.replace("-", " ").toLowerCase().replaceAll("0", "o").replaceAll("1", "i");
  const resolved = manager.resolvePairing({
    profileId,
    pairingId,
    decision: "approve",
    expectedSasCode: aliasedSas,
  });
  assert.equal(resolved.status, "approved");
  assert.equal(resolved.paired_client?.clientPubKey, clientKeys.publicKey);
  assert.equal(resolved.paired_client?.clientLabel, "iPhone 16 Pro");
  assert.equal(resolved.paired_client?.platform, "ios");

  // Persisted in StateDb paired_clients
  const stored = stateDb.getPairedClient(profileId, clientKeys.publicKey);
  assert.ok(stored);
  assert.equal(stored.clientLabel, "iPhone 16 Pro");

  // Advisory status now shows approved
  assert.equal(manager.pairingStatus({ profileId, pairingId }).status, "approved");

  // Active list is now empty; includeTerminal shows finalized pairing
  assert.equal(manager.listPairings(profileId).length, 0);
  assert.equal(manager.listPairings(profileId, { includeTerminal: true }).length, 1);

  // Reusing pairingId after completion is still forbidden
  assert.throws(
    () =>
      manager.pairingStart({
        profileId,
        deviceId,
        devicePubKeyBase64Url: deviceKeys.publicKey,
        pairingId,
        clientPubKeyBase64Url: clientKeys.publicKey,
        clientLabel: "Replay",
        commitBase64Url,
      }),
    (err: unknown) => err instanceof InvalidArgumentError && err.reason === "pairing_id_reused",
  );
});

// ---------------------------------------------------------------------------
// 2. SasPairingManager — commit mismatch invalidation & input validation
// ---------------------------------------------------------------------------

test("SasPairingManager immediately invalidates pairing on commit mismatch and validates 32-byte inputs", async (t) => {
  const deviceKeys = await generateE2EKey();
  const clientKeys = await generateE2EKey();
  const { stateDb, profileId, deviceId } = makeStateDbWithProfile(t);

  const manager = new SasPairingManager({ stateDb, enableExpiryTimers: false });
  t.after(() => manager.dispose());

  // Invalid 32-byte lengths rejected
  assert.throws(
    () =>
      manager.pairingStart({
        profileId,
        deviceId,
        devicePubKeyBase64Url: Buffer.alloc(16).toString("base64url"),
        pairingId: "bad-len-1",
        clientPubKeyBase64Url: clientKeys.publicKey,
        clientLabel: "Bad",
        commitBase64Url: Buffer.alloc(32).toString("base64url"),
      }),
    InvalidArgumentError,
  );
  assert.throws(
    () =>
      manager.pairingStart({
        profileId,
        deviceId,
        devicePubKeyBase64Url: deviceKeys.publicKey,
        pairingId: "bad-len-2",
        clientPubKeyBase64Url: "not!valid!base64",
        clientLabel: "Bad",
        commitBase64Url: Buffer.alloc(32).toString("base64url"),
      }),
    InvalidArgumentError,
  );
  assert.throws(
    () =>
      manager.pairingStart({
        profileId,
        deviceId,
        devicePubKeyBase64Url: deviceKeys.publicKey,
        pairingId: "bad-len-3",
        clientPubKeyBase64Url: clientKeys.publicKey,
        clientLabel: "Bad",
        commitBase64Url: Buffer.alloc(31).toString("base64url"),
      }),
    InvalidArgumentError,
  );

  const events: SasPairingEvent[] = [];
  manager.watchPairings((ev) => events.push(ev));

  const pairingId = "pair-mismatch-001";
  const realNonceC = new Uint8Array(32).fill(0xaa);
  const wrongNonceC = new Uint8Array(32).fill(0xbb);
  const commitBase64Url = makeCommitBase64Url(deviceId, pairingId, clientKeys.publicKey, realNonceC);

  manager.pairingStart({
    profileId,
    deviceId,
    devicePubKeyBase64Url: deviceKeys.publicKey,
    pairingId,
    clientPubKeyBase64Url: clientKeys.publicKey,
    clientLabel: "Tampered Client",
    commitBase64Url,
  });
  manager.resolvePairing({ profileId, pairingId, decision: "allow" });

  assert.throws(
    () =>
      manager.pairingReveal({
        profileId,
        pairingId,
        nonceCBase64Url: Buffer.from(wrongNonceC).toString("base64url"),
      }),
    (err: unknown) =>
      err instanceof MeshCallError &&
      err.code === "unauthenticated" &&
      err.retryable === false &&
      err.reason === "sas_commit_mismatch",
  );

  // Immediately invalidated and cannot be retried with realNonceC
  assert.equal(manager.pairingStatus({ profileId, pairingId }).status, "invalidated");
  assert.ok(
    events.some(
      (ev) => ev.type === "pairing_updated" && ev.pairing_id === pairingId && ev.status === "invalidated",
    ),
  );
  assert.equal(manager.getLockoutState(profileId).recent_failures, 1);

  assert.throws(
    () =>
      manager.pairingReveal({
        profileId,
        pairingId,
        nonceCBase64Url: Buffer.from(realNonceC).toString("base64url"),
      }),
    (err: unknown) => err instanceof MeshCallError && err.code === "failed_precondition",
  );
  assert.equal(stateDb.getPairedClient(profileId, clientKeys.publicKey), null);
});

// ---------------------------------------------------------------------------
// 3. SasPairingManager — 120s TTL expiry (deterministic + real timer)
// ---------------------------------------------------------------------------

test("SasPairingManager enforces 120s TTL expiry on pending_reveal and awaiting_approval pairings", async (t) => {
  const deviceKeys = await generateE2EKey();
  const clientKeys = await generateE2EKey();
  const { stateDb, profileId, deviceId } = makeStateDbWithProfile(t);

  let fakeNow = Date.parse("2026-12-01T12:00:00.000Z");
  const manager = new SasPairingManager({
    stateDb,
    now: () => fakeNow,
    enableExpiryTimers: false,
  });
  t.after(() => manager.dispose());

  const events: SasPairingEvent[] = [];
  manager.watchPairings((ev) => events.push(ev));

  // Pairing 1: expires while awaiting_approval at 120s after allow
  const nonce1 = new Uint8Array(32).fill(0x11);
  manager.pairingStart({
    profileId,
    deviceId,
    devicePubKeyBase64Url: deviceKeys.publicKey,
    pairingId: "exp-1",
    clientPubKeyBase64Url: clientKeys.publicKey,
    clientLabel: "Web Browser",
    commitBase64Url: makeCommitBase64Url(deviceId, "exp-1", clientKeys.publicKey, nonce1),
  });
  manager.resolvePairing({ profileId, pairingId: "exp-1", decision: "allow" });
  fakeNow += 60_000;
  manager.pairingReveal({
    profileId,
    pairingId: "exp-1",
    nonceCBase64Url: Buffer.from(nonce1).toString("base64url"),
  });
  assert.equal(manager.pairingStatus({ profileId, pairingId: "exp-1" }).status, "awaiting_approval");

  // Advance to T + 120_000 (expired)
  fakeNow += 60_000;
  assert.equal(manager.pairingStatus({ profileId, pairingId: "exp-1" }).status, "expired");
  assert.throws(
    () => manager.resolvePairing({ profileId, pairingId: "exp-1", decision: "approve" }),
    (err: unknown) => err instanceof MeshCallError && err.reason === "pairing_expired",
  );
  assert.equal(stateDb.getPairedClient(profileId, clientKeys.publicKey), null);

  // Pairing 2: expires before reveal
  const nonce2 = new Uint8Array(32).fill(0x22);
  manager.pairingStart({
    profileId,
    deviceId,
    devicePubKeyBase64Url: deviceKeys.publicKey,
    pairingId: "exp-2",
    clientPubKeyBase64Url: clientKeys.publicKey,
    clientLabel: "Web Browser 2",
    commitBase64Url: makeCommitBase64Url(deviceId, "exp-2", clientKeys.publicKey, nonce2),
  });
  fakeNow += 120_001;
  assert.throws(
    () =>
      manager.pairingReveal({
        profileId,
        pairingId: "exp-2",
        nonceCBase64Url: Buffer.from(nonce2).toString("base64url"),
      }),
    (err: unknown) => err instanceof MeshCallError && err.reason === "pairing_expired",
  );
  assert.equal(manager.getLockoutState(profileId).recent_failures, 2);
  assert.equal(
    events.filter((ev) => ev.type === "pairing_updated" && ev.status === "expired").length,
    2,
  );

  // Real short timer test
  const timedManager = new SasPairingManager({ stateDb, ttlMs: 35 });
  t.after(() => timedManager.dispose());
  const expiredPromise = new Promise<SasPairingEvent>((resolve) => {
    timedManager.watchPairings((ev) => {
      if (ev.type === "pairing_updated" && ev.status === "expired") resolve(ev);
    });
  });
  timedManager.pairingStart({
    profileId,
    deviceId,
    devicePubKeyBase64Url: deviceKeys.publicKey,
    pairingId: "exp-real-timer",
    clientPubKeyBase64Url: clientKeys.publicKey,
    clientLabel: "Timer Client",
    commitBase64Url: makeCommitBase64Url(deviceId, "exp-real-timer", clientKeys.publicKey, nonce1),
  });
  // The manager's expiry timers are unref'd on purpose (a pending pairing must not keep the Connector alive), so
  // this test holds the event loop open itself; without it Node 22 exits while the promise is still pending.
  const keepAlive = setTimeout(() => undefined, 10_000);
  let expiredEvent: SasPairingEvent;
  try {
    expiredEvent = await expiredPromise;
  } finally {
    clearTimeout(keepAlive);
  }
  assert.equal(expiredEvent.type, "pairing_updated");
  assert.equal(expiredEvent.pairing_id, "exp-real-timer");
});

// ---------------------------------------------------------------------------
// 4. SasPairingManager — single active pairing per profile by default (configurable cap)
// ---------------------------------------------------------------------------

test("SasPairingManager rejects new pairings while one is active in any stage by default", async (t) => {
  const deviceKeys = await generateE2EKey();
  const clientKeys = await generateE2EKey();
  const { stateDb, profileId, deviceId } = makeStateDbWithProfile(t);

  const otherProfileId = "prof-test-2";
  stateDb.upsertProfileBinding(otherProfileId, "https://other.example.com", "user-2", {
    enrollOnline: true,
    mode: "encrypted",
    deviceId: "dev-other",
    e2ePublicKey: deviceKeys.publicKey,
    e2ePrivateKey: deviceKeys.privateKey,
    allowMcp: false,
    deviceName: "Other Mac",
  });

  let fakeNow = Date.parse("2026-12-01T13:00:00.000Z");
  const manager = new SasPairingManager({
    stateDb,
    now: () => fakeNow,
    enableExpiryTimers: false,
  });
  t.after(() => manager.dispose());

  const nonce = new Uint8Array(32).fill(0x55);
  const startFor = (
    mgr: SasPairingManager,
    pid: string,
    opts?: { targetProfileId?: string; targetDeviceId?: string },
  ) => {
    const pId = opts?.targetProfileId ?? profileId;
    const dId = opts?.targetDeviceId ?? deviceId;
    return mgr.pairingStart({
      profileId: pId,
      deviceId: dId,
      devicePubKeyBase64Url: deviceKeys.publicKey,
      pairingId: pid,
      clientPubKeyBase64Url: clientKeys.publicKey,
      clientLabel: `Client ${pid}`,
      commitBase64Url: makeCommitBase64Url(dId, pid, clientKeys.publicKey, nonce),
    });
  };
  const isPairingInProgress = (err: unknown) =>
    err instanceof ResourceExhaustedError &&
    err.retryable === true &&
    err.reason === "pairing_in_progress" &&
    err.details?.max_concurrent === 1;

  // Stage 1: awaiting_allow rejects any new pairing on the same profile without recording a failure
  startFor(manager, "active-1");
  assert.throws(() => startFor(manager, "dup-during-allow"), isPairingInProgress);
  assert.equal(manager.getLockoutState(profileId).recent_failures, 0);

  // Stage 2: pending_reveal still rejects new pairings
  manager.resolvePairing({ profileId, pairingId: "active-1", decision: "allow" });
  assert.equal(manager.pairingStatus({ profileId, pairingId: "active-1" }).status, "pending_reveal");
  assert.throws(() => startFor(manager, "dup-during-reveal"), isPairingInProgress);
  assert.equal(manager.getLockoutState(profileId).recent_failures, 0);

  // Stage 3: awaiting_approval still rejects new pairings
  manager.pairingReveal({
    profileId,
    pairingId: "active-1",
    nonceCBase64Url: Buffer.from(nonce).toString("base64url"),
  });
  assert.equal(
    manager.pairingStatus({ profileId, pairingId: "active-1" }).status,
    "awaiting_approval",
  );
  assert.throws(() => startFor(manager, "dup-during-approval"), isPairingInProgress);
  assert.equal(manager.getLockoutState(profileId).recent_failures, 0);

  // Different profile is unaffected
  const otherStarted = startFor(manager, "other-profile-1", {
    targetProfileId: otherProfileId,
    targetDeviceId: "dev-other",
  });
  assert.equal(otherStarted.device_id, "dev-other");

  // Completing the active pairing (approve) allows a new pairing immediately
  manager.resolvePairing({ profileId, pairingId: "active-1", decision: "approve" });
  const afterApprove = startFor(manager, "after-approve");
  assert.equal(afterApprove.status, "awaiting_allow");

  // Rejecting the active pairing allows a new pairing immediately
  manager.resolvePairing({ profileId, pairingId: "after-approve", decision: "reject" });
  const afterReject = startFor(manager, "after-reject");
  assert.equal(afterReject.status, "awaiting_allow");

  // Expiring the active pairing allows a new pairing immediately
  fakeNow += 120_000;
  const afterExpire = startFor(manager, "after-expire");
  assert.equal(afterExpire.status, "awaiting_allow");

  // Explicit multi-slot override still caps at configured maxConcurrentPerProfile
  const multiManager = new SasPairingManager({
    stateDb,
    maxConcurrentPerProfile: 3,
    enableExpiryTimers: false,
  });
  t.after(() => multiManager.dispose());
  for (let i = 1; i <= 3; i += 1) {
    startFor(multiManager, `multi-${i}`);
  }
  assert.throws(
    () => startFor(multiManager, "multi-4"),
    (err: unknown) =>
      err instanceof ResourceExhaustedError &&
      err.reason === "too_many_pending_pairings" &&
      err.details?.max_concurrent === 3,
  );
});

// ---------------------------------------------------------------------------
// 5. SasPairingManager — 5-failure rolling 10-min lockout + alert
// ---------------------------------------------------------------------------

test("SasPairingManager triggers 10-minute lockout + alert after 5 failures within 10 minutes", async (t) => {
  const deviceKeys = await generateE2EKey();
  const clientKeys = await generateE2EKey();
  const { stateDb, profileId, deviceId } = makeStateDbWithProfile(t);

  let fakeNow = Date.parse("2026-12-01T14:00:00.000Z");
  const manager = new SasPairingManager({
    stateDb,
    now: () => fakeNow,
    enableExpiryTimers: false,
  });
  t.after(() => manager.dispose());

  const lockouts: Array<Extract<SasPairingEvent, { type: "lockout" }>> = [];
  manager.watchPairings((ev) => {
    if (ev.type === "lockout") lockouts.push(ev);
  });

  const nonce = new Uint8Array(32).fill(0x77);
  const wrongNonce = new Uint8Array(32).fill(0x88);

  // Failure 1 & 2: commit mismatches
  for (let i = 1; i <= 2; i += 1) {
    const pid = `fail-mm-${i}`;
    manager.pairingStart({
      profileId,
      deviceId,
      devicePubKeyBase64Url: deviceKeys.publicKey,
      pairingId: pid,
      clientPubKeyBase64Url: clientKeys.publicKey,
      clientLabel: "Attacker",
      commitBase64Url: makeCommitBase64Url(deviceId, pid, clientKeys.publicKey, nonce),
    });
    manager.resolvePairing({ profileId, pairingId: pid, decision: "allow" });
    assert.throws(() =>
      manager.pairingReveal({
        profileId,
        pairingId: pid,
        nonceCBase64Url: Buffer.from(wrongNonce).toString("base64url"),
      }),
    );
    fakeNow += 10_000;
  }

  // Failure 3 & 4: local rejections (never writes allowlist)
  for (let i = 1; i <= 2; i += 1) {
    const pid = `fail-rej-${i}`;
    manager.pairingStart({
      profileId,
      deviceId,
      devicePubKeyBase64Url: deviceKeys.publicKey,
      pairingId: pid,
      clientPubKeyBase64Url: clientKeys.publicKey,
      clientLabel: "Rejected Client",
      commitBase64Url: makeCommitBase64Url(deviceId, pid, clientKeys.publicKey, nonce),
    });
    manager.resolvePairing({ profileId, pairingId: pid, decision: "allow" });
    manager.pairingReveal({
      profileId,
      pairingId: pid,
      nonceCBase64Url: Buffer.from(nonce).toString("base64url"),
    });
    const res = manager.resolvePairing({ profileId, pairingId: pid, decision: "reject" });
    assert.equal(res.status, "rejected");
    assert.equal(res.paired_client, null);
    assert.equal(stateDb.getPairedClient(profileId, clientKeys.publicKey), null);
    fakeNow += 10_000;
  }

  assert.equal(lockouts.length, 0);
  assert.equal(manager.getLockoutState(profileId).recent_failures, 4);

  // Failure 5: expiry pushes total failures in rolling 10m window to 5 -> lockout!
  manager.pairingStart({
    profileId,
    deviceId,
    devicePubKeyBase64Url: deviceKeys.publicKey,
    pairingId: "fail-exp-5",
    clientPubKeyBase64Url: clientKeys.publicKey,
    clientLabel: "Expiring Client",
    commitBase64Url: makeCommitBase64Url(deviceId, "fail-exp-5", clientKeys.publicKey, nonce),
  });
  fakeNow += 120_000;

  // Next pairingStart triggers expiry -> records failure #5 -> emits lockout -> throws pairing_rate_limited
  assert.throws(
    () =>
      manager.pairingStart({
        profileId,
        deviceId,
        devicePubKeyBase64Url: deviceKeys.publicKey,
        pairingId: "blocked-during-lockout",
        clientPubKeyBase64Url: clientKeys.publicKey,
        clientLabel: "Blocked",
        commitBase64Url: makeCommitBase64Url(
          deviceId,
          "blocked-during-lockout",
          clientKeys.publicKey,
          nonce,
        ),
      }),
    (err: unknown) =>
      err instanceof MeshCallError &&
      err.code === "resource_exhausted" &&
      err.retryable === true &&
      err.reason === "pairing_rate_limited" &&
      err.details?.retry_after_seconds === 600,
  );

  assert.equal(lockouts.length, 1);
  assert.equal(lockouts[0]?.profile_id, profileId);
  assert.equal(lockouts[0]?.failure_count, 5);
  assert.equal(lockouts[0]?.retry_after_seconds, 600);
  assert.equal(lockouts[0]?.reason, "pairing_expired");

  // Halfway through lockout (5 min): still locked with ~300s remaining
  fakeNow += 300_000;
  assert.throws(
    () =>
      manager.pairingStart({
        profileId,
        deviceId,
        devicePubKeyBase64Url: deviceKeys.publicKey,
        pairingId: "still-blocked",
        clientPubKeyBase64Url: clientKeys.publicKey,
        clientLabel: "Blocked 2",
        commitBase64Url: makeCommitBase64Url(deviceId, "still-blocked", clientKeys.publicKey, nonce),
      }),
    (err: unknown) =>
      err instanceof MeshCallError &&
      err.reason === "pairing_rate_limited" &&
      err.details?.retry_after_seconds === 300,
  );

  // After full 10 min lockout elapses: new pairings allowed again
  fakeNow += 300_000;
  const recovered = manager.pairingStart({
    profileId,
    deviceId,
    devicePubKeyBase64Url: deviceKeys.publicKey,
    pairingId: "after-lockout-ok",
    clientPubKeyBase64Url: clientKeys.publicKey,
    clientLabel: "Recovered",
    commitBase64Url: makeCommitBase64Url(deviceId, "after-lockout-ok", clientKeys.publicKey, nonce),
  });
  assert.equal(recovered.device_id, deviceId);
  manager.resolvePairing({ profileId, pairingId: "after-lockout-ok", decision: "allow" });
  manager.pairingReveal({
    profileId,
    pairingId: "after-lockout-ok",
    nonceCBase64Url: Buffer.from(nonce).toString("base64url"),
  });
  manager.resolvePairing({ profileId, pairingId: "after-lockout-ok", decision: "approve" });

  // Rolling window check: 4 failures followed by >10 min gap + 1 failure must NOT lock out
  for (let i = 1; i <= 4; i += 1) {
    const pid = `rolling-${i}`;
    manager.pairingStart({
      profileId,
      deviceId,
      devicePubKeyBase64Url: deviceKeys.publicKey,
      pairingId: pid,
      clientPubKeyBase64Url: clientKeys.publicKey,
      clientLabel: "Rolling",
      commitBase64Url: makeCommitBase64Url(deviceId, pid, clientKeys.publicKey, nonce),
    });
    manager.resolvePairing({ profileId, pairingId: pid, decision: "reject" });
  }
  fakeNow += 11 * 60_000;
  manager.pairingStart({
    profileId,
    deviceId,
    devicePubKeyBase64Url: deviceKeys.publicKey,
    pairingId: "rolling-5-after-window",
    clientPubKeyBase64Url: clientKeys.publicKey,
    clientLabel: "Rolling After Window",
    commitBase64Url: makeCommitBase64Url(
      deviceId,
      "rolling-5-after-window",
      clientKeys.publicKey,
      nonce,
    ),
  });
  manager.resolvePairing({ profileId, pairingId: "rolling-5-after-window", decision: "reject" });
  assert.equal(manager.getLockoutState(profileId).locked, false);
  assert.equal(lockouts.length, 1);
});

// ---------------------------------------------------------------------------
// 6. contracts/aa-v3/sas-vectors.json verification
// ---------------------------------------------------------------------------

interface SasVectorEntry {
  name: string;
  device_id: string;
  pairing_id: string;
  client_pub_hex: string;
  client_pub_base64url: string;
  device_pub_hex: string;
  device_pub_base64url: string;
  nonce_c_hex: string;
  nonce_c_base64url: string;
  nonce_d_hex: string;
  nonce_d_base64url: string;
  commit_hex: string;
  commit_base64url: string;
  sas_code: string;
  sas_code_normalized: string;
}

test("contracts/aa-v3/sas-vectors.json deterministic test vectors match framing & SasPairingManager", (t) => {
  const vectorsPath = path.join(REPO_ROOT, "contracts", "aa-v3", "sas-vectors.json");
  const parsed = JSON.parse(readFileSync(vectorsPath, "utf8")) as {
    schema_version: number;
    protocol: string;
    vectors: SasVectorEntry[];
  };

  assert.equal(parsed.schema_version, 1);
  assert.equal(parsed.protocol, "aa-v3/sas");
  assert.ok(parsed.vectors.length >= 4);

  for (const vec of parsed.vectors) {
    const clientPub = new Uint8Array(Buffer.from(vec.client_pub_hex, "hex"));
    const devicePub = new Uint8Array(Buffer.from(vec.device_pub_hex, "hex"));
    const nonceC = new Uint8Array(Buffer.from(vec.nonce_c_hex, "hex"));
    const nonceD = new Uint8Array(Buffer.from(vec.nonce_d_hex, "hex"));

    assert.equal(Buffer.from(clientPub).toString("base64url"), vec.client_pub_base64url);
    assert.equal(Buffer.from(devicePub).toString("base64url"), vec.device_pub_base64url);
    assert.equal(Buffer.from(nonceC).toString("base64url"), vec.nonce_c_base64url);
    assert.equal(Buffer.from(nonceD).toString("base64url"), vec.nonce_d_base64url);

    const commit = computeSasCommit({
      deviceId: vec.device_id,
      pairingId: vec.pairing_id,
      clientPub,
      nonceC,
    });
    assert.equal(Buffer.from(commit).toString("hex"), vec.commit_hex, `commit_hex on ${vec.name}`);
    assert.equal(
      Buffer.from(commit).toString("base64url"),
      vec.commit_base64url,
      `commit_base64url on ${vec.name}`,
    );

    const sas = computeSasCode({
      deviceId: vec.device_id,
      pairingId: vec.pairing_id,
      clientPub,
      devicePub,
      nonceC,
      nonceD,
    });
    assert.equal(sas, vec.sas_code, `sas_code on ${vec.name}`);
    assert.equal(normalizeSasCode(sas), vec.sas_code_normalized);
    assert.equal(formatSasCode(vec.sas_code_normalized), vec.sas_code);
  }

  // Verify boundary-collision pair produces distinct hashes and SAS codes
  const vecA = parsed.vectors.find((v) => v.name === "boundary-collision-a");
  const vecB = parsed.vectors.find((v) => v.name === "boundary-collision-b");
  assert.ok(vecA && vecB);
  assert.equal(vecA.device_id, "ab");
  assert.equal(vecA.pairing_id, "cd");
  assert.equal(vecB.device_id, "a");
  assert.equal(vecB.pairing_id, "bcd");
  assert.equal(vecA.client_pub_hex, vecB.client_pub_hex);
  assert.equal(vecA.nonce_c_hex, vecB.nonce_c_hex);
  assert.notEqual(vecA.commit_hex, vecB.commit_hex);
  assert.notEqual(vecA.sas_code, vecB.sas_code);

  // Run utf8-multibyte vector directly through SasPairingManager with deterministic nonce_d
  const utf8Vec = parsed.vectors.find((v) => v.name === "utf8-multibyte");
  assert.ok(utf8Vec);
  const { stateDb, profileId } = makeStateDbWithProfile(t, { deviceId: utf8Vec.device_id });
  const manager = new SasPairingManager({
    stateDb,
    enableExpiryTimers: false,
    randomBytes: () => new Uint8Array(Buffer.from(utf8Vec.nonce_d_hex, "hex")),
  });
  t.after(() => manager.dispose());

  let observedSas: string | null = null;
  manager.watchPairings((ev) => {
    if (ev.type === "pairing_updated" && ev.status === "awaiting_approval") {
      observedSas = ev.sas_code;
    }
  });

  manager.pairingStart({
    profileId,
    deviceId: utf8Vec.device_id,
    devicePubKeyBase64Url: utf8Vec.device_pub_base64url,
    pairingId: utf8Vec.pairing_id,
    clientPubKeyBase64Url: utf8Vec.client_pub_base64url,
    clientLabel: "UTF-8 Vector Client",
    commitBase64Url: utf8Vec.commit_base64url,
  });
  manager.resolvePairing({ profileId, pairingId: utf8Vec.pairing_id, decision: "allow" });
  manager.pairingReveal({
    profileId,
    pairingId: utf8Vec.pairing_id,
    nonceCBase64Url: utf8Vec.nonce_c_base64url,
  });
  assert.equal(observedSas, utf8Vec.sas_code);
});

// ---------------------------------------------------------------------------
// 7. DeviceGate — caller resolution, LocalMesh vs RemoteMesh, normal-mode MCP & control-plane rules
// ---------------------------------------------------------------------------

function setupDeviceGateFixture(t: test.TestContext, opts?: { mode?: "normal" | "encrypted"; allowMcp?: boolean }) {
  const { stateDb, profileId } = makeStateDbWithProfile(t, {
    mode: opts?.mode ?? "normal",
    allowMcp: opts?.allowMcp ?? false,
  });
  const pairedPub = Buffer.alloc(32, 0x99).toString("base64url");
  stateDb.upsertPairedClient({
    profileId,
    clientPubKey: pairedPub,
    clientLabel: "Work iPad",
    platform: "ipados",
  });
  const gate = new DeviceGate({ stateDb });
  t.after(() => gate.dispose());
  const localInterceptor = gate.createLocalInterceptor();
  const remoteInterceptor = gate.createRemoteInterceptor();
  const okNext = async () => "ok";
  const sealedTunnel: Tunnel = { id: "tun-e2e", principal: "user-1", scopes: [], sealed: true };
  const plainTunnel: Tunnel = { id: "tun-plain", principal: "web:user-1", scopes: [], sealed: false };
  return { stateDb, profileId, pairedPub, gate, localInterceptor, remoteInterceptor, okNext, sealedTunnel, plainTunnel };
}

test("DeviceGate.resolveCaller maps all 6 CallerKind variants accurately", (t) => {
  const { stateDb, pairedPub, gate, sealedTunnel, plainTunnel } = setupDeviceGateFixture(t);

  const machineId = stateDb.getMachineId();
  const localAdminCaller = gate.resolveCaller(
    "local",
    makeMockCtx({
      service: "aa.v3.LocalAdmin",
      method: "status",
      tokenPrincipal: "local_admin:cli",
    }),
  );
  assert.equal(localAdminCaller.kind, "local_admin");
  assert.equal(localAdminCaller.clientId, `local:${machineId}`);

  const localClientCaller = gate.resolveCaller(
    "local",
    makeMockCtx({
      service: AAP_MESHCALL_SESSIONS_SERVICE,
      method: "get_sessions",
      tunnel: { id: "mtun-local", principal: "desktop-renderer", scopes: [], sealed: false },
    }),
  );
  assert.equal(localClientCaller.kind, "local_client");
  assert.equal(localClientCaller.clientId, `local:${machineId}`);

  const e2eCaller = gate.resolveCaller(
    "remote",
    makeMockCtx({
      service: AAP_MESHCALL_SESSIONS_SERVICE,
      method: "get_sessions",
      tunnel: sealedTunnel,
      e2e: {
        protocol: "Noise_IK_25519_AESGCM_SHA256",
        session: "sess-1",
        peerKey: pairedPub,
        pairingId: null,
        tunnel: sealedTunnel,
      },
    }),
  );
  assert.equal(e2eCaller.kind, "remote_e2e_client");
  assert.equal(e2eCaller.clientId, `e2e:${pairedPub}`);
  assert.equal(e2eCaller.label, "Work iPad");

  const plainCaller = gate.resolveCaller(
    "remote",
    makeMockCtx({ service: AAP_MESHCALL_SESSIONS_SERVICE, method: "get_sessions", tunnel: plainTunnel }),
  );
  assert.equal(plainCaller.kind, "remote_plain_client");
  assert.equal(plainCaller.clientId, "principal:web:user-1");
  assert.equal(plainCaller.label, "web:user-1");

  const mcpByPrincipal = gate.resolveCaller(
    "remote",
    makeMockCtx({
      service: AAP_MESHCALL_SESSIONS_SERVICE,
      method: "get_sessions",
      tokenPrincipal: "mcp:orches-1",
    }),
  );
  assert.equal(mcpByPrincipal.kind, "mcp");

  const mcpByMeta = gate.resolveCaller(
    "remote",
    makeMockCtx({
      service: AAP_MESHCALL_SESSIONS_SERVICE,
      method: "get_sessions",
      tokenPrincipal: "control:server",
      metadata: { "aa-caller": "mcp" },
    }),
  );
  assert.equal(mcpByMeta.kind, "mcp");

  const controlCaller = gate.resolveCaller(
    "remote",
    makeMockCtx({ service: "aa.v3.DeviceAdmin", method: "ping", tokenPrincipal: "control:server" }),
  );
  assert.equal(controlCaller.kind, "control_plane");
});

test("DeviceGate enforces LocalMesh/RemoteMesh service isolation and AsyncLocalStorage caller propagation", async (t) => {
  const { localInterceptor, remoteInterceptor, okNext, plainTunnel } = setupDeviceGateFixture(t);

  // --- LocalMesh rules ---
  assert.equal(
    await localInterceptor(
      makeMockCtx({ service: "aa.v3.LocalAdmin", method: "status", tokenPrincipal: "local_admin" }),
      {},
      okNext,
    ),
    "ok",
  );
  await assert.rejects(
    () =>
      localInterceptor(
        makeMockCtx({
          service: "aa.v3.LocalAdmin",
          method: "shutdown",
          tunnel: { id: "local-tun", principal: "renderer", scopes: [], sealed: false },
        }),
        {},
        okNext,
      ),
    (err: unknown) => err instanceof PermissionDeniedError && err.reason === "local_admin_required",
  );
  assert.equal(
    await localInterceptor(
      makeMockCtx({
        service: "aa.v3.Terminals",
        method: "create",
        tunnel: { id: "local-tun", principal: "renderer", scopes: [], sealed: false },
      }),
      {},
      okNext,
    ),
    "ok",
  );
  await assert.rejects(
    () => localInterceptor(makeMockCtx({ service: "aa.v3.DeviceAdmin", method: "ping" }), {}, okNext),
    (err: unknown) => err instanceof PermissionDeniedError && err.reason === "remote_only_service",
  );

  // --- RemoteMesh: LocalAdmin always refused; DeviceAdmin only for non-tunnel control-plane ---
  await assert.rejects(
    () =>
      remoteInterceptor(
        makeMockCtx({ service: "aa.v3.LocalAdmin", method: "status", tokenPrincipal: "control:srv" }),
        {},
        okNext,
      ),
    (err: unknown) => err instanceof PermissionDeniedError && err.reason === "local_only_service",
  );
  assert.equal(
    await remoteInterceptor(
      makeMockCtx({ service: "aa.v3.DeviceAdmin", method: "ping", tokenPrincipal: "control:srv" }),
      {},
      okNext,
    ),
    "ok",
  );
  await assert.rejects(
    () =>
      remoteInterceptor(
        makeMockCtx({ service: "aa.v3.DeviceAdmin", method: "ping", tunnel: plainTunnel }),
        {},
        okNext,
      ),
    (err: unknown) => err instanceof PermissionDeniedError && err.reason === "tunnel_forbidden",
  );

  // --- RemoteMesh normal mode: client tunnels allowed on all 7 business services ---
  for (const svc of [
    AAP_MESHCALL_AGENTS_SERVICE,
    AAP_MESHCALL_SESSIONS_SERVICE,
    "aa.v3.Agents",
    "aa.v3.Terminals",
    "aa.v3.Device",
    "aa.v3.Logs",
    "aa.v3.Previews",
  ]) {
    assert.equal(
      await remoteInterceptor(
        makeMockCtx({ service: svc, method: "get_sessions", tunnel: plainTunnel }),
        {},
        okNext,
      ),
      "ok",
    );
  }

  // Verify AsyncLocalStorage caller propagation via runWithCaller in both local & remote interceptors
  const observedLocalCaller = await localInterceptor(
    makeMockCtx({ service: AAP_MESHCALL_SESSIONS_SERVICE, method: "get_sessions" }),
    {},
    async () => getCurrentCaller(),
  );
  assert.equal((observedLocalCaller as { kind?: string } | undefined)?.kind, "local_admin");
  const observedRemoteCaller = await remoteInterceptor(
    makeMockCtx({ service: AAP_MESHCALL_SESSIONS_SERVICE, method: "get_sessions", tunnel: plainTunnel }),
    {},
    async () => getCurrentCaller(),
  );
  assert.equal(
    (observedRemoteCaller as { clientId?: string } | undefined)?.clientId,
    "principal:web:user-1",
  );
});

test("DeviceGate normal-mode allowMcp=false allows control summaries and blocks MCP/mutating calls", async (t) => {
  const { remoteInterceptor, okNext } = setupDeviceGateFixture(t, { mode: "normal", allowMcp: false });

  // Control-plane read-only summary methods permitted even when allowMcp === false
  for (const [svc, method] of [
    [AAP_MESHCALL_SESSIONS_SERVICE, "get_sessions"],
    [AAP_MESHCALL_AGENTS_SERVICE, "get_agents"],
    ["aa.v3.Device", "info"],
    ["aa.v3.Device", "list_projects"],
  ] as const) {
    assert.equal(
      await remoteInterceptor(
        makeMockCtx({ service: svc, method, tokenPrincipal: "control:server-v3" }),
        {},
        okNext,
      ),
      "ok",
    );
  }

  // Control-plane non-summary or mutating calls rejected with mcp_forbidden
  for (const [svc, method] of [
    [AAP_MESHCALL_SESSIONS_SERVICE, "send"],
    [AAP_MESHCALL_SESSIONS_SERVICE, "get_snapshot"],
    [AAP_MESHCALL_AGENTS_SERVICE, "authenticate"],
    ["aa.v3.Device", "update_settings"],
    ["aa.v3.Device", "set_session_pinned"],
    ["aa.v3.Device", "revoke_paired_client"],
    ["aa.v3.Agents", "list"],
    ["aa.v3.Terminals", "list"],
    ["aa.v3.Logs", "list"],
    ["aa.v3.Previews", "list"],
  ] as const) {
    await assert.rejects(
      () =>
        remoteInterceptor(
          makeMockCtx({ service: svc, method, tokenPrincipal: "control:server-v3" }),
          {},
          okNext,
        ),
      (err: unknown) => err instanceof MeshCallError && err.code === "permission_denied" && err.reason === "mcp_forbidden",
    );
  }

  // MCP with allowMcp === false gets mcp_disabled on AAP Agents/Sessions & read-only Device,
  // and mcp_forbidden on aa.v3.{Agents,Terminals,Logs,Previews} & mutating Device
  await assert.rejects(
    () =>
      remoteInterceptor(
        makeMockCtx({
          service: AAP_MESHCALL_SESSIONS_SERVICE,
          method: "get_sessions",
          tokenPrincipal: "mcp:client-1",
        }),
        {},
        okNext,
      ),
    (err: unknown) => err instanceof PermissionDeniedError && err.reason === "mcp_disabled",
  );
  await assert.rejects(
    () =>
      remoteInterceptor(
        makeMockCtx({
          service: AAP_MESHCALL_AGENTS_SERVICE,
          method: "get_agents",
          tokenPrincipal: "mcp:client-1",
        }),
        {},
        okNext,
      ),
    (err: unknown) => err instanceof PermissionDeniedError && err.reason === "mcp_disabled",
  );
  await assert.rejects(
    () =>
      remoteInterceptor(
        makeMockCtx({
          service: "aa.v3.Device",
          method: "info",
          metadata: { "aa-caller": "mcp" },
        }),
        {},
        okNext,
      ),
    (err: unknown) => err instanceof PermissionDeniedError && err.reason === "mcp_disabled",
  );
  await assert.rejects(
    () =>
      remoteInterceptor(
        makeMockCtx({ service: "aa.v3.Terminals", method: "exec_command", tokenPrincipal: "mcp:client-1" }),
        {},
        okNext,
      ),
    (err: unknown) => err instanceof PermissionDeniedError && err.reason === "mcp_disabled",
  );
  await assert.rejects(
    () =>
      remoteInterceptor(
        makeMockCtx({ service: "aa.v3.Device", method: "fs_write", tokenPrincipal: "mcp:client-1" }),
        {},
        okNext,
      ),
    (err: unknown) => err instanceof PermissionDeniedError && err.reason === "mcp_disabled",
  );
  await assert.rejects(
    () =>
      remoteInterceptor(
        makeMockCtx({ service: "aa.v3.Agents", method: "list", tokenPrincipal: "mcp:client-1" }),
        {},
        okNext,
      ),
    (err: unknown) => err instanceof MeshCallError && err.reason === "mcp_forbidden",
  );

  // `aa-via: "chat"` requires `tokenPrincipal === null`: non-null scoped principals MUST NOT bypass allowCloudMcp.
  for (const [principal, expectedReason] of [
    ["mcp:client-1", "mcp_disabled"],
    ["scoped:partner-1", "mcp_forbidden"],
    ["control:server-v3", "mcp_forbidden"],
  ] as const) {
    await assert.rejects(
      () =>
        remoteInterceptor(
          makeMockCtx({
            service: AAP_MESHCALL_SESSIONS_SERVICE,
            method: "send",
            tokenPrincipal: principal,
            metadata: { "aa-via": "chat" },
          }),
          {},
          okNext,
        ),
      (err: unknown) =>
        err instanceof MeshCallError &&
        err.code === "permission_denied" &&
        err.reason === expectedReason,
    );
  }
  assert.equal(
    await remoteInterceptor(
      makeMockCtx({
        service: AAP_MESHCALL_SESSIONS_SERVICE,
        method: "send",
        tokenPrincipal: null,
        metadata: { "aa-via": "chat" },
      }),
      {},
      okNext,
    ),
    "ok",
  );
});

test("DeviceGate normal-mode allowMcp=true permits scoped MCP tools while keeping admin/stream/control boundaries", async (t) => {
  const { remoteInterceptor, okNext } = setupDeviceGateFixture(t, { mode: "normal", allowMcp: true });

  // MCP now allowed on AAP Agents/Sessions, permitted Device file/drive methods, and non-stream Terminal methods
  for (const [svc, method] of [
    [AAP_MESHCALL_SESSIONS_SERVICE, "send"],
    [AAP_MESHCALL_AGENTS_SERVICE, "get_agents"],
    ["aa.v3.Device", "list_projects"],
    ["aa.v3.Device", "fs_stat"],
    ["aa.v3.Device", "fs_read"],
    ["aa.v3.Device", "fs_write"],
    ["aa.v3.Device", "push_drive_file"],
    ["aa.v3.Terminals", "list"],
    ["aa.v3.Terminals", "create"],
    ["aa.v3.Terminals", "exec_command"],
    ["aa.v3.Terminals", "read_output"],
    ["aa.v3.Terminals", "write_input"],
    ["aa.v3.Terminals", "close"],
  ] as const) {
    assert.equal(
      await remoteInterceptor(
        makeMockCtx({ service: svc, method, tokenPrincipal: "mcp:client-1" }),
        {},
        okNext,
      ),
      "ok",
    );
  }

  // Even with allowMcp = true, aa.v3.{Agents,Logs,Previews}, stream-only Terminals, and admin Device methods STILL throw mcp_forbidden!
  for (const [svc, method] of [
    ["aa.v3.Agents", "list"],
    ["aa.v3.Terminals", "attach"],
    ["aa.v3.Terminals", "resize"],
    ["aa.v3.Logs", "list"],
    ["aa.v3.Previews", "open"],
    ["aa.v3.Device", "update_settings"],
    ["aa.v3.Device", "set_session_pinned"],
    ["aa.v3.Device", "revoke_paired_client"],
    ["aa.v3.Device", "fetch_drive_file"],
  ] as const) {
    await assert.rejects(
      () =>
        remoteInterceptor(
          makeMockCtx({ service: svc, method, tokenPrincipal: "mcp:client-1" }),
          {},
          okNext,
        ),
      (err: unknown) => err instanceof MeshCallError && err.reason === "mcp_forbidden",
    );
  }

  // Non-MCP control_plane callers remain forbidden on Terminals and Device write/drive methods even when allowMcp = true
  for (const [svc, method] of [
    ["aa.v3.Terminals", "exec_command"],
    ["aa.v3.Terminals", "list"],
    ["aa.v3.Device", "fs_write"],
    ["aa.v3.Device", "push_drive_file"],
  ] as const) {
    await assert.rejects(
      () =>
        remoteInterceptor(
          makeMockCtx({ service: svc, method, tokenPrincipal: "control:server-v3" }),
          {},
          okNext,
        ),
      (err: unknown) => err instanceof MeshCallError && err.reason === "mcp_forbidden",
    );
  }
});

test("DeviceGate encrypted mode refuses remote MCP/control fanout even with allowMcp=true and authorizeE2EPeer enforces Noise_IK allowlist", async (t) => {
  const { stateDb, profileId, pairedPub, gate, remoteInterceptor, okNext, sealedTunnel } = setupDeviceGateFixture(t, {
    mode: "encrypted",
    allowMcp: true,
  });

  // Cloud MCP & control_plane fanout MUST STILL be rejected with e2e_peer_required!
  for (const [svc, method, principal] of [
    [AAP_MESHCALL_SESSIONS_SERVICE, "get_sessions", "mcp:client-1"],
    [AAP_MESHCALL_AGENTS_SERVICE, "get_agents", "mcp:client-1"],
    ["aa.v3.Device", "info", "mcp:client-1"],
    ["aa.v3.Terminals", "list", "mcp:client-1"],
    [AAP_MESHCALL_SESSIONS_SERVICE, "get_sessions", "control:server-v3"],
  ] as const) {
    await assert.rejects(
      () =>
        remoteInterceptor(
          makeMockCtx({ service: svc, method, tokenPrincipal: principal }),
          {},
          okNext,
        ),
      (err: unknown) => err instanceof PermissionDeniedError && err.reason === "e2e_peer_required",
    );
  }

  // --- authorizeE2EPeer unit checks (IKpsk2 & NK refused, paired IK accepted + lastSeenAt touched) ---
  assert.equal(
    gate.authorizeE2EPeer({
      protocol: "Noise_IKpsk2_25519_AESGCM_SHA256",
      session: "s-psk",
      peerKey: pairedPub,
      pairingId: "legacy-psk-pairing",
      tunnel: sealedTunnel,
    }),
    false,
  );
  assert.equal(
    gate.authorizeE2EPeer({
      protocol: "Noise_NK_25519_AESGCM_SHA256",
      session: "s-nk",
      peerKey: null,
      pairingId: null,
      tunnel: sealedTunnel,
    }),
    false,
  );
  assert.equal(
    gate.authorizeE2EPeer({
      protocol: "Noise_IK_25519_AESGCM_SHA256",
      session: "s-unpaired",
      peerKey: Buffer.alloc(32, 0xaa).toString("base64url"),
      pairingId: null,
      tunnel: sealedTunnel,
    }),
    false,
  );
  assert.equal(stateDb.getPairedClient(profileId, pairedPub)?.lastSeenAt, null);
  assert.equal(
    gate.authorizeE2EPeer({
      protocol: "Noise_IK_25519_AESGCM_SHA256",
      session: "s-ik-ok",
      peerKey: pairedPub,
      pairingId: null,
      tunnel: sealedTunnel,
    }),
    true,
  );
  assert.ok(stateDb.getPairedClient(profileId, pairedPub)?.lastSeenAt !== null);
});

// ---------------------------------------------------------------------------
// 8. Real WebSocketRouter + Mesh E2E Noise_IK integration & immediate stream revocation
// ---------------------------------------------------------------------------

const SessionListOut = z
  .object({
    caller_kind: z.string(),
    caller_client_id: z.string(),
    caller_label: z.string().nullable(),
    als_client_id: z.string().nullable(),
  })
  .meta({ id: "S2ASessionListOut" });

const WatchEventOut = z
  .object({
    seq: z.number().int(),
    note: z.string(),
    als_client_id: z.string().nullable(),
  })
  .meta({ id: "S2AWatchEventOut" });

const PingOut = z
  .object({
    pong: z.boolean(),
  })
  .meta({ id: "S2APingOut" });

@service(AAP_MESHCALL_SESSIONS_SERVICE, {
  description: "Stage 2A E2E security integration test AAP Sessions service.",
  targeted: true,
})
class S2ATestSessionsService {
  private readonly gate: DeviceGate;
  streamCleanupCount = 0;

  constructor(gate: DeviceGate) {
    this.gate = gate;
  }

  @query({
    description: "Return resolved caller attribution for the current request.",
    input: {},
    output: SessionListOut,
  })
  async get_sessions(ctx: RpcContext) {
    const caller = this.gate.getCaller(ctx);
    const alsCaller = getCurrentCaller();
    return {
      caller_kind: caller?.kind ?? "unknown",
      caller_client_id: caller?.clientId ?? "unknown",
      caller_label: caller?.label ?? null,
      als_client_id: alsCaller?.clientId ?? null,
    };
  }

  @stream({
    description: "Long-lived stream that yields one item then waits solely on ctx.signal.",
    input: {},
    output: WatchEventOut,
  })
  async *watch(ctx: RpcContext) {
    yield {
      seq: 1,
      note: "subscribed",
      als_client_id: getCurrentCaller()?.clientId ?? null,
    };
    try {
      await new Promise<void>((resolve) => {
        if (ctx.signal.aborted) {
          resolve();
          return;
        }
        ctx.signal.addEventListener("abort", () => resolve(), { once: true });
      });
    } finally {
      this.streamCleanupCount += 1;
    }
  }
}

@service("aa.v3.DeviceAdmin", {
  description: "Stage 2A E2E security integration test DeviceAdmin service.",
  targeted: true,
})
class S2ATestDeviceAdminService {
  @query({
    description: "Control-plane liveness ping.",
    input: {},
    output: PingOut,
  })
  async ping() {
    return { pong: true };
  }
}

test(
  "Real WebSocketRouter + Mesh E2E Noise_IK: paired succeeds, unpaired/plaintext/IKpsk2 rejected, revokeClient immediately aborts active stream",
  { timeout: 20_000 },
  async (t) => {
    const prevStrict = process.env.MESHCALL_STRICT;
    process.env.MESHCALL_STRICT = "1";
    t.after(() => {
      if (prevStrict === undefined) delete process.env.MESHCALL_STRICT;
      else process.env.MESHCALL_STRICT = prevStrict;
    });

    const deviceKeys = await generateE2EKey();
    const pairedKeys = await generateE2EKey();
    const unpairedKeys = await generateE2EKey();

    const { stateDb, profileId, deviceId } = makeStateDbWithProfile(t, {
      deviceId: "dev-e2e-live-1",
      mode: "encrypted",
      allowMcp: false,
      e2ePublicKey: deviceKeys.publicKey,
      e2ePrivateKey: deviceKeys.privateKey,
    });

    // Pair `pairedKeys` through the real SasPairingManager Commit-Reveal flow
    const sas = new SasPairingManager({ stateDb, enableExpiryTimers: false });
    t.after(() => sas.dispose());
    const nonceC = new Uint8Array(randomBytes(32));
    sas.pairingStart({
      profileId,
      deviceId,
      devicePubKeyBase64Url: deviceKeys.publicKey,
      pairingId: "live-pair-1",
      clientPubKeyBase64Url: pairedKeys.publicKey,
      clientLabel: "Paired MacBook",
      platform: "macos",
      commitBase64Url: makeCommitBase64Url(deviceId, "live-pair-1", pairedKeys.publicKey, nonceC),
    });
    sas.resolvePairing({ profileId, pairingId: "live-pair-1", decision: "allow" });
    sas.pairingReveal({
      profileId,
      pairingId: "live-pair-1",
      nonceCBase64Url: Buffer.from(nonceC).toString("base64url"),
    });
    sas.resolvePairing({ profileId, pairingId: "live-pair-1", decision: "approve" });

    const revokedEvents: RevokedPeerEvent[] = [];
    const onRevokePeerEvents: RevokedPeerEvent[] = [];
    const gate = new DeviceGate({
      stateDb,
      onRevokePeer: (ev) => {
        onRevokePeerEvents.push(ev);
      },
    });
    t.after(() => gate.dispose());
    gate.onPeerRevoked((ev) => revokedEvents.push(ev));

    await using router = await WebSocketRouter.start({ port: 0 });
    const sessionsSvc = new S2ATestSessionsService(gate);
    const deviceAdminSvc = new S2ATestDeviceAdminService();

    const remoteMesh = new Mesh(router)
      .mount(sessionsSvc, {
        instanceId: deviceId,
        acceptTunnels: true,
        requireE2E: true,
        requireE2EPeer: true,
        e2ePrivateKey: deviceKeys.privateKey,
        authorizeE2EPeer: (peer) => gate.authorizeE2EPeer(peer),
        interceptors: [gate.createRemoteInterceptor()],
        accessLog: false,
      })
      .mount(deviceAdminSvc, {
        instanceId: deviceId,
        interceptors: [gate.createRemoteInterceptor()],
        accessLog: false,
      });

    await using _serving = await remoteMesh.startServing();

    // Control plane connection (non-tunnel)
    await using controlMesh = await Mesh.connect(router);

    // 1. Control plane can call DeviceAdmin/ping in encrypted mode
    const pingRes = await controlMesh.unary<Record<string, never>, { pong: boolean }>(
      "aa.v3.DeviceAdmin",
      "ping",
      {},
      { instance: deviceId },
    );
    assert.deepEqual(pingRes, { pong: true });

    // 2. Control plane direct call to business service in encrypted mode is rejected
    await assert.rejects(
      () => controlMesh.unary(AAP_MESHCALL_SESSIONS_SERVICE, "get_sessions", {}, { instance: deviceId }),
      (err: unknown) => err instanceof PermissionDeniedError && err.reason === "e2e_peer_required",
    );

    // 3. Plaintext tunnel offer (no e2eKey) is rejected for business services
    await assert.rejects(
      () =>
        controlMesh.tunnels.open({
          instance: deviceId,
          scopes: [AAP_MESHCALL_SESSIONS_SERVICE],
          principal: "plain-attacker",
        }),
      (err: unknown) => err instanceof PermissionDeniedError && err.reason === "tunnel_rejected",
    );

    // 4. Open sealed E2E tunnel pinning device public key
    const opened = await controlMesh.tunnels.open({
      instance: deviceId,
      scopes: [AAP_MESHCALL_SESSIONS_SERVICE],
      principal: "user-1",
      e2eKey: deviceKeys.publicKey,
    });

    // 4a. NK client (no e2eIdentity -> no peerKey) rejected with e2e_peer_required
    {
      await using nkClient = await Mesh.connect(router, {
        tunnel: opened.credential,
        e2eKey: deviceKeys.publicKey,
        retry: false,
      });
      await assert.rejects(
        () => nkClient.unary(AAP_MESHCALL_SESSIONS_SERVICE, "get_sessions", {}, { instance: deviceId }),
        (err: unknown) => err instanceof PermissionDeniedError && err.reason === "e2e_peer_required",
      );
    }

    // 4b. Noise_IKpsk2 attempt (with pairing PSK) rejected — no IKpsk2 in v3!
    await assert.rejects(
      async () => {
        await using pskClient = await Mesh.connect(router, {
          tunnel: opened.credential,
          e2eKey: deviceKeys.publicKey,
          e2eIdentity: {
            privateKey: pairedKeys.privateKey,
            instanceId: deviceId,
            pairing: { id: "legacy-psk-1", psk: generateE2EPsk() },
          },
          retry: false,
        });
        await pskClient.unary(AAP_MESHCALL_SESSIONS_SERVICE, "get_sessions", {}, { instance: deviceId });
      },
      (err: unknown) => err instanceof UnauthenticatedError,
    );

    // 4c. Unpaired Noise_IK client rejected at handshake
    await assert.rejects(
      async () => {
        await using unpairedClient = await Mesh.connect(router, {
          tunnel: opened.credential,
          e2eKey: deviceKeys.publicKey,
          e2eIdentity: {
            privateKey: unpairedKeys.privateKey,
            instanceId: deviceId,
          },
          retry: false,
        });
        await unpairedClient.unary(AAP_MESHCALL_SESSIONS_SERVICE, "get_sessions", {}, { instance: deviceId });
      },
      (err: unknown) => err instanceof UnauthenticatedError,
    );

    // 5. Paired Noise_IK client succeeds with full caller attribution + AsyncLocalStorage propagation
    await using pairedClient = await Mesh.connect(router, {
      tunnel: opened.credential,
      e2eKey: deviceKeys.publicKey,
      e2eIdentity: {
        privateKey: pairedKeys.privateKey,
        instanceId: deviceId,
      },
      retry: false,
    });

    const listRes = await pairedClient.unary<
      Record<string, never>,
      {
        caller_kind: string;
        caller_client_id: string;
        caller_label: string | null;
        als_client_id: string | null;
      }
    >(AAP_MESHCALL_SESSIONS_SERVICE, "get_sessions", {}, { instance: deviceId });
    assert.deepEqual(listRes, {
      caller_kind: "remote_e2e_client",
      caller_client_id: `e2e:${pairedKeys.publicKey}`,
      caller_label: "Paired MacBook",
      als_client_id: `e2e:${pairedKeys.publicKey}`,
    });
    assert.ok(stateDb.getPairedClient(profileId, pairedKeys.publicKey)?.lastSeenAt !== null);

    // 6. Start a long-lived server stream, receive item #1 (with ALS caller), then revokeClient mid-stream
    const watchStream = pairedClient.serverStream<
      Record<string, never>,
      { seq: number; note: string; als_client_id: string | null }
    >(AAP_MESHCALL_SESSIONS_SERVICE, "watch", {}, { instance: deviceId });

    const first = await watchStream.next();
    assert.equal(first.done, false);
    assert.deepEqual(first.value, {
      seq: 1,
      note: "subscribed",
      als_client_id: `e2e:${pairedKeys.publicKey}`,
    });
    assert.equal(gate.getActivePeerCallCount(pairedKeys.publicKey, profileId), 1);

    const peerAbortSignal = gate.getPeerAbortSignal(pairedKeys.publicKey, profileId);
    assert.equal(peerAbortSignal.aborted, false);

    // Kick off next() read which is suspended waiting for server events, then immediately revoke!
    const nextItemPromise = watchStream.next();
    const removed = gate.revokeClient(profileId, pairedKeys.publicKey);
    assert.equal(removed, true);
    assert.equal(peerAbortSignal.aborted, true);
    assert.equal(stateDb.getPairedClient(profileId, pairedKeys.publicKey), null);
    assert.deepEqual(revokedEvents, [
      { profileId, clientPubKey: pairedKeys.publicKey, removed: true },
    ]);
    assert.deepEqual(onRevokePeerEvents, [
      { profileId, clientPubKey: pairedKeys.publicKey, removed: true },
    ]);

    // Active stream MUST immediately reject with UnauthenticatedError (reason: client_revoked)
    await assert.rejects(
      () => nextItemPromise,
      (err: unknown) =>
        err instanceof UnauthenticatedError && err.reason === "client_revoked",
    );

    // 7. Subsequent calls on the SAME still-open E2E Mesh are immediately blocked
    await assert.rejects(
      () => pairedClient.unary(AAP_MESHCALL_SESSIONS_SERVICE, "get_sessions", {}, { instance: deviceId }),
      (err: unknown) =>
        err instanceof UnauthenticatedError && err.reason === "client_revoked",
    );

    // 8. A brand-new client Mesh reconnecting with the revoked key is rejected at handshake
    await assert.rejects(
      async () => {
        await using reconnectingClient = await Mesh.connect(router, {
          tunnel: opened.credential,
          e2eKey: deviceKeys.publicKey,
          e2eIdentity: {
            privateKey: pairedKeys.privateKey,
            instanceId: deviceId,
          },
          retry: false,
        });
        await reconnectingClient.unary(AAP_MESHCALL_SESSIONS_SERVICE, "get_sessions", {}, { instance: deviceId });
      },
      (err: unknown) => err instanceof UnauthenticatedError,
    );

    assert.equal(gate.getActivePeerCallCount(pairedKeys.publicKey, profileId), 0);
    assert.equal(sessionsSvc.streamCleanupCount, 1);
  },
);
