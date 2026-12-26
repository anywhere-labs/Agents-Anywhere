import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";

import type { RpcContext } from "meshcall";

import { resolveSpawnCommand } from "../src/common/executable.js";
import { AGENT_CATALOG, findCatalogAgent, scanAgents } from "../src/runtime/agents/agent-catalog.js";
import { readAgentAuthStatus } from "../src/runtime/agents/agent-auth.js";
import { detectInstallOrigin, resolveAgentUpdatePlan } from "../src/runtime/agents/agent-updater.js";
import {
  ensureManagedNpmRuntimeShims,
  escapeWindowsCmdValue,
  extractTarGz,
  isManagedToolsPath,
  NPM_MIRROR_REGISTRY,
  NPM_OFFICIAL_REGISTRY,
  parseCatalogNpmCommand,
  resolveManagedRuntimeBinDir,
  resolveManagedToolsRoot,
  runManagedNpmInstall,
  sanitizeManagedNpmEnv,
  selectFastestNpmRegistry,
  syncManagedToolWrappers,
  verifyNpmTarballIntegrity,
} from "../src/runtime/agents/managed-npm.js";
import { CcSwitchStore } from "../src/runtime/agents/cc-switch.js";
import { MultiAgentAapHub } from "../src/runtime/agents/multi-agent-aap-hub.js";
import { AgentInfoSchema, AgentsService } from "../src/services/agents-service.js";
import { CacheDb } from "../src/storage/cache-db.js";
import { StateDb } from "../src/storage/state-db.js";

