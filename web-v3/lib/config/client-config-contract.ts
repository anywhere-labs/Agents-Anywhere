/**
 * Web Alpha SSOT client local configuration contract aligned 1:1 with
 * `alpha/contracts/aa-v3/client-config.json`.
 *
 * Holds shared key defaults, enum allowlists, alias normalization, sensitive-key / reserved-meta
 * guards, and the local schema version constant used by `local-prefs.ts` and `notifications/prefs.ts`.
 */

export const CLIENT_CONFIG_SCHEMA_VERSION = 1 as const
export const CLIENT_CONFIG_META_PREFIX = "__config." as const

/** Runtime denylist matching `alpha/contracts/aa-v3/client-config.json` `sensitive_key_denylist`. */
export const CLIENT_CONFIG_SENSITIVE_KEY_DENYLIST = [
  "token",
  "secret",
  "password",
  "passwd",
  "private_key",
  "privatekey",
  "device_pin",
  "devicepin",
  "credential",
  "refresh_token",
  "access_token",
  "cookie",
  "session_id",
  "api_key",
  "apikey",
] as const

export class SensitiveConfigKeyError extends Error {
  readonly keyId: string
  constructor(keyId: string) {
    super(`Refusing to store or read sensitive key '${keyId}' in local config; use secure storage instead`)
    this.name = "SensitiveConfigKeyError"
    this.keyId = keyId
  }
}

export class ReservedConfigMetaKeyError extends Error {
  readonly keyId: string
  constructor(keyId: string) {
    super(`Refusing to access reserved internal config meta key '${keyId}' directly`)
    this.name = "ReservedConfigMetaKeyError"
    this.keyId = keyId
  }
}

export function isReservedConfigMetaKey(keyId: string): boolean {
  const trimmed = keyId.trim()
  return trimmed === "__config" || trimmed.startsWith(CLIENT_CONFIG_META_PREFIX)
}

export function isSensitiveConfigKey(keyId: string): boolean {
  const lower = keyId.trim().toLowerCase()
  if (lower.length === 0) return false
  return CLIENT_CONFIG_SENSITIVE_KEY_DENYLIST.some((token) => lower.includes(token))
}

export function assertSafeConfigKey(keyId: string): void {
  if (isReservedConfigMetaKey(keyId)) {
    throw new ReservedConfigMetaKeyError(keyId)
  }
  if (isSensitiveConfigKey(keyId)) {
    throw new SensitiveConfigKeyError(keyId)
  }
}

// ── Shared Enum Allowlists, Aliases & Defaults ─────────────────────────────────────────────────────────────────

export const UI_APPEARANCE_VALUES = ["system", "light", "dark"] as const
export type UiAppearance = (typeof UI_APPEARANCE_VALUES)[number]
export const DEFAULT_UI_APPEARANCE: UiAppearance = "system"

export const UI_SORT_MODE_VALUES = ["recent", "manual"] as const
export type UiSortMode = (typeof UI_SORT_MODE_VALUES)[number]
export const DEFAULT_UI_SORT_MODE: UiSortMode = "recent"

export const UI_CHAT_FONT_SIZE_VALUES = ["small", "standard", "large", "extraLarge", "huge"] as const
export type ChatFontSize = (typeof UI_CHAT_FONT_SIZE_VALUES)[number]
export const UI_CHAT_FONT_SIZE_ALIASES: Readonly<Record<string, ChatFontSize>> = {
  xl: "extraLarge",
}
export const DEFAULT_UI_CHAT_FONT_SIZE: ChatFontSize = "standard"

export const CHAT_DETAIL_VALUES = ["minimal", "compact", "normal", "verbose"] as const
export type ChatDetail = (typeof CHAT_DETAIL_VALUES)[number]
export const DEFAULT_CHAT_DETAIL: ChatDetail = "normal"

export const CHAT_SUBAGENT_DETAIL_VALUES = ["minimal", "compact", "normal", "verbose"] as const
export type SubagentDetail = (typeof CHAT_SUBAGENT_DETAIL_VALUES)[number]
export const DEFAULT_SUBAGENT_DETAIL: SubagentDetail = "verbose"

export const CHAT_SEND_WHILE_RUNNING_VALUES = ["queue", "steer"] as const
export type SendWhileRunningMode = (typeof CHAT_SEND_WHILE_RUNNING_VALUES)[number]
export const DEFAULT_CHAT_SEND_WHILE_RUNNING: SendWhileRunningMode = "queue"

