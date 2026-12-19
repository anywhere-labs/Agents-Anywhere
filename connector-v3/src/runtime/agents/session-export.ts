/**
 * Backend conversation context exporter for `aa.v3.Device/export_session_context`.
 *
 * Runs directly on the work device (Connector host) over AAP v0.1 turns so clients (Web, Desktop,
 * iOS, Android) never have to page megabytes of raw tool outputs over the network or duplicate
 * Markdown rendering logic across languages.
 */
import type {
  AapHandler,
  CallOptions,
  ChecklistEntry,
  CommandInvocation,
  ContentPart,
  ID,
  Session,
  SlotSummary,
  ToolItem,
  Turn,
} from "@anywhere-labs/aap";
import { z } from "meshcall";

export const ExportToolDetailSchema = z.enum(["compact", "summary", "full"]);
export type ExportToolDetail = z.infer<typeof ExportToolDetailSchema>;

export const ExportToolCategoriesSchema = z
  .object({
    read_search: z.boolean().optional(),
    edit: z.boolean().optional(),
    execute: z.boolean().optional(),
    web_other: z.boolean().optional(),
    subagent: z.boolean().optional(),
  })
  .meta({ id: "ExportToolCategories" });

export const ExportToolCountsSchema = z
  .object({
    read_search: z.number().int().nonnegative(),
    edit: z.number().int().nonnegative(),
    execute: z.number().int().nonnegative(),
    web_other: z.number().int().nonnegative(),
    subagent: z.number().int().nonnegative(),
  })
  .meta({ id: "ExportToolCounts" });
export type ExportToolCounts = z.infer<typeof ExportToolCountsSchema>;

export const ExportSessionContextRequestSchema = z
  .object({
    session_id: z.string().min(1),
    /**
     * Number of most recent turns to export.
     * - Omitted (`undefined`): Connector selects the ~50% midpoint stop from `turn_stops`.
     * - `0` or `>= total_turns`: exports all available turns.
     */
    max_turns: z.number().int().nonnegative().optional(),
    include_metadata: z.boolean().optional(),
    include_user_attachments: z.boolean().optional(),
    include_thinking: z.boolean().optional(),
    include_plans: z.boolean().optional(),
    include_compactions: z.boolean().optional(),
    include_tools: z.boolean().optional(),
    tool_detail: ExportToolDetailSchema.optional(),
    /** Per-tool input/output/diff truncation limit when `tool_detail === "full"`. `0` = unlimited. */
    max_tool_chars: z.number().int().nonnegative().optional(),
    tool_categories: ExportToolCategoriesSchema.optional(),
  })
  .meta({ id: "ExportSessionContextRequest" });
export type ExportSessionContextRequest = z.infer<typeof ExportSessionContextRequestSchema>;

export const ExportSessionContextResponseSchema = z
  .object({
    session_id: z.string(),
    file_name: z.string(),
    markdown: z.string(),
    total_turns: z.number().int().nonnegative(),
    included_turns: z.number().int().nonnegative(),
    /** Smart adaptive discrete stops (`1..total_turns`, capped at 8 stops for thumb ergonomics). */
    turn_stops: z.array(z.number().int().positive()),
    /** ~50% midpoint index within `turn_stops`. */
    default_stop_index: z.number().int().nonnegative(),
    /** Index within `turn_stops` corresponding to `included_turns` (closest stop). */
    selected_stop_index: z.number().int().nonnegative(),
    message_count: z.number().int().nonnegative(),
    tool_count: z.number().int().nonnegative(),
    modified_files: z.array(z.string()),
    char_count: z.number().int().nonnegative(),
    estimated_tokens: z.number().int().nonnegative(),
    available_thinking_count: z.number().int().nonnegative(),
    available_tool_counts: ExportToolCountsSchema,
  })
  .meta({ id: "ExportSessionContextResponse" });
export type ExportSessionContextResponse = z.infer<typeof ExportSessionContextResponseSchema>;

export type ExportToolCategory = keyof ExportToolCounts;

export interface LoadedSessionExportSource {
  session: Session;
  deviceName?: string;
  agentName?: string;
  epoch: string;
  turns: Turn[];
  slots: SlotSummary[];
  planEntries: ChecklistEntry[];
}

