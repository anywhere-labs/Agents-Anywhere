/**
 * Pure atomic update candidate model, eligibility/ranking rules, feed parsers,
 * arch-first manual installer selection, and error classifiers for Desktop v3 updates.
 *
 * Kept Electron-free so all selection and security invariants can be unit-tested directly.
 */

import type { DesktopChannel } from "./channel.js";
import { htmlToMarkdown } from "./release-notes.js";
import {
  compareUpdateVersions,
  isPrereleaseVersion,
  prereleaseChannelOf,
} from "./update-version.js";

export type UpdateCandidateChannel = "stable" | "prerelease";

export type UpdateCandidateProvider =
  | "generic-feed"
  | "github"
  | "server-desktop"
  | "server-version";

export interface UpdateCandidate {
  version: string;
  channel: UpdateCandidateChannel;
  source: "feed" | "server";
  provider: UpdateCandidateProvider;
  mode: "auto" | "installer";
  platform: NodeJS.Platform;
  arch: string;
  /** Matched installer URL belonging exclusively to this candidate, or null if none. */
  installerUrl: string | null;
  /** Feed URL backing this candidate when `source === "feed"`, or null. */
  feedUrl: string | null;
  releaseNotes: string | null;
  releaseDate: string | null;
  sourceOrigin: string | null;
  /** True when this candidate originates strictly from compiled built-in official origins. */
  trustedSource: boolean;
  /** Normalized control-plane server origin that contributed this candidate, if any. */
  serverOrigin: string | null;
}

export interface ParsedGenericFeedYaml {
  version: string;
  path?: string;
  releaseDate?: string;
}

export interface ParsedGitHubAtomEntry {
  tag: string;
  version: string;
  releaseNotes: string | null;
  releaseDate: string | null;
}

export function candidateChannelOf(version: string): UpdateCandidateChannel {
  return isPrereleaseVersion(version) ? "prerelease" : "stable";
}

export function isVersionEligibleForChannel(
  version: string,
  allowPrerelease: boolean,
  currentChannel: DesktopChannel = "release",
): boolean {
  const trimmed = version.trim();
  if (!trimmed) return false;
  if (compareUpdateVersions(trimmed, "0.0.0") === null) return false;
  const prereleaseChannel = prereleaseChannelOf(trimmed);
  if (currentChannel === "alpha") {
    return prereleaseChannel === "alpha";
  }
  // Release channel (Stable / Beta) must never cross over into isolated Alpha builds.
  if (prereleaseChannel === "alpha") return false;
  return allowPrerelease || !isPrereleaseVersion(trimmed);
}

/**
 * Unified eligibility check shared across ALL update sources (Generic Feed, GitHub Releases,
 * Control `/healthz` `desktop_latest_version`, and legacy Control `/healthz` `version` fallback).
 */
export function isUpdateCandidateEligible(
  candidate: Pick<UpdateCandidate, "version" | "provider">,
  options: {
    currentVersion: string;
    bundledServerVersion: string;
    allowPrerelease: boolean;
    currentChannel?: DesktopChannel;
  },
): boolean {
  const effectiveChannel: DesktopChannel =
    options.currentChannel ??
    (prereleaseChannelOf(options.currentVersion) === "alpha" ? "alpha" : "release");
  if (!isVersionEligibleForChannel(candidate.version, options.allowPrerelease, effectiveChannel)) {
    return false;
  }
  if (compareUpdateVersions(candidate.version, options.currentVersion) !== 1) {
    return false;
  }
  if (candidate.provider === "server-version") {
    if (compareUpdateVersions(candidate.version, options.bundledServerVersion) !== 1) {
      return false;
    }
  }
  return true;
}

/**
 * Compares two eligible candidates. Positive return value means `left` outranks `right`:
 *   1. Higher SemVer version wins.
 *   2. On equal version, `feed` outranks `server` (seamless auto-updater + arch-matched YAML).
 *   3. On equal version & source, `auto` outranks `installer`.
 *   4. On equal version, source & mode, official (`trustedSource: true`) outranks unofficial.
 */
