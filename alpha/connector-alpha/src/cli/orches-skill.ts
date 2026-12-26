/**
 * Skill inspection and installation for `orches skill [status|print|install]`.
 *
 * Installs the bundled CLI-first `agents-anywhere` skill (`SKILL.md` + `references/tools.md`)
 * into the universal `~/.agents/skills` directory plus every plugin-declared skill target
 * (derived dynamically from plugin manifests with ZERO hardcoded per-agent path table).
 */

import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import type { AgentPluginManifest } from "../plugin-sdk/index.js";
import { STATIC_BUILTIN_SKILL_MANIFESTS } from "../plugins/builtin/static-skill-targets.js";
import { CacheDb } from "../storage/cache-db.js";
import {
  ORCHES_SKILL_MD,
  ORCHES_SKILL_NAME,
  ORCHES_SKILL_TOOLS_MD,
} from "./orches-skill-bundle.js";

export type OrchesSkillTargetId = string;

export interface OrchesSkillTargetDef {
  id: OrchesSkillTargetId;
  label: string;
  /** Parent directory whose presence indicates the agent is installed on this machine. */
  detectDir: (homeDir: string) => string;
  /** Destination directory that receives `SKILL.md` and `references/tools.md`. */
  skillDir: (homeDir: string) => string;
  /** Always included in auto-install even if `detectDir` does not yet exist. */
  alwaysInstall: boolean;
}

function resolveHomeTemplate(homeDir: string, template: string): string {
  const normalized = template.replace(/\\/gu, "/");
  if (normalized === "~") return homeDir;
  if (normalized.startsWith("~/")) {
    const segments = normalized.slice(2).split("/").filter(Boolean);
    return path.join(homeDir, ...segments);
  }
  return path.resolve(template);
}

/**
 * Derive all skill installation targets dynamically from the universal `~/.agents/skills` target
 * plus every `skillTargets` / `skillDirs` declaration across installed Agent plugin manifests.
 */
export function buildOrchesSkillTargets(
  manifests: readonly AgentPluginManifest[] = STATIC_BUILTIN_SKILL_MANIFESTS,
): readonly OrchesSkillTargetDef[] {
  const targets: OrchesSkillTargetDef[] = [
    {
      id: "agents",
      label: "Universal Agent Skills (~/.agents/skills)",
      detectDir: (home) => path.join(home, ".agents"),
      skillDir: (home) => path.join(home, ".agents", "skills", ORCHES_SKILL_NAME),
      alwaysInstall: true,
    },
  ];
  const seenIds = new Set<string>(["agents"]);
  for (const manifest of manifests) {
    if (manifest.skillTargets && manifest.skillTargets.length > 0) {
      for (const st of manifest.skillTargets) {
        if (seenIds.has(st.id)) continue;
        seenIds.add(st.id);
        const dirTemplate = st.dir;
        const detectTemplate = st.detectDir ?? path.posix.dirname(dirTemplate.replace(/\\/gu, "/"));
        targets.push({
          id: st.id,
          label: st.label,
          detectDir: (home) => resolveHomeTemplate(home, detectTemplate),
          skillDir: (home) => path.join(resolveHomeTemplate(home, dirTemplate), ORCHES_SKILL_NAME),
          alwaysInstall: false,
        });
      }
      continue;
    }
    if (manifest.skillDirs && manifest.skillDirs.length > 0) {
      for (let i = 0; i < manifest.skillDirs.length; i += 1) {
        const dirTemplate = manifest.skillDirs[i]!;
        const synthId = i === 0 ? manifest.id : `${manifest.id}-${i + 1}`;
        if (seenIds.has(synthId)) continue;
        seenIds.add(synthId);
        const detectTemplate = path.posix.dirname(dirTemplate.replace(/\\/gu, "/"));
        targets.push({
          id: synthId,
          label: `${manifest.name} (${dirTemplate})`,
          detectDir: (home) => resolveHomeTemplate(home, detectTemplate),
          skillDir: (home) => path.join(resolveHomeTemplate(home, dirTemplate), ORCHES_SKILL_NAME),
          alwaysInstall: false,
        });
      }
    }
  }
  return targets;
}

export const ORCHES_SKILL_TARGETS: readonly OrchesSkillTargetDef[] = buildOrchesSkillTargets();

function readCachedPluginManifests(dataDir?: string): readonly AgentPluginManifest[] {
  if (!dataDir) return [];
  const cacheFile = path.join(dataDir, "cache", "cache.db");
  if (!existsSync(cacheFile)) return [];
  let cacheDb: CacheDb | null = null;
  try {
    cacheDb = new CacheDb(dataDir);
    return cacheDb.getPluginManifests();
  } catch {
    return [];
  } finally {
    try {
      cacheDb?.close();
    } catch {
      // ignore close errors on read-only snapshot lookup
    }
  }
}

