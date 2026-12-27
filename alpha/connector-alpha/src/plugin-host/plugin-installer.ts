/**
 * Hardened third-party Agent plugin package installer & uninstaller (`<dataDir>/plugins/<id>/`).
 *
 * Security invariants:
 * - Strictly refuses to reuse `managed-npm.ts`'s `extractTarGz`.
 * - Compressed upload size capped at 4 MiB (`MAX_PLUGIN_ARCHIVE_COMPRESSED_BYTES`).
 * - Gzip decompression enforces `gunzipSync(buf, { maxOutputLength: 32 MiB })` anti-zip-bomb cap.
 * - Custom POSIX/USTAR tar parser strictly rejects symlinks (`typeFlag === "2"`), hardlinks
 *   (`typeFlag === "1"`), PAX `linkpath`, GNU LongLink (`"K"`), device/FIFO nodes, absolute paths,
 *   backslashes, NUL bytes, and `..` path traversal.
 * - Stages every archive or local directory into `<dataDir>/plugins/.staging-<uuid>` first,
 *   validates `package.json#agentsAnywhere` (or `aa-plugin.json`), rejects built-in ID/prefix
 *   collisions, checks `realpathSync` containment of entry & icon, sanitizes `icon.svg` via
 *   `compileSvgToAgentMark`, and only then atomically installs into `<dataDir>/plugins/<id>/`.
 */

import { randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";

import { MeshCallError } from "meshcall";

import {
  compileSvgToAgentMark,
  type PluginPackageManifest,
} from "../plugin-sdk/index.js";
import { parsePluginManifest, resolveContainedFile } from "./plugin-loader.js";

export const MAX_PLUGIN_ARCHIVE_COMPRESSED_BYTES = 4 * 1024 * 1024;
export const MAX_PLUGIN_ARCHIVE_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;
export const MAX_PLUGIN_FILE_COUNT = 1024;
export const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export interface InstallPluginPackageInput {
  readonly dataDir: string;
  readonly sourcePath?: string;
  readonly archiveBase64?: string;
  readonly filename?: string;
  readonly overwrite?: boolean;
  readonly builtinPluginIds?: ReadonlySet<string>;
}

export interface InstallPluginPackageResult {
  readonly pluginId: string;
  readonly installDir: string;
  readonly manifest: PluginPackageManifest;
}

export interface UninstallPluginPackageInput {
  readonly dataDir: string;
  readonly pluginId: string;
  readonly builtinPluginIds?: ReadonlySet<string>;
}

function invalidPlugin(message: string, reason: string, extra?: Record<string, unknown>): MeshCallError {
  return new MeshCallError("invalid_argument", message, {
    retryable: false,
    details: { reason, ...(extra ?? {}) },
  });
}

function isTarZeroBlock(buf: Buffer, offset: number): boolean {
  const end = Math.min(offset + 512, buf.length);
  for (let i = offset; i < end; i += 1) {
    if (buf[i] !== 0) return false;
  }
  return true;
}

function readTarString(buf: Buffer, offset: number, length: number): string {
  const slice = buf.subarray(offset, offset + length);
  const nul = slice.indexOf(0);
  const trimmed = nul === -1 ? slice : slice.subarray(0, nul);
  return trimmed.toString("utf8");
}

function readTarOctal(buf: Buffer, offset: number, length: number): number {
  const slice = buf.subarray(offset, offset + length);
  // Reject GNU base-256 negative/overflow sizes; allow standard positive base-256 up to safe integer.
  if (length > 0 && (slice[0]! & 0x80) !== 0) {
    if (slice[0] === 0xff) {
      throw invalidPlugin("Negative tar numeric field is not allowed", "invalid_archive");
    }
    let val = slice[0]! & 0x7f;
    for (let i = 1; i < length; i += 1) {
      val = val * 256 + slice[i]!;
      if (!Number.isSafeInteger(val)) {
        throw invalidPlugin("Tar entry size exceeds safe bounds", "archive_too_large");
      }
    }
    return val;
  }
  const str = readTarString(buf, offset, length).trim();
  if (!str) return 0;
  if (!/^[0-7]+$/.test(str)) {
    throw invalidPlugin(`Invalid octal value in tar header: "${str}"`, "invalid_archive");
  }
  return Number.parseInt(str, 8);
}

function verifyTarChecksum(buf: Buffer, offset: number): void {
  const expected = readTarOctal(buf, offset + 148, 8);
  let unsignedSum = 0;
  let signedSum = 0;
  for (let i = 0; i < 512; i += 1) {
    const byte = i >= 148 && i < 156 ? 0x20 : buf[offset + i]!;
    unsignedSum += byte;
    signedSum += byte > 127 ? byte - 256 : byte;
  }
  if (expected !== unsignedSum && expected !== signedSum) {
    throw invalidPlugin("Tar archive header checksum mismatch", "invalid_archive");
  }
}

interface ParsedTarEntry {
  readonly rawPath: string;
  readonly kind: "file" | "dir";
  readonly data: Buffer;
}

function parsePaxHeader(payload: Buffer): { path?: string; size?: number } {
  let pos = 0;
  const out: { path?: string; size?: number } = {};
  while (pos < payload.length) {
    const spaceIdx = payload.indexOf(0x20, pos);
    if (spaceIdx === -1 || spaceIdx === pos) {
      throw invalidPlugin("Malformed PAX extended header in tar archive", "invalid_archive");
    }
    const lenStr = payload.subarray(pos, spaceIdx).toString("ascii");
    if (!/^\d+$/.test(lenStr)) {
      throw invalidPlugin("Invalid PAX record length in tar archive", "invalid_archive");
    }
    const byteLen = Number.parseInt(lenStr, 10);
    const recordEnd = pos + byteLen;
    if (!Number.isFinite(byteLen) || byteLen <= spaceIdx - pos + 1 || recordEnd > payload.length) {
      throw invalidPlugin("Truncated or invalid PAX record in tar archive", "invalid_archive");
    }
    const rawRecord = payload.subarray(spaceIdx + 1, recordEnd);
    const contentEnd =
      rawRecord.length > 0 && rawRecord[rawRecord.length - 1] === 0x0a
        ? rawRecord.length - 1
        : rawRecord.length;
    const record = rawRecord.subarray(0, contentEnd).toString("utf8");
    pos = recordEnd;
    const eqIdx = record.indexOf("=");
    if (eqIdx === -1) continue;
    const key = record.slice(0, eqIdx);
    const value = record.slice(eqIdx + 1);
    if (key === "linkpath") {
      throw invalidPlugin("Tar archive PAX linkpath entries are forbidden", "archive_symlink_forbidden");
    }
    if (key === "path") {
      out.path = value;
    } else if (key === "size") {
      const sz = Number.parseInt(value, 10);
      if (Number.isFinite(sz) && sz >= 0) out.size = sz;
    }
  }
  return out;
}

function normalizeAndValidateTarPath(raw: string): string {
  if (!raw || raw.includes("\0")) {
    throw invalidPlugin("Tar entry path contains invalid characters", "archive_path_traversal");
  }
  if (raw.includes("\\")) {
    throw invalidPlugin(`Tar entry path must use POSIX separators: "${raw}"`, "archive_path_traversal");
  }
  if (raw.startsWith("/") || /^[A-Za-z]:/.test(raw)) {
    throw invalidPlugin(`Tar entry path must be relative: "${raw}"`, "archive_path_traversal");
  }
  const segments = raw.split("/").filter((s) => s.length > 0 && s !== ".");
  for (const seg of segments) {
    if (seg === "..") {
      throw invalidPlugin(`Tar entry path escapes archive root: "${raw}"`, "archive_path_traversal");
    }
  }
  return segments.join("/");
}

/**
 * Strictly parse an uncompressed tar buffer into validated file/dir entries.
 * Rejects symlinks, hardlinks, device nodes, FIFOs, traversal paths, and oversized archives.
 */
export function parseStrictTarBuffer(tarBuf: Buffer): ParsedTarEntry[] {
  if (tarBuf.length === 0) {
    throw invalidPlugin("Plugin archive is empty", "invalid_archive");
  }
  if (tarBuf.length > MAX_PLUGIN_ARCHIVE_UNCOMPRESSED_BYTES) {
    throw invalidPlugin(
      `Plugin archive exceeds ${MAX_PLUGIN_ARCHIVE_UNCOMPRESSED_BYTES} byte uncompressed limit`,
      "archive_too_large",
    );
  }

  const entries: ParsedTarEntry[] = [];
  let offset = 0;
  let totalDataBytes = 0;
  let pendingPax: { path?: string; size?: number } | null = null;
  let pendingGnuLongName: string | null = null;

  while (offset + 512 <= tarBuf.length) {
    if (isTarZeroBlock(tarBuf, offset)) {
      offset += 512;
      continue;
    }
    verifyTarChecksum(tarBuf, offset);

    const rawName = readTarString(tarBuf, offset, 100);
    const typeFlagByte = tarBuf[offset + 156]!;
    const typeFlag = typeFlagByte === 0 ? "0" : String.fromCharCode(typeFlagByte);
    const headerSize = readTarOctal(tarBuf, offset + 124, 12);
    const prefix = readTarString(tarBuf, offset + 345, 155);

    const size = pendingPax?.size ?? headerSize;
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    const paddedSize = Math.ceil(size / 512) * 512;
    if (dataEnd > tarBuf.length || dataStart + paddedSize > tarBuf.length) {
      throw invalidPlugin("Truncated tar archive entry", "invalid_archive");
    }

    if (typeFlag === "1" || typeFlag === "2") {
      throw invalidPlugin(
        `Plugin archive contains forbidden ${typeFlag === "2" ? "symbolic" : "hard"} link "${rawName}"`,
        "archive_symlink_forbidden",
      );
    }
    if (typeFlag === "K") {
      throw invalidPlugin("Plugin archive contains forbidden GNU long link entry", "archive_symlink_forbidden");
    }

    const payload = tarBuf.subarray(dataStart, dataEnd);
    offset = dataStart + paddedSize;

    if (typeFlag === "x" || typeFlag === "g") {
      const pax = parsePaxHeader(payload);
      if (typeFlag === "x") pendingPax = pax;
      continue;
    }
    if (typeFlag === "L") {
      if (payload.length > 4096) {
        throw invalidPlugin("Tar GNU long filename exceeds 4096 bytes", "invalid_archive");
      }
      pendingGnuLongName = readTarString(payload, 0, payload.length);
      continue;
    }

    const combinedName =
      pendingPax?.path ??
      pendingGnuLongName ??
      (prefix ? `${prefix}/${rawName}` : rawName);
    pendingPax = null;
    pendingGnuLongName = null;

    if (typeFlag !== "0" && typeFlag !== "5") {
      throw invalidPlugin(
        `Plugin archive contains unsupported tar entry type "${typeFlag}" for "${combinedName}"`,
        "archive_unsupported_entry",
      );
    }

    const normalized = normalizeAndValidateTarPath(combinedName);
    if (!normalized) continue;

    if (entries.length >= MAX_PLUGIN_FILE_COUNT) {
      throw invalidPlugin(
        `Plugin archive contains more than ${MAX_PLUGIN_FILE_COUNT} entries`,
        "archive_too_many_files",
      );
    }

    if (typeFlag === "5") {
      entries.push({ rawPath: normalized, kind: "dir", data: Buffer.alloc(0) });
      continue;
    }

    totalDataBytes += payload.length;
    if (totalDataBytes > MAX_PLUGIN_ARCHIVE_UNCOMPRESSED_BYTES) {
      throw invalidPlugin(
        `Plugin archive contents exceed ${MAX_PLUGIN_ARCHIVE_UNCOMPRESSED_BYTES} byte limit`,
        "archive_too_large",
      );
    }
    entries.push({ rawPath: normalized, kind: "file", data: Buffer.from(payload) });
  }

  return entries;
}

function maybeStripCommonRootDir(entries: readonly ParsedTarEntry[]): ParsedTarEntry[] {
  const filePaths = entries.filter((e) => e.kind === "file").map((e) => e.rawPath);
  if (filePaths.length === 0) return [...entries];

  // If manifest already lives at archive root, do not strip anything.
  if (filePaths.includes("package.json") || filePaths.includes("aa-plugin.json")) {
    return [...entries];
  }

  const firstSlash = filePaths[0]!.indexOf("/");
  if (firstSlash <= 0) return [...entries];
  const candidateRoot = filePaths[0]!.slice(0, firstSlash);
  const rootPrefix = `${candidateRoot}/`;

  if (!filePaths.every((p) => p.startsWith(rootPrefix))) {
    return [...entries];
  }
  const hasRootManifest =
    filePaths.includes(`${rootPrefix}package.json`) ||
    filePaths.includes(`${rootPrefix}aa-plugin.json`);
  if (!hasRootManifest) {
    return [...entries];
  }

  const stripped: ParsedTarEntry[] = [];
  for (const entry of entries) {
    if (entry.rawPath === candidateRoot) continue;
    if (!entry.rawPath.startsWith(rootPrefix)) continue;
    const rel = entry.rawPath.slice(rootPrefix.length);
    if (!rel) continue;
    stripped.push({ ...entry, rawPath: rel });
  }
  return stripped;
}

function assertNoSymlinkChain(rootDir: string, targetPath: string): void {
  const root = path.resolve(rootDir);
  const target = path.resolve(targetPath);
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
    throw invalidPlugin("Target path escapes staging directory", "archive_path_traversal");
  }
  const rel = path.relative(root, target);
  if (!rel) return;
  let cursor = root;
  for (const seg of rel.split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, seg);
    if (existsSync(cursor) && lstatSync(cursor).isSymbolicLink()) {
      throw invalidPlugin("Symbolic link encountered in staging directory", "archive_symlink_forbidden");
    }
  }
}

