"use client"

// In-panel Subpage Editor (`← Model Credentials / {Profile Name}`):
//   Rendered directly inside the Settings dialog right pane (no stacked modal).
//   Supports both custom multi-protocol Profiles (new or edit) and the built-in
//   Tokens Anywhere Profile (site switch, protocol toggles, model overrides, disconnect).

import { useEffect, useMemo, useRef, useState, type MutableRefObject } from "react"
import {
  AlertCircleIcon,
  ArrowLeftIcon,
  ChevronRightIcon,
  DownloadCloudIcon,
  LaptopIcon,
  LoaderCircleIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  SendIcon,
  Trash2Icon,
} from "lucide-react"
import { toast } from "sonner"

import { PasswordInput } from "@/components/auth/password-input"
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
import { AgentIcon } from "@/components/workbench/agent-icon"
import { Card, Group, Row } from "@/components/workbench/settings-parts"
import type { ProfileBindingOverview } from "@/components/workbench/use-device-bindings"
import {
  ALL_PROVIDER_FORMATS,
  formatFullLabel,
  formatShortLabel,
  normalizeBaseUrl,
  normalizeProfileModelEntries,
  probeCustomProfileModels,
  type ModelProviderProfile,
  type ProfileEndpoint,
} from "@/lib/providers/gateway"
import type { AccountProviderInput } from "@/lib/providers/sync"
import type {
  ProfileModelEntry,
  ProfileModelMode,
  ProviderApiFormat,
  ReasoningEffort,
  TokensModelOverrideEntry,
  TokensModelOverrides,
} from "@/lib/types/v3"
import { isGatewayUrl } from "@/lib/workbench/agents"
import { cn } from "@/lib/utils"

const AGENT_DISPLAY_NAMES: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
  pi: "Pi",
  omp: "Oh My Pi",
  opencode: "OpenCode",
  minimax: "MiniMax Code",
  kilo: "Kilo Code",
  kimi: "Kimi Code",
  qwen: "Qwen Code",
  goose: "Goose",
  copilot: "GitHub Copilot",
}

function agentDisplayName(agentId: string): string {
  return AGENT_DISPLAY_NAMES[agentId] ?? agentId
}

interface EndpointDraft {
  enabled: boolean
  baseUrl: string
  useSeparateKey: boolean
  apiKey: string
  hasSavedSeparateKey: boolean
}

function defaultPlaceholderForFormat(format: ProviderApiFormat) {
  switch (format) {
    case "anthropic-messages":
      return "providers.editorEndpointUrlPlaceholderAnthropic" as const
    case "google-generative-ai":
      return "providers.editorEndpointUrlPlaceholderGemini" as const
    default:
      return "providers.editorEndpointUrlPlaceholderOpenai" as const
  }
}

function initEndpointDrafts(profile: ModelProviderProfile | null): Record<ProviderApiFormat, EndpointDraft> {
  const byFormat = new Map(profile?.endpoints.map((ep) => [ep.format, ep]) ?? [])
  const out = {} as Record<ProviderApiFormat, EndpointDraft>
  for (const fmt of ALL_PROVIDER_FORMATS) {
    const existing = byFormat.get(fmt)
    if (existing) {
      out[fmt] = {
        enabled: existing.enabled !== false,
        baseUrl: existing.baseUrl,
        useSeparateKey: Boolean(existing.apiKey),
        apiKey: "",
        hasSavedSeparateKey: Boolean(existing.apiKey),
      }
    } else {
      out[fmt] = {
        enabled: profile === null && fmt === "openai-completions",
        baseUrl: "",
        useSeparateKey: false,
        apiKey: "",
        hasSavedSeparateKey: false,
      }
    }
  }
  return out
}

function buildTokensOverridesFromDraft(
  profile: ModelProviderProfile,
  endpoints: Record<ProviderApiFormat, EndpointDraft>,
  models: readonly ProfileModelEntry[]
): TokensModelOverrides {
  const disabled_formats: ProviderApiFormat[] = []
  for (const ep of profile.endpoints) {
    if (endpoints[ep.format]?.enabled === false) {
      disabled_formats.push(ep.format)
    }
  }
  const modelsMap: Record<string, TokensModelOverrideEntry> = {}
  const manual_models: ProfileModelEntry[] = []

  for (const m of normalizeProfileModelEntries(models)) {
    if (m.source === "manual") {
      manual_models.push(m)
      continue
    }
    const entry: TokensModelOverrideEntry = {
      enabled: m.enabled !== false,
      ...(m.name?.trim() ? { name: m.name.trim() } : { name: null }),
      ...(m.reasoning ? { reasoning: m.reasoning } : { reasoning: null }),
    }
    modelsMap[m.id] = entry
  }

  return {
    models: modelsMap,
    disabled_formats,
    manual_models,
    updated_at: Date.now(),
  }
}

export interface ModelProfileEditorBarState {
  title: string
  dirty: boolean
  saving: boolean
  canApply: boolean
  canSave: boolean
}

export interface ModelProfileEditorActionHandle {
  save: () => void
  apply: () => void
}

