import { readFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it, vi } from "vitest"

import { validatePortRange } from "@/lib/workbench/port-range"
import { resolvePreviewOpenUrl } from "@/lib/workbench/preview-auth"
import {
  displayBrowserHost,
  extractLoopbackPort,
  normalizeSideBrowserUrl,
} from "@/lib/workbench/side-browser-url"

describe("side-browser URL normalization & loopback extraction", () => {
  it("normalizes ports, localhost, domains, and full URLs", () => {
    expect(normalizeSideBrowserUrl(":3000")).toBe("http://127.0.0.1:3000/")
    expect(normalizeSideBrowserUrl(":5173/app")).toBe("http://127.0.0.1:5173/app")
    expect(normalizeSideBrowserUrl("localhost:8080/api")).toBe("http://localhost:8080/api")
    expect(normalizeSideBrowserUrl("example.com/docs")).toBe("https://example.com/docs")
    expect(normalizeSideBrowserUrl("https://p-abc.preview.v3.agents-anywhere.com")).toBe(
      "https://p-abc.preview.v3.agents-anywhere.com/"
    )
    expect(normalizeSideBrowserUrl("about:blank")).toBe("about:blank")
  })

  it("rejects unsafe protocols and invalid ports", () => {
    expect(() => normalizeSideBrowserUrl("javascript:alert(1)")).toThrow()
    expect(() => normalizeSideBrowserUrl("file:///etc/passwd")).toThrow()
    expect(() => normalizeSideBrowserUrl(":99999")).toThrow()
    expect(() => normalizeSideBrowserUrl("   ")).toThrow()
  })

  it("extracts loopback ports and display host", () => {
    expect(extractLoopbackPort("http://127.0.0.1:3000/dashboard")).toEqual({
      host: "127.0.0.1",
      port: 3000,
    })
    expect(extractLoopbackPort("http://localhost:5173")).toEqual({
      host: "127.0.0.1",
      port: 5173,
    })
    expect(extractLoopbackPort("https://example.com")).toBeNull()
    expect(displayBrowserHost("https://p-abc.preview.v3.agents-anywhere.com/foo")).toBe(
      "p-abc.preview.v3.agents-anywhere.com"
    )
  })
})

describe("port range validation", () => {
  it("accepts valid inclusive ranges and rejects invalid ones", () => {
    expect(validatePortRange(3000, 9999)).toEqual({ min: 3000, max: 9999 })
    expect(validatePortRange(1, 65535)).toEqual({ min: 1, max: 65535 })
    expect(validatePortRange(8080, 8080)).toEqual({ min: 8080, max: 8080 })
    expect(validatePortRange(9000, 3000)).toBeNull()
    expect(validatePortRange(0, 3000)).toBeNull()
    expect(validatePortRange(3000, 70000)).toBeNull()
    expect(validatePortRange(Number.NaN, 3000)).toBeNull()
  })
})

describe("resolvePreviewOpenUrl", () => {
  it("opens public previews directly without issuing an auth code", async () => {
    const issueAuthCode = vi.fn()
    const url = await resolvePreviewOpenUrl({
      preview: {
        preview_id: "pv_pub",
        url: "https://p-pub.preview.v3.agents-anywhere.com",
        visibility: "public",
      },
      serverUrl: "https://v3.agents-anywhere.com/api/control",
      getFreshAccessToken: async () => "tok",
      issueAuthCode,
    })
    expect(url).toBe("https://p-pub.preview.v3.agents-anywhere.com")
    expect(issueAuthCode).not.toHaveBeenCalled()
  })

  it("exchanges a one-time auth code for private previews", async () => {
    const issueAuthCode = vi.fn(async () => ({
      code: "abc12345678",
      redirect_url:
        "https://p-priv.preview.v3.agents-anywhere.com/__aa/auth?code=abc12345678&next=%2F",
      expires_in: 60,
    }))
    const url = await resolvePreviewOpenUrl({
      preview: {
        preview_id: "pv_priv",
        url: "https://p-priv.preview.v3.agents-anywhere.com",
        visibility: "private",
      },
      serverUrl: "https://v3.agents-anywhere.com/api/control",
      getFreshAccessToken: async () => "fresh_tok",
      issueAuthCode,
    })
    expect(issueAuthCode).toHaveBeenCalledWith(
      "https://v3.agents-anywhere.com/api/control",
      "fresh_tok",
      "pv_priv",
      "/"
    )
    expect(url).toBe(
      "https://p-priv.preview.v3.agents-anywhere.com/__aa/auth?code=abc12345678&next=%2F"
    )
  })
})

describe("SidePanel and SideBrowserView edge-to-edge geometry", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

  it("removes dead outer px-3 pb-3 gutters on SidePanel body and SideBrowserView viewport", () => {
    const sidePanelSrc = readFileSync(path.join(root, "components/conversation/side-panel.tsx"), "utf8")
    const sidePanelSlotsSrc = readFileSync(path.join(root, "lib/plugins/builtin-sidepanel-slots.tsx"), "utf8")
    const browserSrc = readFileSync(path.join(root, "components/conversation/side-browser-view.tsx"), "utf8")

    expect(sidePanelSrc).not.toContain("overflow-hidden px-3 pb-3")
    expect(sidePanelSlotsSrc).toMatch(/<FileBrowser[\s\S]*?\bflush\b/)
    expect(sidePanelSlotsSrc).toMatch(/<FilePreview[\s\S]*?\bflush\b/)
    expect(browserSrc).not.toContain('flex-col gap-2 px-3 pt-2 pb-2')
    expect(browserSrc).not.toContain('hasLoadedPage && "rounded-2xl bg-card"')
    expect(browserSrc).toContain('data-slot="side-browser-viewport"')
  })
})
