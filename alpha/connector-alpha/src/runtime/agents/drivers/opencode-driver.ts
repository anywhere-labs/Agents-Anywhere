/**
 * `OpenCodeDriverPlugin` (priority 100): native OpenCode V2 (HTTP+SSE) transport for
 * `spec.native === "opencode"`, falling back to the generic ACP adapter when the native
 * transport cannot be established.
 *
 * The ACP fallback lives inside this driver because the registry resolves only the single
 * highest-priority matching driver (no cross-driver fallback chain).
 */

import { AapError } from "@anywhere-labs/aap";

import type { AgentLaunchSpec } from "../agent-catalog.js";
import {
  OpenCodeAgentAdapter,
  redactSecrets,
  type OpenCodeAgentAdapterOptions,
} from "../opencode/index.js";
import { launchAcpAdapter } from "./acp-launch.js";
import { createExitChannel, defineAgentDriverPlugin } from "./registry.js";
import type { AgentDriverLaunchContext, AgentHandle } from "./types.js";

export interface OpenCodeDriverDeps {
  /** Test seam: override the native OpenCode adapter connector. */
  readonly connectNative?: (options: OpenCodeAgentAdapterOptions) => Promise<OpenCodeAgentAdapter>;
  /** Test seam: observe / override the ACP fallback launch. */
  readonly launchAcp?: (input: AgentDriverLaunchContext, spec: AgentLaunchSpec) => Promise<AgentHandle>;
}

/** `onStderr` notice emitted when native connect fails and the ACP fallback takes over. */
export function openCodeFallbackNotice(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const detail = redactSecrets(raw).replace(/\s+/gu, " ").trim().slice(0, 300);
  return `[opencode] native transport unavailable, falling back to ACP: ${detail || "unknown error"}`;
}

export const OpenCodeDriverPlugin = defineAgentDriverPlugin<OpenCodeDriverDeps | undefined>(
  "agent-driver:opencode",
  (deps) => ({
    id: "opencode",
    priority: 100,
    matches: (spec) => spec.native === "opencode",
    async launch(input) {
      const { spec, title, defaultCwd, env, onStderr, signal } = input;
      const exit = createExitChannel();
      try {
        // Never forward `spec.args` (["acp"]) to `opencode serve`; connect pins its own args.
        const adapter = await (deps?.connectNative ?? OpenCodeAgentAdapter.connect)({
          agentId: spec.agentId,
          agentTitle: title,
          ...(spec.command ? { command: spec.command } : {}),
          defaultCwd,
          env,
          onStderr,
          ...(signal ? { signal } : {}),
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
      } catch (err) {
        if (signal?.aborted || (err instanceof AapError && err.code === "cancelled")) throw err;
        onStderr(openCodeFallbackNotice(err));
        const acpSpec: AgentLaunchSpec = {
          ...spec,
          args: spec.args.length > 0 ? spec.args : ["acp"],
        };
        const launchAcp = deps?.launchAcp ?? ((i, s) => launchAcpAdapter({ ...i, spec: s }));
        return launchAcp({ ...input, env }, acpSpec);
      }
    },
  }),
);
