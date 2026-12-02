/**
 * Agents Anywhere v3 Desktop — Electron main process (spec §2).
 *
 * - Serves bundled `web-v3` static export at `app://aa/` (verified_app green lock) and proxies
 *   `/api/control/*` + `/api/remote` in the main process (no CORS needed).
 * - Supervises or attaches to `connector-v3` via `ConnectorSupervisor` (`serve --rpc` /
 *   `LocalAdminClient` over `127.0.0.1` `LocalRouter`).
 * - Streams `watch_status` (tray + UI + local tunnel push) and `watch_pairings` (native OS
 *   notification + window raise for cross-device SAS approval).
 * - Exposes a strictly verified `window.aaDesktop` preload bridge (`app://aa/` senders only).
 */

import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  net,
  Notification,
  protocol,
  safeStorage,
  session,
  shell,
  Tray,
  type IpcMainInvokeEvent,
  type MenuItemConstructorOptions,
} from "electron";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import {
  IPC,
  type ConflictAction,
  type DesktopConflictInfo,
  type DesktopLocalConnection,
  type DesktopStateSnapshot,
  type DeviceMode,
  type LocalAdminPairing,
  type LocalAdminPairingEvent,
} from "../shared/bridge.js";
import {
  APP_HOST,
  APP_ORIGIN,
  APP_SCHEME,
  controlProxyTarget,
  proxyRequest,
  serveStatic,
} from "./app-protocol.js";
import { ConnectorSupervisor } from "./connector-supervisor.js";
import { DEEP_LINK_SCHEME, deepLinkFromArgv, deepLinkRoute } from "./deep-link.js";
import { fallbackPageHtml } from "./fallback-page.js";
import {
  resolveConfigPath,
  resolveConnectorDataDir,
  resolveConnectorEntry,
  resolveConnectorLogsDir,
  resolveIconPath,
  resolveWebRoot,
} from "./paths.js";
import { createElectronKeychainCipher, SecureStore } from "./secure-store.js";
import { SettingsStore } from "./settings-store.js";
import { loginShellEnv } from "./shell-env.js";

const APP_NAME = "Agents Anywhere";
const __dirname = path.dirname(fileURLToPath(import.meta.url));

protocol.registerSchemesAsPrivileged([
  {
    scheme: APP_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
      codeCache: true,
    },
  },
]);

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let quitting = false;
let supervisorStopped = false;
let conflictDialogOpen = false;
let shellEnv: NodeJS.ProcessEnv = { ...process.env };
let pendingRoute: string | null = deepLinkFromArgv(process.argv);
let supervisor: ConnectorSupervisor;
let settings: SettingsStore;
let secrets: SecureStore;

function readConfig(): { defaultControlUrl: string } {
  try {
    const parsed = JSON.parse(readFileSync(resolveConfigPath(app.getAppPath()), "utf8")) as {
      defaultControlUrl?: string;
    };
    return { defaultControlUrl: parsed.defaultControlUrl ?? "" };
  } catch {
    return { defaultControlUrl: "" };
  }
}

function appUrl(route = "/"): string {
  return `${APP_ORIGIN}${route.startsWith("/") ? route : `/${route}`}`;
}

function isAppUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === `${APP_SCHEME}:` && url.host === APP_HOST;
  } catch {
    return false;
  }
}

function effectiveControlUrl(): string {
  return settings.get().controlUrl || supervisor?.getState().status?.server_url || "";
}

function broadcast(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(channel, payload);
  }
}

// ── Window ───────────────────────────────────────────────────────────────────────────────────────────────────────

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 900,
    minHeight: 600,
    title: APP_NAME,
    show: false,
    backgroundColor: "#0b0d12",
    ...(process.platform === "linux" ? { icon: resolveIconPath(app.getAppPath()) } : {}),
    webPreferences: {
      preload: path.join(__dirname, "..", "preload", "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
    },
  });
  win.once("ready-to-show", () => win.show());
  win.on("close", (event) => {
    if (quitting) return;
    // Keep Connector running in the background (tray); closing only hides the window.
    event.preventDefault();
    win.hide();
    if (process.platform === "darwin") app.dock?.hide();
  });
  win.on("closed", () => {
    if (mainWindow === win) mainWindow = null;
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//u.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    if (isAppUrl(url)) return;
    event.preventDefault();
    if (/^https?:\/\//u.test(url)) void shell.openExternal(url);
  });
  win.webContents.on("will-attach-webview", (event) => event.preventDefault());
  void win.loadURL(appUrl(pendingRoute ?? "/"));
  pendingRoute = null;
  return win;
}

