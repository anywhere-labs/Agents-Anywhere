"use client"

// Manage short revocable public download links (`/d/<code>`) for one non-encrypted Cloud Drive file:
// choose an expiry preset, create & immediately copy the short URL, re-copy active links, or revoke anytime.

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { CheckIcon, CopyIcon, Link2Icon, LoaderCircleIcon, RefreshCwIcon, Trash2Icon } from "lucide-react"
import { toast } from "sonner"

import { driveErrorMessage } from "@/components/drive/drive-labels"
import { RowIcon, driveRowLabel } from "@/components/drive/drive-entry-list"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  ControlApiError,
  createDriveShareLink,
  listDriveShareLinks,
  revokeDriveShareLink,
} from "@/lib/api/control-http"
import type { DriveRow } from "@/lib/drive/entries"
import { intlLocale } from "@/lib/i18n"
import { getMobileBridge } from "@/lib/mobile-embed/bridge"
import { isNativeMobileBridgeActive } from "@/lib/mobile-embed/native-ui"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { DriveShareLinkView } from "@/lib/types/v3"
import { cn } from "@/lib/utils"

type FileRow = Extract<DriveRow, { kind: "file" }>

export interface ShareLinkExpiryPreset {
  id: "1h" | "24h" | "7d" | "file"
  seconds: number | null
  labelKey:
    | "drive.shareLinkPreset1h"
    | "drive.shareLinkPreset24h"
    | "drive.shareLinkPreset7d"
    | "drive.shareLinkPresetFile"
}

export const SHARE_LINK_EXPIRY_PRESETS: readonly ShareLinkExpiryPreset[] = [
  { id: "1h", seconds: 3600, labelKey: "drive.shareLinkPreset1h" },
  { id: "24h", seconds: 86_400, labelKey: "drive.shareLinkPreset24h" },
  { id: "7d", seconds: 7 * 86_400, labelKey: "drive.shareLinkPreset7d" },
  { id: "file", seconds: null, labelKey: "drive.shareLinkPresetFile" },
]

/** Filter out expiry presets longer than the file's remaining lifetime, always keeping "With file". */
export function availableShareLinkPresets(fileExpiresAt: string, nowMs = Date.now()): ShareLinkExpiryPreset[] {
  const remainingSec = Math.max(0, Math.floor((Date.parse(fileExpiresAt) - nowMs) / 1000))
  return SHARE_LINK_EXPIRY_PRESETS.filter(
    (preset) => preset.seconds === null || !Number.isFinite(remainingSec) || preset.seconds < remainingSec
  )
}

