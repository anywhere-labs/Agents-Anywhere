/**
 * Typed IPC contract between the Electron main process, sandboxed preload (`window.aaDesktop`),
 * and the bundled `web-v3` workbench (`app://aa/`).
 *
 * Preload (`src/preload/preload.cts`) repeats the IPC channel names verbatim because a sandboxed
 * preload cannot require sibling files; `tests/core-stores-and-bridge.test.ts` enforces exact parity.
 */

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
} from "../../generated/local-admin.js";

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
};

export const IPC = {
  // OS keychain secrets (E2EE keys, Tokens Anywhere / BYOK secrets)
  secureAvailable: "aa:secure:available",
  secureGet: "aa:secure:get",
  secureSet: "aa:secure:set",
  secureDelete: "aa:secure:delete",
  secureKeychainNoticeState: "aa:secure:keychain-notice-state",
  secureKeychainNoticeAck: "aa:secure:keychain-notice-ack",
  secureKeychainNoticeEvent: "aa:secure:keychain-notice-event",

  // Connector host lifecycle (managed / attached / conflict) & local tunnel push
  connectorGetState: "aa:connector:get-state",
  connectorStart: "aa:connector:start",
  connectorRestart: "aa:connector:restart",
  connectorResolveConflict: "aa:connector:resolve-conflict",
  connectorRefreshLocalConnection: "aa:connector:refresh-local-connection",
  connectorSetTelemetry: "aa:connector:set-telemetry",
  connectorStateEvent: "aa:connector:state-event",
  connectorLocalConnectionEvent: "aa:connector:local-connection-event",

  // SSO account custody & explicit enrollment (delegated to LocalAdmin)
  authStatus: "aa:auth:status",
  authLoginStart: "aa:auth:login-start",
  authLoginHandoffStart: "aa:auth:login-handoff-start",
  authLoginPoll: "aa:auth:login-poll",
  authLoginCancel: "aa:auth:login-cancel",
  authGetAccessToken: "aa:auth:get-access-token",
  authLogout: "aa:auth:logout",
  authEnrollOnline: "aa:auth:enroll-online",
  authGoOnline: "aa:auth:go-online",
  authGoOffline: "aa:auth:go-offline",
  authSwitchMode: "aa:auth:switch-mode",
  authSetMcp: "aa:auth:set-mcp",
  authSetMcpPolicy: "aa:auth:set-mcp-policy",
  authGetLocalMcp: "aa:auth:get-local-mcp",
  authRotateLocalMcpToken: "aa:auth:rotate-local-mcp-token",

  // Cross-device SAS pairing approvals & paired clients (delegated to LocalAdmin)
  pairingsList: "aa:pairings:list",
  pairingsResolve: "aa:pairings:resolve",
  pairingsClientsList: "aa:pairings:clients-list",
  pairingsClientRevoke: "aa:pairings:client-revoke",
  pairingsEvent: "aa:pairings:event",

  // Desktop settings, network allowlists, shell links & deep links
  settingsGet: "aa:settings:get",
  settingsSetControlUrl: "aa:settings:set-control-url",
  settingsUpdate: "aa:settings:update",
  netAllowRemoteOrigin: "aa:net:allow-remote-origin",
  netAllowWsEndpoint: "aa:net:allow-ws-endpoint",
  openExternal: "aa:open-external",
  deepLinkEvent: "aa:deep-link-event",
  deepLinkConsumePending: "aa:deep-link-consume-pending",
  openSettingsEvent: "aa:ui:open-settings",
  systemResumeEvent: "aa:system:resume",
  showContextMenu: "aa:ui:context-menu",
  clipboardReadText: "aa:clipboard:read-text",

  // Desktop application updates (seamless Generic HTTPS Feed + v2 /healthz fallback)
  updatesGetState: "aa:updates:get-state",
  updatesCheck: "aa:updates:check",
  updatesSyncSession: "aa:updates:sync-session",
  updatesDownload: "aa:updates:download",
  updatesCancel: "aa:updates:cancel",
  updatesInstall: "aa:updates:install",
  updatesIgnore: "aa:updates:ignore",
  updatesOpenDialog: "aa:updates:open-dialog",
  updatesCloseDialog: "aa:updates:close-dialog",
  updatesSetPreferences: "aa:updates:set-preferences",
  updatesStateEvent: "aa:updates:state-event",

  // Native Desktop side browser (Electron WebContentsView pool)
  browserOpen: "aa:browser:open",
  browserGetState: "aa:browser:get-state",
  browserSyncLayout: "aa:browser:sync-layout",
  browserFreeze: "aa:browser:freeze",
  browserGoBack: "aa:browser:go-back",
  browserGoForward: "aa:browser:go-forward",
  browserReload: "aa:browser:reload",
  browserStop: "aa:browser:stop",
  browserToggleDevTools: "aa:browser:toggle-devtools",
  browserClose: "aa:browser:close",
  browserHideAll: "aa:browser:hide-all",
  browserEvent: "aa:browser:event",

  // Desktop factory reset (backup export + full local wipe to first-launch state)
  factoryResetExportBackup: "aa:factory-reset:export-backup",
  factoryResetExecute: "aa:factory-reset:execute",
  factoryResetProgressEvent: "aa:factory-reset:progress-event",

  // One-click CLI PATH installer (`orches` & `anywhere-cli`) & bundled Agent Skill installer
  cliChanged: "aa:cli:changed",
  cliGetStatus: "aa:cli:get-status",
  cliInstall: "aa:cli:install",
  cliUninstall: "aa:cli:uninstall",
  cliInstallSkill: "aa:cli:install-skill",

  // Local file path inspection & native OS open/reveal actions
  filesStatPath: "aa:files:stat-path",
  filesOpenPath: "aa:files:open-path",
  filesShowInFolder: "aa:files:show-in-folder",
  filesListOpenWithApps: "aa:files:list-open-with-apps",
  filesOpenWith: "aa:files:open-with",
  filesOpenTempPreview: "aa:files:open-temp-preview",

  // Native desktop notifications & Dock / taskbar unread badge
  notificationsShow: "aa:notifications:show",
  notificationsSetBadge: "aa:notifications:set-badge",
  notificationsIsWindowFocused: "aa:notifications:is-window-focused",
  notificationsWindowFocusEvent: "aa:notifications:window-focus-event",

  // Independent LAN / VPN service & outbound LAN peers (delegated to LocalAdmin)
  lanStatus: "aa:lan:status",
  lanUpdateSettings: "aa:lan:update-settings",
  lanCreatePairingQr: "aa:lan:create-pairing-qr",
  lanListPairedClients: "aa:lan:list-paired-clients",
  lanUpdatePairedClient: "aa:lan:update-paired-client",
  lanRevokePairedClient: "aa:lan:revoke-paired-client",
  lanDiscover: "aa:lan:discover",
  lanProbe: "aa:lan:probe",
  lanPeerPairStart: "aa:lan:peer-pair-start",
  lanPeerPairPoll: "aa:lan:peer-pair-poll",
  lanPeerPairCancel: "aa:lan:peer-pair-cancel",
  lanPeerList: "aa:lan:peer-list",
  lanPeerUpdate: "aa:lan:peer-update",
  lanPeerRemove: "aa:lan:peer-remove",
  lanPeerReconnect: "aa:lan:peer-reconnect",
} as const;

