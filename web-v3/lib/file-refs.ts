// `file:///…` links in replies. Agents (Antigravity, Claude Code) write a file they touched as
// `[name](file:///Users/…/name.ts#L455)`; Streamdown's sanitizer (`rehype-harden`) treats `file:` as a blocked
// protocol and shows the text with a `[blocked]` marker, which looks like the agent's own words. The remark plugin
// turns such a link into one of the app's own (`/file?path=…`); the thread's link handler opens the file in the side
// panel, the same as a file path inside a tool step.

const FILE_URL = /^file:\/\/(?:localhost)?(\/[^#?]*)(?:#([^?]*))?/i
const LINE = /^L(\d+)/i

export interface FileRef {
  path: string
  line?: number
}

/** The file a `file://` URL names, or null for any other URL. `#L12` and `#L12-L20` give the first line. */
export function fileRefOfUrl(url: string): FileRef | null {
  const match = FILE_URL.exec(url)
  if (!match || !match[1]) return null
  let path: string
  try {
    path = decodeURIComponent(match[1])
  } catch {
    path = match[1]
  }
  const line = match[2] ? Number(LINE.exec(match[2])?.[1]) : NaN
  return Number.isFinite(line) ? { path, line } : { path }
}

/** The app's own link for a file: the thread's link handler turns it back into a side-panel tab. */
export function fileRefHref(path: string, line?: number): string {
  return `/file?path=${encodeURIComponent(path)}${line ? `&line=${line}` : ""}`
}

/** The file behind a `fileRefHref` link, or null for any other link. */
export function fileRefOfHref(href: string): FileRef | null {
  if (!href.startsWith("/file?")) return null
  const params = new URLSearchParams(href.slice("/file?".length))
  const path = params.get("path")
  if (!path) return null
  const line = Number(params.get("line"))
  return Number.isFinite(line) && line > 0 ? { path, line } : { path }
}

/** The few mdast fields the plugin reads and writes. */
interface MdNode {
  type: string
  url?: string
  children?: MdNode[]
}

/** remark plugin: `file://` link targets become `/file?path=…`, which the sanitizer lets through. */
export function remarkFileRefs() {
  return (tree: MdNode) => {
    rewrite(tree)
  }
}

function rewrite(node: MdNode): void {
  if (node.type === "link" || node.type === "definition") {
    const ref = node.url ? fileRefOfUrl(node.url) : null
    if (ref) node.url = fileRefHref(ref.path, ref.line)
  }
  for (const child of node.children ?? []) rewrite(child)
}
