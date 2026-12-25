/**
 * Managed npm installer & updater for built-in CLI agents.
 *
 * Installs npm-distributed agents into `~/.agents-anywhere/tools/` using the fastest reachable
 * registry (`registry.npmmirror.com` vs `registry.npmjs.org`) with automatic fallback to the
 * other mirror, and bootstraps a self-contained npm CLI under `~/.agents-anywhere/tools/.npm-runtime/`
 * using the Connector's own Node / Electron (`ELECTRON_RUN_AS_NODE=1`) runtime whenever system
 * `node` or `npm` is absent.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";

import { DEFAULT_APP_CHANNEL, getChannelProfile, resolveChannel } from "../../common/channel.js";
import { compactEnv } from "../../common/network-proxy.js";
import { killChildProcessTree, resolveWindowsSpawnCommand } from "@anywhere-labs/aap/adapters";

export const NPM_MIRROR_REGISTRY = "https://registry.npmmirror.com";
export const NPM_OFFICIAL_REGISTRY = "https://registry.npmjs.org";
export const NPM_CANDIDATE_REGISTRIES = [NPM_MIRROR_REGISTRY, NPM_OFFICIAL_REGISTRY] as const;

const REGISTRY_PROBE_TIMEOUT_MS = 2_500;
const BOOTSTRAP_FETCH_TIMEOUT_MS = 45_000;
const KEPT_OUTPUT = 8 * 1024;

export interface ManagedNpmInstallResult {
  exitCode: number | null;
  output: string;
  error?: string;
  registry?: string;
}

export type ManagedNpmProgressStage =
  | "preparing"
  | "probing_registry"
  | "bootstrapping_runtime"
  | "downloading"
  | "installing";

export interface ManagedNpmProgressEvent {
  stage: ManagedNpmProgressStage;
  progress: number | null;
  detail?: string | null;
  output?: string;
}

export interface ParsedNpmInstallCommand {
  packageSpec: string;
  extraFlags: string[];
}

export function resolveManagedToolsRoot(
  homeDir: string = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  const profile = getChannelProfile(resolveChannel({ env }));
  return path.join(homeDir, profile.dotDirName, "tools");
}

/** Directories where managed-npm agent executables are placed (searched by `scanAgents`). */
export function managedToolsBinDirs(
  homeDir: string = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const root = resolveManagedToolsRoot(homeDir, env);
  return [path.join(root, "bin"), path.join(root, "node_modules", ".bin")];
}

export function managedToolsCatalogFolders(env: NodeJS.ProcessEnv = process.env): readonly string[] {
  const dotDir = getChannelProfile(resolveChannel({ env })).dotDirName;
  return [`~/${dotDir}/tools/bin`, `~/${dotDir}/tools/node_modules/.bin`];
}

export function managedRuntimeBinCatalogFolder(env: NodeJS.ProcessEnv = process.env): string {
  const dotDir = getChannelProfile(resolveChannel({ env })).dotDirName;
  return `~/${dotDir}/tools/.runtime-bin`;
}

const DEFAULT_MANAGED_DOT_DIR = getChannelProfile(DEFAULT_APP_CHANNEL).dotDirName;

/** Relative `~` forms for catalog `folders` arrays so `findExecutable` expands against `env` / `os.homedir()`. */
export const MANAGED_TOOLS_CATALOG_FOLDERS: readonly string[] = [
  `~/${DEFAULT_MANAGED_DOT_DIR}/tools/bin`,
  `~/${DEFAULT_MANAGED_DOT_DIR}/tools/node_modules/.bin`,
];

/** Managed runtime bin folder holding AA-controlled `node`, `npm`, and `npx` shims. */
export const MANAGED_RUNTIME_BIN_CATALOG_FOLDER = `~/${DEFAULT_MANAGED_DOT_DIR}/tools/.runtime-bin`;

export function resolveManagedRuntimeBinDir(
  homeDir: string = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  return path.join(resolveManagedToolsRoot(homeDir, env), ".runtime-bin");
}

export function isManagedToolsPath(filePath: string | null | undefined): boolean {
  if (!filePath) return false;
  const normalized = filePath.replace(/\\/gu, "/");
  return /(?:^|\/)\.agents-anywhere(?:-alpha)?\/tools\//iu.test(normalized);
}

/**
 * Parses a catalog npm command like `npm install -g --ignore-scripts @earendil-works/pi-coding-agent`
 * into its package specifier and safe extra flags (stripping `npm`, `install`, and `-g`/`--global`).
 */
