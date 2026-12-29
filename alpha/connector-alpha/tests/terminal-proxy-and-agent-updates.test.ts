import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import type { RpcContext } from "meshcall";

import { inspectWindowsPeSubsystem, isWindowsGuiExecutable } from "../src/common/executable.js";
import { applyTerminalProxyEnv, type DetectedSystemProxy } from "../src/common/network-proxy.js";
import {
  AGENT_CATALOG,
  clearBadExecutableCache,
  findCatalogAgent,
  verifyExecutableHealth,
  verifyInstalledAgentBinary,
  type AgentScanEntry,
} from "../src/runtime/agents/agent-catalog.js";
import {
  appendPathDirsEnv,
  buildAgentUpdateSourceFingerprint,
  buildCodexDaemonStopCommand,
  buildExternalNodeManagerUpgradeCommand,
  checkAgentUpdate,
  classifyPostUpdateOutcome,
  compareAgentVersions,
  detectCodexExternalManagerFromOutput,
  detectInstallOrigin,
  extractAgentSemver,
  inspectNativeBinaryHeader,
  isWindowsFileLockOutput,
  parseGitHubAtomLatestSemver,
  prepareInstallCommandForPlatform,
  prependPathDirsEnv,
  resolveAgentUpdatePlan,
  resolveInstallOrigin,
  runAgentUpdatePlan,
  safeReadFileHeadBytes,
  wrapWindowsPowerShellCommand,
} from "../src/runtime/agents/agent-updater.js";
import type { CcSwitchStore } from "../src/runtime/agents/cc-switch.js";
import type { MultiAgentAapHub } from "../src/runtime/agents/multi-agent-aap-hub.js";
import { TerminalManager } from "../src/runtime/terminal/terminal-manager.js";
import { AgentsService, defaultInstallRunner, UpdateAgentResponseSchema } from "../src/services/agents-service.js";
import { DeviceService } from "../src/services/device-service.js";
import { TerminalsService } from "../src/services/terminals-service.js";
import { CacheDb } from "../src/storage/cache-db.js";
import { StateDb } from "../src/storage/state-db.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// Stub the coordinator boundary for command/verification tests. Real busy checks run in plugin-activation.
const paused = new WeakSet<MultiAgentAapHub>();
const installLifecycle = {
  withAgentWrite: (_id: string, run: () => Promise<unknown>) => run(),
  async pauseForUpdate(this: MultiAgentAapHub, id: string) {
    await this.dropRuntime(id);
    paused.add(this);
    return () => { paused.delete(this); };
  },
  async ensureStarted(this: MultiAgentAapHub, id: string) { await this.restartAgent(id); },
  async finishAgentOperation(this: MultiAgentAapHub, id: string, operation: string, ok: boolean) {
    if (paused.has(this) || !ok || operation !== "update" || this.runtimeInfo(id).status !== "running" ||
        !this.lastScanEntries().some(entry => entry.agent_id === id && entry.installed)) return { restarted: false };
    const result = await this.restartAgent(id);
    return { restarted: result.status === "running", restart_error: result.last_error };
  },
};

function fakeCtx(): RpcContext {
  return {
    signal: new AbortController().signal,
    metadata: {},
  } as unknown as RpcContext;
}

const OS_PROXY: DetectedSystemProxy = {
  httpUrl: "http://127.0.0.1:7890",
  httpsUrl: "http://127.0.0.1:7890",
  socksUrl: "socks5://127.0.0.1:7891",
  noProxy: "internal.corp",
  source: "os",
};

const NO_PROXY: DetectedSystemProxy = {
  httpUrl: null,
  httpsUrl: null,
  socksUrl: null,
  noProxy: null,
  source: "none",
};

test("applyTerminalProxyEnv respects system, custom, and direct (do-not-inject) semantics", () => {
  const base = { PATH: "/usr/bin", HTTP_PROXY: "http://shell.local:3128", CUSTOM_VAR: "ok" };

  // direct = keep shell default untouched (do not inject OS proxy and do not strip shell vars)
  const direct = applyTerminalProxyEnv(base, { mode: "direct", url: null, noProxy: null }, OS_PROXY);
  assert.equal(direct.HTTP_PROXY, "http://shell.local:3128");
  assert.equal(direct.HTTPS_PROXY, undefined);
  assert.equal(direct.CUSTOM_VAR, "ok");

  // system with active OS proxy injects OS proxy across HTTP/HTTPS/ALL_PROXY
  const systemOs = applyTerminalProxyEnv({ PATH: "/usr/bin" }, { mode: "system", url: null, noProxy: null }, OS_PROXY);
  assert.equal(systemOs.HTTP_PROXY, "http://127.0.0.1:7890");
  assert.equal(systemOs.HTTPS_PROXY, "http://127.0.0.1:7890");
  assert.equal(systemOs.ALL_PROXY, "socks5://127.0.0.1:7891");
  assert.match(systemOs.NO_PROXY ?? "", /internal\.corp/);
  assert.match(systemOs.NO_PROXY ?? "", /127\.0\.0\.1/);

  // system with no OS proxy preserves shell env
  const systemNone = applyTerminalProxyEnv(base, { mode: "system", url: null, noProxy: null }, NO_PROXY);
  assert.equal(systemNone.HTTP_PROXY, "http://shell.local:3128");

  // custom injects custom URL and merged no_proxy without undefined entries
  const custom = applyTerminalProxyEnv(
    base,
    { mode: "custom", url: "http://127.0.0.1:8080", noProxy: "*.local" },
    NO_PROXY,
  );
  assert.equal(custom.HTTP_PROXY, "http://127.0.0.1:8080");
  assert.equal(custom.HTTPS_PROXY, "http://127.0.0.1:8080");
  assert.equal(custom.ALL_PROXY, "http://127.0.0.1:8080");
  assert.match(custom.NO_PROXY ?? "", /\*\.local/);
  for (const v of Object.values(custom)) {
    assert.equal(typeof v, "string");
  }
});

