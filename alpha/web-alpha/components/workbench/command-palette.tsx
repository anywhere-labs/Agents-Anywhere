"use client"

// ⌘K search (client-experience-proposal §2.6): devices, agents, projects, conversations, assistant conversations and
// settings, in one list navigated with ↑ ↓ and Enter. Agents and projects come from what the device reported
// (Device/status runtimes) and from its conversations' directories.
import { usePathname, useRouter } from "next/navigation"
import { useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react"
import {
  BookOpenIcon,
  BotIcon,
  CloudIcon,
  EyeOffIcon,
  FolderIcon,
  KeyboardIcon,
  LaptopIcon,
  LockIcon,
  MessageSquareIcon,
  PlusIcon,
  RadioIcon,
  SearchIcon,
  SlidersHorizontalIcon,
  SmartphoneIcon,
  SparklesIcon,
  SquarePenIcon,
  ZapIcon,
} from "lucide-react"

import { rememberHelpReturnPath } from "@/components/help/help-return"
import { useI18n } from "@/components/i18n-provider"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { buildDeviceSettingsDeepLink } from "@/components/workbench/device-settings-signpost"
import { isDeviceEncrypted } from "@/components/workbench/device-status"
import { isPreviewServiceEnabled } from "@/components/workbench/settings-cloud-services"
import { useAssistant } from "@/lib/state/assistant-context"
import { visibleSettingsSections } from "@/components/workbench/settings-dialog"
import { isMacPlatform } from "@/components/workbench/shortcuts-dialog"
import { useWorkbenchUi } from "@/components/workbench/workbench-ui"
import { OrchesIcon } from "@/components/workbench/orches-icon"
import { useIsMobileWeb } from "@/hooks/use-mobile"
import { isNativeMobileBridgeActive } from "@/lib/mobile-embed/bridge"
import { isDesktopApp } from "@/lib/platform/desktop"
import { shouldShowMobileConnectNav } from "@/lib/platform/download-url"
import { isImeComposing } from "@/lib/ui/ime"
import { useWorkbench } from "@/lib/state/workbench-context"
import { cn } from "@/lib/utils"
import { deviceInfoCache, useDriveQuota, useTemporarySessionContext } from "@/lib/workbench/device-info"
import { useLocalPrefs } from "@/lib/workbench/local-prefs"
import { shortAgo } from "@/lib/workbench/time"
import {
  agentLabel,
  deviceHref,
  deviceProjects,
  explicitProjectCwdSet,
  filterVisibleSessions,
  formatProjectDisplayName,
  matchesQuery,
  resolveProjectCwd,
  sessionHref,
  sessionKey,
  tildePath,
} from "@/lib/workbench/tree"

interface PaletteItem {
  key: string
  group: string
  icon: ReactNode
  label: string
  meta?: string
  hint?: string
  haystack: string
  run: () => void
}

const GROUP_LIMIT = 8

export function CommandPalette({
  open,
  onOpenChange,
  onRegisterDevice,
  onShortcuts,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onRegisterDevice: () => void
  onShortcuts: () => void
}) {
  const { t, locale } = useI18n()
  const pathname = usePathname()
  const router = useRouter()
  const { activeAccount, desktopState, devices: liveDevices, deviceProjectsMap: liveDeviceProjectsMap, deviceTrusts: liveDeviceTrusts, preferences, sessions: liveSessions, tunnelManager } = useWorkbench()
  const orchesEnabled = preferences.orchesEnabled !== false
  const orchesAssistantEnabled = orchesEnabled && Boolean(preferences.orchesAssistantEnabled)
  const driveQuota = useDriveQuota()
  const driveEnabled = Boolean(activeAccount && driveQuota?.enabled)
  const previewEnabled = Boolean(activeAccount && isPreviewServiceEnabled(activeAccount.user))
  const liveTempContext = useTemporarySessionContext()
  const [prefs] = useLocalPrefs(activeAccount?.accountId)
  const localPins = useMemo(() => new Set(prefs.pins), [prefs.pins])
  const liveDeviceInfoVersion = useSyncExternalStore(
    deviceInfoCache.subscribe,
    deviceInfoCache.version,
    () => 0
  )
  // Freeze workbench lists while ⌘K is open so live status updates and running agent turns never jump the user's highlight.
  const [frozenSnap, setFrozenSnap] = useState(() => ({
    open,
    devices: liveDevices,
    sessions: liveSessions,
    deviceProjectsMap: liveDeviceProjectsMap,
    deviceTrusts: liveDeviceTrusts,
    tempContext: liveTempContext,
    deviceInfoVersion: liveDeviceInfoVersion,
  }))
  const shouldRefreshSnap =
    open !== frozenSnap.open ||
    (open && frozenSnap.devices.length === 0 && liveDevices.length > 0)
  const activeSnap = shouldRefreshSnap
    ? {
        open,
        devices: liveDevices,
        sessions: liveSessions,
        deviceProjectsMap: liveDeviceProjectsMap,
        deviceTrusts: liveDeviceTrusts,
        tempContext: liveTempContext,
        deviceInfoVersion: liveDeviceInfoVersion,
      }
    : frozenSnap
  if (shouldRefreshSnap) {
    setFrozenSnap(activeSnap)
  }
  const devices = open ? activeSnap.devices : liveDevices
  const sessions = open ? activeSnap.sessions : liveSessions
  const deviceProjectsMap = open ? activeSnap.deviceProjectsMap : liveDeviceProjectsMap
  const deviceTrusts = open ? activeSnap.deviceTrusts : liveDeviceTrusts
  const tempContext = open ? activeSnap.tempContext : liveTempContext
  const deviceInfoVersion = open ? activeSnap.deviceInfoVersion : liveDeviceInfoVersion
  const visibleSessions = useMemo(
    () => filterVisibleSessions(sessions, deviceProjectsMap, { tempContext, localPins }),
    [deviceProjectsMap, localPins, sessions, tempContext]
  )
  const { conversations, selectConversation } = useAssistant()
  const { openOnboarding, openSettings, openSignIn, toggleOrches } = useWorkbenchUi()
  const isMobileWeb = useIsMobileWeb()
  const showMobileConnect = shouldShowMobileConnectNav({
    isMobileWeb,
    isMobileEmbed: isNativeMobileBridgeActive(),
  })
  const [query, setQuery] = useState("")
  const [index, setIndex] = useState(0)
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null)

  const close = () => {
    onOpenChange(false)
    setQuery("")
    setIndex(0)
    setSelectedKey(null)
    lastPointerRef.current = null
  }

  const items = useMemo<PaletteItem[]>(() => {
    void deviceInfoVersion
    if (!open) return []
    const out: PaletteItem[] = []
    const deviceName = (id: string) => devices.find((d) => d.id === id)?.name ?? id
    const gActions = t("palette.groupActions")
    const gConv = t("palette.groupConversations")
    const gAssistant = t("palette.groupAssistant")
    const gDevices = t("palette.groupDevices")
    const gAgents = t("palette.groupAgents")
    const gProjects = t("palette.groupProjects")
    const gSettings = t("palette.groupSettings")

    out.push(
      {
        key: "act:new",
        group: gActions,
        icon: <SquarePenIcon />,
        label: t("wb.newConversation"),
        hint: isMacPlatform() ? "⌘⇧O" : "Ctrl+Shift+O",
        haystack: `${t("wb.newConversation")} new conversation`,
        run: () => router.push("/new"),
      },
      ...(orchesEnabled
        ? [
            {
              key: "act:orches-cli",
              group: gActions,
              icon: <OrchesIcon />,
              label: orchesAssistantEnabled ? t("palette.openOrchesPage") : t("orches.cliTitle"),
              haystack: `${t("palette.openOrchesPage")} ${t("orches.cliTitle")} orches cli skill mcp`,
              run: () => router.push("/orches"),
            },
          ]
        : []),
      ...(orchesAssistantEnabled
        ? [
            {
              key: "act:assistant",
              group: gActions,
              icon: <OrchesIcon />,
              label: t("palette.toggleOrchesSidebar"),
              hint: isMacPlatform() ? "⌘J" : "Ctrl+J",
              haystack: `${t("palette.toggleOrchesSidebar")} ${t("shell.quickAssistant")} orches assistant pi`,
              run: () => toggleOrches(),
            },
          ]
        : []),
      // Adding a remote cloud device requires an active cloud account; offline Desktop offers quick sign-in.
      ...(activeAccount
        ? [
            {
              key: "act:register",
              group: gActions,
              icon: <PlusIcon />,
              label: t("devices.addTitle"),
              haystack: `${t("devices.addTitle")} ${t("devices.register")} add register device connector`,
              run: onRegisterDevice,
            },
          ]
        : [
            {
              key: "act:signin",
              group: gActions,
              icon: <CloudIcon />,
              label: t("signIn.title"),
              haystack: `${t("signIn.title")} sign in login cloud account`,
              run: () => openSignIn(),
            },
          ]),
      ...(showMobileConnect
        ? [
            {
              key: "act:mobile-connect",
              group: gActions,
              icon: <SmartphoneIcon />,
              label: t("shell.navMobileConnect"),
              haystack: `${t("shell.navMobileConnect")} ${t("mobileConnect.scanLoginAction")} ${t("mobileConnect.scanDownloadAction")} mobile phone qr scan ios android app 手机 连接 扫码 下载`,
              run: () => router.push("/mobile"),
            },
          ]
        : []),
      {
        key: "act:previews",
        group: gActions,
        icon: <RadioIcon />,
        label: t("shell.navPreviews"),
        haystack: `${t("shell.navPreviews")} ${t("previews.pageTitle")} port forwarding preview frp 端口 转发`,
        run: () => router.push("/previews"),
      },
      {
        key: "act:help",
        group: gActions,
        icon: <BookOpenIcon />,
        label: t("shell.navHelp"),
        haystack: `${t("shell.navHelp")} help docs guide documentation settings proxy security workbuddy 帮助 文档 指南 设置 代理 加密`,
        run: () => {
          rememberHelpReturnPath(pathname || "/")
          router.push("/help")
        },
      },
      {
        key: "act:shortcuts",
        group: gActions,
        icon: <KeyboardIcon />,
        label: t("shortcuts.title"),
        hint: isMacPlatform() ? "⌘/" : "Ctrl+/",
        haystack: `${t("shortcuts.title")} keyboard shortcuts keys hotkeys`,
        run: onShortcuts,
      },
      ...(isDesktopApp()
        ? [
            {
              key: "act:onboarding",
              group: gActions,
              icon: <SparklesIcon />,
              label: t("onboarding.replayTitle"),
              haystack: `${t("onboarding.replayTitle")} onboarding welcome tour guide 引导`,
              run: () => openOnboarding(),
            },
          ]
        : [])
    )

    const explicitManualByDevice = new Map<string, Set<string>>()
    const projectNameByKey = new Map<string, string>()
    for (const d of devices) {
      const records = deviceProjectsMap[d.id] ?? []
      explicitManualByDevice.set(d.id, explicitProjectCwdSet(records))
      for (const rec of records) {
        if (!rec.archived && rec.cwd && rec.name) {
          projectNameByKey.set(`${d.id}:${rec.cwd}`, rec.name)
        }
      }
    }

    for (const s of visibleSessions.toSorted((a, b) => b.updated_at.localeCompare(a.updated_at))) {
      const projectCwd = resolveProjectCwd(s.cwd, {
        deviceId: s.device_id,
        agent: s.agent,
        tempContext,
        explicitManualCwds: explicitManualByDevice.get(s.device_id),
      })
      const displayProj = projectCwd
        ? formatProjectDisplayName(
            projectCwd,
            projectNameByKey.get(`${s.device_id}:${projectCwd}`),
            t("newConv.homeDirectory")
          )
        : null
      const meta = !displayProj
        ? `${agentLabel(s.agent)} · ${deviceName(s.device_id)}`
        : `${agentLabel(s.agent)} · ${deviceName(s.device_id)} · ${displayProj}`
      out.push({
        key: `conv:${sessionKey(s)}`,
        group: gConv,
        icon: <MessageSquareIcon />,
        label: s.title || t("wb.untitled"),
        meta,
        hint: shortAgo(s.updated_at, locale),
        haystack: `${s.title} ${meta} ${projectCwd ?? s.cwd}`,
        run: () => router.push(sessionHref(s.device_id, s.id)),
      })
    }

    if (orchesAssistantEnabled) {
      for (const c of conversations) {
        out.push({
          key: `asst:${c.id}`,
          group: gAssistant,
          icon: <OrchesIcon />,
          label: c.title || t("wb.untitled"),
          hint: shortAgo(c.updatedAt, locale),
          haystack: `${c.title} orches assistant`,
          run: () => {
            selectConversation(c.id)
            router.push(`/orches/${encodeURIComponent(c.id)}`)
          },
        })
      }
    }

    for (const d of devices) {
      const encrypted = isDeviceEncrypted(d, deviceTrusts[d.id])
      out.push({
        key: `dev:${d.id}`,
        group: gDevices,
        icon: encrypted ? <LockIcon /> : <LaptopIcon />,
        label: d.name,
        meta: [d.is_local ? t("devices.localBadge") : null, d.presence === "online" ? t("devices.online") : t("devices.offline")]
          .filter(Boolean)
          .join(" · "),
        haystack: `${d.name} ${d.platform} device${d.is_local ? ` ${t("devices.localBadge")}` : ""}`,
        run: () => router.push(deviceHref(d.id)),
      })
      // Agents: what the device reported, plus any agent it has conversations with.
      const runtimes = tunnelManager ? (deviceInfoCache.get(tunnelManager, d.id).status?.runtimes ?? []) : []
      const devVisibleSessions = visibleSessions.filter((s) => s.device_id === d.id)
      const agentIds = new Set([...runtimes.map((r) => r.id), ...devVisibleSessions.map((s) => s.agent)])
      for (const a of agentIds) {
        const label = agentLabel(a, runtimes)
        out.push({
          key: `agent:${d.id}:${a}`,
          group: gAgents,
          icon: <BotIcon />,
          label,
          meta: d.name,
          hint: t("palette.startHere"),
          haystack: `${label} ${a} ${d.name} agent`,
          run: () => router.push(`/new?device=${encodeURIComponent(d.id)}&agent=${encodeURIComponent(a)}`),
        })
      }
      const devProjects = deviceProjects(
        devVisibleSessions,
        [],
        deviceProjectsMap[d.id] ?? [],
        tempContext,
        { deviceId: d.id }
      )
      for (const proj of devProjects) {
        const label = formatProjectDisplayName(proj.cwd, proj.name, t("newConv.homeDirectory"))
        out.push({
          key: `proj:${d.id}:${proj.cwd}`,
          group: gProjects,
          icon: <FolderIcon />,
          label,
          meta: `${d.name} · ${tildePath(proj.cwd)}`,
          haystack: `${label} ${proj.cwd} ${d.name} project`,
          run: () =>
            router.push(`${deviceHref(d.id, "conversations")}&cwd=${encodeURIComponent(proj.cwd)}`),
        })
      }
    }

    for (const sec of visibleSettingsSections({
      desktop: isDesktopApp(),
      signedIn: Boolean(activeAccount),
      driveEnabled,
      previewEnabled,
    })) {
      const Icon = sec.Icon
      const label = t(sec.label)
      out.push({
        key: `set:${sec.id}`,
        group: gSettings,
        icon: <Icon />,
        label,
        hint: t("palette.sourceGlobalSettings"),
        haystack: `${label} ${sec.keywords} settings`,
        run: () => openSettings(sec.id),
      })
    }

    // Cross-layer Device Settings shortcuts for this computer (Desktop) or single device (Web),
    // ensuring users searching ⌘K for E2EE / Remote Control / MCP / Idle Sleep jump straight to the right layer.
    const localDeviceId =
      desktopState?.status?.device_id ??
      desktopState?.localConnection?.deviceId ??
      devices.find((d) => d.is_local)?.id ??
      null
    const targetDevice =
      (localDeviceId ? devices.find((d) => d.id === localDeviceId) : null) ??
      (!localDeviceId && devices.length === 1 ? devices[0]! : null)
    const targetId = targetDevice?.id ?? localDeviceId
    if (targetId) {
      const targetName =
        targetDevice?.name || desktopState?.status?.device_name || t("desktop.thisComputer")
      const isLocalTarget = Boolean(localDeviceId && targetId === localDeviceId)
      const targetEncrypted = targetDevice
        ? isDeviceEncrypted(targetDevice, deviceTrusts[targetDevice.id])
        : desktopState?.status?.mode === "encrypted"
      out.push({
        key: `set:dev-encryption:${targetId}`,
        group: gSettings,
        icon: <LockIcon />,
        label: `${targetName} › ${t("palette.deviceRemoteEncryption")}`,
        hint: t("palette.sourceDeviceSettings"),
        haystack: `${targetName} 远程控制 端到端加密 E2EE 配对 安全码 标准保护 remote access encryption pairing security code`,
        run: () => router.push(buildDeviceSettingsDeepLink(targetId, "encryption")),
      })
      if (!targetEncrypted || isLocalTarget) {
        out.push({
          key: `set:dev-permissions:${targetId}`,
          group: gSettings,
          icon: <ZapIcon />,
          label: `${targetName} › ${t("palette.deviceExternalControl")}`,
          hint: t("palette.sourceDeviceSettings"),
          haystack: `${targetName} MCP 外部控制 外部工具 令牌 orches permissions external tool control token`,
          run: () => router.push(buildDeviceSettingsDeepLink(targetId, "permissions")),
        })
      }
      out.push({
        key: `set:dev-general:${targetId}`,
        group: gSettings,
        icon: <SlidersHorizontalIcon />,
        label: `${targetName} › ${t("palette.deviceGeneral")}`,
        hint: t("palette.sourceDeviceSettings"),
        haystack: `${targetName} 空闲休眠 默认目录 设备名称 色标 排序 idle sleep default folder directory name color sort`,
        run: () => router.push(buildDeviceSettingsDeepLink(targetId, "general")),
      })
      out.push({
        key: `set:dev-hidden:${targetId}`,
        group: gSettings,
        icon: <EyeOffIcon />,
        label: `${targetName} › ${t("palette.deviceHidden")}`,
        hint: t("palette.sourceDeviceSettings"),
        haystack: `${targetName} 已隐藏 隐藏 找回 恢复 显示 项目 对话 归档 hidden unhide restore archive projects conversations`,
        run: () => router.push(buildDeviceSettingsDeepLink(targetId, "hidden")),
      })
    }
    return out
  }, [
    open,
    activeAccount,
    conversations,
    desktopState,
    deviceInfoVersion,
    deviceProjectsMap,
    deviceTrusts,
    devices,
    driveEnabled,
    locale,
    openOnboarding,
    openSettings,
    openSignIn,
    orchesEnabled,
    orchesAssistantEnabled,
    showMobileConnect,
    previewEnabled,
    toggleOrches,
    onRegisterDevice,
    onShortcuts,
    router,
    selectConversation,
    visibleSessions,
    t,
    tempContext,
    tunnelManager,
  ])

  // Filtered, each group capped; with no query only actions, recent conversations and devices show.
  const shown = useMemo(() => {
    const q = query.trim()
    const groups = new Map<string, PaletteItem[]>()
    for (const item of items) {
      if (!q && (item.key.startsWith("agent:") || item.key.startsWith("proj:") || item.key.startsWith("set:"))) continue
      if (q && !matchesQuery(q, item.label, item.haystack, item.meta)) continue
      const list = groups.get(item.group) ?? []
      if (list.length < (q ? GROUP_LIMIT : 5)) list.push(item)
      groups.set(item.group, list)
    }
    return [...groups.entries()]
  }, [items, query])
  const flat = useMemo(() => shown.flatMap(([, list]) => list), [shown])
  const active = useMemo(() => {
    if (flat.length === 0) return 0
    if (selectedKey) {
      const found = flat.findIndex((item) => item.key === selectedKey)
      if (found >= 0) return found
    }
    return Math.min(index, flat.length - 1)
  }, [flat, index, selectedKey])

  const selectIndex = (nextIdx: number) => {
    setIndex(nextIdx)
    setSelectedKey(flat[nextIdx]?.key ?? null)
  }

  const pick = (item: PaletteItem | undefined) => {
    if (!item) return
    close()
    item.run()
  }

  return (
    <Dialog open={open} onOpenChange={(v) => (v ? onOpenChange(true) : close())}>
      <DialogContent
        showCloseButton={false}
        data-top-anchored="true"
        className="top-[14%] flex max-w-[calc(100%-1.5rem)] translate-y-0 flex-col gap-0 overflow-hidden p-0 sm:max-w-xl"
      >
        <DialogTitle className="sr-only">{t("wb.search")}</DialogTitle>
        <div className="flex shrink-0 items-center gap-2.5 border-b border-border px-4">
          <SearchIcon className="size-4 shrink-0 text-muted-foreground" />
          <input
            autoFocus
            role="combobox"
            aria-expanded={open}
            aria-controls="command-palette-listbox"
            aria-activedescendant={flat[active] ? `palette-opt-${active}` : undefined}
            aria-autocomplete="list"
            value={query}
            placeholder={t("palette.placeholder")}
            aria-label={t("wb.search")}
            className="h-12 min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
            onChange={(e) => {
              setQuery(e.target.value)
              setIndex(0)
              setSelectedKey(null)
            }}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault()
                const n = flat.length
                if (n) {
                  const next = (active + (e.key === "ArrowDown" ? 1 : n - 1)) % n
                  selectIndex(next)
                  document.getElementById(`palette-opt-${next}`)?.scrollIntoView({ block: "nearest" })
                }
              } else if (e.key === "Enter") {
                e.preventDefault()
                pick(flat[active])
              }
            }}
          />
          <kbd className="hidden rounded-full bg-secondary px-2 py-0.5 text-xs text-muted-foreground sm:inline">Esc</kbd>
        </div>
        <div id="command-palette-listbox" className="min-h-0 max-h-[min(60dvh,28rem)] overflow-y-auto p-1.5" role="listbox" aria-label={t("wb.search")}>
          {flat.length === 0 && (
            <p className="px-3 py-8 text-center text-sm text-muted-foreground">{t("palette.noResults")}</p>
          )}
          {shown.map(([group, list]) => (
            <div key={group} className="py-1">
              <p className="px-3 pt-1 pb-1.5 text-xs font-medium text-muted-foreground">{group}</p>
              {list.map((item) => {
                const i = flat.indexOf(item)
                return (
                  <button
                    key={item.key}
                    id={`palette-opt-${i}`}
                    type="button"
                    role="option"
                    aria-selected={i === active}
                    onPointerMove={(e) => {
                      const last = lastPointerRef.current
                      if (last && last.x === e.clientX && last.y === e.clientY) return
                      lastPointerRef.current = { x: e.clientX, y: e.clientY }
                      if (i !== active) selectIndex(i)
                    }}
                    onClick={() => pick(item)}
                    className={cn(
                      "flex h-10 w-full min-w-0 items-center gap-2.5 rounded-full px-3 text-left text-sm outline-none [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-muted-foreground",
                      i === active && "bg-surface-hover"
                    )}
                  >
                    {item.icon}
                    <span className="min-w-0 truncate text-foreground">{item.label}</span>
                    {item.meta && (
                      <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{item.meta}</span>
                    )}
                    {!item.meta && <span className="flex-1" />}
                    {item.hint && (
                      <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{item.hint}</span>
                    )}
                  </button>
                )
              })}
            </div>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  )
}
