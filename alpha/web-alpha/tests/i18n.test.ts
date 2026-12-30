import { describe, expect, it } from "vitest"

import {
  DEFAULT_LOCALE,
  LOCALES,
  detectLocale,
  localeFromLanguageTag,
  messages,
  translate,
} from "@/lib/i18n"

function placeholders(text: string): string[] {
  return [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort()
}

describe("i18n", () => {
  it("keeps identical keys and placeholders across every locale", () => {
    const enKeys = Object.keys(messages.en).sort()
    for (const locale of LOCALES) {
      expect(Object.keys(messages[locale]).sort(), `keys for ${locale}`).toEqual(enKeys)
      for (const key of enKeys as (keyof typeof messages.en)[]) {
        expect(placeholders(messages[locale][key]), `placeholders for ${locale} ${key}`).toEqual(
          placeholders(messages.en[key])
        )
      }
    }
  })

  it("detects stored preference before browser language", () => {
    expect(detectLocale("zh-CN", ["en-US"])).toBe("zh-CN")
    expect(detectLocale("en", ["zh-CN"])).toBe("en")
    expect(detectLocale("pt-BR", ["en-US"])).toBe("pt-BR")
    expect(detectLocale(null, ["zh-Hans-CN", "en-US"])).toBe("zh-CN")
    expect(detectLocale(null, ["pt-BR", "en-US"])).toBe("pt-BR")
    expect(detectLocale(null, ["pt-PT"])).toBe("pt-BR")
    expect(detectLocale(null, ["en-US", "pt-BR"])).toBe("en")
    expect(detectLocale(null, ["fr-FR"])).toBe(DEFAULT_LOCALE)
  })

  it("maps bridge language tags to supported catalogs", () => {
    expect(localeFromLanguageTag("pt-BR")).toBe("pt-BR")
    expect(localeFromLanguageTag("pt_PT")).toBe("pt-BR")
    expect(localeFromLanguageTag("zh-Hans-CN")).toBe("zh-CN")
    expect(localeFromLanguageTag("en-US")).toBe("en")
    expect(localeFromLanguageTag("fr-FR")).toBe(DEFAULT_LOCALE)
  })

  it("interpolates variables cleanly", () => {
    expect(translate("en", "common.pageOf", { page: 2, pageCount: 5 })).toBe("Page 2 of 5")
    expect(translate("zh-CN", "common.pageOf", { page: 2, pageCount: 5 })).toBe("第 2 / 5 页")
    expect(translate("pt-BR", "common.pageOf", { page: 2, pageCount: 5 })).toBe("Página 2 de 5")
  })
})
