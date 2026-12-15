// Zero-dependency ISO/IEC 18004 QR Code matrix & SVG encoder (Byte Mode, Versions 1..20, ECC M/L).
// Designed for rendering scannable authentication QR payloads client-side without external packages.

export type QrEccLevel = "L" | "M"

export interface QrMatrix {
  readonly version: number
  readonly size: number
  readonly ecc: QrEccLevel
  /** Row-major boolean grid (`size * size`), `true` = dark module. */
  readonly modules: ReadonlyArray<boolean>
}

// ISO/IEC 18004 Table 9 for Versions 1..20 (index 0 = Version 1).
const ECC_CODEWORDS_PER_BLOCK: Record<QrEccLevel, readonly number[]> = {
  L: [7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28],
  M: [10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26],
}

const NUM_EC_BLOCKS: Record<QrEccLevel, readonly number[]> = {
  L: [1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8],
  M: [1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16],
}

const FORMAT_ECC_BITS: Record<QrEccLevel, number> = {
  L: 1, // 01
  M: 0, // 00
}

function gfMul(x: number, y: number): number {
  let z = 0
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d)
    z ^= ((y >>> i) & 1) * x
  }
  return z
}

function rsDivisor(degree: number): Uint8Array {
  const result = new Uint8Array(degree)
  result[degree - 1] = 1
  let root = 1
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      result[j] = gfMul(result[j]!, root)
      if (j + 1 < degree) {
        result[j] ^= result[j + 1]!
      }
    }
    root = gfMul(root, 0x02)
  }
  return result
}

function rsRemainder(data: Uint8Array, divisor: Uint8Array): Uint8Array {
  const result = new Uint8Array(divisor.length)
  for (let i = 0; i < data.length; i++) {
    const factor = data[i]! ^ result[0]!
    result.copyWithin(0, 1)
    result[divisor.length - 1] = 0
    for (let j = 0; j < divisor.length; j++) {
      result[j] ^= gfMul(divisor[j]!, factor)
    }
  }
  return result
}

function getAlignmentCoords(version: number): number[] {
  if (version === 1) return []
  const numAlign = Math.floor(version / 7) + 2
  const step = Math.floor((version * 8 + numAlign * 3 + 5) / (numAlign * 4 - 4)) * 2
  const coords = [6]
  for (let pos = version * 4 + 10; coords.length < numAlign; pos -= step) {
    coords.splice(1, 0, pos)
  }
  return coords
}

function getNumRawDataModules(version: number): number {
  const size = version * 4 + 17
  let result = size * size
  result -= 3 * 8 * 8 // 3 finder patterns + separators
  result -= 2 * (size - 16) // timing patterns
  result -= 31 // format info + dark module
  if (version >= 2) {
    const numAlign = Math.floor(version / 7) + 2
    result -= (numAlign * numAlign - 3) * 25
    result += (numAlign - 2) * 2 * 5 // overlap between alignment and timing patterns
  }
  if (version >= 7) {
    result -= 36 // two 6x3 version info blocks
  }
  return result
}

function getDataCapacityCodewords(version: number, ecc: QrEccLevel): number {
  const totalCodewords = Math.floor(getNumRawDataModules(version) / 8)
  const ecPerBlock = ECC_CODEWORDS_PER_BLOCK[ecc][version - 1]!
  const numBlocks = NUM_EC_BLOCKS[ecc][version - 1]!
  return totalCodewords - ecPerBlock * numBlocks
}

function charCountBits(version: number): number {
  return version <= 9 ? 8 : 16
}

function appendBits(val: number, len: number, out: number[]): void {
  for (let i = len - 1; i >= 0; i--) {
    out.push((val >>> i) & 1)
  }
}

function getBit(x: number, i: number): boolean {
  return ((x >>> i) & 1) !== 0
}

function selectVersionAndEcc(byteLen: number, preferredEcc: QrEccLevel): { version: number; ecc: QrEccLevel } {
  const levels: QrEccLevel[] = preferredEcc === "M" ? ["M", "L"] : ["L"]
  for (const ecc of levels) {
    for (let version = 1; version <= 20; version++) {
      const capBits = getDataCapacityCodewords(version, ecc) * 8
      const usedBits = 4 + charCountBits(version) + byteLen * 8
      if (usedBits <= capBits) {
        return { version, ecc }
      }
    }
  }
  throw new RangeError(`QR payload too large (${byteLen} bytes; max supported is 858 bytes at Version 20-L)`)
}

