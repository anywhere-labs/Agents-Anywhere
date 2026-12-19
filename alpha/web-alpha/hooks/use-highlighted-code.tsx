"use client"

import * as React from "react"

import { hasAnsiColor, stripAnsi, terminalText } from "@/components/conversation/text"
import { ansiReady, codeHighlighter, highlightAnsi, loadAnsi } from "@/lib/highlighter"

type Tokens = NonNullable<ReturnType<typeof codeHighlighter.highlight>>["tokens"]
type Themes = ReturnType<typeof codeHighlighter.getThemes>

/** Minimum interval (ms) between Shiki re-tokenizations while a code fence is still streaming (`isIncomplete`). */
const STREAM_HIGHLIGHT_INTERVAL_MS = 120

/**
 * AI Elements' Code Block hook, on Streamdown's Shiki plugin: one React node per line. The plugin answers from its cache
 * at once, or later through the callback; while a block streams, tokenization is throttled (~8Hz) while live text keeps
 * updating immediately — lines that have not changed keep their cached colours and only newly streamed lines show plain
 * until the next tick, then snap to full highlighting the instant the fence completes.
 */
export function useHighlightedCode(
  value: string,
  language: string,
  isIncomplete = false,
  themes: Themes = codeHighlighter.getThemes()
) {
  const code = value.endsWith("\n") ? value.slice(0, -1) : value
  const [throttledCode, setThrottledCode] = React.useState(code)
  const lastTokenizedAtRef = React.useRef(0)

  React.useEffect(() => {
    if (!isIncomplete) {
      setThrottledCode(code)
      return
    }
    if (code === throttledCode) return
    const now = Date.now()
    const remaining = STREAM_HIGHLIGHT_INTERVAL_MS - (now - lastTokenizedAtRef.current)
    if (remaining <= 0) {
      lastTokenizedAtRef.current = now
      setThrottledCode(code)
      return
    }
    const timer = setTimeout(() => {
      lastTokenizedAtRef.current = Date.now()
      setThrottledCode(code)
    }, remaining)
    return () => clearTimeout(timer)
  }, [code, isIncomplete, throttledCode])

  const targetCode = isIncomplete ? throttledCode : code

  const [asyncResult, setAsyncResult] = React.useState<{
    code: string
    language: string
    themes: Themes
    tokens: Tokens
  } | null>(null)

  const syncTokens = React.useMemo(() => {
    const res = codeHighlighter.highlight({
      code: targetCode,
      language: (language || "text") as Parameters<typeof codeHighlighter.highlight>[0]["language"],
      themes,
      isIncomplete,
    })
    return res?.tokens ?? null
  }, [targetCode, language, isIncomplete, themes])

  React.useEffect(() => {
    if (syncTokens) return
    let live = true
    const sync = codeHighlighter.highlight(
      {
        code: targetCode,
        language: (language || "text") as Parameters<typeof codeHighlighter.highlight>[0]["language"],
        themes,
        isIncomplete,
      },
      (r) => {
        if (live) setAsyncResult({ code: targetCode, language, themes, tokens: r.tokens })
      }
    )
    if (sync) {
      queueMicrotask(() => {
        if (live) setAsyncResult({ code: targetCode, language, themes, tokens: sync.tokens })
      })
    }
    return () => {
      live = false
    }
  }, [targetCode, language, isIncomplete, themes, syncTokens])

  return React.useMemo(() => {
    const lines = code.split("\n")
    // While streaming (`isIncomplete`) or completing a streamed fence, `@streamdown/code` skips
    // synchronous cache writes so `syncTokens` is null on every throttled tick. Reuse the most
    // recent async tokens for the same language/themes; the per-line exact content check below
    // keeps every already-completed line colored with zero monochrome flicker while only the
    // newly changing tail line shows plain until the next async pass resolves.
    const sameAsyncContext =
      asyncResult !== null &&
      asyncResult.language === language &&
      asyncResult.themes[0] === themes[0] &&
      asyncResult.themes[1] === themes[1]
    const reusableAsyncTokens =
      sameAsyncContext &&
      (asyncResult.code === targetCode || isIncomplete || code.startsWith(asyncResult.code))
        ? asyncResult.tokens
        : []
    const tokens = syncTokens ?? reusableAsyncTokens
    return lines.map((line, i) => {
      const row = tokens[i]
      if (!row || row.map((t) => t.content).join("") !== line) return line
      return row.map((t, j) => (
        <span
          key={j}
          style={
            {
              "--shiki-light": t.htmlStyle?.color ?? t.color,
              "--shiki-dark": t.htmlStyle?.["--shiki-dark"],
            } as React.CSSProperties
          }
          className="text-(--shiki-light) dark:text-(--shiki-dark)"
        >
          {t.content}
        </span>
      ))
    })
  }, [code, targetCode, language, themes, isIncomplete, syncTokens, asyncResult])
}

/**
 * A command's output for a terminal block: cleaned up as a terminal would show it (`terminalText`) and, when it carries
 * colour codes, coloured with the terminal themes. Output without colour codes stays one plain text node, as before;
 * coloured output shows plain (codes removed) until the ANSI highlighter has loaded.
 */
export function useTerminalOutput(text: string): React.ReactNode {
  const clean = React.useMemo(() => terminalText(text), [text])
  const colored = React.useMemo(() => hasAnsiColor(clean), [clean])
  const [ready, setReady] = React.useState(ansiReady)

  React.useEffect(() => {
    if (!colored || ready) return
    let live = true
    void loadAnsi().then((h) => {
      if (live && h) setReady(true)
    })
    return () => {
      live = false
    }
  }, [colored, ready])

  return React.useMemo(() => {
    if (!colored) return clean
    const tokens = ready ? highlightAnsi(clean) : null
    if (!tokens) return stripAnsi(clean)
    return tokens.map((row, i) => (
      <React.Fragment key={i}>
        {i > 0 && "\n"}
        {row.map((t, j) => {
          const s = t.htmlStyle ?? {}
          return (
            <span
              key={j}
              style={
                {
                  "--shiki-light": s.color ?? t.color,
                  "--shiki-dark": s["--shiki-dark"],
                  fontWeight: s["--shiki-light-font-weight"],
                  fontStyle: s["--shiki-light-font-style"],
                  textDecoration: s["--shiki-light-text-decoration"],
                } as React.CSSProperties
              }
              className="text-(--shiki-light) dark:text-(--shiki-dark)"
            >
              {t.content}
            </span>
          )
        })}
      </React.Fragment>
    ))
  }, [clean, colored, ready])
}
