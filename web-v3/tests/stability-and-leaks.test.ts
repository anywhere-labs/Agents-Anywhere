import { describe, expect, it } from "vitest"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"

import { PageContainer } from "@/components/console/page-header"
import { threadMemory } from "@/components/conversation/virtual"
import { runScriptInSandbox } from "@/lib/assistant/js-sandbox/host"
import { clearAttachmentPreviews, rememberPreview, sentPreview } from "@/lib/attachments/previews"
import { createMeshTerminalTransport } from "@/lib/terminal/mesh-transport"

describe("Batch A2 UI layout, error states, and resource leak fixes", () => {
  it("PageContainer allows caller pt-20 to override default top padding across all breakpoints", () => {
    const html = renderToStaticMarkup(createElement(PageContainer, { className: "max-w-4xl pt-20 pb-8" }, "Body"))
    expect(html).toMatch(/\bpt-20\b/)
    expect(html).not.toMatch(/\bsm:pt-10\b/)
    expect(html).not.toMatch(/\bpt-10\b/)
  })

  it("createMeshTerminalTransport cancels duplex when closed during attach handshake", async () => {
    let resolveAttach!: (duplex: unknown) => void
    let closeSendCalled = false
    let cancelReason: string | undefined

    const transport = createMeshTerminalTransport(
      {
        attachTerminal: () =>
          new Promise((resolve) => {
            resolveAttach = resolve as (duplex: unknown) => void
          }) as ReturnType<Parameters<typeof createMeshTerminalTransport>[0]["attachTerminal"]>,
      },
      { id: "dev-1", mode_hint: "normal", presence: "online" }
    )

    const link = transport.attach(
      { id: "term-1", mode: "control", label: "web", cols: 80, rows: 24 },
      {
        frame: () => {},
        closed: () => {},
      }
    )

    // Close before attach resolves.
    link.close()

    resolveAttach({
      async send() {},
      async closeSend() {
        closeSendCalled = true
      },
      async cancel(reason?: string) {
        cancelReason = reason
      },
      async *[Symbol.asyncIterator]() {},
    })

    await new Promise((r) => setTimeout(r, 10))
    expect(closeSendCalled).toBe(true)
    expect(cancelReason).toBe("detached")
  })

  it("runScriptInSandbox terminates worker cleanly if postMessage throws synchronously", async () => {
    let terminated = false
    const outcome = await runScriptInSandbox({
      code: "1 + 1",
      workspace: {
        listFiles: async () => [],
        readText: async () => "",
        writeText: async (path: string, content: string) => ({ path, size: content.length }),
      },
      createWorker: () => ({
        onmessage: null,
        onerror: null,
        postMessage() {
          throw new Error("DataCloneError")
        },
        terminate() {
          terminated = true
        },
      }),
    })

    expect(terminated).toBe(true)
    expect(outcome.ok).toBe(false)
    expect(outcome.error?.message ?? "").toMatch(/DataCloneError/)
  })

  it("rememberPreview bounds cache with LRU eviction and revokes object URLs on clear", () => {
    const revoked: string[] = []
    const origRevoke = URL.revokeObjectURL
    URL.revokeObjectURL = (url: string) => {
      revoked.push(url)
    }
    try {
      clearAttachmentPreviews()
      for (let i = 0; i < 105; i++) {
        rememberPreview(`/tmp/img-${i}.png`, `blob:test-${i}`)
      }
      expect(sentPreview("/tmp/img-0.png")).toBeUndefined()
      expect(sentPreview("/tmp/img-104.png")).toBe("blob:test-104")
      expect(revoked).toContain("blob:test-0")
      clearAttachmentPreviews()
      expect(sentPreview("/tmp/img-104.png")).toBeUndefined()
      expect(revoked).toContain("blob:test-104")
    } finally {
      URL.revokeObjectURL = origRevoke
    }
  })

  it("threadMemory.setOpened caps retained entries", () => {
    threadMemory.reset()
    for (let i = 0; i < 1100; i++) {
      threadMemory.setOpened(`k-${i}`, true)
    }
    expect(threadMemory.opened.size).toBe(1000)
    expect(threadMemory.opened.has("k-0")).toBe(false)
    expect(threadMemory.opened.has("k-1099")).toBe(true)
    threadMemory.reset()
  })
})
