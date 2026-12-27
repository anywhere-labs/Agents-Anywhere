/**
 * AI-clickable in-app navigation links (`aa://` canonical scheme + explicit safe app-relative route allowlist).
 *
 * SSOT contract & deterministic vectors live in `contracts/aa-v3/nav-links.json`.
 *
 * Security invariants:
 * - Strictly allowlists 7 safe navigation destinations (`sessions`, `devices`, `new`, `drive`, `orches`, `settings`, `help`).
 * - Never matches arbitrary POSIX file paths (`/Users/…`, `/etc/…`), auth/OAuth/admin/claim/share endpoints,
 *   traversal segments (`.` / `..`, raw or percent-encoded), control characters, or non-`aa:` external schemes.
 * - Rewrites validated links into synthetic `/aa-nav?to=<canonical>` hrefs BEFORE `remarkFileRefs`, `rehype-sanitize`,
 *   and `rehype-harden` so they never collide with `/file?path=…` and never get stripped or blocked.
 */

import type { DeviceSettingsSection } from "@/lib/mobile-embed/protocol"

export type AppNavDeviceTab = "overview" | "conversations" | "terminals" | "files" | "previews" | "logs"

export type AppNavDeviceSettings =
  | "general"
  | "lan"
  | "permissions"
  | "encryption"
  | "sharing"
  | "hidden"

export type AppNavSettingsSection =
  | "account"
  | "providers"
  | "cloudServices"
  | "orches"
  | "apps"
  | "syncPin"
  | "general"
  | "notifications"
  | "advanced"
  | "developer"
  | "about"

export type AppNavRoute =
  | { kind: "group"; roomId: string }
  | { kind: "groupInvite"; token: string }
  | { kind: "session"; deviceId: string; sessionId: string }
  | { kind: "device"; deviceId: string; tab?: AppNavDeviceTab; settings?: AppNavDeviceSettings }
  | { kind: "new"; deviceId?: string; agent?: string; cwd?: string }
  | { kind: "drive"; path: string; ref?: string }
  | { kind: "orches"; conversationId?: string }
  | { kind: "settings"; section?: AppNavSettingsSection }
  | { kind: "help"; slug?: string }

const ALLOWED_DEVICE_TABS = new Set<AppNavDeviceTab>([
  "overview",
  "conversations",
  "terminals",
  "files",
  "previews",
  "logs",
])

const DEVICE_TAB_ALIASES = new Map<string, AppNavDeviceTab>([["sessions", "conversations"]])

const ALLOWED_DEVICE_SETTINGS = new Set<AppNavDeviceSettings>([
  "general",
  "lan",
  "permissions",
  "encryption",
  "sharing",
  "hidden",
])

const DEVICE_SETTINGS_ALIASES = new Map<string, AppNavDeviceSettings>([
  ["remote", "encryption"],
  ["security", "encryption"],
  ["local-network", "lan"],
  ["network", "lan"],
  ["mcp", "permissions"],
  ["external", "permissions"],
  ["share", "sharing"],
  ["collaborators", "sharing"],
  ["archived", "hidden"],
])

const ALLOWED_SETTINGS_SECTIONS = new Set<AppNavSettingsSection>([
  "account",
  "providers",
  "cloudServices",
  "orches",
  "apps",
  "syncPin",
  "general",
  "notifications",
  "advanced",
  "developer",
  "about",
])

const SETTINGS_SECTION_ALIASES = new Map<string, AppNavSettingsSection>([
  ["appearance", "general"],
  ["local", "general"],
  ["alerts", "notifications"],
  ["push", "notifications"],
  ["vault", "advanced"],
  ["encryption", "advanced"],
  ["releases", "about"],
  ["changelog", "about"],
  ["models", "providers"],
  ["drive", "cloudServices"],
  ["previews", "cloudServices"],
  ["cloud-services", "cloudServices"],
  ["assistant", "orches"],
  ["mcp", "apps"],
  ["pin", "syncPin"],
  ["sync-pin", "syncPin"],
])

