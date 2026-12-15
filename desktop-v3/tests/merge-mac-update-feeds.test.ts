import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

interface MergeModule {
  mergeMacUpdateFeeds(byArch: Record<string, string>): string;
  parseUpdateFeed(text: string): { entries: Array<{ key: string; raw?: string }>; files: Array<Array<[string, string]>> };
}

const here = path.dirname(fileURLToPath(import.meta.url));
const moduleUrl = pathToFileURL(path.resolve(here, "..", "..", "scripts", "merge-mac-update-feeds.mjs")).href;
const mod = (await import(moduleUrl)) as MergeModule;

// Same layout electron-builder writes for a single-arch macOS build.
function feed(arch: "x64" | "arm64", version = "3.0.0-beta.5"): string {
  return [
    `version: ${version}`,
    "files:",
    `  - url: AgentsAnywhere-${version}-mac-${arch}.zip`,
    `    sha512: ${arch}-zip-sha==`,
    "    size: 300",
    `  - url: AgentsAnywhere-${version}-mac-${arch}.dmg`,
    `    sha512: ${arch}-dmg-sha==`,
    "    size: 310",
    `path: AgentsAnywhere-${version}-mac-${arch}.zip`,
    `sha512: ${arch}-zip-sha==`,
    "releaseDate: '2026-12-11T04:30:18.683Z'",
    "",
  ].join("\n");
}

test("mergeMacUpdateFeeds lists both architectures, zips first and x64 before arm64", () => {
  const merged = mod.mergeMacUpdateFeeds({ arm64: feed("arm64"), x64: feed("x64") });
  const parsed = mod.parseUpdateFeed(merged);
  const urls = parsed.files.map((file) => file.find(([key]) => key === "url")?.[1]);
  assert.deepEqual(urls, [
    "AgentsAnywhere-3.0.0-beta.5-mac-x64.zip",
    "AgentsAnywhere-3.0.0-beta.5-mac-arm64.zip",
    "AgentsAnywhere-3.0.0-beta.5-mac-x64.dmg",
    "AgentsAnywhere-3.0.0-beta.5-mac-arm64.dmg",
  ]);
  assert.match(merged, /^version: 3\.0\.0-beta\.5$/m);
  assert.match(merged, /^path: AgentsAnywhere-3\.0\.0-beta\.5-mac-x64\.zip$/m);
  assert.match(merged, /^sha512: x64-zip-sha==$/m);
  assert.match(merged, /^releaseDate: '2026-12-11T04:30:18\.683Z'$/m);
});

test("mergeMacUpdateFeeds rejects missing, mismatched or mislabelled feeds", () => {
  assert.throws(() => mod.mergeMacUpdateFeeds({ x64: feed("x64") }), /Missing arm64/);
  assert.throws(
    () => mod.mergeMacUpdateFeeds({ x64: feed("x64"), arm64: feed("arm64", "3.0.0-beta.6") }),
    /Version mismatch/,
  );
  assert.throws(() => mod.mergeMacUpdateFeeds({ x64: feed("arm64"), arm64: feed("arm64") }), /x64 feed lists an arm64 file/);
  assert.throws(() => mod.parseUpdateFeed("version: 1\nfiles:\n  - url: a.zip\nextra:\n  nested: true\n"), /Unsupported value/);
});

test("mergeSha256Sums preserves CI hashes while adding/overwriting macOS hashes deterministically", async () => {
  const relModUrl = pathToFileURL(path.resolve(here, "..", "..", "scripts", "release-mac-local.mjs")).href;
  const relMod = (await import(relModUrl)) as {
    mergeSha256Sums(existing: string, updates: Record<string, string>): string;
  };
  const winHash = "a".repeat(64);
  const oldMacHash = "b".repeat(64);
  const newMacHash = "c".repeat(64);
  const x64MacHash = "d".repeat(64);
  const existing = `${winHash}  AgentsAnywhere-3.0.0-beta.9-win-x64.exe\n${oldMacHash}  AgentsAnywhere-3.0.0-beta.9-mac-arm64.dmg\n`;
  const merged = relMod.mergeSha256Sums(existing, {
    "AgentsAnywhere-3.0.0-beta.9-mac-arm64.dmg": newMacHash.toUpperCase(),
    "AgentsAnywhere-3.0.0-beta.9-mac-x64.dmg": x64MacHash,
  });
  assert.equal(
    merged,
    [
      `${newMacHash}  AgentsAnywhere-3.0.0-beta.9-mac-arm64.dmg`,
      `${x64MacHash}  AgentsAnywhere-3.0.0-beta.9-mac-x64.dmg`,
      `${winHash}  AgentsAnywhere-3.0.0-beta.9-win-x64.exe`,
      "",
    ].join("\n"),
  );
});
