/**
 * `anywhere-cli service <install|uninstall|status|start|stop|restart>`: keeps the Connector running in the background,
 * started at boot by the OS service manager. Linux (systemd) only for now; other platforms report `unsupported_platform`.
 */

import { realpathSync } from "node:fs";
import path from "node:path";
import type { Writable } from "node:stream";

import { EXIT_ALREADY_RUNNING, EXIT_ERROR, EXIT_OK, EXIT_USAGE } from "../../common/caller.js";
import {
  ServiceError,
  type InstallResult,
  type LinuxServiceRuntime,
  type ServiceStatus,
  type UninstallResult,
} from "./linux-service.js";

export const SERVICE_SUBCOMMANDS = ["install", "uninstall", "status", "start", "stop", "restart"] as const;
export type ServiceSubcommand = (typeof SERVICE_SUBCOMMANDS)[number];

/** The slice of `LinuxServiceManager` the CLI needs (lets tests substitute a fake). */
export interface ServiceManagerLike {
  install(runtime: LinuxServiceRuntime, options: { replace: boolean }): Promise<InstallResult>;
  uninstall(): Promise<UninstallResult>;
  status(): Promise<ServiceStatus>;
  control(action: "start" | "stop" | "restart"): Promise<ServiceStatus>;
}

export interface ServiceCliContext {
  platform: NodeJS.Platform;
  createManager: () => ServiceManagerLike;
  resolveRuntime: () => LinuxServiceRuntime;
  stdout: Pick<Writable, "write">;
  stderr: Pick<Writable, "write">;
  json: boolean;
}

export interface ServiceCliOptions {
  sub: string | undefined;
  replace: boolean;
}

/**
 * The script systemd should run. `process.argv[1]` is the real `anywhere-cli` entry (npm `bin/anywhere-cli.mjs` or
 * `dist/src/cli.js`); when reached through the `orches` alias, point at the sibling `anywhere-cli` entry instead.
 */
export function resolveCliEntry(argv1: string | undefined): string {
  if (!argv1) throw new ServiceError("invalid_runtime", "Cannot determine the anywhere-cli entry script");
  let entry = path.resolve(argv1);
  try {
    entry = realpathSync(entry);
  } catch {
    // keep the resolved path; validateServiceRuntime reports it if missing
  }
  const base = path.basename(entry);
  if (base === "orches.mjs") return path.join(path.dirname(entry), "anywhere-cli.mjs");
  if (base === "orches-cli.js") return path.join(path.dirname(entry), "cli.js");
  return entry;
}

export function defaultServiceRuntime(env: NodeJS.ProcessEnv): LinuxServiceRuntime {
  return {
    execPath: process.execPath,
    entryPath: resolveCliEntry(process.argv[1]),
    electronRunAsNode: env.ELECTRON_RUN_AS_NODE === "1",
  };
}

