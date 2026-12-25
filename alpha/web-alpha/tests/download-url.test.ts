import { describe, expect, it } from "vitest"

import { DESKTOP_DOWNLOAD_URL } from "@/lib/platform/download-url"
import {
  DSH_DOWNLOAD_MAC_URL,
  DSH_DOWNLOAD_WINDOWS_URL,
  DSH_WEBSITE_URL,
} from "@/lib/workbench/dsh-download"

describe("Desktop download fallback URL (P2-8)", () => {
  it("points generic Desktop fallback to the GitHub Releases listing instead of stale /releases/latest", () => {
    expect(DESKTOP_DOWNLOAD_URL).toBe("https://github.com/anywhere-labs/Agents-Anywhere/releases")
    expect(DESKTOP_DOWNLOAD_URL).not.toContain("/releases/latest")
  })

  it("keeps DSH official download URLs intact", () => {
    expect(DSH_WEBSITE_URL).toBe("https://dshdesktop.cn")
    expect(DSH_DOWNLOAD_MAC_URL).toContain("dshdesktop.cn")
    expect(DSH_DOWNLOAD_WINDOWS_URL).toContain("dshdesktop.cn")
  })
})
