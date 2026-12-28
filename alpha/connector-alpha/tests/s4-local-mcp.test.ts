import assert from "node:assert/strict";
import { existsSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { makeTempDir } from "./_helpers/test-helpers.js";

import { AcpAgentAdapter, AcpJsonRpcConnection } from "@anywhere-labs/aap-adapter-acp";
import { Mesh, Router } from "meshcall";

import { ConnectorHost } from "../src/host/connector-host.js";
import type { ProbeBinary } from "../src/runtime/agents/agent-catalog.js";
import type { AgentHandlerFactory } from "../src/runtime/agents/agent-process.js";
import {
  compactSessionHeader,
  evaluateWaitSnapshot,
  inspectSessionWriteAccess,
  localMcpDiscoveryPath,
  readLocalMcpDiscovery,
  runStdioMcpBridge,
} from "../src/runtime/mcp/local-mcp-server.js";
import { formatSessionTranscript } from "../src/cli/orches-format.js";
import type { LocalAdminLocalMcpConfig, LocalAdminStatus } from "../src/services/local-admin-service.js";

const mockAgentFactory: AgentHandlerFactory = async ({ spec, title, defaultCwd }) => {
  const clientToAgent = new PassThrough();
  const agentToClient = new PassThrough();
  const adapterConn = new AcpJsonRpcConnection(agentToClient, clientToAgent);
  const agentConn = new AcpJsonRpcConnection(clientToAgent, agentToClient);
  let n = 0;
  agentConn.onRequest(async (method, raw) => {
    const params = (raw ?? {}) as Record<string, unknown>;
    switch (method) {
      case "initialize":
        return {
          protocolVersion: 2,
          info: { name: "mock", title: "Mock", version: "1.0.0" },
          capabilities: { session: { prompt: {}, delete: {}, title: {} } },
          authMethods: [],
        };
      case "session/list":
        return { sessions: [] };
      case "session/new":
        return { sessionId: `mock_${++n}`, configOptions: [] };
      case "session/prompt": {
        const sid = String(params.sessionId);
        setImmediate(() => {
          agentConn.notify("session/update", {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: `a_${n}`,
              content: { type: "text", text: "LOCAL-MCP-OK" },
            },
          });
          agentConn.notify("session/update", {
            sessionId: sid,
            update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" },
          });
        });
        return { messageId: `u_${n}` };
      }
      case "session/cancel":
        return {};
      default:
        return {};
    }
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
    onExit: (cb) => adapterConn.onClose(() => cb("mock agent exited")),
  };
};

async function postJsonRpc(
  url: string,
  token: string | null,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; headers: Headers; json: Record<string, unknown> | null }> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
    ...extraHeaders,
  };
  if (token !== null) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    json: text ? (JSON.parse(text) as Record<string, unknown>) : null,
  };
}

function sendRawHostRequest(url: string, hostHeader: string): Promise<number> {
  const parsed = new URL(url);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname,
        method: "POST",
        headers: {
          Host: hostHeader,
          "Content-Type": "application/json",
        },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      },
    );
    req.on("error", reject);
    req.end("{}");
  });
}

async function setupOfflineLocalMcpHost(t: test.TestContext, prefix: string) {
  const dataDir = makeTempDir(t, `${prefix}-data-`);
  const workDir = makeTempDir(t, `${prefix}-work-`);
  const probeBinary: ProbeBinary = async (programs) => {
    const hit = programs.includes("claude");
    return { path: hit ? "/usr/local/bin/claude" : undefined, version: hit ? "1.0.0" : null };
  };

  const host = new ConnectorHost({
    dataDir,
    mode: "rpc",
    deviceName: "Offline Mac",
    skipLock: true,
    mcpPort: 0,
    enablePresence: false,
    agentHandlerFactory: mockAgentFactory,
    hubOptions: { probeBinary, refreshIntervalMs: 0 },
  });
  const ready = await host.start();
  t.after(() => host.stop());

  const mesh = await Mesh.connect(new Router(ready.router_url), { token: ready.admin_token });
  t.after(() => mesh.close());
  const la = <Res>(method: string, req: object = {}) =>
    mesh.unary<object, Res>("aa.v3.LocalAdmin", method, req);
  const cfg = await la<LocalAdminLocalMcpConfig>("get_local_mcp");

  return { dataDir, workDir, host, la, cfg };
}

