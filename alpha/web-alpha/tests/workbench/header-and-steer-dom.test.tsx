// @vitest-environment happy-dom

/**
 * Interactive DOM regression suite for:
 *  - Windows native titlebar clearance (`clearWinTitlebar`) on `ConversationHeader` & `SidePanel`
 *  - Read-only `ConversationHeader` title (rename via menu only) + agent icon with device color dot
 *  - Steered messages inside `Thread` rendering attachments, omitting empty text bubbles, and
 *    collapsing long text through shared `UserTurn`
 */

import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/sessions/dev_1/claude:s1",
}))

import { ConversationHeader } from "@/components/conversation/conversation-header"
import { ThreadEnvContext, type ThreadEnv } from "@/components/conversation/env"
import { SidePanel, type PanelTabSpec } from "@/components/conversation/side-panel"
import { Thread, type ThreadItem } from "@/components/conversation/thread"
import { setLocale } from "@/components/i18n-provider"
import { SidebarProvider } from "@/components/ui/sidebar"
import { SlotRegistry, SlotRegistryContext } from "@/lib/kernel"
import { registerBuiltinSidePanelSlots } from "@/lib/plugins/builtin-sidepanel-slots"
import { WorkbenchContext, type WorkbenchContextValue } from "@/lib/state/workbench-context"
import type { TimelineState } from "@/lib/timeline/store"
import type { AssistantMessage, Session, UserMessage } from "@/lib/types/v3"

afterEach(() => {
  cleanup()
})

const PlainItem: ThreadItem = ({ id, children }) => <div data-item-id={id}>{children}</div>

function stubWorkbenchValue(): WorkbenchContextValue {
  return {
    devices: [
      {
        id: "dev_1",
        name: "Mac Studio",
        color: "sky",
        presence: "online",
        mode_hint: "normal",
        platform: "macos",
        connector_version: "3.0.1",
        created_at: "2026-12-20T00:00:00Z",
        last_seen_at: "2026-12-20T00:00:00Z",
      },
    ],
    preferences: { deviceColors: {} },
  } as unknown as WorkbenchContextValue
}

function makeSession(): Session {
  return {
    id: "claude:s1",
    agent: "claude",
    title: "Header & Steer DOM Test",
    device: { id: "dev_1", name: "Mac Studio" },
    cwd: "/workspace/demo",
    message_count: 4,
    config: [],
    created_at: "2026-12-20T00:00:00Z",
    updated_at: "2026-12-20T00:00:00Z",
  }
}

