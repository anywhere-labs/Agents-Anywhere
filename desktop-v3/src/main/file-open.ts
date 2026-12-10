/**
 * Local file & folder OS integration for `desktop-v3`:
 * - `openLocalPath`: open a file with its OS default application or a folder in Finder / File Explorer.
 * - `showLocalPathInFolder`: reveal & select a file or folder in Finder / File Explorer.
 * - `listLocalOpenWithApps`: discover compatible installed applications (macOS LaunchServices /
 *   NSWorkspace, Windows well-known installed editors & apps, Linux desktop editors) with TTL caching.
 * - `openLocalPathWithApp`: open a file or folder with a chosen application, or present the OS-native
 *   "Open With / Choose Application" picker when `appPath` is omitted.
 */

import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, promises as fsPromises, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import type { DesktopFileActionResult, DesktopOpenWithApp } from "../shared/bridge.js";

const execFileAsync = promisify(execFile);

const MAX_APPS = 12;
const OPEN_WITH_CACHE_TTL_MS = 60_000;
const OPEN_WITH_CACHE_MAX = 64;

/** JXA script querying macOS AppKit `NSWorkspace` for default & compatible apps in ~50ms. */
const MACOS_OPEN_WITH_JXA = `
ObjC.import("AppKit");
ObjC.import("Foundation");
function run(argv) {
  const filePath = argv[0];
  if (!filePath) return "[]";
  const url = $.NSURL.fileURLWithPath(filePath);
  const ws = $.NSWorkspace.sharedWorkspace;
  const fm = $.NSFileManager.defaultManager;
  const defUrl = ws.URLForApplicationToOpenURL(url);
  const defPath = defUrl ? ObjC.unwrap(defUrl.path) : null;
  const urls = ws.URLsForApplicationsToOpenURL(url);
  const out = [];
  const seen = new Set();
  const count = urls ? urls.count : 0;
  for (let i = 0; i < count; i++) {
    const appUrl = urls.objectAtIndex(i);
    const p = ObjC.unwrap(appUrl.path);
    if (!p || seen.has(p)) continue;
    seen.add(p);
    let name = ObjC.unwrap(fm.displayNameAtPath(p)) || p.split("/").pop() || "";
    name = String(name).replace(/\\.app$/i, "").trim();
    if (!name) continue;
    out.push({ name, path: p, isDefault: p === defPath });
  }
  return JSON.stringify(out);
}
`;

export function stripElectronNodeEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

export interface ValidatedLocalPath {
  resolved: string;
  isDirectory: boolean;
  isFile: boolean;
}

/**
 * Validate that a renderer-provided path is a clean absolute path pointing to an existing file or folder.
 * Rejects empty strings, NUL bytes, URL schemes, and non-existent paths.
 */
export async function validateExistingLocalPath(
  rawPath: unknown,
  platform: NodeJS.Platform = process.platform,
): Promise<{ ok: true; value: ValidatedLocalPath } | { ok: false; error: string }> {
  if (typeof rawPath !== "string") return { ok: false, error: "invalid_path" };
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0")) return { ok: false, error: "invalid_path" };
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//u.test(trimmed)) return { ok: false, error: "invalid_path" };
  const isAbs = platform === "win32" ? path.win32.isAbsolute(trimmed) : path.posix.isAbsolute(trimmed);
  if (!isAbs) return { ok: false, error: "path_not_absolute" };
  const resolved = platform === "win32" ? path.win32.resolve(trimmed) : path.posix.resolve(trimmed);
  try {
    const st = await fsPromises.stat(resolved);
    return {
      ok: true,
      value: {
        resolved,
        isDirectory: st.isDirectory(),
        isFile: st.isFile(),
      },
    };
  } catch {
    return { ok: false, error: "path_not_found" };
  }
}

