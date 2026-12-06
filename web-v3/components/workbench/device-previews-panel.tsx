"use client"

// Unified Device Port Previews Panel (`aa.v3.Previews`: `list`, `open`, `update`, `close`, `watch`, spec §4.4 & §5).
// Explicitly warns on encrypted devices that only the selected HTTP preview port transits the preview gateway.

import { useCallback, useEffect, useState } from "react"
import {
  CopyIcon,
  ExternalLinkIcon,
  GlobeIcon,
  LoaderCircleIcon,
  LockIcon,
  PlusIcon,
  RefreshCwIcon,
  Trash2Icon,
} from "lucide-react"
import { toast } from "sonner"

import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import type { DeviceTunnelManager, PreviewInfo } from "@/lib/mesh/device-tunnel"
import { openContextMenu } from "@/lib/platform/context-menu"
import { getDesktopBridge, isDesktopApp } from "@/lib/platform/desktop"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { DeviceRecord } from "@/lib/types/v3"

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">

export function DevicePreviewsPanel({
  tunnelManager,
  device,
  online,
  encrypted,
}: {
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  online: boolean
  encrypted: boolean
}) {
  const { t, locale } = useI18n()
  const { activeAccount, desktopState, isLocalDevice } = useWorkbench()
  const isLocal = Boolean(device && isLocalDevice(device.id))
  const offlineDesktop =
    (isDesktopApp() && !activeAccount) || (isLocal && !desktopState?.status?.online)
  const [previews, setPreviews] = useState<PreviewInfo[]>([])
  const [loading, setLoading] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [portInput, setPortInput] = useState("")
  const [hostInput, setHostInput] = useState("127.0.0.1")
  const [titleInput, setTitleInput] = useState("")
  const [visibility, setVisibility] = useState<"private" | "public">("private")

  const reload = useCallback(async () => {
    if (!tunnelManager || !device || !online || offlineDesktop) return
    setLoading(true)
    setError(null)
    try {
      const res = await tunnelManager.listPreviews(device)
      setPreviews(res.previews)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [device, offlineDesktop, online, tunnelManager])

  useEffect(() => {
    if (!tunnelManager || !device || !online || offlineDesktop) return
    const abort = new AbortController()
    ;(async () => {
      try {
        for await (const ev of tunnelManager.watchPreviews(device, abort.signal)) {
          if (abort.signal.aborted) break
          if (ev.type === "snapshot" && ev.previews) {
            setPreviews(ev.previews)
            setError(null)
          } else if ((ev.type === "opened" || ev.type === "updated") && ev.preview) {
            setPreviews((prev) => {
              const idx = prev.findIndex((p) => p.preview_id === ev.preview!.preview_id)
              if (idx < 0) return [ev.preview!, ...prev]
              const next = prev.slice()
              next[idx] = ev.preview!
              return next
            })
          } else if (ev.type === "closed" && ev.preview_id) {
            setPreviews((prev) => prev.filter((p) => p.preview_id !== ev.preview_id))
          } else if (ev.type === "error") {
            const msg = ev.error || "Preview tunnel error"
            if (ev.preview_id) {
              setPreviews((prev) =>
                prev.map((p) =>
                  p.preview_id === ev.preview_id ? { ...p, status: "error", error: msg } : p
                )
              )
            }
            setError(msg)
            toast.error(msg)
          }
        }
      } catch {
        if (!abort.signal.aborted) void reload()
      }
    })()
    return () => abort.abort()
  }, [device, offlineDesktop, online, reload, tunnelManager])

  const openUrl = (url: string) => {
    const bridge = getDesktopBridge()
    if (bridge) {
      void bridge.openExternal(url)
    } else {
      window.open(url, "_blank", "noopener,noreferrer")
    }
  }

  const handleOpen = async () => {
    if (!tunnelManager || !device) return
    const port = Number.parseInt(portInput.trim(), 10)
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      toast.error(t("previews.invalidPort"))
      return
    }
    setSubmitting(true)
    try {
      const created = await tunnelManager.openPreview(device, {
        local_port: port,
        local_host: hostInput.trim() || "127.0.0.1",
        visibility,
        ...(titleInput.trim() ? { title: titleInput.trim() } : {}),
      })
      setPreviews((prev) => [created, ...prev.filter((p) => p.preview_id !== created.preview_id)])
      setPortInput("")
      setTitleInput("")
      toast.success(t("previews.opened"))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  const toggleVisibility = async (p: PreviewInfo) => {
    if (!tunnelManager || !device) return
    const nextVis = p.visibility === "private" ? "public" : "private"
    try {
      const updated = await tunnelManager.updatePreview(device, {
        preview_id: p.preview_id,
        visibility: nextVis,
      })
      setPreviews((prev) => prev.map((x) => (x.preview_id === updated.preview_id ? updated : x)))
      toast.success(t("common.saved"))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleClose = async (previewId: string) => {
    if (!tunnelManager || !device) return
    try {
      await tunnelManager.closePreview(device, previewId)
      setPreviews((prev) => prev.filter((p) => p.preview_id !== previewId))
      toast.success(t("previews.closed"))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  if (!online) {
    return (
      <div className="py-16 text-center text-sm text-muted-foreground">
        {t("newConv.offline")}
      </div>
    )
  }

  if (offlineDesktop) {
    return (
      <div className="flex flex-col items-center justify-center py-16 text-center">
        <GlobeIcon className="size-7 stroke-[1.5] text-muted-foreground" />
        <p className="mt-3 max-w-md text-sm leading-relaxed text-muted-foreground">
          {t("previews.offlineDesktopHint")}
        </p>
      </div>
    )
  }

  return (
    <div className="space-y-4">
      {encrypted && (
        <div className="flex items-start gap-2 px-1 text-xs text-muted-foreground">
          <LockIcon className="mt-0.5 size-3.5 shrink-0 text-warning" />
          <span>{t("previews.encryptedNotice")}</span>
        </div>
      )}

      <form
        className="flex flex-wrap items-center gap-2 rounded-card bg-card p-4"
        onSubmit={(e) => {
          e.preventDefault()
          void handleOpen()
        }}
      >
        <Input
          value={hostInput}
          onChange={(e) => setHostInput(e.target.value)}
          placeholder="127.0.0.1"
          aria-label={t("previews.host")}
          className="h-9 w-36 font-mono text-xs"
        />
        <Input
          value={portInput}
          onChange={(e) => setPortInput(e.target.value)}
          placeholder={t("previews.portPlaceholder")}
          aria-label={t("previews.port")}
          inputMode="numeric"
          className="h-9 w-28 font-mono text-xs"
        />
        <Input
          value={titleInput}
          onChange={(e) => setTitleInput(e.target.value)}
          placeholder={t("previews.titlePlaceholder")}
          aria-label={t("previews.titlePlaceholder")}
          className="h-9 min-w-36 flex-1 text-xs"
        />
        <div className="flex items-center gap-1 rounded-xl bg-background p-1">
          <Button
            type="button"
            variant={visibility === "private" ? "secondary" : "ghost"}
            size="xs"
            onClick={() => setVisibility("private")}
          >
            <LockIcon className="size-3" />
            {t("previews.private")}
          </Button>
          <Button
            type="button"
            variant={visibility === "public" ? "secondary" : "ghost"}
            size="xs"
            onClick={() => setVisibility("public")}
          >
            <GlobeIcon className="size-3" />
            {t("previews.public")}
          </Button>
        </div>
        <Button type="submit" size="sm" disabled={submitting || !portInput.trim()}>
          {submitting ? (
            <LoaderCircleIcon className="size-3.5 animate-spin" />
          ) : (
            <PlusIcon className="size-3.5" />
          )}
          {t("previews.open")}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={t("common.refresh")}
          onClick={() => void reload()}
        >
          <RefreshCwIcon className={loading ? "size-3.5 animate-spin" : "size-3.5"} />
        </Button>
      </form>

      {error && <p className="px-1 text-xs text-destructive">{error}</p>}

      {previews.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-14 text-center">
          <GlobeIcon className="size-7 stroke-[1.5] text-muted-foreground" />
          <p className="mt-3 text-sm text-muted-foreground">{t("previews.empty")}</p>
        </div>
      ) : (
        <div className="space-y-2">
          {previews.map((p) => (
            <div
              key={p.preview_id}
              onContextMenu={(e) =>
                openContextMenu(e, [
                  {
                    id: "visit",
                    label: t("previews.visit"),
                    icon: "external-link",
                    onSelect: () => openUrl(p.url),
                  },
                  {
                    id: "copy-url",
                    label: t("panel.copyUrl"),
                    icon: "link",
                    onSelect: () =>
                      void navigator.clipboard
                        ?.writeText(p.url)
                        .then(() => toast.success(t("common.copied")))
                        .catch(() => toast.error(t("common.copyFailed"))),
                  },
                  {
                    id: "toggle-visibility",
                    label: p.visibility === "private" ? t("previews.makePublic") : t("previews.makePrivate"),
                    icon: p.visibility === "private" ? "globe" : "lock",
                    onSelect: () => void toggleVisibility(p),
                  },
                  { type: "separator" },
                  {
                    id: "close",
                    label: t("previews.close"),
                    icon: "trash",
                    destructive: true,
                    onSelect: () => void handleClose(p.preview_id),
                  },
                ])
              }
              className="flex flex-wrap items-center gap-3 rounded-card bg-card px-4 py-3"
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="truncate text-sm font-medium text-foreground">
                    {p.title || `${p.local_host}:${p.local_port}`}
                  </span>
                  <Badge variant="secondary" className="font-mono text-xs tabular-nums">
                    {p.local_host}:{p.local_port}
                  </Badge>
                  <Badge variant={p.visibility === "public" ? "destructive" : "outline"} className="gap-1">
                    {p.visibility === "public" ? (
                      <GlobeIcon className="size-3" />
                    ) : (
                      <LockIcon className="size-3" />
                    )}
                    {p.visibility === "public" ? t("previews.public") : t("previews.private")}
                  </Badge>
                  {p.status && p.status !== "active" && (
                    <Badge variant={p.status === "error" ? "destructive" : "warning"}>{p.status}</Badge>
                  )}
                </div>
                <div className="mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                  <span className="truncate font-mono">{p.url}</span>
                  {p.expires_at && (
                    <span className="shrink-0 tabular-nums">
                      {t("previews.expiresAt", {
                        time: new Date(p.expires_at).toLocaleTimeString(locale === "zh-CN" ? "zh-CN" : "en-US", {
                          hour: "2-digit",
                          minute: "2-digit",
                        }),
                      })}
                    </span>
                  )}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <Button
                  variant="outline"
                  size="xs"
                  onClick={() => void toggleVisibility(p)}
                >
                  {p.visibility === "private" ? t("previews.makePublic") : t("previews.makePrivate")}
                </Button>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t("common.copy")}
                  onClick={() =>
                    void navigator.clipboard
                      ?.writeText(p.url)
                      .then(() => toast.success(t("common.copied")))
                      .catch(() => toast.error(t("common.copyFailed")))
                  }
                >
                  <CopyIcon className="size-3.5" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t("previews.visit")}
                  onClick={() => openUrl(p.url)}
                >
                  <ExternalLinkIcon className="size-3.5" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  className="text-destructive hover:text-destructive"
                  aria-label={t("previews.close")}
                  onClick={() => void handleClose(p.preview_id)}
                >
                  <Trash2Icon className="size-3.5" />
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
