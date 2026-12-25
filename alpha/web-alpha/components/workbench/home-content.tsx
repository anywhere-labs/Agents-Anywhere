"use client"

import { OrchesWorkspace } from "@/components/orches/orches-workspace"
import { NewConversation } from "@/components/workbench/new-conversation"
import { useWorkbench } from "@/lib/state/workbench-context"

/** The home view (`/`, and behind the settings dialog at `/settings`). */
export function HomeContent() {
  const { preferences } = useWorkbench()
  // Assistant-first: Orches Assistant is the main view only when both Orches & experimental Orches Assistant are enabled.
  if (preferences.orchesEnabled !== false && preferences.orchesAssistantEnabled && preferences.assistantPrimary) {
    return <OrchesWorkspace mode="draft" />
  }
  // Device-first: home stays cleanly focused on starting a new conversation.
  return <NewConversation />
}
