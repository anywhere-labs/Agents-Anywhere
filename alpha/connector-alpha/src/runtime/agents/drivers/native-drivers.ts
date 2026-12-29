/**
 * Built-in native Agent Driver Plugins (priority 100):
 *  - `AgyDriverPlugin`       (Antigravity ACP / Connect RPC native)
 *  - `ClaudeDriverPlugin`    (Claude Code SDK)
 *  - `CodexDriverPlugin`     (Codex CLI + optional Codex desktop bridge)
 *  - `PiDriverPlugin`        (Pi Coding Agent)
 *  - `DshDriverPlugin`       (DeepSeek Harness bridge + custom cold-start timeout)
 *  - `WorkBuddyDriverPlugin` (WorkBuddy native IPC)
 */

import { AapError } from "@anywhere-labs/aap";
import { AgyAgentAdapter } from "@anywhere-labs/aap-adapter-agy";
import { ClaudeAgentAdapter } from "@anywhere-labs/aap-adapter-claude";
import { CodexAdapter } from "@anywhere-labs/aap-adapter-codex";
import { PiAgentAdapter } from "@anywhere-labs/aap-adapter-pi";

import { findExecutable } from "../../../common/executable.js";
import { resolveAgyPluginDirectory, resolveStandaloneNodeExecutable } from "../agy-native-manager.js";
import { resolveCodexStoreCommand } from "../codex-store.js";
import type { CodexBridgeManager } from "../codex-bridge-manager.js";
import {
  DshAgentAdapter,
  resolveDshStartupTimeoutMs,
  resolveEffectiveDshBridgeHome,
} from "../dsh-bridge.js";
import { WorkBuddyAgentAdapter } from "../workbuddy/index.js";
import {
  createExitChannel,
  defineAgentDriverPlugin,
  resolveAgyDesktopIntegration,
  resolveAgyTransport,
  resolveClaudeExecutableForSpec,
} from "./registry.js";
import type { BuiltinAgentDriverDeps } from "./types.js";

export const AgyDriverPlugin = defineAgentDriverPlugin<void>("agent-driver:agy", () => ({
  id: "agy",
  priority: 100,
  matches: (spec) => spec.native === "agy",
  async launch({ spec, title, defaultCwd, env, onStderr, signal }) {
    const exit = createExitChannel();
    const transport = resolveAgyTransport(env, spec.agyTransport);
    const desktopIntegration = resolveAgyDesktopIntegration(env);
    const standaloneNode = transport === "native" ? resolveStandaloneNodeExecutable(env) : null;
    const adapter = await AgyAgentAdapter.connect({
      agentId: spec.agentId,
      agentTitle: title,
      agyCommand: spec.command,
      acpArgs: spec.args,
      transport,
      ...(transport === "native"
        ? {
            native: {
              pluginDirectory: resolveAgyPluginDirectory(env),
              ...(standaloneNode ? { node: standaloneNode } : {}),
              desktopIntegration,
              idleMs: 60_000,
            },
          }
        : {}),
      defaultCwd,
      ...(spec.agyAppDataDir ? { createAppDataDir: spec.agyAppDataDir } : {}),
      env,
      onStderr,
      onExit: exit.fire,
    });
    if (signal?.aborted) {
      await adapter.close().catch(() => undefined);
      throw new AapError("cancelled", `agent ${spec.agentId} startup was cancelled`);
    }
    return {
      handler: adapter,
      protocolVersion: null,
      setCreateAppDataDir: (dir) => adapter.setCreateAppDataDir(dir),
      close: () => adapter.close(),
      onExit: exit.onExit,
    };
  },
}));

export const ClaudeDriverPlugin = defineAgentDriverPlugin<
  Pick<BuiltinAgentDriverDeps, "findExecutable"> | undefined
>("agent-driver:claude", (deps) => ({
  id: "claude",
  priority: 100,
  matches: (spec) => spec.native === "claude",
  async launch({ spec, title, defaultCwd, env, onStderr, signal }) {
    // Claude Code runs per session inside the SDK, so there is no long-lived child to watch.
    const claudeExecutable = resolveClaudeExecutableForSpec(spec, env, {
      ...(deps?.findExecutable ? { findExecutable: deps.findExecutable } : {}),
    });
    if (!claudeExecutable) {
      throw new AapError(
        "not_found",
        "Claude Code CLI was not found on this device. Install Claude Code or configure its executable path in Agent settings.",
      );
    }
    const adapter = await ClaudeAgentAdapter.connect({
      agentId: spec.agentId,
      agentTitle: title,
      claudeExecutable,
      defaultCwd,
      env,
      onStderr,
    });
    if (signal?.aborted) {
      await adapter.close().catch(() => undefined);
      throw new AapError("cancelled", `agent ${spec.agentId} startup was cancelled`);
    }
    return {
      handler: adapter,
      protocolVersion: null,
      close: () => adapter.close(),
      onExit: () => () => undefined,
    };
  },
}));

export const CodexDriverPlugin = defineAgentDriverPlugin<
  Pick<
    BuiltinAgentDriverDeps,
    "forkParent" | "hasInteractionReceipt" | "shouldAutoTitle" | "codexBridgeManager"
  > | undefined
