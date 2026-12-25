import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  AapError,
  cap,
  type AapHandler,
  type AgentDescriptor,
  type CreateSessionRequest,
  type InspectContextRequest,
  type Selection,
  type SelectionValue,
  type Session,
  type SessionCapabilities,
} from "@anywhere-labs/aap";

import { offlineAgentSettings } from "../src/cli/offline-ops.js";
import { assertX25519PublicKey } from "../src/common/caller.js";
import { inheritedEnv } from "../src/common/child-env.js";
import { findExecutable } from "../src/common/executable.js";
import { canonicalizePath, isTempCwd, resolveCanonicalProjectCwd } from "../src/common/paths.js";
import { CONNECTOR_VERSION } from "../src/common/version.js";
import { AGENT_CATALOG } from "../src/runtime/agents/agent-catalog.js";
import { isPermissionSelection, MultiAgentAapHub } from "../src/runtime/agents/multi-agent-aap-hub.js";
import { CacheDb } from "../src/storage/cache-db.js";
import { StateDb } from "../src/storage/state-db.js";

function tmpDir(t: test.TestContext, prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const DEFAULT_SESSION_CAPS: SessionCapabilities = {
  send: cap(true, true),
  steer: cap(true, true),
  queue: cap(true, true),
  interrupt: cap(true, true),
  rename: cap(true, true),
  delete: cap(true, true),
  fork: cap(false, false),
  rewind: cap(false, false),
  set_selections: cap(true, true),
  run_command: cap(false, false),
  input_image: cap(false, false),
  input_audio: cap(false, false),
  input_file: cap(false, false),
};

test("Batch 3: CONNECTOR_VERSION stays aligned with connector-v3/package.json", () => {
  const pkgPath = path.resolve(import.meta.dirname, "..", "..", "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version: string };
  assert.equal(CONNECTOR_VERSION, pkg.version);
});

test("Batch 3: canonicalizePath, isTempCwd, and resolveCanonicalProjectCwd unify symlink/temp/worktree rules", (t) => {
  const root = tmpDir(t, "aa-b3-paths-");
  const realProject = path.join(root, "real-repo");
  const linkProject = path.join(root, "link-repo");
  mkdirSync(realProject, { recursive: true });
  symlinkSync(realProject, linkProject);

  assert.equal(canonicalizePath(linkProject), realpathSync(realProject));
  assert.equal(
    canonicalizePath(path.join(linkProject, "not-created-yet", "sub")),
    path.join(realpathSync(realProject), "not-created-yet", "sub"),
  );

  assert.equal(isTempCwd("/tmp"), true);
  assert.equal(isTempCwd("/tmp/work-123"), true);
  assert.equal(isTempCwd("/private/tmp/work-123"), true);
  assert.equal(isTempCwd("/var/tmp/scratch"), true);
  assert.equal(isTempCwd("/private/var/folders/ab/cd/T/run-1"), true);
  assert.equal(isTempCwd("C:\\Users\\dev\\AppData\\Local\\Temp\\run-1"), true);
  assert.equal(isTempCwd("/Users/dev/code/app"), false);

  assert.equal(resolveCanonicalProjectCwd("/tmp/ephemeral-repo"), null);
  assert.equal(resolveCanonicalProjectCwd("/var/tmp/ephemeral-repo"), null);
  assert.equal(
    resolveCanonicalProjectCwd("/Users/dev/code/app/.claude/worktrees/feat-x"),
    canonicalizePath("/Users/dev/code/app"),
  );
  assert.equal(
    resolveCanonicalProjectCwd("/Users/dev/Documents/Codex/2026-12-06/chat", {
      agentScratchDirs: ["/Users/dev/Documents/Codex"],
    }),
    null,
  );
});

test("Batch 3: findExecutable performs case-insensitive Windows PATHEXT matching", (t) => {
  const binDir = tmpDir(t, "aa-b3-winbin-");
  const exePath = path.join(binDir, "CLAUDE.EXE");
  writeFileSync(exePath, "binary", "utf8");

  const found = findExecutable(["claude"], {
    platform: "win32",
    pathEnv: binDir,
    env: { PATHEXT: ".COM;.EXE;.BAT;.CMD" },
  });
  assert.equal(found, exePath);
});

test("Windows findExecutable prefers .cmd over extensionless npm POSIX #!/bin/sh shim and never returns a POSIX shim", (t) => {
  const npmDir = tmpDir(t, "aa-win-npm-");
  const posixShim = path.join(npmDir, "claude");
  const cmdShim = path.join(npmDir, "claude.cmd");
  const ps1Shim = path.join(npmDir, "claude.ps1");
  writeFileSync(posixShim, "#!/bin/sh\nexec node cli.js \"$@\"\n", "utf8");
  writeFileSync(cmdShim, "@ECHO off\r\nnode cli.js %*\r\n", "utf8");
  writeFileSync(ps1Shim, "& node cli.js $args\n", "utf8");

  assert.equal(
    findExecutable(["claude"], {
      platform: "win32",
      pathEnv: npmDir,
      env: { PATHEXT: ".COM;.EXE;.BAT;.CMD" },
    }),
    cmdShim,
  );

  // Even when only the extensionless POSIX shim exists, Windows lookup must skip it.
  const onlyPosixDir = tmpDir(t, "aa-win-posix-only-");
  writeFileSync(path.join(onlyPosixDir, "claude"), "#!/bin/sh\necho hi\n", "utf8");
  assert.equal(
    findExecutable(["claude"], {
      platform: "win32",
      pathEnv: onlyPosixDir,
      env: { PATHEXT: ".COM;.EXE;.BAT;.CMD" },
    }),
    undefined,
  );
});

test("Batch 3: assertX25519PublicKey rejects non-canonical base64url trailing bits", () => {
  const valid = randomBytes(32).toString("base64url");
  assert.equal(assertX25519PublicKey(valid), valid);

  // Flip bit 1 of the final base64url character: 32 bytes = 256 bits, 43 base64url chars = 258 bits,
  // so the bottom 2 bits must be zero in canonical base64url.
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  const lastIdx = alphabet.indexOf(valid[42]!);
  const nonCanonicalLast = alphabet[lastIdx ^ 1]!;
  const nonCanonical = `${valid.slice(0, 42)}${nonCanonicalLast}`;
  assert.equal(Buffer.from(nonCanonical, "base64url").byteLength, 32);
  assert.notEqual(nonCanonical, valid);
  assert.throws(() => assertX25519PublicKey(nonCanonical));
});

test("Batch 3: inheritedEnv strips ELECTRON_RUN_AS_NODE while preserving normal env vars", () => {
  const clean = inheritedEnv({
    PATH: "/usr/bin",
    ELECTRON_RUN_AS_NODE: "1",
    CUSTOM_FLAG: "yes",
  });
  assert.equal(clean.ELECTRON_RUN_AS_NODE, undefined);
  assert.equal(clean.PATH, "/usr/bin");
  assert.equal(clean.CUSTOM_FLAG, "yes");
});

test("Batch 3: MultiAgentAapHub passes remembered model in inspectContext, orders model before effort in createSession, clamps setSelections, and excludes sandbox", async (t) => {
  assert.equal(isPermissionSelection({ id: "sandbox", role: "sandbox" }), true);
  assert.equal(isPermissionSelection({ id: "approval_sandbox", role: "sandbox" }), true);
  assert.equal(isPermissionSelection({ id: "model", role: "model" }), false);

  const dataDir = tmpDir(t, "aa-b3-hub-");
  const stateDb = new StateDb(dataDir);
  const cacheDb = new CacheDb(dataDir);
  t.after(() => {
    cacheDb.close();
    stateDb.close();
  });

  const modelOptions = [
    { value: "sonnet", label: "Sonnet" },
    { value: "opus", label: "Opus" },
  ];
  const selectionsFor = (model: string, effort: string, sandbox = "workspace-write"): Selection[] => [
    { id: "model", role: "model", label: "Model", kind: "single", value: model, options: modelOptions },
    {
      id: "effort",
      role: "reasoning",
      label: "Effort",
      kind: "single",
      value: model === "opus" ? effort : effort === "max" ? "high" : effort,
      options:
        model === "opus"
          ? [
              { value: "medium", label: "Medium" },
              { value: "high", label: "High" },
              { value: "max", label: "Max" },
            ]
          : [
              { value: "medium", label: "Medium" },
              { value: "high", label: "High" },
            ],
    },
    {
      id: "sandbox",
      role: "sandbox",
      label: "Sandbox",
      kind: "single",
      value: sandbox,
      options: [
        { value: "read-only", label: "Read-only" },
        { value: "workspace-write", label: "Workspace" },
        { value: "danger-full-access", label: "Full" },
      ],
    },
  ];

  const inspectedDrafts: Array<Record<string, SelectionValue> | undefined> = [];
  const setSelectionCalls: Array<Record<string, SelectionValue>> = [];
  const sessions = new Map<string, Session>();
  let nextId = 1;

  const descriptor: AgentDescriptor = {
    id: "claude",
    title: "Claude Code",
    protocol_version: "0.1",
    status: "ready",
    auth: { status: "authenticated", methods: [] },
    capabilities: {
      create_session: cap(true, true),
      get_sessions: cap(true, true),
      watch_sessions: cap(true, true),
      inspect_context: cap(true, true),
    },
  };

  const fakeHandler: AapHandler = {
    getAgents: async () => ({ agents: [descriptor] }),
    watchAgents: async function* () {
      yield { type: "agents_snapshot", agents: [descriptor] };
    },
    authenticate: async () => ({ status: "authenticated" }),
    inspectContext: async (req: InspectContextRequest) => {
      inspectedDrafts.push(req.draft_selections);
      const model = typeof req.draft_selections?.model === "string" ? req.draft_selections.model : "sonnet";
      const effort = typeof req.draft_selections?.effort === "string" ? req.draft_selections.effort : "high";
      const sandbox = typeof req.draft_selections?.sandbox === "string" ? req.draft_selections.sandbox : "workspace-write";
      return {
        agent: { id: "claude", title: "Claude Code" },
        cwd: req.cwd ?? os.homedir(),
        capabilities: DEFAULT_SESSION_CAPS,
        selections: selectionsFor(model, effort, sandbox),
        commands: [],
      };
    },
    getSessions: async () => ({ sessions: [...sessions.values()] }),
    watchSessions: async function* () {
      yield { type: "sessions_snapshot", sessions: [...sessions.values()] };
    },
    getSession: async ({ session_id }) => {
      const found = sessions.get(session_id);
      if (!found) throw new AapError("not_found", "not found");
      return { session: found };
    },
    createSession: async (req: CreateSessionRequest) => {
      const id = `s-${nextId++}`;
      const now = new Date().toISOString();
      const model = typeof req.selections?.model === "string" ? req.selections.model : "sonnet";
      const effort = typeof req.selections?.effort === "string" ? req.selections.effort : "high";
      const session: Session = {
        id,
        agent: { id: "claude", title: "Claude Code" },
        title: req.title ?? "New",
        cwd: req.cwd ?? os.homedir(),
        status: "idle",
        created_at: now,
        updated_at: now,
        capabilities: DEFAULT_SESSION_CAPS,
        selections: selectionsFor(model, effort),
        commands: [],
        actions: [],
      };
      sessions.set(id, session);
      return { session };
    },
    renameSession: async () => {
      throw new AapError("unsupported_capability", "unsupported");
    },
    deleteSession: async () => ({ ok: true as const }),
    forkSession: async () => {
      throw new AapError("unsupported_capability", "unsupported");
    },
    rewindSession: async () => {
      throw new AapError("unsupported_capability", "unsupported");
    },
    runSessionAction: async () => {
      throw new AapError("unsupported_capability", "unsupported");
    },
    getSnapshot: async () => {
      throw new AapError("unsupported_capability", "unsupported");
    },
    getTimeline: async () => {
      throw new AapError("unsupported_capability", "unsupported");
    },
    watchSession: async function* () {},
    send: async () => {
      throw new AapError("unsupported_capability", "unsupported");
    },
    cancelQueued: async () => ({ ok: true as const }),
    promoteQueued: async () => {
      throw new AapError("unsupported_capability", "unsupported");
    },
    interrupt: async () => ({ ok: true as const }),
    setSelections: async ({ session_id, values }) => {
      setSelectionCalls.push(values);
      const current = sessions.get(session_id);
      if (!current) throw new AapError("not_found", "not found");
      const curModel = String(current.selections.find((s) => s.id === "model")?.value ?? "sonnet");
      const curEffort = String(current.selections.find((s) => s.id === "effort")?.value ?? "high");
      const curSandbox = String(current.selections.find((s) => s.id === "sandbox")?.value ?? "workspace-write");
      const nextModel = typeof values.model === "string" ? values.model : curModel;
      const nextEffort = typeof values.effort === "string" ? values.effort : curEffort;
      const nextSandbox = typeof values.sandbox === "string" ? values.sandbox : curSandbox;
      const nextSelections = selectionsFor(nextModel, nextEffort, nextSandbox);
      const updated = { ...current, selections: nextSelections };
      sessions.set(session_id, updated);
      return { selections: nextSelections };
    },
    runCommand: async () => ({}),
    interact: async () => ({ resolved: true }),
    getCommands: async ({ session_id }) => ({ commands: sessions.get(session_id)?.commands ?? [] }),
    getSlots: async () => ({ slots: [] }),
    watchSlots: async function* () {
      yield { type: "slots_snapshot", slots: [] };
    },
    getSlot: async () => {
      throw new AapError("unsupported_capability", "unsupported");
    },
    watchSlot: async function* () {},
  };

  const hub = new MultiAgentAapHub({
    stateDb,
    cacheDb,
    dataDir,
    catalog: AGENT_CATALOG,
    tickIntervalMs: 0,
    probeBinary: async () => ({ path: "/usr/bin/claude", version: "1.0.0" }),
    handlerFactory: async () => ({
      handler: fakeHandler,
      protocolVersion: 2,
      close: async () => {},
      onExit: () => () => {},
    }),
  });
  t.after(async () => {
    await hub.dispose();
  });

  await hub.enableAgent("claude");

  // Seed last_session_config with `effort` BEFORE `model` AND a stale `sandbox` key
  stateDb.setLastSessionConfig("claude", {
    effort: "max",
    model: "opus",
    sandbox: "danger-full-access",
  });

  // 1. inspectContext forwards remembered `model` + `effort` (not `sandbox`) inside draft_selections
  const inspected = await hub.inspectContext({ agent: "claude" }, {});
  assert.deepEqual(inspectedDrafts[0], { effort: "max", model: "opus" });
  assert.equal(inspected.selections.find((s) => s.id === "model")?.value, "opus");
  assert.equal(inspected.selections.find((s) => s.id === "effort")?.value, "max");
  assert.equal(inspected.selections.find((s) => s.id === "sandbox")?.value, "workspace-write");

  // 2. createSession applies `model` BEFORE `effort` and refreshes selections so `max` is NOT dropped
  const created = await hub.createSession({ agent: "claude", title: "Ordered" }, {});
  assert.deepEqual(setSelectionCalls, [{ model: "opus" }, { effort: "max" }]);
  assert.equal(created.session.selections.find((s) => s.id === "model")?.value, "opus");
  assert.equal(created.session.selections.find((s) => s.id === "effort")?.value, "max");
  assert.equal(created.session.selections.find((s) => s.id === "sandbox")?.value, "workspace-write");

  // 3. setSelections stores canonical clamped selections (switching to sonnet clamps `max` -> `high`)
  //    and never persists `sandbox` into last_session_config
  await hub.setSelections(
    { session_id: created.session.id, values: { model: "sonnet", effort: "max", sandbox: "danger-full-access" } },
    {},
  );
  const remembered = stateDb.getLastSessionConfig("claude");
  assert.deepEqual(remembered, { model: "sonnet", effort: "high" });
});

test("Batch 3: offlineAgentSettings supports scratch_dirs and invalidates caps/scan caches on launch edits", async (t) => {
  const dataDir = tmpDir(t, "aa-b3-offline-");
  const customScratch = path.join(os.homedir(), ".aa-b3-test-scratch");

  // Pre-seed cacheDb and auto project
  {
    const db = new StateDb(dataDir);
    const cacheDb = new CacheDb(dataDir);
    db.ensureProjectForCwd(path.join(customScratch, "sub-chat"));
    cacheDb.setAgentCaps("claude", { selections: [{ id: "model" }] }, "fp-1");
    cacheDb.setAgentsScan([{ agentId: "claude", data: { agent_id: "claude", installed: true } }]);
    cacheDb.close();
    db.close();
  }

  // Reject broad `~`
  await assert.rejects(() => offlineAgentSettings({ dataDir }, "claude", { scratch_dirs: ["~"] }));

  // Set scratch_dirs: prunes auto project, does NOT invalidate caps cache (non-launch change)
  const scratchRes = await offlineAgentSettings({ dataDir }, "claude", { scratch_dirs: [customScratch] });
  assert.ok("settings" in scratchRes);
  assert.deepEqual(scratchRes.settings.scratch_dirs, [canonicalizePath(customScratch)]);
  {
    const db = new StateDb(dataDir);
    const cacheDb = new CacheDb(dataDir);
    assert.equal(db.listProjects().some((p) => p.cwd.includes(".aa-b3-test-scratch")), false);
    assert.ok(cacheDb.getAgentCaps("claude"));
    cacheDb.close();
    db.close();
  }

  // Change command offline: MUST invalidate both agent_caps and agents_scan
  await offlineAgentSettings({ dataDir }, "claude", { command: "/opt/bin/claude-custom" });
  {
    const cacheDb = new CacheDb(dataDir);
    assert.equal(cacheDb.getAgentCaps("claude"), null);
    assert.equal(cacheDb.getAgentsScan().size, 0);
    cacheDb.close();
  }
});

test("MultiAgentAapHub does not spawn uninstalled built-in adapter agents (e.g. stale amp.enabled = 1) on boot or resolveSpec", async (t) => {
  const dataDir = tmpDir(t, "aa-stale-amp-");
  const stateDb = new StateDb(dataDir);
  const cacheDb = new CacheDb(dataDir);
  t.after(() => {
    cacheDb.close();
    stateDb.close();
  });

  // Simulate stale state.db where uninstalled `amp` had enabled = 1 from an earlier bug.
  stateDb.upsertAgentConfig("amp", { enabled: true });

  const spawnedAgents: string[] = [];
  const hub = new MultiAgentAapHub({
    stateDb,
    cacheDb,
    dataDir,
    tickIntervalMs: 0,
    probeBinary: async () => ({ path: undefined, version: null }),
    handlerFactory: async ({ spec }) => {
      spawnedAgents.push(spec.agentId);
      throw new Error(`unexpected spawn of ${spec.agentId}`);
    },
  });
  t.after(() => hub.dispose());

  hub.start();
  await new Promise((r) => setTimeout(r, 80));

  assert.deepEqual(spawnedAgents, [], "boot must not spawn npx -y amp-acp for uninstalled amp");
  assert.equal(hub.runtimeInfo("amp").last_error, null);
  assert.equal(hub.runtimeInfo("amp").status, "disabled");

  // Direct resolveSpec also refuses to launch uninstalled amp when no custom command is set.
  const resolved = await hub.resolveSpec("amp");
  assert.equal(resolved.ok, false);
});
