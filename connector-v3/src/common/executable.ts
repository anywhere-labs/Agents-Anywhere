import { accessSync, closeSync, constants, openSync, readdirSync, readSync, statSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  isWindowsPosixShim,
  resolveWindowsSpawnCommand,
} from "@anywhere-labs/aap/adapters";

function envHomeDir(env: NodeJS.ProcessEnv, isWindows: boolean): string {
  const fromEnv = isWindows
    ? (env.USERPROFILE?.trim() || env.HOME?.trim())
    : (env.HOME?.trim() || env.USERPROFILE?.trim());
  return fromEnv || os.homedir();
}

function expandFolder(folder: string, env: NodeJS.ProcessEnv, isWindows: boolean): string | undefined {
  let missing = false;
  const named = folder.replace(/%([^%]+)%/gu, (_m, name: string) => {
    const value = env[name];
    if (!value) missing = true;
    return value ?? "";
  });
  if (missing) return undefined;
  return named.replace(/^~(?=$|[\\/])/u, () => envHomeDir(env, isWindows));
}

function isProgram(file: string, isWindows: boolean): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    if (isWindows) {
      // Never treat an extensionless POSIX `#!/bin/sh` shim (e.g. npm's `C:\nvm4w\nodejs\claude`) as runnable on Windows.
      if (path.extname(file) === "" && isWindowsPosixShim(file)) return false;
      return true;
    }
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function parseWindowsPathExts(env: NodeJS.ProcessEnv): string[] {
  const raw =
    Object.entries(env).find(([k]) => k.toUpperCase() === "PATHEXT")?.[1] ?? ".COM;.EXE;.BAT;.CMD";
  const out: string[] = [];
  for (const part of raw.split(";")) {
    const trimmed = part.trim().toLowerCase();
    if (!trimmed) continue;
    const ext = trimmed.startsWith(".") ? trimmed : `.${trimmed}`;
    if (!out.includes(ext)) out.push(ext);
  }
  return out.length > 0 ? out : [".com", ".exe", ".bat", ".cmd"];
}

export interface FindExecutableOptions {
  folders?: readonly string[];
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Optional explicit PATH string override (defaults to reading PATH from `env`). */
  pathEnv?: string;
}

/**
 * Single cross-platform executable lookup shared by agent catalog scanning and terminal spawning.
 * Handles case-insensitive Windows `PATHEXT` matching (preferring `.com`/`.exe`/`.bat`/`.cmd` over
 * extensionless files and ignoring npm's POSIX `#!/bin/sh` shims), direct relative/absolute/`~` paths,
 * and extra installer folders.
 */
export function findExecutable(
  names: readonly string[],
  options: FindExecutableOptions = {},
): string | undefined {
  const env = options.env ?? process.env;
  const isWindows = (options.platform ?? process.platform) === "win32";
  const pathVar =
    options.pathEnv !== undefined
      ? options.pathEnv
      : isWindows
        ? (Object.entries(env).find(([k]) => k.toUpperCase() === "PATH")?.[1] ?? "")
        : (env.PATH ?? "");
  const pathExts = isWindows ? parseWindowsPathExts(env) : [];
  const pathSep = isWindows ? ";" : path.delimiter;

  const dirs = [
    ...pathVar.split(pathSep).filter(Boolean),
    ...(options.folders ?? []).map((f) => expandFolder(f, env, isWindows)).filter((f): f is string => f !== undefined),
  ];

  for (const name of names) {
    if (!name) continue;
    const lowerName = name.toLowerCase();
    const hasKnownWinExt = isWindows && pathExts.some((ext) => lowerName.endsWith(ext));
    // On Windows, prioritize PATHEXT extensions (`.com`, `.exe`, `.bat`, `.cmd`, ...) BEFORE an
    // extensionless fallback so npm's `claude.cmd` always wins over the POSIX `#!/bin/sh` `claude`.
    const exts = isWindows ? (hasKnownWinExt ? [""] : [...pathExts, ""]) : [""];

    if (name.includes("/") || (isWindows && name.includes("\\"))) {
      const direct = name.replace(/^~(?=$|[\\/])/u, () => envHomeDir(env, isWindows));
      const resolved = path.resolve(direct);
      for (const ext of exts) {
        const candidate = ext && !resolved.toLowerCase().endsWith(ext) ? `${resolved}${ext}` : resolved;
        if (isProgram(candidate, isWindows)) return candidate;
      }
      continue;
    }

    for (const dir of dirs) {
      let entries: string[];
      try {
        entries = readdirSync(dir);
      } catch {
        continue;
      }
      if (isWindows) {
        const lowerMap = new Map<string, string>();
        for (const entry of entries) {
          const key = entry.toLowerCase();
          if (!lowerMap.has(key)) lowerMap.set(key, entry);
        }
        for (const ext of exts) {
          const targetKey = ext && !lowerName.endsWith(ext) ? `${lowerName}${ext}` : lowerName;
          const actual = lowerMap.get(targetKey);
          if (actual) {
            const full = path.join(dir, actual);
            if (isProgram(full, true)) return full;
          }
        }
      } else {
        const entrySet = new Set(entries);
        if (entrySet.has(name)) {
          const full = path.join(dir, name);
          if (isProgram(full, false)) return full;
        }
      }
    }
  }
  return undefined;
}

