import { describe, expect, it } from "vitest"

import { resolvePanelOpen } from "@/hooks/use-panel-open"
import { resolvePanelWidth, type PanelWidthSpec } from "@/hooks/use-panel-width"
import { mapAapSession, mapAapSessionSummary } from "@/lib/aap/timeline-adapter"
import {
  addBrowserTab,
  addFileTab,
  addPanelTab,
  addSubagentTab,
  browserTabOrdinal,
  closePanelTab,
  DEFAULT_PANEL_TABS,
  fromSessionLayout,
  isUrlLikeQuery,
  mergeSessionPanelTabs,
  navigatePanelTab,
  normalizePanelTabs,
  openLocalOnlyTab,
  reorderPanelTabs,
  resolveActiveAfterRemoteTabs,
  setPanelTabBrowserMeta,
  setPanelTabTerminalId,
  syncedPanelTabs,
  terminalTabOrdinal,
  toSessionLayout,
  toSessionLayoutTab,
  withLocalOnlyTabs,
  type PanelTabSpec,
} from "@/lib/workbench/panel-tabs"

const makeId = (() => {
  let n = 0
  return () => `tab:t${++n}`
})()

describe("normalizePanelTabs", () => {
  it("keeps stored tabs and the stored active tab", () => {
    const tabs = [
      { id: "files", kind: "files" },
      { id: "tab:a", kind: "terminal", terminalId: "term-1" },
    ]
    expect(normalizePanelTabs(tabs, undefined, "tab:a")).toEqual({ tabs, active: "tab:a" })
  })

  it("falls back to the first tab when the active id is gone", () => {
    const tabs = [
      { id: "files", kind: "files" },
      { id: "diff", kind: "diff" },
    ]
    expect(normalizePanelTabs(tabs, undefined, "blank:home").active).toBe("files")
  })

  it("migrates a legacy single tab, with plan and overview landing on the blank tab", () => {
    expect(normalizePanelTabs(undefined, "plan")).toEqual({ tabs: [{ id: "blank:home", kind: "blank" }], active: "blank:home" })
    expect(normalizePanelTabs(undefined, "overview")).toEqual({
      tabs: [{ id: "blank:home", kind: "blank" }],
      active: "blank:home",
    })
    expect(normalizePanelTabs(undefined, "terminal")).toEqual({ tabs: [{ id: "terminal", kind: "terminal" }], active: "terminal" })
  })

  it("falls back to the default set when missing and preserves an explicitly empty tab strip", () => {
    expect(normalizePanelTabs(undefined, "nonsense")).toEqual({ tabs: [...DEFAULT_PANEL_TABS], active: "blank:home" })
    expect(normalizePanelTabs([], undefined)).toEqual({ tabs: [], active: null })
  })

  it("drops malformed entries, duplicate ids and a repeated singleton kind", () => {
    const raw = [
      { id: "files", kind: "files" },
      { id: "files", kind: "files" },
      { id: "files-2", kind: "files" },
      { id: "tab:a", kind: "terminal" },
      { id: "tab:b", kind: "terminal" },
      { id: "broken", kind: "nope" },
      null,
      "diff",
    ]
    expect(normalizePanelTabs(raw).tabs).toEqual([
      { id: "files", kind: "files" },
      { id: "tab:a", kind: "terminal" },
      { id: "tab:b", kind: "terminal" },
    ])
  })
})

describe("addPanelTab", () => {
  it("focuses an open singleton instead of adding it twice", () => {
    const tabs: PanelTabSpec[] = [
      { id: "blank:home", kind: "blank" },
      { id: "files", kind: "files" },
    ]
    expect(addPanelTab(tabs, "blank:home", "files", makeId)).toEqual({ tabs, active: "files" })
  })

  it("adds a new singleton with its kind as id", () => {
    const tabs: PanelTabSpec[] = [{ id: "blank:home", kind: "blank" }]
    expect(addPanelTab(tabs, "blank:home", "diff", makeId)).toEqual({
      tabs: [...tabs, { id: "diff", kind: "diff" }],
      active: "diff",
    })
  })

  it("opens a fresh tab for every blank tab and every terminal", () => {
    let state = { tabs: [{ id: "blank:home", kind: "blank" }] as PanelTabSpec[], active: "blank:home" as string | null }
    state = addPanelTab(state.tabs, state.active, "terminal", makeId)
    state = addPanelTab(state.tabs, state.active, "terminal", makeId)
    state = addPanelTab(state.tabs, state.active, "blank", makeId)
    expect(state.tabs.map((t) => t.id)).toEqual(["blank:home", "tab:t1", "tab:t2", "tab:t3"])
    expect(state.active).toBe("tab:t3")
  })
})

