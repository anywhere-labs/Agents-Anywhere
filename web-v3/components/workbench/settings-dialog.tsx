"use client"

// Global Settings (⌘,): structured strictly by persistence scope into two groups:
//   Group 1 · This App (`app`, client-local, always visible offline & online):
//     general, notifications, advanced, developer, about (embeds Changelog)
//   Group 2 · Account & Cloud (`cloud`, synced to account, visible ONLY when signed in):
//     account, providers, cloudServices, orches, apps, syncPin
// Per-device settings (Remote Access, E2EE protection level, Approved Devices, External Tool Control / MCP,
// Idle Sleep, Default Folder) live uniquely in DeviceSettingsDialog, bridged via cross-layer signposts.

import { useRouter } from "next/navigation"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useQueryClient } from "@tanstack/react-query"
import {
  ArrowUpRightIcon,
  BellIcon,
  CloudIcon,
  ExternalLinkIcon,
  InfoIcon,
  KeyRoundIcon,
  LaptopIcon,
  LayersIcon,
  ListPlusIcon,
  LockIcon,
  LogOutIcon,
  MonitorIcon,
  MoonIcon,
  QrCodeIcon,
  RefreshCwIcon,
  SlidersHorizontalIcon,
  SunIcon,
  TerminalIcon,
  Trash2Icon,
  UserIcon,
  WrenchIcon,
  ZapIcon,
} from "lucide-react"
import { useTheme } from "next-themes"
import { toast } from "sonner"

import { ConfirmDialog } from "@/components/console/confirm-dialog"
import { DetailList, type DetailItem } from "@/components/console/detail-list"
import { UserAvatar } from "@/components/console/user-avatar"
import { DesktopServiceProxyGroup } from "@/components/desktop/desktop-service-proxy-group"
import { DesktopSidebarTranslucencyRows } from "@/components/desktop/desktop-sidebar-translucency"
import { DesktopStartupGroup } from "@/components/desktop/desktop-startup-group"
import { FactoryResetDialog } from "@/components/desktop/factory-reset-dialog"
import { DropdownSelect } from "@/components/dropdown-select"
import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { AccountProvidersSettings } from "@/components/workbench/account-providers-settings"
import {
  buildDeviceSettingsDeepLink,
  DeviceSettingsSignpost,
} from "@/components/workbench/device-settings-signpost"
import { NotificationsSettingsSection } from "@/components/workbench/notifications-settings"
import { OrchesIcon } from "@/components/workbench/orches-icon"
import { OrchesSettings } from "@/components/workbench/orches-settings"
import { SettingsAboutSection } from "@/components/workbench/settings-about"
import { isPreviewServiceEnabled, SettingsCloudServices } from "@/components/workbench/settings-cloud-services"
import { SettingsDeveloperSection } from "@/components/workbench/settings-developer"
import { Card, Group, Note, Row } from "@/components/workbench/settings-parts"
import { SettingsSyncPinSection } from "@/components/workbench/settings-sync-pin"
import { SplitDialog, type SplitSection } from "@/components/workbench/split-dialog"
import { AppTelemetryGroup } from "@/components/workbench/telemetry-settings-card"
import { useWorkbenchUi } from "@/components/workbench/workbench-ui"
import {
  fetchAuthConfig,
  fetchDriveQuota,
  listMcpGrants,
  listUserPreviews,
  revokeMcpGrant,
  type UserPreviewSummary,
} from "@/lib/api/control-http"
import type { Locale, MessageKey } from "@/lib/i18n"
import { formatKeyFingerprint } from "@/lib/mesh/pairing"
import { getDesktopBridge, isDesktopApp } from "@/lib/platform/desktop"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { ClientDeviceTrustRecord, DriveQuotaView, McpGrantView } from "@/lib/types/v3"
import { cn } from "@/lib/utils"
import { deviceInfoCache, useDriveQuota } from "@/lib/workbench/device-info"
import { resolveDesktopLocalDeviceId } from "@/lib/workbench/desktop-single-device"
import { resolveTrustedDeviceLabel } from "@/lib/workbench/device-sync"
import {
  DEFAULT_CHAT_DETAIL,
  DEFAULT_SUBAGENT_DETAIL,
  useLocalPrefs,
  type WorkbenchLocalPrefs,
} from "@/lib/workbench/local-prefs"
import { MCP_SCOPE_LABELS } from "@/lib/workbench/mcp-scopes"
import { formatSize } from "@/lib/workbench/time"

