/**
 * Shared helpers for Desktop v3 packaging and macOS single-notarization release verification.
 */

import { createHash } from "node:crypto";
import { createReadStream, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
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
