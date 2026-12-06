/**
 * Local MCP Server (Streamable HTTP on 127.0.0.1 + stdio bridge for external MCP clients).
 *
 * Exposes the same Agents Anywhere device-orchestration tool surface as cloud `/mcp`
 * (`list_devices`, `list_agents`, `list_sessions`, `read_session`, `create_session`,
 * `send_message`, `stop_session`, `answer_approval`) directly from the local `ConnectorHost`,
 * allowing both Orches (offline or online) and external MCP clients (Claude Desktop, Cursor,
 * Codex, etc.) to orchestrate this machine's agents without requiring cloud enrollment.
 *
 * Security boundaries:
 *   - Binds strictly to `127.0.0.1` (never `0.0.0.0`).
 *   - Rejects non-loopback `Host` headers (DNS-rebinding defense).
 *   - Restricts CORS to explicit local origins (`app://aa`, loopback `http://127.0.0.1:*` / `localhost:*`).
 *   - Requires constant-time Bearer token auth (`aamcp_local_...`, stored in `state.db` & `0600` `local-mcp.json`).
 *   - Dynamically enforces `allowMcp` and NEVER permits access in `encrypted` mode.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, unlinkSync } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import readline from "node:readline";
import type { Readable, Writable } from "node:stream";

import { writeAtomicFileSync } from "../../common/paths.js";
import type { DeviceMode } from "../../contracts/timeline-types.js";
import { devicePlatform } from "../device/device-ops.js";
import type { MultiAgentAapHub } from "../agents/multi-agent-aap-hub.js";
import type { StateDb } from "../../storage/state-db.js";

export const LOCAL_MCP_DISCOVERY_FILE = "local-mcp.json";
export const DEFAULT_LOCAL_MCP_PORT = 18940;
export const MCP_PROTOCOL_VERSION = "2025-06-18";

const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2025-06-18", "2025-03-26", "2024-11-05"]);
const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MiB

export interface LocalMcpDiscovery {
  v: 1;
  pid: number;
  url: string;
  token: string;
  device_id: string;
  device_name: string;
  updated_at: string;
}

export interface LocalMcpToolDefinition {
  name: string;
  description: string;
  annotations: { readOnlyHint: boolean };
  inputSchema: Record<string, unknown>;
}

export const LOCAL_MCP_TOOLS: readonly LocalMcpToolDefinition[] = [
  {
    name: "list_devices",
    description: "List this local Agents Anywhere device, its mode, default working directory, and enabled agents.",
    annotations: { readOnlyHint: true },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "list_agents",
    description: "List coding agents available on this local device (installed, enabled, and running state).",
    annotations: { readOnlyHint: true },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "list_sessions",
    description: "List agent sessions on this local device, optionally filtered by agent or working directory.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        device_ids: { type: "array", items: { type: "string" } },
        agent: { type: "string" },
        cwd: { type: "string" },
        limit_per_device: { type: "integer", minimum: 1, maximum: 500 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "read_session",
    description: "Read a session snapshot (messages/turns and status) from this local device.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      required: ["session_id"],
      properties: {
        device_id: { type: "string" },
        session_id: { type: "string" },
        max_turns: { type: "integer", minimum: 1, maximum: 200 },
        limit: { type: "integer", minimum: 1, maximum: 200 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "create_session",
    description: "Create a new agent session on this local device.",
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: "object",
      required: ["agent"],
      properties: {
        device_id: { type: "string" },
        agent: { type: "string" },
        cwd: { type: "string" },
        title: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "send_message",
    description: "Send a user message to an agent session on this local device.",
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: "object",
      required: ["session_id", "text"],
      properties: {
        device_id: { type: "string" },
        session_id: { type: "string" },
        text: { type: "string" },
        delivery: { type: "string", enum: ["auto", "steer", "queue"] },
      },
      additionalProperties: false,
    },
  },
  {
    name: "stop_session",
    description: "Interrupt an active turn in an agent session on this local device.",
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: "object",
      required: ["session_id"],
      properties: {
        device_id: { type: "string" },
        session_id: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "answer_approval",
    description: "Respond to a pending interaction/approval in an agent session on this local device.",
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: "object",
      required: ["session_id", "approval_id", "decision"],
      properties: {
        device_id: { type: "string" },
        session_id: { type: "string" },
        approval_id: { type: "string" },
        decision: { type: "string" },
        action_id: { type: "string" },
        reason: { type: "string" },
      },
      additionalProperties: false,
    },
  },
];

export interface LocalMcpContext {
  dataDir: string;
  connectorVersion: string;
  stateDb: StateDb;
  hub: MultiAgentAapHub;
  getDeviceId: () => string;
  getDeviceName: () => string;
  getMode: () => DeviceMode | null;
  isMcpAllowed: () => boolean;
  getToken: () => string;
  httpCorsOrigins?: readonly string[];
  preferredPort?: number;
  onLog?: (level: "info" | "warn", message: string, fields?: Record<string, unknown>) => void;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

function rpcResult(id: string | number | null, result: Record<string, unknown>): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id: string | number | null, code: number, message: string): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function constantTimeTokenEquals(actual: string, expected: string): boolean {
  const actualHash = createHash("sha256").update(actual, "utf8").digest();
  const expectedHash = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(actualHash, expectedHash);
}

function isLoopbackHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const trimmed = hostHeader.trim().toLowerCase();
  if (trimmed === "127.0.0.1" || trimmed === "localhost" || trimmed === "[::1]") return true;
  if (/^127\.0\.0\.1:\d+$/.test(trimmed)) return true;
  if (/^localhost:\d+$/.test(trimmed)) return true;
  if (/^\[::1\]:\d+$/.test(trimmed)) return true;
  return false;
}

function isAllowedCorsOrigin(origin: string | undefined, extraOrigins?: readonly string[]): boolean {
  if (!origin) return false;
  if (origin === "app://aa") return true;
  if (extraOrigins?.includes(origin)) return true;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

export function localMcpDiscoveryPath(dataDir: string): string {
  return path.join(dataDir, LOCAL_MCP_DISCOVERY_FILE);
}

export function readLocalMcpDiscovery(dataDir: string): LocalMcpDiscovery | null {
  try {
    const raw = JSON.parse(readFileSync(localMcpDiscoveryPath(dataDir), "utf8")) as Partial<LocalMcpDiscovery>;
    if (
      raw.v === 1 &&
      typeof raw.url === "string" &&
      raw.url.startsWith("http://127.0.0.1:") &&
      typeof raw.token === "string" &&
      raw.token.length > 0 &&
      typeof raw.device_id === "string"
    ) {
      return raw as LocalMcpDiscovery;
    }
    return null;
  } catch {
    return null;
  }
}

/** Handles one JSON-RPC 2.0 MCP message against the local ConnectorHost. */
export async function handleLocalMcpJsonRpc(
  ctx: LocalMcpContext,
  request: JsonRpcRequest,
): Promise<JsonRpcResponse | null> {
  const reqId = request.id ?? null;
  const method = request.method;
  const params = request.params && typeof request.params === "object" ? request.params : {};

  if (typeof method !== "string" || method.length === 0) {
    return rpcError(reqId, -32600, "Invalid Request: method is required");
  }

  if (method === "notifications/initialized" || method.startsWith("notifications/")) {
    return null;
  }

  if (method === "ping") {
    return rpcResult(reqId, {});
  }

  if (method === "initialize") {
    const requestedVersion =
      typeof params.protocolVersion === "string" && SUPPORTED_PROTOCOL_VERSIONS.has(params.protocolVersion)
        ? params.protocolVersion
        : MCP_PROTOCOL_VERSION;
    return rpcResult(reqId, {
      protocolVersion: requestedVersion,
      capabilities: { tools: {} },
      serverInfo: {
        name: "agents-anywhere-local",
        version: ctx.connectorVersion,
      },
    });
  }

  // Enforce dynamic MCP policy (including encrypted-mode hard denial) for every operational call.
  if (!ctx.isMcpAllowed()) {
    const mode = ctx.getMode();
    return rpcError(
      reqId,
      -32003,
      mode === "encrypted"
        ? "MCP access is not allowed in encrypted mode"
        : "MCP access is disabled on this device",
    );
  }

  if (method === "tools/list") {
    return rpcResult(reqId, {
      tools: LOCAL_MCP_TOOLS.map((tool) => ({
        name: tool.name,
        description: tool.description,
        annotations: tool.annotations,
        inputSchema: tool.inputSchema,
      })),
    });
  }

  if (method === "tools/call") {
    const toolName = typeof params.name === "string" ? params.name : "";
    const args = params.arguments === undefined ? {} : params.arguments;
    if (!toolName) {
      return rpcError(reqId, -32602, "tool name is required");
    }
    if (!args || typeof args !== "object" || Array.isArray(args)) {
      return rpcError(reqId, -32602, "arguments must be an object");
    }
    try {
      const payload = await executeLocalMcpTool(ctx, toolName, args as Record<string, unknown>);
      return rpcResult(reqId, {
        content: [{ type: "text", text: JSON.stringify(payload) }],
        structuredContent: payload,
        isError: false,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return rpcResult(reqId, {
        content: [{ type: "text", text: message }],
        isError: true,
      });
    }
  }

  return rpcError(reqId, -32601, `method not found: ${method}`);
}

function assertOptionalLocalDeviceId(ctx: LocalMcpContext, rawDeviceId: unknown): string {
  const localId = ctx.getDeviceId();
  if (rawDeviceId === undefined || rawDeviceId === null || rawDeviceId === "") {
    return localId;
  }
  const requested = String(rawDeviceId);
  const machineId = ctx.stateDb.getMachineId();
  if (requested !== localId && requested !== machineId) {
    throw new Error(`device ${requested} not found on this local MCP endpoint (local device id: ${localId})`);
  }
  return localId;
}

async function executeLocalMcpTool(
  ctx: LocalMcpContext,
  toolName: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const deviceId = ctx.getDeviceId();
  const deviceName = ctx.getDeviceName();

  switch (toolName) {
    case "list_devices": {
      const settings = ctx.stateDb.getSettings();
      const { agents } = await ctx.hub.getAgents({}, {});
      const mode = ctx.getMode();
      return {
        devices: [
          {
            id: deviceId,
            name: deviceName,
            platform: devicePlatform(),
            presence: "online",
            mode: mode ?? "local",
            is_local: true,
            default_cwd: settings.defaultCwd,
            agents: agents.map((a) => ({ id: a.id, name: a.title })),
          },
        ],
      };
    }

    case "list_agents": {
      const { agents } = await ctx.hub.getAgents({}, {});
      const runtimes = ctx.hub.listRuntimeInfo();
      const rtById = new Map(runtimes.map((r) => [r.agent_id, r]));
      return {
        device_id: deviceId,
        agents: agents.map((a) => {
          const rt = rtById.get(a.id);
          return {
            id: a.id,
            name: a.title,
            status: rt?.status ?? "stopped",
            installed: true,
            enabled: true,
          };
        }),
      };
    }

    case "list_sessions": {
      const rawIds = args.device_ids;
      if (Array.isArray(rawIds) && rawIds.length > 0) {
        const machineId = ctx.stateDb.getMachineId();
        const matchesLocal = rawIds.some((id) => String(id) === deviceId || String(id) === machineId);
        if (!matchesLocal) {
          return { sessions: [], total: 0 };
        }
      }
      const limit =
        typeof args.limit_per_device === "number" && Number.isFinite(args.limit_per_device)
          ? Math.max(1, Math.min(500, Math.floor(args.limit_per_device)))
          : undefined;
      const agent = typeof args.agent === "string" && args.agent.trim() ? args.agent.trim() : undefined;
      const cwd = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd.trim() : undefined;
      const res = await ctx.hub.getSessions(
        {
          ...(agent ? { agent } : {}),
          ...(cwd ? { cwd } : {}),
          ...(limit !== undefined ? { limit } : {}),
        },
        {},
      );
      return {
        sessions: res.sessions.map((s) => ({
          ...s,
          device_id: deviceId,
          device_name: deviceName,
        })),
        total: res.sessions.length,
      };
    }

    case "read_session": {
      assertOptionalLocalDeviceId(ctx, args.device_id);
      const sessionId = typeof args.session_id === "string" ? args.session_id.trim() : "";
      if (!sessionId) throw new Error("session_id is required");
      const rawMax = args.max_turns ?? args.limit;
      const maxTurns =
        typeof rawMax === "number" && Number.isFinite(rawMax)
          ? Math.max(1, Math.min(200, Math.floor(rawMax)))
          : undefined;
      const snap = await ctx.hub.getSnapshot(
        {
          session_id: sessionId,
          ...(maxTurns !== undefined ? { max_turns: maxTurns } : {}),
        },
        {},
      );
      return {
        device_id: deviceId,
        ...snap,
      };
    }

    case "create_session": {
      assertOptionalLocalDeviceId(ctx, args.device_id);
      const agent = typeof args.agent === "string" ? args.agent.trim() : "";
      if (!agent) throw new Error("agent is required");
      const cwd =
        typeof args.cwd === "string" && args.cwd.trim()
          ? args.cwd.trim()
          : ctx.stateDb.getSettings().defaultCwd ?? undefined;
      const created = await ctx.hub.createSession(
        {
          agent,
          ...(cwd ? { cwd } : {}),
          client_request_id: `mcp_${randomBytes(12).toString("hex")}`,
        },
        {},
      );
      let session = created.session;
      const title = typeof args.title === "string" ? args.title.trim() : "";
      if (title) {
        try {
          const renamed = await ctx.hub.renameSession({ session_id: session.id, title }, {});
          session = renamed.session;
        } catch {
          // Best-effort title; session was already created.
        }
      }
      return {
        device_id: deviceId,
        session_id: session.id,
        id: session.id,
        session,
      };
    }

    case "send_message": {
      assertOptionalLocalDeviceId(ctx, args.device_id);
      const sessionId = typeof args.session_id === "string" ? args.session_id.trim() : "";
      if (!sessionId) throw new Error("session_id is required");
      const text = typeof args.text === "string" ? args.text : "";
      if (!text) throw new Error("text is required");
      const delivery =
        args.delivery === "auto" || args.delivery === "steer" || args.delivery === "queue"
          ? args.delivery
          : undefined;
      const res = await ctx.hub.send(
        {
          session_id: sessionId,
          client_msg_id: `mcp_${randomBytes(12).toString("hex")}`,
          parts: [{ type: "text", text }],
          ...(delivery ? { delivery } : {}),
        },
        {},
      );
      return {
        device_id: deviceId,
        session_id: sessionId,
        ...res,
      };
    }

    case "stop_session": {
      assertOptionalLocalDeviceId(ctx, args.device_id);
      const sessionId = typeof args.session_id === "string" ? args.session_id.trim() : "";
      if (!sessionId) throw new Error("session_id is required");
      const res = await ctx.hub.interrupt({ session_id: sessionId }, {});
      return {
        device_id: deviceId,
        session_id: sessionId,
        ...res,
      };
    }

    case "answer_approval": {
      assertOptionalLocalDeviceId(ctx, args.device_id);
      const sessionId = typeof args.session_id === "string" ? args.session_id.trim() : "";
      const approvalId = typeof args.approval_id === "string" ? args.approval_id.trim() : "";
      const actionId =
        typeof args.action_id === "string" && args.action_id.trim()
          ? args.action_id.trim()
          : typeof args.decision === "string"
            ? args.decision.trim()
            : "";
      if (!sessionId) throw new Error("session_id is required");
      if (!approvalId) throw new Error("approval_id is required");
      if (!actionId) throw new Error("decision or action_id is required");
      const reason = typeof args.reason === "string" ? args.reason : undefined;
      const res = await ctx.hub.interact(
        {
          session_id: sessionId,
          interaction_id: approvalId,
          action_id: actionId,
          ...(reason !== undefined ? { input: reason } : {}),
        },
        {},
      );
      return {
        device_id: deviceId,
        session_id: sessionId,
        ...res,
      };
    }

    default:
      throw new Error(`unknown MCP tool: ${toolName}`);
  }
}

async function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("Request body too large"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function listenOnPort(server: http.Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      const addr = server.address() as AddressInfo | null;
      resolve(addr?.port ?? port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, "127.0.0.1");
  });
}

/** Loopback-only Streamable HTTP MCP server hosted inside `ConnectorHost`. */
export class LocalMcpHttpServer {
  readonly #ctx: LocalMcpContext;
  #server: http.Server | null = null;
  #url: string | null = null;
  #started = false;

  constructor(ctx: LocalMcpContext) {
    this.#ctx = ctx;
  }

  get isRunning(): boolean {
    return this.#started && this.#server !== null;
  }

  get url(): string | null {
    return this.#url;
  }

  async start(): Promise<string> {
    if (this.#started && this.#url) {
      this.refreshDiscovery();
      return this.#url;
    }

    const server = http.createServer((req, res) => {
      void this.#handleHttp(req, res).catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify(rpcError(null, -32603, err instanceof Error ? err.message : String(err))));
        }
      });
    });

    const preferred = this.#ctx.preferredPort ?? 0;
    let boundPort: number;
    try {
      boundPort = await listenOnPort(server, preferred);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (preferred !== 0 && (code === "EADDRINUSE" || code === "EACCES")) {
        boundPort = await listenOnPort(server, 0);
      } else {
        throw err;
      }
    }

    this.#server = server;
    this.#url = `http://127.0.0.1:${boundPort}/mcp`;
    this.#started = true;
    this.refreshDiscovery();
    this.#ctx.onLog?.("info", "local MCP server listening", { url: this.#url });
    return this.#url;
  }

  refreshDiscovery(): void {
    if (!this.#started || !this.#url) return;
    const payload: LocalMcpDiscovery = {
      v: 1,
      pid: process.pid,
      url: this.#url,
      token: this.#ctx.getToken(),
      device_id: this.#ctx.getDeviceId(),
      device_name: this.#ctx.getDeviceName(),
      updated_at: new Date().toISOString(),
    };
    try {
      writeAtomicFileSync(localMcpDiscoveryPath(this.#ctx.dataDir), `${JSON.stringify(payload, null, 2)}\n`, 0o600);
    } catch (err) {
      this.#ctx.onLog?.("warn", `failed to write ${LOCAL_MCP_DISCOVERY_FILE}: ${String(err)}`);
    }
  }

  async stop(): Promise<void> {
    const server = this.#server;
    const prevUrl = this.#url;
    this.#server = null;
    this.#url = null;
    this.#started = false;

    this.#removeDiscoveryIfOwned(prevUrl);

    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }

  #removeDiscoveryIfOwned(prevUrl: string | null): void {
    const existing = readLocalMcpDiscovery(this.#ctx.dataDir);
    if (!existing) return;
    if (existing.pid !== process.pid && (!prevUrl || existing.url !== prevUrl)) return;
    try {
      unlinkSync(localMcpDiscoveryPath(this.#ctx.dataDir));
    } catch {
      // already removed
    }
  }

  #applyCors(req: IncomingMessage, res: ServerResponse): void {
    const origin = req.headers.origin;
    if (origin && isAllowedCorsOrigin(origin, this.#ctx.httpCorsOrigins)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id",
      );
      res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");
      res.setHeader("Access-Control-Max-Age", "600");
    }
  }

  async #handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // 1. DNS-rebinding defense: only accept loopback Host headers.
    if (!isLoopbackHostHeader(req.headers.host)) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify(rpcError(null, -32003, "Forbidden Host header")));
      return;
    }

    this.#applyCors(req, res);

    // 2. CORS preflight.
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const urlPath = (req.url ?? "/").split("?")[0];
    if (urlPath !== "/mcp" && urlPath !== "/mcp/") {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
      return;
    }

    if (req.method !== "POST") {
      res.writeHead(405, { "Content-Type": "application/json", Allow: "POST, OPTIONS" });
      res.end(JSON.stringify({ error: "method_not_allowed" }));
      return;
    }

    // 3. Bearer token authentication.
    const authHeader = req.headers.authorization ?? "";
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    const expectedToken = this.#ctx.getToken();
    if (!match || !expectedToken || !constantTimeTokenEquals(match[1]!.trim(), expectedToken)) {
      res.writeHead(401, {
        "Content-Type": "application/json",
        "WWW-Authenticate": 'Bearer realm="agents-anywhere-local-mcp"',
      });
      res.end(JSON.stringify(rpcError(null, -32001, "Unauthorized: valid Bearer token required")));
      return;
    }

    // 4. Parse JSON-RPC body.
    let rawBody: string;
    try {
      rawBody = await readBody(req);
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode === 413 ? 413 : 400;
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(rpcError(null, -32700, err instanceof Error ? err.message : "Failed to read body")));
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify(rpcError(null, -32700, "Parse error: invalid JSON")));
      return;
    }

    // Support both single JSON-RPC request and batch array.
    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify(rpcError(null, -32600, "Invalid Request: empty batch")));
        return;
      }
      const replies: JsonRpcResponse[] = [];
      for (const item of parsed) {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          replies.push(rpcError(null, -32600, "Invalid Request"));
          continue;
        }
        const reply = await handleLocalMcpJsonRpc(this.#ctx, item as JsonRpcRequest);
        if (reply !== null) replies.push(reply);
      }
      if (replies.length === 0) {
        res.writeHead(202);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(replies));
      return;
    }

    if (!parsed || typeof parsed !== "object") {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify(rpcError(null, -32600, "Invalid Request")));
      return;
    }

    const reply = await handleLocalMcpJsonRpc(this.#ctx, parsed as JsonRpcRequest);
    if (reply === null) {
      res.writeHead(202);
      res.end();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(reply));
  }
}

