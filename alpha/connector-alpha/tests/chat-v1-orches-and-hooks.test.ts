import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import type { AapHandler } from "@anywhere-labs/aap";
import {
  LocalRouter,
  Mesh,
  MeshCallError,
  MethodNotFoundError,
  PermissionDeniedError,
  query,
  service,
  z,
  type E2EPeer,
  type RpcContext,
  type RpcLogger,
  type Tunnel,
} from "meshcall";

import { computeProfileId } from "../src/common/paths.js";
import { runOrchesCli } from "../src/cli/orches-cli.js";
import { EXIT_ORCHES_AUTH } from "../src/cli/orches-client.js";
import {
  CHAT_SERVICE_NAME,
  ChatActivityReporter,
  type ChatActivityContext,
  type SessionSendAcceptedEvent,
} from "../src/host/chat-activity-reporter.js";
import {
  CloudClient,
  CloudHttpError,
  type DeviceRouterTokens,
} from "../src/host/cloud-client.js";
import { ConnectorHost } from "../src/host/connector-host.js";
import {
  AAP_MESHCALL_AGENTS_SERVICE,
  AAP_MESHCALL_SESSIONS_SERVICE,
} from "../src/contracts/timeline-types.js";
import { MultiAgentAapHub } from "../src/runtime/agents/multi-agent-aap-hub.js";
import { LOCAL_MCP_DISCOVERY_FILE } from "../src/runtime/mcp/local-mcp-server.js";
import { DeviceGate } from "../src/security/device-gate.js";
import { CacheDb } from "../src/storage/cache-db.js";
import { StateDb } from "../src/storage/state-db.js";
import { waitFor } from "./_helpers/test-helpers.js";

function createMemoryIo(inputText = "", env: NodeJS.ProcessEnv = {}) {
  let stdoutText = "";
  let stderrText = "";
  const stdin = new PassThrough();
  if (inputText) stdin.end(inputText);
  else stdin.end();
  return {
    stdout: {
      write(chunk: string | Uint8Array) {
        stdoutText += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
        return true;
      },
    },
    stderr: {
      write(chunk: string | Uint8Array) {
        stderrText += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
        return true;
      },
    },
    stdin,
    isTTY: false,
    env,
    out: () => stdoutText,
    err: () => stderrText,
  };
}

function makeFakeLogger(): RpcLogger {
  const logger: RpcLogger = {
    debug: () => undefined,
    info: () => undefined,
    warning: () => undefined,
    error: () => undefined,
    log: () => undefined,
    bind: () => logger,
  };
  return logger;
}

function makeMockCtx(overrides: {
  service: string;
  method: string;
  tunnel?: Tunnel | null;
  e2e?: E2EPeer | null;
  tokenPrincipal?: string | null;
  metadata?: Record<string, string>;
}): RpcContext {
  const controller = new AbortController();
  const trailers: Record<string, string> = {};
  return {
    signal: controller.signal,
    deadlineMs: null,
    remainingMs: () => null,
    callId: "call-chat-1",
    service: overrides.service,
    method: overrides.method,
    metadata: Object.freeze({ ...(overrides.metadata ?? {}) }),
    idempotencyKey: null,
    instanceId: "dev-chat-1",
    tunnel: overrides.tunnel ?? null,
    e2e: overrides.e2e ?? null,
    tokenPrincipal: overrides.tokenPrincipal ?? null,
    setTrailer: (k: string, v: string) => {
      trailers[k] = v;
    },
    get trailers() {
      return { ...trailers };
    },
    logger: makeFakeLogger(),
  };
}

function seedProfile(
  dataDir: string,
  opts: {
    serverUrl?: string;
    accessLevel?: "full" | "device";
    mode?: "normal" | "encrypted";
    allowMcp?: boolean;
    allowCloudMcp?: boolean;
  } = {},
): StateDb {
  const db = new StateDb(dataDir);
  const profileId = "prof-chat-1";
  const serverUrl = opts.serverUrl ?? "https://alpha.agents-anywhere.test";
  db.upsertProfileAuth(profileId, serverUrl, "usr_alice", {
    accessToken: opts.accessLevel === "device" ? "dev_tok" : "full_tok",
    accessLevel: opts.accessLevel ?? "full",
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    user: { id: "usr_alice", email: "alice@example.test", name: "Alice" },
  });
  db.upsertProfileBinding(profileId, serverUrl, "usr_alice", {
    enrollOnline: true,
    mode: opts.mode ?? "normal",
    deviceId: "dev-chat-1",
    deviceSecret: "sec_123",
    e2ePublicKey: Buffer.alloc(32, 0x22).toString("base64url"),
    e2ePrivateKey: Buffer.alloc(32, 0x11).toString("base64url"),
    allowMcp: opts.allowMcp ?? false,
    allowLocalMcp: opts.allowMcp ?? false,
    allowCloudMcp: opts.allowCloudMcp ?? opts.allowMcp ?? false,
    deviceName: "Mac-Dev",
  });
  db.setActiveProfileId(profileId);
  return db;
}

// ---------------------------------------------------------------------------
// 1. `orches group` CLI tests
// ---------------------------------------------------------------------------

