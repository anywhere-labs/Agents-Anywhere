import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  extractTarGz,
  isManagedToolsPath,
  NPM_MIRROR_REGISTRY,
  NPM_OFFICIAL_REGISTRY,
  parseCatalogNpmCommand,
  selectFastestNpmRegistry,
  syncManagedToolWrappers,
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
      installedPath = path.join(dir, ".agents-anywhere", "tools", "bin", "codex");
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
      installedPath = path.join(dir, ".agents-anywhere", "tools", "bin", "codex");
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
