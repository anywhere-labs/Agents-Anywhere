import { describe, expect, it, vi } from "vitest"

import type { AapSnapshot, AapWatchEvent } from "@/lib/aap/web-client"
import {
  countLoadedTurns,
  createAapSessionBridgeState,
  globalItemSeq,
  mapAapSessionSummary,
  reduceAapWatchEventToUiEvents,
} from "@/lib/aap/timeline-adapter"
import { DeviceTunnelManager } from "@/lib/mesh/device-tunnel"
import { TimelineStore } from "@/lib/timeline/store"

function makeCap(available = true) {
  return { supported: true, available }
}

function makeSnapshot(): AapSnapshot {
  return {
    session: {
      id: "codex:ses_123",
      native_session_id: "ses_123",
      agent: { id: "codex", title: "Codex" },
      title: "Fix build",
      status: "running",
      cwd: "/repo/app",
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:05:00Z",
      capabilities: {
        send: makeCap(),
        steer: makeCap(),
        queue: makeCap(),
        interrupt: makeCap(),
        rename: makeCap(),
        delete: makeCap(),
        fork: makeCap(),
        rewind: makeCap(),
        set_selections: makeCap(),
        run_command: makeCap(),
        input_image: makeCap(),
        input_audio: makeCap(false),
        input_file: makeCap(),
      },
      selections: [
        {
          id: "model",
          kind: "single",
          role: "model",
          label: "Model",
          value: "gpt-5",
          options: [{ value: "gpt-5", label: "GPT-5" }],
        },
      ],
      commands: [{ id: "compact", name: "compact", execution: "action" }],
      actions: [],
      ext: { "aa/pinned": true, "aa/unread": true },
    },
    load: { state: "ready" },
    epoch: "ep_1",
    turns: [
      {
        id: "turn_0",
        seq: 0,
        status: "running",
        started_at: "2026-12-01T00:01:00Z",
        items: [
          {
            id: "item_u0",
            seq: 0,
            type: "user",
            client_msg_id: "cmsg_1",
            parts: [{ type: "text", text: "Run tests" }],
            ext: { "aa/author_label": "Desktop" },
          },
          {
            id: "item_t0",
            seq: 1,
            type: "tool",
            title: "Run vitest",
            kind: "execute",
            status: "in_progress",
            input: { cmd: "yarn test" },
          },
        ],
      },
    ],
    has_more: false,
    queued: [
      {
        id: "q_1",
        client_msg_id: "cmsg_q1",
        parts: [{ type: "text", text: "Then lint" }],
        created_at: "2026-12-01T00:02:00Z",
      },
    ],
    interactions: [
      {
        id: "int_1",
        role: "permission",
        blocking: true,
        title: "Allow shell command?",
        turn_id: "turn_0",
        item_id: "item_t0",
        actions: [
          { id: "allow_once", kind: "button", label: "Allow once" },
          { id: "reject_once", kind: "button", label: "Deny", tone: "danger" },
        ],
        created_at: "2026-12-01T00:01:30Z",
      },
    ],
    slots: [],
  }
}