export { MCP_SCOPE_LABELS }

export function filterActiveMcpGrants(
  grants: readonly McpGrantView[],
  nowMs: number
): McpGrantView[] {
  return grants.filter(
    (grant) => !grant.revoked_at && grant.expires_at * 1000 > nowMs
  )
}

export type SettingsScopeGroup = "app" | "cloud"

export type SettingsSection =
  | "general"
  | "notifications"
  | "advanced"
  | "developer"
  | "about"
  | "account"
  | "providers"
  | "cloudServices"
  | "orches"
  | "apps"
  | "syncPin"

export interface SettingsSectionMeta {
  id: SettingsSection
  group: SettingsScopeGroup
  label: MessageKey
  Icon: typeof UserIcon
  keywords: string
  cloudOnly?: boolean
  /** Visible under `app` group in Desktop offline mode even when signed out (syncs under `cloud` once signed in). */
  offlineDesktopApp?: boolean
  cloudServicesOnly?: boolean
}

export const SETTINGS_SECTIONS: readonly SettingsSectionMeta[] = [
  // ── Group 1 (when signed in): Account & Cloud (strictly hidden when signed out) ──
  {
    id: "account",
    group: "cloud",
    label: "settings.nav.account",
    Icon: UserIcon,
    keywords: "account profile role limits quota sign out mobile phone qr scan login 账号 资料 配额 退出登录 手机 扫码",
    cloudOnly: true,
  },
  {
    id: "providers",
    group: "cloud",
    label: "settings.nav.providers",
    Icon: LayersIcon,
    keywords: "providers models credentials api key byok openai anthropic gemini 模型 凭据 供应商 密钥",
    cloudOnly: true,
    offlineDesktopApp: true,
  },
  {
    id: "cloudServices",
    group: "cloud",
    label: "settings.nav.cloudServices",
    Icon: CloudIcon,
    keywords: "cloud drive storage quota files previews port forwarding 云端 服务 云盘 端口 预览",
    cloudOnly: true,
    cloudServicesOnly: true,
  },
  {
    id: "orches",
    group: "cloud",
    label: "settings.nav.orches",
    Icon: OrchesIcon as typeof UserIcon,
    keywords: "orches cli skill mcp orchestration tokens byok 编排 工具",
    cloudOnly: true,
  },
  {
    id: "apps",
    group: "cloud",
    label: "settings.nav.apps",
    Icon: KeyRoundIcon,
    keywords: "authorized apps mcp grants oauth revoke 授权 应用 外部",
    cloudOnly: true,
  },
  {
    id: "syncPin",
    group: "cloud",
    label: "settings.nav.syncPin",
    Icon: LockIcon,
    keywords: "sync encryption pin passphrase password e2ee 同步 加密 口令",
    cloudOnly: true,
  },

  // ── Group 2: This App (client-local, always available offline & online) ──
  {
    id: "general",
    group: "app",
    label: "settings.nav.general",
    Icon: SlidersHorizontalIcon,
    keywords: "theme language appearance startup login silent tray queue steer detail privacy telemetry improvement diagnostics 主题 语言 开机 静默 展开 隐私 改进 诊断 匿名",
  },
  {
    id: "notifications",
    group: "app",
    label: "settings.nav.notifications",
    Icon: BellIcon,
    keywords: "notifications alerts sound chime web push badge approval 通知 提醒 声音 推送",
  },
  {
    id: "advanced",
    group: "app",
    label: "settings.nav.advanced",
    Icon: WrenchIcon,
    keywords: "advanced blur reorder onboarding vault trust keys fingerprint cache reset factory 高级 模糊 排序 信任 指纹 缓存 重置",
  },
  {
    id: "developer",
    group: "app",
    label: "settings.nav.developer",
    Icon: TerminalIcon,
    keywords: "developer connector pid data dir experimental assistant sandbox controlled diagnostics 开发者 实验 连接 诊断",
  },
  {
    id: "about",
    group: "app",
    label: "settings.nav.about",
    Icon: InfoIcon,
    keywords: "about version updates changelog release notes license feedback 关于 版本 更新 日志",
  },
]

