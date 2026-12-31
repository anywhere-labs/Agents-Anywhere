/**
 * Agents Anywhere v3 Desktop — Electron main process entry (spec §2).
 *
 * Bootstraps channel identity, single-instance lock, privileged `app://` scheme, and mounts
 * the Cordis v4 service & plugin DAG (`src/main/cordis/`):
 *   desktopBus -> desktopSettings -> networkPolicy -> desktopWindow -> desktopSecrets
 *     -> connector (ConnectorSupervisor + meshcall/cordis Fibers) -> updates
 *     -> notifications / protocol / trayMenu / ipc
 */

import { app, dialog, net, powerMonitor, protocol, session, shell } from "electron";
import { chmodSync, readFileSync, statSync } from "node:fs";
import fsPromises from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { Context } from "cordis";

import { APP_SCHEME } from "./app-protocol.js";
import { readStartupPolicy } from "./agent-startup.js";
import { getDesktopChannelProfile, resolveDesktopChannel } from "./channel.js";
import {
  DesktopBusService,
  DesktopConnectorService,
  DesktopIpcPlugin,
  DesktopNetworkPolicyService,
  DesktopNotificationsService,
  DesktopProtocolPlugin,
  DesktopSecretsService,
  DesktopSettingsService,
  DesktopTrayAndMenuService,
  DesktopUpdatesService,
  DesktopWindowService,
  safeOpenExternal,
} from "./cordis/index.js";
import { deepLinkFromArgv, deepLinkRoute } from "./deep-link.js";
import { cleanupTempPreviewDir } from "./file-open.js";
import {
  desktopInstallation,
  machineStatePath,
  MachineStateStore,
  resolveDesktopExecutablePath,
} from "./machine-state.js";
import { buildElectronProxyPlan, matchesDesktopProxyAuth } from "./network-proxy.js";
import {
  resolveBuildInfoPath,
  resolveBundledCodexBridgeBinPath,
  resolveBundledFrpcPath,
  resolveBundledNodeBinPath,
  resolveBundledOrchesBinPath,
  resolveBundledOrchesEntryPath,
  resolveConfigPath,
  resolveConnectorCliEntry,
  resolveConnectorDataDir,
  resolveConnectorEntry,
  sanitizeCrossChannelEnv,
} from "./paths.js";
import { buildQuitDialogContent, QuitFlowController } from "./quit-flow.js";
import { SettingsStore } from "./settings-store.js";
import { loginShellEnv } from "./shell-env.js";
import { SIDE_BROWSER_PARTITION } from "./side-browser-utils.js";
import {
  hasSilentLaunchArg,
  HIDDEN_LAUNCH_ARG,
  readOsLoginItemState,
  shouldShowWindowOnSecondInstance,
  shouldStartSilently,
} from "./startup-launch.js";
import {
  createElectronAutoUpdaterAdapter,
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

function serviceProxySessions(): Electron.Session[] {
  return [
    session.defaultSession,
    session.fromPartition("electron-updater"),
    session.fromPartition(SIDE_BROWSER_PARTITION, { cache: true }),
  ];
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
const devUserDataOverride = !app.isPackaged ? process.env.AA_DESKTOP_USER_DATA_DIR?.trim() : "";
if (devUserDataOverride) {
  app.setPath("userData", path.resolve(devUserDataOverride));
} else if (!app.isPackaged || DESKTOP_CHANNEL === "alpha") {
  app.setPath("userData", path.join(app.getPath("appData"), APP_NAME));
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  const earlyDeepLinks: string[] = [];
  const initialDeepLink = deepLinkFromArgv(process.argv, ACTIVE_DEEP_LINK_SCHEME);
  if (initialDeepLink) earlyDeepLinks.push(initialDeepLink);

  const rootCtx = new Context();
  let quitting = false;
  let shellEnv: NodeJS.ProcessEnv = { ...process.env };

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
    if (!app.getApplicationNameForProtocol("aa://groups/")) app.setAsDefaultProtocolClient("aa", process.execPath, protocolArgs);
  } else {
    app.setAsDefaultProtocolClient(ACTIVE_DEEP_LINK_SCHEME);
    if (!app.getApplicationNameForProtocol("aa://groups/")) app.setAsDefaultProtocolClient("aa");
  }

  const quitFlow = new QuitFlowController({
    platform: process.platform,
    isInstallingUpdate: () => rootCtx.get("updates")?.service.getState().status === "installing",
    confirmQuit: async () => {
      const settingsSvc = rootCtx.get("desktopSettings");
      const tr = settingsSvc?.tr ?? ((zh: string) => zh);
      const ownership = rootCtx.get("connector")?.supervisor.getState().ownership ?? "stopped";
      const options = buildQuitDialogContent(tr, ownership, APP_NAME);
      const mainWindow = rootCtx.get("desktopWindow")?.mainWindow;
      // A hidden window must not own a tray-triggered confirmation dialog.
      const result =
        mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()
          ? await dialog.showMessageBox(mainWindow, options)
          : await dialog.showMessageBox(options);
      return result.response === 1;
    },
    performShutdown: async () => {
      quitting = true;
      // Cordis reverse-order disposal automatically tears down ipcPlugin, protocolPlugin,
      // trayMenu (destroyTray), notifications (clearActive), desktopSecrets (noticeGate.cancel),
      // updates, connector, desktopWindow (destroyForQuit), networkPolicy, settings, and bus.
      await rootCtx.fiber.dispose().catch(() => undefined);
      cleanupTempPreviewDir();
    },
    quitApp: () => app.quit(),
  });

  app.on("second-instance", (_event, argv) => {
    const route = deepLinkFromArgv(argv, ACTIVE_DEEP_LINK_SCHEME);
    if (shouldShowWindowOnSecondInstance(argv, route)) {
      rootCtx.get("desktopWindow")?.showWindow(route ?? undefined);
    }
  });
  app.on("open-url", (event, url) => {
    event.preventDefault();
    const windowSvc = rootCtx.get("desktopWindow");
    if (app.isReady() && windowSvc) {
      windowSvc.openDeepLink(url);
    } else {
      const route = deepLinkRoute(url, ACTIVE_DEEP_LINK_SCHEME);
      if (route) earlyDeepLinks.push(route);
    }
  });

  app.whenReady().then(async () => {
    void recordDesktopInstallation();
    const config = readConfig();
    const settingsStore = new SettingsStore(
      path.join(app.getPath("userData"), "desktop-settings.json"),
      {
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
      },
    );

    // Stage 1: Core bus, settings, network policy, and window shell (fast path for immediate splash).
    await rootCtx.use(DesktopBusService);
    rootCtx.get("desktopBus")?.on("connector:quit_requested", () => {
      void quitFlow.requestQuit({ confirm: false });
    });
    await rootCtx.use(DesktopSettingsService, {
      store: settingsStore,
      builtInDefaultControlUrl: config.defaultControlUrl,
    });
    await rootCtx.use(DesktopNetworkPolicyService);
    await rootCtx.use(DesktopWindowService, {
      appName: APP_NAME,
      channel: DESKTOP_CHANNEL,
      deepLinkScheme: ACTIVE_DEEP_LINK_SCHEME,
      preloadPath: path.join(__dirname, "..", "preload", "preload.cjs"),
      initialPendingDeepLinks: earlyDeepLinks.splice(0, earlyDeepLinks.length),
      isQuitting: () => quitting || quitFlow.isQuitting,
      onCancelKeychainNotice: () => {
        rootCtx.get("desktopSecrets")?.noticeGate.cancel();
      },
    });

    const settingsSvc = rootCtx.get("desktopSettings")!;
    const networkPolicy = rootCtx.get("networkPolicy")!;
    const windowSvc = rootCtx.get("desktopWindow")!;

    const initialOsLogin = readOsLoginItemState(app, {
      platform: process.platform,
      isPackaged: app.isPackaged,
      execPath: process.execPath,
    });
    const startSilently = shouldStartSilently({
      argv: process.argv,
      deepLink: windowSvc.peekPendingDeepLink(),
      wasOpenedAtLogin: initialOsLogin.wasOpenedAtLogin,
      silentLaunch: settingsSvc.get().silentLaunch !== false,
    });
    if (startSilently && process.platform === "darwin") {
      app.setActivationPolicy?.("accessory");
      app.dock?.hide();
    }
    windowSvc.applyTheme(settingsSvc.get().theme);

    // For interactive launches, present the main window immediately at its remembered bounds with
    // the lightweight Wordmark Splash before slow startup work (`loginShellEnv`, proxy, auto-updater).
    if (!startSilently) {
      windowSvc.showInitialSplashWindow();
    }

    await networkPolicy.applyServiceProxy(serviceProxySessions(), settingsSvc.get()).catch(() => undefined);
    app.on("login", (event, _webContents, _details, authInfo, callback) => {
      const matched = matchesDesktopProxyAuth(networkPolicy.activeProxyAuth, authInfo);
      if (!matched) return;
      event.preventDefault();
      callback(matched.username, matched.password);
    });

    // Stage 2: Keychain secrets & login shell environment.
    await rootCtx.use(DesktopSecretsService, { appName: APP_NAME });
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
    const bundledNodeBin = resolveBundledNodeBinPath({
      isPackaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      appRoot: app.getAppPath(),
    });
    if (!app.isPackaged && process.platform !== "win32") {
      for (const binPath of [bundledFrpc, bundledNodeBin]) {
        if (!binPath) continue;
        try {
          if ((statSync(binPath).mode & 0o111) === 0) chmodSync(binPath, 0o755);
        } catch {
          // Ignore permission errors on read-only paths; packaged builds already ship with 0755.
        }
      }
    }

    // Stage 3: ConnectorSupervisor service (Cordis Fibers + meshcall/cordis LocalAdmin).
    await rootCtx.use(DesktopConnectorService, {
      entry: resolveConnectorEntry({
        isPackaged: app.isPackaged,
        resourcesPath: process.resourcesPath,
        appRoot: app.getAppPath(),
      }),
      execPath: process.execPath,
      bundledNodeBin,
      dataDir: resolveConnectorDataDir(process.env, DESKTOP_CHANNEL),
      ...(DESKTOP_CHANNEL === "alpha" ? { extraServeArgs: ["--alpha"] } : {}),
      env: () => {
        const safeShellEnv = sanitizeCrossChannelEnv(shellEnv, DESKTOP_CHANNEL);
        const cliEntry = resolveConnectorCliEntry({
          isPackaged: app.isPackaged,
          resourcesPath: process.resourcesPath,
          appRoot: app.getAppPath(),
        });
        const activeBundledNode = resolveBundledNodeBinPath({
          isPackaged: app.isPackaged,
          resourcesPath: process.resourcesPath,
          appRoot: app.getAppPath(),
          env: safeShellEnv,
        });
        const bundledOrchesEntry = resolveBundledOrchesEntryPath({
          isPackaged: app.isPackaged,
          resourcesPath: process.resourcesPath,
          appRoot: app.getAppPath(),
          env: safeShellEnv,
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
          AA_CONNECTOR_HOST_KIND: "desktop",
          ...(process.platform === "win32" ? {
            AA_AGENT_STARTUP: JSON.stringify(readStartupPolicy(app.getPath("userData"))),
            AA_AGENT_STARTUP_LANG: settingsSvc.locale(),
          } : {}),
          ...(DESKTOP_CHANNEL === "alpha" && !safeShellEnv.AA_LOCAL_MCP_PORT?.trim()
            ? { AA_LOCAL_MCP_PORT: String(CHANNEL_PROFILE.defaultLocalMcpPort) }
            : {}),
          ...(bundledFrpc && !safeShellEnv.AA_FRPC_BIN?.trim() ? { AA_FRPC_BIN: bundledFrpc } : {}),
          ...(activeBundledNode && !safeShellEnv.AA_BUNDLED_NODE_BIN?.trim()
            ? { AA_BUNDLED_NODE_BIN: activeBundledNode }
            : {}),
          ...(bundledOrchesEntry && !safeShellEnv.AA_ORCHES_ENTRY?.trim()
            ? { AA_ORCHES_ENTRY: bundledOrchesEntry }
            : {}),
          ...(bundledOrches && !safeShellEnv.AA_ORCHES_BIN?.trim()
            ? { AA_ORCHES_BIN: bundledOrches }
            : {}),
          ...(bundledCodexBridge && !safeShellEnv.AA_CODEX_BRIDGE_BIN?.trim()
            ? { AA_CODEX_BRIDGE_BIN: bundledCodexBridge }
            : {}),
          ...(!safeShellEnv.AA_CONNECTOR_CLI_ENTRY?.trim()
            ? { AA_CONNECTOR_CLI_ENTRY: cliEntry }
            : {}),
          ...(!safeShellEnv.AA_CONNECTOR_EXEC_PATH?.trim()
            ? { AA_CONNECTOR_EXEC_PATH: activeBundledNode ?? process.execPath }
            : {}),
          AA_CONNECTOR_USE_ELECTRON_NODE: activeBundledNode ? "0" : "1",
        };
      },
      openExternal: (url) => safeOpenExternal(url),
      getDefaultServerUrl: () =>
        networkPolicy.effectiveControlUrl(
          rootCtx.get("connector")?.supervisor.getState().status?.server_url,
        ),
      getServiceProxy: () => {
        const cur = settingsSvc.get();
        const plan = buildElectronProxyPlan(cur, { strict: false });
        return { mode: plan.mode, url: plan.url, no_proxy: plan.noProxy };
      },
    });

    // Stage 4: Auto-updater service.
    const autoUpdaterAdapter = app.isPackaged
      ? await createElectronAutoUpdaterAdapter().catch(() => null)
      : null;
    if (quitting) return;

    const currentSettings = settingsSvc.get();
    await rootCtx.use(DesktopUpdatesService, {
      directory: path.join(app.getPath("userData"), "updates"),
      currentVersion: app.getVersion(),
      channel: DESKTOP_CHANNEL,
      serverVersion: INITIAL_BUILD_INFO.serverVersion,
      defaultControlUrl: config.defaultControlUrl,
      platform: process.platform,
      arch: process.arch,
      isPackaged: app.isPackaged,
      config: config.updates,
      initialAutoDownload: currentSettings.updateAutoDownload,
      initialAllowPrerelease: currentSettings.updateAllowPrerelease,
      initialTrustedUpdateOrigins: currentSettings.trustedUpdateOrigins,
      onPersistPreferences: (prefs) => {
        settingsSvc.store.update({
          updateAutoDownload: prefs.autoDownload,
          updateAllowPrerelease: prefs.allowPrerelease,
        });
      },
      onPersistTrustedUpdateOrigins: (origins) => {
        settingsSvc.store.update({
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
        rootCtx.get("desktopSecrets")?.noticeGate.cancel();
        windowSvc.prepareForUpdateInstall();
        rootCtx.get("trayMenu")?.destroyTray();
        await rootCtx.get("connector")?.stopForQuitOnce();
      },
      onQuitAndInstallFailed: async () => {
        if (quitFlow.isQuitting) return;
        quitting = false;
        rootCtx.get("trayMenu")?.ensureTray();
        if (!quitting && !quitFlow.isQuitting) {
          await rootCtx.get("connector")?.resumeAfterFailedQuitInstall();
        }
      },
      autoUpdater: autoUpdaterAdapter,
    });

    // Stage 5: Shell plugins (notifications, protocol, tray/menu, IPC).
    await rootCtx.use(DesktopNotificationsService, {
      appName: APP_NAME,
      requestQuitWithoutConfirm: () => quitFlow.requestQuit({ confirm: false }),
    });
    await rootCtx.use(DesktopProtocolPlugin, { appName: APP_NAME });
    await rootCtx.use(DesktopTrayAndMenuService, {
      appName: APP_NAME,
      channel: DESKTOP_CHANNEL,
      requestQuit: (opts) => quitFlow.requestQuit(opts),
    });
    await rootCtx.use(DesktopIpcPlugin, {
      channel: DESKTOP_CHANNEL,
      channelProfile: CHANNEL_PROFILE,
      getShellEnv: () => shellEnv,
      serviceProxySessions,
    });

    // Stage 6: Power monitor hooks & finish interactive cold-start launch.
    powerMonitor.on("shutdown", () => {
      void quitFlow.handleSystemShutdown();
    });
    powerMonitor.on("resume", () => {
      rootCtx.get("desktopBus")?.emit("system:resume");
    });

    windowSvc.finishColdStartLaunch(startSilently);
    void rootCtx.get("connector")!.supervisor.start();
    rootCtx.get("updates")!.service.startBackgroundSchedule();
  });

  app.on("activate", () => {
    rootCtx.get("desktopWindow")?.showWindow();
  });
  app.on("window-all-closed", () => {
    // Stay resident in tray while Connector stays running.
  });
  app.on("before-quit", (event) => {
    if (quitFlow.shouldAllowImmediateQuit()) return;
    event.preventDefault();
    void quitFlow.handleBeforeQuit();
  });
}
