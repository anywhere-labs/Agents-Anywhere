// Incremental FIPS 180-4 SHA-256 for streaming large Blob/File hashes in the browser with O(1) memory (~4 MiB).
// WebCrypto `crypto.subtle.digest` only accepts a single contiguous buffer; hashing a 1–2 GiB File via
// `await file.arrayBuffer()` would allocate the entire file in JS RAM and risk OOMing mobile or desktop tabs.

const SHA256_K = new Int32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

export const DEFAULT_SHA256_CHUNK_BYTES = 4 * 1024 * 1024

function bytesToHex(bytes: Uint8Array): string {
  let out = ""
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0")
  }
  return out
}

export class IncrementalSha256 {
  private h0 = 0x6a09e667 | 0
  private h1 = 0xbb67ae85 | 0
  private h2 = 0x3c6ef372 | 0
  private h3 = 0xa54ff53a | 0
  private h4 = 0x510e527f | 0
  private h5 = 0x9b05688c | 0
  private h6 = 0x1f83d9ab | 0
  private h7 = 0x5be0cd19 | 0

  private readonly block = new Uint8Array(64)
  private blockLen = 0
  private totalBytes = 0n
  private readonly w = new Int32Array(64)
  private finalized = false

  update(chunk: Uint8Array): this {
    if (this.finalized) {
      throw new Error("IncrementalSha256: cannot update after digest()")
    }
    const len = chunk.byteLength
    if (len === 0) return this
    this.totalBytes += BigInt(len)

    let offset = 0
    if (this.blockLen > 0) {
      const need = 64 - this.blockLen
      if (len < need) {
        this.block.set(chunk, this.blockLen)
        this.blockLen += len
        return this
      }
      this.block.set(chunk.subarray(0, need), this.blockLen)
      this.compress(this.block, 0)
      this.blockLen = 0
      offset = need
    }

    while (offset + 64 <= len) {
      this.compress(chunk, offset)
      offset += 64
    }

    if (offset < len) {
      const rem = len - offset
      this.block.set(chunk.subarray(offset), 0)
      this.blockLen = rem
    }
    return this
  }

  digest(): Uint8Array {
    if (this.finalized) {
      throw new Error("IncrementalSha256: digest() already called")
    }
    this.finalized = true

    this.block[this.blockLen++] = 0x80
    if (this.blockLen > 56) {
      this.block.fill(0, this.blockLen, 64)
      this.compress(this.block, 0)
      this.blockLen = 0
    }
    this.block.fill(0, this.blockLen, 56)

    const totalBits = this.totalBytes * 8n
    const view = new DataView(this.block.buffer, this.block.byteOffset, 64)
    view.setUint32(56, Number((totalBits >> 32n) & 0xffffffffn), false)
    view.setUint32(60, Number(totalBits & 0xffffffffn), false)
    this.compress(this.block, 0)

    const out = new Uint8Array(32)
    const outView = new DataView(out.buffer)
    outView.setInt32(0, this.h0, false)
    outView.setInt32(4, this.h1, false)
    outView.setInt32(8, this.h2, false)
    outView.setInt32(12, this.h3, false)
    outView.setInt32(16, this.h4, false)
    outView.setInt32(20, this.h5, false)
    outView.setInt32(24, this.h6, false)
    outView.setInt32(28, this.h7, false)
    return out
  }

  digestHex(): string {
    return bytesToHex(this.digest())
  }

  private compress(buf: Uint8Array, offset: number): void {
    const w = this.w
    for (let i = 0; i < 16; i++) {
      const j = offset + i * 4
      w[i] = (buf[j]! << 24) | (buf[j + 1]! << 16) | (buf[j + 2]! << 8) | buf[j + 3]!
    }
    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15]!
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3)
      const w2 = w[i - 2]!
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10)
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) | 0
    }

    let a = this.h0
    let b = this.h1
    let c = this.h2
    let d = this.h3
    let e = this.h4
    let f = this.h5
    let g = this.h6
    let h = this.h7

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))
      const ch = (e & f) ^ (~e & g)
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) | 0
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const temp2 = (S0 + maj) | 0

      h = g
      g = f
      f = e
      e = (d + temp1) | 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) | 0
    }

    this.h0 = (this.h0 + a) | 0
    this.h1 = (this.h1 + b) | 0
    this.h2 = (this.h2 + c) | 0
    this.h3 = (this.h3 + d) | 0
    this.h4 = (this.h4 + e) | 0
    this.h5 = (this.h5 + f) | 0
    this.h6 = (this.h6 + g) | 0
    this.h7 = (this.h7 + h) | 0
  }
}

export async function sha256HexOfBytes(bytes: Uint8Array): Promise<string> {
  if (typeof crypto !== "undefined" && crypto.subtle) {
    const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource)
    return bytesToHex(new Uint8Array(digest))
  }
  return new IncrementalSha256().update(bytes).digestHex()
}

/**
 * Compute hex SHA-256 of any `File`/`Blob`.
 * Uses hardware-accelerated WebCrypto for small blobs (≤ chunkBytes) and bounded 4 MiB streaming chunks
 * via `IncrementalSha256` for larger files so 1–2 GiB uploads never blow browser memory.
 */
export async function sha256HexOfBlob(
  blob: Blob,
  opts?: {
    chunkBytes?: number
    signal?: AbortSignal
    onProgress?: (hashed: number, total: number) => void
    onAbort?: () => Error
  }
): Promise<string> {
  const chunkBytes = Math.max(64 * 1024, opts?.chunkBytes ?? DEFAULT_SHA256_CHUNK_BYTES)
  const total = blob.size
  const checkAbort = () => {
    if (opts?.signal?.aborted) {
      throw opts.onAbort ? opts.onAbort() : new DOMException("Aborted", "AbortError")
    }
  }

  checkAbort()
  if (total <= chunkBytes) {
    const buf = await blob.arrayBuffer()
    checkAbort()
    const hex = await sha256HexOfBytes(new Uint8Array(buf))
    checkAbort()
    opts?.onProgress?.(total, total)
    return hex
  }

  const hasher = new IncrementalSha256()
  for (let offset = 0; offset < total; offset += chunkBytes) {
    checkAbort()
    const end = Math.min(total, offset + chunkBytes)
    const sliceBuf = await blob.slice(offset, end).arrayBuffer()
    checkAbort()
    hasher.update(new Uint8Array(sliceBuf))
    opts?.onProgress?.(end, total)
  }
  return hasher.digestHex()
}
