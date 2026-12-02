import {
  MeshCallError,
  mutates,
  query,
  service,
  z,
  type DuplexChannel,
  type RpcContext,
} from "meshcall";

import { mcpForbiddenError, notControllerError, type CallerIdentity } from "../common/caller.js";
import {
  TerminalError,
  TerminalManager,
  type AttachMode,
  type TerminalOwner,
} from "../runtime/terminal/terminal-manager.js";
import type { StateDb } from "../storage/state-db.js";

const DimensionSchema = z.number().int().min(1).max(1000);
const GenerationSchema = z.number().int().nonnegative();
const SeqSchema = z.number().int().nonnegative();

export const TerminalModeSchema = z.enum(["pty", "pipe"]);
export const TerminalOwnerSchema = z.enum(["user", "agent"]);
export const AttachModeSchema = z.enum(["view", "control"]);
export const RejectReasonSchema = z.enum(["not_controller", "stale_generation", "agent_owned"]);

export const TerminalCursorSchema = z
  .object({
    x: z.number().int().nonnegative(),
    y: z.number().int().nonnegative(),
  })
  .meta({ id: "TerminalCursor" });

export const TerminalModesSchema = z
  .object({
    mouse_tracking: z.enum(["none", "x10", "vt200", "drag", "any"]),
    bracketed_paste: z.boolean(),
    application_cursor_keys: z.boolean(),
  })
  .meta({ id: "TerminalModes" });

export const TerminalInfoSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    cwd: z.string(),
    shell: z.string(),
    cols: DimensionSchema,
    rows: DimensionSchema,
    created_at: z.string(),
    running: z.boolean(),
    exit_code: z.number().int().nullable(),
    signal: z.string().nullable(),
    exited_at: z.string().nullable(),
    pid: z.number().int().nullable(),
    mode: TerminalModeSchema,
    owner: TerminalOwnerSchema,
    controller_id: z.string().nullable(),
    controller_label: z.string().nullable(),
    controller_connected: z.boolean(),
    generation: GenerationSchema,
    viewers: z.number().int().nonnegative(),
  })
  .meta({ id: "TerminalInfo" });

export const TerminalListResponseSchema = z
  .object({
    terminals: z.array(TerminalInfoSchema),
  })
  .meta({ id: "TerminalListResponse" });

export const TerminalCloseResponseSchema = z
  .object({
    terminal_id: z.string(),
    closed: z.boolean(),
  })
  .meta({ id: "TerminalCloseResponse" });

export const TerminalInputFrameSchema = z
  .discriminatedUnion("type", [
    z.object({
      type: z.literal("input"),
      data: z.string(),
      generation: GenerationSchema,
    }),
    z.object({
      type: z.literal("resize"),
      cols: DimensionSchema,
      rows: DimensionSchema,
      generation: GenerationSchema,
    }),
    z.object({
      type: z.literal("claim"),
      cols: DimensionSchema.optional(),
      rows: DimensionSchema.optional(),
      keep_size: z.boolean().optional(),
    }),
    z.object({
      type: z.literal("release"),
    }),
  ])
  .meta({ id: "TerminalInputFrame" });

export const TerminalOutputFrameSchema = z
  .discriminatedUnion("type", [
    z.object({
      type: z.literal("snapshot"),
      seq: SeqSchema,
      data: z.string(),
      cols: DimensionSchema,
      rows: DimensionSchema,
      cursor: TerminalCursorSchema,
      alt_screen: z.boolean(),
      modes: TerminalModesSchema,
    }),
    z.object({
      type: z.literal("output"),
      seq: SeqSchema,
      data: z.string(),
    }),
    z.object({
      type: z.literal("control"),
      generation: GenerationSchema,
      controller_id: z.string().nullable(),
      controller_label: z.string().nullable(),
      controller_connected: z.boolean(),
      you: z.boolean(),
      cols: DimensionSchema,
      rows: DimensionSchema,
    }),
    z.object({
      type: z.literal("rejected"),
      reason: RejectReasonSchema,
      generation: GenerationSchema,
    }),
    z.object({
      type: z.literal("exit"),
      exit_code: z.number().int().nullable(),
      signal: z.string().nullable().optional(),
    }),
  ])
  .meta({ id: "TerminalOutputFrame" });

export type TerminalInputFrame = z.output<typeof TerminalInputFrameSchema>;
export type TerminalOutputFrame = z.input<typeof TerminalOutputFrameSchema>;

export interface TerminalsServiceOptions {
  terminals: TerminalManager;
  stateDb?: StateDb;
  resolveCaller?: (ctx: RpcContext) => CallerIdentity;
}