function buildCodewords(bytes: Uint8Array, version: number, ecc: QrEccLevel): Uint8Array {
  const dataCap = getDataCapacityCodewords(version, ecc)
  const bits: number[] = []
  appendBits(0b0100, 4, bits) // Byte mode indicator
  appendBits(bytes.length, charCountBits(version), bits)
  for (let i = 0; i < bytes.length; i++) {
    appendBits(bytes[i]!, 8, bits)
  }
  appendBits(0, Math.min(4, dataCap * 8 - bits.length), bits)
  appendBits(0, (8 - (bits.length % 8)) % 8, bits)
  for (let padByte = 0xec; bits.length < dataCap * 8; padByte ^= 0xec ^ 0x11) {
    appendBits(padByte, 8, bits)
  }

  const data = new Uint8Array(dataCap)
  for (let i = 0; i < bits.length; i++) {
    data[i >>> 3] |= bits[i]! << (7 - (i & 7))
  }

  // Split into blocks, compute Reed-Solomon EC codewords, and interleave.
  const totalCodewords = Math.floor(getNumRawDataModules(version) / 8)
  const numBlocks = NUM_EC_BLOCKS[ecc][version - 1]!
  const blockEcLen = ECC_CODEWORDS_PER_BLOCK[ecc][version - 1]!
  const numShortBlocks = numBlocks - (totalCodewords % numBlocks)
  const shortBlockLen = Math.floor(totalCodewords / numBlocks)
  const shortDataLen = shortBlockLen - blockEcLen
  const rsDiv = rsDivisor(blockEcLen)

  const blocks: Uint8Array[] = []
  let k = 0
  for (let i = 0; i < numBlocks; i++) {
    const datLen = shortDataLen + (i < numShortBlocks ? 0 : 1)
    const dat = data.subarray(k, k + datLen)
    k += datLen
    const eccBytes = rsRemainder(dat, rsDiv)
    const block = new Uint8Array(datLen + blockEcLen)
    block.set(dat, 0)
    block.set(eccBytes, datLen)
    blocks.push(block)
  }

  const result = new Uint8Array(totalCodewords)
  let outIdx = 0
  const maxDataLen = shortDataLen + (numShortBlocks < numBlocks ? 1 : 0)
  for (let col = 0; col < maxDataLen; col++) {
    for (let row = 0; row < numBlocks; row++) {
      if (col === shortDataLen && row < numShortBlocks) continue
      result[outIdx++] = blocks[row]![col]!
    }
  }
  for (let col = 0; col < blockEcLen; col++) {
    for (let row = 0; row < numBlocks; row++) {
      const datLen = shortDataLen + (row < numShortBlocks ? 0 : 1)
      result[outIdx++] = blocks[row]![datLen + col]!
    }
  }
  return result
}

class GridBuilder {
  readonly version: number
  readonly size: number
  readonly modules: boolean[]
  readonly isFunction: boolean[]

  constructor(version: number) {
    this.version = version
    this.size = version * 4 + 17
    this.modules = new Array<boolean>(this.size * this.size).fill(false)
    this.isFunction = new Array<boolean>(this.size * this.size).fill(false)
  }

  get(x: number, y: number): boolean {
    return this.modules[y * this.size + x]!
  }

  setFunction(x: number, y: number, dark: boolean): void {
    const idx = y * this.size + x
    this.modules[idx] = dark
    this.isFunction[idx] = true
  }

  drawFunctionPatterns(): void {
    const n = this.size
    // Timing patterns
    for (let i = 0; i < n; i++) {
      this.setFunction(6, i, i % 2 === 0)
      this.setFunction(i, 6, i % 2 === 0)
    }

    // 3 finder patterns + white separators
    this.drawFinder(3, 3)
    this.drawFinder(n - 4, 3)
    this.drawFinder(3, n - 4)

    // Alignment patterns
    const align = getAlignmentCoords(this.version)
    for (let i = 0; i < align.length; i++) {
      for (let j = 0; j < align.length; j++) {
        if (
          (i === 0 && j === 0) ||
          (i === 0 && j === align.length - 1) ||
          (i === align.length - 1 && j === 0)
        ) {
          continue
        }
        this.drawAlignment(align[i]!, align[j]!)
      }
    }

    // Reserve format bits (dummy values overwritten per mask) + dark module
    this.drawFormatBits("M", 0)
    if (this.version >= 7) {
      this.drawVersionBits()
    }
  }

