import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { LocalRouter, Mesh, MeshCallError, Router, type RpcContext } from "meshcall";
import { PassThrough } from "node:stream";
import { AcpAgentAdapter, AcpJsonRpcConnection } from "@anywhere-labs/aap-adapter-acp";

import { DEFAULT_APP_CHANNEL, resolveChannel } from "../src/common/channel.js";
import { computeProfileId } from "../src/common/paths.js";
import { CONNECTOR_VERSION } from "../src/common/version.js";
import { ConnectorHost } from "../src/host/connector-host.js";
import { AGENT_CATALOG } from "../src/runtime/agents/agent-catalog.js";
import type { AgentHandlerFactory } from "../src/runtime/agents/agent-process.js";
import { MultiAgentAapHub } from "../src/runtime/agents/multi-agent-aap-hub.js";
import { CacheDb } from "../src/storage/cache-db.js";
import {
  BUILTIN_AGENT_IDS,
  TELEMETRY_ANON_ID_REGEX,
  TELEMETRY_ENDPOINT_PATH,
  TELEMETRY_ERROR_CODES,
  TELEMETRY_FEATURES,
  TELEMETRY_FORBIDDEN_FIELDS,
  TELEMETRY_LATENCY_BUCKETS,
  TELEMETRY_MAX_COUNT_PER_EVENT,
  TELEMETRY_MAX_EVENTS_PER_BATCH,
  TELEMETRY_SCHEMA_VERSION,
  TELEMETRY_TURN_BUCKETS,
  TelemetryReporter,
  bucketLatencyMs,
  bucketTurnCount,
  classifyAgentInstallErrorCode,
  classifyRuntimeErrorCode,
  isTelemetryDisabledByEnv,
  normalizeAgentId,
  normalizeErrorCode,
  resolveTelemetryFormFactor,
  resolveTelemetryOsVersion,
  resolveTelemetryPlatform,
  type TelemetryBatchPayload,
} from "../src/runtime/telemetry/telemetry-reporter.js";
import { DeviceService, DeviceSettingsSchema } from "../src/services/device-service.js";
import { LocalAdminStatusSchema } from "../src/services/local-admin-service.js";
import { StateDb } from "../src/storage/state-db.js";
import { DeviceClient, LocalAdminClient } from "../generated/clients/index.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const CONTRACT_PATH = path.join(REPO_ROOT, "contracts", "aa-v3", "telemetry.json");

interface TelemetryContract {
  version: number;
  endpoint_path: string;
  default_enabled: boolean;
  max_events_per_batch: number;
  max_count_per_event: number;
  anon_id_pattern: string;
  builtin_agent_ids: string[];
  error_codes: string[];
  latency_buckets: string[];
  turn_buckets: string[];
  events: Record<string, { allowed_dims: Record<string, unknown> }>;
  forbidden_fields: string[];
  vectors: {
    agent_id_normalization: Array<{ input: string; expected: string }>;
    error_code_normalization: Array<{ input: string; expected: string }>;
    latency_buckets: Array<{ ms: number; expected: string }>;
    turn_buckets: Array<{ turns: number; expected: string }>;
    env_opt_out: Array<{ env: Record<string, string>; expected_disabled: boolean }>;
  };
}

function loadContract(): TelemetryContract {
  return JSON.parse(readFileSync(CONTRACT_PATH, "utf8")) as TelemetryContract;
}

function makeTempDir(t: test.TestContext, prefix = "aa-telemetry-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function collectObjectKeys(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) collectObjectKeys(item, out);
  } else if (value !== null && typeof value === "object") {
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      out.add(key.toLowerCase());
      collectObjectKeys(nested, out);
    }
  }
  return out;
}

function withCleanTelemetryEnv(t: test.TestContext, overrides: Record<string, string | undefined> = {}): void {
  const prevAa = process.env.AA_TELEMETRY;
  const prevDnt = process.env.DO_NOT_TRACK;
  delete process.env.AA_TELEMETRY;
  delete process.env.DO_NOT_TRACK;
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  t.after(() => {
    if (prevAa === undefined) delete process.env.AA_TELEMETRY;
    else process.env.AA_TELEMETRY = prevAa;
    if (prevDnt === undefined) delete process.env.DO_NOT_TRACK;
    else process.env.DO_NOT_TRACK = prevDnt;
  });
}

