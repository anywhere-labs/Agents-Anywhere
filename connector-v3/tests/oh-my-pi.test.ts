import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import {
  AgentConfigEngine,
  getAgentConfigDriver,
  normalizeConfigAgentId,
} from "../src/runtime/agent-config/index.js";
import {
  parseOmpConfigYaml,
  parseOmpModelsYaml,
  resolveOmpAgentDir,
} from "../src/runtime/agent-config/fs-utils.js";
import { readAgentAuthStatus } from "../src/runtime/agents/agent-auth.js";
import {
  AGENT_CATALOG,
  findCatalogAgent,
  installMethods,
  resolveAgentLaunchSpec,
} from "../src/runtime/agents/agent-catalog.js";
import {
  checkAgentUpdate,
  detectInstallOrigin,
  extractAgentSemver,
  parseCliUpdateCheckVersion,
  resolveAgentUpdatePlan,
  supportsAgentUpdateCheck,
} from "../src/runtime/agents/agent-updater.js";

function withTmp(fn: (dir: string) => void | Promise<void>) {
  return async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "aa-omp-test-"));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test("Oh My Pi catalog entry, launch spec, and version extraction", () => {
  const omp = findCatalogAgent(AGENT_CATALOG, "omp");
  assert.ok(omp, "omp must be registered in AGENT_CATALOG");
  assert.equal(omp.name, "Oh My Pi");
  assert.equal(omp.protocol, "acp");
  assert.deepEqual(omp.programs, ["omp"]);
  assert.deepEqual(omp.args, ["acp"]);
  assert.deepEqual(omp.login, ["login"]);
  assert.deepEqual(omp.scratchDirs, ["~/.omp"]);
  assert.equal(omp.website, "https://omp.sh");
  assert.ok(omp.folders?.includes("~/.local/bin"));
  assert.ok(omp.folders?.includes("%PI_INSTALL_DIR%"));
  assert.ok(omp.folders?.includes("~/.bun/bin"));
  assert.ok(omp.folders?.includes("/opt/homebrew/bin"));
  assert.ok(omp.folders?.includes("%LOCALAPPDATA%/omp"));
  assert.ok(omp.folders?.includes("%USERPROFILE%/.bun/bin"));

  const macMethods = installMethods(omp, "macos");
  assert.equal(macMethods[0]?.id, "script");
  assert.equal(macMethods[0]?.command, "curl -fsSL https://omp.sh/install | sh");
  assert.ok(macMethods.some((m) => m.id === "brew" && m.command === "brew install can1357/tap/omp"));

  const winMethods = installMethods(omp, "windows");
  assert.equal(winMethods[0]?.id, "script");
  assert.equal(winMethods[0]?.command, "irm https://omp.sh/install.ps1 | iex");

  const resolved = resolveAgentLaunchSpec({
    agentId: "omp",
    catalog: AGENT_CATALOG,
    config: {
      agentId: "omp",
      enabled: true,
      command: null,
      args: ["--no-lsp"],
      env: null,
      providerId: null,
      gateway: null,
      proxy: null,
      scratchDirs: null,
      agyAppDataDir: null,
      autoTitle: null,
      updatedAt: new Date().toISOString(),
    },
    custom: null,
    program: "/Users/me/.local/bin/omp",
    installed: true,
  });
  assert.equal(resolved.ok, true);
  if (resolved.ok) {
    assert.equal(resolved.spec.command, "/Users/me/.local/bin/omp");
    assert.deepEqual(resolved.spec.args, ["acp", "--no-lsp"]);
  }

  // Does not duplicate leading `acp` if user already passed it in extraArgs.
  const dedup = resolveAgentLaunchSpec({
    agentId: "omp",
    catalog: AGENT_CATALOG,
    config: {
      agentId: "omp",
      enabled: true,
      command: null,
      args: ["acp", "--no-lsp"],
      env: null,
      providerId: null,
      gateway: null,
      proxy: null,
      scratchDirs: null,
      agyAppDataDir: null,
      autoTitle: null,
      updatedAt: new Date().toISOString(),
    },
    custom: null,
    program: "/Users/me/.local/bin/omp",
    installed: true,
  });
  assert.equal(dedup.ok, true);
  if (dedup.ok) {
    assert.deepEqual(dedup.spec.args, ["acp", "--no-lsp"]);
  }

  assert.equal(extractAgentSemver("omp/19.6.1"), "19.6.1");
  assert.equal(normalizeConfigAgentId("oh-my-pi"), "omp");
  assert.equal(normalizeConfigAgentId("ohmypi"), "omp");
  assert.ok(getAgentConfigDriver("omp")?.capabilities.supportsModelConfig);
});