const STOP_ANCHORS = [1, 2, 3, 5, 8, 10, 15, 20, 30, 40, 50, 80, 100, 150, 200, 300, 500] as const;
const MAX_INTERIOR_STOPS = 6;
const FULL_ENUMERATE_THRESHOLD = 6;

/**
 * Compute ergonomic, strictly increasing turn-count stops from `1` to `totalTurns`
 * (capped at 8 stops total so desktop & mobile pill sliders stay effortless to scrub).
 * Must stay 1:1 with `contracts/aa-v3/export-context-stops.json`.
 */
export function buildExportTurnStops(totalTurns: number): number[] {
  const n = Math.max(0, Math.floor(totalTurns));
  if (n <= 0) return [];
  if (n === 1) return [1];
  if (n <= FULL_ENUMERATE_THRESHOLD) {
    return Array.from({ length: n }, (_, i) => i + 1);
  }
  const minGapToMax = Math.max(2, Math.ceil(n * 0.15));
  const interior = STOP_ANCHORS.filter((a) => a > 1 && a <= n - minGapToMax);
  let picked: number[];
  if (interior.length <= MAX_INTERIOR_STOPS) {
    picked = [...interior];
  } else {
    picked = [];
    for (let i = 0; i < MAX_INTERIOR_STOPS; i += 1) {
      const idx = Math.round((i * (interior.length - 1)) / (MAX_INTERIOR_STOPS - 1));
      const val = interior[idx]!;
      if (picked[picked.length - 1] !== val) picked.push(val);
    }
  }
  return [1, ...picked, n];
}

/** Midpoint (~50%) default stop index within `stops`. */
export function defaultExportStopIndex(stops: readonly number[]): number {
  if (stops.length <= 1) return 0;
  return Math.floor(stops.length / 2);
}

/** Find the index in `stops` whose value is closest to `includedTurns`. */
export function findClosestStopIndex(stops: readonly number[], includedTurns: number): number {
  if (stops.length <= 1) return 0;
  let bestIdx = 0;
  let bestDist = Math.abs(stops[0]! - includedTurns);
  for (let i = 1; i < stops.length; i += 1) {
    const dist = Math.abs(stops[i]! - includedTurns);
    if (dist <= bestDist) {
      bestDist = dist;
      bestIdx = i;
    }
  }
  return bestIdx;
}

