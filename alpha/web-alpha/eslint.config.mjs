import { defineConfig, globalIgnores } from "eslint/config"
import nextVitals from "eslint-config-next/core-web-vitals"
import nextTs from "eslint-config-next/typescript"

import { archBoundaryConfigs } from "./eslint.arch.config.mjs"

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  ...archBoundaryConfigs,
  globalIgnores([
    ".next/**",
    ".next-desktop/**",
    ".next-mobile/**",
    "out/**",
    "out-mobile/**",
    "build/**",
    "next-env.d.ts",
    "lib/generated/**",
  ]),
])

export default eslintConfig
