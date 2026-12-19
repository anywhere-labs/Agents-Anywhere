import assert from "node:assert/strict";
import test from "node:test";

import {
  extractAssetArch,
  isUpdateCandidateEligible,
  pickInstallerAssetFromUrls,
  pickInstallerAssetFromYaml,
  selectWinningUpdateCandidate,
  type UpdateCandidate,
} from "../src/main/update-candidate.js";

const MERGED_BETA_MAC_YML = [
  "version: 3.0.0-beta.12",
  "files:",
  "  - url: AgentsAnywhere-3.0.0-beta.12-mac-x64.zip",
  "    sha512: x64-zip-sha==",
  "    size: 100",
  "  - url: AgentsAnywhere-3.0.0-beta.12-mac-arm64.zip",
  "    sha512: arm64-zip-sha==",
  "    size: 101",
  "  - url: AgentsAnywhere-3.0.0-beta.12-mac-x64.dmg",
  "    sha512: x64-dmg-sha==",
  "    size: 200",
  "  - url: AgentsAnywhere-3.0.0-beta.12-mac-arm64.dmg",
  "    sha512: arm64-dmg-sha==",
  "    size: 201",
  "path: AgentsAnywhere-3.0.0-beta.12-mac-x64.zip",
  "sha512: x64-zip-sha==",
  "releaseDate: '2026-12-19T00:00:00.000Z'",
].join("\n");

test("pickInstallerAssetFromYaml ranks native arch > universal > unspecified > fallback across merged beta-mac.yml", () => {
  assert.equal(
    pickInstallerAssetFromYaml(MERGED_BETA_MAC_YML, "darwin", "arm64"),
    "AgentsAnywhere-3.0.0-beta.12-mac-arm64.dmg",
  );
  assert.equal(
    pickInstallerAssetFromYaml(MERGED_BETA_MAC_YML, "darwin", "x64"),
    "AgentsAnywhere-3.0.0-beta.12-mac-x64.dmg",
  );

  // Native arch beats universal; universal beats cross-arch fallback.
  assert.equal(
    pickInstallerAssetFromUrls(
      [
        "AgentsAnywhere-3.0.0-mac-universal.dmg",
        "AgentsAnywhere-3.0.0-mac-arm64.dmg",
        "AgentsAnywhere-3.0.0-mac-x64.dmg",
      ],
      "darwin",
      "arm64",
    ),
    "AgentsAnywhere-3.0.0-mac-arm64.dmg",
  );
  assert.equal(
    pickInstallerAssetFromUrls(
      [
        "AgentsAnywhere-3.0.0-mac-x64.dmg",
        "AgentsAnywhere-3.0.0-mac-universal.dmg",
      ],
      "darwin",
      "arm64",
    ),
    "AgentsAnywhere-3.0.0-mac-universal.dmg",
  );
  // Fallback only when no native/universal/unspecified match exists.
  assert.equal(
    pickInstallerAssetFromUrls(
      [
        "AgentsAnywhere-3.0.0-mac-x64.zip",
        "AgentsAnywhere-3.0.0-mac-x64.dmg",
      ],
      "darwin",
      "arm64",
    ),
    "AgentsAnywhere-3.0.0-mac-x64.dmg",
  );
});

