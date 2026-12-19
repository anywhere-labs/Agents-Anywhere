/**
 * Multi-certificate / multi-Apple-Team-ID signing trust helpers for Desktop v3 packaging.
 *
 * Enables seamless transition between signing identities (e.g., personal Apple Developer Team ID
 * to a company/organization Team ID on macOS, or old-to-new Authenticode certificate subjects on
 * Windows) so existing installations can auto-update across certificate rotation without breaking
 * Squirrel.Mac or electron-updater signature verification.
 */

export const APPLE_TEAM_ID_RE = /^[A-Z0-9]{10}$/;

/**
 * Extracts a 10-character Apple Team ID from a signing identity string such as:
 * `"Developer ID Application: Anywhere Labs Inc. (AB12CD34EF)"`.
 */
export function parseTeamIdFromIdentity(identity) {
  if (typeof identity !== "string") return null;
  const match = /\(([A-Z0-9]{10})\)\s*$/.exec(identity.trim());
  return match?.[1] ?? null;
}

/**
 * Parses a comma-separated environment variable (or optional JSON string array for values that
 * themselves contain commas, such as full X.509 Distinguished Names on Windows).
 */
export function parseTrustedListEnv(raw) {
  if (typeof raw !== "string") return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("[")) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error(`Invalid JSON array in signing trust list: ${trimmed}`);
    }
    if (!Array.isArray(parsed)) {
      throw new Error("Signing trust list JSON value must be an array of strings");
    }
    return parsed
      .map((item) => (typeof item === "string" ? item.trim() : ""))
      .filter(Boolean);
  }
  return trimmed
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/**
 * Validates and deduplicates Apple Team IDs (10 uppercase alphanumeric characters).
 */
export function validateAppleTeamId(raw, sourceLabel = "macTeamIds") {
  if (typeof raw !== "string") {
    throw new Error(`Invalid Apple Team ID in ${sourceLabel}: expected a 10-character uppercase alphanumeric string`);
  }
  const trimmed = raw.trim();
  if (!APPLE_TEAM_ID_RE.test(trimmed)) {
    throw new Error(
      `Invalid Apple Team ID "${trimmed}" in ${sourceLabel}: must match ${APPLE_TEAM_ID_RE.source}`,
    );
  }
  return trimmed;
}

/**
 * Builds an Apple Code Signing Designated Requirement string for the top-level `.app` bundle
 * that trusts any Developer ID Application certificate issued to one of `teamIds`.
 */
export function buildMacDesignatedRequirement({ appId, teamIds }) {
  const cleanAppId = typeof appId === "string" ? appId.trim() : "";
  if (!cleanAppId || /["\\\r\n\0]/.test(cleanAppId)) {
    throw new Error(`Invalid macOS bundle identifier for Designated Requirement: "${cleanAppId}"`);
  }
  if (!Array.isArray(teamIds) || teamIds.length === 0) {
    throw new Error("At least one Apple Team ID is required to build a macOS Designated Requirement");
  }
  const uniqueIds = [...new Set(teamIds.map((id) => validateAppleTeamId(id, "teamIds")))];
  const ouClause = uniqueIds.map((id) => `certificate leaf[subject.OU] = "${id}"`).join(" or ");
  return (
    `designated => identifier "${cleanAppId}" and anchor apple generic ` +
    `and certificate 1[field.1.2.840.113635.100.6.2.6] ` +
    `and certificate leaf[field.1.2.840.113635.100.6.1.13] ` +
    `and (${ouClause})`
  );
}

/**
 * Resolves the merged macOS trusted Apple Team IDs from `config.json`, `MACOS_TRUSTED_TEAM_IDS`,
 * and the active signing identity, and decides whether a custom top-level Designated Requirement
 * should be injected during signing.
 */
export function resolveMacSigningTrust({
  configTeamIds = [],
  envValue = "",
  identity = null,
  appId = "dev.agentsanywhere.desktop.v3",
} = {}) {
  const explicit = [];
  if (Array.isArray(configTeamIds)) {
    for (const entry of configTeamIds) {
      if (typeof entry === "string" && entry.trim() === "") continue;
      explicit.push(validateAppleTeamId(entry, "config.json signing.macTeamIds"));
    }
  }
  for (const entry of parseTrustedListEnv(envValue)) {
    explicit.push(validateAppleTeamId(entry, "MACOS_TRUSTED_TEAM_IDS"));
  }

  const identityTeamId = parseTeamIdFromIdentity(identity);
  const merged = [];
  if (identityTeamId) merged.push(identityTeamId);
  for (const id of explicit) {
    if (!merged.includes(id)) merged.push(id);
  }

  const shouldInjectRequirement = merged.length > 0 && (explicit.length > 0 || merged.length >= 2);
  return {
    identityTeamId,
    explicitTeamIds: [...new Set(explicit)],
    teamIds: merged,
    shouldInjectRequirement,
    designatedRequirement: shouldInjectRequirement
      ? buildMacDesignatedRequirement({ appId, teamIds: merged })
      : null,
  };
}

/**
 * Resolves deduplicated Windows Authenticode trusted publisher names from `config.json`
 * (`signing.winPublisherNames`) and `WIN_TRUSTED_PUBLISHER_NAMES`.
 */
export function resolveWindowsTrustedPublisherNames({
  configPublisherNames = [],
  envValue = "",
} = {}) {
  const merged = [];
  if (Array.isArray(configPublisherNames)) {
    for (const entry of configPublisherNames) {
      if (typeof entry !== "string") continue;
      const trimmed = entry.trim();
      if (trimmed && !merged.includes(trimmed)) merged.push(trimmed);
    }
  }
  for (const entry of parseTrustedListEnv(envValue)) {
    if (!merged.includes(entry)) merged.push(entry);
  }
  return merged;
}

/**
 * Converts trusted Windows publisher names into `electron-builder` CLI arguments
 * (`win.signtoolOptions.publisherName`, written into `app-update.yml` as `publisherName`).
 */
export function buildWindowsPublisherBuilderArgs(publisherNames) {
  if (!Array.isArray(publisherNames) || publisherNames.length === 0) return [];
  return publisherNames
    .map((name) => (typeof name === "string" ? name.trim() : ""))
    .filter(Boolean)
    .map((name) => `--config.win.signtoolOptions.publisherName=${name}`);
}
