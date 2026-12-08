"use client"

// Syntax highlighting for every code block in the thread (Markdown fences, file reads, diffs), through Streamdown's own
// Shiki plugin (@streamdown/code), so there is one Shiki in the app and Streamdown, Code Block and the tool details
// share its highlighter, grammar cache and incremental streaming tokenizer.
//
// Loaded the first time something is highlighted, not at start-up: the renderer's start-up time is the time to its
// first frame, and Shiki (with its regex engine) is a large part of the script. Until it is there, code shows plain and
// the result arrives through the callback, which is how the plugin answers an uncached request anyway.
import type { CodeHighlighterPlugin } from '@streamdown/code'
import type { HighlighterCore, ThemedToken } from 'shiki/core'

type Plugin = CodeHighlighterPlugin
type Themes = ReturnType<Plugin['getThemes']>
const THEMES: Themes = ['github-light', 'github-dark']

/**
 * Terminal blocks (a command and what it printed) use Vitesse: quiet colours that sit on the plain code-block
 * background in both modes, and a full 16-colour terminal palette, so a command's own colour codes come out in the
 * same family as the highlighted command line.
 */
export const TERMINAL_THEMES: Themes = ['vitesse-light', 'vitesse-dark']

let real: Plugin | null = null
let loading: Promise<Plugin> | null = null
const load = () =>
  (loading ??= import('@streamdown/code').then((m) => {
    real = m.createCodePlugin({ themes: THEMES })
    return real
  }))

export const codeHighlighter: Plugin = {
  name: 'shiki',
  type: 'code-highlighter',
  getThemes: () => THEMES,
  getSupportedLanguages: () => real?.getSupportedLanguages() ?? [],
  // Before it has loaded: say yes, and fall back to plain text if the language turns out not to be there.
  supportsLanguage: (language) => real?.supportsLanguage(language) ?? true,
  highlight(options, callback) {
    if (real) return real.highlight(options, callback)
    void load().then((p) => {
      const sync = p.highlight(options, callback)
      if (sync) callback?.(sync)
    })
    return null
  },
}

// Colour codes in terminal output. The plugin has no `ansi` language (it is a Shiki built-in, not a grammar), so this
// is a second, grammar-less Shiki core with only the terminal themes; it is loaded the first time some output has
// colour codes, and tokenizes synchronously from then on (no grammar, so it is cheap enough to redo on every push).
let ansi: HighlighterCore | null = null
let ansiLoading: Promise<HighlighterCore | null> | null = null

export const ansiReady = () => ansi !== null

export const loadAnsi = () =>
  (ansiLoading ??= Promise.all([
    import('shiki/core'),
    import('shiki/engine/javascript'),
    import('@shikijs/themes/vitesse-light'),
    import('@shikijs/themes/vitesse-dark'),
  ])
    .then(async ([core, js, light, dark]) => {
      ansi = await core.createHighlighterCore({
        themes: [light.default, dark.default],
        langs: [],
        engine: js.createJavaScriptRegexEngine(),
      })
      return ansi
    })
    .catch((error: unknown) => {
      console.error('[highlighter] terminal colours unavailable:', error)
      return null
    }))

/** Lines of tokens for text with colour codes, or null until `loadAnsi` has finished. */
export function highlightAnsi(text: string): ThemedToken[][] | null {
  if (!ansi) return null
  const [light, dark] = TERMINAL_THEMES as [string, string]
  return ansi.codeToTokens(text, { lang: 'ansi', themes: { light, dark } }).tokens
}