export function visibleSettingsSections(opts: {
  desktop: boolean
  signedIn: boolean
  driveEnabled: boolean
  previewEnabled?: boolean
}): SettingsSectionMeta[] {
  const previewEnabled = opts.previewEnabled ?? opts.signedIn
  if (!opts.signedIn && opts.desktop) {
    const appSections: SettingsSectionMeta[] = []
    const offlineProviders = SETTINGS_SECTIONS.find((s) => s.id === "providers" && s.offlineDesktopApp)
    for (const s of SETTINGS_SECTIONS) {
      if (s.cloudOnly) continue
      appSections.push(s)
      if (s.id === "general" && offlineProviders) {
        appSections.push({ ...offlineProviders, group: "app" })
      }
    }
    return appSections
  }
  return SETTINGS_SECTIONS.filter((s) => {
    if (s.cloudOnly && !opts.signedIn) return false
    if (s.cloudServicesOnly && !opts.driveEnabled && !previewEnabled) return false
    return true
  })
}

/** Earlier anchors (`/settings#local`, `#vault`, `#drive`, `#releases`, …) mapped to the new 4-layer IA. */
const LEGACY_SECTIONS: Record<string, SettingsSection> = {
  appearance: "general",
  local: "general",
  alerts: "notifications",
  push: "notifications",
  vault: "advanced",
  encryption: "advanced",
  releases: "about",
  changelog: "about",
  models: "providers",
  drive: "cloudServices",
  previews: "cloudServices",
  "cloud-services": "cloudServices",
  assistant: "orches",
  mcp: "apps",
  pin: "syncPin",
  "sync-pin": "syncPin",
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

/** 展开程度: four levels for how much of a turn's steps starts unfolded. */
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

function sizeOrUnlimited(bytes: number | null | undefined, unlimited: string): string {
  return bytes && bytes > 0 ? formatSize(bytes) : unlimited
}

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
  const router = useRouter()
  const { activeAccount, desktopState, devices, isLocalDevice } = useWorkbench()
  const cachedDriveQuota = useDriveQuota()
  const signedIn = Boolean(activeAccount)
  const driveEnabled = Boolean(signedIn && cachedDriveQuota?.enabled)
  const previewEnabled = Boolean(signedIn && isPreviewServiceEnabled(activeAccount?.user))
  const desktop = isDesktopApp()
  const localDeviceId = useMemo(
    () =>
      desktop
        ? resolveDesktopLocalDeviceId({
            desktopState,
            devices,
            isLocalDevice,
          })
        : null,
    [desktop, desktopState, devices, isLocalDevice]
  )

  const sections = useMemo<SplitSection<SettingsSection>[]>(
    () =>
      visibleSettingsSections({
        desktop,
        signedIn,
        driveEnabled,
        previewEnabled,
      }).map(({ id, group, label, Icon }) => ({
        id,
        label: t(label),
        Icon,
        group,
        groupLabel: group === "app" ? t("settings.scope.app") : t("settings.scope.cloud"),
      })),
    [desktop, driveEnabled, previewEnabled, signedIn, t]
  )

  const defaultSection = sections[0]?.id ?? "general"
  const shown = section !== null && !sections.some((x) => x.id === section) ? defaultSection : section
  const navFooter =
    desktop && localDeviceId ? (
      <button
        type="button"
        data-settings-device-shortcut=""
        onClick={() => {
          onOpenChange(false)
          router.push(buildDeviceSettingsDeepLink(localDeviceId, "general"))
        }}
        className="flex h-9 w-full items-center gap-2.5 rounded-full px-3 text-left text-sm text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
      >
        <LaptopIcon className="size-4 shrink-0" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">{t("settings.openThisDeviceSettings")}</span>
        <ArrowUpRightIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      </button>
    ) : undefined

  return (
    <SplitDialog
      open={open}
      onOpenChange={onOpenChange}
      title={t("settings.title")}
      description={t("settings.dialogDesc")}
      sections={sections}
      section={shown}
      onSection={onSection}
      navFooter={navFooter}
    >
      <SettingsBody
        section={shown ?? defaultSection}
        active={open}
        driveEnabled={driveEnabled}
        previewEnabled={previewEnabled}
        cachedDriveQuota={cachedDriveQuota}
        onSection={onSection}
        onClose={() => onOpenChange(false)}
      />
    </SplitDialog>
  )
}