function formatExpiryDate(iso: string, locale: "en" | "zh-CN"): string {
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return iso
  return new Intl.DateTimeFormat(intlLocale(locale), {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(ms))
}

function isUnsupportedEndpointError(err: unknown): boolean {
  return err instanceof ControlApiError && (err.status === 404 || err.status === 405) && !err.code.startsWith("drive_")
}

export function DriveShareLinkDialog({
  row,
  open,
  onOpenChange,
}: {
  row: FileRow | null
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const { t, locale } = useI18n()
  const { activeAccount, getFreshAccessToken } = useWorkbench()
  const serverUrl = activeAccount?.serverUrl ?? null

  const presets = useMemo(
    () => (row ? availableShareLinkPresets(row.expiresAt) : [...SHARE_LINK_EXPIRY_PRESETS]),
    [row]
  )
  const defaultPresetId = useMemo<ShareLinkExpiryPreset["id"]>(() => {
    if (presets.some((p) => p.id === "24h")) return "24h"
    return presets[presets.length - 1]?.id ?? "file"
  }, [presets])

  const [selectedPresetId, setSelectedPresetId] = useState<ShareLinkExpiryPreset["id"]>(defaultPresetId)
  const [links, setLinks] = useState<DriveShareLinkView[]>([])
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [unsupported, setUnsupported] = useState(false)
  const [creating, setCreating] = useState(false)
  const [revokingId, setRevokingId] = useState<string | null>(null)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const effectivePreset =
    presets.find((p) => p.id === selectedPresetId) ?? presets.find((p) => p.id === defaultPresetId) ?? presets[0]!

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current)
    }
  }, [])

  const copyText = useCallback(
    async (url: string, linkId: string) => {
      if (isNativeMobileBridgeActive()) {
        getMobileBridge().copy(url)
      } else {
        try {
          await navigator.clipboard.writeText(url)
        } catch {
          toast.error(t("common.copyFailed"))
          return
        }
      }
      setCopiedId(linkId)
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current)
      copiedTimerRef.current = setTimeout(() => setCopiedId((prev) => (prev === linkId ? null : prev)), 2000)
      toast.success(t("drive.shareLinkCopied"), { description: url })
    },
    [t]
  )

  const loadLinks = useCallback(async () => {
    if (!open || !row || !serverUrl) return
    setLoading(true)
    setLoadError(null)
    setUnsupported(false)
    try {
      const token = await getFreshAccessToken()
      const res = await listDriveShareLinks(serverUrl, token, row.id)
      setLinks(res.links)
    } catch (err) {
      if (isUnsupportedEndpointError(err)) {
        setUnsupported(true)
        setLoadError(t("drive.shareLinkUnsupported"))
      } else {
        setLoadError(driveErrorMessage(err, t, row.name))
      }
    } finally {
      setLoading(false)
    }
  }, [getFreshAccessToken, open, row, serverUrl, t])

  useEffect(() => {
    if (!open || !row) return
    setSelectedPresetId(defaultPresetId)
    setLinks([])
    setCopiedId(null)
    void loadLinks()
  }, [defaultPresetId, loadLinks, open, row])

  const handleCreate = async () => {
    if (!row || !serverUrl || creating || unsupported) return
    setCreating(true)
    try {
      const token = await getFreshAccessToken()
      const created = await createDriveShareLink(serverUrl, token, row.id, {
        expiresInSeconds: effectivePreset.seconds,
      })
      setLinks((prev) => [created, ...prev.filter((item) => item.id !== created.id)])
      await copyText(created.url, created.id)
    } catch (err) {
      if (isUnsupportedEndpointError(err)) {
        setUnsupported(true)
        toast.error(t("drive.shareLinkUnsupported"))
      } else {
        toast.error(driveErrorMessage(err, t, row.name))
      }
    } finally {
      setCreating(false)
    }
  }

  const handleRevoke = async (link: DriveShareLinkView) => {
    if (!row || !serverUrl || revokingId) return
    setRevokingId(link.id)
    try {
      const token = await getFreshAccessToken()
      await revokeDriveShareLink(serverUrl, token, row.id, link.id)
      setLinks((prev) => prev.filter((item) => item.id !== link.id))
      toast.success(t("drive.shareLinkRevoked"))
    } catch (err) {
      toast.error(driveErrorMessage(err, t, row.name))
    } finally {
      setRevokingId(null)
    }
  }

  const label = row ? driveRowLabel(row, t) : ""

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[min(680px,calc(100dvh-4rem))] flex-col gap-5 sm:max-w-[35rem]">
        <DialogHeader className="pr-8">
          <DialogTitle className="flex items-center gap-2 text-base font-semibold">
            {row && <RowIcon row={row} />}
            <span className="min-w-0 truncate">{t("drive.shareLinkTitle")}</span>
          </DialogTitle>
          <DialogDescription>{t("drive.shareLinkDesc", { name: label })}</DialogDescription>
        </DialogHeader>

        {row && (
          <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto">
            {/* Create new short link */}
            <div className="flex flex-col gap-3.5 rounded-2xl bg-card p-4 ring-1 ring-border/70">
              <div className="flex flex-col gap-2">
                <span className="text-xs font-medium text-muted-foreground">{t("drive.shareLinkExpiryLabel")}</span>
                <div
                  role="radiogroup"
                  aria-label={t("drive.shareLinkExpiryLabel")}
                  className="flex flex-wrap gap-1.5"
                >
                  {presets.map((preset) => {
                    const active = effectivePreset.id === preset.id
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        disabled={creating || unsupported}
                        onClick={() => setSelectedPresetId(preset.id)}
                        className={cn(
                          "rounded-full px-3 py-1.5 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none disabled:opacity-50",
                          active
                            ? "bg-foreground text-background"
                            : "bg-background text-muted-foreground ring-1 ring-border hover:text-foreground"
                        )}
                      >
                        {t(preset.labelKey)}
                      </button>
                    )
                  })}
                </div>
              </div>

              <Button
                type="button"
                size="sm"
                className="w-full"
                disabled={creating || unsupported || row.encrypted}
                onClick={() => void handleCreate()}
              >
                {creating ? (
                  <LoaderCircleIcon className="size-4 animate-spin" />
                ) : (
                  <Link2Icon className="size-4" />
                )}
                {t("drive.shareLinkCreateAndCopy")}
              </Button>
            </div>

            {/* Active links list */}
            <div className="flex flex-col gap-2.5">
              <div className="flex items-center justify-between gap-2 px-0.5">
                <h3 className="text-xs font-medium text-muted-foreground">{t("drive.shareLinkActiveSection")}</h3>
                {!loading && !unsupported && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={t("common.refresh")}
                    onClick={() => void loadLinks()}
                  >
                    <RefreshCwIcon className="size-3.5" />
                  </Button>
                )}
              </div>

              {loading ? (
                <div className="flex items-center gap-2 rounded-2xl bg-card px-4 py-5 text-xs text-muted-foreground">
                  <LoaderCircleIcon className="size-3.5 animate-spin" />
                  {t("common.loading")}
                </div>
              ) : loadError ? (
                <div
                  role="alert"
                  className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-card px-4 py-3.5 text-xs text-muted-foreground"
                >
                  <span className="min-w-0 flex-1">{loadError}</span>
                  {!unsupported && (
                    <Button type="button" variant="outline" size="xs" onClick={() => void loadLinks()}>
                      {t("wb.retry")}
                    </Button>
                  )}
                </div>
              ) : links.length === 0 ? (
                <p className="rounded-2xl bg-card px-4 py-5 text-center text-xs text-muted-foreground">
                  {t("drive.shareLinkEmpty")}
                </p>
              ) : (
                <ul className="flex flex-col gap-2">
                  {links.map((link) => {
                    const isCopied = copiedId === link.id
                    const isRevoking = revokingId === link.id
                    return (
                      <li
                        key={link.id}
                        data-slot="drive-share-link-item"
                        className="flex flex-col gap-2.5 rounded-2xl bg-card px-3.5 py-3 ring-1 ring-border/70 sm:flex-row sm:items-center sm:justify-between"
                      >
                        <div className="min-w-0 flex-1">
                          <code
                            title={link.url}
                            className="block truncate font-mono text-xs text-foreground select-all"
                          >
                            {link.url}
                          </code>
                          <p className="mt-1 flex flex-wrap items-center gap-x-2 text-xs tabular-nums text-muted-foreground">
                            <span>{t("drive.shareLinkExpiresAt", { when: formatExpiryDate(link.expires_at, locale) })}</span>
                            <span aria-hidden="true">·</span>
                            <span>{t("drive.shareLinkDownloadCount", { count: link.download_count })}</span>
                          </p>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            disabled={isRevoking}
                            onClick={() => void copyText(link.url, link.id)}
                          >
                            {isCopied ? (
                              <CheckIcon className="size-3.5 text-success" />
                            ) : (
                              <CopyIcon className="size-3.5" />
                            )}
                            {isCopied ? t("drive.shareLinkCopiedShort") : t("common.copy")}
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="xs"
                            disabled={isRevoking}
                            className="text-muted-foreground hover:text-destructive"
                            onClick={() => void handleRevoke(link)}
                          >
                            {isRevoking ? (
                              <LoaderCircleIcon className="size-3.5 animate-spin" />
                            ) : (
                              <Trash2Icon className="size-3.5" />
                            )}
                            {t("drive.shareLinkRevoke")}
                          </Button>
                        </div>
                      </li>
                    )
                  })}
                </ul>
              )}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
