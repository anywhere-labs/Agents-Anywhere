import { describe, expect, it } from "vitest"

import {
  findExactDirEntry,
  matchDirName,
  rankDirEntries,
  resolveTypedFilter,
  sameDirPath,
  splitTypedPath,
} from "@/lib/workbench/folder-filter"

const names = (entries: { name: string }[]) => entries.map((e) => e.name)
const dirs = (...list: string[]) => list.map((name) => ({ name, path: `/p/${name}` }))

describe("splitTypedPath", () => {
  it("splits POSIX paths at the last separator and keeps the root", () => {
    expect(splitTypedPath("/Users/mt/pro")).toEqual({ dir: "/Users/mt", query: "pro" })
    expect(splitTypedPath("/Users/mt/")).toEqual({ dir: "/Users/mt", query: "" })
    expect(splitTypedPath("/Users//pro")).toEqual({ dir: "/Users", query: "pro" })
    expect(splitTypedPath("/us")).toEqual({ dir: "/", query: "us" })
    expect(splitTypedPath("~/pro")).toEqual({ dir: "~", query: "pro" })
  })

  it("splits Windows paths with either separator and keeps the drive root", () => {
    expect(splitTypedPath("C:\\Users\\me\\Doc")).toEqual({ dir: "C:\\Users\\me", query: "Doc" })
    expect(splitTypedPath("C:\\Wo")).toEqual({ dir: "C:\\", query: "Wo" })
    expect(splitTypedPath("D:/code/aa")).toEqual({ dir: "D:/code", query: "aa" })
  })

  it("returns no directory when there is no separator", () => {
    expect(splitTypedPath("agents")).toEqual({ dir: null, query: "agents" })
  })
})

describe("sameDirPath", () => {
  it("ignores trailing separators and Windows case/separator differences", () => {
    expect(sameDirPath("/Users/mt/", "/Users/mt")).toBe(true)
    expect(sameDirPath("/", "/")).toBe(true)
    expect(sameDirPath("/Users/MT", "/Users/mt")).toBe(false)
    expect(sameDirPath("c:/work", "C:\\Work\\")).toBe(true)
    expect(sameDirPath("C:\\", "c:/")).toBe(true)
  })
})

describe("resolveTypedFilter", () => {
  const listing = "/Users/mt/project"

  it("shows everything while the box holds the listed folder", () => {
    expect(resolveTypedFilter("/Users/mt/project", listing)).toEqual({ kind: "all" })
    expect(resolveTypedFilter("/Users/mt/project/", listing)).toEqual({ kind: "all" })
    expect(resolveTypedFilter("  ", listing)).toEqual({ kind: "all" })
    expect(resolveTypedFilter("anything", null)).toEqual({ kind: "all" })
  })

  it("filters the listed folder by the last segment", () => {
    expect(resolveTypedFilter("/Users/mt/project/Ag", listing)).toEqual({ kind: "filter", query: "Ag" })
    expect(resolveTypedFilter("web", listing)).toEqual({ kind: "filter", query: "web" })
  })

  it("asks to browse a different parent directory first", () => {
    expect(resolveTypedFilter("/Users/mt/pro", listing)).toEqual({ kind: "load", dir: "/Users/mt", query: "pro" })
    expect(resolveTypedFilter("/Users/mt/project/web-v3/", listing)).toEqual({
      kind: "load",
      dir: "/Users/mt/project/web-v3",
      query: "",
    })
  })

  it("treats the raw requested path (e.g. ~) as the listed folder so it doesn't reload forever", () => {
    expect(resolveTypedFilter("~/pro", "/Users/mt")).toEqual({ kind: "load", dir: "~", query: "pro" })
    expect(resolveTypedFilter("~/pro", "/Users/mt", "~")).toEqual({ kind: "filter", query: "pro" })
    expect(resolveTypedFilter("~", "/Users/mt", "~")).toEqual({ kind: "all" })
  })

  it("filters the Windows drives list by drive letter", () => {
    expect(resolveTypedFilter("C", "/")).toEqual({ kind: "filter", query: "C" })
    expect(resolveTypedFilter("C:\\", "/")).toEqual({ kind: "load", dir: "C:\\", query: "" })
  })
})

describe("matchDirName tiers", () => {
  it("ranks exact, prefix, word start, substring and in-order characters", () => {
    expect(matchDirName("An", "an")).toEqual({ tier: 0, pos: 0 })
    expect(matchDirName("android-v3", "an")).toEqual({ tier: 1, pos: 0 })
    expect(matchDirName("Agents-Anywhere", "an")).toEqual({ tier: 2, pos: 7 })
    expect(matchDirName("my_android", "an")).toEqual({ tier: 2, pos: 3 })
    expect(matchDirName("myAndroid", "an")).toEqual({ tier: 2, pos: 2 })
    expect(matchDirName("dot.android", "an")).toEqual({ tier: 2, pos: 4 })
    expect(matchDirName("orchestrans", "an")).toEqual({ tier: 3, pos: 8 })
    expect(matchDirName("aa-alpha", "an")).toBeNull()
    expect(matchDirName("Agents-Anywhere", "aaw")).toEqual({ tier: 4, pos: 0 })
    expect(matchDirName("alpha", "xyz")).toBeNull()
  })

  it("is case-insensitive", () => {
    expect(matchDirName("README", "read")).toEqual({ tier: 1, pos: 0 })
    expect(matchDirName("readme", "READ")).toEqual({ tier: 1, pos: 0 })
  })
})

describe("rankDirEntries", () => {
  it("keeps only matches, ordered by tier, position, length, then name", () => {
    const entries = dirs("orchestrans", "Agents-Anywhere", "zz-banana", "android-v3", "an", "alpha", "Anaconda", "docs")
    expect(names(rankDirEntries(entries, "an"))).toEqual([
      "an", // exact
      "Anaconda", // prefix, shorter first
      "android-v3",
      "Agents-Anywhere", // word start
      "zz-banana", // substring at 4
      "orchestrans", // substring at 8
    ])
  })

  it("places in-order character matches last", () => {
    const entries = dirs("server-v3", "Agents-Anywhere", "aaw-tools", "a-a-w")
    expect(names(rankDirEntries(entries, "aaw"))).toEqual(["aaw-tools", "a-a-w", "Agents-Anywhere"])
  })

  it("returns everything in the original order for an empty query", () => {
    const entries = dirs("b", "a")
    expect(names(rankDirEntries(entries, ""))).toEqual(["b", "a"])
  })
})

describe("findExactDirEntry", () => {
  it("prefers a case-sensitive hit, then a unique case-insensitive one", () => {
    expect(findExactDirEntry(dirs("Docs", "docs"), "docs")?.name).toBe("docs")
    expect(findExactDirEntry(dirs("Docs", "src"), "docs")?.name).toBe("Docs")
    expect(findExactDirEntry(dirs("Docs", "DOCS"), "docs")).toBeNull()
    expect(findExactDirEntry(dirs("Docs"), "Do")).toBeNull()
    expect(findExactDirEntry(dirs("Docs"), "")).toBeNull()
  })
})