test("Offline ConnectorHost enables local MCP by default and enforces auth, Host/CORS security, and token rotation", async (t) => {
  const { dataDir, la, cfg } = await setupOfflineLocalMcpHost(t, "aa-local-mcp-sec");

  // 1. Offline default: allow_mcp is true, local MCP HTTP endpoint & 0600 local-mcp.json are live.
  const initialStatus = await la<LocalAdminStatus>("status");
  assert.equal(initialStatus.logged_in, false);
  assert.equal(initialStatus.mode, null);
  assert.equal(initialStatus.allow_mcp, true);
  assert.ok(initialStatus.mcp_url?.startsWith("http://127.0.0.1:"), `expected loopback mcp_url, got ${initialStatus.mcp_url}`);

  assert.equal(cfg.allow_mcp, true);
  assert.equal(cfg.url, initialStatus.mcp_url);
  assert.ok(cfg.token?.startsWith("aamcp_local_"));
  assert.ok(cfg.stdio_args.includes("serve"));

  const discPath = localMcpDiscoveryPath(dataDir);
  assert.equal(existsSync(discPath), true);
  if (process.platform !== "win32") {
    assert.equal(statSync(discPath).mode & 0o777, 0o600);
  }
  const disc = readLocalMcpDiscovery(dataDir);
  assert.equal(disc?.url, cfg.url);
  assert.equal(disc?.token, cfg.token);

  // 2. Security: auth required, DNS rebinding Host rejected, CORS allowlist enforced.
  const unauth = await postJsonRpc(cfg.url!, null, { jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(unauth.status, 401);
  const badToken = await postJsonRpc(cfg.url!, "wrong-token", { jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.equal(badToken.status, 401);
  assert.equal(await sendRawHostRequest(cfg.url!, "evil.example.com"), 403);

  const corsAllowed = await fetch(cfg.url!, {
    method: "OPTIONS",
    headers: { Origin: "app://aa" },
  });
  assert.equal(corsAllowed.status, 204);
  assert.equal(corsAllowed.headers.get("access-control-allow-origin"), "app://aa");

  const corsDenied = await fetch(cfg.url!, {
    method: "OPTIONS",
    headers: { Origin: "https://evil.example.com" },
  });
  assert.equal(corsDenied.headers.get("access-control-allow-origin"), null);

  // 3. Token rotation invalidates old token and refreshes discovery file.
  const rotated = await la<LocalAdminLocalMcpConfig>("rotate_local_mcp_token");
  assert.ok(rotated.token && rotated.token !== cfg.token);
  const oldAfterRotate = await postJsonRpc(rotated.url!, cfg.token!, { jsonrpc: "2.0", id: 8, method: "tools/list" });
  assert.equal(oldAfterRotate.status, 401);
  const newAfterRotate = await postJsonRpc(rotated.url!, rotated.token!, { jsonrpc: "2.0", id: 9, method: "tools/list" });
  assert.equal(newAfterRotate.status, 200);
});

test("Local MCP Streamable HTTP serves initialize, device/agent/project/session tools, pagination, and wait_session", async (t) => {
  const { workDir, host, cfg } = await setupOfflineLocalMcpHost(t, "aa-local-mcp-sess");

  // Streamable HTTP MCP full lifecycle + device/agent/session tools.
  const initRes = await postJsonRpc(cfg.url!, cfg.token!, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
  });
  assert.equal(initRes.status, 200);
  const initResult = initRes.json?.result as { protocolVersion?: string; instructions?: string };
  assert.equal(initResult?.protocolVersion, "2025-06-18");
  assert.ok(typeof initResult?.instructions === "string" && initResult.instructions.includes("wait_session"));

  const notifRes = await postJsonRpc(cfg.url!, cfg.token!, {
    jsonrpc: "2.0",
    method: "notifications/initialized",
  });
  assert.equal(notifRes.status, 202);

  const listToolsRes = await postJsonRpc(cfg.url!, cfg.token!, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/list",
    params: {},
  });
  assert.equal(listToolsRes.status, 200);
  const toolNames = ((listToolsRes.json?.result as { tools: { name: string }[] }).tools ?? []).map((x) => x.name);
  for (const required of [
    "list_devices",
    "list_agents",
    "list_projects",
    "list_sessions",
    "read_session",
    "wait_session",
    "create_session",
    "send_message",
    "stop_session",
    "answer_approval",
    "list_files",
    "search_files",
    "read_file",
    "write_file",
    "list_drive_files",
    "save_to_drive",
    "run_shell",
    "list_terminals",
    "open_terminal",
    "terminal_read",
    "terminal_write",
    "close_terminal",
  ]) {
    assert.ok(toolNames.includes(required), `missing tool ${required}`);
  }

  const devRes = await postJsonRpc(cfg.url!, cfg.token!, {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "list_devices", arguments: {} },
  });
  const devPayload = (devRes.json?.result as { structuredContent: { devices: Array<{ id: string; name: string }> } })
    .structuredContent;
  assert.equal(devPayload.devices.length, 1);
  assert.equal(devPayload.devices[0]!.name, "Offline Mac");
  const localDevId = devPayload.devices[0]!.id;

  await host.hub.enableAgent("claude");

  const agentsRes = await postJsonRpc(cfg.url!, cfg.token!, {
    jsonrpc: "2.0",
    id: 31,
    method: "tools/call",
    params: { name: "list_agents", arguments: {} },
  });
  const agentsPayload = (
    agentsRes.json?.result as { structuredContent: { agents: Array<{ id: string }> }; isError: boolean }
  );
  assert.equal(agentsPayload.isError, false);
  assert.ok(agentsPayload.structuredContent.agents.some((a) => a.id === "claude"));

  const createdRes = await postJsonRpc(cfg.url!, cfg.token!, {
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "create_session", arguments: { device_id: localDevId, agent: "claude", cwd: workDir, title: "MCP Test" } },
  });
  const createdPayload = (
    createdRes.json?.result as { structuredContent: { device_id: string; session_id: string }; content?: Array<{ text?: string }>; isError: boolean }
  );
  assert.equal(createdPayload.isError, false, `create_session failed: ${JSON.stringify(createdPayload.content)}`);
  assert.equal(createdPayload.structuredContent.device_id, localDevId);
  const sid = createdPayload.structuredContent.session_id;
  assert.ok(sid.startsWith("claude:"));

  const sendRes = await postJsonRpc(cfg.url!, cfg.token!, {
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: { name: "send_message", arguments: { session_id: sid, text: "hello from mcp" } },
  });
  assert.equal((sendRes.json?.result as { isError: boolean }).isError, false);

  const readRes = await postJsonRpc(cfg.url!, cfg.token!, {
    jsonrpc: "2.0",
    id: 6,
    method: "tools/call",
    params: { name: "read_session", arguments: { session_id: sid } },
  });
  const readResult = readRes.json?.result as {
    isError: boolean;
    structuredContent: {
      session?: { id?: string };
      turns: unknown[];
      returned_turns: number;
      has_more: boolean;
      truncated: boolean;
      max_chars: number;
    };
  };
  assert.equal(readResult.isError, false);
  assert.equal(readResult.structuredContent.session?.id, sid);
  assert.equal(typeof readResult.structuredContent.has_more, "boolean");
  assert.equal(readResult.structuredContent.max_chars, 24_000);

  // Create two more sessions to verify `list_sessions` pagination & filtering.
  await postJsonRpc(cfg.url!, cfg.token!, {
    jsonrpc: "2.0",
    id: 61,
    method: "tools/call",
    params: { name: "create_session", arguments: { device_id: localDevId, agent: "claude", cwd: workDir, title: "Alpha Bug" } },
  });
  await postJsonRpc(cfg.url!, cfg.token!, {
    jsonrpc: "2.0",
    id: 62,
    method: "tools/call",
    params: { name: "create_session", arguments: { device_id: localDevId, agent: "claude", cwd: workDir, title: "Beta Feature" } },
  });

  const page1Res = await postJsonRpc(cfg.url!, cfg.token!, {
    jsonrpc: "2.0",
    id: 63,
    method: "tools/call",
    params: { name: "list_sessions", arguments: { limit: 2, offset: 0 } },
  });
  const page1 = (page1Res.json?.result as {
    isError: boolean;
    structuredContent: { sessions: Array<{ title: string }>; total: number; limit: number; offset: number; has_more: boolean; next_offset?: number };
  });
  assert.equal(page1.isError, false);
  assert.equal(page1.structuredContent.sessions.length, 2);
  assert.ok(page1.structuredContent.total >= 3);
  assert.equal(page1.structuredContent.has_more, true);
  assert.equal(page1.structuredContent.next_offset, 2);

  const filteredRes = await postJsonRpc(cfg.url!, cfg.token!, {
    jsonrpc: "2.0",
    id: 64,
    method: "tools/call",
    params: { name: "list_sessions", arguments: { query: "alpha", agent: "claude" } },
  });
  const filtered = (filteredRes.json?.result as {
    isError: boolean;
    structuredContent: { sessions: Array<{ title: string }>; total: number; has_more: boolean };
  });
  assert.equal(filtered.isError, false);
  assert.equal(filtered.structuredContent.total, 1);
  assert.equal(filtered.structuredContent.sessions[0]!.title, "Alpha Bug");
  assert.equal(filtered.structuredContent.has_more, false);

  const stopRes = await postJsonRpc(cfg.url!, cfg.token!, {
    jsonrpc: "2.0",
    id: 7,
    method: "tools/call",
    params: { name: "stop_session", arguments: { session_id: sid } },
  });
  assert.equal((stopRes.json?.result as { isError: boolean }).isError, false);

  // Register a project explicitly (os.tmpdir() is ignored by auto-discovery) and verify list_projects + query filtering.
  host.stateDb.ensureProjectForCwd(workDir, "Demo Project", { manual: true });
  const projRes = await postJsonRpc(cfg.url!, cfg.token!, {
    jsonrpc: "2.0",
    id: 71,
    method: "tools/call",
    params: { name: "list_projects", arguments: { query: "demo" } },
  });
  const projPayload = projRes.json?.result as {
    isError: boolean;
    structuredContent: { projects: Array<{ name: string; cwd: string }>; total: number };
  };
  assert.equal(projPayload.isError, false);
  assert.equal(projPayload.structuredContent.total, 1);
  assert.equal(projPayload.structuredContent.projects[0]!.name, "Demo Project");

  const createPromptRes = await postJsonRpc(cfg.url!, cfg.token!, {
    jsonrpc: "2.0",
    id: 72,
    method: "tools/call",
    params: {
      name: "create_session",
      arguments: { device_id: localDevId, agent: "claude", cwd: workDir, title: "Prompted", prompt: "Say ok" },
    },
  });
  const createPromptPayload = createPromptRes.json?.result as {
    isError: boolean;
    structuredContent: { session_id: string; send_result?: { outcome?: string } };
  };
  assert.equal(createPromptPayload.isError, false);
  const promptedSid = createPromptPayload.structuredContent.session_id;
  assert.ok(createPromptPayload.structuredContent.send_result);

  const waitRes = await postJsonRpc(cfg.url!, cfg.token!, {
    jsonrpc: "2.0",
    id: 73,
    method: "tools/call",
    params: { name: "wait_session", arguments: { session_id: promptedSid, after_turn_seq: 0, timeout_seconds: 5 } },
  });
  const waitPayload = waitRes.json?.result as {
    isError: boolean;
    structuredContent: { settled: boolean; timed_out: boolean; status: string; turns: Array<{ items: Array<{ text?: string }> }> };
  };
  assert.equal(waitPayload.isError, false);
  assert.equal(waitPayload.structuredContent.settled, true);
  assert.equal(waitPayload.structuredContent.timed_out, false);
  assert.equal(waitPayload.structuredContent.status, "idle");
  assert.ok(JSON.stringify(waitPayload.structuredContent.turns).includes("LOCAL-MCP-OK"));
});