function resolveSkillTargetsForOptions(options: {
  dataDir?: string;
  manifests?: readonly AgentPluginManifest[];
}): readonly OrchesSkillTargetDef[] {
  const cached = options.manifests ? [] : readCachedPluginManifests(options.dataDir);
  const extra = options.manifests ?? cached;
  if (extra.length === 0) return ORCHES_SKILL_TARGETS;
  // Merge live/cached plugin manifests (including 3rd-party plugins) ahead of static built-ins.
  const merged: AgentPluginManifest[] = [...extra];
  const seenAgentIds = new Set(extra.map((m) => m.id));
  for (const fallback of STATIC_BUILTIN_SKILL_MANIFESTS) {
    if (!seenAgentIds.has(fallback.id)) merged.push(fallback);
  }
  return buildOrchesSkillTargets(merged);
}

export interface OrchesSkillTargetStatus {
  id: string;
  label: string;
  dir: string;
  detected: boolean;
  installed: boolean;
  up_to_date: boolean;
}

export interface OrchesSkillInstallEntry {
  id: string;
  label: string;
  dir: string;
  status: "installed" | "updated" | "unchanged" | "would_install" | "would_update";
}

export interface OrchesSkillInstallResult {
  skill_name: string;
  dry_run: boolean;
  entries: OrchesSkillInstallEntry[];
}

const ORCHES_SKILL_MD_BYTES = Buffer.byteLength(ORCHES_SKILL_MD, "utf8");
const ORCHES_SKILL_TOOLS_MD_BYTES = Buffer.byteLength(ORCHES_SKILL_TOOLS_MD, "utf8");

interface SafeSkillFileCheck {
  exists: boolean;
  matches: boolean;
}

/**
 * Safely inspect a skill file without ever blocking on FIFOs/devices, traversing symlinks,
 * or loading arbitrarily large files into memory.
 */
function inspectSafeSkillFile(
  trustedRoot: string,
  filePath: string,
  expectedContent: string,
  expectedBytes: number,
): SafeSkillFileCheck {
  try {
    assertSafeDirectoryChain(trustedRoot, path.dirname(filePath));
  } catch {
    return { exists: false, matches: false };
  }
  let st;
  try {
    st = lstatSync(filePath);
  } catch {
    return { exists: false, matches: false };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return { exists: false, matches: false };
  }
  if (st.size !== expectedBytes) {
    // Size already differs from bundled skill: mark installed/outdated without reading the file.
    return { exists: true, matches: false };
  }
  const openFlags =
    fsConstants.O_RDONLY |
    (fsConstants.O_NONBLOCK ?? 0) |
    (fsConstants.O_NOFOLLOW ?? 0);
  let fd: number | null = null;
  try {
    fd = openSync(filePath, openFlags);
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.size !== expectedBytes) {
      return { exists: fst.isFile(), matches: false };
    }
    const buf = Buffer.allocUnsafe(expectedBytes + 1);
    let total = 0;
    while (total < buf.length) {
      const n = readSync(fd, buf, total, buf.length - total, total);
      if (n <= 0) break;
      total += n;
    }
    if (total !== expectedBytes) {
      return { exists: true, matches: false };
    }
    return {
      exists: true,
      matches: buf.subarray(0, total).toString("utf8") === expectedContent,
    };
  } catch {
    return { exists: false, matches: false };
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close error
      }
    }
  }
}

export function getOrchesSkillStatus(
  options: {
    homeDir?: string;
    dataDir?: string;
    manifests?: readonly AgentPluginManifest[];
  } = {},
): OrchesSkillTargetStatus[] {
  const home = options.homeDir ?? os.homedir();
  const targets = resolveSkillTargetsForOptions(options);
  return targets.map((target) => {
    const dir = target.skillDir(home);
    const detected = target.alwaysInstall || existsSync(target.detectDir(home));
    const skillCheck = inspectSafeSkillFile(home, path.join(dir, "SKILL.md"), ORCHES_SKILL_MD, ORCHES_SKILL_MD_BYTES);
    const toolsCheck = inspectSafeSkillFile(
      home,
      path.join(dir, "references", "tools.md"),
      ORCHES_SKILL_TOOLS_MD,
      ORCHES_SKILL_TOOLS_MD_BYTES,
    );
    const installed = skillCheck.exists;
    const upToDate = skillCheck.matches && toolsCheck.matches;
    return {
      id: target.id,
      label: target.label,
      dir,
      detected,
      installed,
      up_to_date: upToDate,
    };
  });
}

function assertSafeSkillPath(targetPath: string, expected: "dir" | "file"): void {
  try {
    const st = lstatSync(targetPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to write through symbolic link: ${targetPath}`);
    }
    if (expected === "dir" && !st.isDirectory()) {
      throw new Error(`Expected directory at skill target path: ${targetPath}`);
    }
    if (expected === "file" && !st.isFile()) {
      throw new Error(`Expected regular file at skill target path: ${targetPath}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return;
    throw err;
  }
}

/**
 * Walk every directory segment below `trustedRoot` down to `targetDir`, ensuring no ancestor
 * (such as an agent home dir, `.config`, `skills`, or `agents-anywhere`) is a symlink.
 */
function assertSafeDirectoryChain(trustedRoot: string, targetDir: string): void {
  const root = path.resolve(trustedRoot);
  const target = path.resolve(targetDir);
  const rel = path.relative(root, target);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    // Custom directory outside home: check the directory and its immediate parent.
    assertSafeSkillPath(path.dirname(target), "dir");
    assertSafeSkillPath(target, "dir");
    return;
  }
  let cursor = root;
  for (const seg of rel.split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, seg);
    assertSafeSkillPath(cursor, "dir");
  }
}

