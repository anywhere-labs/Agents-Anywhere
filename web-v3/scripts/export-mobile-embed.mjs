#!/usr/bin/env node
/**
 * Build and extract the pure Next.js mobile embed static bundle (`AA_MOBILE_EMBED=1`)
 * into `web-v3/out-mobile/` for iOS (`aa-app://app/`) and Android (`WebViewAssetLoader`).
 *
 * Only `/embed` and the `_next/static/` assets transitively referenced by `/embed`
 * (including its 4 `next/dynamic` views: chat, panel, device, drive) are copied.
 * Unrelated pages (`/admin`, `/orches`, `/sign-in`, etc.) and unused CJK/script webfont
 * slices are omitted to keep the mobile App Bundle minimal.
 */

import { spawnSync } from "node:child_process"
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const webRoot = path.resolve(here, "..")
const distDir = path.join(webRoot, ".next-mobile")
const outDir = path.join(webRoot, "out-mobile")
const skipBuild = process.argv.includes("--skip-build")

function run(cmd, args, env) {
  console.log(`$ ${cmd} ${args.join(" ")}`)
  const res = spawnSync(cmd, args, {
    cwd: webRoot,
    env,
    stdio: "inherit",
    shell: process.platform === "win32",
  })
  if (res.status !== 0) {
    console.error(`${cmd} ${args.join(" ")} failed (${res.status ?? res.signal})`)
    process.exit(res.status ?? 1)
  }
}

if (!skipBuild) {
  rmSync(distDir, { recursive: true, force: true })
  run("corepack", ["yarn", "build"], {
    ...process.env,
    AA_MOBILE_EMBED: "1",
    NEXT_TELEMETRY_DISABLED: "1",
  })
}

// Next.js 16 with `output: "export"` + `distDir: ".next-mobile"` writes the static export
// either directly into `.next-mobile/` or into `out/` depending on version; detect cleanly.
function locateExportRoot() {
  const candidates = [distDir, path.join(webRoot, "out")]
  for (const dir of candidates) {
    if (existsSync(path.join(dir, "embed.html")) || existsSync(path.join(dir, "embed", "index.html"))) {
      return dir
    }
  }
  return null
}

const exportRoot = locateExportRoot()
if (!exportRoot) {
  console.error(`Static export for /embed not found in ${distDir} or ${path.join(webRoot, "out")}`)
  process.exit(1)
}

const embedHtmlSrc = existsSync(path.join(exportRoot, "embed.html"))
  ? path.join(exportRoot, "embed.html")
  : path.join(exportRoot, "embed", "index.html")
const embedTxtSrc = existsSync(path.join(exportRoot, "embed.txt"))
  ? path.join(exportRoot, "embed.txt")
  : path.join(exportRoot, "embed", "index.txt")

const staticSrcRoot = path.join(exportRoot, "_next", "static")
if (!existsSync(staticSrcRoot)) {
  console.error(`Missing _next/static directory in ${exportRoot}`)
  process.exit(1)
}

function walkFiles(dir) {
  const out = []
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry)
    const st = statSync(full)
    if (st.isDirectory()) out.push(...walkFiles(full))
    else out.push(full)
  }
  return out
}

// Build a lookup of all files under `_next/static/` indexed by relative POSIX path and by basename.
const allStaticFiles = walkFiles(staticSrcRoot)
const staticByRel = new Map()
const staticBySuffix = new Map()
for (const abs of allStaticFiles) {
  if (abs.endsWith(".map")) continue
  const rel = path.relative(exportRoot, abs).split(path.sep).join("/")
  staticByRel.set(rel, abs)
  const parts = rel.split("/")
  const base = parts[parts.length - 1]
  if (!staticBySuffix.has(base)) staticBySuffix.set(base, [])
  staticBySuffix.get(base).push(rel)
}

// Excluded webfont slices: mobile embed forces OS system fonts (`SF Pro` / `PingFang SC` / `Roboto`).
const EXCLUDED_FONT_PATTERNS = [/harmonyos/i, /caveat/i]
function isExcludedAsset(relPath) {
  if (relPath.endsWith(".map")) return true
  if (/\.(woff2?|ttf|otf|eot)$/i.test(relPath)) {
    return EXCLUDED_FONT_PATTERNS.some((re) => re.test(relPath))
  }
  return false
}

