// Structured inline `@` resource mentions for the conversation composer.
// Framework-free so editor serialization, draft storage, trigger detection, and prompt compilation
// can be tested and reused cleanly across Web, Desktop, and future clients.

export type MentionKind = "session" | "project" | "agent" | "device" | "file"

export interface MentionBase {
  kind: MentionKind
  /** Stable unique identifier used to deduplicate items in pickers and compiled prompt guidance. */
  key: string
  /** Concise label rendered inside the inline pill. */
  label: string
  deviceId: string
  deviceName: string
  /** Semantic palette id (`DEVICE_COLOR_PALETTE`) for matching the sidebar device color dot. */
  deviceColor?: string | null
  deviceEncrypted?: boolean
}

export interface SessionMention extends MentionBase {
  kind: "session"
  sessionId: string
  agent: string
  agentName: string
  cwd?: string
}

export interface ProjectMention extends MentionBase {
  kind: "project"
  cwd: string
}

export interface AgentMention extends MentionBase {
  kind: "agent"
  agentId: string
  agentName: string
}

export interface DeviceMention extends MentionBase {
  kind: "device"
  platform?: string
  presence?: "online" | "offline"
}

export interface FileMention extends MentionBase {
  kind: "file"
  path: string
  isDir?: boolean
}

export type ComposerMention =
  | SessionMention
  | ProjectMention
  | AgentMention
  | DeviceMention
  | FileMention

export type ComposerSegment =
  | { type: "text"; text: string }
  | { type: "mention"; mention: ComposerMention }

export interface AtTriggerMatch {
  /** Offset of `@` inside the current text run before the caret. */
  start: number
  /** End offset (caret offset) inside the current text run. */
  end: number
  /** Search query immediately after `@` (without `@`). */
  query: string
}

export interface CompilePromptContext {
  /** Device id of the current conversation (used to highlight direct local access vs cross-device `orches`). */
  currentDeviceId?: string | null
  /** True when compiling for the built-in Orches web assistant (uses direct MCP tools instead of `orches` CLI). */
  isOrchesAssistant?: boolean
  /** Preferred locale for the compiled prompt wording. */
  locale?: "zh-CN" | "en"
}

const DRAFT_ENVELOPE_PREFIX = '{"__aaComposerDraft":1,'

const VALID_KINDS = new Set<string>(["session", "project", "agent", "device", "file"])

/** Merge adjacent text segments and strip empty text nodes. */
export function normalizeSegments(segments: readonly ComposerSegment[]): ComposerSegment[] {
  const out: ComposerSegment[] = []
  for (const seg of segments) {
    if (seg.type === "text") {
      if (!seg.text) continue
      const prev = out[out.length - 1]
      if (prev && prev.type === "text") {
        prev.text += seg.text
      } else {
        out.push({ type: "text", text: seg.text })
      }
    } else {
      out.push(seg)
    }
  }
  return out
}

/** True when the segment list contains at least one inline mention pill. */
export function hasMentions(segments: readonly ComposerSegment[]): boolean {
  return segments.some((s) => s.type === "mention")
}

/** Join only the text segments (used for plain-text drafts and `/` command matching when there are no mentions). */
export function segmentsToPlainText(segments: readonly ComposerSegment[]): string {
  let out = ""
  for (const seg of segments) {
    if (seg.type === "text") out += seg.text
  }
  return out
}

/** True when there is either non-whitespace text or at least one mention pill. */
export function hasComposerContent(segments: readonly ComposerSegment[]): boolean {
  return segments.some((s) => s.type === "mention" || s.text.trim().length > 0)
}

/** Fast structural equality for avoiding unnecessary editor DOM re-syncs. */
export function segmentsEqual(a: readonly ComposerSegment[], b: readonly ComposerSegment[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const sa = a[i]!
    const sb = b[i]!
    if (sa.type !== sb.type) return false
    if (sa.type === "text" && sb.type === "text") {
      if (sa.text !== sb.text) return false
    } else if (sa.type === "mention" && sb.type === "mention") {
      if (sa.mention.key !== sb.mention.key || sa.mention.label !== sb.mention.label) return false
    }
  }
  return true
}

/** Append injected plain text on a new line if the draft already has content. */
export function appendTextToSegments(
  segments: readonly ComposerSegment[],
  text: string
): ComposerSegment[] {
  if (!text) return normalizeSegments(segments)
  const current = normalizeSegments(segments)
  if (!hasComposerContent(current)) {
    return [{ type: "text", text }]
  }
  return normalizeSegments([...current, { type: "text", text: `\n${text}` }])
}

