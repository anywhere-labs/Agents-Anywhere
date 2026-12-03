export const APP_CONFIG = {
  brandName: "Agents Anywhere",
  description: "Local-first cross-device Agent Workbench with Orches (v3).",
  defaultLocale: "zh-CN" as "en" | "zh-CN",
  enableAdminConsole: true,
  cloudServerUrl:
    (process.env.NEXT_PUBLIC_AA_CLOUD_URL ?? "https://web.agents-anywhere.com").trim().replace(/\/+$/, "") ||
    "https://web.agents-anywhere.com",
} as const
