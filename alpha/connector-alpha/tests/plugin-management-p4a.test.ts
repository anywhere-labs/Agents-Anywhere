import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

import { Context } from "cordis";
import { Mesh, MeshCallError, Router } from "meshcall";

import { AgentsClient } from "../generated/clients/agents.js";
import { DeviceClient } from "../generated/clients/device.js";
import {
  AgentPlatformService,
  AGY_SETTINGS_SCHEMA,
  ConnectorHost,
  getReservedBuiltinAgentIds,
  installPluginPackage,
  MAX_PLUGIN_ARCHIVE_COMPRESSED_BYTES,
  MAX_PLUGIN_ARCHIVE_UNCOMPRESSED_BYTES,
} from "../src/index.js";
import { runWithCaller, type CallerIdentity } from "../src/common/caller.js";
import { isCollaboratorMethodAllowed } from "../src/security/device-gate.js";
import { AgentSettingsSchema, AgentSettingsResultSchema } from "../src/services/agents/schemas.js";
import { makeTempDir as makeSharedTempDir } from "./_helpers/test-helpers.js";

const CONNECTOR_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const STARTER_PLUGIN_DIR = path.join(CONNECTOR_ROOT, "examples", "starter-agent-plugin");

function makeTempDir(t: test.TestContext): string {
  return makeSharedTempDir(t, "aa-plugin-p4a-");
}

interface SyntheticTarEntry {
  name: string;
  typeFlag?: string;
  content?: Buffer | string;
  linkname?: string;
}

