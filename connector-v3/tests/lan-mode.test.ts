import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { Mesh, MeshCallError, PermissionDeniedError, Router, UnauthenticatedError } from "meshcall";

import { ConnectorHost } from "../src/host/connector-host.js";
import type { CallerIdentity } from "../src/common/caller.js";
import { computeSasCode, computeSasCommit, formatSasCode, normalizeSasCode } from "../src/common/crockford.js";
import { DeviceService } from "../src/services/device-service.js";
import { StateDb } from "../src/storage/state-db.js";
import {
  buildAdvertisedEndpoints,
  computeLanTunnelProof,
  DEFAULT_LAN_SETTINGS,
  encodeLanPairingUri,
  generateX25519KeypairSync,
  inspectNetworkInterfaces,
  LAN_HOP_METADATA_KEY,
  lanHttpJsonRequest,
  LanPeerPool,
  parseEndpointString,
  parseLanPairingUri,
  probeLanEndpoints,
  verifyLanTunnelProof,
} from "../src/runtime/lan/index.js";

function makeTempDir(t: TestContext): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aa-v3-lan-"));
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  });
  return dir;
}

async function startTestHost(t: TestContext, name: string): Promise<ConnectorHost> {
  const dir = makeTempDir(t);
  const host = new ConnectorHost({
    dataDir: dir,
    deviceName: name,
    skipLock: true,
    port: 0,
    mcpPort: 0,
    enablePresence: false,
    lanOptions: { disableMdns: true, allowPortFallback: true },
  });
  await host.start();
  t.after(async () => {
    await host.stop();
  });
  return host;
}

async function openNoiseIkLanMesh(options: {
  port: number;
  hostDeviceId: string;
  hostPubKey: string;
  clientKeys: { publicKey: string; privateKey: string };
}): Promise<{ mesh: Mesh; tunnelId: string }> {
  const timestampMs = Date.now();
  const nonce = randomBytes(16).toString("base64url");
  const proof = computeLanTunnelProof({
    privateKeyBase64Url: options.clientKeys.privateKey,
    peerPublicKeyBase64Url: options.hostPubKey,
    deviceId: options.hostDeviceId,
    clientPubKeyBase64Url: options.clientKeys.publicKey,
    timestampMs,
    nonce,
  });
  const openRes = await lanHttpJsonRequest<{
    tunnel_id: string;
    credential: string;
    ws_path?: string;
    error?: string;
  }>({
    host: "127.0.0.1",
    port: options.port,
    method: "POST",
    path: "/lan/tunnel/open",
    body: {
      client_pub: options.clientKeys.publicKey,
      timestamp_ms: timestampMs,
      nonce,
      proof,
    },
  });
  assert.equal(openRes.status, 200, `expected 200 opening LAN tunnel, got ${openRes.status}: ${JSON.stringify(openRes.body)}`);
  assert.ok(openRes.body.credential.startsWith("mtun_"));
  const mesh = await Mesh.connect(new Router(`ws://127.0.0.1:${options.port}${openRes.body.ws_path ?? "/mesh"}`), {
    tunnel: openRes.body.credential,
    e2eKey: options.hostPubKey,
    e2eIdentity: {
      privateKey: options.clientKeys.privateKey,
      instanceId: options.hostDeviceId,
    },
    retry: false,
  });
  return { mesh, tunnelId: openRes.body.tunnel_id };
}

test("LAN tunnel proof matches cross-platform golden vectors", () => {
  const vectorsPath = path.resolve(process.cwd(), "..", "contracts", "aa-v3", "lan-tunnel-proof-vectors.json");
  const raw = JSON.parse(readFileSync(vectorsPath, "utf8")) as {
    vectors: Array<{
      name: string;
      host_private_key: string;
      host_public_key: string;
      client_private_key: string;
      client_public_key: string;
      device_id: string;
      timestamp_ms: number;
      nonce: string;
      expected_proof: string;
    }>;
  };
  assert.ok(raw.vectors.length >= 1);
  for (const v of raw.vectors) {
    const proofFromClient = computeLanTunnelProof({
      privateKeyBase64Url: v.client_private_key,
      peerPublicKeyBase64Url: v.host_public_key,
      deviceId: v.device_id,
      clientPubKeyBase64Url: v.client_public_key,
      timestampMs: v.timestamp_ms,
      nonce: v.nonce,
    });
    assert.equal(proofFromClient, v.expected_proof, `vector ${v.name} client proof`);
    assert.equal(
      verifyLanTunnelProof({
        privateKeyBase64Url: v.host_private_key,
        peerPublicKeyBase64Url: v.client_public_key,
        deviceId: v.device_id,
        clientPubKeyBase64Url: v.client_public_key,
        timestampMs: v.timestamp_ms,
        nonce: v.nonce,
        proof: v.expected_proof,
      }),
      true,
      `vector ${v.name} host verify`,
    );
    assert.equal(
      verifyLanTunnelProof({
        privateKeyBase64Url: v.host_private_key,
        peerPublicKeyBase64Url: v.client_public_key,
        deviceId: v.device_id,
        clientPubKeyBase64Url: v.client_public_key,
        timestampMs: v.timestamp_ms + 1,
        nonce: v.nonce,
        proof: v.expected_proof,
      }),
      false,
    );
  }
});

