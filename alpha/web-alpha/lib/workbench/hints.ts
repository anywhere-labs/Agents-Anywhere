import type { MessageKey } from "@/lib/i18n"

export const GITHUB_STAR_MIN_CONVERSATIONS = 5
export const GITHUB_STAR_URL = "https://github.com/anywhere-labs/Agents-Anywhere"

export type WorkbenchHintId =
  | "mention-at"
  | "preview-cmdk"
  | "local-direct"
  | "model-gateway"
  | "steer-queue"
  | "orches-cli"
  | "workspace-panel"
  | "paste-attach"
  | "mobile-continuity"
  | "github-star"

export interface WorkbenchHintSpec {
  id: WorkbenchHintId
  icon:
    | "sparkles"
    | "command"
    | "wifi"
    | "key"
    | "message"
    | "terminal"
    | "panel"
    | "paperclip"
    | "smartphone"
    | "star"
  textKey: MessageKey
  actionKey: MessageKey
  /** Action kind executed when the user clicks the hint's inline action link. */
  actionKind:
    | "help-mention"
    | "help-workspace"
    | "help-orches"
    | "open-palette"
    | "open-local-direct"
    | "open-providers"
    | "open-sign-in"
    | "open-github"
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
    id: "local-direct",
    icon: "wifi",
    textKey: "hints.localDirect.text",
    actionKey: "hints.localDirect.action",
    actionKind: "open-local-direct",
  },
  {
    id: "model-gateway",
    icon: "key",
    textKey: "hints.modelGateway.text",
    actionKey: "hints.modelGateway.action",
    actionKind: "open-providers",
  },
  {
    id: "steer-queue",
    icon: "message",
    textKey: "hints.steerQueue.text",
    actionKey: "hints.steerQueue.action",
    actionKind: "help-workspace",
  },
  {
    id: "orches-cli",
    icon: "terminal",
    textKey: "hints.orchesCli.text",
    actionKey: "hints.orchesCli.action",
    actionKind: "help-orches",
  },
  {
    id: "workspace-panel",
    icon: "panel",
    textKey: "hints.workspacePanel.text",
    actionKey: "hints.workspacePanel.action",
    actionKind: "help-workspace",
  },
  {
    id: "paste-attach",
    icon: "paperclip",
    textKey: "hints.pasteAttach.text",
    actionKey: "hints.pasteAttach.action",
    actionKind: "help-workspace",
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
  /** Most recently displayed hint ID; rotation advances to the next eligible hint after this one. */
  lastHintShownId?: string
  /** Whether the user is running in Desktop mode. */
  desktopMode: boolean
  /** Local Desktop device ID (required to deep-link into Local Direct settings). */
  localDeviceId?: string | null
  /** Whether the user is currently signed in to an account. */
  signedIn: boolean
  /** Cumulative conversations completed/observed by this user (`max(sessions.length, startedConversationsCount)`). */
  conversationCount: number
}

/** Returns all currently eligible hints in canonical order. */
export function getEligibleHints(input: SelectHintInput): WorkbenchHintSpec[] {
  if (input.showHints === false || input.suppressed) return []
  const dismissed = new Set(input.dismissedHints ?? [])
  const count = Math.max(0, Math.floor(input.conversationCount))

  return WORKBENCH_HINTS.filter((hint) => {
    if (dismissed.has(hint.id)) return false
    if (hint.id === "local-direct") {
      if (!input.desktopMode || !input.localDeviceId) return false
    }
    if (hint.id === "mobile-continuity") {
      if (!input.desktopMode || input.signedIn) return false
    }
    if (hint.id === "github-star") {
      if (count < GITHUB_STAR_MIN_CONVERSATIONS) return false
    }
    return true
  })
}

/**
 * Picks one quiet tip for the bottom-centered slot on `/new`, rotating cleanly past `lastHintShownId`
 * on every visit so users see fresh, genuinely useful tips instead of getting stuck on the first one.
 */
export function selectActiveHint(input: SelectHintInput): WorkbenchHintSpec | null {
  const eligible = getEligibleHints(input)
  if (eligible.length === 0) return null

  const lastId = input.lastHintShownId
  if (!lastId) return eligible[0]!

  const lastIndex = WORKBENCH_HINTS.findIndex((h) => h.id === lastId)
  if (lastIndex === -1) return eligible[0]!

  const eligibleIds = new Set(eligible.map((h) => h.id))
  for (let offset = 1; offset <= WORKBENCH_HINTS.length; offset += 1) {
    const candidate = WORKBENCH_HINTS[(lastIndex + offset) % WORKBENCH_HINTS.length]!
    if (eligibleIds.has(candidate.id)) return candidate
  }

  return eligible[0]!
}

/** Pure helper returning the `localPrefs` patch to permanently dismiss a single hint. */
export function buildDismissHintPatch(
  prevDismissed: readonly string[] | undefined,
  hintId: WorkbenchHintId,
  opts?: { markPrompted?: boolean }
): { dismissedHints: string[]; hintDismissPrompted?: boolean } {
  const existing = prevDismissed ?? []
  const dismissedHints = existing.includes(hintId) ? [...existing] : [...existing, hintId]
  return {
    dismissedHints,
    ...(opts?.markPrompted ? { hintDismissPrompted: true } : {}),
  }
}

/** Pure helper returning the `localPrefs` patch to permanently disable all bottom hints on this device. */
export function buildDisableAllHintsPatch(): { showHints: false; hintDismissPrompted: true } {
  return {
    showHints: false,
    hintDismissPrompted: true,
  }
}
