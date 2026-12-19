import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import { StatusCapsule } from "@/components/workbench/status-capsule"

describe("StatusCapsule rendered output", () => {
  it("renders nothing when items is empty", () => {
    expect(renderToStaticMarkup(<StatusCapsule items={[]} />)).toBe("")
  })

  it("renders a non-interactive pill for brief reconnected notice", () => {
    const html = renderToStaticMarkup(
      <StatusCapsule
        items={[
          {
            id: "reconnected",
            tone: "success",
            icon: "reconnected",
            label: "已恢复连接",
          },
        ]}
      />
    )
    expect(html).toContain('role="status"')
    expect(html).toContain("已恢复连接")
    expect(html).not.toContain("<button")
  })

  it("renders an expandable button with +N badge when multiple notices are active", () => {
    const html = renderToStaticMarkup(
      <StatusCapsule
        items={[
          {
            id: "reconnecting",
            tone: "info",
            icon: "reconnecting",
            label: "正在重连…",
            detail: "连接中断，正在自动重试（第 2 次）…",
            technicalDetail: "Connection was lost",
            action: { label: "立即重试", onClick: () => undefined },
          },
          {
            id: "approval",
            tone: "warning",
            icon: "approval",
            label: "有 1 条待确认操作",
            badge: "跳转",
            directAction: () => undefined,
          },
        ]}
      />
    )
    expect(html).toContain("<button")
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain("正在重连…")
    expect(html).toContain("+1")
  })

  it("renders a direct-action button without aria-expanded for off-bottom approval jump", () => {
    const html = renderToStaticMarkup(
      <StatusCapsule
        items={[
          {
            id: "approval",
            tone: "warning",
            icon: "approval",
            label: "有 2 条待确认操作",
            badge: "跳转",
            directAction: () => undefined,
          },
        ]}
      />
    )
    expect(html).toContain("<button")
    expect(html).toContain("有 2 条待确认操作")
    expect(html).toContain("跳转")
    expect(html).not.toContain("aria-expanded")
  })
})