function macAppTier(appPath: string, isDefault: boolean): number {
  if (isDefault) return 0;
  if (appPath.startsWith("/Applications/")) return 1;
  if (/^\/Users\/[^/]+\/Applications\//u.test(appPath)) return 2;
  if (appPath.startsWith("/System/Applications/")) return 3;
  if (appPath.includes("/Cryptexes/App/System/Applications/")) return 3;
  if (appPath === "/System/Library/CoreServices/Finder.app") return 4;
  return 5;
}

function isNoisyMacAppPath(appPath: string, isDefault: boolean): boolean {
  if (isDefault) return false;
  if (appPath === "/System/Library/CoreServices/Finder.app") return false;
  if (
    appPath.includes("/Library/Caches/") ||
    appPath.includes("/node_modules/") ||
    appPath.includes("/DerivedData/") ||
    appPath.startsWith("/tmp/") ||
    appPath.startsWith("/private/tmp/") ||
    appPath.startsWith("/var/folders/") ||
    appPath.startsWith("/private/var/folders/")
  ) {
    return true;
  }
  // Skip nested helper apps inside another `.app/Contents/` (e.g. Xcode Instruments/Simulator helpers).
  if (/\.app\/Contents\//iu.test(appPath)) {
    return true;
  }
  return false;
}

/**
 * Pure parser & filter for macOS `NSWorkspace` app JSON output.
 * Removes cache/nested helper noise, deduplicates by display name (preferring default & `/Applications`),
 * and orders default app first.
 */
export function parseAndFilterMacOpenWithApps(rawJson: string): DesktopOpenWithApp[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const candidates: DesktopOpenWithApp[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const name = typeof obj.name === "string" ? obj.name.trim() : "";
    const appPath = typeof obj.path === "string" ? obj.path.trim() : "";
    const isDefault = Boolean(obj.isDefault);
    if (!name || !appPath || !appPath.startsWith("/")) continue;
    if (isNoisyMacAppPath(appPath, isDefault)) continue;
    candidates.push({ name, path: appPath, isDefault });
  }

  candidates.sort((a, b) => {
    const tierDiff = macAppTier(a.path, a.isDefault) - macAppTier(b.path, b.isDefault);
    if (tierDiff !== 0) return tierDiff;
    return a.name.localeCompare(b.name);
  });

  const seenPaths = new Set<string>();
  const seenNames = new Set<string>();
  const out: DesktopOpenWithApp[] = [];
  for (const app of candidates) {
    const normPath = app.path.toLowerCase();
    const normName = app.name.toLowerCase();
    if (seenPaths.has(normPath) || seenNames.has(normName)) continue;
    seenPaths.add(normPath);
    seenNames.add(normName);
    out.push(app);
    if (out.length >= MAX_APPS) break;
  }
  return out;
}

interface CandidateAppSpec {
  name: string;
  paths: readonly string[];
  supportsFolders?: boolean;
  /** Optional extension filter; omit to match all non-directory files. */
  extensions?: ReadonlySet<string>;
}

const TEXT_OR_CODE_EXTS = new Set([
  ".txt", ".md", ".markdown", ".mdx", ".json", ".jsonc", ".yaml", ".yml", ".toml", ".ini", ".cfg",
  ".conf", ".env", ".log", ".csv", ".tsv", ".xml", ".svg", ".html", ".htm", ".css", ".scss",
  ".less", ".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts", ".py", ".rb", ".go",
  ".rs", ".java", ".kt", ".swift", ".c", ".h", ".cpp", ".hpp", ".cs", ".php", ".sh", ".bash",
  ".zsh", ".ps1", ".bat", ".cmd", ".sql", ".graphql", ".proto", ".dockerfile", ".gitignore",
]);

const MARKDOWN_EXTS = new Set([".md", ".markdown", ".mdx"]);

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".svg", ".avif"]);

/**
 * Discover common installed Windows applications on disk without spawning subprocesses.
 * Users can always click "Choose Another App..." to invoke the native Windows Open With dialog.
 */
