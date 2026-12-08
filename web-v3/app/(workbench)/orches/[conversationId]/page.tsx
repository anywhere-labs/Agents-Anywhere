"use client"

import { OrchesCliLanding } from "@/components/orches/orches-cli-landing"
import { OrchesWorkspace } from "@/components/orches/orches-workspace"
import { useWorkbenchUi } from "@/components/workbench/workbench-ui"
import { useRouteParams } from "@/lib/platform/route-params"

export default function OrchesConversationPage() {
  const { orchesAssistantEnabled } = useWorkbenchUi()
  const params = useRouteParams<{ conversationId: string }>("/orches/[conversationId]")
  const conversationId = decodeURIComponent(params.conversationId ?? "")

  if (!orchesAssistantEnabled) {
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <OrchesCliLanding assistantDisabledNotice />
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <OrchesWorkspace
        mode={conversationId ? "conversation" : "draft"}
        conversationId={conversationId || undefined}
      />
    </div>
  )
}
