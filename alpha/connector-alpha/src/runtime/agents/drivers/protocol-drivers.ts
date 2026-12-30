/**
 * Built-in generic protocol Agent Driver Plugins + composite bundle:
 *  - `AcpDriverPlugin`      (priority 50, generic ACP v1/v2 over JSON-RPC stdio)
 *  - `StdioAapDriverPlugin` (priority 10, fallback for custom native AAP binaries)
 *  - `BuiltinAgentDriversPlugin` (mounts all 8 built-in drivers as child Fibers)
 */

import { spawn, type ChildProcess } from "node:child_process";
import readline from "node:readline";

import type { Context } from "cordis";
import { AapError, connectStdio } from "@anywhere-labs/aap";
import { killChildProcessTree, resolveWindowsSpawnCommand } from "@anywhere-labs/aap/adapters";
import { AcpAgentAdapter, AcpJsonRpcConnection } from "@anywhere-labs/aap-adapter-acp";

import {
  AgyDriverPlugin,
  ClaudeDriverPlugin,
  CodexDriverPlugin,
  DshDriverPlugin,
  PiDriverPlugin,
  WorkBuddyDriverPlugin,
} from "./native-drivers.js";
import { withAcpSessionFreshness } from "../acp-session-freshness.js";
import { aapClientToHandler, defineAgentDriverPlugin } from "./registry.js";
import type { BuiltinAgentDriverDeps } from "./types.js";

export const AcpDriverPlugin = defineAgentDriverPlugin<void>("agent-driver:acp", () => ({
  id: "acp",
  priority: 50,
  matches: (spec) => !spec.native && spec.protocol === "acp",
  async launch({ spec, title, defaultCwd, env, initialCatalog, onStderr, signal }) {
    const rpc = AcpJsonRpcConnection.spawn(spec.command, spec.args, {
      cwd: defaultCwd,
      env,
      onStderr,
    });
    const onStartAbort = () => {
      void rpc.close().catch(() => undefined);
    };
    signal?.addEventListener("abort", onStartAbort, { once: true });
    let adapter: AcpAgentAdapter;
    try {
      adapter = await AcpAgentAdapter.connect(rpc, {
        agentId: spec.agentId,
        agentTitle: title,
        defaultCwd,
        preferredVersion: spec.acpPreferredVersion ?? "auto",
        strictHardGate: spec.acpAllowNoSessionList !== true,
        ...(initialCatalog ? { initialCatalog } : {}),
      });
    } catch (err) {
      await rpc.close().catch(() => undefined);
      throw err;
    } finally {
      signal?.removeEventListener("abort", onStartAbort);
    }
    if (signal?.aborted) {
      await adapter.close().catch(() => undefined);
      throw new AapError("cancelled", `agent ${spec.agentId} startup was cancelled`);
    }
    const handler = withAcpSessionFreshness(adapter, {
      ...(spec.sessionTranscriptDirs ? { transcriptDirs: spec.sessionTranscriptDirs } : {}),
    });
    return {
      handler,
      protocolVersion: adapter.negotiatedProtocolVersion,
      close: () => adapter.close(),
      onExit: (cb) => rpc.onClose(() => cb("the agent process exited")),
    };
  },
}));

export const StdioAapDriverPlugin = defineAgentDriverPlugin<void>(
  "agent-driver:aap-stdio",
  () => ({
    id: "aap-stdio",
    priority: 10,
    matches: () => true,
    async launch({ spec, defaultCwd, env, onStderr, signal }) {
      const resolvedSpawn = resolveWindowsSpawnCommand(spec.command, spec.args, { env });
      const child: ChildProcess = spawn(resolvedSpawn.command, resolvedSpawn.args, {
        cwd: defaultCwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        ...(resolvedSpawn.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });
      if (!child.stdin || !child.stdout || !child.stderr) {
        killChildProcessTree(child, { signal: "SIGTERM" });
        throw new AapError("internal", `could not open stdio of ${spec.command}`);
      }
      const stderrReader = readline.createInterface({ input: child.stderr });
      stderrReader.on("line", onStderr);
      const onSpawnAbort = () => {
        killChildProcessTree(child, { signal: "SIGTERM" });
      };
      signal?.addEventListener("abort", onSpawnAbort, { once: true });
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
        signal?.removeEventListener("abort", onSpawnAbort);
      }
      if (signal?.aborted) {
        stderrReader.close();
        killChildProcessTree(child, { signal: "SIGTERM" });
        throw new AapError("cancelled", `agent ${spec.agentId} startup was cancelled`);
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
              }, 3000);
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
    },
  }),
);

/**
 * Composite Cordis plugin mounting all 8 built-in Agent drivers onto `ctx.agentDrivers`.
 * Each driver runs in its own child Fiber so individual backends can be inspected,
 * replaced via `ctx[Context.components].replace(...)`, or overridden by higher-priority plugins.
 */
export const BuiltinAgentDriversPlugin = {
  name: "builtin-agent-drivers",
  inject: ["agentDrivers"] as const,
  async apply(ctx: Context, deps: BuiltinAgentDriverDeps = {}) {
    await Promise.all([
      ctx.use(AgyDriverPlugin),
      ctx.use(ClaudeDriverPlugin, deps),
      ctx.use(CodexDriverPlugin, deps),
      ctx.use(PiDriverPlugin, deps),
      ctx.use(DshDriverPlugin),
      ctx.use(WorkBuddyDriverPlugin),
      ctx.use(AcpDriverPlugin),
      ctx.use(StdioAapDriverPlugin),
    ]);
  },
};
