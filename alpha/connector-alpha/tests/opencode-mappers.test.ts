import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { AapError } from "@anywhere-labs/aap";

import {
  NO_VARIANT,
  buildCapabilities,
  buildSelections,
  classifyToolKind,
  mapCommands,
  mapFileUriToPath,
  mapFormAnswerToReply,
  mapFormToInteraction,
  mapInboxToQueued,
  mapMessageToItems,
  mapPermissionToInteraction,
  mapSession,
  mintOpencodeId,
  modelKey,
  normalizeDirectoryPath,
  parseModelKey,
  parseOcInfo,
  toFileUri,
  turnIdForMessage,
} from "../src/runtime/agents/opencode/index.js";
import {
  FIXTURE_AGENTS,
  FIXTURE_COMMANDS,
  FIXTURE_FORM,
  FIXTURE_FORM_FIELDS,
  FIXTURE_INBOX,
  FIXTURE_MESSAGES_ASC,
  FIXTURE_MODEL_DEFAULT,
  FIXTURE_MODELS,
  FIXTURE_PERMISSION,
  FIXTURE_SESSION,
} from "./helpers/opencode-fixtures.js";

test("mintOpencodeId: deterministic, descending-time format, both prefixes", () => {
  const re = /^(ses|msg)_[0-9a-f]{12}[0-9A-Za-z]{14}$/u;
  const a = mintOpencodeId("ses", "request-1", 1798338800000);
  const b = mintOpencodeId("ses", "request-1", 1798338800000);
  const c = mintOpencodeId("ses", "request-2", 1798338800000);
  const d = mintOpencodeId("msg", "request-1", 1798338800000);
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.notEqual(a, d);
  assert.match(a, re);
  assert.match(d, re);
  // descending time part: a later timestamp yields a smaller hex time part
  const earlier = mintOpencodeId("ses", "seed", 1798338800000);
  const later = mintOpencodeId("ses", "seed", 1798338800001);
  assert.ok(later.slice(4, 16) < earlier.slice(4, 16));
});

test("normalizeDirectoryPath: windows drive-letter casing + trailing separators, posix unchanged", () => {
  assert.equal(normalizeDirectoryPath("d:/github/agents-anywhere/", "win32"), "D:\\github\\agents-anywhere");
  assert.equal(normalizeDirectoryPath("C:\\", "win32"), "C:\\");
  assert.equal(normalizeDirectoryPath("d:\\work\\proj\\\\", "win32"), "D:\\work\\proj");
  assert.equal(normalizeDirectoryPath("/tmp/foo/", "linux"), "/tmp/foo");
  assert.equal(normalizeDirectoryPath("/", "linux"), "/");
});

test("toFileUri / mapFileUriToPath round-trip Windows drive paths and POSIX paths", () => {
  if (process.platform === "win32") {
    const winPath = "D:\\x\\y";
    const uri = toFileUri(winPath);
    assert.equal(uri, "file:///D:/x/y");
    assert.equal(mapFileUriToPath(uri), path.resolve(winPath));
    assert.equal(mapFileUriToPath("file:///D:/x/y"), "D:\\x\\y");
    // percent-encoded URL segments decode once; literal '%' in the path is not double-decoded
    assert.equal(mapFileUriToPath("file:///D:/a%20b/c%2520.txt"), "D:\\a b\\c%20.txt");
    const literalPercent = "D:\\a b\\c%20.txt";
    assert.equal(mapFileUriToPath(toFileUri(literalPercent)), path.resolve(literalPercent));
  } else {
    const posixPath = "/tmp/x y/z%20.txt";
    const uri = toFileUri(posixPath);
    assert.ok(uri.startsWith("file:///tmp/x%20y/"));
    assert.equal(mapFileUriToPath(uri), path.resolve(posixPath));
  }
  // non-URL input degrades to the legacy prefix strip
  assert.equal(mapFileUriToPath("file://not a url"), "not a url");
});

