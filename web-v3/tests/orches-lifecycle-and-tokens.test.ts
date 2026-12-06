import { afterEach, describe, expect, it, vi } from "vitest"

import {
  buildOrchesTimelineState,
  classifyAndSanitizeTurn,
  extractAssistantSummary,
  hasMeaningfulTurnOutput,
  readConversationConnections,
  removeConversationConnection,
  upsertConversationConnection,
} from "@/lib/assistant/timeline-adapter"
import {
  completeTokensCallback,
  fetchTokensModels,
  startTokensConnect,
  TokensAuthError,
} from "@/lib/assistant/tokens"

describe("Orches timeline adapter & turn sanitization", () => {
  it("maps user, thinking, tool calls with results, and text into standard TimelineState", () => {
    const messages = [
      { role: "system", content: "ignored system prompt" },
      { role: "user", content: [{ type: "text", text: "Check my workspace" }], timestamp: 1_700_000_000_000 },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Let me inspect /workspace." },
          { type: "toolCall", id: "call-1", name: "vfs_ls", arguments: { prefix: "/workspace" } },
        ],
        stopReason: "toolUse",
        timestamp: 1_700_000_001_000,
      },
      {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "vfs_ls",
        content: [{ type: "text", text: "/workspace/notes.md (42 B)" }],
        isError: false,
        timestamp: 1_700_000_002_000,
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "You have `notes.md` in `/workspace`." }],
        stopReason: "stop",
        timestamp: 1_700_000_003_000,
      },
    ]

    const state = buildOrchesTimelineState({ messages })
    expect(state.control?.state).toBe("idle")
    expect(state.messages).toHaveLength(4)
    expect(state.messages[0]?.role).toBe("user")

    const think = state.messages[1]
    expect(think?.role === "assistant" && think.parts[0]).toEqual({
      type: "thinking",
      text: "Let me inspect /workspace.",
    })

    const tool = state.messages[2]
    expect(tool?.role === "assistant" && tool.parts[0]).toMatchObject({
      type: "tool",
      id: "call-1",
      title: "vfs_ls",
      kind: "read",
      status: "completed",
      input: { prefix: "/workspace" },
      output: "/workspace/notes.md (42 B)",
    })

    const reply = state.messages[3]
    expect(reply?.role === "assistant" && reply.parts[0]).toEqual({
      type: "text",
      text: "You have `notes.md` in `/workspace`.",
    })
  })

  it("surfaces empty stopReason=error assistant messages as control.error with zero blank bubbles", () => {
    const messages = [
      { role: "user", content: [{ type: "text", text: "Hello" }], timestamp: 1000 },
      {
        role: "assistant",
        content: [],
        stopReason: "error",
        errorMessage: "401 Unauthorized: invalid API key",
        timestamp: 2000,
      },
    ]

    const state = buildOrchesTimelineState({ messages })
    expect(state.messages).toHaveLength(1)
    expect(state.messages[0]?.role).toBe("user")
    expect(state.control?.state).toBe("error")
    expect(state.control?.error).toBe("401 Unauthorized: invalid API key")
  })

  it("maps pendingConfirm into control.pending matched to the tool call for ApprovalDock", () => {
    const state = buildOrchesTimelineState({
      messages: [{ role: "user", content: [{ type: "text", text: "Create a file" }], timestamp: 1000 }],
      run: {
        running: true,
        liveMessages: [
          { role: "user", content: [{ type: "text", text: "Create a file" }], timestamp: 1000 },
          {
            role: "assistant",
            content: [
              {
                type: "toolCall",
                id: "tc-write-1",
                name: "vfs_write",
                arguments: { path: "/workspace/a.txt", content: "hi" },
              },
            ],
            timestamp: 1500,
          },
        ],
        pendingConfirm: {
          id: "tc-write-1",
          name: "vfs_write",
          args: { path: "/workspace/a.txt", content: "hi" },
        },
      },
      labels: { allow: "允许", deny: "拒绝" },
    })

    expect(state.control?.state).toBe("running")
    expect(state.control?.pending).toHaveLength(1)
    expect(state.control?.pending[0]).toMatchObject({
      request_id: "tc-write-1",
      tool_call_id: "tc-write-1",
      message_id: "tc-tc-write-1",
      title: "vfs_write",
      blocking: true,
    })
    const toolMsg = state.messages.find(
      (m) => m.role === "assistant" && m.parts[0].type === "tool" && m.parts[0].id === "tc-write-1"
    )
    expect(toolMsg?.role === "assistant" && toolMsg.parts[0].type === "tool" && toolMsg.parts[0].status).toBe("pending")
  })

  it("classifies failed zero-output turns cleanly and strips system & empty error shells", () => {
    const raw = [
      { role: "system", content: "You are Orches" },
      { role: "user", content: [{ type: "text", text: "Hi" }], timestamp: 1 },
      { role: "assistant", content: [], stopReason: "error", errorMessage: "Network timeout", timestamp: 2 },
    ]
    const outcome = classifyAndSanitizeTurn(raw, 0, "Network timeout", false)
    expect(outcome.status).toBe("error")
    expect(outcome.hasOutput).toBe(false)
    expect(outcome.errorMessage).toBe("Network timeout")
    expect(outcome.persistedMessages).toHaveLength(1)
    expect(outcome.persistedMessages[0]?.role).toBe("user")
  })

  it("preserves partial output on aborted turns and extracts assistant summary for auto-title", () => {
    const raw = [
      { role: "user", content: [{ type: "text", text: "Write a plan" }], timestamp: 1 },
      {
        role: "assistant",
        content: [{ type: "text", text: "Step 1: Audit current APIs." }],
        stopReason: "aborted",
        timestamp: 2,
      },
    ]
    expect(hasMeaningfulTurnOutput(raw, 0)).toBe(true)
    const outcome = classifyAndSanitizeTurn(raw, 0, null, true)
    expect(outcome.status).toBe("aborted")
    expect(outcome.hasOutput).toBe(true)
    expect(outcome.persistedMessages).toHaveLength(2)
    expect(extractAssistantSummary(outcome.persistedMessages, 0)).toBe("Step 1: Audit current APIs.")

    const timeline = buildOrchesTimelineState({ messages: outcome.persistedMessages })
    const last = timeline.messages[1]
    expect(last?.role === "assistant" && last.interrupted).toBe(true)
  })

  it("hides internal set_conversation_title tool calls from the visible timeline", () => {
    const messages = [
      { role: "user", content: [{ type: "text", text: "Plan the release" }], timestamp: 1000 },
      {
        role: "assistant",
        content: [
          { type: "toolCall", id: "tc-title", name: "set_conversation_title", arguments: { title: "Release Plan" } },
          { type: "text", text: "Here is the release plan." },
        ],
        stopReason: "stop",
        timestamp: 2000,
      },
      {
        role: "toolResult",
        toolCallId: "tc-title",
        toolName: "set_conversation_title",
        content: [{ type: "text", text: "Title set to: Release Plan" }],
        isError: false,
        timestamp: 2001,
      },
    ]

    const state = buildOrchesTimelineState({ messages })
    expect(state.messages).toHaveLength(2)
    expect(state.messages[0]?.role).toBe("user")
    expect(state.messages[1]?.role === "assistant" && state.messages[1].parts[0]).toEqual({
      type: "text",
      text: "Here is the release plan.",
    })
  })

  it("manages device-session connections idempotently in conversation settings", () => {
    const s1 = upsertConversationConnection(null, {
      device_id: "dev_1",
      session_id: "ses_a",
      title: "Fix build",
      created_by: "auto",
      connected_at: 100,
    })
    const s2 = upsertConversationConnection(s1, {
      device_id: "dev_1",
      session_id: "ses_a",
      title: "Fix build v2",
      created_by: "manual",
      connected_at: 200,
    })
    expect(readConversationConnections(s2)).toEqual([
      { device_id: "dev_1", session_id: "ses_a", title: "Fix build v2", created_by: "auto", connected_at: 100 },
    ])
    const s3 = removeConversationConnection(s2, "dev_1", "ses_a")
    expect(readConversationConnections(s3)).toEqual([])
  })
})