export const COMPOSER_PLACEMENT_VALUES = ["auto", "center", "bottom"] as const
export type ComposerPlacement = (typeof COMPOSER_PLACEMENT_VALUES)[number]
export const COMPOSER_PLACEMENT_ALIASES: Readonly<Record<string, ComposerPlacement>> = {
  automatic: "auto",
  centered: "center",
}
export const DEFAULT_COMPOSER_PLACEMENT: ComposerPlacement = "auto"

export const CLIENT_CONFIG_DEFAULTS = {
  "ui.appearance": DEFAULT_UI_APPEARANCE,
  "ui.sort_mode": DEFAULT_UI_SORT_MODE,
  "ui.chat_font_size": DEFAULT_UI_CHAT_FONT_SIZE,
  "chat.detail": DEFAULT_CHAT_DETAIL,
  "chat.subagent_detail": DEFAULT_SUBAGENT_DETAIL,
  "chat.send_while_running": DEFAULT_CHAT_SEND_WHILE_RUNNING,
  "composer.placement": DEFAULT_COMPOSER_PLACEMENT,
  "chat.auto_reorder_session_on_send": true,
  "chat.auto_reorder_project_on_send": true,
  "notifications.push_enabled": true,
  "notifications.on_approval": true,
  "notifications.on_question": true,
  "notifications.question_sound": false,
  "notifications.on_complete": true,
  "notifications.on_error": true,
  "notifications.sound": true,
  "notifications.only_when_background": true,
  "notifications.shared_activity": false,
} as const

export type WebClientConfigKeyId = keyof typeof CLIENT_CONFIG_DEFAULTS

export interface WebClientConfigKeySpec {
  readonly id: WebClientConfigKeyId
  readonly type: "string" | "boolean"
  readonly scope: "device" | "account"
  readonly defaultValue: string | boolean
  readonly allowedValues?: readonly string[]
  readonly aliases?: Readonly<Record<string, string>>
}

/**
 * Declarative registry of shared keys consumed by Web Alpha, checked 1:1 against
 * `alpha/contracts/aa-v3/client-config.json` in `tests/client-config-contract.test.ts`.
 */
export const WEB_CLIENT_CONFIG_SPECS: readonly WebClientConfigKeySpec[] = [
  {
    id: "ui.appearance",
    type: "string",
    scope: "device",
    defaultValue: CLIENT_CONFIG_DEFAULTS["ui.appearance"],
    allowedValues: UI_APPEARANCE_VALUES,
    aliases: {},
  },
  {
    id: "ui.sort_mode",
    type: "string",
    scope: "device",
    defaultValue: CLIENT_CONFIG_DEFAULTS["ui.sort_mode"],
    allowedValues: UI_SORT_MODE_VALUES,
    aliases: {},
  },
  {
    id: "ui.chat_font_size",
    type: "string",
    scope: "device",
    defaultValue: CLIENT_CONFIG_DEFAULTS["ui.chat_font_size"],
    allowedValues: UI_CHAT_FONT_SIZE_VALUES,
    aliases: UI_CHAT_FONT_SIZE_ALIASES,
  },
  {
    id: "chat.detail",
    type: "string",
    scope: "device",
    defaultValue: CLIENT_CONFIG_DEFAULTS["chat.detail"],
    allowedValues: CHAT_DETAIL_VALUES,
    aliases: {},
  },
  {
    id: "chat.subagent_detail",
    type: "string",
    scope: "device",
    defaultValue: CLIENT_CONFIG_DEFAULTS["chat.subagent_detail"],
    allowedValues: CHAT_SUBAGENT_DETAIL_VALUES,
    aliases: {},
  },
  {
    id: "chat.send_while_running",
    type: "string",
    scope: "device",
    defaultValue: CLIENT_CONFIG_DEFAULTS["chat.send_while_running"],
    allowedValues: CHAT_SEND_WHILE_RUNNING_VALUES,
    aliases: {},
  },
  {
    id: "composer.placement",
    type: "string",
    scope: "device",
    defaultValue: CLIENT_CONFIG_DEFAULTS["composer.placement"],
    allowedValues: COMPOSER_PLACEMENT_VALUES,
    aliases: COMPOSER_PLACEMENT_ALIASES,
  },
  {
    id: "chat.auto_reorder_session_on_send",
    type: "boolean",
    scope: "device",
    defaultValue: CLIENT_CONFIG_DEFAULTS["chat.auto_reorder_session_on_send"],
  },
  {
    id: "chat.auto_reorder_project_on_send",
    type: "boolean",
    scope: "device",
    defaultValue: CLIENT_CONFIG_DEFAULTS["chat.auto_reorder_project_on_send"],
  },
  {
    id: "notifications.push_enabled",
    type: "boolean",
    scope: "device",
    defaultValue: CLIENT_CONFIG_DEFAULTS["notifications.push_enabled"],
  },
  {
    id: "notifications.on_approval",
    type: "boolean",
    scope: "device",
    defaultValue: CLIENT_CONFIG_DEFAULTS["notifications.on_approval"],
  },
  {
    id: "notifications.on_question",
    type: "boolean",
    scope: "device",
    defaultValue: CLIENT_CONFIG_DEFAULTS["notifications.on_question"],
  },
  {
    id: "notifications.question_sound",
    type: "boolean",
    scope: "device",
    defaultValue: CLIENT_CONFIG_DEFAULTS["notifications.question_sound"],
  },
  {
    id: "notifications.on_complete",
    type: "boolean",
    scope: "device",
    defaultValue: CLIENT_CONFIG_DEFAULTS["notifications.on_complete"],
  },
  {
    id: "notifications.on_error",
    type: "boolean",
    scope: "device",
    defaultValue: CLIENT_CONFIG_DEFAULTS["notifications.on_error"],
  },
  {
    id: "notifications.sound",
    type: "boolean",
    scope: "device",
    defaultValue: CLIENT_CONFIG_DEFAULTS["notifications.sound"],
  },
  {
    id: "notifications.only_when_background",
    type: "boolean",
    scope: "device",
    defaultValue: CLIENT_CONFIG_DEFAULTS["notifications.only_when_background"],
  },
  {
    id: "notifications.shared_activity",
    type: "boolean",
    scope: "account",
    defaultValue: CLIENT_CONFIG_DEFAULTS["notifications.shared_activity"],
  },
] as const

