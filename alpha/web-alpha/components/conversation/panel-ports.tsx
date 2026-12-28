"use client"

import { useState } from "react"
import { ChevronRight, Copy, ExternalLink, Globe, LockKeyhole, Monitor, Trash2 } from "lucide-react"
import { toast } from "sonner"
import type { ListeningPortInfo, PreviewInfo } from "@/lib/mesh/device-tunnel"
import { Button } from "@/components/ui/button"
import { PanelMore, panelRow } from "@/components/workbench/panel-controls"
import { useI18n } from "@/components/i18n-provider"
import { cn } from "@/lib/utils"

export function endpoint(host: string, port: number) {
  const normalized = host.toLowerCase()
  return (
    (["localhost", "::1", "[::1]", "127.0.0.1", ""].includes(normalized) ? "localhost" : normalized) +
    ":" +
    port
  )
}

// Both sources describe one device. Prefer an active preview over a stale/starting entry.
export function portRows(ports: ListeningPortInfo[], previews: PreviewInfo[]) {
  const rows = new Map<string, { port?: ListeningPortInfo; preview?: PreviewInfo }>()
  for (const preview of previews) {
    if (preview.status === "closed") continue
    const id = endpoint(preview.local_host, preview.local_port)
    if (!rows.has(id) || (rows.get(id)?.preview?.status !== "active" && preview.status === "active"))
      rows.set(id, { preview })
  }
  for (const port of ports) {
    const id = endpoint(port.host, port.port)
    if (!rows.get(id)?.port) rows.set(id, { ...rows.get(id), port })
  }
  return rows
}

export function PanelPorts({
  rows,
  direct,
  available,
  busy,
  visit,
  forward,
  external,
  close,
}: {
  rows: ReturnType<typeof portRows>
  direct?: (port: ListeningPortInfo) => void
  available: boolean
  busy: boolean
  visit: (preview: PreviewInfo) => void
  forward: (port: ListeningPortInfo) => void
  external: (preview: PreviewInfo) => void
  close: (id: string) => void
}) {
  const { t } = useI18n()
  const [ask, set] = useState("")
  return [...rows].map(([id, { preview, port }]) => {
    const Icon = !preview ? Monitor : preview.visibility === "private" ? LockKeyhole : Globe
    const label = !preview
      ? t("panel.localOnly")
      : preview.visibility === "private"
        ? t("previews.private")
        : t("previews.public")
    const confirm = () => set(ask === id ? "" : id)
    return (
      <div key={id}>
        <div className="flex items-center gap-1">
          <button
            type="button"
            title={id}
            onClick={() => (preview ? visit(preview) : port && direct ? direct(port) : confirm())}
            disabled={busy}
            className={cn(panelRow, "flex-1 min-w-0 h-12 gap-3")}
          >
            <Icon className="size-[17px] shrink-0 text-muted-foreground" strokeWidth={1.6} />
            <span className="w-12 tabular-nums shrink-0">{preview?.local_port ?? port?.port}</span>
            <span className="truncate text-muted-foreground">
              {preview?.title || port?.process_name || id.split(":")[0]}
            </span>
            <span className="ml-auto shrink-0 text-muted-foreground text-xs">
              {preview?.status === "error" ? t("panel.failed") : label}
            </span>
            {!preview && <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />}
          </button>
          {preview ? (
            <PanelMore
              title={id}
              items={[
                [
                  Copy,
                  t("common.copy"),
                  () =>
                    void navigator.clipboard
                      ?.writeText(preview.url)
                      .then(() => toast.success(t("common.copied")))
                      .catch(() => toast.error(t("common.copyFailed"))),
                ],
                [ExternalLink, t("previews.visit"), () => external(preview)],
                [Trash2, t("previews.close"), () => close(preview.preview_id)],
              ]}
            />
          ) : (
            direct && available && <PanelMore items={[[LockKeyhole, t("panel.enablePrivate"), confirm]]} />
          )}
        </div>
        {!preview && port && ask === id && (
          <div className="p-4 bg-card rounded-2xl flex flex-col gap-2 my-1 text-sm">
            {available && (
              <div className="flex items-center gap-2 font-medium">
                <LockKeyhole strokeWidth={1.6} className="size-4" />
                {t("panel.enablePrivate")}
              </div>
            )}
            <p className="text-muted-foreground break-words">
              {available ? t("panel.privateHint", { host: id }) : t("previews.needsCloudForFrp")}
            </p>
            <div className="flex items-center gap-1 justify-end mt-2">
              <Button size="sm" variant="ghost" onClick={() => set("")}>
                {t("common.cancel")}
              </Button>
              {available && (
                <Button
                  size="sm"
                  disabled={busy}
                  onClick={() => {
                    set("")
                    forward(port)
                  }}
                >
                  {t("panel.enableOpen")}
                </Button>
              )}
            </div>
          </div>
        )}
      </div>
    )
  })
}
