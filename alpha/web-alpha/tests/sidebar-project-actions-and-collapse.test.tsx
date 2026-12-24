import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { partitionSidebarSessions, sessionKey } from "@/lib/workbench/tree"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

function makeSessions(count: number) {
  return Array.from({ length: count }, (_, idx) => ({
    device_id: "dev-1",
    id: `sess-${idx}`,
  }))
}

describe("CollapsibleContent smooth height & opacity animation", () => {
  it("renders height/opacity transition classes and motion-reduce fallback when open", () => {
    const html = renderToStaticMarkup(
      <Collapsible open>
        <CollapsibleTrigger>Agents-Anywhere</CollapsibleTrigger>
        <CollapsibleContent className="-mx-1 px-1">
          <ul>
            <li>Session 1</li>
          </ul>
        </CollapsibleContent>
      </Collapsible>
    )
    expect(html).toContain('data-slot="collapsible-content"')
    expect(html).toContain("h-(--collapsible-panel-height)")
    expect(html).toContain("transition-[height,opacity]")
    expect(html).toContain("data-starting-style:h-0")
    expect(html).toContain("data-starting-style:opacity-0")
    expect(html).toContain("data-ending-style:h-0")
    expect(html).toContain("data-ending-style:opacity-0")
    expect(html).toContain("motion-reduce:transition-none")
    expect(html).toContain("-mx-1 px-1")
    expect(html).toContain("Session 1")
  })

  it("unmounts panel content when collapsed", () => {
    const html = renderToStaticMarkup(
      <Collapsible open={false}>
        <CollapsibleTrigger>Agents-Anywhere</CollapsibleTrigger>
        <CollapsibleContent>
          <ul>
            <li>Hidden Session</li>
          </ul>
        </CollapsibleContent>
      </Collapsible>
    )
    expect(html).not.toContain("Hidden Session")
  })
})

describe("partitionSidebarSessions", () => {
  it("returns all items in head with zero overflow when within limit", () => {
    const items = makeSessions(5)
    const part = partitionSidebarSessions(items, { activeKey: sessionKey(items[2]!), limit: 8 })
    expect(part.head).toEqual(items)
    expect(part.beforeActive).toEqual([])
    expect(part.activeOverflow).toBeNull()
    expect(part.afterActive).toEqual([])
    expect(part.overflowCount).toBe(0)
  })

  it("puts overflow into afterActive when active session is inside preview", () => {
    const items = makeSessions(12)
    const part = partitionSidebarSessions(items, { activeKey: sessionKey(items[0]!), limit: 8 })
    expect(part.head.map((s) => s.id)).toEqual(items.slice(0, 8).map((s) => s.id))
    expect(part.beforeActive).toEqual([])
    expect(part.activeOverflow).toBeNull()
    expect(part.afterActive.map((s) => s.id)).toEqual(["sess-8", "sess-9", "sess-10", "sess-11"])
    expect(part.overflowCount).toBe(4)
  })

  it("splits around an active overflow session while preserving exact expanded order", () => {
    const items = makeSessions(12)
    const part = partitionSidebarSessions(items, { activeKey: sessionKey(items[10]!), limit: 8 })
    expect(part.head.map((s) => s.id)).toEqual(items.slice(0, 8).map((s) => s.id))
    expect(part.beforeActive.map((s) => s.id)).toEqual(["sess-8", "sess-9"])
    expect(part.activeOverflow?.id).toBe("sess-10")
    expect(part.afterActive.map((s) => s.id)).toEqual(["sess-11"])
    expect(part.overflowCount).toBe(3)
    const reconstructed = [
      ...part.head,
      ...part.beforeActive,
      ...(part.activeOverflow ? [part.activeOverflow] : []),
      ...part.afterActive,
    ]
    expect(reconstructed.map((s) => s.id)).toEqual(items.map((s) => s.id))
  })

  it("reports zero overflowCount when the only extra item is already pinned as active", () => {
    const items = makeSessions(9)
    const part = partitionSidebarSessions(items, { activeKey: sessionKey(items[8]!), limit: 8 })
    expect(part.head).toHaveLength(8)
    expect(part.activeOverflow?.id).toBe("sess-8")
    expect(part.beforeActive).toEqual([])
    expect(part.afterActive).toEqual([])
    expect(part.overflowCount).toBe(0)
  })
})

describe("WorkbenchSidebar active project actions & smooth section disclosure", () => {
  const sidebarSrc = readFileSync(path.join(root, "components/workbench/workbench-sidebar.tsx"), "utf8")
  const sharedSrc = readFileSync(path.join(root, "components/workbench/sidebar-shared.tsx"), "utf8")
  const projectRowSrc = readFileSync(path.join(root, "components/workbench/sidebar-project-row.tsx"), "utf8")
  const sessionRowSrc = readFileSync(path.join(root, "components/workbench/sidebar-session-row.tsx"), "utf8")
  const allSidebarSrc = `${sidebarSrc}\n${sharedSrc}\n${projectRowSrc}\n${sessionRowSrc}`

  it("keeps project action buttons persistently visible and reserves padding when project contains active session", () => {
    expect(projectRowSrc).toContain("const keepActionsVisible = containsActiveSession || menuOpen")
    expect(projectRowSrc).toContain('keepActionsVisible && "pr-15"')
    expect(projectRowSrc).toContain('data-project-actions=""')
    expect(projectRowSrc).toContain('keepActionsVisible && "pointer-events-auto opacity-100"')
  })

  it("rotates a single chevron in SectionHeader next to section actions and uses EllipsisIcon for project filters", () => {
    expect(allSidebarSrc).not.toContain("ChevronDownIcon")
    expect(allSidebarSrc).not.toContain("<ListFilterIcon")
    expect(sharedSrc).toContain('open && "rotate-90"')
    expect(sharedSrc).toContain('data-slot="section-collapse-toggle"')
    expect(sidebarSrc).toContain('data-slot="sidebar-projects-filter"')
    expect(sidebarSrc).toContain("<EllipsisIcon")
  })

  it("eliminates all two-line project/session rows in favor of colored device dots (including pinned sessions)", () => {
    expect(projectRowSrc).toContain("(sb.duplicateProjectNames.has(displayName) || Boolean(project.pinned))")
    expect(projectRowSrc).toContain('data-slot="project-device-dot"')
    expect(sessionRowSrc).toContain('data-slot="session-device-dot"')
    expect(allSidebarSrc).not.toContain("identityLine")
    expect(allSidebarSrc).not.toContain("identityParts")
  })

  it("shows the matching running spinner on collapsed project rows that contain a running session", () => {
    expect(projectRowSrc).toContain("!isExpanded && project.sessions.some((s) => s.state === \"running\")")
    expect(projectRowSrc).toContain('data-slot="project-running-indicator"')
    expect(projectRowSrc).toContain('<SessionStatus state="running" unread={false} />')
  })
})
