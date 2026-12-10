"use client"

// The 「模型与订阅 / 模型供应商」 section of an agent's settings: subscription usage windows read from the device's
// own sign-in (when supported), and managed model providers (switching updates `~/.cc-switch/cc-switch.db` and the
// agent's real native config or launch environment).

import { useCallback, useEffect, useState } from "react"
import { CheckIcon, DownloadIcon, LoaderCircleIcon, LockIcon, PencilIcon, RefreshCwIcon, Trash2Icon } from "lucide-react"
import { toast } from "sonner"

import { PasswordInput } from "@/components/auth/password-input"
import { ConfirmDialog } from "@/components/console/confirm-dialog"
import { DropdownSelect } from "@/components/dropdown-select"
import { Field } from "@/components/field"
import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { Textarea } from "@/components/ui/textarea"
import { Card, Group, Row } from "@/components/workbench/settings-parts"
import { inspectRpcError } from "@/lib/errors/rpc-error"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { applyAccountProviderToDevice } from "@/lib/providers/sync"
import { useOptionalAssistant } from "@/lib/state/assistant-context"
import type { LocalAccountProvider } from "@/lib/storage/idb"
import type {
  AgentEntry,
  DeviceRecord,
  ModelProvider,
  ProviderApiFormat,
  ProviderCapabilities,
  ProviderInput,
  ProviderList,
} from "@/lib/types/v3"
import { isGatewayUrl } from "@/lib/workbench/agents"
import { formatUsageReset, subscriptionUsageCache, usageWindowKey, useSubscriptionUsage } from "@/lib/workbench/subscription-usage"
import { cn } from "@/lib/utils"

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">

const CC_SWITCH_URL = "https://github.com/farion1231/cc-switch"

const ALL_FORMATS: ProviderApiFormat[] = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
]

/** Fallback provider capabilities when connected to an older connector that predates `list_providers.capabilities`. */
export function fallbackProviderCapabilities(agentId: string): ProviderCapabilities {
  switch (agentId) {
    case "claude":
      return {
        supported_formats: ["anthropic-messages"],
        default_format: "anthropic-messages",
        supports_multi_model: false,
        requires_model: false,
        cc_switch_compatible: true,
      }
    case "codex":
      return {
        supported_formats: ["openai-responses", "openai-completions"],
        default_format: "openai-responses",
        supports_multi_model: false,
        requires_model: false,
        cc_switch_compatible: true,
      }
    case "antigravity":
      return {
        supported_formats: ["google-generative-ai", "openai-completions"],
        default_format: "google-generative-ai",
        supports_multi_model: true,
        requires_model: false,
        cc_switch_compatible: true,
      }
    case "pi":
    case "opencode":
      return {
        supported_formats: [...ALL_FORMATS],
        default_format: "openai-completions",
        supports_multi_model: true,
        requires_model: true,
        cc_switch_compatible: true,
      }
    case "minimax":
      return {
        supported_formats: ["anthropic-messages", "openai-completions", "openai-responses", "google-generative-ai"],
        default_format: "anthropic-messages",
        supports_multi_model: true,
        requires_model: true,
        cc_switch_compatible: false,
      }
    case "kilo":
    case "kimi":
      return {
        supported_formats: [...ALL_FORMATS],
        default_format: "openai-completions",
        supports_multi_model: true,
        requires_model: true,
        cc_switch_compatible: false,
      }
    case "qwen":
      return {
        supported_formats: ["openai-completions", "anthropic-messages", "google-generative-ai"],
        default_format: "openai-completions",
        supports_multi_model: true,
        requires_model: true,
        cc_switch_compatible: false,
      }
    case "goose":
      return {
        supported_formats: ["openai-completions", "anthropic-messages"],
        default_format: "openai-completions",
        supports_multi_model: true,
        requires_model: true,
        cc_switch_compatible: false,
      }
    case "copilot":
      return {
        supported_formats: ["openai-completions", "anthropic-messages"],
        default_format: "openai-completions",
        supports_multi_model: false,
        requires_model: true,
        cc_switch_compatible: false,
      }
    default:
      return {
        supported_formats: ["openai-completions"],
        default_format: "openai-completions",
        supports_multi_model: false,
        requires_model: false,
        cc_switch_compatible: false,
      }
  }
}