export interface StdioMcpBridgeOptions {
  dataDir: string;
  connectorVersion: string;
  stdin: Readable;
  stdout: Pick<Writable, "write">;
  stderr?: Pick<Writable, "write">;
  fetchImpl?: typeof fetch;
}

/**
 * Stdio MCP bridge (`aa-connector mcp serve`) for external MCP clients (Claude Desktop, Cursor, Codex).
 * Reads newline-delimited JSON-RPC 2.0 on `stdin`, handles handshake/ping locally, and forwards
 * `tools/list` + `tools/call` dynamically to the running local Connector's `local-mcp.json` endpoint.
 */
export async function runStdioMcpBridge(options: StdioMcpBridgeOptions): Promise<void> {
  const fetcher = options.fetchImpl ?? globalThis.fetch;
  const writeLine = (msg: JsonRpcResponse) => {
    options.stdout.write(`${JSON.stringify(msg)}\n`);
  };

  const forwardToLocalHttp = async (request: JsonRpcRequest): Promise<JsonRpcResponse> => {
    const reqId = request.id ?? null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const discovery = readLocalMcpDiscovery(options.dataDir);
      if (!discovery) {
        return rpcError(
          reqId,
          -32003,
          "Agents Anywhere Connector is not running or local MCP is disabled. Start Agents Anywhere and enable MCP.",
        );
      }
      try {
        const res = await fetcher(discovery.url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            Authorization: `Bearer ${discovery.token}`,
            "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
          },
          body: JSON.stringify(request),
        });
        if (res.status === 401 && attempt === 0) {
          // Token may have rotated; re-read discovery file once.
          continue;
        }
        const text = await res.text();
        try {
          const parsed = JSON.parse(text) as JsonRpcResponse;
          if (parsed && typeof parsed === "object" && ("result" in parsed || "error" in parsed)) {
            return { ...parsed, id: reqId };
          }
        } catch {
          // fall through
        }
        return rpcError(reqId, -32603, `Local MCP server returned HTTP ${res.status}: ${text.slice(0, 200)}`);
      } catch (err) {
        if (attempt === 0) continue;
        return rpcError(
          reqId,
          -32003,
          `Failed to reach local Agents Anywhere MCP server (${err instanceof Error ? err.message : String(err)}). Ensure Agents Anywhere is running and MCP is enabled.`,
        );
      }
    }
    return rpcError(reqId, -32003, "Local Agents Anywhere MCP server is unreachable");
  };

  const rl = readline.createInterface({
    input: options.stdin,
    crlfDelay: Infinity,
  });

  // Process lines sequentially so responses never interleave out of order or race teardown.
  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (!line) continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      writeLine(rpcError(null, -32700, "Parse error: invalid JSON"));
      continue;
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      writeLine(rpcError(null, -32600, "Invalid Request"));
      continue;
    }

    const request = parsed as JsonRpcRequest;
    const reqId = request.id ?? null;
    const method = request.method;

    if (typeof method !== "string" || method.length === 0) {
      writeLine(rpcError(reqId, -32600, "Invalid Request: method is required"));
      continue;
    }

    if (method === "notifications/initialized" || method.startsWith("notifications/")) {
      continue;
    }

    if (method === "ping") {
      writeLine(rpcResult(reqId, {}));
      continue;
    }

    if (method === "initialize") {
      const requestedVersion =
        request.params &&
        typeof request.params.protocolVersion === "string" &&
        SUPPORTED_PROTOCOL_VERSIONS.has(request.params.protocolVersion)
          ? request.params.protocolVersion
          : MCP_PROTOCOL_VERSION;
      writeLine(
        rpcResult(reqId, {
          protocolVersion: requestedVersion,
          capabilities: { tools: {} },
          serverInfo: {
            name: "agents-anywhere-local",
            version: options.connectorVersion,
          },
        }),
      );
      continue;
    }

    const reply = await forwardToLocalHttp(request);
    writeLine(reply);
  }
}
