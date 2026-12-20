import type { Locale } from "@/lib/i18n"

/** Canonical Desktop releases page (lists latest beta/stable releases and history; zero-dep so mobile embed stays tree-shakeable). */
export const DESKTOP_DOWNLOAD_URL = "https://github.com/anywhere-labs/Agents-Anywhere/releases"

/** Official Agents Anywhere download center URLs by locale (auto-detects iOS / Android on mobile). */
export function officialDownloadPageUrl(locale: Locale): string {
  return locale === "zh-CN"
    ? "https://www.agents-anywhere.com/aa/download"
    : "https://www.agents-anywhere.com/aa/en/download"
}

/**
 * The "Mobile" sidebar entry is meant for computer workspaces (Desktop Electron app and
 * desktop browsers) so users can scan to sign in or download the mobile app. Hide it on
 * mobile browsers, touch tablets/PWAs, and inside the native iOS/Android WebView embed.
 */
export function shouldShowMobileConnectNav({
  isMobileWeb,
  isMobileEmbed,
}: {
  isMobileWeb: boolean
  isMobileEmbed: boolean
}): boolean {
  return !isMobileWeb && !isMobileEmbed
}
