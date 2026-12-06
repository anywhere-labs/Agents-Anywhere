import { accessSync, constants, readdirSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

function expandFolder(folder: string, env: NodeJS.ProcessEnv): string | undefined {
  let missing = false;
  const named = folder.replace(/%([^%]+)%/gu, (_m, name: string) => {
    const value = env[name];
    if (!value) missing = true;
    return value ?? "";
  });
  if (missing) return undefined;
  return named.replace(/^~(?=$|[\\/])/u, () => os.homedir());
}

function isProgram(file: string, isWindows: boolean): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    if (!isWindows) accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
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
 * Handles case-insensitive Windows `PATHEXT` matching (fixing `.EXE` vs `.exe` misses),
 * direct relative/absolute/`~` paths, and extra installer folders.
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
  const pathExtRaw = isWindows
    ? (Object.entries(env).find(([k]) => k.toUpperCase() === "PATHEXT")?.[1] ?? ".COM;.EXE;.BAT;.CMD")
    : "";
  const exts = isWindows
    ? ["", ...pathExtRaw.split(";").filter(Boolean).map((e) => e.toLowerCase())]
    : [""];

  const dirs = [
    ...pathVar.split(path.delimiter).filter(Boolean),
    ...(options.folders ?? []).map((f) => expandFolder(f, env)).filter((f): f is string => f !== undefined),
  ];

  for (const name of names) {
    if (!name) continue;
    if (name.includes("/") || (isWindows && name.includes("\\"))) {
      const direct = name.replace(/^~(?=$|[\\/])/u, () => os.homedir());
      const resolved = path.resolve(direct);
      for (const ext of exts) {
        const candidate = ext && !resolved.toLowerCase().endsWith(ext) ? `${resolved}${ext}` : resolved;
        if (isProgram(candidate, isWindows)) return candidate;
      }
      continue;
    }

    const lowerName = name.toLowerCase();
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

export interface ResolvedSpawnCommand {
  file: string;
  args: string[];
  windowsVerbatimArguments: boolean;
}

/**
 * Resolves a program + args for `child_process.spawn` / `execFile`, wrapping `.cmd`/`.bat` scripts
 * via `cmd.exe /d /s /c` on Windows so Node 22+ does not reject batch launches with `EINVAL`.
 */
export function resolveSpawnCommand(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): ResolvedSpawnCommand {
  if (platform === "win32" && /\.(?:cmd|bat)$/iu.test(command)) {
    const quotedProgram = `"${command.replace(/"/gu, '""')}"`;
    const quotedArgs = args.map((arg) =>
      arg === "" || /[\s"&|<>^()%!]/u.test(arg) ? `"${arg.replace(/"/gu, '""')}"` : arg,
    );
    const cmdLine = `"${[quotedProgram, ...quotedArgs].join(" ")}"`;
    return {
      file: env.ComSpec || env.COMSPEC || "cmd.exe",
      args: ["/d", "/s", "/c", cmdLine],
      windowsVerbatimArguments: true,
    };
  }
  return { file: command, args: [...args], windowsVerbatimArguments: false };
}