test("orches group ls/status/members/read/post: short handles g1, stdin heredoc, --as, env fallbacks, idempotency, and pre-RPC validation", async (t) => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "aa-orches-group-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));

  const room1Id = "rm_alpha111111111111111111";
  const room2Id = "rm_beta2222222222222222222";
  const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  let failListMembers = false;

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
    const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      id?: number;
      method?: string;
      params?: { name?: string; arguments?: Record<string, unknown> };
    };
    const reply = (result: unknown) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id ?? 1, result }));
    };
    if (rpc.method === "initialize") {
      reply({
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "mock-chat", version: "3.0.2" },
      });
      return;
    }
    const name = String(rpc.params?.name ?? "");
    const args = (rpc.params?.arguments ?? {}) as Record<string, unknown>;
    toolCalls.push({ name, args });
    const ok = (payload: unknown) =>
      reply({ content: [{ type: "text", text: JSON.stringify(payload) }], isError: false });

    if (name === "list_groups") {
      const rooms = [
        {
          room: {
            id: room1Id,
            title: "Release War Room",
            orchestration: { paused: false, busy_delivery_policy: "queue", max_auto_hops: 20, current_auto_hops: 1 },
          },
          participant_count: 3,
          active_agent_count: 1,
          pending_interaction_count: 1,
          unread_count: 2,
          last_event_seq: 12,
        },
        ...(args.include_archived
          ? [
              {
                room: {
                  id: room2Id,
                  title: "Archived Sprint",
                  archived_at: "2026-12-01T00:00:00Z",
                  orchestration: { paused: true, busy_delivery_policy: "defer", max_auto_hops: 10, current_auto_hops: 0 },
                },
                participant_count: 2,
                active_agent_count: 0,
                pending_interaction_count: 0,
                unread_count: 0,
                last_event_seq: 5,
              },
            ]
          : []),
      ];
      ok({ rooms });
      return;
    }

    if (name === "get_group_status") {
      ok({
        room: {
          id: args.room_id,
          title: "Release War Room",
          orchestration: {
            leader_participant_id: "pt_coder",
            busy_delivery_policy: "queue",
            paused: false,
            max_auto_hops: 20,
            current_auto_hops: 2,
          },
        },
        participants: [
          {
            id: "pt_alice",
            kind: "human",
            handle: "alice",
            display_name: "Alice",
            role: "owner",
            activity: "idle",
            subject: { type: "user", user: { user_id: "usr_alice", email: "alice@example.test" } },
          },
          {
            id: "pt_coder",
            kind: "agent",
            handle: "coder",
            display_name: "Codex Mac",
            role: "member",
            activity: "running",
            subject: {
              type: "aap_session",
              aap_session: { device_id: "dev_1", device_name: "MacBook", agent_id: "codex", agent_name: "Codex", cwd: "/repo" },
            },
          },
        ],
      });
      return;
    }

    if (name === "list_group_members") {
      if (failListMembers) {
        reply({
          content: [{ type: "text", text: JSON.stringify({ error: "temporary_unavailable" }) }],
          isError: true,
        });
        return;
      }
      ok({
        room_id: args.room_id,
        title: "Release War Room",
        members: [
          { id: "pt_alice", kind: "human", handle: "alice", display_name: "Alice", role: "owner", is_leader: false, activity: "idle" },
          {
            id: "pt_coder",
            kind: "agent",
            handle: "coder",
            display_name: "Codex Mac",
            role: "member",
            is_leader: true,
            activity: "running",
            device_id: "dev_1",
            device_name: "MacBook",
            agent_id: "codex",
            agent_name: "Codex",
            cwd: "/repo",
          },
        ],
      });
      return;
    }

    if (name === "read_group_messages") {
      // Matches exact `chat_models.py` Phase 1A wire contract:
      // MessagePayload (`sender_participant_id`, `sender_kind`, `parts`, `preview_text`),
      // TextPartPayload (`text: { text }`), MentionPartPayload, ResourceRefPartPayload, AttachmentPartPayload.
      ok({
        room_id: args.room_id,
        has_more: true,
        events: [
          {
            id: "ev_1",
            seq: 10,
            kind: "message",
            created_at: "2026-12-27T10:00:00Z",
            message: {
              sender_participant_id: "pt_alice",
              sender_display_name: "前端",
              sender_kind: "human",
              parts: [
                { type: "text", text: { text: "Please check build " } },
                {
                  type: "mention",
                  mention: {
                    participant_id: "pt_coder",
                    handle: "coder",
                    display_name: "Codex Mac",
                    kind: "agent",
                  },
                },
                {
                  type: "resource_ref",
                  resource_ref: {
                    ref_kind: "file",
                    key: "dev_1:/repo/src/app.ts",
                    label: "app.ts",
                    device_id: "dev_1",
                    device_name: "MacBook",
                    path: "/repo/src/app.ts",
                  },
                },
                {
                  type: "attachment",
                  attachment: {
                    name: "build.log",
                    mime_type: "text/plain",
                    size_bytes: 2048,
                    drive_uri: "drive:/Logs/build.log",
                  },
                },
              ],
              preview_text: "Please check build @coder",
            },
          },
          {
            id: "ev_1b",
            seq: 10.5,
            kind: "message",
            created_at: "2026-12-27T10:00:30Z",
            message: {
              sender_participant_id: "pt_coder",
              sender_kind: "agent",
              parts: [
                { type: "text", text: { text: "Inspecting" } },
                {
                  type: "resource_ref",
                  resource_ref: {
                    ref_kind: "session",
                    key: "dev_1:codex:s1",
                    label: "Release Triage",
                    device_id: "dev_1",
                    device_name: "MacBook",
                    session_id: "codex:s1",
                  },
                },
                {
                  type: "attachment",
                  attachment: {
                    name: "/tmp/trace.json",
                    path: "/tmp/trace.json",
                  },
                },
              ],
              preview_text: "Inspecting",
            },
          },
          {
            id: "ev_2",
            seq: 11,
            kind: "notice",
            created_at: "2026-12-27T10:01:00Z",
            notice: { notice_type: "private_chat", actor_display_name: "Alice", target_handle: "coder" },
          },
          {
            id: "ev_3",
            seq: 12,
            kind: "interaction",
            created_at: "2026-12-27T10:02:00Z",
            interaction: {
              interaction_id: "ix_9",
              role: "approval",
              status: "pending",
              title: "Run deploy script",
              can_answer_inline: true,
              options: [{ id: "allow", label: "Allow" }],
            },
          },
          {
            id: "ev_4",
            seq: 13,
            kind: "system",
            created_at: "2026-12-27T10:03:00Z",
            system: { system_type: "room_paused", text: "Paused by Alice" },
          },
        ],
        deliveries: [{ id: "dlv_1", event_id: "ev_1", target_participant_id: "pt_coder", status: "delivered" }],
      });
      return;
    }

    if (name === "save_to_drive" || name === "list_drive_files") {
      const file = { id: "drv_report_1234567890", name: "report.pdf", ref: "drive:/report.pdf" };
      ok(name === "save_to_drive" ? { file } : { folders: ["/drafts"], files: [file] });
      return;
    }
    if (name === "publish_group_artifact") {
      ok({ artifact: { ...args, artifact_id: "art_123" }, deduplicated: false });
      return;
    }
    if (name === "list_group_artifacts") {
      ok({ artifacts: [{ artifact_id: "art_123", title: "Build", kind: "drive_file", size_bytes: 42 }], next_cursor: "art_123" });
      return;
    }
    if (name === "catchup_group") {
      ok({
        room_id: room1Id, title: "Release War Room", as_handle: "coder", after_seq: 9, read_seq: 12, has_more: true,
        members: [{ handle: "coder", kind: "agent", display_name: "前端", leader: true }],
        events: [
          { seq: 10, kind: "message", handle: "alice", display_name: "Alice", text: "Please review" },
          { seq: 11, kind: "message", handle: "alice", display_name: "Alice", artifact_id: "art_123" },
          { seq: 12, kind: "notice", display_name: "Alice", target_handle: "coder" },
        ],
        artifacts: [{ kind: "github_pr", title: "Build PR", url: "https://github.com/a/b/pull/9" }],
        pending_deliveries: [{ delivery_id: "dlv_123", event_seq: 10 }],
      });
      return;
    }
    if (name === "post_group_message") {
      ok({
        event: { id: "ev_99", room_id: args.room_id ?? room1Id, seq: 14, kind: "message" },
        deliveries: [{ id: "dlv_99", target_participant_id: "pt_reviewer", status: "queued" }],
        deduplicated: false,
      });
      return;
    }

    ok({ ok: true });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  assert(addr && typeof addr === "object");
  const baseArgs = [
    "--data-dir",
    dataDir,
    "--endpoint",
    `http://127.0.0.1:${addr.port}/mcp`,
    "--token",
    "tok_group_test",
  ];

  // 1. `group ls` assigns g1, prints link & status badges; `--archived` forwards include_archived
  const lsIo = createMemoryIo();
  assert.equal(await runOrchesCli([...baseArgs, "group", "ls"], lsIo), 0, lsIo.err());
  assert.match(lsIo.out(), /\bg1\b/);
  assert.match(lsIo.out(), /Release War Room/);
  assert.match(lsIo.out(), new RegExp(`aa://groups/${room1Id}`));
  assert.match(lsIo.out(), /1 approval/);
  assert.match(lsIo.out(), /2 unread/);

  const lsArchIo = createMemoryIo();
  assert.equal(await runOrchesCli([...baseArgs, "groups", "ls", "--archived", "--json"], lsArchIo), 0, lsArchIo.err());
  const lsArchParsed = JSON.parse(lsArchIo.out()) as { ok: boolean; data: { rooms: Array<{ handle?: string }> } };
  assert.equal(lsArchParsed.ok, true);
  assert.equal(lsArchParsed.data.rooms.length, 2);
  assert.equal(lsArchParsed.data.rooms[0]?.handle, "g1");
  assert.equal(lsArchParsed.data.rooms[1]?.handle, "g2");
  assert.deepEqual(toolCalls.at(-1)?.args, { include_archived: true });

  await t.test("catchup pulls one bounded page; reply never inherits another room or Agent", async () => {
    const args = [...baseArgs, "group"];
    const pull = createMemoryIo();
    assert.equal(await runOrchesCli([...args, "catchup", "g1", "--as", "@coder", "--limit", "3"], pull), 0, pull.err());
    assert.equal(toolCalls.at(-1)?.name, "catchup_group");
    assert.deepEqual(toolCalls.at(-1)?.args, { room_id: room1Id, as_handle: "coder", limit: 3 });
    for (const part of ["@coder (前端)", "#10", "Please review", "chatted privately", "Build PR", "orches-alpha group reply dlv_123 -", "More:", `aa://groups/${room1Id}`]) {
      assert.ok(pull.out().includes(part), pull.out());
    }
    assert.doesNotMatch(pull.out(), /undefined/);
    const viaEnv = createMemoryIo("", { AA_GROUP_ID: room1Id, AA_GROUP_HANDLE: "@coder" });
    assert.equal(await runOrchesCli([...args, "catchup", "--json"], viaEnv), 0, viaEnv.err());
    assert.equal(JSON.parse(viaEnv.out()).data.read_seq, 12);
    const fp = path.join(dataDir, "reply.txt");
    writeFileSync(fp, "done\nsecond line\n");
    for (const source of [["-"], ["--stdin"], ["--text", "done\nsecond line"], ["--prompt-file", fp], ["done\nsecond line"]]) {
      const io = createMemoryIo("done\nsecond line\n", { AA_GROUP_ID: room2Id, AA_GROUP_HANDLE: "wrong" });
      assert.equal(await runOrchesCli([...args, "reply", "dlv_123", ...source, "--client-msg-id", "r1", "--json"], io), 0, io.err());
      assert.equal(toolCalls.at(-1)?.name, "post_group_message");
      assert.deepEqual(toolCalls.at(-1)?.args, { in_reply_to_delivery_ids: ["dlv_123"], client_msg_id: "r1", content: "done\nsecond line" });
      assert.equal(JSON.parse(io.out()).data.event.room_id, room1Id);
    }
    const before = toolCalls.length;
    for (const bad of [["reply","g1","oops"], ["reply","dlv_123"], ["reply","dlv_123","oops","--as","bob"], ["catchup","g1","--as","coder","-n","0"]]) {
      assert.equal(await runOrchesCli([...args, ...bad], createMemoryIo()), 2);
    }
    assert.equal(toolCalls.length, before);
  });

  await t.test("default Drive output supplies the exact file ID for group artifact push", async () => {
    const saved = createMemoryIo();
    const device = "11111111-2222-3333-4444-555555555555";
    assert.equal(await runOrchesCli([...baseArgs, "drive", "save", device, "report.pdf"], saved), 0, saved.err());
    assert.match(saved.out(), /Saved to Cloud Drive: drive:\/report.pdf/);
    const id = saved.out().match(/\(id: (drv_\w+)\)/u)?.[1];
    assert.equal(id, "drv_report_1234567890");
    const listed = createMemoryIo();
    assert.equal(await runOrchesCli([...baseArgs, "drive", "ls"], listed), 0, listed.err());
    assert.match(listed.out(), /TYPE\s+ID\s+SIZE/);
    assert.match(listed.out(), /dir\s+-\s+-\s+-\s+\/drafts\//);
    assert.match(listed.out(), /file\s+drv_report_1234567890\s/);
    const posted = createMemoryIo();
    assert.equal(await runOrchesCli([...baseArgs, "group", "artifact", "push", "g1",
      "--kind", "drive_file", "--drive-file", id], posted), 0, posted.err());
    assert.equal(toolCalls.at(-1)?.args.drive_file_id, id);
  });

  await t.test("group artifact push and list use Cloud MCP, explicit group and stable retry keys", async () => {
    const args = [...baseArgs, "group", "artifact"];
    const push = [...args, "push", "g1"];
    const io = createMemoryIo("", { AA_GROUP_HANDLE: "@coder" });
    const url = "https://github.com/org/repo/pull/17?view=1";
    assert.equal(await runOrchesCli([...push, "--kind", "github_pr", "--url", url, "--state", "merged",
      "--title", "Build", "--summary", "完成", "--client-artifact-id", "retry-1", "--no-message", "--json"], io), 0, io.err());
    assert.equal(JSON.parse(io.out()).data.client_artifact_id, "retry-1");
    assert.deepEqual(toolCalls.at(-1), { name: "publish_group_artifact", args: {
      room_id: room1Id, kind: "github_pr", repo: "org/repo", number: 17, state: "merged", title: "Build",
      summary: "完成", url, client_artifact_id: "retry-1", post_message: false, as_handle: "coder",
    } });
    const issue = createMemoryIo();
    assert.equal(await runOrchesCli([...push, "--kind", "github_issue", "--url", "https://github.com/a/b/issues/9", "--as", "coder"], issue), 0, issue.err());
    assert.equal(toolCalls.at(-1)?.args.number, 9);
    assert.equal(toolCalls.at(-1)?.args.repo, "a/b");
    assert.match(issue.out(), /client_artifact_id: art_/);
    const file = createMemoryIo("", { AA_GROUP_HANDLE: "@coder" });
    assert.equal(await runOrchesCli([...push, "--kind", "drive_file", "--drive-file", "drv_report", "--as", "human"], file), 0, file.err());
    assert.equal(toolCalls.at(-1)?.args.drive_file_id, "drv_report");
    assert.equal(toolCalls.at(-1)?.args.as_handle, undefined);
    const list = createMemoryIo();
    assert.equal(await runOrchesCli([...args, "list", "g1", "--kind", "drive_file", "-n", "5", "--cursor", "art_456"], list), 0, list.err());
    assert.deepEqual(toolCalls.at(-1), { name: "list_group_artifacts", args: {
      room_id: room1Id, kind: "drive_file", limit: 5, cursor: "art_456",
    } });
    assert.match(list.out(), /42 B/);
    assert.match(list.out(), /--cursor art_123/);
    const branch = createMemoryIo();
    assert.equal(await runOrchesCli([...push, "--kind", "git_branch", "--repo", "a/b", "--branch", "feat/chat", "--commit-sha", "123abcd"], branch), 0, branch.err());
    assert.equal(toolCalls.at(-1)?.args.commit_sha, "123abcd");
    const www = createMemoryIo();
    assert.equal(await runOrchesCli([...push, "--kind", "github_issue", "--url",
      "https://www.github.com/Org/Repo/issues/9"], www), 0, www.err());
    assert.equal(toolCalls.at(-1)?.args.number, 9);
    const enterprise = createMemoryIo();
    assert.equal(await runOrchesCli([...push, "--kind", "link", "--url",
      "https://git.example.org/org/repo/pull/42"], enterprise), 0, enterprise.err());
    assert.equal(toolCalls.at(-1)?.args.kind, "link");
    const before = toolCalls.length;
    for (const bad of [
      ["--kind", "link", "--url", "javascript:alert(1)"],
      ["--kind", "link", "--url", url, "--repo", "a/b"],
      ["--kind", "github_pr", "--url", "https://evil.example/a/b/pull/42"],
      ["--kind", "github_pr", "--url", "http://github.com/a/b/pull/42"],
      ["--kind", "github_issue", "--url", "https://github.com.evil.example/a/b/issues/42"],
      ["--kind", "github_issue", "--url", "https://github.com:8080/a/b/issues/42"],
      ["--kind", "github_issue", "--repo", "a/b", "--number", "4", "--branch", "dev"],
      ["--kind", "git_branch", "--repo", "a/b", "--branch", "main", "--number", "4"],
      ["--kind", "drive_file", "--drive-file", "drv_x", "--url", url],
      ["--kind", "drive_file", "--drive-file", "drv_x", "--commit-sha", "abc1234"],
      ["--kind", "link", "--url", url, "--state", "merged"],
      ["--kind", "github_issue", "--url", url],
      ["--kind", "github_pr", "--url", url, "--repo", "a/b"],
      ["--kind", "github_pr", "--url", url, "--number", "22"],
      ["--kind", "git_branch", "--repo", "a/b"],
      ["--kind", "drive_file"],
      ["--kind", "other"],
    ]) {
      assert.equal(await runOrchesCli([...push, ...bad], createMemoryIo()), 2);
    }
    assert.equal(toolCalls.length, before);
  });

  // 2. `group status g1` and `group members` (implicit last group!)
  const statusIo = createMemoryIo();
  assert.equal(await runOrchesCli([...baseArgs, "group", "status", "g1"], statusIo), 0, statusIo.err());
  assert.match(statusIo.out(), /leader=@coder/);
  assert.match(statusIo.out(), /busy=queue/);
  assert.match(statusIo.out(), /auto_hops=2\/20/);

  const membersIo = createMemoryIo();
  assert.equal(await runOrchesCli([...baseArgs, "group", "members"], membersIo), 0, membersIo.err());
  assert.equal(toolCalls.at(-1)?.name, "list_group_members");
  assert.equal(toolCalls.at(-1)?.args.room_id, room1Id);
  assert.match(membersIo.out(), /@coder ★/);
  assert.match(membersIo.out(), /MacBook/);
  assert.match(membersIo.out(), /\/repo/);

  // 3. `group read` validates flags BEFORE RPC and renders uncollapsed messages, notices, interactions, and system events
  const beforeCount = toolCalls.length;
  const badReadIo = createMemoryIo();
  assert.equal(await runOrchesCli([...baseArgs, "group", "read", "g1", "--before-seq", "0"], badReadIo), 2);
  assert.equal(toolCalls.length, beforeCount, "invalid --before-seq must make 0 RPC calls");

  const readIo = createMemoryIo();
  assert.equal(
    await runOrchesCli([...baseArgs, "group", "read", "g1", "--after-seq", "9", "-n", "25"], readIo),
    0,
    readIo.err(),
  );
  const lastReadCall = [...toolCalls].reverse().find((c) => c.name === "read_group_messages");
  assert.deepEqual(lastReadCall?.args, { room_id: room1Id, after_seq: 9, limit: 25 });
  // Participant IDs resolved via `list_group_members` (never "unknown:")
  assert.match(readIo.out(), /@alice \(前端\):/);
  assert.match(readIo.out(), /@coder \(Codex Mac\):/);
  assert.doesNotMatch(readIo.out(), /\bunknown:/);
  // Real `TextPartPayload`, `MentionPartPayload`, `ResourceRefPartPayload`, and `AttachmentPartPayload` rendered cleanly
  assert.match(readIo.out(), /Please check build @coder \(Codex Mac\) \[file: \/repo\/src\/app\.ts @ MacBook\] \[attachment: build\.log \(drive:\/Logs\/build\.log\)\]/);
  assert.match(readIo.out(), /Inspecting \[session: Release Triage @ MacBook\] \[attachment: \/tmp\/trace\.json\]/);
  assert.match(readIo.out(), /\[private_chat\] Alice chatted privately with @coder/);
  assert.match(readIo.out(), /\[approval:pending\] Run deploy script/);
  assert.match(readIo.out(), /\[system:room_paused\] Paused by Alice/);
  assert.match(readIo.out(), /deliveries: @coder=delivered/);

  // Member lookup failure degrades gracefully to participant_id + sender_kind (never fails & never prints "unknown:")
  failListMembers = true;
  const readFallbackIo = createMemoryIo();
  assert.equal(await runOrchesCli([...baseArgs, "group", "read", "g1"], readFallbackIo), 0, readFallbackIo.err());
  assert.match(readFallbackIo.out(), /前端:/);
  assert.match(readFallbackIo.out(), /deliveries: pt_coder=delivered/);
  assert.doesNotMatch(readFallbackIo.out(), /\bunknown:/);
  failListMembers = false;

  // 4. `group post` via stdin heredoc, `--as`, `--delivery`, `--client-msg-id`, and `AA_GROUP_ID`/`AA_GROUP_HANDLE`
  const postStdinIo = createMemoryIo("Line 1 with `code`\nLine 2 @reviewer\n");
  assert.equal(
    await runOrchesCli(
      [...baseArgs, "group", "post", "g1", "-", "--as", "@coder", "--delivery", "queue", "--client-msg-id", "grp_fixed_1","--reply-to-seq","10","--reply-to-delivery-id","dlv_1","--reply-to-delivery-id","dlv_2"],
      postStdinIo,
    ),
    0,
    postStdinIo.err(),
  );
  assert.deepEqual(toolCalls.at(-1)?.args, {
    room_id: room1Id,
    content: "Line 1 with `code`\nLine 2 @reviewer",
    as_handle: "coder",
    delivery: "queue",
    client_msg_id: "grp_fixed_1",
    reply_to_seq:10,
    in_reply_to_delivery_ids:["dlv_1","dlv_2"],
  });
  assert.match(postStdinIo.out(), /Posted to "Release War Room" \(g1 · rm_alpha/);
  assert.match(postStdinIo.out(), /as @coder/);
  assert.match(postStdinIo.out(), /client_msg_id: grp_fixed_1/);
  assert.match(postStdinIo.out(), /Deliveries: pt_reviewer \(queued\)/);

  // `--delivery auto` omits delivery override; `AA_GROUP_ID` + `AA_GROUP_HANDLE` provide env fallbacks; `--prompt-file` works
  const promptFile = path.join(dataDir, "group-msg.md");
  writeFileSync(promptFile, "From prompt file!\n", "utf8");
  const envPostIo = createMemoryIo("", { AA_GROUP_ID: room2Id, AA_GROUP_HANDLE: "reviewer" });
  assert.equal(
    await runOrchesCli(
      [...baseArgs, "group", "post", "--prompt-file", promptFile, "--delivery", "auto"],
      envPostIo,
    ),
    0,
    envPostIo.err(),
  );
  const envArgs = toolCalls.at(-1)?.args ?? {};
  assert.equal(envArgs.room_id, room2Id);
  assert.equal(envArgs.content, "From prompt file!");
  assert.equal(envArgs.as_handle, "reviewer");
  assert.equal("delivery" in envArgs, false, "--delivery auto must omit delivery override");
  assert.match(String(envArgs.client_msg_id ?? ""), /^grp_/);

  // Explicit `--as ""`, `--as human`, and `--as self` force human identity even when AA_GROUP_HANDLE is set
  for (const overrideVal of ["", "human", "self", "HUMAN"]) {
    const humanIo = createMemoryIo("", { AA_GROUP_ID: room2Id, AA_GROUP_HANDLE: "reviewer" });
    assert.equal(
      await runOrchesCli(
        [...baseArgs, "group", "post", "--as", overrideVal, "--text", `Human override ${overrideVal || "empty"}`],
        humanIo,
      ),
      0,
      humanIo.err(),
    );
    const humanArgs = toolCalls.at(-1)?.args ?? {};
    assert.equal("as_handle" in humanArgs, false, `--as "${overrideVal}" must omit as_handle and ignore AA_GROUP_HANDLE`);
  }

  // Bare group handle without text is rejected with exit 2 (never posted as message body!)
  const preBareCount = toolCalls.length;
  const bareIo = createMemoryIo();
  assert.equal(await runOrchesCli([...baseArgs, "group", "post", "g1"], bareIo), 2);
  assert.match(bareIo.err(), /Missing message text/);
  assert.equal(toolCalls.length, preBareCount);

  // Invalid --delivery rejected BEFORE RPC
  const badDelivIo = createMemoryIo();
  assert.equal(await runOrchesCli([...baseArgs, "group", "post", "g1", "hi", "--delivery", "bogus"], badDelivIo), 2);
  assert.equal(toolCalls.length, preBareCount);

  // Help & shell completions include `group`
  const helpIo = createMemoryIo();
  assert.equal(await runOrchesCli(["group", "--help"], helpIo), 0);
  assert.match(helpIo.out(), /orches-alpha group <subcommand>/);
  for (const sh of ["zsh", "bash", "fish"]) {
    const compIo = createMemoryIo();
    assert.equal(await runOrchesCli(["completion", sh], compIo), 0);
    assert.match(compIo.out(), /group/);
    assert.match(compIo.out(), /members/);
  }
});

