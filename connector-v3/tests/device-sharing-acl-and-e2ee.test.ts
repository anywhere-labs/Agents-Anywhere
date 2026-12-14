import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import type { AapHandler } from "@anywhere-labs/aap";
import { createAapMeshServices } from "@anywhere-labs/aap/meshcall";
import {
  MeshCallError,
  UnauthenticatedError,
  contractEntry,
  generateE2EKey,
  type E2EPeer,
  type RpcContext,
  type RpcLogger,
  type Tunnel,
} from "meshcall";

import {
  CLIENT_PLATFORM_METADATA_KEY,
  CLIENT_USER_NAME_METADATA_KEY,
  getCurrentCaller,
  parseSharePrincipal,
} from "../src/common/caller.js";
import { computeSasCommit } from "../src/common/crockford.js";
import { COLLABORATOR_ALLOWED_METHODS, DeviceGate, SasPairingManager } from "../src/security/index.js";
import { DeviceAdminService } from "../src/services/device-admin-service.js";
import { DeviceService } from "../src/services/device-service.js";
import { PreviewsService } from "../src/services/previews-service.js";
import { StateDb } from "../src/storage/state-db.js";

function makeTempDir(t: test.TestContext): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aa-v3-share-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const silentLogger: RpcLogger = {
  debug: () => undefined,
  info: () => undefined,
  warning: () => undefined,
  error: () => undefined,
  log: () => undefined,
  bind: () => silentLogger,
};

function makeRpcContext(opts: {
  service: string;
  method: string;
  tunnel?: Tunnel | null;
  e2ePeerKey?: string | null;
  tokenPrincipal?: string | null;
  metadata?: Record<string, string>;
  signal?: AbortSignal;
}): RpcContext {
  const trailers: Record<string, string> = {};
  const tunnel = opts.tunnel ?? null;
  const e2e: E2EPeer | null =
    opts.e2ePeerKey !== undefined && tunnel !== null
      ? {
          protocol: "Noise_IK_25519_AESGCM_SHA256",
          peerKey: opts.e2ePeerKey,
          pairingId: null,
          session: "sess-1",
          tunnel,
        }
      : null;
  return {
    service: opts.service,
    method: opts.method,
    callId: "call-1",
    metadata: Object.freeze({ ...(opts.metadata ?? {}) }),
    signal: opts.signal ?? new AbortController().signal,
    deadlineMs: null,
    remainingMs: () => null,
    idempotencyKey: null,
    instanceId: "dev-share-test",
    tokenPrincipal: opts.tokenPrincipal ?? null,
    tunnel,
    e2e,
    logger: silentLogger,
    setTrailer: (k, v) => {
      trailers[k] = v;
    },
    get trailers() {
      return Object.freeze({ ...trailers });
    },
  };
}

async function makeStateDb(
  t: test.TestContext,
  mode: "normal" | "encrypted",
): Promise<{
  stateDb: StateDb;
  dir: string;
  profileId: string;
  deviceId: string;
  deviceKey: Awaited<ReturnType<typeof generateE2EKey>>;
}> {
  const dir = makeTempDir(t);
  const stateDb = new StateDb(dir);
  t.after(() => stateDb.close());
  const deviceKey = await generateE2EKey();
  const profileId = "prof-share-test";
  const deviceId = "dev-share-test";
  stateDb.upsertProfileAuth(profileId, "https://api.v3.example.test", "usr_owner", {
    accessToken: "tok",
    refreshToken: "ref",
    accessLevel: "full",
    user: { id: "usr_owner", email: "alice@example.test", name: "Alice Owner" },
  });
  stateDb.upsertProfileBinding(profileId, "https://api.v3.example.test", "usr_owner", {
    enrollOnline: true,
    mode,
    deviceId,
    e2ePublicKey: deviceKey.publicKey,
    e2ePrivateKey: deviceKey.privateKey,
    allowMcp: false,
    deviceName: "Alice Mac",
  });
  stateDb.setActiveProfileId(profileId);
  return { stateDb, dir, profileId, deviceId, deviceKey };
}

test("parseSharePrincipal parses valid share principals and rejects owner principals", () => {
  assert.deepEqual(parseSharePrincipal("share:dsh_123/user:usr_bob/client:cli_web_1"), {
    shareId: "dsh_123",
    userId: "usr_bob",
    clientId: "cli_web_1",
  });
  assert.equal(parseSharePrincipal("user:usr_alice/client:cli_web_1"), null);
  assert.equal(parseSharePrincipal("share:missing_parts"), null);
  assert.equal(parseSharePrincipal(null), null);
});

