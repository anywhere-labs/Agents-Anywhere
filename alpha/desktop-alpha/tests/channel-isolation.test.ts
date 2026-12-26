import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_DESKTOP_CHANNEL,
  getDesktopChannelProfile,
  resolveDesktopChannel,
} from "../src/main/channel.js";
import {
  getDesktopCliStatus,
  installDesktopCli,
  isManagedShim,
  renderPosixShim,
  renderWindowsShim,
  resolveInstallBinDir,
  uninstallDesktopCli,
} from "../src/main/cli-installer.js";
import { deepLinkFromArgv, deepLinkRoute } from "../src/main/deep-link.js";
import { fallbackPageHtml } from "../src/main/fallback-page.js";
import { desktopV3InstallPath, machineStatePath } from "../src/main/machine-state.js";
import {
  resolveBundledCodexBridgeBinPath,
  resolveConnectorDataDir,
  sanitizeCrossChannelEnv,
} from "../src/main/paths.js";
import { buildQuitDialogContent } from "../src/main/quit-flow.js";
import { buildSplashOverlayHtml } from "../src/main/splash-html.js";
import {
  isUpdateCandidateEligible,
  isVersionEligibleForChannel,
} from "../src/main/update-candidate.js";
import {
  DesktopUpdateService,
  type AutoUpdaterAdapter,
  type AutoUpdaterFeedConfig,
} from "../src/main/update-service.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, "..", "..");
const CONNECTOR_DIR =
  (path.basename(DESKTOP_ROOT).endsWith("-alpha") || path.basename(path.resolve(DESKTOP_ROOT, "..")) === "alpha") &&
  existsSync(path.resolve(DESKTOP_ROOT, "..", "connector-alpha"))
    ? path.resolve(DESKTOP_ROOT, "..", "connector-alpha")
    : path.resolve(DESKTOP_ROOT, "..", "connector-v3");
const CONNECTOR_CLI_ENTRY = path.join(CONNECTOR_DIR, "dist", "src", "cli.js");

test("channel profiles define completely isolated release vs alpha identities", () => {
  assert.ok(DEFAULT_DESKTOP_CHANNEL === "release" || DEFAULT_DESKTOP_CHANNEL === "alpha");

  const release = getDesktopChannelProfile("release");
  const alpha = getDesktopChannelProfile("alpha");

  assert.equal(release.appName, "Agents Anywhere");
  assert.equal(release.appId, "dev.agentsanywhere.desktop.v3");
  assert.equal(release.deepLinkScheme, "dev.agentsanywhere.desktop.v3");
  assert.equal(release.dotDirName, ".agents-anywhere");
  assert.equal(release.defaultControlUrl, "https://v3.agents-anywhere.com/api/control");
  assert.equal(release.defaultLocalMcpPort, 18940);
  assert.equal(release.backupPrefix, "agents-anywhere-backup");
  assert.equal(release.cliWinBinDirName, "AgentsAnywhere");
  assert.deepEqual(release.cliCommandNames, { orches: "orches", connector: "anywhere-cli" });

  assert.equal(alpha.appName, "Agents Anywhere Alpha");
  assert.equal(alpha.appId, "dev.agentsanywhere.desktop.v3.alpha");
  assert.equal(alpha.deepLinkScheme, "dev.agentsanywhere.desktop.v3.alpha");
  assert.equal(alpha.dotDirName, ".agents-anywhere-alpha");
  assert.equal(alpha.defaultControlUrl, "https://alpha.agents-anywhere.com/api/control");
  assert.equal(alpha.defaultLocalMcpPort, 18941);
  assert.equal(alpha.backupPrefix, "agents-anywhere-alpha-backup");
  assert.equal(alpha.cliWinBinDirName, "AgentsAnywhereAlpha");
  assert.equal(alpha.cliManagedMarker, "Agents Anywhere Alpha Desktop");
  assert.equal(alpha.cliPathMarker, "Agents Anywhere Alpha CLI");
  assert.deepEqual(alpha.cliCommandNames, {
    orches: "orches-alpha",
    connector: "anywhere-cli-alpha",
  });

  // Precedence: --alpha > AA_CHANNEL > buildInfoChannel > DEFAULT_DESKTOP_CHANNEL
  assert.equal(resolveDesktopChannel(["electron", "."], {}), DEFAULT_DESKTOP_CHANNEL);
  assert.equal(resolveDesktopChannel(["electron", "."], {}, "release"), "release");
  assert.equal(resolveDesktopChannel(["electron", "."], {}, "alpha"), "alpha");
  assert.equal(resolveDesktopChannel(["electron", "."], { AA_CHANNEL: "release" }, "alpha"), "release");
  assert.equal(resolveDesktopChannel(["electron", ".", "--alpha"], { AA_CHANNEL: "release" }, "release"), "alpha");
  assert.equal(resolveDesktopChannel(["electron", ".", "--", "--alpha"], {}), DEFAULT_DESKTOP_CHANNEL);
  assert.equal(resolveDesktopChannel(["electron", ".", "--", "--alpha"], {}, "release"), "release");
});