export function compareUpdateCandidates(left: UpdateCandidate, right: UpdateCandidate): number {
  const versionCmp = compareUpdateVersions(left.version, right.version);
  if (versionCmp !== null && versionCmp !== 0) return versionCmp;
  if (left.source !== right.source) {
    return left.source === "feed" ? 1 : -1;
  }
  if (left.mode !== right.mode) {
    return left.mode === "auto" ? 1 : -1;
  }
  if (left.trustedSource !== right.trustedSource) {
    return left.trustedSource ? 1 : -1;
  }
  return 0;
}

export function selectWinningUpdateCandidate(
  candidates: readonly UpdateCandidate[],
): UpdateCandidate | null {
  let winner: UpdateCandidate | null = null;
  for (const candidate of candidates) {
    if (!winner || compareUpdateCandidates(candidate, winner) > 0) {
      winner = candidate;
    }
  }
  return winner;
}

export function feedYamlCandidates(
  platform: NodeJS.Platform,
  arch: string,
  channel: string,
): string[] {
  const prefix = channel.trim() || "latest";
  if (platform === "darwin") return [`${prefix}-mac.yml`];
  if (platform === "linux") {
    return arch === "arm64"
      ? [`${prefix}-linux-arm64.yml`, `${prefix}-linux.yml`]
      : [`${prefix}-linux.yml`];
  }
  return [`${prefix}.yml`];
}

export function parseGenericFeedYaml(content: string): ParsedGenericFeedYaml | null {
  const versionMatch = /^version:\s*['"]?([^\s'"]+)['"]?\s*$/m.exec(content);
  if (!versionMatch?.[1]) return null;
  const pathMatch = /^path:\s*['"]?([^\r\n'"]+)['"]?\s*$/m.exec(content);
  const dateMatch = /^releaseDate:\s*['"]?([^\r\n'"]+)['"]?\s*$/m.exec(content);
  return {
    version: versionMatch[1].trim(),
    ...(pathMatch?.[1] ? { path: pathMatch[1].trim() } : {}),
    ...(dateMatch?.[1] ? { releaseDate: dateMatch[1].trim() } : {}),
  };
}