test("Oh My Pi directory resolution honors PI_CODING_AGENT_DIR > PI_CONFIG_DIR > ~/.omp/agent", () => {
  const home = "/Users/tester";
  assert.equal(resolveOmpAgentDir(home, {}), path.join(home, ".omp", "agent"));
  assert.equal(
    resolveOmpAgentDir(home, { PI_CONFIG_DIR: ".custom-omp" }),
    path.join(home, ".custom-omp", "agent"),
  );
  assert.equal(
    resolveOmpAgentDir(home, { PI_CODING_AGENT_DIR: "/tmp/omp-dir", PI_CONFIG_DIR: ".custom-omp" }),
    "/tmp/omp-dir",
  );
  assert.equal(
    resolveOmpAgentDir(home, { PI_CODING_AGENT_DIR: "/tmp/omp-dir" }, "/override/omp"),
    "/override/omp",
  );
});

test("Oh My Pi updater: install origin, update plan, omp update --check, and GitHub Atom fallback", async () => {
  const omp = findCatalogAgent(AGENT_CATALOG, "omp")!;
  assert.equal(supportsAgentUpdateCheck("omp"), true);

  assert.equal(detectInstallOrigin("omp", "/Users/me/.local/bin/omp", "macos", (p) => p), "native");
  assert.equal(
    detectInstallOrigin("omp", "C:\\Users\\me\\AppData\\Local\\omp\\omp.exe", "windows", (p) => p),
    "native",
  );
  assert.equal(detectInstallOrigin("omp", "/opt/homebrew/bin/omp", "macos", (p) => p), "brew_formula");
  assert.equal(detectInstallOrigin("omp", "/Users/me/.bun/bin/omp", "macos", (p) => p), "bun");

  const nativePlan = resolveAgentUpdatePlan({
    agent: omp,
    program: "/Users/me/.local/bin/omp",
    platform: "macos",
    availableMethods: installMethods(omp, "macos").map((m) => ({ id: m.id, command: m.command, available: true })),
    realpathFn: (p) => p,
  });
  assert.deepEqual(nativePlan, {
    method: "native",
    command: "'/Users/me/.local/bin/omp' update",
  });

  const winNativePlan = resolveAgentUpdatePlan({
    agent: omp,
    program: "C:\\Users\\me\\AppData\\Local\\omp\\omp.exe",
    platform: "windows",
    availableMethods: installMethods(omp, "windows").map((m) => ({ id: m.id, command: m.command, available: true })),
    realpathFn: (p) => p,
  });
  assert.deepEqual(winNativePlan, {
    method: "native",
    command: "& 'C:\\Users\\me\\AppData\\Local\\omp\\omp.exe' update",
  });

  const brewPlan = resolveAgentUpdatePlan({
    agent: omp,
    program: "/opt/homebrew/bin/omp",
    platform: "macos",
    availableMethods: installMethods(omp, "macos").map((m) => ({ id: m.id, command: m.command, available: true })),
    realpathFn: (p) => p,
  });
  assert.deepEqual(brewPlan, {
    method: "brew",
    command: "brew upgrade can1357/tap/omp",
  });

  assert.equal(parseCliUpdateCheckVersion("Current version: 19.6.1\n✓ Already up to date\n", "19.6.1"), "19.6.1");
  assert.equal(
    parseCliUpdateCheckVersion("Current version: 19.5.0\nUpdate available: 19.5.0 -> 19.6.1\n", "19.5.0"),
    "19.6.1",
  );

  // CLI update --check up_to_date path
  const cliUpToDate = await checkAgentUpdate({
    agent: omp,
    agentId: "omp",
    installedVersion: "omp/19.6.1",
    program: "/Users/me/.local/bin/omp",
    availableMethods: installMethods(omp, "macos").map((m) => ({ id: m.id, command: m.command, available: true })),
    platform: "macos",
    realpathFn: (p) => p,
    execCheckCommand: async () => ({
      exitCode: 0,
      stdout: "Current version: 19.6.1\n✓ Already up to date\n",
      stderr: "",
    }),
  });
  assert.equal(cliUpToDate.status, "up_to_date");
  assert.equal(cliUpToDate.current_version, "19.6.1");
  assert.equal(cliUpToDate.latest_version, "19.6.1");
  assert.equal(cliUpToDate.update_available, false);

  // CLI update --check failure falls back to GitHub Releases Atom
  const atomFallback = await checkAgentUpdate({
    agent: omp,
    agentId: "omp",
    installedVersion: "omp/19.5.0",
    program: "/Users/me/.local/bin/omp",
    availableMethods: installMethods(omp, "macos").map((m) => ({ id: m.id, command: m.command, available: true })),
    platform: "macos",
    realpathFn: (p) => p,
    execCheckCommand: async () => ({ exitCode: 1, stdout: "", stderr: "network error" }),
    fetchImpl: async () =>
      new Response(
        '<feed><entry><link href="https://github.com/can1357/oh-my-pi/releases/tag/v19.6.1"/></entry></feed>',
        { status: 200 },
      ),
  });
  assert.equal(atomFallback.status, "update_available");
  assert.equal(atomFallback.latest_version, "19.6.1");
  assert.equal(atomFallback.update_available, true);
  assert.equal(atomFallback.update_command, "'/Users/me/.local/bin/omp' update");
});

