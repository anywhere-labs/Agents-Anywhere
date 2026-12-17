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
  buildCodexDaemonStopCommand,
  checkAgentUpdate,
  compareAgentVersions,
  detectCodexExternalManagerFromOutput,
  detectInstallOrigin,
  extractAgentSemver,
  isWindowsFileLockOutput,
  parseGitHubAtomLatestSemver,
  prepareInstallCommandForPlatform,
  resolveAgentUpdatePlan,
  runAgentUpdatePlan,
  wrapWindowsPowerShellCommand,
} from "../src/runtime/agents/agent-updater.js";
import type { CcSwitchStore } from "../src/runtime/agents/cc-switch.js";
import type { MultiAgentAapHub } from "../src/runtime/agents/multi-agent-aap-hub.js";
import { TerminalManager } from "../src/runtime/terminal/terminal-manager.js";
import { AgentsService } from "../src/services/agents-service.js";
import { DeviceService } from "../src/services/device-service.js";
import { TerminalsService } from "../src/services/terminals-service.js";
import { CacheDb } from "../src/storage/cache-db.js";
import { StateDb } from "../src/storage/state-db.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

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

  // Antigravity staged swap test
  const agy = findCatalogAgent(AGENT_CATALOG, "antigravity")!;
  const tmpBinDir = makeTempDir("aa-agy-swap-");
  const targetAgy = path.join(tmpBinDir, "agy");
  fs.writeFileSync(targetAgy, "old-binary-1.5.30");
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
      runner: async (cmd) => {
        capturedCmd = cmd;
        const m = /-d\s+'([^']+)'/u.exec(cmd);
        assert.ok(m?.[1], `expected staging dir in command: ${cmd}`);
        fs.writeFileSync(path.join(m[1], "agy"), "new-binary-1.6.0");
        return { exitCode: 0, output: "installed 1.6.0" };
      },
    });
    assert.equal(runRes.exitCode, 0);
    assert.match(capturedCmd, /antigravity\.google\/cli\/install\.sh/);
    assert.equal(fs.readFileSync(targetAgy, "utf8"), "new-binary-1.6.0");
    // Staging dir must be cleaned up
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
    assert.equal(runnerCalls[1]!.cmd, "npm install -g @openai/codex@latest");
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
