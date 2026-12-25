import type { ReactNode } from "react"

import { HelpShell } from "@/components/help/help-shell"

export default function HelpLayout({ children }: { children: ReactNode }) {
  if (process.env.NEXT_PUBLIC_AA_MOBILE_EMBED === "1") {
    return null
  }
  return <HelpShell>{children}</HelpShell>
}
