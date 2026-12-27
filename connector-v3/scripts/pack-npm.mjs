#!/usr/bin/env node
/**
 * Stage a clean, self-contained npm package (`anywhere-cli`) into `connector-v3/dist-npm/`.
 *
 * Why a staging bundle instead of publishing `connector-v3/` directly:
 * - In the monorepo, `@anywhere-labs/aap*` come from the local Git Submodule (`file:../vendor/aap/...`)
 *   which is not on the public npm registry yet.
 * - Bundling `connector-v3` + vendored AAP pure-JS code with esbuild while keeping real public npm packages
 *   (`meshcall`, `@anthropic-ai/claude-agent-sdk`, `zod`, `ws`, and optional `@lydell/node-pty`) external
 *   lets `npm install -g anywhere-cli` work out of the box on macOS, Linux, and Windows while
 *   letting npm install only the user's native platform router & PTY binaries.
 *
 * Usage:
 *   node scripts/pack-npm.mjs [--out <dir>] [--skip-build] [--pack] [--smoke]
 */

import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { build as esbuild } from "esbuild";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONNECTOR_ROOT = path.resolve(HERE, "..");
const REPO_ROOT = existsSync(path.join(CONNECTOR_ROOT, "..", "scripts", "build-aap.mjs"))
  ? path.resolve(CONNECTOR_ROOT, "..")
  : path.resolve(CONNECTOR_ROOT, "..", "..");
const NPM_PACKAGE_NAME = "anywhere-cli";

function parseArgs(argv) {
  let outDir = path.join(CONNECTOR_ROOT, "dist-npm");
  let skipBuild = false;
  let pack = false;
  let smoke = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--out") {
      const next = argv[++i];
      if (!next) throw new Error("--out requires a directory path");
      outDir = path.resolve(next);
    } else if (arg === "--skip-build") {
      skipBuild = true;
    } else if (arg === "--pack") {
      pack = true;
    } else if (arg === "--smoke") {
      smoke = true;
      pack = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { outDir, skipBuild, pack, smoke };
}