function makeTempDir(t: test.TestContext, prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function buildTarGz(entries: Array<{ name: string; content: string; mode?: number }>): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const data = Buffer.from(entry.content, "utf8");
    const header = Buffer.alloc(512, 0);
    header.write(entry.name, 0, Math.min(100, entry.name.length), "utf8");
    const modeOct = (entry.mode ?? 0o644).toString(8).padStart(7, "0");
    header.write(`${modeOct}\0`, 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    header.write("00000000000\0", 136, 12, "ascii");
    header.fill(0x20, 148, 156);
    header[156] = "0".charCodeAt(0);
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    let checksum = 0;
    for (let i = 0; i < 512; i += 1) checksum += header[i]!;
    header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    blocks.push(header);
    blocks.push(data);
    const rem = data.length % 512;
    if (rem > 0) blocks.push(Buffer.alloc(512 - rem, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}

function fakeCtx(): RpcContext {
  return {
    signal: new AbortController().signal,
    metadata: {},
  } as unknown as RpcContext;
}

test("selectFastestNpmRegistry picks fastest healthy mirror and falls back cleanly on failures", async () => {
  const mirrorWins = await selectFastestNpmRegistry({
    fetchImpl: (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith(NPM_MIRROR_REGISTRY)) {
        return new Response("{}", { status: 200 });
      }
      await new Promise((r) => setTimeout(r, 80));
      return new Response("{}", { status: 200 });
    }) as typeof fetch,
    timeoutMs: 1_000,
  });
  assert.equal(mirrorWins.primary, NPM_MIRROR_REGISTRY);
  assert.deepEqual(mirrorWins.fallbacks, [NPM_OFFICIAL_REGISTRY]);

  const officialWins = await selectFastestNpmRegistry({
    fetchImpl: (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith(NPM_MIRROR_REGISTRY)) {
        return new Response("down", { status: 503 });
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch,
    timeoutMs: 1_000,
  });
  assert.equal(officialWins.primary, NPM_OFFICIAL_REGISTRY);
  assert.deepEqual(officialWins.fallbacks, [NPM_MIRROR_REGISTRY]);

  const bothFail = await selectFastestNpmRegistry({
    fetchImpl: (async () => new Response("err", { status: 500 })) as typeof fetch,
    timeoutMs: 500,
  });
  assert.equal(bothFail.primary, NPM_OFFICIAL_REGISTRY);
  assert.deepEqual(bothFail.fallbacks, [NPM_MIRROR_REGISTRY]);
});

test("parseCatalogNpmCommand parses flags and appends @latest when requested", () => {
  assert.deepEqual(parseCatalogNpmCommand("npm install -g @anthropic-ai/claude-code@latest"), {
    packageSpec: "@anthropic-ai/claude-code@latest",
    extraFlags: [],
  });
  assert.deepEqual(parseCatalogNpmCommand("npm install -g @openai/codex", { appendLatest: true }), {
    packageSpec: "@openai/codex@latest",
    extraFlags: [],
  });
  assert.deepEqual(parseCatalogNpmCommand("npm install -g --ignore-scripts @earendil-works/pi-coding-agent", { appendLatest: true }), {
    packageSpec: "@earendil-works/pi-coding-agent@latest",
    extraFlags: ["--ignore-scripts"],
  });
  assert.deepEqual(parseCatalogNpmCommand("npm install -g --allow-scripts=@minimax-ai/code,better-sqlite3 @minimax-ai/code"), {
    packageSpec: "@minimax-ai/code",
    extraFlags: [],
  });
});

test("extractTarGz strips package/ prefix and rejects path traversal", (t) => {
  const dest = makeTempDir(t, "aa-untar-");
  const goodTgz = buildTarGz([
    { name: "package/bin/npm-cli.js", content: "#!/usr/bin/env node\nconsole.log('ok')\n", mode: 0o755 },
    { name: "package/package.json", content: '{"name":"npm","version":"11.0.0"}' },
  ]);
  extractTarGz(goodTgz, dest);
  assert.equal(existsSync(path.join(dest, "bin", "npm-cli.js")), true);
  assert.equal(readFileSync(path.join(dest, "package.json"), "utf8"), '{"name":"npm","version":"11.0.0"}');

  const evilTgz = buildTarGz([{ name: "package/../../escaped.txt", content: "nope" }]);
  assert.throws(() => extractTarGz(evilTgz, dest), /escapes destination/i);
});

test("managed tools origin detection, update plan, wrapper sync, and zero-PATH scanAgents discovery", async (t) => {
  const fakeHome = makeTempDir(t, "aa-tools-home-");
  const toolsRoot = path.join(fakeHome, ".agents-anywhere", "tools");
  const dotBin = path.join(toolsRoot, "node_modules", ".bin");
  const runtimeBin = path.join(toolsRoot, ".runtime-bin");
  mkdirSync(dotBin, { recursive: true });
  mkdirSync(runtimeBin, { recursive: true });

  const fakeClaude = path.join(dotBin, "claude");
  writeFileSync(fakeClaude, "#!/bin/sh\necho '2.1.400 (Claude Code)'\n", "utf8");
  chmodSync(fakeClaude, 0o755);
  syncManagedToolWrappers(toolsRoot, runtimeBin, "darwin");

  const wrapperPath = path.join(toolsRoot, "bin", "claude");
  assert.equal(existsSync(wrapperPath), true);
  assert.equal(isManagedToolsPath(wrapperPath), true);
  assert.equal(detectInstallOrigin("claude", wrapperPath, "macos", (p) => p), "managed_npm");

  const claude = findCatalogAgent(AGENT_CATALOG, "claude")!;
  const plan = resolveAgentUpdatePlan({
    agent: claude,
    program: wrapperPath,
    platform: "macos",
    availableMethods: [{ id: "npm", command: "npm install -g @anthropic-ai/claude-code@latest", available: true }],
    realpathFn: (p) => p,
  });
  assert.equal(plan?.method, "npm");
  assert.deepEqual(plan?.managedNpm, {
    packageSpec: "@anthropic-ai/claude-code@latest",
    extraFlags: [],
  });

  // Zero system PATH: npm must STILL report available=true (built-in managed npm runtime),
  // and `~/.agents-anywhere/tools/bin/claude` must be discovered when HOME matches.
  const cacheDb = new CacheDb(makeTempDir(t, "aa-zero-path-cache-"));
  t.after(() => cacheDb.close());
  const codex = findCatalogAgent(AGENT_CATALOG, "codex")!;
  const scanned = await scanAgents({
    catalog: [claude, codex],
    customAgents: [],
    cacheDb,
    forceRefresh: true,
    platform: "macos",
    env: { PATH: "", HOME: fakeHome },
  });
  const scannedCodex = scanned.find((e) => e.agent_id === "codex")!;
  assert.equal(scannedCodex.install_methods.find((m) => m.id === "npm")?.available, true);
  assert.equal(scannedCodex.install_methods.find((m) => m.id === "brew")?.available, false);
});

test("readAgentAuthStatus performs dual-path verification (Model Credentials / native config / CLI login)", async () => {
  const claude = findCatalogAgent(AGENT_CATALOG, "claude")!;
  const codex = findCatalogAgent(AGENT_CATALOG, "codex")!;
  const pi = findCatalogAgent(AGENT_CATALOG, "pi")!;

  // 1. Claude logged out and no native key -> unauthenticated
  const claudeOut = await readAgentAuthStatus({
    agentId: "claude",
    catalogAgent: claude,
    installed: true,
    program: "/bin/claude",
    env: { ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "", CLAUDE_CODE_OAUTH_TOKEN: "" },
    execCommand: async () => ({ exitCode: 0, stdout: JSON.stringify({ loggedIn: false, authMethod: "none" }), stderr: "" }),
    readTextFile: async () => undefined,
  });
  assert.equal(claudeOut.status, "unauthenticated");

  // 2. Claude expired loginExpiresAt and no API key -> unauthenticated
  const claudeExpired = await readAgentAuthStatus({
    agentId: "claude",
    catalogAgent: claude,
    installed: true,
    program: "/bin/claude",
    env: { ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "", CLAUDE_CODE_OAUTH_TOKEN: "" },
    execCommand: async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ loggedIn: true, authMethod: "oauth_token", loginExpiresAt: "2020-01-01T00:00:00Z" }),
      stderr: "",
    }),
    readTextFile: async () => undefined,
  });
  assert.equal(claudeExpired.status, "unauthenticated");

  // 3. Claude logged out in CLI, but has ANTHROPIC_AUTH_TOKEN in ~/.claude/settings.json -> authenticated
  const claudeSettingsKey = await readAgentAuthStatus({
    agentId: "claude",
    catalogAgent: claude,
    installed: true,
    program: "/bin/claude",
    env: { ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "", CLAUDE_CODE_OAUTH_TOKEN: "" },
    execCommand: async () => ({ exitCode: 0, stdout: JSON.stringify({ loggedIn: false, authMethod: "none" }), stderr: "" }),
    readTextFile: async (p) =>
      p.endsWith("settings.json") ? JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: "sk-tokens-123" } }) : undefined,
  });
  assert.equal(claudeSettingsKey.status, "authenticated");
  assert.equal(claudeSettingsKey.auth_method, "api_key");

  // 4. Active non-official Model Credential short-circuits to authenticated with provider label
  const claudeProvider = await readAgentAuthStatus({
    agentId: "claude",
    catalogAgent: claude,
    installed: true,
    program: "/bin/claude",
    activeProvider: { name: "Tokens Anywhere", hasKey: true, official: false },
    execCommand: async () => {
      throw new Error("should not invoke CLI when active non-official provider has key");
    },
  });
  assert.equal(claudeProvider.status, "authenticated");
  assert.equal(claudeProvider.account_label, "Tokens Anywhere");
  assert.equal(claudeProvider.auth_method, "provider");

  // 5. Codex logged out + no key -> unauthenticated
  const codexOut = await readAgentAuthStatus({
    agentId: "codex",
    catalogAgent: codex,
    installed: true,
    program: "/bin/codex",
    env: { OPENAI_API_KEY: "", CODEX_API_KEY: "" },
    execCommand: async () => ({ exitCode: 1, stdout: "Not logged in\n", stderr: "" }),
    readTextFile: async () => undefined,
  });
  assert.equal(codexOut.status, "unauthenticated");

  // 6. Codex logged out in CLI, but ~/.codex/auth.json holds OPENAI_API_KEY -> authenticated
  const codexAuthFile = await readAgentAuthStatus({
    agentId: "codex",
    catalogAgent: codex,
    installed: true,
    program: "/bin/codex",
    env: { OPENAI_API_KEY: "", CODEX_API_KEY: "" },
    execCommand: async () => ({ exitCode: 1, stdout: "Not logged in\n", stderr: "" }),
    readTextFile: async (p) => (p.endsWith("auth.json") ? JSON.stringify({ OPENAI_API_KEY: "sk-proj-123" }) : undefined),
  });
  assert.equal(codexAuthFile.status, "authenticated");
  assert.equal(codexAuthFile.auth_method, "api_key");

  // 7. Pi with empty auth.json and no env key -> unauthenticated (not unknown)
  const piOut = await readAgentAuthStatus({
    agentId: "pi",
    catalogAgent: pi,
    installed: true,
    program: "/bin/pi",
    env: { ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "", GEMINI_API_KEY: "", OPENROUTER_API_KEY: "", DEEPSEEK_API_KEY: "" },
    readTextFile: async () => "{}",
  });
  assert.equal(piOut.status, "unauthenticated");
});

