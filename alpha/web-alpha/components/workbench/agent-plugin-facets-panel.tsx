"use client"

// Declarative Agent plugin settings (`settings_schema`, write-only `secret` fields) and
// live `addon_status` + `actions` renderer (`aa.v3.Agents/get_settings`, `update_settings`,
// `invoke_agent_action`).
//
// Zero hardcoded Agent IDs, zero `useWorkbench()`, strictly semantic Anywhere UI tokens.

import { useMemo, useState } from "react"
import { LoaderCircleIcon, RefreshCwIcon } from "lucide-react"
import { toast } from "sonner"

import { ConfirmDialog } from "@/components/console/confirm-dialog"
import { DropdownSelect } from "@/components/dropdown-select"
import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { Card, Group, Row } from "@/components/workbench/settings-parts"
import { inspectRpcError } from "@/lib/errors/rpc-error"
import type {
  LocalizedString,
  PluginActionDescriptor,
  PluginActionResult,
  PluginAddonStatus,
  PluginSettingField,
} from "@/lib/generated/agents"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { useModelCredentialsRestricted } from "@/lib/mobile-embed/policy"
import type { DeviceRecord } from "@/lib/types/v3"
import { isImeComposing } from "@/lib/ui/ime"
import { cn } from "@/lib/utils"

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">
export type DeviceHostPlatform = "macos" | "linux" | "windows"

export function normalizeDevicePlatform(raw?: string | null): DeviceHostPlatform | undefined {
  if (!raw) return undefined
  const lower = raw.trim().toLowerCase()
  if (lower === "macos" || lower === "darwin") return "macos"
  if (lower === "windows" || lower === "win32") return "windows"
  if (lower === "linux") return "linux"
  return undefined
}

export function resolvePluginLocalizedString(
  value: LocalizedString | undefined,
  locale: string
): string {
  if (value === undefined) return ""
  if (typeof value === "string") return value
  const map = value.i18n
  if (map) {
    if (map[locale]) return map[locale]!
    const lowerLocale = locale.toLowerCase()
    for (const [k, v] of Object.entries(map)) {
      if (k.toLowerCase() === lowerLocale) return v
    }
    const base = lowerLocale.split("-")[0]
    if (base) {
      for (const [k, v] of Object.entries(map)) {
        const keyBase = k.toLowerCase().split("-")[0]
        if (keyBase === base) return v
      }
    }
  }
  return value.default
}

export function filterPluginItemsForPlatform<T extends { platforms?: readonly DeviceHostPlatform[] }>(
  items: readonly T[] | undefined,
  platform: DeviceHostPlatform | undefined
): T[] {
  if (!items || items.length === 0) return []
  if (!platform) return [...items]
  return items.filter((item) => !item.platforms || item.platforms.length === 0 || item.platforms.includes(platform))
}

function statusDotClass(tone?: "neutral" | "ok" | "warn" | "error"): string {
  if (tone === "ok") return "bg-success"
  if (tone === "warn") return "bg-warning"
  if (tone === "error") return "bg-destructive"
  return "bg-muted-foreground/50"
}

const SECRET_KEY_NAME_RE = /(?:^|[_-])(?:api_?key|secret|token|password)(?:$|[_-])/i

function isRestrictedSecretSettingField(field: PluginSettingField): boolean {
  if (field.type === "secret") return true
  const rawType = field.type as string
  return (rawType === "text" || rawType === "string") && SECRET_KEY_NAME_RE.test(field.key)
}

