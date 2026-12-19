import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

describe("Orches pages, workspace, side panel & settings polish contracts", () => {
  it("polishes OrchesCliLanding with desktop top blur (yielding mobile to CollapsedNavBar), animated FAQ, uninstall confirm, and zero flicker", () => {
    const src = fs.readFileSync(path.join(ROOT, "components/orches/orches-cli-landing.tsx"), "utf8")
    expect(src).toContain('<ProgressiveBlur direction="top" variant="regular" className="z-10 hidden md:block" />')
    expect(src).toContain('data-soft-edge-scroller=""')
    expect(src).toContain("hasDesktopCli && cliLoading")
    expect(src).toContain("confirmUninstallCli")
    expect(src).toContain("aa-changelog-details")
    expect(src).toContain("<pre tabIndex={0}")
    expect(src).not.toContain('"Install failed"')
    expect(src).not.toContain('"Uninstall failed"')
    expect(src).not.toContain('"Skill install failed"')
    // Built-in Orches Assistant closing prompt is removed from the landing page while Developer Settings keeps the toggle;
    // the legacy deep-link notice jumps directly to Developer Settings rather than the Orches Cloud settings tab.
    expect(src).not.toContain("assistantFooterTitle")
    expect(src).not.toContain("assistantFooterOffDesc")
    expect(src).not.toContain('openSettings("orches")')
    expect(src).toContain('openSettings("developer")')
    // EmbedOrchesView wraps OrchesCliLanding in `.aa-mobile-embed-page`, which already applies
    // `--aa-inset-top`, `--aa-inset-bottom`, and 20px/24px horizontal safe-area gutters.
    // Re-applying `--aa-inset-top` inside OrchesCliLanding doubles the top blank gap on iOS & Android.
    expect(src).not.toContain("pt-[calc(var(--aa-inset-top")
    expect(src).toContain('Array.isArray(cliStatus?.skillTargets)')

    const devSrc = fs.readFileSync(path.join(ROOT, "components/workbench/settings-developer.tsx"), "utf8")
    expect(devSrc).toContain("orchesAssistantEnabled")
  })

  it("moves E2EE unlock banner into normal flow with PasswordInput and fixes locked badge label", () => {
    const src = fs.readFileSync(path.join(ROOT, "components/orches/orches-workspace.tsx"), "utf8")
    expect(src).not.toContain("top-[74px]")
    expect(src).toContain("<PasswordInput")
    expect(src).toContain('t("assistant.e2eeLockedBadge")')
    expect(src).toContain("const handleConnectTokens = useCallback(")
  })

  it("preserves unsaved file drafts across tab switches, confirms file deletion, and keeps Save available in Preview", () => {
    const src = fs.readFileSync(path.join(ROOT, "components/orches/orches-side-panel.tsx"), "utf8")
    expect(src).toContain("fileDraftsRef")
    expect(src).toContain("deleteFileTarget")
    expect(src).toContain('t("assistant.fileDeleteConfirmTitle")')
    expect(src).toContain('(mode === "edit" || dirty)')
    expect(src).toContain("title={tabLabel(tab)}")
    expect(src).toContain("sm:opacity-0 sm:group-hover/row:opacity-100")
  })

  it("localizes MCP scopes, surfaces CLI errors + PATH hint, and converges model setup to Model Credentials", () => {
    const src = fs.readFileSync(path.join(ROOT, "components/workbench/orches-settings.tsx"), "utf8")
    expect(src).toContain("MCP_SCOPE_LABELS")
    expect(src).toContain("confirmUninstallCli")
    expect(src).toContain('t("orches.cliStatusFailed")')
    expect(src).toContain("cliStatus.pathExportLine")
    expect(src).toContain("pending={cliBusy}")
    expect(src).toContain('t("providers.orchesSignpostAction")')
    expect(src).not.toContain("assistant.byokAddTitle")

    const editorSrc = fs.readFileSync(
      path.join(ROOT, "components/workbench/model-profile-editor.tsx"),
      "utf8"
    )
    expect(editorSrc).toContain("disabled={removingBusy}")

    const tokens = fs.readFileSync(path.join(ROOT, "components/orches/tokens-connect-controls.tsx"), "utf8")
    expect(tokens).not.toContain("Loader2Icon")
    expect(tokens).toContain('toast.error(t("common.copyFailed"))')
    expect(tokens).toContain('t("assistant.tokensInvalidUrl")')
  })
})