describe("addFileTab", () => {
  it("opens a new tab per file and focuses the tab already showing it", () => {
    let n = 0
    const nextId = () => `tab:f${++n}`
    let state: { tabs: PanelTabSpec[]; active: string | null } = {
      tabs: [{ id: "blank:home", kind: "blank" }],
      active: "blank:home",
    }
    state = addFileTab(state.tabs, state.active, "/a/one.ts", nextId)
    expect(state).toEqual({
      tabs: [
        { id: "blank:home", kind: "blank" },
        { id: "tab:f1", kind: "file", path: "/a/one.ts" },
      ],
      active: "tab:f1",
    })
    const again = addFileTab(state.tabs, "blank:home", "/a/one.ts", nextId)
    expect(again.tabs).toEqual(state.tabs)
    expect(again.active).toBe("tab:f1")
  })

  it("drops a file tab without a path while normalizing", () => {
    const raw = [{ id: "tab:x", kind: "file" }, { id: "tab:y", kind: "file", path: "/a/two.ts" }]
    expect(normalizePanelTabs(raw).tabs).toEqual([{ id: "tab:y", kind: "file", path: "/a/two.ts" }])
  })

  it("deduplicates Windows file tabs across slash style, drive letter case, and legacy /D:/ prefix", () => {
    let n = 0
    const nextId = () => `tab:w${++n}`
    const initial = normalizePanelTabs([{ id: "tab:legacy", kind: "file", path: "/D:/qwq/DSHPLU/probe_results.json" }])
    expect(initial.tabs).toEqual([{ id: "tab:legacy", kind: "file", path: "D:/qwq/DSHPLU/probe_results.json" }])

    const again = addFileTab(initial.tabs, null, "d:\\qwq\\DSHPLU\\probe_results.json", nextId)
    expect(again.tabs).toEqual(initial.tabs)
    expect(again.active).toBe("tab:legacy")
  })
})

describe("addSubagentTab", () => {
  it("opens a new tab per subagent and focuses the tab already showing it", () => {
    let n = 0
    const nextId = () => `tab:s${++n}`
    let state: { tabs: PanelTabSpec[]; active: string | null } = {
      tabs: [{ id: "blank:home", kind: "blank" }],
      active: "blank:home",
    }
    state = addSubagentTab(state.tabs, state.active, "slot-1", "Browser Game Verifier", nextId)
    expect(state).toEqual({
      tabs: [
        { id: "blank:home", kind: "blank" },
        { id: "tab:s1", kind: "subagent", subagentId: "slot-1", title: "Browser Game Verifier" },
      ],
      active: "tab:s1",
    })
    const again = addSubagentTab(state.tabs, "blank:home", "slot-1", "Browser Game Verifier", nextId)
    expect(again.tabs).toEqual(state.tabs)
    expect(again.active).toBe("tab:s1")
  })

  it("drops a subagent tab without a subagentId while normalizing", () => {
    const raw = [
      { id: "tab:x", kind: "subagent" },
      { id: "tab:y", kind: "subagent", subagentId: "slot-2", title: "Researcher" },
    ]
    expect(normalizePanelTabs(raw).tabs).toEqual([
      { id: "tab:y", kind: "subagent", subagentId: "slot-2", title: "Researcher" },
    ])
  })
})