test("pickInstallerAssetFromUrls handles Windows, Linux, query strings, and architecture aliases", () => {
  assert.equal(extractAssetArch("AgentsAnywhere-3.0.0-linux-aarch64.AppImage?sig=1"), "arm64");
  assert.equal(extractAssetArch("AgentsAnywhere-3.0.0-win-amd64.exe"), "x64");
  assert.equal(extractAssetArch("AgentsAnywhere-3.0.0-mac-universal.dmg"), "universal");
  assert.equal(extractAssetArch("AgentsAnywhere-3.0.0.dmg"), null);

  assert.equal(
    pickInstallerAssetFromUrls(
      [
        "AgentsAnywhere-3.0.0-win-x64.exe",
        "AgentsAnywhere-3.0.0-win-arm64.exe",
      ],
      "win32",
      "arm64",
    ),
    "AgentsAnywhere-3.0.0-win-arm64.exe",
  );
  assert.equal(
    pickInstallerAssetFromUrls(
      [
        "AgentsAnywhere-3.0.0-linux-x86_64.AppImage",
        "AgentsAnywhere-3.0.0-linux-arm64.AppImage",
      ],
      "linux",
      "arm64",
    ),
    "AgentsAnywhere-3.0.0-linux-arm64.AppImage",
  );
});

test("isUpdateCandidateEligible enforces unified SemVer and prerelease rules across all providers", () => {
  assert.equal(
    isUpdateCandidateEligible(
      { version: "3.0.0-beta.12", provider: "server-version" },
      { currentVersion: "3.0.0-beta.11", bundledServerVersion: "3.0.0-beta.11", allowPrerelease: false },
    ),
    false,
    "legacy server.version beta must be rejected when allowPrerelease is false",
  );
  assert.equal(
    isUpdateCandidateEligible(
      { version: "3.0.0-beta.12", provider: "server-version" },
      { currentVersion: "3.0.0-beta.11", bundledServerVersion: "3.0.0-beta.11", allowPrerelease: true },
    ),
    true,
  );
  assert.equal(
    isUpdateCandidateEligible(
      { version: "3.0.0", provider: "server-version" },
      { currentVersion: "3.0.0-beta.4", bundledServerVersion: "3.0.0", allowPrerelease: true },
    ),
    false,
    "legacy server.version equal to bundledServerVersion must not falsely trigger an update",
  );
  assert.equal(
    isUpdateCandidateEligible(
      { version: "3.0.0-beta.11", provider: "server-version" },
      { currentVersion: "3.0.0-beta.12", bundledServerVersion: "3.0.0-beta.10", allowPrerelease: true },
    ),
    false,
    "legacy server.version older than currentVersion must never propose a downgrade",
  );
});

test("selectWinningUpdateCandidate picks higher version first and breaks ties in favor of feed/auto/trusted", () => {
  const base: Omit<UpdateCandidate, "version" | "source" | "provider" | "mode" | "installerUrl" | "trustedSource"> = {
    channel: "prerelease",
    platform: "darwin",
    arch: "arm64",
    feedUrl: null,
    releaseNotes: null,
    releaseDate: null,
    sourceOrigin: "https://www.agents-anywhere.com",
    serverOrigin: null,
  };

  const feedBeta11: UpdateCandidate = {
    ...base,
    version: "3.0.0-beta.11",
    source: "feed",
    provider: "generic-feed",
    mode: "installer",
    installerUrl: "https://www.agents-anywhere.com/v3/AgentsAnywhere-3.0.0-beta.11-mac-arm64.dmg",
    trustedSource: true,
  };
  const serverBeta12: UpdateCandidate = {
    ...base,
    version: "3.0.0-beta.12",
    source: "server",
    provider: "server-desktop",
    mode: "installer",
    installerUrl: "https://www.agents-anywhere.com/v3/AgentsAnywhere-3.0.0-beta.12-mac-arm64.dmg",
    trustedSource: true,
  };
  const feedBeta12: UpdateCandidate = {
    ...base,
    version: "3.0.0-beta.12",
    source: "feed",
    provider: "generic-feed",
    mode: "auto",
    installerUrl: "https://www.agents-anywhere.com/v3/AgentsAnywhere-3.0.0-beta.12-mac-arm64.dmg",
    trustedSource: true,
  };

  assert.equal(selectWinningUpdateCandidate([feedBeta11, serverBeta12]), serverBeta12);
  assert.equal(selectWinningUpdateCandidate([serverBeta12, feedBeta12]), feedBeta12);
});