/** Encode composer segments for `localStorage` persistence while keeping plain-text drafts byte-compatible. */
export function encodeComposerDraft(segments: readonly ComposerSegment[]): string {
  const normalized = normalizeSegments(segments)
  if (normalized.length === 0) return ""
  if (!hasMentions(normalized)) {
    return segmentsToPlainText(normalized)
  }
  return JSON.stringify({ __aaComposerDraft: 1, segments: normalized })
}

function isValidMention(value: unknown): value is ComposerMention {
  if (!value || typeof value !== "object") return false
  const m = value as Record<string, unknown>
  if (
    typeof m.kind !== "string" ||
    !VALID_KINDS.has(m.kind) ||
    typeof m.key !== "string" ||
    typeof m.label !== "string" ||
    typeof m.deviceId !== "string" ||
    typeof m.deviceName !== "string"
  ) {
    return false
  }
  switch (m.kind) {
    case "session":
      return typeof m.sessionId === "string" && typeof m.agent === "string" && typeof m.agentName === "string"
    case "project":
      return typeof m.cwd === "string"
    case "agent":
      return typeof m.agentId === "string" && typeof m.agentName === "string"
    case "device":
      return true
    case "file":
      return typeof m.path === "string"
    default:
      return false
  }
}

/** Decode either a structured v1 composer draft or a legacy plain-string draft. */
export function decodeComposerDraft(raw: string): ComposerSegment[] {
  if (!raw) return []
  if (raw.startsWith(DRAFT_ENVELOPE_PREFIX)) {
    try {
      const parsed = JSON.parse(raw) as { __aaComposerDraft?: unknown; segments?: unknown }
      if (parsed && parsed.__aaComposerDraft === 1 && Array.isArray(parsed.segments)) {
        const out: ComposerSegment[] = []
        for (const item of parsed.segments) {
          if (!item || typeof item !== "object") continue
          const rec = item as Record<string, unknown>
          if (rec.type === "text" && typeof rec.text === "string") {
            out.push({ type: "text", text: rec.text })
          } else if (rec.type === "mention" && isValidMention(rec.mention)) {
            out.push({ type: "mention", mention: rec.mention })
          }
        }
        return normalizeSegments(out)
      }
    } catch {
      // Fall through to plain text if corrupted.
    }
  }
  return [{ type: "text", text: raw }]
}

const ASCII_EMAIL_LOCAL_CHAR = /[A-Za-z0-9._%+-]/

/**
 * Detect an active `@query` mention trigger immediately before the caret within a single text run.
 * - Allows CJK / punctuation immediately before `@` (e.g. `请参考@会话`, `(@file)`).
 * - Ignores email addresses (e.g. `user@example.com`, `a.b@c.io`).
 * - Stops when whitespace is typed after `@` so regular prose never traps the picker open.
 */
export function detectAtTrigger(textBeforeCaret: string): AtTriggerMatch | null {
  if (!textBeforeCaret) return null
  for (let i = textBeforeCaret.length - 1; i >= 0; i--) {
    const ch = textBeforeCaret[i]!
    if (ch === "@") {
      const query = textBeforeCaret.slice(i + 1)
      if (query.length > 80) return null
      if (i > 0 && ASCII_EMAIL_LOCAL_CHAR.test(textBeforeCaret[i - 1]!)) {
        return null
      }
      return { start: i, end: textBeforeCaret.length, query }
    }
    if (/\s/.test(ch)) {
      return null
    }
  }
  return null
}

/** Quote a path or identifier for double-quoted shell arguments inside generated `orches` commands. */
function shellArg(value: string): string {
  if (/^[A-Za-z0-9._:/@-]+$/.test(value)) return value
  const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\$/g, "\\$").replace(/`/g, "\\`")
  return `"${escaped}"`
}

/** Always double-quote filesystem paths so spaces / shell metacharacters are unambiguous. */
function shellPath(value: string): string {
  const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\$/g, "\\$").replace(/`/g, "\\`")
  return `"${escaped}"`
}

function pathBasename(p: string): string {
  const trimmed = p.trim().replace(/[\\/]+$/, "")
  if (!trimmed) return p
  const parts = trimmed.split(/[\\/]/)
  return parts[parts.length - 1] || trimmed
}

