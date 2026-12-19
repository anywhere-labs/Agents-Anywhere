import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { MeshCallError, type RpcContext } from "meshcall";

import { AGENT_CATALOG, findCatalogAgent, type AgentScanEntry } from "../src/runtime/agents/agent-catalog.js";
import {
  checkAgentUpdate,
  detectInstallOrigin,
  resolveAgentUpdatePlan,
  type AgentUpdateInfo,
} from "../src/runtime/agents/agent-updater.js";
import type { CcSwitchStore } from "../src/runtime/agents/cc-switch.js";
import type { MultiAgentAapHub } from "../src/runtime/agents/multi-agent-aap-hub.js";
import { AgentsService } from "../src/services/agents-service.js";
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

// The reporter's setup: ~/.local/bin/codex is a symlink into ChatGPT.app's bundled CLI.
const CHATGPT_CODEX = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex";
const CHATGPT_CLI_APP_CODEX = "/Applications/ChatGPT.app/Contents/Resources/CodexCLI.app/Contents/MacOS/codex";
const CODEX_APP_CODEX = "/Applications/Codex.app/Contents/Resources/codex";
const SYMLINK_PROGRAM = "/Users/me/.local/bin/codex";

function managedByOf(info: AgentUpdateInfo): string | undefined {
  return (info as AgentUpdateInfo & { update_managed_by?: string }).update_managed_by;
}

test("detectInstallOrigin classifies Codex embedded in ChatGPT.app / Codex.app as app_bundle", () => {
  assert.equal(detectInstallOrigin("codex", SYMLINK_PROGRAM, "macos", () => CHATGPT_CODEX), "app_bundle");
  assert.equal(detectInstallOrigin("codex", "/opt/homebrew/bin/codex", "macos", () => CODEX_APP_CODEX), "app_bundle");
  assert.equal(detectInstallOrigin("codex", CHATGPT_CODEX, "macos", (p) => p), "app_bundle");
  assert.equal(detectInstallOrigin("codex", CHATGPT_CLI_APP_CODEX, "macos", (p) => p), "app_bundle");
  assert.equal(detectInstallOrigin("codex", CODEX_APP_CODEX, "macos", (p) => p), "app_bundle");
  // Regular standalone installs keep their existing origins.
  assert.equal(
    detectInstallOrigin("codex", "/opt/homebrew/bin/codex", "macos", () => "/opt/homebrew/Caskroom/codex/0.178.0/bin/codex"),
    "brew_cask",
  );
  assert.equal(detectInstallOrigin("codex", SYMLINK_PROGRAM, "macos", () => "/Users/me/.codex/bin/codex"), "native");
  assert.equal(detectInstallOrigin("codex", SYMLINK_PROGRAM, "macos", () => "/Users/me/.local/share/claude/bin/claude"), "native");
});

test("resolveAgentUpdatePlan refuses one-click updates for app-bundled Codex installs", () => {
  const codex = findCatalogAgent(AGENT_CATALOG, "codex")!;
  const availableMethods = [
    { id: "script" as const, command: "curl -fsSL https://chatgpt.com/codex/install.sh | sh", available: true },
    { id: "npm" as const, command: "npm install -g @openai/codex", available: true },
    { id: "brew" as const, command: "brew install --cask codex", available: true },
  ];
  for (const program of [SYMLINK_PROGRAM, CHATGPT_CODEX, CHATGPT_CLI_APP_CODEX, CODEX_APP_CODEX]) {
    const plan = resolveAgentUpdatePlan({
      agent: codex,
      program,
      platform: "macos",
      availableMethods,
      realpathFn: program === SYMLINK_PROGRAM ? () => CHATGPT_CODEX : (p) => p,
    });
    assert.equal(plan, null, `expected no update plan for ${program}`);
  }

  // A standalone native Codex install still resolves its own `codex update`.
  const nativePlan = resolveAgentUpdatePlan({
    agent: codex,
    program: SYMLINK_PROGRAM,
    platform: "macos",
    availableMethods,
    realpathFn: () => "/Users/me/.codex/bin/codex",
  });
  assert.equal(nativePlan?.method, "native");
  assert.equal(nativePlan?.command, "'/Users/me/.local/bin/codex' update");
});

