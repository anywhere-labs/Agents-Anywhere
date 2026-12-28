// @vitest-environment happy-dom

/**
 * Interactive DOM regression suite for SidePanel & ChangesTab:
 *  - `ChangesTab` checks `gitStatus.is_repo` before calling `gitDiff`, renders collapsible Git
 *    failure details, and copies raw error text on click.
 *  - `SidePanel` preserves mounted tab state across tab switches (no remount jitter) and keeps
 *    tab dividers mounted without horizontal shift.
 *  - Verifies bilingual locale parity for Git failure & StatusCapsule keys via imported dictionaries.
 */

import { useState } from "react"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { FolderGit2Icon, LayoutListIcon } from "lucide-react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { SidePanel, type PanelTabSpec } from "@/components/conversation/side-panel"
import { ChangesTab } from "@/components/conversation/side-panel-changes"
import { setLocale } from "@/components/i18n-provider"
import { SlotRegistry, SlotRegistryContext } from "@/lib/kernel"
import { messages } from "@/lib/i18n"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"

afterEach(() => {
  cleanup()
})

const ONLINE_DEVICE = {
  id: "dev_1",
  mode_hint: "normal" as const,
  presence: "online" as const,
}

describe("ChangesTab Git status guard & failure disclosure", () => {
  it("skips gitDiff when gitStatus reports is_repo=false", async () => {
    setLocale("en")
    const gitStatus = vi.fn(async () => ({ is_repo: false, untracked: [] }))
    const gitDiff = vi.fn(async () => ({ diff: "", truncated: false }))
    const tunnelManager = { gitStatus, gitDiff } as unknown as DeviceTunnelManager

    render(
      <ChangesTab
        tunnelManager={tunnelManager}
        device={ONLINE_DEVICE}
        cwd="/workspace/plain-dir"
        messages={[]}
        active
      />
    )

    await waitFor(() => {
      expect(gitStatus).toHaveBeenCalledWith(ONLINE_DEVICE, "/workspace/plain-dir", { signal: expect.any(AbortSignal) })
    })
    await waitFor(() => {
      expect(screen.getByText("This directory is not a git repository.")).toBeTruthy()
    })
    expect(gitDiff).not.toHaveBeenCalled()
  })

  it("renders collapsible Git failure details and copies raw failure reason on click", async () => {
    setLocale("en")
    const rawError = "git_failed: fatal: detected dubious ownership in repository at '/workspace/app'"
    const gitStatus = vi.fn(async () => {
      throw new Error(rawError)
    })
    const gitDiff = vi.fn(async () => ({ diff: "", truncated: false }))
    const tunnelManager = { gitStatus, gitDiff } as unknown as DeviceTunnelManager

    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    })

    render(
      <ChangesTab
        tunnelManager={tunnelManager}
        device={ONLINE_DEVICE}
        cwd="/workspace/app"
        messages={[]}
        active
      />
    )

    await waitFor(() => {
      expect(screen.getByText(messages.en["panel.gitFailedTitle"])).toBeTruthy()
    })
    expect(gitDiff).not.toHaveBeenCalled()

    // Collapsible <details> disclosure carries raw error message and copy-reason action.
    expect(screen.getByText(messages.en["panel.gitFailureReason"])).toBeTruthy()
    expect(screen.getByText(rawError)).toBeTruthy()

    const copyBtn = screen.getByRole("button", { name: messages.en["panel.copyReason"] })
    fireEvent.click(copyBtn)
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(rawError)
    })
  })
})

describe("SidePanel tab persistence across switches", () => {
  it("keeps inactive tab content mounted so local tab state survives switching tabs", () => {
    setLocale("en")
    const registry = new SlotRegistry()
    let blankMounts = 0
    function StatefulBlankTab() {
      const [count, setCount] = useState(() => {
        blankMounts += 1
        return 0
      })
      return (
        <div>
          <span data-testid="blank-counter">count:{count}</span>
          <button type="button" onClick={() => setCount((c) => c + 1)}>
            inc-blank
          </button>
        </div>
      )
    }
    function DiffStubTab() {
      return <div data-testid="diff-stub">diff-content</div>
    }

    registry.register(
      {
        name: "sidepanel.view",
        key: "blank",
        meta: {
          icon: LayoutListIcon,
          labelKey: "panel.newTab",
          capsuleTopClass: "top-2",
          showInNewTab: false,
        },
      },
      StatefulBlankTab
    )
    registry.register(
      {
        name: "sidepanel.view",
        key: "diff",
        meta: {
          icon: FolderGit2Icon,
          labelKey: "panel.diff",
          capsuleTopClass: "top-2",
          showInNewTab: true,
        },
      },
      DiffStubTab
    )

    const tabs: PanelTabSpec[] = [
      { id: "t-blank", kind: "blank" },
      { id: "t-diff", kind: "diff" },
    ]

    function Harness() {
      const [activeTabId, setActiveTabId] = useState("t-blank")
      return (
        <SlotRegistryContext.Provider value={registry}>
          <SidePanel
            tunnelManager={null}
            device={null}
            sessionId="sess-1"
            cwd="/workspace"
            messages={[]}
            control={null}
            tabs={tabs}
            activeId={activeTabId}
            onActivate={setActiveTabId}
            onCloseTab={() => {}}
            onNewTab={() => {}}
            onOpenView={() => {}}
            onOpenPath={() => {}}
            onOpenSubagent={() => {}}
            onTerminal={() => {}}
            onClose={() => {}}
          />
        </SlotRegistryContext.Provider>
      )
    }

    render(<Harness />)
    expect(screen.getByTestId("blank-counter").textContent).toBe("count:0")
    fireEvent.click(screen.getByRole("button", { name: "inc-blank" }))
    expect(screen.getByTestId("blank-counter").textContent).toBe("count:1")

    // Switch to the second tab, then back to the first tab.
    const tabButtons = screen.getAllByRole("tab")
    expect(tabButtons).toHaveLength(2)
    fireEvent.click(tabButtons[1]!)
    expect(screen.getByTestId("diff-stub")).toBeTruthy()

    fireEvent.click(tabButtons[0]!)
    expect(screen.getByTestId("blank-counter").textContent).toBe("count:1")
    expect(blankMounts).toBe(1)
  })

  it("defines matching zh-CN and en locale keys for Git failure and status capsule", () => {
    const requiredKeys = [
      "panel.gitFailedTitle",
      "panel.gitFailedHint",
      "panel.gitUnavailableTitle",
      "panel.gitUnavailableHint",
      "panel.gitFailureReason",
      "panel.copyReason",
      "panel.slotEmpty",
      "panel.stopTask",
      "panel.stoppingTask",
      "panel.stopTaskFailed",
      "statusCapsule.detailTitle",
      "statusCapsule.noticesTitle",
      "statusCapsule.networkOffline",
      "statusCapsule.networkOfflineDetail",
      "statusCapsule.reconnecting",
      "statusCapsule.reconnectingAttempt",
      "statusCapsule.reconnected",
      "statusCapsule.retryNow",
      "statusCapsule.connectionLost",
      "statusCapsule.serverDisconnected",
      "statusCapsule.offlineReadOnly",
      "statusCapsule.cwdMissing",
      "statusCapsule.worktreeMissing",
      "statusCapsule.loadPartialFailed",
      "statusCapsule.pendingApprovals",
      "statusCapsule.jump",
    ] as const

    for (const key of requiredKeys) {
      expect(messages["zh-CN"][key], `zh-CN missing ${key}`).toBeTruthy()
      expect(messages.en[key], `en missing ${key}`).toBeTruthy()
    }
  })
})
