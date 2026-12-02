// Desktop (Electron, `desktop-v3/`) integration.
//
// The desktop app loads this workbench from its own bundle (`app://aa/`, static export built with
// `AA_DESKTOP_EXPORT=1`), so it is a "verified app" in the E2EE model: encrypted devices render the green lock.
// Its preload script exposes a typed bridge as `window.aaDesktop`; secrets that a browser keeps in
// IndexedDB (client E2E private key, refresh tokens, BYOK keys) go to the OS keychain through `secureStore`.
//
// Everything here is a safe no-op in the browser: `getDesktopBridge()` returns `null`.

import type {
  LocalAdminAccessToken,
  LocalAdminAuthStatus,
  LocalAdminLoginStart,
  LocalAdminLoginState,
  LocalAdminLogoutResponse,
  LocalAdminMcpResponse,
  LocalAdminPairing,
  LocalAdminPairingEvent,
  LocalAdminResolvePairingResponse,
  LocalAdminStatus,
  PairedClientsListResponse,
  RevokePairedClientResponse,
} from "@/lib/generated/local-admin"
import type { DeviceMode, TrustTier } from "@/lib/types/v3"

export type {
  LocalAdminAccessToken,
  LocalAdminAuthStatus,
  LocalAdminLoginStart,
  LocalAdminLoginState,
  LocalAdminLogoutResponse,
  LocalAdminMcpResponse,
  LocalAdminPairing,
  LocalAdminPairingEvent,
  LocalAdminResolvePairingResponse,
  LocalAdminStatus,
  PairedClientsListResponse,
  RevokePairedClientResponse,
}

export type DesktopConnectorMode = DeviceMode

export type DesktopOwnershipMode =
  | "stopped"
  | "starting"
  | "managed"
  | "attached"
  | "conflict"
  | "error"

export type ConflictAction = "replace" | "retry" | "quit"

export interface DesktopConflictInfo {
  kind: "incompatible_version" | "unresponsive_lock"
  pid?: number
  foundVersion?: string
  expectedVersion: string
  dataDir: string
  message: string
}

/** Plain local tunnel (`mtun_...`) to the 7 local business services on `LocalRouter` (no pairing). */
export interface DesktopLocalConnection {
  routerUrl: string
  httpUrl: string | null
  credential: string
  deviceId: string
  expiresAt: string
}

export interface DesktopStateSnapshot {
  ownership: DesktopOwnershipMode
  conflict: DesktopConflictInfo | null
  status: LocalAdminStatus | null
  localConnection: DesktopLocalConnection | null
  pendingPairings: LocalAdminPairing[]
  lastError: string | null
  dataDir: string
}

export interface DesktopSettings {
  controlUrl: string
}

