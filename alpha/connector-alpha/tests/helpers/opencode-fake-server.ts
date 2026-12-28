/**
 * Minimal programmable fake of the OpenCode V2 HTTP + SSE surface for tests.
 * Enforces Basic auth (`opencode:<password>`), records every request, and exposes
 * SSE stream controls (push events, heartbeat, EOF, active connection count).
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";

export interface FakeRequestRecord {
  method: string;
  path: string;
  query: URLSearchParams;
  queryAll: Record<string, string[]>;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
  rawBody: string;
}

export interface FakeRouteContext {
  request: FakeRequestRecord;
  params: string[];
  res: ServerResponse;
}

export interface FakeResponse {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
  rawBody?: string;
}

export type FakeRouteHandler = (
  ctx: FakeRouteContext,
) => FakeResponse | undefined | void | Promise<FakeResponse | undefined | void>;

export interface FakeOpenCodeServerOptions {
  password?: string;
  version?: string;
  pid?: number;
  /** Auto-emit `server.connected` on SSE connect (default true). */
  sendConnected?: boolean;
  /**
   * When set, `GET /api/event?types=...` validates every `types` value against this allow-list
   * and answers 400 InvalidRequestError for unknown values — mirroring the strict 2.6.7 enum
   * (which notably does NOT include `server.connected`).
   */
  eventTypeAllowList?: readonly string[];
  /** Optional initial routes keyed by `"<METHOD> <path-or-pattern>"` (supports `:param`). */
  routes?: Record<string, FakeRouteHandler>;
}

export interface FakeOpenCodeServer {
  url: string;
  port: number;
  password: string;
  requests: FakeRequestRecord[];
  sseConnections: number;
  activeSseCount(): number;
  routes: Map<string, FakeRouteHandler>;
  route(method: string, pattern: string, handler: FakeRouteHandler): void;
  pushEvent(event: unknown): void;
  pushRaw(chunk: string): void;
  heartbeat(): void;
  endSseStreams(): void;
  findRequests(method: string, path: string): FakeRequestRecord[];
  clearRequests(): void;
  close(): Promise<void>;
}

interface CompiledRoute {
  method: string;
  segments: string[];
  handler: FakeRouteHandler;
}

