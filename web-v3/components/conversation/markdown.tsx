"use client"

// Markdown for replies, thinking and a subagent's words: AI Elements' Message › Markdown, i.e. Streamdown
// (https://streamdown.ai) with its own styles, streaming repair of unterminated Markdown (remend) and word fade-in
// (`animated` + `isAnimating`), and the standard plugins: code (Shiki), math (KaTeX), mermaid, cjk. Fenced code goes
// to AI Elements' Code Block through `components.code`, as Code Block › Markdown shows; mermaid fences stay with
// Streamdown, which draws the diagram. Links never navigate: they go to the host (`open`). `drive:/…` references
// become links too (see `remarkDriveRefs`).
import { createContext, memo, useContext, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type * as React from 'react'
import { cjk } from '@streamdown/cjk'
import { defaultComponents, Streamdown, useIsCodeFenceIncomplete, type ControlsConfig, type ExtraProps, type PluginConfig, type StreamdownTranslations } from 'streamdown'
import { CodeBlock, CodeBlockActions, CodeBlockContent, CodeBlockCopyButton, CodeBlockHeader, CodeBlockLine, CodeBlockTitle } from '@/components/ui/code-block'
import { useHighlightedCode } from '@/hooks/use-highlighted-code'
import { driveRefOfHref } from '@/lib/drive/refs'
import {
  CODEX_CITATION_HREF_PREFIX,
  CODEX_DIRECTIVE_FENCE_LANG,
  CODEX_FOLLOWUP_HREF_PREFIX,
  preprocessCodexDirectives,
} from '@/lib/codex-directives'
import { fileRefOfHref } from '@/lib/file-refs'
import { codeHighlighter } from '@/lib/highlighter'
import { markdownRehypePlugins, markdownRemarkPlugins } from '@/lib/markdown-plugins'
import { appNavLinkOfHref, canonicalAppNavUrl } from '@/lib/nav-links'
import { openDesktopContextMenu, selectedPageText } from '@/lib/platform/context-menu'
import { getDesktopBridge } from '@/lib/platform/desktop'
import { isDesktopLocalTarget, openLocalPathContextMenu } from '@/lib/platform/local-file-actions'
import { resolveDevicePath } from '@/lib/workbench/tree'
import { cn } from '@/lib/utils'
import { useI18n } from '@/components/i18n-provider'
import { CodexDirectiveBlock, CodexFileCitationInline, CodexFollowupChip } from './codex-directives'
import { useThreadEnv } from './env'
import { MarkdownCarousel } from './markdown-carousel'
import { MarkdownImage } from './markdown-image'
import {
  MarkdownTable,
  MarkdownTableControlsContext,
  type MarkdownTableControls,
} from './markdown-table'

interface MarkdownRenderContextValue {
  size: MarkdownSize
  imageComponent?: React.ComponentType<React.ComponentProps<'img'> & ExtraProps>
  inCarousel: boolean
}

const MarkdownRenderContext = createContext<MarkdownRenderContextValue>({
  size: 'reading',
  inCarousel: false,
})

function githubHeadingSlug(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-')
}

function scrollToMarkdownAnchor(sourceEl: HTMLElement | null, rawHref: string): boolean {
  const hash = rawHref.startsWith('#') ? rawHref.slice(1) : rawHref
  if (!hash) return false
  let decoded = hash
  try {
    decoded = decodeURIComponent(hash)
  } catch {
    decoded = hash
  }
  const needle = decoded.toLowerCase()
  const scope: ParentNode = sourceEl?.closest('.aa-md') ?? document

  const candidates = scope.querySelectorAll<HTMLElement>('[id]')
  for (const el of candidates) {
    const id = el.id.toLowerCase()
    if (id === needle || id === `user-content-${needle}`) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' })
      return true
    }
  }

  const headings = scope.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6')
  for (const h of headings) {
    const slug = githubHeadingSlug(h.textContent ?? '')
    if (slug && slug === needle) {
      h.scrollIntoView({ behavior: 'smooth', block: 'start' })
      return true
    }
  }
  return false
}

