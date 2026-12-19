// `file:///…` links & images in replies. Agents (Antigravity, Claude Code, DSH) write a file they touched as
// `[name](file:///Users/…/name.ts#L455)` or `![poster](D:\WorkSpace\posters\1.jpg)`; Streamdown's sanitizer
// (`rehype-harden`) treats `file:` and local paths as blocked and shows `[blocked]` / `[Image blocked: …]`.
// This remark plugin turns such links and image targets into the app's own `/file?path=…` URL so the thread's
// link/image handlers open the file in the side panel or render the image over the device tunnel.

import {
  APP_NAV_HREF_PREFIX,
  appNavHref,
  appNavLinkOfHref,
  parseAppNavLink,
  type AppNavRoute,
} from "@/lib/nav-links"
import {
  isAbsoluteDevicePath,
  isUncPath,
  isWindowsPath,
  resolveDevicePath,
  stripWindowsUriLeadingSlash,
} from "@/lib/workbench/tree"

const FILE_SCHEME = /^file:\/\//i
const LINE = /^L(\d+)/i

export interface FileRef {
  path: string
  line?: number
}

function decodePathSafe(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

/**
 * The file a `file://` URL names, or null for any other URL. `#L12` and `#L12-L20` give the first line.
 * Handles POSIX (`file:///Users/...`, `file://localhost/Users/...`), Windows RFC 8089 (`file:///D:/...`,
 * `file://localhost/D:/...`, `file:///D%3A/...`), bare-drive (`file://D:/...`), and UNC (`file://server/share/...`).
 */
export function fileRefOfUrl(url: string): FileRef | null {
  if (!FILE_SCHEME.test(url)) return null
  const afterScheme = url.slice(7)
  if (!afterScheme) return null

  const hashIdx = afterScheme.indexOf("#")
  const beforeHash = hashIdx >= 0 ? afterScheme.slice(0, hashIdx) : afterScheme
  const fragment = hashIdx >= 0 ? afterScheme.slice(hashIdx + 1) : ""
  const target = beforeHash.split("?")[0] ?? ""
  if (!target) return null

  let rawPath: string
  if (target.startsWith("/")) {
    // `file:///Users/a` or `file:///D:/a`
    rawPath = target
  } else if (/^localhost(?=\/|$)/i.test(target)) {
    // `file://localhost/Users/a` or `file://localhost/D:/a`
    rawPath = target.slice("localhost".length)
    if (!rawPath) return null
  } else {
    const decodedTarget = decodePathSafe(target)
    if (isWindowsPath(decodedTarget)) {
      // Non-standard two-slash Windows URI: `file://D:/qwq/a.json`
      rawPath = target
    } else {
      // UNC share: `file://server/share/path` -> `//server/share/path`
      const slashIdx = target.indexOf("/")
      if (slashIdx <= 0 || slashIdx === target.length - 1) return null
      rawPath = `//${target}`
    }
  }

  const decoded = decodePathSafe(rawPath)
  const path = stripWindowsUriLeadingSlash(decoded)
  if (!path) return null
  const line = fragment ? Number(LINE.exec(fragment)?.[1]) : NaN
  return Number.isFinite(line) ? { path, line } : { path }
}

/** Codex desktop PR diff link: `codex://review?pr=PR_URL&path=FILE_PATH&line=LINE&side=right`. */
function codexReviewTargetOfUrl(url: string): { file?: FileRef; externalUrl?: string } | null {
  if (!url.toLowerCase().startsWith("codex://review?")) return null
  const params = new URLSearchParams(url.slice("codex://review?".length))
  const rawPath = params.get("path")?.trim()
  const path = rawPath ? stripWindowsUriLeadingSlash(rawPath) : ""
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
 * A relative or absolute path written as a link target (`docs/x.md`, `./a.ts#L4`, `.\a.ts`, `/abs/z.md`,
 * `D:/work/x.json`, `D:\work\x.json`, `\\server\share\x.json`). Streamdown's sanitizer blocks these too,
 * so they open like `file:` links, resolved against the conversation's directory.
 */
function pathRefOfUrl(url: string): FileRef | null {
  if (!url || url.startsWith("#")) return null
  if (
    url.startsWith("/codex-citation?") ||
    url.startsWith("/codex-followup?") ||
    url.startsWith(APP_NAV_HREF_PREFIX)
  ) {
    return null
  }

  const hash = url.indexOf("#")
  const target = (hash >= 0 ? url.slice(0, hash) : url).split("?")[0] ?? ""
  if (!target) return null
  const decoded = decodePathSafe(target)

  const winOrUnc = isWindowsPath(decoded) || (decoded.startsWith("\\\\") && isUncPath(decoded))
  // Leave web/mailto/data schemes and protocol-relative web hosts (`//example.com`) untouched,
  // while permitting Windows drive letters (`D:/...`, `D:\...`) and backslash UNC paths (`\\server\share\...`).
  if (!winOrUnc && /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(url)) return null

  const line = hash >= 0 ? Number(LINE.exec(url.slice(hash + 1))?.[1]) : NaN
  const repaired = stripWindowsUriLeadingSlash(decoded)
  const normalized = repaired.startsWith("./") || repaired.startsWith(".\\") ? repaired.slice(2) : repaired
  if (!normalized) return null
  return Number.isFinite(line) ? { path: normalized, line } : { path: normalized }
}

export type ResolvableOpenTarget =
  | { kind: "url"; url: string }
  | { kind: "file"; path: string; line?: number }
  | { kind: "drive"; ref: string }
  | { kind: "app_route"; route: AppNavRoute }

/**
 * Resolve an `OpenTarget` from Markdown/thread interactions against an optional conversation `cwd`.
 * - `drive` and `app_route` targets pass through untouched.
 * - `file` targets resolve relative paths against `cwd` across POSIX & Windows.
 * - `url` targets unwrap `/aa-nav?to=…` / `aa://…` app links first, then `file://` URIs, synthetic `/file?path=…`
 *   hrefs, Windows drive/UNC paths, and bare relative file paths into resolved `file` targets while leaving
 *   web/mailto/in-page URLs intact.
 */
export function resolveOpenTarget(
  target: ResolvableOpenTarget,
  cwd?: string | null
): ResolvableOpenTarget {
  if (target.kind === "drive" || target.kind === "app_route") return target
  if (target.kind === "file") {
    const resolved = resolveDevicePath(target.path, cwd)
    return {
      kind: "file",
      path: resolved,
      ...(target.line !== undefined ? { line: target.line } : {}),
    }
  }

  const url = target.url
  const appNav = appNavLinkOfHref(url) ?? parseAppNavLink(url)
  if (appNav) {
    return { kind: "app_route", route: appNav }
  }
  const fileRef = fileRefOfUrl(url) ?? fileRefOfHref(url)
  if (fileRef) {
    return {
      kind: "file",
      path: resolveDevicePath(fileRef.path, cwd),
      ...(fileRef.line !== undefined ? { line: fileRef.line } : {}),
    }
  }

  const hashIdx = url.indexOf("#")
  const rawBeforeHash = hashIdx >= 0 ? url.slice(0, hashIdx) : url
  const rawFragment = hashIdx >= 0 ? url.slice(hashIdx + 1) : ""
  const beforeHash = decodePathSafe(rawBeforeHash.split("?")[0] ?? "")
  const isWinLocal =
    isWindowsPath(beforeHash) || (beforeHash.startsWith("\\\\") && isUncPath(beforeHash))
  if (
    !beforeHash ||
    (!isWinLocal &&
      (/^[a-z][a-z0-9+.-]*:/i.test(url) || PROTOCOL_RELATIVE_WEB_URL.test(url)))
  ) {
    return target
  }

  const line = rawFragment ? Number(LINE.exec(rawFragment)?.[1]) : NaN
  return {
    kind: "file",
    path: resolveDevicePath(beforeHash, cwd),
    ...(Number.isFinite(line) && line > 0 ? { line } : {}),
  }
}

const EXPLICIT_RELATIVE_PREFIX = /^\.\.?[\\/]/

/**
 * Resolve a Markdown document link target inside `currentFilePath` (with optional session `cwd`):
 * - `drive` and external `url` targets pass through as-is.
 * - Absolute paths and `file://` links resolve directly.
 * - `./` / `.\` / `../` / `..\` paths resolve relative to `currentFilePath`'s directory via `resolveFromDoc`.
 * - Bare relative paths resolve against `cwd` when available (with optional fallback `docRelativePath`
 *   so callers with tunnel access can prefer sibling files written as `./foo.md` after `remarkFileRefs`).
 */
export function resolveMarkdownLinkTarget(
  target: ResolvableOpenTarget,
  currentFilePath: string,
  cwd: string | null | undefined,
  resolveFromDoc: (baseFilePath: string, rawPath: string) => string | null
):
  | { kind: "url"; url: string }
  | { kind: "drive"; ref: string }
  | { kind: "app_route"; route: AppNavRoute }
  | { kind: "file"; path: string; line?: number; docRelativePath?: string } {
  if (target.kind === "drive" || target.kind === "app_route") return target

  let rawPath: string
  let line: number | undefined
  if (target.kind === "file") {
    rawPath = target.path
    line = target.line
  } else {
    const pre = resolveOpenTarget(target, null)
    if (pre.kind !== "file") return pre
    rawPath = pre.path
    line = pre.line
  }

  const cleaned = stripWindowsUriLeadingSlash(rawPath.trim())
  if (!cleaned) return { kind: "file", path: cleaned, ...(line !== undefined ? { line } : {}) }
  if (isAbsoluteDevicePath(cleaned)) {
    return { kind: "file", path: cleaned, ...(line !== undefined ? { line } : {}) }
  }

  const docRelative = currentFilePath ? resolveFromDoc(currentFilePath, cleaned) : null
  if (EXPLICIT_RELATIVE_PREFIX.test(cleaned)) {
    return {
      kind: "file",
      path: docRelative ?? resolveDevicePath(cleaned, cwd),
      ...(line !== undefined ? { line } : {}),
    }
  }

  if (cwd && cwd.trim()) {
    const cwdResolved = resolveDevicePath(cleaned, cwd)
    return {
      kind: "file",
      path: cwdResolved,
      ...(line !== undefined ? { line } : {}),
      ...(docRelative && docRelative !== cwdResolved ? { docRelativePath: docRelative } : {}),
    }
  }

  return {
    kind: "file",
    path: docRelative ?? cleaned,
    ...(line !== undefined ? { line } : {}),
  }
}

/** The app's own link for a file: the thread's link handler turns it back into a side-panel tab. */
export function fileRefHref(path: string, line?: number): string {
  const clean = stripWindowsUriLeadingSlash(path)
  return `/file?path=${encodeURIComponent(clean)}${line ? `&line=${line}` : ""}`
}

/** The file behind a `fileRefHref` link, or null for any other link. */
export function fileRefOfHref(href: string): FileRef | null {
  if (!href.startsWith("/file?")) return null
  const params = new URLSearchParams(href.slice("/file?".length))
  const raw = params.get("path")
  if (!raw) return null
  const path = stripWindowsUriLeadingSlash(raw)
  const line = Number(params.get("line"))
  return Number.isFinite(line) && line > 0 ? { path, line } : { path }
}

/** Protocol-relative web URL with an explicit dotted hostname (e.g. `//img1.doubanio.com/a.jpg`), not a UNC path. */
const PROTOCOL_RELATIVE_WEB_URL = /^\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?(?:\/|$)/i

/**
 * Normalize a Markdown/HTML link `href` before sanitization so `file://`, Codex review links, local device
 * paths (Windows/POSIX/UNC/relative), and protocol-relative web URLs (`//example.com/…`) become safe
 * navigable targets (`/file?path=…` or `https://…`) instead of being blocked by `rehype-harden`.
 * Returns `null` when `rawUrl` should stay untouched.
 */
export function normalizeLinkTargetUrl(
  rawUrl: string,
  options?: { upgradeProtocolRelative?: boolean }
): string | null {
  if (/[\u0000-\u001F\u007F]/u.test(rawUrl)) return null
  const url = rawUrl.trim()
  if (!url || url.startsWith("#")) return null
  if (url.startsWith("/file?") || url.startsWith("/drive?") || url.startsWith(APP_NAV_HREF_PREFIX)) {
    return null
  }
  const appNav = parseAppNavLink(rawUrl)
  if (appNav) {
    return appNavHref(appNav)
  }
  if (PROTOCOL_RELATIVE_WEB_URL.test(url)) {
    return options?.upgradeProtocolRelative ? `https:${url}` : null
  }
  const codexReview = codexReviewTargetOfUrl(url)
  if (codexReview?.file) {
    return fileRefHref(codexReview.file.path, codexReview.file.line)
  }
  if (codexReview?.externalUrl) {
    return codexReview.externalUrl
  }
  const ref = fileRefOfUrl(url) ?? pathRefOfUrl(url)
  return ref ? fileRefHref(ref.path, ref.line) : null
}

/**
 * Normalize a Markdown/HTML image `src` before sanitization so local device paths (`file://`, Windows drive paths,
 * UNC shares, POSIX absolute/relative paths) become `/file?path=…` and protocol-relative CDN URLs (`//cdn.example.com/…`)
 * become `https://…` instead of being stripped or blocked by `rehype-harden`.
 * Returns `null` when `rawUrl` should stay untouched (e.g. `https://`, `http://`, `data:`, `blob:`, `/file?…`, `/drive?…`).
 */
export function normalizeImageTargetUrl(rawUrl: string): string | null {
  const url = rawUrl.trim()
  if (!url || url.startsWith("#")) return null
  if (url.startsWith("/file?") || url.startsWith("/drive?")) return null
  if (PROTOCOL_RELATIVE_WEB_URL.test(url)) {
    return `https:${url}`
  }
  const ref = fileRefOfUrl(url) ?? pathRefOfUrl(url)
  return ref ? fileRefHref(ref.path) : null
}

/** The few mdast fields the plugin reads and writes. */
interface MdNode {
  type: string
  url?: string
  children?: MdNode[]
}

/** remark plugin: `file://` and local path link/image targets become `/file?path=…`, which the sanitizer lets through. */
export function remarkFileRefs() {
  return (tree: MdNode) => {
    rewrite(tree)
  }
}

function rewrite(node: MdNode): void {
  if (node.type === "link" || node.type === "definition") {
    if (node.url) {
      const normalized = normalizeLinkTargetUrl(node.url)
      if (normalized) node.url = normalized
    }
  } else if (node.type === "image") {
    if (node.url) {
      const normalized = normalizeImageTargetUrl(node.url)
      if (normalized) node.url = normalized
    }
  }
  for (const child of node.children ?? []) rewrite(child)
}
