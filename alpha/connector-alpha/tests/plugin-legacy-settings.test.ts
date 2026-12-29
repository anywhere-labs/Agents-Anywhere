import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { Mesh, Router } from "meshcall";
import { AgentsClient } from "../generated/clients/agents.js";
import { ConnectorHost } from "../src/index.js";
import { makeTempDir } from "./_helpers/test-helpers.js";

// Keep the API v1 Starter Echo shape, including one aggregate result and no canRestart hook.
function legacyEcho(dir: string, id: string) {
  const pkg = path.join(dir, id);
  mkdirSync(pkg);
  writeFileSync(path.join(pkg, "aa-plugin.json"), JSON.stringify({ id, apiVersion: 1, entry: "index.mjs" }));
  writeFileSync(path.join(pkg, "index.mjs"), `
    import { defineAgentPlugin } from "@anywhere-labs/plugin-sdk";
    import { appendFileSync, existsSync, writeFileSync } from "node:fs";
    const file = ${JSON.stringify(path.join(dir, id + ".log"))};
    export default defineAgentPlugin("${id}", () => ({
      manifest: {
        id: "${id}", name: "Starter Echo", protocol: "aap", platforms: ["macos", "linux", "windows"],
        settingsSchema: [
          { key: "greeting_prefix", type: "text", defaultValue: "Hello", restartRequired: false, label: "Greeting" },
          { key: "verbose_mode", type: "boolean", defaultValue: false, restartRequired: false, label: "Verbose" },
          { key: "channel_tier", type: "select", defaultValue: "stable", restartRequired: true, label: "Channel",
            options: ["stable", "canary"].map(value => ({value, label: value})) },
        ],
      },
      async probe() { return {installed: true, program: "${id}"}; },
      async createRuntime({settings}) {
        return {
          _starterState: {prefix: settings.greeting_prefix, verbose: settings.verbose_mode},
          handler: {
            async getAgents() { return {agents: []}; }, async getSessions() { return {sessions: []}; },
            async *watchAgents() {}, async *watchSessions() {},
          },
          onExit() {return () => {};}, async close() {writeFileSync(file + ".closed", "1");},
        };
      },
      lifecycle: {
        async onSettingsChanged(handle, patch) {
          appendFileSync(file, JSON.stringify(patch) + "\\n");
          if (patch.greeting_prefix === "retry" && !existsSync(file + ".retry")) {
            writeFileSync(file + ".retry", "1");
            throw new Error("sensitive-hook-detail");
          }
          if (typeof patch.greeting_prefix === "string") handle._starterState.prefix = patch.greeting_prefix;
          if (typeof patch.verbose_mode === "boolean") handle._starterState.verbose = patch.verbose_mode;
          return { restartRequired: Object.hasOwn(patch, "channel_tier") };
        },
      },
    }));
  `);
  return pkg;
}

test("two independent v1 Echo packages retain raw null, isolate restart reasons and reject failed hot updates", async (t) => {
  const dir = makeTempDir(t, "aa-legacy-echo-");
  const host = new ConnectorHost({
    dataDir: dir, skipLock: true, port: 0, mcpPort: 0, enablePresence: false,
    lanOptions: { disableMdns: true }, hubOptions: { tickIntervalMs: 0 },
  });
  const ready = await host.start();
  const mesh = await Mesh.connect(new Router(ready.router_url), { token: ready.admin_token, retry: false });
  t.after(async () => { await mesh.close(); await host.stop(); });
  const agents = new AgentsClient(mesh, ready.local_tunnel.device_id);
  const update = (id: string, patch: Record<string, unknown>) =>
    agents.update_settings(id, undefined, undefined, undefined, undefined, undefined, true,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, patch);
  const listed = async (id: string) => (await agents.list()).agents.find(a => a.agent_id === id)?.restart_required;
  const one = "legacy-one", two = "legacy-two";
  for (const id of [one, two]) {
    const installed = await agents.install_plugin(legacyEcho(dir, id));
    assert.equal(installed.plugin.status, "loaded");
    await host.hub.enableAgent(id);
    await host.hub.ensureStarted(id);
    assert.equal((await update(id, { channel_tier: "canary" })).restart_required, true);
  }
  assert.equal((await update(one, { channel_tier: null })).restart_required, false);
  assert.equal(await listed(one), false);
  assert.equal(await listed(two), true);
  await assert.rejects(update(two, { greeting_prefix: "retry" }), (error: Error) => {
    assert.match(error.message, /saved/);
    assert.doesNotMatch(error.message + JSON.stringify(error), /sensitive-hook-detail/);
    return true;
  });
  assert.equal(await listed(two), true);
  assert.equal((await agents.get_settings(two)).settings_values?.greeting_prefix, "retry");
  assert.deepEqual((await agents.get_settings(two)).settings_status?.greeting_prefix, {
    saved: true, status: "failed", retryable: true,
  });
  assert.equal((await update(two, { greeting_prefix: "retry" })).restart_required, true);
  assert.equal((await update(one, { channel_tier: "canary", verbose_mode: true })).restart_required, true);
  const reset = await update(one, { channel_tier: null });
  assert.equal(reset.settings.settings_values?.verbose_mode, true);
  assert.deepEqual(reset.settings.settings_status?.verbose_mode, { saved: true, status: "unknown" });
  assert.equal(reset.restart_required, false);
  assert.equal(await listed(one), false);
  const patches = (id: string) => readFileSync(path.join(dir, id + ".log"), "utf8").trim().split("\n").map(row => JSON.parse(row));
  assert.deepEqual(patches(one).slice(-2), [{ channel_tier: "canary", verbose_mode: true }, { channel_tier: null }]);
  assert.equal(patches(two).filter(row => row.greeting_prefix === "retry").length, 2);
  assert.equal(existsSync(path.join(dir, one + ".log.closed")), false);
});
