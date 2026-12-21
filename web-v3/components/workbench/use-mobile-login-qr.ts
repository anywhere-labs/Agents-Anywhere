"use client"

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react"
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
import { useWorkbench } from "@/lib/state/workbench-context"
import type {
  MobileLoginQrCreateResponse,
  MobileLoginQrPayload,
  MobileLoginStatus,
  MobileLoginStatusResponse,
} from "@/lib/types/v3"

export type QrSvgData = ReturnType<typeof buildQrSvgPath>

const POLL_INTERVAL_MS = 1500
const MAX_EXPIRY_TIMER_SLICE_MS = 30_000

export interface MobileLoginQrAccount {
  accountId: string
  serverUrl: string
}

export interface MobileLoginQrSnapshot {
  qrRecord: MobileLoginQrCreateResponse | null
  status: MobileLoginStatus
  deviceName: string | null
  loading: boolean
  error: string | null
  fullAccessRequired: boolean
  confirmBusy: boolean
}

export interface MobileLoginQrControllerDeps {
  getFreshAccessToken: () => Promise<string>
  formatFullAccessRequired: () => string
  onConfirmError: (message: string) => void
  createQr?: (
    serverUrl: string,
    token: string,
    signal?: AbortSignal
  ) => Promise<MobileLoginQrCreateResponse>
  fetchStatus?: (
    serverUrl: string,
    token: string,
    loginToken: string,
    signal?: AbortSignal
  ) => Promise<MobileLoginStatusResponse>
  confirmLogin?: (
    serverUrl: string,
    token: string,
    loginToken: string,
    approved: boolean,
    signal?: AbortSignal
  ) => Promise<MobileLoginStatusResponse>
  pollIntervalMs?: number
  now?: () => number
}

const INITIAL_SNAPSHOT: MobileLoginQrSnapshot = {
  qrRecord: null,
  status: "pending_scan",
  deviceName: null,
  loading: false,
  error: null,
  fullAccessRequired: false,
  confirmBusy: false,
}

function isTerminalQrStatus(status: MobileLoginStatus): boolean {
  return status !== "pending_scan" && status !== "pending_web_confirm"
}

/**
 * Framework-free state machine for cloud mobile QR sign-in.
 *
 * Every async operation (`mintQr`, status polling, wall-clock expiry, `handleConfirm`, and
 * `handleConfirm`'s `finally` block) is guarded by a monotonic request/generation counter PLUS
 * `(accountId, loginToken)` identity checks so any stale response, 410 expiry, error toast, or
 * `finally` cleanup from QR A is completely ignored once QR B is minted, the account switches,
 * or the dialog closes.
 */
export class MobileLoginQrController {
  private deps: MobileLoginQrControllerDeps
  private state: MobileLoginQrSnapshot = { ...INITIAL_SNAPSHOT }
  private readonly listeners = new Set<() => void>()

  private active = false
  private account: MobileLoginQrAccount | null = null
  /** Monotonic generation bumped on every mint, account change, or deactivation. */
  private qrGen = 0
  /** Monotonic confirmation sequence bumped on every confirm start and every QR invalidation. */
  private confirmSeq = 0

  private mintAbort: AbortController | null = null
  private pollAbort: AbortController | null = null
  private confirmAbort: AbortController | null = null
  private pollTimer: ReturnType<typeof setTimeout> | null = null
  private expiryTimer: ReturnType<typeof setTimeout> | null = null

  constructor(deps: MobileLoginQrControllerDeps) {
    this.deps = deps
  }

  updateDeps(deps: MobileLoginQrControllerDeps): void {
    this.deps = deps
  }