describe("Workbench session creation", () => {
  it("sends a disabled auto-title preference only through agent settings", async () => {
    const device = { id: "dev", mode_hint: "normal", presence: "online" } as const
    const agent = { agent_id: "codex", kind: "builtin", install_methods: [], auto_title: true }
    const calls: Array<[string, string, unknown]> = []
    const unary = async (service: string, method: string, request: unknown) => {
      calls.push([service, method, request])
      return method === "update_settings" ? { settings: { auto_title: false } } : { agents: [agent] }
    }
    const manager = new DeviceTunnelManager("account", null)
    ;(manager as unknown as { pool: Map<string, unknown> }).pool.set(device.id, {
      deviceId: device.id, mode: "normal", expiresAtMs: Date.now() + 60_000, mesh: { unary },
    })
    const saved = await manager.updateAgent(device, { id: "codex", auto_title: false })
    expect(saved.auto_title).toBe(false)
    expect(calls).toEqual([
      ["aa.v3.Agents", "update_settings", { agent_id: "codex", auto_title: false, restart_if_running: false }],
      ["aa.v3.Agents", "list", {}],
    ])
  })

  it.each(["antigravity", "dsh", "codex", "custom"])("leaves naming to %s with and without uploads", async (agent) => {
    const device = { id: "dev", mode_hint: "normal", presence: "online" } as const
    const session = { ...makeSnapshot().session, id: agent + ":1", agent: { id: agent, title: agent } }
    const calls: Array<{ method: string; request: unknown }> = []
    const mesh = {
      unary: async (_service: string, method: string, request: unknown) => {
        calls.push({ method, request })
        return method === "send" ? { outcome: "started", item_id: "item" } : { session }
      },
    }
    const manager = new DeviceTunnelManager("account", null)
    ;(manager as unknown as { pool: Map<string, unknown> }).pool.set(device.id, {
      deviceId: device.id, mode: "normal", expiresAtMs: Date.now() + 60_000, mesh,
    })
    const content = "检查标题\n第二行"
    // A caller with old or untyped extra properties cannot accidentally name the conversation.
    const base = { agent, cwd: "/repo", title: "检查标题", auto_title: true, config: { model: "m" } }
    await manager.createSession(device, {
      ...base, initial_send: { client_msg_id: "msg", content, file_refs: [{ path: "/repo/docs" }] },
    })
    const created = await manager.createSession(device, base)
    await manager.sendMessage(device, {
      id: created.id, client_msg_id: "upload", content, attachments: [{ path: "/repo/a.png", name: "a.png" }],
    })
    const create = { agent, client_request_id: expect.any(String), cwd: "/repo", selections: { model: "m" } }
    expect(calls).toEqual([
      { method: "create", request: { ...create, initial_send: {
        client_msg_id: "msg", parts: [{ type: "text", text: content }, { type: "file_ref", path: "/repo/docs" }],
      } } },
      { method: "create", request: create },
      { method: "send", request: {
        session_id: created.id, client_msg_id: "upload",
        parts: [{ type: "text", text: content }, { type: "attachment", path: "/repo/a.png", name: "a.png" }],
      } },
    ])
    await manager.renameSession(device, created.id, "自定义标题")
    expect(calls.at(-1)).toEqual({ method: "rename", request: { session_id: created.id, title: "自定义标题" } })
  })
})