function stripQueryAndHash(raw: string): string {
  const idx = raw.search(/[?#]/);
  return idx >= 0 ? raw.slice(0, idx) : raw;
}

function preferredInstallerPattern(platform: NodeJS.Platform): RegExp | null {
  if (platform === "darwin") return /\.dmg$/i;
  if (platform === "win32") return /\.exe$/i;
  if (platform === "linux") return /\.AppImage$/i;
  return null;
}

function normalizeArch(arch: string): string {
  const lower = arch.trim().toLowerCase();
  if (lower === "aarch64") return "arm64";
  if (lower === "x86_64" || lower === "amd64") return "x64";
  if (lower === "x86") return "ia32";
  return lower;
}

/**
 * Detects an explicit architecture tag (`arm64`, `x64`, `ia32`, `universal`) in an installer
 * filename or URL path, or returns `null` when the filename is arch-agnostic.
 */
export function extractAssetArch(assetUrlOrName: string): string | null {
  const cleaned = stripQueryAndHash(assetUrlOrName).trim();
  const base = cleaned.slice(cleaned.lastIndexOf("/") + 1).toLowerCase();
  if (!base) return null;
  if (/(?:^|[-_.])(arm64|aarch64)(?=$|[-_.])/.test(base)) return "arm64";
  if (/(?:^|[-_.])(x64|x86_64|amd64)(?=$|[-_.])/.test(base)) return "x64";
  if (/(?:^|[-_.])universal(?=$|[-_.])/.test(base)) return "universal";
  if (/(?:^|[-_.])(ia32|x86)(?=$|[-_.])/.test(base)) return "ia32";
  return null;
}

/**
 * Ranks installer candidate URLs strictly by:
 *   1. Exact native `arch` match (`arm64` on Apple Silicon, `x64` on Intel)
 *   2. `universal`
 *   3. Arch-unspecified asset (no explicit conflicting arch tag)
 *   4. Cross-arch fallback only when no native/universal/unspecified match exists
 *
 * Within a platform, preferred manual installer extensions (`.dmg` on macOS, `.exe` on Windows,
 * `.AppImage` on Linux) always outrank non-installer assets such as `.zip`.
 */
export function pickInstallerAssetFromUrls(
  urls: readonly string[],
  platform: NodeJS.Platform,
  arch: string,
  fallbackPath?: string,
): string | null {
  const cleanedUrls = urls.map((u) => u.trim()).filter(Boolean);
  const targetArch = normalizeArch(arch);
  const extPattern = preferredInstallerPattern(platform);

  const archRank = (candidate: string): number => {
    const assetArch = extractAssetArch(candidate);
    if (assetArch === targetArch) return 0;
    if (assetArch === "universal") return 1;
    if (assetArch === null) return 2;
    return 3;
  };

  const pickBest = (pool: readonly string[]): string | null => {
    let best: string | null = null;
    let bestRank = Number.POSITIVE_INFINITY;
    for (const item of pool) {
      const rank = archRank(item);
      if (rank < bestRank) {
        best = item;
        bestRank = rank;
      }
    }
    return best;
  };

  if (extPattern) {
    const preferred = cleanedUrls.filter((u) => extPattern.test(stripQueryAndHash(u)));
    if (preferred.length > 0) {
      return pickBest(preferred);
    }
  }

  const trimmedFallback = fallbackPath?.trim() || "";
  if (trimmedFallback) {
    if (extPattern && extPattern.test(stripQueryAndHash(trimmedFallback))) {
      return trimmedFallback;
    }
    if (cleanedUrls.length === 0) {
      return trimmedFallback;
    }
    return pickBest([...cleanedUrls, trimmedFallback]);
  }
  return pickBest(cleanedUrls);
}

export function pickInstallerAssetFromYaml(
  content: string,
  platform: NodeJS.Platform,
  arch: string,
  fallbackPath?: string,
): string | null {
  const urls: string[] = [];
  const fileUrlRe = /^\s*-\s*url:\s*['"]?([^\r\n'"]+)['"]?\s*$/gm;
  let m: RegExpExecArray | null;
  while ((m = fileUrlRe.exec(content)) !== null) {
    if (m[1]?.trim()) urls.push(m[1].trim());
  }
  return pickInstallerAssetFromUrls(urls, platform, arch, fallbackPath);
}

export function parseGitHubReleasesAtom(xml: string): ParsedGitHubAtomEntry[] {
  const entries: ParsedGitHubAtomEntry[] = [];
  const entryRe = /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi;
  let match: RegExpExecArray | null;
  while ((match = entryRe.exec(xml)) !== null) {
    const block = match[1] ?? "";
    const hrefMatch = /<link\b[^>]*\bhref=["']([^"']*\/releases\/tag\/([^/"']+))["']/i.exec(block);
    const rawTag = hrefMatch?.[2]?.trim();
    if (!rawTag) continue;
    let tag: string;
    try {
      tag = decodeURIComponent(rawTag);
    } catch {
      tag = rawTag;
    }
    const version = tag.replace(/^v/i, "");
    if (compareUpdateVersions(version, "0.0.0") === null) continue;
    const updatedMatch = /<updated>([^<]+)<\/updated>/i.exec(block);
    const contentMatch = /<content\b[^>]*>([\s\S]*?)<\/content>/i.exec(block);
    entries.push({
      tag,
      version,
      releaseDate: updatedMatch?.[1]?.trim() || null,
      releaseNotes: contentMatch?.[1] ? htmlToMarkdown(contentMatch[1]) : null,
    });
  }
  return entries;
}

export function extractTagFromChannelNotFoundError(err: unknown): string | null {
  const code = (err as { code?: unknown } | null)?.code;
  const message = err instanceof Error ? err.message : String(err ?? "");
  if (
    code !== "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND" &&
    !/ERR_UPDATER_CHANNEL_FILE_NOT_FOUND|Cannot find .* in the latest release artifacts/i.test(message)
  ) {
    return null;
  }
  const m = /\/releases\/download\/([^/\s)]+)\//i.exec(message);
  if (!m?.[1]) return null;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return m[1];
  }
}

export function extractHttpOrigin(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function isCodeSignatureVerificationError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err ?? "");
  return /code\s*sign|signature|not\s*signed|invalid\s*cert|incorrect\s*certificate/i.test(message);
}

export function isReadOnlyRuntimeUpdateError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err ?? "");
  if (isCodeSignatureVerificationError(err)) return false;
  return /readonly\s*volume|read-only|app\s*translocation|cannot\s*update\s*while\s*running/i.test(
    message,
  );
}
