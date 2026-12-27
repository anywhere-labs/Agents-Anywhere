import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { Context, Service, type Component } from "cordis";
import { AapError, type AapHandler } from "@anywhere-labs/aap";

import {
  AgentPlatformService,
  type AgentStartResult,
} from "../src/plugin-host/agent-platform-service.js";
import type {
  AgentHandle,
  AgentProbeContext,
  AgentProbeResult,
  AgentRuntimeLaunchContext,
} from "../src/plugin-sdk/index.js";
import {
  createBuiltinAcpPlugins,
  createBuiltinOpenCodePlugin,
  createDefaultBuiltinPlugins,
  getReservedBuiltinAgentIds,
  getStaticBuiltinManifests,
  type BuiltinOpenCodePluginDeps,
} from "../src/plugins/builtin/index.js";
import {
  ConfigUtilsPluginService,
  type ConfigUtilsPluginConfig,
} from "../src/plugins/support/config-utils-plugin.js";
import type {
  AcpLaunchOptions,
  AcpProbeSpec,
} from "../src/plugins/support/acp-runtime-plugin.js";
import { UpdateUtilsPluginService } from "../src/plugins/support/update-utils-plugin.js";
import { AGENT_CATALOG } from "../src/runtime/agents/agent-catalog.js";
import { supportsAgentUpdateCheck } from "../src/runtime/agents/agent-updater.js";
import type { OpenCodeAgentAdapter } from "../src/runtime/agents/opencode/index.js";

class StubAcpRuntime extends Service {
  static readonly name = "acpRuntime";
  static readonly inject = [] as const;
  readonly probeCalls: Array<{ spec: AcpProbeSpec; ctx: AgentProbeContext }> = [];
  readonly launchCalls: Array<{ launchCtx: AgentRuntimeLaunchContext; opts: AcpLaunchOptions }> = [];
  probeResult: AgentProbeResult = { installed: false, program: null, version: null };
  launchHandler: () => Promise<AgentHandle> = async () => {
    throw new Error("unexpected acp.launch call");
  };

  constructor(ctx: Context) {
    super(ctx, "acpRuntime");
  }
  async probe(spec: AcpProbeSpec, ctx: AgentProbeContext): Promise<AgentProbeResult> {
    this.probeCalls.push({ spec, ctx });
    return this.probeResult;
  }
  async launch(launchCtx: AgentRuntimeLaunchContext, opts: AcpLaunchOptions): Promise<AgentHandle> {
    this.launchCalls.push({ launchCtx, opts });
    return this.launchHandler();
  }
}

function makeFakeHandle(log: { closes: number }, handler: AapHandler = {} as AapHandler): AgentHandle {
  return {
    handler,
    protocolVersion: null,
    close: async () => {
      log.closes += 1;
    },
    onExit: () => () => undefined,
  };
}

type StartAgentInput = Parameters<AgentPlatformService["startAgent"]>[1];

function makeLaunchCtx(overrides: Partial<StartAgentInput> = {}): StartAgentInput {
  return {
    title: "OpenCode",
    defaultCwd: "/tmp/work",
    command: "/fake/opencode",
    args: ["acp"],
    env: { PATH: "/usr/bin" },
    settings: {},
    ...overrides,
  };
}

async function mountOpenCodePlugin(t: test.TestContext, deps: BuiltinOpenCodePluginDeps = {}) {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "aa-oc-plugin-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const ctx = new Context();
  t.after(async () => {
    await ctx.fiber.dispose();
  });
  const platform = await ctx.use(AgentPlatformService, {
    reservedBuiltinIds: getReservedBuiltinAgentIds(),
    allowBuiltinOverride: false,
  });
  await ctx.use(ConfigUtilsPluginService, { dataDir } satisfies ConfigUtilsPluginConfig);
  await ctx.use(UpdateUtilsPluginService);
  const acp = await ctx.use(StubAcpRuntime);
  const pkg = createBuiltinOpenCodePlugin(deps);
  await ctx.use(pkg.plugin as Component);
  return { ctx, platform, acp, pkg };
}

async function startOpenCode(
  platform: AgentPlatformService,
  launchCtx: StartAgentInput,
): Promise<AgentStartResult> {
  return platform.startAgent("opencode", launchCtx);
}

