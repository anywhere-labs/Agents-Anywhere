import type { NextConfig } from "next"

const controlUrl = (process.env.AA_CONTROL_SERVER_URL ?? "").replace(/\/+$/, "")

// `AA_DESKTOP_EXPORT=1` builds the static bundle that `desktop-v3/` ships inside the app and serves from its
// `app://` protocol (see `lib/platform/desktop.ts`). The desktop shell answers `/api/control/*` itself, so
// rewrites and response headers (server-only features) are left out of that build.
const desktopExport = process.env.AA_DESKTOP_EXPORT === "1"

// `AA_MOBILE_EMBED=1` builds the pure Next.js static export consumed by `ios-v3` (`aa-app://app/`) and
// `android-v3` (`WebViewAssetLoader`). `scripts/export-mobile-embed.mjs` then extracts only `/embed` and
// its referenced `_next/static/` assets into `out-mobile/`.
const mobileEmbed = process.env.AA_MOBILE_EMBED === "1"

const nextConfig: NextConfig = mobileEmbed
  ? {
      output: "export",
      // Separate from `.next` and `.next-desktop` so dev and desktop builds are never disturbed.
      distDir: ".next-mobile",
      poweredByHeader: false,
      transpilePackages: ["meshcall"],
      images: { unoptimized: true },
      env: { NEXT_PUBLIC_AA_MOBILE_EMBED: "1" },
      // Guarantee compile-time elimination of desktop/Orches providers, IDB vault, Ajv/WebSocket meshcall, and unused web fonts.
      turbopack: {
        resolveAlias: {
          "@/components/web-providers": "./components/mobile-embed/web-providers-stub.tsx",
          "@/lib/state/account-providers-context":
            "./components/mobile-embed/account-providers-context-stub.ts",
          "@/lib/storage/idb": "./components/mobile-embed/vault-stub.ts",
          "meshcall/web": "./components/mobile-embed/meshcall-web-stub.ts",
          "@fontsource/caveat/500.css": "./components/mobile-embed/empty-fonts.css",
          "./harmonyos-sans-sc.css": "./components/mobile-embed/empty-fonts.css",
        },
      },
    }
  : desktopExport
    ? {
        output: "export",
        // Separate from `.next` so a running `next dev` is not disturbed; the export itself goes to `out/`.
        distDir: ".next-desktop",
        poweredByHeader: false,
        transpilePackages: ["meshcall"],
        images: { unoptimized: true },
        env: { NEXT_PUBLIC_AA_DESKTOP_EXPORT: "1" },
      }
    : {
        output: "standalone",
        poweredByHeader: false,
        transpilePackages: ["meshcall"],
        async rewrites() {
          if (!controlUrl) return []
          return [
            {
              source: "/api/control/:path*",
              destination: `${controlUrl}/:path*`,
            },
            {
              source: "/d/:code",
              destination: `${controlUrl}/d/:code`,
            },
          ]
        },
        async headers() {
          return [
            {
              source: "/:path*",
              headers: [
                { key: "X-Content-Type-Options", value: "nosniff" },
                { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
                { key: "X-Frame-Options", value: "DENY" },
                { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
              ],
            },
          ]
        },
      }

export default nextConfig
