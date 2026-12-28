"use client"
import { useEffect, useState, type Ref } from "react"
import { useI18n } from "@/components/i18n-provider"
import type { PageInfo } from "@/components/conversation/panel-feature"
import { Button } from "@/components/ui/button"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import type { SidePanelTunnelDevice } from "@/lib/plugins/slot-contracts"
import type { ReadFileResult } from "@/lib/types/v3"
import { buildLocalPage } from "@/lib/workbench/local-page"
import { cn } from "@/lib/utils"

export function LocalPagePreview({
  file,
  path,
  manager,
  device,
  phone,
  scripts,
  visible,
  active,
  stage,
  onPageInfo,
  loading,
  more,
}: {
  file: ReadFileResult
  path: string
  manager: DeviceTunnelManager
  device: SidePanelTunnelDevice
  phone: boolean
  scripts: boolean
  visible: boolean
  active: boolean
  stage: Ref<HTMLDivElement>
  onPageInfo?: (path: string, info: PageInfo) => void
  loading: boolean
  more: () => void
}) {
  const { t } = useI18n()
  // A link to a source line must not start a hidden page. After first preview, keep its DOM.
  const [visited, setVisited] = useState(false)
  if (!visited && visible && active) setVisited(true)
  const [page, set] = useState<Awaited<ReturnType<typeof buildLocalPage>>>()
  const { id, mode_hint, presence } = device
  useEffect(() => {
    if (!visited) return
    const controller = new AbortController()
    const target = { id, mode_hint, presence }
    void buildLocalPage(
      file.content,
      path,
      {
        list: (dir) => manager.listDirs(target, dir),
        read: (p, maxBytes) => manager.readFile(target, p, { maxBytes }),
      },
      controller.signal
    )
      .then((result) => {
        if (controller.signal.aborted) return
        set(result)
        onPageInfo?.(path, { title: result.title, cover: result.cover })
      })
      .catch(() => {
        if (!controller.signal.aborted) set({ title: "", cover: undefined, missing: false, src: "" })
      })
    return () => controller.abort()
  }, [visited, id, mode_hint, presence, file.content, manager, path, onPageInfo])
  return (
    <div
      ref={stage}
      className={cn(
        "flex min-h-0 flex-1 flex-col bg-background",
        !visible && "hidden",
        phone && "bg-card py-2 gap-2 overflow-x-auto"
      )}
      data-slot="html-file-viewer"
    >
      {page?.src ? (
        <iframe
          key={String(scripts)}
          title={page.title || path}
          sandbox={scripts ? "allow-scripts" : ""}
          referrerPolicy="no-referrer"
          srcDoc={page.src}
          className={cn(
            "min-h-0 flex-1 border-0 w-full [color-scheme:light] [background-color:Canvas]",
            phone && "min-w-[390px] max-w-[390px] mx-auto rounded-2xl"
          )}
        />
      ) : (
        <p role="status" className="m-auto px-5 py-4 text-center text-sm text-muted-foreground">
          {page ? t("panel.htmlUnavailable") : t("common.loading")}
        </p>
      )}
      {(phone || page?.missing || !file.eof) && (
        <div className="flex flex-wrap items-center justify-center gap-2 px-3 py-1 text-xs text-muted-foreground">
          {phone && <span>390 px</span>}
          {page?.missing && <span>{t("panel.missingAssets")}</span>}
          {!file.eof && (
            <Button size="sm" variant="ghost" disabled={loading} onClick={more}>
              {t("preview.loadMore")}
            </Button>
          )}
        </div>
      )}
    </div>
  )
}
