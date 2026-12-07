// Pure adapter mapping Orches (Pi Lite `AgentMessage[]` + live per-conversation run state)
// into the standard `TimelineState` consumed by `<Thread>` and `<ApprovalDock>`.
//
// Keeps Orches 100% visually & behaviorally aligned with device conversations:
//   - Consecutive thinking + tool calls collapse into `<StepGroup>`
//   - Pending tool confirmations map to `<ApprovalDock>` matched by `tool_call_id`
//   - `stopReason: "error"` surfaces as `<Thread>`'s destructive error bubble instead of a blank void
//   - `stopReason: "aborted"` marks the interrupted item cleanly with "已停止"

import type { OrchesConnection, OrchesConversationSettings } from "@/lib/storage/idb"
import type { TimelineState } from "@/lib/timeline/store"
import type {
  AssistantMessage,
  Control,
  Message,
  PendingRequest,
  ToolKind,
  ToolPart,
  ToolStatus,
  UserMessage,
} from "@/lib/types/v3"

export interface OrchesPendingToolConfirm {
  id: string
  name: string
  args: Record<string, unknown>
}

export interface OrchesLiveRunView {
  running: boolean
  /** Snapshot of non-system messages during an active run (replaces persisted messages while live). */
  liveMessages?: Record<string, unknown>[]
  /** Current partial streaming assistant message, if any. */
  streamingMessage?: Record<string, unknown> | null
  /** Tool call IDs currently executing. */
  pendingToolCalls?: ReadonlySet<string>
  /** Pending confirmation waiting on the user for this conversation. */
  pendingConfirm?: OrchesPendingToolConfirm | null
  /** Terminal error message for the latest turn, if any. */
  error?: string | null
}

export interface OrchesTimelineLabels {
  allow?: string
  deny?: string
}

function isoFromTimestamp(ts: unknown): string {
  const n = typeof ts === "number" && Number.isFinite(ts) ? ts : Date.now()
  return new Date(n).toISOString()
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map((block) => {
      if (block && typeof block === "object" && "text" in block && typeof (block as { text: unknown }).text === "string") {
        return (block as { text: string }).text
      }
      return ""
    })
    .filter(Boolean)
    .join("\n")
}

const INTERNAL_HIDDEN_TOOLS = new Set(["set_conversation_title"])

function inferToolKind(name: string): ToolKind {
  const n = name.toLowerCase()
  const bare = n.includes("__") ? n.slice(n.indexOf("__") + 2) : n
  if (bare === "vfs_read" || bare === "vfs_ls") return "read"
  if (bare === "vfs_grep") return "search"
  if (bare === "vfs_write" || bare === "vfs_edit") return "edit"
  if (bare === "vfs_delete") return "delete"
  if (bare === "js_run") return "execute"
  if (
    bare === "list_devices" ||
    bare === "list_agents" ||
    bare === "list_projects" ||
    bare === "list_sessions" ||
    bare === "read_session" ||
    bare === "wait_session" ||
    bare === "create_session" ||
    bare === "send_message" ||
    bare === "stop_session" ||
    bare === "answer_approval"
  ) {
    return "other"
  }
  if (n.includes("read") || n.includes("list_")) return "read"
  if (n.includes("grep") || n.includes("search") || n.includes("find")) return "search"
  if (n.includes("write") || n.includes("edit") || n.includes("patch")) return "edit"
  if (n.includes("delete") || n.includes("remove") || n.includes("rm")) return "delete"
  if (n.includes("fetch") || n.includes("http")) return "fetch"
  if (n.includes("exec") || n.includes("run")) return "execute"
  return "other"
}

function buildOrchesToolExtras(
  name: string,
  args: unknown
): Pick<ToolPart, "diffs" | "locations"> {
  if (!args || typeof args !== "object" || Array.isArray(args)) return {}
  const a = args as Record<string, unknown>
  const path = typeof a.path === "string" && a.path.trim() ? a.path.trim() : undefined
  if (name === "vfs_edit" && path && typeof a.new_text === "string") {
    return {
      locations: [{ path }],
      diffs: [{ path, old_text: typeof a.old_text === "string" ? a.old_text : "", new_text: a.new_text }],
    }
  }
  if (name === "vfs_write" && path && typeof a.content === "string") {
    return {
      locations: [{ path }],
      diffs: [{ path, old_text: "", new_text: a.content }],
    }
  }
  if (path && (name === "vfs_read" || name === "vfs_delete")) {
    return { locations: [{ path }] }
  }
  return {}
}