function defaultResolveCaller(ctx: RpcContext): CallerIdentity {
  if (ctx.e2e?.peerKey) {
    return {
      surface: "remote",
      kind: "remote_e2e_client",
      clientId: `e2e:${ctx.e2e.peerKey}`,
      e2ePeerKey: ctx.e2e.peerKey,
      ...(ctx.tunnel ? { tunnelId: ctx.tunnel.id, tunnelSealed: ctx.tunnel.sealed } : {}),
      ...(ctx.tokenPrincipal ? { tokenPrincipal: ctx.tokenPrincipal } : {}),
    };
  }
  const principal = ctx.tunnel?.principal || ctx.tokenPrincipal || undefined;
  if (principal) {
    return {
      surface: ctx.tunnel ? "remote" : "local",
      kind: ctx.tunnel ? "remote_plain_client" : "local_client",
      clientId: `principal:${principal}`,
      ...(ctx.tunnel ? { tunnelId: ctx.tunnel.id, tunnelSealed: ctx.tunnel.sealed } : {}),
      tokenPrincipal: principal,
    };
  }
  return {
    surface: "local",
    kind: "local_client",
    clientId: "local:default",
  };
}

function toTerminalRpcError(err: unknown): MeshCallError {
  if (err instanceof MeshCallError) {
    return err;
  }
  if (err instanceof TerminalError) {
    switch (err.code) {
      case "terminal_not_found":
        return new MeshCallError("not_found", err.message, {
          retryable: false,
          details: { reason: err.code },
        });
      case "not_controller":
        return notControllerError(err.controllerId);
      case "agent_owned":
      case "terminal_not_running":
      case "terminal_manager_closed":
        return new MeshCallError("failed_precondition", err.message, {
          retryable: false,
          details: { reason: err.code },
        });
      case "terminal_limit_reached":
        return new MeshCallError("resource_exhausted", err.message, {
          retryable: false,
          details: { reason: err.code },
        });
      case "spawn_failed":
        return new MeshCallError("unavailable", err.message, {
          retryable: false,
          details: { reason: err.code },
        });
      case "invalid_argument":
      default:
        return new MeshCallError("invalid_argument", err.message, {
          retryable: false,
          details: { reason: err.code },
        });
    }
  }
  throw err;
}

@service("aa.v3.Terminals", {
  targeted: true,
  description:
    "Interactive PTY/pipe terminal management with single-controller semantics, headless screen snapshots, and resume_seq catch-up.",
})
export class TerminalsService {
  private readonly terminals: TerminalManager;
  private readonly stateDb?: StateDb;
  private readonly resolveCaller: (ctx: RpcContext) => CallerIdentity;

  constructor(options: TerminalsServiceOptions | TerminalManager) {
    if (options instanceof TerminalManager) {
      this.terminals = options;
      this.resolveCaller = defaultResolveCaller;
    } else {
      this.terminals = options.terminals;
      this.stateDb = options.stateDb;
      this.resolveCaller = options.resolveCaller ?? defaultResolveCaller;
    }
  }

  private assertAllowed(ctx: RpcContext): CallerIdentity {
    const caller = this.resolveCaller(ctx);
    if (caller.kind === "mcp" || caller.kind === "control_plane") {
      throw mcpForbiddenError("aa.v3.Terminals");
    }
    return caller;
  }

  private resolveDisplayLabel(caller: CallerIdentity, requestedLabel?: string): string {
    if (caller.e2ePeerKey) {
      const activeProfileId = this.stateDb?.getActiveProfileId();
      const paired = activeProfileId
        ? this.stateDb?.getPairedClient(activeProfileId, caller.e2ePeerKey)
        : null;
      return paired?.clientLabel ?? caller.label ?? `Client ${caller.e2ePeerKey.slice(0, 8)}`;
    }
    return requestedLabel?.trim() || caller.label || caller.clientId;
  }

  @query({
    description: "List all active and recently exited terminals hosted on this device.",
    output: TerminalListResponseSchema,
  })
  async list(ctx: RpcContext) {
    this.assertAllowed(ctx);
    return { terminals: this.terminals.list() };
  }

