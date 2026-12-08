// A small parser for `git diff` output (Device/git_diff): one entry per file with its hunks' lines and +/− counts.

export interface DiffLine {
  kind: "add" | "del" | "same" | "hunk"
  text: string
}

export interface DiffFile {
  path: string
  /** Previous path for renames. */
  from?: string
  status: "modified" | "added" | "deleted" | "renamed" | "binary"
  additions: number
  deletions: number
  lines: DiffLine[]
}

function stripDiffPrefix(raw: string): string {
  const cleaned = raw.trim().split("\t")[0]
  return cleaned.replace(/^[ab]\//, "")
}

export function parseUnifiedDiff(text: string): DiffFile[] {
  const files: DiffFile[] = []
  let cur: DiffFile | null = null
  for (const raw of text.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(raw)
      cur = { path: m?.[2] ?? raw.slice(11), status: "modified", additions: 0, deletions: 0, lines: [] }
      if (m && m[1] !== m[2]) {
        cur.from = m[1]
        cur.status = "renamed"
      }
      files.push(cur)
      continue
    }
    if (!cur) {
      if (raw.startsWith("--- ")) {
        const fromPath = stripDiffPrefix(raw.slice(4))
        cur = {
          path: fromPath === "/dev/null" ? "" : fromPath,
          status: fromPath === "/dev/null" ? "added" : "modified",
          additions: 0,
          deletions: 0,
          lines: [],
        }
        files.push(cur)
        continue
      }
      if (raw.startsWith("@@")) {
        cur = { path: "", status: "modified", additions: 0, deletions: 0, lines: [{ kind: "hunk", text: raw }] }
        files.push(cur)
        continue
      }
      continue
    }
    // Header lines come before a file's first hunk; inside hunks "--- x" is a removed line that starts with "-- ".
    const header = cur.lines.length === 0
    if (header && raw.startsWith("new file mode")) cur.status = "added"
    else if (header && raw.startsWith("deleted file mode")) cur.status = "deleted"
    else if (header && raw.startsWith("Binary files")) cur.status = "binary"
    else if (header && raw.startsWith("+++ ")) {
      const toPath = stripDiffPrefix(raw.slice(4))
      if (toPath === "/dev/null") cur.status = "deleted"
      else if (toPath && !cur.path) cur.path = toPath
      continue
    } else if (header && (raw.startsWith("--- ") || raw.startsWith("index "))) continue
    else if (header && (raw.startsWith("rename from") || raw.startsWith("rename to") || raw.startsWith("similarity index")))
      continue
    else if (raw.startsWith("@@")) cur.lines.push({ kind: "hunk", text: raw })
    else if (raw.startsWith("+")) {
      cur.additions++
      cur.lines.push({ kind: "add", text: raw.slice(1) })
    } else if (raw.startsWith("-")) {
      cur.deletions++
      cur.lines.push({ kind: "del", text: raw.slice(1) })
    } else if (raw.startsWith(" ")) cur.lines.push({ kind: "same", text: raw.slice(1) })
    else if (raw === "\\ No newline at end of file") continue
  }
  return files
}

/**
 * The two versions a diff's lines come from, as text for the highlighter: the old one (unchanged and removed lines)
 * and the new one (unchanged and added lines), so a string or comment that spans lines is coloured as in the file.
 * Hunk headers belong to neither.
 */
export function diffSides(lines: DiffLine[]): { old: string; new: string } {
  const before: string[] = []
  const after: string[] = []
  for (const l of lines) {
    if (l.kind === "same") {
      before.push(l.text)
      after.push(l.text)
    } else if (l.kind === "del") before.push(l.text)
    else if (l.kind === "add") after.push(l.text)
  }
  return { old: before.join("\n"), new: after.join("\n") }
}

/**
 * Each diff line's highlighted content, picked from the old version's lines (removed) or the new version's (unchanged,
 * added); a line the highlighter has nothing for, and every hunk header, stays its plain text.
 */
export function mergeDiffSides<T>(lines: DiffLine[], before: readonly T[], after: readonly T[]): (T | string)[] {
  let o = 0
  let n = 0
  return lines.map((l) => {
    if (l.kind === "hunk") return l.text
    if (l.kind === "del") return before[o++] ?? l.text
    if (l.kind === "same") o++
    return after[n++] ?? l.text
  })
}