test("orches group requires Cloud MCP (rejects --local and prompts orches login even when Local MCP is running)", async (t) => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "aa-orches-group-cloud-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));

  // Even if Local MCP discovery file exists, `orches group` MUST NOT fall back to Local MCP.
  writeFileSync(
    path.join(dataDir, LOCAL_MCP_DISCOVERY_FILE),
    JSON.stringify({
      v: 1,
      pid: process.pid,
      url: "http://127.0.0.1:18940/mcp",
      token: "local_tok",
      device_id: "dev_local",
      device_name: "LocalMac",
      updated_at: new Date().toISOString(),
    }),
  );

  // 1. Unauthenticated -> EXIT_ORCHES_AUTH (3) with `orches login` hint
  const unauthIo = createMemoryIo();
  assert.equal(await runOrchesCli(["--data-dir", dataDir, "group", "ls"], unauthIo), EXIT_ORCHES_AUTH);
  assert.match(unauthIo.err(), /orches-alpha login/);

  // 2. Explicit `--local` -> usage error (exit 2)
  const localFlagIo = createMemoryIo();
  assert.equal(await runOrchesCli(["--data-dir", dataDir, "--local", "group", "ls"], localFlagIo), 2);
  assert.match(localFlagIo.err(), /Cloud MCP/);

  // 3. Device-tier account -> EXIT_ORCHES_AUTH (3) with `orches login` hint
  const db = seedProfile(dataDir, { accessLevel: "device" });
  db.close();
  const devTierIo = createMemoryIo();
  assert.equal(await runOrchesCli(["--data-dir", dataDir, "group", "ls", "--json"], devTierIo), EXIT_ORCHES_AUTH);
  const parsed = JSON.parse(devTierIo.out()) as { ok: false; error: { code: string; hint?: string } };
  assert.equal(parsed.error.code, "full_access_required");
  assert.match(parsed.error.hint ?? "", /orches-alpha login/);
});

