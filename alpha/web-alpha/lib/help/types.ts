export type HelpPageId =
  | "overview"
  | "getting-started"
  | "mobile"
  | "settings"
  | "proxies"
  | "local-direct"
  | "security"
  | "security-boundary"
  | "agents"
  | "credentials"
  | "agents-claude"
  | "agents-codex"
  | "agents-antigravity"
  | "agents-dsh"
  | "agents-workbuddy"
  | "agents-more"
  | "workspace"
  | "orches"
  | "sharing"

export interface HelpActionLink {
  href: string
  label: string
  variant?: "default" | "outline"
}

export interface HelpCardItem {
  href: string
  title: string
  body: string
  agentIds?: string[]
}

export interface HelpStepItem {
  title: string
  body: string
  code?: string
}

export interface HelpFaqItem {
  question: string
  answer: string
  defaultOpen?: boolean
}

export interface HelpAgentSummaryItem {
  id: string
  name: string
  summary: string
  badge?: string
}

export type HelpBlock =
  | { type: "prose"; text: string }
  | { type: "bullets"; items: string[] }
  | { type: "steps"; items: HelpStepItem[] }
  | { type: "table"; head: string[]; rows: string[][] }
  | { type: "callout"; title?: string; text: string; tone?: "info" | "caution" }
  | { type: "cards"; items: HelpCardItem[] }
  | { type: "faq"; items: HelpFaqItem[] }
  | { type: "disclosure"; summary: string; paragraphs: string[] }
  | { type: "code"; label?: string; code: string }
  | {
      type: "figure"
      srcDark: string
      srcLight: string
      alt: string
      caption?: string
      aspect?: "wide" | "dialog"
    }
  | { type: "agentList"; items: HelpAgentSummaryItem[] }

export interface HelpSectionSpec {
  id: string
  title: string
  keywords?: string[]
  blocks: HelpBlock[]
}

export interface HelpArticle {
  id: HelpPageId
  title: string
  description: string
  keywords: string[]
  agentIds?: string[]
  actions?: HelpActionLink[]
  sections: HelpSectionSpec[]
}