test("LAN pairing URI encode/parse preserves multi-endpoints, custom ports, IPv6, and token", () => {
  const keys = generateX25519KeypairSync();
  const uri = encodeLanPairingUri({
    version: 1,
    deviceId: "550e8400-e29b-41d4-a716-446655440000",
    e2ePublicKey: keys.publicKey,
    port: 17420,
    endpoints: [
      { host: "192.168.1.42", port: 17420, kind: "lan" },
      { host: "100.88.1.9", port: 17420, kind: "vpn" },
      { host: "gpu.tailnet.ts.net", port: 27420, kind: "custom" },
      { host: "fd7a:115c:a1e0::1", port: 17420, kind: "vpn" },
    ],
    deviceName: "Studio Mac",
    deviceColor: "emerald",
    pairToken: "tok_secret_123456",
  });
  const parsed = parseLanPairingUri(uri);
  assert.ok(parsed);
  assert.equal(parsed.deviceId, "550e8400-e29b-41d4-a716-446655440000");
  assert.equal(parsed.e2ePublicKey, keys.publicKey);
  assert.equal(parsed.port, 17420);
  assert.equal(parsed.deviceName, "Studio Mac");
  assert.equal(parsed.deviceColor, "emerald");
  assert.equal(parsed.pairToken, "tok_secret_123456");
  assert.equal(parsed.endpoints.length, 4);
  assert.deepEqual(
    parsed.endpoints.map((e) => `${e.host}:${e.port}`),
    ["192.168.1.42:17420", "100.88.1.9:17420", "gpu.tailnet.ts.net:27420", "fd7a:115c:a1e0::1:17420"],
  );
  assert.deepEqual(parseEndpointString("http://100.88.1.9:19000/lan/hello"), {
    host: "100.88.1.9",
    port: 19000,
    kind: "custom",
  });
});

