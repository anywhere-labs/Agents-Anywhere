import { execFile } from "node:child_process";
import { createDecipheriv, createHash, randomBytes, type DecipherGCM } from "node:crypto";
import { createReadStream, type Dirent, type Stats } from "node:fs";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ReadableStream } from "node:stream/web";
import { pathToFileURL } from "node:url";

import { MeshCallError } from "meshcall";

import { inheritedEnv } from "../../common/child-env.js";

export type DevicePlatform = "macos" | "linux" | "windows";

export type DeviceOpsErrorCode =
  | "invalid_argument"
  | "invalid_path"
  | "not_found"
  | "permission_denied"
  | "not_a_directory"
  | "is_a_directory"
  | "not_a_regular_file"
  | "already_exists"
  | "file_too_large"
  | "attachment_too_large"
  | "drive_failed"
  | "integrity_failed"
  | "invalid_encoding"
  | "git_unavailable"
  | "git_failed";

export class DeviceOpsError extends Error {
  readonly code: DeviceOpsErrorCode;

  constructor(code: DeviceOpsErrorCode, message: string, options?: { cause?: unknown }) {
    super(`${code}: ${message}`, options);
    this.name = "DeviceOpsError";
    this.code = code;
  }
}

export function toDeviceMeshCallError(err: unknown): MeshCallError {
  if (err instanceof MeshCallError) {
    return err;
  }
  if (err instanceof DeviceOpsError) {
    switch (err.code) {
      case "not_found":
        return new MeshCallError("not_found", err.message, {
          retryable: false,
          details: { reason: err.code },
        });
      case "permission_denied":
        return new MeshCallError("permission_denied", err.message, {
          retryable: false,
          details: { reason: err.code },
        });
      case "file_too_large":
      case "attachment_too_large":
        return new MeshCallError("resource_exhausted", err.message, {
          retryable: false,
          details: { reason: err.code },
        });
      case "integrity_failed":
      case "not_a_directory":
      case "is_a_directory":
      case "not_a_regular_file":
      case "already_exists":
        return new MeshCallError("failed_precondition", err.message, {
          retryable: false,
          details: { reason: err.code },
        });
      case "git_unavailable":
      case "drive_failed":
        return new MeshCallError("unavailable", err.message, {
          retryable: err.code === "drive_failed",
          details: { reason: err.code },
        });
      case "git_failed":
        return new MeshCallError("failed_precondition", err.message, {
          retryable: false,
          details: { reason: err.code },
        });
      case "invalid_argument":
      case "invalid_path":
      case "invalid_encoding":
      default:
        return new MeshCallError("invalid_argument", err.message, {
          retryable: false,
          details: { reason: err.code },
        });
    }
  }
  if (err instanceof RangeError) {
    return new MeshCallError("invalid_argument", err.message, {
      retryable: false,
      details: { reason: "invalid_argument" },
    });
  }
  throw err;
}

export const MAX_FS_READ_BYTES = 5 * 1024 * 1024; // 5 MiB per fs_read chunk
export const MAX_FS_WRITE_BYTES = 8 * 1024 * 1024; // 8 MiB
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024; // 10 MiB direct RPC attachment cap
export const DEFAULT_MAX_DRIVE_FILE_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB fallback for downloads
export const DEFAULT_DRIVE_TRANSFER_TIMEOUT_MS = 30 * 60_000; // 30 minutes upper bound per drive transfer
export const DEFAULT_FS_LIST_MAX_ENTRIES = 5000;
export const DEFAULT_GIT_DIFF_MAX_BYTES = 512 * 1024; // 512 KiB

const GIT_TIMEOUT_MS = 15_000;
const GIT_STATUS_MAX_BYTES = 32 * 1024 * 1024;
const GIT_SAFE_CONFIG = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.quotepath=false",
  "-c",
  "color.ui=false",
];
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/;
const SESSION_DIR_RE = /^[A-Za-z0-9._-]{1,128}$/;
const IS_POSIX = process.platform !== "win32";

export const WINDOWS_DRIVES_ROOT = "/";
const WINDOWS_DRIVE_LETTER_RE = /^[A-Za-z]:$/;
const WINDOWS_DRIVE_ROOT_RE = /^[A-Za-z]:[\\/]+$/;
const WINDOWS_DRIVE_PREFIX_RE = /^([A-Za-z]):([\\/])/;
const WINDOWS_URI_DRIVE_RE = /^[\\/]([A-Za-z]:(?:[\\/]|$).*)$/;

export function devicePlatform(platform: NodeJS.Platform = process.platform): DevicePlatform {
  if (platform === "darwin") return "macos";
  if (platform === "win32") return "windows";
  return "linux";
}

/**
 * Normalize user-typed paths before `path.resolve`:
 * - strips surrounding whitespace and matching outer quotes (e.g. Windows Explorer "Copy as path")
 * - expands bare Windows drive letters (`D:` -> `D:\`) so `path.resolve` never treats them as drive-relative
 * - uppercases Windows drive letters (`d:\code` -> `D:\code`) for consistent project/cache keys
 */
export function normalizeWindowsInputPath(
  input: string,
  platform: NodeJS.Platform = process.platform,
): string {
  let trimmed = input.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  if (platform !== "win32") return trimmed;
  // Tolerate RFC 8089 URI-style Windows paths (`/D:/foo`, `\d:\foo`) from older/mobile clients,
  // while preserving UNC paths (`//server/share`, `\\server\share`).
  const uriDrive = WINDOWS_URI_DRIVE_RE.exec(trimmed);
  if (uriDrive) {
    trimmed = uriDrive[1]!;
  }
  if (WINDOWS_DRIVE_LETTER_RE.test(trimmed) || WINDOWS_DRIVE_ROOT_RE.test(trimmed)) {
    return `${trimmed[0]!.toUpperCase()}:\\`;
  }
  const prefix = WINDOWS_DRIVE_PREFIX_RE.exec(trimmed);
  if (prefix) {
    return `${prefix[1]!.toUpperCase()}:${prefix[2]}${trimmed.slice(3)}`;
  }
  return trimmed;
}

export function isWindowsDrivesRootInput(
  input: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== "win32") return false;
  const trimmed = input.trim();
  return trimmed === "/" || trimmed === "\\";
}

