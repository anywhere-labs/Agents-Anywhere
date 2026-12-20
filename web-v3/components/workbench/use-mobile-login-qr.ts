"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { toast } from "sonner"

import { useI18n } from "@/components/i18n-provider"
import {
  confirmMobileLogin,
  ControlApiError,
  createMobileLoginQr,
  fetchMobileLoginStatus,
  resolveQrServerUrl,
} from "@/lib/api/control-http"
import { intlLocale } from "@/lib/i18n"
import { getDesktopBridge } from "@/lib/platform/desktop"
import { buildQrSvgPath, encodeQrMatrix } from "@/lib/qr/qr-svg"

export type QrSvgData = ReturnType<typeof buildQrSvgPath>
import { useWorkbench } from "@/lib/state/workbench-context"
import type { MobileLoginQrCreateResponse, MobileLoginQrPayload, MobileLoginStatus } from "@/lib/types/v3"

const POLL_INTERVAL_MS = 1500

export interface MobileLoginQrState {
  qrRecord: MobileLoginQrCreateResponse | null
  qrSvg: QrSvgData | null
  status: MobileLoginStatus
  deviceName: string | null
  resolvedDevice: string
  isApproved: boolean
  loading: boolean
  error: string | null
  fullAccessRequired: boolean
  upgradingFullAccess: boolean
  upgradeUserCode: string | null
  confirmBusy: boolean
  formattedExpiry: string
  canUpgradeFullAccess: boolean
  mintQr: () => Promise<void>
  handleUpgradeFullAccess: () => Promise<void>
  handleConfirm: (approved: boolean) => Promise<void>
}

/**
 * Shared state machine for cloud mobile QR sign-in (used by both the `/mobile` page
 * and the `MobileLoginQrDialog` modal). Handles token minting, wall-clock expiry,
 * status polling, Desktop full-access upgrade, and approval/decline confirmation.
 */