function showWindow(route?: string): void {
  if (process.platform === "darwin") void app.dock?.show();
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (route) pendingRoute = route;
    mainWindow = createWindow();
    return;
  }
  if (route) {
    // Deliver route to live SPA via IPC; also navigate if on a different document.
    mainWindow.webContents.send(IPC.deepLinkEvent, route);
    if (!mainWindow.webContents.getURL().startsWith(APP_ORIGIN)) {
      void mainWindow.loadURL(appUrl(route));
    }
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

// ── Notifications & Conflict Dialog ──────────────────────────────────────────────────────────────────────────────

function handlePairingApprovalNeeded(pairing: LocalAdminPairing): void {
  const needsNotification =
    !mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible() || !mainWindow.isFocused();
  if (needsNotification && Notification.isSupported()) {
    const note = new Notification({
      title: `${APP_NAME} — 跨设备配对请求`,
      body: `${pairing.client_label} 请求配对，核对码：${pairing.sas_code ?? ""}`,
    });
    note.on("click", () => showWindow());
    note.show();
  }
  showWindow();
}

async function handleConflictPrompt(conflict: DesktopConflictInfo): Promise<void> {
  if (conflictDialogOpen) return;
  conflictDialogOpen = true;
  try {
    const detail =
      conflict.kind === "incompatible_version"
        ? `检测到本机已有不兼容版本的外部 Connector 正在运行（当前 ${conflict.foundVersion}，需要 ${conflict.expectedVersion}，PID ${conflict.pid ?? "未知"}）。`
        : `检测到旧 Connector 进程${conflict.pid ? `（PID ${conflict.pid}）` : ""}持有锁文件但无响应。`;
    const result = await dialog.showMessageBox({
      type: "warning",
      title: `${APP_NAME} — 本机 Connector 冲突`,
      message: conflict.message,
      detail: `${detail}\n\n数据目录：${conflict.dataDir}`,
      buttons: ["停止旧进程并接管", "退出"],
      defaultId: 0,
      cancelId: 1,
    });
    if (result.response === 0) {
      await supervisor.resolveConflict("replace");
    } else {
      app.quit();
    }
  } finally {
    conflictDialogOpen = false;
  }
}

// ── Tray & Menu ──────────────────────────────────────────────────────────────────────────────────────────────────

function ownershipLabel(state: DesktopStateSnapshot): string {
  switch (state.ownership) {
    case "managed":
      return `本机 Connector：托管运行中${state.status?.online ? `（在线 · ${state.status.mode}）` : "（离线）"}`;
    case "attached":
      return `已连接外部本机 Connector${state.status?.online ? `（在线 · ${state.status.mode}）` : "（离线）"}`;
    case "starting":
      return "本机 Connector：启动中…";
    case "conflict":
      return "本机 Connector：存在冲突（等待处理）";
    case "error":
      return "本机 Connector：已停止（出错）";
    case "stopped":
    default:
      return "本机 Connector：已停止";
  }
}

function refreshTray(state?: DesktopStateSnapshot): void {
  if (!tray) return;
  const s = state ?? supervisor.getState();
  const active = s.ownership === "managed" || s.ownership === "attached" || s.ownership === "starting";
  tray.setToolTip(`${APP_NAME} — ${ownershipLabel(s)}`);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: `打开 ${APP_NAME}`, click: () => showWindow() },
      { type: "separator" },
      { label: ownershipLabel(s), enabled: false },
      ...(s.localConnection ? [{ label: `本机 Router：${s.localConnection.routerUrl}`, enabled: false }] : []),
      ...(s.pendingPairings.length > 0
        ? [{ label: `待审批配对：${s.pendingPairings.length} 个`, click: () => showWindow() }]
        : []),
      active
        ? {
            label: s.ownership === "attached" ? "断开外部 Connector" : "停止 Connector",
            click: () => void supervisor.stop(),
          }
        : { label: "启动 / 连接 Connector", click: () => void supervisor.start() },
      { label: "打开日志目录", click: () => void shell.openPath(resolveConnectorLogsDir(s.dataDir)) },
      { type: "separator" },
      { label: `退出 ${APP_NAME}`, click: () => app.quit() },
    ]),
  );
}

function createTray(): void {
  const image = nativeImage.createFromPath(resolveIconPath(app.getAppPath())).resize({ width: 18, height: 18 });
  tray = new Tray(image);
  tray.on("click", () => {
    if (process.platform !== "darwin") showWindow();
  });
  refreshTray();
}