test("DeviceGate enforces collaborator ACL in normal mode and aborts in-flight streams on closeTunnel", async (t) => {
  const { stateDb } = await makeStateDb(t, "normal");
  const gate = new DeviceGate({ stateDb });
  t.after(() => gate.dispose());
  const interceptor = gate.createRemoteInterceptor();

  const collabTunnel: Tunnel = {
    id: "tun_collab_1",
    principal: "share:dsh_1/user:usr_bob/client:web_bob",
    scopes: [],
    sealed: false,
  };

  // Allowed methods succeed and resolve collaborator identity with author metadata.
  let observedCaller: ReturnType<typeof getCurrentCaller>;
  await interceptor(
    makeRpcContext({
      service: "aa.v3.Device",
      method: "list_projects",
      tunnel: collabTunnel,
      metadata: {
        [CLIENT_PLATFORM_METADATA_KEY]: "web",
        [CLIENT_USER_NAME_METADATA_KEY]: "Bob Guest",
      },
    }),
    {},
    async () => {
      observedCaller = getCurrentCaller();
      return { projects: [] };
    },
  );
  assert.equal(observedCaller?.role, "collaborator");
  assert.equal(observedCaller?.shareId, "dsh_1");
  assert.equal(observedCaller?.userId, "usr_bob");
  assert.equal(observedCaller?.userDisplayName, "Bob Guest");
  assert.equal(observedCaller?.clientPlatform, "web");

  // Denied methods & denied services MUST throw collaborator_forbidden.
  const forbiddenCases: Array<[string, string]> = [
    ["aa.v3.Logs", "list"],
    ["aa.v3.Device", "update_settings"],
    ["aa.v3.Device", "list_paired_clients"],
    ["aa.v3.Device", "revoke_paired_client"],
    ["aa.v3.Device", "delete_project"],
    ["aa.v3.Device", "reorder_project"],
    ["aap.v1.Sessions", "delete"],
    ["aap.v1.Agents", "authenticate"],
    ["aa.v3.Agents", "update_settings"],
    ["aa.v3.Agents", "install"],
  ];
  for (const [service, method] of forbiddenCases) {
    await assert.rejects(
      () =>
        interceptor(
          makeRpcContext({ service, method, tunnel: collabTunnel }),
          {},
          async () => ({ ok: true }),
        ),
      (err: unknown) =>
        err instanceof MeshCallError &&
        err.code === "permission_denied" &&
        err.details?.reason === "collaborator_forbidden",
      `expected collaborator_forbidden for ${service}/${method}`,
    );
  }

  // Closing the tunnel immediately aborts an in-flight stream/call on that tunnel.
  let started!: () => void;
  const startedPromise = new Promise<void>((resolve) => {
    started = resolve;
  });
  const inflight = interceptor(
    makeRpcContext({ service: "aap.v1.Sessions", method: "watch", tunnel: collabTunnel }),
    {},
    async () => {
      started();
      await new Promise(() => {});
    },
  );
  await startedPromise;
  const closed = gate.closeTunnel("tun_collab_1", "share_revoked");
  assert.equal(closed, 1);
  await assert.rejects(
    () => inflight,
    (err: unknown) => err instanceof UnauthenticatedError && err.details?.reason === "share_revoked",
  );
});

