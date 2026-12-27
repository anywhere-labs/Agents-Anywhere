import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { AapError, type WatchEvent } from "@anywhere-labs/aap";

import { OpenCodeAgentAdapter, type OpenCodeAgentAdapterOptions } from "../src/runtime/agents/opencode/index.js";
import type {
  OcAgentInfo,
  OcCommandInfo,
  OcFormInfo,
  OcInboxItem,
  OcMessage,
  OcModelInfo,
  OcModelRef,
  OcPermissionRequest,
  OcSessionInfo,
} from "../src/runtime/agents/opencode/types.js";
import {
  FIXTURE_AGENTS,
  FIXTURE_CHILD_SESSION,
  FIXTURE_COMMANDS,
  FIXTURE_FORM,
  FIXTURE_INBOX,
  FIXTURE_MESSAGES_ASC,
  FIXTURE_MODEL_DEFAULT,
  FIXTURE_MODELS,
  FIXTURE_PASSWORD,
  FIXTURE_PERMISSION,
  FIXTURE_SERVICE_REGISTRATION,
  FIXTURE_SESSION,
  executionEvent,
  formCreatedEvent,
  inboxEnqueuedEvent,
  makeAssistantMessage,
  makeIdleMessage,
  makeUserMessage,
  permissionAskedEvent,
  sessionCreatedEvent,
  sessionDeletedEvent,
  sessionRenamedEvent,
  textDeltaEvent,
  textEndedEvent,
  toolSuccessEvent,
} from "./helpers/opencode-fixtures.js";
import { startFakeOpenCodeServer, type FakeOpenCodeServer } from "./helpers/opencode-fake-server.js";

const FIXED_NOW = 1798339999000;
const FIXED_ISO = new Date(FIXED_NOW).toISOString();

// Cross-platform test directory: keep the exact Windows inputs/assertions on win32 (drive-letter
// normalization, backslashes, case-sensitive filtering) and use POSIX paths everywhere else.
const IS_WIN = process.platform === "win32";
const TEST_DIR = IS_WIN ? "D:\\Github\\Agents-Anywhere" : "/work/agents-anywhere";
const TEST_DIR_SLASH = IS_WIN ? "D:/Github/Agents-Anywhere" : "/work/agents-anywhere";
const TEST_DIR_LOWER = IS_WIN ? "d:/github/agents-anywhere" : "/work/agents-anywhere";
const TEST_DIR_LOWER_SLASH = IS_WIN ? "D:/github/agents-anywhere" : "/work/agents-anywhere";
const TEST_DIR_LOWER_NORMALIZED = IS_WIN ? "D:\\github\\agents-anywhere" : "/work/agents-anywhere";
const TEST_DIR_NONMATCHING_INPUT = IS_WIN ? "d:/github/agents-anywhere" : "/work/agents-anywhere-other";
const TEST_DIR_NONMATCHING_NORMALIZED = IS_WIN ? "D:\\github\\agents-anywhere" : "/work/agents-anywhere-other";

function withTestLocation(session: OcSessionInfo): OcSessionInfo {
  return { ...session, location: { directory: TEST_DIR } };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(5);
  }
  throw new Error(`timed out waiting for ${label}`);
}