export function ModelProfileEditor({
  profile,
  bindingOverview,
  tokensLoading,
  hideHeader = false,
  onNativeBarStateChange,
  nativeActionRef,
  onBack,
  onSaveCustom,
  onSaveTokensOverrides,
  onOpenTokensConnect,
  onRefreshTokens,
  onApply,
  onRemove,
}: {
  /** `null` when creating a new custom Profile. */
  profile: ModelProviderProfile | null
  bindingOverview?: ProfileBindingOverview
  tokensLoading?: boolean
  /** Hides the in-page sticky breadcrumb bar when a native `NavigationStack` owns title, back, and toolbar buttons. */
  hideHeader?: boolean
  onNativeBarStateChange?: (state: ModelProfileEditorBarState) => void
  nativeActionRef?: MutableRefObject<ModelProfileEditorActionHandle | null>
  onBack: () => void
  onSaveCustom: (input: AccountProviderInput) => Promise<ModelProviderProfile | null>
  onSaveTokensOverrides: (overrides: TokensModelOverrides) => Promise<void>
  onOpenTokensConnect: () => void
  onRefreshTokens: () => Promise<void>
  onApply: (profile: ModelProviderProfile) => void
  onRemove: (profile: ModelProviderProfile, revertOnlineAgents: boolean) => Promise<void>
}) {
  const { t } = useI18n()
  const isTokens = profile?.kind === "tokens-anywhere"
  const isNew = profile === null
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const scrollEl = rootRef.current?.closest('[data-slot="split-dialog-scroll"]')
    if (scrollEl) scrollEl.scrollTop = 0
  }, [profile?.id, isNew])

  const [name, setName] = useState(profile?.name ?? "")
  const [defaultKeyInput, setDefaultKeyInput] = useState("")
  const [endpoints, setEndpoints] = useState<Record<ProviderApiFormat, EndpointDraft>>(() =>
    initEndpointDrafts(profile)
  )
  const [modelMode, setModelMode] = useState<ProfileModelMode>(
    isTokens ? "auto" : (profile?.modelMode ?? "manual")
  )
  const [models, setModels] = useState<ProfileModelEntry[]>(() =>
    profile ? profile.models.map((m) => ({ ...m, formats: m.formats ? [...m.formats] : undefined })) : []
  )
  const [modelsFetchedAt, setModelsFetchedAt] = useState<number | undefined>(profile?.modelsFetchedAt)
  const [modelSearch, setModelSearch] = useState("")
  const [manualSupplementId, setManualSupplementId] = useState("")
  const [manualSupplementOpen, setManualSupplementOpen] = useState(false)

  const [probing, setProbing] = useState(false)
  const [probeError, setProbeError] = useState<string | null>(null)
  const [dirty, setDirty] = useState(false)
  const [submitted, setSubmitted] = useState(false)
  const [touchedName, setTouchedName] = useState(false)
  const [saving, setSaving] = useState(false)

  const [removeDialogOpen, setRemoveDialogOpen] = useState(false)
  const [removingBusy, setRemovingBusy] = useState(false)

  const enabledFormats = useMemo(() => {
    if (isTokens && profile) {
      return profile.endpoints
        .filter((ep) => endpoints[ep.format]?.enabled !== false)
        .map((ep) => ep.format)
    }
    return ALL_PROVIDER_FORMATS.filter((fmt) => endpoints[fmt].enabled)
  }, [endpoints, isTokens, profile])

  const reasoningOptions = useMemo<readonly { value: "" | ReasoningEffort; label: string }[]>(
    () => [
      { value: "", label: t("providers.editorModelReasoningDefault") },
      { value: "off", label: t("assistant.thinkingOff") },
      { value: "minimal", label: t("assistant.thinkingMinimal") },
      { value: "low", label: t("assistant.thinkingLow") },
      { value: "medium", label: t("assistant.thinkingMedium") },
      { value: "high", label: t("assistant.thinkingHigh") },
      { value: "xhigh", label: t("assistant.thinkingXhigh") },
      { value: "max", label: t("assistant.thinkingMax") },
    ],
    [t]
  )

  const markDirty = () => setDirty(true)

  const updateEndpoint = (format: ProviderApiFormat, patch: Partial<EndpointDraft>) => {
    setEndpoints((prev) => ({ ...prev, [format]: { ...prev[format], ...patch } }))
    markDirty()
  }

  const updateModel = (index: number, patch: Partial<ProfileModelEntry>) => {
    setModels((prev) => prev.map((m, i) => (i === index ? { ...m, ...patch } : m)))
    markDirty()
  }

  const removeModelAt = (index: number) => {
    setModels((prev) => prev.filter((_, i) => i !== index))
    markDirty()
  }

  const addManualModelRow = () => {
    setModels((prev) => [
      ...prev,
      {
        id: "",
        enabled: true,
        source: "manual",
      },
    ])
    markDirty()
  }

  const toggleModelFormat = (index: number, format: ProviderApiFormat) => {
    setModels((prev) =>
      prev.map((m, i) => {
        if (i !== index) return m
        const current = m.formats && m.formats.length > 0 ? m.formats : [...enabledFormats]
        const next = current.includes(format)
          ? current.filter((f) => f !== format)
          : [...current, format]
        // Keep at least 1 format checked; if all enabled formats are selected, normalize to undefined (= all)
        if (next.length === 0) return m
        const coversAll = enabledFormats.every((f) => next.includes(f))
        return { ...m, formats: coversAll ? undefined : next }
      })
    )
    markDirty()
  }

  const buildDraftEndpoints = (): ProfileEndpoint[] => {
    const existingByFormat = new Map(profile?.endpoints.map((ep) => [ep.format, ep]) ?? [])
    const out: ProfileEndpoint[] = []
    for (const fmt of ALL_PROVIDER_FORMATS) {
      const draft = endpoints[fmt]
      if (!draft.enabled) continue
      const existingEp = existingByFormat.get(fmt)
      const sepKey = draft.useSeparateKey
        ? draft.apiKey.trim() || existingEp?.apiKey || ""
        : ""
      out.push({
        format: fmt,
        baseUrl: normalizeBaseUrl(draft.baseUrl),
        ...(sepKey ? { apiKey: sepKey } : {}),
        enabled: true,
      })
    }
    return out
  }

  const effectiveDefaultKey = defaultKeyInput.trim() || profile?.defaultApiKey || ""

  const nameError = !isTokens && !name.trim() ? t("models.nameRequired") : undefined
  const draftEnabledEndpoints = ALL_PROVIDER_FORMATS.filter((fmt) => endpoints[fmt].enabled)
  let endpointsError: string | undefined
  if (!isTokens) {
    if (draftEnabledEndpoints.length === 0) {
      endpointsError = t("providers.editorEndpointsRequired")
    } else if (draftEnabledEndpoints.some((fmt) => !isGatewayUrl(endpoints[fmt].baseUrl.trim()))) {
      endpointsError = t("gateway.urlInvalid")
    }
  }

  let keyError: string | undefined
  if (!isTokens) {
    const existingByFormat = new Map(profile?.endpoints.map((ep) => [ep.format, ep]) ?? [])
    const everyEndpointHasKey =
      draftEnabledEndpoints.length > 0 &&
      draftEnabledEndpoints.every((fmt) => {
        const d = endpoints[fmt]
        const sepKey = d.useSeparateKey ? d.apiKey.trim() || existingByFormat.get(fmt)?.apiKey : ""
        return Boolean(sepKey || effectiveDefaultKey)
      })
    if (!everyEndpointHasKey) keyError = t("providers.editorKeyRequired")
  }

  const shownNameError = submitted || touchedName ? nameError : undefined
  const shownEndpointsError = submitted ? endpointsError : undefined
  const shownKeyError = submitted ? keyError : undefined

  const handleProbeModels = async () => {
    setProbeError(null)
    if (isTokens) {
      await onRefreshTokens()
      toast.success(t("common.saved"))
      return
    }
    const builtEndpoints = buildDraftEndpoints().filter((ep) => isGatewayUrl(ep.baseUrl))
    if (builtEndpoints.length === 0) {
      setSubmitted(true)
      toast.error(t("providers.editorEndpointsRequired"))
      return
    }
    setProbing(true)
    try {
      const res = await probeCustomProfileModels({
        defaultApiKey: effectiveDefaultKey,
        endpoints: builtEndpoints,
        models,
      })
      const anyOk = res.endpointResults.some((r) => r.ok)
      if (!anyOk) {
        const firstErr = res.endpointResults[0]
        if (firstErr?.errorKind === "auth") {
          setProbeError(t("providers.editorProbeAuthError", { error: firstErr.errorMessage ?? "401" }))
        } else if (firstErr?.errorKind === "cors_or_network") {
          setProbeError(t("providers.editorProbeCorsHint"))
        } else {
          setProbeError(
            t("providers.editorProbeFailed", { error: firstErr?.errorMessage ?? "Unknown error" })
          )
        }
        return
      }
      setModels(res.models)
      setModelsFetchedAt(res.fetchedAt)
      markDirty()
      if (res.discoveredCount === 0) {
        setProbeError(t("providers.editorProbeEmpty"))
      } else {
        toast.success(t("providers.editorProbeDone", { count: res.discoveredCount }))
      }
    } catch (err) {
      setProbeError(
        t("providers.editorProbeFailed", { error: err instanceof Error ? err.message : String(err) })
      )
    } finally {
      setProbing(false)
    }
  }

  const handleAddSupplement = () => {
    const trimmed = manualSupplementId.trim()
    if (!trimmed) return
    if (models.some((m) => m.id === trimmed)) {
      setManualSupplementId("")
      setManualSupplementOpen(false)
      return
    }
    setModels((prev) => [
      {
        id: trimmed,
        enabled: true,
        source: "manual",
      },
      ...prev,
    ])
    setManualSupplementId("")
    setManualSupplementOpen(false)
    markDirty()
  }

  const handleSave = async (): Promise<ModelProviderProfile | null> => {
    setSubmitted(true)
    if (isTokens && profile) {
      setSaving(true)
      try {
        const nextOverrides = buildTokensOverridesFromDraft(profile, endpoints, models)
        await onSaveTokensOverrides(nextOverrides)
        setDirty(false)
        toast.success(
          bindingOverview && bindingOverview.boundAgentsCount > 0
            ? t("providers.editorSavedDriftHint")
            : t("providers.editorSavedToast")
        )
        return profile
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
        return null
      } finally {
        setSaving(false)
      }
    }

    if (nameError) {
      document.getElementById("profile-editor-name")?.focus()
      return null
    }
    if (keyError) {
      document.getElementById("profile-editor-default-key")?.focus()
      return null
    }
    if (endpointsError) {
      return null
    }

    const builtEndpoints = buildDraftEndpoints()
    const cleanedModels = normalizeProfileModelEntries(models)
    setSaving(true)
    try {
      const saved = await onSaveCustom({
        ...(profile ? { id: profile.id } : {}),
        name: name.trim(),
        apiKey: effectiveDefaultKey,
        modelMode,
        endpoints: builtEndpoints,
        modelEntries: cleanedModels,
        ...(modelsFetchedAt ? { modelsFetchedAt } : {}),
      })
      if (saved) {
        setDirty(false)
        setDefaultKeyInput("")
        setModels(saved.models)
        toast.success(
          bindingOverview && bindingOverview.boundAgentsCount > 0
            ? t("providers.editorSavedDriftHint")
            : t("providers.editorSavedToast")
        )
      }
      return saved
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
      return null
    } finally {
      setSaving(false)
    }
  }

  const handleApplyClick = async () => {
    if (dirty || isNew) {
      const saved = await handleSave()
      if (saved) onApply(saved)
      return
    }
    if (profile) onApply(profile)
  }

  const handleConfirmRemove = async (revertOnlineAgents: boolean) => {
    if (!profile) return
    setRemovingBusy(true)
    try {
      await onRemove(profile, revertOnlineAgents)
      setRemoveDialogOpen(false)
      onBack()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setRemovingBusy(false)
    }
  }

  const filteredAutoModels = useMemo(() => {
    const q = modelSearch.trim().toLowerCase()
    return models
      .map((entry, idx) => ({ entry, idx }))
      .filter(({ entry }) => {
        if (!q) return true
        return (
          entry.id.toLowerCase().includes(q) ||
          (entry.name ?? "").toLowerCase().includes(q)
        )
      })
  }, [modelSearch, models])

  const activeOnlineCount = bindingOverview?.activeOnlineCount ?? 0
  const editorTitle = isNew ? t("providers.editorNewTitle") : name.trim() || profile?.name || ""
  const canApply = !isNew
  const canSave = !isTokens || dirty

  const latestHandlersRef = useRef({ handleSave, handleApplyClick })
  latestHandlersRef.current = { handleSave, handleApplyClick }

  useEffect(() => {
    if (!nativeActionRef) return
    nativeActionRef.current = {
      save: () => {
        void latestHandlersRef.current.handleSave()
      },
      apply: () => {
        void latestHandlersRef.current.handleApplyClick()
      },
    }
    return () => {
      nativeActionRef.current = null
    }
  }, [nativeActionRef])

  useEffect(() => {
    onNativeBarStateChange?.({
      title: editorTitle,
      dirty,
      saving,
      canApply,
      canSave,
    })
  }, [canApply, canSave, dirty, editorTitle, onNativeBarStateChange, saving])

  return (
    <div ref={rootRef} className="flex flex-col gap-5">
      {/* Sticky subpage navigation header (hidden when native NavigationStack owns header + actions) */}
      {!hideHeader && (
      <div className="sticky top-0 z-10 -mx-1 flex flex-wrap items-center justify-between gap-2.5 border-b border-border/70 bg-popover/95 px-1 pb-3 backdrop-blur-sm">
        <div className="flex min-w-0 items-center gap-1.5 text-sm">
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-slot="profile-editor-back"
            className="-ml-1.5 gap-1 text-muted-foreground hover:text-foreground"
            onClick={onBack}
          >
            <ArrowLeftIcon className="size-3.5" aria-hidden="true" />
            {t("providers.editorBack")}
          </Button>
          <ChevronRightIcon className="size-3.5 shrink-0 text-muted-foreground/60" aria-hidden="true" />
          <span className="truncate font-medium text-foreground">
            {editorTitle}
          </span>
          {dirty && (
            <Badge variant="outline" className="h-4.5 px-1.5 text-[10px] font-normal text-muted-foreground">
              {t("providers.editorUnsaved")}
            </Badge>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {canApply && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={saving}
              onClick={() => void handleApplyClick()}
            >
              <SendIcon data-icon="inline-start" className="size-3" />
              {t("providers.editorApply")}
            </Button>
          )}
          {canSave && (
            <Button
              type="button"
              size="xs"
              disabled={saving}
              onClick={() => void handleSave()}
            >
              {saving && <LoaderCircleIcon data-icon="inline-start" className="size-3 animate-spin" />}
              {t("providers.editorSave")}
            </Button>
          )}
        </div>
      </div>
      )}

      {/* Section 1: Basic Info / Tokens Connection */}
      <Group title={t("providers.editorBasicTitle")}>
        <Card>
          {isTokens && profile?.tokensMeta ? (
            <>
              <Row
                label={t("providers.editorTokensSite")}
                hint={profile.tokensMeta.siteHost}
              >
                <Button type="button" variant="outline" size="xs" onClick={onOpenTokensConnect}>
                  {t("providers.editorTokensSwitchSite")}
                </Button>
                <Button type="button" variant="ghost" size="xs" onClick={onOpenTokensConnect}>
                  {t("providers.editorTokensReauth")}
                </Button>
              </Row>
              <Row
                label={t("providers.editorTokensStatus")}
                hint={
                  profile.tokensMeta.source === "server"
                    ? t("providers.editorTokensStatusConnected")
                    : t("providers.editorTokensStatusLocal")
                }
              >
                <span className="inline-flex items-center gap-1.5 text-xs text-success">
                  <span className="size-1.5 rounded-full bg-success" aria-hidden="true" />
                  {t("providers.cardConnected")}
                </span>
              </Row>
            </>
          ) : (
            <div className="space-y-4 py-3.5">
              <Field
                htmlFor="profile-editor-name"
                label={t("providers.editorNameLabel")}
                error={shownNameError}
              >
                <Input
                  id="profile-editor-name"
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value)
                    markDirty()
                  }}
                  onBlur={() => setTouchedName(true)}
                  aria-invalid={Boolean(shownNameError)}
                  placeholder={t("providers.editorNamePlaceholder")}
                  maxLength={120}
                  autoComplete="off"
                  autoFocus={isNew}
                />
              </Field>
              <Field
                htmlFor="profile-editor-default-key"
                label={t("providers.editorDefaultKeyLabel")}
                hint={
                  profile?.defaultApiKey
                    ? t("providers.keyHintEdit")
                    : t("providers.editorDefaultKeyHint")
                }
                error={shownKeyError}
              >
                <PasswordInput
                  id="profile-editor-default-key"
                  value={defaultKeyInput}
                  onChange={(e) => {
                    setDefaultKeyInput(e.target.value)
                    markDirty()
                  }}
                  aria-invalid={Boolean(shownKeyError)}
                  placeholder={
                    profile?.defaultApiKey
                      ? t("gateway.keySaved")
                      : t("providers.editorDefaultKeyPlaceholder")
                  }
                  className="font-mono text-sm"
                  autoComplete="new-password"
                  showLabel={t("common.showPassword")}
                  hideLabel={t("common.hidePassword")}
                />
              </Field>
            </div>
          )}
        </Card>
      </Group>

      {/* Section 2: Supported Protocols (progressive disclosure) */}
      <Group
        title={t("providers.editorEndpointsTitle")}
        description={
          isTokens
            ? t("providers.editorEndpointTokensDesc")
            : t("providers.editorEndpointsDesc")
        }
      >
        {shownEndpointsError && (
          <p role="alert" className="text-xs text-destructive">
            {shownEndpointsError}
          </p>
        )}
        <div className="space-y-2.5">
          {isTokens && profile ? (
            <Card>
              {profile.endpoints.map((ep) => {
                const enabled = endpoints[ep.format]?.enabled !== false
                return (
                  <Row
                    key={ep.format}
                    label={
                      <span className="inline-flex items-center gap-2">
                        <span>{formatFullLabel(ep.format)}</span>
                        <Badge variant="secondary" className="h-4.5 px-1.5 text-[10px] font-normal">
                          {formatShortLabel(ep.format)}
                        </Badge>
                      </span>
                    }
                    hint={ep.baseUrl}
                  >
                    <Switch
                      checked={enabled}
                      aria-label={formatFullLabel(ep.format)}
                      onCheckedChange={(checked) => updateEndpoint(ep.format, { enabled: Boolean(checked) })}
                    />
                  </Row>
                )
              })}
            </Card>
          ) : (
            ALL_PROVIDER_FORMATS.map((fmt) => {
              const draft = endpoints[fmt]
              const urlInvalid =
                submitted && draft.enabled && !isGatewayUrl(draft.baseUrl.trim())
              return (
                <div
                  key={fmt}
                  className={cn(
                    "rounded-2xl border bg-card transition-colors",
                    draft.enabled ? "border-border" : "border-border/60 opacity-85"
                  )}
                >
                  <label className="flex cursor-pointer items-center justify-between gap-3 px-4 py-3">
                    <span className="flex min-w-0 items-center gap-2.5">
                      <Checkbox
                        checked={draft.enabled}
                        onCheckedChange={(v) => updateEndpoint(fmt, { enabled: Boolean(v) })}
                      />
                      <span className="text-sm font-medium text-foreground">
                        {formatFullLabel(fmt)}
                      </span>
                    </span>
                    <span className="rounded-full bg-secondary px-2 py-0.5 text-[11px] text-secondary-foreground">
                      {formatShortLabel(fmt)}
                    </span>
                  </label>

                  {draft.enabled && (
                    <div className="space-y-3 border-t border-border/70 px-4 py-3.5">
                      <Field
                        htmlFor={`profile-ep-url-${fmt}`}
                        label={t("providers.editorEndpointUrlLabel")}
                        error={urlInvalid ? t("gateway.urlInvalid") : undefined}
                      >
                        <Input
                          id={`profile-ep-url-${fmt}`}
                          type="url"
                          value={draft.baseUrl}
                          onChange={(e) => updateEndpoint(fmt, { baseUrl: e.target.value })}
                          aria-invalid={urlInvalid}
                          placeholder={t(defaultPlaceholderForFormat(fmt))}
                          className="font-mono text-sm"
                          spellCheck={false}
                          autoComplete="off"
                        />
                      </Field>

                      <div className="space-y-2">
                        <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                          <Checkbox
                            checked={draft.useSeparateKey}
                            onCheckedChange={(v) =>
                              updateEndpoint(fmt, { useSeparateKey: Boolean(v) })
                            }
                          />
                          <span>{t("providers.editorEndpointKeySeparate")}</span>
                        </label>
                        {draft.useSeparateKey && (
                          <PasswordInput
                            id={`profile-ep-key-${fmt}`}
                            value={draft.apiKey}
                            onChange={(e) => updateEndpoint(fmt, { apiKey: e.target.value })}
                            placeholder={
                              draft.hasSavedSeparateKey
                                ? t("gateway.keySaved")
                                : t("providers.editorEndpointKeyPlaceholder")
                            }
                            className="font-mono text-sm"
                            autoComplete="new-password"
                            showLabel={t("common.showPassword")}
                            hideLabel={t("common.hidePassword")}
                          />
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )
            })
          )}
        </div>
      </Group>

      {/* Section 3: Model Directory */}
      <Group
        title={t("providers.editorModelsTitle")}
        description={t("providers.editorModelsDesc")}
        action={
          !isTokens ? (
            <div
              role="tablist"
              aria-label={t("providers.editorModelsTitle")}
              className="inline-flex shrink-0 items-center rounded-full bg-secondary p-0.5 text-xs"
            >
              {(["manual", "auto"] as const).map((mode) => (
                <button
                  key={mode}
                  type="button"
                  role="tab"
                  aria-selected={modelMode === mode}
                  onClick={() => {
                    setModelMode(mode)
                    setProbeError(null)
                    markDirty()
                  }}
                  className={cn(
                    "rounded-full px-3 py-1 font-medium transition-colors",
                    modelMode === mode
                      ? "bg-background text-foreground shadow-xs"
                      : "text-muted-foreground hover:text-foreground"
                  )}
                >
                  {mode === "manual"
                    ? t("providers.editorModeManual")
                    : t("providers.editorModeAuto")}
                </button>
              ))}
            </div>
          ) : undefined
        }
      >
        <Card>
          {modelMode === "auto" ? (
            <div className="space-y-3 py-3.5">
              {/* Auto toolbar */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={probing || Boolean(tokensLoading)}
                    onClick={() => void handleProbeModels()}
                  >
                    {probing || tokensLoading ? (
                      <LoaderCircleIcon data-icon="inline-start" className="size-3 animate-spin" />
                    ) : isTokens ? (
                      <RefreshCwIcon data-icon="inline-start" className="size-3" />
                    ) : (
                      <DownloadCloudIcon data-icon="inline-start" className="size-3" />
                    )}
                    {probing || tokensLoading
                      ? t("providers.editorProbing")
                      : t("providers.editorProbeAction")}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => setManualSupplementOpen((v) => !v)}
                  >
                    <PlusIcon data-icon="inline-start" className="size-3" />
                    {t("providers.editorAddManualSupplement")}
                  </Button>
                </div>
                {models.length > 0 && (
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {t("providers.cardModelsCount", {
                      count: models.filter((m) => m.enabled !== false).length,
                    })}
                  </span>
                )}
              </div>

              {manualSupplementOpen && (
                <div className="flex items-center gap-2">
                  <Input
                    value={manualSupplementId}
                    onChange={(e) => setManualSupplementId(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault()
                        handleAddSupplement()
                      }
                    }}
                    placeholder={t("providers.editorModelIdPlaceholder")}
                    className="h-8 flex-1 font-mono text-xs"
                    spellCheck={false}
                    autoFocus
                  />
                  <Button
                    type="button"
                    size="xs"
                    disabled={!manualSupplementId.trim()}
                    onClick={handleAddSupplement}
                  >
                    {t("providers.editorAddModel")}
                  </Button>
                </div>
              )}

              {probeError && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-xl border border-warning/35 bg-warning/10 px-3 py-2 text-xs text-warning"
                >
                  <AlertCircleIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                  <span className="leading-relaxed">{probeError}</span>
                </div>
              )}

              {models.length > 6 && (
                <div className="relative">
                  <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    value={modelSearch}
                    onChange={(e) => setModelSearch(e.target.value)}
                    placeholder={t("providers.editorModelSearchPlaceholder")}
                    className="h-8 pl-8 text-xs"
                  />
                </div>
              )}

              {models.length === 0 ? (
                <p className="py-2 text-xs leading-relaxed text-muted-foreground">
                  {t("providers.editorModelAutoEmpty")}
                </p>
              ) : filteredAutoModels.length === 0 ? (
                <p className="py-2 text-xs text-muted-foreground">
                  {t("providers.editorModelFilteredEmpty")}
                </p>
              ) : (
                <div className="max-h-72 divide-y divide-border overflow-y-auto pr-1">
                  {filteredAutoModels.map(({ entry, idx }) => {
                    const enabled = entry.enabled !== false
                    const reasoningVal = (entry.reasoning ?? "") as "" | ReasoningEffort
                    const reasoningLabel =
                      reasoningOptions.find((o) => o.value === reasoningVal)?.label ??
                      t("providers.editorModelReasoningDefault")
                    return (
                      <div
                        key={entry.id}
                        className="flex flex-wrap items-center justify-between gap-2.5 py-2.5"
                      >
                        <div className="min-w-[10rem] flex-1 space-y-0.5">
                          <Input
                            value={entry.name ?? ""}
                            placeholder={entry.id}
                            onChange={(e) =>
                              updateModel(idx, { name: e.target.value || undefined })
                            }
                            aria-label={`${entry.id} display name`}
                            className={cn(
                              "h-7 border-transparent bg-transparent px-1.5 text-sm shadow-none transition-colors hover:border-border/70 focus-visible:border-input focus-visible:bg-background",
                              !enabled && "text-muted-foreground"
                            )}
                          />
                          <div className="flex flex-wrap items-center gap-1.5 px-1.5">
                            <span className="truncate font-mono text-[11px] text-muted-foreground">
                              {entry.id}
                            </span>
                            {enabledFormats.length > 1 &&
                              entry.formats &&
                              entry.formats.length > 0 &&
                              entry.formats.map((fmt) => (
                                <span
                                  key={fmt}
                                  className="rounded-full bg-secondary px-1.5 py-0 text-[10px] text-muted-foreground"
                                >
                                  {formatShortLabel(fmt)}
                                </span>
                              ))}
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-2">
                          <DropdownSelect
                            value={reasoningVal}
                            options={reasoningOptions}
                            onChange={(next) =>
                              updateModel(idx, { reasoning: next === "" ? null : next })
                            }
                            label={`${entry.id} ${t("providers.editorModelReasoning")}`}
                            variant="ghost"
                            size="xs"
                            align="end"
                            disabled={!enabled}
                            className="text-xs text-muted-foreground hover:text-foreground"
                          >
                            {t("providers.editorModelReasoning")}: {reasoningLabel}
                          </DropdownSelect>
                          <Switch
                            checked={enabled}
                            aria-label={entry.name || entry.id}
                            onCheckedChange={(checked) =>
                              updateModel(idx, { enabled: Boolean(checked) })
                            }
                          />
                          {entry.source === "manual" && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-xs"
                              aria-label={t("providers.editorModelRemove")}
                              onClick={() => removeModelAt(idx)}
                            >
                              <Trash2Icon className="size-3.5 text-muted-foreground hover:text-destructive" />
                            </Button>
                          )}
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          ) : (
            /* Manual model directory */
            <div className="space-y-3 py-3.5">
              {models.length === 0 ? (
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {t("providers.editorModelManualEmpty")}
                </p>
              ) : (
                <div className="divide-y divide-border">
                  {models.map((entry, idx) => {
                    const reasoningVal = (entry.reasoning ?? "") as "" | ReasoningEffort
                    const activeFormats =
                      entry.formats && entry.formats.length > 0 ? entry.formats : enabledFormats
                    return (
                      <div key={idx} className="space-y-2 py-2.5 first:pt-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <Input
                            value={entry.id}
                            onChange={(e) => updateModel(idx, { id: e.target.value })}
                            placeholder={t("providers.editorModelIdPlaceholder")}
                            className="h-8 min-w-[10rem] flex-[1.3] font-mono text-xs"
                            spellCheck={false}
                            autoComplete="off"
                          />
                          <Input
                            value={entry.name ?? ""}
                            onChange={(e) =>
                              updateModel(idx, { name: e.target.value || undefined })
                            }
                            placeholder={t("providers.editorModelNamePlaceholder")}
                            className="h-8 min-w-[8rem] flex-1 text-xs"
                            autoComplete="off"
                          />
                          <DropdownSelect
                            value={reasoningVal}
                            options={reasoningOptions}
                            onChange={(next) =>
                              updateModel(idx, { reasoning: next === "" ? null : next })
                            }
                            label={t("providers.editorModelReasoning")}
                            variant="outline"
                            size="xs"
                            className="shrink-0"
                          />
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            aria-label={t("providers.editorModelRemove")}
                            onClick={() => removeModelAt(idx)}
                          >
                            <Trash2Icon className="size-3.5 text-muted-foreground hover:text-destructive" />
                          </Button>
                        </div>

                        {enabledFormats.length > 1 && (
                          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                            <span className="text-muted-foreground">
                              {t("providers.editorModelFormats")}:
                            </span>
                            {enabledFormats.map((fmt) => {
                              const selected = activeFormats.includes(fmt)
                              return (
                                <button
                                  key={fmt}
                                  type="button"
                                  aria-pressed={selected}
                                  onClick={() => toggleModelFormat(idx, fmt)}
                                  className={cn(
                                    "rounded-full border px-2 py-0.5 text-[11px] transition-colors",
                                    selected
                                      ? "border-foreground/25 bg-secondary font-medium text-foreground"
                                      : "border-border/60 bg-transparent text-muted-foreground hover:text-foreground"
                                  )}
                                >
                                  {formatShortLabel(fmt)}
                                </button>
                              )
                            })}
                          </div>
                        )}
                      </div>
                    )
                  })}
                </div>
              )}

              <div>
                <Button type="button" variant="outline" size="xs" onClick={addManualModelRow}>
                  <PlusIcon data-icon="inline-start" className="size-3" />
                  {t("providers.editorAddModel")}
                </Button>
              </div>
            </div>
          )}
        </Card>
      </Group>

      {/* Section 4: Applied devices summary */}
      {!isNew && profile && (
        <Group
          title={t("providers.editorAppliedTitle")}
          action={
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => void handleApplyClick()}
            >
              {t("providers.editorApply")}
            </Button>
          }
        >
          <Card>
            {!bindingOverview || bindingOverview.entries.length === 0 ? (
              <p className="py-3.5 text-xs text-muted-foreground">
                {t("providers.editorAppliedEmpty")}
              </p>
            ) : (
              bindingOverview.entries.map((item) => (
                <div
                  key={`${item.deviceId}::${item.agentId}::${item.binding.local_provider_id}`}
                  className="flex flex-wrap items-center justify-between gap-2 py-3"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <AgentIcon agent={item.agentId} className="size-3.5 shrink-0" />
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 text-sm text-foreground">
                        <span className="font-medium">{agentDisplayName(item.agentId)}</span>
                        <span className="text-muted-foreground">·</span>
                        <span className="inline-flex items-center gap-1 truncate text-xs text-muted-foreground">
                          <LaptopIcon className="size-3 shrink-0" aria-hidden="true" />
                          {item.deviceName}
                        </span>
                      </div>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <span className="rounded-full bg-secondary px-2 py-0.5 text-[11px] text-secondary-foreground">
                      {formatShortLabel(item.binding.source_format)}
                    </span>
                    {item.drift?.outdated ? (
                      <Badge variant="warning" className="h-4.5 px-1.5 text-[10px] font-normal">
                        {t("providers.editorAppliedOutdated")}
                      </Badge>
                    ) : item.binding.is_current ? (
                      <Badge variant="secondary" className="h-4.5 gap-1 px-1.5 text-[10px] font-normal">
                        <span className="size-1.5 rounded-full bg-success" aria-hidden="true" />
                        {t("providers.editorAppliedActive")}
                      </Badge>
                    ) : (
                      <Badge variant="outline" className="h-4.5 px-1.5 text-[10px] font-normal text-muted-foreground">
                        {t("providers.editorAppliedSaved")}
                      </Badge>
                    )}
                  </div>
                </div>
              ))
            )}
          </Card>
        </Group>
      )}

      {/* Section 5: Danger zone (remove custom profile or disconnect Tokens Anywhere) */}
      {!isNew && profile && (
        <Group title={t("providers.editorDangerTitle")}>
          <Card>
            <div className="flex flex-col gap-3 py-3 sm:flex-row sm:items-center sm:justify-between">
              <p className="min-w-0 flex-1 text-xs leading-relaxed text-muted-foreground">
                {t("providers.editorRemoveChoiceDesc")}
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="w-fit shrink-0 text-destructive hover:text-destructive"
                onClick={() => setRemoveDialogOpen(true)}
              >
                <Trash2Icon data-icon="inline-start" className="size-3.5" />
                {isTokens
                  ? t("providers.editorDisconnectTokensButton")
                  : t("providers.editorRemoveButton", { name: profile.name })}
              </Button>
            </div>
          </Card>
        </Group>
      )}

      {/* Two-choice Remove / Disconnect Dialog */}
      <Dialog
        open={removeDialogOpen}
        onOpenChange={(open) => {
          if (!open && !removingBusy) setRemoveDialogOpen(false)
        }}
      >
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>
              {isTokens
                ? t("providers.editorDisconnectChoiceTitle")
                : t("providers.editorRemoveChoiceTitle", { name: profile?.name ?? "" })}
            </DialogTitle>
            <DialogDescription>{t("providers.editorRemoveChoiceDesc")}</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-2 pt-1">
            <Button
              type="button"
              variant="outline"
              disabled={removingBusy}
              className="w-full justify-start text-destructive hover:text-destructive"
              onClick={() => void handleConfirmRemove(false)}
            >
              {removingBusy && <LoaderCircleIcon data-icon="inline-start" className="size-3.5 animate-spin" />}
              {t("providers.editorRemoveKeepDevices")}
            </Button>
            {activeOnlineCount > 0 && (
              <Button
                type="button"
                variant="destructive"
                disabled={removingBusy}
                className="w-full justify-start"
                onClick={() => void handleConfirmRemove(true)}
              >
                {removingBusy && <LoaderCircleIcon data-icon="inline-start" className="size-3.5 animate-spin" />}
                {t("providers.editorRemoveRevertDevices", { count: activeOnlineCount })}
              </Button>
            )}
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              disabled={removingBusy}
              onClick={() => setRemoveDialogOpen(false)}
            >
              {t("common.cancel")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