function createMenu(): void {
  const isMac = process.platform === "darwin";
  const dataDir = resolveConnectorDataDir();
  const template: MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: APP_NAME,
            submenu: [
              { role: "about" },
              { type: "separator" },
              { label: "设置…", accelerator: "Cmd+,", click: () => showWindow("/settings") },
              { type: "separator" },
              { role: "hide" },
              { role: "hideOthers" },
              { role: "unhide" },
              { type: "separator" },
              { label: `退出 ${APP_NAME}`, accelerator: "Cmd+Q", click: () => app.quit() },
            ],
          } satisfies MenuItemConstructorOptions,
        ]
      : []),
    {
      label: "文件",
      submenu: [
        { label: "关闭窗口", accelerator: "CmdOrCtrl+W", click: () => mainWindow?.close() },
        ...(isMac ? [] : [{ type: "separator" as const }, { label: "退出", click: () => app.quit() }]),
      ],
    },
    { role: "editMenu" },
    {
      label: "视图",
      submenu: [
        { role: "reload" },
        { role: "forceReload" },
        ...(app.isPackaged ? [] : [{ role: "toggleDevTools" as const }]),
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    { role: "windowMenu" },
    {
      label: "帮助",
      submenu: [
        { label: "打开日志目录", click: () => void shell.openPath(resolveConnectorLogsDir(dataDir)) },
        { label: "打开 Connector 数据目录", click: () => void shell.openPath(dataDir) },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ── Protocol, Network & IPC ──────────────────────────────────────────────────────────────────────────────────────

function installProtocol(): void {
  const webRoot = resolveWebRoot(app.getAppPath());
  const fallbackHtml = fallbackPageHtml();

  protocol.handle(APP_SCHEME, async (request) => {
    const url = new URL(request.url);
    if (url.host !== APP_HOST) return new Response("Not found", { status: 404 });

    let target: string | null;
    try {
      target = controlProxyTarget(url, effectiveControlUrl());
    } catch (error) {
      return new Response(
        JSON.stringify({ code: "bad_proxy", detail: (error as Error).message }),
        { status: 400, headers: { "content-type": "application/json" } },
      );
    }
    if (target) {
      return proxyRequest(request, target, (input, init) => net.fetch(input, init as RequestInit));
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method not allowed", { status: 405 });
    }
    return serveStatic(webRoot, url.pathname, fallbackHtml);
  });

  // Strip Origin on WebSocket upgrades so local & edge MeshCall Routers treat Electron like a native client.
  session.defaultSession.webRequest.onBeforeSendHeaders({ urls: ["ws://*/*", "wss://*/*"] }, (details, callback) => {
    const headers = { ...details.requestHeaders };
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === "origin") delete headers[key];
    }
    callback({ requestHeaders: headers });
  });

  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(
      permission === "clipboard-sanitized-write" ||
        permission === "notifications" ||
        permission === "fullscreen",
    );
  });
}

function isTrustedSender(event: IpcMainInvokeEvent): boolean {
  return isAppUrl(event.senderFrame?.url ?? "");
}

function handleIpc<T>(channel: string, fn: (...args: unknown[]) => T | Promise<T>): void {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!isTrustedSender(event)) throw new Error("untrusted sender");
    return fn(...args);
  });
}

