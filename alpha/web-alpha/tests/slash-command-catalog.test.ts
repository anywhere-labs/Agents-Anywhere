import { describe, expect, it } from "vitest"

import {
  beginSlashCommandLoad,
  failSlashCommandLoad,
  finishSlashCommandLoad,
  selectSlashCommands,
  shouldFetchSlashCommands,
  slashMenuRequestState,
} from "@/lib/workbench/slash-command-catalog"

describe("slash command catalog cache", () => {
  it("revalidates a loaded list when the slash menu opens instead of reusing the cache forever", () => {
    const loaded = finishSlashCommandLoad("dev:s1", [{ name: "compact" }, { name: "goal" }])

    // Typing to filter the open menu keeps the cached list.
    expect(shouldFetchSlashCommands(loaded, { hasSessionCommands: false, revalidate: false })).toBe(false)
    // Opening the menu asks the page to bypass the cache and fetch fresh commands.
    expect(shouldFetchSlashCommands(loaded, { hasSessionCommands: false, revalidate: true })).toBe(true)
    // A stale fallback list in session.commands must not lock out the refresh either.
    expect(shouldFetchSlashCommands(loaded, { hasSessionCommands: true, revalidate: true })).toBe(true)
    // An empty loaded result keeps retrying on the next request.
    const empty = finishSlashCommandLoad("dev:s1", [] as { name: string }[])
    expect(shouldFetchSlashCommands(empty, { hasSessionCommands: false, revalidate: false })).toBe(true)
  })

  it("keeps the last list while revalidating, survives errors, and prefers fresh commands over stale session defaults", () => {
    const initial = finishSlashCommandLoad("dev:s1", [{ name: "compact" }])
    const loading = beginSlashCommandLoad(initial, "dev:s1")
    expect(loading).toEqual({ key: "dev:s1", status: "loading", commands: [{ name: "compact" }] })

    // While loading, the previous list stays visible; a fresh list overrides an older session fallback.
    expect(selectSlashCommands({ sessionCommands: [{ name: "old-default" }], catalog: loading })).toEqual([
      { name: "compact" },
    ])

    const failed = failSlashCommandLoad(loading, "dev:s1")
    expect(failed.commands).toEqual([{ name: "compact" }])
    expect(selectSlashCommands({ sessionCommands: [{ name: "old-default" }], catalog: failed })).toEqual([
      { name: "compact" },
    ])

    const fresh = finishSlashCommandLoad("dev:s1", [{ name: "goal" }, { name: "lwm" }])
    expect(selectSlashCommands({ sessionCommands: [{ name: "old-default" }], catalog: fresh })).toEqual([
      { name: "goal" },
      { name: "lwm" },
    ])

    // Switching sessions drops the previous session's catalog.
    expect(beginSlashCommandLoad(initial, "dev:s2").commands).toEqual([])
  })

  it("requests revalidation when the slash menu opens or reopens, not while filtering", () => {
    expect(slashMenuRequestState(false, { menuClosed: false, token: null, menuForced: false })).toEqual({
      active: false,
      revalidate: false,
    })
    // Typing "/" opens the menu.
    expect(slashMenuRequestState(false, { menuClosed: false, token: "", menuForced: false })).toEqual({
      active: true,
      revalidate: true,
    })
    // Typing "/lwm" filters the already loaded list.
    expect(slashMenuRequestState(true, { menuClosed: false, token: "lwm", menuForced: false })).toEqual({
      active: true,
      revalidate: false,
    })
    // Escape closes; reopening asks for a fresh list.
    expect(slashMenuRequestState(true, { menuClosed: true, token: "lwm", menuForced: false })).toEqual({
      active: false,
      revalidate: false,
    })
    expect(slashMenuRequestState(false, { menuClosed: false, token: "lwm", menuForced: false })).toEqual({
      active: true,
      revalidate: true,
    })
    // "+ → Commands" forces the menu over existing text.
    expect(slashMenuRequestState(false, { menuClosed: false, token: null, menuForced: true })).toEqual({
      active: true,
      revalidate: true,
    })
  })
})
