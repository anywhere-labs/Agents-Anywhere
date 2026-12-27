// Pure helpers for FilePreview: byte-budgeted LRU caching, chunked binary decoding,
// code syntax-highlighting safety guards, in-file search matching, CSV/TSV & JSON parsing,
// and relative Markdown image path resolution.

import { fileRefOfHref } from "@/lib/file-refs"
import type { ReadFileResult } from "@/lib/types/v3"
import { isAbsoluteDevicePath, isWindowsPath } from "@/lib/workbench/tree"

/** Single RPC read cap stays safely under connector-v3's 5 MiB MAX_FS_READ_BYTES limit. */
export const RPC_READ_CHUNK_BYTES = 4 * 1024 * 1024
/** Initial text read size (and "load more" step size). */
export const TEXT_PREVIEW_CHUNK_BYTES = 1024 * 1024
/** Upper bound for direct RPC browser downloads and inline media pulls over MeshCall. */
export const DOWNLOAD_MAX_BYTES = 10 * 1024 * 1024
/** Maximum total size read in chunks for inline images and PDFs over RPC. */
export const IMAGE_PDF_PREVIEW_MAX_BYTES = DOWNLOAD_MAX_BYTES
/** Maximum total size read in chunks for inline audio and video previews over RPC. */
export const MEDIA_PREVIEW_MAX_BYTES = DOWNLOAD_MAX_BYTES

/** True when a file exceeds the direct RPC download limit and should route via Cloud Drive instead. */
export function exceedsDirectDownload(size: number | null | undefined): boolean {
  return typeof size === "number" && Number.isFinite(size) && size > DOWNLOAD_MAX_BYTES
}

/** Safety thresholds for Shiki main-thread syntax highlighting. */
export const PREVIEW_HIGHLIGHT_MAX_LINES = 2000
export const PREVIEW_HIGHLIGHT_MAX_CHARS = 250_000
export const PREVIEW_HIGHLIGHT_MAX_LINE_LENGTH = 2000

/** Max JSON size formatted/parsed into an interactive tree. */
export const JSON_PREVIEW_MAX_CHARS = 512 * 1024

export interface CachedPreviewEntry {
  key: string
  mtime: string
  size: number
  bytes: number
  result: ReadFileResult
}

/**
 * Byte-budgeted LRU cache keyed by `${deviceId}:${path}` so switching tabs or reopening recent
 * files is instant without retaining hundreds of megabytes of base64 buffers indefinitely.
 */
export class FilePreviewCache {
  private readonly entries = new Map<string, CachedPreviewEntry>()
  private totalBytes = 0

  constructor(
    private readonly maxBytes = 24 * 1024 * 1024,
    private readonly maxEntries = 32
  ) {}

  static keyOf(deviceId: string, path: string): string {
    return `${deviceId}:${path}`
  }

  get byteSize(): number {
    return this.totalBytes
  }

  get size(): number {
    return this.entries.size
  }

  get(deviceId: string, path: string): CachedPreviewEntry | undefined {
    const key = FilePreviewCache.keyOf(deviceId, path)
    const hit = this.entries.get(key)
    if (!hit) return undefined
    // Refresh recency (LRU)
    this.entries.delete(key)
    this.entries.set(key, hit)
    return hit
  }

  getMatching(deviceId: string, path: string, mtime: string | null | undefined, size?: number): ReadFileResult | undefined {
    const hit = this.get(deviceId, path)
    if (!hit) return undefined
    if (mtime && hit.mtime !== mtime) return undefined
    if (size !== undefined && hit.size !== size) return undefined
    return hit.result
  }

  set(deviceId: string, path: string, result: ReadFileResult): void {
    const key = FilePreviewCache.keyOf(deviceId, path)
    const bytes = result.content.length * 2 // JS UTF-16 string footprint estimate
    if (bytes > this.maxBytes) {
      this.delete(deviceId, path)
      return
    }
    const existing = this.entries.get(key)
    if (existing) {
      this.totalBytes -= existing.bytes
      this.entries.delete(key)
    }
    this.entries.set(key, {
      key,
      mtime: result.mtime,
      size: result.size,
      bytes,
      result,
    })
    this.totalBytes += bytes
    this.evictIfNeeded()
  }