export function parseCatalogNpmCommand(command: string, options: { appendLatest?: boolean } = {}): ParsedNpmInstallCommand | null {
  const rawTokens = command
    .trim()
    .split(/\s+/u)
    .map((tok) => {
      if ((tok.startsWith("'") && tok.endsWith("'")) || (tok.startsWith('"') && tok.endsWith('"'))) {
        return tok.slice(1, -1);
      }
      return tok;
    })
    .filter(Boolean);
  if (rawTokens.length < 3) return null;
  const head = rawTokens[0]!.toLowerCase();
  if (head !== "npm" && head !== "npm.cmd") return null;
  if (rawTokens[1]!.toLowerCase() !== "install" && rawTokens[1]!.toLowerCase() !== "i") return null;

  const extraFlags: string[] = [];
  let packageSpec: string | null = null;
  for (let i = 2; i < rawTokens.length; i += 1) {
    const tok = rawTokens[i]!;
    if (tok === "-g" || tok === "--global") continue;
    if (tok.startsWith("-")) {
      // `--allow-scripts=...` is a pnpm/bun flag rather than a standard npm CLI flag; skip unknown flags cleanly.
      if (tok.startsWith("--allow-scripts")) continue;
      extraFlags.push(tok);
      continue;
    }
    packageSpec = tok;
  }
  if (!packageSpec) return null;

  if (options.appendLatest) {
    const slashIdx = packageSpec.indexOf("/");
    const tagIdx = packageSpec.indexOf("@", slashIdx >= 0 ? slashIdx + 1 : 1);
    if (tagIdx === -1) {
      packageSpec = `${packageSpec}@latest`;
    }
  }
  return { packageSpec, extraFlags };
}

// ── Mirror racing ──────────────────────────────────────────────────────────────────────────────────────────────

