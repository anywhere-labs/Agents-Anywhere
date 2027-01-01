// Projection between first-party AAP v0.1 (`@anywhere-labs/aap`) entities and `web-v3`'s
// `TimelineStore` / workbench UI types (`lib/types/v3.ts`).
//
// Keeps all existing conversation renderers (Markdown, Shiki, diffs, approval cards, subagents,
// queued pills, composer selectors) working seamlessly on top of live AAP v0.1 streams.

import { inferPermissionKind } from "@/lib/aap/interactions"
import { readReleaseActionCapability } from "@/lib/aap/session-lock"
import type {
  AapSession,
  AapSnapshot,
  AapTurn,
  AapWatchEvent,
  ClientSessionView,
  CommandInvocation,
  ContentPart,
  InspectContextResponse,
  Selection,
  TimelineItem,
  TimelineSlice,
} from "@/lib/aap/web-client"
import { applyAapWatchEvent, mergeTimelineSlice } from "@/lib/aap/web-client"
import type { SessionLayout, SessionLayoutTab } from "@/lib/generated/device"
import { stripEphemeralPreviewAuth } from "@/lib/workbench/side-browser-url"
import type {
  AssistantMessage,
  AssistantPart,
  CompactionPart,
  ConfigOption,
  Control,
  FilePart,
  ImagePart,
  Message,
  PendingInteractionSummary,
  PendingRequest,
  PermissionOption,
  PreparedAgent,
  QueuedMessage,
  Session,
  SessionState,
  SessionSummary,
  ToolKind,
  UserMessage,
  UserPart,
  WatchEvent,
} from "@/lib/types/v3"

const TURN_SEQ_STRIDE = 10_000

export function globalItemSeq(turnSeq: number, itemSeq: number): number {
  return turnSeq * TURN_SEQ_STRIDE + itemSeq
}

export function turnSeqFromGlobalSeq(globalSeq: number): number {
  return Math.max(0, Math.floor(globalSeq / TURN_SEQ_STRIDE))
}

export function mapAapSessionState(status: AapSession["status"]): SessionState {
  switch (status) {
    case "running":
      return "running"
    case "waiting_interaction":
      return "waiting"
    case "error":
      return "error"
    case "idle":
    default:
      return "idle"
  }
}

export function mapAapSelectionsToConfig(selections: readonly Selection[]): ConfigOption[] {
  const out: ConfigOption[] = []
  for (const sel of selections) {
    if (sel.kind === "toggle") {
      const current = sel.value === true ? "true" : "false"
      out.push({
        id: sel.id,
        name: sel.label,
        category: sel.role as ConfigOption["category"],
        kind: "toggle",
        ...(sel.placement ? { placement: sel.placement } : {}),
        ...(sel.tone ? { tone: sel.tone } : {}),
        ...(sel.disabled ? { disabled: true } : {}),
        ...(sel.disabled_reason ? { disabled_reason: sel.disabled_reason } : {}),
        current,
        options: [
          { value: "true", name: "On" },
          { value: "false", name: "Off" },
        ],
      })
      continue
    }
    const values = Array.isArray(sel.values) ? sel.values : undefined
    const current =
      typeof sel.value === "string"
        ? sel.value
        : values
          ? (values[0] ?? "")
          : ""
    const options = (sel.options ?? []).map((opt) => ({
      value: opt.value,
      name: opt.label,
      ...(opt.short_label ? { short_label: opt.short_label } : {}),
      ...(opt.description ? { description: opt.description } : {}),
      ...(opt.group ? { group: opt.group } : {}),
      ...(opt.tone ? { tone: opt.tone } : {}),
      ...(opt.badges?.length ? { badges: opt.badges } : {}),
    }))
    if (!options.length && !current && !values?.length) continue
    out.push({
      id: sel.id,
      name: sel.label,
      category: sel.role as ConfigOption["category"],
      kind: sel.kind,
      ...(sel.placement ? { placement: sel.placement } : {}),
      ...(sel.tone ? { tone: sel.tone } : {}),
      ...(sel.disabled ? { disabled: true } : {}),
      ...(sel.disabled_reason ? { disabled_reason: sel.disabled_reason } : {}),
      current,
      ...(values ? { values } : {}),
      options,
    })
  }
  return out
}

export function mapAapSession(
  aap: AapSession,
  device: { id: string; name: string }
): Session {
  const layout = readSessionLayout(aap.ext?.["aa/layout"])
  const providerLock = readSessionProviderLock(aap.ext, aap.capabilities)
  const sortKey =
    typeof aap.ext?.["aa/sort_key"] === "string" && aap.ext["aa/sort_key"].trim()
      ? aap.ext["aa/sort_key"]
      : undefined
  return {
    id: aap.id,
    title: aap.title,
    agent: aap.agent.id,
    device,
    cwd: aap.cwd ?? "",
    ...(aap.branch ? { branch: aap.branch } : {}),
    created_at: aap.created_at,
    updated_at: aap.updated_at,
    ...(sortKey ? { sort_key: sortKey } : {}),
    message_count: aap.turn_count ?? 0,
    config: mapAapSelectionsToConfig(aap.selections ?? []),
    ...(aap.capabilities ? { capabilities: aap.capabilities } : {}),
    ...(aap.commands?.length ? { commands: aap.commands } : {}),
    ...(layout ? { layout } : {}),
    ...(providerLock ? { provider_lock: providerLock } : {}),
    ...(aap.forked_from
      ? {
          forked_from: {
            session_id: aap.forked_from.session_id,
            message_id: aap.forked_from.turn_id ?? "",
          },
        }
      : {}),
  }
}

