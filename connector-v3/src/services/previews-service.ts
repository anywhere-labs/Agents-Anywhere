import { MeshCallError, mutates, query, service, stream, z, type RpcContext } from "meshcall";

import { mcpForbiddenError, type CallerIdentity } from "../common/caller.js";
import {
  PreviewError,
  PreviewManager,
  type PreviewEvent,
  type PreviewVisibility,
} from "../runtime/preview/preview-manager.js";

export const PreviewVisibilitySchema = z.enum(["private", "public"]);
export const PreviewStatusSchema = z.enum(["starting", "active", "error", "closed"]);

export const PreviewInfoSchema = z
  .object({
    preview_id: z.string(),
    url: z.string(),
    subdomain: z.string(),
    local_host: z.string(),
    local_port: z.number().int().min(1).max(65535),
    visibility: PreviewVisibilitySchema,
    status: PreviewStatusSchema,
    title: z.string().nullable(),
    created_at: z.string(),
    expires_at: z.string(),
    error: z.string().optional(),
  })
  .meta({ id: "PreviewInfo" });

export const PreviewListResponseSchema = z
  .object({
    previews: z.array(PreviewInfoSchema),
  })
  .meta({ id: "PreviewListResponse" });

export const PreviewCloseResponseSchema = z
  .object({
    preview_id: z.string(),
    closed: z.boolean(),
  })
  .meta({ id: "PreviewCloseResponse" });

export const PreviewEventSchema = z
  .object({
    type: z.enum(["snapshot", "opened", "updated", "closed", "error"]),
    preview: PreviewInfoSchema.optional(),
    previews: z.array(PreviewInfoSchema).optional(),
    preview_id: z.string().optional(),
    error: z.string().optional(),
  })
  .meta({ id: "PreviewEvent" });

export interface PreviewsServiceOptions {
  previews: PreviewManager;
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

function toPreviewRpcError(err: unknown): MeshCallError {
  if (err instanceof MeshCallError) {
    return err;
  }
  if (err instanceof PreviewError) {
    switch (err.code) {
      case "preview_not_found":
        return new MeshCallError("not_found", err.message, {
          retryable: false,
          details: { reason: err.code },
        });
      case "previews_unavailable":
      case "preview_manager_closed":
        return new MeshCallError("failed_precondition", err.message, {
          retryable: false,
          details: { reason: err.code },
        });
      case "preview_limit_reached":
        return new MeshCallError("resource_exhausted", err.message, {
          retryable: false,
          details: { reason: err.code },
        });
      case "control_api_failed":
      case "frpc_failed":
        return new MeshCallError("unavailable", err.message, {
          retryable: err.code === "control_api_failed",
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

@service("aa.v3.Previews", {
  targeted: true,
  description:
    "Expose local HTTP ports through authenticated FRP preview tunnels with private/public visibility controls.",
})
export class PreviewsService {
  private readonly previews: PreviewManager;
  private readonly resolveCaller: (ctx: RpcContext) => CallerIdentity;

  constructor(options: PreviewsServiceOptions | PreviewManager) {
    if (options instanceof PreviewManager) {
      this.previews = options;
      this.resolveCaller = defaultResolveCaller;
    } else {
      this.previews = options.previews;
      this.resolveCaller = options.resolveCaller ?? defaultResolveCaller;
    }
  }

  private assertAllowed(ctx: RpcContext): CallerIdentity {
    const caller = this.resolveCaller(ctx);
    if (caller.kind === "mcp" || caller.kind === "control_plane") {
      throw mcpForbiddenError("aa.v3.Previews");
    }
    return caller;
  }

  @query({
    description: "List active port previews currently hosted by this Connector.",
    output: PreviewListResponseSchema,
  })
  async list(ctx: RpcContext) {
    this.assertAllowed(ctx);
    return { previews: this.previews.list() };
  }

  @mutates({
    description:
      "Allocate a cloud preview slot and start an authenticated frpc tunnel pointing to a local host and port.",
    input: {
      local_port: z.number().int().min(1).max(65535),
      local_host: z.string().min(1).optional(),
      visibility: PreviewVisibilitySchema.optional(),
      ttl_minutes: z.number().int().min(1).max(1440).optional(),
      title: z.string().max(200).optional(),
    },
    output: PreviewInfoSchema,
  })
  async open(
    local_port: number,
    local_host: string | undefined,
    visibility: PreviewVisibility | undefined,
    ttl_minutes: number | undefined,
    title: string | undefined,
    ctx: RpcContext,
  ) {
    this.assertAllowed(ctx);
    try {
      return await this.previews.open({
        local_port,
        ...(local_host !== undefined ? { local_host } : {}),
        ...(visibility !== undefined ? { visibility } : {}),
        ...(ttl_minutes !== undefined ? { ttl_minutes } : {}),
        ...(title !== undefined ? { title } : {}),
      });
    } catch (err) {
      throw toPreviewRpcError(err);
    }
  }

  @mutates({
    description: "Update the visibility or display title of an active preview slot.",
    idempotent: true,
    input: {
      preview_id: z.string().min(1),
      visibility: PreviewVisibilitySchema.optional(),
      title: z.string().max(200).optional(),
    },
    output: PreviewInfoSchema,
  })
  async update(
    preview_id: string,
    visibility: PreviewVisibility | undefined,
    title: string | undefined,
    ctx: RpcContext,
  ) {
    this.assertAllowed(ctx);
    try {
      return await this.previews.update(preview_id, {
        ...(visibility !== undefined ? { visibility } : {}),
        ...(title !== undefined ? { title } : {}),
      });
    } catch (err) {
      throw toPreviewRpcError(err);
    }
  }

  @mutates({
    description: "Stop the frpc tunnel, delete its temporary config, and close the preview slot.",
    destructive: true,
    input: {
      preview_id: z.string().min(1),
    },
    output: PreviewCloseResponseSchema,
  })
  async close(preview_id: string, ctx: RpcContext) {
    this.assertAllowed(ctx);
    try {
      await this.previews.close(preview_id);
      return { preview_id, closed: true };
    } catch (err) {
      throw toPreviewRpcError(err);
    }
  }

  @stream({
    description:
      "Stream preview lifecycle events starting with an initial snapshot followed by live open, update, close, and error changes.",
    output: PreviewEventSchema,
  })
  async *watch(ctx: RpcContext): AsyncIterable<PreviewEvent> {
    this.assertAllowed(ctx);
    if (ctx.signal.aborted) {
      return;
    }

    const queue: PreviewEvent[] = [];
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

    const unsubscribe = this.previews.subscribe((event) => {
      if (closed) return;
      queue.push(event);
      wake();
    });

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
