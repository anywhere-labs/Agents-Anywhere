import assert from "node:assert/strict";
import test from "node:test";

import { AapError } from "@anywhere-labs/aap";

import {
  OpenCodeClient,
  OpenCodeHttpError,
  redactSecrets,
  toAapError,
} from "../src/runtime/agents/opencode/index.js";
import { FIXTURE_PASSWORD } from "./helpers/opencode-fixtures.js";
import { startFakeOpenCodeServer } from "./helpers/opencode-fake-server.js";

function httpError(status: number, tag: string): OpenCodeHttpError {
  return new OpenCodeHttpError(status, tag, `${tag} message`, "");
}

test("toAapError maps the HTTP error table (design §5.1)", () => {
  const cases: Array<[unknown, string, boolean, "interact"?]> = [
    [httpError(401, "UnauthorizedError"), "unauthenticated", false],
    [httpError(403, "ForbiddenError"), "unauthenticated", false],
    [httpError(404, "SessionNotFoundError"), "not_found", false],
    [httpError(404, "LocationNotFoundError"), "not_found", false],
    [httpError(400, "InvalidCursorError"), "invalid_argument", false],
    [httpError(400, "InvalidRequestError"), "invalid_argument", false],
    [httpError(400, "FormInvalidAnswerError"), "invalid_argument", false],
    [httpError(422, "UnsupportedModelError"), "invalid_argument", false],
    [httpError(409, "SessionBusyError"), "busy", true],
    [httpError(409, "ConflictError"), "busy", true],
    [httpError(409, "FormAlreadySettledError"), "interaction_closed", false],
    [httpError(404, "FormNotFoundError"), "not_found", false],
    [httpError(404, "FormNotFoundError"), "interaction_closed", false, "interact"],
    [httpError(404, "PermissionNotFoundError"), "interaction_closed", false, "interact"],
    [httpError(413, "PayloadTooLargeError"), "payload_too_large", false],
    [httpError(429, "RateLimitError"), "internal", true],
    [httpError(503, "ServiceUnavailableError"), "internal", true],
    [httpError(500, "CommandExecutionError"), "internal", true],
    [httpError(418, "TeapotError"), "internal", false],
  ];
  for (const [err, code, retryable, ctx] of cases) {
    const mapped = toAapError(err, ctx);
    assert.ok(mapped instanceof AapError);
    assert.equal(mapped.code, code, `${String(err)} -> ${code}`);
    assert.equal(mapped.retryable, retryable, `${String(err)} retryable`);
  }
  const timeout = toAapError(new DOMException("The operation timed out.", "TimeoutError"));
  assert.equal(timeout.code, "internal");
  assert.equal(timeout.retryable, true);
  assert.match(timeout.message, /OpenCode 请求超时/u);
  const aborted = toAapError(new DOMException("The operation was aborted", "AbortError"));
  assert.equal(aborted.code, "cancelled");
  assert.equal(aborted.retryable, false);
  const network = toAapError(new TypeError("fetch failed"));
  assert.equal(network.code, "internal");
  assert.equal(network.retryable, true);
  const parse = toAapError(new SyntaxError("bad json"));
  assert.equal(parse.code, "internal");
  assert.equal(parse.retryable, true);
  const http = httpError(404, "SessionNotFoundError");
  const mapped = toAapError(http);
  assert.match(mapped.message, /OpenCode 404 SessionNotFoundError/u);
  assert.deepEqual(mapped.details, { status: 404, tag: "SessionNotFoundError" });
});

test("redactSecrets hides passwords, Basic/Authorization headers, URL userinfo, opencode tokens", () => {
  const b64 = Buffer.from(`opencode:${FIXTURE_PASSWORD}`, "utf8").toString("base64");
  const line = `Authorization: Basic ${b64} password=${FIXTURE_PASSWORD} opencode:${b64} url=http://user:pass@127.0.0.1:1/x OPENCODE_PASSWORD=abc`;
  const out = redactSecrets(line, [FIXTURE_PASSWORD]);
  assert.equal(out.includes(FIXTURE_PASSWORD), false);
  assert.equal(out.includes(b64), false);
  assert.equal(out.includes("user:pass"), false);
  assert.equal(out.includes("OPENCODE_PASSWORD=abc"), false);
  assert.match(out, /Authorization: \[redacted\]/u);
  assert.match(out, /opencode:\[redacted\]/u);
  const basicOnly = redactSecrets(`sent Basic ${b64} header`);
  assert.equal(basicOnly.includes(b64), false);
  assert.match(basicOnly, /Basic \[redacted\]/u);
});