export type DeviceMode = "normal" | "encrypted";

export type DesktopOwnershipMode =
  | "stopped"
  | "starting"
  | "managed"
  | "attached"
  | "conflict"
  | "error";

export type ConflictAction = "replace" | "retry" | "quit";

export interface DesktopConflictInfo {
  kind: "incompatible_version" | "unresponsive_lock";
  pid?: number;
  foundVersion?: string;
  expectedVersion: string;
  dataDir: string;
  message: string;
}

/** Plain local tunnel (`mtun_...`) to the 7 local business services on `LocalRouter` (no pairing). */
export interface DesktopLocalConnection {
  routerUrl: string;
  httpUrl: string | null;
  credential: string;
  deviceId: string;
  expiresAt: string;
}

export interface DesktopStateSnapshot {
  ownership: DesktopOwnershipMode;
  conflict: DesktopConflictInfo | null;
  status: LocalAdminStatus | null;
  localConnection: DesktopLocalConnection | null;
  pendingPairings: LocalAdminPairing[];
  lastError: string | null;
  dataDir: string;
}

export type DesktopThemeMode = "dark" | "light" | "system";
export type DesktopLocale = "zh-CN" | "en";
export type DesktopKeychainNoticeState = "idle" | "prompting" | "authorizing";

export interface DesktopWindowBounds {
  x?: number;
  y?: number;
  width: number;
  height: number;
  maximized?: boolean;
}

