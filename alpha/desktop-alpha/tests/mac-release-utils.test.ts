import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

interface MacReleaseUtilsModule {
  isExcludedConnectorPackage(name: string): boolean;
  resolveCodexBridgeSourceDir(desktopRoot: string, options?: { env?: Record<string, string | undefined> }): string;
  findMacUpdateManifestPaths(releaseDir: string): string[];
  computeSha512Base64(filePath: string): Promise<string>;
  syncMacUpdateManifest(
    ymlPath: string,
    releaseDir: string,
  ): Promise<{ manifestPath: string; updatedFiles: Array<{ file: string; previousSize: number; size: number }> }>;
  verifyMacUpdateManifest(
    ymlPath: string,
    releaseDir: string,
  ): Promise<Array<{ file: string; size: number }>>;
  resolveActoolBinDir(
    env?: Record<string, string | undefined>,
    options?: { exists?: (p: string) => boolean; listApplications?: () => string[] },
  ): string | null;
  withActoolOnPath(
    env?: Record<string, string | undefined>,
    options?: { exists?: (p: string) => boolean; listApplications?: () => string[] },
  ): Record<string, string | undefined>;
}

const here = path.dirname(fileURLToPath(import.meta.url));
const moduleUrl = pathToFileURL(path.resolve(here, "..", "..", "scripts", "mac-release-utils.mjs")).href;
const mod = (await import(moduleUrl)) as MacReleaseUtilsModule;

test("isExcludedConnectorPackage excludes platform Claude SDK binaries while keeping JS SDK and other native packages", () => {
  assert.equal(mod.isExcludedConnectorPackage("@anthropic-ai/claude-agent-sdk"), false);
  assert.equal(mod.isExcludedConnectorPackage("@anthropic-ai/claude-agent-sdk-darwin-arm64"), true);
  assert.equal(mod.isExcludedConnectorPackage("@anthropic-ai/claude-agent-sdk-darwin-x64"), true);
  assert.equal(mod.isExcludedConnectorPackage("@anthropic-ai/claude-agent-sdk-win32-x64"), true);
  assert.equal(mod.isExcludedConnectorPackage("@anthropic-ai/claude-agent-sdk-linux-x64"), true);
  assert.equal(mod.isExcludedConnectorPackage("meshcall-router-darwin-arm64"), false);
  assert.equal(mod.isExcludedConnectorPackage("@lydell/node-pty-darwin-arm64"), false);
  assert.equal(mod.isExcludedConnectorPackage("@corsair-dev/frpc-darwin-arm64"), false);
});

test("resolveCodexBridgeSourceDir pins Stable and Alpha Desktop to their own channel bridge source", () => {
  const repoRoot = path.resolve(os.tmpdir(), "aa-codex-bridge-layout");
  assert.equal(
    mod.resolveCodexBridgeSourceDir(path.join(repoRoot, "desktop-v3"), { env: {} }),
    path.join(repoRoot, "codex-bridge"),
  );
  assert.equal(
    mod.resolveCodexBridgeSourceDir(path.join(repoRoot, "alpha", "desktop-alpha"), { env: {} }),
    path.join(repoRoot, "alpha", "codex-bridge-alpha"),
  );
  // Explicit AA_CODEX_BRIDGE_SRC override wins over layout defaults.
  assert.equal(
    mod.resolveCodexBridgeSourceDir(path.join(repoRoot, "alpha", "desktop-alpha"), {
      env: { AA_CODEX_BRIDGE_SRC: path.join(repoRoot, "custom-bridge") },
    }),
    path.join(repoRoot, "custom-bridge"),
  );
});

