"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import { BellRingIcon, LoaderCircleIcon, Volume2Icon } from "lucide-react"
import { toast } from "sonner"

import { useI18n } from "@/components/i18n-provider"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { Card, Group, Row } from "@/components/workbench/settings-parts"
import {
  fetchPushPreferences,
  fetchWebPushVapidKey,
  updatePushPreferences,
} from "@/lib/api/control-http"
import { deliverClientNotification } from "@/lib/notifications/dispatcher"
import { resolveNotificationPrefs } from "@/lib/notifications/prefs"
import { playNotificationChime } from "@/lib/notifications/sound"
import {
  getActiveWebPushSubscription,
  getBrowserNotificationPermission,
  isIosSafariNotStandalone,
  isWebPushSupported,
  requestBrowserNotificationPermission,
  subscribeWebPush,
  unsubscribeWebPush,
  type BrowserNotificationPermission,
} from "@/lib/notifications/web-push"
import { isDesktopApp } from "@/lib/platform/desktop"
import { useWorkbench } from "@/lib/state/workbench-context"
import { clientLabel } from "@/lib/terminal/label"
import { useLocalPrefs } from "@/lib/workbench/local-prefs"

interface VapidState {
  status: "idle" | "loading" | "ready" | "error"
  enabled: boolean
  publicKey: string | null
  error: string | null
}

