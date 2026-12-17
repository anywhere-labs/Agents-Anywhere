import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { runCli } from "../src/cli/cli-runner.js";
import {
  AgentConfigEngine,
  AgentConfigError,
  detectModelVendor,
  filterModelsForAgent,
  isLocalhostProxyUrl,
  listAllInspectableAgentIds,
  listConfigurableAgentIds,
} from "../src/runtime/agent-config/index.js";

function makeTempRoot(t: test.TestContext, prefix: string): { root: string; dataDir: string; homeDir: string } {
  const root = mkdtempSync(path.join(os.tmpdir(), prefix));
  const dataDir = path.join(root, "data");
  const homeDir = path.join(root, "home");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, dataDir, homeDir };
}

test("Claude Code golden flow: preserves user settings, auto-disables nonessential traffic, keeps immutable first backup across profile switches, and restores losslessly", (t) => {
  const { dataDir, homeDir } = makeTempRoot(t, "aa-agentcfg-claude-");
  const claudeDir = path.join(homeDir, ".claude");
  mkdirSync(claudeDir, { recursive: true });
  writeFileSync(path.join(claudeDir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "oauth-tok" } }));
  const settingsPath = path.join(claudeDir, "settings.json");
  writeFileSync(
    settingsPath,
    JSON.stringify(
      {
        permissions: { allow: ["Bash(git:*)"] },
        hooks: { PreToolUse: [{ matcher: "Bash" }] },
        env: { MY_CUSTOM_VAR: "keep-me" },
      },
      null,
      2,
    ),
  );

  const engine = new AgentConfigEngine({ dataDir, homeDir, env: {}, tombstoneMs: 0 });

  // Initial inspect detects official_auth
  const initial = engine.inspect("claude");
  assert.equal(initial.mode, "official_auth");
  assert.equal(initial.has_backup, false);

  // Dry-run diff does not modify disk
  const diff1 = engine.diff("claude", {
    profile_id: "tokens-anywhere",
    profile_name: "Tokens Anywhere",
    endpoints: [{ format: "anthropic-messages", base_url: "https://tokens-anywhere.com" }],
    api_key: "sk-ta-secret-1111",
    models: [
      { id: "claude-opus-5-5", name: "Claude Opus 5.5", reasoning: "high" },
      { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
      { id: "claude-haiku-4-5", name: "Claude Haiku 4.5" },
      { id: "gpt-6.3-astra", name: "GPT-6.3 Astra" },
    ],
    best_only: true,
  });
  assert.equal(diff1.would_change, true);
  assert.equal(diff1.will_create_backup, true);
  assert.equal(diff1.resolved_default_model, "claude-opus-5-5");
  assert.deepEqual(
    diff1.resolved_models.map((m) => m.id),
    ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-4-5"],
    "best_only must filter out non-Anthropic models for Claude Code",
  );

  // Apply Profile 1 -> creates immutable first-takeover backup
  const apply1 = engine.apply("claude", {
    profile_id: "tokens-anywhere",
    profile_name: "Tokens Anywhere",
    endpoints: [{ format: "anthropic-messages", base_url: "https://tokens-anywhere.com" }],
    api_key: "sk-ta-secret-1111",
    models: [
      { id: "claude-opus-5-5", name: "Claude Opus 5.5", reasoning: "high" },
      { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
      { id: "claude-haiku-4-5", name: "Claude Haiku 4.5" },
      { id: "gpt-6.3-astra", name: "GPT-6.3 Astra" },
    ],
    best_only: true,
  });
  assert.equal(apply1.backup_created, true);
  assert.equal(apply1.inspection.mode, "aa_profile");
  assert.equal(apply1.inspection.active_profile_id, "tokens-anywhere");
  assert.equal(apply1.inspection.default_model, "claude-opus-5-5");
  assert.equal(apply1.inspection.has_backup, true);

  const live1 = JSON.parse(readFileSync(settingsPath, "utf8"));
  assert.deepEqual(live1.permissions, { allow: ["Bash(git:*)"] });
  assert.deepEqual(live1.hooks, { PreToolUse: [{ matcher: "Bash" }] });
  assert.equal(live1.env.MY_CUSTOM_VAR, "keep-me");
  assert.equal(live1.env.ANTHROPIC_BASE_URL, "https://tokens-anywhere.com");
  assert.equal(live1.env.ANTHROPIC_AUTH_TOKEN, "sk-ta-secret-1111");
  assert.equal(live1.env.ANTHROPIC_MODEL, "claude-opus-5-5");
  assert.equal(live1.env.ANTHROPIC_DEFAULT_OPUS_MODEL, "claude-opus-5-5");
  assert.equal(live1.env.ANTHROPIC_DEFAULT_SONNET_MODEL, "claude-sonnet-5-5");
  assert.equal(live1.env.ANTHROPIC_SMALL_FAST_MODEL, "claude-haiku-4-5");
  assert.equal(live1.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "1");
  assert.equal(live1.effortLevel, "high");

  const backupBeforeSwitch = readFileSync(engine.backups.backupPath("claude"), "utf8");

  // User adds a new permission rule AFTER takeover
  live1.permissions.allow.push("Read(**)");
  writeFileSync(settingsPath, `${JSON.stringify(live1, null, 2)}\n`);

  // Switch to Profile 2 (official api.anthropic.com) -> MUST NOT overwrite original backup!
  const apply2 = engine.apply("claude", {
    profile_id: "anthropic-direct",
    profile_name: "Anthropic Direct",
    base_url: "https://api.anthropic.com",
    api_key: "sk-ant-direct-2222",
    api_format: "anthropic-messages",
    default_model: "claude-sonnet-5-5",
  });
  assert.equal(apply2.backup_created, false, "switching between AA profiles must never overwrite original backup");
  assert.equal(readFileSync(engine.backups.backupPath("claude"), "utf8"), backupBeforeSwitch);

  const live2 = JSON.parse(readFileSync(settingsPath, "utf8"));
  assert.equal(live2.env.ANTHROPIC_BASE_URL, "https://api.anthropic.com");
  assert.equal(live2.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, undefined, "official endpoint does not force disable flag");
  assert.deepEqual(live2.permissions.allow, ["Bash(git:*)", "Read(**)"]);

  // Restore -> returns to official_auth while preserving user's later-added Read(**) permission!
  const restored = engine.restore("claude");
  assert.equal(restored.restored, true);
  assert.equal(restored.had_backup, true);
  assert.equal(restored.inspection.mode, "official_auth");
  assert.equal(restored.inspection.has_backup, false);

  const liveAfterRestore = JSON.parse(readFileSync(settingsPath, "utf8"));
  assert.deepEqual(liveAfterRestore.permissions.allow, ["Bash(git:*)", "Read(**)"]);
  assert.equal(liveAfterRestore.env.MY_CUSTOM_VAR, "keep-me");
  assert.equal("ANTHROPIC_BASE_URL" in liveAfterRestore.env, false);
  assert.equal("ANTHROPIC_AUTH_TOKEN" in liveAfterRestore.env, false);
  assert.equal("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC" in liveAfterRestore.env, false);
});