export function resolveUserPath(
  input: string,
  baseDir: string = os.homedir(),
  platform: NodeJS.Platform = process.platform,
): string {
  if (typeof input !== "string" || input.trim().length === 0) {
    throw new DeviceOpsError("invalid_path", "path must be a non-empty string");
  }
  if (input.includes("\0")) {
    throw new DeviceOpsError("invalid_path", "path must not contain NUL bytes");
  }
  const pathImpl = platform === "win32" ? path.win32 : path;
  let expanded = normalizeWindowsInputPath(input, platform);
  if (!expanded) {
    throw new DeviceOpsError("invalid_path", "path must be a non-empty string");
  }
  if (expanded === "~") {
    expanded = baseDir;
  } else if (expanded.startsWith("~/") || expanded.startsWith("~\\")) {
    expanded = pathImpl.join(baseDir, expanded.slice(2));
  }
  let resolved = pathImpl.resolve(baseDir, expanded);
  if (platform === "win32") {
    const prefix = WINDOWS_DRIVE_PREFIX_RE.exec(resolved);
    if (prefix) {
      resolved = `${prefix[1]!.toUpperCase()}:${prefix[2]}${resolved.slice(3)}`;
    }
  }
  return resolved;
}

function mapFsError(err: unknown, target: string): DeviceOpsError {
  if (err instanceof DeviceOpsError) return err;
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  switch (code) {
    case "ENOENT":
      return new DeviceOpsError("not_found", `no such file or directory: ${target}`, { cause: err });
    case "EACCES":
    case "EPERM":
      return new DeviceOpsError("permission_denied", `permission denied: ${target}`, { cause: err });
    case "ENOTDIR":
      return new DeviceOpsError("not_a_directory", `not a directory: ${target}`, { cause: err });
    case "EISDIR":
      return new DeviceOpsError("is_a_directory", `is a directory: ${target}`, { cause: err });
    case "EEXIST":
      return new DeviceOpsError("already_exists", `already exists: ${target}`, { cause: err });
    default:
      return new DeviceOpsError("invalid_path", `${code ?? "fs_error"}: ${target}`, { cause: err });
  }
}

function requirePositiveInt(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new DeviceOpsError("invalid_argument", `${name} must be a positive integer`);
  }
  return value;
}

function decodeBase64Bounded(
  input: string,
  maxBytes: number,
  tooLargeCode: DeviceOpsErrorCode,
): Buffer {
  const compact = input.replace(/\s+/g, "");
  if (compact.length % 4 === 1 || !BASE64_RE.test(compact)) {
    throw new DeviceOpsError("invalid_encoding", "payload is not valid base64");
  }
  const padding = compact.endsWith("==") ? 2 : compact.endsWith("=") ? 1 : 0;
  const estimated = Math.floor((compact.length * 3) / 4) - padding;
  if (estimated > maxBytes) {
    throw new DeviceOpsError(
      tooLargeCode,
      `decoded payload is ${estimated} bytes, exceeding the ${maxBytes}-byte cap`,
    );
  }
  const decoded = Buffer.from(compact, "base64");
  if (decoded.byteLength > maxBytes) {
    throw new DeviceOpsError(
      tooLargeCode,
      `decoded payload is ${decoded.byteLength} bytes, exceeding the ${maxBytes}-byte cap`,
    );
  }
  return decoded;
}

