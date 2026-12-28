import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import { ThreadEnvContext, type ThreadEnv } from "@/components/conversation/env"
import { MentionPill, UserMessageContent } from "@/components/conversation/mention-pill"
import { QueueRows } from "@/components/conversation/queue-rows"
import { Thread, type ThreadItem } from "@/components/conversation/thread"
import { titleFromMessage } from "@/lib/workbench/title"
import { parseGroupPrompt } from "@/lib/workbench/group-prompt"
import type { TimelineState } from "@/lib/timeline/store"
import {
  compileComposerPrompt,
  type ComposerMention,
  type ComposerSegment,
} from "@/lib/workbench/composer-mentions"

const PlainItem: ThreadItem = ({ id, children }) => <div data-item={id}>{children}</div>

const SESSION_MENTION: ComposerMention = {
  kind: "session",
  key: "session:mac:antigravity:abc-123",
  label: "aa 全站",
  deviceId: "mac",
  deviceName: "MacBook Pro",
  deviceColor: "blue",
  sessionId: "antigravity:abc-123",
  agent: "antigravity",
  agentName: "Antigravity",
  cwd: "/Users/me/Agents-Anywhere",
}

const FILE_MENTION: ComposerMention = {
  kind: "file",
  key: "file:mac:/Users/me/Agents-Anywhere/web-v3/thread.tsx",
  label: "thread.tsx",
  deviceId: "mac",
  deviceName: "MacBook Pro",
  path: "/Users/me/Agents-Anywhere/web-v3/thread.tsx",
}

const PROJECT_MENTION: ComposerMention = {
  kind: "project",
  key: "project:win:C:\\code\\app",
  label: "win-app",
  deviceId: "win",
  deviceName: "Windows Box",
  deviceColor: "emerald",
  cwd: "C:\\code\\app",
}

const ENCRYPTED_DEVICE_MENTION: ComposerMention = {
  kind: "device",
  key: "device:secret-mac",
  label: "Secret Mac",
  deviceId: "secret-mac",
  deviceName: "Secret Mac",
  deviceEncrypted: true,
  presence: "online",
}

function renderThreadMarkup(messages: TimelineState["messages"], overrides: Partial<ThreadEnv> = {}): string {
  const env: ThreadEnv = {
    me: "Me",
    mentionOrigin: { deviceId: "mac", deviceName: "MacBook Pro" },
    approvals: "inline",
    reduceMotion: true,
    imageSrc: () => "",
    answer: () => {},
    open: () => {},
    copy: () => {},
    canOpenMention: (m) => m.kind === "session" || (m.kind === "file" && m.deviceId === "mac"),
    openMention: () => {},
    ...overrides,
  }
  const state: TimelineState = {
    session: null,
    messages,
    outgoing: [],
    control: { state: "idle", steer: "none", pending: [], answered: [], queued: [] },
    requests: {},
    has_more: false,
    loadingOlder: false,
    epoch: 0,
    initialMessageIds: new Set(messages.map((m) => m.id)),
  }
  return renderToStaticMarkup(
    <ThreadEnvContext.Provider value={env}>
      <Thread state={state} Item={PlainItem} />
    </ThreadEnvContext.Provider>
  )
}