function readSessionProviderLock(
  ext: Record<string, unknown> | undefined,
  capabilities: AapSession["capabilities"] | undefined
): Session["provider_lock"] | undefined {
  const rawThreadProvider =
    typeof ext?.["codex/thread_model_provider"] === "string"
      ? ext["codex/thread_model_provider"].trim()
      : ""
  const rawActiveProvider =
    typeof ext?.["codex/active_model_provider"] === "string"
      ? ext["codex/active_model_provider"].trim()
      : ""
  const rawAvailable = Array.isArray(ext?.["codex/available_model_providers"])
    ? ext["codex/available_model_providers"]
    : []
  const available: Array<{ id: string; name: string }> = []
  const seen = new Set<string>()
  for (const item of rawAvailable) {
    if (!item || typeof item !== "object") continue
    const rec = item as { id?: unknown; name?: unknown }
    const id = typeof rec.id === "string" ? rec.id.trim() : ""
    if (!id || seen.has(id)) continue
    seen.add(id)
    const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : id
    available.push({ id, name })
  }
  const lockedByReason =
    capabilities?.send?.supported === true &&
    capabilities.send.available === false &&
    capabilities.send.reason === "model_provider_not_configured"
  if (!lockedByReason && !rawThreadProvider) return undefined
  return {
    ...(rawThreadProvider ? { thread_provider: rawThreadProvider } : {}),
    ...(rawActiveProvider ? { active_provider: rawActiveProvider } : {}),
    available_providers: available,
  }
}

/** `aa/layout` as the device saved it; unknown or malformed individual tabs are skipped instead of dropping the whole layout. */
function readSessionLayout(raw: unknown): SessionLayout | null {
  if (!raw || typeof raw !== "object") return null
  const { tabs, active, open: rawOpen, width: rawWidth, revision: rawRevision } = raw as {
    tabs?: unknown
    active?: unknown
    open?: unknown
    width?: unknown
    revision?: unknown
  }
  if (!Array.isArray(tabs)) return null
  const parsed: SessionLayoutTab[] = []
  for (const tab of tabs) {
    if (!tab || typeof tab !== "object") continue
    const { id, kind, terminal_id, path, subagent_id, url, title } = tab as {
      id?: unknown
      kind?: unknown
      terminal_id?: unknown
      path?: unknown
      subagent_id?: unknown
      url?: unknown
      title?: unknown
    }
    if (typeof id !== "string" || id === "") continue
    if (kind === "file") {
      if (typeof path !== "string" || path === "") continue
      parsed.push({ id, kind, path })
      continue
    }
    if (kind === "subagent") {
      if (typeof subagent_id !== "string" || subagent_id === "") continue
      parsed.push(
        typeof title === "string" && title !== ""
          ? { id, kind, subagent_id, title }
          : { id, kind, subagent_id }
      )
      continue
    }
    if (kind === "browser") {
      const cleanUrl = stripEphemeralPreviewAuth(typeof url === "string" ? url : undefined)
      const cleanTitle = typeof title === "string" && title.trim() !== "" ? title.trim() : undefined
      parsed.push({
        id,
        kind,
        ...(cleanUrl ? { url: cleanUrl } : {}),
        ...(cleanTitle ? { title: cleanTitle } : {}),
      })
      continue
    }
    if (kind !== "blank" && kind !== "files" && kind !== "diff" && kind !== "terminal") continue
    parsed.push(typeof terminal_id === "string" && terminal_id !== "" ? { id, kind, terminal_id } : { id, kind })
  }
  const open = typeof rawOpen === "boolean" ? rawOpen : undefined
  const width =
    typeof rawWidth === "number" && Number.isFinite(rawWidth) && rawWidth >= 200 && rawWidth <= 2000
      ? Math.round(rawWidth)
      : undefined
  const revision =
    typeof rawRevision === "number" && Number.isInteger(rawRevision) && rawRevision >= 0
      ? rawRevision
      : undefined
  return {
    tabs: parsed,
    ...(typeof active === "string" || active === null ? { active } : {}),
    ...(open !== undefined ? { open } : {}),
    ...(width !== undefined ? { width } : {}),
    ...(revision !== undefined ? { revision } : {}),
  }
}

export function readPendingInteractions(raw: unknown): PendingInteractionSummary[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const out: PendingInteractionSummary[] = []
  for (const item of raw) {
    if (!item || typeof item !== "object") continue
    const rec = item as Record<string, unknown>
    const id = typeof rec.id === "string" ? rec.id.trim() : ""
    if (!id) continue
    const role = typeof rec.role === "string" && rec.role.trim() ? rec.role.trim() : "permission"
    const blocking = rec.blocking !== false
    const title = typeof rec.title === "string" ? rec.title : ""
    const created_at = typeof rec.created_at === "string" ? rec.created_at : ""
    out.push({ id, role, blocking, title, created_at })
  }
  return out.length > 0 ? out : undefined
}

