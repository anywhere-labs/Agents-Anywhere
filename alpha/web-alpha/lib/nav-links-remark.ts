/**
 * Remark plugin & AST helpers for rewriting `aa://` and allowlisted in-app navigation links.
 * Split out of `lib/nav-links.ts` to keep the core parser/encoder module compact and focused.
 */

import type { AppNavMatch, AppNavRoute } from "@/lib/nav-links"

export interface NavLinksRemarkDeps {
  appNavHrefPrefix: string
  aaTokenBefore: RegExp
  hasControlChars: (value: string) => boolean
  parseAppNavLink: (url: string) => AppNavRoute | null
  appNavHref: (route: AppNavRoute) => string
  findAppNavUrls: (text: string) => AppNavMatch[]
}

interface MdNode {
  type: string
  value?: string
  url?: string
  identifier?: string
  position?: {
    start?: { offset?: number }
    end?: { offset?: number }
  }
  children?: MdNode[]
}

const RAW_HTML_TAG_RE = /<(\/)?(a|pre|code)(?=[\s/>]|$)[^>]*>/giu

function collectDefinitionUrls(node: MdNode, out = new Map<string, string>()): Map<string, string> {
  if (node.type === "definition" && node.identifier && node.url) {
    const key = node.identifier.trim().toLowerCase()
    if (key && !out.has(key)) out.set(key, node.url)
  }
  if (node.children) {
    for (const child of node.children) collectDefinitionUrls(child, out)
  }
  return out
}

/**
 * Returns the raw text of a `remark-gfm` autolink-literal node (`www.example.com` -> `http://www.example.com`,
 * `user@example.com` -> `mailto:user@example.com`), or `null` for explicit Markdown `[label](url)` or `<url>` links.
 *
 * `mdast-util-gfm-autolink-literal` synthesizes nodes without source `position` (or with an exact label-length span),
 * whereas explicit `[example.com](https://example.com)` and `<https://example.com>` always carry a wider `position`.
 */
function gfmAutolinkLiteralText(node: MdNode | undefined): string | null {
  if (!node || node.type !== "link" || !node.url || !Array.isArray(node.children) || node.children.length !== 1) {
    return null
  }
  const only = node.children[0]
  if (!only || only.type !== "text" || !only.value) return null
  const label = only.value
  if (node.position) {
    const startOff = node.position.start?.offset
    const endOff = node.position.end?.offset
    if (typeof startOff !== "number" || typeof endOff !== "number" || endOff - startOff !== label.length) {
      return null
    }
  }
  const url = node.url
  if (url === label || url === `http://${label}` || url === `https://${label}` || url === `mailto:${label}`) {
    return label
  }
  return null
}

function updateRawHtmlDepths(
  htmlValue: string,
  state: { a: number; pre: number; code: number }
): void {
  for (const m of htmlValue.matchAll(RAW_HTML_TAG_RE)) {
    const rawTag = m[0]!
    const isClose = Boolean(m[1])
    const tag = m[2]!.toLowerCase() as "a" | "pre" | "code"
    const isSelfClosing = !isClose && /\/\s*>$/u.test(rawTag)
    if (isSelfClosing) continue
    if (isClose) {
      state[tag] = Math.max(0, state[tag] - 1)
    } else {
      state[tag] += 1
    }
  }
}

function isContiguousInlineSibling(sibling: MdNode | undefined): boolean {
  if (!sibling) return false
  // Only formatting markers (`__`, `*`, `~`) split bare URL tokens like `aa://settings/__proto__`;
  // explicit Markdown links (`[label](url)` / `<url>`) and inline code start with hard URL delimiters.
  return sibling.type === "strong" || sibling.type === "emphasis" || sibling.type === "delete"
}