// ---------------------------------------------------------------------------
// 2. `ChatActivityReporter` unit tests
// ---------------------------------------------------------------------------

test("ChatActivityReporter: tracked sync, zero-RPC untracked, chat_msg_ instant enroll, content-free privacy, E2EE redline, and 1-shot PermissionDeniedError refresh", async () => {
  const rpcCalls: Array<{ service: string; method: string; payload: Record<string, unknown>; token: string }> = [];
  let mode: "normal" | "encrypted" = "normal";
  let currentToken = "tok_old";
  let behavior: "ok" | "perm_denied_once" | "perm_denied_always" | "perm_server" | "method_not_found" = "ok";
  let trackedOnServer = ["codex:room_s1"];
  let refreshCount = 0;

  const makeMesh = (tok: string): Pick<Mesh, "unary"> => ({
    unary: async <Req, Res>(service: string, method: string, payload: Req): Promise<Res> => {
      rpcCalls.push({ service, method, payload: { ...(payload as Record<string, unknown>) }, token: tok });
      if (behavior === "method_not_found") {
        throw new MethodNotFoundError("not implemented");
      }
      if (behavior === "perm_server") {
        throw new PermissionDeniedError("app denied", { details: { source: "server" } });
      }
      if (behavior === "perm_denied_always") {
        throw new PermissionDeniedError("missing scope", { details: { source: "router" } });
      }
      if (behavior === "perm_denied_once" && tok === "tok_old") {
        throw new PermissionDeniedError("missing aa.chat.v1.Chat scope", { details: { source: "router" } });
      }
      if (method === "list_tracked_sessions") {
        return { device_id: "dev_1", tracked_session_ids: trackedOnServer } as Res;
      }
      return { ok: true } as Res;
    },
  });

  let activeMesh = makeMesh(currentToken);
  const getCtx = (): ChatActivityContext => ({
    deviceId: "dev_1",
    mode,
    mesh: activeMesh,
    routerToken: currentToken,
  });

  const reporter = new ChatActivityReporter({
    getContext: getCtx,
    refreshIntervalMs: 0,
    onPermissionDeniedRefresh: async () => {
      refreshCount += 1;
      currentToken = `tok_fresh_${refreshCount}`;
      activeMesh = makeMesh(currentToken);
      return true;
    },
  });

  // 1. Initial sync in normal mode
  reporter.onConnected();
  await reporter.drain();
  assert.equal(reporter.isTracked("codex:room_s1"), true);
  assert.equal(reporter.isTracked("codex:untracked"), false);

  // 2. Untracked session send -> 0 RPCs
  const callsBeforeUntracked = rpcCalls.length;
  reporter.handleSessionSendAccepted({
    sessionId: "codex:untracked",
    clientMsgId: "msg_local_1",
    occurredAt: "2026-12-27T10:00:00Z",
    actorUserId: "usr_alice",
    actorRole: "owner",
  });
  await reporter.drain();
  assert.equal(rpcCalls.length, callsBeforeUntracked);

  // 3. Tracked session 1v1 private send -> content-free report_private_chat_activity
  reporter.handleSessionSendAccepted({
    sessionId: "codex:room_s1",
    clientMsgId: "msg_private_1",
    occurredAt: "2026-12-27T10:01:00Z",
    actorUserId: "usr_bob",
    actorRole: "collaborator",
  });
  await reporter.drain();
  const reportCall = rpcCalls.at(-1)!;
  assert.equal(reportCall.service, CHAT_SERVICE_NAME);
  assert.equal(reportCall.method, "report_private_chat_activity");
  assert.deepEqual(Object.keys(reportCall.payload).sort(), [
    "actor_role",
    "actor_user_id",
    "client_msg_id",
    "occurred_at",
    "session_id",
  ]);
  assert.equal(reportCall.payload.session_id, "codex:room_s1");
  assert.equal(reportCall.payload.client_msg_id, "msg_private_1");
  assert.equal("text" in reportCall.payload, false);
  assert.equal("parts" in reportCall.payload, false);
  assert.equal("content" in reportCall.payload, false);

  // 4. Inbound `chat_msg_*` immediately enrolls new session WITHOUT reporting private chat;
  //    subsequent 1v1 message on that session IS immediately reported; `chat_nudge_*` is ignored.
  const callsBeforeGroupMsg = rpcCalls.length;
  reporter.handleSessionSendAccepted({
    sessionId: "codex:newly_added",
    clientMsgId: "chat_msg_ev_42",
    occurredAt: "2026-12-27T10:02:00Z",
    actorRole: "owner",
  });
  reporter.handleSessionSendAccepted({
    sessionId: "codex:newly_added",
    clientMsgId: "chat_nudge_wk_1",
    occurredAt: "2026-12-27T10:02:05Z",
    actorRole: "owner",
  });
  await reporter.drain();
  assert.equal(rpcCalls.length, callsBeforeGroupMsg, "chat_msg_ and chat_nudge_ must never report private chat");
  assert.equal(reporter.isTracked("codex:newly_added"), true, "chat_msg_ must enroll session immediately");

  reporter.handleSessionSendAccepted({
    sessionId: "codex:newly_added",
    clientMsgId: "msg_private_2",
    occurredAt: "2026-12-27T10:02:10Z",
    actorRole: "owner",
  });
  await reporter.drain();
  assert.equal(rpcCalls.at(-1)?.method, "report_private_chat_activity");
  assert.equal(rpcCalls.at(-1)?.payload.session_id, "codex:newly_added");

  // 5. E2EE mode redline: 0 RPCs on refresh & send, tracked sessions cleared!
  mode = "encrypted";
  const callsBeforeE2ee = rpcCalls.length;
  await reporter.refreshTrackedSessions();
  assert.equal(reporter.trackedSessionIds.size, 0);
  reporter.trackSession("codex:room_s1");
  assert.equal(reporter.isTracked("codex:room_s1"), false);
  reporter.handleSessionSendAccepted({
    sessionId: "codex:room_s1",
    clientMsgId: "msg_secret_e2ee",
    occurredAt: "2026-12-27T10:03:00Z",
    actorRole: "owner",
  });
  await reporter.drain();
  assert.equal(rpcCalls.length, callsBeforeE2ee, "encrypted mode must emit strictly 0 chat RPCs");

  // 6. Rolling upgrade 1-shot PermissionDeniedError refresh -> retries once & succeeds!
  mode = "normal";
  currentToken = "tok_old";
  activeMesh = makeMesh(currentToken);
  behavior = "perm_denied_once";
  trackedOnServer = ["codex:upgraded_s1"];
  refreshCount = 0;
  reporter.onConnected();
  await reporter.drain();
  assert.equal(refreshCount, 1);
  assert.equal(reporter.isTracked("codex:upgraded_s1"), true);

  // 7. Old server that STILL denies after 1 refresh -> stops cleanly with ZERO storm!
  currentToken = "tok_old_2";
  activeMesh = makeMesh(currentToken);
  behavior = "perm_denied_always";
  refreshCount = 0;
  reporter.onConnected();
  await reporter.drain();
  assert.equal(refreshCount, 1, "must refresh at most once when fresh token still lacks scope");
  const callsAfterStormGuard = rpcCalls.length;
  await reporter.refreshTrackedSessions();
  assert.equal(rpcCalls.length, callsAfterStormGuard, "subsequent refresh must short-circuit after permission denied");

  // 8. Server-sourced PermissionDeniedError does NOT trigger router token refresh
  currentToken = "tok_srv_err";
  activeMesh = makeMesh(currentToken);
  behavior = "perm_server";
  refreshCount = 0;
  reporter.onConnected();
  await reporter.drain();
  assert.equal(refreshCount, 0);

  // 9. Legacy server MethodNotFoundError degrades silently
  behavior = "method_not_found";
  reporter.onConnected();
  await reporter.drain();
  assert.equal(reporter.trackedSessionIds.size, 0);
  const callsAfterMissing = rpcCalls.length;
  await reporter.refreshTrackedSessions();
  assert.equal(rpcCalls.length, callsAfterMissing);
});