test("modelKey / parseModelKey round-trip ids containing slashes", () => {
  const key = modelKey({ providerID: "lxns-chiffon", id: "deepseek-ai/DeepSeek-V4.1-Flash-1214" });
  assert.equal(key, "lxns-chiffon/deepseek-ai/DeepSeek-V4.1-Flash-1214");
  assert.deepEqual(parseModelKey(key!), {
    providerID: "lxns-chiffon",
    id: "deepseek-ai/DeepSeek-V4.1-Flash-1214",
  });
  assert.equal(parseModelKey("no-slash"), undefined);
  assert.equal(parseModelKey("/leading"), undefined);
  assert.equal(modelKey(undefined), undefined);
});

test("classifyToolKind covers read/write/edit/execute/search/fetch/mcp/delete/other", () => {
  assert.equal(classifyToolKind("read_file"), "read");
  assert.equal(classifyToolKind("write_file"), "write");
  assert.equal(classifyToolKind("apply_patch"), "edit");
  assert.equal(classifyToolKind("bash"), "execute");
  assert.equal(classifyToolKind("grep_search"), "search");
  assert.equal(classifyToolKind("webfetch"), "fetch");
  assert.equal(classifyToolKind("mcp__server__tool"), "mcp");
  assert.equal(classifyToolKind("delete_file"), "delete");
  assert.equal(classifyToolKind("mystery"), "other");
});

test("parseOcInfo validates version/pid and rejects malformed payloads", () => {
  const info = parseOcInfo({ version: "2.6.7", pid: 17616, hostname: "h", urls: ["http://127.0.0.1:1"] });
  assert.equal(info?.version, "2.6.7");
  assert.equal(info?.pid, 17616);
  assert.equal(parseOcInfo({ version: "", pid: 1 }), null);
  assert.equal(parseOcInfo({ version: "2.6.7", pid: -1 }), null);
  assert.equal(parseOcInfo({ version: "2.6.7", pid: "12" }), null);
  assert.equal(parseOcInfo("nope"), null);
});

test("mapSession maps fixture session fields, status, actions and capabilities", () => {
  const session = mapSession(FIXTURE_SESSION, {
    agentId: "opencode",
    agentTitle: "OpenCode",
    version: "2.6.7",
  });
  assert.equal(session.id, FIXTURE_SESSION.id);
  assert.equal(session.native_session_id, FIXTURE_SESSION.id);
  assert.deepEqual(session.agent, { id: "opencode", title: "OpenCode", version: "2.6.7" });
  assert.equal(session.title, "OpenCode V2 remote session");
  assert.equal(session.cwd, "D:\\Github\\Agents-Anywhere");
  assert.equal(session.status, "idle");
  assert.equal(session.created_at, new Date(1798336582208).toISOString());
  assert.equal(session.updated_at, new Date(1798338760475).toISOString());
  assert.deepEqual(session.usage, { input_tokens: 1200, output_tokens: 340, cost_usd: 0.2405 });
  assert.deepEqual(session.actions.map((a) => a.id), ["archive"]);
  assert.equal(session.capabilities.rewind.supported, false);
  assert.equal(session.capabilities.input_image.supported, false);
  assert.equal(session.capabilities.input_file.supported, true);
  assert.equal(buildCapabilities().send.supported, true);

  const running = mapSession(FIXTURE_SESSION, { agentId: "a", agentTitle: "A", active: true });
  assert.equal(running.status, "running");
  const waiting = mapSession(FIXTURE_SESSION, { agentId: "a", agentTitle: "A", pendingInteractions: 2 });
  assert.equal(waiting.status, "waiting_interaction");
  assert.equal(waiting.pending_interaction_count, 2);
  const failed = mapSession({ ...FIXTURE_SESSION, outcome: "failed" }, { agentId: "a", agentTitle: "A" });
  assert.equal(failed.status, "error");
  const archived = mapSession(
    { ...FIXTURE_SESSION, time: { ...FIXTURE_SESSION.time, archived: 1798338770000 } },
    { agentId: "a", agentTitle: "A" },
  );
  assert.deepEqual(archived.actions.map((a) => a.id), ["unarchive"]);
});