function decodeUtf8Text(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

function sha256Hex(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

// ---------------------------------------------------------------------------
// Symmetrical FS operations
// ---------------------------------------------------------------------------

export interface FsEntry {
  name: string;
  path: string;
  kind: "dir" | "file" | "symlink" | "other";
  is_dir: boolean;
  is_symlink: boolean;
  size_bytes: number;
  mtime: string | null;
}

export interface FsListResult {
  path: string;
  parent: string | null;
  entries: FsEntry[];
  truncated: boolean;
}

export interface FsListOptions {
  showHidden?: boolean;
  maxEntries?: number;
  /** Internal overrides for cross-platform unit testing. */
  platform?: NodeJS.Platform;
  baseDir?: string;
  probeDrive?: (driveRoot: string) => Promise<boolean>;
}

/**
 * Enumerate existing Windows drive roots (`A:\`–`Z:\`) via parallel `fs.stat` probes (works on all
 * Windows 10/11 releases including 24H2 where `wmic` was removed, with zero subprocess spawning).
 */
export async function listWindowsDrives(
  probeDrive: (driveRoot: string) => Promise<boolean> = async (driveRoot) => {
    try {
      const st = await fs.stat(driveRoot);
      return st.isDirectory();
    } catch {
      return false;
    }
  },
): Promise<FsEntry[]> {
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");
  const found = await Promise.all(
    letters.map(async (letter) => {
      const root = `${letter}:\\`;
      return (await probeDrive(root)) ? root : null;
    }),
  );
  return found
    .filter((root): root is string => root !== null)
    .map((root) => ({
      name: root,
      path: root,
      kind: "dir" as const,
      is_dir: true,
      is_symlink: false,
      size_bytes: 0,
      mtime: null,
    }));
}

export function parentPathForFsList(
  target: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const pathImpl = platform === "win32" ? path.win32 : path;
  const dirname = pathImpl.dirname(target);
  if (dirname !== target) return dirname;
  // At a Windows drive root (`C:\`, `D:\`), going up reveals the virtual drives list (`/`).
  if (platform === "win32" && /^[A-Za-z]:\\$/.test(target)) {
    return WINDOWS_DRIVES_ROOT;
  }
  return null;
}

async function describeDirEntry(dir: string, dirent: Dirent): Promise<FsEntry> {
  const full = path.join(dir, dirent.name);
  const isSymlink = dirent.isSymbolicLink();
  let stat: Stats | undefined;
  try {
    stat = await fs.stat(full);
  } catch {
    stat = undefined;
  }
  const isDir = stat ? stat.isDirectory() : dirent.isDirectory();
  const kind: FsEntry["kind"] = isSymlink
    ? "symlink"
    : isDir
      ? "dir"
      : stat?.isFile() || dirent.isFile()
        ? "file"
        : "other";
  return {
    name: dirent.name,
    path: full,
    kind,
    is_dir: isDir,
    is_symlink: isSymlink,
    size_bytes: stat && stat.isFile() ? stat.size : 0,
    mtime: stat ? stat.mtime.toISOString() : null,
  };
}

export async function fsList(dirPath: string, opts: FsListOptions = {}): Promise<FsListResult> {
  const platform = opts.platform ?? process.platform;
  if (isWindowsDrivesRootInput(dirPath, platform)) {
    const entries = await listWindowsDrives(opts.probeDrive);
    return {
      path: WINDOWS_DRIVES_ROOT,
      parent: null,
      entries,
      truncated: false,
    };
  }

  const target = resolveUserPath(dirPath, opts.baseDir ?? os.homedir(), platform);
  const showHidden = opts.showHidden ?? false;
  const maxEntries = requirePositiveInt(
    opts.maxEntries ?? DEFAULT_FS_LIST_MAX_ENTRIES,
    "maxEntries",
  );

  let dirents: Dirent[];
  try {
    dirents = await fs.readdir(target, { withFileTypes: true });
  } catch (err) {
    throw mapFsError(err, target);
  }

  const visible = showHidden ? dirents : dirents.filter((d) => !d.name.startsWith("."));
  visible.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const truncated = visible.length > maxEntries;
  const selected = truncated ? visible.slice(0, maxEntries) : visible;

  const entries: FsEntry[] = [];
  const BATCH = 64;
  for (let i = 0; i < selected.length; i += BATCH) {
    const batch = selected.slice(i, i + BATCH);
    entries.push(...(await Promise.all(batch.map((d) => describeDirEntry(target, d)))));
  }

  entries.sort((a, b) => {
    if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  return {
    path: target,
    parent: parentPathForFsList(target, platform),
    entries,
    truncated,
  };
}

export interface FsSearchResult {
  root: string;
  entries: FsEntry[];
  truncated: boolean;
}

export interface FsSearchOptions {
  showHidden?: boolean;
  maxResults?: number;
}

const FS_SEARCH_MAX_RESULTS = 50;
const FS_SEARCH_MAX_VISITED = 20000;
const FS_SEARCH_MAX_DEPTH = 12;
/** Heavy directories that are almost never what someone is searching for by hand. */
const FS_SEARCH_SKIP_DIRS: ReadonlySet<string> = new Set([
  ".git",
  "node_modules",
  ".venv",
  "venv",
  "dist",
  "build",
  "target",
  ".next",
  ".turbo",
  ".cache",
  "__pycache__",
  ".mypy_cache",
  ".pytest_cache",
]);

/**
 * Find files and directories whose name contains `query`, breadth-first under `cwd`. Bounded by depth, visited
 * entries and results so a search over a home directory stays fast; heavy build and VCS folders are not entered.
 */
export async function fsSearch(
  cwd: string,
  query: string,
  opts: FsSearchOptions = {},
): Promise<FsSearchResult> {
  const root = resolveUserPath(cwd);
  const needle = query.trim().toLowerCase();
  if (!needle) return { root, entries: [], truncated: false };
  const showHidden = opts.showHidden ?? false;
  const maxResults = requirePositiveInt(opts.maxResults ?? FS_SEARCH_MAX_RESULTS, "maxResults");

  const results: FsEntry[] = [];
  let visited = 0;
  let truncated = false;
  const queue: { dir: string; depth: number }[] = [{ dir: root, depth: 0 }];
  while (queue.length > 0 && !truncated) {
    const { dir, depth } = queue.shift()!;
    let dirents: Dirent[];
    try {
      dirents = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const d of dirents) {
      if (visited >= FS_SEARCH_MAX_VISITED) {
        truncated = true;
        break;
      }
      if (!showHidden && d.name.startsWith(".")) continue;
      visited += 1;
      if (d.name.toLowerCase().includes(needle)) {
        results.push(await describeDirEntry(dir, d));
        if (results.length >= maxResults) {
          truncated = true;
          break;
        }
      }
      if (d.isDirectory() && depth < FS_SEARCH_MAX_DEPTH && !FS_SEARCH_SKIP_DIRS.has(d.name)) {
        queue.push({ dir: path.join(dir, d.name), depth: depth + 1 });
      }
    }
  }
  results.sort((a, b) => {
    if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;
    return a.path.localeCompare(b.path);
  });
  return { root, entries: results, truncated };
}

export interface FsStatResult {
  path: string;
  name: string;
  kind: FsEntry["kind"];
  is_dir: boolean;
  is_file: boolean;
  size_bytes: number;
  mtime: string;
  sha256: string | null;
}

async function hashFileSha256(filePath: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

export async function fsStat(
  filePath: string,
  opts: { includeSha256?: boolean } = {},
): Promise<FsStatResult> {
  const target = resolveUserPath(filePath);
  let stat: Stats;
  try {
    stat = await fs.stat(target);
  } catch (err) {
    throw mapFsError(err, target);
  }
  const kind: FsEntry["kind"] = stat.isDirectory()
    ? "dir"
    : stat.isFile()
      ? "file"
      : stat.isSymbolicLink()
        ? "symlink"
        : "other";
  let sha256: string | null = null;
  if (opts.includeSha256 && stat.isFile()) {
    try {
      sha256 = await hashFileSha256(target);
    } catch (err) {
      throw mapFsError(err, target);
    }
  }
  const base = path.basename(target) || target;
  return {
    path: target,
    name: base,
    kind,
    is_dir: stat.isDirectory(),
    is_file: stat.isFile(),
    size_bytes: stat.isFile() ? stat.size : 0,
    mtime: stat.mtime.toISOString(),
    sha256,
  };
}

export interface FsReadResult {
  path: string;
  encoding: "utf8" | "base64";
  content: string;
  size_bytes: number;
  offset_bytes: number;
  bytes_read: number;
  truncated: boolean;
  eof: boolean;
  mtime: string;
}

/** Drops a UTF-8 character cut off at the end of a chunk, but never the whole chunk. */
function dropPartialUtf8Tail(bytes: Buffer): Buffer {
  for (let back = 1; back <= 3 && back < bytes.byteLength; back++) {
    const byte = bytes[bytes.byteLength - back]!;
    if ((byte & 0xc0) === 0x80) continue;
    const charLength = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return charLength > back ? bytes.subarray(0, -back) : bytes;
  }
  return bytes;
}

export async function fsRead(
  filePath: string,
  maxBytes?: number,
  offsetBytes?: number,
): Promise<FsReadResult> {
  const target = resolveUserPath(filePath);
  const effectiveCap =
    maxBytes === undefined
      ? MAX_FS_READ_BYTES
      : Math.min(requirePositiveInt(maxBytes, "max_bytes"), MAX_FS_READ_BYTES);
  const offset = offsetBytes ?? 0;
  if (!Number.isInteger(offset) || offset < 0) {
    throw new DeviceOpsError("invalid_argument", "offset_bytes must be a non-negative integer");
  }

  let stat: Stats;
  try {
    stat = await fs.stat(target);
  } catch (err) {
    throw mapFsError(err, target);
  }

  if (stat.isDirectory()) {
    throw new DeviceOpsError("is_a_directory", `is a directory: ${target}`);
  }
  if (!stat.isFile()) {
    throw new DeviceOpsError("not_a_regular_file", `not a regular file: ${target}`);
  }

  const remaining = Math.max(0, stat.size - offset);
  const toRead = Math.min(effectiveCap, remaining);
  const buffer = Buffer.alloc(toRead);
  let bytesRead = 0;

  if (toRead > 0) {
    let handle: fs.FileHandle;
    try {
      handle = await fs.open(target, "r");
    } catch (err) {
      throw mapFsError(err, target);
    }
    try {
      while (bytesRead < toRead) {
        const res = await handle.read(buffer, bytesRead, toRead - bytesRead, offset + bytesRead);
        if (res.bytesRead === 0) break;
        bytesRead += res.bytesRead;
      }
    } finally {
      await handle.close();
    }
  }

  const read = buffer.subarray(0, bytesRead);
  const slice = offset + bytesRead < stat.size ? dropPartialUtf8Tail(read) : read;
  // Chunk reads after byte 0 are always encoded as base64 so binary/UTF-8 multi-byte chunk boundaries stay lossless.
  const utf8 = offset === 0 ? decodeUtf8Text(slice) : null;
  const endOffset = offset + slice.byteLength;
  const eof = endOffset >= stat.size;
  return {
    path: target,
    encoding: utf8 === null ? "base64" : "utf8",
    content: utf8 ?? slice.toString("base64"),
    size_bytes: stat.size,
    offset_bytes: offset,
    bytes_read: slice.byteLength,
    truncated: !eof,
    eof,
    mtime: stat.mtime.toISOString(),
  };
}

export interface FsWriteResult {
  path: string;
  size_bytes: number;
  mtime: string;
  sha256: string;
}

async function atomicWriteUserFile(
  filePath: string,
  data: Uint8Array,
  mode?: number,
): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmpPath = path.join(dir, `.aa-tmp-${randomBytes(8).toString("hex")}`);
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(tmpPath, "wx", mode ?? 0o644);
    await handle.writeFile(data);
    await handle.sync();
    await handle.close();
    handle = undefined;
    if (IS_POSIX && mode !== undefined) {
      await fs.chmod(tmpPath, mode);
    }
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
    await fs.unlink(tmpPath).catch(() => undefined);
    throw err;
  }
}

export async function fsWrite(
  filePath: string,
  content: string,
  encoding: "utf8" | "base64" = "utf8",
  maxBytes: number = MAX_FS_WRITE_BYTES,
): Promise<FsWriteResult> {
  const requested = resolveUserPath(filePath);
  const cap = requirePositiveInt(maxBytes, "maxBytes");
  if (typeof content !== "string") {
    throw new DeviceOpsError("invalid_argument", "content must be a string");
  }
  if (encoding !== "utf8" && encoding !== "base64") {
    throw new DeviceOpsError("invalid_encoding", 'encoding must be "utf8" or "base64"');
  }

  const data =
    encoding === "utf8"
      ? Buffer.from(content, "utf8")
      : decodeBase64Bounded(content, cap, "file_too_large");

  if (data.byteLength > cap) {
    throw new DeviceOpsError(
      "file_too_large",
      `content is ${data.byteLength} bytes, exceeding the ${cap}-byte cap`,
    );
  }

  let target = requested;
  let existingMode: number | undefined;
  try {
    target = await fs.realpath(requested);
    const stat = await fs.stat(target);
    if (stat.isDirectory()) {
      throw new DeviceOpsError("is_a_directory", `is a directory: ${requested}`);
    }
    if (!stat.isFile()) {
      throw new DeviceOpsError("not_a_regular_file", `not a regular file: ${requested}`);
    }
    existingMode = stat.mode & 0o777;
  } catch (err) {
    if (err instanceof DeviceOpsError) throw err;
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw mapFsError(err, requested);
    }
    target = requested;
  }

  try {
    await atomicWriteUserFile(target, data, existingMode);
    const stat = await fs.stat(target);
    return {
      path: target,
      size_bytes: stat.size,
      mtime: stat.mtime.toISOString(),
      sha256: sha256Hex(data),
    };
  } catch (err) {
    throw mapFsError(err, target);
  }
}

export interface FsMkdirResult {
  path: string;
  name: string;
  created: boolean;
  mtime: string;
}

export async function fsMkdir(
  dirPath: string,
  options: { recursive?: boolean } = {},
): Promise<FsMkdirResult> {
  if (isWindowsDrivesRootInput(dirPath)) {
    throw new DeviceOpsError("invalid_path", "cannot create a folder at the Windows drives root");
  }
  const requested = resolveUserPath(dirPath);
  const recursive = options.recursive === true;

  if (recursive) {
    let existingStat: Stats | null = null;
    try {
      existingStat = await fs.stat(requested);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw mapFsError(err, requested);
      }
    }
    if (existingStat) {
      if (!existingStat.isDirectory()) {
        throw new DeviceOpsError("already_exists", `already exists and is not a directory: ${requested}`);
      }
      let resolved = requested;
      try {
        resolved = await fs.realpath(requested);
      } catch {
        // Keep requested path when realpath is unavailable.
      }
      return {
        path: resolved,
        name: path.basename(resolved) || resolved,
        created: false,
        mtime: existingStat.mtime.toISOString(),
      };
    }
  }

  try {
    await fs.mkdir(requested, { recursive });
    let resolved = requested;
    try {
      resolved = await fs.realpath(requested);
    } catch {
      // Keep requested path when realpath is unavailable.
    }
    const stat = await fs.stat(resolved);
    return {
      path: resolved,
      name: path.basename(resolved) || resolved,
      created: true,
      mtime: stat.mtime.toISOString(),
    };
  } catch (err) {
    throw mapFsError(err, requested);
  }
}

// ---------------------------------------------------------------------------
// Git operations (execFile("git", ...), never through a shell)
// ---------------------------------------------------------------------------

export interface GitStatusEntry {
  path: string;
  orig_path?: string;
  index: string;
  worktree: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
  conflicted: boolean;
}

export interface GitStatusResult {
  is_repo: boolean;
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  detached: boolean;
  clean: boolean;
  entries: GitStatusEntry[];
  staged: string[];
  modified: string[];
  untracked: string[];
  conflicted: string[];
}

export interface GitDiffOptions {
  filePath?: string;
  staged?: boolean;
  maxBytes?: number;
}

export interface GitDiffResult {
  is_repo: boolean;
  diff: string;
  truncated: boolean;
  bytes: number;
}

interface GitRun {
  code: number;
  stdout: Buffer;
  stderr: string;
  truncated: boolean;
}

function runGit(cwd: string, args: readonly string[], maxBytes: number): Promise<GitRun> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      [...GIT_SAFE_CONFIG, ...args],
      {
        cwd,
        encoding: "buffer",
        maxBuffer: maxBytes + 1,
        timeout: GIT_TIMEOUT_MS,
        windowsHide: true,
        env: {
          ...inheritedEnv(),
          GIT_OPTIONAL_LOCKS: "0",
          GIT_TERMINAL_PROMPT: "0",
          GIT_PAGER: "cat",
          LC_ALL: "C",
        },
      },
      (error, stdout, stderr) => {
        const out = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? "");
        const errText = (Buffer.isBuffer(stderr) ? stderr : Buffer.from(stderr ?? "")).toString(
          "utf8",
        );
        if (!error) {
          resolve({ code: 0, stdout: out, stderr: errText, truncated: false });
          return;
        }
        const err = error as NodeJS.ErrnoException & { code?: string | number; killed?: boolean };
        if (err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
          resolve({ code: 0, stdout: out, stderr: errText, truncated: true });
          return;
        }
        if (err.code === "ENOENT") {
          reject(
            new DeviceOpsError("git_unavailable", "git executable not found on PATH", {
              cause: error,
            }),
          );
          return;
        }
        if (err.killed) {
          reject(
            new DeviceOpsError("git_failed", `git ${args[0] ?? ""} timed out`, { cause: error }),
          );
          return;
        }
        resolve({
          code: typeof err.code === "number" ? err.code : 1,
          stdout: out,
          stderr: errText,
          truncated: false,
        });
      },
    );
  });
}

