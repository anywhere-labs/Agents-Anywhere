import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";

import { findExecutable } from "../../common/executable.js";
import {
  buildMagpieEnv,
  DEFAULT_MAGPIE_MIRROR_BASE_URL,
  defaultManagedMagpieBinPath,
  MAGPIE_GITHUB_REPO,
  MAGPIE_PINNED_SHA256,
  MAGPIE_PINNED_VERSION,
} from "./constants.js";

export type MagpieBinarySource = "env" | "system" | "managed";

export interface MagpieBinaryLocation {
  path: string;
  source: MagpieBinarySource;
}

export interface MagpieInstallProgress {
  stage: "resolving" | "downloading" | "verifying" | "installing";
  source: "mirror" | "github" | null;
  downloaded_bytes: number;
  total_bytes: number | null;
  percent: number | null;
}

export interface MagpieInstallOptions {
  /** Target Magpie version without leading `v` (defaults to `MAGPIE_PINNED_VERSION`). */
  version?: string;
  /** Override destination path (defaults to `~/.agents-anywhere/bin/magpie[.exe]`). */
  destPath?: string;
  /** Override mirror base URL (defaults to `AA_MAGPIE_MIRROR_BASE_URL` or ModelScope mirror). */
  mirrorBaseUrl?: string | null;
  /** Override GitHub release base URL (for tests). */
  githubBaseUrl?: string;
  /** Override platform/arch (for tests). */
  platform?: NodeJS.Platform;
  arch?: string;
  /** Override fetch implementation (for proxy / tests). */
  fetchImpl?: typeof fetch;
  /** Override expected SHA-256 hex digest (for tests; defaults to pinned table / upstream SHA256SUMS). */
  expectedSha256?: string;
  /** Skip `--version` post-install check (for mocked non-executable payloads in tests). */
  skipVerifyExec?: boolean;
  /** Progress callback. */
  onProgress?: (progress: MagpieInstallProgress) => void;
  /** Optional abort signal. */
  signal?: AbortSignal;
}

export interface MagpieInstallResult {
  path: string;
  version: string;
  sha256: string;
  downloadSource: "mirror" | "github";
}

export function resolveMagpieAssetName(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | null {
  const goArch = arch === "arm64" ? "arm64" : arch === "x64" ? "amd64" : null;
  if (!goArch) return null;
  if (platform === "darwin") return `magpie-cli-darwin-${goArch}`;
  if (platform === "linux") return `magpie-cli-linux-${goArch}`;
  if (platform === "win32") return `magpie-cli-windows-${goArch}.exe`;
  return null;
}

/**
 * Candidate system paths where a user-installed Magpie Desktop or CLI may live.
 * Checked before falling back to AA's managed binary (`~/.agents-anywhere/bin/magpie`).
 */
export function systemMagpieCandidatePaths(
  platform: NodeJS.Platform = process.platform,
  homeDir: string = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (platform === "darwin") {
    return [
      "/Applications/Magpie.app/Contents/MacOS/magpie",
      path.join(homeDir, "Applications", "Magpie.app", "Contents", "MacOS", "magpie"),
      "/opt/homebrew/bin/magpie",
      "/usr/local/bin/magpie",
      path.join(homeDir, ".local", "bin", "magpie"),
    ];
  }
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA ?? path.join(homeDir, "AppData", "Local");
    const programFiles = env.ProgramFiles ?? "C:\\Program Files";
    return [
      path.join(localAppData, "Magpie", "magpie.exe"),
      path.join(localAppData, "Programs", "Magpie", "magpie.exe"),
      path.join(programFiles, "Magpie", "magpie.exe"),
      path.join(homeDir, ".local", "bin", "magpie.exe"),
    ];
  }
  return [
    path.join(homeDir, ".local", "bin", "magpie"),
    "/usr/local/bin/magpie",
    "/usr/bin/magpie",
  ];
}

function isRegularExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    if (platform !== "win32") {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Discovers the best `magpie` executable on this machine in priority order:
 * 1. Explicit override / `AA_MAGPIE_BIN`
 * 2. User-installed system Magpie (`PATH` or Magpie Desktop app bundle)
 * 3. AA-managed binary (`~/.agents-anywhere/bin/magpie[.exe]`)
 */
export function findMagpieBinary(options: {
  binaryOverride?: string | null;
  managedPath?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
} = {}): MagpieBinaryLocation | null {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;

  const envBin = options.binaryOverride?.trim() || env.AA_MAGPIE_BIN?.trim() || "";
  if (envBin && isRegularExecutableFile(envBin, platform)) {
    return { path: envBin, source: "env" };
  }

  const managedPath = options.managedPath ?? defaultManagedMagpieBinPath(homeDir, platform);

  // Check PATH first, excluding our own managed path so source attribution stays accurate.
  const fromPath = findExecutable(["magpie"], { env, platform });
  if (fromPath && path.resolve(fromPath) !== path.resolve(managedPath) && isRegularExecutableFile(fromPath, platform)) {
    return { path: fromPath, source: "system" };
  }

  for (const candidate of systemMagpieCandidatePaths(platform, homeDir, env)) {
    if (path.resolve(candidate) === path.resolve(managedPath)) continue;
    if (isRegularExecutableFile(candidate, platform)) {
      return { path: candidate, source: "system" };
    }
  }

  if (isRegularExecutableFile(managedPath, platform)) {
    return { path: managedPath, source: "managed" };
  }

  return null;
}

/** Parse standard `sha256sum` output (`<hex>  <filename>`) into a filename -> lowercase hex map. */
export function parseSha256Sums(content: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line);
    if (!match) continue;
    const hash = match[1]?.toLowerCase();
    const name = match[2]?.trim();
    if (hash && name) {
      map.set(path.basename(name), hash);
    }
  }
  return map;
}

/** Parse version string out of `magpie --version` output (e.g. `magpie 0.1.6465` -> `0.1.6465`). */
export function parseMagpieVersionOutput(stdout: string): string | null {
  const match = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(stdout);
  return match?.[1] ?? null;
}

/** Compare two dotted numeric versions (`0.1.6465` vs `0.1.4936`). Returns <0, 0, or >0. */
export function compareDottedVersions(a: string, b: string): number {
  const pa = a.replace(/^v/i, "").split("-")[0]?.split(".").map((n) => Number.parseInt(n, 10) || 0) ?? [];
  const pb = b.replace(/^v/i, "").split("-")[0]?.split(".").map((n) => Number.parseInt(n, 10) || 0) ?? [];
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da !== db) return da - db;
  }
  return 0;
}

export function probeMagpieVersion(
  binaryPath: string,
  options: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<string | null> {
  const timeoutMs = options.timeoutMs ?? 5_000;
  const env = buildMagpieEnv({ baseEnv: options.env });
  return new Promise((resolve) => {
    execFile(
      binaryPath,
      ["--version"],
      { env, timeout: timeoutMs, windowsHide: true, maxBuffer: 64 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          resolve(null);
          return;
        }
        resolve(parseMagpieVersionOutput(`${stdout}\n${stderr}`));
      },
    );
  });
}

function resolveMirrorBaseUrl(explicit?: string | null, env: NodeJS.ProcessEnv = process.env): string | null {
  if (explicit === null) return null;
  const raw = (explicit ?? env.AA_MAGPIE_MIRROR_BASE_URL ?? DEFAULT_MAGPIE_MIRROR_BASE_URL).trim();
  if (!raw || raw.toLowerCase() === "off" || raw.toLowerCase() === "direct") {
    return null;
  }
  return raw.replace(/\/+$/, "");
}