test("Local MCP file tools handle text/binary reads and return explicit offline error on Cloud Drive tools", async (t) => {
  const { workDir, cfg } = await setupOfflineLocalMcpHost(t, "aa-local-mcp-files");

  const testFilePath = path.join(workDir, "notes", "hello.txt");
  const writeRes = await postJsonRpc(cfg.url!, cfg.token!, {
    jsonrpc: "2.0",
    id: 74,
    method: "tools/call",
    params: { name: "write_file", arguments: { path: testFilePath, content: "line-1\nline-2\nhello-mcp" } },
  });
  const writePayload = writeRes.json?.result as {
    isError: boolean;
    structuredContent: { path: string; size_bytes: number; sha256: string };
  };
  assert.equal(writePayload.isError, false);
  assert.equal(writePayload.structuredContent.size_bytes, Buffer.byteLength("line-1\nline-2\nhello-mcp"));

  const listFilesRes = await postJsonRpc(cfg.url!, cfg.token!, {
    jsonrpc: "2.0",
    id: 75,
    method: "tools/call",
    params: { name: "list_files", arguments: { path: path.join(workDir, "notes"), query: "hello" } },
  });
  const listFilesPayload = listFilesRes.json?.result as {
    isError: boolean;
    structuredContent: { entries: Array<{ name: string }>; total: number };
  };
  assert.equal(listFilesPayload.isError, false);
  assert.equal(listFilesPayload.structuredContent.total, 1);
  assert.equal(listFilesPayload.structuredContent.entries[0]!.name, "hello.txt");

  const searchRes = await postJsonRpc(cfg.url!, cfg.token!, {
    jsonrpc: "2.0",
    id: 76,
    method: "tools/call",
    params: { name: "search_files", arguments: { cwd: workDir, query: "hello.txt" } },
  });
  const searchPayload = searchRes.json?.result as {
    isError: boolean;
    structuredContent: { entries: Array<{ name: string }> };
  };
  assert.equal(searchPayload.isError, false);
  assert.ok(searchPayload.structuredContent.entries.some((e) => e.name === "hello.txt"));

  const readFileRes = await postJsonRpc(cfg.url!, cfg.token!, {
    jsonrpc: "2.0",
    id: 77,
    method: "tools/call",
    params: { name: "read_file", arguments: { path: testFilePath } },
  });
  const readFilePayload = readFileRes.json?.result as {
    isError: boolean;
    structuredContent: { is_binary: boolean; content: string; eof: boolean };
  };
  assert.equal(readFilePayload.isError, false);
  assert.equal(readFilePayload.structuredContent.is_binary, false);
  assert.equal(readFilePayload.structuredContent.content, "line-1\nline-2\nhello-mcp");
  assert.equal(readFilePayload.structuredContent.eof, true);

  // A multi-byte text file larger than the default 32 KiB chunk paginates without losing characters.
  const cjkText = "中".repeat(20_000);
  const cjkPath = path.join(workDir, "notes", "cjk.txt");
  writeFileSync(cjkPath, cjkText);
  let cjkRead = "";
  let cjkOffset: number | undefined = 0;
  while (cjkOffset !== undefined) {
    const res = await postJsonRpc(cfg.url!, cfg.token!, {
      jsonrpc: "2.0",
      id: 81,
      method: "tools/call",
      params: { name: "read_file", arguments: { path: cjkPath, offset_bytes: cjkOffset } },
    });
    const chunk = (res.json?.result as {
      structuredContent: { is_binary: boolean; content: string; next_offset_bytes?: number };
    }).structuredContent;
    assert.equal(chunk.is_binary, false);
    cjkRead += chunk.content;
    cjkOffset = chunk.next_offset_bytes;
  }
  assert.equal(cjkRead, cjkText);

  // Write a binary file via base64 and verify read_file omits raw bytes.
  const binPath = path.join(workDir, "notes", "blob.bin");
  await postJsonRpc(cfg.url!, cfg.token!, {
    jsonrpc: "2.0",
    id: 78,
    method: "tools/call",
    params: {
      name: "write_file",
      arguments: { path: binPath, content: Buffer.from([0x00, 0x01, 0x02, 0xff]).toString("base64"), encoding: "base64" },
    },
  });
  const readBinRes = await postJsonRpc(cfg.url!, cfg.token!, {
    jsonrpc: "2.0",
    id: 79,
    method: "tools/call",
    params: { name: "read_file", arguments: { path: binPath } },
  });
  const readBinPayload = readBinRes.json?.result as {
    isError: boolean;
    structuredContent: { is_binary: boolean; content: string; size_bytes: number };
  };
  assert.equal(readBinPayload.isError, false);
  assert.equal(readBinPayload.structuredContent.is_binary, true);
  assert.equal(readBinPayload.structuredContent.content, "");
  assert.equal(readBinPayload.structuredContent.size_bytes, 4);

  // Offline local MCP returns explicit error on Cloud Drive tools.
  const offlineDriveRes = await postJsonRpc(cfg.url!, cfg.token!, {
    jsonrpc: "2.0",
    id: 80,
    method: "tools/call",
    params: { name: "save_to_drive", arguments: { file_path: testFilePath } },
  });
  assert.equal((offlineDriveRes.json?.result as { isError?: boolean })?.isError, true);
});