async function requireDirectory(cwd: string): Promise<string> {
  const target = resolveUserPath(cwd);
  let stat: Stats;
  try {
    stat = await fs.stat(target);
  } catch (err) {
    throw mapFsError(err, target);
  }
  if (!stat.isDirectory()) {
    throw new DeviceOpsError("not_a_directory", `not a directory: ${target}`);
  }
  return target;
}

function isNotGitRepo(run: GitRun): boolean {
  return run.code !== 0 && /not a git repository/i.test(run.stderr);
}

/**
 * Outside a git work tree, `git diff --cached` (or `git diff`) falls back to `--no-index`
 * and exits with 129 (`error: unknown option 'cached'` / `usage: git diff --no-index ...`)
 * without printing "not a git repository". Confirm via `git rev-parse` before returning `is_repo: false`.
 */
async function confirmNotGitWorkTree(dir: string, run: GitRun): Promise<boolean> {
  if (isNotGitRepo(run)) return true;
  if (run.code !== 129 || !/--no-index/i.test(run.stderr)) return false;
  const probe = await runGit(dir, ["rev-parse", "--is-inside-work-tree"], 4096);
  if (isNotGitRepo(probe)) return true;
  if (probe.code === 0 && probe.stdout.toString("utf8").trim() !== "true") return true;
  return false;
}