async function resolveExpectedSha256(
  version: string,
  assetName: string,
  mirrorBase: string | null,
  githubReleaseBase: string,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<string> {
  // For the pinned version, always trust the compiled-in upstream SHA-256 first
  // so a compromised mirror cannot forge both the binary and its SHA256SUMS.
  if (version === MAGPIE_PINNED_VERSION) {
    const pinned = MAGPIE_PINNED_SHA256[assetName];
    if (pinned) return pinned;
  }

  const urls: string[] = [`${githubReleaseBase}/SHA256SUMS`];
  if (mirrorBase) {
    urls.push(`${mirrorBase}/v${version}/SHA256SUMS`);
  }

  let lastError: string | null = null;
  for (const url of urls) {
    try {
      const res = await fetchImpl(url, {
        redirect: "follow",
        ...(signal ? { signal } : {}),
      });
      if (!res.ok) {
        lastError = `HTTP ${res.status} from ${url}`;
        continue;
      }
      const sums = parseSha256Sums(await res.text());
      const digest = sums.get(assetName);
      if (digest) return digest;
      lastError = `${assetName} not listed in ${url}`;
    } catch (err) {
      if (signal?.aborted) throw err;
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  throw new Error(`Unable to resolve SHA-256 checksum for ${assetName} v${version}: ${lastError ?? "unknown error"}`);
}

/**
 * Ensures the destination folder for AA-managed `magpie` never triggers Magpie's
 * portable mode (`internal/appdir/appdir.go` enters portable mode whenever a sibling
 * `data/` folder or `.portable` file sits next to the executable).
 */
export function assertNotPortableMagpieDir(destPath: string): void {
  const dir = path.dirname(destPath);
  const portableMarker = path.join(dir, ".portable");
  const portableDataDir = path.join(dir, "data");
  if (fs.existsSync(portableMarker) || fs.existsSync(portableDataDir)) {
    throw new Error(
      `Refusing to place managed magpie in ${dir}: sibling 'data/' or '.portable' would isolate Magpie from ~/.config/magpie.`,
    );
  }
}

async function downloadAndHashToTemp(params: {
  url: string;
  gzipped: boolean;
  source: "mirror" | "github";
  tempPath: string;
  fetchImpl: typeof fetch;
  onProgress?: (progress: MagpieInstallProgress) => void;
  signal?: AbortSignal;
}): Promise<{ sha256: string; bytesWritten: number }> {
  const res = await params.fetchImpl(params.url, {
    redirect: "follow",
    ...(params.signal ? { signal: params.signal } : {}),
  });
  if (!res.ok || !res.body) {
    throw new Error(`HTTP ${res.status} downloading ${params.url}`);
  }
  const contentLengthHeader = res.headers.get("content-length");
  const totalBytes = contentLengthHeader ? Number.parseInt(contentLengthHeader, 10) : NaN;
  const total = Number.isFinite(totalBytes) && totalBytes > 0 ? totalBytes : null;

  let downloadedBytes = 0;
  let lastReportAt = 0;
  const report = (force = false) => {
    if (!params.onProgress) return;
    const now = Date.now();
    if (!force && now - lastReportAt < 150) return;
    lastReportAt = now;
    params.onProgress({
      stage: "downloading",
      source: params.source,
      downloaded_bytes: downloadedBytes,
      total_bytes: total,
      percent: total ? Math.min(99, Math.round((downloadedBytes / total) * 100)) : null,
    });
  };
  report(true);

  const hash = crypto.createHash("sha256");
  let bytesWritten = 0;

  const nodeReadable = Readable.fromWeb(res.body as unknown as import("node:stream/web").ReadableStream<Uint8Array>);
  nodeReadable.on("data", (chunk: Buffer) => {
    downloadedBytes += chunk.length;
    report(false);
  });

  const outStream = fs.createWriteStream(params.tempPath, { mode: 0o700 });
  const { Transform } = await import("node:stream");
  const hasher = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      hash.update(chunk);
      bytesWritten += chunk.length;
      callback(null, chunk);
    },
  });

  try {
    if (params.gzipped) {
      await pipeline(nodeReadable, createGunzip(), hasher, outStream, ...(params.signal ? [{ signal: params.signal }] : []));
    } else {
      await pipeline(nodeReadable, hasher, outStream, ...(params.signal ? [{ signal: params.signal }] : []));
    }
  } catch (err) {
    await fsp.rm(params.tempPath, { force: true }).catch(() => undefined);
    throw err;
  }

  report(true);
  return { sha256: hash.digest("hex"), bytesWritten };
}