interface TestEnv {
  server: FakeOpenCodeServer;
  adapter: OpenCodeAgentAdapter;
  sessions: OcSessionInfo[];
  messages: OcMessage[];
  olderMessages: OcMessage[];
  olderCursor: string | null;
  olderCursorAfter: string | null;
  nextCursor: string | null;
  permissions: OcPermissionRequest[];
  forms: OcFormInfo[];
  inbox: OcInboxItem[];
  active: Record<string, { type: "running" }>;
  agents: OcAgentInfo[];
  models: OcModelInfo[];
  commands: OcCommandInfo[];
  defaultModel: OcModelInfo | null;
  createdBodies: Record<string, unknown>[];
  promptBodies: Record<string, unknown>[];
  agentBodies: Record<string, unknown>[];
  modelBodies: Record<string, unknown>[];
  forkBodies: Record<string, unknown>[];
  replyBodies: Record<string, unknown>[];
  formAnswerBodies: Record<string, unknown>[];
  inboxPatches: Array<{ id: string; body: unknown }>;
  commandBodies: Record<string, unknown>[];
  interruptCalls: number;
  rejectPromptIdOnce: boolean;
  inboxConflict: boolean;
  commandFailure: boolean;
  modelFailure: boolean;
  catalogRequests: number;
  stderr: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function createTestEnv(t: TestContext, overrides: Partial<OpenCodeAgentAdapterOptions> = {}): Promise<TestEnv> {
  const server = await startFakeOpenCodeServer({ password: FIXTURE_PASSWORD, version: "2.6.7", pid: 17616 });
  const env: TestEnv = {
    server,
    adapter: undefined as unknown as OpenCodeAgentAdapter,
    sessions: [withTestLocation(structuredClone(FIXTURE_SESSION)), withTestLocation(structuredClone(FIXTURE_CHILD_SESSION))],
    messages: structuredClone(FIXTURE_MESSAGES_ASC),
    olderMessages: [],
    olderCursor: null,
    olderCursorAfter: null,
    nextCursor: null,
    permissions: [],
    forms: [],
    inbox: [],
    active: {},
    agents: structuredClone(FIXTURE_AGENTS),
    models: structuredClone(FIXTURE_MODELS),
    commands: structuredClone(FIXTURE_COMMANDS),
    defaultModel: structuredClone(FIXTURE_MODEL_DEFAULT),
    createdBodies: [],
    promptBodies: [],
    agentBodies: [],
    modelBodies: [],
    forkBodies: [],
    replyBodies: [],
    formAnswerBodies: [],
    inboxPatches: [],
    commandBodies: [],
    interruptCalls: 0,
    rejectPromptIdOnce: false,
    inboxConflict: false,
    commandFailure: false,
    modelFailure: false,
    catalogRequests: 0,
    stderr: [],
  };

  const findSession = (id: string): OcSessionInfo | undefined => env.sessions.find((s) => s.id === id);

  server.route("GET", "/api/session/active", () => ({ body: { data: env.active } }));
  server.route("GET", "/api/session", ({ request }) => {
    const directory = request.query.get("directory");
    let list = env.sessions
      .slice()
      .sort((a, b) => (a.time.created ?? 0) - (b.time.created ?? 0));
    if (directory) list = list.filter((s) => s.location?.directory === directory);
    if (request.query.get("cursor")) return { body: { data: [], cursor: { previous: null, next: null } } };
    const limit = Number(request.query.get("limit") ?? "50");
    list = list.reverse().slice(0, limit);
    return { body: { data: list, cursor: { previous: null, next: env.nextCursor } } };
  });
  server.route("POST", "/api/session", ({ request }) => {
    const body = isRecord(request.body) ? request.body : {};
    env.createdBodies.push(body);
    const existing = typeof body.id === "string" ? findSession(body.id) : undefined;
    if (existing) return { body: { data: existing } };
    const location = isRecord(body.location) ? body.location : {};
    const created: OcSessionInfo = {
      id: typeof body.id === "string" && body.id ? body.id : `ses_created_${env.sessions.length + 1}`,
      projectID: FIXTURE_SESSION.projectID,
      ...(typeof body.agent === "string" ? { agent: body.agent } : {}),
      ...(isRecord(body.model) ? { model: body.model as unknown as OcModelRef } : {}),
      cost: 0,
      tokens: { input: 0, output: 0 },
      time: { created: FIXED_NOW - 1000, updated: FIXED_NOW - 1000 },
      ...(typeof body.title === "string" ? { title: body.title } : {}),
      location: { directory: typeof location.directory === "string" ? location.directory : TEST_DIR },
    };
    env.sessions.push(created);
    return { body: { data: created } };
  });
  server.route("PATCH", "/api/session/:id", ({ params, request, res }) => {
    const session = findSession(params[0]!);
    if (!session) return { status: 404, body: { _tag: "SessionNotFoundError", message: "Session not found" } };
    const body = isRecord(request.body) ? request.body : {};
    if (typeof body.title === "string") session.title = body.title;
    if (typeof body.archived === "boolean") {
      if (body.archived) session.time = { ...session.time, archived: FIXED_NOW };
      else {
        const { archived: _archived, ...rest } = session.time;
        session.time = rest;
      }
    }
    res.writeHead(204);
    res.end();
    return undefined;
  });
  server.route("DELETE", "/api/session/:id", ({ params, res }) => {
    const index = env.sessions.findIndex((s) => s.id === params[0]);
    if (index < 0) return { status: 404, body: { _tag: "SessionNotFoundError", message: "Session not found" } };
    env.sessions.splice(index, 1);
    res.writeHead(204);
    res.end();
    return undefined;
  });
  server.route("GET", "/api/session/:id", ({ params }) => {
    const session = findSession(params[0]!);
    if (!session) {
      return {
        status: 404,
        body: { _tag: "SessionNotFoundError", sessionID: params[0], message: `Session not found: ${params[0]}` },
      };
    }
    return { body: { data: session } };
  });
  server.route("POST", "/api/session/:id/agent", ({ params, request, res }) => {
    const body = isRecord(request.body) ? request.body : {};
    env.agentBodies.push(body);
    const session = findSession(params[0]!);
    if (!session) return { status: 404, body: { _tag: "SessionNotFoundError", message: "Session not found" } };
    if (typeof body.agent === "string") session.agent = body.agent;
    res.writeHead(204);
    res.end();
    return undefined;
  });
  server.route("POST", "/api/session/:id/model", ({ params, request, res }) => {
    const body = isRecord(request.body) ? request.body : {};
    env.modelBodies.push(body);
    if (env.modelFailure) return { status: 500, body: { _tag: "InternalError", message: "model switch failed" } };
    const session = findSession(params[0]!);
    if (!session) return { status: 404, body: { _tag: "SessionNotFoundError", message: "Session not found" } };
    if (isRecord(body.model)) session.model = body.model as unknown as OcModelRef;
    res.writeHead(204);
    res.end();
    return undefined;
  });
  server.route("POST", "/api/session/:id/fork", ({ params, request }) => {
    const body = isRecord(request.body) ? request.body : {};
    env.forkBodies.push(body);
    const source = findSession(params[0]!);
    if (!source) return { status: 404, body: { _tag: "SessionNotFoundError", message: "Session not found" } };
    const forked: OcSessionInfo = {
      ...structuredClone(source),
      id: `ses_forked_${env.forkBodies.length}`,
      title: "Forked session",
      time: { created: FIXED_NOW - 500, updated: FIXED_NOW - 500 },
    };
    env.sessions.push(forked);
    return { body: { data: forked } };
  });
  server.route("POST", "/api/session/:id/command", ({ request, res }) => {
    const body = isRecord(request.body) ? request.body : {};
    env.commandBodies.push(body);
    if (env.commandFailure) {
      return { status: 500, body: { _tag: "CommandExecutionError", message: "command failed" } };
    }
    res.writeHead(204);
    res.end();
    return undefined;
  });
  server.route("POST", "/api/session/:id/interrupt", ({ res }) => {
    env.interruptCalls += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ interrupted: true }));
    return undefined;
  });
  server.route("GET", "/api/session/:id/message", ({ params, request }) => {
    const cursor = request.query.get("cursor");
    if (cursor) {
      const data = env.olderMessages.slice().sort((a, b) => (a.time.created ?? 0) - (b.time.created ?? 0)).reverse();
      return { body: { data, cursor: { previous: null, next: env.olderCursorAfter } } };
    }
    const limit = Number(request.query.get("limit") ?? "50");
    const order = request.query.get("order") ?? "desc";
    const asc = env.messages.slice().sort((a, b) => (a.time.created ?? 0) - (b.time.created ?? 0));
    const data = order === "desc" ? asc.slice(-limit).reverse() : asc.slice(0, limit);
    return { body: { data, cursor: { previous: null, next: env.olderCursor } } };
  });
  server.route("GET", "/api/session/:id/message/:messageID", ({ params }) => {
    const message = env.messages.find((m) => m.id === params[1]);
    if (!message) return { status: 404, body: { _tag: "MessageNotFoundError", message: "Message not found" } };
    return { body: { data: structuredClone(message) } };
  });
  server.route("POST", "/api/session/:id/prompt", ({ params, request }) => {
    const body = isRecord(request.body) ? request.body : {};
    env.promptBodies.push(body);
    if (env.rejectPromptIdOnce && typeof body.id === "string") {
      env.rejectPromptIdOnce = false;
      return { status: 400, body: { _tag: "InvalidRequestError", message: "Invalid message id" } };
    }
    const id = typeof body.id === "string" && body.id ? body.id : `msg_minted_${env.promptBodies.length}`;
    const createdAt = FIXED_NOW - 100 + env.promptBodies.length;
    const item: OcInboxItem = {
      id,
      sessionID: params[0],
      type: "user",
      payload: {
        text: typeof body.text === "string" ? body.text : "",
        ...(isRecord(body.metadata) ? { metadata: body.metadata } : {}),
      },
      delivery: body.delivery === "queue" ? "queue" : "steer",
      time: { created: createdAt },
    };
    if (item.delivery === "queue") {
      env.inbox.push(item);
    } else {
      env.messages.push({
        id,
        type: "user",
        time: { created: createdAt },
        text: String(item.payload?.text ?? ""),
        ...(isRecord(body.metadata) ? { metadata: body.metadata } : {}),
      });
    }
    return { body: { data: item } };
  });
  server.route("GET", "/api/session/:id/inbox", ({ params }) => ({ body: { data: env.inbox } }));
  server.route("DELETE", "/api/session/:id/inbox/:inboxID", ({ params, res }) => {
    const index = env.inbox.findIndex((i) => i.id === params[1]);
    if (index < 0) return { status: 404, body: { _tag: "NotFoundError", message: "Inbox item not found" } };
    env.inbox.splice(index, 1);
    res.writeHead(204);
    res.end();
    return undefined;
  });
  server.route("PATCH", "/api/session/:id/inbox/:inboxID", ({ params, request, res }) => {
    env.inboxPatches.push({ id: params[1]!, body: request.body });
    if (env.inboxConflict) return { status: 409, body: { _tag: "ConflictError", message: "Conflict" } };
    const item = env.inbox.find((i) => i.id === params[1]);
    if (!item) return { status: 404, body: { _tag: "NotFoundError", message: "Inbox item not found" } };
    const body = isRecord(request.body) ? request.body : {};
    if (body.delivery === "steer" || body.delivery === "queue") item.delivery = body.delivery;
    res.writeHead(204);
    res.end();
    return undefined;
  });
  server.route("GET", "/api/session/:id/permission", () => ({ body: { data: env.permissions } }));
  server.route("POST", "/api/session/:id/permission/:requestID/reply", ({ params, request, res }) => {
    env.replyBodies.push(isRecord(request.body) ? request.body : {});
    const index = env.permissions.findIndex((p) => p.id === params[1]);
    if (index < 0) {
      return { status: 404, body: { _tag: "PermissionNotFoundError", message: "Permission not found" } };
    }
    env.permissions.splice(index, 1);
    res.writeHead(204);
    res.end();
    return undefined;
  });
  server.route("GET", "/api/session/:id/form", () => ({ body: { data: env.forms } }));
  server.route("GET", "/api/session/:id/form/:formID", ({ params }) => {
    const form = env.forms.find((f) => f.id === params[1]);
    if (!form) return { status: 404, body: { _tag: "FormNotFoundError", message: "Form not found" } };
    return { body: { data: { ...structuredClone(form), state: { type: "pending" } } } };
  });
  server.route("POST", "/api/session/:id/form/:formID/reply", ({ params, request, res }) => {
    env.formAnswerBodies.push(isRecord(request.body) ? request.body : {});
    const index = env.forms.findIndex((f) => f.id === params[1]);
    if (index < 0) return { status: 404, body: { _tag: "FormNotFoundError", message: "Form not found" } };
    env.forms.splice(index, 1);
    res.writeHead(204);
    res.end();
    return undefined;
  });
  server.route("DELETE", "/api/session/:id/form/:formID", ({ params, res }) => {
    const index = env.forms.findIndex((f) => f.id === params[1]);
    if (index < 0) return { status: 404, body: { _tag: "FormNotFoundError", message: "Form not found" } };
    env.forms.splice(index, 1);
    res.writeHead(204);
    res.end();
    return undefined;
  });
  server.route("GET", "/api/agent", ({ request }) => {
    env.catalogRequests += 1;
    return { body: { location: { directory: request.query.get("location[directory]") }, data: env.agents } };
  });
  server.route("GET", "/api/model", () => ({ body: { location: {}, data: env.models } }));
  server.route("GET", "/api/model/default", () => ({ body: { location: {}, data: env.defaultModel } }));
  server.route("GET", "/api/command", () => ({ body: { location: {}, data: env.commands } }));

  const registration = JSON.stringify({
    ...FIXTURE_SERVICE_REGISTRATION,
    url: server.url,
    password: FIXTURE_PASSWORD,
  });
  const adapter = await OpenCodeAgentAdapter.connect({
    agentId: "opencode",
    agentTitle: "OpenCode",
    command: "opencode",
    defaultCwd: TEST_DIR,
    env: {},
    serviceJsonPath: IS_WIN ? "C:\\fake\\service.json" : "/fake/service.json",
    readFile: async () => registration,
    attachTimeoutMs: 1_000,
    spawn: "never",
    now: () => FIXED_NOW,
    listPollMs: 60_000,
    onStderr: (line) => env.stderr.push(line),
    sse: { backoffBaseMs: 5, backoffMaxMs: 15, idleTimeoutMs: 5_000, maxConsecutiveFailures: 10 },
    ...overrides,
  });
  env.adapter = adapter;
  t.after(async () => {
    await adapter.close().catch(() => undefined);
    await server.close().catch(() => undefined);
  });
  return env;
}

