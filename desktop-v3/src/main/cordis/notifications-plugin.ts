/**
 * `DesktopNotificationsService` (`"notifications"`): Cordis v4 service managing native OS
 * notifications (`ActiveNotificationTracker`), Dock/App badge counts, SAS pairing notifications,
 * lockout alerts, and the local Connector lock/version conflict dialog.
 */

import { app, dialog, nativeImage, Notification } from "electron";

import { Context, Service } from "cordis";

import type {
  DesktopConflictInfo,
  LocalAdminPairing,
  LocalAdminPairingEvent,
} from "../../shared/bridge.js";
import {
  ActiveNotificationTracker,
  formatDockBadge,
  sanitizeNotificationPayload,
} from "../notifications.js";
import type { DesktopConnectorService, DesktopSettingsService } from "./core-services.js";
import type { DesktopBusService } from "./desktop-bus.js";
import type { DesktopWindowService } from "./window-service.js";

export interface DesktopNotificationsServiceConfig {
  readonly appName: string;
  readonly requestQuitWithoutConfirm: () => Promise<void>;
}

export class DesktopNotificationsService extends Service {
  static override readonly name = "notifications";
  static readonly inject = [
    "desktopBus",
    "desktopSettings",
    "connector",
    "desktopWindow",
  ] as const;

  private readonly _config: DesktopNotificationsServiceConfig;
  private readonly _bus: DesktopBusService;
  private readonly _settings: DesktopSettingsService;
  private readonly _connector: DesktopConnectorService;
  private readonly _window: DesktopWindowService;
  private readonly _activeNotifications = new ActiveNotificationTracker<Notification>(64);
  private _conflictDialogOpen = false;

  constructor(ctx: Context, config: DesktopNotificationsServiceConfig) {
    super(ctx, "notifications");
    this._config = config;
    this._bus = ctx.desktopBus;
    this._settings = ctx.desktopSettings;
    this._connector = ctx.connector;
    this._window = ctx.desktopWindow;
  }

  [Service.init]() {
    const unsubPairing = this._bus.on("connector:pairing_approval_needed", (pairing) => {
      this.handlePairingApprovalNeeded(pairing);
    });
    const unsubLockout = this._bus.on("connector:pairing_lockout", (event) => {
      this.handlePairingLockout(event);
    });
    const unsubConflict = this._bus.on("connector:conflict", (conflict) => {
      void this.handleConflictPrompt(conflict);
    });

    return () => {
      unsubPairing();
      unsubLockout();
      unsubConflict();
      this._activeNotifications.clear();
    };
  }

  clearActive(): void {
    this._activeNotifications.clear();
  }

  applyBadgeCount(count: number): void {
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

  showRendererNotification(rawPayload: unknown): boolean {
    const payload = sanitizeNotificationPayload(rawPayload);
    if (!payload || !Notification.isSupported()) return false;
    const activeNotifications = this._activeNotifications;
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
          : { icon: this._window.appIconPath() }),
    });
    activeNotifications.track(
      note,
      () => {
        this._window.showWindow(payload.route);
      },
      { tag: payload.tag },
    );
    note.show();

    const winUnfocused = !this._window.isFocused();
    if (winUnfocused) {
      const mainWindow = this._window.mainWindow;
      if (process.platform === "win32" && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.flashFrame(true);
      } else if (process.platform === "darwin" && payload.urgent) {
        app.dock?.bounce("informational");
      }
    }
    return true;
  }

  handlePairingApprovalNeeded(pairing: LocalAdminPairing): void {
    const tr = this._settings.tr;
    const needsNotification = !this._window.isFocused();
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
        title: `${this._config.appName} — ${tr("跨设备配对请求", "Cross-device pairing request")}`,
        body,
      });
      this._activeNotifications.track(note, () => this._window.showWindow());
      note.show();
    }
    this._window.showWindow();
  }

  handlePairingLockout(event: Extract<LocalAdminPairingEvent, { type: "lockout" }>): void {
    const tr = this._settings.tr;
    if (Notification.isSupported()) {
      const minutes = Math.max(1, Math.ceil((event.retry_after_seconds ?? 600) / 60));
      const note = new Notification({
        title: `${this._config.appName} — ${tr("配对安全锁定提醒", "Pairing security lockout")}`,
        body: tr(
          `连续检测到 ${event.failure_count ?? 5} 次配对失败，已自动暂停配对 ${minutes} 分钟以防暴力破解。`,
          `Paused pairing for ${minutes} min after ${event.failure_count ?? 5} failed pairing attempts.`,
        ),
      });
      this._activeNotifications.track(note, () => this._window.showWindow());
      note.show();
    }
  }

  async handleConflictPrompt(conflict: DesktopConflictInfo): Promise<void> {
    if (this._conflictDialogOpen) return;
    this._conflictDialogOpen = true;
    const tr = this._settings.tr;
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
        title: `${this._config.appName} — ${tr("本机 Connector 冲突", "Local Connector conflict")}`,
        message: conflict.message,
        detail: `${detail}\n\n${tr("数据目录", "Data directory")}: ${conflict.dataDir}`,
        buttons: [tr("停止旧进程并接管", "Stop old process & take over"), tr("退出", "Quit")],
        defaultId: 0,
        cancelId: 1,
      });
      if (result.response === 0) {
        await this._connector.supervisor.resolveConflict("replace");
      } else {
        await this._config.requestQuitWithoutConfirm();
      }
    } finally {
      this._conflictDialogOpen = false;
    }
  }
}

declare module "cordis" {
  interface Context {
    notifications: DesktopNotificationsService;
  }
}
