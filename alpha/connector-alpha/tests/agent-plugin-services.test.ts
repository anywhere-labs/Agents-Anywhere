import assert from "node:assert/strict";
import os from "node:os";
import test from "node:test";

import { Context, Service } from "cordis";

import { AgentPlatformService, PluginLoaderService } from "../src/plugin-host/index.js";
import { defineAgentPlugin, type AgentHandle, type AgentPluginDefinition } from "../src/plugin-sdk/index.js";
import { createDeferred, flushTurns } from "./_helpers/test-helpers.js";

const launch = { title: "Example", defaultCwd: os.tmpdir(), args: [], env: {}, settings: {} };

function legacy(id: string, close: AgentHandle["close"] = async () => {}): AgentPluginDefinition {
  return {
    manifest: { id, name: id, protocol: "aap", platforms: ["linux"], aliases: [id + "-alias"] },
    async probe() { return { installed: true, program: this.manifest.id }; },
    async createRuntime() {
      return { handler: {} as AgentHandle["handler"], close, onExit: () => () => {} };
    },
  };
}

function pkg(id: string, plugin: unknown) {
  return { manifest: { id, name: id, apiVersion: 1, version: "1", entry: "inline" }, plugin };
}

test("a failed multi-agent plugin leaves no IDs or aliases, even before returning its disposer", async (t) => {
  const root = new Context();
  t.after(() => root.fiber.dispose());
  const host = await root.use(AgentPlatformService);
  const loader = await root.use(PluginLoaderService, {
    builtinModules: [pkg("broken", {
      inject: ["agentPlatform"],
      apply(ctx: Context) {
        ctx.agentPlatform.registerAgent(legacy("first"));
        ctx.agentPlatform.registerAgent(legacy("first-alias"));
      },
    })],
  });
  assert.equal(loader.listPlugins()[0]?.status, "error");
  assert.equal(host.hasAgent("first"), false);
  assert.equal(host.hasAgent("first-alias"), false);
  const remove = host.registerAgent(legacy("first"));
  await remove();
});

test("a missing inject must not silently activate a failed plugin when that dependency arrives", async (t) => {
  const root = new Context();
  t.after(() => root.fiber.dispose());
  const host = await root.use(AgentPlatformService);
  const loader = await root.use(PluginLoaderService, {
    builtinModules: [pkg("pending", {
      inject: ["agentPlatform", "delayedService"],
      apply(ctx: Context) { return ctx.agentPlatform.registerAgent(legacy("late")); },
    })],
  });
  assert.equal(loader.listPlugins()[0]?.status, "error");
  root.provide("delayedService", {});
  await flushTurns();
  assert.equal(host.hasAgent("late"), false);
  assert.equal((await loader.enablePlugin("pending")).status, "loaded");
  assert.equal(host.hasAgent("late"), true);
});

test("disable withdraws routes before close and waits for that handle", async (t) => {
  const root = new Context();
  t.after(() => root.fiber.dispose());
  const host = await root.use(AgentPlatformService);
  const closing = createDeferred();
  const release = createDeferred();
  const loader = await root.use(PluginLoaderService, {
    builtinModules: [pkg("owner", {
      inject: ["agentPlatform"],
      apply(ctx: Context) {
        return ctx.agentPlatform.registerAgent(legacy("slow", async () => {
          closing.resolve();
          await release.promise;
        }));
      },
    })],
  });
  await host.startAgent("slow-alias", launch);
  let disabled = false;
  const disabling = loader.disablePlugin("owner").then(() => { disabled = true; });
  await closing.promise;
  try {
    assert.equal(disabled, false);
    assert.equal(host.hasAgent("slow"), false);
    await assert.rejects(host.probeAgent("slow-alias", { platform: "linux", env: {} }), /Unknown/);
  } finally {
    release.resolve();
    await disabling;
  }
});

test("an old disposer cannot unpublish an alias or close a replacement runtime", async (t) => {
  const root = new Context();
  t.after(() => root.fiber.dispose());
  const host = await root.use(AgentPlatformService);
  const remove = host.registerAgent(legacy("same"));
  await remove();
  const removeNext = host.registerAgent(legacy("same"));
  const started = await host.startAgent("same", launch);
  assert.equal(started.supportsRestartCheck, false);
  assert.equal(await host.canRestartAgent("same", started.runtimeEpoch), false);
  await remove();
  assert.equal(host.hasAgent("same-alias"), true);
  assert.equal(host.isAgentRunning("same"), true);
  await removeNext();
});

test("a throwing exit subscription closes the handle that failed startup", async (t) => {
  const root = new Context();
  t.after(() => root.fiber.dispose());
  const host = await root.use(AgentPlatformService);
  let closes = 0;
  const def = legacy("bad-exit", async () => { closes++; });
  host.registerAgent({
    ...def,
    async createRuntime(ctx) {
      return { ...await def.createRuntime(ctx), onExit() { throw new Error("subscription failed"); } };
    },
  });
  await assert.rejects(host.startAgent("bad-exit", launch), /subscription failed/);
  assert.equal(host.isAgentRunning("bad-exit"), false);
  assert.equal(closes, 1);
});