function extractTarGzToStaging(compressedBuf: Buffer, stagingDir: string): void {
  if (compressedBuf.byteLength === 0) {
    throw invalidPlugin("Plugin archive is empty", "invalid_archive");
  }
  if (compressedBuf.byteLength > MAX_PLUGIN_ARCHIVE_COMPRESSED_BYTES) {
    throw invalidPlugin(
      `Plugin archive exceeds ${MAX_PLUGIN_ARCHIVE_COMPRESSED_BYTES} byte compressed limit`,
      "archive_too_large",
    );
  }

  let tarBuf: Buffer;
  try {
    // Hard anti-zip-bomb ceiling (32 MiB decompressed)
    tarBuf = gunzipSync(compressedBuf, { maxOutputLength: MAX_PLUGIN_ARCHIVE_UNCOMPRESSED_BYTES });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ERR_BUFFER_TOO_LARGE" || code === "ERR_OUT_OF_RANGE") {
      throw invalidPlugin(
        `Plugin archive exceeds ${MAX_PLUGIN_ARCHIVE_UNCOMPRESSED_BYTES} byte decompressed limit`,
        "archive_too_large",
      );
    }
    throw invalidPlugin(
      `Invalid gzip plugin archive: ${err instanceof Error ? err.message : String(err)}`,
      "invalid_archive",
    );
  }

  const parsed = parseStrictTarBuffer(tarBuf);
  const normalizedEntries = maybeStripCommonRootDir(parsed);
  if (normalizedEntries.length === 0) {
    throw invalidPlugin("Plugin archive contains no files", "invalid_archive");
  }

  const resolvedRoot = path.resolve(stagingDir);
  try {
    for (const entry of normalizedEntries) {
      const dest = path.resolve(resolvedRoot, entry.rawPath);
      if (dest === resolvedRoot || !dest.startsWith(`${resolvedRoot}${path.sep}`)) {
        throw invalidPlugin(`Archive entry escapes staging directory: "${entry.rawPath}"`, "archive_path_traversal");
      }
      if (entry.kind === "dir") {
        assertNoSymlinkChain(resolvedRoot, dest);
        mkdirSync(dest, { recursive: true });
        continue;
      }
      const parent = path.dirname(dest);
      assertNoSymlinkChain(resolvedRoot, parent);
      mkdirSync(parent, { recursive: true });
      assertNoSymlinkChain(resolvedRoot, dest);
      writeFileSync(dest, entry.data, { mode: 0o644 });
    }
  } catch (err) {
    if (err instanceof MeshCallError) throw err;
    throw invalidPlugin("Plugin archive contains conflicting file and directory paths", "invalid_archive");
  }
}