async function startWatch(
  adapter: OpenCodeAgentAdapter,
  sessionId: string,
  maxTurns = 10,
): Promise<{ events: WatchEvent[]; stop: () => Promise<void>; finished: () => boolean }> {
  const controller = new AbortController();
  const events: WatchEvent[] = [];
  let finished = false;
  const loop = (async () => {
    try {
      for await (const ev of adapter.watchSession({ session_id: sessionId, max_turns: maxTurns }, { signal: controller.signal })) {
        events.push(ev);
      }
    } catch (err) {
      if (!controller.signal.aborted) throw err;
    } finally {
      finished = true;
    }
  })();
  void loop.catch(() => undefined);
  await waitFor(() => events.length > 0 || finished, 5_000, "watchSession first event");
  return {
    events,
    finished: () => finished,
    stop: async () => {
      controller.abort();
      await loop.catch(() => undefined);
    },
  };
}

test("adapter: getAgents/authenticate/inspectContext load catalog once per directory", async (t) => {
  const env = await createTestEnv(t);
  const { agents } = await env.adapter.getAgents({}, {});
  assert.equal(agents.length, 1);
  assert.equal(agents[0]!.id, "opencode");
  assert.equal(agents[0]!.protocol_version, "0.1");
  assert.equal(agents[0]!.status, "ready");
  assert.equal(agents[0]!.version, "2.6.7");

  const auth = await env.adapter.authenticate({ method_id: "none" }, {});
  assert.equal(auth.status, "authenticated");

  const ctx = await env.adapter.inspectContext({ cwd: TEST_DIR_LOWER }, {});
  assert.equal(ctx.cwd, TEST_DIR_LOWER);
  assert.equal(ctx.agent.id, "opencode");
  const selectionIds = ctx.selections.map((s) => s.id);
  assert.deepEqual(selectionIds, ["agent", "model", "variant"]);
  assert.equal(JSON.stringify(ctx.selections).includes("XXXXXXXX"), false);
  assert.equal(JSON.stringify(ctx.commands).includes("guided AGENTS.md setup"), true);
  const agentRequest = env.server.findRequests("GET", "/api/agent")[0];
  assert.equal(agentRequest?.query.get("location[directory]"), TEST_DIR_LOWER_NORMALIZED);
  assert.equal(env.catalogRequests, 1);
  // second inspectContext in the same directory is served from cache
  await env.adapter.inspectContext({ cwd: TEST_DIR_LOWER_SLASH }, {});
  assert.equal(env.catalogRequests, 1);
});

test("adapter: getSessions pagination, cwd directory filter, and zero location-scoped reads", async (t) => {
  const env = await createTestEnv(t);
  env.nextCursor = "cursor-1";
  const page1 = await env.adapter.getSessions({}, {});
  assert.equal(page1.sessions.length, 2);
  assert.equal(page1.next_cursor, "cursor-1");
  const firstList = env.server.findRequests("GET", "/api/session")[0];
  assert.equal(firstList?.query.get("order"), "desc");
  assert.equal(firstList?.query.get("limit"), "50");
  assert.equal([...firstList!.query.keys()].includes("location[directory]"), false);

  const page2 = await env.adapter.getSessions({ cursor: "cursor-1" }, {});
  const cursorList = env.server.findRequests("GET", "/api/session").at(-1)!;
  assert.deepEqual([...cursorList.query.keys()], ["cursor"]);
  assert.equal(cursorList.query.get("cursor"), "cursor-1");
  assert.equal(page2.sessions.length, 0);
  assert.equal(page2.next_cursor, undefined);

  const byCwd = await env.adapter.getSessions({ cwd: TEST_DIR_SLASH }, {});
  const cwdList = env.server.findRequests("GET", "/api/session").at(-1)!;
  assert.equal(cwdList.query.get("directory"), TEST_DIR);
  assert.equal(byCwd.sessions.length, 2);

  // exact, case-sensitive directory match: on win32 a lowercase-drive variant normalizes to a
  // different string and yields nothing; on POSIX a genuinely different directory yields nothing.
  const nonMatching = await env.adapter.getSessions({ cwd: TEST_DIR_NONMATCHING_INPUT }, {});
  const nonMatchingList = env.server.findRequests("GET", "/api/session").at(-1)!;
  assert.equal(nonMatchingList.query.get("directory"), TEST_DIR_NONMATCHING_NORMALIZED);
  assert.equal(nonMatching.sessions.length, 0);

  assert.equal(env.catalogRequests, 0);
  for (const r of env.server.requests) {
    assert.equal([...r.query.keys()].includes("location[directory]"), false, r.path);
  }
});

