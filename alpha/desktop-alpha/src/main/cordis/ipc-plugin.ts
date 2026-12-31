/**
 * `DesktopIpcPlugin`: Cordis v4 plugin wiring all `app://aa/` sender-verified `ipcMain.handle`
 * channels and `desktopBus` -> BrowserWindow renderer broadcasts.
 *
 * Every registered IPC handler and bus subscription is bound to the plugin Fiber via `ctx.effect`
 * and automatically cleaned up on unload.
 */

import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  session,
  shell,
  type IpcMainInvokeEvent,
} from "electron";
import fsPromises from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import type { Context } from "cordis";

import {
  IPC,
  type ConflictAction,
  type DesktopFileActionResult,
  type DesktopFileStat,
  type DesktopOpenWithApp,
  type DesktopSettings,
  type DesktopUpdatePreferences,
  type DeviceMode,
  type FactoryResetBackupPayload,
  type FactoryResetExportResult,
  type FactoryResetProgressEvent,
  type FactoryResetResult,
  type NativeContextMenuPosition,
  type SideBrowserLayoutSync,
} from "../../shared/bridge.js";
import { isAppUrl } from "../app-protocol.js";
import type { DesktopChannel, DesktopChannelProfile } from "../channel.js";
import {
  desktopOrchesReady,
  getDesktopCliStatus,
  installDesktopCli,
  installDesktopCliSkill,
  uninstallDesktopCli,
  type CliInstallerOptions,
} from "../cli-installer.js";
import { popupNativeContextMenu } from "../context-menu.js";
import { executeFactoryReset, sanitizeBackupPayload } from "../factory-reset.js";
import {
  listLocalOpenWithApps,
  openLocalPath,
  openLocalPathWithApp,
  openTempPreviewBytes,
  showLocalPathInFolder,
  type LocalFileHostDeps,
} from "../file-open.js";
import { buildElectronProxyPlan } from "../network-proxy.js";
import { sanitizeNotificationCount } from "../notifications.js";
import {
  resolveBundledNodeBinPath,
  resolveBundledOrchesBinPath,
  resolveBundledOrchesEntryPath,
  resolveConnectorCliEntry,
} from "../paths.js";
import { profileWarning, profileWriteNotice } from "../profile-write.js";
import { SIDE_BROWSER_PARTITION } from "../side-browser-utils.js";
import { applyOsLoginItem, readOsLoginItemState } from "../startup-launch.js";
import { supportsNativeSidebarTranslucency } from "../window-chrome.js";
import { safeOpenExternal } from "./window-service.js";

export interface DesktopIpcPluginConfig {
  readonly channel: DesktopChannel;
  readonly channelProfile: DesktopChannelProfile;
  readonly getShellEnv: () => NodeJS.ProcessEnv;
  readonly serviceProxySessions: () => Electron.Session[];
}

function isTrustedSender(event: IpcMainInvokeEvent): boolean {
  return isAppUrl(event.senderFrame?.url ?? "");
}