  getSnapshot(): MobileLoginQrSnapshot {
    return this.state
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(): void {
    for (const listener of [...this.listeners]) {
      listener()
    }
  }

  private setState(patch: Partial<MobileLoginQrSnapshot>): void {
    const next: MobileLoginQrSnapshot = { ...this.state, ...patch }
    if (
      next.qrRecord === this.state.qrRecord &&
      next.status === this.state.status &&
      next.deviceName === this.state.deviceName &&
      next.loading === this.state.loading &&
      next.error === this.state.error &&
      next.fullAccessRequired === this.state.fullAccessRequired &&
      next.confirmBusy === this.state.confirmBusy
    ) {
      return
    }
    this.state = next
    this.emit()
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now()
  }

  private pollIntervalMs(): number {
    return this.deps.pollIntervalMs ?? POLL_INTERVAL_MS
  }

  private isCurrentGeneration(gen: number, accountId: string): boolean {
    return this.active && this.qrGen === gen && this.account?.accountId === accountId
  }

  private isCurrentQr(gen: number, accountId: string, loginToken: string): boolean {
    return (
      this.isCurrentGeneration(gen, accountId) &&
      this.state.qrRecord?.login_token === loginToken
    )
  }

  private isCurrentConfirm(
    gen: number,
    confirmSeq: number,
    accountId: string,
    loginToken: string
  ): boolean {
    return this.isCurrentQr(gen, accountId, loginToken) && this.confirmSeq === confirmSeq
  }

  private stopTimersAndPolls(): void {
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer)
      this.pollTimer = null
    }
    if (this.expiryTimer !== null) {
      clearTimeout(this.expiryTimer)
      this.expiryTimer = null
    }
    this.pollAbort?.abort()
    this.pollAbort = null
  }

  private invalidateInFlight(): void {
    this.qrGen += 1
    this.confirmSeq += 1
    this.stopTimersAndPolls()
    this.mintAbort?.abort()
    this.mintAbort = null
    this.confirmAbort?.abort()
    this.confirmAbort = null
  }

  syncContext(active: boolean, account: MobileLoginQrAccount | null): void {
    const prevUsable = this.active && this.account !== null
    const nextUsable = active && account !== null
    const accountChanged =
      this.account?.accountId !== account?.accountId ||
      this.account?.serverUrl !== account?.serverUrl

    this.active = active
    this.account = account

    if (!nextUsable) {
      if (
        prevUsable ||
        this.state.qrRecord !== null ||
        this.state.loading ||
        this.state.confirmBusy ||
        this.state.status !== "pending_scan" ||
        this.state.deviceName !== null ||
        this.state.error !== null ||
        this.state.fullAccessRequired
      ) {
        this.deactivate()
      }
      return
    }

    if (!prevUsable || accountChanged) {
      void this.mintQr()
    }
  }

  deactivate(): void {
    this.active = false
    this.invalidateInFlight()
    this.setState({ ...INITIAL_SNAPSHOT })
  }

  dispose(): void {
    this.deactivate()
    this.listeners.clear()
  }

  async mintQr(): Promise<void> {
    if (!this.active || !this.account) return
    const reqAccount = this.account

    this.invalidateInFlight()
    const gen = this.qrGen
    const ctrl = new AbortController()
    this.mintAbort = ctrl

    this.setState({
      qrRecord: null,
      status: "pending_scan",
      deviceName: null,
      loading: true,
      error: null,
      fullAccessRequired: false,
      confirmBusy: false,
    })

    const createQr = this.deps.createQr ?? createMobileLoginQr
    try {
      const token = await this.deps.getFreshAccessToken()
      if (ctrl.signal.aborted || !this.isCurrentGeneration(gen, reqAccount.accountId)) return
      const created = await createQr(reqAccount.serverUrl, token, ctrl.signal)
      if (ctrl.signal.aborted || !this.isCurrentGeneration(gen, reqAccount.accountId)) return
      this.setState({
        qrRecord: created,
        status: "pending_scan",
        deviceName: null,
        loading: false,
      })
      this.armExpiryGuard(gen, reqAccount.accountId, created)
      this.startPolling(gen, reqAccount, created.login_token)
    } catch (err) {
      if (ctrl.signal.aborted || !this.isCurrentGeneration(gen, reqAccount.accountId)) return
      if (err instanceof ControlApiError && err.status === 403 && err.code === "full_access_required") {
        this.setState({
          fullAccessRequired: true,
          error: this.deps.formatFullAccessRequired(),
          loading: false,
        })
      } else {
        this.setState({
          error: err instanceof Error ? err.message : String(err),
          loading: false,
        })
      }
    } finally {
      if (this.mintAbort === ctrl) {
        this.mintAbort = null
      }
      if (!ctrl.signal.aborted && this.isCurrentGeneration(gen, reqAccount.accountId) && this.state.loading) {
        this.setState({ loading: false })
      }
    }
  }

  private armExpiryGuard(
    gen: number,
    accountId: string,
    record: MobileLoginQrCreateResponse
  ): void {
    const deadlineMs = Date.parse(record.expires_at)
    if (!Number.isFinite(deadlineMs)) return

    const arm = () => {
      if (!this.isCurrentQr(gen, accountId, record.login_token)) return
      if (isTerminalQrStatus(this.state.status)) return
      const remaining = deadlineMs - this.now()
      if (remaining <= 0) {
        this.stopTimersAndPolls()
        this.setState({ status: "expired" })
        return
      }
      this.expiryTimer = setTimeout(arm, Math.min(remaining + 25, MAX_EXPIRY_TIMER_SLICE_MS))
    }
    arm()
  }

  private startPolling(
    gen: number,
    reqAccount: MobileLoginQrAccount,
    loginToken: string
  ): void {
    const pollCtrl = new AbortController()
    this.pollAbort = pollCtrl
    const fetchStatus = this.deps.fetchStatus ?? fetchMobileLoginStatus

    const tick = async () => {
      if (pollCtrl.signal.aborted || !this.isCurrentQr(gen, reqAccount.accountId, loginToken)) return
      if (isTerminalQrStatus(this.state.status)) return
      try {
        const token = await this.deps.getFreshAccessToken()
        if (pollCtrl.signal.aborted || !this.isCurrentQr(gen, reqAccount.accountId, loginToken)) return
        const res = await fetchStatus(reqAccount.serverUrl, token, loginToken, pollCtrl.signal)
        if (pollCtrl.signal.aborted || !this.isCurrentQr(gen, reqAccount.accountId, loginToken)) return
        if (isTerminalQrStatus(this.state.status)) return
        this.setState({
          ...(res.device_name ? { deviceName: res.device_name } : {}),
          status: res.status,
        })
        if (isTerminalQrStatus(res.status)) {
          this.stopTimersAndPolls()
          return
        }
      } catch (err) {
        if (pollCtrl.signal.aborted || !this.isCurrentQr(gen, reqAccount.accountId, loginToken)) return
        if (err instanceof ControlApiError && (err.status === 410 || err.status === 401)) {
          this.stopTimersAndPolls()
          this.setState({ status: "expired" })
          return
        }
      }
      if (
        !pollCtrl.signal.aborted &&
        this.isCurrentQr(gen, reqAccount.accountId, loginToken) &&
        !isTerminalQrStatus(this.state.status)
      ) {
        this.pollTimer = setTimeout(() => {
          void tick()
        }, this.pollIntervalMs())
      }
    }

    this.pollTimer = setTimeout(() => {
      void tick()
    }, this.pollIntervalMs())
  }

  async handleConfirm(approved: boolean): Promise<void> {
    if (!this.active || !this.account || !this.state.qrRecord || this.state.confirmBusy) return

    const reqAccount = this.account
    const reqLoginToken = this.state.qrRecord.login_token
    const reqGen = this.qrGen
    const reqConfirmSeq = ++this.confirmSeq

    this.confirmAbort?.abort()
    const ctrl = new AbortController()
    this.confirmAbort = ctrl

    this.setState({ confirmBusy: true })

    const confirmLogin = this.deps.confirmLogin ?? confirmMobileLogin
    try {
      const token = await this.deps.getFreshAccessToken()
      if (
        ctrl.signal.aborted ||
        !this.isCurrentConfirm(reqGen, reqConfirmSeq, reqAccount.accountId, reqLoginToken)
      ) {
        return
      }
      const res = await confirmLogin(
        reqAccount.serverUrl,
        token,
        reqLoginToken,
        approved,
        ctrl.signal
      )
      if (
        ctrl.signal.aborted ||
        !this.isCurrentConfirm(reqGen, reqConfirmSeq, reqAccount.accountId, reqLoginToken)
      ) {
        return
      }
      this.setState({
        ...(res.device_name ? { deviceName: res.device_name } : {}),
        status: res.status,
      })
      if (isTerminalQrStatus(res.status)) {
        this.stopTimersAndPolls()
      }
    } catch (err) {
      if (
        ctrl.signal.aborted ||
        !this.isCurrentConfirm(reqGen, reqConfirmSeq, reqAccount.accountId, reqLoginToken)
      ) {
        return
      }
      if (err instanceof ControlApiError && err.status === 410) {
        this.stopTimersAndPolls()
        this.setState({ status: "expired" })
      } else {
        this.deps.onConfirmError(err instanceof Error ? err.message : String(err))
      }
    } finally {
      if (this.confirmAbort === ctrl) {
        this.confirmAbort = null
      }
      if (this.isCurrentConfirm(reqGen, reqConfirmSeq, reqAccount.accountId, reqLoginToken)) {
        this.setState({ confirmBusy: false })
      }
    }
  }
}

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
 * status polling, Desktop full-access upgrade, and race-safe approval/decline confirmation.
 */
