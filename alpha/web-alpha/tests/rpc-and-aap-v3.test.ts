import { describe, expect, it, vi } from "vitest"
import { MeshCallError, UnauthenticatedError } from "meshcall/web"

import { AapClientError, type AapSnapshot } from "@/lib/aap/web-client"
import {
  createAapSessionBridgeState,
  mapAapSession,
  mapAapSnapshotToControl,
  reduceAapWatchEventToUiEvents,
  resolveRewindAfterTurnId,
} from "@/lib/aap/timeline-adapter"
import { inspectRpcError, isRouterRefusal } from "@/lib/errors/rpc-error"
import { signInNeeded } from "@/lib/workbench/sign-in"
import { transferAttachment, type TransferPorts } from "@/lib/attachments/transfer"
import { conversationEdits } from "@/components/conversation/side-panel"
import { DeviceTunnelManager, slugAgentId } from "@/lib/mesh/device-tunnel"
import { createMeshTerminalTransport } from "@/lib/terminal/mesh-transport"
import { TerminalSession } from "@/lib/terminal/session"
import type { Message, ProjectRecordView, SessionSummary } from "@/lib/types/v3"
import { buildProjectGroups, sortDeviceSessions } from "@/lib/workbench/tree"

describe("Phase 2 RPC error inspection & router refusal detection", () => {
  it("extracts reason/aapCode uniformly across MeshCallError and AapClientError", () => {
    const aapErr = new AapClientError("unauthenticated", "Please sign in", {
      details: {
        reason: "agent_auth_required",
        agent_message: "Run claude login",
        auth_methods: [{ id: "aa:program", name: "claude login", kind: "terminal" }],
      },
    })
    expect(inspectRpcError(aapErr)).toMatchObject({
      code: "unauthenticated",
      aapCode: "unauthenticated",
      reason: "agent_auth_required",
    })
    const needed = signInNeeded(aapErr)
    expect(needed).not.toBeNull()
    expect(needed?.message).toBe("Run claude login")
    expect(needed?.methods).toHaveLength(1)

    const meshErr = new MeshCallError("failed_precondition", "Already exists", {
      details: { reason: "agent_exists" },
    })
    expect(inspectRpcError(meshErr).reason).toBe("agent_exists")
  })

  it("distinguishes router refusals from application-level UnauthenticatedError", () => {
    const routerErr = new UnauthenticatedError("Router refused token", {
      details: { source: "router" },
    })
    const appErr = new UnauthenticatedError("Agent auth required", {
      details: { reason: "agent_auth_required", aap_code: "unauthenticated" },
    })
    expect(isRouterRefusal(routerErr)).toBe(true)
    expect(isRouterRefusal(appErr)).toBe(false)
  })

  it("slugAgentId strips leading non-alphanumerics and stays valid", () => {
    expect(slugAgentId("---My Agent: v2---")).toBe("my-agent-v2")
    expect(slugAgentId("...custom.bot")).toBe("custom.bot")
    expect(/^[a-z0-9]/.test(slugAgentId("!!!"))).toBe(true)
  })
})

