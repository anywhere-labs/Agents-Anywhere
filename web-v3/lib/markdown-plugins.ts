import { defaultRehypePlugins, defaultRemarkPlugins } from "streamdown"
import type { Pluggable, PluggableList } from "unified"

import { driveRefHref, isDriveRef, remarkDriveRefs } from "@/lib/drive/refs"
import {
  normalizeImageTargetUrl,
  normalizeLinkTargetUrl,
  remarkFileRefs,
} from "@/lib/file-refs"
import { APP_NAV_HREF_PREFIX, parseAppNavLink, remarkAppNavLinks } from "@/lib/nav-links"

interface HastNode {
  type: string
  tagName?: string
  properties?: Record<string, unknown>
  children?: HastNode[]
}

/**
 * Normalize a `#fragment` anchor to match WHATWG `new URL(hash, base).hash` verbatim so
 * `rehype-harden` never falsely blocks CJK / Unicode / spaced heading links such as
 * `[兼容测试](#多版本-android-system-webview-兼容性测试)`.
 */
export function normalizeHashHref(rawHash: string): string | null {
  const trimmed = rawHash.trim()
  if (!trimmed.startsWith("#") || trimmed.length <= 1) return null
  try {
    const encoded = new URL(trimmed, "http://example.com").hash
    return encoded && encoded.startsWith("#") ? encoded : null
  } catch {
    return null
  }
}

/**
 * Normalize raw HTML `<img src>` and `<a href>` attributes BEFORE `rehype-sanitize`:
 * - Rewrites local device paths (`file://`, Windows/POSIX/relative paths), `drive:/…` refs, and
 *   protocol-relative web URLs (`//cdn.example.com/…`) consistently across both Markdown and raw HTML.
 * - Percent-encodes `#fragment` anchors (including CJK/Unicode) so `rehype-harden` accepts them.
 * - Converts bare named anchors (`<a id="top"></a>` / `<a name="sec"></a>` without `href`) into
 *   `<span id="…">` so `rehype-harden` never replaces them with spurious ` [blocked]` text.
 * - Strips whitespace inside `http(s)://` URLs so valid external URLs aren't rejected by `new URL()`.
 */
function rehypeNormalizeLinksAndImages() {
  return (tree: HastNode) => {
    const walk = (node: HastNode, inProtectedAncestor: boolean) => {
      if (node.type === "element" && node.properties) {
        if (node.tagName === "img") {
          const rawSrc = node.properties.src
          if (typeof rawSrc === "string") {
            const trimmed = rawSrc.trim()
            if (isDriveRef(trimmed)) {
              node.properties.src = driveRefHref(trimmed)
            } else {
              const normalized = normalizeImageTargetUrl(trimmed)
              if (normalized) {
                node.properties.src = normalized
              } else if (/^https?:\/\//i.test(trimmed) && /\s/.test(trimmed)) {
                node.properties.src = trimmed.replace(/\s+/g, "%20")
              }
            }
          }
        } else if (node.tagName === "a") {
          const rawHref = node.properties.href
          const rawStr = typeof rawHref === "string" ? rawHref : ""
          const hasControl = /[\u0000-\u001F\u007F]/u.test(rawStr)
          const trimmed = rawStr.trim()
          if (!trimmed) {
            // Pure HTML anchor target (`<a id="top"></a>` or `<a name="sec"></a>`) without a navigable href.
            node.tagName = "span"
            delete node.properties.href
            if (!node.properties.id && typeof node.properties.name === "string" && node.properties.name.trim()) {
              node.properties.id = node.properties.name.trim()
            }
          } else if (
            inProtectedAncestor &&
            (/^aa:\/\//iu.test(trimmed) ||
              trimmed.startsWith(APP_NAV_HREF_PREFIX) ||
              (!hasControl && parseAppNavLink(rawStr) !== null))
          ) {
            // Inside raw HTML `<code>`, `<pre>`, or an outer `<a>`, never convert `aa://` / app-nav anchors
            // into interactive buttons — downgrade quietly to plain inline text (`<span>`).
            node.tagName = "span"
            delete node.properties.href
          } else if (hasControl) {
            // Never trim away raw control characters (e.g. `&#9;` / `\n`) before `rehype-sanitize` / `rehype-harden`.
          } else if (trimmed.startsWith("#")) {
            const normalizedHash = normalizeHashHref(trimmed)
            if (normalizedHash) {
              node.properties.href = normalizedHash
            }
          } else if (isDriveRef(trimmed)) {
            node.properties.href = driveRefHref(trimmed)
          } else {
            const normalized = normalizeLinkTargetUrl(rawStr, { upgradeProtocolRelative: true })
            if (normalized) {
              node.properties.href = normalized
            } else if (/^https?:\/\//i.test(trimmed) && /\s/.test(trimmed)) {
              node.properties.href = trimmed.replace(/\s+/g, "%20")
            }
          }
        }
      }
      const nextProtected =
        inProtectedAncestor ||
        (node.type === "element" &&
          (node.tagName === "code" || node.tagName === "pre" || node.tagName === "a"))
      if (Array.isArray(node.children)) {
        for (const child of node.children) walk(child, nextProtected)
      }
    }
    walk(tree, false)
  }
}