  @mutates({
    description:
      "Create and launch a new terminal session on this device using PTY when available or pipe fallback. `shell` is the program to run (default: the login shell); `args` replaces its arguments.",
    input: {
      cwd: z.string().optional(),
      cols: DimensionSchema.optional(),
      rows: DimensionSchema.optional(),
      shell: z.string().min(1).optional(),
      env: z.record(z.string(), z.string()).optional(),
      title: z.string().max(120).optional(),
      owner: TerminalOwnerSchema.optional(),
      args: z.array(z.string()).max(64).optional(),
    },
    output: TerminalInfoSchema,
  })
  async create(
    cwd: string | undefined,
    cols: number | undefined,
    rows: number | undefined,
    shell: string | undefined,
    env: Record<string, string> | undefined,
    title: string | undefined,
    owner: TerminalOwner | undefined,
    args: string[] | undefined,
    ctx: RpcContext,
  ) {
    this.assertAllowed(ctx);
    try {
      return await this.terminals.create({
        ...(args !== undefined ? { args } : {}),
        ...(cwd !== undefined ? { cwd } : {}),
        ...(cols !== undefined ? { cols } : {}),
        ...(rows !== undefined ? { rows } : {}),
        ...(shell !== undefined ? { shell } : {}),
        ...(env !== undefined ? { env } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(owner !== undefined ? { owner } : {}),
      });
    } catch (err) {
      throw toTerminalRpcError(err);
    }
  }

  @mutates({
    description:
      "Resize a terminal if the caller matches the active controller identity (including during its disconnect grace window).",
    idempotent: true,
    input: {
      terminal_id: z.string().min(1),
      cols: DimensionSchema,
      rows: DimensionSchema,
    },
    output: TerminalInfoSchema,
  })
  async resize(terminal_id: string, cols: number, rows: number, ctx: RpcContext) {
    const caller = this.assertAllowed(ctx);
    try {
      return this.terminals.resize(terminal_id, cols, rows, { clientId: caller.clientId });
    } catch (err) {
      throw toTerminalRpcError(err);
    }
  }

  @mutates({
    description: "Terminate a terminal session, its process tree, and remove it from tracking.",
    destructive: true,
    input: {
      terminal_id: z.string().min(1),
    },
    output: TerminalCloseResponseSchema,
  })
  async close(terminal_id: string, ctx: RpcContext) {
    this.assertAllowed(ctx);
    try {
      await this.terminals.close(terminal_id);
      return { terminal_id, closed: true };
    } catch (err) {
      throw toTerminalRpcError(err);
    }
  }

  @mutates({
    description:
      "Attach to a terminal over a bidirectional stream: receives snapshot or resume_seq delta output, control updates, and exit events while sending input, resize, claim, and release frames.",
    reason:
      "Interactive terminal I/O requires concurrent low-latency interleaving of client keystrokes/control frames and live PTY output within a single stream.",
    destructive: false,
    input: {
      terminal_id: z.string().min(1),
      mode: AttachModeSchema.optional(),
      cols: DimensionSchema.optional(),
      rows: DimensionSchema.optional(),
      resume_seq: SeqSchema.optional(),
      label: z.string().max(80).optional(),
    },
    streamInput: TerminalInputFrameSchema,
    streamOutput: TerminalOutputFrameSchema,
  })
  async attach(
    terminal_id: string,
    mode: AttachMode | undefined,
    cols: number | undefined,
    rows: number | undefined,
    resume_seq: number | undefined,
    label: string | undefined,
    channel: DuplexChannel<TerminalInputFrame, TerminalOutputFrame>,
    ctx: RpcContext,
  ): Promise<void> {
    const caller = this.assertAllowed(ctx);
    const displayLabel = this.resolveDisplayLabel(caller, label);

    let attachment: ReturnType<TerminalManager["attach"]>;
    try {
      attachment = this.terminals.attach(terminal_id, {
        clientId: caller.clientId,
        label: displayLabel,
        mode: mode ?? "view",
        ...(cols !== undefined ? { cols } : {}),
        ...(rows !== undefined ? { rows } : {}),
        ...(resume_seq !== undefined ? { resumeSeq: resume_seq } : {}),
        signal: ctx.signal,
      });
    } catch (err) {
      throw toTerminalRpcError(err);
    }

    const inboundTask = (async () => {
      try {
        for await (const frame of channel) {
          if (ctx.signal.aborted || attachment.done) break;
          switch (frame.type) {
            case "input":
              await attachment.input(frame.data, frame.generation);
              break;
            case "resize":
              attachment.resize(frame.cols, frame.rows, frame.generation);
              break;
            case "claim":
              attachment.claim({
                ...(frame.cols !== undefined ? { cols: frame.cols } : {}),
                ...(frame.rows !== undefined ? { rows: frame.rows } : {}),
                ...(frame.keep_size !== undefined ? { keepSize: frame.keep_size } : {}),
              });
              break;
            case "release":
              attachment.release();
              break;
          }
        }
      } catch {
        // Client closed or aborted inbound stream; outbound cleanup runs below.
      }
    })();

    try {
      for await (const event of attachment) {
        if (ctx.signal.aborted) break;
        await channel.send(event);
      }
    } catch {
      // Outbound send failed (client disconnected).
    } finally {
      attachment.close();
    }

    void inboundTask;
  }
}
