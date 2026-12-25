import assert from "node:assert/strict";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  AscApiError,
  AscClient,
  buildExportOptionsPlist,
  computeNextBuildNumber,
  createAscJwt,
  extractReleaseNotesFromChangelog,
} from "./asc-api.mjs";
import {
  buildExportArchiveArgs,
  parseArgs,
  parseEnvFile,
  parseXcconfig,
  resolveAscCredentials,
  resolveBetaGroups,
  shouldRetryExportWithoutAscKey,
} from "./release-ios-local.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

test("createAscJwt produces a cryptographically valid ES256 (IEEE-P1363) JWT", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const privatePem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString();

  const token = createAscJwt({
    keyId: "ABC1234567",
    issuerId: "11111111-2222-3333-4444-555555555555",
    privateKeyPem: privatePem,
    nowSeconds: 1_765_880_000,
    ttlSeconds: 900,
  });

  const parts = token.split(".");
  assert.equal(parts.length, 3);
  const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
  const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  assert.deepEqual(header, { alg: "ES256", kid: "ABC1234567", typ: "JWT" });
  assert.deepEqual(payload, {
    iss: "11111111-2222-3333-4444-555555555555",
    iat: 1_765_880_000,
    exp: 1_765_880_900,
    aud: "appstoreconnect-v1",
  });

  const sigBytes = Buffer.from(parts[2], "base64url");
  assert.equal(sigBytes.length, 64, "ES256 raw IEEE-P1363 signature must be 64 bytes (r || s)");

  const verifier = createVerify("SHA256");
  verifier.update(`${parts[0]}.${parts[1]}`);
  verifier.end();
  assert.equal(verifier.verify({ key: publicPem, dsaEncoding: "ieee-p1363" }, sigBytes), true);
});