describe("Phase 2 AAP v0.1 timeline adapter: interactions, slots, capabilities, commands & rewind", () => {
  const baseSnapshot: AapSnapshot = {
    epoch: "ep_1",
    has_more: false,
    load: { state: "ready" },
    session: {
      id: "ses_1",
      title: "Demo",
      agent: { id: "claude", title: "Claude" },
      cwd: "/repo",
      status: "waiting_interaction",
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:01:00Z",
      turn_count: 2,
      actions: [],
      selections: [
        {
          id: "mode",
          kind: "single",
          role: "mode",
          label: "Mode",
          value: "ask",
          disabled: true,
          disabled_reason: "Locked by policy",
          options: [{ value: "ask", label: "Ask" }],
        },
        {
          id: "tools",
          kind: "multi",
          role: "tools",
          label: "Tools",
          values: ["fs", "git"],
          options: [
            { value: "fs", label: "FS" },
            { value: "git", label: "Git" },
          ],
        },
      ],
      capabilities: {
        send: { supported: true, available: true },
        steer: { supported: true, available: true },
        queue: { supported: true, available: false },
        interrupt: { supported: true, available: true },
        rename: { supported: true, available: false },
        delete: { supported: true, available: true },
        fork: { supported: true, available: false },
        rewind: { supported: true, available: true },
        set_selections: { supported: true, available: true },
        run_command: { supported: true, available: true },
        input_image: { supported: true, available: false },
        input_audio: { supported: false, available: false },
        input_file: { supported: true, available: true },
      },
      commands: [
        {
          id: "git:commit",
          name: "git:commit",
          description: "Commit changes",
          execution: "turn",
          args: { mode: "optional" },
        },
      ],
    },
    turns: [
      {
        id: "t1",
        seq: 1,
        status: "completed",
        started_at: "2026-12-01T00:00:00Z",
        ended_at: "2026-12-01T00:00:10Z",
        checkpoint: { files_restorable: true },
        items: [
          { id: "u1", seq: 1, type: "user", parts: [{ type: "text", text: "First" }] },
          {
            id: "tool1",
            seq: 2,
            type: "tool",
            kind: "edit",
            title: "Edit file",
            status: "completed",
            ext: { "aa/resolved_by": "user:u_2" },
          },
        ],
      },
      {
        id: "t2",
        seq: 2,
        status: "running",
        started_at: "2026-12-01T00:00:20Z",
        items: [{ id: "u2", seq: 1, type: "user", parts: [{ type: "text", text: "Second" }] }],
      },
    ],
    queued: [],
    interactions: [
      {
        id: "int_form",
        role: "question",
        blocking: true,
        title: "Choose environment",
        summary: "Select target region",
        created_at: "2026-12-01T00:00:25Z",
        actions: [
          {
            id: "submit",
            kind: "form",
            label: "Confirm",
            fields: [
              {
                id: "env",
                label: "Environment",
                required: true,
                input: {
                  type: "single_select",
                  options: [{ value: "staging", label: "Staging" }],
                  allow_custom: true,
                },
              },
            ],
          },
        ],
      },
      {
        id: "int_non_blocking",
        role: "notice",
        blocking: false,
        title: "Heads up",
        created_at: "2026-12-01T00:00:26Z",
        actions: [{ id: "ok", kind: "button", label: "Dismiss" }],
      },
    ],
    slots: [
      {
        id: "slot_plan",
        kind: "document",
        role: "plan",
        title: "Implementation Plan",
        status: "ready",
        updated_at: "2026-12-01T00:00:30Z",
      },
    ],
  }

  it("maps rich interactions, answered attribution, slots, capabilities, disabled/multi selections, and commands", () => {
    const mappedSession = mapAapSession(baseSnapshot.session, { id: "dev_1", name: "Mac" })
    expect(mappedSession.capabilities?.rename.available).toBe(false)
    expect(mappedSession.capabilities?.fork.available).toBe(false)
    expect(mappedSession.commands?.[0]?.id).toBe("git:commit")
    expect(mappedSession.config[0]?.disabled).toBe(true)
    expect(mappedSession.config[1]?.kind).toBe("multi")
    expect(mappedSession.config[1]?.values).toEqual(["fs", "git"])

    const { control } = mapAapSnapshotToControl(baseSnapshot)
    expect(control.pending).toHaveLength(2)
    expect(control.pending[0]?.actions?.[0]?.kind).toBe("form")
    expect(control.pending[1]?.blocking).toBe(false)
    expect(control.answered?.[0]?.by).toBe("user:u_2")
    expect(control.slots?.[0]?.id).toBe("slot_plan")
  })

  it("fixes rewindSession off-by-one: rewinding before turn 2 keeps turn 1, before turn 1 keeps null", () => {
    const bridge = createAapSessionBridgeState()
    const uiEvents = reduceAapWatchEventToUiEvents(
      bridge,
      { type: "snapshot", snapshot: baseSnapshot },
      { id: "dev_1", name: "Mac" }
    )
    expect(uiEvents[0]?.type).toBe("snapshot")
    expect(resolveRewindAfterTurnId(bridge, "u1")).toBeNull()
    expect(resolveRewindAfterTurnId(bridge, "u2")).toBe("t1")
    expect(resolveRewindAfterTurnId(bridge, "t2")).toBe("t1")
  })
})

