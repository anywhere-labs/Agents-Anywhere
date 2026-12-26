/**
 * `AapStdioPluginService` (`"aapStdioRuntime"`): pre-installed support Cordis service
 * inside the isolated Agent Plugin Host for launching stdio AAP binaries (custom agents
 * or third-party adapters wrapping non-JS executables).
 */

import { spawn, type ChildProcess } from "node:child_process";
import readline from "node:readline";

import { Context, Service } from "cordis";
import { AapError, connectStdio } from "@anywhere-labs/aap";
import { killChildProcessTree, resolveWindowsSpawnCommand } from "@anywhere-labs/aap/adapters";

import type { AgentHandle, AgentRuntimeLaunchContext } from "../../plugin-sdk/index.js";
import { aapClientToHandler } from "../../runtime/agents/drivers/registry.js";

export class AapStdioPluginService extends Service {
  static readonly name = "aapStdioRuntime";
  static readonly inject = [] as const;

  constructor(ctx: Context) {
    super(ctx, "aapStdioRuntime");
  }

  async launch(
    launchCtx: AgentRuntimeLaunchContext,
    opts?: { command?: string; defaultArgs?: readonly string[] },
  ): Promise<AgentHandle> {
    const cmd = launchCtx.command?.trim() || opts?.command?.trim();
    if (!cmd) {
      throw new AapError("invalid_argument", `No executable configured for stdio AAP agent "${launchCtx.agentId}"`);
    }
    const args = [...(opts?.defaultArgs ?? []), ...launchCtx.args];
    const resolvedSpawn = resolveWindowsSpawnCommand(cmd, args, { env: launchCtx.env });
    const child: ChildProcess = spawn(resolvedSpawn.command, resolvedSpawn.args, {
      cwd: launchCtx.defaultCwd,
      env: launchCtx.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      ...(resolvedSpawn.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });

    if (!child.stdin || !child.stdout || !child.stderr) {
      killChildProcessTree(child, { signal: "SIGTERM" });
      throw new AapError("internal", `Could not open stdio for ${cmd}`);
    }

    const stderrReader = readline.createInterface({ input: child.stderr });
    stderrReader.on("line", launchCtx.onStderr);

    const onAbort = () => {
      killChildProcessTree(child, { signal: "SIGTERM" });
    };
    launchCtx.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      await new Promise<void>((resolve, reject) => {
        child.once("spawn", () => resolve());
        child.once("error", (err) => reject(err));
      });
    } catch (err) {
      stderrReader.close();
      killChildProcessTree(child, { signal: "SIGTERM" });
      throw err;
    } finally {
      launchCtx.signal?.removeEventListener("abort", onAbort);
    }

    if (launchCtx.signal?.aborted) {
      stderrReader.close();
      killChildProcessTree(child, { signal: "SIGTERM" });
      throw new AapError("cancelled", `agent ${launchCtx.agentId} startup was cancelled`);
    }

    const client = connectStdio({ input: child.stdout, output: child.stdin });
    const exitCallbacks = new Set<(reason: string) => void>();
    let exited = false;
    child.once("exit", (code, exitSignal) => {
      exited = true;
      stderrReader.close();
      for (const cb of exitCallbacks) {
        cb(`the agent process exited (${exitSignal ?? `code ${code ?? "?"}`})`);
      }
    });

    return {
      handler: aapClientToHandler(client),
      protocolVersion: null,
      close: async () => {
        stderrReader.close();
        await client.close().catch(() => undefined);
        if (!exited) {
          killChildProcessTree(child, { signal: "SIGTERM" });
          await new Promise<void>((resolve) => {
            const t = setTimeout(() => {
              killChildProcessTree(child, { signal: "SIGKILL" });
              resolve();
            }, 3_000);
            t.unref?.();
            child.once("exit", () => {
              clearTimeout(t);
              resolve();
            });
          });
        }
      },
      onExit: (cb) => {
        if (exited) queueMicrotask(() => cb("the agent process exited"));
        else exitCallbacks.add(cb);
        return () => exitCallbacks.delete(cb);
      },
    };
  }
}

declare module "cordis" {
  interface Context {
    aapStdioRuntime: AapStdioPluginService;
  }
}
