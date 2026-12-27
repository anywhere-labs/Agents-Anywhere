import assert from "node:assert/strict";
import test from "node:test";

import {
  OPENCODE_SSE_TYPES,
  OpenCodeClient,
  OpenCodeEventStream,
  parseSseBuffer,
  parseSseFrame,
} from "../src/runtime/agents/opencode/index.js";
import type { OcEvent } from "../src/runtime/agents/opencode/types.js";
import {
  FIXTURE_PASSWORD,
  FIXTURE_SESSION,
  SSE_CONNECTED_FRAME,
  SSE_HEARTBEAT_FRAME,
  SSE_MIXED_CHUNK,
  sessionRenamedEvent,
} from "./helpers/opencode-fixtures.js";
import { startFakeOpenCodeServer, type FakeOpenCodeServer } from "./helpers/opencode-fake-server.js";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(5);
  }
  throw new Error(`timed out waiting for ${label}`);
}

test("SSE parser: data frames, comments/heartbeat, blank-line buffering, malformed JSON dropped", () => {
  const { frames, rest } = parseSseBuffer(SSE_MIXED_CHUNK);
  assert.equal(rest, "");
  assert.equal(frames.length, 5);
  const connected = parseSseFrame(frames[0]!);
  assert.equal(connected.events.length, 1);
  assert.equal(connected.events[0]!.type, "server.connected");
  assert.equal(connected.events[0]!.created, undefined);
  assert.equal((connected.events[0]!.data as { stream?: string }).stream, "347997d3-9ee0-4771-8340-648f84aca0c5");
  const heartbeat = parseSseFrame(frames[1]!);
  assert.equal(heartbeat.events.length, 0);
  assert.equal(heartbeat.comments, 1);
  const renamed = parseSseFrame(frames[2]!);
  assert.equal(renamed.events[0]!.type, "session.renamed");
  const keepalive = parseSseFrame(frames[3]!);
  assert.equal(keepalive.events.length, 0);
  assert.equal(keepalive.comments, 1);
  const mixed = parseSseFrame(frames[4]!);
  assert.equal(mixed.events.length, 0);
  assert.equal(mixed.invalid, 1);

  const partial = parseSseBuffer('data: {"type":"a"}\n\ndata: {"type":"b"');
  assert.equal(partial.frames.length, 1);
  assert.equal(partial.rest, 'data: {"type":"b"');
  const crlf = parseSseBuffer("data: {\"type\":\"x\"}\r\n\r\n");
  assert.equal(parseSseFrame(crlf.frames[0]!).events[0]!.type, "x");
  assert.equal(parseSseFrame(SSE_HEARTBEAT_FRAME).comments, 1);
  assert.equal(parseSseFrame(SSE_CONNECTED_FRAME).events.length, 1);
});

test("stream connects with typed query, dispatches events and onConnected on server.connected", async (t) => {
  const server = await startFakeOpenCodeServer({ password: FIXTURE_PASSWORD });
  t.after(() => server.close());
  const client = new OpenCodeClient({ baseUrl: server.url, password: FIXTURE_PASSWORD });
  const events: OcEvent[] = [];
  let connectedCount = 0;
  const stream = new OpenCodeEventStream({
    client,
    onEvent: (ev) => events.push(ev),
    onConnected: () => {
      connectedCount += 1;
    },
    backoffBaseMs: 5,
    backoffMaxMs: 20,
    idleTimeoutMs: 5_000,
    random: () => 0.5,
  });
  t.after(() => stream.stop());
  stream.start();
  stream.start(); // idempotent
  await waitFor(() => connectedCount === 1, 2_000, "first connection");
  assert.equal(server.sseConnections, 1);
  const request = server.findRequests("GET", "/api/event")[0];
  assert.equal(request?.queryAll.types?.length, OPENCODE_SSE_TYPES.length);
  assert.ok(request?.queryAll.types?.includes("session.text.delta"));
  assert.ok(request?.queryAll.types?.includes("permission.asked"));
  assert.equal(request?.queryAll.types?.filter((v) => v === "session.execution.started").length, 1);
  // regression (tester PRODUCT_BUG #1): 2.6.7 rejects `types=server.connected` with 400
  assert.equal(OPENCODE_SSE_TYPES.includes("server.connected"), false);
  assert.equal(request?.queryAll.types?.includes("server.connected"), false);
  // server.connected is still parsed + drives onConnected above
  assert.equal(connectedCount, 1);

  const ev = sessionRenamedEvent(FIXTURE_SESSION.id, "Live Rename");
  server.pushEvent(ev);
  await waitFor(() => events.some((e) => e.type === "session.renamed"), 2_000, "renamed event");
  assert.equal(events.find((e) => e.type === "session.renamed")?.data?.title, "Live Rename");

  server.pushRaw("data: {not-json}\n\n");
  server.heartbeat();
  server.pushEvent(sessionRenamedEvent(FIXTURE_SESSION.id, "After Bad"));
  await waitFor(() => events.filter((e) => e.type === "session.renamed").length === 2, 2_000, "event after bad json");
  stream.stop();
  await waitFor(() => server.activeSseCount() === 0, 2_000, "sse closed");
});

