/**
 * Agents Anywhere v3 Desktop — Electron main process (spec §2).
 *
 * - Serves bundled `web-v3` static export at `app://aa/` (verified_app green lock) with strict CSP
 *   and allowlisted `/api/control/*` + `/api/remote` reverse proxy (no SSRF / localhost CSRF).
 * - Uses native frameless chrome (macOS `hiddenInset`, Windows dynamic `titleBarOverlay`) synced
 *   with `nativeTheme`, persisted window bounds, and localized (`zh-CN` / `en`) menus, tray & alerts.
 * - Supervises or attaches to `connector-v3` via `ConnectorSupervisor` (`serve --rpc` /
 *   `LocalAdminClient` over `127.0.0.1` `LocalRouter`).
 * - Streams `watch_status` and `watch_pairings` (native OS notifications for SAS approval & lockout).
 * - Exposes a strictly verified `window.aaDesktop` preload bridge (`app://aa/` senders only).
 */

import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  net,
  Notification,
  powerMonitor,
  protocol,
  safeStorage,
  screen,
  session,
  shell,
  Tray,
  type IpcMainInvokeEvent,
  type MenuItemConstructorOptions,
} from "electron";
import { chmodSync, readFileSync, statSync } from "node:fs";
import fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import {
  IPC,
  type ConflictAction,
  type DesktopConflictInfo,
  type DesktopFileActionResult,
  type DesktopFileStat,
  type DesktopLocale,
  type DesktopLocalConnection,
  type DesktopOpenWithApp,
  type DesktopSettings,
  type DesktopStateSnapshot,
  type DesktopThemeMode,
  type DesktopUpdatePreferences,
  type DesktopUpdateState,
  type DesktopWindowBounds,
  type DeviceMode,
  type FactoryResetBackupPayload,
  type FactoryResetExportResult,
  type FactoryResetProgressEvent,
  type FactoryResetResult,
  type LocalAdminPairing,
  type LocalAdminPairingEvent,
  type NativeContextMenuPosition,
  type SideBrowserLayoutSync,
} from "../shared/bridge.js";
import { popupDefaultWebContextMenu, popupNativeContextMenu } from "./context-menu.js";
import { resolveNativeMenuIcon } from "./menu-icons.js";
import {
  applyWindowBackdrop,
  resolveWindowBackdrop,
  supportsNativeSidebarTranslucency,
} from "./window-chrome.js";
import { captureWindowBounds, clampBoundsToWorkAreas } from "./window-bounds.js";
import { lockWindowZoom } from "./window-zoom.js";
import { SplashOverlayController } from "./splash-overlay.js";
import {
  APP_HOST,
  APP_ORIGIN,
  APP_SCHEME,
  controlProxyTarget,
  isAllowedAppSessionPermission,
  isAppUrl,
  isLoopbackOrLinkLocalHost,
  proxyRequest,
  serveStatic,
} from "./app-protocol.js";
import { ConnectorSupervisor } from "./connector-supervisor.js";
import { getDesktopChannelProfile, resolveDesktopChannel } from "./channel.js";
import {
  getDesktopCliStatus,
  installDesktopCli,
  installDesktopCliSkill,
  uninstallDesktopCli,
  type CliInstallerOptions,
} from "./cli-installer.js";
import { deepLinkFromArgv, deepLinkRoute } from "./deep-link.js";
import {
  cleanupTempPreviewDir,
  listLocalOpenWithApps,
  openLocalPath,
  openLocalPathWithApp,
  openTempPreviewBytes,
  showLocalPathInFolder,
  type LocalFileHostDeps,
} from "./file-open.js";
import {
  ActiveNotificationTracker,
  formatDockBadge,
  isDesktopWindowFocused,
  sanitizeNotificationCount,
  sanitizeNotificationPayload,
} from "./notifications.js";
import {
  applyOsLoginItem,
  hasSilentLaunchArg,
  HIDDEN_LAUNCH_ARG,
  readOsLoginItemState,
  shouldShowWindowOnSecondInstance,
  shouldStartSilently,
} from "./startup-launch.js";
import { buildQuitDialogContent, QuitFlowController } from "./quit-flow.js";
import { executeFactoryReset, sanitizeBackupPayload } from "./factory-reset.js";
import { fallbackPageHtml } from "./fallback-page.js";
import {
  resolveBuildInfoPath,
  resolveBundledCodexBridgeBinPath,
  resolveBundledFrpcPath,
  resolveBundledOrchesBinPath,
  resolveConfigPath,
  resolveConnectorCliEntry,
  resolveConnectorDataDir,
  sanitizeCrossChannelEnv,
  resolveConnectorEntry,
  resolveConnectorLogsDir,
  resolveIconPath,
  resolveTrayIconPath,
  resolveWebRoot,
} from "./paths.js";
import {
  desktopInstallation,
  machineStatePath,
  MachineStateStore,
  resolveDesktopExecutablePath,
} from "./machine-state.js";
import { MacKeychainNoticeGate } from "./keychain-notice.js";
import {
  applyDesktopServiceProxy,
  buildElectronProxyPlan,
  matchesDesktopProxyAuth,
  type DesktopProxyAuth,
} from "./network-proxy.js";
import { createElectronKeychainCipher, SecureStore } from "./secure-store.js";
import { SettingsStore } from "./settings-store.js";
import { loginShellEnv } from "./shell-env.js";
import { SideBrowserManager } from "./side-browser.js";
import { SIDE_BROWSER_PARTITION } from "./side-browser-utils.js";
import {
  createElectronAutoUpdaterAdapter,
  DesktopUpdateService,
  toDeviceRemoteUpdateState,
  type DesktopUpdateConfig,
} from "./update-service.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function readBuildInfo(): { serverVersion: string; channel?: string } {
  try {
    const parsed = JSON.parse(readFileSync(resolveBuildInfoPath(app.getAppPath()), "utf8")) as {
      serverVersion?: string;
      channel?: string;
    };
    const channel =
      typeof parsed.channel === "string" && parsed.channel.trim() ? parsed.channel.trim() : undefined;
    if (typeof parsed.serverVersion === "string" && parsed.serverVersion.trim()) {
      return { serverVersion: parsed.serverVersion.trim(), ...(channel ? { channel } : {}) };
    }
    if (channel) {
      return { serverVersion: app.getVersion(), channel };
    }
  } catch {
    // Fallback to app version when build-info.json is not present.
  }
  return { serverVersion: app.getVersion() };
}

const INITIAL_BUILD_INFO = readBuildInfo();
// Packaged builds lock channel identity to the packaged bundle (`build-info.json` / default)
// so an ambient `AA_CHANNEL=release` inherited from a Stable terminal never downgrades Alpha.
const DESKTOP_CHANNEL = app.isPackaged
  ? resolveDesktopChannel(process.argv, {}, INITIAL_BUILD_INFO.channel)
  : resolveDesktopChannel(process.argv, process.env, INITIAL_BUILD_INFO.channel);
const CHANNEL_PROFILE = getDesktopChannelProfile(DESKTOP_CHANNEL);
const APP_NAME = CHANNEL_PROFILE.appName;
const APP_USER_MODEL_ID = CHANNEL_PROFILE.appId;
const ACTIVE_DEEP_LINK_SCHEME = CHANNEL_PROFILE.deepLinkScheme;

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
let splashOverlay: SplashOverlayController | null = null;
let appRuntimeReady = false;
let mainWindowAppLoaded = false;
let tray: Tray | null = null;
let lastTraySignature = "";
let quitting = false;
let supervisorStopped = false;
let supervisorStopPromise: Promise<void> | null = null;
let conflictDialogOpen = false;
let shellEnv: NodeJS.ProcessEnv = { ...process.env };
const pendingDeepLinks: string[] = [];
const initialDeepLink = deepLinkFromArgv(process.argv, ACTIVE_DEEP_LINK_SCHEME);
if (initialDeepLink) pendingDeepLinks.push(initialDeepLink);
let rendererReadyForDeepLinks = false;
let boundsSaveTimer: NodeJS.Timeout | null = null;
const activeNotifications = new ActiveNotificationTracker<Notification>(64);

/** Origins explicitly authorized for `/api/remote?url=...` proxy calls (never arbitrary localhost). */
const allowedRemoteOrigins = new Set<string>();
/** Exact MeshCall WebSocket `host:port` endpoints permitted to have `Origin` stripped on upgrade. */
const allowedWsHosts = new Set<string>();

let supervisor: ConnectorSupervisor;
let settings: SettingsStore;
let builtInDefaultControlUrl = "";
let keychainNoticeGate: MacKeychainNoticeGate;
let secrets: SecureStore;
let sideBrowser: SideBrowserManager;
let updates: DesktopUpdateService | null = null;
let lastMenuUpdateSignature = "";
let factoryResetRunning = false;
let quitFlow: QuitFlowController;
let activeProxyAuth: DesktopProxyAuth | null = null;

function serviceProxySessions() {
  return [
    session.defaultSession,
    session.fromPartition("electron-updater"),
    session.fromPartition(SIDE_BROWSER_PARTITION, { cache: true }),
  ];
}

async function applyCurrentServiceProxy(
  nextSettings: Pick<DesktopSettings, "serviceProxyMode" | "serviceProxyUrl" | "serviceProxyNoProxy"> = settings.get(),
): Promise<void> {
  const plan = await applyDesktopServiceProxy(nextSettings, serviceProxySessions());
  activeProxyAuth = plan.proxyAuth;
}

// ── Locale strings (main process menus, tray, dialogs & notifications) ───────────────────────────────────────────

function currentLocale(): DesktopLocale {
  return settings?.get().locale === "en" ? "en" : "zh-CN";
}

function tr(zh: string, en: string): string {
  return currentLocale() === "en" ? en : zh;
}

// ── Config, Origins & Theme Helpers ──────────────────────────────────────────────────────────────────────────────