test("SSOT contract contracts/aa-v3/telemetry.json allowlists and deterministic vectors match 1:1", () => {
  const contract = loadContract();

  assert.equal(TELEMETRY_SCHEMA_VERSION, contract.version);
  assert.equal(TELEMETRY_ENDPOINT_PATH, contract.endpoint_path);
  assert.equal(TELEMETRY_MAX_EVENTS_PER_BATCH, contract.max_events_per_batch);
  assert.equal(TELEMETRY_MAX_COUNT_PER_EVENT, contract.max_count_per_event);
  assert.equal(TELEMETRY_ANON_ID_REGEX.source, contract.anon_id_pattern);
  assert.deepEqual([...BUILTIN_AGENT_IDS], contract.builtin_agent_ids);
  assert.deepEqual([...TELEMETRY_ERROR_CODES], contract.error_codes);
  assert.deepEqual([...TELEMETRY_LATENCY_BUCKETS], contract.latency_buckets);
  assert.deepEqual([...TELEMETRY_TURN_BUCKETS], contract.turn_buckets);
  assert.deepEqual([...TELEMETRY_FORBIDDEN_FIELDS], contract.forbidden_fields);
  assert.deepEqual(
    [...TELEMETRY_FEATURES],
    contract.events["feature.used"]?.allowed_dims.feature,
  );

  for (const vec of contract.vectors.agent_id_normalization) {
    assert.equal(normalizeAgentId(vec.input), vec.expected, `agent_id vector: ${JSON.stringify(vec.input)}`);
  }
  for (const vec of contract.vectors.error_code_normalization) {
    assert.equal(normalizeErrorCode(vec.input), vec.expected, `error_code vector: ${JSON.stringify(vec.input)}`);
  }
  for (const vec of contract.vectors.latency_buckets) {
    assert.equal(bucketLatencyMs(vec.ms), vec.expected, `latency vector: ${vec.ms}`);
  }
  for (const vec of contract.vectors.turn_buckets) {
    assert.equal(bucketTurnCount(vec.turns), vec.expected, `turn vector: ${vec.turns}`);
  }
  for (const vec of contract.vectors.env_opt_out) {
    assert.equal(
      isTelemetryDisabledByEnv(vec.env),
      vec.expected_disabled,
      `env_opt_out vector: ${JSON.stringify(vec.env)}`,
    );
  }
  // Additional opt-out value from contract: AA_TELEMETRY=no
  assert.equal(isTelemetryDisabledByEnv({ AA_TELEMETRY: "no" }), true);
  assert.equal(isTelemetryDisabledByEnv({ AA_TELEMETRY: "NO" }), true);
  assert.equal(isTelemetryDisabledByEnv({ DO_NOT_TRACK: "TRUE" }), true);

  // Platform / OS version / form factor coarse mapping helpers
  assert.equal(resolveTelemetryPlatform("darwin"), "macos");
  assert.equal(resolveTelemetryPlatform("linux"), "linux");
  assert.equal(resolveTelemetryPlatform("win32"), "windows");
  assert.equal(resolveTelemetryOsVersion("darwin", "24.3.0"), "macOS 15");
  assert.equal(resolveTelemetryOsVersion("darwin", "23.6.0"), "macOS 14");
  assert.equal(resolveTelemetryOsVersion("linux", "6.8.0-45-generic"), "Linux");
  assert.equal(resolveTelemetryOsVersion("win32", "10.0.22631"), "Windows 11");
  assert.equal(resolveTelemetryOsVersion("win32", "10.0.19045"), "Windows 10");
  assert.equal(resolveTelemetryFormFactor("darwin", {}), "desktop");
  assert.equal(resolveTelemetryFormFactor("win32", {}), "desktop");
  assert.equal(resolveTelemetryFormFactor("linux", {}), "server");
  assert.equal(resolveTelemetryFormFactor("linux", { DISPLAY: ":0" }), "desktop");
  assert.equal(resolveTelemetryFormFactor("linux", { WAYLAND_DISPLAY: "wayland-0" }), "desktop");

  // Runtime & install error classification never passes raw paths through
  assert.equal(classifyRuntimeErrorCode(new Error("/Users/alice/secret/repo failed")), "unknown");
  assert.equal(classifyRuntimeErrorCode({ code: "deadline_exceeded" }), "timeout");
  assert.equal(classifyRuntimeErrorCode({ details: { reason: "e2e_handshake_failed" } }), "e2e_handshake_failed");
  assert.equal(classifyAgentInstallErrorCode("brew install conflict", "cannot install formula"), "brew_conflict");
  assert.equal(classifyAgentInstallErrorCode("install failed", "npm ERR! code E404"), "npm_failed");
});