test("data dir, machine state, deep links, and UI branding isolate cleanly for alpha", () => {
  const fakeHome = path.join(os.tmpdir(), "aa-channel-home-test");
  const release = getDesktopChannelProfile("release");
  const alpha = getDesktopChannelProfile("alpha");

  assert.equal(
    resolveConnectorDataDir({ HOME: fakeHome }, "release"),
    path.join(os.homedir(), ".agents-anywhere", "connector-v3"),
  );
  assert.equal(
    resolveConnectorDataDir({ HOME: fakeHome }, "alpha"),
    path.join(os.homedir(), ".agents-anywhere-alpha", "connector-v3"),
  );
  assert.equal(
    resolveConnectorDataDir({ AA_CHANNEL: "alpha" }),
    path.join(os.homedir(), ".agents-anywhere-alpha", "connector-v3"),
  );

  // Inherited Stable env vars (e.g. launching Alpha from a Stable Desktop terminal/agent) MUST NOT contaminate Alpha.
  const stableDefaultDir = path.join(os.homedir(), ".agents-anywhere", "connector-v3");
  const alphaDefaultDir = path.join(os.homedir(), ".agents-anywhere-alpha", "connector-v3");
  assert.equal(
    resolveConnectorDataDir({ AA_CONNECTOR_DATA_DIR: stableDefaultDir }, "alpha"),
    alphaDefaultDir,
  );
  assert.equal(
    resolveConnectorDataDir({ AA_CONNECTOR_DATA_DIR: alphaDefaultDir }, "release"),
    stableDefaultDir,
  );
  assert.equal(
    resolveConnectorDataDir({ AA_CONNECTOR_DATA_DIR: path.join(os.tmpdir(), "aa-custom-test") }, "alpha"),
    path.resolve(path.join(os.tmpdir(), "aa-custom-test")),
  );
  const sanitizedAlpha = sanitizeCrossChannelEnv(
    {
      AA_CONNECTOR_DATA_DIR: stableDefaultDir,
      AA_LOCAL_MCP_PORT: "18940",
      AA_FRPC_BIN: "/Applications/Agents Anywhere.app/Contents/Resources/connector/frpc",
      AA_BUNDLED_NODE_BIN: "/Applications/Agents Anywhere.app/Contents/Resources/connector/bin/node-darwin-arm64",
      AA_ORCHES_ENTRY: "/Applications/Agents Anywhere.app/Contents/Resources/connector/dist/src/orches-bundle.mjs",
      AA_ORCHES_BIN: "/Applications/Agents Anywhere.app/Contents/Resources/connector/bin/orches",
      AA_CODEX_BRIDGE_BIN: "/Applications/Agents Anywhere.app/Contents/Resources/connector/bin/codex-bridge",
      PATH: "/usr/bin",
    },
    "alpha",
  );
  assert.equal(sanitizedAlpha.AA_CONNECTOR_DATA_DIR, undefined);
  assert.equal(sanitizedAlpha.AA_LOCAL_MCP_PORT, undefined);
  assert.equal(sanitizedAlpha.AA_FRPC_BIN, undefined);
  assert.equal(sanitizedAlpha.AA_BUNDLED_NODE_BIN, undefined);
  assert.equal(sanitizedAlpha.AA_ORCHES_ENTRY, undefined);
  assert.equal(sanitizedAlpha.AA_ORCHES_BIN, undefined);
  assert.equal(sanitizedAlpha.AA_CODEX_BRIDGE_BIN, undefined);
  assert.equal(sanitizedAlpha.PATH, "/usr/bin");
  assert.equal(
    resolveBundledCodexBridgeBinPath({
      isPackaged: true,
      resourcesPath: path.join(os.tmpdir(), "nonexistent-aa-res"),
      appRoot: path.join(os.tmpdir(), "nonexistent-aa-root"),
      env: {},
    }),
    null,
  );

  assert.equal(
    machineStatePath(fakeHome, alpha.dotDirName),
    path.join(fakeHome, ".agents-anywhere-alpha", "connector-runtime.json"),
  );
  assert.equal(
    desktopV3InstallPath(fakeHome, alpha.dotDirName),
    path.join(fakeHome, ".agents-anywhere-alpha", "desktop-v3.json"),
  );

  const releaseUrl = `${release.deepLinkScheme}://auth/oidc/callback?code=abc`;
  const alphaUrl = `${alpha.deepLinkScheme}://auth/oidc/callback?code=xyz`;
  assert.equal(deepLinkRoute(releaseUrl, release.deepLinkScheme), "/auth/oidc/callback?code=abc");
  assert.equal(deepLinkRoute(alphaUrl, release.deepLinkScheme), null);
  assert.equal(deepLinkRoute(alphaUrl, alpha.deepLinkScheme), "/auth/oidc/callback?code=xyz");
  assert.equal(deepLinkRoute(releaseUrl, alpha.deepLinkScheme), null);
  assert.equal(deepLinkFromArgv(["electron", ".", alphaUrl], alpha.deepLinkScheme), "/auth/oidc/callback?code=xyz");
  assert.equal(deepLinkFromArgv(["electron", ".", releaseUrl], alpha.deepLinkScheme), null);

  const quitContent = buildQuitDialogContent((_zh, en) => en, "managed", alpha.appName);
  assert.equal(quitContent.title, "Quit Agents Anywhere Alpha?");
  assert.match(buildSplashOverlayHtml(true, alpha.appName), /<title>Agents Anywhere Alpha<\/title>/);
  assert.match(fallbackPageHtml(alpha.appName), /Agents Anywhere Alpha v3 Desktop/);
});

