#!/usr/bin/env node
/**
 * Agents Anywhere Alpha — Unified Local Development Launcher (zero-dependency Node >= 22 ESM).
 *
 * Launches Alpha services & clients from `alpha/` with strict channel, port, data-dir, and bundle-ID
 * isolation so Stable and Alpha can run side-by-side on the same machine without conflict.
 */

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

const ALPHA_CLOUD_URL = "https://alpha.agents-anywhere.com/api/control";
const ALPHA_CONNECTOR_DATA_DIR = path.join(os.homedir(), ".agents-anywhere-alpha", "connector-v3");
const ALPHA_LOCAL_MCP_PORT = "18941";
const ALPHA_WEB_PORT = "3001";
const ALPHA_SERVER_HOST = "127.0.0.1";
const ALPHA_SERVER_PORT = "18081";
const ALPHA_ANDROID_APP_ID = "dev.agentsanywhere.v3.alpha";
const ALPHA_IOS_BUNDLE_ID = "com.agentsanywhere.app.alpha";

function cleanBaseEnv(overrides = {}) {
  const env = { ...process.env };
  // Never leak Electron's host override or Stable Desktop/Connector runtime overrides into Alpha child processes
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.AA_CHANNEL;
  delete env.AA_CONNECTOR_DATA_DIR;
  delete env.AA_DATA_DIR;
  delete env.AA_LOCAL_MCP_PORT;
  delete env.AA_LOCAL_MCP_URL;
  delete env.AA_LOCAL_MCP_TOKEN;
  delete env.AA_FRPC_BIN;
  delete env.AA_CODEX_BRIDGE_BIN;
  return { ...env, ...overrides };
}

function log(msg) {
  process.stdout.write(`[alpha-dev] ${msg}\n`);
}

function fail(msg, code = 1) {
  process.stderr.write(`[alpha-dev] ERROR: ${msg}\n`);
  process.exit(code);
}

function assertAlphaDir(relDir) {
  const full = path.join(REPO_ROOT, relDir);
  if (!fs.existsSync(full)) {
    fail(
      `Missing ${relDir}/ (未找到 ${relDir}/).\n` +
        `  Run 'node scripts/alpha-sync.mjs bootstrap' first to materialize alpha/.\n` +
        `  请先运行 'node scripts/alpha-sync.mjs bootstrap' 初始化 alpha/ 目录。`,
    );
  }
  return full;
}

function corepackCommand() {
  return process.platform === "win32" ? "corepack.cmd" : "corepack";
}

function ensureAlphaAapBuilt({ webOnly = false } = {}) {
  const script = path.join(REPO_ROOT, "scripts", "build-aap.mjs");
  if (!fs.existsSync(script)) return;
  const args = [script, "alpha", ...(webOnly ? ["--web-only"] : [])];
  runSyncOrFail(process.execPath, args, { cwd: REPO_ROOT, env: cleanBaseEnv() });
}

function runSyncOrFail(cmd, args, options = {}) {
  log(`$ ${cmd} ${args.join(" ")}  (cwd: ${path.relative(REPO_ROOT, options.cwd ?? REPO_ROOT) || "."})`);
  const res = spawnSync(cmd, args, {
    stdio: "inherit",
    shell: process.platform === "win32" && (cmd.endsWith(".cmd") || cmd.endsWith(".bat")),
    ...options,
  });
  if (res.error) {
    fail(`Failed to execute '${cmd}': ${res.error.message}`);
  }
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

function runStreaming(cmd, args, options = {}) {
  log(`$ ${cmd} ${args.join(" ")}  (cwd: ${path.relative(REPO_ROOT, options.cwd ?? REPO_ROOT) || "."})`);
  const child = spawn(cmd, args, {
    stdio: "inherit",
    shell: process.platform === "win32" && (cmd.endsWith(".cmd") || cmd.endsWith(".bat")),
    ...options,
  });
  child.on("error", (err) => {
    fail(`Failed to launch '${cmd}': ${err.message}`);
  });
  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => {
      if (!child.killed) child.kill(sig);
    });
  }
  child.on("exit", (code, signal) => {
    if (signal) process.exit(1);
    process.exit(code ?? 0);
  });
}

