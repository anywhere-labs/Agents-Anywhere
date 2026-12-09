import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

import {
  clearFileIndexCache,
  fsFindFiles,
  fuzzyScore,
  isPathLikeQuery,
  rankCandidates,
} from "../src/runtime/device/file-finder.js";

async function writeFiles(root: string, files: Record<string, string>) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, ...rel.split("/"));
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content);
  }
}

function hasGit(): boolean {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

describe("fuzzy scoring", () => {
  it("matches subsequences only, smart-case", () => {
    assert.equal(fuzzyScore("cmp", "composer.tsx") !== null, true);
    assert.equal(fuzzyScore("xyz", "composer.tsx"), null);
    assert.equal(fuzzyScore("Comp", "composer.tsx"), null, "uppercase makes the query case-sensitive");
    assert.notEqual(fuzzyScore("comp", "Composer.tsx"), null, "lowercase stays case-insensitive");
  });

  it("prefers boundary and consecutive matches", () => {
    const boundary = fuzzyScore("ui", "components/ui/button.tsx")!;
    const scattered = fuzzyScore("ui", "src/build.ts")!;
    assert.ok(boundary > scattered);
  });

  it("ranks a match in the file name above one spread over folders, shorter first", () => {
    const ranked = rankCandidates(
      "composer",
      [
        "web-v3/components/conversation/composer.tsx",
        "components/old/compose/server.ts",
        "docs/composer-notes/readme.md",
        "web-v3/components/conversation/",
        "composer.ts",
      ],
      3,
    );
    assert.deepEqual(ranked, [
      "composer.ts",
      "web-v3/components/conversation/composer.tsx",
      "docs/composer-notes/readme.md",
    ]);
  });

  it("follows path segments when the query has a slash", () => {
    const ranked = rankCandidates("conv/comp", ["a/conversation/composer.tsx", "a/composer.tsx", "conv.ts"], 5);
    assert.deepEqual(ranked, ["a/conversation/composer.tsx"]);
  });

  it("recognizes path-like queries", () => {
    for (const q of ["./", "../x", "~/", "~", "/etc", ".", "..", "C:\\Users", "d:/code"]) {
      assert.equal(isPathLikeQuery(q), true, q);
    }
    for (const q of ["src", "src/app", ".env", "..foo", "comp"]) {
      assert.equal(isPathLikeQuery(q), false, q);
    }
  });
});

describe("fsFindFiles", () => {
  let tmp: string;

  before(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "aa-find-files-"));
  });
  after(async () => {
    await fs.rm(tmp, { recursive: true, force: true });
  });
  beforeEach(() => clearFileIndexCache());

  it("walks a plain folder, lists the top level for an empty query, and skips heavy folders", async () => {
    const root = path.join(tmp, "plain");
    await writeFiles(root, {
      "README.md": "",
      "src/app/main.ts": "",
      "src/app/main.test.ts": "",
      "node_modules/pkg/main.ts": "",
      ".env.example": "",
    });
    const top = await fsFindFiles(root, "");
    assert.equal(top.source, "walk");
    assert.deepEqual(
      top.entries.map((e) => e.path),
      ["src/", ".env.example", "README.md"],
    );
    const found = await fsFindFiles(root, "main");
    assert.deepEqual(
      found.entries.map((e) => e.path),
      ["src/app/main.ts", "src/app/main.test.ts"],
    );
    assert.equal(found.entries[0]!.abs_path, path.join(root, "src", "app", "main.ts"));
    const dirs = await fsFindFiles(root, "app");
    assert.equal(dirs.entries[0]!.path, "src/app/");
    assert.equal(dirs.entries[0]!.is_dir, true);
    // A picked folder lists its direct children (drill-in), not fuzzy matches.
    const inside = await fsFindFiles(root, "src/");
    assert.deepEqual(
      inside.entries.map((e) => e.path),
      ["src/app/"],
    );
    const deeper = await fsFindFiles(root, "src/app/");
    assert.deepEqual(
      deeper.entries.map((e) => e.path),
      ["src/app/main.test.ts", "src/app/main.ts"],
    );
  });

  it("uses git ls-files inside a repository and respects .gitignore", { skip: !hasGit() }, async () => {
    const root = path.join(tmp, "repo");
    await writeFiles(root, {
      ".gitignore": "secret/\n*.log\n",
      "src/index.ts": "",
      "src/untracked-new.ts": "",
      "secret/keys.ts": "",
      "debug.log": "",
    });
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["add", ".gitignore", "src/index.ts"], { cwd: root });
    const res = await fsFindFiles(root, "ts", { maxResults: 50 });
    assert.equal(res.source, "git");
    const paths = res.entries.map((e) => e.path);
    assert.ok(paths.includes("src/index.ts"));
    assert.ok(paths.includes("src/untracked-new.ts"), "untracked files are candidates");
    assert.ok(!paths.some((p) => p.startsWith("secret/")), "ignored folders are not");
    const logs = await fsFindFiles(root, "debug");
    assert.deepEqual(logs.entries, []);

    // From a subfolder, paths are relative to it.
    const sub = await fsFindFiles(path.join(root, "src"), "index");
    assert.equal(sub.entries[0]!.path, "index.ts");
  });

  it("lists a folder for path-like queries, keeping the typed prefix", async () => {
    const root = path.join(tmp, "pathmode");
    await writeFiles(root, { "lib/alpha.ts": "", "lib/beta/x.ts": "", "lib/.hidden": "", "other.txt": "" });
    const inLib = await fsFindFiles(root, "./lib/");
    assert.equal(inLib.source, "dir");
    assert.deepEqual(
      inLib.entries.map((e) => [e.path, e.is_dir]),
      [
        ["./lib/beta/", true],
        ["./lib/alpha.ts", false],
      ],
    );
    const prefixed = await fsFindFiles(root, "./lib/al");
    assert.deepEqual(
      prefixed.entries.map((e) => e.path),
      ["./lib/alpha.ts"],
    );
    const hidden = await fsFindFiles(root, "./lib/.h");
    assert.deepEqual(
      hidden.entries.map((e) => e.path),
      ["./lib/.hidden"],
    );
    const up = await fsFindFiles(path.join(root, "lib"), "../oth");
    assert.deepEqual(
      up.entries.map((e) => e.abs_path),
      [path.join(root, "other.txt")],
    );
    const missing = await fsFindFiles(root, "./nope/");
    assert.deepEqual(missing.entries, []);
  });

  it("caps results and rejects a missing directory", async () => {
    const root = path.join(tmp, "many");
    const files: Record<string, string> = {};
    for (let i = 0; i < 40; i++) files[`f${i}.txt`] = "";
    await writeFiles(root, files);
    const res = await fsFindFiles(root, "f", { maxResults: 7 });
    assert.equal(res.entries.length, 7);
    await assert.rejects(fsFindFiles(path.join(tmp, "does-not-exist"), "x"), /no such file|not_found/i);
  });
});
