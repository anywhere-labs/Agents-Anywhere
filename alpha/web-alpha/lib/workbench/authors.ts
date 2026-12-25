import type { MessageKey } from "@/lib/i18n"
import { isDesktopApp } from "@/lib/platform/desktop"

/** The client surface this window is: the Desktop app, or a browser. */
export type ClientSurface = "desktop" | "web"

/**
 * Cross-platform author attribution token carried in RPC metadata (`aa-client-platform`)
 * and timeline item extensions (`aa/author_platform`, `aa/resolved_by.platform`).
 */
export type ClientAuthorPlatform =
  | "desktop"
  | "web"
  | "web_mobile"
  | "ios"
  | "android"
  | "cli"
  | "mcp"

export const CLIENT_PLATFORM_METADATA_KEY = "aa-client-platform"
export const CLIENT_USER_NAME_METADATA_KEY = "aa-client-user-name"

const VALID_AUTHOR_PLATFORMS = new Set<string>([
  "desktop",
  "web",
  "web_mobile",
  "ios",
  "android",
  "cli",
  "mcp",
])

export function parseClientAuthorPlatform(raw: unknown): ClientAuthorPlatform | null {
  if (typeof raw !== "string") return null
  const normalized = raw.trim().toLowerCase()
  return VALID_AUTHOR_PLATFORMS.has(normalized) ? (normalized as ClientAuthorPlatform) : null
}

/**
 * Detect this client's platform classification for outgoing RPC metadata and same-platform hiding:
 * - Electron Desktop app -> `"desktop"`
 * - Mobile browser / narrow touch browser -> `"web_mobile"`
 * - Desktop browser -> `"web"`
 */
export function detectClientAuthorPlatform(env?: {
  isDesktop?: boolean
  userAgent?: string
  viewportWidth?: number
  coarsePointer?: boolean
}): ClientAuthorPlatform {
  const desktop = env?.isDesktop ?? isDesktopApp()
  if (desktop) return "desktop"
  const ua =
    env?.userAgent ??
    (typeof navigator !== "undefined" ? navigator.userAgent : "")
  if (/Android|iPhone|iPad|iPod|Mobile|Windows Phone|HarmonyOS/i.test(ua)) {
    return "web_mobile"
  }
  const width =
    env?.viewportWidth ??
    (typeof window !== "undefined" ? window.innerWidth : 1280)
  const coarse =
    env?.coarsePointer ??
    (typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(pointer: coarse)").matches
      : false)
  if (coarse && width < 900) return "web_mobile"
  return "web"
}

export function authorPlatformLabelKey(platform: ClientAuthorPlatform): MessageKey {
  switch (platform) {
    case "desktop":
      return "conv.authorDesktop"
    case "web":
      return "conv.authorWeb"
    case "web_mobile":
      return "conv.authorWebMobile"
    case "ios":
      return "conv.authorIos"
    case "android":
      return "conv.authorAndroid"
    case "cli":
      return "conv.authorCli"
    case "mcp":
      return "conv.authorMcp"
  }
}

export interface ClientAuthor {
  /** A localized name for a client we know; anything else keeps the label it sent (without the principal prefix). */
  name: { key: MessageKey } | { text: string }
  /** The author is this window's own client, so the thread needs no attribution. */
  own: boolean
}

const LOCAL_CLIENT = /^local_client(?::([A-Za-z0-9._-]{1,64}))?$/

/**
 * A message's `aa/author_label` is the caller's mesh principal — `local_client:desktop` for the Desktop app's own
 * local tunnel, `local_client` for the local CLI. Those are not names; map the ones we know, drop the rest to their
 * readable label, and flag a client that is this window (a message you wrote here shows no author at all).
 */
