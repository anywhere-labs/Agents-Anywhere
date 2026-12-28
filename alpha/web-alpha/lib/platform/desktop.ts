// Desktop (Electron, `desktop-v3/`) integration.
//
// The desktop app loads this workbench from its own bundle (`app://aa/`, static export built with
// `AA_DESKTOP_EXPORT=1`), so it is a "verified app" in the E2EE model: encrypted devices render the green lock.
// Its preload script exposes a typed bridge as `window.aaDesktop`; secrets that a browser keeps in
// IndexedDB (client E2E private key, refresh tokens, BYOK keys) go to the OS keychain through `secureStore`.
//
// Everything here is a safe no-op in the browser: `getDesktopBridge()` returns `null`.

import type {
  LanPairedClientInfo,
  LanPeerInfo,
  LanStatus,
  LocalAdminAccessToken,
  LocalAdminAuthStatus,
  LocalAdminLanDiscoverResponse,
  LocalAdminLanPairedClientsResponse,
  LocalAdminLanPairingQr,
  LocalAdminLanPeerPairCancelResponse,
  LocalAdminLanPeerPairPollResponse,
  LocalAdminLanPeerPairStartResponse,
  LocalAdminLanPeerRemoveResponse,
  LocalAdminLanPeersResponse,
  LocalAdminLanProbeResponse,
  LocalAdminLanRevokeResponse,
  LocalAdminLocalMcpConfig,
  LocalAdminLoginCancelResponse,
  LocalAdminLoginHandoffStart,
  LocalAdminLoginStart,
  LocalAdminLoginState,
  LocalAdminLogoutResponse,
  LocalAdminMcpResponse,
  LocalAdminPairing,
  LocalAdminPairingEvent,
  LocalAdminResolvePairingResponse,
  LocalAdminStatus,
  LocalAdminTelemetryResponse,
  PairedClientsListResponse,
  RevokePairedClientResponse,
} from "@/lib/generated/local-admin"
import type { DeviceMode, TrustTier } from "@/lib/types/v3"

export type {
  LanPairedClientInfo,
  LanPeerInfo,
  LanStatus,
  LocalAdminAccessToken,
  LocalAdminAuthStatus,
  LocalAdminLanDiscoverResponse,
  LocalAdminLanPairedClientsResponse,
  LocalAdminLanPairingQr,
  LocalAdminLanPeerPairCancelResponse,
  LocalAdminLanPeerPairPollResponse,
  LocalAdminLanPeerPairStartResponse,
  LocalAdminLanPeerRemoveResponse,
  LocalAdminLanPeersResponse,
  LocalAdminLanProbeResponse,
  LocalAdminLanRevokeResponse,
  LocalAdminLocalMcpConfig,
  LocalAdminLoginCancelResponse,
  LocalAdminLoginHandoffStart,
  LocalAdminLoginStart,
  LocalAdminLoginState,
  LocalAdminLogoutResponse,
  LocalAdminMcpResponse,
  LocalAdminPairing,
  LocalAdminPairingEvent,
  LocalAdminResolvePairingResponse,
  LocalAdminStatus,
  LocalAdminTelemetryResponse,
  PairedClientsListResponse,
  RevokePairedClientResponse,
}

export type LanDiscoveredDevice = LocalAdminLanDiscoverResponse["devices"][number]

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

export type DesktopThemeMode = "dark" | "light" | "system"
export type DesktopLocale = "zh-CN" | "en"
export type DesktopKeychainNoticeState = "idle" | "prompting" | "authorizing"
export type DesktopSidebarTranslucencyLevel = 10 | 20 | 30
export type DesktopSidebarTranslucencyMaterial = "mica" | "acrylic"
export type DesktopProxyMode = "system" | "direct" | "custom"

export interface DesktopWindowBounds {
  x?: number
  y?: number
  width: number
  height: number
  maximized?: boolean
}

