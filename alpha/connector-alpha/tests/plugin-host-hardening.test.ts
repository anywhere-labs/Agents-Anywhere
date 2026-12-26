import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import * as aapFull from "@anywhere-labs/aap";
import { AapError } from "@anywhere-labs/aap";
import { Context } from "cordis";
import { Mesh, MeshCallError, Router } from "meshcall";

import {
  AAP_SINGLETON_EXPORTS,
  AgentPlatformService,
  buildWorkerEnv,
  deserializeAapError,
  LocalRouterHost,
  PLUGIN_HOST_SERVICE,
  PLUGIN_KV_MAX_KEYS,
  PluginHostSupervisor,
  SessionHintsMirror,
  StateDb,
  type PluginAgentExitedEvent,
} from "../src/index.js";
import { makeTempDir, waitFor } from "./_helpers/test-helpers.js";

test("Wave P2 Hardening (P1-5): AAP_SINGLETON_EXPORTS covers every @anywhere-labs/aap runtime export except CLI export-schema", () => {
  const actual = Object.keys(AAP_SINGLETON_EXPORTS).sort();
  const expected = Object.keys(aapFull)
    .filter((key) => key !== "buildProtocolJsonSchema")
    .sort();
  assert.deepEqual(actual, expected);
});

test("Wave P2 Hardening (P0-3): deserializeAapError maps transport MeshCallError codes to AapError", () => {
  const cases: Array<[string, boolean, string, boolean]> = [
    ["unavailable", true, "internal", true],
    ["deadline_exceeded", true, "internal", true],
    ["cancelled", false, "cancelled", false],
    ["invalid_argument", false, "invalid_argument", false],
    ["permission_denied", false, "unauthenticated", false],
    ["resource_exhausted", true, "busy", true],
    ["not_found", false, "not_found", false],
  ];
  for (const [mcCode, mcRetryable, expectedAapCode, expectedRetryable] of cases) {
    assert.throws(
      () => deserializeAapError(new MeshCallError(mcCode, `msg-${mcCode}`, { retryable: mcRetryable })),
      (err: unknown) => {
        assert.ok(err instanceof AapError, `expected AapError for ${mcCode}`);
        assert.equal(err.code, expectedAapCode);
        assert.equal(err.retryable, expectedRetryable);
        assert.equal(err.details?.meshcall_code, mcCode);
        return true;
      },
    );
  }
});

test(
  "Wave P2 Hardening (P1-2): AgentPlatformService single-flight startAgent, sequential stop-before-start, and awaited unload",
  async (t) => {
    const ctx = new Context();
    const platform = await ctx.use(AgentPlatformService);
    t.after(() => ctx.fiber.dispose());

    let createCalls = 0;
    let closeCalls = 0;
    let closeInFlight = false;
    let releaseCreate: (() => void) | null = null;
    let releaseClose: (() => void) | null = null;

    const unregister = platform.registerAgent({
      manifest: {
        id: "race-agent",
        name: "Race Agent",
        protocol: "aap",
        platforms: ["macos", "linux", "windows"],
      },
      async probe() {
        return { installed: true };
      },
      async createRuntime() {
        assert.equal(closeInFlight, false, "startAgent must wait for previous stopAgent close() to complete");
        createCalls += 1;
        await new Promise<void>((resolve) => {
          releaseCreate = resolve;
        });
        return {
          handler: {} as never,
          protocolVersion: null,
          async close() {
            closeInFlight = true;
            closeCalls += 1;
            await new Promise<void>((resolve) => {
              releaseClose = resolve;
            });
            closeInFlight = false;
          },
          onExit: () => () => undefined,
        };
      },
    });

    // 1. Concurrent startAgent calls coalesce into a single createRuntime() call with identical runtimeEpoch
    const p1 = platform.startAgent("race-agent", {
      title: "Race",
      defaultCwd: os.tmpdir(),
      args: [],
      env: {},
      settings: {},
    });
    const p2 = platform.startAgent("race-agent", {
      title: "Race",
      defaultCwd: os.tmpdir(),
      args: [],
      env: {},
      settings: {},
    });
    await waitFor(() => releaseCreate !== null, 2_000);
    releaseCreate!();
    releaseCreate = null;
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(createCalls, 1, "concurrent startAgent must deduplicate via _starting single-flight map");
    assert.equal(r1.runtimeEpoch, r2.runtimeEpoch);

    // 2. While stopAgent is awaiting handle.close(), a new startAgent waits for close() to complete first
    const stopP = platform.stopAgent("race-agent");
    await waitFor(() => releaseClose !== null, 2_000);
    const restartP = platform.startAgent("race-agent", {
      title: "Race",
      defaultCwd: os.tmpdir(),
      args: [],
      env: {},
      settings: {},
    });
    assert.equal(createCalls, 1, "new startAgent must not call createRuntime before close() finishes");
    releaseClose!();
    releaseClose = null;
    await stopP;
    await waitFor(() => releaseCreate !== null, 2_000);
    releaseCreate!();
    const r3 = await restartP;
    assert.equal(createCalls, 2);
    assert.equal(closeCalls, 1);
    assert.ok(r3.runtimeEpoch > r1.runtimeEpoch);

    // 3. unregister() returns a Promise awaiting handle.close()
    const unloadP = unregister();
    await waitFor(() => releaseClose !== null, 2_000);
    releaseClose!();
    await unloadP;
    assert.equal(closeCalls, 2);
    assert.equal(platform.isAgentRunning("race-agent"), false);
  },
);

