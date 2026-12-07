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

/** Codex desktop PR diff link: `codex://review?pr=PR_URL&path=FILE_PATH&line=LINE&side=right`. */
function codexReviewTargetOfUrl(url: string): { file?: FileRef; externalUrl?: string } | null {
  if (!url.toLowerCase().startsWith("codex://review?")) return null
  const params = new URLSearchParams(url.slice("codex://review?".length))
  const path = params.get("path")?.trim()
  const lineRaw = Number.parseInt(params.get("line") ?? "", 10)
  const line = Number.isFinite(lineRaw) && lineRaw > 0 ? lineRaw : undefined
  if (path) {
    return { file: { path, ...(line ? { line } : {}) } }
  }
  const pr = params.get("pr")?.trim()
  if (pr && /^https?:\/\//i.test(pr)) {
    return { externalUrl: pr }
  }
  return null
}

/**
 * A relative or absolute path written as a link target (`docs/x.md`, `./a.ts#L4`, `/abs/z.md`). Streamdown's
 * sanitizer blocks these too — a chapter in a preview would show `[blocked]` after every cross-reference — so they
 * open like `file:` links, resolved against the conversation's directory.
 */
function pathRefOfUrl(url: string): FileRef | null {
  // Anything with a scheme (http:, mailto:, data:), an in-page anchor, internal codex directive href, or protocol-relative host is left alone.
  if (!url || /^(?:[a-z][a-z0-9+.-]*:|#|\/\/)/i.test(url)) return null
  if (url.startsWith("/codex-citation?") || url.startsWith("/codex-followup?")) return null
  const hash = url.indexOf("#")
  const target = (hash >= 0 ? url.slice(0, hash) : url).split("?")[0] ?? ""
  if (!target) return null
  let path: string
  try {
    path = decodeURIComponent(target)
  } catch {
    path = target
  }
  const line = hash >= 0 ? Number(LINE.exec(url.slice(hash + 1))?.[1]) : NaN
  const normalized = path.startsWith("./") ? path.slice(2) : path
  return Number.isFinite(line) ? { path: normalized, line } : { path: normalized }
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
    if (node.url) {
      const codexReview = codexReviewTargetOfUrl(node.url)
      if (codexReview?.file) {
        node.url = fileRefHref(codexReview.file.path, codexReview.file.line)
      } else if (codexReview?.externalUrl) {
        node.url = codexReview.externalUrl
      } else {
        const ref = fileRefOfUrl(node.url) ?? pathRefOfUrl(node.url)
        if (ref) node.url = fileRefHref(ref.path, ref.line)
      }
    }
  }
  for (const child of node.children ?? []) rewrite(child)
}
