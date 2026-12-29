import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { AapError, type CallOptions } from "@anywhere-labs/aap";

import { offlineListAgents } from "../src/cli/offline-ops.js";
import { AGENT_CATALOG, findCatalogAgent, resolveAgentLaunchSpec, scanAgents } from "../src/runtime/agents/agent-catalog.js";
import { MultiAgentAapHub } from "../src/runtime/agents/multi-agent-aap-hub.js";
import { CacheDb } from "../src/storage/cache-db.js";
import { StateDb } from "../src/storage/state-db.js";
import { turnIdFor } from "../src/runtime/agents/workbuddy/model.js";
import {
  LocalWorkBuddyJsonlStore,
  WbipcClient,
  WbipcError,
  WorkBuddyAgentAdapter,
  WorkBuddyChannel,
  WorkBuddyTimelineStore,
  applyStreamChunkToTurn,
  buildWorkBuddyLaunchSpec,
  buildWorkBuddyWindowSuppressorSpec,
  canAutoLaunchWorkBuddyGui,
  computeWbipcProof,
  computeWbipcTicketId,
  connectWbipcWithAutoStart,
  convertContentPartsToWorkBuddyBlocks,
  findInstalledWorkBuddyAppPath,
  isWorkBuddyAutoStartDisabled,
  mapPendingToInteraction,
  mapPlanToChecklist,
  mapQueueItemsToQueuedMessages,
  mapRequestToTurn,
  normalizeWbipcConnectPath,
  openWorkBuddyEnvelope,
  parseWorkBuddyJsonlTools,
  probeWorkBuddyInstallation,
  readWbipcDiscovery,
  readWorkBuddyAccountViaWbipc,
  resolveScopeKey,
  resolveWorkBuddyAppCandidates,
  sealWorkBuddyEnvelope,
  type WorkBuddyChannelCredentials,
  type WorkBuddyRemoteEvent,
  type WorkBuddyTargetInfo,
  type WorkBuddyTransport,
} from "../src/runtime/agents/workbuddy/index.js";

const CALL_OPTS: CallOptions = {};

async function makeTempDir(prefix: string): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), prefix));
}

function createMockWbipcServer(options: {
  socketPath: string;
  endpointLabel?: string;
  ticket: string;
  corruptServerProof?: boolean;
  onHttpFetch?: (params: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>;
  onCancel?: (id: unknown) => void;
}): Promise<{ server: net.Server; close: () => Promise<void> }> {
  const endpointLabel = options.endpointLabel ?? options.socketPath;
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let buf = "";
    let authed = false;
    let clientNonce = "";
    let serverNonce = "";

    const sendFrame = (obj: Record<string, unknown>) => {
      if (!socket.destroyed) socket.write(`${JSON.stringify(obj)}\n`);
    };

    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      while (true) {
        const nl = buf.indexOf("\n");
        if (nl < 0) break;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as Record<string, unknown>;

        if (!authed) {
          if (msg.type === "session_hello") {
            clientNonce = String(msg.client_nonce ?? "");
            serverNonce = crypto.randomBytes(16).toString("base64url");
            const expectedTicketId = computeWbipcTicketId(options.ticket);
            if (msg.ticket_id !== expectedTicketId) {
              sendFrame({ type: "session_hello_error", code: "ticket_invalid" });
              socket.end();
              return;
            }
            const proof = options.corruptServerProof
              ? "bad-proof"
              : computeWbipcProof(options.ticket, "server", 1, endpointLabel, clientNonce, serverNonce);
            sendFrame({
              type: "session_challenge",
              protocol: 1,
              server_nonce: serverNonce,
              server_proof: proof,
            });
            continue;
          }
          if (msg.type === "session_prove") {
            const expectedClientProof = computeWbipcProof(
              options.ticket,
              "client",
              1,
              endpointLabel,
              clientNonce,
              serverNonce,
            );
            if (msg.client_proof !== expectedClientProof) {
              sendFrame({ type: "session_hello_error", code: "ticket_invalid" });
              socket.end();
              return;
            }
            authed = true;
            sendFrame({
              type: "session_hello_ack",
              pipes: ["wb.request", "wb.entitlement"],
              connection_epoch: "epoch_test_1",
            });
            continue;
          }
          continue;
        }

        if (msg.method === "$/cancel") {
          const p = (msg.params ?? {}) as Record<string, unknown>;
          options.onCancel?.(p.id);
          continue;
        }

        const id = msg.id;
        if (msg.method === "broker/GetPipe") {
          sendFrame({
            jsonrpc: "2.0",
            id,
            result: { channel: "wb.request", methods: ["http.fetch"] },
          });
          continue;
        }

        if (msg.method === "wb.request/http.fetch") {
          Promise.resolve(options.onHttpFetch?.((msg.params ?? {}) as Record<string, unknown>))
            .then((res) => {
              if (res !== undefined) {
                const status = typeof res.status === "number" ? res.status : 200;
                const body = res.body !== undefined ? res.body : {};
                sendFrame({
                  jsonrpc: "2.0",
                  id,
                  result: {
                    status,
                    body_b64: Buffer.from(JSON.stringify(body), "utf8").toString("base64"),
                  },
                });
              }
            })
            .catch((err) => {
              sendFrame({
                jsonrpc: "2.0",
                id,
                error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
              });
            });
          continue;
        }

        sendFrame({
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: "Method not found", data: { code: "E_METHOD_UNKNOWN" } },
        });
      }
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.socketPath, () => {
      resolve({
        server,
        close: () =>
          new Promise<void>((done) => {
            for (const s of sockets) s.destroy();
            sockets.clear();
            server.close(() => done());
          }),
      });
    });
  });
}

test("AGENT_CATALOG registers workbuddy as native AAP without args or CLI installers", () => {
  const entry = findCatalogAgent(AGENT_CATALOG, "workbuddy");
  assert.ok(entry);
  assert.equal(entry.protocol, "aap");
  assert.equal(entry.native, "workbuddy");
  assert.equal(entry.supportsArgs, false);
  assert.deepEqual(entry.install, []);

  const resolved = resolveAgentLaunchSpec({
    agentId: "workbuddy",
    catalog: AGENT_CATALOG,
    config: null,
    custom: null,
    program: "/Applications/WorkBuddy.app",
  });
  assert.equal(resolved.ok, true);
  if (resolved.ok) {
    assert.equal(resolved.spec.native, "workbuddy");
    assert.equal(resolved.spec.protocol, "aap");
  }
});

test("normalizeWbipcConnectPath handles Windows unix: prefix and POSIX paths", () => {
  assert.equal(normalizeWbipcConnectPath("unix:\\\\.\\pipe\\wbipc-1234", "win32"), "\\\\.\\pipe\\wbipc-1234");
  assert.equal(normalizeWbipcConnectPath("\\\\.\\pipe\\wbipc-1234", "win32"), "\\\\.\\pipe\\wbipc-1234");
  assert.equal(normalizeWbipcConnectPath("/tmp/wbipc.sock", "darwin"), "/tmp/wbipc.sock");
  assert.equal(normalizeWbipcConnectPath("unix:/tmp/wbipc.sock", "linux"), "unix:/tmp/wbipc.sock");
});

test("probeWorkBuddyInstallation detects running endpoint and macOS app Info.plist version", async (t) => {
  const tmp = await makeTempDir("aa-wb-probe-");
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const configDir = path.join(tmp, ".workbuddy");
  const appPath = path.join(tmp, "WorkBuddy.app");
  await mkdir(path.join(configDir, "wbipc"), { recursive: true });
  await mkdir(path.join(appPath, "Contents"), { recursive: true });
  await writeFile(
    path.join(appPath, "Contents", "Info.plist"),
    `<?xml version="1.0"?><plist><dict><key>CFBundleShortVersionString</key><string>5.12.3</string></dict></plist>`,
    "utf8",
  );
  const sockPath = path.join(tmp, "wb.sock");
  await writeFile(
    path.join(configDir, "wbipc", "endpoint.json"),
    JSON.stringify({ endpoint: sockPath, ticket: "secret-ticket" }),
    "utf8",
  );

  // Stale discovery file without a live listener reports installed=true (app exists) and running=false.
  const stale = await probeWorkBuddyInstallation({
    platform: "darwin",
    env: { WORKBUDDY_CONFIG_DIR: configDir },
    appPaths: [appPath],
  });
  assert.equal(stale.path, appPath);
  assert.equal(stale.version, "5.12.3");
  assert.equal(stale.running, false);

  // Once a live listener accepts connections on the socket, probe reports running=true.
  const liveMock = await createMockWbipcServer({ socketPath: sockPath, ticket: "secret-ticket" });
  t.after(() => liveMock.close());
  const installed = await probeWorkBuddyInstallation({
    platform: "darwin",
    env: { WORKBUDDY_CONFIG_DIR: configDir },
    appPaths: [appPath],
  });
  assert.equal(installed.path, appPath);
  assert.equal(installed.version, "5.12.3");
  assert.equal(installed.running, true);

  const missing = await probeWorkBuddyInstallation({
    platform: "darwin",
    env: { WORKBUDDY_CONFIG_DIR: path.join(tmp, "missing") },
    appPaths: [path.join(tmp, "Missing.app")],
  });
  assert.equal(missing.path, undefined);
  assert.equal(missing.running, false);
});

