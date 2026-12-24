import { defineConfig, globalIgnores } from "eslint/config"
import nextVitals from "eslint-config-next/core-web-vitals"
import nextTs from "eslint-config-next/typescript"

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Browser-safe MeshCall boundary: never import Node-only meshcall / meshcall/cordis in Web code.
  {
    files: ["app/**/*.{ts,tsx}", "components/**/*.{ts,tsx}", "lib/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "meshcall",
              message: "Browser code must import 'meshcall/web', never Node-only 'meshcall'.",
            },
            {
              name: "meshcall/cordis",
              message: "Browser code must import 'meshcall/cordis/web', never Node-only 'meshcall/cordis'.",
            },
          ],
        },
      ],
    },
  },
  // UI layer isolation: components & pages consume Slots / stores and never touch Cordis or host plugins directly.
  {
    files: ["app/**/*.{ts,tsx}", "components/**/*.{ts,tsx}"],
    ignores: [
      "components/web-providers.tsx",
      "components/mobile-embed/mobile-embed-providers.tsx",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "cordis",
              message: "UI components/pages must not import 'cordis' directly; use <Slot>/<KeyedSlot>/<SingleSlot> or useStore().",
            },
            {
              name: "meshcall",
              message: "Browser code must import 'meshcall/web', never Node-only 'meshcall'.",
            },
            {
              name: "meshcall/cordis",
              message: "Browser code must import 'meshcall/cordis/web', never Node-only 'meshcall/cordis'.",
            },
            {
              name: "@/lib/plugins/desktop-host-plugin",
              message: "Host plugins may only be mounted in web-providers.tsx.",
            },
            {
              name: "@/lib/plugins/mobile-embed-host-plugin",
              message: "Mobile-embed host plugin may only be mounted in mobile-embed-providers.tsx.",
            },
          ],
        },
      ],
    },
  },
  // Strict one-way kernel DAG: lib/kernel/ may never import UI, pages, plugins, or legacy React state providers.
  {
    files: ["lib/kernel/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "meshcall",
              message: "Browser code must import 'meshcall/web', never Node-only 'meshcall'.",
            },
            {
              name: "meshcall/cordis",
              message: "Browser code must import 'meshcall/cordis/web', never Node-only 'meshcall/cordis'.",
            },
          ],
          patterns: [
            {
              group: ["@/components/*", "@/app/*", "@/lib/plugins/*", "@/lib/state/*"],
              message: "lib/kernel/ is a lower-layer kernel and must never depend on UI, pages, plugins, or React state providers.",
            },
          ],
        },
      ],
    },
  },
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
