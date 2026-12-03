import type { ReactNode } from "react"

import { exportPlaceholderParams } from "@/lib/platform/export-params"
import { PathKeyed } from "@/lib/platform/route-params"

export function generateStaticParams() {
  return exportPlaceholderParams("conversationId")
}

export default function OrchesConversationLayout({ children }: { children: ReactNode }) {
  return <PathKeyed>{children}</PathKeyed>
}