test("mapCommands maps /api/command rows to AAP commands", () => {
  const commands = mapCommands(FIXTURE_COMMANDS);
  assert.equal(commands.length, 3);
  assert.deepEqual(commands[0], {
    id: "init",
    name: "init",
    execution: "turn",
    args: { mode: "optional" },
    description: "guided AGENTS.md setup",
  });
  assert.equal(mapCommands([{ name: "  " }]).length, 0);
});

test("buildSelections: hidden/subagent filtered, system never leaks, variant from model", () => {
  const selections = buildSelections({
    session: FIXTURE_SESSION,
    agents: FIXTURE_AGENTS,
    models: FIXTURE_MODELS,
    defaultModel: FIXTURE_MODEL_DEFAULT,
  });
  const byId = new Map(selections.map((s) => [s.id, s]));
  const agent = byId.get("agent");
  assert.ok(agent);
  assert.equal(agent.role, "mode");
  assert.equal(agent.placement, "primary");
  assert.equal(agent.value, "Team");
  assert.deepEqual(agent.options?.map((o) => o.value), ["Team", "build"]);
  assert.equal(JSON.stringify(selections).includes("XXXXXXXX"), false);

  const model = byId.get("model");
  assert.ok(model);
  assert.equal(model.role, "model");
  assert.equal(model.value, "lxns-chiffon/deepseek-ai/DeepSeek-V4.1-Flash-1214");
  assert.deepEqual(model.options?.map((o) => o.value), [
    "opencode/deepseek-v4.1-flash-free",
    "lxns-chiffon/deepseek-ai/DeepSeek-V4.1-Flash-1214",
  ]);
  assert.equal(model.options?.[0]?.group, "opencode");

  const variant = byId.get("variant");
  assert.ok(variant);
  assert.equal(variant.role, "reasoning");
  assert.equal(variant.placement, "overflow");
  assert.equal(variant.value, "max");
  assert.deepEqual(variant.options?.map((o) => o.value), [NO_VARIANT, "low", "max"]);

  const draft = buildSelections({
    session: FIXTURE_SESSION,
    agents: FIXTURE_AGENTS,
    models: FIXTURE_MODELS,
    draft: { agent: "build", model: "opencode/deepseek-v4.1-flash-free", variant: "high" },
  });
  const draftMap = new Map(draft.map((s) => [s.id, s]));
  assert.equal(draftMap.get("agent")?.value, "build");
  assert.equal(draftMap.get("model")?.value, "opencode/deepseek-v4.1-flash-free");
  assert.equal(draftMap.get("variant")?.value, "high");

  const noVariant = buildSelections({
    session: { ...FIXTURE_SESSION, model: { id: "plain", providerID: "p" } },
    agents: FIXTURE_AGENTS,
    models: [{ providerID: "p", id: "plain", enabled: true }],
  });
  assert.equal(noVariant.some((s) => s.id === "variant"), false);
});

test("mapMessageToItems: fixture user/assistant/idle (text, reasoning, tool)", () => {
  const [user, assistant, idle] = FIXTURE_MESSAGES_ASC;
  const userItems = mapMessageToItems(user!, 0);
  assert.equal(userItems.length, 1);
  const userItem = userItems[0]!;
  assert.equal(userItem.type, "user");
  assert.equal(userItem.id, `${user!.id}#u`);
  assert.equal(userItem.seq, 0);
  assert.equal(userItem.type === "user" ? userItem.client_msg_id : undefined, "client-msg-1");
  assert.deepEqual(userItem.type === "user" ? userItem.parts : [], [
    { type: "text", text: "Please inspect README.md" },
    {
      type: "file_ref",
      path: mapFileUriToPath("file:///D:/Github/Agents-Anywhere/README.md"),
      label: "README.md",
    },
  ]);

  const assistantItems = mapMessageToItems(assistant!, 1);
  assert.equal(assistantItems.length, 3);
  assert.equal(assistantItems[0]!.type, "thinking");
  assert.equal(assistantItems[0]!.id, `${assistant!.id}#0`);
  assert.equal(assistantItems[0]!.seq, 1);
  assert.equal(assistantItems[1]!.type, "message");
  assert.equal(assistantItems[1]!.id, `${assistant!.id}#1`);
  assert.equal(assistantItems[1]!.seq, 2);
  const tool = assistantItems[2]!;
  assert.equal(tool.type, "tool");
  assert.equal(tool.id, `${assistant!.id}#2`);
  assert.equal(tool.seq, 3);
  if (tool.type === "tool") {
    assert.equal(tool.title, "read_file");
    assert.equal(tool.kind, "read");
    assert.equal(tool.status, "completed");
    assert.deepEqual(tool.input, { filePath: "README.md" });
    assert.ok(tool.output !== undefined);
  }

  assert.deepEqual(mapMessageToItems(idle!, 4), []);
});