describe("AAP v0.1 to TimelineStore adapter", () => {
  it.each(["rewind", "reconnect"])("drops an old history response and keeps the new page after %s", async (cause) => {
    const device = { id: "dev_local", name: "MacBook", mode_hint: "normal", presence: "online" } as const
    const old = makeSnapshot()
    const olderTurn = old.turns[0]
    const freshTurn = {
      ...olderTurn,
      id: "turn_current",
      seq: 2,
      items: [{ ...olderTurn.items[0], id: "item_current" }],
    }
    const initial = { ...old, turns: [freshTurn], has_more: true }
    const fresh = { ...initial, epoch: cause === "rewind" ? "ep_2" : initial.epoch }
    const older = { ...olderTurn, id: "turn_older", seq: 1, items: [{ ...olderTurn.items[0], id: "item_older" }] }
    const pendingPage = Promise.withResolvers<{ epoch: string; turns: AapSnapshot["turns"]; has_more: boolean }>()
    const pendingStarted = Promise.withResolvers<void>()
    const unary = vi.fn(async (_service: string, method: string) => {
      if (method === "get_timeline") {
        if (!historyRequested) {
          historyRequested = true
          pendingStarted.resolve()
          return pendingPage.promise
        }
        return { epoch: fresh.epoch, turns: [older], has_more: false }
      }
      return {}
    })
    let historyRequested = false
    let streamOpened = false
    const mesh = {
      unary,
      serverStream: () => {
        const first = streamOpened ? fresh : initial
        streamOpened = true
        return {
          cancel: async () => undefined,
          async *[Symbol.asyncIterator]() {
            yield { type: "snapshot", snapshot: first }
            if (cause === "rewind") yield { type: "snapshot", snapshot: fresh }
          },
        }
      },
      close: async () => undefined,
    }
    const manager = new DeviceTunnelManager("account", null)
    ;(manager as unknown as { pool: Map<string, unknown> }).pool.set(device.id, {
      deviceId: device.id, mode: "normal", expiresAtMs: Date.now() + 60_000, mesh,
    })
    const store = new TimelineStore()
    const sessionId = old.session.id
    let watch = manager.watchSession(device, sessionId)
    const applySnapshot = async () => {
      const next = await watch.next()
      if (next.done) throw new Error("Expected a session snapshot")
      store.apply(next.value)
    }
    const load = () => store.loadOlder((before_seq) => manager.listMessages(device, { id: sessionId, before_seq }))
    try {
      await applySnapshot()
      const firstLoad = load()
      await pendingStarted.promise
      if (cause === "reconnect") {
        await watch.return()
        watch = manager.watchSession(device, sessionId)
      }
      await applySnapshot()
      pendingPage.resolve({ epoch: old.epoch, turns: [olderTurn], has_more: false })
      await firstLoad
      expect(store.get().messages.map((message) => message.id)).toEqual(["item_current"])
      expect(store.get().has_more).toBe(true)

      // Even before the older page is loaded (`has_more: true`), rewinding the first visible turn
      // fetches the true predecessor turn instead of silently sending `after_turn_id: null` and wiping earlier turns.
      await manager.rewindSession(device, sessionId, "item_current")
      expect(unary).toHaveBeenLastCalledWith(expect.any(String), "rewind", expect.objectContaining({
        after_turn_id: "turn_older",
      }), expect.anything())

      await load()
      expect(store.get().messages.map((message) => message.id)).toEqual(["item_older", "item_current"])
      expect(store.get().has_more).toBe(false)
      await manager.rewindSession(device, sessionId, "item_current")
      expect(unary).toHaveBeenLastCalledWith(expect.any(String), "rewind", expect.objectContaining({
        after_turn_id: "turn_older",
      }), expect.anything())
      await manager.rewindSession(device, sessionId, "item_older")
      expect(unary).toHaveBeenLastCalledWith(expect.any(String), "rewind", expect.objectContaining({
        after_turn_id: null,
      }), expect.anything())
    } finally {
      await watch.return()
    }
  })

  it("projects snapshot, incremental item_upsert, queued map, and approval interactions", () => {
    const bridge = createAapSessionBridgeState()
    const store = new TimelineStore()
    const dev = { id: "dev_local", name: "MacBook" }

    const snap = makeSnapshot()
    const summary = mapAapSessionSummary(snap.session, dev.id)
    expect(summary.id).toBe("codex:ses_123")
    expect(summary.agent).toBe("codex")
    expect(summary.pinned).toBe(true)
    expect(summary.unread).toBe(true)

    const initialEvs = reduceAapWatchEventToUiEvents(
      bridge,
      { type: "snapshot", snapshot: snap },
      dev
    )
    for (const ev of initialEvs) store.apply(ev)

    const s1 = store.snapshot()
    expect(s1.session?.id).toBe("codex:ses_123")
    expect(s1.messages).toHaveLength(2)
    expect(s1.messages[0].role).toBe("user")
    expect(s1.messages[0].seq).toBe(globalItemSeq(0, 0))
    expect(s1.messages[1].role).toBe("assistant")
    expect(s1.control?.pending).toHaveLength(1)
    expect(s1.control?.pending[0].request_id).toBe("int_1")
    expect(s1.control?.queued).toHaveLength(1)
    expect(s1.control?.load?.state).toBe("ready")
    expect(bridge.queueIdByClientMsgId.get("cmsg_q1")).toBe("q_1")
    expect(bridge.turnIdByMessageId.get("item_u0")).toBe("turn_0")

    // Apply live item_upsert replacing the tool item with completed status
    const itemUpsert: AapWatchEvent = {
      type: "item_upsert",
      epoch: "ep_1",
      turn_id: "turn_0",
      item: {
        id: "item_t0",
        seq: 1,
        type: "tool",
        title: "Run vitest",
        kind: "execute",
        status: "completed",
        output: "All green",
      },
    }
    for (const ev of reduceAapWatchEventToUiEvents(bridge, itemUpsert, dev)) {
      store.apply(ev)
    }

    const s2 = store.snapshot()
    expect(s2.messages[1].done).toBe(true)
    expect(s2.messages[1].role === "assistant" && s2.messages[1].parts[0].type === "tool" && s2.messages[1].parts[0].status).toBe("completed")
  })

  it("carries the device's history load state, so a loading or failed read is not an empty conversation", () => {
    const bridge = createAapSessionBridgeState()
    const store = new TimelineStore()
    const dev = { id: "dev_local", name: "MacBook" }

    const loading = makeSnapshot()
    loading.load = { state: "loading" }
    loading.turns = []
    for (const ev of reduceAapWatchEventToUiEvents(bridge, { type: "snapshot", snapshot: loading }, dev)) {
      store.apply(ev)
    }
    expect(store.snapshot().control?.load).toEqual({ state: "loading" })
    expect(store.snapshot().control?.state).not.toBe("error")

    const failed: AapWatchEvent = {
      type: "load_upsert",
      load: {
        state: "failed",
        error: { code: "history_unreadable", message: "Permission denied", retryable: true },
      },
    }
    for (const ev of reduceAapWatchEventToUiEvents(bridge, failed, dev)) {
      store.apply(ev)
    }
    const control = store.snapshot().control
    expect(control?.load).toEqual({
      state: "failed",
      error: "Permission denied",
      retryable: true,
    })
    expect(control?.state).toBe("error")
    expect(control?.error).toBe("Permission denied")
  })

  it("surfaces a failed last turn as control.state === 'error' even when session.status resets to idle", () => {
    const bridge = createAapSessionBridgeState()
    const store = new TimelineStore()
    const dev = { id: "dev_local", name: "MacBook" }

    const snap = makeSnapshot()
    snap.session.status = "idle"
    snap.turns = [
      {
        id: "turn_0",
        seq: 0,
        status: "error",
        started_at: "2026-12-01T00:01:00Z",
        ended_at: "2026-12-01T00:01:01Z",
        error: { code: "process_exited", message: "Working directory does not exist", retryable: false },
        items: [
          {
            id: "item_u0",
            seq: 0,
            type: "user",
            client_msg_id: "cmsg_1",
            parts: [{ type: "text", text: "Hello?" }],
          },
        ],
      },
    ]

    for (const ev of reduceAapWatchEventToUiEvents(bridge, { type: "snapshot", snapshot: snap }, dev)) {
      store.apply(ev)
    }

    const control = store.snapshot().control
    expect(control?.state).toBe("error")
    expect(control?.error).toBe("Working directory does not exist")

    // Starting a new turn clears the previous turn error while running.
    const nextTurn: AapWatchEvent = {
      type: "turn_upsert",
      epoch: "ep_1",
      turn: {
        id: "turn_1",
        seq: 1,
        status: "running",
        started_at: "2026-12-01T00:02:00Z",
        items: [{ id: "item_u1", seq: 0, type: "user", parts: [{ type: "text", text: "Retry" }] }],
      },
    }
    for (const ev of reduceAapWatchEventToUiEvents(bridge, nextTurn, dev)) store.apply(ev)
    for (const ev of reduceAapWatchEventToUiEvents(
      bridge,
      { type: "session_upsert", session: { ...snap.session, status: "running" } },
      dev
    )) {
      store.apply(ev)
    }
    expect(store.snapshot().control?.state).toBe("running")
    expect(store.snapshot().control?.error).toBeUndefined()
  })

  it("maps a tool item linked to a timeline subagent slot into a SubagentPart", () => {
    const bridge = createAapSessionBridgeState()
    const store = new TimelineStore()
    const dev = { id: "dev_local", name: "MacBook" }

    const snap = makeSnapshot()
    snap.turns[0]!.items = [
      { id: "item_u0", seq: 0, type: "user", parts: [{ type: "text", text: "Verify game" }] },
      {
        id: "toolu_agent_1",
        seq: 1,
        type: "tool",
        title: "Browser Game Verifier: check rules",
        kind: "other",
        status: "completed",
        output: "All checks passed",
      },
    ]
    snap.slots = [
      {
        id: "sub_toolu_agent_1",
        kind: "timeline",
        role: "subagent",
        title: "check rules",
        status: "completed",
        parent_turn_id: "turn_0",
        parent_item_id: "toolu_agent_1",
        updated_at: "2026-12-01T00:01:30Z",
        ext: { "claude/subagent_type": "Browser Game Verifier" },
      },
    ]

    for (const ev of reduceAapWatchEventToUiEvents(bridge, { type: "snapshot", snapshot: snap }, dev)) {
      store.apply(ev)
    }

    const msg = store.snapshot().messages[1]
    expect(msg?.role).toBe("assistant")
    if (msg?.role === "assistant") {
      expect(msg.parts[0]).toMatchObject({
        type: "subagent",
        id: "sub_toolu_agent_1",
        agent_type: "Browser Game Verifier",
        title: "check rules",
        status: "completed",
        result: "All checks passed",
      })
    }
  })

  it("renders user slash command invocations (with or without args) in both timeline bubbles and queued rows without duplicating text", () => {
    const bridge = createAapSessionBridgeState()
    const store = new TimelineStore()
    const dev = { id: "dev_local", name: "MacBook" }

    const snap = makeSnapshot()
    snap.turns[0]!.items = [
      {
        id: "item_cmd_args",
        seq: 0,
        type: "user",
        parts: [],
        command: { id: "effort", name: "effort", args: "medium" },
      },
      {
        id: "item_cmd_no_args",
        seq: 1,
        type: "user",
        parts: [{ type: "text", text: "" }],
        command: { id: "compact", name: "/compact" },
      },
      {
        id: "item_cmd_already_prefixed",
        seq: 2,
        type: "user",
        parts: [{ type: "text", text: "/effort medium" }],
        command: { id: "effort", name: "effort", args: "medium" },
      },
    ]
    snap.queued = [
      {
        id: "q_cmd",
        client_msg_id: "c_cmd",
        parts: [],
        command: { id: "effort", name: "effort", args: "high" },
        created_at: "2026-12-01T00:02:00Z",
      },
    ]

    for (const ev of reduceAapWatchEventToUiEvents(bridge, { type: "snapshot", snapshot: snap }, dev)) {
      store.apply(ev)
    }

    const msgs = store.snapshot().messages
    expect(msgs[0]?.role === "user" ? msgs[0].parts : []).toEqual([{ type: "text", text: "/effort medium" }])
    expect(msgs[1]?.role === "user" ? msgs[1].parts : []).toEqual([{ type: "text", text: "/compact" }])
    expect(msgs[2]?.role === "user" ? msgs[2].parts : []).toEqual([{ type: "text", text: "/effort medium" }])
    expect(store.snapshot().control?.queued).toEqual([
      { client_msg_id: "c_cmd", author: "You", content: "/effort high" },
    ])
  })

  it("maps compaction notices accurately across running, completed (with/without summary and token delta), failed, and cancelled turns", () => {
    const bridge = createAapSessionBridgeState()
    const store = new TimelineStore()
    const dev = { id: "dev_local", name: "MacBook" }

    const snap = makeSnapshot()
    snap.session.commands = [
      {
        id: "compact",
        name: "compact",
        description: "Compact context",
        execution: "action",
        args: { mode: "none" },
      },
    ]
    snap.turns = [
      {
        id: "turn_run",
        seq: 1,
        status: "running",
        started_at: "2026-12-01T00:01:00Z",
        items: [{ id: "cmp_run", seq: 0, type: "notice", kind: "compaction", title: "Context compacted" }],
      },
      {
        id: "turn_done_plain",
        seq: 2,
        status: "completed",
        started_at: "2026-12-01T00:02:00Z",
        ended_at: "2026-12-01T00:02:05Z",
        items: [
          {
            id: "cmp_plain",
            seq: 0,
            type: "notice",
            kind: "compaction",
            title: "Context compacted",
            ext: { "aa/compaction": { tokens_before: 90000, tokens_after: 12000 } },
          },
        ],
      },
      {
        id: "turn_done_summary",
        seq: 3,
        status: "completed",
        started_at: "2026-12-01T00:03:00Z",
        ended_at: "2026-12-01T00:03:05Z",
        items: [
          {
            id: "cmp_sum",
            seq: 0,
            type: "notice",
            kind: "compaction",
            title: "Conversation compacted",
            detail: "Summary markdown body",
          },
        ],
      },
      {
        id: "turn_err",
        seq: 4,
        status: "error",
        started_at: "2026-12-01T00:04:00Z",
        ended_at: "2026-12-01T00:04:02Z",
        items: [{ id: "cmp_err", seq: 0, type: "notice", kind: "compaction", title: "Conversation compacted" }],
      },
    ]

    for (const ev of reduceAapWatchEventToUiEvents(bridge, { type: "snapshot", snapshot: snap }, dev)) {
      store.apply(ev)
    }

    const { messages, control } = store.snapshot()
    expect(control?.capabilities).toEqual({ compact: true, compact_instructions: false })
    expect(messages.map((m) => (m.role === "assistant" ? m.parts[0] : null))).toEqual([
      expect.objectContaining({ type: "compaction", id: "cmp_run", status: "running" }),
      expect.objectContaining({
        type: "compaction",
        id: "cmp_plain",
        status: "completed",
        tokens_before: 90000,
        tokens_after: 12000,
      }),
      expect.objectContaining({
        type: "compaction",
        id: "cmp_sum",
        status: "completed",
        summary: "Summary markdown body",
      }),
      expect.objectContaining({ type: "compaction", id: "cmp_err", status: "failed" }),
    ])
    // Plain compaction without detail must NOT populate summary with item.title.
    const plainPart = messages[1]?.role === "assistant" ? messages[1].parts[0] : null
    expect(plainPart && plainPart.type === "compaction" ? plainPart.summary : "unexpected").toBeUndefined()
  })

  it("finishes Codex compaction before the turn ends and keeps the pending question available", () => {
    const bridge = createAapSessionBridgeState()
    const store = new TimelineStore()
    const snap = makeSnapshot()
    const turn = snap.turns[0]!
    const apply = (event: AapWatchEvent) => {
      for (const ev of reduceAapWatchEventToUiEvents(bridge, event, { id: "dev", name: "Mac" })) store.apply(ev)
    }
    const notice = { id: "cmp", seq: 2, type: "notice", kind: "compaction", title: "Context compacted" } as const
    const emit = (item: (typeof turn.items)[number]) =>
      apply({ type: "item_upsert", turn_id: turn.id, epoch: snap.epoch, item })
    const marker = () => store.snapshot().messages.find((m) => m.id === notice.id)
    snap.interactions = []
    apply({ type: "snapshot", snapshot: snap })
    apply({
      type: "interactions_upsert",
      interactions: [
        {
          id: "question",
          role: "question",
          title: "Which database?",
          blocking: false,
          created_at: turn.started_at,
          actions: [
            {
              id: "submit",
              kind: "form",
              label: "Answer",
              fields: [{ id: "db", label: "Which database?", required: true, input: { type: "text" } }],
            },
          ],
        },
      ],
    })
    emit({ ...notice, ext: { "aap/status": "running" } })
    expect(marker()).toMatchObject({ done: false, parts: [{ status: "running" }] })
    emit({ ...notice, ext: { "aap/status": "completed" } })
    expect(marker()).toMatchObject({ done: true, parts: [{ status: "completed" }] })
    emit({ id: "reply", seq: 3, type: "message", parts: [{ type: "text", text: "Continuing" }] })
    expect(store.snapshot().control?.state).toBe("running")
    expect(store.snapshot().control?.pending).toMatchObject([{ request_id: "question", blocking: false }])
    expect(store.snapshot().messages.filter((m) => m.id === notice.id)).toHaveLength(1)
  })

  it("recognizes later agent output after a legacy compaction in both live updates and snapshots", () => {
    const bridge = createAapSessionBridgeState()
    const store = new TimelineStore()
    const snap = makeSnapshot()
    const turn = snap.turns[0]!
    const apply = (event: AapWatchEvent) => {
      for (const ev of reduceAapWatchEventToUiEvents(bridge, event, { id: "dev", name: "Mac" })) store.apply(ev)
    }
    const marker = () => store.snapshot().messages.find((m) => m.id === "cmp")
    turn.items.push({ id: "cmp", seq: 2, type: "notice", kind: "compaction", title: "Context compacted" })
    apply({ type: "snapshot", snapshot: snap })
    apply({
      type: "item_upsert",
      turn_id: turn.id,
      epoch: snap.epoch,
      item: { id: "steer", seq: 3, type: "user", parts: [{ type: "text", text: "More input" }] },
    })
    expect(marker()).toMatchObject({ done: false, parts: [{ status: "running" }] })
    const reply = { id: "reply", seq: 4, type: "thinking", text: "Continuing" } as const
    apply({ type: "item_upsert", turn_id: turn.id, epoch: snap.epoch, item: reply })
    expect(marker()).toMatchObject({ done: true, parts: [{ status: "completed" }] })
    turn.items.push(reply)
    apply({ type: "snapshot", snapshot: snap })
    expect(marker()).toMatchObject({ done: true, parts: [{ status: "completed" }] })
  })

  it("maps compaction notice ext status, structured metadata, and summary independently of turn status while preserving i18n for Claude/Codex", () => {
    const bridge = createAapSessionBridgeState()
    const store = new TimelineStore()
    const dev = { id: "dev_local", name: "MacBook" }

    const snap = makeSnapshot()
    snap.session.status = "idle"
    snap.turns = [
      {
        id: "turn_1",
        seq: 1,
        status: "completed",
        started_at: "2026-12-01T00:01:00Z",
        ended_at: "2026-12-01T00:01:10Z",
        items: [
          {
            id: "item_u1",
            seq: 0,
            type: "user",
            parts: [{ type: "text", text: "hi" }],
          },
          {
            id: "compaction:cmp_1",
            seq: 1,
            type: "notice",
            kind: "compaction",
            title: "正在压缩上下文",
            ext: { "aap/status": "running", "dsh/compaction_trigger": "manual" },
          },
          {
            id: "cmp_claude",
            seq: 2,
            type: "notice",
            kind: "compaction",
            title: "Context compacted",
          },
        ],
      },
    ]

    for (const ev of reduceAapWatchEventToUiEvents(bridge, { type: "snapshot", snapshot: snap }, dev)) {
      store.apply(ev)
    }

    const runningMsg = store.snapshot().messages.find((m) => m.id === "compaction:cmp_1")
    expect(runningMsg?.role).toBe("assistant")
    expect(runningMsg?.done).toBe(false)
    expect(runningMsg?.role === "assistant" ? runningMsg.parts[0] : null).toEqual({
      type: "compaction",
      id: "compaction:cmp_1",
      status: "running",
      trigger: "manual",
      at: "2026-12-01T00:01:00Z",
      ended_at: "2026-12-01T00:01:10Z",
    })

    const claudeMsg = store.snapshot().messages.find((m) => m.id === "cmp_claude")
    expect(claudeMsg?.done).toBe(true)
    expect(claudeMsg?.role === "assistant" ? claudeMsg.parts[0] : null).toEqual({
      type: "compaction",
      id: "cmp_claude",
      status: "completed",
      at: "2026-12-01T00:01:00Z",
      ended_at: "2026-12-01T00:01:10Z",
    })

    for (const ev of reduceAapWatchEventToUiEvents(
      bridge,
      {
        type: "item_upsert",
        epoch: "ep_1",
        turn_id: "turn_1",
        item: {
          id: "compaction:cmp_1",
          seq: 1,
          type: "notice",
          kind: "compaction",
          title: "已压缩 57 条历史记录（约 31632 tokens）",
          detail: "## 摘要\n保留内容",
          ext: {
            "aap/status": "completed",
            "dsh/compaction_trigger": "manual",
            "dsh/shadowed_count": 57,
            "dsh/shadowed_tokens": 31632,
          },
        },
      },
      dev
    )) {
      store.apply(ev)
    }

    const completedMsg = store.snapshot().messages.find((m) => m.id === "compaction:cmp_1")
    expect(completedMsg?.done).toBe(true)
    expect(completedMsg?.role === "assistant" ? completedMsg.parts[0] : null).toEqual({
      type: "compaction",
      id: "compaction:cmp_1",
      status: "completed",
      trigger: "manual",
      compacted_messages: 57,
      compacted_tokens: 31632,
      summary: "## 摘要\n保留内容",
      at: "2026-12-01T00:01:00Z",
      ended_at: "2026-12-01T00:01:10Z",
    })

    for (const ev of reduceAapWatchEventToUiEvents(
      bridge,
      {
        type: "item_upsert",
        epoch: "ep_1",
        turn_id: "turn_1",
        item: {
          id: "compaction:cmp_1",
          seq: 1,
          type: "notice",
          kind: "compaction",
          title: "Compacted",
          detail: "summary error",
          ext: {
            "aap/status": "failed",
            "aap/compaction_trigger": "auto",
            "dsh/compaction_trigger": "manual",
            "aap/compacted_messages": 12,
            "aap/compacted_tokens": 4500,
          },
        },
      },
      dev
    )) {
      store.apply(ev)
    }

    const failedMsg = store.snapshot().messages.find((m) => m.id === "compaction:cmp_1")
    expect(failedMsg?.done).toBe(true)
    expect(failedMsg?.role === "assistant" ? failedMsg.parts[0] : null).toMatchObject({
      type: "compaction",
      status: "failed",
      trigger: "auto",
      compacted_messages: 12,
      compacted_tokens: 4500,
      summary: "summary error",
    })
  })

  it("marks earlier thinking items done as soon as a subsequent item starts in the same running turn", () => {
    const bridge = createAapSessionBridgeState()
    const store = new TimelineStore()
    const dev = { id: "dev_1", name: "Mac" }

    // Initial snapshot with two thinking blocks and a tool between them in a still-running turn.
    const snap = makeSnapshot()
    snap.turns = [
      {
        id: "turn_0",
        seq: 0,
        status: "running",
        started_at: "2026-12-01T00:01:00Z",
        items: [
          { id: "u0", seq: 0, type: "user", parts: [{ type: "text", text: "Fix it" }] },
          { id: "th1", seq: 1, type: "thinking", text: "First thought" },
          { id: "t1", seq: 2, type: "tool", title: "Read file", kind: "read", status: "completed" },
          { id: "th2", seq: 3, type: "thinking", text: "Second thought" },
        ],
      },
    ]

    for (const ev of reduceAapWatchEventToUiEvents(bridge, { type: "snapshot", snapshot: snap }, dev)) {
      store.apply(ev)
    }

    expect(store.snapshot().messages.find((m) => m.id === "th1")?.done).toBe(true)
    expect(store.snapshot().messages.find((m) => m.id === "th2")?.done).toBe(false)

    // Live item_upsert: a new tool arrives at seq 4 -> th2 must immediately flip to done: true.
    for (const ev of reduceAapWatchEventToUiEvents(
      bridge,
      {
        type: "item_upsert",
        epoch: "ep_1",
        turn_id: "turn_0",
        item: { id: "t2", seq: 4, type: "tool", title: "Run tests", kind: "execute", status: "in_progress" },
      },
      dev
    )) {
      store.apply(ev)
    }

    expect(store.snapshot().messages.find((m) => m.id === "th1")?.done).toBe(true)
    expect(store.snapshot().messages.find((m) => m.id === "th2")?.done).toBe(true)
    expect(store.snapshot().messages.find((m) => m.id === "t2")?.done).toBe(false)
  })

  it("maps task_notification notices to collapsible execute tool cards and uses per-item aap/created_at with turn.started_at fallback", () => {
    const bridge = createAapSessionBridgeState()
    const store = new TimelineStore()
    const dev = { id: "dev_uuid_1", name: "Studio Mac" }

    const snap = makeSnapshot()
    snap.session.turn_count = 2
    snap.turns = [
      {
        id: "turn_67",
        seq: 67,
        status: "completed",
        started_at: "2026-12-25T10:00:00Z",
        items: [
          {
            id: "u67",
            seq: 0,
            type: "user",
            parts: [{ type: "text", text: "Build app" }],
            ext: { "aap/created_at": "2026-12-25T10:00:00.500Z" },
          },
          {
            id: "notif_ok",
            seq: 1,
            type: "notice",
            kind: "task_notification",
            title: "Build finished",
            detail: "Completed (exit code 0)",
            ext: {
              "agy/exit_code": 0,
              "agy/command": "yarn build",
              "agy/source_item_id": "track:1986",
              "aap/created_at": "2026-12-25T10:01:00Z",
            },
          },
          {
            id: "notif_fail",
            seq: 2,
            type: "notice",
            kind: "task_notification",
            title: "Dev server finished",
            detail: "Exited with code 1",
            ext: {
              "agy/exit_code": 1,
              "aap/created_at": "2026-12-25T10:02:00Z",
            },
          },
          {
            id: "notif_legacy",
            seq: 3,
            type: "notice",
            kind: "task_notification",
            title: "Legacy daemon finished",
            detail: "line 1\nline 2\nraw terminal output from older connector",
          },
          {
            id: "msg_legacy_ts",
            seq: 4,
            type: "message",
            parts: [{ type: "text", text: "Done." }],
          },
        ],
      },
    ]

    for (const ev of reduceAapWatchEventToUiEvents(bridge, { type: "snapshot", snapshot: snap }, dev)) {
      store.apply(ev)
    }

    const state = store.snapshot()
    expect(state.session?.device).toEqual({ id: "dev_uuid_1", name: "Studio Mac" })

    const userMsg = state.messages.find((m) => m.id === "u67")
    expect(userMsg?.created_at).toBe("2026-12-25T10:00:00.500Z")

    const okMsg = state.messages.find((m) => m.id === "notif_ok")
    expect(okMsg?.done).toBe(true)
    expect(okMsg?.created_at).toBe("2026-12-25T10:01:00Z")
    expect(okMsg?.role === "assistant" ? okMsg.parts[0] : null).toEqual({
      type: "tool",
      id: "notif_ok",
      title: "Build finished",
      kind: "execute",
      status: "completed",
      input: { command: "yarn build" },
      output: { output: "Completed (exit code 0)", exitCode: 0 },
    })

    const failMsg = state.messages.find((m) => m.id === "notif_fail")
    expect(failMsg?.done).toBe(true)
    expect(failMsg?.created_at).toBe("2026-12-25T10:02:00Z")
    expect(failMsg?.role === "assistant" ? failMsg.parts[0] : null).toEqual({
      type: "tool",
      id: "notif_fail",
      title: "Dev server finished",
      kind: "execute",
      status: "failed",
      output: { output: "Exited with code 1", exitCode: 1 },
    })

    const legacyNotif = state.messages.find((m) => m.id === "notif_legacy")
    expect(legacyNotif?.done).toBe(true)
    expect(legacyNotif?.created_at).toBe("2026-12-25T10:00:00Z")
    expect(legacyNotif?.role === "assistant" ? legacyNotif.parts[0] : null).toEqual({
      type: "tool",
      id: "notif_legacy",
      title: "Legacy daemon finished",
      kind: "execute",
      status: "completed",
      output: { output: "line 1\nline 2\nraw terminal output from older connector" },
    })

    // Legacy item without aap/created_at falls back cleanly to turn.started_at.
    const legacyReply = state.messages.find((m) => m.id === "msg_legacy_ts")
    expect(legacyReply?.created_at).toBe("2026-12-25T10:00:00Z")

    // countLoadedTurns deduplicates messages sharing turn_id and counts distinct loaded turns.
    expect(countLoadedTurns(state.messages)).toBe(1)
    const extraOlder: Parameters<typeof countLoadedTurns>[0] = [
      { id: "h1", seq: 1, done: true, role: "user", turn_id: "history_0", created_at: "2026-12-25T09:00:00Z", parts: [{ type: "text", text: "hi" }] },
      { id: "h2", seq: 2, done: true, role: "assistant", turn_id: "history_0", created_at: "2026-12-25T09:00:01Z", parts: [{ type: "text", text: "yo" }] },
      { id: "h3", seq: 3, done: true, role: "user", turn_id: "history_2", created_at: "2026-12-25T09:01:00Z", parts: [{ type: "text", text: "next" }] },
    ]
    expect(countLoadedTurns([...extraOlder, ...state.messages])).toBe(3)
  })
})
