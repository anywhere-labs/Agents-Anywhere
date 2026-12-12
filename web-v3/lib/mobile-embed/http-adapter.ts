// `MobileControlHttpAdapter`: routes `control-http.ts` relative-path requests through `aa.native/3`
// `http.request` / `http.response` so the WebView never holds real Bearer tokens or talks directly
// to `server-v3` (working seamlessly under `connect-src 'none'` strict CSP).

import { normalizeServerUrl, setControlHttpTransport, type ControlHttpResponse } from "@/lib/api/control-http"

import type { MobileBridge } from "./bridge"
import { FORBIDDEN_HTTP_HEADERS, validateBridgeRelativePath } from "./protocol"

const utf8Encoder = new TextEncoder()
const utf8Decoder = new TextDecoder()

export function bytesToBase64(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return ""
  const chunks: string[] = []
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize)
    chunks.push(String.fromCharCode(...slice))
  }
  return btoa(chunks.join(""))
}

export function base64ToBytes(b64: string): Uint8Array {
  if (!b64) return new Uint8Array(0)
  const binary = atob(b64)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i)
  }
  return out
}

export function utf8ToBase64(text: string): string {
  return bytesToBase64(utf8Encoder.encode(text))
}

export function base64ToUtf8(b64: string): string {
  if (!b64) return ""
  return utf8Decoder.decode(base64ToBytes(b64))
}

async function bodyInitToBase64(body: BodyInit | null | undefined): Promise<string | undefined> {
  if (body == null) return undefined
  if (typeof body === "string") return utf8ToBase64(body)
  if (body instanceof Uint8Array) return bytesToBase64(body)
  if (body instanceof ArrayBuffer) return bytesToBase64(new Uint8Array(body))
  if (ArrayBuffer.isView(body)) {
    return bytesToBase64(new Uint8Array(body.buffer, body.byteOffset, body.byteLength))
  }
  if (body instanceof URLSearchParams) return utf8ToBase64(body.toString())
  if (typeof Blob !== "undefined" && body instanceof Blob) {
    return bytesToBase64(new Uint8Array(await body.arrayBuffer()))
  }
  throw new Error("Unsupported request body type for aa.native/3 http.request")
}

/**
 * Strips the configured `serverUrl` prefix so only a strictly validated relative path
 * (e.g. `/drive/list?path=%2F`) is ever sent over `aa.native/3`.
 */
export function toBridgeRelativePath(pathOrUrl: string, serverUrl?: string): string {
  let candidate = pathOrUrl
  if (serverUrl) {
    const base = normalizeServerUrl(serverUrl)
    if (candidate.startsWith(base)) {
      candidate = candidate.slice(base.length) || "/"
    }
  }
  return validateBridgeRelativePath(candidate)
}

export class MobileControlHttpAdapter {
  private readonly bridge: MobileBridge

  constructor(bridge: MobileBridge) {
    this.bridge = bridge
  }

  async request(
    relativePath: string,
    init: RequestInit = {}
  ): Promise<ControlHttpResponse> {
    const safePath = validateBridgeRelativePath(relativePath)
    const method = (init.method ?? "GET").toUpperCase()
    const headers: Record<string, string> = {}
    if (init.headers) {
      const h = new Headers(init.headers)
      h.forEach((value, key) => {
        if (!FORBIDDEN_HTTP_HEADERS.has(key.toLowerCase())) {
          headers[key] = value
        }
      })
    }
    const bodyBase64 = await bodyInitToBase64(init.body)
    const resp = await this.bridge.httpRequest({
      method,
      path: safePath,
      headers,
      ...(bodyBase64 !== undefined ? { bodyBase64 } : {}),
      ...(init.signal ? { signal: init.signal } : {}),
    })
    if (resp.error && resp.status === 0) {
      throw new Error(resp.error)
    }
    let text: string
    if (resp.bodyBlobUrl) {
      // Zero-Base64 binary bypass over iOS `WKURLSchemeHandler` (`aa-app://blob/<token>`).
      const blobResp = await fetch(resp.bodyBlobUrl, init.signal ? { signal: init.signal } : undefined)
      text = await blobResp.text()
    } else {
      text = base64ToUtf8(resp.bodyBase64)
    }
    return {
      ok: resp.status >= 200 && resp.status < 300,
      status: resp.status,
      statusText: resp.error ?? "",
      headers: new Headers(resp.headers),
      text: async () => text,
    }
  }

  /** Registers this adapter as the active transport for `lib/api/control-http.ts`. */
  install(): () => void {
    return setControlHttpTransport((_serverUrl, path, init) => this.request(path, init))
  }
}
