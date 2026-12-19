"use client"

// Confirmation dialog shown when a user clicks a loopback (`localhost` / `127.0.0.1` / `[::1]`)
// link inside a remote device's conversation or Markdown preview and the port is not forwarded yet.
// Offers one-click private port forwarding into the Side Browser (or external browser on mobile),
// with an explicit fallback to open the original link directly.
import { useCallback, useEffect, useRef, useState } from "react"
import { AlertCircleIcon, ExternalLinkIcon, GlobeIcon, LoaderCircleIcon } from "lucide-react"

import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { inspectRpcError } from "@/lib/errors/rpc-error"
import type {
  DeviceTunnelManager,
  PreviewInfo,
} from "@/lib/mesh/device-tunnel"

type LoopbackTunnelDevice = Parameters<DeviceTunnelManager["listPreviews"]>[0]
import {
  checkServerPreviewsAvailable,
  findActivePreviewForPort,
  isPreviewsUnavailableError,
  markServerPreviewsUnavailable,
  matchRemoteLoopbackLink,
  type RemoteLoopbackLink,
} from "@/lib/workbench/remote-loopback"

export function useRemoteLoopbackLink(params: {
  deviceName: string
  isLocalDevice: boolean
  deviceOnline: boolean
  serverUrl?: string | null
  tunnelManager: DeviceTunnelManager | null
  tunnelDevice: LoopbackTunnelDevice | null
  onOpenOriginal: (url: string) => void
  onOpenPreview: (preview: PreviewInfo, sourceUrl: string) => void | Promise<void>
  onNotifyExisting?: (deviceName: string) => void
}): {
  pending: RemoteLoopbackLink | null
  setPending: (next: RemoteLoopbackLink | null) => void
  openUrl: (url: string) => void
  startForward: (target: RemoteLoopbackLink) => Promise<PreviewInfo>
} {
  const [pending, setPending] = useState<RemoteLoopbackLink | null>(null)
  const latestRef = useRef(params)
  latestRef.current = params
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    setPending(null)
  }, [params.tunnelDevice?.id])

  const openUrl = useCallback((url: string) => {
    const cur = latestRef.current
    const match = matchRemoteLoopbackLink({
      url,
      isLocalDevice: cur.isLocalDevice,
      deviceOnline: cur.deviceOnline,
      signedIn: Boolean(cur.serverUrl),
      hasTunnel: Boolean(cur.tunnelManager && cur.tunnelDevice),
    })
    if (!match) {
      cur.onOpenOriginal(url)
      return
    }
    const { tunnelManager, tunnelDevice, serverUrl, deviceName } = cur
    if (!tunnelManager || !tunnelDevice) {
      cur.onOpenOriginal(url)
      return
    }
    void (async () => {
      const supported = await checkServerPreviewsAvailable(serverUrl)
      if (!mountedRef.current) return
      if (!supported) {
        latestRef.current.onOpenOriginal(url)
        return
      }
      try {
        const res = await tunnelManager.listPreviews(tunnelDevice)
        if (!mountedRef.current) return
        const existing = findActivePreviewForPort(res.previews, match.port)
        if (existing) {
          await latestRef.current.onOpenPreview(existing, match.url)
          latestRef.current.onNotifyExisting?.(deviceName)
          return
        }
        setPending(match)
      } catch (err) {
        if (!mountedRef.current) return
        if (isPreviewsUnavailableError(err)) {
          markServerPreviewsUnavailable(serverUrl)
          latestRef.current.onOpenOriginal(url)
          return
        }
        setPending(match)
      }
    })()
  }, [])

  const startForward = useCallback(async (target: RemoteLoopbackLink): Promise<PreviewInfo> => {
    const { tunnelManager, tunnelDevice, onOpenPreview } = latestRef.current
    if (!tunnelManager || !tunnelDevice) {
      throw new Error("Device tunnel unavailable")
    }
    const created = await tunnelManager.openPreview(tunnelDevice, {
      local_port: target.port,
      local_host: target.host,
      visibility: "private",
    })
    await onOpenPreview(created, target.url)
    return created
  }, [])

  return { pending, setPending, openUrl, startForward }
}