// ── Shared Enum Normalizers ────────────────────────────────────────────────────────────────────────────────────

function normalizeEnum<T extends string>(
  raw: unknown,
  allowed: readonly T[],
  fallback: T,
  aliases?: Readonly<Record<string, T>>,
): T {
  if (typeof raw !== "string") return fallback
  const trimmed = raw.trim()
  const mapped = aliases?.[trimmed] ?? trimmed
  return (allowed as readonly string[]).includes(mapped) ? (mapped as T) : fallback
}

export function normalizeUiAppearance(raw: unknown): UiAppearance {
  return normalizeEnum(raw, UI_APPEARANCE_VALUES, DEFAULT_UI_APPEARANCE)
}

export function normalizeUiSortMode(raw: unknown): UiSortMode {
  return normalizeEnum(raw, UI_SORT_MODE_VALUES, DEFAULT_UI_SORT_MODE)
}

export function normalizeChatFontSize(raw: unknown): ChatFontSize {
  return normalizeEnum(raw, UI_CHAT_FONT_SIZE_VALUES, DEFAULT_UI_CHAT_FONT_SIZE, UI_CHAT_FONT_SIZE_ALIASES)
}

export function normalizeChatDetail(raw: unknown): ChatDetail {
  return normalizeEnum(raw, CHAT_DETAIL_VALUES, DEFAULT_CHAT_DETAIL)
}

export function normalizeSubagentDetail(raw: unknown): SubagentDetail {
  return normalizeEnum(raw, CHAT_SUBAGENT_DETAIL_VALUES, DEFAULT_SUBAGENT_DETAIL)
}

export function normalizeSendWhileRunning(raw: unknown): SendWhileRunningMode {
  return normalizeEnum(raw, CHAT_SEND_WHILE_RUNNING_VALUES, DEFAULT_CHAT_SEND_WHILE_RUNNING)
}

export function normalizeComposerPlacement(raw: unknown): ComposerPlacement {
  return normalizeEnum(raw, COMPOSER_PLACEMENT_VALUES, DEFAULT_COMPOSER_PLACEMENT, COMPOSER_PLACEMENT_ALIASES)
}

export function normalizeClientConfigValue(keyId: WebClientConfigKeyId, raw: unknown): string | boolean {
  switch (keyId) {
    case "ui.appearance":
      return normalizeUiAppearance(raw)
    case "ui.sort_mode":
      return normalizeUiSortMode(raw)
    case "ui.chat_font_size":
      return normalizeChatFontSize(raw)
    case "chat.detail":
      return normalizeChatDetail(raw)
    case "chat.subagent_detail":
      return normalizeSubagentDetail(raw)
    case "chat.send_while_running":
      return normalizeSendWhileRunning(raw)
    case "composer.placement":
      return normalizeComposerPlacement(raw)
    default: {
      const fallback = CLIENT_CONFIG_DEFAULTS[keyId]
      return typeof raw === "boolean" ? raw : fallback
    }
  }
}