test("checkAgentUpdate reports app-bundled Codex as managed by its desktop app without comparing to npm", async () => {
  const codex = findCatalogAgent(AGENT_CATALOG, "codex")!;
  let fetchCalls = 0;
  const fetchImpl = (async () => {
    fetchCalls += 1;
    return new Response(JSON.stringify({ version: "0.179.0" }), { status: 200 });
  }) as typeof fetch;

  const chatgptInfo = await checkAgentUpdate({
    agent: codex,
    agentId: "codex",
    installedVersion: "codex-cli 0.178.0-alpha.5",
    program: SYMLINK_PROGRAM,
    availableMethods: [{ id: "npm", command: "npm install -g @openai/codex", available: true }],
    platform: "macos",
    realpathFn: () => CHATGPT_CODEX,
    fetchImpl,
  });
  assert.equal(fetchCalls, 0, "npm must not be queried for a ChatGPT.app-managed Codex");
  assert.equal(chatgptInfo.supported, false);
  assert.equal(chatgptInfo.status, "unsupported");
  assert.equal(chatgptInfo.current_version, "0.178.0-alpha.5");
  assert.equal(chatgptInfo.latest_version, null);
  assert.equal(chatgptInfo.update_available, false);
  assert.equal(chatgptInfo.can_update, false);
  assert.equal(chatgptInfo.update_method, null);
  assert.equal(chatgptInfo.update_command, null);
  assert.equal(chatgptInfo.error, null);
  assert.equal(managedByOf(chatgptInfo), "chatgpt_app");

  const codexAppInfo = await checkAgentUpdate({
    agent: codex,
    agentId: "codex",
    installedVersion: "codex-cli 0.178.0-alpha.5",
    program: CODEX_APP_CODEX,
    availableMethods: [],
    platform: "macos",
    realpathFn: (p) => p,
    fetchImpl,
  });
  assert.equal(fetchCalls, 0);
  assert.equal(codexAppInfo.update_available, false);
  assert.equal(codexAppInfo.can_update, false);
  assert.equal(managedByOf(codexAppInfo), "codex_app");

  // Regular npm/brew-installed Codex keeps comparing against npm as before.
  const normalInfo = await checkAgentUpdate({
    agent: codex,
    agentId: "codex",
    installedVersion: "codex-cli 0.177.3",
    program: "/opt/homebrew/bin/codex",
    availableMethods: [{ id: "brew", command: "brew install --cask codex", available: true }],
    platform: "macos",
    realpathFn: () => "/opt/homebrew/Caskroom/codex/0.177.3/bin/codex",
    fetchImpl,
  });
  assert.equal(fetchCalls, 1);
  assert.equal(normalInfo.supported, true);
  assert.equal(normalInfo.status, "update_available");
  assert.equal(normalInfo.can_update, true);
  assert.equal(managedByOf(normalInfo), undefined);
});