test("2.6.7 strict types enum: default stream avoids server.connected and never 400s/retries to fatal", async (t) => {
  const server = await startFakeOpenCodeServer({
    password: FIXTURE_PASSWORD,
    eventTypeAllowList: OPENCODE_SSE_TYPES,
  });
  t.after(() => server.close());
  const client = new OpenCodeClient({ baseUrl: server.url, password: FIXTURE_PASSWORD });

  // sanity: the fake now mirrors 2.6.7, which rejects `types=server.connected` with 400
  const auth = `Basic ${Buffer.from(`opencode:${FIXTURE_PASSWORD}`, "utf8").toString("base64")}`;
  const bad = await fetch(`${server.url}/api/event?types=server.connected`, { headers: { authorization: auth } });
  assert.equal(bad.status, 400);
  const badBody = (await bad.json()) as { _tag?: string; kind?: string };
  assert.equal(badBody._tag, "InvalidRequestError");
  assert.equal(badBody.kind, "Query");
  server.clearRequests();

  const events: OcEvent[] = [];
  let connectedCount = 0;
  let fatalReason = "";
  const logs: string[] = [];
  const stream = new OpenCodeEventStream({
    client,
    onEvent: (ev) => events.push(ev),
    onConnected: () => {
      connectedCount += 1;
    },
    onFatal: (reason) => {
      fatalReason = reason;
    },
    onLog: (line) => logs.push(line),
    backoffBaseMs: 5,
    backoffMaxMs: 10,
    idleTimeoutMs: 5_000,
    maxConsecutiveFailures: 3,
    random: () => 0.5,
  });
  t.after(() => stream.stop());
  stream.start();
  await waitFor(() => connectedCount === 1, 2_000, "connected with strict enum");
  await sleep(120);
  assert.equal(fatalReason, "");
  assert.equal(connectedCount, 1);
  assert.equal(server.sseConnections, 1);
  const sseRequests = server.findRequests("GET", "/api/event");
  assert.equal(sseRequests.length, 1, "no 400 retries");
  assert.equal(sseRequests[0]?.queryAll.types?.includes("server.connected"), false);
  // first frame is still server.connected and still drives onConnected
  assert.equal(events.some((ev) => ev.type === "server.connected"), true);
  assert.equal(logs.some((line) => line.includes("400")), false);
  await stream.stop();
});

test("stream EOF reconnects with backoff and fires onConnected again", async (t) => {
  const server = await startFakeOpenCodeServer({ password: FIXTURE_PASSWORD });
  t.after(() => server.close());
  const client = new OpenCodeClient({ baseUrl: server.url, password: FIXTURE_PASSWORD });
  let connectedCount = 0;
  const stream = new OpenCodeEventStream({
    client,
    onEvent: () => undefined,
    onConnected: () => {
      connectedCount += 1;
    },
    probe: async () => "ok",
    backoffBaseMs: 5,
    backoffMaxMs: 20,
    idleTimeoutMs: 5_000,
    random: () => 0.5,
  });
  t.after(() => stream.stop());
  stream.start();
  await waitFor(() => connectedCount === 1, 2_000, "initial connect");
  server.endSseStreams();
  await waitFor(() => connectedCount === 2, 3_000, "reconnect after EOF");
  assert.ok(server.sseConnections >= 2);
  await stream.stop();
});