function createMemoryStorage(): Storage {
  const map = new Map<string, string>()
  return {
    get length() {
      return map.size
    },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => [...map.keys()][i] ?? null,
    removeItem: (k: string) => {
      map.delete(k)
    },
    setItem: (k: string, v: string) => {
      map.set(k, String(v))
    },
  }
}

describe("Tokens Anywhere hardened PKCE & auth error flow", () => {
  const originalFetch = globalThis.fetch
  const originalWindow = (globalThis as { window?: unknown }).window

  afterEach(() => {
    globalThis.fetch = originalFetch
    if (originalWindow === undefined) delete (globalThis as { window?: unknown }).window
    else (globalThis as { window?: unknown }).window = originalWindow
    vi.restoreAllMocks()
  })

  function installWindow() {
    const localStorage = createMemoryStorage()
    const sessionStorage = createMemoryStorage()
    ;(globalThis as { window?: unknown }).window = {
      location: { origin: "https://aa.example.com", assign: vi.fn() },
      localStorage,
      sessionStorage,
    }
    return { localStorage, sessionStorage }
  }

  it("stores PKCE state in localStorage and defaults returnTo to /orches?settings=orches", async () => {
    const { localStorage } = installWindow()
    const url = await startTokensConnect({
      tokensUrl: "https://tokens.example.com/",
      clientId: "aa-client",
    })
    expect(url).toContain("https://tokens.example.com/oauth/authorize/?")
    expect(url).toContain("code_challenge_method=S256")
    const stored = JSON.parse(localStorage.getItem("aa.v3.tokens.pending") ?? "null")
    expect(stored).toMatchObject({
      tokensUrl: "https://tokens.example.com",
      clientId: "aa-client",
      returnTo: "/orches?settings=orches",
    })
    expect(typeof stored.createdAt).toBe("number")
  })

  it("rejects expired PKCE state cleanly", async () => {
    const { localStorage } = installWindow()
    localStorage.setItem(
      "aa.v3.tokens.pending",
      JSON.stringify({
        tokensUrl: "https://tokens.example.com",
        clientId: "aa-client",
        verifier: "v",
        state: "st-1",
        redirectUri: "https://aa.example.com/oauth/tokens/callback",
        returnTo: "/orches",
        createdAt: Date.now() - 20 * 60 * 1000,
      })
    )
    await expect(
      completeTokensCallback({
        code: "c1",
        state: "st-1",
        serverUrl: "https://aa.example.com",
        userAccessToken: "tok",
      })
    ).rejects.toThrow(/expired/i)
  })

  it("throws TokensAuthError on HTTP 401 when listing models", async () => {
    installWindow()
    globalThis.fetch = vi.fn(async () => new Response("Unauthorized", { status: 401 })) as unknown as typeof fetch
    await expect(fetchTokensModels("https://tokens.example.com", "sk-bad")).rejects.toBeInstanceOf(TokensAuthError)
  })
})