function copyDirectoryToStaging(sourceDir: string, stagingDir: string): void {
  const stats = { files: 0, bytes: 0 };
  const resolvedSrc = path.resolve(sourceDir);
  const resolvedDest = path.resolve(stagingDir);

  const walk = (srcCurrent: string, destCurrent: string) => {
    const entries = readdirSync(srcCurrent).sort();
    for (const name of entries) {
      if (name === ".git") continue;
      const srcPath = path.join(srcCurrent, name);
      const destPath = path.join(destCurrent, name);
      const st = lstatSync(srcPath);
      if (st.isSymbolicLink()) {
        throw invalidPlugin(
          `Plugin source directory contains forbidden symbolic link: "${path.relative(resolvedSrc, srcPath)}"`,
          "archive_symlink_forbidden",
        );
      }
      if (st.isDirectory()) {
        mkdirSync(destPath, { recursive: true });
        walk(srcPath, destPath);
        continue;
      }
      if (!st.isFile()) {
        throw invalidPlugin(
          `Plugin source directory contains unsupported entry: "${path.relative(resolvedSrc, srcPath)}"`,
          "archive_unsupported_entry",
        );
      }
      stats.files += 1;
      if (stats.files > MAX_PLUGIN_FILE_COUNT) {
        throw invalidPlugin(
          `Plugin directory contains more than ${MAX_PLUGIN_FILE_COUNT} files`,
          "archive_too_many_files",
        );
      }
      stats.bytes += st.size;
      if (stats.bytes > MAX_PLUGIN_ARCHIVE_UNCOMPRESSED_BYTES) {
        throw invalidPlugin(
          `Plugin directory exceeds ${MAX_PLUGIN_ARCHIVE_UNCOMPRESSED_BYTES} byte size limit`,
          "archive_too_large",
        );
      }
      mkdirSync(path.dirname(destPath), { recursive: true });
      copyFileSync(srcPath, destPath);
    }
  };

  walk(resolvedSrc, resolvedDest);
}

