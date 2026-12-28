/**
 * Sanitized OpenCode 2.6.7 read-only captures (shape 1:1 with the live service) plus
 * synthetic message/event builders used by the opencode-* tests.
 */

import type {
  OcAgentInfo,
  OcCommandInfo,
  OcEvent,
  OcFormInfo,
  OcFormField,
  OcInboxItem,
  OcMessage,
  OcModelInfo,
  OcPermissionRequest,
  OcSessionInfo,
} from "../../src/runtime/agents/opencode/types.js";

export const FIXTURE_PASSWORD = "test-password-2.6.7";

export const FIXTURE_INFO = {
  version: "2.6.7",
  pid: 17616,
  hostname: "test-host",
  urls: ["http://127.0.0.1:28894", "https://example.opentunnel.xyz"],
  paths: { tmp: "C:\\Users\\example\\AppData\\Local\\Temp\\opencode" },
  capabilities: { persistentPty: true },
};

export const FIXTURE_SERVICE_REGISTRATION = {
  id: "a08d9642-47ef-4e2b-8403-b07f2d432332",
  version: "2.6.7",
  url: "http://127.0.0.1:28894",
  pid: 17616,
  password: FIXTURE_PASSWORD,
};

export const FIXTURE_LOCATION = {
  directory: "D:\\Github\\Agents-Anywhere",
  project: {
    id: "9490ed68a4f8956f60dbbf3780db32edbf975854",
    directory: "D:\\Github\\Agents-Anywhere",
    canonical: "D:\\Github\\Agents-Anywhere",
  },
};

export const FIXTURE_SESSION: OcSessionInfo = {
  id: "ses_d4ac9717affelbf8rfPGDaSZOh",
  projectID: "9490ed68a4f8956f60dbbf3780db32edbf975854",
  agent: "Team",
  model: { id: "deepseek-ai/DeepSeek-V4.1-Flash-1214", providerID: "lxns-chiffon", variant: "max" },
  cost: 0.2405,
  tokens: { input: 1200, output: 340, reasoning: 100, cache: { read: 0, write: 0 } },
  outcome: "succeeded",
  time: { created: 1798336582208, updated: 1798338760475, busy: 1798338737339, idle: 1798338760502 },
  title: "OpenCode V2 remote session",
  location: { directory: "D:\\Github\\Agents-Anywhere" },
};

export const FIXTURE_CHILD_SESSION: OcSessionInfo = {
  id: "ses_d4ab7000dffehk3cTnV846Za11",
  parentID: FIXTURE_SESSION.id,
  projectID: FIXTURE_SESSION.projectID,
  agent: "researcher",
  model: { id: "deepseek-ai/DeepSeek-V4.1-Flash-1214", providerID: "lxns-chiffon", variant: "max" },
  cost: 0.1217,
  tokens: { input: 800, output: 220, reasoning: 60, cache: { read: 0, write: 0 } },
  outcome: "succeeded",
  time: { created: 1798336583000, updated: 1798338760000 },
  title: "OpenCode 2.6.7 research",
  location: { directory: "D:\\Github\\Agents-Anywhere" },
};

export const FIXTURE_ARCHIVED_SESSION: OcSessionInfo = {
  ...FIXTURE_CHILD_SESSION,
  id: "ses_archived0000000000000000",
  title: "Archived session",
  time: { ...FIXTURE_CHILD_SESSION.time, archived: 1798338769999 },
};

export const FIXTURE_SESSIONS_PAGE = {
  data: [FIXTURE_SESSION, FIXTURE_CHILD_SESSION],
  cursor: {
    previous: "eyJhbmNob3IiOiJwcmV2In0",
    next: "eyJhbmNvciI6Im5leHQifQ",
  },
};

export const EMPTY_SESSIONS_PAGE = { data: [], cursor: { previous: null, next: null } };

