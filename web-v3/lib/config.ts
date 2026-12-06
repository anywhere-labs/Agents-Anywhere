function cleanLegalUrl(raw: string | undefined, fallback: string): string {
  const value = (raw ?? "").trim()
  if (!value) return fallback
  if (value.startsWith("/") && !value.startsWith("//")) return value
  if (/^https?:\/\//i.test(value)) return value
  return fallback
}

export const APP_CONFIG = {
  brandName: "Agents Anywhere",
  description: "Local-first cross-device Agent Workbench with Orches (v3).",
  defaultLocale: "zh-CN" as "en" | "zh-CN",
  enableAdminConsole: true,
  cloudServerUrl:
    (process.env.NEXT_PUBLIC_AA_CLOUD_URL ?? "https://v3.agents-anywhere.com/api/control")
      .trim()
      .replace(/\/+$/, "") || "https://v3.agents-anywhere.com/api/control",
  termsUrl: cleanLegalUrl(process.env.NEXT_PUBLIC_AA_TERMS_URL, "/terms"),
  privacyUrl: cleanLegalUrl(process.env.NEXT_PUBLIC_AA_PRIVACY_URL, "/privacy"),
} as const
