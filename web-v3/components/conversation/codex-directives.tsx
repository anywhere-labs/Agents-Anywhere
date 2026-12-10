"use client"

// UI renderers for Codex Desktop markdown directives (parsed in `@/lib/codex-directives`).
// Follows Anywhere UI design tokens: borderless/hairline cards, semantic color tokens, crisp truncation,
// native right-click context menus, and graceful fallback when a handler is absent.

import type * as React from "react"
import {
  BarChart3Icon,
  ChevronRightIcon,
  CornerDownRightIcon,
  ExternalLinkIcon,
  FileCodeIcon,
  FileIcon,
  FileImageIcon,
  FileSpreadsheetIcon,
  FileTextIcon,
  GlobeIcon,
  LayoutTemplateIcon,
  MessageSquarePlusIcon,
  PresentationIcon,
} from "lucide-react"

import { useI18n } from "@/components/i18n-provider"
import { isAbsoluteDevicePath, resolveDevicePath, tildePath } from "@/lib/workbench/tree"
import {
  citationDisplayName,
  formatCitationLocator,
  parseCodexCitationHref,
  parseCodexDirectiveBlock,
  parseCodexFollowupHref,
  type CodexArtifactTemplateDirective,
  type CodexBrowserCompleteDirective,
  type CodexCodeCommentDirective,
  type CodexCreatedThreadDirective,
  type CodexFileCitationDirective,
  type CodexInlineVisDirective,
} from "@/lib/codex-directives"
import { isDesktopLocalTarget, openLocalPathContextMenu } from "@/lib/platform/local-file-actions"
import { cn } from "@/lib/utils"
import { useThreadEnv } from "./env"

function fileKindIcon(path: string, artifactKind?: string): typeof FileIcon {
  const kind = artifactKind?.toLowerCase() ?? ""
  const ext = path.split(".").pop()?.toLowerCase() ?? ""
  if (kind === "workbook" || ["xlsx", "xls", "csv", "tsv", "numbers"].includes(ext)) {
    return FileSpreadsheetIcon
  }
  if (kind === "presentation" || ["pptx", "ppt", "key"].includes(ext)) {
    return PresentationIcon
  }
  if (kind === "document" || kind === "pdf" || ["docx", "doc", "pdf", "md", "txt", "rtf"].includes(ext)) {
    return FileTextIcon
  }
  if (kind === "image" || ["png", "jpg", "jpeg", "webp", "gif", "svg"].includes(ext)) {
    return FileImageIcon
  }
  if (["ts", "tsx", "js", "jsx", "py", "rs", "go", "java", "kt", "swift", "c", "cpp", "h", "css", "html", "json", "yaml", "yml", "toml", "sh"].includes(ext)) {
    return FileCodeIcon
  }
  return FileIcon
}

function parentDirectoryLabel(path: string): string | null {
  if (/^https?:\/\//i.test(path)) {
    try {
      return new URL(path).host
    } catch {
      return null
    }
  }
  const normalized = path.replace(/[\\/]+$/, "")
  const lastSlash = Math.max(normalized.lastIndexOf("/"), normalized.lastIndexOf("\\"))
  if (lastSlash <= 0) return null
  return tildePath(normalized.slice(0, lastSlash))
}

function openCitationTarget(env: ReturnType<typeof useThreadEnv>, citation: CodexFileCitationDirective) {
  if (/^https?:\/\//i.test(citation.path)) {
    env.open({ kind: "url", url: citation.path })
    return
  }
  env.open({ kind: "file", path: citation.path, ...(citation.line ? { line: citation.line } : {}) })
}

