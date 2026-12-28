/**
 * Generic ACP launch helper: spawns the agent binary over JSON-RPC stdio and connects the
 * `@anywhere-labs/aap-adapter-acp` adapter.
 *
 * Shared by `AcpDriverPlugin` (generic ACP driver) and native drivers that fall back to ACP
 * (e.g. `OpenCodeDriverPlugin`) when their native transport is unavailable.
 */

import { AapError } from "@anywhere-labs/aap";
import { AcpAgentAdapter, AcpJsonRpcConnection } from "@anywhere-labs/aap-adapter-acp";

import type { AgentDriverLaunchContext, AgentHandle } from "./types.js";

export async function launchAcpAdapter(input: AgentDriverLaunchContext): Promise<AgentHandle> {
  const { spec, title, defaultCwd, env, initialCatalog, onStderr, signal } = input;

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
      strictHardGate: true,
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
  return {
    handler: adapter,
    protocolVersion: adapter.negotiatedProtocolVersion,
    close: () => adapter.close(),
    onExit: (cb) => rpc.onClose(() => cb("the agent process exited")),
  };
}
