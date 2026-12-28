/**
 * Sandboxed CommonJS preload (`dist/src/preload/preload.cjs`): exposes the frozen `window.aaDesktop`
 * bridge to `app://aa/`. A sandboxed preload cannot require local modules, so IPC channel names are
 * repeated here verbatim and verified against `src/shared/bridge.ts` in unit tests.
 */

import type { IpcRendererEvent } from "electron";
import type {
  ConflictAction,
  DesktopBridge,
  DesktopCliInstallResult,
  DesktopCliSkillInstallResult,
  DesktopCliStatus,
  DesktopFileActionResult,
  DesktopFileStat,
  DesktopKeychainNoticeState,
  DesktopLocalConnection,
  DesktopNotificationPayload,
  DesktopOpenWithApp,
  DesktopSettings,
  DesktopStateSnapshot,
  DesktopUpdatePreferences,
  DesktopUpdateState,
  DeviceMode,
  FactoryResetBackupPayload,
  FactoryResetExportResult,
  FactoryResetProgressEvent,
  FactoryResetResult,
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
  NativeContextMenuItem,
  NativeContextMenuPosition,
  PairedClientsListResponse,
  RevokePairedClientResponse,
  SideBrowserEvent,
  SideBrowserLayoutSync,
  SideBrowserTabState,
} from "../shared/bridge.js";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { contextBridge, ipcRenderer, webUtils } = require("electron") as typeof import("electron");

const IPC = {
  secureAvailable: "aa:secure:available",
  secureGet: "aa:secure:get",
  secureSet: "aa:secure:set",
  secureDelete: "aa:secure:delete",
  secureKeychainNoticeState: "aa:secure:keychain-notice-state",
  secureKeychainNoticeAck: "aa:secure:keychain-notice-ack",
  secureKeychainNoticeEvent: "aa:secure:keychain-notice-event",

  connectorGetState: "aa:connector:get-state",
  connectorStart: "aa:connector:start",
  connectorRestart: "aa:connector:restart",
  connectorResolveConflict: "aa:connector:resolve-conflict",
  connectorRefreshLocalConnection: "aa:connector:refresh-local-connection",
  connectorSetTelemetry: "aa:connector:set-telemetry",
  connectorStateEvent: "aa:connector:state-event",
  connectorLocalConnectionEvent: "aa:connector:local-connection-event",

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

  pairingsList: "aa:pairings:list",
  pairingsResolve: "aa:pairings:resolve",
  pairingsClientsList: "aa:pairings:clients-list",
  pairingsClientRevoke: "aa:pairings:client-revoke",
  pairingsEvent: "aa:pairings:event",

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

  factoryResetExportBackup: "aa:factory-reset:export-backup",
  factoryResetExecute: "aa:factory-reset:execute",
  factoryResetProgressEvent: "aa:factory-reset:progress-event",

  cliChanged: "aa:cli:changed",
  cliGetStatus: "aa:cli:get-status",
  cliInstall: "aa:cli:install",
  cliUninstall: "aa:cli:uninstall",
  cliInstallSkill: "aa:cli:install-skill",

  filesStatPath: "aa:files:stat-path",
  filesOpenPath: "aa:files:open-path",
  filesShowInFolder: "aa:files:show-in-folder",
  filesListOpenWithApps: "aa:files:list-open-with-apps",
  filesOpenWith: "aa:files:open-with",
  filesOpenTempPreview: "aa:files:open-temp-preview",

  notificationsShow: "aa:notifications:show",
  notificationsSetBadge: "aa:notifications:set-badge",
  notificationsIsWindowFocused: "aa:notifications:is-window-focused",
  notificationsWindowFocusEvent: "aa:notifications:window-focus-event",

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

function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  return ipcRenderer.invoke(channel, ...args) as Promise<T>;
}

function subscribe<T>(channel: string, listener: (payload: T) => void): () => void {
  const wrapped = (_event: IpcRendererEvent, payload: T) => listener(payload);
  ipcRenderer.on(channel, wrapped);
  return () => {
    ipcRenderer.removeListener(channel, wrapped);
  };
}

