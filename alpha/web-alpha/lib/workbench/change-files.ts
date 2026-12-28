import type { GitStatusEntry } from "@/lib/generated/device"
import type { GitDiffResult, GitStatusResult } from "@/lib/mesh/tunnel/types"
import { fileKey, shortPath } from "./panel-files"
import { resolveDevicePath } from "./tree"
import { parseUnifiedDiff, type DiffFile } from "./unified-diff"

export type Source = "chat" | "conflict" | "staged" | "work" | "new"
export type Change = DiffFile & {
  source: Source
  fullPath: string
  key: string
  id: string
  partial?: boolean
}

// A file created, then edited again in this conversation still has a before side.
export function isFresh(file: Change) {
  return (
    file.source === "new" ||
    (file.status === "added" && file.deletions === 0 && !file.lines.some((line) => line.kind === "same"))
  )
}

export function change(file: DiffFile, source: Source, cwd?: string): Change {
  const fullPath = resolveDevicePath(file.path, cwd)
  const key = fileKey(fullPath)
  return {
    ...file,
    path: shortPath(file.path, cwd).replaceAll("\\", "/"),
    source,
    fullPath,
    key,
    id: source + ":" + key,
  }
}

export function toolChanges(edits: readonly DiffFile[], cwd?: string) {
  const seen = new Map<string, Change>()
  for (const edit of edits) {
    const next = change(edit, "chat", cwd)
    const prev = seen.get(next.key)
    if (!prev) seen.set(next.key, next)
    else {
      if (next.from) prev.from ??= next.from
      prev.additions += next.additions
      prev.deletions += next.deletions
      prev.lines = prev.lines.concat(next.lines)
    }
  }
  return [...seen.values()]
}

function placeholder(path: string, status: DiffFile["status"]): DiffFile {
  return { path, status, lines: [], additions: 0, deletions: 0 }
}

// Keep Git's separate index and working-tree entries, including paths omitted by a bounded patch.
// A combined diff for an unresolved conflict is not a two-way diff.
export function workspaceChanges(
  status: GitStatusResult,
  staged: GitDiffResult,
  work: GitDiffResult,
  cwd: string
) {
  const conflicts = new Set(status.conflicted ?? [])
  const entries = new Map<string, GitStatusEntry>()
  if (Array.isArray(status.entries)) {
    for (const entry of status.entries) {
      entries.set(entry.path, entry)
      if (entry.conflicted) conflicts.add(entry.path)
    }
  }
  function group(source: "staged" | "work", res: GitDiffResult, paths: string[]) {
    const files = new Map<string, Change>()
    const parsed = parseUnifiedDiff(res.diff ?? "")
    for (const f of parsed) {
      if (!f.path || conflicts.has(f.path)) continue
      const partial = res.truncated && f === parsed.at(-1)
      // The byte limit can bisect a path. Don't show a phantom entry next to
      // the complete name from git status when the last header is incomplete.
      if (partial && !f.lines.length && paths.length && !paths.includes(f.path)) continue
      const row = change(f, source, cwd)
      if (partial) row.partial = true
      files.set(f.path, row)
    }
    for (const path of paths) {
      if (conflicts.has(path)) continue
      const existing = files.get(path)
      if (existing && !existing.partial) continue
      const entry = entries.get(path)
      const kind = source === "staged" ? entry?.index : entry?.worktree
      const row = existing ?? change(placeholder(path, "modified"), source, cwd)
      if (kind === "D") row.status = "deleted"
      if (kind === "A" || kind === "C") row.status = "added"
      if (kind === "R") row.status = "renamed"
      if ((kind === "R" || kind === "C") && entry?.orig_path) row.from = entry.orig_path
      row.partial = !!res.truncated
      files.set(path, row)
    }
    return [...files.values()]
  }
  const files = [
    ...Array.from(conflicts, (p) => change(placeholder(p, "modified"), "conflict", cwd)),
    ...group("staged", staged, status.staged ?? []),
    ...group("work", work, status.modified ?? []),
    ...(status.untracked ?? []).map((p) => change(placeholder(p, "added"), "new", cwd)),
  ]
  return {
    files,
    branch: status.branch,
    detached: status.detached === true,
    partial: !!(staged.truncated || work.truncated || (!files.length && status.clean === false)),
  }
}

export function filterChanges(files: Change[], query: string) {
  const q = query.trim().replaceAll("\\", "/").toLowerCase()
  const matches = q ? files.filter((f) => f.path.toLowerCase().includes(q)) : files
  const groups = new Map<Source, Change[]>()
  const keys = new Set<string>()
  let additions = 0,
    deletions = 0
  for (const f of matches) {
    const g = groups.get(f.source)
    if (g) g.push(f)
    else groups.set(f.source, [f])
    keys.add(f.key)
    if (f.source === "chat") {
      additions += f.additions
      deletions += f.deletions
    }
  }
  return { q, matches, groups, total: keys.size, additions, deletions }
}

type Tree = { folders: Map<string, Tree>; files: Change[] }
type FileRow =
  | { kind: "folder"; name: string; id: string; depth: number }
  | { kind: "file"; file: Change; id: string; depth: number }
export function fileRows(files: Change[], tree: boolean, folded: ReadonlySet<string>) {
  const rows: FileRow[] = []
  const root: Tree = { folders: new Map(), files: [] }
  for (const file of files) {
    let node = root
    if (tree) {
      const parts = file.path.replace(/\/+$/, "").split("/")
      for (const name of parts.slice(0, -1)) {
        const next: Tree = node.folders.get(name) ?? { folders: new Map(), files: [] }
        node.folders.set(name, next)
        node = next
      }
    }
    node.files.push(file)
  }
  function visit(node: Tree, parent: string, depth: number) {
    for (const name of [...node.folders.keys()].sort()) {
      const id = parent + "/" + name
      rows.push({ kind: "folder", depth, id, name: name || "/" })
      if (!folded.has(id)) visit(node.folders.get(name)!, id, depth + 1)
    }
    for (const file of node.files) rows.push({ kind: "file", file, id: file.id, depth })
  }
  visit(root, "tree:" + files[0]?.source, 0)
  return rows
}
