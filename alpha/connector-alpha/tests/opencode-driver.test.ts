import assert from "node:assert/strict";
import test from "node:test";

import { Context } from "cordis";
import { AapError, type AapHandler } from "@anywhere-labs/aap";

import {
  AGENT_CATALOG,
  resolveAgentLaunchSpec,
  type AgentLaunchSpec,
} from "../src/runtime/agents/agent-catalog.js";
import {
  OpenCodeDriverPlugin,
  openCodeFallbackNotice,
  type OpenCodeDriverDeps,
} from "../src/runtime/agents/drivers/opencode-driver.js";
import { BuiltinAgentDriversPlugin } from "../src/runtime/agents/drivers/protocol-drivers.js";
import { AgentDriverRegistryService } from "../src/runtime/agents/drivers/registry.js";
import type { AgentDriverLaunchContext, AgentHandle } from "../src/runtime/agents/drivers/types.js";
import type {
  OpenCodeAgentAdapter,
  OpenCodeAgentAdapterOptions,
} from "../src/runtime/agents/opencode/index.js";

function makeSpec(overrides: Partial<AgentLaunchSpec> = {}): AgentLaunchSpec {
  return {
    agentId: "opencode",
    name: "OpenCode",
    protocol: "acp",
    native: "opencode",
    command: "/fake/opencode",
    args: ["acp"],
    env: {},
    fingerprint: "fp-opencode",
    ...overrides,
  };
}

function launchInput(
  spec: AgentLaunchSpec,
  overrides: Partial<AgentDriverLaunchContext> = {},
): AgentDriverLaunchContext {
  return {
    spec,
    title: "OpenCode",
    defaultCwd: "/tmp/work",
    env: {},
    onStderr: () => undefined,
    ...overrides,
  };
}

function makeFakeAdapter(log: { closes: number }): OpenCodeAgentAdapter {
  return {
    close: async () => {
      log.closes += 1;
    },
  } as unknown as OpenCodeAgentAdapter;
}

function makeAcpHandle(handler: AapHandler): AgentHandle {
  return {
    handler,
    protocolVersion: 2,
    close: async () => undefined,
    onExit: () => () => undefined,
  };
}

test("OpenCodeDriverPlugin registers in the built-in bundle with priority 100 and only matches native opencode", async (t) => {
  const ctx = new Context();
  t.after(async () => {
    await ctx.fiber.dispose();
  });

  const registry = await ctx.use(AgentDriverRegistryService);
  await ctx.use(BuiltinAgentDriversPlugin);

  const ids = registry.list().map((d) => d.id);
  for (const expected of [
    "agy",
    "claude",
    "codex",
    "pi",
    "dsh",
    "workbuddy",
    "opencode",
    "acp",
    "aap-stdio",
  ]) {
    assert.ok(ids.includes(expected), `expected built-in driver ${expected} to be registered`);
  }
  assert.equal(registry.list().find((d) => d.id === "opencode")?.priority, 100);

  // Native opencode resolves to the OpenCode driver (never the generic ACP driver).
  const opencodeSpec = makeSpec({ native: "opencode", protocol: "acp", args: ["acp"] });
  assert.equal(registry.resolve(opencodeSpec)?.id, "opencode");

  // No other agent is hijacked: native drivers, custom ACP and custom stdio AAP keep resolving as before.
  assert.equal(registry.resolve(makeSpec({ agentId: "claude", native: "claude" }))?.id, "claude");
  assert.equal(
    registry.resolve(makeSpec({ agentId: "workbuddy", native: "workbuddy" }))?.id,
    "workbuddy",
  );
  assert.equal(
    registry.resolve(makeSpec({ agentId: "custom-acp", native: null, protocol: "acp" }))?.id,
    "acp",
  );
  assert.equal(
    registry.resolve(makeSpec({ agentId: "custom-aap", native: null, protocol: "aap" }))?.id,
    "aap-stdio",
  );
});

test("openCodeFallbackNotice redacts credentials and truncates the reason", () => {
  const notice = openCodeFallbackNotice(
    new AapError("internal", "attach failed (Authorization: Basic dXNlcjpwYXNz) OPENCODE_PASSWORD=hunter2"),
  );
  assert.match(notice, /^\[opencode\] native transport unavailable, falling back to ACP: /u);
  assert.ok(notice.includes("Authorization: [redacted]"), notice);
  assert.ok(notice.includes("[redacted]"), notice);
  assert.equal(notice.includes("dXNlcjpwYXNz"), false);
  assert.equal(notice.includes("hunter2"), false);
});