test("Codex golden flow: writes [model_providers.aa], preserves ChatGPT auth.json & user TOML sections, and restores cleanly", (t) => {
  const { dataDir, homeDir } = makeTempRoot(t, "aa-agentcfg-codex-");
  const codexHome = path.join(homeDir, ".codex");
  mkdirSync(codexHome, { recursive: true });
  const configPath = path.join(codexHome, "config.toml");
  const authPath = path.join(codexHome, "auth.json");
  writeFileSync(
    configPath,
    [
      "# User Codex settings",
      'sandbox_mode = "workspace-write"',
      "",
      "[mcp_servers.github]",
      'command = "npx"',
      "",
    ].join("\n"),
  );
  writeFileSync(authPath, JSON.stringify({ tokens: { account_id: "acct_123", access_token: "chatgpt-oauth" } }));

  const engine = new AgentConfigEngine({ dataDir, homeDir, env: {} });
  assert.equal(engine.inspect("codex").mode, "official_auth");

  const applied = engine.apply("codex", {
    profile_id: "tokens-anywhere",
    profile_name: "Tokens Anywhere",
    endpoints: [
      { format: "anthropic-messages", base_url: "https://tokens-anywhere.com" },
      { format: "openai-responses", base_url: "https://tokens-anywhere.com/v1" },
    ],
    api_key: "sk-ta-codex-9999",
    models: [
      { id: "claude-opus-5-5", name: "Claude Opus 5.5" },
      { id: "gpt-6.3-astra", name: "GPT-6.3 Astra", reasoning: "high" },
      { id: "gpt-5.4", name: "GPT-5.4" },
    ],
    best_only: true,
  });
  assert.equal(applied.backup_created, true);
  assert.equal(applied.inspection.mode, "aa_profile");
  assert.equal(applied.inspection.default_model, "gpt-6.3-astra");
  assert.equal(applied.inspection.active_format, "openai-responses");

  const toml = readFileSync(configPath, "utf8");
  assert.match(toml, /# User Codex settings/);
  assert.match(toml, /sandbox_mode = "workspace-write"/);
  assert.match(toml, /\[mcp_servers\.github\]/);
  assert.match(toml, /model_provider = "aa"/);
  assert.match(toml, /model = "gpt-6\.3-astra"/);
  assert.match(toml, /model_reasoning_effort = "high"/);
  assert.match(toml, /\[model_providers\.aa\]/);
  assert.match(toml, /base_url = "https:\/\/tokens-anywhere\.com\/v1"/);
  assert.match(toml, /wire_api = "responses"/);
  assert.match(toml, /requires_openai_auth = true/);
  assert.match(toml, /experimental_bearer_token = "sk-ta-codex-9999"/);

  // ChatGPT OAuth auth.json stayed untouched!
  const authAfter = JSON.parse(readFileSync(authPath, "utf8"));
  assert.equal(authAfter.tokens.account_id, "acct_123");

  // Restore removes [model_providers.aa] and returns to official_auth
  const restored = engine.restore("codex");
  assert.equal(restored.inspection.mode, "official_auth");
  const tomlRestored = readFileSync(configPath, "utf8");
  assert.doesNotMatch(tomlRestored, /\[model_providers\.aa\]/);
  assert.doesNotMatch(tomlRestored, /model_provider = "aa"/);
  assert.match(tomlRestored, /\[mcp_servers\.github\]/);
  assert.match(tomlRestored, /sandbox_mode = "workspace-write"/);
});

test("Codex requires_openai_auth matrix: false without login, true with OAuth/API-key/keyring, and heals legacy false", (t) => {
  // 1. Fresh machine without auth.json -> requires_openai_auth = false so Codex does not block demanding sign-in
  {
    const { dataDir, homeDir } = makeTempRoot(t, "aa-agentcfg-codex-noauth-");
    const engine = new AgentConfigEngine({ dataDir, homeDir, env: {} });
    engine.apply("codex", {
      profile_id: "ta",
      profile_name: "Tokens Anywhere",
      base_url: "https://tokens-anywhere.com/v1",
      api_format: "openai-responses",
      api_key: "sk-ta-noauth",
      default_model: "gpt-5.4",
    });
    const toml = readFileSync(path.join(homeDir, ".codex", "config.toml"), "utf8");
    assert.match(toml, /requires_openai_auth = false/);
    assert.match(toml, /experimental_bearer_token = "sk-ta-noauth"/);
  }

  // 2. Empty tokens / null API key in auth.json -> requires_openai_auth = false
  {
    const { dataDir, homeDir } = makeTempRoot(t, "aa-agentcfg-codex-emptyauth-");
    const codexHome = path.join(homeDir, ".codex");
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(
      path.join(codexHome, "auth.json"),
      JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens: {} }),
    );
    const engine = new AgentConfigEngine({ dataDir, homeDir, env: {} });
    assert.equal(engine.inspect("codex").mode, "unconfigured");
    engine.apply("codex", {
      profile_id: "ta",
      profile_name: "Tokens Anywhere",
      base_url: "https://tokens-anywhere.com/v1",
      api_format: "openai-responses",
      api_key: "sk-ta-empty",
      default_model: "gpt-5.4",
    });
    const toml = readFileSync(path.join(codexHome, "config.toml"), "utf8");
    assert.match(toml, /requires_openai_auth = false/);
  }

  // 3. Existing OPENAI_API_KEY login in auth.json -> requires_openai_auth = true
  {
    const { dataDir, homeDir } = makeTempRoot(t, "aa-agentcfg-codex-apikey-");
    const codexHome = path.join(homeDir, ".codex");
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(path.join(codexHome, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-existing-login" }));
    const engine = new AgentConfigEngine({ dataDir, homeDir, env: {} });
    engine.apply("codex", {
      profile_id: "ta",
      profile_name: "Tokens Anywhere",
      base_url: "https://tokens-anywhere.com/v1",
      api_format: "openai-responses",
      api_key: "sk-ta-apikey",
      default_model: "gpt-5.4",
    });
    const toml = readFileSync(path.join(codexHome, "config.toml"), "utf8");
    assert.match(toml, /requires_openai_auth = true/);
    assert.match(toml, /experimental_bearer_token = "sk-ta-apikey"/);
  }

  // 4. Keyring credential store with prior requires_openai_auth = true -> preserved even without auth.json on disk
  {
    const { dataDir, homeDir } = makeTempRoot(t, "aa-agentcfg-codex-keyring-");
    const codexHome = path.join(homeDir, ".codex");
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(
      path.join(codexHome, "config.toml"),
      [
        'cli_auth_credentials_store = "keyring"',
        'model_provider = "custom"',
        "",
        "[model_providers.custom]",
        'name = "custom"',
        'base_url = "https://old.example/v1"',
        'wire_api = "responses"',
        "requires_openai_auth = true",
        'experimental_bearer_token = "sk-old"',
        "",
      ].join("\n"),
    );
    const engine = new AgentConfigEngine({ dataDir, homeDir, env: {} });
    engine.apply("codex", {
      profile_id: "ta",
      profile_name: "Tokens Anywhere",
      base_url: "https://tokens-anywhere.com/v1",
      api_format: "openai-responses",
      api_key: "sk-ta-keyring",
      default_model: "gpt-5.4",
    });
    const toml = readFileSync(path.join(codexHome, "config.toml"), "utf8");
    assert.match(toml, /cli_auth_credentials_store = "keyring"/);
    assert.match(toml, /requires_openai_auth = true/);
  }

  // 5. Healing legacy [model_providers.aa] that had requires_openai_auth = false while ChatGPT OAuth exists
  {
    const { dataDir, homeDir } = makeTempRoot(t, "aa-agentcfg-codex-heal-");
    const codexHome = path.join(homeDir, ".codex");
    mkdirSync(codexHome, { recursive: true });
    const configPath = path.join(codexHome, "config.toml");
    writeFileSync(
      configPath,
      [
        'model_provider = "aa"',
        'model = "gpt-5.4"',
        "",
        "[model_providers.aa]",
        'name = "Tokens Anywhere"',
        'base_url = "https://tokens-anywhere.com/v1"',
        'wire_api = "responses"',
        "requires_openai_auth = false",
        'experimental_bearer_token = "sk-ta-heal"',
        "",
      ].join("\n"),
    );
    writeFileSync(
      path.join(codexHome, "auth.json"),
      JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null, tokens: { access_token: "oauth-tok" } }),
    );
    const engine = new AgentConfigEngine({ dataDir, homeDir, env: {} });
    const input = {
      profile_id: "ta",
      profile_name: "Tokens Anywhere",
      base_url: "https://tokens-anywhere.com/v1",
      api_format: "openai-responses" as const,
      api_key: "sk-ta-heal",
      default_model: "gpt-5.4",
    };
    const diff = engine.diff("codex", input);
    assert.equal(diff.would_change, true);
    engine.apply("codex", input);
    const toml = readFileSync(configPath, "utf8");
    assert.match(toml, /requires_openai_auth = true/);
  }
});

