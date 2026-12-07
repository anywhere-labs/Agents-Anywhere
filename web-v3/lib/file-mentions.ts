// "@ file" mentions in the composer, after Claude Code's own typeahead:
//   - "@" opens completion only at the start of the text or after whitespace (so "me@host" never does), and only for
//     the token the caret is in: what is before the caret, plus the path characters right after it;
//   - a path with spaces is written quoted: `@"My Docs/a.md"`;
//   - picking a file inserts `@path ` (relative to the conversation's directory) with a trailing space; picking a
//     folder inserts `@dir/` and keeps completing inside it;
//   - the mention stays in the message as typed. Claude Code expands `@path` into the file's contents itself, and other
//     agents read the path they are given.

/** Characters a bare (unquoted) mention may contain. */
const PATH_CHAR = /[\p{L}\p{N}\p{M}_\-./\\()[\]~:+@]/u
const BARE_BEFORE_CARET = /(^|\s)@([\p{L}\p{N}\p{M}_\-./\\()[\]~:+@]*)$/u
const QUOTED_BEFORE_CARET = /(^|\s)@"([^"\n]*)$/u

export interface MentionToken {
  /** Index of the "@". */
  start: number
  /** Index just past the token (after the closing quote, when there is one). */
  end: number
  /** What is being completed, without "@" and quotes. */
  query: string
  quoted: boolean
}

export interface FileMention {
  /** As inserted after "@": relative to the conversation's directory with "/" separators; folders end in "/". */
  path: string
  abs_path: string
  is_dir: boolean
}

/** The "@" token the caret is in, or null. */
export function findMentionToken(text: string, caret: number): MentionToken | null {
  if (caret < 0 || caret > text.length) return null
  const before = text.slice(0, caret)
  const quoted = QUOTED_BEFORE_CARET.exec(before)
  if (quoted) {
    const start = quoted.index + quoted[1]!.length
    const close = text.indexOf('"', caret)
    const newline = text.indexOf("\n", caret)
    const closesOnLine = close >= 0 && (newline < 0 || close < newline)
    const end = closesOnLine ? close + 1 : caret
    const query = text.slice(start + 2, closesOnLine ? close : caret)
    return { start, end, query, quoted: true }
  }
  const bare = BARE_BEFORE_CARET.exec(before)
  if (!bare) return null
  const start = bare.index + bare[1]!.length
  let end = caret
  while (end < text.length && PATH_CHAR.test(text[end]!)) end += 1
  return { start, end, query: text.slice(start + 1, end), quoted: false }
}

function needsQuotes(path: string): boolean {
  for (const ch of path) if (!PATH_CHAR.test(ch)) return true
  return false
}

/** Replace `token` with the picked entry; returns the new text and where the caret goes. */
export function applyMention(
  text: string,
  token: MentionToken,
  entry: Pick<FileMention, "path" | "is_dir">
): { text: string; caret: number } {
  const quote = token.quoted || needsQuotes(entry.path)
  let inserted: string
  if (entry.is_dir) {
    // Keep completing inside the folder: no closing quote and no space yet.
    inserted = quote ? `@"${entry.path}` : `@${entry.path}`
  } else {
    inserted = quote ? `@"${entry.path}"` : `@${entry.path}`
  }
  const after = text.slice(token.end)
  const head = text.slice(0, token.start) + inserted
  if (entry.is_dir) return { text: head + after, caret: head.length }
  // A file ends the mention: one space after it (reusing one that is already there).
  if (/^\s/.test(after)) return { text: head + after, caret: head.length + 1 }
  return { text: `${head} ${after}`, caret: head.length + 1 }
}

/** Split a suggestion for display: the last segment and the folder it is in ("src/app/", "main.ts"). */
export function splitMentionPath(path: string): { dir: string; name: string } {
  const trimmed = path.endsWith("/") ? path.slice(0, -1) : path
  const cut = trimmed.lastIndexOf("/")
  if (cut < 0) return { dir: "", name: path }
  return { dir: trimmed.slice(0, cut + 1), name: path.slice(cut + 1) }
}

/** A folder to drill into rather than something to fuzzy-find ("./", "../", "~/", "/abs", "C:\"). */
export function isPathLikeMention(query: string): boolean {
  return (
    query === "~" ||
    query === "." ||
    query === ".." ||
    /^(?:\/|~[\\/]|\.\.?[\\/])/.test(query) ||
    /^[A-Za-z]:[\\/]/.test(query)
  )
}

/**
 * Map an older device's name search (aa.v3.Device/fs_search: absolute paths, name substring) onto mention entries
 * relative to `root`, for connectors that predate fs_find_files.
 */
export function mentionsFromNameSearch(
  root: string,
  entries: readonly { path: string; is_dir: boolean }[]
): FileMention[] {
  const base = root.replace(/[\\/]+$/, "")
  const out: FileMention[] = []
  for (const e of entries) {
    const abs = e.path
    if (!abs.startsWith(base) || (abs.length > base.length && !/[\\/]/.test(abs[base.length]!))) continue
    const rel = abs.slice(base.length + 1).replace(/\\/g, "/")
    if (!rel) continue
    out.push({ path: e.is_dir ? `${rel}/` : rel, abs_path: abs, is_dir: e.is_dir })
  }
  return out
}
