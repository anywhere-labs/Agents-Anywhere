// Parser & Streamdown-safe preprocessor for Codex Desktop's remark-directive DSL:
//   - `:codex-file-citation{path="..." purpose="output"|"source" artifact_kind="..." page_number="..." sheet="..." range="..." ...}`
//   - `:codex-followup[visible phrase]{prompt="Complete user request"}`
//   - `::code-comment{title="[P2] ..." body="..." file="..." start=10 end=11 priority=2}`
//   - `::created-thread{threadId="..."}` / `::created-thread{clientThreadId="..."}`
//   - `::artifact-template{skill_name="..." skill_directory="..." display_name="..." artifact_kind="..."}`
//   - `::browser-complete{title="..."}`
//   - `::codex-inline-vis{...}`
//
// Preprocesses outside fenced code blocks and inline code spans so CommonMark/GFM autolinks, emphasis (`_`), and
// Streamdown's `rehype-harden` sanitizer can never split or strip directive attributes (paths with spaces/Unicode,
// URLs or backticks inside `body`/`prompt`, etc.).

export const CODEX_DIRECTIVE_FENCE_LANG = "aa-codex-directive"
export const CODEX_CITATION_HREF_PREFIX = "/codex-citation?"
export const CODEX_FOLLOWUP_HREF_PREFIX = "/codex-followup?"

export interface CodexFileCitationDirective {
  kind: "file-citation"
  path: string
  purpose?: "output" | "source" | string
  artifactKind?: string
  mode?: string
  label?: string
  pageNumber?: string
  sheet?: string
  range?: string
  slide?: string
  line?: number
  lineEnd?: number
  objectId?: string
  objectKind?: string
}

export interface CodexCodeCommentDirective {
  kind: "code-comment"
  title: string
  body: string
  file: string
  start?: number
  end?: number
  priority?: number
}

export interface CodexCreatedThreadDirective {
  kind: "created-thread"
  threadId?: string
  clientThreadId?: string
}

export interface CodexArtifactTemplateDirective {
  kind: "artifact-template"
  skillName: string
  skillDirectory?: string
  displayName: string
  artifactKind?: string
  galleryKind?: string
}

export interface CodexBrowserCompleteDirective {
  kind: "browser-complete"
  title?: string
}

export interface CodexInlineVisDirective {
  kind: "inline-vis"
  title?: string
}

export type CodexBlockDirective =
  | CodexFileCitationDirective
  | CodexCodeCommentDirective
  | CodexCreatedThreadDirective
  | CodexArtifactTemplateDirective
  | CodexBrowserCompleteDirective
  | CodexInlineVisDirective

const KNOWN_DIRECTIVE_NAMES = new Set([
  "codex-file-citation",
  "codex-followup",
  "code-comment",
  "created-thread",
  "artifact-template",
  "browser-complete",
  "codex-inline-vis",
])

interface ParsedRawDirective {
  colons: number
  name: string
  label?: string
  attrs: Record<string, string>
  start: number
  end: number
}

/** Parse `{key="val" key2=123}` starting at `braceStart` (`text[braceStart] === "{"`). Returns `null` if unclosed. */
function parseBracedAttrs(text: string, braceStart: number): { attrs: Record<string, string>; end: number } | null {
  if (text[braceStart] !== "{") return null
  const attrs: Record<string, string> = {}
  let i = braceStart + 1
  const len = text.length

  while (i < len) {
    while (i < len && /[\s,]/.test(text[i])) i++
    if (i >= len) return null
    if (text[i] === "}") return { attrs, end: i + 1 }

    // Key name (letters, digits, _, -, .)
    const keyStart = i
    while (i < len && /[A-Za-z0-9_.-]/.test(text[i])) i++
    if (i === keyStart) {
      // Unexpected token inside braces — skip to next whitespace or closing brace safely
      while (i < len && !/[\s}]/.test(text[i])) i++
      continue
    }
    const key = text.slice(keyStart, i)

    while (i < len && (text[i] === " " || text[i] === "\t")) i++
    if (i >= len) return null
    if (text[i] !== "=") {
      // Boolean shorthand flag
      attrs[key] = "true"
      continue
    }
    i++ // consume '='
    while (i < len && (text[i] === " " || text[i] === "\t")) i++
    if (i >= len) return null

    const quote = text[i]
    if (quote === '"' || quote === "'") {
      i++
      let val = ""
      let closed = false
      while (i < len) {
        const ch = text[i]
        if (ch === "\\" && i + 1 < len) {
          const next = text[i + 1]
          if (next === quote || next === "\\") {
            val += next
            i += 2
            continue
          }
          if (next === "n") {
            val += "\n"
            i += 2
            continue
          }
          if (next === "t") {
            val += "\t"
            i += 2
            continue
          }
        }
        if (ch === quote) {
          i++
          closed = true
          break
        }
        val += ch
        i++
      }
      if (!closed) return null
      attrs[key] = val
    } else {
      const valStart = i
      while (i < len && !/[\s}]/.test(text[i])) i++
      attrs[key] = text.slice(valStart, i)
    }
  }
  return null
}