/** True when a Pi assistant message carries at least one non-empty text, thinking, or toolCall block. */
export function hasAssistantPayload(msg: Record<string, unknown> | null | undefined): boolean {
  if (!msg || msg.role !== "assistant") return false
  const content = msg.content
  if (typeof content === "string") return content.trim().length > 0
  if (!Array.isArray(content)) return false
  for (const block of content) {
    if (!block || typeof block !== "object") continue
    const b = block as Record<string, unknown>
    if (b.type === "text" && typeof b.text === "string" && b.text.trim().length > 0) return true
    if (b.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim().length > 0) return true
    if (b.type === "toolCall" && typeof b.name === "string" && b.name.trim().length > 0) return true
  }
  return false
}

/** True when messages produced after `priorCount` (or a streaming message) contain any meaningful assistant output. */
export function hasMeaningfulTurnOutput(
  messages: readonly Record<string, unknown>[],
  priorCount: number,
  streamingMessage?: Record<string, unknown> | null
): boolean {
  if (hasAssistantPayload(streamingMessage)) return true
  for (let i = priorCount; i < messages.length; i++) {
    const m = messages[i]
    if (!m) continue
    if (m.role === "assistant" && hasAssistantPayload(m)) return true
    if (m.role === "toolResult") return true
  }
  return false
}

/** Extract plain assistant reply text from a turn slice (used for async auto-title generation). */
export function extractAssistantSummary(messages: readonly Record<string, unknown>[], startIndex = 0): string {
  const parts: string[] = []
  for (let i = startIndex; i < messages.length; i++) {
    const m = messages[i]
    if (!m || m.role !== "assistant") continue
    if (typeof m.content === "string") {
      if (m.content.trim()) parts.push(m.content.trim())
    } else if (Array.isArray(m.content)) {
      for (const block of m.content) {
        if (block && typeof block === "object" && (block as { type?: unknown }).type === "text") {
          const text = (block as { text?: unknown }).text
          if (typeof text === "string" && text.trim()) parts.push(text.trim())
        }
      }
    }
  }
  return parts.join("\n").trim()
}

export interface TurnOutcome {
  status: "ok" | "error" | "aborted"
  errorMessage: string | null
  hasOutput: boolean
  /** Messages safe to persist (system messages and trailing empty error shells stripped). */
  persistedMessages: Record<string, unknown>[]
}

/**
 * Normalize Pi `agent.state.messages` after a run finishes:
 * - Drops internal `role: "system"` entries injected by `pi-agent-core`.
 * - Detects `stopReason: "error"` / `"aborted"` and `agentErrorMessage`.
 * - Strips empty trailing error assistant shells (`content: []`) so failed turns never poison future LLM context.
 */
