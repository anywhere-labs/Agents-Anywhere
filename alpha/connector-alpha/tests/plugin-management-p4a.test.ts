import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

import { Mesh, MeshCallError, Router } from "meshcall";

import { AgentsClient } from "../generated/clients/agents.js";
import { DeviceClient } from "../generated/clients/device.js";
import {
  ConnectorHost,
  installPluginPackage,
  MAX_PLUGIN_ARCHIVE_COMPRESSED_BYTES,
  MAX_PLUGIN_ARCHIVE_UNCOMPRESSED_BYTES,
} from "../src/index.js";
import { runWithCaller, type CallerIdentity } from "../src/common/caller.js";
import { isCollaboratorMethodAllowed } from "../src/security/device-gate.js";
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
  assert.ok(initialSettings.settings_schema && initialSettings.settings_schema.length === 4);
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

  // Updating restartRequired=true field marks restart_required
  const afterChannel = await agents.update_settings(
    "starter-echo",
    undefined, undefined, undefined, undefined, undefined, false,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    { channel_tier: "canary" },
  );
  assert.equal(afterChannel.restart_required, true);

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

  // 8. Safe Mode entry skips user plugins; exit_safe_mode restores them
  await host.pluginHost!.restart({ safeMode: true });
  const safeList = await agents.list();
  assert.equal(safeList.plugin_host?.safe_mode, true);
  const safePlugins = await agents.list_plugins();
  assert.equal(safePlugins.plugin_host.safe_mode, true);
  assert.equal(safePlugins.plugins.find((p) => p.id === "starter-agent")?.status, "disabled");

  const exited = await agents.exit_safe_mode();
  assert.equal(exited.plugin_host.safe_mode, false);
  const afterExitList = await agents.list();
  assert.equal(afterExitList.plugin_host?.safe_mode, false);
  assert.equal(afterExitList.agents.some((a) => a.agent_id === "starter-echo"), true);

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
