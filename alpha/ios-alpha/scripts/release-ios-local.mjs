#!/usr/bin/env node
/**
 * Local macOS release & App Store Connect automation script for Agents Anywhere iOS / iPadOS v3.
 *
 * iOS builds & uploads intentionally run on a local Mac (not CI) so Xcode 26/27 Liquid Glass SDKs,
 * automatic App Store Distribution signing, and instant TestFlight feedback work without CI queue delays.
 *
 * Pipeline:
 *   1. Load credentials from environment or `.env.release.local` (ASC API Key `.p8`, Team ID, Bundle ID)
 *   2. Optionally verify ASC API access & inspect current app / builds / TestFlight groups (`--check-asc`)
 *   3. Build fresh `web-v3/out-mobile` embed bundle & run `./ios-v3/scripts/preflight-release.sh`
 *   4. Archive Release `AgentsAnywhere.xcarchive` with automatic signing via ASC API Key
 *   5. Export & upload to App Store Connect (`xcodebuild -exportArchive`, `destination=upload`)
 *   6. Poll App Store Connect until build state is `VALID`, write bilingual TestFlight "What to Test" notes,
 *      distribute to TestFlight beta groups (`--distribute`), and optionally prepare/submit App Store version
 *
 * Usage:
 *   node ios-v3/scripts/release-ios-local.mjs --check-asc
 *   node ios-v3/scripts/release-ios-local.mjs --archive-only
 *   node ios-v3/scripts/release-ios-local.mjs --upload --wait --distribute "Public Beta"
 *   node ios-v3/scripts/release-ios-local.mjs --upload --wait --prepare-appstore [--submit-appstore]
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  AscClient,
  buildExportOptionsPlist,
  computeNextBuildNumber,
  extractReleaseNotesFromChangelog,
} from "./asc-api.mjs";

const IOS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const IS_ALPHA_DIR = basename(IOS_DIR).endsWith("-alpha") || basename(dirname(IOS_DIR)) === "alpha";
const REPO_ROOT = IS_ALPHA_DIR ? resolve(IOS_DIR, "..", "..") : resolve(IOS_DIR, "..");
const WEB_REL = IS_ALPHA_DIR ? "alpha/web-alpha" : "web-v3";
const WEB_DIR = join(REPO_ROOT, ...WEB_REL.split("/"));
const BOOTSTRAP_SCRIPT = join(IOS_DIR, "scripts", "bootstrap.sh");
const PREFLIGHT_SCRIPT = join(IOS_DIR, "scripts", "preflight-release.sh");
const XCODEPROJ = join(IOS_DIR, "AgentsAnywhere.xcodeproj");
const PBXPROJ = join(XCODEPROJ, "project.pbxproj");
const INFO_PLIST = join(IOS_DIR, "Info.plist");
const BASE_XCCONFIG = join(IOS_DIR, "Config", "Base.xcconfig");
const LOCAL_XCCONFIG = join(IOS_DIR, "Config", "LocalSigning.xcconfig");

function log(message) {
  console.log(`[release-ios-local] ${message}`);
}

function fail(message) {
  console.error(`[release-ios-local] ERROR: ${message}`);
  process.exit(1);
}

function run(command, args, opts = {}) {
  const result = spawnSync(command, args, {
    cwd: opts.cwd ?? REPO_ROOT,
    env: opts.env ?? process.env,
    stdio: opts.capture ? ["ignore", "pipe", "pipe"] : "inherit",
    encoding: opts.capture ? "utf8" : undefined,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = opts.capture ? `\n${result.stderr || result.stdout || ""}` : "";
    throw new Error(`${command} ${args.join(" ")} exited with ${result.status ?? "null"}${detail}`);
  }
  return opts.capture ? (result.stdout ?? "") : "";
}

export function runStreamingCapture(command, args, opts = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, {
      cwd: opts.cwd ?? REPO_ROOT,
      env: opts.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const maxCaptureBytes = 256 * 1024;
    let output = "";
    const append = (chunk) => {
      const text = chunk.toString("utf8");
      if (output.length < maxCaptureBytes) {
        output += text.slice(0, maxCaptureBytes - output.length);
      }
    };
    child.stdout.on("data", (chunk) => {
      process.stdout.write(chunk);
      append(chunk);
    });
    child.stderr.on("data", (chunk) => {
      process.stderr.write(chunk);
      append(chunk);
    });
    child.on("error", rejectPromise);
    child.on("close", (code, signal) => {
      resolvePromise({ status: code, signal, output });
    });
  });
}

export function shouldRetryExportWithoutAscKey(output) {
  const text = String(output ?? "");
  return (
    /Cloud signing permission error/i.test(text) ||
    /does not have permission to create iOS Distribution certificates/i.test(text) ||
    /No signing certificate\s+"iOS Distribution"\s+found/i.test(text) ||
    /Cloud Managed Distribution Certificate/i.test(text)
  );
}

export function buildExportArchiveArgs({ archivePath, exportPlistPath, exportDir, asc, useAscKey = true }) {
  return [
    "-exportArchive",
    "-archivePath",
    archivePath,
    "-exportOptionsPlist",
    exportPlistPath,
    "-exportPath",
    exportDir,
    "-allowProvisioningUpdates",
    ...(useAscKey && asc?.ready ? buildXcodeAuthArgs(asc) : []),
  ];
}

export function parseEnvFile(content) {
  const out = {};
  for (const rawLine of String(content ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!match) continue;
    const [, key, rawVal] = match;
    let val = rawVal.trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

export function parseXcconfig(content) {
  const out = {};
  for (const rawLine of String(content ?? "").split(/\r?\n/)) {
    const line = rawLine.replace(/\/\/.*$/, "").trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    out[match[1]] = match[2].trim();
  }
  return out;
}

function loadReleaseEnv(baseEnv) {
  const env = { ...baseEnv };
  const envFile = join(REPO_ROOT, ".env.release.local");
  if (existsSync(envFile)) {
    const parsed = parseEnvFile(readFileSync(envFile, "utf8"));
    for (const [k, v] of Object.entries(parsed)) {
      if (!(k in env) || !env[k]) env[k] = v;
    }
  }
  if (!env.DEVELOPER_DIR && existsSync("/Applications/Xcode.app/Contents/Developer")) {
    env.DEVELOPER_DIR = "/Applications/Xcode.app/Contents/Developer";
  }
  return env;
}

function expandHome(filePath) {
  if (!filePath) return filePath;
  if (filePath.startsWith("~/")) return join(homedir(), filePath.slice(2));
  return filePath;
}

function readIosProjectMeta() {
  const pbx = readFileSync(PBXPROJ, "utf8");
  const marketingMatches = [...pbx.matchAll(/MARKETING_VERSION\s*=\s*([^;\n]+);/g)].map((m) => m[1].trim());
  const buildMatches = [...pbx.matchAll(/CURRENT_PROJECT_VERSION\s*=\s*([^;\n]+);/g)].map((m) => m[1].trim());
  const marketingVersion = marketingMatches[0] || "3.0.0";
  const buildNumber = buildMatches[0] || "1";

  let displayVersion = marketingVersion;
  if (existsSync(INFO_PLIST)) {
    const plist = readFileSync(INFO_PLIST, "utf8");
    const m = /<key>AADisplayVersion<\/key>\s*<string>([^<]+)<\/string>/.exec(plist);
    if (m) displayVersion = m[1].trim();
  }

  const baseCfg = existsSync(BASE_XCCONFIG) ? parseXcconfig(readFileSync(BASE_XCCONFIG, "utf8")) : {};
  const localCfg = existsSync(LOCAL_XCCONFIG) ? parseXcconfig(readFileSync(LOCAL_XCCONFIG, "utf8")) : {};
  const teamId = localCfg.DEVELOPMENT_TEAM || baseCfg.DEVELOPMENT_TEAM || "";
  const bundleId = localCfg.AA_BUNDLE_ID_PREFIX || baseCfg.AA_BUNDLE_ID_PREFIX || "com.agentsanywhere.app";

  return { marketingVersion, buildNumber, displayVersion, teamId, bundleId };
}

/**
 * Resolve App Store Connect API credentials from env vars and standard `~/.appstoreconnect/private_keys/` locations.
 */