  private drawFinder(cx: number, cy: number): void {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx
        const y = cy + dy
        if (x < 0 || x >= this.size || y < 0 || y >= this.size) continue
        const dist = Math.max(Math.abs(dx), Math.abs(dy))
        this.setFunction(x, y, dist !== 2 && dist !== 4)
      }
    }
  }

  private drawAlignment(cx: number, cy: number): void {
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        this.setFunction(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1)
      }
    }
  }

  private drawVersionBits(): void {
    let rem = this.version
    for (let i = 0; i < 12; i++) {
      rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25)
    }
    const bits = (this.version << 12) | rem
    for (let i = 0; i < 18; i++) {
      const dark = getBit(bits, i)
      const a = this.size - 11 + (i % 3)
      const b = Math.floor(i / 3)
      this.setFunction(a, b, dark)
      this.setFunction(b, a, dark)
    }
  }

  drawFormatBits(ecc: QrEccLevel, mask: number): void {
    const data = (FORMAT_ECC_BITS[ecc] << 3) | mask
    let rem = data
    for (let i = 0; i < 10; i++) {
      rem = (rem << 1) ^ ((rem >>> 9) * 0x537)
    }
    const bits = ((data << 10) | rem) ^ 0x5412

    // First copy around top-left finder
    for (let i = 0; i <= 5; i++) this.setFunction(8, i, getBit(bits, i))
    this.setFunction(8, 7, getBit(bits, 6))
    this.setFunction(8, 8, getBit(bits, 7))
    this.setFunction(7, 8, getBit(bits, 8))
    for (let i = 9; i < 15; i++) this.setFunction(14 - i, 8, getBit(bits, i))

    // Second copy along top-right & bottom-left finders
    for (let i = 0; i < 8; i++) this.setFunction(this.size - 1 - i, 8, getBit(bits, i))
    for (let i = 8; i < 15; i++) this.setFunction(8, this.size - 15 + i, getBit(bits, i))
    this.setFunction(8, this.size - 8, true) // fixed dark module
  }

  drawCodewords(codewords: Uint8Array): void {
    let bitIdx = 0
    const totalBits = codewords.length * 8
    for (let right = this.size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5
      for (let vert = 0; vert < this.size; vert++) {
        for (let j = 0; j < 2; j++) {
          const x = right - j
          const upward = ((right + 1) & 2) === 0
          const y = upward ? this.size - 1 - vert : vert
          const idx = y * this.size + x
          if (!this.isFunction[idx] && bitIdx < totalBits) {
            this.modules[idx] = getBit(codewords[bitIdx >>> 3]!, 7 - (bitIdx & 7))
            bitIdx++
          }
        }
      }
    }
  }

  applyMask(mask: number): void {
    for (let y = 0; y < this.size; y++) {
      for (let x = 0; x < this.size; x++) {
        const idx = y * this.size + x
        if (this.isFunction[idx]) continue
        let invert = false
        switch (mask) {
          case 0:
            invert = (x + y) % 2 === 0
            break
          case 1:
            invert = y % 2 === 0
            break
          case 2:
            invert = x % 3 === 0
            break
          case 3:
            invert = (x + y) % 3 === 0
            break
          case 4:
            invert = (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0
            break
          case 5:
            invert = ((x * y) % 2) + ((x * y) % 3) === 0
            break
          case 6:
            invert = (((x * y) % 2) + ((x * y) % 3)) % 2 === 0
            break
          case 7:
            invert = (((x + y) % 2) + ((x * y) % 3)) % 2 === 0
            break
        }
        if (invert) this.modules[idx] = !this.modules[idx]
      }
    }
  }

  penaltyScore(): number {
    let result = 0
    const n = this.size

    // Rule 1: Adjacent runs of 5+ identical modules in rows & columns
    for (let y = 0; y < n; y++) {
      let runColor = false
      let runX = 0
      for (let x = 0; x < n; x++) {
        if (x === 0 || this.get(x, y) !== runColor) {
          runColor = this.get(x, y)
          runX = 1
        } else {
          runX++
          if (runX === 5) result += 3
          else if (runX > 5) result += 1
        }
      }
    }
    for (let x = 0; x < n; x++) {
      let runColor = false
      let runY = 0
      for (let y = 0; y < n; y++) {
        if (y === 0 || this.get(x, y) !== runColor) {
          runColor = this.get(x, y)
          runY = 1
        } else {
          runY++
          if (runY === 5) result += 3
          else if (runY > 5) result += 1
        }
      }
    }

    // Rule 2: 2x2 solid blocks
    for (let y = 0; y < n - 1; y++) {
      for (let x = 0; x < n - 1; x++) {
        const c = this.get(x, y)
        if (c === this.get(x + 1, y) && c === this.get(x, y + 1) && c === this.get(x + 1, y + 1)) {
          result += 3
        }
      }
    }

    // Rule 3: Finder-like 1:1:3:1:1 patterns alongside 4 light modules
    const checkFinderLike = (history: number[]) => {
      if (
        history[1]! > 0 &&
        history[1] === history[2] &&
        history[3] === history[1]! * 3 &&
        history[4] === history[1] &&
        history[5] === history[1]
      ) {
        let matches = 0
        if (history[0]! >= history[1]! * 4) matches++
        if (history[6]! >= history[1]! * 4) matches++
        return matches * 40
      }
      return 0
    }
    const pushRun = (history: number[], len: number) => {
      history.copyWithin(0, 1)
      history[6] = len
    }
    for (let y = 0; y < n; y++) {
      const hist = [0, 0, 0, 0, 0, 0, 0]
      let color = false
      let run = n
      for (let x = 0; x < n; x++) {
        if (this.get(x, y) !== color) {
          pushRun(hist, run)
          if (!color) result += checkFinderLike(hist)
          color = this.get(x, y)
          run = 1
        } else {
          run++
        }
      }
      pushRun(hist, run)
      if (color) {
        pushRun(hist, n)
        result += checkFinderLike(hist)
      } else {
        result += checkFinderLike(hist)
      }
    }
    for (let x = 0; x < n; x++) {
      const hist = [0, 0, 0, 0, 0, 0, 0]
      let color = false
      let run = n
      for (let y = 0; y < n; y++) {
        if (this.get(x, y) !== color) {
          pushRun(hist, run)
          if (!color) result += checkFinderLike(hist)
          color = this.get(x, y)
          run = 1
        } else {
          run++
        }
      }
      pushRun(hist, run)
      if (color) {
        pushRun(hist, n)
        result += checkFinderLike(hist)
      } else {
        result += checkFinderLike(hist)
      }
    }

    // Rule 4: Dark/light balance
    let dark = 0
    for (let i = 0; i < this.modules.length; i++) {
      if (this.modules[i]) dark++
    }
    const total = n * n
    const k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1
    if (k > 0) result += k * 10

    return result
  }
}

