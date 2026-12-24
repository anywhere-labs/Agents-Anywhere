import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"

import { StatusCapsule, type StatusCapsuleItem } from "@/components/workbench/status-capsule"
import { StatusCapsuleRegistry } from "@/components/workbench/status-capsule-context"
import { ControlApiError } from "@/lib/api/control-http"
import { SessionExpiredError } from "@/lib/auth/session"
import { PairingError } from "@/lib/mesh/pairing"
import { isTerminalStreamError } from "@/lib/platform/reconnect-policy"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

describe("StatusCapsuleRegistry", () => {
  it("orders notices by source priority then severity and deduplicates by id", () => {
    const reg = new StatusCapsuleRegistry()
    reg.set(
      "sub",
      [
        { id: "warn-1", tone: "warning", label: "Warning" },
        { id: "err-1", tone: "danger", label: "Danger" },
      ],
      50
    )
    reg.set(
      "primary",
      [
        { id: "reconn", tone: "info", icon: "reconnecting", label: "Reconnecting" },
        { id: "err-1", tone: "danger", label: "Higher-priority Danger" },
      ],
      80
    )

    expect(reg.getSnapshot().map((i) => `${i.id}:${i.label}`)).toEqual([
      "reconn:Reconnecting",
      "err-1:Higher-priority Danger",
      "warn-1:Warning",
    ])
  })

  it("refreshes action callbacks in place without notifying subscribers when visible fields are unchanged", () => {
    const reg = new StatusCapsuleRegistry()
    const listener = vi.fn()
    reg.subscribe(listener)

    const cb1 = vi.fn()
    const cb2 = vi.fn()
    const base: StatusCapsuleItem = {
      id: "panel-err",
      tone: "danger",
      label: "Panel sync interrupted",
      technicalDetail: "boom",
      action: { label: "Retry now", onClick: cb1 },
    }
    reg.set("panel", [base], 70)
    expect(listener).toHaveBeenCalledTimes(1)

    // Same visible payload, fresh callback closure: no subscriber churn, yet callback is updated.
    reg.set("panel", [{ ...base, action: { label: "Retry now", onClick: cb2 } }], 70)
    expect(listener).toHaveBeenCalledTimes(1)
    reg.getSnapshot()[0]?.action?.onClick()
    expect(cb1).not.toHaveBeenCalled()
    expect(cb2).toHaveBeenCalledTimes(1)

    reg.remove("panel")
    expect(listener).toHaveBeenCalledTimes(2)
    expect(reg.getSnapshot()).toEqual([])
  })
})

describe("isTerminalStreamError", () => {
  it("treats pairing, auth, not-found, and method-not-found errors as terminal", () => {
    expect(isTerminalStreamError(new PairingError("e2e_not_paired", "unpaired"))).toBe(true)
    expect(isTerminalStreamError(new PairingError("e2e_required_locally", "locked"))).toBe(true)
    expect(isTerminalStreamError(new PairingError("tunnel_revoked", "revoked"))).toBe(true)
    expect(isTerminalStreamError(new SessionExpiredError())).toBe(true)
    expect(isTerminalStreamError(new ControlApiError(401, "unauthorized", "Unauthorized"))).toBe(true)
    expect(isTerminalStreamError(new ControlApiError(404, "not_found", "Not found"))).toBe(true)
    expect(isTerminalStreamError({ code: "method_not_found", message: "unsupported" })).toBe(true)
    expect(isTerminalStreamError({ code: "permission_denied", message: "denied" })).toBe(true)
  })

  it("treats transient disconnects, 5xx responses, and E2EE handshake drops as retryable", () => {
    expect(isTerminalStreamError(new PairingError("e2e_handshake_failed", "dropped"))).toBe(false)
    expect(isTerminalStreamError(new ControlApiError(503, "unavailable", "Unavailable"))).toBe(false)
    expect(isTerminalStreamError(new Error("WebSocket closed unexpectedly"))).toBe(false)
    expect(isTerminalStreamError({ code: "deadline_exceeded", message: "timeout" })).toBe(false)
  })
})

describe("StatusCapsule responsive container sizing & scoped wiring", () => {
  it("sizes pill and popover relative to its host container query so narrow side panels never clip", () => {
    const html = renderToStaticMarkup(
      <StatusCapsule
        items={[
          {
            id: "slot-reconnecting",
            tone: "info",
            icon: "reconnecting",
            label: "面板同步重连中…",
            detail: "连接中断，正在自动重试（第 2 次）…",
            action: { label: "立即重试", onClick: () => undefined },
          },
        ]}
      />
    )
    expect(html).toContain("@container/capsule")
    expect(html).toContain("100cqi")
  })

  it("wires auto-reconnect and scoped floating status capsules across side panel, device page, and logs", () => {
    const panelNewTab = readFileSync(path.join(root, "components/conversation/panel-new-tab.tsx"), "utf8")
    expect(panelNewTab).toContain("sleepAbortableWithWake")
    expect(panelNewTab).toContain('useStatusCapsuleNotice("panel-slots"')
    expect(panelNewTab).not.toContain("border-destructive/25 bg-destructive/5")

    const devicePage = readFileSync(path.join(root, "app/(workbench)/devices/[deviceId]/page.tsx"), "utf8")
    expect(devicePage).toContain("sleepAbortableWithWake")
    expect(devicePage).toContain('useStatusCapsuleNotice("device-page"')
    expect(devicePage).not.toContain("border-destructive/25 bg-destructive/5")

    const logsPanel = readFileSync(path.join(root, "components/workbench/device-logs-panel.tsx"), "utf8")
    expect(logsPanel).toContain("sleepAbortableWithWake")
    expect(logsPanel).toContain('useStatusCapsuleNotice("device-logs"')

    const sidePanel = readFileSync(path.join(root, "components/conversation/side-panel.tsx"), "utf8")
    expect(sidePanel).toContain("<StatusCapsuleScope>")
    expect(sidePanel).toContain("panelStatusCapsuleClass(activeTab?.kind, slotRegistry)")
    expect(sidePanel).toContain("<ScopedStatusCapsule className={activeCapsuleClass} />")

    const shell = readFileSync(path.join(root, "components/workbench/workbench-shell.tsx"), "utf8")
    expect(shell).toContain("<StatusCapsuleScope>")
  })

  it("removes redundant inline loading/starting text hints on NewConversation and routes offline/unpaired notices to StatusCapsule", () => {
    const newConv = readFileSync(path.join(root, "components/workbench/new-conversation.tsx"), "utf8")
    expect(newConv).not.toContain('t("newConv.loadingAgents")')
    expect(newConv).not.toContain('t("common.loading")')
    expect(newConv).toContain('t("statusCapsule.deviceOffline")')
    expect(newConv).toContain('t("statusCapsule.deviceUnpaired")')
    // Only Composer placeholder references newConv.starting (no duplicate spinner paragraph below Composer).
    const startingMatches = newConv.match(/t\("newConv\.starting"\)/g) ?? []
    expect(startingMatches).toHaveLength(1)
  })
})
