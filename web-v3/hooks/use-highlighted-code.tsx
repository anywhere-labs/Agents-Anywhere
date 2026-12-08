"use client"

import * as React from "react"

import { hasAnsiColor, stripAnsi, terminalText } from "@/components/conversation/text"
import { ansiReady, codeHighlighter, highlightAnsi, loadAnsi } from "@/lib/highlighter"

type Tokens = NonNullable<ReturnType<typeof codeHighlighter.highlight>>["tokens"]
type Themes = ReturnType<typeof codeHighlighter.getThemes>

/**
 * AI Elements' Code Block hook, on Streamdown's Shiki plugin: one React node per line. The plugin answers from its cache
 * at once, or later through the callback; while a block streams, lines that have not changed keep the colours of the
 * last result and only the new ones show plain until it arrives, so nothing flickers.
 */
export function useHighlightedCode(
  value: string,
  language: string,
  isIncomplete = false,
  themes: Themes = codeHighlighter.getThemes()
) {
  const code = value.endsWith("\n") ? value.slice(0, -1) : value
  const [asyncResult, setAsyncResult] = React.useState<{
    code: string
    language: string
    tokens: Tokens
  } | null>(null)

  const syncTokens = React.useMemo(() => {
    const res = codeHighlighter.highlight({
      code,
      language: (language || "text") as Parameters<typeof codeHighlighter.highlight>[0]["language"],
      themes,
      isIncomplete,
    })
    return res?.tokens ?? null
  }, [code, language, isIncomplete, themes])

  React.useEffect(() => {
    if (syncTokens) return
    let live = true
    const sync = codeHighlighter.highlight(
      {
        code,
        language: (language || "text") as Parameters<typeof codeHighlighter.highlight>[0]["language"],
        themes,
        isIncomplete,
      },
      (r) => {
        if (live) setAsyncResult({ code, language, tokens: r.tokens })
      }
    )
    if (sync) {
      queueMicrotask(() => {
        if (live) setAsyncResult({ code, language, tokens: sync.tokens })
      })
    }
    return () => {
      live = false
    }
  }, [code, language, isIncomplete, themes, syncTokens])

  return React.useMemo(() => {
    const lines = code.split("\n")
    const tokens =
      syncTokens ??
      (asyncResult?.language === language && asyncResult.code === code ? asyncResult.tokens : [])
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
  }, [code, language, syncTokens, asyncResult])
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