export function classifyAndSanitizeTurn(
  rawMessages: readonly Record<string, unknown>[],
  priorCount: number,
  agentErrorMessage?: string | null,
  wasAborted?: boolean
): TurnOutcome {
  const nonSystem = rawMessages.filter((m) => m && m.role !== "system")
  const slice = nonSystem.slice(priorCount)

  let lastAssistant: Record<string, unknown> | null = null
  for (let i = slice.length - 1; i >= 0; i--) {
    if (slice[i]?.role === "assistant") {
      lastAssistant = slice[i]!
      break
    }
  }

  const stopReason = typeof lastAssistant?.stopReason === "string" ? lastAssistant.stopReason : null
  const msgError =
    typeof lastAssistant?.errorMessage === "string" && lastAssistant.errorMessage.trim()
      ? lastAssistant.errorMessage.trim()
      : null
  const stateError =
    typeof agentErrorMessage === "string" && agentErrorMessage.trim() ? agentErrorMessage.trim() : null

  const hasOutput = hasMeaningfulTurnOutput(nonSystem, priorCount, null)

  let status: TurnOutcome["status"] = "ok"
  let errorMessage: string | null = null
  if (wasAborted || stopReason === "aborted") {
    status = "aborted"
  } else if (stopReason === "error" || (stateError && !hasOutput)) {
    status = "error"
    errorMessage = msgError ?? stateError ?? "Model request failed"
  }

  // Strip empty assistant shells with stopReason error/aborted so future turns never see broken transcript entries.
  const persistedMessages = nonSystem.filter((m, idx) => {
    if (idx < priorCount) return true
    if (m.role !== "assistant") return true
    const sr = typeof m.stopReason === "string" ? m.stopReason : null
    if ((sr === "error" || sr === "aborted") && !hasAssistantPayload(m)) {
      return false
    }
    return true
  })

  return { status, errorMessage, hasOutput, persistedMessages }
}

/** Read typed `connections` list from a conversation's `settings` blob. */
export function readConversationConnections(settings: Record<string, unknown> | null | undefined): OrchesConnection[] {
  const raw = (settings as OrchesConversationSettings | null | undefined)?.connections
  if (!Array.isArray(raw)) return []
  return raw.filter(
    (c): c is OrchesConnection =>
      Boolean(c && typeof c === "object" && typeof c.device_id === "string" && typeof c.session_id === "string")
  )
}

/** Upsert a device-session connection into a conversation's `settings` blob (idempotent on device_id + session_id). */
export function upsertConversationConnection(
  settings: Record<string, unknown> | null | undefined,
  next: Omit<OrchesConnection, "connected_at"> & { connected_at?: number }
): Record<string, unknown> {
  const existing = readConversationConnections(settings)
  const idx = existing.findIndex((c) => c.device_id === next.device_id && c.session_id === next.session_id)
  const updated: OrchesConnection[] =
    idx >= 0
      ? existing.map((c, i) =>
          i === idx
            ? {
                ...c,
                title: next.title ?? c.title,
              }
            : c
        )
      : [
          {
            device_id: next.device_id,
            session_id: next.session_id,
            title: next.title,
            created_by: next.created_by,
            connected_at: next.connected_at ?? Date.now(),
          },
          ...existing,
        ]
  return { ...(settings ?? {}), connections: updated }
}

/** Remove a device-session connection from a conversation's `settings` blob. */
export function removeConversationConnection(
  settings: Record<string, unknown> | null | undefined,
  deviceId: string,
  sessionId: string
): Record<string, unknown> {
  const filtered = readConversationConnections(settings).filter(
    (c) => !(c.device_id === deviceId && c.session_id === sessionId)
  )
  return { ...(settings ?? {}), connections: filtered }
}

/**
 * Convert Pi Agent messages + active live run state into a standard `TimelineState` for `<Thread>` and `<ApprovalDock>`.
 */