test("StateDb persists per-device telemetryEnabled (default true for legacy DBs) and rotates monthly UTC anon_id", (t) => {
  const dir = makeTempDir(t, "aa-telemetry-db-");
  const db1 = new StateDb(dir);
  const machineId = db1.getMachineId();

  // Default on fresh DB
  assert.equal(db1.getSettings().telemetryEnabled, true);

  // Simulate legacy DB settings row written by an older Connector without `telemetryEnabled`
  db1.setKv("settings", {
    idleSleepSeconds: 900,
    sortMode: "manual",
    defaultCwd: "/tmp/work",
    deviceName: "Legacy Box",
    deviceColor: "blue",
    allowMcp: true,
    allowLocalMcp: true,
  });
  db1.close();

  const db2 = new StateDb(dir);
  const legacyLoaded = db2.getSettings();
  assert.equal(legacyLoaded.telemetryEnabled, true, "legacy settings without telemetryEnabled default to true");
  assert.equal(legacyLoaded.sortMode, "manual");

  // Monthly rotating anon_id is independent of machine_id and stable within the same UTC month
  const decStart = new Date("2026-12-01T00:00:00.000Z");
  const decEnd = new Date("2026-12-31T23:59:59.999Z");
  const janStart = new Date("2027-01-01T00:00:00.000Z");

  const anonDec1 = db2.getOrRotateTelemetryAnonId(decStart);
  assert.match(anonDec1, TELEMETRY_ANON_ID_REGEX);
  assert.notEqual(anonDec1, machineId);
  assert.equal(db2.getOrRotateTelemetryAnonId(decEnd), anonDec1, "same UTC month reuses anon_id");

  // Toggle off and reopen to verify persistence of both telemetryEnabled and anon_id
  db2.updateSettings({ telemetryEnabled: false });
  assert.equal(db2.getSettings().telemetryEnabled, false);
  db2.close();

  const db3 = new StateDb(dir);
  t.after(() => db3.close());
  assert.equal(db3.getSettings().telemetryEnabled, false);
  assert.equal(db3.getOrRotateTelemetryAnonId(decEnd), anonDec1, "anon_id persists across DB reopen in same UTC month");

  const anonJan = db3.getOrRotateTelemetryAnonId(janStart);
  assert.match(anonJan, TELEMETRY_ANON_ID_REGEX);
  assert.notEqual(anonJan, anonDec1, "anon_id rotates automatically when UTC YYYY-MM changes");
  assert.equal(db3.getOrRotateTelemetryAnonId(new Date("2027-01-15T12:00:00.000Z")), anonJan);
});

