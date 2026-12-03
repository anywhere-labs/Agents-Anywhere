"use client"

import { useRouter, useSearchParams } from "next/navigation"
import { Suspense, useEffect, useState } from "react"
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CopyIcon,
  ExternalLinkIcon,
  MoonIcon,
  ServerIcon,
  SunIcon,
} from "lucide-react"
import { useTheme } from "next-themes"
import { toast } from "sonner"

import { PasswordInput } from "@/components/auth/password-input"
import { DesktopServerChoice } from "@/components/desktop/desktop-server-choice"
import { Field, Notice } from "@/components/field"
import { useI18n } from "@/components/i18n-provider"
import { LanguageButton } from "@/components/language-menu"
import { SignInShell, StepHeading } from "@/components/sign-in/sign-in-shell"
import { FullPageSpinner, Spinner } from "@/components/spinner"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { ControlApiError, fetchAuthConfig, normalizeServerUrl } from "@/lib/api/control-http"
import { startOidcLogin } from "@/lib/auth/oidc"
import { SESSION_EXPIRED_FLAG } from "@/lib/auth/session"
import { APP_CONFIG } from "@/lib/config"
import { safeNextPath } from "@/lib/oauth/consent"
import {
  ensureDesktopAllowedOrigin,
  getDesktopBridge,
  isDesktopApp,
  type LocalAdminLoginStart,
} from "@/lib/platform/desktop"
import { useWorkbench } from "@/lib/state/workbench-context"
import type { AuthConfigResponse } from "@/lib/types/v3"

