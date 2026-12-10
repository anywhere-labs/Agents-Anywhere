"use client"

// Streamlined Settings › Orches (`settings-dialog.tsx`):
// Everyday controls (model switching, thinking slider, web search, tool approval mode, workspace file editor)
// now live directly in the Orches conversation workspace. Settings keeps only low-frequency configuration:
//   1. Model sources: Tokens Anywhere connection + saved local BYOK model profiles
//   2. MCP tool servers: AA `/mcp` mount + external Streamable HTTP MCP list
//   3. Cloud sync & E2EE (when signed in): Drive `/Orches` shortcut + any-password encryption

import Link from "next/link"
import { useCallback, useEffect, useMemo, useState } from "react"
import {
  AlertCircleIcon,
  BookOpenIcon,
  CheckIcon,
  ChevronDownIcon,
  CloudIcon,
  DownloadIcon,
  ExternalLinkIcon,
  KeyRoundIcon,
  LoaderCircleIcon,
  LockIcon,
  LockOpenIcon,
  PlugIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  TerminalIcon,
  Trash2Icon,
} from "lucide-react"
import { toast } from "sonner"

import { PasswordInput } from "@/components/auth/password-input"
import { ConfirmDialog } from "@/components/console/confirm-dialog"
import { CopyButton } from "@/components/copy-button"
import { DropdownSelect } from "@/components/dropdown-select"
import { Field } from "@/components/field"
import { useI18n } from "@/components/i18n-provider"
import { TokensConnectDialog } from "@/components/orches/tokens-connect-controls"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { isDeviceEncrypted } from "@/components/workbench/device-status"
import { Card, Group, Note, Row } from "@/components/workbench/settings-parts"
import { MCP_SCOPE_LABELS } from "@/lib/workbench/mcp-scopes"
import { provisionBuiltInAssistantMcpToken } from "@/lib/api/control-http"
import { getControlledModeSupport } from "@/lib/assistant/controlled-mode"
import { assessPassphraseStrength } from "@/lib/assistant/crypto"
import { isLocalMcpAvailable, isOrchesLocalMcpEnabled } from "@/lib/assistant/local-mcp"
import { resetMcpSessions } from "@/lib/assistant/mcp-client"
import {
  defaultThinkingForModel,
  launchTokensAuthorize,
  resolveAvailableTokensSites,
  startTokensConnect,
  tokensHostLabel,
  type ModelFormat,
} from "@/lib/assistant/tokens"
import { getDesktopBridge, isDesktopApp, type DesktopCliStatus } from "@/lib/platform/desktop"
import { useAssistant } from "@/lib/state/assistant-context"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { AssistantMcpServerConfig, AssistantModelPref, SavedByokModel } from "@/lib/storage/idb"
import type { McpScope } from "@/lib/types/v3"
import { cn } from "@/lib/utils"

const FORMAT_OPTIONS: readonly { value: ModelFormat; label: string }[] = [
  { value: "anthropic-messages", label: "Anthropic Messages" },
  { value: "openai-responses", label: "OpenAI Responses" },
  { value: "openai-completions", label: "OpenAI Chat Completions" },
]

const ALL_MCP_SCOPES: { scope: McpScope; defaultChecked: boolean }[] = [
  { scope: "devices:read", defaultChecked: true },
  { scope: "sessions:read", defaultChecked: true },
  { scope: "sessions:write", defaultChecked: true },
  { scope: "approvals:answer", defaultChecked: false },
]

