"use client"

import { OrchesWorkspace } from "@/components/orches/orches-workspace"
import { useRouteParams } from "@/lib/platform/route-params"

export default function OrchesConversationPage() {
  const params = useRouteParams<{ conversationId: string }>("/orches/[conversationId]")
  const conversationId = decodeURIComponent(params.conversationId ?? "")
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <OrchesWorkspace
        mode={conversationId ? "conversation" : "draft"}
        conversationId={conversationId || undefined}
      />
    </div>
  )
}