export interface DesktopSettings {
  controlUrl: string
  theme?: DesktopThemeMode
  locale?: DesktopLocale
  windowBounds?: DesktopWindowBounds
  localOnlyProfiles?: string[]
  updateAutoDownload?: boolean
  updateAllowPrerelease?: boolean
  openAtLogin?: boolean
  silentLaunch?: boolean
  keychainNoticeAcknowledged?: boolean
  allowDevTools?: boolean
  sidebarTranslucency?: boolean
  sidebarTranslucencyLevel?: DesktopSidebarTranslucencyLevel
  sidebarTranslucencyMaterial?: DesktopSidebarTranslucencyMaterial
  serviceProxyMode?: DesktopProxyMode
  serviceProxyUrl?: string | null
  serviceProxyNoProxy?: string | null
  trustedUpdateOrigins?: string[]
  defaultControlUrl?: string
  sidebarTranslucencySupported?: boolean
  loginItemSupported?: boolean
  loginItemRequiresApproval?: boolean
}

export type DesktopUpdateStatus =
  | "idle"
  | "checking"
  | "available"
  | "downloading"
  | "ready"
  | "installing"
  | "upToDate"
  | "error"

export type DesktopUpdateMode = "auto" | "installer"
export type DesktopUpdateSource = "feed" | "server" | null
export type DesktopUpdateErrorCode =
  | "checkFailed"
  | "downloadNotConfigured"
  | "downloadFailed"
  | "installFailed"
  | "openFailed"
  | "ignoreFailed"

export interface DesktopUpdatePreferences {
  autoDownload?: boolean
  allowPrerelease?: boolean
  trustUnofficialOrigin?: {
    origin: string
    trusted: boolean
  }
}

export interface DesktopUpdateState {
  revision: number
  currentVersion: string
  latestVersion: string | null
  releaseNotes: string | null
  releaseDate: string | null
  status: DesktopUpdateStatus
  mode: DesktopUpdateMode
  source: DesktopUpdateSource
  canAutoInstall: boolean
  autoDownload: boolean
  allowPrerelease: boolean
  unofficialServerOrigin?: string | null
  unofficialAutoDownloadTrusted?: boolean
  updateSourceOrigin?: string | null
  isUnofficialUpdate?: boolean
  ignored: boolean
  dialogOpen: boolean
  progressPercent: number | null
  downloadedBytes: number
  totalBytes: number | null
  bytesPerSecond: number | null
  lastCheckedAt: string | null
  error: DesktopUpdateErrorCode | null
  errorDetail: string | null
}

export interface SideBrowserBounds {
  x: number
  y: number
  width: number
  height: number
}

export type SideBrowserViewportPreset = "responsive" | "mobile" | "tablet"

export interface SideBrowserTabState {
  tabId: string
  url: string
  title: string
  faviconUrl: string | null
  loading: boolean
  canGoBack: boolean
  canGoForward: boolean
  devToolsOpen: boolean
  lastError: string | null
}

export interface SideBrowserLayoutSync {
  activeTabId: string | null
  bounds: SideBrowserBounds | null
  visible: boolean
  viewportPreset?: SideBrowserViewportPreset
}

export type SideBrowserEvent =
  | { type: "state"; state: SideBrowserTabState }
  | { type: "open-tab"; sourceTabId: string; url: string }

export type FactoryResetStepId =
  | "stopping_services"
  | "clearing_secrets"
  | "clearing_browser_data"
  | "clearing_connector_data"
  | "restarting"

export interface FactoryResetProgressEvent {
  step: FactoryResetStepId
  percent: number
  status: "running" | "done" | "error"
  error?: string
}

export interface FactoryResetBackupPayload {
  exportedAt: string
  preferences?: Record<string, unknown> | null
  projects?: Array<{
    deviceId: string
    cwd: string
    name: string
    pinned?: boolean
  }>
  assistantConversations?: Array<{
    id: string
    title: string
    updatedAt: number
    messages: Record<string, unknown>[]
  }>
}

export interface FactoryResetExportResult {
  canceled: boolean
  filePath?: string
  bytes?: number
}

export interface FactoryResetResult {
  ok: boolean
  error?: string
  clearedPaths: string[]
}