test("TelemetryReporter enforces privacy, aggregation, batch caps, opt-out, and silent error handling", async (t) => {
  const contract = loadContract();
  const dir = makeTempDir(t, "aa-telemetry-reporter-");
  const stateDb = new StateDb(dir);
  t.after(() => stateDb.close());

  let nowMs = Date.parse("2026-12-15T10:00:00.000Z");
  let serverUrl: string | null = "https://telemetry.example.test/api/control";
  let env: NodeJS.ProcessEnv = {};
  const sent: Array<{ url: string; headers: Headers; body: TelemetryBatchPayload; rawBody: string }> = [];

  const reporter = new TelemetryReporter({
    isEnabled: () => stateDb.getSettings().telemetryEnabled,
    getAnonId: (now) => stateDb.getOrRotateTelemetryAnonId(now),
    getServerUrl: () => serverUrl,
    env,
    now: () => nowMs,
    flushIntervalMs: 0,
    initialHeartbeatDelayMs: 0,
    platform: "darwin",
    osRelease: "24.3.0",
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const rawBody = typeof init?.body === "string" ? init.body : "";
      const headers = new Headers(init?.headers);
      sent.push({ url, headers, body: JSON.parse(rawBody) as TelemetryBatchPayload, rawBody });
      return new Response(null, { status: 204 });
    }) as typeof fetch,
  });

  // Record aggregated events + custom/private agents + raw error paths
  reporter.recordConnectorHeartbeat({ mode: "normal", lanEnabled: true });
  reporter.recordConnectorHeartbeat({ mode: "standard", lanEnabled: true }); // aggregates with above
  reporter.recordInstalledAgents(["claude", "CODEX", "my-private-corp-agent-1", "my-private-corp-agent-2"]);
  reporter.recordInstalledAgents(["claude", "gemini"]); // suppressed within 6h TTL
  reporter.recordSessionCreated({ agentId: "my-secret-agent", transport: "acp", connection: "lan" });
  reporter.recordTurnSent({ agentId: "claude", connection: "cloud", turnCount: 7 });
  reporter.recordAgentLifecycle({
    agentId: "claude",
    op: "install",
    outcome: "error",
    errorCode: "/Users/alice/private/path failed",
  });
  reporter.recordConnectionResult({ connection: "cloud", outcome: "ok", latencyMs: 420 });
  reporter.recordFeatureUsed("lan_pairing");

  await reporter.flushNow();

  assert.equal(sent.length, 1);
  const req = sent[0]!;
  assert.equal(req.url, "https://telemetry.example.test/api/control/telemetry/batch");

  // ZERO Authorization header (and zero auth/cookie headers)
  assert.equal(req.headers.get("authorization"), null);
  assert.equal(req.headers.get("cookie"), null);
  assert.equal(req.headers.get("content-type"), "application/json");

  // Exact locked canonical payload structure
  assert.equal(req.body.schema_version, 1);
  assert.match(req.body.anon_id, TELEMETRY_ANON_ID_REGEX);
  assert.equal(req.body.channel, resolveChannel({ env }));
  assert.equal(req.body.platform, "macos");
  assert.equal(req.body.app_version, CONNECTOR_VERSION);
  assert.equal(req.body.os_version, "macOS 15");
  assert.equal(req.body.webview_major, null);
  assert.equal(req.body.form_factor, "desktop");

  // ZERO forbidden fields anywhere in serialized JSON, and zero private identifiers/strings
  const allKeys = collectObjectKeys(req.body);
  for (const forbidden of contract.forbidden_fields) {
    assert.equal(allKeys.has(forbidden), false, `payload must never contain forbidden key "${forbidden}"`);
  }
  assert.equal(req.rawBody.includes(stateDb.getMachineId()), false, "machine_id must never leak");
  assert.equal(req.rawBody.includes("my-private-corp-agent"), false, "custom agent name must never leak");
  assert.equal(req.rawBody.includes("my-secret-agent"), false, "custom agent name must never leak");
  assert.equal(req.rawBody.includes("/Users/alice"), false, "local path must never leak");

  // Verify aggregated event entries
  const hb = req.body.events.find((e) => e.name === "connector.active");
  assert.deepEqual(hb, {
    name: "connector.active",
    count: 2,
    dims: { lan_enabled: "true", mode: "standard" },
  });
  const installedIds = req.body.events
    .filter((e) => e.name === "agent.installed")
    .map((e) => e.dims.agent_id)
    .sort();
  assert.deepEqual(installedIds, ["claude", "codex", "custom"]);

  const lifecycle = req.body.events.find((e) => e.name === "agent.lifecycle");
  assert.deepEqual(lifecycle, {
    name: "agent.lifecycle",
    count: 1,
    dims: { agent_id: "claude", error_code: "unknown", op: "install", outcome: "error" },
  });

  // After 6h TTL, installed agents snapshot can be emitted again
  nowMs += 6 * 60 * 60 * 1000 + 1;
  reporter.recordInstalledAgents(["gemini"]);
  await reporter.flushNow();
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1]!.body.events, [
    { name: "agent.installed", count: 1, dims: { agent_id: "gemini" } },
  ]);

  // Batch cap at 50 distinct entries
  for (const agentId of BUILTIN_AGENT_IDS) {
    for (const op of ["install", "update", "launch", "turn"] as const) {
      reporter.recordAgentLifecycle({ agentId, op, outcome: "ok" });
    }
  }
  assert.equal(reporter.bufferedCount, TELEMETRY_MAX_EVENTS_PER_BATCH);
  await reporter.flushNow();
  assert.equal(sent[2]!.body.events.length, TELEMETRY_MAX_EVENTS_PER_BATCH);

  // Per-device opt-out stops all outgoing requests
  stateDb.updateSettings({ telemetryEnabled: false });
  reporter.recordFeatureUsed("terminal");
  await reporter.flushNow();
  assert.equal(sent.length, 3, "disabled telemetry must not send HTTP requests");

  // Re-enable device toggle, then verify unconfigured serverUrl sends zero requests
  stateDb.updateSettings({ telemetryEnabled: true });
  serverUrl = null;
  reporter.recordFeatureUsed("files");
  await reporter.flushNow();
  assert.equal(sent.length, 3, "unconfigured server_url must not make outbound HTTP requests");

  // Env opt-out overrides enabled device setting
  serverUrl = "https://telemetry.example.test/api/control";
  env.AA_TELEMETRY = "0";
  reporter.recordFeatureUsed("git_diff");
  await reporter.flushNow();
  assert.equal(sent.length, 3, "AA_TELEMETRY=0 must unconditionally suppress telemetry");

  delete env.AA_TELEMETRY;
  env.DO_NOT_TRACK = "1";
  reporter.recordFeatureUsed("git_diff");
  await reporter.flushNow();
  assert.equal(sent.length, 3, "DO_NOT_TRACK=1 must unconditionally suppress telemetry");
});