function printHelp() {
  process.stdout.write(`Agents Anywhere Alpha — 本地开发启动器 / Local Dev Launcher

Usage / 用法:
  node scripts/alpha-dev.mjs <target> [args...]

Targets / 支持目标:
  connector [args...]     Run alpha/connector-alpha (defaults to 'serve' if no args)
                          启动 Alpha Connector（隔离数据目录 ~/.agents-anywhere-alpha/connector-v3，MCP 端口 18941）
                          Pass --rebuild to force TypeScript rebuild before launching.

  desktop [--rebuild]     Run alpha/desktop-alpha via 'corepack yarn dev'
                          启动 Alpha 桌面端（dev.agentsanywhere.desktop.v3.alpha，自动绑定 alpha/web-alpha 与 alpha/connector-alpha）

  web [args...]           Run alpha/web-alpha on http://127.0.0.1:3001 (corepack yarn dev:alpha)
                          启动 Alpha Web 前端（NEXT_PUBLIC_AA_CHANNEL=alpha，默认指向 alpha.agents-anywhere.com）

  server [args...]        Run alpha/server-alpha uvicorn on http://127.0.0.1:18081
                          启动 Alpha 控制面服务端（AA_CONTROL_CHANNEL=alpha，端口 18081，不与 Stable 8080 冲突）

  orches [args...]        Run TS Orches CLI from alpha/connector-alpha via standard Node (--alpha ...)
                          以 Alpha 通道运行 TS Orches CLI（隔离状态目录与本机连接）

  android [device]        Build & install alpha/android-alpha Debug APK (dev.agentsanywhere.v3.alpha)
                          构建并安装 Alpha Android 调试包（与正式版并存；支持 --skip-web 跳过嵌入包构建）

  ios [simulator-id]      Build & install alpha/ios-alpha (com.agentsanywhere.app.alpha) on iOS Simulator
                          构建并安装 Alpha iOS 到已启动的模拟器（自动探测 booted 模拟器或指定 UDID）

Isolation Defaults / 通道隔离默认值:
  AA_CHANNEL              = alpha
  AA_CONNECTOR_DATA_DIR   = ${ALPHA_CONNECTOR_DATA_DIR}
  AA_LOCAL_MCP_PORT       = ${ALPHA_LOCAL_MCP_PORT}
  AA_CONTROL_PORT         = ${ALPHA_SERVER_PORT}
  NEXT_PUBLIC_AA_CLOUD_URL= ${ALPHA_CLOUD_URL}
  Android Application ID  = ${ALPHA_ANDROID_APP_ID}
  iOS Bundle ID           = ${ALPHA_IOS_BUNDLE_ID}

Sync Tool / 双向同步工具:
  node scripts/alpha-sync.mjs --help
`);
}

function runConnector(args) {
  const dir = assertAlphaDir("alpha/connector-alpha");
  const rebuild = args.includes("--rebuild");
  const passthrough = args.filter((a) => a !== "--rebuild");
  const cliArgs = passthrough.length > 0 ? passthrough : ["serve"];

  const env = cleanBaseEnv({
    AA_CHANNEL: "alpha",
    AA_CONNECTOR_DATA_DIR: process.env.AA_ALPHA_CONNECTOR_DATA_DIR || ALPHA_CONNECTOR_DATA_DIR,
    AA_LOCAL_MCP_PORT: process.env.AA_ALPHA_LOCAL_MCP_PORT || ALPHA_LOCAL_MCP_PORT,
  });

  ensureAlphaAapBuilt();
  if (!fs.existsSync(path.join(dir, "node_modules"))) {
    runSyncOrFail(corepackCommand(), ["yarn", "install"], { cwd: dir, env });
  }
  const entry = path.join(dir, "dist", "src", "cli.js");
  if (rebuild || !fs.existsSync(entry)) {
    runSyncOrFail(corepackCommand(), ["yarn", "build"], { cwd: dir, env });
  }

  log(`Channel=alpha | DataDir=${env.AA_CONNECTOR_DATA_DIR} | LocalMcpPort=${env.AA_LOCAL_MCP_PORT}`);
  runStreaming(process.execPath, [entry, ...cliArgs], { cwd: dir, env });
}

