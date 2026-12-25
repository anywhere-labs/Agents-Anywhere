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
 * The conversation side panel's open tabs and their order. Saved with the session on the device, so every client
 * that opens the conversation sees the same ordered set of tabs and reconstruction metadata (file path, terminal id,
 * subagent id, browser URL), while active tab focus, panel open state, and panel width remain client-local.
 */
export const SessionLayoutTabKindSchema = z.enum([
  "blank",
  "files",
  "diff",
  "terminal",
  "file",
  "subagent",
  "browser",
]);

export const SessionLayoutTabSchema = z
  .object({
    id: z.string().min(1),
    kind: SessionLayoutTabKindSchema,
    terminal_id: z.string().min(1).optional(),
    /** The file a `file` tab shows. */
    path: z.string().min(1).optional(),
    /** The subagent slot/part id a `subagent` tab shows. */
    subagent_id: z.string().min(1).optional(),
    /** Display label for a `subagent` or `browser` tab. */
    title: z.string().min(1).optional(),
    /** Target URL for a `browser` tab (ephemeral preview auth query params are stripped). */
    url: z.string().min(1).optional(),
  })
  .meta({ id: "SessionLayoutTab" });
export type SessionLayoutTab = z.infer<typeof SessionLayoutTabSchema>;

export const SessionLayoutTabPatchSchema = z
  .object({
    kind: SessionLayoutTabKindSchema.optional(),
    terminal_id: z.string().min(1).nullable().optional(),
    path: z.string().min(1).nullable().optional(),
    subagent_id: z.string().min(1).nullable().optional(),
    title: z.string().min(1).nullable().optional(),
    url: z.string().min(1).nullable().optional(),
  })
  .meta({ id: "SessionLayoutTabPatch" });
export type SessionLayoutTabPatch = z.infer<typeof SessionLayoutTabPatchSchema>;

export const SESSION_LAYOUT_WIDTH_MIN = 200;
export const SESSION_LAYOUT_WIDTH_MAX = 2000;

export const SessionLayoutSchema = z
  .object({
    tabs: z.array(SessionLayoutTabSchema),
    /** Monotonic revision incremented on every tab mutation for conflict-free multi-client sync. */
    revision: z.number().int().min(0).optional(),
    /** Legacy optional focus field (active tab focus is client-local and not synced across clients). */
    active: z.string().nullable().optional(),
    /** Legacy optional right side-panel open state (open state is client-local). */
    open: z.boolean().optional(),
    /** Legacy optional right side-panel width in px (width is client-local). */
    width: z.number().int().min(SESSION_LAYOUT_WIDTH_MIN).max(SESSION_LAYOUT_WIDTH_MAX).optional(),
  })
  .meta({ id: "SessionLayout" });
export type SessionLayout = z.infer<typeof SessionLayoutSchema>;

/** Kinds that may be open at most once; blank, terminal, and browser tabs may be opened again and again. */
const SINGLETON_LAYOUT_KINDS: ReadonlySet<SessionLayoutTab["kind"]> = new Set(["files", "diff"]);

const SESSION_LAYOUT_MAX_TABS = 32;
const MAX_BROWSER_URL_CHARS = 4096;
const EPHEMERAL_PREVIEW_AUTH_PARAMS = ["aa_preview_code", "aa_preview_token", "_aa_auth"] as const;

/** Normalize a synced `file` tab path for cross-platform duplicate detection. */
function canonicalLayoutFileKey(rawPath: string): string {
  const repaired = /^\/[A-Za-z]:[\\/]/.test(rawPath) ? rawPath.slice(1) : rawPath;
  const normalized = repaired.replace(/\\+/g, "/").replace(/\/+$/, "");
  return /^[A-Za-z]:\//.test(normalized) ? normalized.toLowerCase() : normalized;
}

/**
 * Sanitize a synced browser URL: keep only `http:` / `https:` URLs and strip ephemeral preview auth query params
 * so short-lived auth codes are never persisted or broadcast across clients.
 */
export function sanitizeBrowserSyncUrl(raw: string | undefined | null): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "about:blank" || trimmed.length > MAX_BROWSER_URL_CHARS) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    for (const key of EPHEMERAL_PREVIEW_AUTH_PARAMS) {
      parsed.searchParams.delete(key);
    }
    return parsed.toString();
  } catch {
    return undefined;
  }
}

export function sanitizeSessionLayoutTab(tab: SessionLayoutTab): SessionLayoutTab | null {
  const id = tab.id.trim();
  if (!id) return null;
  if (tab.kind === "terminal") {
    const terminalId = tab.terminal_id?.trim();
    return { id, kind: "terminal", ...(terminalId ? { terminal_id: terminalId } : {}) };
  }
  if (tab.kind === "file") {
    const filePath = tab.path?.trim();
    if (!filePath) return null;
    const repaired = /^\/[A-Za-z]:[\\/]/.test(filePath) ? filePath.slice(1) : filePath;
    return { id, kind: "file", path: repaired };
  }
  if (tab.kind === "subagent") {
    const subagentId = tab.subagent_id?.trim();
    if (!subagentId) return null;
    const title = tab.title?.trim();
    return { id, kind: "subagent", subagent_id: subagentId, ...(title ? { title } : {}) };
  }
  if (tab.kind === "browser") {
    const url = sanitizeBrowserSyncUrl(tab.url);
    const title = tab.title?.trim();
    return {
      id,
      kind: "browser",
      ...(url ? { url } : {}),
      ...(title ? { title } : {}),
    };
  }
  return { id, kind: tab.kind };
}