// ---------------------------------------------------------------------------
// 3. `DeviceGate` `aa-via="chat"` precision allowlist + Hub idle-sleep wake
// ---------------------------------------------------------------------------

test("DeviceGate allows strictly 5 aap.v1.Sessions methods for aa-via=chat in normal mode (even when allowCloudMcp=false) and rejects 100% in encrypted mode", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aa-gate-chat-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const stateDb = seedProfile(dir, { mode: "normal", allowMcp: false, allowCloudMcp: false });
  t.after(() => stateDb.close());
  const gate = new DeviceGate({ stateDb });
  t.after(() => gate.dispose());
  const interceptor = gate.createRemoteInterceptor();

  // Normal mode + allowCloudMcp=false: 5 transition Sessions methods ALLOWED with aa-via="chat"
  for (const method of ["get_session", "get_snapshot", "send", "interrupt", "interact"]) {
    const res = await interceptor(
      makeMockCtx({
        service: AAP_MESHCALL_SESSIONS_SERVICE,
        method,
        metadata: { "aa-via": "chat", "aa-caller": "mcp", "aa-on-behalf-of": "user:usr_alice" },
      }),
      {},
      async () => ({ ok: method }),
    );
    assert.deepEqual(res, { ok: method });

    // Even without legacy `aa-caller: "mcp"`, `aa-via: "chat"` still works and resolves non-control_plane caller
    const ctxOnlyVia = makeMockCtx({
      service: AAP_MESHCALL_SESSIONS_SERVICE,
      method,
      metadata: { "aa-via": "chat" },
    });
    await interceptor(ctxOnlyVia, {}, async () => ({ ok: true }));
    assert.equal(gate.getCaller(ctxOnlyVia)?.kind, "mcp");
  }

  // Normal mode + allowCloudMcp=false: non-allowlisted Sessions methods & ALL other services REJECTED!
  const forbiddenCases: Array<[string, string]> = [
    [AAP_MESHCALL_SESSIONS_SERVICE, "create"],
    [AAP_MESHCALL_SESSIONS_SERVICE, "get_timeline"],
    [AAP_MESHCALL_SESSIONS_SERVICE, "fork"],
    ["aa.v3.Terminals", "exec_command"],
    ["aa.v3.Terminals", "create"],
    ["aa.v3.Device", "fs_read"],
    ["aa.v3.Device", "fs_write"],
    ["aa.v3.Device", "info"],
    [AAP_MESHCALL_AGENTS_SERVICE, "get_agents"],
    ["aa.v3.Agents", "list"],
    ["aa.v3.Logs", "tail"],
    ["aa.v3.Previews", "open"],
    ["aa.v3.DeviceAdmin", "ping"],
  ];
  for (const [service, method] of forbiddenCases) {
    await assert.rejects(
      interceptor(
        makeMockCtx({
          service,
          method,
          metadata: { "aa-via": "chat", "aa-caller": "mcp" },
        }),
        {},
        async () => ({ ok: true }),
      ),
      (err: unknown) => err instanceof MeshCallError && err.code === "permission_denied",
      `expected ${service}/${method} to be rejected for aa-via=chat`,
    );
  }

  // Even when `allowCloudMcp=true`, aa-via="chat" MUST NOT escalate to Terminals or Device writes
  const existing = stateDb.getProfile("prof-chat-1")!.binding!;
  stateDb.upsertProfileBinding("prof-chat-1", "https://alpha.agents-anywhere.test", "usr_alice", {
    ...existing,
    allowMcp: true,
    allowCloudMcp: true,
  });
  await assert.rejects(
    interceptor(
      makeMockCtx({
        service: "aa.v3.Terminals",
        method: "exec_command",
        metadata: { "aa-via": "chat", "aa-caller": "mcp" },
      }),
      {},
      async () => ({ ok: true }),
    ),
    (err: unknown) => err instanceof MeshCallError && err.code === "permission_denied",
  );

  // Forged `aa-via: "chat"` from an `mcp:*` principal while allowCloudMcp=false is rejected with mcp_disabled
  stateDb.upsertProfileBinding("prof-chat-1", "https://alpha.agents-anywhere.test", "usr_alice", {
    ...existing,
    allowMcp: false,
    allowCloudMcp: false,
  });
  await assert.rejects(
    interceptor(
      makeMockCtx({
        service: AAP_MESHCALL_SESSIONS_SERVICE,
        method: "send",
        tokenPrincipal: "mcp:grant_xyz",
        metadata: { "aa-via": "chat" },
      }),
      {},
      async () => ({ ok: true }),
    ),
    (err: unknown) =>
      err instanceof PermissionDeniedError &&
      (err.details as Record<string, unknown> | undefined)?.reason === "mcp_disabled",
  );

  // Any non-null scoped `tokenPrincipal` (even non-`mcp:`) MUST NOT hit `isChatDirectCall`
  for (const [principal, meta, expectedReason] of [
    ["scoped:partner_1", { "aa-via": "chat" }, "mcp_forbidden"],
    ["control:server-v3", { "aa-via": "chat" }, "mcp_forbidden"],
    ["scoped:partner_1", { "aa-via": "chat", "aa-caller": "mcp" }, "mcp_disabled"],
  ] as const) {
    await assert.rejects(
      interceptor(
        makeMockCtx({
          service: AAP_MESHCALL_SESSIONS_SERVICE,
          method: "send",
          tokenPrincipal: principal,
          metadata: { ...meta },
        }),
        {},
        async () => ({ ok: true }),
      ),
      (err: unknown) =>
        err instanceof MeshCallError &&
        err.code === "permission_denied" &&
        (err.details as Record<string, unknown> | undefined)?.reason === expectedReason,
      `non-null principal ${principal} with aa-via=chat must be rejected with ${expectedReason}`,
    );
  }

  // Encrypted mode: 100% rejected for all 5 methods with e2e_peer_required!
  stateDb.upsertProfileBinding("prof-chat-1", "https://alpha.agents-anywhere.test", "usr_alice", {
    ...existing,
    mode: "encrypted",
  });
  for (const method of ["get_session", "get_snapshot", "send", "interrupt", "interact"]) {
    await assert.rejects(
      interceptor(
        makeMockCtx({
          service: AAP_MESHCALL_SESSIONS_SERVICE,
          method,
          metadata: { "aa-via": "chat", "aa-caller": "mcp" },
        }),
        {},
        async () => ({ ok: true }),
      ),
      (err: unknown) =>
        err instanceof PermissionDeniedError &&
        (err.details as Record<string, unknown> | undefined)?.reason === "e2e_peer_required",
      `encrypted mode must reject aa-via=chat on ${method}`,
    );
  }
});

