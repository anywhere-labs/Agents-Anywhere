/**
 * Minimal, zero-dependency App Store Connect REST API v1 client & release helpers
 * for local macOS TestFlight / App Store uploads (`ios-v3/scripts/release-ios-local.mjs`).
 *
 * Uses Node.js built-in `node:crypto` (ES256 IEEE-P1363 JWT) and native `fetch`.
 */

import { createSign } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export const ASC_API_BASE_URL = "https://api.appstoreconnect.apple.com";
const DEFAULT_JWT_TTL_SECONDS = 15 * 60; // Apple hard cap is 20 minutes
const MAX_WHATS_NEW_CHARS = 3900;

export class AscApiError extends Error {
  constructor(message, { status, code, details } = {}) {
    super(message);
    this.name = "AscApiError";
    this.status = status ?? 0;
    this.code = code ?? null;
    this.details = details ?? [];
  }
}

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), "utf8");
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

/**
 * Create a short-lived App Store Connect API JWT signed with ES256 (P-256 ECDSA, raw r||s).
 */
export function createAscJwt({
  keyId,
  issuerId,
  privateKeyPem,
  nowSeconds = Math.floor(Date.now() / 1000),
  ttlSeconds = DEFAULT_JWT_TTL_SECONDS,
}) {
  if (!keyId || !issuerId || !privateKeyPem) {
    throw new Error("Missing App Store Connect JWT parameters (keyId, issuerId, privateKeyPem).");
  }
  const boundedTtl = Math.max(60, Math.min(20 * 60, Math.floor(ttlSeconds)));
  const header = { alg: "ES256", kid: keyId, typ: "JWT" };
  const payload = {
    iss: issuerId,
    iat: nowSeconds,
    exp: nowSeconds + boundedTtl,
    aud: "appstoreconnect-v1",
  };
  const signingInput = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(JSON.stringify(payload))}`;
  const signer = createSign("SHA256");
  signer.update(signingInput);
  signer.end();
  const signature = signer.sign({ key: privateKeyPem, dsaEncoding: "ieee-p1363" });
  return `${signingInput}.${base64UrlEncode(signature)}`;
}

function escapeXml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * Generate an Apple XML `ExportOptions.plist` for `xcodebuild -exportArchive`.
 */
export function buildExportOptionsPlist({
  teamId,
  method = "app-store-connect",
  destination = "upload",
  signingStyle = "automatic",
  uploadSymbols = true,
  manageAppVersionAndBuildNumber = false,
}) {
  if (!teamId) {
    throw new Error("teamId is required to generate ExportOptions.plist.");
  }
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "\t<key>destination</key>",
    `\t<string>${escapeXml(destination)}</string>`,
    "\t<key>manageAppVersionAndBuildNumber</key>",
    `\t<${manageAppVersionAndBuildNumber ? "true" : "false"}/>`,
    "\t<key>method</key>",
    `\t<string>${escapeXml(method)}</string>`,
    "\t<key>signingStyle</key>",
    `\t<string>${escapeXml(signingStyle)}</string>`,
    "\t<key>teamID</key>",
    `\t<string>${escapeXml(teamId)}</string>`,
    "\t<key>uploadSymbols</key>",
    `\t<${uploadSymbols ? "true" : "false"}/>`,
    "</dict>",
    "</plist>",
    "",
  ];
  return lines.join("\n");
}

function stripFrontmatter(md) {
  return String(md ?? "").replace(/^---\s*\r?\n[\s\S]*?\r?\n---\s*(?:\r?\n)?/, "");
}

function stripMarkdownForStore(md) {
  return stripFrontmatter(md)
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function truncateNotes(text, maxChars = MAX_WHATS_NEW_CHARS) {
  const clean = String(text ?? "").trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, maxChars - 1).trimEnd()}…`;
}

/**
 * Extract bilingual TestFlight / App Store release notes (`zh-Hans` & `en-US`) from
 * `changelog/<displayVersion>/changelog.md` + `changelog.en.md` (falling back to the latest
 * version directory under `changelog/`), stripped of YAML frontmatter and Markdown syntax.
 */