function validateStagedPlugin(
  stagingDir: string,
  builtinPluginIds?: ReadonlySet<string>,
): PluginPackageManifest {
  let manifest: PluginPackageManifest | null;
  try {
    manifest = parsePluginManifest(stagingDir);
  } catch (err) {
    throw invalidPlugin(
      err instanceof Error ? err.message : String(err),
      "invalid_plugin_manifest",
    );
  }
  if (!manifest) {
    throw invalidPlugin(
      "Plugin package must contain package.json with an \"agentsAnywhere\" field or aa-plugin.json",
      "invalid_plugin_manifest",
    );
  }
  if (!PLUGIN_ID_RE.test(manifest.id)) {
    throw invalidPlugin(`Invalid plugin id "${manifest.id}"`, "invalid_plugin_id");
  }
  if (manifest.id.startsWith("builtin-") || builtinPluginIds?.has(manifest.id)) {
    throw invalidPlugin(
      `Plugin id "${manifest.id}" conflicts with a built-in plugin`,
      "builtin_plugin_conflict",
      { plugin_id: manifest.id },
    );
  }
  try {
    resolveContainedFile(stagingDir, manifest.entry, "entry");
  } catch (err) {
    throw invalidPlugin(
      err instanceof Error ? err.message : String(err),
      "invalid_plugin_entry",
    );
  }
  if (manifest.icon) {
    let iconPath: string;
    try {
      iconPath = resolveContainedFile(stagingDir, manifest.icon, "icon");
    } catch (err) {
      throw invalidPlugin(
        err instanceof Error ? err.message : String(err),
        "invalid_plugin_icon",
      );
    }
    try {
      compileSvgToAgentMark(readFileSync(iconPath, "utf8"));
    } catch (err) {
      throw invalidPlugin(
        `Plugin icon validation failed: ${err instanceof Error ? err.message : String(err)}`,
        "invalid_plugin_icon",
      );
    }
  }
  return manifest;
}