export type NativeContextMenuIcon =
  | "pin"
  | "pin-off"
  | "arrow-up"
  | "arrow-down"
  | "arrow-left"
  | "arrow-right"
  | "pencil"
  | "copy"
  | "laptop"
  | "trash"
  | "archive"
  | "archive-restore"
  | "eye"
  | "eye-off"
  | "plus"
  | "square-pen"
  | "folder"
  | "folder-open"
  | "folder-input"
  | "file"
  | "download"
  | "link"
  | "unlink"
  | "external-link"
  | "globe"
  | "lock"
  | "refresh"
  | "x"
  | "terminal"
  | "code"
  | "git-fork"
  | "shrink"
  | "info"
  | "settings"
  | "undo"
  | "redo"
  | "scissors"
  | "clipboard-paste"
  | "check-square"
  | "eraser"
  | "send"
  | "shield"
  | "ban"
  | "check-circle"
  | "image"
  | "power"
  | "chevron-down"
  | "chevron-right"
  | "message-square"
  | "wrench"

export type NativeContextMenuRole =
  | "undo"
  | "redo"
  | "cut"
  | "copy"
  | "paste"
  | "pasteAndMatchStyle"
  | "selectAll"

export type NativeContextMenuItem =
  | { type: "separator" }
  | {
      type?: "normal" | "checkbox" | "radio"
      id: string
      label: string
      icon?: NativeContextMenuIcon
      destructive?: boolean
      enabled?: boolean
      checked?: boolean
      accelerator?: string
      role?: NativeContextMenuRole
      submenu?: NativeContextMenuItem[]
    }

export interface NativeContextMenuPosition {
  x?: number
  y?: number
  usePosition?: boolean
}

export interface DesktopCliCommandStatus {
  command: "orches" | "anywhere-cli" | "aa-connector"
  path: string
  installed: boolean
  managed: boolean
  upToDate: boolean
  conflict: boolean
}

export interface DesktopCliSkillTargetStatus {
  id: string
  label: string
  dir: string
  detected: boolean
  installed: boolean
  up_to_date: boolean
}

export interface DesktopCliStatus {
  platform: string
  binDir: string
  inPath: boolean
  installed: boolean
  upToDate: boolean
  needsShellRestart: boolean
  pathExportLine: string
  commands: {
    orches: DesktopCliCommandStatus
    anywhereCli?: DesktopCliCommandStatus
    aaConnector?: DesktopCliCommandStatus
  }
  skillTargets: DesktopCliSkillTargetStatus[]
}

export interface DesktopCliInstallResult {
  ok: boolean
  error?: string
  updatedShellProfile?: string | null
  status: DesktopCliStatus
}

export interface DesktopCliSkillInstallResult {
  ok: boolean
  error?: string
  entries: Array<{ id: string; label: string; dir: string; status: string }>
  status: DesktopCliStatus
}

export interface DesktopFileStat {
  exists: boolean
  isDirectory: boolean
  isFile: boolean
  size: number
}

export interface DesktopOpenWithApp {
  name: string
  path: string
  isDefault: boolean
}

export interface DesktopFileActionResult {
  ok: boolean
  canceled?: boolean
  error?: string
}

export interface DesktopNotificationPayload {
  title: string
  body?: string
  route?: string
  silent?: boolean
  urgent?: boolean
  iconDataUrl?: string
  tag?: string
  eventId?: string
}

