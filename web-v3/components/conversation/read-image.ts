import type { ToolPart } from "@/lib/types/v3"
import { IMAGE_EXT, mimeOfPath, SVG_EXT } from "@/lib/workbench/file-lang"
import { basename, commandOf, fileOf } from "./text"

export interface ReadImageTarget {
  /** Raw path reported by the tool call (may be relative to `sessionMeta.cwd`, or empty if inline-only). */
  path: string
  /** Display filename for alt text, lightbox title, and aria labels. */
  name: string
  /** Resolved image MIME type. */
  mime: string
  /** True when the target is an SVG (often read with XML source alongside visual preview). */
  isSvg: boolean
  /** Safe `data:image/...;base64,...` URI extracted directly from `part.output` when present. */
  inlineSrc: string | null
}

const IMAGE_READ_TOOL_TITLE_RE =
  /\b(view_image|read_image|open_image|load_image|inspect_image|read_file|view_file|view_file_outline)\b/i

const SAFE_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/bmp",
  "image/x-icon",
  "image/vnd.microsoft.icon",
  "image/svg+xml",
])

const DATA_IMAGE_URI_RE =
  /^data:(image\/(?:png|jpe?g|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon|svg\+xml));base64,([A-Za-z0-9+/=\s]+)$/i

const TRIVIAL_IMAGE_OUTPUT_RE =
  /^(?:\[?image(?:\s+(?:file|read|loaded|content|data|attached|displayed|previewed))?\]?|image\s+read\s+successfully\.?|read\s+image\s+file\.?|binary\s+(?:file|image).*|successfully\s+read\s+image.*|ok)$/i

function sanitizeDataImageUri(raw: string): string | null {
  const trimmed = raw.trim()
  const match = DATA_IMAGE_URI_RE.exec(trimmed)
  if (!match) return null
  const mime = match[1].toLowerCase() === "image/jpg" ? "image/jpeg" : match[1].toLowerCase()
  const b64 = match[2].replace(/\s+/g, "")
  if (b64.length < 16) return null
  return `data:${mime};base64,${b64}`
}

function buildDataUriFromBase64(data: unknown, rawMime: unknown): string | null {
  if (typeof data !== "string") return null
  const trimmed = data.trim()
  if (trimmed.startsWith("data:")) return sanitizeDataImageUri(trimmed)
  const mime =
    typeof rawMime === "string" && SAFE_IMAGE_MIMES.has(rawMime.trim().toLowerCase())
      ? rawMime.trim().toLowerCase() === "image/jpg"
        ? "image/jpeg"
        : rawMime.trim().toLowerCase()
      : "image/png"
  const b64 = trimmed.replace(/\s+/g, "")
  if (b64.length < 16 || !/^[A-Za-z0-9+/=]+$/.test(b64)) return null
  return `data:${mime};base64,${b64}`
}

/**
 * Safely extract an inline `data:image/...;base64,...` URI from structured or string tool output
 * (e.g., MCP `content: [{ type: "image", data, mimeType }]`, Anthropic `source.type === "base64"`,
 * or OpenAI `image_url`). Returns `null` for non-image or external HTTP URLs.
 */