test("MultiAgentAapHub wakes idle-sleeping agent on aa-via=chat send and interact, and emits content-free onSessionSendAccepted", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aa-hub-chat-wake-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const stateDb = seedProfile(dir, { mode: "normal", allowMcp: false, allowCloudMcp: false });
  t.after(() => stateDb.close());
  const cacheDb = new CacheDb(dir);
  t.after(() => cacheDb.close());

  stateDb.updateSettings({ idleSleepSeconds: 60 });
  stateDb.upsertAgentConfig("codex", { enabled: true });

  const gate = new DeviceGate({ stateDb });
  t.after(() => gate.dispose());
  const interceptor = gate.createRemoteInterceptor();

  let fakeNow = 1_000_000;
  let sendCalls = 0;
  let interactCalls = 0;
  let closedCount = 0;
  const acceptedEvents: SessionSendAcceptedEvent[] = [];

  const sessionCaps = {
    send: { supported: true, available: true },
    steer: { supported: false, available: false },
    queue: { supported: true, available: true },
    interrupt: { supported: true, available: true },
    rename: { supported: true, available: true },
    delete: { supported: false, available: false },
    fork: { supported: false, available: false },
    rewind: { supported: false, available: false },
    commands: { supported: false, available: false },
    selections: { supported: false, available: false },
    set_selections: { supported: false, available: false },
    run_command: { supported: false, available: false },
    input_image: { supported: false, available: false },
    input_file: { supported: false, available: false },
    input_audio: { supported: false, available: false },
  };
  const sessionObj = {
    id: "child-1",
    agent: { id: "codex", title: "Codex" },
    title: "Group Session",
    cwd: dir,
    status: "idle" as const,
    turn_count: 1,
    created_at: new Date(fakeNow).toISOString(),
    updated_at: new Date(fakeNow).toISOString(),
    selections: [],
    commands: [],
    actions: [],
    capabilities: sessionCaps,
  };

  const makeHandler = (): AapHandler => ({
    getAgents: async () => ({
      agents: [
        {
          id: "codex",
          title: "Codex",
          protocol_version: "0.1",
          status: "ready",
          auth: { status: "authenticated", methods: [] },
          capabilities: {
            create_session: { supported: true, available: true },
            get_sessions: { supported: true, available: true },
            watch_sessions: { supported: true, available: true },
            inspect_context: { supported: true, available: true },
          },
        },
      ],
    }),
    watchAgents: async function* () {},
    authenticate: async () => ({ status: "authenticated" }),
    inspectContext: async () => ({
      agent: { id: "codex", title: "Codex" },
      selections: [],
      commands: [],
      capabilities: sessionCaps,
    }),
    getSessions: async () => ({ sessions: [sessionObj] }),
    watchSessions: async function* () {},
    getSession: async () => ({ session: sessionObj }),
    createSession: async () => ({ session: sessionObj }),
    renameSession: async () => ({ session: sessionObj }),
    deleteSession: async () => ({ ok: true as const }),
    forkSession: async () => ({ session: sessionObj }),
    rewindSession: async () => ({ epoch: "ep1" }),
    runSessionAction: async () => ({}),
    getSnapshot: async () => ({
      epoch: "ep1",
      session: sessionObj,
      load: { state: "ready" as const },
      turns: [],
      has_more: false,
      queued: [],
      interactions: [],
      slots: [],
    }),
    getTimeline: async () => ({ epoch: "ep1", turns: [], has_more: false }),
    watchSession: async function* () {},
    send: async () => {
      sendCalls += 1;
      return { outcome: "started" as const, turn_id: "t1", item_id: "i1" };
    },
    cancelQueued: async () => ({ ok: true as const }),
    promoteQueued: async () => ({ outcome: "started" as const, turn_id: "t2", item_id: "i2" }),
    interrupt: async () => ({ ok: true as const }),
    setSelections: async () => ({ selections: [] }),
    runCommand: async () => ({}),
    interact: async () => {
      interactCalls += 1;
      return { resolved: true };
    },
    getCommands: async () => ({ commands: [] }),
    getSlots: async () => ({ slots: [] }),
    watchSlots: async function* () {},
    getSlot: async () => ({
      kind: "timeline" as const,
      slot: {
        id: "s",
        kind: "timeline" as const,
        role: "subagent",
        title: "",
        status: "completed" as const,
        updated_at: "",
      },
      epoch: "ep1",
      turns: [],
      has_more: false,
    }),
    watchSlot: async function* () {},
  });

  const hub = new MultiAgentAapHub({
    stateDb,
    cacheDb,
    dataDir: dir,
    now: () => fakeNow,
    tickIntervalMs: 0,
    probeBinary: async (programs) => ({
      path: programs.includes("codex") ? "/usr/bin/codex" : undefined,
    }),
    handlerFactory: async () => ({
      handler: makeHandler(),
      close: async () => {
        closedCount += 1;
      },
      onExit: () => () => undefined,
    }),
    onSessionSendAccepted: (ev) => acceptedEvents.push(ev),
  });
  t.after(() => hub.dispose());
  await hub.ready;
  await hub.ensureStarted("codex");

  const waitClosed = async (expected: number) => {
    const deadline = Date.now() + 3000;
    while (closedCount < expected && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(closedCount >= expected, `expected closedCount >= ${expected}, got ${closedCount}`);
    // Allow AgentProcess.stop() trailing disposeOwnSupervisor() microtask to settle.
    await new Promise((r) => setTimeout(r, 25));
  };

  // Put agent to idle sleep and wait for process shutdown to settle
  fakeNow += 120_000;
  assert.equal(hub.idleTick(), true);
  await waitClosed(1);
  assert.equal(hub.runtimeInfo("codex").sleeping, true);

  // 1. `aa-via: "chat"` send wakes the sleeping agent and fires onSessionSendAccepted!
  await interceptor(
    makeMockCtx({
      service: AAP_MESHCALL_SESSIONS_SERVICE,
      method: "send",
      metadata: { "aa-via": "chat", "aa-caller": "mcp" },
    }),
    {},
    () =>
      hub.send(
        {
          session_id: "codex:child-1",
          client_msg_id: "chat_msg_ev_1",
          parts: [{ type: "text", text: "Group prompt" }],
        },
        {},
      ),
  );
  assert.equal(hub.runtimeInfo("codex").sleeping, false);
  assert.equal(sendCalls, 1);
  assert.equal(acceptedEvents.length, 1);
  assert.equal(acceptedEvents[0]?.sessionId, "codex:child-1");
  assert.equal(acceptedEvents[0]?.clientMsgId, "chat_msg_ev_1");

  // 2. Put agent back to sleep, wait for shutdown, then wake via `aa-via: "chat"` interact!
  fakeNow += 120_000;
  assert.equal(hub.idleTick(), true);
  await waitClosed(2);
  assert.equal(hub.runtimeInfo("codex").sleeping, true);

  const observed: Array<[string,Promise<boolean>]> = [];
  const stop = acceptedEvents[0]?.chatTurn?.onInteract?.((id,confirmed) => observed.push([id,confirmed]));
  const interactRes = await interceptor(
    makeMockCtx({
      service: AAP_MESHCALL_SESSIONS_SERVICE,
      method: "interact",
      metadata: { "aa-via": "chat", "aa-caller": "mcp" },
    }),
    {},
    () =>
      hub.interact(
        {
          session_id: "codex:child-1",
          interaction_id: "ix_1",
          action_id: "allow",
        },
        {},
      ),
  );
  stop?.();
  assert.deepEqual(interactRes, { resolved: true });
  assert.equal(observed.length,1);
  assert.equal(observed[0]?.[0],"ix_1");
  assert.equal(await observed[0]?.[1],true);
  assert.equal(hub.runtimeInfo("codex").sleeping, false);
  assert.equal(interactCalls, 1);
});

