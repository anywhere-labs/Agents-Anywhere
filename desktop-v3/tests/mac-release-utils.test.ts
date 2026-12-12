import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

interface MacReleaseUtilsModule {
  isExcludedConnectorPackage(name: string): boolean;
  findMacUpdateManifestPaths(releaseDir: string): string[];
  computeSha512Base64(filePath: string): Promise<string>;
  syncMacUpdateManifest(
    ymlPath: string,
    releaseDir: string,
  ): Promise<{ manifestPath: string; updatedFiles: Array<{ file: string; previousSize: number; size: number }> }>;
  verifyMacUpdateManifest(
    ymlPath: string,
    releaseDir: string,
  ): Promise<Array<{ file: string; size: number }>>;
}

const here = path.dirname(fileURLToPath(import.meta.url));
const moduleUrl = pathToFileURL(path.resolve(here, "..", "..", "scripts", "mac-release-utils.mjs")).href;
const mod = (await import(moduleUrl)) as MacReleaseUtilsModule;

test("isExcludedConnectorPackage excludes platform Claude SDK binaries while keeping JS SDK and other native packages", () => {
  assert.equal(mod.isExcludedConnectorPackage("@anthropic-ai/claude-agent-sdk"), false);
  assert.equal(mod.isExcludedConnectorPackage("@anthropic-ai/claude-agent-sdk-darwin-arm64"), true);
  assert.equal(mod.isExcludedConnectorPackage("@anthropic-ai/claude-agent-sdk-darwin-x64"), true);
  assert.equal(mod.isExcludedConnectorPackage("@anthropic-ai/claude-agent-sdk-win32-x64"), true);
  assert.equal(mod.isExcludedConnectorPackage("@anthropic-ai/claude-agent-sdk-linux-x64"), true);
  assert.equal(mod.isExcludedConnectorPackage("meshcall-router-darwin-arm64"), false);
  assert.equal(mod.isExcludedConnectorPackage("@lydell/node-pty-darwin-arm64"), false);
  assert.equal(mod.isExcludedConnectorPackage("@corsair-dev/frpc-darwin-arm64"), false);
});

test("syncMacUpdateManifest updates post-staple zip & dmg hashes/sizes and verifyMacUpdateManifest enforces exact match", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aa-mac-manifest-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const zipName = "AgentsAnywhere-3.0.0-beta.6-mac-universal.zip";
  const dmgName = "AgentsAnywhere-3.0.0-beta.6-mac-universal.dmg";
  const zipBytes = Buffer.from("post-staple-zip-bytes-with-ticket");
  const dmgBytes = Buffer.from("post-staple-dmg-bytes-with-ticket-attached");
  writeFileSync(path.join(dir, zipName), zipBytes);
  writeFileSync(path.join(dir, dmgName), dmgBytes);

  const ymlPath = path.join(dir, "beta-mac.yml");
  writeFileSync(
    ymlPath,
    [
      "version: 3.0.0-beta.6",
      "files:",
      `  - url: ${zipName}`,
      "    sha512: STALE_ZIP_SHA==",
      "    size: 10",
      `  - url: ${dmgName}`,
      "    sha512: STALE_DMG_SHA==",
      "    size: 20",
      `path: ${zipName}`,
      "sha512: STALE_ZIP_SHA==",
      "releaseDate: '2026-12-12T12:00:00.000Z'",
      "",
    ].join("\n"),
    "utf8",
  );

  assert.deepEqual(mod.findMacUpdateManifestPaths(dir), [ymlPath]);

  await assert.rejects(() => mod.verifyMacUpdateManifest(ymlPath, dir), /hash\/size mismatch/);

  const synced = await mod.syncMacUpdateManifest(ymlPath, dir);
  assert.equal(synced.updatedFiles.length, 2);

  const expectedZipSha = createHash("sha512").update(zipBytes).digest("base64");
  const expectedDmgSha = createHash("sha512").update(dmgBytes).digest("base64");
  const updatedYml = readFileSync(ymlPath, "utf8");
  assert.match(updatedYml, new RegExp(`sha512: ${expectedZipSha.replace(/[+/=]/g, "\\$&")}`));
  assert.match(updatedYml, new RegExp(`sha512: ${expectedDmgSha.replace(/[+/=]/g, "\\$&")}`));
  assert.match(updatedYml, new RegExp(`size: ${zipBytes.length}`));
  assert.match(updatedYml, new RegExp(`size: ${dmgBytes.length}`));
  assert.match(updatedYml, new RegExp(`^sha512: ${expectedZipSha.replace(/[+/=]/g, "\\$&")}$`, "m"));

  const verified = await mod.verifyMacUpdateManifest(ymlPath, dir);
  assert.deepEqual(verified, [
    { file: zipName, size: zipBytes.length },
    { file: dmgName, size: dmgBytes.length },
  ]);

  // Corrupting a file after sync causes verifyMacUpdateManifest to fail.
  writeFileSync(path.join(dir, dmgName), Buffer.from("tampered"));
  await assert.rejects(() => mod.verifyMacUpdateManifest(ymlPath, dir), /hash\/size mismatch/);
});