describe("Phase 2 Drive transfer & unified diff parsing", () => {
  it("passes presigned download_url and iv_base64url on encrypted >8MiB Drive transfers", async () => {
    const originalXhr = globalThis.XMLHttpRequest
    class FakeXHR {
      status = 200
      upload: { onprogress?: (e: { loaded: number }) => void } = {}
      onload?: () => void
      onerror?: () => void
      onabort?: () => void
      open() {}
      setRequestHeader() {}
      getAllResponseHeaders() {
        return "etag: \"abc\"\r\n"
      }
      getResponseHeader(name: string) {
        return name.toLowerCase() === "etag" ? "\"abc\"" : null
      }
      send() {
        this.upload.onprogress?.({ loaded: 16 })
        this.onload?.()
      }
      abort() {}
    }
    ;(globalThis as unknown as { XMLHttpRequest: unknown }).XMLHttpRequest = FakeXHR

    try {
      const fetchDriveFile = vi.fn(async (p) => ({
        path: `/tmp/${p.name}`,
        name: p.name,
        mime: p.mime ?? "application/octet-stream",
        size: 16,
      }))
      const ports: TransferPorts = {
        saveAttachment: vi.fn(),
        fetchDriveFile,
        createUpload: vi.fn(async () => ({
          file: { id: "file_1" } as never,
          upload: { method: "PUT" as const, url: "https://storage.example/put", headers: {}, expires_at: "2026-12-01T01:00:00Z" },
        })),
        completeUpload: vi.fn(async () => ({ id: "file_1" } as never)),
        createDownload: vi.fn(async () => ({
          file: { id: "file_1" } as never,
          download: { method: "GET" as const, url: "https://storage.example/get-signed", headers: {}, expires_at: "2026-12-01T01:00:00Z" },
        })),
      }
      const file = new File([new Uint8Array(16).fill(7)], "big.bin", { type: "application/octet-stream" })
      await transferAttachment(file, {
        route: { kind: "drive" },
        sessionId: "ses_1",
        encrypted: true,
        ports,
      })

      expect(fetchDriveFile).toHaveBeenCalledTimes(1)
      const callArg = fetchDriveFile.mock.calls[0]?.[0]
      expect(callArg?.download_url).toBe("https://storage.example/get-signed")
      expect(callArg?.file_key).toBeTruthy()
      expect(callArg?.iv_base64url).toBeTruthy()
    } finally {
      ;(globalThis as unknown as { XMLHttpRequest: unknown }).XMLHttpRequest = originalXhr
    }
  })

  it("parses unified diffs in SidePanel conversationEdits when old_text is omitted", () => {
    const unified = [
      "diff --git a/src/app.ts b/src/app.ts",
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -1,2 +1,2 @@",
      "-const a = 1",
      "+const a = 2",
      " export default a",
    ].join("\n")
    const messages: Message[] = [
      {
        id: "m1",
        seq: 1,
        done: true,
        role: "assistant",
        turn_id: "t1",
        created_at: "2026-12-01T00:00:00Z",
        parts: [
          {
            type: "tool",
            id: "tool_1",
            title: "Patch",
            kind: "edit",
            status: "completed",
            diffs: [{ path: "src/app.ts", new_text: unified }],
          },
        ],
      },
    ]
    const files = conversationEdits(messages)
    expect(files).toHaveLength(1)
    expect(files[0]?.path).toBe("src/app.ts")
    expect(files[0]?.additions).toBe(1)
    expect(files[0]?.deletions).toBe(1)
  })
})

