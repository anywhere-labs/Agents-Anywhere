import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

import { ThreadEnvContext, type ThreadEnv } from "@/components/conversation/env"
import { estimateUserBubbleSingleLine, Thread, type ThreadItem } from "@/components/conversation/thread"
import type { TimelineState } from "@/lib/timeline/store"
import type { AssistantMessage, Session, UserMessage } from "@/lib/types/v3"
import { isOtherUserMessage, resolveMessageAuthorLabel } from "@/lib/workbench/authors"
import { messages } from "@/lib/i18n"

const PlainItem: ThreadItem = ({ id, children }) => <div data-item-id={id}>{children}</div>

const SESSION: Session = {
  id: "s-bubble-1",
  agent: "claude",
  title: "Bubble & Collaborator Test",
  device: { id: "dev_1", name: "Mac Studio" },
  cwd: "/workspace/demo",
  created_at: "2026-12-17T00:00:00Z",
  updated_at: "2026-12-17T00:00:00Z",
  message_count: 7,
  config: [],
}

function makeUser(overrides: Partial<UserMessage> & { id: string; text: string }): UserMessage {
  return {
    id: overrides.id,
    seq: overrides.seq ?? 1,
    role: "user",
    done: true,
    parts: [{ type: "text", text: overrides.text }],
    created_at: overrides.created_at ?? "2026-12-17T00:00:00Z",
    author: overrides.author,
    author_platform: overrides.author_platform,
    author_user_id: overrides.author_user_id,
    author_name: overrides.author_name,
    steered: overrides.steered,
    rewindable: overrides.rewindable,
    files_restorable: overrides.files_restorable,
  }
}

function makeAssistant(id: string, seq: number, text: string): AssistantMessage {
  return {
    id,
    seq,
    role: "assistant",
    turn_id: `turn_${seq}`,
    parts: [{ type: "text", text }],
    created_at: "2026-12-17T00:00:00Z",
    done: true,
  }
}

function makeEnv(myUserId: string, isShared = false, sharedOwnerName?: string): ThreadEnv {
  const t = (key: keyof (typeof messages)["zh-CN"]) => messages["zh-CN"][key]
  return {
    me: "Alex Chen",
    whoIs: (author, authorPlatform, authorUserId, authorName) =>
      resolveMessageAuthorLabel({
        author,
        authorPlatform,
        authorUserId,
        authorName,
        currentPlatform: "web",
        myUserId,
        isSharedDevice: isShared,
        sharedOwnerName,
        t,
      }),
    isOtherUser: (author, authorUserId) =>
      isOtherUserMessage({
        author,
        authorUserId,
        myUserId,
        isSharedDevice: isShared,
      }),
    approvals: "inline",
    reduceMotion: true,
    imageSrc: () => "",
    answer: () => {},
    open: () => {},
    copy: () => {},
  }
}