export function formatLabelKey(format: ProviderApiFormat) {
  switch (format) {
    case "openai-completions":
      return "models.format.openaiCompletions" as const
    case "openai-responses":
      return "models.format.openaiResponses" as const
    case "anthropic-messages":
      return "models.format.anthropicMessages" as const
    case "google-generative-ai":
      return "models.format.googleGenai" as const
  }
}

export function shortFormatLabel(format: ProviderApiFormat): string {
  switch (format) {
    case "openai-completions":
      return "OpenAI"
    case "openai-responses":
      return "Responses"
    case "anthropic-messages":
      return "Anthropic"
    case "google-generative-ai":
      return "Gemini"
  }
}

/** Combine primary model + comma/newline-separated extra models into a deduplicated ordered array (primary first). */
export function parseProviderModels(primaryModel: string, extraModelsRaw: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  const push = (raw: string) => {
    const trimmed = raw.trim()
    if (!trimmed || seen.has(trimmed)) return
    seen.add(trimmed)
    out.push(trimmed)
  }
  push(primaryModel)
  for (const token of extraModelsRaw.split(/[\r\n,，]+/)) {
    push(token)
  }
  return out
}

/** Format additional models (excluding primary `model`) for the multiline edit textarea. */
export function formatExtraModels(provider: Pick<ModelProvider, "model" | "models"> | null): string {
  if (!provider?.models || provider.models.length === 0) return ""
  const primary = provider.model?.trim()
  return provider.models.filter((m) => m.trim() && m.trim() !== primary).join("\n")
}

/** Build the secondary metadata line for a provider row (base URL + primary model + extra model count). */
export function formatProviderSummary(provider: Pick<ModelProvider, "base_url" | "model" | "models">): string | undefined {
  const primary = provider.model?.trim() || provider.models?.[0]?.trim()
  const uniqueCount = new Set(
    [primary, ...(provider.models ?? [])].map((m) => m?.trim()).filter((m): m is string => Boolean(m))
  ).size
  const modelText = primary ? (uniqueCount > 1 ? `${primary} +${uniqueCount - 1}` : primary) : undefined
  const parts = [provider.base_url, modelText].filter(Boolean)
  return parts.length > 0 ? parts.join(" · ") : undefined
}

export function AgentModels({
  tunnelManager,
  device,
  agentId,
  name,
  entry,
  online,
  onProviderSwitched,
  onSignIn,
}: {
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  agentId: string
  name: string
  entry: AgentEntry
  online: boolean
  /** Called after CC Switch active provider changes so parent state refreshes. */
  onProviderSwitched?: (providerId: string | null) => void
  /** Sign in to the agent again (its subscription's sign-in has run out); absent when it cannot be done here. */
  onSignIn?: () => void
}) {
  const [usageNonce, setUsageNonce] = useState(0)

  const handleSwitched = (providerId: string | null) => {
    if (device) subscriptionUsageCache.invalidate(tunnelManager, device.id, agentId)
    setUsageNonce((n) => n + 1)
    onProviderSwitched?.(providerId)
  }

  return (
    <>
      {entry.usage && (
        <UsageGroup
          tunnelManager={tunnelManager}
          device={device}
          agentId={agentId}
          name={name}
          online={online}
          refreshNonce={usageNonce}
          onSignIn={onSignIn}
        />
      )}
      {entry.cc_switch && (
        <ProvidersGroup
          tunnelManager={tunnelManager}
          device={device}
          agentId={agentId}
          entry={entry}
          online={online}
          onSwitched={handleSwitched}
        />
      )}
    </>
  )
}

// ── Subscription usage ───────────────────────────────────────────────────────────────────────────────────────────

