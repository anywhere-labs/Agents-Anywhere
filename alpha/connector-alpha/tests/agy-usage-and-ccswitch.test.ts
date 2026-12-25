import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

import { resolveAgyTransport } from "../src/runtime/agents/agent-process.js";
import { CcSwitchError, CcSwitchStore, ccSwitchAppOf } from "../src/runtime/agents/cc-switch.js";
import { readAgyUsage, usageAgentOf } from "../src/runtime/agents/subscription-usage.js";

function makeTempDir(t: test.TestContext, prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("usageAgentOf and readAgyUsage: parses real agy usage --json output and skips epoch resets", () => {
  assert.equal(usageAgentOf("claude"), "claude");
  assert.equal(usageAgentOf("codex"), "codex");
  assert.equal(usageAgentOf("antigravity"), "antigravity");
  assert.equal(usageAgentOf("pi"), undefined);

  const sample = {
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              {
                id: "gemini-weekly",
                name: "Weekly Limit Remaining",
                window: "weekly",
                remaining_fraction: 0.872196,
                reset_time: "2026-12-12T21:51:22Z",
              },
              {
                id: "gemini-5h",
                name: "Five Hour Limit Remaining",
                window: "5h",
                remaining_fraction: 0.954498,
                reset_time: "2026-12-06T17:51:22Z",
              },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              {
                id: "3p-weekly",
                name: "Weekly Limit Remaining",
                window: "weekly",
                remaining_fraction: 1,
                reset_time: "1970-01-01T00:00:00Z",
              },
              {
                id: "3p-5h",
                name: "Five Hour Limit Remaining",
                window: "5h",
                remaining_fraction: 1,
                reset_time: "1970-01-01T00:00:00Z",
              },
            ],
          },
        ],
      },
    },
  };

  const parsed = readAgyUsage(sample, 1700000000000);
  assert.equal(parsed.agent, "antigravity");
  assert.equal(parsed.status, "ok");
  assert.equal(parsed.queriedAt, 1700000000000);
  assert.deepEqual(parsed.windows, [
    { name: "gemini-5h", usedPercent: 4.6, resetsAt: "2026-12-06T17:51:22.000Z" },
    { name: "gemini-weekly", usedPercent: 12.8, resetsAt: "2026-12-12T21:51:22.000Z" },
    { name: "3p-5h", usedPercent: 0 },
    { name: "3p-weekly", usedPercent: 0 },
  ]);
});