export type DesktopSidebarTranslucencyLevel = 10 | 20 | 30;
export type DesktopSidebarTranslucencyMaterial = "mica" | "acrylic";
export type DesktopProxyMode = "system" | "direct" | "custom";

export interface DesktopSettings {
  controlUrl: string;
  theme?: DesktopThemeMode;
  locale?: DesktopLocale;
  windowBounds?: DesktopWindowBounds;
  localOnlyProfiles?: string[];
  updateAutoDownload?: boolean;
  updateAllowPrerelease?: boolean;
  /** Launch Agents Anywhere automatically when signing in to the OS. */
  openAtLogin?: boolean;
  /** Start silently in the system tray at OS login without popping up the window. */
  silentLaunch?: boolean;
  /** macOS only: persisted once the user acknowledges the pre-Keychain notice and access succeeds. */
  keychainNoticeAcknowledged?: boolean;
  /** Developer option: expose launching browser DevTools from the system tray and View menu. */
  allowDevTools?: boolean;
  /** Desktop appearance: native translucent sidebar (Windows 11 Mica/Acrylic / macOS under-window vibrancy). Default true. */
  sidebarTranslucency?: boolean;
  /** Sidebar transparency percentage (10 = Subtle, 20 = Balanced, 30 = Airy). Default 20. */
  sidebarTranslucencyLevel?: DesktopSidebarTranslucencyLevel;
  /** Windows 11 only: native DWM backdrop material (`mica` default; `acrylic` optional). */
  sidebarTranslucencyMaterial?: DesktopSidebarTranslucencyMaterial;
  /** Outbound proxy mode for Agents Anywhere services (login, tunnel, drive, updates — never Agents). Default `system`. */
  serviceProxyMode?: DesktopProxyMode;
  /** Custom proxy URL when `serviceProxyMode === "custom"` (e.g. `http://127.0.0.1:7890` or `socks5://127.0.0.1:1080`). */
  serviceProxyUrl?: string | null;
  /** Comma-separated bypass hosts/suffixes (`NO_PROXY` syntax) for custom service proxy. */
  serviceProxyNoProxy?: string | null;
  /** Persisted unofficial server origins explicitly trusted for automatic update downloads. */
  trustedUpdateOrigins?: string[];
  /** Runtime-computed (not persisted): compiled built-in official control server URL from `config.json`. */
  defaultControlUrl?: string;
  /** Runtime-computed (not persisted): whether this OS supports native window translucency (macOS / Win 11 22H2+). */
  sidebarTranslucencySupported?: boolean;
  /** Runtime-computed (not persisted): whether this OS supports login-item auto-start. */
  loginItemSupported?: boolean;
  /** Runtime-computed (not persisted): macOS Login Items awaits user approval in System Settings. */
  loginItemRequiresApproval?: boolean;
}

export type DesktopUpdateStatus =
  | "idle"
  | "checking"
  | "available"
  | "downloading"
  | "ready"
  | "installing"
  | "upToDate"
  | "error";

