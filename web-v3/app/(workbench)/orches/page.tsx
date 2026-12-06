"use client"

import { OrchesWorkspace } from "@/components/orches/orches-workspace"

export default function OrchesPage() {
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <OrchesWorkspace mode="draft" />
    </div>
  )
}
