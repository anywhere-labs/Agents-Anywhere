"use client"

// Settings › 模型供应商:
//   1. Account-level local-first model provider library (offline IndexedDB + OS keychain sealing on Desktop,
//      3-way fingerprint + tombstone sync when signed in, explicit batch push to any online device's agents).
//   2. Shared account PIN/password E2EE controls (couples directly with Orches conversations & Cloud Drive VFS).

import { useCallback, useEffect, useMemo, useState } from "react"
import {
  CheckCircle2Icon,
  CloudIcon,
  CloudOffIcon,
  LaptopIcon,
  LoaderCircleIcon,
  LockIcon,
  LockOpenIcon,
  PencilIcon,
  RefreshCwIcon,
  SendIcon,
  Trash2Icon,
} from "lucide-react"
import { toast } from "sonner"

import { PasswordInput } from "@/components/auth/password-input"
import { ConfirmDialog } from "@/components/console/confirm-dialog"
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
import { Skeleton } from "@/components/ui/skeleton"
import { Textarea } from "@/components/ui/textarea"
import { AgentIcon } from "@/components/workbench/agent-icon"
import {
  fallbackProviderCapabilities,
  formatExtraModels,
  formatLabelKey,
  formatProviderSummary,
  parseProviderModels,
  shortFormatLabel,
} from "@/components/workbench/agent-models"
import { Card, Group } from "@/components/workbench/settings-parts"
import { assessPassphraseStrength } from "@/lib/assistant/crypto"
import {
  applyAccountProviderToDevice,
  type AccountProviderInput,
} from "@/lib/providers/sync"
import { useAssistant } from "@/lib/state/assistant-context"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { LocalAccountProvider } from "@/lib/storage/idb"
import type { AgentEntry, DeviceRecord, ProviderApiFormat } from "@/lib/types/v3"
import { isGatewayUrl } from "@/lib/workbench/agents"
import { cn } from "@/lib/utils"

const ALL_API_FORMATS: readonly ProviderApiFormat[] = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
]

type EditingAccountProvider = { provider: LocalAccountProvider | null } | null

