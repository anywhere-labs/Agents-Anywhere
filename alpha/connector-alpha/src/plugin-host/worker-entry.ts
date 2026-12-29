/**
 * Isolated Agent Plugin Host child-process entry point (Wave P1/P2+).
 *
 * Security & lifecycle invariants:
 * - Immediately strips `ELECTRON_RUN_AS_NODE` before loading any plugin or spawning any child.
 * - Registers synchronous `module.registerHooks()` singleton interception so external `.mjs` and
 *   `.cjs` plugins share the exact in-memory `"cordis"`, `"@anywhere-labs/plugin-sdk"`, and
 *   `"@anywhere-labs/aap"` instances even when running from a single-file esbuild bundle.
 * - Receives its one-time `plugin_host` Router credentials strictly over stdin (never CLI argv,
 *   never written to disk).
 * - Keeps stdin open as a parent-death sentinel: if Connector Core exits or is SIGKILLed, stdin
 *   EOF or pipe error immediately triggers fast Cordis teardown and process exit (zero orphans).
 * - Maintains a sanitized `baselineEnv` merged beneath every execution RPC's incremental `env`
 *   so passing `env: {}` never wipes out `HOME`/`PATH`/`USERPROFILE`/`APPDATA`/`SystemRoot`.
 */

// Strip Electron's Node shim flag immediately before loading plugins or spawning child agents.
delete process.env.ELECTRON_RUN_AS_NODE;

import * as cordisNs from "cordis";
import { Context } from "cordis";
import { Mesh, Router, RouterCredentials, type RunningServer } from "meshcall";

import { inheritedEnv } from "../common/child-env.js";
import { PLUGIN_HOST_SERVICE } from "../host/local-router-host.js";
import * as pluginSdkNs from "../plugin-sdk/index.js";
import {
  AapStdioPluginService,
  AcpRuntimePluginService,
  ConfigUtilsPluginService,
  createDefaultBuiltinPlugins,
  getReservedBuiltinAgentIds,
  HostRuntimePluginService,
  PluginKvService,
  UpdateUtilsPluginService,
} from "../plugins/index.js";
import { dispatchAapStream, dispatchAapUnary, serializeAapError } from "./aap-proxy.js";
import { AAP_SINGLETON_EXPORTS } from "./aap-singleton.js";
import { AgentPlatformService } from "./agent-platform-service.js";
import { installPluginHostModuleHooks } from "./module-hook.js";
import { PluginLoaderService } from "./plugin-loader.js";
import {
  PluginRuntimeService,
  type PluginHostBootstrapMessage,
  type PluginHostReadyMessage,
} from "./protocol.js";

function snapshotSanitizedEnv(source: NodeJS.ProcessEnv): Record<string, string> {
  return inheritedEnv(source);
}

function readBootstrapLine(timeoutMs = 10_000): Promise<PluginHostBootstrapMessage> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      process.stdin.off("data", onData);
      process.stdin.off("end", onEnd);
      process.stdin.off("error", onError);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const timer = setTimeout(() => {
      fail(new Error("Timed out waiting for Plugin Host bootstrap payload on stdin"));
    }, timeoutMs);
    timer.unref?.();

    const onData = (chunk: Buffer | string) => {
      buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      while (true) {
        const nl = buffer.indexOf("\n");
        if (nl === -1) return;
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        try {
          const parsed = JSON.parse(line) as Partial<PluginHostBootstrapMessage>;
          if (
            parsed.v !== 1 ||
            typeof parsed.router_url !== "string" ||
            !parsed.router_url ||
            typeof parsed.username !== "string" ||
            !parsed.username ||
            typeof parsed.password !== "string" ||
            !parsed.password ||
            typeof parsed.instance_id !== "string" ||
            !parsed.instance_id ||
            typeof parsed.safe_mode !== "boolean" ||
            typeof parsed.data_dir !== "string"
          ) {
            throw new Error("Invalid Plugin Host bootstrap envelope");
          }
          settled = true;
          cleanup();
          resolve(parsed as PluginHostBootstrapMessage);
          return;
        } catch (err) {
          fail(err instanceof Error ? err : new Error(String(err)));
          return;
        }
      }
    };

    const onEnd = () => {
      fail(new Error("stdin closed before Plugin Host bootstrap payload arrived"));
    };

    const onError = (err: Error) => {
      fail(err);
    };

    process.stdin.setEncoding("utf8");
    process.stdin.on("data", onData);
    process.stdin.on("end", onEnd);
    process.stdin.on("error", onError);
    process.stdin.resume();
  });
}

