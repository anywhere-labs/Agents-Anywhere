// Structured inline `@` resource mentions for the conversation composer.
// Framework-free so editor serialization, draft storage, trigger detection, and prompt compilation
// can be tested and reused cleanly across Web, Desktop, and future clients.

export type MentionKind = "group_member" | "session" | "project" | "agent" | "device" | "file"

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

export interface GroupMemberMention extends MentionBase {
  kind: "group_member"
  roomId: string
  roomTitle: string
  participantId: string
  handle: string
  memberKind: "human" | "agent" | "system"
  sessionId?: string
  agent?: string
  agentName?: string
  cwd?: string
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
  | GroupMemberMention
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

export interface ComposerGroupMemberInfo {
  participantId: string
  handle: string
  displayName: string
  kind: "human" | "agent" | "system"
  isLeader?: boolean
  deviceId: string
  deviceName: string
  deviceColor?: string | null
  sessionId?: string
  agent?: string
  agentName?: string
  cwd?: string
}

export interface ComposerGroupContext {
  roomId: string
  roomTitle: string
  selfParticipantId: string
  selfHandle: string
  members: ComposerGroupMemberInfo[]
}

export interface CompilePromptContext {
  /** Device id of the current conversation (used to highlight direct local access vs cross-device `orches`). */
  currentDeviceId?: string | null
  /** True when compiling for the built-in Orches web assistant (uses direct MCP tools instead of `orches` CLI). */
  isOrchesAssistant?: boolean
  /** Active group room membership for the current 1v1 session (switches peer mentions to `orches group post`). */
  groupContext?: ComposerGroupContext | null
  /** Preferred locale for the compiled prompt wording. */
  locale?: "zh-CN" | "en"
}

export interface ParsedCompiledPrompt {
  /** Lossless inline text & mention segments ready to render as composer-matched pills. */
  segments: ComposerSegment[]
  /** Deduplicated referenced mentions in order of declaration inside `<aa-refs>`. */
  mentions: ComposerMention[]
  /** Clean human-readable text (`@label` inline, `<aa-refs>` stripped) for copy, previews, and fold heuristics. */
  displayText: string
}

/** Human-readable tooltip shared by both the live composer editor and sent message pills. */
export function mentionTooltip(mention: ComposerMention): string {
  switch (mention.kind) {
    case "group_member":
      return `@${mention.handle} · ${mention.roomTitle}${mention.agentName ? ` · ${mention.agentName}` : ""}`
    case "session":
      return `${mention.label} · ${mention.agentName} · ${mention.deviceName}`
    case "project":
      return `${mention.cwd} · ${mention.deviceName}`
    case "agent":
      return `${mention.agentName} (${mention.agentId}) · ${mention.deviceName}`
    case "device":
      return `${mention.deviceName} (${mention.deviceId})`
    case "file":
      return `${mention.path} · ${mention.deviceName}`
  }
}

const DRAFT_ENVELOPE_PREFIX = '{"__aaComposerDraft":1,'

const VALID_KINDS = new Set<string>(["group_member", "session", "project", "agent", "device", "file"])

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

/** Join segments into clean readable text (`@label` for each mention pill, no `<aa-refs>` metadata). */
export function segmentsToDisplayText(segments: readonly ComposerSegment[]): string {
  let out = ""
  for (const seg of segments) {
    out += seg.type === "text" ? seg.text : `@${seg.mention.label}`
  }
  return out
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

/**
 * Append a previously sent or queued prompt back into the composer (used on rewind & queue edit).
 * If `rawPrompt` uses the self-contained `<aa-refs>` format, its exact inline mention pills are restored;
 * otherwise falls back to `appendTextToSegments`.
 */
export function appendPromptToSegments(
  segments: readonly ComposerSegment[],
  rawPrompt: string
): ComposerSegment[] {
  if (!rawPrompt) return normalizeSegments(segments)
  const parsed = parseCompiledComposerPrompt(rawPrompt)
  if (!parsed) return appendTextToSegments(segments, rawPrompt)
  const current = normalizeSegments(segments)
  if (!hasComposerContent(current)) {
    return normalizeSegments(parsed.segments)
  }
  return normalizeSegments([...current, { type: "text", text: "\n" }, ...parsed.segments])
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
    case "group_member":
      return (
        typeof m.roomId === "string" &&
        typeof m.roomTitle === "string" &&
        typeof m.participantId === "string" &&
        typeof m.handle === "string" &&
        (m.memberKind === "human" || m.memberKind === "agent" || m.memberKind === "system")
      )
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
  const compiled = parseCompiledComposerPrompt(raw)
  if (compiled) return compiled.segments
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

function escapeInlineLabel(label: string): string {
  return label.replace(/\r\n|\r|\n/g, " ").replace(/\\/g, "\\\\").replace(/\]/g, "\\]")
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\r/g, "&#13;")
    .replace(/\n/g, "&#10;")
}

function escapeXmlText(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
}

function unescapeXml(value: string): string {
  return value.replace(/&(?:quot|apos|lt|gt|amp|#10|#13);/g, (entity) => {
    switch (entity) {
      case "&quot;":
        return '"'
      case "&apos;":
        return "'"
      case "&lt;":
        return "<"
      case "&gt;":
        return ">"
      case "&#10;":
        return "\n"
      case "&#13;":
        return "\r"
      case "&amp;":
        return "&"
      default:
        return entity
    }
  })
}

function canonicalMentionKey(mention: ComposerMention): string {
  switch (mention.kind) {
    case "group_member":
      return `group_member:${mention.roomId}:${mention.participantId}`
    case "session":
      return `session:${mention.deviceId}:${mention.sessionId}`
    case "project":
      return `project:${mention.deviceId}:${mention.cwd}`
    case "agent":
      return `agent:${mention.deviceId}:${mention.agentId}`
    case "device":
      return `device:${mention.deviceId}`
    case "file":
      return `file:${mention.deviceId}:${mention.path}`
  }
}

function resolveSameGroupPeer(
  mention: ComposerMention,
  groupContext: ComposerGroupContext | null | undefined
): { roomId: string; roomTitle: string; selfHandle: string; targetHandle: string; participantId?: string; memberKind?: "human" | "agent" | "system" } | null {
  if (mention.kind === "group_member") {
    return {
      roomId: mention.roomId,
      roomTitle: mention.roomTitle,
      selfHandle: groupContext && groupContext.roomId === mention.roomId ? groupContext.selfHandle : "",
      targetHandle: mention.handle,
      participantId: mention.participantId,
      memberKind: mention.memberKind,
    }
  }
  if (mention.kind === "session" && groupContext) {
    const peer = groupContext.members.find(
      (m) => m.deviceId === mention.deviceId && m.sessionId === mention.sessionId
    )
    if (peer) {
      return {
        roomId: groupContext.roomId,
        roomTitle: groupContext.roomTitle,
        selfHandle: groupContext.selfHandle,
        targetHandle: peer.handle,
        participantId: peer.participantId,
        memberKind: peer.kind,
      }
    }
  }
  return null
}

function formatRefGuidance(mention: ComposerMention, context: CompilePromptContext): string {
  const zh = context.locale !== "en"
  const sameDevice = Boolean(context.currentDeviceId && mention.deviceId === context.currentDeviceId)
  const devArg = shellArg(mention.deviceId)
  const encryptedNote = zh
    ? "端到端加密设备（云端 orches MCP 不可访问；仅在本机同设备或本机显式开启回环 MCP 时可用）"
    : "End-to-end encrypted device (excluded from cloud orches MCP; only accessible locally on that device)"

  const sameGroup = resolveSameGroupPeer(mention, context.groupContext)
  if (sameGroup) {
    const roomArg = shellArg(sameGroup.roomId)
    const asPart = sameGroup.selfHandle ? ` --as ${shellArg(sameGroup.selfHandle)}` : ""
    return `orches group post ${roomArg}${asPart} - <<'EOF' @${sameGroup.targetHandle} ... EOF`
  }

  if (context.isOrchesAssistant) {
    if (mention.deviceEncrypted) return encryptedNote
    switch (mention.kind) {
      case "group_member":
        return `post_group_message (room_id=${mention.roomId}, content="@${mention.handle} ...")`
      case "session":
        return `read_session / send_message (device_id=${mention.deviceId}, session_id=${mention.sessionId})`
      case "project":
        return `list_files / search_files / run_shell (device_id=${mention.deviceId}, cwd=${mention.cwd})`
      case "agent":
        return `create_session (device_id=${mention.deviceId}, agent=${mention.agentId})`
      case "device":
        return `list_projects / list_agents / list_sessions / run_shell (device_id=${mention.deviceId})`
      case "file":
        return `${mention.isDir ? "list_files" : "read_file"} (device_id=${mention.deviceId}, path=${mention.path})`
    }
  }

  switch (mention.kind) {
    case "group_member": {
      const roomArg = shellArg(mention.roomId)
      return `orches group post ${roomArg} - <<'EOF' @${mention.handle} ... EOF`
    }
    case "session": {
      if (mention.deviceEncrypted && !sameDevice) return encryptedNote
      const sidArg = shellArg(mention.sessionId)
      return `orches sessions read ${devArg} ${sidArg} --max-turns 6 | orches sessions send ${devArg} ${sidArg} - --delivery auto --wait`
    }
    case "project": {
      if (mention.deviceEncrypted && !sameDevice) return encryptedNote
      const cwdArg = shellPath(mention.cwd)
      if (sameDevice) {
        return zh
          ? `当前设备可直接访问本地目录，或 orches files ls ${devArg} ${cwdArg} | orches exec ${devArg} -C ${cwdArg} -- <cmd>`
          : `Local on this device, or orches files ls ${devArg} ${cwdArg} | orches exec ${devArg} -C ${cwdArg} -- <cmd>`
      }
      return `orches files ls ${devArg} ${cwdArg} | orches files search ${devArg} ${cwdArg} "<query>" | orches exec ${devArg} -C ${cwdArg} -- <cmd>`
    }
    case "agent": {
      if (mention.deviceEncrypted && !sameDevice) return encryptedNote
      const agentArg = shellArg(mention.agentId)
      return `orches sessions create ${devArg} ${agentArg} -C "<cwd>" -p "<prompt>" --wait (or --prompt-file <file>)`
    }
    case "device": {
      if (mention.deviceEncrypted && !sameDevice) return encryptedNote
      return `orches projects ${devArg} | orches agents ${devArg} | orches sessions --device ${devArg} | orches exec ${devArg} -- <cmd>`
    }
    case "file": {
      if (mention.deviceEncrypted && !sameDevice) return encryptedNote
      const fileArg = shellPath(mention.path)
      const cmd = mention.isDir
        ? `orches files ls ${devArg} ${fileArg}`
        : `orches files read ${devArg} ${fileArg}`
      if (sameDevice) {
        return zh ? `当前设备可直接读取本地路径，或 ${cmd}` : `Local on this device, or ${cmd}`
      }
      return cmd
    }
  }
}

function serializeRefElement(refId: string, mention: ComposerMention, context: CompilePromptContext): string {
  const sameGroup = resolveSameGroupPeer(mention, context.groupContext)
  const effectiveKind: MentionKind = sameGroup ? "group_member" : mention.kind
  const attrs: Array<[string, string]> = [
    ["id", refId],
    ["kind", effectiveKind],
    ["label", mention.label],
    ["device", mention.deviceId],
    ["device_name", mention.deviceName],
  ]
  if (mention.deviceColor) attrs.push(["color", mention.deviceColor])
  if (mention.deviceEncrypted) attrs.push(["encrypted", "true"])

  if (sameGroup) {
    attrs.push(
      ["group_id", sameGroup.roomId],
      ["group_title", sameGroup.roomTitle],
      ["member_handle", sameGroup.targetHandle]
    )
    if (sameGroup.participantId) attrs.push(["participant", sameGroup.participantId])
    if (sameGroup.memberKind) attrs.push(["member_kind", sameGroup.memberKind])
    if (mention.kind === "group_member") {
      if (mention.sessionId) attrs.push(["session", mention.sessionId])
      if (mention.agent) attrs.push(["agent", mention.agent])
      if (mention.agentName) attrs.push(["agent_name", mention.agentName])
      if (mention.cwd) attrs.push(["cwd", mention.cwd])
    } else if (mention.kind === "session") {
      attrs.push(["session", mention.sessionId], ["agent", mention.agent], ["agent_name", mention.agentName])
      if (mention.cwd) attrs.push(["cwd", mention.cwd])
    }
  } else {
    switch (mention.kind) {
      case "group_member":
        break
      case "session":
        attrs.push(["session", mention.sessionId], ["agent", mention.agent], ["agent_name", mention.agentName])
        if (mention.cwd) attrs.push(["cwd", mention.cwd])
        break
      case "project":
        attrs.push(["cwd", mention.cwd])
        break
      case "agent":
        attrs.push(["agent", mention.agentId], ["agent_name", mention.agentName])
        break
      case "device":
        if (mention.platform) attrs.push(["platform", mention.platform])
        if (mention.presence) attrs.push(["presence", mention.presence])
        break
      case "file":
        attrs.push(["path", mention.path])
        if (mention.isDir) attrs.push(["is_dir", "true"])
        break
    }
  }

  const attrStr = attrs.map(([k, v]) => `${k}="${escapeXmlAttr(v)}"`).join(" ")
  const guidance = escapeXmlText(formatRefGuidance(mention, context))
  return `<ref ${attrStr}>${guidance}</ref>`
}

/**
 * Compile structured composer segments into the self-contained prompt string sent to the agent.
 * - Zero mentions: returns plain trimmed text byte-for-byte unchanged.
 * - With mentions: writes compact inline `@[label](#rN)` anchors and appends a structured,
 *   deduplicated `<aa-refs>...</aa-refs>` block that is both LLM-readable and deterministically
 *   parsed back into composer-matched mention pills across Web, Desktop, iOS, and Android.
 */
export function compileComposerPrompt(
  segments: readonly ComposerSegment[],
  context: CompilePromptContext = {}
): string {
  const normalized = normalizeSegments(segments)
  if (!hasMentions(normalized)) {
    return segmentsToPlainText(normalized).trim()
  }

  const refIdByKey = new Map<string, string>()
  const uniqueEntries: Array<{ id: string; mention: ComposerMention }> = []
  let body = ""

  for (const seg of normalized) {
    if (seg.type === "text") {
      body += seg.text
    } else {
      let refId = refIdByKey.get(seg.mention.key)
      if (!refId) {
        refId = `r${uniqueEntries.length + 1}`
        refIdByKey.set(seg.mention.key, refId)
        uniqueEntries.push({ id: refId, mention: seg.mention })
      }
      body += `@[${escapeInlineLabel(seg.mention.label)}](#${refId})`
    }
  }

  const trimmedBody = body.trim()
  const zh = context.locale !== "en"
  const hasGroupPeerRef = uniqueEntries.some(({ mention }) =>
    Boolean(resolveSameGroupPeer(mention, context.groupContext))
  )
  const comment = context.isOrchesAssistant
    ? zh
      ? "<!-- 引用资源：请使用已挂载的 Agents Anywhere 工具按以下精确标识访问 -->"
      : "<!-- Referenced resources: use your Agents Anywhere tools with these exact identifiers -->"
    : hasGroupPeerRef
      ? zh
        ? "<!-- 同群协作成员：优先通过群组沟通，让群内其他成员同步进展 -->"
        : "<!-- Same-group teammates: prefer posting to the group room so all members stay in sync -->"
      : zh
        ? "<!-- 引用资源：通过 orches CLI 访问或协同（先运行 orches status 检查环境；多行发送请用管道/heredoc 传入 -，重试时复用输出的 client_msg_id 防重） -->"
        : "<!-- Referenced resources: use orches CLI to inspect or coordinate (run orches status first; pipe multi-line text via stdin '-', and reuse the printed client_msg_id on retries) -->"

  const refLines = uniqueEntries.map(({ id, mention }) => serializeRefElement(id, mention, context))
  return `${trimmedBody}\n\n<aa-refs>\n${comment}\n${refLines.join("\n")}\n</aa-refs>`
}

const AA_REFS_CLOSE = "</aa-refs>"
const REF_ID_RE = /^r[1-9][0-9]*$/
const REF_LINE_RE = /^<ref\s+([^>]+?)(?:\s*\/>|>([\s\S]*?)<\/ref>)$/
const XML_ATTR_RE = /([a-zA-Z_][a-zA-Z0-9_-]*)="([^"]*)"/g