test("catalog marks opencode as native opencode while keeping protocol acp and args [\"acp\"] for fallback", () => {
  const entry = AGENT_CATALOG.find((a) => a.id === "opencode");
  assert.ok(entry);
  assert.equal(entry.native, "opencode");
  assert.equal(entry.protocol, "acp");
  assert.deepEqual(entry.args, ["acp"]);
  assert.deepEqual(entry.login, ["auth", "login"]);
  assert.ok(entry.install.length > 0);

  const resolved = resolveAgentLaunchSpec({
    agentId: "opencode",
    catalog: AGENT_CATALOG,
    config: null,
    custom: null,
    program: "/bin/opencode",
  });
  assert.ok(resolved.ok);
  assert.equal(resolved.spec.native, "opencode");
  assert.equal(resolved.spec.protocol, "acp");
  assert.equal(resolved.spec.command, "/bin/opencode");
  assert.deepEqual(resolved.spec.args, ["acp"]);

  const withExtra = resolveAgentLaunchSpec({
    agentId: "opencode",
    catalog: AGENT_CATALOG,
    config: {
      agentId: "opencode",
      enabled: true,
      command: null,
      args: ["--verbose"],
      env: null,
      gateway: null,
      providerId: null,
      scratchDirs: null,
      agyAppDataDir: null,
      autoTitle: null,
      updatedAt: "",
    },
    custom: null,
    program: "/bin/opencode",
  });
  assert.ok(withExtra.ok);
  assert.equal(withExtra.spec.native, "opencode");
  assert.deepEqual(withExtra.spec.args, ["acp", "--verbose"]);
});

test("launch() returns a null-protocol handle backed by the native adapter and never forwards spec.args", async (t) => {
  const ctx = new Context();
  t.after(async () => {
    await ctx.fiber.dispose();
  });
  const registry = await ctx.use(AgentDriverRegistryService);

  const log = { closes: 0 };
  const fakeAdapter = makeFakeAdapter(log);
  const captured: OpenCodeAgentAdapterOptions[] = [];
  const launchAcp: NonNullable<OpenCodeDriverDeps["launchAcp"]> = async () => {
    throw new Error("ACP fallback must not run when native connect succeeds");
  };
  const deps: OpenCodeDriverDeps = {
    connectNative: async (options) => {
      captured.push(options);
      return fakeAdapter;
    },
    launchAcp,
  };
  await ctx.use(OpenCodeDriverPlugin, deps);

  const spec = makeSpec();
  const env = { PATH: "/usr/bin" };
  const stderrLines: string[] = [];
  const onStderr = (line: string) => stderrLines.push(line);
  const driver = registry.resolve(spec);
  assert.equal(driver?.id, "opencode");

  const handle = await driver!.launch(launchInput(spec, { env, onStderr }));

  assert.equal(handle.handler, fakeAdapter);
  assert.equal(handle.protocolVersion, null);
  assert.equal(captured.length, 1);
  const options = captured[0]!;
  assert.equal(options.agentId, "opencode");
  assert.equal(options.agentTitle, "OpenCode");
  assert.equal(options.command, "/fake/opencode");
  assert.equal(options.defaultCwd, "/tmp/work");
  assert.equal(options.env, env);
  assert.equal(options.onStderr, onStderr);
  assert.equal(typeof options.onExit, "function");
  assert.equal("args" in (options as object), false, "spec.args ([\"acp\"]) must never reach serve");
  assert.deepEqual(stderrLines, []);

  // onExit is a one-shot exit channel shared with the adapter.
  const reasons: string[] = [];
  handle.onExit((reason) => reasons.push(reason));
  options.onExit!("the OpenCode server process exited (code 1)");
  options.onExit!("second exit is ignored");
  await Promise.resolve();
  assert.deepEqual(reasons, ["the OpenCode server process exited (code 1)"]);

  await handle.close();
  assert.equal(log.closes, 1);
});