export function extractReleaseNotesFromChangelog(repoRoot, displayVersion) {
  const changelogDir = join(repoRoot, "changelog");
  const candidateDirs = [];
  const exactDir = join(changelogDir, displayVersion);
  if (existsSync(exactDir) && statSync(exactDir).isDirectory()) {
    candidateDirs.push(exactDir);
  } else if (existsSync(changelogDir)) {
    const dirs = readdirSync(changelogDir)
      .filter((name) => !name.startsWith(".") && statSync(join(changelogDir, name)).isDirectory())
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    if (dirs[0]) candidateDirs.push(join(changelogDir, dirs[0]));
  }

  for (const dir of candidateDirs) {
    const zhPath = join(dir, "changelog.md");
    const enPath = join(dir, "changelog.en.md");
    const zhRaw = existsSync(zhPath) ? readFileSync(zhPath, "utf8") : "";
    const enRaw = existsSync(enPath) ? readFileSync(enPath, "utf8") : "";
    const zh = truncateNotes(stripMarkdownForStore(zhRaw));
    const en = truncateNotes(stripMarkdownForStore(enRaw));
    if (zh || en) {
      return {
        "zh-Hans": zh || en,
        "en-US": en || zh,
      };
    }
  }

  return {
    "zh-Hans": `Agents Anywhere ${displayVersion} 测试版更新：包含最新稳定性修复与体验优化。`,
    "en-US": `Agents Anywhere ${displayVersion} beta build with stability fixes and UX improvements.`,
  };
}

/**
 * Compute the next strictly greater numeric build number given existing ASC builds and local project build number.
 */
export function computeNextBuildNumber(existingBuilds, localBuildNumber) {
  let maxNum = Number.parseInt(String(localBuildNumber ?? "0"), 10);
  if (!Number.isFinite(maxNum) || maxNum < 0) maxNum = 0;
  for (const b of existingBuilds ?? []) {
    const raw = b?.attributes?.version ?? b?.version ?? "";
    const parsed = Number.parseInt(String(raw), 10);
    if (Number.isFinite(parsed) && parsed > maxNum) {
      maxNum = parsed;
    }
  }
  return String(maxNum + 1);
}

/**
 * App Store Connect REST API v1 client.
 */
export class AscClient {
  constructor({ keyId, issuerId, privateKeyPem, baseUrl = ASC_API_BASE_URL, fetchImpl = globalThis.fetch }) {
    this.keyId = keyId;
    this.issuerId = issuerId;
    this.privateKeyPem = privateKeyPem;
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.fetchImpl = fetchImpl;
    this._token = null;
    this._tokenExp = 0;
  }

  getToken() {
    const now = Math.floor(Date.now() / 1000);
    if (!this._token || now >= this._tokenExp - 90) {
      this._token = createAscJwt({
        keyId: this.keyId,
        issuerId: this.issuerId,
        privateKeyPem: this.privateKeyPem,
        nowSeconds: now,
        ttlSeconds: DEFAULT_JWT_TTL_SECONDS,
      });
      this._tokenExp = now + DEFAULT_JWT_TTL_SECONDS;
    }
    return this._token;
  }