test("CcSwitchStore.switch (Claude): patches settings.json preserving user keys, drops prev exclusive keys, syncs DB + settings.json", (t) => {
  const root = makeTempDir(t, "aa-ccswitch-claude-");
  const ccDir = path.join(root, ".cc-switch");
  const claudeDir = path.join(root, ".claude");
  mkdirSync(ccDir, { recursive: true });
  mkdirSync(claudeDir, { recursive: true });

  writeFileSync(
    path.join(claudeDir, "settings.json"),
    JSON.stringify(
      {
        permissions: { allow: ["Bash(git:*)"] },
        outputStyle: "concise",
        env: {
          MY_CUSTOM_FLAG: "keep-me",
          ANTHROPIC_BASE_URL: "https://old.example.com",
          ANTHROPIC_AUTH_TOKEN: "sk-old",
          CLAUDE_CODE_AUTO_MODE_SERVER: "0",
        },
      },
      null,
      2,
    ),
  );
  writeFileSync(
    path.join(ccDir, "settings.json"),
    JSON.stringify({ language: "zh", currentProviderClaude: "prev-gw" }, null, 2),
  );

  const store = new CcSwitchStore(ccDir, { claudeDir, tombstoneMs: 0 });
  const prev = store.save("claude", { name: "Old GW", baseUrl: "https://old.example.com", apiKey: "sk-old" });
  const next = store.save("claude", { name: "New GW", baseUrl: "https://new.example.com", apiKey: "sk-new", model: "claude-opus-4" });

  // Add an official row & exclusive env on prev row to verify cleanup
  const db = new DatabaseSync(store.dbPath);
  db.prepare(
    "UPDATE providers SET id = 'prev-gw', is_current = 1, settings_config = ? WHERE id = ?",
  ).run(
    JSON.stringify({
      env: {
        ANTHROPIC_BASE_URL: "https://old.example.com",
        ANTHROPIC_AUTH_TOKEN: "sk-old",
        CLAUDE_CODE_AUTO_MODE_SERVER: "0",
      },
    }),
    prev.id,
  );
  db.prepare(
    "INSERT INTO providers (id, app_type, name, settings_config, category, is_current) VALUES ('claude-official', 'claude', 'Claude Official', '{\"env\":{}}', 'official', 0)",
  ).run();
  db.close();

  // Switch to custom provider
  const sw1 = store.switch("claude", next.id);
  assert.equal(sw1.providerId, next.id);
  assert.equal(store.currentId("claude"), next.id);

  const live1 = JSON.parse(readFileSync(path.join(claudeDir, "settings.json"), "utf8"));
  assert.deepEqual(live1.permissions, { allow: ["Bash(git:*)"] });
  assert.equal(live1.outputStyle, "concise");
  assert.equal(live1.env.MY_CUSTOM_FLAG, "keep-me");
  assert.equal(live1.env.ANTHROPIC_BASE_URL, "https://new.example.com");
  assert.equal(live1.env.ANTHROPIC_AUTH_TOKEN, "sk-new");
  assert.equal(live1.env.ANTHROPIC_MODEL, "claude-opus-4");
  assert.equal("CLAUDE_CODE_AUTO_MODE_SERVER" in live1.env, false, "prev exclusive key removed");

  const ccSettings1 = JSON.parse(readFileSync(path.join(ccDir, "settings.json"), "utf8"));
  assert.equal(ccSettings1.currentProviderClaude, next.id);
  assert.equal(ccSettings1.language, "zh");

  // Edit active provider -> live file updates immediately
  store.save("claude", { name: "New GW v2", baseUrl: "https://new2.example.com" }, next.id);
  const liveEdited = JSON.parse(readFileSync(path.join(claudeDir, "settings.json"), "utf8"));
  assert.equal(liveEdited.env.ANTHROPIC_BASE_URL, "https://new2.example.com");
  assert.equal(liveEdited.env.ANTHROPIC_AUTH_TOKEN, "sk-new");

  // Switch to official -> clears Anthropic floor keys, keeps user settings
  const sw2 = store.switch("claude", "claude-official");
  assert.equal(sw2.providerId, "claude-official");
  const live2 = JSON.parse(readFileSync(path.join(claudeDir, "settings.json"), "utf8"));
  assert.deepEqual(live2.permissions, { allow: ["Bash(git:*)"] });
  assert.equal(live2.env.MY_CUSTOM_FLAG, "keep-me");
  assert.equal("ANTHROPIC_BASE_URL" in live2.env, false);
  assert.equal("ANTHROPIC_AUTH_TOKEN" in live2.env, false);
  assert.equal("ANTHROPIC_MODEL" in live2.env, false);
});

test("CcSwitchStore.switch (Codex): writes [model_providers.custom] with bearer token & preserves user sections + OAuth auth.json", (t) => {
  const root = makeTempDir(t, "aa-ccswitch-codex-");
  const ccDir = path.join(root, ".cc-switch");
  const codexHome = path.join(root, ".codex");
  mkdirSync(ccDir, { recursive: true });
  mkdirSync(codexHome, { recursive: true });

  writeFileSync(
    path.join(codexHome, "config.toml"),
    [
      'notify = ["echo", "done"]',
      'sandbox_mode = "danger-full-access"',
      'model = "old-model"',
      'model_provider = "custom"',
      "",
      "[desktop]",
      'localeOverride = "en-US"',
      "",
      "[model_providers.custom]",
      'name = "Old"',
      'base_url = "https://old.example/v1"',
      'experimental_bearer_token = "sk-old"',
      "",
      '[plugins."browser@openai-bundled"]',
      "enabled = true",
      "",
    ].join("\n"),
  );
  writeFileSync(
    path.join(codexHome, "auth.json"),
    JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: "oauth-tok", account_id: "acct_1" } }),
  );
  writeFileSync(
    path.join(ccDir, "settings.json"),
    JSON.stringify({ preserveCodexOfficialAuthOnSwitch: true, unifyCodexSessionHistory: false }, null, 2),
  );

  const store = new CcSwitchStore(ccDir, { codexHome, tombstoneMs: 0 });
  const relay = store.save("codex", { name: "Tokens Anywhere", baseUrl: "https://ta.example.com/v1", apiKey: "sk-ta", model: "gpt-5.4" });
  const db = new DatabaseSync(store.dbPath);
  db.prepare(
    "INSERT INTO providers (id, app_type, name, settings_config, category, is_current) VALUES ('codex-official', 'codex', 'OpenAI Official', '{\"auth\":{},\"config\":\"\"}', 'official', 0)",
  ).run();
  db.close();

  store.switch("codex", relay.id);
  const tomlCustom = readFileSync(path.join(codexHome, "config.toml"), "utf8");
  assert.match(tomlCustom, /notify = \["echo", "done"\]/);
  assert.match(tomlCustom, /sandbox_mode = "danger-full-access"/);
  assert.match(tomlCustom, /\[desktop\]\nlocaleOverride = "en-US"/);
  assert.match(tomlCustom, /\[plugins\."browser@openai-bundled"\]\nenabled = true/);
  assert.match(tomlCustom, /model = "gpt-5\.4"/);
  assert.match(tomlCustom, /model_provider = "custom"/);
  assert.match(tomlCustom, /base_url = "https:\/\/ta\.example\.com\/v1"/);
  assert.match(tomlCustom, /experimental_bearer_token = "sk-ta"/);
  assert.match(tomlCustom, /requires_openai_auth = true/);
  assert.equal(existsSync(path.join(codexHome, "auth.json")), true, "OAuth login preserved");

  // Switch back to official -> removes custom provider & model_provider, keeps all user sections
  store.switch("codex", "codex-official");
  const tomlOfficial = readFileSync(path.join(codexHome, "config.toml"), "utf8");
  assert.match(tomlOfficial, /sandbox_mode = "danger-full-access"/);
  assert.match(tomlOfficial, /\[desktop\]\nlocaleOverride = "en-US"/);
  assert.doesNotMatch(tomlOfficial, /model_provider =/);
  assert.doesNotMatch(tomlOfficial, /\[model_providers\.custom\]/);
  assert.doesNotMatch(tomlOfficial, /experimental_bearer_token/);
});

