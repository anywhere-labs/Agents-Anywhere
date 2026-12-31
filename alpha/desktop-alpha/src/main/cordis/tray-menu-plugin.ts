/**
 * `DesktopTrayAndMenuService` (`"trayMenu"`): Cordis v4 service owning the OS Tray and
 * Application Menu, reactively refreshing on `connector:state`, `update:state`,
 * `settings:changed`, and `theme:changed` events from `desktopBus`.
 */

import {
  app,
  dialog,
  Menu,
  nativeImage,
  nativeTheme,
  shell,
  Tray,
  type MenuItemConstructorOptions,
} from "electron";

import { Context, Service } from "cordis";

import type { DesktopStateSnapshot } from "../../shared/bridge.js";
import type { DesktopChannel } from "../channel.js";
import { startupMenu } from "../agent-startup.js";
import { resolveNativeMenuIcon } from "../menu-icons.js";
import {
  resolveConnectorDataDir,
  resolveConnectorLogsDir,
  resolveTrayIconPath,
} from "../paths.js";
import type {
  DesktopConnectorService,
  DesktopSettingsService,
  DesktopUpdatesService,
} from "./core-services.js";
import type { DesktopBusService } from "./desktop-bus.js";
import type { DesktopWindowService } from "./window-service.js";

export interface DesktopTrayAndMenuServiceConfig {
  readonly appName: string;
  readonly channel: DesktopChannel;
  readonly requestQuit: (opts: { confirm: boolean }) => Promise<void>;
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

export class DesktopTrayAndMenuService extends Service {
  static override readonly name = "trayMenu";
  static readonly inject = [
    "desktopBus",
    "desktopSettings",
    "connector",
    "updates",
    "desktopWindow",
  ] as const;

  private readonly _config: DesktopTrayAndMenuServiceConfig;
  private readonly _bus: DesktopBusService;
  private readonly _settings: DesktopSettingsService;
  private readonly _connector: DesktopConnectorService;
  private readonly _updates: DesktopUpdatesService;
  private readonly _window: DesktopWindowService;

  private _tray: Tray | null = null;
  private _lastTraySignature = "";
  private _lastMenuUpdateSignature = "";

  constructor(ctx: Context, config: DesktopTrayAndMenuServiceConfig) {
    super(ctx, "trayMenu");
    this._config = config;
    this._bus = ctx.desktopBus;
    this._settings = ctx.desktopSettings;
    this._connector = ctx.connector;
    this._updates = ctx.updates;
    this._window = ctx.desktopWindow;
  }

  [Service.init]() {
    this.createMenu();
    this.createTray();

    const unsubConnector = this._bus.on("connector:state", (state) => {
      this.refreshTray(state);
    });
    const unsubUpdates = this._bus.on("update:state", (state) => {
      this.refreshTray();
      const quantizedPct =
        state.status === "downloading" && state.progressPercent !== null
          ? Math.floor(state.progressPercent / 10) * 10
          : "";
      const menuSig = `${state.status}:${state.latestVersion ?? ""}:${state.mode}:${quantizedPct}`;
      if (menuSig !== this._lastMenuUpdateSignature) {
        this._lastMenuUpdateSignature = menuSig;
        this.createMenu();
      }
    });
    const unsubSettings = this._bus.on("settings:changed", ({ prev, next }) => {
      if (
        next.locale !== prev.locale ||
        Boolean(next.allowDevTools) !== Boolean(prev.allowDevTools)
      ) {
        this.createMenu();
        this.refreshTray(undefined, true);
      }
    });
    const unsubTheme = this._bus.on("theme:changed", () => {
      this.refreshTrayIcon();
      this.refreshTray(undefined, true);
    });

    return () => {
      unsubConnector();
      unsubUpdates();
      unsubSettings();
      unsubTheme();
      this.destroyTray();
    };
  }