test(
  "Wave P2 Hardening (P0-3 / P1-1 / P1-4 / P1-5 / P1-7): notify_agent_exited(runtime_epoch), update_agent_runtime + SessionHints, stream cancel leak fix, symlink escape guard, baselineEnv preservation, external .mjs/.cjs registerHooks singletons, and KV delete + quota",
  { timeout: 45_000 },
  async (t) => {
    const dataDir = makeTempDir(t, "aa-p2-hardening-");
    const externalTmpRoot = makeTempDir(t, "aa-ext-plugins-no-nm-");
    const outsideDir = makeTempDir(t, "aa-outside-secret-");
    writeFileSync(
      path.join(outsideDir, "secret-icon.svg"),
      '<svg viewBox="0 0 16 16"><path d="M1 1H15V15H1Z"/></svg>',
      "utf8",
    );
    writeFileSync(path.join(outsideDir, "evil-entry.mjs"), "export default { apply() {} };\n", "utf8");

    // 1. External ESM plugin in os.tmpdir() (ZERO node_modules + decoy local node_modules/cordis)
    //    Imports "cordis", "@anywhere-labs/plugin-sdk", and "@anywhere-labs/aap" directly!
    const esmDir = path.join(externalTmpRoot, "ext-esm-plugin");
    mkdirSync(path.join(esmDir, "node_modules", "cordis"), { recursive: true });
    writeFileSync(
      path.join(esmDir, "node_modules", "cordis", "package.json"),
      JSON.stringify({ name: "cordis", version: "0.0.0-decoy", type: "module", main: "./index.js" }),
      "utf8",
    );
    writeFileSync(
      path.join(esmDir, "node_modules", "cordis", "index.js"),
      "export const DECOY_CORDIS = true; export class Context {}\n",
      "utf8",
    );
    writeFileSync(
      path.join(esmDir, "aa-plugin.json"),
      JSON.stringify({
        id: "ext-esm-plugin",
        name: "External ESM Plugin",
        version: "1.0.0",
        apiVersion: 1,
        entry: "./index.mjs",
      }),
      "utf8",
    );
    writeFileSync(
      path.join(esmDir, "index.mjs"),
      `
      import { Context, Service } from "cordis";
      import { defineAgentPlugin, PLUGIN_SDK_API_VERSION } from "@anywhere-labs/plugin-sdk";
      import { AapError } from "@anywhere-labs/aap";

      let streamCancelCount = 0;
      let lastLaunchMeta = null;
      let liveExitCb = null;
      let liveSettingsUpdates = [];
      let liveHints = null;

      export default defineAgentPlugin("ext-esm-plugin", (ctx) => ({
        manifest: {
          id: "ext-esm",
          name: "External ESM",
          protocol: "aap",
          platforms: ["macos", "linux", "windows"],
          skillDirs: ["~/.ext-esm/skills"],
          lifecycleHints: {
            probeDependsOn: ["command", "env"],
            reprobeOnLaunchMiss: true,
            autoReconnect: { backoffMs: [50, 100] },
          },
        },
        async probe(probeCtx) {
          return {
            installed: true,
            program: "/ext/esm",
            version: "1.0.0",
            detail: JSON.stringify({
              hasHome: Boolean(probeCtx.env.HOME || probeCtx.env.USERPROFILE),
              hasPath: Boolean(probeCtx.env.PATH),
              baseVar: probeCtx.env.AA_BASE_TEST_VAR ?? null,
            }),
          };
        },
        async createRuntime(launchCtx) {
          liveHints = launchCtx.sessionHints;
          lastLaunchMeta = {
            launchMode: launchCtx.launchMode ?? null,
            hasInitialCatalog: Boolean(launchCtx.initialCatalog),
            sdkVersion: PLUGIN_SDK_API_VERSION,
            sameCordisContext: ctx instanceof Context,
            isServiceCtor: typeof Service === "function",
            isAapErrorCtor: new AapError("internal", "x") instanceof AapError,
            hasDecoyCordis: "DECOY_CORDIS" in (await import("cordis")),
          };
          return {
            protocolVersion: null,
            handler: {
              async getAgents() { return { agents: [] }; },
              async *watchAgents() {},
              async authenticate() { return { status: "authenticated" }; },
              async inspectContext() { return { items: [] }; },
              async getSessions() { return { sessions: [] }; },
              async *watchSessions(_p, callCtx) {
                yield { type: "sessions_snapshot", sessions: [] };
                yield { type: "session_upsert", session: { id: "s1", title: "One" } };
                await new Promise((resolve) => {
                  if (callCtx.signal?.aborted) {
                    streamCancelCount += 1;
                    resolve();
                  } else {
                    callCtx.signal?.addEventListener("abort", () => {
                      streamCancelCount += 1;
                      resolve();
                    }, { once: true });
                  }
                });
              },
              async getSession() { throw new AapError("not_found", "missing"); },
              async createSession() { return { session: { id: "s1" } }; },
              async renameSession() { return { session: { id: "s1" } }; },
              async deleteSession() { return { ok: true }; },
              async forkSession() { return { session: { id: "s2" } }; },
              async rewindSession() { return { epoch: "e1" }; },
              async runSessionAction() { return {}; },
              async getSnapshot() { return { epoch: "e1", turns: [] }; },
              async getTimeline() { return { epoch: "e1", turns: [], has_more: false }; },
              async *watchSession() {},
              async send() { return { turn_id: "t1", status: "accepted" }; },
              async cancelQueued() { return { ok: true }; },
              async promoteQueued() { return { turn_id: "t2", status: "accepted" }; },
              async interrupt() { return { ok: true }; },
              async setSelections() { return { selections: [] }; },
              async runCommand() { return {}; },
              async interact() { return { resolved: true }; },
              async getCommands() { return { commands: [] }; },
              async getSlots() { return { slots: [] }; },
              async *watchSlots() {},
              async getSlot() { return { slot: {} }; },
              async *watchSlot() {},
            },
            async close() {},
            onExit(cb) {
              liveExitCb = cb;
              return () => { if (liveExitCb === cb) liveExitCb = null; };
            },
          };
        },
        lifecycle: {
          async onSettingsChanged(_handle, nextSettings) {
            liveSettingsUpdates.push(nextSettings);
            return { restartRequired: Boolean(nextSettings.forceRestart) };
          },
        },
        actions: {
          async invoke(actionId) {
            if (actionId === "trigger_exit") {
              liveExitCb?.("simulated crash");
              return { ok: true };
            }
            return {
              ok: true,
              data: {
                streamCancelCount,
                lastLaunchMeta,
                liveSettingsUpdates,
                hints: liveHints
                  ? {
                      autoTitleS1: liveHints.shouldAutoTitle("s1"),
                      autoTitleS1Prefixed: liveHints.shouldAutoTitle("ext-esm:s1"),
                      autoTitleS2: liveHints.shouldAutoTitle("s2"),
                      autoTitleUnknown: liveHints.shouldAutoTitle("native-disk-session"),
                      forkChild: liveHints.getForkParent("child-1") ?? null,
                      hasReceipt: liveHints.hasInteractionReceipt("s1", "i-1"),
                    }
                  : null,
              },
            };
          },
        },
      }));
      `,
      "utf8",
    );

    // 2. External CJS plugin in os.tmpdir() requiring "cordis", "@anywhere-labs/plugin-sdk", and "@anywhere-labs/aap"
    const cjsDir = path.join(externalTmpRoot, "ext-cjs-plugin");
    mkdirSync(cjsDir, { recursive: true });
    writeFileSync(
      path.join(cjsDir, "aa-plugin.json"),
      JSON.stringify({
        id: "ext-cjs-plugin",
        name: "External CJS Plugin",
        version: "1.0.0",
        apiVersion: 1,
        entry: "./index.cjs",
      }),
      "utf8",
    );
    writeFileSync(
      path.join(cjsDir, "index.cjs"),
      `
      const { Context } = require("cordis");
      const { defineAgentPlugin } = require("@anywhere-labs/plugin-sdk");
      const { AapError } = require("@anywhere-labs/aap");

      module.exports = defineAgentPlugin("ext-cjs-plugin", (ctx) => ({
        manifest: {
          id: "ext-cjs",
          name: "External CJS",
          protocol: "aap",
          platforms: ["macos", "linux", "windows"],
        },
        async probe() {
          return {
            installed: true,
            detail: JSON.stringify({
              sameCordisContext: ctx instanceof Context,
              isAapError: new AapError("internal", "cjs") instanceof AapError,
            }),
          };
        },
        async createRuntime() {
          throw new AapError("not_found", "unused");
        },
      }));
      `,
      "utf8",
    );

    // 3. Symlink escape negative plugins (icon.svg -> outside, index.mjs -> outside)
    const symIconDir = path.join(externalTmpRoot, "sym-icon-escape");
    mkdirSync(symIconDir, { recursive: true });
    writeFileSync(
      path.join(symIconDir, "aa-plugin.json"),
      JSON.stringify({
        id: "sym-icon-escape",
        name: "Symlink Icon Escape",
        version: "1.0.0",
        apiVersion: 1,
        entry: "./index.mjs",
        icon: "./icon.svg",
      }),
      "utf8",
    );
    writeFileSync(path.join(symIconDir, "index.mjs"), "export default { apply() {} };\n", "utf8");
    symlinkSync(path.join(outsideDir, "secret-icon.svg"), path.join(symIconDir, "icon.svg"));

    const symEntryDir = path.join(externalTmpRoot, "sym-entry-escape");
    mkdirSync(symEntryDir, { recursive: true });
    writeFileSync(
      path.join(symEntryDir, "aa-plugin.json"),
      JSON.stringify({
        id: "sym-entry-escape",
        name: "Symlink Entry Escape",
        version: "1.0.0",
        apiVersion: 1,
        entry: "./index.mjs",
      }),
      "utf8",
    );
    symlinkSync(path.join(outsideDir, "evil-entry.mjs"), path.join(symEntryDir, "index.mjs"));

    const stateDb = new StateDb(dataDir);
    const routerHost = new LocalRouterHost({ dataDir });
    await routerHost.start();

    const exits: PluginAgentExitedEvent[] = [];
    const supervisor = new PluginHostSupervisor({
      router: routerHost,
      dataDir,
      instanceId: "plugin-host-hardening",
      stateDb,
      userPluginDirs: [externalTmpRoot],
    });
    const unsubExit = supervisor.onAgentExit((ev) => exits.push(ev));
    await supervisor.start();
    t.after(async () => {
      unsubExit();
      await supervisor.stop();
      await routerHost.stop();
      stateDb.close();
    });

    const client = supervisor.client;

    // A. Verify external ESM & CJS plugins loaded cleanly AND symlink escapes were blocked
    const plugins = await client.listPlugins();
    const byId = new Map(plugins.map((p) => [p.id, p]));
    assert.equal(byId.get("ext-esm-plugin")?.status, "loaded", byId.get("ext-esm-plugin")?.error ?? "");
    assert.equal(byId.get("ext-cjs-plugin")?.status, "loaded", byId.get("ext-cjs-plugin")?.error ?? "");
    assert.equal(byId.get("sym-icon-escape")?.status, "error");
    assert.match(byId.get("sym-icon-escape")?.error ?? "", /symlink escapes package root/);
    assert.equal(byId.get("sym-entry-escape")?.status, "error");
    assert.match(byId.get("sym-entry-escape")?.error ?? "", /symlink escapes package root/);

    // Verify CJS plugin got exact same Cordis Context & AapError singletons
    const cjsProbe = await client.probeAgent("ext-cjs", { platform: "macos", env: {} });
    assert.deepEqual(JSON.parse(cjsProbe.detail ?? "{}"), {
      sameCordisContext: true,
      isAapError: true,
    });

    // Verify manifest carries Wave P3 declarative fields
    const esmManifest = (await client.listCatalog()).find((m) => m.id === "ext-esm")!;
    assert.deepEqual(esmManifest.skillDirs, ["~/.ext-esm/skills"]);
    assert.deepEqual(esmManifest.lifecycleHints, {
      probeDependsOn: ["command", "env"],
      reprobeOnLaunchMiss: true,
      autoReconnect: { backoffMs: [50, 100] },
    });

    // B. Verify baselineEnv preservation on empty env: {} + setBaseEnv update
    await client.setBaseEnv({ AA_BASE_TEST_VAR: "from-base" });
    const esmProbe = await client.probeAgent("ext-esm", { platform: "macos", env: {} });
    assert.deepEqual(JSON.parse(esmProbe.detail ?? "{}"), {
      hasHome: true,
      hasPath: true,
      baseVar: "from-base",
    });

    // C. start_agent with launchMode, initialCatalog, sessionHints (allowlist) -> monotonic runtime_epoch
    const started1 = await client.startAgent({
      agentId: "ext-esm",
      title: "Ext ESM",
      defaultCwd: dataDir,
      launchMode: "background_reconnect",
      initialCatalog: { models: [] } as never,
      sessionHints: {
        autoTitleEnabled: true,
        autoTitleAllowedSessions: ["ext-esm:s1"],
        forkParents: { "ext-esm:child-1": "parent-0" },
        resolvedInteractions: { "ext-esm:s1": ["i-1"] },
      },
    });
    assert.equal(started1.runtime_epoch, 1);

    const state1 = await client.invokeAction("ext-esm", "inspect");
    assert.deepEqual(state1.data?.lastLaunchMeta, {
      launchMode: "background_reconnect",
      hasInitialCatalog: true,
      sdkVersion: 1,
      sameCordisContext: true,
      isServiceCtor: true,
      isAapErrorCtor: true,
      hasDecoyCordis: false,
    });
    assert.deepEqual(state1.data?.hints, {
      autoTitleS1: true,
      autoTitleS1Prefixed: true,
      autoTitleS2: false,
      autoTitleUnknown: false,
      forkChild: "parent-0",
      hasReceipt: true,
    });

    // D. update_agent_runtime updates allowlist hints synchronously and calls lifecycle.onSettingsChanged
    const upd1 = await client.updateAgentRuntime({
      agentId: "ext-esm",
      settings: { mode: "turbo", forceRestart: false },
      hintsPatch: {
        removeAutoTitleAllowed: ["s1"],
        addAutoTitleAllowed: ["ext-esm:s2"],
        forkParentsSet: { "child-1": null },
        resolvedInteractionsClear: ["s1"],
      },
    });
    assert.equal(upd1.restart_required, false);

    const upd2 = await client.updateAgentRuntime({
      agentId: "ext-esm",
      settings: { forceRestart: true },
    });
    assert.equal(upd2.restart_required, true);

    const state2 = await client.invokeAction("ext-esm", "inspect");
    assert.deepEqual(state2.data?.hints, {
      autoTitleS1: false,
      autoTitleS1Prefixed: false,
      autoTitleS2: true,
      autoTitleUnknown: false,
      forkChild: null,
      hasReceipt: false,
    });

    // E. Consumer early `break` on aapStream MUST cancel server-side stream (zero leak!)
    const handler = client.createRemoteAapHandler("ext-esm");
    let received = 0;
    for await (const _ev of handler.watchSessions({}, {})) {
      received += 1;
      if (received === 1) break;
    }
    assert.equal(received, 1);
    await waitFor(async () => {
      const s = await client.invokeAction("ext-esm", "inspect");
      return Number(s.data?.streamCancelCount ?? 0) >= 1;
    }, 5_000);

    // F. Unexpected runtime exit sends notify_agent_exited with matching runtime_epoch
    await client.invokeAction("ext-esm", "trigger_exit");
    await waitFor(() => exits.length === 1, 5_000);
    assert.equal(exits[0]?.agentId, "ext-esm");
    assert.equal(exits[0]?.runtimeEpoch, 1);
    assert.equal(exits[0]?.reason, "simulated crash");

    const started2 = await client.startAgent({
      agentId: "ext-esm",
      title: "Ext ESM",
      defaultCwd: dataDir,
    });
    assert.equal(started2.runtime_epoch, 2);

    // G. StateDb KV delete removes row completely (no "null" tombstone) + enforces 64-key / 256 KiB quotas
    {
      await using pluginMesh = await Mesh.connect(new Router(routerHost.url), {
        credentials: routerHost.pluginHostCredentials(),
      });
      await pluginMesh.unary(PLUGIN_HOST_SERVICE, "set_plugin_kv", {
        plugin_id: "ext-esm-plugin",
        key: "temp_key",
        value: "hello",
      });
      assert.equal(stateDb.listKvByPrefix("plugin_kv:ext-esm-plugin:").length, 1);

      await pluginMesh.unary(PLUGIN_HOST_SERVICE, "set_plugin_kv", {
        plugin_id: "ext-esm-plugin",
        key: "temp_key",
        value: null,
      });
      assert.equal(
        stateDb.listKvByPrefix("plugin_kv:ext-esm-plugin:").length,
        0,
        "setting KV value to null must DELETE the SQLite row rather than storing a 'null' tombstone",
      );

      // Fill to 64 keys -> 65th key rejected with quota error; overwriting existing key succeeds
      for (let i = 0; i < PLUGIN_KV_MAX_KEYS; i += 1) {
        await pluginMesh.unary(PLUGIN_HOST_SERVICE, "set_plugin_kv", {
          plugin_id: "ext-esm-plugin",
          key: `k${i}`,
          value: "v",
        });
      }
      await assert.rejects(
        () =>
          pluginMesh.unary(PLUGIN_HOST_SERVICE, "set_plugin_kv", {
            plugin_id: "ext-esm-plugin",
            key: "k_overflow",
            value: "v",
          }),
        (err: unknown) =>
          (err as { details?: { reason?: string } }).details?.reason === "plugin_kv_quota_exceeded",
      );
      // Overwriting an existing key stays within 64-key limit
      await pluginMesh.unary(PLUGIN_HOST_SERVICE, "set_plugin_kv", {
        plugin_id: "ext-esm-plugin",
        key: "k0",
        value: "v2",
      });

      // Exceeding 256 KiB byte quota is rejected cleanly
      const bigChunk = "x".repeat(60_000);
      for (let i = 0; i < 4; i += 1) {
        await pluginMesh.unary(PLUGIN_HOST_SERVICE, "set_plugin_kv", {
          plugin_id: "ext-cjs-plugin",
          key: `b${i}`,
          value: bigChunk,
        });
      }
      await assert.rejects(
        () =>
          pluginMesh.unary(PLUGIN_HOST_SERVICE, "set_plugin_kv", {
            plugin_id: "ext-cjs-plugin",
            key: "b_overflow",
            value: bigChunk,
          }),
        (err: unknown) =>
          (err as { details?: { reason?: string } }).details?.reason === "plugin_kv_quota_exceeded",
      );
    }
  },
);