export function encodeQrMatrix(text: string, preferredEcc: QrEccLevel = "M"): QrMatrix {
  const bytes = new TextEncoder().encode(text)
  const { version, ecc } = selectVersionAndEcc(bytes.length, preferredEcc)
  const codewords = buildCodewords(bytes, version, ecc)

  const grid = new GridBuilder(version)
  grid.drawFunctionPatterns()
  grid.drawCodewords(codewords)

  let bestMask = 0
  let bestScore = Number.POSITIVE_INFINITY
  for (let mask = 0; mask < 8; mask++) {
    grid.applyMask(mask)
    grid.drawFormatBits(ecc, mask)
    const score = grid.penaltyScore()
    if (score < bestScore) {
      bestScore = score
      bestMask = mask
    }
    grid.applyMask(mask) // revert XOR
  }
  grid.applyMask(bestMask)
  grid.drawFormatBits(ecc, bestMask)

  return {
    version,
    size: grid.size,
    ecc,
    modules: grid.modules,
  }
}

/** Build an SVG `<path d="...">` string for all dark modules offset by `margin` quiet-zone units. */
export function buildQrSvgPath(matrix: QrMatrix, margin = 4): { viewBoxSize: number; pathData: string } {
  const safeMargin = Math.max(0, Math.floor(margin))
  const parts: string[] = []
  for (let y = 0; y < matrix.size; y++) {
    let x = 0
    while (x < matrix.size) {
      if (!matrix.modules[y * matrix.size + x]) {
        x++
        continue
      }
      let w = 1
      while (x + w < matrix.size && matrix.modules[y * matrix.size + x + w]) {
        w++
      }
      parts.push(`M${x + safeMargin} ${y + safeMargin}h${w}v1h-${w}z`)
      x += w
    }
  }
  return {
    viewBoxSize: matrix.size + safeMargin * 2,
    pathData: parts.join(""),
  }
}