test("adapter: getSession 404 -> not_found; rename; delete", async (t) => {
  const env = await createTestEnv(t);
  await assert.rejects(
    () => env.adapter.getSession({ session_id: "ses_missing" }, {}),
    (err: unknown) => err instanceof AapError && err.code === "not_found",
  );
  const got = await env.adapter.getSession({ session_id: FIXTURE_SESSION.id }, {});
  assert.equal(got.session.id, FIXTURE_SESSION.id);
  assert.equal(got.session.title, "OpenCode V2 remote session");

  const renamed = await env.adapter.renameSession({ session_id: FIXTURE_SESSION.id, title: "New title" }, {});
  assert.equal(renamed.session.title, "New title");
  const patch = env.server.findRequests("PATCH", `/api/session/${FIXTURE_SESSION.id}`)[0];
  assert.deepEqual(patch?.body, { title: "New title" });

  const deleted = await env.adapter.deleteSession({ session_id: FIXTURE_CHILD_SESSION.id }, {});
  assert.deepEqual(deleted, { ok: true });
  await assert.rejects(
    () => env.adapter.getSession({ session_id: FIXTURE_CHILD_SESSION.id }, {}),
    (err: unknown) => err instanceof AapError && err.code === "not_found",
  );
});

test("adapter: createSession mints deterministic ses_ id, sends selections and initial_send", async (t) => {
  const env = await createTestEnv(t);
  const res = await env.adapter.createSession(
    {
      client_request_id: "req-1",
      title: "Created via AAP",
      cwd: TEST_DIR_SLASH,
      selections: { agent: "build", model: "opencode/deepseek-v4.1-flash-free", variant: "max" },
      initial_send: {
        client_msg_id: "client-initial-1",
        parts: [
          { type: "text", text: "hello" },
          { type: "file_ref", path: "README.md", label: "README" },
        ],
      },
    },
    {},
  );
  const body = env.createdBodies[0]!;
  assert.match(String(body.id), /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/u);
  assert.equal(body.title, "Created via AAP");
  assert.deepEqual(body.location, { directory: TEST_DIR });
  assert.equal(body.agent, "build");
  assert.deepEqual(body.model, { id: "deepseek-v4.1-flash-free", providerID: "opencode", variant: "max" });
  assert.equal(res.session.id, body.id);
  assert.equal(res.session.agent.id, "opencode");
  assert.ok(res.send_result);
  assert.equal(res.send_result?.outcome, "started");

  const prompt = env.promptBodies[0]!;
  assert.match(String(prompt.id), /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/u);
  assert.equal(prompt.text, "hello");
  assert.deepEqual(prompt.metadata, { "aa.client_msg_id": "client-initial-1" });
  const files = prompt.files as Array<{ uri: string; name?: string }>;
  assert.equal(files[0]?.uri.startsWith("file://"), true);
  assert.equal(files[0]?.name, "README");

  // same client_request_id + same clock -> same id (server idempotency)
  const res2 = await env.adapter.createSession({ client_request_id: "req-1", cwd: TEST_DIR_SLASH, title: "Created via AAP" }, {});
  assert.equal(env.createdBodies[1]!.id, body.id);
  assert.equal(res2.session.id, body.id);

  await assert.rejects(
    () =>
      env.adapter.createSession(
        { cwd: TEST_DIR_SLASH, selections: { model: "unknown/model" } },
        {},
      ),
    (err: unknown) => err instanceof AapError && err.code === "invalid_argument",
  );
  // hidden / subagent agents are rejected here just like in buildSelections/applyOpenCodeSelections
  for (const unavailable of ["explore", "title"]) {
    await assert.rejects(
      () =>
        env.adapter.createSession(
          { cwd: TEST_DIR_SLASH, selections: { agent: unavailable } },
          {},
        ),
      (err: unknown) => err instanceof AapError && err.code === "invalid_argument",
      unavailable,
    );
  }
  assert.equal(env.createdBodies.length, 2, "rejected selections never POST /api/session");
});

test("adapter: forkSession maps upto_turn_id to before=messageID; unmappable -> unsupported_capability", async (t) => {
  const env = await createTestEnv(t);
  await env.adapter.getSnapshot({ session_id: FIXTURE_SESSION.id }, {});
  const userMsgId = FIXTURE_MESSAGES_ASC[0]!.id;
  const turnId = `t_${userMsgId}`;
  const forked = await env.adapter.forkSession(
    { session_id: FIXTURE_SESSION.id, upto_turn_id: turnId, title: "Branch A" },
    {},
  );
  assert.deepEqual(env.forkBodies[0], { before: userMsgId });
  assert.equal(forked.session.title, "Branch A");
  const titlePatch = env.server.findRequests("PATCH", `/api/session/${forked.session.id}`)[0];
  assert.deepEqual(titlePatch?.body, { title: "Branch A" });

  await env.adapter.forkSession({ session_id: FIXTURE_SESSION.id }, {});
  assert.deepEqual(env.forkBodies[1], {});

  await assert.rejects(
    () => env.adapter.forkSession({ session_id: FIXTURE_SESSION.id, upto_turn_id: "t_does_not_exist" }, {}),
    (err: unknown) => err instanceof AapError && err.code === "unsupported_capability",
  );
});

test("adapter: runSessionAction archive/unarchive/reload/unknown; rewind unsupported", async (t) => {
  const env = await createTestEnv(t);
  const archived = await env.adapter.runSessionAction({ session_id: FIXTURE_SESSION.id, action_id: "archive" }, {});
  assert.deepEqual(env.server.findRequests("PATCH", `/api/session/${FIXTURE_SESSION.id}`)[0]?.body, { archived: true });
  assert.ok(archived.session?.actions?.some((a) => a.id === "unarchive"));

  const unarchived = await env.adapter.runSessionAction({ session_id: FIXTURE_SESSION.id, action_id: "unarchive" }, {});
  assert.ok(unarchived.session?.actions?.some((a) => a.id === "archive"));

  await env.adapter.getSnapshot({ session_id: FIXTURE_SESSION.id }, {});
  const before = env.catalogRequests;
  await env.adapter.runSessionAction({ session_id: FIXTURE_SESSION.id, action_id: "reload" }, {});
  assert.equal(env.catalogRequests > before, true);

  await assert.rejects(
    () => env.adapter.runSessionAction({ session_id: FIXTURE_SESSION.id, action_id: "explode" }, {}),
    (err: unknown) => err instanceof AapError && err.code === "unsupported_capability",
  );
  await assert.rejects(
    () => env.adapter.rewindSession({ session_id: FIXTURE_SESSION.id, after_turn_id: null }, {}),
    (err: unknown) => err instanceof AapError && err.code === "unsupported_capability",
  );
});