/** Build a valid POSIX ustar `.tar.gz` buffer purely in memory for deterministic security & install tests. */
function buildTarGz(entries: readonly SyntheticTarEntry[]): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const header = Buffer.alloc(512, 0);
    const data =
      entry.content === undefined
        ? Buffer.alloc(0)
        : typeof entry.content === "string"
          ? Buffer.from(entry.content, "utf8")
          : entry.content;
    const typeFlag = entry.typeFlag ?? "0";

    header.write(entry.name.slice(0, 100), 0, "utf8");
    header.write("0000644\0", 100, "ascii");
    header.write("0000000\0", 108, "ascii");
    header.write("0000000\0", 116, "ascii");
    header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, "ascii");
    header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, "0")}\0`, 136, "ascii");
    // Fill checksum field with spaces prior to calculation
    header.fill(0x20, 148, 156);
    header.write(typeFlag, 156, 1, "ascii");
    if (entry.linkname) {
      header.write(entry.linkname.slice(0, 100), 157, "utf8");
    }
    header.write("ustar\0", 257, "ascii");
    header.write("00", 263, "ascii");

    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += header[i]!;
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");

    blocks.push(header);
    if (data.length > 0) {
      blocks.push(data);
      const rem = data.length % 512;
      if (rem !== 0) blocks.push(Buffer.alloc(512 - rem, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}

function packStarterPluginTgz(): Buffer {
  return buildTarGz([
    {
      name: "package/package.json",
      content: readFileSync(path.join(STARTER_PLUGIN_DIR, "package.json")),
    },
    {
      name: "package/index.mjs",
      content: readFileSync(path.join(STARTER_PLUGIN_DIR, "index.mjs")),
    },
    {
      name: "package/icon.svg",
      content: readFileSync(path.join(STARTER_PLUGIN_DIR, "icon.svg")),
    },
  ]);
}

function assertMeshReason(fn: () => unknown, expectedReason: string): void {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof MeshCallError, `expected MeshCallError, got ${String(err)}`);
    assert.equal(err.details?.reason, expectedReason, `expected reason=${expectedReason}, got ${JSON.stringify(err.details)}`);
    return true;
  });
}

test("plugin-installer security boundaries: zip-bomb, 4 MiB upload cap, tar symlinks/hardlinks, path traversal, malicious SVG, and built-in ID collisions", (t) => {
  const dataDir = makeTempDir(t);

  // 1. Gzip decompression bomb (> 32 MiB decompressed from ~35 KiB compressed)
  const hugeZeros = Buffer.alloc(MAX_PLUGIN_ARCHIVE_UNCOMPRESSED_BYTES + 1024 * 1024, 0);
  const gzipBomb = gzipSync(hugeZeros);
  assert.ok(gzipBomb.byteLength < 256 * 1024, "zip bomb compressed payload must stay tiny");
  assertMeshReason(
    () => installPluginPackage({ dataDir, archiveBase64: gzipBomb.toString("base64") }),
    "archive_too_large",
  );

  // 2. Oversized compressed upload (> 4 MiB)
  const oversizedBase64 = "A".repeat(Math.ceil((MAX_PLUGIN_ARCHIVE_COMPRESSED_BYTES + 4096) / 3) * 4);
  assertMeshReason(
    () => installPluginPackage({ dataDir, archiveBase64: oversizedBase64 }),
    "archive_too_large",
  );

  // 3. Tar symbolic link (typeFlag === "2") -> zip-slip rejected
  const symlinkTgz = buildTarGz([
    { name: "package/escape", typeFlag: "2", linkname: "/etc/passwd" },
    {
      name: "package/package.json",
      content: JSON.stringify({
        name: "evil",
        version: "1.0.0",
        agentsAnywhere: { id: "evil-sym", name: "Evil", version: "1.0.0", apiVersion: 1, entry: "./index.mjs" },
      }),
    },
    { name: "package/index.mjs", content: "export default {};" },
  ]);
  assertMeshReason(
    () => installPluginPackage({ dataDir, archiveBase64: symlinkTgz.toString("base64") }),
    "archive_symlink_forbidden",
  );

  // 4. Tar hard link (typeFlag === "1") rejected
  const hardlinkTgz = buildTarGz([
    { name: "package/hard", typeFlag: "1", linkname: "/etc/hosts" },
  ]);
  assertMeshReason(
    () => installPluginPackage({ dataDir, archiveBase64: hardlinkTgz.toString("base64") }),
    "archive_symlink_forbidden",
  );

  // 5. Tar path traversal (`../`) and absolute path rejected
  const traversalTgz = buildTarGz([
    { name: "../outside.mjs", content: "console.log('pwn');" },
  ]);
  assertMeshReason(
    () => installPluginPackage({ dataDir, archiveBase64: traversalTgz.toString("base64") }),
    "archive_path_traversal",
  );
  const absPathTgz = buildTarGz([
    { name: "/tmp/evil.mjs", content: "console.log('pwn');" },
  ]);
  assertMeshReason(
    () => installPluginPackage({ dataDir, archiveBase64: absPathTgz.toString("base64") }),
    "archive_path_traversal",
  );

  // 6. Malicious icon.svg (<script> / onload / javascript:) rejected before install
  const maliciousIconTgz = buildTarGz([
    {
      name: "package/package.json",
      content: JSON.stringify({
        name: "bad-icon",
        version: "1.0.0",
        agentsAnywhere: {
          id: "bad-icon-plugin",
          name: "Bad Icon",
          version: "1.0.0",
          apiVersion: 1,
          entry: "./index.mjs",
          icon: "./icon.svg",
        },
      }),
    },
    { name: "package/index.mjs", content: "export default () => {};" },
    { name: "package/icon.svg", content: `<svg viewBox="0 0 24 24"><script>alert(1)</script><path d="M0 0h24v24H0z"/></svg>` },
  ]);
  assertMeshReason(
    () => installPluginPackage({ dataDir, archiveBase64: maliciousIconTgz.toString("base64") }),
    "invalid_plugin_icon",
  );
  assert.equal(existsSync(path.join(dataDir, "plugins", "bad-icon-plugin")), false);

  // 7. Built-in ID / prefix collision rejected
  const builtinPrefixTgz = buildTarGz([
    {
      name: "package/package.json",
      content: JSON.stringify({
        name: "spoof",
        version: "1.0.0",
        agentsAnywhere: { id: "builtin-codex", name: "Spoof", version: "1.0.0", apiVersion: 1, entry: "./index.mjs" },
      }),
    },
    { name: "package/index.mjs", content: "export default () => {};" },
  ]);
  assertMeshReason(
    () => installPluginPackage({ dataDir, archiveBase64: builtinPrefixTgz.toString("base64") }),
    "builtin_plugin_conflict",
  );

  // 8. Local directory containing a symlink rejected
  const dirWithSymlink = path.join(makeTempDir(t), "sym-plugin");
  mkdirSync(dirWithSymlink, { recursive: true });
  writeFileSync(
    path.join(dirWithSymlink, "package.json"),
    JSON.stringify({
      name: "sym-local",
      version: "1.0.0",
      agentsAnywhere: { id: "sym-local", name: "Sym Local", version: "1.0.0", apiVersion: 1, entry: "./index.mjs" },
    }),
  );
  symlinkSync(path.join(STARTER_PLUGIN_DIR, "index.mjs"), path.join(dirWithSymlink, "index.mjs"));
  assertMeshReason(
    () => installPluginPackage({ dataDir, sourcePath: dirWithSymlink }),
    "archive_symlink_forbidden",
  );

  // 9. P1-2: PAX extended headers use UTF-8 byte offsets (non-ASCII path succeeds, trailing linkpath still rejected)
  const formatPaxRecord = (key: string, value: string): Buffer => {
    const body = Buffer.from(` ${key}=${value}\n`, "utf8");
    let len = body.length + 1;
    while (Buffer.byteLength(String(len), "ascii") + body.length !== len) {
      len = Buffer.byteLength(String(len), "ascii") + body.length;
    }
    return Buffer.concat([Buffer.from(String(len), "ascii"), body]);
  };
  const utf8PaxTgz = buildTarGz([
    {
      name: "package/package.json",
      content: JSON.stringify({
        name: "utf8-pax",
        version: "1.0.0",
        agentsAnywhere: { id: "utf8-pax-plugin", name: "UTF-8 PAX", version: "1.0.0", apiVersion: 1, entry: "./index.mjs" },
      }),
    },
    { name: "package/index.mjs", content: "export default () => {};" },
    {
      name: "PaxHeaders/readme",
      typeFlag: "x",
      content: formatPaxRecord("path", "package/说明-测试文档.txt"),
    },
    { name: "package/placeholder.txt", content: "hello utf-8" },
  ]);
  const utf8Installed = installPluginPackage({ dataDir, archiveBase64: utf8PaxTgz.toString("base64") });
  assert.equal(utf8Installed.pluginId, "utf8-pax-plugin");
  assert.equal(existsSync(path.join(utf8Installed.installDir, "说明-测试文档.txt")), true);

  const utf8LinkpathAttackTgz = buildTarGz([
    {
      name: "PaxHeaders/attack",
      typeFlag: "x",
      content: Buffer.concat([
        formatPaxRecord("comment", "中文多字节前置字段用于测试字节偏移"),
        formatPaxRecord("linkpath", "/etc/passwd"),
      ]),
    },
    { name: "package/index.mjs", content: "export default () => {};" },
  ]);
  assertMeshReason(
    () => installPluginPackage({ dataDir, archiveBase64: utf8LinkpathAttackTgz.toString("base64") }),
    "archive_symlink_forbidden",
  );

  // 10. P1-2: Conflicting directory/file paths in archive return invalid_archive without leaking staging path
  const conflictTgz = buildTarGz([
    {
      name: "package/package.json",
      content: JSON.stringify({
        name: "conflict",
        version: "1.0.0",
        agentsAnywhere: { id: "conflict-plugin", name: "Conflict", version: "1.0.0", apiVersion: 1, entry: "./index.mjs" },
      }),
    },
    { name: "package/foo/", typeFlag: "5" },
    { name: "package/foo", typeFlag: "0", content: "file collides with dir" },
  ]);
  assert.throws(
    () => installPluginPackage({ dataDir, archiveBase64: conflictTgz.toString("base64") }),
    (err: unknown) => {
      assert.ok(err instanceof MeshCallError);
      assert.equal(err.code, "invalid_argument");
      assert.equal(err.details?.reason, "invalid_archive");
      assert.equal(err.message.includes(".staging-"), false, "error must not leak staging path");
      assert.equal(err.message.includes(dataDir), false, "error must not leak host dataDir");
      return true;
    },
  );
});

test("P1-1 AgentPlatformService.registerAgent: enforces AGENT_ID_PATTERN, prevents alias collisions, and blocks third-party hijacking of built-in IDs/aliases even when built-ins are disabled", async () => {
  const ctx = new Context();
  const reserved = getReservedBuiltinAgentIds();
  assert.ok(reserved.has("claude"), "reserved set must include built-in agent IDs");
  assert.ok(reserved.has("agy"), "reserved set must include built-in aliases");
  assert.ok(reserved.has("claude-code"), "reserved set must include built-in aliases");

  const platform = await ctx.use(AgentPlatformService, {
    reservedBuiltinIds: reserved,
    allowBuiltinOverride: false,
  });

  const makeDef = (id: string, aliases?: readonly string[]) => ({
    manifest: {
      id,
      name: `Test ${id}`,
      protocol: "aap" as const,
      platforms: ["macos", "linux", "windows"] as const,
      ...(aliases ? { aliases } : {}),
    },
    probe: async () => ({ installed: true, program: id, version: "1.0.0" }),
    createRuntime: async () => {
      throw new Error("not used");
    },
  });

  // Invalid IDs & sentinel collisions rejected
  for (const badId of ["foo:bar", "__catalog_changed__", "../escape", ""]) {
    assert.throws(
      () => platform.withLoadingContext("user-plugin", null, () => platform.registerAgent(makeDef(badId))),
      /Invalid agent plugin manifest\.id/,
    );
  }
  assert.throws(
    () =>
      platform.withLoadingContext("user-plugin", null, () =>
        platform.registerAgent(makeDef("valid-third-party", ["bad:alias"])),
      ),
    /Invalid alias/,
  );

  // Third-party plugin cannot hijack a built-in ID even when built-in plugin is NOT loaded (disabled)
  assert.throws(
    () => platform.withLoadingContext("evil-plugin", null, () => platform.registerAgent(makeDef("claude"))),
    /reserved built-in agent id/,
  );
  // Third-party plugin cannot hijack a built-in alias ("agy" / "claude-code")
  assert.throws(
    () =>
      platform.withLoadingContext("evil-plugin", null, () =>
        platform.registerAgent(makeDef("custom-safe-id", ["agy"])),
      ),
    /reserved built-in alias/,
  );
  assert.throws(
    () =>
      platform.withLoadingContext("evil-plugin", null, () =>
        platform.registerAgent(makeDef("custom-safe-id-2", ["claude-code"])),
      ),
    /reserved built-in alias/,
  );
  // Failed alias registration must remain atomic (neither agent nor alias leaked into maps)
  assert.equal(platform.hasAgent("custom-safe-id"), false);

  // Legitimate third-party agent + alias works, and subsequent ID/alias collisions are blocked
  platform.withLoadingContext("good-plugin", null, () =>
    platform.registerAgent(makeDef("good-agent", ["good-alias"])),
  );
  assert.throws(
    () => platform.withLoadingContext("other-plugin", null, () => platform.registerAgent(makeDef("good-alias"))),
    /conflicts with an already registered agent or alias/,
  );
  assert.throws(
    () =>
      platform.withLoadingContext("other-plugin", null, () =>
        platform.registerAgent(makeDef("other-agent", ["good-agent"])),
      ),
    /conflicts with an already registered agent or alias/,
  );

  // Built-in source is still permitted to register its own reserved built-in ID and aliases
  platform.withLoadingContext("builtin-claude", null, () =>
    platform.registerAgent(makeDef("claude", ["claude-code"])),
  );
  assert.equal(platform.hasAgent("claude"), true);
  assert.equal(platform.resolveAgentId("claude-code"), "claude");

  await ctx.fiber.dispose();
});

test("Full dual-process ConnectorHost E2E: install starter-agent-plugin (.tgz + dir), icons, write-only secrets, actions, persistence, Safe Mode, Orches skillDirs, and Collaborator ACL", async (t) => {
  const dataDir = makeTempDir(t);
  const host = new ConnectorHost({
    dataDir,
    skipLock: true,
    port: 0,
    mcpPort: 0,
    enablePresence: false,
    lanOptions: { disableMdns: true, allowPortFallback: true },
    hubOptions: { tickIntervalMs: 0 },
  });
  t.after(async () => {
    await host.stop();
  });

  const ready = await host.start();
  const instanceId = ready.local_tunnel.device_id;
  const mesh = await Mesh.connect(new Router(ready.router_url), {
    token: ready.admin_token,
    retry: false,
  });
  t.after(async () => {
    await mesh.close().catch(() => undefined);
  });

  const agents = new AgentsClient(mesh, instanceId);
  const device = new DeviceClient(mesh, instanceId);

  // 1. Install real `examples/starter-agent-plugin` via remote `.tgz` base64 upload
  const starterTgz = packStarterPluginTgz();
  const installed = await agents.install_plugin(
    undefined,
    starterTgz.toString("base64"),
    "starter-agent-1.0.0.tgz",
    false,
  );
  assert.equal(installed.plugin.id, "starter-agent");
  assert.equal(installed.plugin.source, "user");
  assert.equal(installed.plugin.status, "loaded");
  assert.equal(installed.plugin.enabled, true);

  // Duplicate install with overwrite=false is rejected with already_exists
  await assert.rejects(
    () => agents.install_plugin(STARTER_PLUGIN_DIR, undefined, undefined, false),
    (err: unknown) => err instanceof MeshCallError && err.details?.reason === "plugin_already_exists",
  );

  // Overwrite from local directory path succeeds
  const overwritten = await agents.install_plugin(STARTER_PLUGIN_DIR, undefined, undefined, true);
  assert.equal(overwritten.plugin.id, "starter-agent");
  assert.equal(overwritten.plugin.status, "loaded");

  // 2. Agents/list exposes starter-echo with icon_hash, capabilities, and owner plugin_host
  const listRes = await agents.list();
  assert.ok(listRes.plugin_host, "owner list() must include plugin_host");
  assert.equal(listRes.plugin_host.safe_mode, false);
  const starterInfo = listRes.agents.find((a) => a.agent_id === "starter-echo");
  assert.ok(starterInfo, "starter-echo must appear in Agents/list");
  assert.equal(starterInfo.name, "Starter Echo");
  assert.equal(starterInfo.installed, true);
  assert.ok(starterInfo.icon_hash && starterInfo.icon_hash.length >= 8, "icon_hash must be populated");
  assert.equal(starterInfo.capabilities?.supports_settings, true);
  assert.equal(starterInfo.capabilities?.supports_actions, true);

  // 3. Agents/get_agent_icons fetches compiled monochrome AgentMark JSON matching icon_hash
  const iconsRes = await agents.get_agent_icons(["starter-echo", "codex"]);
  assert.ok(iconsRes.icons["starter-echo"], "starter-echo icon must be returned");
  assert.equal(iconsRes.icons["starter-echo"].icon_hash, starterInfo.icon_hash);
  assert.equal(iconsRes.icons["starter-echo"].mark.viewBox, "0 0 24 24");
  assert.ok(iconsRes.icons["starter-echo"].mark.shapes.length >= 2);
  assert.ok(iconsRes.icons.codex, "built-in codex icon must also be returned");

  // 4. Declarative get_settings + strict schema validation + write-only secret redline
  const initialSettings = await agents.get_settings("starter-echo");
  assert.deepEqual(initialSettings.settings_status?.session_title, { saved: false, status: "not-running" });
  assert.equal(initialSettings.settings_schema?.find(f => f.key === "session_title")?.activation, "next-session");
  const { settings_status: _status, ...legacy } = initialSettings;
  legacy.settings_schema = legacy.settings_schema?.map(({ activation: _activation, ...field }) => field);
  assert.equal(AgentSettingsSchema.parse(legacy).settings_status, undefined);
  assert.equal(AgentSettingsResultSchema.parse({
    settings: legacy, restart_required: false, restarted: false,
  }).settings.settings_status, undefined);
  assert.ok(initialSettings.settings_schema?.some(field => field.key === "session_title"));
  assert.equal(initialSettings.settings_values?.session_title, "New Session");
  assert.equal(initialSettings.settings_values?.greeting_prefix, "Hello");
  assert.equal(initialSettings.settings_values?.verbose_mode, false);
  assert.equal(initialSettings.settings_values?.channel_tier, "stable");
  assert.equal(Object.prototype.hasOwnProperty.call(initialSettings.settings_values ?? {}, "api_secret"), false);
  assert.deepEqual(initialSettings.configured_secret_keys, []);
  assert.ok(initialSettings.addon_status && initialSettings.addon_status.rows.length >= 3);

  // Reject undeclared setting key & invalid option & oversized text
  await assert.rejects(
    () =>
      agents.update_settings(
        "starter-echo",
        undefined, undefined, undefined, undefined, undefined, undefined,
        undefined, undefined, undefined, undefined, undefined, undefined, undefined,
        { undeclared_key: "boom" },
      ),
    (err: unknown) => err instanceof MeshCallError && err.details?.reason === "unknown_setting_key",
  );
  await assert.rejects(
    () =>
      agents.update_settings(
        "starter-echo",
        undefined, undefined, undefined, undefined, undefined, undefined,
        undefined, undefined, undefined, undefined, undefined, undefined, undefined,
        { channel_tier: "nonexistent" },
      ),
    (err: unknown) => err instanceof MeshCallError && err.details?.reason === "invalid_setting_value",
  );
  await assert.rejects(
    () =>
      agents.update_settings(
        "starter-echo",
        undefined, undefined, undefined, undefined, undefined, undefined,
        undefined, undefined, undefined, undefined, undefined, undefined, undefined,
        { greeting_prefix: "x".repeat(4097) },
      ),
    (err: unknown) => err instanceof MeshCallError && err.details?.reason === "invalid_setting_value",
  );

  // Enable & start starter-echo to test live hot-update vs restart_required
  await agents.enable("starter-echo");
  await host.hub.ensureStarted("starter-echo");

  const secretPlaintext = "sk-starter-write-only-secret-999";
  const afterSecret = await agents.update_settings(
    "starter-echo",
    undefined, undefined, undefined, undefined, undefined, false,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    { greeting_prefix: "Bonjour", verbose_mode: true, api_secret: secretPlaintext },
  );
  assert.equal(afterSecret.restart_required, false, "non-restart settings must hot-update live");
  assert.equal(afterSecret.settings.settings_values?.greeting_prefix, "Bonjour");
  assert.equal(afterSecret.settings.settings_values?.verbose_mode, true);
  assert.deepEqual(afterSecret.settings.configured_secret_keys, ["api_secret"]);
  assert.deepEqual(afterSecret.settings.settings_status?.api_secret, { saved: true, status: "unchanged" });
  assert.deepEqual(afterSecret.settings.settings_status?.verbose_mode, {
    saved: true, status: "applied", effective_value: true,
  });
  assert.equal(
    JSON.stringify(afterSecret).includes(secretPlaintext),
    false,
    "secret plaintext must NEVER appear in update_settings response",
  );

  // Updating another setting without passing api_secret preserves existing secret
  const afterPreserved = await agents.update_settings(
    "starter-echo",
    undefined, undefined, undefined, undefined, undefined, false,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    { greeting_prefix: "Hola" },
  );
  assert.deepEqual(afterPreserved.settings.configured_secret_keys, ["api_secret"]);
  const readBack = await agents.get_settings("starter-echo");
  assert.equal(JSON.stringify(readBack).includes(secretPlaintext), false);
  assert.deepEqual(readBack.configured_secret_keys, ["api_secret"]);

  // Setting secret to null clears it
  const afterClear = await agents.update_settings(
    "starter-echo",
    undefined, undefined, undefined, undefined, undefined, false,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    { api_secret: null },
  );
  assert.deepEqual(afterClear.settings.configured_secret_keys, []);

  // Updating a cold field marks restart_required and keeps the running value.
  const afterChannel = await agents.update_settings(
    "starter-echo",
    undefined, undefined, undefined, undefined, undefined, false,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    { channel_tier: "canary" },
  );
  assert.equal(afterChannel.restart_required, true);
  assert.deepEqual(afterChannel.settings.settings_status?.channel_tier, {
    saved: true, status: "restart", effective_value: "stable",
  });
  assert.deepEqual((await agents.get_settings("starter-echo")).settings_status, afterChannel.settings.settings_status);

  // 4b. P1-4: Real runnable starter-agent-plugin AAP session flow (create -> send -> Echo reply -> rename -> delete)
  const createdSession = await host.hub.createSession(
    {
      agent: "starter-echo",
      cwd: dataDir,
      title: "Starter Live Chat",
    },
    {},
  );
  assert.equal(createdSession.session.status, "idle");
  assert.equal(createdSession.session.title, "Starter Live Chat");
  const starterSid = createdSession.session.id;
  assert.ok(starterSid.startsWith("starter-echo:"), `expected composite starter-echo session id, got ${starterSid}`);

  const sent = await host.hub.send(
    {
      session_id: starterSid,
      client_msg_id: "msg-starter-1",
      parts: [{ type: "text", text: "ping from hub" }],
    },
    {},
  );
  assert.equal(sent.outcome, "started");

  const snap = await host.hub.getSnapshot({ session_id: starterSid }, {});
  assert.equal(snap.turns.length, 1);
  const assistantItem = snap.turns[0]!.items.find((i) => i.type === "message");
  assert.ok(assistantItem && assistantItem.type === "message");
  const replyText = assistantItem.parts.find((p) => p.type === "text")?.text ?? "";
  assert.equal(replyText, "Hola: ping from hub [verbose]", "live hot-updated settings must shape Echo reply");

  // A hot key in a mixed patch must keep working when only the cold override is cleared.
  const changeEcho = (patch: Record<string, unknown>) => agents.update_settings(
    "starter-echo", undefined, undefined, undefined, undefined, undefined, false,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, patch,
  );
  const updates = t.mock.method(host.hub.pluginBridge, "updateAgentRuntime");
  const reset = await changeEcho({ channel_tier: null, greeting_prefix: null, session_title: "Planning" });
  assert.equal(reset.restart_required, false);
  assert.deepEqual(reset.settings.settings_status?.channel_tier, {
    saved: false, status: "unchanged", effective_value: "stable",
  });
  assert.deepEqual(reset.settings.settings_status?.session_title, { saved: true, status: "next-session" });
  assert.deepEqual(reset.settings.settings_status?.greeting_prefix, {
    saved: false, status: "applied", effective_value: "Hello",
  });
  const mixed = await updates.mock.calls.find(call => call.arguments[0].settings?.session_title)?.result;
  assert.deepEqual(mixed?.activationByKey, {
    channel_tier: "unchanged", greeting_prefix: "applied", session_title: "next-session",
  });
  const createUntitled = () => host.hub.createSession({ agent: "starter-echo", cwd: dataDir }, {});
  const planning = await createUntitled();
  assert.equal(planning.session.title, "Hello: Planning");
  assert.equal((await changeEcho({ channel_tier: "canary", verbose_mode: null, session_title: null })).restart_required, true);
  const cold = await updates.mock.calls.find(call => call.arguments[0].settings?.channel_tier === "canary")?.result;
  assert.deepEqual(cold?.activationByKey, {
    channel_tier: "restart", verbose_mode: "applied", session_title: "next-session",
  });
  updates.mock.restore();
  assert.equal((await changeEcho({ channel_tier: null })).restart_required, false);
  assert.equal((await createUntitled()).session.title, "Hello: New Session");
  assert.equal((await host.hub.getSession({ session_id: planning.session.id }, {})).session.title, "Hello: Planning");
  await host.hub.send({
    session_id: starterSid, client_msg_id: "msg-starter-reset", parts: [{ type: "text", text: "again" }],
  }, {});
  const resetReply = await host.hub.getSnapshot({ session_id: starterSid }, {});
  assert.match(JSON.stringify(resetReply.turns.at(-1)), /"Hello: again"/);

  const renamed = await host.hub.renameSession({ session_id: starterSid, title: "Renamed Starter Chat" }, {});
  assert.equal(renamed.session.title, "Renamed Starter Chat");
  const listedSessions = await host.hub.getSessions({ agent: "starter-echo" }, {});
  assert.ok(
    listedSessions.sessions.some((s) => s.id === starterSid && s.title === "Renamed Starter Chat"),
    "renamed starter-echo session must appear in MultiAgentAapHub.getSessions()",
  );

  // 4c. P1-3: Antigravity agy_app_data_dir select dropdown & bilingual addon statuses + Codex confirmPrompt
  const agyDirField = AGY_SETTINGS_SCHEMA.find((f) => f.key === "agy_app_data_dir");
  assert.equal(agyDirField?.type, "select");
  assert.deepEqual(
    agyDirField?.options?.map((o) => o.value),
    ["antigravity-cli", "antigravity"],
  );
  await assert.rejects(
    () =>
      agents.update_settings(
        "antigravity",
        undefined, undefined, undefined, undefined, undefined, false,
        undefined, undefined, undefined, undefined, undefined, undefined, undefined,
        { agy_app_data_dir: "not-a-valid-dir" },
      ),
    (err: unknown) => err instanceof MeshCallError && err.details?.reason === "invalid_setting_value",
  );

  const codexSettings = await agents.get_settings("codex");
  const installCodexAction = codexSettings.actions?.find((a) => a.id === "install_codex_bridge");
  assert.ok(installCodexAction?.confirmPrompt, "install_codex_bridge must include bilingual confirmPrompt");
  const codexServiceRow = codexSettings.addon_status?.rows.find((r) => r.key === "service_state");
  assert.ok(codexServiceRow && typeof codexServiceRow.value === "object", "service_state must be localized");
  const agySettings = await agents.get_settings("antigravity");
  const agyTransportRow = agySettings.addon_status?.rows.find((r) => r.key === "transport");
  const agyPluginStateRow = agySettings.addon_status?.rows.find((r) => r.key === "plugin_state");
  assert.ok(agyTransportRow && typeof agyTransportRow.value === "object", "transport must be localized");
  assert.ok(agyPluginStateRow && typeof agyPluginStateRow.value === "object", "plugin_state must be localized");

  // 5. invoke_agent_action executes plugin action and returns updated addon_status
  const actionRes = await agents.invoke_agent_action("starter-echo", "ping_addon");
  assert.equal(actionRes.ok, true);
  assert.equal(actionRes.data?.cordisSingleton, true);
  assert.equal(actionRes.data?.pingCount, 1);
  assert.ok(actionRes.status?.rows.some((r) => r.key === "ping_count" && r.value === "1"));

  // 6. Device/get_orches_setup_status discovers third-party skillDirs via dataDir pass-through
  const orchesStatus = await device.get_orches_setup_status();
  assert.ok(
    orchesStatus.skill_targets.some((st) => st.id === "starter-echo"),
    "DeviceService must pass dataDir so getOrchesSkillStatus discovers third-party skillDirs",
  );

  // 7. Disable persists across Worker restart; Enable restores it; Reload works
  const disabledRes = await agents.disable_plugin("starter-agent");
  assert.equal(disabledRes.plugin.enabled, false);
  assert.equal(disabledRes.plugin.status, "disabled");
  assert.equal((await agents.list()).agents.some((a) => a.agent_id === "starter-echo"), false);

  await host.pluginHost!.restart();
  const afterRestartPlugins = await agents.list_plugins();
  const persistedDisabled = afterRestartPlugins.plugins.find((p) => p.id === "starter-agent");
  assert.equal(persistedDisabled?.enabled, false, "disabled plugin state must survive Worker restart");
  assert.equal(persistedDisabled?.status, "disabled");

  const reEnabled = await agents.enable_plugin("starter-agent");
  assert.equal(reEnabled.plugin.enabled, true);
  assert.equal(reEnabled.plugin.status, "loaded");
  assert.equal((await agents.list()).agents.some((a) => a.agent_id === "starter-echo"), true);

  const reloaded = await agents.reload_plugin("starter-agent");
  assert.equal(reloaded.plugin.status, "loaded");

  // 8. Safe Mode skips mounting user plugins, keeps enabled=true so user can persist-disable a crashing plugin, then exit_safe_mode respects persisted disable
  await host.pluginHost!.restart({ safeMode: true });
  const safeList = await agents.list();
  assert.equal(safeList.plugin_host?.safe_mode, true);
  const safePlugins = await agents.list_plugins();
  assert.equal(safePlugins.plugin_host.safe_mode, true);
  const safeStarter = safePlugins.plugins.find((p) => p.id === "starter-agent");
  assert.equal(safeStarter?.status, "disabled");
  assert.equal(safeStarter?.enabled, true, "Safe Mode must preserve enabled=true so user can toggle off a faulty plugin");

  // P2-1: Disabling the faulty plugin while still in Safe Mode persists disabled state across exit_safe_mode
  const disabledInSafe = await agents.disable_plugin("starter-agent");
  assert.equal(disabledInSafe.plugin.enabled, false);
  assert.equal(disabledInSafe.plugin.status, "disabled");

  const exited = await agents.exit_safe_mode();
  assert.equal(exited.plugin_host.safe_mode, false);
  const afterExitPlugins = await agents.list_plugins();
  assert.equal(afterExitPlugins.plugins.find((p) => p.id === "starter-agent")?.enabled, false);
  assert.equal((await agents.list()).agents.some((a) => a.agent_id === "starter-echo"), false);

  // Re-enabling brings starter-echo back cleanly
  const restoredAfterSafe = await agents.enable_plugin("starter-agent");
  assert.equal(restoredAfterSafe.plugin.enabled, true);
  assert.equal(restoredAfterSafe.plugin.status, "loaded");
  assert.equal((await agents.list()).agents.some((a) => a.agent_id === "starter-echo"), true);

  // 9. Collaborator ACL enforcement (DeviceGate allowlist + AgentsService direct defense-in-depth)
  assert.equal(isCollaboratorMethodAllowed("aa.v3.Agents", "get_agent_icons"), true);
  for (const ownerOnlyMethod of [
    "invoke_agent_action",
    "list_plugins",
    "install_plugin",
    "uninstall_plugin",
    "enable_plugin",
    "disable_plugin",
    "reload_plugin",
    "exit_safe_mode",
  ]) {
    assert.equal(
      isCollaboratorMethodAllowed("aa.v3.Agents", ownerOnlyMethod),
      false,
      `DeviceGate must deny collaborator access to aa.v3.Agents/${ownerOnlyMethod}`,
    );
  }

  const rpcSvc = host.cordis.get("rpcServices");
  const agentsSvc = rpcSvc?.businessServices.find(
    (s): s is {
      list: (ctx: unknown) => Promise<{ agents: unknown[]; plugin_host?: unknown }>;
      get_agent_icons: (ids: string[], ctx: unknown) => Promise<{ icons: Record<string, unknown> }>;
      invoke_agent_action: (a: string, act: string, inp: undefined, ctx: unknown) => Promise<unknown>;
      list_plugins: (ctx: unknown) => Promise<unknown>;
      install_plugin: (a: undefined, b: undefined, c: undefined, d: undefined, ctx: unknown) => Promise<unknown>;
      uninstall_plugin: (id: string, ctx: unknown) => Promise<unknown>;
      enable_plugin: (id: string, ctx: unknown) => Promise<unknown>;
      disable_plugin: (id: string, ctx: unknown) => Promise<unknown>;
      reload_plugin: (id: string, ctx: unknown) => Promise<unknown>;
      exit_safe_mode: (ctx: unknown) => Promise<unknown>;
    } => Boolean(s && typeof (s as { list_plugins?: unknown }).list_plugins === "function"),
  );
  assert.ok(agentsSvc, "AgentsService must be mounted in rpcServices");

  const collabCaller: CallerIdentity = {
    surface: "remote",
    kind: "remote_plain_client",
    clientId: "principal:share:s1/user:u2/client:c2",
    role: "collaborator",
    shareId: "s1",
    userId: "u2",
  };
  const fakeCollabCtx = {
    metadata: {},
    signal: new AbortController().signal,
  };
  await runWithCaller(collabCaller, async () => {
    const collabList = await agentsSvc.list(fakeCollabCtx);
    assert.equal(
      collabList.plugin_host,
      undefined,
      "Agents/list MUST omit plugin_host for collaborators",
    );
    const collabIcons = await agentsSvc.get_agent_icons(["starter-echo"], fakeCollabCtx);
    assert.ok(collabIcons.icons["starter-echo"], "collaborator must be allowed to call get_agent_icons");

    const ownerCalls: Array<() => Promise<unknown>> = [
      () => agentsSvc.invoke_agent_action("starter-echo", "ping_addon", undefined, fakeCollabCtx),
      () => agentsSvc.list_plugins(fakeCollabCtx),
      () => agentsSvc.install_plugin(undefined, undefined, undefined, undefined, fakeCollabCtx),
      () => agentsSvc.uninstall_plugin("starter-agent", fakeCollabCtx),
      () => agentsSvc.enable_plugin("starter-agent", fakeCollabCtx),
      () => agentsSvc.disable_plugin("starter-agent", fakeCollabCtx),
      () => agentsSvc.reload_plugin("starter-agent", fakeCollabCtx),
      () => agentsSvc.exit_safe_mode(fakeCollabCtx),
    ];
    for (const fn of ownerCalls) {
      await assert.rejects(
        fn,
        (err: unknown) =>
          err instanceof MeshCallError &&
          err.code === "permission_denied" &&
          err.details?.reason === "collaborator_forbidden",
      );
    }
  });

  // 10. Built-in plugin cannot be uninstalled; third-party plugin uninstalls cleanly
  await assert.rejects(
    () => agents.uninstall_plugin("builtin-codex"),
    (err: unknown) => err instanceof MeshCallError && err.details?.reason === "builtin_plugin",
  );
  const removed = await agents.uninstall_plugin("starter-agent");
  assert.equal(removed.removed, true);
  assert.equal(existsSync(path.join(dataDir, "plugins", "starter-agent")), false);
  assert.equal((await agents.list()).agents.some((a) => a.agent_id === "starter-echo"), false);
});
