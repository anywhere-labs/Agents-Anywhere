"use client"

import { useState } from "react"
import { LoaderCircle, Server } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field"
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group"
import { AuthShell } from "./auth-shell"
import { useAuth } from "./auth-context"
import { useTranslations } from "next-intl"

export function LoginScreen() {
  const {
    error,
    desktopOAuthAvailable,
    startDesktopOAuth,
    oauthStatus,
    clearError,
  } = useAuth()
  const t = useTranslations("auth")
  const [serverUrl, setServerUrl] = useState("")
  const busy = oauthStatus === "opening"

  // Self-hosted only: the Cloud login path was removed. A server address is
  // always required, and the desktop update checker only ever talks to the
  // server the user signed in to.
  const startLogin = async () => {
    await startDesktopOAuth(serverUrl.trim() || undefined)
  }

  return (
    <AuthShell>
      <div className="mb-8 flex flex-col gap-4">
        <h1 className="text-2xl font-semibold tracking-tight">
          {t("login.titlePrefix")} <span className="aa-wordmark text-[1.25em]">Agents Anywhere</span>
        </h1>
        <p className="text-sm leading-6 text-muted-foreground">{t("login.syncDescription")}</p>
      </div>

      <form
        id="desktop-server-login"
        className="flex flex-col gap-8"
        onSubmit={(event) => {
          event.preventDefault()
          if (serverUrl.trim() && !busy && desktopOAuthAvailable) void startLogin()
        }}
      >
        <FieldGroup className="gap-4">
          <Field data-invalid={Boolean(error)} data-disabled={busy}>
            <FieldLabel htmlFor="desktop-server-url">{t("login.selfHosted")}</FieldLabel>
            <InputGroup className="h-11 rounded-xl" data-disabled={busy}>
              <InputGroupAddon className="pl-3"><Server aria-hidden="true" /></InputGroupAddon>
              <InputGroupInput
                id="desktop-server-url"
                type="text"
                inputMode="url"
                autoComplete="url"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                autoFocus
                value={serverUrl}
                onChange={(event) => { setServerUrl(event.target.value); clearError() }}
                placeholder={t("login.serverPlaceholder")}
                disabled={busy}
                aria-invalid={Boolean(error)}
                aria-describedby={error ? "desktop-login-error" : undefined}
                className="h-full"
              />
            </InputGroup>
          </Field>
          <Button type="submit" className="h-10 w-full rounded-lg" disabled={busy || !serverUrl.trim() || !desktopOAuthAvailable}>
            {busy ? <LoaderCircle data-icon="inline-start" className="animate-spin" /> : null}
            {t(busy ? "login.connecting" : "login.connectServer")}
          </Button>
        </FieldGroup>
      </form>

      {error ? <FieldError id="desktop-login-error">{error}</FieldError> : null}
      {oauthStatus === "waiting" && !error ? <p role="status" className="text-center text-sm text-muted-foreground">{t("login.browserOpened")}</p> : null}
    </AuthShell>
  )
}
