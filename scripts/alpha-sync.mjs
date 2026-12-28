#!/usr/bin/env node
/**
 * 3-way git-powered synchronization & identity guard between Stable (`*-v3`, `orches-cli`, `codex-bridge`, `contracts`)
 * and Alpha parallel directories, including the two official Orches skill sources.
 *
 * Subcommands:
 *   bootstrap      [--module <m>] [--force]
 *   apply-identity [--module <m>]
 *   status         [--module <m>] [--json]
 *   diff           [--module <m>] [--file <path>]
 *   promote        [--module <m>] [--file <path>] [--dry-run] [--delete] [--allow-deps] [--json]
 *   pull           [--module <m>] [--file <path>] [--dry-run] [--delete] [--allow-deps] [--json]
 *   check          [--json]
 *
 * Exit codes:
 *   0  Success
 *   1  Validation failure / runtime error / check violation
 *   2  3-way merge conflict (conflict markers written unless --dry-run; manifest NOT updated for conflicted files)
 */

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = path.resolve(__dirname, "..");

export const MANIFEST_REL_PATH = "alpha/.alpha-sync-manifest.json";
export const MANIFEST_SCHEMA_VERSION = 1;

export const MODULE_MAP = Object.freeze({
  connector: Object.freeze({ stable: "connector-v3", alpha: "alpha/connector-alpha" }),
  server: Object.freeze({ stable: "server-v3", alpha: "alpha/server-alpha" }),
  web: Object.freeze({ stable: "web-v3", alpha: "alpha/web-alpha" }),
  desktop: Object.freeze({ stable: "desktop-v3", alpha: "alpha/desktop-alpha" }),
  ios: Object.freeze({ stable: "ios-v3", alpha: "alpha/ios-alpha" }),
  android: Object.freeze({ stable: "android-v3", alpha: "alpha/android-alpha" }),
  "codex-bridge": Object.freeze({ stable: "codex-bridge", alpha: "alpha/codex-bridge-alpha" }),
  contracts: Object.freeze({ stable: "contracts", alpha: "alpha/contracts" }),
  "orches-skill": Object.freeze({
    stable: "skills/agents-anywhere",
    alpha: "alpha/skills/agents-anywhere",
    sources: Object.freeze(["SKILL.md", "references/tools.md"]),
  }),
});

/**
 * Alpha modules intentionally retired (no longer mirrored under `alpha/`, while their Stable
 * counterparts may still exist during transition).
 */
export const RETIRED_ALPHA_MODULE_MAP = Object.freeze({
  orches: Object.freeze({ stable: "orches-cli", alpha: "alpha/orches-cli-alpha" }),
});
export const RETIRED_ALPHA_MODULES = Object.freeze(Object.keys(RETIRED_ALPHA_MODULE_MAP));

export const MODULE_NAMES = Object.freeze(Object.keys(MODULE_MAP));

/**
 * Protected Alpha identity files (module-relative POSIX paths).
 * NEVER blindly overwritten from Alpha -> Stable OR Stable -> Alpha!
 */
export const PROTECTED_IDENTITY_FILES = Object.freeze({
  connector: Object.freeze(["src/common/channel.ts", "package.json"]),
  server: Object.freeze(["aa_control/core/channel.py"]),
  web: Object.freeze(["lib/channel.ts", "package.json"]),
  desktop: Object.freeze(["src/main/channel.ts", "package.json", "config.json"]),
  ios: Object.freeze(["Config/Channel.xcconfig"]),
  android: Object.freeze(["channel.properties"]),
  "codex-bridge": Object.freeze([]),
  contracts: Object.freeze([]),
  "orches-skill": Object.freeze([]),
});

/**
 * Package manifests guarded behind `--allow-deps` on promote/pull so dependency bumps are deliberate.
 * Both Stable and Alpha now point to their own channel-local AAP submodule (`file:../vendor/aap/<pkg-dir>`).
 */
export const VENDOR_PATH_PACKAGE_MODULES = Object.freeze(new Set(["connector", "web"]));

/**
 * Alpha-only files outside module sync scope (always excluded from sync).
 */
export const ALPHA_ONLY_PATHS = Object.freeze([
  "alpha/AGENTS.md",
  "alpha/README.md",
  "alpha/.alpha-sync-manifest.json",
  "alpha/docker/",
  "alpha/vendor/",
]);

export const REQUIRED_AAP_SUBMODULES = Object.freeze({
  stable: "vendor/aap",
  alpha: "alpha/vendor/aap",
});

export const ALPHA_IDENTITY_TOKENS = Object.freeze([
  "com.agentsanywhere.app.alpha",
  "dev.agentsanywhere.v3.alpha",
  "dev.agentsanywhere.desktop.v3.alpha",
  "alpha.agents-anywhere.com",
  ".agents-anywhere-alpha",
]);

export const ALPHA_IOS_XCCONFIG = Object.freeze({
  AA_APP_CHANNEL: "alpha",
  AA_BUNDLE_ID_PREFIX: "com.agentsanywhere.app.alpha",
  AA_APP_DISPLAY_NAME: "Agents Anywhere Alpha",
  AA_NOTIF_EXT_DISPLAY_NAME: "Agents Anywhere Alpha Notifications",
  AA_LA_EXT_DISPLAY_NAME: "Agents Anywhere Alpha Live Activity",
  AA_URL_SCHEME: "agents-anywhere-alpha",
  AA_APP_GROUP_ID: "group.com.agentsanywhere.app.alpha",
  AA_DEFAULT_SERVER_URL: "https:/$()/alpha.agents-anywhere.com/api/control",
});

export const ALPHA_ANDROID_PROPERTIES = Object.freeze({
  "aa.channel": "alpha",
  "aa.applicationId": "dev.agentsanywhere.v3.alpha",
  "aa.appName": "Agents Anywhere Alpha",
  "aa.urlScheme": "agents-anywhere-alpha",
  "aa.defaultServerUrl": "https://alpha.agents-anywhere.com/api/control",
  "aa.jpushChannel": "alpha",
  "aa.lanServiceType": "_agents-anywhere-alpha._tcp.",
});

// ---------------------------------------------------------------------------
// Ignore / exclusion rules
// ---------------------------------------------------------------------------

const IGNORED_DIR_SEGMENTS = new Set([
  "node_modules",
  "dist",
  "dist-npm",
  ".next",
  ".next-desktop",
  ".next-mobile",
  "build",
  ".venv",
  "__pycache__",
  ".pytest_cache",
  ".ruff_cache",
  ".gradle",
  ".kotlin",
  ".idea",
  ".cxx",
  "captures",
  "Vendor",
  ".build",
  ".swiftpm",
  "DerivedData",
  ".yarn",
  ".turbo",
  "xcuserdata",
  ".test-results",
  ".artifacts",
]);

// Ignored ONLY at module root (e.g. `android-v3/release/` is output, while `android-v3/app/src/release/` is source!)
const IGNORED_ROOT_DIRS = new Set(["out", "out-mobile", "release"]);

const IGNORED_REL_PREFIXES = [
  "app/src/main/assets/web-embed",
  "AgentsAnywhere/Resources/WebBundle",
];

const IGNORED_BASENAMES = new Set([
  "local.properties",
  "LocalSigning.xcconfig",
  "keystore.properties",
  "yarn.lock",
  "uv.lock",
  "package-lock.json",
  "pnpm-lock.yaml",
  ".DS_Store",
  "next-env.d.ts",
  ".env",
  ".env.local",
]);

const IGNORED_EXTENSIONS = [
  ".log",
  ".pyc",
  ".pyo",
  ".pyd",
  ".tsbuildinfo",
  ".xcuserstate",
  ".jks",
  ".keystore",
  ".p12",
  ".lockfile",
  ".sqlite",
  ".sqlite3",
  ".db",
  ".iml",
];

function toPosix(p) {
  return p.split(path.sep).join("/");
}

