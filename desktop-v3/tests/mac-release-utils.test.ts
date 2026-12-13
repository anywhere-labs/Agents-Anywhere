import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  resolveActoolBinDir(
    env?: Record<string, string | undefined>,
    options?: { exists?: (p: string) => boolean; listApplications?: () => string[] },
  ): string | null;
  withActoolOnPath(
    env?: Record<string, string | undefined>,
    options?: { exists?: (p: string) => boolean; listApplications?: () => string[] },
  ): Record<string, string | undefined>;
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

test("withActoolOnPath prepends Xcode usr/bin and ignores the /usr/bin/actool xcrun stub", () => {
  const xcodeActoolDir = "/Applications/Xcode.app/Contents/Developer/usr/bin";
  const exists = (p: string) =>
    p === "/usr/bin/actool" || p === path.join(xcodeActoolDir, "actool");

  const resolved = mod.resolveActoolBinDir({ PATH: "/usr/bin:/bin" }, { exists, listApplications: () => [] });
  assert.equal(resolved, xcodeActoolDir);

  const updated = mod.withActoolOnPath({ PATH: "/usr/bin:/bin" }, { exists, listApplications: () => [] });
  assert.equal(updated.PATH, `${xcodeActoolDir}${path.delimiter}/usr/bin:/bin`);
  assert.equal(updated.DEVELOPER_DIR, "/Applications/Xcode.app/Contents/Developer");

  // Already on PATH (real Xcode dir) → untouched.
  const already = mod.withActoolOnPath(
    { PATH: `${xcodeActoolDir}${path.delimiter}/usr/bin` },
    { exists, listApplications: () => [] },
  );
  assert.equal(already.PATH, `${xcodeActoolDir}${path.delimiter}/usr/bin`);

  // DEVELOPER_DIR takes precedence over /Applications/Xcode.app.
  const customDev = "/opt/Xcode-27.app/Contents/Developer";
  const customBin = path.join(customDev, "usr", "bin");
  const customResolved = mod.resolveActoolBinDir(
    { PATH: "/usr/bin", DEVELOPER_DIR: customDev },
    { exists: (p) => p === "/usr/bin/actool" || p === path.join(customBin, "actool") || p === path.join(xcodeActoolDir, "actool"), listApplications: () => [] },
  );
  assert.equal(customResolved, customBin);
});

test("Desktop v3 icon packaging follows Apple Icon Composer (.icon) on macOS and full-bleed multi-size .ico on Windows", () => {
  const desktopRoot = path.resolve(here, "..", "..");
  const pkg = JSON.parse(readFileSync(path.join(desktopRoot, "package.json"), "utf8")) as {
    build: { mac: { icon: string }; win: { icon: string }; linux: { icon: string } };
  };
  assert.equal(pkg.build.mac.icon, "resources/AppIcon.icon");
  assert.equal(pkg.build.win.icon, "resources/icon.ico");
  assert.equal(pkg.build.linux.icon, "resources/icon.png");
  assert.equal(existsSync(path.join(desktopRoot, "resources", "AppIcon.icon", "icon.json")), true);

  // Packaged macOS apps must not override the native Assets.car / icon.icns Dock icon with a static PNG.
  const mainSource = readFileSync(path.join(desktopRoot, "src", "main", "main.ts"), "utf8");
  const setIconCalls = [...mainSource.matchAll(/app\.dock\?\.setIcon\(/g)];
  assert.ok(setIconCalls.length > 0, "expected dev-mode Dock icon fallback in main.ts");
  for (const match of setIconCalls) {
    const start = Math.max(0, (match.index ?? 0) - 220);
    const context = mainSource.slice(start, (match.index ?? 0) + 40);
    assert.match(context, /if\s*\(!app\.isPackaged\)/, "app.dock?.setIcon must be guarded by !app.isPackaged");
  }

  // Verify Windows icon.ico contains all 7 crisp standard sizes (16, 24, 32, 48, 64, 128, 256).
  const ico = readFileSync(path.join(desktopRoot, "resources", "icon.ico"));
  assert.equal(ico.readUInt16LE(0), 0);
  assert.equal(ico.readUInt16LE(2), 1);
  const count = ico.readUInt16LE(4);
  const sizes: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const w = ico.readUInt8(6 + i * 16);
    sizes.push(w === 0 ? 256 : w);
  }
  assert.deepEqual(sizes, [16, 24, 32, 48, 64, 128, 256]);
});