test("adapter: getSnapshot synthesizes turns/interactions/queued and caches catalog; no forbidden reads", async (t) => {
  const env = await createTestEnv(t);
  env.permissions = [structuredClone(FIXTURE_PERMISSION)];
  env.forms = [structuredClone(FIXTURE_FORM)];
  env.inbox = structuredClone(FIXTURE_INBOX);

  const snapshot = await env.adapter.getSnapshot({ session_id: FIXTURE_SESSION.id, include_commands: true }, {});
  assert.equal(snapshot.session.id, FIXTURE_SESSION.id);
  assert.equal(snapshot.turns.length, 1);
  const turn = snapshot.turns[0]!;
  assert.equal(turn.id, `t_${FIXTURE_MESSAGES_ASC[0]!.id}`);
  assert.equal(turn.seq, 1_000_000_000);
  assert.equal(turn.status, "completed");
  assert.deepEqual(turn.items.map((i) => i.type), ["user", "thinking", "message", "tool"]);
  assert.deepEqual(snapshot.interactions.map((i) => i.id).sort(), [
    `form:${FIXTURE_FORM.id}`,
    `perm:${FIXTURE_PERMISSION.id}`,
  ]);
  assert.equal(snapshot.queued.length, 1);
  assert.equal(snapshot.queued[0]!.id, FIXTURE_INBOX[0]!.id);
  assert.equal(env.catalogRequests, 1);

  await env.adapter.getSnapshot({ session_id: FIXTURE_SESSION.id }, {});
  assert.equal(env.catalogRequests, 1, "catalog is cached within TTL");

  for (const path of ["/api/permission/request", "/api/form", "/api/skill"]) {
    assert.equal(env.server.findRequests("GET", path).length, 0, path);
  }
  for (const r of env.server.findRequests("GET", `/api/session/${FIXTURE_SESSION.id}/message`)) {
    assert.equal([...r.query.keys()].includes("location[directory]"), false);
  }
  const catalogRequests = ["/api/agent", "/api/model", "/api/model/default", "/api/command"].flatMap((path) =>
    env.server.findRequests("GET", path),
  );
  assert.ok(catalogRequests.length >= 4);
  for (const r of catalogRequests) {
    assert.equal(r.query.get("location[directory]"), TEST_DIR);
  }
});

test("adapter: getTimeline lazy-loads older page via cursor and reports has_more", async (t) => {
  const env = await createTestEnv(t);
  const older: OcMessage[] = [
    makeUserMessage("msg_old_u", 1000, "older question"),
    makeAssistantMessage("msg_old_a", 2000, [{ type: "text", text: "older answer" }]),
    makeIdleMessage("msg_old_i", 3000, "succeeded"),
  ];
  const newer: OcMessage[] = [
    makeUserMessage("msg_new_u", 5000, "newer question"),
    makeAssistantMessage("msg_new_a", 6000, [{ type: "text", text: "newer answer" }]),
    makeIdleMessage("msg_new_i", 7000, "succeeded"),
  ];
  env.messages = newer;
  env.olderMessages = older;
  env.olderCursor = "older-cursor";
  env.olderCursorAfter = null;

  await env.adapter.getSnapshot({ session_id: FIXTURE_SESSION.id }, {});
  const before = await env.adapter.getTimeline({ session_id: FIXTURE_SESSION.id, max_turns: 10 }, {});
  assert.equal(before.turns.length, 1);
  assert.equal(before.turns[0]!.id, "t_msg_new_u");
  assert.equal(before.turns[0]!.seq, 1_000_000_000);
  assert.equal(before.has_more, true);

  const slice = await env.adapter.getTimeline(
    { session_id: FIXTURE_SESSION.id, before_turn_seq: 1_000_000_000, max_turns: 10 },
    {},
  );
  const olderRequest = env.server
    .findRequests("GET", `/api/session/${FIXTURE_SESSION.id}/message`)
    .find((r) => r.query.get("cursor") === "older-cursor");
  assert.ok(olderRequest);
  assert.deepEqual([...olderRequest!.query.keys()], ["cursor"]);
  assert.deepEqual(slice.turns.map((turn) => [turn.id, turn.seq]), [["t_msg_old_u", 999_999_999]]);
  assert.equal(slice.has_more, false);
  const full = await env.adapter.getTimeline({ session_id: FIXTURE_SESSION.id, max_turns: 10 }, {});
  assert.deepEqual(full.turns.map((turn) => [turn.id, turn.seq]), [
    ["t_msg_old_u", 999_999_999],
    ["t_msg_new_u", 1_000_000_000],
  ]);
  assert.equal(full.has_more, false);
});

