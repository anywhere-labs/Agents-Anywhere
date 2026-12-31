import assert from "node:assert/strict";
import fs, { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readStartupPolicy, setStartupMode, startupMenu } from "../src/main/agent-startup.js";

function directory(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "agent-startup-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("startup choices preserve existing defaults and persist independently", t => {
  const dir = directory(t);
  assert.deepEqual(readStartupPolicy(dir), { codex: "auto", antigravity: "auto", dsh: "auto" });
  assert.throws(() => setStartupMode(dir, "codex", "attach"));
  setStartupMode(dir, "dsh", "attach");
  setStartupMode(dir, "antigravity", "demand");
  assert.deepEqual(readStartupPolicy(dir), { codex: "auto", antigravity: "demand", dsh: "attach" });
  const menu = startupMenu(dir, (_, en) => en, () => {}, () => assert.fail());
  assert.ok(Array.isArray(menu.submenu));
  assert.deepEqual(menu.submenu.slice(0, 3).map(item => {
    assert.ok(Array.isArray(item.submenu));
    return item.submenu.find(entry => entry.checked)?.label;
  }), ["Automatic", "On demand", "Connect only"]);
});

test("corrupt settings cannot be overwritten or silently start NEXT", t => {
  const dir = directory(t);
  const file = join(dir, "agent-startup.json");
  writeFileSync(file, "broken");
  assert.equal(readStartupPolicy(dir).dsh, "attach");
  assert.throws(() => setStartupMode(dir, "codex", "auto"));
  assert.equal(readFileSync(file, "utf8"), "broken");
});

test("failed atomic replace leaves the previous settings intact", t => {
  const dir = directory(t);
  setStartupMode(dir, "dsh", "attach");
  t.mock.method(fs, "renameSync", () => { throw Object.assign(new Error("rename"), { code: "EXDEV" }); });
  syncBuiltinESMExports();
  try {
    assert.throws(() => setStartupMode(dir, "dsh", "auto"), { code: "EXDEV" });
    assert.equal(readStartupPolicy(dir).dsh, "attach");
    assert.equal(readdirSync(dir).length, 1);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
