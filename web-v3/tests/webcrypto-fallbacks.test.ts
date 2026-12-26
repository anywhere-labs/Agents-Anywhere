import { createHash } from "node:crypto"
import { afterEach, describe, expect, it, vi } from "vitest"

import { computeProviderHash, generateDek, wrapDekWithPassword } from "@/lib/providers/crypto"
import { transferAttachment, type TransferPorts } from "@/lib/attachments/transfer"
import {
  hasSubtleCrypto,
  isWebCryptoUnavailableError,
  randomUuid,
  requireSubtleCrypto,
  sha256Base64Url,
  sha256Bytes,
  WebCryptoUnavailableError,
} from "@/lib/crypto/webcrypto"
import { computeSasCode, computeSasCommit, formatKeyFingerprint } from "@/lib/mesh/pairing"

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

function stubInsecureOriginCrypto() {
  const realCrypto = globalThis.crypto
  vi.stubGlobal("crypto", {
    getRandomValues: realCrypto.getRandomValues.bind(realCrypto),
    subtle: undefined,
    randomUUID: undefined,
  })
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe("insecure-context WebCrypto fallbacks (non-localhost HTTP)", () => {
  it("generates valid RFC 4122 v4 UUIDs when crypto.randomUUID is unavailable", () => {
    stubInsecureOriginCrypto()
    const seen = new Set<string>()
    for (let i = 0; i < 32; i++) {
      const id = randomUuid()
      expect(id).toMatch(UUID_V4_RE)
      seen.add(id)
    }
    expect(seen.size).toBe(32)
  })

  it("computes SHA-256 bytes, base64url (PKCE), SAS codes, fingerprints, and provider hashes without crypto.subtle", async () => {
    stubInsecureOriginCrypto()
    expect(hasSubtleCrypto()).toBe(false)

    const sample = "pkce-verifier-insecure-http-test"
    const expectedRaw = createHash("sha256").update(sample).digest()
    const expectedB64Url = expectedRaw.toString("base64url")

    const bytes = await sha256Bytes(sample)
    expect(Buffer.from(bytes).equals(expectedRaw)).toBe(true)
    expect(await sha256Base64Url(sample)).toBe(expectedB64Url)

    const pub = Buffer.alloc(32, 0x11).toString("base64url")
    const nonce = Buffer.alloc(32, 0x22)
    const commit = await computeSasCommit({
      deviceId: "dev_1",
      pairingId: "pair_1",
      clientPub: pub,
      nonceC: nonce,
    })
    expect(commit).toMatch(/^[A-Za-z0-9_-]{43}$/)

    const sas = await computeSasCode({
      deviceId: "dev_1",
      pairingId: "pair_1",
      clientPub: pub,
      devicePub: pub,
      nonceC: nonce,
      nonceD: nonce,
    })
    expect(sas).toMatch(/^[0-9A-Z]{4}-[0-9A-Z]{4}$/)

    const fp = await formatKeyFingerprint(pub)
    expect(fp.split(" ")).toHaveLength(8)

    const provHash = await computeProviderHash({
      name: "Shared Gateway",
      base_url: "https://relay.example.com/v1",
      api_format: "openai-completions",
      api_key: "sk-test",
      models: ["gpt-5"],
    })
    expect(provHash).toMatch(/^[0-9a-f]{32}$/)
  })

  it("throws actionable WebCryptoUnavailableError for AES-GCM / PBKDF2 operations instead of raw TypeError", async () => {
    stubInsecureOriginCrypto()

    expect(() => requireSubtleCrypto("Test feature")).toThrow(WebCryptoUnavailableError)
    try {
      requireSubtleCrypto("Test feature")
    } catch (err) {
      expect(isWebCryptoUnavailableError(err)).toBe(true)
      expect((err as Error).message).toMatch(/HTTPS or localhost/)
    }

    await expect(wrapDekWithPassword("pass123", generateDek(), 1000)).rejects.toMatchObject({
      code: "webcrypto_unavailable",
      message: expect.stringMatching(/HTTPS or localhost/),
    })

    const file = new File([new Uint8Array(32)], "secret.bin", { type: "application/octet-stream" })
    const arrayBufferSpy = vi.spyOn(file, "arrayBuffer")
    const dummyPorts: TransferPorts = {
      saveAttachment: async () => {
        throw new Error("unused")
      },
      fetchDriveFile: async () => {
        throw new Error("unused")
      },
      createUpload: async () => {
        throw new Error("unused")
      },
      completeUpload: async () => {
        throw new Error("unused")
      },
    }
    await expect(
      transferAttachment(file, {
        route: { kind: "drive" },
        sessionId: "sess_1",
        encrypted: true,
        ports: dummyPorts,
      })
    ).rejects.toMatchObject({
      code: "webcrypto_unavailable",
      message: expect.stringMatching(/HTTPS or localhost/),
    })
    // Fails fast before even reading the file into RAM.
    expect(arrayBufferSpy).not.toHaveBeenCalled()
  })
})
