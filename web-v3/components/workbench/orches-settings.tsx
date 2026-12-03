"use client"

// Orches configuration inside Settings › Orches (`settings-dialog.tsx`):
// - Always available (online & offline Desktop): Local BYOK model + Thinking/WebSearch + External MCP + Local /workspace VFS.
// - Online with cloud account: Tokens Anywhere OAuth + One-click AA `/mcp` mount + Cloud Sync E2EE Password + Drive link.
import Link from "next/link"
import { useMemo, useState } from "react"
import {
  CloudIcon,
  ExternalLinkIcon,
  FilePlus2Icon,
  FileTextIcon,
  KeyRoundIcon,
  LockIcon,
  LockOpenIcon,
  PlugIcon,
  PlusIcon,
  SaveIcon,
  Trash2Icon,
} from "lucide-react"
import { toast } from "sonner"

import { PasswordInput } from "@/components/auth/password-input"
import { ConfirmDialog } from "@/components/console/confirm-dialog"
import { formatBytes } from "@/components/conversation/text"
import { DropdownSelect } from "@/components/dropdown-select"
import { Field } from "@/components/field"
import { useI18n } from "@/components/i18n-provider"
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
import { Textarea } from "@/components/ui/textarea"
import { Card, Group, Note, Row } from "@/components/workbench/settings-parts"
import { provisionBuiltInAssistantMcpToken } from "@/lib/api/control-http"
import { assessPassphraseStrength } from "@/lib/assistant/crypto"
import { startTokensConnect, type ModelFormat } from "@/lib/assistant/tokens"
import { useAssistant } from "@/lib/state/assistant-context"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { AssistantMcpServerConfig } from "@/lib/storage/idb"
import type { McpScope } from "@/lib/types/v3"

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

