import type { MessageKey } from "@/lib/i18n"
import type { HelpPageId } from "./types"

export interface HelpNavItem {
  id: HelpPageId
  href: string
  titleKey: MessageKey
}

export interface HelpNavGroup {
  titleKey: MessageKey
  items: readonly HelpNavItem[]
}

/** Standalone Help Center navigation tree, grouped as in Tokens Anywhere's DocsShell. */
export const HELP_NAV: readonly HelpNavGroup[] = [
  {
    titleKey: "help.groupGetStarted",
    items: [
      { id: "overview", href: "/help", titleKey: "help.page.overview" },
      { id: "getting-started", href: "/help/getting-started", titleKey: "help.page.gettingStarted" },
      { id: "mobile", href: "/help/mobile", titleKey: "help.page.mobile" },
    ],
  },
  {
    titleKey: "help.groupCore",
    items: [
      { id: "settings", href: "/help/settings", titleKey: "help.page.settings" },
      { id: "proxies", href: "/help/proxies", titleKey: "help.page.proxies" },
      { id: "local-direct", href: "/help/local-direct", titleKey: "help.page.localDirect" },
      { id: "security", href: "/help/security", titleKey: "help.page.security" },
      { id: "security-boundary", href: "/help/security/boundary", titleKey: "help.page.securityBoundary" },
      { id: "agents", href: "/help/agents", titleKey: "help.page.agents" },
      { id: "credentials", href: "/help/credentials", titleKey: "help.page.credentials" },
    ],
  },
  {
    titleKey: "help.groupAgents",
    items: [
      { id: "agents-claude", href: "/help/agents/claude", titleKey: "help.page.agentsClaude" },
      { id: "agents-codex", href: "/help/agents/codex", titleKey: "help.page.agentsCodex" },
      { id: "agents-antigravity", href: "/help/agents/antigravity", titleKey: "help.page.agentsAntigravity" },
      { id: "agents-dsh", href: "/help/agents/dsh", titleKey: "help.page.agentsDsh" },
      { id: "agents-workbuddy", href: "/help/agents/workbuddy", titleKey: "help.page.agentsWorkbuddy" },
      { id: "agents-more", href: "/help/agents/more", titleKey: "help.page.agentsMore" },
    ],
  },
  {
    titleKey: "help.groupWorkflows",
    items: [
      { id: "workspace", href: "/help/workspace", titleKey: "help.page.workspace" },
      { id: "orches", href: "/help/orches", titleKey: "help.page.orches" },
      { id: "sharing", href: "/help/sharing", titleKey: "help.page.sharing" },
    ],
  },
] as const

export interface FlatHelpNavPage extends HelpNavItem {
  groupKey: MessageKey
}

/** Every help page in reading order, with its parent group for breadcrumbs and Prev/Next links. */
export const HELP_PAGES: readonly FlatHelpNavPage[] = HELP_NAV.flatMap((group) =>
  group.items.map((item) => ({ ...item, groupKey: group.titleKey }))
)

export function helpPageMetaById(id: HelpPageId): FlatHelpNavPage | undefined {
  return HELP_PAGES.find((page) => page.id === id)
}

export function normalizeHelpPath(pathname: string): string {
  if (!pathname) return "/help"
  const trimmed = pathname.replace(/\/+$/, "")
  return trimmed || "/"
}