test("buildExportOptionsPlist outputs valid XML plist (verified by plutil on macOS)", () => {
  const xml = buildExportOptionsPlist({
    teamId: "UM3Z9G5DNH",
    method: "app-store-connect",
    destination: "upload",
    uploadSymbols: true,
    manageAppVersionAndBuildNumber: false,
  });
  assert.match(xml, /<key>teamID<\/key>\s*<string>UM3Z9G5DNH<\/string>/);
  assert.match(xml, /<key>destination<\/key>\s*<string>upload<\/string>/);
  assert.match(xml, /<key>manageAppVersionAndBuildNumber<\/key>\s*<false\/>/);

  if (process.platform === "darwin") {
    const dir = mkdtempSync(join(tmpdir(), "aa-ios-plist-test-"));
    try {
      const plistPath = join(dir, "ExportOptions.plist");
      writeFileSync(plistPath, xml, "utf8");
      const res = spawnSync("plutil", ["-lint", "-s", plistPath], { encoding: "utf8" });
      assert.equal(res.status, 0, `plutil failed: ${res.stderr}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("computeNextBuildNumber picks strictly greater integer over both local and ASC builds", () => {
  assert.equal(computeNextBuildNumber([], "9"), "10");
  assert.equal(computeNextBuildNumber([{ attributes: { version: "12" } }, { attributes: { version: "7" } }], "9"), "13");
  assert.equal(computeNextBuildNumber([{ attributes: { version: "4" } }], "15"), "16");
});

test("extractReleaseNotesFromChangelog reads real bilingual changelog markdown cleanly", () => {
  const notes = extractReleaseNotesFromChangelog(REPO_ROOT, "3.0.0-beta.9");
  assert.ok(notes["zh-Hans"].length > 200, "should read real zh-Hans changelog content");
  assert.ok(notes["en-US"].length > 200, "should read real en-US changelog content");
  assert.ok(notes["zh-Hans"].includes("本地直连"));
  assert.ok(notes["en-US"].includes("Local Direct"));
  assert.ok(!notes["zh-Hans"].startsWith("---"), "YAML frontmatter must be stripped");
  assert.ok(notes["zh-Hans"].length <= 3900);
  assert.ok(!notes["zh-Hans"].includes("**"), "Markdown bold markers should be stripped for store notes");
});

test("AscClient executes TestFlight distribution and App Store version preparation flows cleanly", async () => {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const privatePem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

  const calls = [];
  let pollCount = 0;
  const mockFetch = async (url, init) => {
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ method: init.method, path: u.pathname, query: u.search, body });
    assert.ok(init.headers.Authorization.startsWith("Bearer "));

    const jsonRes = (status, data) => ({
      ok: status >= 200 && status < 300,
      status,
      text: async () => (data === null ? "" : JSON.stringify(data)),
    });

    if (init.method === "GET" && u.pathname === "/v1/apps") {
      return jsonRes(200, {
        data: [{ id: "app-123", attributes: { bundleId: "com.agentsanywhere.app", name: "Agents Anywhere" } }],
      });
    }
    if (init.method === "GET" && u.pathname === "/v1/builds") {
      pollCount += 1;
      return jsonRes(200, {
        data: [
          {
            id: "build-9",
            attributes: { version: "9", processingState: pollCount >= 2 ? "VALID" : "PROCESSING" },
          },
        ],
      });
    }
    if (init.method === "GET" && u.pathname === "/v1/builds/build-9/betaBuildLocalizations") {
      return jsonRes(200, {
        data: [{ id: "loc-zh", attributes: { locale: "zh-Hans", whatsNew: "old" } }],
      });
    }
    if (init.method === "PATCH" && u.pathname === "/v1/betaBuildLocalizations/loc-zh") {
      return jsonRes(200, { data: { id: "loc-zh" } });
    }
    if (init.method === "POST" && u.pathname === "/v1/betaBuildLocalizations") {
      return jsonRes(201, { data: { id: "loc-en" } });
    }
    if (init.method === "POST" && u.pathname === "/v1/builds/build-9/relationships/betaGroups") {
      return jsonRes(204, null);
    }
    if (init.method === "POST" && u.pathname === "/v1/betaAppReviewSubmissions") {
      return jsonRes(409, { errors: [{ code: "ENTITY_ERROR.ATTRIBUTE.INVALID", title: "Already submitted" }] });
    }
    if (init.method === "GET" && u.pathname === "/v1/apps/app-123/appStoreVersions") {
      return jsonRes(200, { data: [] });
    }
    if (init.method === "POST" && u.pathname === "/v1/appStoreVersions") {
      return jsonRes(201, {
        data: { id: "ver-300", attributes: { versionString: "3.0.0", appStoreState: "PREPARE_FOR_SUBMISSION" } },
      });
    }
    if (init.method === "PATCH" && u.pathname === "/v1/appStoreVersions/ver-300/relationships/build") {
      return jsonRes(204, null);
    }
    if (init.method === "GET" && u.pathname === "/v1/appStoreVersions/ver-300/appStoreVersionLocalizations") {
      return jsonRes(200, {
        data: [
          { id: "asloc-zh", attributes: { locale: "zh-Hans" } },
          { id: "asloc-en", attributes: { locale: "en-US" } },
        ],
      });
    }
    if (init.method === "PATCH" && u.pathname.startsWith("/v1/appStoreVersionLocalizations/")) {
      return jsonRes(200, { data: { id: "ok" } });
    }
    if (init.method === "POST" && u.pathname === "/v1/reviewSubmissions") {
      return jsonRes(201, { data: { id: "sub-1" } });
    }
    if (init.method === "POST" && u.pathname === "/v1/reviewSubmissionItems") {
      return jsonRes(201, { data: { id: "sub-item-1" } });
    }
    if (init.method === "PATCH" && u.pathname === "/v1/reviewSubmissions/sub-1") {
      return jsonRes(200, { data: { id: "sub-1" } });
    }
    return jsonRes(404, { errors: [{ title: "Not Found", detail: `${init.method} ${u.pathname}` }] });
  };

  const client = new AscClient({
    keyId: "KEY1234567",
    issuerId: "issuer-uuid",
    privateKeyPem: privatePem,
    fetchImpl: mockFetch,
  });

  const app = await client.findAppByBundleId("com.agentsanywhere.app");
  assert.equal(app.id, "app-123");

  const processed = await client.waitForBuildProcessed({
    appId: app.id,
    marketingVersion: "3.0.0",
    buildNumber: "9",
    pollIntervalMs: 5,
    timeoutMs: 2000,
  });
  assert.equal(processed.id, "build-9");
  assert.equal(pollCount, 2);

  await client.setBetaBuildWhatToTest("build-9", { "zh-Hans": "中文更新", "en-US": "English notes" });
  await client.addBuildToBetaGroups("build-9", ["grp-public"]);
  const reviewRes = await client.submitBetaAppReview("build-9");
  assert.equal(reviewRes.alreadySubmittedOrApproved, true);

  const version = await client.ensureEditableAppStoreVersion({ appId: app.id, versionString: "3.0.0" });
  assert.equal(version.id, "ver-300");
  await client.attachBuildToAppStoreVersion(version.id, "build-9");
  const updatedLocales = await client.updateAppStoreVersionWhatsNew(version.id, {
    "zh-Hans": "中文新功能",
    "en-US": "English whats new",
  });
  assert.deepEqual(updatedLocales, ["zh-Hans", "en-US"]);

  const subId = await client.submitAppStoreVersionForReview({ appId: app.id, versionId: version.id });
  assert.equal(subId, "sub-1");

  // Confirm PATCH used for existing zh-Hans and POST used for missing en-US
  assert.ok(calls.some((c) => c.method === "PATCH" && c.path === "/v1/betaBuildLocalizations/loc-zh"));
  assert.ok(calls.some((c) => c.method === "POST" && c.path === "/v1/betaBuildLocalizations"));
});

test("AscClient throws structured AscApiError on INVALID build processing state", async () => {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const client = new AscClient({
    keyId: "KEY1234567",
    issuerId: "issuer-uuid",
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ data: [{ id: "b1", attributes: { version: "9", processingState: "INVALID" } }] }),
    }),
  });

  await assert.rejects(
    () => client.waitForBuildProcessed({ appId: "a1", marketingVersion: "3.0.0", buildNumber: "9", pollIntervalMs: 5 }),
    (err) => err instanceof AscApiError && err.code === "INVALID",
  );
});

test("parseArgs, parseEnvFile, parseXcconfig and resolveAscCredentials handle base64 key cleanly", () => {
  const args = parseArgs(["--upload", "--distribute", "Public Beta, Internal", "--auto-bump-build", "--prepare-appstore"]);
  assert.equal(args.upload, true);
  assert.equal(args.wait, true);
  assert.equal(args.autoBumpBuild, true);
  assert.equal(args.prepareAppStore, true);
  assert.deepEqual(args.distributeGroups, ["Public Beta", "Internal"]);

  const parsedEnv = parseEnvFile('export ASC_KEY_ID="ABC1234567"\n# comment\nASC_ISSUER_ID=uuid-1\n');
  assert.deepEqual(parsedEnv, { ASC_KEY_ID: "ABC1234567", ASC_ISSUER_ID: "uuid-1" });

  const cfg = parseXcconfig("// comment\nAA_BUNDLE_ID_PREFIX = com.agentsanywhere.app // inline\nDEVELOPMENT_TEAM = UM3Z9G5DNH\n");
  assert.equal(cfg.AA_BUNDLE_ID_PREFIX, "com.agentsanywhere.app");
  assert.equal(cfg.DEVELOPMENT_TEAM, "UM3Z9G5DNH");

  const dir = mkdtempSync(join(tmpdir(), "aa-ios-cred-test-"));
  try {
    const fakePem = "-----BEGIN PRIVATE KEY-----\nTESTKEY\n-----END PRIVATE KEY-----\n";
    const resolved = resolveAscCredentials(
      {
        ASC_KEY_ID: "KEY9876543",
        ASC_ISSUER_ID: "issuer-999",
        ASC_PRIVATE_KEY_BASE64: Buffer.from(fakePem, "utf8").toString("base64"),
      },
      dir,
    );
    assert.equal(resolved.ready, true);
    assert.equal(readFileSync(resolved.keyPath, "utf8"), fakePem);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveBetaGroups disambiguates same-named internal/external groups, supports IDs & scope prefixes", () => {
  const groups = [
    { id: "grp-int-aa", attributes: { name: "AA", isInternalGroup: true, hasAccessToAllBuilds: true } },
    { id: "grp-ext-aa", attributes: { name: "AA", isInternalGroup: false, publicLinkEnabled: true } },
    { id: "grp-ext-vip", attributes: { name: "VIP", isInternalGroup: false } },
  ];

  // Bare "AA" prefers external group over internal group of the same name
  const bare = resolveBetaGroups(groups, ["AA"]);
  assert.deepEqual(
    bare.matched.map((g) => g.id),
    ["grp-ext-aa"],
  );
  assert.equal(bare.notes.length, 1);

  // Explicit `internal:AA` and exact group ID target specific groups and deduplicate
  const explicit = resolveBetaGroups(groups, ["internal:AA", "grp-ext-aa", "external:AA"]);
  assert.deepEqual(
    explicit.matched.map((g) => g.id),
    ["grp-int-aa", "grp-ext-aa"],
  );

  // Unknown group throws with full available list
  assert.throws(() => resolveBetaGroups(groups, ["MissingGroup"]), /not found/);
});

test("shouldRetryExportWithoutAscKey detects ASC cloud-signing permission errors and buildExportArchiveArgs omits key flags on fallback", () => {
  assert.equal(
    shouldRetryExportWithoutAscKey(
      'error: exportArchive Cloud signing permission error: Your account does not have permission to create iOS Distribution certificates.',
    ),
    true,
  );
  assert.equal(
    shouldRetryExportWithoutAscKey('error: exportArchive No signing certificate "iOS Distribution" found'),
    true,
  );
  assert.equal(
    shouldRetryExportWithoutAscKey("error: exportArchive Network connection lost"),
    false,
  );

  const asc = { ready: true, keyPath: "/tmp/AuthKey.p8", keyId: "KEY1234567", issuerId: "issuer-1" };
  const withKey = buildExportArchiveArgs({
    archivePath: "/tmp/App.xcarchive",
    exportPlistPath: "/tmp/ExportOptions.plist",
    exportDir: "/tmp/export",
    asc,
    useAscKey: true,
  });
  assert.ok(withKey.includes("-authenticationKeyPath"));
  assert.ok(withKey.includes("KEY1234567"));

  const withoutKey = buildExportArchiveArgs({
    archivePath: "/tmp/App.xcarchive",
    exportPlistPath: "/tmp/ExportOptions.plist",
    exportDir: "/tmp/export",
    asc,
    useAscKey: false,
  });
  assert.ok(!withoutKey.includes("-authenticationKeyPath"));
  assert.ok(withoutKey.includes("-allowProvisioningUpdates"));

  const args = parseArgs(["--upload", "--skip-archive", "--xcode-account-export"]);
  assert.equal(args.upload, true);
  assert.equal(args.skipArchive, true);
  assert.equal(args.xcodeAccountExport, true);
});