test("Dead localhost proxy detection (Magpie :3425 leftover) and 1-click overwrite or restore", (t) => {
  const { dataDir, homeDir } = makeTempRoot(t, "aa-agentcfg-proxy-");
  const claudeDir = path.join(homeDir, ".claude");
  const codexHome = path.join(homeDir, ".codex");
  mkdirSync(claudeDir, { recursive: true });
  mkdirSync(codexHome, { recursive: true });

  writeFileSync(
    path.join(claudeDir, "settings.json"),
    JSON.stringify({
      env: {
        ANTHROPIC_BASE_URL: "http://127.0.0.1:3425",
        ANTHROPIC_AUTH_TOKEN: "magpie-placeholder",
      },
    }),
  );
  writeFileSync(
    path.join(codexHome, "config.toml"),
    [
      'model_provider = "magpie"',
      'model = "aa-tokens-anywhere/gpt-6.3-astra"',
      "",
      "[model_providers.magpie]",
      'name = "Magpie"',
      'base_url = "http://localhost:3425/v1"',
      'wire_api = "responses"',
      "",
    ].join("\n"),
  );

  const engine = new AgentConfigEngine({ dataDir, homeDir, env: {}, tombstoneMs: 0 });
  assert.equal(isLocalhostProxyUrl("http://127.0.0.1:3425"), true);
  assert.equal(isLocalhostProxyUrl("https://tokens-anywhere.com"), false);

  const claudeInfo = engine.inspect("claude");
  assert.equal(claudeInfo.mode, "external_proxy");
  assert.equal(claudeInfo.proxy_url, "http://127.0.0.1:3425");
  assert.equal(engine.authHintForAgent("claude"), null, "dead localhost proxy must never report authenticated");

  const codexInfo = engine.inspect("codex");
  assert.equal(codexInfo.mode, "external_proxy");
  assert.equal(codexInfo.proxy_url, "http://localhost:3425/v1");

  // Overwriting dead proxy with direct Profile cleans it cleanly
  const fixedCodex = engine.apply("codex", {
    profile_id: "ta",
    profile_name: "Tokens Anywhere",
    base_url: "https://tokens-anywhere.com/v1",
    api_key: "sk-real-key",
    api_format: "openai-responses",
    default_model: "gpt-6.3-astra",
  });
  assert.equal(fixedCodex.inspection.mode, "aa_profile");
  assert.equal(fixedCodex.inspection.proxy_url, null);
  const toml = readFileSync(path.join(codexHome, "config.toml"), "utf8");
  assert.doesNotMatch(toml, /\[model_providers\.magpie\]/);
  assert.match(toml, /\[model_providers\.aa\]/);

  // Direct restore without prior backup also cleans dead Claude proxy
  const cleanedClaude = engine.restore("claude");
  assert.equal(cleanedClaude.inspection.mode, "unconfigured");
  assert.equal(cleanedClaude.inspection.proxy_url, null);
});

