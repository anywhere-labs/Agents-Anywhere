// Pure conversation context exporter for Clipboard copy, Markdown download, and Agent handoff.
// Reuses `turnsOf` so steered messages and nested subagent steps stay attached to their parent turns.
import { isUnifiedDiffPatch } from "@/components/conversation/diff"
import { turnsOf, userText } from "@/components/conversation/turns"
import { argumentsText, outputText } from "@/components/conversation/text"
import type {
  AssistantMessage,
  FilePart,
  ImagePart,
  Message,
  SubagentPart,
  ToolKind,
  ToolPart,
  UserMessage,
} from "@/lib/types/v3"

export type ExportToolCategory = "read_search" | "edit" | "execute" | "web_other" | "subagent"
export type ExportToolDetail = "summary" | "full"

export interface ExportContextOptions {
  /** `null` exports all available turns; a positive integer exports the most recent N turns. */
  maxTurns: number | null
  includeMetadata: boolean
  includeUserAttachments: boolean
  includeThinking: boolean
  includeTools: boolean
  toolCategories: Record<ExportToolCategory, boolean>
  toolDetail: ExportToolDetail
  /** Maximum characters kept per tool input/output/diff section when `toolDetail === "full"`. `0` = unlimited. */
  maxToolChars: number
  includePlans: boolean
  includeCompactions: boolean
}

export interface ExportContextMetadata {
  title: string
  sessionId: string
  agentName?: string
  deviceName?: string
  cwd?: string
  branch?: string | null
  exportedAt?: string
}

export interface ExportContextResult {
  markdown: string
  fileName: string
  includedTurns: number
  totalTurns: number
  messageCount: number
  toolCount: number
  charCount: number
  estimatedTokens: number
  /** Counts of each tool category present in the selected turn window (regardless of category toggles). */
  availableToolCounts: Record<ExportToolCategory, number>
  /** Number of thinking blocks present in the selected turn window. */
  availableThinkingCount: number
}

export const DEFAULT_EXPORT_CONTEXT_OPTIONS: ExportContextOptions = {
  maxTurns: null,
  includeMetadata: true,
  includeUserAttachments: true,
  includeThinking: false,
  includeTools: true,
  toolCategories: {
    read_search: true,
    edit: true,
    execute: true,
    web_other: true,
    subagent: true,
  },
  toolDetail: "summary",
  maxToolChars: 1500,
  includePlans: true,
  includeCompactions: true,
}

export function toolCategoryOfKind(kind: ToolKind): Exclude<ExportToolCategory, "subagent"> {
  switch (kind) {
    case "read":
    case "search":
      return "read_search"
    case "edit":
    case "delete":
    case "move":
      return "edit"
    case "execute":
      return "execute"
    case "fetch":
    case "think":
    case "switch_mode":
    case "other":
    default:
      return "web_other"
  }
}

