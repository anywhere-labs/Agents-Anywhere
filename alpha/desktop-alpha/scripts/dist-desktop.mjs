#!/usr/bin/env node
/**
 * Credential-aware release entry point behind `yarn dist:mac` / `yarn dist:win` / `yarn dist:linux`.
 *
 * Order of operations (inherited from AA v2 and extended for v3 seamless `electron-updater` feeds):
 *
 * 1. Read and validate the signing / notarization environment (all-or-nothing).
 * 2. Build main process, `web-v3` static export, and bundled `connector-v3` with every secret stripped.
 * 3. Hand secrets to `electron-builder` only (produces `.dmg` + `.zip` + `latest-mac.yml` + `.blockmap`
 *    on macOS, NSIS `.exe` + `latest.yml` + `.blockmap` on Windows, AppImage/deb + `latest-linux.yml`
 *    on Linux).
 * 4. On notarized macOS releases, run a SINGLE Apple Notary submission on the enclosing `.dmg`
 *    (which notarizes the `.dmg`, inner `.app`, and all nested Mach-O binaries together), staple
 *    both `.dmg` and `.app`, rebuild the Squirrel.Mac `.zip` + `.zip.blockmap` from the stapled
 *    `.app`, sync `*-mac.yml` hashes/sizes, and verify `codesign --deep --strict` + `xcrun stapler`.
 */

import { spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  rmSync,
  statSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  findMacUpdateManifestPaths,
  isExcludedConnectorPackage,
  resolveDistBuildEnvironment,
  syncMacUpdateManifest,
  verifyMacUpdateManifest,
  verifyPackagedConnectorArtifacts,
  withActoolOnPath,
} from "./mac-release-utils.mjs";
import {
  applyKeychainIdentity,
  parseDeveloperIdIdentities,
  readMacReleaseCredentials,
  readWindowsReleaseCredentials,
  withoutReleaseSecrets,
} from "./release-credentials.mjs";
import {
  buildWindowsPublisherBuilderArgs,
  resolveMacSigningTrust,
  resolveWindowsTrustedPublisherNames,
} from "./signing-config.mjs";

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUTPUT_DIR = join(PROJECT_ROOT, "release");
const ARCH_FLAGS = new Set(["--arm64", "--x64", "--universal"]);
const PASSTHROUGH_FLAGS = new Set(["--dir"]);

function log(message) {
  console.log(`[dist] ${message}`);
}

function fail(message) {
  console.error(`[dist] ${message}`);
  process.exit(1);
}

