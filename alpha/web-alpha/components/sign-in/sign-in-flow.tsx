"use client"

import { useCallback, useEffect, useId, useRef, useState } from "react"
import {
  ArrowLeftIcon,
  CopyIcon,
  ExternalLinkIcon,
  ServerIcon,
} from "lucide-react"
import { toast } from "sonner"

import { LegalNotice } from "@/components/auth/legal-notice"
import { PasswordInput } from "@/components/auth/password-input"
import { DesktopServerChoice } from "@/components/desktop/desktop-server-choice"
import { Field, Notice } from "@/components/field"
import { useI18n } from "@/components/i18n-provider"
import { AnywhereIcon } from "@/components/sign-in/anywhere-icon"
import { Spinner } from "@/components/spinner"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { ControlApiError, fetchAuthConfig, normalizeServerUrl } from "@/lib/api/control-http"
import { startOidcLogin } from "@/lib/auth/oidc"
import { SESSION_EXPIRED_FLAG } from "@/lib/auth/session"
import { APP_CONFIG } from "@/lib/config"
import {
  ensureDesktopAllowedOrigin,
  getDesktopBridge,
  isDesktopApp,
  type LocalAdminLoginStart,
} from "@/lib/platform/desktop"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { AuthConfigResponse } from "@/lib/types/v3"

export interface UseSignInControllerOptions {
  /** True when adding another account while `activeAccount` is already signed in. */
  isAddingAccount?: boolean
  /** Path to return to after OIDC round-trip (defaults to "/"). */
  returnTo?: string
  /** Gates network probing & session-expired consumption; transitioning true -> false cleans up transient state. */
  active?: boolean
  /** Invoked when local sign-in, registration, or Desktop SSO completes. */
  onSuccess: () => void
}