test("Network interface classifier preserves VPN/Tailscale overlays and excludes Docker/loopback/link-local", () => {
  const ifaces = inspectNetworkInterfaces({
    lo0: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: true, cidr: "127.0.0.1/8" }],
    en0: [
      { address: "192.168.1.42", netmask: "255.255.255.0", family: "IPv4", mac: "aa:bb:cc:dd:ee:ff", internal: false, cidr: "192.168.1.42/24" },
      { address: "fe80::1", netmask: "ffff:ffff:ffff:ffff::", family: "IPv6", mac: "aa:bb:cc:dd:ee:ff", internal: false, cidr: "fe80::1/64", scopeid: 4 },
    ],
    utun4: [{ address: "100.88.1.9", netmask: "255.255.255.255", family: "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: "100.88.1.9/32" }],
    zt0: [{ address: "10.147.20.5", netmask: "255.255.255.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: "10.147.20.5/24" }],
    docker0: [{ address: "172.17.0.1", netmask: "255.255.0.0", family: "IPv4", mac: "02:42:ac:11:00:01", internal: false, cidr: "172.17.0.1/16" }],
    bridge100: [{ address: "192.168.64.1", netmask: "255.255.255.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: "192.168.64.1/24" }],
    en5: [{ address: "169.254.10.2", netmask: "255.255.0.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: "169.254.10.2/16" }],
  });

  const byAddr = new Map(ifaces.map((i) => [i.address, i]));
  assert.equal(byAddr.has("127.0.0.1"), false);
  assert.equal(byAddr.has("fe80::1"), false);
  assert.equal(byAddr.has("169.254.10.2"), false);
  assert.equal(byAddr.get("192.168.1.42")?.kind, "lan");
  assert.equal(byAddr.get("192.168.1.42")?.default_included, true);
  assert.equal(byAddr.get("100.88.1.9")?.kind, "vpn");
  assert.equal(byAddr.get("100.88.1.9")?.default_included, true);
  assert.equal(byAddr.get("10.147.20.5")?.kind, "vpn");
  assert.equal(byAddr.get("10.147.20.5")?.default_included, true);
  assert.equal(byAddr.get("172.17.0.1")?.kind, "virtual_bridge");
  assert.equal(byAddr.get("172.17.0.1")?.default_included, false);
  assert.equal(byAddr.get("192.168.64.1")?.default_included, false);

  const advertised = buildAdvertisedEndpoints(
    { ...DEFAULT_LAN_SETTINGS, enabled: true, customEndpoints: ["mac.tail.ts.net:17420"], mdnsEnabled: true },
    17420,
    ifaces,
    "studio-mac",
  );
  assert.deepEqual(
    advertised.map((e) => `${e.kind}:${e.host}`),
    ["custom:mac.tail.ts.net", "lan:192.168.1.42", "vpn:100.88.1.9", "vpn:10.147.20.5", "mdns:studio-mac.local"],
  );
});

test("LAN Gateway QR + SAS pairing, tunnel proof checks, and LanMesh permission isolation", async (t) => {
  const host = await startTestHost(t, "Offline Mac");
  // Enable LAN service while NOT logged into any cloud account!
  const status = await host.updateLanSettings({ enabled: true, port: 0, mdnsEnabled: false });
  assert.equal(status.running, true);
  assert.ok(status.actual_port && status.actual_port > 0);
  const port = status.actual_port;

  // 1. /lan/hello returns minimal public info (zero account info)
  const helloRes = await lanHttpJsonRequest<{
    protocol_version: number;
    device_id: string;
    device_name: string;
    e2e_public_key: string;
  }>({ host: "127.0.0.1", port, method: "GET", path: "/lan/hello" });
  assert.equal(helloRes.status, 200);
  assert.equal(helloRes.body.protocol_version, 1);
  assert.equal(helloRes.body.device_id, status.device_id);
  assert.equal(helloRes.body.e2e_public_key, status.e2e_public_key);

  // 2. Unpaired client cannot open a tunnel
  const phoneKeys = generateX25519KeypairSync();
  const badOpen = await lanHttpJsonRequest<{ error: string }>({
    host: "127.0.0.1",
    port,
    method: "POST",
    path: "/lan/tunnel/open",
    body: {
      client_pub: phoneKeys.publicKey,
      timestamp_ms: Date.now(),
      nonce: randomBytes(16).toString("base64url"),
      proof: computeLanTunnelProof({
        privateKeyBase64Url: phoneKeys.privateKey,
        peerPublicKeyBase64Url: status.e2e_public_key,
        deviceId: status.device_id,
        clientPubKeyBase64Url: phoneKeys.publicKey,
        timestampMs: Date.now(),
        nonce: "0123456789abcdef",
      }),
    },
  });
  assert.equal(badOpen.status, 403);
  assert.equal(badOpen.body.error, "client_not_paired");

  // 3. Pair via single-use QR token — succeeds once, second reuse rejected!
  const qr = host.createLanPairingQr(120);
  const parsedQr = parseLanPairingUri(qr.uri);
  assert.ok(parsedQr?.pairToken);
  const pairOk = await lanHttpJsonRequest<{ status: string }>({
    host: "127.0.0.1",
    port,
    method: "POST",
    path: "/lan/pair/start",
    body: {
      pairing_id: `qr_${randomUUID()}`,
      client_pub: phoneKeys.publicKey,
      client_label: "iPhone 17 Pro",
      platform: "ios",
      pair_token: parsedQr.pairToken,
    },
  });
  assert.equal(pairOk.status, 200);
  assert.equal(pairOk.body.status, "approved");

  const pairReuse = await lanHttpJsonRequest<{ error: string }>({
    host: "127.0.0.1",
    port,
    method: "POST",
    path: "/lan/pair/start",
    body: {
      pairing_id: `qr_${randomUUID()}`,
      client_pub: generateX25519KeypairSync().publicKey,
      client_label: "Attacker",
      pair_token: parsedQr.pairToken,
    },
  });
  assert.equal(pairReuse.status, 403);
  assert.equal(pairReuse.body.error, "invalid_pair_token");

  // 4. Skewed timestamp & replayed nonce rejected cleanly
  const skewRes = await lanHttpJsonRequest<{ error: string; server_time_ms?: number }>({
    host: "127.0.0.1",
    port,
    method: "POST",
    path: "/lan/tunnel/open",
    body: {
      client_pub: phoneKeys.publicKey,
      timestamp_ms: Date.now() - 10 * 60_000,
      nonce: randomBytes(16).toString("base64url"),
      proof: randomBytes(32).toString("base64url"),
    },
  });
  assert.equal(skewRes.status, 401);
  assert.equal(skewRes.body.error, "timestamp_skew");
  assert.equal(typeof skewRes.body.server_time_ms, "number");

  // 5. Open sealed Noise_IK tunnel over WS /mesh and verify LanMesh permission surface
  const { mesh: phoneMesh } = await openNoiseIkLanMesh({
    port,
    hostDeviceId: status.device_id,
    hostPubKey: status.e2e_public_key,
    clientKeys: phoneKeys,
  });
  t.after(async () => {
    await phoneMesh.close().catch(() => undefined);
  });

  // Allowed: Device/info (returns LAN device_id, mode="encrypted", allow_cloud_mcp=false)
  const info = await phoneMesh.unary<Record<string, never>, { device_id: string; mode: string; allow_cloud_mcp: boolean }>(
    "aa.v3.Device",
    "info",
    {},
    { instance: status.device_id },
  );
  assert.equal(info.device_id, status.device_id);
  assert.equal(info.mode, "encrypted");
  assert.equal(info.allow_cloud_mcp, false);

  // Allowed: Agents/list & Terminals/list
  const terms = await phoneMesh.unary<Record<string, never>, { terminals: unknown[] }>(
    "aa.v3.Terminals",
    "list",
    {},
    { instance: status.device_id },
  );
  assert.ok(Array.isArray(terms.terminals));

  // FORBIDDEN: LocalAdmin (not mounted on LanRouter)
  await assert.rejects(
    () => phoneMesh.unary("aa.v3.LocalAdmin", "status", {}, { instance: status.device_id }),
    (err: unknown) => err instanceof MeshCallError,
  );

  // FORBIDDEN: Previews (cloud FRP not mounted on LanRouter)
  await assert.rejects(
    () => phoneMesh.unary("aa.v3.Previews", "list", {}, { instance: status.device_id }),
    (err: unknown) => err instanceof MeshCallError,
  );

  // FORBIDDEN: Cloud Drive push/fetch & cloud paired client ops on LanMesh
  const forbiddenDeviceCalls: Array<[string, Record<string, unknown>]> = [
    ["fetch_drive_file", { download_url: "https://example.com/file.bin", filename: "file.bin" }],
    ["push_drive_file", { file_path: "/tmp/file.bin", upload_url: "https://example.com/upload" }],
    ["list_paired_clients", {}],
    ["revoke_paired_client", { client_pub_key: phoneKeys.publicKey }],
  ];
  for (const [method, payload] of forbiddenDeviceCalls) {
    await assert.rejects(
      () => phoneMesh.unary("aa.v3.Device", method, payload, { instance: status.device_id }),
      (err: unknown) =>
        err instanceof PermissionDeniedError &&
        (err.details as { reason?: string } | null)?.reason === "lan_scope_forbidden",
      `LanMesh must forbid aa.v3.Device/${method}`,
    );
  }

  // 6. Manual Commit-Reveal SAS pairing works while completely logged out of cloud!
  const manualKeys = generateX25519KeypairSync();
  const sasPairingId = `sas_${randomUUID()}`;
  const nonceC = randomBytes(32);
  const commit = Buffer.from(
    computeSasCommit({
      deviceId: status.device_id,
      pairingId: sasPairingId,
      clientPub: Buffer.from(manualKeys.publicKey, "base64url"),
      nonceC,
    }),
  ).toString("base64url");

  const sasStart = await lanHttpJsonRequest<{ status: string }>({
    host: "127.0.0.1",
    port,
    method: "POST",
    path: "/lan/pair/start",
    body: {
      pairing_id: sasPairingId,
      client_pub: manualKeys.publicKey,
      client_label: "Android Tablet",
      platform: "android",
      commit,
    },
  });
  assert.equal(sasStart.status, 200);
  assert.equal(sasStart.body.status, "awaiting_allow");
  assert.ok(host.listPairings(false).some((p) => p.pairing_id === sasPairingId));

  // Host clicks Allow
  host.resolvePairing({ pairingId: sasPairingId, decision: "allow" });
  const statusAfterAllow = await lanHttpJsonRequest<{ status: string; d_pub: string; nonce_d: string }>({
    host: "127.0.0.1",
    port,
    method: "POST",
    path: "/lan/pair/status",
    body: { pairing_id: sasPairingId },
  });
  assert.equal(statusAfterAllow.body.status, "pending_reveal");
  const expectedSas = formatSasCode(
    normalizeSasCode(
      computeSasCode({
        deviceId: status.device_id,
        pairingId: sasPairingId,
        clientPub: Buffer.from(manualKeys.publicKey, "base64url"),
        devicePub: Buffer.from(statusAfterAllow.body.d_pub, "base64url"),
        nonceC,
        nonceD: Buffer.from(statusAfterAllow.body.nonce_d, "base64url"),
      }),
    ),
  );

  // Client reveals nonce_c
  const revealRes = await lanHttpJsonRequest<{ status: string }>({
    host: "127.0.0.1",
    port,
    method: "POST",
    path: "/lan/pair/reveal",
    body: { pairing_id: sasPairingId, nonce_c: nonceC.toString("base64url") },
  });
  assert.equal(revealRes.body.status, "awaiting_approval");

  // Host approves with matching SAS code
  const approved = host.resolvePairing({
    pairingId: sasPairingId,
    decision: "approve",
    expectedSasCode: expectedSas,
  });
  assert.equal(approved.status, "approved");
  assert.equal(host.listLanPairedClients().length, 2);

  // 7. Revoking phone immediately blocks further calls on existing tunnel
  assert.equal(host.revokeLanPairedClient(phoneKeys.publicKey), true);
  await assert.rejects(
    () => phoneMesh.unary("aa.v3.Device", "info", {}, { instance: status.device_id }),
    (err: unknown) => err instanceof UnauthenticatedError || err instanceof MeshCallError,
  );
});

test("Strict 1-hop Jump Relay (Phone -> A -> B; blocks B -> C), bidirectional consent, and anti-detour", async (t) => {
  const hostA = await startTestHost(t, "Jump Mac A");
  const hostB = await startTestHost(t, "GPU Linux B");
  const hostC = await startTestHost(t, "Deep Server C");

  const stA = await hostA.updateLanSettings({ enabled: true, port: 0, mdnsEnabled: false, allowJumpRelay: false });
  const stB = await hostB.updateLanSettings({ enabled: true, port: 0, mdnsEnabled: false, allowJumpRelay: true, allowBeingRelayed: false });
  const stC = await hostC.updateLanSettings({ enabled: true, port: 0, mdnsEnabled: false, allowBeingRelayed: true });

  const portA = stA.actual_port!;
  const portB = stB.actual_port!;
  const portC = stC.actual_port!;

  // Anti-detour 1: Host A cannot add itself
  const qrA = hostA.createLanPairingQr(120);
  await assert.rejects(
    () => hostA.startLanPeerPairing({ uri: qrA.uri }),
    (err: unknown) => err instanceof MeshCallError && (err.details as { reason?: string } | null)?.reason === "cannot_add_self",
  );

  // Anti-detour 2: Host A cannot add a device already in caller's known_device_ids (e.g. cloud device list)
  const qrBBlocked = hostB.createLanPairingQr(120);
  await assert.rejects(
    () => hostA.startLanPeerPairing({ uri: qrBBlocked.uri, knownDeviceIds: [stB.device_id] }),
    (err: unknown) => err instanceof MeshCallError && (err.details as { reason?: string } | null)?.reason === "device_already_in_list",
  );

  // Pair A -> B (via QR token) and B -> C (via QR token, with B enabling relay for C!)
  const qrB = hostB.createLanPairingQr(120);
  const pairAB = await hostA.startLanPeerPairing({ uri: qrB.uri, allowRelay: false });
  assert.equal(pairAB.status, "approved");

  // Anti-detour 3: Host A cannot add B a second time
  const qrB2 = hostB.createLanPairingQr(120);
  await assert.rejects(
    () => hostA.startLanPeerPairing({ uri: qrB2.uri }),
    (err: unknown) => err instanceof MeshCallError && (err.details as { reason?: string } | null)?.reason === "device_already_in_list",
  );

  const qrC = hostC.createLanPairingQr(120);
  const pairBC = await hostB.startLanPeerPairing({ uri: qrC.uri, allowRelay: true });
  assert.equal(pairBC.status, "approved");

  // Pair Phone -> Host A
  const phoneKeys = generateX25519KeypairSync();
  const qrForPhone = hostA.createLanPairingQr(120);
  const phonePair = await lanHttpJsonRequest<{ status: string }>({
    host: "127.0.0.1",
    port: portA,
    method: "POST",
    path: "/lan/pair/start",
    body: {
      pairing_id: `ph_${randomUUID()}`,
      client_pub: phoneKeys.publicKey,
      client_label: "iPhone",
      platform: "ios",
      pair_token: qrForPhone.pair_token,
    },
  });
  assert.equal(phonePair.body.status, "approved");

  const { mesh: phoneMesh } = await openNoiseIkLanMesh({
    port: portA,
    hostDeviceId: stA.device_id,
    hostPubKey: stA.e2e_public_key,
    clientKeys: phoneKeys,
  });
  t.after(async () => {
    await phoneMesh.close().catch(() => undefined);
  });

  // 1. Jump relay disabled on A -> Phone sees empty peers & relay rejected
  const peersOff = await phoneMesh.unary<Record<string, never>, { peers: unknown[] }>(
    "aa.v3.Device",
    "lan_list_peers",
    {},
    { instance: stA.device_id },
  );
  assert.equal(peersOff.peers.length, 0);

  await assert.rejects(
    () =>
      phoneMesh.unary(
        "aa.v3.Device",
        "lan_relay_unary",
        { peer_device_id: stB.device_id, service: "aa.v3.Device", method: "info", payload: {} },
        { instance: stA.device_id },
      ),
    (err: unknown) => err instanceof PermissionDeniedError && (err.details as { reason?: string } | null)?.reason === "lan_relay_disabled",
  );

  // 2. Enable Jump Relay on A and on peer B, while B still has allowBeingRelayed = false -> B rejects!
  await hostA.updateLanSettings({ allowJumpRelay: true });
  hostA.updateLanPeer({ peerDeviceId: stB.device_id, allowRelay: true });

  const peersOn = await phoneMesh.unary<Record<string, never>, { peers: Array<{ peer_device_id: string; name: string; relay_host_name: string }> }>(
    "aa.v3.Device",
    "lan_list_peers",
    {},
    { instance: stA.device_id },
  );
  assert.equal(peersOn.peers.length, 1);
  assert.equal(peersOn.peers[0]!.peer_device_id, stB.device_id);
  assert.equal(peersOn.peers[0]!.relay_host_name, "Jump Mac A");

  await assert.rejects(
    () =>
      phoneMesh.unary(
        "aa.v3.Device",
        "lan_relay_unary",
        { peer_device_id: stB.device_id, service: "aa.v3.Device", method: "info", payload: {} },
        { instance: stA.device_id },
      ),
    (err: unknown) =>
      err instanceof PermissionDeniedError &&
      (err.details as { reason?: string } | null)?.reason === "lan_relay_not_permitted_by_target",
  );

  // 3. Enable allowBeingRelayed on B -> Phone -> A -> B succeeds (unary + stream)!
  await hostB.updateLanSettings({ allowBeingRelayed: true });

  const relayedInfo = await phoneMesh.unary<
    Record<string, unknown>,
    { payload: { device_id: string; device_name: string; mode: string } }
  >(
    "aa.v3.Device",
    "lan_relay_unary",
    { peer_device_id: stB.device_id, service: "aa.v3.Device", method: "info", payload: {} },
    { instance: stA.device_id },
  );
  assert.equal(relayedInfo.payload.device_id, stB.device_id);
  assert.equal(relayedInfo.payload.device_name, "GPU Linux B");
  assert.equal(relayedInfo.payload.mode, "encrypted");

  // Streaming relay: Device/watch on B via A
  const watchStream = phoneMesh.serverStream<
    Record<string, unknown>,
    { payload: { type: string; info?: { device_id: string } } }
  >(
    "aa.v3.Device",
    "lan_relay_stream",
    { peer_device_id: stB.device_id, service: "aa.v3.Device", method: "watch", payload: {} },
    { instance: stA.device_id },
  );
  const firstEvent = await watchStream.next();
  assert.equal(firstEvent.done, false);
  assert.equal(firstEvent.value.payload.type, "snapshot");
  assert.equal(firstEvent.value.payload.info?.device_id, stB.device_id);
  await watchStream.cancel();

  // 4. STRICT 1-HOP INVARIANT: Even though B has peer C (with allowRelay=true) and allowJumpRelay=true,
  // Phone CANNOT list or relay through B to reach C!
  await assert.rejects(
    () =>
      phoneMesh.unary(
        "aa.v3.Device",
        "lan_relay_unary",
        { peer_device_id: stB.device_id, service: "aa.v3.Device", method: "lan_list_peers", payload: {} },
        { instance: stA.device_id },
      ),
    (err: unknown) => err instanceof PermissionDeniedError && (err.details as { reason?: string } | null)?.reason === "lan_scope_forbidden",
  );
  await assert.rejects(
    () =>
      phoneMesh.unary(
        "aa.v3.Device",
        "lan_relay_unary",
        {
          peer_device_id: stB.device_id,
          service: "aa.v3.Device",
          method: "lan_relay_unary",
          payload: { peer_device_id: stC.device_id, service: "aa.v3.Device", method: "info", payload: {} },
        },
        { instance: stA.device_id },
      ),
    (err: unknown) => err instanceof PermissionDeniedError && (err.details as { reason?: string } | null)?.reason === "lan_scope_forbidden",
  );

  // 5. Direct B-side hop guard: calling B directly with `aa-lan-hop: 1` MUST also reject `lan_list_peers`!
  const directToBKeys = generateX25519KeypairSync();
  const qrBDirect = hostB.createLanPairingQr(120);
  await lanHttpJsonRequest({
    host: "127.0.0.1",
    port: portB,
    method: "POST",
    path: "/lan/pair/start",
    body: {
      pairing_id: `db_${randomUUID()}`,
      client_pub: directToBKeys.publicKey,
      client_label: "Direct Client",
      pair_token: qrBDirect.pair_token,
    },
  });
  const { mesh: meshB } = await openNoiseIkLanMesh({
    port: portB,
    hostDeviceId: stB.device_id,
    hostPubKey: stB.e2e_public_key,
    clientKeys: directToBKeys,
  });
  t.after(async () => {
    await meshB.close().catch(() => undefined);
  });

  // Direct hop=0 client on B CAN see B's peer C
  const bDirectPeers = await meshB.unary<Record<string, never>, { peers: Array<{ peer_device_id: string }> }>(
    "aa.v3.Device",
    "lan_list_peers",
    {},
    { instance: stB.device_id },
  );
  assert.equal(bDirectPeers.peers.length, 1);
  assert.equal(bDirectPeers.peers[0]!.peer_device_id, stC.device_id);

  // Same call tagged hop=1 MUST be rejected by B's DeviceGate with lan_relay_hop_limit!
  await assert.rejects(
    () =>
      meshB.unary(
        "aa.v3.Device",
        "lan_list_peers",
        {},
        { instance: stB.device_id, metadata: { [LAN_HOP_METADATA_KEY]: "1" } },
      ),
    (err: unknown) => err instanceof PermissionDeniedError && (err.details as { reason?: string } | null)?.reason === "lan_relay_hop_limit",
  );

  // 6. Happy Eyeballs prober: unreachable primary + mismatching decoy + genuine secondary -> wins cleanly!
  const probe = await probeLanEndpoints(
    [
      { host: "127.0.0.1", port: 1, kind: "lan" }, // unreachable
      { host: "127.0.0.1", port: portA, kind: "lan" }, // wrong device_id (host A instead of host C!)
      { host: "127.0.0.1", port: portC, kind: "vpn" }, // genuine host C
    ],
    {
      expectedDeviceId: stC.device_id,
      expectedE2EPublicKey: stC.e2e_public_key,
      staggerMs: 50,
      timeoutMs: 1500,
    },
  );
  assert.equal(probe.ok, true);
  if (probe.ok) {
    assert.equal(probe.endpoint.port, portC);
    assert.equal(probe.hello.device_id, stC.device_id);
  }
});

test("Default-ON single-switch Local Direct relay + owner-only Cloud Account relay + strict collaborator/MCP/LAN isolation", async (t) => {
  const hostA = await startTestHost(t, "Office Mac A");
  const hostB = await startTestHost(t, "Lab Linux B");
  const hostC = await startTestHost(t, "Inner GPU C");

  // Default LAN settings: enabled=false, allowJumpRelay=true, allowBeingRelayed=true
  assert.equal(hostA.getLanStatus().enabled, false);
  assert.equal(hostA.getLanStatus().allow_jump_relay, true);
  assert.equal(hostA.getLanStatus().allow_being_relayed, true);

  // Only turn on `enabled: true` — no extra relay toggles needed!
  const stA = await hostA.updateLanSettings({ enabled: true, port: 0, mdnsEnabled: false });
  const stB = await hostB.updateLanSettings({ enabled: true, port: 0, mdnsEnabled: false });
  const stC = await hostC.updateLanSettings({ enabled: true, port: 0, mdnsEnabled: false });

  // Pair A -> B and B -> C without specifying allowRelay -> defaults to true!
  const pairAB = await hostA.startLanPeerPairing({ uri: hostB.createLanPairingQr(120).uri });
  assert.equal(pairAB.status, "approved");
  assert.equal(pairAB.peer?.allow_relay, true);

  const pairBC = await hostB.startLanPeerPairing({ uri: hostC.createLanPairingQr(120).uri });
  assert.equal(pairBC.status, "approved");
  assert.equal(pairBC.peer?.allow_relay, true);

  // 1. Phone paired to A immediately sees & relays to B with zero extra switches, and CANNOT mutate lan_set_peer_relay!
  const phoneKeys = generateX25519KeypairSync();
  const phoneQr = hostA.createLanPairingQr(120);
  const phonePair = await lanHttpJsonRequest<{ status: string }>({
    host: "127.0.0.1",
    port: stA.actual_port!,
    method: "POST",
    path: "/lan/pair/start",
    body: {
      pairing_id: `def_${randomUUID()}`,
      client_pub: phoneKeys.publicKey,
      client_label: "iPhone",
      platform: "ios",
      pair_token: phoneQr.pair_token,
    },
  });
  assert.equal(phonePair.body.status, "approved");

  const { mesh: phoneMesh } = await openNoiseIkLanMesh({
    port: stA.actual_port!,
    hostDeviceId: stA.device_id,
    hostPubKey: stA.e2e_public_key,
    clientKeys: phoneKeys,
  });
  t.after(async () => {
    await phoneMesh.close().catch(() => undefined);
  });

  const phonePeers = await phoneMesh.unary<Record<string, never>, { peers: Array<{ peer_device_id: string; allow_relay?: boolean }> }>(
    "aa.v3.Device",
    "lan_list_peers",
    {},
    { instance: stA.device_id },
  );
  assert.equal(phonePeers.peers.length, 1);
  assert.equal(phonePeers.peers[0]!.peer_device_id, stB.device_id);
  assert.equal(phonePeers.peers[0]!.allow_relay, true);

  const phoneRelayedInfo = await phoneMesh.unary<Record<string, unknown>, { payload: { device_id: string; device_name: string } }>(
    "aa.v3.Device",
    "lan_relay_unary",
    { peer_device_id: stB.device_id, service: "aa.v3.Device", method: "info", payload: {} },
    { instance: stA.device_id },
  );
  assert.equal(phoneRelayedInfo.payload.device_id, stB.device_id);
  assert.equal(phoneRelayedInfo.payload.device_name, "Lab Linux B");

  // Unauthenticated LAN client MUST NOT mutate peer relay settings
  await assert.rejects(
    () =>
      phoneMesh.unary(
        "aa.v3.Device",
        "lan_set_peer_relay",
        { peer_device_id: stB.device_id, allow_relay: false },
        { instance: stA.device_id },
      ),
    (err: unknown) => err instanceof PermissionDeniedError && (err.details as { reason?: string } | null)?.reason === "lan_scope_forbidden",
  );

  // 2. Owner-only Cloud Account relay via DeviceService (remote owner allowed; collaborator & MCP strictly blocked; 2-hop still blocked!)
  const dir = makeTempDir(t);
  const stateDb = new StateDb(path.join(dir, "state.db"));
  t.after(() => stateDb.close());
  const pool = new LanPeerPool({
    stateDb,
    getClientIdentity: () => stateDb.getOrCreateLanClientIdentity(),
    getSelfDeviceIds: () => new Set([stateDb.getMachineId(), stateDb.getOrCreateLanIdentity().deviceId]),
    getSelfE2EPublicKey: () => stateDb.getOrCreateLanIdentity().e2ePublicKey,
    getSelfLanDeviceId: () => stateDb.getOrCreateLanIdentity().deviceId,
    getSelfDeviceName: () => "Cloud Jump Mac",
    getDefaultClientLabel: () => "Cloud Jump Mac",
  });
  t.after(async () => {
    await pool.dispose();
  });

  const pairCloudToB = await pool.startPairing({ uri: hostB.createLanPairingQr(120).uri });
  assert.equal(pairCloudToB.status, "approved");

  let activeCaller: CallerIdentity = {
    surface: "remote",
    kind: "remote_e2e_client",
    clientId: "e2e:owner-key",
    role: "owner",
  };
  const deviceService = new DeviceService({
    stateDb,
    dataDir: dir,
    deviceName: "Cloud Jump Mac",
    lanPeers: pool,
    resolveCaller: () => activeCaller,
  });
  const fakeCtx = {
    metadata: {},
    signal: new AbortController().signal,
  } as unknown as Parameters<DeviceService["lan_list_peers"]>[1];

  // Remote owner lists enabled peers & relays unary call to B (strictly 1-hop)
  const ownerPeers = await deviceService.lan_list_peers(undefined, fakeCtx);
  assert.equal(ownerPeers.peers.length, 1);
  assert.equal(ownerPeers.peers[0]!.peer_device_id, stB.device_id);
  assert.equal(ownerPeers.peers[0]!.allow_relay, true);

  const cloudRelayedB = await deviceService.lan_relay_unary(
    stB.device_id,
    "aa.v3.Device",
    "info",
    {},
    undefined,
    fakeCtx,
  );
  assert.equal(cloudRelayedB.payload.device_id, stB.device_id);
  assert.equal(cloudRelayedB.payload.device_name, "Lab Linux B");

  // Strict 1-hop over Cloud Account relay: B -> C is STILL blocked!
  await assert.rejects(
    () => deviceService.lan_relay_unary(stB.device_id, "aa.v3.Device", "lan_list_peers", {}, undefined, fakeCtx),
    (err: unknown) =>
      err instanceof MeshCallError &&
      err.code === "permission_denied" &&
      (err.details as { reason?: string } | null)?.reason === "lan_scope_forbidden",
  );

  // Remote owner toggles allow_relay = false -> disappears from default list, visible with include_disabled=true, and relay blocked!
  const toggledOff = await deviceService.lan_set_peer_relay(stB.device_id, false, fakeCtx);
  assert.equal(toggledOff.peer.allow_relay, false);
  assert.equal((await deviceService.lan_list_peers(undefined, fakeCtx)).peers.length, 0);
  const allIncludingDisabled = await deviceService.lan_list_peers(true, fakeCtx);
  assert.equal(allIncludingDisabled.peers.length, 1);
  assert.equal(allIncludingDisabled.peers[0]!.allow_relay, false);
  await assert.rejects(
    () => deviceService.lan_relay_unary(stB.device_id, "aa.v3.Device", "info", {}, undefined, fakeCtx),
    (err: unknown) =>
      err instanceof MeshCallError &&
      err.code === "permission_denied" &&
      (err.details as { reason?: string } | null)?.reason === "lan_relay_disabled",
  );

  // Re-enable via remote owner
  const toggledOn = await deviceService.lan_set_peer_relay(stB.device_id, true, fakeCtx);
  assert.equal(toggledOn.peer.allow_relay, true);

  // Remote COLLABORATOR is strictly blocked from listing, toggling, and relaying!
  activeCaller = {
    surface: "remote",
    kind: "remote_e2e_client",
    clientId: "e2e:collab-key",
    role: "collaborator",
    shareId: "share_1",
  };
  await assert.rejects(
    () => deviceService.lan_list_peers(undefined, fakeCtx),
    (err: unknown) =>
      err instanceof MeshCallError &&
      err.code === "permission_denied" &&
      (err.details as { reason?: string } | null)?.reason === "collaborator_forbidden",
  );
  await assert.rejects(
    () => deviceService.lan_set_peer_relay(stB.device_id, false, fakeCtx),
    (err: unknown) =>
      err instanceof MeshCallError &&
      err.code === "permission_denied" &&
      (err.details as { reason?: string } | null)?.reason === "collaborator_forbidden",
  );
  await assert.rejects(
    () => deviceService.lan_relay_unary(stB.device_id, "aa.v3.Device", "info", {}, undefined, fakeCtx),
    (err: unknown) =>
      err instanceof MeshCallError &&
      err.code === "permission_denied" &&
      (err.details as { reason?: string } | null)?.reason === "collaborator_forbidden",
  );

  // Cloud MCP is strictly blocked from listing, toggling, and relaying!
  activeCaller = {
    surface: "remote",
    kind: "mcp",
    clientId: "principal:mcp",
    role: "owner",
  };
  await assert.rejects(
    () => deviceService.lan_list_peers(undefined, fakeCtx),
    (err: unknown) =>
      err instanceof MeshCallError &&
      err.code === "permission_denied" &&
      (err.details as { reason?: string } | null)?.reason === "mcp_forbidden",
  );
  await assert.rejects(
    () => deviceService.lan_set_peer_relay(stB.device_id, false, fakeCtx),
    (err: unknown) =>
      err instanceof MeshCallError &&
      err.code === "permission_denied" &&
      (err.details as { reason?: string } | null)?.reason === "mcp_forbidden",
  );
  await assert.rejects(
    () => deviceService.lan_relay_unary(stB.device_id, "aa.v3.Device", "info", {}, undefined, fakeCtx),
    (err: unknown) =>
      err instanceof MeshCallError &&
      err.code === "permission_denied" &&
      (err.details as { reason?: string } | null)?.reason === "mcp_forbidden",
  );
});

async function startGatedLanProxy(
  t: TestContext,
  targetPort: number,
): Promise<{
  port: number;
  armUpgradeGate: () => { reached: Promise<void>; release: () => void };
}> {
  let gate: { resolveReached: () => void; releasePromise: Promise<void> } | null = null;
  const openSockets = new Set<net.Socket>();

  const server = http.createServer((req, res) => {
    const upstream = http.request(
      {
        host: "127.0.0.1",
        port: targetPort,
        method: req.method,
        path: req.url,
        headers: req.headers,
      },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers);
        upRes.pipe(res);
      },
    );
    upstream.on("error", () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(upstream);
  });

  server.on("upgrade", (req, clientSocket, head) => {
    const socket = clientSocket as net.Socket;
    openSockets.add(socket);
    socket.once("close", () => openSockets.delete(socket));

    const activeGate = gate;
    gate = null;
    void (async () => {
      if (activeGate) {
        activeGate.resolveReached();
        await activeGate.releasePromise;
      }
      if (socket.destroyed) return;
      const upstream = net.connect(targetPort, "127.0.0.1", () => {
        const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
          lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
        }
        upstream.write(`${lines.join("\r\n")}\r\n\r\n`);
        if (head.length > 0) upstream.write(head);
        upstream.pipe(socket);
        socket.pipe(upstream);
      });
      openSockets.add(upstream);
      upstream.once("close", () => openSockets.delete(upstream));
      upstream.on("error", () => socket.destroy());
      socket.on("error", () => upstream.destroy());
    })();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  t.after(async () => {
    for (const s of openSockets) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const addr = server.address();
  assert(addr && typeof addr === "object");

  return {
    port: addr.port,
    armUpgradeGate: () => {
      let resolveReached!: () => void;
      const reached = new Promise<void>((r) => {
        resolveReached = r;
      });
      let release!: () => void;
      const releasePromise = new Promise<void>((r) => {
        release = r;
      });
      gate = { resolveReached, releasePromise };
      return { reached, release };
    },
  };
}

test("LanPeerPool removePeer and dispose discard stale in-flight connections without writing back to SQLite or pool", { timeout: 20_000 }, async (t) => {
  const hostB = await startTestHost(t, "Target B");
  const stB = await hostB.updateLanSettings({ enabled: true, port: 0, mdnsEnabled: false });
  assert.ok(stB.actual_port);
  const proxy = await startGatedLanProxy(t, stB.actual_port);

  const makePool = () => {
    const dir = makeTempDir(t);
    const stateDb = new StateDb(path.join(dir, "state.db"));
    t.after(() => stateDb.close());
    const pool = new LanPeerPool({
      stateDb,
      getClientIdentity: () => stateDb.getOrCreateLanClientIdentity(),
      getSelfDeviceIds: () => new Set([stateDb.getMachineId(), stateDb.getOrCreateLanIdentity().deviceId]),
      getSelfE2EPublicKey: () => stateDb.getOrCreateLanIdentity().e2ePublicKey,
      getSelfLanDeviceId: () => stateDb.getOrCreateLanIdentity().deviceId,
      getSelfDeviceName: () => "Client A",
      getDefaultClientLabel: () => "Client A",
    });
    t.after(async () => {
      await pool.dispose();
    });
    return { stateDb, pool };
  };

  // Helper: pair directly against hostB, then point the persisted peer endpoint at our gated proxy.
  const pairViaProxy = async (pool: LanPeerPool, stateDb: StateDb) => {
    const qr = hostB.createLanPairingQr(120);
    const paired = await pool.startPairing({ uri: qr.uri });
    assert.equal(paired.status, "approved");
    const rec = stateDb.getLanPeer(stB.device_id)!;
    const proxyEp = { host: "127.0.0.1", port: proxy.port, kind: "custom" as const };
    stateDb.upsertLanPeer({
      ...rec,
      endpoints: [proxyEp],
      lastGoodEndpoint: `127.0.0.1:${proxy.port}`,
      pinnedEndpoint: `127.0.0.1:${proxy.port}`,
      lastConnectedAt: null,
    });
  };

  // 1. connect in-flight -> removePeer succeeds -> connect finishes -> persisted count stays 0 and pool count stays 0
  {
    const { stateDb, pool } = makePool();
    await pairViaProxy(pool, stateDb);

    const gate = proxy.armUpgradeGate();
    const connectPromise = pool.ensureConnection(stB.device_id);
    await gate.reached;

    const removed = await pool.removePeer(stB.device_id);
    assert.equal(removed, true);
    assert.equal(stateDb.listLanPeers().length, 0);

    gate.release();
    await assert.rejects(
      connectPromise,
      (err: unknown) => err instanceof MeshCallError && (err.details as { reason?: string } | null)?.reason === "lan_peer_stale",
    );

    assert.equal(stateDb.listLanPeers().length, 0, "stale in-flight connect must NOT re-insert removed peer");
    assert.equal(pool.listPeers().length, 0);
    const activeConnections = (pool as unknown as { connections: Map<string, unknown> }).connections;
    assert.equal(activeConnections.size, 0, "stale connection must NOT remain in active pool");
  }

  // 2. connect in-flight -> dispose runs -> connect finishes -> no stale write-back and pool stays empty
  {
    const { stateDb, pool } = makePool();
    await pairViaProxy(pool, stateDb);

    const gate = proxy.armUpgradeGate();
    const connectPromise = pool.ensureConnection(stB.device_id);
    await gate.reached;

    await pool.dispose();
    gate.release();
    await assert.rejects(
      connectPromise,
      (err: unknown) => err instanceof MeshCallError && (err.details as { reason?: string } | null)?.reason === "lan_peer_stale",
    );

    assert.equal(stateDb.getLanPeer(stB.device_id)?.lastConnectedAt, null, "disposed pool must NOT persist lastConnectedAt");
    const activeConnections = (pool as unknown as { connections: Map<string, unknown> }).connections;
    assert.equal(activeConnections.size, 0, "disposed pool must NOT hold newly established connection");
  }

  // 3. Stale task's finally block must NOT wipe a newer in-flight connection entry
  {
    const { stateDb, pool } = makePool();
    await pairViaProxy(pool, stateDb);

    const gate1 = proxy.armUpgradeGate();
    const firstConnect = pool.ensureConnection(stB.device_id);
    await gate1.reached;

    // Invalidate firstConnect and start a fresh secondConnect (also gated)
    await pool.disconnectPeer(stB.device_id);
    const gate2 = proxy.armUpgradeGate();
    const connectingMap = (pool as unknown as { connecting: Map<string, Promise<unknown>> }).connecting;
    const secondConnect = pool.ensureConnection(stB.device_id);
    const secondTaskInMap = connectingMap.get(stB.device_id);
    assert.ok(secondTaskInMap, "second connect must be tracked in connecting map");
    await gate2.reached;

    // Release stale firstConnect first -> its finally must NOT delete secondConnect from `connecting`
    gate1.release();
    await assert.rejects(firstConnect);
    assert.equal(connectingMap.get(stB.device_id), secondTaskInMap, "stale finally must not clear newer in-flight entry");

    gate2.release();
    const conn2 = await secondConnect;
    assert.equal(conn2.peerDeviceId, stB.device_id);
    assert.equal(pool.listPeers()[0]?.status, "online");
  }
});