function formatMentionInline(mention: ComposerMention, context: CompilePromptContext): string {
  const sameDevice = Boolean(context.currentDeviceId && mention.deviceId === context.currentDeviceId)
  const zh = context.locale !== "en"

  switch (mention.kind) {
    case "file":
      return sameDevice ? `\`${mention.path}\`` : `\`${mention.path}\` (${mention.deviceName})`
    case "project": {
      const base = pathBasename(mention.cwd)
      const hasDistinctLabel = Boolean(mention.label && mention.label !== base && mention.label !== mention.cwd)
      if (sameDevice) {
        return hasDistinctLabel ? `${mention.label} (\`${mention.cwd}\`)` : `\`${mention.cwd}\``
      }
      return `${mention.label} (\`${mention.cwd}\`, ${mention.deviceName})`
    }
    case "session":
      return zh
        ? `「${mention.label}」(\`session:${mention.sessionId}\`, ${mention.agentName} @ ${mention.deviceName})`
        : `"${mention.label}" (\`session:${mention.sessionId}\`, ${mention.agentName} on ${mention.deviceName})`
    case "agent":
      return `${mention.agentName} (\`${mention.agentId}\` @ ${mention.deviceName})`
    case "device":
      return `${mention.deviceName} (\`device:${mention.deviceId}\`)`
  }
}