async function probeSingleRegistry(
  registry: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string> {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  signal?.addEventListener("abort", onParentAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const base = registry.replace(/\/+$/u, "");
    const res = await fetchImpl(`${base}/-/ping`, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${base}`);
    }
    // Drain body lightly so undici connections can be reused cleanly.
    await res.arrayBuffer().catch(() => undefined);
    return base;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onParentAbort);
  }
}

/**
 * Races `registry.npmmirror.com` and `registry.npmjs.org` and returns the fastest reachable registry
 * along with the remaining fallback registry. Falls back to `registry.npmjs.org` when all probes fail.
 */
export async function selectFastestNpmRegistry(options: {
  registries?: readonly string[];
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
} = {}): Promise<{ primary: string; fallbacks: string[] }> {
  const candidates = (options.registries && options.registries.length > 0 ? options.registries : NPM_CANDIDATE_REGISTRIES).map(
    (r) => r.replace(/\/+$/u, ""),
  );
  if (candidates.length === 1) {
    return { primary: candidates[0]!, fallbacks: [] };
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? REGISTRY_PROBE_TIMEOUT_MS;
  const raceAbort = new AbortController();
  const onOuterAbort = () => raceAbort.abort();
  options.signal?.addEventListener("abort", onOuterAbort, { once: true });
  try {
    const winner = await Promise.any(
      candidates.map((reg) => probeSingleRegistry(reg, fetchImpl, timeoutMs, raceAbort.signal)),
    );
    raceAbort.abort();
    return {
      primary: winner,
      fallbacks: candidates.filter((r) => r !== winner),
    };
  } catch {
    const official = candidates.find((r) => r === NPM_OFFICIAL_REGISTRY) ?? candidates[0]!;
    return {
      primary: official,
      fallbacks: candidates.filter((r) => r !== official),
    };
  } finally {
    options.signal?.removeEventListener("abort", onOuterAbort);
  }
}

// ── Pure-Node USTAR tarball extraction (zero external `tar` / system `npm` dependency) ─────────────────────────

function readTarString(buf: Buffer, offset: number, length: number): string {
  const slice = buf.subarray(offset, offset + length);
  const zero = slice.indexOf(0);
  return (zero >= 0 ? slice.subarray(0, zero) : slice).toString("utf8");
}

function parseTarOctal(buf: Buffer, offset: number, length: number): number {
  const raw = readTarString(buf, offset, length).trim();
  if (!raw) return 0;
  return Number.parseInt(raw, 8) || 0;
}

function parsePaxHeaders(content: string): Record<string, string> {
  const headers: Record<string, string> = {};
  let idx = 0;
  while (idx < content.length) {
    const space = content.indexOf(" ", idx);
    if (space === -1) break;
    const len = Number.parseInt(content.slice(idx, space), 10);
    if (!Number.isFinite(len) || len <= 0) break;
    const record = content.slice(space + 1, idx + len).replace(/\n$/u, "");
    const eq = record.indexOf("=");
    if (eq > 0) {
      headers[record.slice(0, eq)] = record.slice(eq + 1);
    }
    idx += len;
  }
  return headers;
}

/**
 * Extracts a gzipped npm tarball (`*.tgz`) into `destDir`, stripping the leading `package/` component
 * and rejecting any path traversal outside `destDir`.
 */
export function extractTarGz(tgzBuffer: Buffer, destDir: string): void {
  const tar = gunzipSync(tgzBuffer);
  mkdirSync(destDir, { recursive: true });
  const resolvedDest = path.resolve(destDir);

  let offset = 0;
  let pendingLongName: string | null = null;
  let pendingLongLink: string | null = null;
  let pendingPax: Record<string, string> | null = null;

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    // Two consecutive zero blocks mark end-of-archive.
    let allZero = true;
    for (let i = 0; i < 512; i += 1) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const rawName = readTarString(header, 0, 100);
    const mode = parseTarOctal(header, 100, 8);
    const size = parseTarOctal(header, 124, 12);
    const typeFlag = String.fromCharCode(header[156] ?? 0);
    const rawLink = readTarString(header, 157, 100);
    const prefix = readTarString(header, 345, 155);

    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) {
      throw new Error("Truncated tar archive");
    }
    const content = tar.subarray(dataStart, dataEnd);
    const paddedSize = Math.ceil(size / 512) * 512;
    offset = dataStart + paddedSize;

    if (typeFlag === "L") {
      pendingLongName = content.toString("utf8").replace(/\0+$/u, "");
      continue;
    }
    if (typeFlag === "K") {
      pendingLongLink = content.toString("utf8").replace(/\0+$/u, "");
      continue;
    }
    if (typeFlag === "x") {
      pendingPax = parsePaxHeaders(content.toString("utf8"));
      continue;
    }
    if (typeFlag === "g") {
      continue;
    }

    let entryName = pendingPax?.path ?? pendingLongName ?? (prefix ? `${prefix}/${rawName}` : rawName);
    const linkTarget = pendingPax?.linkpath ?? pendingLongLink ?? rawLink;
    pendingLongName = null;
    pendingLongLink = null;
    pendingPax = null;

    entryName = entryName.replace(/^\/+/u, "").replace(/\\/gu, "/");
    if (entryName.startsWith("package/")) {
      entryName = entryName.slice("package/".length);
    }
    if (!entryName || entryName === ".") continue;

    const targetPath = path.resolve(resolvedDest, entryName);
    if (targetPath !== resolvedDest && !targetPath.startsWith(`${resolvedDest}${path.sep}`)) {
      throw new Error(`Tar entry escapes destination directory: ${entryName}`);
    }

    if (typeFlag === "5") {
      mkdirSync(targetPath, { recursive: true });
    } else if (typeFlag === "0" || typeFlag === "\0" || typeFlag === "") {
      mkdirSync(path.dirname(targetPath), { recursive: true });
      writeFileSync(targetPath, content);
      if (process.platform !== "win32" && mode > 0) {
        try {
          chmodSync(targetPath, mode & 0o777);
        } catch {
          // Best-effort permission preserve.
        }
      }
    } else if (typeFlag === "2" && linkTarget) {
      mkdirSync(path.dirname(targetPath), { recursive: true });
      try {
        if (existsSync(targetPath) || lstatSync(targetPath)) {
          rmSync(targetPath, { force: true });
        }
      } catch {
        // target does not exist yet
      }
      try {
        symlinkSync(linkTarget, targetPath);
      } catch {
        // Ignore symlink failure on restricted Windows filesystems.
      }
    }
  }
}

// ── Managed Node shim & bootstrapped npm CLI ───────────────────────────────────────────────────────────────────

function isElectronRuntime(): boolean {
  return typeof (process.versions as Record<string, string | undefined>).electron === "string";
}

/** Escapes literal `%` characters in paths interpolated into Windows `.cmd` batch wrappers. */
export function escapeWindowsCmdValue(value: string): string {
  return value.replace(/%/gu, "%%");
}

function ensureManagedNodeShim(toolsRoot: string, platform: NodeJS.Platform): string {
  const runtimeBinDir = path.join(toolsRoot, ".runtime-bin");
  mkdirSync(runtimeBinDir, { recursive: true });
  const execPath = process.execPath;
  const electron = isElectronRuntime();

  if (platform === "win32") {
    const shimPath = path.join(runtimeBinDir, "node.cmd");
    const lines = [
      "@ECHO OFF",
      ...(electron ? ['SET "ELECTRON_RUN_AS_NODE=1"'] : []),
      `"${escapeWindowsCmdValue(execPath)}" %*`,
      "",
    ];
    writeFileSync(shimPath, lines.join("\r\n"), "utf8");
  } else {
    const shimPath = path.join(runtimeBinDir, "node");
    const quoted = `'${execPath.replace(/'/gu, "'\\''")}'`;
    const body = electron
      ? `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec ${quoted} "$@"\n`
      : `#!/bin/sh\nexec ${quoted} "$@"\n`;
    writeFileSync(shimPath, body, { encoding: "utf8", mode: 0o755 });
    chmodSync(shimPath, 0o755);
  }
  return runtimeBinDir;
}

