#!/usr/bin/env node
/**
 * Single-command version bump and consistency checker for all Agents Anywhere v3 components.
 *
 * Usage:
 *   node scripts/bump-v3-version.mjs --check
 *   node scripts/bump-v3-version.mjs <semver> [--ios-build <N>] [--dry-run]
 *
 * Examples:
 *   node scripts/bump-v3-version.mjs --check
 *   node scripts/bump-v3-version.mjs 3.0.0-beta.8
 *   node scripts/bump-v3-version.mjs 3.0.0 --ios-build 10 --dry-run
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([a-zA-Z]+)(?:\.(\d+))?)?$/;

export function parseV3Semver(version) {
  const m = SEMVER_RE.exec(version);
  if (!m) {
    throw new Error(
      `Invalid v3 SemVer '${version}'. Expected X.Y.Z or X.Y.Z-(alpha|beta|rc).N (e.g. 3.0.0-beta.8 or 3.0.0).`,
    );
  }
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  const preTag = (m[4] || "").toLowerCase();
  const preNum = m[5] ? Number(m[5]) : 0;
  if (preTag && !["alpha", "beta", "rc"].includes(preTag)) {
    throw new Error(`Unsupported prerelease channel '${preTag}' in '${version}' (expected alpha, beta, or rc).`);
  }
  if (preNum >= 1000) {
    throw new Error(`Prerelease number ${preNum} exceeds Android versionCode channel slot (< 1000).`);
  }
  // Exact formula shared with .github/workflows/release-v3.yml:
  //   3.0.0-beta.7 -> 300002007, 3.0.0 -> 300009000
  const channelOffset =
    !preTag ? 9000 : preTag === "alpha" ? 1000 : preTag === "beta" ? 2000 : preTag === "rc" ? 3000 : 4000;
  const androidVersionCode = major * 100_000_000 + minor * 1_000_000 + patch * 10_000 + channelOffset + preNum;
  return {
    raw: version,
    base: `${major}.${minor}.${patch}`,
    major,
    minor,
    patch,
    preTag,
    preNum,
    androidVersionCode,
  };
}

function readRel(relPath, repoRoot = REPO_ROOT) {
  return fs.readFileSync(path.join(repoRoot, relPath), "utf8");
}

function writeRel(relPath, content, dryRun, repoRoot = REPO_ROOT) {
  if (!dryRun) {
    fs.writeFileSync(path.join(repoRoot, relPath), content, "utf8");
  }
}

function extractSingle(relPath, regex, label, repoRoot = REPO_ROOT) {
  const text = readRel(relPath, repoRoot);
  const m = regex.exec(text);
  if (!m?.[1]) {
    throw new Error(`Failed to locate ${label} in ${relPath}`);
  }
  return m[1];
}

function extractAll(relPath, regex, label, repoRoot = REPO_ROOT) {
  const text = readRel(relPath, repoRoot);
  const values = [...text.matchAll(regex)].map((m) => m[1]);
  if (values.length === 0) {
    throw new Error(`Failed to locate ${label} in ${relPath}`);
  }
  return values;
}

export function readCurrentVersions(repoRoot = REPO_ROOT) {
  const connPkg = JSON.parse(readRel("connector-v3/package.json", repoRoot)).version;
  const connTs = extractSingle(
    "connector-v3/src/common/version.ts",
    /export const CONNECTOR_VERSION = "([^"]+)";/,
    "CONNECTOR_VERSION",
    repoRoot,
  );
  const deskPkg = JSON.parse(readRel("desktop-v3/package.json", repoRoot)).version;
  const deskExpected = extractSingle(
    "desktop-v3/src/main/connector-supervisor.ts",
    /export const EXPECTED_CONNECTOR_VERSION = "([^"]+)";/,
    "EXPECTED_CONNECTOR_VERSION",
    repoRoot,
  );
  const webPkg = JSON.parse(readRel("web-v3/package.json", repoRoot)).version;
  const serverPy = extractSingle(
    "server-v3/pyproject.toml",
    /^version\s*=\s*"([^"]+)"/m,
    "server-v3 pyproject version",
    repoRoot,
  );
  const androidVersionName = extractSingle(
    "android-v3/app/build.gradle.kts",
    /val resolvedVersionName = resolveBuildOption\([^\n]+\)\s*\?:\s*"([^"]+)"/,
    "Android resolvedVersionName",
    repoRoot,
  );
  const androidVersionCode = Number(
    extractSingle(
      "android-v3/app/build.gradle.kts",
      /val resolvedVersionCode = resolveBuildOption\([\s\S]*?\}\s*\?:\s*(\d+)/,
      "Android resolvedVersionCode",
      repoRoot,
    ),
  );
  const iosDisplayVersion = extractSingle(
    "ios-v3/Info.plist",
    /<key>AADisplayVersion<\/key>\s*<string>([^<]+)<\/string>/,
    "iOS AADisplayVersion",
    repoRoot,
  );
  const iosBuildNumbers = extractAll(
    "ios-v3/AgentsAnywhere.xcodeproj/project.pbxproj",
    /CURRENT_PROJECT_VERSION = (\d+);/g,
    "iOS CURRENT_PROJECT_VERSION",
    repoRoot,
  ).map(Number);
  const iosMarketingVersions = extractAll(
    "ios-v3/AgentsAnywhere.xcodeproj/project.pbxproj",
    /MARKETING_VERSION = ([^;]+);/g,
    "iOS MARKETING_VERSION",
    repoRoot,
  );
  const orchesVersionRel = "orches-cli/internal/version/version.go";
  const orchesVersion = fs.existsSync(path.join(repoRoot, orchesVersionRel))
    ? extractSingle(
        orchesVersionRel,
        /var Version = "([^"]+)"/,
        "Orches Version",
        repoRoot,
      )
    : null;

  return {
    connPkg,
    connTs,
    deskPkg,
    deskExpected,
    webPkg,
    serverPy,
    androidVersionName,
    androidVersionCode,
    iosDisplayVersion,
    iosBuildNumbers,
    iosMarketingVersions,
    orchesVersion,
  };
}

export function checkVersionConsistency(repoRoot = REPO_ROOT) {
  const cur = readCurrentVersions(repoRoot);
  const parsed = parseV3Semver(cur.connPkg);
  const errors = [];

  const expectEq = (label, actual, expected) => {
    if (actual !== expected) {
      errors.push(`${label}: expected '${expected}', got '${actual}'`);
    }
  };

  expectEq("connector-v3/src/common/version.ts (CONNECTOR_VERSION)", cur.connTs, parsed.raw);
  expectEq("desktop-v3/package.json (version)", cur.deskPkg, parsed.raw);
  expectEq("desktop-v3/src/main/connector-supervisor.ts (EXPECTED_CONNECTOR_VERSION)", cur.deskExpected, parsed.raw);
  expectEq("web-v3/package.json (version)", cur.webPkg, parsed.raw);
  expectEq("android-v3/app/build.gradle.kts (resolvedVersionName)", cur.androidVersionName, parsed.raw);
  expectEq("android-v3/app/build.gradle.kts (resolvedVersionCode)", cur.androidVersionCode, parsed.androidVersionCode);
  expectEq("ios-v3/Info.plist (AADisplayVersion)", cur.iosDisplayVersion, parsed.raw);
  if (cur.orchesVersion !== null) {
    expectEq("orches-cli/internal/version/version.go (Version)", cur.orchesVersion, parsed.raw);
  }

  const serverBase = cur.serverPy.replace(/(?:a|b|rc|\.dev|\.post)\d*$/i, "");
  expectEq("server-v3/pyproject.toml (base X.Y.Z)", serverBase, parsed.base);

  const uniqueIosBuilds = [...new Set(cur.iosBuildNumbers)];
  if (uniqueIosBuilds.length !== 1) {
    errors.push(
      `ios-v3/AgentsAnywhere.xcodeproj/project.pbxproj CURRENT_PROJECT_VERSION mismatch across targets: ${cur.iosBuildNumbers.join(", ")}`,
    );
  }
  const uniqueMarketing = [...new Set(cur.iosMarketingVersions)];
  if (uniqueMarketing.length !== 1 || uniqueMarketing[0] !== parsed.base) {
    errors.push(
      `ios-v3/AgentsAnywhere.xcodeproj/project.pbxproj MARKETING_VERSION expected '${parsed.base}' across all targets, got: ${uniqueMarketing.join(", ")}`,
    );
  }

  return { ok: errors.length === 0, version: parsed.raw, androidVersionCode: parsed.androidVersionCode, iosBuild: uniqueIosBuilds[0], errors };
}

function replaceRequired(relPath, regex, replacement, label, dryRun) {
  const before = readRel(relPath);
  if (!regex.test(before)) {
    throw new Error(`Could not match ${label} in ${relPath}`);
  }
  const after = before.replace(regex, replacement);
  writeRel(relPath, after, dryRun);
  return before !== after;
}

function bumpAll(targetVersion, { iosBuildOverride, dryRun }) {
  const next = parseV3Semver(targetVersion);
  const cur = readCurrentVersions();
  const maxCurrentIosBuild = Math.max(...cur.iosBuildNumbers);
  const nextIosBuild =
    iosBuildOverride !== undefined
      ? iosBuildOverride
      : cur.connPkg === next.raw
        ? maxCurrentIosBuild
        : maxCurrentIosBuild + 1;

  if (!Number.isInteger(nextIosBuild) || nextIosBuild <= 0) {
    throw new Error(`Invalid --ios-build value: ${nextIosBuild}`);
  }

  const changed = [];
  const record = (relPath, didChange) => {
    if (didChange) changed.push(relPath);
  };

  // 1. connector-v3/package.json
  record(
    "connector-v3/package.json",
    replaceRequired(
      "connector-v3/package.json",
      /("name":\s*"@anywhere-labs\/aa-connector-v3",\s*\n\s*"version":\s*")[^"]+(")/,
      `$1${next.raw}$2`,
      "connector-v3 package version",
      dryRun,
    ),
  );

  // 2. connector-v3/src/common/version.ts
  record(
    "connector-v3/src/common/version.ts",
    replaceRequired(
      "connector-v3/src/common/version.ts",
      /(export const CONNECTOR_VERSION = ")[^"]+(";)/,
      `$1${next.raw}$2`,
      "CONNECTOR_VERSION",
      dryRun,
    ),
  );

  // 3. desktop-v3/package.json
  record(
    "desktop-v3/package.json",
    replaceRequired(
      "desktop-v3/package.json",
      /("name":\s*"@anywhere-labs\/aa-desktop-v3",[\s\S]*?"version":\s*")[^"]+(")/,
      `$1${next.raw}$2`,
      "desktop-v3 package version",
      dryRun,
    ),
  );

  // 4. desktop-v3/src/main/connector-supervisor.ts
  {
    const relPath = "desktop-v3/src/main/connector-supervisor.ts";
    let text = readRel(relPath);
    const before = text;
    if (!/export const EXPECTED_CONNECTOR_VERSION = "[^"]+";/.test(text)) {
      throw new Error(`Could not match EXPECTED_CONNECTOR_VERSION in ${relPath}`);
    }
    text = text.replace(
      /(export const EXPECTED_CONNECTOR_VERSION = ")[^"]+(";)/,
      `$1${next.raw}$2`,
    );
    text = text.replace(
      /(Expected Connector version for attach compatibility \(default `)[^`]+(`\)\.)/,
      `$1${next.raw}$2`,
    );
    writeRel(relPath, text, dryRun);
    record(relPath, text !== before);
  }

  // 5. web-v3/package.json
  record(
    "web-v3/package.json",
    replaceRequired(
      "web-v3/package.json",
      /("name":\s*"@anywhere-labs\/web-v3",\s*\n\s*"version":\s*")[^"]+(")/,
      `$1${next.raw}$2`,
      "web-v3 package version",
      dryRun,
    ),
  );

  // 6. server-v3/pyproject.toml (only bump if X.Y.Z base changes; keep PEP 440 X.Y.Z clean)
  {
    const curServerBase = cur.serverPy.replace(/(?:a|b|rc|\.dev|\.post)\d*$/i, "");
    if (curServerBase !== next.base) {
      record(
        "server-v3/pyproject.toml",
        replaceRequired(
          "server-v3/pyproject.toml",
          /^(version\s*=\s*")[^"]+(")/m,
          `$1${next.base}$2`,
          "server-v3 version",
          dryRun,
        ),
      );
    }
  }

  // 7. android-v3/app/build.gradle.kts
  {
    const relPath = "android-v3/app/build.gradle.kts";
    let text = readRel(relPath);
    const before = text;
    const nameRe = /(val resolvedVersionName = resolveBuildOption\([^\n]+\)\s*\?:\s*")[^"]+(")/;
    const codeRe = /(val resolvedVersionCode = resolveBuildOption\([\s\S]*?\}\s*\?:\s*)\d+/;
    if (!nameRe.test(text) || !codeRe.test(text)) {
      throw new Error(`Could not match Android version defaults in ${relPath}`);
    }
    text = text.replace(nameRe, `$1${next.raw}$2`);
    text = text.replace(codeRe, `$1${next.androidVersionCode}`);
    writeRel(relPath, text, dryRun);
    record(relPath, text !== before);
  }

  // 8. ios-v3/Info.plist
  record(
    "ios-v3/Info.plist",
    replaceRequired(
      "ios-v3/Info.plist",
      /(<key>AADisplayVersion<\/key>\s*<string>)[^<]+(<\/string>)/,
      `$1${next.raw}$2`,
      "iOS AADisplayVersion",
      dryRun,
    ),
  );

  // 9. ios-v3/AgentsAnywhere.xcodeproj/project.pbxproj
  {
    const relPath = "ios-v3/AgentsAnywhere.xcodeproj/project.pbxproj";
    let text = readRel(relPath);
    const before = text;
    text = text.replace(/CURRENT_PROJECT_VERSION = \d+;/g, `CURRENT_PROJECT_VERSION = ${nextIosBuild};`);
    text = text.replace(/MARKETING_VERSION = [^;]+;/g, `MARKETING_VERSION = ${next.base};`);
    writeRel(relPath, text, dryRun);
    record(relPath, text !== before);
  }

  // 10. orches-cli/internal/version/version.go (optional once Go orches-cli is retired)
  if (fs.existsSync(path.join(REPO_ROOT, "orches-cli/internal/version/version.go"))) {
    record(
      "orches-cli/internal/version/version.go",
      replaceRequired(
        "orches-cli/internal/version/version.go",
        /(var Version = ")[^"]+(")/,
        `$1${next.raw}$2`,
        "Orches Version",
        dryRun,
      ),
    );
  }

  return { next, nextIosBuild, changed };
}

function main() {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes("-h") || args.includes("--help")) {
    console.log(
      [
        "Usage:",
        "  node scripts/bump-v3-version.mjs --check",
        "  node scripts/bump-v3-version.mjs <semver> [--ios-build <N>] [--dry-run]",
      ].join("\n"),
    );
    process.exit(args.length === 0 ? 2 : 0);
  }

  if (args.includes("--check")) {
    const res = checkVersionConsistency();
    if (!res.ok) {
      console.error("v3 version consistency check FAILED:");
      for (const err of res.errors) console.error(`  - ${err}`);
      process.exit(1);
    }
    console.log(
      `v3 version consistency check passed: version=${res.version}, androidVersionCode=${res.androidVersionCode}, iosBuild=${res.iosBuild}`,
    );
    return;
  }

  let targetVersion = null;
  let iosBuildOverride;
  let dryRun = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--ios-build") {
      const val = args[++i];
      if (!val || !/^\d+$/.test(val)) {
        throw new Error("--ios-build requires a positive integer");
      }
      iosBuildOverride = Number(val);
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else if (targetVersion === null) {
      targetVersion = arg;
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }

  if (!targetVersion) {
    throw new Error("Missing target SemVer argument.");
  }

  const { next, nextIosBuild, changed } = bumpAll(targetVersion, { iosBuildOverride, dryRun });
  const prefix = dryRun ? "[dry-run] Would bump" : "Bumped";
  console.log(
    `${prefix} all v3 components to ${next.raw} (base=${next.base}, androidVersionCode=${next.androidVersionCode}, iosBuild=${nextIosBuild})`,
  );
  for (const rel of changed) {
    console.log(`  - ${rel}`);
  }

  if (!dryRun) {
    const check = checkVersionConsistency();
    if (!check.ok) {
      console.error("Post-bump consistency check FAILED:");
      for (const err of check.errors) console.error(`  - ${err}`);
      process.exit(1);
    }
    console.log("\nNext steps before tagging:");
    console.log(`  1. Add changelog/${next.raw}/changelog.md (+ changelog.en.md) and update CHANGELOG.md`);
    console.log(`  2. Run: (cd web-v3 && corepack yarn changelog:generate && corepack yarn changelog:check)`);
    console.log(`  3. Add docs/releases/${next.raw}.md`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (err) {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