export function resolveAscCredentials(env, tempDir) {
  const keyId = (env.ASC_KEY_ID || env.APPLE_API_KEY_ID || "").trim();
  const issuerId = (env.ASC_ISSUER_ID || env.APPLE_API_ISSUER || "").trim();
  let keyPath = expandHome((env.ASC_PRIVATE_KEY_PATH || env.APPLE_API_KEY_PATH || env.APPLE_API_KEY || "").trim());
  let privateKeyPem = "";

  // Support inline PEM or base64 PEM in env (written to a 0600 temp file for xcodebuild -authenticationKeyPath).
  if (env.ASC_PRIVATE_KEY_BASE64) {
    privateKeyPem = Buffer.from(env.ASC_PRIVATE_KEY_BASE64.trim(), "base64").toString("utf8");
  } else if (keyPath && keyPath.includes("BEGIN PRIVATE KEY")) {
    privateKeyPem = keyPath.replace(/\\n/g, "\n");
    keyPath = "";
  }

  if (!privateKeyPem && keyPath && existsSync(keyPath)) {
    privateKeyPem = readFileSync(keyPath, "utf8");
  }

  if (!privateKeyPem && keyId) {
    const defaultLocations = [
      join(homedir(), ".appstoreconnect", "private_keys", `AuthKey_${keyId}.p8`),
      join(homedir(), ".private_keys", `AuthKey_${keyId}.p8`),
    ];
    for (const candidate of defaultLocations) {
      if (existsSync(candidate)) {
        keyPath = candidate;
        privateKeyPem = readFileSync(candidate, "utf8");
        break;
      }
    }
  }

  if (privateKeyPem && (!keyPath || !existsSync(keyPath)) && tempDir) {
    mkdirSync(tempDir, { recursive: true, mode: 0o700 });
    keyPath = join(tempDir, `AuthKey_${keyId || "asc"}.p8`);
    writeFileSync(keyPath, privateKeyPem, { mode: 0o600 });
  }

  return {
    keyId,
    issuerId,
    keyPath: keyPath && existsSync(keyPath) ? resolve(keyPath) : "",
    privateKeyPem,
    ready: Boolean(keyId && issuerId && privateKeyPem && keyPath && existsSync(keyPath)),
  };
}