function installIpc(): void {
  // OS keychain secrets
  handleIpc(IPC.secureAvailable, () => secrets.available());
  handleIpc(IPC.secureGet, (key) => secrets.get(key as string));
  handleIpc(IPC.secureSet, (key, value) => secrets.set(key as string, value as string));
  handleIpc(IPC.secureDelete, (key) => secrets.delete(key as string));

  // Connector lifecycle & local tunnel
  handleIpc(IPC.connectorGetState, () => supervisor.getState());
  handleIpc(IPC.connectorStart, () => supervisor.start());
  handleIpc(IPC.connectorStop, () => supervisor.stop());
  handleIpc(IPC.connectorResolveConflict, (action) =>
    supervisor.resolveConflict(action as ConflictAction),
  );
  handleIpc(IPC.connectorRefreshLocalConnection, () => supervisor.refreshLocalConnection());

  // SSO account custody & enrollment
  handleIpc(IPC.authStatus, () => supervisor.authStatus());
  handleIpc(IPC.authLoginStart, (input) =>
    supervisor.loginStart(
      (input ?? {}) as { serverUrl?: string; openBrowser?: boolean; watch?: boolean },
    ),
  );
  handleIpc(IPC.authLoginPoll, () => supervisor.loginPoll());
  handleIpc(IPC.authGetAccessToken, (minValiditySeconds) =>
    supervisor.getAccessToken(
      typeof minValiditySeconds === "number" ? minValiditySeconds : undefined,
    ),
  );
  handleIpc(IPC.authLogout, (options) =>
    supervisor.logout((options ?? {}) as { unbind?: boolean }),
  );
  handleIpc(IPC.authEnrollOnline, (mode) => supervisor.enrollOnline(mode as DeviceMode));
  handleIpc(IPC.authGoOnline, () => supervisor.goOnline());
  handleIpc(IPC.authGoOffline, () => supervisor.goOffline());
  handleIpc(IPC.authSwitchMode, (mode) => supervisor.switchMode(mode as DeviceMode));
  handleIpc(IPC.authSetMcp, (allow) => supervisor.setMcp(Boolean(allow)));

  // Cross-device SAS pairings & paired clients
  handleIpc(IPC.pairingsList, (includeTerminal) =>
    supervisor.listPairings(Boolean(includeTerminal)),
  );
  handleIpc(IPC.pairingsResolve, (input) =>
    supervisor.resolvePairing(
      input as { pairingId: string; decision: "approve" | "reject"; sasCode?: string },
    ),
  );
  handleIpc(IPC.pairingsClientsList, () => supervisor.listClients());
  handleIpc(IPC.pairingsClientRevoke, (clientPubKey) =>
    supervisor.revokeClient(String(clientPubKey ?? "")),
  );

  // Settings & external links
  handleIpc(IPC.settingsGet, () => settings.get());
  handleIpc(IPC.settingsSetControlUrl, (url) => settings.update({ controlUrl: String(url ?? "") }));
  handleIpc(IPC.openExternal, async (url) => {
    const value = String(url ?? "");
    if (!/^https?:\/\//u.test(value)) throw new Error("only http(s) links can be opened");
    await shell.openExternal(value);
  });

  // Push events from ConnectorSupervisor to tray & renderer windows
  supervisor.on("state", (state: DesktopStateSnapshot) => {
    refreshTray(state);
    broadcast(IPC.connectorStateEvent, state);
  });
  supervisor.on("localConnection", (conn: DesktopLocalConnection | null) => {
    broadcast(IPC.connectorLocalConnectionEvent, conn);
  });
  supervisor.on("pairingEvent", (event: LocalAdminPairingEvent) => {
    broadcast(IPC.pairingsEvent, event);
  });
}

// ── App Lifecycle ────────────────────────────────────────────────────────────────────────────────────────────────

function openDeepLink(raw: string): void {
  const route = deepLinkRoute(raw);
  if (route) showWindow(route);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.setName(APP_NAME);
  if (process.defaultApp && process.argv[1]) {
    app.setAsDefaultProtocolClient(DEEP_LINK_SCHEME, process.execPath, [path.resolve(process.argv[1])]);
  } else {
    app.setAsDefaultProtocolClient(DEEP_LINK_SCHEME);
  }

  app.on("second-instance", (_event, argv) => {
    const route = deepLinkFromArgv(argv);
    showWindow(route ?? undefined);
  });
  app.on("open-url", (event, url) => {
    event.preventDefault();
    if (app.isReady()) openDeepLink(url);
    else pendingRoute = deepLinkRoute(url) ?? pendingRoute;
  });

  app.whenReady().then(async () => {
    const config = readConfig();
    settings = new SettingsStore(path.join(app.getPath("userData"), "desktop-settings.json"), {
      controlUrl: process.env.AA_DESKTOP_CONTROL_URL || config.defaultControlUrl,
    });
    secrets = new SecureStore(
      path.join(app.getPath("userData"), "secure-store.json"),
      createElectronKeychainCipher(safeStorage),
    );
    shellEnv = await loginShellEnv().catch(() => ({ ...process.env }));

    supervisor = new ConnectorSupervisor({
      entry: resolveConnectorEntry({
        isPackaged: app.isPackaged,
        resourcesPath: process.resourcesPath,
        appRoot: app.getAppPath(),
      }),
      execPath: process.execPath,
      dataDir: resolveConnectorDataDir(),
      env: () => shellEnv,
      openExternal: (url) => shell.openExternal(url),
      getDefaultServerUrl: () => effectiveControlUrl(),
      onConflict: (conflict) => void handleConflictPrompt(conflict),
      onPairingApprovalNeeded: (pairing) => handlePairingApprovalNeeded(pairing),
      onQuitRequested: () => app.quit(),
    });

    installProtocol();
    installIpc();
    createMenu();
    createTray();
    mainWindow = createWindow();
    void supervisor.start();
  });

  app.on("activate", () => showWindow());
  app.on("window-all-closed", () => {
    // Stay resident in tray while Connector stays running.
  });
  app.on("before-quit", (event) => {
    quitting = true;
    if (supervisorStopped || !supervisor) return;
    event.preventDefault();
    supervisorStopped = true;
    void supervisor
      .stopForQuit()
      .catch(() => undefined)
      .finally(() => app.quit());
  });
}