test("syncMacUpdateManifest updates post-staple zip & dmg hashes/sizes and verifyMacUpdateManifest enforces exact match", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aa-mac-manifest-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const zipName = "AgentsAnywhere-3.0.0-beta.6-mac-universal.zip";
  const dmgName = "AgentsAnywhere-3.0.0-beta.6-mac-universal.dmg";
  const zipBytes = Buffer.from("post-staple-zip-bytes-with-ticket");
  const dmgBytes = Buffer.from("post-staple-dmg-bytes-with-ticket-attached");
  writeFileSync(path.join(dir, zipName), zipBytes);
  writeFileSync(path.join(dir, dmgName), dmgBytes);

  const ymlPath = path.join(dir, "beta-mac.yml");
  writeFileSync(
    ymlPath,
    [
      "version: 3.0.0-beta.6",
      "files:",
      `  - url: ${zipName}`,
      "    sha512: STALE_ZIP_SHA==",
      "    size: 10",
      `  - url: ${dmgName}`,
      "    sha512: STALE_DMG_SHA==",
      "    size: 20",
      `path: ${zipName}`,
      "sha512: STALE_ZIP_SHA==",
      "releaseDate: '2026-12-12T12:00:00.000Z'",
      "",
    ].join("\n"),
    "utf8",
  );

  assert.deepEqual(mod.findMacUpdateManifestPaths(dir), [ymlPath]);

  await assert.rejects(() => mod.verifyMacUpdateManifest(ymlPath, dir), /hash\/size mismatch/);

  const synced = await mod.syncMacUpdateManifest(ymlPath, dir);
  assert.equal(synced.updatedFiles.length, 2);

  const expectedZipSha = createHash("sha512").update(zipBytes).digest("base64");
  const expectedDmgSha = createHash("sha512").update(dmgBytes).digest("base64");
  const updatedYml = readFileSync(ymlPath, "utf8");
  assert.match(updatedYml, new RegExp(`sha512: ${expectedZipSha.replace(/[+/=]/g, "\\$&")}`));
  assert.match(updatedYml, new RegExp(`sha512: ${expectedDmgSha.replace(/[+/=]/g, "\\$&")}`));
  assert.match(updatedYml, new RegExp(`size: ${zipBytes.length}`));
  assert.match(updatedYml, new RegExp(`size: ${dmgBytes.length}`));
  assert.match(updatedYml, new RegExp(`^sha512: ${expectedZipSha.replace(/[+/=]/g, "\\$&")}$`, "m"));

  const verified = await mod.verifyMacUpdateManifest(ymlPath, dir);
  assert.deepEqual(verified, [
    { file: zipName, size: zipBytes.length },
    { file: dmgName, size: dmgBytes.length },
  ]);

  // Corrupting a file after sync causes verifyMacUpdateManifest to fail.
  writeFileSync(path.join(dir, dmgName), Buffer.from("tampered"));
  await assert.rejects(() => mod.verifyMacUpdateManifest(ymlPath, dir), /hash\/size mismatch/);
});

test("withActoolOnPath prepends Xcode usr/bin and ignores the /usr/bin/actool xcrun stub", () => {
  const xcodeActoolDir = "/Applications/Xcode.app/Contents/Developer/usr/bin";
  const exists = (p: string) =>
    p === "/usr/bin/actool" || p === path.join(xcodeActoolDir, "actool");

  const resolved = mod.resolveActoolBinDir({ PATH: "/usr/bin:/bin" }, { exists, listApplications: () => [] });
  assert.equal(resolved, xcodeActoolDir);

  const updated = mod.withActoolOnPath({ PATH: "/usr/bin:/bin" }, { exists, listApplications: () => [] });
  assert.equal(updated.PATH, `${xcodeActoolDir}${path.delimiter}/usr/bin:/bin`);
  assert.equal(updated.DEVELOPER_DIR, "/Applications/Xcode.app/Contents/Developer");

  // Already on PATH (real Xcode dir) → untouched.
  const already = mod.withActoolOnPath(
    { PATH: `${xcodeActoolDir}${path.delimiter}/usr/bin` },
    { exists, listApplications: () => [] },
  );
  assert.equal(already.PATH, `${xcodeActoolDir}${path.delimiter}/usr/bin`);

  // DEVELOPER_DIR takes precedence over /Applications/Xcode.app.
  const customDev = "/opt/Xcode-27.app/Contents/Developer";
  const customBin = path.join(customDev, "usr", "bin");
  const customResolved = mod.resolveActoolBinDir(
    { PATH: "/usr/bin", DEVELOPER_DIR: customDev },
    { exists: (p) => p === "/usr/bin/actool" || p === path.join(customBin, "actool") || p === path.join(xcodeActoolDir, "actool"), listApplications: () => [] },
  );
  assert.equal(customResolved, customBin);
});

