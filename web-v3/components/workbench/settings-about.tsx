"use client"

// Settings › This App › About:
// App version, Desktop software updates, quiet external/legal links, and embedded release changelog.

import Link from "next/link"
import { ExternalLinkIcon } from "lucide-react"

import { DesktopUpdateSettingsGroup } from "@/components/desktop/desktop-update-provider"
import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { resolveClientAppChannel } from "@/components/workbench/alpha-channel-banner"
import { ChangelogSection } from "@/components/workbench/changelog-section"
import { Card, Group, Row } from "@/components/workbench/settings-parts"
import type { AppChannel } from "@/lib/channel"
import { COMPILED_APP_VERSION, COMPILED_CHANGELOG } from "@/lib/generated/changelog"
import { getDesktopBridge, isDesktopApp } from "@/lib/platform/desktop"

const REPO_URL = "https://github.com/anywhere-labs/Agents-Anywhere"
const ISSUES_URL = "https://github.com/anywhere-labs/Agents-Anywhere/issues"

export function SettingsAboutSection({
  onClose,
  channelOverride,
}: {
  onClose: () => void
  channelOverride?: AppChannel
}) {
  const { t } = useI18n()
  const desktop = isDesktopApp()
  const bridge = getDesktopBridge()
  const isAlpha = resolveClientAppChannel({ channelOverride }) === "alpha"

  const openExternal = (url: string) => {
    if (bridge?.openExternal) {
      void bridge.openExternal(url)
    } else {
      window.open(url, "_blank", "noopener,noreferrer")
    }
  }

  return (
    <div className="space-y-6">
      <Group>
        <Card>
          <Row label={t("settings.about.appName")} hint={t("settings.about.tagline")}>
            <div className="flex items-center gap-2">
              <span className="font-mono text-sm font-medium text-foreground tabular-nums">
                v{COMPILED_APP_VERSION}
              </span>
              {isAlpha && (
                <Badge variant="warning" data-slot="alpha-channel-badge">
                  {t("channel.alphaBadge")}
                </Badge>
              )}
              {COMPILED_CHANGELOG.length > 0 && (
                <Badge variant="secondary" className="tabular-nums">
                  {t("settings.changelog.versionCount", { count: COMPILED_CHANGELOG.length })}
                </Badge>
              )}
            </div>
          </Row>
          {isAlpha && (
            <div
              data-slot="alpha-channel-about-notice"
              className="flex items-center gap-2 py-2.5 text-xs leading-relaxed text-muted-foreground"
            >
              <span className="size-1.5 shrink-0 rounded-full bg-warning" aria-hidden="true" />
              <span>{t("channel.alphaNotice")}</span>
            </div>
          )}
        </Card>
      </Group>

      {desktop && <DesktopUpdateSettingsGroup />}

      <Group title={t("settings.about.linksTitle")}>
        <Card>
          <Row label={t("settings.about.sourceCode")} hint="github.com/anywhere-labs/Agents-Anywhere">
            <Button variant="outline" size="sm" onClick={() => openExternal(REPO_URL)}>
              <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
              {t("settings.about.openLink")}
            </Button>
          </Row>
          <Row label={t("settings.about.feedback")} hint={t("settings.about.feedbackHint")}>
            <Button variant="outline" size="sm" onClick={() => openExternal(ISSUES_URL)}>
              <ExternalLinkIcon className="size-3.5" aria-hidden="true" />
              {t("settings.about.openLink")}
            </Button>
          </Row>
          <Row label={t("settings.about.legal")}>
            <div className="flex items-center gap-2">
              <Button
                variant="ghost"
                size="xs"
                nativeButton={false}
                render={<Link href="/terms" onClick={onClose} />}
              >
                {t("settings.about.terms")}
              </Button>
              <Button
                variant="ghost"
                size="xs"
                nativeButton={false}
                render={<Link href="/privacy" onClick={onClose} />}
              >
                {t("settings.about.privacy")}
              </Button>
            </div>
          </Row>
        </Card>
      </Group>

      <Group title={t("settings.nav.changelog")} description={t("settings.changelog.desc")}>
        <ChangelogSection embedded />
      </Group>
    </div>
  )
}
