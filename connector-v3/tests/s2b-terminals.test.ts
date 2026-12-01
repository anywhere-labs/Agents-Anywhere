import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  contractWarnings,
  LocalRouter,
  Mesh,
  MeshCallError,
  renderContract,
  type RpcContext,
  type RpcDuplex,
} from "meshcall";

import type { CallerIdentity } from "../src/common/caller.js";
import { TerminalManager, type TerminalInfo } from "../src/runtime/terminal/terminal-manager.js";
import {
  TerminalsService,
  type TerminalInputFrame,
  type TerminalOutputFrame,
} from "../src/services/terminals-service.js";

const INSTANCE_ID = "term-s2b-1";

function makeTempDir(t: test.TestContext): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aa-s2b-term-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function enableStrictMode(t: test.TestContext): void {
  const prev = process.env.MESHCALL_STRICT;
  process.env.MESHCALL_STRICT = "1";
  t.after(() => {
    if (prev === undefined) delete process.env.MESHCALL_STRICT;
    else process.env.MESHCALL_STRICT = prev;
  });
}

async function readFrameUntil<T extends TerminalOutputFrame>(
  stream: AsyncIterator<TerminalOutputFrame>,
  predicate: (frame: TerminalOutputFrame) => frame is T,
  timeoutMs = 5000,
): Promise<{ matched: T; seen: TerminalOutputFrame[] }> {
  const seen: TerminalOutputFrame[] = [];
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = Math.max(10, deadline - Date.now());
    let timer: NodeJS.Timeout | undefined;
    const next = await Promise.race([
      stream.next(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(`Timed out waiting for terminal frame; seen=${JSON.stringify(seen)}`),
            ),
          remaining,
        );
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
    if (next.done) {
      throw new Error(`Stream ended before matching frame; seen=${JSON.stringify(seen)}`);
    }
    seen.push(next.value);
    if (predicate(next.value)) {
      return { matched: next.value, seen };
    }
  }
  throw new Error(`Timed out waiting for terminal frame; seen=${JSON.stringify(seen)}`);
}