function writeSkillFileAtomically(filePath: string, content: string): void {
  assertSafeSkillPath(filePath, "file");
  const tmp = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.aa-tmp-${process.pid}-${randomBytes(6).toString("hex")}`,
  );
  try {
    writeFileSync(tmp, content, { encoding: "utf8", mode: 0o644, flag: "wx" });
    // Atomic rename replaces the directory entry with a new inode, preventing hardlink target mutation.
    renameSync(tmp, filePath);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // ignore temp cleanup error
    }
    throw err;
  }
}

function writeSkillToDir(
  id: string,
  label: string,
  dir: string,
  trustedRoot: string,
  dryRun: boolean,
): OrchesSkillInstallEntry {
  const skillFile = path.join(dir, "SKILL.md");
  const refsDir = path.join(dir, "references");
  const toolsFile = path.join(refsDir, "tools.md");

  assertSafeDirectoryChain(trustedRoot, refsDir);
  assertSafeSkillPath(skillFile, "file");
  assertSafeSkillPath(toolsFile, "file");

  const skillCheck = inspectSafeSkillFile(trustedRoot, skillFile, ORCHES_SKILL_MD, ORCHES_SKILL_MD_BYTES);
  const toolsCheck = inspectSafeSkillFile(trustedRoot, toolsFile, ORCHES_SKILL_TOOLS_MD, ORCHES_SKILL_TOOLS_MD_BYTES);
  if (skillCheck.matches && toolsCheck.matches) {
    return { id, label, dir, status: "unchanged" };
  }

  const existed = skillCheck.exists || toolsCheck.exists;
  if (dryRun) {
    return { id, label, dir, status: existed ? "would_update" : "would_install" };
  }

  mkdirSync(refsDir, { recursive: true });
  assertSafeDirectoryChain(trustedRoot, refsDir);
  writeSkillFileAtomically(skillFile, ORCHES_SKILL_MD);
  writeSkillFileAtomically(toolsFile, ORCHES_SKILL_TOOLS_MD);
  return { id, label, dir, status: existed ? "updated" : "installed" };
}

export function installOrchesSkill(options: {
  homeDir?: string;
  dataDir?: string;
  manifests?: readonly AgentPluginManifest[];
  targets?: readonly string[];
  customDirs?: readonly string[];
  dryRun?: boolean;
} = {}): OrchesSkillInstallResult {
  const home = options.homeDir ?? os.homedir();
  const dryRun = Boolean(options.dryRun);
  const allTargets = resolveSkillTargetsForOptions(options);
  const entries: OrchesSkillInstallEntry[] = [];
  const seenDirs = new Set<string>();

  const pushUnique = (id: string, label: string, dir: string, trustedRoot: string) => {
    const resolved = path.resolve(dir);
    if (seenDirs.has(resolved)) return;
    seenDirs.add(resolved);
    entries.push(writeSkillToDir(id, label, resolved, trustedRoot, dryRun));
  };

  const customDirs = options.customDirs ?? [];
  for (const rawDir of customDirs) {
    const resolved = path.resolve(rawDir);
    const dest =
      path.basename(resolved) === ORCHES_SKILL_NAME
        ? resolved
        : path.join(resolved, ORCHES_SKILL_NAME);
    pushUnique("custom", dest, dest, path.dirname(dest));
  }

  const rawTargets = (options.targets ?? [])
    .flatMap((t) => t.split(","))
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);

  if (rawTargets.length > 0) {
    if (rawTargets.includes("all")) {
      for (const target of allTargets) {
        pushUnique(target.id, target.label, target.skillDir(home), home);
      }
    } else {
      for (const token of rawTargets) {
        const match = allTargets.find((t) => t.id === token);
        if (!match) {
          const valid = ["all", ...allTargets.map((t) => t.id)].join("|");
          throw new Error(`Unknown skill target "${token}" (expected ${valid})`);
        }
        pushUnique(match.id, match.label, match.skillDir(home), home);
      }
    }
  } else if (customDirs.length === 0) {
    // Auto mode: always install into universal ~/.agents/skills + any detected agent home.
    for (const target of allTargets) {
      if (target.alwaysInstall || existsSync(target.detectDir(home))) {
        pushUnique(target.id, target.label, target.skillDir(home), home);
      }
    }
  }

  return {
    skill_name: ORCHES_SKILL_NAME,
    dry_run: dryRun,
    entries,
  };
}

export function getOrchesSkillContent(ref?: string): string {
  if (!ref || ref === "skill" || ref === "SKILL.md") return ORCHES_SKILL_MD;
  if (ref === "tools" || ref === "tools.md" || ref === "references/tools.md") {
    return ORCHES_SKILL_TOOLS_MD;
  }
  throw new Error(`Unknown skill document "${ref}" (expected skill|tools)`);
}