async function main(): Promise<void> {
  delete process.env.ELECTRON_RUN_AS_NODE;
  const startedAtMs = Date.now();

  // Register full namespace exports (prevents esbuild tree-shaking in single-file desktop bundles)
  // so external .mjs and .cjs plugins always receive the host's singleton module instances.
  installPluginHostModuleHooks({
    cordis: cordisNs as unknown as Record<string, unknown>,
    "@anywhere-labs/plugin-sdk": pluginSdkNs as unknown as Record<string, unknown>,
    "@anywhere-labs/aap": AAP_SINGLETON_EXPORTS as Record<string, unknown>,
  });

  // Capture host-provided runtime binary hints before stripping `child-env.ts` PRIVATE_KEYS so
  // `AA_BUNDLED_NODE_BIN` is exposed exclusively via `ctx.hostRuntime` (e.g. for `agy-native-manager`)
  // and never leaks into arbitrary child Agent CLI spawns.
  const hostRuntimeConfig = {
    bundledNodeBin: process.env.AA_BUNDLED_NODE_BIN?.trim() || null,
    nodeBin: process.env.AA_NODE_BIN?.trim() || null,
    codexBridgeBin: process.env.AA_CODEX_BRIDGE_BIN?.trim() || null,
  };
  delete process.env.AA_BUNDLED_NODE_BIN;

  let baselineEnv: Record<string, string> = snapshotSanitizedEnv(process.env);
  const mergeWorkerEnv = (override?: Record<string, string>): Record<string, string> => {
    const combined: NodeJS.ProcessEnv = { ...baselineEnv };
    if (override) {
      for (const [k, v] of Object.entries(override)) {
        if (v === undefined) continue;
        combined[k] = v;
      }
    }
    return inheritedEnv(combined);
  };

  const bootstrap = await readBootstrapLine();

  const cordisRoot = new Context();

  const mesh = new Mesh(new Router(bootstrap.router_url), {
    credentials: RouterCredentials.basic(bootstrap.username, bootstrap.password),
  });

  let serving: RunningServer | null = null;
  let shuttingDown = false;

  const emitHostLog = (
    pluginId: string,
    level: "debug" | "info" | "warn" | "error",
    message: string,
    fields?: Record<string, unknown>,
  ) => {
    void mesh
      .unary(
        PLUGIN_HOST_SERVICE,
        "emit_log",
        {
          plugin_id: pluginId,
          level,
          message: message.slice(0, 4000),
          ...(fields ? { fields } : {}),
        },
        { timeoutMs: 2_000 },
      )
      .catch(() => undefined);
  };

  const shutdown = async (reason: string, exitCode: number) => {
    if (shuttingDown) return;
    shuttingDown = true;
    // Never await `emit_log` RPC during shutdown (Core may already be closing concurrently);
    // fire-and-forget log best-effort and immediately dispose Cordis + child processes.
    emitHostLog(
      "plugin-host",
      exitCode === 0 ? "info" : "error",
      `Plugin Host shutting down (${reason})`,
      { pid: process.pid, exit_code: exitCode },
    );
    await serving?.close({ drain: false }).catch(() => undefined);
    serving = null;
    await cordisRoot.fiber.dispose().catch(() => undefined);
    await mesh.close().catch(() => undefined);
    process.exit(exitCode);
  };

  process.on("SIGTERM", () => void shutdown("SIGTERM", 0));
  process.on("SIGINT", () => void shutdown("SIGINT", 0));
  process.stdin.on("end", () => void shutdown("stdin_eof", 0));
  process.stdin.on("close", () => void shutdown("stdin_close", 0));
  process.stdin.on("error", (err) => {
    void shutdown(`stdin_error: ${err instanceof Error ? err.message : String(err)}`, 0);
  });
  process.on("uncaughtException", (err) => {
    process.stderr.write(`[plugin-host] uncaughtException: ${err.stack ?? err.message}\n`);
    void shutdown(`uncaughtException: ${err.message}`, 1);
  });
  process.on("unhandledRejection", (reason) => {
    const msg = reason instanceof Error ? reason.stack ?? reason.message : String(reason);
    process.stderr.write(`[plugin-host] unhandledRejection: ${msg}\n`);
    void shutdown(`unhandledRejection: ${msg.slice(0, 200)}`, 1);
  });

  // Verify bidirectional Core <-> PluginHost connectivity over LocalRouterHost before loading plugins.
  await mesh.unary(PLUGIN_HOST_SERVICE, "ping", {}, { timeoutMs: 5_000 });

  const agentPlatform = await cordisRoot.use(AgentPlatformService, {
    onManifestChange: (manifest) => {
      void mesh.unary(PLUGIN_HOST_SERVICE, "notify_agent_manifest", { manifest }, { timeoutMs: 5_000 })
        .catch(() => undefined);
    },
    reservedBuiltinIds: getReservedBuiltinAgentIds(),
    allowBuiltinOverride: bootstrap.allow_builtin_override === true,
    runtimeEpochBase: bootstrap.runtime_epoch_base,
  });
  agentPlatform.onStderr((agentId, line) => {
    if (line.trim()) {
      emitHostLog(agentId, "debug", line);
    }
  });
  agentPlatform.onAgentExit((ev) => {
    void mesh
      .unary(
        PLUGIN_HOST_SERVICE,
        "notify_agent_exited",
        {
          agent_id: ev.agentId,
          runtime_epoch: ev.runtimeEpoch,
          reason: ev.reason.slice(0, 2000),
          ...(ev.code !== undefined ? { code: ev.code } : {}),
          ...(ev.signal !== undefined ? { signal: ev.signal } : {}),
        },
        { timeoutMs: 5_000 },
      )
      .catch(() => undefined);
  });

  // Mount pre-installed support Cordis plugins shared by built-in & third-party Agent plugins.
  await cordisRoot.use(HostRuntimePluginService, hostRuntimeConfig);
  await cordisRoot.use(PluginKvService, {
    backend: {
      get: async (pluginId, key) => {
        const res = await mesh.unary<
          { plugin_id: string; key: string },
          { value: string | null }
        >(PLUGIN_HOST_SERVICE, "get_plugin_kv", { plugin_id: pluginId, key }, { timeoutMs: 5_000 });
        return res.value;
      },
      set: async (pluginId, key, value) => {
        await mesh.unary<
          { plugin_id: string; key: string; value: string | null },
          { ok: boolean }
        >(
          PLUGIN_HOST_SERVICE,
          "set_plugin_kv",
          { plugin_id: pluginId, key, value },
          { timeoutMs: 5_000 },
        );
      },
    },
  });
  await cordisRoot.use(AcpRuntimePluginService);
  await cordisRoot.use(ConfigUtilsPluginService, { dataDir: bootstrap.data_dir });
  await cordisRoot.use(UpdateUtilsPluginService);
  await cordisRoot.use(AapStdioPluginService);

  const pluginLoader = await cordisRoot.use(PluginLoaderService, {
    ...(bootstrap.load_default_builtins !== false
      ? { builtinModules: createDefaultBuiltinPlugins() }
      : {}),
    ...(bootstrap.builtin_plugin_dirs ? { builtinDirs: bootstrap.builtin_plugin_dirs } : {}),
    ...(bootstrap.user_plugin_dirs ? { userDirs: bootstrap.user_plugin_dirs } : {}),
    safeMode: bootstrap.safe_mode,
    ...(bootstrap.disabled_plugin_ids ? { disabledPluginIds: bootstrap.disabled_plugin_ids } : {}),
    ...(bootstrap.allow_builtin_override !== undefined
      ? { allowBuiltinOverride: bootstrap.allow_builtin_override }
      : {}),
  });

  const runWithAapErrors = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (err) {
      serializeAapError(err);
    }
  };

  const runtimeService = new PluginRuntimeService({
    instanceId: bootstrap.instance_id,
    safeMode: bootstrap.safe_mode,
    startedAtMs,
    setBaseEnv: (env) => {
      baselineEnv = mergeWorkerEnv(env);
    },
    listPlugins: () => pluginLoader.listPlugins(),
    listCatalog: () => agentPlatform.listCatalog(),
    enablePlugin: (pluginId) => pluginLoader.enablePlugin(pluginId),
    disablePlugin: (pluginId) => pluginLoader.disablePlugin(pluginId),
    reloadPlugin: (pluginId) => pluginLoader.reloadPlugin(pluginId),
    rescanPlugins: (opts) => pluginLoader.rescanUserPlugins(opts),
    probeAgent: (agentId, ctx) =>
      runWithAapErrors(() =>
        agentPlatform.probeAgent(agentId, {
          ...ctx,
          env: mergeWorkerEnv(ctx.env as Record<string, string>),
        }),
      ),
    resolveStartupTimeout: (agentId, defaultMs, args, env) =>
      runWithAapErrors(() =>
        agentPlatform.resolveStartupTimeoutMs(agentId, defaultMs, {
          args,
          env: mergeWorkerEnv(env),
        }),
      ),
    checkAuthStatus: (agentId, ctx) =>
      runWithAapErrors(() =>
        agentPlatform.checkAuthStatus(agentId, {
          ...ctx,
          env: mergeWorkerEnv(ctx.env as Record<string, string>),
        }),
      ),
    finishAgentOperation: (...args) => runWithAapErrors(() => agentPlatform.finishAgentOperation(...args)),
    signOutAgent: (agentId, ctx, expectedEpoch) =>
      runWithAapErrors(() =>
        agentPlatform.signOutAgent(agentId, {
          ...ctx,
          env: mergeWorkerEnv(ctx.env),
        }, expectedEpoch),
      ),
    checkAgentUpdate: (agentId, ctx) =>
      runWithAapErrors(() =>
        agentPlatform.checkAgentUpdate(agentId, {
          ...ctx,
          env: mergeWorkerEnv(ctx.env as Record<string, string>),
        }),
      ),
    prepareAgentUpdate: (agentId, ctx) =>
      runWithAapErrors(() =>
        agentPlatform.prepareAgentUpdate(agentId, {
          ...ctx,
          env: mergeWorkerEnv(ctx.env as Record<string, string> | undefined),
        }),
      ),
    startAgent: (params) =>
      runWithAapErrors(() =>
        agentPlatform.startAgent(params.agentId, {
          ...params,
          env: mergeWorkerEnv(params.env),
        }),
      ),
    updateAgentRuntime: (params) =>
      runWithAapErrors(() =>
        agentPlatform.updateAgentRuntime(params.agentId, {
          expectedEpoch: params.expectedEpoch,
          ...(params.settings !== undefined ? { settings: params.settings } : {}),
          ...(params.hintsPatch !== undefined ? { hintsPatch: params.hintsPatch } : {}),
        }),
      ),
    canRestartAgent: (agentId, epoch) => agentPlatform.canRestartAgent(agentId, epoch),
    stopAgent: (agentId, expectedEpoch) =>
      runWithAapErrors(() =>
        agentPlatform.stopAgent(
          agentId,
          expectedEpoch !== undefined ? { expectedEpoch } : undefined,
        ),
      ),
    getAddonStatus: (agentId, env, settings) =>
      runWithAapErrors(() =>
        agentPlatform.getAddonStatus(agentId, { env: mergeWorkerEnv(env), settings }),
      ),
    invokeAction: (agentId, actionId, input, env, settings, signal, expectedEpoch) =>
      runWithAapErrors(() =>
        agentPlatform.invokeAction(agentId, actionId, input, {
          env: mergeWorkerEnv(env),
          settings,
          ...(signal ? { signal } : {}),
        }, expectedEpoch),
      ),
    readUsage: (agentId, env, program, refresh) =>
      runWithAapErrors(() =>
        agentPlatform.readUsage(agentId, {
          env: mergeWorkerEnv(env),
          ...(program !== undefined ? { program } : {}),
          ...(refresh !== undefined ? { refresh } : {}),
        }),
      ),
    inspectConfig: (agentId, env) =>
      runWithAapErrors(() => agentPlatform.inspectConfig(agentId, mergeWorkerEnv(env))),
    diffConfig: (agentId, input, env) =>
      runWithAapErrors(() => agentPlatform.diffConfig(agentId, input, mergeWorkerEnv(env))),
    applyConfig: (agentId, input, env, expectedEpoch) =>
      runWithAapErrors(() => agentPlatform.applyConfig(agentId, input, mergeWorkerEnv(env), expectedEpoch)),
    restoreConfig: (agentId, env, expectedEpoch) =>
      runWithAapErrors(() => agentPlatform.restoreConfig(agentId, mergeWorkerEnv(env), expectedEpoch)),
    listMcp: (agentId, scope, cwd, env) =>
      runWithAapErrors(() =>
        agentPlatform.listMcp(agentId, { env: mergeWorkerEnv(env), scope, ...(cwd ? { cwd } : {}) }),
      ),
    diffMcp: (agentId, servers, scope, cwd, env) =>
      runWithAapErrors(() =>
        agentPlatform.diffMcp(agentId, servers, {
          env: mergeWorkerEnv(env),
          scope,
          ...(cwd ? { cwd } : {}),
        }),
      ),
    applyMcp: (agentId, servers, scope, cwd, env, expectedEpoch) =>
      runWithAapErrors(() =>
        agentPlatform.applyMcp(agentId, servers, {
          env: mergeWorkerEnv(env),
          scope,
          ...(cwd ? { cwd } : {}),
        }, expectedEpoch),
      ),
    removeMcp: (agentId, serverId, scope, cwd, env, expectedEpoch) =>
      runWithAapErrors(() =>
        agentPlatform.removeMcp(agentId, serverId, {
          env: mergeWorkerEnv(env),
          scope,
          ...(cwd ? { cwd } : {}),
        }, expectedEpoch),
      ),
    aapUnary: async (agentId, method, params, signal) => {
      let handler;
      try {
        handler = agentPlatform.getLiveHandler(agentId);
      } catch (err) {
        serializeAapError(err);
      }
      return dispatchAapUnary(handler, method, params, signal);
    },
    aapStream: async function* (agentId, method, params, signal) {
      let handler;
      try {
        handler = agentPlatform.getLiveHandler(agentId);
      } catch (err) {
        serializeAapError(err);
      }
      yield* dispatchAapStream(handler, method, params, signal);
    },
  });

  mesh.mount(runtimeService, {
    instanceId: bootstrap.instance_id,
    accessLog: false,
    strict: true,
  });

  serving = await mesh.startServing({
    instanceId: bootstrap.instance_id,
    accessLog: false,
    strict: true,
  });

  const loadedCount = pluginLoader.listPlugins().filter((p) => p.status === "loaded").length;
  emitHostLog(
    "plugin-host",
    "info",
    bootstrap.safe_mode
      ? "Isolated Plugin Host started in Safe Mode"
      : "Isolated Plugin Host started",
    {
      pid: process.pid,
      instance_id: bootstrap.instance_id,
      safe_mode: bootstrap.safe_mode,
      plugins_loaded: loadedCount,
    },
  );

  const ready: PluginHostReadyMessage = {
    v: 1,
    event: "ready",
    pid: process.pid,
    instance_id: bootstrap.instance_id,
    safe_mode: bootstrap.safe_mode,
  };
  process.stdout.write(`${JSON.stringify(ready)}\n`);
}

main().catch((err) => {
  const msg = err instanceof Error ? err.stack ?? err.message : String(err);
  process.stderr.write(`[plugin-host] fatal startup error: ${msg}\n`);
  process.exit(1);
});