// Matches CJK Unified Ideographs, Hiragana/Katakana, Hangul, and CJK punctuation/fullwidth forms.
const CJK_CHAR_RE = /[\u2E80-\u2EFF\u3000-\u30FF\u31C0-\u31EF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/g

/**
 * Estimates LLM token count for mixed CJK + ASCII/code text.
 * Empirically CJK characters average ~1.5 chars/token across modern BPE tokenizers, while ASCII/code averages ~4 chars/token.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0
  const cjkMatches = text.match(CJK_CHAR_RE)
  const cjkCount = cjkMatches ? cjkMatches.length : 0
  const otherCount = Math.max(0, text.length - cjkCount)
  return Math.max(1, Math.ceil(cjkCount / 1.5 + otherCount / 4))
}

export function buildExportFileName(title: string, sessionId: string): string {
  const base = (title.trim() || sessionId || "context")
    .replace(/[\\/:*?"<>|\s]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48)
  return `handoff-${base || "context"}.md`
}

function truncateText(text: string, limit: number): string {
  const trimmed = text.trim()
  if (!trimmed) return ""
  if (limit <= 0 || trimmed.length <= limit) return trimmed
  return `${trimmed.slice(0, limit)}\n... (truncated, ${trimmed.length} chars total)`
}

function fenceBlock(content: string, lang = ""): string {
  // Pick a fence longer than any backtick run inside `content` so nested code fences never break Markdown.
  const runs = content.match(/`{3,}/g)
  const maxRun = runs ? Math.max(...runs.map((r) => r.length)) : 0
  const fence = "`".repeat(Math.max(3, maxRun + 1))
  return `${fence}${lang}\n${content}\n${fence}`
}

function formatUserAttachments(message: UserMessage): string[] {
  const files = message.parts.filter((p): p is ImagePart | FilePart => p.type === "image" || p.type === "file")
  if (files.length === 0) return []
  return files.map((f) => {
    const label = f.type === "image" ? "image" : f.isFileRef ? "file_ref" : "file"
    const pathPart = f.path ? ` \`${f.path}\`` : ""
    const namePart = f.name && (!f.path || !f.path.endsWith(f.name)) ? ` (${f.name})` : ""
    return `- [${label}]${pathPart}${namePart}`
  })
}

function formatToolSummaryLine(part: ToolPart): string {
  const statusTag = part.status === "completed" ? "ok" : part.status
  const primaryLocation = part.locations?.[0]
    ? part.locations[0].line
      ? `${part.locations[0].path}:${part.locations[0].line}`
      : part.locations[0].path
    : null
  const locSuffix = primaryLocation && !part.title.includes(primaryLocation) ? ` — \`${primaryLocation}\`` : ""
  return `- [tool:${part.kind}] **${part.title}** (${statusTag})${locSuffix}`
}

function formatToolBlock(part: ToolPart, opts: ExportContextOptions): string {
  const header = formatToolSummaryLine(part)
  if (opts.toolDetail === "summary") return header

  const sections: string[] = [header]
  const rawInput = argumentsText(part, part.title)
  if (rawInput) {
    const truncatedInput = truncateText(rawInput, opts.maxToolChars)
    if (truncatedInput) {
      sections.push(`  Input:\n${fenceBlock(truncatedInput)}`)
    }
  }
  if (part.diffs?.length) {
    const diffSummary = part.diffs
      .map((d) => {
        const before = d.old_text ?? ""
        const after = d.new_text ?? ""
        if (isUnifiedDiffPatch(d.old_text, after)) {
          return truncateText(after, opts.maxToolChars)
        }
        const combined = `--- ${d.path}\n+++ ${d.path}\n${before ? `@@ before @@\n${before}\n` : ""}@@ after @@\n${after}`
        return truncateText(combined, opts.maxToolChars)
      })
      .filter(Boolean)
      .join("\n\n")
    if (diffSummary) {
      sections.push(`  Diff:\n${fenceBlock(diffSummary, "diff")}`)
    }
  }
  const rawOutput = outputText(part.output)
  if (rawOutput) {
    const truncatedOutput = truncateText(rawOutput, opts.maxToolChars)
    if (truncatedOutput) {
      sections.push(`  Output:\n${fenceBlock(truncatedOutput)}`)
    }
  }
  return sections.join("\n")
}

function formatSubagentBlock(
  part: SubagentPart,
  subSteps: AssistantMessage[] | undefined,
  opts: ExportContextOptions
): string {
  const stepCount = subSteps?.length ?? part.tool_count ?? 0
  const meta = [part.agent_type, part.status, stepCount > 0 ? `${stepCount} steps` : null].filter(Boolean).join(", ")
  const lines: string[] = [`- [subagent] **${part.title}** (${meta})`]
  if (part.description?.trim()) {
    lines.push(`  Task: ${truncateText(part.description, opts.toolDetail === "summary" ? 240 : opts.maxToolChars)}`)
  }
  if (opts.toolDetail === "full" && subSteps?.length) {
    for (const step of subSteps) {
      const sp = step.parts[0]
      if (sp.type === "tool") {
        lines.push(`  ${formatToolSummaryLine(sp)}`)
      } else if (sp.type === "text" && sp.text.trim()) {
        lines.push(`  Reply: ${truncateText(sp.text, opts.maxToolChars)}`)
      }
    }
  }
  if (part.result?.trim()) {
    const limit = opts.toolDetail === "summary" ? 400 : opts.maxToolChars
    lines.push(`  Result: ${truncateText(part.result, limit)}`)
  }
  return lines.join("\n")
}

export function buildExportContext(
  messages: readonly Message[],
  meta: ExportContextMetadata,
  options: ExportContextOptions = DEFAULT_EXPORT_CONTEXT_OPTIONS
): ExportContextResult {
  const { turns: allTurns } = turnsOf([...messages], [])
  const totalTurns = allTurns.length
  const selectedTurns =
    options.maxTurns !== null && options.maxTurns > 0 && allTurns.length > options.maxTurns
      ? allTurns.slice(-options.maxTurns)
      : allTurns

  const availableToolCounts: Record<ExportToolCategory, number> = {
    read_search: 0,
    edit: 0,
    execute: 0,
    web_other: 0,
    subagent: 0,
  }
  let availableThinkingCount = 0

  for (const turn of selectedTurns) {
    for (const item of turn.items) {
      if (item.role !== "assistant") continue
      const part = item.parts[0]
      if (part.type === "thinking" && part.text.trim()) {
        availableThinkingCount++
      } else if (part.type === "tool") {
        availableToolCounts[toolCategoryOfKind(part.kind)]++
      } else if (part.type === "subagent") {
        availableToolCounts.subagent++
      }
    }
  }

  const blocks: string[] = []
  let messageCount = 0
  let toolCount = 0

  if (options.includeMetadata) {
    const headerLines: string[] = [`# Conversation Context: ${meta.title || meta.sessionId}`]
    const metaRows: string[] = []
    if (meta.agentName) metaRows.push(`- **Source Agent**: ${meta.agentName}`)
    if (meta.deviceName) metaRows.push(`- **Source Device**: ${meta.deviceName}`)
    if (meta.cwd) metaRows.push(`- **Working Directory**: \`${meta.cwd}\``)
    if (meta.branch) metaRows.push(`- **Git Branch**: \`${meta.branch}\``)
    metaRows.push(`- **Session ID**: \`${meta.sessionId}\``)
    metaRows.push(`- **Turns Included**: ${selectedTurns.length} / ${totalTurns}`)
    if (meta.exportedAt) metaRows.push(`- **Exported At**: ${meta.exportedAt}`)
    headerLines.push("", ...metaRows)
    blocks.push(headerLines.join("\n"))
  }

  const startTurnNumber = totalTurns - selectedTurns.length + 1
  for (let i = 0; i < selectedTurns.length; i++) {
    const turn = selectedTurns[i]
    const turnLines: string[] = [`## Turn ${startTurnNumber + i}`]
    let hasTurnContent = false

    if (turn.user) {
      const uText = userText(turn.user).trim()
      const uAttachments = options.includeUserAttachments ? formatUserAttachments(turn.user) : []
      if (uText || uAttachments.length > 0) {
        messageCount++
        hasTurnContent = true
        turnLines.push("", "### User")
        if (uAttachments.length > 0) {
          turnLines.push("", ...uAttachments)
        }
        if (uText) {
          turnLines.push("", uText)
        }
      }
    }

    const assistantBlocks: string[] = []
    for (const item of turn.items) {
      if (item.role === "user") {
        const sText = userText(item).trim()
        const sAttachments = options.includeUserAttachments ? formatUserAttachments(item) : []
        if (sText || sAttachments.length > 0) {
          messageCount++
          const steerLines = ["### User (Steer)"]
          if (sAttachments.length > 0) steerLines.push("", ...sAttachments)
          if (sText) steerLines.push("", sText)
          assistantBlocks.push(steerLines.join("\n"))
        }
        continue
      }

      const part = item.parts[0]
      switch (part.type) {
        case "text": {
          const text = part.text.trim()
          if (text) {
            messageCount++
            assistantBlocks.push(`### Assistant\n\n${text}`)
          }
          break
        }
        case "thinking": {
          const text = part.text.trim()
          if (options.includeThinking && text) {
            assistantBlocks.push(`#### Thinking\n\n${text}`)
          }
          break
        }
        case "tool": {
          const cat = toolCategoryOfKind(part.kind)
          if (options.includeTools && options.toolCategories[cat]) {
            toolCount++
            assistantBlocks.push(formatToolBlock(part, options))
          }
          break
        }
        case "subagent": {
          if (options.includeTools && options.toolCategories.subagent) {
            toolCount++
            assistantBlocks.push(formatSubagentBlock(part, turn.sub.get(part.id), options))
          }
          break
        }
        case "plan": {
          if (options.includePlans && part.entries.length > 0) {
            const planLines = [
              "#### Plan",
              ...part.entries.map((e) => {
                const box = e.status === "completed" ? "[x]" : e.status === "in_progress" ? "[~]" : "[ ]"
                return `- ${box} ${e.content}`
              }),
            ]
            assistantBlocks.push(planLines.join("\n"))
          }
          break
        }
        case "compaction": {
          if (options.includeCompactions && part.summary?.trim()) {
            assistantBlocks.push(`#### Context Compaction Summary\n\n${part.summary.trim()}`)
          }
          break
        }
      }
    }

    if (assistantBlocks.length > 0) {
      hasTurnContent = true
      turnLines.push("", ...assistantBlocks.flatMap((b, idx) => (idx === 0 ? [b] : ["", b])))
    }

    if (hasTurnContent) {
      blocks.push(turnLines.join("\n"))
    }
  }

  const markdown = blocks.join("\n\n---\n\n") + (blocks.length ? "\n" : "")
  return {
    markdown,
    fileName: buildExportFileName(meta.title, meta.sessionId),
    includedTurns: selectedTurns.length,
    totalTurns,
    messageCount,
    toolCount,
    charCount: markdown.length,
    estimatedTokens: estimateTokens(markdown),
    availableToolCounts,
    availableThinkingCount,
  }
}