describe("Windows titlebar clearance & header identity (DOM)", () => {
  it("toggles desktop-win-header-end via clearWinTitlebar and keeps title non-clickable with device color dot", () => {
    setLocale("en")
    const rename = vi.fn(async () => undefined)
    const actions = {
      rename,
      togglePin: vi.fn(),
      details: vi.fn(),
      copyId: vi.fn(),
      exportJson: vi.fn(),
      toggleHide: vi.fn(),
    }

    const renderHeader = (clearWinTitlebar: boolean) =>
      render(
        <WorkbenchContext.Provider value={stubWorkbenchValue()}>
          <SidebarProvider defaultOpen>
            <ConversationHeader
              title="Fix Windows titlebar overlap"
              deviceId="dev_1"
              deviceName="Mac Studio"
              agent="claude"
              agentName="Claude Code"
              state="idle"
              encrypted={false}
              paired={false}
              pinned={false}
              panelOpen={false}
              onTogglePanel={() => undefined}
              canCompact={false}
              pendingCount={0}
              readOnly={false}
              clearWinTitlebar={clearWinTitlebar}
              actions={actions}
            />
          </SidebarProvider>
        </WorkbenchContext.Provider>
      )

    const { container, rerender } = renderHeader(true)
    const dragBar = container.querySelector(".desktop-drag")
    expect(dragBar?.className).toContain("desktop-win-header-end")

    // Agent icon + device color dot badge
    const badge = container.querySelector('[role="img"][aria-label="Claude Code · Mac Studio"]')
    expect(badge).toBeTruthy()
    expect(badge?.querySelector(".rounded-full")).toBeTruthy()

    // Title is a non-clickable <span> (clicking it must NOT open inline rename input)
    const titleEl = screen.getByText("Fix Windows titlebar overlap")
    expect(titleEl.tagName).toBe("SPAN")
    expect(titleEl.closest("button")).toBeNull()
    fireEvent.click(titleEl)
    expect(container.querySelector("input")).toBeNull()
    expect(rename).not.toHaveBeenCalled()

    // When a right desktop panel is docked open, clearWinTitlebar=false drops desktop-win-header-end
    rerender(
      <WorkbenchContext.Provider value={stubWorkbenchValue()}>
        <SidebarProvider defaultOpen>
          <ConversationHeader
            title="Fix Windows titlebar overlap"
            deviceId="dev_1"
            deviceName="Mac Studio"
            agent="claude"
            agentName="Claude Code"
            state="idle"
            encrypted={false}
            paired={false}
            pinned={false}
            panelOpen
            onTogglePanel={() => undefined}
            canCompact={false}
            pendingCount={0}
            readOnly={false}
            clearWinTitlebar={false}
            actions={actions}
          />
        </SidebarProvider>
      </WorkbenchContext.Provider>
    )
    expect(container.querySelector(".desktop-drag")?.className).not.toContain("desktop-win-header-end")
  })

  it("toggles desktop-win-tablist-end on SidePanel based on clearWinTitlebar", () => {
    setLocale("en")
    const registry = new SlotRegistry()
    registerBuiltinSidePanelSlots(registry)
    const tabs: PanelTabSpec[] = [{ id: "tab-1", kind: "blank" }]

    const renderPanel = (clearWinTitlebar: boolean) => (
      <SlotRegistryContext.Provider value={registry}>
        <SidePanel
          tunnelManager={null}
          device={null}
          sessionId="claude:s1"
          cwd="/workspace/demo"
          messages={[]}
          control={null}
          tabs={tabs}
          activeId="tab-1"
          clearWinTitlebar={clearWinTitlebar}
          onActivate={() => undefined}
          onCloseTab={() => undefined}
          onNewTab={() => undefined}
          onOpenView={() => undefined}
          onOpenPath={() => undefined}
          onOpenSubagent={() => undefined}
          onTerminal={() => undefined}
          onClose={() => undefined}
        />
      </SlotRegistryContext.Provider>
    )

    const { container, rerender } = render(renderPanel(true))
    expect(container.querySelector('[data-slot="panel-tablist"]')?.className).toContain(
      "desktop-win-tablist-end"
    )

    rerender(renderPanel(false))
    expect(container.querySelector('[data-slot="panel-tablist"]')?.className).not.toContain(
      "desktop-win-tablist-end"
    )
  })

  it("renders 1-click release conversation button only when canReleaseLock is true, disables when running/releasing, and calls actions.releaseLock", () => {
    setLocale("en")
    const releaseLock = vi.fn()
    const baseActions = {
      rename: vi.fn(async () => undefined),
      togglePin: vi.fn(),
      releaseLock,
      details: vi.fn(),
      copyId: vi.fn(),
      exportJson: vi.fn(),
      toggleHide: vi.fn(),
    }

    const renderHeader = (opts: {
      canReleaseLock?: boolean
      releaseLockDisabled?: boolean
      releasingLock?: boolean
      state?: "idle" | "running"
    }) => (
      <WorkbenchContext.Provider value={stubWorkbenchValue()}>
        <SidebarProvider defaultOpen>
          <ConversationHeader
            title="Release button test"
            deviceId="dev_1"
            deviceName="Mac Studio"
            agent="custom"
            agentName="Custom"
            state={opts.state ?? "idle"}
            encrypted={false}
            paired={false}
            pinned={false}
            panelOpen={false}
            onTogglePanel={() => undefined}
            canCompact={false}
            canReleaseLock={opts.canReleaseLock}
            releaseLockDisabled={opts.releaseLockDisabled}
            releasingLock={opts.releasingLock}
            pendingCount={0}
            readOnly={false}
            actions={baseActions}
          />
        </SidebarProvider>
      </WorkbenchContext.Provider>
    )

    // Hidden when canReleaseLock is false/omitted
    const { rerender } = render(renderHeader({ canReleaseLock: false }))
    expect(screen.queryByRole("button", { name: "Release conversation" })).toBeNull()

    // Visible and clickable when canReleaseLock is true and idle
    rerender(renderHeader({ canReleaseLock: true, state: "idle" }))
    const releaseBtn = screen.getByRole("button", { name: "Release conversation" }) as HTMLButtonElement
    expect(releaseBtn.disabled).toBe(false)
    fireEvent.click(releaseBtn)
    expect(releaseLock).toHaveBeenCalledTimes(1)

    // Disabled with running copy when session is running
    rerender(renderHeader({ canReleaseLock: true, state: "running" }))
    const runningBtn = screen.getByRole("button", {
      name: "Wait for reply to finish before releasing",
    }) as HTMLButtonElement
    expect(runningBtn.disabled).toBe(true)

    // Disabled when adapter marks release_disabled
    rerender(renderHeader({ canReleaseLock: true, releaseLockDisabled: true, state: "idle" }))
    expect(
      (screen.getByRole("button", { name: "Wait for reply to finish before releasing" }) as HTMLButtonElement).disabled,
    ).toBe(true)

    // Disabled with releasing copy while request is in-flight
    rerender(renderHeader({ canReleaseLock: true, releasingLock: true, state: "idle" }))
    expect((screen.getByRole("button", { name: "Releasing…" }) as HTMLButtonElement).disabled).toBe(true)
  })
})