function parseXmlAttributes(rawAttrs: string): Record<string, string> | null {
  const attrs: Record<string, string> = {}
  let cursor = 0
  XML_ATTR_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = XML_ATTR_RE.exec(rawAttrs)) !== null) {
    if (rawAttrs.slice(cursor, match.index).trim() !== "") return null
    attrs[match[1]!] = unescapeXml(match[2]!)
    cursor = match.index + match[0].length
  }
  if (rawAttrs.slice(cursor).trim() !== "") return null
  return attrs
}

function buildMentionFromAttrs(attrs: Record<string, string>): { id: string; mention: ComposerMention } | null {
  const id = attrs.id
  const kind = attrs.kind
  const label = attrs.label
  const deviceId = attrs.device
  const deviceName = attrs.device_name
  if (!id || !REF_ID_RE.test(id) || !kind || !VALID_KINDS.has(kind) || !label || !deviceId || !deviceName) {
    return null
  }
  const base: Omit<MentionBase, "kind" | "key"> = {
    label,
    deviceId,
    deviceName,
    ...(attrs.color ? { deviceColor: attrs.color } : {}),
    ...(attrs.encrypted === "true" ? { deviceEncrypted: true } : {}),
  }

  let mention: ComposerMention
  switch (kind as MentionKind) {
    case "group_member": {
      if (!attrs.group_id || !attrs.member_handle) return null
      const memberKind =
        attrs.member_kind === "human" || attrs.member_kind === "agent" || attrs.member_kind === "system"
          ? attrs.member_kind
          : attrs.session
            ? "agent"
            : "human"
      mention = {
        ...base,
        kind: "group_member",
        key: "",
        roomId: attrs.group_id,
        roomTitle: attrs.group_title ?? attrs.group_id,
        participantId: attrs.participant ?? attrs.member_handle,
        handle: attrs.member_handle,
        memberKind,
        ...(attrs.session ? { sessionId: attrs.session } : {}),
        ...(attrs.agent ? { agent: attrs.agent } : {}),
        ...(attrs.agent_name ? { agentName: attrs.agent_name } : {}),
        ...(attrs.cwd ? { cwd: attrs.cwd } : {}),
      }
      break
    }
    case "session": {
      if (!attrs.session || !attrs.agent || !attrs.agent_name) return null
      mention = {
        ...base,
        kind: "session",
        key: "",
        sessionId: attrs.session,
        agent: attrs.agent,
        agentName: attrs.agent_name,
        ...(attrs.cwd ? { cwd: attrs.cwd } : {}),
      }
      break
    }
    case "project": {
      if (!attrs.cwd) return null
      mention = { ...base, kind: "project", key: "", cwd: attrs.cwd }
      break
    }
    case "agent": {
      if (!attrs.agent || !attrs.agent_name) return null
      mention = { ...base, kind: "agent", key: "", agentId: attrs.agent, agentName: attrs.agent_name }
      break
    }
    case "device": {
      const presence = attrs.presence === "online" || attrs.presence === "offline" ? attrs.presence : undefined
      mention = {
        ...base,
        kind: "device",
        key: "",
        ...(attrs.platform ? { platform: attrs.platform } : {}),
        ...(presence ? { presence } : {}),
      }
      break
    }
    case "file": {
      if (!attrs.path) return null
      mention = {
        ...base,
        kind: "file",
        key: "",
        path: attrs.path,
        ...(attrs.is_dir === "true" ? { isDir: true } : {}),
      }
      break
    }
  }
  mention.key = canonicalMentionKey(mention)
  return { id, mention }
}

