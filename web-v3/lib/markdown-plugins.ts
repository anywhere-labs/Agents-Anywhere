import { defaultRehypePlugins, defaultRemarkPlugins } from "streamdown"
import type { Pluggable, PluggableList } from "unified"

import { driveRefHref, isDriveRef, remarkDriveRefs } from "@/lib/drive/refs"
import { normalizeImageTargetUrl, remarkFileRefs } from "@/lib/file-refs"

interface HastNode {
  type: string
  tagName?: string
  properties?: Record<string, unknown>
  children?: HastNode[]
}

/**
 * Rewrites local device paths (`file://`, Windows paths, POSIX absolute/relative paths), `drive:/…` refs,
 * and protocol-relative CDN URLs (`//cdn.example.com/…`) on HTML `<img>` elements BEFORE `rehype-sanitize`
 * so raw HTML `<img>` tags get the same treatment as Markdown `![alt](src)` images.
 */
function rehypeRewriteImageSrc() {
  return (tree: HastNode) => {
    const walk = (node: HastNode) => {
      if (node.type === "element" && node.tagName === "img" && node.properties) {
        const rawSrc = node.properties.src
        if (typeof rawSrc === "string") {
          const trimmed = rawSrc.trim()
          if (isDriveRef(trimmed)) {
            node.properties.src = driveRefHref(trimmed)
          } else {
            const normalized = normalizeImageTargetUrl(trimmed)
            if (normalized) {
              node.properties.src = normalized
            }
          }
        }
      }
      if (Array.isArray(node.children)) {
        for (const child of node.children) walk(child)
      }
    }
    walk(tree)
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

/**
 * Remark plugins for conversation and preview Markdown:
 * Streamdown defaults (GFM, code fence meta), then file refs (links + images), then Drive refs (links + images).
 * Files run before Drive so bare paths become `/file?…` and are not mistaken for Drive refs.
 */
export const markdownRemarkPlugins: PluggableList = [
  ...Object.values(defaultRemarkPlugins),
  remarkFileRefs,
  remarkDriveRefs,
]

/**
 * Rehype plugins for conversation and preview Markdown:
 * - Parses raw HTML (`defaultRehypePlugins.raw`)
 * - Rewrites raw HTML `<img src>` local/file/drive/protocol-relative targets before sanitization
 * - Runs `rehype-sanitize` with `data` allowed on `src` (never `href`) so `data:image/*` is not stripped
 *   before `rehype-harden` validates it
 * - Runs `undoubleClobberPrefix` and `rehype-harden` (which blocks non-image `data:` and unsafe URLs)
 * - Tags linked images (`<a><img /></a>`) with `data-in-link="true"`
 */
export function createMarkdownRehypePlugins(): PluggableList {
  const plugins: PluggableList = []
  if (defaultRehypePlugins.raw) plugins.push(defaultRehypePlugins.raw)
  plugins.push(rehypeRewriteImageSrc)
  const sanitize = buildSanitizeWithDataImages(defaultRehypePlugins.sanitize)
  if (sanitize) plugins.push(sanitize)
  if (defaultRehypePlugins.undoubleClobberPrefix) {
    plugins.push(defaultRehypePlugins.undoubleClobberPrefix)
  }
  if (defaultRehypePlugins.harden) plugins.push(defaultRehypePlugins.harden)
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
