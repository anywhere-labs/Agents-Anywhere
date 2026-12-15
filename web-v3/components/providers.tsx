"use client"

import type { ReactNode } from "react"

import { MobileEmbedProviders } from "@/components/mobile-embed/mobile-embed-providers"
import { WebProviders } from "@/components/web-providers"

export function Providers({ children }: { children: ReactNode }) {
  // Compile-time branch for `AA_MOBILE_EMBED=1`: Next.js dead-code-eliminates `WebProviders`
  // (including WorkbenchProvider, AssistantProvider / QuickJS-WASM / Pi-Agent-Core, Toaster,
  // WebContextMenuHost, and DesktopHostSync) from the mobile static export bundle.
  if (process.env.NEXT_PUBLIC_AA_MOBILE_EMBED === "1") {
    return <MobileEmbedProviders>{children}</MobileEmbedProviders>
  }

  return <WebProviders>{children}</WebProviders>
}
