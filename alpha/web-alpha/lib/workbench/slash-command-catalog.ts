/**
 * Pure cache transitions for the lazily loaded slash command catalog.
 *
 * `watchSession` subscribes with `include_commands: false`, so the conversation page loads commands on demand
 * through `get_commands`. A loaded list must not be cached forever: backend command updates
 * (`available_commands_update`, installed skills) only become visible when the user reopens the slash menu and
 * the catalog is revalidated.
 */

export type SlashCommandCatalogStatus = "idle" | "loading" | "loaded" | "error"

export interface SlashCommandCatalog<T> {
  key: string
  status: SlashCommandCatalogStatus
  commands: T[]
}

/**
 * Decide whether a `/` menu request should hit `get_commands`.
 * - Explicit revalidation always fetches, even when a loaded list (or a stale `session.commands` fallback) exists.
 * - Otherwise a loaded non-empty catalog is reused; an empty loaded catalog keeps retrying.
 */
export function shouldFetchSlashCommands<T>(
  current: SlashCommandCatalog<T> | null,
  input: { hasSessionCommands: boolean; revalidate: boolean }
): boolean {
  if (input.revalidate) return true
  if (current && current.status === "loaded" && current.commands.length > 0) return false
  return !input.hasSessionCommands
}

/**
 * Commands shown and submitted: freshly fetched commands win over `session.commands`, which can still hold a
 * fallback/default list from an earlier snapshot.
 */
export function selectSlashCommands<T>(input: {
  sessionCommands: readonly T[]
  catalog: SlashCommandCatalog<T> | null
}): readonly T[] {
  if (input.catalog && input.catalog.commands.length > 0) return input.catalog.commands
  return input.sessionCommands
}

/** Start a fetch while keeping the previous list visible (stale-while-revalidate). */
export function beginSlashCommandLoad<T>(
  current: SlashCommandCatalog<T> | null,
  key: string
): SlashCommandCatalog<T> {
  return { key, status: "loading", commands: current?.key === key ? current.commands : [] }
}

export function finishSlashCommandLoad<T>(key: string, commands: T[]): SlashCommandCatalog<T> {
  return { key, status: "loaded", commands }
}

/** A failed refresh keeps the last known commands instead of emptying the menu. */
export function failSlashCommandLoad<T>(
  current: SlashCommandCatalog<T> | null,
  key: string
): SlashCommandCatalog<T> {
  return { key, status: "error", commands: current?.key === key ? current.commands : [] }
}

/**
 * Menu-open transition for the composer: the slash menu is active once `/` is typed or the Commands item is
 * chosen. Only the transition from inactive to active asks for revalidation; further typing filters the list.
 */
export function slashMenuRequestState(
  previousActive: boolean,
  state: { menuClosed: boolean; token: string | null; menuForced: boolean }
): { active: boolean; revalidate: boolean } {
  const active = !state.menuClosed && (state.token !== null || state.menuForced)
  return { active, revalidate: active && !previousActive }
}
