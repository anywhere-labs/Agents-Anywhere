"use client"

import { OrchesCliLanding } from "@/components/orches/orches-cli-landing"
import { OrchesWorkspace } from "@/components/orches/orches-workspace"
import { useWorkbenchUi } from "@/components/workbench/workbench-ui"

export default function OrchesPage() {
  const { orchesAssistantEnabled } = useWorkbenchUi()

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {orchesAssistantEnabled ? <OrchesWorkspace mode="draft" /> : <OrchesCliLanding />}
    </div>
  )
}