function UsageGroup({
  tunnelManager,
  device,
  agentId,
  name,
  online,
  refreshNonce,
  onSignIn,
}: {
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  agentId: string
  name: string
  online: boolean
  refreshNonce: number
  onSignIn?: () => void
}) {
  const { t, locale } = useI18n()
  const { usage, loading, error: failure, refresh } = useSubscriptionUsage({
    tunnelManager,
    device,
    agentId,
    enabled: online,
    refreshNonce,
  })

  let body: React.ReactNode
  if (!online && !usage) body = <p className="py-3 text-sm text-muted-foreground">{t("newConv.offline")}</p>
  else if (failure) body = <p className="py-3 text-sm text-muted-foreground">{t("models.usageError", { error: failure })}</p>
  else if (!usage) {
    body = (
      <>
        <div role="status" aria-busy="true" className="flex items-center justify-between gap-4 py-3">
          <span className="sr-only">{t("common.loading")}</span>
          <Skeleton className="h-4 w-12 rounded-full bg-foreground/10" />
          <Skeleton className="h-4 w-10 rounded-full bg-foreground/10" />
        </div>
        <div aria-hidden="true" className="space-y-2 py-3">
          <div className="flex items-baseline justify-between gap-4">
            <Skeleton className="h-4 w-14 rounded-full bg-foreground/10" />
            <Skeleton className="h-3.5 w-28 rounded-full bg-foreground/10" />
          </div>
          <Skeleton className="h-1.5 w-full rounded-full bg-foreground/10" />
        </div>
      </>
    )
  } else if (usage.status === "signed_out") body = <p className="py-3 text-sm text-muted-foreground">{t("models.signedOut", { agent: name })}</p>
  else if (usage.status === "expired") {
    body = (
      <Row label={t("models.expired")}>
        {onSignIn && (
          <Button variant="outline" size="sm" disabled={!online} onClick={onSignIn}>
            {t("agentSignIn.action")}
          </Button>
        )}
      </Row>
    )
  } else if (usage.status === "refresh_pending") body = <p className="py-3 text-sm text-muted-foreground">{t("models.refreshPending", { agent: name })}</p>
  else if (usage.status === "error") body = <p className="py-3 text-sm text-muted-foreground">{t("models.usageError", { error: usage.error ?? "" })}</p>
  else {
    body = (
      <>
        {usage.plan && (
          <Row label={t("models.plan")}>
            <span className="text-sm text-muted-foreground">{usage.plan}</span>
          </Row>
        )}
        {usage.windows.map((window) => {
          const percent = Math.min(100, Math.max(0, window.used_percent))
          const resets = window.resets_at
            ? formatUsageReset(window.resets_at, usage.queried_at, locale, (when) => t("models.resetsIn", { when }))
            : null
          const key = usageWindowKey(window.name)
          return (
            <div key={window.name} className="space-y-2 py-3">
              <div className="flex items-baseline justify-between gap-4 text-sm">
                <span className="text-foreground">{key ? t(key) : window.name}</span>
                <span className="text-xs tabular-nums text-muted-foreground">
                  {t("models.used", { percent: Math.round(percent) })}
                  {resets ? ` · ${resets}` : ""}
                </span>
              </div>
              <div
                className="h-1.5 overflow-hidden rounded-full bg-muted"
                role="progressbar"
                aria-label={key ? t(key) : window.name}
                aria-valuenow={Math.round(percent)}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <div className={cn("h-full rounded-full bg-foreground/70", percent >= 90 && "bg-destructive")} style={{ width: `${percent}%` }} />
              </div>
            </div>
          )
        })}
        {usage.windows.length === 0 && <p className="py-3 text-sm text-muted-foreground">{t("models.noWindows")}</p>}
        {usage.credits !== undefined && (
          <Row label={t("models.credits")}>
            <span className="text-sm tabular-nums text-muted-foreground">{usage.credits.toLocaleString(locale)}</span>
          </Row>
        )}
        {usage.extra?.enabled && (
          <Row label={t("models.extra")}>
            <span className="text-sm tabular-nums text-muted-foreground">
              {usage.extra.used ?? 0}
              {usage.extra.monthly_limit !== undefined ? ` / ${usage.extra.monthly_limit}` : ""}
              {usage.extra.currency ? ` ${usage.extra.currency}` : ""}
            </span>
          </Row>
        )}
      </>
    )
  }

  return (
    <Group
      title={t("models.usage")}
      action={
        <Button variant="ghost" size="icon-xs" aria-label={t("common.refresh")} disabled={!online || loading} onClick={() => void refresh()}>
          <RefreshCwIcon className={cn("size-3.5", loading && "animate-spin")} />
        </Button>
      }
    >
      <Card>{body}</Card>
    </Group>
  )
}