export function extractInlineImageSrc(
  output: unknown,
  opts?: { fallbackMime?: string },
  depth = 0
): string | null {
  if (output == null || depth > 4) return null
  if (typeof output === "string") {
    const trimmed = output.trim()
    if (!trimmed) return null
    if (trimmed.startsWith("data:image/")) {
      return sanitizeDataImageUri(trimmed)
    }
    if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
      try {
        return extractInlineImageSrc(JSON.parse(trimmed), opts, depth + 1)
      } catch {
        return null
      }
    }
    return null
  }
  if (Array.isArray(output)) {
    for (const item of output) {
      const found = extractInlineImageSrc(item, opts, depth + 1)
      if (found) return found
    }
    return null
  }
  if (typeof output === "object") {
    const o = output as Record<string, unknown>
    if (o.type === "image") {
      const direct = buildDataUriFromBase64(o.data, o.mimeType ?? o.media_type ?? o.mime ?? opts?.fallbackMime)
      if (direct) return direct
      if (o.source && typeof o.source === "object") {
        const src = o.source as Record<string, unknown>
        if (src.type === "base64" || typeof src.data === "string") {
          const nested = buildDataUriFromBase64(
            src.data,
            src.media_type ?? src.mimeType ?? src.mime ?? opts?.fallbackMime
          )
          if (nested) return nested
        }
      }
      if (typeof o.url === "string") {
        const uri = sanitizeDataImageUri(o.url)
        if (uri) return uri
      }
    }
    if (o.type === "image_url") {
      if (typeof o.image_url === "string") {
        const uri = sanitizeDataImageUri(o.image_url)
        if (uri) return uri
      }
      if (o.image_url && typeof o.image_url === "object") {
        const url = (o.image_url as Record<string, unknown>).url
        if (typeof url === "string") {
          const uri = sanitizeDataImageUri(url)
          if (uri) return uri
        }
      }
    }
    if (
      o.encoding === "base64" &&
      typeof o.content === "string" &&
      o.truncated !== true &&
      opts?.fallbackMime &&
      SAFE_IMAGE_MIMES.has(opts.fallbackMime.toLowerCase())
    ) {
      const direct = buildDataUriFromBase64(o.content, opts.fallbackMime)
      if (direct) return direct
    }
    for (const key of ["image_url", "data_url", "url"]) {
      if (typeof o[key] === "string" && (o[key] as string).trim().startsWith("data:image/")) {
        const uri = sanitizeDataImageUri(o[key] as string)
        if (uri) return uri
      }
    }
    for (const key of ["content", "parts", "images", "result", "output"]) {
      if (o[key] !== undefined) {
        const found = extractInlineImageSrc(o[key], opts, depth + 1)
        if (found) return found
      }
    }
  }
  return null
}

function stripPathFragment(raw: string): string {
  return raw.replace(/#L\d+(?:-L?\d+)?$/i, "").trim()
}

export function isPreviewableImagePath(path: string): boolean {
  const clean = stripPathFragment(path)
  if (!clean) return false
  return IMAGE_EXT.test(clean) || SVG_EXT.test(clean)
}

function hasScriptCode(part: ToolPart): boolean {
  if (!part.input || typeof part.input !== "object" || Array.isArray(part.input)) return false
  const code = (part.input as Record<string, unknown>).code
  return typeof code === "string" && code.trim().length > 0
}

function isReadLikeTool(part: ToolPart): boolean {
  if (part.kind === "read") return true
  if (part.kind === "other" && IMAGE_READ_TOOL_TITLE_RE.test(part.title)) return true
  return false
}

/**
 * Determine whether a tool step represents reading an image file that can be previewed inline
 * when expanded in the conversation timeline.
 */
export function resolveReadImageTarget(part: ToolPart): ReadImageTarget | null {
  if (part.diffs?.length) return null
  if (part.kind === "execute" && commandOf(part)) return null
  if (hasScriptCode(part)) return null
  if (!isReadLikeTool(part)) return null

  const rawPath = fileOf(part)
  const cleanPath = rawPath ? stripPathFragment(rawPath) : ""
  const pathIsImage = cleanPath ? isPreviewableImagePath(cleanPath) : false

  const inlineSrc = extractInlineImageSrc(part.output, {
    fallbackMime: pathIsImage ? mimeOfPath(cleanPath) : undefined,
  })
  if (part.status === "failed" && !inlineSrc) return null

  if (!pathIsImage && !inlineSrc) return null

  const mimeFromInline = inlineSrc ? /^data:([^;]+);/i.exec(inlineSrc)?.[1]?.toLowerCase() : undefined
  const mime = pathIsImage ? mimeOfPath(cleanPath) : mimeFromInline || "image/png"
  const isSvg = (pathIsImage && SVG_EXT.test(cleanPath)) || mime === "image/svg+xml"
  const name = cleanPath ? basename(cleanPath) : part.title || "image"

  return {
    path: cleanPath,
    name,
    mime,
    isSvg,
    inlineSrc,
  }
}

/**
 * Whether raw text output on an image-read step carries useful non-binary content (e.g. SVG XML source
 * or structured metadata/OCR) worth exposing behind a secondary Source toggle.
 */
export function hasMeaningfulImageTextOutput(output: string): boolean {
  const trimmed = output.trim()
  if (!trimmed) return false
  if (trimmed.startsWith("data:image/")) return false
  if (TRIVIAL_IMAGE_OUTPUT_RE.test(trimmed)) return false
  if (/"(?:data|content)"\s*:\s*"[A-Za-z0-9+/=]{120,}"/.test(trimmed)) return false
  if (/\u0000/.test(trimmed)) return false
  return true
}
