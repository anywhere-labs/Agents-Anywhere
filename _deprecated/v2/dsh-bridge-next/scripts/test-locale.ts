import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { runInNewContext } from 'node:vm'
import { createElement, useSyncExternalStore, type ComponentType } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { LOCALE_NS, type Translate } from '../src/client/locales.ts'

/** Load the published DSH ui-primitives factory just as the browser module loader does. */
export function loadTestPrimitives(
  requireModule: (id: string) => unknown,
  win: Record<string, unknown>,
  globals: Record<string, unknown> = {},
): Record<string, unknown> {
  const require = createRequire(import.meta.url)
  const chunks = new Map<string, (req: (id: string) => unknown) => unknown>()
  let entry: ((req: (id: string) => unknown) => unknown) | undefined
  const previous = win.__ModuleLoader__
  win.__ModuleLoader__ = {
    load: ({ chunk, factory }: { chunk?: string; factory: (req: (id: string) => unknown) => unknown }) => {
      if (chunk) chunks.set(chunk, factory)
      else entry = factory
    },
  }
  try {
    runInNewContext(readFileSync(require.resolve('@deepseek-ai/dsh-client-ui-primitives/client'), 'utf8'), {
      ...globals, window: win,
    })
  } finally {
    if (previous === undefined) delete win.__ModuleLoader__
    else win.__ModuleLoader__ = previous
  }
  if (!entry) throw new Error('DSH ui-primitives factory did not register')
  const loaded = new Map<string, unknown>()
  const resolve = (id: string): unknown => {
    if (id.startsWith('./')) {
      const name = id.slice(2)
      if (!loaded.has(name)) {
        const factory = chunks.get(name)
        if (!factory) throw new Error(`Missing ui-primitives chunk: ${id}`)
        loaded.set(name, factory(resolve))
      }
      return loaded.get(name)
    }
    if (id === '@deepseek-ai/dsh-client-store') return {}
    return requireModule(id)
  }
  return entry(resolve) as Record<string, unknown>
}

/** Load the published DSH locale factory just as the browser module loader does.
 * The unused Language settings row's store is not needed by LocaleRuntime. */
export function loadTestLocale(ctx: Context, requireModule: (id: string) => unknown): LocaleRuntime {
  const require = createRequire(import.meta.url)
  let Locale: typeof LocaleRuntime | undefined
  runInNewContext(readFileSync(require.resolve('@deepseek-ai/dsh-client-locale/client'), 'utf8'), {
    window: { __ModuleLoader__: { load: ({ factory }: { factory: (require: (id: string) => unknown) => { LocaleRuntime: typeof LocaleRuntime } }) => {
      Locale = factory(id => id === '@deepseek-ai/dsh-client-store' ? {}
        : id === '@deepseek-ai/dsh-client-ui-primitives/client' ? requireModule('@deepseek-ai/dsh-client-ui-primitives')
          : requireModule(id)).LocaleRuntime
    } } },
    document, navigator: { languages: ['zh-CN'], language: 'zh-CN' }, console,
  })
  if (!Locale) throw new Error('DSH locale factory did not register')
  return new Locale(ctx)
}

/** Reproduce the slot renderer's locale seat: subscribe to revision and pass t
 * to the same mounted entry. There is no language key that would remount it. */
export function localeEntry<P extends object>(locale: LocaleRuntime, Entry: ComponentType<P & { t: Translate }>): ComponentType<P> {
  const subscribe = (fn: () => void) => locale.subscribe(fn)
  const snapshot = () => locale.getSnapshot().revision
  return function LocaleEntry(props: P) {
    useSyncExternalStore(subscribe, snapshot, snapshot)
    return createElement(Entry, { ...props, t: locale.bind(LOCALE_NS) })
  }
}