/**
 * Writes self-contained `npm` and `npx` shims under `<toolsRoot>/.runtime-bin/` backed by our own
 * controlled Node/Electron runtime and `<toolsRoot>/.npm-runtime/bin/{npm,npx}-cli.js` so managed
 * installs and `npx`-based adapters (e.g. `amp-acp`) never depend on system Node/npm.
 */
export function ensureManagedNpmRuntimeShims(
  toolsRoot: string,
  runtimeBinDir: string,
  platform: NodeJS.Platform = process.platform,
): void {
  const runtimeBin = path.join(toolsRoot, ".npm-runtime", "bin");
  const execPath = process.execPath;
  const electron = isElectronRuntime();
  const pairs: ReadonlyArray<readonly [string, string]> = [
    ["npm", path.join(runtimeBin, "npm-cli.js")],
    ["npx", path.join(runtimeBin, "npx-cli.js")],
  ];

  for (const [name, cliJs] of pairs) {
    if (!existsSync(cliJs)) continue;
    if (platform === "win32") {
      const shimPath = path.join(runtimeBinDir, `${name}.cmd`);
      const lines = [
        "@ECHO OFF",
        "SETLOCAL",
        ...(electron ? ['SET "ELECTRON_RUN_AS_NODE=1"'] : []),
        `SET "PATH=${escapeWindowsCmdValue(runtimeBinDir)};%PATH%"`,
        `"${escapeWindowsCmdValue(execPath)}" "${escapeWindowsCmdValue(cliJs)}" %*`,
        "EXIT /B %ERRORLEVEL%",
        "",
      ];
      writeFileSync(shimPath, lines.join("\r\n"), "utf8");
    } else {
      const shimPath = path.join(runtimeBinDir, name);
      const qExec = `'${execPath.replace(/'/gu, "'\\''")}'`;
      const qCli = `'${cliJs.replace(/'/gu, "'\\''")}'`;
      const qBin = `'${runtimeBinDir.replace(/'/gu, "'\\''")}'`;
      const body = electron
        ? `#!/bin/sh\nPATH=${qBin}:"$PATH" ELECTRON_RUN_AS_NODE=1 exec ${qExec} ${qCli} "$@"\n`
        : `#!/bin/sh\nPATH=${qBin}:"$PATH" exec ${qExec} ${qCli} "$@"\n`;
      writeFileSync(shimPath, body, { encoding: "utf8", mode: 0o755 });
      chmodSync(shimPath, 0o755);
    }
  }
}

const ISOLATED_NPM_ENV_KEYS = new Set([
  "npm_config_prefix",
  "npm_config_global",
  "npm_config_userconfig",
  "npm_config_globalconfig",
  "npm_config_registry",
]);

/**
 * Strips user-level `NPM_CONFIG_*` overrides (such as custom global prefixes or broken registries)
 * so AA-managed installs always land deterministically inside `~/.agents-anywhere/tools/`.
 */
export function sanitizeManagedNpmEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    if (ISOLATED_NPM_ENV_KEYS.has(k.toLowerCase())) continue;
    out[k] = v;
  }
  return out;
}

function ensureManagedNpmrc(toolsRoot: string): string {
  const npmrcPath = path.join(toolsRoot, ".npmrc");
  if (!existsSync(npmrcPath)) {
    writeFileSync(npmrcPath, "# Managed by Agents Anywhere — isolates tool installs from user ~/.npmrc\n", "utf8");
  }
  return npmrcPath;
}

