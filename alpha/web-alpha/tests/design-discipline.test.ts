import { readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

import { cn } from "@/lib/utils"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

function walk(dir: string, extensions: readonly string[]): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry)
    if (statSync(full).isDirectory()) out.push(...walk(full, extensions))
    else if (extensions.some((ext) => full.endsWith(ext))) out.push(full)
  }
  return out
}

const componentFiles = [
  ...walk(path.join(root, "app"), [".tsx"]),
  ...walk(path.join(root, "components"), [".tsx"]),
]

describe("Anywhere UI design discipline", () => {
  it("uses semantic color tokens only: no hard-coded hex colors in TSX", () => {
    expect(componentFiles.length).toBeGreaterThan(20)
    const offenders: string[] = []
    const hex = /(?<![\w&])#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/
    for (const file of componentFiles) {
      readFileSync(file, "utf8")
        .split("\n")
        .forEach((line, index) => {
          const themeColorMeta =
            file.endsWith(path.join("app", "layout.tsx")) && /color: "#/.test(line)
          if (hex.test(line) && !themeColorMeta) {
            offenders.push(`${path.relative(root, file)}:${index + 1}`)
          }
        })
    }
    expect(offenders).toEqual([])
  })

  it("preserves two-tier G2 corner geometry (superellipse(1.35) + round pills) and card scale", () => {
    const css = readFileSync(path.join(root, "app/globals.css"), "utf8")
    expect(css).toContain("@supports (corner-shape: superellipse(1.35))")
    expect(css).toContain("corner-shape: superellipse(1.35)")
    expect(css).toContain("corner-shape: round")
    expect(css).not.toContain('[class*="-full"]')
    expect(css).toContain("--radius: 0.75rem;")
    expect(css).toContain("--radius-card-max: 32px;")
    expect(css).toContain("--radius-card: min(var(--radius-4xl), var(--radius-card-max));")
    expect(css).toContain("[data-composer-editor]")
    expect(css).toContain("[data-composer-shell]")
    expect(css).toContain('"HarmonyOS Sans SC", "SF Pro Text"')

    // Ensure custom `rounded-card` token merges cleanly with Tailwind built-in radius utilities
    // so components like `InputGroup` (`rounded-full`) and `Skeleton` (`rounded-card`) never leak stale classes.
    expect(cn("rounded-full", "rounded-card")).toBe("rounded-card")
    expect(cn("rounded-card", "rounded-2xl")).toBe("rounded-2xl")
    expect(cn("rounded-t-2xl", "rounded-t-card")).toBe("rounded-t-card")

    const composer = readFileSync(path.join(root, "components/conversation/composer.tsx"), "utf8")
    expect(composer).toContain('data-composer-shell=""')
    expect(composer).toContain("has-data-[align=block-end]:rounded-[25px]")
  })

  it("loads HarmonyOS Sans SC for CJK only without overriding Latin/ASCII", () => {
    const fontCss = readFileSync(path.join(root, "app/harmonyos-sans-sc.css"), "utf8")
    expect(fontCss).toContain('font-family: "HarmonyOS Sans SC";')
    expect(fontCss).not.toContain("font-text-")
    expect(fontCss).not.toMatch(/unicode-range:[^\n]*U\+20-7E/i)
  })

  it("keeps the sidebar wordmark hover-free and the mobile sidebar trigger standalone", () => {
    const switcher = readFileSync(
      path.join(root, "components/console/section-switcher.tsx"),
      "utf8"
    )
    expect(switcher).not.toContain("hover:bg-sidebar-accent")

    const navBar = readFileSync(
      path.join(root, "components/console/collapsed-nav-bar.tsx"),
      "utf8"
    )
    expect(navBar).not.toMatch(/<Button[\s\S]*?<BrandWordmark[\s\S]*?<\/Button>/)
  })

  it("isolates workbench pane overscroll without disabling per-pane macOS scrollBounce", () => {
    const css = readFileSync(path.join(root, "app/globals.css"), "utf8")
    const rootBlockMatch = css.match(/html:has\(\[data-workbench-shell\]\)[\s\S]*?\}/)
    expect(rootBlockMatch).not.toBeNull()
    expect(rootBlockMatch![0]).toContain("overflow: hidden;")
    expect(rootBlockMatch![0]).toContain("overscroll-behavior: contain;")
    expect(rootBlockMatch![0]).toContain("overscroll-behavior-x: none;")
    // Chromium forwards root overscroll-behavior: none into ElasticOverscrollController for all subscrollers.
    expect(rootBlockMatch![0]).not.toContain("overscroll-behavior: none;")

    const shell = readFileSync(path.join(root, "components/workbench/workbench-shell.tsx"), "utf8")
    expect(shell).toContain('data-workbench-shell=""')
    expect(shell).not.toContain("overscroll-none")

    const sidebar = readFileSync(path.join(root, "components/workbench/workbench-sidebar.tsx"), "utf8")
    expect(sidebar).toContain('data-sidebar-pane="home"')
    expect(sidebar).toContain("overflow-y-auto overscroll-contain")

    const sidePanelChanges = readFileSync(path.join(root, "components/conversation/side-panel-changes.tsx"), "utf8")
    expect(sidePanelChanges).toContain("overflow-y-auto overscroll-contain")

    // Chrome 144+ applies `overscroll-behavior` to non-scrollable `overflow: hidden` elements
    // (such as `.truncate` file-tree row labels). Applying `overscroll-behavior` via a universal
    // descendant selector inside `.aa-mobile-embed-sheet` traps touch drags on Android WebView 144+.
    expect(css).not.toMatch(/\.aa-mobile-embed-sheet\s+\*\s*\{[^}]*overscroll-behavior/s)
    expect(css).toContain(".aa-mobile-embed-sheet .overflow-y-auto")
    expect(css).toContain(".aa-mobile-embed-sheet .overflow-auto")
  })

  it("keeps mobile-embed workarounds and descendant transition-killing rules out of shared UI primitives", () => {
    const uiFiles = walk(path.join(root, "components/ui"), [".ts", ".tsx"])
    expect(uiFiles.length).toBeGreaterThan(10)
    const offenders: string[] = []
    for (const file of uiFiles) {
      const source = readFileSync(file, "utf8")
      const rel = path.relative(root, file)
      if (/data-mobile-embed/.test(source)) {
        offenders.push(`${rel}: leaks mobile-embed selector into shared primitive (scope under html[data-mobile-embed="true"] in app/globals.css instead)`)
      }
      if (/\[\[data-instant\]_&\]:transition-none|\[data-instant\]\s+&/.test(source)) {
        offenders.push(`${rel}: descendant [data-instant] transition suppression zeroes out nested desktop/web animations`)
      }
    }
    expect(offenders).toEqual([])
  })

  it("forbids hardcoded Tailwind palette color classes in TSX (semantic tokens only)", () => {
    expect(componentFiles.length).toBeGreaterThan(20)
    const paletteRe =
      /\b(?:bg|text|border|ring|from|to|via)-(?:emerald|green|amber|yellow|sky|blue|red|rose|indigo|purple|violet|pink|cyan|teal|lime|orange)-\d{2,3}\b/
    const offenders: string[] = []
    for (const file of componentFiles) {
      readFileSync(file, "utf8")
        .split("\n")
        .forEach((line, index) => {
          if (paletteRe.test(line)) {
            offenders.push(`${path.relative(root, file)}:${index + 1}`)
          }
        })
    }
    expect(offenders).toEqual([])
  })

  it("keeps chart series borders out of non-chart UI and prevents BrandWordmark clipping", () => {
    const borderSeriesOffenders: string[] = []
    const wordmarkClipOffenders: string[] = []
    for (const file of componentFiles) {
      const source = readFileSync(file, "utf8")
      const rel = path.relative(root, file)
      if (!rel.startsWith(`components${path.sep}admin${path.sep}`) && /\bborder-series-\d\b/.test(source)) {
        borderSeriesOffenders.push(rel)
      }
      if (/<[a-zA-Z]+[^>]*\b(?:truncate|overflow-hidden)\b[^>]*>\s*<BrandWordmark\b/.test(source)) {
        wordmarkClipOffenders.push(rel)
      }
    }
    expect(borderSeriesOffenders).toEqual([])
    expect(wordmarkClipOffenders).toEqual([])
  })

  it("defines the warm paper appearance as a complete light-type third theme", () => {
    const css = readFileSync(path.join(root, "app/globals.css"), "utf8")
    const block = css.match(/\.paper \{\n([\s\S]*?)\n\}/)?.[1]
    expect(block).toBeTruthy()
    expect(block).toContain("color-scheme: light;")
    for (const token of [
      "--background", "--foreground", "--card", "--card-foreground", "--popover",
      "--primary", "--primary-foreground", "--secondary", "--muted", "--muted-foreground",
      "--accent", "--destructive", "--success", "--warning", "--banner", "--border",
      "--input", "--ring", "--chart-1", "--chart-5", "--sidebar", "--sidebar-accent",
      "--sidebar-border", "--sidebar-ring", "--surface-raised", "--surface-hover",
      "--border-strong", "--foreground-secondary",
    ]) {
      expect(block).toContain(`${token}:`)
    }
    const providers = readFileSync(path.join(root, "components/web-providers.tsx"), "utf8")
    expect(providers).toContain('themes={["light", "dark", "paper"]}')
    const dialog = readFileSync(path.join(root, "components/workbench/settings-dialog.tsx"), "utf8")
    expect(dialog).toContain('{ id: "paper", label: t("common.themePaper"), Icon: CoffeeIcon }')
  })

  it("enforces the Web Grey Lock redline on /share/accept (green lock only inside Desktop app)", () => {
    const shareAccept = readFileSync(path.join(root, "app/share/accept/page.tsx"), "utf8")
    expect(shareAccept).toContain("isDesktopApp()")
    expect(shareAccept).not.toContain('variant={encrypted ? "success" : "secondary"}')
  })
})