  async request(method, path, { query, body } = {}) {
    const url = new URL(path.startsWith("http") ? path : `${this.baseUrl}${path}`);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null && v !== "") {
          url.searchParams.set(k, String(v));
        }
      }
    }
    const headers = {
      Authorization: `Bearer ${this.getToken()}`,
      Accept: "application/json",
    };
    let serialized;
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      serialized = JSON.stringify(body);
    }
    const res = await this.fetchImpl(url.toString(), {
      method,
      headers,
      body: serialized,
    });
    const text = await res.text();
    let parsed = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { raw: text };
      }
    }
    if (!res.ok) {
      const errs = Array.isArray(parsed?.errors) ? parsed.errors : [];
      const first = errs[0];
      const summary = first
        ? `${first.title || "ASC Error"} (${first.code || res.status}): ${first.detail || ""}`.trim()
        : `HTTP ${res.status}: ${text.slice(0, 300)}`;
      throw new AscApiError(summary, {
        status: res.status,
        code: first?.code ?? null,
        details: errs,
      });
    }
    return parsed;
  }

  async findAppByBundleId(bundleId) {
    const res = await this.request("GET", "/v1/apps", {
      query: { "filter[bundleId]": bundleId, limit: 5 },
    });
    const match = (res?.data ?? []).find((item) => item?.attributes?.bundleId === bundleId) ?? res?.data?.[0] ?? null;
    return match;
  }

  async listBuilds({ appId, marketingVersion, buildNumber, limit = 20 }) {
    const query = {
      "filter[app]": appId,
      sort: "-uploadedDate",
      limit,
    };
    if (marketingVersion) query["filter[preReleaseVersion.version]"] = marketingVersion;
    if (buildNumber) query["filter[version]"] = buildNumber;
    const res = await this.request("GET", "/v1/builds", { query });
    return res?.data ?? [];
  }

  async waitForBuildProcessed({
    appId,
    marketingVersion,
    buildNumber,
    timeoutMs = 20 * 60 * 1000,
    pollIntervalMs = 15_000,
    onProgress,
  }) {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const builds = await this.listBuilds({
        appId,
        marketingVersion,
        buildNumber: String(buildNumber),
        limit: 5,
      });
      const build = builds.find((b) => String(b?.attributes?.version) === String(buildNumber)) ?? null;
      const state = build?.attributes?.processingState ?? "NOT_APPEARED_YET";
      onProgress?.({ state, build });

      if (state === "VALID") {
        return build;
      }
      if (state === "FAILED" || state === "INVALID") {
        throw new AscApiError(
          `App Store Connect build ${marketingVersion} (${buildNumber}) finished with state ${state}.`,
          { status: 422, code: state },
        );
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new AscApiError(
          `Timed out waiting for build ${marketingVersion} (${buildNumber}) to finish processing (last state: ${state}).`,
          { status: 408, code: "BUILD_PROCESSING_TIMEOUT" },
        );
      }
      await new Promise((r) => setTimeout(r, Math.min(pollIntervalMs, remaining)));
    }
  }

  async listBetaGroups(appId) {
    const res = await this.request("GET", `/v1/apps/${encodeURIComponent(appId)}/betaGroups`, {
      query: { limit: 100 },
    });
    return res?.data ?? [];
  }

  async addBuildToBetaGroups(buildId, groupIds) {
    if (!groupIds.length) return;
    await this.request("POST", `/v1/builds/${encodeURIComponent(buildId)}/relationships/betaGroups`, {
      body: {
        data: groupIds.map((id) => ({ type: "betaGroups", id })),
      },
    });
  }

  async setBetaBuildWhatToTest(buildId, localizedNotes) {
    const entries = Object.entries(localizedNotes ?? {}).filter(([, v]) => Boolean(v && String(v).trim()));
    if (!entries.length) return;
    const existingRes = await this.request("GET", `/v1/builds/${encodeURIComponent(buildId)}/betaBuildLocalizations`, {
      query: { limit: 50 },
    });
    const byLocale = new Map();
    for (const item of existingRes?.data ?? []) {
      const loc = item?.attributes?.locale;
      if (loc) byLocale.set(loc, item.id);
    }
    for (const [locale, rawText] of entries) {
      const whatsNew = truncateNotes(rawText);
      const existingId = byLocale.get(locale);
      if (existingId) {
        await this.request("PATCH", `/v1/betaBuildLocalizations/${encodeURIComponent(existingId)}`, {
          body: {
            data: {
              type: "betaBuildLocalizations",
              id: existingId,
              attributes: { whatsNew },
            },
          },
        });
      } else {
        await this.request("POST", "/v1/betaBuildLocalizations", {
          body: {
            data: {
              type: "betaBuildLocalizations",
              attributes: { locale, whatsNew },
              relationships: {
                build: { data: { type: "builds", id: buildId } },
              },
            },
          },
        });
      }
    }
  }

  async submitBetaAppReview(buildId) {
    try {
      const res = await this.request("POST", "/v1/betaAppReviewSubmissions", {
        body: {
          data: {
            type: "betaAppReviewSubmissions",
            relationships: {
              build: { data: { type: "builds", id: buildId } },
            },
          },
        },
      });
      return { submitted: true, id: res?.data?.id ?? null };
    } catch (err) {
      if (err instanceof AscApiError && err.status === 409) {
        return { submitted: false, alreadySubmittedOrApproved: true, detail: err.message };
      }
      throw err;
    }
  }

  async ensureEditableAppStoreVersion({ appId, versionString, releaseType = "MANUAL" }) {
    const res = await this.request("GET", `/v1/apps/${encodeURIComponent(appId)}/appStoreVersions`, {
      query: { "filter[platform]": "IOS", limit: 20 },
    });
    const editableStates = new Set([
      "PREPARE_FOR_SUBMISSION",
      "DEVELOPER_REJECTED",
      "REJECTED",
      "METADATA_REJECTED",
      "INVALID_BINARY",
    ]);
    const existing = (res?.data ?? []).find(
      (v) =>
        v?.attributes?.versionString === versionString &&
        editableStates.has(v?.attributes?.appStoreState),
    );
    if (existing) return existing;

    const created = await this.request("POST", "/v1/appStoreVersions", {
      body: {
        data: {
          type: "appStoreVersions",
          attributes: {
            platform: "IOS",
            versionString,
            releaseType,
          },
          relationships: {
            app: { data: { type: "apps", id: appId } },
          },
        },
      },
    });
    return created?.data;
  }

  async attachBuildToAppStoreVersion(versionId, buildId) {
    await this.request("PATCH", `/v1/appStoreVersions/${encodeURIComponent(versionId)}/relationships/build`, {
      body: {
        data: { type: "builds", id: buildId },
      },
    });
  }

  async updateAppStoreVersionWhatsNew(versionId, localizedNotes) {
    const entries = Object.entries(localizedNotes ?? {}).filter(([, v]) => Boolean(v && String(v).trim()));
    if (!entries.length) return [];
    const res = await this.request(
      "GET",
      `/v1/appStoreVersions/${encodeURIComponent(versionId)}/appStoreVersionLocalizations`,
      { query: { limit: 50 } },
    );
    const updatedLocales = [];
    const notesByLocale = new Map(entries);
    for (const locItem of res?.data ?? []) {
      const locale = locItem?.attributes?.locale;
      if (!locale) continue;
      const text = notesByLocale.get(locale) ?? (locale.startsWith("zh") ? notesByLocale.get("zh-Hans") : locale.startsWith("en") ? notesByLocale.get("en-US") : null);
      if (!text) continue;
      await this.request("PATCH", `/v1/appStoreVersionLocalizations/${encodeURIComponent(locItem.id)}`, {
        body: {
          data: {
            type: "appStoreVersionLocalizations",
            id: locItem.id,
            attributes: { whatsNew: truncateNotes(text) },
          },
        },
      });
      updatedLocales.push(locale);
    }
    return updatedLocales;
  }

  async submitAppStoreVersionForReview({ appId, versionId }) {
    const submission = await this.request("POST", "/v1/reviewSubmissions", {
      body: {
        data: {
          type: "reviewSubmissions",
          attributes: { platform: "IOS" },
          relationships: {
            app: { data: { type: "apps", id: appId } },
          },
        },
      },
    });
    const submissionId = submission?.data?.id;
    if (!submissionId) {
      throw new AscApiError("Failed to create App Store review submission.");
    }
    await this.request("POST", "/v1/reviewSubmissionItems", {
      body: {
        data: {
          type: "reviewSubmissionItems",
          relationships: {
            reviewSubmission: { data: { type: "reviewSubmissions", id: submissionId } },
            appStoreVersion: { data: { type: "appStoreVersions", id: versionId } },
          },
        },
      },
    });
    await this.request("PATCH", `/v1/reviewSubmissions/${encodeURIComponent(submissionId)}`, {
      body: {
        data: {
          type: "reviewSubmissions",
          id: submissionId,
          attributes: { submitted: true },
        },
      },
    });
    return submissionId;
  }
}
