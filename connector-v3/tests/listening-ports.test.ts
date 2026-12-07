import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { contractWarnings, LocalRouter, Mesh, MeshCallError } from "meshcall";

import {
  DEFAULT_LISTENING_PORT_MAX,
  DEFAULT_LISTENING_PORT_MIN,
  discoverListeningPorts,
  filterAndNormalizeListeningPorts,
  parseLsofListeningPorts,
  parseNetstatListeningPorts,
  parseSsListeningPorts,
  parseWindowsTasklistCsv,
} from "../src/runtime/preview/listening-ports.js";
import { PreviewManager } from "../src/runtime/preview/preview-manager.js";
import { PreviewsService } from "../src/services/previews-service.js";
import { LogStore } from "../src/storage/log-store.js";

function enableStrictMode(t: test.TestContext): void {
  const prev = process.env.MESHCALL_STRICT;
  process.env.MESHCALL_STRICT = "1";
  t.after(() => {
    if (prev === undefined) delete process.env.MESHCALL_STRICT;
    else process.env.MESHCALL_STRICT = prev;
  });
}

test("parseLsofListeningPorts parses macOS/Linux lsof -F pcn output including escaped names and IPv6", () => {
  const sample = [
    "p479",
    "cControlCenter",
    "f12",
    "n*:7000",
    "f14",
    "n*:5000",
    "p682",
    "cOrbStack\\x20Helper",
    "f145",
    "n127.0.0.1:8800",
    "f146",
    "n[::1]:3000",
    "p2048",
    "cnode",
    "f20",
    "n*:3000",
    "f21",
    "n127.0.0.1:5173",
    "p2049",
    "cpostgres",
    "f10",
    "n127.0.0.1:5432",
    "p2050",
    "cmeshcall-router",
    "f11",
    "n127.0.0.1:8765",
    "p2051",
    "cpython3",
    "f12",
    "n192.168.1.42:8000",
  ].join("\n");

  const raw = parseLsofListeningPorts(sample);
  assert.equal(raw.length, 9);
  assert.equal(raw[2]?.processName, "OrbStack Helper");

  const filtered = filterAndNormalizeListeningPorts(raw, {
    minPort: 3000,
    maxPort: 9999,
    excludePorts: [8800],
  });

  // ControlCenter (5000, 7000), postgres (5432), meshcall-router (8765), and excluded 8800 are filtered out.
  // Port 3000 is deduplicated preferring `*` over `[::1]`, preserving node process info.
  assert.deepEqual(
    filtered.map((p) => ({ port: p.port, host: p.host, proc: p.process_name })),
    [
      { port: 3000, host: "127.0.0.1", proc: "node" },
      { port: 5173, host: "127.0.0.1", proc: "node" },
      { port: 8000, host: "192.168.1.42", proc: "python3" },
    ],
  );
});

test("parseSsListeningPorts parses Linux ss -tlnpH output", () => {
  const sample = [
    'LISTEN 0 511 127.0.0.1:3000 0.0.0.0:* users:(("next-server",pid=1111,fd=22))',
    'LISTEN 0 128 [::]:5173 [::]:* users:(("vite",pid=2222,fd=19))',
    'LISTEN 0 128 127.0.0.1%lo:6379 0.0.0.0:* users:(("redis-server",pid=3333,fd=6))',
    'LISTEN 0 128 0.0.0.0:8080 0.0.0.0:*',
  ].join("\n");

  const raw = parseSsListeningPorts(sample);
  const filtered = filterAndNormalizeListeningPorts(raw, { minPort: 3000, maxPort: 9000 });

  assert.deepEqual(filtered, [
    { port: 3000, host: "127.0.0.1", bind_address: "127.0.0.1", pid: 1111, process_name: "next-server" },
    { port: 5173, host: "127.0.0.1", bind_address: "::", pid: 2222, process_name: "vite" },
    { port: 8080, host: "127.0.0.1", bind_address: "0.0.0.0", pid: null, process_name: null },
  ]);
});