describe("Phase 3 Spec §7 project hierarchy & manual/recent sorting", () => {
  const records: ProjectRecordView[] = [
    {
      id: "p1",
      cwd: "/work/alpha",
      name: "Alpha Core",
      pinned: false,
      sort_key: "b0",
      archived: false,
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T01:00:00Z",
    },
    {
      id: "p2",
      cwd: "/work/beta",
      name: "Beta Lab",
      pinned: true,
      sort_key: "c0",
      archived: false,
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:30:00Z",
    },
    {
      id: "p3",
      cwd: "/work/gamma",
      name: "Gamma Empty",
      pinned: false,
      sort_key: "a0",
      archived: false,
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:10:00Z",
    },
    {
      id: "p_arch",
      cwd: "/work/old",
      name: "Archived",
      pinned: false,
      sort_key: "z0",
      archived: true,
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:01:00Z",
    },
  ]

  const sessions: SessionSummary[] = [
    {
      id: "s1",
      title: "Older manually first",
      agent: "codex",
      device_id: "dev_1",
      cwd: "/work/alpha",
      state: "idle",
      unread: false,
      pinned: false,
      sort_key: "a0",
      updated_at: "2026-12-01T02:00:00Z",
    },
    {
      id: "s2",
      title: "Newer manually second",
      agent: "claude",
      device_id: "dev_1",
      cwd: "/work/alpha",
      state: "idle",
      unread: true,
      pinned: false,
      sort_key: "b0",
      updated_at: "2026-12-01T03:00:00Z",
    },
  ]

  it("merges persistent projects (including empty folders), excludes archived, and respects recent vs manual order", () => {
    const recentGroups = buildProjectGroups("dev_1", sessions, records, "recent")
    // Pinned Beta Lab first, then Alpha Core (updated 03:00 via session), then empty Gamma Empty (00:10)
    expect(recentGroups.map((g) => g.name)).toEqual(["Beta Lab", "Alpha Core", "Gamma Empty"])
    expect(recentGroups[1]?.sessions.map((s) => s.id)).toEqual(["s2", "s1"])

    const manualGroups = buildProjectGroups("dev_1", sessions, records, "manual")
    // Pinned Beta Lab first, then sort_key a0 (Gamma Empty) before b0 (Alpha Core)
    expect(manualGroups.map((g) => g.name)).toEqual(["Beta Lab", "Gamma Empty", "Alpha Core"])
    // Inside Alpha Core, sort_key a0 (s1) before b0 (s2)
    expect(manualGroups[2]?.sessions.map((s) => s.id)).toEqual(["s1", "s2"])
  })

  it("keeps pinned sessions above unpinned in both sort modes", () => {
    const withPin: SessionSummary[] = [
      { ...sessions[0]!, pinned: false },
      { ...sessions[1]!, pinned: true },
    ]
    expect(sortDeviceSessions(withPin, "manual").map((s) => s.id)).toEqual(["s2", "s1"])
  })

  it("groups Windows sessions under one project across drive case and separator spellings", () => {
    const cwd = "D:\\anywhere-labs"
    const groups = buildProjectGroups("dev_1", [
      { ...sessions[0], cwd },
      { ...sessions[1], cwd: "d:/anywhere-labs/" },
      { ...sessions[0], id: "s3", cwd: "d:\\anywhere-labs\\.claude\\worktrees\\topic" },
    ], [{ ...records[0], cwd, name: "Anywhere Labs", pinned: true }])
    expect(groups).toHaveLength(1)
    expect(groups[0]).toMatchObject({ cwd, id: "p1", name: "Anywhere Labs", pinned: true })
    expect(groups[0].sessions.map((s) => s.id).sort()).toEqual(["s1", "s2", "s3"])
  })
})

