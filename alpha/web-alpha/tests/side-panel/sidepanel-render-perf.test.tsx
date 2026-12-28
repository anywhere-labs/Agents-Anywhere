// @vitest-environment happy-dom

/**
 * Render-isolation regression suite for the Right SidePanel (`createScopedStoreContext`).
 *
 * Verifies with real React 19 DOM rendering + `<Profiler>` + real `SidePanel` + real
 * `registerBuiltinSidePanelSlots` (`useSidePanelSlice` / `useSidePanelActions`) that:
 *   1. High-frequency agent streaming (`messages` & `control` updates) triggers strictly 0
 *      re-renders on open Terminal, Files, FilePreview, and Browser tabs — whether those tabs are
 *      active or mounted in the background while `ChangesTab` tracks tool edits.
 *   2. `ChangesTab` (`diff`) only updates on actual tool diffs or session status changes.
 *   3. Inline action callback identities changing on every parent render trigger 0 re-renders
 *      across ALL views thanks to ref-backed `useSidePanelActions()`.
 *   4. Changing `cwd` updates only views that subscribe to `cwd` (Terminal / Files / FilePreview /
 *      ChangesTab), keeping Browser at strictly 0 re-renders.
 */

import { act, cleanup, render } from "@testing-library/react"
import { Profiler } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const renderCounts = {
  terminal: 0,
  files: 0,
  filePreview: 0,
  browser: 0,
  changes: 0,
}
let latestEditCount = 0
let latestChangesStatus: string | undefined
let latestTerminalCwd: string | undefined

vi.mock("@/components/conversation/side-panel-terminal", () => ({
  terminalStorageKey: (deviceId: string, sessionId: string, tabId?: string) =>
    tabId ? `${deviceId}:${sessionId}:${tabId}` : `${deviceId}:${sessionId}`,
  ConversationTerminal: (props: { cwd?: string }) => {
    latestTerminalCwd = props.cwd
    return (
      <Profiler id="terminal" onRender={() => { renderCounts.terminal += 1 }}>
        <div data-testid="mock-terminal">{props.cwd ?? ""}</div>
      </Profiler>
    )
  },
}))

vi.mock("@/components/workbench/file-browser", () => ({
  FileTypeIcon: () => <span data-testid="file-icon" />,
  FileBrowser: (props: { initialPath?: string }) => (
    <Profiler id="files" onRender={() => { renderCounts.files += 1 }}>
      <div data-testid="mock-files">{props.initialPath ?? ""}</div>
    </Profiler>
  ),
  FilePreview: (props: { path: string; changeVersion?: number }) => (
    <Profiler id="file-preview" onRender={() => { renderCounts.filePreview += 1 }}>
      <div data-testid="mock-file-preview">{`${props.path}#${props.changeVersion ?? 0}`}</div>
    </Profiler>
  ),
}))

vi.mock("@/components/conversation/side-browser-view", () => ({
  SideBrowserView: (props: { tabId: string; deviceName?: string }) => (
    <Profiler id="browser" onRender={() => { renderCounts.browser += 1 }}>
      <div data-testid="mock-browser">{`${props.tabId}:${props.deviceName ?? ""}`}</div>
    </Profiler>
  ),
}))

vi.mock("@/components/conversation/side-panel-changes", () => ({
  ChangesTab: (props: { edits: readonly unknown[]; sessionStatus?: string; cwd?: string }) => {
    latestEditCount = props.edits.length
    latestChangesStatus = props.sessionStatus
    return (
      <Profiler id="changes" onRender={() => { renderCounts.changes += 1 }}>
        <div data-testid="mock-changes">{`${props.edits.length}:${props.sessionStatus ?? ""}`}</div>
      </Profiler>
    )
  },
}))

import { SidePanel, type PanelTabSpec } from "@/components/conversation/side-panel"
import { SlotRegistry, SlotRegistryContext } from "@/lib/kernel"
import { registerBuiltinSidePanelSlots } from "@/lib/plugins/builtin-sidepanel-slots"
import type { AssistantMessage, Control, Message } from "@/lib/types/v3"

function makeAssistantMessage(index: number): AssistantMessage {
  return {
    id: `m-${index}`,
    seq: index + 1,
    done: false,
    role: "assistant",
    turn_id: "turn-1",
    created_at: "2026-12-25T00:00:00.000Z",
    parts: [{ type: "text", text: `chunk-${index}` }],
  }
}

function makeControl(state: Control["state"]): Control {
  return {
    state,
    steer: "native",
    pending: [],
    queued: [],
    capabilities: { compact: false },
  }
}

function resetCounts() {
  renderCounts.terminal = 0
  renderCounts.files = 0
  renderCounts.filePreview = 0
  renderCounts.browser = 0
  renderCounts.changes = 0
}

