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
 * The conversation side panel's open tabs and the active one. Saved with the session on the device, so every client
 * that opens the conversation sees the same panel; a terminal tab carries the device terminal it is attached to, so
 * another client can reattach to it.
 */
export const SessionLayoutTabKindSchema = z.enum(["blank", "files", "diff", "terminal", "file", "subagent"]);

export const SessionLayoutTabSchema = z
  .object({
    id: z.string().min(1),
    kind: SessionLayoutTabKindSchema,
    terminal_id: z.string().min(1).optional(),
    /** The file a `file` tab shows. */
    path: z.string().min(1).optional(),
    /** The subagent slot/part id a `subagent` tab shows. */
    subagent_id: z.string().min(1).optional(),
    /** Display label for a `subagent` tab before its timeline hydrates. */
    title: z.string().min(1).optional(),
  })
  .meta({ id: "SessionLayoutTab" });

export const SESSION_LAYOUT_WIDTH_MIN = 200;
export const SESSION_LAYOUT_WIDTH_MAX = 2000;

export const SessionLayoutSchema = z
  .object({
    tabs: z.array(SessionLayoutTabSchema),
    active: z.string().nullable(),
    /** Optional right side-panel open state remembered per session. */
    open: z.boolean().optional(),
    /** Optional right side-panel width in px remembered per session. */
    width: z.number().int().min(SESSION_LAYOUT_WIDTH_MIN).max(SESSION_LAYOUT_WIDTH_MAX).optional(),
  })
  .meta({ id: "SessionLayout" });
export type SessionLayout = z.infer<typeof SessionLayoutSchema>;

/** Kinds that may be open at most once; a blank tab and a terminal may be opened again and again. */
const SINGLETON_LAYOUT_KINDS: ReadonlySet<SessionLayout["tabs"][number]["kind"]> = new Set(["files", "diff"]);

const SESSION_LAYOUT_MAX_TABS = 32;

/**
 * Drop duplicate ids, a second tab of a singleton kind, the `terminal_id` of a non-terminal tab and any tab past the
 * cap; the active tab falls back to the first one.
 */
export function sanitizeSessionLayout(layout: SessionLayout): SessionLayout {
  const tabs: SessionLayout["tabs"] = [];
  for (const tab of layout.tabs) {
    if (tabs.length >= SESSION_LAYOUT_MAX_TABS) break;
    if (tabs.some((t) => t.id === tab.id)) continue;
    if (tab.kind === "file" && !tab.path) continue;
    if (tab.kind === "subagent" && !tab.subagent_id) continue;
    if (SINGLETON_LAYOUT_KINDS.has(tab.kind) && tabs.some((t) => t.kind === tab.kind)) continue;
    tabs.push(
      tab.kind === "terminal"
        ? { id: tab.id, kind: tab.kind, ...(tab.terminal_id ? { terminal_id: tab.terminal_id } : {}) }
        : tab.kind === "file"
          ? { id: tab.id, kind: tab.kind, path: tab.path }
          : tab.kind === "subagent"
            ? {
                id: tab.id,
                kind: tab.kind,
                subagent_id: tab.subagent_id,
                ...(tab.title ? { title: tab.title } : {}),
              }
            : { id: tab.id, kind: tab.kind }
    );
  }
  const active =
    layout.active && tabs.some((t) => t.id === layout.active) ? layout.active : (tabs[0]?.id ?? null);
  const open = typeof layout.open === "boolean" ? layout.open : undefined;
  const width =
    typeof layout.width === "number" && Number.isFinite(layout.width)
      ? Math.round(Math.min(SESSION_LAYOUT_WIDTH_MAX, Math.max(SESSION_LAYOUT_WIDTH_MIN, layout.width)))
      : undefined;
  return {
    tabs,
    active,
    ...(open !== undefined ? { open } : {}),
    ...(width !== undefined ? { width } : {}),
  };
}

/**
 * AA workbench-level session metadata persisted in `state.db` (`sessions_meta`).
 * Overlays UI-specific fields (`pinned`, `sort_key`, `unread`, `layout`) onto first-party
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
    /** Moved out of the main list by the user; still a live conversation and restorable from settings. */
    archived: z.boolean(),
    /** Metadata flag only (no action or event): clients drop hidden conversations from every list. */
    hidden: z.boolean(),
    created_at: z.string(),
    updated_at: z.string(),
    selections: z.record(z.string(), z.unknown()),
    /** The side panel layout saved for this conversation; null when none was saved. */
    layout: SessionLayoutSchema.nullable(),
    forked_from: z.string().optional(),
  })
  .meta({ id: "WorkbenchSessionMeta" });
export type WorkbenchSessionMeta = z.infer<typeof WorkbenchSessionMetaSchema>;