function prependPath(env: NodeJS.ProcessEnv, dir: string, platform: NodeJS.Platform): NodeJS.ProcessEnv {
  const sep = platform === "win32" ? ";" : ":";
  const pathKey =
    platform === "win32"
      ? (Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH")
      : "PATH";
  const current = env[pathKey] ?? "";
  const parts = current.split(sep).filter(Boolean);
  if (parts[0] === dir) return env;
  return {
    ...env,
    [pathKey]: [dir, ...parts.filter((p) => p !== dir)].join(sep),
  };
}

const SUPPORTED_SRI_ALGOS = new Set(["sha512", "sha384", "sha256", "sha1"]);

/**
 * Verifies a downloaded npm tarball against registry `dist.integrity` (SRI, e.g. `sha512-...` / `sha1-...`)
 * or legacy `dist.shasum` (40-char SHA-1 hex) when provided by metadata.
 */
export function verifyNpmTarballIntegrity(
  buffer: Buffer,
  dist?: { integrity?: unknown; shasum?: unknown },
): { ok: true } | { ok: false; reason: string } {
  const integrity = typeof dist?.integrity === "string" ? dist.integrity.trim() : "";
  if (integrity) {
    const tokens = integrity.split(/\s+/u).filter(Boolean);
    let parsedAnySupported = false;
    for (const token of tokens) {
      const dash = token.indexOf("-");
      if (dash <= 0) continue;
      const algo = token.slice(0, dash).toLowerCase();
      const expectedB64 = token.slice(dash + 1);
      if (!SUPPORTED_SRI_ALGOS.has(algo) || !expectedB64) continue;
      parsedAnySupported = true;
      const expected = Buffer.from(expectedB64, "base64");
      const actual = createHash(algo).update(buffer).digest();
      if (expected.length === actual.length && timingSafeEqual(expected, actual)) {
        return { ok: true };
      }
    }
    return {
      ok: false,
      reason: parsedAnySupported
        ? `tarball integrity mismatch (expected ${integrity})`
        : `unsupported tarball integrity format (${integrity})`,
    };
  }
  const shasum = typeof dist?.shasum === "string" ? dist.shasum.trim().toLowerCase() : "";
  if (shasum) {
    const actual = createHash("sha1").update(buffer).digest("hex");
    if (actual.length === shasum.length && timingSafeEqual(Buffer.from(actual), Buffer.from(shasum))) {
      return { ok: true };
    }
    return { ok: false, reason: `tarball shasum mismatch (expected ${shasum}, got ${actual})` };
  }
  return { ok: true };
}

/**
 * Ensures `<toolsRoot>/.npm-runtime/bin/npm-cli.js` exists by fetching the pure-JS `npm` tarball
 * from `registry` when system `npm` is not installed.
 */
async function ensureBootstrappedNpmCli(options: {
  toolsRoot: string;
  registry: string;
  fetchImpl: typeof fetch;
  signal?: AbortSignal;
}): Promise<string> {
  const runtimeDir = path.join(options.toolsRoot, ".npm-runtime");
  const cliJs = path.join(runtimeDir, "bin", "npm-cli.js");
  if (existsSync(cliJs)) return cliJs;

  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  options.signal?.addEventListener("abort", onParentAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), BOOTSTRAP_FETCH_TIMEOUT_MS);
  try {
    const base = options.registry.replace(/\/+$/u, "");
    const metaRes = await options.fetchImpl(`${base}/npm/latest`, {
      headers: { accept: "application/json" },
      signal: controller.signal,
    });
    if (!metaRes.ok) {
      throw new Error(`Failed to fetch npm metadata from ${base} (HTTP ${metaRes.status})`);
    }
    const meta = (await metaRes.json()) as { dist?: { tarball?: unknown; integrity?: unknown; shasum?: unknown } };
    const tarballUrl = typeof meta?.dist?.tarball === "string" ? meta.dist.tarball : null;
    if (!tarballUrl) {
      throw new Error(`Missing npm tarball URL in metadata from ${base}`);
    }
    const tgzRes = await options.fetchImpl(tarballUrl, { signal: controller.signal });
    if (!tgzRes.ok) {
      throw new Error(`Failed to download npm runtime tarball (HTTP ${tgzRes.status})`);
    }
    const tgzBuf = Buffer.from(await tgzRes.arrayBuffer());
    const suffix = `${Date.now()}-${randomBytes(4).toString("hex")}`;
    const staging = `${runtimeDir}.tmp-${suffix}`;
    const tempTarball = `${staging}.tgz`;
    rmSync(staging, { recursive: true, force: true });
    rmSync(tempTarball, { force: true });
    try {
      mkdirSync(path.dirname(runtimeDir), { recursive: true });
      writeFileSync(tempTarball, tgzBuf);
      const integrityCheck = verifyNpmTarballIntegrity(tgzBuf, meta.dist);
      if (!integrityCheck.ok) {
        throw new Error(`npm runtime tarball integrity check failed from ${base}: ${integrityCheck.reason}`);
      }
      extractTarGz(tgzBuf, staging);
      const stagedCli = path.join(staging, "bin", "npm-cli.js");
      if (!existsSync(stagedCli)) {
        throw new Error("Extracted npm runtime is missing bin/npm-cli.js");
      }
      rmSync(runtimeDir, { recursive: true, force: true });
      renameSync(staging, runtimeDir);
    } finally {
      rmSync(tempTarball, { force: true });
      rmSync(staging, { recursive: true, force: true });
    }
    return cliJs;
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onParentAbort);
  }
}