test(
  "Oh My Pi dual-path auth inspection (agent.db SQLite, models.yml, env vars, active AA profile)",
  withTmp(async (dir) => {
    const omp = findCatalogAgent(AGENT_CATALOG, "omp")!;
    const ompDir = path.join(dir, ".omp", "agent");
    mkdirSync(ompDir, { recursive: true });

    // 1. Clean dir -> unauthenticated
    const empty = await readAgentAuthStatus({
      agentId: "omp",
      catalogAgent: omp,
      installed: true,
      homeDir: dir,
      env: {},
    });
    assert.equal(empty.status, "unauthenticated");
    assert.equal(empty.can_sign_in, true);

    // 2. Real SQLite agent.db with active OAuth row + disabled row
    const dbPath = path.join(ompDir, "agent.db");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE auth_credentials (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        provider TEXT NOT NULL,
        credential_type TEXT NOT NULL,
        data TEXT NOT NULL,
        disabled_cause TEXT
      );
      INSERT INTO auth_credentials (provider, credential_type, data, disabled_cause)
      VALUES ('anthropic', 'oauth', '{}', NULL), ('openai-codex', 'oauth', '{}', 'revoked');
    `);
    db.close();

    const fromDb = await readAgentAuthStatus({
      agentId: "omp",
      catalogAgent: omp,
      installed: true,
      homeDir: dir,
      env: {},
    });
    assert.equal(fromDb.status, "authenticated");
    assert.equal(fromDb.auth_method, "oauth");
    assert.equal(fromDb.account_label, "anthropic");

    // 3. models.yml provider apiKey (with no agent.db)
    rmSync(dbPath);
    writeFileSync(
      path.join(ompDir, "models.yml"),
      [
        "providers:",
        "  my-gateway:",
        "    baseUrl: https://gateway.example.com/v1",
        "    apiKey: sk-secret",
        "    api: openai-responses",
        "    models:",
        "      - id: gpt-5.4",
        "        name: GPT-5.4",
        "",
      ].join("\n"),
    );
    const fromModelsYml = await readAgentAuthStatus({
      agentId: "omp",
      catalogAgent: omp,
      installed: true,
      homeDir: dir,
      env: {},
    });
    assert.equal(fromModelsYml.status, "authenticated");
    assert.equal(fromModelsYml.auth_method, "models.yml");
    assert.equal(fromModelsYml.account_label, "my-gateway");

    // 4. Env var fallback
    rmSync(path.join(ompDir, "models.yml"));
    const fromEnv = await readAgentAuthStatus({
      agentId: "omp",
      catalogAgent: omp,
      installed: true,
      homeDir: dir,
      env: { ANTHROPIC_API_KEY: "sk-ant-env" },
    });
    assert.equal(fromEnv.status, "authenticated");
    assert.equal(fromEnv.auth_method, "api_key");

    // 5. Active AA profile short-circuit
    const fromProfile = await readAgentAuthStatus({
      agentId: "omp",
      catalogAgent: omp,
      installed: true,
      homeDir: dir,
      env: {},
      activeProvider: { name: "Tokens Anywhere", hasKey: true, official: false },
    });
    assert.equal(fromProfile.status, "authenticated");
    assert.equal(fromProfile.auth_method, "provider");
    assert.equal(fromProfile.account_label, "Tokens Anywhere");
  }),
);

test(
  "Oh My Pi AgentConfigEngine Golden Flow: lossless models.yml + config.yml multi-protocol apply, switch, and restore",
  withTmp((dir) => {
    const dataDir = path.join(dir, "data");
    const homeDir = path.join(dir, "home");
    const ompDir = path.join(homeDir, ".omp", "agent");
    mkdirSync(ompDir, { recursive: true });

    // Seed pre-existing user YAML files with comments, custom provider, and sibling settings.
    const modelsPath = path.join(ompDir, "models.yml");
    const configPath = path.join(ompDir, "config.yml");
    writeFileSync(
      modelsPath,
      [
        "# User models comment",
        "providers:",
        "  custom-local:",
        "    baseUrl: https://custom.example.com/v1",
        "    apiKey: sk-user-keep",
        "    api: openai-completions",
        "    models:",
        "      - id: my-model",
        "        name: My Model",
        "",
      ].join("\n"),
    );
    writeFileSync(
      configPath,
      [
        "# User config comment",
        "theme: dark",
        "modelRoles:",
        "  default: custom-local/my-model",
        "  smol: custom-local/my-model",
        "defaultThinkingLevel: low",
        "",
      ].join("\n"),
    );

    const engine = new AgentConfigEngine({ dataDir, homeDir, env: {} });

    // 1. Inspect existing custom external setup
    const before = engine.inspect("omp");
    assert.equal(before.supports_model_config, true);
    assert.equal(before.mode, "custom_external");
    assert.equal(before.base_url, "https://custom.example.com/v1");
    assert.equal(before.default_model, "my-model");

    // 2. Dry-run diff does not modify disk
    const multiApplyInput = {
      profile_id: "tokens-anywhere",
      profile_name: "Tokens Anywhere",
      base_url: "https://api.example.com/v1",
      api_key: "sk-aa-primary",
      api_format: "openai-responses" as const,
      default_model: "claude-opus-4-6",
      endpoints: [
        { format: "anthropic-messages" as const, base_url: "https://api.example.com/anthropic", api_key: "sk-ant-1" },
        { format: "openai-responses" as const, base_url: "https://api.example.com/v1", api_key: "sk-oai-1" },
        { format: "openai-completions" as const, base_url: "https://api.example.com/chat/v1" },
        { format: "google-generative-ai" as const, base_url: "https://api.example.com/gemini/v1beta" },
      ],
      models: [
        {
          id: "claude-opus-4-6",
          name: "Claude Opus 4.6 · routing group",
          format: "anthropic-messages" as const,
          reasoning: "high" as const,
        },
        {
          id: "gpt-5.4",
          name: "GPT-5.4",
          format: "openai-responses" as const,
          reasoning: "xhigh" as const,
        },
        {
          id: "deepseek-v3",
          name: "DeepSeek V3",
          format: "openai-completions" as const,
          reasoning: "off" as const,
        },
        {
          id: "gemini-2.5-pro",
          name: "Gemini 2.5 Pro",
          format: "google-generative-ai" as const,
          reasoning: "medium" as const,
        },
      ],
    };
    const diff = engine.diff("omp", multiApplyInput);
    assert.equal(diff.files.length, 2);
    assert.equal(readFileSync(modelsPath, "utf8").includes("aa-anthropic"), false);

    // 3. Apply multi-protocol profile
    const applied = engine.apply("omp", multiApplyInput);
    assert.equal(applied.backup_created, true);
    assert.equal(applied.inspection.mode, "aa_profile");
    assert.equal(applied.inspection.default_model, "claude-opus-4-6");
    assert.equal(applied.inspection.models.length, 4);
    assert.equal(engine.activeManagedModelPrefix("omp"), "aa-anthropic/");

    const writtenModels = readFileSync(modelsPath, "utf8");
    const writtenConfig = readFileSync(configPath, "utf8");
    // Comments, custom provider, and sibling settings preserved!
    assert.ok(writtenModels.includes("# User models comment"));
    assert.ok(writtenModels.includes("custom-local:"));
    assert.ok(writtenModels.includes("sk-user-keep"));
    assert.ok(writtenConfig.includes("# User config comment"));
    assert.ok(writtenConfig.includes("theme: dark"));
    assert.ok(writtenConfig.includes("smol: custom-local/my-model"));

    const parsedModels = parseOmpModelsYaml(writtenModels);
    assert.equal(parsedModels["aa-anthropic"]?.api, "anthropic-messages");
    assert.equal(parsedModels["aa-anthropic"]?.apiKey, "sk-ant-1");
    assert.equal(parsedModels["aa-anthropic"]?.models[0]?.name, "Claude Opus 4.6");
    assert.equal(parsedModels["aa-responses"]?.api, "openai-responses");
    assert.equal(parsedModels["aa-chat"]?.api, "openai-completions");
    assert.equal(parsedModels["aa-chat"]?.models[0]?.reasoning, false);
    assert.equal(parsedModels["aa-gemini"]?.api, "google-generative-ai");

    const parsedConfig = parseOmpConfigYaml(writtenConfig);
    assert.equal(parsedConfig.defaultModelRole, "aa-anthropic/claude-opus-4-6");
    assert.equal(parsedConfig.defaultThinkingLevel, "high");

    // 4. Switch to a second single-protocol profile -> immutable first backup stays intact!
    const switched = engine.apply("omp", {
      profile_id: "second-profile",
      profile_name: "Second Profile",
      base_url: "https://second.example.com/v1",
      api_key: "sk-second",
      api_format: "openai-responses",
      default_model: "gpt-5.4",
      models: [{ id: "gpt-5.4", name: "GPT-5.4", reasoning: "medium" }],
    });
    assert.equal(switched.backup_created, false);
    assert.equal(engine.activeManagedModelPrefix("omp"), "aa-active/");
    const parsedAfterSwitch = parseOmpModelsYaml(readFileSync(modelsPath, "utf8"));
    assert.equal(parsedAfterSwitch["aa-anthropic"], undefined);
    assert.equal(parsedAfterSwitch["aa-active"]?.baseUrl, "https://second.example.com/v1");
    assert.equal(parsedAfterSwitch["custom-local"]?.apiKey, "sk-user-keep");

    // 5. Restore -> removes AA providers and restores original default role & thinking level
    const restored = engine.restore("omp");
    assert.equal(restored.restored, true);
    assert.equal(restored.inspection.mode, "custom_external");
    assert.equal(restored.inspection.default_model, "my-model");
    const finalModels = readFileSync(modelsPath, "utf8");
    const finalConfig = readFileSync(configPath, "utf8");
    assert.ok(finalModels.includes("# User models comment"));
    assert.ok(finalModels.includes("custom-local:"));
    assert.equal(finalModels.includes("aa-active"), false);
    assert.ok(finalConfig.includes("default: custom-local/my-model"));
    assert.ok(finalConfig.includes("smol: custom-local/my-model"));
    assert.ok(finalConfig.includes("defaultThinkingLevel: low"));

    // 6. Fresh directory (files did not exist before AA) -> restore deletes AA-created files cleanly
    const freshHome = path.join(dir, "fresh-home");
    const freshEngine = new AgentConfigEngine({
      dataDir: path.join(dir, "fresh-data"),
      homeDir: freshHome,
      env: {},
    });
    freshEngine.apply("omp", {
      profile_id: "fresh-p",
      profile_name: "Fresh",
      base_url: "https://fresh.example.com/v1",
      api_key: "sk-fresh",
      api_format: "openai-responses",
      default_model: "gpt-5.4",
      models: [{ id: "gpt-5.4", name: "GPT-5.4" }],
    });
    const freshModelsPath = path.join(freshHome, ".omp", "agent", "models.yml");
    const freshConfigPath = path.join(freshHome, ".omp", "agent", "config.yml");
    assert.equal(existsSync(freshModelsPath), true);
    assert.equal(existsSync(freshConfigPath), true);
    freshEngine.restore("omp");
    assert.equal(existsSync(freshModelsPath), false);
    assert.equal(existsSync(freshConfigPath), false);
  }),
);
