import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"

import { Dialog } from "@/components/ui/dialog"
import { KeychainAccessDialogBody, KeychainAccessDialogView } from "@/components/desktop/keychain-access-dialog"
import { enV3 } from "@/lib/locales/en-v3"
import { zhCNV3 } from "@/lib/locales/zh-CN-v3"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

describe("KeychainAccessDialog", () => {
  it("renders nothing when idle and renders exact macOS Keychain guidance in prompting & authorizing states", () => {
    expect(renderToStaticMarkup(<KeychainAccessDialogView state="idle" onContinue={() => undefined} />)).toBe("")

    const promptingHtml = renderToStaticMarkup(
      <Dialog open>
        <KeychainAccessDialogBody authorizing={false} onContinue={() => undefined} />
      </Dialog>
    )
    expect(promptingHtml).toContain("访问系统加密钥匙链")
    expect(promptingHtml).toContain(
      "我们为了保护你的凭证安全，将把你的密钥存储在系统的加密钥匙链中。请始终允许我们访问您的钥匙链。"
    )
    expect(promptingHtml).toContain("始终允许")
    expect(promptingHtml).toContain("知道了，继续")

    const authorizingHtml = renderToStaticMarkup(
      <Dialog open>
        <KeychainAccessDialogBody authorizing={true} onContinue={() => undefined} />
      </Dialog>
    )
    expect(authorizingHtml).toContain("请在系统弹窗中选择「始终允许」…")
    expect(authorizingHtml).toContain("disabled")
  })

  it("wires KeychainAccessDialog into DesktopHostSync and maintains zh-CN / en locale parity", () => {
    const hostSync = readFileSync(path.join(root, "components/desktop/desktop-host-sync.tsx"), "utf8")
    expect(hostSync).toContain("<KeychainAccessDialog />")

    const dialogSrc = readFileSync(path.join(root, "components/desktop/keychain-access-dialog.tsx"), "utf8")
    expect(dialogSrc).toContain('bridge.platform !== "darwin"')
    expect(dialogSrc).toContain("disablePointerDismissal")
    expect(dialogSrc).toContain("getKeychainNoticeState")
    expect(dialogSrc).toContain("acknowledgeKeychainNotice")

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