describe("Thread steer attachments & UserTurn rendering (DOM)", () => {
  it("renders steered attachment-only message without an empty text bubble and preserves long-text steer content", () => {
    setLocale("en")
    const session = makeSession()
    const env: ThreadEnv = {
      me: "Test User",
      approvals: "inline",
      reduceMotion: true,
      imageSrc: () => "",
      answer: () => undefined,
      open: () => undefined,
      copy: () => undefined,
      sessionMeta: session,
    }

    const userStart: UserMessage = {
      id: "u1",
      role: "user",
      seq: 1,
      done: true,
      created_at: "2026-12-20T00:00:01Z",
      parts: [{ type: "text", text: "Start task" }],
    }
    const assistantStep: AssistantMessage = {
      id: "a1",
      role: "assistant",
      seq: 2,
      turn_id: "turn_1",
      done: true,
      created_at: "2026-12-20T00:00:02Z",
      parts: [{ type: "text", text: "Working on it…" }],
    }
    const steerAttachmentOnly: UserMessage = {
      id: "u-steer-file",
      role: "user",
      seq: 3,
      done: true,
      steered: true,
      created_at: "2026-12-20T00:00:03Z",
      parts: [
        {
          type: "file",
          name: "spec-notes.md",
          mime: "text/markdown",
          size: 2048,
          path: "/workspace/demo/spec-notes.md",
        },
      ],
    }
    const longSteerText = Array.from({ length: 14 }, (_, i) => `Steer line ${i + 1}: verify boundary handling`).join("\n")
    const steerLongText: UserMessage = {
      id: "u-steer-long",
      role: "user",
      seq: 4,
      done: true,
      steered: true,
      created_at: "2026-12-20T00:00:04Z",
      parts: [{ type: "text", text: longSteerText }],
    }

    const state: TimelineState = {
      session,
      messages: [userStart, assistantStep, steerAttachmentOnly, steerLongText],
      outgoing: [],
      requests: {},
      control: { state: "running", steer: "native", pending: [], queued: [] },
      has_more: false,
      loadingOlder: false,
      epoch: 1,
      recentPrependedBeforeSeq: undefined,
    }

    const { container } = render(
      <ThreadEnvContext.Provider value={env}>
        <Thread state={state} Item={PlainItem} />
      </ThreadEnvContext.Provider>
    )

    // Steered attachment renders cleanly via UserAttachment inside UserTurn.
    expect(screen.getByText("spec-notes.md")).toBeTruthy()
    // Long steered message renders its text content through shared UserTurn.
    expect(container.textContent).toContain("Steer line 1: verify boundary handling")
    expect(container.textContent).toContain("Steer line 14: verify boundary handling")
    // Empty text bubble is omitted for attachment-only steer: only 2 text bubbles exist (u1 + u-steer-long).
    const bubbles = container.querySelectorAll('[data-slot="bubble-content"]')
    expect(bubbles.length).toBe(2)
  })
})
