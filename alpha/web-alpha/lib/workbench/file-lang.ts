// Single source of truth for mapping file paths/extensions to syntax highlighter languages,
// MIME types, and preview viewer categories.

const LANG_BY_EXT: Record<string, string> = {
  py: "python",
  pyi: "python",
  ts: "typescript",
  tsx: "tsx",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  jsx: "jsx",
  mjs: "javascript",
  cjs: "javascript",
  json: "json",
  jsonc: "jsonc",
  json5: "json",
  jsonl: "json",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  fish: "fish",
  ps1: "powershell",
  psm1: "powershell",
  bat: "bat",
  cmd: "bat",
  sql: "sql",
  yml: "yaml",
  yaml: "yaml",
  md: "markdown",
  markdown: "markdown",
  mdx: "mdx",
  go: "go",
  rs: "rust",
  rb: "ruby",
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  swift: "swift",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  hh: "cpp",
  cs: "csharp",
  css: "css",
  scss: "scss",
  less: "less",
  html: "html",
  htm: "html",
  xml: "xml",
  svg: "xml",
  plist: "xml",
  xsl: "xml",
  toml: "toml",
  ini: "ini",
  conf: "ini",
  cfg: "ini",
  env: "dotenv",
  properties: "properties",
  vue: "vue",
  svelte: "svelte",
  astro: "astro",
  php: "php",
  lua: "lua",
  dart: "dart",
  zig: "zig",
  scala: "scala",
  ex: "elixir",
  exs: "elixir",
  erl: "erlang",
  hs: "haskell",
  r: "r",
  tex: "latex",
  graphql: "graphql",
  gql: "graphql",
  proto: "proto",
  prisma: "prisma",
  tf: "hcl",
  tfvars: "hcl",
  hcl: "hcl",
  nix: "nix",
  groovy: "groovy",
  gradle: "groovy",
  cmake: "cmake",
  diff: "diff",
  patch: "diff",
  dockerfile: "dockerfile",
}

export const IMAGE_EXT = /\.(png|jpe?g|gif|webp|avif|bmp|ico)$/i
export const SVG_EXT = /\.svg$/i
export const PDF_EXT = /\.pdf$/i
export const MD_EXT = /\.(md|markdown|mdx)$/i
export const HTML_EXT = /\.html?$/i
export const AUDIO_EXT = /\.(mp3|wav|ogg|m4a|flac|aac|opus)$/i
export const VIDEO_EXT = /\.(mp4|webm|mov|m4v|ogv)$/i
export const CSV_EXT = /\.(csv|tsv)$/i
export const JSON_EXT = /\.(json|jsonc)$/i

/**
 * Common non-previewable binary/archive/office formats. Recognizing them upfront lets FilePreview
 * show metadata + download immediately after `fs_stat` without pulling 1 MiB of useless base64 bytes.
 */
export const NON_PREVIEWABLE_BINARY_EXT =
  /\.(zip|tar|gz|tgz|bz2|xz|7z|rar|zst|dmg|pkg|exe|msi|dll|so|dylib|wasm|class|jar|war|ear|apk|aab|ipa|deb|rpm|iso|img|bin|dat|db|sqlite|sqlite3|parquet|arrow|pyc|pyo|o|a|lib|ttf|otf|woff|woff2|eot|psd|ai|sketch|fig|blend|fbx|obj|stl|docx|doc|xlsx|xls|pptx|ppt|odt|ods|odp|pages|numbers|key|icns|cur)$/i

export type PreviewFileKind =
  | "image"
  | "svg"
  | "pdf"
  | "audio"
  | "video"
  | "markdown"
  | "html"
  | "csv"
  | "json"
  | "code"
  | "binary"

const MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  pdf: "application/pdf",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  m4a: "audio/mp4",
  flac: "audio/flac",
  aac: "audio/aac",
  opus: "audio/opus",
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  ogv: "video/ogg",
  json: "application/json",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  md: "text/markdown",
  txt: "text/plain",
  html: "text/html",
  htm: "text/html",
  xml: "application/xml",
}

export function mimeOfPath(path: string): string {
  const base = path.split(/[\\/]/).pop() ?? ""
  const ext = (base.split(".").slice(1).pop() ?? "").toLowerCase()
  return MIME_BY_EXT[ext] ?? "application/octet-stream"
}

export function classifyPreviewFile(path: string): PreviewFileKind {
  if (SVG_EXT.test(path)) return "svg"
  if (IMAGE_EXT.test(path)) return "image"
  if (PDF_EXT.test(path)) return "pdf"
  if (AUDIO_EXT.test(path)) return "audio"
  if (VIDEO_EXT.test(path)) return "video"
  if (MD_EXT.test(path)) return "markdown"
  if (HTML_EXT.test(path)) return "html"
  if (CSV_EXT.test(path)) return "csv"
  if (JSON_EXT.test(path)) return "json"
  if (NON_PREVIEWABLE_BINARY_EXT.test(path)) return "binary"
  return "code"
}

export function languageForPath(path: string, fallback = "text"): string {
  const base = path.split(/[\\/]/).pop() ?? ""
  if (/^dockerfile(\..+)?$/i.test(base)) return "dockerfile"
  if (/^(gnu)?makefile$/i.test(base)) return "makefile"
  if (/^cmakelists\.txt$/i.test(base)) return "cmake"
  if (/^\.env(\..+)?$/i.test(base)) return "dotenv"
  if (/^\.(bash|zsh)(rc|profile|_profile|_aliases)?$/i.test(base)) return "bash"
  if (/^\.(git|docker|npm|eslint|prettier)ignore$/i.test(base)) return "ini"
  const ext = (base.split(".").slice(1).pop() ?? "").toLowerCase()
  return LANG_BY_EXT[ext] ?? fallback
}
