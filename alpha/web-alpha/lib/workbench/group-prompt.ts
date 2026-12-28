import { parseXmlAttributes } from "./composer-mentions"

// Only a complete, standalone doorbell may replace a user message. Examples and malformed
// deliveries must stay visible, including their original whitespace and markup.
export function parseGroupPrompt(text: string) {
  if (!text.trimStart().startsWith("<aa-group")) return null
  const match = /^<aa-group\s+([^<>]+)>([\s\S]+)<\/aa-group>$/.exec(text.trim())
  if (!match || !match[2].trim() || /<\/?aa-group\b/.test(match[2])) return null
  const attrs = parseXmlAttributes(match[1])
  if (!attrs || !/^\S+$/.test(attrs.room ?? "") || !/^@[^\s@]+$/.test(attrs.as ?? "")) return null
  const { role, external, unread } = attrs
  if (role !== "primary" && role !== "leader_cc" && role !== "nudge") return null
  if (external !== undefined && external !== "true" && external !== "false") return null
  for (const count of [unread, attrs.seq, attrs["after-seq"]]) {
    if (count !== undefined && (!/^\d+$/.test(count) || !Number.isSafeInteger(Number(count)))) return null
  }
  return {
    title: attrs.title?.trim() || attrs.room,
    role,
    unread: unread === undefined ? undefined : Number(unread),
  } as const
}
