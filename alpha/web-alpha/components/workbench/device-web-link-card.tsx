"use client"

// "Open Device in Browser" action card inside Device Settings › General.
// Visible strictly inside unrestricted native App hosts (Android / Desktop) for owned cloud devices
// when a valid http(s) web workbench origin can be resolved; hidden on iOS (App Store Guideline 3.1.1),
// in regular web browsers, and for LAN-only or shared devices.

import { useEffect, useState, useSyncExternalStore } from "react"
import { ExternalLinkIcon } from "lucide-react"
import { toast } from "sonner"

import { resolveMobileHelpOrigin } from "@/components/help/help-learn-more-link"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Card, Group, Row } from "@/components/workbench/settings-parts"
import { inspectRpcError } from "@/lib/errors/rpc-error"
import { useHostMirror } from "@/lib/kernel"
import { getMobileBridge, isNativeMobileBridgeActive } from "@/lib/mobile-embed/bridge"
import { useModelCredentialsRestricted } from "@/lib/mobile-embed/policy"
import { getDesktopBridge } from "@/lib/platform/desktop"
import { useOptionalWorkbench } from "@/lib/state/workbench-context"

function stripTrailingSlashes(path: string): string {
  let out = path
  while (out.endsWith("/")) {
    out = out.slice(0, -1)
  }
  return out
}

function normalizeWebOriginBase(raw: string | null | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i)
    if (code <= 0x20 || code === 0x7f) return null
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return null
  }
  const proto = parsed.protocol.toLowerCase()
  if (proto !== "http:" && proto !== "https:") return null
  if (!parsed.hostname) return null
  if (parsed.hostname.toLowerCase() === "appassets.androidplatform.net") return null

  let basePath = stripTrailingSlashes(parsed.pathname)
  const lowered = basePath.toLowerCase()
  if (lowered === "/api/control") {
    basePath = ""
  } else if (lowered.endsWith("/api/control")) {
    basePath = stripTrailingSlashes(basePath.slice(0, -"/api/control".length))
  } else if (lowered === "/control") {
    basePath = ""
  } else if (lowered.endsWith("/control")) {
    basePath = stripTrailingSlashes(basePath.slice(0, -"/control".length))
  }
  return `${parsed.origin}${basePath}`
}

/**
 * Resolves the target Web Workbench device URL (`${origin}/devices/${encodeURIComponent(deviceId)}`),
 * prioritizing explicit `webOrigin` (e.g. from native `BridgeRoute.web_origin` or `/auth/config`)
 * and falling back to `serverUrl` with any trailing `/api/control` or `/control` suffix stripped
 * (matching iOS `HelpURLResolver.swift`). Strictly permits only `http:` / `https:` schemes.
 */
export function resolveDeviceWebUrl(params: {
  deviceId: string
  webOrigin?: string | null
  serverUrl?: string | null
}): string | null {
  const id = params.deviceId.trim()
  if (!id) return null
  const base =
    normalizeWebOriginBase(params.webOrigin) ?? normalizeWebOriginBase(params.serverUrl)
  if (!base) return null
  return `${base}/devices/${encodeURIComponent(id)}`
}

const subscribeNoop = () => () => {}

function getIsAppHost(): boolean {
  return isNativeMobileBridgeActive() || Boolean(getDesktopBridge())
}

export function DeviceWebLinkCard({
  deviceId,
  isLan,
  isShared,
  webOrigin,
}: {
  deviceId: string
  isLan: boolean
  isShared: boolean
  webOrigin?: string | null
}) {
  const { t } = useI18n()
  const hideModelCredentials = useModelCredentialsRestricted()
  const mirrorWebOrigin = useHostMirror((s) => s.route?.web_origin ?? null)
  const workbenchServerUrl = useOptionalWorkbench()?.activeAccount?.serverUrl ?? null
  const isAppHost = useSyncExternalStore(subscribeNoop, getIsAppHost, () => false)
  const [resolvedMobileOrigin, setResolvedMobileOrigin] = useState<string | null>(null)

  const explicitOrigin = webOrigin ?? mirrorWebOrigin
  const needsMobileOriginLookup =
    !hideModelCredentials &&
    isAppHost &&
    !isLan &&
    !isShared &&
    !explicitOrigin &&
    isNativeMobileBridgeActive()

  useEffect(() => {
    if (!needsMobileOriginLookup) return
    let alive = true
    void resolveMobileHelpOrigin().then((origin) => {
      if (alive) setResolvedMobileOrigin(origin)
    })
    return () => {
      alive = false
    }
  }, [needsMobileOriginLookup])

  if (hideModelCredentials || !isAppHost || isLan || isShared) return null

  const targetUrl = resolveDeviceWebUrl({
    deviceId,
    webOrigin: explicitOrigin ?? resolvedMobileOrigin,
    serverUrl: workbenchServerUrl,
  })
  if (!targetUrl) return null

  const handleOpen = () => {
    if (isNativeMobileBridgeActive()) {
      getMobileBridge().navOpenLink(targetUrl)
      return
    }
    const desktopBridge = getDesktopBridge()
    if (desktopBridge) {
      void desktopBridge.openExternal(targetUrl).catch((err) => {
        toast.error(inspectRpcError(err).message)
      })
    }
  }

  return (
    <Group>
      <Card>
        <Row
          label={t("device.openInBrowserTitle")}
          hint={t("device.openInBrowserDesc")}
        >
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleOpen}
          >
            <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
            {t("device.openInBrowserAction")}
          </Button>
        </Row>
      </Card>
    </Group>
  )
}