export async function runServiceCli(options: ServiceCliOptions, ctx: ServiceCliContext): Promise<number> {
  const { stdout, stderr, json } = ctx;
  const sub = options.sub ?? "status";
  if (!(SERVICE_SUBCOMMANDS as readonly string[]).includes(sub)) {
    const message = `Unknown service subcommand: ${sub} (expected ${SERVICE_SUBCOMMANDS.join("|")})`;
    if (json) stdout.write(`${JSON.stringify({ ok: false, error: { code: "invalid_usage", message } })}\n`);
    else stderr.write(`Error: ${message}\n`);
    return EXIT_USAGE;
  }

  try {
    if (ctx.platform !== "linux") {
      throw new ServiceError(
        "unsupported_platform",
        "Running the Connector as a background service is only supported on Linux for now",
        {
          hint:
            ctx.platform === "darwin" || ctx.platform === "win32"
              ? "Use Agents Anywhere Desktop › Settings › Launch at Login instead."
              : undefined,
        },
      );
    }
    const manager = ctx.createManager();
    switch (sub as ServiceSubcommand) {
      case "install": {
        const result = await manager.install(ctx.resolveRuntime(), { replace: options.replace });
        if (json) stdout.write(`${JSON.stringify({ ok: true, data: result })}\n`);
        else stdout.write(formatInstall(result));
        return EXIT_OK;
      }
      case "uninstall": {
        const result = await manager.uninstall();
        if (json) stdout.write(`${JSON.stringify({ ok: true, data: result })}\n`);
        else stdout.write(result.removed ? "Connector service removed.\n" : "Connector service was not installed.\n");
        return EXIT_OK;
      }
      case "status": {
        const status = await manager.status();
        if (json) stdout.write(`${JSON.stringify({ ok: true, data: status })}\n`);
        else stdout.write(formatStatus(status));
        return EXIT_OK;
      }
      case "start":
      case "stop":
      case "restart": {
        const status = await manager.control(sub as "start" | "stop" | "restart");
        if (json) stdout.write(`${JSON.stringify({ ok: true, data: status })}\n`);
        else if (sub === "stop") stdout.write("Connector service stopped. It starts again at the next boot.\n");
        else stdout.write(`Connector service ${sub === "start" ? "started" : "restarted"} (PID ${status.main_pid ?? "?"}).\n`);
        return EXIT_OK;
      }
    }
  } catch (err) {
    if (!(err instanceof ServiceError)) throw err;
    const error = {
      code: err.code,
      message: err.message,
      ...(err.hint ? { hint: err.hint } : {}),
      ...(err.details ? { details: err.details } : {}),
    };
    if (json) stdout.write(`${JSON.stringify({ ok: false, error })}\n`);
    else {
      stderr.write(`Error [${err.code}]: ${err.message}\n`);
      if (err.hint) stderr.write(`  ${err.hint}\n`);
      const logs = err.details?.recent_logs;
      if (typeof logs === "string" && logs) stderr.write(`\nRecent service logs:\n${logs}\n`);
    }
    return err.code === "already_running" ? EXIT_ALREADY_RUNNING : EXIT_ERROR;
  }
  return EXIT_OK;
}

function formatInstall(result: InstallResult): string {
  const s = result.status;
  const lines = [
    `Connector service installed and running as ${s.user} (PID ${s.main_pid ?? "?"}).`,
    ...(result.replaced_pid !== null ? [`  Took over from the Connector that was running as PID ${result.replaced_pid}.`] : []),
    "  Starts at boot, even before anyone logs in.",
    `  Unit: ${s.unit_path}`,
    `  Logs: ${s.logs_command}`,
  ];
  return `${lines.join("\n")}\n`;
}

export function formatStatus(s: ServiceStatus): string {
  if (!s.installed) {
    const running =
      s.connector_pid !== null ? `\nA Connector is running outside the service (PID ${s.connector_pid}).` : "";
    return `Connector service is not installed. Run \`anywhere-cli service install\` to set it up.${running}\n`;
  }
  const lines = [
    `Connector service: ${s.active_state} (${s.sub_state})${s.main_pid !== null ? `, PID ${s.main_pid}` : ""}, runs as ${s.user}`,
    `Starts at boot:    ${s.enabled ? "yes" : "no (disabled)"}`,
    `Running Connector: ${
      s.connector_pid === null
        ? "none"
        : s.connector_is_service
          ? `PID ${s.connector_pid} (this service)`
          : `PID ${s.connector_pid} (started outside the service)`
    }`,
    `Unit:              ${s.unit_path}`,
    `Logs:              ${s.logs_command}`,
  ];
  if (s.stale_runtime) {
    lines.push(
      `Warning: the Node runtime or anywhere-cli recorded at install time is gone (${s.exec_path} ${s.entry_path}). ` +
        "Re-run `anywhere-cli service install` from the current installation.",
    );
  }
  return `${lines.join("\n")}\n`;
}
