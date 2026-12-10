"use client"

// 设置, from the account menu at the bottom left (or ⌘,): a large dialog with its own section list, like Effi's and
// Claude's settings (`split-dialog.tsx`). Administration is not here: it has its own console at /admin (anywhere-ui console template).
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import Link from "next/link"
import {
  BellIcon,
  CloudIcon,
  ExternalLinkIcon,
  HistoryIcon,
  KeyRoundIcon,
  LaptopIcon,
  ListPlusIcon,
  LockIcon,
  MonitorIcon,
  MoonIcon,
  SlidersHorizontalIcon,
  SparklesIcon,
  SunIcon,
  UserIcon,
  ZapIcon,
} from "lucide-react"
import { useTheme } from "next-themes"
import { toast } from "sonner"

import { ConfirmDialog } from "@/components/console/confirm-dialog"
import { DetailList, type DetailItem } from "@/components/console/detail-list"
import { UserAvatar } from "@/components/console/user-avatar"
import { DriveUsage } from "@/components/drive/drive-usage"
import { DropdownSelect } from "@/components/dropdown-select"
import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { useIsMobileWeb } from "@/hooks/use-mobile"
import { fetchAuthConfig, fetchDriveQuota, listMcpGrants, revokeMcpGrant } from "@/lib/api/control-http"
import type { Locale, MessageKey } from "@/lib/i18n"
import { formatKeyFingerprint } from "@/lib/mesh/pairing"
import { isDesktopApp } from "@/lib/platform/desktop"
import { useWorkbench } from "@/lib/state/workbench-context"
import { useDriveQuota } from "@/lib/workbench/device-info"
import { useLocalPrefs, type WorkbenchLocalPrefs } from "@/lib/workbench/local-prefs"
import { formatSize } from "@/lib/workbench/time"
import type { ClientDeviceTrustRecord, DriveQuotaView, McpGrantView } from "@/lib/types/v3"
import { cn } from "@/lib/utils"
import { Card, Group, Note, Row } from "@/components/workbench/settings-parts"
import { AccountProvidersSettings } from "@/components/workbench/account-providers-settings"
import { ChangelogSection } from "@/components/workbench/changelog-section"
import { DesktopThisComputer } from "@/components/desktop/this-computer"
import { NotificationsSettingsSection } from "@/components/workbench/notifications-settings"
import { OrchesIcon } from "@/components/workbench/orches-icon"
import { OrchesSettings } from "@/components/workbench/orches-settings"
import { SplitDialog } from "@/components/workbench/split-dialog"
import { useWorkbenchUi } from "@/components/workbench/workbench-ui"

export type SettingsSection =
  | "general"
  | "notifications"
  | "local"
  | "providers"
  | "orches"
  | "account"
  | "drive"
  | "apps"
  | "encryption"
  | "changelog"

export interface SettingsSectionMeta {
  id: SettingsSection
  label: MessageKey
  Icon: typeof UserIcon
  keywords: string
  desktopOnly?: boolean
  cloudOnly?: boolean
  driveOnly?: boolean
}

export const SETTINGS_SECTIONS: readonly SettingsSectionMeta[] = [
  { id: "general", label: "settings.nav.general", Icon: SlidersHorizontalIcon, keywords: "theme language appearance blur header" },
  { id: "notifications", label: "settings.nav.notifications", Icon: BellIcon, keywords: "notifications alerts sound chime web push badge approval" },
  {
    id: "local",
    label: "settings.nav.local",
    Icon: LaptopIcon,
    keywords: "local computer connector pid data dir offline cloud",
    desktopOnly: true,
  },
  {
    id: "providers",
    label: "settings.nav.providers",
    Icon: SparklesIcon,
    keywords: "providers models api key byok sync e2ee pin openai anthropic gemini",
  },
  {
    id: "orches",
    label: "settings.nav.orches",
    Icon: OrchesIcon as typeof UserIcon,
    keywords: "orches assistant mode enable byok tokens mcp e2ee model",
  },
  { id: "account", label: "settings.nav.account", Icon: UserIcon, keywords: "account role limits quota", cloudOnly: true },
  {
    id: "drive",
    label: "settings.nav.drive",
    Icon: CloudIcon,
    keywords: "drive storage quota files",
    cloudOnly: true,
    driveOnly: true,
  },
  { id: "apps", label: "settings.nav.apps", Icon: KeyRoundIcon, keywords: "mcp grants oauth apps", cloudOnly: true },
  { id: "encryption", label: "settings.nav.encryption", Icon: LockIcon, keywords: "vault e2ee keys pairing encryption" },
  { id: "changelog", label: "settings.nav.changelog", Icon: HistoryIcon, keywords: "changelog release notes version history updates about" },
]