export function AgentPluginFacetsPanel({
  agentId,
  device,
  tunnelManager,
  online,
  platform,
  settingsSchema,
  settingsValues,
  configuredSecretKeys,
  actions,
  addonStatus,
  onSaveSettings,
  onRefreshStatus,
  onAddonStatusChange,
  onActionCompleted,
}: {
  agentId: string
  device: TunnelDevice | null
  tunnelManager: DeviceTunnelManager | null
  online: boolean
  platform?: DeviceHostPlatform
  settingsSchema?: readonly PluginSettingField[]
  settingsValues?: Readonly<Record<string, unknown>>
  configuredSecretKeys?: readonly string[]
  actions?: readonly PluginActionDescriptor[]
  addonStatus?: PluginAddonStatus | null
  onSaveSettings: (
    patch: Record<string, unknown>
  ) => Promise<{ restartRequired?: boolean; restarted?: boolean } | null>
  onRefreshStatus: () => Promise<void>
  onAddonStatusChange?: (next: PluginAddonStatus) => void
  onActionCompleted?: (result: PluginActionResult) => void
}) {
  const { t, locale } = useI18n()
  const hideModelCredentials = useModelCredentialsRestricted()
  const [textDrafts, setTextDrafts] = useState<Record<string, string>>({})
  const [secretDrafts, setSecretDrafts] = useState<Record<string, string>>({})
  const [savingKey, setSavingKey] = useState<string | null>(null)
  const [refreshingAddon, setRefreshingAddon] = useState(false)
  const [runningActionId, setRunningActionId] = useState<string | null>(null)
  const [pendingSettingConfirm, setPendingSettingConfirm] = useState<{
    field: PluginSettingField
    nextValue: unknown
  } | null>(null)
  const [pendingActionConfirm, setPendingActionConfirm] = useState<PluginActionDescriptor | null>(null)

  const visibleFields = useMemo(() => {
    const platformFields = filterPluginItemsForPlatform(settingsSchema, platform)
    return hideModelCredentials
      ? platformFields.filter((field) => !isRestrictedSecretSettingField(field))
      : platformFields
  }, [hideModelCredentials, platform, settingsSchema])
  const configuredSecrets = useMemo(() => new Set(configuredSecretKeys ?? []), [configuredSecretKeys])

  const mergedActions = useMemo(() => {
    const map = new Map<string, PluginActionDescriptor>()
    for (const a of filterPluginItemsForPlatform(addonStatus?.actions, platform)) {
      map.set(a.id, a)
    }
    for (const a of filterPluginItemsForPlatform(actions, platform)) {
      if (!map.has(a.id)) map.set(a.id, a)
    }
    return [...map.values()]
  }, [actions, addonStatus?.actions, platform])

  const commitSetting = async (field: PluginSettingField, nextValue: unknown) => {
    setSavingKey(field.key)
    try {
      const res = await onSaveSettings({ [field.key]: nextValue })
      if (!res) return
      if (field.type === "text") {
        setTextDrafts((prev) => {
          const next = { ...prev }
          delete next[field.key]
          return next
        })
      } else if (field.type === "secret") {
        setSecretDrafts((prev) => {
          const next = { ...prev }
          delete next[field.key]
          return next
        })
      }
      toast.success(res.restartRequired ? t("agent.savedRestart") : t("common.saved"))
    } finally {
      setSavingKey((cur) => (cur === field.key ? null : cur))
    }
  }

  const requestSettingUpdate = (field: PluginSettingField, nextValue: unknown) => {
    if (field.confirmPrompt) {
      setPendingSettingConfirm({ field, nextValue })
      return
    }
    void commitSetting(field, nextValue)
  }

  const executeAction = async (action: PluginActionDescriptor) => {
    if (!tunnelManager || !device) return
    setRunningActionId(action.id)
    try {
      const result = await tunnelManager.invokeAgentAction(device, agentId, action.id)
      if (result.status) {
        onAddonStatusChange?.(result.status)
      }
      onActionCompleted?.(result)
      const msg = result.message
        ? resolvePluginLocalizedString(result.message, locale)
        : t("plugins.actionDone")
      if (result.ok) {
        toast.success(msg)
      } else {
        toast.error(msg)
      }
    } catch (err) {
      toast.error(inspectRpcError(err).message)
    } finally {
      setRunningActionId((cur) => (cur === action.id ? null : cur))
    }
  }

  const handleRefreshAddon = async () => {
    setRefreshingAddon(true)
    try {
      await onRefreshStatus()
    } finally {
      setRefreshingAddon(false)
    }
  }

  if (visibleFields.length === 0 && !addonStatus && mergedActions.length === 0) {
    return null
  }

  return (
    <>
      {visibleFields.length > 0 && (
        <Group title={t("plugins.facetsTitle")}>
          <Card>
            {visibleFields.map((field) => {
              const label = resolvePluginLocalizedString(field.label, locale)
              const desc = field.description
                ? resolvePluginLocalizedString(field.description, locale)
                : ""
              const hint = field.restartRequired
                ? desc
                  ? `${desc} ${t("plugins.restartHint")}`
                  : t("plugins.restartHint")
                : desc || undefined
              const busy = savingKey === field.key
              const inputId = `plugin-setting-${agentId}-${field.key}`

              if (field.type === "boolean") {
                const rawVal = settingsValues?.[field.key]
                const checked =
                  typeof rawVal === "boolean" ? rawVal : Boolean(field.defaultValue === true)
                return (
                  <Row key={field.key} label={label} hint={hint}>
                    <Switch
                      checked={checked}
                      disabled={!online || busy}
                      onCheckedChange={(v) => requestSettingUpdate(field, Boolean(v))}
                      aria-label={label}
                    />
                  </Row>
                )
              }

              if (field.type === "select") {
                const rawVal = settingsValues?.[field.key]
                const options = (field.options ?? []).map((opt) => ({
                  value: opt.value,
                  label: resolvePluginLocalizedString(opt.label, locale),
                }))
                const currentVal =
                  typeof rawVal === "string"
                    ? rawVal
                    : typeof field.defaultValue === "string"
                      ? field.defaultValue
                      : (options[0]?.value ?? "")
                return (
                  <Row key={field.key} label={label} hint={hint}>
                    <DropdownSelect
                      value={currentVal}
                      options={options}
                      disabled={!online || busy}
                      onChange={(nextVal) => {
                        if (nextVal !== currentVal) requestSettingUpdate(field, nextVal)
                      }}
                      label={label}
                      align="end"
                    />
                  </Row>
                )
              }

              if (field.type === "text") {
                const savedVal =
                  typeof settingsValues?.[field.key] === "string"
                    ? (settingsValues[field.key] as string)
                    : typeof field.defaultValue === "string"
                      ? field.defaultValue
                      : ""
                const draft = textDrafts[field.key] ?? savedVal
                const dirty = draft !== savedVal
                return (
                  <div key={field.key} className="space-y-2 py-3">
                    <div>
                      <label htmlFor={inputId} className="text-sm text-foreground">
                        {label}
                      </label>
                      {hint && (
                        <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{hint}</p>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <Input
                        id={inputId}
                        value={draft}
                        maxLength={4096}
                        disabled={!online || busy}
                        autoComplete="off"
                        onChange={(e) =>
                          setTextDrafts((prev) => ({ ...prev, [field.key]: e.target.value }))
                        }
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && !isImeComposing(e) && dirty && online && !busy) {
                            e.preventDefault()
                            requestSettingUpdate(field, draft)
                          }
                        }}
                        className="min-w-0 flex-1"
                      />
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={!online || busy || !dirty}
                        onClick={() => requestSettingUpdate(field, draft)}
                      >
                        {busy && <LoaderCircleIcon className="size-3.5 animate-spin" />}
                        {t("common.save")}
                      </Button>
                    </div>
                  </div>
                )
              }

              // Write-only secret field (plaintext is never returned by Connector).
              const isConfigured = configuredSecrets.has(field.key)
              const draft = secretDrafts[field.key] ?? ""
              return (
                <div key={field.key} className="space-y-2 py-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label htmlFor={inputId} className="text-sm text-foreground">
                      {label}
                    </label>
                    {isConfigured && (
                      <Badge variant="secondary" className="font-normal text-muted-foreground">
                        {t("plugins.secretConfigured")}
                      </Badge>
                    )}
                  </div>
                  {hint && (
                    <p className="text-xs leading-relaxed text-muted-foreground">{hint}</p>
                  )}
                  <div className="flex flex-wrap items-center gap-2">
                    <Input
                      id={inputId}
                      type="password"
                      value={draft}
                      maxLength={4096}
                      disabled={!online || busy}
                      autoComplete="new-password"
                      placeholder={
                        isConfigured
                          ? t("plugins.secretConfiguredPlaceholder")
                          : t("plugins.secretPlaceholder")
                      }
                      onChange={(e) =>
                        setSecretDrafts((prev) => ({ ...prev, [field.key]: e.target.value }))
                      }
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !isImeComposing(e) && draft.length > 0 && online && !busy) {
                          e.preventDefault()
                          requestSettingUpdate(field, draft)
                        }
                      }}
                      className="min-w-0 flex-1"
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={!online || busy || draft.length === 0}
                      onClick={() => requestSettingUpdate(field, draft)}
                    >
                      {busy && <LoaderCircleIcon className="size-3.5 animate-spin" />}
                      {t("common.save")}
                    </Button>
                    {isConfigured && (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="text-destructive hover:text-destructive"
                        disabled={!online || busy}
                        onClick={() => requestSettingUpdate(field, null)}
                      >
                        {t("plugins.secretClear")}
                      </Button>
                    )}
                  </div>
                </div>
              )
            })}
          </Card>
        </Group>
      )}

      {(addonStatus || mergedActions.length > 0) && (
        <Group
          title={t("plugins.addonTitle")}
          description={
            addonStatus?.summary
              ? resolvePluginLocalizedString(addonStatus.summary, locale)
              : undefined
          }
          action={
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              disabled={!online || refreshingAddon}
              onClick={() => void handleRefreshAddon()}
              aria-label={t("plugins.addonRefresh")}
              title={t("plugins.addonRefresh")}
              className="text-muted-foreground hover:text-foreground"
            >
              <RefreshCwIcon className={cn("size-3.5", refreshingAddon && "animate-spin")} />
            </Button>
          }
        >
          <Card>
            {addonStatus?.rows.map((row) => (
              <Row
                key={row.key}
                label={resolvePluginLocalizedString(row.label, locale)}
              >
                <span className="inline-flex items-center gap-2 text-sm text-muted-foreground">
                  <span
                    className={cn("size-2 shrink-0 rounded-full", statusDotClass(row.tone))}
                    aria-hidden="true"
                  />
                  <span>{resolvePluginLocalizedString(row.value, locale)}</span>
                </span>
              </Row>
            ))}
            {mergedActions.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 py-3">
                {mergedActions.map((action) => {
                  const label = resolvePluginLocalizedString(action.label, locale)
                  const running = runningActionId === action.id
                  return (
                    <Button
                      key={action.id}
                      type="button"
                      size="sm"
                      variant="outline"
                      className={
                        action.destructive ? "text-destructive hover:text-destructive" : undefined
                      }
                      disabled={!online || runningActionId !== null}
                      onClick={() => {
                        if (action.confirmPrompt || action.destructive) {
                          setPendingActionConfirm(action)
                        } else {
                          void executeAction(action)
                        }
                      }}
                    >
                      {running && <LoaderCircleIcon className="size-3.5 animate-spin" />}
                      {label}
                    </Button>
                  )
                })}
              </div>
            )}
          </Card>
        </Group>
      )}

      <ConfirmDialog
        open={Boolean(pendingSettingConfirm)}
        onOpenChange={(next) => {
          if (!next && !savingKey) setPendingSettingConfirm(null)
        }}
        title={t("plugins.confirmChangeTitle")}
        description={
          pendingSettingConfirm?.field.confirmPrompt
            ? resolvePluginLocalizedString(pendingSettingConfirm.field.confirmPrompt, locale)
            : ""
        }
        confirmLabel={t("plugins.confirmChangeAction")}
        cancelLabel={t("common.cancel")}
        pending={Boolean(savingKey)}
        onConfirm={async () => {
          if (!pendingSettingConfirm) return
          const { field, nextValue } = pendingSettingConfirm
          await commitSetting(field, nextValue)
          setPendingSettingConfirm(null)
        }}
      />

      <ConfirmDialog
        open={Boolean(pendingActionConfirm)}
        onOpenChange={(next) => {
          if (!next && !runningActionId) setPendingActionConfirm(null)
        }}
        title={
          pendingActionConfirm
            ? resolvePluginLocalizedString(pendingActionConfirm.label, locale)
            : ""
        }
        description={
          pendingActionConfirm
            ? resolvePluginLocalizedString(
                pendingActionConfirm.confirmPrompt ?? pendingActionConfirm.description,
                locale
              )
            : ""
        }
        confirmLabel={
          pendingActionConfirm
            ? resolvePluginLocalizedString(pendingActionConfirm.label, locale)
            : t("plugins.confirmChangeAction")
        }
        cancelLabel={t("common.cancel")}
        destructive={Boolean(pendingActionConfirm?.destructive)}
        pending={Boolean(runningActionId)}
        onConfirm={async () => {
          if (!pendingActionConfirm) return
          const action = pendingActionConfirm
          await executeAction(action)
          setPendingActionConfirm(null)
        }}
      />
    </>
  )
}