/**
 * Math (KaTeX) and Mermaid are loaded the first time a reply has a formula or a diagram, not at start-up (they are
 * most of Streamdown's weight and most replies have neither); the reply re-renders with them once they are in.
 */
const lazy: { math?: PluginConfig['math']; mermaid?: PluginConfig['mermaid'] } = {}
const lazyListeners = new Set<() => void>()
let lazyVersion = 0
const loading: Record<string, Promise<void>> = {}
const BASE_PLUGINS: PluginConfig = { code: codeHighlighter, cjk }
let cachedMathPlugins: PluginConfig | null = null
let cachedMermaidPlugins: PluginConfig | null = null
let cachedBothPlugins: PluginConfig | null = null

function loadLazy(name: 'math' | 'mermaid') {
  loading[name] ??= (
    name === 'math'
      ? Promise.all([import('@streamdown/math'), import('katex/dist/katex.min.css')]).then(([m]) => {
          lazy.math = m.math
          cachedMathPlugins = { code: codeHighlighter, cjk, math: m.math }
          if (lazy.mermaid) {
            cachedBothPlugins = { code: codeHighlighter, cjk, math: m.math, mermaid: lazy.mermaid }
          }
        })
      : import('@streamdown/mermaid').then((m) => {
          lazy.mermaid = m.mermaid
          cachedMermaidPlugins = { code: codeHighlighter, cjk, mermaid: m.mermaid }
          if (lazy.math) {
            cachedBothPlugins = { code: codeHighlighter, cjk, math: lazy.math, mermaid: m.mermaid }
          }
        })
  ).then(() => {
    lazyVersion++
    for (const fn of lazyListeners) fn()
  })
}
const lazyVersionNow = () => lazyVersion
const noopSubscribeLazy = () => () => {}
const subscribeLazy = (fn: () => void) => {
  lazyListeners.add(fn)
  return () => lazyListeners.delete(fn)
}