test("parseNetstatListeningPorts parses Windows netstat (including localized state) with tasklist map", () => {
  const tasklistCsv = [
    '"node.exe","4100","Console","1","45,120 K"',
    '"svchost.exe","900","Services","0","12,000 K"',
    '"python.exe","5200","Console","1","28,400 K"',
  ].join("\r\n");
  const pidMap = parseWindowsTasklistCsv(tasklistCsv);

  const netstatOut = [
    "Active Connections",
    "  Proto  Local Address          Foreign Address        State           PID",
    "  TCP    0.0.0.0:3000           0.0.0.0:0              LISTENING       4100",
    "  TCP    127.0.0.1:8000         0.0.0.0:0              侦听            5200",
    "  TCP    0.0.0.0:5040           0.0.0.0:0              LISTENING       900",
    "  TCP    127.0.0.1:5173         127.0.0.1:54321        ESTABLISHED     4100",
  ].join("\r\n");

  const raw = parseNetstatListeningPorts(netstatOut, pidMap);
  const filtered = filterAndNormalizeListeningPorts(raw, { minPort: 3000, maxPort: 9999 });

  assert.deepEqual(
    filtered.map((p) => ({ port: p.port, host: p.host, pid: p.pid, proc: p.process_name })),
    [
      { port: 3000, host: "127.0.0.1", pid: 4100, proc: "node.exe" },
      { port: 8000, host: "127.0.0.1", pid: 5200, proc: "python.exe" },
    ],
  );
});

test("discoverListeningPorts detects a real ephemeral local TCP server on this host", { timeout: 15_000 }, async (t) => {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const port = addr.port;

  const found = await discoverListeningPorts({ minPort: port, maxPort: port });
  assert.equal(found.length, 1);
  assert.equal(found[0]?.port, port);
  assert.equal(found[0]?.host, "127.0.0.1");
  assert.equal(found[0]?.pid, process.pid);
});

test("PreviewsService.list_ports serves range-validated port discovery over MeshCall under MESHCALL_STRICT=1", { timeout: 20_000 }, async (t) => {
  enableStrictMode(t);
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "aa-ports-test-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));

  const manager = new PreviewManager({ logStore: new LogStore(dataDir) });
  t.after(async () => {
    await manager.disposeAll();
  });

  const svc = new PreviewsService({
    previews: manager,
    getExcludedPorts: () => [4444],
    listListeningPorts: async ({ minPort, maxPort, excludePorts }) => {
      const excluded = new Set(excludePorts ?? []);
      return [
        { port: 3000, host: "127.0.0.1", bind_address: "127.0.0.1", pid: 100, process_name: "next-server" },
        { port: 4444, host: "127.0.0.1", bind_address: "127.0.0.1", pid: 101, process_name: "internal" },
        { port: 8080, host: "127.0.0.1", bind_address: "*", pid: 102, process_name: "uvicorn" },
      ].filter((p) => p.port >= (minPort ?? 1) && p.port <= (maxPort ?? 65535) && !excluded.has(p.port));
    },
  });

  assert.equal(contractWarnings(PreviewsService).length, 0);

  await using router = await LocalRouter.start({ port: 0 });
  const serverMesh = new Mesh(router).mount(svc, {
    instanceId: "ports-dev-1",
    accessLog: false,
    strict: true,
  });
  await using _serving = await serverMesh.startServing({ instanceId: "ports-dev-1" });
  await using clientMesh = await Mesh.connect(router);

  // Default range (3000-9999), excluded 4444 omitted.
  const def = await clientMesh.unary<
    Record<string, never>,
    { ports: { port: number; process_name: string | null }[]; min_port: number; max_port: number }
  >("aa.v3.Previews", "list_ports", {}, { instance: "ports-dev-1" });
  assert.equal(def.min_port, DEFAULT_LISTENING_PORT_MIN);
  assert.equal(def.max_port, DEFAULT_LISTENING_PORT_MAX);
  assert.deepEqual(
    def.ports.map((p) => p.port),
    [3000, 8080],
  );

  // Narrow range filters correctly.
  const narrow = await clientMesh.unary<
    { min_port: number; max_port: number },
    { ports: { port: number }[]; min_port: number; max_port: number }
  >("aa.v3.Previews", "list_ports", { min_port: 8000, max_port: 9000 }, { instance: "ports-dev-1" });
  assert.equal(narrow.min_port, 8000);
  assert.equal(narrow.max_port, 9000);
  assert.deepEqual(
    narrow.ports.map((p) => p.port),
    [8080],
  );

  // Inverted range throws invalid_argument.
  await assert.rejects(
    clientMesh.unary("aa.v3.Previews", "list_ports", { min_port: 9000, max_port: 3000 }, { instance: "ports-dev-1" }),
    (err: unknown) => err instanceof MeshCallError && err.code === "invalid_argument",
  );
});