export function isAlphaOnlyPath(repoRelPath) {
  const norm = toPosix(repoRelPath).replace(/^\.\//, "");
  return ALPHA_ONLY_PATHS.some((entry) =>
    entry.endsWith("/") ? norm === entry.slice(0, -1) || norm.startsWith(entry) : norm === entry,
  );
}

export function isIgnoredPath(moduleName, relPath, isDirectory = false) {
  const norm = toPosix(relPath).replace(/^\/+/, "").replace(/\/+$/, "");
  if (!norm) return false;
  const sources = MODULE_MAP[moduleName]?.sources;
  if (sources) {
    return isDirectory ? !sources.some((file) => file.startsWith(`${norm}/`)) : !sources.includes(norm);
  }
  const segments = norm.split("/");

  if (IGNORED_ROOT_DIRS.has(segments[0])) return true;
  if ((RETIRED_ALPHA_MODULES.includes(moduleName) || moduleName === "codex-bridge") && segments[0] === "bin") {
    return true;
  }

  for (const seg of segments) {
    if (IGNORED_DIR_SEGMENTS.has(seg)) return true;
  }

  for (const prefix of IGNORED_REL_PREFIXES) {
    if (norm === prefix || norm.startsWith(`${prefix}/`)) return true;
  }

  if (!isDirectory) {
    const base = segments[segments.length - 1];
    if (IGNORED_BASENAMES.has(base)) return true;
    if (base.startsWith(".env.") && !base.endsWith(".example")) return true;
    for (const ext of IGNORED_EXTENSIONS) {
      if (base.endsWith(ext)) return true;
    }
  }

  return false;
}

export function isProtectedIdentityFile(moduleName, relPath) {
  const list = PROTECTED_IDENTITY_FILES[moduleName];
  if (!list) return false;
  return list.includes(toPosix(relPath));
}

export function isVendorPathPackageFile(moduleName, relPath) {
  return VENDOR_PATH_PACKAGE_MODULES.has(moduleName) && toPosix(relPath) === "package.json";
}

// ---------------------------------------------------------------------------
// Hashing, git helpers & filesystem utilities
// ---------------------------------------------------------------------------

export function sha256Buffer(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export function computeGitBlobSha1(buf) {
  const header = Buffer.from(`blob ${buf.length}\0`, "utf8");
  return crypto.createHash("sha1").update(header).update(buf).digest("hex");
}

function isBinaryBuffer(buf) {
  const checkLen = Math.min(buf.length, 8192);
  for (let i = 0; i < checkLen; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function tryGit(repoRoot, args, options = {}) {
  try {
    const res = spawnSync("git", args, {
      cwd: repoRoot,
      encoding: options.encoding ?? "utf8",
      input: options.input,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe"],
    });
    return res;
  } catch (err) {
    return { status: 1, stdout: "", stderr: String(err), error: err };
  }
}

function isGitRepo(repoRoot) {
  const res = tryGit(repoRoot, ["rev-parse", "--is-inside-work-tree"]);
  return res.status === 0 && String(res.stdout).trim() === "true";
}

function getHeadCommit(repoRoot) {
  const res = tryGit(repoRoot, ["rev-parse", "HEAD"]);
  if (res.status !== 0) return null;
  const sha = String(res.stdout).trim();
  return /^[0-9a-f]{40,64}$/i.test(sha) ? sha : null;
}

/**
 * Batch-hash files with `git hash-object -w --stdin-paths` so exact base blobs are persisted
 * into `.git/objects` for immediate 3-way merges even before committing.
 * Falls back to in-memory git blob SHA-1 if not inside a git repo.
 */
function hashObjectsForFiles(repoRoot, filePaths) {
  const map = new Map();
  if (filePaths.length === 0) return map;

  if (isGitRepo(repoRoot)) {
    const input = `${filePaths.join("\n")}\n`;
    const res = tryGit(repoRoot, ["hash-object", "-w", "--stdin-paths"], { input });
    if (res.status === 0) {
      const shas = String(res.stdout)
        .trim()
        .split(/\r?\n/)
        .filter(Boolean);
      if (shas.length === filePaths.length) {
        for (let i = 0; i < filePaths.length; i += 1) {
          map.set(filePaths[i], shas[i]);
        }
        return map;
      }
    }
  }

  for (const fp of filePaths) {
    map.set(fp, computeGitBlobSha1(fs.readFileSync(fp)));
  }
  return map;
}

function hashObjectBuffer(repoRoot, buf) {
  if (isGitRepo(repoRoot)) {
    const res = tryGit(repoRoot, ["hash-object", "-w", "--stdin"], {
      encoding: null,
      input: buf,
    });
    if (res.status === 0) {
      const sha = Buffer.from(res.stdout).toString("utf8").trim();
      if (sha) return sha;
    }
  }
  return computeGitBlobSha1(buf);
}

function resolveBaseContent(repoRoot, manifest, moduleName, relPath, manifestEntry) {
  // 1. Exact git blob object stored in manifest
  if (manifestEntry?.base_git_blob && isGitRepo(repoRoot)) {
    const res = tryGit(repoRoot, ["cat-file", "blob", manifestEntry.base_git_blob], {
      encoding: null,
    });
    if (res.status === 0) {
      return { content: Buffer.from(res.stdout), source: "git-blob" };
    }
  }

  // 2. Fallback to `base_commit:<stableDir>/<relPath>` via `git show`
  if (manifest?.base_commit && isGitRepo(repoRoot)) {
    const stableRel = `${MODULE_MAP[moduleName].stable}/${toPosix(relPath)}`;
    const res = tryGit(repoRoot, ["show", `${manifest.base_commit}:${stableRel}`], {
      encoding: null,
    });
    if (res.status === 0) {
      return { content: Buffer.from(res.stdout), source: "base-commit" };
    }
  }

  return { content: null, source: "missing" };
}

function walkModuleFiles(dir, moduleName, rootDir = dir, results = []) {
  if (!fs.existsSync(dir)) return results;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    const rel = toPosix(path.relative(rootDir, full));
    if (entry.isSymbolicLink()) {
      // Skip symlinks (e.g., local Vendor links) to avoid pulling external trees into sync
      continue;
    }
    if (entry.isDirectory()) {
      if (isIgnoredPath(moduleName, rel, true)) continue;
      walkModuleFiles(full, moduleName, rootDir, results);
    } else if (entry.isFile()) {
      if (isIgnoredPath(moduleName, rel, false)) continue;
      results.push(rel);
    }
  }
  return results;
}

function removeEmptyParentDirs(startDir, stopDir) {
  let cur = path.resolve(startDir);
  const boundary = path.resolve(stopDir);
  while (cur !== boundary && cur.startsWith(`${boundary}${path.sep}`)) {
    try {
      const items = fs.readdirSync(cur);
      if (items.length > 0) break;
      fs.rmdirSync(cur);
      cur = path.dirname(cur);
    } catch {
      break;
    }
  }
}

function copyFilePreservingMode(srcPath, dstPath) {
  fs.mkdirSync(path.dirname(dstPath), { recursive: true });
  fs.copyFileSync(srcPath, dstPath);
  const mode = fs.statSync(srcPath).mode & 0o777;
  fs.chmodSync(dstPath, mode);
}

function writeBufferPreservingMode(dstPath, buf, modeSourcePath = null) {
  fs.mkdirSync(path.dirname(dstPath), { recursive: true });
  let mode = null;
  if (modeSourcePath && fs.existsSync(modeSourcePath)) {
    mode = fs.statSync(modeSourcePath).mode & 0o777;
  } else if (fs.existsSync(dstPath)) {
    mode = fs.statSync(dstPath).mode & 0o777;
  }
  fs.writeFileSync(dstPath, buf);
  if (mode !== null) {
    fs.chmodSync(dstPath, mode);
  }
}

// ---------------------------------------------------------------------------
// Manifest read / write
// ---------------------------------------------------------------------------

export function readManifest(repoRoot) {
  const full = path.join(repoRoot, MANIFEST_REL_PATH);
  if (!fs.existsSync(full)) return null;
  const raw = fs.readFileSync(full, "utf8");
  return JSON.parse(raw);
}

export function createEmptyManifest(baseCommit = null) {
  return {
    schema_version: MANIFEST_SCHEMA_VERSION,
    base_commit: baseCommit,
    updated_at: new Date().toISOString(),
    modules: {},
  };
}

export function writeManifest(repoRoot, manifest) {
  const full = path.join(repoRoot, MANIFEST_REL_PATH);
  fs.mkdirSync(path.dirname(full), { recursive: true });

  // Deterministic sorted output for clean git diffs
  const sortedModules = {};
  for (const modName of MODULE_NAMES) {
    const modEntry = manifest.modules?.[modName];
    if (!modEntry) continue;
    const sortedFiles = {};
    for (const rel of Object.keys(modEntry.files ?? {}).sort()) {
      sortedFiles[rel] = modEntry.files[rel];
    }
    sortedModules[modName] = {
      stable: MODULE_MAP[modName].stable,
      alpha: MODULE_MAP[modName].alpha,
      files: sortedFiles,
    };
  }

  const normalized = {
    schema_version: MANIFEST_SCHEMA_VERSION,
    base_commit: manifest.base_commit ?? null,
    updated_at: new Date().toISOString(),
    modules: sortedModules,
  };
  fs.writeFileSync(full, `${JSON.stringify(normalized, null, 2)}\n`, "utf8");
  return normalized;
}

// ---------------------------------------------------------------------------
// Smart Alpha Identity Overlay Applicator & Parsers
// ---------------------------------------------------------------------------

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function replaceTsConstString(content, name, value, fileLabel) {
  const re = new RegExp(
    `(^\\s*(?:export\\s+)?const\\s+${escapeRegExp(name)}\\b[^=]*=\\s*)(["'])([^"']*)\\2`,
    "m",
  );
  if (!re.test(content)) {
    throw new Error(`Expected TypeScript constant '${name}' not found in ${fileLabel}`);
  }
  return content.replace(re, (_, prefix) => `${prefix}"${value}"`);
}

function readTsConstString(content, name) {
  const re = new RegExp(
    `^\\s*(?:export\\s+)?const\\s+${escapeRegExp(name)}\\b[^=]*=\\s*(["'])([^"']*)\\1`,
    "m",
  );
  const m = re.exec(content);
  return m ? m[2] : null;
}

function replacePyConstString(content, name, value, fileLabel) {
  const re = new RegExp(
    `(^\\s*${escapeRegExp(name)}(?:\\s*:\\s*[^=]+)?\\s*=\\s*)(["'])([^"']*)\\2`,
    "m",
  );
  if (!re.test(content)) {
    throw new Error(`Expected Python constant '${name}' not found in ${fileLabel}`);
  }
  return content.replace(re, (_, prefix) => `${prefix}"${value}"`);
}

function readPyConstString(content, name) {
  const re = new RegExp(
    `^\\s*${escapeRegExp(name)}(?:\\s*:\\s*[^=]+)?\\s*=\\s*(["'])([^"']*)\\1`,
    "m",
  );
  const m = re.exec(content);
  return m ? m[2] : null;
}

function replaceGoConstString(content, name, value, fileLabel) {
  const re = new RegExp(
    `(^\\s*(?:const\\s+)?${escapeRegExp(name)}(?:\\s+string)?\\s*=\\s*)"([^"]*)"`,
    "m",
  );
  if (!re.test(content)) {
    throw new Error(`Expected Go constant '${name}' not found in ${fileLabel}`);
  }
  return content.replace(re, (_, prefix) => `${prefix}"${value}"`);
}

function readGoConstString(content, name) {
  const re = new RegExp(
    `^\\s*(?:const\\s+)?${escapeRegExp(name)}(?:\\s+string)?\\s*=\\s*"([^"]*)"`,
    "m",
  );
  const m = re.exec(content);
  return m ? m[1] : null;
}

function upsertKeyValueLine(content, key, value, separator) {
  const re = new RegExp(`^(\\s*${escapeRegExp(key)}\\s*=).*$`, "m");
  if (re.test(content)) {
    return content.replace(re, () => `${key}${separator}${value}`);
  }
  const suffix = content.length > 0 && !content.endsWith("\n") ? "\n" : "";
  return `${content}${suffix}${key}${separator}${value}\n`;
}

function parseKeyValueMap(content, commentPrefixes) {
  const map = new Map();
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (commentPrefixes.some((p) => trimmed.startsWith(p))) continue;
    const eqIdx = rawLine.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = rawLine.slice(0, eqIdx).trim();
    const val = rawLine.slice(eqIdx + 1).trim();
    map.set(key, val);
  }
  return map;
}

/**
 * Both Stable (`connector-v3`, `web-v3`) and Alpha (`alpha/connector-alpha`, `alpha/web-alpha`)
 * use channel-local submodule paths (`file:../vendor/aap/<pkg-dir>`). Normalize any legacy
 * `file:../../vendor/aap/` references to `file:../vendor/aap/`.
 */
export function rewriteVendorPathsToAlpha(content) {
  return content.replaceAll("file:../../vendor/aap/", "file:../vendor/aap/");
}

export function rewriteVendorPathsToStable(content) {
  return content.replaceAll("file:../../vendor/aap/", "file:../vendor/aap/");
}

export function parseGitmodules(content) {
  const entries = [];
  let current = null;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;
    const sectionMatch = /^\[submodule\s+"([^"]+)"\]$/i.exec(line);
    if (sectionMatch) {
      current = { name: sectionMatch[1], path: null, url: null };
      entries.push(current);
      continue;
    }
    if (!current) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().toLowerCase();
    const val = line.slice(eq + 1).trim();
    if (key === "path") current.path = toPosix(val).replace(/\/+$/u, "");
    if (key === "url") current.url = val;
  }
  return entries;
}

function readSubmoduleGitlinkSha(repoRoot, relPath) {
  if (isGitRepo(repoRoot)) {
    const staged = tryGit(repoRoot, ["ls-files", "--stage", "--", relPath]);
    if (staged.status === 0) {
      for (const line of String(staged.stdout).trim().split(/\r?\n/)) {
        const m = /^160000\s+([0-9a-f]{40,64})\s+\d+\t(.+)$/u.exec(line);
        if (m && toPosix(m[2]) === relPath) return m[1];
      }
    }
  }
  const subDir = path.join(repoRoot, ...relPath.split("/"));
  if (fs.existsSync(subDir)) {
    const head = tryGit(subDir, ["rev-parse", "HEAD"]);
    if (head.status === 0) {
      const sha = String(head.stdout).trim();
      if (/^[0-9a-f]{40,64}$/iu.test(sha)) return sha;
    }
  }
  return null;
}

