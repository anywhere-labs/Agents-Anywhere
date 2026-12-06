import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import { Composer } from "@/components/conversation/composer"
import { QueueRows } from "@/components/conversation/queue-rows"
import { TooltipProvider } from "@/components/ui/tooltip"
import type { QueuedMessage } from "@/lib/types/v3"
import { cn } from "@/lib/utils"

const noop = () => undefined
const noopSubmit = () => true

function renderComposer(props: Partial<React.ComponentProps<typeof Composer>> = {}) {
  return renderToStaticMarkup(
    <TooltipProvider>
      <Composer
        agent="Antigravity"
        onConfig={noop}
        onSubmit={noopSubmit}
        onStop={noop}
        {...props}
      />
    </TooltipProvider>
  )
}

describe("Composer minimal Codex-style running actions", () => {
  it("renders only the circular send button when idle", () => {
    const html = renderComposer({ running: false })
    expect(html).toContain('aria-label="发送"')
    expect(html).not.toContain('aria-label="停止"')
    expect(html).not.toContain('aria-label="更多"')
  })

  it("renders only the solid circular stop button when running with empty input", () => {
    const html = renderComposer({ running: true, steer: "native", canQueue: true })
    expect(html).toContain('aria-label="停止"')
    expect(html).not.toContain('aria-label="排队"')
    expect(html).not.toContain('aria-label="立即引导"')
    expect(html).not.toContain('aria-label="更多"')
  })

  it("renders secondary circular stop alongside solid circular send when running with text (queue default)", () => {
    const html = renderComposer({
      running: true,
      steer: "native",
      canQueue: true,
      defaultRunningDelivery: "queue",
      inject: { text: "先停一下", nonce: 1 },
    })
    expect(html).toContain('aria-label="停止"')
    expect(html).toContain("bg-secondary")
    expect(html).toContain('aria-label="排队"')
    expect(html).toContain("aa-composer-action-in")
    expect(html).not.toContain('aria-label="更多"')
  })

  it("switches primary running send label to steer when defaultRunningDelivery is steer", () => {
    const html = renderComposer({
      running: true,
      steer: "native",
      canQueue: true,
      defaultRunningDelivery: "steer",
      inject: { text: "换个方向", nonce: 1 },
    })
    expect(html).toContain('aria-label="停止"')
    expect(html).toContain('aria-label="立即引导"')
    expect(html).not.toContain('aria-label="更多"')
  })

  it("keeps stop alone when the agent accepts neither queue nor steer while running", () => {
    const html = renderComposer({
      running: true,
      steer: "none",
      canQueue: false,
      inject: { text: "草稿", nonce: 1 },
    })
    expect(html).toContain('aria-label="停止"')
    expect(html).not.toContain('aria-label="排队"')
    expect(html).not.toContain('aria-label="立即引导"')
  })

  it("matches conversation body text-reading size on all viewports without leaking text-sm or text-base", () => {
    expect(cn("text-sm pointer-coarse:text-base", "text-reading pointer-coarse:text-reading")).toBe(
      "text-reading pointer-coarse:text-reading"
    )
    const html = renderComposer({ running: false })
    const textareaTag = html.match(/<textarea[^>]*>/)?.[0] ?? ""
    expect(textareaTag).toContain("text-reading")
    expect(textareaTag).toContain("pointer-coarse:text-reading")
    expect(textareaTag).not.toContain("text-base")
    expect(textareaTag).not.toContain("text-sm")
  })
})

describe("QueueRows inline steer pill", () => {
  const sample: QueuedMessage[] = [
    { client_msg_id: "q1", author: "You", content: "检查一下测试结果" },
  ]

  it("renders an explicit inline steer pill when canSteer is true", () => {
    const html = renderToStaticMarkup(
      <TooltipProvider>
        <QueueRows
          queued={sample}
          canSteer
          onSteer={noop}
          onEdit={noop}
          onRemove={noop}
        />
      </TooltipProvider>
    )
    expect(html).toContain('aria-label="立即引导"')
    expect(html).toContain(">引导<")
  })

  it("hides the steer pill when canSteer is false", () => {
    const html = renderToStaticMarkup(
      <TooltipProvider>
        <QueueRows
          queued={sample}
          canSteer={false}
          onSteer={noop}
          onEdit={noop}
          onRemove={noop}
        />
      </TooltipProvider>
    )
    expect(html).not.toContain('aria-label="立即引导"')
  })
})
