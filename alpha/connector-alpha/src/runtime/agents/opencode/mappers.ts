/**
 * Pure mappers between OpenCode V2 wire payloads and AAP v0.1 domain types.
 */

import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  AapError,
  cap,
  type Command,
  type ContentPart,
  type FormField,
  type Interaction,
  type InteractionAction,
  type QueuedMessage,
  type Selection,
  type SelectionOption,
  type SelectionValue,
  type Session,
  type SessionAction,
  type SessionCapabilities,
  type TimelineItem,
  type ToolItem,
  type UsageSummary,
} from "@anywhere-labs/aap";

import {
  asArr,
  asNum,
  asStr,
  isRecord,
  type OcAgentInfo,
  type OcCommandInfo,
  type OcFormField,
  type OcFormInfo,
  type OcFormOption,
  type OcInboxItem,
  type OcMessage,
  type OcModelInfo,
  type OcModelRef,
  type OcPermissionRequest,
  type OcSessionInfo,
} from "./types.js";

export const NO_VARIANT = "__default__";
export const BASE_TURN_SEQ = 1_000_000_000;

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const NOTICE_TYPES = new Set([
  "synthetic",
  "system",
  "skill",
  "agent-switched",
  "model-switched",
  "location-switched",
  "compaction",
]);

export function cleanText(value: string, maxLen: number): string {
  return value.replace(/[\u0000-\u001f\u007f]/gu, " ").trim().slice(0, maxLen);
}

export function truncateText(value: string, maxLen: number): string {
  return value.length > maxLen ? value.slice(0, maxLen) : value;
}

function isoFromMillis(value: unknown): string {
  const ms = asNum(value);
  if (ms === undefined || ms < 0) return new Date(0).toISOString();
  const date = new Date(ms);
  return Number.isFinite(date.valueOf()) ? date.toISOString() : new Date(0).toISOString();
}

/** Serializes `value` to at most `maxBytes` JSON bytes; oversized payloads degrade to a truncated string. */
export function boundedJson(value: unknown, maxBytes = 8192): unknown {
  if (value === undefined) return undefined;
  try {
    const text = JSON.stringify(value);
    if (text === undefined) return undefined;
    if (Buffer.byteLength(text, "utf8") <= maxBytes) return value;
    return text.slice(0, maxBytes);
  } catch {
    return String(value).slice(0, maxBytes);
  }
}

/**
 * Normalizes a directory for OpenCode's exact, case-sensitive `directory` filter.
 * Windows: absolute resolve, upper-case drive letter, strip trailing separators (keep roots).
 */
export function normalizeDirectoryPath(input: string, platform: NodeJS.Platform = process.platform): string {
  const win = platform === "win32";
  const impl = win ? path.win32 : path.posix;
  let out = impl.resolve(input);
  if (win) {
    if (/^[a-z]:/u.test(out)) out = out[0]!.toUpperCase() + out.slice(1);
    if (out.length > 3 && out.endsWith("\\")) out = out.replace(/\\+$/u, "");
  } else if (out.length > 1) {
    out = out.replace(/\/+$/u, "") || "/";
  }
  return out;
}

/**
 * Mints an OpenCode-shaped descending ID: `<prefix>_<12 hex><14 base62>`.
 * Deterministic for a fixed (prefix, seed, nowMs) and valid for `ses_` / `msg_` prefixes.
 */
export function mintOpencodeId(prefix: "ses" | "msg", seed: string, nowMs: number): string {
  const ms = Math.max(0, Math.trunc(nowMs));
  const inverted = (~BigInt(ms) << 12n) & 0xffffffffffffn;
  const timePart = inverted.toString(16).padStart(12, "0").slice(-12);
  const digest = crypto.createHash("sha256").update(`${prefix}:${seed}`).digest();
  let randPart = "";
  for (let i = 0; i < 14; i += 1) randPart += BASE62[digest[i]! % 62];
  return `${prefix}_${timePart}${randPart}`;
}