test("DeviceService updates terminal_proxy and TerminalsService applies it to exec_command", async () => {
  const dir = makeTempDir("aa-term-proxy-");
  const stateDb = new StateDb(dir);
  const terminals = new TerminalManager({ loadPty: async () => undefined });
  const device = new DeviceService({ stateDb, dataDir: dir });
  const svc = new TerminalsService({
    terminals,
    stateDb,
    detectSystemProxy: async () => OS_PROXY,
  });

  try {
    const initial = await device.info(fakeCtx());
    assert.deepEqual(initial.settings.terminal_proxy, { mode: "system", url: null, no_proxy: null });

    // Default system mode injects OS proxy into exec_command
    const cmd = `"${process.execPath}" -e "console.log(JSON.stringify({http:process.env.HTTP_PROXY||null,https:process.env.HTTPS_PROXY||null,all:process.env.ALL_PROXY||null}))"`;
    const resSystem = await svc.exec_command(cmd, dir, 10_000, undefined, undefined, undefined, fakeCtx());
    assert.equal(resSystem.exit_code, 0);
    assert.deepEqual(JSON.parse(resSystem.stdout.trim()), {
      http: "http://127.0.0.1:7890",
      https: "http://127.0.0.1:7890",
      all: "socks5://127.0.0.1:7891",
    });

    // Switch terminal_proxy to custom via DeviceService/update_settings
    const updated = await device.update_settings(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { mode: "custom", url: "socks5://127.0.0.1:10808", no_proxy: "example.internal" },
      undefined,
      fakeCtx(),
    );
    assert.deepEqual(updated.terminal_proxy, {
      mode: "custom",
      url: "socks5://127.0.0.1:10808",
      no_proxy: "example.internal",
    });

    const resCustom = await svc.exec_command(cmd, dir, 10_000, undefined, undefined, undefined, fakeCtx());
    assert.equal(resCustom.exit_code, 0);
    assert.deepEqual(JSON.parse(resCustom.stdout.trim()), {
      http: "socks5://127.0.0.1:10808",
      https: "socks5://127.0.0.1:10808",
      all: "socks5://127.0.0.1:10808",
    });

    // Switch terminal_proxy to direct (do not inject OS proxy)
    await device.update_settings(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { mode: "direct" },
      undefined,
      fakeCtx(),
    );
    const resDirect = await svc.exec_command(cmd, dir, 10_000, undefined, undefined, undefined, fakeCtx());
    assert.equal(resDirect.exit_code, 0);
    const parsedDirect = JSON.parse(resDirect.stdout.trim()) as { http: string | null };
    assert.notEqual(parsedDirect.http, "http://127.0.0.1:7890");
    assert.notEqual(parsedDirect.http, "socks5://127.0.0.1:10808");
  } finally {
    await terminals.disposeAll();
    stateDb.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("agent-updater semver parsing, GitHub atom filtering, origin detection, and Antigravity staged swap", async () => {
  assert.equal(extractAgentSemver("2.1.318 (Claude Code)"), "2.1.318");
  assert.equal(extractAgentSemver("codex-cli 0.177.3"), "0.177.3");
  assert.equal(extractAgentSemver("v1.5.30"), "1.5.30");
  assert.equal(extractAgentSemver("0.0.1797163260-g3cc5a8"), "0.0.1797163260-g3cc5a8");

  assert.equal(compareAgentVersions("0.177.3", "0.177.4"), -1);
  assert.equal(compareAgentVersions("2.1.346", "2.1.346"), 0);
  assert.equal(compareAgentVersions("2.2.0", "2.1.346"), 1);
  assert.equal(compareAgentVersions("1.0.0-beta.1", "1.0.0"), -1);

  const atomXml = `
    <feed>
      <entry><link href="https://github.com/aaif-goose/goose/releases/tag/oi-kit-v0.1.0-alpha.17"/></entry>
      <entry><link href="https://github.com/aaif-goose/goose/releases/tag/v1.63.0"/></entry>
      <entry><link href="https://github.com/aaif-goose/goose/releases/tag/v1.62.0"/></entry>
    </feed>
  `;
  assert.equal(parseGitHubAtomLatestSemver(atomXml), "1.63.0");

  // Origin detection + plan resolution
  const codex = findCatalogAgent(AGENT_CATALOG, "codex")!;
  assert.equal(
    detectInstallOrigin("codex", "/opt/homebrew/bin/codex", "macos", () => "/opt/homebrew/Caskroom/codex/0.177.3/bin/codex"),
    "brew_cask",
  );
  const codexBrewPlan = resolveAgentUpdatePlan({
    agent: codex,
    program: "/opt/homebrew/bin/codex",
    platform: "macos",
    availableMethods: [
      { id: "script", command: "curl -fsSL https://chatgpt.com/codex/install.sh | sh", available: true },
      { id: "npm", command: "npm install -g @openai/codex", available: true },
      { id: "brew", command: "brew install --cask codex", available: true },
    ],
    realpathFn: () => "/opt/homebrew/Caskroom/codex/0.177.3/bin/codex",
  });
  assert.equal(codexBrewPlan?.method, "brew");
  assert.equal(codexBrewPlan?.command, "brew upgrade --cask codex");

  const codexNpmPlan = resolveAgentUpdatePlan({
    agent: codex,
    program: "/Users/me/.nvm/versions/node/v22/bin/codex",
    platform: "macos",
    availableMethods: [
      { id: "npm", command: "npm install -g @openai/codex", available: true },
    ],
    realpathFn: () => "/Users/me/.nvm/versions/node/v22/lib/node_modules/@openai/codex/bin/codex.js",
    hasExecutableFn: (name) => name === "npm",
  });
  assert.equal(codexNpmPlan?.method, "npm");
  assert.equal(codexNpmPlan?.command, "npm install -g @openai/codex@latest");

  const claude = findCatalogAgent(AGENT_CATALOG, "claude")!;
  const claudeNativePlan = resolveAgentUpdatePlan({
    agent: claude,
    program: "/Users/me/.local/bin/claude",
    platform: "macos",
    availableMethods: [{ id: "script", command: "curl -fsSL https://claude.ai/install.sh | bash", available: true }],
    realpathFn: () => "/Users/me/.local/share/claude/versions/2.1.318",
  });
  assert.equal(claudeNativePlan?.method, "native");
  assert.equal(claudeNativePlan?.command, "'/Users/me/.local/bin/claude' update");

  const pi = findCatalogAgent(AGENT_CATALOG, "pi")!;
  const piNativeMacPlan = resolveAgentUpdatePlan({
    agent: pi,
    program: "/Users/me/.local/bin/pi",
    platform: "macos",
    availableMethods: [
      { id: "script", command: "curl -fsSL https://pi.dev/install.sh | sh", available: true },
      { id: "npm", command: "npm install -g --ignore-scripts @earendil-works/pi-coding-agent", available: true },
    ],
    realpathFn: () => "/Users/me/.pi/agent/bin/pi",
  });
  assert.equal(piNativeMacPlan?.method, "native");
  assert.equal(piNativeMacPlan?.command, "'/Users/me/.local/bin/pi' update --self");

  const piNativeWinPlan = resolveAgentUpdatePlan({
    agent: pi,
    program: "C:\\Users\\me\\.pi\\agent\\bin\\pi.cmd",
    platform: "windows",
    availableMethods: [
      { id: "script", command: "irm https://pi.dev/install.ps1 | iex", available: true },
      { id: "npm", command: "npm install -g --ignore-scripts @earendil-works/pi-coding-agent", available: true },
    ],
    realpathFn: (p) => p,
    readTextFn: () => "@echo off\r\n\"%~dp0..\\install\\node\\node.exe\" \"%~dp0launcher.mjs\" %*\r\n",
  });
  assert.equal(piNativeWinPlan?.method, "native");
  assert.equal(piNativeWinPlan?.command, "& 'C:\\Users\\me\\.pi\\agent\\bin\\pi.cmd' update --self");

  const piNpmPlan = resolveAgentUpdatePlan({
    agent: pi,
    program: "/Users/me/.nvm/versions/node/v22/bin/pi",
    platform: "macos",
    availableMethods: [
      { id: "script", command: "curl -fsSL https://pi.dev/install.sh | sh", available: true },
      { id: "npm", command: "npm install -g --ignore-scripts @earendil-works/pi-coding-agent", available: true },
    ],
    realpathFn: () => "/Users/me/.nvm/versions/node/v22/lib/node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
    hasExecutableFn: (name) => name === "npm",
  });
  assert.equal(piNpmPlan?.method, "npm");
  assert.equal(piNpmPlan?.command, "npm install -g --ignore-scripts @earendil-works/pi-coding-agent@latest");

  const qoder = findCatalogAgent(AGENT_CATALOG, "qoder")!;
  const qoderNativePlan = resolveAgentUpdatePlan({
    agent: qoder,
    program: "/Users/me/.local/bin/qodercli",
    platform: "macos",
    availableMethods: [
      { id: "script", command: "curl -fsSL https://qoder.com/install | bash", available: true },
      { id: "npm", command: "npm install -g @qoder-ai/qodercli", available: true },
    ],
    realpathFn: () => "/Users/me/.qoder/bin/qodercli/qodercli-1.1.111",
  });
  assert.equal(qoderNativePlan?.method, "native");
  assert.equal(qoderNativePlan?.command, "'/Users/me/.local/bin/qodercli' update");

  const qoderNpmWinPlan = resolveAgentUpdatePlan({
    agent: qoder,
    program: "C:\\Users\\me\\AppData\\Roaming\\npm\\qodercli.cmd",
    platform: "windows",
    availableMethods: [
      { id: "script", command: "irm https://qoder.com/install.ps1 | iex", available: true },
      { id: "npm", command: "npm install -g @qoder-ai/qodercli", available: true },
    ],
    realpathFn: (p) => p,
    readTextFn: () => "@ECHO off\r\nnode \"%~dp0\\node_modules\\@qoder-ai\\qodercli\\bin\\qodercli.js\" %*\r\n",
  });
  assert.equal(qoderNpmWinPlan?.method, "npm");
  assert.equal(qoderNpmWinPlan?.command, "npm.cmd install -g '@qoder-ai/qodercli@latest'");

  const qoderCheck = await checkAgentUpdate({
    agent: qoder,
    agentId: "qoder",
    installedVersion: "1.1.110",
    program: "/Users/me/.local/bin/qodercli",
    availableMethods: [{ id: "script", command: "curl -fsSL https://qoder.com/install | bash", available: true }],
    platform: "macos",
    realpathFn: () => "/Users/me/.qoder/bin/qodercli/qodercli-1.1.110",
    fetchImpl: async () => new Response(JSON.stringify({ version: "1.1.111" }), { status: 200 }),
  });
  assert.equal(qoderCheck.supported, true);
  assert.equal(qoderCheck.status, "update_available");
  assert.equal(qoderCheck.current_version, "1.1.110");
  assert.equal(qoderCheck.latest_version, "1.1.111");
  assert.equal(qoderCheck.update_method, "native");

  const codebuddy = findCatalogAgent(AGENT_CATALOG, "codebuddy")!;
  const codebuddyNpmWinPlan = resolveAgentUpdatePlan({
    agent: codebuddy,
    program: "C:\\Users\\me\\AppData\\Roaming\\npm\\codebuddy.cmd",
    platform: "windows",
    availableMethods: [{ id: "npm", command: "npm install -g @tencent-ai/codebuddy-code", available: true }],
    realpathFn: (p) => p,
    readTextFn: () => "@ECHO off\r\nnode \"%~dp0\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy\" %*\r\n",
  });
  assert.equal(codebuddyNpmWinPlan?.method, "npm");
  assert.equal(codebuddyNpmWinPlan?.command, "npm.cmd install -g '@tencent-ai/codebuddy-code@latest'");

  const codebuddyCheck = await checkAgentUpdate({
    agent: codebuddy,
    agentId: "codebuddy",
    installedVersion: "2.190.0",
    program: "/Users/me/.nvm/versions/node/v22/bin/codebuddy",
    availableMethods: [{ id: "npm", command: "npm install -g @tencent-ai/codebuddy-code", available: true }],
    platform: "macos",
    realpathFn: () => "/Users/me/.nvm/versions/node/v22/lib/node_modules/@tencent-ai/codebuddy-code/bin/codebuddy",
    fetchImpl: async () => new Response(JSON.stringify({ version: "2.191.1" }), { status: 200 }),
  });
  assert.equal(codebuddyCheck.supported, true);
  assert.equal(codebuddyCheck.status, "update_available");
  assert.equal(codebuddyCheck.current_version, "2.190.0");
  assert.equal(codebuddyCheck.latest_version, "2.191.1");
  assert.equal(codebuddyCheck.update_method, "npm");

  // Antigravity staged swap test (Mach-O binary with backup + post-swap verification)
  const agy = findCatalogAgent(AGENT_CATALOG, "antigravity")!;
  const tmpBinDir = makeTempDir("aa-agy-swap-");
  const targetAgy = path.join(tmpBinDir, "agy");
  const makeFakeMacho = (tag: string) => Buffer.concat([Buffer.from([0xcf, 0xfa, 0xed, 0xfe]), Buffer.from(tag, "utf8")]);
  fs.writeFileSync(targetAgy, makeFakeMacho("old-binary-1.5.30"));
  try {
    const agyPlan = resolveAgentUpdatePlan({
      agent: agy,
      program: targetAgy,
      platform: "macos",
      availableMethods: [{ id: "script", command: "curl -fsSL https://antigravity.google/cli/install.sh | bash", available: true }],
      realpathFn: () => targetAgy,
    });
    assert.ok(agyPlan?.stagedBinary);
    let capturedCmd = "";
    const runRes = await runAgentUpdatePlan(agyPlan, {
      platform: "macos",
      timeoutMs: 10_000,
      verifyStagedBinary: async () => ({ ok: true }),
      runner: async (cmd) => {
        capturedCmd = cmd;
        const m = /-d\s+'([^']+)'/u.exec(cmd);
        assert.ok(m?.[1], `expected staging dir in command: ${cmd}`);
        fs.writeFileSync(path.join(m[1], "agy"), makeFakeMacho("new-binary-1.6.0"));
        return { exitCode: 0, output: "installed 1.6.0" };
      },
    });
    assert.equal(runRes.exitCode, 0);
    assert.match(capturedCmd, /antigravity\.google\/cli\/install\.sh/);
    assert.ok(fs.readFileSync(targetAgy).equals(makeFakeMacho("new-binary-1.6.0")));
    // Staging dir and backup must be cleaned up
    assert.deepEqual(fs.readdirSync(tmpBinDir), ["agy"]);
  } finally {
    fs.rmSync(tmpBinDir, { recursive: true, force: true });
  }
});

test("checkAgentUpdate fetches latest versions and handles unsupported agents honestly", async () => {
  const codex = findCatalogAgent(AGENT_CATALOG, "codex")!;
  const codexRes = await checkAgentUpdate({
    agent: codex,
    agentId: "codex",
    installedVersion: "codex-cli 0.177.3",
    program: "/opt/homebrew/bin/codex",
    availableMethods: [{ id: "brew", command: "brew install --cask codex", available: true }],
    platform: "macos",
    realpathFn: () => "/opt/homebrew/Caskroom/codex/0.177.3/bin/codex",
    fetchImpl: async () => new Response(JSON.stringify({ version: "0.177.4" }), { status: 200 }),
  });
  assert.equal(codexRes.supported, true);
  assert.equal(codexRes.status, "update_available");
  assert.equal(codexRes.current_version, "0.177.3");
  assert.equal(codexRes.latest_version, "0.177.4");
  assert.equal(codexRes.update_available, true);
  assert.equal(codexRes.can_update, true);
  assert.equal(codexRes.update_method, "brew");

  const dsh = findCatalogAgent(AGENT_CATALOG, "dsh")!;
  const dshRes = await checkAgentUpdate({
    agent: dsh,
    agentId: "dsh",
    installedVersion: "1.1.0",
    program: "/tmp/dsh",
    availableMethods: [],
    platform: "macos",
  });
  assert.equal(dshRes.supported, false);
  assert.equal(dshRes.status, "unsupported");
  assert.equal(dshRes.can_update, false);
});

test("AgentsService uses serviceProxy for install/update, caches check_updates for 6h, and restarts running agents on update", async () => {
  const dir = makeTempDir("aa-agents-upd-");
  const stateDb = new StateDb(dir);
  const cacheDb = new CacheDb(dir);

  let currentCodexVersion = "codex-cli 0.177.3";
  let scanEntries: AgentScanEntry[] = [
    {
      agent_id: "codex",
      name: "Codex",
      kind: "builtin",
      protocol: "aap",
      installed: true,
      program: "/usr/local/lib/node_modules/@openai/codex/bin/codex.js",
      missing: null,
      version: currentCodexVersion,
      website: "https://learn.chatgpt.com/docs/codex/cli",
      login: ["login"],
      install_methods: [{ id: "npm", command: "npm install -g @openai/codex", needs: "npm", available: true }],
    },
  ];
  let restartedCount = 0;
  let notifiedCount = 0;
  const fakeHub = {
    noteActivity() {},
    isKnownAgent: (id: string) => id === "codex" || id === "claude",
    lastScanEntries: () => scanEntries,
    scan: async () => {
      scanEntries = [{ ...scanEntries[0]!, version: currentCodexVersion }];
      return scanEntries;
    },
    runtimeInfo: () => ({
      agent_id: "codex",
      name: "Codex",
      kind: "builtin" as const,
      protocol: "aap" as const,
      enabled: true,
      status: "running" as const,
      sleeping: false,
      restart_required: false,
      last_error: null,
      protocol_version: 1,
      started_at: new Date().toISOString(),
      session_count: 0,
    }),
    ...installLifecycle,
    dropRuntime: async () => {},
    restartAgent: async () => {
      restartedCount += 1;
      return fakeHub.runtimeInfo("codex");
    },
    notifyAgentChanged: () => {
      notifiedCount += 1;
    },
  } as unknown as MultiAgentAapHub;

  let runnerCalls: Array<{ cmd: string; env?: NodeJS.ProcessEnv }> = [];
  let checkerCalls = 0;
  let clock = 1_700_000_000_000;

  stateDb.updateSettings({
    serviceProxy: { mode: "custom", url: "http://127.0.0.1:9090", noProxy: "corp.local" },
  });

  const service = new AgentsService({
    hub: fakeHub,
    stateDb,
    cacheDb,
    catalog: AGENT_CATALOG,
    ccSwitch: { currentId: () => null } as unknown as CcSwitchStore,
    platform: "macos",
    now: () => clock,
    installRunner: async (cmd, opts) => {
      runnerCalls.push({ cmd, env: opts.env });
      if (cmd.includes("@openai/codex@latest")) {
        currentCodexVersion = "codex-cli 0.177.4";
      }
      return { exitCode: 0, output: "updated ok" };
    },
    updateChecker: async (opts) => {
      checkerCalls += 1;
      const cur = extractAgentSemver(opts.installedVersion);
      const latest = "0.177.4";
      const avail = cur !== null && compareAgentVersions(cur, latest) === -1;
      return {
        agent_id: opts.agentId,
        supported: true,
        status: avail ? "update_available" : "up_to_date",
        current_version: cur,
        latest_version: latest,
        update_available: avail,
        can_update: true,
        update_method: "npm",
        update_command: "npm install -g @openai/codex@latest",
        checked_at: new Date(clock).toISOString(),
        cached: false,
        error: null,
      };
    },
  });

  try {
    // 1. install() receives serviceProxy env
    await service.install("claude", "npm", fakeCtx());
    assert.equal(runnerCalls.length, 1);
    assert.equal(runnerCalls[0]!.env?.HTTP_PROXY, "http://127.0.0.1:9090");
    assert.equal(runnerCalls[0]!.env?.HTTPS_PROXY, "http://127.0.0.1:9090");

    // 2. check_updates populates 6h cache
    const first = await service.check_updates(undefined, false, fakeCtx());
    assert.equal(checkerCalls, 1);
    assert.equal(first.updates.length, 1);
    assert.equal(first.updates[0]!.cached, false);
    assert.equal(first.updates[0]!.update_available, true);

    // 3. Second check within 6h hits cache without network call
    clock += 60 * 60 * 1000;
    const second = await service.check_updates(undefined, false, fakeCtx());
    assert.equal(checkerCalls, 1);
    assert.equal(second.updates[0]!.cached, true);

    // 4. force=true bypasses 6h cache
    const forced = await service.check_updates("codex", true, fakeCtx());
    assert.equal(checkerCalls, 2);
    assert.equal(forced.updates[0]!.cached, false);

    // 5. One-click update runs with serviceProxy env, updates version, restarts agent, and invalidates cache
    const notifiedBeforeUpdate = notifiedCount;
    const upd = await service.update("codex", fakeCtx());
    assert.equal(upd.state, "succeeded");
    assert.equal(upd.method, "npm");
    assert.equal(upd.previous_version, "codex-cli 0.177.3");
    assert.equal(upd.version, "codex-cli 0.177.4");
    assert.equal(upd.restarted, true);
    assert.equal(restartedCount, 1);
    assert.equal(notifiedCount - notifiedBeforeUpdate, 1);
    assert.match(runnerCalls[1]!.cmd, /^(?:'[^']*\/npm'|npm) install -g @openai\/codex@latest$/);
    assert.equal(runnerCalls[1]!.env?.HTTP_PROXY, "http://127.0.0.1:9090");

    // 6. Next check reflects up_to_date because update invalidated the cache
    const afterUpd = await service.check_updates("codex", false, fakeCtx());
    assert.equal(checkerCalls, 3);
    assert.equal(afterUpd.updates[0]!.status, "up_to_date");
    assert.equal(afterUpd.updates[0]!.update_available, false);
  } finally {
    cacheDb.close();
    stateDb.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Windows agent install/update safely quotes scoped npm packages, uses .cmd shims, detects nvm4w/pnpm/bun/custom shims, stops Codex daemon, and retries on file lock", async () => {
  // 1. PowerShell @-splatting & comma-splitting protection + .cmd rewrite on Windows (POSIX untouched)
  assert.equal(
    prepareInstallCommandForPlatform("npm install -g @openai/codex@latest", "npm", "windows"),
    "npm.cmd install -g '@openai/codex@latest'",
  );
  assert.equal(
    prepareInstallCommandForPlatform("npm install -g @openai/codex@latest", "npm", "macos"),
    "npm install -g @openai/codex@latest",
  );
  assert.equal(
    prepareInstallCommandForPlatform(
      "npm install -g --allow-scripts=@minimax-ai/code,better-sqlite3 @minimax-ai/code",
      "npm",
      "windows",
    ),
    "npm.cmd install -g '--allow-scripts=@minimax-ai/code,better-sqlite3' '@minimax-ai/code'",
  );

  // 2. Windows install origin detection across npm, nvm4w, Program Files\nodejs, custom global prefix, pnpm, bun, and shims
  assert.equal(detectInstallOrigin("codex", "C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd", "windows", (p) => p, () => ""), "npm");
  assert.equal(detectInstallOrigin("codex", "C:\\nvm4w\\nodejs\\codex.cmd", "windows", (p) => p, () => ""), "npm");
  assert.equal(detectInstallOrigin("codex", "C:\\Program Files\\nodejs\\codex.cmd", "windows", (p) => p, () => ""), "npm");
  assert.equal(detectInstallOrigin("codex", "D:\\nodejs\\node_global\\codex.cmd", "windows", (p) => p, () => ""), "npm");
  assert.equal(
    detectInstallOrigin("codex", "C:\\Tools\\bin\\codex.cmd", "windows", (p) => p, () => `"%~dp0\\node.exe" "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js"`),
    "npm",
  );
  assert.equal(detectInstallOrigin("codex", "C:\\Users\\dev\\AppData\\Local\\pnpm\\codex.cmd", "windows", (p) => p, () => ""), "pnpm");
  assert.equal(detectInstallOrigin("codex", "C:\\Users\\dev\\.bun\\bin\\codex.exe", "windows", (p) => p, () => ""), "bun");
  assert.equal(detectInstallOrigin("codex", "C:\\Users\\dev\\.codex\\bin\\codex.exe", "windows", (p) => p, () => ""), "native");

  const codex = findCatalogAgent(AGENT_CATALOG, "codex")!;
  const winNpmPlan = resolveAgentUpdatePlan({
    agent: codex,
    program: "C:\\nvm4w\\nodejs\\codex.cmd",
    platform: "windows",
    availableMethods: [{ id: "npm", command: "npm install -g @openai/codex", available: true }],
    realpathFn: (p) => p,
    readTextFn: () => "",
    hasExecutableFn: () => false,
  });
  assert.equal(winNpmPlan?.method, "npm");
  assert.equal(winNpmPlan?.command, "npm.cmd install -g '@openai/codex@latest'");

  const winPnpmPlan = resolveAgentUpdatePlan({
    agent: codex,
    program: "C:\\Users\\dev\\AppData\\Local\\pnpm\\codex.cmd",
    platform: "windows",
    availableMethods: [{ id: "npm", command: "npm install -g @openai/codex", available: true }],
    realpathFn: (p) => p,
    readTextFn: () => "",
    hasExecutableFn: (name) => name === "pnpm",
  });
  assert.equal(winPnpmPlan?.method, "npm");
  assert.equal(winPnpmPlan?.command, "pnpm.cmd add -g '@openai/codex@latest'");

  assert.equal(
    buildCodexDaemonStopCommand("C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd", "windows"),
    "& 'C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd' app-server daemon stop",
  );
  assert.equal(isWindowsFileLockOutput({ exitCode: 1, output: "npm error EBUSY: resource busy or locked, unlink codex.exe" }), true);
  assert.equal(isWindowsFileLockOutput({ exitCode: 1, output: "the daemon or updater is starting or running; both must be stopped" }), true);
  assert.equal(detectCodexExternalManagerFromOutput("Codex is managed by npm: run npm install -g @openai/codex"), "npm");

  // 3. End-to-end Windows AgentsService update: drops runtime, stops Codex daemon, quotes @openai/codex@latest, retries once on EBUSY, restarts agent
  const dir = makeTempDir("aa-win-codex-upd-");
  const stateDb = new StateDb(dir);
  const cacheDb = new CacheDb(dir);
  let version = "codex-cli 0.177.3";
  let dropCalls = 0;
  let restartCalls = 0;
  const fakeHub = {
    noteActivity() {},
    isKnownAgent: (id: string) => id === "codex",
    lastScanEntries: (): AgentScanEntry[] => [
      {
        agent_id: "codex",
        name: "Codex",
        kind: "builtin",
        protocol: "aap",
        installed: true,
        program: "C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd",
        missing: null,
        version,
        website: "https://learn.chatgpt.com/docs/codex/cli",
        login: ["login"],
        install_methods: [{ id: "npm", command: "npm install -g @openai/codex", needs: "npm", available: true }],
      },
    ],
    scan: async () => fakeHub.lastScanEntries(),
    runtimeInfo: () => ({
      agent_id: "codex",
      name: "Codex",
      kind: "builtin" as const,
      protocol: "aap" as const,
      enabled: true,
      status: "running" as const,
      sleeping: false,
      restart_required: false,
      last_error: null,
      protocol_version: 1,
      started_at: new Date().toISOString(),
      session_count: 0,
    }),
    ...installLifecycle,
    dropRuntime: async () => {
      dropCalls += 1;
    },
    restartAgent: async () => {
      restartCalls += 1;
      return fakeHub.runtimeInfo("codex");
    },
    notifyAgentChanged: () => {},
  } as unknown as MultiAgentAapHub;

  const seenCommands: string[] = [];
  let npmAttempts = 0;
  const service = new AgentsService({
    hub: fakeHub,
    stateDb,
    cacheDb,
    catalog: AGENT_CATALOG,
    ccSwitch: { currentId: () => null } as unknown as CcSwitchStore,
    platform: "windows",
    env: { PATH: "" },
    windowsUpdateSettleMs: 0,
    windowsUpdateRetryDelayMs: 0,
    installRunner: async (cmd) => {
      seenCommands.push(cmd);
      if (cmd.includes("app-server daemon stop")) {
        return { exitCode: 0, output: "daemon stopped" };
      }
      if (cmd === "npm.cmd install -g '@openai/codex@latest'") {
        npmAttempts += 1;
        if (npmAttempts === 1) {
          return { exitCode: 1, output: "npm error code EBUSY\nnpm error EBUSY: resource busy or locked, unlink 'codex.exe'" };
        }
        version = "codex-cli 0.177.4";
        return { exitCode: 0, output: "changed 1 package" };
      }
      return { exitCode: 0, output: "ok" };
    },
  });

  try {
    // Also verify install() quotes scoped npm package on Windows
    const inst = await service.install("codex", "npm", fakeCtx());
    assert.equal(inst.state, "succeeded");
    assert.equal(seenCommands[0], "npm.cmd install -g '@openai/codex'");

    seenCommands.length = 0;
    const upd = await service.update("codex", fakeCtx());
    assert.equal(upd.state, "succeeded");
    assert.equal(upd.version, "codex-cli 0.177.4");
    assert.equal(dropCalls, 1);
    assert.equal(restartCalls, 1);
    assert.deepEqual(seenCommands, [
      "& 'C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd' app-server daemon stop",
      "npm.cmd install -g '@openai/codex@latest'",
      "& 'C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd' app-server daemon stop",
      "npm.cmd install -g '@openai/codex@latest'",
    ]);

    // 4. Native `codex.exe update` refusal reporting `managed by npm` automatically falls back to `npm.cmd`
    const nativeService = new AgentsService({
      hub: {
        ...fakeHub,
        lastScanEntries: (): AgentScanEntry[] => [
          {
            agent_id: "codex",
            name: "Codex",
            kind: "builtin",
            protocol: "aap",
            installed: true,
            program: "C:\\Users\\dev\\.codex\\bin\\codex.exe",
            missing: null,
            version: "codex-cli 0.177.3",
            website: "https://learn.chatgpt.com/docs/codex/cli",
            login: ["login"],
            install_methods: [{ id: "npm", command: "npm install -g @openai/codex", needs: "npm", available: true }],
          },
        ],
      } as unknown as MultiAgentAapHub,
      stateDb,
      cacheDb,
      catalog: AGENT_CATALOG,
      ccSwitch: { currentId: () => null } as unknown as CcSwitchStore,
      platform: "windows",
      env: { PATH: "" },
      windowsUpdateSettleMs: 0,
      windowsUpdateRetryDelayMs: 0,
      installRunner: async (cmd) => {
        if (cmd.includes("app-server daemon stop")) return { exitCode: 0, output: "" };
        if (cmd.endsWith(" update")) {
          return { exitCode: 1, output: "This installation is managed by npm: run npm install -g @openai/codex" };
        }
        if (cmd === "npm.cmd install -g '@openai/codex@latest'") {
          return { exitCode: 0, output: "updated via npm fallback" };
        }
        return { exitCode: 1, output: `unexpected command: ${cmd}` };
      },
    });
    const fallbackUpd = await nativeService.update("codex", fakeCtx());
    assert.equal(fallbackUpd.state, "succeeded");
    assert.equal(fallbackUpd.method, "npm");

    // 5. Post-update binary verification catches a truncated Windows claude.exe behind claude.cmd
    //    and fails the update instead of reporting success or restarting a corrupted binary.
    clearBadExecutableCache();
    const claudeDir = path.join(dir, "nvm4w", "nodejs");
    const claudeExe = path.join(claudeDir, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
    fs.mkdirSync(path.dirname(claudeExe), { recursive: true });
    // Build a synthetically truncated PE32+ image whose `.bun` section extends past EOF.
    const truncatedPe = Buffer.alloc(0x1000);
    truncatedPe[0] = 0x4d;
    truncatedPe[1] = 0x5a;
    truncatedPe.writeUInt32LE(0x80, 0x3c);
    truncatedPe.write("PE\0\0", 0x80, "ascii");
    truncatedPe.writeUInt16LE(1, 0x80 + 6);
    truncatedPe.writeUInt16LE(0xf0, 0x80 + 20);
    const secOff = 0x80 + 24 + 0xf0;
    truncatedPe.write(".bun", secOff, "ascii");
    truncatedPe.writeUInt32LE(0x2000, secOff + 16); // rawSize > remaining file size
    truncatedPe.writeUInt32LE(0x600, secOff + 20);
    fs.writeFileSync(claudeExe, truncatedPe);
    const claudeCmd = path.join(claudeDir, "claude.cmd");
    fs.writeFileSync(
      claudeCmd,
      [
        "@ECHO off",
        "GOTO start",
        ":find_dp0",
        "SET dp0=%~dp0",
        "EXIT /b",
        ":start",
        "SETLOCAL",
        "CALL :find_dp0",
        '"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*',
        "",
      ].join("\r\n"),
    );

    const health = verifyExecutableHealth(claudeCmd, { platform: "win32" });
    assert.equal(health.ok, false);
    if (!health.ok) {
      assert.equal(health.resolvedCommand, claudeExe);
      assert.match(health.reason, /truncated PE section \.bun/i);
    }
    const verified = await verifyInstalledAgentBinary(claudeCmd, { platform: "win32" });
    assert.equal(verified.ok, false);

    let claudeRestartCalls = 0;
    const claudeScanEntry: AgentScanEntry = {
      agent_id: "claude",
      name: "Claude Code",
      kind: "builtin",
      protocol: "aap",
      installed: true,
      program: claudeCmd,
      missing: null,
      version: null,
      website: "https://docs.anthropic.com/en/docs/claude-code",
      login: null,
      install_methods: [{ id: "npm", command: "npm install -g @anthropic-ai/claude-code", needs: "npm", available: true }],
    };
    const corruptClaudeService = new AgentsService({
      hub: {
        ...fakeHub,
        isKnownAgent: (id: string) => id === "claude",
        lastScanEntries: () => [claudeScanEntry],
        scan: async () => [claudeScanEntry],
        restartAgent: async () => {
          claudeRestartCalls += 1;
        },
      } as unknown as MultiAgentAapHub,
      stateDb,
      cacheDb,
      catalog: AGENT_CATALOG,
      ccSwitch: { currentId: () => null } as unknown as CcSwitchStore,
      platform: "windows",
      env: { PATH: "" },
      windowsUpdateSettleMs: 0,
      windowsUpdateRetryDelayMs: 0,
      installRunner: async () => ({ exitCode: 0, output: "added 1 package" }),
    });
    const corruptUpd = await corruptClaudeService.update("claude", fakeCtx());
    assert.equal(corruptUpd.state, "failed");
    assert.match(corruptUpd.error ?? "", /corrupted or incomplete.*truncated PE section \.bun/i);
    assert.equal(corruptUpd.restarted, false);
    assert.equal(claudeRestartCalls, 0);

    // 5. Windows stale-PATH & custom-folder .cmd shim resilience:
    // - Native `~/.local/bin/claude.exe` stays native even if username contains `node`
    // - Custom-dir `claude.cmd` / `pi.cmd` shims detect as `npm` (while `.pi/agent/bin/pi.cmd` remains `native`)
    // - Even when `availableMethods` reports `npm` unavailable (stale Connector PATH), an npm-origin Windows
    //   install still plans `npm.cmd` upgrade instead of mis-routing to native `claude update`
    // - `appendPathDirsEnv` appends program dir without duplicates and `wrapWindowsPowerShellCommand` refreshes Registry Path
    assert.equal(
      detectInstallOrigin("claude", "C:\\Users\\nodeuser\\.local\\bin\\claude.exe", "windows", (p) => p, () => ""),
      "native",
    );
    assert.equal(
      detectInstallOrigin("claude", "D:\\tools\\bin\\claude.cmd", "windows", (p) => p, () => ""),
      "npm",
    );
    assert.equal(
      detectInstallOrigin("pi", "D:\\tools\\bin\\pi.cmd", "windows", (p) => p, () => ""),
      "npm",
    );

    const claudeCatalog = findCatalogAgent(AGENT_CATALOG, "claude")!;
    const stalePathPlan = resolveAgentUpdatePlan({
      agent: claudeCatalog,
      program: "D:\\tools\\node\\claude.cmd",
      platform: "windows",
      availableMethods: [
        { id: "script", command: "irm https://claude.ai/install.ps1 | iex", available: true },
        { id: "npm", command: "npm install -g @anthropic-ai/claude-code@latest", available: false },
      ],
      realpathFn: (p) => p,
      readTextFn: () => "",
    });
    assert.equal(stalePathPlan?.method, "npm");
    assert.equal(stalePathPlan?.command, "npm.cmd install -g '@anthropic-ai/claude-code@latest'");

    const mergedPath = appendPathDirsEnv(
      { Path: "C:\\Windows\\System32;D:\\Tools\\Node" },
      ["d:\\tools\\node", "C:\\nvm4w\\nodejs"],
      "win32",
    );
    assert.equal(mergedPath.Path, "C:\\Windows\\System32;D:\\Tools\\Node;C:\\nvm4w\\nodejs");

    const wrappedPs = wrapWindowsPowerShellCommand("npm.cmd install -g '@anthropic-ai/claude-code@latest'");
    assert.match(wrappedPs, /GetEnvironmentVariable\('Path','Machine'\)/);
    assert.match(wrappedPs, /GetEnvironmentVariable\('Path','User'\)/);
    assert.ok(wrappedPs.endsWith("; npm.cmd install -g '@anthropic-ai/claude-code@latest'"));

    // Verify AgentsService.update() injects program's parent dir into PATH on Windows
    let seenUpdatePath = "";
    const customDirClaudeEntry: AgentScanEntry = {
      ...claudeScanEntry,
      program: "D:\\tools\\node\\claude.cmd",
      install_methods: [{ id: "npm", command: "npm install -g @anthropic-ai/claude-code@latest", needs: "npm", available: false }],
    };
    const pathInjectedService = new AgentsService({
      hub: {
        ...fakeHub,
        isKnownAgent: (id: string) => id === "claude",
        lastScanEntries: () => [customDirClaudeEntry],
        scan: async () => [customDirClaudeEntry],
      } as unknown as MultiAgentAapHub,
      stateDb,
      cacheDb,
      catalog: AGENT_CATALOG,
      ccSwitch: { currentId: () => null } as unknown as CcSwitchStore,
      platform: "windows",
      env: { PATH: "" },
      windowsUpdateSettleMs: 0,
      windowsUpdateRetryDelayMs: 0,
      installRunner: async (cmd, opts) => {
        const pathKey = Object.keys(opts.env ?? {}).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
        seenUpdatePath = opts.env?.[pathKey] ?? "";
        assert.equal(cmd, "npm.cmd install -g '@anthropic-ai/claude-code@latest'");
        return { exitCode: 0, output: "updated" };
      },
    });
    const pathInjectedRes = await pathInjectedService.update("claude", fakeCtx());
    assert.equal(pathInjectedRes.state, "succeeded");
    assert.ok(seenUpdatePath.includes("D:\\tools\\node"), `expected D:\\tools\\node in PATH, got: ${seenUpdatePath}`);
  } finally {
    cacheDb.close();
    stateDb.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Windows GUI PE executables (Subsystem=2) are detected and skip --version probing", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aa-pe-subsys-"));
  const buildPe = (magic: number, subsystem: number): Buffer => {
    const buf = Buffer.alloc(0x400, 0);
    buf[0] = 0x4d;
    buf[1] = 0x5a;
    buf.writeUInt32LE(0x80, 0x3c);
    buf.write("PE\0\0", 0x80, "ascii");
    buf.writeUInt16LE(1, 0x80 + 6);
    const optSize = magic === 0x020b ? 0xf0 : 0xe0;
    buf.writeUInt16LE(optSize, 0x80 + 20);
    const optOff = 0x80 + 24;
    buf.writeUInt16LE(magic, optOff);
    buf.writeUInt16LE(subsystem, optOff + 68);
    const secOff = optOff + optSize;
    buf.write(".text", secOff, "ascii");
    buf.writeUInt32LE(0x100, secOff + 16);
    buf.writeUInt32LE(0x200, secOff + 20);
    return buf;
  };
  try {
    const gui64Exe = path.join(tmp, "DSH NEXT.exe");
    const gui32Exe = path.join(tmp, "gui32.exe");
    const cui64Exe = path.join(tmp, "cli.exe");
    const textFile = path.join(tmp, "not-pe.exe");
    fs.writeFileSync(gui64Exe, buildPe(0x020b, 2));
    fs.writeFileSync(gui32Exe, buildPe(0x010b, 2));
    fs.writeFileSync(cui64Exe, buildPe(0x020b, 3));
    fs.writeFileSync(textFile, "not a pe binary", "utf8");

    assert.equal(inspectWindowsPeSubsystem(gui64Exe), "gui");
    assert.equal(isWindowsGuiExecutable(gui64Exe), true);
    assert.equal(inspectWindowsPeSubsystem(gui32Exe), "gui");
    assert.equal(isWindowsGuiExecutable(gui32Exe), true);
    assert.equal(inspectWindowsPeSubsystem(cui64Exe), "cui");
    assert.equal(isWindowsGuiExecutable(cui64Exe), false);
    assert.equal(inspectWindowsPeSubsystem(textFile), null);
    assert.equal(isWindowsGuiExecutable(textFile), false);

    const guiHealth = verifyExecutableHealth(gui64Exe, { platform: "win32" });
    assert.equal(guiHealth.ok, true);
    if (guiHealth.ok) {
      assert.equal(guiHealth.isWindowsGui, true);
    }

    const cuiHealth = verifyExecutableHealth(cui64Exe, { platform: "win32" });
    assert.equal(cuiHealth.ok, true);
    if (cuiHealth.ok) {
      assert.equal(cuiHealth.isWindowsGui, undefined);
    }

    const verified = await verifyInstalledAgentBinary(gui64Exe, { platform: "win32" });
    assert.equal(verified.ok, true);
  } finally {
    clearBadExecutableCache();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Cursor install-script update check, Goose Windows PowerShell installer/updater, Amp Windows npm installer, and on-demand version probe in check_updates", async () => {
  const cursor = findCatalogAgent(AGENT_CATALOG, "cursor")!;
  const goose = findCatalogAgent(AGENT_CATALOG, "goose")!;
  const amp = findCatalogAgent(AGENT_CATALOG, "amp")!;

  // 1. Goose has Windows PowerShell installer + ~/.local/bin folder and resolvable Windows update plan
  assert.ok(goose.folders?.includes("~/.local/bin"));
  const gooseWinPlan = resolveAgentUpdatePlan({
    agent: goose,
    program: "C:\\Users\\dev\\.local\\bin\\goose.exe",
    platform: "windows",
    availableMethods: [],
    realpathFn: (p) => p,
  });
  assert.equal(gooseWinPlan?.method, "script");
  assert.match(gooseWinPlan?.command ?? "", /goose-x86_64-pc-windows-msvc\.zip/i);

  // 2. Amp exposes npm(@sourcegraph/amp) on Windows
  assert.ok(amp.install.some((m) => m.id === "npm" && m.command.includes("@sourcegraph/amp")));

  // 3. Cursor checkAgentUpdate parses cursor.com/install?win32=true, flags same-date hash changes, and resolves native updater
  const fakeScript = `$version = '2026.12.17-deadbee'\nWrite-Host "Installing Cursor CLI 2026.12.17-deadbee"\n`;
  const cursorUpd = await checkAgentUpdate({
    agent: cursor,
    agentId: "cursor",
    installedVersion: "2026.12.17-1234567",
    program: "C:\\Users\\dev\\AppData\\Local\\cursor-agent\\cursor-agent.cmd",
    availableMethods: [],
    platform: "windows",
    fetchImpl: (async () => new Response(fakeScript, { status: 200 })) as typeof fetch,
  });
  assert.equal(cursorUpd.status, "update_available");
  assert.equal(cursorUpd.latest_version, "2026.12.17-deadbee");
  assert.equal(cursorUpd.can_update, true);
  assert.equal(cursorUpd.update_method, "native");

  const cursorSame = await checkAgentUpdate({
    agent: cursor,
    agentId: "cursor",
    installedVersion: "2026.12.17-deadbee",
    program: "C:\\Users\\dev\\AppData\\Local\\cursor-agent\\cursor-agent.cmd",
    availableMethods: [],
    platform: "windows",
    fetchImpl: (async () => new Response(fakeScript, { status: 200 })) as typeof fetch,
  });
  assert.equal(cursorSame.status, "up_to_date");
  assert.equal(cursorSame.update_available, false);

  // 4. AgentsService.check_updates probes version on-demand when cached scan had version: null
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aa-ondemand-ver-"));
  const fakeProg = path.join(dir, "fake-kilo");
  fs.writeFileSync(fakeProg, "#!/bin/sh\necho 1.2.3\n", "utf8");
  fs.chmodSync(fakeProg, 0o755);
  const stateDb = new StateDb(dir);
  const cacheDb = new CacheDb(dir);
  try {
    const seenInstalledVersions: Array<string | null> = [];
    const fakeHub = {
      noteActivity() {},
      isKnownAgent: (id: string) => id === "kilo",
      lastScanEntries: () => [
        {
          agent_id: "kilo",
          name: "Kilo Code",
          kind: "builtin" as const,
          protocol: "acp" as const,
          installed: true,
          program: fakeProg,
          missing: null,
          version: null,
          website: null,
          login: null,
          install_methods: [],
        },
      ],
      scan: async () => fakeHub.lastScanEntries(),
    } as unknown as MultiAgentAapHub;
    const svc = new AgentsService({
      hub: fakeHub,
      stateDb,
      cacheDb,
      catalog: AGENT_CATALOG,
      platform: "macos",
      updateChecker: async (opts) => {
        seenInstalledVersions.push(opts.installedVersion);
        return {
          agent_id: opts.agentId,
          supported: true,
          status: "up_to_date",
          current_version: opts.installedVersion,
          latest_version: "1.2.3",
          update_available: false,
          can_update: true,
          update_method: "npm",
          update_command: "npm install -g @kilocode/cli@latest",
          checked_at: new Date().toISOString(),
          cached: false,
          error: null,
        };
      },
    });
    const res = await svc.check_updates("kilo", true, fakeCtx());
    assert.equal(res.updates[0]?.status, "up_to_date");
    assert.equal(seenInstalledVersions[0], "1.2.3");
  } finally {
    cacheDb.close();
    stateDb.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Unified install origin matrix (P1-7) & no silent fallback from pnpm/bun/yarn/external npm (P1-8)", async () => {
  const claude = findCatalogAgent(AGENT_CATALOG, "claude")!;
  const codex = findCatalogAgent(AGENT_CATALOG, "codex")!;
  const qwen = findCatalogAgent(AGENT_CATALOG, "qwen")!;
  const pi = findCatalogAgent(AGENT_CATALOG, "pi")!;

  const allAvail = (agent: typeof claude, plat: "macos" | "linux") =>
    agent.install
      .filter((m) => m.platforms.includes(plat))
      .map((m) => ({ id: m.id, command: m.command, available: true }));

  // Matrix 1: Homebrew Node global npm Claude on Apple Silicon -> npm (NOT brew!)
  {
    const prog = "/opt/homebrew/bin/claude";
    const real = "/opt/homebrew/lib/node_modules/@anthropic-ai/claude-code/cli.js";
    assert.equal(detectInstallOrigin("claude", prog, "macos", () => real), "npm");
    const plan = resolveAgentUpdatePlan({
      agent: claude,
      program: prog,
      platform: "macos",
      availableMethods: allAvail(claude, "macos"),
      realpathFn: () => real,
      hasExecutableFn: (n) => n === "npm",
    });
    assert.equal(plan?.method, "npm");
    assert.equal(plan?.command, "npm install -g @anthropic-ai/claude-code@latest");
  }

  // Matrix 2: Homebrew symlink -> Codex.app -> app_bundle in BOTH checkAgentUpdate and resolveAgentUpdatePlan!
  {
    const prog = "/opt/homebrew/bin/codex";
    const real = "/Applications/Codex.app/Contents/Resources/codex";
    const originInfo = resolveInstallOrigin("codex", prog, "macos", () => real);
    assert.equal(originInfo.origin, "app_bundle");
    assert.equal(originInfo.embeddedCodexApp, "codex_app");
    const plan = resolveAgentUpdatePlan({
      agent: codex,
      program: prog,
      platform: "macos",
      availableMethods: allAvail(codex, "macos"),
      realpathFn: () => real,
    });
    assert.equal(plan, null);
    let fetches = 0;
    const info = await checkAgentUpdate({
      agent: codex,
      agentId: "codex",
      installedVersion: "0.178.0",
      program: prog,
      availableMethods: allAvail(codex, "macos"),
      platform: "macos",
      realpathFn: () => real,
      fetchImpl: (async () => {
        fetches += 1;
        return new Response(JSON.stringify({ version: "0.180.0" }), { status: 200 });
      }) as typeof fetch,
    });
    assert.equal(fetches, 0);
    assert.equal(info.supported, false);
    assert.equal(info.can_update, false);
    assert.equal(info.update_managed_by, "codex_app");
  }

  // Matrix 3: Homebrew symlink -> AA managed tools Codex -> managed_npm (NOT brew!)
  {
    const prog = "/opt/homebrew/bin/codex";
    const real = "/Users/me/.agents-anywhere/tools/bin/codex";
    assert.equal(detectInstallOrigin("codex", prog, "macos", () => real), "managed_npm");
    const plan = resolveAgentUpdatePlan({
      agent: codex,
      program: prog,
      platform: "macos",
      availableMethods: allAvail(codex, "macos"),
      externalNpmAvailable: false,
      realpathFn: () => real,
      hasExecutableFn: () => false,
    });
    assert.equal(plan?.method, "npm");
    assert.ok(plan?.managedNpm, "managed_npm must still plan managed update even without external system npm");
  }

  // Matrix 4: Linuxbrew Node global npm Qwen -> npm (NOT brew!)
  {
    const prog = "/home/linuxbrew/.linuxbrew/bin/qwen";
    const real = "/home/linuxbrew/.linuxbrew/lib/node_modules/@qwen-code/qwen-code/cli.js";
    assert.equal(detectInstallOrigin("qwen", prog, "linux", () => real), "npm");
    const plan = resolveAgentUpdatePlan({
      agent: qwen,
      program: prog,
      platform: "linux",
      availableMethods: allAvail(qwen, "linux"),
      realpathFn: () => real,
      hasExecutableFn: (n) => n === "npm",
    });
    assert.equal(plan?.method, "npm");
    assert.equal(plan?.command, "npm install -g @qwen-code/qwen-code@latest");
  }

  // Matrix 5: True Homebrew Cellar formula containing internal node_modules -> brew_formula!
  {
    const prog = "/opt/homebrew/bin/qwen";
    const real = "/opt/homebrew/Cellar/qwen-code/0.1.0/libexec/lib/node_modules/@qwen-code/qwen-code/cli.js";
    assert.equal(detectInstallOrigin("qwen", prog, "macos", () => real), "brew_formula");
    const plan = resolveAgentUpdatePlan({
      agent: qwen,
      program: prog,
      platform: "macos",
      availableMethods: allAvail(qwen, "macos"),
      realpathFn: () => real,
    });
    assert.equal(plan?.method, "brew");
    assert.equal(plan?.command, "brew upgrade qwen-code");
  }

  // Matrix 6: True Homebrew Cask -> brew_cask!
  {
    const prog = "/opt/homebrew/bin/codex";
    const real = "/opt/homebrew/Caskroom/codex/0.177.3/bin/codex";
    assert.equal(detectInstallOrigin("codex", prog, "macos", () => real), "brew_cask");
    const plan = resolveAgentUpdatePlan({
      agent: codex,
      program: prog,
      platform: "macos",
      availableMethods: allAvail(codex, "macos"),
      realpathFn: () => real,
    });
    assert.equal(plan?.method, "brew");
    assert.equal(plan?.command, "brew upgrade --cask codex");
  }

  // Matrix 7: Official native Claude -> native!
  {
    const prog = "/Users/me/.local/bin/claude";
    const real = "/Users/me/.local/share/claude/versions/2.1.318";
    assert.equal(detectInstallOrigin("claude", prog, "macos", () => real), "native");
    const plan = resolveAgentUpdatePlan({
      agent: claude,
      program: prog,
      platform: "macos",
      availableMethods: allAvail(claude, "macos"),
      realpathFn: () => real,
    });
    assert.equal(plan?.method, "native");
    assert.equal(plan?.command, "'/Users/me/.local/bin/claude' update");
  }

  // P1-8: pnpm / bun / yarn missing from PATH must NEVER silently fall back to `npm install -g`
  for (const [manager, prog, real] of [
    ["pnpm", "/Users/me/Library/pnpm/codex", "/Users/me/Library/pnpm/global/5/.pnpm/@openai+codex/node_modules/@openai/codex/bin/codex.js"],
    ["bun", "/Users/me/.bun/bin/codex", "/Users/me/.bun/install/global/node_modules/@openai/codex/bin/codex.js"],
    ["yarn", "/Users/me/.config/yarn/global/node_modules/.bin/codex", "/Users/me/.config/yarn/global/node_modules/@openai/codex/bin/codex.js"],
  ] as const) {
    assert.equal(detectInstallOrigin("codex", prog, "macos", () => real), manager);
    const missingPlan = resolveAgentUpdatePlan({
      agent: codex,
      program: prog,
      platform: "macos",
      availableMethods: allAvail(codex, "macos"), // npm available:true for AA managed fresh install!
      realpathFn: () => real,
      hasExecutableFn: (name) => name === "npm", // system npm exists, but original manager is missing!
    });
    assert.equal(missingPlan, null, `missing ${manager} must NOT silently fall back to npm install -g`);

    const presentCheck = await checkAgentUpdate({
      agent: codex,
      agentId: "codex",
      installedVersion: "0.177.0",
      program: prog,
      availableMethods: allAvail(codex, "macos"),
      platform: "macos",
      realpathFn: () => real,
      hasExecutableFn: () => false,
      fetchImpl: (async () => new Response(JSON.stringify({ version: "0.178.0" }), { status: 200 })) as typeof fetch,
    });
    assert.equal(presentCheck.can_update, false, `checkAgentUpdate must agree can_update=false when ${manager} is missing`);
    assert.equal(presentCheck.update_command, null);
  }

  // P1-8: External npm install when external system npm is unavailable returns null (distinct from AA managed npm!)
  const missingExternalNpmPlan = resolveAgentUpdatePlan({
    agent: codex,
    program: "/Users/me/.nvm/versions/node/v22/bin/codex",
    platform: "macos",
    availableMethods: allAvail(codex, "macos"),
    externalNpmAvailable: false,
    realpathFn: () => "/Users/me/.nvm/versions/node/v22/lib/node_modules/@openai/codex/bin/codex.js",
    hasExecutableFn: () => false,
  });
  assert.equal(missingExternalNpmPlan, null, "external npm install without system npm must return null");

  // P1-8 + P2-8: Sibling bin dir discovery & preserving `--ignore-scripts` for Pi on pnpm/bun/yarn
  const tmpPnpmDir = makeTempDir("aa-sibling-pnpm-");
  try {
    const fakePnpmBin = path.join(tmpPnpmDir, "pnpm");
    const fakePi = path.join(tmpPnpmDir, "pi");
    fs.writeFileSync(fakePnpmBin, "#!/bin/sh\necho pnpm\n", "utf8");
    fs.chmodSync(fakePnpmBin, 0o755);
    fs.writeFileSync(fakePi, "#!/bin/sh\necho pi\n", "utf8");
    fs.chmodSync(fakePi, 0o755);

    const siblingPlan = resolveAgentUpdatePlan({
      agent: pi,
      program: fakePi,
      platform: "macos",
      availableMethods: allAvail(pi, "macos"),
      env: { PATH: "" }, // pnpm is NOT on PATH, ONLY in sibling dir of fakePi!
      realpathFn: () => `${tmpPnpmDir}/global/5/.pnpm/@earendil-works+pi-coding-agent/node_modules/@earendil-works/pi-coding-agent/dist/cli.js`,
    });
    assert.equal(siblingPlan?.method, "npm");
    assert.equal(siblingPlan?.managerPath, fakePnpmBin);
    assert.equal(siblingPlan?.managerBinDir, tmpPnpmDir);
    assert.equal(
      siblingPlan?.command,
      `'${fakePnpmBin}' add -g --ignore-scripts @earendil-works/pi-coding-agent@latest`,
    );
  } finally {
    fs.rmSync(tmpPnpmDir, { recursive: true, force: true });
  }

  assert.equal(
    buildExternalNodeManagerUpgradeCommand("bun", "@earendil-works/pi-coding-agent@latest", "macos", ["--ignore-scripts"]),
    "bun install -g --ignore-scripts @earendil-works/pi-coding-agent@latest",
  );
  assert.equal(
    buildExternalNodeManagerUpgradeCommand("yarn", "@earendil-works/pi-coding-agent@latest", "macos", ["--ignore-scripts"]),
    "yarn global add --ignore-scripts @earendil-works/pi-coding-agent@latest",
  );
});

test("AgentsService.update reports honest post-update outcomes and real restartAgent status (P1-9)", async () => {
  // v3 backward compatibility: legacy UpdateAgentResponse payloads omitting optional outcome/installed/restart_error must decode cleanly
  const legacyDecoded = UpdateAgentResponseSchema.parse({
    agent_id: "codex",
    method: "npm",
    state: "succeeded",
    exit_code: 0,
    error: null,
    output: "updated",
    previous_version: "0.177.3",
    version: "0.178.0",
    restarted: true,
  });
  assert.equal(legacyDecoded.outcome, undefined);
  assert.equal(legacyDecoded.installed, undefined);
  assert.equal(legacyDecoded.restart_error, undefined);

  // Unit tests for classifyPostUpdateOutcome
  assert.equal(
    classifyPostUpdateOutcome({
      agentId: "codex",
      agentName: "Codex",
      commandSucceeded: true,
      commandError: null,
      installed: true,
      binaryCorrupted: false,
      corruptedError: null,
      previousVersion: "0.177.3",
      postVersion: "0.178.0",
      knownLatestVersion: "0.178.0",
    }).outcome,
    "updated",
  );
  assert.equal(
    classifyPostUpdateOutcome({
      agentId: "codex",
      agentName: "Codex",
      commandSucceeded: true,
      commandError: null,
      installed: true,
      binaryCorrupted: false,
      corruptedError: null,
      previousVersion: "0.178.0",
      postVersion: "0.178.0",
      knownLatestVersion: "0.178.0",
    }).outcome,
    "up_to_date",
  );

  const dir = makeTempDir("aa-p1-9-outcomes-");
  const stateDb = new StateDb(dir);
  const cacheDb = new CacheDb(dir);

  let postInstalled = true;
  let postVersion: string | null = "codex-cli 0.177.3";
  let preVersion: string | null = "codex-cli 0.177.3";
  let restartStatus: "running" | "error" = "running";
  let restartLastError: string | null = null;
  let restartCalls = 0;

  const makeEntry = (installed: boolean, version: string | null): AgentScanEntry => ({
    agent_id: "codex",
    name: "Codex",
    kind: "builtin",
    protocol: "aap",
    installed,
    program: installed ? "/usr/local/lib/node_modules/@openai/codex/bin/codex.js" : null,
    missing: null,
    version,
    website: "https://learn.chatgpt.com/docs/codex/cli",
    login: ["login"],
    install_methods: [{ id: "npm", command: "npm install -g @openai/codex", needs: "npm", available: true }],
    external_npm_available: true,
  });

  const fakeHub = {
    noteActivity() {},
    isKnownAgent: (id: string) => id === "codex",
    lastScanEntries: () => [makeEntry(true, preVersion)],
    scan: async () => [makeEntry(postInstalled, postVersion)],
    runtimeInfo: () => ({
      agent_id: "codex",
      name: "Codex",
      kind: "builtin" as const,
      protocol: "aap" as const,
      enabled: true,
      status: "running" as const,
      sleeping: false,
      restart_required: false,
      last_error: null,
      protocol_version: 1,
      started_at: new Date().toISOString(),
      session_count: 0,
    }),
    ...installLifecycle,
    dropRuntime: async () => {},
    restartAgent: async () => {
      restartCalls += 1;
      return {
        ...fakeHub.runtimeInfo("codex"),
        status: restartStatus,
        last_error: restartLastError,
      };
    },
    notifyAgentChanged: () => {},
  } as unknown as MultiAgentAapHub;

  const svc = new AgentsService({
    hub: fakeHub,
    stateDb,
    cacheDb,
    catalog: AGENT_CATALOG,
    platform: "macos",
    installRunner: async () => ({ exitCode: 0, output: "done" }),
  });

  const seedKnownLatest = (latest: string, fingerprint?: string) => {
    const now = new Date().toISOString();
    const program = "/usr/local/lib/node_modules/@openai/codex/bin/codex.js";
    const fp =
      fingerprint ??
      buildAgentUpdateSourceFingerprint(preVersion, program, "macos", "npm");
    cacheDb.setAgentUpdate(
      "codex",
      {
        agent_id: "codex",
        supported: true,
        status: "update_available",
        current_version: "0.177.3",
        latest_version: latest,
        update_available: true,
        can_update: true,
        update_method: "npm",
        update_command: "npm install -g @openai/codex@latest",
        checked_at: now,
        cached: false,
        error: null,
      },
      fp,
      now,
    );
  };

  try {
    // 1. Version unchanged AND strictly below known latest -> failed / outcome:"unchanged"
    seedKnownLatest("0.178.0");
    postInstalled = true;
    preVersion = "codex-cli 0.177.3";
    postVersion = "codex-cli 0.177.3";
    const unchangedRes = await svc.update("codex", fakeCtx());
    assert.equal(unchangedRes.state, "failed");
    assert.equal(unchangedRes.outcome, "unchanged");
    assert.equal(unchangedRes.installed, true);
    assert.match(unchangedRes.error ?? "", /remained at 0\.177\.3.*0\.178\.0/i);

    // 2. Binary disappeared after exit 0 -> failed / installed:false / restarted:false
    seedKnownLatest("0.178.0");
    postInstalled = false;
    postVersion = null;
    restartCalls = 0;
    const missingRes = await svc.update("codex", fakeCtx());
    assert.equal(missingRes.state, "failed");
    assert.equal(missingRes.outcome, "failed");
    assert.equal(missingRes.installed, false);
    assert.equal(missingRes.restarted, false);
    assert.equal(restartCalls, 0);
    assert.match(missingRes.error ?? "", /not found after the update/i);

    // 3. Binary exists, version unreadable -> succeeded / outcome:"unverified" (NOT failed, NOT faking latest)
    seedKnownLatest("0.178.0");
    postInstalled = true;
    postVersion = null;
    restartStatus = "running";
    restartLastError = null;
    const unverifiedRes = await svc.update("codex", fakeCtx());
    assert.equal(unverifiedRes.state, "succeeded");
    assert.equal(unverifiedRes.outcome, "unverified");
    assert.equal(unverifiedRes.installed, true);
    assert.equal(unverifiedRes.version, null);
    assert.equal(unverifiedRes.error, null);

    // 4. Version updated + restartAgent returns status:"error" -> succeeded / outcome:"updated" / restarted:false + restart_error
    seedKnownLatest("0.178.0");
    postInstalled = true;
    postVersion = "codex-cli 0.178.0";
    restartStatus = "error";
    restartLastError = "failed to spawn updated binary";
    const restartFailedRes = await svc.update("codex", fakeCtx());
    assert.equal(restartFailedRes.state, "succeeded");
    assert.equal(restartFailedRes.outcome, "updated");
    assert.equal(restartFailedRes.installed, true);
    assert.equal(restartFailedRes.restarted, false);
    assert.equal(restartFailedRes.restart_error, "failed to spawn updated binary");

    // 5. Version updated + restartAgent returns status:"running" -> restarted:true, restart_error:null
    seedKnownLatest("0.178.0");
    restartStatus = "running";
    restartLastError = null;
    const okRes = await svc.update("codex", fakeCtx());
    assert.equal(okRes.state, "succeeded");
    assert.equal(okRes.outcome, "updated");
    assert.equal(okRes.restarted, true);
    assert.equal(okRes.restart_error, null);
  } finally {
    cacheDb.close();
    stateDb.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Antigravity refuses custom shebang wrapper scripts, rolls back failed swaps atomically, and restarts stopped runtime on I/O throw (P1-10)", async () => {
  const agy = findCatalogAgent(AGENT_CATALOG, "antigravity")!;
  const tmpDir = makeTempDir("aa-p1-10-agy-");
  const makeMacho = (label: string) => Buffer.concat([Buffer.from([0xcf, 0xfa, 0xed, 0xfe]), Buffer.from(label, "utf8")]);
  const makeElf = (label: string) => Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.from(label, "utf8")]);

  assert.equal(inspectNativeBinaryHeader(Buffer.from("#!/bin/sh\nexec real-agy\n"), "macos").ok, false);
  assert.equal(inspectNativeBinaryHeader(Buffer.from("<html>404</html>"), "macos").ok, false);
  assert.equal(inspectNativeBinaryHeader(makeMacho("ok"), "macos").ok, true);
  assert.equal(inspectNativeBinaryHeader(makeElf("ok"), "linux").ok, true);

  try {
    // 1. Custom shebang wrapper script is refused by BOTH resolveAgentUpdatePlan and runAgentUpdatePlan
    const wrapperPath = path.join(tmpDir, "agy-wrapper");
    const wrapperContent = "#!/bin/sh\nexec /opt/custom/agy \"$@\"\n";
    fs.writeFileSync(wrapperPath, wrapperContent, "utf8");
    fs.chmodSync(wrapperPath, 0o755);

    const refusedPlan = resolveAgentUpdatePlan({
      agent: agy,
      program: wrapperPath,
      platform: "macos",
      availableMethods: [{ id: "script", command: "curl -fsSL https://antigravity.google/cli/install.sh | bash", available: true }],
      realpathFn: () => wrapperPath,
    });
    assert.equal(refusedPlan, null, "custom shebang wrapper script must NOT produce an overwrite plan");

    const directRefusal = await runAgentUpdatePlan(
      {
        method: "script",
        command: "curl ...",
        stagedBinary: { targetPath: wrapperPath, binaryName: "agy", buildCommand: (d) => `install -d '${d}'` },
      },
      {
        platform: "macos",
        timeoutMs: 5_000,
        runner: async () => {
          throw new Error("runner must not even execute for wrapper script");
        },
      },
    );
    assert.notEqual(directRefusal.exitCode, 0);
    assert.match(directRefusal.error ?? "", /non-binary|wrapper|#!/i);
    assert.equal(fs.readFileSync(wrapperPath, "utf8"), wrapperContent, "wrapper script must remain untouched");

    // 2. Failed swap (post-swap verification failure AND rename failure) atomically restores backup on POSIX
    const binDir = path.join(tmpDir, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    const targetPath = path.join(binDir, "agy");
    const oldBytes = makeMacho("original-agy-1.5.0");
    fs.writeFileSync(targetPath, oldBytes);

    const validPlan = resolveAgentUpdatePlan({
      agent: agy,
      program: targetPath,
      platform: "macos",
      availableMethods: [{ id: "script", command: "curl -fsSL https://antigravity.google/cli/install.sh | bash", available: true }],
      realpathFn: () => targetPath,
    });
    assert.ok(validPlan?.stagedBinary);

    // 2a. Post-swap verification fails -> backup restored atomically
    let verifyCalls = 0;
    const rollbackRes = await runAgentUpdatePlan(validPlan, {
      platform: "macos",
      timeoutMs: 5_000,
      verifyStagedBinary: async () => {
        verifyCalls += 1;
        // Pass pre-swap check, fail post-swap check to prove backup rollback restores original bytes!
        return verifyCalls === 1 ? { ok: true } : { ok: false, reason: "simulated post-swap failure" };
      },
      runner: async (cmd) => {
        const m = /-d\s+'([^']+)'/u.exec(cmd);
        assert.ok(m?.[1]);
        fs.writeFileSync(path.join(m[1], "agy"), makeMacho("broken-agy-1.6.0"));
        return { exitCode: 0, output: "downloaded" };
      },
    });
    assert.equal(rollbackRes.exitCode, 1);
    assert.match(rollbackRes.error ?? "", /post-swap/i);
    assert.ok(fs.readFileSync(targetPath).equals(oldBytes), "original binary must be restored on post-swap failure");
    assert.deepEqual(fs.readdirSync(binDir), ["agy"], "no leftover backup or staging dirs after rollback");

    // 2b. Staged installer emits HTML instead of binary -> rejected before swap
    const htmlRes = await runAgentUpdatePlan(validPlan, {
      platform: "macos",
      timeoutMs: 5_000,
      verifyStagedBinary: async () => ({ ok: true }),
      runner: async (cmd) => {
        const m = /-d\s+'([^']+)'/u.exec(cmd);
        assert.ok(m?.[1]);
        fs.writeFileSync(path.join(m[1], "agy"), "<!doctype html>502 Bad Gateway");
        return { exitCode: 0, output: "html" };
      },
    });
    assert.equal(htmlRes.exitCode, 1);
    assert.match(htmlRes.error ?? "", /not a valid macOS Mach-O/i);
    assert.ok(fs.readFileSync(targetPath).equals(oldBytes));

    // 3. I/O throw during update after dropping running Antigravity runtime STILL restarts it in finally
    const svcDir = makeTempDir("aa-p1-10-svc-");
    const stateDb = new StateDb(svcDir);
    const cacheDb = new CacheDb(svcDir);
    let dropCalls = 0;
    let restartCalls = 0;
    const agyEntry: AgentScanEntry = {
      agent_id: "antigravity",
      name: "Antigravity",
      kind: "builtin",
      protocol: "acp",
      installed: true,
      program: targetPath,
      missing: null,
      version: "1.5.0",
      website: "https://antigravity.google",
      login: ["login"],
      install_methods: [{ id: "script", command: "curl -fsSL https://antigravity.google/cli/install.sh | bash", needs: "curl", available: true }],
    };
    const fakeHub = {
      noteActivity() {},
      isKnownAgent: (id: string) => id === "antigravity",
      lastScanEntries: () => [agyEntry],
      scan: async () => [agyEntry],
      runtimeInfo: () => ({
        agent_id: "antigravity",
        name: "Antigravity",
        kind: "builtin" as const,
        protocol: "acp" as const,
        enabled: true,
        status: "running" as const,
        sleeping: false,
        restart_required: false,
        last_error: null,
        protocol_version: 2,
        started_at: new Date().toISOString(),
        session_count: 0,
      }),
      ...installLifecycle,
      dropRuntime: async () => {
        dropCalls += 1;
      },
      restartAgent: async () => {
        restartCalls += 1;
        return fakeHub.runtimeInfo("antigravity");
      },
      notifyAgentChanged: () => {},
    } as unknown as MultiAgentAapHub;
    const svc = new AgentsService({
      hub: fakeHub,
      stateDb,
      cacheDb,
      catalog: AGENT_CATALOG,
      platform: "macos",
      installRunner: async () => {
        throw new Error("EACCES: simulated I/O error during staged update");
      },
    });
    try {
      await assert.rejects(() => svc.update("antigravity", fakeCtx()), /EACCES/);
      assert.equal(dropCalls, 1, "running Antigravity must be stopped before staged binary swap");
      assert.equal(restartCalls, 1, "previously running Antigravity MUST be restarted in finally even on I/O throw");
    } finally {
      cacheDb.close();
      stateDb.close();
      fs.rmSync(svcDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("AgentsService inflightUpdates isolates fingerprints, defaultInstallRunner SIGKILL-escalates, and safeReadFileHeadBytes is bounded (P2-8)", { timeout: 15_000 }, async () => {
  // 1. safeReadFileHeadBytes reads at most 2048 bytes even on a larger file
  const tmpDir = makeTempDir("aa-p2-8-");
  const bigFile = path.join(tmpDir, "big.bin");
  fs.writeFileSync(bigFile, Buffer.alloc(64 * 1024, 0x41));
  try {
    const head = safeReadFileHeadBytes(bigFile, 2048);
    assert.equal(head.length, 2048);

    // 2. inflightUpdates keys by fingerprint: switching Codex npm -> Codex.app mid-check runs a fresh check
    //    and prevents the stale npm check from overwriting cacheDb!
    const stateDb = new StateDb(tmpDir);
    const cacheDb = new CacheDb(tmpDir);
    let currentProgram = "/opt/homebrew/lib/node_modules/@openai/codex/bin/codex.js";
    let currentVersion = "0.177.0";
    let npmCheckStarted!: () => void;
    const npmCheckStartedP = new Promise<void>((r) => {
      npmCheckStarted = r;
    });
    let releaseNpmCheck!: () => void;
    const npmCheckGate = new Promise<void>((r) => {
      releaseNpmCheck = r;
    });
    const fakeHub = {
      noteActivity() {},
      isKnownAgent: (id: string) => id === "codex",
      lastScanEntries: (): AgentScanEntry[] => [
        {
          agent_id: "codex",
          name: "Codex",
          kind: "builtin",
          protocol: "aap",
          installed: true,
          program: currentProgram,
          missing: null,
          version: currentVersion,
          website: "https://learn.chatgpt.com/docs/codex/cli",
          login: ["login"],
          install_methods: [{ id: "npm", command: "npm install -g @openai/codex", needs: "npm", available: true }],
        },
      ],
      scan: async () => fakeHub.lastScanEntries(),
    } as unknown as MultiAgentAapHub;
    let checkerCalls = 0;
    const svc = new AgentsService({
      hub: fakeHub,
      stateDb,
      cacheDb,
      catalog: AGENT_CATALOG,
      platform: "macos",
      updateChecker: async (opts) => {
        checkerCalls += 1;
        if (opts.program?.includes("node_modules")) {
          npmCheckStarted();
          await npmCheckGate;
          return {
            agent_id: "codex",
            supported: true,
            status: "update_available",
            current_version: "0.177.0",
            latest_version: "0.179.0",
            update_available: true,
            can_update: true,
            update_method: "npm",
            update_command: "npm install -g @openai/codex@latest",
            checked_at: new Date().toISOString(),
            cached: false,
            error: null,
          };
        }
        return {
          agent_id: "codex",
          supported: false,
          status: "unsupported",
          current_version: "0.178.0",
          latest_version: null,
          update_available: false,
          can_update: false,
          update_method: null,
          update_command: null,
          update_managed_by: "codex_app",
          checked_at: new Date().toISOString(),
          cached: false,
          error: null,
        };
      },
    });
    try {
      const check1 = svc.check_updates("codex", false, fakeCtx());
      await npmCheckStartedP;

      // Switch Codex to Codex.app while check1 is still in flight
      currentProgram = "/Applications/Codex.app/Contents/Resources/codex";
      currentVersion = "0.178.0";
      const check2 = await svc.check_updates("codex", false, fakeCtx());
      assert.equal(checkerCalls, 2, "changed fingerprint must NOT coalesce onto stale in-flight npm check");
      assert.equal(check2.updates[0]?.update_managed_by, "codex_app");

      // Now finish stale check1 -> must NOT overwrite cacheDb's Codex.app result!
      releaseNpmCheck();
      await check1;
      const cached = cacheDb.getAgentUpdate<{ update_managed_by?: string }>("codex");
      assert.equal(cached?.data.update_managed_by, "codex_app", "stale npm check must NOT overwrite newer Codex.app cache entry");
    } finally {
      cacheDb.close();
      stateDb.close();
    }

    // 3. defaultInstallRunner timeout kills a SIGTERM-ignoring process via 2s SIGKILL escalation (POSIX)
    if (process.platform !== "win32") {
      const pidFile = path.join(tmpDir, "trap.pid");
      const trapScript = path.join(tmpDir, "trap-sigterm.mjs");
      fs.writeFileSync(
        trapScript,
        [
          "import { writeFileSync } from 'node:fs';",
          "process.on('SIGTERM', () => {});",
          `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
          "setInterval(() => {}, 10000);",
        ].join("\n"),
        "utf8",
      );
      // Trailing `; true` forces `sh` (both macOS bash and Linux dash) to fork node as a grandchild
      // so `sh` itself exits on SIGTERM while the grandchild ignores SIGTERM, proving -pgid SIGKILL escalation!
      const cmd = `'${process.execPath.replace(/'/gu, "'\\''")}' '${trapScript.replace(/'/gu, "'\\''")}'; true`;
      const ac = new AbortController();
      const runPromise = defaultInstallRunner(cmd, { timeoutMs: 30_000, signal: ac.signal });
      const startDeadline = Date.now() + 3_000;
      let childPid: number | undefined;
      while (Date.now() < startDeadline) {
        if (fs.existsSync(pidFile)) {
          const parsed = Number(fs.readFileSync(pidFile, "utf8").trim());
          if (Number.isInteger(parsed) && parsed > 0) {
            childPid = parsed;
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.ok(childPid, "child must write its pid");
      ac.abort();
      const res = await runPromise;
      assert.equal(res.error, "install cancelled");

      // Wait up to 4s for the 2s SIGKILL escalation timer to actually terminate the SIGTERM-ignoring process!
      const killDeadline = Date.now() + 4_500;
      let dead = false;
      while (Date.now() < killDeadline) {
        try {
          process.kill(childPid, 0);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ESRCH") {
            dead = true;
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      if (!dead) {
        try {
          process.kill(childPid, "SIGKILL");
        } catch {
          // ignore
        }
      }
      assert.equal(dead, true, "defaultInstallRunner 2s SIGKILL escalation timer must kill SIGTERM-ignoring child");
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Round-2 P1-2: external package manager preserves exact binary path and prepends its bin dir ahead of earlier nvm PATH", async () => {
  const tmpDir = fs.realpathSync(makeTempDir("aa-r2-p1-2-"));
  try {
    // 1. prependPathDirsEnv moves target dirs to the front and deduplicates (POSIX & Windows)
    const posixPrepended = prependPathDirsEnv(
      { PATH: "/Users/me/.nvm/versions/node/v22/bin:/opt/homebrew/bin:/usr/bin" },
      ["/opt/homebrew/bin", "/custom/bin"],
      "darwin",
    );
    assert.equal(
      posixPrepended.PATH,
      "/opt/homebrew/bin:/custom/bin:/Users/me/.nvm/versions/node/v22/bin:/usr/bin",
    );

    const winPrepended = prependPathDirsEnv(
      { Path: "C:\\nvm4w\\nodejs;C:\\Program Files\\nodejs;C:\\Windows\\System32" },
      ["c:\\program files\\nodejs", "D:\\custom\\bin"],
      "win32",
    );
    assert.equal(
      winPrepended.Path,
      "c:\\program files\\nodejs;D:\\custom\\bin;C:\\nvm4w\\nodejs;C:\\Windows\\System32",
    );

    // 2. Windows PowerShell quoting for resolved `.cmd` / `.exe` paths with spaces and apostrophes
    assert.equal(
      buildExternalNodeManagerUpgradeCommand(
        "npm",
        "@anthropic-ai/claude-code@latest",
        "windows",
        [],
        "C:\\Program Files\\nodejs\\npm.cmd",
      ),
      "& 'C:\\Program Files\\nodejs\\npm.cmd' install -g '@anthropic-ai/claude-code@latest'",
    );
    assert.equal(
      buildExternalNodeManagerUpgradeCommand(
        "npm",
        "@anthropic-ai/claude-code@latest",
        "windows",
        [],
        "C:\\Users\\O'Neil\\nodejs\\npm.cmd",
      ),
      "& 'C:\\Users\\O''Neil\\nodejs\\npm.cmd' install -g '@anthropic-ai/claude-code@latest'",
    );
    assert.equal(
      buildExternalNodeManagerUpgradeCommand(
        "bun",
        "@openai/codex@latest",
        "windows",
        [],
        "C:\\Users\\dev\\.bun\\bin\\bun.exe",
      ),
      "& 'C:\\Users\\dev\\.bun\\bin\\bun.exe' install -g '@openai/codex@latest'",
    );

    // Windows resolveAgentUpdatePlan preserves exact sibling `.cmd` binary & managerBinDir over earlier PATH npm.cmd
    const winNvmDir = path.join(tmpDir, "win-nvm");
    const winCustomDir = path.join(tmpDir, "win-custom");
    fs.mkdirSync(winNvmDir, { recursive: true });
    fs.mkdirSync(winCustomDir, { recursive: true });
    const winNvmNpm = path.join(winNvmDir, "npm.cmd");
    const winCustomNpm = path.join(winCustomDir, "npm.cmd");
    const winCustomClaude = path.join(winCustomDir, "claude.cmd");
    fs.writeFileSync(winNvmNpm, "@echo off\r\necho nvm\r\n", "utf8");
    fs.writeFileSync(winCustomNpm, "@echo off\r\necho custom\r\n", "utf8");
    fs.writeFileSync(winCustomClaude, "@echo off\r\nnode node_modules\\@anthropic-ai\\claude-code\\cli.js\r\n", "utf8");
    const claude = findCatalogAgent(AGENT_CATALOG, "claude")!;
    const winSiblingPlan = resolveAgentUpdatePlan({
      agent: claude,
      program: winCustomClaude,
      platform: "windows",
      availableMethods: [{ id: "npm", command: "npm install -g @anthropic-ai/claude-code", available: true }],
      env: { PATH: `${winNvmDir};${winCustomDir}`, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
      realpathFn: (p) => p,
      readTextFn: () => "node_modules",
    });
    assert.equal(winSiblingPlan?.method, "npm");
    assert.equal(winSiblingPlan?.managerPath, winCustomNpm);
    assert.equal(winSiblingPlan?.managerBinDir, winCustomDir);
    assert.equal(
      winSiblingPlan?.command,
      `& '${winCustomNpm.replace(/'/gu, "''")}' install -g '@anthropic-ai/claude-code@latest'`,
    );

    // 3. Reproduce Homebrew Node Claude + nvm earlier in PATH on POSIX:
    //    `/opt/homebrew/bin/npm` MUST be selected, quoted, and executed with `/opt/homebrew/bin`
    //    prepended ahead of nvm in PATH so Homebrew's node/npm runs instead of nvm's!
    if (process.platform !== "win32") {
      const nvmBinDir = path.join(tmpDir, ".nvm", "versions", "node", "v22.14.0", "bin");
      const brewRoot = path.join(tmpDir, "opt", "homebrew");
      const brewBinDir = path.join(brewRoot, "bin");
      const brewClaudeJs = path.join(brewRoot, "lib", "node_modules", "@anthropic-ai", "claude-code", "cli.js");
      fs.mkdirSync(nvmBinDir, { recursive: true });
      fs.mkdirSync(brewBinDir, { recursive: true });
      fs.mkdirSync(path.dirname(brewClaudeJs), { recursive: true });

      const markerLog = path.join(tmpDir, "invoked.log");
      const nvmNpm = path.join(nvmBinDir, "npm");
      const nvmNode = path.join(nvmBinDir, "node");
      const brewNpm = path.join(brewBinDir, "npm");
      const brewNode = path.join(brewBinDir, "node");
      const brewClaude = path.join(brewBinDir, "claude");

      fs.writeFileSync(nvmNode, "#!/bin/sh\necho nvm-node\n", "utf8");
      fs.writeFileSync(brewNode, "#!/bin/sh\necho brew-node\n", "utf8");
      fs.writeFileSync(
        nvmNpm,
        `#!/bin/sh\necho "WRONG_NVM_NPM node=$(command -v node)" >> '${markerLog}'\nexit 1\n`,
        "utf8",
      );
      fs.writeFileSync(
        brewNpm,
        `#!/bin/sh\necho "BREW_NPM node=$(command -v node) args=$*" >> '${markerLog}'\nexit 0\n`,
        "utf8",
      );
      fs.writeFileSync(brewClaudeJs, "#!/usr/bin/env node\nconsole.log('2.1.350 (Claude Code)');\n", "utf8");
      for (const f of [nvmNode, brewNode, nvmNpm, brewNpm, brewClaudeJs]) {
        fs.chmodSync(f, 0o755);
      }
      fs.symlinkSync(brewClaudeJs, brewClaude);

      const envWithNvmFirst: NodeJS.ProcessEnv = {
        PATH: `${nvmBinDir}:${brewBinDir}:/usr/bin:/bin`,
      };

      const plan = resolveAgentUpdatePlan({
        agent: claude,
        program: brewClaude,
        platform: "macos",
        availableMethods: [{ id: "npm", command: "npm install -g @anthropic-ai/claude-code", available: true }],
        env: envWithNvmFirst,
      });
      assert.equal(plan?.method, "npm");
      assert.equal(plan?.managerPath, brewNpm);
      assert.equal(plan?.managerBinDir, brewBinDir);
      assert.equal(plan?.command, `'${brewNpm}' install -g @anthropic-ai/claude-code@latest`);

      // End-to-end through AgentsService.update() executing real shell command via defaultInstallRunner
      const stateDir = path.join(tmpDir, "state");
      fs.mkdirSync(stateDir, { recursive: true });
      const stateDb = new StateDb(stateDir);
      const cacheDb = new CacheDb(stateDir);
      let currentVer = "2.1.340 (Claude Code)";
      let capturedCmd = "";
      let capturedPath = "";
      try {
        const makeClaudeEntry = (ver: string): AgentScanEntry => ({
          agent_id: "claude",
          name: "Claude Code",
          kind: "builtin",
          protocol: "aap",
          installed: true,
          program: brewClaude,
          missing: null,
          version: ver,
          website: "https://docs.anthropic.com/en/docs/claude-code",
          login: null,
          install_methods: [{ id: "npm", command: "npm install -g @anthropic-ai/claude-code", needs: "npm", available: true }],
          external_npm_available: true,
        });
        const fakeHub = {
          noteActivity() {},
          isKnownAgent: (id: string) => id === "claude",
          lastScanEntries: () => [makeClaudeEntry(currentVer)],
          scan: async () => [makeClaudeEntry(currentVer)],
          runtimeInfo: () => ({
            agent_id: "claude",
            name: "Claude Code",
            kind: "builtin" as const,
            protocol: "aap" as const,
            enabled: false,
            status: "disabled" as const,
            sleeping: false,
            restart_required: false,
            last_error: null,
            protocol_version: 1,
            started_at: null,
            session_count: 0,
          }),
          ...installLifecycle,
          dropRuntime: async () => {},
          restartAgent: async () => fakeHub.runtimeInfo("claude"),
          notifyAgentChanged: () => {},
        } as unknown as MultiAgentAapHub;

        const svc = new AgentsService({
          hub: fakeHub,
          stateDb,
          cacheDb,
          catalog: AGENT_CATALOG,
          platform: "macos",
          env: envWithNvmFirst,
          installRunner: async (cmd, opts) => {
            capturedCmd = cmd;
            capturedPath = opts.env?.PATH ?? "";
            const runRes = await defaultInstallRunner(cmd, opts);
            if (runRes.exitCode === 0) currentVer = "2.1.350 (Claude Code)";
            return runRes;
          },
        });

        const upd = await svc.update("claude", fakeCtx());
        assert.equal(upd.state, "succeeded");
        assert.equal(upd.outcome, "updated");
        assert.equal(capturedCmd, `'${brewNpm}' install -g @anthropic-ai/claude-code@latest`);
        const pathEntries = capturedPath.split(":");
        assert.equal(pathEntries[0], brewBinDir, `expected brewBinDir first in PATH, got: ${capturedPath}`);
        assert.ok(
          pathEntries.indexOf(brewBinDir) < pathEntries.indexOf(nvmBinDir),
          "brewBinDir must precede nvmBinDir in PATH",
        );
        const invoked = fs.readFileSync(markerLog, "utf8").trim();
        assert.match(invoked, /^BREW_NPM /, `expected Homebrew npm to execute, got: ${invoked}`);
        assert.ok(invoked.includes(`node=${brewNode}`), `expected Homebrew node to resolve on PATH, got: ${invoked}`);
        assert.ok(!invoked.includes("WRONG_NVM_NPM"), "nvm npm must NEVER execute");
      } finally {
        cacheDb.close();
        stateDb.close();
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Round-2 P1-4: classifyPostUpdateOutcome handles unchanged-unknown-latest, downgrade, partial upgrade, and stale-fingerprint cache", async () => {
  const base = {
    agentId: "codex",
    agentName: "Codex",
    commandSucceeded: true,
    commandError: null,
    installed: true,
    binaryCorrupted: false,
    corruptedError: null,
  };

  // 1. 1.0.0 -> 1.0.0 with unknown latest -> unverified (NOT up_to_date!)
  const unchangedUnknown = classifyPostUpdateOutcome({
    ...base,
    previousVersion: "1.0.0",
    postVersion: "1.0.0",
    knownLatestVersion: null,
  });
  assert.equal(unchangedUnknown.state, "succeeded");
  assert.equal(unchangedUnknown.outcome, "unverified");
  assert.equal(unchangedUnknown.error, null);

  // 2. 2.0.0 -> 1.0.0 with unknown latest (or any confirmed SemVer downgrade) -> failed!
  for (const knownLatest of [null, "1.0.0", "3.0.0"] as const) {
    const downgraded = classifyPostUpdateOutcome({
      ...base,
      previousVersion: "2.0.0",
      postVersion: "1.0.0",
      knownLatestVersion: knownLatest,
    });
    assert.equal(downgraded.state, "failed");
    assert.equal(downgraded.outcome, "failed");
    assert.match(downgraded.error ?? "", /downgraded from 2\.0\.0 to 1\.0\.0/i);
  }

  // 3. 1.0.0 -> 2.0.0 with knownLatest=3.0.0 -> updated (Connector reports succeeded/updated)
  const partialUpgrade = classifyPostUpdateOutcome({
    ...base,
    previousVersion: "1.0.0",
    postVersion: "2.0.0",
    knownLatestVersion: "3.0.0",
  });
  assert.equal(partialUpgrade.state, "succeeded");
  assert.equal(partialUpgrade.outcome, "updated");
  assert.equal(partialUpgrade.error, null);

  // 4. Stale-fingerprint cached knownLatestVersion is IGNORED during AgentsService.update()
  const dir = makeTempDir("aa-r2-p1-4-");
  const stateDb = new StateDb(dir);
  const cacheDb = new CacheDb(dir);
  try {
    const prog = "/usr/local/lib/node_modules/@openai/codex/bin/codex.js";
    const entry: AgentScanEntry = {
      agent_id: "codex",
      name: "Codex",
      kind: "builtin",
      protocol: "aap",
      installed: true,
      program: prog,
      missing: null,
      version: "1.0.0",
      website: "https://learn.chatgpt.com/docs/codex/cli",
      login: ["login"],
      install_methods: [{ id: "npm", command: "npm install -g @openai/codex", needs: "npm", available: true }],
      external_npm_available: true,
    };
    const fakeHub = {
      noteActivity() {},
      isKnownAgent: (id: string) => id === "codex",
      lastScanEntries: () => [entry],
      scan: async () => [entry],
      runtimeInfo: () => ({
        agent_id: "codex",
        name: "Codex",
        kind: "builtin" as const,
        protocol: "aap" as const,
        enabled: false,
        status: "disabled" as const,
        sleeping: false,
        restart_required: false,
        last_error: null,
        protocol_version: 1,
        started_at: null,
        session_count: 0,
      }),
      ...installLifecycle,
      dropRuntime: async () => {},
      restartAgent: async () => fakeHub.runtimeInfo("codex"),
      notifyAgentChanged: () => {},
    } as unknown as MultiAgentAapHub;

    const svc = new AgentsService({
      hub: fakeHub,
      stateDb,
      cacheDb,
      catalog: AGENT_CATALOG,
      platform: "macos",
      installRunner: async () => ({ exitCode: 0, output: "done" }),
    });

    // Seed cache with a STALE fingerprint (different install path / old version) claiming latest=3.0.0
    const nowIso = new Date().toISOString();
    cacheDb.setAgentUpdate(
      "codex",
      {
        agent_id: "codex",
        supported: true,
        status: "update_available",
        current_version: "0.9.0",
        latest_version: "3.0.0",
        update_available: true,
        can_update: true,
        update_method: "npm",
        update_command: "npm install -g @openai/codex@latest",
        checked_at: nowIso,
        cached: false,
        error: null,
      },
      buildAgentUpdateSourceFingerprint("0.9.0", "/old/path/codex", "macos", "npm"),
      nowIso,
    );

    const staleRes = await svc.update("codex", fakeCtx());
    assert.equal(staleRes.state, "succeeded");
    assert.equal(
      staleRes.outcome,
      "unverified",
      "stale-fingerprint cached knownLatestVersion must be ignored (returning unverified, not unchanged)",
    );

    // Now seed with the MATCHING fingerprint -> knownLatestVersion=3.0.0 IS honored -> failed / unchanged!
    cacheDb.setAgentUpdate(
      "codex",
      {
        agent_id: "codex",
        supported: true,
        status: "update_available",
        current_version: "1.0.0",
        latest_version: "3.0.0",
        update_available: true,
        can_update: true,
        update_method: "npm",
        update_command: "npm install -g @openai/codex@latest",
        checked_at: nowIso,
        cached: false,
        error: null,
      },
      buildAgentUpdateSourceFingerprint("1.0.0", prog, "macos", "npm"),
      nowIso,
    );
    const matchingRes = await svc.update("codex", fakeCtx());
    assert.equal(matchingRes.state, "failed");
    assert.equal(matchingRes.outcome, "unchanged");
  } finally {
    cacheDb.close();
    stateDb.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
