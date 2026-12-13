import { MeshCallError, mutates, query, service, stream, z, type RpcContext } from "meshcall";

import {
  collaboratorForbiddenError,
  defaultResolveCaller,
  isCollaboratorCaller,
  mcpForbiddenError,
  type CallerIdentity,
} from "../common/caller.js";
import {
  DEFAULT_LISTENING_PORT_MAX,
  DEFAULT_LISTENING_PORT_MIN,
  discoverListeningPorts,
  type DiscoverListeningPortsOptions,
  type ListeningPortInfo,
} from "../runtime/preview/listening-ports.js";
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

export const ListeningPortInfoSchema = z
  .object({
    port: z.number().int().min(1).max(65535),
    host: z.string(),
    bind_address: z.string(),
    pid: z.number().int().nullable(),
    process_name: z.string().nullable(),
  })
  .meta({ id: "ListeningPortInfo" });

export const ListeningPortsResponseSchema = z
  .object({
    ports: z.array(ListeningPortInfoSchema),
    min_port: z.number().int().min(1).max(65535),
    max_port: z.number().int().min(1).max(65535),
  })
  .meta({ id: "ListeningPortsResponse" });

export interface PreviewsServiceOptions {
  previews: PreviewManager;
  resolveCaller?: (ctx: RpcContext) => CallerIdentity;
  listListeningPorts?: (options: DiscoverListeningPortsOptions) => Promise<ListeningPortInfo[]>;
  getExcludedPorts?: () => Iterable<number>;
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
  private readonly listListeningPortsFn: (
    options: DiscoverListeningPortsOptions,
  ) => Promise<ListeningPortInfo[]>;
  private readonly getExcludedPortsFn: (() => Iterable<number>) | undefined;

  constructor(options: PreviewsServiceOptions | PreviewManager) {
    if (options instanceof PreviewManager) {
      this.previews = options;
      this.resolveCaller = defaultResolveCaller;
      this.listListeningPortsFn = discoverListeningPorts;
      this.getExcludedPortsFn = undefined;
    } else {
      this.previews = options.previews;
      this.resolveCaller = options.resolveCaller ?? defaultResolveCaller;
      this.listListeningPortsFn = options.listListeningPorts ?? discoverListeningPorts;
      this.getExcludedPortsFn = options.getExcludedPorts;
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

  @query({
    description:
      "Discover real TCP ports currently listening on this device within an optional inclusive port range (defaults to 3000-9999).",
    input: {
      min_port: z.number().int().min(1).max(65535).optional(),
      max_port: z.number().int().min(1).max(65535).optional(),
    },
    output: ListeningPortsResponseSchema,
  })
  async list_ports(
    min_port: number | undefined,
    max_port: number | undefined,
    ctx: RpcContext,
  ) {
    this.assertAllowed(ctx);
    const resolvedMin = min_port ?? DEFAULT_LISTENING_PORT_MIN;
    const resolvedMax = max_port ?? DEFAULT_LISTENING_PORT_MAX;
    if (resolvedMin > resolvedMax) {
      throw new MeshCallError("invalid_argument", "min_port must be less than or equal to max_port", {
        retryable: false,
        details: { reason: "invalid_port_range" },
      });
    }
    const excludePorts = this.getExcludedPortsFn ? this.getExcludedPortsFn() : [];
    const ports = await this.listListeningPortsFn({
      minPort: resolvedMin,
      maxPort: resolvedMax,
      excludePorts,
      signal: ctx.signal,
    });
    return {
      ports,
      min_port: resolvedMin,
      max_port: resolvedMax,
    };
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
    const caller = this.assertAllowed(ctx);
    if (isCollaboratorCaller(caller) && visibility === "public") {
      throw collaboratorForbiddenError("aa.v3.Previews", "open_public");
    }
    const effectiveVisibility = isCollaboratorCaller(caller) ? "private" : visibility;
    try {
      return await this.previews.open({
        local_port,
        ...(local_host !== undefined ? { local_host } : {}),
        ...(effectiveVisibility !== undefined ? { visibility: effectiveVisibility } : {}),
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
    const caller = this.assertAllowed(ctx);
    if (isCollaboratorCaller(caller) && visibility === "public") {
      throw collaboratorForbiddenError("aa.v3.Previews", "update_public");
    }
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

    const MAX_WATCH_QUEUE = 256;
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
      if (queue.length >= MAX_WATCH_QUEUE) {
        queue.shift();
      }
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
