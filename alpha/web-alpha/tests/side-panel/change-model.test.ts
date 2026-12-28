import { describe, it, expect } from "vitest"
import { change, filterChanges, toolChanges, workspaceChanges, fileRows } from "@/lib/workbench/change-files"
import { codeRows, wordChanges } from "@/lib/workbench/change-lines"
import { parseUnifiedDiff } from "@/lib/workbench/unified-diff"
import { conversationEdits } from "@/components/conversation/changes/tool-edits"
import type { Message } from "@/lib/types/v3"

const patch =
  "diff --git a/phase.ts b/phase.ts\n@@ -5,2 +5,3 @@\n same\n-before\n+first\n+second\n@@ -13 +14 @@\n-removed\n+added\n"
const base = {
  is_repo: true,
  branch: "master",
  clean: false,
  staged: ["phase.ts"],
  modified: ["phase.ts"],
  conflicted: [],
  untracked: ["assets/", "src/new.ts"],
}
describe("review scope", () => {
  it("uses literal patch paths with embedded b/ boundaries, even in CRLF deletion headers", () => {
    const path = "docs b/examples b/file name.ts"
    const header = "diff --git a/" + path + " b/" + path
    const [modified, deleted] = parseUnifiedDiff(
      [
        header,
        "--- a/" + path + "\t",
        "+++ b/" + path + "\t",
        "@@ -3 +3 @@",
        "--- text",
        "+updated",
        header,
        "deleted file mode 100644",
        "--- a/" + path,
        "+++ /dev/null",
        "@@ -1 +0,0 @@",
        "-gone",
      ].join("\r\n")
    )
    expect(modified).toMatchObject({ path, status: "modified", additions: 1, deletions: 1 })
    expect(modified.from).toBeUndefined()
    expect(modified.lines.map((l) => l.text)).toEqual(["@@ -3 +3 @@", "-- text", "updated"])
    expect(deleted).toMatchObject({ path, status: "deleted" })
    expect(deleted.from).toBeUndefined()
    const ambiguous = "diff --git a/dir b/old b/new\r\n--- a/dir b/old\r\n+++ b/new\r\n"
    expect(parseUnifiedDiff(ambiguous)).toMatchObject([{ path: "new", from: "dir b/old", status: "renamed" }])
    expect(parseUnifiedDiff(ambiguous.replace("+++ b/new", "+++ /dev/null"))).toMatchObject([
      { path: "dir b/old", status: "deleted" },
    ])
    expect(parseUnifiedDiff(header + "\nBinary files differ")[0].path).toBe(path)
  })
  it("decodes pure renames and carries the original path through a tool patch", () => {
    const raw = [
      'diff --git "a/\\346\\234\\210.ts" "b/\\346\\234\\210 b/day.ts"',
      "similarity index 100%",
      'rename from "\\346\\234\\210.ts"',
      'rename to "\\346\\234\\210 b/day.ts"',
    ].join("\r\n")
    const expected = { status: "renamed", from: "月.ts", path: "月 b/day.ts", lines: [] }
    expect(parseUnifiedDiff(raw)).toMatchObject([expected])
    const ambiguous =
      "diff --git a/src b/old.ts b/new.ts\nsimilarity index 100%\nrename from src b/old.ts\nrename to new.ts"
    expect(parseUnifiedDiff(ambiguous)).toMatchObject([
      { status: "renamed", from: "src b/old.ts", path: "new.ts" },
    ])
    const message: Message = {
      role: "assistant",
      id: "1",
      seq: 1,
      done: true,
      turn_id: "1",
      created_at: "2026-12-28",
      parts: [
        {
          type: "tool",
          id: "edit",
          title: "Rename",
          status: "completed",
          kind: "edit",
          diffs: [{ path: "unused", new_text: raw }],
        },
      ],
    }
    expect(conversationEdits([message])).toMatchObject([expected])
  })
  it("retains rename and copy sources when the patch ends at or before their header", () => {
    const status = {
      ...base,
      staged: ["move.ts", "copy.ts"],
      modified: [],
      untracked: [],
      entries: [
        { index: "R", path: "move.ts", orig_path: "old.ts" },
        { index: "C", path: "copy.ts", orig_path: "source.ts" },
      ],
    }
    const { files } = workspaceChanges(
      status,
      { is_repo: true, diff: "diff --git a/old.ts b/move.ts\n", truncated: true },
      { is_repo: true },
      "/repo"
    )
    const cut = workspaceChanges(
      status,
      { is_repo: true, diff: "diff --git a/old.ts b/mov", truncated: true },
      { is_repo: true },
      "/repo"
    )
    expect(cut.files).toEqual(files)
    expect(files).toMatchObject([
      { status: "renamed", path: "move.ts", from: "old.ts", partial: true },
      { status: "added", path: "copy.ts", from: "source.ts", partial: true },
    ])
  })
  it("keeps both Git comparisons, unique paths and no cross-scope sum", () => {
    const side = { is_repo: true, diff: patch }
    const { files } = workspaceChanges(base, side, side, "/repo")
    expect(files.map((f) => [f.path, f.source])).toEqual([
      ["phase.ts", "staged"],
      ["phase.ts", "work"],
      ["assets/", "new"],
      ["src/new.ts", "new"],
    ])
    expect(new Set(files.map((f) => f.id))).toHaveLength(4)
    expect(filterChanges(files, "")).toMatchObject({ total: 3, additions: 0, deletions: 0 })
    expect(filterChanges(files, "PHASE")).toMatchObject({
      total: 1,
      matches: [{ source: "staged" }, { source: "work" }],
    })
    expect(fileRows(files.slice(2), true, new Set(["tree:new/src"])).map((r) => r.id)).toEqual([
      "tree:new/src",
      "new:/repo/assets",
    ])
  })
  it("combines edits from every tool part and matches a Windows absolute path to a Git-relative path", () => {
    const tool = (path: string, id: string): Message => ({
      role: "assistant",
      id,
      seq: Number(id),
      done: true,
      created_at: "2026-12-28",
      turn_id: id,
      parts: [
        {
          type: "tool",
          title: "Edit",
          id,
          kind: "edit",
          status: "completed",
          diffs: [{ path, old_text: "a", new_text: "b" }],
        },
      ],
    })
    const messages = [tool("C:\\Repo\\phase.ts", "1"), tool("phase.ts", "2"), tool("phase.ts", "3")]
    const files = toolChanges(conversationEdits(messages), "C:\\Repo")
    expect(files).toHaveLength(1)
    expect(files[0].key).toEqual(change(parseUnifiedDiff(patch)[0], "work", "C:\\Repo").key)
    expect(filterChanges(files, "")).toMatchObject({ total: 1, additions: 3, deletions: 3 })
    expect(codeRows(files[0].lines, false, false).rows.every((r) => !r.right?.now)).toBe(true)
  })
  it("decodes quoted Git byte paths and skips combined conflict diffs without losing subsequent files", () => {
    const quoted = String.raw`diff --git "a/\346\234\210.ts" "b/\346\234\210.ts"`
    const mixed =
      quoted +
      "\n@@ -1 +1 @@\n-a\n+b\ndiff --cc clash\n--- a/clash\n+++ b/clash\n@@@ -1 -1 +1 @@@\n++merged\n" +
      patch
    const status = {
      ...base,
      modified: ["月.ts", "phase.ts", "gone"],
      conflicted: ["clash"],
      entries: [{ path: "gone", worktree: "D" }],
    }
    const { files, partial } = workspaceChanges(
      status,
      { is_repo: true },
      { is_repo: true, diff: mixed, truncated: true },
      "/repo"
    )
    expect(partial).toBe(true)
    expect(files.filter((f) => f.source === "conflict")).toMatchObject([{ path: "clash", lines: [] }])
    expect(files.filter((f) => f.source === "work")).toMatchObject([
      { path: "月.ts", additions: 1 },
      { path: "phase.ts", partial: true },
      { path: "gone", partial: true, status: "deleted" },
    ])
  })
})
describe("review rows", () => {
  it("aligns uneven replacements, skips context gaps and maps both line numbers", () => {
    const lines = parseUnifiedDiff(patch)[0].lines
    const a = codeRows(lines, false, false),
      b = codeRows(lines, true, false)
    expect(a.starts).toEqual([0, 5])
    expect(a.rows[0].gap).toBe(4)
    expect(a.rows[5].gap).toBe(6)
    expect(b.starts).toEqual([0, 4])
    expect(b.rows[2]).toMatchObject({ left: { old: 6 }, right: { now: 6 } })
    expect(b.rows[3].left).toBeUndefined()
    expect(b.rows[3].right?.now).toBe(7)
    expect(b.rows.at(-1)).toMatchObject({ left: { old: 13 }, right: { now: 14 } })
  })
  it("marks individual changes without painting matching words or loss of precision", () => {
    const before = "const old = sum + rare",
      after = "const new = sum + blue"
    const ranges = wordChanges(before, after)
    expect(ranges.left.map(([x, y]) => before.slice(x, y))).toEqual(["old", "rar"])
    expect(wordChanges("29.53", "29.53059")).toEqual({ left: [], right: [[5, 8]] })
    expect(wordChanges("x".repeat(5000), "y")).toEqual({ left: [], right: [] })
  })
})
