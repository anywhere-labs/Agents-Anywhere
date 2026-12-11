"use client"

// Embedded `providers` view (`chrome.route.kind === "providers"`):
// Reuses `<AccountProvidersSettings />` + `<SettingsSyncPinSection />` inside `<MobileProvidersScope>`
// so mobile Settings › 模型供应商 shares the exact same Model Gateway v2 profile sync, Sync Encryption (PIN)
// lock/unlock, and batch apply matrix to online devices.

import { useEffect, useState } from "react"
import { ArrowLeftIcon } from "lucide-react"

import { useI18n } from "@/components/i18n-provider"
import { useMobileEmbed } from "@/components/mobile-embed/mobile-embed-providers"
import { Button } from "@/components/ui/button"
import { AccountProvidersSettings } from "@/components/workbench/account-providers-settings"
import { SettingsSyncPinSection } from "@/components/workbench/settings-sync-pin"
import type { BridgeRoute } from "@/lib/mobile-embed/protocol"
import { MobileProvidersScope } from "@/lib/state/assistant-context"

export default function EmbedProvidersView({ route }: { route: BridgeRoute }) {
  const { t } = useI18n()
  const { bridge } = useMobileEmbed()
  const [subview, setSubview] = useState<"providers" | "syncPin">("providers")

  useEffect(() => {
    bridge.setChromeActions({ actions: [] })
  }, [bridge, route.user_id])

  return (
    <MobileProvidersScope>
      <main
        data-embed-view="providers"
        className="aa-mobile-embed-page mx-auto w-full max-w-2xl px-4 pt-3 pb-10"
      >
        {subview === "syncPin" ? (
          <div className="space-y-4">
            <div>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="-ml-2 gap-1.5 text-muted-foreground"
                onClick={() => setSubview("providers")}
              >
                <ArrowLeftIcon className="size-3.5" aria-hidden="true" />
                {t("settings.nav.providers")}
              </Button>
            </div>
            <SettingsSyncPinSection onClose={() => setSubview("providers")} />
          </div>
        ) : (
          <AccountProvidersSettings onOpenSyncPin={() => setSubview("syncPin")} />
        )}
      </main>
    </MobileProvidersScope>
  )
}