export function discoverWindowsOpenWithApps(
  opts: {
    ext: string;
    isDirectory: boolean;
    env?: NodeJS.ProcessEnv;
    exists?: (p: string) => boolean;
  },
): DesktopOpenWithApp[] {
  const env = opts.env ?? process.env;
  const exists = opts.exists ?? existsSync;
  const localAppData = env.LOCALAPPDATA || "";
  const programFiles = env.PROGRAMFILES || env.ProgramFiles || "C:\\Program Files";
  const programFilesX86 = env["PROGRAMFILES(X86)"] || env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const windir = env.WINDIR || env.SystemRoot || "C:\\Windows";
  const ext = opts.ext.toLowerCase();

  const specs: CandidateAppSpec[] = [
    {
      name: "Cursor",
      supportsFolders: true,
      paths: [
        localAppData ? path.win32.join(localAppData, "Programs", "cursor", "Cursor.exe") : "",
        path.win32.join(programFiles, "cursor", "Cursor.exe"),
      ],
    },
    {
      name: "Visual Studio Code",
      supportsFolders: true,
      paths: [
        localAppData ? path.win32.join(localAppData, "Programs", "Microsoft VS Code", "Code.exe") : "",
        path.win32.join(programFiles, "Microsoft VS Code", "Code.exe"),
      ],
    },
    {
      name: "Visual Studio Code - Insiders",
      supportsFolders: true,
      paths: [
        localAppData ? path.win32.join(localAppData, "Programs", "Microsoft VS Code Insiders", "Code - Insiders.exe") : "",
      ],
    },
    {
      name: "Antigravity",
      supportsFolders: true,
      paths: [
        localAppData ? path.win32.join(localAppData, "Programs", "Antigravity", "Antigravity.exe") : "",
        path.win32.join(programFiles, "Antigravity", "Antigravity.exe"),
      ],
    },
    {
      name: "Windsurf",
      supportsFolders: true,
      paths: [
        localAppData ? path.win32.join(localAppData, "Programs", "Windsurf", "Windsurf.exe") : "",
        path.win32.join(programFiles, "Windsurf", "Windsurf.exe"),
      ],
    },
    {
      name: "Sublime Text",
      supportsFolders: true,
      paths: [
        path.win32.join(programFiles, "Sublime Text", "sublime_text.exe"),
        path.win32.join(programFiles, "Sublime Text 3", "sublime_text.exe"),
      ],
    },
    {
      name: "Notepad++",
      supportsFolders: false,
      extensions: TEXT_OR_CODE_EXTS,
      paths: [
        path.win32.join(programFiles, "Notepad++", "notepad++.exe"),
        path.win32.join(programFilesX86, "Notepad++", "notepad++.exe"),
      ],
    },
    {
      name: "Typora",
      supportsFolders: false,
      extensions: MARKDOWN_EXTS,
      paths: [
        path.win32.join(programFiles, "Typora", "Typora.exe"),
        localAppData ? path.win32.join(localAppData, "Programs", "Typora", "Typora.exe") : "",
      ],
    },
    {
      name: "Windows Terminal",
      supportsFolders: true,
      paths: [
        localAppData ? path.win32.join(localAppData, "Microsoft", "WindowsApps", "wt.exe") : "",
      ],
    },
    {
      name: "Notepad",
      supportsFolders: false,
      extensions: TEXT_OR_CODE_EXTS,
      paths: [
        path.win32.join(windir, "System32", "notepad.exe"),
      ],
    },
    {
      name: "Paint",
      supportsFolders: false,
      extensions: IMAGE_EXTS,
      paths: [
        path.win32.join(windir, "System32", "mspaint.exe"),
      ],
    },
  ];

  const out: DesktopOpenWithApp[] = [];
  for (const spec of specs) {
    if (opts.isDirectory) {
      if (!spec.supportsFolders) continue;
    } else if (spec.extensions && ext && !spec.extensions.has(ext)) {
      continue;
    } else if (!spec.extensions && spec.name === "Windows Terminal") {
      // Windows Terminal makes sense for folders, not arbitrary files.
      continue;
    }
    const found = spec.paths.find((candidate) => candidate.length > 0 && exists(candidate));
    if (found) {
      out.push({ name: spec.name, path: found, isDefault: false });
      if (out.length >= MAX_APPS) break;
    }
  }
  return out;
}

/**
 * Discover common installed Linux desktop editors on disk.
 */
export function discoverLinuxOpenWithApps(
  opts: {
    isDirectory: boolean;
    exists?: (p: string) => boolean;
  },
): DesktopOpenWithApp[] {
  const exists = opts.exists ?? existsSync;
  const specs: Array<{ name: string; paths: readonly string[]; supportsFolders: boolean }> = [
    { name: "Cursor", paths: ["/usr/bin/cursor", "/usr/local/bin/cursor"], supportsFolders: true },
    { name: "Visual Studio Code", paths: ["/usr/bin/code", "/usr/share/code/code", "/snap/bin/code"], supportsFolders: true },
    { name: "Zed", paths: ["/usr/bin/zed", "/usr/local/bin/zed"], supportsFolders: true },
    { name: "Sublime Text", paths: ["/usr/bin/subl", "/opt/sublime_text/sublime_text"], supportsFolders: true },
    { name: "Text Editor", paths: ["/usr/bin/gnome-text-editor", "/usr/bin/gedit", "/usr/bin/kate"], supportsFolders: false },
  ];
  const out: DesktopOpenWithApp[] = [];
  for (const spec of specs) {
    if (opts.isDirectory && !spec.supportsFolders) continue;
    const found = spec.paths.find((p) => exists(p));
    if (found) out.push({ name: spec.name, path: found, isDefault: false });
  }
  return out;
}

// ── Main-process TTL cache & OS executors ────────────────────────────────────────────────────────────────────────

interface CacheEntry {
  expiresAt: number;
  apps: DesktopOpenWithApp[];
}

const openWithCache = new Map<string, CacheEntry>();

export function clearOpenWithCache(): void {
  openWithCache.clear();
}

