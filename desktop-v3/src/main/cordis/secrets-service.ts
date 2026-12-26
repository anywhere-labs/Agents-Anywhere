/**
 * `DesktopSecretsService` (`"desktopSecrets"`): Cordis v4 service wrapping OS Keychain
 * (`SecureStore` + `MacKeychainNoticeGate`), automatically publishing notice state onto
 * `desktopBus` and cancelling pending prompts on Fiber dispose.
 */

import { app, dialog, safeStorage } from "electron";
import * as path from "node:path";

import { Context, Service } from "cordis";

import { MacKeychainNoticeGate } from "../keychain-notice.js";
import { createElectronKeychainCipher, SecureStore } from "../secure-store.js";
import type { DesktopSettingsService } from "./core-services.js";
import type { DesktopBusService } from "./desktop-bus.js";
import type { DesktopWindowService } from "./window-service.js";

export interface DesktopSecretsServiceConfig {
  readonly appName: string;
}

export class DesktopSecretsService extends Service {
  static override readonly name = "desktopSecrets";
  static readonly inject = ["desktopBus", "desktopSettings", "desktopWindow"] as const;

  readonly noticeGate: MacKeychainNoticeGate;
  readonly store: SecureStore;

  constructor(ctx: Context, config: DesktopSecretsServiceConfig) {
    super(ctx, "desktopSecrets");
    const bus: DesktopBusService = ctx.desktopBus;
    const settings: DesktopSettingsService = ctx.desktopSettings;
    const windowSvc: DesktopWindowService = ctx.desktopWindow;

    this.noticeGate = new MacKeychainNoticeGate({
      platform: process.platform,
      isPersistedAcknowledged: () => settings.get().keychainNoticeAcknowledged === true,
      persistAcknowledged: () => {
        try {
          settings.store.update({ keychainNoticeAcknowledged: true });
        } catch {
          // Non-fatal if settings disk write fails transiently.
        }
      },
      canPromptRenderer: () => windowSvc.canPromptRenderer(),
      showNativeFallback: async () => {
        await dialog.showMessageBox({
          type: "info",
          title: `${config.appName} — ${settings.tr("访问系统加密钥匙链", "Access macOS Keychain")}`,
          message: settings.tr(
            "我们为了保护你的凭证安全，将把你的密钥存储在系统的加密钥匙链中。请始终允许我们访问您的钥匙链。",
            "To protect your credentials, we store your keys in the macOS encrypted Keychain. Please always allow access to your Keychain.",
          ),
          detail: settings.tr(
            "在接下来的系统弹窗中，建议点击「始终允许」，避免每次启动重复确认。",
            'Choose "Always Allow" in the upcoming macOS prompt so you will not be asked on every launch.',
          ),
          buttons: [settings.tr("知道了，继续", "Got it, continue")],
          defaultId: 0,
        });
      },
      onStateChange: (state) => {
        bus.emit("keychain-notice:state", state);
        const mainWindow = windowSvc.mainWindow;
        if (state === "prompting" && mainWindow && !mainWindow.isDestroyed()) {
          if (!mainWindow.isVisible() && !mainWindow.webContents.isLoading()) {
            windowSvc.showWindow();
          }
        }
      },
    });

    this.store = new SecureStore(
      path.join(app.getPath("userData"), "secure-store.json"),
      createElectronKeychainCipher(safeStorage),
      this.noticeGate,
    );
  }

  [Service.init]() {
    return () => {
      this.noticeGate.cancel();
    };
  }
}

declare module "cordis" {
  interface Context {
    desktopSecrets: DesktopSecretsService;
  }
}