test("Desktop v3 icon packaging follows Apple Icon Composer (.icon) on macOS and full-bleed multi-size .ico on Windows", () => {
  const desktopRoot = path.resolve(here, "..", "..");
  const pkg = JSON.parse(readFileSync(path.join(desktopRoot, "package.json"), "utf8")) as {
    build: { mac: { icon: string }; win: { icon: string }; linux: { icon: string } };
  };
  assert.equal(pkg.build.mac.icon, "resources/AppIcon.icon");
  assert.equal(pkg.build.win.icon, "resources/icon.ico");
  assert.equal(pkg.build.linux.icon, "resources/icon.png");
  assert.equal(existsSync(path.join(desktopRoot, "resources", "AppIcon.icon", "icon.json")), true);

  // Verify Windows icon.ico contains all 7 crisp standard sizes (16, 24, 32, 48, 64, 128, 256).
  const ico = readFileSync(path.join(desktopRoot, "resources", "icon.ico"));
  assert.equal(ico.readUInt16LE(0), 0);
  assert.equal(ico.readUInt16LE(2), 1);
  const count = ico.readUInt16LE(4);
  const sizes: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const w = ico.readUInt8(6 + i * 16);
    sizes.push(w === 0 ? 256 : w);
  }
  assert.deepEqual(sizes, [16, 24, 32, 48, 64, 128, 256]);
});