function SettingsBody({
  section,
  active,
  driveEnabled,
  previewEnabled,
  cachedDriveQuota,
  onSection,
  onClose,
}: {
  section: SettingsSection
  active: boolean
  driveEnabled: boolean
  previewEnabled: boolean
  cachedDriveQuota: DriveQuotaView | null
  onSection: (section: SettingsSection) => void
  onClose: () => void
}) {
  const { t, locale, setLocale } = useI18n()
  const { theme, setTheme } = useTheme()
  const queryClient = useQueryClient()
  const { openMobileLoginQr, openOnboarding } = useWorkbenchUi()
  const {
    activeAccount,
    clientIdentity,
    devices,
    deviceTrusts,
    tunnelManager,
    getFreshAccessToken,
    refreshAccountProfile,
    refreshDevices,
    removeLocalDeviceTrust,
    resetBrowserVault,
    signOutAccount,
  } = useWorkbench()
  const [localPrefs, setLocalPrefs] = useLocalPrefs(activeAccount?.accountId)
  const detail = localPrefs.detail ?? DEFAULT_CHAT_DETAIL
  const subagentDetail = localPrefs.subagentDetail ?? DEFAULT_SUBAGENT_DETAIL
  const sendWhileRunning = localPrefs.sendWhileRunning ?? "queue"
  const headerBlur = localPrefs.headerBlur !== false
  const autoReorderSessionOnSend = localPrefs.autoReorderSessionOnSend !== false
  const autoReorderProjectOnSend = localPrefs.autoReorderProjectOnSend !== false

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
  const [userPreviewsState, setUserPreviewsState] = useState<{
    accountId: string
    previews: UserPreviewSummary[]
  } | null>(null)
  const userPreviews =
    userPreviewsState && userPreviewsState.accountId === activeAccount?.accountId
      ? userPreviewsState.previews
      : null
  const [previewsError, setPreviewsError] = useState<string | null>(null)
  const [mcpGrants, setMcpGrants] = useState<McpGrantView[]>([])
  const [mcpGrantsLoadedAtMs, setMcpGrantsLoadedAtMs] = useState<number>(() => Date.now())
  const [mcpGrantsError, setMcpGrantsError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [revokeTarget, setRevokeTarget] = useState<McpGrantView | null>(null)
  const [unpairTarget, setUnpairTarget] = useState<ClientDeviceTrustRecord | null>(null)
  const [resetOpen, setResetOpen] = useState(false)
  const [factoryResetOpen, setFactoryResetOpen] = useState(false)
  const [signingOut, setSigningOut] = useState(false)
  const [clearingCache, setClearingCache] = useState(false)
  const [confirmBusy, setConfirmBusy] = useState(false)
  const [fingerprints, setFingerprints] = useState<Record<string, string>>({})
  const fingerprintsRequestedRef = useRef(new Set<string>())
  const activeAccountId = activeAccount?.accountId ?? null
  const activeServerUrl = activeAccount?.serverUrl ?? null
  const desktop = isDesktopApp()
  const bridge = desktop ? getDesktopBridge() : null

  const loadForSection = useCallback(
    async (targetSection: SettingsSection) => {
      if (!activeAccountId || !activeServerUrl) return
      const needsAccount = targetSection === "account"
      const needsDrive = targetSection === "cloudServices" || targetSection === "account"
      const needsPreviews = targetSection === "cloudServices" && previewEnabled
      const needsApps = targetSection === "apps"
      if (!needsAccount && !needsDrive && !needsPreviews && !needsApps) return
      setLoading(true)
      if (needsDrive) setDriveError(null)
      if (needsPreviews) setPreviewsError(null)
      if (needsApps) setMcpGrantsError(null)
      try {
        const tok = await getFreshAccessToken()
        const [cfgRes, quotaRes, previewsRes, grantsRes] = await Promise.allSettled([
          needsAccount
            ? Promise.all([refreshAccountProfile(true), fetchAuthConfig(activeServerUrl)]).then(([, cfg]) => cfg)
            : Promise.resolve(undefined),
          needsDrive ? fetchDriveQuota(activeServerUrl, tok) : Promise.resolve(undefined),
          needsPreviews ? listUserPreviews(activeServerUrl, tok) : Promise.resolve(undefined),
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
        if (needsPreviews) {
          if (previewsRes.status === "fulfilled" && previewsRes.value !== undefined) {
            setUserPreviewsState({ accountId: activeAccountId, previews: previewsRes.value.previews })
          } else if (previewsRes.status === "rejected") {
            setPreviewsError(
              previewsRes.reason instanceof Error ? previewsRes.reason.message : String(previewsRes.reason)
            )
          }
        }
        if (needsApps) {
          if (grantsRes.status === "fulfilled" && grantsRes.value !== undefined) {
            setMcpGrants(grantsRes.value)
            setMcpGrantsLoadedAtMs(Date.now())
          } else if (grantsRes.status === "rejected") {
            setMcpGrantsError(grantsRes.reason instanceof Error ? grantsRes.reason.message : String(grantsRes.reason))
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (needsDrive) setDriveError(msg)
        if (needsPreviews) setPreviewsError(msg)
        if (needsApps) setMcpGrantsError(msg)
      } finally {
        setLoading(false)
      }
    },
    [activeAccountId, activeServerUrl, getFreshAccessToken, previewEnabled, refreshAccountProfile]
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

  const trusts = useMemo(() => Object.values(deviceTrusts), [deviceTrusts])
  const activeMcpGrants = useMemo(
    () => filterActiveMcpGrants(mcpGrants, mcpGrantsLoadedAtMs),
    [mcpGrants, mcpGrantsLoadedAtMs]
  )
  const formatGrantTime = useCallback(
    (ms: number) => {
      try {
        return new Date(ms).toLocaleString(locale === "zh-CN" ? "zh-CN" : "en-US", {
          month: "numeric",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
        })
      } catch {
        return ""
      }
    },
    [locale]
  )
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

  const handleClearLocalCache = async () => {
    setClearingCache(true)
    try {
      if (tunnelManager) {
        for (const d of devices) {
          deviceInfoCache.clear(tunnelManager, d.id)
        }
      }
      queryClient.clear()
      await refreshDevices()
      toast.success(t("settings.advanced.cacheCleared"))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setClearingCache(false)
    }
  }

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
              {desktop && <DesktopSidebarTranslucencyRows />}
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
              <Row label={t("settings.subagentDetail")} hint={t("settings.subagentDetailDesc")}>
                <div className="flex max-w-full flex-wrap gap-1 rounded-2xl bg-background p-1">
                  {DETAIL_OPTIONS.map(({ id, label }) => (
                    <button
                      key={id}
                      type="button"
                      aria-pressed={subagentDetail === id}
                      onClick={() => setLocalPrefs({ subagentDetail: id })}
                      className={cn(
                        "flex h-7 items-center rounded-full px-3 text-sm whitespace-nowrap transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                        subagentDetail === id
                          ? "bg-secondary font-medium text-foreground"
                          : "text-muted-foreground hover:text-foreground"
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
              <Row label={t("settings.general.showHints")} hint={t("settings.general.showHintsDesc")}>
                {localPrefs.showHints !== false && (localPrefs.dismissedHints?.length ?? 0) > 0 && (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    className="text-muted-foreground hover:text-foreground"
                    onClick={() => {
                      setLocalPrefs({ dismissedHints: [], lastHintShownId: undefined })
                      toast.success(t("settings.general.resetHintsDone"))
                    }}
                  >
                    {t("settings.general.resetHints")}
                  </Button>
                )}
                <Switch
                  checked={localPrefs.showHints !== false}
                  aria-label={t("settings.general.showHints")}
                  onCheckedChange={(checked) => setLocalPrefs({ showHints: Boolean(checked) })}
                />
              </Row>
            </Card>
          </Group>

          {desktop && <DesktopStartupGroup />}

          {desktop && <DesktopServiceProxyGroup onNavigateHelp={onClose} />}

          <AppTelemetryGroup onNavigatePrivacy={onClose} />

          <DeviceSettingsSignpost
            targetTab="general"
            description={t("settings.signpost.generalToDeviceDesc")}
            onNavigate={onClose}
          />
        </>
      )}

      {section === "notifications" && <NotificationsSettingsSection active={active} />}

      {section === "advanced" && (
        <>
          <Group title={t("settings.advanced.interfaceTitle")}>
            <Card>
              <Row label={t("settings.headerBlur")} hint={t("settings.headerBlurDesc")}>
                <Switch
                  checked={headerBlur}
                  aria-label={t("settings.headerBlur")}
                  onCheckedChange={(checked) => setLocalPrefs({ headerBlur: Boolean(checked) })}
                />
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
              {desktop && (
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

          <Group
            title={t("settings.advanced.deviceTrustTitle")}
            description={t(desktop ? "settings.vaultDescDesktop" : "settings.vaultDesc")}
          >
            <Card>
              {clientIdentity ? (
                <Row
                  label={t(desktop ? "settings.appKey" : "settings.browserKey")}
                  hint={
                    fingerprints[clientIdentity.publicKey]
                      ? `${t("settings.fingerprint")} ${fingerprints[clientIdentity.publicKey]}`
                      : undefined
                  }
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

              {trusts.length === 0 ? (
                <Note>{t(desktop ? "settings.noPinnedDevicesDesktop" : "settings.noPinnedDevices")}</Note>
              ) : (
                trusts.map((trust) => (
                  <Row
                    key={trust.device_id}
                    label={resolveTrustedDeviceLabel(trust, devices)}
                    hint={fingerprints[trust.device_pub] ? `${t("settings.fingerprint")} ${fingerprints[trust.device_pub]}` : undefined}
                  >
                    <Button variant="outline" size="sm" className="text-destructive hover:text-destructive" onClick={() => setUnpairTarget(trust)}>
                      {t("settings.unpairDevice")}
                    </Button>
                  </Row>
                ))
              )}

              <Row
                label={t("settings.resetVault")}
                hint={t(desktop ? "settings.resetVaultDescDesktop" : "settings.resetVaultDesc")}
              >
                <Button variant="outline" size="sm" className="text-destructive hover:text-destructive" onClick={() => setResetOpen(true)}>
                  {t("settings.resetVaultAction")}
                </Button>
              </Row>
            </Card>
          </Group>

          <Group title={t("settings.advanced.dataResetTitle")}>
            <Card>
              <Row
                label={t("settings.advanced.clearCacheTitle")}
                hint={t("settings.advanced.clearCacheDesc")}
              >
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={clearingCache}
                  onClick={() => void handleClearLocalCache()}
                >
                  {t("settings.advanced.clearCacheAction")}
                </Button>
              </Row>
              {bridge?.factoryReset && (
                <Row
                  label={t("desktop.factoryResetTitle")}
                  hint={t("desktop.factoryResetHint")}
                >
                  <Button
                    type="button"
                    variant="destructive"
                    size="sm"
                    onClick={() => setFactoryResetOpen(true)}
                  >
                    <Trash2Icon className="size-3.5" aria-hidden="true" />
                    {t("desktop.factoryResetAction")}
                  </Button>
                </Row>
              )}
            </Card>
          </Group>

          {bridge?.factoryReset && (
            <FactoryResetDialog open={factoryResetOpen} onOpenChange={setFactoryResetOpen} />
          )}
        </>
      )}

      {section === "developer" && <SettingsDeveloperSection />}

      {section === "about" && <SettingsAboutSection onClose={onClose} />}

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
              <Row label={t("settings.mobileLoginTitle")} hint={t("settings.mobileLoginDesc")}>
                <Button type="button" variant="outline" size="sm" onClick={openMobileLoginQr}>
                  <QrCodeIcon className="size-3.5" />
                  {t("settings.mobileLoginAction")}
                </Button>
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
          <Group>
            <Card>
              <Row
                label={t("shell.signOut")}
                hint={t(desktop ? "settings.account.signOutHintDesktop" : "settings.account.signOutHintWeb")}
              >
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={signingOut}
                  onClick={async () => {
                    setSigningOut(true)
                    try {
                      await signOutAccount()
                      onClose()
                      if (desktop) {
                        toast.success(t("desktop.signedOutOffline"))
                      }
                    } catch (err) {
                      toast.error(err instanceof Error ? err.message : String(err))
                    } finally {
                      setSigningOut(false)
                    }
                  }}
                >
                  <LogOutIcon className="size-3.5" aria-hidden="true" />
                  {t("shell.signOut")}
                </Button>
              </Row>
            </Card>
          </Group>
        </>
      )}

      {section === "providers" && (
        <AccountProvidersSettings onOpenSyncPin={() => onSection("syncPin")} onNavigateHelp={onClose} />
      )}

      {section === "cloudServices" && (
        <SettingsCloudServices
          driveEnabled={
            driveEnabled ||
            Boolean(driveQuota?.enabled) ||
            Boolean(driveError) ||
            (loading && cachedDriveQuota === null)
          }
          previewEnabled={previewEnabled}
          driveQuota={driveQuota}
          driveError={driveError}
          previews={userPreviews}
          previewsError={previewsError}
          loading={loading}
          user={activeAccount?.user ?? null}
          onRetry={() => void loadForSection("cloudServices")}
          onClose={onClose}
        />
      )}

      {section === "orches" && (
        <OrchesSettings
          onClose={onClose}
          driveEnabled={driveEnabled}
          onOpenSyncPin={activeAccount ? () => onSection("syncPin") : undefined}
          onOpenProviders={activeAccount ? () => onSection("providers") : undefined}
        />
      )}

      {section === "apps" && (
        <>
          <section className="space-y-3">
            <div className="flex items-start justify-between gap-x-4 gap-y-2">
              <p className="min-w-0 flex-1 text-xs leading-relaxed text-muted-foreground">
                {t("settings.mcpGrantsDesc")}
              </p>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                className="shrink-0"
                aria-label={t("common.refresh")}
                disabled={loading}
                onClick={() => void loadForSection("apps")}
              >
                <RefreshCwIcon className={cn("size-3.5", loading && "animate-spin")} />
              </Button>
            </div>
            <Card>
              {mcpGrantsError && activeMcpGrants.length === 0 ? (
                <div role="alert" className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm">
                  <span className="min-w-0 flex-1 text-destructive">
                    {t("settings.mcpGrantsLoadFailed")}
                  </span>
                  <Button type="button" variant="outline" size="xs" disabled={loading} onClick={() => void loadForSection("apps")}>
                    {t("wb.retry")}
                  </Button>
                </div>
              ) : loading && activeMcpGrants.length === 0 ? (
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
              ) : activeMcpGrants.length === 0 ? (
                <Note>{t("settings.mcpGrantsEmpty")}</Note>
              ) : (
                activeMcpGrants.map((grant) => {
                  const createdMs = Date.parse(grant.created_at)
                  const createdLabel = Number.isFinite(createdMs) ? formatGrantTime(createdMs) : ""
                  const expiresLabel = formatGrantTime(grant.expires_at * 1000)
                  return (
                    <div key={grant.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                      <div className="min-w-0 flex-1 space-y-1.5">
                        <div className="space-y-0.5">
                          <p className="truncate text-sm font-medium text-foreground">{grant.client_name}</p>
                          {createdLabel && expiresLabel && (
                            <p className="text-xs tabular-nums text-muted-foreground">
                              {t("settings.mcpGrantMeta", { created: createdLabel, expires: expiresLabel })}
                            </p>
                          )}
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {grant.scopes.map((scope) => {
                            const label = MCP_SCOPE_LABELS[scope]
                            return (
                              <Badge key={scope} variant="secondary" className="font-normal">
                                {label ? t(label) : scope}
                              </Badge>
                            )
                          })}
                        </div>
                      </div>
                      <Button variant="outline" size="sm" className="shrink-0 text-destructive hover:text-destructive" onClick={() => setRevokeTarget(grant)}>
                        {t("settings.mcpRevoke")}
                      </Button>
                    </div>
                  )
                })
              )}
            </Card>
          </section>

          <DeviceSettingsSignpost
            targetTab="permissions"
            description={t("settings.signpost.mcpToDeviceDesc")}
            actionLabel={t("settings.signpost.openDevicePermissions")}
            onNavigate={onClose}
          />
        </>
      )}

      {section === "syncPin" && <SettingsSyncPinSection onClose={onClose} />}

      <ConfirmDialog
        open={Boolean(revokeTarget)}
        onOpenChange={(o) => {
          if (!o && !confirmBusy) setRevokeTarget(null)
        }}
        title={t("settings.mcpRevokeTitle", { name: revokeTarget?.client_name ?? "" })}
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
        description={t(desktop ? "e2ee.removePinHintDesktop" : "e2ee.removePinHint")}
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
        description={t(desktop ? "settings.resetVaultConfirmDesktop" : "settings.resetVaultConfirm")}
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