test("CcSwitchStore.switch (Antigravity/agy) + proxy takeover guard", (t) => {
  assert.equal(ccSwitchAppOf("antigravity"), "agy");
  const root = makeTempDir(t, "aa-ccswitch-agy-");
  const ccDir = path.join(root, ".cc-switch");
  const agyConfigPath = path.join(root, ".gemini", "config", "config.json");
  mkdirSync(ccDir, { recursive: true });
  mkdirSync(path.dirname(agyConfigPath), { recursive: true });
  writeFileSync(agyConfigPath, JSON.stringify({ plugins: ["p1"], userSettings: { theme: "dark" } }, null, 2));

  const store = new CcSwitchStore(ccDir, { agyConfigPath, tombstoneMs: 0 });
  const gw = store.save("agy", { name: "Tokens Anywhere", baseUrl: "https://ta.example.com", apiKey: "sk-agy", model: "gemini-4-neon" });

  store.switch("agy", gw.id);
  const cfg1 = JSON.parse(readFileSync(agyConfigPath, "utf8"));
  assert.deepEqual(cfg1.plugins, ["p1"]);
  assert.deepEqual(cfg1.userSettings, { theme: "dark" });
  assert.equal(cfg1.gateway.enabled, true);
  assert.equal(cfg1.gateway.url, "https://ta.example.com");
  assert.equal(cfg1.gateway.apiKey, "sk-agy");
  assert.equal(cfg1.gateway.wireProtocol, "genai");
  assert.equal(cfg1.gateway.customHeaders["x-goog-api-key"], "sk-agy");

  // Switch back to official Google login (null) -> removes gateway & models, keeps user keys
  const swOfficial = store.switch("agy", null);
  assert.equal(swOfficial.providerId, null);
  const cfg2 = JSON.parse(readFileSync(agyConfigPath, "utf8"));
  assert.deepEqual(cfg2.plugins, ["p1"]);
  assert.equal("gateway" in cfg2, false);
  assert.equal("models" in cfg2, false);

  // Proxy takeover guard refuses switch without touching files
  writeFileSync(path.join(ccDir, "live-state.json"), JSON.stringify({ version: 1, apps: { agy: { mode: "proxy" } } }));
  assert.throws(
    () => store.switch("agy", gw.id),
    (err: unknown) => err instanceof CcSwitchError && err.reason === "cc_switch_proxy_active",
  );
  const cfgAfterBlocked = JSON.parse(readFileSync(agyConfigPath, "utf8"));
  assert.equal("gateway" in cfgAfterBlocked, false);
});

test("resolveAgyTransport defaults to ACP and only switches to native when AA_AGY_TRANSPORT=native", () => {
  assert.equal(resolveAgyTransport({}), "acp");
  assert.equal(resolveAgyTransport({ AA_AGY_TRANSPORT: "" }), "acp");
  assert.equal(resolveAgyTransport({ AA_AGY_TRANSPORT: "acp" }), "acp");
  assert.equal(resolveAgyTransport({ AA_AGY_TRANSPORT: "unknown" }), "acp");
  assert.equal(resolveAgyTransport({ AA_AGY_TRANSPORT: "native" }), "native");
  assert.equal(resolveAgyTransport({ AA_AGY_TRANSPORT: "  NATIVE  " }), "native");
});