function readConfig(): { defaultControlUrl: string; updates: DesktopUpdateConfig } {
  const resolveDefaultControlUrl = (raw?: string): string => {
    const trimmed = raw?.trim() ?? "";
    if (
      DESKTOP_CHANNEL === "alpha" &&
      (!trimmed || trimmed === getDesktopChannelProfile("release").defaultControlUrl)
    ) {
      return CHANNEL_PROFILE.defaultControlUrl;
    }
    return trimmed;
  };
  try {
    const parsed = JSON.parse(readFileSync(resolveConfigPath(app.getAppPath()), "utf8")) as {
      defaultControlUrl?: string;
      updates?: DesktopUpdateConfig;
    };
    const cfg = parsed.updates ?? {};
    const feedUrl = process.env.AA_DESKTOP_UPDATE_FEED_URL?.trim() || cfg.feedUrl;
    const prereleaseFeedUrl =
      process.env.AA_DESKTOP_UPDATE_PRERELEASE_FEED_URL?.trim() || cfg.prereleaseFeedUrl;
    return {
      defaultControlUrl: resolveDefaultControlUrl(parsed.defaultControlUrl),
      updates: {
        ...cfg,
        ...(feedUrl ? { feedUrl } : {}),
        ...(prereleaseFeedUrl ? { prereleaseFeedUrl } : {}),
      },
    };
  } catch {
    return {
      defaultControlUrl: resolveDefaultControlUrl(""),
      updates: {
        ...(process.env.AA_DESKTOP_UPDATE_FEED_URL?.trim()
          ? { feedUrl: process.env.AA_DESKTOP_UPDATE_FEED_URL.trim() }
          : {}),
        ...(process.env.AA_DESKTOP_UPDATE_PRERELEASE_FEED_URL?.trim()
          ? { prereleaseFeedUrl: process.env.AA_DESKTOP_UPDATE_PRERELEASE_FEED_URL.trim() }
          : {}),
      },
    };
  }
}

function appUrl(route = "/"): string {
  return `${APP_ORIGIN}${route.startsWith("/") ? route : `/${route}`}`;
}

function safeOpenExternal(raw: string): Promise<void> {
  if (!/^https?:\/\//iu.test(raw)) {
    throw new Error("only http(s) links can be opened");
  }
  return shell.openExternal(raw);
}

function effectiveControlUrl(): string {
  return settings?.get().controlUrl || supervisor?.getState().status?.server_url || "";
}

function originOf(raw?: string | null): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.origin;
  } catch {
    return null;
  }
}

function wsHostOf(raw?: string | null): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== "ws:" && u.protocol !== "wss:") return null;
    return `${u.protocol}//${u.host}`;
  } catch {
    return null;
  }
}

function isAllowedRemoteOrigin(origin: string, parsed: URL): boolean {
  const configuredControlOrigin = originOf(settings?.get().controlUrl);
  const statusControlOrigin = originOf(supervisor?.getState().status?.server_url);
  if (origin === configuredControlOrigin || origin === statusControlOrigin) {
    return true;
  }
  if (!allowedRemoteOrigins.has(origin)) {
    return false;
  }
  // Never allow dynamically registered origins to hit loopback/link-local unless explicitly set as controlUrl.
  if (isLoopbackOrLinkLocalHost(parsed.hostname)) {
    return false;
  }
  return true;
}

function registerAllowedRemoteOrigin(raw: string): void {
  const parsed = (() => {
    try {
      return new URL(raw);
    } catch {
      return null;
    }
  })();
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) return;
  if (isLoopbackOrLinkLocalHost(parsed.hostname)) {
    const ctrl = originOf(settings?.get().controlUrl);
    if (parsed.origin !== ctrl) return;
  }
  allowedRemoteOrigins.add(parsed.origin);
}

function registerAllowedWsEndpoint(raw: string): void {
  const host = wsHostOf(raw);
  if (host) allowedWsHosts.add(host);
}

function isAllowedMeshWsUrl(rawUrl: string): boolean {
  const target = wsHostOf(rawUrl);
  if (!target) return false;
  const localRouter = wsHostOf(supervisor?.getState().localConnection?.routerUrl);
  if (localRouter && target === localRouter) return true;
  return allowedWsHosts.has(target);
}

function resolvedWindowBackdrop() {
  const stored = settings?.get();
  return resolveWindowBackdrop({
    platform: process.platform,
    osRelease: os.release(),
    isDark: nativeTheme.shouldUseDarkColors,
    sidebarTranslucency: stored?.sidebarTranslucency !== false,
    sidebarTranslucencyMaterial: stored?.sidebarTranslucencyMaterial ?? "mica",
  });
}

function applyTheme(themeMode?: DesktopThemeMode): void {
  const mode = themeMode ?? settings?.get().theme ?? "dark";
  nativeTheme.themeSource = mode;
  syncWindowChromeTheme();
}

function syncWindowChromeTheme(): void {
  const backdrop = resolvedWindowBackdrop();
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    applyWindowBackdrop(win, process.platform, backdrop);
  }
}

function clampBoundsToScreen(bounds?: DesktopWindowBounds): {
  x?: number;
  y?: number;
  width: number;
  height: number;
  maximized: boolean;
} {
  const displays = screen.getAllDisplays();
  const matching =
    bounds &&
    typeof bounds.x === "number" &&
    Number.isFinite(bounds.x) &&
    typeof bounds.y === "number" &&
    Number.isFinite(bounds.y) &&
    typeof bounds.width === "number" &&
    Number.isFinite(bounds.width) &&
    typeof bounds.height === "number" &&
    Number.isFinite(bounds.height)
      ? screen.getDisplayMatching({
          x: Math.round(bounds.x),
          y: Math.round(bounds.y),
          width: Math.max(900, Math.round(bounds.width)),
          height: Math.max(600, Math.round(bounds.height)),
        })
      : null;
  return clampBoundsToWorkAreas(bounds, displays, matching);
}

function saveWindowBoundsNow(win: BrowserWindow | null | undefined): void {
  const prev = settings?.get().windowBounds;
  const captured = captureWindowBounds(win, prev);
  if (!captured) return;
  if (
    prev &&
    prev.x === captured.x &&
    prev.y === captured.y &&
    prev.width === captured.width &&
    prev.height === captured.height &&
    Boolean(prev.maximized) === Boolean(captured.maximized)
  ) {
    return;
  }
  try {
    settings.update({ windowBounds: captured });
  } catch {
    // Ignore transient disk write errors
  }
}

function flushBoundsSave(win: BrowserWindow | null | undefined): void {
  if (boundsSaveTimer) {
    clearTimeout(boundsSaveTimer);
    boundsSaveTimer = null;
  }
  saveWindowBoundsNow(win);
}

function scheduleBoundsSave(win: BrowserWindow): void {
  if (quitting) return;
  if (boundsSaveTimer) clearTimeout(boundsSaveTimer);
  boundsSaveTimer = setTimeout(() => {
    boundsSaveTimer = null;
    if (quitting) return;
    saveWindowBoundsNow(win);
  }, 300);
}

function broadcast(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(channel, payload);
  }
}

// ── Window ───────────────────────────────────────────────────────────────────────────────────────────────────────

function appIconPath(): string {
  return resolveIconPath(app.getAppPath(), {
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
  });
}

function loadMainWindowApp(win: BrowserWindow): void {
  if (mainWindowAppLoaded || win.isDestroyed()) return;
  mainWindowAppLoaded = true;
  const initialRoute = pendingDeepLinks.length > 0 ? pendingDeepLinks.shift()! : "/";
  void win.loadURL(appUrl(initialRoute));
}

function createWindow(options?: { deferAppLoad?: boolean }): BrowserWindow {
  const backdrop = resolvedWindowBackdrop();
  const initialBounds = clampBoundsToScreen(settings.get().windowBounds);
  const isMac = process.platform === "darwin";
  const isWin = process.platform === "win32";
  rendererReadyForDeepLinks = false;
  mainWindowAppLoaded = false;

  const win = new BrowserWindow({
    width: initialBounds.width,
    height: initialBounds.height,
    ...(initialBounds.x !== undefined ? { x: initialBounds.x } : {}),
    ...(initialBounds.y !== undefined ? { y: initialBounds.y } : {}),
    minWidth: 900,
    minHeight: 600,
    title: APP_NAME,
    show: false,
    backgroundColor: backdrop.backgroundColor,
    ...(isMac
      ? {
          titleBarStyle: "hiddenInset" as const,
          // 14pt native traffic lights on macOS Tahoe centered inside the 56px (h-14) topbar: 21 + 7 = 28pt.
          trafficLightPosition: { x: 20, y: 21 },
          ...(backdrop.macVibrancy
            ? {
                vibrancy: backdrop.macVibrancy,
                visualEffectState: backdrop.macVisualEffectState,
              }
            : {}),
        }
      : isWin
        ? {
            titleBarStyle: "hidden" as const,
            titleBarOverlay: backdrop.titleBarOverlay,
            ...(backdrop.supported ? { backgroundMaterial: backdrop.winBackgroundMaterial } : {}),
            icon: appIconPath(),
          }
        : {
            icon: appIconPath(),
          }),
    webPreferences: {
      preload: path.join(__dirname, "..", "preload", "preload.cjs"),
      additionalArguments: [
        `--aa-channel=${DESKTOP_CHANNEL}`,
        `--aa-app-name=${APP_NAME}`,
        `--aa-deep-link-scheme=${ACTIVE_DEEP_LINK_SCHEME}`,
      ],
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: true,
      // Enable native macOS elastic rubber-band overscroll matching Chrome/Safari defaults.
      scrollBounce: true,
      zoomFactor: 1,
    },
  });

  lockWindowZoom(win.webContents);

  let revealed = false;
  const revealWindowOnce = (): void => {
    if (revealed || win.isDestroyed() || quitting) return;
    revealed = true;
    if (initialBounds.maximized) win.maximize();
    win.show();
    splashOverlay?.syncBounds();
  };

  splashOverlay?.destroy();
  splashOverlay = new SplashOverlayController(
    win,
    nativeTheme.shouldUseDarkColors,
    revealWindowOnce,
    APP_NAME,
  );
  win.once("ready-to-show", revealWindowOnce);

  win.on("resize", () => scheduleBoundsSave(win));
  win.on("move", () => scheduleBoundsSave(win));
  win.on("maximize", () => saveWindowBoundsNow(win));
  win.on("unmaximize", () => saveWindowBoundsNow(win));
  const broadcastWindowFocus = () => {
    broadcast(IPC.notificationsWindowFocusEvent, isDesktopWindowFocused(mainWindow, sideBrowser));
  };
  win.on("focus", () => {
    if (process.platform === "win32" && !win.isDestroyed()) {
      win.flashFrame(false);
    }
    broadcastWindowFocus();
  });
  win.on("blur", broadcastWindowFocus);
  win.on("show", broadcastWindowFocus);
  win.on("hide", broadcastWindowFocus);
  win.on("minimize", broadcastWindowFocus);
  win.on("restore", broadcastWindowFocus);

  win.on("close", (event) => {
    flushBoundsSave(win);
    if (quitting || quitFlow?.isQuitting) return;
    // Keep Connector running in the background (tray); closing only hides the window.
    // On macOS, keep the Dock icon visible so Cmd+Tab & Dock click restore the window naturally.
    event.preventDefault();
    sideBrowser?.hideAll();
    win.hide();
  });
  win.on("closed", () => {
    splashOverlay?.destroy();
    splashOverlay = null;
    sideBrowser?.disposeAll();
    keychainNoticeGate?.cancel();
    if (mainWindow === win) {
      mainWindow = null;
      rendererReadyForDeepLinks = false;
      mainWindowAppLoaded = false;
    }
  });
  win.webContents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) {
      if (mainWindow === win) {
        rendererReadyForDeepLinks = false;
      }
      keychainNoticeGate?.cancel();
      sideBrowser?.disposeAll();
    }
  });
  win.webContents.on("did-finish-load", () => {
    if (mainWindow === win && splashOverlay?.active) {
      if (!isAppUrl(win.webContents.getURL())) {
        splashOverlay.dismiss();
      } else {
        // Fallback if a static error/fallback page loads without invoking `IPC.deepLinkConsumePending`.
        setTimeout(() => {
          if (mainWindow === win && splashOverlay?.active) {
            splashOverlay.dismiss();
          }
        }, 900);
      }
    }
    if (
      mainWindow === win &&
      rendererReadyForDeepLinks &&
      pendingDeepLinks.length > 0 &&
      isAppUrl(win.webContents.getURL())
    ) {
      const latest = pendingDeepLinks.splice(0, pendingDeepLinks.length).at(-1);
      if (latest) {
        win.webContents.send(IPC.deepLinkEvent, latest);
      }
    }
  });
  win.webContents.on("did-fail-load", () => {
    if (mainWindow === win) {
      splashOverlay?.dismiss();
    }
  });
  win.webContents.on("render-process-gone", () => {
    if (mainWindow === win) {
      rendererReadyForDeepLinks = false;
      splashOverlay?.destroy();
      splashOverlay = null;
    }
    keychainNoticeGate?.cancel();
    sideBrowser?.disposeAll();
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//iu.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    if (isAppUrl(url)) return;
    event.preventDefault();
    if (/^https?:\/\//iu.test(url)) void shell.openExternal(url);
  });
  win.webContents.on("will-attach-webview", (event) => event.preventDefault());

  // Native right-click context menu for editable inputs, external links, images & text selection.
  win.webContents.on("context-menu", (_event, params) => {
    popupDefaultWebContextMenu(win, win.webContents, params, {
      tr,
      openExternal: (url) => safeOpenExternal(url),
    });
  });

  if (!options?.deferAppLoad) {
    loadMainWindowApp(win);
  }
  return win;
}