function runDesktop(args) {
  const dir = assertAlphaDir("alpha/desktop-alpha");
  const env = cleanBaseEnv({
    AA_CHANNEL: "alpha",
    AA_DESKTOP_WEB_SRC: process.env.AA_DESKTOP_WEB_SRC || path.join(REPO_ROOT, "alpha", "web-alpha"),
    AA_DESKTOP_CONNECTOR_SRC:
      process.env.AA_DESKTOP_CONNECTOR_SRC || path.join(REPO_ROOT, "alpha", "connector-alpha"),
    AA_CODEX_BRIDGE_SRC:
      process.env.AA_CODEX_BRIDGE_SRC || path.join(REPO_ROOT, "alpha", "codex-bridge-alpha"),
  });

  ensureAlphaAapBuilt();
  if (!fs.existsSync(path.join(dir, "node_modules"))) {
    runSyncOrFail(corepackCommand(), ["yarn", "install"], { cwd: dir, env });
  }
  runStreaming(corepackCommand(), ["yarn", "dev", ...args], { cwd: dir, env });
}

function runWeb(args) {
  const dir = assertAlphaDir("alpha/web-alpha");
  const port = process.env.PORT || ALPHA_WEB_PORT;
  const env = cleanBaseEnv({
    NEXT_PUBLIC_AA_CHANNEL: "alpha",
    NEXT_PUBLIC_AA_CLOUD_URL: process.env.NEXT_PUBLIC_AA_CLOUD_URL || ALPHA_CLOUD_URL,
    PORT: port,
  });

  ensureAlphaAapBuilt({ webOnly: true });
  if (!fs.existsSync(path.join(dir, "node_modules"))) {
    runSyncOrFail(corepackCommand(), ["yarn", "install"], { cwd: dir, env });
  }

  let hasDevAlphaScript = false;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    hasDevAlphaScript = Boolean(pkg?.scripts?.["dev:alpha"]);
  } catch {
    hasDevAlphaScript = false;
  }

  const yarnArgs = hasDevAlphaScript
    ? ["yarn", "dev:alpha", ...args]
    : ["yarn", "next", "dev", "--hostname", "127.0.0.1", "--port", port, ...args];

  log(`Channel=alpha | Port=${port} | CloudURL=${env.NEXT_PUBLIC_AA_CLOUD_URL}`);
  runStreaming(corepackCommand(), yarnArgs, { cwd: dir, env });
}

function runServer(args) {
  const dir = assertAlphaDir("alpha/server-alpha");
  const host = process.env.AA_CONTROL_HOST || ALPHA_SERVER_HOST;
  const port = process.env.AA_CONTROL_PORT || ALPHA_SERVER_PORT;
  const env = cleanBaseEnv({
    AA_CONTROL_CHANNEL: "alpha",
    AA_CONTROL_HOST: host,
    AA_CONTROL_PORT: port,
  });

  log(`Channel=alpha | Listening on http://${host}:${port}`);
  runStreaming(
    "uv",
    [
      "run",
      "uvicorn",
      "aa_control.app:create_app",
      "--factory",
      "--host",
      host,
      "--port",
      port,
      "--reload",
      ...args,
    ],
    { cwd: dir, env },
  );
}

function runOrches(args) {
  const dir = assertAlphaDir("alpha/connector-alpha");
  const rebuild = args.includes("--rebuild");
  const passthrough = args.filter((a) => a !== "--rebuild");
  const env = cleanBaseEnv({
    AA_CHANNEL: "alpha",
    AA_CONNECTOR_DATA_DIR: process.env.AA_ALPHA_CONNECTOR_DATA_DIR || ALPHA_CONNECTOR_DATA_DIR,
  });
  ensureAlphaAapBuilt();
  if (!fs.existsSync(path.join(dir, "node_modules"))) {
    runSyncOrFail(corepackCommand(), ["yarn", "install"], { cwd: dir, env });
  }
  const entry = path.join(dir, "dist", "src", "orches-cli.js");
  if (rebuild || !fs.existsSync(entry)) {
    runSyncOrFail(corepackCommand(), ["yarn", "build"], { cwd: dir, env });
  }
  const hasAlphaFlag = passthrough.includes("--alpha") || passthrough.some((a) => a.startsWith("--channel"));
  const nodeArgs = [entry, ...(hasAlphaFlag ? passthrough : ["--alpha", ...passthrough])];
  runStreaming(process.execPath, nodeArgs, { cwd: dir, env });
}

