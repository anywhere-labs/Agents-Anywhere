import { readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

import { mapAapSessionSummary } from "@/lib/aap/timeline-adapter"
import { messages, translate } from "@/lib/i18n"
import { partitionArchivedSessions } from "@/lib/mesh/session-merge"
import type { SessionSummary } from "@/lib/types/v3"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

const cap = { supported: true, available: true }

function aapSession(ext: Record<string, unknown> = {}) {
  return {
    id: "ses-1",
    agent: { id: "codex", title: "Codex" },
    title: "Refactor the reconnect loop",
    status: "idle" as const,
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
    ext,
  }
}

const summary = (id: string, overrides: Partial<SessionSummary> = {}): SessionSummary => ({
  id,
  title: id,
  agent: "codex",
  device_id: "dev-1",
  cwd: "/work",
  state: "idle",
  unread: false,
  pinned: false,
  updated_at: "2026-01-01T00:00:00Z",
  ...overrides,
})

function walk(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry)
    if (statSync(full).isDirectory()) out.push(...walk(full))
    else if (full.endsWith(".tsx") || full.endsWith(".ts")) out.push(full)
  }
  return out
}

describe("Session archiving", () => {
  it("reads the device's aa/archived metadata and leaves the flag off otherwise", () => {
    expect(mapAapSessionSummary(aapSession({ "aa/archived": true }), "dev-1").archived).toBe(true)
    expect(mapAapSessionSummary(aapSession({ "aa/archived": false }), "dev-1").archived).toBeUndefined()
    expect(mapAapSessionSummary(aapSession(), "dev-1").archived).toBeUndefined()
  })

  it("splits merged sessions into the lists and the archived group without reordering", () => {
    const { active, archived } = partitionArchivedSessions([
      summary("a"),
      summary("b", { archived: true }),
      summary("c"),
      summary("d", { archived: true }),
    ])
    expect(active.map((s) => s.id)).toEqual(["a", "c"])
    expect(archived.map((s) => s.id)).toEqual(["b", "d"])
  })

  it("archived conversations stay out of the sidebar until they are restored", () => {
    const { active, archived } = partitionArchivedSessions([summary("keep"), summary("gone", { archived: true })])
    expect(active).toHaveLength(1)
    expect(archived).toHaveLength(1)
    const restored = partitionArchivedSessions([
      ...active,
      ...archived.map((s) => ({ ...s, archived: false })),
    ])
    expect(restored.active.map((s) => s.id)).toEqual(["keep", "gone"])
    expect(restored.archived).toEqual([])
  })

  it("names the archive and its restore entry in both languages", () => {
    for (const locale of ["en", "zh-CN"] as const) {
      for (const key of [
        "conv.archive",
        "conv.archiveTitle",
        "conv.archiveDesc",
        "conv.archived",
        "settings.nav.archived",
        "settings.archivedDesc",
        "settings.archivedEmpty",
        "settings.archivedRestore",
        "settings.archivedRestored",
        "settings.archivedOffline",
      ] as const) {
        expect(messages[locale][key], `${locale} ${key}`).toBeTruthy()
      }
      expect(messages[locale]["conv.archiveTitle"]).toContain("{title}")
    }
  })

  it("always interpolates the conversation title into the archive and delete confirmations", () => {
    const offenders: string[] = []
    for (const file of [
      ...walk(path.join(root, "app")),
      ...walk(path.join(root, "components")),
    ]) {
      readFileSync(file, "utf8")
        .split("\n")
        .forEach((line, index) => {
          if (!/\bt\("conv\.(?:archive|delete)Title"/.test(line)) return
          if (!/\{\s*title\s*[,:}]/.test(line)) offenders.push(`${path.relative(root, file)}:${index + 1}`)
        })
    }
    expect(offenders).toEqual([])
  })

  it("renders the archived title instead of the raw template", () => {
    expect(translate("zh-CN", "conv.archiveTitle", { title: "发布前检查" })).toBe("归档「发布前检查」？")
    expect(translate("en", "conv.archiveTitle", { title: "Release check" })).toBe("Archive “Release check”?")
    expect(translate("zh-CN", "conv.archiveTitle", { title: "发布前检查" })).not.toContain("{title}")
  })
})
