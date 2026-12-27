/**
 * Automated architectural boundary guardrails for the Cordis v4 Web Kernel & Slots stack.
 *
 * Enforces hard dependency directions, host isolation, Cordis Proxy safety, live Slot
 * registration integrity, and file-size ratchets so refactored shells and plugins never
 * regress back into monoliths.
 *
 * Every file scan explicitly asserts a non-empty target set (no vacuous guards).
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

import { createWebKernel } from "@/lib/kernel"
import { MobileBridge } from "@/lib/mobile-embed/bridge"
import { registerBuiltinSidePanelSlots } from "@/lib/plugins/builtin-sidepanel-slots"
import { registerBuiltinWebSlots } from "@/lib/plugins/builtin-web-slots"
import { DesktopHostPlugin } from "@/lib/plugins/desktop-host-plugin"
import { MobileBridgeHostPlugin } from "@/lib/plugins/mobile-bridge-host-plugin"
import { MobileEmbedHostPlugin } from "@/lib/plugins/mobile-embed-host-plugin"
import { MockHostPlugin } from "@/lib/plugins/mock-host-plugin"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

function walk(dir: string, extensions: readonly string[]): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "generated") continue
    const full = path.join(dir, entry)
    if (statSync(full).isDirectory()) out.push(...walk(full, extensions))
    else if (extensions.some((ext) => full.endsWith(ext))) out.push(full)
  }
  return out
}

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "")
}

describe("Cordis Web Kernel & Slots architectural guardrails", () => {
  it("Guard 1: UI components and App Router pages never import Cordis, register slots, or mount host plugins outside provider roots", () => {
    const uiFiles = [
      ...walk(path.join(root, "app"), [".ts", ".tsx"]),
      ...walk(path.join(root, "components"), [".ts", ".tsx"]),
    ]
    expect(uiFiles.length).toBeGreaterThan(40)

    const allowedKernelMounts = new Set([
      "components/web-providers.tsx",
      "components/mobile-embed/mobile-embed-providers.tsx",
    ])

    const offenders: string[] = []
    for (const file of uiFiles) {
      const rel = path.relative(root, file).replace(/\\/g, "/")
      const src = readFileSync(file, "utf8")
      if (/\bfrom\s+["']cordis["']/.test(src)) {
        offenders.push(`${rel}: direct import from "cordis" is forbidden in UI components/pages`)
      }
      if (/\bctx\.slots\.register\(/.test(src)) {
        offenders.push(`${rel}: slots must be registered inside lib/plugins/, not UI components`)
      }
      if (!allowedKernelMounts.has(rel) && /\buseWebKernel\s*\(/.test(src)) {
        offenders.push(`${rel}: useWebKernel() exposes raw Cordis ctx and is forbidden in UI components`)
      }
      if (
        !allowedKernelMounts.has(rel) &&
        /\bfrom\s+["']@\/lib\/plugins\/(?:desktop|browser|mobile-embed|mobile-bridge)-host-plugin["']/.test(src)
      ) {
        offenders.push(`${rel}: host plugins may only be imported/mounted in provider roots`)
      }
      if (/^ensureDefault(?:SidePanel|Web)Slots\s*\(/m.test(src)) {
        offenders.push(`${rel}: module-top-level ensureDefault*Slots() side effect is forbidden in UI modules`)
      }
      if (rel !== "components/conversation/side-panel.tsx" && /\bgetDefaultSlotRegistry\s*\(/.test(src)) {
        offenders.push(`${rel}: UI components must use useSlotRegistry(), never bypass with getDefaultSlotRegistry()`)
      }
    }
    expect(offenders).toEqual([])
  })

  it("Guard 2: Slotted shells never back-import plugin-owned modules, and @/components/desktop/* imports stay frozen to legacy allowlist", () => {
    const shellSrc = stripComments(readFileSync(path.join(root, "components/workbench/workbench-shell.tsx"), "utf8"))
    expect(shellSrc).toContain("<Slot")
    expect(shellSrc).toContain('name="shell.overlays"')
    for (const forbidden of [
      "DeviceEnrollmentDialog",
      "SasApprovalDialog",
      "AddLanDeviceDialog",
    ]) {
      expect(shellSrc, `workbench-shell.tsx must not back-import ${forbidden}`).not.toContain(forbidden)
    }

    const settingsSrc = stripComments(readFileSync(path.join(root, "components/workbench/settings-dialog.tsx"), "utf8"))
    expect(settingsSrc).toContain('name="settings.general.groups"')
    expect(settingsSrc).toContain('name="settings.advanced.reset.rows"')
    for (const forbidden of [
      "DesktopSidebarTranslucencyRows",
      "DesktopStartupGroup",
      "DesktopServiceProxyGroup",
      "FactoryResetDialog",
    ]) {
      expect(settingsSrc, `settings-dialog.tsx must not back-import ${forbidden}`).not.toContain(forbidden)
    }

    const sidebarSrc = stripComments(readFileSync(path.join(root, "components/workbench/workbench-sidebar.tsx"), "utf8"))
    expect(sidebarSrc).toContain('name="sidebar.drill.pane"')
    expect(sidebarSrc).toContain('name="sidebar.nav.top"')
    expect(sidebarSrc).toContain('name="sidebar.footer.indicator"')
    expect(sidebarSrc).not.toContain('name="sidebar.item"')
    for (const forbidden of [
      "DesktopUpdateFooterIndicator",
      "ADMIN_USERS",
      "ADMIN_DEVICES",
      "ADMIN_AUDIT",
      "SidebarOrchesDrillPane",
      "SidebarDeviceDrillPane",
      "SidebarNewChatTopItem",
    ]) {
      expect(sidebarSrc, `workbench-sidebar.tsx must not back-import ${forbidden}`).not.toContain(forbidden)
    }

    const sidePanelSrc = stripComments(readFileSync(path.join(root, "components/conversation/side-panel.tsx"), "utf8"))
    expect(sidePanelSrc).toContain('name="sidepanel.view"')
    expect(sidePanelSrc).toContain('name="sidepanel.toolbar.actions"')
    for (const forbidden of [
      "SideBrowserView",
      "SubagentPanelView",
      "PanelNewTab",
      "ChangesTab",
      "ConversationTerminal",
      "FileBrowser",
      "FilePreview",
    ]) {
      expect(
        sidePanelSrc,
        `side-panel.tsx must not directly import/render ${forbidden}`,
      ).not.toMatch(new RegExp(`\\b${forbidden}\\b`))
    }

    // Freeze remaining @/components/desktop/* imports outside components/desktop/ & lib/plugins/.
    // New Desktop UI MUST be contributed through lib/plugins/desktop-host-plugin.tsx via Slots.
    const allowedDesktopImporters = new Set([
      "components/web-providers.tsx",
      "components/sign-in/sign-in-flow.tsx",
      "components/workbench/device-lan-settings.tsx",
      "components/workbench/device-settings-dialog.tsx",
      "components/workbench/settings-about.tsx",
      "components/workbench/workbench-shell.tsx", // useDesktopUpdate hook only
      "components/workbench/workbench-sidebar.tsx", // useDesktopUpdate hook only
    ])
    const allUiFiles = [
      ...walk(path.join(root, "app"), [".ts", ".tsx"]),
      ...walk(path.join(root, "components"), [".ts", ".tsx"]),
    ]
    expect(allUiFiles.length).toBeGreaterThan(40)

    const desktopImportOffenders: string[] = []
    for (const file of allUiFiles) {
      const rel = path.relative(root, file).replace(/\\/g, "/")
      if (rel.startsWith("components/desktop/") || allowedDesktopImporters.has(rel)) continue
      const src = readFileSync(file, "utf8")
      if (/from\s+["']@\/components\/desktop\//.test(src)) {
        desktopImportOffenders.push(
          `${rel}: direct @/components/desktop/* import forbidden — contribute Desktop UI via lib/plugins/desktop-host-plugin.tsx & Slots`,
        )
      }
    }
    expect(desktopImportOffenders).toEqual([])
  })

  it("Guard 3: Repo-wide Cordis Service subclasses never use ES #private fields, and slot-contracts.ts stays pure types", () => {
    const allSourceFiles = [
      ...walk(path.join(root, "app"), [".ts", ".tsx"]),
      ...walk(path.join(root, "components"), [".ts", ".tsx"]),
      ...walk(path.join(root, "lib"), [".ts", ".tsx"]),
    ]
    expect(allSourceFiles.length).toBeGreaterThan(100)

    const serviceFiles = allSourceFiles.filter((file) =>
      /\bextends\s+Service\b/.test(readFileSync(file, "utf8")),
    )
    expect(serviceFiles.length).toBeGreaterThan(0)

    const offenders: string[] = []
    for (const file of serviceFiles) {
      const src = readFileSync(file, "utf8")
      const rel = path.relative(root, file).replace(/\\/g, "/")
      if (/(?:^\s*(?:readonly\s+)?#[a-zA-Z_]|this\.#[a-zA-Z_])/m.test(src)) {
        offenders.push(`${rel}: Cordis Service subclass uses ES #private field (use TypeScript private _ instead)`)
      }
    }
    expect(offenders).toEqual([])

    // slot-contracts.ts must stay pure type declarations (zero component runtime imports, zero hooks,
    // zero render* callback pass-through closures, and every *SlotProps interface <= 8 fields).
    const contractsSrc = stripComments(readFileSync(path.join(root, "lib/plugins/slot-contracts.ts"), "utf8"))
    expect(contractsSrc).toContain('declare module "@/lib/kernel/slots/types"')
    expect(contractsSrc).not.toMatch(/import\s+(?!type\b)[^;]+from\s+["']@\/components\//)
    expect(contractsSrc).not.toMatch(/\buse(?:State|Effect|Memo|Callback|Ref)\s*\(/)
    expect(contractsSrc).not.toMatch(/\brender[A-Z][a-zA-Z0-9]*\s*\??:/)

    const slotPropsMatches = [...contractsSrc.matchAll(/export interface ([A-Za-z0-9_]+SlotProps)\s*\{([\s\S]*?)\n\}/g)]
    expect(slotPropsMatches.length).toBeGreaterThanOrEqual(8)
    const widePropOffenders: string[] = []
    for (const match of slotPropsMatches) {
      const name = match[1]!
      const body = match[2]!
      const fieldCount = body
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => /^(?:readonly\s+)?[a-zA-Z_][a-zA-Z0-9_]*\??\s*:/.test(line)).length
      if (fieldCount > 8) {
        widePropOffenders.push(`${name} has ${fieldCount} fields (max 8 — move shared state into Context or ObservableStore)`)
      }
    }
    expect(widePropOffenders).toEqual([])
  })

  it("Guard 4: Strict one-way kernel DAG, browser-safe meshcall everywhere, and mobile-embed bundle isolation", () => {
    const kernelFiles = walk(path.join(root, "lib/kernel"), [".ts", ".tsx"])
    expect(kernelFiles.length).toBeGreaterThan(4)

    const offenders: string[] = []
    for (const file of kernelFiles) {
      const rel = path.relative(root, file).replace(/\\/g, "/")
      const src = readFileSync(file, "utf8")
      if (/from\s+["']@\/(?:components|app|lib\/plugins|lib\/state)\//.test(src)) {
        offenders.push(`${rel}: lib/kernel must never import from @/components, @/app, @/lib/plugins, or @/lib/state`)
      }
    }

    // Repo-wide browser check: zero Node-only meshcall / meshcall/cordis imports and zero bare
    // crypto.randomUUID / crypto.subtle calls (HTTP LAN mode non-secure context safety)
    const allowedSubtleFiles = new Set(["lib/crypto/sha256.ts", "lib/crypto/webcrypto.ts"])
    const allowedRandomUuidFiles = new Set(["lib/crypto/webcrypto.ts"])
    const allBrowserFiles = [
      ...walk(path.join(root, "app"), [".ts", ".tsx"]),
      ...walk(path.join(root, "components"), [".ts", ".tsx"]),
      ...walk(path.join(root, "lib"), [".ts", ".tsx"]),
    ]
    expect(allBrowserFiles.length).toBeGreaterThan(100)
    for (const file of allBrowserFiles) {
      const rel = path.relative(root, file).replace(/\\/g, "/")
      const src = readFileSync(file, "utf8")
      if (/from\s+["']meshcall(?:\/cordis)?["']/.test(src)) {
        offenders.push(`${rel}: browser code must import meshcall/web or meshcall/cordis/web, never Node meshcall`)
      }
      if (!allowedRandomUuidFiles.has(rel) && /\bcrypto\.randomUUID\b/.test(src)) {
        offenders.push(`${rel}: use randomUuid() from @/lib/crypto/webcrypto instead of bare crypto.randomUUID`)
      }
      if (!allowedSubtleFiles.has(rel) && /\bcrypto\.subtle\b/.test(src)) {
        offenders.push(`${rel}: use @/lib/crypto/webcrypto helpers instead of bare crypto.subtle`)
      }
    }

    // Core reactive primitives must stay 100% React-free (type-only import permitted in registry.ts)
    const registrySrc = readFileSync(path.join(root, "lib/kernel/slots/registry.ts"), "utf8")
    expect(registrySrc).not.toMatch(/import\s+(?!type\b)[^;]+from\s+["']react["']/)
    expect(registrySrc).not.toMatch(/from\s+["']next\//)
    const storeSrc = readFileSync(path.join(root, "lib/kernel/store.ts"), "utf8")
    expect(storeSrc).not.toMatch(/from\s+["']next\//)

    // Mobile-embed shared plugins must never drag in Desktop, Vault, or Assistant/Orches modules
    for (const rel of [
      "lib/plugins/builtin-sidepanel-slots.tsx",
      "lib/plugins/mobile-embed-host-plugin.tsx",
      "lib/plugins/mobile-bridge-host-plugin.ts",
    ]) {
      const src = readFileSync(path.join(root, rel), "utf8")
      if (/from\s+["']@\/(?:components\/desktop|lib\/storage\/idb|lib\/state\/account-providers-context|lib\/plugins\/desktop-host-plugin)/.test(src)) {
        offenders.push(`${rel}: mobile-embed plugin must not import Desktop, IDB Vault, or Account Providers modules`)
      }
    }

    // Generated web Cordis glue must point strictly at browser-safe meshcall/cordis/web
    const cordisGlueSrc = readFileSync(path.join(root, "lib/generated/cordis.ts"), "utf8")
    expect(cordisGlueSrc).toContain('from "meshcall/cordis/web"')
    expect(cordisGlueSrc).not.toContain('from "meshcall/cordis"')

    // Production consumption check (Phase 3): ObservableStore + useStore, HostEnvironmentService,
    // and lib/generated/cordis.ts + meshcall/cordis/web MUST be wired into real non-test production code.
    const kernelServiceFiles = walk(path.join(root, "lib/kernel/services"), [".ts", ".tsx"])
    expect(kernelServiceFiles.length).toBeGreaterThanOrEqual(5)
    const stateFiles = walk(path.join(root, "lib/state"), [".ts", ".tsx"])
    expect(stateFiles.length).toBeGreaterThanOrEqual(3)
    const prodDomainCorpus = [...kernelServiceFiles, ...stateFiles]
      .map((f) => readFileSync(f, "utf8"))
      .join("\n")
    expect(prodDomainCorpus).toContain("ObservableStore")
    expect(prodDomainCorpus).toContain("useStore")
    expect(prodDomainCorpus).toContain("hostEnv")
    expect(prodDomainCorpus).toContain('@/lib/generated/cordis')
    expect(prodDomainCorpus).toContain('from "meshcall/cordis/web"')
    expect(prodDomainCorpus).toContain("MeshCallRpcService")
    expect(prodDomainCorpus).toContain("registerTargetedRpcPlugins")

    // Incremental per-device watch invariant: workbench-provider.tsx must delegate to
    // createDeviceWatchController and never regress to a single watchedDevicesKey full-abort loop.
    const workbenchProviderSrc = stripComments(
      readFileSync(path.join(root, "lib/state/workbench-provider.tsx"), "utf8"),
    )
    expect(workbenchProviderSrc).toContain("createDeviceWatchController")
    expect(workbenchProviderSrc).not.toContain("watchedDevicesKey")

    expect(offenders).toEqual([])
  })

  it("Guard 5: Live Slot registry integrity — built-in & host plugins mount cleanly with zero silent ID collisions and full teardown", async () => {
    // 1. Web + Desktop kernel bundle
    const desktopKernel = createWebKernel({ mode: "desktop" })
    const seenIds = new Set<string>()
    const origRegister = desktopKernel.slots.register.bind(desktopKernel.slots)
    const collisions: string[] = []
    desktopKernel.slots.register = ((spec: { name: string; id?: string; key?: string }, component: never) => {
      const entryId = spec.key ?? spec.id ?? "<anonymous>"
      const key = `${spec.name}::${entryId}`
      if (seenIds.has(key)) collisions.push(key)
      seenIds.add(key)
      return origRegister(spec as never, component)
    }) as typeof desktopKernel.slots.register

    registerBuiltinWebSlots(desktopKernel.slots)
    const desktopHandle = await desktopKernel.usePlugin(DesktopHostPlugin)

    expect(collisions).toEqual([])
    expect(seenIds.size).toBeGreaterThanOrEqual(20)
    const viewKeys = desktopKernel.slots.getEntries("sidepanel.view").map((e) => e.key).sort()
    expect(viewKeys).toEqual(["blank", "browser", "diff", "file", "files", "subagent", "terminal"])
    const drillEntries = desktopKernel.slots.getEntries("sidebar.drill.pane")
    expect(drillEntries.map((e) => e.key).sort()).toEqual(["admin", "device"])
    for (const entry of drillEntries) {
      expect(typeof entry.meta.matchRoute).toBe("function")
      expect(typeof entry.meta.isAvailable).toBe("function")
    }
    expect(desktopKernel.slots.getEntries("sidebar.nav.top").map((e) => e.id)).toEqual([
      "new-conversation",
      "groups",
      "orches",
      "drive",
      "mobile-connect",
    ])
    expect(desktopKernel.slots.getEntries("shell.overlays").length).toBeGreaterThanOrEqual(3)
    expect(desktopKernel.slots.getEntries("settings.general.groups").length).toBeGreaterThanOrEqual(2)
    expect(desktopKernel.slots.getEntries("sidebar.footer.indicator").length).toBeGreaterThanOrEqual(1)

    await desktopHandle.dispose()
    expect(desktopKernel.slots.getEntries("shell.overlays")).toHaveLength(0)
    expect(desktopKernel.slots.getEntries("settings.general.groups")).toHaveLength(0)
    expect(desktopKernel.slots.getEntries("sidebar.footer.indicator")).toHaveLength(0)
    await desktopKernel.dispose()

    // 2. Mobile-embed kernel bundle (toolbar override priority + clean fallback on dispose)
    const mobileKernel = createWebKernel({ mode: "mobile-embed" })
    registerBuiltinSidePanelSlots(mobileKernel.slots)
    const defaultToolbarId = mobileKernel.slots.getSingle("sidepanel.toolbar.actions")?.id
    expect(defaultToolbarId).toBe("default-web")

    const mobileHandle = await mobileKernel.usePlugin(MobileEmbedHostPlugin)
    expect(mobileKernel.slots.getSingle("sidepanel.toolbar.actions")?.id).toBe("mobile-embed-toolbar")
    await mobileHandle.dispose()
    expect(mobileKernel.slots.getSingle("sidepanel.toolbar.actions")?.id).toBe(defaultToolbarId)

    // 3. Host Capability Plugins mount & clean teardown (MockHostPlugin + MobileBridgeHostPlugin)
    let injectedAllSix = false
    const consumerFiber = mobileKernel.ctx.inject(
      ["hostHttp", "hostRpc", "hostUi", "hostMirror", "hostCapabilities", "hostWorkspace"],
      (c) => {
        injectedAllSix = Boolean(
          c.hostHttp &&
            c.hostRpc &&
            c.hostUi &&
            c.hostMirror &&
            c.hostCapabilities &&
            c.hostWorkspace,
        )
      },
    )
    const mockHostHandle = await mobileKernel.usePlugin(MockHostPlugin, { mode: "web" })
    await Promise.resolve()
    expect(mobileKernel.host.currentBundle).not.toBeNull()
    expect(injectedAllSix).toBe(true)
    await mockHostHandle.dispose()
    expect(mobileKernel.host.currentBundle).toBeNull()
    await consumerFiber.dispose()

    const bridge = new MobileBridge({ window: null, transport: "ios", send: () => undefined })
    const bridgeHostHandle = await mobileKernel.usePlugin(MobileBridgeHostPlugin, { bridge })
    expect(mobileKernel.host.currentBundle).not.toBeNull()
    await bridgeHostHandle.dispose()
    expect(mobileKernel.host.currentBundle).toBeNull()
    await mobileKernel.dispose()
  })

  it("Guard 6: Ratchet file-size caps & global no-new-mega-files wall prevent monolith regression", () => {
    // 6a. Refactored shells stay locked at their post-refactor ceilings
    const refactoredShellCaps: ReadonlyArray<readonly [string, number]> = [
      ["components/conversation/side-panel.tsx", 720],
      ["components/workbench/workbench-shell.tsx", 660],
      ["components/workbench/settings-dialog.tsx", 1220],
    ]
    const violations: string[] = []
    for (const [rel, maxLines] of refactoredShellCaps) {
      const actual = readFileSync(path.join(root, rel), "utf8").split("\n").length
      if (actual > maxLines) {
        violations.push(`${rel}: ${actual} lines exceeds refactored shell cap of ${maxLines}`)
      }
    }

    // 6b. Every file under lib/kernel/ (<= 350L) and lib/plugins/ (<= 450L) stays small & cohesive
    const kernelFiles = walk(path.join(root, "lib/kernel"), [".ts", ".tsx"])
    const pluginFiles = walk(path.join(root, "lib/plugins"), [".ts", ".tsx"])
    expect(kernelFiles.length).toBeGreaterThan(4)
    expect(pluginFiles.length).toBeGreaterThan(3)
    for (const file of kernelFiles) {
      const rel = path.relative(root, file).replace(/\\/g, "/")
      const lines = readFileSync(file, "utf8").split("\n").length
      if (lines > 350) {
        violations.push(`${rel}: ${lines} lines exceeds lib/kernel/ module cap of 350`)
      }
    }
    for (const file of pluginFiles) {
      const rel = path.relative(root, file).replace(/\\/g, "/")
      const lines = readFileSync(file, "utf8").split("\n").length
      if (lines > 450) {
        violations.push(`${rel}: ${lines} lines exceeds lib/plugins/ module cap of 450`)
      }
    }

    // 6c. Global "no new mega-file" ratchet across app/, components/, lib/ (max 1,000 lines for new files).
    // Pre-existing legacy files > 1,000 lines are frozen below; lower or remove entries as each is refactored!
    const NEW_FILE_MAX_LINES = 1000
    const legacyCeilings = new Map<string, number>([
      ["components/workbench/workbench-sidebar.tsx", 1870],
      ["app/(workbench)/sessions/[deviceId]/[sessionId]/page.tsx", 2100],
      ["lib/state/workbench-provider.tsx", 1780],
      ["lib/api/control-http.ts", 2400],
      ["components/workbench/file-browser.tsx", 2300],
      ["app/(workbench)/devices/[deviceId]/page.tsx", 2300],
      ["components/conversation/side-browser-view.tsx", 2000],
      ["components/workbench/agent-models.tsx", 1900],
      ["lib/types/v3.ts", 1850],
      ["components/workbench/device-settings-dialog.tsx", 1800],
      ["lib/workbench/tree.ts", 1650],
      ["components/conversation/tool-summary.ts", 1550],
      ["lib/mesh/device-tunnel.ts", 1500],
      ["components/conversation/panel-new-tab.tsx", 1500],
      ["components/workbench/model-gateway-apply-dialog.tsx", 1500],
      ["components/conversation/config-pickers.tsx", 1500],
      ["components/workbench/media-file-viewers.tsx", 1450],
      ["components/mobile-embed/embed-chat-view.tsx", 1450],
      ["lib/storage/idb.ts", 1400],
      ["components/mobile-embed/embed-device-view.tsx", 1400],
      ["components/workbench/agent-settings-dialog.tsx", 1400],
      ["components/workbench/model-profile-editor.tsx", 1350],
      ["lib/mobile-embed/mock-harness.ts", 1350],
      ["components/workbench/device-lan-settings.tsx", 1350],
      ["components/workbench/onboarding-dialog.tsx", 1300],
      ["components/conversation/steps.tsx", 1250],
      ["lib/drive/transfers-context.tsx", 1250],
      ["components/workbench/settings-dialog.tsx", 1220],
      ["lib/mobile-embed/bridge.ts", 1200],
      ["components/orches/orches-cli-landing.tsx", 1200],
      ["components/conversation/thread.tsx", 1200],
      ["lib/aap/timeline-adapter.ts", 1150],
      ["lib/mesh/tunnel/device-api.ts", 1150],
      ["components/conversation/composer.tsx", 1150],
      ["components/conversation/approval-dock.tsx", 1100],
      ["lib/workbench/project-list-state.ts", 1100],
      ["app/(workbench)/admin/page.tsx", 1100],
      ["lib/providers/gateway.ts", 1100],
      ["components/conversation/mention-editor.tsx", 1050],
      ["lib/telemetry/client-telemetry.ts", 1050],
      ["components/admin/telemetry-insights-section.tsx", 1050],
    ])
    const pureDataPattern = /^(?:lib\/locales\/|lib\/help\/content-|lib\/generated\/)/
    const allSrc = [
      ...walk(path.join(root, "app"), [".ts", ".tsx"]),
      ...walk(path.join(root, "components"), [".ts", ".tsx"]),
      ...walk(path.join(root, "lib"), [".ts", ".tsx"]),
    ]
    expect(allSrc.length).toBeGreaterThan(100)

    for (const file of allSrc) {
      const rel = path.relative(root, file).replace(/\\/g, "/")
      if (pureDataPattern.test(rel)) continue
      const lines = readFileSync(file, "utf8").split("\n").length
      const cap = legacyCeilings.get(rel) ?? NEW_FILE_MAX_LINES
      if (lines > cap) {
        violations.push(
          `${rel}: ${lines} lines exceeds ratchet cap of ${cap} — extract a focused sibling module or Cordis plugin instead of bloating this file`,
        )
      }
    }

    expect(violations).toEqual([])
  })

  it("Guard 7: Forbids business tests from grepping component/app/lib/hooks source strings via readFileSync (0 whitelist)", () => {
    const testFiles = walk(path.join(root, "tests"), [".ts", ".tsx"]).filter((f) =>
      /\.test\.tsx?$/.test(f),
    )
    expect(testFiles.length).toBeGreaterThan(80)

    // Only static architecture, design-system, channel-isolation, and docs-completeness guards may read source files.
    const staticGuardAllowlist = new Set([
      "tests/architecture-guard.test.ts",
      "tests/design-discipline.test.ts",
      "tests/alpha-channel.test.ts",
      "tests/help-docs.test.ts",
    ])

    const sourcePathRefRe =
      /["'`](?:\.\.\/)?(?:app|components|lib\/(?!generated\/)|hooks)\/|["'`](?:app|components|lib|hooks)["'`]\s*,\s*["'`](?!generated["'`])/

    const offenders: string[] = []
    for (const file of testFiles) {
      const rel = path.relative(root, file).replace(/\\/g, "/")
      if (staticGuardAllowlist.has(rel)) continue
      const stripped = stripComments(readFileSync(file, "utf8"))
      const importsFs = /\bfrom\s+["']node:fs["']|\bimport\s*\(\s*["']node:fs["']\s*\)/.test(stripped)
      if (!importsFs || !/\breadFile(?:Sync)?\s*\(/.test(stripped)) continue
      if (!sourcePathRefRe.test(stripped)) continue

      offenders.push(
        `${rel}: business test reads app/components/lib/hooks source via readFileSync — test observable runtime behavior with happy-dom + @testing-library/react or pure unit tests instead`,
      )
    }

    expect(offenders).toEqual([])
  })

  it("Guard 8: Migrated Host Capability modules (Cloud Drive, Mobile Providers, Device/Orches Panels & Transfers) have zero hard useWorkbench() coupling", () => {
    const driveFiles = walk(path.join(root, "components/drive"), [".ts", ".tsx"])
    expect(driveFiles.length).toBeGreaterThanOrEqual(8)

    const pilotFiles = [
      ...driveFiles,
      path.join(root, "app/(workbench)/drive/page.tsx"),
      path.join(root, "components/mobile-embed/embed-chat-view.tsx"),
      path.join(root, "components/mobile-embed/embed-panel-view.tsx"),
      path.join(root, "components/mobile-embed/embed-device-view.tsx"),
      path.join(root, "components/mobile-embed/embed-device-settings-view.tsx"),
      path.join(root, "components/mobile-embed/embed-drive-view.tsx"),
      path.join(root, "components/mobile-embed/embed-providers-view.tsx"),
      path.join(root, "components/mobile-embed/account-providers-context-stub.ts"),
      path.join(root, "lib/workbench/device-info.ts"),
      path.join(root, "lib/drive/transfers-context.tsx"),
      path.join(root, "components/workbench/device-share-panel.tsx"),
      path.join(root, "components/workbench/device-previews-panel.tsx"),
      path.join(root, "components/conversation/side-browser-view.tsx"),
      path.join(root, "components/workbench/device-settings-signpost.tsx"),
      path.join(root, "components/workbench/account-providers-settings.tsx"),
      path.join(root, "components/workbench/agent-settings-dialog.tsx"),
      path.join(root, "components/workbench/telemetry-settings-card.tsx"),
      path.join(root, "components/workbench/device-lan-settings.tsx"),
      path.join(root, "components/desktop/pending-pairings-list.tsx"),
      path.join(root, "components/orches/orches-cli-landing.tsx"),
      path.join(root, "components/orches/remote-orches-devices.tsx"),
      path.join(root, "components/workbench/device-settings-dialog.tsx"),
    ]
    expect(pilotFiles.length).toBeGreaterThanOrEqual(30)

    const migratedDriveBridgeFree = new Set([
      "components/drive/drive-browser.tsx",
      "components/drive/drive-move-dialog.tsx",
      "components/drive/drive-preview.tsx",
      "components/drive/drive-share-link-dialog.tsx",
      "lib/drive/transfers-context.tsx",
    ])
    const noDirectControlShareHttp = new Set([
      "components/workbench/device-share-panel.tsx",
      "components/workbench/device-settings-dialog.tsx",
    ])
    const offenders: string[] = []
    for (const file of pilotFiles) {
      const rel = path.relative(root, file).replace(/\\/g, "/")
      const src = stripComments(readFileSync(file, "utf8"))
      if (/\buseWorkbench\b/.test(src)) {
        offenders.push(`${rel}: migrated module must use Host Capability hooks (useHostHttp/useHostRpc/useHostUi/useHostMirror/useHostWorkspace), never hard useWorkbench()`)
      }
      if (migratedDriveBridgeFree.has(rel) && /\bisNativeMobileBridgeActive\b/.test(src)) {
        offenders.push(`${rel}: migrated Drive module must not branch on isNativeMobileBridgeActive(); use useHostUi() / useHostCapability()`)
      }
      if (
        rel === "lib/drive/transfers-context.tsx" &&
        (/\bNEXT_PUBLIC_AA_MOBILE_EMBED\b/.test(src) || /\buseRouter\b/.test(src))
      ) {
        offenders.push(`${rel}: must use useHostCapability("http.sse") & useHostUi().navigate, never NEXT_PUBLIC_AA_MOBILE_EMBED or useRouter()`)
      }
      if (
        noDirectControlShareHttp.has(rel) &&
        /\bfrom\s+["']@\/lib\/api\/control-http["']/.test(src)
      ) {
        offenders.push(`${rel}: must use createHostDeviceSharesClient(useHostHttp()), never raw @/lib/api/control-http`)
      }
    }
    expect(offenders).toEqual([])
  })

  it("Guard 9: Entire mobile-embed transitive import graph (BFS) has zero hard useWorkbench() or WorkbenchContext coupling", () => {
    const mobileEmbedDir = path.join(root, "components/mobile-embed")
    const embedViewEntries = readdirSync(mobileEmbedDir)
      .filter((name) => /^embed-.*\.tsx$/.test(name))
      .map((name) => path.join(mobileEmbedDir, name))
    expect(embedViewEntries.length).toBeGreaterThanOrEqual(7)

    const entryPoints = [
      path.join(root, "app/embed/page.tsx"),
      path.join(mobileEmbedDir, "mobile-embed-providers.tsx"),
      ...embedViewEntries,
    ]

    // Mirrors `next.config.ts` `AA_MOBILE_EMBED=1` `turbopack.resolveAlias` entries.
    const mobileEmbedAliases: Readonly<Record<string, string>> = {
      "@/components/web-providers": path.join(mobileEmbedDir, "web-providers-stub.tsx"),
      "@/lib/state/account-providers-context": path.join(
        mobileEmbedDir,
        "account-providers-context-stub.ts",
      ),
      "@/lib/storage/idb": path.join(mobileEmbedDir, "vault-stub.ts"),
      "@/lib/storage/vault": path.join(mobileEmbedDir, "vault-stub.ts"),
      "meshcall/web": path.join(mobileEmbedDir, "meshcall-web-stub.ts"),
    }

    const resolveTsFile = (basePath: string): string | null => {
      const candidates = [
        basePath,
        `${basePath}.ts`,
        `${basePath}.tsx`,
        path.join(basePath, "index.ts"),
        path.join(basePath, "index.tsx"),
      ]
      for (const candidate of candidates) {
        if (existsSync(candidate) && statSync(candidate).isFile()) {
          if (candidate.endsWith(".ts") || candidate.endsWith(".tsx")) {
            return path.resolve(candidate)
          }
          return null
        }
      }
      return null
    }

    const extractSpecifiers = (code: string): string[] => {
      const specs: string[] = []
      // Static runtime imports/re-exports (skip erased `import type` / `export type` statements).
      const staticRe =
        /(?:^|\n)\s*(?:import|export)\s+(?!type\b)(?:([\s\S]*?)\s+from\s+)?["']([^"']+)["']/g
      for (const match of code.matchAll(staticRe)) {
        const clause = match[1]?.trim() ?? ""
        const spec = match[2]
        if (!spec) continue
        // Skip inline all-type named imports/exports like `import { type Foo, type Bar } from "..."`
        if (clause.startsWith("{") && clause.endsWith("}")) {
          const items = clause
            .slice(1, -1)
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
          if (items.length > 0 && items.every((item) => /^type\s+/.test(item))) {
            continue
          }
        }
        specs.push(spec)
      }
      // Dynamic `import("...")` (e.g. `next/dynamic(() => import(...))`)
      for (const match of code.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)) {
        if (match[1]) specs.push(match[1])
      }
      return specs
    }

    const visited = new Set<string>()
    const queue: string[] = entryPoints.map((p) => path.resolve(p))
    while (queue.length > 0) {
      const current = queue.shift()!
      if (visited.has(current)) continue
      if (!existsSync(current) || !statSync(current).isFile()) continue
      visited.add(current)

      const src = stripComments(readFileSync(current, "utf8"))
      for (const spec of extractSpecifiers(src)) {
        let target: string | null = null
        if (mobileEmbedAliases[spec]) {
          target = path.resolve(mobileEmbedAliases[spec]!)
        } else if (spec.startsWith("@/")) {
          target = resolveTsFile(path.join(root, spec.slice(2)))
        } else if (spec.startsWith("./") || spec.startsWith("../")) {
          target = resolveTsFile(path.resolve(path.dirname(current), spec))
        }
        if (target && !visited.has(target)) {
          queue.push(target)
        }
      }
    }

    expect(visited.size).toBeGreaterThanOrEqual(100)

    const offenders: string[] = []
    for (const file of visited) {
      const rel = path.relative(root, file).replace(/\\/g, "/")
      if (rel === "lib/state/workbench-context.tsx") continue
      const src = stripComments(readFileSync(file, "utf8"))
      if (/\buseWorkbench\s*\(/.test(src)) {
        offenders.push(`${rel}: mobile-embed reachable file must never call hard useWorkbench() (use Host Capability hooks or useOptionalWorkbench())`)
      }
      if (/\bWorkbenchContext\b/.test(src)) {
        offenders.push(`${rel}: mobile-embed reachable file must never reference WorkbenchContext`)
      }
    }

    const providersSrc = stripComments(
      readFileSync(path.join(mobileEmbedDir, "mobile-embed-providers.tsx"), "utf8"),
    )
    expect(providersSrc).not.toMatch(/\bWorkbenchContext\b/)
    expect(providersSrc).not.toMatch(/\buseWorkbench\b/)
    expect(providersSrc).not.toMatch(/from\s+["']@\/lib\/storage\/idb["']/)

    expect(offenders).toEqual([])
  })
})