test("client sends Basic auth (username opencode), query string, JSON body; 204 returns undefined", async (t) => {
  const server = await startFakeOpenCodeServer({ password: FIXTURE_PASSWORD });
  t.after(() => server.close());
  server.route("GET", "/api/echo", ({ request }) => ({
    body: {
      ok: true,
      q: request.queryAll.q,
      location: request.query.get("location[directory]"),
      auth: request.headers.authorization,
    },
  }));
  server.route("POST", "/api/echo", ({ request }) => ({ status: 200, body: { got: request.body } }));
  server.route("POST", "/api/no-content", ({ res }) => {
    res.writeHead(204);
    res.end();
    return undefined;
  });

  const client = new OpenCodeClient({ baseUrl: server.url, password: FIXTURE_PASSWORD });
  const echoed = await client.get<{ ok: boolean; q: string[]; location: string; auth: string }>("/api/echo", {
    query: { q: "one", "location[directory]": "D:\\Github\\Agents-Anywhere" },
  });
  assert.equal(echoed.ok, true);
  assert.deepEqual(echoed.q, ["one"]);
  assert.equal(echoed.location, "D:\\Github\\Agents-Anywhere");
  assert.equal(
    echoed.auth,
    `Basic ${Buffer.from(`opencode:${FIXTURE_PASSWORD}`, "utf8").toString("base64")}`,
  );

  const posted = await client.post<{ got: unknown }>("/api/echo", { hello: "world" });
  assert.deepEqual(posted.got, { hello: "world" });

  const empty = await client.post<undefined>("/api/no-content", {});
  assert.equal(empty, undefined);
});

test("client error body parsing: never leaks password or Authorization header in message", async (t) => {
  const server = await startFakeOpenCodeServer({ password: FIXTURE_PASSWORD });
  t.after(() => server.close());
  server.route("GET", "/api/boom", () => ({ status: 500, body: { _tag: "BoomError", message: "kaput" } }));
  const client = new OpenCodeClient({
    baseUrl: server.url,
    password: FIXTURE_PASSWORD,
    sleep: async () => undefined,
    jitter: () => 0,
  });
  await assert.rejects(
    () => client.get("/api/boom", { retry: false }),
    (err: unknown) => {
      assert.ok(err instanceof OpenCodeHttpError);
      assert.equal(err.status, 500);
      assert.equal(err.tag, "BoomError");
      assert.equal(err.retryable, true);
      const aap = toAapError(err);
      assert.equal(aap.code, "internal");
      assert.equal(aap.retryable, true);
      assert.equal(aap.message.includes(FIXTURE_PASSWORD), false);
      assert.equal(aap.message.includes("Basic"), false);
      assert.equal(aap.message.includes("authorization"), false);
      return true;
    },
  );
});

test("GET retries on retryable 5xx with 250/750ms backoff then succeeds", async (t) => {
  const server = await startFakeOpenCodeServer({ password: FIXTURE_PASSWORD });
  t.after(() => server.close());
  let calls = 0;
  server.route("GET", "/api/flaky", () => {
    calls += 1;
    if (calls < 3) return { status: 503, body: { _tag: "ServiceUnavailableError", message: "busy" } };
    return { status: 200, body: { calls } };
  });
  const delays: number[] = [];
  const client = new OpenCodeClient({
    baseUrl: server.url,
    password: FIXTURE_PASSWORD,
    sleep: async (ms) => {
      delays.push(ms);
    },
    jitter: () => 0,
  });
  const res = await client.get<{ calls: number }>("/api/flaky");
  assert.equal(res.calls, 3);
  assert.deepEqual(delays, [250, 750]);

  calls = 0;
  const always = new OpenCodeClient({
    baseUrl: server.url,
    password: FIXTURE_PASSWORD,
    sleep: async () => undefined,
    jitter: () => 0,
  });
  server.route("GET", "/api/flaky", () => {
    calls += 1;
    return { status: 503, body: { _tag: "ServiceUnavailableError", message: "busy" } };
  });
  await assert.rejects(() => always.get("/api/flaky"), OpenCodeHttpError);
  assert.equal(calls, 3);
});