export const FIXTURE_MESSAGES_ASC: OcMessage[] = [
  {
    id: "msg_2b557c430001userAAAAAAAA",
    type: "user",
    time: { created: 1798338700000 },
    text: "Please inspect README.md",
    files: [{ uri: "file:///D:/Github/Agents-Anywhere/README.md", name: "README.md" }],
    metadata: { "aa.client_msg_id": "client-msg-1" },
  },
  {
    id: "msg_2b557c43b001bvvELmp5YfqJHz",
    type: "assistant",
    agent: "Team",
    model: { id: "deepseek-ai/DeepSeek-V4.1-Flash-1214", providerID: "lxns-chiffon", variant: "max" },
    time: { created: 1798338710000, firstToken: 1798338711000, streamed: 1798338715000, completed: 1798338720000 },
    content: [
      { type: "reasoning", text: "Looking at the README first.", time: { created: 1798338710000, completed: 1798338711000 } },
      { type: "text", text: "I will read the README." },
      {
        type: "tool",
        id: "call_1",
        name: "read_file",
        state: {
          type: "completed",
          status: "completed",
          input: { filePath: "README.md" },
          content: [{ type: "text", text: "# Agents Anywhere" }],
        },
        time: { created: 1798338712000, completed: 1798338714000 },
      },
    ],
    finish: "stop",
  },
  {
    id: "msg_2b557cf36001QPb1NhSZBgu3e4",
    type: "idle",
    outcome: "succeeded",
    time: { created: 1798338760502 },
  },
];

export const FIXTURE_MESSAGES_DESC = {
  data: [...FIXTURE_MESSAGES_ASC].reverse(),
  cursor: {
    previous: "eyJpZCI6Im1zZ19wcmV2Iiwib3JkZXIiOiJkZXNjIiwiZGlyZWN0aW9uIjoicHJldmlvdXMifQ",
    next: "eyJpZCI6Im1zZ19uZXh0Iiwib3JkZXIiOiJkZXNjIiwiZGlyZWN0aW9uIjoibmV4dCJ9",
  },
};

export const FIXTURE_AGENTS: OcAgentInfo[] = [
  {
    id: "Team",
    name: "Team",
    description: "Team lead agent",
    mode: "primary",
    hidden: false,
    system: "X".repeat(35047),
  },
  {
    id: "build",
    name: "Build",
    description: "Implements code changes",
    mode: "primary",
    hidden: false,
  },
  {
    id: "explore",
    name: "Explore",
    description: "Read-only exploration subagent",
    mode: "subagent",
    hidden: false,
  },
  {
    id: "title",
    name: "Title",
    description: "Auto title generator",
    mode: "primary",
    hidden: true,
  },
];

export const FIXTURE_MODELS: OcModelInfo[] = [
  {
    providerID: "opencode",
    id: "deepseek-v4.1-flash-free",
    modelID: "deepseek-v4.1-flash-free",
    name: "DeepSeek V4.1 Flash 1214 Free",
    type: "chat",
    status: "active",
    enabled: true,
    variants: [{ id: "low" }, { id: "high" }, { id: "max" }],
    limit: { context: 200000, output: 32000 },
  },
  {
    providerID: "lxns-chiffon",
    id: "deepseek-ai/DeepSeek-V4.1-Flash-1214",
    modelID: "deepseek-ai/DeepSeek-V4.1-Flash-1214",
    name: "DeepSeek V4.1 Flash",
    type: "chat",
    status: "active",
    enabled: true,
    variants: [{ id: "low" }, { id: "max" }],
  },
  {
    providerID: "opencode",
    id: "disabled-model",
    modelID: "disabled-model",
    name: "Disabled",
    type: "chat",
    status: "deprecated",
    enabled: false,
  },
];

export const FIXTURE_MODEL_DEFAULT: OcModelInfo = FIXTURE_MODELS[1]!;

export const FIXTURE_COMMANDS: OcCommandInfo[] = [
  { name: "init", description: "guided AGENTS.md setup" },
  { name: "review", description: "review changes [commit|branch|pr]" },
  { name: "goal", description: "set a goal" },
];