test("Local MCP run_shell and persistent interactive terminal lifecycle work end-to-end", async (t) => {
  const { workDir, cfg } = await setupOfflineLocalMcpHost(t, "aa-local-mcp-term");

  const shellRes = await postJsonRpc(cfg.url!, cfg.token!, {
    jsonrpc: "2.0",
    id: 81,
    method: "tools/call",
    params: {
      name: "run_shell",
      arguments: { command: "echo SHELL-OK && echo ERR-LINE >&2", cwd: workDir, timeout_seconds: 10 },
    },
  });
  const shellPayload = shellRes.json?.result as {
    isError: boolean;
    structuredContent: { exit_code: number | null; stdout: string; stderr: string; timed_out: boolean };
  };
  assert.equal(shellPayload.isError, false);
  assert.equal(shellPayload.structuredContent.exit_code, 0);
  assert.equal(shellPayload.structuredContent.timed_out, false);
  assert.ok(shellPayload.structuredContent.stdout.includes("SHELL-OK"));
  assert.ok(shellPayload.structuredContent.stderr.includes("ERR-LINE"));

  const openTermRes = await postJsonRpc(cfg.url!, cfg.token!, {
    jsonrpc: "2.0",
    id: 82,
    method: "tools/call",
    params: {
      name: "open_terminal",
      arguments: { cwd: workDir, title: "MCP Smoke Shell", wait_ms: 500 },
    },
  });
  const openTermPayload = openTermRes.json?.result as {
    isError: boolean;
    structuredContent: { terminal_id: string; terminal: { running: boolean; title: string } };
  };
  assert.equal(openTermPayload.isError, false);
  const termId = openTermPayload.structuredContent.terminal_id;
  assert.ok(termId);
  assert.equal(openTermPayload.structuredContent.terminal.running, true);

  const listTermsRes = await postJsonRpc(cfg.url!, cfg.token!, {
    jsonrpc: "2.0",
    id: 83,
    method: "tools/call",
    params: { name: "list_terminals", arguments: {} },
  });
  const listTermsPayload = listTermsRes.json?.result as {
    isError: boolean;
    structuredContent: { terminals: Array<{ id: string }> };
  };
  assert.equal(listTermsPayload.isError, false);
  assert.ok(listTermsPayload.structuredContent.terminals.some((x) => x.id === termId));

  const writeTermRes = await postJsonRpc(cfg.url!, cfg.token!, {
    jsonrpc: "2.0",
    id: 84,
    method: "tools/call",
    params: {
      name: "terminal_write",
      arguments: { terminal_id: termId, data: "echo PERSISTENT-TERM-42", press_enter: true, wait_ms: 1500 },
    },
  });
  const writeTermPayload = writeTermRes.json?.result as {
    isError: boolean;
    structuredContent: { text: string; delta_text: string; next_seq: number };
  };
  assert.equal(writeTermPayload.isError, false);
  assert.ok(
    writeTermPayload.structuredContent.text.includes("PERSISTENT-TERM-42") ||
      writeTermPayload.structuredContent.delta_text.includes("PERSISTENT-TERM-42"),
  );

  const readTermRes = await postJsonRpc(cfg.url!, cfg.token!, {
    jsonrpc: "2.0",
    id: 85,
    method: "tools/call",
    params: { name: "terminal_read", arguments: { terminal_id: termId, mode: "screen" } },
  });
  const readTermPayload = readTermRes.json?.result as {
    isError: boolean;
    structuredContent: { text: string; running: boolean };
  };
  assert.equal(readTermPayload.isError, false);
  assert.ok(readTermPayload.structuredContent.text.includes("PERSISTENT-TERM-42"));

  const closeTermRes = await postJsonRpc(cfg.url!, cfg.token!, {
    jsonrpc: "2.0",
    id: 86,
    method: "tools/call",
    params: { name: "close_terminal", arguments: { terminal_id: termId } },
  });
  const closeTermPayload = closeTermRes.json?.result as {
    isError: boolean;
    structuredContent: { terminal_id: string; closed: boolean };
  };
  assert.equal(closeTermPayload.isError, false);
  assert.equal(closeTermPayload.structuredContent.closed, true);
});