function gitFailure(run: GitRun, command: string): DeviceOpsError {
  const detail = run.stderr.trim().split("\n").slice(0, 3).join(" ").slice(0, 500);
  return new DeviceOpsError(
    "git_failed",
    `${command} exited with ${run.code}${detail ? `: ${detail}` : ""}`,
  );
}

const CONFLICT_CODES = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

function parseBranchLine(line: string): {
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  detached: boolean;
} {
  let rest = line;
  let ahead = 0;
  let behind = 0;
  const tracking = / \[([^\]]*)\]$/.exec(rest);
  if (tracking) {
    rest = rest.slice(0, tracking.index);
    const info = tracking[1] ?? "";
    ahead = Number(/ahead (\d+)/.exec(info)?.[1] ?? 0);
    behind = Number(/behind (\d+)/.exec(info)?.[1] ?? 0);
  }
  if (rest.startsWith("HEAD (no branch)")) {
    return { branch: null, upstream: null, ahead, behind, detached: true };
  }
  const unborn = /^(?:No commits yet on|Initial commit on) (.+)$/.exec(rest);
  if (unborn) {
    return { branch: unborn[1] ?? null, upstream: null, ahead, behind, detached: false };
  }
  const sep = rest.indexOf("...");
  if (sep >= 0) {
    return {
      branch: rest.slice(0, sep),
      upstream: rest.slice(sep + 3),
      ahead,
      behind,
      detached: false,
    };
  }
  return { branch: rest.length > 0 ? rest : null, upstream: null, ahead, behind, detached: false };
}

export function parseGitPorcelainV1(output: string): GitStatusResult {
  const records = output.split("\0");
  let branch: string | null = null;
  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  let detached = false;
  const entries: GitStatusEntry[] = [];

  for (let i = 0; i < records.length; i += 1) {
    const record = records[i];
    if (record === undefined || record.length === 0) continue;
    if (record.startsWith("## ")) {
      ({ branch, upstream, ahead, behind, detached } = parseBranchLine(record.slice(3)));
      continue;
    }
    if (record.length < 4) continue;
    const index = record.charAt(0);
    const worktree = record.charAt(1);
    const entryPath = record.slice(3);
    const entry: GitStatusEntry = {
      path: entryPath,
      index,
      worktree,
      staged: false,
      unstaged: false,
      untracked: false,
      conflicted: false,
    };
    if (index === "R" || index === "C") {
      const orig = records[i + 1];
      if (orig !== undefined) {
        entry.orig_path = orig;
        i += 1;
      }
    }
    const xy = index + worktree;
    if (xy === "??") {
      entry.untracked = true;
    } else if (CONFLICT_CODES.has(xy)) {
      entry.conflicted = true;
    } else {
      entry.staged = index !== " " && index !== "!";
      entry.unstaged = worktree !== " " && worktree !== "!";
    }
    if (xy !== "!!") {
      entries.push(entry);
    }
  }

  const pick = (pred: (e: GitStatusEntry) => boolean) => entries.filter(pred).map((e) => e.path);
  return {
    is_repo: true,
    branch,
    upstream,
    ahead,
    behind,
    detached,
    clean: entries.length === 0,
    entries,
    staged: pick((e) => e.staged),
    modified: pick((e) => e.unstaged),
    untracked: pick((e) => e.untracked),
    conflicted: pick((e) => e.conflicted),
  };
}

export async function gitStatus(cwd: string): Promise<GitStatusResult> {
  const dir = await requireDirectory(cwd);
  const run = await runGit(
    dir,
    ["status", "--porcelain=v1", "-b", "-z", "--untracked-files=normal"],
    GIT_STATUS_MAX_BYTES,
  );
  if (isNotGitRepo(run)) {
    return {
      is_repo: false,
      branch: null,
      upstream: null,
      ahead: 0,
      behind: 0,
      detached: false,
      clean: true,
      entries: [],
      staged: [],
      modified: [],
      untracked: [],
      conflicted: [],
    };
  }
  if (run.code !== 0) throw gitFailure(run, "git status");
  if (run.truncated) {
    throw new DeviceOpsError("git_failed", "git status output exceeded size cap");
  }
  return parseGitPorcelainV1(run.stdout.toString("utf8"));
}