test("CLI installer isolates alpha shims side-by-side with release shims without overwriting", async (t) => {
  const winBase = {
    execPath: "C:\\Program Files\\Agents Anywhere\\Agents Anywhere.exe",
    cliEntry: "C:\\Program Files\\Agents Anywhere\\resources\\connector\\cli-entry.mjs",
    platform: "win32" as const,
    homeDir: "C:\\Users\\demo",
    env: { LOCALAPPDATA: "C:\\Users\\demo\\AppData\\Local" },
  };
  assert.equal(
    resolveInstallBinDir({ ...winBase, channel: "release" }),
    path.join("C:\\Users\\demo\\AppData\\Local", "AgentsAnywhere", "bin"),
  );
  assert.equal(
    resolveInstallBinDir({ ...winBase, channel: "alpha" }),
    path.join("C:\\Users\\demo\\AppData\\Local", "AgentsAnywhereAlpha", "bin"),
  );

  const releasePosix = renderPosixShim(
    "orches",
    "/Applications/Agents Anywhere.app/Contents/MacOS/Agents Anywhere",
    "/Applications/Agents Anywhere.app/Contents/Resources/connector/cli-entry.mjs",
    undefined,
    "release",
  );
  const alphaPosix = renderPosixShim(
    "orches",
    "/Applications/Agents Anywhere Alpha.app/Contents/MacOS/Agents Anywhere Alpha",
    "/Applications/Agents Anywhere Alpha.app/Contents/Resources/connector/cli-entry.mjs",
    undefined,
    "alpha",
  );
  const alphaNativePosix = renderPosixShim(
    "orches",
    "/Applications/Agents Anywhere Alpha.app/Contents/MacOS/Agents Anywhere Alpha",
    "/Applications/Agents Anywhere Alpha.app/Contents/Resources/connector/cli-entry.mjs",
    "/Applications/Agents Anywhere Alpha.app/Contents/Resources/connector/bin/orches-darwin-arm64",
    "alpha",
  );
  const alphaConnectorWin = renderWindowsShim(
    "anywhere-cli",
    "C:\\Program Files\\Agents Anywhere Alpha\\Agents Anywhere Alpha.exe",
    "C:\\Program Files\\Agents Anywhere Alpha\\resources\\connector\\cli-entry.mjs",
    undefined,
    "alpha",
  );

  assert.equal(isManagedShim(releasePosix, "darwin", "release"), true);
  assert.equal(isManagedShim(releasePosix, "darwin", "alpha"), false);
  assert.equal(isManagedShim(alphaPosix, "darwin", "alpha"), true);
  assert.equal(isManagedShim(alphaPosix, "darwin", "release"), false);
  assert.match(alphaPosix, /export AA_CHANNEL=alpha/);
  assert.match(alphaPosix, /--alpha orches "\$@"/);
  assert.match(alphaNativePosix, /export AA_CHANNEL=alpha/);
  assert.match(alphaNativePosix, /exec '.*orches-darwin-arm64' --alpha "\$@"/);
  assert.match(alphaConnectorWin, /set "AA_CHANNEL=alpha"/);
  assert.match(alphaConnectorWin, /--alpha %\*/);
  assert.equal(isManagedShim(alphaConnectorWin, "win32", "alpha"), true);
  assert.equal(isManagedShim(alphaConnectorWin, "win32", "release"), false);

  if (process.platform === "win32") return;

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "aa-dsk-alpha-cli-"));
  t.after(() => rmSync(tmpRoot, { recursive: true, force: true }));
  const binDir = path.join(tmpRoot, ".local", "bin");
  const baseOpts = {
    execPath: process.execPath,
    cliEntry: CONNECTOR_CLI_ENTRY,
    platform: process.platform,
    homeDir: tmpRoot,
    binDirOverride: binDir,
    env: { PATH: "/usr/bin:/bin", SHELL: "/bin/zsh", HOME: tmpRoot },
    skipWindowsRegistry: true,
  };

  // Install release first, then alpha into the exact same binDir.
  const relInstall = await installDesktopCli({ ...baseOpts, channel: "release" });
  assert.equal(relInstall.ok, true);
  const alphaInstall = await installDesktopCli({ ...baseOpts, channel: "alpha" });
  assert.equal(alphaInstall.ok, true);

  assert.equal(existsSync(path.join(binDir, "orches")), true);
  assert.equal(existsSync(path.join(binDir, "anywhere-cli")), true);
  assert.equal(existsSync(path.join(binDir, "orches-alpha")), true);
  assert.equal(existsSync(path.join(binDir, "anywhere-cli-alpha")), true);

  // Release shims remain untouched and up-to-date.
  const relStatus = await getDesktopCliStatus({ ...baseOpts, channel: "release" });
  assert.equal(relStatus.installed, true);
  assert.equal(relStatus.upToDate, true);
  assert.equal(readFileSync(path.join(binDir, "orches"), "utf8").includes("AA_CHANNEL=alpha"), false);
  assert.equal(readFileSync(path.join(binDir, "orches-alpha"), "utf8").includes("AA_CHANNEL=alpha"), true);

  // Uninstalling alpha removes only alpha shims and leaves release shims intact.
  const alphaUninstall = await uninstallDesktopCli({ ...baseOpts, channel: "alpha" });
  assert.equal(alphaUninstall.ok, true);
  assert.equal(existsSync(path.join(binDir, "orches-alpha")), false);
  assert.equal(existsSync(path.join(binDir, "anywhere-cli-alpha")), false);
  assert.equal(existsSync(path.join(binDir, "orches")), true);
  assert.equal(existsSync(path.join(binDir, "anywhere-cli")), true);
});