export interface DesktopBridge {
  readonly version: string
  readonly platform: "darwin" | "win32" | "linux" | string
  readonly secureStore: {
    available(): Promise<boolean>
    get(key: string): Promise<string | null>
    set(key: string, value: string): Promise<void>
    delete(key: string): Promise<void>
  }
  readonly connector: {
    getState(): Promise<DesktopStateSnapshot>
    start(): Promise<DesktopStateSnapshot>
    stop(): Promise<DesktopStateSnapshot>
    resolveConflict(action: ConflictAction): Promise<DesktopStateSnapshot>
    refreshLocalConnection(): Promise<DesktopLocalConnection>
    onState(listener: (state: DesktopStateSnapshot) => void): () => void
    onLocalConnection(listener: (conn: DesktopLocalConnection | null) => void): () => void
  }
  readonly auth: {
    status(): Promise<LocalAdminAuthStatus>
    loginStart(input?: {
      serverUrl?: string
      openBrowser?: boolean
      watch?: boolean
    }): Promise<LocalAdminLoginStart>
    loginPoll(): Promise<LocalAdminLoginState>
    getAccessToken(minValiditySeconds?: number): Promise<LocalAdminAccessToken>
    logout(options?: { unbind?: boolean }): Promise<LocalAdminLogoutResponse>
    enrollOnline(mode: DeviceMode): Promise<LocalAdminStatus>
    goOnline(): Promise<LocalAdminStatus>
    goOffline(): Promise<LocalAdminStatus>
    switchMode(mode: DeviceMode): Promise<LocalAdminStatus>
    setMcp(allow: boolean): Promise<LocalAdminMcpResponse>
  }
  readonly pairings: {
    list(includeTerminal?: boolean): Promise<LocalAdminPairing[]>
    resolve(input: {
      pairingId: string
      decision: "approve" | "reject"
      sasCode?: string
    }): Promise<LocalAdminResolvePairingResponse>
    listClients(): Promise<PairedClientsListResponse>
    revokeClient(clientPubKey: string): Promise<RevokePairedClientResponse>
    onEvent(listener: (event: LocalAdminPairingEvent) => void): () => void
  }
  readonly settings: {
    get(): Promise<DesktopSettings>
    setControlUrl(url: string): Promise<DesktopSettings>
  }
  openExternal(url: string): Promise<void>
  onDeepLink(listener: (route: string) => void): () => void
}

declare global {
  interface Window {
    aaDesktop?: DesktopBridge
  }
}

/** The desktop bridge when running inside `desktop-v3`, otherwise `null`. */
export function getDesktopBridge(): DesktopBridge | null {
  if (typeof window === "undefined") return null
  return window.aaDesktop ?? null
}

/** Alias for `getDesktopBridge()`. */
export function desktopBridge(): DesktopBridge | null {
  return getDesktopBridge()
}

export function isDesktopApp(): boolean {
  return getDesktopBridge() !== null
}

/** Trust tier of this client for pinned E2EE devices: the desktop bundle is verified, a browser is not. */
export function clientTrustTier(): TrustTier {
  return isDesktopApp() ? "verified_app" : "web_browser"
}

/** `client_platform` reported to the control plane at sign-in and SAS pairing. */
export function clientPlatform(): "web" | "desktop" {
  return isDesktopApp() ? "desktop" : "web"
}

/**
 * URL to fetch a control-plane endpoint with. In the desktop app, absolute http(s) URLs go through the app's
 * own proxy (`app://aa/api/remote`), so control planes need no CORS allowance for the desktop origin;
 * `/api/control/*` is answered by the app directly. Unchanged in the browser.
 */
export function controlFetchUrl(url: string): string {
  if (!isDesktopApp() || !/^https?:\/\//.test(url)) return url
  return `/api/remote?url=${encodeURIComponent(url)}`
}

// ── Secrets ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** Marker left in IndexedDB where the real value lives in the OS keychain. */
export const KEYCHAIN_PLACEHOLDER = "@aa-desktop-keychain"

/**
 * Move `value` into the OS keychain under `key` and return what IndexedDB should keep instead.
 * Without the desktop bridge (or when the keychain is unavailable) the value itself is returned.
 */
export async function sealSecret(key: string, value: string | null | undefined): Promise<string | null> {
  if (value === null || value === undefined || value === "") return value ?? null
  const bridge = getDesktopBridge()
  if (!bridge || !(await bridge.secureStore.available().catch(() => false))) return value
  await bridge.secureStore.set(key, value)
  return KEYCHAIN_PLACEHOLDER
}

/** Resolve a value written by `sealSecret`. */
export async function openSecret(key: string, stored: string | null | undefined): Promise<string | null> {
  if (stored !== KEYCHAIN_PLACEHOLDER) return stored ?? null
  const bridge = getDesktopBridge()
  if (!bridge) return null
  return bridge.secureStore.get(key)
}

export async function forgetSecret(key: string): Promise<void> {
  const bridge = getDesktopBridge()
  if (bridge) await bridge.secureStore.delete(key).catch(() => undefined)
}