export function AccountProvidersSettings() {
  const { t } = useI18n()
  const { activeAccount, devices, desktopState, tunnelManager } = useWorkbench()
  const {
    accountProviders,
    providersHydrated,
    lockedCloudProvidersCount,
    providersSyncing,
    providersSyncError,
    saveAccountProvider,
    deleteAccountProvider,
    syncProvidersNow,
    encryptionEnabled,
    envelope,
    encryptionUnlocked,
    enableEncryption,
    unlockEncryption,
    lockEncryption,
    changeEncryptionPassword,
    resetEncryption,
    disableEncryption,
  } = useAssistant()

  const [editing, setEditing] = useState<EditingAccountProvider>(null)
  const [removing, setRemoving] = useState<LocalAccountProvider | null>(null)
  const [removingBusy, setRemovingBusy] = useState(false)
  const [applying, setApplying] = useState<LocalAccountProvider | null>(null)

  // Shared account encryption controls
  const [e2eePassword, setE2eePassword] = useState("")
  const [newE2eePassword, setNewE2eePassword] = useState("")
  const [e2eeBusy, setE2eeBusy] = useState(false)
  const [resetOpen, setResetOpen] = useState(false)
  const [disableOpen, setDisableOpen] = useState(false)

  const onlineDevices = useMemo(
    () => devices.filter((d) => d.presence === "online"),
    [devices]
  )

  const localMachineId = desktopState?.status?.device_id ?? desktopState?.localConnection?.deviceId ?? null

  const passphraseStrength = assessPassphraseStrength(
    encryptionEnabled && encryptionUnlocked ? newE2eePassword : e2eePassword
  )

  const syncStatusBadge = !activeAccount ? (
    <Badge variant="secondary" className="gap-1 font-normal text-muted-foreground">
      <CloudOffIcon className="size-3" />
      {t("providers.syncBadgeLocal")}
    </Badge>
  ) : encryptionEnabled && !encryptionUnlocked ? (
    <Badge variant="warning" className="gap-1 font-normal">
      <LockIcon className="size-3" />
      {t("providers.syncBadgeLocked")}
    </Badge>
  ) : encryptionEnabled ? (
    <Badge variant="secondary" className="gap-1 font-normal text-muted-foreground">
      <LockOpenIcon className="size-3" />
      {t("providers.syncBadgeEncrypted")}
    </Badge>
  ) : (
    <Badge variant="secondary" className="gap-1 font-normal text-muted-foreground">
      <CloudIcon className="size-3" />
      {t("providers.syncBadgeSynced")}
    </Badge>
  )

  const handleConfirmDelete = async () => {
    if (!removing) return
    setRemovingBusy(true)
    try {
      await deleteAccountProvider(removing.id)
      setRemoving(null)
      toast.success(t("common.saved"))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setRemovingBusy(false)
    }
  }

  return (
    <div className="flex flex-col gap-6">
      {/* 1. Local-first account provider library */}
      <Group
        title={t("providers.poolTitle")}
        description={t("providers.poolDesc")}
        action={
          <div className="flex shrink-0 items-center gap-1.5">
            {syncStatusBadge}
            {activeAccount && (
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label={t("common.refresh")}
                disabled={providersSyncing}
                onClick={() => void syncProvidersNow()}
              >
                <RefreshCwIcon className={cn("size-3.5", providersSyncing && "animate-spin")} />
              </Button>
            )}
            <Button variant="ghost" size="xs" onClick={() => setEditing({ provider: null })}>
              {t("models.add")}
            </Button>
          </div>
        }
      >
        <Card>
          {providersSyncError && (
            <div role="alert" className="flex flex-wrap items-center justify-between gap-2 py-3 text-sm">
              <span className="min-w-0 flex-1 break-words text-destructive">
                {t("providers.syncFailed", { error: providersSyncError })}
              </span>
              <Button variant="outline" size="xs" disabled={providersSyncing} onClick={() => void syncProvidersNow()}>
                {t("wb.retry")}
              </Button>
            </div>
          )}

          {activeAccount && encryptionEnabled && !encryptionUnlocked && (
            <div className="flex flex-col gap-2.5 py-3.5">
              <p className="text-xs text-warning">
                {lockedCloudProvidersCount > 0
                  ? t("providers.lockedNotice", { count: lockedCloudProvidersCount })
                  : t("providers.lockedNoticeZero")}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <div className="min-w-44 flex-1">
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
                  {e2eeBusy && <LoaderCircleIcon data-icon="inline-start" className="animate-spin" />}
                  {t("providers.unlockAction")}
                </Button>
              </div>
            </div>
          )}

          {!providersHydrated ? (
            <div role="status" aria-busy="true" className="divide-y divide-border">
              <span className="sr-only">{t("common.loading")}</span>
              <div aria-hidden="true" className="flex flex-col gap-1.5 py-3">
                <Skeleton className="h-4 w-36 rounded-full bg-foreground/10" />
                <Skeleton className="h-3 w-52 rounded-full bg-foreground/10" />
              </div>
            </div>
          ) : accountProviders.length === 0 ? (
            <p className="py-3.5 text-sm text-muted-foreground">{t("providers.poolEmpty")}</p>
          ) : (
            <div className="divide-y divide-border">
              {accountProviders.map((provider) => {
                const summary = formatProviderSummary({
                  base_url: provider.baseUrl,
                  model: provider.model,
                  models: provider.models,
                })
                const pendingSync = Boolean(activeAccount && provider.syncedHash !== provider.hash)
                return (
                  <div key={provider.id} className="flex flex-wrap items-center gap-3 py-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="truncate text-sm font-medium text-foreground">{provider.name}</span>
                        <Badge variant="secondary" className="h-4.5 px-1.5 text-[10px] font-normal text-muted-foreground">
                          {shortFormatLabel(provider.apiFormat)}
                        </Badge>
                        {pendingSync && (
                          <Badge variant="outline" className="h-4.5 px-1.5 text-[10px] font-normal text-muted-foreground">
                            {t("providers.syncBadgePending")}
                          </Badge>
                        )}
                      </div>
                      {summary && <p className="mt-0.5 truncate text-xs text-muted-foreground">{summary}</p>}
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        variant="outline"
                        size="xs"
                        disabled={onlineDevices.length === 0}
                        onClick={() => setApplying(provider)}
                      >
                        <SendIcon data-icon="inline-start" />
                        {t("providers.applyAction")}
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label={t("models.edit", { name: provider.name })}
                        onClick={() => setEditing({ provider })}
                      >
                        <PencilIcon className="size-3.5" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label={t("models.remove", { name: provider.name })}
                        onClick={() => setRemoving(provider)}
                      >
                        <Trash2Icon className="size-3.5" />
                      </Button>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </Card>
      </Group>

      {/* 2. Shared account PIN/password E2EE controls (signed-in only) */}
      {activeAccount && (
        <Group
          title={t("providers.e2eeTitle")}
          description={t("providers.e2eeDesc")}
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
              <div className="flex flex-col gap-3 py-3.5">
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
                <div>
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
                    {e2eeBusy && <LoaderCircleIcon data-icon="inline-start" className="animate-spin" />}
                    {t("assistant.e2eeEnable")}
                  </Button>
                </div>
              </div>
            ) : !encryptionUnlocked ? (
              <div className="flex flex-wrap items-center justify-between gap-2 py-3.5">
                <p className="text-xs text-muted-foreground">{t("assistant.e2eeLockedBanner")}</p>
                <Button variant="destructive" size="sm" onClick={() => setResetOpen(true)}>
                  {t("assistant.e2eeReset")}
                </Button>
              </div>
            ) : (
              <div className="flex flex-col gap-3 py-3.5">
                <div className="flex flex-wrap items-center gap-2">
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

      {/* Dialogs */}
      <AccountProviderDialog
        key={editing ? (editing.provider?.id ?? "new") : "closed"}
        editing={editing}
        onClose={() => setEditing(null)}
        save={async (input) => {
          const saved = await saveAccountProvider(input)
          if (saved) {
            setEditing(null)
            toast.success(t("common.saved"))
          }
          return saved
        }}
      />

      <ApplyProviderDialog
        key={applying ? applying.id : "closed"}
        provider={applying}
        onlineDevices={onlineDevices}
        preferredDeviceId={localMachineId}
        tunnelManager={tunnelManager}
        onClose={() => setApplying(null)}
      />

      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(open) => {
          if (!open && !removingBusy) setRemoving(null)
        }}
        title={t("providers.deleteTitle", { name: removing?.name ?? "" })}
        description={t("providers.deleteDesc")}
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        destructive
        pending={removingBusy}
        onConfirm={() => void handleConfirmDelete()}
      />

      <ConfirmDialog
        open={resetOpen}
        onOpenChange={(open) => {
          if (!open && !e2eeBusy) setResetOpen(false)
        }}
        title={t("assistant.e2eeReset")}
        description={t("providers.e2eeResetConfirm")}
        confirmLabel={t("assistant.e2eeReset")}
        cancelLabel={t("common.cancel")}
        destructive
        pending={e2eeBusy}
        onConfirm={async () => {
          setE2eeBusy(true)
          try {
            await resetEncryption()
            setResetOpen(false)
            toast.success(t("common.saved"))
          } catch (err) {
            toast.error(err instanceof Error ? err.message : String(err))
          } finally {
            setE2eeBusy(false)
          }
        }}
      />

      <ConfirmDialog
        open={disableOpen}
        onOpenChange={(open) => {
          if (!open && !e2eeBusy) setDisableOpen(false)
        }}
        title={t("common.disable")}
        description={t("providers.e2eeDisableConfirm")}
        confirmLabel={t("common.disable")}
        cancelLabel={t("common.cancel")}
        destructive
        pending={e2eeBusy}
        onConfirm={async () => {
          setE2eeBusy(true)
          try {
            await disableEncryption(true)
            setDisableOpen(false)
            toast.success(t("common.saved"))
          } catch (err) {
            toast.error(err instanceof Error ? err.message : String(err))
          } finally {
            setE2eeBusy(false)
          }
        }}
      />
    </div>
  )
}

export function AccountProviderForm({
  provider,
  onClose,
  save,
}: {
  provider: LocalAccountProvider | null
  onClose: () => void
  save: (input: AccountProviderInput) => Promise<unknown>
}) {
  const { t } = useI18n()
  const [form, setForm] = useState({
    name: provider?.name ?? "",
    apiFormat: provider?.apiFormat ?? ("openai-completions" as ProviderApiFormat),
    url: provider?.baseUrl ?? "",
    key: "",
    model: provider?.model ?? "",
    extraModels: formatExtraModels(
      provider ? { model: provider.model, models: provider.models } : null
    ),
  })
  const [touched, setTouched] = useState<{ name?: boolean; url?: boolean; key?: boolean }>({})
  const [submitted, setSubmitted] = useState(false)
  const [saving, setSaving] = useState(false)

  const url = form.url.trim()
  const nameError = !form.name.trim() ? t("models.nameRequired") : undefined
  const urlError = !isGatewayUrl(url) ? t("gateway.urlInvalid") : undefined
  const keyError = !provider && !form.key.trim() ? t("gateway.keyRequired") : undefined

  const shownNameError = submitted || touched.name ? nameError : undefined
  const shownUrlError = submitted || touched.url ? urlError : undefined
  const shownKeyError = submitted || touched.key ? keyError : undefined

  const submit = async () => {
    setSubmitted(true)
    const firstInvalidId = nameError
      ? "acct-provider-name"
      : urlError
        ? "acct-provider-url"
        : keyError
          ? "acct-provider-key"
          : null
    if (firstInvalidId) {
      document.getElementById(firstInvalidId)?.focus()
      return
    }
    setSaving(true)
    const primaryModel = form.model.trim()
    await save({
      ...(provider ? { id: provider.id } : {}),
      name: form.name.trim(),
      baseUrl: url,
      apiFormat: form.apiFormat,
      apiKey: form.key.trim() || provider?.apiKey || "",
      ...(primaryModel ? { model: primaryModel } : {}),
      models: parseProviderModels(primaryModel, form.extraModels),
    })
    setSaving(false)
  }

  return (
    <form
      className="flex flex-col gap-4"
      noValidate
      onSubmit={(e) => {
        e.preventDefault()
        void submit()
      }}
    >
      <Field htmlFor="acct-provider-name" label={t("models.name")} error={shownNameError}>
        <Input
          id="acct-provider-name"
          value={form.name}
          onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
          onBlur={() => setTouched((prev) => ({ ...prev, name: true }))}
          aria-invalid={Boolean(shownNameError)}
          maxLength={120}
          required
          autoComplete="off"
          autoFocus
        />
      </Field>

      <Field htmlFor="acct-provider-format" label={t("models.apiFormat")}>
        <DropdownSelect
          id="acct-provider-format"
          value={form.apiFormat}
          label={t("models.apiFormat")}
          size="default"
          className="w-full justify-between border-input bg-input/30 font-normal"
          contentClassName="min-w-52"
          options={ALL_API_FORMATS.map((fmt) => ({
            value: fmt,
            label: t(formatLabelKey(fmt)),
          }))}
          onChange={(next) => setForm((f) => ({ ...f, apiFormat: next }))}
        />
      </Field>

      <Field htmlFor="acct-provider-url" label={t("gateway.url")} error={shownUrlError}>
        <Input
          id="acct-provider-url"
          type="url"
          value={form.url}
          onChange={(e) => setForm((f) => ({ ...f, url: e.target.value }))}
          onBlur={() => setTouched((prev) => ({ ...prev, url: true }))}
          aria-invalid={Boolean(shownUrlError)}
          placeholder="https://api.example.com/v1"
          className="font-mono text-sm"
          required
          spellCheck={false}
          autoComplete="off"
        />
      </Field>

      <Field
        htmlFor="acct-provider-key"
        label={t("models.apiKey")}
        hint={provider?.apiKey ? t("providers.keyHintEdit") : undefined}
        error={shownKeyError}
      >
        <PasswordInput
          id="acct-provider-key"
          value={form.key}
          onChange={(e) => setForm((f) => ({ ...f, key: e.target.value }))}
          onBlur={() => setTouched((prev) => ({ ...prev, key: true }))}
          aria-invalid={Boolean(shownKeyError)}
          placeholder={provider?.apiKey ? t("gateway.keySaved") : undefined}
          className="font-mono text-sm"
          required={!provider}
          autoComplete="new-password"
          showLabel={t("common.showPassword")}
          hideLabel={t("common.hidePassword")}
        />
      </Field>

      <Field htmlFor="acct-provider-model" label={t("gateway.modelOptional")}>
        <Input
          id="acct-provider-model"
          value={form.model}
          onChange={(e) => setForm((f) => ({ ...f, model: e.target.value }))}
          className="font-mono text-sm"
          spellCheck={false}
          autoComplete="off"
        />
      </Field>

      <Field
        htmlFor="acct-provider-extra-models"
        label={t("models.extraModels")}
        hint={t("models.extraModelsHint")}
      >
        <Textarea
          id="acct-provider-extra-models"
          value={form.extraModels}
          onChange={(e) => setForm((f) => ({ ...f, extraModels: e.target.value }))}
          placeholder={t("models.extraModelsPlaceholder")}
          className="min-h-16 max-h-32 font-mono text-sm"
          spellCheck={false}
        />
      </Field>

      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onClose}>
          {t("common.cancel")}
        </Button>
        <Button type="submit" disabled={saving}>
          {saving && <LoaderCircleIcon data-icon="inline-start" className="animate-spin" />}
          {t("common.save")}
        </Button>
      </DialogFooter>
    </form>
  )
}

function AccountProviderDialog({
  editing,
  onClose,
  save,
}: {
  editing: EditingAccountProvider
  onClose: () => void
  save: (input: AccountProviderInput) => Promise<unknown>
}) {
  const { t } = useI18n()
  const provider = editing?.provider ?? null
  return (
    <Dialog open={editing !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent scrollable className="max-h-[85dvh] sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{provider ? t("models.editTitle") : t("models.addTitle")}</DialogTitle>
          <DialogDescription className="sr-only">
            {provider ? t("models.editTitle") : t("models.addTitle")}
          </DialogDescription>
        </DialogHeader>
        <AccountProviderForm provider={provider} onClose={onClose} save={save} />
      </DialogContent>
    </Dialog>
  )
}

function ApplyProviderDialog({
  provider,
  onlineDevices,
  preferredDeviceId,
  tunnelManager,
  onClose,
}: {
  provider: LocalAccountProvider | null
  onlineDevices: DeviceRecord[]
  preferredDeviceId: string | null
  tunnelManager: ReturnType<typeof useWorkbench>["tunnelManager"]
  onClose: () => void
}) {
  const { t } = useI18n()
  const initialDeviceId =
    (preferredDeviceId && onlineDevices.find((d) => d.id === preferredDeviceId)?.id) ||
    onlineDevices[0]?.id ||
    ""
  const [deviceId, setDeviceId] = useState(initialDeviceId)
  const [agents, setAgents] = useState<AgentEntry[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const [switchNow, setSwitchNow] = useState(true)
  const [applying, setApplying] = useState(false)
  const [results, setResults] = useState<Record<string, "ok" | string>>({})

  const targetDevice = onlineDevices.find((d) => d.id === deviceId) ?? null

  const loadAgents = useCallback(async () => {
    if (!provider || !targetDevice || !tunnelManager) return
    setLoadError(null)
    setAgents(null)
    setSelectedIds([])
    setResults({})
    try {
      const { agents: list } = await tunnelManager.listAgents(targetDevice)
      setAgents(list)
      const preselected = list
        .filter((a) => {
          if (!a.cc_switch || !a.installed) return false
          const caps = fallbackProviderCapabilities(a.id)
          if (!caps.supported_formats.includes(provider.apiFormat)) return false
          if (caps.requires_model && !provider.model?.trim()) return false
          return true
        })
        .map((a) => a.id)
      setSelectedIds(preselected)
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err))
    }
  }, [provider, targetDevice, tunnelManager])

  useEffect(() => {
    if (!provider) return
    queueMicrotask(() => void loadAgents())
  }, [loadAgents, provider])

  const { compatible, needsModelAgents } = useMemo(() => {
    if (!provider || !agents) return { compatible: [] as AgentEntry[], needsModelAgents: [] as AgentEntry[] }
    const ok: AgentEntry[] = []
    const needModel: AgentEntry[] = []
    for (const a of agents) {
      if (!a.cc_switch) continue
      const caps = fallbackProviderCapabilities(a.id)
      if (!caps.supported_formats.includes(provider.apiFormat)) continue
      if (caps.requires_model && !provider.model?.trim()) {
        needModel.push(a)
      } else {
        ok.push(a)
      }
    }
    ok.sort((a, b) => Number(Boolean(b.installed)) - Number(Boolean(a.installed)) || a.name.localeCompare(b.name))
    return { compatible: ok, needsModelAgents: needModel }
  }, [agents, provider])

  const toggleAgent = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
  }

  const handleApply = async () => {
    if (!provider || !targetDevice || !tunnelManager || selectedIds.length === 0) return
    setApplying(true)
    const nextResults: Record<string, "ok" | string> = {}
    let okCount = 0
    let failCount = 0
    for (const agentId of selectedIds) {
      try {
        await applyAccountProviderToDevice(tunnelManager, targetDevice, agentId, provider, {
          switchAfter: switchNow,
          fallbackCapabilities: fallbackProviderCapabilities(agentId),
        })
        nextResults[agentId] = "ok"
        okCount += 1
      } catch (err) {
        nextResults[agentId] = err instanceof Error ? err.message : String(err)
        failCount += 1
      }
    }
    setResults(nextResults)
    setApplying(false)
    if (failCount === 0) {
      toast.success(t("providers.applyDone", { count: okCount }))
      onClose()
    } else {
      toast.error(t("providers.applyPartial", { ok: okCount, fail: failCount }))
    }
  }

  return (
    <Dialog open={provider !== null} onOpenChange={(open) => !open && !applying && onClose()}>
      <DialogContent scrollable className="max-h-[85dvh] sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("providers.applyTitle", { name: provider?.name ?? "" })}</DialogTitle>
          <DialogDescription>{t("providers.applyDesc")}</DialogDescription>
        </DialogHeader>

        {onlineDevices.length === 0 ? (
          <p className="py-2 text-sm text-muted-foreground">{t("providers.applyNoOnlineDevice")}</p>
        ) : (
          <div className="flex flex-col gap-4">
            <Field htmlFor="apply-provider-device" label={t("providers.applyDeviceLabel")}>
              <DropdownSelect
                id="apply-provider-device"
                value={deviceId}
                label={t("providers.applyDeviceLabel")}
                size="default"
                className="w-full justify-between border-input bg-input/30 font-normal"
                options={onlineDevices.map((d) => ({
                  value: d.id,
                  label: (
                    <span className="flex items-center gap-2">
                      <LaptopIcon className="size-3.5 text-muted-foreground" />
                      <span>{d.name}</span>
                    </span>
                  ),
                }))}
                onChange={setDeviceId}
              />
            </Field>

            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-medium text-foreground">{t("providers.applyAgentsLabel")}</span>
                {compatible.length > 0 && (
                  <div className="flex items-center gap-1">
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() => setSelectedIds(compatible.map((a) => a.id))}
                    >
                      {t("providers.applySelectAll")}
                    </Button>
                    <Button type="button" variant="ghost" size="xs" onClick={() => setSelectedIds([])}>
                      {t("providers.applyClearAll")}
                    </Button>
                  </div>
                )}
              </div>

              {loadError ? (
                <div role="alert" className="flex items-center justify-between gap-2 rounded-2xl bg-card px-4 py-3 text-sm">
                  <span className="min-w-0 flex-1 break-words text-destructive">{loadError}</span>
                  <Button variant="outline" size="xs" onClick={() => void loadAgents()}>
                    {t("wb.retry")}
                  </Button>
                </div>
              ) : !agents ? (
                <div role="status" aria-busy="true" className="flex flex-col gap-2 rounded-2xl bg-card p-3.5">
                  <span className="sr-only">{t("common.loading")}</span>
                  <Skeleton className="h-5 w-40 rounded-full bg-foreground/10" />
                  <Skeleton className="h-5 w-32 rounded-full bg-foreground/10" />
                </div>
              ) : compatible.length === 0 ? (
                <p className="rounded-2xl bg-card px-4 py-3 text-sm text-muted-foreground">
                  {t("providers.applyNoCompatible")}
                </p>
              ) : (
                <div className="divide-y divide-border rounded-2xl bg-card px-3">
                  {compatible.map((a) => {
                    const checked = selectedIds.includes(a.id)
                    const status = results[a.id]
                    return (
                      <label
                        key={a.id}
                        className="flex cursor-pointer items-center gap-3 py-2.5 text-sm"
                      >
                        <Checkbox
                          checked={checked}
                          disabled={applying}
                          onCheckedChange={() => toggleAgent(a.id)}
                        />
                        <AgentIcon agent={a.id} name={a.name} className="size-4 shrink-0" />
                        <span className="min-w-0 flex-1 truncate text-foreground">{a.name}</span>
                        <Badge variant="secondary" className="h-4.5 px-1.5 text-[10px] font-normal text-muted-foreground">
                          {a.installed ? t("providers.installedTag") : t("providers.notInstalledTag")}
                        </Badge>
                        {status === "ok" && <CheckCircle2Icon className="size-4 shrink-0 text-success" />}
                        {status && status !== "ok" && (
                          <span className="max-w-32 truncate text-xs text-destructive" title={status}>
                            {status}
                          </span>
                        )}
                      </label>
                    )
                  })}
                </div>
              )}

              {needsModelAgents.length > 0 && (
                <p className="text-xs text-muted-foreground">
                  {t("providers.applyNeedsModel", {
                    agents: needsModelAgents.map((a) => a.name).join("、"),
                  })}
                </p>
              )}
            </div>

            <label className="flex cursor-pointer items-center gap-2.5 text-sm text-foreground">
              <Checkbox
                checked={switchNow}
                disabled={applying}
                onCheckedChange={(v) => setSwitchNow(Boolean(v))}
              />
              <span>{t("providers.applySwitchNow")}</span>
            </label>
          </div>
        )}

        <DialogFooter>
          <Button type="button" variant="ghost" disabled={applying} onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button
            type="button"
            disabled={applying || selectedIds.length === 0 || !targetDevice}
            onClick={() => void handleApply()}
          >
            {applying && <LoaderCircleIcon data-icon="inline-start" className="animate-spin" />}
            {t("providers.applySubmit", { count: selectedIds.length })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