export async function gitDiff(cwd: string, opts: GitDiffOptions = {}): Promise<GitDiffResult> {
  const dir = await requireDirectory(cwd);
  const maxBytes = requirePositiveInt(opts.maxBytes ?? DEFAULT_GIT_DIFF_MAX_BYTES, "maxBytes");
  const args = ["diff", "--no-color", "--no-ext-diff", "--no-textconv"];
  if (opts.staged) {
    args.push("--cached");
  }
  if (opts.filePath !== undefined) {
    if (
      typeof opts.filePath !== "string" ||
      opts.filePath.length === 0 ||
      opts.filePath.includes("\0")
    ) {
      throw new DeviceOpsError(
        "invalid_path",
        "file_path must be a non-empty string without NUL bytes",
      );
    }
    args.push("--", opts.filePath);
  }

  const run = await runGit(dir, args, maxBytes);
  if (run.code !== 0 && !run.truncated) {
    if (await confirmNotGitWorkTree(dir, run)) {
      return { is_repo: false, diff: "", truncated: false, bytes: 0 };
    }
    throw gitFailure(run, "git diff");
  }

  let out = run.stdout;
  let truncated = run.truncated || out.byteLength > maxBytes;
  if (truncated) {
    out = out.subarray(0, maxBytes);
    const lastNewline = out.lastIndexOf(0x0a);
    if (lastNewline >= 0) {
      out = out.subarray(0, lastNewline + 1);
    }
    truncated = true;
  }

  return {
    is_repo: true,
    diff: out.toString("utf8"),
    truncated,
    bytes: out.byteLength,
  };
}

// ---------------------------------------------------------------------------
// Attachments & Drive file transfer
// ---------------------------------------------------------------------------

export interface SavedFileResult {
  path: string;
  uri: string;
  size_bytes: number;
  sha256: string;
}

export function sanitizeFileName(name: string): string {
  const base = (typeof name === "string" ? name : "").split(/[\\/]/).pop() ?? "";
  let safe = base
    .normalize("NFC")
    .replace(/[^\p{L}\p{N}._ -]/gu, "_")
    .replace(/^[.\s]+/, "")
    .replace(/[.\s]+$/, "")
    .replace(/_{2,}/g, "_");
  while (Buffer.byteLength(safe, "utf8") > 120) {
    safe = safe.slice(0, -1);
  }
  return safe.length > 0 ? safe : "attachment";
}

function sanitizeSessionSegment(sessionId?: string): string | null {
  if (!sessionId) return null;
  if (SESSION_DIR_RE.test(sessionId) && !/^\.+$/.test(sessionId)) {
    return sessionId;
  }
  return null;
}

export interface SaveAttachmentOptions {
  filename: string;
  dataBase64: string;
  sessionId?: string;
  cwd?: string;
  maxBytes?: number;
}

async function ensureSecureDirAsync(dirPath: string): Promise<void> {
  await fs.mkdir(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      await fs.chmod(dirPath, 0o700);
    } catch {
      // ignore chmod failures on restricted filesystems
    }
  }
}

async function setSecureFileModeAsync(filePath: string, mode = 0o600): Promise<void> {
  if (process.platform === "win32") return;
  try {
    await fs.chmod(filePath, mode);
  } catch {
    // ignore chmod failures on restricted filesystems
  }
}

async function writeAtomicFileAsync(
  filePath: string,
  content: Buffer,
  mode = 0o600,
): Promise<void> {
  await ensureSecureDirAsync(path.dirname(filePath));
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(tmpPath, "wx", mode);
    await handle.writeFile(content);
    await handle.sync();
    await handle.close();
    handle = null;
    await setSecureFileModeAsync(tmpPath, mode);
    await fs.rename(tmpPath, filePath);
    await setSecureFileModeAsync(filePath, mode);
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
    await fs.unlink(tmpPath).catch(() => undefined);
    throw err;
  }
}