test("Wave P3-A Reef #1 & #2: SessionHintsMirror allowlist semantics + AgentPlatformService sync onExit race guard", async (t) => {
  // 1. Direct SessionHintsMirror allowlist semantics (matches StateDb.canAutoTitleSession)
  const mirror = new SessionHintsMirror(
    {
      autoTitleEnabled: true,
      autoTitleAllowedSessions: ["codex:s-tracked"],
      forkParents: { "codex:child-a": "parent-a" },
      resolvedInteractions: { "codex:s-tracked": ["int-1"] },
    },
    "codex",
  );
  assert.equal(mirror.shouldAutoTitle("s-tracked"), true);
  assert.equal(mirror.shouldAutoTitle("codex:s-tracked"), true);
  assert.equal(mirror.shouldAutoTitle("unknown-native-session"), false);
  assert.equal(mirror.getForkParent("child-a"), "parent-a");
  assert.equal(mirror.getForkParent("codex:child-a"), "parent-a");
  assert.equal(mirror.hasInteractionReceipt("s-tracked", "int-1"), true);

  mirror.applyPatch({
    addAutoTitleAllowed: ["s-added"],
    removeAutoTitleAllowed: ["s-tracked"],
  });
  assert.equal(mirror.shouldAutoTitle("s-tracked"), false);
  assert.equal(mirror.shouldAutoTitle("s-added"), true);

  mirror.applyPatch({ autoTitleEnabled: false });
  assert.equal(mirror.shouldAutoTitle("s-added"), false);

  // 2. Synchronous handle.onExit() callback during startAgent must NOT leak a dead handle into _live
  //    and MUST still emit onAgentExit with the runtimeEpoch and reason.
  const ctx = new Context();
  const platform = await ctx.use(AgentPlatformService);
  t.after(() => ctx.fiber.dispose());

  const exitEvents: PluginAgentExitedEvent[] = [];
  const offExit = platform.onAgentExit((ev) => exitEvents.push(ev));
  t.after(offExit);

  let unsubCalled = 0;
  platform.registerAgent({
    manifest: {
      id: "sync-exit-agent",
      name: "Sync Exit Agent",
      protocol: "aap",
      platforms: ["macos", "linux", "windows"],
    },
    async probe() {
      return { installed: true };
    },
    async createRuntime() {
      return {
        handler: {} as never,
        protocolVersion: null,
        async close() {},
        onExit(cb) {
          cb("exited synchronously during registration");
          return () => {
            unsubCalled += 1;
          };
        },
      };
    },
  });

  const started = await platform.startAgent("sync-exit-agent", {
    title: "Sync Exit",
    defaultCwd: os.tmpdir(),
    args: [],
    env: {},
    settings: {},
  });
  assert.equal(started.agentId, "sync-exit-agent");
  assert.equal(started.runtimeEpoch, 1);
  assert.equal(
    platform.isAgentRunning("sync-exit-agent"),
    false,
    "dead handle whose onExit fired synchronously must not stay registered in _live",
  );
  assert.equal(unsubCalled, 1, "unsubExit must be invoked for synchronous exit");
  assert.equal(exitEvents.length, 1);
  assert.deepEqual(exitEvents[0], {
    agentId: "sync-exit-agent",
    runtimeEpoch: 1,
    reason: "exited synchronously during registration",
  });
});

