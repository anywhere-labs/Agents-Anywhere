#!/usr/bin/env node
/**
 * Compile structured `changelog/<version>/changelog.md` entries into a static TypeScript
 * module (`web-v3/lib/generated/changelog.ts`) filtered to `version <= localVersion` and
 * sorted newest-first by strict SemVer precedence.
 *
 * Usage:
 *   node scripts/generate-changelog.mjs          # generate/update lib/generated/changelog.ts
 *   node scripts/generate-changelog.mjs --check  # fail with non-zero exit if output is out of date
 */
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/
const NUMERIC_ID_RE = /^(0|[1-9]\d*)$/
const LOCALIZED_FILENAME_RE = /^changelog\.([A-Za-z0-9-]+)\.md$/

export function parseSemver(raw) {
  const trimmed = String(raw ?? "").trim()
  const m = SEMVER_RE.exec(trimmed)
  if (!m) return null
  return {
    raw: trimmed,
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split(".") : [],
  }
}

/**
 * Strict SemVer 2.0.0 comparison (`-1` if a < b, `0` if equal, `1` if a > b).
 * Prerelease versions have lower precedence than the associated normal version.
 */
export function compareSemver(aRaw, bRaw) {
  const a = typeof aRaw === "string" ? parseSemver(aRaw) : aRaw
  const b = typeof bRaw === "string" ? parseSemver(bRaw) : bRaw
  if (!a || !b) {
    throw new Error(`Invalid SemVer value: ${!a ? aRaw : bRaw}`)
  }
  if (a.major !== b.major) return a.major < b.major ? -1 : 1
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1

  const aPre = a.prerelease
  const bPre = b.prerelease
  if (aPre.length === 0 && bPre.length === 0) return 0
  if (aPre.length === 0) return 1
  if (bPre.length === 0) return -1

  const len = Math.max(aPre.length, bPre.length)
  for (let i = 0; i < len; i += 1) {
    if (i >= aPre.length) return -1
    if (i >= bPre.length) return 1
    const ai = aPre[i]
    const bi = bPre[i]
    if (ai === bi) continue
    const aNum = NUMERIC_ID_RE.test(ai)
    const bNum = NUMERIC_ID_RE.test(bi)
    if (aNum && bNum) {
      const diff = Number(ai) - Number(bi)
      if (diff !== 0) return diff < 0 ? -1 : 1
    } else if (aNum !== bNum) {
      // Numeric identifiers always have lower precedence than non-numeric identifiers.
      return aNum ? -1 : 1
    } else {
      return ai < bi ? -1 : 1
    }
  }
  return 0
}

