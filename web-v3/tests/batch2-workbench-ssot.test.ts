import { describe, expect, it } from "vitest"

import { formatBytes, languageOf } from "@/components/conversation/text"
import { deviceState, isDeviceEncrypted } from "@/components/workbench/device-status"
import { visibleSettingsSections } from "@/components/workbench/settings-dialog"
import { languageForPath } from "@/lib/workbench/file-lang"
import { readPickerUsageExpanded, writePickerUsageExpanded } from "@/lib/workbench/subscription-usage"
import {
  buildSidebarSections,
  formatProjectDisplayName,
  isHomeDirectory,
  projectCwdOf,
  resolveProjectCwd,
} from "@/lib/workbench/tree"
import type { ProjectRecordView, SessionSummary } from "@/lib/types/v3"

const mkSession = (id: string, cwd: string, overrides: Partial<SessionSummary> = {}): SessionSummary => ({
  id,
  title: id,
  agent: "claude",
  device_id: "d1",
  cwd,
  state: "idle",
  unread: false,
  pinned: false,
  updated_at: "2026-12-06T10:00:00Z",
  ...overrides,
})

describe("Batch 2: Project paths, empty tempContext, pinned projects, and Windows worktrees", () => {
  it("falls back to DEFAULT_AGENT_SCRATCH_DIRS when deviceAgentScratchDirs is an empty object", () => {
    const resolved = resolveProjectCwd("/Users/alice/Documents/Claude/demo", {
      deviceId: "d1",
      agent: "claude",
      tempContext: { deviceAgentScratchDirs: { d1: {} } },
    })
    expect(resolved).toBeNull()
  })

  it("preserves Windows drive casing and backslash style when rewriting worktree paths", () => {
    expect(projectCwdOf("C:\\Users\\alice\\repo\\.claude\\worktrees\\feat-a")).toBe(
      "C:\\Users\\alice\\repo"
    )
    expect(projectCwdOf("C:\\Users\\alice\\repo")).toBe("C:\\Users\\alice\\repo")
  })

  it("keeps pinned auto projects and projects whose sessions are all pinned visible in sidebar", () => {
    const rec: ProjectRecordView = {
      id: "p1",
      cwd: "/code/auto-pinned",
      name: "auto-pinned",
      pinned: true,
      manual: false,
      sort_key: "a0",
      archived: false,
      created_at: "2026-12-06T00:00:00Z",
      updated_at: "2026-12-06T00:00:00Z",
    }
    const sections = buildSidebarSections({
      devices: [{ id: "d1", name: "Mac", presence: "online" }],
      sessions: [mkSession("s1", "/code/all-pinned-sess", { pinned: true })],
      deviceProjectsMap: { d1: [rec] },
    })
    expect(sections.pinnedProjects.map((p) => p.cwd)).toEqual(["/code/auto-pinned"])
    expect(sections.regularProjects.map((p) => p.cwd)).toEqual(["/code/all-pinned-sess"])
  })

  it("formats home directory and custom names consistently", () => {
    expect(isHomeDirectory("~")).toBe(true)
    expect(isHomeDirectory("/Users/alice")).toBe(true)
    expect(isHomeDirectory("C:\\Users\\alice")).toBe(true)
    expect(isHomeDirectory("/Users/alice/code")).toBe(false)
    expect(formatProjectDisplayName("/Users/alice", "~", "主目录")).toBe("主目录")
    expect(formatProjectDisplayName("/Users/alice", "Home Custom", "主目录")).toBe("Home Custom")
    expect(formatProjectDisplayName("/Users/alice/code/app", null, "主目录")).toBe("app")
  })
})

describe("Batch 2: Device security state, settings sections, sizes, and file languages", () => {
  it("flags pinned E2EE devices downgraded to normal mode as encrypted & problem", () => {
    const dev = { mode_hint: "normal" as const, presence: "online" as const }
    const trust = {
      device_id: "d1",
      device_pub: "pub",
      require_e2ee: true as const,
      trust_tier: "web_browser" as const,
      paired_at: "2026-12-06T00:00:00Z",
    }
    expect(isDeviceEncrypted(dev, trust)).toBe(true)
    expect(deviceState(dev, { paired: true, error: null })).toBe("problem")
  })

  it("computes visible settings sections consistently for desktop/web and signed-in/offline", () => {
    const offlineDesktop = visibleSettingsSections({ desktop: true, signedIn: false, driveEnabled: false, previewEnabled: false })
    expect(offlineDesktop.map((s) => s.id)).toEqual([
      "general",
      "providers",
      "notifications",
      "advanced",
      "developer",
      "about",
    ])
    expect(offlineDesktop.every((s) => s.group === "app")).toBe(true)

    const offlineWeb = visibleSettingsSections({ desktop: false, signedIn: false, driveEnabled: false, previewEnabled: false })
    expect(offlineWeb.map((s) => s.id)).toEqual(["general", "notifications", "advanced", "developer", "about"])

    const signedInWeb = visibleSettingsSections({ desktop: false, signedIn: true, driveEnabled: true, previewEnabled: true })
    expect(signedInWeb.map((s) => s.id)).toEqual([
      "account",
      "providers",
      "cloudServices",
      "orches",
      "apps",
      "syncPin",
      "general",
      "notifications",
      "advanced",
      "developer",
      "about",
    ])
    expect(signedInWeb.filter((s) => s.group === "cloud").map((s) => s.id)).toEqual([
      "account",
      "providers",
      "cloudServices",
      "orches",
      "apps",
      "syncPin",
    ])
  })

  it("formats gigabytes in formatBytes and unifies language detection", () => {
    expect(formatBytes(10 * 1024 * 1024 * 1024)).toBe("10.0 GB")
    expect(languageOf("src/main.rs")).toBe("rust")
    expect(languageForPath("Dockerfile")).toBe("dockerfile")
  })

  it("remembers model picker subscription usage expand state per (device, agent), collapsed by default", () => {
    const store = new Map<string, string>()
    const fakeWindow = {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v)
        },
        removeItem: (k: string) => {
          store.delete(k)
        },
      },
      addEventListener: () => {},
      removeEventListener: () => {},
    }
    const prevWindow = (globalThis as { window?: unknown }).window
    ;(globalThis as { window?: unknown }).window = fakeWindow
    try {
      expect(readPickerUsageExpanded("dev-1", "antigravity")).toBe(false)
      expect(readPickerUsageExpanded("dev-1", "claude")).toBe(false)
      expect(readPickerUsageExpanded("dev-2", "antigravity")).toBe(false)

      writePickerUsageExpanded("dev-1", "antigravity", true)
      expect(readPickerUsageExpanded("dev-1", "antigravity")).toBe(true)
      expect(readPickerUsageExpanded("dev-1", "claude")).toBe(false)
      expect(readPickerUsageExpanded("dev-2", "antigravity")).toBe(false)

      writePickerUsageExpanded("dev-2", "claude", true)
      expect(readPickerUsageExpanded("dev-2", "claude")).toBe(true)

      writePickerUsageExpanded("dev-1", "antigravity", false)
      expect(readPickerUsageExpanded("dev-1", "antigravity")).toBe(false)
      expect(readPickerUsageExpanded("dev-2", "claude")).toBe(true)

      writePickerUsageExpanded("dev-2", "claude", false)
      expect(store.size).toBe(0)
    } finally {
      if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window
      else (globalThis as { window?: unknown }).window = prevWindow
    }
  })
})
