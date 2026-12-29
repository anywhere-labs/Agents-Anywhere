import assert from "node:assert/strict";
import test from "node:test";

import { resolveCodexStoreCommand as resolve } from "../src/runtime/agents/codex-store.js";

const root = "C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.0.0.0_x64__2p2nqsd0c76g0";
const suffix = "\\app\\resources\\codex.exe";
const old = root + suffix;
const current = root.replace("1.0.0.0", "2.0.0.0");
const installed = async (file: string) => file === current + suffix;

test("resolve a missing Store CLI at the current registered location", async () => {
  assert.equal(await resolve(old, "win32", async () => current, installed), current + suffix);
  const moved = "D:\\WindowsApps\\OpenAI.Codex_2.0.0.0_arm64__2p2nqsd0c76g0";
  const path = await resolve(old.toUpperCase(), "win32", async () => moved, async f => f === moved + suffix);
  assert.equal(path, moved + suffix);
});

test("never query packages for an existing command, access error or unrelated path", async () => {
  let calls = 0;
  const lookup = async () => { calls++; return current; };
  for (const command of [
    "codex", "codex.cmd", "C:\\tools\\codex.exe", old.replace("WindowsApps", "Users"),
    old.replace("2p2nqsd0c76g0", "other"), old.replace("codex.exe", "CodexUI.exe"),
    old + " --arg",
  ]) {
    assert.equal(await resolve(command, "win32", lookup, installed), command);
  }
  assert.equal(await resolve(old, "linux", lookup, installed), old);
  assert.equal(await resolve(old, "win32", lookup, async () => true), old);
  const denied = async () => { throw new Error("EPERM"); };
  assert.equal(await resolve(old, "win32", lookup, denied), old);
  assert.equal(calls, 0);
});

test("a failed, ambiguous or invalid registration cannot redirect the command", async () => {
  for (const result of [undefined, "", current + "\n" + root, "C:\\tools", current.replace("OpenAI", "Other")]) {
    assert.equal(await resolve(old, "win32", async () => result, async f => f !== old), old);
  }
  const timeout = async () => { throw new Error("timeout"); };
  assert.equal(await resolve(old, "win32", timeout, installed), old);
  assert.equal(await resolve(old, "win32", async () => current, async () => false), old);
});
