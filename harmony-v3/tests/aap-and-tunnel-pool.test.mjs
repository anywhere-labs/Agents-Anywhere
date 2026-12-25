import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const HARMONY_ROOT = path.resolve(THIS_DIR, "..");
const REPO_ROOT = path.resolve(HARMONY_ROOT, "..");
const WEB_ROOT = path.join(REPO_ROOT, "web-v3");

// ---------------------------------------------------------------------------
// Pure-Node loader hook to execute REAL HarmonyOS ArkTS (`.ets`) sources and
// REAL `web-v3` TypeScript sources (`aap-chat-controller.ts`, `bridge.ts`, etc.)
// directly without requiring `node_modules` or external transpilers.
// ---------------------------------------------------------------------------

const VIRTUAL_MESHCALL_URL = "data:text/javascript;charset=utf-8," +
  encodeURIComponent(`
export const JsonObject = Map;
export const JsonKind = { Null: 0, Bool: 1, Number: 2, String: 3, Array: 4, Object: 5 };

export class JsonValue {
  constructor(kind, boolVal, numVal, strVal, arrVal, objVal) {
    this.kind = kind;
    this.boolVal = boolVal;
    this.numVal = numVal;
    this.strVal = strVal;
    this.arrVal = arrVal;
    this.objVal = objVal;
  }
  static nullValue() { return new JsonValue(0, false, 0, "", null, null); }
  static fromBool(v) { return new JsonValue(1, Boolean(v), 0, "", null, null); }
  static fromNumber(v) { return new JsonValue(2, false, Number(v), "", null, null); }
  static fromString(v) { return new JsonValue(3, false, 0, String(v), null, null); }
  static fromArray(v) { return new JsonValue(4, false, 0, "", v, null); }
  static fromObject(v) { return new JsonValue(5, false, 0, "", null, v); }
  static emptyObject() { return JsonValue.fromObject(new Map()); }
  get isNull() { return this.kind === 0; }
  asBool() { return this.kind === 1 ? this.boolVal : undefined; }
  asNumber() { return this.kind === 2 ? this.numVal : undefined; }
  asInt() { return this.kind === 2 && Number.isInteger(this.numVal) ? this.numVal : undefined; }
  asString() { return this.kind === 3 ? this.strVal : undefined; }
  asArray() { return this.kind === 4 ? this.arrVal : undefined; }
  asObject() { return this.kind === 5 ? this.objVal : undefined; }
  getField(k) { return this.kind === 5 && this.objVal ? this.objVal.get(k) : undefined; }
  toNative() {
    switch (this.kind) {
      case 0: return null;
      case 1: return this.boolVal;
      case 2: return this.numVal;
      case 3: return this.strVal;
      case 4: return this.arrVal.map((x) => x.toNative());
      case 5: {
        const out = {};
        for (const [k, v] of this.objVal.entries()) out[k] = v.toNative();
        return out;
      }
      default: return null;
    }
  }
  toJsonString() { return JSON.stringify(this.toNative()); }
  static fromNative(v) {
    if (v === null || v === undefined) return JsonValue.nullValue();
    if (typeof v === "boolean") return JsonValue.fromBool(v);
    if (typeof v === "number") return JsonValue.fromNumber(v);
    if (typeof v === "string") return JsonValue.fromString(v);
    if (Array.isArray(v)) return JsonValue.fromArray(v.map((x) => JsonValue.fromNative(x)));
    if (typeof v === "object") {
      const m = new Map();
      for (const [k, val] of Object.entries(v)) {
        if (val !== undefined) m.set(k, JsonValue.fromNative(val));
      }
      return JsonValue.fromObject(m);
    }
    return JsonValue.nullValue();
  }
  static parse(text) { return JsonValue.fromNative(JSON.parse(text)); }
}

export const JsonCodecs = {
  any: { encode: (v) => v, decode: (v) => v },
};

export class ErrorCodes {
  static CANCELLED = "cancelled";
  static DEADLINE_EXCEEDED = "deadline_exceeded";
  static INVALID_ARGUMENT = "invalid_argument";
  static METHOD_NOT_FOUND = "method_not_found";
  static PERMISSION_DENIED = "permission_denied";
  static UNAUTHENTICATED = "unauthenticated";
  static RESOURCE_EXHAUSTED = "resource_exhausted";
  static UNAVAILABLE = "unavailable";
  static PROTOCOL_ERROR = "protocol_error";
  static INTERNAL = "internal";
}

export class MeshCallError extends Error {
  constructor(code, message, retryable = false, details = new Map()) {
    super(message);
    this.name = "MeshCallError";
    this.code = code;
    this.retryable = retryable;
    this.details = details;
  }
  get reason() { return this.details?.get?.("reason")?.asString?.(); }
}

export class CallOptions {
  static DEFAULT = new CallOptions();
  constructor(timeoutMs, idleTimeoutMs, metadata = new Map(), idempotencyKey, idempotent = false, instance, cancelToken) {
    this.timeoutMs = timeoutMs;
    this.idleTimeoutMs = idleTimeoutMs;
    this.metadata = new Map(metadata);
    this.idempotencyKey = idempotencyKey;
    this.idempotent = idempotent;
    this.instance = instance;
    this.cancelToken = cancelToken;
  }
  withMetadata(extra) {
    const merged = new Map(this.metadata);
    extra.forEach((v, k) => merged.set(k, v));
    return new CallOptions(this.timeoutMs, this.idleTimeoutMs, merged, this.idempotencyKey, this.idempotent, this.instance, this.cancelToken);
  }
  withIdempotencyKey(key) {
    return new CallOptions(this.timeoutMs, this.idleTimeoutMs, this.metadata, key, this.idempotent, this.instance, this.cancelToken);
  }
  withIdempotent(flag) {
    return new CallOptions(this.timeoutMs, this.idleTimeoutMs, this.metadata, this.idempotencyKey, Boolean(flag) || this.idempotent, this.instance, this.cancelToken);
  }
  withInstance(instance) {
    return new CallOptions(this.timeoutMs, this.idleTimeoutMs, this.metadata, this.idempotencyKey, this.idempotent, instance, this.cancelToken);
  }
}

export class MeshOptions {
  constructor() { this.callOptions = CallOptions.DEFAULT; }
}

export class TunnelGrant {
  constructor(routerUrl, credential, deviceId, tunnelId, e2eKey) {
    this.routerUrl = routerUrl;
    this.credential = credential;
    this.deviceId = deviceId;
    this.tunnelId = tunnelId;
    this.e2eKey = e2eKey;
  }
}

export class E2EKeyPair {
  constructor(privateKey, publicKey) {
    this.privateKey = privateKey;
    this.publicKey = publicKey;
  }
}

export class E2EIdentity {
  constructor(privateKey, peerId) {
    this.privateKey = privateKey;
    this.peerId = peerId;
  }
}

export class Mesh {
  static fromTunnel() {
    throw new Error("Unexpected default Mesh.fromTunnel call in unit test; pass a meshFactory.");
  }
}
export class ServerStream {}
`);