export type DesktopUpdateMode = "auto" | "installer";
export type DesktopUpdateSource = "feed" | "server" | null;
export type DesktopUpdateErrorCode =
  | "checkFailed"
  | "downloadNotConfigured"
  | "downloadFailed"
  | "installFailed"
  | "openFailed"
  | "ignoreFailed";

export interface DesktopUpdatePreferences {
  autoDownload?: boolean;
  allowPrerelease?: boolean;
  /** Explicitly trust or untrust an unofficial server origin for automatic update downloads. */
  trustUnofficialOrigin?: {
    origin: string;
    trusted: boolean;
  };
}

export interface DesktopUpdateState {
  revision: number;
  currentVersion: string;
  latestVersion: string | null;
  releaseNotes: string | null;
  releaseDate: string | null;
  status: DesktopUpdateStatus;
  mode: DesktopUpdateMode;
  source: DesktopUpdateSource;
  canAutoInstall: boolean;
  autoDownload: boolean;
  allowPrerelease: boolean;
  /** Normalized origin of the currently connected unofficial/self-hosted server, or null when offline/official. */
  unofficialServerOrigin?: string | null;
  /** Whether the currently connected unofficial server origin is explicitly trusted for auto-downloads. */
  unofficialAutoDownloadTrusted?: boolean;
  /** Normalized origin serving the currently discovered/staged update, if any. */
  updateSourceOrigin?: string | null;
  /** True when the currently discovered/staged update comes from a non-official source. */
  isUnofficialUpdate?: boolean;
  ignored: boolean;
  dialogOpen: boolean;
  progressPercent: number | null;
  downloadedBytes: number;
  totalBytes: number | null;
  bytesPerSecond: number | null;
  lastCheckedAt: string | null;
  error: DesktopUpdateErrorCode | null;
  errorDetail: string | null;
}

export interface SideBrowserBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type SideBrowserViewportPreset = "responsive" | "mobile" | "tablet";

export interface SideBrowserTabState {
  tabId: string;
  url: string;
  title: string;
  faviconUrl: string | null;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  devToolsOpen: boolean;
  lastError: string | null;
}

export interface SideBrowserLayoutSync {
  activeTabId: string | null;
  bounds: SideBrowserBounds | null;
  visible: boolean;
  viewportPreset?: SideBrowserViewportPreset;
}

export type SideBrowserEvent =
  | { type: "state"; state: SideBrowserTabState }
  | { type: "open-tab"; sourceTabId: string; url: string };

import type { NativeContextMenuIcon } from "../main/menu-icons-data.js";

export type { NativeContextMenuIcon };

export type NativeContextMenuRole =
  | "undo"
  | "redo"
  | "cut"
  | "copy"
  | "paste"
  | "pasteAndMatchStyle"
  | "selectAll";

export type NativeContextMenuItem =
  | { type: "separator" }
  | {
      type?: "normal" | "checkbox" | "radio";
      id: string;
      label: string;
      icon?: NativeContextMenuIcon;
      destructive?: boolean;
      enabled?: boolean;
      checked?: boolean;
      accelerator?: string;
      role?: NativeContextMenuRole;
      submenu?: NativeContextMenuItem[];
    };

export interface NativeContextMenuPosition {
  x?: number;
  y?: number;
  usePosition?: boolean;
}

export type FactoryResetStepId =
  | "stopping_services"
  | "clearing_secrets"
  | "clearing_browser_data"
  | "clearing_connector_data"
  | "restarting";

export interface FactoryResetProgressEvent {
  step: FactoryResetStepId;
  percent: number;
  status: "running" | "done" | "error";
  error?: string;
}

export interface FactoryResetBackupPayload {
  exportedAt: string;
  preferences?: Record<string, unknown> | null;
  projects?: Array<{
    deviceId: string;
    cwd: string;
    name: string;
    pinned?: boolean;
  }>;
  assistantConversations?: Array<{
    id: string;
    title: string;
    updatedAt: number;
    messages: Record<string, unknown>[];
  }>;
}