async function isProgramAsync(file: string, isWindows: boolean): Promise<boolean> {
  try {
    if (!(await fsPromises.stat(file)).isFile()) return false;
    if (isWindows) {
      if (path.extname(file) === "" && isWindowsPosixShim(file)) return false;
      return true;
    }
    await fsPromises.access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export type AsyncDirEntriesCache = Map<string, Promise<string[] | null>>;

/**
 * Non-blocking counterpart to `findExecutable`, sharing an optional per-scan directory listing cache
 * so scanning 14+ agents only reads each PATH directory once asynchronously.
 */
export async function findExecutableAsync(
  names: readonly string[],
  options: FindExecutableOptions & { dirCache?: AsyncDirEntriesCache } = {},
): Promise<string | undefined> {
  const env = options.env ?? process.env;
  const isWindows = (options.platform ?? process.platform) === "win32";
  const pathVar =
    options.pathEnv !== undefined
      ? options.pathEnv
      : isWindows
        ? (Object.entries(env).find(([k]) => k.toUpperCase() === "PATH")?.[1] ?? "")
        : (env.PATH ?? "");
  const pathExts = isWindows ? parseWindowsPathExts(env) : [];
  const pathSep = isWindows ? ";" : path.delimiter;
  const dirCache = options.dirCache ?? new Map<string, Promise<string[] | null>>();

  const dirs = [
    ...pathVar.split(pathSep).filter(Boolean),
    ...(options.folders ?? []).map((f) => expandFolder(f, env, isWindows)).filter((f): f is string => f !== undefined),
  ];

  const readDirCached = (dir: string): Promise<string[] | null> => {
    let pending = dirCache.get(dir);
    if (!pending) {
      pending = fsPromises.readdir(dir).catch(() => null);
      dirCache.set(dir, pending);
    }
    return pending;
  };

  for (const name of names) {
    if (!name) continue;
    const lowerName = name.toLowerCase();
    const hasKnownWinExt = isWindows && pathExts.some((ext) => lowerName.endsWith(ext));
    const exts = isWindows ? (hasKnownWinExt ? [""] : [...pathExts, ""]) : [""];

    if (name.includes("/") || (isWindows && name.includes("\\"))) {
      const direct = name.replace(/^~(?=$|[\\/])/u, () => envHomeDir(env, isWindows));
      const resolved = path.resolve(direct);
      for (const ext of exts) {
        const candidate = ext && !resolved.toLowerCase().endsWith(ext) ? `${resolved}${ext}` : resolved;
        if (await isProgramAsync(candidate, isWindows)) return candidate;
      }
      continue;
    }

    for (const dir of dirs) {
      const entries = await readDirCached(dir);
      if (!entries) continue;
      if (isWindows) {
        const lowerMap = new Map<string, string>();
        for (const entry of entries) {
          const key = entry.toLowerCase();
          if (!lowerMap.has(key)) lowerMap.set(key, entry);
        }
        for (const ext of exts) {
          const targetKey = ext && !lowerName.endsWith(ext) ? `${lowerName}${ext}` : lowerName;
          const actual = lowerMap.get(targetKey);
          if (actual) {
            const full = path.join(dir, actual);
            if (await isProgramAsync(full, true)) return full;
          }
        }
      } else {
        if (entries.includes(name)) {
          const full = path.join(dir, name);
          if (await isProgramAsync(full, false)) return full;
        }
      }
    }
  }
  return undefined;
}

export interface ResolvedSpawnCommand {
  file: string;
  args: string[];
  windowsVerbatimArguments: boolean;
}

/**
 * Resolves a program + args for `child_process.spawn` / `execFile` on Windows so Node 22+
 * does not reject `.cmd`/`.bat` launches with `EINVAL`:
 * - When the `.cmd`/`.bat` file is an existing npm/pnpm/yarn/npx shim pointing to a JS entrypoint,
 *   resolves directly to `node <entry.js> ...args` (no `cmd.exe`, clean argv & process cleanup).
 * - When the `.cmd`/`.bat` file is a pass-through shim pointing to a native `.exe`/`.com` binary
 *   (e.g. `@anthropic-ai/claude-code`'s `claude.cmd` -> `bin\claude.exe`), resolves directly to
 *   `<target.exe> ...args` (no `cmd.exe`, preventing Windows modal ShellExecute error popups if
 *   the underlying executable is truncated or corrupted).
 * - Otherwise wraps `.cmd`/`.bat` scripts via `cmd.exe /d /s /c` with `windowsVerbatimArguments`.
 */
export function resolveSpawnCommand(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  options?: { windowsHidePreload?: boolean | string; arch?: string },
): ResolvedSpawnCommand {
  if (platform === "win32") {
    const resolved = resolveWindowsSpawnCommand(command, args, {
      platform,
      env,
      ...(options?.arch ? { arch: options.arch } : {}),
      ...(options?.windowsHidePreload !== undefined ? { windowsHidePreload: options.windowsHidePreload } : {}),
    });
    return {
      file: resolved.command,
      args: resolved.args,
      windowsVerbatimArguments: Boolean(resolved.windowsVerbatimArguments),
    };
  }
  return { file: command, args: [...args], windowsVerbatimArguments: false };
}

export type WindowsPeSubsystem = "gui" | "cui" | "other";

/**
 * Reads the Windows PE32 / PE32+ Optional Header `Subsystem` field without spawning the binary.
 * Returns `"gui"` for `IMAGE_SUBSYSTEM_WINDOWS_GUI` (2) (e.g. Electron / desktop GUI apps like
 * `DSH NEXT.exe`), `"cui"` for `IMAGE_SUBSYSTEM_WINDOWS_CUI` (3), `"other"` for other valid PE
 * subsystems, or `null` when the file is unreadable or not a valid PE image with an Optional Header.
 */
export function inspectWindowsPeSubsystem(filePath: string): WindowsPeSubsystem | null {
  let fd: number | undefined;
  try {
    const stat = statSync(filePath);
    if (!stat.isFile() || stat.size < 64) return null;
    fd = openSync(filePath, "r");
    const dos = Buffer.alloc(64);
    if (readSync(fd, dos, 0, 64, 0) < 64) return null;
    if (dos[0] !== 0x4d || dos[1] !== 0x5a) return null;
    const peOffset = dos.readUInt32LE(0x3c);
    if (peOffset < 64 || peOffset + 24 > stat.size) return null;
    const coff = Buffer.alloc(24);
    if (readSync(fd, coff, 0, 24, peOffset) < 24) return null;
    if (coff[0] !== 0x50 || coff[1] !== 0x45 || coff[2] !== 0x00 || coff[3] !== 0x00) return null;
    const sizeOfOptionalHeader = coff.readUInt16LE(20);
    const optOffset = peOffset + 24;
    if (sizeOfOptionalHeader < 70 || optOffset + 70 > stat.size) return null;
    const opt = Buffer.alloc(70);
    if (readSync(fd, opt, 0, 70, optOffset) < 70) return null;
    const magic = opt.readUInt16LE(0);
    // 0x010b = PE32, 0x020b = PE32+; Subsystem is at offset 68 (0x44) in both layouts.
    if (magic !== 0x010b && magic !== 0x020b) return null;
    const subsystem = opt.readUInt16LE(68);
    if (subsystem === 2) return "gui";
    if (subsystem === 3) return "cui";
    return "other";
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

/** Returns true when `filePath` is a Windows GUI-subsystem PE executable (Subsystem == 2). */
export function isWindowsGuiExecutable(filePath: string): boolean {
  return inspectWindowsPeSubsystem(filePath) === "gui";
}