  private _ownershipLabel(state: DesktopStateSnapshot): string {
    const tr = this._settings.tr;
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

  private _updateMenuItem(opts?: { withIcon?: boolean }): MenuItemConstructorOptions {
    const tr = this._settings.tr;
    const updates = this._updates.service;
    const u = updates.getState();
    const icon = (name: Parameters<typeof resolveNativeMenuIcon>[0]) =>
      opts?.withIcon ? trayMenuIcon(name) : {};

    if (u.status === "ready" && u.latestVersion) {
      return {
        ...icon("download"),
        label:
          u.mode === "auto"
            ? tr(`重启以更新至 v${u.latestVersion}…`, `Restart to Update to v${u.latestVersion}…`)
            : tr(`打开 v${u.latestVersion} 安装包…`, `Open v${u.latestVersion} Installer…`),
        click: () => {
          void updates.install();
        },
      };
    }
    if (u.status === "downloading") {
      const pct = u.progressPercent !== null ? ` (${u.progressPercent}%)` : "";
      return {
        ...icon("download"),
        label: tr(`正在下载更新${pct}…`, `Downloading Update${pct}…`),
        click: () => {
          this._window.showWindow();
          updates.openDialog();
        },
      };
    }
    if (u.status === "available" && u.latestVersion) {
      return {
        ...icon("download"),
        label: tr(`发现新版本 v${u.latestVersion}…`, `Update Available (v${u.latestVersion})…`),
        click: () => {
          this._window.showWindow();
          updates.openDialog();
        },
      };
    }
    return {
      ...icon("refresh"),
      label: tr("检查更新…", "Check for Updates…"),
      click: () => {
        this._window.showWindow();
        void updates.check({ manual: true }).then((next) => {
          if (next.status === "available" || next.status === "ready" || next.status === "error") {
            updates.openDialog();
            return;
          }
          if (next.status === "upToDate") {
            const boxOpts = {
              type: "info" as const,
              title: tr("检查更新", "Check for Updates"),
              message: tr("已是最新版本", "You’re Up to Date"),
              detail: tr(
                `${this._config.appName} v${next.currentVersion} 已是当前最新版本。`,
                `${this._config.appName} v${next.currentVersion} is currently the newest version available.`,
              ),
              buttons: [tr("好", "OK")],
            };
            const mainWindow = this._window.mainWindow;
            if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) {
              void dialog.showMessageBox(mainWindow, boxOpts);
            } else {
              void dialog.showMessageBox(boxOpts);
            }
          }
        });
      },
    };
  }