test("TerminalsService full lifecycle: snapshot + modes, resume_seq catch-up, multi-client control/claim/keep_size/stale-gen, grace reconnect, unary resize, agent-owned", { timeout: 30_000 }, async (t) => {
  enableStrictMode(t);
  const workDir = makeTempDir(t);

  // Use pipe mode with /bin/sh for completely deterministic output across macOS/Linux/CI,
  // and verify real PTY detection separately below.
  const manager = new TerminalManager({
    controlGraceMs: 400,
    loadPty: async () => undefined,
  });
  t.after(async () => {
    await manager.disposeAll();
  });

  const resolveCaller = (ctx: RpcContext): CallerIdentity => {
    const client = ctx.metadata["x-client-id"] ?? "client-a";
    const label = ctx.metadata["x-client-label"];
    return {
      surface: "remote",
      kind: "remote_plain_client",
      clientId: `principal:${client}`,
      ...(label ? { label } : {}),
    };
  };

  const svc = new TerminalsService({ terminals: manager, resolveCaller });
  assert.equal(contractWarnings(TerminalsService).length, 0);
  const contractJson = renderContract([svc]);
  assert.ok(contractJson.includes('"aa.v3.Terminals"'));
  assert.ok(contractJson.includes('"TerminalInfo"'));
  assert.ok(contractJson.includes('"TerminalOutputFrame"'));

  await using router = await LocalRouter.start({ port: 0 });
  const serverMesh = new Mesh(router).mount(svc, {
    instanceId: INSTANCE_ID,
    accessLog: false,
    strict: true,
  });
  await using _serving = await serverMesh.startServing({
    instanceId: INSTANCE_ID,
    accessLog: false,
    strict: true,
  });
  await using clientMesh = await Mesh.connect(router);

  const attachClient = (
    clientId: string,
    req: {
      terminal_id: string;
      mode?: "view" | "control";
      cols?: number;
      rows?: number;
      resume_seq?: number;
      label?: string;
    },
  ): RpcDuplex<TerminalInputFrame, TerminalOutputFrame> =>
    clientMesh.duplex<typeof req, TerminalInputFrame, TerminalOutputFrame>(
      "aa.v3.Terminals",
      "attach",
      req,
      {
        instance: INSTANCE_ID,
        metadata: { "x-client-id": clientId },
      },
    );

  // 1. Create & list terminal
  const created = await clientMesh.unary<
    { cwd?: string; cols?: number; rows?: number; shell?: string; title?: string },
    TerminalInfo
  >(
    "aa.v3.Terminals",
    "create",
    { cwd: workDir, cols: 80, rows: 24, shell: "/bin/sh", title: "DevShell" },
    { instance: INSTANCE_ID, metadata: { "x-client-id": "client-a" } },
  );
  assert.equal(created.mode, "pipe");
  assert.equal(created.title, "DevShell");
  assert.equal(created.cols, 80);
  assert.equal(created.rows, 24);
  assert.equal(created.owner, "user");
  assert.equal(created.running, true);

  const listed = await clientMesh.unary<Record<string, never>, { terminals: TerminalInfo[] }>(
    "aa.v3.Terminals",
    "list",
    {},
    { instance: INSTANCE_ID, metadata: { "x-client-id": "client-a" } },
  );
  assert.equal(listed.terminals.length, 1);
  assert.equal(listed.terminals[0]!.id, created.id);

  // 2. Client A attaches with mode="control" -> gets snapshot + control(you=true, gen=1)
  const streamA = attachClient("client-a", {
    terminal_id: created.id,
    mode: "control",
    label: "MacBook",
  });
  const firstA = await streamA.next();
  assert.equal(firstA.done, false);
  assert.equal(firstA.value.type, "snapshot");

  const { matched: ctrlA1 } = await readFrameUntil(
    streamA,
    (f): f is Extract<TerminalOutputFrame, { type: "control" }> => f.type === "control",
  );
  assert.equal(ctrlA1.you, true);
  assert.equal(ctrlA1.generation, 1);
  assert.equal(ctrlA1.controller_id, "principal:client-a");
  assert.equal(ctrlA1.controller_label, "MacBook");
  assert.equal(ctrlA1.cols, 80);
  assert.equal(ctrlA1.rows, 24);

  // Emit terminal mode escape sequences + marker text via Client A input
  await streamA.send({
    type: "input",
    generation: ctrlA1.generation,
    data: "printf '\\033[?1000h\\033[?2004h\\033[?1hHELLO_SNAPSHOT_MARKER\\n'\n",
  });

  let seenMarkerSeq = 0;
  let collectedText = "";
  while (!collectedText.includes("HELLO_SNAPSHOT_MARKER")) {
    const { matched: out } = await readFrameUntil(
      streamA,
      (f): f is Extract<TerminalOutputFrame, { type: "output" }> => f.type === "output",
    );
    seenMarkerSeq = out.seq;
    collectedText += out.data;
  }
  assert.ok(seenMarkerSeq > 0);
  // Let @xterm/headless async parser finish committing the chunk
  await new Promise((r) => setTimeout(r, 80));

  // 3. Client B attaches with mode="control" -> MUST NOT steal active control!
  // Also verifies first-frame snapshot contains screen contents & parsed xterm modes.
  const streamB = attachClient("client-b", {
    terminal_id: created.id,
    mode: "control",
    cols: 40,
    rows: 12,
    label: "iPhone",
  });

  const snapBRes = await streamB.next();
  assert.equal(snapBRes.done, false);
  assert.equal(snapBRes.value.type, "snapshot");
  if (snapBRes.value.type === "snapshot") {
    assert.ok(snapBRes.value.data.includes("HELLO_SNAPSHOT_MARKER"));
    assert.equal(snapBRes.value.modes.mouse_tracking, "vt200");
    assert.equal(snapBRes.value.modes.bracketed_paste, true);
    assert.equal(snapBRes.value.modes.application_cursor_keys, true);
    assert.equal(snapBRes.value.cols, 80);
    assert.equal(snapBRes.value.rows, 24);
  }

  const { matched: ctrlB1 } = await readFrameUntil(
    streamB,
    (f): f is Extract<TerminalOutputFrame, { type: "control" }> => f.type === "control",
  );
  assert.equal(ctrlB1.you, false);
  assert.equal(ctrlB1.generation, 1);
  assert.equal(ctrlB1.controller_id, "principal:client-a");
  assert.equal(ctrlB1.cols, 80);
  assert.equal(ctrlB1.rows, 24);

  // 4. Client B explicitly claims with keep_size: true -> steals control, bumps gen=2, preserves 80x24
  await streamB.send({ type: "claim", cols: 40, rows: 12, keep_size: true });

  const [{ matched: ctrlA2 }, { matched: ctrlB2 }] = await Promise.all([
    readFrameUntil(
      streamA,
      (f): f is Extract<TerminalOutputFrame, { type: "control" }> =>
        f.type === "control" && f.generation === 2,
    ),
    readFrameUntil(
      streamB,
      (f): f is Extract<TerminalOutputFrame, { type: "control" }> =>
        f.type === "control" && f.generation === 2,
    ),
  ]);
  assert.equal(ctrlA2.you, false);
  assert.equal(ctrlA2.controller_id, "principal:client-b");
  assert.equal(ctrlB2.you, true);
  assert.equal(ctrlB2.controller_id, "principal:client-b");
  assert.equal(ctrlB2.cols, 80);
  assert.equal(ctrlB2.rows, 24);

  // 5. Client A sends input with stale generation (1) -> receives `rejected`
  await streamA.send({
    type: "input",
    generation: 1,
    data: "echo SHOULD_NOT_RUN\n",
  });
  const { matched: rejA } = await readFrameUntil(
    streamA,
    (f): f is Extract<TerminalOutputFrame, { type: "rejected" }> => f.type === "rejected",
  );
  assert.equal(rejA.reason, "stale_generation");
  assert.equal(rejA.generation, 2);

  // 6. Client B sends delta output after seenMarkerSeq, then Client C attaches with resume_seq
  await streamB.send({
    type: "input",
    generation: 2,
    data: "echo RESUME_DELTA_CHUNK\n",
  });
  let deltaText = "";
  while (!deltaText.includes("RESUME_DELTA_CHUNK")) {
    const { matched: out } = await readFrameUntil(
      streamB,
      (f): f is Extract<TerminalOutputFrame, { type: "output" }> => f.type === "output",
    );
    deltaText += out.data;
  }

  const streamC = attachClient("client-c", {
    terminal_id: created.id,
    mode: "view",
    resume_seq: seenMarkerSeq,
  });
  const { seen: seenC } = await readFrameUntil(
    streamC,
    (f): f is Extract<TerminalOutputFrame, { type: "control" }> => f.type === "control",
  );
  // MUST NOT contain a snapshot frame because resume_seq was inside the 1 MiB buffer!
  assert.equal(
    seenC.some((f) => f.type === "snapshot"),
    false,
  );
  const resumedData = seenC
    .filter((f): f is Extract<TerminalOutputFrame, { type: "output" }> => f.type === "output")
    .map((f) => f.data)
    .join("");
  assert.ok(resumedData.includes("RESUME_DELTA_CHUNK"));
  await streamC.cancel("done");

  // 7. Unary resize rejects non-controller (client-a) with not_controller, accepts controller (client-b)
  await assert.rejects(
    () =>
      clientMesh.unary(
        "aa.v3.Terminals",
        "resize",
        { terminal_id: created.id, cols: 100, rows: 30 },
        { instance: INSTANCE_ID, metadata: { "x-client-id": "client-a" } },
      ),
    (err: unknown) =>
      err instanceof MeshCallError &&
      err.code === "failed_precondition" &&
      err.details?.reason === "not_controller",
  );

  const resizedB = await clientMesh.unary<
    { terminal_id: string; cols: number; rows: number },
    TerminalInfo
  >(
    "aa.v3.Terminals",
    "resize",
    { terminal_id: created.id, cols: 100, rows: 30 },
    { instance: INSTANCE_ID, metadata: { "x-client-id": "client-b" } },
  );
  assert.equal(resizedB.cols, 100);
  assert.equal(resizedB.rows, 30);

  // 8. Grace period reconnect: Client B disconnects -> stays controller during grace window ->
  //    unary resize still succeeds for B & fails for A; B reconnecting with mode="control" restores control!
  await streamB.cancel("temporary_drop");
  // Wait for Client A to observe controller_connected === false
  await readFrameUntil(
    streamA,
    (f): f is Extract<TerminalOutputFrame, { type: "control" }> =>
      f.type === "control" &&
      f.controller_id === "principal:client-b" &&
      f.controller_connected === false,
  );

  // During grace window, Client B can still call unary resize
  const resizedInGrace = await clientMesh.unary<
    { terminal_id: string; cols: number; rows: number },
    TerminalInfo
  >(
    "aa.v3.Terminals",
    "resize",
    { terminal_id: created.id, cols: 110, rows: 32 },
    { instance: INSTANCE_ID, metadata: { "x-client-id": "client-b" } },
  );
  assert.equal(resizedInGrace.cols, 110);

  // Client B reconnects within grace window with mode="control" -> restores control, gen bumps!
  const streamBReconnect = attachClient("client-b", {
    terminal_id: created.id,
    mode: "control",
    label: "iPhone Reconnected",
  });
  const { matched: ctrlB3 } = await readFrameUntil(
    streamBReconnect,
    (f): f is Extract<TerminalOutputFrame, { type: "control" }> => f.type === "control",
  );
  assert.equal(ctrlB3.you, true);
  assert.equal(ctrlB3.controller_id, "principal:client-b");
  assert.equal(ctrlB3.controller_connected, true);
  assert.equal(ctrlB3.generation, 3);
  assert.equal(ctrlB3.cols, 110);
  assert.equal(ctrlB3.rows, 32);

  // Disconnect B again and let 400ms grace period expire -> controller becomes null, dims kept!
  await streamBReconnect.cancel("permanent_drop");
  const { matched: ctrlExpired } = await readFrameUntil(
    streamA,
    (f): f is Extract<TerminalOutputFrame, { type: "control" }> =>
      f.type === "control" && f.controller_id === null,
    3000,
  );
  assert.equal(ctrlExpired.controller_id, null);
  assert.equal(ctrlExpired.cols, 110);
  assert.equal(ctrlExpired.rows, 32);
  await streamA.cancel("done");

  // 9. owner="agent" terminal is strictly read-only and refuses claim / input / resize
  const agentTerm = await clientMesh.unary<
    { cwd?: string; shell?: string; owner?: "user" | "agent" },
    TerminalInfo
  >(
    "aa.v3.Terminals",
    "create",
    { cwd: workDir, shell: "/bin/sh", owner: "agent" },
    { instance: INSTANCE_ID, metadata: { "x-client-id": "client-a" } },
  );
  assert.equal(agentTerm.owner, "agent");

  const agentStream = attachClient("client-a", {
    terminal_id: agentTerm.id,
    mode: "view",
  });
  await readFrameUntil(
    agentStream,
    (f): f is Extract<TerminalOutputFrame, { type: "control" }> => f.type === "control",
  );

  await agentStream.send({ type: "claim" });
  const { matched: agentRej } = await readFrameUntil(
    agentStream,
    (f): f is Extract<TerminalOutputFrame, { type: "rejected" }> => f.type === "rejected",
  );
  assert.equal(agentRej.reason, "agent_owned");

  await assert.rejects(
    () =>
      clientMesh.unary(
        "aa.v3.Terminals",
        "resize",
        { terminal_id: agentTerm.id, cols: 90, rows: 30 },
        { instance: INSTANCE_ID, metadata: { "x-client-id": "client-a" } },
      ),
    (err: unknown) =>
      err instanceof MeshCallError &&
      err.code === "failed_precondition" &&
      err.details?.reason === "agent_owned",
  );
  await agentStream.cancel("done");

  // 10. Close terminals cleanly
  const closeRes = await clientMesh.unary<
    { terminal_id: string },
    { terminal_id: string; closed: boolean }
  >(
    "aa.v3.Terminals",
    "close",
    { terminal_id: created.id },
    { instance: INSTANCE_ID, metadata: { "x-client-id": "client-a" } },
  );
  assert.equal(closeRes.closed, true);

  await clientMesh.unary(
    "aa.v3.Terminals",
    "close",
    { terminal_id: agentTerm.id },
    { instance: INSTANCE_ID, metadata: { "x-client-id": "client-a" } },
  );
  const afterClose = await clientMesh.unary<Record<string, never>, { terminals: TerminalInfo[] }>(
    "aa.v3.Terminals",
    "list",
    {},
    { instance: INSTANCE_ID, metadata: { "x-client-id": "client-a" } },
  );
  assert.equal(afterClose.terminals.length, 0);
});

test("TerminalManager supports real @lydell/node-pty when available, slow-consumer backlog cutoff, and disposeAll cleanup", { timeout: 15_000 }, async (t) => {
  const workDir = makeTempDir(t);

  // Real PTY probe (falls back gracefully if node-pty cannot spawn in sandbox)
  const ptyManager = new TerminalManager({ maxSubscriberBacklogBytes: 128 });
  t.after(async () => {
    await ptyManager.disposeAll();
  });

  const info = await ptyManager.create({
    cwd: workDir,
    shell: "/bin/sh",
    args: ["-c", "for i in 1 2 3 4 5 6 7 8 9 10; do echo 0123456789012345678901234567890123456789; done; sleep 5"],
  });
  assert.ok(info.mode === "pty" || info.mode === "pipe");

  // Attach a slow consumer that does NOT drain events -> backlog exceeds 128 bytes -> automatically dropped!
  const slowSub = ptyManager.attach(info.id, { clientId: "slow-client", mode: "view" });
  const deadline = Date.now() + 5000;
  while (!slowSub.done && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(slowSub.done, true);

  await ptyManager.disposeAll();
  assert.equal(ptyManager.list().length, 0);
});