test("AgentsService routes npm installs and managed_npm updates through managedNpmRunner", async (t) => {
  const dir = makeTempDir(t, "aa-svc-managed-npm-");
  const stateDb = new StateDb(dir);
  const cacheDb = new CacheDb(dir);
  const ccSwitch = new CcSwitchStore(path.join(dir, "cc-switch"));
  t.after(() => {
    cacheDb.close();
    stateDb.close();
  });

  let installedPath: string | undefined = undefined;
  const managedCalls: Array<{ packageSpec: string; extraFlags: readonly string[] | undefined }> = [];

  const hub = new MultiAgentAapHub({
    stateDb,
    cacheDb,
    dataDir: dir,
    ccSwitch,
    tickIntervalMs: 0,
    probeBinary: async (programs) =>
      programs[0] === "codex" && installedPath
        ? { path: installedPath, version: "0.178.0" }
        : { path: undefined, version: null },
    probeTool: async () => true,
  });
  t.after(() => hub.dispose());

  const svc = new AgentsService({
    hub,
    stateDb,
    cacheDb,
    catalog: AGENT_CATALOG,
    ccSwitch,
    platform: "macos",
    managedNpmRunner: async (opts) => {
      managedCalls.push({ packageSpec: opts.packageSpec, extraFlags: opts.extraFlags });
      installedPath = path.join(resolveManagedToolsRoot(dir), "bin", "codex");
      return { exitCode: 0, output: "installed via managed npm", registry: NPM_MIRROR_REGISTRY };
    },
  });

  const installRes = await svc.install("codex", "npm", fakeCtx());
  assert.equal(installRes.state, "succeeded");
  assert.equal(installRes.installed, true);
  assert.deepEqual(managedCalls, [{ packageSpec: "@openai/codex", extraFlags: [] }]);

  const updateRes = await svc.update("codex", fakeCtx());
  assert.equal(updateRes.state, "succeeded");
  assert.equal(managedCalls.length, 2);
  assert.equal(managedCalls[1]?.packageSpec, "@openai/codex@latest");

  // Terminal sign_in resolves the managed-installed binary path and verified login args.
  const signInRes = await svc.sign_in("codex", "aa:program", undefined, fakeCtx());
  assert.equal(signInRes.status, "terminal");
  assert.equal(signInRes.terminal?.command, installedPath);
  assert.deepEqual(signInRes.terminal?.args, ["login"]);
});

test("AGENT_CATALOG defines verified CLI login commands for every built-in CLI agent", () => {
  const expected: Record<string, readonly string[] | undefined> = {
    claude: ["auth", "login"],
    codex: ["login"],
    antigravity: ["login"],
    dsh: undefined,
    workbuddy: undefined,
    pi: [],
    omp: ["login"],
    amp: ["login"],
    auggie: ["auth", "login"],
    copilot: ["login"],
    cursor: ["login"],
    opencode: ["auth", "login"],
    qwen: [],
    kimi: ["login"],
    minimax: ["login"],
    goose: ["configure"],
    kilo: ["auth", "login"],
    qoder: ["login"],
    codebuddy: [],
  };
  assert.deepEqual(
    AGENT_CATALOG.map((a) => a.id).sort(),
    Object.keys(expected).sort(),
    "update expected login audit table whenever a built-in agent is added",
  );
  for (const agent of AGENT_CATALOG) {
    assert.deepEqual(agent.login, expected[agent.id], `verified login args mismatch for ${agent.id}`);
  }
});

