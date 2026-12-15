import { describe, expect, it } from "vitest"

import { formatCliLoginCommand } from "@/lib/cli-commands"

describe("formatCliLoginCommand", () => {
  it("omits --server for official cloud and empty values, and strips /api/control for self-hosted", () => {
    expect(formatCliLoginCommand("anywhere-cli", null)).toBe("anywhere-cli login")
    expect(formatCliLoginCommand("anywhere-cli", "")).toBe("anywhere-cli login")
    expect(
      formatCliLoginCommand("anywhere-cli", "https://v3.agents-anywhere.com/api/control")
    ).toBe("anywhere-cli login")
    expect(formatCliLoginCommand("orches", "https://v3.agents-anywhere.com/")).toBe(
      "orches login"
    )
    expect(
      formatCliLoginCommand("anywhere-cli", "https://aa.company.local/api/control")
    ).toBe("anywhere-cli login --server https://aa.company.local")
    expect(
      formatCliLoginCommand("orches", "https://aa.company.local/api/control/")
    ).toBe("orches login --server https://aa.company.local")
    expect(
      formatCliLoginCommand("anywhere-cli", "http://localhost:8000/custom/api/")
    ).toBe("anywhere-cli login --server http://localhost:8000/custom/api")
  })
})