function run(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, {
    stdio: "inherit",
    shell: process.platform === "win32",
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} exited with ${result.status ?? result.signal}`);
  }
}

function runCapture(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, {
    encoding: "utf8",
    shell: process.platform === "win32",
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `${cmd} ${args.join(" ")} exited with ${result.status ?? result.signal}:\n${result.stderr ?? ""}${result.stdout ?? ""}`,
    );
  }
  return (result.stdout ?? "").trim();
}

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, "utf8"));
}

function resolveDepSpec(pkgPath, depName, fallback) {
  if (!existsSync(pkgPath)) return fallback;
  const pkg = readJson(pkgPath);
  return pkg.dependencies?.[depName] ?? pkg.optionalDependencies?.[depName] ?? fallback;
}

function npmReadme(version) {
  return `# ${NPM_PACKAGE_NAME}

Agents Anywhere CLI (\`anywhere-cli\`) and Orches cross-device agent orchestration CLI (\`orches\`).

- Manage native model configurations directly across Claude Code, Codex, Gemini CLI, Pi, Oh My Pi, OpenCode, Kimi, Qwen, Goose, MiniMax, Kilo, and Copilot with zero daemon or proxy required (\`anywhere-cli config\` & \`anywhere-cli profile\`).
- Connect your machine to Agents Anywhere for remote control, files, terminals, previews, and local/cloud MCP (\`anywhere-cli login\`, \`anywhere-cli serve\`).
- Orchestrate coding agents across connected devices (\`orches\`).

## Requirements

- Node.js \`>= 22.5.0\`

## Install

\`\`\`bash
# Beta channel (v3 preview)
npm install -g ${NPM_PACKAGE_NAME}@beta

# Stable channel
npm install -g ${NPM_PACKAGE_NAME}
\`\`\`

## Quick Start

### Configure coding agent models directly (no daemon required)

\`\`\`bash
# Inspect current configuration status across all installed agents
anywhere-cli config status

# Save a local Model Profile (API key stored privately at 0600)
anywhere-cli profile add my-relay --format anthropic-messages --url https://api.example.com --key sk-... --models claude-opus-4-6,claude-sonnet-4-6

# Preview and apply directly to native agent config files
anywhere-cli config diff claude --profile my-relay
anywhere-cli config apply claude --profile my-relay --best

# Restore original pre-takeover configuration cleanly at any time
anywhere-cli config restore claude
\`\`\`

### Connect this machine as a remote device (\`anywhere-cli\`)

\`\`\`bash
# Sign in (defaults to https://v3.agents-anywhere.com; pass --server for self-hosted)
anywhere-cli login

# Start Connector daemon and bring device online
anywhere-cli serve
anywhere-cli online --mode encrypted   # or --mode normal

# Pair with Web / Mobile interactively (for encrypted mode)
anywhere-cli pair
\`\`\`

### Orchestrate coding agents across devices (\`orches\`)

\`\`\`bash
orches login
orches status
orches devices
orches skill install
\`\`\`

## Documentation

- Repository: <https://github.com/anywhere-labs/Agents-Anywhere>
- Version: \`${version}\`
- License: Apache-2.0
`;
}

async function main() {
  const { outDir, skipBuild, pack, smoke } = parseArgs(process.argv.slice(2));
  const pkg = readJson(path.join(CONNECTOR_ROOT, "package.json"));

  if (!skipBuild) {
    const buildAapScript = path.join(REPO_ROOT, "scripts", "build-aap.mjs");
    if (existsSync(buildAapScript)) {
      const relProject = path.relative(REPO_ROOT, CONNECTOR_ROOT).split(path.sep).join("/");
      run(process.execPath, [buildAapScript, "--for-project", relProject], { cwd: REPO_ROOT });
    }
    run("corepack", ["yarn", "build"], {
      cwd: CONNECTOR_ROOT,
      env: { ...process.env, YARN_NODE_LINKER: "node-modules" },
    });
  }

  const cliJs = path.join(CONNECTOR_ROOT, "dist", "src", "cli.js");
  if (!existsSync(cliJs)) {
    throw new Error(`Compiled CLI not found at ${cliJs}; run 'corepack yarn build' first.`);
  }

  const meshcallPkgPath = path.join(CONNECTOR_ROOT, "node_modules", "meshcall", "package.json");
  const claudeAdapterPkgPath = path.join(
    CONNECTOR_ROOT,
    "node_modules",
    "@anywhere-labs",
    "aap-adapter-claude",
    "package.json",
  );

  const claudeSdkRange = resolveDepSpec(
    claudeAdapterPkgPath,
    "@anthropic-ai/claude-agent-sdk",
    undefined,
  );
  if (!claudeSdkRange) {
    throw new Error(`Could not resolve @anthropic-ai/claude-agent-sdk range from ${claudeAdapterPkgPath}`);
  }

  const dependencies = {
    "@anthropic-ai/claude-agent-sdk": claudeSdkRange,
    meshcall: pkg.dependencies.meshcall,
    ws: resolveDepSpec(meshcallPkgPath, "ws", "^8.21.3"),
    zod: resolveDepSpec(meshcallPkgPath, "zod", "^4"),
  };
  const optionalDependencies = {
    "@lydell/node-pty": pkg.optionalDependencies["@lydell/node-pty"],
  };

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(path.join(outDir, "dist"), { recursive: true });
  mkdirSync(path.join(outDir, "bin"), { recursive: true });

  const sharedExternal = [
    "meshcall",
    "meshcall/*",
    "meshcall-router-*",
    "@lydell/node-pty",
    "@lydell/node-pty-*",
    "@anthropic-ai/claude-agent-sdk",
    "@anthropic-ai/claude-agent-sdk-*",
    "zod",
    "zod/*",
    "ws",
  ];
  const sharedBanner = {
    js: 'import { createRequire as __aaNpmCreateRequire } from "node:module";\nconst require = __aaNpmCreateRequire(import.meta.url);',
  };

  const bundlePath = path.join(outDir, "dist", "cli-bundle.mjs");
  await esbuild({
    entryPoints: [cliJs],
    outfile: bundlePath,
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    nodePaths: [path.join(CONNECTOR_ROOT, "node_modules")],
    legalComments: "none",
    logLevel: "warning",
    banner: sharedBanner,
    external: sharedExternal,
  });

  // Bundle isolated Plugin Host worker next to `cli-bundle.mjs` when present (Alpha Plugin Host).
  const pluginHostEntrySrc = path.join(CONNECTOR_ROOT, "dist", "src", "plugin-host", "worker-entry.js");
  if (existsSync(pluginHostEntrySrc)) {
    const pluginHostWorkerPath = path.join(outDir, "dist", "plugin-host-worker.mjs");
    await esbuild({
      entryPoints: [pluginHostEntrySrc],
      outfile: pluginHostWorkerPath,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      nodePaths: [path.join(CONNECTOR_ROOT, "node_modules")],
      legalComments: "none",
      logLevel: "warning",
      banner: sharedBanner,
      external: sharedExternal,
    });
    if (readFileSync(pluginHostWorkerPath, "utf8").includes("spec/v0.1/schema.json")) {
      throw new Error(
        "plugin-host-worker.mjs unexpectedly bundled @anywhere-labs/aap export-schema.js CLI side effect!",
      );
    }
  }

  // Copy Antigravity Sidecar runtime scripts next to `cli-bundle.mjs` / `plugin-host-worker.mjs`
  // so `installAgySidecar()` resolves `new URL("sidecar.js", import.meta.url)` inside npm installs.
  const agyNativeDir = path.join(
    CONNECTOR_ROOT,
    "node_modules",
    "@anywhere-labs",
    "aap-adapter-agy",
    "dist",
    "src",
    "native",
  );
  for (const fileName of ["sidecar.js", "connect.js"]) {
    const srcFile = path.join(agyNativeDir, fileName);
    if (!existsSync(srcFile)) {
      throw new Error(
        `Required Antigravity sidecar runtime script missing: ${srcFile}. Rebuild @anywhere-labs/aap-adapter-agy first.`,
      );
    }
    copyFileSync(srcFile, path.join(outDir, "dist", fileName));
  }

  const anywhereCliBin = path.join(outDir, "bin", "anywhere-cli.mjs");
  writeFileSync(
    anywhereCliBin,
    `#!/usr/bin/env node
import { runCli } from "../dist/cli-bundle.mjs";

runCli(process.argv.slice(2)).then(
  (code) => {
    process.exit(code);
  },
  (err) => {
    process.stderr.write(\`\${err instanceof Error ? err.message : String(err)}\\n\`);
    process.exit(1);
  },
);
`,
    "utf8",
  );

  const orchesBin = path.join(outDir, "bin", "orches.mjs");
  writeFileSync(
    orchesBin,
    `#!/usr/bin/env node
import { runCli, runOrchesCli } from "../dist/cli-bundle.mjs";

runOrchesCli(process.argv.slice(2), {
  delegateConnectorCli: (connectorArgv) => runCli(connectorArgv, { fromOrches: true }),
}).then(
  (code) => {
    process.exit(code);
  },
  (err) => {
    process.stderr.write(\`\${err instanceof Error ? err.message : String(err)}\\n\`);
    process.exit(1);
  },
);
`,
    "utf8",
  );

  if (process.platform !== "win32") {
    chmodSync(anywhereCliBin, 0o755);
    chmodSync(orchesBin, 0o755);
  }

  const stagedManifest = {
    name: NPM_PACKAGE_NAME,
    version: pkg.version,
    description:
      "Agents Anywhere CLI (anywhere-cli): native coding-agent model config, remote Connector daemon, and Orches multi-device orchestration (orches)",
    license: "Apache-2.0",
    homepage: "https://agents-anywhere.com",
    repository: {
      type: "git",
      url: "git+https://github.com/anywhere-labs/Agents-Anywhere.git",
      directory: "connector-v3",
    },
    bugs: "https://github.com/anywhere-labs/Agents-Anywhere/issues",
    keywords: [
      "anywhere-cli",
      "agents-anywhere",
      "orches",
      "coding-agent",
      "agent-config",
      "claude-code",
      "codex",
      "opencode",
      "mcp",
      "meshcall",
    ],
    type: "module",
    bin: {
      "anywhere-cli": "./bin/anywhere-cli.mjs",
      orches: "./bin/orches.mjs",
    },
    files: ["bin", "dist", "README.md", "LICENSE"],
    engines: pkg.engines ?? { node: ">=22.5.0" },
    publishConfig: {
      access: "public",
    },
    dependencies,
    optionalDependencies,
  };

  writeFileSync(
    path.join(outDir, "package.json"),
    `${JSON.stringify(stagedManifest, null, 2)}\n`,
    "utf8",
  );
  writeFileSync(path.join(outDir, "README.md"), npmReadme(pkg.version), "utf8");

  const licenseSrc = path.join(REPO_ROOT, "LICENSE");
  if (existsSync(licenseSrc)) {
    copyFileSync(licenseSrc, path.join(outDir, "LICENSE"));
  }

  const bundleKiB = (statSync(bundlePath).size / 1024).toFixed(1);
  console.log(
    `[pack-npm] staged ${NPM_PACKAGE_NAME}@${pkg.version} → ${path.relative(CONNECTOR_ROOT, outDir)} (bundle ${bundleKiB} KiB)`,
  );

  if (!pack) return;

  const packOut = runCapture("npm", ["pack", "--json"], { cwd: outDir });
  const packedEntries = JSON.parse(packOut);
  const tarballName = packedEntries[0]?.filename;
  if (!tarballName) {
    throw new Error(`npm pack did not report a tarball filename: ${packOut}`);
  }
  const tarballPath = path.join(outDir, tarballName);
  const tarballKiB = (statSync(tarballPath).size / 1024).toFixed(1);
  console.log(`[pack-npm] packed ${tarballName} (${tarballKiB} KiB)`);

  if (!smoke) return;

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "aa-npm-smoke-"));
  const tmpDataDir = path.join(tmpRoot, "data");
  try {
    console.log(`[pack-npm] smoke-testing isolated npm install in ${tmpRoot}`);
    writeFileSync(
      path.join(tmpRoot, "package.json"),
      JSON.stringify({ name: "aa-npm-smoke", private: true }, null, 2),
      "utf8",
    );
    run("npm", ["install", "--no-audit", "--no-fund", tarballPath], { cwd: tmpRoot });

    const installedPkgDist = path.join(tmpRoot, "node_modules", NPM_PACKAGE_NAME, "dist");
    const requiredInstalledDist = ["sidecar.js", "connect.js"];
    if (existsSync(pluginHostEntrySrc)) {
      requiredInstalledDist.push("plugin-host-worker.mjs");
    }
    for (const fileName of requiredInstalledDist) {
      const installedFile = path.join(installedPkgDist, fileName);
      if (!existsSync(installedFile)) {
        throw new Error(
          `Packed ${NPM_PACKAGE_NAME} tarball is missing required runtime file: dist/${fileName}`,
        );
      }
    }

    const binExt = process.platform === "win32" ? ".cmd" : "";
    const installedCli = path.join(tmpRoot, "node_modules", ".bin", `anywhere-cli${binExt}`);
    const installedOrches = path.join(tmpRoot, "node_modules", ".bin", `orches${binExt}`);
    const legacyConnector = path.join(tmpRoot, "node_modules", ".bin", `aa-connector${binExt}`);
    if (existsSync(legacyConnector)) {
      throw new Error("Legacy aa-connector bin must NOT be exposed by anywhere-cli package");
    }

    const cVer = runCapture(installedCli, ["--version"], { cwd: tmpRoot });
    const oVer = runCapture(installedOrches, ["--version"], { cwd: tmpRoot });
    if (cVer !== pkg.version || oVer !== pkg.version) {
      throw new Error(`Version mismatch: expected ${pkg.version}, got anywhere-cli=${cVer}, orches=${oVer}`);
    }

    const cHelp = runCapture(installedCli, ["--help"], { cwd: tmpRoot });
    if (!cHelp.includes("anywhere-cli") || !cHelp.includes("config ") || !cHelp.includes("profile ") || !cHelp.includes("pair [list")) {
      throw new Error("anywhere-cli --help output missing expected commands");
    }

    const statusJson = JSON.parse(
      runCapture(installedCli, ["--data-dir", tmpDataDir, "--json", "status"], { cwd: tmpRoot }),
    );
    if (statusJson?.ok !== true || statusJson?.data?.connector_version !== pkg.version) {
      throw new Error(`Unexpected status output: ${JSON.stringify(statusJson)}`);
    }

    const cfgStatusJson = JSON.parse(
      runCapture(installedCli, ["--data-dir", tmpDataDir, "--json", "config", "status"], { cwd: tmpRoot }),
    );
    if (cfgStatusJson?.ok !== true || !Array.isArray(cfgStatusJson?.data?.configs)) {
      throw new Error(`Unexpected config status output: ${JSON.stringify(cfgStatusJson)}`);
    }

    const profileListJson = JSON.parse(
      runCapture(installedCli, ["--data-dir", tmpDataDir, "--json", "profile", "list"], { cwd: tmpRoot }),
    );
    if (profileListJson?.ok !== true || !Array.isArray(profileListJson?.data?.profiles)) {
      throw new Error(`Unexpected profile list output: ${JSON.stringify(profileListJson)}`);
    }

    const skillJson = JSON.parse(
      runCapture(installedOrches, ["--data-dir", tmpDataDir, "--json", "skill", "status"], {
        cwd: tmpRoot,
      }),
    );
    if (skillJson?.ok !== true || !Array.isArray(skillJson?.data?.targets)) {
      throw new Error(`Unexpected orches skill status output: ${JSON.stringify(skillJson)}`);
    }

    // Boot a real embedded LocalRouter + ConnectorHost via `serve --rpc --shutdown-on-stdin-close`
    // to verify meshcall-router binary, node:sqlite, zod, and bundled AAP adapters work end-to-end.
    const installedEntry = path.join(
      tmpRoot,
      "node_modules",
      "anywhere-cli",
      "bin",
      "anywhere-cli.mjs",
    );
    await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          installedEntry,
          "--data-dir",
          tmpDataDir,
          "serve",
          "--rpc",
          "--shutdown-on-stdin-close",
          "--port",
          "0",
          "--mcp-port",
          "0",
        ],
        { cwd: tmpRoot, stdio: ["pipe", "pipe", "pipe"] },
      );
      let out = "";
      let err = "";
      let readySeen = false;
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`Timed out waiting for serve --rpc ready line. stderr:\n${err}`));
      }, 20_000);

      child.stdout.on("data", (chunk) => {
        out += chunk.toString("utf8");
        const nl = out.indexOf("\n");
        if (!readySeen && nl !== -1) {
          readySeen = true;
          try {
            const ready = JSON.parse(out.slice(0, nl));
            if (ready?.event !== "ready" || !ready?.router_url) {
              throw new Error(`Invalid ready payload: ${out.slice(0, nl)}`);
            }
            child.stdin.end();
          } catch (parseErr) {
            clearTimeout(timer);
            child.kill("SIGKILL");
            reject(parseErr);
          }
        }
      });
      child.stderr.on("data", (chunk) => {
        err += chunk.toString("utf8");
      });
      child.on("error", (spawnErr) => {
        clearTimeout(timer);
        reject(spawnErr);
      });
      child.on("close", (exitCode) => {
        clearTimeout(timer);
        if (!readySeen) {
          reject(new Error(`serve --rpc exited (${exitCode}) before ready. stderr:\n${err}`));
          return;
        }
        if (exitCode !== 0) {
          reject(new Error(`serve --rpc exited with ${exitCode} after stdin close. stderr:\n${err}`));
          return;
        }
        resolve(undefined);
      });
    });

    console.log(
      `[pack-npm] smoke test passed: anywhere-cli@${cVer}, orches@${oVer}, status, config, profile, skill & live serve --rpc OK`,
    );
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(`[pack-npm] ERROR: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
