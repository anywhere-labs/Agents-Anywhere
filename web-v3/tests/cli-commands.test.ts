import { describe, expect, it } from "vitest"

import { formatCliLoginCommand } from "@/lib/cli-commands"

describe("formatCliLoginCommand", () => {
  it("omits --server for official cloud and empty values, and strips /api/control for self-hosted", () => {
    expect(formatCliLoginCommand("aa-connector", null)).toBe("aa-connector login")
    expect(formatCliLoginCommand("aa-connector", "")).toBe("aa-connector login")
    expect(
      formatCliLoginCommand("aa-connector", "https://v3.agents-anywhere.com/api/control")
    ).toBe("aa-connector login")
    expect(formatCliLoginCommand("orches", "https://v3.agents-anywhere.com/")).toBe(
      "orches login"
    )
    expect(
      formatCliLoginCommand("aa-connector", "https://aa.company.local/api/control")
    ).toBe("aa-connector login --server https://aa.company.local")
    expect(
      formatCliLoginCommand("orches", "https://aa.company.local/api/control/")
    ).toBe("orches login --server https://aa.company.local")
    expect(
      formatCliLoginCommand("aa-connector", "http://localhost:8000/custom/api/")
    ).toBe("aa-connector login --server http://localhost:8000/custom/api")
  })
})
