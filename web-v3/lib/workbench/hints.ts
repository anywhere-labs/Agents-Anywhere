import type { MessageKey } from "@/lib/i18n"

export const HINT_COOLDOWN_MS = 24 * 60 * 60 * 1000 // 24 hours
export const GITHUB_STAR_MIN_CONVERSATIONS = 5
export const GITHUB_STAR_URL = "https://github.com/anywhere-labs/Agents-Anywhere"

export type WorkbenchHintId = "mention-at" | "preview-cmdk" | "mobile-continuity" | "github-star"

export interface WorkbenchHintSpec {
  id: WorkbenchHintId
  icon: "sparkles" | "command" | "smartphone" | "star"
  textKey: MessageKey
  actionKey: MessageKey
  /** Action kind executed when the user clicks the hint's inline action link. */
  actionKind: "help-mention" | "open-palette" | "open-sign-in" | "open-github"
  /** Dismiss automatically once the user clicks the action (e.g. GitHub Star). */
  dismissOnAction?: boolean
}

export const WORKBENCH_HINTS: readonly WorkbenchHintSpec[] = [
  {
    id: "mention-at",
    icon: "sparkles",
    textKey: "hints.mention.text",
    actionKey: "hints.mention.action",
    actionKind: "help-mention",
  },
  {
    id: "preview-cmdk",
    icon: "command",
    textKey: "hints.previewCmdk.text",
    actionKey: "hints.previewCmdk.action",
    actionKind: "open-palette",
  },
  {
    id: "mobile-continuity",
    icon: "smartphone",
    textKey: "hints.mobile.text",
    actionKey: "hints.mobile.action",
    actionKind: "open-sign-in",
  },
  {
    id: "github-star",
    icon: "star",
    textKey: "hints.githubStar.text",
    actionKey: "hints.githubStar.action",
    actionKind: "open-github",
    dismissOnAction: true,
  },
] as const

export interface SelectHintInput {
  /** Master setting from `localPrefs.showHints` (defaults to `true`). */
  showHints?: boolean
  /** Suppress whenever offline/error notices, empty states, or mobile software keyboard are active. */
  suppressed?: boolean
  /** Permanently dismissed hint IDs. */
  dismissedHints?: readonly string[]
  /** Epoch ms when the user last dismissed a hint (24h cooldown). */
  lastHintDismissedAt?: number
  /** Current wall-clock ms (injectable for tests). */
  now?: number
  /** Whether the user is running in Desktop mode. */
  desktopMode: boolean
  /** Whether the user is currently signed in to an account. */
  signedIn: boolean
  /** Cumulative conversations completed/observed by this user (`max(sessions.length, startedConversationsCount)`). */
  conversationCount: number
}

/**
 * Picks at most one quiet, progressive hint for the bottom-centered slot on `/new`.
 * Returns `null` when hints are turned off, suppressed, cooling down (24h), or exhausted.
 */
export function selectActiveHint(input: SelectHintInput): WorkbenchHintSpec | null {
  if (input.showHints === false || input.suppressed) return null
  const now = input.now ?? Date.now()
  if (
    typeof input.lastHintDismissedAt === "number" &&
    Number.isFinite(input.lastHintDismissedAt) &&
    now - input.lastHintDismissedAt < HINT_COOLDOWN_MS
  ) {
    return null
  }

  const dismissed = new Set(input.dismissedHints ?? [])
  const count = Math.max(0, Math.floor(input.conversationCount))

  for (const hint of WORKBENCH_HINTS) {
    if (dismissed.has(hint.id)) continue
    if (hint.id === "mobile-continuity") {
      if (!input.desktopMode || input.signedIn) continue
    }
    if (hint.id === "github-star") {
      if (count < GITHUB_STAR_MIN_CONVERSATIONS) continue
    }
    return hint
  }

  return null
}

/** Pure helper returning the `localPrefs` patch to permanently dismiss a hint and start the 24h cooldown. */
export function buildDismissHintPatch(
  prevDismissed: readonly string[] | undefined,
  hintId: WorkbenchHintId,
  now: number = Date.now()
): { dismissedHints: string[]; lastHintDismissedAt: number } {
  const existing = prevDismissed ?? []
  const dismissedHints = existing.includes(hintId) ? [...existing] : [...existing, hintId]
  return {
    dismissedHints,
    lastHintDismissedAt: now,
  }
}
