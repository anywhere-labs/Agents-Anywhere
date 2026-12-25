"use client"

// Embedded `orches` view (`chrome.route.kind === "orches"`):
// Reuses `OrchesCliLanding` in `embedMode` so iOS and Android users can read the guided Orches overview
// and one-click install / sync / uninstall Orches CLI & Agent Skills on any connected owned computer.

import { useEffect } from "react"

import { useI18n } from "@/components/i18n-provider"
import { useMobileEmbed } from "@/components/mobile-embed/mobile-embed-providers"
import { OrchesCliLanding } from "@/components/orches/orches-cli-landing"
import type { BridgeRoute } from "@/lib/mobile-embed/protocol"

export default function EmbedOrchesView({ route }: { route: BridgeRoute }) {
  const { t } = useI18n()
  const { bridge } = useMobileEmbed()

  useEffect(() => {
    bridge.setChromeActions({
      title: t("orches.cliTitle"),
      actions: [],
    })
  }, [bridge, route.kind, t])

  return (
    <main data-embed-view="orches" className="aa-mobile-embed-page min-w-0 w-full">
      <OrchesCliLanding
        embedMode
        onTryNewSession={() => bridge.navOpenNewSession()}
        onOpenExternalUrl={(url) => bridge.navOpenLink(url)}
        onPairDevice={(deviceId) => bridge.navPairDevice(deviceId)}
      />
    </main>
  )
}