export function DesktopIpcPlugin(ctx: Context, config: DesktopIpcPluginConfig): void {
  const bus = ctx.desktopBus;
  const settings = ctx.desktopSettings;
  const networkPolicy = ctx.networkPolicy;
  const secrets = ctx.desktopSecrets;
  const connector = ctx.connector;
  const supervisor = connector.supervisor;
  const updates = ctx.updates.service;
  const windowSvc = ctx.desktopWindow;
  const notifications = ctx.notifications;
  const trayMenu = ctx.trayMenu;
  const sideBrowser = windowSvc.sideBrowser;

  let factoryResetRunning = false;

  const warnProfileWrite = profileWriteNotice(() => {
    const win = windowSvc.mainWindow;
    const options = profileWarning(settings.tr);
    return win && !win.isDestroyed() ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options);
  });
  const registeredChannels: string[] = [];
  const handleIpc = <T>(channel: string, fn: (...args: unknown[]) => T | Promise<T>): void => {
    registeredChannels.push(channel);
    ipcMain.handle(channel, async (event, ...args) => {
      if (!isTrustedSender(event)) throw new Error("untrusted sender");
      try {
        return await fn(...args);
      } catch (error) {
        warnProfileWrite(error);
        throw error;
      }
    });
  };

  const effectiveSettingsForRenderer = (): DesktopSettings => {
    const stored = settings.get();
    const osLogin = readOsLoginItemState(app, {
      platform: process.platform,
      isPackaged: app.isPackaged,
      execPath: process.execPath,
    });
    return {
      ...stored,
      defaultControlUrl: settings.builtInDefaultControlUrl,
      sidebarTranslucency: stored.sidebarTranslucency !== false,
      sidebarTranslucencyLevel: stored.sidebarTranslucencyLevel ?? 20,
      sidebarTranslucencyMaterial: stored.sidebarTranslucencyMaterial ?? "mica",
      sidebarTranslucencySupported: supportsNativeSidebarTranslucency(
        process.platform,
        os.release(),
      ),
      openAtLogin: osLogin.effectiveOpenAtLogin ?? Boolean(stored.openAtLogin),
      silentLaunch: stored.silentLaunch !== false,
      loginItemSupported: osLogin.supported,
      loginItemRequiresApproval: osLogin.requiresApproval,
    };
  };

  // OS keychain secrets
  handleIpc(IPC.secureAvailable, () => secrets.store.available());
  handleIpc(IPC.secureGet, (key) => secrets.store.get(key as string));
  handleIpc(IPC.secureSet, (key, value) => secrets.store.set(key as string, value as string));
  handleIpc(IPC.secureDelete, (key) => secrets.store.delete(key as string));
  handleIpc(IPC.secureKeychainNoticeState, () => secrets.noticeGate.getState());
  handleIpc(IPC.secureKeychainNoticeAck, () => secrets.noticeGate.acknowledge());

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
    supervisor.updateLanPairedClient(
      input as Parameters<typeof supervisor.updateLanPairedClient>[0],
    ),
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
      const candidate: Pick<
        DesktopSettings,
        "serviceProxyMode" | "serviceProxyUrl" | "serviceProxyNoProxy"
      > = {
        serviceProxyMode:
          typedPatch.serviceProxyMode !== undefined
            ? typedPatch.serviceProxyMode
            : prev.serviceProxyMode,
        serviceProxyUrl:
          typedPatch.serviceProxyUrl !== undefined
            ? typedPatch.serviceProxyUrl
            : prev.serviceProxyUrl,
        serviceProxyNoProxy:
          typedPatch.serviceProxyNoProxy !== undefined
            ? typedPatch.serviceProxyNoProxy
            : prev.serviceProxyNoProxy,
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
      await networkPolicy.applyServiceProxy(config.serviceProxySessions(), updated);
      await supervisor
        .setServiceProxy({
          mode: validatedProxyPlan.mode,
          url: validatedProxyPlan.url,
          no_proxy: validatedProxyPlan.noProxy,
        })
        .catch(() => undefined);
    }
    if (typedPatch.openAtLogin !== undefined || typedPatch.silentLaunch !== undefined) {
      const targetOpenAtLogin =
        typedPatch.openAtLogin !== undefined
          ? Boolean(updated.openAtLogin)
          : Boolean(effectiveSettingsForRenderer().openAtLogin);
      if (
        typedPatch.openAtLogin === undefined &&
        targetOpenAtLogin !== Boolean(updated.openAtLogin)
      ) {
        settings.store.update({ openAtLogin: targetOpenAtLogin });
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
    networkPolicy.registerAllowedRemoteOrigin(String(urlOrOrigin ?? ""));
  });
  handleIpc(IPC.netAllowWsEndpoint, (url) => {
    networkPolicy.registerAllowedWsEndpoint(String(url ?? ""));
  });
  handleIpc(IPC.openExternal, async (url) => {
    await safeOpenExternal(String(url ?? ""));
  });

  registeredChannels.push(IPC.showContextMenu);
  ipcMain.handle(
    IPC.showContextMenu,
    async (event, items: unknown, pos?: NativeContextMenuPosition) => {
      if (!isTrustedSender(event)) throw new Error("untrusted sender");
      const targetWin = BrowserWindow.fromWebContents(event.sender) ?? windowSvc.mainWindow;
      return popupNativeContextMenu(targetWin, items, pos);
    },
  );
  handleIpc(IPC.clipboardReadText, () => clipboard.readText());
  handleIpc(IPC.deepLinkConsumePending, () => windowSvc.consumePendingDeepLinks());

  // Desktop application updates (seamless Generic HTTPS Feed + v2 /healthz fallback)
  handleIpc(IPC.updatesGetState, () => updates.getState());
  handleIpc(IPC.updatesCheck, () => updates.check({ manual: true }));
  handleIpc(IPC.updatesSyncSession, (serverUrl) =>
    updates.syncSession(typeof serverUrl === "string" ? serverUrl : null),
  );
  handleIpc(IPC.updatesDownload, () => updates.download({ silent: false }));
  handleIpc(IPC.updatesCancel, () => updates.cancel());
  handleIpc(IPC.updatesInstall, () => updates.install());
  handleIpc(IPC.updatesIgnore, () => updates.ignore());
  handleIpc(IPC.updatesOpenDialog, () => updates.openDialog());
  handleIpc(IPC.updatesCloseDialog, () => updates.closeDialog());
  handleIpc(IPC.updatesSetPreferences, (patch) =>
    updates.setPreferences((patch ?? {}) as DesktopUpdatePreferences),
  );

  // Native Desktop side browser (WebContentsView pool)
  handleIpc(IPC.browserOpen, (tabId, url) =>
    sideBrowser.openOrNavigate(String(tabId ?? ""), typeof url === "string" ? url : undefined),
  );
  handleIpc(IPC.browserGetState, (tabId) => sideBrowser.getState(String(tabId ?? "")));
  handleIpc(IPC.browserSyncLayout, (input) => {
    sideBrowser.syncLayout(
      (input ?? { activeTabId: null, bounds: null, visible: false }) as SideBrowserLayoutSync,
    );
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
      const payload = (rawPayload ?? {
        exportedAt: new Date().toISOString(),
      }) as FactoryResetBackupPayload;
      const sanitized = sanitizeBackupPayload(payload, settings.get());
      const stamp = new Date().toISOString().replace(/[:.]/gu, "-").slice(0, 19);
      const defaultPath = path.join(
        app.getPath("documents"),
        `${config.channelProfile.backupPrefix}-${stamp}.json`,
      );
      const mainWindow = windowSvc.mainWindow;
      const targetWin = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
      const res = targetWin
        ? await dialog.showSaveDialog(targetWin, {
            title: settings.tr("导出备份文件", "Export Backup File"),
            defaultPath,
            filters: [{ name: "JSON", extensions: ["json"] }],
          })
        : await dialog.showSaveDialog({
            title: settings.tr("导出备份文件", "Export Backup File"),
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
          updates.cancelForFactoryReset();
          sideBrowser.disposeAll();
        },
        stopConnector: async () => {
          await supervisor.stopForFactoryReset();
        },
        clearSecrets: async () => {
          await secrets.store.clearAll();
          networkPolicy.clearAllowlists();
          windowSvc.clearPendingDeepLinks();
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
          windowSvc.clearBoundsSaveTimer();
          const defaults = settings.reset();
          secrets.noticeGate.reset();
          applyOsLoginItem(app, {
            platform: process.platform,
            isPackaged: app.isPackaged,
            execPath: process.execPath,
            openAtLogin: false,
            silentLaunch: true,
          });
          windowSvc.applyTheme(defaults.theme);
          trayMenu.createMenu();
          trayMenu.refreshTray(undefined, true);
          notifications.applyBadgeCount(0);
        },
        restartFresh: async () => {
          await supervisor.start();
          windowSvc.reloadFreshAfterFactoryReset();
        },
        onProgress: (event: FactoryResetProgressEvent) => {
          windowSvc.broadcast(IPC.factoryResetProgressEvent, event);
        },
      });
    } finally {
      factoryResetRunning = false;
    }
  });

  // One-click CLI PATH installer (`orches` & `anywhere-cli`) & bundled Agent Skill installer
  const cliInstallerOpts = (): CliInstallerOptions => {
    const shellEnv = config.getShellEnv();
    return {
      channel: config.channel,
      execPath: process.execPath,
      cliEntry: resolveConnectorCliEntry({
        isPackaged: app.isPackaged,
        resourcesPath: process.resourcesPath,
        appRoot: app.getAppPath(),
      }),
      bundledNodeBin: resolveBundledNodeBinPath({
        isPackaged: app.isPackaged,
        resourcesPath: process.resourcesPath,
        appRoot: app.getAppPath(),
        env: shellEnv,
      }),
      orchesEntry: resolveBundledOrchesEntryPath({
        isPackaged: app.isPackaged,
        resourcesPath: process.resourcesPath,
        appRoot: app.getAppPath(),
        env: shellEnv,
      }),
      orchesBin: resolveBundledOrchesBinPath({
        isPackaged: app.isPackaged,
        resourcesPath: process.resourcesPath,
        appRoot: app.getAppPath(),
        env: shellEnv,
      }),
      env: shellEnv,
    };
  };
  handleIpc(IPC.cliGetStatus, () => getDesktopCliStatus(cliInstallerOpts()));
  const changeCli = async (change: typeof installDesktopCli) => {
    const options = cliInstallerOpts();
    const result = await change(options);
    if (result.ok) {
      const { localConnection } = supervisor.getState();
      if (localConnection) {
        try {
          windowSvc.broadcast(IPC.cliChanged, {
            deviceId: localConnection.deviceId,
            installed: desktopOrchesReady(result.status, options),
          });
        } catch {
          // A window closing during install must not turn success into an IPC error.
        }
      }
    }
    return result;
  };
  handleIpc(IPC.cliInstall, () => changeCli(installDesktopCli));
  handleIpc(IPC.cliUninstall, () => changeCli(uninstallDesktopCli));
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
    env: config.getShellEnv(),
    shellOpenPath: (target) => shell.openPath(target),
    shellShowItemInFolder: (target) => shell.showItemInFolder(target),
    chooseApplicationDialog: async () => {
      const mainWindow = windowSvc.mainWindow;
      const targetWin = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
      const tr = settings.tr;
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
                filters: [
                  { name: tr("应用程序", "Applications"), extensions: ["exe", "cmd", "bat"] },
                ],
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

  // Notifications & window focus
  handleIpc(IPC.notificationsShow, (rawPayload): boolean =>
    notifications.showRendererNotification(rawPayload),
  );
  handleIpc(IPC.notificationsSetBadge, (rawCount): void => {
    notifications.applyBadgeCount(sanitizeNotificationCount(rawCount));
  });
  handleIpc(IPC.notificationsIsWindowFocused, (): boolean => windowSvc.isFocused());

  // ── DesktopBus -> Renderer broadcasts ──────────────────────────────────────────────────────────────────────────
  const unsubs = [
    bus.on("connector:state", (state) => {
      windowSvc.broadcast(IPC.connectorStateEvent, state);
    }),
    bus.on("connector:local_connection", (conn) => {
      windowSvc.broadcast(IPC.connectorLocalConnectionEvent, conn);
    }),
    bus.on("connector:pairing_event", (event) => {
      windowSvc.broadcast(IPC.pairingsEvent, event);
    }),
    bus.on("update:state", (state) => {
      windowSvc.broadcast(IPC.updatesStateEvent, state);
    }),
    bus.on("keychain-notice:state", (state) => {
      windowSvc.broadcast(IPC.secureKeychainNoticeEvent, state);
    }),
    bus.on("window:focus", (focused) => {
      windowSvc.broadcast(IPC.notificationsWindowFocusEvent, focused);
    }),
    bus.on("system:resume", () => {
      windowSvc.broadcast(IPC.systemResumeEvent, undefined);
    }),
  ];

  ctx.effect(() => {
    return () => {
      for (const unsub of unsubs) unsub();
      for (const channel of registeredChannels) {
        ipcMain.removeHandler(channel);
      }
    };
  }, "desktopIpc.handlers");
}

DesktopIpcPlugin.inject = [
  "desktopBus",
  "desktopSettings",
  "networkPolicy",
  "desktopSecrets",
  "connector",
  "updates",
  "desktopWindow",
  "notifications",
  "trayMenu",
] as const;