test("TelemetryReporter silently swallows 404, 422, 500, and network failures with zero unhandled rejections", async (t) => {
  const dir = makeTempDir(t, "aa-telemetry-errors-");
  const stateDb = new StateDb(dir);
  t.after(() => stateDb.close());

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));

  const drops: string[] = [];
  let mode: "404" | "422" | "500" | "network" = "404";

  const reporter = new TelemetryReporter({
    isEnabled: () => true,
    getAnonId: (now) => stateDb.getOrRotateTelemetryAnonId(now),
    getServerUrl: () => "https://legacy-server.example.test/api/control",
    env: {},
    flushIntervalMs: 0,
    initialHeartbeatDelayMs: 0,
    onDrop: (reason) => drops.push(reason),
    fetchImpl: (async () => {
      if (mode === "network") {
        throw new Error("ECONNREFUSED");
      }
      return new Response("error", { status: Number(mode) });
    }) as typeof fetch,
  });

  for (const nextMode of ["404", "422", "500", "network"] as const) {
    mode = nextMode;
    reporter.recordFeatureUsed("terminal");
    await reporter.flushNow();
  }

  assert.deepEqual(drops, ["http_404", "http_422", "http_500", "network_error"]);
  assert.equal(unhandled.length, 0);
});

test("DeviceSettingsSchema and LocalAdminStatusSchema stay backward compatible with legacy payloads", () => {
  // Legacy DeviceSettings payload without telemetry_enabled / telemetry_env_disabled
  const legacyDeviceSettings = DeviceSettingsSchema.parse({
    idle_sleep_seconds: 1800,
    sort_mode: "recent",
    default_cwd: null,
    device_name: "Old Mac",
    device_color: null,
  });
  assert.equal(legacyDeviceSettings.telemetry_enabled, undefined);
  assert.equal(legacyDeviceSettings.telemetry_env_disabled, undefined);

  // Legacy LocalAdminStatus payload without telemetry fields
  const legacyStatus = LocalAdminStatusSchema.parse({
    pid: 123,
    instance_nonce: "nonce",
    host_mode: "cli",
    connector_version: "3.0.0-beta.10",
    data_dir: "/tmp/aa",
    started_at: "2026-12-01T00:00:00.000Z",
    router_url: "ws://127.0.0.1:1234",
    http_url: "http://127.0.0.1:1234",
    logged_in: false,
    online: false,
    mode: null,
    needs_enrollment_choice: false,
    active_profile_id: null,
    server_url: null,
    user: null,
    device_id: null,
    device_name: null,
    device_color: null,
    allow_mcp: true,
    allow_local_mcp: true,
    allow_cloud_mcp: false,
    mcp_url: null,
    e2e_public_key: null,
    connection: "offline",
    last_error: null,
    remote_logout_seq: 0,
  });
  assert.equal(legacyStatus.telemetry_enabled, undefined);
  assert.equal(legacyStatus.telemetry_env_disabled, undefined);
});