export function RemoteLoopbackDialog({
  target,
  deviceName,
  serverUrl,
  opensInSideBrowser = true,
  onOpenChange,
  onStartForward,
  onOpenOriginal,
}: {
  target: RemoteLoopbackLink | null
  deviceName: string
  serverUrl?: string | null
  /** Desktop/Web opens forwarded previews in the right-hand Side Browser; mobile opens via native browser. */
  opensInSideBrowser?: boolean
  onOpenChange: (open: boolean) => void
  onStartForward: (target: RemoteLoopbackLink) => Promise<PreviewInfo | void>
  onOpenOriginal: (url: string) => void
}) {
  const { t } = useI18n()
  const [forwarding, setForwarding] = useState(false)
  const [errorText, setErrorText] = useState<string | null>(null)

  useEffect(() => {
    setForwarding(false)
    setErrorText(null)
  }, [target?.url])

  const handleForward = async () => {
    if (!target || forwarding) return
    setForwarding(true)
    setErrorText(null)
    try {
      await onStartForward(target)
      onOpenChange(false)
    } catch (err) {
      if (isPreviewsUnavailableError(err)) {
        markServerPreviewsUnavailable(serverUrl)
        setErrorText(t("loopbackPrompt.unavailable"))
      } else {
        setErrorText(inspectRpcError(err).message || t("loopbackPrompt.failed"))
      }
    } finally {
      setForwarding(false)
    }
  }

  return (
    <Dialog
      open={target !== null}
      onOpenChange={(nextOpen) => {
        if (forwarding) return
        onOpenChange(nextOpen)
      }}
    >
      <DialogContent data-slot="remote-loopback-dialog" className="sm:max-w-md">
        <DialogHeader className="pr-8">
          <DialogTitle>{t("loopbackPrompt.title")}</DialogTitle>
          <DialogDescription>
            {opensInSideBrowser
              ? t("loopbackPrompt.descSideBrowser", { device: deviceName })
              : t("loopbackPrompt.descMobile", { device: deviceName })}
          </DialogDescription>
        </DialogHeader>

        {target && (
          <div className="space-y-3">
            <dl className="divide-y divide-border/60 rounded-2xl bg-card px-4 text-sm dark:bg-secondary/45">
              <div className="flex items-center justify-between gap-4 py-2.5">
                <dt className="shrink-0 text-xs text-muted-foreground">{t("loopbackPrompt.deviceLabel")}</dt>
                <dd className="min-w-0 truncate text-right font-medium text-foreground">{deviceName}</dd>
              </div>
              <div className="flex items-start justify-between gap-4 py-2.5">
                <dt className="shrink-0 text-xs text-muted-foreground">{t("loopbackPrompt.urlLabel")}</dt>
                <dd className="min-w-0 font-mono text-xs break-all text-right text-foreground">
                  {target.url}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-4 py-2.5">
                <dt className="shrink-0 text-xs text-muted-foreground">{t("loopbackPrompt.visibilityLabel")}</dt>
                <dd className="text-right text-xs text-muted-foreground">{t("loopbackPrompt.visibilityPrivate")}</dd>
              </div>
            </dl>

            {errorText && (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-2xl bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive"
              >
                <AlertCircleIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                <span className="leading-relaxed">{errorText}</span>
              </div>
            )}
          </div>
        )}

        <DialogFooter className="flex-wrap items-center justify-between gap-2 pt-1 sm:justify-between">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={forwarding || !target}
            onClick={() => {
              if (!target) return
              const rawUrl = target.url
              onOpenChange(false)
              onOpenOriginal(rawUrl)
            }}
          >
            <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
            {t("loopbackPrompt.openOriginal")}
          </Button>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={forwarding}
              onClick={() => onOpenChange(false)}
            >
              {t("common.cancel")}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={forwarding || !target}
              onClick={() => void handleForward()}
            >
              {forwarding ? (
                <LoaderCircleIcon className="size-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <GlobeIcon className="size-3.5" aria-hidden="true" />
              )}
              {forwarding ? t("loopbackPrompt.forwarding") : t("loopbackPrompt.forwardAndOpen")}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