export function mapAapSessionSummary(aap: AapSession, deviceId: string): SessionSummary {
  const ext = aap.ext ?? {}
  const sortKey = typeof ext["aa/sort_key"] === "string" ? ext["aa/sort_key"] : undefined
  const layout = readSessionLayout(ext["aa/layout"])
  const rawActorRole = ext["aa/last_actor_role"]
  const lastActorRole =
    rawActorRole === "owner" || rawActorRole === "collaborator" ? rawActorRole : undefined
  const rawActorUserId = ext["aa/last_actor_user_id"]
  const lastActorUserId =
    typeof rawActorUserId === "string" && rawActorUserId.trim() ? rawActorUserId.trim() : undefined
  const rawInterruptedAt = ext["aa/last_interrupted_at"]
  const lastInterruptedAt =
    typeof rawInterruptedAt === "string" && rawInterruptedAt.trim()
      ? rawInterruptedAt.trim()
      : undefined
  const forkedFrom =
    typeof aap.forked_from?.session_id === "string" && aap.forked_from.session_id.trim()
      ? aap.forked_from.session_id.trim()
      : undefined
  const pendingInteractions = readPendingInteractions(ext["aa/pending_interactions"])
  return {
    id: aap.id,
    title: aap.title,
    agent: aap.agent.id,
    device_id: deviceId,
    cwd: aap.cwd ?? "",
    state: mapAapSessionState(aap.status),
    unread: Boolean(ext["aa/unread"]),
    pinned: Boolean(ext["aa/pinned"]),
    ...(ext["aa/archived"] ? { archived: true } : {}),
    ...(ext["aa/hidden"] ? { hidden: true } : {}),
    ...(layout ? { layout } : {}),
    ...(sortKey ? { sort_key: sortKey } : {}),
    ...(lastActorRole ? { last_actor_role: lastActorRole } : {}),
    ...(lastActorUserId ? { last_actor_user_id: lastActorUserId } : {}),
    ...(lastInterruptedAt ? { last_interrupted_at: lastInterruptedAt } : {}),
    ...(forkedFrom ? { forked_from: forkedFrom } : {}),
    ...(pendingInteractions ? { pending_interactions: pendingInteractions } : {}),
    updated_at: aap.updated_at,
  }
}

export function mapInspectContextToPrepared(
  ctx: InspectContextResponse,
  cwd?: string
): PreparedAgent {
  return {
    prepared_id: `aap:${ctx.agent.id}:${ctx.cwd ?? cwd ?? ""}`,
    agent: ctx.agent.id,
    cwd: ctx.cwd ?? cwd ?? "",
    config: mapAapSelectionsToConfig(ctx.selections ?? []),
    ...(ctx.commands?.length ? { commands: ctx.commands } : {}),
    expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
  }
}

function mapToolKind(kind: string): ToolKind {
  switch (kind) {
    case "read":
    case "edit":
    case "delete":
    case "search":
    case "execute":
    case "fetch":
    case "other":
      return kind
    case "write":
      return "edit"
    default:
      return "other"
  }
}

function contentPartsToText(parts: readonly ContentPart[]): string {
  const chunks: string[] = []
  for (const part of parts) {
    if (part.type === "text") {
      chunks.push(part.text)
    } else if (part.type === "snippet") {
      const lang = part.language ?? ""
      chunks.push(`\`\`\`${lang}\n${part.text}\n\`\`\``)
    } else if (part.type === "file_ref") {
      const range =
        part.start_line != null
          ? part.end_line != null && part.end_line !== part.start_line
            ? `:${part.start_line}-${part.end_line}`
            : `:${part.start_line}`
          : ""
      chunks.push(`\`${part.label ?? part.path}${range}\``)
    } else if (part.type === "attachment") {
      chunks.push(`[${part.name ?? part.path}]`)
    }
  }
  return chunks.join("\n\n")
}

function formatCommandInvocation(command: CommandInvocation): string {
  const name = command.name.replace(/^\/+/, "")
  const args = command.args?.trim()
  return args ? `/${name} ${args}` : `/${name}`
}

function contentPartsToUserParts(parts: readonly ContentPart[], command?: CommandInvocation): UserPart[] {
  const out: UserPart[] = []
  const cmdLine = command ? formatCommandInvocation(command) : null
  for (const part of parts) {
    if (part.type === "text") {
      if (cmdLine && !part.text.trim()) continue
      out.push({ type: "text", text: part.text })
    } else if (part.type === "snippet") {
      const lang = part.language ?? ""
      out.push({ type: "text", text: `\`\`\`${lang}\n${part.text}\n\`\`\`` })
    } else if (part.type === "attachment") {
      const mime = part.media_type ?? "application/octet-stream"
      const name = part.name ?? part.path.split(/[\\/]/).pop() ?? part.path
      const size = part.size_bytes ?? 0
      if (mime.startsWith("image/")) {
        const img: ImagePart = { type: "image", path: part.path, mime, name, size }
        out.push(img)
      } else {
        const file: FilePart = { type: "file", path: part.path, name, mime, size }
        out.push(file)
      }
    } else if (part.type === "file_ref") {
      const name = part.label ?? part.path.split(/[\\/]/).pop() ?? part.path
      const file: FilePart = {
        type: "file",
        path: part.path,
        name,
        mime: "text/plain",
        size: 0,
        isFileRef: true,
      }
      out.push(file)
    }
  }
  if (cmdLine) {
    const firstText = out.find((p): p is { type: "text"; text: string } => p.type === "text")
    const alreadyPrefixed =
      firstText != null &&
      (firstText.text.trim() === cmdLine || firstText.text.trimStart().startsWith(`${cmdLine}\n`))
    if (!alreadyPrefixed) {
      out.unshift({ type: "text", text: cmdLine })
    }
  }
  return out
}

export function mapSlotStatus(
  status: string
): "running" | "completed" | "failed" | "cancelled" {
  switch (status) {
    case "completed":
    case "ready":
      return "completed"
    case "failed":
      return "failed"
    case "cancelled":
      return "cancelled"
    default:
      return "running"
  }
}

