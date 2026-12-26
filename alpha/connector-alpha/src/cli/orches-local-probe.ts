/**
 * Lightweight local discovery & LocalAdmin probe helpers for Orches CLI.
 *
 * Intentionally avoids importing `connector-host.ts`, `local-mcp-server.ts`, or `offline-ops.ts`
 * so esbuild's single-file `orches-bundle.mjs` avoids pulling in AAP adapters, xterm, or Cordis
 * (~1.8 MiB with genuine LocalAdmin/credential runtime deps `meshcall`/`zod`/`state-db` inlined,
 * down from ~5.1 MiB before extraction).
 */

import { readFileSync } from "node:fs";
import path from "node:path";

import { Mesh, Router } from "meshcall";

import { EXIT_LOCK_UNRESPONSIVE } from "../common/caller.js";
import {
  ConnectorLockError,
  readLocalAdminDiscovery,
  readLockFile,
  type LocalAdminDiscovery,
} from "../storage/lock.js";

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

export const MCP_PROTOCOL_VERSION = "2025-06-18";

export interface LocalMcpDiscovery {
  v: 1;
  pid: number;
  url: string;
  port: number;
  token: string;
  device_id: string;
  device_name?: string;
  allow_local_mcp?: boolean;
  started_at: string;
}

export function readLocalMcpDiscovery(dataDir: string): LocalMcpDiscovery | null {
  try {
    const raw = JSON.parse(
      readFileSync(path.join(dataDir, "local-mcp.json"), "utf8"),
    ) as Partial<LocalMcpDiscovery>;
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

export interface LocalAdminProbeResult {
  pid: number;
  instance_nonce: string;
  mode: "cli" | "rpc";
  connector_version: string;
  router_url: string;
  data_dir: string;
}

export async function probeLocalAdminOverMesh(
  discovery: LocalAdminDiscovery,
  timeoutMs: number,
): Promise<LocalAdminProbeResult | null> {
  let mesh: Mesh | undefined;
  let finished = false;
  const work = (async (): Promise<LocalAdminProbeResult | null> => {
    const connected = await Mesh.connect(new Router(discovery.router_url), {
      token: discovery.admin_token,
      retry: false,
    });
    if (finished) {
      await connected.close().catch(() => undefined);
      return null;
    }
    mesh = connected;
    const s = await connected.unary<
      Record<string, never>,
      {
        pid: number;
        instance_nonce: string;
        host_mode: "cli" | "rpc";
        connector_version: string;
        router_url: string;
        data_dir: string;
      }
    >("aa.v3.LocalAdmin", "status", {}, { timeoutMs });
    return {
      pid: s.pid,
      instance_nonce: s.instance_nonce,
      mode: s.host_mode,
      connector_version: s.connector_version,
      router_url: s.router_url,
      data_dir: s.data_dir,
    };
  })();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([work.catch(() => null), timeout]);
  } finally {
    finished = true;
    if (timer) clearTimeout(timer);
    void work.catch(() => undefined);
    if (mesh) await mesh.close().catch(() => undefined);
  }
}

export async function assertConnectorNotWedged(dataDir: string): Promise<void> {
  const lock = readLockFile(dataDir);
  if (!lock || !isPidAlive(lock.pid)) return;
  const discovery = readLocalAdminDiscovery(dataDir);
  const probe = discovery ? await probeLocalAdminOverMesh(discovery, 1500) : null;
  if (!probe) {
    throw new ConnectorLockError({
      code: "lock_held_unresponsive",
      exitCode: EXIT_LOCK_UNRESPONSIVE,
      message: `A Connector process (pid ${lock.pid}) holds ${dataDir}/connector.lock but LocalAdmin is unresponsive`,
      dataDir,
      pid: lock.pid,
    });
  }
}
