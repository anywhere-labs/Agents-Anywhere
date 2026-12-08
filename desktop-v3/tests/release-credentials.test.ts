import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

interface ReleaseCredentials {
  environment: Record<string, string | undefined>;
  signing: { source: "none" | "p12" | "keychain"; identity: string | null };
  notarization: "none" | "apple-id" | "api-key" | "keychain-profile";
  reason: string | null;
}

interface ReleaseCredentialsModule {
  readMacReleaseCredentials(env: Record<string, string | undefined>): ReleaseCredentials;
  readWindowsReleaseCredentials(env: Record<string, string | undefined>): ReleaseCredentials;
  parseDeveloperIdIdentities(output: string): string[];
  applyKeychainIdentity(credentials: ReleaseCredentials, identity: string | null): ReleaseCredentials;
  withoutReleaseSecrets(env: Record<string, string | undefined>): Record<string, string | undefined>;
}

const here = path.dirname(fileURLToPath(import.meta.url));
const moduleUrl = pathToFileURL(path.resolve(here, "..", "..", "scripts", "release-credentials.mjs")).href;
const mod = (await import(moduleUrl)) as ReleaseCredentialsModule;

test("readMacReleaseCredentials validates all-or-nothing signing and notarization groups", () => {
  const unsigned = mod.readMacReleaseCredentials({ CSC_IDENTITY_AUTO_DISCOVERY: "false" });
  assert.equal(unsigned.signing.source, "none");
  assert.equal(unsigned.notarization, "none");

  assert.throws(
    () => mod.readMacReleaseCredentials({ APPLE_ID: "a@b.com" }),
    /Incomplete macOS notarization credentials/,
  );
  assert.throws(
    () => mod.readMacReleaseCredentials({ MAC_CERT_P12_BASE64: "MIIB" }),
    /missing MACOS_SIGN_IDENTITY/,
  );

  const profileCreds = mod.readMacReleaseCredentials({
    CSC_NAME: "Developer ID Application: Anywhere Labs (TEAM123456)",
    APPLE_KEYCHAIN_PROFILE: "aa-notary",
  });
  assert.equal(profileCreds.signing.source, "keychain");
  assert.equal(profileCreds.notarization, "keychain-profile");
  assert.equal(profileCreds.environment.CSC_NAME, "Anywhere Labs (TEAM123456)");
});

test("applyKeychainIdentity restricts auto-discovery to Developer ID Application identities", () => {
  const identities = mod.parseDeveloperIdIdentities(
    [
      '  1) AAAA "Apple Development: Alice (DEV1)"',
      '  2) BBBB "Developer ID Application: Anywhere Labs (TEAM1)"',
    ].join("\n"),
  );
  assert.deepEqual(identities, ["Developer ID Application: Anywhere Labs (TEAM1)"]);

  const base = mod.readMacReleaseCredentials({});
  const withId = mod.applyKeychainIdentity(base, identities[0]!);
  assert.equal(withId.signing.source, "keychain");
  assert.equal(withId.environment.CSC_NAME, "Anywhere Labs (TEAM1)");

  const withoutId = mod.applyKeychainIdentity(base, null);
  assert.equal(withoutId.signing.source, "none");
  assert.equal(withoutId.environment.CSC_IDENTITY_AUTO_DISCOVERY, "false");
});

test("readWindowsReleaseCredentials and withoutReleaseSecrets enforce secret hygiene", () => {
  assert.throws(
    () => mod.readWindowsReleaseCredentials({ WIN_CSC_KEY_PASSWORD: "secret" }),
    /missing WIN_CSC_LINK/,
  );
  const win = mod.readWindowsReleaseCredentials({
    WIN_CSC_LINK: "/certs/win.pfx",
    WIN_CSC_KEY_PASSWORD: "secret",
  });
  assert.equal(win.signing.source, "p12");

  const sanitized = mod.withoutReleaseSecrets({
    PATH: "/usr/bin",
    APPLE_APP_SPECIFIC_PASSWORD: "pw",
    CSC_KEY_PASSWORD: "pw",
    WIN_CSC_KEY_PASSWORD: "pw",
  });
  assert.equal(sanitized.PATH, "/usr/bin");
  assert.equal("APPLE_APP_SPECIFIC_PASSWORD" in sanitized, false);
  assert.equal("CSC_KEY_PASSWORD" in sanitized, false);
  assert.equal("WIN_CSC_KEY_PASSWORD" in sanitized, false);

  // GitHub Actions populates unset secrets as empty strings; strip them so electron-builder
  // never treats CSC_LINK="" as a path to the current directory.
  const ciUnsetMac = mod.readMacReleaseCredentials({
    PATH: "/usr/bin",
    CSC_LINK: "",
    CSC_KEY_PASSWORD: "",
    CSC_NAME: "   ",
    MAC_CERT_P12_BASE64: "",
    APPLE_API_KEY: "",
  });
  assert.equal("CSC_LINK" in ciUnsetMac.environment, false);
  assert.equal("CSC_KEY_PASSWORD" in ciUnsetMac.environment, false);
  assert.equal("CSC_NAME" in ciUnsetMac.environment, false);
  assert.equal("APPLE_API_KEY" in ciUnsetMac.environment, false);

  const ciUnsetWin = mod.readWindowsReleaseCredentials({
    PATH: "C:\\Windows",
    WIN_CERT_P12_BASE64: "",
    WIN_CSC_LINK: "",
    WIN_CSC_KEY_PASSWORD: "",
  });
  assert.equal(ciUnsetWin.signing.source, "none");
  assert.equal("WIN_CSC_LINK" in ciUnsetWin.environment, false);
  assert.equal("WIN_CSC_KEY_PASSWORD" in ciUnsetWin.environment, false);
});