test("update-candidate strictly blocks cross-channel updates between alpha and stable/beta", () => {
  // Alpha channel: ONLY allows -alpha.* prereleases, NEVER stable or beta.
  assert.equal(isVersionEligibleForChannel("3.0.0-alpha.2", true, "alpha"), true);
  assert.equal(isVersionEligibleForChannel("3.0.0-alpha.2", false, "alpha"), true);
  assert.equal(isVersionEligibleForChannel("3.0.0-beta.12", true, "alpha"), false);
  assert.equal(isVersionEligibleForChannel("3.0.0", true, "alpha"), false);
  assert.equal(isVersionEligibleForChannel("3.1.0", false, "alpha"), false);

  assert.equal(
    isUpdateCandidateEligible(
      { version: "3.0.0-beta.12", provider: "generic-feed" },
      { currentVersion: "3.0.0-alpha.1", bundledServerVersion: "3.0.0-alpha.1", allowPrerelease: true },
    ),
    false,
    "beta must NEVER overwrite alpha",
  );
  assert.equal(
    isUpdateCandidateEligible(
      { version: "3.0.0", provider: "generic-feed" },
      { currentVersion: "3.0.0-alpha.1", bundledServerVersion: "3.0.0-alpha.1", allowPrerelease: true },
    ),
    false,
    "stable must NEVER overwrite alpha",
  );
  assert.equal(
    isUpdateCandidateEligible(
      { version: "3.0.0-alpha.2", provider: "generic-feed" },
      { currentVersion: "3.0.0-alpha.1", bundledServerVersion: "3.0.0-alpha.1", allowPrerelease: false },
    ),
    true,
    "newer alpha must be allowed on alpha channel",
  );

  // Release channel (Stable / Beta): NEVER accepts -alpha.* builds even when allowPrerelease is true.
  assert.equal(isVersionEligibleForChannel("3.1.0-alpha.1", true, "release"), false);
  assert.equal(
    isUpdateCandidateEligible(
      { version: "3.1.0-alpha.1", provider: "generic-feed" },
      { currentVersion: "3.0.0-beta.11", bundledServerVersion: "3.0.0-beta.11", allowPrerelease: true },
    ),
    false,
    "alpha must NEVER overwrite beta/stable",
  );
  assert.equal(
    isUpdateCandidateEligible(
      { version: "3.0.0-beta.12", provider: "generic-feed" },
      { currentVersion: "3.0.0-beta.11", bundledServerVersion: "3.0.0-beta.11", allowPrerelease: true },
    ),
    true,
  );
  assert.equal(
    isUpdateCandidateEligible(
      { version: "3.0.0", provider: "generic-feed" },
      { currentVersion: "3.0.0-beta.11", bundledServerVersion: "3.0.0-beta.11", allowPrerelease: false },
    ),
    true,
  );
});