function effectiveSettingsForRenderer(): DesktopSettings {
  const stored = settings.get();
  const osLogin = readOsLoginItemState(app, {
    platform: process.platform,
    isPackaged: app.isPackaged,
    execPath: process.execPath,
  });
  return {
    ...stored,
    defaultControlUrl: builtInDefaultControlUrl,
    sidebarTranslucency: stored.sidebarTranslucency !== false,
    sidebarTranslucencyLevel: stored.sidebarTranslucencyLevel ?? 20,
    sidebarTranslucencyMaterial: stored.sidebarTranslucencyMaterial ?? "mica",
    sidebarTranslucencySupported: supportsNativeSidebarTranslucency(process.platform, os.release()),
    openAtLogin: osLogin.effectiveOpenAtLogin ?? Boolean(stored.openAtLogin),
    silentLaunch: stored.silentLaunch !== false,
    loginItemSupported: osLogin.supported,
    loginItemRequiresApproval: osLogin.requiresApproval,
  };
}

function showWindow(route?: string): void {
  if (process.platform === "darwin") {
    app.setActivationPolicy?.("regular");
    // In packaged macOS builds, let the native bundle icon (`Assets.car` / `icon.icns`)
    // drive the Dock so Liquid Glass, Dark, Tinted, and Clear appearances work natively.
    if (!app.isPackaged) {
      app.dock?.setIcon(appIconPath());
    }
    void app.dock?.show();
  }
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (route) pendingDeepLinks.push(route);
    mainWindow = createWindow({ deferAppLoad: !appRuntimeReady });
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  if (process.platform === "darwin") {
    app.focus({ steal: true });
  }
  if (route) {
    if (!appRuntimeReady) {
      pendingDeepLinks.push(route);
    } else if (!mainWindow.webContents.getURL().startsWith(APP_ORIGIN)) {
      void mainWindow.loadURL(appUrl(route));
    } else if (rendererReadyForDeepLinks && !mainWindow.webContents.isLoadingMainFrame()) {
      mainWindow.webContents.send(IPC.deepLinkEvent, route);
    } else {
      pendingDeepLinks.push(route);
    }
  }
}

function openMainWindowDevTools(): void {
  showWindow();
  const win = mainWindow;
  if (!win || win.isDestroyed()) return;
  const open = (): void => {
    if (win.isDestroyed()) return;
    const wc = win.webContents;
    if (wc.isDevToolsOpened()) {
      wc.devToolsWebContents?.focus();
    } else {
      wc.openDevTools();
    }
  };
  if (win.webContents.isLoading()) {
    win.webContents.once("did-finish-load", open);
  } else {
    open();
  }
}

function openSettingsInWindow(): void {
  showWindow();
  if (mainWindow && !mainWindow.isDestroyed() && rendererReadyForDeepLinks && !mainWindow.webContents.isLoadingMainFrame()) {
    mainWindow.webContents.send(IPC.openSettingsEvent);
  } else {
    pendingDeepLinks.push("/settings");
  }
}

// ── Notifications & Conflict Dialog ──────────────────────────────────────────────────────────────────────────────

function applyBadgeCount(count: number): void {
  try {
    app.setBadgeCount?.(count);
  } catch {
    // Some Linux desktop environments do not support app badges.
  }
  if (process.platform === "darwin") {
    try {
      app.dock?.setBadge(formatDockBadge(count));
    } catch {
      // Ignore if dock badge is unavailable in accessory/headless state.
    }
  }
}

function handlePairingApprovalNeeded(pairing: LocalAdminPairing): void {
  const needsNotification = !isDesktopWindowFocused(mainWindow, sideBrowser);
  if (needsNotification && Notification.isSupported()) {
    const body = pairing.sas_code
      ? tr(
          `${pairing.client_label} 请求配对，核对码：${pairing.sas_code}`,
          `${pairing.client_label} wants to pair. Security code: ${pairing.sas_code}`,
        )
      : tr(
          `${pairing.client_label} 请求与这台电脑配对，请打开窗口确认。`,
          `${pairing.client_label} wants to pair with this computer. Open to review.`,
        );
    const note = new Notification({
      title: `${APP_NAME} — ${tr("跨设备配对请求", "Cross-device pairing request")}`,
      body,
    });
    activeNotifications.track(note, () => showWindow());
    note.show();
  }
  showWindow();
}

function handlePairingLockout(event: Extract<LocalAdminPairingEvent, { type: "lockout" }>): void {
  if (Notification.isSupported()) {
    const minutes = Math.max(1, Math.ceil((event.retry_after_seconds ?? 600) / 60));
    const note = new Notification({
      title: `${APP_NAME} — ${tr("配对安全锁定提醒", "Pairing security lockout")}`,
      body: tr(
        `连续检测到 ${event.failure_count ?? 5} 次配对失败，已自动暂停配对 ${minutes} 分钟以防暴力破解。`,
        `Paused pairing for ${minutes} min after ${event.failure_count ?? 5} failed pairing attempts.`,
      ),
    });
    activeNotifications.track(note, () => showWindow());
    note.show();
  }
}

async function handleConflictPrompt(conflict: DesktopConflictInfo): Promise<void> {
  if (conflictDialogOpen) return;
  conflictDialogOpen = true;
  try {
    const detail =
      conflict.kind === "incompatible_version"
        ? tr(
            `检测到本机已有不兼容版本的外部 Connector 正在运行（当前 ${conflict.foundVersion}，需要 ${conflict.expectedVersion}，PID ${conflict.pid ?? "未知"}）。`,
            `An incompatible external Connector is running (${conflict.foundVersion}, expected ${conflict.expectedVersion}, PID ${conflict.pid ?? "unknown"}).`,
          )
        : tr(
            `检测到旧 Connector 进程${conflict.pid ? `（PID ${conflict.pid}）` : ""}持有锁文件但无响应。`,
            `An unresponsive Connector process${conflict.pid ? ` (PID ${conflict.pid})` : ""} is holding the lock file.`,
          );
    const result = await dialog.showMessageBox({
      type: "warning",
      title: `${APP_NAME} — ${tr("本机 Connector 冲突", "Local Connector conflict")}`,
      message: conflict.message,
      detail: `${detail}\n\n${tr("数据目录", "Data directory")}: ${conflict.dataDir}`,
      buttons: [tr("停止旧进程并接管", "Stop old process & take over"), tr("退出", "Quit")],
      defaultId: 0,
      cancelId: 1,
    });
    if (result.response === 0) {
      await supervisor.resolveConflict("replace");
    } else {
      await quitFlow.requestQuit({ confirm: false });
    }
  } finally {
    conflictDialogOpen = false;
  }
}

// ── Tray & Menu ──────────────────────────────────────────────────────────────────────────────────────────────────

function ownershipLabel(state: DesktopStateSnapshot): string {
  const modeText =
    state.status?.mode === "encrypted"
      ? tr("加密", "encrypted")
      : state.status?.mode === "normal"
        ? tr("标准", "normal")
        : "";
  const onlineSuffix = state.status?.online
    ? tr(`（在线 · ${modeText}）`, ` (online · ${modeText})`)
    : tr("（离线）", " (offline)");
  switch (state.ownership) {
    case "managed":
      return `${tr("本机 Connector：托管运行中", "Local Connector: managed")}${onlineSuffix}`;
    case "attached":
      return `${tr("已连接外部本机 Connector", "Attached to external Connector")}${onlineSuffix}`;
    case "starting":
      return tr("本机 Connector：启动中…", "Local Connector: starting…");
    case "conflict":
      return tr("本机 Connector：存在冲突（等待处理）", "Local Connector: lock conflict");
    case "error":
      return tr("本机 Connector：已停止（出错）", "Local Connector: error");
    case "stopped":
    default:
      return tr("本机 Connector：已停止", "Local Connector: stopped");
  }
}