function readPreloadArg(prefix: string): string | undefined {
  for (const arg of process.argv) {
    if (arg.startsWith(prefix)) {
      return arg.slice(prefix.length);
    }
  }
  return undefined;
}

const rawChannel = readPreloadArg("--aa-channel=");
const desktopChannel: "release" | "alpha" = rawChannel === "alpha" ? "alpha" : "release";
const desktopAppName =
  readPreloadArg("--aa-app-name=") ||
  (desktopChannel === "alpha" ? "Agents Anywhere Alpha" : "Agents Anywhere");
const desktopDeepLinkScheme =
  readPreloadArg("--aa-deep-link-scheme=") ||
  (desktopChannel === "alpha"
    ? "dev.agentsanywhere.desktop.v3.alpha"
    : "dev.agentsanywhere.desktop.v3");

const bridge: DesktopBridge = {
  version: process.versions.electron ? `electron-${process.versions.electron}` : "unknown",
  platform: process.platform,
  channel: desktopChannel,
  appName: desktopAppName,
  deepLinkScheme: desktopDeepLinkScheme,
  secureStore: Object.freeze({
    available: () => invoke<boolean>(IPC.secureAvailable),
    get: (key: string) => invoke<string | null>(IPC.secureGet, key),
    set: (key: string, value: string) => invoke<void>(IPC.secureSet, key, value),
    delete: (key: string) => invoke<void>(IPC.secureDelete, key),
    getKeychainNoticeState: () =>
      invoke<DesktopKeychainNoticeState>(IPC.secureKeychainNoticeState),
    acknowledgeKeychainNotice: () => invoke<void>(IPC.secureKeychainNoticeAck),
    onKeychainNotice: (listener: (state: DesktopKeychainNoticeState) => void) =>
      subscribe<DesktopKeychainNoticeState>(IPC.secureKeychainNoticeEvent, listener),
  }),
  connector: Object.freeze({
    getState: () => invoke<DesktopStateSnapshot>(IPC.connectorGetState),
    start: () => invoke<DesktopStateSnapshot>(IPC.connectorStart),
    restart: () => invoke<DesktopStateSnapshot>(IPC.connectorRestart),
    resolveConflict: (action: ConflictAction) =>
      invoke<DesktopStateSnapshot>(IPC.connectorResolveConflict, action),
    refreshLocalConnection: () =>
      invoke<DesktopLocalConnection>(IPC.connectorRefreshLocalConnection),
    setTelemetry: (enabled: boolean) =>
      invoke<LocalAdminTelemetryResponse>(IPC.connectorSetTelemetry, enabled),
    onState: (listener: (state: DesktopStateSnapshot) => void) =>
      subscribe<DesktopStateSnapshot>(IPC.connectorStateEvent, listener),
    onLocalConnection: (listener: (conn: DesktopLocalConnection | null) => void) =>
      subscribe<DesktopLocalConnection | null>(IPC.connectorLocalConnectionEvent, listener),
  }),
  auth: Object.freeze({
    status: () => invoke<LocalAdminAuthStatus>(IPC.authStatus),
    loginStart: (input?: { serverUrl?: string; openBrowser?: boolean; watch?: boolean }) =>
      invoke<LocalAdminLoginStart>(IPC.authLoginStart, input ?? {}),
    loginHandoffStart: (input: {
      serverUrl: string;
      userId: string;
      loginToken: string;
      watch?: boolean;
    }) => invoke<LocalAdminLoginHandoffStart>(IPC.authLoginHandoffStart, input),
    loginPoll: () => invoke<LocalAdminLoginState>(IPC.authLoginPoll),
    loginCancel: () => invoke<LocalAdminLoginCancelResponse>(IPC.authLoginCancel),
    getAccessToken: (minValiditySeconds?: number) =>
      invoke<LocalAdminAccessToken>(IPC.authGetAccessToken, minValiditySeconds),
    logout: (options?: { unbind?: boolean }) =>
      invoke<LocalAdminLogoutResponse>(IPC.authLogout, options ?? {}),
    enrollOnline: (mode: DeviceMode) => invoke<LocalAdminStatus>(IPC.authEnrollOnline, mode),
    goOnline: () => invoke<LocalAdminStatus>(IPC.authGoOnline),
    goOffline: () => invoke<LocalAdminStatus>(IPC.authGoOffline),
    switchMode: (mode: DeviceMode) => invoke<LocalAdminStatus>(IPC.authSwitchMode, mode),
    setMcp: (allow: boolean) => invoke<LocalAdminMcpResponse>(IPC.authSetMcp, allow),
    setMcpPolicy: (policy: { allowLocalMcp?: boolean; allowCloudMcp?: boolean }) =>
      invoke<LocalAdminMcpResponse>(IPC.authSetMcpPolicy, policy ?? {}),
    getLocalMcp: () => invoke<LocalAdminLocalMcpConfig>(IPC.authGetLocalMcp),
    rotateLocalMcpToken: () => invoke<LocalAdminLocalMcpConfig>(IPC.authRotateLocalMcpToken),
  }),
  pairings: Object.freeze({
    list: (includeTerminal?: boolean) =>
      invoke<LocalAdminPairing[]>(IPC.pairingsList, includeTerminal ?? false),
    resolve: (input: { pairingId: string; decision: "allow" | "approve" | "reject"; sasCode?: string }) =>
      invoke<LocalAdminResolvePairingResponse>(IPC.pairingsResolve, input),
    listClients: () => invoke<PairedClientsListResponse>(IPC.pairingsClientsList),
    revokeClient: (clientPubKey: string) =>
      invoke<RevokePairedClientResponse>(IPC.pairingsClientRevoke, clientPubKey),
    onEvent: (listener: (event: LocalAdminPairingEvent) => void) =>
      subscribe<LocalAdminPairingEvent>(IPC.pairingsEvent, listener),
  }),
  settings: Object.freeze({
    get: () => invoke<DesktopSettings>(IPC.settingsGet),
    setControlUrl: (url: string) => invoke<DesktopSettings>(IPC.settingsSetControlUrl, url),
    update: (patch: Partial<DesktopSettings>) => invoke<DesktopSettings>(IPC.settingsUpdate, patch ?? {}),
  }),
  updates: Object.freeze({
    getState: () => invoke<DesktopUpdateState>(IPC.updatesGetState),
    check: () => invoke<DesktopUpdateState>(IPC.updatesCheck),
    syncSession: (serverUrl: string | null) => invoke<DesktopUpdateState>(IPC.updatesSyncSession, serverUrl),
    download: () => invoke<DesktopUpdateState>(IPC.updatesDownload),
    cancel: () => invoke<DesktopUpdateState>(IPC.updatesCancel),
    install: () => invoke<DesktopUpdateState>(IPC.updatesInstall),
    ignore: () => invoke<DesktopUpdateState>(IPC.updatesIgnore),
    openDialog: () => invoke<DesktopUpdateState>(IPC.updatesOpenDialog),
    closeDialog: () => invoke<DesktopUpdateState>(IPC.updatesCloseDialog),
    setPreferences: (patch: DesktopUpdatePreferences) =>
      invoke<DesktopUpdateState>(IPC.updatesSetPreferences, patch ?? {}),
    onState: (listener: (state: DesktopUpdateState) => void) =>
      subscribe<DesktopUpdateState>(IPC.updatesStateEvent, listener),
  }),
  network: Object.freeze({
    allowRemoteOrigin: (urlOrOrigin: string) => invoke<void>(IPC.netAllowRemoteOrigin, urlOrOrigin),
    allowWsEndpoint: (url: string) => invoke<void>(IPC.netAllowWsEndpoint, url),
  }),
  browser: Object.freeze({
    open: (tabId: string, url?: string) => invoke<SideBrowserTabState>(IPC.browserOpen, tabId, url),
    getState: (tabId: string) => invoke<SideBrowserTabState | null>(IPC.browserGetState, tabId),
    syncLayout: (input: SideBrowserLayoutSync) => invoke<void>(IPC.browserSyncLayout, input),
    freeze: (tabId: string) => invoke<string | null>(IPC.browserFreeze, tabId),
    goBack: (tabId: string) => invoke<SideBrowserTabState | null>(IPC.browserGoBack, tabId),
    goForward: (tabId: string) => invoke<SideBrowserTabState | null>(IPC.browserGoForward, tabId),
    reload: (tabId: string, ignoreCache?: boolean) =>
      invoke<SideBrowserTabState | null>(IPC.browserReload, tabId, ignoreCache ?? false),
    stop: (tabId: string) => invoke<SideBrowserTabState | null>(IPC.browserStop, tabId),
    toggleDevTools: (tabId: string) =>
      invoke<SideBrowserTabState | null>(IPC.browserToggleDevTools, tabId),
    close: (tabId: string) => invoke<void>(IPC.browserClose, tabId),
    hideAll: () => invoke<void>(IPC.browserHideAll),
    onEvent: (listener: (event: SideBrowserEvent) => void) =>
      subscribe<SideBrowserEvent>(IPC.browserEvent, listener),
  }),
  factoryReset: Object.freeze({
    exportBackup: (payload: FactoryResetBackupPayload) =>
      invoke<FactoryResetExportResult>(IPC.factoryResetExportBackup, payload),
    execute: () => invoke<FactoryResetResult>(IPC.factoryResetExecute),
    onProgress: (listener: (event: FactoryResetProgressEvent) => void) =>
      subscribe<FactoryResetProgressEvent>(IPC.factoryResetProgressEvent, listener),
  }),
  cli: Object.freeze({
    onChanged: (listener: (event: { deviceId: string; installed: boolean }) => void) =>
      subscribe<{ deviceId: string; installed: boolean }>(IPC.cliChanged, listener),
    getStatus: () => invoke<DesktopCliStatus>(IPC.cliGetStatus),
    install: () => invoke<DesktopCliInstallResult>(IPC.cliInstall),
    uninstall: () => invoke<DesktopCliInstallResult>(IPC.cliUninstall),
    installSkill: (targets?: string[]) =>
      invoke<DesktopCliSkillInstallResult>(IPC.cliInstallSkill, targets),
  }),
  files: Object.freeze({
    getPathForFile: (file: File): string | null => {
      try {
        const value = webUtils.getPathForFile(file);
        return typeof value === "string" && value.length > 0 ? value : null;
      } catch {
        return null;
      }
    },
    statPath: (filePath: string) => invoke<DesktopFileStat | null>(IPC.filesStatPath, filePath),
    openPath: (filePath: string) => invoke<DesktopFileActionResult>(IPC.filesOpenPath, filePath),
    showInFolder: (filePath: string) => invoke<DesktopFileActionResult>(IPC.filesShowInFolder, filePath),
    listOpenWithApps: (filePath: string) => invoke<DesktopOpenWithApp[]>(IPC.filesListOpenWithApps, filePath),
    openWith: (filePath: string, appPath?: string | null) =>
      invoke<DesktopFileActionResult>(IPC.filesOpenWith, filePath, appPath ?? null),
    openTempPreview: (name: string, data: Uint8Array) =>
      invoke<DesktopFileActionResult>(IPC.filesOpenTempPreview, name, data),
  }),
  notifications: Object.freeze({
    show: (payload: DesktopNotificationPayload) => invoke<boolean>(IPC.notificationsShow, payload),
    setBadge: (count: number) => invoke<void>(IPC.notificationsSetBadge, count),
    isWindowFocused: () => invoke<boolean>(IPC.notificationsIsWindowFocused),
    onWindowFocusChange: (listener: (focused: boolean) => void) =>
      subscribe<boolean>(IPC.notificationsWindowFocusEvent, listener),
  }),
  clipboard: Object.freeze({
    readText: () => invoke<string>(IPC.clipboardReadText),
  }),
  lan: Object.freeze({
    status: () => invoke<LanStatus>(IPC.lanStatus),
    updateSettings: (patch: {
      enabled?: boolean;
      port?: number;
      bind_mode?: "all" | "selected";
      selected_interfaces?: string[];
      custom_endpoints?: string[];
      mdns_enabled?: boolean;
      allow_jump_relay?: boolean;
      allow_being_relayed?: boolean;
    }) => invoke<LanStatus>(IPC.lanUpdateSettings, patch ?? {}),
    createPairingQr: (ttlSeconds?: number) =>
      invoke<LocalAdminLanPairingQr>(IPC.lanCreatePairingQr, ttlSeconds),
    listPairedClients: () => invoke<LocalAdminLanPairedClientsResponse>(IPC.lanListPairedClients),
    updatePairedClient: (input: {
      client_pub_key: string;
      allow_relay_through?: boolean;
      client_label?: string;
    }) => invoke<LanPairedClientInfo>(IPC.lanUpdatePairedClient, input),
    revokePairedClient: (clientPubKey: string) =>
      invoke<LocalAdminLanRevokeResponse>(IPC.lanRevokePairedClient, clientPubKey),
    discover: (input?: { timeout_ms?: number; known_device_ids?: string[] }) =>
      invoke<LocalAdminLanDiscoverResponse>(IPC.lanDiscover, input ?? {}),
    probe: (input: {
      endpoints: string[];
      expected_device_id?: string;
      expected_e2e_public_key?: string;
    }) => invoke<LocalAdminLanProbeResponse>(IPC.lanProbe, input),
    startPeerPairing: (input: {
      uri?: string;
      endpoints?: string[];
      client_label?: string;
      allow_relay?: boolean;
      known_device_ids?: string[];
    }) => invoke<LocalAdminLanPeerPairStartResponse>(IPC.lanPeerPairStart, input),
    pollPeerPairing: (pairingId: string) =>
      invoke<LocalAdminLanPeerPairPollResponse>(IPC.lanPeerPairPoll, pairingId),
    cancelPeerPairing: (pairingId: string) =>
      invoke<LocalAdminLanPeerPairCancelResponse>(IPC.lanPeerPairCancel, pairingId),
    listPeers: () => invoke<LocalAdminLanPeersResponse>(IPC.lanPeerList),
    updatePeer: (input: {
      peer_device_id: string;
      allow_relay?: boolean;
      pinned_endpoint?: string | null;
      custom_endpoints?: string[];
      name?: string;
    }) => invoke<LanPeerInfo>(IPC.lanPeerUpdate, input),
    removePeer: (peerDeviceId: string) =>
      invoke<LocalAdminLanPeerRemoveResponse>(IPC.lanPeerRemove, peerDeviceId),
    reconnectPeer: (peerDeviceId: string) =>
      invoke<LanPeerInfo>(IPC.lanPeerReconnect, peerDeviceId),
  }),
  openExternal: (url: string) => invoke<void>(IPC.openExternal, url),
  showContextMenu: (
    items: readonly NativeContextMenuItem[],
    pos?: NativeContextMenuPosition,
  ) => invoke<string | null>(IPC.showContextMenu, items, pos),
  onDeepLink: (listener: (route: string) => void) => subscribe<string>(IPC.deepLinkEvent, listener),
  consumePendingDeepLinks: () => invoke<string[]>(IPC.deepLinkConsumePending),
  onOpenSettings: (listener: () => void) => subscribe<void>(IPC.openSettingsEvent, () => listener()),
  onSystemResume: (listener: () => void) => subscribe<void>(IPC.systemResumeEvent, () => listener()),
};

contextBridge.exposeInMainWorld("aaDesktop", Object.freeze(bridge));