export function NotificationsSettingsSection({ active }: { active: boolean }) {
  const { t } = useI18n()
  const { activeAccount, clientIdentity, getFreshAccessToken } = useWorkbench()
  const accountId = activeAccount?.accountId ?? null
  const serverUrl = activeAccount?.serverUrl ?? null
  const clientId = clientIdentity?.clientId ?? null
  const desktop = isDesktopApp()

  const [localPrefs, setLocalPrefs] = useLocalPrefs(accountId)
  const prefs = useMemo(() => resolveNotificationPrefs(localPrefs), [localPrefs])

  const [permission, setPermission] = useState<BrowserNotificationPermission>(() =>
    getBrowserNotificationPermission()
  )
  const [webPushBusy, setWebPushBusy] = useState(false)
  const [hasBrowserSub, setHasBrowserSub] = useState(false)
  const [vapidState, setVapidState] = useState<VapidState>({
    status: "idle",
    enabled: false,
    publicKey: null,
    error: null,
  })
  const [testing, setTesting] = useState(false)
  const [sharedPrefSaving, setSharedPrefSaving] = useState(false)

  const webPushSupported = useMemo(() => isWebPushSupported(), [])
  const iosNeedsHomeScreen = useMemo(() => isIosSafariNotStandalone(), [])

  const loadWebPushState = useCallback(async () => {
    if (desktop) return
    setPermission(getBrowserNotificationPermission())
    const existing = await getActiveWebPushSubscription()
    setHasBrowserSub(Boolean(existing))

    if (!serverUrl) {
      setVapidState({ status: "idle", enabled: false, publicKey: null, error: null })
      return
    }
    setVapidState((prev) => ({ ...prev, status: "loading", error: null }))
    try {
      const res = await fetchWebPushVapidKey(serverUrl)
      setVapidState({
        status: "ready",
        enabled: res.enabled && Boolean(res.public_key),
        publicKey: res.public_key,
        error: null,
      })
    } catch (err) {
      setVapidState({
        status: "error",
        enabled: false,
        publicKey: null,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }, [desktop, serverUrl])

  useEffect(() => {
    if (!active || desktop) return
    let alive = true
    queueMicrotask(() => {
      if (alive) void loadWebPushState()
    })
    return () => {
      alive = false
    }
  }, [active, desktop, loadWebPushState])

  useEffect(() => {
    if (!active || !serverUrl || !activeAccount) return
    let alive = true
    void (async () => {
      try {
        const token = await getFreshAccessToken()
        const remote = await fetchPushPreferences(serverUrl, token)
        if (!alive || !remote) return
        setLocalPrefs({ notifySharedActivity: remote.notify_shared_activity })
      } catch {
        // Keep local cache silently if server is temporarily unreachable.
      }
    })()
    return () => {
      alive = false
    }
  }, [active, activeAccount, getFreshAccessToken, serverUrl, setLocalPrefs])

  const handleToggleSharedActivity = async (checked: boolean) => {
    const previous = prefs.notifySharedActivity
    setLocalPrefs({ notifySharedActivity: checked })
    if (!serverUrl || !activeAccount) return
    setSharedPrefSaving(true)
    try {
      const token = await getFreshAccessToken()
      const updated = await updatePushPreferences(serverUrl, token, {
        notify_shared_activity: checked,
      })
      if (updated) {
        setLocalPrefs({ notifySharedActivity: updated.notify_shared_activity })
      }
    } catch {
      setLocalPrefs({ notifySharedActivity: previous })
      toast.error(t("notifications.sharedActivitySyncFailed"))
    } finally {
      setSharedPrefSaving(false)
    }
  }

  const handleRequestPermission = async () => {
    const next = await requestBrowserNotificationPermission()
    setPermission(next)
  }

  const handleToggleMaster = async (checked: boolean) => {
    setLocalPrefs({ notificationsEnabled: checked })
    if (checked && !desktop && permission === "default") {
      const next = await requestBrowserNotificationPermission()
      setPermission(next)
    }
  }

  const handleToggleWebPush = async (checked: boolean) => {
    if (desktop || webPushBusy) return
    if (!checked) {
      setWebPushBusy(true)
      try {
        const token = serverUrl ? await getFreshAccessToken().catch(() => null) : null
        await unsubscribeWebPush({ serverUrl, token, clientId })
        setHasBrowserSub(false)
        setLocalPrefs({ webPushEnabled: false })
        toast.success(t("notifications.webPushDisabledToast"))
      } finally {
        setWebPushBusy(false)
      }
      return
    }

    if (!serverUrl || !clientId || !vapidState.publicKey) return
    setWebPushBusy(true)
    try {
      const token = await getFreshAccessToken()
      await subscribeWebPush({
        serverUrl,
        token,
        clientId,
        label: clientLabel(typeof navigator === "undefined" ? "" : navigator.userAgent),
        vapidPublicKey: vapidState.publicKey,
      })
      setPermission(getBrowserNotificationPermission())
      setHasBrowserSub(true)
      setLocalPrefs({ notificationsEnabled: true, webPushEnabled: true })
      toast.success(t("notifications.webPushEnabledToast"))
    } catch (err) {
      setPermission(getBrowserNotificationPermission())
      const msg = err instanceof Error ? err.message : String(err)
      toast.error(t("notifications.webPushSubscribeFailed", { error: msg }))
    } finally {
      setWebPushBusy(false)
    }
  }

  const handleSendTest = async () => {
    if (testing) return
    setTesting(true)
    try {
      if (!desktop) {
        let perm = getBrowserNotificationPermission()
        if (perm === "default") {
          perm = await requestBrowserNotificationPermission()
          setPermission(perm)
        }
        if (perm !== "granted" && !prefs.sound) {
          toast.error(t("notifications.testPermissionNeeded"))
          return
        }
      }
      const res = await deliverClientNotification({
        title: t("notifications.testTitle"),
        body: t("notifications.testBody"),
        route: "/settings",
        kind: "complete",
        playSound: prefs.sound,
      })
      if (res.shown || res.sounded) {
        toast.success(t("notifications.testSentToast"))
      } else {
        toast.error(t("notifications.testPermissionNeeded"))
      }
    } finally {
      setTesting(false)
    }
  }

  const permissionBadge =
    permission === "granted"
      ? { label: t("notifications.permissionGranted"), variant: "secondary" as const }
      : permission === "denied"
        ? { label: t("notifications.permissionDenied"), variant: "destructive" as const }
        : permission === "default"
          ? { label: t("notifications.permissionDefault"), variant: "outline" as const }
          : { label: t("notifications.permissionUnsupported"), variant: "outline" as const }

  const webPushCanToggle =
    Boolean(serverUrl) &&
    Boolean(clientId) &&
    webPushSupported &&
    vapidState.status === "ready" &&
    vapidState.enabled &&
    permission !== "denied"

  const webPushHint = !serverUrl
    ? t("notifications.webPushSignInRequired")
    : iosNeedsHomeScreen
      ? t("notifications.webPushIosPwaHint")
      : !webPushSupported
        ? t("notifications.webPushUnsupported")
        : vapidState.status === "error"
          ? `${t("notifications.webPushLoadError")}${vapidState.error ? ` (${vapidState.error})` : ""}`
          : vapidState.status === "ready" && !vapidState.enabled
            ? t("notifications.webPushServerDisabled")
            : t("notifications.webPushDesc")

  return (
    <>
      <Group
        title={t("notifications.group.general")}
        action={
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={testing}
            onClick={() => void handleSendTest()}
          >
            {testing ? (
              <LoaderCircleIcon className="size-3.5 animate-spin" />
            ) : (
              <BellRingIcon className="size-3.5" />
            )}
            {t("notifications.testButton")}
          </Button>
        }
      >
        <Card>
          <Row
            label={t("notifications.enabled")}
            hint={t(desktop ? "notifications.enabledDescDesktop" : "notifications.enabledDesc")}
          >
            <Switch
              checked={prefs.enabled}
              aria-label={t("notifications.enabled")}
              onCheckedChange={(checked) => void handleToggleMaster(Boolean(checked))}
            />
          </Row>

          {!desktop && (
            <Row
              label={t("notifications.permission")}
              hint={permission === "denied" ? t("notifications.permissionDeniedHint") : undefined}
            >
              <Badge variant={permissionBadge.variant}>{permissionBadge.label}</Badge>
              {permission === "default" && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => void handleRequestPermission()}
                >
                  {t("notifications.permissionRequest")}
                </Button>
              )}
            </Row>
          )}

          <Row
            label={t("notifications.onlyWhenBackground")}
            hint={t("notifications.onlyWhenBackgroundDesc")}
          >
            <Switch
              checked={prefs.onlyWhenBackground}
              disabled={!prefs.enabled}
              aria-label={t("notifications.onlyWhenBackground")}
              onCheckedChange={(checked) =>
                setLocalPrefs({ notifyOnlyWhenBackground: Boolean(checked) })
              }
            />
          </Row>

          <Row label={t("notifications.sound")} hint={t("notifications.soundDesc")}>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={!prefs.enabled}
              onClick={() => void playNotificationChime("complete")}
            >
              <Volume2Icon className="size-3.5" />
              {t("notifications.previewSound")}
            </Button>
            <Switch
              checked={prefs.sound}
              disabled={!prefs.enabled}
              aria-label={t("notifications.sound")}
              onCheckedChange={(checked) => setLocalPrefs({ notifySound: Boolean(checked) })}
            />
          </Row>
        </Card>
      </Group>

      <Group title={t("notifications.group.events")}>
        <Card>
          <Row label={t("notifications.onApproval")} hint={t("notifications.onApprovalDesc")}>
            <Switch
              checked={prefs.onApproval}
              disabled={!prefs.enabled}
              aria-label={t("notifications.onApproval")}
              onCheckedChange={(checked) => setLocalPrefs({ notifyOnApproval: Boolean(checked) })}
            />
          </Row>
          <Row label={t("notifications.onComplete")} hint={t("notifications.onCompleteDesc")}>
            <Switch
              checked={prefs.onComplete}
              disabled={!prefs.enabled}
              aria-label={t("notifications.onComplete")}
              onCheckedChange={(checked) => setLocalPrefs({ notifyOnComplete: Boolean(checked) })}
            />
          </Row>
          <Row label={t("notifications.onError")} hint={t("notifications.onErrorDesc")}>
            <Switch
              checked={prefs.onError}
              disabled={!prefs.enabled}
              aria-label={t("notifications.onError")}
              onCheckedChange={(checked) => setLocalPrefs({ notifyOnError: Boolean(checked) })}
            />
          </Row>
        </Card>
      </Group>

      <Group title={t("notifications.group.sharing")}>
        <Card>
          <Row
            label={t("notifications.onSharedActivity")}
            hint={t("notifications.onSharedActivityDesc")}
          >
            {sharedPrefSaving && (
              <LoaderCircleIcon className="size-3.5 animate-spin text-muted-foreground" aria-hidden="true" />
            )}
            <Switch
              checked={prefs.notifySharedActivity}
              disabled={sharedPrefSaving}
              aria-label={t("notifications.onSharedActivity")}
              onCheckedChange={(checked) => void handleToggleSharedActivity(Boolean(checked))}
            />
          </Row>
        </Card>
      </Group>

      {!desktop && Boolean(activeAccount) && (
        <Group title={t("notifications.group.webPush")}>
          <Card>
            {vapidState.status === "loading" ? (
              <div className="space-y-2 py-3">
                <Skeleton className="h-4 w-40" />
                <Skeleton className="h-3 w-full max-w-sm" />
              </div>
            ) : (
              <Row label={t("notifications.webPushToggle")} hint={webPushHint}>
                {vapidState.status === "error" && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => void loadWebPushState()}
                  >
                    {t("wb.retry")}
                  </Button>
                )}
                {webPushBusy && <LoaderCircleIcon className="size-3.5 animate-spin text-muted-foreground" />}
                <Switch
                  checked={prefs.webPushEnabled && (hasBrowserSub || webPushCanToggle)}
                  disabled={webPushBusy || (!prefs.webPushEnabled && !webPushCanToggle)}
                  aria-label={t("notifications.webPushToggle")}
                  onCheckedChange={(checked) => void handleToggleWebPush(Boolean(checked))}
                />
              </Row>
            )}
          </Card>
        </Group>
      )}
    </>
  )
}
