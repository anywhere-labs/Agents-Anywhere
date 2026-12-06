"use client"

import { OrchesWorkspace } from "@/components/orches/orches-workspace"

/**
 * Backward-compatible re-export of the redesigned Orches workspace.
 */
export function AssistantPanel({
  conversationId,
}: {
  compact?: boolean
  onClose?: () => void
  conversationId?: string
}) {
  return (
    <OrchesWorkspace
      mode={conversationId ? "conversation" : "draft"}
      conversationId={conversationId}
    />
  )
}
