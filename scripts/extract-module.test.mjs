import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { extractModule } from "./extract-module.mjs";

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, "..");
const SCRIPT_PATH = path.join(THIS_DIR, "extract-module.mjs");

function loadTs() {
  for (const sub of ["connector-v3", "web-v3", "desktop-v3"]) {
    const pkg = path.join(REPO_ROOT, sub, "package.json");
    if (fs.existsSync(pkg)) {
      try {
        return createRequire(pkg)("typescript");
      } catch {
        // continue
      }
    }
  }
  throw new Error("typescript not installed in subprojects");
}

const ts = loadTs();

function makeTempProject(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-extract-module-test-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  return dir;
}

function assertZeroTsDiagnostics(projectDir) {
  const cfgPath = path.join(projectDir, "tsconfig.json");
  const cfgFile = ts.readConfigFile(cfgPath, ts.sys.readFile);
  assert.equal(cfgFile.error, undefined);
  const parsed = ts.parseJsonConfigFileContent(cfgFile.config, ts.sys, projectDir);
  const program = ts.createProgram(parsed.fileNames, parsed.options);
  const diags = ts.getPreEmitDiagnostics(program);
  const formatted = diags.map((d) => {
    const loc = d.file && d.start !== undefined ? d.file.getLineAndCharacterOfPosition(d.start) : null;
    const where = d.file ? `${path.relative(projectDir, d.file.fileName)}:${(loc?.line ?? 0) + 1}` : "global";
    return `${where}: TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`;
  });
  assert.deepEqual(formatted, []);
}

test("extracts declarations, generates NodeNext .js imports, prunes unused source imports, and updates project callers", (t) => {
  const dir = makeTempProject({
    "tsconfig.json": JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        strict: true,
        isolatedModules: true,
        noEmit: true,
        skipLibCheck: true,
      },
      include: ["src/**/*.ts"],
    }),
    "src/utils.ts": `
export interface DriverCtx {
  root: string;
}
export function joinSeg(a: string, b: string): string {
  return a + "/" + b;
}
export function trimSlash(s: string): string {
  return s.replace(/\\/+$/, "");
}
`,
    "src/monolith.ts": `
import { trimSlash } from "./utils.js";
import { joinSeg as joinPath, type DriverCtx } from "./utils.js";

export interface ExtractedSpec {
  id: string;
  target: string;
}

function privateAlphaHelper(ctx: DriverCtx): string {
  // Local shadowing should not confuse import analysis.
  const trimSlash = "shadowed";
  return joinPath(ctx.root, trimSlash);
}

/** Alpha driver implementation. */
export function buildAlphaSpec(ctx: DriverCtx): ExtractedSpec {
  return { id: "alpha", target: privateAlphaHelper(ctx) };
}

export function buildBetaPath(raw: string): string {
  return trimSlash(raw) + "/beta";
}

export const ALL_BUILDERS = [buildAlphaSpec];
`,
    "src/consumer.ts": `
import { buildAlphaSpec, buildBetaPath, type ExtractedSpec } from "./monolith.js";

export function runConsumer(): ExtractedSpec {
  const root = buildBetaPath("/tmp/");
  return buildAlphaSpec({ root });
}
`,
    "src/index.ts": `
export { ALL_BUILDERS, buildAlphaSpec, buildBetaPath, type ExtractedSpec } from "./monolith.js";
`,
  });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assertZeroTsDiagnostics(dir);

  const result = extractModule({
    cwd: dir,
    from: "src/monolith.ts",
    symbols: ["ExtractedSpec", "privateAlphaHelper", "buildAlphaSpec"],
    to: "src/sub/alpha.ts",
  });

  assert.deepEqual(result.movedSymbols, ["ExtractedSpec", "privateAlphaHelper", "buildAlphaSpec"]);
  assert.equal(result.updatedCallerFiles.length, 2);
  assert.ok(result.stats.fromLineDelta < 0);
  assert.ok(result.stats.toLinesAfter > 10);

  const alphaSrc = fs.readFileSync(path.join(dir, "src/sub/alpha.ts"), "utf8");
  const monolithSrc = fs.readFileSync(path.join(dir, "src/monolith.ts"), "utf8");
  const consumerSrc = fs.readFileSync(path.join(dir, "src/consumer.ts"), "utf8");
  const indexSrc = fs.readFileSync(path.join(dir, "src/index.ts"), "utf8");

  // `alpha.ts` gets rewritten relative import `../utils.js` with aliased `joinSeg as joinPath` + `type DriverCtx`, NOT `trimSlash`.
  assert.match(alphaSrc, /from "\.\.\/utils\.js";/);
  assert.match(alphaSrc, /joinSeg as joinPath/);
  assert.match(alphaSrc, /type DriverCtx/);
  assert.doesNotMatch(alphaSrc, /from "\.\.\/utils\.js"[^\n]*trimSlash/);
  assert.match(alphaSrc, /export function privateAlphaHelper/);
  assert.match(alphaSrc, /\/\*\* Alpha driver implementation\. \*\/\nexport function buildAlphaSpec/);

  // `monolith.ts` pruned `joinSeg as joinPath` and `DriverCtx`, kept `trimSlash`, and imported `buildAlphaSpec` for `ALL_BUILDERS`.
  assert.doesNotMatch(monolithSrc, /joinPath/);
  assert.doesNotMatch(monolithSrc, /DriverCtx/);
  assert.match(monolithSrc, /import \{ trimSlash \} from "\.\/utils\.js";/);
  assert.match(monolithSrc, /import \{ buildAlphaSpec \} from "\.\/sub\/alpha\.js";/);

  // `consumer.ts` & `index.ts` split imports/exports cleanly between `./monolith.js` and `./sub/alpha.js`.
  assert.match(consumerSrc, /import \{ buildBetaPath \} from "\.\/monolith\.js";/);
  assert.match(consumerSrc, /import \{ buildAlphaSpec, type ExtractedSpec \} from "\.\/sub\/alpha\.js";/);
  assert.match(indexSrc, /from "\.\/monolith\.js";/);
  assert.match(indexSrc, /from "\.\/sub\/alpha\.js";/);

  assertZeroTsDiagnostics(dir);
});