const CJK_CHAR_RE =
  /[\u2E80-\u2EFF\u3000-\u30FF\u31C0-\u31EF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/g;

/** Mixed CJK + ASCII/code token estimator (~1.5 CJK chars/token, ~4 ASCII chars/token). */
export function estimateExportTokens(text: string): number {
  if (!text) return 0;
  const cjkMatches = text.match(CJK_CHAR_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const otherCount = Math.max(0, text.length - cjkCount);
  return Math.max(1, Math.ceil(cjkCount / 1.5 + otherCount / 4));
}

export function buildExportFileName(title: string | undefined, sessionId: string): string {
  const base = ((title ?? "").trim() || sessionId || "context")
    .replace(/[\\/:*?"<>|\s]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48);
  return `handoff-${base || "context"}.md`;
}

function toolCategoryOfAapKind(kind: string): Exclude<ExportToolCategory, "subagent"> {
  switch (kind) {
    case "read":
    case "search":
      return "read_search";
    case "edit":
    case "write":
    case "delete":
    case "move":
      return "edit";
    case "execute":
      return "execute";
    default:
      return "web_other";
  }
}

function truncateText(text: string, limit: number): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  if (limit <= 0 || trimmed.length <= limit) return trimmed;
  return `${trimmed.slice(0, limit)}\n... (truncated, ${trimmed.length} chars total)`;
}

function fenceBlock(content: string, lang = ""): string {
  const runs = content.match(/`{3,}/g);
  const maxRun = runs ? Math.max(...runs.map((r) => r.length)) : 0;
  const fence = "`".repeat(Math.max(3, maxRun + 1));
  return `${fence}${lang}\n${content}\n${fence}`;
}

function formatCommandInvocation(command: CommandInvocation): string {
  const name = command.name.replace(/^\/+/, "");
  const args = command.args?.trim();
  return args ? `/${name} ${args}` : `/${name}`;
}

function extractUserTextAndAttachments(
  parts: readonly ContentPart[],
  command?: CommandInvocation,
): { text: string; attachments: string[] } {
  const textChunks: string[] = [];
  const attachments: string[] = [];
  const cmdLine = command ? formatCommandInvocation(command) : null;

  for (const part of parts) {
    if (part.type === "text") {
      if (cmdLine && !part.text.trim()) continue;
      if (part.text.trim()) textChunks.push(part.text);
    } else if (part.type === "snippet") {
      const lang = part.language ?? "";
      textChunks.push(fenceBlock(part.text, lang));
    } else if (part.type === "attachment") {
      const mime = part.media_type ?? "application/octet-stream";
      const label = mime.startsWith("image/") ? "image" : "file";
      const pathPart = part.path ? ` \`${part.path}\`` : "";
      const namePart = part.name && (!part.path || !part.path.endsWith(part.name)) ? ` (${part.name})` : "";
      attachments.push(`- [${label}]${pathPart}${namePart}`);
    } else if (part.type === "file_ref") {
      const range =
        part.start_line != null
          ? part.end_line != null && part.end_line !== part.start_line
            ? `:${part.start_line}-${part.end_line}`
            : `:${part.start_line}`
          : "";
      const labelPart =
        part.label && (!part.path || !part.path.endsWith(part.label)) ? ` (${part.label})` : "";
      attachments.push(`- [file_ref] \`${part.path}${range}\`${labelPart}`);
    }
  }

  let text = textChunks.join("\n\n").trim();
  if (cmdLine && text !== cmdLine && !text.startsWith(`${cmdLine}\n`)) {
    text = text ? `${cmdLine}\n\n${text}` : cmdLine;
  }
  return { text, attachments };
}

function contentPartsToMarkdown(parts: readonly ContentPart[]): string {
  const chunks: string[] = [];
  for (const part of parts) {
    if (part.type === "text") {
      if (part.text.trim()) chunks.push(part.text);
    } else if (part.type === "snippet") {
      chunks.push(fenceBlock(part.text, part.language ?? ""));
    } else if (part.type === "file_ref") {
      const range =
        part.start_line != null
          ? part.end_line != null && part.end_line !== part.start_line
            ? `:${part.start_line}-${part.end_line}`
            : `:${part.start_line}`
          : "";
      chunks.push(`\`${part.label ?? part.path}${range}\``);
    } else if (part.type === "attachment") {
      chunks.push(`[${part.name ?? part.path}]`);
    }
  }
  return chunks.join("\n\n").trim();
}

function extractModifiedFilePaths(item: ToolItem): string[] {
  const paths: string[] = [];
  const push = (raw: unknown) => {
    if (typeof raw !== "string") return;
    const trimmed = raw.trim();
    if (trimmed && !paths.includes(trimmed)) paths.push(trimmed);
  };
  if (item.diffs?.length) {
    for (const d of item.diffs) push(d.path);
  }
  const isMutation =
    item.kind === "edit" || item.kind === "write" || item.kind === "delete";
  if (isMutation) {
    if (item.locations?.length) {
      for (const loc of item.locations) push(loc.path);
    }
    if (paths.length === 0 && item.input && typeof item.input === "object" && !Array.isArray(item.input)) {
      const rec = item.input as Record<string, unknown>;
      for (const key of ["file_path", "path", "target_file", "target_path", "filename"]) {
        push(rec[key]);
      }
    }
  }
  return paths;
}

function stringifyToolValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function formatToolSummaryLine(item: ToolItem): string {
  const statusTag = item.status === "completed" ? "ok" : item.status;
  const loc = item.locations?.[0];
  const primaryLocation = loc
    ? loc.start_line != null
      ? `${loc.path}:${loc.start_line}`
      : loc.path
    : null;
  const locSuffix = primaryLocation && !item.title.includes(primaryLocation) ? ` — \`${primaryLocation}\`` : "";
  return `- [tool:${item.kind}] **${item.title}** (${statusTag})${locSuffix}`;
}

function formatToolFullBlock(item: ToolItem, maxToolChars: number): string {
  const sections: string[] = [formatToolSummaryLine(item)];
  const rawInput = stringifyToolValue(item.input);
  if (rawInput.trim()) {
    const t = truncateText(rawInput, maxToolChars);
    if (t) sections.push(`  Input:\n${fenceBlock(t)}`);
  }
  if (item.diffs?.length) {
    const diffText = item.diffs
      .map((d) => {
        const before = d.old_text ?? "";
        const after = d.new_text ?? "";
        if (!before && after.includes("@@")) {
          return truncateText(after, maxToolChars);
        }
        const combined = `--- ${d.path}\n+++ ${d.path}\n${before ? `@@ before @@\n${before}\n` : ""}@@ after @@\n${after}`;
        return truncateText(combined, maxToolChars);
      })
      .filter(Boolean)
      .join("\n\n");
    if (diffText) sections.push(`  Diff:\n${fenceBlock(diffText, "diff")}`);
  }
  const rawOutput = stringifyToolValue(item.output);
  if (rawOutput.trim()) {
    const t = truncateText(rawOutput, maxToolChars);
    if (t) sections.push(`  Output:\n${fenceBlock(t)}`);
  }
  return sections.join("\n");
}

const COMPACT_CATEGORY_LABELS: readonly {
  id: ExportToolCategory;
  singular: string;
  plural: string;
}[] = [
  { id: "read_search", singular: "read/search", plural: "read/search" },
  { id: "edit", singular: "file edit", plural: "file edits" },
  { id: "execute", singular: "shell command", plural: "shell commands" },
  { id: "web_other", singular: "web/other tool", plural: "web/other tools" },
  { id: "subagent", singular: "subagent", plural: "subagents" },
];

function formatCompactToolSummary(
  counts: ExportToolCounts,
  modifiedFiles: readonly string[],
): string | null {
  const lines: string[] = [];
  if (modifiedFiles.length > 0) {
    lines.push(`- **Modified files**: ${modifiedFiles.map((p) => `\`${p}\``).join(", ")}`);
  }
  const parts: string[] = [];
  for (const { id, singular, plural } of COMPACT_CATEGORY_LABELS) {
    const n = counts[id];
    if (n > 0) parts.push(`${n} ${n === 1 ? singular : plural}`);
  }
  if (parts.length > 0) {
    lines.push(`- **Tools used**: ${parts.join(", ")}`);
  }
  return lines.length > 0 ? lines.join("\n") : null;
}

/**
 * Pure renderer: takes a full session snapshot + turns and produces the structured export response.
 */
export function buildSessionExportResponse(
  source: LoadedSessionExportSource,
  request: ExportSessionContextRequest,
  exportedAt = new Date().toISOString(),
): ExportSessionContextResponse {
  const includeMetadata = request.include_metadata ?? true;
  const includeUserAttachments = request.include_user_attachments ?? true;
  const includeThinking = request.include_thinking ?? false;
  const includePlans = request.include_plans ?? false;
  const includeCompactions = request.include_compactions ?? false;
  const includeTools = request.include_tools ?? true;
  const toolDetail: ExportToolDetail = request.tool_detail ?? "compact";
  const maxToolChars = request.max_tool_chars ?? 1500;
  const toolCategories: Record<ExportToolCategory, boolean> = {
    read_search: request.tool_categories?.read_search ?? true,
    edit: request.tool_categories?.edit ?? true,
    execute: request.tool_categories?.execute ?? true,
    web_other: request.tool_categories?.web_other ?? true,
    subagent: request.tool_categories?.subagent ?? true,
  };

  const allTurns = source.turns;
  const totalTurns = allTurns.length;
  const turnStops = buildExportTurnStops(totalTurns);
  const defaultStopIndex = defaultExportStopIndex(turnStops);

  let targetTurns: number;
  if (totalTurns === 0) {
    targetTurns = 0;
  } else if (request.max_turns === undefined) {
    targetTurns = turnStops[defaultStopIndex] ?? totalTurns;
  } else if (request.max_turns === 0 || request.max_turns >= totalTurns) {
    targetTurns = totalTurns;
  } else {
    targetTurns = Math.max(1, Math.min(totalTurns, request.max_turns));
  }

  const selectedTurns = targetTurns > 0 ? allTurns.slice(-targetTurns) : [];
  const includedTurns = selectedTurns.length;
  const selectedStopIndex = findClosestStopIndex(turnStops, includedTurns);

  const slotById = new Map<string, SlotSummary>();
  const childSlotByParentItem = new Map<string, SlotSummary>();
  for (const slot of source.slots) {
    slotById.set(slot.id, slot);
    if (slot.kind === "timeline" && slot.parent_item_id) {
      childSlotByParentItem.set(slot.parent_item_id, slot);
    }
  }

  const availableToolCounts: ExportToolCounts = {
    read_search: 0,
    edit: 0,
    execute: 0,
    web_other: 0,
    subagent: 0,
  };
  let availableThinkingCount = 0;
  const allModifiedFiles: string[] = [];

  for (const turn of selectedTurns) {
    for (const item of turn.items) {
      if (item.type === "thinking" && item.text.trim()) {
        availableThinkingCount += 1;
      } else if (item.type === "tool") {
        if (childSlotByParentItem.has(item.id)) {
          availableToolCounts.subagent += 1;
        } else {
          availableToolCounts[toolCategoryOfAapKind(item.kind)] += 1;
          for (const p of extractModifiedFilePaths(item)) {
            if (!allModifiedFiles.includes(p)) allModifiedFiles.push(p);
          }
        }
      } else if (item.type === "slot_ref") {
        availableToolCounts.subagent += 1;
      }
    }
  }

  const blocks: string[] = [];
  let messageCount = 0;
  let toolCount = 0;

  const { session } = source;
  const title = session.title?.trim() || session.id;
  if (includeMetadata) {
    const headerLines: string[] = [`# Conversation Context: ${title}`];
    const metaRows: string[] = [];
    const agentLabel = source.agentName || session.agent.title || session.agent.id;
    if (agentLabel) metaRows.push(`- **Source Agent**: ${agentLabel}`);
    if (source.deviceName) metaRows.push(`- **Source Device**: ${source.deviceName}`);
    if (session.cwd) metaRows.push(`- **Working Directory**: \`${session.cwd}\``);
    if (session.branch) metaRows.push(`- **Git Branch**: \`${session.branch}\``);
    metaRows.push(`- **Session ID**: \`${session.id}\``);
    metaRows.push(`- **Turns Included**: ${includedTurns} / ${totalTurns}`);
    if (exportedAt) metaRows.push(`- **Exported At**: ${exportedAt}`);
    headerLines.push("", ...metaRows);
    blocks.push(headerLines.join("\n"));
  }

  const startTurnNumber = totalTurns - includedTurns + 1;
  for (let i = 0; i < selectedTurns.length; i += 1) {
    const turn = selectedTurns[i]!;
    const turnLines: string[] = [`## Turn ${startTurnNumber + i}`];
    let seenFirstUser = false;
    const turnBlocks: string[] = [];

    const compactCounts: ExportToolCounts = {
      read_search: 0,
      edit: 0,
      execute: 0,
      web_other: 0,
      subagent: 0,
    };
    const compactModifiedFiles: string[] = [];
    const flushCompact = () => {
      const summary = formatCompactToolSummary(compactCounts, compactModifiedFiles);
      if (summary) {
        turnBlocks.push(summary);
        compactCounts.read_search = 0;
        compactCounts.edit = 0;
        compactCounts.execute = 0;
        compactCounts.web_other = 0;
        compactCounts.subagent = 0;
        compactModifiedFiles.length = 0;
      }
    };

    for (const item of turn.items) {
      if (item.type === "user") {
        flushCompact();
        const { text, attachments } = extractUserTextAndAttachments(item.parts, item.command);
        const attLines = includeUserAttachments ? attachments : [];
        if (text || attLines.length > 0) {
          messageCount += 1;
          const heading = seenFirstUser ? "### User (Steer)" : "### User";
          seenFirstUser = true;
          const userSec = [heading];
          if (attLines.length > 0) userSec.push("", ...attLines);
          if (text) userSec.push("", text);
          turnBlocks.push(userSec.join("\n"));
        }
        continue;
      }

      if (item.type === "message") {
        const text = contentPartsToMarkdown(item.parts);
        if (text) {
          flushCompact();
          messageCount += 1;
          turnBlocks.push(`### Assistant\n\n${text}`);
        }
        continue;
      }

      if (item.type === "thinking") {
        if (includeThinking && item.text.trim()) {
          turnBlocks.push(`#### Thinking\n\n${item.text.trim()}`);
        }
        continue;
      }

      if (item.type === "tool") {
        const childSlot = childSlotByParentItem.get(item.id);
        if (childSlot) {
          if (includeTools && toolCategories.subagent) {
            toolCount += 1;
            if (toolDetail === "compact") {
              compactCounts.subagent += 1;
            } else {
              const titleText = childSlot.title || item.title;
              const status = childSlot.status ?? item.status;
              const lines = [`- [subagent] **${titleText}** (${status})`];
              if (childSlot.summary?.trim()) {
                lines.push(`  Task: ${truncateText(childSlot.summary, toolDetail === "summary" ? 240 : maxToolChars)}`);
              }
              const outStr = stringifyToolValue(item.output);
              if (outStr.trim()) {
                lines.push(`  Result: ${truncateText(outStr, toolDetail === "summary" ? 400 : maxToolChars)}`);
              }
              turnBlocks.push(lines.join("\n"));
            }
          }
          continue;
        }
        const cat = toolCategoryOfAapKind(item.kind);
        if (includeTools && toolCategories[cat]) {
          toolCount += 1;
          if (toolDetail === "compact") {
            compactCounts[cat] += 1;
            if (toolCategories.edit) {
              for (const p of extractModifiedFilePaths(item)) {
                if (!compactModifiedFiles.includes(p)) compactModifiedFiles.push(p);
              }
            }
          } else if (toolDetail === "summary") {
            turnBlocks.push(formatToolSummaryLine(item));
          } else {
            turnBlocks.push(formatToolFullBlock(item, maxToolChars));
          }
        }
        continue;
      }

      if (item.type === "slot_ref") {
        if (includeTools && toolCategories.subagent) {
          toolCount += 1;
          if (toolDetail === "compact") {
            compactCounts.subagent += 1;
          } else {
            const slot = slotById.get(item.slot_id);
            const titleText = slot?.title ?? item.title;
            const status = slot?.status ?? "completed";
            const lines = [`- [subagent] **${titleText}** (${status})`];
            if (slot?.summary?.trim()) {
              lines.push(`  Task: ${truncateText(slot.summary, toolDetail === "summary" ? 240 : maxToolChars)}`);
            }
            turnBlocks.push(lines.join("\n"));
          }
        }
        continue;
      }

      if (item.type === "notice" && item.kind === "compaction") {
        if (includeCompactions && item.detail?.trim()) {
          flushCompact();
          turnBlocks.push(`#### Context Compaction Summary\n\n${item.detail.trim()}`);
        }
        continue;
      }
    }
    flushCompact();

    if (turnBlocks.length > 0) {
      turnLines.push("", ...turnBlocks.flatMap((b, idx) => (idx === 0 ? [b] : ["", b])));
      blocks.push(turnLines.join("\n"));
    }
  }

  if (includePlans && source.planEntries.length > 0) {
    const planLines = [
      "## Plan",
      "",
      ...source.planEntries.map((entry) => {
        const box =
          entry.status === "completed"
            ? "[x]"
            : entry.status === "in_progress"
              ? "[~]"
              : entry.status === "skipped"
                ? "[-]"
                : "[ ]";
        return `- ${box} ${entry.text}`;
      }),
    ];
    blocks.push(planLines.join("\n"));
  }

  const markdown = blocks.join("\n\n---\n\n") + (blocks.length ? "\n" : "");
  return {
    session_id: session.id,
    file_name: buildExportFileName(session.title, session.id),
    markdown,
    total_turns: totalTurns,
    included_turns: includedTurns,
    turn_stops: turnStops,
    default_stop_index: defaultStopIndex,
    selected_stop_index: selectedStopIndex,
    message_count: messageCount,
    tool_count: toolCount,
    modified_files: allModifiedFiles,
    char_count: markdown.length,
    estimated_tokens: estimateExportTokens(markdown),
    available_thinking_count: availableThinkingCount,
    available_tool_counts: availableToolCounts,
  };
}

interface CachedExportEntry {
  source: LoadedSessionExportSource;
  fetchedAt: number;
}

/**
 * Short-lived in-memory LRU cache so scrubbing the slider or toggling filters in the Export modal
 * does not re-fetch full session history from the underlying Agent process on every step.
 */
export class SessionExportCache {
  private readonly entries = new Map<string, CachedExportEntry>();
  private readonly maxEntries: number;
  private readonly idleTtlMs: number;
  private readonly runningTtlMs: number;

  constructor(options?: { maxEntries?: number; idleTtlMs?: number; runningTtlMs?: number }) {
    this.maxEntries = options?.maxEntries ?? 12;
    this.idleTtlMs = options?.idleTtlMs ?? 60_000;
    this.runningTtlMs = options?.runningTtlMs ?? 4_000;
  }

  get(sessionId: string, now = Date.now()): LoadedSessionExportSource | null {
    const hit = this.entries.get(sessionId);
    if (!hit) return null;
    const ttl = hit.source.session.status === "running" ? this.runningTtlMs : this.idleTtlMs;
    if (now - hit.fetchedAt > ttl) {
      this.entries.delete(sessionId);
      return null;
    }
    // Refresh LRU order.
    this.entries.delete(sessionId);
    this.entries.set(sessionId, hit);
    return hit.source;
  }

  set(sessionId: string, source: LoadedSessionExportSource, now = Date.now()): void {
    this.entries.delete(sessionId);
    this.entries.set(sessionId, { source, fetchedAt: now });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  invalidate(sessionId?: string): void {
    if (sessionId) this.entries.delete(sessionId);
    else this.entries.clear();
  }
}

const EXPORT_PAGE_SIZE = 200;
const MAX_EXPORT_PAGES = 50;

/**
 * Load all turns (unbudgeted, directly on the work device) plus optional checklist plan entries
 * from an AAP handler for `aa.v3.Device/export_session_context`.
 */
export async function loadSessionExportSource(params: {
  handler: AapHandler;
  compositeSessionId: ID;
  childSessionId: ID;
  mapSession: (raw: Session) => Session;
  mapTurn: (raw: Turn) => Turn;
  onObservedSession?: (raw: Session) => void;
  deviceName?: string;
  agentName?: string;
  ctx: CallOptions;
}): Promise<LoadedSessionExportSource> {
  const { handler, childSessionId, mapSession, mapTurn, onObservedSession, deviceName, agentName, ctx } = params;
  const snap = await handler.getSnapshot(
    {
      session_id: childSessionId,
      max_turns: EXPORT_PAGE_SIZE,
      include_commands: false,
      slot_kinds: ["timeline", "checklist"],
    },
    ctx,
  );
  onObservedSession?.(snap.session);

  const turnMap = new Map<number, Turn>();
  for (const t of snap.turns) {
    turnMap.set(t.seq, mapTurn(t));
  }
  let hasMore = snap.has_more;
  for (let page = 0; page < MAX_EXPORT_PAGES && hasMore; page += 1) {
    let earliestSeq = Number.POSITIVE_INFINITY;
    for (const seq of turnMap.keys()) {
      if (seq < earliestSeq) earliestSeq = seq;
    }
    if (!Number.isFinite(earliestSeq) || earliestSeq <= 0) break;
    const prevSize = turnMap.size;
    const slice = await handler.getTimeline(
      {
        session_id: childSessionId,
        epoch: snap.epoch,
        before_turn_seq: earliestSeq,
        max_turns: EXPORT_PAGE_SIZE,
      },
      ctx,
    );
    for (const t of slice.turns) {
      turnMap.set(t.seq, mapTurn(t));
    }
    hasMore = slice.has_more && turnMap.size > prevSize;
  }

  const turns = [...turnMap.values()].sort((a, b) => a.seq - b.seq);
  const checklistSlot = snap.slots.find((s) => s.kind === "checklist");
  let planEntries: ChecklistEntry[] = [];
  if (checklistSlot) {
    try {
      const slotSnap = await handler.getSlot(
        { session_id: childSessionId, slot_id: checklistSlot.id },
        ctx,
      );
      if (slotSnap.kind === "checklist") {
        planEntries = slotSnap.entries;
      }
    } catch {
      // Optional plan slot; ignore if adapter does not support getSlot.
    }
  }
  return {
    session: mapSession(snap.session),
    deviceName,
    agentName,
    epoch: snap.epoch,
    turns,
    slots: snap.slots,
    planEntries,
  };
}