test("each Agent binds its own runtime and optional services, including direct legacy registration", async (t) => {
  const root = new Context();
  t.after(() => root.fiber.dispose());
  const host = await root.use(AgentPlatformService);
  const scopes: Context[] = [];
  const plugin = (id: string) => defineAgentPlugin(id, (ctx) => {
    scopes.push(ctx);
    const { manifest, createRuntime } = legacy(id);
    return {
      manifest,
      agentRuntime: { async probe() { return { installed: true, program: id }; }, createRuntime },
      usage: { async readUsage() { return { available: true, plan: id }; } },
    };
  });
  const a = root.use(plugin("alpha"));
  await a;
  await root.use(plugin("beta"));
  const removeLegacy = host.registerAgent(legacy("flat"));
  const probe = (id: string) => host.probeAgent(id, { platform: "linux", env: {} });
  assert.equal((await probe("flat-alias")).program, "flat");
  assert.equal(root.get("agentRuntime"), undefined);
  assert.equal(root.get("usage"), undefined);
  assert.notEqual(scopes[0]!.get("agentRuntime"), scopes[1]!.get("agentRuntime"));
  assert.equal((await host.readUsage("alpha", { env: {} })).plan, "alpha");
  // Rebinding in Cordis must change the real dispatch path, even after registration.
  scopes[0]!.set("agentRuntime", legacy("override"));
  scopes[0]!.set("usage", { async readUsage() { return { available: true, plan: "live" }; } });
  assert.equal((await probe("alpha")).program, "override");
  assert.equal((await host.readUsage("alpha", { env: {} })).plan, "live");
  assert.equal((await probe("beta")).program, "beta");
  await a.dispose();
  assert.equal(scopes[0]!.get("usage"), undefined);
  assert.equal(scopes[0]!.get("agentRuntime"), undefined);
  assert.equal(host.hasAgent("alpha-alias"), false);
  assert.equal((await host.readUsage("beta", { env: {} })).plan, "beta");
  await removeLegacy();
});

test("native Cordis components lose and regain dependencies without unloading either Agent", async (t) => {
  const root = new Context();
  t.after(() => root.fiber.dispose());
  const host = await root.use(AgentPlatformService);
  const stops: string[] = [];
  class Usage extends Service {
    static inject = ["agentRuntime", "quotaSource"];
    constructor(ctx: Context, readonly id: string) { super(ctx, "usage"); }
    [Service.init]() { return () => { stops.push(this.id); }; }
    async readUsage() {
      const { program } = await this.ctx.agentRuntime.probe({ platform: "linux", env: {} });
      return { available: true, plan: program + this.ctx.get("quotaSource") };
    }
  }
  const plugin = (id: string) => pkg(id, defineAgentPlugin(id, async (ctx) => {
    await ctx.use((child: Context) => { child.provide("agentRuntime", legacy(id)); });
    ctx.use(Usage, id);
    return { manifest: legacy(id).manifest };
  }));
  const loader = await root.use(PluginLoaderService, { builtinModules: [plugin("one"), plugin("two")] });
  const read = (id: string) => host.readUsage(id, { env: {} });
  const hasUsage = () => host.listCatalog().map(m => m.capabilities?.supportsUsage);
  assert.deepEqual(hasUsage(), [false, false]);
  const remove = root.provide("quotaSource", "-v1");
  await flushTurns();
  assert.deepEqual(hasUsage(), [true, true]);
  assert.equal((await read("one")).plan, "one-v1");
  assert.equal((await read("two")).plan, "two-v1");
  await remove();
  assert.deepEqual(stops.sort(), ["one", "two"]);
  assert.deepEqual(hasUsage(), [false, false]);
  assert.equal((await read("one")).available, false);
  assert.equal((await host.probeAgent("two", { platform: "linux", env: {} })).program, "two");
  root.provide("quotaSource", "-v2");
  await flushTurns();
  await loader.disablePlugin("one");
  assert.equal(host.hasAgent("one-alias"), false);
  assert.equal((await read("two")).plan, "two-v2");
  await loader.disablePlugin("two");
  assert.deepEqual(stops, ["one", "two", "one", "two"]);
  assert.deepEqual(host.listCatalog(), []);
  assert.equal(root.get("usage"), undefined);
});

test("unused v1 executor properties do not advertise install or update", async (t) => {
  const root = new Context();
  t.after(() => root.fiber.dispose());
  const host = await root.use(AgentPlatformService);
  const unused = async () => ({ ok: true, output: "" });
  host.registerAgent({ ...legacy("unused"), ops: { install: unused, update: unused } });
  const caps = host.listCatalog()[0]?.capabilities;
  assert.equal(caps?.supportsInstall, false);
  assert.equal(caps?.supportsUpdate, false);
});

test("a malformed JS service rolls back earlier provisions", async (t) => {
  const root = new Context();
  t.after(() => root.fiber.dispose());
  const host = await root.use(AgentPlatformService);
  assert.throws(() => host.registerAgent({ ...legacy("invalid"), usage: {} as never }), /readUsage/);
  assert.equal(host.hasAgent("invalid"), false);
  const remove = host.registerAgent(legacy("invalid"));
  await remove();
});