export function useMobileLoginQr({ active }: { active: boolean }): MobileLoginQrState {
  const { t, locale } = useI18n()
  const { activeAccount, getFreshAccessToken, refreshDesktopState } = useWorkbench()
  const bridge = getDesktopBridge()

  const [qrRecord, setQrRecord] = useState<MobileLoginQrCreateResponse | null>(null)
  const [status, setStatus] = useState<MobileLoginStatus>("pending_scan")
  const [deviceName, setDeviceName] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [fullAccessRequired, setFullAccessRequired] = useState(false)
  const [upgradingFullAccess, setUpgradingFullAccess] = useState(false)
  const [upgradeUserCode, setUpgradeUserCode] = useState<string | null>(null)
  const [confirmBusy, setConfirmBusy] = useState(false)

  const abortRef = useRef<AbortController | null>(null)

  const mintQr = useCallback(async () => {
    if (!activeAccount) return
    abortRef.current?.abort()
    const ctrl = new AbortController()
    abortRef.current = ctrl

    setLoading(true)
    setError(null)
    setFullAccessRequired(false)
    setUpgradingFullAccess(false)
    setUpgradeUserCode(null)
    setQrRecord(null)
    setDeviceName(null)
    setStatus("pending_scan")

    try {
      const token = await getFreshAccessToken()
      const created = await createMobileLoginQr(activeAccount.serverUrl, token, ctrl.signal)
      if (ctrl.signal.aborted) return
      setQrRecord(created)
      setStatus("pending_scan")
    } catch (err) {
      if (ctrl.signal.aborted) return
      if (err instanceof ControlApiError && err.status === 403 && err.code === "full_access_required") {
        setFullAccessRequired(true)
        setError(t("mobileLogin.fullAccessRequired"))
      } else {
        setError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      if (!ctrl.signal.aborted) setLoading(false)
    }
  }, [activeAccount, getFreshAccessToken, t])

  const handleUpgradeFullAccess = useCallback(async () => {
    if (!bridge || !activeAccount || upgradingFullAccess) return
    setUpgradingFullAccess(true)
    setUpgradeUserCode(null)
    try {
      const started = await bridge.auth.loginStart({
        serverUrl: activeAccount.serverUrl,
        openBrowser: true,
        watch: true,
      })
      setUpgradeUserCode(started.user_code)
    } catch (err) {
      setUpgradingFullAccess(false)
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }, [activeAccount, bridge, upgradingFullAccess])

  useEffect(() => {
    if (!active || !upgradingFullAccess || !bridge) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null

    const tick = async () => {
      if (cancelled) return
      try {
        const res = await bridge.auth.loginPoll()
        if (cancelled) return
        if (
          res.status === "approved" ||
          (res.status === "none" && res.auth?.logged_in && res.auth.access_level === "full")
        ) {
          setUpgradingFullAccess(false)
          setUpgradeUserCode(null)
          await refreshDesktopState().catch(() => undefined)
          if (!cancelled) void mintQr()
          return
        }
        if (res.status === "denied" || res.status === "expired") {
          setUpgradingFullAccess(false)
          setUpgradeUserCode(null)
          return
        }
      } catch {
        if (cancelled) return
        setUpgradingFullAccess(false)
        setUpgradeUserCode(null)
        return
      }
      if (!cancelled) {
        timer = setTimeout(() => {
          void tick()
        }, POLL_INTERVAL_MS)
      }
    }

    timer = setTimeout(() => {
      void tick()
    }, POLL_INTERVAL_MS)

    return () => {
      cancelled = true
      if (timer !== null) clearTimeout(timer)
    }
  }, [active, bridge, mintQr, refreshDesktopState, upgradingFullAccess])

  const isActive = active && Boolean(activeAccount)

  useEffect(() => {
    if (!isActive) {
      abortRef.current?.abort()
      abortRef.current = null
      return
    }
    queueMicrotask(() => {
      void mintQr()
    })
    return () => {
      abortRef.current?.abort()
      abortRef.current = null
    }
  }, [isActive, mintQr])

  // Wall-clock expiry guard (re-arms if monotonic setTimeout fires slightly before wall-clock deadline).
  useEffect(() => {
    if (!active || !qrRecord) return
    if (status === "approved" || status === "consumed" || status === "rejected" || status === "expired") {
      return
    }
    const deadlineMs = Date.parse(qrRecord.expires_at)
    if (!Number.isFinite(deadlineMs)) return

    let timer: ReturnType<typeof setTimeout> | null = null
    const arm = () => {
      const remaining = deadlineMs - Date.now()
      if (remaining <= 0) {
        setStatus("expired")
        return
      }
      timer = setTimeout(arm, Math.min(remaining + 25, 30_000))
    }
    arm()
    return () => {
      if (timer !== null) clearTimeout(timer)
    }
  }, [active, qrRecord, status])

  // Poll `/auth/mobile-login/status` while waiting for scan or awaiting user confirmation.
  useEffect(() => {
    if (!active || !activeAccount || !qrRecord) return
    if (status !== "pending_scan" && status !== "pending_web_confirm") return

    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const pollCtrl = new AbortController()

    const tick = async () => {
      if (cancelled) return
      try {
        const token = await getFreshAccessToken()
        const res = await fetchMobileLoginStatus(
          activeAccount.serverUrl,
          token,
          qrRecord.login_token,
          pollCtrl.signal
        )
        if (cancelled) return
        if (res.device_name) setDeviceName(res.device_name)
        setStatus(res.status)
        if (res.status !== "pending_scan" && res.status !== "pending_web_confirm") {
          return
        }
      } catch (err) {
        if (cancelled) return
        if (err instanceof ControlApiError && (err.status === 410 || err.status === 401)) {
          setStatus("expired")
          return
        }
      }
      if (!cancelled) {
        timer = setTimeout(() => {
          void tick()
        }, POLL_INTERVAL_MS)
      }
    }

    timer = setTimeout(() => {
      void tick()
    }, POLL_INTERVAL_MS)

    return () => {
      cancelled = true
      pollCtrl.abort()
      if (timer !== null) clearTimeout(timer)
    }
  }, [active, activeAccount, getFreshAccessToken, qrRecord, status])

  const qrSvg = useMemo(() => {
    if (!activeAccount || !qrRecord) return null
    try {
      const serverUrl = resolveQrServerUrl(activeAccount.serverUrl)
      const labelParts = [qrRecord.display_name.trim(), qrRecord.user_email?.trim()].filter(Boolean)
      const payload: MobileLoginQrPayload = {
        type: "agents-anywhere.mobile-login",
        version: 3,
        serverUrl,
        userId: qrRecord.user_id,
        userLabel: labelParts.join(" · ") || qrRecord.user_id,
        loginToken: qrRecord.login_token,
        expiresAt: qrRecord.expires_at,
      }
      const matrix = encodeQrMatrix(JSON.stringify(payload), "M")
      return buildQrSvgPath(matrix, 4)
    } catch {
      return null
    }
  }, [activeAccount, qrRecord])

  const formattedExpiry = useMemo(() => {
    if (!qrRecord) return ""
    const parsed = new Date(qrRecord.expires_at)
    if (Number.isNaN(parsed.getTime())) return ""
    return parsed.toLocaleTimeString(intlLocale(locale), {
      hour: "2-digit",
      minute: "2-digit",
    })
  }, [locale, qrRecord])

  const handleConfirm = useCallback(
    async (approved: boolean) => {
      if (!activeAccount || !qrRecord || confirmBusy) return
      setConfirmBusy(true)
      try {
        const token = await getFreshAccessToken()
        const res = await confirmMobileLogin(
          activeAccount.serverUrl,
          token,
          qrRecord.login_token,
          approved
        )
        if (res.device_name) setDeviceName(res.device_name)
        setStatus(res.status)
      } catch (err) {
        if (err instanceof ControlApiError && err.status === 410) {
          setStatus("expired")
        } else {
          toast.error(err instanceof Error ? err.message : String(err))
        }
      } finally {
        setConfirmBusy(false)
      }
    },
    [activeAccount, confirmBusy, getFreshAccessToken, qrRecord]
  )

  const effectiveQrRecord = isActive ? qrRecord : null
  const effectiveStatus: MobileLoginStatus = isActive ? status : "pending_scan"
  const effectiveDeviceName = isActive ? deviceName : null
  const resolvedDevice = effectiveDeviceName?.trim() || t("mobileLogin.defaultPhoneName")
  const isApproved = effectiveStatus === "approved" || effectiveStatus === "consumed"

  return {
    qrRecord: effectiveQrRecord,
    qrSvg: isActive ? qrSvg : null,
    status: effectiveStatus,
    deviceName: effectiveDeviceName,
    resolvedDevice,
    isApproved,
    loading: isActive ? loading : false,
    error: isActive ? error : null,
    fullAccessRequired: isActive ? fullAccessRequired : false,
    upgradingFullAccess: isActive ? upgradingFullAccess : false,
    upgradeUserCode: isActive ? upgradeUserCode : null,
    confirmBusy: isActive ? confirmBusy : false,
    formattedExpiry: isActive ? formattedExpiry : "",
    canUpgradeFullAccess: Boolean(bridge),
    mintQr,
    handleUpgradeFullAccess,
    handleConfirm,
  }
}