function unquoteYamlScalar(raw) {
  const trimmed = raw.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

/**
 * Parse an optional lightweight YAML frontmatter block (`date`, `title`) and return trimmed Markdown body.
 */
export function parseChangelogDocument(raw) {
  const normalized = String(raw ?? "").replace(/\r\n?/g, "\n")
  let date = null
  let title = null
  let body = normalized

  if (normalized.startsWith("---\n")) {
    const closeIdx = normalized.indexOf("\n---\n", 4)
    const closeAtEof = closeIdx === -1 && normalized.endsWith("\n---") ? normalized.length - 4 : -1
    const endIdx = closeIdx !== -1 ? closeIdx : closeAtEof
    if (endIdx !== -1) {
      const frontmatter = normalized.slice(4, endIdx)
      for (const line of frontmatter.split("\n")) {
        const sep = line.indexOf(":")
        if (sep <= 0) continue
        const key = line.slice(0, sep).trim().toLowerCase()
        const val = unquoteYamlScalar(line.slice(sep + 1))
        if (!val) continue
        if (key === "date") date = val
        else if (key === "title") title = val
      }
      body = closeIdx !== -1 ? normalized.slice(closeIdx + 5) : ""
    }
  }

  return {
    date,
    title,
    markdown: body.trim(),
  }
}

/**
 * Resolve the shared `changelog/` directory for both `web-v3/` (`../changelog`)
 * and `alpha/web-alpha/` (`../../changelog`).
 */
export function resolveChangelogDir(webRoot) {
  const direct = path.resolve(webRoot, "..", "changelog")
  if (fs.existsSync(direct)) return direct
  const parent = path.resolve(webRoot, "..", "..", "changelog")
  if (fs.existsSync(parent)) return parent
  return direct
}

/**
 * Determine whether a changelog entry `entryVer` should be included for `targetVer`.
 *
 * - For Stable/Beta/RC builds, strictly include `entryVer <= targetVer` under SemVer 2.0.0.
 * - For Alpha builds (`X.Y.Z-alpha.*`), strict SemVer would sort `alpha` below `beta` on the
 *   same core `(X, Y, Z)` and hide every `X.Y.Z-beta.*` note; instead include all earlier core
 *   versions, all sibling prereleases (`beta`/`rc`) on the same core `(X, Y, Z)`, and alpha
 *   entries `<= targetVer`, while still hiding future core versions and unreleased final `X.Y.Z`.
 */
export function isChangelogVersionIncluded(entryVer, targetVer) {
  const entry = typeof entryVer === "string" ? parseSemver(entryVer) : entryVer
  const target = typeof targetVer === "string" ? parseSemver(targetVer) : targetVer
  if (!entry || !target) {
    throw new Error(`Invalid SemVer value: ${!entry ? entryVer : targetVer}`)
  }
  if (target.prerelease[0] !== "alpha") {
    return compareSemver(entry, target) <= 0
  }
  if (entry.major !== target.major) return entry.major < target.major
  if (entry.minor !== target.minor) return entry.minor < target.minor
  if (entry.patch !== target.patch) return entry.patch < target.patch
  // Same (major, minor, patch): exclude unreleased final X.Y.Z, filter alpha <= target, include beta/rc.
  if (entry.prerelease.length === 0) return false
  if (entry.prerelease[0] === "alpha") return compareSemver(entry, target) <= 0
  return true
}

/**
 * Scan `<changelogDir>/<version>/changelog.md` (and optional `changelog.<locale>.md` files),
 * filter to included versions for `localVersion`, and sort descending by SemVer.
 */
export function collectChangelogEntries({ changelogDir, localVersion }) {
  const targetVer = parseSemver(localVersion)
  if (!targetVer) {
    throw new Error(`Invalid localVersion in package.json: "${localVersion}"`)
  }
  if (!fs.existsSync(changelogDir)) {
    return []
  }

  const dirents = fs.readdirSync(changelogDir, { withFileTypes: true })
  const entries = []

  for (const dirent of dirents) {
    if (!dirent.isDirectory()) continue
    if (dirent.name.startsWith(".")) continue
    const parsedVer = parseSemver(dirent.name)
    if (!parsedVer) {
      throw new Error(
        `Invalid changelog version directory "${dirent.name}" in ${changelogDir} (expected SemVer like 3.0.0-beta.4 or 3.0.0)`
      )
    }
    const versionDir = path.join(changelogDir, dirent.name)
    const defaultPath = path.join(versionDir, "changelog.md")
    if (!fs.existsSync(defaultPath)) {
      throw new Error(`Missing required changelog.md inside ${versionDir}`)
    }

    if (!isChangelogVersionIncluded(parsedVer, targetVer)) {
      continue
    }

    const baseDoc = parseChangelogDocument(fs.readFileSync(defaultPath, "utf8"))
    const localized = {}
    const localizedTitles = {}

    for (const file of fs.readdirSync(versionDir, { withFileTypes: true })) {
      if (!file.isFile()) continue
      const match = LOCALIZED_FILENAME_RE.exec(file.name)
      if (!match) continue
      const locale = match[1]
      const locDoc = parseChangelogDocument(fs.readFileSync(path.join(versionDir, file.name), "utf8"))
      if (locDoc.markdown) localized[locale] = locDoc.markdown
      if (locDoc.title) localizedTitles[locale] = locDoc.title
    }

    entries.push({
      version: parsedVer.raw,
      date: baseDoc.date,
      title: baseDoc.title,
      markdown: baseDoc.markdown,
      ...(Object.keys(localized).length > 0 ? { localized } : {}),
      ...(Object.keys(localizedTitles).length > 0 ? { localizedTitles } : {}),
    })
  }

  entries.sort((a, b) => compareSemver(b.version, a.version))
  return entries
}

export function renderChangelogModule({ localVersion, entries }) {
  return [
    "// AUTO-GENERATED BY web-v3/scripts/generate-changelog.mjs — DO NOT EDIT BY HAND.",
    "// Source: changelog/<version>/changelog.md (filtered to versions <= web-v3/package.json version).",
    "",
    "export interface CompiledChangelogEntry {",
    "  readonly version: string",
    "  readonly date: string | null",
    "  readonly title: string | null",
    "  readonly markdown: string",
    "  readonly localized?: Readonly<Record<string, string>>",
    "  readonly localizedTitles?: Readonly<Record<string, string>>",
    "}",
    "",
    `export const COMPILED_APP_VERSION = ${JSON.stringify(localVersion)} as const`,
    "",
    `export const COMPILED_CHANGELOG: readonly CompiledChangelogEntry[] = ${JSON.stringify(entries, null, 2)}`,
    "",
  ].join("\n")
}

export function runGenerator({
  changelogDir,
  localVersion,
  outputPath,
  check = false,
}) {
  const entries = collectChangelogEntries({ changelogDir, localVersion })
  const rendered = renderChangelogModule({ localVersion, entries })
  const existing = fs.existsSync(outputPath) ? fs.readFileSync(outputPath, "utf8") : null

  if (check) {
    if (existing !== rendered) {
      throw new Error(
        `Compiled changelog drift detected at ${outputPath}. Run 'corepack yarn changelog:generate' to update.`
      )
    }
    return { status: "up-to-date", count: entries.length, localVersion }
  }

  if (existing !== rendered) {
    fs.mkdirSync(path.dirname(outputPath), { recursive: true })
    fs.writeFileSync(outputPath, rendered, "utf8")
  }
  return { status: existing === rendered ? "unchanged" : "written", count: entries.length, localVersion }
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))

if (isDirectExecution) {
  const args = process.argv.slice(2)
  const check = args.includes("--check")
  const scriptDir = path.dirname(fileURLToPath(import.meta.url))
  const webRoot = path.resolve(scriptDir, "..")

  const pkg = JSON.parse(fs.readFileSync(path.join(webRoot, "package.json"), "utf8"))
  const localVersion = String(pkg.version ?? "").trim()
  const changelogDir = resolveChangelogDir(webRoot)
  const outputPath = path.join(webRoot, "lib/generated/changelog.ts")

  try {
    const res = runGenerator({ changelogDir, localVersion, outputPath, check })
    if (check) {
      console.log(`web-v3 changelog check passed (${res.count} version(s) compiled for v${res.localVersion}).`)
    } else {
      console.log(`Compiled ${res.count} changelog version(s) for v${res.localVersion} → lib/generated/changelog.ts.`)
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  }
}