function CodexFileCitationCard({ citation }: { citation: CodexFileCitationDirective }) {
  const env = useThreadEnv()
  const { t, locale } = useI18n()
  const Icon = fileKindIcon(citation.path, citation.artifactKind)
  const name = citationDisplayName(citation)
  const isExternal = /^https?:\/\//i.test(citation.path)
  const isLiveRef = citation.mode === "live" && !isExternal && !isAbsoluteDevicePath(citation.path)
  const locator = formatCitationLocator(citation, locale === "zh-CN")
  const parent = isLiveRef ? null : parentDirectoryLabel(citation.path)
  const subtitle = [locator, parent].filter(Boolean).join(" · ")
  const isOutput = citation.purpose === "output"

  return (
    <button
      type="button"
      onClick={() => {
        if (!isLiveRef) openCitationTarget(env, citation)
      }}
      onContextMenu={(e) => {
        if (isLiveRef) return
        const resolvedPath = isExternal ? null : resolveDevicePath(citation.path, env.sessionMeta?.cwd)
        openLocalPathContextMenu(e, {
          path: resolvedPath,
          kind: "file",
          isLocal: !isExternal && isDesktopLocalTarget({ explicitIsLocal: env.isLocalDevice }),
          t,
          desktopOnly: true,
          buildEntries: (localEntries) => [
            {
              id: "open-file",
              label: isExternal ? t("contextMenu.openLink") : t("contextMenu.openFile"),
              icon: isExternal ? "globe" : "file",
              onSelect: () => openCitationTarget(env, citation),
            },
            ...(localEntries.length > 0 ? [{ type: "separator" as const }, ...localEntries] : []),
            { type: "separator" },
            {
              id: "copy-path",
              label: isExternal ? t("contextMenu.copyLink") : t("panel.copyPath"),
              icon: "copy",
              onSelect: () => env.copy(citation.path),
            },
          ],
        })
      }}
      title={citation.path}
      className={cn(
        "not-prose my-2 flex w-full max-w-xl items-center gap-3 rounded-2xl border border-border/60 bg-card px-3.5 py-2.5 text-left transition-colors",
        isLiveRef ? "cursor-default" : "cursor-pointer hover:bg-surface-hover"
      )}
    >
      <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-muted/70 text-foreground">
        <Icon className="size-4.5 stroke-[1.75]" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2">
          <span className="truncate text-sm font-medium text-foreground">{name}</span>
          {isOutput && (
            <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
              {t("codex.outputFile")}
            </span>
          )}
        </span>
        {subtitle && (
          <span className="mt-0.5 block truncate font-mono text-xs text-muted-foreground">{subtitle}</span>
        )}
      </span>
      {!isLiveRef &&
        (isExternal ? (
          <ExternalLinkIcon className="size-4 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />
        ))}
    </button>
  )
}

function parsePriorityBadge(directive: CodexCodeCommentDirective): {
  level: number | null
  cleanTitle: string
} {
  const prefixMatch = /^\[P([0-3])\]\s*/i.exec(directive.title)
  if (prefixMatch) {
    const level = Number.parseInt(prefixMatch[1], 10)
    return { level, cleanTitle: directive.title.slice(prefixMatch[0].length) || directive.title }
  }
  if (directive.priority !== undefined && directive.priority >= 0 && directive.priority <= 3) {
    return { level: directive.priority, cleanTitle: directive.title }
  }
  return { level: null, cleanTitle: directive.title }
}