export function clientAuthorOf(
  author: string,
  surface: ClientSurface,
  ownClientId?: string | null
): ClientAuthor | null {
  if (ownClientId && author === ownClientId) return { name: { key: "conv.authorOtherClient" }, own: true }
  // A remote client names itself by its generated id (`cli_web_…`): the same Web/Desktop client code on another
  // window or device. The id itself tells the user nothing.
  if (/^cli_[a-z0-9]+_[0-9a-f]+$/i.test(author)) return { name: { key: "conv.authorOtherClient" }, own: false }
  const local = LOCAL_CLIENT.exec(author)
  if (local) {
    const who = local[1]
    if (!who) return { name: { key: "conv.authorLocal" }, own: false }
    if (who === "cli") return { name: { key: "conv.authorLocal" }, own: false }
    if (who === "desktop") return { name: { key: "conv.authorDesktop" }, own: surface === "desktop" }
    if (who === "web") return { name: { key: "conv.authorWeb" }, own: surface === "web" }
    return { name: { text: who }, own: false }
  }
  const normalizedLocal = author.toLowerCase()
  if (normalizedLocal === "local_admin" || normalizedLocal === "local admin") {
    return { name: { key: "conv.authorLocalAdmin" }, own: surface === "desktop" }
  }
  if (normalizedLocal === "local client") {
    return { name: { key: "conv.authorLocal" }, own: false }
  }
  return null
}

function inferPlatformFromLegacyAuthor(author: string): ClientAuthorPlatform | null {
  if (!author) return null
  const lower = author.toLowerCase()
  if (lower === "local_admin" || lower === "local admin" || author === "local_client:desktop") return "desktop"
  if (author === "local_client:web") return "web"
  if (author === "local_client" || author === "local_client:cli" || lower === "local client") return "cli"
  if (author.startsWith("mcp:") || author === "mcp") return "mcp"
  if (/^cli_desktop_/i.test(author)) return "desktop"
  if (/^cli_ios_/i.test(author)) return "ios"
  if (/^cli_android_/i.test(author)) return "android"
  if (/^cli_web_/i.test(author)) return "web"
  return null
}

const SHARE_PRINCIPAL_USER_RE = /(?:^|[:/])share:[^:/\s]+[:/]user:([^:/\s]+)/
const USER_PRINCIPAL_RE = /(?:^|[:/])user:([^:/\s]+)/

function isExplicitHostLocalAuthor(author: string): boolean {
  const lower = author.toLowerCase()
  return (
    lower === "local_admin" ||
    lower === "local admin" ||
    lower === "local client" ||
    lower.startsWith("local_client")
  )
}

/**
 * Resolve the display label for a message / approval author relative to the viewer's own platform.
 *
 * Platform-level attribution rule:
 * - Same platform as the viewer -> returns `null` (no redundant badge).
 * - Different platform -> returns the localized platform name (Desktop / Web / Mobile Web / iOS / Android / CLI / MCP).
 * - Legacy messages without `author_platform` fall back to inferring platform from principal/label, or returning
 *   a safe fallback label for another user / paired client.
 */