test("Local MCP stdio bridge works end-to-end and set_mcp toggle cleanly stops/restores HTTP & discovery", async (t) => {
  const { dataDir, la } = await setupOfflineLocalMcpHost(t, "aa-local-mcp-stdio");
  const discPath = localMcpDiscoveryPath(dataDir);

  // Stdio MCP bridge (`aa-connector mcp serve`) works end-to-end.
  {
    const stdin = new PassThrough();
    const outLines: string[] = [];
    const stdout = {
      write(chunk: string | Uint8Array) {
        outLines.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
        return true;
      },
    };
    const bridgePromise = runStdioMcpBridge({
      dataDir,
      connectorVersion: "3.0.0-test",
      stdin,
      stdout,
    });
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })}\n`);
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_devices", arguments: {} } })}\n`);
    stdin.end();
    await bridgePromise;

    const replies = outLines
      .join("")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { id: number; result?: Record<string, unknown>; error?: { code: number } });
    assert.equal(replies.length, 3);
    assert.equal(replies[0]!.id, 1);
    assert.equal(replies[1]!.id, 2);
    assert.ok(Array.isArray((replies[1]!.result as { tools?: unknown[] })?.tools));
    assert.equal(replies[2]!.id, 3);
    assert.equal((replies[2]!.result as { isError?: boolean })?.isError, false);
  }

  // 6. Toggling set_mcp(false) offline stops HTTP server, removes local-mcp.json, and stdio bridge returns -32003.
  const disabled = await la<{ allow_mcp: boolean; mcp_url: string | null }>("set_mcp", { allow: false });
  assert.equal(disabled.allow_mcp, false);
  assert.equal(disabled.mcp_url, null);
  assert.equal(existsSync(discPath), false);
  const cfgDisabled = await la<LocalAdminLocalMcpConfig>("get_local_mcp");
  assert.equal(cfgDisabled.allow_mcp, false);
  assert.equal(cfgDisabled.url, null);
  assert.equal(cfgDisabled.token, null);

  {
    const stdin = new PassThrough();
    const outLines: string[] = [];
    const stdout = {
      write(chunk: string | Uint8Array) {
        outLines.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
        return true;
      },
    };
    const bridgePromise = runStdioMcpBridge({
      dataDir,
      connectorVersion: "3.0.0-test",
      stdin,
      stdout,
    });
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/list", params: {} })}\n`);
    stdin.end();
    await bridgePromise;
    const reply = JSON.parse(outLines.join("").trim()) as { error?: { code: number } };
    assert.equal(reply.error?.code, -32003);
  }

  // 7. Re-enabling set_mcp(true) offline restores local MCP HTTP server and local-mcp.json.
  const reenabled = await la<{ allow_mcp: boolean; mcp_url: string | null }>("set_mcp", { allow: true });
  assert.equal(reenabled.allow_mcp, true);
  assert.ok(reenabled.mcp_url?.startsWith("http://127.0.0.1:"));
  assert.equal(existsSync(discPath), true);
});

