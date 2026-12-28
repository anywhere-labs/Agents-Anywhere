import type { ListDirsResult, ReadFileResult } from "@/lib/types/v3"
import { devicePathDirName, resolveDevicePath } from "./tree"
import { fileKey } from "./panel-files"

const mime = new Map(
  Object.entries({
    css: "text/css",
    js: "text/javascript",
    mjs: "text/javascript",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    avif: "image/avif",
    svg: "image/svg+xml",
    woff: "font/woff",
    woff2: "font/woff2",
  })
)
const assetLimit = 1024 * 1024
const documentLimit = 6 * assetLimit
type Reader = {
  list: (path: string) => Promise<ListDirsResult>
  read: (path: string, maxBytes: number) => Promise<ReadFileResult>
}
function encode(text: string) {
  const data = new TextEncoder().encode(text)
  let raw = ""
  for (let i = 0; i < data.length; i += 8192) raw += String.fromCharCode(...data.subarray(i, i + 8192))
  return btoa(raw)
}

// The isolated frame has no file bridge. Only rewrite static references to regular siblings.
// Never attach untrusted nodes to the host document or grant same-origin access to srcdoc.
export async function buildLocalPage(content: string, path: string, reader: Reader, signal: AbortSignal) {
  signal.throwIfAborted()
  const owner = new DOMParser().parseFromString(content, "text/html")
  const doc = owner.documentElement
  doc.remove()
  doc
    .querySelectorAll("base,meta[http-equiv],iframe,object,embed,link:not([rel~=stylesheet])")
    .forEach((el) => el.remove())
  doc.querySelectorAll("a[href],area[href]").forEach((el) => {
    if (!el.getAttribute("href")?.trim().startsWith("#")) el.removeAttribute("href")
  })
  const title = doc.querySelector("title")?.textContent?.trim().slice(0, 120) ?? ""
  const dir = devicePathDirName(path)
  let listing: Promise<ListDirsResult> | undefined
  let missing = false,
    budget = documentLimit
  let cover: string | undefined
  const cache = new Map<string, string>()
  let attempts = 0
  async function asset(raw: string, kind: "css" | "js" | "image" | "url"): Promise<string> {
    signal.throwIfAborted()
    raw = raw.trim()
    if (!raw || raw.startsWith("#") || /^data:/i.test(raw)) return raw
    try {
      const name = decodeURIComponent(raw.split(/[?#]/)[0]).replace(/^\.\//, "")
      const type = mime.get(name.split(".").pop()?.toLowerCase() ?? "")
      if (
        !dir ||
        !type ||
        !name.includes(".") ||
        /^[.\s]|[\\/:?#\u0000-\u001f]/.test(name) ||
        !(kind === "css"
          ? type === "text/css"
          : kind === "js"
            ? type === "text/javascript"
            : type.startsWith("image/") || (kind === "url" && type.startsWith("font/")))
      )
        throw Error()
      const cached = cache.get(name)
      if (cached && cached.length <= budget) {
        budget -= cached.length
        return cached
      }
      if (cached || attempts >= 24 || budget < 256) throw Error()
      listing ??= reader.list(dir)
      const entries = (await listing).entries
      signal.throwIfAborted()
      const entry = entries.find((e) => e.name === name)
      const expected = resolveDevicePath(name, dir)
      if (
        !entry ||
        entry.is_dir ||
        entry.is_symlink ||
        entry.size > assetLimit ||
        entry.size > budget ||
        fileKey(entry.path) !== fileKey(expected)
      )
        throw Error()
      signal.throwIfAborted()
      attempts++
      const data = await reader.read(expected, assetLimit)
      signal.throwIfAborted()
      if (!data.eof || data.size > assetLimit || fileKey(data.path) !== fileKey(expected)) throw Error()
      const bytes =
        data.encoding === "base64"
          ? data.content
          : encode(kind === "css" ? await css(data.content) : data.content)
      const value = "data:" + type + ";base64," + bytes
      if (value.length > budget) throw Error()
      budget -= value.length
      cache.set(name, value)
      return value
    } catch (err) {
      if (signal.aborted) throw err
      missing = true
      return ""
    }
  }
  async function css(text: string) {
    let result = "",
      offset = 0
    for (const match of text.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi)) {
      const raw = match[2].trim()
      const src = await asset(raw, "url")
      result +=
        text.slice(offset, match.index) +
        (src.startsWith("data:") && src !== raw
          ? 'url("' + src + '")'
          : src
            ? match[0]
            : 'url("about:invalid")')
      offset = match.index + match[0].length
    }
    return result + text.slice(offset)
  }
  for (const el of doc.querySelectorAll("img[src],script[src],link[href],style,[style]")) {
    signal.throwIfAborted()
    if (el.hasAttribute("style")) el.setAttribute("style", await css(el.getAttribute("style")!))
    const tag = el.tagName.toLowerCase()
    if (tag === "style") {
      el.textContent = await css(el.textContent ?? "")
      continue
    }
    if (!["img", "script", "link"].includes(tag)) continue
    const key = tag === "link" ? "href" : "src"
    const url = await asset(
      el.getAttribute(key) ?? "",
      tag === "img" ? "image" : tag === "link" ? "css" : "js"
    )
    if (url) el.setAttribute(key, url)
    else el.removeAttribute(key)
    if (
      !cover &&
      tag === "img" &&
      url.length < 256 * 1024 &&
      /^data:image\/(png|jpeg|gif|webp|avif);base64,[a-z0-9+/]+=*$/i.test(url)
    )
      cover = url
  }
  signal.throwIfAborted()
  const policy =
    "default-src 'none'; base-uri 'none'; form-action 'none'; script-src 'unsafe-inline' data:; img-src data:; style-src 'unsafe-inline' data:; font-src data:; media-src data:"
  const csp = owner.createElement("meta")
  csp.httpEquiv = "Content-Security-Policy"
  csp.content = policy
  const referrer = owner.createElement("meta")
  referrer.name = "referrer"
  referrer.content = "no-referrer"
  const head = doc.querySelector("head") ?? doc
  head.prepend(csp, referrer)
  return { title, cover, missing, src: "<!doctype html>" + doc.outerHTML }
}
