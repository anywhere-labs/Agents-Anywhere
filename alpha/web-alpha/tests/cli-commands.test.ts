import { describe, expect, it } from "vitest"

import { DEFAULT_WEB_CHANNEL } from "@/lib/channel"
import { formatCliLoginCommand } from "@/lib/cli-commands"

describe("formatCliLoginCommand", () => {
  it("omits --server for official cloud and empty values, and strips /api/control for self-hosted", () => {
    const defaultFlag = DEFAULT_WEB_CHANNEL === "alpha" ? " --alpha" : ""
    expect(formatCliLoginCommand("anywhere-cli", null)).toBe(`anywhere-cli login${defaultFlag}`)
    expect(formatCliLoginCommand("anywhere-cli", "")).toBe(`anywhere-cli login${defaultFlag}`)

    expect(formatCliLoginCommand("anywhere-cli", null, { channel: "release" })).toBe(
      "anywhere-cli login"
    )
    expect(formatCliLoginCommand("anywhere-cli", "", { channel: "release" })).toBe(
      "anywhere-cli login"
    )
    expect(
      formatCliLoginCommand("anywhere-cli", "https://v3.agents-anywhere.com/api/control", {
        channel: "release",
      })
    ).toBe("anywhere-cli login")
    expect(
      formatCliLoginCommand("orches", "https://v3.agents-anywhere.com/", { channel: "release" })
    ).toBe("orches login")
    expect(
      formatCliLoginCommand("anywhere-cli", "https://aa.company.local/api/control", {
        channel: "release",
      })
    ).toBe("anywhere-cli login --server https://aa.company.local")
    expect(
      formatCliLoginCommand("orches", "https://aa.company.local/api/control/", {
        channel: "release",
      })
    ).toBe("orches login --server https://aa.company.local")
    expect(
      formatCliLoginCommand("anywhere-cli", "http://localhost:8000/custom/api/", {
        channel: "release",
      })
    ).toBe("anywhere-cli login --server http://localhost:8000/custom/api")
  })
})
