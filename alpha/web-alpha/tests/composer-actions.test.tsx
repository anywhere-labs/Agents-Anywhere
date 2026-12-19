import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import { Composer } from "@/components/conversation/composer"
import {
  ConfigPickers,
  partitionConfigOptions,
  resolveChipLayout,
} from "@/components/conversation/config-pickers"
import { QueueRows } from "@/components/conversation/queue-rows"
import { TooltipProvider } from "@/components/ui/tooltip"
import type { ConfigOption, QueuedMessage } from "@/lib/types/v3"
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
    const editorTag = html.match(/<div[^>]*data-composer-editor=""[^>]*>/)?.[0] ?? ""
    expect(editorTag).toContain('role="textbox"')
    expect(editorTag).toContain("text-reading")
    expect(editorTag).toContain("pointer-coarse:text-reading")
    expect(editorTag).not.toContain("text-base")
    expect(editorTag).not.toContain("text-sm")
  })

  it("renders full model and permission labels without artificial max-w truncation and supports clean icon-only compact mode", () => {
    const config = [
      {
        id: "model",
        name: "Model",
        category: "model",
        current: "deepseek-v4.1-flash-ultra-long-preview-edition",
        options: [
          {
            value: "deepseek-v4.1-flash-ultra-long-preview-edition",
            name: "DeepSeek-V4.1-Flash-Ultra-Long-Preview-Edition",
          },
        ],
      },
      {
        id: "effort",
        name: "Thinking",
        category: "effort",
        current: "high",
        options: [{ value: "high", name: "High" }],
      },
      {
        id: "mode",
        name: "Mode",
        category: "mode",
        current: "danger-full-access",
        options: [{ value: "danger-full-access", name: "danger-full-access" }],
      },
    ]
    const html = renderComposer({ agent: "DSH", config })
    expect(html).toContain("@container/composer")
    const modelBtn = html.match(/<button[^>]*aria-label="模型:[^"]*"[^>]*>/)?.[0] ?? ""
    const modeBtn = html.match(/<button[^>]*aria-label="Mode:[^"]*"[^>]*>/)?.[0] ?? ""
    // Full mode never applies artificial max-w-56 / max-w-28 truncation caps.
    expect(modelBtn).toContain('data-compact="false"')
    expect(modelBtn).not.toContain("max-w-56")
    expect(modeBtn).toContain('data-compact="false"')
    expect(modeBtn).not.toContain("max-w-28")
    expect(html).toContain("DeepSeek-V4.1-Flash-Ultra-Long-Preview-Edition")
    expect(html).toContain("danger-full-access")

    // Compact mode renders circular icon-only buttons with no half-truncated text.
    const compactModelHtml = renderToStaticMarkup(
      <TooltipProvider>
        <ConfigPickers place="model" agent="DSH" config={config} onChange={noop} compact />
      </TooltipProvider>
    )
    expect(compactModelHtml).toContain('data-compact="true"')
    expect(compactModelHtml).toContain("size-8")
    expect(compactModelHtml).toContain("lucide-sliders-horizontal")
    expect(compactModelHtml).not.toContain("lucide-sparkles")
    expect(compactModelHtml).not.toContain(">DeepSeek-V4.1-Flash-Ultra-Long-Preview-Edition<")

    const compactModeHtml = renderToStaticMarkup(
      <TooltipProvider>
        <ConfigPickers place="mode" agent="DSH" config={config} onChange={noop} compact />
      </TooltipProvider>
    )
    expect(compactModeHtml).toContain('data-compact="true"')
    expect(compactModeHtml).toContain("size-8")
    expect(compactModeHtml).toContain("text-warning")
    expect(compactModeHtml).not.toContain(">danger-full-access<")
  })

  it("always collapses permission mode first to preserve the model menu, and collapses both only when model still overflows", () => {
    // 1. Wide bar: both chips show full text.
    expect(
      resolveChipLayout({
        availableWidth: 520,
        hasModel: true,
        modelFullWidth: 260,
        hasMode: true,
        modeFullWidth: 170,
      })
    ).toEqual({ compactModel: false, compactMode: false })

    // 2. Medium bar: permission collapses to its semantic icon first so full model name fits.
    expect(
      resolveChipLayout({
        availableWidth: 320,
        hasModel: true,
        modelFullWidth: 260,
        hasMode: true,
        modeFullWidth: 170,
      })
    ).toEqual({ compactModel: false, compactMode: true })

    // 3. Narrow bar where full model cannot fit even with mode as an icon: collapse BOTH (never collapse model while keeping mode expanded).
    expect(
      resolveChipLayout({
        availableWidth: 215,
        hasModel: true,
        modelFullWidth: 260,
        hasMode: true,
        modeFullWidth: 170,
      })
    ).toEqual({ compactModel: true, compactMode: true })

    // 4. Tightest bar: both collapse to circular icons so right-side Stop/Send never overflow.
    expect(
      resolveChipLayout({
        availableWidth: 150,
        hasModel: true,
        modelFullWidth: 260,
        hasMode: true,
        modeFullWidth: 170,
      })
    ).toEqual({ compactModel: true, compactMode: true })

    // Single chip (model only): full when it fits, icon when it doesn't.
    expect(
      resolveChipLayout({
        availableWidth: 200,
        hasModel: true,
        modelFullWidth: 240,
        hasMode: false,
        modeFullWidth: 0,
      })
    ).toEqual({ compactModel: true, compactMode: false })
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

describe("partitionConfigOptions (DSH conversation mode vs permission mode)", () => {
  const modelOpt: ConfigOption = {
    id: "model",
    name: "模型",
    category: "model",
    kind: "single",
    placement: "primary",
    current: "opus-5.5",
    options: [
      { value: "opus-5.5", name: "Opus 5.5" },
      { value: "haiku-5.5", name: "Haiku 5.5" },
    ],
  }
  const effortOpt: ConfigOption = {
    id: "effort",
    name: "推理强度",
    category: "effort",
    kind: "single",
    placement: "primary",
    current: "high",
    options: [
      { value: "low", name: "Low" },
      { value: "high", name: "High" },
    ],
  }
  const permissionOpt: ConfigOption = {
    id: "permission",
    name: "权限",
    category: "permission",
    kind: "single",
    placement: "primary",
    current: "ask",
    options: [
      { value: "ask", name: "询问写操作" },
      { value: "full", name: "全权限" },
    ],
  }
  const dshPresetOpt: ConfigOption = {
    id: "preset",
    name: "Agent 模式",
    category: "mode",
    kind: "single",
    placement: "overflow",
    current: "default",
    options: [
      { value: "default", name: "默认模式" },
      { value: "architect", name: "架构师" },
      { value: "research", name: "深度研究" },
    ],
  }
  const planToggleOpt: ConfigOption = {
    id: "plan",
    name: "计划模式",
    category: "mode",
    kind: "toggle",
    placement: "primary",
    current: "false",
    options: [
      { value: "true", name: "On" },
      { value: "false", name: "Off" },
    ],
  }
  const teamToggleOpt: ConfigOption = {
    id: "team",
    name: "智能体团队协作",
    category: "toolset",
    kind: "toggle",
    placement: "overflow",
    current: "false",
    options: [
      { value: "true", name: "On" },
      { value: "false", name: "Off" },
    ],
  }

  it("keeps permission on the right chip and places DSH conversation mode in rest ahead of toggles regardless of order", () => {
    const { mode, model, thought, rest } = partitionConfigOptions([
      modelOpt,
      effortOpt,
      planToggleOpt,
      dshPresetOpt,
      permissionOpt,
      teamToggleOpt,
    ])
    expect(mode?.id).toBe("permission")
    expect(model?.id).toBe("model")
    expect(thought?.id).toBe("effort")
    // Conversation mode ("Agent 模式") lands first in rest (directly below Subscription Usage), before toggles.
    expect(rest.map((o) => o.id)).toEqual(["preset", "plan", "team"])
  })

  it("never promotes overflow conversation mode or toggle mode into the right-hand permission chip", () => {
    const { mode, rest } = partitionConfigOptions([modelOpt, dshPresetOpt, planToggleOpt])
    expect(mode).toBeUndefined()
    expect(rest.map((o) => o.id)).toEqual(["preset", "plan"])
  })

  it("keeps primary permission mode (Claude Code / Codex / Orches) on the right chip", () => {
    const claudePerm: ConfigOption = {
      id: "mode",
      name: "Permissions",
      category: "mode",
      kind: "single",
      placement: "primary",
      current: "default",
      options: [{ value: "default", name: "Ask edits" }],
    }
    const { mode, rest } = partitionConfigOptions([modelOpt, effortOpt, claudePerm])
    expect(mode?.id).toBe("mode")
    expect(rest).toEqual([])
  })
})