export function installPluginPackage(input: InstallPluginPackageInput): InstallPluginPackageResult {
  const hasSourcePath = typeof input.sourcePath === "string" && input.sourcePath.trim().length > 0;
  const hasArchive = typeof input.archiveBase64 === "string" && input.archiveBase64.trim().length > 0;
  if (hasSourcePath === hasArchive) {
    throw invalidPlugin(
      "Provide exactly one of source_path or archive_base64",
      "invalid_install_source",
    );
  }

  const pluginsRoot = path.resolve(input.dataDir, "plugins");
  mkdirSync(pluginsRoot, { recursive: true });

  const stagingDir = path.join(pluginsRoot, `.staging-${randomUUID()}`);
  mkdirSync(stagingDir, { recursive: true });

  try {
    if (hasArchive) {
      const cleaned = input.archiveBase64!.trim().replace(/\s+/g, "");
      const maxBase64Len = Math.ceil(MAX_PLUGIN_ARCHIVE_COMPRESSED_BYTES / 3) * 4 + 16;
      if (cleaned.length > maxBase64Len) {
        throw invalidPlugin(
          `Uploaded plugin archive exceeds ${MAX_PLUGIN_ARCHIVE_COMPRESSED_BYTES} byte limit`,
          "archive_too_large",
        );
      }
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned) || cleaned.length % 4 !== 0) {
        throw invalidPlugin("Invalid base64 archive payload", "invalid_archive");
      }
      const compressed = Buffer.from(cleaned, "base64");
      extractTarGzToStaging(compressed, stagingDir);
    } else {
      const sourcePath = path.resolve(input.sourcePath!.trim());
      if (!existsSync(sourcePath)) {
        throw invalidPlugin(`Plugin source path does not exist: ${sourcePath}`, "source_not_found");
      }
      const st = lstatSync(sourcePath);
      if (st.isSymbolicLink()) {
        throw invalidPlugin("Plugin source path cannot be a symbolic link", "archive_symlink_forbidden");
      }
      if (st.isDirectory()) {
        copyDirectoryToStaging(sourcePath, stagingDir);
      } else if (st.isFile()) {
        if (st.size > MAX_PLUGIN_ARCHIVE_COMPRESSED_BYTES) {
          throw invalidPlugin(
            `Plugin archive exceeds ${MAX_PLUGIN_ARCHIVE_COMPRESSED_BYTES} byte compressed limit`,
            "archive_too_large",
          );
        }
        extractTarGzToStaging(readFileSync(sourcePath), stagingDir);
      } else {
        throw invalidPlugin("Plugin source path must be a directory or .tgz archive", "invalid_install_source");
      }
    }

    const manifest = validateStagedPlugin(stagingDir, input.builtinPluginIds);
    const targetDir = path.resolve(pluginsRoot, manifest.id);
    if (path.dirname(targetDir) !== pluginsRoot) {
      throw invalidPlugin(`Invalid plugin installation path for "${manifest.id}"`, "invalid_plugin_id");
    }

    if (existsSync(targetDir)) {
      if (!input.overwrite) {
        throw new MeshCallError(
          "already_exists",
          `Plugin "${manifest.id}" is already installed (pass overwrite=true to replace)`,
          { retryable: false, details: { reason: "plugin_already_exists", plugin_id: manifest.id } },
        );
      }
      const backupDir = path.join(pluginsRoot, `.backup-${randomUUID()}`);
      renameSync(targetDir, backupDir);
      try {
        renameSync(stagingDir, targetDir);
      } catch (err) {
        // Restore previous installation cleanly if atomic swap fails.
        try {
          if (!existsSync(targetDir) && existsSync(backupDir)) {
            renameSync(backupDir, targetDir);
          }
        } catch {
          // ignore restore failure
        }
        throw err;
      }
      rmSync(backupDir, { recursive: true, force: true });
    } else {
      renameSync(stagingDir, targetDir);
    }

    return {
      pluginId: manifest.id,
      installDir: targetDir,
      manifest,
    };
  } finally {
    if (existsSync(stagingDir)) {
      rmSync(stagingDir, { recursive: true, force: true });
    }
  }
}

export function uninstallPluginPackage(input: UninstallPluginPackageInput): { removed: boolean } {
  const id = input.pluginId.trim().toLowerCase();
  if (!PLUGIN_ID_RE.test(id)) {
    throw invalidPlugin(`Invalid plugin id "${input.pluginId}"`, "invalid_plugin_id");
  }
  if (id.startsWith("builtin-") || input.builtinPluginIds?.has(id)) {
    throw invalidPlugin(`Built-in plugin "${id}" cannot be uninstalled`, "builtin_plugin", {
      plugin_id: id,
    });
  }
  const pluginsRoot = path.resolve(input.dataDir, "plugins");
  const targetDir = path.resolve(pluginsRoot, id);
  if (path.dirname(targetDir) !== pluginsRoot) {
    throw invalidPlugin(`Invalid plugin path for "${id}"`, "invalid_plugin_id");
  }
  if (!existsSync(targetDir)) {
    return { removed: false };
  }
  const st = lstatSync(targetDir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw invalidPlugin(`Refusing to remove non-directory plugin entry "${id}"`, "invalid_plugin_id");
  }
  rmSync(targetDir, { recursive: true, force: true });
  return { removed: true };
}
