import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import type { Selection } from "@anywhere-labs/aap";

import { AgentConfigEngine } from "../src/runtime/agent-config/engine.js";
import {
  filterCompatibleRememberedDraft,
  isRememberedSelectionCompatible,
  prioritizeManagedModelSelections,
  valueFitsSelection,
} from "../src/runtime/agents/selection-policy.js";

test("selection-policy: multi-protocol managed prefixes accept and prioritize all protocol groups", () => {
  const prefixes = ["aa-anthropic/", "aa-responses/", "aa-chat/", "aa-gemini/"];
  const modelSel: Selection = {
    id: "model",
    kind: "single",
    role: "model",
    label: "Model",
    value: "openai/gpt-5",
    options: [
      { value: "openai/gpt-5", label: "Official GPT-5" },
      { value: "aa-gemini/gemini-3-pro", label: "Gemini 3 Pro" },
      { value: "aa-responses/gpt-5.4", label: "GPT-5.4" },
      { value: "anthropic/claude-opus", label: "Official Claude" },
      { value: "aa-anthropic/claude-opus-4-6", label: "Claude Opus 4.6" },
    ],
  };

  assert.equal(isRememberedSelectionCompatible(prefixes, modelSel, "model", "aa-responses/gpt-5.4"), true);
  assert.equal(isRememberedSelectionCompatible(prefixes, modelSel, "model", "aa-gemini/gemini-3-pro"), true);
  assert.equal(isRememberedSelectionCompatible(prefixes, modelSel, "model", "openai/gpt-5"), false);

  const sorted = prioritizeManagedModelSelections(prefixes, [modelSel])[0]!;
  assert.deepEqual(
    sorted.options?.map((o) => o.value),
    [
      "aa-anthropic/claude-opus-4-6",
      "aa-responses/gpt-5.4",
      "aa-gemini/gemini-3-pro",
      "openai/gpt-5",
      "anthropic/claude-opus",
    ],
  );
});

test("selection-policy: filterCompatibleRememberedDraft drops permissions, incompatible models, and stale effort on model switch", () => {
  const lastConfig = {
    model: "aa-anthropic/claude-opus-4-6",
    effort: "max",
    thought_level: "xhigh",
    mode: "bypassPermissions",
    agent: "architect",
  };

  // Same model (no explicit model override): keeps compatible model, effort, and create-only agent; drops mode.
  assert.deepEqual(
    filterCompatibleRememberedDraft(lastConfig, {}, ["aa-anthropic/", "aa-responses/"]),
    {
      model: "aa-anthropic/claude-opus-4-6",
      effort: "max",
      thought_level: "xhigh",
      agent: "architect",
    },
  );

  // Explicit model change: drops stale effort & thought_level so the adapter computes the new model's defaults.
  assert.deepEqual(
    filterCompatibleRememberedDraft(
      lastConfig,
      { model: "aa-responses/gpt-5.4" },
      ["aa-anthropic/", "aa-responses/"],
    ),
    {
      model: "aa-anthropic/claude-opus-4-6",
      agent: "architect",
    },
  );

  // Provider switch: remembered model does not match new prefix, so it is dropped.
  assert.deepEqual(
    filterCompatibleRememberedDraft(lastConfig, {}, ["aa-custom/"]),
    {
      effort: "max",
      thought_level: "xhigh",
      agent: "architect",
    },
  );
});

test("selection-policy: valueFitsSelection rejects disabled selections", () => {
  const disabledSel: Selection = {
    id: "workflowMode",
    kind: "single",
    role: "other",
    label: "Workflow",
    disabled: true,
    value: "plan",
    options: [
      { value: "plan", label: "Plan" },
      { value: "auto", label: "Auto" },
    ],
  };
  assert.equal(valueFitsSelection(disabledSel, "auto"), false);
  assert.equal(valueFitsSelection({ ...disabledSel, disabled: false }, "auto"), true);
});

test("AgentConfigEngine: activeManagedModelPrefixes lists defaultProviderKey first across all managed protocols", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aa-engine-prefixes-"));
  const home = path.join(tmp, "home");
  const dataDir = path.join(tmp, "data");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  try {
    const engine = new AgentConfigEngine({
      dataDir,
      homeDir: home,
      env: {},
    });
    const multiApplyInput = {
      profile_id: "tokens-anywhere-multi",
      profile_name: "Tokens Anywhere Multi",
      api_format: "openai-responses" as const,
      base_url: "https://tokens.example.com/v1",
      api_key: "sk-test-multi",
      default_model: "gpt-5.4",
      endpoints: [
        { format: "anthropic-messages" as const, base_url: "https://tokens.example.com/anthropic" },
        { format: "openai-responses" as const, base_url: "https://tokens.example.com/v1" },
        { format: "google-generative-ai" as const, base_url: "https://tokens.example.com/gemini/v1beta" },
      ],
      models: [
        { id: "claude-opus-4-6", name: "Claude Opus", format: "anthropic-messages" as const },
        { id: "gpt-5.4", name: "GPT-5.4", format: "openai-responses" as const },
        { id: "gemini-3-pro", name: "Gemini 3 Pro", format: "google-generative-ai" as const },
      ],
    };

    for (const agentId of ["pi", "opencode", "kimi", "omp"]) {
      engine.apply(agentId, multiApplyInput);
      const prefixes = engine.activeManagedModelPrefixes(agentId);
      assert.equal(prefixes[0], "aa-responses/", `${agentId} must put defaultProviderKey first`);
      assert.ok(prefixes.includes("aa-anthropic/"), `${agentId} must include aa-anthropic/`);
      assert.ok(prefixes.includes("aa-gemini/"), `${agentId} must include aa-gemini/`);
      assert.equal(engine.activeManagedModelPrefix(agentId), "aa-responses/");
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