describe("User message bubble pill geometry & collaborator left alignment", () => {
  it("classifies collaborator vs own cross-platform messages accurately", () => {
    // Collaborator on shared session (different userId, even on same platform) -> other user (left)
    expect(
      isOtherUserMessage({
        author: "principal:share:sh1:user:u_maya",
        authorUserId: "u_maya",
        myUserId: "u_alex",
      })
    ).toBe(true)

    // Own message from another device/platform (iOS / Desktop / CLI / MCP) -> NOT other user (stays right)
    expect(
      isOtherUserMessage({
        author: "principal:user:u_alex",
        authorUserId: "u_alex",
        myUserId: "u_alex",
      })
    ).toBe(false)

    // Legacy share principal without explicit authorUserId -> still detected as collaborator
    expect(
      isOtherUserMessage({
        author: "principal:share:sh1:user:u_maya",
        myUserId: "u_alex",
      })
    ).toBe(true)

    // Own legacy principal without explicit authorUserId -> stays right
    expect(
      isOtherUserMessage({
        author: "principal:user:u_alex",
        myUserId: "u_alex",
      })
    ).toBe(false)

    // Collaborator viewing a shared device: legacy host-local message ("local_admin", "Local Admin", or untagged CLI/IDE) -> left
    expect(
      isOtherUserMessage({
        author: "local_admin",
        myUserId: "u_maya",
        isSharedDevice: true,
      })
    ).toBe(true)
    expect(
      isOtherUserMessage({
        author: "Local Admin",
        myUserId: "u_maya",
        isSharedDevice: true,
      })
    ).toBe(true)
    expect(
      isOtherUserMessage({
        author: undefined,
        authorUserId: undefined,
        myUserId: "u_maya",
        isSharedDevice: true,
      })
    ).toBe(true)
    // Collaborator's own message on a shared device (with matching authorUserId or slash-delimited share principal) -> stays right
    expect(
      isOtherUserMessage({
        author: "principal:share:sh1:user:u_maya",
        authorUserId: "u_maya",
        myUserId: "u_maya",
        isSharedDevice: true,
      })
    ).toBe(false)
    expect(
      isOtherUserMessage({
        author: "share:sh1/user:u_maya/client:cli_1",
        myUserId: "u_maya",
        isSharedDevice: true,
      })
    ).toBe(false)
    expect(
      isOtherUserMessage({
        author: "principal:share:sh1/user:u_maya/client:cli_1",
        myUserId: "u_maya",
        isSharedDevice: true,
      })
    ).toBe(false)
    // Another collaborator's slash-delimited share principal -> left, and NEVER attributed to sharedOwnerName
    expect(
      isOtherUserMessage({
        author: "share:sh1/user:u_bob/client:cli_2",
        myUserId: "u_maya",
        isSharedDevice: true,
      })
    ).toBe(true)
    const t = (key: keyof (typeof messages)["zh-CN"]) => messages["zh-CN"][key]
    expect(
      resolveMessageAuthorLabel({
        author: "share:sh1/user:u_bob/client:cli_2",
        authorUserId: "u_bob",
        currentPlatform: "web",
        myUserId: "u_maya",
        isSharedDevice: true,
        sharedOwnerName: "Alex Chen",
        t,
      })
    ).toBe(t("conv.authorCollaborator"))
    // E2EE collaborator with distinct userId and no display name -> never misattributed to shared owner
    expect(
      resolveMessageAuthorLabel({
        author: "e2e:peer_pub_key_123",
        authorUserId: "u_bob",
        currentPlatform: "web",
        myUserId: "u_maya",
        isSharedDevice: true,
        sharedOwnerName: "Alex Chen",
        t,
      })
    ).toBe(t("conv.authorCollaborator"))
    // Explicit other authorUserId with blank/missing author & authorName -> collaborator fallback, NEVER sharedOwnerName
    expect(
      resolveMessageAuthorLabel({
        author: "",
        authorUserId: "u_bob",
        currentPlatform: "web",
        myUserId: "u_maya",
        isSharedDevice: true,
        sharedOwnerName: "Alex Chen",
        t,
      })
    ).toBe(t("conv.authorCollaborator"))
    expect(
      resolveMessageAuthorLabel({
        author: undefined,
        authorUserId: "u_bob",
        currentPlatform: "web",
        myUserId: "u_maya",
        isSharedDevice: true,
        sharedOwnerName: "Alex Chen",
        t,
      })
    ).toBe(t("conv.authorCollaborator"))
    // Shared-device host-local approval without owner_display_name MUST return a non-null label so Answered never prints "你"
    expect(
      resolveMessageAuthorLabel({
        author: "Local Admin",
        currentPlatform: "desktop",
        myUserId: "u_maya",
        isSharedDevice: true,
        sharedOwnerName: null,
        t,
      })
    ).toBe(t("conv.authorLocal"))
    // Shared-device owner plain principal without owner_display_name also falls back to host-local (consistent with Local Admin)
    expect(
      resolveMessageAuthorLabel({
        author: "user:u_alex/client:cli_abc",
        authorUserId: "u_alex",
        currentPlatform: "web",
        myUserId: "u_maya",
        isSharedDevice: true,
        sharedOwnerName: null,
        t,
      })
    ).toBe(t("conv.authorLocal"))
    expect(
      resolveMessageAuthorLabel({
        author: "principal:user:u_alex",
        authorUserId: "u_alex",
        currentPlatform: "web",
        myUserId: "u_maya",
        isSharedDevice: true,
        sharedOwnerName: null,
        t,
      })
    ).toBe(t("conv.authorLocal"))

    // MobileEmbedProviders must forward is_shared & shared_owner_name from chrome.route to EmbedChatView
    const providersSrc = readFileSync(path.join(webRoot, "components/mobile-embed/mobile-embed-providers.tsx"), "utf8")
    expect(providersSrc).toContain("is_shared:")
    expect(providersSrc).toContain("shared_owner_name:")

    // Owner viewing own device: local_admin / untagged CLI -> stays right
    expect(
      isOtherUserMessage({
        author: "local_admin",
        myUserId: "u_alex",
        isSharedDevice: false,
      })
    ).toBe(false)
    expect(
      isOtherUserMessage({
        author: undefined,
        myUserId: "u_alex",
        isSharedDevice: false,
      })
    ).toBe(false)
  })

  it("aligns unattributed host-local history on the left when viewing a shared device while keeping optimistic outgoing messages on the right", () => {
    const state: TimelineState = {
      session: SESSION,
      messages: [
        // Owner's direct local CLI/IDE message (no author / no author_user_id)
        makeUser({
          id: "u_owner_cli",
          seq: 1,
          text: "帮我看一下这个日志",
        }),
        makeAssistant("a1", 2, "好的，我来看看。"),
        // Owner's message with legacy capitalized "Local Admin" label
        makeUser({
          id: "u_owner_desktop",
          seq: 3,
          text: "顺便跑一下单测",
          author: "Local Admin",
        }),
        makeAssistant("a2", 4, "测试已通过。"),
        // Collaborator's own confirmed message
        makeUser({
          id: "u_collab_self",
          seq: 5,
          text: "收到，我来跟进",
          author: "principal:share:sh1:user:u_maya",
          author_platform: "web",
          author_user_id: "u_maya",
          author_name: "Maya Lin",
        }),
      ],
      has_more: false,
      control: { state: "idle", steer: "interrupt", pending: [], queued: [] },
      // Optimistic outgoing message sent by collaborator before server echo (has no author / author_user_id yet!)
      // Includes both an optimistic steered message attached to the last turn and a normal optimistic turn.
      outgoing: [
        makeUser({
          id: "u_collab_steer_outgoing",
          seq: 6,
          text: "先跳过样式改动",
          steered: true,
        }),
        makeUser({
          id: "u_collab_outgoing",
          seq: 7,
          text: "正在发送中",
        }),
      ],
      requests: {},
      loadingOlder: false,
      epoch: 1,
      recentPrependedBeforeSeq: undefined,
    }

    const html = renderToStaticMarkup(
      <ThreadEnvContext.Provider value={makeEnv("u_maya", true, "Alex Chen")}>
        <Thread state={state} Item={PlainItem} />
      </ThreadEnvContext.Provider>
    )

    const sectionFor = (itemId: string): string => {
      const marker = `data-item-id="${itemId}"`
      const start = html.indexOf(marker)
      expect(start, `missing rendered item ${itemId}`).toBeGreaterThanOrEqual(0)
      const next = html.indexOf('data-item-id="', start + marker.length)
      return next >= 0 ? html.slice(start, next) : html.slice(start)
    }

    // Untagged owner CLI turn -> LEFT-aligned with shared device owner name
    const ownerCli = sectionFor("u_owner_cli")
    expect(ownerCli).toContain('data-slot="message" data-align="start"')
    expect(ownerCli).toContain('data-collaborator="true"')
    expect(ownerCli).toContain(">Alex Chen<")

    // Legacy "Local Admin" owner turn -> LEFT-aligned with shared device owner name (never raw "Local Admin")
    const ownerDesktop = sectionFor("u_owner_desktop")
    expect(ownerDesktop).toContain('data-slot="message" data-align="start"')
    expect(ownerDesktop).toContain('data-collaborator="true"')
    expect(ownerDesktop).toContain(">Alex Chen<")
    expect(ownerDesktop).not.toContain("Local Admin")

    // Collaborator's own confirmed turn + optimistic steered message attached to it -> BOTH stay RIGHT-aligned
    const collabSelf = sectionFor("u_collab_self")
    expect(collabSelf).toContain('data-slot="message" data-align="end"')
    expect(collabSelf).not.toContain('data-collaborator="true"')
    expect(collabSelf).toContain('data-steer="true"')
    expect(collabSelf).toContain("先跳过样式改动")
    expect(collabSelf).toContain("opacity-70")
    expect(collabSelf).not.toContain(">Alex Chen<")

    // Collaborator's optimistic outgoing turn (no author fields yet) -> MUST stay RIGHT-aligned
    const collabOutgoing = sectionFor("u_collab_outgoing")
    expect(collabOutgoing).toContain('data-slot="message" data-align="end"')
    expect(collabOutgoing).not.toContain('data-collaborator="true"')
  })

  it("estimates single-line pill vs multi-line shape cleanly on frame 0", () => {
    expect(estimateUserBubbleSingleLine("好的", false)).toBe(true)
    expect(estimateUserBubbleSingleLine("帮我检查一下构建", true)).toBe(true)
    expect(estimateUserBubbleSingleLine("第一行\n第二行", false)).toBe(false)
    expect(estimateUserBubbleSingleLine("a".repeat(80), false)).toBe(false)
    expect(estimateUserBubbleSingleLine("", false)).toBe(false)
  })

  it("renders single-line own messages as right-aligned pills, multi-line with rounded-3xl, and collaborator messages on the left", () => {
    const state: TimelineState = {
      session: SESSION,
      messages: [
        // Own short 1-line message -> right-aligned pill
        makeUser({
          id: "u_own_pill",
          seq: 1,
          text: "好的，继续",
          author: "principal:user:u_alex",
          author_platform: "web",
          author_user_id: "u_alex",
          author_name: "Alex Chen",
        }),
        makeAssistant("a1", 2, "收到，马上处理。"),
        // Own multi-line message -> right-aligned rounded-3xl
        makeUser({
          id: "u_own_multi",
          seq: 3,
          text: "第一行需求\n第二行补充说明",
          author: "principal:user:u_alex",
          author_platform: "ios",
          author_user_id: "u_alex",
          author_name: "Alex Chen",
        }),
        makeAssistant("a2", 4, "已确认两项要求。"),
        // Collaborator short 1-line message -> LEFT-aligned pill with Maya Lin header
        makeUser({
          id: "u_collab_pill",
          seq: 5,
          text: "我这边也看过了",
          author: "principal:share:sh1:user:u_maya",
          author_platform: "web",
          author_user_id: "u_maya",
          author_name: "Maya Lin",
        }),
        makeAssistant("a3", 6, "好的，感谢确认。"),
        // Collaborator multi-line message -> LEFT-aligned rounded-3xl
        makeUser({
          id: "u_collab_multi",
          seq: 7,
          text: "请顺便检查一下：\n1. 暗色对比度\n2. 移动端宽度",
          author: "principal:share:sh1:user:u_maya",
          author_platform: "desktop",
          author_user_id: "u_maya",
          author_name: "Maya Lin",
        }),
      ],
      has_more: false,
      control: {
        state: "running",
        steer: "interrupt",
        pending: [],
        queued: [
          {
            client_msg_id: "q_short",
            content: "稍后帮我推上去",
            author: "principal:user:u_alex",
          },
        ],
      },
      outgoing: [],
      requests: {},
      loadingOlder: false,
      epoch: 1,
      recentPrependedBeforeSeq: undefined,
    }

    const html = renderToStaticMarkup(
      <ThreadEnvContext.Provider value={makeEnv("u_alex")}>
        <Thread state={state} Item={PlainItem} showQueued />
      </ThreadEnvContext.Provider>
    )

    const sectionFor = (itemId: string): string => {
      const marker = `data-item-id="${itemId}"`
      const start = html.indexOf(marker)
      expect(start, `missing rendered item ${itemId}`).toBeGreaterThanOrEqual(0)
      const next = html.indexOf('data-item-id="', start + marker.length)
      return next >= 0 ? html.slice(start, next) : html.slice(start)
    }

    // Own short 1-line message: right-aligned + pill (`rounded-full`)
    const ownPill = sectionFor("u_own_pill")
    expect(ownPill).toContain('data-slot="message" data-align="end"')
    expect(ownPill).not.toContain('data-collaborator="true"')
    expect(ownPill).toContain('data-user-bubble-shape="pill"')
    expect(ownPill).toContain("rounded-full")

    // Own multi-line cross-platform (iOS) message: STILL right-aligned + multiline (`rounded-3xl`)
    const ownMulti = sectionFor("u_own_multi")
    expect(ownMulti).toContain('data-slot="message" data-align="end"')
    expect(ownMulti).not.toContain('data-collaborator="true"')
    expect(ownMulti).toContain('data-user-bubble-shape="multiline"')
    expect(ownMulti).toContain("rounded-3xl")

    // Collaborator short 1-line message: LEFT-aligned + data-collaborator + Maya Lin + pill (`rounded-full`)
    const collabPill = sectionFor("u_collab_pill")
    expect(collabPill).toContain('data-slot="message" data-align="start"')
    expect(collabPill).toContain('data-collaborator="true"')
    expect(collabPill).toContain("justify-start")
    expect(collabPill).toContain(">Maya Lin<")
    expect(collabPill).toContain('data-user-bubble-shape="pill"')
    expect(collabPill).toContain("rounded-full")

    // Collaborator multi-line message: LEFT-aligned + data-collaborator + multiline (`rounded-3xl`)
    const collabMulti = sectionFor("u_collab_multi")
    expect(collabMulti).toContain('data-slot="message" data-align="start"')
    expect(collabMulti).toContain('data-collaborator="true"')
    expect(collabMulti).toContain('data-user-bubble-shape="multiline"')
    expect(collabMulti).toContain("rounded-3xl")

    // Queued short 1-line message: right-aligned pill
    const queuedPill = sectionFor("q-q_short")
    expect(queuedPill).toContain('data-slot="message" data-align="end"')
    expect(queuedPill).toContain('data-user-bubble-shape="pill"')
    expect(queuedPill).toContain("rounded-full")
  })
})
