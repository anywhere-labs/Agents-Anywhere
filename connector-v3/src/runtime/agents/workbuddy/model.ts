/**
 * Pure domain projection between WorkBuddy's `wb:*` remote protocol payloads and AAP v0.1 types.
 */

import crypto from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

import {
  AapError,
  cap,
  type ChecklistEntry,
  type ContentPart,
  type FormField,
  type Interaction,
  type InteractionAction,
  type QueuedMessage,
  type SessionCapabilities,
  type TimelineItem,
  type ToolItem,
  type Turn,
} from "@anywhere-labs/aap";

import { readLocalAttachmentBytes } from "./channel.js";
import type { LocalToolDetail } from "./local-jsonl.js";

export type RawRow = Record<string, unknown> & { id: string };

const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_PROMPT_TEXT_BYTES = 65_536;

export function asObj(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function asStr(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function sha256Hex(...parts: string[]): string {
  return crypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export function cleanLabel(value: string, maxLen = 220): string {
  return value.replace(/[\u0000-\u001f\u007f]/gu, " ").trim().slice(0, maxLen);
}

export function isAbsolutePathValue(value: unknown): value is string {
  return (
    typeof value === "string" &&
    !value.includes("\0") &&
    /^(?:\/|[a-zA-Z]:[\\/]|\\\\[^\\]+\\[^\\]+)/u.test(value)
  );
}

export function toIsoTimestamp(value: unknown, fallback = "1970-01-01T00:00:00.000Z"): string {
  const numeric =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^\d+$/u.test(value)
        ? Number(value)
        : Date.parse(asStr(value));
  const ms = numeric > 0 && numeric < 100_000_000_000 ? numeric * 1_000 : numeric;
  const date = new Date(ms);
  return Number.isFinite(date.valueOf()) ? date.toISOString() : fallback;
}

export function isActiveWorkBuddyState(value: unknown): boolean {
  return [
    "running",
    "pending",
    "working",
    "queued",
    "processing",
    "generating",
    "streaming",
    "waiting",
    "requires_action",
    "waiting_interaction",
    "waiting_approval",
  ].includes(asStr(value).toLowerCase());
}

export function isWaitingWorkBuddyState(value: unknown): boolean {
  return ["pending", "waiting", "requires_action", "waiting_interaction", "waiting_approval"].includes(
    asStr(value).toLowerCase(),
  );
}

export function isIdleWorkBuddyState(value: unknown): boolean {
  return [
    "idle",
    "completed",
    "finished",
    "canceled",
    "cancelled",
    "failed",
    "error",
    "interrupted",
    "done",
    "success",
    "stopped",
    "ready",
    "",
  ].includes(asStr(value).toLowerCase());
}

export function isOrdinaryLocalConversation(row: Record<string, unknown>): boolean {
  const space = asObj(row.space);
  return (
    typeof row.id === "string" &&
    row.id.trim() !== "" &&
    row.lifecycle !== "archived" &&
    row.transport !== "cloud" &&
    row.kind !== "assistant" &&
    space.type !== "assistant" &&
    !row.projectId &&
    !row.isBackgroundAutomation
  );
}

export function extractConversationCwd(row: Record<string, unknown>): string | undefined {
  const space = asObj(row.space);
  for (const candidate of [space.cwd, space.path, row.cwd, space.name]) {
    if (isAbsolutePathValue(candidate)) return candidate;
  }
  return undefined;
}

export function extractRowList(raw: unknown): Record<string, unknown>[] {
  const rec = asObj(raw);
  const candidates = [
    raw,
    rec.items,
    rec.list,
    rec.models,
    rec.experts,
    rec.workspaces,
    rec.skills,
    rec.connectors,
    rec.automations,
    rec.manifests,
  ];
  for (const c of candidates) {
    if (Array.isArray(c)) {
      return c.map(asObj);
    }
  }
  return [];
}

export function normalizeRow(raw: unknown): RawRow {
  const rec = asObj(raw);
  const id = asStr(rec.id).trim();
  if (!id) {
    throw new AapError("internal", "WorkBuddy returned an item without an id.");
  }
  return { ...rec, id };
}

export function buildWorkBuddyCapabilities(options: {
  running: boolean;
  waitingInteraction: boolean;
  canStop: boolean;
  supportsImages: boolean;
}): SessionCapabilities {
  const { running, waitingInteraction, canStop, supportsImages } = options;
  return {
    send: cap(true, true),
    interrupt: cap(true, canStop && (running || waitingInteraction)),
    steer: cap(true, running && !waitingInteraction),
    queue: cap(true, true),
    rename: cap(true),
    delete: cap(true),
    fork: cap(true),
    rewind: cap(false, false, "WorkBuddy remote protocol does not support conversation rewind"),
    set_selections: cap(true, !running && !waitingInteraction, running ? "busy" : undefined),
    run_command: cap(true),
    input_file: cap(true),
    input_audio: cap(false),
    input_image: cap(supportsImages, supportsImages),
  };
}

export function extractContentBlocks(value: unknown, depth = 0): Record<string, unknown>[] {
  if (typeof value === "string") return value ? [{ type: "text", text: value }] : [];
  if (Array.isArray(value)) {
    return value.map((item) => (typeof item === "string" ? { type: "text", text: item } : asObj(item)));
  }
  const rec = asObj(value);
  if (depth < 4 && rec.content !== undefined) {
    return extractContentBlocks(rec.content, depth + 1);
  }
  return [];
}

export function extractPlainText(value: unknown): string {
  return extractContentBlocks(value)
    .filter((b) => {
      const t = asStr(b.type);
      return t === "text" || t === "input_text" || t === "output_text";
    })
    .map((b) => asStr(b.text))
    .join("");
}

function classifyToolKind(name: string): ToolItem["kind"] {
  const lower = name.toLowerCase();
  if (["read", "read_file", "view_file", "cat"].includes(lower)) return "read";
  if (["edit", "multiedit", "replace_file_content", "str_replace"].includes(lower)) return "edit";
  if (["write", "write_file", "create_file"].includes(lower)) return "write";
  if (["delete", "delete_file", "remove"].includes(lower)) return "delete";
  if (["bash", "shell", "terminal", "execute", "run_command"].includes(lower)) return "execute";
  if (["grep", "glob", "search", "websearch", "find_by_name"].includes(lower)) return "search";
  if (["webfetch", "fetch", "http_fetch"].includes(lower)) return "fetch";
  if (lower.startsWith("mcp__") || lower.includes(":")) return "mcp";
  return "other";
}

function mapToolStatus(value: unknown, turnStatus: Turn["status"]): ToolItem["status"] {
  const s = asStr(value).toLowerCase();
  if (["success", "succeeded", "completed", "done", "finished"].includes(s)) return "completed";
  if (["failed", "error", "cancelled", "canceled", "interrupted", "rejected"].includes(s)) return "failed";
  if (["pending", "queued"].includes(s)) return "pending";
  if (["running", "in_progress", "working", "executing"].includes(s)) return "in_progress";
  return turnStatus === "running" ? "in_progress" : turnStatus === "error" ? "failed" : "completed";
}

export function turnIdFor(sessionId: string, nativeRequestId: string): string {
  return `r_${sha256Hex(sessionId, nativeRequestId).slice(0, 36)}`;
}

function extractUserParts(userMessage: unknown): ContentPart[] {
  const parts: ContentPart[] = [];
  for (const block of extractContentBlocks(userMessage)) {
    const t = asStr(block.type);
    if (t === "text" || t === "input_text") {
      const txt = asStr(block.text);
      if (txt) parts.push({ type: "text", text: txt });
    } else if (t === "image") {
      const uri = asStr(block.uri) || asStr(block.previewUri);
      const mime = asStr(block.mimeType) || "image/png";
      const meta = asObj(block._meta);
      const name = asStr(meta.filename) || asStr(meta.fileName) || "image";
      if (uri) {
        parts.push({ type: "attachment", path: uri, media_type: mime, name });
      }
    } else if (t === "resource_link") {
      const uri = asStr(block.uri);
      const name = asStr(block.name) || asStr(block.title) || uri;
      if (uri) {
        parts.push({ type: "file_ref", path: uri.replace(/^file:\/\//u, ""), label: name });
      }
    }
  }
  return parts;
}

export function mapRequestToTurn(options: {
  sessionId: string;
  request: RawRow;
  seq: number;
  fallbackIso: string;
  clientMsgId?: string | undefined;
  localTools?: Map<string, LocalToolDetail> | undefined;
}): Turn {
  const { sessionId, request, seq, fallbackIso, clientMsgId, localTools } = options;
  const id = turnIdFor(sessionId, request.id);
  const items: TimelineItem[] = [];

  const userParts = extractUserParts(request.userMessage);
  if (userParts.length > 0) {
    items.push({
      type: "user",
      id: `${id}_u`,
      seq: 0,
      parts: userParts,
      ...(clientMsgId ? { client_msg_id: clientMsgId } : {}),
    });
  }

  const state = asStr(request.state).toLowerCase();
  const status: Turn["status"] = isActiveWorkBuddyState(state)
    ? "running"
    : ["cancelled", "canceled", "interrupted", "stopped"].includes(state)
      ? "interrupted"
      : ["failed", "error"].includes(state)
        ? "error"
        : isIdleWorkBuddyState(state)
          ? "completed"
          : "error";

  let nextItemSeq = 1;
  const toolIndexByKey = new Map<string, number>();
  let thinkingIdx = 0;
  let answerText = "";

  for (const block of extractContentBlocks(request.assistantMessage)) {
    const bType = asStr(block.type).toLowerCase();
    if (bType === "reasoning" || bType === "thinking" || bType === "thought") {
      const text = asStr(block.text) || asStr(block.thinking) || asStr(block.content);
      if (text.trim()) {
        thinkingIdx += 1;
        items.push({
          type: "thinking",
          id: `${id}_th_${thinkingIdx}`,
          seq: nextItemSeq++,
          text,
        });
      }
      continue;
    }

    if (bType === "text" || bType === "output_text") {
      const text = asStr(block.text);
      if (text) answerText += text;
      continue;
    }

    if (
      bType === "tool" ||
      bType === "tool_call" ||
      bType === "tool_use" ||
      block.toolName ||
      block.toolCallId ||
      /tool|function/iu.test(bType)
    ) {
      const callId = asStr(block.toolCallId) || asStr(block.callId) || asStr(block.id);
      const localDetail = callId && localTools ? localTools.get(callId) : undefined;
      const meta = asObj(block._meta);
      const fn = asObj(block.function);
      const rawName =
        asStr(block.toolName) ||
        asStr(block.name) ||
        asStr(fn.name) ||
        asStr(meta["codebuddy.ai/toolName"]) ||
        localDetail?.name ||
        "Tool";
      const title = cleanLabel(rawName, 150) || "Tool";
      const toolKey = callId || `anon_${nextItemSeq}`;
      const existingPos = callId ? toolIndexByKey.get(callId) : undefined;
      const prev = existingPos !== undefined ? items[existingPos] : undefined;
      const itemSeq = prev?.seq ?? nextItemSeq++;
      const toolId = `${id}_t_${callId ? sha256Hex(callId).slice(0, 20) : itemSeq}`;

      const remoteSummary =
        typeof block.summary === "string" && block.summary.trim()
          ? block.summary.trim()
          : typeof block.summary === "object" && block.summary !== null
            ? block.summary
            : undefined;

      const input = block.input ?? block.rawInput ?? localDetail?.input ?? (remoteSummary ? { summary: remoteSummary } : undefined);
      const output = block.output ?? block.rawOutput ?? localDetail?.output;
      const toolStatus = mapToolStatus(block.status ?? block.state ?? localDetail?.status, status);

      const toolItem: ToolItem = {
        type: "tool",
        id: toolId,
        seq: itemSeq,
        title,
        kind: classifyToolKind(title),
        status: toolStatus,
        ...(input !== undefined ? { input } : {}),
        ...(output !== undefined ? { output } : {}),
        ...(remoteSummary !== undefined ? { ext: { "workbuddy/summary": remoteSummary } } : {}),
      };

      if (existingPos !== undefined) {
        items[existingPos] = toolItem;
      } else {
        if (callId) toolIndexByKey.set(toolKey, items.length);
        items.push(toolItem);
      }
    }
  }

  if (answerText) {
    items.push({
      type: "message",
      id: `${id}_a`,
      seq: Math.max(nextItemSeq, 1_000),
      parts: [{ type: "text", text: answerText }],
    });
  }

  if (items.length === 0) {
    items.push({
      type: "notice",
      id: `${id}_empty`,
      seq: 1_001,
      kind: "workbuddy",
      title: status === "running" ? "正在等待 WorkBuddy 回复…" : "这轮任务暂无可展示内容",
    });
  }

  const endedAt = toIsoTimestamp(request.finishTimestamp ?? request.completedAt, "");
  return {
    id,
    stable_id: id,
    seq,
    status,
    started_at: toIsoTimestamp(request.timestamp, fallbackIso),
    ...(endedAt ? { ended_at: endedAt } : {}),
    items,
  };
}

/**
 * Applies a live `wb:conversation:requestUpdate` chunk onto an existing or newly started Turn.
 * Returns the updated Turn if anything changed, or `null` if the chunk carried no visible delta.
 */
export function applyStreamChunkToTurn(
  turn: Turn,
  chunk: Record<string, unknown>,
): Turn | null {
  const update = asObj(chunk.update ?? chunk);
  const kind = asStr(update.sessionUpdate ?? chunk.sessionUpdate ?? update.type).toLowerCase();
  const content = asObj(update.content);
  const deltaText =
    asStr(content.text) ||
    asStr(update.text) ||
    asStr(update.delta) ||
    (typeof update.content === "string" ? update.content : "");

  const items = [...turn.items];
  const findOrAppendSeq = () => items.reduce((max, item) => Math.max(max, item.seq), 0) + 1;

  if (
    kind === "agent_thought_chunk" ||
    kind === "thought_chunk" ||
    kind === "reasoning_chunk" ||
    kind === "reasoning" ||
    kind === "thinking"
  ) {
    if (!deltaText) return null;
    const thinkingId = `${turn.id}_th_stream`;
    const idx = items.findIndex((i) => i.id === thinkingId && i.type === "thinking");
    if (idx >= 0) {
      const existing = items[idx] as Extract<TimelineItem, { type: "thinking" }>;
      items[idx] = { ...existing, text: existing.text + deltaText };
    } else {
      items.push({
        type: "thinking",
        id: thinkingId,
        seq: findOrAppendSeq(),
        text: deltaText,
      });
    }
    return { ...turn, status: "running", items };
  }

  if (
    kind === "agent_message_chunk" ||
    kind === "message_chunk" ||
    kind === "text_chunk" ||
    kind === "text" ||
    kind === "output_text"
  ) {
    if (!deltaText) return null;
    const msgId = `${turn.id}_a`;
    const idx = items.findIndex((i) => i.id === msgId && i.type === "message");
    if (idx >= 0) {
      const existing = items[idx] as Extract<TimelineItem, { type: "message" }>;
      const prevText = existing.parts[0]?.type === "text" ? existing.parts[0].text : "";
      items[idx] = { ...existing, parts: [{ type: "text", text: prevText + deltaText }] };
    } else {
      items.push({
        type: "message",
        id: msgId,
        seq: Math.max(findOrAppendSeq(), 1_000),
        parts: [{ type: "text", text: deltaText }],
      });
    }
    return { ...turn, status: "running", items };
  }

  if (kind === "tool_call" || kind === "tool_call_update") {
    const callId = asStr(update.toolCallId) || asStr(update.id);
    if (!callId) return null;
    const toolId = `${turn.id}_t_${sha256Hex(callId).slice(0, 20)}`;
    const idx = items.findIndex((i) => i.id === toolId && i.type === "tool");
    const prev = idx >= 0 ? (items[idx] as ToolItem) : undefined;
    const meta = asObj(update._meta);
    const title = cleanLabel(
      asStr(update.title) || asStr(update.toolName) || asStr(update.name) || asStr(meta["codebuddy.ai/toolName"]) || prev?.title || "Tool",
      150,
    );
    const summary =
      typeof update.summary === "string" && update.summary.trim()
        ? update.summary.trim()
        : typeof update.summary === "object" && update.summary !== null
          ? update.summary
          : undefined;
    const nextTool: ToolItem = {
      type: "tool",
      id: toolId,
      seq: prev?.seq ?? findOrAppendSeq(),
      title,
      kind: classifyToolKind(title),
      status: mapToolStatus(update.status ?? update.state, "running"),
      ...(prev?.input !== undefined ? { input: prev.input } : summary !== undefined ? { input: { summary } } : {}),
      ...(prev?.output !== undefined ? { output: prev.output } : {}),
      ...(summary !== undefined ? { ext: { ...(prev?.ext ?? {}), "workbuddy/summary": summary } } : prev?.ext ? { ext: prev.ext } : {}),
    };
    if (idx >= 0) items[idx] = nextTool;
    else items.push(nextTool);
    return { ...turn, status: "running", items };
  }

  return null;
}

export interface MappedPendingInteraction {
  interaction: Interaction;
  pendingId: string;
  desktopOnly: boolean;
  isQuestionForm: boolean;
}

/**
 * Converts WorkBuddy `wb:conversations:getPendingInfo` output into an AAP `Interaction`.
 * Supports both permission approvals (buttons) and interactive multi-question prompts (`AskUserQuestion` form).
 */
export function mapPendingToInteraction(rawPending: unknown): MappedPendingInteraction | null {
  if (!rawPending || typeof rawPending !== "object" || Array.isArray(rawPending)) return null;
  const p = rawPending as Record<string, unknown>;
  const pendingId = asStr(p.id) || asStr(p.pendingId) || asStr(p.requestId);
  if (!pendingId) return null;

  const metadata = asObj(p.metadata);
  const pluginRec = asObj(metadata.pluginRecommendation);
  const desktopOnly = p.inputType === "plugin_recommendation" || pluginRec.operation === "reconnect";

  const toolName = asStr(p.toolName);
  const category = asStr(p.category);
  const createdAt = toIsoTimestamp(p.createdAt ?? p.timestamp ?? Date.now(), new Date().toISOString());
  const title =
    cleanLabel(asStr(p.title) || asStr(p.message) || asStr(p.prompt) || (toolName ? `WorkBuddy 请求确认：${toolName}` : "WorkBuddy 等待确认"), 180);
  const summary = cleanLabel(asStr(p.description) || asStr(p.reason) || asStr(p.summary), 500) || undefined;

  if (desktopOnly) {
    return {
      pendingId,
      desktopOnly: true,
      isQuestionForm: false,
      interaction: {
        id: `wb_pending_${pendingId}`,
        role: "notice",
        blocking: true,
        title: title || "需要在 WorkBuddy 桌面端完成连接器授权",
        summary: summary ?? "此插件/连接器授权仅支持在 WorkBuddy 桌面端完成。",
        actions: [],
        created_at: createdAt,
        ext: { "workbuddy/pending_id": pendingId, "workbuddy/desktop_only": true },
      },
    };
  }

  // Interactive user question (`AskUserQuestion` or payload with `questions` array).
  const rawQuestions = Array.isArray(p.questions)
    ? p.questions
    : Array.isArray(metadata.questions)
      ? metadata.questions
      : null;

  if (rawQuestions && rawQuestions.length > 0) {
    const fields: FormField[] = [];
    for (let i = 0; i < rawQuestions.length; i += 1) {
      const q = asObj(rawQuestions[i]);
      const fieldId = asStr(q.id) || asStr(q.header) || `q_${i}`;
      const label = cleanLabel(asStr(q.question) || asStr(q.title) || asStr(q.label) || `问题 ${i + 1}`, 220);
      const description = cleanLabel(asStr(q.description) || asStr(q.header), 220) || undefined;
      const rawOpts = Array.isArray(q.options) ? q.options : [];
      const multiSelect = q.multiSelect === true || q.multi_select === true;

      if (rawOpts.length > 0) {
        const options = rawOpts
          .map((opt, idx) => {
            const o = asObj(opt);
            const optLabel = cleanLabel(asStr(o.label) || asStr(o.title) || asStr(opt) || `选项 ${idx + 1}`, 120);
            const optVal = asStr(o.value) || optLabel;
            const optDesc = cleanLabel(asStr(o.description), 200) || undefined;
            return { value: optVal, label: optLabel, ...(optDesc ? { description: optDesc } : {}) };
          })
          .filter((o) => o.value !== "");
        if (options.length > 0) {
          fields.push({
            id: fieldId,
            label,
            ...(description ? { description } : {}),
            required: q.required !== false,
            input: multiSelect
              ? { type: "multi_select", options }
              : { type: "single_select", options, allow_custom: q.allowCustom !== false },
          });
          continue;
        }
      }
      fields.push({
        id: fieldId,
        label,
        ...(description ? { description } : {}),
        required: q.required !== false,
        input: { type: "text", ...(cleanLabel(asStr(q.placeholder), 120) ? { placeholder: cleanLabel(asStr(q.placeholder), 120) } : {}) },
      });
    }

    const actions: InteractionAction[] = [
      { id: "submit_answers", kind: "form", label: "提交回答", fields, submit_label: "提交" },
      { id: "reject", kind: "button", label: "取消", tone: "danger" },
    ];

    return {
      pendingId,
      desktopOnly: false,
      isQuestionForm: true,
      interaction: {
        id: `wb_pending_${pendingId}`,
        role: "question",
        blocking: true,
        title,
        ...(summary ? { summary } : {}),
        actions,
        created_at: createdAt,
        ext: { "workbuddy/pending_id": pendingId, "workbuddy/category": category, "workbuddy/tool": toolName },
      },
    };
  }

  // Permission / approval dialog with discrete button options.
  const rawOptions = Array.isArray(p.options) ? p.options : [];
  const actions: InteractionAction[] = [];
  for (const item of rawOptions) {
    const o = asObj(item);
    const optId = asStr(o.optionId) || asStr(o.id) || asStr(o.value);
    const optLabel = cleanLabel(asStr(o.label) || asStr(o.name) || asStr(o.title) || optId, 80);
    if (!optId || !optLabel) continue;
    const lower = optId.toLowerCase();
    const tone: "success" | "danger" | "warning" | "default" =
      lower.includes("reject") || lower.includes("deny") || lower.includes("cancel")
        ? "danger"
        : lower.includes("always")
          ? "warning"
          : lower.includes("allow") || lower.includes("approve")
            ? "success"
            : "default";
    actions.push({ id: optId, kind: "button", label: optLabel, tone });
  }

  if (actions.length === 0) {
    actions.push(
      { id: "allow", kind: "button", label: "允许", tone: "success" },
      { id: "allow_always", kind: "button", label: "始终允许", tone: "warning" },
      { id: "reject", kind: "button", label: "拒绝", tone: "danger" },
    );
  }

  return {
    pendingId,
    desktopOnly: false,
    isQuestionForm: false,
    interaction: {
      id: `wb_pending_${pendingId}`,
      role: "approval",
      blocking: true,
      title,
      ...(summary ? { summary } : {}),
      actions,
      created_at: createdAt,
      ext: { "workbuddy/pending_id": pendingId, "workbuddy/category": category, "workbuddy/tool": toolName },
    },
  };
}

export function mapPlanToChecklist(payload: unknown): ChecklistEntry[] {
  const rec = asObj(payload);
  const rawEntries = Array.isArray(rec.entries)
    ? rec.entries
    : Array.isArray(rec.plan)
      ? rec.plan
      : Array.isArray(rec.items)
        ? rec.items
        : Array.isArray(asObj(rec.plan).entries)
          ? (asObj(rec.plan).entries as unknown[])
          : [];

  const entries: ChecklistEntry[] = [];
  for (let i = 0; i < rawEntries.length; i += 1) {
    const item = asObj(rawEntries[i]);
    const text = cleanLabel(asStr(item.content) || asStr(item.text) || asStr(item.title), 240);
    if (!text) continue;
    const rawStatus = asStr(item.status).toLowerCase();
    const status: ChecklistEntry["status"] =
      rawStatus === "completed" || rawStatus === "done"
        ? "completed"
        : rawStatus === "in_progress" || rawStatus === "running" || rawStatus === "active"
          ? "in_progress"
          : rawStatus === "failed" || rawStatus === "error"
            ? "failed"
            : rawStatus === "skipped" || rawStatus === "cancelled"
              ? "skipped"
              : "pending";
    entries.push({
      id: asStr(item.id) || `plan_${i + 1}`,
      text,
      status,
    });
  }
  return entries;
}

export function mapQueueItemsToQueuedMessages(raw: unknown): QueuedMessage[] {
  if (!Array.isArray(raw)) return [];
  const out: QueuedMessage[] = [];
  for (const entry of raw) {
    const rec = asObj(entry);
    const id = asStr(rec.id).trim();
    if (!id) continue;
    const parts = extractUserParts(rec.content ?? rec.text ?? rec.prompt);
    const fallbackText = asStr(rec.text) || asStr(rec.summary);
    if (parts.length === 0 && fallbackText) {
      parts.push({ type: "text", text: fallbackText });
    }
    if (parts.length === 0) continue;
    out.push({
      id,
      parts,
      created_at: toIsoTimestamp(rec.createdAt ?? rec.timestamp ?? Date.now()),
    });
  }
  return out;
}

function guessImageMime(filePath: string): string | null {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".gif") return "image/gif";
  return null;
}

/**
 * Converts AAP `ContentPart[]` into WorkBuddy `wb:conversations:sendPrompt` content blocks.
 * Supports text, code snippets, local image attachments (base64 inline), and file references (`resource_link`).
 */
export async function convertContentPartsToWorkBuddyBlocks(
  parts: readonly ContentPart[],
): Promise<Array<Record<string, unknown>>> {
  const blocks: Array<Record<string, unknown>> = [];
  let textBytes = 0;

  for (const part of parts) {
    if (part.type === "text") {
      if (!part.text) continue;
      textBytes += Buffer.byteLength(part.text, "utf8");
      blocks.push({ type: "text", text: part.text });
      continue;
    }

    if (part.type === "snippet") {
      const fenced = part.language
        ? `\`\`\`${part.language}\n${part.text}\n\`\`\``
        : part.text;
      const body = part.source_path ? `${part.source_path}\n${fenced}` : fenced;
      textBytes += Buffer.byteLength(body, "utf8");
      blocks.push({ type: "text", text: body });
      continue;
    }

    if (part.type === "file_ref") {
      const uri = /^https?:\/\//iu.test(part.path) || part.path.startsWith("file://")
        ? part.path
        : pathToFileURL(path.resolve(part.path)).href;
      const name = part.label || path.basename(part.path);
      blocks.push({
        type: "resource_link",
        uri,
        name,
        title: name,
      });
      continue;
    }

    if (part.type === "attachment") {
      const mime = part.media_type?.toLowerCase() || guessImageMime(part.path) || "application/octet-stream";
      if (mime.startsWith("image/")) {
        if (/^https?:\/\//iu.test(part.path)) {
          blocks.push({ type: "image", uri: part.path, mimeType: mime });
        } else {
          const bytes = await readLocalAttachmentBytes(part.path, MAX_INLINE_IMAGE_BYTES);
          const filename = part.name || path.basename(part.path);
          blocks.push({
            type: "image",
            data: bytes.toString("base64"),
            mimeType: mime,
            _meta: {
              displayAsPhrase: true,
              mentionType: "file",
              type: "file",
              icon: "file",
              filename,
            },
          });
        }
      } else {
        const uri = /^https?:\/\//iu.test(part.path) || part.path.startsWith("file://")
          ? part.path
          : pathToFileURL(path.resolve(part.path)).href;
        const name = part.name || path.basename(part.path);
        blocks.push({
          type: "resource_link",
          uri,
          name,
          title: name,
          mimeType: mime,
        });
      }
    }
  }

  if (blocks.length === 0) {
    throw new AapError("invalid_argument", "Message content cannot be empty.");
  }
  if (textBytes > MAX_PROMPT_TEXT_BYTES) {
    throw new AapError("payload_too_large", "Text message exceeds WorkBuddy 64 KiB limit.");
  }
  return blocks;
}

export interface HistoryPage {
  records: RawRow[];
  hasOlder: boolean;
}

export function parseHistoryPage(raw: unknown): HistoryPage {
  const rec = asObj(raw);
  const rawItems = extractRowList(rec);
  const unique = new Map<string, RawRow>();
  for (const item of rawItems) {
    const id = asStr(item.id).trim();
    if (!id) continue;
    unique.set(id, { ...item, id });
  }
  const records = [...unique.values()];
  // WorkBuddy 5.12.3 may report `total: 0, hasOlder: true` on a brand new empty task.
  if (records.length === 0 && rec.total === 0) {
    return { records: [], hasOlder: false };
  }
  if (records.every((r) => typeof r.requestSeq === "number" && Number.isSafeInteger(r.requestSeq))) {
    records.sort((a, b) => Number(a.requestSeq) - Number(b.requestSeq));
  } else if (records.every((r) => r.timestamp !== undefined)) {
    records.sort((a, b) => toIsoTimestamp(a.timestamp).localeCompare(toIsoTimestamp(b.timestamp)));
  }
  return { records, hasOlder: Boolean(rec.hasOlder) };
}

/**
 * Maintains stable monotonic `turn.seq` numbers across prepended older pages, detects history
 * divergence, and serves tail polls in O(|page|) time via an incremental `id -> seq` index.
 */
export class WorkBuddyTimelineStore {
  records: RawRow[] = [];
  hasOlder = false;
  baseSeq = 1_000_000_000;
  readonly sessionId: string;
  /** Maps `record.id -> absolute seq (= baseSeq + index)` so prepends never re-index existing items. */
  private readonly seqById = new Map<string, number>();

  constructor(sessionId: string) {
    this.sessionId = sessionId;
  }

  get latest(): RawRow | undefined {
    return this.records.at(-1);
  }

  private indexOf(id: string): number | undefined {
    const seq = this.seqById.get(id);
    if (seq === undefined) return undefined;
    const idx = seq - this.baseSeq;
    return idx >= 0 && idx < this.records.length && this.records[idx]?.id === id ? idx : undefined;
  }

  private resetRecords(next: readonly RawRow[], hasOlder: boolean): void {
    this.baseSeq = 1_000_000_000;
    this.records = [...next];
    this.seqById.clear();
    for (let i = 0; i < this.records.length; i += 1) {
      this.seqById.set(this.records[i]!.id, this.baseSeq + i);
    }
    this.hasOlder = hasOlder;
  }

  merge(page: HistoryPage, older: boolean): { reset: boolean; dirty: RawRow[] } {
    const next = page.records;

    if (older) {
      const prepended: RawRow[] = [];
      const seenPrepended = new Set<string>();
      for (const r of next) {
        if (this.indexOf(r.id) !== undefined || seenPrepended.has(r.id)) continue;
        seenPrepended.add(r.id);
        prepended.push(r);
      }
      if (prepended.length === 0) {
        this.hasOlder = false;
        return { reset: false, dirty: [] };
      }
      if (prepended.length >= this.baseSeq) {
        throw new AapError("internal", "WorkBuddy timeline sequence underflow.");
      }
      this.baseSeq -= prepended.length;
      for (let i = 0; i < prepended.length; i += 1) {
        this.seqById.set(prepended[i]!.id, this.baseSeq + i);
      }
      this.records = [...prepended, ...this.records];
      this.hasOlder = page.hasOlder;
      return { reset: false, dirty: prepended };
    }

    if (next.length === 0) {
      if (this.records.length === 0) {
        this.hasOlder = false;
      }
      return { reset: false, dirty: [] };
    }

    if (this.records.length === 0) {
      this.records = [...next];
      this.seqById.clear();
      for (let i = 0; i < this.records.length; i += 1) {
        this.seqById.set(this.records[i]!.id, this.baseSeq + i);
      }
      this.hasOlder = page.hasOlder;
      return { reset: false, dirty: [...this.records] };
    }

    let firstOverlapIdx = -1;
    let overlapCount = 0;
    for (let i = 0; i < next.length; i += 1) {
      const existingIdx = this.indexOf(next[i]!.id);
      if (existingIdx !== undefined) {
        if (firstOverlapIdx === -1) firstOverlapIdx = existingIdx;
        overlapCount += 1;
      }
    }

    const from = firstOverlapIdx >= 0 ? firstOverlapIdx : 0;
    let diverged =
      overlapCount === 0 ||
      (from > 0 && !page.hasOlder) ||
      from + overlapCount !== this.records.length;

    if (!diverged) {
      for (let i = 0; i < overlapCount; i += 1) {
        if (this.records[from + i]?.id !== next[i]?.id) {
          diverged = true;
          break;
        }
      }
    }

    if (diverged) {
      this.resetRecords(next, page.hasOlder);
      return { reset: true, dirty: [...this.records] };
    }

    const dirty: RawRow[] = [];
    for (let i = 0; i < overlapCount; i += 1) {
      const incoming = next[i]!;
      const existing = this.records[from + i];
      if (!isDeepStrictEqual(incoming, existing)) {
        this.records[from + i] = incoming;
        dirty.push(incoming);
      }
    }
    for (let i = overlapCount; i < next.length; i += 1) {
      const incoming = next[i]!;
      const idx = this.records.length;
      this.records.push(incoming);
      this.seqById.set(incoming.id, this.baseSeq + idx);
      dirty.push(incoming);
    }

    if (from === 0) this.hasOlder = page.hasOlder;
    return { reset: false, dirty };
  }

  /**
   * Trims older loaded records down to the newest `maxRecords` tail items while preserving
   * absolute `seq` numbers and marking `hasOlder = true` so later pagination resumes cleanly.
   */
  trimToTail(maxRecords: number): string[] {
    const keep = Math.max(1, Math.floor(maxRecords));
    if (this.records.length <= keep) return [];
    const dropCount = this.records.length - keep;
    const droppedIds: string[] = [];
    for (let i = 0; i < dropCount; i += 1) {
      const rec = this.records[i]!;
      droppedIds.push(rec.id);
      this.seqById.delete(rec.id);
    }
    this.records = this.records.slice(dropCount);
    this.baseSeq += dropCount;
    this.hasOlder = true;
    return droppedIds;
  }

  seqOf(nativeRequestId: string): number {
    const idx = this.indexOf(nativeRequestId);
    return idx !== undefined ? this.baseSeq + idx : this.baseSeq + this.records.length;
  }

  projectDirty(
    dirty: readonly RawRow[],
    fallbackIso: string,
    clientMsgIds: ReadonlyMap<string, string>,
    localTools?: Map<string, LocalToolDetail>,
  ): Turn[] {
    if (dirty.length === 0) return [];
    const ordered: Array<{ idx: number; rec: RawRow }> = [];
    const seen = new Set<string>();
    for (const item of dirty) {
      if (seen.has(item.id)) continue;
      const idx = this.indexOf(item.id);
      if (idx === undefined) continue;
      seen.add(item.id);
      ordered.push({ idx, rec: this.records[idx]! });
    }
    ordered.sort((a, b) => a.idx - b.idx);
    const turns: Turn[] = [];
    for (const { idx, rec } of ordered) {
      turns.push(
        mapRequestToTurn({
          sessionId: this.sessionId,
          request: rec,
          seq: this.baseSeq + idx,
          fallbackIso,
          clientMsgId: clientMsgIds.get(rec.id),
          localTools,
        }),
      );
    }
    return turns;
  }
}