const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/u
const HELP_SLUG_SEGMENT_RE = /^[a-z0-9][a-z0-9-]{0,63}$/u
const MAX_PARAM_LEN = 1024

export const APP_NAV_HREF_PREFIX = "/aa-nav?"

function parseQueryParamsStrict(search: string): Map<string, string> | null {
  const out = new Map<string, string>()
  if (!search) return out
  for (const part of search.split("&")) {
    if (!part) continue
    const eq = part.indexOf("=")
    const rawKey = eq >= 0 ? part.slice(0, eq) : part
    const rawVal = eq >= 0 ? part.slice(eq + 1) : ""
    let key: string
    let val: string
    try {
      key = decodeURIComponent(rawKey)
      val = decodeURIComponent(rawVal)
    } catch {
      return null
    }
    if (hasControlChars(key) || hasControlChars(val)) return null
    out.set(key, val)
  }
  return out
}

/**
 * Markdown-safe strict RFC 3986 percent-encoding: leaves only `A-Z a-z 0-9 - .` unescaped (plus
 * encodes any trailing `.` as `%2E`) so `_`, `~`, `!`, `'`, `(`, `)`, `*`, and trailing dots can
 * never collide with CommonMark/GFM emphasis, strikethrough, link delimiters, or sentence punctuation.
 */