/** Parse `[label]` starting at `bracketStart`. Returns `null` if unclosed. */
function parseBracketLabel(text: string, bracketStart: number): { label: string; end: number } | null {
  if (text[bracketStart] !== "[") return null
  let i = bracketStart + 1
  let out = ""
  while (i < text.length) {
    const ch = text[i]
    if (ch === "\n") return null
    if (ch === "\\" && i + 1 < text.length && (text[i + 1] === "]" || text[i + 1] === "\\")) {
      out += text[i + 1]
      i += 2
      continue
    }
    if (ch === "]") return { label: out, end: i + 1 }
    out += ch
    i++
  }
  return null
}

/** Try to parse a known Codex directive starting at index `pos` (`text[pos] === ":"`). */
function tryParseDirectiveAt(text: string, pos: number): ParsedRawDirective | null {
  if (text[pos] !== ":") return null
  // Do not match inside URLs (`https://`), drive refs (`drive:/`), or identifiers (`foo:codex-...`)
  if (pos > 0 && /[A-Za-z0-9_/:]/.test(text[pos - 1])) return null

  let colons = 0
  let i = pos
  while (i < text.length && text[i] === ":" && colons < 3) {
    colons++
    i++
  }
  if (i < text.length && text[i] === ":") return null

  const nameStart = i
  while (i < text.length && /[a-z0-9-]/.test(text[i])) i++
  const name = text.slice(nameStart, i)
  if (!KNOWN_DIRECTIVE_NAMES.has(name)) return null

  let label: string | undefined
  if (text[i] === "[") {
    const parsedLabel = parseBracketLabel(text, i)
    if (!parsedLabel) return null
    label = parsedLabel.label
    i = parsedLabel.end
  }

  let attrs: Record<string, string> = {}
  if (text[i] === "{") {
    const parsedAttrs = parseBracedAttrs(text, i)
    if (!parsedAttrs) return null
    attrs = parsedAttrs.attrs
    i = parsedAttrs.end
  } else if (name === "codex-followup") {
    if (label === undefined) return null
  } else if (name !== "browser-complete") {
    // All other directives require `{...}` attributes
    return null
  }

  return { colons, name, label, attrs, start: pos, end: i }
}

function parsePositiveInt(raw: string | undefined): number | undefined {
  if (!raw) return undefined
  const n = Number.parseInt(raw.trim(), 10)
  return Number.isFinite(n) && n > 0 ? n : undefined
}

