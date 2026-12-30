import { APP_CONFIG } from "./config"
import { en } from "./locales/en"
import { enDrive } from "./locales/en-drive"
import { enGroups } from "./locales/en-groups"
import { enHelp } from "./locales/en-help"
import { enV3 } from "./locales/en-v3"
import { ptBR } from "./locales/pt-BR"
import { ptBRDrive } from "./locales/pt-BR-drive"
import { ptBRGroups } from "./locales/pt-BR-groups"
import { ptBRHelp } from "./locales/pt-BR-help"
import { ptBRV3 } from "./locales/pt-BR-v3"
import { zhCN } from "./locales/zh-CN"
import { zhCNDrive } from "./locales/zh-CN-drive"
import { zhCNGroups } from "./locales/zh-CN-groups"
import { zhCNHelp } from "./locales/zh-CN-help"
import { zhCNV3 } from "./locales/zh-CN-v3"

export const LOCALES = ["en", "zh-CN", "pt-BR"] as const
export type Locale = (typeof LOCALES)[number]

export const DEFAULT_LOCALE: Locale = APP_CONFIG.defaultLocale
export const LANGUAGE_STORAGE_KEY = "anywhere-ui.locale"

export const LOCALE_LABELS: Record<Locale, string> = {
  en: "English",
  "zh-CN": "简体中文",
  "pt-BR": "Português (Brasil)",
}

/** The strings of `locales/en.ts`; `locales/zh-CN.ts` has exactly these keys. */
export type Messages = Record<keyof typeof en, string>
export type Vars = Record<string, string | number>

// Page modules merged on top of en.ts / zh-CN.ts (each pair keeps identical keys).
const enMessages = { ...en, ...enDrive, ...enHelp, ...enGroups, ...enV3 }

export type MessageKey = keyof typeof enMessages

export const messages: Record<Locale, Record<MessageKey, string>> = {
  en: enMessages,
  "zh-CN": { ...zhCN, ...zhCNDrive, ...zhCNHelp, ...zhCNGroups, ...zhCNV3 },
  "pt-BR": { ...ptBR, ...ptBRDrive, ...ptBRHelp, ...ptBRGroups, ...ptBRV3 },
}

export function isLocale(value: unknown): value is Locale {
  return value === "en" || value === "zh-CN" || value === "pt-BR"
}

function primaryLanguage(tag: string | null | undefined): string {
  return (tag ?? "").trim().toLowerCase().replace(/_/g, "-").split("-")[0] ?? ""
}

/**
 * Maps a language tag (system/bridge) to one of the supported catalogs. Portuguese variants use
 * the Brazilian Portuguese catalog; unsupported tags keep the existing Chinese default.
 */
export function localeFromLanguageTag(tag: string | null | undefined): Locale {
  switch (primaryLanguage(tag)) {
    case "en":
      return "en"
    case "pt":
      return "pt-BR"
    case "zh":
      return "zh-CN"
    default:
      return DEFAULT_LOCALE
  }
}

export function detectLocale(
  stored: string | null | undefined,
  browserLanguages: readonly string[] | undefined
): Locale {
  if (isLocale(stored)) return stored
  for (const tag of browserLanguages ?? []) {
    const language = primaryLanguage(tag)
    if (language === "pt") return "pt-BR"
    if (language === "zh") return "zh-CN"
    if (language === "en") return "en"
  }
  return DEFAULT_LOCALE
}

export function translate(locale: Locale, key: MessageKey, vars?: Vars): string {
  const template = messages[locale][key] ?? messages.en[key]
  if (!vars) return template
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    name in vars ? String(vars[name]) : match
  )
}

export function intlLocale(locale: Locale): string {
  if (locale === "zh-CN") return "zh-CN"
  if (locale === "pt-BR") return "pt-BR"
  return "en-US"
}