test("DeviceGate pins E2EE collaborator role locally (prevents server privilege escalation) & shrink-only revocation preserves owner keys", async (t) => {
  const { stateDb, profileId } = await makeStateDb(t, "encrypted");
  const gate = new DeviceGate({ stateDb });
  t.after(() => gate.dispose());
  const interceptor = gate.createRemoteInterceptor();

  const ownerClientKey = await generateE2EKey();
  const collabClientKey = await generateE2EKey();

  stateDb.upsertPairedClient({
    profileId,
    clientPubKey: ownerClientKey.publicKey,
    clientLabel: "Alice iPhone",
    platform: "ios",
    role: "owner",
  });
  stateDb.upsertPairedClient({
    profileId,
    clientPubKey: collabClientKey.publicKey,
    clientLabel: "Bob Chrome",
    platform: "web",
    role: "collaborator",
    shareId: "dsh_e2e_1",
    userId: "usr_bob",
    userDisplayName: "Bob",
  });

  // Compromised server tries to issue an OWNER principal to the collaborator's paired key -> STILL pinned to collaborator!
  const spoofedOwnerTunnel: Tunnel = {
    id: "tun_spoof_1",
    principal: "user:usr_owner/client:spoofed",
    scopes: [],
    sealed: true,
  };
  await assert.rejects(
    () =>
      interceptor(
        makeRpcContext({
          service: "aa.v3.Logs",
          method: "list",
          tunnel: spoofedOwnerTunnel,
          e2ePeerKey: collabClientKey.publicKey,
        }),
        {},
        async () => ({ ok: true }),
      ),
    (err: unknown) => err instanceof MeshCallError && err.details?.reason === "collaborator_forbidden",
  );

  // Collaborator CAN call allowed methods over E2EE tunnel, and caller carries local userDisplayName.
  let e2eCaller: ReturnType<typeof getCurrentCaller>;
  await interceptor(
    makeRpcContext({
      service: "aap.v1.Sessions",
      method: "send",
      tunnel: spoofedOwnerTunnel,
      e2ePeerKey: collabClientKey.publicKey,
    }),
    {},
    async () => {
      e2eCaller = getCurrentCaller();
      return { ok: true };
    },
  );
  assert.equal(e2eCaller?.role, "collaborator");
  assert.equal(e2eCaller?.userId, "usr_bob");
  assert.equal(e2eCaller?.userDisplayName, "Bob");

  // Owner CAN call owner-only methods with owner key + owner tunnel.
  await interceptor(
    makeRpcContext({
      service: "aa.v3.Logs",
      method: "list",
      tunnel: spoofedOwnerTunnel,
      e2ePeerKey: ownerClientKey.publicKey,
    }),
    {},
    async () => ({ ok: true }),
  );

  // Shrink-only revocation: deletes collaborator key, aborts active stream, and NEVER touches owner key!
  let collabInflightStarted!: () => void;
  const collabReady = new Promise<void>((r) => {
    collabInflightStarted = r;
  });
  const collabCall = interceptor(
    makeRpcContext({
      service: "aap.v1.Sessions",
      method: "watch",
      tunnel: {
        id: "tun_collab_e2e",
        principal: "share:dsh_e2e_1/user:usr_bob/client:web",
        scopes: [],
        sealed: true,
      },
      e2ePeerKey: collabClientKey.publicKey,
    }),
    {},
    async () => {
      collabInflightStarted();
      await new Promise(() => {});
    },
  );
  await collabReady;

  // Empty filter refuses blanket wipe.
  assert.deepEqual(stateDb.revokeCollaboratorClients(profileId, {}), []);

  // Revoking by shareId deletes ONLY collaborator row and aborts their active call.
  const revokeRes = gate.revokeCollaboratorClients(profileId, {
    shareId: "dsh_e2e_1",
    tunnelIds: ["tun_collab_e2e"],
  });
  assert.equal(revokeRes.revokedClients, 1);
  assert.ok(revokeRes.closedSessions >= 1);
  await assert.rejects(
    () => collabCall,
    (err: unknown) => err instanceof UnauthenticatedError && err.details?.reason === "client_revoked",
  );
  assert.equal(stateDb.getPairedClient(profileId, collabClientKey.publicKey), null);
  assert.notEqual(stateDb.getPairedClient(profileId, ownerClientKey.publicKey), null);
  assert.equal(stateDb.getPairedClient(profileId, ownerClientKey.publicKey)?.role, "owner");
});