export interface DesktopBridge {
  readonly version: string
  readonly platform: "darwin" | "win32" | "linux" | string
  readonly channel?: "release" | "alpha"
  readonly appName?: string
  readonly deepLinkScheme?: string
  readonly secureStore: {
    available(): Promise<boolean>
    get(key: string): Promise<string | null>
    set(key: string, value: string): Promise<void>
    delete(key: string): Promise<void>
    getKeychainNoticeState?: () => Promise<DesktopKeychainNoticeState>
    acknowledgeKeychainNotice?: () => Promise<void>
    onKeychainNotice?: (listener: (state: DesktopKeychainNoticeState) => void) => () => void
  }
  readonly connector: {
    getState(): Promise<DesktopStateSnapshot>
    start(): Promise<DesktopStateSnapshot>
    restart(): Promise<DesktopStateSnapshot>
    resolveConflict(action: ConflictAction): Promise<DesktopStateSnapshot>
    refreshLocalConnection(): Promise<DesktopLocalConnection>
    setTelemetry?: (enabled: boolean) => Promise<LocalAdminTelemetryResponse>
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
    loginHandoffStart?: (input: {
      serverUrl: string
      userId: string
      loginToken: string
      watch?: boolean
    }) => Promise<LocalAdminLoginHandoffStart>
    loginPoll(): Promise<LocalAdminLoginState>
    loginCancel?: () => Promise<LocalAdminLoginCancelResponse>
    getAccessToken(minValiditySeconds?: number): Promise<LocalAdminAccessToken>
    logout(options?: { unbind?: boolean }): Promise<LocalAdminLogoutResponse>
    enrollOnline(mode: DeviceMode): Promise<LocalAdminStatus>
    goOnline(): Promise<LocalAdminStatus>
    goOffline(): Promise<LocalAdminStatus>
    switchMode(mode: DeviceMode): Promise<LocalAdminStatus>
    setMcp(allow: boolean): Promise<LocalAdminMcpResponse>
    setMcpPolicy?: (policy: {
      allowLocalMcp?: boolean
      allowCloudMcp?: boolean
    }) => Promise<LocalAdminMcpResponse>
    getLocalMcp?: () => Promise<LocalAdminLocalMcpConfig>
    rotateLocalMcpToken?: () => Promise<LocalAdminLocalMcpConfig>
  }
  readonly pairings: {
    list(includeTerminal?: boolean): Promise<LocalAdminPairing[]>
    resolve(input: {
      pairingId: string
      decision: "allow" | "approve" | "reject"
      sasCode?: string
    }): Promise<LocalAdminResolvePairingResponse>
    listClients(): Promise<PairedClientsListResponse>
    revokeClient(clientPubKey: string): Promise<RevokePairedClientResponse>
    onEvent(listener: (event: LocalAdminPairingEvent) => void): () => void
  }
  readonly lan?: {
    status(): Promise<LanStatus>
    updateSettings(patch: {
      enabled?: boolean
      port?: number
      bind_mode?: "all" | "selected"
      selected_interfaces?: string[]
      custom_endpoints?: string[]
      mdns_enabled?: boolean
      allow_jump_relay?: boolean
      allow_being_relayed?: boolean
    }): Promise<LanStatus>
    createPairingQr(ttlSeconds?: number): Promise<LocalAdminLanPairingQr>
    listPairedClients(): Promise<LocalAdminLanPairedClientsResponse>
    updatePairedClient(input: {
      client_pub_key: string
      allow_relay_through?: boolean
      client_label?: string
    }): Promise<LanPairedClientInfo>
    revokePairedClient(clientPubKey: string): Promise<LocalAdminLanRevokeResponse>
    discover(input?: {
      timeout_ms?: number
      known_device_ids?: string[]
    }): Promise<LocalAdminLanDiscoverResponse>
    probe(input: {
      endpoints: string[]
      expected_device_id?: string
      expected_e2e_public_key?: string
    }): Promise<LocalAdminLanProbeResponse>
    startPeerPairing(input: {
      uri?: string
      endpoints?: string[]
      client_label?: string
      allow_relay?: boolean
      known_device_ids?: string[]
    }): Promise<LocalAdminLanPeerPairStartResponse>
    pollPeerPairing(pairingId: string): Promise<LocalAdminLanPeerPairPollResponse>
    cancelPeerPairing(pairingId: string): Promise<LocalAdminLanPeerPairCancelResponse>
    listPeers(): Promise<LocalAdminLanPeersResponse>
    updatePeer(input: {
      peer_device_id: string
      allow_relay?: boolean
      pinned_endpoint?: string | null
      custom_endpoints?: string[]
      name?: string
    }): Promise<LanPeerInfo>
    removePeer(peerDeviceId: string): Promise<LocalAdminLanPeerRemoveResponse>
    reconnectPeer(peerDeviceId: string): Promise<LanPeerInfo>
  }
  readonly settings: {
    get(): Promise<DesktopSettings>
    setControlUrl(url: string): Promise<DesktopSettings>
    update?: (patch: Partial<DesktopSettings>) => Promise<DesktopSettings>
  }
  readonly updates?: {
    getState(): Promise<DesktopUpdateState>
    check(): Promise<DesktopUpdateState>
    syncSession(serverUrl: string | null): Promise<DesktopUpdateState>
    download(): Promise<DesktopUpdateState>
    cancel?(): Promise<DesktopUpdateState>
    install(): Promise<DesktopUpdateState>
    ignore(): Promise<DesktopUpdateState>
    openDialog(): Promise<DesktopUpdateState>
    closeDialog(): Promise<DesktopUpdateState>
    setPreferences(patch: DesktopUpdatePreferences): Promise<DesktopUpdateState>
    onState(listener: (state: DesktopUpdateState) => void): () => void
  }
  readonly network?: {
    allowRemoteOrigin(urlOrOrigin: string): Promise<void>
    allowWsEndpoint(url: string): Promise<void>
  }
  readonly browser?: {
    open(tabId: string, url?: string): Promise<SideBrowserTabState>
    getState(tabId: string): Promise<SideBrowserTabState | null>
    syncLayout(input: SideBrowserLayoutSync): Promise<void>
    freeze(tabId: string): Promise<string | null>
    goBack(tabId: string): Promise<SideBrowserTabState | null>
    goForward(tabId: string): Promise<SideBrowserTabState | null>
    reload(tabId: string, ignoreCache?: boolean): Promise<SideBrowserTabState | null>
    stop(tabId: string): Promise<SideBrowserTabState | null>
    toggleDevTools(tabId: string): Promise<SideBrowserTabState | null>
    close(tabId: string): Promise<void>
    hideAll(): Promise<void>
    onEvent(listener: (event: SideBrowserEvent) => void): () => void
  }
  readonly factoryReset?: {
    exportBackup(payload: FactoryResetBackupPayload): Promise<FactoryResetExportResult>
    execute(): Promise<FactoryResetResult>
    onProgress(listener: (event: FactoryResetProgressEvent) => void): () => void
  }
  readonly cli?: {
    onChanged?(listener: (event: { deviceId: string; installed: boolean }) => void): () => void
    getStatus(): Promise<DesktopCliStatus>
    install(): Promise<DesktopCliInstallResult>
    uninstall(): Promise<DesktopCliInstallResult>
    installSkill(targets?: string[]): Promise<DesktopCliSkillInstallResult>
  }
  readonly files?: {
    getPathForFile(file: File): string | null
    statPath(filePath: string): Promise<DesktopFileStat | null>
    openPath?: (filePath: string) => Promise<DesktopFileActionResult>
    showInFolder?: (filePath: string) => Promise<DesktopFileActionResult>
    listOpenWithApps?: (filePath: string) => Promise<DesktopOpenWithApp[]>
    openWith?: (filePath: string, appPath?: string | null) => Promise<DesktopFileActionResult>
    openTempPreview?: (name: string, data: Uint8Array) => Promise<DesktopFileActionResult>
  }
  readonly notifications?: {
    show(payload: DesktopNotificationPayload): Promise<boolean>
    setBadge(count: number): Promise<void>
    isWindowFocused?: () => Promise<boolean>
    onWindowFocusChange?: (listener: (focused: boolean) => void) => () => void
  }
  readonly clipboard?: {
    readText?: () => Promise<string>
  }
  openExternal(url: string): Promise<void>
  showContextMenu?: (
    items: readonly NativeContextMenuItem[],
    pos?: NativeContextMenuPosition,
  ) => Promise<string | null>
  onDeepLink(listener: (route: string) => void): () => void
  consumePendingDeepLinks?: () => Promise<string[]>
  onOpenSettings?: (listener: () => void) => () => void
  onSystemResume?: (listener: () => void) => () => void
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

/** True when running inside Electron on Windows (`titleBarOverlay` occupies the top-right corner). */
export function isWindowsDesktop(): boolean {
  if (typeof window === "undefined") return false
  const platform =
    getDesktopBridge()?.platform ??
    (typeof document !== "undefined" ? document.documentElement.dataset.desktopPlatform : undefined)
  return platform === "win32"
}

/** Open an external URL via Electron shell in Desktop, or a safe new tab in the browser. */
export function openExternalUrl(url: string): void {
  const bridge = getDesktopBridge()
  if (bridge) {
    void bridge.openExternal(url)
    return
  }
  window.open(url, "_blank", "noopener,noreferrer")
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

export function isLoopbackUrl(url: string): boolean {
  try {
    const parsed = new URL(url)
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "")
    return (
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host === "::1" ||
      host === "0.0.0.0" ||
      host.startsWith("127.") ||
      host.startsWith("169.254.") ||
      host.startsWith("fe80:")
    )
  } catch {
    return false
  }
}

/**
 * Fetch wrapper for Desktop (`app://aa/`): routes non-loopback `http(s)` requests through the Electron
 * main-process reverse proxy (`/api/remote?url=...`) after registering the origin, avoiding CORS blocks
 * against Tokens Anywhere, BYOK LLM providers, and external Streamable HTTP MCP servers. Loopback URLs
 * (e.g. local Ollama/vLLM) pass straight through to `globalThis.fetch` so SSRF guards are respected.
 * Returns `undefined` in a normal web browser.
 */
export function createDesktopProxyFetch(): typeof globalThis.fetch | undefined {
  if (!isDesktopApp()) return undefined
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url
    if (!/^https?:\/\//i.test(rawUrl) || isLoopbackUrl(rawUrl)) {
      return globalThis.fetch(input, init)
    }
    await ensureDesktopAllowedOrigin(rawUrl)
    const proxied = controlFetchUrl(rawUrl)
    if (input instanceof Request) {
      const headers = new Headers(input.headers)
      if (init?.headers) {
        new Headers(init.headers).forEach((v, k) => headers.set(k, v))
      }
      const method = init?.method ?? input.method
      const body =
        init?.body !== undefined
          ? init.body
          : method !== "GET" && method !== "HEAD"
            ? await input.clone().arrayBuffer()
            : undefined
      return globalThis.fetch(proxied, {
        ...init,
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        signal: init?.signal ?? input.signal,
      })
    }
    return globalThis.fetch(proxied, init)
  }) as typeof globalThis.fetch
}

