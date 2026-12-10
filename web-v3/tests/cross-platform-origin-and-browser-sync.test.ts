import { describe, expect, it } from "vitest"

import { mapAapItemToMessage, mapAapSnapshotToControl } from "@/lib/aap/timeline-adapter"
import type { AapSnapshot, AapTurn } from "@/lib/aap/web-client"
import { translate, type MessageKey } from "@/lib/i18n"
import {
  detectClientAuthorPlatform,
  resolveMessageAuthorLabel,
  type ClientAuthorPlatform,
} from "@/lib/workbench/authors"
import {
  buildPreviewUrlWithPath,
  findMatchingPreviewForUrl,
  stripEphemeralPreviewAuth,
} from "@/lib/workbench/side-browser-url"

const tZh = (key: MessageKey) => translate("zh-CN", key)

describe("Cross-platform user message & approval origin attribution", () => {
  it("detects desktop, desktop web, and mobile web platforms accurately", () => {
    expect(detectClientAuthorPlatform({ isDesktop: true, userAgent: "Mozilla/5.0" })).toBe("desktop")
    expect(
      detectClientAuthorPlatform({
        isDesktop: false,
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
        viewportWidth: 1440,
        coarsePointer: false,
      })
    ).toBe("web")
    expect(
      detectClientAuthorPlatform({
        isDesktop: false,
        userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148",
        viewportWidth: 390,
        coarsePointer: true,
      })
    ).toBe("web_mobile")
    expect(
      detectClientAuthorPlatform({
        isDesktop: false,
        userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36",
        viewportWidth: 412,
        coarsePointer: true,
      })
    ).toBe("web_mobile")
    // Desktop browser resized narrow with fine pointer remains desktop web.
    expect(
      detectClientAuthorPlatform({
        isDesktop: false,
        userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
        viewportWidth: 500,
        coarsePointer: false,
      })
    ).toBe("web")
  })

  it("hides same-platform messages and labels every cross-platform message even for the same user account", () => {
    const platforms: ClientAuthorPlatform[] = [
      "desktop",
      "web",
      "web_mobile",
      "ios",
      "android",
      "cli",
      "mcp",
    ]
    const expectedZh: Record<ClientAuthorPlatform, string> = {
      desktop: "桌面端",
      web: "网页端",
      web_mobile: "网页端（手机）",
      ios: "iOS",
      android: "Android",
      cli: "CLI",
      mcp: "MCP",
    }

    for (const viewer of platforms) {
      for (const sender of platforms) {
        const label = resolveMessageAuthorLabel({
          author: "user:u_123/client:cli_any_999",
          authorPlatform: sender,
          currentPlatform: viewer,
          myUserId: "u_123",
          t: tZh,
        })
        if (viewer === sender) {
          expect(label).toBeNull()
        } else {
          expect(label).toBe(expectedZh[sender])
        }
      }
    }
  })

  it("falls back gracefully for legacy principals without author_platform", () => {
    expect(
      resolveMessageAuthorLabel({
        author: "local_client:desktop",
        currentPlatform: "web_mobile",
        t: tZh,
      })
    ).toBe("桌面端")
    expect(
      resolveMessageAuthorLabel({
        author: "local_client:desktop",
        currentPlatform: "desktop",
        t: tZh,
      })
    ).toBeNull()
    expect(
      resolveMessageAuthorLabel({
        author: "local_client:cli",
        currentPlatform: "desktop",
        t: tZh,
      })
    ).toBe("CLI")
    expect(
      resolveMessageAuthorLabel({
        author: "mcp:claude-desktop",
        currentPlatform: "desktop",
        t: tZh,
      })
    ).toBe("MCP")
    // Legacy own-account principal without platform stays quiet rather than leaking `user:<id>`.
    expect(
      resolveMessageAuthorLabel({
        author: "user:u_123/client:legacy_cid",
        currentPlatform: "desktop",
        myUserId: "u_123",
        t: tZh,
      })
    ).toBeNull()
  })

  it("maps aa/author_platform on user items and object-shaped aa/resolved_by on tool approvals", () => {
    const cap = { supported: true, available: true }
    const turn: AapTurn = {
      id: "turn-1",
      seq: 1,
      status: "completed",
      started_at: "2026-12-10T10:00:00Z",
      ended_at: "2026-12-10T10:00:05Z",
      items: [
        {
          id: "u-1",
          seq: 1,
          type: "user",
          client_msg_id: "cmsg-1",
          parts: [{ type: "text", text: "from mobile browser" }],
          ext: {
            "aa/author_label": "user:u_1/client:cli_1",
            "aa/author_platform": "web_mobile",
          },
        },
        {
          id: "tool-1",
          seq: 2,
          type: "tool",
          title: "Run tests",
          kind: "execute",
          status: "completed",
          ext: {
            "aa/resolved_by": {
              device_id: "user:u_1/client:cli_2",
              label: "user:u_1/client:cli_2",
              platform: "ios",
              action_id: "allow_once",
              at: "2026-12-10T10:00:02Z",
            },
          },
        },
      ],
    }
    const snapshot: AapSnapshot = {
      epoch: "ep-1",
      session: {
        id: "ses-1",
        agent: { id: "codex", title: "Codex" },
        title: "Test",
        status: "idle",
        created_at: "2026-12-10T10:00:00Z",
        updated_at: "2026-12-10T10:00:05Z",
        capabilities: {
          send: cap,
          steer: cap,
          queue: cap,
          interrupt: cap,
          rename: cap,
          delete: cap,
          fork: cap,
          rewind: cap,
          set_selections: cap,
          run_command: cap,
          input_image: cap,
          input_audio: cap,
          input_file: cap,
        },
        selections: [],
        commands: [],
        actions: [],
      },
      turns: [turn],
      has_more: false,
      slots: [],
      interactions: [],
      queued: [],
      load: { state: "ready" },
    }

    const mappedUser = mapAapItemToMessage(turn.items[0]!, turn, snapshot)
    expect(mappedUser?.role).toBe("user")
    if (mappedUser?.role === "user") {
      expect(mappedUser.author).toBe("user:u_1/client:cli_1")
      expect(mappedUser.author_platform).toBe("web_mobile")
    }

    const mappedTool = mapAapItemToMessage(turn.items[1]!, turn, snapshot)
    expect(mappedTool?.role).toBe("assistant")
    if (mappedTool?.role === "assistant" && mappedTool.parts[0].type === "tool") {
      expect(mappedTool.parts[0].resolved_by).toBe("user:u_1/client:cli_2")
      expect(mappedTool.parts[0].resolved_by_platform).toBe("ios")
    }

    const { control } = mapAapSnapshotToControl(snapshot)
    expect(control.answered).toEqual([
      {
        request_id: "tool-1",
        by: "user:u_1/client:cli_2",
        by_platform: "ios",
        option_id: "allow_once",
        at: "2026-12-10T10:00:02Z",
      },
    ])
  })
})