describe("DeviceTunnelManager.attachTerminal UTF-8 <-> base64 transcoding", () => {
  it("transcodes Connector UTF-8 ANSI prompt frames and typed input without reconnects", async () => {
    const sentToConnector: unknown[] = []
    let releaseWait: (() => void) | null = null
    const outboundQueue = [
      {
        type: "snapshot",
        seq: 1,
        data: "\x1b[1m~ %\x1b[0m 你好",
        cols: 80,
        rows: 24,
        cursor: { x: 8, y: 0 },
        alt_screen: false,
        modes: {
          mouse_tracking: "none",
          bracketed_paste: false,
          application_cursor_keys: false,
        },
      },
      {
        type: "control",
        generation: 1,
        controller_id: "principal:web_client",
        controller_label: "Chrome · macOS",
        controller_connected: true,
        you: true,
        cols: 80,
        rows: 24,
      },
      {
        type: "output",
        seq: 2,
        data: "\r\nAA_LIVE_TERM_OK\r\n",
      },
    ]

    let idx = 0
    const fakeDuplex = {
      trailers: {},
      send: async (item: unknown) => {
        sentToConnector.push(item)
      },
      closeSend: async () => undefined,
      cancel: async () => {
        releaseWait?.()
      },
      next: async () => {
        if (idx < outboundQueue.length) {
          return { done: false as const, value: outboundQueue[idx++] }
        }
        await new Promise<void>((resolve) => {
          releaseWait = resolve
        })
        return { done: true as const, value: undefined }
      },
      return: async () => {
        releaseWait?.()
        return { done: true as const, value: undefined }
      },
      [Symbol.asyncIterator]() {
        return fakeDuplex
      },
    }

    const fakeMesh = {
      duplex: () => fakeDuplex,
      close: async () => undefined,
    }
    const manager = new DeviceTunnelManager("acct_test", null)
    ;(manager as unknown as { pool: Map<string, unknown> }).pool.set("dev_term_1", {
      deviceId: "dev_term_1",
      mode: "normal",
      tunnelId: "tun_term_1",
      expiresAtMs: Date.now() + 3600_000,
      mesh: fakeMesh,
    })

    const decodedChunks: string[] = []
    const utf8 = new TextDecoder()
    const transport = createMeshTerminalTransport(manager, {
      id: "dev_term_1",
      mode_hint: "normal",
      presence: "online",
    })
    const session = new TerminalSession({
      terminalId: "term_1",
      transport,
      initialMode: "control",
      renderer: {
        reset(data) {
          decodedChunks.push(utf8.decode(data))
        },
        write(data) {
          decodedChunks.push(utf8.decode(data))
        },
        resize() {},
      },
    })

    session.start()
    await new Promise((r) => setTimeout(r, 20))

    expect(session.getState().status).toBe("live")
    expect(session.getState().attempt).toBe(0)
    expect(session.getState().you).toBe(true)
    expect(decodedChunks.join("")).toBe("\x1b[1m~ %\x1b[0m 你好\r\nAA_LIVE_TERM_OK\r\n")

    expect(session.input("echo ok\r", { intent: "type" })).toBe("sent")
    await new Promise((r) => setTimeout(r, 10))
    expect(sentToConnector).toContainEqual({
      type: "input",
      data: "echo ok\r",
      generation: 1,
    })

    session.dispose()
  })

  it("forwards args in createTerminal and wires cancelSignIn to aa.v3.Agents/cancel_sign_in", async () => {
    const calls: Array<{ service: string; method: string; req: unknown }> = []
    const fakeMesh = {
      unary: async (service: string, method: string, req: unknown) => {
        calls.push({ service, method, req })
        if (service === "aa.v3.Terminals" && method === "create") {
          return {
            id: "term_login_1",
            title: "Sign in: codex login",
            cwd: "/tmp",
            shell: "codex",
            cols: 80,
            rows: 24,
            owner: "user",
            mode: "pty",
            running: true,
            created_at: "2026-12-04T00:00:00Z",
            controller_id: null,
            controller_label: null,
            controller_connected: false,
            viewers: 0,
            generation: 0,
            exit_code: null,
            signal: null,
            exited_at: null,
            pid: 1234,
          }
        }
        if (service === "aa.v3.Agents" && method === "cancel_sign_in") {
          return { agent_id: "codex", cancelled: true }
        }
        throw new Error(`Unexpected RPC ${service}/${method}`)
      },
      close: async () => undefined,
    }
    const manager = new DeviceTunnelManager("acct_test", null)
    ;(manager as unknown as { pool: Map<string, unknown> }).pool.set("dev_1", {
      deviceId: "dev_1",
      mode: "normal",
      tunnelId: "tun_1",
      expiresAtMs: Date.now() + 3600_000,
      mesh: fakeMesh,
    })

    const dev = { id: "dev_1", mode_hint: "normal" as const, presence: "online" as const }
    const term = await manager.createTerminal(dev, { shell: "codex", args: ["login", "--device-auth"] })
    expect(term.id).toBe("term_login_1")
    expect(calls[0]).toEqual({
      service: "aa.v3.Terminals",
      method: "create",
      req: { shell: "codex", args: ["login", "--device-auth"], owner: "user" },
    })

    const cancel = await manager.cancelSignIn(dev, "codex")
    expect(cancel).toEqual({ agent_id: "codex", cancelled: true })
    expect(calls[1]).toEqual({
      service: "aa.v3.Agents",
      method: "cancel_sign_in",
      req: { agent_id: "codex" },
    })
  })
})
