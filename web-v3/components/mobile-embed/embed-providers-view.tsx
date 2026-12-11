"use client"

// Embedded `providers` view (`chrome.route.kind === "providers"`):
// Reuses `<AccountProvidersSettings />` inside a lightweight `<AssistantProvider>` scope
// (with SSE disabled in mobile embed mode) so mobile Settings › 模型供应商 shares the exact
// same BYOK provider sync, KEK/DEK passphrase lock/unlock, and batch push to online devices.

import { useEffect } from "react"

import { useMobileEmbed } from "@/components/mobile-embed/mobile-embed-providers"
import { AccountProvidersSettings } from "@/components/workbench/account-providers-settings"
import type { BridgeRoute } from "@/lib/mobile-embed/protocol"
import { MobileProvidersScope } from "@/lib/state/assistant-context"

export default function EmbedProvidersView({ route }: { route: BridgeRoute }) {
  const { bridge } = useMobileEmbed()

  useEffect(() => {
    bridge.setChromeActions({ actions: [] })
  }, [bridge, route.user_id])

  return (
    <MobileProvidersScope>
      <main
        data-embed-view="providers"
        className="aa-mobile-embed-page mx-auto w-full max-w-2xl px-4 pt-3 pb-10"
      >
        <AccountProvidersSettings />
      </main>
    </MobileProvidersScope>
  )
}
