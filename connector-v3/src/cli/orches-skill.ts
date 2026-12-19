/**
 * Skill inspection and installation for `orches skill [status|print|install]`.
 *
 * Installs the bundled CLI-first `agents-anywhere` skill (`SKILL.md` + `references/tools.md`)
 * into standard coding-agent skill directories (`~/.agents/skills`, `~/.claude/skills`,
 * `~/.codex/skills`, `~/.cursor/skills`, `~/.config/opencode/skills`, or any custom `--dir`).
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

import {
  ORCHES_SKILL_MD,
  ORCHES_SKILL_NAME,
  ORCHES_SKILL_TOOLS_MD,
} from "./orches-skill-bundle.js";

export type OrchesSkillTargetId =
  | "agents"
  | "claude"
  | "codex"
  | "cursor"
  | "opencode"
  | "gemini"
  | "qwen"
  | "workbuddy"
  | "codebuddy"
  | "pi"
  | "omp"
  | "kimi"
  | "copilot";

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

export const ORCHES_SKILL_TARGETS: readonly OrchesSkillTargetDef[] = [
  {
    id: "agents",
    label: "Universal Agent Skills (~/.agents/skills)",
    detectDir: (home) => path.join(home, ".agents"),
    skillDir: (home) => path.join(home, ".agents", "skills", ORCHES_SKILL_NAME),
    alwaysInstall: true,
  },
  {
    id: "claude",
    label: "Claude Code (~/.claude/skills)",
    detectDir: (home) => path.join(home, ".claude"),
    skillDir: (home) => path.join(home, ".claude", "skills", ORCHES_SKILL_NAME),
    alwaysInstall: false,
  },
  {
    id: "codex",
    label: "Codex CLI (~/.codex/skills)",
    detectDir: (home) => path.join(home, ".codex"),
    skillDir: (home) => path.join(home, ".codex", "skills", ORCHES_SKILL_NAME),
    alwaysInstall: false,
  },
  {
    id: "cursor",
    label: "Cursor (~/.cursor/skills)",
    detectDir: (home) => path.join(home, ".cursor"),
    skillDir: (home) => path.join(home, ".cursor", "skills", ORCHES_SKILL_NAME),
    alwaysInstall: false,
  },
  {
    id: "opencode",
    label: "OpenCode (~/.config/opencode/skills)",
    detectDir: (home) => path.join(home, ".config", "opencode"),
    skillDir: (home) => path.join(home, ".config", "opencode", "skills", ORCHES_SKILL_NAME),
    alwaysInstall: false,
  },
  {
    id: "gemini",
    label: "Gemini CLI & Antigravity (~/.gemini/skills)",
    detectDir: (home) => path.join(home, ".gemini"),
    skillDir: (home) => path.join(home, ".gemini", "skills", ORCHES_SKILL_NAME),
    alwaysInstall: false,
  },
  {
    id: "qwen",
    label: "Qwen Code (~/.qwen/skills)",
    detectDir: (home) => path.join(home, ".qwen"),
    skillDir: (home) => path.join(home, ".qwen", "skills", ORCHES_SKILL_NAME),
    alwaysInstall: false,
  },
  {
    id: "workbuddy",
    label: "WorkBuddy (~/.workbuddy/skills)",
    detectDir: (home) => path.join(home, ".workbuddy"),
    skillDir: (home) => path.join(home, ".workbuddy", "skills", ORCHES_SKILL_NAME),
    alwaysInstall: false,
  },
  {
    id: "codebuddy",
    label: "CodeBuddy (~/.codebuddy/skills)",
    detectDir: (home) => path.join(home, ".codebuddy"),
    skillDir: (home) => path.join(home, ".codebuddy", "skills", ORCHES_SKILL_NAME),
    alwaysInstall: false,
  },
  {
    id: "pi",
    label: "Pi (~/.pi/agent/skills)",
    detectDir: (home) => path.join(home, ".pi", "agent"),
    skillDir: (home) => path.join(home, ".pi", "agent", "skills", ORCHES_SKILL_NAME),
    alwaysInstall: false,
  },
  {
    id: "omp",
    label: "Oh My Pi (~/.omp/agent/skills)",
    detectDir: (home) => path.join(home, ".omp"),
    skillDir: (home) => path.join(home, ".omp", "agent", "skills", ORCHES_SKILL_NAME),
    alwaysInstall: false,
  },
  {
    id: "kimi",
    label: "Kimi Code (~/.kimi-code/skills)",
    detectDir: (home) => path.join(home, ".kimi-code"),
    skillDir: (home) => path.join(home, ".kimi-code", "skills", ORCHES_SKILL_NAME),
    alwaysInstall: false,
  },
  {
    id: "copilot",
    label: "GitHub Copilot CLI (~/.copilot/skills)",
    detectDir: (home) => path.join(home, ".copilot"),
    skillDir: (home) => path.join(home, ".copilot", "skills", ORCHES_SKILL_NAME),
    alwaysInstall: false,
  },
] as const;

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

export function getOrchesSkillStatus(options: { homeDir?: string } = {}): OrchesSkillTargetStatus[] {
  const home = options.homeDir ?? os.homedir();
  return ORCHES_SKILL_TARGETS.map((target) => {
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
 * (such as `~/.codex`, `~/.claude`, `~/.config`, `skills`, or `agents-anywhere`) is a symlink.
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
  targets?: readonly string[];
  customDirs?: readonly string[];
  dryRun?: boolean;
} = {}): OrchesSkillInstallResult {
  const home = options.homeDir ?? os.homedir();
  const dryRun = Boolean(options.dryRun);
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
      for (const target of ORCHES_SKILL_TARGETS) {
        pushUnique(target.id, target.label, target.skillDir(home), home);
      }
    } else {
      for (const token of rawTargets) {
        const match = ORCHES_SKILL_TARGETS.find((t) => t.id === token);
        if (!match) {
          const valid = ["all", ...ORCHES_SKILL_TARGETS.map((t) => t.id)].join("|");
          throw new Error(`Unknown skill target "${token}" (expected ${valid})`);
        }
        pushUnique(match.id, match.label, match.skillDir(home), home);
      }
    }
  } else if (customDirs.length === 0) {
    // Auto mode: always install into universal ~/.agents/skills + any detected agent home.
    for (const target of ORCHES_SKILL_TARGETS) {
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