function run(command, args, env, cwd = PROJECT_ROOT) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    stdio: "inherit",
    shell: process.platform === "win32" && command.endsWith(".cmd"),
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} exited with ${result.status ?? "null"}`);
  }
}

function locatePackagedMacApp(productName = readDesktopProductName()) {
  const macDirs = readdirSync(OUTPUT_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("mac") && !entry.name.endsWith("-temp"))
    .map((entry) => entry.name)
    .sort((a, b) => {
      if (a === "mac-universal") return -1;
      if (b === "mac-universal") return 1;
      return a.localeCompare(b);
    });
  return macDirs
    .map((name) => join(OUTPUT_DIR, name, `${productName}.app`))
    .find((candidate) => existsSync(candidate)) ?? null;
}

async function stapleWithRetry(targetPath, attempts = 4) {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const result = spawnSync("xcrun", ["stapler", "staple", targetPath], {
      cwd: PROJECT_ROOT,
      env: process.env,
      stdio: "inherit",
    });
    if (result.status === 0) return;
    if (attempt === attempts) {
      throw new Error(`xcrun stapler staple ${targetPath} failed after ${attempts} attempts (exit ${result.status ?? "null"})`);
    }
    log(`Stapler retry ${attempt}/${attempts - 1} for ${relative(PROJECT_ROOT, targetPath)} in 3s...`);
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 3000));
  }
}

function yarn(args, env) {
  run(process.platform === "win32" ? "corepack.cmd" : "corepack", ["yarn", ...args], env);
}

function electronBuilder(args, env) {
  const require = createRequire(import.meta.url);
  run(process.execPath, [require.resolve("electron-builder/cli.js"), ...args], env);
}

function parseArguments(argv) {
  const explicitPlatform = argv[0] === "mac" || argv[0] === "win" || argv[0] === "linux";
  const platform = explicitPlatform
    ? argv[0]
    : process.platform === "darwin"
      ? "mac"
      : process.platform === "win32"
        ? "win"
        : process.platform === "linux"
          ? "linux"
          : null;
  const flags = explicitPlatform ? argv.slice(1) : argv;
  if (platform !== "mac" && platform !== "win" && platform !== "linux") {
    fail("Usage: node scripts/dist-desktop.mjs <mac|win|linux> [--arm64|--x64|--universal] [--dir] [--skip-build]");
  }
  const archFlags = flags.filter((v) => ARCH_FLAGS.has(v));
  const passthrough = flags.filter((v) => PASSTHROUGH_FLAGS.has(v));
  const unknown = flags.filter(
    (v) => !ARCH_FLAGS.has(v) && !PASSTHROUGH_FLAGS.has(v) && v !== "--skip-build",
  );
  if (unknown.length > 0) fail(`Unknown argument(s): ${unknown.join(" ")}`);
  if (archFlags.length > 1) fail(`Choose one architecture flag, received ${archFlags.join(" ")}`);
  return {
    platform,
    archFlag: archFlags[0] ?? null,
    passthrough,
    skipBuild: flags.includes("--skip-build"),
  };
}

function resolveBuilderFlags({ platform, archFlag }) {
  if (platform === "win") {
    if (archFlag === "--universal") fail("--universal is macOS only");
    const arch = archFlag === "--arm64" ? "arm64" : "x64";
    return [`--${arch}`];
  }
  if (platform === "linux") {
    if (archFlag === "--universal") fail("--universal is macOS only");
    const arch = archFlag === "--arm64" ? "arm64" : archFlag === "--x64" ? "x64" : process.arch;
    return [`--${arch}`];
  }
  if (archFlag === "--universal" || !archFlag) return ["--universal"];
  const arch = archFlag === "--x64" || archFlag === "--arm64" ? archFlag.slice(2) : process.arch;
  if (arch !== "arm64" && arch !== "x64") fail(`Unsupported macOS architecture: ${arch}`);
  return [`--${arch}`];
}

function keychainDeveloperIdIdentity() {
  const result = spawnSync("security", ["find-identity", "-v", "-p", "codesigning"], {
    encoding: "utf8",
  });
  if (result.status !== 0) return null;
  return parseDeveloperIdIdentities(result.stdout ?? "")[0] ?? null;
}

function describeSigning(credentials, missingLabel) {
  const { source, identity } = credentials.signing;
  if (source === "none") return `none (${credentials.reason ?? missingLabel})`;
  if (source === "keychain" && identity === null) return "keychain (auto-discovered identity)";
  return `${source} (${identity})`;
}

function artifactPaths() {
  if (!existsSync(OUTPUT_DIR)) return [];
  return readdirSync(OUTPUT_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(dmg|exe|zip|pkg|AppImage|deb|yml|blockmap)$/.test(entry.name))
    .map((entry) => join(OUTPUT_DIR, entry.name))
    .sort();
}

function isMachO(filePath) {
  try {
    const fd = openSync(filePath, "r");
    const buf = Buffer.alloc(4);
    const bytesRead = readSync(fd, buf, 0, 4, 0);
    closeSync(fd);
    if (bytesRead < 4) return false;
    const magic = buf.readUInt32BE(0);
    return (
      magic === 0xfeedface ||
      magic === 0xcefaedfe ||
      magic === 0xfeedfacf ||
      magic === 0xcffaedfe ||
      magic === 0xcafebabe ||
      magic === 0xbebafeca
    );
  } catch {
    return false;
  }
}

function findMachOBinaries(rootDir) {
  if (!existsSync(rootDir)) return [];
  const results = [];
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        const st = statSync(full);
        if (st.size >= 4 && ((st.mode & 0o111) !== 0 || full.endsWith(".node") || full.endsWith(".dylib"))) {
          if (isMachO(full)) results.push(full);
        }
      }
    }
  }
  return results.sort();
}

function readDesktopSigningConfig() {
  try {
    const parsed = JSON.parse(readFileSync(join(PROJECT_ROOT, "config.json"), "utf8"));
    return {
      macTeamIds: Array.isArray(parsed?.signing?.macTeamIds) ? parsed.signing.macTeamIds : [],
      winPublisherNames: Array.isArray(parsed?.signing?.winPublisherNames)
        ? parsed.signing.winPublisherNames
        : [],
    };
  } catch {
    return { macTeamIds: [], winPublisherNames: [] };
  }
}

function readDesktopAppId() {
  try {
    const pkg = JSON.parse(readFileSync(join(PROJECT_ROOT, "package.json"), "utf8"));
    return typeof pkg?.build?.appId === "string" && pkg.build.appId.trim()
      ? pkg.build.appId.trim()
      : "dev.agentsanywhere.desktop.v3";
  } catch {
    return "dev.agentsanywhere.desktop.v3";
  }
}

function readDesktopProductName() {
  try {
    const pkg = JSON.parse(readFileSync(join(PROJECT_ROOT, "package.json"), "utf8"));
    return typeof pkg?.build?.productName === "string" && pkg.build.productName.trim()
      ? pkg.build.productName.trim()
      : "Agents Anywhere";
  } catch {
    return "Agents Anywhere";
  }
}

async function verifyMac({
  signed,
  notarized,
  universal,
  targetArch,
  dmgArtifact,
  expectedMacTeamIds = [],
  productName = readDesktopProductName(),
}) {
  const app = locatePackagedMacApp(productName);
  if (!app) {
    fail("The packaged application was not found under release/, so it could not be verified.");
  }

  if (universal) {
    const mainBinary = join(app, "Contents", "MacOS", productName);
    const lipo = spawnSync("lipo", ["-info", mainBinary], { encoding: "utf8" });
    const out = `${lipo.stdout ?? ""}${lipo.stderr ?? ""}`.trim();
    log(`Universal binary check: ${out}`);
    if (lipo.status !== 0 || !out.includes("x86_64") || !out.includes("arm64")) {
      fail(`Expected a Universal (x86_64 + arm64) main binary at ${mainBinary}, got: ${out}`);
    }
  }

  // Verify standard Apple app icon compilation (Icon Composer Assets.car + fallback icon.icns).
  const assetsCar = join(app, "Contents", "Resources", "Assets.car");
  const icnsFile = join(app, "Contents", "Resources", "icon.icns");
  const infoPlistPath = join(app, "Contents", "Info.plist");
  if (!existsSync(assetsCar)) {
    fail(`Packaged macOS app is missing compiled icon asset catalog: ${relative(app, assetsCar)}`);
  }
  if (!existsSync(icnsFile)) {
    fail(`Packaged macOS app is missing fallback icon: ${relative(app, icnsFile)}`);
  }
  const plistDump = spawnSync("plutil", ["-p", infoPlistPath], { encoding: "utf8" });
  if (plistDump.status !== 0 || !/"CFBundleIconName"\s*=>\s*"Icon"/.test(plistDump.stdout ?? "")) {
    fail(`Packaged macOS Info.plist is missing CFBundleIconName => "Icon"`);
  }
  log(`Verified Apple app icon catalog (${relative(app, assetsCar)}) and fallback (${relative(app, icnsFile)})`);

  const connectorDir = join(app, "Contents", "Resources", "connector");
  const anthropicScopeDir = join(connectorDir, "node_modules", "@anthropic-ai");
  if (existsSync(anthropicScopeDir)) {
    for (const entry of readdirSync(anthropicScopeDir, { withFileTypes: true })) {
      const fullPkgName = `@anthropic-ai/${entry.name}`;
      if (isExcludedConnectorPackage(fullPkgName)) {
        fail(`Packaged app unexpectedly contains excluded binary package: ${fullPkgName}`);
      }
    }
  }
  const expectedArches = universal ? ["arm64", "x64"] : [targetArch ?? process.arch];
  for (const arch of expectedArches) {
    const frpcBin = join(connectorDir, "node_modules", "@corsair-dev", `frpc-darwin-${arch}`, "frpc");
    if (!existsSync(frpcBin)) {
      fail(`Packaged app is missing bundled frpc binary: ${relative(app, frpcBin)}`);
    }
    const mode = statSync(frpcBin).mode;
    if ((mode & 0o111) === 0) {
      fail(`Bundled frpc binary is not executable (mode=${(mode & 0o777).toString(8)}): ${relative(app, frpcBin)}`);
    }
  }
  const connectorCheck = verifyPackagedConnectorArtifacts({
    connectorDir,
    platform: "mac",
    universal,
    targetArch: targetArch ?? process.arch,
    requireBundledNode: signed || process.env.AA_REQUIRE_BUNDLED_NODE === "1",
  });
  if (!connectorCheck.ok) {
    fail(`Packaged macOS app failed connector verification: ${connectorCheck.errors.join("; ")}`);
  }
  const connectorBinaries = findMachOBinaries(connectorDir);
  log(`Discovered ${connectorBinaries.length} native Mach-O binaries inside bundled connector`);

  if (!universal) {
    // A single-arch package must not carry another architecture's binaries (e.g. a cross-built x64
    // package picking up the arm64 runner's native packages).
    const expected = (targetArch ?? process.arch) === "x64" ? "x86_64" : "arm64";
    const mainBinary = join(app, "Contents", "MacOS", productName);
    for (const bin of [mainBinary, ...connectorBinaries]) {
      const lipo = spawnSync("lipo", ["-archs", bin], { encoding: "utf8" });
      const archs = (lipo.stdout ?? "").trim().split(/\s+/).filter(Boolean);
      if (lipo.status !== 0 || !archs.includes(expected)) {
        fail(`Expected ${expected} in ${relative(app, bin)}, got: ${archs.join(" ") || "unknown"}`);
      }
    }
    log(`Architecture check: main binary and ${connectorBinaries.length} connector binaries include ${expected}`);
  }

  if (!signed) {
    log("Artifact is unsigned; Gatekeeper will prompt on first launch and Squirrel.Mac auto-update will reject unsigned updates.");
    return;
  }

  for (const bin of connectorBinaries) {
    log(`Verifying signature: ${relative(app, bin)}`);
    run("codesign", ["--verify", "--strict", bin], process.env);
  }
  log(`Verifying deep code signature of ${app}`);
  run("codesign", ["--verify", "--deep", "--strict", "--verbose=2", app], process.env);
  const described = spawnSync("codesign", ["-dvv", app], { encoding: "utf8" });
  const authority = /Authority=([^\n]+)/.exec(`${described.stderr ?? ""}`)?.[1];
  log(`Signature authority: ${authority ?? "unknown"}`);

  if (expectedMacTeamIds.length > 0) {
    const reqDump = spawnSync("codesign", ["-d", "-r-", app], { encoding: "utf8" });
    const reqText = `${reqDump.stdout ?? ""}\n${reqDump.stderr ?? ""}`;
    for (const teamId of expectedMacTeamIds) {
      if (!reqText.includes(teamId)) {
        fail(`Packaged .app Designated Requirement is missing trusted Team ID ${teamId}: ${reqText.trim()}`);
      }
    }
    log(`Verified top-level .app Designated Requirement trusts Team ID(s): ${expectedMacTeamIds.join(", ")}`);
  }

  if (notarized) {
    log(`Verifying notarization ticket on ${app}`);
    run("xcrun", ["stapler", "validate", app], process.env);
    if (dmgArtifact) {
      log(`Verifying notarization ticket on ${dmgArtifact}`);
      run("xcrun", ["stapler", "validate", dmgArtifact], process.env);
    }
  }

  for (const manifestPath of findMacUpdateManifestPaths(OUTPUT_DIR)) {
    const verified = await verifyMacUpdateManifest(manifestPath, OUTPUT_DIR);
    log(`Verified update manifest ${relative(PROJECT_ROOT, manifestPath)} (${verified.map((v) => v.file).join(", ")})`);
  }
}

async function main() {
  const { platform, archFlag, passthrough, skipBuild } = parseArguments(process.argv.slice(2));
  if (platform === "mac" && process.platform !== "darwin") {
    fail("dist:mac must run on macOS: signing and notarization require the Keychain and notarytool.");
  }
  if (platform === "win" && process.platform !== "win32") {
    fail("dist:win must run on Windows: NSIS packaging and Authenticode signing run natively on Windows.");
  }

  const builderFlags = resolveBuilderFlags({ platform, archFlag });
  let credentials =
    platform === "mac"
      ? readMacReleaseCredentials(process.env)
      : platform === "win"
        ? readWindowsReleaseCredentials(process.env)
        : { environment: { ...process.env }, signing: { source: "none", identity: null }, notarization: "none", reason: null };

  if (platform === "mac" && credentials.signing.source === "keychain" && credentials.signing.identity === null) {
    // Auto-discovery would pick Apple Development certificates that fail notarization; restrict to Developer ID.
    credentials = applyKeychainIdentity(credentials, keychainDeveloperIdIdentity());
  }

  const cleanEnvironment = withoutReleaseSecrets(process.env);
  const signed = credentials.signing.source !== "none";
  const notarized = platform === "mac" && credentials.notarization !== "none";
  const signingConfig = readDesktopSigningConfig();
  const appId = readDesktopAppId();
  const productName = readDesktopProductName();
  const macSigningTrust =
    platform === "mac"
      ? resolveMacSigningTrust({
          configTeamIds: signingConfig.macTeamIds,
          envValue: process.env.MACOS_TRUSTED_TEAM_IDS ?? "",
          identity: credentials.signing.identity,
          appId,
        })
      : null;
  const winTrustedPublisherNames =
    platform === "win"
      ? resolveWindowsTrustedPublisherNames({
          configPublisherNames: signingConfig.winPublisherNames,
          envValue: process.env.WIN_TRUSTED_PUBLISHER_NAMES ?? "",
        })
      : [];

  if (platform === "mac") {
    log(`Signing: ${describeSigning(credentials, "no Developer ID credentials")}`);
    if (signed && macSigningTrust?.shouldInjectRequirement) {
      log(`Trusted macOS Team IDs (Designated Requirement): ${macSigningTrust.teamIds.join(", ")}`);
    }
    log(`Notarization: ${notarized ? credentials.notarization : "none — artifact stays unnotarized"}`);
  } else if (platform === "win") {
    log(`Signing: ${describeSigning(credentials, "no signing certificate")}`);
    if (winTrustedPublisherNames.length > 0) {
      log(`Trusted Windows publisher names: ${winTrustedPublisherNames.join(", ")}`);
    }
  }

  const universalMac = platform === "mac" && builderFlags.includes("--universal");
  const targetArch = builderFlags.includes("--arm64")
    ? "arm64"
    : builderFlags.includes("--x64")
      ? "x64"
      : undefined;
  const buildEnvironment = resolveDistBuildEnvironment({
    cleanEnvironment,
    universalMac,
    targetArch,
    signed,
  });

  if (skipBuild) {
    const required = [
      "dist/src/main/main.js",
      "build/web/index.html",
      "build/connector/desktop-entry.mjs",
      "build/connector/dist/src/orches-bundle.mjs",
      "build/connector/dist/src/plugin-host-worker.mjs",
      "build/build-info.json",
    ];
    for (const rel of required) {
      if (!existsSync(join(PROJECT_ROOT, rel))) {
        fail(`--skip-build requires ${rel}; run a full build first.`);
      }
    }
    log("Reusing compiled main, web-v3 static export, and connector-v3 bundle (--skip-build)");
  } else {
    yarn(["build"], buildEnvironment);
  }

  const stagedConnectorCheck = verifyPackagedConnectorArtifacts({
    connectorDir: join(PROJECT_ROOT, "build", "connector"),
    platform,
    universal: universalMac,
    targetArch: targetArch ?? process.arch,
    requireBundledNode: buildEnvironment.AA_REQUIRE_BUNDLED_NODE === "1",
  });
  if (!stagedConnectorCheck.ok) {
    fail(`Staged connector bundle failed verification before packaging: ${stagedConnectorCheck.errors.join("; ")}`);
  }

  rmSync(OUTPUT_DIR, { recursive: true, force: true });

  const builderEnvironment =
    platform === "mac"
      ? withActoolOnPath({
          ...credentials.environment,
          ...(signed && macSigningTrust?.designatedRequirement
            ? { AA_MAC_DESIGNATED_REQUIREMENT: macSigningTrust.designatedRequirement }
            : {}),
        })
      : { ...credentials.environment };
  const signingBuilderArgs =
    platform === "mac" && signed && macSigningTrust?.designatedRequirement
      ? ["--config.mac.sign=scripts/mac-sign.cjs"]
      : platform === "win" && winTrustedPublisherNames.length > 0
        ? buildWindowsPublisherBuilderArgs(winTrustedPublisherNames)
        : [];
  electronBuilder(
    [
      ...(process.env.AA_ELECTRON_DIST ? [`--config.electronDist=${resolve(process.env.AA_ELECTRON_DIST)}`] : []),
      `--${platform}`,
      ...builderFlags,
      "--publish",
      "never",
      // Always disable electron-builder's inner `.app` notarization pass: we perform a single
      // outer `.dmg` notarization below, then staple both `.dmg` and `.app` from Apple's cloud
      // ticket and re-archive the stapled `.app` into `.zip` + `.zip.blockmap`.
      ...(platform === "mac" ? ["--config.mac.notarize=false"] : []),
      ...signingBuilderArgs,
      `--config.directories.output=${OUTPUT_DIR}`,
      ...passthrough,
    ],
    Object.fromEntries(Object.entries(builderEnvironment).filter(([, entry]) => entry !== undefined)),
  );

  const artifacts = artifactPaths();
  if (artifacts.length === 0 && !passthrough.includes("--dir")) {
    fail("electron-builder finished without producing any release artifacts.");
  }
  for (const artifact of artifacts) log(`Artifact: ${relative(PROJECT_ROOT, artifact)}`);

  if (platform === "mac") {
    const app = locatePackagedMacApp(productName);
    const dmgArtifact = artifacts.find((p) => p.endsWith(".dmg"));
    const zipArtifact = artifacts.find((p) => p.endsWith(".zip"));
    if (notarized) {
      const require = createRequire(import.meta.url);
      const { notarize } = require("@electron/notarize");
      const env = credentials.environment;
      const notarizeOptions =
        credentials.notarization === "apple-id"
          ? {
              appleId: env.APPLE_ID,
              appleIdPassword: env.APPLE_APP_SPECIFIC_PASSWORD,
              teamId: env.APPLE_TEAM_ID,
            }
          : credentials.notarization === "api-key"
            ? {
                appleApiKey: env.APPLE_API_KEY,
                appleApiKeyId: env.APPLE_API_KEY_ID,
                appleApiIssuer: env.APPLE_API_ISSUER,
              }
            : {
                keychainProfile: env.APPLE_KEYCHAIN_PROFILE,
                ...(env.APPLE_KEYCHAIN ? { keychain: env.APPLE_KEYCHAIN } : {}),
              };

      if (dmgArtifact) {
        // Single Apple Notary submission: notarizing the `.dmg` recursively notarizes the enclosing
        // `.dmg`, the inner `.app` bundle, and every nested Mach-O binary in one pass.
        log(`Submitting ${relative(PROJECT_ROOT, dmgArtifact)} for single-pass notarization and stapling`);
        await notarize({ appPath: dmgArtifact, ...notarizeOptions });
        // Stapling modifies DMG bytes, invalidating the pre-staple DMG blockmap (macOS updates use `.zip.blockmap`).
        rmSync(`${dmgArtifact}.blockmap`, { force: true });

        if (!app) {
          fail("Packaged .app not found under release/ after DMG notarization.");
        }
        log(`Stapling notarization ticket onto ${relative(PROJECT_ROOT, app)}`);
        await stapleWithRetry(app);

        if (zipArtifact) {
          log(`Rebuilding ${relative(PROJECT_ROOT, zipArtifact)} from stapled .app and regenerating .blockmap`);
          rmSync(zipArtifact, { force: true });
          rmSync(`${zipArtifact}.blockmap`, { force: true });
          run(
            "ditto",
            ["-c", "-k", "--sequesterRsrc", "--keepParent", `${productName}.app`, zipArtifact],
            process.env,
            dirname(app),
          );
          const { buildBlockMap } = require("app-builder-lib/out/targets/blockmap/blockmap");
          await buildBlockMap(zipArtifact, "gzip", `${zipArtifact}.blockmap`);
        }

        for (const manifestPath of findMacUpdateManifestPaths(OUTPUT_DIR)) {
          const { updatedFiles } = await syncMacUpdateManifest(manifestPath, OUTPUT_DIR);
          log(
            `Synced ${relative(PROJECT_ROOT, manifestPath)} (${
              updatedFiles.length > 0
                ? updatedFiles.map((u) => `${u.file}: ${u.previousSize} -> ${u.size}`).join(", ")
                : "already up to date"
            })`,
          );
        }
      } else if (app) {
        log(`Submitting ${relative(PROJECT_ROOT, app)} for notarization and stapling (--dir mode)`);
        await notarize({ appPath: app, ...notarizeOptions });
      }
    }
    await verifyMac({
      signed,
      notarized,
      universal: universalMac,
      targetArch,
      dmgArtifact,
      expectedMacTeamIds:
        signed && macSigningTrust?.shouldInjectRequirement ? macSigningTrust.teamIds : [],
      productName,
    });
  } else if (existsSync(OUTPUT_DIR)) {
    const unpackedPrefix = platform === "win" ? "win" : "linux";
    const unpackedDirs = readdirSync(OUTPUT_DIR, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith(unpackedPrefix) && entry.name.endsWith("-unpacked"))
      .map((entry) => join(OUTPUT_DIR, entry.name))
      .sort();
    for (const unpackedDir of unpackedDirs) {
      const connectorDir = join(unpackedDir, "resources", "connector");
      const check = verifyPackagedConnectorArtifacts({
        connectorDir,
        platform,
        universal: false,
        targetArch: targetArch ?? process.arch,
        requireBundledNode: buildEnvironment.AA_REQUIRE_BUNDLED_NODE === "1",
      });
      if (!check.ok) {
        fail(`Packaged ${relative(PROJECT_ROOT, unpackedDir)} failed connector verification: ${check.errors.join("; ")}`);
      }
      log(`Verified packaged connector artifacts in ${relative(PROJECT_ROOT, connectorDir)}`);
    }
  }
}

try {
  await main();
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}
