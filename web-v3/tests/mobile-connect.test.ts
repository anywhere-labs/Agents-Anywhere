import { existsSync, statSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { describe, expect, it } from "vitest"

import { officialDownloadPageUrl, shouldShowMobileConnectNav } from "@/lib/platform/download-url"
import { buildQrSvgPath, encodeQrMatrix } from "@/lib/qr/qr-svg"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

describe("mobile connect page assets, links, and visibility", () => {
  it("shows the sidebar entry only on desktop/web workspaces, hiding on mobile web and native embeds", () => {
    expect(shouldShowMobileConnectNav({ isMobileWeb: false, isMobileEmbed: false })).toBe(true)
    expect(shouldShowMobileConnectNav({ isMobileWeb: true, isMobileEmbed: false })).toBe(false)
    expect(shouldShowMobileConnectNav({ isMobileWeb: false, isMobileEmbed: true })).toBe(false)
    expect(shouldShowMobileConnectNav({ isMobileWeb: true, isMobileEmbed: true })).toBe(false)
  })

  it("encodes localized official download page URLs cleanly into scannable SVG QR codes", () => {
    const urls = [officialDownloadPageUrl("zh-CN"), officialDownloadPageUrl("en")]
    expect(urls).toEqual([
      "https://www.agents-anywhere.com/aa/download",
      "https://www.agents-anywhere.com/aa/en/download",
    ])
    for (const url of urls) {
      const matrix = encodeQrMatrix(url, "M")
      const svg = buildQrSvgPath(matrix, 4)
      expect(svg.viewBoxSize).toBeGreaterThan(25)
      expect(svg.pathData.length).toBeGreaterThan(100)
    }
  })

  it("ships all four multi-device showcase assets under public/mobile-connect/", () => {
    for (const file of ["macbook-overhead.webp", "iphone.webp", "ipad.webp", "iphone-duo.webp"]) {
      const fullPath = path.join(root, "public", "mobile-connect", file)
      expect(existsSync(fullPath), `${file} exists`).toBe(true)
      expect(statSync(fullPath).size, `${file} non-empty`).toBeGreaterThan(10_000)
    }
  })
})
