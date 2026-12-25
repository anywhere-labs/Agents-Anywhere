"use client"

// AA v2 Desktop server choice interaction (mirrors `desktop-workbench/renderer/src/components/auth/login-screen.tsx`):
//   1. Primary 1-click button: "Sign in to Agents Anywhere Cloud" (uses built-in official cloud URL)
//   2. Secondary ghost disclosure button: "Connect to your own Agents Anywhere server"
//      -> expands "OR" divider + labeled Server URL input (auto-prepending `https://`) + "Connect to server".
import { useState } from "react"
import { CloudIcon, ServerIcon } from "lucide-react"

import { Field } from "@/components/field"
import { useI18n } from "@/components/i18n-provider"
import { Spinner } from "@/components/spinner"
import { Button } from "@/components/ui/button"
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group"
import { normalizeCustomServerUrl } from "@/lib/api/control-http"
import { APP_CONFIG } from "@/lib/config"

export function DesktopServerChoice({
  busyTarget,
  disabled = false,
  initialCustomUrl = "",
  error = null,
  compact = false,
  onClearError,
  onConnectCloud,
  onConnectCustom,
}: {
  busyTarget: "cloud" | "server" | null
  disabled?: boolean
  initialCustomUrl?: string
  error?: string | null
  compact?: boolean
  onClearError?: () => void
  onConnectCloud: () => void | Promise<void>
  onConnectCustom: (normalizedUrl: string) => void | Promise<void>
}) {
  const { t } = useI18n()
  const prefilledCustom =
    initialCustomUrl && initialCustomUrl !== APP_CONFIG.cloudServerUrl ? initialCustomUrl : ""
  const [showSelfHosted, setShowSelfHosted] = useState(Boolean(prefilledCustom))
  const [customUrl, setCustomUrl] = useState(prefilledCustom)
  const [validationError, setValidationError] = useState<string | null>(null)
  const busy = busyTarget !== null

  const submitCustom = () => {
    if (busy || disabled) return
    try {
      const normalized = normalizeCustomServerUrl(customUrl)
      setValidationError(null)
      void onConnectCustom(normalized)
    } catch {
      setValidationError(t("signIn.invalidServerUrl"))
    }
  }

  return (
    <div className={compact ? "flex flex-col gap-3" : "flex flex-col gap-5"}>
      <Button
        type="button"
        size={compact ? "default" : "lg"}
        className="w-full"
        disabled={disabled || busy}
        onClick={() => {
          setValidationError(null)
          onClearError?.()
          void onConnectCloud()
        }}
      >
        {busyTarget === "cloud" ? (
          <Spinner className="size-4 text-primary-foreground" />
        ) : (
          <CloudIcon className="size-4" />
        )}
        <span>{busyTarget === "cloud" ? t("signIn.connecting") : t("signIn.cloudButton")}</span>
      </Button>

      {!showSelfHosted && error && busyTarget === null && (
        <p role="alert" className="text-center text-sm text-destructive">
          {error}
        </p>
      )}

      {showSelfHosted ? (
        <form
          id="desktop-server-login"
          className={compact ? "flex flex-col gap-3.5" : "flex flex-col gap-5 pt-1"}
          onSubmit={(e) => {
            e.preventDefault()
            submitCustom()
          }}
        >
          <div className="flex items-center gap-3 text-xs text-muted-foreground">
            <span className="h-px flex-1 bg-border" />
            <span className="uppercase">{t("common.or")}</span>
            <span className="h-px flex-1 bg-border" />
          </div>
          <Field
            label={t("signIn.selfHosted")}
            error={validationError ?? (busyTarget === null ? error : null)}
          >
            <InputGroup className={compact ? "h-9" : "h-10"}>
              <InputGroupAddon>
                <ServerIcon className="size-4" aria-hidden />
              </InputGroupAddon>
              <InputGroupInput
                type="text"
                inputMode="url"
                autoComplete="url"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                autoFocus
                disabled={disabled || busy}
                value={customUrl}
                onChange={(e) => {
                  setCustomUrl(e.target.value)
                  setValidationError(null)
                  onClearError?.()
                }}
                placeholder={t("signIn.selfHostedPlaceholder")}
                aria-invalid={Boolean(validationError || (error && busyTarget === null)) || undefined}
              />
            </InputGroup>
          </Field>
          <Button
            type="submit"
            variant="outline"
            size={compact ? "default" : "lg"}
            className="w-full"
            disabled={disabled || busy || !customUrl.trim()}
          >
            {busyTarget === "server" && <Spinner className="size-4" />}
            <span>{busyTarget === "server" ? t("signIn.connecting") : t("signIn.connectServer")}</span>
          </Button>
        </form>
      ) : (
        <Button
          type="button"
          variant="ghost"
          size={compact ? "sm" : "default"}
          className="w-full text-muted-foreground hover:text-foreground"
          disabled={disabled || busy}
          aria-expanded={showSelfHosted}
          aria-controls="desktop-server-login"
          onClick={() => {
            setShowSelfHosted(true)
            setValidationError(null)
            onClearError?.()
          }}
        >
          {t("signIn.selfHosted")}
        </Button>
      )}
    </div>
  )
}