export function visibleSettingsSections(opts: {
  desktop: boolean
  signedIn: boolean
  driveEnabled: boolean
}): SettingsSectionMeta[] {
  return SETTINGS_SECTIONS.filter((s) => {
    if (s.desktopOnly && !opts.desktop) return false
    if (s.driveOnly && !opts.driveEnabled) return false
    if (s.cloudOnly && !opts.signedIn) return false
    return true
  })
}

/** Earlier anchors (`/settings#vault` …), still in old links. */
const LEGACY_SECTIONS: Record<string, SettingsSection> = {
  appearance: "general",
  alerts: "notifications",
  push: "notifications",
  assistant: "orches",
  models: "providers",
  mcp: "apps",
  vault: "encryption",
  about: "changelog",
  releases: "changelog",
}

export function settingsSectionFrom(raw: string | null | undefined): SettingsSection | null {
  if (!raw) return null
  const id = decodeURIComponent(raw.replace(/^#/, ""))
  const mapped = LEGACY_SECTIONS[id] ?? id
  return SETTINGS_SECTIONS.some((s) => s.id === mapped) ? (mapped as SettingsSection) : null
}

const LOCALE_OPTIONS: readonly { value: Locale; label: string }[] = [
  { value: "zh-CN", label: "简体中文" },
  { value: "en", label: "English" },
]

/** 展开程度, Effi Cloud's four levels for how much of a turn's steps starts unfolded. */
const DETAIL_OPTIONS: readonly { id: NonNullable<WorkbenchLocalPrefs["detail"]>; label: MessageKey }[] = [
  { id: "minimal", label: "settings.chatDetail.minimal" },
  { id: "compact", label: "settings.chatDetail.compact" },
  { id: "normal", label: "settings.chatDetail.normal" },
  { id: "verbose", label: "settings.chatDetail.verbose" },
]

const SEND_WHILE_RUNNING_OPTIONS: readonly {
  id: NonNullable<WorkbenchLocalPrefs["sendWhileRunning"]>
  label: MessageKey
  Icon: typeof ListPlusIcon
}[] = [
  { id: "queue", label: "settings.sendWhileRunning.queue", Icon: ListPlusIcon },
  { id: "steer", label: "settings.sendWhileRunning.steer", Icon: ZapIcon },
]

/** A size limit, or "unlimited" when there is none. */
function sizeOrUnlimited(bytes: number | null | undefined, unlimited: string): string {
  return bytes && bytes > 0 ? formatSize(bytes) : unlimited
}

import { MCP_SCOPE_LABELS } from "@/lib/workbench/mcp-scopes"
export { MCP_SCOPE_LABELS }

export function SettingsDialog({
  open,
  onOpenChange,
  section,
  onSection,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** null: phones show the section list (wider screens the first section). */
  section: SettingsSection | null
  onSection: (section: SettingsSection | null) => void
}) {
  const { t } = useI18n()
  const { activeAccount } = useWorkbench()
  const cachedDriveQuota = useDriveQuota()
  const driveEnabled = Boolean(activeAccount && cachedDriveQuota?.enabled)
  const desktop = isDesktopApp()
  // Cloud-backed sections only appear when signed in, Cloud Drive only when enabled on the server,
  // and Local ("本机") only inside the Desktop app where this computer hosts a local Connector.
  // Orches always remains listed here so users can enable, disable, or configure it at any time.
  const sections = useMemo(
    () =>
      visibleSettingsSections({
        desktop,
        signedIn: Boolean(activeAccount),
        driveEnabled,
      }).map(({ id, label, Icon }) => ({
        id,
        label: t(label),
        Icon,
      })),
    [activeAccount, desktop, driveEnabled, t]
  )
  // A link to a page of the account, opened with no account, lands on the first page that exists.
  const shown = section !== null && !sections.some((x) => x.id === section) ? "general" : section
  return (
    <SplitDialog
      open={open}
      onOpenChange={onOpenChange}
      title={t("settings.title")}
      description={t("settings.dialogDesc")}
      sections={sections}
      section={shown}
      onSection={onSection}
    >
      <SettingsBody
        section={shown ?? "general"}
        active={open}
        driveEnabled={driveEnabled}
        cachedDriveQuota={cachedDriveQuota}
        onClose={() => onOpenChange(false)}
      />
    </SplitDialog>
  )
}

// ── Pieces every section uses ─────────────────────────────────────────────────────────────────────────────────────

/** One setting: what it is (and a line on what it does) on the left, its control or value on the right. */

// ── Sections ─────────────────────────────────────────────────────────────────────────────────────────────────────

function SettingsBody({
  section,
  active,
  driveEnabled,
  cachedDriveQuota,
  onClose,
}: {
  section: SettingsSection
  active: boolean
  driveEnabled: boolean
  cachedDriveQuota: DriveQuotaView | null
  onClose: () => void
}) {
  const { t, locale, setLocale } = useI18n()
  const { theme, setTheme } = useTheme()
  const { openOnboarding } = useWorkbenchUi()
  const {
    activeAccount,
    clientIdentity,
    deviceTrusts,
    getFreshAccessToken,
    refreshAccountProfile,
    removeLocalDeviceTrust,
    resetBrowserVault,
  } = useWorkbench()
  const [localPrefs, setLocalPrefs] = useLocalPrefs(activeAccount?.accountId)
  const isMobileWeb = useIsMobileWeb()
  const detail = localPrefs.detail ?? "normal"
  const sendWhileRunning = localPrefs.sendWhileRunning ?? "queue"
  const headerBlur = localPrefs.headerBlur !== false
  const autoReorderSessionOnSend = localPrefs.autoReorderSessionOnSend !== false
  const autoReorderProjectOnSend = localPrefs.autoReorderProjectOnSend !== false
  const pinMobileAddressBar = localPrefs.pinMobileAddressBar !== false

  const [oidcIssuer, setOidcIssuer] = useState<string | null>(null)
  const [freshDriveQuotaState, setFreshDriveQuotaState] = useState<{
    accountId: string
    quota: DriveQuotaView | null
  } | null>(null)
  const freshDriveQuota =
    freshDriveQuotaState && freshDriveQuotaState.accountId === activeAccount?.accountId
      ? freshDriveQuotaState.quota
      : null
  const driveQuota = freshDriveQuota ?? (driveEnabled ? cachedDriveQuota : null)
  const [driveError, setDriveError] = useState<string | null>(null)
  const [mcpGrants, setMcpGrants] = useState<McpGrantView[]>([])
  const [mcpGrantsError, setMcpGrantsError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [revokeTarget, setRevokeTarget] = useState<McpGrantView | null>(null)
  const [unpairTarget, setUnpairTarget] = useState<ClientDeviceTrustRecord | null>(null)
  const [resetOpen, setResetOpen] = useState(false)
  const [confirmBusy, setConfirmBusy] = useState(false)
  const [fingerprints, setFingerprints] = useState<Record<string, string>>({})
  const fingerprintsRequestedRef = useRef(new Set<string>())
  const activeAccountId = activeAccount?.accountId ?? null
  const activeServerUrl = activeAccount?.serverUrl ?? null

  const loadForSection = useCallback(
    async (targetSection: SettingsSection) => {
      if (!activeAccountId || !activeServerUrl) return
      const needsAccount = targetSection === "account"
      const needsDrive = targetSection === "drive" || targetSection === "account"
      const needsApps = targetSection === "apps"
      if (!needsAccount && !needsDrive && !needsApps) return
      setLoading(true)
      if (needsDrive) setDriveError(null)
      if (needsApps) setMcpGrantsError(null)
      try {
        const tok = await getFreshAccessToken()
        const [cfgRes, quotaRes, grantsRes] = await Promise.allSettled([
          needsAccount
            ? Promise.all([refreshAccountProfile(true), fetchAuthConfig(activeServerUrl)]).then(([, cfg]) => cfg)
            : Promise.resolve(undefined),
          needsDrive ? fetchDriveQuota(activeServerUrl, tok) : Promise.resolve(undefined),
          needsApps ? listMcpGrants(activeServerUrl, tok) : Promise.resolve(undefined),
        ])
        if (needsAccount && cfgRes.status === "fulfilled" && cfgRes.value !== undefined) {
          setOidcIssuer(cfgRes.value?.oidc?.issuer ?? null)
        }
        if (needsDrive) {
          if (quotaRes.status === "fulfilled" && quotaRes.value !== undefined) {
            setFreshDriveQuotaState({ accountId: activeAccountId, quota: quotaRes.value })
          } else if (quotaRes.status === "rejected") {
            setDriveError(quotaRes.reason instanceof Error ? quotaRes.reason.message : String(quotaRes.reason))
          }
        }
        if (needsApps) {
          if (grantsRes.status === "fulfilled" && grantsRes.value !== undefined) {
            setMcpGrants(grantsRes.value)
          } else if (grantsRes.status === "rejected") {
            setMcpGrantsError(grantsRes.reason instanceof Error ? grantsRes.reason.message : String(grantsRes.reason))
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (needsDrive) setDriveError(msg)
        if (needsApps) setMcpGrantsError(msg)
      } finally {
        setLoading(false)
      }
    },
    [activeAccountId, activeServerUrl, getFreshAccessToken, refreshAccountProfile]
  )

  useEffect(() => {
    if (!active) return
    let alive = true
    queueMicrotask(() => {
      if (alive) void loadForSection(section)
    })
    return () => {
      alive = false
    }
  }, [active, loadForSection, section])

  // Key fingerprints (this browser's and each paired device's), computed once per key.
  const trusts = useMemo(() => Object.values(deviceTrusts), [deviceTrusts])
  useEffect(() => {
    let alive = true
    const keys = [clientIdentity?.publicKey, ...trusts.map((x) => x.device_pub)].filter((k): k is string => Boolean(k))
    for (const key of keys) {
      if (fingerprintsRequestedRef.current.has(key)) continue
      fingerprintsRequestedRef.current.add(key)
      void formatKeyFingerprint(key)
        .then((fp) => {
          if (alive) {
            setFingerprints((prev) => (prev[key] === fp ? prev : { ...prev, [key]: fp }))
          } else {
            fingerprintsRequestedRef.current.delete(key)
          }
        })
        .catch(() => {
          fingerprintsRequestedRef.current.delete(key)
        })
    }
    return () => {
      alive = false
    }
  }, [clientIdentity?.publicKey, trusts])

  const limits = useMemo<DetailItem[]>(() => {
    if (!activeAccount) return []
    const ent = activeAccount.user.entitlements ?? {}
    const items: DetailItem[] = []
    if (ent["aa.max_devices"] !== undefined) {
      const val = Number(ent["aa.max_devices"])
      items.push({ key: "maxDevices", label: t("settings.allowanceMaxDevices"), value: val <= 0 ? t("common.unlimited") : `${val}` })
    }
    if (driveQuota?.enabled) {
      const days = Math.round(driveQuota.default_ttl_seconds / 86400)
      items.push(
        {
          key: "driveQuota",
          label: t("settings.allowanceDriveQuota"),
          value: sizeOrUnlimited(driveQuota.quota_bytes, t("common.unlimited")),
        },
        { key: "driveTtl", label: t("settings.allowanceDriveTtl"), value: locale === "zh-CN" ? `${days} 天` : `${days} days` },
        {
          key: "maxFile",
          label: t("settings.allowanceMaxFile"),
          value: sizeOrUnlimited(driveQuota.max_file_bytes, t("common.unlimited")),
        }
      )
    }
    return items
  }, [activeAccount, driveQuota, locale, t])

  const copy = (text: string) =>
    void navigator.clipboard
      ?.writeText(text)
      .then(() => toast.success(t("common.copied")))
      .catch(() => toast.error(t("common.copyFailed")))

  return (
    <div className="space-y-6 pt-1">
      {section === "general" && (
        <>
          <Group title={t("settings.group.appearance")}>
            <Card>
              <Row label={t("settings.theme")}>
                <div className="flex max-w-full flex-wrap gap-1 rounded-2xl bg-background p-1">
                  {[
                    { id: "light", label: t("common.themeLight"), Icon: SunIcon },
                    { id: "dark", label: t("common.themeDark"), Icon: MoonIcon },
                    { id: "system", label: t("common.themeSystem"), Icon: MonitorIcon },
                  ].map(({ id, label, Icon }) => (
                    <button
                      key={id}
                      type="button"
                      aria-pressed={theme === id}
                      onClick={() => setTheme(id)}
                      className={cn(
                        "flex h-7 items-center gap-1.5 rounded-full px-3 text-sm whitespace-nowrap transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                        theme === id ? "bg-secondary font-medium text-foreground" : "text-muted-foreground hover:text-foreground"
                      )}
                    >
                      <Icon className="size-3.5 shrink-0" />
                      {label}
                    </button>
                  ))}
                </div>
              </Row>
              <Row label={t("common.language")}>
                <DropdownSelect value={locale} options={LOCALE_OPTIONS} onChange={setLocale} label={t("common.language")} align="end" />
              </Row>
              <Row label={t("settings.headerBlur")} hint={t("settings.headerBlurDesc")}>
                <Switch
                  checked={headerBlur}
                  aria-label={t("settings.headerBlur")}
                  onCheckedChange={(checked) => setLocalPrefs({ headerBlur: Boolean(checked) })}
                />
              </Row>
            </Card>
          </Group>

          <Group title={t("settings.group.conversation")}>
            <Card>
              <Row label={t("settings.chatDetail")} hint={t("settings.chatDetailDesc")}>
                <div className="flex max-w-full flex-wrap gap-1 rounded-2xl bg-background p-1">
                  {DETAIL_OPTIONS.map(({ id, label }) => (
                    <button
                      key={id}
                      type="button"
                      aria-pressed={detail === id}
                      onClick={() => setLocalPrefs({ detail: id })}
                      className={cn(
                        "flex h-7 items-center rounded-full px-3 text-sm whitespace-nowrap transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                        detail === id ? "bg-secondary font-medium text-foreground" : "text-muted-foreground hover:text-foreground"
                      )}
                    >
                      {t(label)}
                    </button>
                  ))}
                </div>
              </Row>
              <Row label={t("settings.sendWhileRunning")} hint={t("settings.sendWhileRunningDesc")}>
                <div className="flex max-w-full flex-wrap gap-1 rounded-2xl bg-background p-1">
                  {SEND_WHILE_RUNNING_OPTIONS.map(({ id, label, Icon }) => (
                    <button
                      key={id}
                      type="button"
                      aria-pressed={sendWhileRunning === id}
                      onClick={() => setLocalPrefs({ sendWhileRunning: id })}
                      className={cn(
                        "flex h-7 items-center gap-1.5 rounded-full px-3 text-sm whitespace-nowrap transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                        sendWhileRunning === id
                          ? "bg-secondary font-medium text-foreground"
                          : "text-muted-foreground hover:text-foreground"
                      )}
                    >
                      <Icon className="size-3.5 shrink-0" />
                      {t(label)}
                    </button>
                  ))}
                </div>
              </Row>
              <Row
                label={t("settings.autoReorderSessionOnSend")}
                hint={t("settings.autoReorderSessionOnSendDesc")}
              >
                <Switch
                  checked={autoReorderSessionOnSend}
                  aria-label={t("settings.autoReorderSessionOnSend")}
                  onCheckedChange={(checked) => setLocalPrefs({ autoReorderSessionOnSend: Boolean(checked) })}
                />
              </Row>
              <Row
                label={t("settings.autoReorderProjectOnSend")}
                hint={t("settings.autoReorderProjectOnSendDesc")}
              >
                <Switch
                  checked={autoReorderProjectOnSend}
                  aria-label={t("settings.autoReorderProjectOnSend")}
                  onCheckedChange={(checked) => setLocalPrefs({ autoReorderProjectOnSend: Boolean(checked) })}
                />
              </Row>
            </Card>
          </Group>

          {(isMobileWeb || isDesktopApp()) && (
            <Group title={t("settings.group.system")}>
              <Card>
                {isMobileWeb && (
                  <Row label={t("settings.pinMobileAddressBar")} hint={t("settings.pinMobileAddressBarDesc")}>
                    <Switch
                      checked={pinMobileAddressBar}
                      aria-label={t("settings.pinMobileAddressBar")}
                      onCheckedChange={(checked) => setLocalPrefs({ pinMobileAddressBar: Boolean(checked) })}
                    />
                  </Row>
                )}
                {isDesktopApp() && (
                  <Row label={t("onboarding.replayTitle")} hint={t("onboarding.replayDesc")}>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        onClose()
                        openOnboarding()
                      }}
                    >
                      {t("onboarding.replayAction")}
                    </Button>
                  </Row>
                )}
              </Card>
            </Group>
          )}
        </>
      )}

      {section === "notifications" && <NotificationsSettingsSection active={active} />}

      {section === "local" && <DesktopThisComputer />}

      {section === "providers" && <AccountProvidersSettings />}

      {section === "orches" && <OrchesSettings onClose={onClose} driveEnabled={driveEnabled} />}

      {section === "account" && activeAccount && (
        <>
          <Group>
            <Card>
              <div className="flex flex-wrap items-center gap-3 py-3.5">
                <UserAvatar user={activeAccount.user} className="size-10 text-sm" />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium text-foreground">
                    {activeAccount.user.display_name || activeAccount.user.email || "—"}
                  </div>
                  {activeAccount.user.email && (
                    <div className="truncate text-xs text-muted-foreground">{activeAccount.user.email}</div>
                  )}
                </div>
                {(activeAccount.authMode === "oidc" || activeAccount.authMode === "desktop_sso") && oidcIssuer && (
                  <Button
                    variant="outline"
                    size="sm"
                    nativeButton={false}
                    render={<a href={oidcIssuer} target="_blank" rel="noopener noreferrer" />}
                  >
                    <ExternalLinkIcon className="size-3.5" />
                    {t("settings.manageAtIdp")}
                  </Button>
                )}
              </div>
              <Row label={t("settings.role")}>
                <span className="text-sm text-muted-foreground">
                  {activeAccount.user.role === "admin" ? t("shell.adminLabel") : t("shell.memberLabel")}
                </span>
              </Row>
              <Row label={t("settings.authMode")}>
                <span className="text-sm text-muted-foreground">
                  {activeAccount.authMode === "oidc" || (activeAccount.authMode === "desktop_sso" && oidcIssuer)
                    ? t("settings.authModeOidc")
                    : t("settings.authModeLocal")}
                </span>
              </Row>
            </Card>
          </Group>
          {limits.length > 0 && (
            <Group title={t("settings.limitsTitle")}>
              <div className="rounded-2xl bg-card p-4">
                <DetailList items={limits} />
              </div>
            </Group>
          )}
        </>
      )}

      {section === "drive" && (
        <Group description={t("settings.driveDesc")}>
          <Card>
            {driveError && !driveQuota ? (
              <div role="alert" className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm">
                <span className="min-w-0 flex-1 text-destructive">
                  {t("settings.driveLoadFailed")} ({driveError})
                </span>
                <Button type="button" variant="outline" size="xs" disabled={loading} onClick={() => void loadForSection("drive")}>
                  {t("wb.retry")}
                </Button>
              </div>
            ) : loading && !driveQuota ? (
              <div role="status" aria-busy="true" className="space-y-3 py-3.5">
                <span className="sr-only">{t("common.loading")}</span>
                <div aria-hidden="true" className="flex items-center justify-between gap-4">
                  <Skeleton className="h-4 w-28 rounded-full bg-foreground/10" />
                  <Skeleton className="h-8 w-24 rounded-full bg-foreground/10" />
                </div>
                <Skeleton aria-hidden="true" className="h-2 w-full rounded-full bg-foreground/10" />
              </div>
            ) : !driveQuota?.enabled ? (
              <Note>{t("settings.driveDisabled")}</Note>
            ) : (
              <div className="space-y-3 py-3.5">
                <div className="flex items-center justify-between gap-4">
                  <p className="text-sm text-foreground">{t("settings.driveUsedLabel")}</p>
                  <Button variant="outline" size="sm" render={<Link href="/drive" onClick={onClose} />} nativeButton={false}>
                    {t("settings.openDrive")}
                  </Button>
                </div>
                <DriveUsage quota={driveQuota} />
              </div>
            )}
          </Card>
        </Group>
      )}

      {section === "apps" && (
        <Group description={t("settings.mcpGrantsDesc")}>
          <Card>
            {mcpGrantsError && mcpGrants.length === 0 ? (
              <div role="alert" className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm">
                <span className="min-w-0 flex-1 text-destructive">
                  {t("settings.mcpGrantsLoadFailed")} ({mcpGrantsError})
                </span>
                <Button type="button" variant="outline" size="xs" disabled={loading} onClick={() => void loadForSection("apps")}>
                  {t("wb.retry")}
                </Button>
              </div>
            ) : loading && mcpGrants.length === 0 ? (
              <div role="status" aria-busy="true" className="divide-y divide-border">
                <span className="sr-only">{t("common.loading")}</span>
                {[1, 2].map((i) => (
                  <div key={i} aria-hidden="true" className="flex items-center justify-between gap-4 py-3">
                    <div className="space-y-1.5">
                      <Skeleton className="h-4 w-32 rounded-full bg-foreground/10" />
                      <Skeleton className="h-5 w-44 rounded-full bg-foreground/10" />
                    </div>
                    <Skeleton className="h-8 w-16 rounded-full bg-foreground/10" />
                  </div>
                ))}
              </div>
            ) : mcpGrants.length === 0 ? (
              <Note>{t("settings.mcpGrantsEmpty")}</Note>
            ) : (
              mcpGrants.map((grant) => (
                <div key={grant.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                  <div className="min-w-0 space-y-1.5">
                    <p className="text-sm text-foreground">{grant.client_name}</p>
                    <div className="flex flex-wrap gap-1.5">
                      {grant.scopes.map((scope) => {
                        const label = MCP_SCOPE_LABELS[scope]
                        return (
                          <Badge key={scope} variant="secondary">
                            {label ? t(label) : scope}
                          </Badge>
                        )
                      })}
                    </div>
                  </div>
                  <Button variant="outline" size="sm" className="text-destructive hover:text-destructive" onClick={() => setRevokeTarget(grant)}>
                    {t("settings.mcpRevoke")}
                  </Button>
                </div>
              ))
            )}
          </Card>
        </Group>
      )}

      {section === "encryption" && (
        <>
          <Group description={t(isDesktopApp() ? "settings.vaultDescDesktop" : "settings.vaultDesc")}>
            <Card>
              {clientIdentity ? (
                <Row
                  label={t(isDesktopApp() ? "settings.appKey" : "settings.browserKey")}
                  hint={fingerprints[clientIdentity.publicKey] ? `${t("settings.fingerprint")} ${fingerprints[clientIdentity.publicKey]}` : undefined}
                >
                  <Button variant="outline" size="sm" onClick={() => copy(clientIdentity.publicKey)}>
                    {t("settings.copyPublicKey")}
                  </Button>
                </Row>
              ) : (
                <div role="status" aria-busy="true" className="flex items-center justify-between gap-4 py-3">
                  <span className="sr-only">{t("common.loading")}</span>
                  <Skeleton className="h-4 w-32 rounded-full bg-foreground/10" />
                  <Skeleton className="h-8 w-24 rounded-full bg-foreground/10" />
                </div>
              )}
            </Card>
          </Group>
          <Group title={t("settings.pinnedDevices")}>
            <Card>
              {trusts.length === 0 ? (
                <Note>{t(isDesktopApp() ? "settings.noPinnedDevicesDesktop" : "settings.noPinnedDevices")}</Note>
              ) : (
                trusts.map((trust) => (
                  <Row
                    key={trust.device_id}
                    label={trust.device_name_hint || trust.device_id}
                    hint={fingerprints[trust.device_pub] ? `${t("settings.fingerprint")} ${fingerprints[trust.device_pub]}` : undefined}
                  >
                    <Button variant="outline" size="sm" className="text-destructive hover:text-destructive" onClick={() => setUnpairTarget(trust)}>
                      {t("settings.unpairDevice")}
                    </Button>
                  </Row>
                ))
              )}
            </Card>
          </Group>
          <Group>
            <Card>
              <Row
                label={t("settings.resetVault")}
                hint={t(isDesktopApp() ? "settings.resetVaultDescDesktop" : "settings.resetVaultDesc")}
              >
                <Button variant="destructive" size="sm" onClick={() => setResetOpen(true)}>
                  {t("settings.resetVaultAction")}
                </Button>
              </Row>
            </Card>
          </Group>
        </>
      )}

      {section === "changelog" && <ChangelogSection />}

      <ConfirmDialog
        open={Boolean(revokeTarget)}
        onOpenChange={(o) => {
          if (!o && !confirmBusy) setRevokeTarget(null)
        }}
        title={revokeTarget?.client_name ?? ""}
        description={t("settings.mcpRevokeConfirm")}
        confirmLabel={t("settings.mcpRevoke")}
        cancelLabel={t("common.cancel")}
        destructive
        pending={confirmBusy}
        onConfirm={async () => {
          if (!activeAccount || !revokeTarget) return
          setConfirmBusy(true)
          try {
            const tok = await getFreshAccessToken()
            await revokeMcpGrant(activeAccount.serverUrl, tok, revokeTarget.id)
            setRevokeTarget(null)
            await loadForSection("apps")
            toast.success(t("common.saved"))
          } catch (err) {
            toast.error(err instanceof Error ? err.message : String(err))
          } finally {
            setConfirmBusy(false)
          }
        }}
      />
      <ConfirmDialog
        open={Boolean(unpairTarget)}
        onOpenChange={(o) => {
          if (!o && !confirmBusy) setUnpairTarget(null)
        }}
        title={t("device.removePin")}
        description={t(isDesktopApp() ? "e2ee.removePinHintDesktop" : "e2ee.removePinHint")}
        confirmLabel={t("settings.unpairDevice")}
        cancelLabel={t("common.cancel")}
        destructive
        pending={confirmBusy}
        onConfirm={async () => {
          if (!unpairTarget) return
          setConfirmBusy(true)
          try {
            await removeLocalDeviceTrust(unpairTarget.device_id)
            setUnpairTarget(null)
            toast.success(t("common.saved"))
          } catch (err) {
            toast.error(err instanceof Error ? err.message : String(err))
          } finally {
            setConfirmBusy(false)
          }
        }}
      />
      <ConfirmDialog
        open={resetOpen}
        onOpenChange={(o) => {
          if (!confirmBusy) setResetOpen(o)
        }}
        title={t("settings.resetVault")}
        description={t(isDesktopApp() ? "settings.resetVaultConfirmDesktop" : "settings.resetVaultConfirm")}
        confirmLabel={t("settings.resetVaultAction")}
        cancelLabel={t("common.cancel")}
        destructive
        pending={confirmBusy}
        onConfirm={async () => {
          setConfirmBusy(true)
          try {
            await resetBrowserVault()
            setResetOpen(false)
            toast.success(t("common.saved"))
          } catch (err) {
            toast.error(err instanceof Error ? err.message : String(err))
          } finally {
            setConfirmBusy(false)
          }
        }}
      />
    </div>
  )
}
