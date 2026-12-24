import { describe, expect, it, vi } from "vitest"

import {
  normalizeBrowserTabPatch,
  preserveLocalFileTabLines,
  reorderSessionPanelTabs,
} from "@/components/conversation/session-page/side-panel-helpers"
import {
  buildSessionExportFilename,
  classifyWatchError,
  countCompletedFileEdits,
  deriveSessionCapabilities,
  errorText,
} from "@/components/conversation/session-page/types"
import { buildSessionComposerCommands } from "@/components/conversation/session-page/use-session-messaging"
import type { PanelTabSpec } from "@/components/conversation/side-panel"
import { ControlApiError } from "@/lib/api/control-http"
import { SessionExpiredError } from "@/lib/auth/session"
import { PairingError } from "@/lib/mesh/pairing"
import type { Control, Message, Session } from "@/lib/types/v3"

describe("session-page pure helpers", () => {
  it("classifies terminal vs retryable watch errors accurately", () => {
    expect(classifyWatchError(new PairingError("e2e_not_paired", "Not paired"))).toEqual({
      code: "e2e_not_paired",
      message: "Not paired",
      terminal: true,
    })
    expect(classifyWatchError(new PairingError("e2e_handshake_failed", "Transient handshake"))).toEqual({
      code: "e2e_handshake_failed",
      message: "Transient handshake",
      terminal: false,
    })
    expect(classifyWatchError(new SessionExpiredError("Expired")).terminal).toBe(true)
    expect(classifyWatchError(new ControlApiError(403, "forbidden", "Forbidden")).terminal).toBe(true)
    expect(classifyWatchError(new ControlApiError(404, "not_found", "Missing")).terminal).toBe(true)
    expect(classifyWatchError(new ControlApiError(503, "unavailable", "Unavailable")).terminal).toBe(false)
    expect(classifyWatchError(new Error("socket reset"))).toEqual({
      code: "watch_error",
      message: "socket reset",
      terminal: false,
    })
    expect(errorText("plain-failure")).toBe("plain-failure")
  })

  it("counts completed tool diffs touching a resolved file path", () => {
    const messages: Message[] = [
      {
        id: "m1",
        seq: 1,
        done: true,
        role: "assistant",
        turn_id: "u1",
        created_at: "2026-01-01T00:00:00Z",
        parts: [
          {
            type: "tool",
            id: "c1",
            title: "Edit",
            kind: "edit",
            status: "completed",
            diffs: [{ path: "src/app.ts", new_text: "a" }, { path: "README.md", new_text: "b" }],
          },
        ],
      },
      {
        id: "m2",
        seq: 2,
        done: false,
        role: "assistant",
        turn_id: "u1",
        created_at: "2026-01-01T00:00:01Z",
        parts: [
          {
            type: "tool",
            id: "c2",
            title: "Edit",
            kind: "edit",
            status: "in_progress",
            diffs: [{ path: "/repo/src/app.ts", new_text: "c" }],
          },
        ],
      },
      {
        id: "m3",
        seq: 3,
        done: true,
        role: "assistant",
        turn_id: "u1",
        created_at: "2026-01-01T00:00:02Z",
        parts: [
          {
            type: "tool",
            id: "c3",
            title: "Edit",
            kind: "edit",
            status: "completed",
            diffs: [{ path: "/repo/src/app.ts", new_text: "d" }],
          },
        ],
      },
    ]
    expect(countCompletedFileEdits(messages, "/repo/src/app.ts", "/repo")).toBe(2)
    expect(countCompletedFileEdits(messages, "README.md", "/repo")).toBe(1)
    expect(countCompletedFileEdits(messages, "other.ts", "/repo")).toBe(0)
  })

  it("sanitizes JSON export filenames and derives default vs explicit session capabilities", () => {
    expect(buildSessionExportFilename("Fix: a/b*c?d", "ses_1")).toBe("Fix_ a_b_c_d.json")
    expect(buildSessionExportFilename("", "ses:1")).toBe("ses_1.json")

    expect(deriveSessionCapabilities(null, null)).toEqual({
      canRename: true,
      canFork: true,
      canRewind: true,
      canQueue: true,
      canInterrupt: true,
      canSetSelections: true,
      canAttachImage: true,
      canAttachFile: true,
      canCompact: false,
    })

    const session = {
      id: "ses_1",
      agent: "codex",
      capabilities: {
        rename: { available: false },
        fork: { available: false },
        input_image: { available: false },
      },
    } as unknown as Session
    const control = {
      state: "idle",
      steer: "interrupt",
      pending: [],
      queued: [],
      capabilities: { compact: true },
    } as unknown as Control
    expect(deriveSessionCapabilities(session, control)).toMatchObject({
      canRename: false,
      canFork: false,
      canAttachImage: false,
      canAttachFile: true,
      canCompact: true,
    })
  })

  it("merges device slash commands with client fallback commands without duplicates", async () => {
    const runActionCommand = vi.fn().mockResolvedValue(true)
    const runTurnCommand = vi.fn().mockResolvedValue(true)
    const compact = vi.fn()
    const rename = vi.fn().mockResolvedValue(undefined)
    const forkAt = vi.fn()
    const handleStop = vi.fn()

    const cmds = buildSessionComposerCommands({
      rawCommands: [
        { id: "review", name: "/review", description: "Review code", execution: "turn" },
        { id: "compact", name: "/Compact", description: "Device compact", execution: "action" },
        { id: "disabled-cmd", name: "/skip", description: "Disabled", execution: "turn", disabled: true },
        { id: "dup", name: "REVIEW", description: "Duplicate", execution: "turn" },
      ],
      canCompact: true,
      canRename: true,
      canFork: true,
      canInterrupt: true,
      running: true,
      lastAssistantId: "msg_a1",
      runActionCommand,
      runTurnCommand,
      compact,
      rename,
      forkAt,
      handleStop,
      t: (k) => k,
    })

    expect(cmds.map((c) => c.name)).toEqual(["review", "Compact", "rename", "fork", "stop"])
    expect(cmds[0]?.allowAttachments).toBe(true)
    expect(cmds[1]?.allowAttachments).toBeUndefined()

    await cmds[0]?.run("pr 42", "auto")
    expect(runTurnCommand).toHaveBeenCalledWith({ id: "review", name: "review", args: "pr 42" }, "auto")

    await cmds[1]?.run("", "auto")
    expect(runActionCommand).toHaveBeenCalledWith("compact", undefined)

    await cmds[2]?.run("New Title", "auto")
    expect(rename).toHaveBeenCalledWith("New Title")

    cmds[3]?.run("", "auto")
    expect(forkAt).toHaveBeenCalledWith("msg_a1")

    cmds[4]?.run("", "auto")
    expect(handleStop).toHaveBeenCalledTimes(1)
  })

  it("reorders panel tabs, preserves local file line jumps, and normalizes browser metadata patches", () => {
    const tabs: PanelTabSpec[] = [
      { id: "t1", kind: "files" },
      { id: "t2", kind: "file", path: "/a.ts", line: 42, lineNonce: 3 },
      { id: "t3", kind: "browser", url: "http://localhost:3000", title: "App" },
    ]
    expect(reorderSessionPanelTabs(tabs, ["t1", "t2", "t3"])).toBeNull()
    expect(reorderSessionPanelTabs(tabs, ["t3", "t1"])?.map((t) => t.id)).toEqual(["t3", "t1", "t2"])

    const hydrated = preserveLocalFileTabLines(
      [
        { id: "t1", kind: "files" },
        { id: "t2", kind: "file", path: "/a.ts" },
      ],
      tabs
    )
    expect(hydrated[1]).toEqual({ id: "t2", kind: "file", path: "/a.ts", line: 42, lineNonce: 3 })

    expect(normalizeBrowserTabPatch({ url: "http://localhost:3000", title: "App" }, { title: "  App  " })).toBeNull()
    expect(
      normalizeBrowserTabPatch({ url: "http://localhost:3000", title: "App" }, { title: "  Docs  " })
    ).toEqual({ title: "Docs" })
  })
})