describe("Sent & queued user message mention pills", () => {
  it("renders inline mention pills inside UserTurn, hides <aa-refs>, and differentiates clickable vs static pills", () => {
    const segments: ComposerSegment[] = [
      { type: "text", text: "请参考 " },
      { type: "mention", mention: SESSION_MENTION },
      { type: "text", text: " 修改 " },
      { type: "mention", mention: FILE_MENTION },
      { type: "text", text: " 并对照 " },
      { type: "mention", mention: PROJECT_MENTION },
    ]
    const compiled = compileComposerPrompt(segments, { currentDeviceId: "mac", locale: "zh-CN" })

    const html = renderThreadMarkup([
      {
        id: "u1",
        seq: 1,
        role: "user",
        parts: [{ type: "text", text: compiled }],
        done: true,
        created_at: "2026-12-15T08:00:00Z",
      },
    ])

    // All 3 mentions rendered as composer-matched sent pills
    const pillMatches = html.match(/data-slot="sent-mention-pill"/g) ?? []
    expect(pillMatches.length).toBe(3)
    expect(html).toContain('<button type="button" data-slot="sent-mention-pill" data-mention-kind="session"')
    expect(html).toContain('<button type="button" data-slot="sent-mention-pill" data-mention-kind="file"')
    expect(html).toContain('<span data-slot="sent-mention-pill" data-mention-kind="project"')
    expect(html).toContain("aa 全站")
    expect(html).toContain("thread.tsx")
    expect(html).toContain("win-app")

    // Raw <aa-refs> and orches guidance must NEVER leak into the rendered user bubble
    expect(html).not.toContain("&lt;aa-refs&gt;")
    expect(html).not.toContain("<aa-refs>")
    expect(html).not.toContain("orches sessions read")

    // Short message with mentions must NOT falsely fold despite long compiled wire length
    expect(html).toContain('data-user-text-collapsed="false"')
  })

  it("uses the thread origin for direct user content without a pre-parsed prompt", () => {
    const text = compileComposerPrompt([{ type: "mention", mention: FILE_MENTION }], { currentDeviceId: "mac" })
    const env = { mentionOrigin: { deviceId: "mac", deviceName: "Studio" } } as ThreadEnv
    const html = renderToStaticMarkup(
      <ThreadEnvContext.Provider value={env}><UserMessageContent text={text} /></ThreadEnvContext.Provider>
    )
    expect(html).toContain(FILE_MENTION.key)
    expect(html).toContain("thread.tsx · Studio")
  })

  it("leaves legacy reference messages completely untouched (no legacy parsing)", () => {
    const legacy =
      "请参考「aa 全站」(`session:antigravity:abc-123`, Antigravity @ MacBook Pro)\n\n---\n引用资源（可通过 `orches` CLI 读取或协同）：\n- 会话「aa 全站」"
    const html = renderThreadMarkup([
      {
        id: "u-legacy",
        seq: 1,
        role: "user",
        parts: [{ type: "text", text: legacy }],
        done: true,
        created_at: "2026-12-15T08:00:00Z",
      },
    ])
    expect(html).not.toContain('data-slot="sent-mention-pill"')
    expect(html).toContain("引用资源")
  })

  it("renders encrypted device pill icon and compact QueueRows pills cleanly", () => {
    const encryptedHtml = renderToStaticMarkup(<MentionPill mention={ENCRYPTED_DEVICE_MENTION} />)
    expect(encryptedHtml).toContain('data-mention-kind="device"')
    expect(encryptedHtml).toContain("Secret Mac")
    expect(encryptedHtml).toContain("<svg")

    const compiled = compileComposerPrompt(
      [
        { type: "text", text: "接着改 " },
        { type: "mention", mention: FILE_MENTION },
      ],
      { currentDeviceId: "mac", locale: "zh-CN" }
    )
    const queueHtml = renderToStaticMarkup(
      <QueueRows
        queued={[{ client_msg_id: "q1", author: "Me", content: compiled }]}
        canSteer={true}
        onSteer={() => {}}
        onEdit={() => {}}
        onRemove={() => {}}
      />
    )
    expect(queueHtml).toContain('data-slot="sent-mention-pill"')
    expect(queueHtml).toContain("thread.tsx")
    expect(queueHtml).not.toContain("orches files read")

    const plainHtml = renderToStaticMarkup(<UserMessageContent text="plain hello" />)
    expect(plainHtml).toBe("plain hello")
  })
})

describe("group delivery in a private thread", () => {
  it("folds only the group envelope, keeping the complete original as text", () => {
    const raw = '<aa-group room="rm_1" title="R&amp;D" as="@alice" role="leader_cc" delivery="dlv_1" seq="15" unread="3" after-seq="12" external="true">\n' +
      "<script>hello</script>\n".repeat(24) + "</aa-group>"
    const html = renderThreadMarkup([{
      id: "group", role: "user", seq: 1, parts: [{ type: "text", text: raw }], done: true, created_at: "",
    }])
    expect(titleFromMessage(raw)).toBe("R&D")
    expect(html).toContain('<details data-slot="group-prompt"')
    expect(html).not.toContain("<details open")
    expect(html).toContain("来自群聊 · R&amp;D")
    expect(html).toContain("组长抄送")
    expect(html).toContain("3 条未读")
    expect(html).toContain("&lt;script&gt;hello&lt;/script&gt;")
    expect(html).toContain("&lt;/aa-group&gt;")
    expect(html).toContain('data-user-text-collapsed="false"')
  })

  it.each(["primary", "leader_cc", "nudge"])("accepts %s without optional fields", (role) => {
    expect(parseGroupPrompt('<aa-group role="' + role + '" as="@bob" room="rm_1">Hi</aa-group>'))
      .toMatchObject({ title: "rm_1", role })
  })

  it.each(['', 'role="other"', 'role="primary" seq="oops"', 'role="primary" role="nudge"', 'role="primary" broken'])(
    "leaves invalid group markup intact (%s)", (attrs) => {
      const text = '<aa-group room="rm_1" as="@a" ' + attrs + '>test</aa-group>'
      expect(parseGroupPrompt(text)).toBeNull()
      expect(renderToStaticMarkup(<UserMessageContent text={text} />)).toContain("&lt;aa-group")
    }
  )
})
