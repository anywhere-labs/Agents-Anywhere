"use client"

// Signing in or configuring credentials for an agent on a device:
// Two clean sections matching the device Agents page UX:
//   Section 1 · Command-line sign-in (`aa.v3.Agents/sign_in` + `aap.v1.Agents/get_agents` -> terminal / OAuth / form)
//   Section 2 · Model credentials (Tokens Anywhere one-click connect/apply + Manage credentials -> Settings › Providers)
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { ArrowRightIcon, ExternalLinkIcon, LoaderCircleIcon, TerminalIcon } from "lucide-react"
import { toast } from "sonner"

import { CopyableValue } from "@/components/console/copyable-value"
import { DropdownSelect } from "@/components/dropdown-select"
import { useI18n } from "@/components/i18n-provider"
import { TokensConnectDialog } from "@/components/orches/tokens-connect-controls"
import { TerminalView } from "@/components/terminal/terminal-view"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { AgentIcon } from "@/components/workbench/agent-icon"
import { Card, Group, Row } from "@/components/workbench/settings-parts"
import { useWorkbenchUi } from "@/components/workbench/workbench-ui"
import type { FormField } from "@/lib/aap/web-client"
import { inspectRpcError } from "@/lib/errors/rpc-error"
import type { DeviceTunnelManager, SignInResult } from "@/lib/mesh/device-tunnel"
import { getMobileBridge, isNativeMobileBridgeActive } from "@/lib/mobile-embed/bridge"
import { useModelCredentialsRestricted } from "@/lib/mobile-embed/policy"
import { getDesktopBridge } from "@/lib/platform/desktop"
import { applyProfileToDeviceAgent } from "@/lib/providers/gateway"
import {
  isAgentConfigUnsupportedError,
  isNativeConfigurableAgent,
  profileToApplyConfigInput,
} from "@/lib/providers/vendor-models"
import { useOptionalAccountProviders } from "@/lib/state/account-providers-context"
import { clientLabel } from "@/lib/terminal/label"
import { createMeshTerminalTransport } from "@/lib/terminal/mesh-transport"
import type { DeviceRecord, SignInMethod, TerminalInfo } from "@/lib/types/v3"
import { mergeAuthMethods, untilAnswered } from "@/lib/workbench/sign-in"

type TunnelDevice = Pick<DeviceRecord, "id" | "mode_hint" | "presence">

export interface SignInTarget {
  id: string
  name: string
  methods: SignInMethod[]
  /** True when the agent supports Model Credentials (Section 2). */
  supportsCredentials?: boolean
  /** Optional command display hint (e.g. `codex login`, `claude auth login`). */
  loginCommandHint?: string | null
  /** Optional executable path or program name used to format terminal login hints (e.g. `/usr/local/bin/codex`). */
  programName?: string | null
}

function formatTerminalLoginCommand(target: SignInTarget, method: SignInMethod): string | null {
  if (target.loginCommandHint?.trim()) return target.loginCommandHint.trim()
  const progRaw = (target.programName ?? target.id).trim()
  const progBase = progRaw.split(/[\\/]/).filter(Boolean).pop()?.replace(/\.(exe|cmd|bat)$/i, "") || target.id
  const raw = method.name.trim()
  if (!raw || raw === target.name) {
    // Agents with interactive launch login (empty `login: []`, e.g. codebuddy / qwen / pi) run the program directly.
    return method.id === "aa:program" ? progBase : null
  }
  if (raw === progBase || raw.startsWith(`${progBase} `)) return raw
  return `${progBase} ${raw}`
}