describe("SidePanel render isolation via createScopedStoreContext", () => {
  beforeEach(() => {
    resetCounts()
    latestEditCount = 0
    latestChangesStatus = undefined
    latestTerminalCwd = undefined
  })

  afterEach(() => {
    cleanup()
  })

  it("keeps Terminal, Files, FilePreview, and Browser at 0 re-renders during rapid messages streaming and fresh action closures", () => {
    const registry = new SlotRegistry()
    registerBuiltinSidePanelSlots(registry)

    const device = { id: "dev-1", mode_hint: "normal" as const, presence: "online" as const }
    const tabs: PanelTabSpec[] = [
      { id: "tab:diff", kind: "diff" },
      { id: "tab:terminal", kind: "terminal" },
      { id: "tab:files", kind: "files" },
      { id: "tab:file", kind: "file", path: "/repo/src/app.ts" },
      { id: "tab:browser", kind: "browser", url: "http://localhost:3000" },
    ]

    const buildTree = (opts: {
      activeId: string
      messages: Message[]
      control: Control | null
      cwd?: string
      activeFileEditVersion?: number
    }) => (
      <SlotRegistryContext.Provider value={registry}>
        <SidePanel
          tunnelManager={null}
          device={device}
          deviceName="MacBook Pro"
          sessionId="sess-1"
          cwd={opts.cwd ?? "/repo"}
          messages={opts.messages}
          control={opts.control}
          tabs={tabs}
          activeId={opts.activeId}
          activeFileEditVersion={opts.activeFileEditVersion ?? 0}
          // Fresh inline closures every render to prove ref-backed actions cause 0 re-renders.
          onActivate={() => {}}
          onCloseTab={() => {}}
          onNewTab={() => {}}
          onOpenView={() => {}}
          onOpenPath={() => {}}
          onOpenSubagent={() => {}}
          onOpenBrowserUrl={() => {}}
          onBrowserMeta={() => {}}
          onTerminal={() => {}}
          onMissingCwd={() => {}}
          onClose={() => {}}
        />
      </SlotRegistryContext.Provider>
    )

    const view = render(
      buildTree({
        activeId: "tab:diff",
        messages: [makeAssistantMessage(0)],
        control: makeControl("running"),
      }),
    )

    expect(renderCounts).toEqual({
      terminal: 1,
      files: 1,
      filePreview: 1,
      browser: 1,
      changes: 1,
    })
    expect(latestEditCount).toBe(0)
    expect(latestChangesStatus).toBe("running")

    // 1. Stream 10 rapid message & control updates while diff tab is active and
    //    Terminal / Files / FilePreview / Browser tabs stay mounted in the panel.
    resetCounts()
    const streamed: Message[] = [makeAssistantMessage(0)]
    for (let i = 1; i <= 10; i++) {
      streamed.push(makeAssistantMessage(i))
      const snapshot = [...streamed]
      act(() => {
        view.rerender(
          buildTree({
            activeId: "tab:diff",
            messages: snapshot,
            control: makeControl(i === 10 ? "idle" : "running"),
          }),
        )
      })
    }

    expect(renderCounts.terminal).toBe(0)
    expect(renderCounts.files).toBe(0)
    expect(renderCounts.filePreview).toBe(0)
    expect(renderCounts.browser).toBe(0)
    expect(renderCounts.changes).toBe(1) // running → idle
    expect(latestEditCount).toBe(0)
    expect(latestChangesStatus).toBe("idle")

    // 2. Also stream while Terminal is the active tab: Terminal, Files, FilePreview, Browser still 0.
    act(() => {
      view.rerender(
        buildTree({
          activeId: "tab:terminal",
          messages: streamed,
          control: makeControl("running"),
        }),
      )
    })
    resetCounts()
    for (let i = 11; i <= 15; i++) {
      streamed.push(makeAssistantMessage(i))
      const snapshot = [...streamed]
      act(() => {
        view.rerender(
          buildTree({
            activeId: "tab:terminal",
            messages: snapshot,
            control: makeControl("running"),
          }),
        )
      })
    }
    expect(renderCounts.terminal).toBe(0)
    expect(renderCounts.files).toBe(0)
    expect(renderCounts.filePreview).toBe(0)
    expect(renderCounts.browser).toBe(0)
    expect(renderCounts.changes).toBe(0)

    // Cloned tool snapshots and streaming text should not recompute an unchanged patch.
    function streamEdit(content: string, index: number) {
      const message = makeAssistantMessage(16)
      message.parts = [{
        type: "tool", id: "write", title: "Edit", kind: "edit", status: "completed",
        diffs: [{ path: "src/app.ts", old_text: "old", new_text: content }],
      }]
      view.rerender(buildTree({
        activeId: "tab:terminal",
        messages: [...streamed, message, makeAssistantMessage(index + 1)],
        control: makeControl("running"),
      }))
    }
    streamEdit("first", 16)
    expect(renderCounts.changes).toBe(1)
    expect(latestEditCount).toBe(1)
    streamEdit("first", 17)
    expect(renderCounts.changes).toBe(1)
    streamEdit("second", 18)
    expect(renderCounts.changes).toBe(2)
    view.rerender(buildTree({ activeId: "tab:terminal", messages: streamed, control: makeControl("running") }))
    expect(latestEditCount).toBe(0)
    expect(renderCounts.changes).toBe(3)

    // 3. Updating `cwd` notifies only cwd-dependent views; Browser stays at 0.
    resetCounts()
    act(() => {
      view.rerender(
        buildTree({
          activeId: "tab:terminal",
          messages: streamed,
          control: makeControl("running"),
          cwd: "/repo/worktree-b",
        }),
      )
    })
    expect(renderCounts.terminal).toBe(1)
    expect(renderCounts.files).toBe(1)
    expect(renderCounts.filePreview).toBe(1)
    expect(renderCounts.changes).toBe(1)
    expect(renderCounts.browser).toBe(0)
    expect(latestTerminalCwd).toBe("/repo/worktree-b")

    // 4. Parent re-render with unchanged state & brand-new inline callbacks causes 0 view renders.
    resetCounts()
    act(() => {
      view.rerender(
        buildTree({
          activeId: "tab:terminal",
          messages: streamed,
          control: makeControl("running"),
          cwd: "/repo/worktree-b",
        }),
      )
    })
    expect(renderCounts).toEqual({
      terminal: 0,
      files: 0,
      filePreview: 0,
      browser: 0,
      changes: 0,
    })
  })
})