test("Multi-protocol native writing for Pi, OpenCode, Kimi, Qwen, Gemini, Goose, MiniMax, Kilo, Antigravity & Copilot", (t) => {
  const { dataDir, homeDir } = makeTempRoot(t, "aa-agentcfg-multi-");
  const engine = new AgentConfigEngine({ dataDir, homeDir, env: {}, tombstoneMs: 0 });

  // Save a multi-protocol local profile and verify secrets never leak over summary
  const summary = engine.upsertLocalProfile({
    name: "Tokens Anywhere",
    default_api_key: "sk-ta-super-secret-xyz",
    endpoints: [
      { format: "anthropic-messages", base_url: "https://tokens-anywhere.com" },
      { format: "openai-responses", base_url: "https://tokens-anywhere.com/v1" },
      { format: "openai-completions", base_url: "https://tokens-anywhere.com/v1" },
      { format: "google-generative-ai", base_url: "https://tokens-anywhere.com/v1beta" },
    ],
    models: [
      { id: "claude-opus-5-5", name: "Opus 5.5", reasoning: "high" },
      { id: "gpt-6.3-astra", name: "GPT-6.3 Astra", reasoning: "medium" },
      { id: "gemini-4-carbon", name: "Gemini 4 Carbon" },
      { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro" },
      { id: "MiniMax-M4", name: "MiniMax M4" },
      { id: "kimi-k3.1-pro", name: "Kimi K3.1 Pro" },
      { id: "qwen3-coder-plus", name: "Qwen3 Coder" },
    ],
  });
  assert.equal(summary.id, "tokens-anywhere");
  assert.equal(summary.has_key, true);
  assert.equal(JSON.stringify(summary).includes("sk-ta-super-secret-xyz"), false, "plaintext key must NEVER appear in summary");
  if (process.platform !== "win32") {
    assert.equal(statSync(engine.profiles.profilesPath).mode & 0o777, 0o600);
  }

  // Pi: multi-protocol routes Anthropic + OpenAI + Google to their native endpoints with clean display names!
  const piApplied = engine.apply("pi", {
    profile_id: "tokens-anywhere",
    vendors: ["anthropic", "openai", "google"],
  });
  assert.equal(piApplied.inspection.mode, "aa_profile");
  const piModels = JSON.parse(readFileSync(path.join(homeDir, ".pi", "agent", "models.json"), "utf8"));
  assert.equal(piModels.providers["aa-anthropic"].api, "anthropic-messages");
  assert.equal(piModels.providers["aa-anthropic"].models[0].name, "Opus 5.5");
  assert.equal(piModels.providers["aa-responses"].api, "openai-responses");
  assert.equal(piModels.providers["aa-responses"].models[0].name, "GPT-6.3 Astra");
  assert.equal(piModels.providers["aa-gemini"].api, "google-generative-ai");
  assert.equal(piModels.providers["aa-gemini"].models[0].name, "Gemini 4 Carbon");
  assert.equal(engine.restore("pi").inspection.mode, "unconfigured");

  // OpenCode & Kilo: multi-protocol JSON + clean names
  const ocApplied = engine.apply("opencode", {
    profile_id: "tokens-anywhere",
    model_ids: ["claude-opus-5-5", "gpt-6.3-astra"],
  });
  assert.equal(ocApplied.inspection.mode, "aa_profile");
  const ocDoc = JSON.parse(readFileSync(path.join(homeDir, ".config", "opencode", "opencode.json"), "utf8"));
  assert.equal(ocDoc.provider["aa-anthropic"].npm, "@ai-sdk/anthropic");
  assert.equal(ocDoc.provider["aa-anthropic"].models["claude-opus-5-5"].name, "Opus 5.5");
  assert.equal(ocDoc.provider["aa-responses"].npm, "@ai-sdk/openai");
  assert.equal(engine.restore("opencode").inspection.mode, "unconfigured");

  // Gemini CLI: ~/.gemini/settings.json + ~/.gemini/.env
  const gemApplied = engine.apply("gemini", { profile_id: "tokens-anywhere", best_only: true });
  assert.equal(gemApplied.inspection.mode, "aa_profile");
  assert.equal(gemApplied.inspection.default_model, "gemini-4-carbon");
  assert.match(readFileSync(path.join(homeDir, ".gemini", ".env"), "utf8"), /GOOGLE_GEMINI_BASE_URL="https:\/\/tokens-anywhere\.com\/v1beta"/);
  assert.equal(engine.restore("gemini").inspection.mode, "unconfigured");

  // Kimi: modern Kimi Code CLI defaults to ~/.kimi-code/config.toml native TOML
  const kimiApplied = engine.apply("kimi", { profile_id: "tokens-anywhere", best_only: true });
  assert.equal(kimiApplied.inspection.mode, "aa_profile");
  assert.equal(kimiApplied.inspection.default_model, "kimi-k3.1-pro");
  assert.equal(existsSync(path.join(homeDir, ".kimi-code", "config.toml")), true);
  assert.equal(engine.restore("kimi").inspection.mode, "unconfigured");

  // Qwen: ~/.qwen/settings.json + ~/.qwen/.env with clean model name (no provider prefix!)
  const qwenApplied = engine.apply("qwen", { profile_id: "tokens-anywhere", best_only: true });
  assert.equal(qwenApplied.inspection.mode, "aa_profile");
  const qwenSettings = JSON.parse(readFileSync(path.join(homeDir, ".qwen", "settings.json"), "utf8"));
  assert.equal(qwenSettings.modelProviders.openai[0].name, "Qwen3 Coder");
  assert.match(readFileSync(path.join(homeDir, ".qwen", ".env"), "utf8"), /AA_QWEN_API_KEY=/);
  assert.equal(engine.restore("qwen").inspection.mode, "unconfigured");

  // Goose: custom_providers/aa-active.json + config.yaml + secrets.yaml
  const gooseApplied = engine.apply("goose", { profile_id: "tokens-anywhere", model_ids: ["claude-opus-5-5"] });
  assert.equal(gooseApplied.inspection.mode, "aa_profile");
  assert.equal(existsSync(path.join(homeDir, ".config", "goose", "custom_providers", "aa-active.json")), true);
  assert.match(readFileSync(path.join(homeDir, ".config", "goose", "secrets.yaml"), "utf8"), /AA_GOOSE_API_KEY:/);
  assert.equal(engine.restore("goose").inspection.mode, "unconfigured");
  assert.equal(existsSync(path.join(homeDir, ".config", "goose", "custom_providers", "aa-active.json")), false);

  // MiniMax, Kilo, Antigravity, Copilot
  assert.equal(engine.apply("minimax", { profile_id: "tokens-anywhere", best_only: true }).inspection.default_model, "MiniMax-M4");
  assert.equal(engine.apply("kilo", { profile_id: "tokens-anywhere", model_ids: ["gpt-6.3-astra"] }).inspection.mode, "aa_profile");
  assert.equal(engine.apply("antigravity", { profile_id: "tokens-anywhere", best_only: true }).inspection.default_model, "gemini-4-carbon");
  assert.equal(engine.apply("copilot", { profile_id: "tokens-anywhere", model_ids: ["gpt-6.3-astra"] }).inspection.mode, "aa_profile");
  assert.equal(engine.activeLaunchEnv("copilot")?.COPILOT_MODEL, "gpt-6.3-astra");
});

test("Read-only agents (DSH, Cursor, WorkBuddy, CodeBuddy, Qoder, Amp, Auggie) are inspectable and honestly refuse write", (t) => {
  const { dataDir, homeDir } = makeTempRoot(t, "aa-agentcfg-ro-");
  const dshPatch = path.join(homeDir, ".dsh", "profiles", "desktop", "cordis.patch.yml");
  mkdirSync(path.dirname(dshPatch), { recursive: true });
  writeFileSync(
    dshPatch,
    [
      "- id: agent-default-model",
      "  config:",
      "    provider: tokens-anywhere-deepseek",
      "    model: deepseek-flash",
      "- id: llm-pi-ai",
      "  config:",
      "    providers:",
      "      tokens-anywhere-deepseek:",
      "        baseURL: https://tokens-anywhere.com/v1",
      "",
    ].join("\n"),
  );

  const engine = new AgentConfigEngine({ dataDir, homeDir, env: {} });
  assert.equal(listConfigurableAgentIds().length, 13);
  assert.equal(listAllInspectableAgentIds().length, 20);

  const dshInfo = engine.inspect("dsh");
  assert.equal(dshInfo.supports_model_config, false);
  assert.equal(dshInfo.can_inspect, true);
  assert.equal(dshInfo.mode, "custom_external");
  assert.equal(dshInfo.default_model, "deepseek-flash");
  assert.equal(dshInfo.base_url, "https://tokens-anywhere.com/v1");

  for (const roId of ["dsh", "cursor", "workbuddy", "codebuddy", "qoder", "amp", "auggie"]) {
    const info = engine.inspect(roId);
    assert.equal(info.supports_model_config, false);
    assert.equal(info.can_inspect, true);
    assert.throws(
      () =>
        engine.apply(roId, {
          base_url: "https://tokens-anywhere.com/v1",
          api_key: "sk-1",
          api_format: "openai-completions",
          default_model: "gpt-6.3-astra",
        }),
      (err: unknown) => err instanceof AgentConfigError && err.code === "unsupported_agent",
    );
  }
});

test("Vendor classification and numeric flagship ranking match dedicated vs general agents", () => {
  assert.equal(detectModelVendor("claude-opus-5-5"), "anthropic");
  assert.equal(detectModelVendor("gpt-6.3-astra"), "openai");
  assert.equal(detectModelVendor("gemini-4-carbon"), "google");
  assert.equal(detectModelVendor("deepseek-v4-pro"), "deepseek");
  assert.equal(detectModelVendor("kimi-k3.1-pro"), "moonshot");
  assert.equal(detectModelVendor("MiniMax-M4"), "minimax");
  assert.equal(detectModelVendor("qwen3-coder-plus"), "qwen");
  assert.equal(detectModelVendor("glm-5.3-flash"), "zhipu");

  const models = [
    { id: "claude-sonnet-5-5" },
    { id: "claude-opus-4-8" },
    { id: "claude-opus-5-5" },
    { id: "gpt-6.3-astra" },
    { id: "gemini-4-carbon" },
  ];
  assert.deepEqual(
    filterModelsForAgent("claude", models, { bestOnly: true }).map((m) => m.id),
    ["claude-opus-5-5", "claude-sonnet-5-5", "claude-opus-4-8"],
  );
  assert.deepEqual(
    filterModelsForAgent("codex", models, { bestOnly: true }).map((m) => m.id),
    ["gpt-6.3-astra"],
  );
  assert.equal(filterModelsForAgent("opencode", models, { bestOnly: true })[0]?.id, "claude-opus-5-5");
});

test("anywhere-cli offline config & profile subcommands end-to-end (no daemon required)", async (t) => {
  const { dataDir, homeDir } = makeTempRoot(t, "aa-anywhere-cli-");
  const claudeDir = path.join(homeDir, ".claude");
  const env = { ...process.env, HOME: homeDir, USERPROFILE: homeDir, CLAUDE_CONFIG_DIR: claudeDir };

  const invoke = async (args: string[]) => {
    let out = "";
    let err = "";
    const code = await runCli(["--data-dir", dataDir, "--json", ...args], {
      stdout: { write: (s: string) => { out += s; return true; } },
      stderr: { write: (s: string) => { err += s; return true; } },
      isTTY: false,
      env,
      installSignalHandlers: false,
    });
    return { code, out, err, json: out.trim() ? JSON.parse(out.trim()) : null };
  };

  // 1. profile add & profile list / show (never exposes plaintext API key)
  const added = await invoke([
    "profile",
    "add",
    "Team Relay",
    "--format",
    "anthropic-messages",
    "--url",
    "https://relay.example.com",
    "--key",
    "sk-cli-secret-9876",
    "--models",
    "claude-opus-5-5,claude-sonnet-5-5",
  ]);
  assert.equal(added.code, 0, added.err);
  assert.equal(added.json.ok, true);
  assert.equal(added.json.data.id, "team-relay");
  assert.equal(added.out.includes("sk-cli-secret-9876"), false);

  const listed = await invoke(["profile", "list"]);
  assert.equal(listed.code, 0);
  assert.equal(listed.json.data.profiles.length, 1);

  const shown = await invoke(["profile", "show", "Team Relay"]);
  assert.equal(shown.code, 0);
  assert.equal(shown.json.data.id, "team-relay");
  assert.equal(shown.out.includes("sk-cli-secret-9876"), false);

  // 2. config diff -> config apply -> config status -> config restore
  const diff = await invoke(["config", "diff", "claude", "--profile", "team-relay", "--best"]);
  assert.equal(diff.code, 0, diff.err);
  assert.equal(diff.json.data.would_change, true);
  assert.equal(diff.json.data.resolved_default_model, "claude-opus-5-5");

  const applied = await invoke(["config", "apply", "claude", "--profile", "team-relay", "--best"]);
  assert.equal(applied.code, 0, applied.err);
  assert.equal(applied.json.data.applied, true);
  assert.equal(applied.json.data.inspection.mode, "aa_profile");
  assert.equal(applied.json.data.inspection.default_model, "claude-opus-5-5");

  const status = await invoke(["config", "status", "claude"]);
  assert.equal(status.code, 0);
  assert.equal(status.json.data.mode, "aa_profile");

  const restored = await invoke(["config", "restore", "claude"]);
  assert.equal(restored.code, 0, restored.err);
  assert.equal(restored.json.data.inspection.mode, "unconfigured");

  // 3. config set (direct inline one-liner)
  const direct = await invoke([
    "config",
    "set",
    "claude",
    "--url",
    "https://direct.example.com",
    "--key",
    "sk-direct-1234",
    "--model",
    "claude-sonnet-5-5",
  ]);
  assert.equal(direct.code, 0, direct.err);
  assert.equal(direct.json.data.inspection.base_url, "https://direct.example.com");
  assert.equal(direct.json.data.inspection.default_model, "claude-sonnet-5-5");

  // 4. profile remove
  const removed = await invoke(["profile", "remove", "team-relay"]);
  assert.equal(removed.code, 0);
  assert.equal(removed.json.data.removed, true);
});

test("AA-managed localhost gateway profile (e.g. 127.0.0.1:3425) reports aa_profile instead of external_proxy, MiniMax restore ignores unrelated custom_provider blocks, and Kimi preserves legacy ~/.kimi/config.toml", (t) => {
  const { dataDir, homeDir } = makeTempRoot(t, "aa-agentcfg-localhost-");
  const engine = new AgentConfigEngine({ dataDir, homeDir, env: {}, tombstoneMs: 0 });

  // 1. AA-managed localhost profile must report `aa_profile` + `authHintForAgent().active === true`
  engine.upsertLocalProfile({
    name: "Local Magpie",
    default_api_key: "sk-local-magpie-key",
    endpoints: [
      { format: "anthropic-messages", base_url: "http://127.0.0.1:3425" },
      { format: "openai-responses", base_url: "http://127.0.0.1:3425/v1" },
      { format: "openai-completions", base_url: "http://127.0.0.1:3425/v1" },
      { format: "google-generative-ai", base_url: "http://127.0.0.1:3425/v1beta" },
    ],
    models: [
      { id: "claude-opus-5-5", format: "anthropic-messages" },
      { id: "gpt-6.3-astra", format: "openai-responses" },
      { id: "deepseek-v4.1-flash", format: "openai-completions" },
      { id: "gemini-4-carbon", format: "google-generative-ai" },
    ],
  });

  for (const agentId of ["claude", "codex", "opencode", "pi", "omp", "kimi", "minimax", "qwen", "goose", "copilot", "antigravity"]) {
    const applied = engine.apply(agentId, { profile_id: "local-magpie" });
    assert.equal(applied.inspection.mode, "aa_profile", `${agentId} must report aa_profile for AA-managed localhost gateway`);
    assert.equal(applied.inspection.proxy_url, null, `${agentId} must not flag AA-managed localhost gateway as external proxy`);
    assert.equal(applied.inspection.warning, null, `${agentId} must not attach proxy warning to AA-managed profile`);
    assert.equal(engine.authHintForAgent(agentId)?.active, true, `${agentId} authHint must be active for AA-managed localhost profile`);
  }

  // 2. MiniMax restore with an unrelated non-active custom_provider block must NOT misclassify as custom_external
  const mmDir = path.join(homeDir, ".minimax");
  mkdirSync(mmDir, { recursive: true });
  writeFileSync(
    path.join(mmDir, "config.yaml"),
    [
      "defaultModel: MiniMax-M4",
      "customProviders:",
      "  unused_backup:",
      "    baseURL: https://unused.example.com/v1",
      "    apiKey: sk-unused",
      "",
    ].join("\n"),
  );
  const mmEngine = new AgentConfigEngine({
    dataDir: makeTempRoot(t, "aa-mm-restore-").dataDir,
    homeDir,
    env: {},
    tombstoneMs: 0,
  });
  const mmInfo = mmEngine.inspect("minimax");
  assert.equal(mmInfo.mode, "official_auth", "inactive custom_provider block must not trigger custom_external");
  assert.equal(mmInfo.base_url, null);

  // 3. Kimi keeps honoring an existing legacy ~/.kimi/config.toml if ~/.kimi-code/config.toml does not exist
  const legacyHome = makeTempRoot(t, "aa-kimi-legacy-");
  const legacyKimiFile = path.join(legacyHome.homeDir, ".kimi", "config.toml");
  mkdirSync(path.dirname(legacyKimiFile), { recursive: true });
  writeFileSync(legacyKimiFile, 'default_model = "kimi-k2"\n', "utf8");
  const legacyEngine = new AgentConfigEngine({
    dataDir: legacyHome.dataDir,
    homeDir: legacyHome.homeDir,
    env: {},
    tombstoneMs: 0,
  });
  const legacyApplied = legacyEngine.apply("kimi", {
    base_url: "https://relay.example.com/v1",
    api_key: "sk-kimi",
    models: [{ id: "kimi-k3" }],
  });
  assert.deepEqual(legacyApplied.inspection.config_paths, [legacyKimiFile]);
  assert.equal(existsSync(path.join(legacyHome.homeDir, ".kimi-code", "config.toml")), false);
});