  delete(deviceId: string, path: string): void {
    const key = FilePreviewCache.keyOf(deviceId, path)
    const existing = this.entries.get(key)
    if (!existing) return
    this.totalBytes -= existing.bytes
    this.entries.delete(key)
  }

  /** Remove every cached preview entry belonging to a device. */
  deleteDevice(deviceId: string): number {
    const prefix = `${deviceId}:`
    let removed = 0
    for (const [key, entry] of [...this.entries.entries()]) {
      if (!key.startsWith(prefix)) continue
      this.totalBytes -= entry.bytes
      this.entries.delete(key)
      removed += 1
    }
    if (this.entries.size === 0) this.totalBytes = 0
    return removed
  }

  /** Remove cached entries matching `dirPath` itself or nested inside `dirPath` on `deviceId`. */
  deletePrefix(deviceId: string, dirPath: string): number {
    const trimmed = dirPath.replace(/[\\/]+$/, "")
    if (!trimmed) return this.deleteDevice(deviceId)
    const exact = FilePreviewCache.keyOf(deviceId, trimmed)
    const posixPrefix = `${exact}/`
    const winPrefix = `${exact}\\`
    let removed = 0
    for (const [key, entry] of [...this.entries.entries()]) {
      if (key !== exact && !key.startsWith(posixPrefix) && !key.startsWith(winPrefix)) continue
      this.totalBytes -= entry.bytes
      this.entries.delete(key)
      removed += 1
    }
    if (this.entries.size === 0) this.totalBytes = 0
    return removed
  }

  clear(): void {
    this.entries.clear()
    this.totalBytes = 0
  }

  private evictIfNeeded(): void {
    while ((this.entries.size > this.maxEntries || this.totalBytes > this.maxBytes) && this.entries.size > 0) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined) break
      const oldest = this.entries.get(oldestKey)
      this.entries.delete(oldestKey)
      if (oldest) this.totalBytes -= oldest.bytes
    }
  }
}

export const sharedFilePreviewCache = new FilePreviewCache()

/**
 * Appends cache-busting query params (`v=<token>`, and optionally `reload=1`) to an HTTP(S) or
 * mobile native `aa-app://` URL while preserving existing query parameters and hash fragments.
 * Returns `blob:` / `data:` URLs unchanged.
 */
export function appendCacheBustQuery(
  url: string,
  token: string | number,
  opts?: { reloadFlag?: boolean }
): string {
  if (!url || !token) return url
  if (/^(blob:|data:)/i.test(url)) return url
  const hashIndex = url.indexOf("#")
  const base = hashIndex >= 0 ? url.slice(0, hashIndex) : url
  const hash = hashIndex >= 0 ? url.slice(hashIndex) : ""
  const qIndex = base.indexOf("?")
  const pathname = qIndex >= 0 ? base.slice(0, qIndex) : base
  const params = new URLSearchParams(qIndex >= 0 ? base.slice(qIndex + 1) : "")
  params.set("v", String(token))
  if (opts?.reloadFlag) params.set("reload", "1")
  return `${pathname}?${params.toString()}${hash}`
}

/** Decode base64 to bytes, preferring native `Uint8Array.fromBase64` when available. */
export function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const fromB64 = (Uint8Array as unknown as { fromBase64?: (s: string) => Uint8Array<ArrayBuffer> }).fromBase64
  if (typeof fromB64 === "function") {
    try {
      return fromB64(b64)
    } catch {
      // Fallback for non-standard whitespace/padding
    }
  }
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

export function bytesOfReadResult(result: ReadFileResult): Uint8Array {
  return result.encoding === "base64" ? base64ToBytes(result.content) : new TextEncoder().encode(result.content)
}