const NO_SPACE_BEFORE = /^[\s,.;:!?)\]}>，。、；：！？）》】」』”’]/
const NO_SPACE_AFTER = /[\s([<{，。、；：！？（《【「『“‘]$/
const ASCII_ALNUM_END = /[A-Za-z0-9`]$/
const ASCII_ALNUM_START = /^[A-Za-z0-9`]/

function joinInlineSegments(segments: readonly ComposerSegment[], context: CompilePromptContext): string {
  let out = ""
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!
    if (seg.type === "text") {
      if (out && seg.text && ASCII_ALNUM_END.test(out) && ASCII_ALNUM_START.test(seg.text)) {
        out += " "
      }
      out += seg.text
    } else {
      const expanded = formatMentionInline(seg.mention, context)
      if (out && !NO_SPACE_AFTER.test(out) && ASCII_ALNUM_END.test(out) && !NO_SPACE_BEFORE.test(expanded)) {
        out += " "
      }
      out += expanded
      const next = segments[i + 1]
      if (
        next &&
        next.type === "text" &&
        next.text &&
        !NO_SPACE_BEFORE.test(next.text) &&
        ASCII_ALNUM_END.test(expanded) &&
        ASCII_ALNUM_START.test(next.text)
      ) {
        out += " "
      }
    }
  }
  return out.trim()
}

function formatMentionGuidanceLine(mention: ComposerMention, context: CompilePromptContext): string {
  const zh = context.locale !== "en"
  const sameDevice = Boolean(context.currentDeviceId && mention.deviceId === context.currentDeviceId)
  const devArg = shellArg(mention.deviceId)
  const encryptedNote = zh
    ? "该设备已开启端到端加密，云端 `orches` MCP 无法访问；仅在同设备本机（直接访问本地路径，或已开启本机回环 MCP 时）可操作。"
    : "End-to-end encrypted device (excluded from cloud `orches` MCP); only accessible locally on that device."

  if (context.isOrchesAssistant) {
    switch (mention.kind) {
      case "session": {
        const head = zh
          ? `- 会话「${mention.label}」：device_id=\`${mention.deviceId}\`，session_id=\`${mention.sessionId}\`，agent=\`${mention.agent}\`${mention.cwd ? `，cwd=\`${mention.cwd}\`` : ""}`
          : `- Session "${mention.label}": device_id=\`${mention.deviceId}\`, session_id=\`${mention.sessionId}\`, agent=\`${mention.agent}\`${mention.cwd ? `, cwd=\`${mention.cwd}\`` : ""}`
        if (mention.deviceEncrypted) return `${head}\n  - ${encryptedNote}`
        return `${head}\n  - ${zh ? "查看或发送" : "Inspect / send"}: \`get_session\` / \`send_message\` (device_id=\`${mention.deviceId}\`, session_id=\`${mention.sessionId}\`)`
      }
      case "project": {
        const head = zh
          ? `- 项目 \`${mention.label}\`：device_id=\`${mention.deviceId}\`，cwd=\`${mention.cwd}\``
          : `- Project \`${mention.label}\`: device_id=\`${mention.deviceId}\`, cwd=\`${mention.cwd}\``
        if (mention.deviceEncrypted) return `${head}\n  - ${encryptedNote}`
        return `${head}\n  - ${zh ? "浏览或执行" : "Inspect / run"}: \`list_files\` / \`search_files\` / \`run_shell\` (device_id=\`${mention.deviceId}\`, cwd=\`${mention.cwd}\`)`
      }
      case "agent": {
        const head = zh
          ? `- Agent \`${mention.agentName}\`：device_id=\`${mention.deviceId}\`，agent_id=\`${mention.agentId}\``
          : `- Agent \`${mention.agentName}\`: device_id=\`${mention.deviceId}\`, agent_id=\`${mention.agentId}\``
        if (mention.deviceEncrypted) return `${head}\n  - ${encryptedNote}`
        return `${head}\n  - ${zh ? "发起会话" : "Start session"}: \`create_session\` (device_id=\`${mention.deviceId}\`, agent=\`${mention.agentId}\`)`
      }
      case "device": {
        const head = zh
          ? `- 设备 \`${mention.deviceName}\`：device_id=\`${mention.deviceId}\``
          : `- Device \`${mention.deviceName}\`: device_id=\`${mention.deviceId}\``
        if (mention.deviceEncrypted) return `${head}\n  - ${encryptedNote}`
        return `${head}\n  - ${zh ? "查看资源" : "Inspect"}: \`list_projects\` / \`list_agents\` / \`list_sessions\` / \`run_shell\` (device_id=\`${mention.deviceId}\`)`
      }
      case "file": {
        const kindLabel = mention.isDir ? (zh ? "目录" : "Directory") : zh ? "文件" : "File"
        const head = zh
          ? `- ${kindLabel} \`${mention.label}\`：device_id=\`${mention.deviceId}\`，path=\`${mention.path}\``
          : `- ${kindLabel} \`${mention.label}\`: device_id=\`${mention.deviceId}\`, path=\`${mention.path}\``
        if (mention.deviceEncrypted) return `${head}\n  - ${encryptedNote}`
        return `${head}\n  - ${zh ? "访问方式" : "Access"}: \`${mention.isDir ? "list_files" : "read_file"}\` (device_id=\`${mention.deviceId}\`, path=\`${mention.path}\`)`
      }
    }
  }

  // Standard coding agent (`orches` CLI guidance)
  switch (mention.kind) {
    case "session": {
      const sidArg = shellArg(mention.sessionId)
      const head = zh
        ? `- 会话「${mention.label}」：device_id=\`${mention.deviceId}\`，session_id=\`${mention.sessionId}\`，agent=\`${mention.agent}\`${mention.cwd ? `，cwd=\`${mention.cwd}\`` : ""}`
        : `- Session "${mention.label}": device_id=\`${mention.deviceId}\`, session_id=\`${mention.sessionId}\`, agent=\`${mention.agent}\`${mention.cwd ? `, cwd=\`${mention.cwd}\`` : ""}`
      if (mention.deviceEncrypted) return `${head}\n  - ${encryptedNote}`
      return zh
        ? `${head}\n  - 查看上下文：\`orches sessions read ${devArg} ${sidArg} --max-turns 6\`；发送消息：\`orches sessions send ${devArg} ${sidArg} "<message>" --delivery auto --wait\``
        : `${head}\n  - Read context: \`orches sessions read ${devArg} ${sidArg} --max-turns 6\`; follow up: \`orches sessions send ${devArg} ${sidArg} "<message>" --delivery auto --wait\``
    }
    case "project": {
      const cwdArg = shellPath(mention.cwd)
      const sameTag = sameDevice ? (zh ? "（当前设备）" : " (this device)") : ""
      const head = zh
        ? `- 项目 \`${mention.label}\`${sameTag}：device_id=\`${mention.deviceId}\`，cwd=\`${mention.cwd}\``
        : `- Project \`${mention.label}\`${sameTag}: device_id=\`${mention.deviceId}\`, cwd=\`${mention.cwd}\``
      if (mention.deviceEncrypted && !sameDevice) return `${head}\n  - ${encryptedNote}`
      if (sameDevice) {
        return zh
          ? `${head}\n  - 当前设备可直接访问该目录，或用 \`orches files ls ${devArg} ${cwdArg}\` / \`orches exec ${devArg} -C ${cwdArg} -- <cmd>\``
          : `${head}\n  - Accessible directly on this device, or via \`orches files ls ${devArg} ${cwdArg}\` / \`orches exec ${devArg} -C ${cwdArg} -- <cmd>\``
      }
      return zh
        ? `${head}\n  - 浏览与执行：\`orches files ls ${devArg} ${cwdArg}\` / \`orches files search ${devArg} ${cwdArg} "<query>"\` / \`orches exec ${devArg} -C ${cwdArg} -- <cmd>\``
        : `${head}\n  - Browse / run: \`orches files ls ${devArg} ${cwdArg}\` / \`orches files search ${devArg} ${cwdArg} "<query>"\` / \`orches exec ${devArg} -C ${cwdArg} -- <cmd>\``
    }
    case "agent": {
      const agentArg = shellArg(mention.agentId)
      const head = zh
        ? `- Agent \`${mention.agentName}\`：device_id=\`${mention.deviceId}\`，agent=\`${mention.agentId}\``
        : `- Agent \`${mention.agentName}\`: device_id=\`${mention.deviceId}\`, agent=\`${mention.agentId}\``
      if (mention.deviceEncrypted) return `${head}\n  - ${encryptedNote}`
      return zh
        ? `${head}\n  - 委派新会话：\`orches sessions create ${devArg} ${agentArg} -C "<cwd>" -p "<prompt>" --wait\``
        : `${head}\n  - Delegate a new session: \`orches sessions create ${devArg} ${agentArg} -C "<cwd>" -p "<prompt>" --wait\``
    }
    case "device": {
      const head = zh
        ? `- 设备 \`${mention.deviceName}\`：device_id=\`${mention.deviceId}\``
        : `- Device \`${mention.deviceName}\`: device_id=\`${mention.deviceId}\``
      if (mention.deviceEncrypted && !sameDevice) return `${head}\n  - ${encryptedNote}`
      return zh
        ? `${head}\n  - 探索与执行：\`orches projects ${devArg}\` / \`orches agents ${devArg}\` / \`orches sessions --device ${devArg}\` / \`orches exec ${devArg} -- <cmd>\``
        : `${head}\n  - Explore / run: \`orches projects ${devArg}\` / \`orches agents ${devArg}\` / \`orches sessions --device ${devArg}\` / \`orches exec ${devArg} -- <cmd>\``
    }
    case "file": {
      const fileArg = shellPath(mention.path)
      const sameTag = sameDevice ? (zh ? "（当前设备）" : " (this device)") : ""
      const kindLabel = mention.isDir ? (zh ? "目录" : "Directory") : zh ? "文件" : "File"
      const head = zh
        ? `- ${kindLabel} \`${mention.label}\`${sameTag}：device_id=\`${mention.deviceId}\`，path=\`${mention.path}\``
        : `- ${kindLabel} \`${mention.label}\`${sameTag}: device_id=\`${mention.deviceId}\`, path=\`${mention.path}\``
      if (mention.deviceEncrypted && !sameDevice) return `${head}\n  - ${encryptedNote}`
      const cmd = mention.isDir
        ? `orches files ls ${devArg} ${fileArg}`
        : `orches files read ${devArg} ${fileArg}`
      if (sameDevice) {
        return zh
          ? `${head}\n  - 当前设备可直接读取本地路径，或使用 \`${cmd}\``
          : `${head}\n  - Accessible directly on this device, or via \`${cmd}\``
      }
      return zh ? `${head}\n  - 访问命令：\`${cmd}\`` : `${head}\n  - Access command: \`${cmd}\``
    }
  }
}

