import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

describe("Panel command logs, Git failure disclosure, and floating status capsule", () => {
  it("keeps document and log SlotCard subscriptions strictly on-demand until expanded", () => {
    const src = readFileSync(path.join(root, "components/conversation/panel-new-tab.tsx"), "utf8")
    expect(src).toContain("enabled: active && Boolean(watchSlotFn) && (isChecklist || open)")
    expect(src).toContain("preserveWhileDisabled: true")
    // Collapsed log rows render from slot summary (ScrollTextIcon unless slot.status === 'running')
    expect(src).toContain('if (slot.kind === "log")')
    expect(src).toContain('slot.status === "running"')
    expect(src).toContain("slot.capabilities?.interrupt?.available")
    expect(src).toContain("tunnelManager")
    expect(src).toContain(".stopSlot(device, sessionId, slot.id)")
    expect(src).toContain("setRetryNonce")

    const tunnelSrc = readFileSync(path.join(root, "lib/mesh/device-tunnel.ts"), "utf8")
    expect(tunnelSrc).toContain("async stopSlot(")
    expect(tunnelSrc).toContain(".interrupt(sessionId, slotId)")
  })

  it("prevents side-panel tab-bar horizontal shift and new-tab remount jitter across tab switches", () => {
    const sidePanelSrc = readFileSync(path.join(root, "components/conversation/side-panel.tsx"), "utf8")
    const sidePanelSlotsSrc = readFileSync(path.join(root, "lib/plugins/builtin-sidepanel-slots.tsx"), "utf8")
    const orchesPanelSrc = readFileSync(path.join(root, "components/orches/orches-side-panel.tsx"), "utf8")
    const virtualSrc = readFileSync(path.join(root, "components/conversation/virtual.tsx"), "utf8")
    // Keep the 5px tab divider mounted and toggle color only so switching tabs never shifts neighbors by 5px.
    expect(sidePanelSrc).toContain('divider ? "bg-border" : "bg-transparent"')
    expect(orchesPanelSrc).toContain('divider ? "bg-border" : "bg-transparent"')
    // Keep PanelNewTab / ChangesTab / SubagentPanelView mounted while hidden so git status, slots, and scroll stay stable.
    expect(sidePanelSlotsSrc).toContain("<PanelNewTab")
    expect(sidePanelSlotsSrc).toContain("currentTabId={tab.id}")
    expect(sidePanelSlotsSrc).toContain("active={active}")
    expect(sidePanelSrc).not.toContain("if (!active) return null")
    // Virtual list observer ignores synthetic 0x0 rootBounds fired while a mounted tab is hidden via display: none.
    expect(virtualSrc).toContain("e.rootBounds.width === 0 && e.rootBounds.height === 0")
  })

  it("checks gitStatus.is_repo before gitDiff and renders collapsible Git failure details", () => {
    const src = readFileSync(path.join(root, "components/conversation/side-panel-changes.tsx"), "utf8")
    expect(src).toContain("const statusRes = await tunnelManager.gitStatus(device, activeCwd)")
    expect(src).toContain("if (!statusRes?.is_repo)")
    expect(src).toContain('t("panel.gitFailedTitle")')
    expect(src).toContain('t("panel.gitUnavailableTitle")')
    expect(src).toContain('t("panel.gitFailureReason")')
    expect(src).toContain('className="aa-disclosure')
    expect(src).toContain('t("panel.copyReason")')
  })

  it("wires SessionPage watch loop to sleepAbortableWithWake and mounts unified StatusCapsule", () => {
    const sessionPage = readFileSync(
      path.join(root, "app/(workbench)/sessions/[deviceId]/[sessionId]/page.tsx"),
      "utf8"
    )
    expect(sessionPage).toContain("sleepAbortableWithWake(")
    expect(sessionPage).toContain("jitteredBackoffMs(")
    expect(sessionPage).toContain("useForegroundWake()")
    expect(sessionPage).toContain("<MessageScrollerProvider")
    expect(sessionPage).toContain("<SessionStatusCapsule")
    expect(sessionPage).toContain("statusCapsule.pendingApprovals")
    // Old bottom connection-lost bar above composer should be replaced by the top floating capsule
    expect(sessionPage).not.toContain('t("conv.connectionLost"')
  })

  it("mounts GlobalStatusCapsule in WorkbenchShell and suppresses it on session routes", () => {
    const shell = readFileSync(path.join(root, "components/workbench/workbench-shell.tsx"), "utf8")
    expect(shell).toContain("<GlobalStatusCapsule />")

    const globalCapsule = readFileSync(
      path.join(root, "components/workbench/global-status-capsule.tsx"),
      "utf8"
    )
    expect(globalCapsule).toContain('pathname.startsWith("/sessions/")')
    expect(globalCapsule).toContain("useBrowserOnline()")
    expect(globalCapsule).toContain("useForegroundWake()")
    expect(globalCapsule).toContain("meshReconnecting")
  })

  it("defines matching zh-CN and en locale keys for Git failure and status capsule", () => {
    const zh = readFileSync(path.join(root, "lib/locales/zh-CN-workbench.ts"), "utf8")
    const en = readFileSync(path.join(root, "lib/locales/en-workbench.ts"), "utf8")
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
    ]
    for (const key of requiredKeys) {
      expect(zh, `zh-CN missing ${key}`).toContain(`"${key}"`)
      expect(en, `en missing ${key}`).toContain(`"${key}"`)
    }
  })
})