/**
 * Generates self-sufficient wrappers in `<toolsRoot>/bin/` for binaries installed into
 * `<toolsRoot>/node_modules/.bin/` so agents run cleanly even when system `node` is absent from PATH.
 */
export function syncManagedToolWrappers(
  toolsRoot: string,
  runtimeBinDir: string,
  platform: NodeJS.Platform = process.platform,
): void {
  const dotBin = path.join(toolsRoot, "node_modules", ".bin");
  if (!existsSync(dotBin)) return;
  const binDir = path.join(toolsRoot, "bin");
  mkdirSync(binDir, { recursive: true });

  const entries = readdirSync(dotBin);
  if (platform === "win32") {
    const cmdBases = new Set(
      entries.filter((n) => n.toLowerCase().endsWith(".cmd")).map((n) => n.slice(0, -4).toLowerCase()),
    );
    for (const name of entries) {
      const lower = name.toLowerCase();
      if (lower.endsWith(".cmd")) {
        const target = path.join(dotBin, name);
        const wrapper = path.join(binDir, name);
        // Prefer real console `node.exe` when present on PATH; fall back to our controlled
        // `.runtime-bin\node.cmd` (`ELECTRON_RUN_AS_NODE=1`) whenever system Node is absent.
        const body = [
          "@ECHO OFF",
          "SETLOCAL",
          `WHERE node.exe >NUL 2>NUL || SET "PATH=%PATH%;${escapeWindowsCmdValue(runtimeBinDir)}"`,
          `CALL "${escapeWindowsCmdValue(target)}" %*`,
          "EXIT /B %ERRORLEVEL%",
          "",
        ].join("\r\n");
        writeFileSync(wrapper, body, "utf8");
      } else if (lower.endsWith(".exe") && !cmdBases.has(lower.slice(0, -4))) {
        const target = path.join(dotBin, name);
        const wrapper = path.join(binDir, `${name.slice(0, -4)}.cmd`);
        const body = ["@ECHO OFF", `"${escapeWindowsCmdValue(target)}" %*`, ""].join("\r\n");
        writeFileSync(wrapper, body, "utf8");
      }
    }
    return;
  }

  for (const name of entries) {
    if (name.endsWith(".cmd") || name.endsWith(".ps1")) continue;
    const target = path.join(dotBin, name);
    const wrapper = path.join(binDir, name);
    const quotedTarget = `'${target.replace(/'/gu, "'\\''")}'`;
    const quotedRuntime = `'${runtimeBinDir.replace(/'/gu, "'\\''")}'`;
    const body = [
      "#!/bin/sh",
      `if ! command -v node >/dev/null 2>&1; then PATH=${quotedRuntime}:"$PATH"; export PATH; fi`,
      `exec ${quotedTarget} "$@"`,
      "",
    ].join("\n");
    writeFileSync(wrapper, body, { encoding: "utf8", mode: 0o755 });
    chmodSync(wrapper, 0o755);
  }
}

function ensureToolsPackageJson(toolsRoot: string): void {
  mkdirSync(toolsRoot, { recursive: true });
  const pkgJsonPath = path.join(toolsRoot, "package.json");
  if (!existsSync(pkgJsonPath)) {
    writeFileSync(
      pkgJsonPath,
      `${JSON.stringify({ name: "agents-anywhere-managed-tools", private: true }, null, 2)}\n`,
      "utf8",
    );
    return;
  }
  try {
    JSON.parse(readFileSync(pkgJsonPath, "utf8"));
  } catch {
    writeFileSync(
      pkgJsonPath,
      `${JSON.stringify({ name: "agents-anywhere-managed-tools", private: true }, null, 2)}\n`,
      "utf8",
    );
  }
}

function killManagedNpmTree(child: ChildProcess, force: boolean, platform: NodeJS.Platform): void {
  const pid = child.pid;
  if (pid === undefined) return;
  const childAlive = child.exitCode === null && child.signalCode === null;
  if (platform === "win32") {
    killChildProcessTree(child, { signal: force ? "SIGKILL" : "SIGTERM" });
    return;
  }
  const sig: NodeJS.Signals = force ? "SIGKILL" : "SIGTERM";
  try {
    process.kill(-pid, sig);
  } catch {
    if (childAlive) {
      try {
        child.kill(sig);
      } catch {
        // already exited
      }
    }
  }
}