function systemDarkMode(): boolean {
  return nativeTheme.shouldUseDarkColorsForSystemIntegratedUI ?? nativeTheme.shouldUseDarkColors;
}

function trayMenuIcon(
  name: Parameters<typeof resolveNativeMenuIcon>[0],
  opts?: { destructive?: boolean; enabled?: boolean },
): { icon?: Electron.NativeImage } {
  const icon = resolveNativeMenuIcon(name, { ...opts, systemTheme: true });
  return icon ? { icon } : {};
}

function updateMenuItem(opts?: { withIcon?: boolean }): MenuItemConstructorOptions {
  const u = updates?.getState();
  const icon = (name: Parameters<typeof resolveNativeMenuIcon>[0]) =>
    opts?.withIcon ? trayMenuIcon(name) : {};
  if (u?.status === "ready" && u.latestVersion) {
    return {
      ...icon("download"),
      label:
        u.mode === "auto"
          ? tr(`重启以更新至 v${u.latestVersion}…`, `Restart to Update to v${u.latestVersion}…`)
          : tr(`打开 v${u.latestVersion} 安装包…`, `Open v${u.latestVersion} Installer…`),
      click: () => {
        void updates?.install();
      },
    };
  }
  if (u?.status === "downloading") {
    const pct = u.progressPercent !== null ? ` (${u.progressPercent}%)` : "";
    return {
      ...icon("download"),
      label: tr(`正在下载更新${pct}…`, `Downloading Update${pct}…`),
      click: () => {
        showWindow();
        updates?.openDialog();
      },
    };
  }
  if (u?.status === "available" && u.latestVersion) {
    return {
      ...icon("download"),
      label: tr(`发现新版本 v${u.latestVersion}…`, `Update Available (v${u.latestVersion})…`),
      click: () => {
        showWindow();
        updates?.openDialog();
      },
    };
  }
  return {
    ...icon("refresh"),
    label: tr("检查更新…", "Check for Updates…"),
    click: () => {
      showWindow();
      void updates?.check({ manual: true }).then((next) => {
        if (!next) return;
        if (next.status === "available" || next.status === "ready" || next.status === "error") {
          updates?.openDialog();
          return;
        }
        if (next.status === "upToDate") {
          const opts = {
            type: "info" as const,
            title: tr("检查更新", "Check for Updates"),
            message: tr("已是最新版本", "You’re Up to Date"),
            detail: tr(
              `${APP_NAME} v${next.currentVersion} 已是当前最新版本。`,
              `${APP_NAME} v${next.currentVersion} is currently the newest version available.`,
            ),
            buttons: [tr("好", "OK")],
          };
          if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) {
            void dialog.showMessageBox(mainWindow, opts);
          } else {
            void dialog.showMessageBox(opts);
          }
        }
      });
    },
  };
}

function refreshTray(state?: DesktopStateSnapshot, force = false): void {
  if (!tray) return;
  const s = state ?? supervisor.getState();
  const u = updates?.getState();
  const allowDevTools = Boolean(settings.get().allowDevTools);
  const sysDark = systemDarkMode();
  const signature = JSON.stringify([
    currentLocale(),
    sysDark,
    allowDevTools,
    s.ownership,
    s.status?.online ?? false,
    s.status?.mode ?? null,
    s.localConnection?.routerUrl ?? null,
    s.pendingPairings.length,
    s.dataDir,
    u?.status ?? null,
    u?.latestVersion ?? null,
    u?.mode ?? null,
    u?.status === "downloading" && u.progressPercent !== null
      ? Math.floor(u.progressPercent / 10) * 10
      : null,
  ]);
  if (!force && signature === lastTraySignature) return;
  lastTraySignature = signature;

  const active = s.ownership === "managed" || s.ownership === "attached" || s.ownership === "starting";
  tray.setToolTip(`${APP_NAME} — ${ownershipLabel(s)}`);
  tray.setContextMenu(
    Menu.buildFromTemplate([
      {
        ...trayMenuIcon("laptop"),
        label: tr(`打开 ${APP_NAME}`, `Open ${APP_NAME}`),
        click: () => showWindow(),
      },
      updateMenuItem({ withIcon: true }),
      { type: "separator" },
      {
        ...trayMenuIcon(active ? "check-circle" : "info", { enabled: false }),
        label: ownershipLabel(s),
        enabled: false,
      },
      ...(s.localConnection
        ? [
            {
              ...trayMenuIcon("link", { enabled: false }),
              label: `${tr("本机 Router", "Local Router")}: ${s.localConnection.routerUrl}`,
              enabled: false,
            },
          ]
        : []),
      ...(s.pendingPairings.length > 0
        ? [
            {
              ...trayMenuIcon("shield"),
              label: tr(`待审批配对：${s.pendingPairings.length} 个`, `Pending pairings: ${s.pendingPairings.length}`),
              click: () => showWindow(),
            },
          ]
        : []),
      active
        ? {
            ...trayMenuIcon("refresh"),
            label:
              s.ownership === "attached"
                ? tr("重连外部 Connector", "Reconnect external Connector")
                : tr("重启 Connector", "Restart Connector"),
            click: () => void supervisor.restart(),
          }
        : {
            ...trayMenuIcon("power"),
            label: tr("启动 / 连接 Connector", "Start / Connect Connector"),
            click: () => void supervisor.start(),
          },
      {
        ...trayMenuIcon("folder-open"),
        label: tr("打开日志目录", "Open logs folder"),
        click: () => void shell.openPath(resolveConnectorLogsDir(s.dataDir)),
      },
      ...(allowDevTools
        ? [
            {
              ...trayMenuIcon("code"),
              label: tr("打开浏览器调试工具", "Open DevTools"),
              click: () => openMainWindowDevTools(),
            },
          ]
        : []),
      { type: "separator" },
      {
        ...trayMenuIcon("power"),
        label: tr(`退出 ${APP_NAME}`, `Quit ${APP_NAME}`),
        click: () => void quitFlow.requestQuit({ confirm: true }),
      },
    ]),
  );
}

function buildTrayIconImage(): Electron.NativeImage {
  const iconPath = resolveTrayIconPath(app.getAppPath(), {
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    dark: systemDarkMode(),
  });
  const raw = nativeImage.createFromPath(iconPath);
  if (process.platform === "darwin") {
    const sized = raw.getSize().width > 22 ? raw.resize({ width: 18, height: 18 }) : raw;
    sized.setTemplateImage(true);
    return sized;
  }
  if (process.platform === "win32") {
    // 64x64 crisp favicon PNG; Electron downscales cleanly for 100%-200% Windows taskbar DPI.
    return raw;
  }
  return raw.getSize().width > 22 ? raw.resize({ width: 18, height: 18 }) : raw;
}

function refreshTrayIcon(): void {
  if (!tray || tray.isDestroyed()) return;
  tray.setImage(buildTrayIconImage());
}

function createTray(): void {
  tray = new Tray(buildTrayIconImage());
  tray.on("click", () => {
    if (process.platform !== "darwin") showWindow();
  });
  refreshTray(undefined, true);
}

