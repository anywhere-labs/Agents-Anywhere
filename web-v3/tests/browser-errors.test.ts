import { describe, expect, it } from "vitest"

import { classifyBrowserError } from "@/lib/workbench/browser-errors"

describe("classifyBrowserError", () => {
  it("classifies ERR_CONNECTION_REFUSED on localhost/127.0.0.1 as local_port_refused with clean code and port", () => {
    const parsed = classifyBrowserError(
      "ERR_CONNECTION_REFUSED (-102) loading 'http://127.0.0.1:3000/'",
      "http://127.0.0.1:3000/",
    )
    expect(parsed).toEqual({
      kind: "local_port_refused",
      code: "ERR_CONNECTION_REFUSED",
      host: "127.0.0.1:3000",
      port: "3000",
    })
  })

  it("classifies ERR_CONNECTION_REFUSED on remote domains as connection_refused", () => {
    const parsed = classifyBrowserError("ERR_CONNECTION_REFUSED (-102)", "https://app.example.com:8443/")
    expect(parsed).toEqual({
      kind: "connection_refused",
      code: "ERR_CONNECTION_REFUSED",
      host: "app.example.com:8443",
      port: "8443",
    })
  })

  it("classifies DNS, timeout, offline, SSL cert, and generic errors cleanly", () => {
    expect(classifyBrowserError("ERR_NAME_NOT_RESOLVED (-105)", "https://nope.invalid/").kind).toBe(
      "name_not_resolved",
    )
    expect(classifyBrowserError("ERR_CONNECTION_TIMED_OUT (-118)", "https://slow.example.com/").kind).toBe(
      "timed_out",
    )
    expect(classifyBrowserError("ERR_INTERNET_DISCONNECTED (-106)", "https://example.com/").kind).toBe("offline")
    expect(classifyBrowserError("ERR_CERT_AUTHORITY_INVALID (-202)", "https://selfsigned.local/").kind).toBe(
      "cert_error",
    )
    expect(classifyBrowserError("ERR_ADDRESS_UNREACHABLE (-109)", "http://10.255.255.1/")).toEqual({
      kind: "generic",
      code: "ERR_ADDRESS_UNREACHABLE",
      host: "10.255.255.1",
      port: "80",
    })
  })
})