export function resolveMessageAuthorLabel(input: {
  author?: string | null
  authorPlatform?: string | null
  authorUserId?: string | null
  authorName?: string | null
  currentPlatform: ClientAuthorPlatform
  myUserId?: string | null
  myClientId?: string | null
  myPublicKey?: string | null
  isSharedDevice?: boolean
  sharedOwnerName?: string | null
  t: (key: MessageKey) => string
}): string | null {
  const author = (input.author ?? "").trim()
  const authorUserId = (input.authorUserId ?? "").trim()
  const authorName = (input.authorName ?? "").trim()
  const myUserId = (input.myUserId ?? "").trim()
  const sharedOwnerName = (input.sharedOwnerName ?? "").trim()

  // Multi-user shared device attribution: messages & approvals from another user ALWAYS resolve to a
  // non-null sender label (even when sent from the same client platform or without `author_name`),
  // so `Answered` never misclassifies another user's approval as "You".
  const isOther = isOtherUserMessage({
    author,
    authorUserId,
    myUserId,
    isSharedDevice: input.isSharedDevice,
  })
  if (isOther) {
    if (authorName) return authorName
    const isExplicitHostLocal = isExplicitHostLocalAuthor(author)
    const isSharePrincipal = SHARE_PRINCIPAL_USER_RE.test(author)
    const isExplicitOtherUser = Boolean(authorUserId && myUserId && authorUserId !== myUserId)
    const isUnattributedHostTurn = !author && !isExplicitOtherUser
    const isOwnerPlainPrincipal = !isSharePrincipal && USER_PRINCIPAL_RE.test(author)
    const isSharedOwnerTurn =
      Boolean(input.isSharedDevice) &&
      !isSharePrincipal &&
      (isExplicitHostLocal || isOwnerPlainPrincipal || isUnattributedHostTurn)
    if (isSharedOwnerTurn && sharedOwnerName) {
      return sharedOwnerName
    }
    if (
      author &&
      !isExplicitHostLocal &&
      !isSharePrincipal &&
      !author.startsWith("principal:") &&
      !author.startsWith("share:") &&
      !author.startsWith("user:") &&
      !author.startsWith("e2e:") &&
      !author.startsWith("local:") &&
      !/^cli_[a-z0-9]+_[0-9a-f]+$/i.test(author)
    ) {
      return author
    }
    return isExplicitHostLocal || isUnattributedHostTurn || isSharedOwnerTurn
      ? input.t("conv.authorLocal")
      : input.t("conv.authorCollaborator")
  }

  const explicitPlatform = parseClientAuthorPlatform(input.authorPlatform)
  const effectivePlatform = explicitPlatform ?? inferPlatformFromLegacyAuthor(author)

  if (effectivePlatform) {
    if (effectivePlatform === input.currentPlatform) return null
    return input.t(authorPlatformLabelKey(effectivePlatform))
  }

  if (!author) return null
  if (input.myUserId && author.includes(`user:${input.myUserId}`)) {
    // Legacy message from our own account sent by an older client that did not attach `aa-client-platform`:
    // we cannot distinguish its platform reliably, so keep it quiet instead of printing a raw `user:<id>` string.
    return null
  }
  if (author.startsWith("e2e:")) {
    return input.myPublicKey && author.includes(input.myPublicKey)
      ? null
      : input.t("conv.pairedClient")
  }
  const surface: ClientSurface = input.currentPlatform === "desktop" ? "desktop" : "web"
  const legacy = clientAuthorOf(author, surface, input.myClientId)
  if (legacy) {
    if (legacy.own) return null
    return "key" in legacy.name ? input.t(legacy.name.key) : legacy.name.text
  }
  return author
}

/**
 * True when a user message in a shared session was sent by another user (collaborator vs owner,
 * or another collaborator), so the thread aligns it to the start (left) edge instead of the viewer's
 * own end (right) edge.
 *
 * Messages from the viewer's own account across other devices/platforms (iOS / Android / Desktop / Web / CLI / MCP)
 * return `false` and stay right-aligned.
 */
export function isOtherUserMessage(input: {
  author?: string | null
  authorUserId?: string | null
  myUserId?: string | null
  isSharedDevice?: boolean
}): boolean {
  const authorUserId = (input.authorUserId ?? "").trim()
  const myUserId = (input.myUserId ?? "").trim()
  if (authorUserId && myUserId) {
    return authorUserId !== myUserId
  }
  const author = (input.author ?? "").trim()
  if (author && myUserId) {
    const shareUserMatch = SHARE_PRINCIPAL_USER_RE.exec(author)
    if (shareUserMatch?.[1]) {
      return shareUserMatch[1] !== myUserId
    }
    const userMatch = USER_PRINCIPAL_RE.exec(author)
    if (userMatch?.[1]) {
      return userMatch[1] !== myUserId
    }
  }
  if (input.isSharedDevice) {
    // On a device shared with the viewer, collaborator messages from the viewer carry a matching
    // `authorUserId` or `share:...:user:<myUserId>` principal. Any unattributed / host-local /
    // legacy / LAN owner turn belongs to another user (the device owner) and aligns on the left.
    return true
  }
  return false
}