function validateAapDependencyManifest(rel, content, { requireAdapters }, errors) {
  if (content.includes("file:../../vendor/aap/")) {
    errors.push(
      `${rel}: legacy cross-channel path "file:../../vendor/aap/" is forbidden (must use channel-local "file:../vendor/aap/<pkg-dir>")`,
    );
  }
  let pkg;
  try {
    pkg = JSON.parse(content);
  } catch (err) {
    errors.push(`${rel}: invalid JSON (${err.message})`);
    return;
  }

  const checkMap = (map, sectionName) => {
    if (!map || typeof map !== "object") return;
    for (const [depName, spec] of Object.entries(map)) {
      if (typeof spec !== "string") continue;
      if (spec.includes("vendor/aap/") && spec.includes(".tgz")) {
        errors.push(
          `${rel}: ${sectionName}.${depName} still references legacy tarball "${spec}" (must use submodule directory "file:../vendor/aap/<pkg-dir>")`,
        );
      }
      if (depName === "@anywhere-labs/aap" && spec !== "file:../vendor/aap/packages/aap-ts") {
        errors.push(
          `${rel}: ${sectionName}["@anywhere-labs/aap"] must be "file:../vendor/aap/packages/aap-ts", found ${JSON.stringify(spec)}`,
        );
      }
      if (depName.startsWith("@anywhere-labs/aap-adapter-")) {
        const expectedSuffix = depName.slice("@anywhere-labs/aap-adapter-".length);
        const expected = `file:../vendor/aap/adapters/${expectedSuffix}`;
        if (spec !== expected) {
          errors.push(
            `${rel}: ${sectionName}[${JSON.stringify(depName)}] must be ${JSON.stringify(expected)}, found ${JSON.stringify(spec)}`,
          );
        }
      }
    }
  };

  checkMap(pkg.dependencies, "dependencies");
  checkMap(pkg.resolutions, "resolutions");

  if (!pkg.dependencies?.["@anywhere-labs/aap"]) {
    errors.push(`${rel}: missing required dependency "@anywhere-labs/aap": "file:../vendor/aap/packages/aap-ts"`);
  }
  if (requireAdapters && pkg.resolutions && pkg.resolutions["@anywhere-labs/aap"] !== "file:../vendor/aap/packages/aap-ts") {
    errors.push(
      `${rel}: resolutions["@anywhere-labs/aap"] must be "file:../vendor/aap/packages/aap-ts", found ${JSON.stringify(pkg.resolutions["@anywhere-labs/aap"])}`,
    );
  }
}

/**
 * Transform an individual identity file's content from Stable -> Alpha deterministically.
 */
export function transformIdentityContent(moduleName, relPath, content) {
  const norm = toPosix(relPath);
  const label = `${MODULE_MAP[moduleName].alpha}/${norm}`;

  if (moduleName === "connector") {
    if (norm === "src/common/channel.ts") {
      return replaceTsConstString(content, "DEFAULT_APP_CHANNEL", "alpha", label);
    }
    if (norm === "package.json") {
      return rewriteVendorPathsToAlpha(content);
    }
  }

  if (moduleName === "server") {
    if (norm === "aa_control/core/channel.py") {
      return replacePyConstString(content, "DEFAULT_SERVER_CHANNEL", "alpha", label);
    }
  }

  if (moduleName === "web") {
    if (norm === "lib/channel.ts") {
      let out = replaceTsConstString(content, "DEFAULT_WEB_CHANNEL", "alpha", label);
      out = replaceTsConstString(
        out,
        "DEFAULT_CLOUD_SERVER_URL",
        "https://alpha.agents-anywhere.com/api/control",
        label,
      );
      out = replaceTsConstString(
        out,
        "DEFAULT_DESKTOP_DEEP_LINK_SCHEME",
        "dev.agentsanywhere.desktop.v3.alpha",
        label,
      );
      return out;
    }
    if (norm === "package.json") {
      return rewriteVendorPathsToAlpha(content);
    }
  }

  if (moduleName === "desktop") {
    if (norm === "src/main/channel.ts") {
      return replaceTsConstString(content, "DEFAULT_DESKTOP_CHANNEL", "alpha", label);
    }
    if (norm === "package.json") {
      const pkg = JSON.parse(content);
      pkg.productName = "Agents Anywhere Alpha";
      pkg.build = pkg.build && typeof pkg.build === "object" ? pkg.build : {};
      pkg.build.appId = "dev.agentsanywhere.desktop.v3.alpha";
      pkg.build.productName = "Agents Anywhere Alpha";
      pkg.build.artifactName = "AgentsAnywhereAlpha-${version}-${os}-${arch}.${ext}";
      if (!Array.isArray(pkg.build.protocols) || pkg.build.protocols.length === 0) {
        pkg.build.protocols = [{}];
      }
      pkg.build.protocols[0] = {
        name: "Agents Anywhere Alpha",
        schemes: ["dev.agentsanywhere.desktop.v3.alpha"],
      };
      pkg.build.linux = pkg.build.linux && typeof pkg.build.linux === "object" ? pkg.build.linux : {};
      pkg.build.linux.executableName = "agents-anywhere-alpha";
      pkg.build.publish = [
        {
          provider: "generic",
          url: "https://alpha.agents-anywhere.com/api/download/v3/update",
          channel: "alpha",
        },
      ];
      return `${JSON.stringify(pkg, null, 2)}\n`;
    }
    if (norm === "config.json") {
      const cfg = JSON.parse(content);
      cfg.defaultControlUrl = "https://alpha.agents-anywhere.com/api/control";
      cfg.updates = cfg.updates && typeof cfg.updates === "object" ? cfg.updates : {};
      cfg.updates.feedUrl = "https://alpha.agents-anywhere.com/api/download/v3/update";
      cfg.updates.prereleaseFeedUrl = "https://alpha.agents-anywhere.com/api/download/v3/update/alpha";
      cfg.updates.downloadUrls = {
        ...(cfg.updates.downloadUrls && typeof cfg.updates.downloadUrls === "object"
          ? cfg.updates.downloadUrls
          : {}),
        darwin: "https://alpha.agents-anywhere.com/api/download/v3/mac/alpha?from=update",
        win32: "https://alpha.agents-anywhere.com/api/download/v3/windows/alpha?from=update",
        linux: "https://alpha.agents-anywhere.com/api/download/v3/linux/alpha?from=update",
      };
      return `${JSON.stringify(cfg, null, 2)}\n`;
    }
  }

  if (moduleName === "ios" && norm === "Config/Channel.xcconfig") {
    let out = content;
    for (const [k, v] of Object.entries(ALPHA_IOS_XCCONFIG)) {
      out = upsertKeyValueLine(out, k, v, " = ");
    }
    return out;
  }

  if (moduleName === "android" && norm === "channel.properties") {
    let out = content;
    for (const [k, v] of Object.entries(ALPHA_ANDROID_PROPERTIES)) {
      out = upsertKeyValueLine(out, k, v, "=");
    }
    return out;
  }

  if (moduleName === "orches" && norm === "internal/config/channel.go") {
    return replaceGoConstString(content, "DefaultChannel", "alpha", label);
  }

  return content;
}

/**
 * Apply deterministic Alpha identity overlays to existing files in `alpha/` for the selected modules.
 */
export function applyIdentityOverlays(repoRoot, modules = MODULE_NAMES) {
  const updated = [];
  for (const modName of modules) {
    const alphaDir = path.join(repoRoot, MODULE_MAP[modName].alpha);
    if (!fs.existsSync(alphaDir)) continue;
    for (const relPath of PROTECTED_IDENTITY_FILES[modName]) {
      const fullPath = path.join(alphaDir, relPath);
      if (!fs.existsSync(fullPath)) continue;
      const before = fs.readFileSync(fullPath, "utf8");
      const after = transformIdentityContent(modName, relPath, before);
      if (after !== before) {
        fs.writeFileSync(fullPath, after, "utf8");
        updated.push(`${MODULE_MAP[modName].alpha}/${relPath}`);
      }
    }
  }
  return updated;
}

// ---------------------------------------------------------------------------
// 3-Way Merge Engine (git merge-file)
// ---------------------------------------------------------------------------

/**
 * Perform a 3-way merge using `git merge-file -L <oursLabel> -L base -L <theirsLabel>`.
 * Returns `{ status: "clean" | "conflict" | "binary-conflict", mergedBuffer }`.
 */