export function useMobileLoginQr({ active }: { active: boolean }): MobileLoginQrState {
  const { t, locale } = useI18n()
  const { activeAccount, getFreshAccessToken, refreshDesktopState } = useWorkbench()
  const bridge = getDesktopBridge()

  const [controller] = useState(
    () =>
      new MobileLoginQrController({
        getFreshAccessToken: () => Promise.reject(new Error("Controller not initialized")),
        formatFullAccessRequired: () => "",
        onConfirmError: (msg) => toast.error(msg),
        pollIntervalMs: POLL_INTERVAL_MS,
      })
  )

  useEffect(() => {
    controller.updateDeps({
      getFreshAccessToken,
      formatFullAccessRequired: () => t("mobileLogin.fullAccessRequired"),
      onConfirmError: (msg) => toast.error(msg),
      pollIntervalMs: POLL_INTERVAL_MS,
    })
  }, [controller, getFreshAccessToken, t])

  const subscribe = useCallback((listener: () => void) => controller.subscribe(listener), [controller])
  const getSnapshot = useCallback(() => controller.getSnapshot(), [controller])
  const snapshot: MobileLoginQrSnapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  const activeAccountId = activeAccount?.accountId ?? null
  const activeServerUrl = activeAccount?.serverUrl ?? null
  const isActive = active && Boolean(activeAccountId && activeServerUrl)
  const upgradeScopeKey = isActive ? `${activeAccountId}:${activeServerUrl}` : null

  const [upgradeState, setUpgradeState] = useState<{
    scopeKey: string | null
    active: boolean
    userCode: string | null
  }>({ scopeKey: null, active: false, userCode: null })
  const upgradingFullAccess = upgradeScopeKey !== null && upgradeState.scopeKey === upgradeScopeKey && upgradeState.active
  const upgradeUserCode = upgradeScopeKey !== null && upgradeState.scopeKey === upgradeScopeKey ? upgradeState.userCode : null

  useEffect(() => {
    return () => {
      controller.dispose()
    }
  }, [controller])

  useEffect(() => {
    if (!isActive || !activeAccountId || !activeServerUrl) {
      controller.syncContext(false, null)
      return
    }
    let cancelled = false
    const account = { accountId: activeAccountId, serverUrl: activeServerUrl }
    queueMicrotask(() => {
      if (!cancelled) {
        controller.syncContext(true, account)
      }
    })
    return () => {
      cancelled = true
      controller.syncContext(false, null)
    }
  }, [activeAccountId, activeServerUrl, controller, isActive])

  const mintQr = useCallback(async () => {
    setUpgradeState({ scopeKey: upgradeScopeKey, active: false, userCode: null })
    await controller.mintQr()
  }, [controller, upgradeScopeKey])

  const handleUpgradeFullAccess = useCallback(async () => {
    if (!bridge || !activeAccount || !upgradeScopeKey || upgradingFullAccess) return
    const reqScopeKey = upgradeScopeKey
    setUpgradeState({ scopeKey: reqScopeKey, active: true, userCode: null })
    try {
      const started = await bridge.auth.loginStart({
        serverUrl: activeAccount.serverUrl,
        openBrowser: true,
        watch: true,
      })
      setUpgradeState((prev) =>
        prev.scopeKey === reqScopeKey && prev.active
          ? { scopeKey: reqScopeKey, active: true, userCode: started.user_code }
          : prev
      )
    } catch (err) {
      setUpgradeState((prev) =>
        prev.scopeKey === reqScopeKey ? { scopeKey: reqScopeKey, active: false, userCode: null } : prev
      )
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }, [activeAccount, bridge, upgradeScopeKey, upgradingFullAccess])

  useEffect(() => {
    if (!active || !upgradingFullAccess || !bridge || !upgradeScopeKey) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const reqScopeKey = upgradeScopeKey

    const clearUpgrade = () => {
      setUpgradeState((prev) =>
        prev.scopeKey === reqScopeKey ? { scopeKey: reqScopeKey, active: false, userCode: null } : prev
      )
    }

    const tick = async () => {
      if (cancelled) return
      try {
        const res = await bridge.auth.loginPoll()
        if (cancelled) return
        if (
          res.status === "approved" ||
          (res.status === "none" && res.auth?.logged_in && res.auth.access_level === "full")
        ) {
          clearUpgrade()
          await refreshDesktopState().catch(() => undefined)
          if (!cancelled) void controller.mintQr()
          return
        }
        if (res.status === "denied" || res.status === "expired") {
          clearUpgrade()
          return
        }
      } catch {
        if (cancelled) return
        clearUpgrade()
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
  }, [active, bridge, controller, refreshDesktopState, upgradeScopeKey, upgradingFullAccess])

  const qrRecord = snapshot.qrRecord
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
      await controller.handleConfirm(approved)
    },
    [controller]
  )

  const effectiveQrRecord = isActive ? snapshot.qrRecord : null
  const effectiveStatus: MobileLoginStatus = isActive ? snapshot.status : "pending_scan"
  const effectiveDeviceName = isActive ? snapshot.deviceName : null
  const resolvedDevice = effectiveDeviceName?.trim() || t("mobileLogin.defaultPhoneName")
  const isApproved = effectiveStatus === "approved" || effectiveStatus === "consumed"

  return {
    qrRecord: effectiveQrRecord,
    qrSvg: isActive ? qrSvg : null,
    status: effectiveStatus,
    deviceName: effectiveDeviceName,
    resolvedDevice,
    isApproved,
    loading: isActive ? snapshot.loading : false,
    error: isActive ? snapshot.error : null,
    fullAccessRequired: isActive ? snapshot.fullAccessRequired : false,
    upgradingFullAccess: isActive ? upgradingFullAccess : false,
    upgradeUserCode: isActive ? upgradeUserCode : null,
    confirmBusy: isActive ? snapshot.confirmBusy : false,
    formattedExpiry: isActive ? formattedExpiry : "",
    canUpgradeFullAccess: Boolean(bridge),
    mintQr,
    handleUpgradeFullAccess,
    handleConfirm,
  }
}