test("idle timeout (missing heartbeats) aborts the stream and reconnects", async (t) => {
  const server = await startFakeOpenCodeServer({ password: FIXTURE_PASSWORD });
  t.after(() => server.close());
  const client = new OpenCodeClient({ baseUrl: server.url, password: FIXTURE_PASSWORD });
  let connectedCount = 0;
  const stream = new OpenCodeEventStream({
    client,
    onEvent: () => undefined,
    onConnected: () => {
      connectedCount += 1;
    },
    probe: async () => "ok",
    backoffBaseMs: 5,
    backoffMaxMs: 10,
    idleTimeoutMs: 60,
    random: () => 0.5,
  });
  t.after(() => stream.stop());
  stream.start();
  await waitFor(() => connectedCount >= 2, 3_000, "idle-timeout reconnect");
  assert.ok(server.sseConnections >= 2);
  await stream.stop();
});

test("probe 'reauth' rebinds the client and keeps streaming on the new server", async (t) => {
  const serverA = await startFakeOpenCodeServer({ password: "password-a" });
  const serverB = await startFakeOpenCodeServer({ password: "password-b" });
  t.after(async () => {
    await serverA.close();
    await serverB.close();
  });
  const clientA = new OpenCodeClient({ baseUrl: serverA.url, password: "password-a" });
  const clientB = new OpenCodeClient({ baseUrl: serverB.url, password: "password-b" });
  let stream!: OpenCodeEventStream;
  let connectedCount = 0;
  let reauthCalls = 0;
  stream = new OpenCodeEventStream({
    client: clientA,
    onEvent: () => undefined,
    onConnected: () => {
      connectedCount += 1;
    },
    probe: async () => "reauth",
    reauth: async () => {
      reauthCalls += 1;
      stream.rebind(clientB);
      return true;
    },
    backoffBaseMs: 5,
    backoffMaxMs: 20,
    idleTimeoutMs: 5_000,
    random: () => 0.5,
  });
  t.after(() => stream.stop());
  stream.start();
  await waitFor(() => connectedCount === 1, 2_000, "server A connect");
  serverA.endSseStreams();
  await waitFor(() => connectedCount === 2, 3_000, "server B connect after reauth");
  assert.equal(reauthCalls, 1);
  assert.ok(serverB.sseConnections >= 1);
  await stream.stop();
});

test("probe 'reauth' without rebind fatals after 2 attempts with authentication rejected", async (t) => {
  const server = await startFakeOpenCodeServer({ password: FIXTURE_PASSWORD });
  t.after(() => server.close());
  // SSE endpoint rejects auth so server.connected never arrives.
  server.route("GET", "/api/event", () => ({
    status: 401,
    body: { _tag: "UnauthorizedError", message: "Authentication required" },
  }));
  const client = new OpenCodeClient({ baseUrl: server.url, password: FIXTURE_PASSWORD });
  let fatalReason = "";
  let reauthCalls = 0;
  const stream = new OpenCodeEventStream({
    client,
    onEvent: () => undefined,
    onConnected: () => undefined,
    probe: async () => "reauth",
    reauth: async () => {
      reauthCalls += 1;
      return false;
    },
    onFatal: (reason) => {
      fatalReason = reason;
    },
    backoffBaseMs: 5,
    backoffMaxMs: 10,
    idleTimeoutMs: 5_000,
    random: () => 0.5,
  });
  t.after(() => stream.stop());
  stream.start();
  await waitFor(() => fatalReason !== "", 3_000, "auth fatal");
  assert.equal(fatalReason, "opencode service authentication was rejected");
  assert.equal(reauthCalls, 2);
  const attempts = server.findRequests("GET", "/api/event").length;
  assert.equal(attempts, 2);
});

