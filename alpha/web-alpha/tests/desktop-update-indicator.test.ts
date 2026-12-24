import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

import { resolveDesktopUpdateIndicatorModel } from "@/components/desktop/desktop-update-provider"
import type { DesktopUpdateState } from "@/lib/platform/desktop"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

function baseState(patch: Partial<DesktopUpdateState>): DesktopUpdateState {
  return {
    revision: 1,
    currentVersion: "3.0.0-beta.7",
    latestVersion: "3.0.0-beta.8",
    releaseNotes: null,
    releaseDate: null,
    status: "idle",
    mode: "auto",
    source: "feed",
    canAutoInstall: true,
    autoDownload: true,
    allowPrerelease: true,
    ignored: false,
    dialogOpen: false,
    progressPercent: null,
    downloadedBytes: 0,
    totalBytes: null,
    bytesPerSecond: null,
    lastCheckedAt: null,
    error: null,
    errorDetail: null,
    ...patch,
  }
}

describe("Desktop sidebar footer update indicator & release notes", () => {
  it("resolves all 4 visual phases cleanly (available, downloading ring, installing spinner, ready restart)", () => {
    expect(resolveDesktopUpdateIndicatorModel(null)).toBeNull()
    expect(resolveDesktopUpdateIndicatorModel(baseState({ status: "idle" }))).toBeNull()
    expect(resolveDesktopUpdateIndicatorModel(baseState({ status: "upToDate" }))).toBeNull()
    expect(resolveDesktopUpdateIndicatorModel(baseState({ status: "checking" }))).toBeNull()
    expect(resolveDesktopUpdateIndicatorModel(baseState({ status: "available", ignored: true }))).toBeNull()

    expect(resolveDesktopUpdateIndicatorModel(baseState({ status: "available", ignored: false }))).toEqual({
      phase: "available",
      version: "3.0.0-beta.8",
      progressPercent: null,
    })

    expect(
      resolveDesktopUpdateIndicatorModel(baseState({ status: "downloading", progressPercent: 42 }))
    ).toEqual({
      phase: "downloading",
      version: "3.0.0-beta.8",
      progressPercent: 42,
    })

    // Computes percentage from bytes when explicit progressPercent is null.
    expect(
      resolveDesktopUpdateIndicatorModel(
        baseState({ status: "downloading", downloadedBytes: 25_000_000, totalBytes: 100_000_000 })
      )
    ).toEqual({
      phase: "downloading",
      version: "3.0.0-beta.8",
      progressPercent: 25,
    })

    // 100% downloaded while verifying/staging transitions smoothly to the installing spinner phase.
    expect(
      resolveDesktopUpdateIndicatorModel(baseState({ status: "downloading", progressPercent: 100 }))
    ).toEqual({
      phase: "installing",
      version: "3.0.0-beta.8",
      progressPercent: 100,
    })

    expect(resolveDesktopUpdateIndicatorModel(baseState({ status: "installing" }))).toEqual({
      phase: "installing",
      version: "3.0.0-beta.8",
      progressPercent: 100,
    })

    expect(resolveDesktopUpdateIndicatorModel(baseState({ status: "ready" }))).toEqual({
      phase: "ready",
      version: "3.0.0-beta.8",
      progressPercent: 100,
    })
  })

  it("renders release notes with AnnouncementMarkdown instead of raw whitespace-pre-wrap text", () => {
    const providerSrc = readFileSync(path.join(root, "components/desktop/desktop-update-provider.tsx"), "utf8")
    expect(providerSrc).toContain("<AnnouncementMarkdown")
    expect(providerSrc).toContain('data-update-release-notes=""')
    expect(providerSrc).not.toContain("whitespace-pre-wrap")

    const remoteCardSrc = readFileSync(path.join(root, "components/workbench/device-remote-update-card.tsx"), "utf8")
    expect(remoteCardSrc).toContain("<AnnouncementMarkdown")
    expect(remoteCardSrc).toContain('data-remote-update-release-notes=""')
    expect(remoteCardSrc).not.toContain("whitespace-pre-wrap")
  })

  it("places the compact update indicator inside the sidebar account footer row instead of a separate banner", () => {
    const sidebarSrc = readFileSync(path.join(root, "components/workbench/workbench-sidebar.tsx"), "utf8")
    const desktopPluginSrc = readFileSync(path.join(root, "lib/plugins/desktop-host-plugin.tsx"), "utf8")
    expect(sidebarSrc).toContain('name="sidebar.footer.indicator"')
    expect(sidebarSrc).toContain("useDesktopUpdateIndicatorVisible")
    expect(sidebarSrc).not.toContain("DesktopUpdateBanner")
    expect(desktopPluginSrc).toContain("DesktopUpdateFooterIndicator")
    expect(desktopPluginSrc).toContain('"sidebar.footer.indicator"')
  })

  it("removes the cursive BrandWordmark from the Help Center top bar", () => {
    const helpShellSrc = readFileSync(path.join(root, "components/help/help-shell.tsx"), "utf8")
    expect(helpShellSrc).not.toContain("BrandWordmark")
  })
})