export function buildOrchesTimelineState(options: {
  messages: readonly Record<string, unknown>[]
  run?: OrchesLiveRunView | null
  labels?: OrchesTimelineLabels
}): TimelineState {
  const { run, labels } = options
  const running = Boolean(run?.running)
  const sourceBase = (running && run?.liveMessages ? run.liveMessages : options.messages).filter(
    (m) => m && m.role !== "system"
  )

  const combined: Array<{ msg: Record<string, unknown>; streaming: boolean }> = sourceBase.map((msg) => ({
    msg,
    streaming: false,
  }))
  if (running && run?.streamingMessage && run.streamingMessage.role === "assistant") {
    combined.push({ msg: run.streamingMessage, streaming: true })
  }

  // First pass: index tool results by toolCallId.
  const toolResults = new Map<string, { text: string; isError: boolean; toolName: string; timestamp: unknown }>()
  for (const { msg } of combined) {
    if (msg.role !== "toolResult") continue
    const toolCallId = typeof msg.toolCallId === "string" ? msg.toolCallId : ""
    if (!toolCallId) continue
    toolResults.set(toolCallId, {
      text: extractTextFromContent(msg.content),
      isError: Boolean(msg.isError),
      toolName: typeof msg.toolName === "string" ? msg.toolName : "tool",
      timestamp: msg.timestamp,
    })
  }

  const out: Message[] = []
  const matchedToolResultIds = new Set<string>()
  let seq = 0
  let currentTurnId = "turn-0"
  let derivedTailError: string | null = null

  for (let i = 0; i < combined.length; i++) {
    const { msg, streaming } = combined[i]!
    const createdAt = isoFromTimestamp(msg.timestamp)

    if (msg.role === "user") {
      const text = extractTextFromContent(msg.content)
      const id = `u-${i}`
      currentTurnId = id
      derivedTailError = null
      const userMsg: UserMessage = {
        id,
        seq: ++seq,
        done: true,
        role: "user",
        created_at: createdAt,
        rewindable: true,
        parts: [{ type: "text", text }],
      }
      out.push(userMsg)
      continue
    }

    if (msg.role === "assistant") {
      const stopReason = typeof msg.stopReason === "string" ? msg.stopReason : null
      const msgError =
        typeof msg.errorMessage === "string" && msg.errorMessage.trim() ? msg.errorMessage.trim() : null

      if (stopReason === "error" && !hasAssistantPayload(msg)) {
        derivedTailError = msgError ?? "Model request failed"
        continue
      }
      if (stopReason === "error" && msgError) {
        derivedTailError = msgError
      } else if (!streaming) {
        derivedTailError = null
      }

      const content = msg.content
      if (typeof content === "string") {
        if (content.trim() || streaming) {
          const item: AssistantMessage = {
            id: `a-${i}-text`,
            seq: ++seq,
            done: !streaming,
            role: "assistant",
            turn_id: currentTurnId,
            created_at: createdAt,
            ...(stopReason === "aborted" ? { interrupted: true as const } : {}),
            parts: [{ type: "text", text: content }],
          }
          out.push(item)
        }
        continue
      }

      if (!Array.isArray(content)) continue

      let lastEmittedAssistantIdx = -1
      for (let bIdx = 0; bIdx < content.length; bIdx++) {
        const rawBlock = content[bIdx]
        if (!rawBlock || typeof rawBlock !== "object") continue
        const block = rawBlock as Record<string, unknown>
        const isLastBlock = bIdx === content.length - 1

        if (block.type === "thinking" && typeof block.thinking === "string") {
          if (!block.thinking.trim() && !streaming) continue
          const item: AssistantMessage = {
            id: `a-${i}-think-${bIdx}`,
            seq: ++seq,
            done: !(streaming && isLastBlock),
            role: "assistant",
            turn_id: currentTurnId,
            created_at: createdAt,
            parts: [{ type: "thinking", text: block.thinking }],
          }
          out.push(item)
          lastEmittedAssistantIdx = out.length - 1
        } else if (block.type === "toolCall" && typeof block.name === "string") {
          const callId = typeof block.id === "string" && block.id ? block.id : `tc-${i}-${bIdx}`
          const result = toolResults.get(callId)
          if (result) matchedToolResultIds.add(callId)
          // Keep internal metadata calls (e.g. `set_conversation_title`) out of the visible step group.
          if (INTERNAL_HIDDEN_TOOLS.has(block.name)) continue

          const isPendingConfirm = run?.pendingConfirm?.id === callId
          const isExecuting = Boolean(run?.pendingToolCalls?.has(callId))
          let status: ToolStatus
          if (result) {
            status = result.isError ? "failed" : "completed"
          } else if (isPendingConfirm) {
            status = "pending"
          } else if (running || isExecuting) {
            status = "in_progress"
          } else if (stopReason === "aborted" || stopReason === "error") {
            status = "failed"
          } else {
            status = "completed"
          }

          const toolPart: ToolPart = {
            type: "tool",
            id: callId,
            title: block.name,
            kind: inferToolKind(block.name),
            status,
            ...buildOrchesToolExtras(block.name, block.arguments),
            ...(block.arguments !== undefined ? { input: block.arguments } : {}),
            ...(result ? { output: result.text } : {}),
          }
          const item: AssistantMessage = {
            id: `tc-${callId}`,
            seq: ++seq,
            done: status === "completed" || status === "failed",
            role: "assistant",
            turn_id: currentTurnId,
            created_at: createdAt,
            parts: [toolPart],
          }
          out.push(item)
          lastEmittedAssistantIdx = out.length - 1
        } else if (block.type === "text" && typeof block.text === "string") {
          if (!block.text.trim() && !streaming) continue
          const item: AssistantMessage = {
            id: `a-${i}-text-${bIdx}`,
            seq: ++seq,
            done: !(streaming && isLastBlock),
            role: "assistant",
            turn_id: currentTurnId,
            created_at: createdAt,
            parts: [{ type: "text", text: block.text }],
          }
          out.push(item)
          lastEmittedAssistantIdx = out.length - 1
        }
      }

      if (stopReason === "aborted" && lastEmittedAssistantIdx >= 0) {
        const last = out[lastEmittedAssistantIdx]
        if (last && last.role === "assistant") {
          out[lastEmittedAssistantIdx] = { ...last, interrupted: true }
        }
      }
      continue
    }

    // Defensive fallback: orphan toolResult with no matching toolCall block.
    if (msg.role === "toolResult") {
      const callId = typeof msg.toolCallId === "string" && msg.toolCallId ? msg.toolCallId : `tr-${i}`
      if (matchedToolResultIds.has(callId)) continue
      const toolName = typeof msg.toolName === "string" ? msg.toolName : "tool"
      if (INTERNAL_HIDDEN_TOOLS.has(toolName)) continue
      const text = extractTextFromContent(msg.content)
      const toolPart: ToolPart = {
        type: "tool",
        id: callId,
        title: toolName,
        kind: inferToolKind(toolName),
        status: msg.isError ? "failed" : "completed",
        output: text,
      }
      out.push({
        id: `tc-${callId}`,
        seq: ++seq,
        done: true,
        role: "assistant",
        turn_id: currentTurnId,
        created_at: createdAt,
        parts: [toolPart],
      })
    }
  }

  // Pending confirmation -> standard `PendingRequest` for `<ApprovalDock>`.
  const pending: PendingRequest[] = []
  const requests: Record<string, PendingRequest> = {}
  if (run?.pendingConfirm) {
    const confirm = run.pendingConfirm
    const req: PendingRequest = {
      request_id: confirm.id,
      message_id: `tc-${confirm.id}`,
      tool_call_id: confirm.id,
      title: confirm.name,
      blocking: true,
      options: [
        { id: "reject", name: labels?.deny ?? "Deny", kind: "reject_once" },
        { id: "allow", name: labels?.allow ?? "Allow", kind: "allow_once" },
      ],
    }
    pending.push(req)
    requests[req.request_id] = req

    // Ensure a matching tool part exists so ApprovalDock can display structured arguments.
    const hasToolPart = out.some(
      (m) => m.role === "assistant" && m.parts[0].type === "tool" && m.parts[0].id === confirm.id
    )
    if (!hasToolPart) {
      out.push({
        id: `tc-${confirm.id}`,
        seq: ++seq,
        done: false,
        role: "assistant",
        turn_id: currentTurnId,
        created_at: new Date().toISOString(),
        parts: [
          {
            type: "tool",
            id: confirm.id,
            title: confirm.name,
            kind: inferToolKind(confirm.name),
            status: "pending",
            input: confirm.args,
          },
        ],
      })
    }
  }

  const effectiveError = running ? null : (run?.error ?? derivedTailError)
  const control: Control = {
    state: running ? "running" : effectiveError ? "error" : "idle",
    ...(effectiveError ? { error: effectiveError } : {}),
    steer: "none",
    pending,
    queued: [],
    load: { state: "ready" },
  }

  return {
    session: null,
    messages: out,
    has_more: false,
    control,
    outgoing: [],
    requests,
    loadingOlder: false,
    epoch: 0,
  }
}
