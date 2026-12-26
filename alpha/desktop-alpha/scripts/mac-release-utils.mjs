/**
 * Shared helpers for Desktop v3 packaging and macOS single-notarization release verification.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import * as path from "node:path";

/**
 * Optional platform binary packages intentionally excluded from Desktop bundles.
 * `@anthropic-ai/claude-agent-sdk` (pure JS, ~4 MiB) stays bundled so the Claude AAP adapter works,
 * while its ~400 MiB/arch `claude-agent-sdk-<platform>` native binaries are omitted because Connector
 * always launches the user's installed `claude` CLI via `pathToClaudeCodeExecutable`.
 */
export const EXCLUDED_CONNECTOR_PACKAGE_PREFIXES = ["@anthropic-ai/claude-agent-sdk-"];

export function isExcludedConnectorPackage(name) {
  return EXCLUDED_CONNECTOR_PACKAGE_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/**
 * Resolves the channel-matched `codex-bridge` Go source directory for Desktop bundling:
 * - explicit `AA_CODEX_BRIDGE_SRC` always wins;
 * - Alpha Desktop (`alpha/desktop-alpha` or `*-alpha`) ALWAYS resolves sibling `codex-bridge-alpha`
 *   (never silently falling back to Stable's `codex-bridge`);
 * - Stable Desktop (`desktop-v3`) ALWAYS resolves sibling `codex-bridge`.
 */
export function resolveCodexBridgeSourceDir(desktopRoot, { env = process.env } = {}) {
  const explicit = env.AA_CODEX_BRIDGE_SRC?.trim();
  if (explicit) return path.resolve(explicit);
  const resolvedRoot = path.resolve(desktopRoot);
  const parentDir = path.dirname(resolvedRoot);
  const isAlpha = path.basename(resolvedRoot).endsWith("-alpha") || path.basename(parentDir) === "alpha";
  return path.join(parentDir, isAlpha ? "codex-bridge-alpha" : "codex-bridge");
}

export function bundledNodeBinaryName(platform, arch) {
  const ext = platform === "win32" ? ".exe" : "";
  return `node-${platform}-${arch}${ext}`;
}

const BUNDLED_STANDARD_NODE_PATH_RE = /(?:^|\/)connector\/bin\/node(?:-[a-z0-9._-]+)?(?:\.exe)?$/u;

/**
 * Returns `true` iff the current/supplied runtime is a standalone standard Node.js binary
 * (NOT Electron running with `ELECTRON_RUN_AS_NODE=1`).
 */
export function isStandardNodeRuntime({
  versions = process.versions,
  execPath = process.execPath,
} = {}) {
  if (versions && typeof versions === "object" && "electron" in versions && versions.electron) {
    return false;
  }
  const norm = String(execPath ?? "").replace(/\\/g, "/").toLowerCase();
  const base = path.posix.basename(norm);
  if (!BUNDLED_STANDARD_NODE_PATH_RE.test(norm)) {
    if (
      base === "electron" ||
      base === "electron.exe" ||
      norm.includes("/electron.app/") ||
      norm.includes("/agents anywhere.app/") ||
      norm.includes("/agents anywhere alpha.app/")
    ) {
      return false;
    }
  }
  return Boolean(versions && typeof versions.node === "string" && versions.node.trim().length > 0);
}

/**
 * Computes official Node.js release archive URL, SHASUMS256 URL, and inner executable path
 * for cross-architecture or macOS Universal bundling.
 */
export function resolveNodeDistSpec(nodeVersion, platform, arch, { env = process.env } = {}) {
  const ver = String(nodeVersion).replace(/^v/i, "").trim();
  if (!/^\d+\.\d+\.\d+$/u.test(ver)) {
    throw new Error(`Invalid Node.js version for bundled runtime download: ${JSON.stringify(nodeVersion)}`);
  }
  const baseUrl = (env.AA_NODE_DIST_BASE_URL?.trim() || "https://nodejs.org/dist").replace(/\/+$/, "");
  if (!["arm64", "x64"].includes(arch)) {
    throw new Error(`Unsupported bundled Node architecture: ${arch}`);
  }
  if (platform === "darwin") {
    const stem = `node-v${ver}-darwin-${arch}`;
    const filename = `${stem}.tar.gz`;
    return {
      version: ver,
      filename,
      url: `${baseUrl}/v${ver}/${filename}`,
      shasumsUrl: `${baseUrl}/v${ver}/SHASUMS256.txt`,
      innerBinPath: `${stem}/bin/node`,
      archiveKind: "tar.gz",
    };
  }
  if (platform === "linux") {
    const stem = `node-v${ver}-linux-${arch}`;
    const filename = `${stem}.tar.xz`;
    return {
      version: ver,
      filename,
      url: `${baseUrl}/v${ver}/${filename}`,
      shasumsUrl: `${baseUrl}/v${ver}/SHASUMS256.txt`,
      innerBinPath: `${stem}/bin/node`,
      archiveKind: "tar.xz",
    };
  }
  if (platform === "win32") {
    const stem = `node-v${ver}-win-${arch}`;
    const filename = `${stem}.zip`;
    return {
      version: ver,
      filename,
      url: `${baseUrl}/v${ver}/${filename}`,
      shasumsUrl: `${baseUrl}/v${ver}/SHASUMS256.txt`,
      innerBinPath: `${stem}/node.exe`,
      archiveKind: "zip",
    };
  }
  throw new Error(`Unsupported bundled Node platform: ${platform}`);
}

export function parseNodeShasum(shasumsText, filename) {
  for (const rawLine of String(shasumsText ?? "").split(/\r?\n/u)) {
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/u.exec(rawLine.trim());
    if (match && match[2].trim() === filename) {
      return match[1].toLowerCase();
    }
  }
  return null;
}

export const MIN_STANDALONE_NODE_BYTES = 20 * 1024 * 1024;

/**
 * Checks whether a candidate Node.js executable is a self-contained standalone binary (like official
 * nodejs.org / nvm / fnm / actions/setup-node builds) rather than a dynamically-linked stub (such as
 * Homebrew's ~130 KiB `node` linking `@rpath/libnode.*.dylib` or distro `libnode.so.*`).
 */
export function isStandaloneNodeBinary(
  binPath,
  {
    platform = process.platform,
    resolveRealpath = realpathSync,
    statFile = statSync,
    inspectDylibs,
  } = {},
) {
  let resolved;
  try {
    resolved = resolveRealpath(binPath);
  } catch {
    return false;
  }
  let st;
  try {
    st = statFile(resolved);
  } catch {
    return false;
  }
  if (!st.isFile() || st.size < MIN_STANDALONE_NODE_BYTES) {
    return false;
  }

  if (platform === "darwin") {
    const otoolOutput =
      typeof inspectDylibs === "function"
        ? inspectDylibs(resolved)
        : (() => {
            const res = spawnSync("otool", ["-L", resolved], { encoding: "utf8" });
            return res.status === 0 ? res.stdout ?? "" : null;
          })();
    if (typeof otoolOutput === "string") {
      const lines = otoolOutput.split(/\r?\n/u).slice(1);
      for (const rawLine of lines) {
        const dep = rawLine.trim().split(/\s+/u)[0] ?? "";
        if (!dep) continue;
        if (
          dep.startsWith("@rpath/") ||
          dep.startsWith("@loader_path/") ||
          dep.startsWith("@executable_path/") ||
          dep.startsWith("/opt/homebrew/") ||
          dep.startsWith("/usr/local/opt/") ||
          /libnode\.\d+\.dylib/u.test(dep)
        ) {
          return false;
        }
      }
    }
  } else if (platform === "linux") {
    const lddOutput =
      typeof inspectDylibs === "function"
        ? inspectDylibs(resolved)
        : (() => {
            const res = spawnSync("ldd", [resolved], { encoding: "utf8" });
            return res.status === 0 ? res.stdout ?? "" : null;
          })();
    if (typeof lddOutput === "string" && /libnode\.so/u.test(lddOutput)) {
      return false;
    }
  }
  return true;
}

/**
 * Plans how each target `{ platform, arch }` obtains a standard `node` binary for
 * `build/connector/bin/node-<platform>-<arch>[.exe]`:
 * 1. Explicit env override (`AA_BUNDLED_NODE_BIN_<ARCH>` or single-target `AA_BUNDLED_NODE_BIN`);
 * 2. Offline host fast-path: stage `hostExecPath` directly when matching platform/arch, standard Node,
 *    AND self-contained standalone binary (never copying Homebrew/distro dynamically-linked stubs);
 * 3. Download from nodejs.org when `AA_BUNDLED_NODE_DOWNLOAD=1` or `AA_REQUIRE_BUNDLED_NODE=1`;
 * 4. Otherwise skip cleanly (keeping Electron shim fallback active).
 */
export function resolveBundledNodePlan({
  targets,
  hostPlatform = process.platform,
  hostArch = process.arch,
  hostExecPath = process.execPath,
  hostVersions = process.versions,
  env = process.env,
  exists = existsSync,
  isStandalone = (binPath, platform) => isStandaloneNodeBinary(binPath, { platform }),
}) {
  const allowDownload = env.AA_BUNDLED_NODE_DOWNLOAD === "1" || env.AA_REQUIRE_BUNDLED_NODE === "1";
  const requestedVersion = env.AA_BUNDLED_NODE_VERSION?.trim() || hostVersions?.node || "22.23.2";
  const hostIsStandardNode = isStandardNodeRuntime({ versions: hostVersions, execPath: hostExecPath });
  const hostIsStandalone =
    hostIsStandardNode && Boolean(hostExecPath) && exists(hostExecPath) && isStandalone(hostExecPath, hostPlatform);

  return targets.map(({ platform, arch }) => {
    const outName = bundledNodeBinaryName(platform, arch);
    const archKey = `AA_BUNDLED_NODE_BIN_${arch.toUpperCase()}`;
    const archOverride = env[archKey]?.trim();
    if (archOverride && exists(archOverride)) {
      return { platform, arch, outName, source: "env", path: path.resolve(archOverride) };
    }
    const singleOverride = targets.length === 1 ? env.AA_BUNDLED_NODE_BIN?.trim() : "";
    if (singleOverride && exists(singleOverride)) {
      return { platform, arch, outName, source: "env", path: path.resolve(singleOverride) };
    }
    if (platform === hostPlatform && arch === hostArch && hostIsStandalone) {
      return { platform, arch, outName, source: "host", path: path.resolve(hostExecPath) };
    }
    if (allowDownload) {
      return { platform, arch, outName, source: "download", version: requestedVersion };
    }
    return {
      platform,
      arch,
      outName,
      source: "skip",
      reason:
        platform !== hostPlatform || arch !== hostArch
          ? "cross-arch-download-disabled"
          : !hostIsStandardNode
            ? "host-not-standard-node"
            : "host-node-not-standalone",
    };
  });
}

function psSingleQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * Resolves the platform-safe archive extraction command for an official Node.js distribution.
 * On Windows, explicitly avoids `tar` on `$PATH` (which in Git Bash / MSYS2 is GNU tar and
 * cannot extract `.zip` archives), preferring `%SystemRoot%\\System32\\tar.exe` (Windows bsdtar)
 * and falling back to PowerShell `Expand-Archive -LiteralPath`.
 */
export function resolveNodeArchiveExtractCommand(
  spec,
  archivePath,
  extractDir,
  { hostPlatform = process.platform, env = process.env, exists = existsSync } = {},
) {
  if (spec.archiveKind === "tar.gz") {
    return { command: "tar", args: ["-xzf", archivePath, "-C", extractDir, spec.innerBinPath] };
  }
  if (spec.archiveKind === "tar.xz") {
    return { command: "tar", args: ["-xJf", archivePath, "-C", extractDir, spec.innerBinPath] };
  }
  if (spec.archiveKind === "zip") {
    if (hostPlatform === "win32") {
      const systemRoot = env.SystemRoot?.trim() || env.SYSTEMROOT?.trim() || env.WINDIR?.trim() || "C:\\Windows";
      const systemTar = path.win32.join(systemRoot, "System32", "tar.exe");
      if (exists(systemTar)) {
        return { command: systemTar, args: ["-xf", archivePath, "-C", extractDir, spec.innerBinPath] };
      }
      const systemPowerShell = path.win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
      const psCommand = exists(systemPowerShell) ? systemPowerShell : "powershell.exe";
      return {
        command: psCommand,
        args: [
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `$ErrorActionPreference = 'Stop'; Expand-Archive -LiteralPath ${psSingleQuote(archivePath)} -DestinationPath ${psSingleQuote(extractDir)} -Force`,
        ],
      };
    }
    if (hostPlatform === "darwin") {
      return { command: "tar", args: ["-xf", archivePath, "-C", extractDir, spec.innerBinPath] };
    }
    return { command: "unzip", args: ["-qo", archivePath, spec.innerBinPath, "-d", extractDir] };
  }
  throw new Error(`Unsupported Node archive kind: ${spec.archiveKind}`);
}

/**
 * Builds the `yarn build` environment for `dist-desktop.mjs`:
 * - Enables `AA_BUNDLED_NODE_DOWNLOAD=1` by default for ALL desktop packaging builds (including
 *   same-arch macOS builds on Homebrew Node hosts where `isStandaloneNodeBinary()` rejects the
 *   dynamically-linked stub) unless the caller explicitly set `AA_BUNDLED_NODE_DOWNLOAD` (e.g. `"0"`).
 * - Sets `AA_REQUIRE_BUNDLED_NODE=1` on signed release builds (unless explicitly overridden) so a
 *   missing bundled Node runtime fails fast during `build:connector` rather than after code signing.
 */
export function resolveDistBuildEnvironment({
  cleanEnvironment = {},
  universalMac = false,
  targetArch,
  signed = false,
}) {
  const hasExplicitDownload =
    typeof cleanEnvironment.AA_BUNDLED_NODE_DOWNLOAD === "string" &&
    cleanEnvironment.AA_BUNDLED_NODE_DOWNLOAD.trim().length > 0;
  const hasExplicitRequire =
    typeof cleanEnvironment.AA_REQUIRE_BUNDLED_NODE === "string" &&
    cleanEnvironment.AA_REQUIRE_BUNDLED_NODE.trim().length > 0;
  return {
    ...cleanEnvironment,
    ...(universalMac ? { AA_DESKTOP_MAC_UNIVERSAL: "1" } : {}),
    ...(targetArch ? { AA_DESKTOP_TARGET_ARCH: targetArch } : {}),
    ...(!hasExplicitDownload ? { AA_BUNDLED_NODE_DOWNLOAD: "1" } : {}),
    ...(signed && !hasExplicitRequire ? { AA_REQUIRE_BUNDLED_NODE: "1" } : {}),
  };
}

/**
 * Validates required Connector runtime artifacts inside a staged `build/connector` or packaged
 * `resources/connector` directory across macOS, Windows, and Linux.
 */
export function verifyPackagedConnectorArtifacts({
  connectorDir,
  platform,
  universal = false,
  targetArch = process.arch,
  requireBundledNode = false,
  exists = existsSync,
  statFile = statSync,
}) {
  const errors = [];
  const requiredFiles = [
    ["desktop-entry.mjs", "desktop entry"],
    ["cli-entry.mjs", "CLI entry"],
    [path.join("dist", "src", "cli-bundle.mjs"), "Connector bundle"],
    [path.join("dist", "src", "orches-bundle.mjs"), "bundled orches CLI entry"],
    [path.join("dist", "src", "plugin-host-worker.mjs"), "isolated plugin host worker"],
  ];
  for (const [rel, label] of requiredFiles) {
    if (!exists(path.join(connectorDir, rel))) {
      errors.push(`missing ${label}: ${rel.replace(/\\/g, "/")}`);
    }
  }

  const nodePlatform = platform === "mac" ? "darwin" : platform === "win" ? "win32" : platform;
  const expectedArches = universal ? ["arm64", "x64"] : [targetArch];
  if (["darwin", "linux", "win32"].includes(nodePlatform)) {
    for (const arch of expectedArches) {
      if (!["arm64", "x64"].includes(arch)) continue;
      const rel = path.join("bin", bundledNodeBinaryName(nodePlatform, arch));
      const full = path.join(connectorDir, rel);
      if (exists(full)) {
        if (nodePlatform !== "win32") {
          const mode = statFile(full).mode;
          if ((mode & 0o111) === 0) {
            errors.push(`bundled node binary is not executable (mode=${(mode & 0o777).toString(8)}): ${rel.replace(/\\/g, "/")}`);
          }
        }
      } else if (requireBundledNode) {
        errors.push(`missing bundled standard Node runtime: ${rel.replace(/\\/g, "/")}`);
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

export function findMacUpdateManifestPaths(releaseDir) {
  if (!existsSync(releaseDir)) return [];
  return readdirSync(releaseDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /-mac\.yml$/i.test(entry.name))
    .map((entry) => path.join(releaseDir, entry.name))
    .sort();
}

export async function computeSha512Base64(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha512");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("base64")));
  });
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseManifestFileEntries(yml) {
  const entries = [];
  const blockRe = /^(\s*-\s*url:\s*['"]?([^\r\n'"]+)['"]?\r?\n\s+sha512:\s*)([^\r\n]+)(\r?\n\s+size:\s*)(\d+)/gm;
  let match;
  while ((match = blockRe.exec(yml)) !== null) {
    entries.push({
      file: match[2].trim(),
      sha512: match[3].trim(),
      size: Number(match[5]),
    });
  }
  return entries;
}

function parseTopLevelField(yml, key) {
  const match = new RegExp(`^${escapeRegExp(key)}:\\s*['"]?([^\\r\\n'"]+)['"]?\\s*$`, "m").exec(yml);
  return match?.[1]?.trim() ?? null;
}

/**
 * Rewrites `sha512` and `size` entries in an electron-builder macOS update manifest (`beta-mac.yml` /
 * `latest-mac.yml`) to match the finalized on-disk artifacts (post-staple `.dmg` and `.zip`).
 */
export async function syncMacUpdateManifest(ymlPath, releaseDir) {
  let yml = readFileSync(ymlPath, "utf8");
  const entries = parseManifestFileEntries(yml);
  if (entries.length === 0) {
    throw new Error(`No file entries found in ${ymlPath}`);
  }

  const topPath = parseTopLevelField(yml, "path");
  const updatedFiles = [];
  const hashesByFile = new Map();

  for (const entry of entries) {
    const fullPath = path.join(releaseDir, entry.file);
    if (!existsSync(fullPath)) continue;
    const size = statSync(fullPath).size;
    const sha512 = await computeSha512Base64(fullPath);
    hashesByFile.set(entry.file, { sha512, size });
    if (entry.sha512 !== sha512 || entry.size !== size) {
      const entryRe = new RegExp(
        `(^\\s*-\\s*url:\\s*['"]?${escapeRegExp(entry.file)}['"]?\\r?\\n\\s+sha512:\\s*)([^\\r\\n]+)(\\r?\\n\\s+size:\\s*)(\\d+)`,
        "m",
      );
      yml = yml.replace(entryRe, `$1${sha512}$3${size}`);
      updatedFiles.push({ file: entry.file, previousSize: entry.size, size });
    }
  }

  if (topPath && hashesByFile.has(topPath)) {
    const expectedTopSha = hashesByFile.get(topPath).sha512;
    const currentTopSha = parseTopLevelField(yml, "sha512");
    if (currentTopSha !== expectedTopSha) {
      yml = yml.replace(/^sha512:\s*[^\r\n]+$/m, `sha512: ${expectedTopSha}`);
    }
  }

  writeFileSync(ymlPath, yml, "utf8");
  return { manifestPath: ymlPath, updatedFiles };
}

/**
 * Validates that every file referenced by a macOS update manifest exists on disk and matches its
 * recorded `size` and `sha512` (including the top-level `path`/`sha512` pair).
 */
export async function verifyMacUpdateManifest(ymlPath, releaseDir) {
  const yml = readFileSync(ymlPath, "utf8");
  const entries = parseManifestFileEntries(yml);
  if (entries.length === 0) {
    throw new Error(`No file entries found in ${ymlPath}`);
  }

  const verified = [];
  const hashesByFile = new Map();
  for (const entry of entries) {
    const fullPath = path.join(releaseDir, entry.file);
    if (!existsSync(fullPath)) {
      throw new Error(`Manifest ${path.basename(ymlPath)} references missing artifact: ${entry.file}`);
    }
    const size = statSync(fullPath).size;
    const sha512 = await computeSha512Base64(fullPath);
    if (size !== entry.size || sha512 !== entry.sha512) {
      throw new Error(
        `Manifest ${path.basename(ymlPath)} hash/size mismatch for ${entry.file}: manifest=(size=${entry.size}), disk=(size=${size})`,
      );
    }
    hashesByFile.set(entry.file, { sha512, size });
    verified.push({ file: entry.file, size });
  }

  const topPath = parseTopLevelField(yml, "path");
  const topSha = parseTopLevelField(yml, "sha512");
  if (topPath) {
    const expected = hashesByFile.get(topPath);
    if (!expected || topSha !== expected.sha512) {
      throw new Error(`Manifest ${path.basename(ymlPath)} top-level sha512 does not match ${topPath}`);
    }
  }
  return verified;
}

/**
 * Locates the Xcode Developer directory + `usr/bin` containing Apple's real `actool` binary
 * (required by electron-builder to compile Icon Composer `.icon` bundles into `Assets.car` +
 * legacy `icon.icns`).
 *
 * Note: `/usr/bin/actool` on macOS is an `xcrun` trampoline stub that fails whenever
 * `xcode-select` points at `/Library/Developer/CommandLineTools`, so we explicitly skip
 * `/usr/bin` and discover a full Xcode bundle.
 */
export function resolveActoolBinDir(
  env = process.env,
  { exists = existsSync, listApplications = () => (existsSync("/Applications") ? readdirSync("/Applications") : []) } = {},
) {
  const pathEntries = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of pathEntries) {
    if (dir === "/usr/bin") continue;
    if (exists(path.join(dir, "actool"))) return null;
  }

  const candidates = [];
  if (env.DEVELOPER_DIR) {
    candidates.push(path.join(env.DEVELOPER_DIR, "usr", "bin"));
  }
  candidates.push("/Applications/Xcode.app/Contents/Developer/usr/bin");
  for (const entry of listApplications().sort()) {
    if (/^Xcode.*\.app$/i.test(entry) && entry !== "Xcode.app") {
      candidates.push(path.join("/Applications", entry, "Contents", "Developer", "usr", "bin"));
    }
  }

  for (const dir of candidates) {
    if (exists(path.join(dir, "actool"))) return dir;
  }
  return null;
}

/**
 * Ensures Apple's real `actool` (and matching `DEVELOPER_DIR`) is discoverable when packaging
 * macOS builds, even on machines where `xcode-select` points at Command Line Tools.
 */
export function withActoolOnPath(env = process.env, options = {}) {
  const binDir = resolveActoolBinDir(env, options);
  if (!binDir) return { ...env };
  const currentPath = env.PATH ?? "";
  const developerDir = path.resolve(binDir, "..", "..");
  return {
    ...env,
    ...(env.DEVELOPER_DIR ? {} : { DEVELOPER_DIR: developerDir }),
    PATH: currentPath ? `${binDir}${path.delimiter}${currentPath}` : binDir,
  };
}
