"use client"

import { DesktopThisComputer } from "@/components/desktop/this-computer"
import { OrchesWorkspace } from "@/components/orches/orches-workspace"
import { NewConversation } from "@/components/workbench/new-conversation"
import { getDesktopBridge } from "@/lib/platform/desktop"
import { useWorkbench } from "@/lib/state/workbench-context"

/** The home view (`/`, and behind the settings dialog at `/settings`). */
export function HomeContent() {
  const { preferences } = useWorkbench()
  // Assistant-first: Orches is the main view (client-experience-proposal §2.2), only when Orches is enabled.
  if (preferences.orchesEnabled !== false && preferences.assistantPrimary) return <OrchesWorkspace mode="draft" />
  // Device-first: home stays cleanly focused on starting a new conversation.
  // Inside Desktop, `<DesktopThisComputer variant="banner" />` renders ONLY when user attention is required
  // (lock conflict, error/stopped Connector, or undecided first-time cloud enrollment).
  if (!getDesktopBridge()) return <NewConversation />
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="mx-auto w-full max-w-3xl shrink-0 px-4 pt-4 empty:hidden sm:px-6">
        <DesktopThisComputer variant="banner" />
      </div>
      <NewConversation />
    </div>
  )
}