test("createDefaultBuiltinPlugins stays at 19 plugins with builtin-opencode replacing the ACP-family entry", () => {
  const packages = createDefaultBuiltinPlugins();
  assert.equal(packages.length, 19);

  const builtinIds = packages.map((p) => p.manifest.id).sort();
  const expectedIds = AGENT_CATALOG.map((a) => `builtin-${a.id}`).sort();
  assert.deepEqual(builtinIds, expectedIds);
  assert.equal(AGENT_CATALOG.length, 19);

  const acpPackages = createBuiltinAcpPlugins();
  assert.equal(acpPackages.length, 12, "opencode must leave the generic ACP family");
  assert.equal(
    acpPackages.some((p) => p.manifest.id === "builtin-opencode"),
    false,
  );

  const opencode = packages.find((p) => p.manifest.id === "builtin-opencode");
  assert.ok(opencode, "builtin-opencode must be part of the built-in set");
  assert.equal(opencode.manifest.entry, "builtin:builtin-opencode");
  assert.equal(opencode.manifest.name, "OpenCode");
  assert.ok(opencode.icon && opencode.icon.shapes.length > 0);
});

test("builtin-opencode manifest mirrors the static opencode manifest and exposes config/update capabilities", async (t) => {
  const { platform } = await mountOpenCodePlugin(t);
  const live = platform.listCatalog().find((m) => m.id === "opencode");
  const staticManifest = getStaticBuiltinManifests().find((m) => m.id === "opencode");
  assert.ok(live);
  assert.ok(staticManifest);

  assert.equal(live.protocol, "acp");
  assert.deepEqual(live.programs, ["opencode"]);
  assert.deepEqual(live.folders, ["~/.opencode/bin"]);
  assert.deepEqual(live.baseArgs, ["acp"]);
  assert.deepEqual(live.scratchDirs, ["~/.opencode"]);
  assert.deepEqual(live.skillDirs, ["~/.config/opencode/skills"]);
  assert.deepEqual(live.skillTargets, staticManifest.skillTargets);
  assert.deepEqual(live.lifecycleHints, { probeDependsOn: ["command", "env"] });
  assert.deepEqual([...live.platforms].sort(), [...staticManifest.platforms].sort());

  assert.ok(live.icon && live.icon.shapes.length > 0);
  assert.match(live.iconHash ?? "", /^[0-9a-f]{12}$/);
  assert.equal(live.iconHash, staticManifest.iconHash);

  assert.equal(live.capabilities?.supportsArgs, true);
  assert.equal(live.capabilities?.supportsLogin, true);
  assert.equal(live.capabilities?.supportsLogout, false);
  assert.equal(live.capabilities?.supportsInstall, true);
  assert.equal(live.capabilities?.supportsUpdate, supportsAgentUpdateCheck("opencode"));
  assert.equal(live.capabilities?.supportsUpdate, staticManifest.capabilities?.supportsUpdate);
  assert.equal(live.capabilities?.supportsConfig, true);
  assert.equal(live.capabilities?.ccSwitchAppType, "opencode");
});

test("builtin-opencode probe delegates to acpRuntime.probe with opencode programs/folders", async (t) => {
  const { platform, acp } = await mountOpenCodePlugin(t);
  acp.probeResult = { installed: true, program: "/fake/opencode", version: "2.6.7" };

  const res = await platform.probeAgent("opencode", {
    platform: "linux",
    env: { PATH: "", HOME: "/tmp/home" },
  });
  assert.deepEqual(res, { installed: true, program: "/fake/opencode", version: "2.6.7" });
  assert.equal(acp.probeCalls.length, 1);
  assert.deepEqual(acp.probeCalls[0]!.spec, {
    programs: ["opencode"],
    folders: ["~/.opencode/bin"],
  });
  assert.equal(acp.probeCalls[0]!.ctx.platform, "linux");
});