test("AgentsService.update rejects app-bundled Codex with guidance instead of running a doomed update", async () => {
  const dir = makeTempDir("aa-codex-app-bundle-");
  const stateDb = new StateDb(dir);
  const cacheDb = new CacheDb(dir);
  const scanEntry: AgentScanEntry = {
    agent_id: "codex",
    name: "Codex",
    kind: "builtin",
    protocol: "aap",
    installed: true,
    program: CHATGPT_CODEX,
    missing: null,
    version: "codex-cli 0.178.0-alpha.5",
    website: "https://learn.chatgpt.com/docs/codex/cli",
    login: ["login"],
    install_methods: [
      { id: "script", command: "curl -fsSL https://chatgpt.com/codex/install.sh | sh", needs: "curl", available: true },
      { id: "npm", command: "npm install -g @openai/codex", needs: "npm", available: true },
      { id: "brew", command: "brew install --cask codex", needs: "brew", available: true },
    ],
  };
  const runtimeInfo = () => ({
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
    started_at: new Date().toISOString(),
    session_count: 0,
  });
  const fakeHub = {
    noteActivity() {},
    isKnownAgent: (id: string) => id === "codex",
    lastScanEntries: () => [scanEntry],
    scan: async () => [scanEntry],
    runtimeInfo,
    dropRuntime: async () => {},
    restartAgent: async () => runtimeInfo(),
    notifyAgentChanged: () => {},
  } as unknown as MultiAgentAapHub;
  const runnerCalls: string[] = [];
  const service = new AgentsService({
    hub: fakeHub,
    stateDb,
    cacheDb,
    catalog: AGENT_CATALOG,
    ccSwitch: { currentId: () => null } as unknown as CcSwitchStore,
    platform: "macos",
    installRunner: async (cmd) => {
      runnerCalls.push(cmd);
      return { exitCode: 1, output: "Error: Could not detect the Codex installation method.\n(exit 1)" };
    },
  });
  try {
    await assert.rejects(
      () => service.update("codex", fakeCtx()),
      (err: unknown) =>
        err instanceof MeshCallError &&
        err.reason === "update_unsupported" &&
        /managed by ChatGPT/i.test(err.message) &&
        (err.details as { update_managed_by?: string } | null)?.update_managed_by === "chatgpt_app",
    );
    assert.deepEqual(runnerCalls, [], "no update command should run for an app-bundled Codex");
  } finally {
    cacheDb.close();
    stateDb.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("check_updates does not reuse legacy cached update results for app-bundled Codex", async () => {
  const dir = makeTempDir("aa-codex-app-cache-");
  const stateDb = new StateDb(dir);
  const cacheDb = new CacheDb(dir);
  const symlinkPath = SYMLINK_PROGRAM;
  const scanEntry: AgentScanEntry = {
    agent_id: "codex",
    name: "Codex",
    kind: "builtin",
    protocol: "aap",
    installed: true,
    program: symlinkPath,
    missing: null,
    version: "codex-cli 0.178.0-alpha.5",
    website: "https://learn.chatgpt.com/docs/codex/cli",
    login: ["login"],
    install_methods: [{ id: "npm", command: "npm install -g @openai/codex", needs: "npm", available: true }],
  };
  const fakeHub = {
    noteActivity() {},
    isKnownAgent: (id: string) => id === "codex",
    lastScanEntries: () => [scanEntry],
    scan: async () => [scanEntry],
  } as unknown as MultiAgentAapHub;
  let checkerCalls = 0;
  const service = new AgentsService({
    hub: fakeHub,
    stateDb,
    cacheDb,
    catalog: AGENT_CATALOG,
    ccSwitch: { currentId: () => null } as unknown as CcSwitchStore,
    platform: "macos",
    updateChecker: async (opts) => {
      checkerCalls += 1;
      return checkAgentUpdate({
        ...opts,
        realpathFn: () => CHATGPT_CODEX,
        fetchImpl: (async () => new Response(JSON.stringify({ version: "0.179.0" }), { status: 200 })) as typeof fetch,
      });
    },
  });
  try {
    const now = new Date().toISOString();
    cacheDb.setAgentUpdate(
      "codex",
      {
        agent_id: "codex",
        supported: true,
        status: "update_available",
        current_version: "0.178.0-alpha.5",
        latest_version: "0.179.0",
        update_available: true,
        can_update: true,
        update_method: "native",
        update_command: "'/Users/me/.local/bin/codex' update",
        checked_at: now,
        cached: false,
        error: null,
      },
      `codex-cli 0.178.0-alpha.5|${symlinkPath}|macos`,
      now,
    );
    const res = await service.check_updates("codex", false, fakeCtx());
    assert.equal(checkerCalls, 1, "legacy cache fingerprint must not be reused for app-bundled Codex");
    const info = res.updates[0]!;
    assert.equal(info.cached, false);
    assert.equal(info.supported, false);
    assert.equal(info.update_available, false);
    assert.equal(info.can_update, false);
    assert.equal(managedByOf(info), "chatgpt_app");
  } finally {
    cacheDb.close();
    stateDb.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
