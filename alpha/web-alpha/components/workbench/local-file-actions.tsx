"use client"

import { useCallback, useState } from "react"
import {
  AppWindowIcon,
  ChevronDownIcon,
  ExternalLinkIcon,
  FolderOpenIcon,
  LoaderCircleIcon,
} from "lucide-react"

import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import type { DesktopOpenWithApp } from "@/lib/platform/desktop"
import {
  fetchLocalOpenWithApps,
  fileManagerOpenLabel,
  fileManagerRevealLabel,
  filterDisplayApps,
  isUsableLocalPath,
  runOpenLocalPath,
  runOpenLocalWith,
  runShowLocalInFolder,
  type LocalPathKind,
} from "@/lib/platform/local-file-actions"
import { cn } from "@/lib/utils"

function useLazyOpenWithApps(filePath: string, kind: LocalPathKind) {
  const [state, setState] = useState<{
    key: string
    loading: boolean
    apps: DesktopOpenWithApp[]
  }>({ key: "", loading: false, apps: [] })

  const requestKey = `${kind}:${filePath}`
  const loaded = state.key === requestKey
  const apps = loaded ? state.apps : []
  const loading = loaded && state.loading

  const load = useCallback(() => {
    if (!isUsableLocalPath(filePath)) return
    setState((prev) => (prev.key === requestKey && !prev.loading ? prev : { key: requestKey, loading: true, apps: prev.key === requestKey ? prev.apps : [] }))
    void fetchLocalOpenWithApps(filePath, kind, 2500).then((found) => {
      setState({ key: requestKey, loading: false, apps: filterDisplayApps(found, kind) })
    })
  }, [filePath, kind, requestKey])

  return { apps, loading, load }
}

/**
 * Drop-in local Desktop actions rendered inside a shadcn `<DropdownMenuContent>` (e.g. `...` row menus
 * in FileBrowser, SidePanel diff rows, WorkbenchSidebar projects, and Device page projects).
 */