/** Combine multiple byte chunks into a single Uint8Array. */
export function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  if (chunks.length === 1) return chunks[0]!
  let total = 0
  for (const c of chunks) total += c.byteLength
  const out = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    out.set(c, offset)
    offset += c.byteLength
  }
  return out
}

/** Decode a UTF-8 continuation chunk (connector returns offset > 0 slices as base64) into text. */
export function decodeContinuationText(chunk: ReadFileResult): string {
  if (chunk.encoding === "utf8") return chunk.content
  const bytes = base64ToBytes(chunk.content)
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes)
}

export type HighlightGuardResult =
  | { allowed: true }
  | { allowed: false; reason: "too_many_lines" | "too_large" | "long_line" }

/** Decide whether a text file is safe to run through synchronous Shiki highlighting. */
export function shouldHighlightCode(text: string, lines?: readonly string[]): HighlightGuardResult {
  if (text.length > PREVIEW_HIGHLIGHT_MAX_CHARS) {
    return { allowed: false, reason: "too_large" }
  }
  const rows = lines ?? text.split("\n")
  if (rows.length > PREVIEW_HIGHLIGHT_MAX_LINES) {
    return { allowed: false, reason: "too_many_lines" }
  }
  for (let i = 0; i < rows.length; i++) {
    if (rows[i]!.length > PREVIEW_HIGHLIGHT_MAX_LINE_LENGTH) {
      return { allowed: false, reason: "long_line" }
    }
  }
  return { allowed: true }
}

export interface LineMatch {
  /** 0-based index into `lines`. */
  lineIndex: number
  /** `[start, end]` character spans within that line. */
  ranges: Array<[number, number]>
}

export interface FileSearchResult {
  matches: LineMatch[]
  totalHits: number
  /** Map of 0-based line index → character spans for O(1) lookup while rendering virtual rows. */
  byLine: Map<number, Array<[number, number]>>
}

const MAX_SEARCH_HITS = 5000

/** Case-insensitive in-file search across split lines (bounded so huge files stay responsive). */
export function findLineMatches(lines: readonly string[], rawQuery: string): FileSearchResult {
  const query = rawQuery.trim()
  const byLine = new Map<number, Array<[number, number]>>()
  if (!query) return { matches: [], totalHits: 0, byLine }

  const needle = query.toLowerCase()
  const len = needle.length
  const matches: LineMatch[] = []
  let totalHits = 0

  for (let i = 0; i < lines.length && totalHits < MAX_SEARCH_HITS; i++) {
    const lower = lines[i]!.toLowerCase()
    let pos = lower.indexOf(needle)
    if (pos === -1) continue
    const ranges: Array<[number, number]> = []
    while (pos !== -1 && totalHits < MAX_SEARCH_HITS) {
      ranges.push([pos, pos + len])
      totalHits += 1
      pos = lower.indexOf(needle, pos + len)
    }
    matches.push({ lineIndex: i, ranges })
    byLine.set(i, ranges)
  }

  return { matches, totalHits, byLine }
}

export interface ParsedTable {
  headers: string[]
  rows: string[][]
  totalColumns: number
  truncatedRows: boolean
  truncatedCols: boolean
}

/**
 * RFC 4180 compliant CSV/TSV parser bounded for interactive preview rendering.
 */
