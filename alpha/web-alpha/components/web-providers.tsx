"use client"

import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { usePathname } from "next/navigation"
import { ThemeProvider } from "next-themes"
import { useState, type ReactNode } from "react"

import { DesktopHostSync } from "@/components/desktop/desktop-host-sync"
import { HtmlLang } from "@/components/i18n-provider"
import { MobileEmbedProviders } from "@/components/mobile-embed/mobile-embed-providers"
import { Toaster } from "@/components/ui/sonner"
import { TooltipProvider } from "@/components/ui/tooltip"
import { WebContextMenuHost } from "@/components/ui/web-context-menu-host"
import { DriveTransfersProvider } from "@/lib/drive/transfers-context"
import { useKernelPlugin, WebKernelProvider } from "@/lib/kernel"
import { isDesktopApp } from "@/lib/platform/desktop"
import { registerBuiltinWebSlots } from "@/lib/plugins/builtin-web-slots"
import { DesktopHostPlugin } from "@/lib/plugins/desktop-host-plugin"
import { AssistantProvider } from "@/lib/state/assistant-context"
import { WorkbenchProvider } from "@/lib/state/workbench-provider"

/** Mounts `DesktopHostPlugin` post-hydration only when `window.aaDesktop` is active (zero SSR mismatch). */
function DesktopHostPluginMount() {
  const [isDesktop] = useState(() => isDesktopApp())
  useKernelPlugin(DesktopHostPlugin, isDesktop)
  return null
}

export function WebProviders({ children }: { children: ReactNode }) {
  const pathname = usePathname()
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            retry: false,
            refetchOnWindowFocus: false,
            staleTime: 15_000,
          },
        },
      }),
  )

  // Allow local `/embed` browser preview inside `next dev` without spinning up the full web WorkbenchProvider.
  if (pathname === "/embed" || pathname?.startsWith("/embed/")) {
    return <MobileEmbedProviders>{children}</MobileEmbedProviders>
  }

  return (
    <WebKernelProvider mode="web" registerStaticSlots={registerBuiltinWebSlots}>
      <DesktopHostPluginMount />
      <ThemeProvider
        attribute="class"
        defaultTheme="dark"
        enableSystem
        disableTransitionOnChange
      >
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <WorkbenchProvider>
              <DriveTransfersProvider>
                <AssistantProvider>
                  <HtmlLang />
                  <DesktopHostSync />
                  {children}
                  <WebContextMenuHost />
                  <Toaster position="bottom-right" />
                </AssistantProvider>
              </DriveTransfersProvider>
            </WorkbenchProvider>
          </TooltipProvider>
        </QueryClientProvider>
      </ThemeProvider>
    </WebKernelProvider>
  )
}
