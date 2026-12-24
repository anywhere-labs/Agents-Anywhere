/**
 * `DesktopWindowService` (`"desktopWindow"`): Cordis v4 service owning the main BrowserWindow,
 * cold-start Wordmark Splash, embedded SideBrowserManager, persisted bounds debounce timer,
 * deep-link queue, theme/backdrop synchronization, and renderer event broadcasting.
 */

import { app, BrowserWindow, nativeTheme, screen, shell } from "electron";
import * as os from "node:os";

import {
  IPC,
  type DesktopThemeMode,
  type DesktopWindowBounds,
} from "../../shared/bridge.js";
import { APP_ORIGIN, isAppUrl } from "../app-protocol.js";
import type { DesktopChannel } from "../channel.js";
import { popupDefaultWebContextMenu } from "../context-menu.js";
import { deepLinkRoute } from "../deep-link.js";
import { isDesktopWindowFocused } from "../notifications.js";
import { resolveIconPath } from "../paths.js";
import { SideBrowserManager } from "../side-browser.js";
import { SplashOverlayController } from "../splash-overlay.js";
import { captureWindowBounds, clampBoundsToWorkAreas } from "../window-bounds.js";
import { applyWindowBackdrop, resolveWindowBackdrop } from "../window-chrome.js";
import { lockWindowZoom } from "../window-zoom.js";
import { Context, Service } from "cordis";
import type { DesktopSettingsService } from "./core-services.js";
import type { DesktopBusService } from "./desktop-bus.js";

export function appUrl(route = "/"): string {
  return `${APP_ORIGIN}${route.startsWith("/") ? route : `/${route}`}`;
}

export function safeOpenExternal(raw: string): Promise<void> {
  if (!/^https?:\/\//iu.test(raw)) {
    throw new Error("only http(s) links can be opened");
  }
  return shell.openExternal(raw);
}

export interface DesktopWindowServiceConfig {
  readonly appName: string;
  readonly channel: DesktopChannel;
  readonly deepLinkScheme: string;
  readonly preloadPath: string;
  readonly initialPendingDeepLinks?: readonly string[];
  readonly isQuitting: () => boolean;
  readonly onCancelKeychainNotice?: () => void;
}

export class DesktopWindowService extends Service {
  static override readonly name = "desktopWindow";
  static readonly inject = ["desktopBus", "desktopSettings"] as const;

  private readonly _config: DesktopWindowServiceConfig;
  private readonly _bus: DesktopBusService;
  private readonly _settings: DesktopSettingsService;

  private _mainWindow: BrowserWindow | null = null;
  private _splashOverlay: SplashOverlayController | null = null;
  private _sideBrowser: SideBrowserManager;
  private _appRuntimeReady = false;
  private _mainWindowAppLoaded = false;
  private _rendererReadyForDeepLinks = false;
  private _boundsSaveTimer: NodeJS.Timeout | null = null;
  private readonly _pendingDeepLinks: string[];

  constructor(ctx: Context, config: DesktopWindowServiceConfig) {
    super(ctx, "desktopWindow");
    this._config = config;
    this._bus = ctx.desktopBus;
    this._settings = ctx.desktopSettings;
    this._pendingDeepLinks = [...(config.initialPendingDeepLinks ?? [])];

    this._sideBrowser = new SideBrowserManager({
      getWindow: () => this._mainWindow,
      openExternal: (url) => safeOpenExternal(url),
      tr: this._settings.tr,
      onEvent: (event) => this.broadcast(IPC.browserEvent, event),
      onFocusChange: () => {
        this._bus.emit("window:focus", this.isFocused());
      },
    });
  }

  [Service.init]() {
    const onNativeThemeUpdated = () => {
      this.syncWindowChromeTheme();
      this._bus.emit("theme:changed");
    };
    nativeTheme.on("updated", onNativeThemeUpdated);

    const unsubSettings = this._bus.on("settings:changed", ({ prev, next }) => {
      if (next.theme !== prev.theme) {
        this.applyTheme(next.theme);
      } else if (
        Boolean(next.sidebarTranslucency !== false) !== Boolean(prev.sidebarTranslucency !== false) ||
        (next.sidebarTranslucencyMaterial ?? "mica") !== (prev.sidebarTranslucencyMaterial ?? "mica")
      ) {
        this.syncWindowChromeTheme();
      }
      if (
        Boolean(prev.allowDevTools) &&
        !next.allowDevTools &&
        app.isPackaged &&
        process.env.AA_DEBUG !== "1" &&
        this._mainWindow &&
        !this._mainWindow.isDestroyed() &&
        this._mainWindow.webContents.isDevToolsOpened()
      ) {
        this._mainWindow.webContents.closeDevTools();
      }
    });

    return () => {
      unsubSettings();
      nativeTheme.off("updated", onNativeThemeUpdated);
      this.clearBoundsSaveTimer();
      this._splashOverlay?.destroy();
      this._splashOverlay = null;
      this._sideBrowser.disposeAll();
    };
  }

