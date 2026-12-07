#!/usr/bin/env node
/**
 * Stage `connector-v3` into `desktop-v3/build/connector/` for Electron (`ELECTRON_RUN_AS_NODE=1`):
 *   dist/src/**.js            compiled Connector runtime & CLI
 *   dist/generated/**.js      generated typed MeshCall clients
 *   node_modules/**           production dependency closure (meshcall, aap, platform meshcall-router-*, etc.)
 *   desktop-entry.mjs         bootstraps `runCli` after stripping `ELECTRON_RUN_AS_NODE`
 */

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const src = path.resolve(process.env.AA_DESKTOP_CONNECTOR_SRC ?? path.join(root, "..", "connector-v3"));
const target = path.join(root, "build", "connector");

function run(cmd, args, options = {}) {
  console.log(`$ ${cmd} ${args.join(" ")}  (in ${options.cwd ?? process.cwd()})`);
  const result = spawnSync(cmd, args, {
    stdio: "inherit",
    shell: process.platform === "win32",
    ...options,
  });
  if (result.status !== 0) {
    console.error(`${cmd} ${args.join(" ")} failed (${result.status ?? result.signal})`);
    process.exit(result.status ?? 1);
  }
}

if (!existsSync(path.join(src, "package.json"))) {
  console.error(`connector-v3 not found at ${src}`);
  process.exit(1);
}

const yarnEnv = { ...process.env, YARN_NODE_LINKER: "node-modules" };
if (!existsSync(path.join(src, "node_modules"))) {
  run("corepack", ["yarn", "install"], { cwd: src, env: yarnEnv });
}
run("corepack", ["yarn", "build"], { cwd: src, env: yarnEnv });

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));

function resolvePackageDir(name, fromDir) {
  let dir = fromDir;
  while (dir.startsWith(src)) {
    const candidate = path.join(dir, "node_modules", name);
    if (existsSync(path.join(candidate, "package.json"))) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

const packages = new Set();
function collect(fromDir, deps, optional) {
  for (const name of Object.keys(deps ?? {})) {
    const dir = resolvePackageDir(name, fromDir);
    if (!dir) {
      if (optional) continue;
      console.error(`missing dependency ${name} (from ${path.relative(src, fromDir) || "connector-v3"})`);
      process.exit(1);
    }
    if (packages.has(dir)) continue;
    packages.add(dir);
    const manifest = readJson(path.join(dir, "package.json"));
    collect(dir, manifest.dependencies, false);
    collect(dir, manifest.optionalDependencies, true);
  }
}

const manifest = readJson(path.join(src, "package.json"));
collect(src, manifest.dependencies, false);
collect(src, manifest.optionalDependencies, true);

rmSync(target, { recursive: true, force: true });
mkdirSync(target, { recursive: true });

const copyJsOnly = (file) => !file.endsWith(".d.ts") && !file.endsWith(".map");
cpSync(path.join(src, "dist", "src"), path.join(target, "dist", "src"), {
  recursive: true,
  filter: copyJsOnly,
});
if (existsSync(path.join(src, "dist", "generated"))) {
  cpSync(path.join(src, "dist", "generated"), path.join(target, "dist", "generated"), {
    recursive: true,
    filter: copyJsOnly,
  });
}

for (const dir of [...packages].sort()) {
  const rel = path.relative(src, dir);
  cpSync(dir, path.join(target, rel), {
    recursive: true,
    filter: (file) => !path.relative(dir, file).split(path.sep).includes("node_modules"),
  });
}

// On macOS Universal builds (arm64 + x64), ensure both Darwin architecture sibling packages
// (meshcall-router-darwin-*, @lydell/node-pty-darwin-*, @anthropic-ai/claude-agent-sdk-darwin-*)
// are staged into build/connector/node_modules so Intel Macs run natively without missing binaries.
const universalMac = process.platform === "darwin" && process.env.AA_DESKTOP_MAC_UNIVERSAL === "1";
if (universalMac) {
  const registry = (process.env.npm_config_registry || "https://registry.npmjs.org").replace(/\/+$/, "");
  const cacheDir = path.join(root, "build", ".universal-cache");
  mkdirSync(cacheDir, { recursive: true });
  const stagedPackages = [...packages].map((dir) => readJson(path.join(dir, "package.json")));
  for (const pkg of stagedPackages) {
    const match = /^(.*-darwin-)(arm64|x64)$/.exec(pkg.name ?? "");
    if (!match || !pkg.version) continue;
    const siblingName = `${match[1]}${match[2] === "arm64" ? "x64" : "arm64"}`;
    const destDir = path.join(target, "node_modules", ...siblingName.split("/"));
    if (existsSync(path.join(destDir, "package.json"))) continue;

    const tarballBase = siblingName.includes("/") ? siblingName.split("/")[1] : siblingName;
    const tarballUrl = `${registry}/${siblingName}/-/${tarballBase}-${pkg.version}.tgz`;
    const cacheFile = path.join(cacheDir, `${siblingName.replace("/", "__")}@${pkg.version}.tgz`);
    if (!existsSync(cacheFile)) {
      const tmpFile = `${cacheFile}.${process.pid}.tmp`;
      console.log(`[bundle-connector] fetching macOS universal sibling ${siblingName}@${pkg.version}`);
      run("curl", ["-fsSL", "--retry", "3", "--retry-delay", "2", "-o", tmpFile, tarballUrl]);
      cpSync(tmpFile, cacheFile);
      rmSync(tmpFile, { force: true });
    }
    mkdirSync(destDir, { recursive: true });
    run("tar", ["-xzf", cacheFile, "--strip-components=1", "-C", destDir]);
    packages.add(destDir);
  }
  for (const requiredArch of ["arm64", "x64"]) {
    const routerPkg = path.join(target, "node_modules", `meshcall-router-darwin-${requiredArch}`, "package.json");
    if (!existsSync(routerPkg)) {
      console.error(`macOS universal build missing required package meshcall-router-darwin-${requiredArch}`);
      process.exit(1);
    }
  }
}

writeFileSync(
  path.join(target, "package.json"),
  `${JSON.stringify(
    {
      name: manifest.name,
      version: manifest.version,
      private: true,
      type: "module",
      main: "dist/src/index.js",
    },
    null,
    2,
  )}\n`,
);

writeFileSync(
  path.join(target, "desktop-entry.mjs"),
  `// Desktop entry for bundled connector-v3, executed with Electron's Node (ELECTRON_RUN_AS_NODE=1).
// Strip ELECTRON_RUN_AS_NODE immediately so spawned ACP/AAP agent CLIs never inherit it.
delete process.env.ELECTRON_RUN_AS_NODE;

// Backup watchdog in case Desktop dies abruptly without closing stdin.
const parent = process.ppid;
const watchdog = setInterval(() => {
  try {
    process.kill(parent, 0);
  } catch {
    clearInterval(watchdog);
    process.kill(process.pid, "SIGTERM");
  }
}, 5000);
watchdog.unref();

const { runCli } = await import("./dist/src/cli.js");
const code = await runCli(process.argv.slice(2));
process.exit(code);
`,
);

const routers = [...packages]
  .filter((dir) => path.basename(dir).startsWith("meshcall-router-"))
  .map((dir) => path.basename(dir));
console.log(
  `connector bundle → ${path.relative(root, target)} (${packages.size} packages; router: ${routers.join(", ") || "none"})`,
);
if (routers.length === 0) {
  console.warn("warning: no meshcall-router binary package found; local Router may fail to start");
}
