/**
 * Skill inspection and installation for `orches skill [status|print|install]`.
 *
 * Installs the bundled CLI-first `agents-anywhere` skill (`SKILL.md` + `references/tools.md`)
 * into standard coding-agent skill directories (`~/.agents/skills`, `~/.claude/skills`,
 * `~/.codex/skills`, `~/.cursor/skills`, `~/.config/opencode/skills`, or any custom `--dir`).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  ORCHES_SKILL_MD,
  ORCHES_SKILL_NAME,
  ORCHES_SKILL_TOOLS_MD,
} from "./orches-skill-bundle.js";

export type OrchesSkillTargetId = "agents" | "claude" | "codex" | "cursor" | "opencode";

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

function readUtf8IfExists(filePath: string): string | null {
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

export function getOrchesSkillStatus(options: { homeDir?: string } = {}): OrchesSkillTargetStatus[] {
  const home = options.homeDir ?? os.homedir();
  return ORCHES_SKILL_TARGETS.map((target) => {
    const dir = target.skillDir(home);
    const detected = target.alwaysInstall || existsSync(target.detectDir(home));
    const currentSkill = readUtf8IfExists(path.join(dir, "SKILL.md"));
    const currentTools = readUtf8IfExists(path.join(dir, "references", "tools.md"));
    const installed = currentSkill !== null;
    const upToDate = currentSkill === ORCHES_SKILL_MD && currentTools === ORCHES_SKILL_TOOLS_MD;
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

function writeSkillToDir(
  id: string,
  label: string,
  dir: string,
  dryRun: boolean,
): OrchesSkillInstallEntry {
  const skillFile = path.join(dir, "SKILL.md");
  const refsDir = path.join(dir, "references");
  const toolsFile = path.join(refsDir, "tools.md");

  const prevSkill = readUtf8IfExists(skillFile);
  const prevTools = readUtf8IfExists(toolsFile);
  if (prevSkill === ORCHES_SKILL_MD && prevTools === ORCHES_SKILL_TOOLS_MD) {
    return { id, label, dir, status: "unchanged" };
  }

  const existed = prevSkill !== null || prevTools !== null;
  if (dryRun) {
    return { id, label, dir, status: existed ? "would_update" : "would_install" };
  }

  mkdirSync(refsDir, { recursive: true });
  writeFileSync(skillFile, ORCHES_SKILL_MD, "utf8");
  writeFileSync(toolsFile, ORCHES_SKILL_TOOLS_MD, "utf8");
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

  const pushUnique = (id: string, label: string, dir: string) => {
    const resolved = path.resolve(dir);
    if (seenDirs.has(resolved)) return;
    seenDirs.add(resolved);
    entries.push(writeSkillToDir(id, label, resolved, dryRun));
  };

  const customDirs = options.customDirs ?? [];
  for (const rawDir of customDirs) {
    const resolved = path.resolve(rawDir);
    const dest =
      path.basename(resolved) === ORCHES_SKILL_NAME
        ? resolved
        : path.join(resolved, ORCHES_SKILL_NAME);
    pushUnique("custom", dest, dest);
  }

  const rawTargets = (options.targets ?? [])
    .flatMap((t) => t.split(","))
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);

  if (rawTargets.length > 0) {
    if (rawTargets.includes("all")) {
      for (const target of ORCHES_SKILL_TARGETS) {
        pushUnique(target.id, target.label, target.skillDir(home));
      }
    } else {
      for (const token of rawTargets) {
        const match = ORCHES_SKILL_TARGETS.find((t) => t.id === token);
        if (!match) {
          const valid = ["all", ...ORCHES_SKILL_TARGETS.map((t) => t.id)].join("|");
          throw new Error(`Unknown skill target "${token}" (expected ${valid})`);
        }
        pushUnique(match.id, match.label, match.skillDir(home));
      }
    }
  } else if (customDirs.length === 0) {
    // Auto mode: always install into universal ~/.agents/skills + any detected agent home.
    for (const target of ORCHES_SKILL_TARGETS) {
      if (target.alwaysInstall || existsSync(target.detectDir(home))) {
        pushUnique(target.id, target.label, target.skillDir(home));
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