function dedupeLayoutTabs(rawTabs: readonly SessionLayoutTab[]): SessionLayoutTab[] {
  const tabs: SessionLayoutTab[] = [];
  for (const raw of rawTabs) {
    if (tabs.length >= SESSION_LAYOUT_MAX_TABS) break;
    const clean = sanitizeSessionLayoutTab(raw);
    if (!clean) continue;
    if (tabs.some((t) => t.id === clean.id)) continue;
    if (SINGLETON_LAYOUT_KINDS.has(clean.kind) && tabs.some((t) => t.kind === clean.kind)) continue;
    if (
      clean.kind === "file" &&
      clean.path &&
      tabs.some((t) => t.kind === "file" && t.path && canonicalLayoutFileKey(t.path) === canonicalLayoutFileKey(clean.path!))
    ) {
      continue;
    }
    if (
      clean.kind === "subagent" &&
      clean.subagent_id &&
      tabs.some((t) => t.kind === "subagent" && t.subagent_id === clean.subagent_id)
    ) {
      continue;
    }
    tabs.push(clean);
  }
  return tabs;
}

/**
 * Sanitize a full layout payload (drops duplicates, invalid fields, ephemeral browser auth params, and tabs past cap).
 * Preserves monotonic `revision` when present; does not sync client-local `active` / `open` / `width` when omitted.
 */
export function sanitizeSessionLayout(layout: SessionLayout, nextRevision?: number): SessionLayout {
  const tabs = dedupeLayoutTabs(layout.tabs);
  const revision =
    typeof nextRevision === "number" && Number.isInteger(nextRevision) && nextRevision >= 0
      ? nextRevision
      : typeof layout.revision === "number" && Number.isInteger(layout.revision) && layout.revision >= 0
        ? layout.revision
        : undefined;
  return {
    tabs,
    ...(revision !== undefined ? { revision } : {}),
  };
}

const DEFAULT_IMPLICIT_LAYOUT_TABS: readonly SessionLayoutTab[] = [{ id: "blank:home", kind: "blank" }];

function baseTabsOf(current: SessionLayout | null | undefined): SessionLayoutTab[] {
  // `layout === null` means the session has never persisted a custom layout yet, so clients show the
  // single implicit default blank tab. Once saved, an explicit `tabs: []` remains empty.
  if (!current) return [...DEFAULT_IMPLICIT_LAYOUT_TABS];
  return dedupeLayoutTabs(current.tabs);
}

function nextRevisionOf(current: SessionLayout | null | undefined): number {
  return (typeof current?.revision === "number" && Number.isInteger(current.revision) && current.revision >= 0
    ? current.revision
    : 0) + 1;
}

/**
 * Atomically open (or deduplicate / replace-in-place) a single tab on top of the device's authoritative tab list.
 */
export function applyOpenSessionTab(
  current: SessionLayout | null | undefined,
  options: {
    tab: SessionLayoutTab;
    insertAfterId?: string;
    index?: number;
    replaceTabId?: string;
  },
): SessionLayout {
  const existing = baseTabsOf(current);
  const clean = sanitizeSessionLayoutTab(options.tab);
  if (!clean) {
    return { tabs: existing, revision: nextRevisionOf(current) };
  }

  // Dedupe singleton views (`files` / `diff`), same canonical file path, same subagent_id, or same tab id.
  const duplicateIndex = existing.findIndex((t) => {
    if (t.id === clean.id && t.id !== options.replaceTabId) return true;
    if (SINGLETON_LAYOUT_KINDS.has(clean.kind) && t.kind === clean.kind && t.id !== options.replaceTabId) return true;
    if (
      clean.kind === "file" &&
      clean.path &&
      t.kind === "file" &&
      t.path &&
      t.id !== options.replaceTabId &&
      canonicalLayoutFileKey(t.path) === canonicalLayoutFileKey(clean.path)
    ) {
      return true;
    }
    if (
      clean.kind === "subagent" &&
      clean.subagent_id &&
      t.kind === "subagent" &&
      t.subagent_id === clean.subagent_id &&
      t.id !== options.replaceTabId
    ) {
      return true;
    }
    return false;
  });

  if (duplicateIndex >= 0) {
    const dup = existing[duplicateIndex]!;
    // Fill in missing subagent title if provided.
    if (clean.kind === "subagent" && clean.title && !dup.title) {
      const updated = existing.map((t, i) => (i === duplicateIndex ? { ...t, title: clean.title } : t));
      return { tabs: updated, revision: nextRevisionOf(current) };
    }
    return { tabs: existing, revision: nextRevisionOf(current) };
  }

  if (options.replaceTabId) {
    const replaceIdx = existing.findIndex((t) => t.id === options.replaceTabId);
    if (replaceIdx >= 0) {
      const replaced = existing.map((t, i) => (i === replaceIdx ? { ...clean, id: t.id } : t));
      return { tabs: dedupeLayoutTabs(replaced), revision: nextRevisionOf(current) };
    }
  }

  if (existing.length >= SESSION_LAYOUT_MAX_TABS) {
    return { tabs: existing, revision: nextRevisionOf(current) };
  }

  const next = existing.slice();
  if (typeof options.index === "number" && Number.isInteger(options.index)) {
    const clamped = Math.max(0, Math.min(next.length, options.index));
    next.splice(clamped, 0, clean);
  } else if (options.insertAfterId) {
    const anchorIdx = next.findIndex((t) => t.id === options.insertAfterId);
    if (anchorIdx >= 0) next.splice(anchorIdx + 1, 0, clean);
    else next.push(clean);
  } else {
    next.push(clean);
  }

  return { tabs: dedupeLayoutTabs(next), revision: nextRevisionOf(current) };
}