test("adapter: watchSession full flow (delta -> ended -> tools -> permission -> form -> inbox -> idle)", async (t) => {
  const env = await createTestEnv(t);
  const sessionId = FIXTURE_SESSION.id;
  env.messages = [makeUserMessage("msg_flow_user", 1798339400000, "do something")];
  env.active = {};
  env.forms = [];
  env.permissions = [];
  env.inbox = [];

  const watch = await startWatch(env.adapter, sessionId);
  t.after(() => watch.stop().catch(() => undefined));
  const snapshotEvent = watch.events[0]!;
  assert.equal(snapshotEvent.type, "snapshot");
  if (snapshotEvent.type === "snapshot") {
    assert.equal(snapshotEvent.snapshot.turns.length, 1);
    assert.equal(snapshotEvent.snapshot.turns[0]!.id, "t_msg_flow_user");
    assert.equal(snapshotEvent.snapshot.turns[0]!.status, "running");
  }

  env.server.pushEvent(executionEvent("started", sessionId));
  env.server.pushEvent(textDeltaEvent("msg_flow_asst", "Hello ", 0, sessionId));
  env.server.pushEvent(textDeltaEvent("msg_flow_asst", "world", 1, sessionId));
  await waitFor(
    () =>
      watch.events.some(
        (e) =>
          e.type === "item_upsert" &&
          e.item.id === "msg_flow_asst#stream-text" &&
          e.item.type === "message" &&
          (e.item.parts[0] as { text?: string }).text === "Hello world",
      ),
    3_000,
    "optimistic stream item",
  );

  env.messages.push(
    makeAssistantMessage(
      "msg_flow_asst",
      1798339410000,
      [
        { type: "text", text: "Hello world!" },
        { type: "tool", id: "call_1", name: "read_file", state: { type: "running", input: { path: "a.ts" } } },
      ],
      { time: { created: 1798339410000 } },
    ),
  );
  env.server.pushEvent(textEndedEvent("msg_flow_asst", "Hello world!", sessionId));
  await waitFor(
    () =>
      watch.events.some(
        (e) => e.type === "turn_upsert" && e.turn.items.some((i) => i.id === "msg_flow_asst#0"),
      ),
    3_000,
    "authoritative turn after text.ended",
  );
  const latestTurnUpsert = watch.events.filter((e) => e.type === "turn_upsert").at(-1);
  assert.ok(latestTurnUpsert && latestTurnUpsert.type === "turn_upsert");
  assert.equal(latestTurnUpsert.turn.items.some((i) => i.id.includes("#stream-")), false);
  const toolItem = latestTurnUpsert.turn.items.find((i) => i.id === "msg_flow_asst#1");
  assert.ok(toolItem && toolItem.type === "tool" && toolItem.status === "in_progress");

  // tool completion triggers authoritative latest refresh
  env.messages.push(makeIdleMessage("msg_flow_placeholder", 1798339410001, "succeeded"));
  env.messages.pop(); // keep no idle yet; tool event just refreshes messages
  const beforeToolCount = env.server.findRequests("GET", `/api/session/${sessionId}/message`).length;
  env.server.pushEvent(toolSuccessEvent(sessionId, "msg_flow_asst"));
  await waitFor(
    () => env.server.findRequests("GET", `/api/session/${sessionId}/message`).length > beforeToolCount,
    3_000,
    "tool event refreshLatest",
  );

  // permission asked -> interact via AA-standard action ids (allow_once / allow_always / reject_once)
  env.permissions.push(structuredClone(FIXTURE_PERMISSION));
  env.server.pushEvent(permissionAskedEvent());
  await waitFor(
    () =>
      watch.events.some(
        (e) =>
          e.type === "interactions_upsert" &&
          e.interactions.some((i) => i.id === `perm:${FIXTURE_PERMISSION.id}`),
      ),
    3_000,
    "permission interaction",
  );
  // legacy short ids are rejected (single source of truth; no dual id vocabulary)
  const repliesBefore = env.replyBodies.length;
  for (const legacy of ["once", "always", "reject"]) {
    await assert.rejects(
      () =>
        env.adapter.interact(
          { session_id: sessionId, interaction_id: `perm:${FIXTURE_PERMISSION.id}`, action_id: legacy },
          {},
        ),
      (err: unknown) => err instanceof AapError && err.code === "invalid_argument",
      legacy,
    );
  }
  assert.equal(env.replyBodies.length, repliesBefore);
  const resolvedPerm = await env.adapter.interact(
    { session_id: sessionId, interaction_id: `perm:${FIXTURE_PERMISSION.id}`, action_id: "allow_once" },
    {},
  );
  assert.deepEqual(resolvedPerm, { resolved: true });
  assert.deepEqual(env.replyBodies.at(-1), { decision: "once" });
  await waitFor(
    () =>
      watch.events.some(
        (e) =>
          e.type === "interactions_upsert" &&
          e.interactions.every((i) => i.id !== `perm:${FIXTURE_PERMISSION.id}`),
      ),
    2_000,
    "permission closed",
  );
  for (const [actionId, expectedDecision, permId] of [
    ["allow_always", "always", "per_flow_always"],
    ["reject_once", "reject", "per_flow_reject"],
  ] as const) {
    const nextPerm = { ...structuredClone(FIXTURE_PERMISSION), id: permId };
    env.permissions.push(nextPerm);
    env.server.pushEvent(permissionAskedEvent(nextPerm));
    await waitFor(
      () =>
        watch.events.some(
          (e) =>
            e.type === "interactions_upsert" && e.interactions.some((i) => i.id === `perm:${permId}`),
        ),
      3_000,
      `permission ${permId}`,
    );
    const resolved = await env.adapter.interact(
      { session_id: sessionId, interaction_id: `perm:${permId}`, action_id: actionId },
      {},
    );
    assert.deepEqual(resolved, { resolved: true });
    assert.deepEqual(env.replyBodies.at(-1), { decision: expectedDecision });
  }

  // form created -> interact submit converts answers
  env.forms.push(structuredClone(FIXTURE_FORM));
  env.server.pushEvent(formCreatedEvent());
  await waitFor(
    () =>
      watch.events.some(
        (e) => e.type === "interactions_upsert" && e.interactions.some((i) => i.id === `form:${FIXTURE_FORM.id}`),
      ),
    3_000,
    "form interaction",
  );
  const resolvedForm = await env.adapter.interact(
    {
      session_id: sessionId,
      interaction_id: `form:${FIXTURE_FORM.id}`,
      action_id: "submit",
      input: {
        name: "Jane",
        env: "dev",
        threshold: "0.5",
        retries: "2",
        dryRun: "true",
        features: ["a", "b"],
        secretHidden: "raw",
        unknownKey: "ignored",
      },
    },
    {},
  );
  assert.deepEqual(resolvedForm, { resolved: true });
  assert.deepEqual(env.formAnswerBodies.at(-1), {
    answer: {
      name: "Jane",
      env: "dev",
      threshold: 0.5,
      retries: 2,
      dryRun: true,
      features: ["a", "b"],
      secretHidden: "raw",
    },
  });

  // inbox enqueued -> queued_upsert -> cancelQueued
  env.inbox = structuredClone(FIXTURE_INBOX);
  env.server.pushEvent(inboxEnqueuedEvent(sessionId));
  await waitFor(
    () =>
      watch.events.some(
        (e) => e.type === "queued_upsert" && e.queued.some((q) => q.id === FIXTURE_INBOX[0]!.id),
      ),
    3_000,
    "queued_upsert from inbox",
  );
  const cancelled = await env.adapter.cancelQueued({ session_id: sessionId, queue_id: FIXTURE_INBOX[0]!.id }, {});
  assert.deepEqual(cancelled, { ok: true });
  assert.equal(env.server.findRequests("DELETE", `/api/session/${sessionId}/inbox/${FIXTURE_INBOX[0]!.id}`).length, 1);

  // execution succeeded + idle message -> turn completed, session idle
  env.messages.push(makeIdleMessage("msg_flow_idle", 1798339420000, "succeeded"));
  env.server.pushEvent(executionEvent("succeeded", sessionId));
  await waitFor(
    () =>
      watch.events.some((e) => e.type === "turn_upsert" && e.turn.id === "t_msg_flow_user" && e.turn.status === "completed") &&
      watch.events.some((e) => e.type === "session_upsert" && e.session.status === "idle"),
    4_000,
    "turn completed + session idle",
  );
  assert.equal(env.server.sseConnections, 1);
  await watch.stop();
  assert.equal(watch.finished(), true);
});

test("adapter: interrupt, send (started/steered/queued/command), promoteQueued, runCommand, getCommands, getSlots", async (t) => {
  const env = await createTestEnv(t);
  const sessionId = FIXTURE_SESSION.id;

  const interrupted = await env.adapter.interrupt({ session_id: sessionId }, {});
  assert.deepEqual(interrupted, { ok: true });
  const interruptReq = env.server.findRequests("POST", `/api/session/${sessionId}/interrupt`)[0];
  assert.equal(interruptReq?.query.get("resume"), "false");
  assert.equal(env.interruptCalls, 1);

  const started = await env.adapter.send(
    { session_id: sessionId, client_msg_id: "c-1", parts: [{ type: "text", text: "hello" }] },
    {},
  );
  const startedResult = started as { outcome: string; turn_id?: string; item_id?: string };
  assert.equal(startedResult.outcome, "started");
  const firstPrompt = env.promptBodies.at(-1)!;
  assert.equal(firstPrompt.text, "hello");
  assert.equal(firstPrompt.delivery, undefined);
  assert.deepEqual(firstPrompt.metadata, { "aa.client_msg_id": "c-1" });
  assert.equal(startedResult.turn_id, `t_${String(firstPrompt.id)}`);
  assert.equal(startedResult.item_id, `${startedResult.turn_id}#u`);

  const steered = await env.adapter.send(
    {
      session_id: sessionId,
      client_msg_id: "c-2",
      parts: [{ type: "text", text: "steer me" }],
      delivery: "steer",
    },
    {},
  );
  assert.equal(steered.outcome, "steered");
  assert.equal(env.promptBodies.at(-1)!.delivery, "steer");

  const queued = await env.adapter.send(
    {
      session_id: sessionId,
      client_msg_id: "c-3",
      parts: [{ type: "text", text: "queue me" }],
      delivery: "queue",
    },
    {},
  );
  assert.equal(queued.outcome, "queued");
  const queueId = queued.outcome === "queued" ? queued.queue_id : "";
  assert.equal(env.promptBodies.at(-1)!.delivery, "queue");
  assert.equal(queueId, String(env.promptBodies.at(-1)!.id));
  assert.match(queueId, /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/u);
  assert.equal(env.inbox.some((item) => item.id === queueId), true);

  // deduplicateSend: same client_msg_id reuses the cached result without a new prompt
  const promptCount = env.promptBodies.length;
  const again = await env.adapter.send(
    { session_id: sessionId, client_msg_id: "c-1", parts: [{ type: "text", text: "hello" }] },
    {},
  );
  assert.deepEqual(again, started);
  assert.equal(env.promptBodies.length, promptCount);

  const promoted = await env.adapter.promoteQueued(
    { session_id: sessionId, queue_id: queueId, mode: "steer" },
    {},
  );
  const promotedResult = promoted as { outcome: string; turn_id?: string };
  assert.equal(promotedResult.outcome, "steered");
  assert.equal(promotedResult.turn_id, `t_${queueId}`);
  assert.deepEqual(env.inboxPatches.at(-1), { id: queueId, body: { delivery: "steer" } });

  await env.adapter.promoteQueued({ session_id: sessionId, queue_id: queueId, mode: "interrupt_and_send" }, {});
  assert.equal(env.interruptCalls, 2);

  env.inboxConflict = true;
  await assert.rejects(
    () => env.adapter.promoteQueued({ session_id: sessionId, queue_id: queueId, mode: "steer" }, {}),
    (err: unknown) => err instanceof AapError && err.code === "busy",
  );
  env.inboxConflict = false;

  const commandResult = await env.adapter.send(
    {
      session_id: sessionId,
      client_msg_id: "c-cmd",
      parts: [],
      command: { id: "review", name: "review", args: "pr 1" },
    },
    {},
  );
  assert.equal(commandResult.outcome, "started");
  assert.deepEqual(env.commandBodies.at(-1), { name: "review", text: "pr 1" });

  const run = await env.adapter.runCommand({ session_id: sessionId, command_id: "init" }, {});
  assert.deepEqual(run, {});
  assert.deepEqual(env.commandBodies.at(-1), { name: "init", text: "" });

  env.commandFailure = true;
  await assert.rejects(
    () => env.adapter.runCommand({ session_id: sessionId, command_id: "boom" }, {}),
    (err: unknown) => err instanceof AapError && err.code === "internal" && err.retryable === false,
  );
  env.commandFailure = false;

  const { commands } = await env.adapter.getCommands({ session_id: sessionId }, {});
  assert.deepEqual(commands.map((c) => c.id), ["init", "review", "goal"]);
  const commandCatalog = env.server.findRequests("GET", "/api/command").at(-1);
  assert.equal(commandCatalog?.query.get("location[directory]"), TEST_DIR);

  const { slots } = await env.adapter.getSlots({ session_id: sessionId }, {});
  assert.deepEqual(slots, []);

  // prompt id rejected once -> adapter retries without body.id (fallback)
  env.rejectPromptIdOnce = true;
  const before = env.promptBodies.length;
  const fallback = await env.adapter.send(
    { session_id: sessionId, client_msg_id: "c-400", parts: [{ type: "text", text: "retry without id" }] },
    {},
  );
  const attempts = env.promptBodies.slice(before);
  assert.equal(attempts.length, 2);
  assert.match(String(attempts[0]!.id), /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/u);
  assert.equal("id" in attempts[1]!, false);
  assert.equal(fallback.outcome, "started");
});