test("DesktopUpdateService locks alpha channel to alpha-only feeds and filters GitHub Atom fallback", async (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "aa-alpha-update-svc-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  const configuredFeeds: AutoUpdaterFeedConfig[] = [];
  const fetchedUrls: string[] = [];

  const mockAutoUpdater: AutoUpdaterAdapter = {
    configure(cfg) {
      configuredFeeds.push(cfg);
    },
    async checkForUpdates() {
      // Simulate primary mirror outage so GitHub Releases Atom fallback exercises alpha filtering.
      throw new Error("Update feed returned HTTP 404");
    },
    async downloadUpdate() {},
    quitAndInstall() {},
    onDownloadProgress: () => () => {},
    onUpdateDownloaded: () => () => {},
    onError: () => () => {},
  };

  const atomXml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <link rel="alternate" type="text/html" href="https://github.com/anywhere-labs/Agents-Anywhere/releases/tag/v3.0.0" />
    <updated>2026-12-20T00:00:00Z</updated>
    <content type="html">&lt;p&gt;Stable 3.0.0&lt;/p&gt;</content>
  </entry>
  <entry>
    <link rel="alternate" type="text/html" href="https://github.com/anywhere-labs/Agents-Anywhere/releases/tag/v3.0.0-beta.12" />
    <updated>2026-12-19T00:00:00Z</updated>
    <content type="html">&lt;p&gt;Beta 12&lt;/p&gt;</content>
  </entry>
  <entry>
    <link rel="alternate" type="text/html" href="https://github.com/anywhere-labs/Agents-Anywhere/releases/tag/v3.0.0-alpha.2" />
    <updated>2026-12-18T00:00:00Z</updated>
    <content type="html">&lt;p&gt;Alpha 2 fixes&lt;/p&gt;</content>
  </entry>
</feed>`;

  const alphaMacYml = [
    "version: 3.0.0-alpha.2",
    "files:",
    "  - url: AgentsAnywhereAlpha-3.0.0-alpha.2-mac-arm64.zip",
    "    sha512: alpha-zip==",
    "    size: 100",
    "  - url: AgentsAnywhereAlpha-3.0.0-alpha.2-mac-arm64.dmg",
    "    sha512: alpha-dmg==",
    "    size: 200",
    "path: AgentsAnywhereAlpha-3.0.0-alpha.2-mac-arm64.zip",
    "sha512: alpha-zip==",
    "releaseDate: '2026-12-18T00:00:00.000Z'",
  ].join("\n");

  const mockFetch: typeof fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    fetchedUrls.push(url);
    if (url.endsWith("/releases.atom")) {
      return new Response(atomXml, { status: 200, headers: { "content-type": "application/atom+xml" } });
    }
    if (url.includes("/releases/download/v3.0.0-alpha.2/alpha-mac.yml")) {
      return new Response(alphaMacYml, { status: 200, headers: { "content-type": "text/yaml" } });
    }
    if (url.endsWith("/healthz")) {
      return new Response(
        JSON.stringify({ version: "3.0.0", desktop_latest_version: "3.0.0-beta.12" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("not found", { status: 404 });
  };

  const service = new DesktopUpdateService({
    directory: tmpDir,
    currentVersion: "3.0.0-alpha.1",
    serverVersion: "3.0.0-alpha.1",
    channel: "alpha",
    defaultControlUrl: "https://alpha.agents-anywhere.com/api/control",
    platform: "darwin",
    arch: "arm64",
    isPackaged: true,
    config: {
      feedUrl: "https://www.agents-anywhere.com/v3-alpha",
      github: { owner: "anywhere-labs", repo: "Agents-Anywhere" },
    },
    initialAutoDownload: false,
    initialAllowPrerelease: false,
    autoUpdater: mockAutoUpdater,
    fetcher: mockFetch,
    openInstaller: async () => {},
    onState: () => {},
  });
  await service.syncSession("https://alpha.agents-anywhere.com/api/control");

  // Alpha must keep allowPrerelease locked to true even if caller tries to disable it.
  assert.equal(service.getState().allowPrerelease, true);
  service.setPreferences({ allowPrerelease: false });
  assert.equal(service.getState().allowPrerelease, true);

  const state = await service.check({ manual: true });
  assert.equal(state.status, "available");
  assert.equal(state.latestVersion, "3.0.0-alpha.2");
  assert.equal(state.mode, "installer");

  // Verify every configured feed and every YAML fetch stayed strictly on the `alpha` channel.
  for (const cfg of configuredFeeds) {
    assert.equal(cfg.provider, "generic", "alpha must never use generic GitHub latest provider");
    if (cfg.provider === "generic") {
      assert.equal(cfg.channel, "alpha");
    }
  }
  assert.equal(
    fetchedUrls.some((u) => /\/(latest|beta)-mac\.yml/i.test(u)),
    false,
    `alpha must never fetch latest-mac.yml or beta-mac.yml, fetched: ${fetchedUrls.join(", ")}`,
  );
  assert.equal(
    fetchedUrls.some((u) => u.includes("/releases/download/v3.0.0-alpha.2/alpha-mac.yml")),
    true,
  );
  service.dispose();

  // Also verify a misconfigured feed or /healthz returning Stable/Beta is rejected by Alpha.
  const crossChannelService = new DesktopUpdateService({
    directory: tmpDir,
    currentVersion: "3.0.0-alpha.1",
    serverVersion: "3.0.0-alpha.1",
    channel: "alpha",
    defaultControlUrl: "https://alpha.agents-anywhere.com/api/control",
    platform: "darwin",
    arch: "arm64",
    isPackaged: true,
    config: {
      feedUrl: "https://www.agents-anywhere.com/v3-alpha",
    },
    initialAutoDownload: false,
    initialAllowPrerelease: true,
    autoUpdater: {
      configure() {},
      async checkForUpdates() {
        return { version: "3.0.0-beta.12" };
      },
      async downloadUpdate() {},
      quitAndInstall() {},
      onDownloadProgress: () => () => {},
      onUpdateDownloaded: () => () => {},
      onError: () => () => {},
    },
    fetcher: mockFetch,
    openInstaller: async () => {},
    onState: () => {},
  });
  await crossChannelService.syncSession("https://alpha.agents-anywhere.com/api/control");
  const blockedState = await crossChannelService.check({ manual: true });
  assert.equal(blockedState.status, "upToDate");
  assert.equal(blockedState.latestVersion, "3.0.0-alpha.1");
  crossChannelService.dispose();
});