export function OrchesSettings({ onClose }: { onClose: () => void }) {
  const { t } = useI18n()
  const {
    activeAccount,
    devices,
    preferences,
    getFreshAccessToken,
    updatePreferences,
  } = useWorkbench()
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
    disconnectTokens,
    activeModel,
    setActiveModel,
    vfsFiles,
    writeVfsFile,
    readVfsFile,
    deleteVfsFile,
  } = useAssistant()

  const thinkingOptions = useMemo(
    () =>
      [
        { value: "off", label: t("assistant.thinkingOff") },
        { value: "minimal", label: t("assistant.thinkingMinimal") },
        { value: "low", label: t("assistant.thinkingLow") },
        { value: "medium", label: t("assistant.thinkingMedium") },
        { value: "high", label: t("assistant.thinkingHigh") },
      ] as const,
    [t]
  )

  // Local BYOK form state
  const [byokFormat, setByokFormat] = useState<ModelFormat>(
    activeModel?.source === "byok" ? activeModel.format : "openai-completions"
  )
  const [byokBaseUrl, setByokBaseUrl] = useState(
    activeModel?.source === "byok" ? activeModel.baseUrl : ""
  )
  const [byokModel, setByokModel] = useState(
    activeModel?.source === "byok" ? activeModel.model : ""
  )
  const [byokApiKey, setByokApiKey] = useState(
    activeModel?.source === "byok" ? (activeModel.apiKey ?? "") : ""
  )
  const [disconnectTokensOpen, setDisconnectTokensOpen] = useState(false)

  // MCP Mount Dialog & External MCP
  const normalDevices = useMemo(() => devices.filter((d) => d.mode_hint !== "encrypted"), [devices])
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

  // Offline local VFS quick editor
  const [selectedVfsPath, setSelectedVfsPath] = useState<string | null>(null)
  const [vfsContent, setVfsContent] = useState("")
  const [newVfsPath, setNewVfsPath] = useState("")
  const [savingVfs, setSavingVfs] = useState(false)

  const passphraseStrength = useMemo(
    () => assessPassphraseStrength(e2eePassword || newE2eePassword),
    [e2eePassword, newE2eePassword]
  )

  const tokenModelOptions = useMemo(
    () => tokensModels.map((m) => ({ value: m.id, label: `${m.name} (${m.format})` })),
    [tokensModels]
  )

  const handleConnectTokens = async () => {
    if (!tokensStatus?.tokens_url || !tokensStatus?.client_id) {
      toast.error(t("assistant.tokensNotConfigured"))
      return
    }
    try {
      const url = await startTokensConnect({
        tokensUrl: tokensStatus.tokens_url,
        clientId: tokensStatus.client_id,
        returnTo: "/orches?settings=orches",
      })
      window.location.assign(url)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleSaveByok = async () => {
    if (!byokBaseUrl.trim() || !byokModel.trim() || !byokApiKey.trim()) {
      toast.error(t("assistant.byokFillRequired"))
      return
    }
    await setActiveModel({
      source: "byok",
      format: byokFormat,
      baseUrl: byokBaseUrl.trim().replace(/\/+$/, ""),
      model: byokModel.trim(),
      modelName: byokModel.trim(),
      apiKey: byokApiKey.trim(),
      thinking: activeModel?.thinking ?? "medium",
      webSearch: activeModel?.webSearch ?? false,
    })
    toast.success(t("common.saved"))
  }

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

  const openVfsFile = async (path: string) => {
    try {
      const content = await readVfsFile(path)
      setSelectedVfsPath(path)
      setVfsContent(content)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const handleSaveVfs = async () => {
    const target = selectedVfsPath || newVfsPath.trim()
    if (!target) return
    setSavingVfs(true)
    try {
      const saved = await writeVfsFile(target, vfsContent)
      setSelectedVfsPath(saved.path)
      setNewVfsPath("")
      toast.success(t("common.saved"))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSavingVfs(false)
    }
  }

  return (
    <>
      {!activeAccount && (
        <Group>
          <Card>
            <Note>{t("assistant.offlineCloudNote")}</Note>
          </Card>
        </Group>
      )}

      {/* Tokens Anywhere (cloud only) */}
      {activeAccount && (
        <Group
          title="Tokens Anywhere"
          description={t("assistant.tokensSharedNote")}
          action={
            tokensStatus?.connected ? (
              <Button variant="outline" size="sm" onClick={() => setDisconnectTokensOpen(true)}>
                {t("common.disconnect")}
              </Button>
            ) : (
              <Button
                size="sm"
                disabled={!tokensStatus?.tokens_url || !tokensStatus?.client_id}
                onClick={() => void handleConnectTokens()}
              >
                <KeyRoundIcon className="size-3.5" />
                {t("assistant.connectTokens")}
              </Button>
            )
          }
        >
          {tokensStatus?.connected && (
            <Card>
              <div className="space-y-4 py-3.5">
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <Badge variant="default">{t("assistant.tokensConnected")}</Badge>
                  {tokensStatus.prefix && <span className="font-mono">{tokensStatus.prefix}…</span>}
                </div>
                {tokenModelOptions.length > 0 && (
                  <div className="grid gap-4 sm:grid-cols-2">
                    <Field label={t("assistant.model")}>
                      <DropdownSelect
                        value={activeModel?.model ?? tokenModelOptions[0]!.value}
                        options={tokenModelOptions}
                        label={t("assistant.model")}
                        onChange={(id) => {
                          const picked = tokensModels.find((m) => m.id === id)
                          if (!picked) return
                          void setActiveModel({
                            source: "tokens",
                            format: picked.format,
                            baseUrl: picked.baseUrl,
                            model: picked.id,
                            modelName: picked.name,
                            thinking: activeModel?.thinking ?? "medium",
                            webSearch: activeModel?.webSearch ?? false,
                          })
                          toast.success(t("common.saved"))
                        }}
                      />
                    </Field>
                    <Field label={t("assistant.thinkingEffort")}>
                      <DropdownSelect
                        value={activeModel?.thinking ?? "medium"}
                        options={thinkingOptions}
                        label={t("assistant.thinkingEffort")}
                        onChange={(level) => {
                          if (!activeModel) return
                          void setActiveModel({ ...activeModel, thinking: level })
                        }}
                      />
                    </Field>
                  </div>
                )}
                {activeModel && (
                  <Row label={t("assistant.webSearch")}>
                    <Switch
                      checked={Boolean(activeModel.webSearch)}
                      onCheckedChange={(checked) =>
                        void setActiveModel({ ...activeModel, webSearch: Boolean(checked) })
                      }
                    />
                  </Row>
                )}
              </div>
            </Card>
          )}
        </Group>
      )}

      {/* Local BYOK Model (works online & offline) */}
      <Group title={t("assistant.byokTitle")} description={t("assistant.byokDesc")}>
        <Card>
          <div className="space-y-4 py-3.5">
            <div className="grid gap-4 sm:grid-cols-2">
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
              <Field label={t("assistant.apiKey")}>
                <PasswordInput
                  value={byokApiKey}
                  onChange={(e) => setByokApiKey(e.target.value)}
                  placeholder="sk-..."
                  showLabel={t("common.showPassword")}
                  hideLabel={t("common.hidePassword")}
                />
              </Field>
            </div>
            {activeModel?.source === "byok" && (
              <div className="grid gap-4 border-t border-border pt-3 sm:grid-cols-2">
                <Field label={t("assistant.thinkingEffort")}>
                  <DropdownSelect
                    value={activeModel.thinking ?? "medium"}
                    options={thinkingOptions}
                    label={t("assistant.thinkingEffort")}
                    onChange={(level) => void setActiveModel({ ...activeModel, thinking: level })}
                  />
                </Field>
                <div className="flex items-end pb-1">
                  <div className="flex w-full items-center justify-between gap-3">
                    <span className="text-sm text-foreground">{t("assistant.webSearch")}</span>
                    <Switch
                      checked={Boolean(activeModel.webSearch)}
                      onCheckedChange={(checked) =>
                        void setActiveModel({ ...activeModel, webSearch: Boolean(checked) })
                      }
                    />
                  </div>
                </div>
              </div>
            )}
            <Button variant="outline" size="sm" onClick={() => void handleSaveByok()}>
              {t("common.save")}
            </Button>
          </div>
        </Card>
      </Group>

      {/* MCP Tool Servers */}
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
                <Button variant="ghost" size="icon-xs" aria-label={t("common.delete")} onClick={() => void removeMcpServer(srv.id)}>
                  <Trash2Icon className="size-3.5" />
                </Button>
              </div>
            </div>
          ))}
          <div className="space-y-3 py-3.5">
            <p className="text-xs font-medium text-muted-foreground">{t("assistant.addExternalMcp")}</p>
            <div className="grid gap-2.5 sm:grid-cols-3">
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
              <PasswordInput
                value={extMcpToken}
                onChange={(e) => setExtMcpToken(e.target.value)}
                placeholder={t("assistant.mcpBearerPlaceholder")}
                showLabel={t("common.showPassword")}
                hideLabel={t("common.hidePassword")}
              />
            </div>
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

      {/* Workspace Files: Drive link when online, local /workspace manager when offline */}
      {activeAccount ? (
        <Group title={t("assistant.tabVfs")}>
          <Card>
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
          </Card>
        </Group>
      ) : (
        <Group title={t("assistant.localVfsTitle")} description={t("assistant.localVfsDesc")}>
          <Card>
            <div className="space-y-3 py-3.5">
              <div className="flex gap-2">
                <Input
                  value={newVfsPath}
                  onChange={(e) => setNewVfsPath(e.target.value)}
                  placeholder="/workspace/notes.md"
                  className="font-mono text-xs"
                />
                <Button
                  variant="outline"
                  size="icon-sm"
                  aria-label={t("assistant.vfsNewFile")}
                  onClick={() => {
                    if (!newVfsPath.trim()) return
                    setSelectedVfsPath(newVfsPath.trim())
                    setVfsContent("")
                  }}
                >
                  <FilePlus2Icon className="size-4" />
                </Button>
              </div>
              {vfsFiles.length > 0 && (
                <div className="divide-y divide-border rounded-xl bg-background px-3">
                  {vfsFiles.map((f) => (
                    <div key={f.path} className="flex items-center justify-between gap-2 py-2">
                      <button
                        type="button"
                        className="flex min-w-0 flex-1 items-center gap-2 text-left"
                        onClick={() => void openVfsFile(f.path)}
                      >
                        <FileTextIcon className="size-3.5 shrink-0 text-muted-foreground" />
                        <span className="truncate font-mono text-xs text-foreground">{f.path}</span>
                        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                          {formatBytes(f.size)}
                        </span>
                      </button>
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label={t("common.delete")}
                        onClick={() => {
                          void deleteVfsFile(f.path)
                          if (selectedVfsPath === f.path) {
                            setSelectedVfsPath(null)
                            setVfsContent("")
                          }
                        }}
                      >
                        <Trash2Icon className="size-3.5" />
                      </Button>
                    </div>
                  ))}
                </div>
              )}
              {(selectedVfsPath || newVfsPath.trim()) && (
                <div className="space-y-2 pt-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-mono text-xs text-muted-foreground">
                      {selectedVfsPath || newVfsPath}
                    </span>
                    <Button size="xs" disabled={savingVfs} onClick={() => void handleSaveVfs()}>
                      <SaveIcon className="size-3.5" />
                      {savingVfs ? t("common.saving") : t("common.save")}
                    </Button>
                  </div>
                  <Textarea
                    rows={6}
                    className="font-mono text-xs leading-relaxed"
                    value={vfsContent}
                    onChange={(e) => setVfsContent(e.target.value)}
                    placeholder={t("assistant.vfsPlaceholder")}
                  />
                </div>
              )}
            </div>
          </Card>
        </Group>
      )}

      {/* Any-Password Cloud E2EE (cloud only) */}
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
              {ALL_MCP_SCOPES.map(({ scope }) => (
                <label key={scope} className="flex cursor-pointer items-center gap-2.5 text-xs">
                  <Checkbox
                    checked={mountScopes.includes(scope)}
                    onCheckedChange={(v) =>
                      setMountScopes((prev) =>
                        v ? [...new Set([...prev, scope])] : prev.filter((s) => s !== scope)
                      )
                    }
                  />
                  <span className="font-mono">{scope}</span>
                </label>
              ))}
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

      <ConfirmDialog
        open={disconnectTokensOpen}
        onOpenChange={setDisconnectTokensOpen}
        title={t("common.disconnect")}
        description={t("assistant.tokensSharedNote")}
        confirmLabel={t("common.disconnect")}
        cancelLabel={t("common.cancel")}
        destructive
        onConfirm={async () => {
          await disconnectTokens()
          setDisconnectTokensOpen(false)
          toast.success(t("common.saved"))
        }}
      />

      <ConfirmDialog
        open={resetOpen}
        onOpenChange={setResetOpen}
        title={t("assistant.e2eeReset")}
        description={t("assistant.e2eeResetConfirm")}
        confirmLabel={t("common.confirm")}
        cancelLabel={t("common.cancel")}
        destructive
        onConfirm={async () => {
          await resetEncryption(resetNewPassword || undefined)
          setResetNewPassword("")
          setResetOpen(false)
          toast.success(t("common.saved"))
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
        onOpenChange={setDisableOpen}
        title={t("common.disable")}
        description={t("assistant.e2eeResetConfirm")}
        confirmLabel={t("common.disable")}
        cancelLabel={t("common.cancel")}
        destructive
        onConfirm={async () => {
          await disableEncryption(true)
          setDisableOpen(false)
          toast.success(t("common.saved"))
        }}
      />
    </>
  )
}