test("4xx is never retried; POST is not retried unless retry:true", async (t) => {
  const server = await startFakeOpenCodeServer({ password: FIXTURE_PASSWORD });
  t.after(() => server.close());
  let notFound = 0;
  server.route("GET", "/api/missing", () => {
    notFound += 1;
    return { status: 404, body: { _tag: "SessionNotFoundError", message: "Session not found" } };
  });
  let postCalls = 0;
  server.route("POST", "/api/prompt", () => {
    postCalls += 1;
    return { status: 503, body: { _tag: "ServiceUnavailableError", message: "busy" } };
  });
  const client = new OpenCodeClient({
    baseUrl: server.url,
    password: FIXTURE_PASSWORD,
    sleep: async () => undefined,
    jitter: () => 0,
  });
  await assert.rejects(() => client.get("/api/missing"), OpenCodeHttpError);
  assert.equal(notFound, 1);
  await assert.rejects(() => client.post("/api/prompt", { text: "x" }), OpenCodeHttpError);
  assert.equal(postCalls, 1);
  await assert.rejects(
    () => client.post("/api/prompt", { text: "x", id: "msg_idempotent" }, { retry: true }),
    OpenCodeHttpError,
  );
  assert.equal(postCalls, 4);
});

test("timeout maps to internal retryable 'OpenCode 请求超时'; no retry when retry disabled", async (t) => {
  const server = await startFakeOpenCodeServer({ password: FIXTURE_PASSWORD });
  t.after(() => server.close());
  server.route("GET", "/api/slow", ({ res }) => {
    return new Promise<void>((resolve) => {
      res.on("close", () => resolve());
    });
  });
  const client = new OpenCodeClient({ baseUrl: server.url, password: FIXTURE_PASSWORD });
  let caught: unknown;
  try {
    await client.get("/api/slow", { timeoutMs: 40, retry: false });
  } catch (err) {
    caught = err;
  }
  assert.ok(caught instanceof Error);
  assert.equal((caught as Error).name, "TimeoutError");
  const mapped = toAapError(caught);
  assert.equal(mapped.code, "internal");
  assert.equal(mapped.retryable, true);
  assert.equal(mapped.message, "OpenCode 请求超时");
});

test("external AbortSignal cancels without retry; pre-aborted signal fails fast", async (t) => {
  const server = await startFakeOpenCodeServer({ password: FIXTURE_PASSWORD });
  t.after(() => server.close());
  let calls = 0;
  server.route("GET", "/api/slow", ({ res }) => {
    calls += 1;
    return new Promise<void>((resolve) => {
      res.on("close", () => resolve());
    });
  });
  const client = new OpenCodeClient({
    baseUrl: server.url,
    password: FIXTURE_PASSWORD,
    sleep: async () => undefined,
  });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 20);
  let caught: unknown;
  try {
    await client.get("/api/slow", { signal: controller.signal, timeoutMs: 5_000 });
  } catch (err) {
    caught = err;
  }
  assert.equal(calls, 1);
  assert.equal(toAapError(caught).code, "cancelled");

  const pre = new AbortController();
  pre.abort();
  await assert.rejects(
    () => client.get("/api/slow", { signal: pre.signal }),
    (err: unknown) => toAapError(err).code === "cancelled",
  );
});

test("openEventStream sends repeated types query parameters", async (t) => {
  const server = await startFakeOpenCodeServer({ password: FIXTURE_PASSWORD });
  t.after(() => server.close());
  const client = new OpenCodeClient({ baseUrl: server.url, password: FIXTURE_PASSWORD });
  const controller = new AbortController();
  const res = await client.openEventStream(["session.text.delta", "permission.asked"], controller.signal);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/u);
  const sseRequest = server.findRequests("GET", "/api/event")[0];
  assert.deepEqual(sseRequest?.queryAll.types, ["session.text.delta", "permission.asked"]);
  controller.abort();
  await res.body?.cancel().catch(() => undefined);
});