// ── CC Switch providers (global switch) ──────────────────────────────────────────────────────────────────────────

type Editing = { provider: ModelProvider | null } | null

function ProvidersGroup({
  tunnelManager,
  device,
  agentId,
  entry,
  online,
  onSwitched,
}: {
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  agentId: string
  entry: AgentEntry
  online: boolean
  onSwitched: (providerId: string | null) => void
}) {
  const { t } = useI18n()
  const assistant = useOptionalAssistant()
  const [list, setList] = useState<ProviderList | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const [switching, setSwitching] = useState<string | null>(null)
  const [editing, setEditing] = useState<Editing>(null)
  const [importOpen, setImportOpen] = useState(false)
  const [removing, setRemoving] = useState<ModelProvider | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(async () => {
    if (!tunnelManager || !device || !online) return
    try {
      setList(await tunnelManager.listProviders(device, agentId))
      setFailure(null)
    } catch (err) {
      setFailure(err instanceof Error ? err.message : String(err))
    }
  }, [agentId, device, online, tunnelManager])
  useEffect(() => {
    queueMicrotask(() => void load())
  }, [load])

  const capabilities = list?.capabilities ?? fallbackProviderCapabilities(agentId)
  const selected = list ? (list.selected ?? null) : (entry.cc_switch?.provider?.id ?? null)
  const hasOfficialRow = list?.providers.some((p) => p.official) ?? false

  const choose = async (providerId: string) => {
    const targetId = providerId === "" ? null : providerId
    if (targetId === selected || !tunnelManager || !device) return
    setSwitching(providerId)
    try {
      const res = await tunnelManager.switchProvider(device, agentId, targetId, true)
      await load()
      onSwitched(res.provider_id)
      toast.success(t("models.switched"))
    } catch (err) {
      toast.error(providerError(err, t))
    } finally {
      setSwitching(null)
    }
  }

  const remove = async () => {
    if (!tunnelManager || !device || !removing) return
    setBusy(true)
    try {
      await tunnelManager.removeProvider(device, agentId, removing.id)
      setRemoving(null)
      await load()
    } catch (err) {
      toast.error(providerError(err, t))
    } finally {
      setBusy(false)
    }
  }

  const [poweredBefore, poweredAfter = ""] = t("models.poweredBy", { name: "__NAME__" }).split("__NAME__")
  const footerNote = capabilities.cc_switch_compatible ? (
    <p className="px-1 text-xs text-muted-foreground">
      {poweredBefore}
      <a href={CC_SWITCH_URL} target="_blank" rel="noreferrer" className="underline underline-offset-2 hover:text-foreground">
        CC Switch
      </a>
      {poweredAfter}
    </p>
  ) : (
    <p className="px-1 text-xs text-muted-foreground">{t("models.nativeSyncHint")}</p>
  )

  const option = (
    key: string,
    label: string,
    hint: string | undefined,
    active: boolean,
    badge?: string,
    actions?: React.ReactNode
  ) => (
    <div key={key} className="flex items-center gap-2 py-1.5">
      <button
        type="button"
        role="radio"
        aria-checked={active}
        disabled={!online || switching !== null}
        onClick={() => void choose(key)}
        className="flex min-w-0 flex-1 items-center gap-3 py-1.5 text-left disabled:opacity-60"
      >
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-sm text-foreground">{label}</span>
            {badge && (
              <Badge variant="secondary" className="h-4.5 px-1.5 text-[10px] font-normal text-muted-foreground">
                {badge}
              </Badge>
            )}
          </span>
          {hint && <span className="block truncate text-xs text-muted-foreground">{hint}</span>}
        </span>
        {switching === key ? (
          <LoaderCircleIcon className="size-4 shrink-0 animate-spin text-muted-foreground" />
        ) : (
          active && <CheckIcon className="size-4 shrink-0 text-foreground" />
        )}
      </button>
      {actions}
    </div>
  )

  const canImportFromLibrary = Boolean(
    assistant &&
      (assistant.accountProviders.length > 0 ||
        assistant.lockedCloudProvidersCount > 0 ||
        (assistant.encryptionEnabled && !assistant.encryptionUnlocked))
  )

  return (
    <Group
      title={entry.usage ? t("models.providers") : undefined}
      action={
        <div className="flex items-center gap-1">
          {canImportFromLibrary && (
            <Button variant="ghost" size="xs" disabled={!online} onClick={() => setImportOpen(true)}>
              <DownloadIcon data-icon="inline-start" />
              {t("providers.importAction")}
            </Button>
          )}
          <Button variant="ghost" size="xs" disabled={!online} onClick={() => setEditing({ provider: null })}>
            {t("models.add")}
          </Button>
        </div>
      }
    >
      <Card>
        {!online && !list ? (
          <p className="py-3 text-sm text-muted-foreground">{t("newConv.offline")}</p>
        ) : failure ? (
          <div className="flex flex-wrap items-center justify-between gap-2 py-3 text-sm">
            <span className="min-w-0 flex-1 break-words text-destructive">{failure}</span>
            <Button variant="outline" size="xs" disabled={!online} onClick={() => void load()}>
              {t("wb.retry")}
            </Button>
          </div>
        ) : !list ? (
          <div role="status" aria-busy="true" className="divide-y divide-border">
            <span className="sr-only">{t("common.loading")}</span>
            <div aria-hidden="true" className="flex flex-col gap-1.5 py-3">
              <Skeleton className="h-4 w-32 rounded-full bg-foreground/10" />
              <Skeleton className="h-3 w-24 rounded-full bg-foreground/10" />
            </div>
            <div aria-hidden="true" className="flex items-center justify-between gap-4 py-3">
              <div className="flex flex-col gap-1.5">
                <Skeleton className="h-4 w-24 rounded-full bg-foreground/10" />
                <Skeleton className="h-3 w-44 rounded-full bg-foreground/10" />
              </div>
              <Skeleton className="size-4 rounded-full bg-foreground/10" />
            </div>
          </div>
        ) : !list.available && list.providers.length === 0 ? (
          <p className="py-3 text-sm text-muted-foreground">{t("models.noCcSwitch")}</p>
        ) : (
          <div role="radiogroup" aria-label={t("models.providers")} className="divide-y divide-border">
            {!hasOfficialRow && option("", t("models.official"), undefined, selected === null)}
            {list.providers.map((provider) =>
              option(
                provider.id,
                provider.name,
                provider.official ? undefined : formatProviderSummary(provider),
                provider.id === selected,
                !provider.official && capabilities.supported_formats.length > 1 && provider.api_format
                  ? shortFormatLabel(provider.api_format)
                  : undefined,
                provider.official ? undefined : (
                  <span className="flex shrink-0 items-center">
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={t("models.edit", { name: provider.name })}
                      disabled={!online}
                      onClick={() => setEditing({ provider })}
                    >
                      <PencilIcon className="size-3.5" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={t("models.remove", { name: provider.name })}
                      disabled={!online || provider.current || provider.id === selected}
                      onClick={() => setRemoving(provider)}
                    >
                      <Trash2Icon className="size-3.5" />
                    </Button>
                  </span>
                )
              )
            )}
          </div>
        )}
      </Card>
      {footerNote}

      <ProviderDialog
        key={editing ? (editing.provider?.id ?? "new") : "closed"}
        editing={editing}
        capabilities={capabilities}
        onClose={() => setEditing(null)}
        save={async (input) => {
          if (!tunnelManager || !device) return false
          try {
            const saved = await tunnelManager.saveProvider(device, { id: agentId, ...input })
            setEditing(null)
            await load()
            if (saved.current) onSwitched(saved.id)
            toast.success(t("common.saved"))
            return saved
          } catch (err) {
            toast.error(providerError(err, t))
            return false
          }
        }}
      />
      {assistant && (
        <ImportAccountProviderDialog
          open={importOpen}
          onClose={() => setImportOpen(false)}
          capabilities={capabilities}
          providers={assistant.accountProviders}
          encryptionLocked={assistant.encryptionEnabled && !assistant.encryptionUnlocked}
          lockedCount={assistant.lockedCloudProvidersCount}
          onUnlock={assistant.unlockEncryption}
          onImport={async (provider, switchAfter) => {
            if (!tunnelManager || !device) return
            const res = await applyAccountProviderToDevice(tunnelManager, device, agentId, provider, {
              switchAfter,
              fallbackCapabilities: capabilities,
              existingProviders: list?.providers,
            })
            await load()
            if (res.switched) onSwitched(res.providerId)
            toast.success(
              res.switched
                ? t("providers.importedAndSwitched", { name: provider.name })
                : t("providers.imported", { name: provider.name })
            )
            setImportOpen(false)
          }}
        />
      )}
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(open) => {
          if (!open && !busy) setRemoving(null)
        }}
        title={t("models.removeTitle", { name: removing?.name ?? "" })}
        description={t("models.removeDesc")}
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        destructive
        pending={busy}
        onConfirm={() => void remove()}
      />
    </Group>
  )
}