test("multi-Team-ID macOS signing slot & Windows multi-publisherName config build valid requirements and scope macOS requirements to top-level .app only", async () => {
  const desktopRoot = path.resolve(here, "..", "..");
  const signingConfigUrl = pathToFileURL(path.join(desktopRoot, "scripts", "signing-config.mjs")).href;
  const signingMod = (await import(signingConfigUrl)) as {
    parseTeamIdFromIdentity(identity: string | null): string | null;
    buildMacDesignatedRequirement(input: { appId: string; teamIds: string[] }): string;
    resolveMacSigningTrust(input: {
      configTeamIds?: string[];
      envValue?: string;
      identity?: string | null;
      appId?: string;
    }): {
      identityTeamId: string | null;
      explicitTeamIds: string[];
      teamIds: string[];
      shouldInjectRequirement: boolean;
      designatedRequirement: string | null;
    };
    resolveWindowsTrustedPublisherNames(input: {
      configPublisherNames?: string[];
      envValue?: string;
    }): string[];
    buildWindowsPublisherBuilderArgs(names: string[]): string[];
  };

  // config.json exposes default empty signing trust slots.
  const cfg = JSON.parse(readFileSync(path.join(desktopRoot, "config.json"), "utf8")) as {
    signing?: { macTeamIds?: string[]; winPublisherNames?: string[] };
  };
  assert.deepEqual(cfg.signing, { macTeamIds: [], winPublisherNames: [] });

  assert.equal(
    signingMod.parseTeamIdFromIdentity("Developer ID Application: Personal Dev (ABCD1234EF)"),
    "ABCD1234EF",
  );
  assert.equal(signingMod.parseTeamIdFromIdentity("CSC_LINK"), null);

  // Default empty slots + single signing identity -> do not override default Apple signing.
  const defaultTrust = signingMod.resolveMacSigningTrust({
    configTeamIds: [],
    envValue: "",
    identity: "Developer ID Application: Personal Dev (ABCD1234EF)",
  });
  assert.equal(defaultTrust.shouldInjectRequirement, false);
  assert.equal(defaultTrust.designatedRequirement, null);
  assert.deepEqual(defaultTrust.teamIds, ["ABCD1234EF"]);

  // Merging identity Team ID + config + env deduplicates and builds a valid Designated Requirement.
  const multiTrust = signingMod.resolveMacSigningTrust({
    configTeamIds: ["WXYZ987654"],
    envValue: "ABCD1234EF, QWER112233",
    identity: "Developer ID Application: Personal Dev (ABCD1234EF)",
    appId: "dev.agentsanywhere.desktop.v3",
  });
  assert.equal(multiTrust.shouldInjectRequirement, true);
  assert.deepEqual(multiTrust.teamIds, ["ABCD1234EF", "WXYZ987654", "QWER112233"]);
  assert.equal(
    multiTrust.designatedRequirement,
    'designated => identifier "dev.agentsanywhere.desktop.v3" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] and certificate leaf[field.1.2.840.113635.100.6.1.13] and (certificate leaf[subject.OU] = "ABCD1234EF" or certificate leaf[subject.OU] = "WXYZ987654" or certificate leaf[subject.OU] = "QWER112233")',
  );

  // Invalid Team ID fails fast.
  assert.throws(
    () =>
      signingMod.resolveMacSigningTrust({
        configTeamIds: ["bad-team"],
      }),
    /Invalid Apple Team ID/,
  );

  // On macOS, validate syntax directly against Apple's `csreq` compiler.
  if (process.platform === "darwin" && multiTrust.designatedRequirement) {
    const csreq = spawnSync("csreq", ["-r", "-", "-t"], {
      input: multiTrust.designatedRequirement,
      encoding: "utf8",
    });
    assert.equal(csreq.status, 0, `csreq rejected requirement: ${csreq.stderr}`);
    assert.match(csreq.stdout, /ABCD1234EF/);
    assert.match(csreq.stdout, /WXYZ987654/);
    assert.match(csreq.stdout, /QWER112233/);
  }

  // Custom mac-sign.cjs hook MUST attach requirements ONLY to the top-level `.app` bundle,
  // never to Helper.app, orches, frpc, or nested Mach-O binaries.
  const req = createRequire(import.meta.url);
  const macSign = req(path.join(desktopRoot, "scripts", "mac-sign.cjs")) as {
    buildTopLevelSignOptions: (
      opts: { app: string; optionsForFile?: (filePath: string) => Record<string, unknown> },
      requirement: string,
    ) => { optionsForFile: (filePath: string) => Record<string, unknown> };
  };
  const appPath = "/tmp/release/mac-universal/Agents Anywhere.app";
  const wrapped = macSign.buildTopLevelSignOptions(
    {
      app: appPath,
      optionsForFile: () => ({ entitlements: "/tmp/ent.plist", hardenedRuntime: true }),
    },
    multiTrust.designatedRequirement!,
  );
  const topOpts = wrapped.optionsForFile(appPath);
  assert.equal(topOpts.requirements, `=${multiTrust.designatedRequirement}`);
  assert.equal(topOpts.hardenedRuntime, true);

  for (const nested of [
    `${appPath}/Contents/Frameworks/Agents Anywhere Helper.app`,
    `${appPath}/Contents/Resources/connector/bin/node-darwin-arm64`,
    `${appPath}/Contents/Resources/connector/bin/codex-bridge-darwin-arm64`,
    `${appPath}/Contents/Resources/connector/node_modules/@corsair-dev/frpc-darwin-arm64/frpc`,
    `${appPath}/Contents/Resources/app.asar.unpacked/nested.app`,
  ]) {
    const nestedOpts = wrapped.optionsForFile(nested);
    assert.equal(
      nestedOpts.requirements,
      undefined,
      `nested binary must not inherit top-level identifier requirement: ${nested}`,
    );
    assert.equal(nestedOpts.entitlements, "/tmp/ent.plist");
  }

  // Windows multi-publisherName merging & CLI flag serialization.
  const winNames = signingMod.resolveWindowsTrustedPublisherNames({
    configPublisherNames: ["Personal Dev LLC"],
    envValue: "Personal Dev LLC, Anywhere Labs Inc.",
  });
  assert.deepEqual(winNames, ["Personal Dev LLC", "Anywhere Labs Inc."]);
  assert.deepEqual(signingMod.buildWindowsPublisherBuilderArgs(winNames), [
    "--config.win.signtoolOptions.publisherName=Personal Dev LLC",
    "--config.win.signtoolOptions.publisherName=Anywhere Labs Inc.",
  ]);

  // JSON array env value preserves full X.509 Distinguished Names containing commas.
  const dnNames = signingMod.resolveWindowsTrustedPublisherNames({
    envValue: JSON.stringify(["CN=Personal Dev, O=Personal Dev, C=US", "CN=Anywhere Labs, O=Anywhere Labs, C=US"]),
  });
  assert.deepEqual(dnNames, [
    "CN=Personal Dev, O=Personal Dev, C=US",
    "CN=Anywhere Labs, O=Anywhere Labs, C=US",
  ]);
});