export function AgentSignInDialog({
  target,
  onClose,
  tunnelManager,
  device,
  onSignedIn,
}: {
  target: SignInTarget | null
  onClose: () => void
  tunnelManager: DeviceTunnelManager | null
  device: TunnelDevice | null
  onSignedIn: (agent: string) => void
}) {
  return (
    <Dialog open={target !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="flex max-h-[min(760px,calc(100dvh-4rem))] flex-col gap-0 p-0 sm:max-w-xl">
        {target && tunnelManager && device && (
          <SignInBody
            key={`${device.id}:${target.id}`}
            target={target}
            tunnelManager={tunnelManager}
            device={device}
            onClose={onClose}
            onSignedIn={onSignedIn}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}

function SignInBody({
  target,
  tunnelManager,
  device,
  onClose,
  onSignedIn,
}: {
  target: SignInTarget
  tunnelManager: DeviceTunnelManager
  device: TunnelDevice
  onClose: () => void
  onSignedIn: (agent: string) => void
}) {
  const { t } = useI18n()
  const { openSettings } = useWorkbenchUi()
  const hideModelCredentials = useModelCredentialsRestricted()
  const effectiveSupportsCredentials = Boolean(target.supportsCredentials) && !hideModelCredentials
  const assistant = useOptionalAccountProviders()
  const tokensStatus = assistant?.tokensStatus ?? null
  const tokensProfile = assistant?.tokensProfile ?? null
  const [methods, setMethods] = useState<SignInMethod[]>(target.methods)
  const [loadingMethods, setLoadingMethods] = useState(true)
  const [selectedFormMethod, setSelectedFormMethod] = useState<SignInMethod | null>(null)
  const [fieldValues, setFieldValues] = useState<Record<string, string>>({})
  const [pendingExternal, setPendingExternal] = useState<SignInResult | null>(null)
  const [waiting, setWaiting] = useState(false)
  const [verifying, setVerifying] = useState(false)
  const [terminal, setTerminal] = useState<TerminalInfo | null>(null)
  const [opening, setOpening] = useState(false)
  const [applyingTokens, setApplyingTokens] = useState(false)
  const [tokensConnectOpen, setTokensConnectOpen] = useState(false)
  const [pendingTokensApply, setPendingTokensApply] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const open = useRef(true)
  const waitingRef = useRef(false)
  const signInAbortRef = useRef<AbortController | null>(null)
  const terminalRef = useRef<string | null>(null)
  const label = useMemo(() => clientLabel(navigator.userAgent), [])
  const transport = useMemo(() => createMeshTerminalTransport(tunnelManager, device), [device, tunnelManager])

  const done = useCallback(
    (customToast?: string) => {
      toast.success(customToast ?? t("agentSignIn.done", { agent: target.name }))
      onSignedIn(target.id)
      onClose()
    },
    [onClose, onSignedIn, t, target]
  )

  const applyTokensProfileNow = useCallback(async () => {
    if (!tokensProfile || applyingTokens) return
    setFailure(null)
    setApplyingTokens(true)
    try {
      if (isNativeConfigurableAgent(target.id)) {
        try {
          await tunnelManager.applyAgentConfig(
            device,
            target.id,
            profileToApplyConfigInput(tokensProfile, { bestOnly: true }),
            true
          )
          if (!open.current) return
          done(t("agentSignIn.tokensApplied", { agent: target.name }))
          return
        } catch (err) {
          if (!isAgentConfigUnsupportedError(err)) throw err
          // Pre-native-engine Connector (`beta.7`) fallback below.
        }
      }
      await applyProfileToDeviceAgent(tunnelManager, device, target.id, tokensProfile, {
        switchAfter: true,
      })
      if (!open.current) return
      done(t("agentSignIn.tokensApplied", { agent: target.name }))
    } catch (err) {
      if (!open.current) return
      setFailure(inspectRpcError(err).message)
    } finally {
      if (open.current) setApplyingTokens(false)
    }
  }, [applyingTokens, device, done, t, target.id, target.name, tokensProfile, tunnelManager])

  // If the user started Tokens Anywhere sign-in from this dialog, apply once connected & profile ready.
  useEffect(() => {
    if (!pendingTokensApply || !tokensStatus?.connected || !tokensProfile) return
    queueMicrotask(() => {
      setPendingTokensApply(false)
      void applyTokensProfileNow()
    })
  }, [applyTokensProfileNow, pendingTokensApply, tokensProfile, tokensStatus?.connected])

  // Merge live runtime auth methods from `aap.v1.Agents/get_agents` (including `api_key` fields).
  useEffect(() => {
    let alive = true
    void tunnelManager
      .getAapAgents(device)
      .then((agents) => {
        if (!alive) return
        const desc = agents.find((a) => a.id === target.id)
        if (desc?.auth?.methods?.length) {
          setMethods(mergeAuthMethods(target.methods, desc.auth.methods))
        }
      })
      .catch((err) => {
        if (alive && target.methods.length === 0 && !effectiveSupportsCredentials) {
          setFailure(inspectRpcError(err).message)
        }
      })
      .finally(() => {
        if (alive) setLoadingMethods(false)
      })
    return () => {
      alive = false
    }
  }, [device, effectiveSupportsCredentials, target.id, target.methods, tunnelManager])

  const openExternalUrl = (url: string) => {
    const bridge = getDesktopBridge()
    if (bridge) {
      void bridge.openExternal(url).catch((err) => toast.error(inspectRpcError(err).message))
    } else if (isNativeMobileBridgeActive()) {
      getMobileBridge().navOpenLink(url)
    } else {
      window.open(url, "_blank", "noopener,noreferrer")
    }
  }

  const openTerminalFromCommand = async (command: string, args: string[]) => {
    const created = await tunnelManager.createTerminal(device, {
      shell: command,
      args,
      title: `Sign in: ${[command, ...args].join(" ")}`,
    })
    if (!open.current) {
      void tunnelManager.closeTerminal(device, created.id).catch(() => undefined)
      return
    }
    terminalRef.current = created.id
    setTerminal(created)
  }

  const openTerminal = async (method: SignInMethod) => {
    setFailure(null)
    setOpening(true)
    try {
      const created = await tunnelManager.signInTerminal(device, target.id, method.id)
      if (!open.current) {
        void tunnelManager.closeTerminal(device, created.id).catch(() => undefined)
        return
      }
      terminalRef.current = created.id
      setTerminal(created)
    } catch (err) {
      setFailure(inspectRpcError(err).message)
    } finally {
      setOpening(false)
    }
  }

  const submitAgentSignIn = async (method: SignInMethod, input?: Record<string, string>) => {
    setFailure(null)
    signInAbortRef.current?.abort()
    const abort = new AbortController()
    signInAbortRef.current = abort
    waitingRef.current = true
    setWaiting(true)
    try {
      const res = await untilAnswered(
        () => tunnelManager.signInAgent(device, target.id, method.id, input),
        { signal: abort.signal }
      )
      if (!open.current || abort.signal.aborted) return
      waitingRef.current = false
      setWaiting(false)
      if (res.status === "authenticated") {
        done()
        return
      }
      if (res.status === "pending_external") {
        setSelectedFormMethod(null)
        setPendingExternal(res)
        return
      }
      if (res.status === "terminal") {
        if (method.id === "aa:program") {
          await openTerminal(method)
        } else if (res.terminal) {
          await openTerminalFromCommand(res.terminal.command, res.terminal.args)
        } else {
          await openTerminal(method)
        }
      }
    } catch (err) {
      if (!open.current) return
      waitingRef.current = false
      setWaiting(false)
      const info = inspectRpcError(err)
      if (info.reason !== "sign_in_cancelled") setFailure(info.message)
    }
  }

  const startMethod = (method: SignInMethod) => {
    setFailure(null)
    if (
      hideModelCredentials &&
      (method.authKind === "api_key" ||
        method.fields?.some((f) => f.input.type === "text" && f.input.secret))
    ) {
      return
    }
    if (method.kind === "terminal") {
      void openTerminal(method)
      return
    }
    if (method.authKind === "api_key" && method.fields && method.fields.length > 0) {
      const initial: Record<string, string> = {}
      for (const f of method.fields) {
        if (f.input.type === "text" && f.input.default_value) {
          initial[f.id] = f.input.default_value
        } else if (f.input.type === "single_select" && f.input.options[0]) {
          initial[f.id] = f.input.options[0].value
        }
      }
      setFieldValues(initial)
      setSelectedFormMethod(method)
      return
    }
    void submitAgentSignIn(method)
  }

  const verifyExternalDone = async () => {
    setVerifying(true)
    setFailure(null)
    try {
      const auth = await tunnelManager.getAgentAuthStatus(device, target.id).catch(() => null)
      if (auth?.status === "authenticated") {
        done()
        return
      }
      const agents = await tunnelManager.getAapAgents(device).catch(() => [])
      const desc = agents.find((a) => a.id === target.id)
      if (desc?.auth?.status === "authenticated") {
        done()
        return
      }
      await tunnelManager.prepareSession(device, { agent: target.id })
      done()
    } catch (err) {
      const info = inspectRpcError(err)
      if (info.reason === "agent_auth_required" || info.aapCode === "unauthenticated") {
        setFailure(t("agentSignIn.stillUnauthenticated"))
      } else {
        setFailure(info.message)
      }
    } finally {
      setVerifying(false)
    }
  }

  const closeTerminal = useCallback(() => {
    const id = terminalRef.current
    terminalRef.current = null
    if (id) void tunnelManager.closeTerminal(device, id).catch(() => undefined)
  }, [device, tunnelManager])

  const onTerminalExit = useCallback(
    (exit: { code: number | null }) => {
      if (exit.code === 0) done()
      else setFailure(t("agentSignIn.exited", { code: exit.code ?? "?" }))
    },
    [done, t]
  )

  useEffect(() => {
    open.current = true
    return () => {
      open.current = false
      signInAbortRef.current?.abort()
      signInAbortRef.current = null
      const shouldCancel = waitingRef.current
      waitingRef.current = false
      window.setTimeout(() => {
        if (!open.current) {
          closeTerminal()
          if (shouldCancel) {
            void tunnelManager.cancelSignIn(device, target.id).catch(() => undefined)
          }
        }
      }, 0)
    }
  }, [closeTerminal, device, target.id, tunnelManager])

  const submitForm = (e: React.FormEvent) => {
    e.preventDefault()
    if (!selectedFormMethod) return
    const fields = selectedFormMethod.fields ?? []
    for (const f of fields) {
      if (f.required && !(fieldValues[f.id] ?? "").trim()) {
        setFailure(t("agentSignIn.requiredField"))
        return
      }
    }
    const cleaned: Record<string, string> = {}
    for (const [k, v] of Object.entries(fieldValues)) {
      if (v.trim()) cleaned[k] = v.trim()
    }
    void submitAgentSignIn(selectedFormMethod, cleaned)
  }

  const renderField = (field: FormField) => {
    const val = fieldValues[field.id] ?? ""
    if (field.input.type === "single_select") {
      return (
        <div key={field.id} className="space-y-1.5 py-3">
          <label className="text-sm text-foreground" htmlFor={`signin-field-${field.id}`}>
            {field.label}
            {field.required && <span className="ml-0.5 text-destructive">*</span>}
          </label>
          {field.description && <p className="text-xs text-muted-foreground">{field.description}</p>}
          <DropdownSelect
            value={val}
            options={field.input.options.map((opt) => ({ value: opt.value, label: opt.label }))}
            onChange={(nextVal) => setFieldValues((prev) => ({ ...prev, [field.id]: nextVal }))}
            label={field.label}
            align="start"
          />
        </div>
      )
    }
    return (
      <div key={field.id} className="space-y-1.5 py-3">
        <label className="text-sm text-foreground" htmlFor={`signin-field-${field.id}`}>
          {field.label}
          {field.required && <span className="ml-0.5 text-destructive">*</span>}
        </label>
        {field.description && <p className="text-xs text-muted-foreground">{field.description}</p>}
        <Input
          id={`signin-field-${field.id}`}
          type={field.input.type === "text" && field.input.secret ? "password" : "text"}
          value={val}
          onChange={(e) => setFieldValues((prev) => ({ ...prev, [field.id]: e.target.value }))}
          placeholder={field.input.type === "text" ? field.input.placeholder : undefined}
          className="font-mono text-sm"
          autoComplete="off"
          spellCheck={false}
        />
      </div>
    )
  }

  const visibleMethods = useMemo(
    () =>
      hideModelCredentials
        ? methods.filter(
            (m) =>
              m.authKind !== "api_key" &&
              !m.fields?.some((f) => f.input.type === "text" && f.input.secret)
          )
        : methods,
    [hideModelCredentials, methods]
  )

  const tokensReady = Boolean(tokensStatus?.connected && tokensProfile)

  const handleTokensAction = () => {
    if (hideModelCredentials) return
    if (tokensReady) {
      void applyTokensProfileNow()
      return
    }
    setPendingTokensApply(true)
    setTokensConnectOpen(true)
  }

  const handleOpenCredentialsManager = () => {
    if (hideModelCredentials) return
    onClose()
    openSettings("providers")
  }

  const dialogHeading = effectiveSupportsCredentials
    ? t("agentSignIn.dialogTitle", { agent: target.name })
    : t("agentSignIn.title", { agent: target.name })

  return (
    <>
      <DialogHeader className="flex-row items-center gap-3 border-b border-border px-6 py-4 text-left">
        <AgentIcon agent={target.id} name={target.name} className="size-6 shrink-0" />
        <DialogTitle className="min-w-0 truncate">{dialogHeading}</DialogTitle>
        <DialogDescription className="sr-only">{dialogHeading}</DialogDescription>
      </DialogHeader>

      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-6 py-5">
        {failure && <p className="text-sm break-words text-destructive">{failure}</p>}

        {terminal ? (
          <div className="flex h-[min(56dvh,440px)] flex-col">
            <TerminalView
              key={terminal.id}
              info={terminal}
              transport={transport}
              initialMode="control"
              label={label}
              fill
              onExit={onTerminalExit}
            />
          </div>
        ) : pendingExternal ? (
          <div className="space-y-4 rounded-2xl bg-card p-5">
            <p className="text-sm font-medium text-foreground">{t("agentSignIn.pendingExternalTitle")}</p>
            {pendingExternal.instructions && (
              <p className="text-sm whitespace-pre-wrap text-muted-foreground">{pendingExternal.instructions}</p>
            )}
            {pendingExternal.user_code && (
              <CopyableValue
                label={t("claim.codeLabel")}
                value={pendingExternal.user_code}
                copyLabel={t("common.copy")}
                copyFailedLabel={t("common.copyFailed")}
              />
            )}
            <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
              {pendingExternal.url && (
                <Button variant="outline" size="sm" onClick={() => openExternalUrl(pendingExternal.url!)}>
                  <ExternalLinkIcon className="size-3.5" />
                  {t("agentSignIn.openUrl")}
                </Button>
              )}
              <Button size="sm" disabled={verifying} onClick={() => void verifyExternalDone()}>
                {verifying && <LoaderCircleIcon className="size-3.5 animate-spin" />}
                {t("agentSignIn.verifyDone")}
              </Button>
            </div>
          </div>
        ) : selectedFormMethod ? (
          <form className="space-y-4" onSubmit={submitForm}>
            <Card>{(selectedFormMethod.fields ?? []).map(renderField)}</Card>
            <div className="flex items-center justify-end gap-2">
              <Button type="button" variant="ghost" size="sm" onClick={() => setSelectedFormMethod(null)}>
                {t("common.back")}
              </Button>
              <Button type="submit" size="sm" disabled={waiting}>
                {waiting && <LoaderCircleIcon className="size-3.5 animate-spin" />}
                {t("agentSignIn.submit")}
              </Button>
            </div>
          </form>
        ) : waiting ? (
          <div className="flex items-center gap-3 rounded-2xl bg-card px-4 py-3">
            <LoaderCircleIcon className="size-4 shrink-0 animate-spin text-muted-foreground" />
            <p className="min-w-0 flex-1 text-sm text-foreground">{t("agentSignIn.waiting")}</p>
          </div>
        ) : loadingMethods && visibleMethods.length === 0 && !effectiveSupportsCredentials ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <LoaderCircleIcon className="size-4 animate-spin" />
            {t("common.loading")}
          </p>
        ) : visibleMethods.length === 0 && !effectiveSupportsCredentials ? (
          <Card>
            <p className="py-3 text-sm text-muted-foreground">{t("agentSignIn.empty")}</p>
          </Card>
        ) : (
          <div className="space-y-5">
            {/* Section 1: Command-line / official sign-in */}
            {visibleMethods.length > 0 && (
              <Group title={t("agentSignIn.sectionCli")}>
                <Card>
                  {visibleMethods.map((method) => {
                    const isTerminal = method.kind === "terminal"
                    const cmdText = isTerminal ? formatTerminalLoginCommand(target, method) : null
                    const rowLabel = isTerminal ? t("agentSignIn.cliRowTitle") : method.name
                    const interactiveSlash =
                      isTerminal && method.id === "aa:program" && method.name.trim() === target.name
                        ? target.id === "pi"
                          ? "/login"
                          : target.id === "qwen"
                            ? "/auth"
                            : null
                        : null
                    const rowHint = isTerminal
                      ? cmdText && interactiveSlash
                        ? t("agentSignIn.cliRowHintInteractiveSlash", { command: cmdText, slash: interactiveSlash })
                        : cmdText
                          ? t("agentSignIn.cliRowHintWithCmd", { command: cmdText })
                          : t("agentSignIn.cliRowHintGeneric")
                      : method.description
                    return (
                      <Row key={method.id} label={rowLabel} hint={rowHint}>
                        {method.kind === "agent" ? (
                          <Button variant="outline" size="sm" disabled={opening} onClick={() => startMethod(method)}>
                            {t("agentSignIn.action")}
                          </Button>
                        ) : (
                          <Button variant="outline" size="sm" disabled={opening} onClick={() => startMethod(method)}>
                            {opening ? (
                              <LoaderCircleIcon className="size-3.5 animate-spin" />
                            ) : (
                              <TerminalIcon className="size-3.5" />
                            )}
                            {t("agentSignIn.openTerminalLogin")}
                          </Button>
                        )}
                      </Row>
                    )
                  })}
                </Card>
              </Group>
            )}

            {/* Section 2: Model credentials (Tokens Anywhere + Manage credentials) */}
            {effectiveSupportsCredentials && (
              <Group title={t("agentSignIn.sectionCredentials")}>
                <Card>
                  <Row
                    label={t("agentSignIn.tokensTitle")}
                    hint={t("agentSignIn.tokensDesc", { agent: target.name })}
                  >
                    <Button size="sm" disabled={applyingTokens} onClick={handleTokensAction}>
                      {applyingTokens && <LoaderCircleIcon className="size-3.5 animate-spin" />}
                      {tokensReady ? t("agentSignIn.tokensApplyAction") : t("agentSignIn.tokensAction")}
                    </Button>
                  </Row>
                  <Row
                    label={t("agentSignIn.manageCredentialsTitle")}
                    hint={t("agentSignIn.manageCredentialsDesc")}
                  >
                    <Button variant="outline" size="sm" onClick={handleOpenCredentialsManager}>
                      <span>{t("agentSignIn.manageCredentialsAction")}</span>
                      <ArrowRightIcon className="size-3.5" aria-hidden="true" />
                    </Button>
                  </Row>
                </Card>
              </Group>
            )}
          </div>
        )}
      </div>

      {!hideModelCredentials && (
        <TokensConnectDialog
          open={tokensConnectOpen}
          onOpenChange={(next) => {
            setTokensConnectOpen(next)
            if (!next && !tokensStatus?.connected) {
              setPendingTokensApply(false)
            }
          }}
        />
      )}
    </>
  )
}