function spawnNpmProcess(
  command: string,
  args: readonly string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    signal?: AbortSignal;
    platform: NodeJS.Platform;
    onOutput?: (outputTail: string, chunkCount: number) => void;
  },
): Promise<ManagedNpmInstallResult> {
  return new Promise((resolve) => {
    if (options.signal?.aborted) {
      resolve({ exitCode: null, output: "", error: "install cancelled" });
      return;
    }
    const resolved =
      options.platform === "win32"
        ? resolveWindowsSpawnCommand(command, args, { platform: options.platform, env: options.env })
        : { command, args: [...args] };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(resolved.command, resolved.args, {
        cwd: options.cwd,
        env: compactEnv(options.env),
        stdio: ["ignore", "pipe", "pipe"],
        detached: options.platform !== "win32",
        windowsHide: true,
        ...(resolved.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });
    } catch (err) {
      resolve({ exitCode: null, output: "", error: err instanceof Error ? err.message : String(err) });
      return;
    }

    let output = "";
    let chunks = 0;
    const append = (chunk: Buffer) => {
      output = (output + chunk.toString("utf8")).slice(-KEPT_OUTPUT);
      chunks += 1;
      options.onOutput?.(output, chunks);
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);

    let settled = false;
    let killEscalation: NodeJS.Timeout | undefined;
    const clearEscalation = () => {
      if (killEscalation) {
        clearTimeout(killEscalation);
        killEscalation = undefined;
      }
    };
    const finish = (result: ManagedNpmInstallResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };

    const terminateTree = (errorMessage: string) => {
      killManagedNpmTree(child, false, options.platform);
      if (!killEscalation) {
        killEscalation = setTimeout(() => {
          killEscalation = undefined;
          // Escalate to the entire detached process group even if the direct npm child already exited
          // leaving grandchildren alive holding stdio open.
          killManagedNpmTree(child, true, options.platform);
        }, 2_000);
        killEscalation.unref?.();
      }
      finish({ exitCode: null, output, error: errorMessage });
    };
    const onAbort = () => terminateTree("install cancelled");
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      terminateTree(`the install did not finish in ${Math.round(options.timeoutMs / 60_000)} minutes`);
    }, options.timeoutMs);
    timer.unref?.();

    child.on("error", (err) => {
      clearEscalation();
      finish({ exitCode: null, output, error: err.message });
    });
    child.on("close", (code) => {
      clearEscalation();
      finish({ exitCode: code, output });
    });
  });
}

export interface RunManagedNpmInstallOptions {
  packageSpec: string;
  extraFlags?: readonly string[];
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  timeoutMs: number;
  signal?: AbortSignal;
  platform?: NodeJS.Platform;
  /** Override candidate registries (defaults to `[npmmirror, npmjs]`). */
  registries?: readonly string[];
  /** Optional live progress callback for staged UI indicators and log streaming. */
  onProgress?: (event: ManagedNpmProgressEvent) => void;
}

function registryHostLabel(registry: string): string {
  try {
    return new URL(registry).host;
  } catch {
    return registry;
  }
}

/** Per-`toolsRoot` FIFO mutex serializing concurrent managed-npm installs/updates. */
const toolsRootQueues = new Map<string, Promise<void>>();

async function withToolsRootLock<T>(
  toolsRoot: string,
  signal: AbortSignal | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const key = path.resolve(toolsRoot);
  const prev = toolsRootQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => gate);
  toolsRootQueues.set(key, tail);

  try {
    if (signal) {
      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) {
          reject(new Error("install cancelled"));
          return;
        }
        const onAbort = () => reject(new Error("install cancelled"));
        signal.addEventListener("abort", onAbort, { once: true });
        void prev.then(() => {
          signal.removeEventListener("abort", onAbort);
          resolve();
        });
      });
    } else {
      await prev;
    }
    return await fn();
  } finally {
    release();
    if (toolsRootQueues.get(key) === tail) {
      toolsRootQueues.delete(key);
    }
  }
}

/**
 * Installs or updates an npm package into `~/.agents-anywhere/tools/` using the fastest reachable
 * registry, automatically falling back to the secondary registry on failure and bootstrapping
 * npm on top of the Connector's own Node/Electron runtime when system `node`/`npm` is unavailable.
 */