export function modelKey(model: Pick<OcModelRef, "providerID" | "id"> | undefined | null): string | undefined {
  if (!model) return undefined;
  const providerID = asStr(model.providerID);
  const id = asStr(model.id);
  if (!providerID || !id) return undefined;
  return `${providerID}/${id}`;
}

export function parseModelKey(value: string): { providerID: string; id: string } | undefined {
  const idx = value.indexOf("/");
  if (idx <= 0 || idx === value.length - 1) return undefined;
  return { providerID: value.slice(0, idx), id: value.slice(idx + 1) };
}

export function toFileUri(filePath: string): string {
  return pathToFileURL(path.resolve(filePath)).href;
}

export function mapFileUriToPath(uri: string): string {
  try {
    return fileURLToPath(uri);
  } catch {
    return uri.replace(/^file:\/\//iu, "");
  }
}

export function classifyToolKind(name: string): ToolItem["kind"] {
  const lower = name.toLowerCase();
  if (lower.includes("read")) return "read";
  if (lower.includes("write") || lower.includes("create")) return "write";
  if (lower.includes("edit") || lower.includes("patch")) return "edit";
  if (/bash|shell|exec|terminal/u.test(lower)) return "execute";
  if (/grep|glob|search|find/u.test(lower)) return "search";
  if (/fetch|web|http/u.test(lower)) return "fetch";
  if (lower.includes("mcp") || lower.includes(":")) return "mcp";
  if (/delete|remove|\brm\b/u.test(lower)) return "delete";
  return "other";
}

export function buildCapabilities(): SessionCapabilities {
  return {
    send: cap(true, true),
    steer: cap(true, true),
    queue: cap(true, true),
    interrupt: cap(true, true),
    rename: cap(true, true),
    delete: cap(true, true),
    fork: cap(true, true),
    rewind: cap(false, false, "OpenCode 不支持回退对话"),
    set_selections: cap(true, true),
    run_command: cap(true, true),
    input_image: cap(false, false, "图片请作为附件发送"),
    input_audio: cap(false, false, "OpenCode 不支持语音输入"),
    input_file: cap(true, true),
  };
}

export interface MapSessionOptions {
  agentId: string;
  agentTitle: string;
  version?: string;
  active?: boolean;
  pendingInteractions?: number;
  turnCount?: number;
  selections?: Selection[];
  commands?: Command[];
  capabilities?: SessionCapabilities;
}

export function mapSession(raw: OcSessionInfo, opts: MapSessionOptions): Session {
  const time = isRecord(raw.time) ? raw.time : {};
  const created = asNum(time.created);
  const updated = asNum(time.updated) ?? created;
  const pending = opts.pendingInteractions ?? 0;
  const archived = asNum(time.archived) !== undefined;
  const status: Session["status"] = opts.active
    ? "running"
    : pending > 0
      ? "waiting_interaction"
      : raw.outcome === "failed"
        ? "error"
        : "idle";
  const usage: UsageSummary = {};
  const tokens = isRecord(raw.tokens) ? raw.tokens : {};
  const input = asNum(tokens.input);
  const output = asNum(tokens.output);
  const cost = asNum(raw.cost);
  if (input !== undefined) usage.input_tokens = input;
  if (output !== undefined) usage.output_tokens = output;
  if (cost !== undefined) usage.cost_usd = cost;
  const actions: SessionAction[] = archived
    ? [{ id: "unarchive", label: "取消归档", kind: "button" }]
    : [{ id: "archive", label: "归档", kind: "button" }];
  const directory = isRecord(raw.location) ? asStr(raw.location.directory) : "";
  return {
    id: raw.id,
    native_session_id: raw.id,
    agent: {
      id: opts.agentId,
      title: opts.agentTitle,
      ...(opts.version ? { version: opts.version } : {}),
    },
    title: asStr(raw.title),
    ...(directory ? { cwd: directory } : {}),
    status,
    ...(opts.turnCount !== undefined ? { turn_count: opts.turnCount } : {}),
    pending_interaction_count: pending,
    created_at: isoFromMillis(created),
    updated_at: isoFromMillis(updated ?? created),
    capabilities: opts.capabilities ?? buildCapabilities(),
    selections: opts.selections ?? [],
    commands: opts.commands ?? [],
    actions,
    ...(Object.keys(usage).length > 0 ? { usage } : {}),
  };
}

export function mapCommands(rows: readonly OcCommandInfo[]): Command[] {
  const out: Command[] = [];
  for (const raw of rows) {
    if (!isRecord(raw)) continue;
    const name = asStr(raw.name).trim();
    if (!name) continue;
    const description = asStr(raw.description);
    out.push({
      id: name,
      name,
      execution: "turn",
      args: { mode: "optional" },
      ...(description ? { description: cleanText(description, 300) } : {}),
    });
  }
  return out;
}

export interface BuildSelectionsOptions {
  session?: OcSessionInfo | undefined;
  agents: readonly OcAgentInfo[];
  models: readonly OcModelInfo[];
  defaultModel?: OcModelInfo | null | undefined;
  draft?: Record<string, SelectionValue> | undefined;
}

export function buildSelections(opts: BuildSelectionsOptions): Selection[] {
  const draft = opts.draft ?? {};
  const out: Selection[] = [];

  const agentOptions: SelectionOption[] = [];
  for (const agent of opts.agents) {
    if (!isRecord(agent) || agent.hidden === true || agent.mode === "subagent") continue;
    const id = asStr(agent.id);
    if (!id) continue;
    const description = asStr(agent.description);
    agentOptions.push({
      value: id,
      label: cleanText(asStr(agent.name) || id, 120),
      ...(description ? { description: cleanText(description, 160) } : {}),
    });
  }
  const agentValue =
    typeof draft.agent === "string" ? draft.agent : (opts.session?.agent ?? agentOptions[0]?.value);
  if (agentOptions.length > 0 || agentValue) {
    out.push({
      id: "agent",
      role: "mode",
      kind: "single",
      label: "Agent",
      placement: "primary",
      ...(agentValue ? { value: agentValue } : {}),
      options: agentOptions,
    });
  }

  const modelOptions: SelectionOption[] = [];
  for (const model of opts.models) {
    if (!isRecord(model) || model.enabled === false) continue;
    if (model.status !== undefined && model.status !== "active") continue;
    if (model.type !== undefined && model.type !== "chat") continue;
    const key = modelKey(model);
    if (!key) continue;
    modelOptions.push({
      value: key,
      label: cleanText(asStr(model.name) || asStr(model.id) || key, 120),
      group: asStr(model.providerID),
    });
  }
  const sessionModelKey = modelKey(opts.session?.model);
  const defaultModelKey = opts.defaultModel ? modelKey(opts.defaultModel) : undefined;
  const currentModelKey = sessionModelKey ?? defaultModelKey ?? modelOptions[0]?.value;
  const modelValue = typeof draft.model === "string" ? draft.model : currentModelKey;
  if (modelOptions.length > 0 || modelValue) {
    out.push({
      id: "model",
      role: "model",
      kind: "single",
      label: "模型",
      placement: "primary",
      ...(modelValue ? { value: modelValue } : {}),
      options: modelOptions,
    });
  }

  const selectedModelKey = typeof draft.model === "string" ? draft.model : currentModelKey;
  const selectedModel = opts.models.find((m) => isRecord(m) && modelKey(m) === selectedModelKey);
  const variants = asArr<{ id: string }>(selectedModel?.variants).filter((v) => isRecord(v) && asStr(v.id) !== "");
  const draftVariant = typeof draft.variant === "string" ? draft.variant : undefined;
  const sessionVariant = asStr(opts.session?.model?.variant) || undefined;
  const currentVariant = draftVariant !== undefined ? draftVariant : (sessionVariant ?? NO_VARIANT);
  if (variants.length > 0 || currentVariant !== NO_VARIANT) {
    out.push({
      id: "variant",
      role: "reasoning",
      kind: "single",
      label: "推理强度",
      placement: "overflow",
      value: currentVariant,
      options: [
        { value: NO_VARIANT, label: "默认" },
        ...variants.map((v) => ({ value: asStr(v.id), label: asStr(v.id) })),
      ],
    });
  }
  return out;
}

/**
 * AAP client-facing permission action ids → OpenCode's Permission.Reply decisions.
 * These ids are the single source of truth (clients infer semantics from id roots such as
 * `allow_once` / `allow_always` / `reject_once`); legacy short ids (`once`/`always`/`reject`)
 * are intentionally not accepted back from clients.
 */
export const PERMISSION_ACTION_DECISIONS: Readonly<Record<string, "once" | "always" | "reject">> = {
  allow_once: "once",
  allow_always: "always",
  reject_once: "reject",
};

export function mapPermissionToInteraction(raw: OcPermissionRequest, createdAtIso: string): Interaction {
  const resources = asArr<unknown>(raw.resources)
    .map((r) => asStr(r))
    .filter((r) => r !== "");
  const summaryParts = [resources.join(", "), asStr(raw.message)].filter((s) => s.trim() !== "");
  const summary = cleanText(summaryParts.join(" — "), 1000);
  const metrics = resources.slice(0, 5).map((resource) => ({
    label: "资源",
    value: cleanText(resource, 200),
  }));
  const actions: InteractionAction[] = [
    { id: "allow_once", kind: "button", label: "允许一次", tone: "success" },
    { id: "allow_always", kind: "button", label: "总是允许", tone: "default" },
    { id: "reject_once", kind: "button", label: "拒绝", tone: "danger" },
  ];
  return {
    id: `perm:${raw.id}`,
    role: "approval",
    blocking: true,
    title: cleanText(asStr(raw.action) || "权限请求", 200),
    ...(summary ? { summary } : {}),
    badge: { label: "权限请求", tone: "warning" },
    ...(metrics.length > 0 ? { metrics } : {}),
    actions,
    created_at: createdAtIso,
  };
}

function normalizeFormOptions(raw: unknown): Array<{ value: string; label: string; description?: string }> {
  const out: Array<{ value: string; label: string; description?: string }> = [];
  for (const item of asArr<OcFormOption | string>(raw)) {
    if (typeof item === "string") {
      if (item) out.push({ value: item, label: item });
      continue;
    }
    if (!isRecord(item)) continue;
    const value = asStr(item.value);
    if (!value) continue;
    const description = asStr(item.description);
    out.push({
      value,
      label: cleanText(asStr(item.label) || value, 120),
      ...(description ? { description: cleanText(description, 200) } : {}),
    });
  }
  return out;
}

export function formFieldKey(field: OcFormField, index: number): string {
  return asStr(field.key).trim() || `field_${index}`;
}

export function mapFormField(field: OcFormField, index: number): FormField | null {
  if (!isRecord(field) || field.hidden === true) return null;
  const key = formFieldKey(field, index);
  const label = cleanText(asStr(field.title) || key, 160);
  const description = asStr(field.description);
  const base = {
    id: key,
    label,
    ...(description ? { description: cleanText(description, 300) } : {}),
    required: field.required === true,
  };
  const kind = asStr(field.type);
  if (kind === "string") {
    const options = normalizeFormOptions(field.options);
    if (options.length > 0) {
      return { ...base, input: { type: "single_select", options, allow_custom: field.custom === true } };
    }
    const placeholder = asStr(field.placeholder);
    return {
      ...base,
      input: {
        type: "text",
        ...(placeholder ? { placeholder: cleanText(placeholder, 120) } : {}),
        ...(field.default !== undefined ? { default_value: String(field.default) } : {}),
      },
    };
  }
  if (kind === "number" || kind === "integer") {
    return {
      ...base,
      input: {
        type: "text",
        ...(field.default !== undefined ? { default_value: String(field.default) } : {}),
      },
    };
  }
  if (kind === "boolean") {
    return {
      ...base,
      input: {
        type: "single_select",
        options: [
          { value: "true", label: "是" },
          { value: "false", label: "否" },
        ],
      },
    };
  }
  if (kind === "multiselect") {
    return {
      ...base,
      input: {
        type: "multi_select",
        options: normalizeFormOptions(field.options),
        allow_custom: field.custom === true,
      },
    };
  }
  return { ...base, input: { type: "text" } };
}

export function mapFormToInteraction(form: OcFormInfo, createdAtIso: string): Interaction {
  const fields: FormField[] = [];
  const extraActions: InteractionAction[] = [];
  asArr<OcFormField>(form.fields).forEach((field, index) => {
    if (!isRecord(field)) return;
    if (asStr(field.type) === "external") {
      extraActions.push({
        id: `open:${index}`,
        kind: "open_url",
        label: cleanText(asStr(field.title) || "打开链接", 120),
        url: asStr(field.url),
      });
      return;
    }
    const mapped = mapFormField(field, index);
    if (mapped) fields.push(mapped);
  });
  const metadata = isRecord(form.metadata) ? form.metadata : {};
  const summary = asStr(metadata.description);
  const title = cleanText(asStr(form.title) || "OpenCode 表单", 200);
  return {
    id: `form:${form.id}`,
    role: "question",
    blocking: true,
    title,
    ...(summary ? { summary: cleanText(summary, 1000) } : {}),
    actions: [
      { id: "submit", kind: "form", label: title, fields, submit_label: "提交" },
      { id: "cancel", kind: "button", label: "取消", tone: "default" },
      ...extraActions,
    ],
    created_at: createdAtIso,
  };
}

export type OcFormAnswerValue = string | number | boolean | string[];

/**
 * Converts an AAP form interaction `input` into OpenCode's `{answer}` body.
 * Only keys present in the form's fields are submitted; hidden fields pass through; unknown keys are ignored.
 */
export function mapFormAnswerToReply(
  fields: readonly OcFormField[],
  input: Record<string, unknown>,
): Record<string, OcFormAnswerValue> {
  const out: Record<string, OcFormAnswerValue> = {};
  for (let i = 0; i < fields.length; i += 1) {
    const field = fields[i];
    if (!isRecord(field)) continue;
    const key = formFieldKey(field, i);
    if (!(key in input)) continue;
    const raw = input[key];
    if (raw === undefined) continue;
    if (field.hidden === true) {
      if (typeof raw === "string" || typeof raw === "number" || typeof raw === "boolean") {
        out[key] = raw;
      } else if (Array.isArray(raw) && raw.every((v) => typeof v === "string")) {
        out[key] = raw as string[];
      } else {
        out[key] = JSON.stringify(raw);
      }
      continue;
    }
    const kind = asStr(field.type);
    if (kind === "boolean") {
      if (raw === true || raw === "true") out[key] = true;
      else if (raw === false || raw === "false") out[key] = false;
      else throw new AapError("invalid_argument", `字段 ${key} 需要布尔值`);
      continue;
    }
    if (kind === "number" || kind === "integer") {
      if (typeof raw === "boolean" || raw === "" || raw === null) {
        throw new AapError("invalid_argument", `字段 ${key} 需要数字`);
      }
      const num = typeof raw === "number" ? raw : Number(raw);
      if (!Number.isFinite(num)) throw new AapError("invalid_argument", `字段 ${key} 需要数字`);
      out[key] = kind === "integer" ? Math.trunc(num) : num;
      continue;
    }
    if (kind === "multiselect") {
      if (!Array.isArray(raw) || !raw.every((v) => typeof v === "string")) {
        throw new AapError("invalid_argument", `字段 ${key} 需要字符串数组`);
      }
      out[key] = [...(raw as string[])];
      continue;
    }
    if (kind === "external") continue;
    if (typeof raw === "string") out[key] = raw;
    else if (typeof raw === "number" || typeof raw === "boolean") out[key] = String(raw);
    else throw new AapError("invalid_argument", `字段 ${key} 需要文本`);
  }
  return out;
}

function promptFilesToParts(files: unknown): ContentPart[] {
  const parts: ContentPart[] = [];
  for (const rawFile of asArr<Record<string, unknown>>(files)) {
    if (!isRecord(rawFile)) continue;
    const uri = asStr(rawFile.uri);
    if (!uri) continue;
    const name = asStr(rawFile.name) || undefined;
    if (/^file:\/\//iu.test(uri)) {
      parts.push({
        type: "file_ref",
        path: mapFileUriToPath(uri),
        ...(name ? { label: name } : {}),
      });
    } else {
      parts.push({ type: "attachment", path: uri, ...(name ? { name } : {}) });
    }
  }
  return parts;
}

export function mapInboxToQueued(items: readonly OcInboxItem[]): QueuedMessage[] {
  const out: QueuedMessage[] = [];
  for (const item of items) {
    if (!isRecord(item) || asStr(item.type) !== "user") continue;
    const id = asStr(item.id);
    if (!id) continue;
    const payload = isRecord(item.payload) ? item.payload : {};
    const parts: ContentPart[] = [];
    const text = asStr(payload.text);
    if (text) parts.push({ type: "text", text });
    parts.push(...promptFilesToParts(payload.files));
    if (parts.length === 0) parts.push({ type: "text", text: " " });
    const metadata = isRecord(payload.metadata) ? payload.metadata : {};
    const clientMsgId = asStr(metadata["aa.client_msg_id"]);
    const created = asNum(isRecord(item.time) ? item.time.created : undefined);
    out.push({
      id,
      ...(clientMsgId ? { client_msg_id: clientMsgId } : {}),
      parts,
      created_at: isoFromMillis(created),
    });
  }
  return out;
}

function userMessageParts(msg: OcMessage): ContentPart[] {
  const parts: ContentPart[] = [];
  const text = asStr(msg.text);
  if (text) parts.push({ type: "text", text });
  parts.push(...promptFilesToParts(msg.files));
  if (parts.length === 0) parts.push({ type: "text", text: " " });
  return parts;
}

function mapShellStatus(status: unknown, exit: unknown): ToolItem["status"] {
  const s = asStr(status).toLowerCase();
  if (["completed", "success", "succeeded", "done"].includes(s)) return "completed";
  if (["failed", "error", "cancelled", "canceled", "interrupted"].includes(s)) return "failed";
  if (["pending", "queued"].includes(s)) return "pending";
  if (["running", "streaming", "in_progress"].includes(s)) return "in_progress";
  const code = asNum(exit);
  if (code !== undefined) return code === 0 ? "completed" : "failed";
  return "completed";
}

function mapToolContent(messageId: string, index: number, part: Record<string, unknown>, seq: number): TimelineItem {
  const name = asStr(part.name) || "tool";
  const rawState = part.state;
  const state = isRecord(rawState) ? rawState : {};
  const stateKind =
    asStr(state.type) ||
    asStr(state.status) ||
    (typeof rawState === "string" ? rawState : "") ||
    (state.error !== undefined ? "error" : state.content !== undefined ? "completed" : "streaming");
  const status: ToolItem["status"] =
    stateKind === "completed" || stateKind === "success"
      ? "completed"
      : stateKind === "error" || stateKind === "failed"
        ? "failed"
        : stateKind === "pending"
          ? "pending"
          : "in_progress";
  const input = state.input !== undefined ? boundedJson(state.input) : undefined;
  const outputRaw = state.content !== undefined ? state.content : state.error;
  const output = outputRaw !== undefined ? boundedJson(outputRaw) : undefined;
  return {
    type: "tool",
    id: `${messageId}#${index}`,
    seq,
    title: cleanText(name, 150),
    kind: classifyToolKind(name),
    status,
    ...(input !== undefined ? { input } : {}),
    ...(output !== undefined ? { output } : {}),
  };
}

function noticeTitle(msg: OcMessage): string {
  const type = asStr(msg.type);
  const description = asStr(msg.description);
  if (type === "synthetic" || type === "system") return description || truncateText(asStr(msg.text), 200);
  if (type === "skill") return asStr(msg.name) || asStr(msg.skill) || "skill";
  if (type === "agent-switched") return `Agent: ${asStr(msg.agent)}`;
  if (type === "model-switched") return `Model: ${modelKey(msg.model) ?? ""}`;
  if (type === "location-switched") {
    const loc = isRecord(msg.location) ? asStr(msg.location.directory) : "";
    return loc ? `Directory: ${loc}` : "location-switched";
  }
  if (type === "compaction") return `Compaction (${asStr(msg.status) || "unknown"})`;
  return type;
}

function noticeDetail(msg: OcMessage): string {
  const text = asStr(msg.text);
  if (text) return text;
  try {
    return JSON.stringify(msg);
  } catch {
    return "";
  }
}

/**
 * Maps one OpenCode session message into zero or more AAP timeline items.
 * Item IDs are derived from `message.id` plus the content index (stable across re-fetches);
 * item `seq` starts at `seqStart` and increases per produced item.
 */
export function mapMessageToItems(
  msg: OcMessage,
  seqStart: number,
  opts: { clientMsgId?: string | undefined } = {},
): TimelineItem[] {
  if (!isRecord(msg)) return [];
  const id = asStr(msg.id);
  if (!id) return [];
  const type = asStr(msg.type);
  let seq = seqStart;
  const items: TimelineItem[] = [];

  if (type === "user") {
    const metadata = isRecord(msg.metadata) ? msg.metadata : {};
    const clientMsgId =
      opts.clientMsgId ?? (asStr(metadata["aa.client_msg_id"]) || undefined);
    items.push({
      type: "user",
      id: `${id}#u`,
      seq,
      parts: userMessageParts(msg),
      ...(clientMsgId ? { client_msg_id: clientMsgId } : {}),
    });
    return items;
  }

  if (type === "assistant") {
    const content = asArr<unknown>(msg.content);
    for (let i = 0; i < content.length; i += 1) {
      const part = content[i];
      if (!isRecord(part)) continue;
      const partType = asStr(part.type);
      if (partType === "text") {
        items.push({
          type: "message",
          id: `${id}#${i}`,
          seq: seq++,
          parts: [{ type: "text", text: asStr(part.text) }],
        });
      } else if (partType === "reasoning") {
        items.push({
          type: "thinking",
          id: `${id}#${i}`,
          seq: seq++,
          text: asStr(part.text),
        });
      } else if (partType === "tool") {
        items.push(mapToolContent(id, i, part, seq++));
      }
    }
    return items;
  }

  if (type === "shell") {
    items.push({
      type: "tool",
      id: `${id}#shell`,
      seq,
      title: cleanText(asStr(msg.command) || "shell", 150),
      kind: "execute",
      status: mapShellStatus(msg.status, msg.exit),
      ...(typeof msg.output === "string" ? { output: truncateText(msg.output, 8192) } : {}),
    });
    return items;
  }

  if (type === "idle") return items;

  if (NOTICE_TYPES.has(type)) {
    const detail = noticeDetail(msg);
    const title = noticeTitle(msg) || type;
    items.push({
      type: "notice",
      id: `${id}#n`,
      seq,
      kind: type,
      title: cleanText(title, 200),
      ...(detail ? { detail: truncateText(detail, 8000) } : {}),
    });
    return items;
  }

  return items;
}

export function turnIdForMessage(messageId: string): string {
  return `t_${messageId}`;
}