describe("navigatePanelTab", () => {
  it("turns the tab itself into the view", () => {
    const tabs: PanelTabSpec[] = [{ id: "blank:home", kind: "blank" }]
    expect(navigatePanelTab(tabs, "blank:home", "files")).toEqual({
      tabs: [{ id: "blank:home", kind: "files" }],
      active: "blank:home",
    })
  })

  it("focuses a singleton view that another tab already shows", () => {
    const tabs: PanelTabSpec[] = [
      { id: "files", kind: "files" },
      { id: "blank:home", kind: "blank" },
    ]
    expect(navigatePanelTab(tabs, "blank:home", "files")).toEqual({ tabs, active: "files" })
  })

  it("keeps the tab id when navigating to a terminal and drops any old terminal binding", () => {
    const tabs: PanelTabSpec[] = [{ id: "tab:a", kind: "files", terminalId: "term-9" }]
    expect(navigatePanelTab(tabs, "tab:a", "terminal")).toEqual({
      tabs: [{ id: "tab:a", kind: "terminal" }],
      active: "tab:a",
    })
  })
})

describe("setPanelTabTerminalId", () => {
  it("remembers and forgets the terminal a tab shows", () => {
    const tabs: PanelTabSpec[] = [{ id: "tab:a", kind: "terminal" }]
    const attached = setPanelTabTerminalId(tabs, "tab:a", "term-1")
    expect(attached).toEqual([{ id: "tab:a", kind: "terminal", terminalId: "term-1" }])
    expect(setPanelTabTerminalId(attached, "tab:a", null)).toEqual([{ id: "tab:a", kind: "terminal" }])
  })
})

describe("closePanelTab", () => {
  const tabs: PanelTabSpec[] = [
    { id: "blank:home", kind: "blank" },
    { id: "tab:a", kind: "terminal" },
    { id: "diff", kind: "diff" },
  ]

  it("keeps the active tab when another one closes", () => {
    expect(closePanelTab(tabs, "blank:home", "tab:a")).toEqual({
      tabs: [tabs[0]!, tabs[2]!],
      active: "blank:home",
    })
  })

  it("moves to the right neighbour, else the left, when the active tab closes", () => {
    expect(closePanelTab(tabs, "tab:a", "tab:a").active).toBe("diff")
    expect(closePanelTab(tabs, "diff", "diff").active).toBe("tab:a")
  })

  it("leaves the panel empty when the last tab closes", () => {
    expect(closePanelTab([tabs[0]!], "blank:home", "blank:home")).toEqual({ tabs: [], active: null })
  })

  it("ignores an unknown id", () => {
    expect(closePanelTab(tabs, "blank:home", "missing")).toEqual({ tabs, active: "blank:home" })
  })
})

describe("terminalTabOrdinal", () => {
  it("counts terminal tabs in order", () => {
    const tabs: PanelTabSpec[] = [
      { id: "blank:home", kind: "blank" },
      { id: "tab:a", kind: "terminal" },
      { id: "diff", kind: "diff" },
      { id: "tab:b", kind: "terminal" },
    ]
    expect(terminalTabOrdinal(tabs, "tab:a")).toBe(1)
    expect(terminalTabOrdinal(tabs, "tab:b")).toBe(2)
    expect(terminalTabOrdinal(tabs, "blank:home")).toBe(0)
  })
})