test("SasPairingManager isolates collaborator lockout buckets from owner and writes collaborator role on approve", async (t) => {
  const { stateDb, profileId, deviceId, deviceKey } = await makeStateDb(t, "encrypted");
  let now = 1_700_000_000_000;
  const pairing = new SasPairingManager({
    stateDb,
    maxFailuresInWindow: 2,
    now: () => now,
    enableExpiryTimers: false,
  });
  t.after(() => pairing.dispose());

  const collabKey = await generateE2EKey();
  const ownerKey = await generateE2EKey();

  const makeCommit = (pairingId: string, cPub: string) => {
    const nonceC = randomBytes(32);
    const commit = computeSasCommit({
      deviceId,
      pairingId,
      clientPub: Buffer.from(cPub, "base64url"),
      nonceC,
    });
    return {
      nonceC: Buffer.from(nonceC).toString("base64url"),
      commit: Buffer.from(commit).toString("base64url"),
    };
  };

  // Collaborator fails twice -> collaborator bucket gets locked out.
  for (let i = 0; i < 2; i++) {
    const pid = `pair_collab_fail_${i}`;
    const { commit } = makeCommit(pid, collabKey.publicKey);
    pairing.pairingStart({
      profileId,
      deviceId,
      devicePubKeyBase64Url: deviceKey.publicKey,
      pairingId: pid,
      clientPubKeyBase64Url: collabKey.publicKey,
      clientLabel: "Bob Browser",
      commitBase64Url: commit,
      role: "collaborator",
      shareId: "dsh_dos",
      requesterUserId: "usr_bob",
      requesterDisplayName: "Bob",
      requesterEmail: "bob@example.test",
    });
    pairing.resolvePairing({ profileId, pairingId: pid, decision: "reject" });
  }

  // Collaborator is now rate-limited...
  const blocked = makeCommit("pair_collab_blocked", collabKey.publicKey);
  assert.throws(
    () =>
      pairing.pairingStart({
        profileId,
        deviceId,
        devicePubKeyBase64Url: deviceKey.publicKey,
        pairingId: "pair_collab_blocked",
        clientPubKeyBase64Url: collabKey.publicKey,
        clientLabel: "Bob Browser",
        commitBase64Url: blocked.commit,
        role: "collaborator",
        shareId: "dsh_dos",
        requesterUserId: "usr_bob",
      }),
    (err: unknown) => err instanceof MeshCallError && err.details?.reason === "pairing_rate_limited",
  );

  // ...while the device OWNER is NOT locked out and can pair cleanly!
  const ownerPair = makeCommit("pair_owner_ok", ownerKey.publicKey);
  pairing.pairingStart({
    profileId,
    deviceId,
    devicePubKeyBase64Url: deviceKey.publicKey,
    pairingId: "pair_owner_ok",
    clientPubKeyBase64Url: ownerKey.publicKey,
    clientLabel: "Alice iPad",
    commitBase64Url: ownerPair.commit,
  });
  pairing.resolvePairing({ profileId, pairingId: "pair_owner_ok", decision: "allow" });
  pairing.pairingReveal({ profileId, pairingId: "pair_owner_ok", nonceCBase64Url: ownerPair.nonceC });
  const ownerApproved = pairing.resolvePairing({ profileId, pairingId: "pair_owner_ok", decision: "approve" });
  assert.equal(ownerApproved.paired_client?.role, "owner");

  // Another collaborator share can pair & approve, storing collaborator metadata in StateDb.
  const c2 = makeCommit("pair_collab_ok", collabKey.publicKey);
  pairing.pairingStart({
    profileId,
    deviceId,
    devicePubKeyBase64Url: deviceKey.publicKey,
    pairingId: "pair_collab_ok",
    clientPubKeyBase64Url: collabKey.publicKey,
    clientLabel: "Carol Safari",
    platform: "web",
    commitBase64Url: c2.commit,
    role: "collaborator",
    shareId: "dsh_carol",
    requesterUserId: "usr_carol",
    requesterDisplayName: "Carol",
    requesterEmail: "carol@example.test",
  });
  const listed = pairing.listPairings(profileId);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]?.role, "collaborator");
  assert.equal(listed[0]?.requester_display_name, "Carol");
  assert.equal(listed[0]?.requester_email, "carol@example.test");

  pairing.resolvePairing({ profileId, pairingId: "pair_collab_ok", decision: "allow" });
  pairing.pairingReveal({ profileId, pairingId: "pair_collab_ok", nonceCBase64Url: c2.nonceC });
  const collabApproved = pairing.resolvePairing({ profileId, pairingId: "pair_collab_ok", decision: "approve" });
  assert.equal(collabApproved.paired_client?.role, "collaborator");
  assert.equal(collabApproved.paired_client?.shareId, "dsh_carol");
  assert.equal(collabApproved.paired_client?.userId, "usr_carol");
  assert.equal(collabApproved.paired_client?.userDisplayName, "Carol");
});