test("bundled Node helpers plan host fast-path, env overrides, standalone check, and cross-arch download cleanly", async () => {
  const mod = (await import(moduleUrl)) as {
    bundledNodeBinaryName(platform: string, arch: string): string;
    isStandardNodeRuntime(opts: { versions?: Record<string, string>; execPath?: string }): boolean;
    isStandaloneNodeBinary(
      binPath: string,
      opts?: {
        platform?: string;
        resolveRealpath?: (p: string) => string;
        statFile?: (p: string) => { isFile(): boolean; size: number };
        inspectDylibs?: (p: string) => string | null;
      },
    ): boolean;
    resolveNodeDistSpec(
      nodeVersion: string,
      platform: string,
      arch: string,
      opts?: { env?: Record<string, string> },
    ): { filename: string; url: string; shasumsUrl: string; innerBinPath: string; archiveKind: string };
    parseNodeShasum(text: string, filename: string): string | null;
    resolveBundledNodePlan(opts: {
      targets: Array<{ platform: string; arch: string }>;
      hostPlatform: string;
      hostArch: string;
      hostExecPath: string;
      hostVersions: Record<string, string>;
      env: Record<string, string>;
      exists: (p: string) => boolean;
      isStandalone?: (p: string, platform: string) => boolean;
    }): Array<{ platform: string; arch: string; outName: string; source: string; path?: string; version?: string; reason?: string }>;
  };

  assert.equal(mod.bundledNodeBinaryName("darwin", "arm64"), "node-darwin-arm64");
  assert.equal(mod.bundledNodeBinaryName("win32", "x64"), "node-win32-x64.exe");

  assert.equal(mod.isStandardNodeRuntime({ versions: { node: "22.23.2" }, execPath: "/opt/homebrew/bin/node" }), true);
  assert.equal(
    mod.isStandardNodeRuntime({ versions: { node: "22.23.2", electron: "45.5.0" }, execPath: "/Applications/Electron.app/Contents/MacOS/Electron" }),
    false,
  );

  // Rejects Homebrew shared-lib 130 KiB stub and @rpath/libnode dylibs; accepts self-contained official Node
  assert.equal(
    mod.isStandaloneNodeBinary("/opt/homebrew/bin/node", {
      platform: "darwin",
      resolveRealpath: (p) => p,
      statFile: () => ({ isFile: () => true, size: 130 * 1024 }),
    }),
    false,
  );
  assert.equal(
    mod.isStandaloneNodeBinary("/opt/homebrew/bin/node", {
      platform: "darwin",
      resolveRealpath: (p) => p,
      statFile: () => ({ isFile: () => true, size: 90 * 1024 * 1024 }),
      inspectDylibs: () => "/opt/homebrew/bin/node:\n\t@rpath/libnode.147.dylib (compatibility version 0.0.0)\n",
    }),
    false,
  );
  assert.equal(
    mod.isStandaloneNodeBinary("/Users/dev/.nvm/versions/node/v22.23.2/bin/node", {
      platform: "darwin",
      resolveRealpath: (p) => p,
      statFile: () => ({ isFile: () => true, size: 95 * 1024 * 1024 }),
      inspectDylibs: () =>
        "/Users/dev/.nvm/versions/node/v22.23.2/bin/node:\n\t/usr/lib/libc++.1.dylib\n\t/usr/lib/libSystem.B.dylib\n",
    }),
    true,
  );

  const darwinSpec = mod.resolveNodeDistSpec("v22.23.2", "darwin", "x64");
  assert.equal(darwinSpec.filename, "node-v22.23.2-darwin-x64.tar.gz");
  assert.equal(darwinSpec.innerBinPath, "node-v22.23.2-darwin-x64/bin/node");
  assert.equal(darwinSpec.archiveKind, "tar.gz");

  const winSpec = mod.resolveNodeDistSpec("22.23.2", "win32", "x64");
  assert.equal(winSpec.filename, "node-v22.23.2-win-x64.zip");
  assert.equal(winSpec.innerBinPath, "node-v22.23.2-win-x64/node.exe");

  const sha = "a".repeat(64);
  assert.equal(
    mod.parseNodeShasum(`${sha}  node-v22.23.2-darwin-x64.tar.gz\n`, "node-v22.23.2-darwin-x64.tar.gz"),
    sha,
  );
  assert.equal(mod.parseNodeShasum(`${sha}  other.tar.gz\n`, "node-v22.23.2-darwin-x64.tar.gz"), null);

  // Offline host fast-path: same arch uses standalone host Node directly, cross arch skips unless download enabled
  const offlineUniversal = mod.resolveBundledNodePlan({
    targets: [
      { platform: "darwin", arch: "arm64" },
      { platform: "darwin", arch: "x64" },
    ],
    hostPlatform: "darwin",
    hostArch: "arm64",
    hostExecPath: "/Users/dev/.nvm/versions/node/v22.23.2/bin/node",
    hostVersions: { node: "22.23.2" },
    env: {},
    exists: (p) => p === "/Users/dev/.nvm/versions/node/v22.23.2/bin/node",
    isStandalone: () => true,
  });
  assert.equal(offlineUniversal[0]?.source, "host");
  assert.equal(offlineUniversal[1]?.source, "skip");
  assert.equal(offlineUniversal[1]?.reason, "cross-arch-download-disabled");

  // Dynamically-linked host Node (Homebrew stub) is skipped offline and falls through to download when enabled
  const homebrewOffline = mod.resolveBundledNodePlan({
    targets: [{ platform: "darwin", arch: "arm64" }],
    hostPlatform: "darwin",
    hostArch: "arm64",
    hostExecPath: "/opt/homebrew/bin/node",
    hostVersions: { node: "26.11.1" },
    env: {},
    exists: () => true,
    isStandalone: () => false,
  });
  assert.equal(homebrewOffline[0]?.source, "skip");
  assert.equal(homebrewOffline[0]?.reason, "host-node-not-standalone");

  // With AA_BUNDLED_NODE_DOWNLOAD=1, cross-arch resolves to official download while host stays fast-path
  const releaseUniversal = mod.resolveBundledNodePlan({
    targets: [
      { platform: "darwin", arch: "arm64" },
      { platform: "darwin", arch: "x64" },
    ],
    hostPlatform: "darwin",
    hostArch: "arm64",
    hostExecPath: "/Users/dev/.nvm/versions/node/v22.23.2/bin/node",
    hostVersions: { node: "22.23.2" },
    env: { AA_BUNDLED_NODE_DOWNLOAD: "1" },
    exists: (p) => p === "/Users/dev/.nvm/versions/node/v22.23.2/bin/node",
    isStandalone: () => true,
  });
  assert.equal(releaseUniversal[0]?.source, "host");
  assert.equal(releaseUniversal[1]?.source, "download");
  assert.equal(releaseUniversal[1]?.version, "22.23.2");

  // Explicit AA_BUNDLED_NODE_BIN takes top priority
  const envOverride = mod.resolveBundledNodePlan({
    targets: [{ platform: "linux", arch: "x64" }],
    hostPlatform: "linux",
    hostArch: "x64",
    hostExecPath: "/usr/bin/node",
    hostVersions: { node: "22.23.2" },
    env: { AA_BUNDLED_NODE_BIN: "/custom/node" },
    exists: (p) => p === "/custom/node" || p === "/usr/bin/node",
    isStandalone: () => true,
  });
  assert.equal(envOverride[0]?.source, "env");
  assert.equal(envOverride[0]?.path, path.resolve("/custom/node"));

  // Bundled standard Node inside an .app bundle is recognized as standard Node (not Electron)
  assert.equal(
    mod.isStandardNodeRuntime({
      versions: { node: "22.23.2" },
      execPath: "/Applications/Agents Anywhere Alpha.app/Contents/Resources/connector/bin/node-darwin-arm64",
    }),
    true,
  );
});