  refreshTray(state?: DesktopStateSnapshot, force = false): void {
    if (!this._tray || this._tray.isDestroyed()) return;
    const settings = this._settings;
    const tr = settings.tr;
    const supervisor = this._connector.supervisor;
    const s = state ?? supervisor.getState();
    const u = this._updates.service.getState();
    const allowDevTools = Boolean(settings.get().allowDevTools);
    const sysDark = systemDarkMode();
    const signature = JSON.stringify([
      settings.locale(),
      sysDark,
      allowDevTools,
      s.ownership,
      s.status?.online ?? false,
      s.status?.mode ?? null,
      s.localConnection?.routerUrl ?? null,
      s.pendingPairings.length,
      s.dataDir,
      u.status,
      u.latestVersion ?? null,
      u.mode,
      u.status === "downloading" && u.progressPercent !== null
        ? Math.floor(u.progressPercent / 10) * 10
        : null,
    ]);
    if (!force && signature === this._lastTraySignature) return;
    this._lastTraySignature = signature;

    const active =
      s.ownership === "managed" || s.ownership === "attached" || s.ownership === "starting";
    this._tray.setToolTip(`${this._config.appName} — ${this._ownershipLabel(s)}`);
    this._tray.setContextMenu(
      Menu.buildFromTemplate([
        {
          ...trayMenuIcon("laptop"),
          label: tr(`打开 ${this._config.appName}`, `Open ${this._config.appName}`),
          click: () => this._window.showWindow(),
        },
        this._updateMenuItem({ withIcon: true }),
        ...(process.platform === "win32" ? [startupMenu(
          app.getPath("userData"), tr, () => this.refreshTray(undefined, true),
          () => dialog.showErrorBox(this._config.appName,
            tr("无法保存助手启动方式，请检查设置文件。", "Could not save agent startup settings. Check the settings file.")),
        )] : []),
        { type: "separator" },
        {
          ...trayMenuIcon(active ? "check-circle" : "info", { enabled: false }),
          label: this._ownershipLabel(s),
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
                label: tr(
                  `待审批配对：${s.pendingPairings.length} 个`,
                  `Pending pairings: ${s.pendingPairings.length}`,
                ),
                click: () => this._window.showWindow(),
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
                click: () => this._window.openMainWindowDevTools(),
              },
            ]
          : []),
        { type: "separator" },
        {
          ...trayMenuIcon("power"),
          label: tr(`退出 ${this._config.appName}`, `Quit ${this._config.appName}`),
          click: () => void this._config.requestQuit({ confirm: true }),
        },
      ]),
    );
  }

  private _buildTrayIconImage(): Electron.NativeImage {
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

  refreshTrayIcon(): void {
    if (!this._tray || this._tray.isDestroyed()) return;
    this._tray.setImage(this._buildTrayIconImage());
  }

  createTray(): void {
    if (this._tray && !this._tray.isDestroyed()) return;
    this._tray = new Tray(this._buildTrayIconImage());
    this._tray.on("click", () => {
      if (process.platform !== "darwin") this._window.showWindow();
    });
    this.refreshTray(undefined, true);
  }

  ensureTray(): void {
    if (!this._tray || this._tray.isDestroyed()) {
      this.createTray();
    }
  }

  destroyTray(): void {
    if (this._tray) {
      if (!this._tray.isDestroyed()) this._tray.destroy();
      this._tray = null;
    }
    this._lastTraySignature = "";
  }

  createMenu(): void {
    const settings = this._settings;
    const tr = settings.tr;
    const isMac = process.platform === "darwin";
    const dataDir = resolveConnectorDataDir(process.env, this._config.channel);
    const template: MenuItemConstructorOptions[] = [
      ...(isMac
        ? [
            {
              label: this._config.appName,
              submenu: [
                { role: "about" },
                this._updateMenuItem(),
                { type: "separator" },
                {
                  label: tr("设置…", "Settings…"),
                  accelerator: "Cmd+,",
                  click: () => this._window.openSettingsInWindow(),
                },
                { type: "separator" },
                { role: "hide" },
                { role: "hideOthers" },
                { role: "unhide" },
                { type: "separator" },
                {
                  label: tr(`退出 ${this._config.appName}`, `Quit ${this._config.appName}`),
                  accelerator: "Cmd+Q",
                  click: () => void this._config.requestQuit({ confirm: true }),
                },
              ],
            } satisfies MenuItemConstructorOptions,
          ]
        : []),
      {
        label: tr("文件", "File"),
        submenu: [
          {
            label: tr("关闭窗口", "Close Window"),
            accelerator: "CmdOrCtrl+W",
            click: () => this._window.mainWindow?.close(),
          },
          ...(isMac
            ? []
            : [
                { type: "separator" as const },
                {
                  label: tr("退出", "Quit"),
                  click: () => void this._config.requestQuit({ confirm: true }),
                },
              ]),
        ],
      },
      { role: "editMenu" },
      {
        label: tr("视图", "View"),
        submenu: [
          { role: "reload" },
          { role: "forceReload" },
          ...(!app.isPackaged ||
          process.env.AA_DEBUG === "1" ||
          Boolean(settings.get().allowDevTools)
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
          {
            label: tr("打开日志目录", "Open Logs Folder"),
            click: () => void shell.openPath(resolveConnectorLogsDir(dataDir)),
          },
          {
            label: tr("打开 Connector 数据目录", "Open Connector Data Folder"),
            click: () => void shell.openPath(dataDir),
          },
        ],
      },
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  }
}

declare module "cordis" {
  interface Context {
    trayMenu: DesktopTrayAndMenuService;
  }
}
