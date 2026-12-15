import type { Locale } from "@/lib/i18n"
import { HELP_ARTICLES_EN } from "./content-en"
import { HELP_ARTICLES_ZH } from "./content-zh"
import { HELP_PAGES } from "./nav"
import type { HelpArticle, HelpBlock, HelpPageId } from "./types"

export function getHelpArticle(locale: Locale, id: HelpPageId): HelpArticle {
  return locale === "zh-CN" ? HELP_ARTICLES_ZH[id] : HELP_ARTICLES_EN[id]
}

export function getAllHelpArticles(locale: Locale): Record<HelpPageId, HelpArticle> {
  return locale === "zh-CN" ? HELP_ARTICLES_ZH : HELP_ARTICLES_EN
}

export interface HelpSearchHit {
  key: string
  href: string
  pageTitle: string
  sectionTitle?: string
  snippet: string
}

function blockSearchText(block: HelpBlock): string {
  switch (block.type) {
    case "prose":
      return block.text
    case "bullets":
      return block.items.join(" ")
    case "steps":
      return block.items.map((i) => `${i.title} ${i.body} ${i.code ?? ""}`).join(" ")
    case "table":
      return [...block.head, ...block.rows.flat()].join(" ")
    case "callout":
      return `${block.title ?? ""} ${block.text}`
    case "cards":
      return block.items.map((i) => `${i.title} ${i.body}`).join(" ")
    case "faq":
      return block.items.map((i) => `${i.question} ${i.answer}`).join(" ")
    case "disclosure":
      return `${block.summary} ${block.paragraphs.join(" ")}`
    case "code":
      return `${block.label ?? ""} ${block.code}`
    case "figure":
      return `${block.alt} ${block.caption ?? ""}`
    case "agentList":
      return block.items.map((i) => `${i.name} ${i.summary} ${i.badge ?? ""}`).join(" ")
  }
}

function stripInlineMarkup(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
}

/** Fast client-side offline search across all Help pages and sections (bilingual aware). */
export function searchHelpContent(locale: Locale, rawQuery: string, limit = 8): HelpSearchHit[] {
  const query = rawQuery.trim().toLowerCase()
  if (!query) return []
  const tokens = query.split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return []

  const hits: Array<HelpSearchHit & { score: number }> = []
  for (const page of HELP_PAGES) {
    const primary = getHelpArticle(locale, page.id)
    const fallback = getHelpArticle(locale === "zh-CN" ? "en" : "zh-CN", page.id)

    const pageHaystack = [
      primary.title,
      primary.description,
      ...primary.keywords,
      fallback.title,
      ...fallback.keywords,
    ]
      .join(" ")
      .toLowerCase()

    if (tokens.every((tok) => pageHaystack.includes(tok))) {
      const exactKeyword =
        primary.keywords.some((k) => k.toLowerCase() === query) ||
        fallback.keywords.some((k) => k.toLowerCase() === query)
      hits.push({
        key: `page:${page.id}`,
        href: page.href,
        pageTitle: primary.title,
        snippet: stripInlineMarkup(primary.description),
        score: primary.title.toLowerCase().includes(query) ? 100 : exactKeyword ? 95 : 70,
      })
    }

    for (let i = 0; i < primary.sections.length; i += 1) {
      const sec = primary.sections[i]!
      const fbSec = fallback.sections[i]
      const bodyText = sec.blocks.map(blockSearchText).join(" ")
      const secHaystack = [
        primary.title,
        sec.title,
        ...(sec.keywords ?? []),
        bodyText,
        fbSec?.title ?? "",
        ...(fbSec?.keywords ?? []),
      ]
        .join(" ")
        .toLowerCase()

      if (tokens.every((tok) => secHaystack.includes(tok))) {
        const cleanBody = stripInlineMarkup(bodyText).replace(/\s+/g, " ").trim()
        const snippet = cleanBody.length > 96 ? `${cleanBody.slice(0, 96)}…` : cleanBody
        const exactSecKeyword =
          (sec.keywords ?? []).some((k) => k.toLowerCase() === query) ||
          (fbSec?.keywords ?? []).some((k) => k.toLowerCase() === query)
        hits.push({
          key: `sec:${page.id}:${sec.id}`,
          href: `${page.href}#${sec.id}`,
          pageTitle: primary.title,
          sectionTitle: sec.title,
          snippet,
          score: sec.title.toLowerCase().includes(query) ? 90 : exactSecKeyword ? 80 : 50,
        })
      }
    }
  }

  return hits
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ score: _score, ...rest }) => rest)
}