async function replaceFileAtomically(tempPath: string, destPath: string, platform: NodeJS.Platform): Promise<void> {
  if (platform !== "win32") {
    await fsp.chmod(tempPath, 0o755);
  }
  let lastErr: unknown;
  const attempts = platform === "win32" ? 5 : 1;
  for (let i = 0; i < attempts; i++) {
    try {
      await fsp.rename(tempPath, destPath);
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (platform === "win32" && (code === "EPERM" || code === "EACCES" || code === "EBUSY" || code === "EEXIST")) {
        await fsp.rm(destPath, { force: true }).catch(() => undefined);
        await new Promise((r) => setTimeout(r, 150 * (i + 1)));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

/**
 * Downloads, verifies (SHA-256 against trusted upstream checksums), and atomically installs
 * `magpie-cli` into `~/.agents-anywhere/bin/magpie[.exe]`.
 *
 * Download order:
 * 1. ModelScope CN mirror gzipped (`<mirror>/v<ver>/<asset>.gz`, ~30 MB)
 * 2. ModelScope CN mirror uncompressed (`<mirror>/v<ver>/<asset>`)
 * 3. Official GitHub Release (`https://github.com/yetone/magpie/releases/download/v<ver>/<asset>`)
 */
export async function installManagedMagpie(options: MagpieInstallOptions = {}): Promise<MagpieInstallResult> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const version = (options.version ?? MAGPIE_PINNED_VERSION).replace(/^v/i, "");
  const assetName = resolveMagpieAssetName(platform, arch);
  if (!assetName) {
    throw new Error(`Unsupported platform/architecture for Magpie CLI: ${platform}/${arch}`);
  }

  const destPath = options.destPath ?? defaultManagedMagpieBinPath(os.homedir(), platform);
  const destDir = path.dirname(destPath);
  await fsp.mkdir(destDir, { recursive: true });
  assertNotPortableMagpieDir(destPath);

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const mirrorBase = resolveMirrorBaseUrl(options.mirrorBaseUrl);
  const githubReleaseBase = (
    options.githubBaseUrl ?? `https://github.com/${MAGPIE_GITHUB_REPO}/releases/download/v${version}`
  ).replace(/\/+$/, "");

  options.onProgress?.({
    stage: "resolving",
    source: null,
    downloaded_bytes: 0,
    total_bytes: null,
    percent: null,
  });

  const expectedSha256 = (
    options.expectedSha256 ??
    (await resolveExpectedSha256(version, assetName, mirrorBase, githubReleaseBase, fetchImpl, options.signal))
  ).toLowerCase();

  const candidates: Array<{ url: string; gzipped: boolean; source: "mirror" | "github" }> = [];
  if (mirrorBase) {
    candidates.push({ url: `${mirrorBase}/v${version}/${assetName}.gz`, gzipped: true, source: "mirror" });
    candidates.push({ url: `${mirrorBase}/v${version}/${assetName}`, gzipped: false, source: "mirror" });
  }
  candidates.push({ url: `${githubReleaseBase}/${assetName}`, gzipped: false, source: "github" });

  const errors: string[] = [];
  for (const candidate of candidates) {
    if (options.signal?.aborted) {
      throw new Error("Magpie installation cancelled");
    }
    const tempPath = path.join(destDir, `.magpie-${process.pid}-${crypto.randomBytes(6).toString("hex")}.tmp`);
    try {
      const { sha256 } = await downloadAndHashToTemp({
        url: candidate.url,
        gzipped: candidate.gzipped,
        source: candidate.source,
        tempPath,
        fetchImpl,
        onProgress: options.onProgress,
        signal: options.signal,
      });

      options.onProgress?.({
        stage: "verifying",
        source: candidate.source,
        downloaded_bytes: 0,
        total_bytes: null,
        percent: 99,
      });

      if (sha256 !== expectedSha256) {
        await fsp.rm(tempPath, { force: true }).catch(() => undefined);
        errors.push(`SHA-256 mismatch from ${candidate.url} (got ${sha256.slice(0, 12)}, expected ${expectedSha256.slice(0, 12)})`);
        continue;
      }

      options.onProgress?.({
        stage: "installing",
        source: candidate.source,
        downloaded_bytes: 0,
        total_bytes: null,
        percent: 100,
      });

      await replaceFileAtomically(tempPath, destPath, platform);

      if (!options.skipVerifyExec) {
        const probed = await probeMagpieVersion(destPath);
        if (!probed) {
          throw new Error(`Installed Magpie binary at ${destPath} failed --version check`);
        }
      }

      return {
        path: destPath,
        version,
        sha256,
        downloadSource: candidate.source,
      };
    } catch (err) {
      await fsp.rm(tempPath, { force: true }).catch(() => undefined);
      if (options.signal?.aborted) throw err;
      errors.push(`${candidate.source} (${candidate.url}): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  throw new Error(`Failed to download verified Magpie v${version} (${assetName}): ${errors.join("; ")}`);
}