test("adapter: setSelections sends agent/model/variant bodies and returns full selections", async (t) => {
  const env = await createTestEnv(t);
  const sessionId = FIXTURE_SESSION.id;
  const res = await env.adapter.setSelections(
    { session_id: sessionId, values: { agent: "build", model: "opencode/deepseek-v4.1-flash-free", variant: "high" } },
    {},
  );
  assert.deepEqual(env.agentBodies.at(-1), { agent: "build" });
  assert.deepEqual(env.modelBodies[0], {
    model: { id: "deepseek-v4.1-flash-free", providerID: "opencode", variant: "max" },
  });
  assert.deepEqual(env.modelBodies[1], {
    model: { id: "deepseek-v4.1-flash-free", providerID: "opencode", variant: "high" },
  });
  const byId = new Map(res.selections.map((s) => [s.id, s.value]));
  assert.equal(byId.get("agent"), "build");
  assert.equal(byId.get("model"), "opencode/deepseek-v4.1-flash-free");
  assert.equal(byId.get("variant"), "high");

  const defaultVariant = await env.adapter.setSelections(
    { session_id: sessionId, values: { variant: "__default__" } },
    {},
  );
  const lastModel = env.modelBodies.at(-1) as { model: Record<string, unknown> };
  assert.equal("variant" in lastModel.model, false);
  assert.equal(defaultVariant.selections.find((s) => s.id === "variant")?.value, "__default__");

  for (const [values, label] of [
    [{ bogus: "x" }, "unknown key"],
    [{ agent: "no-such-agent" }, "unknown agent"],
    [{ model: "no/such-model" }, "unknown model"],
    [{ variant: "extreme" }, "unknown variant"],
  ] as const) {
    await assert.rejects(
      () => env.adapter.setSelections({ session_id: sessionId, values: { ...values } as never }, {}),
      (err: unknown) => err instanceof AapError && err.code === "invalid_argument",
      label,
    );
  }

  // failure path: re-reads the session, then rethrows mapped error
  env.modelFailure = true;
  const detailGetsBefore = env.server.findRequests("GET", `/api/session/${sessionId}`).length;
  await assert.rejects(
    () =>
      env.adapter.setSelections(
        { session_id: sessionId, values: { model: "lxns-chiffon/deepseek-ai/DeepSeek-V4.1-Flash-1214" } },
        {},
      ),
    (err: unknown) => err instanceof AapError && err.code === "internal" && err.retryable === true,
  );
  assert.ok(env.server.findRequests("GET", `/api/session/${sessionId}`).length > detailGetsBefore);
});