export function OrchesSettings({
  onClose,
  driveEnabled = false,
}: {
  onClose: () => void
  driveEnabled?: boolean
}) {
  const { t } = useI18n()
  const {
    activeAccount,
    desktopState,
    devices,
    deviceTrusts,
    preferences,
    getFreshAccessToken,
    refreshDesktopState,
    setOrchesEnabled,
    setOrchesAssistantEnabled,
    setAssistantPrimary,
    updatePreferences,
  } = useWorkbench()
  const desktopBridge = getDesktopBridge()
  const desktopStatus = desktopState?.status ?? null
  const isSignedIn = Boolean(activeAccount || desktopStatus?.logged_in)
  const showLocalMcpRow = Boolean(!isSignedIn && desktopBridge && desktopStatus && desktopStatus.mode !== "encrypted")
  const localMcpDeviceEnabled = isLocalMcpAvailable(desktopStatus)
  const localMcpOrchesEnabled = isOrchesLocalMcpEnabled(preferences, desktopStatus, isSignedIn)
  const localMcpDeviceName = desktopStatus?.device_name || t("desktop.thisComputer")
  const [localMcpBusy, setLocalMcpBusy] = useState(false)

  const hasDesktopCli = Boolean(desktopBridge?.cli)
  const [cliStatus, setCliStatus] = useState<DesktopCliStatus | null>(null)
  const [cliError, setCliError] = useState<string | null>(null)
  const [cliBusy, setCliBusy] = useState(false)
  const [confirmUninstallCli, setConfirmUninstallCli] = useState(false)
  const [skillBusy, setSkillBusy] = useState(false)
  const [confirmBusy, setConfirmBusy] = useState(false)

  const refreshCli = useCallback(async () => {
    const cliApi = getDesktopBridge()?.cli
    if (!cliApi) return
    setCliError(null)
    try {
      setCliStatus(await cliApi.getStatus())
    } catch (err) {
      setCliError(err instanceof Error ? err.message : String(err))
    }
  }, [])

  useEffect(() => {
    if (!hasDesktopCli) return
    let alive = true
    queueMicrotask(() => {
      if (alive) void refreshCli()
    })
    return () => {
      alive = false
    }
  }, [hasDesktopCli, refreshCli])

  const handleInstallCli = async () => {
    const cliApi = getDesktopBridge()?.cli
    if (!cliApi) return
    setCliBusy(true)
    setCliError(null)
    try {
      const res = await cliApi.install()
      setCliStatus(res.status)
      if (!res.ok) toast.error(res.error ?? t("orches.cliInstallFailed"))
      else toast.success(t("orches.installPathSuccess", { dir: res.status.binDir }))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setCliBusy(false)
    }
  }

  const handleUninstallCli = async () => {
    const cliApi = getDesktopBridge()?.cli
    if (!cliApi) return
    setCliBusy(true)
    try {
      const res = await cliApi.uninstall()
      setCliStatus(res.status)
      if (!res.ok) {
        toast.error(res.error ?? t("orches.cliUninstallFailed"))
      } else {
        setConfirmUninstallCli(false)
        toast.success(t("orches.uninstallPathSuccess"))
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setCliBusy(false)
    }
  }

  const handleInstallSkill = async () => {
    const cliApi = getDesktopBridge()?.cli
    if (!cliApi) return
    setSkillBusy(true)
    try {
      const res = await cliApi.installSkill()
      setCliStatus(res.status)
      if (!res.ok) toast.error(res.error ?? t("orches.skillInstallFailed"))
      else toast.success(t("orches.skillInstallSuccess", { count: res.entries.length }))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSkillBusy(false)
    }
  }

  const toggleLocalMcpInOrches = async (checked: boolean) => {
    if (!desktopBridge) return
    setLocalMcpBusy(true)
    try {
      if (checked && !localMcpDeviceEnabled) {
        await desktopBridge.auth.setMcp(true)
        await refreshDesktopState()
      }
      await updatePreferences({ assistantLocalMcpEnabled: checked })
      resetMcpSessions()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setLocalMcpBusy(false)
    }
  }
  const orchesEnabled = preferences.orchesEnabled !== false
  const orchesAssistantEnabled = orchesEnabled && Boolean(preferences.orchesAssistantEnabled)
  const experimental = preferences.assistantExperimental
  const setExperimental = (patch: Partial<typeof experimental>) =>
    void updatePreferences({ assistantExperimental: { ...experimental, ...patch } })
  const controlledMode = getControlledModeSupport()
  const {
    encryptionEnabled,
    envelope,
    encryptionUnlocked,
    enableEncryption,
    unlockEncryption,
    lockEncryption,
    changeEncryptionPassword,
    resetEncryption,
    disableEncryption,
    tokensStatus,
    tokensModels,
    enabledTokensModels,
    tokensModelConfigs,
    updateTokensModelConfig,
    tokensLoading,
    tokensError,
    canUseDeviceFlow,
    startTokensDeviceConnect,
    refreshTokens,
    disconnectTokens,
    activeModel,
    setActiveModel,
    byokModels,
    saveByokModel,
    deleteByokModel,
  } = useAssistant()

  // BYOK add form (collapsed by default since Tokens Anywhere one-click is primary above)
  const [byokFormOpen, setByokFormOpen] = useState(false)
  const [byokName, setByokName] = useState("")
  const [byokFormat, setByokFormat] = useState<ModelFormat>("openai-completions")
  const [byokBaseUrl, setByokBaseUrl] = useState("")
  const [byokModel, setByokModel] = useState("")
  const [byokApiKey, setByokApiKey] = useState("")
  const [disconnectTokensOpen, setDisconnectTokensOpen] = useState(false)
  const [connectTokensOpen, setConnectTokensOpen] = useState(false)
  const [modelsExpanded, setModelsExpanded] = useState(false)
  const [modelSearch, setModelSearch] = useState("")

  const thinkingOptions = useMemo<readonly { value: AssistantModelPref["thinking"]; label: string }[]>(
    () => [
      { value: "off", label: t("assistant.thinkingOff") },
      { value: "minimal", label: t("assistant.thinkingMinimal") },
      { value: "low", label: t("assistant.thinkingLow") },
      { value: "medium", label: t("assistant.thinkingMedium") },
      { value: "high", label: t("assistant.thinkingHigh") },
    ],
    [t]
  )

  const filteredTokensModels = useMemo(() => {
    const q = modelSearch.trim().toLowerCase()
    if (!q) return tokensModels
    return tokensModels.filter(
      (m) =>
        m.name.toLowerCase().includes(q) ||
        m.id.toLowerCase().includes(q) ||
        m.ownedBy.toLowerCase().includes(q)
    )
  }, [modelSearch, tokensModels])

  // MCP Mount Dialog & External MCP (exclude any E2EE or locally pinned encrypted devices)
  const normalDevices = useMemo(
    () => devices.filter((d) => !isDeviceEncrypted(d, deviceTrusts[d.id])),
    [deviceTrusts, devices]
  )
  const [mountOpen, setMountOpen] = useState(false)
  const [mountDeviceIds, setMountDeviceIds] = useState<string[]>([])
  const [mountScopes, setMountScopes] = useState<McpScope[]>(["devices:read", "sessions:read", "sessions:write"])
  const [mountingAa, setMountingAa] = useState(false)

  const [extMcpName, setExtMcpName] = useState("")
  const [extMcpUrl, setExtMcpUrl] = useState("")
  const [extMcpToken, setExtMcpToken] = useState("")

  // Cloud E2EE state
  const [e2eePassword, setE2eePassword] = useState("")
  const [newE2eePassword, setNewE2eePassword] = useState("")
  const [resetNewPassword, setResetNewPassword] = useState("")
  const [resetOpen, setResetOpen] = useState(false)
  const [disableOpen, setDisableOpen] = useState(false)
  const [e2eeBusy, setE2eeBusy] = useState(false)

  const passphraseStrength = useMemo(
    () => assessPassphraseStrength(e2eePassword || newE2eePassword),
    [e2eePassword, newE2eePassword]
  )

  const serverTokensSites = useMemo(() => resolveAvailableTokensSites(tokensStatus), [tokensStatus])

  const handleConnectTokens = async (overrideUrl?: string) => {
    if (canUseDeviceFlow) {
      setConnectTokensOpen(true)
      if (overrideUrl) {
        await startTokensDeviceConnect({ tokensUrl: overrideUrl })
      }
      return
    }
    if (serverTokensSites.length === 0 || !tokensStatus?.client_id) {
      toast.error(t("assistant.tokensNotConfigured"))
      return
    }
    if (!overrideUrl && serverTokensSites.length > 1) {
      setConnectTokensOpen(true)
      return
    }
    try {
      const url = await startTokensConnect({
        tokensUrl: overrideUrl || serverTokensSites[0],
        clientId: tokensStatus.client_id,
        returnTo: "/orches?settings=orches",
      })
      await launchTokensAuthorize(url)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleAddByok = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!byokBaseUrl.trim() || !byokModel.trim() || !byokApiKey.trim()) {
      toast.error(t("assistant.byokFillRequired"))
      return
    }
    const entry: SavedByokModel = {
      id: `byok_${Date.now().toString(36)}`,
      name: byokName.trim() || byokModel.trim(),
      format: byokFormat,
      baseUrl: byokBaseUrl.trim(),
      model: byokModel.trim(),
      apiKey: byokApiKey.trim(),
    }
    await saveByokModel(entry, true)
    setByokName("")
    setByokBaseUrl("")
    setByokModel("")
    setByokApiKey("")
    setByokFormOpen(false)
    toast.success(t("common.saved"))
  }

  const activateByok = async (m: SavedByokModel) => {
    await setActiveModel({
      source: "byok",
      byokId: m.id,
      format: m.format,
      baseUrl: m.baseUrl,
      model: m.model,
      modelName: m.name,
      apiKey: m.apiKey,
      thinking: activeModel?.thinking ?? "medium",
      webSearch: activeModel?.webSearch ?? false,
    })
    toast.success(t("common.saved"))
  }

  const isByokActive = (m: SavedByokModel) =>
    activeModel?.source === "byok" &&
    (activeModel.byokId === m.id || (activeModel.baseUrl === m.baseUrl && activeModel.model === m.model))

  const handleMountAaMcp = async () => {
    if (!activeAccount || mountDeviceIds.length === 0 || mountScopes.length === 0) {
      toast.error(t("assistant.mountSelectRequired"))
      return
    }
    setMountingAa(true)
    try {
      const token = await getFreshAccessToken()
      const provisioned = await provisionBuiltInAssistantMcpToken(activeAccount.serverUrl, token, {
        scopes: mountScopes,
        deviceIds: mountDeviceIds,
      })
      const entry: AssistantMcpServerConfig = {
        id: `aa-mcp-${Date.now()}`,
        name: "Agents Anywhere /mcp",
        url: provisioned.mcpUrl,
        token: provisioned.accessToken,
        tokenExpiresAt: Date.now() + provisioned.expiresIn * 1000,
        enabled: true,
        isBuiltInAA: true,
      }
      const rest = preferences.assistantMcpServers.filter((s) => !s.isBuiltInAA)
      await updatePreferences({ assistantMcpServers: [entry, ...rest] })
      setMountOpen(false)
      toast.success(t("common.saved"))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setMountingAa(false)
    }
  }

  const handleAddExternalMcp = async () => {
    if (!extMcpName.trim() || !extMcpUrl.trim()) return
    const entry: AssistantMcpServerConfig = {
      id: `mcp-${Date.now()}`,
      name: extMcpName.trim(),
      url: extMcpUrl.trim(),
      token: extMcpToken.trim() || undefined,
      enabled: true,
    }
    await updatePreferences({
      assistantMcpServers: [...preferences.assistantMcpServers, entry],
    })
    setExtMcpName("")
    setExtMcpUrl("")
    setExtMcpToken("")
    toast.success(t("common.saved"))
  }

  const toggleMcpServer = async (id: string, enabled: boolean) => {
    await updatePreferences({
      assistantMcpServers: preferences.assistantMcpServers.map((s) => (s.id === id ? { ...s, enabled } : s)),
    })
  }

  const removeMcpServer = async (id: string) => {
    await updatePreferences({
      assistantMcpServers: preferences.assistantMcpServers.filter((s) => s.id !== id),
    })
  }

  return (
    <>
      <Group>
        <Card>
          <Row label={t("settings.orchesEnabled")} hint={t("settings.orchesEnabledDesc")}>
            <Switch
              checked={orchesEnabled}
              aria-label={t("settings.orchesEnabled")}
              onCheckedChange={(checked) => void setOrchesEnabled(Boolean(checked))}
            />
          </Row>
          {orchesEnabled && (
            <Row
              label={
                <span className="inline-flex flex-wrap items-center gap-2">
                  <span>{t("settings.orchesAssistantEnabled")}</span>
                  <Badge variant="warning">
                    {t("settings.orchesAssistantExperimental")}
                  </Badge>
                </span>
              }
              hint={t("settings.orchesAssistantEnabledDesc")}
            >
              <Switch
                checked={orchesAssistantEnabled}
                aria-label={t("settings.orchesAssistantEnabled")}
                onCheckedChange={(checked) => void setOrchesAssistantEnabled(Boolean(checked))}
              />
            </Row>
          )}
          {orchesAssistantEnabled && (
            <Row label={t("settings.assistantPrimary")} hint={t("settings.assistantPrimaryDesc")}>
              <Switch
                checked={preferences.assistantPrimary}
                aria-label={t("settings.assistantPrimary")}
                onCheckedChange={(checked) => void setAssistantPrimary(Boolean(checked))}
              />
            </Row>
          )}
        </Card>
      </Group>

      {orchesEnabled && hasDesktopCli && (
        <Group title={t("orches.settingsCliTitle")} description={t("orches.settingsCliDesc")}>
          <Card>
            <Row
              label={
                <span className="inline-flex items-center gap-2">
                  <TerminalIcon className="size-3.5 text-muted-foreground" />
                  <span>{t("orches.installCardTitle")}</span>
                </span>
              }
              hint={
                cliError && !cliStatus
                  ? `${t("orches.cliStatusFailed")} (${cliError})`
                  : cliStatus
                    ? cliStatus.installed && cliStatus.upToDate
                      ? `${t("orches.installDesktopReady")} (${cliStatus.binDir})`
                      : cliStatus.installed
                        ? `${t("orches.installDesktopUpdateNeeded")} (${cliStatus.binDir})`
                        : t("orches.installDesktopNotInstalled")
                    : t("common.loading")
              }
            >
              {cliError && !cliStatus && (
                <Button size="sm" variant="outline" onClick={() => void refreshCli()}>
                  {t("wb.retry")}
                </Button>
              )}
              <Button size="sm" variant={cliStatus?.installed && cliStatus.upToDate ? "outline" : "default"} disabled={cliBusy} onClick={() => void handleInstallCli()}>
                {cliBusy ? <LoaderCircleIcon className="size-3.5 animate-spin" /> : <DownloadIcon className="size-3.5" />}
                {cliStatus?.installed ? t("orches.updatePathBtn") : t("orches.installPathBtn")}
              </Button>
              {cliStatus?.installed && (
                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={t("orches.uninstallPathBtn")}
                  className="text-muted-foreground hover:text-destructive"
                  disabled={cliBusy}
                  onClick={() => setConfirmUninstallCli(true)}
                >
                  <Trash2Icon className="size-3.5" />
                </Button>
              )}
            </Row>
            {cliStatus?.installed &&
              (cliStatus.needsShellRestart || !cliStatus.inPath) &&
              cliStatus.pathExportLine && (
                <div className="flex flex-wrap items-center gap-2 py-2.5 text-xs">
                  <span className="text-warning">{t("orches.pathConfigLabel")}</span>
                  <code className="min-w-0 flex-1 truncate font-mono text-foreground" title={cliStatus.pathExportLine}>
                    {cliStatus.pathExportLine}
                  </code>
                  <CopyButton
                    value={cliStatus.pathExportLine}
                    copyLabel={t("orches.copyCommandAria", { cmd: cliStatus.pathExportLine })}
                    copyFailedLabel={t("orches.copyFailed")}
                  />
                </div>
              )}
            <Row
              label={
                <span className="inline-flex items-center gap-2">
                  <BookOpenIcon className="size-3.5 text-muted-foreground" />
                  <span>{t("orches.skillCardTitle")}</span>
                </span>
              }
              hint={
                cliStatus
                  ? t("orches.skillInstalledCount", {
                      count: cliStatus.skillTargets.filter((s) => s.installed).length,
                    })
                  : t("orches.skillCardDesc")
              }
            >
              <Button size="sm" variant="outline" disabled={skillBusy} onClick={() => void handleInstallSkill()}>
                {skillBusy ? <LoaderCircleIcon className="size-3.5 animate-spin" /> : <BookOpenIcon className="size-3.5" />}
                {t("orches.installSkillBtn")}
              </Button>
            </Row>
          </Card>
        </Group>
      )}

      {orchesAssistantEnabled && (
        <>
          {!activeAccount && (
            <Group>
              <Card>
                <Note>{t("assistant.offlineCloudNote")}</Note>
              </Card>
            </Group>
          )}

      {/* 1. Model Sources: Tokens Anywhere + Saved Custom BYOK Profiles */}
      {(canUseDeviceFlow || activeAccount) && (
        <Group
          title="Tokens Anywhere"
          action={
            tokensStatus?.connected ? (
              <div className="flex items-center gap-1.5">
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t("common.refresh")}
                  disabled={tokensLoading}
                  onClick={() => void refreshTokens()}
                >
                  <RefreshCwIcon className={cn("size-3.5", tokensLoading && "animate-spin")} />
                </Button>
                <Button variant="outline" size="sm" onClick={() => setDisconnectTokensOpen(true)}>
                  {t("common.disconnect")}
                </Button>
              </div>
            ) : null
          }
        >
          <Card>
            {!tokensStatus?.connected ? (
              <div className="flex flex-wrap items-center justify-between gap-3 py-3">
                <span className="text-sm text-muted-foreground">{t("assistant.tokensNotConnected")}</span>
                <Button
                  size="sm"
                  disabled={!canUseDeviceFlow && (serverTokensSites.length === 0 || !tokensStatus?.client_id)}
                  onClick={() => void handleConnectTokens()}
                >
                  <KeyRoundIcon className="size-3.5" />
                  {t("assistant.connectTokens")}
                </Button>
              </div>
            ) : (
              <>
                <button
                  type="button"
                  aria-expanded={modelsExpanded}
                  onClick={() => setModelsExpanded((v) => !v)}
                  className={cn(
                    "-mx-4 flex w-[calc(100%+2rem)] items-center justify-between gap-3 rounded-t-2xl px-4 py-3 text-left transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                    !modelsExpanded && "rounded-b-2xl"
                  )}
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span className="size-2 shrink-0 rounded-full bg-success" aria-hidden />
                    <span className="text-sm font-medium text-foreground">
                      {t("assistant.tokensConnectedShort")}
                    </span>
                    {tokensStatus.tokens_url && (
                      <span className="truncate font-mono text-xs text-muted-foreground">
                        {tokensHostLabel(tokensStatus.tokens_url)}
                      </span>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
                    <span className="tabular-nums">
                      {enabledTokensModels.length === tokensModels.length
                        ? t("assistant.tokensModelCount", { count: tokensModels.length })
                        : t("assistant.tokensModelCountEnabled", {
                            enabled: enabledTokensModels.length,
                            total: tokensModels.length,
                          })}
                    </span>
                    <ChevronDownIcon
                      className={cn(
                        "size-4 transition-transform duration-150",
                        modelsExpanded && "rotate-180"
                      )}
                    />
                  </div>
                </button>

                {modelsExpanded && (
                  <div className="py-1">
                    {tokensModels.length > 10 && (
                      <div className="relative py-2">
                        <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
                        <Input
                          value={modelSearch}
                          onChange={(e) => setModelSearch(e.target.value)}
                          placeholder={t("assistant.tokensModelsFilterPlaceholder")}
                          className="h-8 pl-8 text-xs"
                        />
                      </div>
                    )}
                    {filteredTokensModels.length === 0 ? (
                      <p className="py-3 text-xs text-muted-foreground">
                        {t("assistant.tokensModelsEmpty")}
                      </p>
                    ) : (
                      <div className="max-h-72 divide-y divide-border overflow-y-auto">
                        {filteredTokensModels.map((m) => {
                          const cfg = tokensModelConfigs[m.id]
                          const enabled = cfg?.enabled !== false
                          const thinking = cfg?.thinking ?? defaultThinkingForModel(m.id)
                          const thinkingLabel =
                            thinkingOptions.find((o) => o.value === thinking)?.label ?? thinking
                          return (
                            <div
                              key={m.id}
                              className="flex items-center justify-between gap-3 py-2.5"
                            >
                              <div className="min-w-0 flex-1">
                                <p
                                  className={cn(
                                    "truncate text-sm transition-colors",
                                    enabled ? "text-foreground" : "text-muted-foreground"
                                  )}
                                >
                                  {m.name}
                                </p>
                                <p className="truncate font-mono text-[11px] text-muted-foreground/75">
                                  {m.id}
                                </p>
                              </div>
                              <div className="flex shrink-0 items-center gap-2.5">
                                <DropdownSelect
                                  value={thinking}
                                  options={thinkingOptions}
                                  onChange={(next) =>
                                    void updateTokensModelConfig(m.id, { thinking: next })
                                  }
                                  label={`${m.name} ${t("assistant.thinkingEffort")}`}
                                  variant="ghost"
                                  size="xs"
                                  align="end"
                                  disabled={!enabled}
                                  className="text-xs text-muted-foreground hover:text-foreground"
                                >
                                  {t("assistant.tokensThinkingLabel", { level: thinkingLabel })}
                                </DropdownSelect>
                                <Switch
                                  checked={enabled}
                                  aria-label={m.name}
                                  onCheckedChange={(checked) =>
                                    void updateTokensModelConfig(m.id, { enabled: checked })
                                  }
                                />
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </div>
                )}
              </>
            )}

            {tokensError && (
              <div className="flex flex-wrap items-center justify-between gap-2 py-3 text-xs">
                <div className="flex min-w-0 items-center gap-2 text-destructive">
                  <AlertCircleIcon className="size-4 shrink-0" />
                  <span className="break-words">
                    {t("assistant.tokensErrorBanner", { message: tokensError.message })}
                  </span>
                </div>
                {tokensError.isAuthError && (canUseDeviceFlow || (tokensStatus?.tokens_url && tokensStatus?.client_id)) ? (
                  <Button
                    size="xs"
                    onClick={() => void handleConnectTokens(tokensStatus?.tokens_url || undefined)}
                  >
                    {t("assistant.tokensReconnect")}
                  </Button>
                ) : (
                  <Button variant="outline" size="xs" onClick={() => void refreshTokens()}>
                    {t("wb.retry")}
                  </Button>
                )}
              </div>
            )}
          </Card>
        </Group>
      )}

      <Group
        title={t("assistant.byokTitle")}
        description={t("assistant.byokDesc")}
        action={
          <Button variant="outline" size="sm" onClick={() => setByokFormOpen((v) => !v)}>
            {!byokFormOpen && <PlusIcon className="size-3.5" />}
            {byokFormOpen ? t("assistant.quickSetupCancel") : t("assistant.byokAddTitle")}
          </Button>
        }
      >
        <Card>
          {byokModels.length === 0 && !byokFormOpen && (
            <div className="py-3 text-xs text-muted-foreground">{t("assistant.byokEmpty")}</div>
          )}
          {byokModels.map((m) => {
            const active = isByokActive(m)
            return (
              <div key={m.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <p className="truncate text-sm font-medium text-foreground">{m.name || m.model}</p>
                    <Badge variant="secondary" className="text-[11px]">
                      {FORMAT_OPTIONS.find((f) => f.value === m.format)?.label ?? m.format}
                    </Badge>
                  </div>
                  <p className="truncate font-mono text-xs text-muted-foreground">
                    {m.model} · {m.baseUrl}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {active ? (
                    <Badge variant="default" className="gap-1">
                      <CheckIcon className="size-3" />
                      {t("assistant.byokInUse")}
                    </Badge>
                  ) : (
                    <Button variant="outline" size="xs" onClick={() => void activateByok(m)}>
                      {t("assistant.byokUse")}
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={t("common.delete")}
                    onClick={() => void deleteByokModel(m.id)}
                  >
                    <Trash2Icon className="size-3.5" />
                  </Button>
                </div>
              </div>
            )
          })}

          {byokFormOpen && (
            <form onSubmit={handleAddByok} className="space-y-3.5 py-3.5">
              <div className="grid gap-3.5 sm:grid-cols-2">
                <Field label={t("assistant.byokName")}>
                  <Input
                    value={byokName}
                    onChange={(e) => setByokName(e.target.value)}
                    placeholder={t("assistant.byokNamePlaceholder")}
                  />
                </Field>
                <Field label={t("assistant.protocol")}>
                  <DropdownSelect
                    value={byokFormat}
                    options={FORMAT_OPTIONS}
                    onChange={setByokFormat}
                    label={t("assistant.protocol")}
                  />
                </Field>
                <Field label={t("assistant.modelId")}>
                  <Input
                    value={byokModel}
                    onChange={(e) => setByokModel(e.target.value)}
                    placeholder="claude-sonnet-4-5 / gpt-4.1"
                  />
                </Field>
                <Field label={t("assistant.baseUrl")}>
                  <Input
                    value={byokBaseUrl}
                    onChange={(e) => setByokBaseUrl(e.target.value)}
                    placeholder="https://api.example.com/v1"
                  />
                </Field>
              </div>
              <Field label={t("assistant.apiKey")}>
                <PasswordInput
                  value={byokApiKey}
                  onChange={(e) => setByokApiKey(e.target.value)}
                  placeholder="sk-..."
                  showLabel={t("common.showPassword")}
                  hideLabel={t("common.hidePassword")}
                />
              </Field>
              <div className="flex items-center gap-2">
                <Button type="submit" size="sm">
                  {t("common.save")}
                </Button>
                {byokModels.length > 0 && (
                  <Button type="button" variant="ghost" size="sm" onClick={() => setByokFormOpen(false)}>
                    {t("common.cancel")}
                  </Button>
                )}
              </div>
            </form>
          )}
        </Card>
      </Group>

      {/* 2. MCP Tool Servers */}
      <Group
        title={t("assistant.mcpTitle")}
        description={t("assistant.mcpDesc")}
        action={
          activeAccount ? (
            <Button
              size="sm"
              onClick={() => {
                setMountDeviceIds(normalDevices.map((d) => d.id))
                setMountScopes(["devices:read", "sessions:read", "sessions:write"])
                setMountOpen(true)
              }}
            >
              <PlugIcon className="size-3.5" />
              {t("assistant.mountAaMcp")}
            </Button>
          ) : undefined
        }
      >
        <Card>
          {showLocalMcpRow && (
            <div className="flex flex-wrap items-center justify-between gap-3 py-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <p className="text-sm font-medium text-foreground">{localMcpDeviceName}</p>
                  <Badge variant="secondary">{t("assistant.localMcpBadge")}</Badge>
                </div>
                <p className="truncate font-mono text-xs text-muted-foreground">
                  {localMcpDeviceEnabled && desktopStatus?.mcp_url
                    ? desktopStatus.mcp_url
                    : t("assistant.localMcpDeviceDisabled")}
                </p>
              </div>
              <div className="flex items-center gap-3">
                <Switch
                  checked={localMcpOrchesEnabled}
                  disabled={localMcpBusy}
                  aria-label={localMcpDeviceName}
                  onCheckedChange={(checked) => void toggleLocalMcpInOrches(Boolean(checked))}
                />
              </div>
            </div>
          )}
          {preferences.assistantMcpServers.map((srv) => (
            <div key={srv.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <p className="text-sm font-medium text-foreground">{srv.name}</p>
                  {srv.isBuiltInAA && <Badge variant="secondary">AA /mcp</Badge>}
                </div>
                <p className="truncate font-mono text-xs text-muted-foreground">{srv.url}</p>
              </div>
              <div className="flex items-center gap-3">
                <Switch
                  checked={srv.enabled}
                  onCheckedChange={(checked) => void toggleMcpServer(srv.id, Boolean(checked))}
                />
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t("common.delete")}
                  onClick={() => void removeMcpServer(srv.id)}
                >
                  <Trash2Icon className="size-3.5" />
                </Button>
              </div>
            </div>
          ))}
          <div className="space-y-3 py-3.5">
            <p className="text-xs font-medium text-muted-foreground">{t("assistant.addExternalMcp")}</p>
            <div className="grid gap-2.5 sm:grid-cols-[1fr_2fr]">
              <Input
                value={extMcpName}
                onChange={(e) => setExtMcpName(e.target.value)}
                placeholder={t("assistant.mcpServerNamePlaceholder")}
              />
              <Input
                value={extMcpUrl}
                onChange={(e) => setExtMcpUrl(e.target.value)}
                placeholder="https://mcp.example.com/mcp"
              />
            </div>
            <PasswordInput
              value={extMcpToken}
              onChange={(e) => setExtMcpToken(e.target.value)}
              placeholder={t("assistant.mcpBearerPlaceholder")}
              showLabel={t("common.showPassword")}
              hideLabel={t("common.hidePassword")}
            />
            <Button
              variant="outline"
              size="sm"
              disabled={!extMcpName.trim() || !extMcpUrl.trim()}
              onClick={() => void handleAddExternalMcp()}
            >
              <PlusIcon className="size-3.5" />
              {t("assistant.addExternalMcp")}
            </Button>
          </div>
        </Card>
      </Group>

      {/* 3. Cloud Sync & E2EE (signed-in only; workspace file browsing now lives in the Orches side panel) */}
      {activeAccount && (
        <Group
          title={t("assistant.e2eeTitle")}
          description={t("assistant.e2eeDesc")}
          action={
            encryptionEnabled && envelope ? (
              <Badge variant="secondary" className="gap-1 tabular-nums">
                {encryptionUnlocked ? <LockOpenIcon className="size-3" /> : <LockIcon className="size-3" />}
                v{envelope.key_version} · epoch {envelope.dek_epoch}
              </Badge>
            ) : undefined
          }
        >
          <Card>
            {driveEnabled && (
              <Row label="/Orches" hint={t("assistant.openOrchesFiles")}>
                <Button
                  variant="outline"
                  size="sm"
                  render={<Link href="/drive?path=%2FOrches" onClick={onClose} />}
                  nativeButton={false}
                >
                  <CloudIcon className="size-3.5" />
                  {t("settings.openDrive")}
                  <ExternalLinkIcon className="size-3.5" />
                </Button>
              </Row>
            )}

            {!encryptionEnabled ? (
              <div className="space-y-3 py-3.5">
                <Field label={t("signIn.passwordLabel")}>
                  <PasswordInput
                    value={e2eePassword}
                    onChange={(e) => setE2eePassword(e.target.value)}
                    placeholder={t("signIn.passwordPlaceholder")}
                    showLabel={t("common.showPassword")}
                    hideLabel={t("common.hidePassword")}
                  />
                </Field>
                {e2eePassword.length > 0 && passphraseStrength === "short" && (
                  <p className="text-xs text-warning">{t("assistant.e2eeShortWarning")}</p>
                )}
                <Button
                  size="sm"
                  disabled={!e2eePassword || e2eeBusy}
                  onClick={async () => {
                    setE2eeBusy(true)
                    try {
                      await enableEncryption(e2eePassword)
                      setE2eePassword("")
                      toast.success(t("common.saved"))
                    } catch (err) {
                      toast.error(err instanceof Error ? err.message : String(err))
                    } finally {
                      setE2eeBusy(false)
                    }
                  }}
                >
                  {t("assistant.e2eeEnable")}
                </Button>
              </div>
            ) : !encryptionUnlocked ? (
              <div className="space-y-3 py-3.5">
                <p className="text-xs text-warning">{t("assistant.e2eeLockedBanner")}</p>
                <div className="flex flex-wrap gap-2">
                  <div className="min-w-48 flex-1">
                    <PasswordInput
                      value={e2eePassword}
                      onChange={(e) => setE2eePassword(e.target.value)}
                      placeholder={t("signIn.passwordPlaceholder")}
                      showLabel={t("common.showPassword")}
                      hideLabel={t("common.hidePassword")}
                    />
                  </div>
                  <Button
                    size="sm"
                    disabled={!e2eePassword || e2eeBusy}
                    onClick={async () => {
                      setE2eeBusy(true)
                      try {
                        await unlockEncryption(e2eePassword)
                        setE2eePassword("")
                        toast.success(t("common.saved"))
                      } catch (err) {
                        toast.error(err instanceof Error ? err.message : String(err))
                      } finally {
                        setE2eeBusy(false)
                      }
                    }}
                  >
                    {t("assistant.e2eeUnlock")}
                  </Button>
                  <Button variant="destructive" size="sm" onClick={() => setResetOpen(true)}>
                    {t("assistant.e2eeReset")}
                  </Button>
                </div>
              </div>
            ) : (
              <div className="space-y-3 py-3.5">
                <div className="flex flex-wrap gap-2">
                  <div className="min-w-48 flex-1">
                    <PasswordInput
                      value={newE2eePassword}
                      onChange={(e) => setNewE2eePassword(e.target.value)}
                      placeholder={t("assistant.e2eeChangePassword")}
                      showLabel={t("common.showPassword")}
                      hideLabel={t("common.hidePassword")}
                    />
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={!newE2eePassword || e2eeBusy}
                    onClick={async () => {
                      setE2eeBusy(true)
                      try {
                        await changeEncryptionPassword(newE2eePassword)
                        setNewE2eePassword("")
                        toast.success(t("common.saved"))
                      } catch (err) {
                        toast.error(err instanceof Error ? err.message : String(err))
                      } finally {
                        setE2eeBusy(false)
                      }
                    }}
                  >
                    {t("assistant.e2eeChangePassword")}
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => void lockEncryption()}>
                    {t("assistant.e2eeLock")}
                  </Button>
                  <Button variant="destructive" size="sm" onClick={() => setDisableOpen(true)}>
                    {t("common.disable")}
                  </Button>
                </div>
                {newE2eePassword.length > 0 && passphraseStrength === "short" && (
                  <p className="text-xs text-warning">{t("assistant.e2eeShortWarning")}</p>
                )}
              </div>
            )}
          </Card>
        </Group>
      )}

          {/* 4. Experimental features (docs/v3/assistant-and-files-proposal.md §7), all off by default. */}
          <Group
            title={t("settings.experimentalTitle")}
            description={t(isDesktopApp() ? "settings.experimentalDescDesktop" : "settings.experimentalDesc")}
          >
            <Card>
              <Row label={t("settings.jsExecution")} hint={t("settings.jsExecutionDesc")}>
                <Switch
                  checked={experimental.jsExecution}
                  onCheckedChange={(checked) => setExperimental({ jsExecution: Boolean(checked) })}
                />
              </Row>
              <Row
                label={t("settings.controlledMode")}
                hint={(() => {
                  const desktop = isDesktopApp()
                  const desc = t(desktop ? "settings.controlledModeDescDesktop" : "settings.controlledModeDesc")
                  return controlledMode.available
                    ? desc
                    : `${desc} ${t(desktop ? "settings.controlledModeUnavailableDesktop" : "settings.controlledModeUnavailable")}`
                })()}
              >
                <Switch
                  checked={controlledMode.available && experimental.controlledMode}
                  disabled={!controlledMode.available}
                  onCheckedChange={(checked) => setExperimental({ controlledMode: Boolean(checked) })}
                />
              </Row>
            </Card>
          </Group>
        </>
      )}

      {/* One-click mount AA /mcp Dialog */}
      <Dialog open={mountOpen} onOpenChange={setMountOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t("assistant.mountAaMcp")}</DialogTitle>
            <DialogDescription>{t("assistant.mountAaMcpDesc")}</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-2">
              <p className="text-xs font-medium text-muted-foreground">{t("devices.title")}</p>
              {normalDevices.length === 0 ? (
                <p className="text-xs text-muted-foreground">{t("devices.empty")}</p>
              ) : (
                normalDevices.map((dev) => (
                  <label key={dev.id} className="flex cursor-pointer items-center gap-2.5 text-sm">
                    <Checkbox
                      checked={mountDeviceIds.includes(dev.id)}
                      onCheckedChange={(v) =>
                        setMountDeviceIds((prev) =>
                          v ? [...new Set([...prev, dev.id])] : prev.filter((id) => id !== dev.id)
                        )
                      }
                    />
                    <span>{dev.name}</span>
                  </label>
                ))
              )}
            </div>
            <div className="space-y-2">
              <p className="text-xs font-medium text-muted-foreground">{t("assistant.scopes")}</p>
              {ALL_MCP_SCOPES.map(({ scope }) => {
                const labelKey = MCP_SCOPE_LABELS[scope]
                return (
                  <label key={scope} className="flex cursor-pointer items-center gap-2.5 text-sm">
                    <Checkbox
                      checked={mountScopes.includes(scope)}
                      onCheckedChange={(v) =>
                        setMountScopes((prev) =>
                          v ? [...new Set([...prev, scope])] : prev.filter((s) => s !== scope)
                        )
                      }
                    />
                    <span className="text-foreground">{labelKey ? t(labelKey) : scope}</span>
                    <span className="font-mono text-xs text-muted-foreground">{scope}</span>
                  </label>
                )
              })}
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setMountOpen(false)}>
              {t("common.cancel")}
            </Button>
            <Button disabled={mountingAa} onClick={() => void handleMountAaMcp()}>
              {mountingAa ? t("common.loading") : t("common.confirm")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <TokensConnectDialog
        open={connectTokensOpen}
        onOpenChange={setConnectTokensOpen}
        returnTo="/orches?settings=orches"
      />

      <ConfirmDialog
        open={confirmUninstallCli}
        onOpenChange={(next) => {
          if (!cliBusy) setConfirmUninstallCli(next)
        }}
        title={t("orches.uninstallConfirmTitle")}
        description={t("orches.uninstallConfirmDesc")}
        confirmLabel={t("orches.uninstallPathBtn")}
        cancelLabel={t("common.cancel")}
        destructive
        pending={cliBusy}
        onConfirm={() => void handleUninstallCli()}
      />

      <ConfirmDialog
        open={disconnectTokensOpen}
        onOpenChange={(next) => {
          if (!confirmBusy) setDisconnectTokensOpen(next)
        }}
        title={t("common.disconnect")}
        description={t("assistant.tokensSharedNote")}
        confirmLabel={t("common.disconnect")}
        cancelLabel={t("common.cancel")}
        destructive
        pending={confirmBusy}
        onConfirm={async () => {
          setConfirmBusy(true)
          try {
            await disconnectTokens()
            setDisconnectTokensOpen(false)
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
        onOpenChange={(next) => {
          if (!confirmBusy) setResetOpen(next)
        }}
        title={t("assistant.e2eeReset")}
        description={t("assistant.e2eeResetConfirm")}
        confirmLabel={t("common.confirm")}
        cancelLabel={t("common.cancel")}
        destructive
        pending={confirmBusy}
        onConfirm={async () => {
          setConfirmBusy(true)
          try {
            await resetEncryption(resetNewPassword || undefined)
            setResetNewPassword("")
            setResetOpen(false)
            toast.success(t("common.saved"))
          } catch (err) {
            toast.error(err instanceof Error ? err.message : String(err))
          } finally {
            setConfirmBusy(false)
          }
        }}
      >
        <div className="py-2">
          <Field label={t("assistant.optionalNewPassword")}>
            <PasswordInput
              value={resetNewPassword}
              onChange={(e) => setResetNewPassword(e.target.value)}
              placeholder={t("signIn.passwordPlaceholder")}
              showLabel={t("common.showPassword")}
              hideLabel={t("common.hidePassword")}
            />
          </Field>
        </div>
      </ConfirmDialog>

      <ConfirmDialog
        open={disableOpen}
        onOpenChange={(next) => {
          if (!confirmBusy) setDisableOpen(next)
        }}
        title={t("common.disable")}
        description={t("assistant.e2eeResetConfirm")}
        confirmLabel={t("common.disable")}
        cancelLabel={t("common.cancel")}
        destructive
        pending={confirmBusy}
        onConfirm={async () => {
          setConfirmBusy(true)
          try {
            await disableEncryption(true)
            setDisableOpen(false)
            toast.success(t("common.saved"))
          } catch (err) {
            toast.error(err instanceof Error ? err.message : String(err))
          } finally {
            setConfirmBusy(false)
          }
        }}
      />
    </>
  )
}
