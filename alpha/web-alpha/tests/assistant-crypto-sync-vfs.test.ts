import { describe, expect, it } from "vitest"

import {
  assessPassphraseStrength,
  decryptProvider,
  encryptProvider,
  generateDek,
  unwrapDekWithPassword,
  wrapDekWithPassword,
} from "@/lib/providers/crypto"

describe("Account Sync PIN any-password KEK/DEK encryption", () => {
  it("accepts ANY user password (including short PINs) while advising on strength", async () => {
    expect(assessPassphraseStrength("1234")).toBe("short")
    expect(assessPassphraseStrength("correct-horse-99!")).toBe("strong")

    const dek = generateDek()
    // Fast iteration count for unit test speed; production default is 600_000
    const wrapped = await wrapDekWithPassword("1234", dek, 10_000)
    const unwrapped = await unwrapDekWithPassword("1234", wrapped)
    expect(Array.from(unwrapped)).toEqual(Array.from(dek))

    // Wrong password must fail AES-GCM authentication
    await expect(unwrapDekWithPassword("wrong", wrapped)).rejects.toThrow()

    // Password change re-wraps the EXACT SAME DEK without re-encrypting synced providers
    const rotatedWrap = await wrapDekWithPassword("new-strong-Pass!42", dek, 10_000)
    const unwrappedAfterRotate = await unwrapDekWithPassword("new-strong-Pass!42", rotatedWrap)
    expect(Array.from(unwrappedAfterRotate)).toEqual(Array.from(dek))
  })

  it("authenticates provider ciphertexts with AAD to block cross-record swaps", async () => {
    const dek = generateDek()
    const enc = await encryptProvider(dek, "user-1", "prov-A", {
      name: "Private Relay",
      base_url: "https://relay.example.com/v1",
      api_format: "openai-completions",
      api_key: "sk-secret",
      models: ["gpt-5"],
    })
    const plain = await decryptProvider(dek, "user-1", "prov-A", enc.nonce, enc.ciphertext)
    expect(plain.name).toBe("Private Relay")
    expect(plain.api_key).toBe("sk-secret")

    // Swapping ciphertext to another providerId or userId MUST fail GCM tag check
    await expect(decryptProvider(dek, "user-1", "prov-B", enc.nonce, enc.ciphertext)).rejects.toThrow()
    await expect(decryptProvider(dek, "user-2", "prov-A", enc.nonce, enc.ciphertext)).rejects.toThrow()
  })
})