function createTransferAbortController(
  outerSignal?: AbortSignal,
  timeoutMs = DEFAULT_DRIVE_TRANSFER_TIMEOUT_MS,
): { signal: AbortSignal; cleanup: () => void; didTimeout: () => boolean } {
  const controller = new AbortController();
  let timedOut = false;

  const onOuterAbort = () => {
    controller.abort(outerSignal?.reason ?? new Error("transfer aborted"));
  };
  if (outerSignal) {
    if (outerSignal.aborted) {
      onOuterAbort();
    } else {
      outerSignal.addEventListener("abort", onOuterAbort, { once: true });
    }
  }

  let timer: NodeJS.Timeout | undefined;
  if (Number.isFinite(timeoutMs) && timeoutMs > 0 && !controller.signal.aborted) {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`transfer timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    timer.unref?.();
  }

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      outerSignal?.removeEventListener("abort", onOuterAbort);
    },
  };
}

export async function saveAttachment(
  dataDir: string,
  opts: SaveAttachmentOptions,
): Promise<SavedFileResult> {
  if (typeof opts.dataBase64 !== "string") {
    throw new DeviceOpsError("invalid_argument", "data_base64 must be a string");
  }
  const maxBytes = requirePositiveInt(opts.maxBytes ?? MAX_ATTACHMENT_BYTES, "maxBytes");
  const data = decodeBase64Bounded(opts.dataBase64, maxBytes, "attachment_too_large");

  const safeName = sanitizeFileName(opts.filename);
  const safeSession = sanitizeSessionSegment(opts.sessionId);
  const rootDir = opts.cwd
    ? path.join(resolveUserPath(opts.cwd), ".agents-anywhere", "attachments")
    : path.join(path.resolve(dataDir), "attachments");
  const baseDir = safeSession ? path.join(rootDir, safeSession) : rootDir;
  const uniquePrefix = `${Date.now().toString(36)}-${randomBytes(6).toString("hex")}`;
  const target = path.join(baseDir, `${uniquePrefix}-${safeName}`);

  try {
    await writeAtomicFileAsync(target, data, 0o600);
  } catch (err) {
    throw mapFsError(err, target);
  }

  return {
    path: target,
    uri: pathToFileURL(target).href,
    size_bytes: data.byteLength,
    sha256: sha256Hex(data),
  };
}

export interface FetchDriveFileOptions {
  downloadUrl: string;
  filename: string;
  sha256Hex?: string;
  aesGcmKeyBase64Url?: string;
  ivBase64Url?: string;
  aad?: string;
  maxBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export async function fetchDriveFile(
  dataDir: string,
  opts: FetchDriveFileOptions,
): Promise<SavedFileResult> {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(opts.downloadUrl);
  } catch {
    throw new DeviceOpsError("invalid_argument", "download_url must be a valid URL");
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new DeviceOpsError("invalid_argument", "download_url must use http or https");
  }

  if (opts.sha256Hex !== undefined && !SHA256_HEX_RE.test(opts.sha256Hex.trim())) {
    throw new DeviceOpsError("invalid_argument", "sha256_hex must be a 64-character hex string");
  }

  const maxBytes = requirePositiveInt(opts.maxBytes ?? DEFAULT_MAX_DRIVE_FILE_BYTES, "maxBytes");

  const encrypted =
    opts.aesGcmKeyBase64Url !== undefined && opts.aesGcmKeyBase64Url.length > 0;
  let aesKey: Buffer | null = null;
  let explicitIv: Buffer | null = null;
  if (encrypted) {
    aesKey = Buffer.from(opts.aesGcmKeyBase64Url!, "base64url");
    if (aesKey.byteLength !== 32) {
      throw new DeviceOpsError(
        "invalid_argument",
        "aes_gcm_key_base64url must decode to exactly 32 bytes",
      );
    }
    if (opts.ivBase64Url !== undefined && opts.ivBase64Url.length > 0) {
      explicitIv = Buffer.from(opts.ivBase64Url, "base64url");
      if (explicitIv.byteLength !== 12) {
        throw new DeviceOpsError("invalid_argument", "iv_base64url must decode to exactly 12 bytes");
      }
    }
  }

  const fetchFn = opts.fetchImpl ?? fetch;
  const transferAbort = createTransferAbortController(
    opts.signal,
    opts.timeoutMs ?? DEFAULT_DRIVE_TRANSFER_TIMEOUT_MS,
  );

  let res: Response;
  try {
    res = await fetchFn(parsedUrl.toString(), { signal: transferAbort.signal });
  } catch (err) {
    transferAbort.cleanup();
    throw new DeviceOpsError("drive_failed", `download failed: ${(err as Error).message}`, {
      cause: err,
    });
  }

  if (!res.ok) {
    transferAbort.cleanup();
    await res.body?.cancel().catch(() => undefined);
    throw new DeviceOpsError("drive_failed", `download failed with HTTP ${res.status}`);
  }

  const safeName = sanitizeFileName(opts.filename);
  const transfersDir = path.join(path.resolve(dataDir), "transfers");
  const uniquePrefix = `${Date.now().toString(36)}-${randomBytes(6).toString("hex")}`;
  const target = path.join(transfersDir, `${uniquePrefix}-${safeName}`);
  const tmpPath = `${target}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;

  let handle: fs.FileHandle | null = null;
  let totalRawBytes = 0;
  let finalBytes = 0;
  const rawHasher = createHash("sha256");
  const finalHasher = createHash("sha256");
  let decipher: DecipherGCM | null = null;
  let ivPrefix: Buffer = Buffer.alloc(0);
  let trailingTag: Buffer = Buffer.alloc(0);

  const initDecipher = (iv: Buffer) => {
    const d = createDecipheriv("aes-256-gcm", aesKey!, iv);
    if (opts.aad !== undefined) {
      d.setAAD(Buffer.from(opts.aad, "utf8"));
    }
    decipher = d;
  };

  if (encrypted && explicitIv) {
    initDecipher(explicitIv);
  }

  const writePlain = async (buf: Buffer): Promise<void> => {
    if (buf.byteLength === 0) return;
    finalHasher.update(buf);
    finalBytes += buf.byteLength;
    let offset = 0;
    while (offset < buf.byteLength) {
      const written = await handle!.write(buf, offset, buf.byteLength - offset);
      offset += written.bytesWritten;
    }
  };

  const processChunk = async (rawChunk: Uint8Array): Promise<void> => {
    if (transferAbort.signal.aborted) {
      throw new DeviceOpsError(
        "drive_failed",
        transferAbort.didTimeout() ? "download timed out" : "download aborted",
      );
    }
    const chunk = Buffer.isBuffer(rawChunk)
      ? rawChunk
      : Buffer.from(rawChunk.buffer, rawChunk.byteOffset, rawChunk.byteLength);
    if (chunk.byteLength === 0) return;
    totalRawBytes += chunk.byteLength;
    if (totalRawBytes > maxBytes) {
      throw new DeviceOpsError(
        "attachment_too_large",
        `downloaded file exceeds the ${maxBytes}-byte cap`,
      );
    }
    rawHasher.update(chunk);

    if (!encrypted) {
      await writePlain(chunk);
      return;
    }

    let cursor = chunk;
    if (!decipher) {
      const needed = 12 - ivPrefix.byteLength;
      if (cursor.byteLength < needed) {
        ivPrefix = Buffer.concat([ivPrefix, cursor]);
        return;
      }
      const iv = Buffer.concat([ivPrefix, cursor.subarray(0, needed)]);
      ivPrefix = Buffer.alloc(0);
      cursor = cursor.subarray(needed);
      initDecipher(iv);
    }

    if (cursor.byteLength === 0) return;
    const combined = trailingTag.byteLength > 0 ? Buffer.concat([trailingTag, cursor]) : cursor;
    if (combined.byteLength <= 16) {
      trailingTag = combined;
      return;
    }
    const ciphertextSlice = combined.subarray(0, combined.byteLength - 16);
    trailingTag = Buffer.from(combined.subarray(combined.byteLength - 16));
    const plain = decipher!.update(ciphertextSlice);
    await writePlain(plain);
  };

  try {
    try {
      await ensureSecureDirAsync(transfersDir);
      handle = await fs.open(tmpPath, "wx", 0o600);
    } catch (err) {
      throw mapFsError(err, target);
    }

    if (res.body) {
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        await processChunk(chunk);
      }
    } else {
      const buf = new Uint8Array(await res.arrayBuffer());
      await processChunk(buf);
    }

    if (encrypted) {
      if (!explicitIv && !decipher) {
        throw new DeviceOpsError(
          "integrity_failed",
          "encrypted payload is too short to contain a 12-byte IV prefix and 16-byte GCM authentication tag",
        );
      }
      if (trailingTag.byteLength < 16) {
        throw new DeviceOpsError(
          "integrity_failed",
          explicitIv
            ? "encrypted payload is too short to contain a 16-byte GCM authentication tag"
            : "encrypted payload is too short to contain a 12-byte IV prefix and 16-byte GCM authentication tag",
        );
      }
      try {
        decipher!.setAuthTag(trailingTag);
        const tailPlain = decipher!.final();
        await writePlain(tailPlain);
      } catch (err) {
        throw new DeviceOpsError(
          "integrity_failed",
          "AES-256-GCM decryption failed (wrong key, IV, AAD, or corrupted ciphertext)",
          { cause: err },
        );
      }
    }

    const rawDigest = rawHasher.digest("hex");
    const finalDigest = encrypted ? finalHasher.digest("hex") : rawDigest;

    if (opts.sha256Hex !== undefined) {
      const expected = opts.sha256Hex.trim().toLowerCase();
      const matches = expected === finalDigest || (encrypted && expected === rawDigest);
      if (!matches) {
        throw new DeviceOpsError("integrity_failed", "SHA-256 verification failed");
      }
    }

    try {
      await handle.sync();
      await handle.close();
      handle = null;
      await setSecureFileModeAsync(tmpPath, 0o600);
      await fs.rename(tmpPath, target);
      await setSecureFileModeAsync(target, 0o600);
    } catch (err) {
      throw mapFsError(err, target);
    }

    return {
      path: target,
      uri: pathToFileURL(target).href,
      size_bytes: finalBytes,
      sha256: finalDigest,
    };
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
    await fs.unlink(tmpPath).catch(() => undefined);
    await res.body?.cancel().catch(() => undefined);
    if (err instanceof DeviceOpsError) {
      throw err;
    }
    throw new DeviceOpsError("drive_failed", `download failed: ${(err as Error).message}`, {
      cause: err,
    });
  } finally {
    transferAbort.cleanup();
  }
}

