import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { Context } from "cordis";

import { AcpRuntimePluginService } from "../src/plugins/support/acp-runtime-plugin.js";

const MOCK_ACP_SERVER = `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
rl.on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    reply(msg.id, {
      protocolVersion: 1,
      agentInfo: { name: "mock-acp", version: "1.0.0" },
      agentCapabilities: { loadSession: true },
    });
  } else {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } }) + "\\n");
  }
});
rl.on("close", () => process.exit(0));
`;

test("AcpRuntimePluginService allows ACP v1 agents without session/list only when the catalog opts in", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aa-acp-no-list-"));
  const mockPath = path.join(dir, "mock-acp.mjs");
  writeFileSync(mockPath, MOCK_ACP_SERVER);
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const ctx = new Context();
  const acp = await ctx.use(AcpRuntimePluginService);
  t.after(() => ctx.fiber.dispose());

  const launchCtx = {
    agentId: "codebuddy",
    title: "CodeBuddy",
    defaultCwd: dir,
    args: [],
    env: { ...process.env },
    settings: {},
    onStderr: () => undefined,
  };
  const launchOptions = {
    programs: [process.execPath],
    defaultArgs: [mockPath],
    acpPreferredVersion: 1 as const,
  };

  await assert.rejects(
    () => acp.launch(launchCtx, launchOptions),
    /must advertise both `agentCapabilities\.loadSession === true` and `sessionCapabilities\.list`/,
  );

  const handle = await acp.launch(launchCtx, { ...launchOptions, acpAllowNoSessionList: true });
  assert.equal(handle.protocolVersion, 1);
  await handle.close();
});
