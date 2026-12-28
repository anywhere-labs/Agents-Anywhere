"use client"

import { classifyPreviewFile, languageForPath } from "@/lib/workbench/file-lang"
import {
  FileArchiveIcon,
  FileAudioIcon,
  FileCodeIcon,
  FileIcon,
  FileJsonIcon,
  FileSpreadsheetIcon,
  FileTextIcon,
  FileVideoIcon,
  GlobeIcon,
  ImageIcon,
  ChevronRight,
  FileCode,
  Folder,
} from "lucide-react"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { devicePathDirName, devicePathBaseName } from "@/lib/workbench/tree"
import { shortPath, fileKey } from "@/lib/workbench/panel-files"
import { cn } from "@/lib/utils"

export type ViewMode = "rendered" | "source" | "table" | "tree" | "formatted"
export function FileLocation({
  path,
  cwd,
  page,
  directory = false,
  open,
}: {
  path: string
  cwd?: string
  page: boolean
  directory?: boolean
  open: (dir: string) => void
}) {
  const { t } = useI18n()
  const dir = directory ? path : devicePathDirName(path) || cwd || "."
  const folders = [dir]
  let current = dir
  while (folders.length < 4 && (!cwd || fileKey(current) !== fileKey(cwd))) {
    const parent = devicePathDirName(current)
    if (!parent || parent === current) break
    folders.unshift(parent)
    current = parent
  }
  return (
    <nav
      className="flex gap-1 items-center min-w-0 mr-auto flex-1 overflow-hidden"
      title={path}
      aria-label={t("panel.location")}
    >
      {page ? (
        <button
          type="button"
          title={path}
          onClick={() => open(dir)}
          className="flex items-center gap-2 min-w-0 text-foreground hover:underline min-h-9"
        >
          <FileCode className="size-[17px] shrink-0" strokeWidth={1.6} />
          <span className="truncate">{shortPath(path, cwd)}</span>
        </button>
      ) : (
        folders.map((folder, i) => (
          <span key={folder} className="inline-flex items-center gap-1 min-w-0">
            {i === 0 ? (
              <Folder className="size-[17px] shrink-0" strokeWidth={1.6} />
            ) : (
              <ChevronRight className="size-3 shrink-0" />
            )}
            <button
              type="button"
              title={folder}
              aria-label={folder}
              onClick={() => open(folder)}
              className={cn(
                "truncate hover:text-foreground h-9",
                i === folders.length - 1 && "text-foreground font-medium"
              )}
            >
              {devicePathBaseName(folder) || folder}
            </button>
          </span>
        ))
      )}
    </nav>
  )
}
export function PreviewModes({
  mode,
  primary,
  set,
}: {
  mode: ViewMode
  primary: ViewMode
  set: (m: ViewMode) => void
}) {
  const { t } = useI18n()
  return (
    <div className="flex rounded-full p-[3px] gap-0.5 shrink-0 items-center bg-card">
      {([primary, "source"] as const).map((m) => (
        <Button
          key={m}
          size="sm"
          variant="ghost"
          aria-pressed={mode === m}
          onClick={() => set(m)}
          className={cn(
            "px-3 @max-[411px]/panel:px-2.5 h-7 font-normal pointer-coarse:h-8",
            mode === m && "bg-background text-foreground shadow-2xs"
          )}
        >
          {m === "source"
            ? t("panel.source")
            : m === "rendered"
              ? t("panel.rendered")
              : m === "table"
                ? t("preview.viewTable")
                : t("panel.structure")}
        </Button>
      ))}
    </div>
  )
}

/** File-type specific icon used in FilePreview header, FileBrowser tree, and SidePanel tabs. */
export function FileTypeIcon({
  path,
  className = "size-4 shrink-0 text-muted-foreground",
}: {
  path: string
  className?: string
}) {
  const kind = classifyPreviewFile(path)
  switch (kind) {
    case "image":
    case "svg":
      return <ImageIcon className={className} aria-hidden />
    case "audio":
      return <FileAudioIcon className={className} aria-hidden />
    case "video":
      return <FileVideoIcon className={className} aria-hidden />
    case "csv":
      return <FileSpreadsheetIcon className={className} aria-hidden />
    case "json":
      return <FileJsonIcon className={className} aria-hidden />
    case "html":
      return <GlobeIcon className={className} aria-hidden />
    case "binary":
      return /\.(zip|tar|gz|tgz|bz2|xz|7z|rar|zst)$/i.test(path) ? (
        <FileArchiveIcon className={className} aria-hidden />
      ) : (
        <FileIcon className={className} aria-hidden />
      )
    case "code":
      return languageForPath(path) !== "text" ? (
        <FileCodeIcon className={className} aria-hidden />
      ) : (
        <FileTextIcon className={className} aria-hidden />
      )
    default:
      return <FileTextIcon className={className} aria-hidden />
  }
}