test("DeviceAdmin/revoke_collaborator_clients forwards shrink-only revocation and PreviewsService blocks public previews for collaborators", async (t) => {
  const { stateDb, dir, profileId, deviceId, deviceKey } = await makeStateDb(t, "encrypted");
  const pairing = new SasPairingManager({ stateDb, enableExpiryTimers: false });
  t.after(() => pairing.dispose());
  const gate = new DeviceGate({ stateDb });
  t.after(() => gate.dispose());

  const collabKey = await generateE2EKey();
  stateDb.upsertPairedClient({
    profileId,
    clientPubKey: collabKey.publicKey,
    clientLabel: "Bob",
    role: "collaborator",
    shareId: "dsh_admin_1",
    userId: "usr_bob",
  });

  const admin = new DeviceAdminService({
    pairing,
    controller: {
      getActiveProfile: () => ({
        profileId,
        deviceId,
        deviceName: "Alice Mac",
        mode: "encrypted",
        devicePublicKey: deviceKey.publicKey,
      }),
      renameDevice() {},
      closeTunnelSessions: (input) => (input.tunnelId ? gate.closeTunnel(input.tunnelId) : 0),
      revokeCollaboratorClients: (input) => gate.revokeCollaboratorClients(profileId, input),
      checkUpdate: () => ({
        current_version: "3.0.0",
        latest_version: null,
        update_available: false,
        checked_at: new Date().toISOString(),
        release_url: null,
      }),
    },
  });

  const res = await admin.revoke_collaborator_clients(
    "dsh_admin_1",
    "usr_bob",
    ["tun_gone"],
    makeRpcContext({ service: "aa.v3.DeviceAdmin", method: "revoke_collaborator_clients" }),
  );
  assert.equal(res.revoked_clients, 1);
  assert.equal(stateDb.getPairedClient(profileId, collabKey.publicKey), null);

  // DeviceService.watch filters out `paired_clients_updated` for collaborators while delivering to owner.
  const devSvc = new DeviceService({ stateDb, dataDir: dir });
  const collabAbort = new AbortController();
  const collabEvents: string[] = [];
  const collabWatch = (async () => {
    for await (const ev of devSvc.watch(
      makeRpcContext({
        service: "aa.v3.Device",
        method: "watch",
        tunnel: { id: "tun_w", principal: "share:dsh_1/user:usr_bob/client:web", scopes: [], sealed: false },
        signal: collabAbort.signal,
      }),
    )) {
      collabEvents.push(ev.type);
      if (ev.type === "settings_updated") collabAbort.abort();
    }
  })();

  await new Promise((r) => setTimeout(r, 20));
  devSvc.notifyPairedClientsChanged();
  await new Promise((r) => setTimeout(r, 20));
  devSvc.notifySettingsChanged();
  await collabWatch;
  assert.deepEqual(collabEvents, ["snapshot", "settings_updated"]);

  // PreviewsService blocks `visibility: "public"` for collaborators on both open & update.
  const openedVisibilities: string[] = [];
  const fakePreviews = {
    list: () => [],
    open: async (input: { visibility?: string }) => {
      openedVisibilities.push(input.visibility ?? "private");
      return {
        preview_id: "prv_1",
        url: "https://prv.aa-preview.test",
        subdomain: "prv",
        local_host: "127.0.0.1",
        local_port: 3000,
        visibility: "private" as const,
        status: "active" as const,
        title: null,
        created_at: new Date().toISOString(),
        expires_at: new Date().toISOString(),
      };
    },
    update: async () => {
      throw new Error("should not reach update for public visibility");
    },
    close: async () => {},
    subscribe: () => () => {},
  };
  const previewsSvc = new PreviewsService({
    previews: fakePreviews as never,
    resolveCaller: () => ({
      surface: "remote",
      kind: "remote_plain_client",
      clientId: "principal:share:dsh_1/user:usr_bob/client:web",
      role: "collaborator",
      shareId: "dsh_1",
      userId: "usr_bob",
    }),
  });
  await assert.rejects(
    () =>
      previewsSvc.open(
        3000,
        undefined,
        "public",
        undefined,
        undefined,
        makeRpcContext({ service: "aa.v3.Previews", method: "open" }),
      ),
    (err: unknown) => err instanceof MeshCallError && err.details?.reason === "collaborator_forbidden",
  );
  await assert.rejects(
    () =>
      previewsSvc.update(
        "prv_1",
        "public",
        undefined,
        makeRpcContext({ service: "aa.v3.Previews", method: "update" }),
      ),
    (err: unknown) => err instanceof MeshCallError && err.details?.reason === "collaborator_forbidden",
  );
  // Omitted visibility for collaborator is forced to "private".
  await previewsSvc.open(
    3000,
    undefined,
    undefined,
    undefined,
    undefined,
    makeRpcContext({ service: "aa.v3.Previews", method: "open" }),
  );
  assert.deepEqual(openedVisibilities, ["private"]);
});

