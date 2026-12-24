import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

describe("Windows titlebar clearance & steer attachments regressions", () => {
  it("clears Windows titlebar padding on center headers when a right desktop panel is docked open", () => {
    const convHeader = readFileSync(path.join(root, "components/conversation/conversation-header.tsx"), "utf8")
    expect(convHeader).toContain("clearWinTitlebar = true")
    expect(convHeader).toContain('clearWinTitlebar && "desktop-win-header-end"')

    const sessionPage = readFileSync(
      path.join(root, "app/(workbench)/sessions/[deviceId]/[sessionId]/page.tsx"),
      "utf8"
    )
    expect(sessionPage).toContain("clearWinTitlebar={!(panelOpen && panelDocked && !isMobile)}")
    expect(sessionPage).toContain("clearWinTitlebar={!isMobile}")

    const orchesWs = readFileSync(path.join(root, "components/orches/orches-workspace.tsx"), "utf8")
    expect(orchesWs).toContain('!isSheet && !(panelOpen && panelDocked && !isMobile) && "desktop-win-header-end"')
    expect(orchesWs).toContain("clearWinTitlebar={!isMobile}")

    const sidePanel = readFileSync(path.join(root, "components/conversation/side-panel.tsx"), "utf8")
    const sidePanelSlots = readFileSync(path.join(root, "lib/plugins/builtin-sidepanel-slots.tsx"), "utf8")
    expect(sidePanel).toContain('clearWinTitlebar && "desktop-win-tablist-end"')
    expect(sidePanelSlots).toContain('clearWinTitlebar && "desktop-win-floating-end"')

    const orchesSidePanel = readFileSync(path.join(root, "components/orches/orches-side-panel.tsx"), "utf8")
    expect(orchesSidePanel).toContain('clearWinTitlebar && "desktop-win-tablist-end"')
    expect(orchesSidePanel).toContain('clearWinTitlebar && "desktop-win-floating-end"')
  })

  it("renders steered messages via shared UserTurn (attachments, empty-text omission, and long-text collapsing)", () => {
    const thread = readFileSync(path.join(root, "components/conversation/thread.tsx"), "utf8")
    const steerBlockMatch = thread.match(/case 'steer':\s*\{[\s\S]*?\n\s{12}\}/)
    expect(steerBlockMatch).not.toBeNull()
    expect(steerBlockMatch![0]).toContain("<UserTurn key={s.key} message={s.message} steer outgoing={s.outgoing} />")
    expect(thread).toContain("const files = message.parts.filter")
    expect(thread).toContain("<UserAttachment")
    expect(thread).toContain("{text && (")
    expect(thread).toContain("data-user-text-collapsed=")
  })

  it("keeps conversation header title non-clickable (rename via menu only) and distinguishes device via agent icon + color dot", () => {
    const convHeader = readFileSync(path.join(root, "components/conversation/conversation-header.tsx"), "utf8")
    expect(convHeader).not.toMatch(/<button\b[^>]*onClick=\{startRename\}/)
    expect(convHeader).toContain("resolveDeviceColor(")
    expect(convHeader).toContain("deviceColor.dotClass")
    expect(convHeader).not.toContain("resolvedProject")
    expect(convHeader).toContain("<DropdownMenuItem disabled={readOnly || !canRename} onClick={startRename}>")

    const orchesWs = readFileSync(path.join(root, "components/orches/orches-workspace.tsx"), "utf8")
    expect(orchesWs).not.toMatch(/<button\b[^>]*onClick=\{startRename\}/)
    expect(orchesWs).toContain("<DropdownMenuItem onClick={startRename}>")
  })
})
