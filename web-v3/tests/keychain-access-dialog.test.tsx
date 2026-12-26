// @vitest-environment happy-dom

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

import {
  KeychainAccessDialog,
  KeychainAccessDialogBody,
  KeychainAccessDialogView,
} from "@/components/desktop/keychain-access-dialog"
import { setLocale } from "@/components/i18n-provider"
import { Dialog } from "@/components/ui/dialog"
import { enV3 } from "@/lib/locales/en-v3"
import { zhCNV3 } from "@/lib/locales/zh-CN-v3"
import type { DesktopKeychainNoticeState } from "@/lib/platform/desktop"

afterEach(() => {
  cleanup()
  delete (window as unknown as { aaDesktop?: unknown }).aaDesktop
})

describe("KeychainAccessDialog", () => {
  it("renders nothing when idle and renders exact macOS Keychain guidance in prompting & authorizing states", () => {
    setLocale("zh-CN")
    const idleView = render(<KeychainAccessDialogView state="idle" onContinue={() => undefined} />)
    expect(idleView.container.innerHTML).toBe("")
    idleView.unmount()

    render(
      <Dialog open>
        <KeychainAccessDialogBody authorizing={false} onContinue={() => undefined} />
      </Dialog>
    )
    expect(screen.getByText("访问系统加密钥匙链")).toBeTruthy()
    expect(
      screen.getByText(
        "我们为了保护你的凭证安全，将把你的密钥存储在系统的加密钥匙链中。请始终允许我们访问你的钥匙链。"
      )
    ).toBeTruthy()
    expect(screen.getByRole("button", { name: "知道了，继续" })).toBeTruthy()
    cleanup()

    render(
      <Dialog open>
        <KeychainAccessDialogBody authorizing={true} onContinue={() => undefined} />
      </Dialog>
    )
    const authBtn = screen.getByRole("button", { name: /请在系统弹窗中选择「始终允许」/ }) as HTMLButtonElement
    expect(authBtn.disabled).toBe(true)
  })

  it("stays silent on non-macOS Desktop platforms and drives interactive macOS Keychain authorization lifecycle", async () => {
    setLocale("zh-CN")
    let listener: ((next: DesktopKeychainNoticeState) => void) | null = null
    const acknowledge = vi.fn(async () => undefined)

    // 1. Non-macOS (win32) never subscribes or shows the macOS Keychain notice dialog.
    ;(window as unknown as { aaDesktop?: unknown }).aaDesktop = {
      platform: "win32",
      secureStore: {
        getKeychainNoticeState: vi.fn(async () => "prompting" as DesktopKeychainNoticeState),
        onKeychainNotice: vi.fn((cb: (next: DesktopKeychainNoticeState) => void) => {
          listener = cb
          return () => {
            listener = null
          }
        }),
        acknowledgeKeychainNotice: acknowledge,
      },
    }

    const winView = render(<KeychainAccessDialog />)
    await act(async () => {
      await Promise.resolve()
    })
    expect(document.body.textContent).not.toContain("访问系统加密钥匙链")
    expect(listener).toBeNull()
    winView.unmount()

    // 2. macOS (darwin) fetches initial state, renders notice, acknowledges on click, and hides on idle.
    ;(window as unknown as { aaDesktop?: unknown }).aaDesktop = {
      platform: "darwin",
      secureStore: {
        getKeychainNoticeState: vi.fn(async () => "prompting" as DesktopKeychainNoticeState),
        onKeychainNotice: vi.fn((cb: (next: DesktopKeychainNoticeState) => void) => {
          listener = cb
          return () => {
            listener = null
          }
        }),
        acknowledgeKeychainNotice: acknowledge,
      },
    }

    render(<KeychainAccessDialog />)
    const continueBtn = await waitFor(() => screen.getByRole("button", { name: "知道了，继续" }))
    fireEvent.click(continueBtn)

    expect(acknowledge).toHaveBeenCalledTimes(1)
    const authorizingBtn = screen.getByRole("button", {
      name: /请在系统弹窗中选择「始终允许」/,
    }) as HTMLButtonElement
    expect(authorizingBtn.disabled).toBe(true)

    act(() => {
      listener?.("idle")
    })
    await waitFor(() => {
      expect(document.body.textContent).not.toContain("访问系统加密钥匙链")
    })

    // Locale parity across all Keychain notice keys
    for (const key of [
      "desktop.keychainNoticeTitle",
      "desktop.keychainNoticeBody",
      "desktop.keychainNoticeTip",
      "desktop.keychainNoticeContinue",
      "desktop.keychainNoticeAuthorizing",
    ] as const) {
      expect(zhCNV3[key]).toBeTruthy()
      expect(enV3[key]).toBeTruthy()
    }
  })
})