test("Windows managed-npm wrappers prefer system node.exe and resolveSpawnCommand unwraps Codex directly to native codex.exe", (t) => {
  const fakeHome = makeTempDir(t, "aa-win-tools-");
  const toolsRoot = path.join(fakeHome, ".agents-anywhere", "tools");
  const dotBin = path.join(toolsRoot, "node_modules", ".bin");
  const runtimeBin = path.join(toolsRoot, ".runtime-bin");
  const codexJs = path.join(toolsRoot, "node_modules", "@openai", "codex", "bin", "codex.js");
  const codexExe = path.join(
    toolsRoot,
    "node_modules",
    "@openai",
    "codex-win32-x64",
    "vendor",
    "x86_64-pc-windows-msvc",
    "bin",
    "codex.exe",
  );
  mkdirSync(dotBin, { recursive: true });
  mkdirSync(runtimeBin, { recursive: true });
  mkdirSync(path.dirname(codexJs), { recursive: true });
  mkdirSync(path.dirname(codexExe), { recursive: true });

  writeFileSync(codexJs, "// codex launcher\n", "utf8");
  writeFileSync(codexExe, "MZ-codex", "utf8");
  writeFileSync(
    path.join(dotBin, "codex.cmd"),
    '@ECHO off\r\n"%_prog%" "%dp0%\\..\\@openai\\codex\\bin\\codex.js" %*\r\n',
    "utf8",
  );

  syncManagedToolWrappers(toolsRoot, runtimeBin, "win32");
  const wrapperPath = path.join(toolsRoot, "bin", "codex.cmd");
  const wrapperText = readFileSync(wrapperPath, "utf8");
  // Must NOT unconditionally prepend Electron-backed `.runtime-bin` ahead of system `node.exe`.
  assert.match(wrapperText, /WHERE node\.exe >NUL 2>NUL \|\| SET "PATH=%PATH%;/i);
  assert.doesNotMatch(wrapperText, /^SET "PATH=.*;%PATH%"/im);

  // resolveSpawnCommand unwraps managed-npm `bin\codex.cmd` -> `node_modules\.bin\codex.cmd` -> `codex.js` -> native `codex.exe`.
  const resolved = resolveSpawnCommand(wrapperPath, ["app-server"], {}, "win32", { arch: "x64" });
  assert.deepEqual(resolved, {
    file: codexExe,
    args: ["app-server"],
    windowsVerbatimArguments: false,
  });
});

test("AgentsService.install streams staged install_job progress, continues in background if caller disconnects, and stays backward compatible", async (t) => {
  const dir = makeTempDir(t, "aa-install-progress-");
  const stateDb = new StateDb(dir);
  const cacheDb = new CacheDb(dir);
  const ccSwitch = new CcSwitchStore(path.join(dir, ".cc-switch"));
  t.after(() => {
    stateDb.close();
    cacheDb.close();
  });

  let installedPath: string | undefined;
  let releaseInstall!: () => void;
  const installPaused = new Promise<void>((resolve) => {
    releaseInstall = resolve;
  });
  let installStartedResolve!: () => void;
  const installStarted = new Promise<void>((resolve) => {
    installStartedResolve = resolve;
  });

  const hub = new MultiAgentAapHub({
    stateDb,
    cacheDb,
    dataDir: dir,
    ccSwitch,
    tickIntervalMs: 0,
    probeBinary: async (programs) => {
      if (programs.includes("codex") && installedPath) {
        return { path: installedPath, version: "0.177.4" };
      }
      return { path: undefined, version: null };
    },
    probeTool: async () => true,
  });
  t.after(() => hub.dispose());

  const observedStages: Array<{ state: string; stage?: string; progress?: number | null; detail?: string | null }> = [];
  const unsub = hub.subscribeRuntime((agentId) => {
    if (agentId !== "codex") return;
    const entry = svcInfoSync();
    if (entry?.install_job) {
      observedStages.push({
        state: entry.install_job.state,
        ...(entry.install_job.stage ? { stage: entry.install_job.stage } : {}),
        progress: entry.install_job.progress ?? null,
        detail: entry.install_job.detail ?? null,
      });
    }
  });
  t.after(() => unsub());

  const svc = new AgentsService({
    hub,
    stateDb,
    cacheDb,
    catalog: AGENT_CATALOG,
    ccSwitch,
    platform: "macos",
    managedNpmRunner: async (opts) => {
      opts.onProgress?.({ stage: "probing_registry", progress: 18 });
      opts.onProgress?.({ stage: "downloading", progress: 50, detail: "registry.npmmirror.com", output: "added 12 packages\n" });
      installStartedResolve();
      await installPaused;
      installedPath = path.join(resolveManagedToolsRoot(dir), "bin", "codex");
      opts.onProgress?.({ stage: "installing", progress: 84, detail: "registry.npmmirror.com", output: "added 12 packages\n" });
      return { exitCode: 0, output: "added 12 packages\n", registry: NPM_MIRROR_REGISTRY };
    },
  });

  const svcInfoSync = () => {
    // Synchronously read via internal map through list_ snapshot cached entries isn't sync, so inspect private installJobs safely via type cast in test.
    const jobs = (svc as unknown as { installJobs: Map<string, { state: string; stage?: string; progress?: number | null; detail?: string | null }> }).installJobs;
    const job = jobs.get("codex");
    return job ? { install_job: job } : null;
  };

  // Start install with a caller AbortController, then abort it mid-flight (simulating closing the dialog / refreshing the tab).
  const callerAbort = new AbortController();
  const rpcCtx = { ...fakeCtx(), signal: callerAbort.signal } as RpcContext;
  const rpcPromise = svc.install("codex", "npm", rpcCtx);
  await installStarted;

  // Caller disconnects while install is running.
  callerAbort.abort();
  await assert.rejects(() => rpcPromise, /cancelled/i);

  // Release the background install and verify it still finishes cleanly on the device!
  releaseInstall();
  // Wait for detached install job to finish updating state.
  for (let i = 0; i < 40; i += 1) {
    const list = await svc.list(fakeCtx());
    const codex = list.agents.find((a) => a.agent_id === "codex");
    if (codex?.install_job?.state === "succeeded") break;
    await new Promise((r) => setTimeout(r, 25));
  }

  const finalList = await svc.list(fakeCtx());
  const codex = finalList.agents.find((a) => a.agent_id === "codex");
  assert.ok(codex);
  assert.equal(codex.installed, true);
  assert.equal(codex.install_job?.state, "succeeded");
  assert.equal(codex.install_job?.stage, "succeeded");
  assert.equal(codex.install_job?.progress, 100);
  assert.equal(codex.install_job?.detail, "registry.npmmirror.com");
  assert.ok(observedStages.some((s) => s.stage === "probing_registry" && s.progress === 18));
  assert.ok(observedStages.some((s) => s.stage === "downloading" && s.progress === 50));
  assert.ok(observedStages.some((s) => s.stage === "verifying" && s.progress === 92));
  assert.ok(observedStages.some((s) => s.stage === "succeeded" && s.progress === 100));

  // v3 backward-compat regression test: legacy AgentInfo payloads without `install_job` still parse cleanly.
  const legacyPayload = { ...codex };
  delete (legacyPayload as { install_job?: unknown }).install_job;
  const parsedLegacy = AgentInfoSchema.parse(legacyPayload);
  assert.equal(parsedLegacy.install_job, undefined);
});

test("runManagedNpmInstall always uses controlled Node + bootstrapped npm-cli.js with isolated .npmrc, ignoring system npm", async (t) => {
  const fakeHome = makeTempDir(t, "aa-controlled-npm-home-");
  const decoyBin = makeTempDir(t, "aa-decoy-npm-bin-");
  const markerPath = path.join(fakeHome, "npm-invocation.json");

  // Place a broken decoy system `npm` on PATH; managed installs MUST NEVER invoke it.
  const decoyNpm = path.join(decoyBin, "npm");
  writeFileSync(decoyNpm, "#!/bin/sh\necho 'DECOY_SYSTEM_NPM_CALLED' >&2\nexit 99\n", "utf8");
  chmodSync(decoyNpm, 0o755);

  const fakeNpmCli = [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    `fs.writeFileSync(${JSON.stringify(markerPath)}, JSON.stringify({`,
    "  argv: process.argv.slice(2),",
    "  npm_config_prefix: process.env.npm_config_prefix ?? null,",
    "  NPM_CONFIG_GLOBAL: process.env.NPM_CONFIG_GLOBAL ?? null,",
    "  NPM_CONFIG_USERCONFIG: process.env.NPM_CONFIG_USERCONFIG ?? null,",
    "  pathHead: (process.env.PATH || '').split(path.delimiter)[0] || '',",
    "}));",
    "const dotBin = path.join(process.cwd(), 'node_modules', '.bin');",
    "fs.mkdirSync(dotBin, { recursive: true });",
    "const binFile = path.join(dotBin, 'codex');",
    "fs.writeFileSync(binFile, '#!/bin/sh\\necho 0.179.0\\n', 'utf8');",
    "fs.chmodSync(binFile, 0o755);",
    "console.log('added 1 package');",
  ].join("\n");

  const fakeNpmTgz = buildTarGz([
    { name: "package/bin/npm-cli.js", content: fakeNpmCli, mode: 0o755 },
    { name: "package/bin/npx-cli.js", content: "console.log('npx ok');\n", mode: 0o755 },
    { name: "package/package.json", content: '{"name":"npm","version":"11.2.0"}' },
  ]);

  const reg = "https://registry.example.test";
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url === `${reg}/-/ping`) return new Response("{}", { status: 200 });
    if (url === `${reg}/npm/latest`) {
      return new Response(JSON.stringify({ dist: { tarball: `${reg}/npm/-/npm-11.2.0.tgz` } }), { status: 200 });
    }
    if (url === `${reg}/npm/-/npm-11.2.0.tgz`) {
      return new Response(new Uint8Array(fakeNpmTgz), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const sanitized = sanitizeManagedNpmEnv({
    PATH: decoyBin,
    npm_config_prefix: "/bad/prefix",
    NPM_CONFIG_GLOBAL: "true",
    NPM_CONFIG_USERCONFIG: "/bad/.npmrc",
    KEEP_ME: "yes",
  });
  assert.equal(sanitized.KEEP_ME, "yes");
  assert.equal(sanitized.npm_config_prefix, undefined);
  assert.equal(sanitized.NPM_CONFIG_GLOBAL, undefined);
  assert.equal(sanitized.NPM_CONFIG_USERCONFIG, undefined);

  const res = await runManagedNpmInstall({
    packageSpec: "@openai/codex",
    homeDir: fakeHome,
    registries: [reg],
    fetchImpl,
    timeoutMs: 15_000,
    platform: process.platform === "win32" ? "win32" : "darwin",
    env: {
      PATH: decoyBin,
      npm_config_prefix: "/bad/prefix",
      NPM_CONFIG_GLOBAL: "true",
      NPM_CONFIG_USERCONFIG: "/bad/.npmrc",
    },
  });

  assert.equal(res.exitCode, 0, res.error ?? res.output);
  assert.equal(existsSync(markerPath), true, "bootstrapped npm-cli.js must have executed");
  const invoked = JSON.parse(readFileSync(markerPath, "utf8")) as {
    argv: string[];
    npm_config_prefix: string | null;
    NPM_CONFIG_GLOBAL: string | null;
    NPM_CONFIG_USERCONFIG: string | null;
    pathHead: string;
  };
  assert.equal(invoked.npm_config_prefix, null);
  assert.equal(invoked.NPM_CONFIG_GLOBAL, null);
  assert.equal(invoked.NPM_CONFIG_USERCONFIG, null);
  assert.equal(invoked.pathHead, resolveManagedRuntimeBinDir(fakeHome));
  const userconfigIdx = invoked.argv.indexOf("--userconfig");
  assert.ok(userconfigIdx >= 0, "must isolate via --userconfig <toolsRoot>/.npmrc");
  const expectedToolsRoot = resolveManagedToolsRoot(fakeHome);
  assert.equal(invoked.argv[userconfigIdx + 1], path.join(expectedToolsRoot, ".npmrc"));
  assert.equal(existsSync(path.join(resolveManagedRuntimeBinDir(fakeHome), process.platform === "win32" ? "npx.cmd" : "npx")), true);
  assert.equal(existsSync(path.join(expectedToolsRoot, "bin", process.platform === "win32" ? "codex.cmd" : "codex")), true);
});

test("readAgentAuthStatus covers MiniMax footer Not logged in, Codex config.toml bearer token, OpenCode opencode.json, CodeBuddy authority, and DSH disk credentials", async (t) => {
  const minimax = findCatalogAgent(AGENT_CATALOG, "minimax")!;
  const codex = findCatalogAgent(AGENT_CATALOG, "codex")!;
  const opencode = findCatalogAgent(AGENT_CATALOG, "opencode")!;
  const codebuddy = findCatalogAgent(AGENT_CATALOG, "codebuddy")!;
  const dsh = findCatalogAgent(AGENT_CATALOG, "dsh")!;
  const fakeHome = makeTempDir(t, "aa-auth-fixes-home-");

  // 1. MiniMax footer "Not logged in" must be unauthenticated even if header has title text.
  const minimaxOut = await readAgentAuthStatus({
    agentId: "minimax",
    catalogAgent: minimax,
    installed: true,
    program: "/bin/mcode",
    homeDir: fakeHome,
    env: {},
    execCommand: async () => ({
      exitCode: 0,
      stdout: "MiniMax Code Status\nModel: MiniMax-M4\nAccount: Not logged in\n",
      stderr: "",
    }),
    readTextFile: async () => undefined,
  });
  assert.equal(minimaxOut.status, "unauthenticated");

  // 2. Codex with experimental_bearer_token in ~/.codex/config.toml active provider -> authenticated.
  const codexToml = await readAgentAuthStatus({
    agentId: "codex",
    catalogAgent: codex,
    installed: true,
    program: "/bin/codex",
    homeDir: fakeHome,
    env: { OPENAI_API_KEY: "", CODEX_API_KEY: "" },
    execCommand: async () => ({ exitCode: 1, stdout: "Not logged in\n", stderr: "" }),
    readTextFile: async (p) =>
      p.endsWith("config.toml")
        ? 'model_provider = "aa"\n\n[model_providers.aa]\nbase_url = "http://127.0.0.1:3425/v1"\nexperimental_bearer_token = "sk-local-gw"\n'
        : undefined,
  });
  assert.equal(codexToml.status, "authenticated");
  assert.equal(codexToml.auth_method, "api_key");

  // 3. OpenCode with provider.*.options.apiKey in $XDG_CONFIG_HOME/opencode/opencode.json -> authenticated.
  const ocStatus = await readAgentAuthStatus({
    agentId: "opencode",
    catalogAgent: opencode,
    installed: true,
    program: "/bin/opencode",
    homeDir: fakeHome,
    env: { XDG_CONFIG_HOME: path.join(fakeHome, ".config") },
    execCommand: async () => ({ exitCode: 0, stdout: "No credentials stored\n", stderr: "" }),
    readTextFile: async (p) =>
      p.endsWith("opencode.json")
        ? JSON.stringify({ provider: { aa: { options: { baseURL: "http://127.0.0.1:3425/v1", apiKey: "sk-oc" } } } })
        : undefined,
  });
  assert.equal(ocStatus.status, "authenticated");
  assert.equal(ocStatus.auth_method, "opencode.json");

  // 4. CodeBuddy authoritative `auth/status` overrides stale runtime descriptor.
  const cbStatus = await readAgentAuthStatus({
    agentId: "codebuddy",
    catalogAgent: codebuddy,
    installed: true,
    program: "/bin/codebuddy",
    homeDir: fakeHome,
    env: {},
    runtimeDescriptor: {
      id: "codebuddy",
      title: "CodeBuddy",
      protocol_version: "0.1",
      status: "ready",
      auth: { status: "authenticated", methods: [] },
      capabilities: {
        create_session: { supported: true, available: true },
        get_sessions: { supported: true, available: true },
        watch_sessions: { supported: true, available: true },
        inspect_context: { supported: true, available: true },
      },
    },
    probeCodeBuddyAuthStatus: async () => ({ state: "unauthenticated" }),
  });
  assert.equal(cbStatus.status, "unauthenticated");

  // 5. DSH cold-state disk credentials under ~/.dsh/credentials -> authenticated without running bridge.
  const dshStatus = await readAgentAuthStatus({
    agentId: "dsh",
    catalogAgent: dsh,
    installed: true,
    program: "/bin/dsh-agent-bridge",
    homeDir: fakeHome,
    env: {},
    readTextFile: async (p) =>
      p.endsWith(path.join(".dsh", "credentials"))
        ? "deepseek-account-platform/default:\n  token: tok-123\n"
        : undefined,
  });
  assert.equal(dshStatus.status, "authenticated");
});

test("AgentsService.update_settings validate_command validates custom paths, refreshes scan, and preserves legacy opt-in default", async (t) => {
  const dir = makeTempDir(t, "aa-validate-cmd-");
  const binDir = makeTempDir(t, "aa-validate-bin-");
  const customCodex = path.join(binDir, "codex-custom");
  writeFileSync(customCodex, "#!/bin/sh\necho 'codex-cli 0.180.0'\n", "utf8");
  chmodSync(customCodex, 0o755);

  const stateDb = new StateDb(dir);
  const cacheDb = new CacheDb(dir);
  t.after(() => {
    cacheDb.close();
    stateDb.close();
  });

  const hub = new MultiAgentAapHub({
    stateDb,
    cacheDb,
    dataDir: dir,
    tickIntervalMs: 0,
    env: { PATH: "", HOME: dir },
    probeTool: async () => true,
  });
  t.after(() => hub.dispose());

  const svc = new AgentsService({
    hub,
    stateDb,
    cacheDb,
    catalog: AGENT_CATALOG,
    platform: "macos",
  });

  const before = (await svc.list(fakeCtx())).agents.find((a) => a.agent_id === "codex");
  assert.equal(before?.installed, false);

  // Relative path rejected when validate_command=true
  await assert.rejects(
    () =>
      svc.update_settings(
        "codex",
        undefined,
        "codex-custom",
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        true,
        undefined,
        undefined,
        undefined,
        fakeCtx(),
      ),
    (err: unknown) =>
      Boolean(err && typeof err === "object" && "details" in err && (err as { details?: { reason?: string } }).details?.reason === "program_relative"),
  );

  // Nonexistent absolute path rejected when validate_command=true
  await assert.rejects(
    () =>
      svc.update_settings(
        "codex",
        undefined,
        path.join(binDir, "does-not-exist"),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        true,
        undefined,
        undefined,
        undefined,
        fakeCtx(),
      ),
    (err: unknown) =>
      Boolean(err && typeof err === "object" && "details" in err && (err as { details?: { reason?: string } }).details?.reason === "program_not_found"),
  );

  // Real executable accepted, persisted, and scan immediately reflects installed=true + probed version
  const updated = await svc.update_settings(
    "codex",
    undefined,
    customCodex,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    true,
    undefined,
    undefined,
    undefined,
    fakeCtx(),
  );
  assert.equal(updated.settings.command, customCodex);

  const after = (await svc.list(fakeCtx())).agents.find((a) => a.agent_id === "codex");
  assert.equal(after?.installed, true);
  assert.equal(after?.program, customCodex);
  assert.equal(after?.version, "codex-cli 0.180.0");

  // Backward compatibility: omitting validate_command still allows saving synthetic paths without probing
  const legacySaved = await svc.update_settings(
    "claude",
    undefined,
    "/opt/synthetic/claude",
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    fakeCtx(),
  );
  assert.equal(legacySaved.settings.command, "/opt/synthetic/claude");
});

test("managed-npm verifies dist.integrity with mirror fallback, serializes concurrent installs per toolsRoot, and escapes % in Windows .cmd wrappers (P2-8)", async (t) => {
  // 1. Windows .cmd `%` escaping in runtime shims & tool wrappers without corrupting %PATH%/%*/%ERRORLEVEL%
  assert.equal(escapeWindowsCmdValue("C:\\Users\\100%dev\\tools"), "C:\\Users\\100%%dev\\tools");
  const pctHome = makeTempDir(t, "aa-pct-100%dev-");
  const pctToolsRoot = path.join(pctHome, ".agents-anywhere", "tools");
  const pctRuntimeBin = path.join(pctToolsRoot, ".runtime-bin");
  const pctDotBin = path.join(pctToolsRoot, "node_modules", ".bin");
  const pctNpmBin = path.join(pctToolsRoot, ".npm-runtime", "bin");
  mkdirSync(pctRuntimeBin, { recursive: true });
  mkdirSync(pctDotBin, { recursive: true });
  mkdirSync(pctNpmBin, { recursive: true });
  writeFileSync(path.join(pctNpmBin, "npm-cli.js"), "console.log('ok');\n", "utf8");
  writeFileSync(path.join(pctDotBin, "codex.cmd"), "@ECHO OFF\r\necho codex\r\n", "utf8");
  ensureManagedNpmRuntimeShims(pctToolsRoot, pctRuntimeBin, "win32");
  syncManagedToolWrappers(pctToolsRoot, pctRuntimeBin, "win32");

  const npmCmdText = readFileSync(path.join(pctRuntimeBin, "npm.cmd"), "utf8");
  assert.ok(npmCmdText.includes("100%%dev"), `expected escaped %% in npm.cmd:\n${npmCmdText}`);
  assert.ok(npmCmdText.includes(";%PATH%"), "must preserve batch %PATH% variable");
  assert.ok(npmCmdText.includes("%*"), "must preserve batch %* forwarding");
  assert.ok(npmCmdText.includes("%ERRORLEVEL%"), "must preserve batch %ERRORLEVEL%");

  const codexCmdText = readFileSync(path.join(pctToolsRoot, "bin", "codex.cmd"), "utf8");
  assert.ok(codexCmdText.includes("100%%dev"), `expected escaped %% in codex.cmd:\n${codexCmdText}`);
  assert.ok(codexCmdText.includes("SET \"PATH=%PATH%;"), "must preserve batch %PATH% variable");

  // 2. dist.integrity SRI verification rejects tampered primary mirror, deletes temp tarball, and falls back to healthy secondary mirror
  const goodCliScript = [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const pkg = process.argv[process.argv.length - 1] || 'unknown';",
    "const logFile = process.env.AA_TEST_SERIAL_LOG;",
    "if (logFile) {",
    "  fs.appendFileSync(logFile, 'start:' + pkg + '\\n');",
    "  const end = Date.now() + 80;",
    "  while (Date.now() < end) {}",
    "  fs.appendFileSync(logFile, 'end:' + pkg + '\\n');",
    "}",
    "const dotBin = path.join(process.cwd(), 'node_modules', '.bin');",
    "fs.mkdirSync(dotBin, { recursive: true });",
    "const binFile = path.join(dotBin, 'codex');",
    "fs.writeFileSync(binFile, '#!/bin/sh\\necho 0.181.0\\n', 'utf8');",
    "fs.chmodSync(binFile, 0o755);",
    "console.log('installed ' + pkg);",
  ].join("\n");

  const goodTgz = buildTarGz([
    { name: "package/bin/npm-cli.js", content: goodCliScript, mode: 0o755 },
    { name: "package/bin/npx-cli.js", content: "console.log('npx');\n", mode: 0o755 },
    { name: "package/package.json", content: '{"name":"npm","version":"11.2.0"}' },
  ]);
  const badTgz = Buffer.from("corrupted-tarball-bytes", "utf8");
  const goodSha512 = `sha512-${createHash("sha512").update(goodTgz).digest("base64")}`;
  const goodSha1 = createHash("sha1").update(goodTgz).digest("hex");

  assert.equal(verifyNpmTarballIntegrity(goodTgz, { integrity: goodSha512 }).ok, true);
  assert.equal(verifyNpmTarballIntegrity(badTgz, { integrity: goodSha512 }).ok, false);
  assert.equal(verifyNpmTarballIntegrity(goodTgz, { shasum: goodSha1 }).ok, true);
  assert.equal(verifyNpmTarballIntegrity(badTgz, { shasum: goodSha1 }).ok, false);

  const sriHome = makeTempDir(t, "aa-sri-home-");
  const badMirror = "https://bad-mirror.example.test";
  const goodMirror = "https://good-mirror.example.test";
  const fetchSri = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url === `${badMirror}/-/ping`) return new Response("{}", { status: 200 });
    if (url === `${goodMirror}/-/ping`) {
      await new Promise((r) => setTimeout(r, 40));
      return new Response("{}", { status: 200 });
    }
    if (url === `${badMirror}/npm/latest`) {
      return new Response(
        JSON.stringify({ dist: { tarball: `${badMirror}/npm.tgz`, integrity: goodSha512 } }),
        { status: 200 },
      );
    }
    if (url === `${badMirror}/npm.tgz`) {
      return new Response(new Uint8Array(badTgz), { status: 200 });
    }
    if (url === `${goodMirror}/npm/latest`) {
      return new Response(
        JSON.stringify({ dist: { tarball: `${goodMirror}/npm.tgz`, integrity: goodSha512 } }),
        { status: 200 },
      );
    }
    if (url === `${goodMirror}/npm.tgz`) {
      return new Response(new Uint8Array(goodTgz), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const sriRes = await runManagedNpmInstall({
    packageSpec: "@openai/codex",
    homeDir: sriHome,
    registries: [badMirror, goodMirror],
    fetchImpl: fetchSri,
    timeoutMs: 15_000,
  });
  assert.equal(sriRes.exitCode, 0, sriRes.error ?? sriRes.output);
  assert.equal(sriRes.registry, goodMirror, "corrupted primary tarball must fail SRI and fall back to good mirror");
  const toolsDirEntries = readdirSync(resolveManagedToolsRoot(sriHome));
  assert.equal(
    toolsDirEntries.some((n) => n.endsWith(".tgz") || n.includes(".tmp-")),
    false,
    "corrupted temp tarball & staging dir must be deleted",
  );

  // 3. Concurrent runManagedNpmInstall calls into the SAME toolsRoot are strictly serialized (no interleaving)
  const serialLog = path.join(sriHome, "serial.log");
  const [r1, r2] = await Promise.all([
    runManagedNpmInstall({
      packageSpec: "@openai/codex",
      homeDir: sriHome,
      registries: [goodMirror],
      fetchImpl: fetchSri,
      timeoutMs: 15_000,
      env: { ...process.env, AA_TEST_SERIAL_LOG: serialLog },
    }),
    runManagedNpmInstall({
      packageSpec: "@anthropic-ai/claude-code",
      homeDir: sriHome,
      registries: [goodMirror],
      fetchImpl: fetchSri,
      timeoutMs: 15_000,
      env: { ...process.env, AA_TEST_SERIAL_LOG: serialLog },
    }),
  ]);
  assert.equal(r1.exitCode, 0);
  assert.equal(r2.exitCode, 0);
  const events = readFileSync(serialLog, "utf8").trim().split("\n");
  assert.equal(events.length, 4);
  // Strict serialization: first install must both start and end before second install starts!
  assert.equal(events[0], "start:@openai/codex");
  assert.equal(events[1], "end:@openai/codex");
  assert.equal(events[2], "start:@anthropic-ai/claude-code");
  assert.equal(events[3], "end:@anthropic-ai/claude-code");
});