/**
 * Compile structured composer segments into the final prompt string sent to the agent.
 * - Zero mentions: returns plain trimmed text byte-for-byte unchanged.
 * - With mentions: expands each pill inline to its exact path/ID and appends a concise,
 *   deduplicated `orches` CLI (or built-in Orches MCP tool) guidance block.
 */
export function compileComposerPrompt(
  segments: readonly ComposerSegment[],
  context: CompilePromptContext = {}
): string {
  const normalized = normalizeSegments(segments)
  if (!hasMentions(normalized)) {
    return segmentsToPlainText(normalized).trim()
  }

  const body = joinInlineSegments(normalized, context)

  const uniqueMentions: ComposerMention[] = []
  const seen = new Set<string>()
  for (const seg of normalized) {
    if (seg.type !== "mention") continue
    if (seen.has(seg.mention.key)) continue
    seen.add(seg.mention.key)
    uniqueMentions.push(seg.mention)
  }

  const zh = context.locale !== "en"
  const header = context.isOrchesAssistant
    ? zh
      ? "引用资源（请使用已挂载的 Agents Anywhere 工具按以下精确标识访问）："
      : "Referenced resources (use your Agents Anywhere tools with these exact identifiers):"
    : zh
      ? "引用资源（可通过 `orches` CLI 读取或协同，不确定环境时先运行 `orches status`）："
      : "Referenced resources (use the `orches` CLI to inspect or coordinate; run `orches status` first if needed):"

  const lines = uniqueMentions.map((m) => formatMentionGuidanceLine(m, context))
  return `${body}\n\n---\n${header}\n${lines.join("\n")}`
}
