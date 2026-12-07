import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";

import { AcpAgentAdapter, AcpJsonRpcConnection } from "@anywhere-labs/aap-adapter-acp";
import { Mesh, Router } from "meshcall";

import { ConnectorHost } from "../src/host/connector-host.js";
import type { ProbeBinary } from "../src/runtime/agents/agent-catalog.js";
import type { AgentHandlerFactory } from "../src/runtime/agents/agent-process.js";
import {
  localMcpDiscoveryPath,
  readLocalMcpDiscovery,
  runStdioMcpBridge,
} from "../src/runtime/mcp/local-mcp-server.js";
import type { LocalAdminLocalMcpConfig, LocalAdminStatus } from "../src/services/local-admin-service.js";

function makeTempDir(t: test.TestContext, prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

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

test("Offline ConnectorHost enables local MCP by default, serves HTTP + stdio tools, and enforces security & toggle", async (t) => {
  const dataDir = makeTempDir(t, "aa-local-mcp-");
  const workDir = makeTempDir(t, "aa-local-mcp-work-");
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

  // 1. Offline default: allow_mcp is true, local MCP HTTP endpoint & 0600 local-mcp.json are live.
  const initialStatus = await la<LocalAdminStatus>("status");
  assert.equal(initialStatus.logged_in, false);
  assert.equal(initialStatus.mode, null);
  assert.equal(initialStatus.allow_mcp, true);
  assert.ok(initialStatus.mcp_url?.startsWith("http://127.0.0.1:"), `expected loopback mcp_url, got ${initialStatus.mcp_url}`);

  const cfg = await la<LocalAdminLocalMcpConfig>("get_local_mcp");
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

  // 3. Streamable HTTP MCP full lifecycle + device/agent/session tools.
  const initRes = await postJsonRpc(cfg.url!, cfg.token!, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
  });
  assert.equal(initRes.status, 200);
  assert.equal((initRes.json?.result as { protocolVersion?: string })?.protocolVersion, "2025-06-18");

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
    "list_sessions",
    "read_session",
    "create_session",
    "send_message",
    "stop_session",
    "answer_approval",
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

  // 4. Token rotation invalidates old token and refreshes discovery file.
  const rotated = await la<LocalAdminLocalMcpConfig>("rotate_local_mcp_token");
  assert.ok(rotated.token && rotated.token !== cfg.token);
  const oldAfterRotate = await postJsonRpc(rotated.url!, cfg.token!, { jsonrpc: "2.0", id: 8, method: "tools/list" });
  assert.equal(oldAfterRotate.status, 401);
  const newAfterRotate = await postJsonRpc(rotated.url!, rotated.token!, { jsonrpc: "2.0", id: 9, method: "tools/list" });
  assert.equal(newAfterRotate.status, 200);

  // 5. Stdio MCP bridge (`aa-connector mcp serve`) works end-to-end.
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