export function LocalPathDropdownActions({
  path,
  kind,
  withLeadingSeparator = true,
}: {
  path: string
  kind: LocalPathKind
  withLeadingSeparator?: boolean
}) {
  const { t } = useI18n()
  const { apps, loading, load } = useLazyOpenWithApps(path, kind)

  if (!isUsableLocalPath(path)) return null

  const defaultApp = apps.find((a) => a.isDefault) ?? null
  const otherApps = apps.filter((a) => !a.isDefault)

  return (
    <>
      {withLeadingSeparator && <DropdownMenuSeparator />}
      {kind === "folder" ? (
        <DropdownMenuItem onClick={() => void runOpenLocalPath(path, t)}>
          <FolderOpenIcon />
          {fileManagerOpenLabel(t)}
        </DropdownMenuItem>
      ) : (
        <DropdownMenuItem onClick={() => void runOpenLocalPath(path, t)}>
          <ExternalLinkIcon />
          {t("localFile.openDefault")}
        </DropdownMenuItem>
      )}
      <DropdownMenuSub onOpenChange={(open) => { if (open) load() }}>
        <DropdownMenuSubTrigger>
          <AppWindowIcon />
          {t("localFile.openWith")}
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent className="max-h-72 min-w-48 max-w-64">
          {loading && apps.length === 0 ? (
            <DropdownMenuItem disabled>
              <LoaderCircleIcon className="animate-spin" />
              {t("localFile.loadingApps")}
            </DropdownMenuItem>
          ) : (
            <>
              {defaultApp && (
                <>
                  <DropdownMenuItem onClick={() => void runOpenLocalWith(path, defaultApp.path, t)}>
                    <span className="truncate font-medium">{t("localFile.defaultBadge", { name: defaultApp.name })}</span>
                  </DropdownMenuItem>
                  {otherApps.length > 0 && <DropdownMenuSeparator />}
                </>
              )}
              {!defaultApp && kind === "file" && otherApps.length === 0 && (
                <DropdownMenuItem onClick={() => void runOpenLocalPath(path, t)}>
                  <ExternalLinkIcon />
                  {t("localFile.defaultApp")}
                </DropdownMenuItem>
              )}
              {otherApps.map((app) => (
                <DropdownMenuItem key={app.path} onClick={() => void runOpenLocalWith(path, app.path, t)}>
                  <span className="truncate">{app.name}</span>
                </DropdownMenuItem>
              ))}
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={() => void runOpenLocalWith(path, null, t)}>
                <FolderOpenIcon />
                {t("localFile.chooseOtherApp")}
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuSubContent>
      </DropdownMenuSub>
      {kind === "file" && (
        <DropdownMenuItem onClick={() => void runShowLocalInFolder(path, t)}>
          <FolderOpenIcon />
          {fileManagerRevealLabel(t)}
        </DropdownMenuItem>
      )}
    </>
  )
}

/**
 * Compact "Open With" dropdown button for FilePreview headers, binary/large file fallback cards,
 * and image attachment lightboxes when inspecting a local Desktop file.
 */
export function LocalFileOpenButton({
  path,
  variant = "icon",
  className,
}: {
  path: string
  variant?: "icon" | "outline" | "ghost"
  className?: string
}) {
  const { t } = useI18n()
  const { apps, loading, load } = useLazyOpenWithApps(path, "file")

  if (!isUsableLocalPath(path)) return null

  const defaultApp = apps.find((a) => a.isDefault) ?? null
  const otherApps = apps.filter((a) => !a.isDefault)

  return (
    <DropdownMenu onOpenChange={(open) => { if (open) load() }}>
      <DropdownMenuTrigger
        render={
          variant === "icon" ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={t("localFile.openWith")}
              title={t("localFile.openWith")}
              className={className}
            />
          ) : (
            <Button
              type="button"
              variant={variant === "outline" ? "outline" : "ghost"}
              size={variant === "outline" ? "sm" : "xs"}
              className={cn("gap-1", className)}
            />
          )
        }
      >
        {variant === "icon" ? (
          <AppWindowIcon className="size-3.5" />
        ) : (
          <>
            <AppWindowIcon className="size-3.5 shrink-0" />
            <span>{t("localFile.openWith")}</span>
            <ChevronDownIcon className="size-3 shrink-0 opacity-70" />
          </>
        )}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-52 max-w-68">
        <DropdownMenuItem onClick={() => void runOpenLocalPath(path, t)}>
          <ExternalLinkIcon />
          {t("localFile.openDefault")}
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => void runShowLocalInFolder(path, t)}>
          <FolderOpenIcon />
          {fileManagerRevealLabel(t)}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        {loading && apps.length === 0 ? (
          <>
            <DropdownMenuGroup>
              <DropdownMenuLabel className="py-1.5 text-[11px]">{t("localFile.openWith")}</DropdownMenuLabel>
              <DropdownMenuItem disabled>
                <LoaderCircleIcon className="animate-spin" />
                {t("localFile.loadingApps")}
              </DropdownMenuItem>
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
          </>
        ) : defaultApp || otherApps.length > 0 ? (
          <>
            <DropdownMenuGroup>
              <DropdownMenuLabel className="py-1.5 text-[11px]">{t("localFile.openWith")}</DropdownMenuLabel>
              <div className="max-h-56 overflow-y-auto overscroll-contain">
                {defaultApp && (
                  <DropdownMenuItem onClick={() => void runOpenLocalWith(path, defaultApp.path, t)}>
                    <span className="truncate font-medium">{t("localFile.defaultBadge", { name: defaultApp.name })}</span>
                  </DropdownMenuItem>
                )}
                {otherApps.map((app) => (
                  <DropdownMenuItem key={app.path} onClick={() => void runOpenLocalWith(path, app.path, t)}>
                    <span className="truncate">{app.name}</span>
                  </DropdownMenuItem>
                ))}
              </div>
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
          </>
        ) : null}
        <DropdownMenuItem onClick={() => void runOpenLocalWith(path, null, t)}>
          <FolderOpenIcon />
          {t("localFile.chooseOtherApp")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/**
 * Button to open a local folder directly in Finder / File Explorer.
 * Supports compact `"icon"` mode (toolbar headers) and outline `"pill"` mode (overview address bars).
 */
export function LocalFolderOpenButton({
  path,
  variant = "icon",
  label,
  className,
}: {
  path: string
  variant?: "icon" | "pill"
  label?: string
  className?: string
}) {
  const { t } = useI18n()
  if (!isUsableLocalPath(path)) return null
  const resolvedLabel = label ?? fileManagerOpenLabel(t)
  if (variant === "pill") {
    return (
      <Button
        type="button"
        variant="outline"
        size="xs"
        title={resolvedLabel}
        className={cn(
          "h-7 shrink-0 gap-1.5 rounded-full px-2.5 text-[11px] font-normal text-foreground/85",
          className
        )}
        onClick={() => void runOpenLocalPath(path, t)}
      >
        <FolderOpenIcon className="size-3 shrink-0 text-muted-foreground" />
        <span>{resolvedLabel}</span>
      </Button>
    )
  }
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      aria-label={resolvedLabel}
      title={resolvedLabel}
      className={className}
      onClick={() => void runOpenLocalPath(path, t)}
    >
      <FolderOpenIcon className="size-3.5" />
    </Button>
  )
}
