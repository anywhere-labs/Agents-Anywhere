import { z } from "meshcall";

export * from "@anywhere-labs/aap";
export {
  AAP_MESHCALL_AGENTS_SERVICE,
  AAP_MESHCALL_SESSIONS_SERVICE,
  AapAgentsMeshService,
  AapSessionsMeshService,
  connectMeshCall,
  createAapMeshServices,
} from "@anywhere-labs/aap/meshcall";

export const SortModeSchema = z.enum(["recent", "manual"]);
export type SortMode = z.infer<typeof SortModeSchema>;

export const DeviceModeSchema = z.enum(["encrypted", "normal"]);
export type DeviceMode = z.infer<typeof DeviceModeSchema>;

export const ProjectRecordSchema = z
  .object({
    id: z.string(),
    cwd: z.string(),
    name: z.string(),
    pinned: z.boolean(),
    sort_key: z.string(),
    archived: z.boolean(),
    manual: z.boolean(),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .meta({ id: "ProjectRecord" });
export type ProjectRecord = z.infer<typeof ProjectRecordSchema>;

/**
 * AA workbench-level session metadata persisted in `state.db` (`sessions_meta`).
 * Overlays UI-specific fields (`pinned`, `sort_key`, `unread`) onto first-party
 * AAP `Session` objects via `Session.ext["aa/*"]` without modifying AAP core schemas.
 */
export const WorkbenchSessionMetaSchema = z
  .object({
    id: z.string(),
    native_session_id: z.string(),
    agent_id: z.string(),
    cwd: z.string(),
    title: z.string(),
    pinned: z.boolean(),
    sort_key: z.string(),
    unread: z.boolean(),
    created_at: z.string(),
    updated_at: z.string(),
    selections: z.record(z.string(), z.unknown()),
    forked_from: z.string().optional(),
  })
  .meta({ id: "WorkbenchSessionMeta" });
export type WorkbenchSessionMeta = z.infer<typeof WorkbenchSessionMetaSchema>;