function providerError(err: unknown, t: ReturnType<typeof useI18n>["t"]): string {
  const { reason, message } = inspectRpcError(err)
  if (reason === "provider_in_use") return t("models.inUse")
  if (reason === "provider_current") return t("models.isCurrent")
  if (reason === "provider_official") return t("models.providerOfficial")
  if (reason === "cc_switch_proxy_active") return t("models.proxyActive")
  if (reason === "cc_switch_missing") return t("models.ccSwitchMissing")
  if (reason === "cc_switch_unreadable") return t("models.ccSwitchUnreadable")
  if (reason === "provider_invalid") return t("models.providerInvalid")
  return message
}

export function ProviderForm({
  provider,
  capabilities,
  onClose,
  save,
}: {
  provider: ModelProvider | null
  capabilities: ProviderCapabilities
  onClose: () => void
  save: (input: Omit<ProviderInput, "id">) => Promise<unknown>
}) {
  const { t } = useI18n()
  const initialFormat: ProviderApiFormat =
    provider?.api_format && capabilities.supported_formats.includes(provider.api_format)
      ? provider.api_format
      : capabilities.default_format

  const [form, setForm] = useState({
    name: provider?.name ?? "",
    apiFormat: initialFormat,
    url: provider?.base_url ?? "",
    key: "",
    model: provider?.model ?? "",
    extraModels: formatExtraModels(provider),
  })
  const [touched, setTouched] = useState<{ name?: boolean; url?: boolean; key?: boolean; model?: boolean }>({})
  const [submitted, setSubmitted] = useState(false)
  const [saving, setSaving] = useState(false)

  const url = form.url.trim()
  const nameError = !form.name.trim() ? t("models.nameRequired") : undefined
  const urlError = !isGatewayUrl(url) ? t("gateway.urlInvalid") : undefined
  const keyError = !provider && !form.key.trim() ? t("gateway.keyRequired") : undefined
  const modelError = capabilities.requires_model && !form.model.trim() ? t("gateway.modelRequired") : undefined

  const shownNameError = submitted || touched.name ? nameError : undefined
  const shownUrlError = submitted || touched.url ? urlError : undefined
  const shownKeyError = submitted || touched.key ? keyError : undefined
  const shownModelError = submitted || touched.model ? modelError : undefined

  const submit = async () => {
    setSubmitted(true)
    const firstInvalidId = nameError
      ? "provider-name"
      : urlError
        ? "provider-url"
        : keyError
          ? "provider-key"
          : modelError
            ? "provider-model"
            : null
    if (firstInvalidId) {
      document.getElementById(firstInvalidId)?.focus()
      return
    }
    setSaving(true)
    const primaryModel = form.model.trim()
    const payload: Omit<ProviderInput, "id"> = {
      ...(provider ? { provider_id: provider.id } : {}),
      name: form.name.trim(),
      base_url: url,
      api_format: form.apiFormat,
      ...(form.key.trim() ? { api_key: form.key.trim() } : {}),
      model: primaryModel,
      ...(capabilities.supports_multi_model
        ? { models: parseProviderModels(primaryModel, form.extraModels) }
        : {}),
    }
    await save(payload)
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
      <Field htmlFor="provider-name" label={t("models.name")} error={shownNameError}>
        <Input
          id="provider-name"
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

      {capabilities.supported_formats.length > 1 && (
        <Field htmlFor="provider-api-format" label={t("models.apiFormat")}>
          <DropdownSelect
            id="provider-api-format"
            value={form.apiFormat}
            label={t("models.apiFormat")}
            size="default"
            className="w-full justify-between border-input bg-input/30 font-normal"
            contentClassName="min-w-52"
            options={capabilities.supported_formats.map((fmt) => ({
              value: fmt,
              label: t(formatLabelKey(fmt)),
            }))}
            onChange={(next) => setForm((f) => ({ ...f, apiFormat: next }))}
          />
        </Field>
      )}

      <Field htmlFor="provider-url" label={t("gateway.url")} error={shownUrlError}>
        <Input
          id="provider-url"
          type="url"
          value={form.url}
          onChange={(e) => setForm((f) => ({ ...f, url: e.target.value }))}
          onBlur={() => setTouched((prev) => ({ ...prev, url: true }))}
          aria-invalid={Boolean(shownUrlError)}
          placeholder="https://api.example.com"
          className="font-mono text-sm"
          required
          spellCheck={false}
          autoComplete="off"
        />
      </Field>

      <Field htmlFor="provider-key" label={t("models.apiKey")} error={shownKeyError}>
        <Input
          id="provider-key"
          type="password"
          value={form.key}
          onChange={(e) => setForm((f) => ({ ...f, key: e.target.value }))}
          onBlur={() => setTouched((prev) => ({ ...prev, key: true }))}
          aria-invalid={Boolean(shownKeyError)}
          placeholder={provider?.has_key ? t("gateway.keySaved") : undefined}
          className="font-mono text-sm"
          required={!provider}
          autoComplete="new-password"
        />
      </Field>

      <Field
        htmlFor="provider-model"
        label={capabilities.requires_model ? t("gateway.model") : t("gateway.modelOptional")}
        error={shownModelError}
      >
        <Input
          id="provider-model"
          value={form.model}
          onChange={(e) => setForm((f) => ({ ...f, model: e.target.value }))}
          onBlur={() => setTouched((prev) => ({ ...prev, model: true }))}
          aria-invalid={Boolean(shownModelError)}
          className="font-mono text-sm"
          required={capabilities.requires_model}
          spellCheck={false}
          autoComplete="off"
        />
      </Field>

      {capabilities.supports_multi_model && (
        <Field
          htmlFor="provider-extra-models"
          label={t("models.extraModels")}
          hint={t("models.extraModelsHint")}
        >
          <Textarea
            id="provider-extra-models"
            value={form.extraModels}
            onChange={(e) => setForm((f) => ({ ...f, extraModels: e.target.value }))}
            placeholder={t("models.extraModelsPlaceholder")}
            className="min-h-16 max-h-32 font-mono text-sm"
            spellCheck={false}
          />
        </Field>
      )}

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

export function ProviderDialog({
  editing,
  capabilities,
  onClose,
  save,
}: {
  editing: Editing
  capabilities: ProviderCapabilities
  onClose: () => void
  save: (input: Omit<ProviderInput, "id">) => Promise<unknown>
}) {
  const { t } = useI18n()
  const provider = editing?.provider ?? null

  return (
    <Dialog open={editing !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent scrollable className="max-h-[85dvh] sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{provider ? t("models.editTitle") : t("models.addTitle")}</DialogTitle>
          <DialogDescription className="sr-only">{provider ? t("models.editTitle") : t("models.addTitle")}</DialogDescription>
        </DialogHeader>
        <ProviderForm provider={provider} capabilities={capabilities} onClose={onClose} save={save} />
      </DialogContent>
    </Dialog>
  )
}

function ImportAccountProviderDialog({
  open,
  onClose,
  capabilities,
  providers,
  encryptionLocked,
  lockedCount,
  onUnlock,
  onImport,
}: {
  open: boolean
  onClose: () => void
  capabilities: ProviderCapabilities
  providers: readonly LocalAccountProvider[]
  encryptionLocked: boolean
  lockedCount: number
  onUnlock: (password: string) => Promise<void>
  onImport: (provider: LocalAccountProvider, switchAfter: boolean) => Promise<void>
}) {
  const { t } = useI18n()
  const [switchAfter, setSwitchAfter] = useState(true)
  const [importingId, setImportingId] = useState<string | null>(null)
  const [password, setPassword] = useState("")
  const [unlocking, setUnlocking] = useState(false)

  const compatible = providers.filter((p) => capabilities.supported_formats.includes(p.apiFormat))

  return (
    <Dialog open={open} onOpenChange={(next) => !next && !importingId && onClose()}>
      <DialogContent scrollable className="max-h-[85dvh] sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("providers.importTitle")}</DialogTitle>
          <DialogDescription>{t("providers.importDesc")}</DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-4">
          {encryptionLocked && (
            <div className="flex flex-col gap-2.5 rounded-2xl bg-card p-3.5">
              <div className="flex items-start gap-2 text-xs text-warning">
                <LockIcon className="mt-0.5 size-3.5 shrink-0" />
                <span>
                  {lockedCount > 0
                    ? t("providers.lockedNotice", { count: lockedCount })
                    : t("providers.lockedNoticeZero")}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <div className="min-w-0 flex-1">
                  <PasswordInput
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder={t("signIn.passwordPlaceholder")}
                    showLabel={t("common.showPassword")}
                    hideLabel={t("common.hidePassword")}
                  />
                </div>
                <Button
                  size="sm"
                  disabled={!password || unlocking}
                  onClick={async () => {
                    setUnlocking(true)
                    try {
                      await onUnlock(password)
                      setPassword("")
                    } catch (err) {
                      toast.error(err instanceof Error ? err.message : String(err))
                    } finally {
                      setUnlocking(false)
                    }
                  }}
                >
                  {unlocking && <LoaderCircleIcon data-icon="inline-start" className="animate-spin" />}
                  {t("providers.unlockAction")}
                </Button>
              </div>
            </div>
          )}

          {compatible.length === 0 ? (
            <p className="py-2 text-sm text-muted-foreground">{t("providers.importEmpty")}</p>
          ) : (
            <div className="divide-y divide-border rounded-2xl bg-card px-3">
              {compatible.map((provider) => {
                const missingRequiredModel = capabilities.requires_model && !provider.model?.trim()
                const summary = formatProviderSummary({
                  base_url: provider.baseUrl,
                  model: provider.model,
                  models: provider.models,
                })
                const busy = importingId === provider.id
                return (
                  <div key={provider.id} className="flex items-center gap-3 py-2.5">
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="truncate text-sm font-medium text-foreground">{provider.name}</span>
                        <Badge variant="secondary" className="h-4.5 px-1.5 text-[10px] font-normal text-muted-foreground">
                          {shortFormatLabel(provider.apiFormat)}
                        </Badge>
                      </div>
                      {summary && <p className="truncate text-xs text-muted-foreground">{summary}</p>}
                      {missingRequiredModel && (
                        <p className="mt-0.5 text-xs text-warning">{t("providers.importNeedModel")}</p>
                      )}
                    </div>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={missingRequiredModel || importingId !== null}
                      onClick={async () => {
                        setImportingId(provider.id)
                        try {
                          await onImport(provider, switchAfter)
                        } catch (err) {
                          toast.error(providerError(err, t))
                        } finally {
                          setImportingId(null)
                        }
                      }}
                    >
                      {busy && <LoaderCircleIcon data-icon="inline-start" className="animate-spin" />}
                      {t("providers.importSubmit")}
                    </Button>
                  </div>
                )
              })}
            </div>
          )}

          {compatible.length > 0 && (
            <label className="flex cursor-pointer items-center gap-2.5 text-sm text-foreground">
              <Checkbox
                checked={switchAfter}
                disabled={importingId !== null}
                onCheckedChange={(v) => setSwitchAfter(Boolean(v))}
              />
              <span>{t("providers.importSwitchNow")}</span>
            </label>
          )}
        </div>

        <DialogFooter>
          <Button type="button" variant="ghost" disabled={importingId !== null} onClick={onClose}>
            {t("common.cancel")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
