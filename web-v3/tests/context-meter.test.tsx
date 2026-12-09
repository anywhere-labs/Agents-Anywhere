import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"

import { ContextMeter, ContextMeterBody } from "@/components/conversation/context-meter"
import { Markdown } from "@/components/conversation/markdown"

const NOW = "2026-12-10T00:00:00Z"

describe("ContextMeter compact action", () => {
  it("renders the compact button when the agent supports compact", () => {
    const html = renderToStaticMarkup(
      <ContextMeterBody
        usage={{ used: 142_000, size: 1_000_000, model: "claude-opus-4-6", updated_at: NOW }}
        canCompact
        onCompact={vi.fn()}
      />
    )
    expect(html).toContain("142k / 1M")
    expect(html).toMatch(/压缩上下文|Compact context/)
    expect(html).not.toContain('disabled=""')
  })

  it("omits the compact button when the agent does not support compact", () => {
    const html = renderToStaticMarkup(
      <ContextMeterBody
        usage={{ used: 42_000, size: 200_000, updated_at: NOW }}
        canCompact={false}
        onCompact={vi.fn()}
      />
    )
    expect(html).not.toMatch(/压缩上下文|Compact context/)
  })

  it("disables the compact button when compactDisabled is set", () => {
    const html = renderToStaticMarkup(
      <ContextMeterBody
        usage={{ used: 142_000, size: 1_000_000, updated_at: NOW }}
        canCompact
        compactDisabled
        onCompact={vi.fn()}
      />
    )
    expect(html).toMatch(/压缩上下文|Compact context/)
    expect(html).toContain("disabled")
  })

  it("renders nothing when usage is missing", () => {
    expect(renderToStaticMarkup(<ContextMeter usage={undefined} canCompact onCompact={vi.fn()} />)).toBe("")
  })

  it("renders internal file links in Markdown as buttons so mobile browsers never navigate to /file?", () => {
    const html = renderToStaticMarkup(
      <Markdown>{"查看 [todo.png](file:///Users/a/todo.png) 与 [外链](https://example.com)"}</Markdown>
    )
    expect(html).toContain('data-internal-ref="file"')
    expect(html).not.toContain('href="/file?')
    expect(html).toContain('href="https://example.com/"')
  })
})