export function encodeNavComponent(value: string): string {
  return encodeURIComponent(value)
    .replace(/[!'()*_~]/gu, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(/\.+$/u, (dots) => "%2E".repeat(dots.length))
}

function encodeQueryParams(entries: ReadonlyArray<readonly [string, string | undefined]>): string {
  const parts: string[] = []
  for (const [k, v] of entries) {
    if (v !== undefined && v !== "") {
      parts.push(`${encodeNavComponent(k)}=${encodeNavComponent(v)}`)
    }
  }
  return parts.join("&")
}

function hasControlChars(value: string): boolean {
  return CONTROL_CHAR_RE.test(value)
}

function decodeSegmentStrict(raw: string): string | null {
  if (!raw) return null
  let decoded: string
  try {
    decoded = decodeURIComponent(raw)
  } catch {
    return null
  }
  if (
    !decoded ||
    decoded === "." ||
    decoded === ".." ||
    decoded.includes("/") ||
    decoded.includes("\\") ||
    hasControlChars(decoded)
  ) {
    return null
  }
  return decoded
}

function decodeIdentifierStrict(raw: string): string | null {
  const decoded = decodeSegmentStrict(raw)
  if (!decoded || [...decoded].length > 256 || /\s/u.test(decoded)) return null
  return decoded
}

function normalizeDeviceTab(raw: string | null): AppNavDeviceTab | null | undefined {
  if (raw === null) return undefined
  if (hasControlChars(raw)) return null
  const key = raw.trim().toLowerCase()
  if (!key) return null
  const mapped = DEVICE_TAB_ALIASES.get(key) ?? (key as AppNavDeviceTab)
  return ALLOWED_DEVICE_TABS.has(mapped) ? mapped : null
}

function normalizeDeviceSettings(raw: string | null): AppNavDeviceSettings | null | undefined {
  if (raw === null) return undefined
  if (hasControlChars(raw)) return null
  const key = raw.trim().toLowerCase()
  if (!key) return null
  const mapped = DEVICE_SETTINGS_ALIASES.get(key) ?? (key as AppNavDeviceSettings)
  return ALLOWED_DEVICE_SETTINGS.has(mapped) ? mapped : null
}

/** Validate an ALREADY single-decoded settings section identifier or alias. Never decodes a second time. */
function normalizeSettingsSection(decoded: string | null): AppNavSettingsSection | null | undefined {
  if (decoded === null) return undefined
  if (hasControlChars(decoded) || decoded.includes("/") || decoded.includes("\\")) {
    return null
  }
  const trimmed = decoded.trim()
  if (!trimmed) return null
  if (ALLOWED_SETTINGS_SECTIONS.has(trimmed as AppNavSettingsSection)) {
    return trimmed as AppNavSettingsSection
  }
  const lower = trimmed.toLowerCase()
  const mapped = SETTINGS_SECTION_ALIASES.get(lower)
  if (mapped && ALLOWED_SETTINGS_SECTIONS.has(mapped)) return mapped
  // Case-insensitive match for camelCase canonical sections (e.g. `cloudservices` / `syncpin`).
  for (const sec of ALLOWED_SETTINGS_SECTIONS) {
    if (sec.toLowerCase() === lower) return sec
  }
  return null
}

function validateSafeDriveRef(rawRef: string): string | null {
  if (hasControlChars(rawRef) || rawRef.length > MAX_PARAM_LEN) return null
  const trimmed = rawRef.trim()
  if (!/^drive:\/(?!\/)[^\n]*$/iu.test(trimmed)) return null
  const body = trimmed.slice(6) // keep leading `/`
  if (body.includes("?") || body.includes("#") || body.includes("\\")) return null
  const segments = body.slice(1).split("/")
  for (const seg of segments) {
    if (!seg) continue
    if (!decodeSegmentStrict(seg)) return null
  }
  // Canonicalize scheme prefix to lowercase `drive:` so mobile bridge & EmbedDriveContent always recognize it.
  return `drive:${body}`
}

/** Format a normalized Drive path (`/Exports/Q3 Report.pdf`) as a canonical `drive:/…` reference. */
export function formatCanonicalDriveRef(normalizedPath: string): string {
  const encoded = normalizedPath
    .split("/")
    .filter(Boolean)
    .map((s) => encodeNavComponent(s))
    .join("/")
  return encoded ? `drive:/${encoded}` : "drive:/"
}

function normalizeSafeDrivePath(rawSegments: readonly string[]): string | null {
  const out: string[] = []
  for (const raw of rawSegments) {
    if (!raw) continue
    const decoded = decodeSegmentStrict(raw)
    if (!decoded) return null
    out.push(decoded)
  }
  return out.length === 0 ? "/" : `/${out.join("/")}`
}

function normalizeSafeDriveQueryPath(rawPath: string): string | null {
  if (hasControlChars(rawPath) || rawPath.includes("\\") || rawPath.length > MAX_PARAM_LEN) {
    return null
  }
  const parts = rawPath.split("/")
  const out: string[] = []
  for (const part of parts) {
    if (!part) continue
    if (part === "." || part === "..") return null
    out.push(part)
  }
  return out.length === 0 ? "/" : `/${out.join("/")}`
}

function splitUrlParts(raw: string): {
  isAaScheme: boolean
  rawSegments: string[]
  search: string
  hash: string
} | null {
  if (!raw || hasControlChars(raw)) return null
  const trimmed = raw.trim()
  if (!trimmed) return null

  const hashIdx = trimmed.indexOf("#")
  const beforeHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed
  const hash = hashIdx >= 0 ? trimmed.slice(hashIdx + 1) : ""

  const queryIdx = beforeHash.indexOf("?")
  const pathPart = queryIdx >= 0 ? beforeHash.slice(0, queryIdx) : beforeHash
  const search = queryIdx >= 0 ? beforeHash.slice(queryIdx + 1) : ""

  if (/^aa:\/\//iu.test(pathPart)) {
    const rest = pathPart.slice(5)
    if (!rest || rest.includes("\\")) return null
    const rawSegments = rest.replace(/^\/+/u, "").split("/").filter(Boolean)
    if (rawSegments.length === 0) return null
    return { isAaScheme: true, rawSegments, search, hash }
  }

  if (pathPart.startsWith("/") && !pathPart.startsWith("//")) {
    if (pathPart.includes("\\")) return null
    const rawSegments = pathPart.slice(1).split("/").filter(Boolean)
    if (rawSegments.length === 0) return null
    return { isAaScheme: false, rawSegments, search, hash }
  }

  return null
}

/**
 * Parse a canonical `aa://` URL or an explicit allowlisted app-relative route into a typed `AppNavRoute`.
 * Returns `null` for POSIX file paths, external URLs, disallowed routes, or malformed/unsafe inputs.
 */
export function parseAppNavLink(raw: string): AppNavRoute | null {
  const parts = splitUrlParts(raw)
  if (!parts) return null

  const root = parts.rawSegments[0]!.toLowerCase()
  const rest = parts.rawSegments.slice(1)
  const params = parseQueryParamsStrict(parts.search)
  if (!params) return null

  switch (root) {
    case "groups": {
      if (rest.length !== 1) return null
      const roomId = decodeIdentifierStrict(rest[0]!)
      const token = params.get("token")
      if (roomId === "accept" && token && /^[a-zA-Z0-9._~-]+$/.test(token)) return { kind: "groupInvite", token }
      return roomId && /^rm_[a-zA-Z0-9_-]+$/.test(roomId) ? { kind: "group", roomId } : null
    }
    case "sessions": {
      if (rest.length !== 2) return null
      const deviceId = decodeIdentifierStrict(rest[0]!)
      const sessionId = decodeIdentifierStrict(rest[1]!)
      if (!deviceId || !sessionId) return null
      return { kind: "session", deviceId, sessionId }
    }

    case "devices": {
      if (rest.length !== 1) return null
      const deviceId = decodeIdentifierStrict(rest[0]!)
      if (!deviceId) return null
      const tab = normalizeDeviceTab(params.get("tab") ?? null)
      if (tab === null) return null
      const settings = normalizeDeviceSettings(params.get("settings") ?? null)
      if (settings === null) return null
      return {
        kind: "device",
        deviceId,
        ...(tab !== undefined ? { tab } : {}),
        ...(settings !== undefined ? { settings } : {}),
      }
    }

    case "new": {
      if (rest.length !== 0) return null
      const rawDev = params.get("device") ?? null
      const rawAgent = params.get("agent") ?? null
      const rawCwd = params.get("cwd") ?? null
      const deviceId = rawDev !== null ? rawDev.trim() : undefined
      const agent = rawAgent !== null ? rawAgent.trim() : undefined
      const cwd = rawCwd !== null ? rawCwd.trim() : undefined
      if (
        (deviceId !== undefined && (!deviceId || hasControlChars(deviceId) || deviceId.length > 256 || /\s/u.test(deviceId))) ||
        (agent !== undefined && (!agent || hasControlChars(agent) || agent.length > 128 || /\s/u.test(agent))) ||
        (cwd !== undefined && (!cwd || hasControlChars(cwd) || cwd.length > MAX_PARAM_LEN))
      ) {
        return null
      }
      return {
        kind: "new",
        ...(deviceId ? { deviceId } : {}),
        ...(agent ? { agent } : {}),
        ...(cwd ? { cwd } : {}),
      }
    }

    case "drive": {
      // Leave `/drive?ref=…` to `driveRefOfHref` so existing `drive:/…` link behavior stays 100% untouched.
      if (!parts.isAaScheme && params.has("ref")) return null
      const rawRef = params.get("ref") ?? null
      if (rawRef !== null) {
        const validRef = validateSafeDriveRef(rawRef)
        if (!validRef) return null
        return { kind: "drive", path: "/", ref: validRef }
      }
      if (rest.length > 0) {
        const normalized = normalizeSafeDrivePath(rest)
        if (!normalized) return null
        return { kind: "drive", path: normalized }
      }
      const queryPath = params.get("path") ?? null
      if (queryPath !== null) {
        const normalized = normalizeSafeDriveQueryPath(queryPath)
        if (!normalized) return null
        return { kind: "drive", path: normalized }
      }
      return { kind: "drive", path: "/" }
    }

    case "orches": {
      if (rest.length > 1) return null
      if (rest.length === 1) {
        const conversationId = decodeIdentifierStrict(rest[0]!)
        if (!conversationId) return null
        return { kind: "orches", conversationId }
      }
      return { kind: "orches" }
    }

    case "settings": {
      if (rest.length > 1) return null
      let decodedSection: string | null = null
      if (rest.length === 1) {
        decodedSection = decodeSegmentStrict(rest[0]!)
        if (!decodedSection) return null
      } else if (params.has("section")) {
        decodedSection = params.get("section")!
      } else if (parts.hash) {
        decodedSection = decodeSegmentStrict(parts.hash)
        if (!decodedSection) return null
      }
      const section = normalizeSettingsSection(decodedSection)
      if (section === null) return null
      return {
        kind: "settings",
        ...(section !== undefined ? { section } : {}),
      }
    }

    case "help": {
      if (rest.length > 2) return null
      if (rest.length === 0) return { kind: "help" }
      const decodedSegments: string[] = []
      for (const seg of rest) {
        const decoded = decodeSegmentStrict(seg)
        if (!decoded || !HELP_SLUG_SEGMENT_RE.test(decoded)) return null
        decodedSegments.push(decoded)
      }
      return { kind: "help", slug: decodedSegments.join("/") }
    }

    default:
      return null
  }
}

/** Canonical `aa://` URL for an `AppNavRoute` (used for display titles, copy-link, and serialization). */
export function canonicalAppNavUrl(route: AppNavRoute): string {
  switch (route.kind) {
    case "group":
      return `aa://groups/${encodeURIComponent(route.roomId)}`
    case "groupInvite":
      return `aa://groups/accept?token=${encodeURIComponent(route.token)}`
    case "session":
      return `aa://sessions/${encodeNavComponent(route.deviceId)}/${encodeNavComponent(route.sessionId)}`
    case "device": {
      const qs = encodeQueryParams([
        ["tab", route.tab],
        ["settings", route.settings],
      ])
      return `aa://devices/${encodeNavComponent(route.deviceId)}${qs ? `?${qs}` : ""}`
    }
    case "new": {
      const qs = encodeQueryParams([
        ["device", route.deviceId],
        ["agent", route.agent],
        ["cwd", route.cwd],
      ])
      return `aa://new${qs ? `?${qs}` : ""}`
    }
    case "drive": {
      if (route.ref) return `aa://drive?ref=${encodeNavComponent(route.ref)}`
      if (!route.path || route.path === "/") return "aa://drive"
      const encoded = route.path
        .split("/")
        .filter(Boolean)
        .map((s) => encodeNavComponent(s))
        .join("/")
      return encoded ? `aa://drive/${encoded}` : "aa://drive"
    }
    case "orches":
      return route.conversationId
        ? `aa://orches/${encodeNavComponent(route.conversationId)}`
        : "aa://orches"
    case "settings":
      return route.section ? `aa://settings/${route.section}` : "aa://settings"
    case "help":
      return route.slug ? `aa://help/${route.slug}` : "aa://help"
  }
}

/** Next.js / Desktop workbench route corresponding to an `AppNavRoute`. */
export function appNavRouteToWebHref(route: AppNavRoute): string {
  switch (route.kind) {
    case "group":
      return `/groups/${encodeURIComponent(route.roomId)}`
    case "groupInvite":
      return `/groups/accept?token=${encodeURIComponent(route.token)}`
    case "session":
      return `/sessions/${encodeNavComponent(route.deviceId)}/${encodeNavComponent(route.sessionId)}`
    case "device": {
      const qs = encodeQueryParams([
        ["tab", route.tab],
        ["settings", route.settings],
      ])
      return `/devices/${encodeNavComponent(route.deviceId)}${qs ? `?${qs}` : ""}`
    }
    case "new": {
      const qs = encodeQueryParams([
        ["device", route.deviceId],
        ["agent", route.agent],
        ["cwd", route.cwd],
      ])
      return `/new${qs ? `?${qs}` : ""}`
    }
    case "drive": {
      if (route.ref) return `/drive?ref=${encodeNavComponent(route.ref)}`
      if (!route.path || route.path === "/") return "/drive"
      // Route non-root Drive paths through `/drive?ref=drive:/…` so `/drive/resolve` transparently opens
      // either a folder OR an individual file instead of failing with `drive_not_a_folder` on files.
      return `/drive?ref=${encodeNavComponent(formatCanonicalDriveRef(route.path))}`
    }
    case "orches":
      return route.conversationId
        ? `/orches/${encodeNavComponent(route.conversationId)}`
        : "/orches"
    case "settings":
      return route.section ? `/settings#${route.section}` : "/settings"
    case "help":
      return route.slug ? `/help/${route.slug}` : "/help"
  }
}

/** Synthetic Markdown href that safely passes `rehype-sanitize` and `rehype-harden`. */
export function appNavHref(route: AppNavRoute): string {
  return `${APP_NAV_HREF_PREFIX}to=${encodeURIComponent(canonicalAppNavUrl(route))}`
}

/** Extract and re-validate an `AppNavRoute` from a synthetic `/aa-nav?to=…` href. */
export function appNavLinkOfHref(href: string): AppNavRoute | null {
  if (!href.startsWith(APP_NAV_HREF_PREFIX)) return null
  const to = new URLSearchParams(href.slice(APP_NAV_HREF_PREFIX.length)).get("to")
  if (!to) return null
  return parseAppNavLink(to)
}

/** Dispatch a validated `AppNavRoute` to the native mobile bridge (using legacy-compatible messages where available). */
export interface AppNavMobileBridge {
  navOpenSession: (deviceId: string, sessionId: string) => void
  navOpenNewSession: (opts?: { deviceId?: string; agentId?: string; cwd?: string }) => void
  navOpenDrive: (refOrPath: string) => void
  navOpenDeviceSettings: (deviceId: string, section?: DeviceSettingsSection) => void
  navOpenRoute: (route: {
    kind: "device" | "orches" | "settings" | "help"
    deviceId?: string
    tab?: string
    section?: string
    slug?: string
    canonicalUrl?: string
  }) => void
  supportsHostCapability?: (capability: string) => boolean
  uiToast?: (message: string, tone?: "default" | "success" | "info" | "warning" | "error") => void
}

const MOBILE_DEVICE_SETTINGS_SECTIONS = new Set<string>([
  "general",
  "lan",
  "permissions",
  "encryption",
  "sharing",
  "hidden",
])

export function dispatchAppRouteToMobileBridge(
  bridge: AppNavMobileBridge,
  route: AppNavRoute,
  opts?: { onUnsupported?: (route: AppNavRoute) => void; unsupportedMessage?: string }
): boolean {
  const canonicalUrl = canonicalAppNavUrl(route)
  switch (route.kind) {
    case "group":
    case "groupInvite":
      opts?.onUnsupported?.(route)
      return false
    case "session":
      bridge.navOpenSession(route.deviceId, route.sessionId)
      return true
    case "new":
      bridge.navOpenNewSession({
        ...(route.deviceId ? { deviceId: route.deviceId } : {}),
        ...(route.agent ? { agentId: route.agent } : {}),
        ...(route.cwd ? { cwd: route.cwd } : {}),
      })
      return true
    case "drive":
      bridge.navOpenDrive(
        route.ref ?? (route.path && route.path !== "/" ? formatCanonicalDriveRef(route.path) : "/")
      )
      return true
    case "device":
      if (route.settings && MOBILE_DEVICE_SETTINGS_SECTIONS.has(route.settings)) {
        bridge.navOpenDeviceSettings(route.deviceId, route.settings as DeviceSettingsSection)
        return true
      }
      if (bridge.supportsHostCapability && !bridge.supportsHostCapability("nav.open_route")) {
        if (opts?.onUnsupported) opts.onUnsupported(route)
        else bridge.uiToast?.(opts?.unsupportedMessage ?? "Update the app to open this link directly.", "info")
        return false
      }
      bridge.navOpenRoute({
        kind: "device",
        deviceId: route.deviceId,
        ...(route.tab ? { tab: route.tab } : {}),
        ...(route.settings ? { section: route.settings } : {}),
        canonicalUrl,
      })
      return true
    case "orches":
      if (bridge.supportsHostCapability && !bridge.supportsHostCapability("nav.open_route")) {
        if (opts?.onUnsupported) opts.onUnsupported(route)
        else bridge.uiToast?.(opts?.unsupportedMessage ?? "Update the app to open this link directly.", "info")
        return false
      }
      bridge.navOpenRoute({
        kind: "orches",
        canonicalUrl,
      })
      return true
    case "settings":
      if (bridge.supportsHostCapability && !bridge.supportsHostCapability("nav.open_route")) {
        if (opts?.onUnsupported) opts.onUnsupported(route)
        else bridge.uiToast?.(opts?.unsupportedMessage ?? "Update the app to open this link directly.", "info")
        return false
      }
      bridge.navOpenRoute({
        kind: "settings",
        ...(route.section ? { section: route.section } : {}),
        canonicalUrl,
      })
      return true
    case "help":
      if (bridge.supportsHostCapability && !bridge.supportsHostCapability("nav.open_route")) {
        if (opts?.onUnsupported) opts.onUnsupported(route)
        else bridge.uiToast?.(opts?.unsupportedMessage ?? "Update the app to open this link directly.", "info")
        return false
      }
      bridge.navOpenRoute({
        kind: "help",
        ...(route.slug ? { slug: route.slug } : {}),
        canonicalUrl,
      })
      return true
  }
}

// ── Bare `aa://` scanning in Markdown text & remark plugin ──────────────────────────────────────────────────────

const AA_START = /aa:\/\//giu
const AA_TOKEN_BEFORE = /[A-Za-z0-9_\-./:@~%+]/
// Note:
// - `\` is excluded from `AA_END` so malformed backslash tokens (`aa://devices/a\b`) are scanned whole and rejected.
// - `(` and `)` are handled as balanced pairs via `CLOSER_OPENER` so `aa://drive/Documents/Review(1).pdf` stays whole
//   while parenthesized prose `(aa://orches)` still stops cleanly before the closing `)`.
const AA_END = /[\s\p{Cc}\p{Cf}[\]<>"'|`。，、；：！？]/u
const TRAILING_PUNCT = /[.,;:!]+$/
const CLOSER_OPENER: Record<string, string> = {
  ")": "(",
  "）": "（",
  "】": "【",
  "」": "「",
  "』": "『",
  "》": "《",
  "”": "“",
}
const OPENERS = new Set(Object.values(CLOSER_OPENER))

function stripTrailingSentencePunct(rawToken: string): string {
  // First strip trailing non-dot sentence punctuation (`, ; : !`), then check for dot-traversal segments (`/.` or `/..`).
  // Returning the unstripped `/.` or `/..` path causes `parseAppNavLink` to reject it cleanly rather than truncating
  // to the parent folder OR treating `..,` as a valid filename.
  const withoutTrail = rawToken.replace(/[,;:!]+$/u, "")
  if (/\/\.{1,2}$/u.test(withoutTrail)) return withoutTrail
  return withoutTrail.replace(TRAILING_PUNCT, "")
}

export interface AppNavMatch {
  start: number
  end: number
  raw: string
  route: AppNavRoute
}

/** Find valid bare `aa://…` (or `<aa://…>`) links inside plain text. Never linkifies bare `/path` prose. */
export function findAppNavUrls(text: string): AppNavMatch[] {
  const found: AppNavMatch[] = []
  let from = 0
  for (const match of text.matchAll(AA_START)) {
    const at = match.index
    if (at < from) continue
    const before = at > 0 ? text[at - 1] : ""
    if (before === "<") {
      const close = text.indexOf(">", at)
      const inner = close === -1 ? "" : text.slice(at, close)
      if (close !== -1 && !inner.includes("\n") && !inner.includes("<")) {
        const parsed = parseAppNavLink(inner)
        if (parsed) {
          found.push({ start: at - 1, end: close + 1, raw: inner, route: parsed })
          from = close + 1
          continue
        }
      }
    } else if (before && AA_TOKEN_BEFORE.test(before)) {
      continue
    }

    const open = new Map<string, number>()
    let end = at + match[0].length
    for (; end < text.length; end++) {
      const ch = text[end]!
      if (AA_END.test(ch)) break
      const opener = CLOSER_OPENER[ch]
      if (opener !== undefined) {
        const depth = open.get(opener) ?? 0
        if (depth === 0) break
        open.set(opener, depth - 1)
      } else if (OPENERS.has(ch)) {
        open.set(ch, (open.get(ch) ?? 0) + 1)
      }
    }
    const candidate = stripTrailingSentencePunct(text.slice(at, end))
    const parsed = parseAppNavLink(candidate)
    if (parsed) {
      found.push({ start: at, end: at + candidate.length, raw: candidate, route: parsed })
      from = at + candidate.length
    } else {
      from = end
    }
  }
  return found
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

/**
 * Remark plugin that runs BEFORE `remarkFileRefs`:
 * - Rewrites Markdown links/definitions targeting `aa://…` or allowlisted app routes (`/sessions/…`, `/devices/…`, etc.)
 *   into safe synthetic `/aa-nav?to=…` hrefs.
 * - Turns bare `aa://…` text and inline code spans `` `aa://…` `` into clickable `/aa-nav?to=…` links.
 * - Never touches images, POSIX file paths, or non-allowlisted URLs.
 */
export function remarkAppNavLinks() {
  return (tree: MdNode) => {
    const definitions = collectDefinitionUrls(tree)
    walkNavLinks(tree, definitions)
  }
}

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

function isAppNavCandidateUrl(url: string | undefined): boolean {
  if (!url) return false
  const trimmed = url.trim()
  return (
    /^aa:\/\//iu.test(trimmed) ||
    trimmed.startsWith(APP_NAV_HREF_PREFIX) ||
    parseAppNavLink(url) !== null
  )
}

/** True when a `text` node ends mid-token inside an unbroken `aa://…` URL (no whitespace/delimiter before EOF). */
function endsWithOpenAaUrl(text: string): boolean {
  const lower = text.toLowerCase()
  const lastIdx = lower.lastIndexOf("aa://")
  if (lastIdx < 0) return false
  if (lastIdx > 0 && AA_TOKEN_BEFORE.test(text[lastIdx - 1]!)) return false
  const tail = text.slice(lastIdx + 5)
  // Must have no whitespace or hard URL terminators between `aa://` and the end of the text node.
  return !/[\s\p{Cc}\p{Cf}[\]<>"'|`。，、；：！？]/u.test(tail)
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

const RAW_HTML_TAG_RE = /<(\/)?(a|pre|code)(?=[\s/>]|$)[^>]*>/giu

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
        const parsed = parseAppNavLink(child.url)
        if (parsed) child.url = appNavHref(parsed)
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
      if (!locked && !hasControlChars(child.value)) {
        const trimmed = child.value.trim()
        if (/^aa:\/\//iu.test(trimmed)) {
          const parsed = parseAppNavLink(trimmed)
          if (parsed) {
            next.push({ type: "link", url: appNavHref(parsed), children: [child] })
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

function splitTextForAppNav(node: MdNode, hasContiguousNextSibling: boolean): MdNode[] {
  const text = node.value ?? ""
  const matches = findAppNavUrls(text)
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
      url: appNavHref(m.route),
      children: [{ type: "text", value: m.raw }],
    })
    at = m.end
  }
  if (at === 0) return [node]
  if (at < text.length) out.push({ type: "text", value: text.slice(at) })
  return out
}