function renderInlineCodeText(text: string): React.ReactNode {
  if (!text.includes("`")) return text
  const parts = text.split(/(`[^`\n]+`)/g)
  return parts.map((part, idx) =>
    part.startsWith("`") && part.endsWith("`") && part.length > 2 ? (
      <code key={idx} className="rounded-sm bg-muted px-1 py-0.5 font-mono text-[0.875em] text-foreground">
        {part.slice(1, -1)}
      </code>
    ) : (
      part
    )
  )
}

function CodexCodeCommentCard({ comment }: { comment: CodexCodeCommentDirective }) {
  const env = useThreadEnv()
  const { t } = useI18n()
  const { level, cleanTitle } = parsePriorityBadge(comment)
  const fileBase = comment.file ? (comment.file.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || comment.file) : null
  const lineSuffix =
    comment.start !== undefined
      ? comment.end !== undefined && comment.end !== comment.start
        ? `:${comment.start}-${comment.end}`
        : `:${comment.start}`
      : ""

  const priorityTone =
    level === 0 || level === 1
      ? "bg-destructive/15 text-destructive"
      : level === 2
        ? "bg-warning/15 text-warning"
        : "bg-muted text-muted-foreground"

  return (
    <div className="not-prose my-2.5 rounded-2xl border border-border/70 bg-card px-4 py-3 text-left">
      <div className="flex flex-wrap items-center gap-2">
        {level !== null && (
          <span className={cn("inline-flex shrink-0 items-center rounded-full px-2 py-0.5 font-mono text-xs font-semibold", priorityTone)}>
            P{level}
          </span>
        )}
        <span className="min-w-0 flex-1 text-sm font-medium text-foreground">{cleanTitle}</span>
        {comment.file && fileBase && (
          <button
            type="button"
            title={comment.file}
            onClick={() => env.open({ kind: "file", path: comment.file, ...(comment.start ? { line: comment.start } : {}) })}
            onContextMenu={(e) =>
              openLocalPathContextMenu(e, {
                path: resolveDevicePath(comment.file, env.sessionMeta?.cwd),
                kind: "file",
                isLocal: isDesktopLocalTarget({ explicitIsLocal: env.isLocalDevice }),
                t,
                desktopOnly: true,
                buildEntries: (localEntries) => [
                  {
                    id: "open-file",
                    label: t("contextMenu.openFile"),
                    icon: "file",
                    onSelect: () => env.open({ kind: "file", path: comment.file, ...(comment.start ? { line: comment.start } : {}) }),
                  },
                  ...(localEntries.length > 0 ? [{ type: "separator" as const }, ...localEntries] : []),
                  { type: "separator" },
                  {
                    id: "copy-path",
                    label: t("panel.copyPath"),
                    icon: "copy",
                    onSelect: () => env.copy(comment.file),
                  },
                ],
              })
            }
            className="inline-flex max-w-[260px] shrink-0 cursor-pointer items-center gap-1 rounded-full bg-muted/70 px-2.5 py-0.5 font-mono text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <FileCodeIcon className="size-3 shrink-0" />
            <span className="truncate">{fileBase}{lineSuffix}</span>
          </button>
        )}
      </div>
      {comment.body && (
        <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{renderInlineCodeText(comment.body)}</p>
      )}
    </div>
  )
}

function CodexCreatedThreadCard({ thread }: { thread: CodexCreatedThreadDirective }) {
  const env = useThreadEnv()
  const { t } = useI18n()
  const id = thread.threadId ?? thread.clientThreadId ?? ""
  const clickable = Boolean(thread.threadId && env.openThread)

  return (
    <button
      type="button"
      disabled={!clickable}
      onClick={() => {
        if (thread.threadId && env.openThread) env.openThread(thread.threadId)
      }}
      className={cn(
        "not-prose my-2 flex w-full max-w-md items-center gap-3 rounded-2xl border border-border/60 bg-card px-3.5 py-2.5 text-left transition-colors",
        clickable ? "cursor-pointer hover:bg-surface-hover" : "cursor-default"
      )}
    >
      <span className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-muted/70 text-foreground">
        <MessageSquarePlusIcon className="size-4" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium text-foreground">
          {thread.threadId ? t("codex.createdThread") : t("codex.queuedThread")}
        </span>
        {id && <span className="block truncate font-mono text-xs text-muted-foreground">{id}</span>}
      </span>
      {clickable && <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />}
    </button>
  )
}

function CodexArtifactTemplateCard({ tpl }: { tpl: CodexArtifactTemplateDirective }) {
  const env = useThreadEnv()
  const { t } = useI18n()
  const clickable = Boolean(tpl.skillDirectory)

  return (
    <button
      type="button"
      disabled={!clickable}
      onClick={() => {
        if (tpl.skillDirectory) env.open({ kind: "file", path: tpl.skillDirectory })
      }}
      className={cn(
        "not-prose my-2 flex w-full max-w-md items-center gap-3 rounded-2xl border border-border/60 bg-card px-3.5 py-2.5 text-left transition-colors",
        clickable ? "cursor-pointer hover:bg-surface-hover" : "cursor-default"
      )}
    >
      <span className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-muted/70 text-foreground">
        <LayoutTemplateIcon className="size-4" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2">
          <span className="truncate text-sm font-medium text-foreground">{tpl.displayName}</span>
          {tpl.artifactKind && (
            <span className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
              {tpl.artifactKind}
            </span>
          )}
        </span>
        <span className="block truncate font-mono text-xs text-muted-foreground">
          ${tpl.skillName} · {t("codex.template")}
        </span>
      </span>
      {clickable && <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" />}
    </button>
  )
}

function CodexBrowserCompletePill({ item }: { item: CodexBrowserCompleteDirective }) {
  const { t } = useI18n()
  return (
    <div className="not-prose my-2 inline-flex items-center gap-2 rounded-full border border-border/60 bg-card px-3 py-1 text-xs text-muted-foreground">
      <GlobeIcon className="size-3.5 shrink-0" />
      <span>{item.title || t("codex.browserComplete")}</span>
    </div>
  )
}

function CodexInlineVisFallback({ item }: { item: CodexInlineVisDirective }) {
  const { t } = useI18n()
  return (
    <div className="not-prose my-2 inline-flex items-center gap-2 rounded-xl border border-border/60 bg-card px-3 py-2 text-xs text-muted-foreground">
      <BarChart3Icon className="size-4 shrink-0" />
      <span>{item.title ? `${item.title} · ${t("codex.inlineVisUnsupported")}` : t("codex.inlineVisUnsupported")}</span>
    </div>
  )
}

/** Block-level Codex directive rendered via `MarkdownCode` (`language-aa-codex-directive`). */
export function CodexDirectiveBlock({ raw }: { raw: string }) {
  const directive = parseCodexDirectiveBlock(raw)
  if (!directive) return null
  switch (directive.kind) {
    case "file-citation":
      return <CodexFileCitationCard citation={directive} />
    case "code-comment":
      return <CodexCodeCommentCard comment={directive} />
    case "created-thread":
      return <CodexCreatedThreadCard thread={directive} />
    case "artifact-template":
      return <CodexArtifactTemplateCard tpl={directive} />
    case "browser-complete":
      return <CodexBrowserCompletePill item={directive} />
    case "inline-vis":
      return <CodexInlineVisFallback item={directive} />
  }
}

/** Inline `:codex-file-citation{...}` rendered via `MarkdownLink` (`/codex-citation?...`). */
export function CodexFileCitationInline({ href }: { href: string }) {
  const env = useThreadEnv()
  const { t, locale } = useI18n()
  const citation = parseCodexCitationHref(href)
  if (!citation) return null

  const Icon = fileKindIcon(citation.path, citation.artifactKind)
  const name = citationDisplayName(citation)
  const locator = formatCitationLocator(citation, locale === "zh-CN")
  const isExternal = /^https?:\/\//i.test(citation.path)
  const isLiveRef = citation.mode === "live" && !isExternal && !isAbsoluteDevicePath(citation.path)

  return (
    <button
      type="button"
      title={citation.path}
      onClick={(e) => {
        e.preventDefault()
        if (!isLiveRef) openCitationTarget(env, citation)
      }}
      onContextMenu={(e) => {
        if (isLiveRef) return
        const resolvedPath = isExternal ? null : resolveDevicePath(citation.path, env.sessionMeta?.cwd)
        openLocalPathContextMenu(e, {
          path: resolvedPath,
          kind: "file",
          isLocal: !isExternal && isDesktopLocalTarget({ explicitIsLocal: env.isLocalDevice }),
          t,
          desktopOnly: true,
          buildEntries: (localEntries) => [
            {
              id: "open-file",
              label: isExternal ? t("contextMenu.openLink") : t("contextMenu.openFile"),
              icon: isExternal ? "globe" : "file",
              onSelect: () => openCitationTarget(env, citation),
            },
            ...(localEntries.length > 0 ? [{ type: "separator" as const }, ...localEntries] : []),
            { type: "separator" },
            {
              id: "copy-path",
              label: isExternal ? t("contextMenu.copyLink") : t("panel.copyPath"),
              icon: "copy",
              onSelect: () => env.copy(citation.path),
            },
          ],
        })
      }}
      className={cn(
        "inline-flex max-w-full items-center gap-1 rounded-md bg-muted/80 px-1.5 py-0.5 align-baseline text-[0.875em] font-medium text-foreground no-underline transition-colors",
        isLiveRef ? "cursor-default" : "cursor-pointer hover:bg-muted"
      )}
    >
      <Icon className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="truncate">{name}</span>
      {locator && <span className="shrink-0 font-normal text-muted-foreground">· {locator}</span>}
    </button>
  )
}

/** Interactive `:codex-followup[phrase]{prompt="..."}` chip rendered via `MarkdownLink` (`/codex-followup?...`). */
export function CodexFollowupChip({
  href,
  children,
}: {
  href: string
  children: React.ReactNode
}) {
  const env = useThreadEnv()
  const parsed = parseCodexFollowupHref(href)
  if (!parsed) return <>{children}</>

  return (
    <button
      type="button"
      title={parsed.prompt}
      onClick={(e) => {
        e.preventDefault()
        if (env.sendFollowup) {
          env.sendFollowup(parsed.prompt)
        } else {
          env.copy(parsed.prompt)
        }
      }}
      className="inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-full border border-border/70 bg-card px-3 py-1 align-middle text-xs font-medium text-foreground no-underline transition-colors hover:bg-surface-hover"
    >
      <CornerDownRightIcon className="size-3 shrink-0 text-muted-foreground" />
      <span className="truncate">{children}</span>
    </button>
  )
}