export interface PushDriveFileProgress {
  transferredBytes: number;
  totalBytes: number;
  bytesPerSecond: number | null;
}

export interface PushDriveFileOptions {
  filePath: string;
  uploadUrl: string;
  headers?: Record<string, string>;
  maxBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  /** Optional caller-supplied SHA-256 digest (used as fallback only if a custom fetch ignores the request stream). */
  expectedSha256?: string;
  /** Throttled upload byte progress callback (defaults to every 1000ms). */
  onProgress?: (progress: PushDriveFileProgress) => void;
  /** Minimum interval in ms between progress callbacks (default 1000). */
  progressIntervalMs?: number;
}

export interface PushedDriveFileResult {
  path: string;
  size_bytes: number;
  sha256: string;
  etag: string | null;
}

/**
 * Read a local regular file and PUT it directly to a presigned cloud drive upload URL.
 * Streams in a single pass while incrementally computing SHA-256 and emitting throttled byte progress.
 */
export async function pushDriveFile(opts: PushDriveFileOptions): Promise<PushedDriveFileResult> {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(opts.uploadUrl);
  } catch {
    throw new DeviceOpsError("invalid_argument", "upload_url must be a valid URL");
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new DeviceOpsError("invalid_argument", "upload_url must use http or https");
  }

  const target = resolveUserPath(opts.filePath);
  let stat: Stats;
  try {
    stat = await fs.stat(target);
  } catch (err) {
    throw mapFsError(err, target);
  }
  if (stat.isDirectory()) {
    throw new DeviceOpsError("is_a_directory", `is a directory: ${target}`);
  }
  if (!stat.isFile()) {
    throw new DeviceOpsError("not_a_regular_file", `not a regular file: ${target}`);
  }

  if (opts.maxBytes !== undefined) {
    const maxBytes = requirePositiveInt(opts.maxBytes, "maxBytes");
    if (stat.size > maxBytes) {
      throw new DeviceOpsError(
        "file_too_large",
        `file is ${stat.size} bytes, exceeding the ${maxBytes}-byte cap`,
      );
    }
  }

  const normalizedExpectedSha =
    typeof opts.expectedSha256 === "string" && /^[0-9a-f]{64}$/i.test(opts.expectedSha256.trim())
      ? opts.expectedSha256.trim().toLowerCase()
      : null;

  const headers: Record<string, string> = {};
  if (opts.headers) {
    for (const [k, v] of Object.entries(opts.headers)) {
      if (typeof v === "string" && k.trim().length > 0) {
        headers[k] = v;
      }
    }
  }
  if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-length")) {
    headers["Content-Length"] = String(stat.size);
  }

  const fetchFn = opts.fetchImpl ?? fetch;
  const transferAbort = createTransferAbortController(
    opts.signal,
    opts.timeoutMs ?? DEFAULT_DRIVE_TRANSFER_TIMEOUT_MS,
  );

  const hash = createHash("sha256");
  const totalBytes = stat.size;
  const progressIntervalMs = Math.max(50, opts.progressIntervalMs ?? 1000);
  let transferredBytes = 0;
  let lastEmitAt = Date.now();
  let lastEmitBytes = 0;

  const emitProgress = () => {
    if (!opts.onProgress) return;
    const now = Date.now();
    const elapsedSinceLast = now - lastEmitAt;
    const deltaBytes = transferredBytes - lastEmitBytes;
    const bytesPerSecond = elapsedSinceLast > 0 ? Math.round((deltaBytes * 1000) / elapsedSinceLast) : null;
    lastEmitAt = now;
    lastEmitBytes = transferredBytes;
    try {
      opts.onProgress({
        transferredBytes,
        totalBytes,
        bytesPerSecond,
      });
    } catch {
      // Progress listener failures must never abort the underlying upload.
    }
  };

  // Count chunks as fetch pulls them. A piped Node transform also counts buffered
  // file reads, which can get ahead of a slow upload.
  let fileReadStream: ReturnType<typeof createReadStream> | undefined;
  async function* uploadChunks() {
    fileReadStream = createReadStream(target);
    for await (const chunk of fileReadStream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      hash.update(buf);
      transferredBytes += buf.byteLength;
      yield buf;
    }
  }

  const progressTimer = opts.onProgress
    ? setInterval(() => {
        // Reserve 100% for a successful PUT, even if the OS buffered the entire body.
        if (transferredBytes > lastEmitBytes && transferredBytes < totalBytes) emitProgress();
      }, progressIntervalMs)
    : null;
  progressTimer?.unref();

  let res: Response;
  try {
    res = await fetchFn(parsedUrl.toString(), {
      method: "PUT",
      headers,
      body: ReadableStream.from(uploadChunks()) as unknown as BodyInit,
      signal: transferAbort.signal,
      ...({ duplex: "half" } as Record<string, unknown>),
    });
  } catch (err) {
    throw new DeviceOpsError("drive_failed", `upload failed: ${(err as Error).message}`, {
      cause: err,
    });
  } finally {
    if (progressTimer) clearInterval(progressTimer);
    fileReadStream?.destroy();
    transferAbort.cleanup();
  }

  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw new DeviceOpsError("drive_failed", `upload failed with HTTP ${res.status}`);
  }
  await res.body?.cancel().catch(() => undefined);

  let digest: string;
  if (transferredBytes === totalBytes) {
    digest = hash.digest("hex");
  } else if (transferredBytes > 0) {
    throw new DeviceOpsError("drive_failed", "upload ended before the entire file was transferred");
  } else if (normalizedExpectedSha) {
    digest = normalizedExpectedSha;
  } else {
    try {
      digest = await hashFileSha256(target);
    } catch (err) {
      throw mapFsError(err, target);
    }
  }

  transferredBytes = totalBytes;
  emitProgress();
  const rawEtag = res.headers.get("etag");
  const etag = rawEtag ? rawEtag.trim().replace(/^"+|"+$/g, "") || null : null;

  return {
    path: target,
    size_bytes: stat.size,
    sha256: digest,
    etag,
  };
}