/**
 * Marks `<img>` elements that sit inside an `<a>` (e.g. README shields/badges) AFTER sanitization so the custom
 * image renderer avoids wrapping them in an interactive `<button>` inside an anchor.
 */
function rehypeTagLinkedImages() {
  return (tree: HastNode) => {
    const walk = (node: HastNode, insideLink: boolean) => {
      const isLink = node.type === "element" && node.tagName === "a"
      if (node.type === "element" && node.tagName === "img" && insideLink) {
        node.properties ??= {}
        node.properties.dataInLink = "true"
      }
      if (Array.isArray(node.children)) {
        for (const child of node.children) walk(child, insideLink || isLink)
      }
    }
    walk(tree, false)
  }
}

function buildSanitizeWithDataImages(sanitizePlugin: Pluggable | undefined): Pluggable | null {
  if (!sanitizePlugin) return null
  if (!Array.isArray(sanitizePlugin) || sanitizePlugin.length < 2) return sanitizePlugin
  const [fn, rawSchema, ...rest] = sanitizePlugin
  if (!rawSchema || typeof rawSchema !== "object") return sanitizePlugin
  const schema = rawSchema as {
    protocols?: Record<string, string[] | undefined>
    [key: string]: unknown
  }
  const existingSrc = Array.isArray(schema.protocols?.src) ? schema.protocols.src : ["http", "https"]
  const nextSrc = existingSrc.includes("data") ? existingSrc : [...existingSrc, "data"]
  // Allow `data:` ONLY on `src` so inline `data:image/*` reaches `rehype-harden` (which has
  // `allowDataImages: true` and strictly enforces `data:image/` while rejecting `data:text/html` etc.).
  // `href` protocols remain untouched so `data:` links are still stripped by `rehype-sanitize`.
  const nextSchema = {
    ...schema,
    protocols: {
      ...schema.protocols,
      src: nextSrc,
    },
  }
  return [fn, nextSchema, ...rest] as Pluggable
}

function buildHardenWithQuietFallback(hardenPlugin: Pluggable | undefined): Pluggable | null {
  if (!hardenPlugin) return null
  if (!Array.isArray(hardenPlugin) || hardenPlugin.length < 2) return hardenPlugin
  const [fn, rawOpts, ...rest] = hardenPlugin
  if (!rawOpts || typeof rawOpts !== "object") return hardenPlugin
  // Still blocks all dangerous schemes (`javascript:`, `vbscript:`, non-image `data:`, malformed URLs)
  // by stripping interactivity, but falls back cleanly to plain text (`text-only`) instead of injecting
  // raw English `[blocked]` / `[Image blocked: …]` badges into documents.
  const nextOpts = {
    ...(rawOpts as Record<string, unknown>),
    linkBlockPolicy: "text-only",
    imageBlockPolicy: "text-only",
  }
  return [fn, nextOpts, ...rest] as Pluggable
}

/**
 * Remark plugins for conversation and preview Markdown:
 * Streamdown defaults (GFM, code fence meta), then app nav links (`aa://…` and allowlisted app routes),
 * then file refs (links + images), then Drive refs (links + images).
 * App nav links run before file refs so `/sessions/…`, `/devices/…`, `aa://…` become `/aa-nav?to=…`
 * while arbitrary POSIX file paths (`/Users/…`) stay handled by `remarkFileRefs`.
 */
export const markdownRemarkPlugins: PluggableList = [
  ...Object.values(defaultRemarkPlugins),
  remarkAppNavLinks,
  remarkFileRefs,
  remarkDriveRefs,
]

/**
 * Rehype plugins for conversation and preview Markdown:
 * - Parses raw HTML (`defaultRehypePlugins.raw`)
 * - Normalizes raw HTML `<img src>`, `<a href>`, `#unicode-anchors`, and bare `<a id/name>` before sanitization
 * - Runs `rehype-sanitize` with `data` allowed on `src` (never `href`) so `data:image/*` is not stripped
 *   before `rehype-harden` validates it
 * - Runs `undoubleClobberPrefix` and `rehype-harden` (blocking unsafe URLs cleanly with `text-only` fallback)
 * - Tags linked images (`<a><img /></a>`) with `data-in-link="true"`
 */
export function createMarkdownRehypePlugins(): PluggableList {
  const plugins: PluggableList = []
  if (defaultRehypePlugins.raw) plugins.push(defaultRehypePlugins.raw)
  plugins.push(rehypeNormalizeLinksAndImages)
  const sanitize = buildSanitizeWithDataImages(defaultRehypePlugins.sanitize)
  if (sanitize) plugins.push(sanitize)
  if (defaultRehypePlugins.undoubleClobberPrefix) {
    plugins.push(defaultRehypePlugins.undoubleClobberPrefix)
  }
  const harden = buildHardenWithQuietFallback(defaultRehypePlugins.harden)
  if (harden) plugins.push(harden)
  for (const [key, plugin] of Object.entries(defaultRehypePlugins)) {
    if (key === "raw" || key === "sanitize" || key === "undoubleClobberPrefix" || key === "harden") {
      continue
    }
    plugins.push(plugin)
  }
  plugins.push(rehypeTagLinkedImages)
  return plugins
}

export const markdownRehypePlugins: PluggableList = createMarkdownRehypePlugins()