export async function ensureDesktopAllowedOrigin(url: string): Promise<void> {
  const bridge = getDesktopBridge()
  if (!bridge?.network?.allowRemoteOrigin || !/^https?:\/\//i.test(url)) return
  await bridge.network.allowRemoteOrigin(url).catch(() => undefined)
}

export async function ensureDesktopAllowedWs(url: string): Promise<void> {
  const bridge = getDesktopBridge()
  if (!bridge?.network?.allowWsEndpoint || !/^wss?:\/\//i.test(url)) return
  await bridge.network.allowWsEndpoint(url).catch(() => undefined)
}

// ── Secrets ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** Marker left in IndexedDB where the real value lives in the OS keychain. */
export const KEYCHAIN_PLACEHOLDER = "@aa-desktop-keychain"
/** Marker left in IndexedDB when Desktop OS keychain is unavailable (held in memory only, never plaintext on disk). */
export const EPHEMERAL_SECRET_PLACEHOLDER = "@aa-desktop-ephemeral"

const ephemeralDesktopSecrets = new Map<string, string>()

/**
 * Move `value` into the OS keychain under `key` and return what IndexedDB should keep instead.
 * On Desktop when the OS keychain is unavailable (e.g. Linux `basic_text` refused per spec §2),
 * secrets are NEVER written to IndexedDB in plaintext — they live only in process memory for this session.
 * In a standard browser (`!bridge`), IndexedDB stores the value directly.
 */
export async function sealSecret(key: string, value: string | null | undefined): Promise<string | null> {
  if (value === null || value === undefined || value === "") return value ?? null
  const bridge = getDesktopBridge()
  if (!bridge) return value
  const available = await bridge.secureStore.available().catch(() => false)
  if (!available) {
    ephemeralDesktopSecrets.set(key, value)
    return EPHEMERAL_SECRET_PLACEHOLDER
  }
  ephemeralDesktopSecrets.delete(key)
  await bridge.secureStore.set(key, value)
  return KEYCHAIN_PLACEHOLDER
}

/**
 * Resolve a value written by `sealSecret`.
 * Throws if the Desktop OS keychain fails to decrypt or is temporarily locked so callers do NOT mistake
 * transient keychain failures for a missing key and wipe paired device trust.
 */
export async function openSecret(key: string, stored: string | null | undefined): Promise<string | null> {
  if (stored === EPHEMERAL_SECRET_PLACEHOLDER) {
    return ephemeralDesktopSecrets.get(key) ?? null
  }
  if (stored !== KEYCHAIN_PLACEHOLDER) return stored ?? null
  const bridge = getDesktopBridge()
  if (!bridge) return null
  return bridge.secureStore.get(key)
}

export async function forgetSecret(key: string): Promise<void> {
  ephemeralDesktopSecrets.delete(key)
  const bridge = getDesktopBridge()
  if (bridge) await bridge.secureStore.delete(key).catch(() => undefined)
}

/** Resolve the native OS file path for a dropped/picked File inside Electron (`webUtils.getPathForFile`). */
export function getDesktopFilePath(file: File): string | null {
  try {
    const value = getDesktopBridge()?.files?.getPathForFile(file)
    return typeof value === "string" && value.length > 0 ? value : null
  } catch {
    return null
  }
}

/** Stat a local path via the Electron main process (`fs.stat`), returning null outside Desktop or on invalid paths. */
export async function statDesktopPath(filePath: string): Promise<DesktopFileStat | null> {
  const bridge = getDesktopBridge()
  if (!bridge?.files?.statPath) return null
  try {
    return await bridge.files.statPath(filePath)
  } catch {
    return null
  }
}

/** Platform reported by Desktop Electron (`"darwin" | "win32" | "linux"`), or `null` outside Desktop. */
export function desktopPlatform(): string | null {
  const bridge = getDesktopBridge()
  if (!bridge) return null
  return bridge.platform ?? null
}

/** True when running inside Desktop with native local file/folder open IPCs available. */
export function hasDesktopLocalFileActions(): boolean {
  const files = getDesktopBridge()?.files
  return Boolean(files?.openPath && files?.showInFolder && files?.openWith)
}

/** Open a local file with its OS default application or open a local folder in Finder / File Explorer. */
export async function openDesktopPath(filePath: string): Promise<DesktopFileActionResult> {
  const fn = getDesktopBridge()?.files?.openPath
  if (!fn) return { ok: false, error: "unavailable" }
  try {
    return await fn(filePath)
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

/** Reveal and select a local file or folder in Finder / File Explorer. */
export async function showDesktopPathInFolder(filePath: string): Promise<DesktopFileActionResult> {
  const fn = getDesktopBridge()?.files?.showInFolder
  if (!fn) return { ok: false, error: "unavailable" }
  try {
    return await fn(filePath)
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

/** Query compatible OS applications for a local file or folder. */
export async function listDesktopOpenWithApps(filePath: string): Promise<DesktopOpenWithApp[]> {
  const fn = getDesktopBridge()?.files?.listOpenWithApps
  if (!fn) return []
  try {
    const res = await fn(filePath)
    return Array.isArray(res) ? res : []
  } catch {
    return []
  }
}

/** Open a local file or folder with a specific application, or prompt the OS app chooser when `appPath` is omitted. */
export async function openDesktopPathWith(
  filePath: string,
  appPath?: string | null,
): Promise<DesktopFileActionResult> {
  const fn = getDesktopBridge()?.files?.openWith
  if (!fn) return { ok: false, error: "unavailable" }
  try {
    return await fn(filePath, appPath ?? null)
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * Hand a remote/Cloud Drive PDF Blob to Desktop's main process so it writes into an isolated
 * session temp directory and opens in the OS default PDF reader (e.g. macOS Preview / Windows Edge).
 */
export async function openDesktopTempPreview(
  name: string,
  blob: Blob,
): Promise<DesktopFileActionResult> {
  const fn = getDesktopBridge()?.files?.openTempPreview
  if (!fn) return { ok: false, error: "unavailable" }
  try {
    const bytes = new Uint8Array(await blob.arrayBuffer())
    return await fn(name, bytes)
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}