test("launch() falls back to ACP when native connect fails, defaulting missing args to [\"acp\"]", async (t) => {
  const ctx = new Context();
  t.after(async () => {
    await ctx.fiber.dispose();
  });
  const registry = await ctx.use(AgentDriverRegistryService);

  const acpCalls: Array<{ input: AgentDriverLaunchContext; spec: AgentLaunchSpec }> = [];
  const acpHandler = {} as AapHandler;
  const acpHandle = makeAcpHandle(acpHandler);
  const deps: OpenCodeDriverDeps = {
    connectNative: async () => {
      throw new AapError("internal", "OpenCode service unavailable (Authorization: Basic dXNlcjpwYXNz)");
    },
    launchAcp: async (input, spec) => {
      acpCalls.push({ input, spec });
      return acpHandle;
    },
  };
  await ctx.use(OpenCodeDriverPlugin, deps);
  const driver = registry.resolve(makeSpec())!;

  // Empty spec.args -> fallback pins ["acp"].
  const stderrLines: string[] = [];
  const specNoArgs = makeSpec({ args: [] });
  const handle = await driver.launch(
    launchInput(specNoArgs, { onStderr: (line) => stderrLines.push(line) }),
  );
  assert.equal(handle, acpHandle);
  assert.equal(acpCalls.length, 1);
  assert.equal(acpCalls[0]!.spec.args[0], "acp");
  assert.deepEqual(acpCalls[0]!.spec.args, ["acp"]);
  assert.equal(acpCalls[0]!.spec.command, "/fake/opencode");
  assert.equal(acpCalls[0]!.spec.native, "opencode");
  assert.equal(acpCalls[0]!.input.spec, specNoArgs);
  assert.equal(stderrLines.length, 1);
  assert.ok(stderrLines[0]!.includes("[opencode] native transport unavailable, falling back to ACP"));
  assert.ok(stderrLines[0]!.includes("OpenCode service unavailable"));
  assert.equal(stderrLines[0]!.includes("dXNlcjpwYXNz"), false, "fallback notice must redact credentials");

  // Existing fallback args are preserved untouched.
  const specWithArgs = makeSpec({ args: ["acp", "--profile", "work"] });
  await driver.launch(launchInput(specWithArgs));
  assert.deepEqual(acpCalls[1]!.spec.args, ["acp", "--profile", "work"]);
});

test("launch() rethrows cancellation without falling back to ACP", async (t) => {
  const ctx = new Context();
  t.after(async () => {
    await ctx.fiber.dispose();
  });
  const registry = await ctx.use(AgentDriverRegistryService);

  let acpCalls = 0;
  const launchAcp: NonNullable<OpenCodeDriverDeps["launchAcp"]> = async () => {
    acpCalls += 1;
    return makeAcpHandle({} as AapHandler);
  };

  // 1. connect rejects with AapError("cancelled").
  await ctx.use(OpenCodeDriverPlugin, {
    connectNative: async () => {
      throw new AapError("cancelled", "agent opencode startup was cancelled");
    },
    launchAcp,
  } satisfies OpenCodeDriverDeps);
  const cancellingDriver = registry.resolve(makeSpec())!;
  await assert.rejects(
    () => cancellingDriver.launch(launchInput(makeSpec())),
    (err: unknown) => err instanceof AapError && err.code === "cancelled",
  );
  assert.equal(acpCalls, 0);
  await ctx.fiber.dispose();

  // 2. signal aborts while native connect is in flight -> close adapter, throw cancelled, no fallback.
  const ctx2 = new Context();
  t.after(async () => {
    await ctx2.fiber.dispose();
  });
  const registry2 = await ctx2.use(AgentDriverRegistryService);
  const log = { closes: 0 };
  const controller = new AbortController();
  await ctx2.use(OpenCodeDriverPlugin, {
    connectNative: async () => {
      controller.abort();
      return makeFakeAdapter(log);
    },
    launchAcp,
  } satisfies OpenCodeDriverDeps);
  const abortedDriver = registry2.resolve(makeSpec())!;
  await assert.rejects(
    () =>
      abortedDriver.launch(
        launchInput(makeSpec(), { signal: controller.signal, onStderr: () => undefined }),
      ),
    (err: unknown) => err instanceof AapError && err.code === "cancelled",
  );
  assert.equal(log.closes, 1);
  assert.equal(acpCalls, 0);
});
