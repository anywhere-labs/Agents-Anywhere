import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import { AGENT_CATALOG, resolveAgentLaunchSpec } from "../src/runtime/agents/agent-catalog.js";
import {
  CC_SWITCH_APPS,
  CcSwitchError,
  CcSwitchStore,
  ccSwitchAppOf,
  providerCapabilitiesForAgent,
  type CcSwitchApp,
} from "../src/runtime/agents/cc-switch.js";

function makeTempDir(t: test.TestContext, prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function findBinaryOnPath(name: string): string | null {
  try {
    const out = execFileSync(process.platform === "win32" ? "where" : "which", [name], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out.split(/\r?\n/u)[0] || null;
  } catch {
    return null;
  }
}

test("provider capabilities cover all 11 open/BYOK agents and reject unsupported formats or missing required models", (t) => {
  const expectedAgents = [
    "claude",
    "codex",
    "antigravity",
    "pi",
    "opencode",
    "minimax",
    "kilo",
    "kimi",
    "qwen",
    "goose",
    "copilot",
  ];
  assert.deepEqual(Object.keys(CC_SWITCH_APPS).sort(), [...expectedAgents].sort());
  for (const id of expectedAgents) {
    assert.ok(ccSwitchAppOf(id), `${id} should map to a provider app`);
    const caps = providerCapabilitiesForAgent(id);
    assert.ok(caps, `${id} should expose capabilities`);
    assert.ok(caps.supportedFormats.includes(caps.defaultFormat), `${id} defaultFormat must be in supportedFormats`);
  }
  for (const unsupported of ["gemini", "cursor", "auggie", "droid", "custom-agent"]) {
    assert.equal(ccSwitchAppOf(unsupported), undefined);
    assert.equal(providerCapabilitiesForAgent(unsupported), undefined);
  }

  const root = makeTempDir(t, "aa-providers-validate-");
  const store = new CcSwitchStore(path.join(root, ".cc-switch"), { homeDir: root, tombstoneMs: 0 });

  // Claude only accepts anthropic-messages
  assert.throws(
    () =>
      store.save("claude", {
        name: "Bad Format",
        baseUrl: "https://api.example.com",
        apiKey: "sk-1",
        apiFormat: "openai-completions",
      }),
    (err: unknown) => err instanceof CcSwitchError && err.reason === "provider_invalid",
  );

  // Copilot only accepts openai-completions / anthropic-messages, and requires a model
  assert.throws(
    () =>
      store.save("copilot", {
        name: "Missing Model",
        baseUrl: "https://api.example.com/v1",
        apiKey: "sk-1",
        apiFormat: "openai-completions",
      }),
    (err: unknown) => err instanceof CcSwitchError && err.reason === "provider_invalid",
  );
  assert.throws(
    () =>
      store.save("copilot", {
        name: "Unsupported GenAI",
        baseUrl: "https://api.example.com",
        apiKey: "sk-1",
        apiFormat: "google-generative-ai",
        model: "gemini-2.5-pro",
      }),
    (err: unknown) => err instanceof CcSwitchError && err.reason === "provider_invalid",
  );
});

test("Codex & Antigravity enhancements: Codex wire_api switching and AGY OpenAI multi-model switching", (t) => {
  const root = makeTempDir(t, "aa-providers-codex-agy-");
  const ccDir = path.join(root, ".cc-switch");
  const codexHome = path.join(root, ".codex");
  const agyConfigPath = path.join(root, ".gemini", "config", "config.json");
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(path.dirname(agyConfigPath), { recursive: true });
  writeFileSync(path.join(codexHome, "config.toml"), 'sandbox_mode = "workspace-write"\n');
  writeFileSync(agyConfigPath, JSON.stringify({ userSettings: { theme: "dark" } }, null, 2));

  const store = new CcSwitchStore(ccDir, { codexHome, agyConfigPath, tombstoneMs: 0 });

  // Codex with openai-completions -> wire_api = "chat"
  const codexChat = store.save("codex", {
    name: "Chat Relay",
    baseUrl: "https://relay.example.com/v1",
    apiKey: "sk-codex-chat",
    apiFormat: "openai-completions",
    model: "gpt-4o",
  });
  assert.equal(codexChat.apiFormat, "openai-completions");
  store.switch("codex", codexChat.id);
  const toml1 = readFileSync(path.join(codexHome, "config.toml"), "utf8");
  assert.match(toml1, /wire_api = "chat"/);
  assert.match(toml1, /model = "gpt-4o"/);
  assert.match(toml1, /sandbox_mode = "workspace-write"/);

  // Edit active Codex provider to openai-responses -> wire_api = "responses"
  const codexResp = store.save(
    "codex",
    {
      name: "Responses Relay",
      baseUrl: "https://relay.example.com/v1",
      apiFormat: "openai-responses",
      model: "gpt-5.4",
    },
    codexChat.id,
  );
  assert.equal(codexResp.apiFormat, "openai-responses");
  const toml2 = readFileSync(path.join(codexHome, "config.toml"), "utf8");
  assert.match(toml2, /wire_api = "responses"/);
  assert.match(toml2, /model = "gpt-5\.4"/);

  // Antigravity with openai-completions + multiple models
  const agyOpenAi = store.save("agy", {
    name: "OpenAI Gateway",
    baseUrl: "https://gw.example.com/v1",
    apiKey: "sk-agy-oai",
    apiFormat: "openai-completions",
    model: "gpt-5.4",
    models: ["gpt-5.4", "claude-sonnet-4-5", "gpt-5.4"],
  });
  assert.equal(agyOpenAi.apiFormat, "openai-completions");
  assert.deepEqual(agyOpenAi.models, ["gpt-5.4", "claude-sonnet-4-5"]);

  store.switch("agy", agyOpenAi.id);
  const agyCfg = JSON.parse(readFileSync(agyConfigPath, "utf8"));
  assert.deepEqual(agyCfg.userSettings, { theme: "dark" });
  assert.equal(agyCfg.gateway.enabled, true);
  assert.equal(agyCfg.gateway.url, "https://gw.example.com/v1");
  assert.equal(agyCfg.gateway.apiKey, "sk-agy-oai");
  assert.equal(agyCfg.gateway.wireProtocol, "openai");
  assert.deepEqual(agyCfg.models, {
    default: "gpt-5.4",
    available: ["gpt-5.4", "claude-sonnet-4-5"],
  });

  // Revert AGY to official -> clears gateway & models while keeping userSettings
  store.switch("agy", null);
  const agyOfficial = JSON.parse(readFileSync(agyConfigPath, "utf8"));
  assert.deepEqual(agyOfficial.userSettings, { theme: "dark" });
  assert.equal("gateway" in agyOfficial, false);
  assert.equal("models" in agyOfficial, false);
});

test("Pi: preserves existing user providers/settings, rich CC Switch Pi metadata, and restores default on revert", (t) => {
  const root = makeTempDir(t, "aa-providers-pi-");
  const ccDir = path.join(root, ".cc-switch");
  const piAgentDir = path.join(root, ".pi", "agent");
  mkdirSync(piAgentDir, { recursive: true });

  writeFileSync(
    path.join(piAgentDir, "models.json"),
    JSON.stringify(
      {
        providers: {
          "user-local": {
            baseUrl: "http://127.0.0.1:11434/v1",
            api: "openai-completions",
            models: [{ id: "qwen2.5-coder", name: "Qwen Local" }],
          },
        },
      },
      null,
      2,
    ),
  );
  writeFileSync(
    path.join(piAgentDir, "settings.json"),
    JSON.stringify({ theme: "dark", defaultProvider: "user-local", defaultModel: "qwen2.5-coder" }, null, 2),
  );

  const store = new CcSwitchStore(ccDir, { piAgentDir, tombstoneMs: 0 });
  const saved = store.save("pi", {
    name: "Tokens Anywhere",
    baseUrl: "https://ta.example.com/v1",
    apiKey: "sk-pi-1",
    apiFormat: "openai-responses",
    model: "gpt-5.4",
    models: ["gpt-5.4", "claude-sonnet-4-5"],
  });
  assert.equal(saved.apiFormat, "openai-responses");
  assert.deepEqual(saved.models, ["gpt-5.4", "claude-sonnet-4-5"]);

  // Inject an existing rich CC Switch `pi` row to ensure reading & switching preserves custom model fields
  const db = new DatabaseSync(store.dbPath);
  db.prepare(
    "INSERT INTO providers (id, app_type, name, settings_config, is_current) VALUES ('cc-rich-pi', 'pi', 'Rich Pi', ?, 0)",
  ).run(
    JSON.stringify({
      name: "Rich Pi",
      baseUrl: "https://rich.example.com/v1",
      api: "anthropic-messages",
      apiKey: "sk-rich",
      models: [{ id: "claude-opus-4-5", name: "Opus 4.5", reasoning: true, contextWindow: 200000 }],
    }),
  );
  db.close();

  const listed = store.list("pi");
  const rich = listed.providers.find((p) => p.id === "cc-rich-pi")!;
  assert.equal(rich.apiFormat, "anthropic-messages");
  assert.equal(rich.model, "claude-opus-4-5");
  assert.deepEqual(rich.models, ["claude-opus-4-5"]);

  // Switch to saved provider
  store.switch("pi", saved.id);
  const models1 = JSON.parse(readFileSync(path.join(piAgentDir, "models.json"), "utf8"));
  const settings1 = JSON.parse(readFileSync(path.join(piAgentDir, "settings.json"), "utf8"));
  assert.ok(models1.providers["user-local"], "unrelated provider preserved");
  assert.equal(models1.providers["aa-active"].baseUrl, "https://ta.example.com/v1");
  assert.equal(models1.providers["aa-active"].api, "openai-responses");
  assert.equal(models1.providers["aa-active"].apiKey, "sk-pi-1");
  assert.deepEqual(
    models1.providers["aa-active"].models.map((m: { id: string }) => m.id),
    ["gpt-5.4", "claude-sonnet-4-5"],
  );
  assert.equal(settings1.theme, "dark");
  assert.equal(settings1.defaultProvider, "aa-active");
  assert.equal(settings1.defaultModel, "gpt-5.4");

  // Switch to rich CC Switch row -> preserves contextWindow & reasoning
  store.switch("pi", "cc-rich-pi");
  const modelsRich = JSON.parse(readFileSync(path.join(piAgentDir, "models.json"), "utf8"));
  assert.equal(modelsRich.providers["aa-active"].models[0].contextWindow, 200000);
  assert.equal(modelsRich.providers["aa-active"].models[0].reasoning, true);

  // Revert to official/native -> removes aa-active and restores user-local defaults
  store.switch("pi", null);
  const models2 = JSON.parse(readFileSync(path.join(piAgentDir, "models.json"), "utf8"));
  const settings2 = JSON.parse(readFileSync(path.join(piAgentDir, "settings.json"), "utf8"));
  assert.equal("aa-active" in models2.providers, false);
  assert.ok(models2.providers["user-local"]);
  assert.equal(settings2.theme, "dark");
  assert.equal(settings2.defaultProvider, "user-local");
  assert.equal(settings2.defaultModel, "qwen2.5-coder");
});

test("OpenCode & Kilo: patches opencode.json / kilo.json preserving user config and restoring defaults", (t) => {
  const root = makeTempDir(t, "aa-providers-oc-kilo-");
  const ccDir = path.join(root, ".cc-switch");
  const opencodeConfigPath = path.join(root, ".config", "opencode", "opencode.json");
  const kiloConfigPath = path.join(root, ".config", "kilo", "kilo.json");
  mkdirSync(path.dirname(opencodeConfigPath), { recursive: true });
  mkdirSync(path.dirname(kiloConfigPath), { recursive: true });

  writeFileSync(
    opencodeConfigPath,
    JSON.stringify(
      {
        theme: "catppuccin",
        model: "anthropic/claude-sonnet-4-5",
        provider: { local: { npm: "@ai-sdk/openai-compatible", options: { baseURL: "http://127.0.0.1:8080/v1" } } },
      },
      null,
      2,
    ),
  );
  writeFileSync(
    kiloConfigPath,
    JSON.stringify({ autoupdate: false, model: "kilo/default-model" }, null, 2),
  );

  const store = new CcSwitchStore(ccDir, { opencodeConfigPath, kiloConfigPath, tombstoneMs: 0 });

  // OpenCode
  const oc = store.save("opencode", {
    name: "Anthropic Proxy",
    baseUrl: "https://anth.example.com",
    apiKey: "sk-oc-1",
    apiFormat: "anthropic-messages",
    model: "claude-sonnet-4-5",
    models: ["claude-sonnet-4-5", "claude-opus-4-5"],
  });
  store.switch("opencode", oc.id);
  const ocLive = JSON.parse(readFileSync(opencodeConfigPath, "utf8"));
  assert.equal(ocLive.theme, "catppuccin");
  assert.ok(ocLive.provider.local);
  assert.equal(ocLive.model, "aa-active/claude-sonnet-4-5");
  assert.equal(ocLive.provider["aa-active"].npm, "@ai-sdk/anthropic");
  assert.equal(ocLive.provider["aa-active"].options.baseURL, "https://anth.example.com");
  assert.equal(ocLive.provider["aa-active"].options.apiKey, "sk-oc-1");
  assert.deepEqual(Object.keys(ocLive.provider["aa-active"].models), ["claude-sonnet-4-5", "claude-opus-4-5"]);

  store.switch("opencode", null);
  const ocRestored = JSON.parse(readFileSync(opencodeConfigPath, "utf8"));
  assert.equal("aa-active" in ocRestored.provider, false);
  assert.ok(ocRestored.provider.local);
  assert.equal(ocRestored.model, "anthropic/claude-sonnet-4-5");

  // Kilo
  const kilo = store.save("kilo", {
    name: "OpenAI Responses",
    baseUrl: "https://oai.example.com/v1",
    apiKey: "sk-kilo-1",
    apiFormat: "openai-responses",
    model: "gpt-5.4",
  });
  store.switch("kilo", kilo.id);
  const kiloLive = JSON.parse(readFileSync(kiloConfigPath, "utf8"));
  assert.equal(kiloLive.autoupdate, false);
  assert.equal(kiloLive.model, "aa-active/gpt-5.4");
  assert.equal(kiloLive.provider["aa-active"].npm, "@ai-sdk/openai");

  store.switch("kilo", null);
  const kiloRestored = JSON.parse(readFileSync(kiloConfigPath, "utf8"));
  assert.equal(kiloRestored.autoupdate, false);
  assert.equal(kiloRestored.model, "kilo/default-model");
  assert.equal("provider" in kiloRestored, false);
});

test("MiniMax Code: patches ~/.minimax/config.yaml with custom_provider.aa-active and custom_provider: defaultModel prefix", (t) => {
  const root = makeTempDir(t, "aa-providers-minimax-");
  const ccDir = path.join(root, ".cc-switch");
  const minimaxConfigPath = path.join(root, ".minimax", "config.yaml");
  mkdirSync(path.dirname(minimaxConfigPath), { recursive: true });

  writeFileSync(
    minimaxConfigPath,
    [
      "# user config",
      "defaultModel: minimax/MiniMax-M2.7",
      "custom_provider:",
      "  user_box:",
      "    name: User Box",
      "    kind: custom",
      "    enabled: true",
      "    api: openai-completions",
      "mcpServers:",
      "  demo:",
      "    command: echo",
      "",
    ].join("\n"),
  );

  const store = new CcSwitchStore(ccDir, { minimaxConfigPath, tombstoneMs: 0 });
  const mm = store.save("minimax", {
    name: "Claude Relay",
    baseUrl: "https://relay.example.com",
    apiKey: "sk-mm-1",
    apiFormat: "anthropic-messages",
    model: "claude-sonnet-4-5",
    models: ["claude-sonnet-4-5", "claude-opus-4-5"],
  });

  store.switch("minimax", mm.id);
  const yaml1 = readFileSync(minimaxConfigPath, "utf8");
  assert.match(yaml1, /^defaultModel: "?custom_provider:aa-active\/claude-sonnet-4-5"?$/m);
  assert.match(yaml1, /user_box:/);
  assert.match(yaml1, /mcpServers:\n\s+demo:/);
  assert.match(yaml1, /aa-active:/);
  assert.match(yaml1, /kind: custom/);
  assert.match(yaml1, /api: anthropic-messages/);
  assert.match(yaml1, /apiKey: sk-mm-1/);
  assert.match(yaml1, /baseURL: "?https:\/\/relay\.example\.com"?/);
  assert.match(yaml1, /claude-opus-4-5:/);

  // Edit active provider -> live YAML updates immediately
  store.save(
    "minimax",
    {
      name: "OpenAI Relay",
      baseUrl: "https://oai.example.com/v1",
      apiFormat: "openai-completions",
      model: "gpt-4o",
      models: ["gpt-4o"],
    },
    mm.id,
  );
  const yamlEdited = readFileSync(minimaxConfigPath, "utf8");
  assert.match(yamlEdited, /^defaultModel: "?custom_provider:aa-active\/gpt-4o"?$/m);
  assert.match(yamlEdited, /api: openai-completions/);
  assert.match(yamlEdited, /apiKey: sk-mm-1/, "existing key retained");

  // Revert -> removes aa-active, restores original defaultModel, preserves user_box & mcpServers
  store.switch("minimax", null);
  const yamlRestored = readFileSync(minimaxConfigPath, "utf8");
  assert.match(yamlRestored, /^defaultModel: "?minimax\/MiniMax-M2\.7"?$/m);
  assert.doesNotMatch(yamlRestored, /aa-active:/);
  assert.match(yamlRestored, /user_box:/);
  assert.match(yamlRestored, /mcpServers:\n\s+demo:/);
});

test("Kimi Code: patches ~/.kimi-code/config.toml preserving user providers/sections and restores default_model", (t) => {
  const root = makeTempDir(t, "aa-providers-kimi-");
  const ccDir = path.join(root, ".cc-switch");
  const kimiConfigPath = path.join(root, ".kimi-code", "config.toml");
  mkdirSync(path.dirname(kimiConfigPath), { recursive: true });

  writeFileSync(
    kimiConfigPath,
    [
      'default_model = "kimi-code/kimi-for-coding"',
      "",
      "[providers.kimi-code]",
      'type = "kimi"',
      'base_url = "https://api.kimi.com/coding/v1"',
      "",
      "[mcp.client]",
      "tool_call_timeout_ms = 60000",
      "",
    ].join("\n"),
  );

  const store = new CcSwitchStore(ccDir, { kimiConfigPath, tombstoneMs: 0 });
  const km = store.save("kimi", {
    name: "Gateway",
    baseUrl: "https://gw.example.com/v1",
    apiKey: "sk-kimi-1",
    apiFormat: "openai-responses",
    model: "gpt-5.4",
    models: ["gpt-5.4", "o3"],
  });

  store.switch("kimi", km.id);
  const toml1 = readFileSync(kimiConfigPath, "utf8");
  assert.match(toml1, /^default_model = "aa-active\/gpt-5\.4"$/m);
  assert.match(toml1, /\[providers\.kimi-code\]/);
  assert.match(toml1, /\[mcp\.client\]\ntool_call_timeout_ms = 60000/);
  assert.match(toml1, /\[providers\.aa-active\]/);
  assert.match(toml1, /type = "openai_responses"/);
  assert.match(toml1, /api_key = "sk-kimi-1"/);
  assert.match(toml1, /\[models\."aa-active\/gpt-5\.4"\]/);
  assert.match(toml1, /\[models\."aa-active\/o3"\]/);

  // Revert -> clears aa-active provider & models, restores original default_model
  store.switch("kimi", null);
  const toml2 = readFileSync(kimiConfigPath, "utf8");
  assert.match(toml2, /^default_model = "kimi-code\/kimi-for-coding"$/m);
  assert.doesNotMatch(toml2, /aa-active/);
  assert.match(toml2, /\[providers\.kimi-code\]/);
  assert.match(toml2, /\[mcp\.client\]/);
});

test("Qwen Code, Goose, and Copilot: config sync + activeLaunchEnv + resolveAgentLaunchSpec precedence", (t) => {
  const root = makeTempDir(t, "aa-providers-env-");
  const ccDir = path.join(root, ".cc-switch");
  const qwenDir = path.join(root, ".qwen");
  const gooseConfigDir = path.join(root, ".config", "goose");
  mkdirSync(qwenDir, { recursive: true });
  mkdirSync(gooseConfigDir, { recursive: true });

  writeFileSync(
    path.join(qwenDir, "settings.json"),
    JSON.stringify(
      {
        security: { auth: { selectedType: "qwen-oauth" } },
        model: { name: "qwen3-coder" },
        modelProviders: {
          openai: [{ id: "user-oai", name: "User Model", baseUrl: "https://user.example/v1", envKey: "USER_KEY" }],
        },
      },
      null,
      2,
    ),
  );
  writeFileSync(path.join(qwenDir, ".env"), "USER_KEY=keep-me\n");
  writeFileSync(
    path.join(gooseConfigDir, "config.yaml"),
    ["GOOSE_PROVIDER: openai", "GOOSE_MODEL: gpt-4o", "extensions:", "  developer:", "    enabled: true", ""].join("\n"),
  );

  const store = new CcSwitchStore(ccDir, { qwenDir, gooseConfigDir, tombstoneMs: 0 });

  // ── Qwen ──
  const qw = store.save("qwen", {
    name: "Qwen Relay",
    baseUrl: "https://qw.example.com/v1",
    apiKey: "sk-qwen-1",
    apiFormat: "openai-completions",
    model: "qwen-max",
    models: ["qwen-max", "qwen-plus"],
  });
  store.switch("qwen", qw.id);
  const qwenSettings = JSON.parse(readFileSync(path.join(qwenDir, "settings.json"), "utf8"));
  assert.equal(qwenSettings.security.auth.selectedType, "openai");
  assert.equal(qwenSettings.model.name, "qwen-max");
  assert.equal(qwenSettings.modelProviders.openai.length, 3, "keeps user-oai + adds 2 AA models");
  assert.equal(qwenSettings.modelProviders.openai[0].id, "user-oai");
  assert.match(readFileSync(path.join(qwenDir, ".env"), "utf8"), /USER_KEY=keep-me/);
  assert.match(readFileSync(path.join(qwenDir, ".env"), "utf8"), /AA_QWEN_API_KEY="sk-qwen-1"/);
  assert.deepEqual(store.activeLaunchEnv("qwen"), { AA_QWEN_API_KEY: "sk-qwen-1" });

  store.switch("qwen", null);
  const qwenRestored = JSON.parse(readFileSync(path.join(qwenDir, "settings.json"), "utf8"));
  assert.equal(qwenRestored.security.auth.selectedType, "qwen-oauth");
  assert.equal(qwenRestored.model.name, "qwen3-coder");
  assert.deepEqual(
    qwenRestored.modelProviders.openai.map((m: { id: string }) => m.id),
    ["user-oai"],
  );
  assert.doesNotMatch(readFileSync(path.join(qwenDir, ".env"), "utf8"), /AA_QWEN_API_KEY/);
  assert.match(readFileSync(path.join(qwenDir, ".env"), "utf8"), /USER_KEY=keep-me/);
  assert.equal(store.activeLaunchEnv("qwen"), undefined);

  // ── Goose ──
  const gs = store.save("goose", {
    name: "Goose Anth",
    baseUrl: "https://anth.example.com",
    apiKey: "sk-goose-1",
    apiFormat: "anthropic-messages",
    model: "claude-sonnet-4-5",
    models: ["claude-sonnet-4-5", "claude-haiku-4-5"],
  });
  store.switch("goose", gs.id);
  const gooseCustomPath = path.join(gooseConfigDir, "custom_providers", "aa-active.json");
  assert.equal(existsSync(gooseCustomPath), true);
  const gooseCustom = JSON.parse(readFileSync(gooseCustomPath, "utf8"));
  assert.equal(gooseCustom.engine, "anthropic");
  assert.equal(gooseCustom.api_key_env, "AA_GOOSE_API_KEY");
  assert.equal(gooseCustom.models.length, 2);
  const gooseYaml1 = readFileSync(path.join(gooseConfigDir, "config.yaml"), "utf8");
  assert.match(gooseYaml1, /^GOOSE_PROVIDER: aa-active$/m);
  assert.match(gooseYaml1, /^GOOSE_MODEL: claude-sonnet-4-5$/m);
  assert.match(gooseYaml1, /extensions:\n\s+developer:/);
  assert.deepEqual(store.activeLaunchEnv("goose"), {
    AA_GOOSE_API_KEY: "sk-goose-1",
    GOOSE_PROVIDER: "aa-active",
    GOOSE_MODEL: "claude-sonnet-4-5",
  });

  store.switch("goose", null);
  assert.equal(existsSync(gooseCustomPath), false);
  const gooseYaml2 = readFileSync(path.join(gooseConfigDir, "config.yaml"), "utf8");
  assert.match(gooseYaml2, /^GOOSE_PROVIDER: openai$/m);
  assert.match(gooseYaml2, /^GOOSE_MODEL: gpt-4o$/m);
  assert.equal(store.activeLaunchEnv("goose"), undefined);

  // ── Copilot (pure launch env) + resolveAgentLaunchSpec fingerprint & user-env precedence ──
  const cp = store.save("copilot", {
    name: "Copilot BYOK",
    baseUrl: "https://byok.example.com/v1",
    apiKey: "sk-cp-1",
    apiFormat: "anthropic-messages",
    model: "claude-sonnet-4-5",
  });
  store.switch("copilot", cp.id);
  const cpEnv = store.activeLaunchEnv("copilot");
  assert.deepEqual(cpEnv, {
    COPILOT_PROVIDER_TYPE: "anthropic",
    COPILOT_PROVIDER_BASE_URL: "https://byok.example.com/v1",
    COPILOT_PROVIDER_API_KEY: "sk-cp-1",
    COPILOT_MODEL: "claude-sonnet-4-5",
  });

  const specOff = resolveAgentLaunchSpec({
    agentId: "copilot",
    catalog: AGENT_CATALOG,
    config: null,
    custom: null,
    installed: true,
    program: "/usr/local/bin/copilot",
  });
  const specOn = resolveAgentLaunchSpec({
    agentId: "copilot",
    catalog: AGENT_CATALOG,
    config: {
      agentId: "copilot",
      enabled: true,
      command: null,
      args: null,
      env: { COPILOT_MODEL: "user-override-model" },
      gateway: null,
      providerId: null,
      scratchDirs: null,
      agyAppDataDir: null,
      autoTitle: null,
      updatedAt: "2026-01-01T00:00:00Z",
    },
    custom: null,
    installed: true,
    program: "/usr/local/bin/copilot",
    providerEnv: cpEnv,
  });
  assert.ok(specOff.ok && specOn.ok);
  assert.notEqual(specOff.spec.fingerprint, specOn.spec.fingerprint, "fingerprint changes when provider env changes");
  assert.equal(specOn.spec.env.COPILOT_PROVIDER_API_KEY, "sk-cp-1");
  assert.equal(specOn.spec.env.COPILOT_MODEL, "user-override-model", "explicit user env override takes precedence");

  store.switch("copilot", null);
  assert.equal(store.activeLaunchEnv("copilot"), undefined);
});

test("Real CLI isolated verification: mcode, kimi, and opencode parse AA-generated configs natively", (t) => {
  const mcodeBin = findBinaryOnPath("mcode");
  const kimiBin = findBinaryOnPath("kimi");
  const opencodeBin = findBinaryOnPath("opencode");

  if (!mcodeBin && !kimiBin && !opencodeBin) {
    t.skip("none of mcode, kimi, opencode installed on PATH");
    return;
  }

  // 1. MiniMax Code (`mcode provider list --json`)
  if (mcodeBin) {
    const tmpHome = makeTempDir(t, "aa-live-mcode-");
    const store = new CcSwitchStore(path.join(tmpHome, ".cc-switch"), {
      homeDir: tmpHome,
      minimaxConfigPath: path.join(tmpHome, ".minimax", "config.yaml"),
      tombstoneMs: 0,
    });
    const mm = store.save("minimax", {
      name: "Live Test Relay",
      baseUrl: "https://relay.example.com/v1",
      apiKey: "sk-live-mm",
      apiFormat: "openai-completions",
      model: "gpt-4o",
    });
    store.switch("minimax", mm.id);
    const rawOn = execFileSync(mcodeBin, ["provider", "list", "--json"], {
      encoding: "utf8",
      env: { ...process.env, HOME: tmpHome },
      timeout: 15_000,
    });
    const parsedOn = JSON.parse(rawOn) as {
      providers?: Array<{
        providerId?: string;
        active?: boolean;
        models?: Array<{ modelId?: string; selected?: boolean }>;
      }>;
    };
    const found = parsedOn.providers?.find((p) => p.providerId === "custom_provider:aa-active");
    assert.ok(found, `mcode should list custom_provider:aa-active, got: ${rawOn}`);
    assert.equal(found.active, true, "mcode should mark aa-active as active");
    assert.equal(
      found.models?.some((m) => m.modelId === "gpt-4o" && m.selected === true),
      true,
      "mcode should mark gpt-4o as selected",
    );

    store.switch("minimax", null);
    const rawOff = execFileSync(mcodeBin, ["provider", "list", "--json"], {
      encoding: "utf8",
      env: { ...process.env, HOME: tmpHome },
      timeout: 15_000,
    });
    const parsedOff = JSON.parse(rawOff) as {
      providers?: Array<{ providerId?: string; active?: boolean }>;
    };
    const stillPresent = parsedOff.providers?.find((p) => p.providerId === "custom_provider:aa-active");
    assert.equal(stillPresent, undefined, "mcode should remove aa-active after switching back to official");
  }

  // 2. Kimi Code (`kimi provider list --json`)
  if (kimiBin) {
    const tmpHome = makeTempDir(t, "aa-live-kimi-");
    const kimiHome = path.join(tmpHome, "kimi-home");
    const store = new CcSwitchStore(path.join(tmpHome, ".cc-switch"), {
      homeDir: tmpHome,
      kimiConfigPath: path.join(kimiHome, "config.toml"),
      tombstoneMs: 0,
    });
    const km = store.save("kimi", {
      name: "Live Kimi Relay",
      baseUrl: "https://relay.example.com/v1",
      apiKey: "sk-live-kimi",
      apiFormat: "openai-completions",
      model: "gpt-4o",
    });
    store.switch("kimi", km.id);
    const rawOn = execFileSync(kimiBin, ["provider", "list", "--json"], {
      encoding: "utf8",
      env: { ...process.env, HOME: tmpHome, KIMI_CODE_HOME: kimiHome },
      timeout: 15_000,
    });
    assert.match(rawOn, /aa-active/, `kimi provider list should recognize aa-active, got: ${rawOn}`);
    assert.match(rawOn, /gpt-4o/, `kimi provider list should include configured model, got: ${rawOn}`);

    store.switch("kimi", null);
    const rawOff = execFileSync(kimiBin, ["provider", "list", "--json"], {
      encoding: "utf8",
      env: { ...process.env, HOME: tmpHome, KIMI_CODE_HOME: kimiHome },
      timeout: 15_000,
    });
    assert.doesNotMatch(rawOff, /aa-active/, "kimi should remove aa-active after switching back to official");
  }

  // 3. OpenCode (`opencode models aa-active`)
  if (opencodeBin) {
    const tmpHome = makeTempDir(t, "aa-live-opencode-");
    const xdgConfig = path.join(tmpHome, ".config");
    const store = new CcSwitchStore(path.join(tmpHome, ".cc-switch"), {
      homeDir: tmpHome,
      opencodeConfigPath: path.join(xdgConfig, "opencode", "opencode.json"),
      tombstoneMs: 0,
    });
    const oc = store.save("opencode", {
      name: "Live OC Relay",
      baseUrl: "https://relay.example.com/v1",
      apiKey: "sk-live-oc",
      apiFormat: "openai-completions",
      model: "deepseek-r1",
      models: ["deepseek-r1", "qwen3-coder"],
    });
    store.switch("opencode", oc.id);
    let out: string;
    try {
      out = execFileSync(opencodeBin, ["models", "aa-active"], {
        encoding: "utf8",
        env: { ...process.env, HOME: tmpHome, XDG_CONFIG_HOME: xdgConfig },
        timeout: 15_000,
      });
    } catch {
      out = execFileSync(opencodeBin, ["models"], {
        encoding: "utf8",
        env: { ...process.env, HOME: tmpHome, XDG_CONFIG_HOME: xdgConfig },
        timeout: 15_000,
      });
    }
    assert.match(out, /aa-active\/deepseek-r1/, `opencode should list aa-active/deepseek-r1, got: ${out}`);
    assert.match(out, /aa-active\/qwen3-coder/, `opencode should list aa-active/qwen3-coder, got: ${out}`);
  }
});

test("Model Gateway: modelSpecs display names and reasoning effort write natively for all 7 capable agents", (t) => {
  const tmpHome = makeTempDir(t, "aa-model-specs-");
  const claudeDir = path.join(tmpHome, ".claude");
  const codexHome = path.join(tmpHome, ".codex");
  const piAgentDir = path.join(tmpHome, ".pi", "agent");
  const opencodePath = path.join(tmpHome, ".config", "opencode", "opencode.json");
  const kiloPath = path.join(tmpHome, ".config", "kilo", "kilo.json");
  const minimaxPath = path.join(tmpHome, ".minimax", "config.yaml");
  const qwenDir = path.join(tmpHome, ".qwen");

  const store = new CcSwitchStore(path.join(tmpHome, ".cc-switch"), {
    homeDir: tmpHome,
    claudeDir,
    codexHome,
    piAgentDir,
    opencodeConfigPath: opencodePath,
    kiloConfigPath: kiloPath,
    minimaxConfigPath: minimaxPath,
    qwenDir,
    tombstoneMs: 0,
  });

  // 1. Claude Code: effortLevel for high/minimal and MAX_THINKING_TOKENS="0" for off, cleared on official switch
  const claudeHigh = store.save("claude", {
    name: "Claude High",
    baseUrl: "https://relay.example.com/anthropic",
    apiKey: "sk-claude-1",
    model: "claude-opus-4-6",
    modelSpecs: [{ id: "claude-opus-4-6", name: "Opus 4.6", reasoning: "high" }],
  });
  store.switch("claude", claudeHigh.id);
  let claudeLive = JSON.parse(readFileSync(path.join(claudeDir, "settings.json"), "utf8")) as Record<string, unknown>;
  assert.equal(claudeLive.effortLevel, "high");
  assert.equal((claudeLive.env as Record<string, unknown>).MAX_THINKING_TOKENS, undefined);

  store.save(
    "claude",
    {
      name: "Claude Minimal",
      baseUrl: "https://relay.example.com/anthropic",
      model: "claude-sonnet-4-6",
      modelSpecs: [{ id: "claude-sonnet-4-6", reasoning: "minimal" }],
    },
    claudeHigh.id,
  );
  claudeLive = JSON.parse(readFileSync(path.join(claudeDir, "settings.json"), "utf8")) as Record<string, unknown>;
  assert.equal(claudeLive.effortLevel, "low", "minimal maps to Claude effortLevel=low");

  store.save(
    "claude",
    {
      name: "Claude Off",
      baseUrl: "https://relay.example.com/anthropic",
      model: "claude-sonnet-4-6",
      modelSpecs: [{ id: "claude-sonnet-4-6", reasoning: "off" }],
    },
    claudeHigh.id,
  );
  claudeLive = JSON.parse(readFileSync(path.join(claudeDir, "settings.json"), "utf8")) as Record<string, unknown>;
  assert.equal(claudeLive.effortLevel, undefined);
  assert.equal((claudeLive.env as Record<string, unknown>).MAX_THINKING_TOKENS, "0");

  store.switch("claude", null);
  claudeLive = JSON.parse(readFileSync(path.join(claudeDir, "settings.json"), "utf8")) as Record<string, unknown>;
  assert.equal(claudeLive.effortLevel, undefined);
  assert.equal((claudeLive.env as Record<string, unknown>)?.MAX_THINKING_TOKENS, undefined);

  // 2. Codex: model_reasoning_effort written for minimal/low/medium/high, omitted for off, cleared on official switch
  const codexP = store.save("codex", {
    name: "Codex High",
    baseUrl: "https://relay.example.com/v1",
    apiKey: "sk-codex-1",
    apiFormat: "openai-responses",
    model: "gpt-5.4",
    modelSpecs: [{ id: "gpt-5.4", reasoning: "high" }],
  });
  store.switch("codex", codexP.id);
  let codexToml = readFileSync(path.join(codexHome, "config.toml"), "utf8");
  assert.match(codexToml, /model_reasoning_effort = "high"/);
  assert.equal(store.get("codex", codexP.id)?.modelSpecs?.[0]?.reasoning, "high");

  store.save(
    "codex",
    {
      name: "Codex Off",
      baseUrl: "https://relay.example.com/v1",
      apiFormat: "openai-responses",
      model: "gpt-5.4",
      modelSpecs: [{ id: "gpt-5.4", reasoning: "off" }],
    },
    codexP.id,
  );
  codexToml = readFileSync(path.join(codexHome, "config.toml"), "utf8");
  assert.doesNotMatch(codexToml, /model_reasoning_effort/);

  store.switch("codex", null);
  codexToml = readFileSync(path.join(codexHome, "config.toml"), "utf8");
  assert.doesNotMatch(codexToml, /model_reasoning_effort/);

  // 3. Pi: models[].name, models[].reasoning, and settings.json defaultThinkingLevel stashed/restored
  mkdirSync(piAgentDir, { recursive: true });
  writeFileSync(
    path.join(piAgentDir, "settings.json"),
    JSON.stringify({ defaultProvider: "anthropic", defaultModel: "claude-orig", defaultThinkingLevel: "low" }, null, 2),
  );
  const piP = store.save("pi", {
    name: "Pi Gateway",
    baseUrl: "https://relay.example.com/v1",
    apiKey: "sk-pi-1",
    apiFormat: "openai-completions",
    model: "m-reason",
    models: ["m-reason", "m-fast"],
    modelSpecs: [
      { id: "m-reason", name: "Deep Thinker", reasoning: "high" },
      { id: "m-fast", name: "Fast Model", reasoning: "off" },
    ],
  });
  store.switch("pi", piP.id);
  const piModelsLive = JSON.parse(readFileSync(path.join(piAgentDir, "models.json"), "utf8")) as {
    providers: { "aa-active": { models: Array<{ id: string; name: string; reasoning?: boolean }> } };
  };
  assert.deepEqual(piModelsLive.providers["aa-active"].models, [
    { id: "m-reason", name: "Deep Thinker", reasoning: true },
    { id: "m-fast", name: "Fast Model", reasoning: false },
  ]);
  let piSettingsLive = JSON.parse(readFileSync(path.join(piAgentDir, "settings.json"), "utf8")) as Record<string, unknown>;
  assert.equal(piSettingsLive.defaultThinkingLevel, "high");

  // Pi supports native xhigh and max thinking levels
  store.save(
    "pi",
    {
      name: "Pi Gateway",
      baseUrl: "https://relay.example.com/v1",
      apiFormat: "openai-completions",
      model: "m-reason",
      models: ["m-reason", "m-fast"],
      modelSpecs: [
        { id: "m-reason", name: "Deep Thinker", reasoning: "xhigh" },
        { id: "m-fast", name: "Fast Model", reasoning: "max" },
      ],
    },
    piP.id,
  );
  piSettingsLive = JSON.parse(readFileSync(path.join(piAgentDir, "settings.json"), "utf8")) as Record<string, unknown>;
  assert.equal(piSettingsLive.defaultThinkingLevel, "xhigh");
  store.save(
    "pi",
    {
      name: "Pi Gateway",
      baseUrl: "https://relay.example.com/v1",
      apiFormat: "openai-completions",
      model: "m-fast",
      models: ["m-reason", "m-fast"],
      modelSpecs: [
        { id: "m-reason", name: "Deep Thinker", reasoning: "xhigh" },
        { id: "m-fast", name: "Fast Model", reasoning: "max" },
      ],
    },
    piP.id,
  );
  piSettingsLive = JSON.parse(readFileSync(path.join(piAgentDir, "settings.json"), "utf8")) as Record<string, unknown>;
  assert.equal(piSettingsLive.defaultThinkingLevel, "max");

  // Backward compatibility: legacy modelSpecs without `reasoning` still apply cleanly
  store.save(
    "pi",
    {
      name: "Pi Gateway",
      baseUrl: "https://relay.example.com/v1",
      apiFormat: "openai-completions",
      model: "m-legacy",
      models: ["m-legacy"],
      modelSpecs: [{ id: "m-legacy", name: "Legacy Spec" }],
    },
    piP.id,
  );
  const piLegacyModels = JSON.parse(readFileSync(path.join(piAgentDir, "models.json"), "utf8")) as {
    providers: { "aa-active": { models: Array<{ id: string; name: string; reasoning?: boolean }> } };
  };
  assert.deepEqual(piLegacyModels.providers["aa-active"].models, [{ id: "m-legacy", name: "Legacy Spec" }]);

  store.switch("pi", null);
  piSettingsLive = JSON.parse(readFileSync(path.join(piAgentDir, "settings.json"), "utf8")) as Record<string, unknown>;
  assert.equal(piSettingsLive.defaultThinkingLevel, "low", "restores stashed defaultThinkingLevel");

  // Graceful degradation: Claude maps xhigh/max -> high, Codex maps max -> xhigh
  const claudeMax = store.save("claude", {
    name: "Claude Max",
    baseUrl: "https://relay.example.com/anthropic",
    apiKey: "sk-claude-max",
    model: "claude-opus-4-6",
    modelSpecs: [{ id: "claude-opus-4-6", reasoning: "max" }],
  });
  store.switch("claude", claudeMax.id);
  claudeLive = JSON.parse(readFileSync(path.join(claudeDir, "settings.json"), "utf8")) as Record<string, unknown>;
  assert.equal(claudeLive.effortLevel, "high", "Claude gracefully maps max -> effortLevel=high");
  store.switch("claude", null);

  const codexMax = store.save("codex", {
    name: "Codex Max",
    baseUrl: "https://relay.example.com/v1",
    apiKey: "sk-codex-max",
    apiFormat: "openai-responses",
    model: "gpt-5.4",
    modelSpecs: [{ id: "gpt-5.4", reasoning: "max" }],
  });
  store.switch("codex", codexMax.id);
  codexToml = readFileSync(path.join(codexHome, "config.toml"), "utf8");
  assert.match(codexToml, /model_reasoning_effort = "xhigh"/, "Codex gracefully maps max -> xhigh");
  store.switch("codex", null);

  // 4 & 5. OpenCode and Kilo: models[id].name, reasoning, options.reasoningEffort
  for (const [app, cfgPath] of [
    ["opencode", opencodePath],
    ["kilo", kiloPath],
  ] as const) {
    const p = store.save(app, {
      name: `${app} Gateway`,
      baseUrl: "https://relay.example.com/v1",
      apiKey: "sk-oc-1",
      apiFormat: "openai-responses",
      model: "o3-pro",
      models: ["o3-pro", "gpt-4o-mini"],
      modelSpecs: [
        { id: "o3-pro", name: "O3 Pro", reasoning: "medium" },
        { id: "gpt-4o-mini", name: "4o Mini", reasoning: "off" },
      ],
    });
    store.switch(app, p.id);
    const live = JSON.parse(readFileSync(cfgPath, "utf8")) as {
      provider: { "aa-active": { models: Record<string, Record<string, unknown>> } };
    };
    assert.deepEqual(live.provider["aa-active"].models["o3-pro"], {
      name: "O3 Pro",
      reasoning: true,
      options: { reasoningEffort: "medium" },
    });
    assert.deepEqual(live.provider["aa-active"].models["gpt-4o-mini"], {
      name: "4o Mini",
      reasoning: false,
    });
    assert.deepEqual(store.get(app, p.id)?.modelSpecs, [
      { id: "o3-pro", name: "O3 Pro", reasoning: "medium" },
      { id: "gpt-4o-mini", name: "4o Mini", reasoning: "off" },
    ]);
  }

  // 6. MiniMax: reasoning false when off, true otherwise
  const mmP = store.save("minimax", {
    name: "MM Gateway",
    baseUrl: "https://relay.example.com/anthropic",
    apiKey: "sk-mm-1",
    apiFormat: "anthropic-messages",
    model: "mm-no-think",
    models: ["mm-no-think", "mm-think"],
    modelSpecs: [
      { id: "mm-no-think", reasoning: "off" },
      { id: "mm-think", reasoning: "high" },
    ],
  });
  store.switch("minimax", mmP.id);
  const mmYaml = readFileSync(minimaxPath, "utf8");
  assert.match(mmYaml, /mm-no-think:\n\s+reasoning: false\n\s+thinking_config:\n\s+mode: switchable\n\s+default_value: "false"/);
  assert.match(mmYaml, /mm-think:\n\s+reasoning: true\n\s+thinking_config:\n\s+mode: switchable\n\s+default_value: "true"/);

  // 7. Qwen: custom display name written to settings.json
  const qwenP = store.save("qwen", {
    name: "Qwen Gateway",
    baseUrl: "https://relay.example.com/v1",
    apiKey: "sk-qw-1",
    apiFormat: "openai-completions",
    model: "qwen3-coder",
    modelSpecs: [{ id: "qwen3-coder", name: "Qwen3 Coder 480B" }],
  });
  store.switch("qwen", qwenP.id);
  const qwenLive = JSON.parse(readFileSync(path.join(qwenDir, "settings.json"), "utf8")) as {
    modelProviders: { openai: Array<{ id: string; name: string }> };
  };
  assert.equal(qwenLive.modelProviders.openai[0]?.name, "Qwen3 Coder 480B");

  // Proxy takeover detection via live-state.json
  assert.equal(store.isProxyTakeoverActive("claude"), false);
  writeFileSync(
    path.join(tmpHome, ".cc-switch", "live-state.json"),
    JSON.stringify({ apps: { claude: { mode: "proxy" } } }),
  );
  assert.equal(store.isProxyTakeoverActive("claude"), true);
  assert.equal(store.isProxyTakeoverActive("codex"), false);
  const inspected = store.inspectApps(["claude", "codex"]);
  assert.equal(inspected.proxyActive.claude, true);
  assert.equal(inspected.proxyActive.codex, false);
});

// Sanity compile check that every CcSwitchApp value is accounted for in our test matrix
const _exhaustiveCheck: Record<CcSwitchApp, true> = {
  claude: true,
  codex: true,
  agy: true,
  pi: true,
  opencode: true,
  minimax: true,
  kilo: true,
  kimi: true,
  qwen: true,
  goose: true,
  copilot: true,
};
void _exhaustiveCheck;