test("resolveNodeArchiveExtractCommand avoids MSYS2 GNU tar on Windows .zip and falls back safely to PowerShell Expand-Archive", async () => {
  const mod = (await import(moduleUrl)) as {
    resolveNodeDistSpec(nodeVersion: string, platform: string, arch: string): {
      archiveKind: string;
      innerBinPath: string;
    };
    resolveNodeArchiveExtractCommand(
      spec: { archiveKind: string; innerBinPath: string },
      archivePath: string,
      extractDir: string,
      opts?: { hostPlatform?: string; env?: Record<string, string>; exists?: (p: string) => boolean },
    ): { command: string; args: string[] };
  };

  const winSpec = mod.resolveNodeDistSpec("22.23.2", "win32", "arm64");

  // Windows with System32\tar.exe present -> explicitly invokes Windows bsdtar (never Git Bash GNU tar on PATH)
  const winTar = mod.resolveNodeArchiveExtractCommand(
    winSpec,
    "C:\\tmp\\node-v22.23.2-win-arm64.zip",
    "C:\\tmp\\out",
    {
      hostPlatform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      exists: (p) => p === "C:\\Windows\\System32\\tar.exe",
    },
  );
  assert.equal(winTar.command, "C:\\Windows\\System32\\tar.exe");
  assert.deepEqual(winTar.args, [
    "-xf",
    "C:\\tmp\\node-v22.23.2-win-arm64.zip",
    "-C",
    "C:\\tmp\\out",
    "node-v22.23.2-win-arm64/node.exe",
  ]);

  // Windows without System32\tar.exe -> PowerShell Expand-Archive with -LiteralPath and escaped single quotes
  const winPs = mod.resolveNodeArchiveExtractCommand(
    winSpec,
    "C:\\dev's [tmp]\\node-v22.23.2-win-arm64.zip",
    "C:\\dev's [tmp]\\extract",
    {
      hostPlatform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      exists: (p) => p === "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    },
  );
  assert.equal(winPs.command, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  assert.equal(winPs.args[0], "-NoLogo");
  assert.match(
    winPs.args.at(-1) ?? "",
    /Expand-Archive -LiteralPath 'C:\\dev''s \[tmp\]\\node-v22\.23\.2-win-arm64\.zip' -DestinationPath 'C:\\dev''s \[tmp\]\\extract' -Force/,
  );

  // macOS tar.gz and Linux tar.xz
  const macSpec = mod.resolveNodeDistSpec("22.23.2", "darwin", "arm64");
  assert.deepEqual(
    mod.resolveNodeArchiveExtractCommand(macSpec, "/tmp/node.tar.gz", "/tmp/out", { hostPlatform: "darwin" }),
    { command: "tar", args: ["-xzf", "/tmp/node.tar.gz", "-C", "/tmp/out", macSpec.innerBinPath] },
  );
  const linuxSpec = mod.resolveNodeDistSpec("22.23.2", "linux", "x64");
  assert.deepEqual(
    mod.resolveNodeArchiveExtractCommand(linuxSpec, "/tmp/node.tar.xz", "/tmp/out", { hostPlatform: "linux" }),
    { command: "tar", args: ["-xJf", "/tmp/node.tar.xz", "-C", "/tmp/out", linuxSpec.innerBinPath] },
  );
});

test("resolveDistBuildEnvironment defaults AA_BUNDLED_NODE_DOWNLOAD=1 for all dist builds and enforces AA_REQUIRE_BUNDLED_NODE=1 when signed", async () => {
  const mod = (await import(moduleUrl)) as {
    resolveDistBuildEnvironment(opts: {
      cleanEnvironment?: Record<string, string>;
      universalMac?: boolean;
      targetArch?: string;
      signed?: boolean;
    }): Record<string, string>;
    verifyPackagedConnectorArtifacts(opts: {
      connectorDir: string;
      platform: string;
      universal?: boolean;
      targetArch?: string;
      requireBundledNode?: boolean;
      exists?: (p: string) => boolean;
      statFile?: (p: string) => { mode: number };
    }): { ok: boolean; errors: string[] };
  };

  // Same-arch signed macOS build on a Homebrew Node host must enable download AND require bundled node upfront
  const sameArchSigned = mod.resolveDistBuildEnvironment({
    cleanEnvironment: { PATH: "/opt/homebrew/bin:/usr/bin" },
    universalMac: false,
    targetArch: "arm64",
    signed: true,
  });
  assert.equal(sameArchSigned.AA_BUNDLED_NODE_DOWNLOAD, "1");
  assert.equal(sameArchSigned.AA_REQUIRE_BUNDLED_NODE, "1");
  assert.equal(sameArchSigned.AA_DESKTOP_TARGET_ARCH, "arm64");

  // Same-arch unsigned build still defaults AA_BUNDLED_NODE_DOWNLOAD=1 unless explicitly set to "0"
  const unsignedDefault = mod.resolveDistBuildEnvironment({
    cleanEnvironment: {},
    universalMac: false,
    targetArch: "arm64",
    signed: false,
  });
  assert.equal(unsignedDefault.AA_BUNDLED_NODE_DOWNLOAD, "1");
  assert.equal(unsignedDefault.AA_REQUIRE_BUNDLED_NODE, undefined);

  const explicitDisabled = mod.resolveDistBuildEnvironment({
    cleanEnvironment: { AA_BUNDLED_NODE_DOWNLOAD: "0", AA_REQUIRE_BUNDLED_NODE: "0" },
    universalMac: false,
    targetArch: "arm64",
    signed: true,
  });
  assert.equal(explicitDisabled.AA_BUNDLED_NODE_DOWNLOAD, "0");
  assert.equal(explicitDisabled.AA_REQUIRE_BUNDLED_NODE, "0");

  // verifyPackagedConnectorArtifacts catches missing plugin-host-worker.mjs and missing required bundled node
  const baseDir = "/tmp/fake-connector";
  const allPresent = new Set([
    path.join(baseDir, "desktop-entry.mjs"),
    path.join(baseDir, "cli-entry.mjs"),
    path.join(baseDir, "dist", "src", "cli-bundle.mjs"),
    path.join(baseDir, "dist", "src", "orches-bundle.mjs"),
    path.join(baseDir, "dist", "src", "plugin-host-worker.mjs"),
    path.join(baseDir, "bin", "node-darwin-arm64"),
  ]);
  assert.equal(
    mod.verifyPackagedConnectorArtifacts({
      connectorDir: baseDir,
      platform: "mac",
      targetArch: "arm64",
      requireBundledNode: true,
      exists: (p) => allPresent.has(p),
      statFile: () => ({ mode: 0o100755 }),
    }).ok,
    true,
  );

  allPresent.delete(path.join(baseDir, "dist", "src", "plugin-host-worker.mjs"));
  const missingWorker = mod.verifyPackagedConnectorArtifacts({
    connectorDir: baseDir,
    platform: "mac",
    targetArch: "arm64",
    requireBundledNode: true,
    exists: (p) => allPresent.has(p),
    statFile: () => ({ mode: 0o100755 }),
  });
  assert.equal(missingWorker.ok, false);
  assert.ok(missingWorker.errors.some((e) => e.includes("plugin-host-worker.mjs")));
});