test("mapMessageToItems: tool states, shell, notice types, empty user text guard", () => {
  const streaming = mapMessageToItems(
    {
      id: "msg_tool_stream",
      type: "assistant",
      time: { created: 1 },
      content: [
        { type: "tool", id: "t1", name: "bash", state: { type: "streaming", input: { command: "ls" } } },
        { type: "tool", id: "t2", name: "edit_file", state: { type: "error", error: "denied" } },
        { type: "tool", id: "t3", name: "grep", state: "running" },
      ],
    },
    0,
  );
  assert.deepEqual(streaming.map((i) => (i.type === "tool" ? [i.kind, i.status] : null)), [
    ["execute", "in_progress"],
    ["edit", "failed"],
    ["search", "in_progress"],
  ]);

  const shell = mapMessageToItems(
    { id: "msg_shell", type: "shell", time: { created: 2 }, command: "npm test", status: "completed", exit: 0, output: "ok" },
    0,
  );
  assert.equal(shell[0]!.type, "tool");
  if (shell[0]!.type === "tool") {
    assert.equal(shell[0]!.kind, "execute");
    assert.equal(shell[0]!.status, "completed");
    assert.equal(shell[0]!.title, "npm test");
  }
  const shellFailed = mapMessageToItems(
    { id: "msg_shell2", type: "shell", time: { created: 3 }, command: "false", status: "running", exit: 2 },
    0,
  );
  assert.equal(shellFailed[0]!.type === "tool" ? shellFailed[0]!.status : undefined, "in_progress");

  for (const type of ["synthetic", "system", "skill", "agent-switched", "model-switched", "location-switched", "compaction"]) {
    const items = mapMessageToItems(
      { id: `msg_${type}`, type, time: { created: 4 }, text: "detail", description: "summary", skill: "s", name: "Skill" },
      0,
    );
    assert.equal(items.length, 1);
    assert.equal(items[0]!.type, "notice");
    assert.equal(items[0]!.type === "notice" ? items[0]!.kind : undefined, type);
  }

  const empty = mapMessageToItems({ id: "msg_empty", type: "user", time: { created: 5 }, text: "" }, 0);
  assert.equal(empty[0]!.type, "user");
  assert.deepEqual(empty[0]!.type === "user" ? empty[0]!.parts : [], [{ type: "text", text: " " }]);
});

test("turnIdForMessage is t_<messageId>", () => {
  assert.equal(turnIdForMessage("msg_abc"), "t_msg_abc");
});

test("mapPermissionToInteraction maps approval fields and actions", () => {
  const interaction = mapPermissionToInteraction(FIXTURE_PERMISSION, "2026-01-01T00:00:00.000Z");
  assert.equal(interaction.id, `perm:${FIXTURE_PERMISSION.id}`);
  assert.equal(interaction.role, "approval");
  assert.equal(interaction.blocking, true);
  assert.equal(interaction.title, "bash");
  assert.ok(interaction.summary?.includes("rm -rf build"));
  assert.ok(interaction.summary?.includes("Allow running this command?"));
  assert.deepEqual(interaction.badge, { label: "权限请求", tone: "warning" });
  assert.equal(interaction.metrics?.length, 2);
  assert.deepEqual(interaction.actions.map((a) => a.id), ["allow_once", "allow_always", "reject_once"]);
  assert.deepEqual(interaction.actions.map((a) => a.label), ["允许一次", "总是允许", "拒绝"]);
  assert.deepEqual(interaction.actions.map((a) => a.kind === "button" ? a.tone : undefined), [
    "success",
    "default",
    "danger",
  ]);
  assert.equal(interaction.created_at, "2026-01-01T00:00:00.000Z");
});