test("wait_session keeps waiting past optional questions but stops for a blocking or legacy request", () => {
  const question = { id: "async", blocking: false };
  const running = { session: { status: "running" }, interactions: [question] };
  assert.deepEqual(evaluateWaitSnapshot(running, undefined), { settled: false, status: "running" });
  assert.deepEqual(evaluateWaitSnapshot({ ...running, session: { status: "idle" } }, undefined), { settled: true, status: "idle" });
  for (const approval of [{ id: "legacy" }, { id: "approval", blocking: true }]) {
    assert.deepEqual(evaluateWaitSnapshot({ ...running, interactions: [question, approval] }, undefined), { settled: true, status: "waiting" });
  }
});

test("Local MCP distinguishes turn_running (queue/steer capable) from true read_only locks in headers and wait_session", () => {
  // 1. Running Antigravity / Codex / Claude session: send is unavailable due to turn_running, queue & steer available.
  const runningAgySession = {
    id: "antigravity:sess-run-1",
    title: "Refactor auth",
    agent: { id: "antigravity" },
    cwd: "/repo/app",
    status: "running",
    capabilities: {
      send: { supported: true, available: false, reason: "turn_running" },
      queue: { supported: true, available: true },
      steer: { supported: true, available: true },
    },
  };
  const agyAccess = inspectSessionWriteAccess(runningAgySession);
  assert.equal(agyAccess.readOnly, false);
  assert.equal(agyAccess.readOnlyReason, undefined);
  assert.deepEqual(agyAccess.availableDeliveries, ["queue", "steer"]);

  const agyHeader = compactSessionHeader(runningAgySession, "dev-1");
  assert.equal(agyHeader?.read_only, undefined);
  assert.equal(agyHeader?.read_only_reason, undefined);
  assert.deepEqual(agyHeader?.available_deliveries, ["queue", "steer"]);

  // CRITICAL: wait_session must NOT settle early when send.available=false is only turn_running!
  const agyWait = evaluateWaitSnapshot(
    {
      session: runningAgySession,
      turns: [{ seq: 2, status: "running", items: [] }],
      interactions: [],
    },
    1,
  );
  assert.deepEqual(agyWait, { settled: false, status: "running" });

  // 2. Running ACP session with queue only (no steer).
  const runningAcpSession = {
    id: "opencode:sess-acp-1",
    title: "ACP task",
    agent: { id: "opencode" },
    cwd: "/repo/app",
    status: "running",
    capabilities: {
      send: { supported: true, available: false, reason: "turn_running" },
      queue: { supported: true, available: true },
      steer: { supported: false, available: false },
    },
  };
  const acpHeader = compactSessionHeader(runningAcpSession, "dev-1");
  assert.equal(acpHeader?.read_only, undefined);
  assert.deepEqual(acpHeader?.available_deliveries, ["queue"]);
  assert.deepEqual(
    evaluateWaitSnapshot({ session: runningAcpSession, turns: [{ seq: 1, status: "running" }] }, 0),
    { settled: false, status: "running" },
  );

  // 3. Running agent with neither queue nor steer: still transient turn_running, NOT read-only and NOT settled.
  const runningNoQueueSession = {
    id: "custom:sess-busy",
    status: "running",
    capabilities: {
      send: { supported: true, available: false, reason: "turn_running" },
      queue: { supported: false, available: false },
      steer: { supported: false, available: false },
    },
  };
  assert.equal(inspectSessionWriteAccess(runningNoQueueSession).readOnly, false);
  assert.deepEqual(
    evaluateWaitSnapshot({ session: runningNoQueueSession, turns: [{ seq: 1, status: "running" }] }, 0),
    { settled: false, status: "running" },
  );

  // 4. Genuine writer lock (e.g. Codex locked_by_other_writer): read_only=true and wait_session settles immediately.
  const lockedSession = {
    id: "codex:locked-1",
    title: "Locked in CLI",
    agent: { id: "codex" },
    status: "idle",
    capabilities: {
      send: { supported: true, available: false, reason: "locked_by_other_writer" },
      queue: { supported: true, available: false, reason: "locked_by_other_writer" },
      steer: { supported: true, available: false, reason: "locked_by_other_writer" },
    },
  };
  const lockedHeader = compactSessionHeader(lockedSession, "dev-1");
  assert.equal(lockedHeader?.read_only, true);
  assert.equal(lockedHeader?.read_only_reason, "locked_by_other_writer");
  assert.equal(lockedHeader?.available_deliveries, undefined);
  assert.deepEqual(
    evaluateWaitSnapshot({ session: lockedSession, turns: [] }, 0),
    { settled: true, status: "idle" },
  );

  // 5. Fallback TS CLI formatter defensively suppresses stale read_only_reason='turn_running'.
  const legacyText = formatSessionTranscript(
    {
      session: {
        id: "antigravity:old",
        title: "Running",
        status: "running",
        read_only: true,
        read_only_reason: "turn_running",
      },
      turns: [],
    },
    { color: false },
  );
  assert.equal(legacyText.includes("READ-ONLY"), false);
});

