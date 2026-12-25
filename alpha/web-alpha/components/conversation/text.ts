// Small text helpers shared by the thread's parts.
import type { ToolPart } from '@/lib/types/v3'
import { languageForPath } from '@/lib/workbench/file-lang'
import { formatSize } from '@/lib/workbench/time'

export const basename = (p: string) => p.split(/[\\/]/).pop() || p
export const extOf = (p: string) => (basename(p).split('.').slice(1).pop() ?? '').toLowerCase()
export const languageOf = (path: string) => languageForPath(path, '')

export function formatTokens(v: number) {
  if (v < 1000) return String(v)
  if (v < 1_000_000) return `${(v / 1000).toFixed(v < 10_000 ? 1 : 0).replace(/\.0$/, '')}k`
  return `${(v / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
}

export function formatBytes(n: number) {
  return formatSize(n)
}

export function duration(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s} 秒`
  const m = Math.floor(s / 60)
  return `${m} 分 ${String(s % 60).padStart(2, '0')} 秒`
}

export function clock(iso: string) {
  const d = new Date(iso)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** ACP tool output (rawOutput, or the text content) as text. */
export function outputText(v: unknown): string {
  if (v == null) return ''
  if (typeof v === 'string') return v
  if (Array.isArray(v)) return v.map(outputText).filter(Boolean).join('\n')
  if (typeof v === 'object') {
    const o = v as Record<string, unknown>
    for (const k of ['stdout', 'output', 'text', 'content', 'formatted_output', 'aggregated_output']) {
      if (typeof o[k] === 'string') return o[k] as string
    }
    // An MCP tool result ({ content: [{ type: "text", text }], structuredContent? }): its text blocks.
    if (Array.isArray(o.content)) {
      const text = o.content
        .map((c) => (c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string' ? (c as { text: string }).text : ''))
        .filter(Boolean)
        .join('\n')
      if (text) return text
    }
    if (Object.keys(o).length === 1 && 'exit_code' in o) return ''
  }
  try {
    return JSON.stringify(v, null, 2)
  } catch {
    return String(v)
  }
}

/** An exit code, when the output says one. */
export function exitCodeOf(v: unknown): number | undefined {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const o = v as Record<string, unknown>
    const c = o.exit_code ?? o.exitCode
    if (typeof c === 'number') return c
  }
  return undefined
}

type Input = {
  command?: unknown
  path?: unknown
  Path?: unknown
  file_path?: unknown
  filePath?: unknown
  absolute_path?: unknown
  AbsolutePath?: unknown
  image_path?: unknown
  local_image_path?: unknown
  target_file?: unknown
  TargetFile?: unknown
  pattern?: unknown
  query?: unknown
  url?: unknown
  line?: unknown
  offset?: unknown
  limit?: unknown
  cwd?: unknown
}
const inputOf = (t: ToolPart) => (t.input ?? {}) as Input

export function commandOf(t: ToolPart): string | undefined {
  const c = inputOf(t).command
  if (typeof c === 'string') return c
  if (Array.isArray(c)) return c.join(' ')
  return undefined
}

export function cwdOf(t: ToolPart): string | undefined {
  const c = inputOf(t).cwd
  return typeof c === 'string' ? c : undefined
}

/**
 * A call's arguments as readable lines ("env: prod"), to say what a tool is asked to do when the UI has no words of its
 * own for it. `title`: what is already said about the call; an argument it ends with ("Write notes.md") is left out.
 */
export function argumentsText(t: ToolPart, title = ''): string {
  const text = (v: unknown) => {
    if (typeof v === 'string' && v !== '') return v
    const line = JSON.stringify(v) ?? String(v)
    return line.length > 80 ? JSON.stringify(v, null, 2) : line
  }
  const input = t.input
  if (input == null) return ''
  if (typeof input !== 'object' || Array.isArray(input)) return text(input)
  return Object.entries(input)
    .filter(([, v]) => v != null && !(typeof v === 'string' && v !== '' && (title === v || title.endsWith(` ${v}`))))
    .map(([key, v]) => [key, text(v)])
    .map(([key, v]) => (v.includes('\n') ? `${key}:\n${v}` : `${key}: ${v}`))
    .join('\n')
}

export function fileOf(t: ToolPart): string | undefined {
  const i = inputOf(t)
  const fromInput =
    typeof i.path === 'string' && i.path.trim()
      ? i.path
      : typeof i.file_path === 'string' && i.file_path.trim()
        ? i.file_path
        : typeof i.Path === 'string' && i.Path.trim()
          ? i.Path
          : typeof i.filePath === 'string' && i.filePath.trim()
            ? i.filePath
            : typeof i.absolute_path === 'string' && i.absolute_path.trim()
              ? i.absolute_path
              : typeof i.AbsolutePath === 'string' && i.AbsolutePath.trim()
                ? i.AbsolutePath
                : typeof i.image_path === 'string' && i.image_path.trim()
                  ? i.image_path
                  : typeof i.local_image_path === 'string' && i.local_image_path.trim()
                    ? i.local_image_path
                    : typeof i.target_file === 'string' && i.target_file.trim()
                      ? i.target_file
                      : typeof i.TargetFile === 'string' && i.TargetFile.trim()
                        ? i.TargetFile
                        : undefined
  return t.diffs?.[0]?.path ?? t.locations?.[0]?.path ?? fromInput
}

/**
 * A read's text without the line numbers some agents print before each line (Claude Code: `12\tcode`; older versions
 * `    12→code`), and the number of its first line, so the excerpt's own line numbers are not shown twice. Only when every
 * line has one and they count up by one (a reminder the agent appended after a blank line is dropped); any other text
 * comes back as it is.
 */
export function stripReadLineNumbers(text: string): { text: string; startLine?: number } {
  const lines = text.replace(/\n$/, '').split('\n')
  const out: string[] = []
  let first: number | undefined
  for (const [i, line] of lines.entries()) {
    const m = /^ *(\d+)(?:\t|→)/.exec(line)
    if (!m) {
      const rest = lines.slice(i)
      const appended = first !== undefined && /^<system-reminder>/.test(rest.find((l) => l.trim()) ?? '') && !rest[0].trim()
      if (appended) break
      return { text }
    }
    const n = Number(m[1])
    if (first === undefined) {
      if (n <= 0) return { text }
      first = n
    } else if (n !== first + i) return { text }
    out.push(line.slice(m[0].length))
  }
  return first === undefined ? { text } : { text: out.join('\n'), startLine: first }
}

/** The first line a read covered, from its input or location. */
export function startLineOf(t: ToolPart): number | undefined {
  const i = inputOf(t)
  const n = typeof i.line === 'number' ? i.line : typeof i.offset === 'number' ? i.offset : t.locations?.find((l) => l.line)?.line
  return n && n > 0 ? n : undefined
}

/** "#L70-95" for a read. */
export function rangeOf(t: ToolPart): string {
  const i = inputOf(t)
  const from = startLineOf(t)
  if (!from) return ''
  return typeof i.limit === 'number' ? `#L${from}-${from + i.limit - 1}` : `#L${from}`
}

export function queryOf(t: ToolPart): string {
  const i = inputOf(t)
  if (typeof i.pattern === 'string') return i.pattern
  if (typeof i.query === 'string') return i.query
  if (typeof i.url === 'string') return i.url
  return commandOf(t) ?? t.title
}

// A command's output as a terminal would leave it on screen. Colour codes (SGR, `ESC[…m`) are kept for the highlighter;
// every other escape sequence (cursor moves, erase line, titles, OSC links, charset switches) and stray control
// characters are dropped, CRLF becomes LF, and a carriage return lets the text after it replace its line, so a progress
// bar that redraws itself shows only where it ended.
const TERMINAL_CONTROL = /\u001b\][\s\S]*?(?:\u0007|\u001b\\|$)|\u001b\[[0-?]*[ -/]*(?:[@-~]|$)|\u001b[()#][0-9A-Za-z]?|\u001b[^[\]]?|[\u0000-\u0008\u000b\u000c\u000e-\u001a\u001c-\u001f\u007f]/g
const SGR = /\u001b\[[0-9;:]*m/g
const IS_SGR = /^\u001b\[[0-9;:]*m$/
const NEEDS_CLEANING = /[\u0000-\u0008\u000b-\u001f\u007f]/

export function terminalText(raw: string): string {
  if (!NEEDS_CLEANING.test(raw)) return raw
  const s = raw.replace(TERMINAL_CONTROL, (seq) => (IS_SGR.test(seq) ? seq : '')).replace(/\r+\n/g, '\n')
  if (!s.includes('\r')) return s
  return s
    .split('\n')
    .map((line) => {
      const parts = line.split('\r')
      for (let i = parts.length - 1; i > 0; i--) if (parts[i].replace(SGR, '')) return parts[i]
      return parts[0]
    })
    .join('\n')
}

/** Whether `text` (already through `terminalText`) has colour codes worth highlighting. */
export const hasAnsiColor = (text: string) => /\u001b\[[0-9;:]*m/.test(text)

/** `text` without its colour codes: what is shown until the highlighter has loaded. */
export const stripAnsi = (text: string) => text.replace(SGR, '')