test("DeviceService.update_settings enforces owner-only ACL and reports telemetry_env_disabled", async (t) => {
  const dir = makeTempDir(t, "aa-telemetry-device-svc-");
  const stateDb = new StateDb(dir);
  t.after(() => stateDb.close());

  const env: NodeJS.ProcessEnv = {};
  const deviceSvc = new DeviceService({
    stateDb,
    dataDir: dir,
    env,
    resolveCaller: (ctx: RpcContext) => {
      const role = ctx.metadata["x-role"] === "collaborator" ? "collaborator" : "owner";
      return {
        surface: "remote",
        kind: "remote_plain_client",
        clientId: `test:${role}`,
        role,
      };
    },
  });

  await using router = await LocalRouter.start({ port: 0 });
  const serverMesh = new Mesh(router).mount(deviceSvc, {
    instanceId: "dev-telemetry-1",
    accessLog: false,
    strict: true,
  });
  await using _serving = await serverMesh.startServing({
    instanceId: "dev-telemetry-1",
    accessLog: false,
    strict: true,
  });
  await using clientMesh = await Mesh.connect(router);

  const info0 = await clientMesh.unary<Record<string, never>, { settings: { telemetry_enabled?: boolean; telemetry_env_disabled?: boolean } }>(
    "aa.v3.Device",
    "info",
    {},
    { instance: "dev-telemetry-1", metadata: { "x-role": "owner" } },
  );
  assert.equal(info0.settings.telemetry_enabled, true);
  assert.equal(info0.settings.telemetry_env_disabled, false);

  // Collaborator MUST be rejected from toggling telemetry_enabled
  await assert.rejects(
    () =>
      clientMesh.unary(
        "aa.v3.Device",
        "update_settings",
        { telemetry_enabled: false },
        { instance: "dev-telemetry-1", metadata: { "x-role": "collaborator" } },
      ),
    (err: unknown) =>
      err instanceof MeshCallError &&
      err.code === "permission_denied" &&
      err.details?.reason === "collaborator_forbidden",
  );
  assert.equal(stateDb.getSettings().telemetryEnabled, true);

  // Owner can toggle telemetry off & back on
  const off = await clientMesh.unary<{ telemetry_enabled: boolean }, { telemetry_enabled?: boolean; telemetry_env_disabled?: boolean }>(
    "aa.v3.Device",
    "update_settings",
    { telemetry_enabled: false },
    { instance: "dev-telemetry-1", metadata: { "x-role": "owner" } },
  );
  assert.equal(off.telemetry_enabled, false);
  assert.equal(off.telemetry_env_disabled, false);
  assert.equal(stateDb.getSettings().telemetryEnabled, false);

  // Env opt-out reflects immediately in telemetry_env_disabled without clobbering stored toggle
  env.AA_TELEMETRY = "0";
  const onUnderEnv = await clientMesh.unary<{ telemetry_enabled: boolean }, { telemetry_enabled?: boolean; telemetry_env_disabled?: boolean }>(
    "aa.v3.Device",
    "update_settings",
    { telemetry_enabled: true },
    { instance: "dev-telemetry-1", metadata: { "x-role": "owner" } },
  );
  assert.equal(onUnderEnv.telemetry_enabled, true);
  assert.equal(onUnderEnv.telemetry_env_disabled, true);
});