describe("Side-browser URL sync & port-forward helpers", () => {
  it("strips ephemeral auth query parameters and unwraps /__aa/auth redirects", () => {
    expect(
      stripEphemeralPreviewAuth("https://abc.preview.example.com/app?aa_preview_code=secret&foo=bar#top")
    ).toBe("https://abc.preview.example.com/app?foo=bar#top")
    expect(
      stripEphemeralPreviewAuth(
        "https://abc.preview.example.com/__aa/auth?code=one-time&next=%2Fdashboard%3Ftab%3D2"
      )
    ).toBe("https://abc.preview.example.com/dashboard?tab=2")
    expect(stripEphemeralPreviewAuth("about:blank")).toBeUndefined()
    expect(stripEphemeralPreviewAuth("javascript:alert(1)")).toBeUndefined()
  })

  it("preserves pathname, query, and hash when mapping a loopback URL onto an FRP preview", () => {
    expect(
      buildPreviewUrlWithPath("https://p1.preview.example.com/", "http://127.0.0.1:4096/projects/42?view=diff#L10")
    ).toEqual({
      displayUrl: "https://p1.preview.example.com/projects/42?view=diff#L10",
      nextPath: "/projects/42?view=diff#L10",
    })
    expect(buildPreviewUrlWithPath("https://p1.preview.example.com", undefined)).toEqual({
      displayUrl: "https://p1.preview.example.com/",
      nextPath: "/",
    })
  })

  it("matches active non-closed previews by origin while preserving subpath", () => {
    const previews = [
      { preview_id: "closed-1", url: "https://old.preview.example.com/", status: "closed" },
      { preview_id: "live-1", url: "https://live.preview.example.com/", status: "ready" },
    ]
    expect(findMatchingPreviewForUrl("https://old.preview.example.com/a", previews)).toBeNull()
    expect(findMatchingPreviewForUrl("https://live.preview.example.com/a/b?x=1", previews)).toEqual({
      preview: previews[1],
      nextPath: "/a/b?x=1",
    })
  })
})