/**
 * Atomically patch a single tab's reconstruction fields (`kind`, `terminal_id`, `path`, `subagent_id`, `title`, `url`)
 * without disturbing any other tabs concurrently modified by another client.
 */
export function applyUpdateSessionTab(
  current: SessionLayout | null | undefined,
  tabId: string,
  patch: SessionLayoutTabPatch,
): SessionLayout {
  const existing = baseTabsOf(current);
  const idx = existing.findIndex((t) => t.id === tabId);
  if (idx < 0) {
    return { tabs: existing, revision: nextRevisionOf(current) };
  }
  const prev = existing[idx]!;
  const nextKind = patch.kind ?? prev.kind;

  // If navigating in place to a singleton/file/subagent that already exists in another tab, keep the existing list intact.
  if (SINGLETON_LAYOUT_KINDS.has(nextKind) && existing.some((t) => t.id !== tabId && t.kind === nextKind)) {
    return { tabs: existing, revision: nextRevisionOf(current) };
  }

  const candidate: SessionLayoutTab = {
    id: prev.id,
    kind: nextKind,
    ...(patch.terminal_id === undefined
      ? prev.kind === nextKind && prev.terminal_id
        ? { terminal_id: prev.terminal_id }
        : {}
      : patch.terminal_id
        ? { terminal_id: patch.terminal_id }
        : {}),
    ...(patch.path === undefined
      ? prev.kind === nextKind && prev.path
        ? { path: prev.path }
        : {}
      : patch.path
        ? { path: patch.path }
        : {}),
    ...(patch.subagent_id === undefined
      ? prev.kind === nextKind && prev.subagent_id
        ? { subagent_id: prev.subagent_id }
        : {}
      : patch.subagent_id
        ? { subagent_id: patch.subagent_id }
        : {}),
    ...(patch.title === undefined
      ? prev.kind === nextKind && prev.title
        ? { title: prev.title }
        : {}
      : patch.title
        ? { title: patch.title }
        : {}),
    ...(patch.url === undefined
      ? prev.kind === nextKind && prev.url
        ? { url: prev.url }
        : {}
      : patch.url
        ? { url: patch.url }
        : {}),
  };

  const sanitized = sanitizeSessionLayoutTab(candidate);
  if (!sanitized) {
    return { tabs: existing, revision: nextRevisionOf(current) };
  }
  const next = existing.map((t, i) => (i === idx ? sanitized : t));
  return { tabs: dedupeLayoutTabs(next), revision: nextRevisionOf(current) };
}

/** Atomically remove one or more tabs by id, preserving any concurrently added tabs. */
export function applyCloseSessionTabs(
  current: SessionLayout | null | undefined,
  tabIds: readonly string[],
): SessionLayout {
  const existing = baseTabsOf(current);
  const removeSet = new Set(tabIds);
  const remaining = existing.filter((t) => !removeSet.has(t.id));
  return { tabs: remaining, revision: nextRevisionOf(current) };
}

/**
 * Atomically reorder tabs according to `orderedTabIds`. Any tabs concurrently opened by another client
 * that are not mentioned in `orderedTabIds` are preserved at the end so concurrent opens are never lost.
 */
export function applyReorderSessionTabs(
  current: SessionLayout | null | undefined,
  orderedTabIds: readonly string[],
): SessionLayout {
  const existing = baseTabsOf(current);
  const byId = new Map(existing.map((t) => [t.id, t]));
  const ordered: SessionLayoutTab[] = [];
  const seen = new Set<string>();
  for (const id of orderedTabIds) {
    if (seen.has(id)) continue;
    const found = byId.get(id);
    if (found) {
      ordered.push(found);
      seen.add(id);
    }
  }
  for (const tab of existing) {
    if (!seen.has(tab.id)) ordered.push(tab);
  }
  return { tabs: ordered, revision: nextRevisionOf(current) };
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