export function useSignInController({
  isAddingAccount = false,
  returnTo = "/",
  active = true,
  onSuccess,
}: UseSignInControllerOptions) {
  const { t, locale } = useI18n()
  const {
    ready,
    desktopState,
    preferences,
    signInLocal,
    registerLocal,
    refreshDesktopState,
    refreshDevices,
  } = useWorkbench()

  const desktop = isDesktopApp()
  const bridge = getDesktopBridge()
  const desktopConnectorReady =
    desktopState?.ownership === "managed" || desktopState?.ownership === "attached"
  const desktopConnectorLoggedIn = Boolean(desktopState?.status?.logged_in)

  // Web always talks to its own deployment server; Desktop lets the user pick Cloud or a self-hosted server.
  const webServerUrl = normalizeServerUrl()
  const [desktopServerUrl, setDesktopServerUrl] = useState<string | null>(null)
  const [desktopSavedControlUrl, setDesktopSavedControlUrl] = useState<string>(
    preferences.defaultServerUrl || ""
  )
  const [desktopBusyTarget, setDesktopBusyTarget] = useState<"cloud" | "server" | null>(null)
  const [desktopChoiceError, setDesktopChoiceError] = useState<string | null>(null)
  const [desktopLoginPrompt, setDesktopLoginPrompt] = useState<LocalAdminLoginStart | null>(null)

  const serverUrl = desktop ? (desktopServerUrl ?? "") : webServerUrl

  const [config, setConfig] = useState<AuthConfigResponse | null>(null)
  const [checking, setChecking] = useState(false)
  const [serverError, setServerError] = useState<string | null>(null)

  const [mode, setMode] = useState<"login" | "register">("login")
  const [email, setEmail] = useState("")
  const [displayName, setDisplayName] = useState("")
  const [password, setPassword] = useState("")
  const [setupToken, setSetupToken] = useState("")
  const [submitting, setSubmitting] = useState(false)
  const [sessionExpired, setSessionExpired] = useState(false)

  const onSuccessRef = useRef(onSuccess)
  useEffect(() => {
    onSuccessRef.current = onSuccess
  }, [onSuccess])

  const desktopLoginPromptRef = useRef<LocalAdminLoginStart | null>(null)
  useEffect(() => {
    desktopLoginPromptRef.current = desktopLoginPrompt
  }, [desktopLoginPrompt])

  // Ensure unmounting while a Desktop SSO login poll is active always cancels it (e.g. navigation or window destroy).
  const bridgeRef = useRef(bridge)
  useEffect(() => {
    bridgeRef.current = bridge
  }, [bridge])
  useEffect(() => {
    return () => {
      if (desktopLoginPromptRef.current && bridgeRef.current?.auth.loginCancel) {
        void bridgeRef.current.auth.loginCancel().catch(() => undefined)
      }
    }
  }, [])

  // Consume `SESSION_EXPIRED_FLAG` only when actively visible.
  useEffect(() => {
    if (!active) return
    let expiredEmail: string | null = null
    try {
      expiredEmail = sessionStorage.getItem(SESSION_EXPIRED_FLAG)
      sessionStorage.removeItem(SESSION_EXPIRED_FLAG)
    } catch {
      return
    }
    if (expiredEmail === null) return
    queueMicrotask(() => {
      setSessionExpired(true)
      if (expiredEmail) setEmail(expiredEmail)
    })
  }, [active])

  // Load persisted self-hosted server URL on Desktop when active.
  useEffect(() => {
    if (!active || !bridge) return
    let alive = true
    void bridge.settings
      .get()
      .then((s) => {
        if (alive && s.controlUrl) setDesktopSavedControlUrl(s.controlUrl)
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [active, bridge])

  // Clean up transient state & quietly cancel in-flight Desktop SSO polling when closed (active: true -> false).
  const prevActiveRef = useRef(active)
  useEffect(() => {
    const wasActive = prevActiveRef.current
    prevActiveRef.current = active
    if (wasActive && !active) {
      if (desktopLoginPromptRef.current && bridge?.auth.loginCancel) {
        void bridge.auth.loginCancel().catch(() => undefined)
      }
      queueMicrotask(() => {
        setDesktopLoginPrompt(null)
        setDesktopServerUrl(null)
        setDesktopBusyTarget(null)
        setDesktopChoiceError(null)
        setServerError(null)
        setConfig(null)
        setPassword("")
        setSetupToken("")
        setSessionExpired(false)
      })
    }
  }, [active, bridge])

  // Complete Desktop SSO login as soon as ConnectorSupervisor reports logged_in.
  useEffect(() => {
    if (!active || !desktopConnectorLoggedIn || !desktopLoginPrompt) return
    let alive = true
    queueMicrotask(() => {
      if (alive) setDesktopLoginPrompt(null)
    })
    toast.success(t("desktop.loginComplete"))
    void refreshDesktopState()
    void refreshDevices()
    onSuccessRef.current()
    return () => {
      alive = false
    }
  }, [active, desktopConnectorLoggedIn, desktopLoginPrompt, refreshDesktopState, refreshDevices, t])

  const formatServerError = useCallback(
    (err: unknown): string => {
      if (
        err instanceof TypeError ||
        (err instanceof ControlApiError &&
          (err.status >= 500 || err.status === 0 || err.code === "control_unreachable"))
      ) {
        return t("signIn.serverUnreachable")
      }
      return err instanceof Error && err.message ? err.message : t("signIn.serverUnreachable")
    },
    [t]
  )

  const loadConfig = useCallback(
    async (url: string): Promise<AuthConfigResponse | null> => {
      if (!url.trim()) return null
      setChecking(true)
      setServerError(null)
      try {
        const cfg = await fetchAuthConfig(url)
        setConfig(cfg)
        if (cfg.auth_mode === "local" && cfg.needs_bootstrap) {
          setMode("register")
        } else {
          setMode("login")
        }
        return cfg
      } catch (err) {
        setConfig(null)
        setServerError(formatServerError(err))
        return null
      } finally {
        setChecking(false)
      }
    },
    [formatServerError]
  )

  // On Web, automatically load the hosting server's auth config when active (no server picker).
  useEffect(() => {
    if (!active || !ready || desktop) return
    let alive = true
    queueMicrotask(() => {
      if (alive) void loadConfig(webServerUrl)
    })
    return () => {
      alive = false
    }
  }, [active, ready, desktop, webServerUrl, loadConfig])

  const handleOidc = useCallback(
    async (targetUrl: string, oidcCfg: NonNullable<AuthConfigResponse["oidc"]>) => {
      setSubmitting(true)
      try {
        const authorizeUrl = await startOidcLogin({
          serverUrl: targetUrl,
          oidc: oidcCfg,
          returnTo,
        })
        if (bridge) {
          await bridge.openExternal(authorizeUrl)
          toast.info(t("desktop.oidcWaiting"))
          setSubmitting(false)
        } else {
          window.location.assign(authorizeUrl)
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
        setSubmitting(false)
      }
    },
    [bridge, returnTo, t]
  )

  const resolveSelfHostedControlUrl = useCallback(async (rawUrl: string): Promise<string> => {
    const cleaned = rawUrl.trim().replace(/\/+$/, "")
    let hasRootPathOnly = false
    try {
      const parsed = new URL(cleaned)
      hasRootPathOnly = parsed.pathname === "/" || parsed.pathname === ""
    } catch {
      return cleaned
    }
    if (!hasRootPathOnly) return cleaned
    try {
      const direct = await fetchAuthConfig(cleaned)
      if (direct && typeof direct.auth_mode === "string") return cleaned
    } catch {
      // Fall through to single-domain `/api/control` probe.
    }
    const prefixed = `${cleaned}/api/control`
    try {
      const nested = await fetchAuthConfig(prefixed)
      if (nested && typeof nested.auth_mode === "string") return prefixed
    } catch {
      // Keep original URL so the real error surfaces to the user.
    }
    return cleaned
  }, [])

  const connectDesktopServer = useCallback(
    async (target: "cloud" | "server", rawTargetUrl: string) => {
      setDesktopBusyTarget(target)
      setDesktopChoiceError(null)
      try {
        await ensureDesktopAllowedOrigin(rawTargetUrl)
        const targetUrl =
          target === "server" ? await resolveSelfHostedControlUrl(rawTargetUrl) : rawTargetUrl
        if (bridge) {
          await bridge.settings.setControlUrl(targetUrl).catch(() => undefined)
          setDesktopSavedControlUrl(targetUrl)
        }
        await ensureDesktopAllowedOrigin(targetUrl)

        // Primary Desktop sign-in uses Connector SSO (opens browser & signs in both UI and local Connector).
        if (bridge && !isAddingAccount && desktopConnectorReady && !desktopConnectorLoggedIn) {
          const started = await bridge.auth.loginStart({
            serverUrl: targetUrl,
            openBrowser: true,
            watch: true,
          })
          setDesktopLoginPrompt(started)
          return
        }

        // Secondary account (addAccount) or stopped Connector: probe server auth mode directly.
        const cfg = await fetchAuthConfig(targetUrl)
        setDesktopServerUrl(targetUrl)
        setConfig(cfg)
        setServerError(null)
        if (cfg.auth_mode === "oidc" && cfg.oidc) {
          await handleOidc(targetUrl, cfg.oidc)
        } else {
          setMode(cfg.needs_bootstrap ? "register" : "login")
        }
      } catch (err) {
        setDesktopChoiceError(formatServerError(err))
      } finally {
        setDesktopBusyTarget(null)
      }
    },
    [
      bridge,
      desktopConnectorLoggedIn,
      desktopConnectorReady,
      formatServerError,
      handleOidc,
      isAddingAccount,
      resolveSelfHostedControlUrl,
    ]
  )

  const cancelDesktopSso = useCallback(async () => {
    setDesktopLoginPrompt(null)
    if (bridge?.auth.loginCancel) {
      await bridge.auth.loginCancel().catch(() => undefined)
    }
    toast.info(t("desktop.loginCancelled"))
  }, [bridge, t])

  const backToServerChoice = useCallback(() => {
    setDesktopServerUrl(null)
    setConfig(null)
    setServerError(null)
  }, [])

  const reloadConfig = useCallback(() => {
    void loadConfig(serverUrl)
  }, [loadConfig, serverUrl])

  const handleLocalSubmit = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault()
      if (!email.trim() || !password || !serverUrl) return
      setSubmitting(true)
      try {
        if (mode === "register") {
          await registerLocal({
            serverUrl,
            email: email.trim(),
            password,
            displayName: displayName.trim() || email.split("@")[0] || "User",
            setupToken: setupToken.trim() || undefined,
          })
        } else {
          await signInLocal({ serverUrl, email: email.trim(), password })
        }
        onSuccessRef.current()
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
      } finally {
        setSubmitting(false)
      }
    },
    [displayName, email, mode, password, registerLocal, serverUrl, setupToken, signInLocal]
  )

  const showDesktopServerChoice = desktop && !desktopServerUrl && !desktopLoginPrompt

  const showBrandHeading =
    !desktop &&
    !isAddingAccount &&
    !(config?.auth_mode === "local" && config.needs_bootstrap) &&
    mode !== "register"

  const title = showDesktopServerChoice
    ? isAddingAccount
      ? t("shell.addAccount")
      : t("signIn.title")
    : config?.auth_mode === "local" && config.needs_bootstrap
      ? t("signIn.bootstrapTitle")
      : mode === "register"
        ? t("signIn.registerTitle")
        : isAddingAccount
          ? t("shell.addAccount")
          : t("signIn.title")

  const description = showDesktopServerChoice ? t("signIn.syncDescription") : undefined

  return {
    t,
    locale,
    ready,
    desktop,
    bridge,
    title,
    description,
    showBrandHeading,
    showDesktopServerChoice,
    sessionExpired,
    desktopLoginPrompt,
    desktopServerUrl,
    desktopSavedControlUrl,
    desktopBusyTarget,
    desktopChoiceError,
    setDesktopChoiceError,
    serverUrl,
    config,
    checking,
    serverError,
    mode,
    setMode,
    email,
    setEmail,
    displayName,
    setDisplayName,
    password,
    setPassword,
    setupToken,
    setSetupToken,
    submitting,
    connectDesktopServer,
    cancelDesktopSso,
    backToServerChoice,
    reloadConfig,
    handleOidc,
    handleLocalSubmit,
  }
}

export type SignInController = ReturnType<typeof useSignInController>

export function SignInFlowBody({ controller }: { controller: SignInController }) {
  const idPrefix = useId()
  const {
    t,
    locale,
    desktop,
    bridge,
    showDesktopServerChoice,
    sessionExpired,
    desktopLoginPrompt,
    desktopServerUrl,
    desktopSavedControlUrl,
    desktopBusyTarget,
    desktopChoiceError,
    setDesktopChoiceError,
    serverUrl,
    config,
    checking,
    serverError,
    mode,
    setMode,
    email,
    setEmail,
    displayName,
    setDisplayName,
    password,
    setPassword,
    setupToken,
    setSetupToken,
    submitting,
    connectDesktopServer,
    cancelDesktopSso,
    backToServerChoice,
    reloadConfig,
    handleOidc,
    handleLocalSubmit,
  } = controller

  const showPasswordLabel = locale === "zh-CN" ? "显示密码" : "Show password"
  const hidePasswordLabel = locale === "zh-CN" ? "隐藏密码" : "Hide password"

  return (
    <div className="space-y-5">
      {sessionExpired && <Notice tone="warning">{t("signIn.sessionExpired")}</Notice>}

      {desktopLoginPrompt ? (
        /* Desktop SSO waiting for browser approval */
        <div className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm font-medium text-foreground">{t("desktop.loginWaiting")}</span>
            <Button type="button" variant="ghost" size="xs" onClick={() => void cancelDesktopSso()}>
              {t("common.cancel")}
            </Button>
          </div>
          <div className="flex items-center justify-between gap-3 rounded-2xl bg-background/70 px-4 py-3 ring-1 ring-border/60">
            <span className="font-mono text-xl font-semibold tracking-widest text-foreground tabular-nums">
              {desktopLoginPrompt.user_code}
            </span>
            <div className="flex items-center gap-1">
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t("common.copy")}
                onClick={() =>
                  void navigator.clipboard
                    ?.writeText(desktopLoginPrompt.user_code)
                    .then(() => toast.success(t("common.copied")))
                    .catch(() => toast.error(t("common.copyFailed")))
                }
              >
                <CopyIcon className="size-3.5" />
              </Button>
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() =>
                  void bridge?.openExternal(
                    desktopLoginPrompt.verification_uri_complete || desktopLoginPrompt.verification_uri
                  )
                }
              >
                <ExternalLinkIcon className="size-3" />
                {t("desktop.openClaimPage")}
              </Button>
            </div>
          </div>
        </div>
      ) : showDesktopServerChoice ? (
        /* Desktop server choice: 1-click Cloud primary + self-hosted disclosure */
        <div className="space-y-4">
          <DesktopServerChoice
            busyTarget={desktopBusyTarget}
            initialCustomUrl={desktopSavedControlUrl}
            error={desktopChoiceError}
            onClearError={() => setDesktopChoiceError(null)}
            onConnectCloud={() => connectDesktopServer("cloud", APP_CONFIG.cloudServerUrl)}
            onConnectCustom={(url) => connectDesktopServer("server", url)}
          />
          <LegalNotice />
        </div>
      ) : (
        <>
          {desktop && desktopServerUrl && (
            <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
              <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
                <ServerIcon className="size-3.5 shrink-0" />
                <span className="truncate font-mono">{desktopServerUrl}</span>
              </span>
              <Button type="button" variant="ghost" size="xs" onClick={backToServerChoice}>
                <ArrowLeftIcon className="size-3" />
                {t("signIn.backToServerChoice")}
              </Button>
            </div>
          )}

          {checking ? (
            <div className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground">
              <Spinner className="size-4" />
              <span>{t("signIn.serverChecking")}</span>
            </div>
          ) : serverError ? (
            <div className="space-y-4">
              <Notice tone="error">{serverError}</Notice>
              <div className="flex justify-center">
                <Button type="button" variant="outline" size="sm" onClick={reloadConfig}>
                  {t("common.refresh")}
                </Button>
              </div>
            </div>
          ) : config?.auth_mode === "oidc" && config.oidc ? (
            /* External account sign-in (Tokens Anywhere visual pattern — no protocol jargon) */
            <div className="space-y-5">
              <Button
                type="button"
                size="lg"
                className="w-full"
                disabled={submitting}
                onClick={() => config.oidc && void handleOidc(serverUrl, config.oidc)}
              >
                {submitting ? (
                  <Spinner className="size-4 text-primary-foreground" />
                ) : (
                  <AnywhereIcon className="size-4" />
                )}
                <span>
                  {t("signIn.oidcButton", {
                    provider: config.oauth_provider_label?.trim() || APP_CONFIG.brandName,
                  })}
                </span>
              </Button>
              <LegalNotice termsUrl={config.terms_url} privacyUrl={config.privacy_url} />
            </div>
          ) : (
            /* Simple self-hosted password sign-in */
            <form onSubmit={handleLocalSubmit} className="space-y-4">
              <Field label={t("signIn.emailLabel")} htmlFor={`${idPrefix}-email`}>
                <Input
                  id={`${idPrefix}-email`}
                  name="email"
                  type="email"
                  autoComplete="username"
                  spellCheck={false}
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder={t("signIn.emailPlaceholder")}
                />
              </Field>

              {mode === "register" && (
                <Field label={t("signIn.displayNameLabel")} htmlFor={`${idPrefix}-name`}>
                  <Input
                    id={`${idPrefix}-name`}
                    name="name"
                    autoComplete="name"
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    placeholder={t("signIn.displayNamePlaceholder")}
                  />
                </Field>
              )}

              <Field label={t("signIn.passwordLabel")} htmlFor={`${idPrefix}-password`}>
                <PasswordInput
                  id={`${idPrefix}-password`}
                  name="password"
                  autoComplete={mode === "register" ? "new-password" : "current-password"}
                  enterKeyHint="done"
                  showLabel={showPasswordLabel}
                  hideLabel={hidePasswordLabel}
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={t("signIn.passwordPlaceholder")}
                />
              </Field>

              {mode === "register" && config?.needs_bootstrap && (
                <Field label={t("signIn.setupTokenLabel")} htmlFor={`${idPrefix}-setup-token`}>
                  <Input
                    id={`${idPrefix}-setup-token`}
                    name="setup_token"
                    autoComplete="off"
                    spellCheck={false}
                    value={setupToken}
                    onChange={(e) => setSetupToken(e.target.value)}
                    className="font-mono text-xs"
                  />
                </Field>
              )}

              <Button type="submit" size="lg" className="w-full" disabled={submitting}>
                {submitting
                  ? t("common.loading")
                  : mode === "register"
                    ? t("signIn.registerSubmit")
                    : t("signIn.submit")}
              </Button>

              {config && !config.needs_bootstrap && config.registration_open && (
                <div className="pt-1 text-center">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => setMode((m) => (m === "login" ? "register" : "login"))}
                  >
                    {mode === "login" ? t("signIn.switchToRegister") : t("signIn.switchToLogin")}
                  </Button>
                </div>
              )}

              <p className="text-center text-xs text-muted-foreground">{t("signIn.localHint")}</p>
              <LegalNotice termsUrl={config?.terms_url} privacyUrl={config?.privacy_url} />
            </form>
          )}
        </>
      )}
    </div>
  )
}