export interface FactoryResetExportResult {
  canceled: boolean;
  filePath?: string;
  bytes?: number;
}

export interface FactoryResetResult {
  ok: boolean;
  error?: string;
  clearedPaths: string[];
}

export interface DesktopCliCommandStatus {
  command: "orches" | "anywhere-cli" | "aa-connector";
  path: string;
  installed: boolean;
  managed: boolean;
  upToDate: boolean;
  conflict: boolean;
}

export interface DesktopCliSkillTargetStatus {
  id: string;
  label: string;
  dir: string;
  detected: boolean;
  installed: boolean;
  up_to_date: boolean;
}

export interface DesktopCliStatus {
  platform: NodeJS.Platform;
  binDir: string;
  inPath: boolean;
  installed: boolean;
  upToDate: boolean;
  needsShellRestart: boolean;
  pathExportLine: string;
  commands: {
    orches: DesktopCliCommandStatus;
    anywhereCli: DesktopCliCommandStatus;
    /** @deprecated Alias kept for backward compatibility with older Web views. */
    aaConnector?: DesktopCliCommandStatus;
  };
  skillTargets: DesktopCliSkillTargetStatus[];
}

export interface DesktopCliInstallResult {
  ok: boolean;
  error?: string;
  updatedShellProfile?: string | null;
  status: DesktopCliStatus;
}

export interface DesktopCliSkillInstallResult {
  ok: boolean;
  error?: string;
  entries: Array<{ id: string; label: string; dir: string; status: string }>;
  status: DesktopCliStatus;
}

export interface DesktopFileStat {
  exists: boolean;
  isDirectory: boolean;
  isFile: boolean;
  size: number;
}

export interface DesktopOpenWithApp {
  name: string;
  path: string;
  isDefault: boolean;
}

export interface DesktopFileActionResult {
  ok: boolean;
  canceled?: boolean;
  error?: string;
}

export interface DesktopNotificationPayload {
  title: string;
  body?: string;
  route?: string;
  silent?: boolean;
  urgent?: boolean;
  /** Optional PNG data URL (`data:image/png;base64,...`) rendering the sidebar-matching Agent + device color icon. */
  iconDataUrl?: string;
  /** Optional cross-channel notification tag (e.g. `aa-ev-<eventId>`) for dedup / replacement. */
  tag?: string;
  /** Optional canonical stable event identifier for bounded cross-retry deduplication. */
  eventId?: string;
}