// Discover referenced `_next/static/...` assets starting from `embed.html` + `embed.txt`
// and recursively scanning every reachable JS / CSS chunk (covers `next/dynamic` lazy chunks,
// Shiki grammars, xterm.js, and Streamdown chunks while excluding `/admin` & `/orches`).
const STATIC_REF_RE = /_next\/static\/[A-Za-z0-9_./~%-]+\.(?:js|mjs|css|woff2?|ttf|otf|svg|png|webp|wasm)/g
const CHUNK_NAME_RE = /["'`](?:static\/chunks\/|chunks\/)?([A-Za-z0-9_.-]+\.(?:js|mjs|css))["'`]/g
const MEDIA_REF_RE = /["'`(](?:\.\.\/media\/|\/_next\/static\/media\/|static\/media\/)([A-Za-z0-9_.-]+\.[A-Za-z0-9]+)["'`)]/g

const visited = new Set()
const queue = []

function enqueueRel(rel) {
  const normalized = rel.replace(/^\/+/, "")
  if (visited.has(normalized) || isExcludedAsset(normalized)) return
  if (!staticByRel.has(normalized)) return
  visited.add(normalized)
  queue.push(normalized)
}

function scanText(text) {
  for (const m of text.matchAll(STATIC_REF_RE)) {
    enqueueRel(m[0])
  }
  for (const m of text.matchAll(CHUNK_NAME_RE)) {
    const base = m[1]
    const candidates = staticBySuffix.get(base)
    if (candidates) {
      for (const rel of candidates) enqueueRel(rel)
    }
  }
  for (const m of text.matchAll(MEDIA_REF_RE)) {
    const base = m[1]
    const candidates = staticBySuffix.get(base)
    if (candidates) {
      for (const rel of candidates) enqueueRel(rel)
    }
  }
}

const rawEmbedHtml = readFileSync(embedHtmlSrc, "utf8")
scanText(rawEmbedHtml)
if (existsSync(embedTxtSrc)) {
  scanText(readFileSync(embedTxtSrc, "utf8"))
}

// Always include Next.js build manifest files under `_next/static/<buildId>/` if present.
for (const rel of staticByRel.keys()) {
  if (rel.endsWith("_buildManifest.js") || rel.endsWith("_ssgManifest.js")) {
    enqueueRel(rel)
  }
}

while (queue.length > 0) {
  const rel = queue.shift()
  if (!/\.(?:js|mjs|css)$/.test(rel)) continue
  const abs = staticByRel.get(rel)
  if (!abs) continue
  scanText(readFileSync(abs, "utf8"))
}

// Sanity check: confirm QuickJS-WASM, Pi-Agent-Core, Orches AssistantProvider,
// desktop WorkbenchShell/IDB vault, and Ajv schema compilation (`new Function`)
// were completely tree-shaken out so strict WKWebView CSP (no `'unsafe-eval'`) holds.
const FORBIDDEN_SNIPPETS = [
  "quickjs-singlefile",
  "@earendil-works/pi-agent-core",
  "AssistantProvider",
  "aa-v3-vault",
  "WorkbenchShell",
  "Error compiling schema, function code:",
  "https://json-schema.org/draft/2020-12/schema",
]
const leaked = []
for (const rel of visited) {
  if (!/\.(?:js|mjs)$/.test(rel)) continue
  const text = readFileSync(staticByRel.get(rel), "utf8")
  for (const needle of FORBIDDEN_SNIPPETS) {
    if (text.includes(needle)) {
      leaked.push(`${rel} contains "${needle}"`)
    }
  }
}
if (leaked.length > 0) {
  console.error("Tree-shaking guard failed! Forbidden desktop/orches modules found in out-mobile/:")
  for (const item of leaked) console.error(`  - ${item}`)
  process.exit(1)
}

// Normalize `window.location.pathname` to `/embed` before Next.js App Router hydrates when the
// bundle is loaded at `/index.html` or `/` (e.g. `aa-app://app/index.html` on iOS or
// `https://appassets.androidplatform.net/index.html` on Android).
const PATH_NORMALIZE_SCRIPT = `<script>(function(){try{var p=window.location.pathname;if(p==="/"||p==="/index.html"||p.endsWith("/index.html")&&p!=="/embed/index.html"){window.history.replaceState(null,"","/embed"+window.location.search+window.location.hash);}document.documentElement.dataset.mobileEmbed="true";}catch(e){}})();</script>`

function injectBootstrap(html) {
  if (html.includes("<head>")) {
    return html.replace("<head>", `<head>${PATH_NORMALIZE_SCRIPT}`)
  }
  return `${PATH_NORMALIZE_SCRIPT}${html}`
}

const finalHtml = injectBootstrap(rawEmbedHtml)

// Stage clean `out-mobile/`.
rmSync(outDir, { recursive: true, force: true })
mkdirSync(path.join(outDir, "embed"), { recursive: true })

writeFileSync(path.join(outDir, "index.html"), finalHtml, "utf8")
writeFileSync(path.join(outDir, "embed.html"), finalHtml, "utf8")
writeFileSync(path.join(outDir, "embed", "index.html"), finalHtml, "utf8")
if (existsSync(embedTxtSrc)) {
  const txt = readFileSync(embedTxtSrc, "utf8")
  writeFileSync(path.join(outDir, "embed.txt"), txt, "utf8")
  writeFileSync(path.join(outDir, "embed", "index.txt"), txt, "utf8")
}

let totalBytes = Buffer.byteLength(finalHtml, "utf8") * 3
const copiedAssets = []
for (const rel of [...visited].sort()) {
  const src = staticByRel.get(rel)
  const dest = path.join(outDir, rel)
  mkdirSync(path.dirname(dest), { recursive: true })
  cpSync(src, dest)
  const size = statSync(dest).size
  totalBytes += size
  copiedAssets.push({ path: rel, bytes: size })
}

const manifest = {
  protocol: "aa.native/3",
  version: 3,
  entry: "index.html",
  route: "/embed",
  assetCount: copiedAssets.length,
  totalBytes,
  assets: copiedAssets,
}
writeFileSync(path.join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8")

const mb = (totalBytes / (1024 * 1024)).toFixed(2)
console.log(
  `Mobile embed bundle ready → ${path.relative(webRoot, outDir)}/ (${copiedAssets.length} static assets, ${mb} MiB)`
)