function runAndroid(args) {
  const dir = assertAlphaDir("alpha/android-alpha");
  const skipWeb = args.includes("--skip-web");
  const positional = args.filter((a) => !a.startsWith("-"));
  const device = positional[0] ?? null;

  const extraEnv = {
    AA_CHANNEL: "alpha",
    AA_WEB_V3_DIR: process.env.AA_WEB_V3_DIR || path.join(REPO_ROOT, "alpha", "web-alpha"),
  };
  if (process.platform === "darwin") {
    const brewJdk17 = "/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home";
    if (!process.env.JAVA_HOME && fs.existsSync(brewJdk17)) {
      extraEnv.JAVA_HOME = brewJdk17;
    }
    const macAndroidSdk = path.join(os.homedir(), "Library", "Android", "sdk");
    if (!process.env.ANDROID_HOME && fs.existsSync(macAndroidSdk)) {
      extraEnv.ANDROID_HOME = macAndroidSdk;
    }
  }
  const env = cleanBaseEnv(extraEnv);
  const pathAdditions = [];
  if (env.ANDROID_HOME) pathAdditions.push(path.join(env.ANDROID_HOME, "platform-tools"));
  if (env.JAVA_HOME) pathAdditions.push(path.join(env.JAVA_HOME, "bin"));
  if (pathAdditions.length > 0) {
    env.PATH = `${pathAdditions.join(path.delimiter)}${path.delimiter}${env.PATH ?? ""}`;
  }

  const webEmbedDir = path.join(dir, "app", "src", "main", "assets", "web-embed");
  const syncScript = path.join(dir, "scripts", "sync-web-embed.sh");
  if (!skipWeb && !fs.existsSync(webEmbedDir) && fs.existsSync(syncScript)) {
    log("Building & syncing alpha/web-alpha mobile web-embed bundle...");
    runSyncOrFail("bash", [syncScript, "--build"], { cwd: dir, env });
  }

  const gradlew = process.platform === "win32" ? "gradlew.bat" : "./gradlew";
  runSyncOrFail(gradlew, [":app:assembleDebug"], { cwd: dir, env });

  const apkPath = path.join(dir, "app", "build", "outputs", "apk", "debug", "app-debug.apk");
  if (!fs.existsSync(apkPath)) {
    fail(`Debug APK not found at ${apkPath}`);
  }

  const adbPrefix = device ? ["-s", device] : [];
  runSyncOrFail("adb", [...adbPrefix, "install", "-r", apkPath], { cwd: dir, env });
  log(`Installed ${ALPHA_ANDROID_APP_ID}; launching activity...`);
  runSyncOrFail(
    "adb",
    [...adbPrefix, "shell", "am", "start", "-n", `${ALPHA_ANDROID_APP_ID}/dev.agentsanywhere.v3.MainActivity`],
    { cwd: dir, env },
  );
}

function resolveXcodeEnv(baseEnv) {
  const env = { ...baseEnv };
  const xcodeDevDir = "/Applications/Xcode.app/Contents/Developer";
  if (!env.DEVELOPER_DIR && fs.existsSync(xcodeDevDir)) {
    env.DEVELOPER_DIR = xcodeDevDir;
  }
  return env;
}