export function runThreeWayMerge({ oursBuf, baseBuf, theirsBuf, oursLabel, theirsLabel }) {
  if (
    isBinaryBuffer(oursBuf) ||
    isBinaryBuffer(theirsBuf) ||
    (baseBuf !== null && isBinaryBuffer(baseBuf))
  ) {
    return { status: "binary-conflict", mergedBuffer: null };
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-alpha-sync-merge-"));
  try {
    const oursPath = path.join(tmpDir, "ours");
    const basePath = path.join(tmpDir, "base");
    const theirsPath = path.join(tmpDir, "theirs");

    fs.writeFileSync(oursPath, oursBuf);
    fs.writeFileSync(basePath, baseBuf ?? Buffer.alloc(0));
    fs.writeFileSync(theirsPath, theirsBuf);

    const res = spawnSync(
      "git",
      ["merge-file", "-L", oursLabel, "-L", "base", "-L", theirsLabel, oursPath, basePath, theirsPath],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );

    if (res.error) {
      throw res.error;
    }

    const mergedBuffer = fs.readFileSync(oursPath);
    if (res.status === 0) {
      return { status: "clean", mergedBuffer };
    }
    if (typeof res.status === "number" && res.status > 0 && res.status < 128) {
      return { status: "conflict", mergedBuffer, conflictCount: res.status };
    }
    return {
      status: "binary-conflict",
      mergedBuffer: null,
      error: (res.stderr || res.stdout || "git merge-file failed").trim(),
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Core Operations: bootstrap, status, diff, promote, pull, check
// ---------------------------------------------------------------------------

function resolveModuleList(moduleOption) {
  if (!moduleOption || moduleOption.length === 0) return [...MODULE_NAMES];
  const raw = Array.isArray(moduleOption) ? moduleOption : [moduleOption];
  const out = [];
  for (const item of raw) {
    for (const part of String(item).split(",")) {
      const name = part.trim();
      if (!name) continue;
      if (RETIRED_ALPHA_MODULES.includes(name)) {
        throw new Error(
          `Module "${name}" has been retired from alpha/ (${RETIRED_ALPHA_MODULE_MAP[name].alpha}) and is no longer synced. Active modules: ${MODULE_NAMES.join(", ")}`,
        );
      }
      if (!MODULE_MAP[name]) {
        throw new Error(`Unknown module "${name}". Valid modules: ${MODULE_NAMES.join(", ")}`);
      }
      if (!out.includes(name)) out.push(name);
    }
  }
  return out;
}

function bundleConnectorUsesBundledNode(content) {
  return content.includes("resolveBundledNodePlan") || content.includes("node-darwin-");
}

function desktopPackageIncludesNodeDarwinX64ArchFile(pkg) {
  const raw = pkg?.build?.mac?.x64ArchFiles;
  if (typeof raw === "string") return raw.includes("node-darwin-");
  if (Array.isArray(raw)) return raw.some((entry) => typeof entry === "string" && entry.includes("node-darwin-"));
  return false;
}

function normalizeFileFilter(fileFilter, modules) {
  if (!fileFilter) return null;
  const norm = toPosix(fileFilter).replace(/^\.\//, "");

  // Check if repo-relative matching a module's stable or alpha prefix
  for (const modName of MODULE_NAMES) {
    const { stable, alpha } = MODULE_MAP[modName];
    if (norm.startsWith(`${alpha}/`)) {
      return { moduleName: modName, relPath: norm.slice(alpha.length + 1) };
    }
    if (norm.startsWith(`${stable}/`)) {
      return { moduleName: modName, relPath: norm.slice(stable.length + 1) };
    }
  }

  // Otherwise module-relative path (matches across selected modules)
  if (modules.length === 1) {
    return { moduleName: modules[0], relPath: norm };
  }
  return { moduleName: null, relPath: norm };
}

export function bootstrapAlpha({ repoRoot = DEFAULT_REPO_ROOT, modules = MODULE_NAMES, force = false } = {}) {
  const targetModules = resolveModuleList(modules);
  const existingManifest = readManifest(repoRoot);
  const headCommit = getHeadCommit(repoRoot);
  const manifest = existingManifest ?? createEmptyManifest(headCommit);
  if (headCommit) manifest.base_commit = headCommit;

  const copiedByModule = {};
  const stableFilesToHash = [];

  for (const modName of targetModules) {
    const stableDir = path.join(repoRoot, MODULE_MAP[modName].stable);
    const alphaDir = path.join(repoRoot, MODULE_MAP[modName].alpha);

    if (!fs.existsSync(stableDir)) continue;

    if (fs.existsSync(alphaDir)) {
      const existingAlphaFiles = walkModuleFiles(alphaDir, modName);
      if (existingAlphaFiles.length > 0 && !force) {
        throw new Error(
          `Alpha directory ${MODULE_MAP[modName].alpha} already has ${existingAlphaFiles.length} file(s). ` +
            `Pass --force to re-bootstrap or use 'pull' for incremental 3-way sync.`,
        );
      }
      if (force) {
        // Remove previously synced non-ignored files while preserving ignored local caches (node_modules, .venv, etc.)
        for (const rel of existingAlphaFiles) {
          const full = path.join(alphaDir, rel);
          fs.rmSync(full, { force: true });
          removeEmptyParentDirs(path.dirname(full), alphaDir);
        }
      }
    }

    fs.mkdirSync(alphaDir, { recursive: true });
    const stableFiles = walkModuleFiles(stableDir, modName);
    copiedByModule[modName] = stableFiles.length;

    const moduleManifestFiles = {};
    for (const rel of stableFiles) {
      const srcPath = path.join(stableDir, rel);
      const dstPath = path.join(alphaDir, rel);
      copyFilePreservingMode(srcPath, dstPath);

      if (!isProtectedIdentityFile(modName, rel) || isVendorPathPackageFile(modName, rel)) {
        stableFilesToHash.push({ modName, rel, srcPath });
        moduleManifestFiles[rel] = { sha256: null, base_git_blob: null };
      }
    }

    manifest.modules[modName] = {
      stable: MODULE_MAP[modName].stable,
      alpha: MODULE_MAP[modName].alpha,
      files: moduleManifestFiles,
    };
  }

  // Batch compute git blob hashes + sha256 from Stable source files (exact pre-overlay base!)
  const blobMap = hashObjectsForFiles(
    repoRoot,
    stableFilesToHash.map((item) => item.srcPath),
  );
  for (const { modName, rel, srcPath } of stableFilesToHash) {
    const buf = fs.readFileSync(srcPath);
    manifest.modules[modName].files[rel] = {
      sha256: sha256Buffer(buf),
      base_git_blob: blobMap.get(srcPath) ?? computeGitBlobSha1(buf),
    };
  }

  const identityUpdated = applyIdentityOverlays(repoRoot, targetModules);
  const writtenManifest = writeManifest(repoRoot, manifest);

  return {
    modules: targetModules,
    copiedByModule,
    identityUpdated,
    manifest: writtenManifest,
  };
}

export function computeStatus({ repoRoot = DEFAULT_REPO_ROOT, modules = MODULE_NAMES, file = null } = {}) {
  const targetModules = resolveModuleList(modules);
  const filter = normalizeFileFilter(file, targetModules);
  const manifest = readManifest(repoRoot);

  const entries = [];
  const counts = {
    unchanged: 0,
    "alpha-only": 0,
    "stable-only": 0,
    "both-modified": 0,
  };

  for (const modName of targetModules) {
    if (filter?.moduleName && filter.moduleName !== modName) continue;

    const stableDir = path.join(repoRoot, MODULE_MAP[modName].stable);
    const alphaDir = path.join(repoRoot, MODULE_MAP[modName].alpha);
    const modManifestFiles = manifest?.modules?.[modName]?.files ?? {};

    const allRels = new Set();
    for (const rel of walkModuleFiles(stableDir, modName)) allRels.add(rel);
    for (const rel of walkModuleFiles(alphaDir, modName)) allRels.add(rel);
    // Manifest entries for deleted files must respect the same scope as the directory walk.
    const sources = MODULE_MAP[modName].sources;
    for (const rel of Object.keys(modManifestFiles)) {
      if (!sources || sources.includes(rel)) allRels.add(rel);
    }

    const sortedRels = [...allRels].sort();
    for (const rel of sortedRels) {
      if (isProtectedIdentityFile(modName, rel)) continue;
      if (filter && filter.relPath !== rel) continue;

      const stablePath = path.join(stableDir, rel);
      const alphaPath = path.join(alphaDir, rel);

      const sBuf = fs.existsSync(stablePath) ? fs.readFileSync(stablePath) : null;
      const aBuf = fs.existsSync(alphaPath) ? fs.readFileSync(alphaPath) : null;

      const sHash = sBuf ? sha256Buffer(sBuf) : null;
      const aHash = aBuf ? sha256Buffer(aBuf) : null;
      const bHash = modManifestFiles[rel]?.sha256 ?? null;

      let state;
      let detail;

      if (sHash === aHash) {
        state = "unchanged";
        detail = sBuf === null ? "both-absent" : "identical";
      } else if (bHash !== null) {
        const stableChanged = sHash !== bHash;
        const alphaChanged = aHash !== bHash;
        if (!stableChanged && alphaChanged) {
          state = "alpha-only";
          detail = aBuf === null ? "deleted" : "modified";
        } else if (stableChanged && !alphaChanged) {
          state = "stable-only";
          detail = sBuf === null ? "deleted" : "modified";
        } else {
          state = "both-modified";
          if (sBuf === null && aBuf !== null) detail = "deleted-in-stable-modified-in-alpha";
          else if (sBuf !== null && aBuf === null) detail = "modified-in-stable-deleted-in-alpha";
          else detail = "modified-both";
        }
      } else {
        if (sBuf === null && aBuf !== null) {
          state = "alpha-only";
          detail = "added";
        } else if (sBuf !== null && aBuf === null) {
          state = "stable-only";
          detail = "added";
        } else {
          state = "both-modified";
          detail = "added-both";
        }
      }

      counts[state] += 1;
      entries.push({
        module: modName,
        relPath: rel,
        stablePath: `${MODULE_MAP[modName].stable}/${rel}`,
        alphaPath: `${MODULE_MAP[modName].alpha}/${rel}`,
        state,
        detail,
      });
    }
  }

  return {
    manifestPresent: Boolean(manifest),
    baseCommit: manifest?.base_commit ?? null,
    counts,
    entries,
  };
}

export function computeDiff({ repoRoot = DEFAULT_REPO_ROOT, modules = MODULE_NAMES, file = null, color = false } = {}) {
  const status = computeStatus({ repoRoot, modules, file });
  const chunks = [];

  for (const entry of status.entries) {
    if (entry.state === "unchanged") continue;
    const stableAbs = path.join(repoRoot, entry.stablePath);
    const alphaAbs = path.join(repoRoot, entry.alphaPath);
    const left = fs.existsSync(stableAbs) ? entry.stablePath : "/dev/null";
    const right = fs.existsSync(alphaAbs) ? entry.alphaPath : "/dev/null";

    const args = ["diff", "--no-index", color ? "--color=always" : "--color=never", "--", left, right];
    const res = tryGit(repoRoot, args);
    // git diff --no-index returns 1 when files differ and 0 when identical
    if (res.stdout) {
      chunks.push(String(res.stdout));
    }
  }

  return chunks.join("\n");
}

function syncDirection({
  direction, // "promote" (alpha -> stable) | "pull" (stable -> alpha)
  repoRoot = DEFAULT_REPO_ROOT,
  modules = MODULE_NAMES,
  file = null,
  dryRun = false,
  allowDelete = false,
  allowDeps = false,
}) {
  const targetModules = resolveModuleList(modules);
  const filter = normalizeFileFilter(file, targetModules);
  const headCommit = getHeadCommit(repoRoot);
  const manifest = readManifest(repoRoot) ?? createEmptyManifest(headCommit);

  const result = {
    direction,
    dryRun,
    fastForwarded: [],
    mergedClean: [],
    deleted: [],
    skippedDeletes: [],
    skippedProtected: [],
    skippedOtherSideOnly: [],
    conflicts: [],
  };

  // Handle protected files explicitly (and optional `--allow-deps` for connector/web package.json)
  for (const modName of targetModules) {
    if (filter?.moduleName && filter.moduleName !== modName) continue;

    for (const protRel of PROTECTED_IDENTITY_FILES[modName]) {
      const explicitlyTargeted = Boolean(filter && filter.relPath === protRel);
      const isVendorPkg = isVendorPathPackageFile(modName, protRel);

      if (!explicitlyTargeted && !(allowDeps && isVendorPkg)) {
        // If connector/web package.json has non-vendor-path diff, record a helpful hint without modifying it
        if (isVendorPkg && !allowDeps) {
          const sFull = path.join(repoRoot, MODULE_MAP[modName].stable, protRel);
          const aFull = path.join(repoRoot, MODULE_MAP[modName].alpha, protRel);
          if (fs.existsSync(sFull) && fs.existsSync(aFull)) {
            const sNorm = fs.readFileSync(sFull, "utf8");
            const aNorm = rewriteVendorPathsToStable(fs.readFileSync(aFull, "utf8"));
            if (sNorm !== aNorm) {
              result.skippedProtected.push({
                module: modName,
                relPath: protRel,
                reason: "protected-deps-hint",
                message: `Skipped ${MODULE_MAP[modName].alpha}/${protRel} (pass --allow-deps to safely sync dependency changes while preserving channel-local vendor/aap submodule paths).`,
              });
            }
          }
        }
        // If desktop/scripts/bundle-connector.mjs uses bundled standard Node while protected
        // desktop-v3/package.json still lacks `node-darwin-*` in build.mac.x64ArchFiles, surface
        // an explicit promote hint so maintainers remember to update the protected file manually.
        if (direction === "promote" && modName === "desktop" && protRel === "package.json") {
          const aBundle = path.join(repoRoot, MODULE_MAP.desktop.alpha, "scripts", "bundle-connector.mjs");
          const sPkgPath = path.join(repoRoot, MODULE_MAP.desktop.stable, "package.json");
          if (fs.existsSync(aBundle) && fs.existsSync(sPkgPath)) {
            try {
              const usesBundledNode = bundleConnectorUsesBundledNode(fs.readFileSync(aBundle, "utf8"));
              const sPkg = JSON.parse(fs.readFileSync(sPkgPath, "utf8"));
              if (usesBundledNode && !desktopPackageIncludesNodeDarwinX64ArchFile(sPkg)) {
                result.skippedProtected.push({
                  module: modName,
                  relPath: protRel,
                  reason: "protected-packaging-drift",
                  message:
                    `Protected ${MODULE_MAP.desktop.stable}/${protRel} was not overwritten, but ${MODULE_MAP.desktop.alpha}/scripts/bundle-connector.mjs stages bundled standard Node (node-darwin-*). ` +
                    `Update ${MODULE_MAP.desktop.stable}/${protRel} build.mac.x64ArchFiles to include connector/bin/node-darwin-* when promoting Desktop bundled Node.`,
                });
              }
            } catch {
              // JSON parse failures are reported by checkIdentities.
            }
          }
        }
        continue;
      }

      if (!isVendorPkg || !allowDeps) {
        result.skippedProtected.push({
          module: modName,
          relPath: protRel,
          reason: isVendorPkg ? "protected-deps-hint" : "protected-identity",
          message: isVendorPkg
            ? `Refused to overwrite protected ${protRel} without --allow-deps.`
            : `Refused to overwrite protected Alpha identity file: ${modName}/${protRel}.`,
        });
        // If desktop/scripts/bundle-connector.mjs uses bundled standard Node while protected
        // desktop-v3/package.json still lacks `node-darwin-*` in build.mac.x64ArchFiles, surface
        // an explicit promote hint so maintainers remember to update the protected file manually.
        if (direction === "promote" && modName === "desktop" && protRel === "package.json") {
          const aBundle = path.join(repoRoot, MODULE_MAP.desktop.alpha, "scripts", "bundle-connector.mjs");
          const sPkgPath = path.join(repoRoot, MODULE_MAP.desktop.stable, "package.json");
          if (fs.existsSync(aBundle) && fs.existsSync(sPkgPath)) {
            try {
              const usesBundledNode = bundleConnectorUsesBundledNode(fs.readFileSync(aBundle, "utf8"));
              const sPkg = JSON.parse(fs.readFileSync(sPkgPath, "utf8"));
              if (usesBundledNode && !desktopPackageIncludesNodeDarwinX64ArchFile(sPkg)) {
                result.skippedProtected.push({
                  module: modName,
                  relPath: protRel,
                  reason: "protected-packaging-drift",
                  message:
                    `Protected ${MODULE_MAP.desktop.stable}/${protRel} was not overwritten, but ${MODULE_MAP.desktop.alpha}/scripts/bundle-connector.mjs stages bundled standard Node (node-darwin-*). ` +
                    `Update ${MODULE_MAP.desktop.stable}/${protRel} build.mac.x64ArchFiles to include connector/bin/node-darwin-* when promoting Desktop bundled Node.`,
                });
              }
            } catch {
              // JSON parse failures are reported by checkIdentities.
            }
          }
        }
        continue;
      }

      // `--allow-deps` safe normalized 3-way sync for connector/package.json or web/package.json
      const sFull = path.join(repoRoot, MODULE_MAP[modName].stable, protRel);
      const aFull = path.join(repoRoot, MODULE_MAP[modName].alpha, protRel);
      if (!fs.existsSync(sFull) || !fs.existsSync(aFull)) continue;

      const sNormBuf = Buffer.from(fs.readFileSync(sFull, "utf8"), "utf8");
      const aNormBuf = Buffer.from(rewriteVendorPathsToStable(fs.readFileSync(aFull, "utf8")), "utf8");
      const sHash = sha256Buffer(sNormBuf);
      const aHash = sha256Buffer(aNormBuf);
      if (sHash === aHash) continue;

      manifest.modules[modName] ??= {
        stable: MODULE_MAP[modName].stable,
        alpha: MODULE_MAP[modName].alpha,
        files: {},
      };
      const entry = manifest.modules[modName].files[protRel] ?? null;
      const bHash = entry?.sha256 ?? null;

      const srcBuf = direction === "promote" ? aNormBuf : sNormBuf;
      const dstBuf = direction === "promote" ? sNormBuf : aNormBuf;
      const dstHash = direction === "promote" ? sHash : aHash;
      const dstChanged = bHash !== null && dstHash !== bHash;

      const writeFinal = (normBuf) => {
        if (dryRun) return;
        if (direction === "promote") {
          writeBufferPreservingMode(sFull, Buffer.from(rewriteVendorPathsToStable(normBuf.toString("utf8")), "utf8"));
        } else {
          writeBufferPreservingMode(aFull, Buffer.from(rewriteVendorPathsToAlpha(normBuf.toString("utf8")), "utf8"));
        }
      };

      const destRelLabel =
        direction === "promote"
          ? `${MODULE_MAP[modName].stable}/${protRel}`
          : `${MODULE_MAP[modName].alpha}/${protRel}`;

      if (!dstChanged && bHash !== null) {
        writeFinal(srcBuf);
        if (!dryRun) {
          manifest.modules[modName].files[protRel] = {
            sha256: sha256Buffer(srcBuf),
            base_git_blob: hashObjectBuffer(repoRoot, srcBuf),
          };
        }
        result.fastForwarded.push({ module: modName, relPath: protRel, target: destRelLabel });
      } else {
        const baseRes = resolveBaseContent(repoRoot, manifest, modName, protRel, entry);
        const mergeRes = runThreeWayMerge({
          oursBuf: dstBuf,
          baseBuf: baseRes.content,
          theirsBuf: srcBuf,
          oursLabel: direction === "promote" ? "stable" : "alpha",
          theirsLabel: direction === "promote" ? "alpha" : "stable",
        });
        if (mergeRes.status === "clean") {
          writeFinal(mergeRes.mergedBuffer);
          if (!dryRun) {
            // Exact LCA after 3-way merge without touching source side is `srcBuf`
            manifest.modules[modName].files[protRel] = {
              sha256: sha256Buffer(srcBuf),
              base_git_blob: hashObjectBuffer(repoRoot, srcBuf),
            };
          }
          result.mergedClean.push({ module: modName, relPath: protRel, target: destRelLabel });
        } else {
          if (!dryRun && mergeRes.mergedBuffer) {
            writeFinal(mergeRes.mergedBuffer);
          }
          result.conflicts.push({
            module: modName,
            relPath: protRel,
            target: destRelLabel,
            reason: mergeRes.status,
          });
        }
      }
    }
  }

  // Surface an explicit reminder when Stable (`vendor/aap`) and Alpha (`alpha/vendor/aap`) submodules
  // point to different commits during promote/pull on AAP-consuming modules. Gitlinks are intentionally
  // locked per channel and never blindly overwritten by alpha-sync.
  const touchesAapModule =
    targetModules.includes("connector") || targetModules.includes("web") || targetModules.includes("desktop");
  if (touchesAapModule && (!filter || filter.relPath === "package.json")) {
    const stableAapSha = readSubmoduleGitlinkSha(repoRoot, REQUIRED_AAP_SUBMODULES.stable);
    const alphaAapSha = readSubmoduleGitlinkSha(repoRoot, REQUIRED_AAP_SUBMODULES.alpha);
    if (stableAapSha && alphaAapSha && stableAapSha !== alphaAapSha) {
      const targetSubmodule =
        direction === "promote" ? REQUIRED_AAP_SUBMODULES.stable : REQUIRED_AAP_SUBMODULES.alpha;
      const targetSha = direction === "promote" ? alphaAapSha : stableAapSha;
      const targetChannel = direction === "promote" ? "stable" : "alpha";
      result.skippedProtected.push({
        module: "connector",
        relPath: targetSubmodule,
        reason: "submodule-gitlink-drift",
        message:
          `AAP submodule gitlinks differ: alpha/vendor/aap (${alphaAapSha.slice(0, 8)}) vs vendor/aap (${stableAapSha.slice(0, 8)}). ` +
          `Submodule commits are managed per channel; to align ${targetSubmodule}, run: ` +
          `git -C ${targetSubmodule} checkout --detach ${targetSha} && git add ${targetSubmodule} && node scripts/build-aap.mjs ${targetChannel} --reinstall`,
      });
    }
  }

  // Handle all regular (non-protected) files
  const status = computeStatus({ repoRoot, modules: targetModules, file });
  const sourceOnlyState = direction === "promote" ? "alpha-only" : "stable-only";
  const destOnlyState = direction === "promote" ? "stable-only" : "alpha-only";

  for (const item of status.entries) {
    const { module: modName, relPath, state, detail } = item;
    if (state === "unchanged") {
      // Prune stale manifest entries if both sides deleted
      if (detail === "both-absent" && !dryRun && manifest.modules?.[modName]?.files?.[relPath]) {
        delete manifest.modules[modName].files[relPath];
      }
      continue;
    }

    if (state === destOnlyState) {
      result.skippedOtherSideOnly.push({ module: modName, relPath, state, detail });
      continue;
    }

    const stableFull = path.join(repoRoot, MODULE_MAP[modName].stable, relPath);
    const alphaFull = path.join(repoRoot, MODULE_MAP[modName].alpha, relPath);
    const srcFull = direction === "promote" ? alphaFull : stableFull;
    const dstFull = direction === "promote" ? stableFull : alphaFull;
    const dstLabel = direction === "promote" ? item.stablePath : item.alphaPath;

    manifest.modules[modName] ??= {
      stable: MODULE_MAP[modName].stable,
      alpha: MODULE_MAP[modName].alpha,
      files: {},
    };

    if (state === sourceOnlyState) {
      if (detail === "deleted") {
        if (!allowDelete) {
          result.skippedDeletes.push({ module: modName, relPath, target: dstLabel });
          continue;
        }
        if (!dryRun) {
          fs.rmSync(dstFull, { force: true });
          removeEmptyParentDirs(
            path.dirname(dstFull),
            path.join(repoRoot, direction === "promote" ? MODULE_MAP[modName].stable : MODULE_MAP[modName].alpha),
          );
          delete manifest.modules[modName].files[relPath];
        }
        result.deleted.push({ module: modName, relPath, target: dstLabel });
      } else {
        // Added or modified on source side only -> fast-forward!
        const srcBuf = fs.readFileSync(srcFull);
        if (!dryRun) {
          copyFilePreservingMode(srcFull, dstFull);
          manifest.modules[modName].files[relPath] = {
            sha256: sha256Buffer(srcBuf),
            base_git_blob: hashObjectBuffer(repoRoot, srcBuf),
          };
        }
        result.fastForwarded.push({ module: modName, relPath, target: dstLabel, detail });
      }
      continue;
    }

    // state === "both-modified" -> true 3-way merge!
    const srcExists = fs.existsSync(srcFull);
    const dstExists = fs.existsSync(dstFull);

    if (!srcExists || !dstExists) {
      // Modify/delete conflict — never silently drop work
      result.conflicts.push({
        module: modName,
        relPath,
        target: dstLabel,
        reason: detail,
      });
      continue;
    }

    const srcBuf = fs.readFileSync(srcFull);
    const dstBuf = fs.readFileSync(dstFull);
    const manifestEntry = manifest.modules[modName].files[relPath] ?? null;
    const baseRes = resolveBaseContent(repoRoot, manifest, modName, relPath, manifestEntry);
    // The skill predates its manifest entry. A global base_commit can advance independently
    // of these files, so never use an unverified Stable revision as their common ancestor.
    if (modName === "orches-skill" && (!baseRes.content || sha256Buffer(baseRes.content) !== manifestEntry?.sha256)) {
      result.conflicts.push({ module: modName, relPath, target: dstLabel, reason: "missing-or-mismatched-base" });
      continue;
    }

    const mergeRes = runThreeWayMerge({
      oursBuf: dstBuf,
      baseBuf: baseRes.content,
      theirsBuf: srcBuf,
      oursLabel: direction === "promote" ? "stable" : "alpha",
      theirsLabel: direction === "promote" ? "alpha" : "stable",
    });

    if (mergeRes.status === "clean") {
      if (!dryRun) {
        writeBufferPreservingMode(dstFull, mergeRes.mergedBuffer, dstFull);
        // Set manifest base to `srcBuf` (exact LCA between merged dst and untouched src)
        // so subsequent reverse syncs fast-forward dst's edits into src instead of clobbering!
        manifest.modules[modName].files[relPath] = {
          sha256: sha256Buffer(srcBuf),
          base_git_blob: hashObjectBuffer(repoRoot, srcBuf),
        };
      }
      result.mergedClean.push({ module: modName, relPath, target: dstLabel, baseSource: baseRes.source });
    } else {
      if (!dryRun && mergeRes.mergedBuffer) {
        writeBufferPreservingMode(dstFull, mergeRes.mergedBuffer, dstFull);
      }
      // Deliberately DO NOT update manifest for conflicted files!
      result.conflicts.push({
        module: modName,
        relPath,
        target: dstLabel,
        reason: mergeRes.status,
      });
    }
  }

  const anyManifestMutation =
    !dryRun &&
    (result.fastForwarded.length > 0 || result.mergedClean.length > 0 || result.deleted.length > 0);
  if (anyManifestMutation) {
    if (headCommit) manifest.base_commit = headCommit;
    writeManifest(repoRoot, manifest);
  }

  return result;
}

export function promoteAlpha(opts = {}) {
  return syncDirection({ ...opts, direction: "promote" });
}

export function pullStable(opts = {}) {
  return syncDirection({ ...opts, direction: "pull" });
}

// ---------------------------------------------------------------------------
// Identity & Manifest Integrity Check (`check`)
// ---------------------------------------------------------------------------

function containsAlphaToken(value) {
  if (typeof value !== "string") return null;
  for (const token of ALPHA_IDENTITY_TOKENS) {
    if (value.includes(token)) return token;
  }
  return null;
}

function checkDefaultConstLeaks(filePath, content, errors) {
  // Scan `DEFAULT_*` string literal assignments in TS/Python/Go identity files
  const re =
    /^\s*(?:export\s+)?(?:const\s+)?(DEFAULT_[A-Z0-9_]+|Default[A-Z][A-Za-z0-9_]*)(?:\s*:\s*[^=]+|\s+string)?\s*=\s*(["'])([^"']*)\2/gm;
  let match;
  while ((match = re.exec(content)) !== null) {
    const [, name, , val] = match;
    const leaked = containsAlphaToken(val);
    if (leaked) {
      errors.push(`${filePath}: default constant ${name} leaked Alpha identity token "${leaked}" (value="${val}")`);
    }
  }
}

export function checkIdentities({ repoRoot = DEFAULT_REPO_ROOT } = {}) {
  const errors = [];
  const checkedStable = [];
  const checkedAlpha = [];

  // (a) Verify ZERO Alpha identity constants leaked as defaults into Stable identity files
  const checkStableFile = (rel, fn) => {
    const full = path.join(repoRoot, rel);
    if (!fs.existsSync(full)) return;
    checkedStable.push(rel);
    fn(full, fs.readFileSync(full, "utf8"), rel);
  };

  const ALLOWED_STABLE_CHANNELS = new Set(["release", "stable"]);

  checkStableFile("connector-v3/src/common/channel.ts", (_, content, rel) => {
    const val = readTsConstString(content, "DEFAULT_APP_CHANNEL");
    if (val !== null && !ALLOWED_STABLE_CHANNELS.has(val)) {
      errors.push(`${rel}: DEFAULT_APP_CHANNEL must be "release" (or "stable") in Stable tree, found "${val}"`);
    }
    checkDefaultConstLeaks(rel, content, errors);
  });

  checkStableFile("connector-v3/package.json", (_, content, rel) => {
    validateAapDependencyManifest(rel, content, { requireAdapters: true }, errors);
  });

  checkStableFile("server-v3/aa_control/core/channel.py", (_, content, rel) => {
    const val = readPyConstString(content, "DEFAULT_SERVER_CHANNEL");
    if (val !== null && !ALLOWED_STABLE_CHANNELS.has(val)) {
      errors.push(`${rel}: DEFAULT_SERVER_CHANNEL must be "release" (or "stable") in Stable tree, found "${val}"`);
    }
    checkDefaultConstLeaks(rel, content, errors);
  });

  checkStableFile("web-v3/lib/channel.ts", (_, content, rel) => {
    const ch = readTsConstString(content, "DEFAULT_WEB_CHANNEL");
    if (ch !== null && !ALLOWED_STABLE_CHANNELS.has(ch)) {
      errors.push(`${rel}: DEFAULT_WEB_CHANNEL must be "release" (or "stable") in Stable tree, found "${ch}"`);
    }
    const cloudUrl = readTsConstString(content, "DEFAULT_CLOUD_SERVER_URL");
    if (cloudUrl && containsAlphaToken(cloudUrl)) {
      errors.push(`${rel}: DEFAULT_CLOUD_SERVER_URL leaked Alpha URL "${cloudUrl}" into Stable`);
    }
    const scheme = readTsConstString(content, "DEFAULT_DESKTOP_DEEP_LINK_SCHEME");
    if (scheme && containsAlphaToken(scheme)) {
      errors.push(`${rel}: DEFAULT_DESKTOP_DEEP_LINK_SCHEME leaked Alpha scheme "${scheme}" into Stable`);
    }
    checkDefaultConstLeaks(rel, content, errors);
  });

  checkStableFile("web-v3/package.json", (_, content, rel) => {
    validateAapDependencyManifest(rel, content, { requireAdapters: false }, errors);
  });

  checkStableFile("desktop-v3/src/main/channel.ts", (_, content, rel) => {
    const val = readTsConstString(content, "DEFAULT_DESKTOP_CHANNEL");
    if (val !== null && !ALLOWED_STABLE_CHANNELS.has(val)) {
      errors.push(`${rel}: DEFAULT_DESKTOP_CHANNEL must be "release" (or "stable") in Stable tree, found "${val}"`);
    }
    checkDefaultConstLeaks(rel, content, errors);
  });

  checkStableFile("desktop-v3/package.json", (_, content, rel) => {
    let pkg;
    try {
      pkg = JSON.parse(content);
    } catch (err) {
      errors.push(`${rel}: invalid JSON (${err.message})`);
      return;
    }
    if (pkg.productName === "Agents Anywhere Alpha") {
      errors.push(`${rel}: productName leaked Alpha identity`);
    }
    if (pkg.build?.productName === "Agents Anywhere Alpha") {
      errors.push(`${rel}: build.productName leaked Alpha identity`);
    }
    if (containsAlphaToken(pkg.build?.appId)) {
      errors.push(`${rel}: build.appId leaked Alpha identity ("${pkg.build.appId}")`);
    }
    if (typeof pkg.build?.artifactName === "string" && pkg.build.artifactName.includes("Alpha")) {
      errors.push(`${rel}: build.artifactName leaked Alpha identity ("${pkg.build.artifactName}")`);
    }
    if (pkg.build?.linux?.executableName === "agents-anywhere-alpha") {
      errors.push(`${rel}: build.linux.executableName leaked Alpha identity`);
    }
    const schemes = pkg.build?.protocols?.flatMap((p) => p?.schemes ?? []) ?? [];
    for (const s of schemes) {
      if (containsAlphaToken(s)) {
        errors.push(`${rel}: build.protocols scheme leaked Alpha identity ("${s}")`);
      }
    }
    const publishList = Array.isArray(pkg.build?.publish) ? pkg.build.publish : [];
    for (const pub of publishList) {
      if (containsAlphaToken(pub?.url) || pub?.channel === "alpha") {
        errors.push(`${rel}: build.publish leaked Alpha update channel (${JSON.stringify(pub)})`);
      }
    }
    const stableBundleScript = path.join(repoRoot, "desktop-v3", "scripts", "bundle-connector.mjs");
    if (
      fs.existsSync(stableBundleScript) &&
      bundleConnectorUsesBundledNode(fs.readFileSync(stableBundleScript, "utf8")) &&
      !desktopPackageIncludesNodeDarwinX64ArchFile(pkg)
    ) {
      errors.push(
        `${rel}: build.mac.x64ArchFiles is missing connector/bin/node-darwin-* while desktop-v3/scripts/bundle-connector.mjs stages bundled standard Node (update protected desktop-v3/package.json manually after promote)`,
      );
    }
  });

  checkStableFile("desktop-v3/config.json", (_, content, rel) => {
    let cfg;
    try {
      cfg = JSON.parse(content);
    } catch (err) {
      errors.push(`${rel}: invalid JSON (${err.message})`);
      return;
    }
    const urls = [
      ["defaultControlUrl", cfg.defaultControlUrl],
      ["updates.feedUrl", cfg.updates?.feedUrl],
      ["updates.prereleaseFeedUrl", cfg.updates?.prereleaseFeedUrl],
      ["updates.downloadUrls.darwin", cfg.updates?.downloadUrls?.darwin],
      ["updates.downloadUrls.win32", cfg.updates?.downloadUrls?.win32],
      ["updates.downloadUrls.linux", cfg.updates?.downloadUrls?.linux],
    ];
    for (const [field, value] of urls) {
      const leaked = containsAlphaToken(value);
      if (leaked) {
        errors.push(`${rel}: ${field} leaked Alpha identity token "${leaked}" ("${value}")`);
      }
    }
  });

  checkStableFile("ios-v3/Config/Channel.xcconfig", (_, content, rel) => {
    const kv = parseKeyValueMap(content, ["//"]);
    if (kv.get("AA_APP_CHANNEL") && !ALLOWED_STABLE_CHANNELS.has(kv.get("AA_APP_CHANNEL"))) {
      errors.push(`${rel}: AA_APP_CHANNEL must be "release" (or "stable"), found "${kv.get("AA_APP_CHANNEL")}"`);
    }
    for (const [k, v] of kv.entries()) {
      const leaked = containsAlphaToken(v);
      if (leaked) {
        errors.push(`${rel}: ${k} leaked Alpha identity token "${leaked}" ("${v}")`);
      }
    }
  });

  checkStableFile("ios-v3/Config/Base.xcconfig", (_, content, rel) => {
    const kv = parseKeyValueMap(content, ["//"]);
    for (const [k, v] of kv.entries()) {
      const leaked = containsAlphaToken(v);
      if (leaked) {
        errors.push(`${rel}: ${k} leaked Alpha identity token "${leaked}" ("${v}")`);
      }
    }
  });

  checkStableFile("android-v3/channel.properties", (_, content, rel) => {
    const kv = parseKeyValueMap(content, ["#", "!"]);
    if (kv.get("aa.channel") && !ALLOWED_STABLE_CHANNELS.has(kv.get("aa.channel"))) {
      errors.push(`${rel}: aa.channel must be "release" (or "stable"), found "${kv.get("aa.channel")}"`);
    }
    if (kv.get("aa.jpushChannel") === "alpha") {
      errors.push(`${rel}: aa.jpushChannel leaked "alpha" into Stable`);
    }
    for (const [k, v] of kv.entries()) {
      const leaked = containsAlphaToken(v);
      if (leaked) {
        errors.push(`${rel}: ${k} leaked Alpha identity token "${leaked}" ("${v}")`);
      }
    }
  });

  checkStableFile("orches-cli/internal/config/channel.go", (_, content, rel) => {
    const val = readGoConstString(content, "DefaultChannel");
    if (val !== null && !ALLOWED_STABLE_CHANNELS.has(val)) {
      errors.push(`${rel}: DefaultChannel must be "release" (or "stable") in Stable tree, found "${val}"`);
    }
    checkDefaultConstLeaks(rel, content, errors);
  });

  // (b) If `alpha/` exists (with at least one module or manifest), verify Alpha identities & manifest JSON
  const alphaRoot = path.join(repoRoot, "alpha");
  const existingAlphaModules = MODULE_NAMES.filter((m) =>
    fs.existsSync(path.join(repoRoot, MODULE_MAP[m].alpha)),
  );
  const manifestFull = path.join(repoRoot, MANIFEST_REL_PATH);
  const alphaMaterialized = existingAlphaModules.length > 0 || fs.existsSync(manifestFull);

  if (fs.existsSync(alphaRoot) && alphaMaterialized) {
    // Retired Alpha modules must remain absent from alpha/ and from the sync manifest
    for (const retiredName of RETIRED_ALPHA_MODULES) {
      const retiredAlphaRel = RETIRED_ALPHA_MODULE_MAP[retiredName].alpha;
      if (fs.existsSync(path.join(repoRoot, retiredAlphaRel))) {
        errors.push(
          `${retiredAlphaRel}: retired Alpha module "${retiredName}" must not exist under alpha/`,
        );
      }
    }

    // Manifest validation
    if (!fs.existsSync(manifestFull)) {
      errors.push(`${MANIFEST_REL_PATH}: missing sync manifest while alpha/ modules exist`);
    } else {
      try {
        const parsed = JSON.parse(fs.readFileSync(manifestFull, "utf8"));
        if (parsed?.schema_version !== MANIFEST_SCHEMA_VERSION) {
          errors.push(
            `${MANIFEST_REL_PATH}: expected schema_version=${MANIFEST_SCHEMA_VERSION}, got ${JSON.stringify(parsed?.schema_version)}`,
          );
        }
        if (!parsed?.modules || typeof parsed.modules !== "object") {
          errors.push(`${MANIFEST_REL_PATH}: missing or invalid "modules" object`);
        } else {
          for (const retiredName of RETIRED_ALPHA_MODULES) {
            if (Object.prototype.hasOwnProperty.call(parsed.modules, retiredName)) {
              errors.push(
                `${MANIFEST_REL_PATH}: contains retired Alpha module entry "${retiredName}"`,
              );
            }
          }
        }
      } catch (err) {
        errors.push(`${MANIFEST_REL_PATH}: invalid JSON (${err.message})`);
      }
    }

    const checkAlphaFile = (modName, relInMod, fn) => {
      if (!existingAlphaModules.includes(modName)) return;
      const stableRel = `${MODULE_MAP[modName].stable}/${relInMod}`;
      const alphaRel = `${MODULE_MAP[modName].alpha}/${relInMod}`;
      const alphaFull = path.join(repoRoot, alphaRel);
      const stableFull = path.join(repoRoot, stableRel);

      if (!fs.existsSync(alphaFull)) {
        if (fs.existsSync(stableFull)) {
          errors.push(`${alphaRel}: missing required Alpha identity file (present in ${stableRel})`);
        }
        return;
      }
      checkedAlpha.push(alphaRel);
      fn(fs.readFileSync(alphaFull, "utf8"), alphaRel);
    };

    checkAlphaFile("connector", "src/common/channel.ts", (content, rel) => {
      const val = readTsConstString(content, "DEFAULT_APP_CHANNEL");
      if (val !== "alpha") {
        errors.push(`${rel}: expected DEFAULT_APP_CHANNEL = "alpha", found ${JSON.stringify(val)}`);
      }
    });

    checkAlphaFile("connector", "package.json", (content, rel) => {
      validateAapDependencyManifest(rel, content, { requireAdapters: true }, errors);
    });

    checkAlphaFile("server", "aa_control/core/channel.py", (content, rel) => {
      const val = readPyConstString(content, "DEFAULT_SERVER_CHANNEL");
      if (val !== "alpha") {
        errors.push(`${rel}: expected DEFAULT_SERVER_CHANNEL = "alpha", found ${JSON.stringify(val)}`);
      }
    });

    checkAlphaFile("web", "lib/channel.ts", (content, rel) => {
      const ch = readTsConstString(content, "DEFAULT_WEB_CHANNEL");
      if (ch !== "alpha") {
        errors.push(`${rel}: expected DEFAULT_WEB_CHANNEL = "alpha", found ${JSON.stringify(ch)}`);
      }
      const cloudUrl = readTsConstString(content, "DEFAULT_CLOUD_SERVER_URL");
      if (cloudUrl !== "https://alpha.agents-anywhere.com/api/control") {
        errors.push(
          `${rel}: expected DEFAULT_CLOUD_SERVER_URL = "https://alpha.agents-anywhere.com/api/control", found ${JSON.stringify(cloudUrl)}`,
        );
      }
      const scheme = readTsConstString(content, "DEFAULT_DESKTOP_DEEP_LINK_SCHEME");
      if (scheme !== "dev.agentsanywhere.desktop.v3.alpha") {
        errors.push(
          `${rel}: expected DEFAULT_DESKTOP_DEEP_LINK_SCHEME = "dev.agentsanywhere.desktop.v3.alpha", found ${JSON.stringify(scheme)}`,
        );
      }
    });

    checkAlphaFile("web", "package.json", (content, rel) => {
      validateAapDependencyManifest(rel, content, { requireAdapters: false }, errors);
    });

    checkAlphaFile("desktop", "src/main/channel.ts", (content, rel) => {
      const val = readTsConstString(content, "DEFAULT_DESKTOP_CHANNEL");
      if (val !== "alpha") {
        errors.push(`${rel}: expected DEFAULT_DESKTOP_CHANNEL = "alpha", found ${JSON.stringify(val)}`);
      }
    });

    checkAlphaFile("desktop", "package.json", (content, rel) => {
      let pkg;
      try {
        pkg = JSON.parse(content);
      } catch (err) {
        errors.push(`${rel}: invalid JSON (${err.message})`);
        return;
      }
      if (pkg.productName !== "Agents Anywhere Alpha") {
        errors.push(`${rel}: expected productName="Agents Anywhere Alpha", found ${JSON.stringify(pkg.productName)}`);
      }
      if (pkg.build?.appId !== "dev.agentsanywhere.desktop.v3.alpha") {
        errors.push(
          `${rel}: expected build.appId="dev.agentsanywhere.desktop.v3.alpha", found ${JSON.stringify(pkg.build?.appId)}`,
        );
      }
      if (pkg.build?.productName !== "Agents Anywhere Alpha") {
        errors.push(
          `${rel}: expected build.productName="Agents Anywhere Alpha", found ${JSON.stringify(pkg.build?.productName)}`,
        );
      }
      if (pkg.build?.artifactName !== "AgentsAnywhereAlpha-${version}-${os}-${arch}.${ext}") {
        errors.push(
          `${rel}: expected build.artifactName="AgentsAnywhereAlpha-\${version}-\${os}-\${arch}.\${ext}", found ${JSON.stringify(pkg.build?.artifactName)}`,
        );
      }
      const proto0 = pkg.build?.protocols?.[0];
      if (
        proto0?.name !== "Agents Anywhere Alpha" ||
        !Array.isArray(proto0?.schemes) ||
        !proto0.schemes.includes("dev.agentsanywhere.desktop.v3.alpha")
      ) {
        errors.push(`${rel}: build.protocols[0] must register Agents Anywhere Alpha / dev.agentsanywhere.desktop.v3.alpha`);
      }
      if (pkg.build?.linux?.executableName !== "agents-anywhere-alpha") {
        errors.push(
          `${rel}: expected build.linux.executableName="agents-anywhere-alpha", found ${JSON.stringify(pkg.build?.linux?.executableName)}`,
        );
      }
      const pub0 = Array.isArray(pkg.build?.publish) ? pkg.build.publish[0] : null;
      if (!pub0 || !String(pub0.url ?? "").includes("alpha.agents-anywhere.com") || pub0.channel !== "alpha") {
        errors.push(`${rel}: build.publish[0] must target alpha.agents-anywhere.com with channel="alpha"`);
      }
      const alphaBundleScript = path.join(repoRoot, MODULE_MAP.desktop.alpha, "scripts", "bundle-connector.mjs");
      if (
        fs.existsSync(alphaBundleScript) &&
        bundleConnectorUsesBundledNode(fs.readFileSync(alphaBundleScript, "utf8")) &&
        !desktopPackageIncludesNodeDarwinX64ArchFile(pkg)
      ) {
        errors.push(
          `${rel}: build.mac.x64ArchFiles must include connector/bin/node-darwin-* while ${MODULE_MAP.desktop.alpha}/scripts/bundle-connector.mjs stages bundled standard Node`,
        );
      }
    });

    checkAlphaFile("desktop", "config.json", (content, rel) => {
      let cfg;
      try {
        cfg = JSON.parse(content);
      } catch (err) {
        errors.push(`${rel}: invalid JSON (${err.message})`);
        return;
      }
      if (cfg.defaultControlUrl !== "https://alpha.agents-anywhere.com/api/control") {
        errors.push(
          `${rel}: expected defaultControlUrl="https://alpha.agents-anywhere.com/api/control", found ${JSON.stringify(cfg.defaultControlUrl)}`,
        );
      }
      if (!String(cfg.updates?.feedUrl ?? "").includes("alpha.agents-anywhere.com")) {
        errors.push(`${rel}: updates.feedUrl must point to alpha.agents-anywhere.com`);
      }
    });

    checkAlphaFile("ios", "Config/Channel.xcconfig", (content, rel) => {
      const kv = parseKeyValueMap(content, ["//"]);
      for (const [k, expected] of Object.entries(ALPHA_IOS_XCCONFIG)) {
        if (kv.get(k) !== expected) {
          errors.push(`${rel}: expected ${k} = ${expected}, found ${JSON.stringify(kv.get(k))}`);
        }
      }
    });

    checkAlphaFile("android", "channel.properties", (content, rel) => {
      const kv = parseKeyValueMap(content, ["#", "!"]);
      for (const [k, expected] of Object.entries(ALPHA_ANDROID_PROPERTIES)) {
        if (kv.get(k) !== expected) {
          errors.push(`${rel}: expected ${k}=${expected}, found ${JSON.stringify(kv.get(k))}`);
        }
      }
    });
  }

  // (c) Verify dual AAP Git Submodules in `.gitmodules` and guard against legacy `.tgz` tarballs
  const needsStableAap =
    fs.existsSync(path.join(repoRoot, "connector-v3", "package.json")) ||
    fs.existsSync(path.join(repoRoot, "web-v3", "package.json"));
  const needsAlphaAap =
    alphaMaterialized &&
    (existingAlphaModules.includes("connector") || existingAlphaModules.includes("web"));

  if (needsStableAap || needsAlphaAap) {
    const gitmodulesPath = path.join(repoRoot, ".gitmodules");
    if (!fs.existsSync(gitmodulesPath)) {
      errors.push(".gitmodules: missing dual AAP submodule declarations (vendor/aap & alpha/vendor/aap)");
    } else {
      const subEntries = parseGitmodules(fs.readFileSync(gitmodulesPath, "utf8"));
      const byPath = new Map(subEntries.filter((e) => e.path).map((e) => [e.path, e]));
      const hasIndexedFiles =
        isGitRepo(repoRoot) &&
        (() => {
          const tracked = tryGit(repoRoot, ["ls-files"]);
          return tracked.status === 0 && String(tracked.stdout).trim().length > 0;
        })();

      const checkSubmodule = (relPath) => {
        const entry = byPath.get(relPath);
        if (!entry) {
          errors.push(`.gitmodules: missing required AAP submodule entry for "${relPath}"`);
        } else if (!entry.url || !entry.url.includes("anywhere-agent-protocol")) {
          errors.push(
            `.gitmodules: submodule "${relPath}" must point to anywhere-agent-protocol, found ${JSON.stringify(entry.url)}`,
          );
        }

        const dirFull = path.join(repoRoot, ...relPath.split("/"));
        if (fs.existsSync(dirFull)) {
          const legacyTgz = fs
            .readdirSync(dirFull)
            .filter((name) => name.endsWith(".tgz"));
          if (legacyTgz.length > 0) {
            errors.push(`${relPath}: found legacy tarball file(s): ${legacyTgz.join(", ")}`);
          }
        }

        if (hasIndexedFiles) {
          const staged = tryGit(repoRoot, ["ls-files", "--stage", "--", relPath]);
          if (staged.status === 0) {
            const lines = String(staged.stdout)
              .trim()
              .split(/\r?\n/)
              .filter(Boolean);
            if (lines.length === 0) {
              errors.push(
                `${relPath}: missing gitlink (mode 160000) in git index (plain untracked or unindexed directory is not allowed)`,
              );
            } else {
              for (const line of lines) {
                const mode = line.split(/\s+/u)[0];
                if (mode !== "160000") {
                  errors.push(`${relPath}: expected gitlink mode 160000 in git index, found "${line}"`);
                  break;
                }
              }
            }
          }
        }
      };

      if (needsStableAap) checkSubmodule(REQUIRED_AAP_SUBMODULES.stable);
      if (needsAlphaAap) checkSubmodule(REQUIRED_AAP_SUBMODULES.alpha);
    }
  }

  return {
    ok: errors.length === 0,
    alphaMaterialized,
    checkedStable,
    checkedAlpha,
    errors,
  };
}

// ---------------------------------------------------------------------------
// CLI Parsing & Formatting
// ---------------------------------------------------------------------------

function printHelp() {
  process.stdout.write(`Agents Anywhere — Stable <-> Alpha 3-Way Sync CLI

Usage:
  node scripts/alpha-sync.mjs <command> [options]

Commands:
  bootstrap       Copy tracked files from Stable (*-v3) -> alpha/*-alpha, apply Alpha identities, write manifest
  apply-identity  Re-apply deterministic Alpha identity overlays inside alpha/
  status          Classify non-identity files: unchanged | alpha-only | stable-only | both-modified
  diff            Run 'git diff --no-index' between Stable and Alpha (excluding protected identity files)
  promote         3-way merge changes from alpha/ -> Stable (*-v3) without touching identity files
  pull            3-way merge changes from Stable (*-v3) -> alpha/ without touching Alpha identity files
  check           Verify zero Alpha identity leaks in Stable and valid Alpha identities + manifest

Options:
  --module <m>    Limit to module(s): ${MODULE_NAMES.join(", ")} (repeatable or comma-separated)
  --file <path>   Limit to a specific file (module-relative or repo-relative)
  --repo-root <d> Override repository root directory (default: repo root)
  --force         (bootstrap) Refresh existing alpha module files
  --dry-run       (promote/pull) Preview changes without writing files or manifest
  --delete        (promote/pull) Propagate file deletions to destination
  --allow-deps    (promote/pull) Allow syncing connector/web package.json while preserving channel-local vendor/aap submodule paths
  --json          Emit machine-readable JSON output
  -h, --help      Show this help message
`);
}

function parseCliArgs(argv) {
  if (argv.length === 0 || argv.includes("-h") || argv.includes("--help")) {
    return { command: "help" };
  }

  let command = null;
  const opts = {
    modules: [],
    file: null,
    repoRoot: DEFAULT_REPO_ROOT,
    force: false,
    dryRun: false,
    delete: false,
    allowDeps: false,
    json: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--module" || arg === "-m") {
      if (i + 1 >= argv.length) throw new Error(`${arg} requires a value`);
      opts.modules.push(argv[++i]);
    } else if (arg.startsWith("--module=")) {
      opts.modules.push(arg.slice("--module=".length));
    } else if (arg === "--file" || arg === "-f") {
      if (i + 1 >= argv.length) throw new Error(`${arg} requires a value`);
      opts.file = argv[++i];
    } else if (arg.startsWith("--file=")) {
      opts.file = arg.slice("--file=".length);
    } else if (arg === "--repo-root") {
      if (i + 1 >= argv.length) throw new Error("--repo-root requires a value");
      opts.repoRoot = path.resolve(argv[++i]);
    } else if (arg.startsWith("--repo-root=")) {
      opts.repoRoot = path.resolve(arg.slice("--repo-root=".length));
    } else if (arg === "--force") {
      opts.force = true;
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--delete") {
      opts.delete = true;
    } else if (arg === "--allow-deps") {
      opts.allowDeps = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (!arg.startsWith("-") && command === null) {
      command = arg;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (!command) {
    return { command: "help" };
  }

  return { command, opts };
}

function formatSyncSummary(res) {
  const lines = [];
  const label = res.direction === "promote" ? "Promote (alpha -> stable)" : "Pull (stable -> alpha)";
  lines.push(`${label}${res.dryRun ? " [DRY RUN]" : ""}:`);
  lines.push(
    `  fast-forwarded: ${res.fastForwarded.length}, 3-way merged cleanly: ${res.mergedClean.length}, ` +
      `deleted: ${res.deleted.length}, conflicts: ${res.conflicts.length}`,
  );
  for (const item of res.fastForwarded) {
    lines.push(`  [ff]     ${item.target}`);
  }
  for (const item of res.mergedClean) {
    lines.push(`  [merged] ${item.target}`);
  }
  for (const item of res.deleted) {
    lines.push(`  [delete] ${item.target}`);
  }
  for (const item of res.skippedDeletes) {
    lines.push(`  [skip-delete] ${item.target} (pass --delete to remove)`);
  }
  for (const item of res.skippedProtected) {
    lines.push(`  [protected] ${item.message}`);
  }
  if (res.conflicts.length > 0) {
    lines.push("");
    lines.push("CONFLICTS (resolve conflict markers manually; manifest NOT updated for conflicted files):");
    for (const c of res.conflicts) {
      lines.push(`  [CONFLICT] ${c.target} (${c.reason})`);
    }
  }
  return `${lines.join("\n")}\n`;
}

export function runCli(argv = process.argv.slice(2)) {
  const parsed = parseCliArgs(argv);
  if (parsed.command === "help") {
    printHelp();
    return 0;
  }

  const { command, opts } = parsed;
  const modules = opts.modules.length > 0 ? opts.modules : MODULE_NAMES;

  if (command === "bootstrap") {
    const res = bootstrapAlpha({ repoRoot: opts.repoRoot, modules, force: opts.force });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      const totalCopied = Object.values(res.copiedByModule).reduce((a, b) => a + b, 0);
      process.stdout.write(
        `Bootstrapped ${Object.keys(res.copiedByModule).length} module(s) (${totalCopied} files copied, ` +
          `${res.identityUpdated.length} Alpha identity file(s) applied).\n`,
      );
      for (const f of res.identityUpdated) {
        process.stdout.write(`  [identity] ${f}\n`);
      }
      process.stdout.write(`Wrote ${MANIFEST_REL_PATH} (base_commit=${res.manifest.base_commit ?? "none"}).\n`);
    }
    return 0;
  }

  if (command === "apply-identity") {
    const updated = applyIdentityOverlays(opts.repoRoot, resolveModuleList(modules));
    if (opts.json) {
      process.stdout.write(`${JSON.stringify({ updated }, null, 2)}\n`);
    } else {
      process.stdout.write(`Applied Alpha identity overlays (${updated.length} file(s) updated).\n`);
      for (const f of updated) process.stdout.write(`  [identity] ${f}\n`);
    }
    return 0;
  }

  if (command === "status") {
    const res = computeStatus({ repoRoot: opts.repoRoot, modules, file: opts.file });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      process.stdout.write(
        `Alpha sync status (manifest=${res.manifestPresent ? "present" : "missing"}, base_commit=${res.baseCommit ?? "none"}):\n`,
      );
      process.stdout.write(
        `  unchanged: ${res.counts.unchanged}, alpha-only: ${res.counts["alpha-only"]}, ` +
          `stable-only: ${res.counts["stable-only"]}, both-modified: ${res.counts["both-modified"]}\n`,
      );
      for (const e of res.entries) {
        if (e.state === "unchanged") continue;
        process.stdout.write(`  [${e.state.padEnd(13)}] ${e.module}/${e.relPath} (${e.detail})\n`);
      }
    }
    return 0;
  }

  if (command === "diff") {
    const out = computeDiff({
      repoRoot: opts.repoRoot,
      modules,
      file: opts.file,
      color: Boolean(process.stdout.isTTY),
    });
    if (out) {
      process.stdout.write(out.endsWith("\n") ? out : `${out}\n`);
    } else {
      process.stdout.write("No non-identity differences between Stable and Alpha.\n");
    }
    return 0;
  }

  if (command === "promote" || command === "pull") {
    const fn = command === "promote" ? promoteAlpha : pullStable;
    const res = fn({
      repoRoot: opts.repoRoot,
      modules,
      file: opts.file,
      dryRun: opts.dryRun,
      allowDelete: opts.delete,
      allowDeps: opts.allowDeps,
    });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else {
      process.stdout.write(formatSyncSummary(res));
    }
    return res.conflicts.length > 0 ? 2 : 0;
  }

  if (command === "check") {
    const res = checkIdentities({ repoRoot: opts.repoRoot });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } else if (res.ok) {
      process.stdout.write(
        `Alpha identity check passed (stable files verified: ${res.checkedStable.length}, ` +
          `alpha files verified: ${res.checkedAlpha.length}, alpha materialized: ${res.alphaMaterialized}).\n`,
      );
    } else {
      process.stderr.write(`Alpha identity check FAILED (${res.errors.length} violation(s)):\n`);
      for (const err of res.errors) {
        process.stderr.write(`  - ${err}\n`);
      }
    }
    return res.ok ? 0 : 1;
  }

  throw new Error(`Unknown command "${command}". Run with --help to see available commands.`);
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  try {
    const exitCode = runCli(process.argv.slice(2));
    process.exit(exitCode);
  } catch (err) {
    process.stderr.write(`alpha-sync error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