test(
  "Wave P3-A Reef #3: buildWorkerEnv preserves enterprise TLS CAs, worker strips child-env PRIVATE_KEYS from child agents while exposing hostRuntime.bundledNodeBin",
  { timeout: 35_000 },
  async (t) => {
    // 1. Unit check on buildWorkerEnv allowlist
    const workerEnv = buildWorkerEnv({
      PATH: "/usr/bin",
      NODE_EXTRA_CA_CERTS: "/corp/ca.pem",
      SSL_CERT_FILE: "/corp/cert.pem",
      SSL_CERT_DIR: "/corp/certs",
      AA_BUNDLED_NODE_BIN: "/bundled/node",
      AA_CONTROL_ACCESS_TOKEN: "secret-should-never-pass",
      OPENAI_API_KEY: "sk-secret",
    });
    assert.equal(workerEnv.NODE_EXTRA_CA_CERTS, "/corp/ca.pem");
    assert.equal(workerEnv.SSL_CERT_FILE, "/corp/cert.pem");
    assert.equal(workerEnv.SSL_CERT_DIR, "/corp/certs");
    assert.equal(workerEnv.AA_BUNDLED_NODE_BIN, "/bundled/node");
    assert.equal(workerEnv.AA_CONTROL_ACCESS_TOKEN, undefined);
    assert.equal(workerEnv.OPENAI_API_KEY, undefined);

    // 2. Real Worker integration check: AA_BUNDLED_NODE_BIN & ELECTRON_RUN_AS_NODE must NEVER appear
    //    in plugin probeCtx.env while NODE_EXTRA_CA_CERTS is preserved and ctx.hostRuntime still sees bundledNodeBin.
    const dataDir = makeTempDir(t, "aa-p3a-env-");
    const pluginRoot = makeTempDir(t, "aa-p3a-env-plugin-");
    const envPluginDir = path.join(pluginRoot, "env-inspector");
    mkdirSync(envPluginDir, { recursive: true });
    writeFileSync(
      path.join(envPluginDir, "aa-plugin.json"),
      JSON.stringify({
        id: "env-inspector",
        name: "Env Inspector",
        version: "1.0.0",
        apiVersion: 1,
        entry: "./index.mjs",
      }),
      "utf8",
    );
    writeFileSync(
      path.join(envPluginDir, "index.mjs"),
      `
      import { defineAgentPlugin } from "@anywhere-labs/plugin-sdk";
      export default defineAgentPlugin("env-inspector", (ctx) => ({
        manifest: {
          id: "env-inspector",
          name: "Env Inspector",
          protocol: "aap",
          platforms: ["macos", "linux", "windows"],
        },
        async probe(probeCtx) {
          return {
            installed: true,
            detail: JSON.stringify({
              hasBundledNodeInProbeEnv: "AA_BUNDLED_NODE_BIN" in probeCtx.env,
              hasElectronShimInProbeEnv: "ELECTRON_RUN_AS_NODE" in probeCtx.env,
              hasOrchesEntryInProbeEnv: "AA_ORCHES_ENTRY" in probeCtx.env,
              hasCaCert: probeCtx.env.NODE_EXTRA_CA_CERTS ?? null,
              hasSslCertFile: probeCtx.env.SSL_CERT_FILE ?? null,
              hasSslCertDir: probeCtx.env.SSL_CERT_DIR ?? null,
              hostRuntimeBundledNode: ctx.hostRuntime.bundledNodeBin,
            }),
          };
        },
        async createRuntime() {
          throw new Error("unused");
        },
      }), ["hostRuntime"]);
      `,
      "utf8",
    );

    const prevBundled = process.env.AA_BUNDLED_NODE_BIN;
    const prevCa = process.env.NODE_EXTRA_CA_CERTS;
    const prevSslFile = process.env.SSL_CERT_FILE;
    const prevSslDir = process.env.SSL_CERT_DIR;
    process.env.AA_BUNDLED_NODE_BIN = process.execPath;
    process.env.NODE_EXTRA_CA_CERTS = "/corp/ca-bundle.pem";
    process.env.SSL_CERT_FILE = "/corp/ssl-file.pem";
    process.env.SSL_CERT_DIR = "/corp/ssl-dir";

    const restoreEnv = () => {
      if (prevBundled === undefined) delete process.env.AA_BUNDLED_NODE_BIN;
      else process.env.AA_BUNDLED_NODE_BIN = prevBundled;
      if (prevCa === undefined) delete process.env.NODE_EXTRA_CA_CERTS;
      else process.env.NODE_EXTRA_CA_CERTS = prevCa;
      if (prevSslFile === undefined) delete process.env.SSL_CERT_FILE;
      else process.env.SSL_CERT_FILE = prevSslFile;
      if (prevSslDir === undefined) delete process.env.SSL_CERT_DIR;
      else process.env.SSL_CERT_DIR = prevSslDir;
    };

    const routerHost = new LocalRouterHost({ dataDir });
    await routerHost.start();
    const supervisor = new PluginHostSupervisor({
      router: routerHost,
      dataDir,
      instanceId: "plugin-host-p3a-env",
      userPluginDirs: [pluginRoot],
    });
    try {
      await supervisor.start();
    } finally {
      restoreEnv();
    }
    t.after(async () => {
      await supervisor.stop();
      await routerHost.stop();
    });

    const probe = await supervisor.client.probeAgent("env-inspector", {
      platform: "macos",
      env: {
        AA_BUNDLED_NODE_BIN: "/should-be-stripped",
        ELECTRON_RUN_AS_NODE: "1",
        AA_ORCHES_ENTRY: "/should-be-stripped",
      },
    });
    assert.deepEqual(JSON.parse(probe.detail ?? "{}"), {
      hasBundledNodeInProbeEnv: false,
      hasElectronShimInProbeEnv: false,
      hasOrchesEntryInProbeEnv: false,
      hasCaCert: "/corp/ca-bundle.pem",
      hasSslCertFile: "/corp/ssl-file.pem",
      hasSslCertDir: "/corp/ssl-dir",
      hostRuntimeBundledNode: process.execPath,
    });
  },
);