function cacheKeyFor(resolved: string, isDirectory: boolean): string {
  if (isDirectory) return "__dir__";
  const base = path.basename(resolved);
  const ext = path.extname(base).toLowerCase();
  return ext ? `ext:${ext}` : `file:${base.toLowerCase()}`;
}

async function queryMacOpenWithApps(resolved: string, env: NodeJS.ProcessEnv): Promise<DesktopOpenWithApp[]> {
  try {
    const { stdout } = await execFileAsync(
      "osascript",
      ["-l", "JavaScript", "-e", MACOS_OPEN_WITH_JXA, "--", resolved],
      { timeout: 2500, maxBuffer: 512 * 1024, env: stripElectronNodeEnv(env) },
    );
    return parseAndFilterMacOpenWithApps(stdout);
  } catch {
    return [];
  }
}

export interface LocalFileHostDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  shellOpenPath: (targetPath: string) => Promise<string>;
  shellShowItemInFolder: (targetPath: string) => void;
  chooseApplicationDialog?: () => Promise<string | null>;
}

export async function openLocalPath(
  rawPath: unknown,
  deps: Pick<LocalFileHostDeps, "platform" | "shellOpenPath">,
): Promise<DesktopFileActionResult> {
  const checked = await validateExistingLocalPath(rawPath, deps.platform);
  if (!checked.ok) return { ok: false, error: checked.error };
  try {
    const err = await deps.shellOpenPath(checked.value.resolved);
    if (err) return { ok: false, error: err };
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function showLocalPathInFolder(
  rawPath: unknown,
  deps: Pick<LocalFileHostDeps, "platform" | "shellShowItemInFolder">,
): Promise<DesktopFileActionResult> {
  const checked = await validateExistingLocalPath(rawPath, deps.platform);
  if (!checked.ok) return { ok: false, error: checked.error };
  try {
    deps.shellShowItemInFolder(checked.value.resolved);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function listLocalOpenWithApps(
  rawPath: unknown,
  deps: Pick<LocalFileHostDeps, "platform" | "env"> = {},
): Promise<DesktopOpenWithApp[]> {
  const platform = deps.platform ?? process.platform;
  const checked = await validateExistingLocalPath(rawPath, platform);
  if (!checked.ok) return [];

  const key = `${platform}:${cacheKeyFor(checked.value.resolved, checked.value.isDirectory)}`;
  const now = Date.now();
  const hit = openWithCache.get(key);
  if (hit && hit.expiresAt > now) {
    return hit.apps;
  }

  let apps: DesktopOpenWithApp[];
  if (platform === "darwin") {
    apps = await queryMacOpenWithApps(checked.value.resolved, deps.env ?? process.env);
  } else if (platform === "win32") {
    apps = discoverWindowsOpenWithApps({
      ext: path.win32.extname(checked.value.resolved),
      isDirectory: checked.value.isDirectory,
      env: deps.env ?? process.env,
    });
  } else {
    apps = discoverLinuxOpenWithApps({ isDirectory: checked.value.isDirectory });
  }

  if (openWithCache.size >= OPEN_WITH_CACHE_MAX) {
    const oldest = openWithCache.keys().next().value;
    if (oldest !== undefined) openWithCache.delete(oldest);
  }
  openWithCache.set(key, { expiresAt: now + OPEN_WITH_CACHE_TTL_MS, apps });
  return apps;
}

function spawnDetachedApp(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<DesktopFileActionResult> {
  return new Promise((resolve) => {
    try {
      const child = spawn(command, [...args], {
        detached: true,
        stdio: "ignore",
        env: stripElectronNodeEnv(env),
      });
      let settled = false;
      child.once("error", (err) => {
        if (settled) return;
        settled = true;
        resolve({ ok: false, error: err.message });
      });
      child.once("spawn", () => {
        child.unref();
        if (settled) return;
        settled = true;
        resolve({ ok: true });
      });
    } catch (err) {
      resolve({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });
}

export async function openLocalPathWithApp(
  rawPath: unknown,
  rawAppPath: unknown,
  deps: LocalFileHostDeps,
): Promise<DesktopFileActionResult> {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const checked = await validateExistingLocalPath(rawPath, platform);
  if (!checked.ok) return { ok: false, error: checked.error };
  const target = checked.value.resolved;

  const explicitApp = typeof rawAppPath === "string" ? rawAppPath.trim() : "";

  if (!explicitApp) {
    // User chose "Choose Another App..."
    if (platform === "win32" && !checked.value.isDirectory) {
      // Native Windows "How do you want to open this file?" picker (supported on files).
      return spawnDetachedApp("rundll32.exe", ["shell32.dll,OpenAs_RunDLL", target], env);
    }
    if (deps.chooseApplicationDialog) {
      const chosen = await deps.chooseApplicationDialog();
      if (!chosen) return { ok: true, canceled: true };
      return openLocalPathWithApp(target, chosen, deps);
    }
    return openLocalPath(target, deps);
  }

  const checkedApp = await validateExistingLocalPath(explicitApp, platform);
  if (!checkedApp.ok) return { ok: false, error: "app_not_found" };
  const resolvedApp = checkedApp.value.resolved;

  if (platform === "darwin") {
    try {
      await execFileAsync("open", ["-a", resolvedApp, target], {
        timeout: 10_000,
        env: stripElectronNodeEnv(env),
      });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  // Windows Terminal (`wt.exe`) expects `-d <dir>` when opening a directory.
  if (
    platform === "win32" &&
    checked.value.isDirectory &&
    path.win32.basename(resolvedApp).toLowerCase() === "wt.exe"
  ) {
    return spawnDetachedApp(resolvedApp, ["-d", target], env);
  }

  return spawnDetachedApp(resolvedApp, [target], env);
}

// ── Temporary preview export for remote / Cloud Drive PDFs ───────────────────────────────────────────────────────

/** Hard size cap for opening remote/Drive PDF blobs via the OS default PDF reader (matches Drive 20 MiB preview cap). */
export const TEMP_PREVIEW_MAX_BYTES = 20 * 1024 * 1024;
const TEMP_PREVIEW_ALLOWED_EXTS = new Set([".pdf"]);

/**
 * Sanitize a remote/Drive filename for safe temporary preview on disk.
 * Allows ONLY `.pdf` files and strips path traversal, control chars, and Windows-illegal characters.
 */
export function sanitizeTempPreviewFileName(rawName: unknown): string | null {
  if (typeof rawName !== "string") return null;
  const trimmed = rawName.trim();
  if (!trimmed || trimmed.includes("\0")) return null;
  const base = trimmed.split(/[\\/]/u).pop() ?? "";
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]+/gu, "_")
    .replace(/^\.+/u, "")
    .trim();
  const ext = path.extname(cleaned).toLowerCase();
  if (!TEMP_PREVIEW_ALLOWED_EXTS.has(ext)) return null;
  const stem = cleaned.slice(0, cleaned.length - ext.length).trim() || "document";
  const maxStemLen = Math.max(1, 120 - ext.length);
  return `${stem.slice(0, maxStemLen)}${ext}`;
}

function sessionTempPreviewRoot(tempBaseDir = os.tmpdir()): string {
  return path.join(tempBaseDir, `aa-desktop-preview-${process.pid}`);
}

function normalizePreviewBytes(raw: unknown): Uint8Array | null {
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (ArrayBuffer.isView(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  return null;
}

/**
 * Write a validated remote/Drive `.pdf` byte payload into an isolated per-process temp folder (`0o700`/`0o600`)
 * and hand it to `shell.openPath` so Desktop users can open remote PDFs in macOS Preview / Windows PDF viewer.
 */
export async function openTempPreviewBytes(
  rawName: unknown,
  rawData: unknown,
  deps: {
    shellOpenPath: (targetPath: string) => Promise<string>;
    tempBaseDir?: string;
  },
): Promise<DesktopFileActionResult> {
  const safeName = sanitizeTempPreviewFileName(rawName);
  if (!safeName) return { ok: false, error: "unsupported_preview_type" };
  const bytes = normalizePreviewBytes(rawData);
  if (!bytes || bytes.byteLength === 0) return { ok: false, error: "empty_preview" };
  if (bytes.byteLength > TEMP_PREVIEW_MAX_BYTES) return { ok: false, error: "preview_too_large" };

  const root = sessionTempPreviewRoot(deps.tempBaseDir);
  const slotDir = path.join(root, randomUUID());
  const filePath = path.join(slotDir, safeName);
  try {
    await fsPromises.mkdir(slotDir, { recursive: true, mode: 0o700 });
    await fsPromises.writeFile(filePath, bytes, { mode: 0o600 });
    const err = await deps.shellOpenPath(filePath);
    if (err) return { ok: false, error: err };
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** Synchronously remove this Desktop process's temporary preview directory during app shutdown. */
export function cleanupTempPreviewDir(tempBaseDir = os.tmpdir()): void {
  try {
    rmSync(sessionTempPreviewRoot(tempBaseDir), { recursive: true, force: true });
  } catch {
    // Best-effort cleanup on exit; OS temp cleaner handles locked files on Windows.
  }
}