export function parseDelimitedTable(
  text: string,
  delimiter: "," | "\t" = ",",
  maxRows = 1500,
  maxCols = 80
): ParsedTable {
  const allRows: string[][] = []
  let row: string[] = []
  let field = ""
  let inQuotes = false
  let truncatedRows = false
  let truncatedCols = false

  const pushField = () => {
    if (row.length < maxCols) {
      row.push(field)
    } else {
      truncatedCols = true
    }
    field = ""
  }

  const pushRow = () => {
    pushField()
    // Ignore trailing empty line at EOF
    if (row.length === 1 && row[0] === "" && allRows.length > 0) {
      row = []
      return
    }
    if (allRows.length <= maxRows) {
      allRows.push(row)
    } else {
      truncatedRows = true
    }
    row = []
  }

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i += 1
        } else {
          inQuotes = false
        }
      } else {
        field += ch
      }
      continue
    }
    if (ch === '"' && field.length === 0) {
      inQuotes = true
    } else if (ch === delimiter) {
      pushField()
    } else if (ch === "\r") {
      if (text[i + 1] === "\n") i += 1
      pushRow()
      if (truncatedRows) break
    } else if (ch === "\n") {
      pushRow()
      if (truncatedRows) break
    } else {
      field += ch
    }
  }

  if (!truncatedRows && (field.length > 0 || row.length > 0)) {
    pushRow()
  }

  if (allRows.length === 0) {
    return { headers: [], rows: [], totalColumns: 0, truncatedRows: false, truncatedCols: false }
  }

  const headers = allRows[0]!
  const body = allRows.slice(1)
  let totalColumns = headers.length
  for (const r of body) {
    if (r.length > totalColumns) totalColumns = r.length
  }
  return {
    headers,
    rows: body,
    totalColumns,
    truncatedRows,
    truncatedCols,
  }
}

export interface JsonPreviewData {
  value: unknown
  formatted: string
}

export function tryParseJsonPreview(text: string): JsonPreviewData | null {
  if (!text || text.length > JSON_PREVIEW_MAX_CHARS) return null
  try {
    const value: unknown = JSON.parse(text)
    const formatted = JSON.stringify(value, null, 2)
    return { value, formatted }
  } catch {
    return null
  }
}

/**
 * Resolve an image `src` written inside a Markdown document on a device to an absolute device path.
 * Returns `null` for web URLs (`https://`, `data:`, `blob:`) so standard remote images stay untouched.
 */
export function resolveRelativeDevicePath(baseFilePath: string, rawSrc: string): string | null {
  const src = rawSrc.trim()
  if (!src) return null

  // Unwrap synthetic `/file?path=...` hrefs emitted by `remarkFileRefs` for Markdown images.
  const wrappedFileRef = fileRefOfHref(src)
  let clean: string
  if (wrappedFileRef) {
    clean = wrappedFileRef.path.trim()
  } else {
    if (/^(?:https?:|data:|blob:|mailto:|tel:|#)/i.test(src)) return null
    clean = src.split("#")[0]?.split("?")[0] ?? ""
    try {
      clean = decodeURIComponent(clean)
    } catch {
      // Keep literal % if malformed
    }
  }
  if (!clean) return null

  if (/^file:\/\//i.test(clean)) {
    const stripped = clean.replace(/^file:\/{2,3}/i, "/")
    return /^\/[A-Za-z]:[\\/]/.test(stripped) ? stripped.slice(1) : stripped
  }

  if (isAbsoluteDevicePath(clean)) return clean

  const win = isWindowsPath(baseFilePath)
  const sep = win ? "\\" : "/"
  const normalizedBase = baseFilePath.replace(/[\\/]+$/, "")
  const lastSep = Math.max(normalizedBase.lastIndexOf("/"), normalizedBase.lastIndexOf("\\"))
  const baseDir = lastSep > 0 ? normalizedBase.slice(0, lastSep) : win ? normalizedBase.slice(0, 3) : "/"

  const combinedParts = [
    ...baseDir.split(/[\\/]+/).filter(Boolean),
    ...clean.split(/[\\/]+/).filter(Boolean),
  ]

  const stack: string[] = []
  const winDrive = win && /^[A-Za-z]:$/.test(combinedParts[0] ?? "") ? combinedParts.shift()! : null
  for (const part of combinedParts) {
    if (part === ".") continue
    if (part === "..") {
      if (stack.length > 0) stack.pop()
      continue
    }
    stack.push(part)
  }

  if (winDrive) {
    return `${winDrive}\\${stack.join("\\")}`
  }
  return `${sep}${stack.join(sep)}`
}
