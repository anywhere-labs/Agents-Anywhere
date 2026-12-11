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
  const nativeSyncPin = route.tab === "syncPin"
  const [subview, setSubview] = useState<"providers" | "syncPin">(() => (nativeSyncPin ? "syncPin" : "providers"))
  const [prevRouteTab, setPrevRouteTab] = useState(route.tab)
  if (route.tab !== prevRouteTab) {
    setPrevRouteTab(route.tab)
    setSubview(route.tab === "syncPin" ? "syncPin" : "providers")
  }

  useEffect(() => {
    bridge.setChromeActions({ actions: [] })
  }, [bridge, route.user_id, route.tab])

  return (
    <MobileProvidersScope>
      <main
        data-embed-view="providers"
        className="aa-mobile-embed-settings mx-auto min-h-full w-full max-w-2xl min-w-0 px-4 pt-3 pb-[max(2.5rem,var(--aa-inset-bottom,env(safe-area-inset-bottom)))]"
      >
        {subview === "syncPin" ? (
          <div className="space-y-4">
            {!nativeSyncPin && (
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
            )}
            <SettingsSyncPinSection onClose={() => (nativeSyncPin ? bridge.navOpenPanel({ tab: "close" }) : setSubview("providers"))} />
          </div>
        ) : (
          <AccountProvidersSettings onOpenSyncPin={() => setSubview("syncPin")} />
        )}
      </main>
    </MobileProvidersScope>
  )
}