const VIRTUAL_SAS_PAIRING_URL = "data:text/javascript;charset=utf-8," +
  encodeURIComponent(`
export class PairingError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "PairingError";
    this.code = code;
  }
}
`);

const VIRTUAL_CONTROL_PLANE_URL = "data:text/javascript;charset=utf-8," +
  encodeURIComponent(`
export class ControlPlaneClient {
  static toWebSocketUrl(raw) {
    const trimmed = raw.trim();
    if (trimmed.startsWith("https://")) return "wss://" + trimmed.slice(8);
    if (trimmed.startsWith("http://")) return "ws://" + trimmed.slice(7);
    return trimmed;
  }
}
`);

const VIRTUAL_EMPTY_TYPES_URL = "data:text/javascript;charset=utf-8," +
  encodeURIComponent(`
export class AuthSession {}
export class OpenTunnelResponse {}
export class PinnedDeviceRecord {}
export class TrustStore {}
`);

function resolveWithExtensions(basePath) {
  const candidates = [
    basePath,
    `${basePath}.ets`,
    `${basePath}.ts`,
    `${basePath}.tsx`,
    `${basePath}.js`,
    `${basePath}.mjs`,
    path.join(basePath, "index.ts"),
    path.join(basePath, "index.ets"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  return null;
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    const parentPath = context.parentURL?.startsWith("file://") ? fileURLToPath(context.parentURL) : "";

    if (specifier === "meshcall") {
      return { url: VIRTUAL_MESHCALL_URL, shortCircuit: true };
    }
    if (specifier === "meshcall/web") {
      const stub = path.join(WEB_ROOT, "components", "mobile-embed", "meshcall-web-stub.ts");
      return { url: pathToFileURL(stub).href, shortCircuit: true };
    }
    if (specifier.startsWith("@/")) {
      const target = resolveWithExtensions(path.join(WEB_ROOT, specifier.slice(2)));
      if (target) return { url: pathToFileURL(target).href, shortCircuit: true };
    }

    if (parentPath.startsWith(HARMONY_ROOT) && specifier.startsWith(".")) {
      const resolved = resolveWithExtensions(path.resolve(path.dirname(parentPath), specifier));
      if (resolved) {
        if (resolved.endsWith(path.join("security", "SasPairing.ets"))) {
          return { url: VIRTUAL_SAS_PAIRING_URL, shortCircuit: true };
        }
        if (resolved.endsWith(path.join("mesh", "ControlPlaneClient.ets"))) {
          return { url: VIRTUAL_CONTROL_PLANE_URL, shortCircuit: true };
        }
        if (
          resolved.endsWith(path.join("auth", "AuthSession.ets")) ||
          resolved.endsWith(path.join("generated", "ControlClient.ets")) ||
          resolved.endsWith(path.join("security", "TrustStore.ets"))
        ) {
          return { url: VIRTUAL_EMPTY_TYPES_URL, shortCircuit: true };
        }
        return { url: pathToFileURL(resolved).href, shortCircuit: true };
      }
    }

    if (parentPath.startsWith(WEB_ROOT) && specifier.startsWith(".")) {
      const resolved = resolveWithExtensions(path.resolve(path.dirname(parentPath), specifier));
      if (resolved) return { url: pathToFileURL(resolved).href, shortCircuit: true };
    }

    return nextResolve(specifier, context);
  },

  load(url, context, nextLoad) {
    if (url.startsWith("file://") && (url.endsWith(".ets") || url.endsWith(".ts") || url.endsWith(".tsx"))) {
      const filePath = fileURLToPath(url);
      const raw = fs.readFileSync(filePath, "utf8");
      const stripped = stripTypeScriptTypes(raw, { mode: "transform", sourceUrl: filePath });
      return { format: "module", source: stripped, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const meshcall = await import("meshcall");
const { CallOptions, ErrorCodes, JsonValue, MeshCallError } = meshcall;

const aapProto = await import(
  pathToFileURL(path.join(HARMONY_ROOT, "core/src/main/ets/aap/AapProtocol.ets")).href
);
const tunnelMod = await import(
  pathToFileURL(path.join(HARMONY_ROOT, "core/src/main/ets/mesh/DeviceTunnelPool.ets")).href
);
const { AapChatController } = await import(
  pathToFileURL(path.join(WEB_ROOT, "lib/mobile-embed/aap-chat-controller.ts")).href
);
const { MobileBridge } = await import(
  pathToFileURL(path.join(WEB_ROOT, "lib/mobile-embed/bridge.ts")).href
);

function makeWebTestBridge() {
  const sent = [];
  const bridge = new MobileBridge({
    window: null,
    transport: "android-jsi",
    send: (msg) => sent.push(msg),
  });
  return { bridge, sent };
}

function makeWireSnapshotEvent(sessionId, epoch, turns, extra = {}) {
  return JsonValue.fromNative({
    type: "snapshot",
    snapshot: {
      session: {
        id: sessionId,
        agent: { id: "codex", title: "Codex" },
        title: "Real Tunnel Session",
        cwd: "/repo",
        status: "idle",
        created_at: "2026-12-21T10:00:00Z",
        updated_at: "2026-12-21T10:01:00Z",
        turn_count: turns.length,
        capabilities: {
          send: { supported: true, available: true },
          steer: { supported: true, available: true },
          queue: { supported: true, available: true },
          interrupt: { supported: true, available: true },
          rename: { supported: true, available: true },
          delete: { supported: true, available: true },
          fork: { supported: false, available: false },
          rewind: { supported: false, available: false },
          set_selections: { supported: true, available: true },
          run_command: { supported: true, available: true },
          input_image: { supported: true, available: true },
          input_file: { supported: true, available: true },
          input_audio: { supported: false, available: false },
        },
        selections: [],
        commands: [],
        actions: [],
      },
      load: { state: "ready" },
      epoch,
      has_more: false,
      queued: [],
      interactions: [],
      slots: [],
      turns,
      ...extra,
    },
  });
}

// ---------------------------------------------------------------------------
// P1-8: HarmonyOS AAP Protocol Mapping & Real AapChatController Verification
// ---------------------------------------------------------------------------

test("P1-8: buildAapCreateSessionRequest & extractCreatedSessionId match Connector AAP v1 wire contract", () => {
  const reqId = "req-fixed-123";
  const reqWithPrompt = aapProto.buildAapCreateSessionRequest(
    "codex",
    "/Users/dev/project",
    "Explain the architecture",
    reqId,
  );
  assert.deepEqual(reqWithPrompt.toNative(), {
    client_request_id: "req-fixed-123",
    agent: "codex",
    cwd: "/Users/dev/project",
    initial_send: {
      client_msg_id: "req-fixed-123:init",
      parts: [{ type: "text", text: "Explain the architecture" }],
    },
  });

  // Retrying with the same clientRequestId produces byte-identical initial_send.client_msg_id.
  const retryReq = aapProto.buildAapCreateSessionRequest(
    "codex",
    "/Users/dev/project",
    "Explain the architecture",
    reqId,
  );
  assert.equal(retryReq.toJsonString(), reqWithPrompt.toJsonString());

  // Empty/whitespace prompt & cwd omit `initial_send` and `cwd`.
  const reqNoPrompt = aapProto.buildAapCreateSessionRequest("claude", "   ", "   ", "req-empty");
  assert.deepEqual(reqNoPrompt.toNative(), {
    client_request_id: "req-empty",
    agent: "claude",
  });

  // Connector `CreateSessionResponse` returns nested `session.id`.
  const connectorResp = JsonValue.fromNative({
    session: { id: "codex:thr_987", title: "New chat" },
    send_result: { outcome: "started", turn_id: "t1", item_id: "i1" },
  });
  assert.equal(aapProto.extractCreatedSessionId(connectorResp), "codex:thr_987");

  // Safe fallback if nested `session.id` is absent.
  assert.equal(
    aapProto.extractCreatedSessionId(JsonValue.fromNative({ session_id: "legacy-1" })),
    "legacy-1",
  );
  assert.equal(
    aapProto.extractCreatedSessionId(JsonValue.fromNative({ id: "legacy-2" })),
    "legacy-2",
  );
  assert.equal(aapProto.extractCreatedSessionId(JsonValue.fromNative({})), "");
});

test("P1-8: buildAapSendRequest & buildAapInteractRequest use parts, client_msg_id, and interact (never content/respond)", () => {
  const sendPayload = aapProto.buildAapSendRequest("codex:thr_1", "Run tests", "msg-stable-42", "auto").toNative();
  assert.deepEqual(sendPayload, {
    session_id: "codex:thr_1",
    client_msg_id: "msg-stable-42",
    parts: [{ type: "text", text: "Run tests" }],
    delivery: "auto",
  });
  assert.equal("content" in sendPayload, false);

  assert.equal(aapProto.AAP_METHOD_INTERACT, "interact");
  const interactBasic = aapProto.buildAapInteractRequest("codex:thr_1", "int_7", "allow_once").toNative();
  assert.deepEqual(interactBasic, {
    session_id: "codex:thr_1",
    interaction_id: "int_7",
    action_id: "allow_once",
  });
  assert.equal("input" in interactBasic, false);

  const interactNullInput = aapProto
    .buildAapInteractRequest("codex:thr_1", "int_7", "allow_once", JsonValue.nullValue())
    .toNative();
  assert.equal("input" in interactNullInput, false);

  const interactForm = aapProto
    .buildAapInteractRequest(
      "codex:thr_1",
      "int_8",
      "submit",
      JsonValue.fromNative({ answers: { env: "prod" } }),
    )
    .toNative();
  assert.deepEqual(interactForm, {
    session_id: "codex:thr_1",
    interaction_id: "int_8",
    action_id: "submit",
    input: { answers: { env: "prod" } },
  });

  // Guard against regressions in HarmonyOS entry callers: no `"respond"` RPC or `"content"` send payload.
  const appStoreSrc = fs.readFileSync(path.join(HARMONY_ROOT, "entry/src/main/ets/state/AppStore.ets"), "utf8");
  const mainShellSrc = fs.readFileSync(path.join(HARMONY_ROOT, "entry/src/main/ets/pages/MainShellPage.ets"), "utf8");
  const webHostSrc = fs.readFileSync(path.join(HARMONY_ROOT, "entry/src/main/ets/web/EmbeddedWebHost.ets"), "utf8");
  assert.doesNotMatch(webHostSrc, /"aap\.v1\.Sessions",\s*"respond"/);
  assert.match(webHostSrc, /AAP_METHOD_INTERACT/);
  assert.doesNotMatch(appStoreSrc, /sendReq\.set\("content"/);
  assert.doesNotMatch(mainShellSrc, /req\.set\("content"/);
});

test("P1-8: mapAapWatchEventToBridgeMessage feeds REAL web-v3 AapChatController across initial load, deltas, interactions, and reconnects", () => {
  const deviceId = "dev-mac-1";
  const sessionId = "codex:thr_live_1";
  const { bridge, sent } = makeWebTestBridge();
  const controller = new AapChatController(bridge);
  const unbind = controller.bind();
  controller.resetForSession(deviceId, sessionId);

  const firstTurn = {
    id: "turn_1",
    seq: 1,
    status: "completed",
    started_at: "2026-12-21T10:00:00Z",
    ended_at: "2026-12-21T10:00:05Z",
    items: [
      { id: "u1", seq: 1, type: "user", parts: [{ type: "text", text: "Hello HarmonyOS" }] },
      { id: "m1", seq: 2, type: "message", parts: [{ type: "text", text: "Hi from Codex!" }] },
    ],
  };

  // Regression proof: passing raw wire WatchEvent directly as `snapshot` (the old HarmonyOS bug) throws `turns is not iterable`.
  const rawInitialWatchEvent = makeWireSnapshotEvent(sessionId, "ep_1", [firstTurn]);
  assert.throws(
    () => controller.applySnapshot(deviceId, sessionId, rawInitialWatchEvent.toNative()),
    /turns is not iterable|not iterable/,
  );
  assert.equal(controller.getMeta().loaded, false);

  // 1. Initial `snapshot` watch frame -> unwrapped `aap.snapshot` -> REAL AapChatController sets loaded=true!
  const mappedInitial = aapProto.mapAapWatchEventToBridgeMessage(deviceId, sessionId, rawInitialWatchEvent);
  assert.ok(mappedInitial);
  const parsedInitial = JSON.parse(mappedInitial.toJsonString());
  assert.equal(parsedInitial.v, 3);
  assert.equal(parsedInitial.type, "aap.snapshot");
  assert.equal(parsedInitial.snapshot.epoch, "ep_1");
  assert.equal(Array.isArray(parsedInitial.snapshot.turns), true);

  bridge.receive(parsedInitial);
  assert.deepEqual(controller.getMeta(), { deviceId, sessionId, loaded: true, stale: false });
  assert.equal(controller.store.get().messages.length, 2);

  // 2. Subsequent incremental events (`turn_upsert`, `item_upsert`, `interactions_upsert`) -> `aap.event`.
  const turn2Event = JsonValue.fromNative({
    type: "turn_upsert",
    epoch: "ep_1",
    turn: {
      id: "turn_2",
      seq: 2,
      status: "running",
      started_at: "2026-12-21T10:01:00Z",
      items: [{ id: "u2", seq: 1, type: "user", parts: [{ type: "text", text: "Approve command?" }] }],
    },
  });
  const mappedTurn2 = aapProto.mapAapWatchEventToBridgeMessage(deviceId, sessionId, turn2Event);
  assert.equal(JSON.parse(mappedTurn2.toJsonString()).type, "aap.event");
  bridge.receive(JSON.parse(mappedTurn2.toJsonString()));

  const interactionEvent = JsonValue.fromNative({
    type: "interactions_upsert",
    interactions: [
      {
        id: "int_approve_1",
        role: "approval",
        blocking: true,
        title: "Run yarn test",
        created_at: "2026-12-21T10:01:02Z",
        actions: [{ id: "allow_once", kind: "button", label: "Allow once" }],
      },
    ],
  });
  const mappedInteraction = aapProto.mapAapWatchEventToBridgeMessage(deviceId, sessionId, interactionEvent);
  bridge.receive(JSON.parse(mappedInteraction.toJsonString()));
  controller.store.flush();
  assert.equal(controller.store.get().messages.length, 3);
  assert.equal(controller.store.get().control.pending.length, 1);
  assert.equal(controller.store.get().control.pending[0].request_id, "int_approve_1");

  // Triggering `controller.interact` -> maps back cleanly through `buildAapInteractRequest`.
  controller.interact("int_approve_1", "allow_once");
  const webInteractMsg = sent.find((m) => m.type === "aap.interact");
  assert.ok(webInteractMsg);
  const rpcInteract = aapProto.buildAapInteractRequest(
    webInteractMsg.session_id,
    webInteractMsg.interaction_id,
    webInteractMsg.action_id,
  );
  assert.deepEqual(rpcInteract.toNative(), {
    session_id: sessionId,
    interaction_id: "int_approve_1",
    action_id: "allow_once",
  });

  // 3. Reconnect snapshot on SAME epoch (`ep_1`) MUST still unwrap to `aap.snapshot` (not `aap.event`).
  const sameEpochReconnect = makeWireSnapshotEvent(sessionId, "ep_1", [
    firstTurn,
    {
      id: "turn_2",
      seq: 2,
      status: "completed",
      started_at: "2026-12-21T10:01:00Z",
      ended_at: "2026-12-21T10:01:10Z",
      items: [
        { id: "u2", seq: 1, type: "user", parts: [{ type: "text", text: "Approve command?" }] },
        { id: "m2", seq: 2, type: "message", parts: [{ type: "text", text: "Tests passed." }] },
      ],
    },
  ]);
  const mappedReconnect = aapProto.mapAapWatchEventToBridgeMessage(deviceId, sessionId, sameEpochReconnect);
  const parsedReconnect = JSON.parse(mappedReconnect.toJsonString());
  assert.equal(parsedReconnect.type, "aap.snapshot");
  bridge.receive(parsedReconnect);
  assert.equal(controller.getMeta().loaded, true);
  assert.equal(controller.store.get().messages.length, 4);

  // 4. Reconnect snapshot on NEW epoch (`ep_2`, e.g. rewind) resets cleanly.
  const newEpochReconnect = makeWireSnapshotEvent(sessionId, "ep_2", [firstTurn]);
  const mappedNewEpoch = aapProto.mapAapWatchEventToBridgeMessage(deviceId, sessionId, newEpochReconnect);
  bridge.receive(JSON.parse(mappedNewEpoch.toJsonString()));
  assert.equal(controller.getMeta().loaded, true);
  assert.equal(controller.store.get().messages.length, 2);

  // 5. Malformed frames are dropped cleanly instead of poisoning the WebView.
  assert.equal(aapProto.mapAapWatchEventToBridgeMessage(deviceId, sessionId, JsonValue.fromString("bad")), null);
  assert.equal(aapProto.mapAapWatchEventToBridgeMessage(deviceId, sessionId, JsonValue.emptyObject()), null);
  assert.equal(
    aapProto.mapAapWatchEventToBridgeMessage(
      deviceId,
      sessionId,
      JsonValue.fromNative({ type: "snapshot", snapshot: "not-an-object" }),
    ),
    null,
  );

  unbind();
});

test("P1-8: preview mode WatchEvent sample passes through the exact same mapper and loads in REAL AapChatController", () => {
  const { bridge } = makeWebTestBridge();
  const controller = new AapChatController(bridge);
  const unbind = controller.bind();
  controller.resetForSession("dev-macbook", "sess-1");

  const previewWatchEvent = aapProto.buildPreviewAapWatchSnapshotEvent("sess-1");
  assert.equal(previewWatchEvent.getField("type")?.asString(), "snapshot");

  const mapped = aapProto.mapAapWatchEventToBridgeMessage("dev-macbook", "sess-1", previewWatchEvent);
  assert.ok(mapped);
  const parsed = JSON.parse(mapped.toJsonString());
  assert.equal(parsed.type, "aap.snapshot");
  bridge.receive(parsed);

  assert.deepEqual(controller.getMeta(), {
    deviceId: "dev-macbook",
    sessionId: "sess-1",
    loaded: true,
    stale: false,
  });
  assert.ok(controller.store.get().messages.length >= 2);
  unbind();
});

// ---------------------------------------------------------------------------
// P2-5: DeviceTunnelPool Epoch Guarding & In-Flight Writeback Prevention
// ---------------------------------------------------------------------------

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeFakeMesh(label) {
  const calls = [];
  let closedCount = 0;
  return {
    label,
    calls,
    get closed() { return closedCount > 0; },
    get closedCount() { return closedCount; },
    close() { closedCount += 1; },
    async unary(service, method, payload, _reqCodec, _resCodec, options) {
      calls.push({ kind: "unary", service, method, payload: payload.toNative(), options });
      return JsonValue.fromNative({ ok: true, label });
    },
    async serverStream(service, method, payload, _reqCodec, _outCodec, options) {
      calls.push({ kind: "stream", service, method, payload: payload.toNative(), options });
      return { label, cancel() {} };
    },
  };
}

function makeOpenTunnelResponse(tunnelId, encrypted = false) {
  return {
    routerUrl: "https://router.agents-anywhere.test",
    credential: encrypted ? `mtun_e2e.${tunnelId}` : `mtun_plain.${tunnelId}`,
    tunnelId,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  };
}

function createTunnelPoolHarness({
  openTunnelImpl,
  clientKeyPairImpl,
  pinnedRecords = new Map(),
  onMeshCreated,
} = {}) {
  const createdMeshes = [];
  const control = {
    async openTunnel(deviceId, e2eKey) {
      return openTunnelImpl(deviceId, e2eKey);
    },
  };
  const auth = {
    user: { label: "Harmony User" },
    async clientKeyPair() {
      if (clientKeyPairImpl) return clientKeyPairImpl();
      return { privateKey: "priv", publicKey: "pub" };
    },
  };
  const trust = {
    get(deviceId) {
      return pinnedRecords.get(deviceId);
    },
  };
  const pool = new tunnelMod.DeviceTunnelPool(control, auth, trust, (grant, identity, opts) => {
    const mesh = makeFakeMesh(`mesh:${grant.tunnelId}`);
    createdMeshes.push({ mesh, grant, identity, opts });
    if (onMeshCreated) onMeshCreated(mesh, grant);
    return mesh;
  });
  return { pool, createdMeshes, pinnedRecords };
}

test("P2-5: normal concurrent acquire coalesces onto a single tunnel and reuses pooled Mesh", async () => {
  const gate = createDeferred();
  let openCalls = 0;
  const { pool, createdMeshes } = createTunnelPoolHarness({
    openTunnelImpl: async () => {
      openCalls += 1;
      return gate.promise;
    },
  });

  const p1 = pool.acquire("dev-1");
  const p2 = pool.acquire("dev-1");
  gate.resolve(makeOpenTunnelResponse("tun-1"));

  const [m1, m2] = await Promise.all([p1, p2]);
  assert.equal(openCalls, 1);
  assert.equal(createdMeshes.length, 1);
  assert.equal(m1, m2);
  assert.equal(m1.closed, false);

  const m3 = await pool.acquire("dev-1");
  assert.equal(m3, m1);
  assert.equal(openCalls, 1);
});

test("P2-5: unpair / invalidate during in-flight open rejects creator and all concurrent waiters without pool writeback", async () => {
  const gate = createDeferred();
  let openCalls = 0;
  const { pool, createdMeshes } = createTunnelPoolHarness({
    openTunnelImpl: async () => {
      openCalls += 1;
      if (openCalls === 1) return gate.promise;
      return makeOpenTunnelResponse("tun-fresh");
    },
  });

  const creator = pool.acquire("dev-1");
  const waiterA = pool.acquire("dev-1");
  const waiterB = pool.acquire("dev-1");

  // Unpair / invalidate while openTunnel is still in flight.
  pool.invalidate("dev-1");
  gate.resolve(makeOpenTunnelResponse("tun-stale"));

  const results = await Promise.allSettled([creator, waiterA, waiterB]);
  for (const r of results) {
    assert.equal(r.status, "rejected");
    assert.ok(r.reason instanceof MeshCallError);
    assert.equal(r.reason.code, ErrorCodes.CANCELLED);
  }
  assert.equal(createdMeshes.length, 0, "stale open should abort before constructing Mesh");

  // Pool must be clean: a subsequent acquire opens a brand-new tunnel.
  const fresh = await pool.acquire("dev-1");
  assert.equal(fresh.label, "mesh:tun-fresh");
  assert.equal(fresh.closed, false);
  assert.equal(openCalls, 2);
});

test("P2-5: closeAll / signOut during in-flight open rejects creator and waiters and never repopulates pool", async () => {
  const gate = createDeferred();
  let openCalls = 0;
  const { pool, createdMeshes } = createTunnelPoolHarness({
    openTunnelImpl: async () => {
      openCalls += 1;
      if (openCalls === 1) return gate.promise;
      return makeOpenTunnelResponse("tun-after-login");
    },
  });

  const creator = pool.acquire("dev-1");
  const waiter = pool.acquire("dev-1");

  pool.closeAll();
  gate.resolve(makeOpenTunnelResponse("tun-pre-logout"));

  const [r1, r2] = await Promise.allSettled([creator, waiter]);
  assert.equal(r1.status, "rejected");
  assert.equal(r2.status, "rejected");
  assert.equal(r1.reason.code, ErrorCodes.CANCELLED);
  assert.equal(r2.reason.code, ErrorCodes.CANCELLED);
  assert.equal(createdMeshes.length, 0);

  // Next sign-in opens cleanly on the new poolEpoch.
  const fresh = await pool.acquire("dev-1");
  assert.equal(fresh.label, "mesh:tun-after-login");
  assert.equal(openCalls, 2);
});

test("P2-5: remove-then-re-add device during open preserves new tunnel regardless of completion order", async () => {
  // Order A: stale open #1 finishes BEFORE fresh open #2.
  {
    const gate1 = createDeferred();
    const gate2 = createDeferred();
    let calls = 0;
    const { pool } = createTunnelPoolHarness({
      openTunnelImpl: async () => {
        calls += 1;
        return calls === 1 ? gate1.promise : gate2.promise;
      },
    });

    const staleCreator = pool.acquire("dev-1");
    const staleWaiter = pool.acquire("dev-1");

    // Device removed/unpaired, then re-added & re-acquired immediately.
    pool.invalidate("dev-1");
    const freshCreator = pool.acquire("dev-1");
    const freshWaiter = pool.acquire("dev-1");

    gate1.resolve(makeOpenTunnelResponse("tun-1-stale"));
    const [s1, s2] = await Promise.allSettled([staleCreator, staleWaiter]);
    assert.equal(s1.status, "rejected");
    assert.equal(s2.status, "rejected");

    gate2.resolve(makeOpenTunnelResponse("tun-2-fresh"));
    const [f1, f2] = await Promise.all([freshCreator, freshWaiter]);
    assert.equal(f1, f2);
    assert.equal(f1.label, "mesh:tun-2-fresh");
    assert.equal(f1.closed, false);
    assert.equal(await pool.acquire("dev-1"), f1);
  }

  // Order B: fresh open #2 finishes BEFORE stale open #1 -> stale #1 must NOT clobber pooled mesh #2!
  {
    const gate1 = createDeferred();
    const gate2 = createDeferred();
    let calls = 0;
    const { pool } = createTunnelPoolHarness({
      openTunnelImpl: async () => {
        calls += 1;
        return calls === 1 ? gate1.promise : gate2.promise;
      },
    });

    const staleCreator = pool.acquire("dev-1");
    const staleWaiter = pool.acquire("dev-1");

    pool.invalidate("dev-1");
    const freshCreator = pool.acquire("dev-1");
    gate2.resolve(makeOpenTunnelResponse("tun-2-fast"));
    const freshMesh = await freshCreator;
    assert.equal(freshMesh.label, "mesh:tun-2-fast");

    // Stale open #1 completes late.
    gate1.resolve(makeOpenTunnelResponse("tun-1-late"));
    const [s1, s2] = await Promise.allSettled([staleCreator, staleWaiter]);
    assert.equal(s1.status, "rejected");
    assert.equal(s2.status, "rejected");

    // Pooled fresh mesh MUST remain intact and unclosed!
    assert.equal(freshMesh.closed, false);
    assert.equal(await pool.acquire("dev-1"), freshMesh);
  }
});

test("P2-5: invalidation during E2EE keyPair fetch or right at Mesh creation immediately closes stale Mesh", async () => {
  // 1. Invalidation while awaiting `auth.clientKeyPair()` for an E2EE device.
  {
    const kpGate = createDeferred();
    const pinned = new Map([["dev-e2e", { deviceId: "dev-e2e", devicePub: "pub-1", requireE2ee: true }]]);
    const { pool, createdMeshes } = createTunnelPoolHarness({
      pinnedRecords: pinned,
      openTunnelImpl: async () => makeOpenTunnelResponse("tun-e2e-1", true),
      clientKeyPairImpl: () => kpGate.promise,
    });
    pool.updateDeviceHint("dev-e2e", "encrypted", "pub-1");

    const p = pool.acquire("dev-e2e");
    // Let openTunnel finish so we pause inside clientKeyPair().
    await new Promise((r) => setTimeout(r, 10));
    pool.invalidate("dev-e2e");
    kpGate.resolve({ privateKey: "priv", publicKey: "client-pub" });

    await assert.rejects(() => p, (err) => err instanceof MeshCallError && err.code === ErrorCodes.CANCELLED);
    assert.equal(createdMeshes.length, 0);
  }

  // 2. Invalidation synchronously inside `meshFactory` -> newly constructed Mesh MUST be closed immediately!
  {
    let poolRef;
    const { pool, createdMeshes } = createTunnelPoolHarness({
      openTunnelImpl: async () => makeOpenTunnelResponse("tun-mid-factory"),
      onMeshCreated: () => {
        poolRef.invalidate("dev-2");
      },
    });
    poolRef = pool;

    const c = pool.acquire("dev-2");
    const w = pool.acquire("dev-2");
    const [r1, r2] = await Promise.allSettled([c, w]);
    assert.equal(r1.status, "rejected");
    assert.equal(r2.status, "rejected");
    assert.equal(createdMeshes.length, 1);
    assert.equal(createdMeshes[0].mesh.closed, true, "stale Mesh created just before invalidation must be closed");
  }
});

test("P1-8 & P2-5: rawUnary and rawServerStream enforce service allowlist and bind CallOptions.instance", async () => {
  const { pool } = createTunnelPoolHarness({
    openTunnelImpl: async () => makeOpenTunnelResponse("tun-rpc"),
  });

  await assert.rejects(
    () => pool.rawUnary("dev-9", "aa.v3.Control", "list_devices", JsonValue.emptyObject()),
    (err) => err instanceof MeshCallError && err.code === ErrorCodes.PERMISSION_DENIED,
  );

  const sendReq = aapProto.buildAapSendRequest("codex:s1", "hello", "msg-99", "auto");
  const res = await pool.rawUnary(
    "dev-9",
    aapProto.AAP_SESSIONS_SERVICE,
    aapProto.AAP_METHOD_SEND,
    sendReq,
    CallOptions.DEFAULT.withIdempotent(true).withIdempotencyKey("msg-99"),
  );
  assert.equal(res.getField("ok")?.asBool(), true);

  const mesh = await pool.acquire("dev-9");
  assert.equal(mesh.calls.length, 1);
  assert.equal(mesh.calls[0].service, "aap.v1.Sessions");
  assert.equal(mesh.calls[0].method, "send");
  assert.equal(mesh.calls[0].options.instance, "dev-9");
  assert.equal(mesh.calls[0].options.idempotent, true);
  assert.equal(mesh.calls[0].options.idempotencyKey, "msg-99");

  await pool.rawServerStream(
    "dev-9",
    aapProto.AAP_SESSIONS_SERVICE,
    aapProto.AAP_METHOD_WATCH,
    aapProto.buildAapWatchRequest("codex:s1"),
  );
  assert.equal(mesh.calls.length, 2);
  assert.equal(mesh.calls[1].kind, "stream");
  assert.equal(mesh.calls[1].options.instance, "dev-9");
});