export const FIXTURE_ERRORS = {
  unauthorized: { status: 401, body: { _tag: "UnauthorizedError", message: "Authentication required" } },
  sessionNotFound: {
    status: 404,
    body: { _tag: "SessionNotFoundError", sessionID: "ses_doesnotexist", message: "Session not found: ses_doesnotexist" },
  },
  invalidCursor: { status: 400, body: { _tag: "InvalidCursorError", message: "Invalid cursor" } },
  locationNotFound: {
    status: 404,
    body: { _tag: "LocationNotFoundError", location: { directory: "D:\\no-such-dir" }, message: "Location not found" },
  },
  conflictBusy: { status: 409, body: { _tag: "SessionBusyError", message: "Session busy" } },
  formSettled: { status: 409, body: { _tag: "FormAlreadySettledError", message: "Form already settled" } },
};

export const FIXTURE_PERMISSION: OcPermissionRequest = {
  id: "per_2b5592f570013Q7tVuftnbgTv0",
  sessionID: FIXTURE_SESSION.id,
  action: "bash",
  resources: ["rm -rf build", "dangerous command"],
  message: "Allow running this command?",
  source: { type: "tool", messageID: "msg_2b557c43b001bvvELmp5YfqJHz", id: "call_1" },
};

export const FIXTURE_FORM_FIELDS: OcFormField[] = [
  { type: "string", key: "name", title: "Your name", description: "Full name", required: true, placeholder: "Jane" },
  {
    type: "string",
    key: "env",
    title: "Environment",
    options: [
      { value: "dev", label: "Development", description: "Local only" },
      { value: "prod", label: "Production" },
    ],
    custom: true,
  },
  { type: "number", key: "threshold", title: "Threshold", default: 0.75 },
  { type: "integer", key: "retries", title: "Retries", default: 3 },
  { type: "boolean", key: "dryRun", title: "Dry run", required: false },
  {
    type: "multiselect",
    key: "features",
    title: "Features",
    options: [{ value: "a", label: "Feature A" }, { value: "b", label: "Feature B" }],
  },
  { type: "external", key: "docs", title: "Open docs", url: "https://opencode.ai/docs" },
  { type: "string", key: "secretHidden", title: "Hidden", hidden: true, default: "h" },
  { type: "string", key: "conditional", title: "Conditional", when: { field: "env", equals: "prod" } },
];

export const FIXTURE_FORM: OcFormInfo = {
  id: "frm_2b5592f570013Q7tVuftnbgTv0",
  sessionID: FIXTURE_SESSION.id,
  title: "Deploy configuration",
  metadata: { description: "Please confirm deployment settings" },
  fields: FIXTURE_FORM_FIELDS,
};

export const FIXTURE_FORM_DETAIL = {
  ...FIXTURE_FORM,
  state: { type: "pending" },
};

export const FIXTURE_INBOX: OcInboxItem[] = [
  {
    id: "msg_2b557d000001queuedAAAAAAAA",
    sessionID: FIXTURE_SESSION.id,
    type: "user",
    payload: {
      text: "Queued follow-up prompt",
      metadata: { "aa.client_msg_id": "queued-client-1" },
    },
    delivery: "queue",
    time: { created: 1798338800000 },
  },
  {
    id: "in_compaction_1",
    sessionID: FIXTURE_SESSION.id,
    type: "compaction",
    payload: {},
    delivery: "queue",
    time: { created: 1798338801000 },
  },
];

// ── Synthetic builders ────────────────────────────────────────────────────────────────────────────────────────────

export function makeUserMessage(id: string, created: number, text: string, metadata?: Record<string, unknown>): OcMessage {
  return { id, type: "user", time: { created }, text, ...(metadata ? { metadata } : {}) };
}

export function makeAssistantMessage(
  id: string,
  created: number,
  content: OcMessage["content"],
  extra: Partial<OcMessage> = {},
): OcMessage {
  return { id, type: "assistant", time: { created }, content: content ?? [], ...extra };
}

export function makeIdleMessage(id: string, created: number, outcome = "succeeded", error?: Record<string, unknown>): OcMessage {
  return { id, type: "idle", time: { created }, outcome, ...(error ? { error: error as OcMessage["error"] } : {}) };
}