test("supports bundler/@/* path aliases, preset empty-drawer merging, --reexport facade mode, and --dry-run", (t) => {
  const dir = makeTempProject({
    "tsconfig.json": JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "ESNext",
        moduleResolution: "bundler",
        strict: true,
        isolatedModules: true,
        noEmit: true,
        paths: {
          "@/*": ["./*"],
        },
      },
      include: ["**/*.ts"],
    }),
    "lib/tunnel/index.ts": `/**
 * Preset empty drawer for extracted tunnel helpers.
 */

export {};
`,
    "lib/device-tunnel.ts": `
export interface TunnelEndpoint {
  url: string;
}

export function normalizeEndpoint(raw: string): TunnelEndpoint {
  return { url: raw.trim() };
}

export function formatEndpointLabel(ep: TunnelEndpoint): string {
  return \`[\${ep.url}]\`;
}

export function connectTunnel(raw: string): string {
  const ep = normalizeEndpoint(raw);
  return formatEndpointLabel(ep);
}
`,
    "app/page.ts": `
import { connectTunnel, normalizeEndpoint, type TunnelEndpoint } from "@/lib/device-tunnel";

export function renderPage(): TunnelEndpoint {
  connectTunnel("wss://example.com");
  return normalizeEndpoint("wss://example.com");
}
`,
  });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  assertZeroTsDiagnostics(dir);

  // Dry-run leaves files untouched.
  const beforeText = fs.readFileSync(path.join(dir, "lib/device-tunnel.ts"), "utf8");
  const dryRes = extractModule({
    cwd: dir,
    from: "lib/device-tunnel.ts",
    symbols: ["TunnelEndpoint", "normalizeEndpoint"],
    to: "lib/tunnel/index.ts",
    dryRun: true,
  });
  assert.equal(dryRes.dryRun, true);
  assert.equal(fs.readFileSync(path.join(dir, "lib/device-tunnel.ts"), "utf8"), beforeText);

  // Step 1: Extract into preset empty drawer (strips `export {};`, preserves `@/` alias in `app/page.ts`).
  extractModule({
    cwd: dir,
    from: "lib/device-tunnel.ts",
    symbols: ["TunnelEndpoint", "normalizeEndpoint"],
    to: "lib/tunnel/index.ts",
  });
  assertZeroTsDiagnostics(dir);

  const drawerAfterFirst = fs.readFileSync(path.join(dir, "lib/tunnel/index.ts"), "utf8");
  assert.doesNotMatch(drawerAfterFirst, /export \{\};/);
  assert.match(drawerAfterFirst, /Preset empty drawer/);
  const pageSrc = fs.readFileSync(path.join(dir, "app/page.ts"), "utf8");
  assert.match(pageSrc, /from "@\/lib\/tunnel"/);

  // Step 2: Second incremental extraction into the SAME file with `--reexport` facade mode.
  extractModule({
    cwd: dir,
    from: "lib/device-tunnel.ts",
    symbols: ["formatEndpointLabel"],
    to: "lib/tunnel/index.ts",
    reexport: true,
  });
  assertZeroTsDiagnostics(dir);

  const tunnelSrc = fs.readFileSync(path.join(dir, "lib/device-tunnel.ts"), "utf8");
  assert.match(tunnelSrc, /export \{ formatEndpointLabel \} from "\.\/tunnel";/);
});

test("CLI execution and negative error guards fail fast on invalid inputs", (t) => {
  const dir = makeTempProject({
    "a.ts": `
export const first = 1, second = 2;
export function validFn(): number {
  return first + second;
}
`,
    "b.ts": `
export function validFn(): number {
  return 42;
}
`,
  });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Negative 1: unknown symbol must fail with non-zero exit code via CLI.
  assert.throws(
    () =>
      execFileSync(
        process.execPath,
        [SCRIPT_PATH, "--from", "a.ts", "--symbols", "doesNotExist", "--to", "out.ts"],
        { cwd: dir, encoding: "utf8", stdio: "pipe" },
      ),
    /Symbol\(s\) not found at top level of a\.ts: doesNotExist/,
  );

  // Negative 2: partial extraction of multi-declarator `const first = 1, second = 2` must fail.
  assert.throws(
    () =>
      extractModule({
        cwd: dir,
        from: "a.ts",
        symbols: ["first"],
        to: "out.ts",
      }),
    /Multi-declarator statement \(first, second\)/,
  );

  // Negative 3: colliding symbol already declared in `--to` must fail without corrupting files.
  assert.throws(
    () =>
      extractModule({
        cwd: dir,
        from: "a.ts",
        symbols: ["validFn"],
        to: "b.ts",
      }),
    /already declares 'validFn'/,
  );

  // Positive CLI execution on `validFn` -> `c.ts`.
  const stdout = execFileSync(
    process.execPath,
    [SCRIPT_PATH, "--from", "a.ts", "--symbols", "validFn", "--to", "c.ts"],
    { cwd: dir, encoding: "utf8" },
  );
  assert.match(stdout, /Moved 1 symbol\(s\) \(validFn\)/);
  assert.ok(fs.existsSync(path.join(dir, "c.ts")));
});