/**
 * Scan inline `@[escapedLabel](#rN)` anchors in the message body, skipping fenced code blocks
 * (` ``` ` or `~~~`) so literal code snippets are never misparsed as mentions.
 */
function parseBodyWithRefs(
  body: string,
  refsById: ReadonlyMap<string, ComposerMention>
): { segments: ComposerSegment[]; matchedCount: number } {
  const segments: ComposerSegment[] = []
  let matchedCount = 0
  let textStart = 0
  let i = 0
  let activeFence: { char: string; len: number } | null = null

  const flushText = (end: number) => {
    if (end > textStart) {
      segments.push({ type: "text", text: body.slice(textStart, end) })
    }
  }

  while (i < body.length) {
    // Track fenced code blocks only at start of a line.
    if (i === 0 || body[i - 1] === "\n") {
      let lead = i
      while (lead < body.length && lead - i < 3 && body[lead] === " ") lead++
      const ch = body[lead]
      if (ch === "`" || ch === "~") {
        let runEnd = lead
        while (runEnd < body.length && body[runEnd] === ch) runEnd++
        const runLen = runEnd - lead
        if (runLen >= 3) {
          const lineEnd = body.indexOf("\n", runEnd)
          const restOfLine = body.slice(runEnd, lineEnd < 0 ? body.length : lineEnd)
          if (!activeFence) {
            if (ch === "~" || !restOfLine.includes("`")) {
              activeFence = { char: ch, len: runLen }
              i = lineEnd < 0 ? body.length : lineEnd + 1
              continue
            }
          } else if (activeFence.char === ch && runLen >= activeFence.len && restOfLine.trim() === "") {
            activeFence = null
            i = lineEnd < 0 ? body.length : lineEnd + 1
            continue
          }
        }
      }
    }

    if (!activeFence && body[i] === "@" && body[i + 1] === "[") {
      // Scan escape-aware label inside @[...].
      let j = i + 2
      let closed = false
      while (j < body.length) {
        const c = body[j]!
        if (c === "\\" && j + 1 < body.length && (body[j + 1] === "]" || body[j + 1] === "\\")) {
          j += 2
          continue
        }
        if (c === "]") {
          closed = true
          break
        }
        if (c === "\n" || c === "\r") break
        j++
      }
      if (closed && body[j + 1] === "(" && body[j + 2] === "#") {
        const closeParen = body.indexOf(")", j + 3)
        if (closeParen > j + 3) {
          const refId = body.slice(j + 3, closeParen)
          const ref = refsById.get(refId)
          if (ref) {
            flushText(i)
            segments.push({ type: "mention", mention: ref })
            matchedCount++
            i = closeParen + 1
            textStart = i
            continue
          }
        }
      }
    }

    i++
  }

  flushText(body.length)
  return { segments: normalizeSegments(segments), matchedCount }
}