function detectBootedIosSimulator(env) {
  const res = spawnSync("xcrun", ["simctl", "list", "devices", "booted", "-j"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env,
  });
  if (res.status !== 0) {
    fail(`Unable to query iOS Simulators via xcrun simctl: ${(res.stderr || res.stdout || "").trim()}`);
  }
  const parsed = JSON.parse(res.stdout || "{}");
  const runtimes = parsed.devices ?? {};
  for (const devices of Object.values(runtimes)) {
    if (!Array.isArray(devices)) continue;
    for (const dev of devices) {
      if (dev.state === "Booted" && dev.udid) {
        return { udid: dev.udid, name: dev.name || dev.udid };
      }
    }
  }
  return null;
}

function runIos(args) {
  if (process.platform !== "darwin") {
    fail("iOS Simulator builds require macOS with Xcode installed.");
  }
  const dir = assertAlphaDir("alpha/ios-alpha");
  const env = resolveXcodeEnv(
    cleanBaseEnv({
      AA_CHANNEL: "alpha",
      AA_WEB_V3_DIR: process.env.AA_WEB_V3_DIR || path.join(REPO_ROOT, "alpha", "web-alpha"),
    }),
  );

  let simId = args.find((a) => !a.startsWith("-")) ?? null;
  if (!simId) {
    const booted = detectBootedIosSimulator(env);
    if (!booted) {
      fail(
        "No booted iOS Simulator found. Boot a Simulator in Xcode/Simulator.app or pass <simulator-id>.\n" +
          "  未检测到已启动的 iOS 模拟器，请先启动模拟器或传入 <simulator-id>。",
      );
    }
    simId = booted.udid;
    log(`Using booted iOS Simulator: ${booted.name} (${simId})`);
  }

  const bootstrapScript = path.join(dir, "scripts", "bootstrap.sh");
  const vendorSwift = path.join(dir, "Vendor", "meshcall-swift");
  if (!fs.existsSync(vendorSwift) && fs.existsSync(bootstrapScript)) {
    log("Bootstrapping MeshCall Swift SDK for alpha/ios-alpha...");
    runSyncOrFail("bash", [bootstrapScript, "--clone"], { cwd: dir, env });
  }

  const derivedData = path.join(dir, "DerivedData", "alpha-dev");
  runSyncOrFail(
    "xcodebuild",
    [
      "-project",
      path.join(dir, "AgentsAnywhere.xcodeproj"),
      "-scheme",
      "AgentsAnywhere",
      "-configuration",
      "Debug",
      "-sdk",
      "iphonesimulator",
      "-destination",
      `id=${simId}`,
      "-derivedDataPath",
      derivedData,
      "CODE_SIGN_IDENTITY=-",
      "DEVELOPMENT_TEAM=",
      "build",
    ],
    { cwd: dir, env },
  );

  const productsDir = path.join(derivedData, "Build", "Products", "Debug-iphonesimulator");
  let appPath = path.join(productsDir, "AgentsAnywhere.app");
  if (!fs.existsSync(appPath) && fs.existsSync(productsDir)) {
    const found = fs.readdirSync(productsDir).find((name) => name.endsWith(".app"));
    if (found) appPath = path.join(productsDir, found);
  }
  if (!fs.existsSync(appPath)) {
    fail(`Built .app bundle not found under ${productsDir}`);
  }

  runSyncOrFail("xcrun", ["simctl", "install", simId, appPath], { cwd: dir, env });
  log(`Launching ${ALPHA_IOS_BUNDLE_ID} on simulator ${simId}...`);
  runSyncOrFail("xcrun", ["simctl", "launch", simId, ALPHA_IOS_BUNDLE_ID], { cwd: dir, env });
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === "-h" || argv[0] === "--help" || argv[0] === "help") {
    printHelp();
    process.exit(0);
  }

  const [target, ...rest] = argv;
  switch (target) {
    case "connector":
      runConnector(rest);
      break;
    case "desktop":
      runDesktop(rest);
      break;
    case "web":
      runWeb(rest);
      break;
    case "server":
      runServer(rest);
      break;
    case "orches":
      runOrches(rest);
      break;
    case "android":
      runAndroid(rest);
      break;
    case "ios":
      runIos(rest);
      break;
    default:
      fail(`Unknown target "${target}". Run 'node scripts/alpha-dev.mjs --help' for usage.`);
  }
}

main();