test("Local MCP create_session and send_message deduplicate retries by idempotency key and remain backward compatible", async (t) => {
  const dataDir = makeTempDir(t, "aa-v3-s4-idem-");
  const workDir = makeTempDir(t, "aa-v3-s4-idem-work-");
  const probeBinary: ProbeBinary = async (programs) => {
    const hit = programs.includes("claude");
    return { path: hit ? "/usr/local/bin/claude" : undefined, version: hit ? "1.0.0" : null };
  };

  const host = new ConnectorHost({
    dataDir,
    mode: "rpc",
    deviceName: "Idem Mac",
    skipLock: true,
    mcpPort: 0,
    enablePresence: false,
    agentHandlerFactory: mockAgentFactory,
    hubOptions: { probeBinary, refreshIntervalMs: 0 },
  });
  await host.start();
  t.after(async () => {
    await host.stop();
  });

  await host.hub.enableAgent("claude");
  const cfg = await host.getLocalMcpConfig();
  assert.ok(cfg.url && cfg.token);

  // 1. create_session with explicit idempotency_key deduplicates on replay
  const c1 = await postJsonRpc(cfg.url, cfg.token, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "create_session",
      arguments: { agent: "claude", cwd: workDir, title: "Idem Session", idempotency_key: "req_local_1" },
    },
  });
  const c1Out = c1.json?.result as { isError: boolean; structuredContent: { session_id: string; idempotency_key: string; deduplicated?: boolean } };
  assert.equal(c1Out.isError, false);
  assert.equal(c1Out.structuredContent.idempotency_key, "req_local_1");
  assert.equal(c1Out.structuredContent.deduplicated, undefined);

  const c2 = await postJsonRpc(cfg.url, cfg.token, {
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: {
      name: "create_session",
      arguments: { agent: "claude", cwd: workDir, title: "Idem Session", idempotency_key: "req_local_1" },
    },
  });
  const c2Out = c2.json?.result as { isError: boolean; structuredContent: { session_id: string; idempotency_key: string; deduplicated?: boolean } };
  assert.equal(c2Out.isError, false);
  assert.equal(c2Out.structuredContent.session_id, c1Out.structuredContent.session_id);
  assert.equal(c2Out.structuredContent.deduplicated, true);

  // 2. send_message with client_msg_id deduplicates and only adds one turn
  const sid = c1Out.structuredContent.session_id;
  const s1 = await postJsonRpc(cfg.url, cfg.token, {
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "send_message", arguments: { session_id: sid, text: "hello once", client_msg_id: "msg_local_1" } },
  });
  const s1Out = s1.json?.result as { isError: boolean; structuredContent: { client_msg_id: string; deduplicated?: boolean } };
  assert.equal(s1Out.isError, false);
  assert.equal(s1Out.structuredContent.client_msg_id, "msg_local_1");
  assert.equal(s1Out.structuredContent.deduplicated, undefined);

  const s2 = await postJsonRpc(cfg.url, cfg.token, {
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "send_message", arguments: { session_id: sid, text: "hello once", idempotency_key: "msg_local_1" } },
  });
  const s2Out = s2.json?.result as { isError: boolean; structuredContent: { client_msg_id: string; deduplicated?: boolean } };
  assert.equal(s2Out.isError, false);
  assert.equal(s2Out.structuredContent.client_msg_id, "msg_local_1");
  assert.equal(s2Out.structuredContent.deduplicated, true);

  const readAfter = await postJsonRpc(cfg.url, cfg.token, {
    jsonrpc: "2.0",
    id: 5,
    method: "tools/call",
    params: { name: "read_session", arguments: { session_id: sid } },
  });
  const turns = ((readAfter.json?.result as { structuredContent: { turns: unknown[] } }).structuredContent.turns ?? []);
  assert.equal(turns.length, 1, "deduplicated retry must not create a second turn");

  // 3. Conflicting aliases return error; omitting keys (legacy CLI) still succeeds
  const bad = await postJsonRpc(cfg.url, cfg.token, {
    jsonrpc: "2.0",
    id: 6,
    method: "tools/call",
    params: {
      name: "send_message",
      arguments: { session_id: sid, text: "conflict", client_msg_id: "msg_a", idempotency_key: "msg_b" },
    },
  });
  assert.equal((bad.json?.result as { isError: boolean }).isError, true);

  const legacy = await postJsonRpc(cfg.url, cfg.token, {
    jsonrpc: "2.0",
    id: 7,
    method: "tools/call",
    params: { name: "send_message", arguments: { session_id: sid, text: "legacy no key" } },
  });
  const legacyOut = legacy.json?.result as { isError: boolean; structuredContent: { client_msg_id?: string } };
  assert.equal(legacyOut.isError, false);
  assert.match(String(legacyOut.structuredContent.client_msg_id ?? ""), /^mcp_/u);
});