/**
 * Deterministically parse a compiled `<aa-refs>` user prompt back into inline text & mention pills.
 * Returns `null` for plain text, legacy messages, or any structurally invalid block so ordinary user
 * messages are never altered or hidden.
 */
export function parseCompiledComposerPrompt(raw: string): ParsedCompiledPrompt | null {
  if (!raw || !raw.includes(AA_REFS_CLOSE)) return null
  const trimmed = raw.replace(/\s+$/, "")
  if (!trimmed.endsWith(AA_REFS_CLOSE)) return null

  const closeIdx = trimmed.length - AA_REFS_CLOSE.length
  const openTag = "<aa-refs>\n"
  const openIdx = trimmed.lastIndexOf(openTag, closeIdx)
  if (openIdx <= 0) return null

  // Require `\n` immediately before `<aa-refs>\n` (either `\n\n<aa-refs>` or `\n<aa-refs>`).
  if (trimmed[openIdx - 1] !== "\n") return null
  const bodyEnd = openIdx >= 2 && trimmed[openIdx - 2] === "\n" ? openIdx - 2 : openIdx - 1
  const body = trimmed.slice(0, bodyEnd)
  if (!body.trim()) return null

  const refsInner = trimmed.slice(openIdx + openTag.length, closeIdx)
  const refsById = new Map<string, ComposerMention>()
  const mentions: ComposerMention[] = []

  for (const rawLine of refsInner.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    if (line.startsWith("<!--") && line.endsWith("-->")) continue
    const match = REF_LINE_RE.exec(line)
    if (!match) return null
    const attrs = parseXmlAttributes(match[1]!)
    if (!attrs) return null
    const built = buildMentionFromAttrs(attrs)
    if (!built || refsById.has(built.id)) return null
    refsById.set(built.id, built.mention)
    mentions.push(built.mention)
  }

  if (mentions.length === 0) return null

  const { segments, matchedCount } = parseBodyWithRefs(body, refsById)
  if (matchedCount === 0) return null

  return {
    segments,
    mentions,
    displayText: segmentsToDisplayText(segments),
  }
}
