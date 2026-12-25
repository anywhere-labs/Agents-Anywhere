// Single source of truth for building AAP ContentPart payloads and parsing slash command lines.
import type { CommandInvocation, ContentPart } from "@/lib/aap/web-client"

export interface OutgoingAttachmentInput {
  path: string
  name?: string
  mime?: string
  size?: number
}

export interface OutgoingFileRefInput {
  path: string
  label?: string
  start_line?: number
  end_line?: number
}

export function buildAapContentParts(payload: {
  content?: string
  command?: CommandInvocation
  attachments?: readonly OutgoingAttachmentInput[]
  file_refs?: readonly OutgoingFileRefInput[]
}): ContentPart[] {
  const parts: ContentPart[] = []
  if (payload.content) {
    parts.push({ type: "text", text: payload.content })
  }
  for (const ref of payload.file_refs ?? []) {
    parts.push({
      type: "file_ref",
      path: ref.path,
      ...(ref.label ? { label: ref.label } : {}),
      ...(ref.start_line != null ? { start_line: ref.start_line } : {}),
      ...(ref.end_line != null ? { end_line: ref.end_line } : {}),
    })
  }
  for (const att of payload.attachments ?? []) {
    parts.push({
      type: "attachment",
      path: att.path,
      ...(att.mime ? { media_type: att.mime } : {}),
      ...(att.name ? { name: att.name } : {}),
      ...(att.size != null ? { size_bytes: att.size } : {}),
    })
  }
  if (parts.length === 0 && !payload.command) {
    parts.push({ type: "text", text: "" })
  }
  return parts
}

const SLASH_COMMAND_LINE_RE = /^\/([a-z][\w:.-]*)(?:\s+([\s\S]*))?$/i

export function parseSlashCommandLine(line: string): { name: string; args: string } | null {
  const m = SLASH_COMMAND_LINE_RE.exec(line.trim())
  if (!m) return null
  return { name: m[1], args: (m[2] ?? "").trim() }
}

export function findMatchingCommand<T extends { name: string }>(
  commands: readonly T[],
  line: string
): { command: T; args: string } | null {
  const parsed = parseSlashCommandLine(line)
  if (!parsed) return null
  const needle = parsed.name.toLowerCase()
  const command = commands.find((c) => c.name.replace(/^\//, "").toLowerCase() === needle)
  return command ? { command, args: parsed.args } : null
}

export function formatCommandInvocationText(command: CommandInvocation): string {
  const cmdName = command.name.replace(/^\//, "")
  const args = command.args?.trim()
  return args ? `/${cmdName} ${args}` : `/${cmdName}`
}
