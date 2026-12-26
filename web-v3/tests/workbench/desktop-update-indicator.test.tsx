// @vitest-environment happy-dom

/**
 * Interactive DOM & unit regression suite for Desktop software updates:
 *  - `resolveDesktopUpdateIndicatorModel` phase derivation across all 4 phases + byte fallback
 *  - Live `WebKernelProvider` + `DesktopHostPlugin` + `DesktopUpdateProvider` mounting
 *    `sidebar.footer.indicator` Slot, reacting to `onState` updates, invoking `openDialog`,
 *    and rendering Markdown release notes through `AnnouncementMarkdown`
 */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import {
  DesktopUpdateProvider,
  resolveDesktopUpdateIndicatorModel,
} from "@/components/desktop/desktop-update-provider"
import { setLocale } from "@/components/i18n-provider"
import { TooltipProvider } from "@/components/ui/tooltip"
import { Slot, useKernelPlugin, WebKernelProvider } from "@/lib/kernel"
import { DesktopHostPlugin } from "@/lib/plugins/desktop-host-plugin"
import type { DesktopUpdateState } from "@/lib/platform/desktop"
import { WorkbenchContext, type WorkbenchContextValue } from "@/lib/state/workbench-context"

afterEach(() => {
  cleanup()
  delete (window as unknown as { aaDesktop?: unknown }).aaDesktop
})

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

function MountDesktopHost() {
  useKernelPlugin(DesktopHostPlugin, true)
  return null
}

function stubWorkbenchValue(): WorkbenchContextValue {
  return {
    activeAccount: null,
    desktopState: null,
    refreshDesktopState: vi.fn(async () => undefined),
  } as unknown as WorkbenchContextValue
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

  it("mounts sidebar.footer.indicator via DesktopHostPlugin, updates live across phases, and renders Markdown release notes", async () => {
    setLocale("en")
    let emitState: ((next: DesktopUpdateState) => void) | null = null
    const openDialog = vi.fn(async () => baseState({ status: "ready", dialogOpen: true }))

    ;(window as unknown as { aaDesktop?: unknown }).aaDesktop = {
      platform: "darwin",
      updates: {
        getState: vi.fn(async () => baseState({ status: "idle" })),
        onState: vi.fn((cb: (next: DesktopUpdateState) => void) => {
          emitState = cb
          return () => {
            emitState = null
          }
        }),
        syncSession: vi.fn(async () => baseState({ status: "idle" })),
        check: vi.fn(async () => baseState({ status: "idle" })),
        download: vi.fn(async () => baseState({ status: "downloading" })),
        cancel: vi.fn(async () => baseState({ status: "available" })),
        install: vi.fn(async () => baseState({ status: "installing" })),
        ignore: vi.fn(async () => baseState({ status: "available", ignored: true })),
        openDialog,
        closeDialog: vi.fn(async () => baseState({ status: "ready", dialogOpen: false })),
        setPreferences: vi.fn(async () => baseState({ status: "idle" })),
        trustUnofficialOrigin: vi.fn(async () => baseState({ status: "idle" })),
      },
    }

    const { container } = render(
      <WebKernelProvider mode="desktop">
        <MountDesktopHost />
        <WorkbenchContext.Provider value={stubWorkbenchValue()}>
          <TooltipProvider>
            <DesktopUpdateProvider>
              <div data-testid="footer-slot">
                <Slot name="sidebar.footer.indicator" />
              </div>
            </DesktopUpdateProvider>
          </TooltipProvider>
        </WorkbenchContext.Provider>
      </WebKernelProvider>
    )

    // Idle state renders no footer update indicator button.
    await waitFor(() => expect(emitState).not.toBeNull())
    expect(container.querySelector("[data-desktop-update-indicator]")).toBeNull()

    // Live state transition -> available -> downloading -> ready.
    act(() => {
      emitState?.(baseState({ revision: 2, status: "available", latestVersion: "3.0.2" }))
    })
    await waitFor(() => {
      expect(container.querySelector('[data-desktop-update-indicator="available"]')).toBeTruthy()
    })

    act(() => {
      emitState?.(
        baseState({ revision: 3, status: "downloading", latestVersion: "3.0.2", progressPercent: 60 })
      )
    })
    await waitFor(() => {
      expect(container.querySelector('[data-desktop-update-indicator="downloading"]')).toBeTruthy()
    })

    act(() => {
      emitState?.(baseState({ revision: 4, status: "ready", latestVersion: "3.0.2" }))
    })
    const readyBtn = await waitFor(() => {
      const el = container.querySelector('[data-desktop-update-indicator="ready"]')
      if (!el) throw new Error("waiting for ready indicator")
      return el
    })
    fireEvent.click(readyBtn)
    expect(openDialog).toHaveBeenCalledTimes(1)

    // Opening the dialog with Markdown release notes renders formatted HTML via AnnouncementMarkdown.
    act(() => {
      emitState?.(
        baseState({
          revision: 5,
          status: "ready",
          latestVersion: "3.0.2",
          dialogOpen: true,
          releaseNotes: "### Highlights\n- Improved **update** stability",
        })
      )
    })

    await waitFor(() => {
      const notes = document.querySelector("[data-update-release-notes]")
      expect(notes).toBeTruthy()
      expect(notes?.querySelector("h3")?.textContent).toContain("Highlights")
      expect(notes?.querySelector("li")?.textContent).toContain("Improved update stability")
      expect(notes?.textContent).not.toContain("###")
      expect(notes?.textContent).not.toContain("**")
    })
    expect(screen.getByText("Highlights")).toBeTruthy()
  })
})