test("WbipcClient completes mutual HMAC-SHA256 handshake, calls httpFetch, rejects bad server proof, and cancels on timeout", async (t) => {
  const tmp = await makeTempDir("aa-wb-ipc-");
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const socketPath = path.join(tmp, "wbipc.sock");
  const ticket = "test-ticket-value-0123456789";
  let cancelledId: unknown = null;

  const mock = await createMockWbipcServer({
    socketPath,
    ticket,
    onCancel: (id) => {
      cancelledId = id;
    },
    onHttpFetch: async (params) => {
      if (params.path === "/console/accounts") {
        return {
          status: 200,
          body: {
            code: 0,
            data: { accounts: [{ type: "personal", uid: "u_42", nickname: "Alice", email: "alice@example.com" }] },
          },
        };
      }
      if (params.path === "/slow") {
        // Deliberately never resolve to trigger timeout + $/cancel.
        await new Promise(() => {});
      }
      return { status: 401, body: { code: 401, message: "unauthorized" } };
    },
  });
  t.after(() => mock.close());

  const client = await WbipcClient.connect({ endpoint: socketPath, ticket });
  t.after(() => client.close());
  assert.deepEqual(client.pipes, ["wb.request", "wb.entitlement"]);
  assert.equal(client.connectionEpoch, "epoch_test_1");

  const account = await client.httpFetch<{ accounts: Array<{ uid: string; nickname: string }> }>(
    "GET",
    "/console/accounts",
  );
  assert.equal(account.accounts[0]?.uid, "u_42");
  assert.equal(account.accounts[0]?.nickname, "Alice");

  // 401 maps to E_CONSENT_REQUIRED.
  await assert.rejects(
    () => client.httpFetch("GET", "/protected"),
    (err: unknown) => err instanceof WbipcError && err.code === "E_CONSENT_REQUIRED",
  );

  // Timeout emits $/cancel.
  await assert.rejects(
    () => client.httpFetch("GET", "/slow", undefined, { timeoutMs: 60 }),
    (err: unknown) => err instanceof WbipcError && err.code === "E_TIMEOUT",
  );
  await new Promise((r) => setTimeout(r, 40));
  assert.notEqual(cancelledId, null);

  // Bad server proof must fail with E_ENDPOINT_UNTRUSTED.
  const badSock = path.join(tmp, "wbipc-bad.sock");
  const badMock = await createMockWbipcServer({
    socketPath: badSock,
    ticket,
    corruptServerProof: true,
  });
  t.after(() => badMock.close());

  await assert.rejects(
    () => WbipcClient.connect({ endpoint: badSock, ticket }),
    (err: unknown) => err instanceof WbipcError && err.code === "E_ENDPOINT_UNTRUSTED",
  );

  // readWorkBuddyAccountViaWbipc reads discovery file and reports authenticated label.
  const configDir = path.join(tmp, ".workbuddy");
  await mkdir(path.join(configDir, "wbipc"), { recursive: true });
  await writeFile(path.join(configDir, "wbipc", "endpoint.json"), JSON.stringify({ endpoint: socketPath, ticket }), "utf8");
  const auth = await readWorkBuddyAccountViaWbipc({ env: { WORKBUDDY_CONFIG_DIR: configDir } });
  assert.equal(auth.status, "authenticated");
  assert.equal(auth.accountLabel, "Alice");
});

test("WorkBuddy envelope AES-256-GCM + HMAC-SHA256 seal/open, tamper rejection, and scope key resolution", () => {
  const encKey = crypto.randomBytes(32).toString("base64");
  const signKey = crypto.randomBytes(32).toString("base64");
  const creds: Pick<WorkBuddyChannelCredentials, "keyVersion" | "encryptionKeys" | "signingKeys"> = {
    keyVersion: 7,
    encryptionKeys: {
      "executor:*": encKey,
      "convmsg:#u_1": encKey,
      "exact:chan": encKey,
    },
    signingKeys: {
      "executor:*": signKey,
      "convmsg:#u_1": signKey,
      "exact:chan": signKey,
    },
  };

  assert.equal(resolveScopeKey(creds.encryptionKeys, "exact:chan"), encKey);
  assert.equal(resolveScopeKey(creds.encryptionKeys, "convmsg:room#u_1"), encKey);
  assert.equal(resolveScopeKey(creds.encryptionKeys, "executor:dev_1"), encKey);
  assert.throws(() => resolveScopeKey(creds.encryptionKeys, "other:room"), /CHANNEL_SCOPE_NOT_GRANTED/);

  const payload = { id: "req_1", method: "wb:conversations:list", args: [{ limit: 20 }] };
  const envelope = sealWorkBuddyEnvelope(payload, creds, "executor:dev_1", "client_dev_1");
  const opened = openWorkBuddyEnvelope(envelope as unknown as Record<string, unknown>, creds, "executor:dev_1");
  assert.deepEqual(JSON.parse(opened.toString("utf8")), payload);

  // Tampered ciphertext must fail HMAC verification before decryption.
  assert.throws(
    () =>
      openWorkBuddyEnvelope(
        { ...envelope, ciphertext: Buffer.from("tampered").toString("base64") },
        creds,
        "executor:dev_1",
      ),
    /INVALID_SIGNATURE/,
  );

  // Wrong key version must fail fast.
  assert.throws(
    () => openWorkBuddyEnvelope({ ...envelope, keyVersion: 99 }, creds, "executor:dev_1"),
    /INVALID_ENVELOPE/,
  );
});

test("WorkBuddyChannel enforces www.workbuddy.cn host allowlist for WS and publish URLs", async () => {
  const fakeWbipc = {
    pipes: ["wb.request"],
    connectionEpoch: "e1",
    getPipe: async () => ({ channel: "wb.request", methods: ["http.fetch"] }),
    httpFetch: async <T = Record<string, unknown>>(_m: string, urlPath: string): Promise<T> => {
      if (urlPath === "/console/accounts") {
        return { accounts: [{ type: "personal", uid: "u_1", nickname: "Bob" }] } as T;
      }
      if (urlPath.includes("/devices/online")) {
        return { devices: [{ deviceId: "dev_local", displayName: "Mac", remoteViewFlag: 1, onlineFlag: 1 }] } as T;
      }
      if (urlPath === "/edge-cloud/credentials") {
        return {
          cfWsUrl: "wss://evil.example.com/ws",
          apisixPublishUrl: "https://www.workbuddy.cn/publish",
          connectToken: "tok",
          publishToken: "pub",
          keyVersion: 1,
          encryptionKeys: {},
          signingKeys: {},
        } as T;
      }
      throw new Error(`unexpected ${urlPath}`);
    },
    close: () => {},
  };

  await assert.rejects(
    () =>
      WorkBuddyChannel.connect({
        connectWbipc: async () => fakeWbipc,
        targetDeviceId: "dev_local",
      }),
    (err: unknown) => err instanceof AapError && /Untrusted WorkBuddy channel host/u.test(err.message),
  );
});

test("LocalWorkBuddyJsonlStore parses function_call/function_call_result and guards unsafe session IDs", async (t) => {
  const tmp = await makeTempDir("aa-wb-jsonl-");
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const sample = [
    JSON.stringify({ type: "function_call", callId: "call_1", name: "Bash", arguments: JSON.stringify({ command: "ls -la" }) }),
    JSON.stringify({ type: "function_call_result", callId: "call_1", output: "README.md\nsrc\n", status: "success" }),
    "not valid json",
    JSON.stringify({ type: "function_call", callId: "call_2", name: "Read", arguments: "plain-arg" }),
  ].join("\n");

  const parsed = parseWorkBuddyJsonlTools(sample);
  assert.equal(parsed.size, 2);
  assert.deepEqual(parsed.get("call_1")?.input, { command: "ls -la" });
  assert.equal(parsed.get("call_1")?.output, "README.md\nsrc\n");
  assert.equal(parsed.get("call_2")?.input, "plain-arg");

  const projDir = path.join(tmp, "projects", "-Users-me-repo");
  await mkdir(projDir, { recursive: true });
  await writeFile(path.join(projDir, "sess_abc.jsonl"), sample, "utf8");

  const store = new LocalWorkBuddyJsonlStore(tmp, true);
  const tools = await store.readToolDetails("sess_abc");
  assert.deepEqual(tools.get("call_1")?.input, { command: "ls -la" });
  // Path traversal sessionId must be rejected safely.
  assert.equal((await store.readToolDetails("../etc/passwd")).size, 0);

  // Disabled store returns empty map without touching disk.
  const disabledStore = new LocalWorkBuddyJsonlStore(tmp, false);
  assert.equal((await disabledStore.readToolDetails("sess_abc")).size, 0);
});