function parseNonNegativeInt(raw: string | undefined): number | undefined {
  if (!raw) return undefined
  const n = Number.parseInt(raw.trim(), 10)
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

function toFileCitation(attrs: Record<string, string>): CodexFileCitationDirective | null {
  const path = (attrs.path ?? attrs.file ?? "").trim()
  if (!path) return null
  const line = parsePositiveInt(attrs.line ?? attrs.line_range_start ?? attrs.start)
  const lineEnd = parsePositiveInt(attrs.line_range_end ?? attrs.end)
  return {
    kind: "file-citation",
    path,
    ...(attrs.purpose ? { purpose: attrs.purpose.trim() } : {}),
    ...(attrs.artifact_kind ? { artifactKind: attrs.artifact_kind.trim() } : {}),
    ...(attrs.mode ? { mode: attrs.mode.trim() } : {}),
    ...(attrs.label ? { label: attrs.label.trim() } : {}),
    ...(attrs.page_number || attrs.page ? { pageNumber: (attrs.page_number ?? attrs.page).trim() } : {}),
    ...(attrs.sheet ? { sheet: attrs.sheet.trim() } : {}),
    ...(attrs.range ? { range: attrs.range.trim() } : {}),
    ...(attrs.slide || attrs.slide_number ? { slide: (attrs.slide ?? attrs.slide_number).trim() } : {}),
    ...(line !== undefined ? { line } : {}),
    ...(lineEnd !== undefined && lineEnd !== line ? { lineEnd } : {}),
    ...(attrs.object_id ? { objectId: attrs.object_id.trim() } : {}),
    ...(attrs.object_kind ? { objectKind: attrs.object_kind.trim() } : {}),
  }
}

function toBlockDirective(parsed: ParsedRawDirective): CodexBlockDirective | null {
  const { name, attrs } = parsed
  if (name === "codex-file-citation") {
    return toFileCitation(attrs)
  }
  if (name === "code-comment") {
    const title = (attrs.title ?? "").trim()
    const body = (attrs.body ?? "").trim()
    const file = (attrs.file ?? attrs.path ?? "").trim()
    if (!title && !body && !file) return null
    const start = parsePositiveInt(attrs.start ?? attrs.line)
    const end = parsePositiveInt(attrs.end)
    const priority = parseNonNegativeInt(attrs.priority)
    return {
      kind: "code-comment",
      title: title || file || "Code comment",
      body,
      file,
      ...(start !== undefined ? { start } : {}),
      ...(end !== undefined && end !== start ? { end } : {}),
      ...(priority !== undefined ? { priority } : {}),
    }
  }
  if (name === "created-thread") {
    const threadId = (attrs.threadId ?? attrs.thread_id ?? "").trim() || undefined
    const clientThreadId = (attrs.clientThreadId ?? attrs.client_thread_id ?? "").trim() || undefined
    if (!threadId && !clientThreadId) return null
    return { kind: "created-thread", threadId, clientThreadId }
  }
  if (name === "artifact-template") {
    const skillName = (attrs.skill_name ?? attrs.skillName ?? "").trim()
    const displayName = (attrs.display_name ?? attrs.displayName ?? skillName).trim()
    if (!skillName && !displayName) return null
    return {
      kind: "artifact-template",
      skillName: skillName || displayName,
      displayName: displayName || skillName,
      ...(attrs.skill_directory ? { skillDirectory: attrs.skill_directory.trim() } : {}),
      ...(attrs.artifact_kind ? { artifactKind: attrs.artifact_kind.trim() } : {}),
      ...(attrs.gallery_kind ? { galleryKind: attrs.gallery_kind.trim() } : {}),
    }
  }
  if (name === "browser-complete") {
    return {
      kind: "browser-complete",
      ...(attrs.title ? { title: attrs.title.trim() } : {}),
    }
  }
  if (name === "codex-inline-vis") {
    return {
      kind: "inline-vis",
      ...(attrs.title ? { title: attrs.title.trim() } : {}),
    }
  }
  return null
}

function serializeBlockFence(directive: CodexBlockDirective): string {
  // Escape backticks so the JSON payload can never prematurely close the 4-backtick fence.
  const payload = JSON.stringify(directive).replace(/`/g, "\\u0060")
  return `\`\`\`\`${CODEX_DIRECTIVE_FENCE_LANG}\n${payload}\n\`\`\`\``
}

function escapeMarkdownLinkText(text: string): string {
  return text.replace(/([\\[\]])/g, "\\$1")
}

export function buildCodexCitationHref(citation: CodexFileCitationDirective): string {
  const params = new URLSearchParams()
  params.set("path", citation.path)
  if (citation.purpose) params.set("purpose", citation.purpose)
  if (citation.artifactKind) params.set("artifact_kind", citation.artifactKind)
  if (citation.mode) params.set("mode", citation.mode)
  if (citation.label) params.set("label", citation.label)
  if (citation.pageNumber) params.set("page", citation.pageNumber)
  if (citation.sheet) params.set("sheet", citation.sheet)
  if (citation.range) params.set("range", citation.range)
  if (citation.slide) params.set("slide", citation.slide)
  if (citation.line !== undefined) params.set("line", String(citation.line))
  if (citation.lineEnd !== undefined) params.set("line_end", String(citation.lineEnd))
  if (citation.objectId) params.set("object_id", citation.objectId)
  if (citation.objectKind) params.set("object_kind", citation.objectKind)
  return `${CODEX_CITATION_HREF_PREFIX}${params.toString()}`
}

export function parseCodexCitationHref(href: string): CodexFileCitationDirective | null {
  if (!href.startsWith(CODEX_CITATION_HREF_PREFIX)) return null
  const params = new URLSearchParams(href.slice(CODEX_CITATION_HREF_PREFIX.length))
  const path = params.get("path")?.trim()
  if (!path) return null
  const line = parsePositiveInt(params.get("line") ?? undefined)
  const lineEnd = parsePositiveInt(params.get("line_end") ?? undefined)
  return {
    kind: "file-citation",
    path,
    ...(params.get("purpose") ? { purpose: params.get("purpose")! } : {}),
    ...(params.get("artifact_kind") ? { artifactKind: params.get("artifact_kind")! } : {}),
    ...(params.get("mode") ? { mode: params.get("mode")! } : {}),
    ...(params.get("label") ? { label: params.get("label")! } : {}),
    ...(params.get("page") ? { pageNumber: params.get("page")! } : {}),
    ...(params.get("sheet") ? { sheet: params.get("sheet")! } : {}),
    ...(params.get("range") ? { range: params.get("range")! } : {}),
    ...(params.get("slide") ? { slide: params.get("slide")! } : {}),
    ...(line !== undefined ? { line } : {}),
    ...(lineEnd !== undefined ? { lineEnd } : {}),
    ...(params.get("object_id") ? { objectId: params.get("object_id")! } : {}),
    ...(params.get("object_kind") ? { objectKind: params.get("object_kind")! } : {}),
  }
}

export function buildCodexFollowupHref(prompt: string): string {
  return `${CODEX_FOLLOWUP_HREF_PREFIX}${new URLSearchParams({ prompt }).toString()}`
}

export function parseCodexFollowupHref(href: string): { prompt: string } | null {
  if (!href.startsWith(CODEX_FOLLOWUP_HREF_PREFIX)) return null
  const params = new URLSearchParams(href.slice(CODEX_FOLLOWUP_HREF_PREFIX.length))
  const prompt = params.get("prompt")
  if (!prompt) return null
  return { prompt }
}

export function parseCodexDirectiveBlock(raw: string): CodexBlockDirective | null {
  try {
    const parsed = JSON.parse(raw.trim()) as Partial<CodexBlockDirective> | null
    if (!parsed || typeof parsed !== "object" || typeof parsed.kind !== "string") return null
    switch (parsed.kind) {
      case "file-citation":
        return typeof parsed.path === "string" && parsed.path.length > 0
          ? (parsed as CodexFileCitationDirective)
          : null
      case "code-comment":
        return typeof parsed.title === "string" ? (parsed as CodexCodeCommentDirective) : null
      case "created-thread":
        return parsed.threadId || parsed.clientThreadId ? (parsed as CodexCreatedThreadDirective) : null
      case "artifact-template":
        return typeof parsed.displayName === "string" ? (parsed as CodexArtifactTemplateDirective) : null
      case "browser-complete":
        return parsed as CodexBrowserCompleteDirective
      case "inline-vis":
        return parsed as CodexInlineVisDirective
      default:
        return null
    }
  } catch {
    return null
  }
}

/** Display filename (or explicit label) for a file citation. */
export function citationDisplayName(citation: CodexFileCitationDirective): string {
  if (citation.label) return citation.label
  const cleaned = citation.path.replace(/[\\/]+$/, "")
  const base = cleaned.split(/[\\/]/).pop()
  return base || citation.path
}

/** Compact locator text (page, sheet/range, slide, or line range). */
export function formatCitationLocator(citation: CodexFileCitationDirective, isZh: boolean): string | null {
  const parts: string[] = []
  if (citation.sheet && citation.range) {
    parts.push(`${citation.sheet}!${citation.range}`)
  } else if (citation.sheet) {
    parts.push(citation.sheet)
  } else if (citation.range) {
    parts.push(citation.range)
  }
  if (citation.pageNumber) {
    parts.push(isZh ? `第 ${citation.pageNumber} 页` : `p. ${citation.pageNumber}`)
  }
  if (citation.slide) {
    parts.push(isZh ? `第 ${citation.slide} 页幻灯片` : `Slide ${citation.slide}`)
  }
  if (citation.line !== undefined) {
    parts.push(citation.lineEnd && citation.lineEnd !== citation.line ? `L${citation.line}-${citation.lineEnd}` : `L${citation.line}`)
  }
  if (parts.length === 0 && citation.objectKind) {
    parts.push(citation.objectKind)
  }
  return parts.length > 0 ? parts.join(" · ") : null
}

const STREAMING_TAIL_DIRECTIVE =
  /(?:^|[\s(（【「])(:{1,2}(?:codex-file-citation|codex-followup|code-comment|created-thread|artifact-template|browser-complete|codex-inline-vis)(?:\[[^\]\n]*\]?)?(?:\{[^\n]*)?)$/

/** Process one non-code line, rewriting inline/block Codex directives outside inline code spans. */
function rewriteLine(line: string, isStreamingLastLine: boolean): string {
  const trimmed = line.trim()

  // Fast path: standalone directive occupying the whole line (excluding `codex-followup` which stays inline).
  if (trimmed.startsWith(":")) {
    const standalone = tryParseDirectiveAt(trimmed, 0)
    if (standalone && standalone.end === trimmed.length && standalone.name !== "codex-followup") {
      const block = toBlockDirective(standalone)
      if (block) {
        return `\n${serializeBlockFence(block)}\n`
      }
    }
  }

  // General line scan: preserve inline code spans (`...`), rewrite inline directives and embedded block directives.
  let out = ""
  let i = 0
  const len = line.length

  while (i < len) {
    // Preserve CommonMark inline code spans (matching backtick run count).
    if (line[i] === "`") {
      let ticks = 0
      while (i + ticks < len && line[i + ticks] === "`") ticks++
      const closeFence = "`".repeat(ticks)
      const closeIdx = line.indexOf(closeFence, i + ticks)
      if (closeIdx !== -1) {
        out += line.slice(i, closeIdx + ticks)
        i = closeIdx + ticks
        continue
      }
      out += line.slice(i)
      break
    }

    if (line[i] === ":") {
      const parsed = tryParseDirectiveAt(line, i)
      if (parsed) {
        if (parsed.name === "codex-followup") {
          const phrase = (parsed.label ?? "").trim()
          const prompt = (parsed.attrs.prompt ?? phrase).trim()
          if (phrase && prompt) {
            out += `[${escapeMarkdownLinkText(phrase)}](${buildCodexFollowupHref(prompt)})`
            i = parsed.end
            continue
          }
        } else if (parsed.name === "codex-file-citation") {
          const citation = toFileCitation(parsed.attrs)
          if (citation) {
            // Standalone output citations become cards; inline citations become compact pills.
            const beforeEmpty = out.trim().length === 0
            const afterEmpty = line.slice(parsed.end).trim().length === 0
            if (citation.purpose === "output" && beforeEmpty && afterEmpty) {
              out += `\n${serializeBlockFence(citation)}\n`
            } else if (citation.purpose === "output" && afterEmpty) {
              out += `\n\n${serializeBlockFence(citation)}\n`
            } else {
              out += `[${escapeMarkdownLinkText(citationDisplayName(citation))}](${buildCodexCitationHref(citation)})`
            }
            i = parsed.end
            continue
          }
        } else {
          const block = toBlockDirective(parsed)
          if (block) {
            out += `\n\n${serializeBlockFence(block)}\n\n`
            i = parsed.end
            continue
          }
        }
      }
    }

    out += line[i]
    i++
  }

  // While streaming, suppress an unclosed trailing directive header on the last line so raw DSL never flickers.
  if (isStreamingLastLine) {
    const tailMatch = STREAMING_TAIL_DIRECTIVE.exec(out)
    if (tailMatch && tailMatch[1]) {
      const startOfDirective = out.length - tailMatch[1].length
      out = out.slice(0, startOfDirective)
    }
  }

  return out
}

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/

/**
 * Rewrite Codex Desktop markdown directives into Streamdown-safe code blocks (for cards) and internal links (for
 * inline citations & follow-ups), strictly skipping fenced code blocks and inline code spans.
 */
export function preprocessCodexDirectives(markdown: string, options?: { streaming?: boolean }): string {
  if (!markdown || !markdown.includes(":")) return markdown
  // Quick negative check before scanning line by line
  if (
    !markdown.includes(":codex-") &&
    !markdown.includes("::code-comment") &&
    !markdown.includes("::created-thread") &&
    !markdown.includes("::artifact-template") &&
    !markdown.includes("::browser-complete")
  ) {
    return markdown
  }

  const lines = markdown.split("\n")
  const out: string[] = []
  let activeFence: { char: string; len: number } | null = null
  const streaming = Boolean(options?.streaming)

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]
    if (activeFence) {
      out.push(line)
      const closeRe = new RegExp(`^ {0,3}${activeFence.char}{${activeFence.len},}[ \\t]*$`)
      if (closeRe.test(line)) {
        activeFence = null
      }
      continue
    }

    const fenceMatch = FENCE_OPEN.exec(line)
    if (fenceMatch) {
      const marker = fenceMatch[1]
      // CommonMark: backtick fence info strings cannot contain backticks.
      if (marker[0] !== "`" || !line.slice(fenceMatch[0].length).includes("`")) {
        activeFence = { char: marker[0], len: marker.length }
        out.push(line)
        continue
      }
    }

    out.push(rewriteLine(line, streaming && idx === lines.length - 1))
  }

  return out.join("\n")
}