describe("the layout saved with the conversation", () => {
  it("round-trips tabs and terminal bindings without syncing client-local focus/open/width", () => {
    const tabs: PanelTabSpec[] = [
      { id: "blank:home", kind: "blank" },
      { id: "tab:a", kind: "terminal", terminalId: "term-1" },
    ]
    const saved = toSessionLayout(tabs)
    expect(saved).toEqual({
      tabs: [
        { id: "blank:home", kind: "blank" },
        { id: "tab:a", kind: "terminal", terminal_id: "term-1" },
      ],
    })
    expect("active" in saved).toBe(false)
    expect("open" in saved).toBe(false)
    expect("width" in saved).toBe(false)
    expect(fromSessionLayout(saved)).toEqual(tabs)
  })

  it("round-trips a file tab with its path", () => {
    const tabs: PanelTabSpec[] = [{ id: "tab:f", kind: "file", path: "/a/one.ts" }]
    const saved = toSessionLayout(tabs)
    expect(saved).toEqual({ tabs: [{ id: "tab:f", kind: "file", path: "/a/one.ts" }] })
    expect(fromSessionLayout(saved)).toEqual(tabs)
  })

  it("round-trips a subagent tab with its id and title", () => {
    const tabs: PanelTabSpec[] = [{ id: "tab:s", kind: "subagent", subagentId: "slot-1", title: "Browser Game Verifier" }]
    const saved = toSessionLayout(tabs)
    expect(saved).toEqual({
      tabs: [{ id: "tab:s", kind: "subagent", subagent_id: "slot-1", title: "Browser Game Verifier" }],
    })
    expect(fromSessionLayout(saved)).toEqual(tabs)
  })

  it("preserves an explicitly empty layout without spawning a tab", () => {
    expect(fromSessionLayout({ tabs: [], active: null })).toEqual([])
  })

  it("ignores a stray terminal binding on a non-terminal tab", () => {
    expect(toSessionLayout([{ id: "files", kind: "files", terminalId: "stray" }])).toEqual({
      tabs: [{ id: "files", kind: "files" }],
    })
  })

  it("syncs browser tabs across devices while stripping ephemeral preview auth params", () => {
    let seq = 0
    const nextId = () => `tab:b${++seq}`
    // Reuses active blank tab when opening a URL from the new-tab page.
    const opened = addBrowserTab([{ id: "blank:home", kind: "blank" }], "blank:home", "http://127.0.0.1:3000/app", undefined, nextId)
    expect(opened).toEqual({
      tabs: [{ id: "blank:home", kind: "browser", url: "http://127.0.0.1:3000/app" }],
      active: "blank:home",
    })

    // Adds a second browser tab when active tab is not blank.
    const second = addBrowserTab(
      opened.tabs,
      opened.active,
      "https://abc.preview.agents-anywhere.com/dash?aa_preview_code=secret&tab=2",
      "Dashboard",
      nextId
    )
    expect(browserTabOrdinal(second.tabs, "blank:home")).toBe(1)
    expect(browserTabOrdinal(second.tabs, "tab:b1")).toBe(2)

    // Metadata updates preserve reference when unchanged and update cleanly when changed.
    const same = setPanelTabBrowserMeta(second.tabs, "tab:b1", {
      url: "https://abc.preview.agents-anywhere.com/dash?aa_preview_code=secret&tab=2",
      title: "Dashboard",
    })
    expect(same).toBe(second.tabs)
    const updated = setPanelTabBrowserMeta(second.tabs, "blank:home", {
      url: "http://127.0.0.1:3000/",
      title: "Local Dev",
    })

    // Cross-device toSessionLayout syncs browser tabs and strips single-use auth params.
    const mixed: PanelTabSpec[] = [{ id: "files", kind: "files" }, ...updated]
    const wire = toSessionLayout(mixed)
    expect(wire).toEqual({
      tabs: [
        { id: "files", kind: "files" },
        { id: "blank:home", kind: "browser", url: "http://127.0.0.1:3000/", title: "Local Dev" },
        {
          id: "tab:b1",
          kind: "browser",
          url: "https://abc.preview.agents-anywhere.com/dash?tab=2",
          title: "Dashboard",
        },
      ],
    })
    expect(fromSessionLayout(wire)).toEqual([
      { id: "files", kind: "files" },
      { id: "blank:home", kind: "browser", url: "http://127.0.0.1:3000/", title: "Local Dev" },
      {
        id: "tab:b1",
        kind: "browser",
        url: "https://abc.preview.agents-anywhere.com/dash?tab=2",
        title: "Dashboard",
      },
    ])

    // URL shorthand detection for new-tab omnibox.
    expect(isUrlLikeQuery(":3000")).toBe(true)
    expect(isUrlLikeQuery("localhost:5173/admin")).toBe(true)
    expect(isUrlLikeQuery("https://v3.agents-anywhere.com")).toBe(true)
    expect(isUrlLikeQuery("/Users/foo/bar.ts")).toBe(false)
    expect(isUrlLikeQuery("search term")).toBe(false)
  })

  it("reorders tabs cleanly and preserves client-local focus across remote tab changes", () => {
    const tabs: PanelTabSpec[] = [
      { id: "blank:home", kind: "blank" },
      { id: "files", kind: "files" },
      { id: "diff", kind: "diff" },
      { id: "tab:b1", kind: "browser", url: "https://example.com/" },
    ]
    expect(reorderPanelTabs(tabs, "tab:b1", "files", "before").map((t) => t.id)).toEqual([
      "blank:home",
      "tab:b1",
      "files",
      "diff",
    ])
    expect(reorderPanelTabs(tabs, "blank:home", "diff", "after").map((t) => t.id)).toEqual([
      "files",
      "diff",
      "blank:home",
      "tab:b1",
    ])
    // No-op reorder returns original reference.
    expect(reorderPanelTabs(tabs, "files", "blank:home", "after")).toBe(tabs)

    // Remote layout changes NEVER steal focus from a tab that still exists locally.
    const nextRemote = [tabs[0]!, tabs[3]!, tabs[1]!]
    expect(resolveActiveAfterRemoteTabs(tabs, "files", nextRemote)).toBe("files")
    // When the locally focused tab was closed remotely, focus falls to its nearest surviving neighbour (right, else left).
    expect(resolveActiveAfterRemoteTabs(tabs, "diff", [tabs[0]!, tabs[1]!, tabs[3]!])).toBe("tab:b1")
    expect(resolveActiveAfterRemoteTabs(tabs, "tab:b1", [tabs[0]!, tabs[1]!])).toBe("files")
    expect(resolveActiveAfterRemoteTabs(tabs, "files", [])).toBeNull()
  })

  it("parses browser tabs and revision from aa/layout and keeps local focus independent of remote active", () => {
    const cap = { supported: true, available: true }
    const rawLayout = {
      tabs: [
        { id: "tab:term1", kind: "terminal", terminal_id: "term-abc" },
        { id: "tab:web1", kind: "browser", url: "http://127.0.0.1:4096/app", title: "OpenCode" },
        { id: "tab:future", kind: "unknown_future_kind" },
      ],
      active: "tab:web1",
      revision: 7,
    }
    const summary = mapAapSessionSummary(
      {
        id: "ses-1",
        agent: { id: "codex", title: "Codex" },
        title: "Test",
        status: "idle",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
        capabilities: {
          send: cap,
          steer: cap,
          queue: cap,
          interrupt: cap,
          rename: cap,
          delete: cap,
          fork: cap,
          rewind: cap,
          set_selections: cap,
          run_command: cap,
          input_image: cap,
          input_audio: cap,
          input_file: cap,
        },
        selections: [],
        commands: [],
        actions: [],
        ext: { "aa/layout": rawLayout },
      },
      "dev-1"
    )
    expect(summary.layout).toEqual({
      tabs: [
        { id: "tab:term1", kind: "terminal", terminal_id: "term-abc" },
        { id: "tab:web1", kind: "browser", url: "http://127.0.0.1:4096/app", title: "OpenCode" },
      ],
      active: "tab:web1",
      revision: 7,
    })

    const detail = mapAapSession(
      {
        id: "ses-term",
        agent: { id: "claude", title: "Claude Code" },
        title: "Terminal persistence",
        status: "idle",
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
        capabilities: {
          send: cap,
          steer: cap,
          queue: cap,
          interrupt: cap,
          rename: cap,
          delete: cap,
          fork: cap,
          rewind: cap,
          set_selections: cap,
          run_command: cap,
          input_image: cap,
          input_audio: cap,
          input_file: cap,
        },
        selections: [],
        commands: [],
        actions: [],
        ext: { "aa/layout": rawLayout },
      },
      { id: "dev-1", name: "Mac" }
    )

    // Client-local focus (`tab:term1`) stays intact even though `rawLayout.active` was `tab:web1`.
    const merged = mergeSessionPanelTabs(detail.layout, {
      tabs: [
        { id: "tab:term1", kind: "terminal", terminalId: "term-abc" },
        { id: "tab:stale-local", kind: "browser", url: "https://old.example" },
      ],
      active: "tab:term1",
    })
    expect(merged).toEqual({
      tabs: [
        { id: "tab:term1", kind: "terminal", terminalId: "term-abc" },
        { id: "tab:web1", kind: "browser", url: "http://127.0.0.1:4096/app", title: "OpenCode" },
      ],
      active: "tab:term1",
    })

    // Local panel width & open helpers continue working independently on the client.
    const spec: PanelWidthSpec = { key: "aa.conversation.panel.width:dev-1:ses-1", initial: 480, min: 320, max: () => 900 }
    expect(resolvePanelWidth(spec, 710, 640)).toBe(710)
    expect(resolvePanelWidth(spec, null, null)).toBe(480)
    expect(resolvePanelOpen(false, true)).toBe(false)
    expect(resolvePanelOpen(true, false)).toBe(true)

    // Fresh session with neither remote layout nor per-session cache starts clean from DEFAULT_PANEL_TABS.
    expect(mergeSessionPanelTabs(null, null)).toEqual({
      tabs: [...DEFAULT_PANEL_TABS],
      active: DEFAULT_PANEL_TABS[0]!.id,
    })
  })
})

