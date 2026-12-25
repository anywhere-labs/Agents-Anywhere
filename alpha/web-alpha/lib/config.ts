import { resolveAppChannel, resolveDefaultCloudServerUrl } from "@/lib/channel"

function cleanLegalUrl(raw: string | undefined, fallback: string): string {
  const value = (raw ?? "").trim()
  if (!value) return fallback
  if (value.startsWith("/") && !value.startsWith("//")) return value
  if (/^https?:\/\//i.test(value)) return value
  return fallback
}

export const channel = resolveAppChannel({
  envChannel: process.env.NEXT_PUBLIC_AA_CHANNEL,
})

export const APP_CONFIG = {
  brandName: "Agents Anywhere",
  description: "Local-first cross-device Agent Workbench with Orches (v3).",
  defaultLocale: "zh-CN" as "en" | "zh-CN",
  enableAdminConsole: true,
  channel,
  cloudServerUrl: resolveDefaultCloudServerUrl({
    envUrl: process.env.NEXT_PUBLIC_AA_CLOUD_URL,
    channel,
  }),
  termsUrl: cleanLegalUrl(process.env.NEXT_PUBLIC_AA_TERMS_URL, "/terms"),
  privacyUrl: cleanLegalUrl(process.env.NEXT_PUBLIC_AA_PRIVACY_URL, "/privacy"),
} as const