export async function startFakeOpenCodeServer(opts: FakeOpenCodeServerOptions = {}): Promise<FakeOpenCodeServer> {
  const password = opts.password ?? "opencode-test-password";
  const expectedAuth = `Basic ${Buffer.from(`opencode:${password}`, "utf8").toString("base64")}`;
  const routes = new Map<string, FakeRouteHandler>();
  const compiled: CompiledRoute[] = [];
  const requests: FakeRequestRecord[] = [];
  const sseResponses = new Set<ServerResponse>();
  const sockets = new Set<Socket>();
  let sseConnections = 0;

  const compile = (key: string, handler: FakeRouteHandler): void => {
    const [method, pattern] = key.split(" ", 2);
    if (!method || !pattern) return;
    routes.set(key, handler);
  };
  for (const [key, handler] of Object.entries(opts.routes ?? {})) compile(key, handler);

  const matchRoute = (method: string, pathname: string): { handler: FakeRouteHandler; params: string[] } | undefined => {
    for (const key of routes.keys()) {
      const [routeMethod, pattern] = key.split(" ", 2);
      if (!routeMethod || !pattern || routeMethod.toUpperCase() !== method) continue;
      const patternSegs = pattern.split("/").filter((s) => s !== "");
      const pathSegs = pathname.split("/").filter((s) => s !== "");
      if (patternSegs.length !== pathSegs.length) continue;
      const params: string[] = [];
      let ok = true;
      for (let i = 0; i < patternSegs.length; i += 1) {
        const p = patternSegs[i]!;
        const value = decodeURIComponent(pathSegs[i]!);
        if (p.startsWith(":")) params.push(value);
        else if (p !== value) {
          ok = false;
          break;
        }
      }
      if (ok) return { handler: routes.get(key)!, params };
    }
    return undefined;
  };

  const writeJson = (res: ServerResponse, status: number, body: unknown, headers?: Record<string, string>): void => {
    const text = typeof body === "string" ? body : JSON.stringify(body);
    res.writeHead(status, {
      "content-type": "application/json",
      ...(headers ?? {}),
    });
    res.end(text);
  };

  const readBody = (req: IncomingMessage): Promise<string> =>
    new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      req.on("error", reject);
    });

  let serverUrl = "";

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method ?? "GET").toUpperCase();
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    const rawBody = method === "GET" || method === "HEAD" ? "" : await readBody(req).catch(() => "");
    let body: unknown;
    if (rawBody) {
      try {
        body = JSON.parse(rawBody);
      } catch {
        body = rawBody;
      }
    }
    const query = parsed.searchParams;
    const queryAll: Record<string, string[]> = {};
    for (const [key, value] of query.entries()) {
      (queryAll[key] ??= []).push(value);
    }
    const record: FakeRequestRecord = {
      method,
      path: parsed.pathname,
      query,
      queryAll,
      headers: req.headers,
      body,
      rawBody,
    };
    requests.push(record);

    if (req.headers.authorization !== expectedAuth) {
      writeJson(res, 401, { _tag: "UnauthorizedError", message: "Authentication required" });
      return;
    }

    const route = matchRoute(method, parsed.pathname);
    if (route) {
      try {
        const result = await route.handler({ request: record, params: route.params, res });
        if (res.writableEnded || res.destroyed) return;
        if (result) {
          if (result.rawBody !== undefined) {
            res.writeHead(result.status ?? 200, { "content-type": "application/json", ...(result.headers ?? {}) });
            res.end(result.rawBody);
          } else {
            writeJson(res, result.status ?? 200, result.body ?? {}, result.headers);
          }
          return;
        }
        if (res.headersSent) return;
        writeJson(res, 404, { _tag: "NotFoundError", message: "Not Found" });
      } catch (err) {
        if (!res.headersSent) {
          writeJson(res, 500, { _tag: "InternalError", message: err instanceof Error ? err.message : String(err) });
        } else {
          res.end();
        }
      }
      return;
    }

    if (method === "GET" && parsed.pathname === "/api/event") {
      if (opts.eventTypeAllowList) {
        const allowed = new Set(opts.eventTypeAllowList);
        const requested = queryAll.types ?? [];
        const unknown = requested.filter((type) => !allowed.has(type));
        if (unknown.length > 0) {
          writeJson(res, 400, {
            _tag: "InvalidRequestError",
            message: `Invalid event type: ${unknown[0]}`,
            kind: "Query",
          });
          return;
        }
      }
      sseConnections += 1;
      sseResponses.add(res);
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache, no-transform",
        "x-accel-buffering": "no",
        "x-content-type-options": "nosniff",
      });
      res.flushHeaders?.();
      if (opts.sendConnected !== false) {
        res.write(
          'data: {"id":"evt_connected","type":"server.connected","data":{"stream":"test-stream"}}\n\n',
        );
      }
      req.on("close", () => {
        sseResponses.delete(res);
      });
      return;
    }

    if (method === "GET" && parsed.pathname === "/api/info") {
      writeJson(res, 200, {
        version: opts.version ?? "2.6.7",
        pid: opts.pid ?? 17616,
        hostname: "fake-host",
        urls: [serverUrl],
        paths: { tmp: "C:\\Temp\\opencode" },
        capabilities: { persistentPty: true },
      });
      return;
    }

    writeJson(res, 404, { _tag: "NotFoundError", message: `No fake route for ${method} ${parsed.pathname}` });
  };

  const server: Server = createServer((req, res) => {
    void handle(req, res);
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  serverUrl = `http://127.0.0.1:${port}`;

  const api: FakeOpenCodeServer = {
    url: serverUrl,
    port,
    password,
    requests,
    get sseConnections() {
      return sseConnections;
    },
    routes,
    activeSseCount: () => sseResponses.size,
    route(method: string, pattern: string, handler: FakeRouteHandler): void {
      compile(`${method.toUpperCase()} ${pattern}`, handler);
    },
    pushEvent(event: unknown): void {
      const frame = `data: ${JSON.stringify(event)}\n\n`;
      for (const res of sseResponses) {
        if (!res.writableEnded) res.write(frame);
      }
    },
    pushRaw(chunk: string): void {
      for (const res of sseResponses) {
        if (!res.writableEnded) res.write(chunk);
      }
    },
    heartbeat(): void {
      for (const res of sseResponses) {
        if (!res.writableEnded) res.write(": heartbeat\n\n");
      }
    },
    endSseStreams(): void {
      for (const res of [...sseResponses]) {
        sseResponses.delete(res);
        try {
          res.end();
        } catch {
          // ignore
        }
      }
    },
    findRequests(method: string, path: string): FakeRequestRecord[] {
      return requests.filter((r) => r.method === method && r.path === path);
    },
    clearRequests(): void {
      requests.length = 0;
    },
    async close(): Promise<void> {
      for (const res of [...sseResponses]) {
        sseResponses.delete(res);
        try {
          res.end();
        } catch {
          // ignore
        }
      }
      for (const socket of [...sockets]) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  api.routes = routes;
  return api;
}
