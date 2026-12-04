"use client"

// An agent's settings on one device (`aa.v3.Agents`):
// - General: enable/disable, live process status + Restart + restart_required banner, start check, sign-in, remove (custom)
// - Models: CC Switch providers + subscription usage (for supported built-in agents)
// - Launch: hydrated from `aa.v3.Agents/get_settings`, separating read-only detected executable from optional command override, args, and write-only env vars
import { useEffect, useRef, useState } from "react"
import { DeadlineExceededError } from "meshcall/web"
import {
  AlertTriangleIcon,
  CpuIcon,
  FolderIcon,
  LoaderCircleIcon,
  RotateCwIcon,
  SlidersHorizontalIcon,
  SquareTerminalIcon,
  Trash2Icon,
} from "lucide-react"
import { toast } from "sonner"

import { ConfirmDialog } from "@/components/console/confirm-dialog"
import { useI18n } from "@/components/i18n-provider"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { AgentIcon } from "@/components/workbench/agent-icon"
import { AgentModels } from "@/components/workbench/agent-models"
import { AgentSignInDialog, type SignInTarget } from "@/components/workbench/agent-sign-in-dialog"
import { EnvEditor, hasEnvChanges, NO_ENV_CHANGES } from "@/components/workbench/env-editor"
import { FolderPickerDialog } from "@/components/workbench/folder-picker"
import { Card, Group, Row } from "@/components/workbench/settings-parts"
import { SplitDialog, type SplitSection } from "@/components/workbench/split-dialog"
import { inspectRpcError } from "@/lib/errors/rpc-error"
import type { AgentSettings as GeneratedAgentSettings } from "@/lib/generated/agents"
import type { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { AgentEntry, AgentUpdate, DeviceRecord } from "@/lib/types/v3"
import { joinArgs, splitArgs } from "@/lib/workbench/args"
import { deviceInfoCache } from "@/lib/workbench/device-info"
import { signInNeeded, signInText, type SignInNeeded } from "@/lib/workbench/sign-in"
import { tildePath } from "@/lib/workbench/tree"

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">

type Check =
  | { status: "idle" }
  | { status: "starting" }
  | { status: "ready" }
  | { status: "failed"; reason: string; message: string; signIn: SignInNeeded | null }

function buildLaunchForm(entry: AgentEntry | null, loaded?: GeneratedAgentSettings | null) {
  const commandOverride =
    loaded !== undefined
      ? (loaded?.command ?? "")
      : entry?.custom
        ? (entry.command_override ?? entry.command ?? "")
        : (entry?.command_override ?? "")
  const args = loaded !== undefined ? (loaded?.args ?? []) : (entry?.args ?? [])
  return {
    name: entry?.name ?? "",
    commandOverride,
    args: joinArgs(args),
  }
}

export function AgentSettingsDialog({
  open,
  onOpenChange,
  tunnelManager,
  device,
  agent,
  entry,
  managed,
  checkNow = false,
  onEntry,
  onStopped,
  onRemoved,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  agent: { id: string; name: string }
  entry: AgentEntry | null
  managed: boolean
  checkNow?: boolean
  onEntry: (entry: AgentEntry) => void
  onStopped: () => void
  onRemoved: () => void
}) {
  const [openings, setOpenings] = useState(0)
  const [wasOpen, setWasOpen] = useState(open)
  if (open !== wasOpen) {
    setWasOpen(open)
    if (open) setOpenings((n) => n + 1)
  }
  return (
    <AgentSettingsBody
      key={`${device?.id}:${agent.id}:${openings}`}
      open={open}
      onOpenChange={onOpenChange}
      tunnelManager={tunnelManager}
      device={device}
      agent={agent}
      entry={entry}
      managed={managed}
      checkNow={checkNow && open}
      onEntry={onEntry}
      onStopped={onStopped}
      onRemoved={onRemoved}
    />
  )
}

type AgentSection = "general" | "models" | "launch"

function AgentSettingsBody({
  open,
  onOpenChange,
  tunnelManager,
  device,
  agent,
  entry,
  managed,
  checkNow,
  onEntry,
  onStopped,
  onRemoved,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  agent: { id: string; name: string }
  entry: AgentEntry | null
  managed: boolean
  checkNow: boolean
  onEntry: (entry: AgentEntry) => void
  onStopped: () => void
  onRemoved: () => void
}) {
  const { t } = useI18n()
  const { refreshDeviceProjects } = useWorkbench()
  const online = device?.presence === "online"
  const name = entry?.name ?? agent.name

  const [loadedSettings, setLoadedSettings] = useState<GeneratedAgentSettings | null>(null)
  const targetSettingsKey = open && managed && tunnelManager && device && online ? `${device.id}:${agent.id}` : null
  const [loadedSettingsKey, setLoadedSettingsKey] = useState<string | null>(null)
  const loadingSettings = targetSettingsKey !== null && loadedSettingsKey !== targetSettingsKey
  const [form, setForm] = useState(() => buildLaunchForm(entry))
  const [env, setEnv] = useState(NO_ENV_CHANGES)
  const [newScratchDir, setNewScratchDir] = useState("")
  const [savingScratch, setSavingScratch] = useState(false)
  const [browseScratchOpen, setBrowseScratchOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  const [restarting, setRestarting] = useState(false)
  const [confirmReset, setConfirmReset] = useState(false)
  const [confirmRemove, setConfirmRemove] = useState(false)
  const [removing, setRemoving] = useState(false)
  const [check, setCheck] = useState<Check>({ status: "idle" })
  const [signIn, setSignIn] = useState<SignInTarget | null>(null)
  const [section, setSection] = useState<AgentSection | null>(null)

  // Hydrate persisted overrides (command, args, env_keys, provider_id) from `aa.v3.Agents/get_settings`.
  useEffect(() => {
    if (!targetSettingsKey || !tunnelManager || !device) return
    let alive = true
    void tunnelManager
      .getAgentSettings(device, agent.id)
      .then((res) => {
        if (!alive) return
        setLoadedSettings(res)
        setForm(buildLaunchForm(entry, res))
      })
      .catch(() => undefined)
      .finally(() => {
        if (alive) setLoadedSettingsKey(targetSettingsKey)
      })
    return () => {
      alive = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agent.id, device, targetSettingsKey, tunnelManager])

  const savedEnvKeys = loadedSettings?.env_keys ?? entry?.env_keys ?? []
  const savedCommandOverride =
    loadedSettings !== null
      ? (loadedSettings.command ?? "")
      : entry?.custom
        ? (entry.command_override ?? entry.command ?? "")
        : (entry?.command_override ?? "")
  const savedArgs = loadedSettings !== null ? (loadedSettings.args ?? []) : (entry?.args ?? [])
  const effectiveScratchDirs = loadedSettings?.scratch_dirs ?? entry?.scratch_dirs ?? []
  const defaultScratchDirs = loadedSettings?.default_scratch_dirs ?? entry?.default_scratch_dirs ?? []
  const scratchCustomized =
    effectiveScratchDirs.length !== defaultScratchDirs.length ||
    effectiveScratchDirs.some((dir, idx) => dir !== defaultScratchDirs[idx])
  const customized = Boolean(
    loadedSettings
      ? loadedSettings.command !== null ||
          loadedSettings.args !== null ||
          loadedSettings.env_keys.length > 0 ||
          loadedSettings.provider_id !== null
      : entry?.customized
  )

  const dirty =
    entry !== null &&
    ((entry.custom === true && form.name.trim() !== entry.name) ||
      form.commandOverride.trim() !== savedCommandOverride ||
      joinArgs(splitArgs(form.args)) !== joinArgs(savedArgs) ||
      hasEnvChanges(env))

  const update = async (patch: Omit<AgentUpdate, "id">) => {
    if (!tunnelManager || !device) return null
    try {
      const next = await tunnelManager.updateAgent(device, { id: agent.id, ...patch })
      onEntry(next)
      const fresh = await tunnelManager.getAgentSettings(device, agent.id).catch(() => null)
      if (fresh) setLoadedSettings(fresh)
      return next
    } catch (err) {
      const info = inspectRpcError(err)
      toast.error(
        info.reason === "program_not_found"
          ? t("install.programNotFound")
          : info.reason === "program_path_relative"
            ? t("install.programRelative")
            : info.reason === "agent_name_taken"
              ? t("addAgent.nameTaken")
              : info.reason === "command_not_found"
                ? t("addAgent.commandNotFound", { command: patch.command ?? "" })
                : info.reason === "scratch_dir_too_broad"
                  ? t("agent.scratchDirsTooBroad")
                  : info.message
      )
      return null
    }
  }

  const saveScratchDirs = async (nextDirs: string[] | null) => {
    if (!tunnelManager || !device) return
    setSavingScratch(true)
    const next = await update({ scratch_dirs: nextDirs })
    setSavingScratch(false)
    if (!next) return
    const resolvedDirs = next.scratch_dirs ?? []
    deviceInfoCache.patchAgentScratchDirs(tunnelManager, device.id, agent.id, resolvedDirs)
    void refreshDeviceProjects(device.id)
    toast.success(t("common.saved"))
  }

  const addScratchDir = async (rawPath: string) => {
    const trimmed = rawPath.trim()
    if (!trimmed) return
    const next = [...effectiveScratchDirs, trimmed]
    setNewScratchDir("")
    await saveScratchDirs(next)
  }

  const save = async () => {
    if (!entry) return
    const nextCmd = form.commandOverride.trim()
    if (entry.custom && !nextCmd) {
      toast.error(t("agent.commandRequired"))
      return
    }
    if (entry.custom && !form.name.trim()) {
      toast.error(t("addAgent.nameRequired"))
      return
    }
    setSaving(true)
    const envPatch: Record<string, string | null> = { ...env.set }
    for (const key of env.removed) envPatch[key] = null
    const nextArgs = splitArgs(form.args)
    const next = await update({
      ...(entry.custom && form.name.trim() !== entry.name ? { name: form.name.trim() } : {}),
      ...(nextCmd !== savedCommandOverride ? { command: nextCmd ? nextCmd : null } : {}),
      ...(joinArgs(nextArgs) !== joinArgs(savedArgs)
        ? { args: nextArgs.length > 0 ? nextArgs : null }
        : {}),
      ...(Object.keys(envPatch).length ? { env: envPatch } : {}),
    })
    setSaving(false)
    if (!next) return
    const fresh = await tunnelManager?.getAgentSettings(device!, agent.id).catch(() => null)
    if (fresh) setLoadedSettings(fresh)
    setForm(buildLaunchForm(next, fresh ?? undefined))
    setEnv(NO_ENV_CHANGES)
    toast.success(next.restart_required ? t("agent.savedRestart") : t("common.saved"))
  }

  const reset = async () => {
    setConfirmReset(false)
    const next = await update({ reset: true, existing_env_keys: savedEnvKeys })
    if (!next) return
    const fresh = await tunnelManager?.getAgentSettings(device!, agent.id).catch(() => null)
    if (fresh) setLoadedSettings(fresh)
    setForm(buildLaunchForm(next, fresh ?? undefined))
    setEnv(NO_ENV_CHANGES)
    toast.success(t("common.saved"))
  }

  const remove = async () => {
    if (!tunnelManager || !device) return
    setRemoving(true)
    try {
      await tunnelManager.removeAgent(device, agent.id, (entry?.busy ?? 0) > 0)
      toast.success(t("agent.removed", { agent: name }))
      onRemoved()
    } catch (err) {
      toast.error(inspectRpcError(err).message)
      setRemoving(false)
      setConfirmRemove(false)
    }
  }

  const restart = async () => {
    if (!tunnelManager || !device) return
    setRestarting(true)
    try {
      const next = await tunnelManager.restartAgent(device, agent.id)
      onEntry(next)
      toast.success(t("agent.restarted"))
      onStopped()
    } catch (err) {
      toast.error(inspectRpcError(err).message)
    } finally {
      setRestarting(false)
    }
  }

  const runCheck = async () => {
    if (!tunnelManager || !device) return
    setCheck({ status: "starting" })
    for (;;) {
      try {
        await tunnelManager.prepareSession(device, { agent: agent.id })
        setCheck({ status: "ready" })
        onStopped()
        return
      } catch (err) {
        if (err instanceof DeadlineExceededError) continue
        const info = inspectRpcError(err)
        setCheck({
          status: "failed",
          reason: info.reason ?? info.aapCode ?? info.code ?? "error",
          message: info.message,
          signIn: signInNeeded(err),
        })
        return
      }
    }
  }

  const checked = useRef(false)
  useEffect(() => {
    if (!checkNow || checked.current) return
    checked.current = true
    queueMicrotask(() => void runCheck())
  })

  const signInMethods = (check.status === "failed" ? check.signIn?.methods : undefined) ?? entry?.sign_in ?? []
  let checkText: string | null = null
  if (check.status === "failed") {
    checkText =
      check.reason === "agent_auth_required"
        ? signInText(t, name, check.signIn)
        : check.reason === "agent_disabled"
          ? t("agent.disabledHint")
          : check.reason === "agent_not_installed"
            ? t("newConv.agentNotInstalled", { agent: name })
            : t("newConv.agentStartFailed", { agent: name, error: check.message })
  }

  const sections: SplitSection<AgentSection>[] = [
    { id: "general", label: t("settings.nav.general"), Icon: SlidersHorizontalIcon },
    ...(entry?.cc_switch || entry?.usage ? [{ id: "models" as const, label: t("agent.models"), Icon: CpuIcon }] : []),
    ...(managed && entry ? [{ id: "launch" as const, label: t("agent.launch"), Icon: SquareTerminalIcon }] : []),
  ]
  const shown = (sections.find((s) => s.id === section) ?? sections[0]).id
  const formSection = shown === "launch" || (shown === "general" && entry?.custom === true)

  const processLabel = !entry
    ? t("common.loading")
    : entry.status === "starting"
      ? t("device.agentStarting")
      : entry.sleeping
        ? t("device.agentSleeping")
        : entry.status === "error"
          ? t("device.agentError", { error: entry.last_error ?? "" })
          : entry.running > 0
            ? entry.sessions === 0
              ? t("agent.runningIdle")
              : t("agent.runningCount", { count: entry.sessions ?? entry.running })
            : t("agent.notRunning")

  return (
    <>
      <SplitDialog
        open={open}
        onOpenChange={onOpenChange}
        title={name}
        heading={
          <span className="flex min-w-0 items-center gap-3">
            <AgentIcon agent={agent.id} name={name} className="size-6 shrink-0" />
            <span className="min-w-0">
              <span className="block truncate">{name}</span>
              <span className="block truncate text-xs font-normal text-muted-foreground">
                {entry ? (entry.builtin ? t("agent.builtin") : t("agent.custom")) : agent.id}
                {entry?.protocol ? ` · ${entry.protocol.toUpperCase()}` : ""}
                {customized ? ` · ${t("agent.customized")}` : ""}
              </span>
            </span>
          </span>
        }
        description={t("agent.dialogDesc", { agent: name })}
        sections={sections}
        section={section}
        onSection={setSection}
        footer={
          managed && (formSection || dirty) ? (
            <div className="flex items-center justify-end gap-2">
              {dirty && <span className="mr-auto text-xs text-muted-foreground">{t("agent.unsaved")}</span>}
              <Button size="sm" disabled={!dirty || saving || !online} onClick={() => void save()}>
                {saving && <LoaderCircleIcon className="size-3.5 animate-spin" />}
                {t("common.save")}
              </Button>
            </div>
          ) : undefined
        }
      >
        <div className="space-y-6">
          {entry?.restart_required && entry.enabled && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-warning/10 px-4 py-3 text-sm">
              <div className="flex min-w-0 items-start gap-2.5">
                <AlertTriangleIcon className="mt-0.5 size-4 shrink-0 text-warning" />
                <div className="min-w-0">
                  <p className="font-medium text-foreground">{t("agent.restartRequiredTitle")}</p>
                  <p className="text-xs text-muted-foreground">{t("agent.restartRequiredHint")}</p>
                </div>
              </div>
              <Button size="sm" variant="outline" disabled={!online || restarting} onClick={() => void restart()}>
                {restarting ? <LoaderCircleIcon className="size-3.5 animate-spin" /> : <RotateCwIcon className="size-3.5" />}
                {t("agent.restartNow")}
              </Button>
            </div>
          )}

          {shown === "general" && (
            <>
              {!managed && <p className="text-sm text-muted-foreground">{t("agent.unmanaged")}</p>}
              {managed && (
                <Group>
                  <Card>
                    {entry?.custom && (
                      <div className="space-y-1.5 py-3">
                        <label className="text-sm text-foreground" htmlFor="agent-name">
                          {t("addAgent.name")}
                        </label>
                        <Input
                          id="agent-name"
                          value={form.name}
                          onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                          maxLength={128}
                          autoComplete="off"
                        />
                      </div>
                    )}
                    <Row label={t("agent.enabled")} hint={t("agent.enabledHint")}>
                      <Switch
                        checked={entry?.enabled ?? true}
                        disabled={!entry || !online}
                        onCheckedChange={(v) => void update({ enabled: Boolean(v) })}
                        aria-label={t("agent.enabled")}
                      />
                    </Row>
                  </Card>
                </Group>
              )}
              <Group title={managed ? t("agent.running") : undefined}>
                <Card>
                  {managed && (
                    <Row
                      label={processLabel}
                      hint={entry?.version ? `v${entry.version}` : t("agent.runningHint")}
                    >
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={!entry || !entry.enabled || restarting || !online}
                        onClick={() => void restart()}
                      >
                        {restarting ? <LoaderCircleIcon className="size-3.5 animate-spin" /> : <RotateCwIcon className="size-3.5" />}
                        {t("agent.restartNow")}
                      </Button>
                    </Row>
                  )}
                  <Row label={t("agent.check")} hint={checkText ?? (check.status === "ready" ? t("agent.checkOk") : t("agent.checkHint"))}>
                    <Button variant="outline" size="sm" disabled={!online || check.status === "starting"} onClick={() => void runCheck()}>
                      {check.status === "starting" && <LoaderCircleIcon className="size-3.5 animate-spin" />}
                      {t("agent.start")}
                    </Button>
                  </Row>
                  <Row label={t("agentSignIn.row")} hint={t("agentSignIn.rowHint")}>
                    <Button variant="outline" size="sm" disabled={!online} onClick={() => setSignIn({ id: agent.id, name, methods: signInMethods })}>
                      {t("agentSignIn.action")}
                    </Button>
                  </Row>
                </Card>
              </Group>
              {managed && entry && (
                <Group
                  title={t("agent.scratchDirs")}
                  description={t("agent.scratchDirsHint")}
                  action={
                    scratchCustomized && (
                      <Button
                        variant="ghost"
                        size="xs"
                        className="text-muted-foreground"
                        disabled={!online || savingScratch}
                        onClick={() => void saveScratchDirs(null)}
                      >
                        {t("agent.reset")}
                      </Button>
                    )
                  }
                >
                  <Card>
                    {loadingSettings && !loadedSettings && entry.scratch_dirs === undefined ? (
                      <div role="status" aria-busy="true" className="flex items-center justify-between gap-3 py-3">
                        <span className="sr-only">{t("common.loading")}</span>
                        <Skeleton className="h-4 w-44 rounded-full bg-foreground/10" />
                        <Skeleton className="size-4 rounded-full bg-foreground/10" />
                      </div>
                    ) : effectiveScratchDirs.length === 0 ? (
                      <p className="py-3 text-sm text-muted-foreground">{t("agent.scratchDirsEmpty")}</p>
                    ) : (
                      effectiveScratchDirs.map((dir) => (
                        <div key={dir} className="flex items-center justify-between gap-3 py-2.5">
                          <span className="flex min-w-0 items-center gap-2.5">
                            <FolderIcon className="size-4 shrink-0 text-muted-foreground" />
                            <code className="min-w-0 truncate font-mono text-xs text-foreground" title={dir}>
                              {tildePath(dir)}
                            </code>
                          </span>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon-xs"
                            aria-label={t("agent.scratchDirsRemove", { path: tildePath(dir) })}
                            disabled={!online || savingScratch}
                            onClick={() => void saveScratchDirs(effectiveScratchDirs.filter((d) => d !== dir))}
                          >
                            <Trash2Icon className="size-3.5 text-muted-foreground" />
                          </Button>
                        </div>
                      ))
                    )}
                    <div className="flex items-center gap-2 py-2.5">
                      <Input
                        value={newScratchDir}
                        onChange={(e) => setNewScratchDir(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
                          if (e.key === "Enter") {
                            e.preventDefault()
                            void addScratchDir(newScratchDir)
                          }
                        }}
                        placeholder={t("agent.scratchDirsPlaceholder")}
                        aria-label={t("agent.scratchDirs")}
                        disabled={!online || savingScratch}
                        className="h-8 flex-1 font-mono text-xs"
                        spellCheck={false}
                        autoComplete="off"
                      />
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={!online || savingScratch}
                        onClick={() => setBrowseScratchOpen(true)}
                      >
                        <FolderIcon className="size-3.5" />
                        {t("newConv.browse")}
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={!online || savingScratch || !newScratchDir.trim()}
                        onClick={() => void addScratchDir(newScratchDir)}
                      >
                        {t("agent.envAdd")}
                      </Button>
                    </div>
                  </Card>
                </Group>
              )}
              {entry?.custom && (
                <Group>
                  <Card>
                    <Row label={t("agent.remove")} hint={t("agent.removeHint")}>
                      <Button
                        variant="outline"
                        size="sm"
                        className="text-destructive hover:text-destructive"
                        disabled={!online || removing}
                        onClick={() => setConfirmRemove(true)}
                      >
                        {t("agent.remove")}
                      </Button>
                    </Row>
                  </Card>
                </Group>
              )}
            </>
          )}

          {shown === "models" && entry && (
            <AgentModels
              tunnelManager={tunnelManager}
              device={device}
              agentId={agent.id}
              name={name}
              entry={entry}
              online={online}
              update={update}
              onSignIn={() => setSignIn({ id: agent.id, name, methods: signInMethods })}
            />
          )}

          {shown === "launch" && entry && (
            <Group
              description={t("agent.launchHint")}
              action={
                customized && (
                  <Button variant="ghost" size="xs" className="text-muted-foreground" onClick={() => setConfirmReset(true)}>
                    {t("agent.reset")}
                  </Button>
                )
              }
            >
              <Card>
                {loadingSettings && !loadedSettings ? (
                  <div role="status" aria-busy="true" className="divide-y divide-border">
                    <span className="sr-only">{t("common.loading")}</span>
                    <div aria-hidden="true" className="space-y-2 py-3">
                      <Skeleton className="h-4 w-24 rounded-full bg-foreground/10" />
                      <Skeleton className="h-9 w-full rounded-full bg-foreground/10" />
                    </div>
                    <div aria-hidden="true" className="space-y-2 py-3">
                      <Skeleton className="h-4 w-16 rounded-full bg-foreground/10" />
                      <Skeleton className="h-9 w-full rounded-full bg-foreground/10" />
                    </div>
                    <div aria-hidden="true" className="space-y-2 py-3">
                      <Skeleton className="h-4 w-20 rounded-full bg-foreground/10" />
                      <Skeleton className="h-8 w-3/4 rounded-full bg-foreground/10" />
                    </div>
                  </div>
                ) : (
                  <>
                    {entry.builtin && entry.program && (
                      <Row label={t("agent.detectedProgram")}>
                        <code className="max-w-xs truncate font-mono text-xs text-muted-foreground" title={entry.program}>
                          {entry.program}
                        </code>
                      </Row>
                    )}
                    <div className="space-y-1.5 py-3">
                      <label className="text-sm text-foreground" htmlFor="agent-command">
                        {entry.custom ? t("agent.command") : t("agent.commandOverride")}
                      </label>
                      <Input
                        id="agent-command"
                        value={form.commandOverride}
                        onChange={(e) => setForm((f) => ({ ...f, commandOverride: e.target.value }))}
                        placeholder={entry.custom ? undefined : t("agent.commandOverridePlaceholder")}
                        className="font-mono text-sm"
                        spellCheck={false}
                      />
                      {!entry.custom && (
                        <p className="text-xs text-muted-foreground">{t("agent.commandOverrideHint")}</p>
                      )}
                    </div>
                    <div className="space-y-1.5 py-3">
                      <label className="text-sm text-foreground" htmlFor="agent-args">
                        {t("agent.args")}
                      </label>
                      <Input
                        id="agent-args"
                        value={form.args}
                        onChange={(e) => setForm((f) => ({ ...f, args: e.target.value }))}
                        className="font-mono text-sm"
                        spellCheck={false}
                      />
                    </div>
                    <EnvEditor saved={savedEnvKeys} draft={env} onDraft={setEnv} />
                  </>
                )}
              </Card>
            </Group>
          )}
        </div>
      </SplitDialog>

      <FolderPickerDialog
        open={browseScratchOpen}
        onOpenChange={setBrowseScratchOpen}
        tunnelManager={tunnelManager}
        device={device}
        onPick={(pickedPath) => void addScratchDir(pickedPath)}
      />
      <AgentSignInDialog
        target={signIn}
        onClose={() => setSignIn(null)}
        tunnelManager={tunnelManager}
        device={device}
        onSignedIn={() => void runCheck()}
      />
      <ConfirmDialog
        open={confirmRemove}
        onOpenChange={setConfirmRemove}
        title={t("agent.removeTitle", { agent: name })}
        description={(entry?.busy ?? 0) > 0 ? t("agent.removeBusyDesc", { count: entry?.busy ?? 0 }) : t("agent.removeDesc")}
        confirmLabel={t("agent.remove")}
        cancelLabel={t("common.cancel")}
        destructive
        pending={removing}
        onConfirm={() => void remove()}
      />
      <ConfirmDialog
        open={confirmReset}
        onOpenChange={setConfirmReset}
        title={t("agent.resetTitle", { agent: name })}
        description={t("agent.resetDesc")}
        confirmLabel={t("agent.reset")}
        cancelLabel={t("common.cancel")}
        onConfirm={() => void reset()}
      />
    </>
  )
}
