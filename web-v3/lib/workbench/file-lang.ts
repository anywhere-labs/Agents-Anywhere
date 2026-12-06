// Single source of truth for mapping file paths/extensions to syntax highlighter languages.
const LANG_BY_EXT: Record<string, string> = {
  py: "python",
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  json: "json",
  jsonc: "json",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  sql: "sql",
  yml: "yaml",
  yaml: "yaml",
  md: "markdown",
  mdx: "markdown",
  go: "go",
  rs: "rust",
  rb: "ruby",
  java: "java",
  kt: "kotlin",
  swift: "swift",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  hpp: "cpp",
  css: "css",
  scss: "scss",
  html: "html",
  xml: "xml",
  toml: "toml",
  vue: "vue",
  svelte: "svelte",
  php: "php",
  lua: "lua",
  dockerfile: "dockerfile",
}

export function languageForPath(path: string, fallback = "text"): string {
  const base = path.split(/[\\/]/).pop() ?? ""
  if (/^dockerfile$/i.test(base)) return "dockerfile"
  if (/^makefile$/i.test(base)) return "makefile"
  const ext = (base.split(".").slice(1).pop() ?? "").toLowerCase()
  return LANG_BY_EXT[ext] ?? fallback
}
