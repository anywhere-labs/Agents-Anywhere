/**
 * Isolated Agent Plugin Host child-process entry point (Wave P0 shell).
 *
 * Security & lifecycle invariants:
 * - Receives its one-time `plugin_host` Router credentials strictly over stdin (never CLI argv,
 *   never written to disk).
 * - Keeps stdin open as a parent-death sentinel: if Connector Core exits or is SIGKILLed, stdin
 *   EOF immediately triggers clean Cordis teardown and process exit (zero orphan workers).
 * - Runs its own standalone Cordis v4 root (`Context`) completely isolated from Core memory.
 */

import { Context } from "cordis";
import { Mesh, Router, RouterCredentials, type RunningServer } from "meshcall";

import { PLUGIN_HOST_SERVICE } from "../host/local-router-host.js";
import {
  PluginRuntimeService,
  type PluginHostBootstrapMessage,
  type PluginHostReadyMessage,
  type PluginSummary,
} from "./protocol.js";

function readBootstrapLine(timeoutMs = 10_000): Promise<PluginHostBootstrapMessage> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      process.stdin.off("data", onData);
      process.stdin.off("end", onEnd);
      process.stdin.off("error", onError);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const timer = setTimeout(() => {
      fail(new Error("Timed out waiting for Plugin Host bootstrap payload on stdin"));
    }, timeoutMs);
    timer.unref?.();

    const onData = (chunk: Buffer | string) => {
      buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const nl = buffer.indexOf("\n");
      if (nl === -1) return;
      const line = buffer.slice(0, nl).trim();
      if (!line) return;
      try {
        const parsed = JSON.parse(line) as Partial<PluginHostBootstrapMessage>;
        if (
          parsed.v !== 1 ||
          typeof parsed.router_url !== "string" ||
          !parsed.router_url ||
          typeof parsed.username !== "string" ||
          !parsed.username ||
          typeof parsed.password !== "string" ||
          !parsed.password ||
          typeof parsed.instance_id !== "string" ||
          !parsed.instance_id ||
          typeof parsed.safe_mode !== "boolean" ||
          typeof parsed.data_dir !== "string"
        ) {
          throw new Error("Invalid Plugin Host bootstrap envelope");
        }
        settled = true;
        cleanup();
        resolve(parsed as PluginHostBootstrapMessage);
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    };

    const onEnd = () => {
      fail(new Error("stdin closed before Plugin Host bootstrap payload arrived"));
    };

    const onError = (err: Error) => {
      fail(err);
    };

    process.stdin.setEncoding("utf8");
    process.stdin.on("data", onData);
    process.stdin.on("end", onEnd);
    process.stdin.on("error", onError);
    process.stdin.resume();
  });
}

async function main(): Promise<void> {
  const startedAtMs = Date.now();
  const bootstrap = await readBootstrapLine();

  const cordisRoot = new Context();
  const plugins: PluginSummary[] = [];

  const mesh = new Mesh(new Router(bootstrap.router_url), {
    credentials: RouterCredentials.basic(bootstrap.username, bootstrap.password),
  });

  let serving: RunningServer | null = null;
  let shuttingDown = false;

  const shutdown = async (reason: string, exitCode: number) => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await mesh
        .unary(
          PLUGIN_HOST_SERVICE,
          "emit_log",
          {
            plugin_id: "plugin-host",
            level: exitCode === 0 ? "info" : "error",
            message: `Plugin Host shutting down (${reason})`,
            fields: { pid: process.pid, exit_code: exitCode },
          },
          { timeoutMs: 1_000 },
        )
        .catch(() => undefined);
    } catch {
      // best effort
    }
    await serving?.close({ drain: false }).catch(() => undefined);
    serving = null;
    await cordisRoot.fiber.dispose().catch(() => undefined);
    await mesh.close().catch(() => undefined);
    process.exit(exitCode);
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM", 0));
  process.on("SIGINT", () => void shutdown("SIGINT", 0));
  process.stdin.on("end", () => void shutdown("stdin_eof", 0));
  process.stdin.on("close", () => void shutdown("stdin_close", 0));
  process.on("uncaughtException", (err) => {
    process.stderr.write(`[plugin-host] uncaughtException: ${err.stack ?? err.message}\n`);
    void shutdown(`uncaughtException: ${err.message}`, 1);
  });
  process.on("unhandledRejection", (reason) => {
    const msg = reason instanceof Error ? reason.stack ?? reason.message : String(reason);
    process.stderr.write(`[plugin-host] unhandledRejection: ${msg}\n`);
    void shutdown(`unhandledRejection: ${msg.slice(0, 200)}`, 1);
  });

  // Verify bidirectional Core <-> PluginHost connectivity over LocalRouterHost before declaring ready.
  await mesh.unary(PLUGIN_HOST_SERVICE, "ping", {}, { timeoutMs: 5_000 });

  const runtimeService = new PluginRuntimeService({
    instanceId: bootstrap.instance_id,
    safeMode: bootstrap.safe_mode,
    startedAtMs,
    listPlugins: () => plugins,
  });

  mesh.mount(runtimeService, {
    instanceId: bootstrap.instance_id,
    accessLog: false,
    strict: true,
  });

  serving = await mesh.startServing({
    instanceId: bootstrap.instance_id,
    accessLog: false,
    strict: true,
  });

  await mesh
    .unary(
      PLUGIN_HOST_SERVICE,
      "emit_log",
      {
        plugin_id: "plugin-host",
        level: "info",
        message: bootstrap.safe_mode
          ? "Isolated Plugin Host started in Safe Mode"
          : "Isolated Plugin Host started",
        fields: { pid: process.pid, instance_id: bootstrap.instance_id, safe_mode: bootstrap.safe_mode },
      },
      { timeoutMs: 2_000 },
    )
    .catch(() => undefined);

  const ready: PluginHostReadyMessage = {
    v: 1,
    event: "ready",
    pid: process.pid,
    instance_id: bootstrap.instance_id,
    safe_mode: bootstrap.safe_mode,
  };
  process.stdout.write(`${JSON.stringify(ready)}\n`);
}

main().catch((err) => {
  const msg = err instanceof Error ? err.stack ?? err.message : String(err);
  process.stderr.write(`[plugin-host] fatal startup error: ${msg}\n`);
  process.exit(1);
});
