import { query, service, stream, z, type RpcContext } from "meshcall";

import { mcpForbiddenError, type CallerIdentity } from "../common/caller.js";
import { LogStore, type LogEntry, type LogLevel } from "../storage/log-store.js";

export const LogLevelSchema = z.enum(["debug", "info", "warn", "error"]);

export const LogEntrySchema = z
  .object({
    seq: z.number().int().nonnegative(),
    ts: z.string(),
    level: LogLevelSchema,
    source: z.string(),
    message: z.string(),
    fields: z.record(z.string(), z.unknown()).optional(),
  })
  .meta({ id: "LogEntry" });

export const LogsListResponseSchema = z
  .object({
    entries: z.array(LogEntrySchema),
    has_more: z.boolean(),
  })
  .meta({ id: "LogsListResponse" });

export interface LogsServiceOptions {
  logStore: LogStore;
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

@service("aa.v3.Logs", {
  targeted: true,
  description:
    "Persistent rotating NDJSON diagnostic logs for this Connector device (read-only list and live watch stream).",
})
export class LogsService {
  private readonly logStore: LogStore;
  private readonly resolveCaller: (ctx: RpcContext) => CallerIdentity;

  constructor(options: LogsServiceOptions | LogStore) {
    if (options instanceof LogStore) {
      this.logStore = options;
      this.resolveCaller = defaultResolveCaller;
    } else {
      this.logStore = options.logStore;
      this.resolveCaller = options.resolveCaller ?? defaultResolveCaller;
    }
  }

  private assertAllowed(ctx: RpcContext): CallerIdentity {
    const caller = this.resolveCaller(ctx);
    if (caller.kind === "mcp" || caller.kind === "control_plane") {
      throw mcpForbiddenError("aa.v3.Logs");
    }
    return caller;
  }

  @query({
    description:
      "Paginate stored Connector logs in ascending sequence order, optionally filtered by minimum level, source, or before_seq.",
    input: {
      limit: z.number().int().min(1).max(1000).optional(),
      before_seq: z.number().int().nonnegative().optional(),
      min_level: LogLevelSchema.optional(),
      source: z.string().min(1).optional(),
    },
    output: LogsListResponseSchema,
  })
  async list(
    limit: number | undefined,
    before_seq: number | undefined,
    min_level: LogLevel | undefined,
    source: string | undefined,
    ctx: RpcContext,
  ) {
    this.assertAllowed(ctx);
    return this.logStore.list({
      ...(limit !== undefined ? { limit } : {}),
      ...(before_seq !== undefined ? { before_seq } : {}),
      ...(min_level !== undefined ? { min_level } : {}),
      ...(source !== undefined ? { source } : {}),
    });
  }

  @stream({
    description:
      "Stream Connector log entries in real time, optionally replaying recent tail entries or all entries after after_seq.",
    input: {
      tail: z.number().int().min(0).max(1000).optional(),
      after_seq: z.number().int().nonnegative().optional(),
      min_level: LogLevelSchema.optional(),
      source: z.string().min(1).optional(),
    },
    output: LogEntrySchema,
  })
  async *watch(
    tail: number | undefined,
    after_seq: number | undefined,
    min_level: LogLevel | undefined,
    source: string | undefined,
    ctx: RpcContext,
  ): AsyncIterable<LogEntry> {
    this.assertAllowed(ctx);
    if (ctx.signal.aborted) {
      return;
    }

    const queue: LogEntry[] = [];
    let closed = false;
    let notify: (() => void) | null = null;

    const wake = () => {
      if (notify) {
        const fn = notify;
        notify = null;
        fn();
      }
    };

    const onAbort = () => {
      closed = true;
      wake();
    };

    ctx.signal.addEventListener("abort", onAbort, { once: true });

    const unsubscribe = this.logStore.subscribe(
      {
        ...(tail !== undefined ? { tail } : {}),
        ...(after_seq !== undefined ? { after_seq } : {}),
        ...(min_level !== undefined ? { min_level } : {}),
        ...(source !== undefined ? { source } : {}),
      },
      (entry) => {
        if (closed) return;
        queue.push(entry);
        wake();
      },
    );

    try {
      while (true) {
        while (queue.length > 0) {
          const item = queue.shift()!;
          if (ctx.signal.aborted) {
            return;
          }
          yield item;
        }
        if (closed || ctx.signal.aborted) {
          return;
        }
        await new Promise<void>((resolve) => {
          notify = resolve;
        });
      }
    } finally {
      closed = true;
      unsubscribe();
      ctx.signal.removeEventListener("abort", onAbort);
    }
  }
}