function SignInInner() {
  const { t } = useI18n()
  const { resolvedTheme, setTheme } = useTheme()
  const router = useRouter()
  const searchParams = useSearchParams()
  const isAddingAccount = searchParams.get("add") === "1"
  // Where to go after signing in, e.g. back to an MCP consent page (`/oauth/authorize?...`).
  const nextPath = safeNextPath(searchParams.get("next")) ?? "/"

  const {
    ready,
    activeAccount,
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
  // Sent back here because the server refused the saved session (lib/state/workbench-context.tsx `expireSession`).
  const [sessionExpired, setSessionExpired] = useState(false)

  useEffect(() => {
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
  }, [])

  useEffect(() => {
    if (!bridge) return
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
  }, [bridge])

  useEffect(() => {
    if (!ready) return
    if (activeAccount && !isAddingAccount) {
      router.replace(nextPath)
    }
  }, [ready, activeAccount, isAddingAccount, nextPath, router])

  // Complete Desktop SSO login as soon as ConnectorSupervisor reports logged_in.
  useEffect(() => {
    if (!desktopConnectorLoggedIn || !desktopLoginPrompt) return
    let active = true
    queueMicrotask(() => {
      if (active) setDesktopLoginPrompt(null)
    })
    toast.success(t("desktop.loginComplete"))
    void refreshDesktopState()
    void refreshDevices()
    router.replace(nextPath)
    return () => {
      active = false
    }
  }, [desktopConnectorLoggedIn, desktopLoginPrompt, nextPath, refreshDesktopState, refreshDevices, router, t])

  const formatServerError = (err: unknown): string => {
    if (
      err instanceof TypeError ||
      (err instanceof ControlApiError &&
        (err.status >= 500 || err.status === 0 || err.code === "control_unreachable"))
    ) {
      return t("signIn.serverUnreachable")
    }
    return err instanceof Error && err.message ? err.message : t("signIn.serverUnreachable")
  }

  const loadConfig = async (url: string): Promise<AuthConfigResponse | null> => {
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
  }

  // On Web, automatically load the hosting server's auth config (AA v2 web-next behavior: no server picker).
  useEffect(() => {
    if (!ready || desktop) return
    let active = true
    queueMicrotask(() => {
      if (active) void loadConfig(webServerUrl)
    })
    return () => {
      active = false
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, desktop, webServerUrl])

  const handleOidc = async (targetUrl: string, oidcCfg: NonNullable<AuthConfigResponse["oidc"]>) => {
    setSubmitting(true)
    try {
      const authorizeUrl = await startOidcLogin({
        serverUrl: targetUrl,
        oidc: oidcCfg,
        returnTo: nextPath,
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
  }

  const connectDesktopServer = async (target: "cloud" | "server", targetUrl: string) => {
    setDesktopBusyTarget(target)
    setDesktopChoiceError(null)
    try {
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

      // Secondary account (?add=1) or stopped Connector: probe server auth mode directly.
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
  }

  const cancelDesktopSso = async () => {
    setDesktopLoginPrompt(null)
    if (bridge?.auth.loginCancel) {
      await bridge.auth.loginCancel().catch(() => undefined)
    }
    toast.info(t("desktop.loginCancelled"))
  }

  const handleLocalSubmit = async (e: React.FormEvent) => {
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
      router.replace(nextPath)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  if (!ready) return <FullPageSpinner label={t("common.loading")} />

  const showDesktopServerChoice = desktop && !desktopServerUrl && !desktopLoginPrompt

  const title = showDesktopServerChoice
    ? t("signIn.title")
    : config?.auth_mode === "local" && config.needs_bootstrap
      ? t("signIn.bootstrapTitle")
      : mode === "register"
        ? t("signIn.registerTitle")
        : t("signIn.title")

  return (
    <SignInShell
      brandName={APP_CONFIG.brandName}
      homeHref="/"
      headerEnd={
        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t("signIn.toggleTheme")}
            onClick={() => setTheme(resolvedTheme === "dark" ? "light" : "dark")}
          >
            <SunIcon className="hidden size-4 dark:block" />
            <MoonIcon className="block size-4 dark:hidden" />
          </Button>
          <LanguageButton />
        </div>
      }
    >
      <div className="w-full max-w-sm space-y-6">
        <StepHeading
          title={title}
          description={showDesktopServerChoice ? t("signIn.syncDescription") : undefined}
        />
        {sessionExpired && <Notice tone="warning">{t("signIn.sessionExpired")}</Notice>}

        {desktopLoginPrompt ? (
          /* Desktop SSO waiting for browser approval */
          <div className="space-y-4 rounded-card bg-card p-5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm font-medium text-foreground">{t("desktop.loginWaiting")}</span>
              <Button variant="ghost" size="xs" onClick={() => void cancelDesktopSso()}>
                {t("common.cancel")}
              </Button>
            </div>
            <div className="flex items-center justify-between gap-3 rounded-xl bg-background px-4 py-3">
              <span className="font-mono text-xl font-semibold tracking-widest text-foreground tabular-nums">
                {desktopLoginPrompt.user_code}
              </span>
              <div className="flex items-center gap-1">
                <Button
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
          /* Desktop AA v2 server choice: 1-click Cloud primary + self-hosted disclosure */
          <DesktopServerChoice
            busyTarget={desktopBusyTarget}
            initialCustomUrl={desktopSavedControlUrl}
            error={desktopChoiceError}
            onClearError={() => setDesktopChoiceError(null)}
            onConnectCloud={() => connectDesktopServer("cloud", APP_CONFIG.cloudServerUrl)}
            onConnectCustom={(url) => connectDesktopServer("server", url)}
          />
        ) : (
          <>
            {desktop && desktopServerUrl && (
              <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
                  <ServerIcon className="size-3.5 shrink-0" />
                  <span className="truncate font-mono">{desktopServerUrl}</span>
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => {
                    setDesktopServerUrl(null)
                    setConfig(null)
                    setServerError(null)
                  }}
                >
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
              <div className="space-y-3 rounded-card bg-card p-5 text-center">
                <p className="text-sm text-destructive">{serverError}</p>
                <Button variant="outline" size="sm" onClick={() => void loadConfig(serverUrl)}>
                  {t("common.refresh")}
                </Button>
              </div>
            ) : config?.auth_mode === "oidc" && config.oidc ? (
              /* OIDC Client Sign-in (anywhere-auth or third-party OIDC) */
              <div className="space-y-4">
                <p className="text-center text-sm text-muted-foreground">{t("signIn.oidcHint")}</p>
                <Button
                  size="lg"
                  className="w-full"
                  disabled={submitting}
                  onClick={() => config.oidc && void handleOidc(serverUrl, config.oidc)}
                >
                  {submitting ? (
                    <Spinner className="size-4 text-primary-foreground" />
                  ) : (
                    <>
                      <span>
                        {t("signIn.oidcButton", {
                          provider: config.oauth_provider_label ?? "OIDC",
                        })}
                      </span>
                      <ArrowRightIcon className="size-4" />
                    </>
                  )}
                </Button>
              </div>
            ) : (
              /* Simple self-hosted password sign-in */
              <form onSubmit={handleLocalSubmit} className="space-y-4">
                <Field label={t("signIn.emailLabel")}>
                  <Input
                    type="email"
                    autoComplete="email"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder={t("signIn.emailPlaceholder")}
                  />
                </Field>

                {mode === "register" && (
                  <Field label={t("signIn.displayNameLabel")}>
                    <Input
                      value={displayName}
                      onChange={(e) => setDisplayName(e.target.value)}
                      placeholder={t("signIn.displayNamePlaceholder")}
                    />
                  </Field>
                )}

                <Field label={t("signIn.passwordLabel")}>
                  <PasswordInput
                    autoComplete={mode === "register" ? "new-password" : "current-password"}
                    required
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder={t("signIn.passwordPlaceholder")}
                  />
                </Field>

                {mode === "register" && config?.needs_bootstrap && (
                  <Field label={t("signIn.setupTokenLabel")}>
                    <Input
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
              </form>
            )}
          </>
        )}
      </div>
    </SignInShell>
  )
}

export default function SignInPage() {
  return (
    <Suspense fallback={<FullPageSpinner />}>
      <SignInInner />
    </Suspense>
  )
}