export interface DesktopBridge {
  readonly version: string;
  readonly platform: NodeJS.Platform;
  readonly channel?: "release" | "alpha";
  readonly appName?: string;
  readonly deepLinkScheme?: string;
  readonly secureStore: {
    available(): Promise<boolean>;
    get(key: string): Promise<string | null>;
    set(key: string, value: string): Promise<void>;
    delete(key: string): Promise<void>;
    getKeychainNoticeState(): Promise<DesktopKeychainNoticeState>;
    acknowledgeKeychainNotice(): Promise<void>;
    onKeychainNotice(listener: (state: DesktopKeychainNoticeState) => void): () => void;
  };
  readonly connector: {
    getState(): Promise<DesktopStateSnapshot>;
    start(): Promise<DesktopStateSnapshot>;
    restart(): Promise<DesktopStateSnapshot>;
    resolveConflict(action: ConflictAction): Promise<DesktopStateSnapshot>;
    refreshLocalConnection(): Promise<DesktopLocalConnection>;
    setTelemetry(enabled: boolean): Promise<LocalAdminTelemetryResponse>;
    onState(listener: (state: DesktopStateSnapshot) => void): () => void;
    onLocalConnection(listener: (conn: DesktopLocalConnection | null) => void): () => void;
  };
  readonly auth: {
    status(): Promise<LocalAdminAuthStatus>;
    loginStart(input?: {
      serverUrl?: string;
      openBrowser?: boolean;
      watch?: boolean;
    }): Promise<LocalAdminLoginStart>;
    loginHandoffStart(input: {
      serverUrl: string;
      userId: string;
      loginToken: string;
      watch?: boolean;
    }): Promise<LocalAdminLoginHandoffStart>;
    loginPoll(): Promise<LocalAdminLoginState>;
    loginCancel(): Promise<LocalAdminLoginCancelResponse>;
    getAccessToken(minValiditySeconds?: number): Promise<LocalAdminAccessToken>;
    logout(options?: { unbind?: boolean }): Promise<LocalAdminLogoutResponse>;
    enrollOnline(mode: DeviceMode): Promise<LocalAdminStatus>;
    goOnline(): Promise<LocalAdminStatus>;
    goOffline(): Promise<LocalAdminStatus>;
    switchMode(mode: DeviceMode): Promise<LocalAdminStatus>;
    setMcp(allow: boolean): Promise<LocalAdminMcpResponse>;
    setMcpPolicy(policy: {
      allowLocalMcp?: boolean;
      allowCloudMcp?: boolean;
    }): Promise<LocalAdminMcpResponse>;
    getLocalMcp(): Promise<LocalAdminLocalMcpConfig>;
    rotateLocalMcpToken(): Promise<LocalAdminLocalMcpConfig>;
  };
  readonly pairings: {
    list(includeTerminal?: boolean): Promise<LocalAdminPairing[]>;
    resolve(input: {
      pairingId: string;
      decision: "allow" | "approve" | "reject";
      sasCode?: string;
    }): Promise<LocalAdminResolvePairingResponse>;
    listClients(): Promise<PairedClientsListResponse>;
    revokeClient(clientPubKey: string): Promise<RevokePairedClientResponse>;
    onEvent(listener: (event: LocalAdminPairingEvent) => void): () => void;
  };
  readonly settings: {
    get(): Promise<DesktopSettings>;
    setControlUrl(url: string): Promise<DesktopSettings>;
    update(patch: Partial<DesktopSettings>): Promise<DesktopSettings>;
  };
  readonly updates: {
    getState(): Promise<DesktopUpdateState>;
    check(): Promise<DesktopUpdateState>;
    syncSession(serverUrl: string | null): Promise<DesktopUpdateState>;
    download(): Promise<DesktopUpdateState>;
    cancel(): Promise<DesktopUpdateState>;
    install(): Promise<DesktopUpdateState>;
    ignore(): Promise<DesktopUpdateState>;
    openDialog(): Promise<DesktopUpdateState>;
    closeDialog(): Promise<DesktopUpdateState>;
    setPreferences(patch: DesktopUpdatePreferences): Promise<DesktopUpdateState>;
    onState(listener: (state: DesktopUpdateState) => void): () => void;
  };
  readonly network: {
    allowRemoteOrigin(urlOrOrigin: string): Promise<void>;
    allowWsEndpoint(url: string): Promise<void>;
  };
  readonly browser: {
    open(tabId: string, url?: string): Promise<SideBrowserTabState>;
    getState(tabId: string): Promise<SideBrowserTabState | null>;
    syncLayout(input: SideBrowserLayoutSync): Promise<void>;
    freeze(tabId: string): Promise<string | null>;
    goBack(tabId: string): Promise<SideBrowserTabState | null>;
    goForward(tabId: string): Promise<SideBrowserTabState | null>;
    reload(tabId: string, ignoreCache?: boolean): Promise<SideBrowserTabState | null>;
    stop(tabId: string): Promise<SideBrowserTabState | null>;
    toggleDevTools(tabId: string): Promise<SideBrowserTabState | null>;
    close(tabId: string): Promise<void>;
    hideAll(): Promise<void>;
    onEvent(listener: (event: SideBrowserEvent) => void): () => void;
  };
  readonly factoryReset: {
    exportBackup(payload: FactoryResetBackupPayload): Promise<FactoryResetExportResult>;
    execute(): Promise<FactoryResetResult>;
    onProgress(listener: (event: FactoryResetProgressEvent) => void): () => void;
  };
  readonly cli: {
    onChanged?(listener: (event: { deviceId: string; installed: boolean }) => void): () => void;
    getStatus(): Promise<DesktopCliStatus>;
    install(): Promise<DesktopCliInstallResult>;
    uninstall(): Promise<DesktopCliInstallResult>;
    installSkill(targets?: string[]): Promise<DesktopCliSkillInstallResult>;
  };
  readonly files: {
    getPathForFile(file: File): string | null;
    statPath(filePath: string): Promise<DesktopFileStat | null>;
    openPath(filePath: string): Promise<DesktopFileActionResult>;
    showInFolder(filePath: string): Promise<DesktopFileActionResult>;
    listOpenWithApps(filePath: string): Promise<DesktopOpenWithApp[]>;
    openWith(filePath: string, appPath?: string | null): Promise<DesktopFileActionResult>;
    openTempPreview(name: string, data: Uint8Array): Promise<DesktopFileActionResult>;
  };
  readonly notifications: {
    show(payload: DesktopNotificationPayload): Promise<boolean>;
    setBadge(count: number): Promise<void>;
    isWindowFocused(): Promise<boolean>;
    onWindowFocusChange(listener: (focused: boolean) => void): () => void;
  };
  readonly clipboard: {
    readText(): Promise<string>;
  };
  readonly lan: {
    status(): Promise<LanStatus>;
    updateSettings(patch: {
      enabled?: boolean;
      port?: number;
      bind_mode?: "all" | "selected";
      selected_interfaces?: string[];
      custom_endpoints?: string[];
      mdns_enabled?: boolean;
      allow_jump_relay?: boolean;
      allow_being_relayed?: boolean;
    }): Promise<LanStatus>;
    createPairingQr(ttlSeconds?: number): Promise<LocalAdminLanPairingQr>;
    listPairedClients(): Promise<LocalAdminLanPairedClientsResponse>;
    updatePairedClient(input: {
      client_pub_key: string;
      allow_relay_through?: boolean;
      client_label?: string;
    }): Promise<LanPairedClientInfo>;
    revokePairedClient(clientPubKey: string): Promise<LocalAdminLanRevokeResponse>;
    discover(input?: {
      timeout_ms?: number;
      known_device_ids?: string[];
    }): Promise<LocalAdminLanDiscoverResponse>;
    probe(input: {
      endpoints: string[];
      expected_device_id?: string;
      expected_e2e_public_key?: string;
    }): Promise<LocalAdminLanProbeResponse>;
    startPeerPairing(input: {
      uri?: string;
      endpoints?: string[];
      client_label?: string;
      allow_relay?: boolean;
      known_device_ids?: string[];
    }): Promise<LocalAdminLanPeerPairStartResponse>;
    pollPeerPairing(pairingId: string): Promise<LocalAdminLanPeerPairPollResponse>;
    cancelPeerPairing(pairingId: string): Promise<LocalAdminLanPeerPairCancelResponse>;
    listPeers(): Promise<LocalAdminLanPeersResponse>;
    updatePeer(input: {
      peer_device_id: string;
      allow_relay?: boolean;
      pinned_endpoint?: string | null;
      custom_endpoints?: string[];
      name?: string;
    }): Promise<LanPeerInfo>;
    removePeer(peerDeviceId: string): Promise<LocalAdminLanPeerRemoveResponse>;
    reconnectPeer(peerDeviceId: string): Promise<LanPeerInfo>;
  };
  openExternal(url: string): Promise<void>;
  showContextMenu(
    items: readonly NativeContextMenuItem[],
    pos?: NativeContextMenuPosition,
  ): Promise<string | null>;
  onDeepLink(listener: (route: string) => void): () => void;
  consumePendingDeepLinks(): Promise<string[]>;
  onOpenSettings(listener: () => void): () => void;
  onSystemResume(listener: () => void): () => void;
}