/** Matches actual LaTeX delimiters (`$$`, `\(`, `\[`, or paired inline `$...$`), ignoring bare shell/currency `$`. */
export function textNeedsMathPlugin(text: string): boolean {
  return /\$\$|\\\(|\\\[|\$(?!\s)[^$\n]+(?<!\s)\$/.test(text)
}

function usePlugins(text: string): PluginConfig {
  const needsMath = textNeedsMathPlugin(text)
  const needsMermaid = /```\s*mermaid/.test(text)
  const awaitingLazy = (needsMath && !lazy.math) || (needsMermaid && !lazy.mermaid)
  useEffect(() => {
    if (needsMath) loadLazy('math')
    if (needsMermaid) loadLazy('mermaid')
  }, [needsMath, needsMermaid])
  // Only subscribe while this specific Markdown block is waiting for a lazy plugin to load so
  // loading KaTeX/Mermaid in one message never invalidates `plugins` references in unrelated blocks.
  useSyncExternalStore(
    awaitingLazy ? subscribeLazy : noopSubscribeLazy,
    awaitingLazy ? lazyVersionNow : () => 0,
    () => 0
  )
  const hasMath = needsMath && Boolean(lazy.math)
  const hasMermaid = needsMermaid && Boolean(lazy.mermaid)
  if (hasMath && hasMermaid && cachedBothPlugins) return cachedBothPlugins
  if (hasMath && cachedMathPlugins) return cachedMathPlugins
  if (hasMermaid && cachedMermaidPlugins) return cachedMermaidPlugins
  return BASE_PLUGINS
}

function useStreamdownTranslations(): Partial<StreamdownTranslations> | undefined {
  const { locale, t } = useI18n()
  return useMemo(() => {
    if (locale !== 'zh-CN') return undefined
    return {
      close: t('md.close'),
      copied: t('md.copied'),
      copyCode: t('md.copyCode'),
      copyLink: t('md.copyLink'),
      copyTable: t('md.copyTable'),
      copyTableAsCsv: t('md.copyTableAsCsv'),
      copyTableAsMarkdown: t('md.copyTableAsMarkdown'),
      copyTableAsTsv: t('md.copyTableAsTsv'),
      downloadDiagram: t('md.downloadDiagram'),
      downloadDiagramAsMmd: t('md.downloadDiagramAsMmd'),
      downloadDiagramAsPng: t('md.downloadDiagramAsPng'),
      downloadDiagramAsSvg: t('md.downloadDiagramAsSvg'),
      downloadFile: t('md.downloadFile'),
      downloadImage: t('md.downloadImage'),
      downloadTable: t('md.downloadTable'),
      downloadTableAsCsv: t('md.downloadTableAsCsv'),
      downloadTableAsMarkdown: t('md.downloadTableAsMarkdown'),
      errorMermaid: t('md.errorMermaid'),
      exitFullscreen: t('md.exitFullscreen'),
      externalLinkWarning: t('md.externalLinkWarning'),
      imageNotAvailable: t('md.imageNotAvailable'),
      mermaidAriaLabel: t('md.mermaidAriaLabel'),
      openExternalLink: t('md.openExternalLink'),
      openLink: t('md.openLink'),
      resetView: t('md.resetView'),
      viewFullscreen: t('md.viewFullscreen'),
      zoomIn: t('md.zoomIn'),
      zoomOut: t('md.zoomOut'),
    }
  }, [locale, t])
}

function MarkdownCodeBlock({ code, language }: { code: string; language: string }) {
  // True while the closing fence has not arrived yet.
  const incomplete = useIsCodeFenceIncomplete()
  const env = useThreadEnv()
  const { t } = useI18n()
  const lines = useHighlightedCode(code, language, incomplete)
  return (
    <CodeBlock
      size="sm"
      onContextMenu={(e) => {
        const hasSelection = selectedPageText().length > 0
        openDesktopContextMenu(e, [
          hasSelection
            ? { id: 'copy-selected', label: t('contextMenu.copySelected'), icon: 'copy', role: 'copy' }
            : null,
          hasSelection ? { type: 'separator' } : null,
          {
            id: 'copy-code',
            label: t('contextMenu.copyAllCode'),
            icon: 'code',
            disabled: incomplete,
            onSelect: () => env.copy(code),
          },
        ])
      }}
    >
      <CodeBlockHeader>
        <CodeBlockTitle className="font-mono font-normal text-muted-foreground">{language || 'text'}</CodeBlockTitle>
        <CodeBlockActions>
          <CodeBlockCopyButton value={code} disabled={incomplete} aria-label={t('conv.copyCode')} onClick={() => env.copy(code)} />
        </CodeBlockActions>
      </CodeBlockHeader>
      <CodeBlockContent>
        {lines.map((line, i) => (
          <CodeBlockLine key={i}>{line}</CodeBlockLine>
        ))}
      </CodeBlockContent>
    </CodeBlock>
  )
}

const DefaultCode = defaultComponents.code as React.ComponentType<React.ComponentProps<'code'> & ExtraProps>

function MarkdownCode(props: React.ComponentProps<'code'> & ExtraProps) {
  const { node: _node, className, children, ...rest } = props
  void _node
  const renderCtx = useContext(MarkdownRenderContext)
  const incomplete = useIsCodeFenceIncomplete()
  // Streamdown marks fenced code with data-block. Everything else is inline.
  if (!('data-block' in rest)) {
    return (
      <code className="rounded-sm bg-muted px-1 py-0.5 font-mono text-[0.875em]" {...rest}>
        {children}
      </code>
    )
  }
  const language = (/language-(\S+)/.exec(className ?? '')?.[1] ?? '').toLowerCase()
  if (language === CODEX_DIRECTIVE_FENCE_LANG) {
    return <CodexDirectiveBlock raw={typeof children === 'string' ? children : ''} />
  }
  if (language === 'carousel' && !renderCtx.inCarousel) {
    return (
      <MarkdownCarousel
        raw={typeof children === 'string' ? children : ''}
        incomplete={incomplete}
        renderSlide={(slideMd) => (
          <MarkdownRenderContext.Provider value={{ ...renderCtx, inCarousel: true }}>
            <Markdown
              size={renderCtx.size}
              animate={false}
              imageComponent={renderCtx.imageComponent}
            >
              {slideMd}
            </Markdown>
          </MarkdownRenderContext.Provider>
        )}
      />
    )
  }
  if (language === 'mermaid') return <DefaultCode {...props} />
  return <MarkdownCodeBlock code={typeof children === 'string' ? children : ''} language={language} />
}

function MarkdownLink({ href, children, node: _node, ...rest }: React.ComponentProps<'a'> & ExtraProps) {
  void _node
  const env = useThreadEnv()
  const { t } = useI18n()
  if (href?.startsWith(CODEX_CITATION_HREF_PREFIX)) {
    return <CodexFileCitationInline href={href} />
  }
  if (href?.startsWith(CODEX_FOLLOWUP_HREF_PREFIX)) {
    return <CodexFollowupChip href={href}>{children}</CodexFollowupChip>
  }
  const internalNav = href ? appNavLinkOfHref(href) : null
  if (internalNav) {
    const canonicalUrl = canonicalAppNavUrl(internalNav)
    const title = typeof rest.title === 'string' ? rest.title : canonicalUrl
    return (
      <button
        type="button"
        title={title}
        data-streamdown="link"
        data-internal-ref="app_route"
        data-app-route-kind={internalNav.kind}
        className="inline cursor-pointer appearance-none bg-transparent p-0 text-start font-medium text-primary underline wrap-anywhere"
        onClick={(e) => {
          e.preventDefault()
          env.open({ kind: 'app_route', route: internalNav })
        }}
        onContextMenu={(e) => {
          const hasSelection = selectedPageText().length > 0
          openDesktopContextMenu(e, [
            {
              id: 'open-app-route',
              label: t('contextMenu.openLink'),
              icon: 'external-link',
              onSelect: () => env.open({ kind: 'app_route', route: internalNav }),
            },
            {
              id: 'copy-app-route',
              label: t('contextMenu.copyLink'),
              icon: 'link',
              onSelect: () => env.copy(canonicalUrl),
            },
            ...(hasSelection
              ? [
                  { type: 'separator' as const },
                  { id: 'copy-selected', label: t('contextMenu.copySelected'), icon: 'copy' as const, role: 'copy' as const },
                ]
              : []),
          ])
        }}
      >
        {children}
      </button>
    )
  }
  const internalFile = href ? fileRefOfHref(href) : null
  // Synthetic `/file?…` links open in the in-app side panel rather than a real Next.js route.
  // Rendering them as inline buttons prevents mobile browsers from treating `/file?…` as a
  // full-page navigation link or flashing broken URL previews over the pinned `/` address bar.
  if (internalFile) {
    const title = typeof rest.title === 'string' ? rest.title : internalFile.path
    return (
      <button
        type="button"
        title={title}
        data-streamdown="link"
        data-internal-ref="file"
        className="inline cursor-pointer appearance-none bg-transparent p-0 text-start font-medium text-primary underline wrap-anywhere"
        onClick={(e) => {
          e.preventDefault()
          env.open({ kind: 'file', ...internalFile })
        }}
        onContextMenu={(e) => {
          const hasSelection = selectedPageText().length > 0
          const resolvedPath = resolveDevicePath(internalFile.path, env.sessionMeta?.cwd)
          openLocalPathContextMenu(e, {
            path: resolvedPath,
            kind: 'file',
            isLocal: isDesktopLocalTarget({ explicitIsLocal: env.isLocalDevice }),
            t,
            desktopOnly: true,
            buildEntries: (localEntries) => [
              {
                id: 'open-file',
                label: t('contextMenu.openFile'),
                icon: 'file',
                onSelect: () => env.open({ kind: 'file', ...internalFile }),
              },
              ...(localEntries.length > 0 ? [{ type: 'separator' as const }, ...localEntries] : []),
              { type: 'separator' },
              {
                id: 'copy-path',
                label: t('panel.copyPath'),
                icon: 'copy',
                onSelect: () => env.copy(internalFile.path),
              },
              ...(hasSelection
                ? [
                    { type: 'separator' as const },
                    { id: 'copy-selected', label: t('contextMenu.copySelected'), icon: 'copy' as const, role: 'copy' as const },
                  ]
                : []),
            ],
          })
        }}
      >
        {children}
      </button>
    )
  }
  return (
    <a
      {...rest}
      href={href}
      data-streamdown="link"
      className="wrap-anywhere font-medium text-primary underline"
      onClick={(e) => {
        e.preventDefault()
        if (!href) return
        if (href.startsWith('#')) {
          scrollToMarkdownAnchor(e.currentTarget, href)
          return
        }
        const ref = driveRefOfHref(href)
        env.open(ref !== null ? { kind: 'drive', ref } : { kind: 'url', url: href })
      }}
      onContextMenu={(e) => {
        if (!href) return
        const ref = driveRefOfHref(href)
        const hasSelection = selectedPageText().length > 0
        const bridge = getDesktopBridge()
        if (ref !== null) {
          openDesktopContextMenu(e, [
            {
              id: 'open-drive',
              label: t('contextMenu.openFile'),
              icon: 'file',
              onSelect: () => env.open({ kind: 'drive', ref }),
            },
            {
              id: 'copy-ref',
              label: t('contextMenu.copyFileRef'),
              icon: 'link',
              onSelect: () => env.copy(ref),
            },
            ...(hasSelection
              ? [
                  { type: 'separator' as const },
                  { id: 'copy-selected', label: t('contextMenu.copySelected'), icon: 'copy' as const, role: 'copy' as const },
                ]
              : []),
          ])
          return
        }
        const isHttp = /^https?:\/\//i.test(href)
        openDesktopContextMenu(e, [
          {
            id: 'open-link',
            label: t('contextMenu.openLink'),
            icon: 'globe',
            onSelect: () => env.open({ kind: 'url', url: href }),
          },
          isHttp && bridge
            ? {
                id: 'open-external',
                label: t('panel.browserOpenExternal'),
                icon: 'external-link',
                onSelect: () => void bridge.openExternal(href),
              }
            : null,
          {
            id: 'copy-link',
            label: t('contextMenu.copyLink'),
            icon: 'link',
            onSelect: () => env.copy(href),
          },
          ...(hasSelection
            ? [
                { type: 'separator' as const },
                { id: 'copy-selected', label: t('contextMenu.copySelected'), icon: 'copy' as const, role: 'copy' as const },
              ]
            : []),
        ])
      }}
    >
      {children}
    </a>
  )
}

const components = { code: MarkdownCode, a: MarkdownLink, img: MarkdownImage, table: MarkdownTable }

const DEFAULT_MARKDOWN_CONTROLS: ControlsConfig = {
  table: { copy: true, download: true, fullscreen: false },
  code: true,
  mermaid: true,
  image: true,
}

function resolveMarkdownControls(controls: ControlsConfig | undefined): ControlsConfig {
  if (controls === undefined || controls === true) return DEFAULT_MARKDOWN_CONTROLS
  if (controls === false) return false
  const table =
    controls.table === false
      ? false
      : typeof controls.table === 'object'
        ? {
            copy: controls.table.copy !== false,
            download: controls.table.download !== false,
            fullscreen: false,
          }
        : { copy: true, download: true, fullscreen: false }
  return { ...controls, table }
}

function resolveTableControls(controls: ControlsConfig, streaming: boolean): MarkdownTableControls {
  if (controls === false) {
    return { showCopy: false, showDownload: false, streaming }
  }
  if (controls === true || controls.table === true || controls.table === undefined) {
    return { showCopy: true, showDownload: true, streaming }
  }
  if (controls.table === false) {
    return { showCopy: false, showDownload: false, streaming }
  }
  return {
    showCopy: controls.table.copy !== false,
    showDownload: controls.table.download !== false,
    streaming,
  }
}

/**
 * Message IDs already in-progress with substantial text in the first-screen snapshot when restoring a
 * running session. Context value only changes on session switch (never on streaming updates), so
 * subscribing Markdown blocks incur zero extra re-renders during live streaming.
 */
export const InitialSnapshotIdsContext = createContext<ReadonlySet<string> | undefined>(undefined)

export function useIsInitialSnapshotMessage(messageId?: string): boolean {
  const ids = useContext(InitialSnapshotIdsContext)
  return Boolean(messageId && ids?.has(messageId))
}

/**
 * `reading` is the size of a conversation (15px, line height 1.7, headings only a step above the text);
 * `compact` is for thinking, tool output and other secondary text (14px). See web-v3/AGENTS.md › 字号与层级.
 */
type MarkdownSize = 'reading' | 'compact'

function MarkdownImpl({
  children,
  streaming = false,
  animate = true,
  className,
  size = 'reading',
  imageComponent,
}: {
  children: string
  streaming?: boolean
  /** Set false when restoring a running session's pre-existing bulk output so first paint renders immediately. */
  animate?: boolean
  className?: string
  size?: MarkdownSize
  imageComponent?: React.ComponentType<React.ComponentProps<'img'> & ExtraProps>
}) {
  const env = useThreadEnv()
  const streamdownTranslations = useStreamdownTranslations()
  // One-way mount latch: if a block mounts with `animate={false}` (restoring an already-running session's
  // pre-existing bulk output), keep animation off for this mount because flipping Streamdown's `animated`
  // from false -> true resets block counters and replays all existing text from char 0.
  const [suppressedOnMount] = useState(() => !animate)
  // One-way mode latch: completed historical messages mount directly in lightweight `static` mode
  // (bypassing streaming `remend` & block splitting on LazyTurn scroll remounts), while messages that
  // begin streaming stay in `streaming` mode through completion so finishing never remounts their DOM.
  const [mountedStatic] = useState(() => !streaming)
  const content = useMemo(() => preprocessCodexDirectives(children, { streaming }), [children, streaming])
  const plugins = usePlugins(content)
  const controls = useMemo(() => resolveMarkdownControls(env.markdownControls), [env.markdownControls])
  const tableControls = useMemo(() => resolveTableControls(controls, streaming), [controls, streaming])
  const resolvedComponents = useMemo(
    () => (imageComponent ? { ...components, img: imageComponent } : components),
    [imageComponent]
  )
  const parentRenderCtx = useContext(MarkdownRenderContext)
  const renderCtxValue = useMemo<MarkdownRenderContextValue>(
    () => ({
      size,
      imageComponent: imageComponent ?? parentRenderCtx.imageComponent,
      inCarousel: parentRenderCtx.inCarousel,
    }),
    [imageComponent, parentRenderCtx.imageComponent, parentRenderCtx.inCarousel, size]
  )
  const animated = !env.reduceMotion && animate && !suppressedOnMount
  return (
    <MarkdownRenderContext.Provider value={renderCtxValue}>
      <MarkdownTableControlsContext.Provider value={tableControls}>
        <Streamdown
          className={cn('aa-md min-w-0', size === 'compact' && 'aa-md-compact', className)}
          mode={mountedStatic ? 'static' : 'streaming'}
          plugins={plugins}
          remarkPlugins={markdownRemarkPlugins}
          rehypePlugins={markdownRehypePlugins}
          components={resolvedComponents}
          translations={streamdownTranslations}
          animated={animated}
          isAnimating={streaming}
          lineNumbers={false}
          controls={controls}
        >
          {content}
        </Streamdown>
      </MarkdownTableControlsContext.Provider>
    </MarkdownRenderContext.Provider>
  )
}

export const Markdown = memo(MarkdownImpl) as (props: {
  children: string
  streaming?: boolean
  animate?: boolean
  className?: string
  size?: MarkdownSize
  imageComponent?: React.ComponentType<React.ComponentProps<'img'> & ExtraProps>
}) => React.ReactElement