export function createRemarkAppNavLinks(deps: NavLinksRemarkDeps) {
  function isAppNavCandidateUrl(url: string | undefined): boolean {
    if (!url) return false
    const trimmed = url.trim()
    return (
      /^aa:\/\//iu.test(trimmed) ||
      trimmed.startsWith(deps.appNavHrefPrefix) ||
      deps.parseAppNavLink(url) !== null
    )
  }

  /** True when a `text` node ends mid-token inside an unbroken `aa://…` URL (no whitespace/delimiter before EOF). */
  function endsWithOpenAaUrl(text: string): boolean {
    const lower = text.toLowerCase()
    const lastIdx = lower.lastIndexOf("aa://")
    if (lastIdx < 0) return false
    if (lastIdx > 0 && deps.aaTokenBefore.test(text[lastIdx - 1]!)) return false
    const tail = text.slice(lastIdx + 5)
    // Must have no whitespace or hard URL terminators between `aa://` and the end of the text node.
    return !/[\s\p{Cc}\p{Cf}[\]<>"'|`。，、；：！？]/u.test(tail)
  }

  /**
   * Rejoin `aa://…` bare URLs that `remark-gfm` autolink-literals split mid-path (e.g. `aa://drive/www.example.com/a.pdf`
   * or `aa://sessions/d/www.example.com` or `aa://drive/user@example.com/q3.pdf`) back into a single text node so
   * internal routes are NEVER hijacked into external `http://www.*` or `mailto:` links.
   */
  function rejoinGfmSplitAppNavNodes(children: readonly MdNode[]): MdNode[] {
    const out: MdNode[] = []
    let i = 0
    while (i < children.length) {
      const cur = children[i]!
      if (cur.type === "text" && cur.value && endsWithOpenAaUrl(cur.value)) {
        let merged = cur.value
        let j = i + 1
        let didMerge = false
        while (j < children.length) {
          const autoText = gfmAutolinkLiteralText(children[j])
          if (autoText !== null) {
            merged += autoText
            didMerge = true
            j += 1
            // Absorb immediately following text fragment (e.g. `/Reports/Q3.pdf` after `user@example.com`)
            if (j < children.length && children[j]!.type === "text" && children[j]!.value) {
              const nextText = children[j]!.value!
              merged += nextText
              j += 1
              if (!endsWithOpenAaUrl(merged)) break
            }
          } else {
            break
          }
        }
        if (didMerge) {
          out.push({ type: "text", value: merged })
          i = j
          continue
        }
      }
      out.push(cur)
      i += 1
    }
    return out
  }

  function splitTextForAppNav(node: MdNode, hasContiguousNextSibling: boolean): MdNode[] {
    const text = node.value ?? ""
    const matches = deps.findAppNavUrls(text)
    if (!matches.length) return [node]
    const out: MdNode[] = []
    let at = 0
    for (const m of matches) {
      // If Markdown formatting split a malformed bare URL (e.g. `aa://settings/__proto__` -> text `aa://settings/`
      // immediately followed by `<strong>proto</strong>`), skip the truncated prefix rather than linkifying it.
      if (hasContiguousNextSibling && m.end === text.length) {
        continue
      }
      if (m.start > at) out.push({ type: "text", value: text.slice(at, m.start) })
      out.push({
        type: "link",
        url: deps.appNavHref(m.route),
        children: [{ type: "text", value: m.raw }],
      })
      at = m.end
    }
    if (at === 0) return [node]
    if (at < text.length) out.push({ type: "text", value: text.slice(at) })
    return out
  }

  function walkNavLinks(
    node: MdNode,
    definitions: ReadonlyMap<string, string>,
    insideHtmlLock = false
  ): void {
    if (!node.children) return
    const source = rejoinGfmSplitAppNavNodes(node.children)
    const next: MdNode[] = []
    const htmlState = { a: 0, pre: 0, code: 0 }
    for (let i = 0; i < source.length; i++) {
      const child = source[i]!
      const locked = insideHtmlLock || htmlState.a > 0 || htmlState.pre > 0 || htmlState.code > 0
      if (child.type === "html" && child.value) {
        updateRawHtmlDepths(child.value, htmlState)
        next.push(child)
      } else if (child.type === "link" || child.type === "definition") {
        if (locked && child.type === "link" && isAppNavCandidateUrl(child.url)) {
          // Inside raw HTML `<a>`/`<code>`/`<pre>`, unwrap `aa://` / app-nav Markdown links & autolinks
          // into their plain children so HTML5 never splits an outer `<a>` or injects buttons inside `<code>`.
          if (Array.isArray(child.children)) next.push(...child.children)
          continue
        }
        if (!locked && child.url) {
          const parsed = deps.parseAppNavLink(child.url)
          if (parsed) child.url = deps.appNavHref(parsed)
        }
        next.push(child)
      } else if (child.type === "linkReference") {
        if (locked) {
          const defUrl = child.identifier ? definitions.get(child.identifier.trim().toLowerCase()) : undefined
          if (isAppNavCandidateUrl(defUrl)) {
            if (Array.isArray(child.children)) next.push(...child.children)
            continue
          }
        }
        next.push(child)
      } else if (child.type === "image") {
        next.push(child)
      } else if (child.type === "inlineCode" && child.value) {
        if (!locked && !deps.hasControlChars(child.value)) {
          const trimmed = child.value.trim()
          if (/^aa:\/\//iu.test(trimmed)) {
            const parsed = deps.parseAppNavLink(trimmed)
            if (parsed) {
              next.push({ type: "link", url: deps.appNavHref(parsed), children: [child] })
              continue
            }
          }
        }
        next.push(child)
      } else if (child.type === "text" && child.value) {
        if (locked) {
          next.push(child)
        } else {
          next.push(...splitTextForAppNav(child, isContiguousInlineSibling(source[i + 1])))
        }
      } else {
        walkNavLinks(child, definitions, locked)
        next.push(child)
      }
    }
    node.children = next
  }

  /**
   * Remark plugin that runs BEFORE `remarkFileRefs`:
   * - Rewrites Markdown links/definitions targeting `aa://…` or allowlisted app routes (`/sessions/…`, `/devices/…`, etc.)
   *   into safe synthetic `/aa-nav?to=…` hrefs.
   * - Turns bare `aa://…` text and inline code spans `` `aa://…` `` into clickable `/aa-nav?to=…` links.
   * - Never touches images, POSIX file paths, or non-allowlisted URLs.
   */
  return function remarkAppNavLinks() {
    return (tree: MdNode) => {
      const definitions = collectDefinitionUrls(tree)
      walkNavLinks(tree, definitions)
    }
  }
}
