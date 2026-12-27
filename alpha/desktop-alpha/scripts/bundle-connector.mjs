#!/usr/bin/env node
/**
 * Stage `connector-v3` into `desktop-v3/build/connector/` for bundled standard Node (with `ELECTRON_RUN_AS_NODE=1` fallback):
 *   dist/src/cli-bundle.mjs     single-file esbuild ESM bundle of Connector + all pure-JS deps (zod, ajv, aap, meshcall, ws, xterm)
 *   dist/src/orches-bundle.mjs  lightweight single-file esbuild ESM bundle of TS `orches` CLI (lazily delegates login/logout to `./cli-bundle.mjs`)
 *   dist/src/plugin-host-worker.mjs isolated Agent Plugin Host worker
 *   bin/node-<platform>-<arch>[.exe] shared standard Node.js runtime (avoids `ELECTRON_RUN_AS_NODE=1`)
 *   bin/codex-bridge-<platform>-<arch>[.exe] native Codex desktop bridge
 *   node_modules/**             ONLY external native/binary packages (meshcall-router-*, @lydell/node-pty*, @corsair-dev/frpc-*)
 *                               plus pure-JS `@anthropic-ai/claude-agent-sdk` (platform `claude-agent-sdk-*` binaries excluded;
 *                               Connector launches the user's installed `claude` CLI via `pathToClaudeCodeExecutable`)
 *   desktop-entry.mjs           bootstraps `runCli` after stripping `ELECTRON_RUN_AS_NODE`
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { build as esbuild } from "esbuild";

import {
  isExcludedConnectorPackage,
  isStandaloneNodeBinary,
  parseNodeShasum,
  resolveBundledNodePlan,
  resolveCodexBridgeSourceDir,
  resolveNodeArchiveExtractCommand,
  resolveNodeDistSpec,
} from "./mac-release-utils.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const isAlphaDir =
  path.basename(root).endsWith("-alpha") || path.basename(path.dirname(root)) === "alpha";
const alphaConnectorDir = path.join(root, "..", "connector-alpha");
const defaultConnectorDir =
  isAlphaDir && existsSync(alphaConnectorDir)
    ? alphaConnectorDir
    : path.join(root, "..", "connector-v3");
const src = path.resolve(process.env.AA_DESKTOP_CONNECTOR_SRC ?? defaultConnectorDir);
const target = path.join(root, "build", "connector");

function run(cmd, args, options = {}) {
  console.log(`$ ${cmd} ${args.join(" ")}  (in ${options.cwd ?? process.cwd()})`);
  const result = spawnSync(cmd, args, {
    stdio: "inherit",
    shell: process.platform === "win32" && (cmd === "corepack" || cmd.endsWith(".cmd") || cmd.endsWith(".bat")),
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

const repoRoot = isAlphaDir ? path.resolve(root, "..", "..") : path.resolve(root, "..");
const buildAapScript = path.join(repoRoot, "scripts", "build-aap.mjs");
if (existsSync(buildAapScript)) {
  run(process.execPath, [buildAapScript, isAlphaDir ? "alpha" : "stable"], { cwd: repoRoot });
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

const EXTERNAL_NATIVE_ROOTS = ["@lydell/node-pty", "@anthropic-ai/claude-agent-sdk"];

// Collect ONLY external native/binary package trees (plus meshcall's platform router binaries),
// skipping excluded optional platform binaries such as `@anthropic-ai/claude-agent-sdk-*`.
const externalPackages = new Set();
function collectPackageTree(fromDir, name, optional) {
  if (isExcludedConnectorPackage(name)) return;
  const dir = resolvePackageDir(name, fromDir);
  if (!dir) {
    if (optional) return;
    console.error(`missing external package ${name} (from ${path.relative(src, fromDir) || "connector-v3"})`);
    process.exit(1);
  }
  if (externalPackages.has(dir)) return;
  externalPackages.add(dir);
  const pkg = readJson(path.join(dir, "package.json"));
  for (const dep of Object.keys(pkg.dependencies ?? {})) {
    collectPackageTree(dir, dep, false);
  }
  for (const opt of Object.keys(pkg.optionalDependencies ?? {})) {
    if (isExcludedConnectorPackage(opt)) continue;
    collectPackageTree(dir, opt, true);
  }
}

const manifest = readJson(path.join(src, "package.json"));
const meshcallDir = resolvePackageDir("meshcall", src);
const meshcallManifest = meshcallDir ? readJson(path.join(meshcallDir, "package.json")) : null;
if (meshcallDir && meshcallManifest) {
  for (const opt of Object.keys(meshcallManifest.optionalDependencies ?? {})) {
    if (opt.startsWith("meshcall-router-")) {
      collectPackageTree(meshcallDir, opt, true);
    }
  }
}

// Also walk connector-v3's dependency closure solely to locate nested external roots (e.g. claude-agent-sdk under aap-adapter-claude).
const visitedAll = new Set();
function discoverExternalRoots(fromDir, deps, optional) {
  for (const name of Object.keys(deps ?? {})) {
    const dir = resolvePackageDir(name, fromDir);
    if (!dir) {
      if (optional) continue;
      console.error(`missing dependency ${name} (from ${path.relative(src, fromDir) || "connector-v3"})`);
      process.exit(1);
    }
    if (EXTERNAL_NATIVE_ROOTS.includes(name) || name.startsWith("meshcall-router-")) {
      collectPackageTree(fromDir, name, optional);
      continue;
    }
    if (visitedAll.has(dir)) continue;
    visitedAll.add(dir);
    const pkg = readJson(path.join(dir, "package.json"));
    discoverExternalRoots(dir, pkg.dependencies, false);
    discoverExternalRoots(dir, pkg.optionalDependencies, true);
  }
}
discoverExternalRoots(src, manifest.dependencies, false);
discoverExternalRoots(src, manifest.optionalDependencies, true);

rmSync(target, { recursive: true, force: true });
mkdirSync(path.join(target, "dist", "src"), { recursive: true });

// Bundle all Connector JS + pure-JS dependencies into a single ESM file (eliminates ~1,700 loose files from zod/ajv/aap/meshcall).
const bundlePath = path.join(target, "dist", "src", "cli-bundle.mjs");
await esbuild({
  entryPoints: [path.join(src, "dist", "src", "cli.js")],
  outfile: bundlePath,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  nodePaths: [path.join(src, "node_modules")],
  legalComments: "none",
  logLevel: "warning",
  banner: {
    js: 'import { createRequire as __aaBundleCreateRequire } from "node:module";\nconst require = __aaBundleCreateRequire(import.meta.url);',
  },
  external: [
    "@lydell/node-pty",
    "@lydell/node-pty-*",
    "@anthropic-ai/claude-agent-sdk",
    "@anthropic-ai/claude-agent-sdk-*",
    "meshcall-router-*",
  ],
});

// Bundle the single-file TS `orches` CLI right next to `cli-bundle.mjs`.
// Redirect its lazy `./cli/cli-runner.js` login/logout delegate to `./cli-bundle.mjs` and keep
// `orches-local-probe.ts` decoupled from ConnectorHost/AAP/xterm/Cordis so the single-file ESM
// bundle stays ~1.8 MiB (real LocalAdmin/credential deps `meshcall`/`zod`/`state-db` stay inlined,
// vs ~5.5 MiB for `cli-bundle.mjs`) with ~90ms cold startup on bundled standard Node.
const orchesEntrySrc = path.join(src, "dist", "src", "orches-cli.js");
const orchesBundlePath = path.join(target, "dist", "src", "orches-bundle.mjs");
if (!existsSync(orchesEntrySrc)) {
  console.error(`orches CLI entry not found at ${orchesEntrySrc}`);
  process.exit(1);
}
const orchesBuildResult = await esbuild({
  entryPoints: [orchesEntrySrc],
  outfile: orchesBundlePath,
  bundle: true,
  metafile: true,
  platform: "node",
  format: "esm",
  target: "node22",
  nodePaths: [path.join(src, "node_modules")],
  legalComments: "none",
  logLevel: "warning",
  plugins: [
    {
      name: "redirect-cli-runner-to-bundle",
      setup(build) {
        build.onResolve({ filter: /^\.\/cli\/cli-runner\.js$/ }, () => ({
          path: "./cli-bundle.mjs",
          external: true,
        }));
      },
    },
  ],
  banner: {
    js: 'import { createRequire as __aaBundleCreateRequire } from "node:module";\nconst require = __aaBundleCreateRequire(import.meta.url);',
  },
  external: [
    "./cli-bundle.mjs",
    "@lydell/node-pty",
    "@lydell/node-pty-*",
    "@anthropic-ai/claude-agent-sdk",
    "@anthropic-ai/claude-agent-sdk-*",
    "meshcall-router-*",
  ],
});
const forbiddenOrchesInputs = Object.keys(orchesBuildResult.metafile?.inputs ?? {}).filter((inputPath) =>
  /(?:^|\/)(?:node_modules\/(?:cordis|@anywhere-labs\/aap-adapter-[^/]+)|plugins\/builtin\/[^/]+-plugin\.js$)/.test(
    inputPath.replace(/\\/g, "/"),
  ),
);
if (forbiddenOrchesInputs.length > 0) {
  console.error(
    `orches-bundle.mjs unexpectedly pulled in heavy Connector/Plugin runtime modules:\n  - ${forbiddenOrchesInputs.join("\n  - ")}`,
  );
  process.exit(1);
}

// Bundle the isolated Agent Plugin Host worker right next to `cli-bundle.mjs` so
// `PluginHostSupervisor` resolves `./plugin-host-worker.mjs` inside packaged Desktop builds.
const pluginHostEntrySrc = path.join(src, "dist", "src", "plugin-host", "worker-entry.js");
const pluginHostWorkerPath = path.join(target, "dist", "src", "plugin-host-worker.mjs");
if (!existsSync(pluginHostEntrySrc)) {
  console.error(`plugin host worker entry not found at ${pluginHostEntrySrc}`);
  process.exit(1);
}
await esbuild({
  entryPoints: [pluginHostEntrySrc],
  outfile: pluginHostWorkerPath,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  nodePaths: [path.join(src, "node_modules")],
  legalComments: "none",
  logLevel: "warning",
  banner: {
    js: 'import { createRequire as __aaBundleCreateRequire } from "node:module";\nconst require = __aaBundleCreateRequire(import.meta.url);',
  },
  external: [
    "@lydell/node-pty",
    "@lydell/node-pty-*",
    "@anthropic-ai/claude-agent-sdk",
    "@anthropic-ai/claude-agent-sdk-*",
    "meshcall-router-*",
  ],
});
if (readFileSync(pluginHostWorkerPath, "utf8").includes("spec/v0.1/schema.json")) {
  console.error(
    "plugin-host-worker.mjs unexpectedly bundled @anywhere-labs/aap export-schema.js CLI side effect!",
  );
  process.exit(1);
}

// Copy Antigravity native Sidecar plugin runtime scripts next to `cli-bundle.mjs` so
// `installAgySidecar()`'s `new URL("sidecar.js", import.meta.url)` works inside packaged Electron bundles.
const agyPkgDir = resolvePackageDir("@anywhere-labs/aap-adapter-agy", src);
if (!agyPkgDir) {
  console.error(`missing @anywhere-labs/aap-adapter-agy package in ${src}`);
  process.exit(1);
}
const agyNativeDir = path.join(agyPkgDir, "dist", "src", "native");
const stagedAgySidecarFiles = [];
for (const fileName of ["sidecar.js", "connect.js"]) {
  const srcFile = path.join(agyNativeDir, fileName);
  if (!existsSync(srcFile)) {
    console.error(
      `required Antigravity sidecar runtime script missing: ${srcFile} (rebuild @anywhere-labs/aap-adapter-agy first)`,
    );
    process.exit(1);
  }
  cpSync(srcFile, path.join(target, "dist", "src", fileName));
  stagedAgySidecarFiles.push(fileName);
}

const keepRuntimeFiles = (srcFile, fromPkgDir) => {
  const rel = path.relative(fromPkgDir, srcFile);
  if (!rel) return true;
  if (rel.split(path.sep).includes("node_modules")) return false;
  if (/\.(?:d\.ts|d\.cts|d\.mts|map)$/i.test(rel)) return false;
  return true;
};

for (const dir of [...externalPackages].sort()) {
  const pkg = readJson(path.join(dir, "package.json"));
  const destDir = path.join(target, "node_modules", ...pkg.name.split("/"));
  mkdirSync(path.dirname(destDir), { recursive: true });
  cpSync(dir, destDir, {
    recursive: true,
    filter: (file) => keepRuntimeFiles(file, dir),
  });
}

// On macOS Universal builds (arm64 + x64), ensure both Darwin architecture sibling packages
// (meshcall-router-darwin-*, @lydell/node-pty-darwin-*) are staged into build/connector/node_modules
// so Intel Macs run natively without missing binaries.
const universalMac = process.platform === "darwin" && process.env.AA_DESKTOP_MAC_UNIVERSAL === "1";
const targetArch = (process.env.AA_DESKTOP_TARGET_ARCH || process.arch).trim();
const crossArch = !universalMac && targetArch !== process.arch;
const registry = (
  process.env.npm_config_registry ||
  process.env.YARN_NPM_REGISTRY_SERVER ||
  "https://registry.npmjs.org"
).replace(/\/+$/, "");
const cacheDir = path.join(root, "build", ".universal-cache");

function fetchRegistryPackage(pkgName, version, destDir) {
  mkdirSync(cacheDir, { recursive: true });
  const tarballBase = pkgName.includes("/") ? pkgName.split("/")[1] : pkgName;
  const tarballUrl = `${registry}/${pkgName}/-/${tarballBase}-${version}.tgz`;
  const cacheFile = path.join(cacheDir, `${pkgName.replace("/", "__")}@${version}.tgz`);
  if (!existsSync(cacheFile)) {
    const tmpFile = `${cacheFile}.${process.pid}.tmp`;
    console.log(`[bundle-connector] fetching ${pkgName}@${version}`);
    run("curl", ["-fsSL", "--retry", "3", "--retry-delay", "2", "-o", tmpFile, tarballUrl]);
    cpSync(tmpFile, cacheFile);
    rmSync(tmpFile, { force: true });
  }
  mkdirSync(destDir, { recursive: true });
  run("tar", ["-xzf", cacheFile, "--strip-components=1", "-C", destDir]);
}

if (universalMac) {
  const stagedPackages = [...externalPackages].map((dir) => readJson(path.join(dir, "package.json")));
  for (const pkg of stagedPackages) {
    if (isExcludedConnectorPackage(pkg.name ?? "")) continue;
    const match = /^(.*-darwin-)(arm64|x64)$/.exec(pkg.name ?? "");
    if (!match || !pkg.version) continue;
    const siblingName = `${match[1]}${match[2] === "arm64" ? "x64" : "arm64"}`;
    if (isExcludedConnectorPackage(siblingName)) continue;
    const destDir = path.join(target, "node_modules", ...siblingName.split("/"));
    if (existsSync(path.join(destDir, "package.json"))) continue;

    fetchRegistryPackage(siblingName, pkg.version, destDir);
    externalPackages.add(destDir);
  }
  for (const requiredArch of ["arm64", "x64"]) {
    const routerPkg = path.join(target, "node_modules", `meshcall-router-darwin-${requiredArch}`, "package.json");
    if (!existsSync(routerPkg)) {
      console.error(`macOS universal build missing required package meshcall-router-darwin-${requiredArch}`);
      process.exit(1);
    }
  }
}

// Cross-arch builds (e.g. an x64 package on an arm64 runner): `yarn install` only fetched the host's
// platform packages, so swap each `-<platform>-<hostArch>` package for its `-<platform>-<targetArch>` sibling.
if (crossArch) {
  if (!["arm64", "x64"].includes(targetArch)) {
    console.error(`unsupported AA_DESKTOP_TARGET_ARCH: ${targetArch}`);
    process.exit(1);
  }
  const hostSuffix = `-${process.platform}-${process.arch}`;
  for (const dir of [...externalPackages]) {
    const pkg = readJson(path.join(dir, "package.json"));
    if (!pkg.name?.endsWith(hostSuffix) || !pkg.version) continue;
    const siblingName = `${pkg.name.slice(0, -hostSuffix.length)}-${process.platform}-${targetArch}`;
    rmSync(path.join(target, "node_modules", ...pkg.name.split("/")), { recursive: true, force: true });
    externalPackages.delete(dir);
    const destDir = path.join(target, "node_modules", ...siblingName.split("/"));
    if (!existsSync(path.join(destDir, "package.json"))) {
      fetchRegistryPackage(siblingName, pkg.version, destDir);
    }
    externalPackages.add(destDir);
  }
  const routerPkg = path.join(target, "node_modules", `meshcall-router-${process.platform}-${targetArch}`, "package.json");
  if (!existsSync(routerPkg)) {
    console.error(`${targetArch} build missing required package meshcall-router-${process.platform}-${targetArch}`);
    process.exit(1);
  }
}

// Stage prebuilt `frpc` binary package(s) (`@corsair-dev/frpc-<platform>-<arch>`) for Desktop port previews.
// Note: upstream npm tarballs ship Unix `frpc` with mode 0644, so we explicitly chmod 0755 after staging.
const desktopManifest = readJson(path.join(root, "package.json"));
const requiredFrpcPackages = universalMac
  ? ["@corsair-dev/frpc-darwin-arm64", "@corsair-dev/frpc-darwin-x64"]
  : ["darwin", "linux", "win32"].includes(process.platform) && ["arm64", "x64"].includes(targetArch)
    ? [`@corsair-dev/frpc-${process.platform}-${targetArch}`]
    : [];

const stagedFrpcPackages = [];
for (const pkgName of requiredFrpcPackages) {
  const destDir = path.join(target, "node_modules", ...pkgName.split("/"));
  const localDir = path.join(root, "node_modules", ...pkgName.split("/"));
  if (existsSync(path.join(localDir, "package.json"))) {
    mkdirSync(path.dirname(destDir), { recursive: true });
    cpSync(localDir, destDir, {
      recursive: true,
      filter: (file) => keepRuntimeFiles(file, localDir),
    });
  } else {
    const pinnedVersion = desktopManifest.optionalDependencies?.[pkgName];
    if (!pinnedVersion) {
      console.error(`desktop-v3/package.json optionalDependencies missing version for ${pkgName}`);
      process.exit(1);
    }
    fetchRegistryPackage(pkgName, pinnedVersion, destDir);
  }
  const binName = pkgName.includes("-win32-") ? "frpc.exe" : "frpc";
  const binPath = path.join(destDir, binName);
  if (!existsSync(binPath)) {
    console.error(`staged ${pkgName} is missing expected binary at ${binPath}`);
    process.exit(1);
  }
  if (!pkgName.includes("-win32-")) {
    chmodSync(binPath, 0o755);
  }
  externalPackages.add(destDir);
  stagedFrpcPackages.push(pkgName);
}

// Stage shared standard Node.js runtime(s) into `build/connector/bin/node-<platform>-<arch>[.exe]`
// so `orches`, `anywhere-cli`, and managed Connector run directly on standard Node without `ELECTRON_RUN_AS_NODE=1`.
const binTargets = universalMac
  ? [
      { platform: "darwin", arch: "arm64" },
      { platform: "darwin", arch: "x64" },
    ]
  : ["darwin", "linux", "win32"].includes(process.platform) && ["arm64", "x64"].includes(targetArch)
    ? [{ platform: process.platform, arch: targetArch }]
    : [];

const nodeCacheDir = path.join(root, "build", ".node-cache");
const stagedNodeBins = [];

function downloadAndExtractNodeBinary(nodeVersion, platform, arch, outBin) {
  const spec = resolveNodeDistSpec(nodeVersion, platform, arch);
  mkdirSync(nodeCacheDir, { recursive: true });
  const shasumsCache = path.join(nodeCacheDir, `SHASUMS256-v${spec.version}.txt`);
  if (!existsSync(shasumsCache)) {
    const tmpSha = `${shasumsCache}.${process.pid}.tmp`;
    console.log(`[bundle-connector] fetching ${spec.shasumsUrl}`);
    run("curl", ["-fsSL", "--retry", "3", "--retry-delay", "2", "-o", tmpSha, spec.shasumsUrl]);
    cpSync(tmpSha, shasumsCache);
    rmSync(tmpSha, { force: true });
  }
  const expectedSha = parseNodeShasum(readFileSync(shasumsCache, "utf8"), spec.filename);
  if (!expectedSha) {
    console.error(`SHA-256 entry for ${spec.filename} not found in ${spec.shasumsUrl}`);
    process.exit(1);
  }
  const archiveCache = path.join(nodeCacheDir, spec.filename);
  if (!existsSync(archiveCache)) {
    const tmpArchive = `${archiveCache}.${process.pid}.tmp`;
    console.log(`[bundle-connector] fetching ${spec.url}`);
    run("curl", ["-fsSL", "--retry", "3", "--retry-delay", "2", "-o", tmpArchive, spec.url]);
    cpSync(tmpArchive, archiveCache);
    rmSync(tmpArchive, { force: true });
  }
  const actualSha = createHash("sha256").update(readFileSync(archiveCache)).digest("hex");
  if (actualSha !== expectedSha) {
    rmSync(archiveCache, { force: true });
    console.error(`SHA-256 mismatch for ${spec.filename}: expected ${expectedSha}, got ${actualSha}`);
    process.exit(1);
  }

  const extractDir = path.join(nodeCacheDir, `.extract-${spec.version}-${platform}-${arch}-${process.pid}`);
  rmSync(extractDir, { recursive: true, force: true });
  mkdirSync(extractDir, { recursive: true });
  try {
    const extractCmd = resolveNodeArchiveExtractCommand(spec, archiveCache, extractDir);
    run(extractCmd.command, extractCmd.args);
    const extractedBin = path.join(extractDir, ...spec.innerBinPath.split("/"));
    if (!existsSync(extractedBin)) {
      console.error(`extracted Node binary missing at ${extractedBin}`);
      process.exit(1);
    }
    mkdirSync(path.dirname(outBin), { recursive: true });
    cpSync(extractedBin, outBin);
    if (platform !== "win32") chmodSync(outBin, 0o755);
  } finally {
    rmSync(extractDir, { recursive: true, force: true });
  }
}

const nodePlan = resolveBundledNodePlan({ targets: binTargets });
for (const item of nodePlan) {
  const outBin = path.join(target, "bin", item.outName);
  if (item.source === "env" || item.source === "host") {
    if (item.source === "env" && !isStandaloneNodeBinary(item.path, { platform: item.platform })) {
      console.error(
        `AA_BUNDLED_NODE_BIN (${item.path}) is not a standalone self-contained Node binary (links external shared libraries such as libnode); supply an official Node.js binary instead.`,
      );
      process.exit(1);
    }
    const resolvedBin = realpathSync(item.path);
    mkdirSync(path.dirname(outBin), { recursive: true });
    cpSync(resolvedBin, outBin);
    if (item.platform !== "win32") chmodSync(outBin, 0o755);
    if (item.platform === process.platform && item.arch === process.arch) {
      const smoke = spawnSync(outBin, ["-v"], { encoding: "utf8", timeout: 10_000 });
      if (smoke.status !== 0) {
        rmSync(outBin, { force: true });
        console.error(
          `staged bundled Node binary failed self-check (${outBin} -v -> status=${smoke.status ?? smoke.signal}): ${(smoke.stderr || smoke.stdout || "").trim()}`,
        );
        process.exit(1);
      }
    }
    stagedNodeBins.push(`${item.outName} (${item.source})`);
  } else if (item.source === "download") {
    downloadAndExtractNodeBinary(item.version, item.platform, item.arch, outBin);
    if (item.platform === process.platform && item.arch === process.arch) {
      const smoke = spawnSync(outBin, ["-v"], { encoding: "utf8", timeout: 10_000 });
      if (smoke.status !== 0) {
        rmSync(outBin, { force: true });
        console.error(
          `downloaded bundled Node binary failed self-check (${outBin} -v -> status=${smoke.status ?? smoke.signal}): ${(smoke.stderr || smoke.stdout || "").trim()}`,
        );
        process.exit(1);
      }
    }
    stagedNodeBins.push(`${item.outName} (v${item.version})`);
  } else if (process.env.AA_REQUIRE_BUNDLED_NODE === "1") {
    console.error(`AA_REQUIRE_BUNDLED_NODE=1 is set, but could not stage ${item.outName} (${item.reason})`);
    process.exit(1);
  } else {
    console.warn(
      `warning: skipping bundled Node runtime ${item.outName} (${item.reason}; set AA_BUNDLED_NODE_BIN or AA_BUNDLED_NODE_DOWNLOAD=1 to include)`,
    );
  }
}

// Build & stage the native Go `codex-bridge` binary into `build/connector/bin/codex-bridge-<platform>-<arch>[.exe]`.
const codexBridgeSrc = resolveCodexBridgeSourceDir(root);
const stagedCodexBridgeBins = [];
const prebuiltCodexBridge = process.env.AA_CODEX_BRIDGE_BIN?.trim();
if (prebuiltCodexBridge && binTargets.length === 1 && existsSync(prebuiltCodexBridge)) {
  const { platform, arch } = binTargets[0];
  const ext = platform === "win32" ? ".exe" : "";
  const binDir = path.join(target, "bin");
  const outBin = path.join(binDir, `codex-bridge-${platform}-${arch}${ext}`);
  mkdirSync(binDir, { recursive: true });
  cpSync(prebuiltCodexBridge, outBin);
  if (platform !== "win32") chmodSync(outBin, 0o755);
  stagedCodexBridgeBins.push(path.basename(outBin));
} else if (binTargets.length > 0 && existsSync(path.join(codexBridgeSrc, "go.mod"))) {
  const goCheck = spawnSync("go", ["version"], { encoding: "utf8" });
  if (goCheck.status === 0) {
    const binDir = path.join(target, "bin");
    mkdirSync(binDir, { recursive: true });
    for (const { platform, arch } of binTargets) {
      const goos = platform === "win32" ? "windows" : platform;
      const goarch = arch === "x64" ? "amd64" : arch;
      const ext = platform === "win32" ? ".exe" : "";
      const outBin = path.join(binDir, `codex-bridge-${platform}-${arch}${ext}`);
      run("go", ["build", "-trimpath", "-ldflags", "-s -w", "-o", outBin, "."], {
        cwd: codexBridgeSrc,
        env: { ...process.env, CGO_ENABLED: "0", GOOS: goos, GOARCH: goarch },
      });
      if (platform !== "win32") chmodSync(outBin, 0o755);
      stagedCodexBridgeBins.push(path.basename(outBin));
    }
  } else if (process.env.AA_REQUIRE_CODEX_BRIDGE_BIN === "1") {
    console.error("AA_REQUIRE_CODEX_BRIDGE_BIN=1 is set, but `go` toolchain was not found on PATH");
    process.exit(1);
  } else {
    console.warn("warning: `go` toolchain not found; skipping native codex-bridge binary");
  }
} else if (binTargets.length > 0 && process.env.AA_REQUIRE_CODEX_BRIDGE_BIN === "1") {
  console.error(`AA_REQUIRE_CODEX_BRIDGE_BIN=1 is set, but codex-bridge source was not found at ${codexBridgeSrc}`);
  process.exit(1);
}

writeFileSync(
  path.join(target, "package.json"),
  `${JSON.stringify(
    {
      name: manifest.name,
      version: manifest.version,
      private: true,
      type: "module",
      main: "dist/src/cli-bundle.mjs",
    },
    null,
    2,
  )}\n`,
);

const meshcallVersionLine = meshcallManifest?.version
  ? `if (!process.env.MESHCALL_ROUTER_VERSION) process.env.MESHCALL_ROUTER_VERSION = ${JSON.stringify(meshcallManifest.version)};\n`
  : "";

const frpcResolveSnippet = `import { existsSync as __aaExistsSync } from "node:fs";
import * as __aaPath from "node:path";
import { fileURLToPath as __aaFileURLToPath } from "node:url";

if (!process.env.AA_FRPC_BIN?.trim()) {
  const __aaFrpcBin = __aaPath.join(
    __aaPath.dirname(__aaFileURLToPath(import.meta.url)),
    "node_modules",
    "@corsair-dev",
    \`frpc-\${process.platform}-\${process.arch}\`,
    process.platform === "win32" ? "frpc.exe" : "frpc",
  );
  if (__aaExistsSync(__aaFrpcBin)) process.env.AA_FRPC_BIN = __aaFrpcBin;
}
if (!process.env.AA_CODEX_BRIDGE_BIN?.trim()) {
  const __aaCodexBridgeBin = __aaPath.join(
    __aaPath.dirname(__aaFileURLToPath(import.meta.url)),
    "bin",
    \`codex-bridge-\${process.platform}-\${process.arch}\${process.platform === "win32" ? ".exe" : ""}\`,
  );
  if (__aaExistsSync(__aaCodexBridgeBin)) process.env.AA_CODEX_BRIDGE_BIN = __aaCodexBridgeBin;
}
`;

writeFileSync(
  path.join(target, "desktop-entry.mjs"),
  `// Desktop entry for bundled connector-v3, executed with Electron's Node (ELECTRON_RUN_AS_NODE=1).
// Strip ELECTRON_RUN_AS_NODE immediately so spawned ACP/AAP agent CLIs never inherit it.
${frpcResolveSnippet}delete process.env.ELECTRON_RUN_AS_NODE;
${meshcallVersionLine}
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

const { runCli } = await import("./dist/src/cli-bundle.mjs");
const code = await runCli(process.argv.slice(2));
process.exit(code);
`,
);

writeFileSync(
  path.join(target, "cli-entry.mjs"),
  `// Standalone CLI entry for PATH-installed 'aa-connector' & 'orches', executed via Electron (ELECTRON_RUN_AS_NODE=1).
// Strip ELECTRON_RUN_AS_NODE immediately so spawned ACP/AAP agent CLIs never inherit it.
${frpcResolveSnippet}delete process.env.ELECTRON_RUN_AS_NODE;
${meshcallVersionLine}
const { runCli } = await import("./dist/src/cli-bundle.mjs");
const code = await runCli(process.argv.slice(2));
process.exit(code);
`,
);

function countFiles(dir) {
  let count = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) count += countFiles(full);
    else if (entry.isFile()) count += 1;
  }
  return count;
}

const routers = existsSync(path.join(target, "node_modules"))
  ? readdirSync(path.join(target, "node_modules")).filter((name) => name.startsWith("meshcall-router-")).sort()
  : [];
const bundleMiB = (statSync(bundlePath).size / (1024 * 1024)).toFixed(2);
const orchesBundleKiB = (statSync(orchesBundlePath).size / 1024).toFixed(1);
const totalFiles = countFiles(target);
console.log(
  `connector bundle → ${path.relative(root, target)} (cli-bundle ${bundleMiB} MiB + orches-bundle ${orchesBundleKiB} KiB + ${externalPackages.size} native packages, ${totalFiles} total files; router: ${routers.join(", ") || "none"}; frpc: ${stagedFrpcPackages.join(", ") || "none"}; node: ${stagedNodeBins.join(", ") || "electron-fallback"}; codex-bridge: ${stagedCodexBridgeBins.join(", ") || "none"}; agy-sidecar: ${stagedAgySidecarFiles.join(", ") || "none"})`,
);
if (routers.length === 0) {
  console.warn("warning: no meshcall-router binary package found; local Router may fail to start");
}
