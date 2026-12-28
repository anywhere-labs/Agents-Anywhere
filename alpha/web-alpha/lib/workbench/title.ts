import { parseGroupPrompt } from "@/lib/workbench/group-prompt"
import { parseCompiledComposerPrompt } from "@/lib/workbench/composer-mentions"

/**
 * A new conversation's title, taken from its first message the way chat apps name a chat before anything better is
 * known: the first non-empty line, whitespace collapsed, cut at `max` characters. Empty text gives no title.
 * Compiled `@` mention prompts are resolved to their clean `@label` display text first so raw `<aa-refs>`
 * metadata never leaks into sidebar titles.
 */
export function titleFromMessage(text: string, max = 40): string | undefined {
  const normalized = parseGroupPrompt(text)?.title ?? parseCompiledComposerPrompt(text)?.displayText ?? text
  const line = normalized
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .find((l) => l.length > 0)
  if (!line) return undefined
  const chars = Array.from(line)
  return chars.length > max ? `${chars.slice(0, max).join("").trimEnd()}…` : line
}

// Default names returned by adapters before they know a conversation's title.
const placeholders = new Set(["", "Untitled", "Untitled session", "New session", "New conversation", "新对话"])

export function isInitialTitle(title?: string): boolean {
  return !title || placeholders.has(title.trim())
}

export function conversationTitle(live?: string, summary?: string): string | undefined {
  return live && !isInitialTitle(live) ? live : summary || live
}