test("adapter: watchSessions snapshot/upsert/delete; close leaves the attached server running", async (t) => {
  const env = await createTestEnv(t);
  const controller = new AbortController();
  const events: Array<Record<string, unknown>> = [];
  const loop = (async () => {
    try {
      for await (const ev of env.adapter.watchSessions({}, { signal: controller.signal })) {
        events.push(ev as unknown as Record<string, unknown>);
      }
    } catch (err) {
      if (!controller.signal.aborted) throw err;
    }
  })();
  void loop.catch(() => undefined);
  await waitFor(() => events.length > 0, 4_000, "sessions_snapshot");
  assert.equal(events[0]!.type, "sessions_snapshot");
  const snapshot = events[0] as { sessions: unknown[] };
  assert.equal(snapshot.sessions.length, 2);

  const session = env.sessions.find((s) => s.id === FIXTURE_SESSION.id)!;
  session.title = "Renamed via SSE";
  env.server.pushEvent(sessionRenamedEvent(FIXTURE_SESSION.id, "Renamed via SSE"));
  await waitFor(
    () => events.some((e) => e.type === "session_upsert" && (e.session as { title?: string }).title === "Renamed via SSE"),
    4_000,
    "session_upsert after rename",
  );

  env.server.pushEvent(sessionDeletedEvent(FIXTURE_SESSION.id));
  await waitFor(
    () => events.some((e) => e.type === "session_deleted" && e.session_id === FIXTURE_SESSION.id),
    3_000,
    "session_deleted",
  );
  env.sessions = env.sessions.filter((s) => s.id !== FIXTURE_SESSION.id);

  controller.abort();
  await loop.catch(() => undefined);
  await env.adapter.close();

  // attached service must still be alive after adapter.close()
  const res = await fetch(`${env.server.url}/api/info`, {
    headers: { authorization: `Basic ${Buffer.from(`opencode:${FIXTURE_PASSWORD}`).toString("base64")}` },
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { version: string };
  assert.equal(body.version, "2.6.7");
});

test("adapter: SSE disconnect triggers backoff reconnect and full REST resync", async (t) => {
  const env = await createTestEnv(t);
  const sessionId = FIXTURE_SESSION.id;
  const watch = await startWatch(env.adapter, sessionId);
  t.after(() => watch.stop().catch(() => undefined));
  const messagePath = `/api/session/${sessionId}/message`;
  const baseline = env.server.findRequests("GET", messagePath).length;
  const connectionsBefore = env.server.sseConnections;

  env.server.endSseStreams();
  await waitFor(
    () =>
      env.server.findRequests("GET", messagePath).length > baseline &&
      env.server.sseConnections > connectionsBefore &&
      env.server.findRequests("GET", `/api/session/${sessionId}/permission`).length >= 2,
    5_000,
    "reconnect + resync",
  );
  // resync did a fresh full fetch including permission/form/inbox endpoints
  assert.ok(env.server.findRequests("GET", `/api/session/${sessionId}/permission`).length >= 2);
  await watch.stop();
});

test("adapter: session.deleted event removes an observed session; no secrets in stderr logs", async (t) => {
  const env = await createTestEnv(t);
  const sessionId = FIXTURE_SESSION.id;
  const watch = await startWatch(env.adapter, sessionId);
  env.sessions = env.sessions.filter((s) => s.id !== sessionId);
  env.server.pushEvent(sessionDeletedEvent(sessionId));
  await waitFor(
    () => watch.events.some((e) => e.type === "session_deleted" && e.session_id === sessionId),
    3_000,
    "session_deleted watch event",
  );
  await watch.stop();
  await assert.rejects(
    () => env.adapter.getSession({ session_id: sessionId }, {}),
    (err: unknown) => err instanceof AapError && err.code === "not_found",
  );
  const logText = env.stderr.join("\n");
  assert.equal(logText.includes(FIXTURE_PASSWORD), false);
  assert.equal(/Authorization:\s*Basic\s+[A-Za-z0-9+/=]+/u.test(logText), false);
  assert.ok(env.stderr.some((line) => line.includes("attached to service")));
});

test("adapter: in-flight syncFull does not close a permission added by SSE while GET /permission is pending", async (t) => {
  const env = await createTestEnv(t);
  const sessionId = FIXTURE_SESSION.id;
  env.permissions = [];
  env.forms = [];

  let releasePermission!: () => void;
  const gate = new Promise<void>((resolve) => {
    releasePermission = resolve;
  });
  let permissionRequests = 0;
  env.server.route("GET", "/api/session/:id/permission", async () => {
    permissionRequests += 1;
    const staleSnapshot = structuredClone(env.permissions); // captured at request time
    if (permissionRequests === 1) await gate;
    return { body: { data: staleSnapshot } };
  });

  const controller = new AbortController();
  const events: WatchEvent[] = [];
  const loop = (async () => {
    try {
      for await (const ev of env.adapter.watchSession(
        { session_id: sessionId, max_turns: 10 },
        { signal: controller.signal },
      )) {
        events.push(ev);
      }
    } catch {
      // aborted at teardown
    }
  })();
  void loop.catch(() => undefined);
  t.after(async () => {
    controller.abort();
    await loop.catch(() => undefined);
  });

  // watchSession's initial syncFull is now blocked on GET /permission (stale empty snapshot)
  await waitFor(
    () => permissionRequests === 1 && env.server.sseConnections >= 1,
    4_000,
    "syncFull blocked on GET /permission",
  );

  // SSE adds a permission while the stale GET response is still in flight. Push session.created
  // right after: its debounced list refresh runs outside the session chain, proving the serial
  // event pump already processed permission.asked (FIFO).
  const listRequestsBefore = env.server.findRequests("GET", "/api/session").length;
  env.permissions.push(structuredClone(FIXTURE_PERMISSION));
  env.server.pushEvent(permissionAskedEvent());
  env.server.pushEvent(sessionCreatedEvent(sessionId));
  await waitFor(
    () => env.server.findRequests("GET", "/api/session").length > listRequestsBefore,
    4_000,
    "event pump processed permission.asked",
  );
  releasePermission();

  await waitFor(() => events.some((e) => e.type === "snapshot"), 4_000, "snapshot after gate release");
  const snapshotEvent = events.find((e) => e.type === "snapshot");
  assert.ok(snapshotEvent && snapshotEvent.type === "snapshot");
  assert.equal(
    snapshotEvent.snapshot.interactions.some((i) => i.id === `perm:${FIXTURE_PERMISSION.id}`),
    true,
    "new permission survives the in-flight syncFull",
  );
  assert.equal(snapshotEvent.snapshot.session.pending_interaction_count, 1);
  assert.equal(snapshotEvent.snapshot.session.status, "waiting_interaction");

  // Subsequent getSnapshot re-reads the permission list containing perm:x: must not throw
  // invalid_argument (bug would have poisoned closedInteractionIds and made every sync fail).
  const again = await env.adapter.getSnapshot({ session_id: sessionId, max_turns: 10 }, {});
  assert.equal(again.interactions.some((i) => i.id === `perm:${FIXTURE_PERMISSION.id}`), true);

  // Reconnect resync must also stay healthy
  const messageGets = env.server.findRequests("GET", `/api/session/${sessionId}/message`).length;
  env.server.endSseStreams();
  await waitFor(
    () => env.server.findRequests("GET", `/api/session/${sessionId}/message`).length > messageGets,
    5_000,
    "resync after reconnect",
  );
  const afterResync = await env.adapter.getSnapshot({ session_id: sessionId, max_turns: 10 }, {});
  assert.equal(afterResync.interactions.some((i) => i.id === `perm:${FIXTURE_PERMISSION.id}`), true);
  controller.abort();
  await loop.catch(() => undefined);
});

test("adapter: syncFull tolerates a closed form id still listed by GET /form", async (t) => {
  const env = await createTestEnv(t);
  const sessionId = FIXTURE_SESSION.id;
  env.forms = [];
  const watch = await startWatch(env.adapter, sessionId);
  t.after(() => watch.stop().catch(() => undefined));

  env.forms.push(structuredClone(FIXTURE_FORM));
  env.server.pushEvent(formCreatedEvent());
  await waitFor(
    () =>
      watch.events.some(
        (e) => e.type === "interactions_upsert" && e.interactions.some((i) => i.id === `form:${FIXTURE_FORM.id}`),
      ),
    3_000,
    "form interaction",
  );
  const resolved = await env.adapter.interact(
    { session_id: sessionId, interaction_id: `form:${FIXTURE_FORM.id}`, action_id: "cancel" },
    {},
  );
  assert.deepEqual(resolved, { resolved: true });

  // stale server list still contains the form id that was already closed locally
  env.forms.push(structuredClone(FIXTURE_FORM));
  const snap = await env.adapter.getSnapshot({ session_id: sessionId, max_turns: 10 }, {});
  assert.equal(snap.interactions.some((i) => i.id === `form:${FIXTURE_FORM.id}`), false);
  assert.equal(snap.session.pending_interaction_count, 0);
  await watch.stop();
});

test("adapter: concurrent watchSession keeps observed refcount until the last consumer ends", async (t) => {
  const env = await createTestEnv(t);
  const sessionId = FIXTURE_SESSION.id;
  const first = await startWatch(env.adapter, sessionId);
  const second = await startWatch(env.adapter, sessionId);
  t.after(async () => {
    await first.stop().catch(() => undefined);
    await second.stop().catch(() => undefined);
  });

  await first.stop();
  const messagePath = `/api/session/${sessionId}/message`;
  const baseline = env.server.findRequests("GET", messagePath).length;
  const connectionsBefore = env.server.sseConnections;
  env.server.endSseStreams();
  await waitFor(
    () =>
      env.server.findRequests("GET", messagePath).length > baseline &&
      env.server.sseConnections > connectionsBefore,
    5_000,
    "resync while the second watcher is still active",
  );

  await second.stop();
  const baselineAfterLast = env.server.findRequests("GET", messagePath).length;
  env.server.endSseStreams();
  await waitFor(
    () => env.server.sseConnections > connectionsBefore + 1,
    5_000,
    "reconnect after all watchers stopped",
  );
  await sleep(120);
  assert.equal(env.server.findRequests("GET", messagePath).length, baselineAfterLast);
});