test("createRuntime prefers the native adapter and never touches ACP when native connect succeeds", async (t) => {
  const log = { closes: 0 };
  const fakeAdapter = {
    close: async () => {
      log.closes += 1;
    },
  } as unknown as OpenCodeAgentAdapter;
  const captured: Array<Parameters<NonNullable<BuiltinOpenCodePluginDeps["connectNative"]>>[0]> = [];
  const { platform, acp } = await mountOpenCodePlugin(t, {
    connectNative: async (options) => {
      captured.push(options);
      return fakeAdapter;
    },
  });
  const stderrLines: string[] = [];
  platform.onStderr((_agentId, line) => stderrLines.push(line));

  const env = { PATH: "/usr/bin", HOME: "/tmp/home" };
  const launchCtx = makeLaunchCtx({ env });
  const started = await startOpenCode(platform, launchCtx);

  assert.equal(started.agentId, "opencode");
  assert.equal(started.protocolVersion, null);
  assert.equal(acp.launchCalls.length, 0);
  assert.equal(captured.length, 1);
  const options = captured[0]!;
  assert.equal(options.agentId, "opencode");
  assert.equal(options.agentTitle, "OpenCode");
  assert.equal(options.command, "/fake/opencode");
  assert.equal(options.defaultCwd, "/tmp/work");
  assert.deepEqual(options.env, env);
  assert.equal(typeof options.onStderr, "function");
  assert.equal(typeof options.onExit, "function");
  assert.equal("args" in (options as object), false, "launchCtx.args must not be forwarded to serve");
  assert.deepEqual(stderrLines, []);

  await platform.stopAgent("opencode");
  assert.equal(log.closes, 1);
});

test("createRuntime falls back to acp.launch when native connect fails", async (t) => {
  const log = { closes: 0 };
  const acpHandle = makeFakeHandle(log);
  let connectCalls = 0;
  const { platform, acp } = await mountOpenCodePlugin(t, {
    connectNative: async () => {
      connectCalls += 1;
      throw new AapError("internal", "OpenCode service unavailable");
    },
  });
  acp.launchHandler = async () => acpHandle;
  const stderrLines: string[] = [];
  platform.onStderr((_agentId, line) => stderrLines.push(line));

  const launchCtx = makeLaunchCtx();
  const started = await startOpenCode(platform, launchCtx);

  assert.equal(connectCalls, 1);
  assert.equal(acp.launchCalls.length, 1);
  assert.equal(started.agentId, "opencode");
  assert.equal(started.protocolVersion, null);

  const call = acp.launchCalls[0]!;
  assert.equal(call.launchCtx.agentId, "opencode");
  assert.equal(call.launchCtx.command, "/fake/opencode");
  assert.deepEqual(call.launchCtx.args, ["acp"]);
  assert.deepEqual(call.opts, {
    programs: ["opencode"],
    folders: ["~/.opencode/bin"],
    defaultArgs: ["acp"],
  });

  assert.equal(stderrLines.length, 1);
  assert.ok(stderrLines[0]!.includes("[opencode] native transport unavailable, falling back to ACP"));
  assert.ok(stderrLines[0]!.includes("OpenCode service unavailable"));

  await platform.stopAgent("opencode");
  assert.equal(log.closes, 1);
});

test("createRuntime rethrows cancellation without falling back to ACP", async (t) => {
  // 1. connect rejects with AapError("cancelled").
  {
    const { platform, acp } = await mountOpenCodePlugin(t, {
      connectNative: async () => {
        throw new AapError("cancelled", "agent opencode startup was cancelled");
      },
    });
    await assert.rejects(
      () => startOpenCode(platform, makeLaunchCtx()),
      (err: unknown) => err instanceof AapError && err.code === "cancelled",
    );
    assert.equal(acp.launchCalls.length, 0);
  }

  // 2. Aborted signal while native connect is in flight -> adapter closed, cancelled rethrown.
  {
    const log = { closes: 0 };
    const fakeAdapter = {
      close: async () => {
        log.closes += 1;
      },
    } as unknown as OpenCodeAgentAdapter;
    const controller = new AbortController();
    const { platform, acp } = await mountOpenCodePlugin(t, {
      connectNative: async () => {
        controller.abort();
        return fakeAdapter;
      },
    });
    await assert.rejects(
      () => startOpenCode(platform, makeLaunchCtx({ signal: controller.signal })),
      (err: unknown) => err instanceof AapError && err.code === "cancelled",
    );
    assert.equal(log.closes, 1);
    assert.equal(acp.launchCalls.length, 0);
  }
});