export function parseArgs(argv) {
  const opts = {
    checkAsc: false,
    dryRun: false,
    archiveOnly: false,
    upload: false,
    wait: false,
    distributeGroups: [],
    betaReview: true,
    prepareAppStore: false,
    submitAppStore: false,
    releaseType: "MANUAL",
    skipWebBuild: false,
    skipPreflight: false,
    skipArchive: false,
    xcodeAccountExport: false,
    buildNumber: null,
    autoBumpBuild: false,
    bundleId: null,
    teamId: null,
    archivePath: null,
    notesZh: null,
    notesEn: null,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check-asc") {
      opts.checkAsc = true;
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--archive-only") {
      opts.archiveOnly = true;
    } else if (arg === "--upload") {
      opts.upload = true;
    } else if (arg === "--wait") {
      opts.wait = true;
    } else if (arg === "--distribute") {
      const raw = argv[++i] ?? "";
      for (const name of raw.split(",")) {
        const trimmed = name.trim();
        if (trimmed) opts.distributeGroups.push(trimmed);
      }
      opts.wait = true;
    } else if (arg === "--no-beta-review") {
      opts.betaReview = false;
    } else if (arg === "--prepare-appstore") {
      opts.prepareAppStore = true;
      opts.wait = true;
    } else if (arg === "--submit-appstore") {
      opts.submitAppStore = true;
      opts.prepareAppStore = true;
      opts.wait = true;
    } else if (arg === "--release-type") {
      const next = (argv[++i] ?? "").toUpperCase();
      if (!["MANUAL", "AFTER_APPROVAL"].includes(next)) {
        fail(`--release-type must be MANUAL or AFTER_APPROVAL (got ${next})`);
      }
      opts.releaseType = next;
    } else if (arg === "--skip-web-build") {
      opts.skipWebBuild = true;
    } else if (arg === "--skip-preflight") {
      opts.skipPreflight = true;
    } else if (arg === "--skip-archive") {
      opts.skipArchive = true;
    } else if (arg === "--xcode-account-export") {
      opts.xcodeAccountExport = true;
    } else if (arg === "--build-number") {
      opts.buildNumber = argv[++i] ?? null;
    } else if (arg === "--auto-bump-build") {
      opts.autoBumpBuild = true;
    } else if (arg === "--bundle-id") {
      opts.bundleId = argv[++i] ?? null;
    } else if (arg === "--team-id") {
      opts.teamId = argv[++i] ?? null;
    } else if (arg === "--archive-path") {
      opts.archivePath = argv[++i] ?? null;
    } else if (arg === "--notes-zh") {
      opts.notesZh = argv[++i] ?? null;
    } else if (arg === "--notes-en") {
      opts.notesEn = argv[++i] ?? null;
    } else if (arg === "-h" || arg === "--help") {
      printUsage();
      process.exit(0);
    } else {
      fail(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function printUsage() {
  console.log(
    [
      "Usage: node ios-v3/scripts/release-ios-local.mjs [options]",
      "",
      "Modes:",
      "  --check-asc                 Verify ASC API Key auth and inspect app, recent builds & TestFlight groups",
      "  --dry-run                   Validate config, versions, and ExportOptions.plist without archiving/uploading",
      "  --archive-only              Build out-mobile, run preflight, and create signed Release .xcarchive only",
      "  --upload                    Archive, export, and upload directly to App Store Connect / TestFlight",
      "  --wait                      Poll App Store Connect after upload until build processingState == VALID",
      '  --distribute "<g1,g2>"      Add processed build to TestFlight beta groups, set What-to-Test & submit Beta Review',
      "  --no-beta-review            Skip Beta App Review submission when distributing to external groups",
      "  --prepare-appstore          Ensure editable App Store version exists, attach build, and update Whats New",
      "  --submit-appstore           Also submit the prepared App Store version to App Review (implies --prepare-appstore)",
      "",
      "Options:",
      "  --build-number <N>          Override CURRENT_PROJECT_VERSION at archive time",
      "  --auto-bump-build           Query ASC for highest build number of current MARKETING_VERSION and use max + 1",
      "  --bundle-id <id>            Override AA_BUNDLE_ID_PREFIX (default: from xcconfig, com.agentsanywhere.app)",
      "  --team-id <TEAM_ID>         Override DEVELOPMENT_TEAM (default: from LocalSigning.xcconfig / env)",
      "  --archive-path <path>       Custom output .xcarchive path (default: ios-v3/build/AgentsAnywhere-<ver>-b<N>.xcarchive)",
      "  --release-type <mode>       App Store release type: MANUAL (default) | AFTER_APPROVAL",
      "  --notes-zh <text>           Override Simplified Chinese What-to-Test / Whats New text",
      "  --notes-en <text>           Override English What-to-Test / Whats New text",
      "  --skip-web-build            Reuse existing web-v3/out-mobile without running mobile:build",
      "  --skip-preflight            Skip ./ios-v3/scripts/preflight-release.sh",
      "  --skip-archive              Reuse an existing .xcarchive (skips web build, preflight, and archive)",
      "  --xcode-account-export      Export/upload with Xcode's signed-in Apple ID instead of ASC API Key flags",
      "",
      "Environment (.env.release.local is auto-loaded when present):",
      "  ASC_KEY_ID / APPLE_API_KEY_ID         10-char App Store Connect API Key ID",
      "  ASC_ISSUER_ID / APPLE_API_ISSUER      UUID App Store Connect Issuer ID",
      "  ASC_PRIVATE_KEY_PATH / APPLE_API_KEY  Path to AuthKey_<KEY_ID>.p8 (or auto-discovered in ~/.appstoreconnect/private_keys/)",
      "  DEVELOPMENT_TEAM / APPLE_TEAM_ID      10-char Apple Developer Team ID",
      "  AA_IOS_BUNDLE_ID                      Optional bundle ID override (defaults to com.agentsanywhere.app)",
      "  AA_IOS_TESTFLIGHT_GROUPS              Optional default comma-separated TestFlight group names",
    ].join("\n"),
  );
}

function buildXcodeAuthArgs(asc) {
  if (!asc.ready) return [];
  return [
    "-authenticationKeyPath",
    asc.keyPath,
    "-authenticationKeyID",
    asc.keyId,
    "-authenticationKeyIssuerID",
    asc.issuerId,
  ];
}

/**
 * Resolve requested TestFlight beta groups by exact group ID, `external:<name>` / `internal:<name>`,
 * or bare group name. When both an internal and an external group share the same bare name (e.g. "AA"),
 * prefer the external group so public-link distribution is never silently shadowed by an internal group.
 */
export function resolveBetaGroups(allGroups, wantedSpecs) {
  const matched = [];
  const seenIds = new Set();
  const notes = [];

  const formatAvailable = () =>
    allGroups
      .map((g) => {
        const kind = g.attributes?.isInternalGroup ? "internal" : "external";
        return `"${g.attributes?.name || g.id}" (${kind}, id=${g.id})`;
      })
      .join(", ");

  for (const rawSpec of wantedSpecs) {
    const spec = String(rawSpec ?? "").trim();
    if (!spec) continue;

    // 1. Exact group ID match
    const byId = allGroups.find((g) => g.id === spec);
    if (byId) {
      if (!seenIds.has(byId.id)) {
        seenIds.add(byId.id);
        matched.push(byId);
      }
      continue;
    }

    // 2. Explicit scope prefix: `external:<name>` or `internal:<name>`
    const prefixMatch = /^(external|internal):(.+)$/i.exec(spec);
    if (prefixMatch) {
      const wantInternal = prefixMatch[1].toLowerCase() === "internal";
      const targetName = prefixMatch[2].trim().toLowerCase();
      const hit = allGroups.find(
        (g) => Boolean(g.attributes?.isInternalGroup) === wantInternal && g.attributes?.name?.toLowerCase() === targetName,
      );
      if (!hit) {
        throw new Error(`TestFlight group "${spec}" not found. Available groups: ${formatAvailable() || "(none)"}`);
      }
      if (!seenIds.has(hit.id)) {
        seenIds.add(hit.id);
        matched.push(hit);
      }
      continue;
    }

    // 3. Bare name match (prefer external group when internal + external share the same name)
    const lower = spec.toLowerCase();
    const candidates = allGroups.filter((g) => g.attributes?.name?.toLowerCase() === lower);
    if (candidates.length === 0) {
      throw new Error(`TestFlight group "${spec}" not found. Available groups: ${formatAvailable() || "(none)"}`);
    }

    const externalCandidates = candidates.filter((g) => !g.attributes?.isInternalGroup);
    const chosen = externalCandidates.length > 0 ? externalCandidates[0] : candidates[0];
    if (candidates.length > 1 && externalCandidates.length > 0) {
      const skipped = candidates
        .filter((g) => g.id !== chosen.id)
        .map((g) => `${g.attributes?.isInternalGroup ? "internal" : "external"}:${g.id}`)
        .join(", ");
      notes.push(
        `Multiple TestFlight groups named "${spec}" found; selected external group (${chosen.id}) and skipped ${skipped}. Pass an explicit group ID or "internal:${spec}" to target another group.`,
      );
    }

    if (!seenIds.has(chosen.id)) {
      seenIds.add(chosen.id);
      matched.push(chosen);
    }
  }

  return { matched, notes };
}

async function main() {
  if (process.platform !== "darwin") {
    fail("release-ios-local.mjs must run on macOS with Xcode installed.");
  }

  const opts = parseArgs(process.argv.slice(2));
  const env = loadReleaseEnv(process.env);
  const meta = readIosProjectMeta();

  const teamId = (opts.teamId || env.DEVELOPMENT_TEAM || env.APPLE_TEAM_ID || meta.teamId || "").trim();
  const bundleId = (opts.bundleId || env.AA_IOS_BUNDLE_ID || meta.bundleId || "com.agentsanywhere.app").trim();
  const distributeGroups =
    opts.distributeGroups.length > 0
      ? opts.distributeGroups
      : String(env.AA_IOS_TESTFLIGHT_GROUPS || "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);

  const tempWorkDir = join(tmpdir(), `aa-ios-release-${Date.now()}`);
  const asc = resolveAscCredentials(env, tempWorkDir);

  try {
    log(`Target App: ${bundleId} | Version: ${meta.marketingVersion} (${meta.displayVersion}) | Local Build: ${meta.buildNumber} | Team: ${teamId || "(unset)"}`);
    log(`ASC API Key: ${asc.ready ? `ready (keyId=${asc.keyId}, issuerId=${asc.issuerId.slice(0, 8)}…)` : "not configured"}`);

    const needsAscApi = opts.checkAsc || opts.autoBumpBuild || opts.wait || opts.prepareAppStore || distributeGroups.length > 0;
    if (needsAscApi && !asc.ready) {
      fail(
        "App Store Connect API Key is required for this mode. Set ASC_KEY_ID, ASC_ISSUER_ID, and ASC_PRIVATE_KEY_PATH (or place AuthKey_<KEY_ID>.p8 in ~/.appstoreconnect/private_keys/ and configure .env.release.local).",
      );
    }

    const client = asc.ready
      ? new AscClient({
          keyId: asc.keyId,
          issuerId: asc.issuerId,
          privateKeyPem: asc.privateKeyPem,
        })
      : null;

    let app = null;
    if (client && (opts.checkAsc || needsAscApi)) {
      log(`Querying App Store Connect for bundle ID "${bundleId}"...`);
      app = await client.findAppByBundleId(bundleId);
      if (!app) {
        fail(`App with bundleId "${bundleId}" not found in App Store Connect. Confirm the bundle ID and API Key permissions (App Manager).`);
      }
      log(`Found App: "${app.attributes?.name}" (App ID: ${app.id}, SKU: ${app.attributes?.sku || "—"})`);
    }

    if (opts.checkAsc && client && app) {
      const builds = await client.listBuilds({ appId: app.id, limit: 8 });
      log(`Recent builds (${builds.length}):`);
      for (const b of builds) {
        log(
          `  - build=${b.attributes?.version} state=${b.attributes?.processingState} uploaded=${b.attributes?.uploadedDate || "—"} expired=${Boolean(b.attributes?.expired)}`,
        );
      }
      const groups = await client.listBetaGroups(app.id);
      log(`TestFlight Beta Groups (${groups.length}):`);
      for (const g of groups) {
        const kind = g.attributes?.isInternalGroup ? "internal" : "external";
        const autoAll = g.attributes?.hasAccessToAllBuilds ? ", allBuilds=true" : "";
        const link = g.attributes?.publicLinkEnabled && g.attributes?.publicLink ? ` publicLink=${g.attributes.publicLink}` : "";
        log(`  - "${g.attributes?.name}" (${kind}${autoAll}, id=${g.id})${link}`);
      }
      return;
    }

    let effectiveBuildNumber = opts.buildNumber ? String(opts.buildNumber).trim() : meta.buildNumber;
    if (opts.autoBumpBuild && client && app) {
      const existing = await client.listBuilds({
        appId: app.id,
        marketingVersion: meta.marketingVersion,
        limit: 20,
      });
      effectiveBuildNumber = computeNextBuildNumber(existing, meta.buildNumber);
      log(`Auto-bumped build number for ${meta.marketingVersion} → ${effectiveBuildNumber}`);
    }

    const defaultNotes = extractReleaseNotesFromChangelog(REPO_ROOT, meta.displayVersion);
    const localizedNotes = {
      "zh-Hans": opts.notesZh || defaultNotes["zh-Hans"],
      "en-US": opts.notesEn || defaultNotes["en-US"],
    };

    const exportPlistXml = teamId
      ? buildExportOptionsPlist({
          teamId,
          method: "app-store-connect",
          destination: opts.upload ? "upload" : "export",
          signingStyle: "automatic",
          uploadSymbols: true,
          manageAppVersionAndBuildNumber: false,
        })
      : "";

    if (opts.dryRun) {
      log("Dry-run checks:");
      log(`  - Effective bundleId: ${bundleId}`);
      log(`  - Effective marketingVersion: ${meta.marketingVersion}`);
      log(`  - Effective buildNumber: ${effectiveBuildNumber}`);
      log(`  - Signing Team ID: ${teamId || "(MISSING — set DEVELOPMENT_TEAM)"}`);
      log(`  - TestFlight groups: ${distributeGroups.length ? distributeGroups.join(", ") : "(none)"}`);
      log(`  - Notes zh-Hans (${localizedNotes["zh-Hans"].length} chars): ${localizedNotes["zh-Hans"].slice(0, 80)}…`);
      log(`  - Notes en-US (${localizedNotes["en-US"].length} chars): ${localizedNotes["en-US"].slice(0, 80)}…`);
      if (exportPlistXml) {
        log("  - ExportOptions.plist generated cleanly.");
      }
      log("Dry-run complete (no build or upload executed).");
      return;
    }

    if (!teamId) {
      fail("DEVELOPMENT_TEAM is not set. Configure ios-v3/Config/LocalSigning.xcconfig or pass --team-id <TEAM_ID>.");
    }
    if (!opts.archiveOnly && !opts.upload) {
      fail("Specify an action: --check-asc, --dry-run, --archive-only, or --upload.");
    }
    if (opts.upload && !asc.ready && !opts.xcodeAccountExport) {
      fail(
        "--upload requires App Store Connect API Key credentials (ASC_KEY_ID, ASC_ISSUER_ID, ASC_PRIVATE_KEY_PATH), or pass --xcode-account-export to use Xcode's signed-in Apple ID.",
      );
    }

    const buildDir = join(IOS_DIR, "build");
    const safeDisplay = meta.displayVersion.replace(/[^A-Za-z0-9._-]/g, "-");
    const archivePath = opts.archivePath
      ? resolve(opts.archivePath)
      : join(buildDir, `AgentsAnywhere-${safeDisplay}-b${effectiveBuildNumber}.xcarchive`);

    if (opts.skipArchive) {
      if (!existsSync(archivePath)) {
        fail(`--skip-archive specified, but archive was not found at ${archivePath}`);
      }
      log(`Reusing existing archive (--skip-archive): ${archivePath}`);
    } else {
      // 1. Ensure MeshCall Swift SDK is linked
      if (!existsSync(join(IOS_DIR, "Vendor", "meshcall-swift", "Package.swift"))) {
        log("Bootstrapping Vendor/meshcall-swift...");
        run(BOOTSTRAP_SCRIPT, ["--clone"], { env });
      }

      // 2. Build fresh mobile-embed static bundle (ensuring channel AAP submodule is up to date first)
      if (!opts.skipWebBuild) {
        const buildAapScript = join(REPO_ROOT, "scripts", "build-aap.mjs");
        if (existsSync(buildAapScript)) {
          log(`Ensuring AAP submodule is built for ${WEB_REL}...`);
          run(process.execPath, [buildAapScript, "--for-project", WEB_REL], { cwd: REPO_ROOT, env });
        }
        log(`Building fresh ${WEB_REL} mobile-embed bundle (out-mobile/)...`);
        run("corepack", ["yarn", "mobile:build"], {
          cwd: WEB_DIR,
          env: { ...env, AA_MOBILE_EMBED: "1" },
        });
      } else {
        log(`Skipping ${WEB_REL} mobile:build (--skip-web-build).`);
      }

      // 3. Run release pre-flight checks
      if (!opts.skipPreflight) {
        log(`Running ${PREFLIGHT_SCRIPT}...`);
        run(PREFLIGHT_SCRIPT, [], { env });
      } else {
        log("Skipping preflight-release.sh (--skip-preflight).");
      }

      // 4. Archive Release build
      mkdirSync(buildDir, { recursive: true });
      rmSync(archivePath, { recursive: true, force: true });

      const archiveArgs = [
        "-project",
        XCODEPROJ,
        "-scheme",
        "AgentsAnywhere",
        "-configuration",
        "Release",
        "-destination",
        "generic/platform=iOS",
        "-archivePath",
        archivePath,
        "-allowProvisioningUpdates",
        ...buildXcodeAuthArgs(asc),
        `DEVELOPMENT_TEAM=${teamId}`,
        `AA_BUNDLE_ID_PREFIX=${bundleId}`,
        `CURRENT_PROJECT_VERSION=${effectiveBuildNumber}`,
        "archive",
      ];
      log(`Archiving iOS Release → ${archivePath} ...`);
      run("xcodebuild", archiveArgs, { env });
      log(`Archive succeeded: ${archivePath}`);
    }

    if (opts.archiveOnly && !opts.upload) {
      log("Done (--archive-only).");
      return;
    }

    // 5. Export & upload directly to App Store Connect
    mkdirSync(tempWorkDir, { recursive: true, mode: 0o700 });
    const exportPlistPath = join(tempWorkDir, "ExportOptions.plist");
    const exportDir = join(tempWorkDir, "export");
    writeFileSync(exportPlistPath, exportPlistXml, "utf8");
    mkdirSync(exportDir, { recursive: true });

    const useAscKeyForExport = asc.ready && !opts.xcodeAccountExport;
    const exportArgs = buildExportArchiveArgs({
      archivePath,
      exportPlistPath,
      exportDir,
      asc,
      useAscKey: useAscKeyForExport,
    });
    log(
      useAscKeyForExport
        ? "Uploading signed archive to App Store Connect / TestFlight..."
        : "Uploading signed archive to App Store Connect / TestFlight (using Xcode Apple ID signing)...",
    );
    let exportRes = await runStreamingCapture("xcodebuild", exportArgs, { env });
    if (exportRes.status !== 0 && useAscKeyForExport && shouldRetryExportWithoutAscKey(exportRes.output)) {
      log(
        "ASC API Key lacks Cloud Managed Distribution certificate permission; retrying -exportArchive with Xcode's signed-in Apple ID...",
      );
      rmSync(exportDir, { recursive: true, force: true });
      mkdirSync(exportDir, { recursive: true });
      const fallbackArgs = buildExportArchiveArgs({
        archivePath,
        exportPlistPath,
        exportDir,
        asc,
        useAscKey: false,
      });
      exportRes = await runStreamingCapture("xcodebuild", fallbackArgs, { env });
    }
    if (exportRes.status !== 0) {
      throw new Error(`xcodebuild -exportArchive exited with ${exportRes.status ?? exportRes.signal ?? "null"}`);
    }
    log(`Upload accepted by App Store Connect for ${bundleId} ${meta.marketingVersion} (${effectiveBuildNumber}).`);

    if (!opts.wait && distributeGroups.length === 0 && !opts.prepareAppStore) {
      log("Upload complete. Pass --wait --distribute \"<Group>\" to automatically publish to TestFlight testers.");
      return;
    }

    // 6. Wait for Apple processing & run post-upload automation
    if (!client || !app) return;
    log(`Waiting for App Store Connect to process build ${meta.marketingVersion} (${effectiveBuildNumber})...`);
    const processedBuild = await client.waitForBuildProcessed({
      appId: app.id,
      marketingVersion: meta.marketingVersion,
      buildNumber: effectiveBuildNumber,
      onProgress: ({ state }) => log(`  Build processingState: ${state}`),
    });
    log(`Build processed and VALID (buildId=${processedBuild.id}).`);

    if (distributeGroups.length > 0) {
      log("Updating TestFlight 'What to Test' localized notes (zh-Hans, en-US)...");
      await client.setBetaBuildWhatToTest(processedBuild.id, localizedNotes);

      const allGroups = await client.listBetaGroups(app.id);
      let resolved;
      try {
        resolved = resolveBetaGroups(allGroups, distributeGroups);
      } catch (err) {
        fail(err instanceof Error ? err.message : String(err));
      }
      for (const note of resolved.notes) {
        log(note);
      }
      const matched = resolved.matched;

      await client.addBuildToBetaGroups(
        processedBuild.id,
        matched.map((g) => g.id),
      );
      log(
        `Added build to TestFlight group(s): ${matched
          .map((g) => `"${g.attributes?.name}" (${g.attributes?.isInternalGroup ? "internal" : "external"}, ${g.id})`)
          .join(", ")}`,
      );

      const hasExternal = matched.some((g) => !g.attributes?.isInternalGroup);
      if (hasExternal && opts.betaReview) {
        const reviewRes = await client.submitBetaAppReview(processedBuild.id);
        if (reviewRes.submitted) {
          log(`Submitted build for TestFlight Beta App Review (submissionId=${reviewRes.id}).`);
        } else {
          log(`Beta App Review already submitted or auto-approved (${reviewRes.detail || "ok"}).`);
        }
      }

      for (const g of matched) {
        if (g.attributes?.publicLinkEnabled && g.attributes?.publicLink) {
          log(`TestFlight Public Link (${g.attributes.name}): ${g.attributes.publicLink}`);
        }
      }
    }

    if (opts.prepareAppStore) {
      log(`Preparing App Store iOS version ${meta.marketingVersion} (releaseType=${opts.releaseType})...`);
      const version = await client.ensureEditableAppStoreVersion({
        appId: app.id,
        versionString: meta.marketingVersion,
        releaseType: opts.releaseType,
      });
      await client.attachBuildToAppStoreVersion(version.id, processedBuild.id);
      const updatedLocales = await client.updateAppStoreVersionWhatsNew(version.id, localizedNotes);
      log(
        `App Store version ${meta.marketingVersion} ready (versionId=${version.id}, updated locales: ${updatedLocales.join(", ") || "none"}).`,
      );
      if (opts.submitAppStore) {
        const submissionId = await client.submitAppStoreVersionForReview({
          appId: app.id,
          versionId: version.id,
        });
        log(`Submitted App Store version ${meta.marketingVersion} to App Review (submissionId=${submissionId}).`);
      } else {
        log("Not submitted to App Review yet (pass --submit-appstore to submit automatically, or review in App Store Connect).");
      }
    }

    log("iOS local release pipeline finished successfully.");
  } finally {
    rmSync(tempWorkDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch((error) => {
    fail(error instanceof Error ? error.message : String(error));
  });
}