export async function runManagedNpmInstall(options: RunManagedNpmInstallOptions): Promise<ManagedNpmInstallResult> {
  const platform = options.platform ?? process.platform;
  const envHome =
    platform === "win32"
      ? options.env?.USERPROFILE?.trim() || options.env?.HOME?.trim()
      : options.env?.HOME?.trim() || options.env?.USERPROFILE?.trim();
  const toolsRoot = resolveManagedToolsRoot(
    options.homeDir ?? envHome ?? os.homedir(),
    options.env ?? process.env,
  );
  if (options.signal?.aborted) {
    return { exitCode: null, output: "", error: "install cancelled" };
  }

  try {
    return await withToolsRootLock(toolsRoot, options.signal, () =>
      runManagedNpmInstallUnlocked(options, toolsRoot, platform),
    );
  } catch (err) {
    if (options.signal?.aborted) {
      return { exitCode: null, output: "", error: "install cancelled" };
    }
    return { exitCode: null, output: "", error: err instanceof Error ? err.message : String(err) };
  }
}

async function runManagedNpmInstallUnlocked(
  options: RunManagedNpmInstallOptions,
  toolsRoot: string,
  platform: NodeJS.Platform,
): Promise<ManagedNpmInstallResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const emit = (event: ManagedNpmProgressEvent) => {
    try {
      options.onProgress?.(event);
    } catch {
      // Never let progress listener errors break installation.
    }
  };

  emit({ stage: "preparing", progress: 8 });
  ensureToolsPackageJson(toolsRoot);
  const managedNpmrc = ensureManagedNpmrc(toolsRoot);

  // Always run managed installs with AA's own controlled Node/Electron runtime + bootstrapped
  // pure-JS npm CLI under `~/.agents-anywhere/tools/.npm-runtime/`, isolated from user `~/.npmrc`
  // and uncontrolled system `node`/`npm.cmd` installations.
  const baseEnv: NodeJS.ProcessEnv = sanitizeManagedNpmEnv(options.env ?? process.env);
  const runtimeBinDir = ensureManagedNodeShim(toolsRoot, platform);
  const childEnv = prependPath(baseEnv, runtimeBinDir, platform);

  emit({ stage: "probing_registry", progress: 18 });
  const { primary, fallbacks } = await selectFastestNpmRegistry({
    ...(options.registries ? { registries: options.registries } : {}),
    fetchImpl,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  const tryRegistries = [primary, ...fallbacks];

  let lastResult: ManagedNpmInstallResult = {
    exitCode: 1,
    output: "",
    error: "No reachable npm registry",
  };

  for (const registry of tryRegistries) {
    if (options.signal?.aborted) {
      return { exitCode: null, output: lastResult.output, error: "install cancelled" };
    }
    const host = registryHostLabel(registry);
    let execEnv = childEnv;

    const cachedNpmCli = path.join(toolsRoot, ".npm-runtime", "bin", "npm-cli.js");
    if (!existsSync(cachedNpmCli)) {
      emit({ stage: "bootstrapping_runtime", progress: 30, detail: host });
    }
    let npmCliJs: string;
    try {
      npmCliJs = await ensureBootstrappedNpmCli({
        toolsRoot,
        registry,
        fetchImpl,
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (err) {
      lastResult = {
        exitCode: 1,
        output: lastResult.output,
        error: err instanceof Error ? err.message : String(err),
        registry,
      };
      continue;
    }
    ensureManagedNpmRuntimeShims(toolsRoot, runtimeBinDir, platform);

    const spawnCommand = process.execPath;
    const spawnPrefixArgs = [npmCliJs];
    if (isElectronRuntime()) {
      execEnv = { ...childEnv, ELECTRON_RUN_AS_NODE: "1" };
    }

    const npmArgs = [
      ...spawnPrefixArgs,
      "install",
      "--prefix",
      toolsRoot,
      "--userconfig",
      managedNpmrc,
      "--registry",
      registry,
      "--no-audit",
      "--no-fund",
      "--no-update-notifier",
      ...(options.extraFlags ?? []),
      options.packageSpec,
    ];

    emit({ stage: "downloading", progress: 42, detail: host });
    const res = await spawnNpmProcess(spawnCommand, npmArgs, {
      cwd: toolsRoot,
      env: execEnv,
      timeoutMs: options.timeoutMs,
      ...(options.signal ? { signal: options.signal } : {}),
      platform,
      onOutput: (outputTail, chunkCount) => {
        // Advance smoothly across 42..78% as npm emits output chunks.
        const pct = Math.min(78, 42 + Math.round(36 * (1 - Math.exp(-chunkCount / 10))));
        emit({ stage: "downloading", progress: pct, detail: host, output: outputTail });
      },
    });
    lastResult = { ...res, registry };

    if (res.exitCode === 0 && res.error === undefined) {
      emit({ stage: "installing", progress: 84, detail: host, output: res.output });
      syncManagedToolWrappers(toolsRoot, runtimeBinDir, platform);
      return lastResult;
    }
  }

  return lastResult;
}