test("COLLABORATOR_ALLOWED_METHODS references only real registered RPC methods and mirrors server-v3 1:1", () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const connectorRoot = path.resolve(testDir, "..", "..");
  const repoRoot = path.resolve(connectorRoot, "..");

  // 1. Collect every real method name from generated connector contract + live AAP MeshCall services.
  const contract = JSON.parse(
    readFileSync(path.join(connectorRoot, "generated/aa-v3-connector.meshcall.json"), "utf8"),
  ) as { services: Array<{ name: string; methods: Array<{ name: string }> }> };
  const realMethods = new Map<string, Set<string>>();
  for (const svc of contract.services) {
    realMethods.set(svc.name, new Set(svc.methods.map((m) => m.name)));
  }
  const [aapAgentsSvc, aapSessionsSvc] = createAapMeshServices({} as unknown as AapHandler);
  for (const svcObj of [aapAgentsSvc, aapSessionsSvc]) {
    const entry = contractEntry(svcObj) as { name: string; methods: Array<{ name: string }> };
    realMethods.set(entry.name, new Set(entry.methods.map((m) => m.name)));
  }

  for (const [svcName, allowedMethods] of COLLABORATOR_ALLOWED_METHODS.entries()) {
    const actual = realMethods.get(svcName);
    assert.ok(actual, `collaborator allowlist references unknown service: ${svcName}`);
    for (const method of allowedMethods) {
      if (method === "*") continue;
      assert.ok(
        actual.has(method),
        `collaborator allowlist contains nonexistent method ${svcName}/${method} (actual: ${[...actual].sort().join(", ")})`,
      );
    }
  }

  // Spot-check critical conversation methods are allowed while hard delete stays denied.
  const sessionMethods = COLLABORATOR_ALLOWED_METHODS.get("aap.v1.Sessions")!;
  for (const m of ["watch", "create", "rename", "fork", "rewind", "run_action", "set_selections", "send", "interact"]) {
    assert.ok(sessionMethods.has(m), `expected aap.v1.Sessions/${m} to be allowed for collaborators`);
  }
  assert.equal(sessionMethods.has("delete"), false, "aap.v1.Sessions/delete must stay owner-only");

  // 2. Assert 1:1 parity with shared SSOT contract (`contracts/aa-v3/collaborator-acl.json`).
  const aclContract = JSON.parse(
    readFileSync(path.join(repoRoot, "contracts/aa-v3/collaborator-acl.json"), "utf8"),
  ) as {
    schema_version: number;
    contract: string;
    service_methods: Record<string, string[]>;
    forbidden_services: string[];
    forbidden_methods: Record<string, string[]>;
  };
  assert.equal(aclContract.schema_version, 1);
  assert.equal(aclContract.contract, "aa-v3/collaborator-acl");
  assert.deepEqual(Object.keys(aclContract.service_methods).sort(), [...COLLABORATOR_ALLOWED_METHODS.keys()].sort());
  for (const [svcName, connMethods] of COLLABORATOR_ALLOWED_METHODS.entries()) {
    assert.deepEqual(
      [...(aclContract.service_methods[svcName] ?? [])].sort(),
      [...connMethods].sort(),
      `contracts/aa-v3/collaborator-acl.json vs connector-v3 allowlist mismatch for ${svcName}`,
    );
  }
  for (const forbiddenSvc of aclContract.forbidden_services) {
    assert.equal(
      COLLABORATOR_ALLOWED_METHODS.has(forbiddenSvc),
      false,
      `forbidden service ${forbiddenSvc} must not appear in COLLABORATOR_ALLOWED_METHODS`,
    );
  }
  for (const [svcName, deniedMethods] of Object.entries(aclContract.forbidden_methods)) {
    const allowed = COLLABORATOR_ALLOWED_METHODS.get(svcName) ?? new Set<string>();
    for (const denied of deniedMethods) {
      assert.equal(
        allowed.has(denied),
        false,
        `forbidden method ${svcName}/${denied} must not appear in COLLABORATOR_ALLOWED_METHODS`,
      );
    }
  }
});