function readResolvedByExt(raw: unknown): {
  label?: string
  platform?: string
  userId?: string
  userName?: string
  actionId?: string
  at?: string
} | null {
  if (typeof raw === "string") {
    const trimmed = raw.trim()
    return trimmed ? { label: trimmed } : null
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const label =
    typeof obj.label === "string" && obj.label.trim()
      ? obj.label.trim()
      : typeof obj.device_id === "string" && obj.device_id.trim()
        ? obj.device_id.trim()
        : undefined
  const platform =
    typeof obj.platform === "string" && obj.platform.trim() ? obj.platform.trim() : undefined
  const userId =
    typeof obj.user_id === "string" && obj.user_id.trim() ? obj.user_id.trim() : undefined
  const userName =
    typeof obj.user_name === "string" && obj.user_name.trim() ? obj.user_name.trim() : undefined
  const actionId =
    typeof obj.action_id === "string" && obj.action_id.trim() ? obj.action_id.trim() : undefined
  const at = typeof obj.at === "string" && obj.at.trim() ? obj.at.trim() : undefined
  if (!label && !platform && !userId && !userName) return null
  return {
    ...(label ? { label } : {}),
    ...(platform ? { platform } : {}),
    ...(userId ? { userId } : {}),
    ...(userName ? { userName } : {}),
    ...(actionId ? { actionId } : {}),
    ...(at ? { at } : {}),
  }
}

// Older connectors omitted the compaction status. Subsequent agent output confirms it finished,
// while a user's steer can arrive at any point during compaction.
function isAgentProgress(item: TimelineItem): boolean {
  return (
    item.type === "message" ||
    item.type === "thinking" ||
    item.type === "tool" ||
    (item.type === "notice" && item.kind === "compaction")
  )
}

function compactionStatus(item: TimelineItem, turn: AapTurn): CompactionPart["status"] {
  const status = item.ext?.["aap/status"]
  if (status === "running" || status === "completed" || status === "failed" || status === "cancelled") return status
  if (turn.items.some((entry) => entry.seq > item.seq && isAgentProgress(entry))) return "completed"
  if (turn.status === "running") return "running"
  if (turn.status === "error") return "failed"
  if (turn.status === "interrupted") return "cancelled"
  return "completed"
}

const CLAUDE_EDE_DIAGNOSTIC_BLOCK_RE = /\[ede_diagnostic\](?:\r?\n[a-z0-9_]+=[^\r\n]*)*/gi

/**
 * Claude Code CLI emits an internal `[ede_diagnostic]` error_during_execution block
 * (`result_type=user`, `stop_reason=tool_use`) when a turn aborts right after a denied tool call.
 * Older Connectors surfaced it directly as `turn.status = "error"`; treat it cleanly as interrupted.
 */
export function isClaudeEdeInterruptedMessage(message: string | undefined | null): boolean {
  if (!message || !message.includes("[ede_diagnostic]")) return false
  const hasUserToolUse = /\bresult_type=user\b/i.test(message) && /\bstop_reason=tool_use\b/i.test(message)
  if (!hasUserToolUse) return false
  return message.replace(CLAUDE_EDE_DIAGNOSTIC_BLOCK_RE, "").trim().length === 0
}

export function sanitizeTurnErrorMessage(message: string | undefined | null): string | undefined {
  if (!message) return undefined
  if (!message.includes("[ede_diagnostic]")) return message
  const cleaned = message.replace(CLAUDE_EDE_DIAGNOSTIC_BLOCK_RE, "").trim()
  return cleaned.length > 0 ? cleaned : undefined
}

export function mapAapItemToMessage(
  item: TimelineItem,
  turn: AapTurn,
  snapshot: Pick<AapSnapshot, "session" | "slots">
): Message | null {
  const seq = globalItemSeq(turn.seq, item.seq)
  const turnDone = turn.status !== "running"
  const streamDone = turnDone || turn.items.some((entry) => entry.seq > item.seq)
  const isEdeInterrupted =
    turn.status === "error" && isClaudeEdeInterruptedMessage(turn.error?.message)
  const interrupted = turn.status === "interrupted" || isEdeInterrupted ? true : undefined
  const itemCreatedAt =
    typeof item.ext?.["aap/created_at"] === "string" && item.ext["aap/created_at"]
      ? item.ext["aap/created_at"]
      : turn.started_at

  if (item.type === "user") {
    const ext = item.ext ?? {}
    const author =
      typeof ext["aa/author_label"] === "string" ? ext["aa/author_label"] : undefined
    const authorPlatform =
      typeof ext["aa/author_platform"] === "string" ? ext["aa/author_platform"] : undefined
    const authorUserId =
      typeof ext["aa/author_user_id"] === "string" ? ext["aa/author_user_id"] : undefined
    const authorName =
      typeof ext["aa/author_name"] === "string" ? ext["aa/author_name"] : undefined
    const firstUser = turn.items.find((entry) => entry.type === "user")
    const steered = firstUser != null && firstUser.id !== item.id
    const msg: UserMessage = {
      id: item.id,
      seq,
      done: true,
      role: "user",
      turn_id: turn.id,
      created_at: itemCreatedAt,
      ...(author ? { author } : {}),
      ...(authorPlatform ? { author_platform: authorPlatform } : {}),
      ...(authorUserId ? { author_user_id: authorUserId } : {}),
      ...(authorName ? { author_name: authorName } : {}),
      ...(item.client_msg_id ? { client_msg_id: item.client_msg_id } : {}),
      ...(steered ? { steered: true } : {}),
      ...(turn.checkpoint?.files_restorable || snapshot.session.capabilities?.rewind?.available
        ? { rewindable: true }
        : {}),
      ...(turn.checkpoint?.files_restorable ? { files_restorable: true } : {}),
      parts: contentPartsToUserParts(item.parts, item.command),
    }
    return msg
  }

  let part: AssistantPart | null = null
  if (item.type === "message") {
    const text = contentPartsToText(item.parts)
    if (!text) return null
    part = { type: "text", text }
  } else if (item.type === "thinking") {
    part = { type: "thinking", text: item.text }
  } else if (item.type === "tool") {
    const childSlot = snapshot.slots.find(
      (s) => s.kind === "timeline" && s.parent_item_id === item.id
    )
    if (childSlot) {
      const extType =
        typeof childSlot.ext?.["claude/subagent_type"] === "string"
          ? childSlot.ext["claude/subagent_type"]
          : undefined
      const roleType =
        childSlot.role && childSlot.role !== "subagent" ? childSlot.role : undefined
      const agentType = extType ?? roleType
      const toolOutput =
        typeof item.output === "string" && item.output.trim()
          ? item.output
          : undefined
      part = {
        type: "subagent",
        id: childSlot.id,
        title: childSlot.title || item.title,
        ...(childSlot.summary ? { description: childSlot.summary } : {}),
        ...(agentType ? { agent_type: agentType } : {}),
        status: mapSlotStatus(
          childSlot.status ?? (item.status === "failed" ? "failed" : turnDone ? "completed" : "running")
        ),
        started_at: turn.started_at,
        ...(turnDone && turn.ended_at ? { ended_at: turn.ended_at } : {}),
        ...(toolOutput ? { result: toolOutput } : {}),
        tool_count: 0,
        parts: [],
      }
    } else {
      const resolvedMeta = readResolvedByExt(item.ext?.["aa/resolved_by"])
      part = {
        type: "tool",
        id: item.id,
        title: item.title,
        kind: mapToolKind(item.kind),
        status: item.status,
        ...(item.input !== undefined ? { input: item.input } : {}),
        ...(item.output !== undefined ? { output: item.output } : {}),
        ...(item.diffs?.length ? { diffs: item.diffs } : {}),
        ...(item.locations?.length
          ? {
              locations: item.locations.map((loc) => ({
                path: loc.path,
                ...(loc.start_line != null ? { line: loc.start_line } : {}),
              })),
            }
          : {}),
        ...(resolvedMeta?.label ? { resolved_by: resolvedMeta.label } : {}),
        ...(resolvedMeta?.platform ? { resolved_by_platform: resolvedMeta.platform } : {}),
      }
    }
  } else if (item.type === "slot_ref") {
    const slot = snapshot.slots.find((s) => s.id === item.slot_id)
    const roleType = item.role && item.role !== "subagent" ? item.role : undefined
    part = {
      type: "subagent",
      id: item.slot_id,
      title: slot?.title ?? item.title,
      ...(slot?.summary ? { description: slot.summary } : {}),
      ...(roleType ? { agent_type: roleType } : {}),
      status: mapSlotStatus(slot?.status ?? (turnDone ? "completed" : "running")),
      started_at: turn.started_at,
      ...(turnDone && turn.ended_at ? { ended_at: turn.ended_at } : {}),
      tool_count: 0,
      parts: [],
    }
  } else if (item.type === "notice") {
    if (item.kind === "compaction") {
      const status = compactionStatus(item, turn)
      const rawTrigger = item.ext?.["aap/compaction_trigger"] ?? item.ext?.["dsh/compaction_trigger"]
      const trigger = rawTrigger === "manual" || rawTrigger === "auto" ? rawTrigger : undefined
      const positiveFiniteNumber = (v: unknown): number | undefined =>
        typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : undefined
      const compExt = item.ext?.["aa/compaction"]
      const extObj =
        typeof compExt === "object" && compExt !== null && !Array.isArray(compExt)
          ? (compExt as Record<string, unknown>)
          : undefined
      const compactedMessages = positiveFiniteNumber(
        item.ext?.["aap/compacted_messages"] ?? item.ext?.["dsh/shadowed_count"]
      )
      const compactedTokens = positiveFiniteNumber(
        item.ext?.["aap/compacted_tokens"] ?? item.ext?.["dsh/shadowed_tokens"]
      )
      const tokensBefore = positiveFiniteNumber(item.ext?.["aap/tokens_before"] ?? extObj?.tokens_before)
      const tokensAfter = positiveFiniteNumber(item.ext?.["aap/tokens_after"] ?? extObj?.tokens_after)
      const summary = item.detail?.trim()
      part = {
        type: "compaction",
        id: item.id,
        status,
        ...(trigger ? { trigger } : {}),
        ...(compactedMessages !== undefined ? { compacted_messages: compactedMessages } : {}),
        ...(compactedTokens !== undefined ? { compacted_tokens: compactedTokens } : {}),
        ...(tokensBefore !== undefined ? { tokens_before: tokensBefore } : {}),
        ...(tokensAfter !== undefined ? { tokens_after: tokensAfter } : {}),
        ...(summary ? { summary } : {}),
        at: itemCreatedAt,
        ...(turn.ended_at ? { ended_at: turn.ended_at } : {}),
      }
    } else if (item.kind === "task_notification") {
      const exitCode =
        typeof item.ext?.["agy/exit_code"] === "number" ? item.ext["agy/exit_code"] : undefined
      const command =
        typeof item.ext?.["agy/command"] === "string" && item.ext["agy/command"]
          ? item.ext["agy/command"]
          : undefined
      const status = exitCode !== undefined && exitCode !== 0 ? "failed" : "completed"
      const outputObj: Record<string, unknown> = {}
      if (item.detail) outputObj.output = item.detail
      if (exitCode !== undefined) outputObj.exitCode = exitCode
      part = {
        type: "tool",
        id: item.id,
        title: item.title,
        kind: "execute",
        status,
        ...(command ? { input: { command } } : {}),
        ...(Object.keys(outputObj).length > 0 ? { output: outputObj } : {}),
      }
    } else {
      const text = item.detail ? `> **${item.title}** — ${item.detail}` : `> ${item.title}`
      part = { type: "text", text }
    }
  } else if (item.type.startsWith("custom:")) {
    const detail =
      typeof item.data === "string"
        ? item.data
        : item.data != null
          ? `\`\`\`json\n${JSON.stringify(item.data, null, 2)}\n\`\`\``
          : ""
    part = { type: "text", text: detail ? `**${item.title}**\n\n${detail}` : item.title }
  }

  if (!part) return null
  const msg: AssistantMessage = {
    id: item.id,
    seq,
    done:
      item.type === "tool"
        ? item.status === "completed" || item.status === "failed"
        : part.type === "tool"
          ? part.status === "completed" || part.status === "failed"
          : part.type === "compaction"
            ? part.status !== "running"
            : streamDone,
    role: "assistant",
    turn_id: turn.id,
    created_at: itemCreatedAt,
    ...(interrupted ? { interrupted: true } : {}),
    parts: [part],
  }
  return msg
}

/** Counts distinct turns represented in a loaded message list (fallback when older Connectors undercount). */
export function countLoadedTurns(messages: readonly Message[]): number {
  const turnIds = new Set<string>()
  let unturnedUsers = 0
  for (const m of messages) {
    if (m.turn_id) {
      turnIds.add(m.turn_id)
    } else if (m.role === "user") {
      unturnedUsers += 1
    }
  }
  return turnIds.size + unturnedUsers
}

export function mapAapTurnsToMessages(
  turns: readonly AapTurn[],
  snapshot: Pick<AapSnapshot, "session" | "slots">
): Message[] {
  const messages: Message[] = []
  for (const turn of turns) {
    for (const item of turn.items) {
      const mapped = mapAapItemToMessage(item, turn, snapshot)
      if (mapped) messages.push(mapped)
    }
  }
  return messages.sort((a, b) => a.seq - b.seq)
}

export function mapAapSnapshotToControl(snapshot: AapSnapshot): {
  control: Control
  queueIdByClientMsgId: Map<string, string>
} {
  const queueIdByClientMsgId = new Map<string, string>()

  const lastTurn = snapshot.turns[snapshot.turns.length - 1]
  const lastTurnEdeInterrupted =
    lastTurn?.status === "error" && isClaudeEdeInterruptedMessage(lastTurn.error?.message)
  let state: Control["state"] = "idle"
  // A history that could not be read wins over the session's own status: what is on screen is incomplete.
  if (snapshot.load.state === "failed" || snapshot.session.status === "error") {
    state = "error"
  } else if (
    snapshot.session.status === "running" ||
    snapshot.session.status === "waiting_interaction"
  ) {
    state = "running"
  } else if (lastTurn?.status === "error" && !lastTurnEdeInterrupted) {
    // Adapters reset `session.status` to `idle` once a turn stops, recording turn failures on `lastTurn`.
    state = "error"
  }
  const errorMessage =
    snapshot.load.state === "failed"
      ? snapshot.load.error?.message
      : lastTurn?.status === "error" && !lastTurnEdeInterrupted
        ? sanitizeTurnErrorMessage(lastTurn.error?.message)
        : undefined

  const pending: PendingRequest[] = snapshot.interactions.map((inter) => {
    const options: PermissionOption[] = inter.actions
      .filter((act) => act.kind === "button")
      .map((act) => ({
        id: act.id,
        name: act.label,
        kind: inferPermissionKind(act.id, "tone" in act ? act.tone : undefined),
      }))
    return {
      request_id: inter.id,
      message_id: inter.item_id ?? inter.turn_id ?? inter.id,
      tool_call_id: inter.item_id ?? inter.id,
      title: inter.title,
      ...(inter.summary ? { summary: inter.summary } : {}),
      role: inter.role,
      blocking: inter.blocking,
      ...(inter.slot_id ? { slot_id: inter.slot_id } : {}),
      ...(inter.badge ? { badge: inter.badge } : {}),
      ...(inter.metrics?.length ? { metrics: inter.metrics } : {}),
      options,
      actions: inter.actions,
    }
  })

  const answered = snapshot.turns.flatMap((turn) =>
    turn.items.flatMap((item) => {
      if (item.type !== "tool") return []
      const resolvedMeta = readResolvedByExt(item.ext?.["aa/resolved_by"])
      if (!resolvedMeta?.label && !resolvedMeta?.platform) return []
      const optionId =
        resolvedMeta.actionId ??
        (typeof item.ext?.["aa/resolved_action"] === "string"
          ? item.ext["aa/resolved_action"]
          : item.status === "failed"
            ? "reject"
            : "allow")
      return [
        {
          request_id: item.id,
          by: resolvedMeta.label ?? "",
          ...(resolvedMeta.platform ? { by_platform: resolvedMeta.platform } : {}),
          ...(resolvedMeta.userId ? { by_user_id: resolvedMeta.userId } : {}),
          ...(resolvedMeta.userName ? { by_user_name: resolvedMeta.userName } : {}),
          option_id: optionId,
          at: resolvedMeta.at ?? turn.ended_at ?? turn.started_at,
        },
      ]
    })
  )

  const queued: QueuedMessage[] = snapshot.queued.map((q) => {
    const clientMsgId = q.client_msg_id ?? q.id
    queueIdByClientMsgId.set(clientMsgId, q.id)
    const userParts = contentPartsToUserParts(q.parts, q.command)
    const text = userParts
      .filter((p): p is { type: "text"; text: string } => p.type === "text")
      .map((p) => p.text)
      .join("\n")
    const attachments = userParts.filter(
      (p): p is ImagePart | FilePart => p.type === "image" || p.type === "file"
    )
    return {
      client_msg_id: clientMsgId,
      author: "You",
      content: text,
      ...(attachments.length ? { attachments } : {}),
    }
  })

  const caps = snapshot.session.capabilities
  const steer: Control["steer"] = caps?.steer?.available
    ? "native"
    : caps?.interrupt?.available
      ? "interrupt"
      : "none"

  const compactCmd = (snapshot.session.commands ?? []).find((c) => c.name === "compact" || c.id === "compact")
  const canCompact = compactCmd ? !compactCmd.disabled : Boolean(snapshot.session.capabilities?.compact?.available)
  const compactInstructions = compactCmd
    ? compactCmd.args?.mode !== "none"
    : Boolean(snapshot.session.capabilities?.compact_instructions?.available)

  const control: Control = {
    state,
    ...(errorMessage ? { error: errorMessage } : {}),
    load: {
      state: snapshot.load.state,
      ...(snapshot.load.error
        ? {
            error: snapshot.load.error.message,
            retryable: snapshot.load.error.retryable,
          }
        : {}),
    },
    steer,
    pending,
    ...(answered.length > 0 ? { answered } : {}),
    queued,
    ...(snapshot.slots.length > 0 ? { slots: snapshot.slots } : {}),
    ...(snapshot.session.usage
      ? {
          usage: {
            used: snapshot.session.usage.context_used_tokens,
            size: snapshot.session.usage.context_limit_tokens,
            updated_at: snapshot.session.updated_at,
          },
        }
      : {}),
    capabilities: {
      compact: canCompact,
      compact_instructions: compactInstructions,
      ...readReleaseActionCapability(snapshot.session.actions),
    },
  }
  return { control, queueIdByClientMsgId }
}

export interface AapSessionBridgeState {
  view: ClientSessionView | undefined
  snapshotVersion: number
  /** Ordered AAP `turn.id`s in chronological `seq` order, used for `rewind(after_turn_id)`. */
  turnIds: string[]
  /** Maps `client_msg_id` -> AAP `queue_id` for cancel/steer operations. */
  queueIdByClientMsgId: Map<string, string>
  /** Maps item/message ID -> AAP `turn_id` for fork/rewind operations. */
  turnIdByMessageId: Map<string, string>
}

export function createAapSessionBridgeState(): AapSessionBridgeState {
  return {
    view: undefined,
    snapshotVersion: 0,
    turnIds: [],
    queueIdByClientMsgId: new Map(),
    turnIdByMessageId: new Map(),
  }
}

function indexTurnIds(view: ClientSessionView, bridge: AapSessionBridgeState): void {
  bridge.turnIdByMessageId.clear()
  bridge.turnIds = view.turns.map((t) => t.id)
  for (const turn of view.turns) {
    bridge.turnIdByMessageId.set(turn.id, turn.id)
    for (const item of turn.items) {
      bridge.turnIdByMessageId.set(item.id, turn.id)
    }
  }
}

/**
 * Merges a paginated `getTimeline` slice into `bridge.view` and refreshes `turnIds` / `turnIdByMessageId`
 * so subsequent watch events (`session_upsert`, `item_upsert`, etc.) never erase loaded older turns.
 */
export function mergeAapBridgeTimelineSlice(
  bridge: AapSessionBridgeState,
  slice: TimelineSlice
): void {
  if (bridge.view) {
    bridge.view = mergeTimelineSlice(bridge.view, slice)
    indexTurnIds(bridge.view, bridge)
    return
  }
  const olderIds: string[] = []
  for (const turn of slice.turns) {
    if (!bridge.turnIds.includes(turn.id)) olderIds.push(turn.id)
    bridge.turnIdByMessageId.set(turn.id, turn.id)
    for (const item of turn.items) {
      bridge.turnIdByMessageId.set(item.id, turn.id)
    }
  }
  if (olderIds.length > 0) {
    bridge.turnIds = [...olderIds, ...bridge.turnIds]
  }
}

export type RewindResolution =
  | { status: "resolved"; afterTurnId: string | null }
  | { status: "needs_older_boundary"; beforeTurnSeq: number }
  | { status: "missing" }

/**
 * Inspects `bridge` to locate the turn immediately preceding `messageId` (or `turnId`):
 * - Returns `{ status: "resolved", afterTurnId }` when the predecessor is known (`null` only for true turn 0 when `!has_more`).
 * - Returns `{ status: "needs_older_boundary", beforeTurnSeq }` when `messageId` is at index 0 of a truncated window (`has_more === true`),
 *   so callers can fetch the true predecessor turn instead of silently sending `after_turn_id: null` and wiping earlier turns.
 * - Returns `{ status: "missing" }` when `messageId` is not present in the loaded bridge.
 */
export function inspectRewindAfterTurnId(
  bridge: Pick<AapSessionBridgeState, "view" | "turnIds" | "turnIdByMessageId"> | undefined,
  messageId: string
): RewindResolution {
  if (!bridge) return { status: "missing" }
  const turnId = bridge.turnIdByMessageId.get(messageId) ?? messageId
  const idx = bridge.turnIds.indexOf(turnId)
  if (idx < 0) return { status: "missing" }
  if (idx === 0) {
    const firstTurn = bridge.view?.turns[0]
    if (bridge.view?.has_more && firstTurn) {
      return { status: "needs_older_boundary", beforeTurnSeq: firstTurn.seq }
    }
    return { status: "resolved", afterTurnId: null }
  }
  return { status: "resolved", afterTurnId: bridge.turnIds[idx - 1] ?? null }
}

/**
 * Given a target `messageId` (or `turnId`) whose turn the user wants to rewind BEFORE / redo,
 * returns the `after_turn_id` to keep (`null` when rewinding before the very first turn).
 */
export function resolveRewindAfterTurnId(
  bridge: Pick<AapSessionBridgeState, "view" | "turnIds" | "turnIdByMessageId"> | undefined,
  messageId: string
): string | null {
  const res = inspectRewindAfterTurnId(bridge, messageId)
  return res.status === "resolved" ? res.afterTurnId : null
}

/**
 * Reduce an incoming AAP v0.1 `WatchEvent` into `web-v3`'s legacy `WatchEvent[]` stream
 * so `TimelineStore` stays 100% reactive with zero flicker.
 */
export function reduceAapWatchEventToUiEvents(
  bridge: AapSessionBridgeState,
  event: AapWatchEvent,
  device: { id: string; name: string }
): WatchEvent[] {
  const prevSlots = bridge.view?.slots ?? []
  const prevTurn =
    event.type === "item_upsert"
      ? bridge.view?.turns.find((t) => t.id === event.turn_id)
      : undefined
  const prevMaxSeq = prevTurn
    ? prevTurn.items.reduce((max, entry) => Math.max(max, entry.seq), -Infinity)
    : -Infinity
  const next = applyAapWatchEvent(bridge.view, event)
  bridge.view = next
  if (!next) return []
  indexTurnIds(next, bridge)

  const syncControl = () => {
    const { control, queueIdByClientMsgId } = mapAapSnapshotToControl(next)
    bridge.queueIdByClientMsgId = queueIdByClientMsgId
    return control
  }

  switch (event.type) {
    case "snapshot": {
      bridge.snapshotVersion++
      const control = syncControl()
      return [
        {
          type: "snapshot",
          session: mapAapSession(next.session, device),
          messages: mapAapTurnsToMessages(next.turns, next),
          has_more: next.has_more,
          control,
          aap_epoch: next.epoch,
        },
      ]
    }
    case "session_upsert":
      return [
        { type: "session", session: mapAapSession(next.session, device) },
        { type: "control", control: syncControl() },
      ]
    case "load_upsert":
    case "queued_upsert":
    case "interactions_upsert":
      return [{ type: "control", control: syncControl() }]
    case "turn_upsert": {
      const turn = next.turns.find((t) => t.id === event.turn.id)
      const out: WatchEvent[] = []
      if (turn) {
        for (const item of turn.items) {
          const msg = mapAapItemToMessage(item, turn, next)
          if (msg) out.push({ type: "item", message: msg })
        }
      }
      out.push({ type: "control", control: syncControl() })
      return out
    }
    case "item_upsert": {
      const turn = next.turns.find((t) => t.id === event.turn_id)
      if (!turn) return []
      const item = turn.items.find((i) => i.id === event.item.id)
      if (!item) return []
      const out: WatchEvent[] = []
      if (turn.status === "running" && isAgentProgress(item)) {
        const prev = prevTurn?.items.findLast(isAgentProgress)
        if (prev?.type === "notice" && prev.seq < item.seq && !prev.ext?.["aap/status"]) {
          const finalized = mapAapItemToMessage(prev, turn, next)
          if (finalized) out.push({ type: "item", message: finalized })
        }
      }
      // When a later item arrives in a running turn, finalize the preceding thinking/message item(s)
      // whose `done` flag just transitioned from `false` -> `true` so earlier thoughts stop showing "Thinking".
      if (turn.status === "running" && item.seq > prevMaxSeq && prevMaxSeq > -Infinity) {
        for (const prev of turn.items) {
          if (
            prev.seq === prevMaxSeq &&
            prev.id !== item.id &&
            (prev.type === "thinking" || prev.type === "message")
          ) {
            const finalized = mapAapItemToMessage(prev, turn, next)
            if (finalized) out.push({ type: "item", message: finalized })
          }
        }
      }
      const msg = mapAapItemToMessage(item, turn, next)
      if (msg) out.push({ type: "item", message: msg })
      return out
    }
    case "slot_summary_upsert":
    case "slot_deleted": {
      // Re-emit any slot_ref OR parent tool item referencing this slot AND update control.slots live.
      const slotId = event.type === "slot_summary_upsert" ? event.slot.id : event.slot_id
      const parentItemIds = new Set<string>()
      const prevParent = prevSlots.find((s) => s.id === slotId)?.parent_item_id
      if (prevParent) parentItemIds.add(prevParent)
      if (event.type === "slot_summary_upsert" && event.slot.parent_item_id) {
        parentItemIds.add(event.slot.parent_item_id)
      }
      const out: WatchEvent[] = [{ type: "control", control: syncControl() }]
      for (const turn of next.turns) {
        for (const item of turn.items) {
          if (
            (item.type === "slot_ref" && item.slot_id === slotId) ||
            (item.type === "tool" && parentItemIds.has(item.id))
          ) {
            const msg = mapAapItemToMessage(item, turn, next)
            if (msg) out.push({ type: "item", message: msg })
          }
        }
      }
      return out
    }
    case "session_deleted":
      return []
  }
}