export function makeEvent(type: string, data: Record<string, unknown>, created?: number): OcEvent {
  return {
    id: `evt_${type.replace(/\./gu, "_")}`,
    type,
    ...(created !== undefined ? { created } : {}),
    data,
  };
}

export const SSE_CONNECTED_FRAME =
  'data: {"id":"evt_2b5592f570013Q7tVuftnbgTv0","type":"server.connected","data":{"stream":"347997d3-9ee0-4771-8340-648f84aca0c5"}}\n\n';

export const SSE_HEARTBEAT_FRAME = ": heartbeat\n\n";

export const SSE_MIXED_CHUNK =
  `${SSE_CONNECTED_FRAME}: heartbeat\n\ndata: {"id":"evt_1","type":"session.renamed","created":1798338800000,"data":{"sessionID":"${FIXTURE_SESSION.id}"}}\n\n: keepalive\n\ndata: {not json}\n\n`;

export function permissionAskedEvent(request: OcPermissionRequest = FIXTURE_PERMISSION): OcEvent {
  return makeEvent("permission.asked", { ...request });
}

export function permissionRepliedEvent(requestID: string, sessionID = FIXTURE_SESSION.id): OcEvent {
  return makeEvent("permission.replied", { sessionID, requestID, reply: "once" });
}

export function formCreatedEvent(form: OcFormInfo = FIXTURE_FORM): OcEvent {
  return makeEvent("form.created", { form });
}

export function formRepliedEvent(formID = FIXTURE_FORM.id, sessionID = FIXTURE_SESSION.id): OcEvent {
  return makeEvent("form.replied", { id: formID, sessionID, answer: {} });
}

export function formCancelledEvent(formID = FIXTURE_FORM.id, sessionID = FIXTURE_SESSION.id): OcEvent {
  return makeEvent("form.cancelled", { id: formID, sessionID });
}

export function executionEvent(
  kind: "started" | "succeeded" | "failed" | "interrupted",
  sessionID = FIXTURE_SESSION.id,
): OcEvent {
  return makeEvent(`session.execution.${kind}`, {
    sessionID,
    ...(kind === "failed" ? { error: { code: "provider_error", message: "upstream failed" } } : {}),
    ...(kind === "interrupted" ? { reason: "user" } : {}),
  });
}

export function textDeltaEvent(assistantMessageID: string, delta: string, ordinal = 0, sessionID = FIXTURE_SESSION.id): OcEvent {
  return makeEvent("session.text.delta", { sessionID, assistantMessageID, ordinal, delta });
}

export function reasoningDeltaEvent(assistantMessageID: string, delta: string, sessionID = FIXTURE_SESSION.id): OcEvent {
  return makeEvent("session.reasoning.delta", { sessionID, assistantMessageID, ordinal: 0, delta });
}

export function textEndedEvent(assistantMessageID: string, text: string, sessionID = FIXTURE_SESSION.id): OcEvent {
  return makeEvent("session.text.ended", { sessionID, assistantMessageID, ordinal: 0, text });
}

export function toolSuccessEvent(sessionID = FIXTURE_SESSION.id, assistantMessageID = "msg_assistant_live"): OcEvent {
  return makeEvent("session.tool.success", { sessionID, assistantMessageID, toolCallID: "call_1" });
}

export function inboxEnqueuedEvent(sessionID = FIXTURE_SESSION.id): OcEvent {
  return makeEvent("session.inbox.enqueued", { sessionID, inboxID: FIXTURE_INBOX[0]!.id });
}

export function sessionRenamedEvent(sessionID = FIXTURE_SESSION.id, title = "Renamed"): OcEvent {
  return makeEvent("session.renamed", { sessionID, title });
}

export function sessionDeletedEvent(sessionID = FIXTURE_SESSION.id): OcEvent {
  return makeEvent("session.deleted", { sessionID });
}

export function sessionCreatedEvent(sessionID: string): OcEvent {
  return makeEvent("session.created", {
    sessionID,
    projectID: FIXTURE_SESSION.projectID,
    location: { directory: "D:\\Github\\Agents-Anywhere" },
    slug: "new-session",
    version: "2.6.7",
  });
}