>("agent-driver:codex", (deps) => ({
  id: "codex",
  priority: 100,
  matches: (spec) => spec.native === "codex",
  async launch({ spec, title, defaultCwd, env, onStderr, signal }) {
    const exit = createExitChannel();
    const configured =
      spec.env.CODEX_PATH ?? (spec.command && spec.command !== "codex" ? spec.command : undefined);
    const codexExecutable = configured ? await resolveCodexStoreCommand(configured) : configured;
    let desktopOptions:
      | { endpoint: () => ReturnType<CodexBridgeManager["readLiveEndpoint"]>; idleMs: number }
      | undefined;
    if (spec.codexDesktopBridge && deps?.codexBridgeManager) {
      const mgr = deps.codexBridgeManager;
      desktopOptions = { endpoint: () => mgr.readLiveEndpoint({ env }), idleMs: 60_000 };
    }
    const adapter = await CodexAdapter.connect({
      agentId: spec.agentId,
      agentTitle: title,
      forkParent: (sessionId) => deps?.forkParent?.(spec.agentId, sessionId),
      hasInteractionReceipt: (sessionId, id) =>
        deps?.hasInteractionReceipt?.(spec.agentId, sessionId, id) ?? false,
      shouldAutoTitle: (sessionId) => deps?.shouldAutoTitle?.(spec.agentId, sessionId) ?? false,
      ...(codexExecutable ? { codexExecutable } : {}),
      ...(spec.args.length > 0 ? { codexArgs: spec.args } : {}),
      ...(desktopOptions ? { desktop: desktopOptions } : {}),
      defaultCwd,
      env,
      onStderr,
      onExit: exit.fire,
    });
    if (signal?.aborted) {
      await adapter.close().catch(() => undefined);
      throw new AapError("cancelled", `agent ${spec.agentId} startup was cancelled`);
    }
    return {
      handler: adapter,
      protocolVersion: null,
      close: () => adapter.close(),
      onExit: exit.onExit,
    };
  },
}));

export const PiDriverPlugin = defineAgentDriverPlugin<
  Pick<BuiltinAgentDriverDeps, "findExecutable" | "shouldAutoTitle"> | undefined
>("agent-driver:pi", (deps) => ({
  id: "pi",
  priority: 100,
  matches: (spec) => spec.native === "pi",
  async launch({ spec, title, defaultCwd, env, initialCatalog, onStderr, signal }) {
    const exit = createExitChannel();
    const piExecutable =
      spec.env.PI_EXECUTABLE?.trim() ||
      (spec.command && spec.command !== "pi" ? spec.command : undefined) ||
      (deps?.findExecutable ?? findExecutable)(["pi"], {
        folders: ["%PI_CODING_AGENT_DIR%/bin", "~/.pi/agent/bin"],
        env,
      }) ||
      "pi";
    const adapter = await PiAgentAdapter.connect({
      agentId: spec.agentId,
      agentTitle: title,
      piExecutable,
      ...(spec.args.length > 0 ? { piArgs: spec.args } : {}),
      defaultCwd,
      env,
      ...(initialCatalog ? { initialCatalog } : {}),
      shouldAutoTitle: (sessionId) => deps?.shouldAutoTitle?.(spec.agentId, sessionId) ?? false,
      onStderr,
      onExit: exit.fire,
    });
    if (signal?.aborted) {
      await adapter.close().catch(() => undefined);
      throw new AapError("cancelled", `agent ${spec.agentId} startup was cancelled`);
    }
    return {
      handler: adapter,
      protocolVersion: null,
      close: () => adapter.close(),
      onExit: exit.onExit,
    };
  },
}));

export const DshDriverPlugin = defineAgentDriverPlugin<void>("agent-driver:dsh", () => ({
  id: "dsh",
  priority: 100,
  matches: (spec) => spec.native === "dsh",
  resolveStartupTimeoutMs(spec, defaultMs, env) {
    return resolveDshStartupTimeoutMs(
      resolveEffectiveDshBridgeHome({ args: spec.args, env }),
      defaultMs,
      spec.args,
    );
  },
  async launch({ spec, title, defaultCwd, env, dshAutoStart, onStderr, signal }) {
    const exit = createExitChannel();
    const adapter = await DshAgentAdapter.connect({
      agentId: spec.agentId,
      agentTitle: title,
      command: spec.command,
      args: spec.args,
      defaultCwd,
      env,
      ...(dshAutoStart !== undefined ? { autoStart: dshAutoStart } : {}),
      ...(signal ? { signal } : {}),
      onStderr,
      onExit: exit.fire,
    });
    if (signal?.aborted) {
      await adapter.close().catch(() => undefined);
      throw new AapError("cancelled", `agent ${spec.agentId} startup was cancelled`);
    }
    return {
      handler: adapter,
      protocolVersion: null,
      close: () => adapter.close(),
      onExit: exit.onExit,
    };
  },
}));

export const WorkBuddyDriverPlugin = defineAgentDriverPlugin<void>(
  "agent-driver:workbuddy",
  () => ({
    id: "workbuddy",
    priority: 100,
    matches: (spec) => spec.native === "workbuddy",
    async launch({ spec, title, defaultCwd, env, onStderr, signal }) {
      const exit = createExitChannel();
      const adapter = await WorkBuddyAgentAdapter.connect(
        {
          agentId: spec.agentId,
          agentTitle: title,
          command: spec.command,
          defaultCwd,
          env,
          onStderr,
          onExit: exit.fire,
        },
        signal,
      );
      if (signal?.aborted) {
        await adapter.close().catch(() => undefined);
        throw new AapError("cancelled", `agent ${spec.agentId} startup was cancelled`);
      }
      return {
        handler: adapter,
        protocolVersion: null,
        close: () => adapter.close(),
        onExit: exit.onExit,
      };
    },
  }),
);