test("ConnectorHost wires LocalAdmin.set_telemetry, Device.update_settings, and anonymous /telemetry/batch flushing end-to-end", { timeout: 30_000 }, async (t) => {
  withCleanTelemetryEnv(t);
  const dataDir = makeTempDir(t, "aa-telemetry-host-");
  const serverUrl = "https://selfhosted.example.test/api/control";
  const telemetryPosts: Array<{ url: string; headers: Headers; body: TelemetryBatchPayload; rawBody: string }> = [];

  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith(TELEMETRY_ENDPOINT_PATH)) {
      const rawBody = typeof init?.body === "string" ? init.body : "";
      telemetryPosts.push({
        url,
        headers: new Headers(init?.headers),
        body: JSON.parse(rawBody) as TelemetryBatchPayload,
        rawBody,
      });
      return new Response(null, { status: 204 });
    }
    return new Response(JSON.stringify({ detail: "not found" }), {
      status: 404,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  const host = new ConnectorHost({
    dataDir,
    skipLock: true,
    port: 0,
    mcpPort: 0,
    enablePresence: false,
    fetchImpl,
    hubOptions: {
      probeBinary: async () => ({ path: undefined, version: null }),
      tickIntervalMs: 0,
    },
    telemetryOptions: {
      flushIntervalMs: 0,
      initialHeartbeatDelayMs: 0,
    },
  });

  const ready = await host.start();
  t.after(() => host.stop());

  // Connect via generated LocalAdminClient & DeviceClient
  await using adminMesh = await Mesh.connect(new Router(ready.router_url), { token: ready.admin_token });
  const localAdmin = new LocalAdminClient(adminMesh);
  const status0 = await localAdmin.status();
  assert.equal(status0.telemetry_enabled, true);
  assert.equal(status0.telemetry_env_disabled, false);

  await using localMesh = await Mesh.connect(new Router(ready.router_url), {
    tunnel: ready.local_tunnel.credential,
  });
  const deviceClient = new DeviceClient(localMesh, ready.local_tunnel.device_id);
  const info0 = await deviceClient.info();
  assert.equal(info0.settings.telemetry_enabled, true);
  assert.equal(info0.settings.telemetry_env_disabled, false);

  // Without an active server profile, flushing emits ZERO HTTP requests
  host.telemetry?.recordConnectorHeartbeat({ mode: "local_only", lanEnabled: false });
  await host.telemetry?.flushNow();
  assert.equal(telemetryPosts.length, 0);

  // Seed an active profile pointing to the configured server URL (simulating signed-in host)
  const profileId = computeProfileId(serverUrl, "usr-secret-999");
  host.stateDb.upsertProfileAuth(profileId, serverUrl, "usr-secret-999", {
    accessToken: "secret-access-token-must-never-leak",
    accessLevel: "full",
    user: { id: "usr-secret-999", email: "alice@secret.test", name: "Alice Secret" },
  });
  host.stateDb.setActiveProfileId(profileId);

  // Toggle off via LocalAdmin.set_telemetry -> updates both LocalAdmin.status and Device.info and blocks flushing
  const toggledOff = await localAdmin.set_telemetry(false);
  assert.deepEqual(toggledOff, { telemetry_enabled: false, telemetry_env_disabled: false });
  assert.equal((await localAdmin.status()).telemetry_enabled, false);
  assert.equal((await deviceClient.info()).settings.telemetry_enabled, false);

  host.telemetry?.recordConnectorHeartbeat({ mode: "standard", lanEnabled: false });
  await host.telemetry?.flushNow();
  assert.equal(telemetryPosts.length, 0, "telemetry off must block all /telemetry/batch requests");

  // Re-enable via Device.update_settings (trailing telemetry_enabled parameter)
  const reEnabled = await deviceClient.update_settings(
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    true,
  );
  assert.equal(reEnabled.telemetry_enabled, true);
  assert.equal((await localAdmin.status()).telemetry_enabled, true);

  // Flush anonymous batch to configured server_url and verify zero secrets/identifiers
  host.telemetry?.recordConnectorHeartbeat({ mode: "standard", lanEnabled: false });
  await host.telemetry?.flushNow();

  assert.equal(telemetryPosts.length, 1);
  const post = telemetryPosts[0]!;
  assert.equal(post.url, `${serverUrl}/telemetry/batch`);
  assert.equal(post.headers.get("authorization"), null);
  assert.equal(post.body.schema_version, 1);
  assert.equal(post.body.channel, DEFAULT_APP_CHANNEL);
  assert.equal(post.body.app_version, CONNECTOR_VERSION);
  assert.equal(post.body.webview_major, null);
  assert.match(post.body.anon_id, TELEMETRY_ANON_ID_REGEX);
  assert.equal(post.rawBody.includes("usr-secret-999"), false);
  assert.equal(post.rawBody.includes("secret-access-token"), false);
  assert.equal(post.rawBody.includes("alice@secret.test"), false);
  assert.equal(post.rawBody.includes(host.stateDb.getMachineId()), false);

  // Verify env opt-out immediately reflects in LocalAdmin.status & suppresses flush
  process.env.DO_NOT_TRACK = "1";
  const statusUnderDnt = await localAdmin.status();
  assert.equal(statusUnderDnt.telemetry_enabled, true);
  assert.equal(statusUnderDnt.telemetry_env_disabled, true);
  host.telemetry?.recordFeatureUsed("terminal");
  await host.telemetry?.flushNow();
  assert.equal(telemetryPosts.length, 1, "DO_NOT_TRACK=1 must suppress telemetry flush even when device toggle is true");
});

test("TelemetryReporter timers + stop() flush and MultiAgentAapHub lifecycle/session/turn hooks emit only anonymized metrics", async (t) => {
  const dir = makeTempDir(t, "aa-telemetry-hub-");
  const stateDb = new StateDb(dir);
  const cacheDb = new CacheDb(dir);
  t.after(() => {
    cacheDb.close();
    stateDb.close();
  });

  const batches: Array<{ payload: TelemetryBatchPayload; raw: string }> = [];
  const reporter = new TelemetryReporter({
    isEnabled: () => true,
    getAnonId: (now) => stateDb.getOrRotateTelemetryAnonId(now),
    getServerUrl: () => "https://telemetry.example.test",
    getHeartbeatContext: () => ({ mode: "encrypted", lanEnabled: true }),
    getInstalledAgentIds: () => ["claude", "private-org-agent"],
    env: {},
    initialHeartbeatDelayMs: 25,
    flushIntervalMs: 0,
    fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
      const raw = typeof init?.body === "string" ? init.body : "";
      batches.push({ payload: JSON.parse(raw) as TelemetryBatchPayload, raw });
      return new Response(null, { status: 204 });
    }) as typeof fetch,
  });

  // Initial heartbeat timer fires and flushes heartbeat + installed agents
  reporter.start();
  const deadline = Date.now() + 2000;
  while (batches.length === 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(batches.length, 1);
  assert.ok(
    batches[0]!.payload.events.some(
      (e) => e.name === "connector.active" && e.dims.mode === "encrypted" && e.dims.lan_enabled === "true",
    ),
  );
  assert.ok(
    batches[0]!.payload.events.some((e) => e.name === "agent.installed" && e.dims.agent_id === "claude"),
  );
  assert.ok(
    batches[0]!.payload.events.some((e) => e.name === "agent.installed" && e.dims.agent_id === "custom"),
  );

  // Wire MultiAgentAapHub with mock ACP agent and verify launch + session_created + turn_sent hooks
  const mockFactory: AgentHandlerFactory = async ({ spec, title, defaultCwd }) => {
    const clientToAgent = new PassThrough();
    const agentToClient = new PassThrough();
    const adapterConn = new AcpJsonRpcConnection(agentToClient, clientToAgent);
    const agentConn = new AcpJsonRpcConnection(clientToAgent, agentToClient);
    agentConn.onRequest(async (method) => {
      if (method === "initialize") {
        return {
          protocolVersion: 2,
          info: { name: "mock", title: "Mock", version: "1.0.0" },
          capabilities: { session: { prompt: {}, delete: {}, title: {} } },
          authMethods: [],
        };
      }
      if (method === "session/list") return { sessions: [] };
      if (method === "session/new") return { sessionId: "native-secret-session-42" };
      if (method === "session/prompt") return { stopReason: "end_turn" };
      return {};
    });
    const adapter = await AcpAgentAdapter.connect(adapterConn, {
      agentId: spec.agentId,
      agentTitle: title,
      defaultCwd,
      preferredVersion: "auto",
      strictHardGate: true,
    });
    return {
      handler: adapter,
      protocolVersion: adapter.negotiatedProtocolVersion,
      close: async () => {
        await adapter.close();
        clientToAgent.end();
      },
      onExit: (cb) => adapterConn.onClose(() => cb("mock exited")),
    };
  };

  const hub = new MultiAgentAapHub({
    stateDb,
    cacheDb,
    dataDir: dir,
    catalog: AGENT_CATALOG,
    handlerFactory: mockFactory,
    probeBinary: async (programs) =>
      programs.includes("opencode") ? { path: "/usr/local/bin/opencode", version: "1.0.0" } : { path: undefined, version: null },
    resolveCaller: () => ({
      surface: "remote",
      kind: "remote_e2e_client",
      clientId: "e2e:test-peer",
      role: "owner",
    }),
    telemetry: reporter,
    tickIntervalMs: 0,
    turnEndRefreshDelayMs: 60_000,
  });
  t.after(() => hub.dispose());

  await hub.enableAgent("opencode");
  const created = await hub.createSession({ agent: "opencode", cwd: dir }, {});
  await hub.send(
    {
      session_id: created.session.id,
      client_msg_id: "msg-1",
      parts: [{ type: "text", text: "SUPER_SECRET_USER_PROMPT_DO_NOT_LEAK" }],
    },
    {},
  );

  // stop() performs a final graceful flush of all buffered hub events
  await reporter.stop();
  assert.equal(batches.length, 2);
  const finalBatch = batches[1]!;
  assert.ok(
    finalBatch.payload.events.some(
      (e) => e.name === "agent.lifecycle" && e.dims.agent_id === "opencode" && e.dims.op === "launch" && e.dims.outcome === "ok",
    ),
  );
  assert.ok(
    finalBatch.payload.events.some(
      (e) => e.name === "agent.session_created" && e.dims.agent_id === "opencode" && e.dims.connection === "cloud",
    ),
  );
  assert.ok(
    finalBatch.payload.events.some(
      (e) =>
        e.name === "agent.turn_sent" &&
        e.dims.agent_id === "opencode" &&
        e.dims.connection === "cloud" &&
        e.dims.turn_bucket === "1",
    ),
  );
  assert.equal(finalBatch.raw.includes("SUPER_SECRET_USER_PROMPT"), false);
  assert.equal(finalBatch.raw.includes("native-secret-session-42"), false);
  assert.equal(finalBatch.raw.includes(dir), false);
});