test("probe 'down' fatals once unreachable for >= 45s (injected clock)", async (t) => {
  const server = await startFakeOpenCodeServer({ password: FIXTURE_PASSWORD });
  t.after(() => server.close());
  server.route("GET", "/api/event", () => ({ status: 503, body: { _tag: "ServiceUnavailableError", message: "down" } }));
  const client = new OpenCodeClient({ baseUrl: server.url, password: FIXTURE_PASSWORD });
  let now = 1_000;
  let probeCalls = 0;
  let fatalReason = "";
  const stream = new OpenCodeEventStream({
    client,
    onEvent: () => undefined,
    onConnected: () => undefined,
    probe: async () => {
      probeCalls += 1;
      if (probeCalls === 2) now += 50_000;
      return "down";
    },
    onFatal: (reason) => {
      fatalReason = reason;
    },
    now: () => now,
    backoffBaseMs: 5,
    backoffMaxMs: 10,
    idleTimeoutMs: 5_000,
    maxConsecutiveFailures: 50,
    random: () => 0.5,
  });
  t.after(() => stream.stop());
  stream.start();
  await waitFor(() => fatalReason !== "", 3_000, "unreachable fatal");
  assert.equal(fatalReason, "opencode service became unreachable");
  assert.equal(probeCalls, 2);
});

test("maxConsecutiveFailures triggers onFatal", async (t) => {
  const server = await startFakeOpenCodeServer({ password: FIXTURE_PASSWORD });
  t.after(() => server.close());
  server.route("GET", "/api/event", () => ({ status: 503, body: { _tag: "ServiceUnavailableError", message: "down" } }));
  const client = new OpenCodeClient({ baseUrl: server.url, password: FIXTURE_PASSWORD });
  let fatalReason = "";
  const stream = new OpenCodeEventStream({
    client,
    onEvent: () => undefined,
    onConnected: () => undefined,
    probe: async () => "ok",
    onFatal: (reason) => {
      fatalReason = reason;
    },
    backoffBaseMs: 5,
    backoffMaxMs: 10,
    idleTimeoutMs: 5_000,
    maxConsecutiveFailures: 3,
    random: () => 0.5,
  });
  t.after(() => stream.stop());
  stream.start();
  await waitFor(() => fatalReason !== "", 3_000, "max failures fatal");
  assert.match(fatalReason, /failed 3 times in a row/u);
  assert.equal(server.findRequests("GET", "/api/event").length, 3);
});

test("connect that never returns response headers is aborted by the handshake idle timer", async (t) => {
  const server = await startFakeOpenCodeServer({ password: FIXTURE_PASSWORD });
  t.after(() => server.close());
  let attempts = 0;
  server.route("GET", "/api/event", ({ res }) => {
    attempts += 1;
    return new Promise<void>((resolve) => {
      res.on("close", () => resolve());
    });
  });
  const client = new OpenCodeClient({ baseUrl: server.url, password: FIXTURE_PASSWORD });
  let connected = 0;
  let fatalReason = "";
  const stream = new OpenCodeEventStream({
    client,
    onEvent: () => undefined,
    onConnected: () => {
      connected += 1;
    },
    probe: async () => "ok",
    onFatal: (reason) => {
      fatalReason = reason;
    },
    backoffBaseMs: 5,
    backoffMaxMs: 10,
    idleTimeoutMs: 50,
    maxConsecutiveFailures: 2,
    random: () => 0.5,
  });
  t.after(() => stream.stop());
  stream.start();
  await waitFor(() => fatalReason !== "", 3_000, "handshake timeout fatal");
  assert.equal(connected, 0);
  assert.equal(attempts, 2);
  assert.match(fatalReason, /failed 2 times in a row/u);
});

test("stop() during backoff resolves promptly and leaves no retry timer", async (t) => {
  const server: FakeOpenCodeServer = await startFakeOpenCodeServer({ password: FIXTURE_PASSWORD });
  t.after(() => server.close());
  server.route("GET", "/api/event", () => ({ status: 503, body: { _tag: "ServiceUnavailableError", message: "down" } }));
  const client = new OpenCodeClient({ baseUrl: server.url, password: FIXTURE_PASSWORD });
  const stream = new OpenCodeEventStream({
    client,
    onEvent: () => undefined,
    onConnected: () => undefined,
    probe: async () => "ok",
    backoffBaseMs: 10_000,
    backoffMaxMs: 10_000,
    idleTimeoutMs: 5_000,
    random: () => 0.5,
  });
  stream.start();
  await waitFor(() => server.findRequests("GET", "/api/event").length >= 1, 2_000, "first attempt");
  await sleep(20);
  const started = Date.now();
  await stream.stop();
  assert.ok(Date.now() - started < 1_000);
  const before = server.findRequests("GET", "/api/event").length;
  await sleep(30);
  assert.equal(server.findRequests("GET", "/api/event").length, before);
});