describe("the side questions (btw) tab", () => {
  it("opens at most once and lands on the blank tab it is opened from", () => {
    const added = addPanelTab([{ id: "files", kind: "files" }], "files", "btw", makeId)
    expect(added).toEqual({ tabs: [{ id: "files", kind: "files" }, { id: "btw", kind: "btw" }], active: "btw" })
    expect(addPanelTab(added.tabs, "files", "btw", makeId)).toEqual({ tabs: added.tabs, active: "btw" })
    expect(navigatePanelTab([{ id: "blank:home", kind: "blank" }], "blank:home", "btw")).toEqual({
      tabs: [{ id: "blank:home", kind: "btw" }],
      active: "blank:home",
    })
    expect(
      normalizePanelTabs([
        { id: "btw", kind: "btw" },
        { id: "btw-2", kind: "btw" },
      ])
    ).toEqual({ tabs: [{ id: "btw", kind: "btw" }], active: "btw" })
  })

  it("opening it focuses the open tab, else replaces the active blank tab (which the device closes), else adds one", () => {
    const files: PanelTabSpec = { id: "files", kind: "files" }
    const blank: PanelTabSpec = { id: "blank:home", kind: "blank" }
    const btw: PanelTabSpec = { id: "btw", kind: "btw" }
    expect(openLocalOnlyTab([btw, blank], "blank:home", "btw", makeId)).toEqual({
      tabs: [btw, blank],
      active: "btw",
      closedBlankId: null,
    })
    expect(openLocalOnlyTab([files, blank], "blank:home", "btw", makeId)).toEqual({
      tabs: [files, btw],
      active: "btw",
      closedBlankId: "blank:home",
    })
    expect(openLocalOnlyTab([files, blank], "files", "btw", makeId)).toEqual({
      tabs: [files, blank, btw],
      active: "btw",
      closedBlankId: null,
    })
  })

  it("stays on this client: never in the layout saved on the device, kept when that layout comes back", () => {
    const tabs: PanelTabSpec[] = [
      { id: "files", kind: "files" },
      { id: "btw", kind: "btw" },
    ]
    const saved = toSessionLayout(tabs)
    expect(saved).toEqual({ tabs: [{ id: "files", kind: "files" }] })
    expect(syncedPanelTabs(tabs)).toEqual([{ id: "files", kind: "files" }])
    expect(toSessionLayoutTab({ id: "btw", kind: "btw" })).toEqual({ id: "btw", kind: "blank" })
    expect(mergeSessionPanelTabs(saved, { tabs, active: "btw" })).toEqual({ tabs, active: "btw" })
  })

  it("goes back where it was among the device's tabs", () => {
    const local: PanelTabSpec[] = [
      { id: "files", kind: "files" },
      { id: "btw", kind: "btw" },
      { id: "diff", kind: "diff" },
    ]
    const diff: PanelTabSpec = { id: "diff", kind: "diff" }
    const term: PanelTabSpec = { id: "t1", kind: "terminal" }
    // after the tab it followed
    expect(withLocalOnlyTabs(local, [{ id: "files", kind: "files" }, diff, term]).map((t) => t.id)).toEqual([
      "files",
      "btw",
      "diff",
      "t1",
    ])
    // first, when that tab is gone; nothing to add when it was never there
    expect(withLocalOnlyTabs(local, [diff]).map((t) => t.id)).toEqual(["btw", "diff"])
    expect(withLocalOnlyTabs([diff], [diff, term])).toEqual([diff, term])
    // a remote tab of the same id wins
    expect(withLocalOnlyTabs(local, [{ id: "btw", kind: "files" }])).toEqual([{ id: "btw", kind: "files" }])
  })
})