  get mainWindow(): BrowserWindow | null {
    return this._mainWindow;
  }

  get sideBrowser(): SideBrowserManager {
    return this._sideBrowser;
  }

  get hasPendingDeepLinks(): boolean {
    return this._pendingDeepLinks.length > 0;
  }

  peekPendingDeepLink(): string | null {
    return this._pendingDeepLinks[0] ?? null;
  }

  clearPendingDeepLinks(): void {
    this._pendingDeepLinks.length = 0;
  }

  appIconPath(): string {
    return resolveIconPath(app.getAppPath(), {
      isPackaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
    });
  }

  isFocused(): boolean {
    const mainWindow = this._mainWindow;
    const sideBrowser = this._sideBrowser;
    return isDesktopWindowFocused(mainWindow, sideBrowser);
  }

  canPromptRenderer(): boolean {
    return Boolean(
      this._mainWindow &&
        !this._mainWindow.isDestroyed() &&
        isAppUrl(this._mainWindow.webContents.getURL()),
    );
  }

  broadcast(channel: string, payload?: unknown): void {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(channel, payload);
    }
  }

  resolvedWindowBackdrop() {
    const stored = this._settings.get();
    return resolveWindowBackdrop({
      platform: process.platform,
      osRelease: os.release(),
      isDark: nativeTheme.shouldUseDarkColors,
      sidebarTranslucency: stored?.sidebarTranslucency !== false,
      sidebarTranslucencyMaterial: stored?.sidebarTranslucencyMaterial ?? "mica",
    });
  }

  applyTheme(themeMode?: DesktopThemeMode): void {
    const mode = themeMode ?? this._settings.get().theme ?? "dark";
    nativeTheme.themeSource = mode;
    this.syncWindowChromeTheme();
  }

  syncWindowChromeTheme(): void {
    const backdrop = this.resolvedWindowBackdrop();
    for (const win of BrowserWindow.getAllWindows()) {
      if (win.isDestroyed()) continue;
      applyWindowBackdrop(win, process.platform, backdrop);
    }
  }

  private _clampBoundsToScreen(bounds?: DesktopWindowBounds): {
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

  private _saveWindowBoundsNow(win: BrowserWindow | null | undefined): void {
    const prev = this._settings.get().windowBounds;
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
      this._settings.store.update({ windowBounds: captured });
    } catch {
      // Ignore transient disk write errors
    }
  }

  clearBoundsSaveTimer(): void {
    if (this._boundsSaveTimer) {
      clearTimeout(this._boundsSaveTimer);
      this._boundsSaveTimer = null;
    }
  }

  flushBoundsSave(win: BrowserWindow | null | undefined = this._mainWindow): void {
    this.clearBoundsSaveTimer();
    this._saveWindowBoundsNow(win);
  }

  private _scheduleBoundsSave(win: BrowserWindow): void {
    if (this._config.isQuitting()) return;
    this.clearBoundsSaveTimer();
    this._boundsSaveTimer = setTimeout(() => {
      this._boundsSaveTimer = null;
      if (this._config.isQuitting()) return;
      this._saveWindowBoundsNow(win);
    }, 300);
  }

  markRuntimeReady(): void {
    this._appRuntimeReady = true;
  }

  loadMainWindowApp(win: BrowserWindow | null = this._mainWindow): void {
    if (!win || this._mainWindowAppLoaded || win.isDestroyed()) return;
    this._mainWindowAppLoaded = true;
    const initialRoute = this._pendingDeepLinks.length > 0 ? this._pendingDeepLinks.shift()! : "/";
    void win.loadURL(appUrl(initialRoute));
  }

  createWindow(options?: { deferAppLoad?: boolean }): BrowserWindow {
    const backdrop = this.resolvedWindowBackdrop();
    const initialBounds = this._clampBoundsToScreen(this._settings.get().windowBounds);
    const isMac = process.platform === "darwin";
    const isWin = process.platform === "win32";
    this._rendererReadyForDeepLinks = false;
    this._mainWindowAppLoaded = false;

    const win = new BrowserWindow({
      width: initialBounds.width,
      height: initialBounds.height,
      ...(initialBounds.x !== undefined ? { x: initialBounds.x } : {}),
      ...(initialBounds.y !== undefined ? { y: initialBounds.y } : {}),
      minWidth: 900,
      minHeight: 600,
      title: this._config.appName,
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
              icon: this.appIconPath(),
            }
          : {
              icon: this.appIconPath(),
            }),
      webPreferences: {
        preload: this._config.preloadPath,
        additionalArguments: [
          `--aa-channel=${this._config.channel}`,
          `--aa-app-name=${this._config.appName}`,
          `--aa-deep-link-scheme=${this._config.deepLinkScheme}`,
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
      if (revealed || win.isDestroyed() || this._config.isQuitting()) return;
      revealed = true;
      if (initialBounds.maximized) win.maximize();
      win.show();
      this._splashOverlay?.syncBounds();
    };

    this._splashOverlay?.destroy();
    this._splashOverlay = new SplashOverlayController(
      win,
      nativeTheme.shouldUseDarkColors,
      revealWindowOnce,
      this._config.appName,
    );
    win.once("ready-to-show", revealWindowOnce);

    win.on("resize", () => this._scheduleBoundsSave(win));
    win.on("move", () => this._scheduleBoundsSave(win));
    win.on("maximize", () => this._saveWindowBoundsNow(win));
    win.on("unmaximize", () => this._saveWindowBoundsNow(win));
    const emitWindowFocus = () => {
      this._bus.emit("window:focus", this.isFocused());
    };
    win.on("focus", () => {
      if (process.platform === "win32" && !win.isDestroyed()) {
        win.flashFrame(false);
      }
      emitWindowFocus();
    });
    win.on("blur", emitWindowFocus);
    win.on("show", emitWindowFocus);
    win.on("hide", emitWindowFocus);
    win.on("minimize", emitWindowFocus);
    win.on("restore", emitWindowFocus);

    win.on("close", (event) => {
      this.flushBoundsSave(win);
      if (this._config.isQuitting()) return;
      // Keep Connector running in the background (tray); closing only hides the window.
      // On macOS, keep the Dock icon visible so Cmd+Tab & Dock click restore the window naturally.
      event.preventDefault();
      this._sideBrowser.hideAll();
      win.hide();
    });
    win.on("closed", () => {
      this._splashOverlay?.destroy();
      this._splashOverlay = null;
      this._sideBrowser.disposeAll();
      this._config.onCancelKeychainNotice?.();
      if (this._mainWindow === win) {
        this._mainWindow = null;
        this._rendererReadyForDeepLinks = false;
        this._mainWindowAppLoaded = false;
      }
    });
    win.webContents.on("did-start-navigation", (_event, _url, isInPlace, isMainFrame) => {
      if (isMainFrame && !isInPlace) {
        if (this._mainWindow === win) {
          this._rendererReadyForDeepLinks = false;
        }
        this._config.onCancelKeychainNotice?.();
        this._sideBrowser.disposeAll();
      }
    });
    win.webContents.on("did-finish-load", () => {
      if (this._mainWindow === win && this._splashOverlay?.active) {
        if (!isAppUrl(win.webContents.getURL())) {
          this._splashOverlay.dismiss();
        } else {
          // Fallback if a static error/fallback page loads without invoking `IPC.deepLinkConsumePending`.
          setTimeout(() => {
            if (this._mainWindow === win && this._splashOverlay?.active) {
              this._splashOverlay.dismiss();
            }
          }, 900);
        }
      }
      if (
        this._mainWindow === win &&
        this._rendererReadyForDeepLinks &&
        this._pendingDeepLinks.length > 0 &&
        isAppUrl(win.webContents.getURL())
      ) {
        const latest = this._pendingDeepLinks.splice(0, this._pendingDeepLinks.length).at(-1);
        if (latest) {
          win.webContents.send(IPC.deepLinkEvent, latest);
        }
      }
    });
    win.webContents.on("did-fail-load", () => {
      if (this._mainWindow === win) {
        this._splashOverlay?.dismiss();
      }
    });
    win.webContents.on("render-process-gone", () => {
      if (this._mainWindow === win) {
        this._rendererReadyForDeepLinks = false;
        this._splashOverlay?.destroy();
        this._splashOverlay = null;
      }
      this._config.onCancelKeychainNotice?.();
      this._sideBrowser.disposeAll();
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
        tr: this._settings.tr,
        openExternal: (url) => safeOpenExternal(url),
      });
    });

    this._mainWindow = win;
    if (!options?.deferAppLoad) {
      this.loadMainWindowApp(win);
    }
    return win;
  }

  /** Presents the window immediately during interactive cold start before slow startup work completes. */
  showInitialSplashWindow(): void {
    if (process.platform === "darwin") {
      app.setActivationPolicy?.("regular");
      if (!app.isPackaged) {
        app.dock?.setIcon(this.appIconPath());
      }
    }
    this.createWindow({ deferAppLoad: true });
  }

  /** Completes cold-start navigation once protocol & IPC plugins are mounted. */
  finishColdStartLaunch(startSilently: boolean): void {
    this.markRuntimeReady();
    if (this._mainWindow && !this._mainWindow.isDestroyed()) {
      this.loadMainWindowApp(this._mainWindow);
    } else if (!startSilently) {
      if (process.platform === "darwin") {
        app.setActivationPolicy?.("regular");
        if (!app.isPackaged) {
          app.dock?.setIcon(this.appIconPath());
        }
      }
      this.createWindow();
    }
  }

  showWindow(route?: string): void {
    if (process.platform === "darwin") {
      app.setActivationPolicy?.("regular");
      // In packaged macOS builds, let the native bundle icon (`Assets.car` / `icon.icns`)
      // drive the Dock so Liquid Glass, Dark, Tinted, and Clear appearances work natively.
      if (!app.isPackaged) {
        app.dock?.setIcon(this.appIconPath());
      }
      void app.dock?.show();
    }
    if (!this._mainWindow || this._mainWindow.isDestroyed()) {
      if (route) this._pendingDeepLinks.push(route);
      this.createWindow({ deferAppLoad: !this._appRuntimeReady });
      return;
    }
    if (this._mainWindow.isMinimized()) this._mainWindow.restore();
    this._mainWindow.show();
    this._mainWindow.focus();
    if (process.platform === "darwin") {
      app.focus({ steal: true });
    }
    if (route) {
      if (!this._appRuntimeReady) {
        this._pendingDeepLinks.push(route);
      } else if (!this._mainWindow.webContents.getURL().startsWith(APP_ORIGIN)) {
        void this._mainWindow.loadURL(appUrl(route));
      } else if (
        this._rendererReadyForDeepLinks &&
        !this._mainWindow.webContents.isLoadingMainFrame()
      ) {
        this._mainWindow.webContents.send(IPC.deepLinkEvent, route);
      } else {
        this._pendingDeepLinks.push(route);
      }
    }
  }

  openDeepLink(raw: string): void {
    const route = deepLinkRoute(raw, this._config.deepLinkScheme);
    if (route) this.showWindow(route);
  }

  consumePendingDeepLinks(): string[] {
    this._rendererReadyForDeepLinks = true;
    // Allow one hydrated frame to paint before smoothly cross-fading the cold-start Wordmark Splash away.
    this._splashOverlay?.dismiss(40);
    return this._pendingDeepLinks.splice(0, this._pendingDeepLinks.length);
  }

  openMainWindowDevTools(): void {
    this.showWindow();
    const win = this._mainWindow;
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

  openSettingsInWindow(): void {
    this.showWindow();
    if (
      this._mainWindow &&
      !this._mainWindow.isDestroyed() &&
      this._rendererReadyForDeepLinks &&
      !this._mainWindow.webContents.isLoadingMainFrame()
    ) {
      this._mainWindow.webContents.send(IPC.openSettingsEvent);
    } else {
      this._pendingDeepLinks.push("/settings");
    }
  }

  reloadFreshAfterFactoryReset(): void {
    if (this._mainWindow && !this._mainWindow.isDestroyed()) {
      this._mainWindow.webContents.navigationHistory.clear();
      // Schedule reload right after IPC resolves so the renderer receives 100% completion cleanly.
      setTimeout(() => {
        if (this._mainWindow && !this._mainWindow.isDestroyed()) {
          void this._mainWindow.loadURL(appUrl("/"));
        }
      }, 150);
    }
  }

  prepareForUpdateInstall(): void {
    this._splashOverlay?.destroy();
    this._splashOverlay = null;
    this._sideBrowser.disposeAll();
    this.flushBoundsSave();
  }

  destroyForQuit(): void {
    this._splashOverlay?.destroy();
    this._splashOverlay = null;
    this._sideBrowser.disposeAll();
    this.flushBoundsSave();
    if (this._mainWindow && !this._mainWindow.isDestroyed()) {
      this._mainWindow.destroy();
      this._mainWindow = null;
    }
  }
}

declare module "cordis" {
  interface Context {
    desktopWindow: DesktopWindowService;
  }
}