test("mapFormToInteraction maps all field kinds, hidden skip, external open_url action", () => {
  const interaction = mapFormToInteraction(FIXTURE_FORM, "2026-01-01T00:00:00.000Z");
  assert.equal(interaction.id, `form:${FIXTURE_FORM.id}`);
  assert.equal(interaction.role, "question");
  assert.equal(interaction.blocking, true);
  assert.equal(interaction.title, "Deploy configuration");
  assert.equal(interaction.summary, "Please confirm deployment settings");
  assert.deepEqual(interaction.actions.map((a) => a.id), ["submit", "cancel", "open:6"]);
  const submit = interaction.actions[0];
  assert.equal(submit?.kind, "form");
  if (submit?.kind !== "form") return;
  const fields = new Map(submit.fields.map((f) => [f.id, f]));
  assert.equal(fields.has("secretHidden"), false);
  assert.equal(fields.size, 7);
  const name = fields.get("name")!;
  assert.equal(name.required, true);
  assert.deepEqual(name.input, { type: "text", placeholder: "Jane" });
  const env = fields.get("env")!;
  assert.equal(env.input.type, "single_select");
  if (env.input.type === "single_select") {
    assert.equal(env.input.allow_custom, true);
    assert.equal(env.input.options.length, 2);
    assert.equal(env.input.options[0]?.description, "Local only");
  }
  const threshold = fields.get("threshold")!;
  assert.deepEqual(threshold.input, { type: "text", default_value: "0.75" });
  const retries = fields.get("retries")!;
  assert.deepEqual(retries.input, { type: "text", default_value: "3" });
  const bool = fields.get("dryRun")!;
  assert.equal(bool.input.type, "single_select");
  if (bool.input.type === "single_select") {
    assert.deepEqual(bool.input.options.map((o) => o.value), ["true", "false"]);
  }
  const multi = fields.get("features")!;
  assert.equal(multi.input.type, "multi_select");
  if (multi.input.type === "multi_select") {
    assert.deepEqual(multi.input.options.map((o) => o.value), ["a", "b"]);
  }
  const open = interaction.actions[2];
  assert.equal(open?.kind, "open_url");
  if (open?.kind === "open_url") {
    assert.equal(open.url, "https://opencode.ai/docs");
    assert.equal(open.label, "Open docs");
  }
});

test("mapFormAnswerToReply converts types, passes hidden, ignores unknown, rejects invalid", () => {
  const answer = mapFormAnswerToReply(FIXTURE_FORM_FIELDS, {
    name: "Jane",
    env: "dev",
    threshold: "0.5",
    retries: "2",
    dryRun: "true",
    features: ["a", "b"],
    secretHidden: "raw-hidden",
    conditional: 7,
    unknownKey: "ignored",
  });
  assert.deepEqual(answer, {
    name: "Jane",
    env: "dev",
    threshold: 0.5,
    retries: 2,
    dryRun: true,
    features: ["a", "b"],
    secretHidden: "raw-hidden",
    conditional: "7",
  });
  for (const bad of [
    { dryRun: "maybe" },
    { threshold: "abc" },
    { retries: "" },
    { features: ["a", 1] },
    { features: "a" },
    { name: { nested: true } },
  ]) {
    assert.throws(
      () => mapFormAnswerToReply(FIXTURE_FORM_FIELDS, bad),
      (err: unknown) => err instanceof AapError && err.code === "invalid_argument",
      JSON.stringify(bad),
    );
  }
});

test("mapInboxToQueued keeps only user inbox items with parts and client_msg_id", () => {
  const queued = mapInboxToQueued(FIXTURE_INBOX);
  assert.equal(queued.length, 1);
  assert.deepEqual(queued[0], {
    id: FIXTURE_INBOX[0]!.id,
    client_msg_id: "queued-client-1",
    parts: [{ type: "text", text: "Queued follow-up prompt" }],
    created_at: new Date(1798338800000).toISOString(),
  });
});