// ---------------------------------------------------------------------------
// 4. P0-1 regression: `refreshForPermissionDenied` schedules retry on transient
//    token-fetch failure and recovers online automatically
// ---------------------------------------------------------------------------

test("RemoteConnectionService.refreshForPermissionDenied schedules backoff retry after transient 502 and recovers online", { timeout: 25_000 }, async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aa-chat-refresh-retry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const cloudRouter = await LocalRouter.start({ port: 0 });
  t.after(() => cloudRouter.stop().catch(() => undefined));

  let fetchAttempts = 0;
  let trackedRpcCalls = 0;
  let trackedSucceeded = 0;

  @service(CHAT_SERVICE_NAME, { description: "Mock aa.chat.v1.Chat for permission-denied refresh recovery test." })
  class MockChatService {
    @query({
      description: "Return tracked sessions (simulates router PermissionDenied on first old token).",
      input: {},
      output: z.object({
        device_id: z.string(),
        tracked_session_ids: z.array(z.string()),
      }),
    })
    async list_tracked_sessions() {
      trackedRpcCalls += 1;
      if (fetchAttempts <= 1) {
        // Real meshcall-router scope denials have no `details.source` ("server").
        throw new PermissionDeniedError("missing aa.chat.v1.Chat scope");
      }
      trackedSucceeded += 1;
      return { device_id: "dev_retry_1", tracked_session_ids: ["codex:recovered_s1"] };
    }
  }

  const chatServerMesh = new Mesh(cloudRouter);
  chatServerMesh.mount(new MockChatService());
  const chatServing = await chatServerMesh.startServing({ accessLog: false });
  t.after(async () => {
    await chatServing.close({ drain: false }).catch(() => undefined);
    await chatServerMesh.close().catch(() => undefined);
  });

  class Transient502CloudClient extends CloudClient {
    override async fetchRouterTokens(): Promise<DeviceRouterTokens> {
      fetchAttempts += 1;
      if (fetchAttempts === 2) {
        // Transient 502 during `refreshForPermissionDenied`: must NOT leave Connector permanently stuck offline!
        throw new CloudHttpError(502, "Bad Gateway");
      }
      return {
        device_id: "dev_retry_1",
        principal: "device:dev_retry_1",
        tokens: [
          {
            router_id: "r1",
            router_url: cloudRouter.url,
            token: `mt_chat_tok_${fetchAttempts}`,
            token_id: `tok_${fetchAttempts}`,
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
          },
        ],
      };
    }
  }

  const host = new ConnectorHost({
    dataDir: dir,
    skipLock: true,
    enablePresence: false,
    remoteLinkMonitorIntervalMs: 50,
    cloudClient: new Transient502CloudClient(),
    buildRemoteMesh: () => new Mesh(cloudRouter),
  });
  await host.start();
  t.after(() => host.stop());

  const serverUrl = "https://control.example.test";
  const userId = "usr_retry";
  const profileId = computeProfileId(serverUrl, userId);
  host.stateDb.upsertProfileAuth(profileId, serverUrl, userId, {
    accessToken: "at_1",
    refreshToken: "rt_1",
    accessLevel: "full",
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    user: { id: userId, email: "retry@example.test" },
  });
  host.stateDb.upsertProfileBinding(profileId, serverUrl, userId, {
    deviceId: "dev_retry_1",
    deviceName: "Mac-Retry",
    deviceSecret: "sec_1",
    mode: "normal",
    enrollOnline: true,
    allowMcp: false,
    e2ePrivateKey: "priv",
    e2ePublicKey: "pub",
  });
  host.stateDb.setActiveProfileId(profileId);

  await host.goOnline({});

  // Wait for `ChatActivityReporterPlugin` -> `refreshForPermissionDenied` -> transient 502 error state!
  await waitFor(
    () => fetchAttempts >= 2 && host.getStatus().connection === "error" && !host.remoteConnected,
    5_000,
    "refreshForPermissionDenied transient 502 transitions connection to error",
  );

  // `connectInternal(false)` must have scheduled backoff retry (~2s) that brings Connector back online!
  await waitFor(
    () =>
      fetchAttempts >= 3 &&
      host.remoteConnected === true &&
      host.getStatus().connection === "online" &&
      trackedSucceeded >= 1,
    10_000,
    "scheduled backoff retry brings Connector back online and syncs tracked sessions",
  );
  assert.ok(trackedRpcCalls >= 2, "expected initial denied call plus post-recovery tracked sync");
});
