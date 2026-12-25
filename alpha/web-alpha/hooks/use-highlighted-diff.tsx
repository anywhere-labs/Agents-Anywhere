"use client"

import * as React from "react"

import { useHighlightedCode } from "@/hooks/use-highlighted-code"
import { diffSides, mergeDiffSides, type DiffLine } from "@/lib/workbench/unified-diff"

/** Above this many lines a diff or file preview stays plain: highlighting it would hold up the panel. */
export const HIGHLIGHT_MAX_LINES = 2000

/**
 * A diff's lines, syntax-highlighted in `language` (empty: plain). The old and new versions are highlighted as whole
 * texts and each line takes its colours from the version it belongs to; until the highlighter answers, lines show
 * plain.
 */
export function useHighlightedDiff(lines: DiffLine[], language: string): React.ReactNode[] {
  const lang = lines.length <= HIGHLIGHT_MAX_LINES ? language : ""
  const sides = React.useMemo(() => (lang ? diffSides(lines) : { old: "", new: "" }), [lines, lang])
  const before = useHighlightedCode(sides.old, lang)
  const after = useHighlightedCode(sides.new, lang)
  return React.useMemo(
    () => (lang ? mergeDiffSides(lines, before, after) : lines.map((l) => l.text)),
    [lines, lang, before, after]
  )
}
