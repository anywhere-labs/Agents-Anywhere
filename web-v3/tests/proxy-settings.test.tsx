import { describe, expect, it } from "vitest"

import { validateProxyUrlClient } from "../components/workbench/proxy-controls"

describe("proxy settings validation", () => {
  it("validates HTTP, HTTPS, and SOCKS5 proxy URLs cleanly", () => {
    expect(validateProxyUrlClient("")).toBe("required")
    expect(validateProxyUrlClient("   ")).toBe("required")
    expect(validateProxyUrlClient("127.0.0.1:7890")).toBe("invalid")
    expect(validateProxyUrlClient("ftp://127.0.0.1:21")).toBe("invalid")
    expect(validateProxyUrlClient("http://127.0.0.1:99999")).toBe("invalid")
    expect(validateProxyUrlClient("http://127.0.0.1:7890 bad")).toBe("invalid")

    expect(validateProxyUrlClient("http://127.0.0.1:7890")).toBeNull()
    expect(validateProxyUrlClient("https://proxy.example.com:8443")).toBeNull()
    expect(validateProxyUrlClient("socks5://127.0.0.1:1080")).toBeNull()
    expect(validateProxyUrlClient("socks5h://user:pass@127.0.0.1:1080")).toBeNull()
    expect(validateProxyUrlClient("socks://127.0.0.1:1080")).toBeNull()
  })
})