test("model projections handle thinking, local tool enrichment, stream chunks, pending forms, plans, queues, and timeline paging", async (t) => {
  const tmp = await makeTempDir("aa-wb-model-");
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const localTools = parseWorkBuddyJsonlTools(
    [
      JSON.stringify({ type: "function_call", callId: "c1", name: "Bash", arguments: JSON.stringify({ command: "echo hi" }) }),
      JSON.stringify({ type: "function_call_result", callId: "c1", output: "hi\n", status: "success" }),
    ].join("\n"),
  );

  const turn = mapRequestToTurn({
    sessionId: "s1",
    seq: 100,
    fallbackIso: "2026-12-14T00:00:00.000Z",
    clientMsgId: "cm_1",
    localTools,
    request: {
      id: "req_1",
      state: "completed",
      timestamp: 1_765_670_400_000,
      userMessage: [{ type: "text", text: "Run echo hi" }],
      assistantMessage: [
        { type: "reasoning", text: "Need to run Bash." },
        { type: "tool", toolCallId: "c1", toolName: "Bash", summary: "Ran bash", status: "success" },
        { type: "tool", toolCallId: "c2", toolName: "Read", summary: "Read README.md", status: "success" },
        { type: "text", text: "Done: hi" },
      ],
    },
  });

  assert.equal(turn.status, "completed");
  assert.equal(turn.items.find((i) => i.type === "thinking")?.text, "Need to run Bash.");
  const enrichedTool = turn.items.find((i) => i.type === "tool" && i.title === "Bash");
  assert.ok(enrichedTool && enrichedTool.type === "tool");
  assert.deepEqual(enrichedTool.input, { command: "echo hi" });
  assert.equal(enrichedTool.output, "hi\n");
  const fallbackTool = turn.items.find((i) => i.type === "tool" && i.title === "Read");
  assert.ok(fallbackTool && fallbackTool.type === "tool");
  assert.deepEqual(fallbackTool.input, { summary: "Read README.md" });

  // Live stream deltas
  let streamingTurn = mapRequestToTurn({
    sessionId: "s1",
    seq: 101,
    fallbackIso: "2026-12-14T00:00:00.000Z",
    request: { id: "req_2", state: "running", userMessage: "Hello" },
  });
  streamingTurn = applyStreamChunkToTurn(streamingTurn, {
    update: { sessionUpdate: "agent_thought_chunk", content: { text: "Thinking..." } },
  })!;
  streamingTurn = applyStreamChunkToTurn(streamingTurn, {
    update: { sessionUpdate: "agent_message_chunk", content: { text: "Hel" } },
  })!;
  streamingTurn = applyStreamChunkToTurn(streamingTurn, {
    update: { sessionUpdate: "agent_message_chunk", content: { text: "lo!" } },
  })!;
  assert.equal(streamingTurn.items.find((i) => i.type === "thinking")?.text, "Thinking...");
  const msg = streamingTurn.items.find((i) => i.type === "message");
  assert.ok(msg && msg.type === "message");
  assert.equal(msg.parts[0]?.type === "text" ? msg.parts[0].text : "", "Hello!");

  // Pending interactions: approval, question form, and desktop-only notice
  const approval = mapPendingToInteraction({
    pendingId: "p_approve",
    toolName: "Bash",
    title: "Allow Bash?",
    options: [
      { optionId: "allow_once", label: "Allow once" },
      { optionId: "reject", label: "Deny" },
    ],
  });
  assert.equal(approval?.interaction.role, "approval");
  assert.equal(approval?.desktopOnly, false);
  assert.equal(approval?.interaction.actions.length, 2);

  const form = mapPendingToInteraction({
    pendingId: "p_q",
    title: "Pick target",
    questions: [
      { id: "env", question: "Environment?", options: [{ label: "Staging", value: "staging" }, { label: "Prod", value: "prod" }] },
      { id: "tags", question: "Tags?", multiSelect: true, options: ["a", "b"] },
    ],
  });
  assert.equal(form?.interaction.role, "question");
  assert.equal(form?.isQuestionForm, true);
  assert.equal(form?.interaction.actions[0]?.kind, "form");

  const desktopOnly = mapPendingToInteraction({
    pendingId: "p_plugin",
    inputType: "plugin_recommendation",
    title: "Reconnect Feishu",
  });
  assert.equal(desktopOnly?.desktopOnly, true);
  assert.equal(desktopOnly?.interaction.role, "notice");

  // Plan checklist + native queue items + content parts conversion
  const checklist = mapPlanToChecklist({
    entries: [
      { id: "1", content: "Read code", status: "completed" },
      { id: "2", content: "Write tests", status: "in_progress" },
    ],
  });
  assert.deepEqual(
    checklist.map((c) => [c.id, c.status]),
    [
      ["1", "completed"],
      ["2", "in_progress"],
    ],
  );

  const queued = mapQueueItemsToQueuedMessages([{ id: "q1", text: "Follow up", createdAt: 1_765_670_400_000 }]);
  assert.equal(queued.length, 1);
  assert.equal(queued[0]?.id, "q1");

  const imgFile = path.join(tmp, "dot.png");
  await writeFile(imgFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const blocks = await convertContentPartsToWorkBuddyBlocks([
    { type: "text", text: "Inspect this" },
    { type: "attachment", path: imgFile, media_type: "image/png", name: "dot.png" },
    { type: "file_ref", path: "/tmp/example.ts", label: "example.ts" },
  ]);
  assert.equal(blocks.length, 3);
  assert.equal(blocks[1]?.type, "image");
  assert.equal(typeof blocks[1]?.data, "string");
  assert.equal(blocks[2]?.type, "resource_link");

  // TimelineStore prepending and divergence reset
  const store = new WorkBuddyTimelineStore("s1");
  const first = store.merge({ records: [{ id: "r2" }, { id: "r3" }], hasOlder: true }, false);
  assert.equal(first.reset, false);
  const older = store.merge({ records: [{ id: "r1" }], hasOlder: false }, true);
  assert.equal(older.reset, false);
  assert.equal(store.records.map((r) => r.id).join(","), "r1,r2,r3");
  assert.equal(store.seqOf("r1") < store.seqOf("r2"), true);
  const diverged = store.merge({ records: [{ id: "r99" }], hasOlder: false }, false);
  assert.equal(diverged.reset, true);
  assert.deepEqual(store.records.map((r) => r.id), ["r99"]);
});

test("WorkBuddyAgentAdapter drives full AAP session lifecycle, queue, selections, approvals, commands, and realtime push", async (t) => {
  const tmp = await makeTempDir("aa-wb-adapter-");
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const eventListeners = new Set<(event: WorkBuddyRemoteEvent) => void>();
  const calls: Array<{ method: string; args: readonly unknown[] }> = [];

  const sessions = new Map<string, Record<string, unknown>>([
    [
      "conv_1",
      {
        id: "conv_1",
        title: "Initial Task",
        state: "idle",
        updatedAt: 1_765_670_400_000,
        createdAt: 1_765_670_300_000,
        pinned: false,
        unread: true,
        space: { id: "ws_1", name: "repo", cwd: tmp },
        configManager: {
          modelId: "claude-sonnet",
          permissionMode: "default",
          thoughtLevel: "medium",
          mode: "agent",
          expertId: "",
          workspaceId: "ws_1",
        },
      },
    ],
  ]);

  const requestsByConv = new Map<string, Array<Record<string, unknown>>>([
    [
      "conv_1",
      [
        {
          id: "req_init",
          requestSeq: 1,
          state: "completed",
          timestamp: 1_765_670_350_000,
          userMessage: [{ type: "text", text: "Hi WorkBuddy" }],
          assistantMessage: [{ type: "text", text: "Hello!" }],
        },
      ],
    ],
  ]);

  let queueItems: Array<Record<string, unknown>> = [];
  let pendingInfo: Record<string, unknown> | null = null;

  const target: WorkBuddyTargetInfo = {
    uid: "u_1",
    accountLabel: "Alice",
    targetDeviceId: "dev_local",
    targetDeviceName: "MacBook",
    appVersion: "5.12.3",
    isLocalMachine: true,
    configDir: tmp,
  };

  let generation = 1;
  const mockTransport: WorkBuddyTransport = {
    target,
    get generation() { return generation; },
    connected: true,
    ensureConnected: async () => {},
    onEvent: (fn) => {
      eventListeners.add(fn);
      return () => eventListeners.delete(fn);
    },
    onDisconnect: () => () => {},
    close: async () => {},
    invoke: async <T = unknown>(method: string, args: readonly unknown[] = []): Promise<T> => {
      calls.push({ method, args });
      switch (method) {
        case "wb:conversations:list":
          return { items: [...sessions.values()] } as T;
        case "wb:conversations:get": {
          const sid = String(args[0]);
          const row = sessions.get(sid);
          if (!row) throw new AapError("not_found", "not found");
          return row as T;
        }
        case "wb:conversations:requests": {
          const sid = String(args[0]);
          return { items: requestsByConv.get(sid) ?? [], hasOlder: false } as T;
        }
        case "wb:conversations:getPendingInfo":
          return (pendingInfo ?? {}) as T;
        case "wb:conversations:queueItems":
          return { items: queueItems } as T;
        case "wb:conversations:create": {
          const created = {
            id: "conv_new",
            title: "新对话",
            state: "idle",
            updatedAt: Date.now(),
            createdAt: Date.now(),
            space: { id: "ws_1", cwd: tmp },
            configManager: { modelId: "claude-sonnet", permissionMode: "default", thoughtLevel: "medium", mode: "agent" },
          };
          sessions.set("conv_new", created);
          requestsByConv.set("conv_new", []);
          return created as T;
        }
        case "wb:conversations:sendPrompt": {
          const sid = String(args[0]);
          const opts = (args[2] ?? {}) as Record<string, unknown>;
          if (opts.queueDelivery === "queue") {
            const qid = `q_${queueItems.length + 1}`;
            queueItems.push({ id: qid, content: args[1], createdAt: Date.now() });
            return { queued: true, queueItemId: qid } as T;
          }
          const reqId = `req_${Date.now()}`;
          const row = sessions.get(sid);
          if (row) row.state = "running";
          const list = requestsByConv.get(sid) ?? [];
          list.push({
            id: reqId,
            requestSeq: list.length + 1,
            state: "running",
            timestamp: Date.now(),
            userMessage: args[1],
            assistantMessage: [],
          });
          requestsByConv.set(sid, list);
          return { requestId: reqId } as T;
        }
        case "wb:conversations:queueDelete": {
          const qid = String(args[1]);
          queueItems = queueItems.filter((q) => q.id !== qid);
          return { ok: true } as T;
        }
        case "wb:conversations:queueSendNow": {
          const qid = String(args[1]);
          queueItems = queueItems.filter((q) => q.id !== qid);
          return { ok: true } as T;
        }
        case "wb:conversations:cancelByUser":
        case "wb:conversations:cancel": {
          const row = sessions.get(String(args[0]));
          if (row) row.state = "idle";
          return { ok: true } as T;
        }
        case "wb:conversations:rename": {
          const row = sessions.get(String(args[0]));
          if (row) row.title = String(args[1]);
          return { ok: true } as T;
        }
        case "wb:conversations:fork": {
          const forked = { ...sessions.get(String(args[0]))!, id: "conv_forked", title: "Forked" };
          sessions.set("conv_forked", forked);
          requestsByConv.set("conv_forked", [...(requestsByConv.get(String(args[0])) ?? [])]);
          return forked as T;
        }
        case "wb:conversations:delete": {
          sessions.delete(String(args[0]));
          return { ok: true } as T;
        }
        case "wb:conversations:pin":
        case "wb:conversations:unpin": {
          const row = sessions.get(String(args[0]));
          if (row) row.pinned = method.endsWith(":pin");
          return { ok: true } as T;
        }
        case "wb:conversations:markRead": {
          const row = sessions.get(String(args[0]));
          if (row) row.unread = false;
          return { ok: true } as T;
        }
        case "wb:conversations:configSetModel": {
          const row = sessions.get(String(args[0])) as { configManager?: Record<string, unknown> } | undefined;
          if (row?.configManager) row.configManager.model = String(args[1]);
          return { ok: true } as T;
        }
        case "wb:conversations:configSetPermissionMode": {
          const row = sessions.get(String(args[0])) as { configManager?: Record<string, unknown> } | undefined;
          if (row?.configManager) row.configManager.permissionMode = String(args[1]);
          return { ok: true } as T;
        }
        case "wb:conversations:configSetThoughtLevel": {
          const row = sessions.get(String(args[0])) as { configManager?: Record<string, unknown> } | undefined;
          if (row?.configManager) row.configManager.thoughtLevel = String(args[1]);
          return { ok: true } as T;
        }
        case "wb:conversations:configSetMode":
        case "wb:conversations:configSetExpert":
        case "wb:conversations:configSetWorkspace":
          return { ok: true } as T;
        case "wb:conversations:resolvePending":
        case "wb:conversations:rejectPending":
          pendingInfo = null;
          return { ok: true } as T;
        case "wb:models:list":
          return {
            items: [
              { id: "claude-sonnet", name: "Claude Sonnet", supportsReasoning: true, supportsImages: true },
              { id: "gpt-5", name: "GPT-5", supportsReasoning: true, supportsImages: true },
            ],
          } as T;
        case "wb:models:listCustom":
        case "wb:experts:list":
        case "wb:skills:list":
        case "wb:connectors:list":
        case "wb:automations:list":
        case "wb:artifacts:list":
        case "wb:changes:manifests":
          return { items: [] } as T;
        case "wb:workspaces:list":
          return { items: [{ id: "ws_1", name: "repo", cwd: tmp }] } as T;
        default:
          return {} as T;
      }
    },
  };

  const adapter = await WorkBuddyAgentAdapter.connect({
    transport: mockTransport,
    defaultCwd: tmp,
    listPollMs: 60_000,
    activePollMs: 60_000,
    idlePollMs: 60_000,
  });
  t.after(() => adapter.close());

  const initialCalls = calls.length;
  assert.equal(adapter.canRestart(), true);
  generation++;
  assert.equal(adapter.canRestart(), false, "a reconnected channel needs a fresh session list");
  assert.equal(calls.length, initialCalls, "restart checks must stay local");
  await adapter.getSessions({}, CALL_OPTS);
  assert.equal(adapter.canRestart(), true);

  // 1. Agent descriptor & context
  const { agents } = await adapter.getAgents({}, CALL_OPTS);
  assert.equal(agents[0]?.id, "workbuddy");
  assert.equal(agents[0]?.auth?.status, "authenticated");
  assert.equal(agents[0]?.auth?.account_label, "Alice");

  const ctx = await adapter.inspectContext({ agent: "workbuddy", cwd: tmp }, CALL_OPTS);
  assert.equal(ctx.agent.id, "workbuddy");
  assert.ok(ctx.selections.some((s) => s.id === "model"));
  assert.ok(ctx.commands.some((c) => c.id === "wb-status"));
  // Reasoning effort reports ordered stops without fabricating a default value or reordering options.
  const initialThought = ctx.selections.find((s) => s.id === "thought_level");
  assert.ok(initialThought);
  assert.equal(initialThought.value, undefined);
  assert.deepEqual(
    initialThought.options?.map((o) => o.value),
    ["low", "medium", "high"],
  );
  for (const level of ["low", "medium", "high"] as const) {
    const drafted = await adapter.inspectContext(
      { agent: "workbuddy", cwd: tmp, draft_selections: { thought_level: level } },
      CALL_OPTS,
    );
    const thoughtSel = drafted.selections.find((s) => s.id === "thought_level");
    assert.equal(thoughtSel?.value, level);
    assert.deepEqual(
      thoughtSel?.options?.map((o) => o.value),
      ["low", "medium", "high"],
    );
  }

  // 2. Sessions & snapshot
  const listed = await adapter.getSessions({ agent: "workbuddy" }, CALL_OPTS);
  assert.equal(listed.sessions.length, 1);
  assert.equal(listed.sessions[0]?.id, "conv_1");

  const snap = await adapter.getSnapshot({ session_id: "conv_1" }, CALL_OPTS);
  assert.equal(snap.session.title, "Initial Task");
  const timeline = await adapter.getTimeline({ session_id: "conv_1", max_turns: 20 }, CALL_OPTS);
  assert.equal(timeline.turns.length, 1);

  // 3. Selections
  await adapter.setSelections(
    { session_id: "conv_1", values: { model: "gpt-5", thought_level: "high", permission: "fullAccess" } },
    CALL_OPTS,
  );
  assert.ok(calls.some((c) => c.method === "wb:conversations:configSetModel" && c.args[1] === "gpt-5"));
  assert.ok(calls.some((c) => c.method === "wb:conversations:configSetThoughtLevel" && c.args[1] === "high"));
  assert.ok(calls.some((c) => c.method === "wb:conversations:configSetPermissionMode" && c.args[1] === "fullAccess"));
  const snapAfterSel = await adapter.getSnapshot({ session_id: "conv_1" }, CALL_OPTS);
  const activeThought = snapAfterSel.session.selections?.find((s) => s.id === "thought_level");
  assert.equal(activeThought?.value, "high");
  assert.deepEqual(
    activeThought?.options?.map((o) => o.value),
    ["low", "medium", "high"],
  );

  // 4. Send, native queue, promote, cancel, interrupt
  assert.equal(adapter.canRestart(), true);
  for (const fn of eventListeners) {
    fn({ type: "wb.event.v1", event: "wb:conversation:stateChange", conversationId: "conv_1", payload: { to: "running" } });
  }
  assert.equal(adapter.canRestart(), false, "the new turn can precede the history update");
  const sent = await adapter.send(
    { session_id: "conv_1", client_msg_id: "cm_start", parts: [{ type: "text", text: "Start work" }] },
    CALL_OPTS,
  );
  assert.equal(sent.outcome, "started");

  const queuedRes = await adapter.send(
    { session_id: "conv_1", client_msg_id: "cm_queue", parts: [{ type: "text", text: "Queued item" }], delivery: "queue" },
    CALL_OPTS,
  );
  assert.equal(queuedRes.outcome, "queued");
  assert.ok(queuedRes.queue_id);

  await adapter.promoteQueued({ session_id: "conv_1", queue_id: queuedRes.queue_id!, mode: "steer" }, CALL_OPTS);
  assert.ok(calls.some((c) => c.method === "wb:conversations:queueSendNow"));

  await adapter.interrupt({ session_id: "conv_1" }, CALL_OPTS);
  assert.ok(calls.some((c) => c.method === "wb:conversations:cancelByUser" || c.method === "wb:conversations:cancel"));

  // 5. Pending approval + AskUserQuestion interact
  pendingInfo = {
    pendingId: "p_1",
    toolName: "Bash",
    title: "Run tests?",
    options: [{ optionId: "allow_once", label: "Allow" }],
  };
  await adapter.runCommand({ session_id: "conv_1", command_id: "wb-refresh" }, CALL_OPTS);
  const snapWithPending = await adapter.getSnapshot({ session_id: "conv_1" }, CALL_OPTS);
  assert.equal(snapWithPending.interactions.length, 1);
  assert.equal(adapter.canRestart(), false);
  const resolved = await adapter.interact(
    { session_id: "conv_1", interaction_id: snapWithPending.interactions[0]!.id, action_id: "allow_once" },
    CALL_OPTS,
  );
  assert.equal(resolved.resolved, true);
  assert.ok(calls.some((c) => c.method === "wb:conversations:resolvePending" && c.args[1] === "p_1"));

  // 6. Realtime push: planUpdate updates checklist slot
  for (const fn of eventListeners) {
    fn({
      type: "wb.event.v1",
      event: "wb:conversation:planUpdate",
      deviceId: "dev_local",
      conversationId: "conv_1",
      payload: {
        conversationId: "conv_1",
        entries: [{ id: "step1", content: "Ship WorkBuddy", status: "in_progress" }],
      },
    });
  }
  const snapAfterPlan = await adapter.getSnapshot({ session_id: "conv_1" }, CALL_OPTS);
  assert.equal(snapAfterPlan.slots.some((s) => s.kind === "checklist"), true);

  // 7. Rename, action, command, fork, create & delete
  await adapter.renameSession({ session_id: "conv_1", title: "Renamed Task" }, CALL_OPTS);
  assert.equal(sessions.get("conv_1")?.title, "Renamed Task");

  const statusCmd = await adapter.runCommand({ session_id: "conv_1", command_id: "wb-status" }, CALL_OPTS);
  assert.ok(statusCmd.notice && statusCmd.notice.length > 0);

  await adapter.runSessionAction({ session_id: "conv_1", action_id: "pin" }, CALL_OPTS);
  assert.equal(sessions.get("conv_1")?.pinned, true);

  const forked = await adapter.forkSession({ session_id: "conv_1" }, CALL_OPTS);
  assert.equal(forked.session.id, "conv_forked");

  const created = await adapter.createSession({ agent: "workbuddy", cwd: tmp }, CALL_OPTS);
  assert.equal(created.session.id, "conv_new");
  assert.equal(
    calls.some((c) => c.method === "wb:conversations:configSetThoughtLevel" && c.args[0] === "conv_new"),
    false,
    "createSession without explicit thought_level should not override WorkBuddy default behavior",
  );

  await adapter.deleteSession({ session_id: "conv_new" }, CALL_OPTS);
  assert.equal(sessions.has("conv_new"), false);
});

test("legacy custom_agents row colliding with built-in catalog ID never crashes scanAgents or hijacks built-in WorkBuddy", async (t) => {
  const dir = await makeTempDir("aa-workbuddy-collision-");
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const stateDb = new StateDb(dir);
  const cacheDb = new CacheDb(dir);
  t.after(() => {
    cacheDb.close();
    stateDb.close();
  });

  // Simulate a device that previously added a custom `workbuddy` wrapper before v3.0.0-beta.6 made it built-in.
  stateDb.upsertCustomAgent({
    agentId: "workbuddy",
    name: "Legacy Custom WorkBuddy",
    protocol: "aap",
    command: "/nonexistent/legacy-workbuddy-aap",
    args: ["aap", "--write"],
    env: {},
    enabled: false,
  });
  stateDb.upsertCustomAgent({
    agentId: "my-custom",
    name: "My Custom Agent",
    protocol: "acp",
    command: "/usr/bin/my-custom",
    args: [],
    env: {},
    enabled: false,
  });

  const probeBinary = async () => ({ path: "/mock/bin" });
  const probeTool = async () => false;

  const scanned = await scanAgents({
    catalog: AGENT_CATALOG,
    customAgents: stateDb.listCustomAgents(),
    cacheDb,
    forceRefresh: true,
    probeBinary,
    probeTool,
  });
  assert.equal(scanned.filter((e) => e.agent_id === "workbuddy").length, 1);
  assert.equal(scanned.find((e) => e.agent_id === "workbuddy")?.kind, "builtin");
  assert.equal(scanned.filter((e) => e.agent_id === "my-custom").length, 1);
  assert.equal(scanned.find((e) => e.agent_id === "my-custom")?.kind, "custom");

  // Second scan hits cache without error or duplicate entries.
  const cachedScan = await scanAgents({
    catalog: AGENT_CATALOG,
    customAgents: stateDb.listCustomAgents(),
    cacheDb,
    forceRefresh: false,
    probeBinary,
    probeTool,
  });
  assert.equal(cachedScan.filter((e) => e.agent_id === "workbuddy").length, 1);

  const hub = new MultiAgentAapHub({
    stateDb,
    cacheDb,
    catalog: AGENT_CATALOG,
    probeBinary,
    probeTool,
  });
  t.after(async () => {
    await hub.dispose();
  });

  assert.equal(hub.knownAgentIds().filter((id) => id === "workbuddy").length, 1);
  assert.equal(hub.runtimeInfo("workbuddy").kind, "builtin");
  assert.equal(hub.runtimeInfo("workbuddy").name, "WorkBuddy");
  assert.equal(hub.runtimeInfo("my-custom").kind, "custom");

  const resolved = await hub.resolveSpec("workbuddy");
  assert.equal(resolved.ok, true);
  if (resolved.ok) {
    assert.equal(resolved.spec.native, "workbuddy");
    assert.notEqual(resolved.spec.command, "/nonexistent/legacy-workbuddy-aap");
  }

  const offline = await offlineListAgents({ dataDir: dir, probeBinary }, true);
  assert.equal(offline.agents.filter((a) => a.agent_id === "workbuddy").length, 1);
  assert.equal(offline.agents.find((a) => a.agent_id === "workbuddy")?.kind, "builtin");
  assert.equal(offline.agents.find((a) => a.agent_id === "my-custom")?.kind, "custom");
});

test("connectWbipcWithAutoStart launches installed WorkBuddy once, deduplicates concurrent starts, and respects headless/opt-out guards", async (t) => {
  const tmp = await makeTempDir("aa-wb-autostart-");
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const configDir = path.join(tmp, ".workbuddy");
  const appPath = path.join(tmp, "WorkBuddy.app");
  await mkdir(path.join(configDir, "wbipc"), { recursive: true });
  await mkdir(appPath, { recursive: true });
  const sockPath = path.join(tmp, "wbipc.sock");
  const ticket = "autostart-ticket-123456";

  // Helper checks
  assert.equal(isWorkBuddyAutoStartDisabled({}), false);
  assert.equal(isWorkBuddyAutoStartDisabled({ WORKBUDDY_NO_AUTO_START: "1" }), true);
  assert.equal(isWorkBuddyAutoStartDisabled({ WORKBUDDY_NO_AUTO_START: "true" }), true);
  assert.equal(canAutoLaunchWorkBuddyGui("darwin", {}), true);
  assert.equal(canAutoLaunchWorkBuddyGui("win32", {}), true);
  assert.equal(canAutoLaunchWorkBuddyGui("linux", {}), false);
  assert.equal(canAutoLaunchWorkBuddyGui("linux", { DISPLAY: ":0" }), true);
  assert.equal(canAutoLaunchWorkBuddyGui("linux", { WAYLAND_DISPLAY: "wayland-0" }), true);

  // OS-native background launch command specs (macOS hidden/background, Windows minimized, Linux detached)
  assert.deepEqual(buildWorkBuddyLaunchSpec("/Applications/WorkBuddy.app", "darwin"), {
    file: "/usr/bin/open",
    args: ["-g", "-j", "-a", "/Applications/WorkBuddy.app"],
    mode: "wait_exit",
  });
  const winSpec = buildWorkBuddyLaunchSpec("C:\\Users\\O'Brien\\AppData\\Local\\Programs\\WorkBuddy\\WorkBuddy.exe", "win32");
  assert.equal(winSpec.file, "powershell.exe");
  assert.equal(winSpec.mode, "wait_exit");
  assert.ok(winSpec.args.includes("-WindowStyle") && winSpec.args.includes("Hidden"));
  assert.match(winSpec.args[winSpec.args.length - 1] ?? "", /Start-Process -FilePath 'C:\\Users\\O''Brien\\.*WorkBuddy\.exe' -WindowStyle Minimized/);
  assert.deepEqual(buildWorkBuddyLaunchSpec("/opt/WorkBuddy/workbuddy", "linux"), {
    file: "/opt/WorkBuddy/workbuddy",
    args: [],
    mode: "detached",
  });

  // OS-native startup window suppressor specs (macOS AppKit hide + focus restore, Windows Win32 SW_MINIMIZE)
  const macSuppress = buildWorkBuddyWindowSuppressorSpec("/Applications/WorkBuddy.app", "darwin", {
    bundleId: "com.tencent.workbuddy.mac",
    durationMs: 6_000,
  });
  assert.ok(macSuppress);
  assert.equal(macSuppress.file, "/usr/bin/osascript");
  assert.equal(macSuppress.args[0], "-l");
  assert.equal(macSuppress.args[1], "JavaScript");
  assert.match(macSuppress.args[3] ?? "", /NSRunningApplication\.runningApplicationsWithBundleIdentifier/);
  assert.match(macSuppress.args[3] ?? "", /app\.hide/);

  const winSuppress = buildWorkBuddyWindowSuppressorSpec(
    "C:\\Users\\dev\\AppData\\Local\\Programs\\WorkBuddy\\WorkBuddy.exe",
    "win32",
    { durationMs: 8_000 },
  );
  assert.ok(winSuppress);
  assert.equal(winSuppress.file, "powershell.exe");
  assert.match(winSuppress.args[winSuppress.args.length - 1] ?? "", /ShowWindowAsync\(hWnd, 6\)/);
  assert.match(winSuppress.args[winSuppress.args.length - 1] ?? "", /Get-Process -Name 'WorkBuddy'/);
  assert.equal(buildWorkBuddyWindowSuppressorSpec("/opt/WorkBuddy/workbuddy", "linux"), null);

  // 1. Opt-out via autoStart: false or env must NOT launch
  let launchCalls = 0;
  await assert.rejects(
    () =>
      connectWbipcWithAutoStart({
        configDir,
        platform: "darwin",
        appPaths: [appPath],
        autoStart: false,
        launchApp: async () => {
          launchCalls += 1;
        },
      }),
    (err: unknown) => err instanceof WbipcError && err.code === "E_NOT_WORKBUDDY",
  );
  assert.equal(launchCalls, 0);

  await assert.rejects(
    () =>
      connectWbipcWithAutoStart({
        configDir,
        platform: "darwin",
        env: { WORKBUDDY_NO_AUTO_START: "1" },
        appPaths: [appPath],
        launchApp: async () => {
          launchCalls += 1;
        },
      }),
    (err: unknown) => err instanceof WbipcError && err.code === "E_NOT_WORKBUDDY",
  );
  assert.equal(launchCalls, 0);

  // 2. Headless Linux refuses GUI launch cleanly without spawning
  await assert.rejects(
    () =>
      connectWbipcWithAutoStart({
        configDir,
        platform: "linux",
        env: {},
        appPaths: [appPath],
        launchApp: async () => {
          launchCalls += 1;
        },
      }),
    (err: unknown) => err instanceof WbipcError && /headless environment/i.test(err.message),
  );
  assert.equal(launchCalls, 0);

  // 3. Installed & stopped -> two concurrent connects deduplicate launchApp and connect once wbipc comes up
  let mockServer: { close: () => Promise<void> } | undefined;
  t.after(async () => {
    await mockServer?.close();
  });
  let launchStartedResolve: (() => void) | undefined;
  const launchStarted = new Promise<void>((r) => {
    launchStartedResolve = r;
  });

  const sharedLaunch = async (launchedPath: string) => {
    assert.equal(launchedPath, appPath);
    launchCalls += 1;
    launchStartedResolve?.();
    // Simulate Electron startup delay before writing discovery file and listening
    await new Promise((r) => setTimeout(r, 40));
    mockServer = await createMockWbipcServer({ socketPath: sockPath, ticket });
    await writeFile(
      path.join(configDir, "wbipc", "endpoint.json"),
      JSON.stringify({ endpoint: sockPath, ticket }),
      "utf8",
    );
  };

  const stderrLines: string[] = [];
  const p1 = connectWbipcWithAutoStart({
    configDir,
    platform: "darwin",
    appPaths: [appPath],
    launchTimeoutMs: 5_000,
    pollIntervalMs: 25,
    launchApp: sharedLaunch,
    onStderr: (line) => stderrLines.push(line),
  });
  await launchStarted;
  const p2 = connectWbipcWithAutoStart({
    configDir,
    platform: "darwin",
    appPaths: [appPath],
    launchTimeoutMs: 5_000,
    pollIntervalMs: 25,
    launchApp: sharedLaunch,
  });

  const [r1, r2] = await Promise.all([p1, p2]);
  t.after(() => {
    r1.client.close();
    r2.client.close();
  });
  assert.equal(launchCalls, 1);
  assert.equal(r1.autoLaunched, true);
  assert.equal(r2.autoLaunched, true);
  assert.ok(stderrLines.some((l) => /launching/i.test(l)));

  // 4. Fast path when WorkBuddy is already running -> autoLaunched=false and launchApp not called
  const fast = await connectWbipcWithAutoStart({
    configDir,
    platform: "darwin",
    appPaths: [appPath],
    launchApp: async () => {
      launchCalls += 1;
    },
  });
  t.after(() => fast.client.close());
  assert.equal(fast.autoLaunched, false);
  assert.equal(launchCalls, 1);

  // 5. Mid-write E_TICKET_INVALID during startup poll is retried, while E_CONSENT_REQUIRED fails fast
  let pollCount = 0;
  await assert.rejects(
    () =>
      connectWbipcWithAutoStart({
        configDir,
        platform: "darwin",
        appPaths: [appPath],
        launchTimeoutMs: 10_000,
        pollIntervalMs: 15,
        launchApp: async () => {},
        connectWbipc: async () => {
          pollCount += 1;
          if (pollCount === 1) throw new WbipcError("E_NOT_WORKBUDDY", "not running");
          if (pollCount === 2) throw new WbipcError("E_TICKET_INVALID", "Malformed WorkBuddy wbipc discovery file: Unexpected end of JSON input");
          throw new WbipcError("E_CONSENT_REQUIRED", "needs consent");
        },
      }),
    (err: unknown) => err instanceof WbipcError && err.code === "E_CONSENT_REQUIRED",
  );
  assert.equal(pollCount, 3);

  // 6. Launch timeout reports clear actionable error
  await assert.rejects(
    () =>
      connectWbipcWithAutoStart({
        configDir,
        platform: "darwin",
        appPaths: [appPath],
        launchTimeoutMs: 60,
        pollIntervalMs: 20,
        launchApp: async () => {},
        connectWbipc: async () => {
          throw new WbipcError("E_NOT_WORKBUDDY", "still starting");
        },
      }),
    (err: unknown) => err instanceof WbipcError && /did not become ready/i.test(err.message),
  );
});

test("WorkBuddyChannel waits briefly for local device online sync right after auto-launch, but fails fast when remoteViewFlag=0", async (t) => {
  const tmp = await makeTempDir("aa-wb-channel-autostart-");
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const configDir = path.join(tmp, ".workbuddy");
  const appPath = path.join(tmp, "WorkBuddy.app");
  await mkdir(configDir, { recursive: true });
  await mkdir(appPath, { recursive: true });
  await writeFile(path.join(configDir, "device-id"), "dev_local_1\n", "utf8");

  let ipcAttempts = 0;
  let accountChecks = 0;
  let onlineChecks = 0;
  const fakeWbipc = {
    pipes: ["wb.request"],
    connectionEpoch: "e_auto",
    getPipe: async () => ({ channel: "wb.request", methods: ["http.fetch"] }),
    httpFetch: async <T = Record<string, unknown>>(_m: string, urlPath: string): Promise<T> => {
      if (urlPath === "/console/accounts") {
        accountChecks += 1;
        if (accountChecks === 1) {
          // Simulate WorkBuddy wbipc listening slightly before its upstream HTTP/auth pipeline finishes booting
          throw new WbipcError("E_UPSTREAM", "upstream request failed");
        }
        return { accounts: [{ type: "personal", uid: "u_auto", nickname: "Carol" }] } as T;
      }
      if (urlPath.includes("/devices/online")) {
        onlineChecks += 1;
        if (onlineChecks === 1) {
          // Simulate WorkBuddy still registering its own edge-sync online state right after launch
          return { devices: [] } as T;
        }
        return {
          devices: [{ deviceId: "dev_local_1", displayName: "Mac", remoteViewFlag: 1, onlineFlag: 1 }],
        } as T;
      }
      if (urlPath === "/edge-cloud/credentials") {
        return {
          // Intentionally fail cleanly at host allowlist AFTER online check succeeds to verify polling worked
          cfWsUrl: "wss://sentinel.example.invalid/ws",
          apisixPublishUrl: "https://www.workbuddy.cn/publish",
          connectToken: "tok",
          publishToken: "pub",
          keyVersion: 1,
          encryptionKeys: {},
          signingKeys: {},
        } as T;
      }
      throw new Error(`unexpected ${urlPath}`);
    },
    close: () => {},
  };

  await assert.rejects(
    () =>
      WorkBuddyChannel.connect({
        env: { DISPLAY: ":0" },
        configDir,
        appPaths: [appPath],
        autoStart: true,
        launchTimeoutMs: 2_000,
        launchPollIntervalMs: 10,
        onlineReadyTimeoutMs: 2_000,
        onlinePollIntervalMs: 15,
        launchApp: async () => {},
        connectWbipc: async () => {
          ipcAttempts += 1;
          if (ipcAttempts === 1) throw new WbipcError("E_NOT_WORKBUDDY", "not running yet");
          return fakeWbipc;
        },
      }),
    (err: unknown) => err instanceof AapError && /Untrusted WorkBuddy channel host/u.test(err.message),
  );
  assert.equal(ipcAttempts, 2);
  assert.equal(accountChecks, 2);
  assert.equal(onlineChecks, 2);

  // When remoteViewFlag === 0, fail immediately on check #1 without waiting for onlineReadyTimeoutMs.
  let disabledChecks = 0;
  const disabledWbipc = {
    ...fakeWbipc,
    httpFetch: async <T = Record<string, unknown>>(_m: string, urlPath: string): Promise<T> => {
      if (urlPath === "/console/accounts") {
        return { accounts: [{ type: "personal", uid: "u_auto", nickname: "Carol" }] } as T;
      }
      if (urlPath.includes("/devices/online")) {
        disabledChecks += 1;
        return {
          devices: [{ deviceId: "dev_local_1", displayName: "Mac", remoteViewFlag: 0, onlineFlag: 1 }],
        } as T;
      }
      throw new Error(`unexpected ${urlPath}`);
    },
  };
  let disabledIpcAttempts = 0;
  await assert.rejects(
    () =>
      WorkBuddyChannel.connect({
        env: { DISPLAY: ":0" },
        configDir,
        appPaths: [appPath],
        autoStart: true,
        launchTimeoutMs: 2_000,
        launchPollIntervalMs: 10,
        onlineReadyTimeoutMs: 5_000,
        onlinePollIntervalMs: 50,
        launchApp: async () => {},
        connectWbipc: async () => {
          disabledIpcAttempts += 1;
          if (disabledIpcAttempts === 1) throw new WbipcError("E_NOT_WORKBUDDY", "not running yet");
          return disabledWbipc;
        },
      }),
    (err: unknown) => err instanceof AapError && err.details?.reason === "workbuddy_remote_disabled",
  );
  assert.equal(disabledChecks, 1);
});

test("WorkBuddy honors explicit spec.command, deduplicates launch until IPC ready with independent caller cancellation, and retries brief half-written discovery JSON", async (t) => {
  const tmp = await makeTempDir("aa-wb-p2-7-");
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const configDir = path.join(tmp, ".workbuddy");
  const customApp = path.join(tmp, "CustomWorkBuddy.app");
  const defaultApp = path.join(tmp, "DefaultWorkBuddy.app");
  await mkdir(path.join(configDir, "wbipc"), { recursive: true });
  await mkdir(customApp, { recursive: true });
  await mkdir(defaultApp, { recursive: true });

  // 1. Explicit spec.command takes precedence over default app paths, falls back when missing, and ignores bare placeholder
  assert.equal(
    findInstalledWorkBuddyAppPath({ command: customApp, appPaths: [defaultApp], platform: "darwin" }),
    customApp,
  );
  assert.equal(
    findInstalledWorkBuddyAppPath({ command: path.join(tmp, "Missing.app"), appPaths: [defaultApp], platform: "darwin" }),
    defaultApp,
  );
  assert.equal(
    findInstalledWorkBuddyAppPath({ command: "workbuddy", appPaths: [defaultApp], platform: "darwin" }),
    defaultApp,
  );
  assert.equal(
    resolveWorkBuddyAppCandidates({ command: customApp, appPaths: [defaultApp], platform: "darwin" })[0],
    customApp,
  );

  // 2. Dedup extends AFTER launchApp returns until IPC is actually ready; cancelling caller #1 does NOT abort caller #2
  let launchCalls = 0;
  let ipcReady = false;
  let launchReturnedResolve!: () => void;
  const launchReturned = new Promise<void>((r) => {
    launchReturnedResolve = r;
  });
  let makeClientCount = 0;
  const makeFakeClient = () => {
    const id = ++makeClientCount;
    let closed = false;
    return {
      id,
      get closed() {
        return closed;
      },
      pipes: ["wb.request"],
      connectionEpoch: `e_${id}`,
      getPipe: async () => ({ channel: "wb.request", methods: ["http.fetch"] }),
      httpFetch: async <T = Record<string, unknown>>() => ({}) as T,
      close: () => {
        closed = true;
      },
    };
  };

  const ac1 = new AbortController();
  const p1 = connectWbipcWithAutoStart({
    configDir,
    command: customApp,
    appPaths: [defaultApp],
    platform: "darwin",
    launchTimeoutMs: 5_000,
    pollIntervalMs: 15,
    signal: ac1.signal,
    launchApp: async (launchedPath) => {
      assert.equal(launchedPath, customApp, "explicit command must be launched");
      launchCalls += 1;
      // Exits immediately like macOS `open -g -j -a`, long before wbipc is ready!
      launchReturnedResolve();
    },
    connectWbipc: async () => {
      if (!ipcReady) throw new WbipcError("E_NOT_WORKBUDDY", "wbipc still starting");
      return makeFakeClient();
    },
  });

  // Wait until launchApp has already returned while IPC is STILL not ready
  await launchReturned;
  await new Promise((r) => setTimeout(r, 25));

  // Caller #2 arrives AFTER launchApp returned, BEFORE IPC is ready -> must join shared dedup entry (NO 2nd launch!)
  const p2 = connectWbipcWithAutoStart({
    configDir,
    command: customApp,
    appPaths: [defaultApp],
    platform: "darwin",
    launchTimeoutMs: 5_000,
    pollIntervalMs: 15,
    launchApp: async () => {
      launchCalls += 1;
    },
    connectWbipc: async () => {
      if (!ipcReady) throw new WbipcError("E_NOT_WORKBUDDY", "wbipc still starting");
      return makeFakeClient();
    },
  });

  // Allow caller #2 to attach to the shared launch entry, then cancel caller #1
  await new Promise((r) => setTimeout(r, 20));
  ac1.abort();
  await assert.rejects(p1, (err: unknown) => err instanceof WbipcError && err.code === "E_REVOKED");

  // Bring IPC up now -> caller #2 must STILL succeed without launching WorkBuddy a second time
  ipcReady = true;
  const res2 = await p2;
  assert.equal(res2.autoLaunched, true);
  assert.equal(launchCalls, 1, "launchApp must only run once until IPC is ready");

  // 3. readWbipcDiscovery retries briefly on half-written JSON and succeeds once complete
  const discoveryFile = path.join(configDir, "wbipc", "endpoint.json");
  await writeFile(discoveryFile, '{"endpoint": "/tmp/wb', "utf8");
  const rewriteTimer = setTimeout(() => {
    void writeFile(
      discoveryFile,
      JSON.stringify({ endpoint: "/tmp/wb-ok.sock", ticket: "tk_retry_ok" }),
      "utf8",
    );
  }, 20);
  t.after(() => clearTimeout(rewriteTimer));
  const discovered = await readWbipcDiscovery(configDir, { retryDelaysMs: [15, 30, 50] });
  assert.deepEqual(discovered, { endpoint: "/tmp/wb-ok.sock", ticket: "tk_retry_ok" });

  // Permanently corrupted discovery file still throws E_TICKET_INVALID after bounded retries
  await writeFile(discoveryFile, "{still-broken", "utf8");
  await assert.rejects(
    () => readWbipcDiscovery(configDir, { retryDelaysMs: [5, 5] }),
    (err: unknown) => err instanceof WbipcError && err.code === "E_TICKET_INVALID",
  );
});

test("WorkBuddyTimelineStore performs O(|page|) unchanged tail refreshes, incremental updates/appends, and scale-stable polling (P2-6)", () => {
  const store = new WorkBuddyTimelineStore("s_perf");
  const makeRec = (n: number, text = `msg-${n}`, state = "completed") => ({
    id: `req_${n}`,
    requestSeq: n,
    state,
    timestamp: 1_765_670_000_000 + n * 1000,
    userMessage: [{ type: "text", text }],
    assistantMessage: [{ type: "text", text: `reply-${n}` }],
  });

  // Initial load + prepend older page
  const init = store.merge({ records: [makeRec(3), makeRec(4), makeRec(5)], hasOlder: true }, false);
  assert.equal(init.reset, false);
  assert.equal(init.dirty.length, 3);
  const seq3 = store.seqOf("req_3");
  const seq5 = store.seqOf("req_5");

  const prepended = store.merge({ records: [makeRec(1), makeRec(2)], hasOlder: false }, true);
  assert.equal(prepended.reset, false);
  assert.deepEqual(
    prepended.dirty.map((r) => r.id),
    ["req_1", "req_2"],
  );
  assert.equal(store.seqOf("req_3"), seq3, "prepending older pages must preserve existing absolute seq");
  assert.equal(store.seqOf("req_5"), seq5);
  assert.equal(store.seqOf("req_1") + 2, seq3);

  // Unchanged tail refresh returns empty dirty list with zero prefix copy (same array reference).
  const beforeRef = store.records;
  const unchanged = store.merge({ records: [makeRec(4), makeRec(5)], hasOlder: true }, false);
  assert.equal(unchanged.reset, false);
  assert.deepEqual(unchanged.dirty, []);
  assert.equal(store.records, beforeRef);
  assert.deepEqual(store.projectDirty(unchanged.dirty, "2026-12-21T00:00:00Z", new Map()), []);

  // In-place tail mutation + append updates only affected records and keeps seq strictly monotonic.
  const updatedAndAppended = store.merge(
    {
      records: [makeRec(4), makeRec(5, "msg-5-updated", "running"), makeRec(6, "msg-6", "running")],
      hasOlder: true,
    },
    false,
  );
  assert.equal(updatedAndAppended.reset, false);
  assert.deepEqual(
    updatedAndAppended.dirty.map((r) => r.id),
    ["req_5", "req_6"],
  );
  assert.equal(store.records.length, 6);
  assert.equal(store.seqOf("req_6"), seq5 + 1);
  const projected = store.projectDirty(updatedAndAppended.dirty, "2026-12-21T00:00:00Z", new Map());
  assert.equal(projected.length, 2);
  assert.equal(projected[0]!.seq, seq5);
  assert.equal(projected[1]!.seq, seq5 + 1);

  // Synthetic scale check: 10,000 records with 50 unchanged tail refreshes of 20 items stays fast (O(|page|)).
  const large = new WorkBuddyTimelineStore("s_10k");
  const total = 10_000;
  const allRows = Array.from({ length: total }, (_, i) => makeRec(i + 1));
  large.merge({ records: allRows, hasOlder: false }, false);
  const tailPage = {
    records: Array.from({ length: 20 }, (_, i) => makeRec(total - 20 + i + 1)),
    hasOlder: true,
  };
  const largeRef = large.records;
  const t0 = performance.now();
  for (let i = 0; i < 50; i += 1) {
    const res = large.merge(tailPage, false);
    assert.equal(res.reset, false);
    assert.equal(res.dirty.length, 0);
  }
  const elapsedMs = performance.now() - t0;
  assert.equal(large.records, largeRef, "unchanged 10k tail polls must not allocate/copy prefix array");
  assert.ok(elapsedMs < 250, `50 unchanged tail polls over 10k records took ${elapsedMs.toFixed(1)}ms (expected < 250ms)`);
});

test("WorkBuddyAgentAdapter trims idle unsubscribed history while preserving pagination boundaries, running tasks, and pending approvals (P2-6)", async (t) => {
  const tmp = await makeTempDir("aa-wb-trim-");
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const totalRecords = 60;
  const pageSize = 15;
  const allRequests = Array.from({ length: totalRecords }, (_, i) => ({
    id: `req_${String(i + 1).padStart(3, "0")}`,
    requestSeq: i + 1,
    state: "completed",
    timestamp: 1_765_670_000_000 + (i + 1) * 1000,
    userMessage: [{ type: "text", text: `Prompt ${i + 1}` }],
    assistantMessage: [{ type: "text", text: `Answer ${i + 1}` }],
  }));

  const sessionRow: Record<string, unknown> = {
    id: "conv_trim",
    title: "Long History",
    state: "idle",
    updatedAt: 1_765_670_400_000,
    createdAt: 1_765_670_000_000,
    space: { id: "ws_1", name: "repo", cwd: tmp },
    configManager: { modelId: "claude-sonnet", permissionMode: "bypassPermissions", mode: "agent" },
  };
  let pendingInfo: Record<string, unknown> | null = null;
  const fetchedBeforeIds: Array<string | undefined> = [];
  const eventListeners = new Set<(event: WorkBuddyRemoteEvent) => void>();

  const mockTransport: WorkBuddyTransport = {
    target: {
      uid: "u_trim",
      accountLabel: "Alice",
      targetDeviceId: "dev_local",
      targetDeviceName: "MacBook",
      appVersion: "5.12.3",
      isLocalMachine: true,
      configDir: tmp,
    },
    generation: 1,
    connected: true,
    ensureConnected: async () => {},
    onEvent: (fn) => {
      eventListeners.add(fn);
      return () => eventListeners.delete(fn);
    },
    onDisconnect: () => () => {},
    close: async () => {},
    invoke: async <T = unknown>(method: string, args: readonly unknown[] = []): Promise<T> => {
      switch (method) {
        case "wb:conversations:list":
          return { items: [sessionRow] } as T;
        case "wb:conversations:get":
          return sessionRow as T;
        case "wb:conversations:requests": {
          const opts = (args[1] ?? {}) as { beforeRequestId?: string };
          fetchedBeforeIds.push(opts.beforeRequestId);
          if (!opts.beforeRequestId) {
            return {
              items: allRequests.slice(totalRecords - pageSize),
              hasOlder: true,
            } as T;
          }
          const endIdx = allRequests.findIndex((r) => r.id === opts.beforeRequestId);
          const startIdx = Math.max(0, endIdx - pageSize);
          return {
            items: endIdx > 0 ? allRequests.slice(startIdx, endIdx) : [],
            hasOlder: startIdx > 0,
          } as T;
        }
        case "wb:conversations:getPendingInfo":
          return (pendingInfo ?? {}) as T;
        case "wb:conversations:queueItems":
          return { items: [] } as T;
        case "wb:models:list":
          return { items: [{ id: "claude-sonnet", name: "Claude Sonnet" }] } as T;
        default:
          return { items: [] } as T;
      }
    },
  };

  const adapter = await WorkBuddyAgentAdapter.connect({
    transport: mockTransport,
    defaultCwd: tmp,
    listPollMs: 60_000,
    activePollMs: 60_000,
    idlePollMs: 60_000,
    maxIdleRetainedRecords: 10,
  });
  t.after(() => adapter.close());

  const loadAllHistoryWhileWatching = async () => {
    const ac = new AbortController();
    const iter = adapter.watchSession({ session_id: "conv_trim", max_turns: 20 }, { signal: ac.signal })[
      Symbol.asyncIterator
    ]();
    const first = await iter.next();
    assert.equal(first.done, false);
    assert.equal(first.value.type, "snapshot");
    let epoch = first.value.snapshot.epoch;
    let oldestSeq = first.value.snapshot.turns[0]!.seq;
    let hasMore = first.value.snapshot.has_more;
    assert.equal(hasMore, true);

    while (hasMore) {
      const slice = await adapter.getTimeline(
        { session_id: "conv_trim", epoch, before_turn_seq: oldestSeq, max_turns: pageSize },
        CALL_OPTS,
      );
      if (slice.turns.length === 0) break;
      oldestSeq = slice.turns[0]!.seq;
      hasMore = slice.has_more;
    }
    return {
      closeWatcher: async () => {
        ac.abort();
        await iter.return?.();
      },
    };
  };

  // 1. Idle session with all 60 records loaded trims down to 10 on last subscriber detach, preserving pagination boundary.
  const w1 = await loadAllHistoryWhileWatching();
  const fullSnap = await adapter.getSnapshot({ session_id: "conv_trim", max_turns: 100 }, CALL_OPTS);
  assert.equal(fullSnap.turns.length, 60);
  assert.equal(fullSnap.has_more, false);

  await w1.closeWatcher();

  // After detach, retained tail is bounded to 10 AND has_more is restored to true so scrolling up fetches older pages cleanly.
  const trimmedSnap = await adapter.getSnapshot({ session_id: "conv_trim", max_turns: 100 }, CALL_OPTS);
  assert.equal(trimmedSnap.turns.length, 10);
  assert.equal(trimmedSnap.has_more, true);
  assert.equal(trimmedSnap.turns[0]!.id, turnIdFor("conv_trim", "req_051"));

  fetchedBeforeIds.length = 0;
  const olderAfterTrim = await adapter.getTimeline(
    { session_id: "conv_trim", epoch: trimmedSnap.epoch, before_turn_seq: trimmedSnap.turns[0]!.seq, max_turns: pageSize },
    CALL_OPTS,
  );
  assert.equal(fetchedBeforeIds[0], "req_051");
  assert.equal(olderAfterTrim.turns.length, pageSize);
  assert.equal(olderAfterTrim.has_more, true);

  // 2. Running session is NOT trimmed when subscriber detaches.
  sessionRow.state = "running";
  allRequests[totalRecords - 1]!.state = "running";
  await adapter.runSessionAction({ session_id: "conv_trim", action_id: "reload" }, CALL_OPTS);
  const w2 = await loadAllHistoryWhileWatching();
  await w2.closeWatcher();
  const runningSnap = await adapter.getSnapshot({ session_id: "conv_trim", max_turns: 100 }, CALL_OPTS);
  assert.equal(runningSnap.turns.length, 60, "running session history must not be evicted on detach");
  assert.equal(runningSnap.session.status, "running");

  // 3. Session with pending approval is NOT trimmed when subscriber detaches, and pending approval survives.
  sessionRow.state = "idle";
  allRequests[totalRecords - 1]!.state = "completed";
  pendingInfo = {
    pendingId: "p_keep_1",
    toolName: "Bash",
    title: "Allow deploy?",
    options: [{ optionId: "allow_once", label: "Allow" }],
  };
  await adapter.runSessionAction({ session_id: "conv_trim", action_id: "reload" }, CALL_OPTS);
  const w3 = await loadAllHistoryWhileWatching();
  await w3.closeWatcher();
  const waitingSnap = await adapter.getSnapshot({ session_id: "conv_trim", max_turns: 100 }, CALL_OPTS);
  assert.equal(waitingSnap.turns.length, 60, "session with pending approval must not be evicted on detach");
  assert.equal(waitingSnap.interactions.length, 1);
  assert.equal(waitingSnap.interactions[0]!.title, "Allow deploy?");

  // 4. Once that unsubscribed session transitions to idle with no pending approval, remote stateChange trims it.
  pendingInfo = null;
  for (const fn of eventListeners) {
    fn({
      type: "wb.event.v1",
      event: "wb:conversation:stateChange",
      deviceId: "dev_local",
      conversationId: "conv_trim",
      payload: { conversationId: "conv_trim", to: "idle" },
    });
  }
  await new Promise((r) => setTimeout(r, 40));
  const afterIdleSnap = await adapter.getSnapshot({ session_id: "conv_trim", max_turns: 100 }, CALL_OPTS);
  assert.equal(afterIdleSnap.turns.length, 10);
  assert.equal(afterIdleSnap.has_more, true);
});