function createMenu(): void {
  const isMac = process.platform === "darwin";
  const dataDir = resolveConnectorDataDir(process.env, DESKTOP_CHANNEL);
  const template: MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: APP_NAME,
            submenu: [
              { role: "about" },
              updateMenuItem(),
              { type: "separator" },
              { label: tr("设置…", "Settings…"), accelerator: "Cmd+,", click: () => openSettingsInWindow() },
              { type: "separator" },
              { role: "hide" },
              { role: "hideOthers" },
              { role: "unhide" },
              { type: "separator" },
              {
                label: tr(`退出 ${APP_NAME}`, `Quit ${APP_NAME}`),
                accelerator: "Cmd+Q",
                click: () => void quitFlow.requestQuit({ confirm: true }),
              },
            ],
          } satisfies MenuItemConstructorOptions,
        ]
      : []),
    {
      label: tr("文件", "File"),
      submenu: [
        { label: tr("关闭窗口", "Close Window"), accelerator: "CmdOrCtrl+W", click: () => mainWindow?.close() },
        ...(isMac
          ? []
          : [
              { type: "separator" as const },
              { label: tr("退出", "Quit"), click: () => void quitFlow.requestQuit({ confirm: true }) },
            ]),
      ],
    },
    { role: "editMenu" },
    {
      label: tr("视图", "View"),
      submenu: [
        { role: "reload" },
        { role: "forceReload" },
        ...(!app.isPackaged || process.env.AA_DEBUG === "1" || Boolean(settings.get().allowDevTools)
          ? [{ role: "toggleDevTools" as const }]
          : []),
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    { role: "windowMenu" },
    {
      label: tr("帮助", "Help"),
      submenu: [
        { label: tr("打开日志目录", "Open Logs Folder"), click: () => void shell.openPath(resolveConnectorLogsDir(dataDir)) },
        { label: tr("打开 Connector 数据目录", "Open Connector Data Folder"), click: () => void shell.openPath(dataDir) },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ── Protocol, Network & IPC ──────────────────────────────────────────────────────────────────────────────────────

function installProtocol(): void {
  const webRoot = resolveWebRoot(app.getAppPath());
  const fallbackHtml = fallbackPageHtml(APP_NAME);

  protocol.handle(APP_SCHEME, async (request) => {
    const url = new URL(request.url);
    if (url.host !== APP_HOST) return new Response("Not found", { status: 404 });

    let target: string | null;
    try {
      target = controlProxyTarget(url, effectiveControlUrl(), {
        isAllowedRemoteOrigin,
      });
    } catch (error) {
      const msg = (error as Error).message;
      const status = msg.includes("not allowed") ? 403 : 400;
      return new Response(
        JSON.stringify({ code: status === 403 ? "proxy_origin_forbidden" : "bad_proxy", detail: msg }),
        { status, headers: { "content-type": "application/json" } },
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

  // Scope WebSocket Origin stripping STRICTLY to known MeshCall Router endpoints (never arbitrary `*://*`).
  session.defaultSession.webRequest.onBeforeSendHeaders({ urls: ["ws://*/*", "wss://*/*"] }, (details, callback) => {
    if (!isAllowedMeshWsUrl(details.url)) {
      callback({ requestHeaders: details.requestHeaders });
      return;
    }
    const headers = { ...details.requestHeaders };
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === "origin") delete headers[key];
    }
    callback({ requestHeaders: headers });
  });

  session.defaultSession.setPermissionRequestHandler((wc, permission, callback, details) => {
    const requestingUrl = details?.requestingUrl || wc.getURL();
    callback(isAllowedAppSessionPermission(permission, requestingUrl));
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
  handleIpc(IPC.secureKeychainNoticeState, () => keychainNoticeGate.getState());
  handleIpc(IPC.secureKeychainNoticeAck, () => keychainNoticeGate.acknowledge());

  // Connector lifecycle & local tunnel (restart-only; never allow user to leave Desktop without a Connector)
  handleIpc(IPC.connectorGetState, () => supervisor.getState());
  handleIpc(IPC.connectorStart, () => supervisor.start());
  handleIpc(IPC.connectorRestart, () => supervisor.restart());
  handleIpc(IPC.connectorResolveConflict, (action) =>
    supervisor.resolveConflict(action as ConflictAction),
  );
  handleIpc(IPC.connectorRefreshLocalConnection, () => supervisor.refreshLocalConnection());
  handleIpc(IPC.connectorSetTelemetry, (enabled) => supervisor.setTelemetry(Boolean(enabled)));

  // SSO account custody & enrollment
  handleIpc(IPC.authStatus, () => supervisor.authStatus());
  handleIpc(IPC.authLoginStart, (input) =>
    supervisor.loginStart(
      (input ?? {}) as { serverUrl?: string; openBrowser?: boolean; watch?: boolean },
    ),
  );
  handleIpc(IPC.authLoginHandoffStart, (rawInput) => {
    const input = (rawInput ?? {}) as {
      serverUrl?: unknown;
      userId?: unknown;
      loginToken?: unknown;
      watch?: unknown;
    };
    const serverUrl = typeof input.serverUrl === "string" ? input.serverUrl.trim() : "";
    const userId = typeof input.userId === "string" ? input.userId.trim() : "";
    const loginToken = typeof input.loginToken === "string" ? input.loginToken.trim() : "";
    if (!serverUrl || !userId || !loginToken) {
      throw new Error("serverUrl, userId, and loginToken are required");
    }
    return supervisor.loginHandoffStart({
      serverUrl,
      userId,
      loginToken,
      ...(typeof input.watch === "boolean" ? { watch: input.watch } : {}),
    });
  });
  handleIpc(IPC.authLoginPoll, () => supervisor.loginPoll());
  handleIpc(IPC.authLoginCancel, () => supervisor.loginCancel());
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
  handleIpc(IPC.authSetMcpPolicy, (rawPolicy) => {
    const policy = (rawPolicy ?? {}) as { allowLocalMcp?: unknown; allowCloudMcp?: unknown };
    return supervisor.setMcpPolicy({
      ...(typeof policy.allowLocalMcp === "boolean" ? { allowLocalMcp: policy.allowLocalMcp } : {}),
      ...(typeof policy.allowCloudMcp === "boolean" ? { allowCloudMcp: policy.allowCloudMcp } : {}),
    });
  });
  handleIpc(IPC.authGetLocalMcp, () => supervisor.getLocalMcp());
  handleIpc(IPC.authRotateLocalMcpToken, () => supervisor.rotateLocalMcpToken());

  // Cross-device SAS pairings & paired clients
  handleIpc(IPC.pairingsList, (includeTerminal) =>
    supervisor.listPairings(Boolean(includeTerminal)),
  );
  handleIpc(IPC.pairingsResolve, (input) =>
    supervisor.resolvePairing(
      input as { pairingId: string; decision: "allow" | "approve" | "reject"; sasCode?: string },
    ),
  );
  handleIpc(IPC.pairingsClientsList, () => supervisor.listClients());
  handleIpc(IPC.pairingsClientRevoke, (clientPubKey) =>
    supervisor.revokeClient(String(clientPubKey ?? "")),
  );

  // Independent LAN / VPN service & outbound LAN peers
  handleIpc(IPC.lanStatus, () => supervisor.getLanStatus());
  handleIpc(IPC.lanUpdateSettings, (patch) =>
    supervisor.updateLanSettings((patch ?? {}) as Parameters<typeof supervisor.updateLanSettings>[0]),
  );
  handleIpc(IPC.lanCreatePairingQr, (ttlSeconds) =>
    supervisor.createLanPairingQr(typeof ttlSeconds === "number" ? ttlSeconds : undefined),
  );
  handleIpc(IPC.lanListPairedClients, () => supervisor.listLanPairedClients());
  handleIpc(IPC.lanUpdatePairedClient, (input) =>
    supervisor.updateLanPairedClient(input as Parameters<typeof supervisor.updateLanPairedClient>[0]),
  );
  handleIpc(IPC.lanRevokePairedClient, (clientPubKey) =>
    supervisor.revokeLanPairedClient(String(clientPubKey ?? "")),
  );
  handleIpc(IPC.lanDiscover, (input) =>
    supervisor.discoverLanDevices((input ?? {}) as Parameters<typeof supervisor.discoverLanDevices>[0]),
  );
  handleIpc(IPC.lanProbe, (input) =>
    supervisor.probeLanEndpoints(input as Parameters<typeof supervisor.probeLanEndpoints>[0]),
  );
  handleIpc(IPC.lanPeerPairStart, (input) =>
    supervisor.startLanPeerPairing(input as Parameters<typeof supervisor.startLanPeerPairing>[0]),
  );
  handleIpc(IPC.lanPeerPairPoll, (pairingId) =>
    supervisor.pollLanPeerPairing(String(pairingId ?? "")),
  );
  handleIpc(IPC.lanPeerPairCancel, (pairingId) =>
    supervisor.cancelLanPeerPairing(String(pairingId ?? "")),
  );
  handleIpc(IPC.lanPeerList, () => supervisor.listLanPeers());
  handleIpc(IPC.lanPeerUpdate, (input) =>
    supervisor.updateLanPeer(input as Parameters<typeof supervisor.updateLanPeer>[0]),
  );
  handleIpc(IPC.lanPeerRemove, (peerDeviceId) =>
    supervisor.removeLanPeer(String(peerDeviceId ?? "")),
  );
  handleIpc(IPC.lanPeerReconnect, (peerDeviceId) =>
    supervisor.reconnectLanPeer(String(peerDeviceId ?? "")),
  );

  // Settings, allowlists, deep links & external links
  handleIpc(IPC.settingsGet, () => effectiveSettingsForRenderer());
  handleIpc(IPC.settingsSetControlUrl, (url) => {
    settings.update({ controlUrl: String(url ?? "") });
    return effectiveSettingsForRenderer();
  });
  handleIpc(IPC.settingsUpdate, async (patch) => {
    const prev = settings.get();
    const typedPatch = (patch ?? {}) as Partial<DesktopSettings>;
    const touchesServiceProxy =
      typedPatch.serviceProxyMode !== undefined ||
      typedPatch.serviceProxyUrl !== undefined ||
      typedPatch.serviceProxyNoProxy !== undefined;
    let validatedProxyPlan: ReturnType<typeof buildElectronProxyPlan> | null = null;
    if (touchesServiceProxy) {
      const candidate: Pick<DesktopSettings, "serviceProxyMode" | "serviceProxyUrl" | "serviceProxyNoProxy"> = {
        serviceProxyMode:
          typedPatch.serviceProxyMode !== undefined ? typedPatch.serviceProxyMode : prev.serviceProxyMode,
        serviceProxyUrl:
          typedPatch.serviceProxyUrl !== undefined ? typedPatch.serviceProxyUrl : prev.serviceProxyUrl,
        serviceProxyNoProxy:
          typedPatch.serviceProxyNoProxy !== undefined ? typedPatch.serviceProxyNoProxy : prev.serviceProxyNoProxy,
      };
      validatedProxyPlan = buildElectronProxyPlan(candidate, { strict: true });
    }
    const updated = settings.update(
      validatedProxyPlan
        ? {
            ...typedPatch,
            serviceProxyMode: validatedProxyPlan.mode,
            serviceProxyUrl: validatedProxyPlan.url,
            serviceProxyNoProxy: validatedProxyPlan.noProxy,
          }
        : typedPatch,
    );
    if (validatedProxyPlan) {
      await applyCurrentServiceProxy(updated);
      await supervisor
        ?.setServiceProxy({
          mode: validatedProxyPlan.mode,
          url: validatedProxyPlan.url,
          no_proxy: validatedProxyPlan.noProxy,
        })
        .catch(() => undefined);
    }
    if (updated.theme !== prev.theme) {
      applyTheme(updated.theme);
    } else if (
      Boolean(updated.sidebarTranslucency !== false) !== Boolean(prev.sidebarTranslucency !== false) ||
      (updated.sidebarTranslucencyMaterial ?? "mica") !== (prev.sidebarTranslucencyMaterial ?? "mica")
    ) {
      syncWindowChromeTheme();
    }
    if (updated.locale !== prev.locale || Boolean(updated.allowDevTools) !== Boolean(prev.allowDevTools)) {
      createMenu();
      refreshTray(undefined, true);
    }
    if (
      Boolean(prev.allowDevTools) &&
      !updated.allowDevTools &&
      app.isPackaged &&
      process.env.AA_DEBUG !== "1" &&
      mainWindow &&
      !mainWindow.isDestroyed() &&
      mainWindow.webContents.isDevToolsOpened()
    ) {
      mainWindow.webContents.closeDevTools();
    }
    if (typedPatch.openAtLogin !== undefined || typedPatch.silentLaunch !== undefined) {
      const targetOpenAtLogin =
        typedPatch.openAtLogin !== undefined
          ? Boolean(updated.openAtLogin)
          : Boolean(effectiveSettingsForRenderer().openAtLogin);
      if (typedPatch.openAtLogin === undefined && targetOpenAtLogin !== Boolean(updated.openAtLogin)) {
        settings.update({ openAtLogin: targetOpenAtLogin });
      }
      applyOsLoginItem(app, {
        platform: process.platform,
        isPackaged: app.isPackaged,
        execPath: process.execPath,
        openAtLogin: targetOpenAtLogin,
        silentLaunch: updated.silentLaunch !== false,
      });
    }
    return effectiveSettingsForRenderer();
  });
  handleIpc(IPC.netAllowRemoteOrigin, (urlOrOrigin) => {
    registerAllowedRemoteOrigin(String(urlOrOrigin ?? ""));
  });
  handleIpc(IPC.netAllowWsEndpoint, (url) => {
    registerAllowedWsEndpoint(String(url ?? ""));
  });
  handleIpc(IPC.openExternal, async (url) => {
    await safeOpenExternal(String(url ?? ""));
  });
  ipcMain.handle(IPC.showContextMenu, async (event, items: unknown, pos?: NativeContextMenuPosition) => {
    if (!isTrustedSender(event)) throw new Error("untrusted sender");
    const targetWin = BrowserWindow.fromWebContents(event.sender) ?? mainWindow;
    return popupNativeContextMenu(targetWin, items, pos);
  });
  handleIpc(IPC.clipboardReadText, () => clipboard.readText());
  handleIpc(IPC.deepLinkConsumePending, () => {
    rendererReadyForDeepLinks = true;
    // Allow one hydrated frame to paint before smoothly cross-fading the cold-start Wordmark Splash away.
    splashOverlay?.dismiss(40);
    return pendingDeepLinks.splice(0, pendingDeepLinks.length);
  });

  // Desktop application updates (seamless Generic HTTPS Feed + v2 /healthz fallback)
  handleIpc(IPC.updatesGetState, () => updates?.getState() ?? null);
  handleIpc(IPC.updatesCheck, () => updates?.check({ manual: true }) ?? null);
  handleIpc(IPC.updatesSyncSession, (serverUrl) =>
    updates?.syncSession(typeof serverUrl === "string" ? serverUrl : null) ?? null,
  );
  handleIpc(IPC.updatesDownload, () => updates?.download({ silent: false }) ?? null);
  handleIpc(IPC.updatesCancel, () => updates?.cancel() ?? null);
  handleIpc(IPC.updatesInstall, () => updates?.install() ?? null);
  handleIpc(IPC.updatesIgnore, () => updates?.ignore() ?? null);
  handleIpc(IPC.updatesOpenDialog, () => updates?.openDialog() ?? null);
  handleIpc(IPC.updatesCloseDialog, () => updates?.closeDialog() ?? null);
  handleIpc(IPC.updatesSetPreferences, (patch) =>
    updates?.setPreferences((patch ?? {}) as DesktopUpdatePreferences) ?? null,
  );

  // Native Desktop side browser (WebContentsView pool)
  handleIpc(IPC.browserOpen, (tabId, url) =>
    sideBrowser.openOrNavigate(String(tabId ?? ""), typeof url === "string" ? url : undefined),
  );
  handleIpc(IPC.browserGetState, (tabId) => sideBrowser.getState(String(tabId ?? "")));
  handleIpc(IPC.browserSyncLayout, (input) => {
    sideBrowser.syncLayout((input ?? { activeTabId: null, bounds: null, visible: false }) as SideBrowserLayoutSync);
  });
  handleIpc(IPC.browserFreeze, (tabId) => sideBrowser.freezeForOverlay(String(tabId ?? "")));
  handleIpc(IPC.browserGoBack, (tabId) => sideBrowser.goBack(String(tabId ?? "")));
  handleIpc(IPC.browserGoForward, (tabId) => sideBrowser.goForward(String(tabId ?? "")));
  handleIpc(IPC.browserReload, (tabId, ignoreCache) =>
    sideBrowser.reload(String(tabId ?? ""), Boolean(ignoreCache)),
  );
  handleIpc(IPC.browserStop, (tabId) => sideBrowser.stop(String(tabId ?? "")));
  handleIpc(IPC.browserToggleDevTools, (tabId) => sideBrowser.toggleDevTools(String(tabId ?? "")));
  handleIpc(IPC.browserClose, (tabId) => {
    sideBrowser.closeTab(String(tabId ?? ""));
  });
  handleIpc(IPC.browserHideAll, () => {
    sideBrowser.hideAll();
  });

  // Desktop Factory Reset (optional non-secret backup export + full local wipe to first-launch state)
  handleIpc(
    IPC.factoryResetExportBackup,
    async (rawPayload): Promise<FactoryResetExportResult> => {
      const payload = (rawPayload ?? { exportedAt: new Date().toISOString() }) as FactoryResetBackupPayload;
      const sanitized = sanitizeBackupPayload(payload, settings.get());
      const stamp = new Date().toISOString().replace(/[:.]/gu, "-").slice(0, 19);
      const defaultPath = path.join(
        app.getPath("documents"),
        `${CHANNEL_PROFILE.backupPrefix}-${stamp}.json`,
      );
      const targetWin = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
      const res = targetWin
        ? await dialog.showSaveDialog(targetWin, {
            title: tr("导出备份文件", "Export Backup File"),
            defaultPath,
            filters: [{ name: "JSON", extensions: ["json"] }],
          })
        : await dialog.showSaveDialog({
            title: tr("导出备份文件", "Export Backup File"),
            defaultPath,
            filters: [{ name: "JSON", extensions: ["json"] }],
          });
      if (res.canceled || !res.filePath) {
        return { canceled: true };
      }
      const content = `${JSON.stringify(sanitized, null, 2)}\n`;
      await fsPromises.writeFile(res.filePath, content, { encoding: "utf8", mode: 0o600 });
      if (process.platform !== "win32") {
        await fsPromises.chmod(res.filePath, 0o600).catch(() => undefined);
      }
      return {
        canceled: false,
        filePath: res.filePath,
        bytes: Buffer.byteLength(content, "utf8"),
      };
    },
  );

  handleIpc(IPC.factoryResetExecute, async (): Promise<FactoryResetResult> => {
    if (factoryResetRunning) {
      return { ok: false, error: "Factory reset is already in progress", clearedPaths: [] };
    }
    factoryResetRunning = true;
    try {
      const updatesDir = path.join(app.getPath("userData"), "updates");
      return await executeFactoryReset({
        connectorDataDir: supervisor.dataDir,
        updatesDir,
        disposeSideBrowser: () => {
          updates?.cancelForFactoryReset();
          sideBrowser.disposeAll();
        },
        stopConnector: async () => {
          await supervisor.stopForFactoryReset();
        },
        clearSecrets: async () => {
          await secrets.clearAll();
          allowedRemoteOrigins.clear();
          allowedWsHosts.clear();
          pendingDeepLinks.length = 0;
        },
        clearBrowserStorage: async () => {
          const defaultSes = session.defaultSession;
          await defaultSes.clearStorageData();
          await defaultSes.clearCache();
          await defaultSes.clearCodeCaches({});
          await defaultSes.clearAuthCache();
          defaultSes.flushStorageData();

          const sideSes = session.fromPartition(SIDE_BROWSER_PARTITION, { cache: true });
          await sideSes.clearStorageData();
          await sideSes.clearCache();
          sideSes.flushStorageData();
        },
        resetSettings: () => {
          if (boundsSaveTimer) {
            clearTimeout(boundsSaveTimer);
            boundsSaveTimer = null;
          }
          const defaults = settings.reset();
          keychainNoticeGate?.reset();
          applyOsLoginItem(app, {
            platform: process.platform,
            isPackaged: app.isPackaged,
            execPath: process.execPath,
            openAtLogin: false,
            silentLaunch: true,
          });
          applyTheme(defaults.theme);
          createMenu();
          refreshTray(undefined, true);
          applyBadgeCount(0);
        },
        restartFresh: async () => {
          await supervisor.start();
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.navigationHistory.clear();
            // Schedule reload right after IPC resolves so the renderer receives 100% completion cleanly.
            setTimeout(() => {
              if (mainWindow && !mainWindow.isDestroyed()) {
                void mainWindow.loadURL(appUrl("/"));
              }
            }, 150);
          }
        },
        onProgress: (event: FactoryResetProgressEvent) => {
          broadcast(IPC.factoryResetProgressEvent, event);
        },
      });
    } finally {
      factoryResetRunning = false;
    }
  });

  // One-click CLI PATH installer (`orches` & `anywhere-cli`) & bundled Agent Skill installer
  const cliInstallerOpts = (): CliInstallerOptions => ({
    channel: DESKTOP_CHANNEL,
    execPath: process.execPath,
    cliEntry: resolveConnectorCliEntry({
      isPackaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      appRoot: app.getAppPath(),
    }),
    orchesBin: resolveBundledOrchesBinPath({
      isPackaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      appRoot: app.getAppPath(),
      env: shellEnv,
    }),
    env: shellEnv,
  });
  handleIpc(IPC.cliGetStatus, () => getDesktopCliStatus(cliInstallerOpts()));
  handleIpc(IPC.cliInstall, () => installDesktopCli(cliInstallerOpts()));
  handleIpc(IPC.cliUninstall, () => uninstallDesktopCli(cliInstallerOpts()));
  handleIpc(IPC.cliInstallSkill, (targets) =>
    installDesktopCliSkill(
      cliInstallerOpts(),
      Array.isArray(targets) ? targets.map((t) => String(t)) : undefined,
    ),
  );
  handleIpc(IPC.filesStatPath, async (rawPath): Promise<DesktopFileStat | null> => {
    const filePath = typeof rawPath === "string" ? rawPath.trim() : "";
    if (!filePath || !path.isAbsolute(filePath)) return null;
    try {
      const st = await fsPromises.stat(filePath);
      return {
        exists: true,
        isDirectory: st.isDirectory(),
        isFile: st.isFile(),
        size: st.isFile() ? st.size : 0,
      };
    } catch {
      return { exists: false, isDirectory: false, isFile: false, size: 0 };
    }
  });
  const localFileHostDeps = (): LocalFileHostDeps => ({
    platform: process.platform,
    env: shellEnv,
    shellOpenPath: (target) => shell.openPath(target),
    shellShowItemInFolder: (target) => shell.showItemInFolder(target),
    chooseApplicationDialog: async () => {
      const targetWin = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
      const options: Electron.OpenDialogOptions =
        process.platform === "darwin"
          ? {
              title: tr("选择打开方式", "Choose Application"),
              defaultPath: "/Applications",
              properties: ["openFile"],
              filters: [{ name: tr("应用程序", "Applications"), extensions: ["app"] }],
            }
          : process.platform === "win32"
            ? {
                title: tr("选择打开方式", "Choose Application"),
                defaultPath: process.env.ProgramFiles || "C:\\Program Files",
                properties: ["openFile"],
                filters: [{ name: tr("应用程序", "Applications"), extensions: ["exe", "cmd", "bat"] }],
              }
            : {
                title: tr("选择打开方式", "Choose Application"),
                defaultPath: "/usr/bin",
                properties: ["openFile"],
              };
      const res = targetWin
        ? await dialog.showOpenDialog(targetWin, options)
        : await dialog.showOpenDialog(options);
      if (res.canceled || res.filePaths.length === 0) return null;
      return res.filePaths[0] ?? null;
    },
  });
  handleIpc(IPC.filesOpenPath, (rawPath): Promise<DesktopFileActionResult> =>
    openLocalPath(rawPath, localFileHostDeps()),
  );
  handleIpc(IPC.filesShowInFolder, (rawPath): Promise<DesktopFileActionResult> =>
    showLocalPathInFolder(rawPath, localFileHostDeps()),
  );
  handleIpc(IPC.filesListOpenWithApps, (rawPath): Promise<DesktopOpenWithApp[]> =>
    listLocalOpenWithApps(rawPath, localFileHostDeps()),
  );
  handleIpc(IPC.filesOpenWith, (rawPath, rawAppPath): Promise<DesktopFileActionResult> =>
    openLocalPathWithApp(rawPath, rawAppPath, localFileHostDeps()),
  );
  handleIpc(IPC.filesOpenTempPreview, (rawName, rawData): Promise<DesktopFileActionResult> =>
    openTempPreviewBytes(rawName, rawData, { shellOpenPath: (target) => shell.openPath(target) }),
  );
  handleIpc(IPC.notificationsShow, (rawPayload): boolean => {
    const payload = sanitizeNotificationPayload(rawPayload);
    if (!payload || !Notification.isSupported()) return false;
    if (!activeNotifications.claimPayload(payload)) return false;
    let customIcon: Electron.NativeImage | undefined;
    if (payload.iconDataUrl) {
      try {
        const decoded = nativeImage.createFromDataURL(payload.iconDataUrl);
        if (!decoded.isEmpty()) customIcon = decoded;
      } catch {
        // Fall back to app icon if decoding fails.
      }
    }
    const note = new Notification({
      title: payload.title,
      ...(payload.body ? { body: payload.body } : {}),
      silent: payload.silent ?? false,
      ...(customIcon
        ? { icon: customIcon }
        : process.platform === "darwin"
          ? {}
          : { icon: appIconPath() }),
    });
    activeNotifications.track(note, () => {
      showWindow(payload.route);
    }, { tag: payload.tag });
    note.show();
    const winUnfocused = !isDesktopWindowFocused(mainWindow, sideBrowser);
    if (winUnfocused) {
      if (process.platform === "win32" && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.flashFrame(true);
      } else if (process.platform === "darwin" && payload.urgent) {
        app.dock?.bounce("informational");
      }
    }
    return true;
  });
  handleIpc(IPC.notificationsSetBadge, (rawCount): void => {
    applyBadgeCount(sanitizeNotificationCount(rawCount));
  });
  handleIpc(IPC.notificationsIsWindowFocused, (): boolean =>
    isDesktopWindowFocused(mainWindow, sideBrowser),
  );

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
  const route = deepLinkRoute(raw, ACTIVE_DEEP_LINK_SCHEME);
  if (route) showWindow(route);
}

async function recordDesktopInstallation(): Promise<void> {
  try {
    const store = new MachineStateStore(
      machineStatePath(undefined, CHANNEL_PROFILE.dotDirName),
      (message) => {
        console.warn(`[desktop-v3] ${message}`);
      },
    );
    await store.recordInstallation(
      desktopInstallation({
        executablePath: resolveDesktopExecutablePath({
          platform: process.platform,
          packaged: app.isPackaged,
          execPath: process.execPath,
        }),
        appPath: app.getAppPath(),
        packaged: app.isPackaged,
        platform: process.platform,
        appId: APP_USER_MODEL_ID,
        scheme: ACTIVE_DEEP_LINK_SCHEME,
        version: app.getVersion(),
        silentLaunchArgs: [HIDDEN_LAUNCH_ARG],
        dataDir: resolveConnectorDataDir(process.env, DESKTOP_CHANNEL),
      }),
    );
  } catch (error) {
    console.error(
      `[desktop-v3] Could not record Desktop installation: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

// Configure channel-specific appName and userData BEFORE requestSingleInstanceLock() so
// Stable and Alpha (including `yarn dev` vs `yarn dev --alpha`) own separate SingletonLocks.
app.setName(APP_NAME);
if (!app.isPackaged || DESKTOP_CHANNEL === "alpha") {
  app.setPath("userData", path.join(app.getPath("appData"), APP_NAME));
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  if (
    process.platform === "darwin" &&
    hasSilentLaunchArg(process.argv) &&
    deepLinkFromArgv(process.argv, ACTIVE_DEEP_LINK_SCHEME) === null
  ) {
    // Prevent macOS Dock bounce when spawned explicitly with --hidden / --silent / --background.
    app.setActivationPolicy?.("accessory");
  }
  if (process.platform === "win32") {
    app.setAppUserModelId(APP_USER_MODEL_ID);
  }
  if (process.defaultApp && process.argv[1]) {
    const protocolArgs = [path.resolve(process.argv[1])];
    if (DESKTOP_CHANNEL === "alpha") protocolArgs.push("--alpha");
    app.setAsDefaultProtocolClient(ACTIVE_DEEP_LINK_SCHEME, process.execPath, protocolArgs);
  } else {
    app.setAsDefaultProtocolClient(ACTIVE_DEEP_LINK_SCHEME);
  }

  app.on("second-instance", (_event, argv) => {
    const route = deepLinkFromArgv(argv, ACTIVE_DEEP_LINK_SCHEME);
    if (shouldShowWindowOnSecondInstance(argv, route)) {
      showWindow(route ?? undefined);
    }
  });
  app.on("open-url", (event, url) => {
    event.preventDefault();
    if (app.isReady()) openDeepLink(url);
    else {
      const route = deepLinkRoute(url, ACTIVE_DEEP_LINK_SCHEME);
      if (route) pendingDeepLinks.push(route);
    }
  });

  app.whenReady().then(async () => {
    void recordDesktopInstallation();
    const config = readConfig();
    builtInDefaultControlUrl = config.defaultControlUrl;
    settings = new SettingsStore(path.join(app.getPath("userData"), "desktop-settings.json"), {
      controlUrl: process.env.AA_DESKTOP_CONTROL_URL || config.defaultControlUrl,
      theme: "dark",
      locale: "zh-CN",
      openAtLogin: false,
      silentLaunch: true,
      sidebarTranslucency: true,
      sidebarTranslucencyLevel: 20,
      sidebarTranslucencyMaterial: "mica",
      serviceProxyMode: "system",
      serviceProxyUrl: null,
      serviceProxyNoProxy: null,
    });
    const initialOsLogin = readOsLoginItemState(app, {
      platform: process.platform,
      isPackaged: app.isPackaged,
      execPath: process.execPath,
    });
    const startSilently = shouldStartSilently({
      argv: process.argv,
      deepLink: pendingDeepLinks[0] ?? null,
      wasOpenedAtLogin: initialOsLogin.wasOpenedAtLogin,
      silentLaunch: settings.get().silentLaunch !== false,
    });
    if (startSilently && process.platform === "darwin") {
      app.setActivationPolicy?.("accessory");
      app.dock?.hide();
    }
    applyTheme(settings.get().theme);
    // For interactive launches, present the main window immediately at its remembered bounds with
    // the lightweight Wordmark Splash before slow startup work (`loginShellEnv`, proxy, auto-updater).
    // Silent launches (`--hidden` / login-at-startup) stay completely windowless.
    if (!startSilently) {
      if (process.platform === "darwin") {
        app.setActivationPolicy?.("regular");
        if (!app.isPackaged) {
          app.dock?.setIcon(appIconPath());
        }
      }
      mainWindow = createWindow({ deferAppLoad: true });
    }
    await applyCurrentServiceProxy(settings.get()).catch(() => undefined);
    app.on("login", (event, _webContents, _details, authInfo, callback) => {
      const matched = matchesDesktopProxyAuth(activeProxyAuth, authInfo);
      if (!matched) return;
      event.preventDefault();
      callback(matched.username, matched.password);
    });
    nativeTheme.on("updated", () => {
      syncWindowChromeTheme();
      refreshTrayIcon();
      refreshTray(undefined, true);
    });

    keychainNoticeGate = new MacKeychainNoticeGate({
      platform: process.platform,
      isPersistedAcknowledged: () => settings.get().keychainNoticeAcknowledged === true,
      persistAcknowledged: () => {
        try {
          settings.update({ keychainNoticeAcknowledged: true });
        } catch {
          // Non-fatal if settings disk write fails transiently.
        }
      },
      canPromptRenderer: () =>
        Boolean(mainWindow && !mainWindow.isDestroyed() && isAppUrl(mainWindow.webContents.getURL())),
      showNativeFallback: async () => {
        await dialog.showMessageBox({
          type: "info",
          title: `${APP_NAME} — ${tr("访问系统加密钥匙链", "Access macOS Keychain")}`,
          message: tr(
            "我们为了保护你的凭证安全，将把你的密钥存储在系统的加密钥匙链中。请始终允许我们访问您的钥匙链。",
            "To protect your credentials, we store your keys in the macOS encrypted Keychain. Please always allow access to your Keychain.",
          ),
          detail: tr(
            "在接下来的系统弹窗中，建议点击「始终允许」，避免每次启动重复确认。",
            'Choose "Always Allow" in the upcoming macOS prompt so you will not be asked on every launch.',
          ),
          buttons: [tr("知道了，继续", "Got it, continue")],
          defaultId: 0,
        });
      },
      onStateChange: (state) => {
        broadcast(IPC.secureKeychainNoticeEvent, state);
        if (state === "prompting" && mainWindow && !mainWindow.isDestroyed()) {
          if (!mainWindow.isVisible() && !mainWindow.webContents.isLoading()) {
            showWindow();
          }
        }
      },
    });
    secrets = new SecureStore(
      path.join(app.getPath("userData"), "secure-store.json"),
      createElectronKeychainCipher(safeStorage),
      keychainNoticeGate,
    );
    shellEnv = await loginShellEnv().catch(() => {
      const env = { ...process.env };
      delete env.ELECTRON_RUN_AS_NODE;
      return env;
    });
    if (quitting) return;

    const bundledFrpc = resolveBundledFrpcPath({
      isPackaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      appRoot: app.getAppPath(),
    });
    if (bundledFrpc && !app.isPackaged && process.platform !== "win32") {
      try {
        if ((statSync(bundledFrpc).mode & 0o111) === 0) chmodSync(bundledFrpc, 0o755);
      } catch {
        // Ignore permission errors on read-only paths; packaged builds already ship with 0755.
      }
    }

    supervisor = new ConnectorSupervisor({
      entry: resolveConnectorEntry({
        isPackaged: app.isPackaged,
        resourcesPath: process.resourcesPath,
        appRoot: app.getAppPath(),
      }),
      execPath: process.execPath,
      dataDir: resolveConnectorDataDir(process.env, DESKTOP_CHANNEL),
      ...(DESKTOP_CHANNEL === "alpha" ? { extraServeArgs: ["--alpha"] } : {}),
      env: () => {
        const safeShellEnv = sanitizeCrossChannelEnv(shellEnv, DESKTOP_CHANNEL);
        const cliEntry = resolveConnectorCliEntry({
          isPackaged: app.isPackaged,
          resourcesPath: process.resourcesPath,
          appRoot: app.getAppPath(),
        });
        const bundledOrches = resolveBundledOrchesBinPath({
          isPackaged: app.isPackaged,
          resourcesPath: process.resourcesPath,
          appRoot: app.getAppPath(),
          env: safeShellEnv,
        });
        const bundledCodexBridge = resolveBundledCodexBridgeBinPath({
          isPackaged: app.isPackaged,
          resourcesPath: process.resourcesPath,
          appRoot: app.getAppPath(),
          env: safeShellEnv,
        });
        return {
          ...safeShellEnv,
          AA_CHANNEL: DESKTOP_CHANNEL,
          ...(DESKTOP_CHANNEL === "alpha" && !safeShellEnv.AA_LOCAL_MCP_PORT?.trim()
            ? { AA_LOCAL_MCP_PORT: String(CHANNEL_PROFILE.defaultLocalMcpPort) }
            : {}),
          ...(bundledFrpc && !safeShellEnv.AA_FRPC_BIN?.trim() ? { AA_FRPC_BIN: bundledFrpc } : {}),
          ...(bundledOrches && !safeShellEnv.AA_ORCHES_BIN?.trim() ? { AA_ORCHES_BIN: bundledOrches } : {}),
          ...(bundledCodexBridge && !safeShellEnv.AA_CODEX_BRIDGE_BIN?.trim()
            ? { AA_CODEX_BRIDGE_BIN: bundledCodexBridge }
            : {}),
          ...(!safeShellEnv.AA_CONNECTOR_CLI_ENTRY?.trim() ? { AA_CONNECTOR_CLI_ENTRY: cliEntry } : {}),
          ...(!safeShellEnv.AA_CONNECTOR_EXEC_PATH?.trim() ? { AA_CONNECTOR_EXEC_PATH: process.execPath } : {}),
          AA_CONNECTOR_USE_ELECTRON_NODE: "1",
        };
      },
      openExternal: (url) => safeOpenExternal(url),
      getDefaultServerUrl: () => effectiveControlUrl(),
      getServiceProxy: () => {
        const cur = settings.get();
        const plan = buildElectronProxyPlan(cur, { strict: false });
        return { mode: plan.mode, url: plan.url, no_proxy: plan.noProxy };
      },
      getHostUpdateState: () => (updates ? toDeviceRemoteUpdateState(updates.getState()) : null),
      onHostUpdateCommand: (cmd) => {
        if (!updates) return;
        if (cmd.action === "check") {
          void updates.check({ manual: true, silent: true });
        } else if (cmd.action === "start") {
          void updates.startRemoteUpdate();
        } else if (cmd.action === "cancel") {
          updates.cancel();
        } else if (cmd.action === "install") {
          void updates.install({ silent: true });
        }
      },
      onConflict: (conflict) => void handleConflictPrompt(conflict),
      onPairingApprovalNeeded: (pairing) => handlePairingApprovalNeeded(pairing),
      onPairingLockout: (ev) => handlePairingLockout(ev),
      onQuitRequested: () => void quitFlow.requestQuit({ confirm: false }),
    });

    powerMonitor.on("shutdown", () => {
      void quitFlow.handleSystemShutdown();
    });
    powerMonitor.on("resume", () => {
      supervisor?.checkTunnelFreshness();
      void updates?.checkNowIfOverdue();
      broadcast(IPC.systemResumeEvent, undefined);
    });

    sideBrowser = new SideBrowserManager({
      getWindow: () => mainWindow,
      openExternal: (url) => safeOpenExternal(url),
      tr,
      onEvent: (event) => broadcast(IPC.browserEvent, event),
      onFocusChange: () =>
        broadcast(IPC.notificationsWindowFocusEvent, isDesktopWindowFocused(mainWindow, sideBrowser)),
    });

    const buildInfo = INITIAL_BUILD_INFO;
    const autoUpdaterAdapter = app.isPackaged
      ? await createElectronAutoUpdaterAdapter().catch(() => null)
      : null;
    if (quitting) return;
    const currentSettings = settings.get();
    updates = new DesktopUpdateService({
      directory: path.join(app.getPath("userData"), "updates"),
      currentVersion: app.getVersion(),
      channel: DESKTOP_CHANNEL,
      serverVersion: buildInfo.serverVersion,
      defaultControlUrl: config.defaultControlUrl,
      platform: process.platform,
      arch: process.arch,
      isPackaged: app.isPackaged,
      config: config.updates,
      initialAutoDownload: currentSettings.updateAutoDownload,
      initialAllowPrerelease: currentSettings.updateAllowPrerelease,
      initialTrustedUpdateOrigins: currentSettings.trustedUpdateOrigins,
      onPersistPreferences: (prefs) => {
        settings.update({
          updateAutoDownload: prefs.autoDownload,
          updateAllowPrerelease: prefs.allowPrerelease,
        });
      },
      onPersistTrustedUpdateOrigins: (origins) => {
        settings.update({
          trustedUpdateOrigins: origins,
        });
      },
      fetcher: (input, init) => net.fetch(String(input), init),
      openInstaller: async (filePath) => {
        if (process.platform === "linux") await fsPromises.chmod(filePath, 0o700);
        const err = await shell.openPath(filePath);
        if (err) throw new Error(err);
      },
      beforeQuitAndInstall: async () => {
        quitting = true;
        keychainNoticeGate?.cancel();
        splashOverlay?.destroy();
        splashOverlay = null;
        sideBrowser?.disposeAll();
        flushBoundsSave(mainWindow);
        tray?.destroy();
        tray = null;
        if (!supervisorStopped && supervisor) {
          supervisorStopped = true;
          const stopPromise = supervisor.stopForQuit().catch(() => undefined);
          supervisorStopPromise = stopPromise;
          try {
            await stopPromise;
          } finally {
            if (supervisorStopPromise === stopPromise) {
              supervisorStopPromise = null;
            }
          }
        }
      },
      onQuitAndInstallFailed: async () => {
        if (quitFlow?.isQuitting) return;
        quitting = false;
        if (!tray || tray.isDestroyed()) createTray();
        if (supervisorStopPromise) {
          await supervisorStopPromise.catch(() => undefined);
        }
        if (supervisorStopped && supervisor && !quitting && !quitFlow?.isQuitting) {
          supervisorStopped = false;
          void supervisor.start().catch(() => undefined);
        }
      },
      autoUpdater: autoUpdaterAdapter,
      onState: (state: DesktopUpdateState) => {
        broadcast(IPC.updatesStateEvent, state);
        supervisor?.reportHostUpdateState(toDeviceRemoteUpdateState(state));
        refreshTray();
        const quantizedPct =
          state.status === "downloading" && state.progressPercent !== null
            ? Math.floor(state.progressPercent / 10) * 10
            : "";
        const menuSig = `${state.status}:${state.latestVersion ?? ""}:${state.mode}:${quantizedPct}`;
        if (menuSig !== lastMenuUpdateSignature) {
          lastMenuUpdateSignature = menuSig;
          createMenu();
        }
      },
    });

    installProtocol();
    installIpc();
    appRuntimeReady = true;
    createMenu();
    createTray();
    if (mainWindow && !mainWindow.isDestroyed()) {
      loadMainWindowApp(mainWindow);
    } else if (!startSilently) {
      if (process.platform === "darwin") {
        app.setActivationPolicy?.("regular");
        if (!app.isPackaged) {
          app.dock?.setIcon(appIconPath());
        }
      }
      mainWindow = createWindow();
    }
    void supervisor.start();
    updates.startBackgroundSchedule();
  });

  quitFlow = new QuitFlowController({
    platform: process.platform,
    isInstallingUpdate: () => updates?.getState().status === "installing",
    confirmQuit: async () => {
      const ownership = supervisor?.getState().ownership ?? "stopped";
      const options = buildQuitDialogContent(tr, ownership, APP_NAME);
      // A hidden window must not own a tray-triggered confirmation dialog.
      const result =
        mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()
          ? await dialog.showMessageBox(mainWindow, options)
          : await dialog.showMessageBox(options);
      return result.response === 1;
    },
    performShutdown: async () => {
      quitting = true;
      keychainNoticeGate?.cancel();
      activeNotifications.clear();
      if (updates?.getState().status !== "installing") {
        updates?.dispose();
      }
      tray?.destroy();
      tray = null;
      splashOverlay?.destroy();
      splashOverlay = null;
      sideBrowser?.disposeAll();
      cleanupTempPreviewDir();
      flushBoundsSave(mainWindow);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.destroy();
        mainWindow = null;
      }
      if (!supervisorStopped && supervisor) {
        supervisorStopped = true;
        await supervisor.stopForQuit().catch(() => undefined);
      }
    },
    quitApp: () => app.quit(),
  });

  app.on("activate", () => showWindow());
  app.on("window-all-closed", () => {
    // Stay resident in tray while Connector stays running.
  });
  app.on("before-quit", (event) => {
    if (quitFlow.shouldAllowImmediateQuit()) return;
    event.preventDefault();
    void quitFlow.handleBeforeQuit();
  });
}
