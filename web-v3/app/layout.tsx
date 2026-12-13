import type { Metadata, Viewport } from "next"

import "@fontsource/caveat/500.css"
import "./harmonyos-sans-sc.css"
import "./globals.css"
import { Providers } from "@/components/providers"
import { APP_CONFIG } from "@/lib/config"
import { LANGUAGE_STORAGE_KEY } from "@/lib/i18n"
import { SIDEBAR_TRANSLUCENCY_CACHE_KEY } from "@/lib/platform/sidebar-translucency"

const LANG_INIT_SCRIPT = `(function(){try{var root=document.documentElement;var l=localStorage.getItem(${JSON.stringify(LANGUAGE_STORAGE_KEY)});if(l==="zh-CN"||l==="en"){root.lang=l;}var d=window.aaDesktop;if(d&&d.platform){root.dataset.desktopPlatform=d.platform;try{var st=localStorage.getItem(${JSON.stringify(SIDEBAR_TRANSLUCENCY_CACHE_KEY)});if(st){var parsed=JSON.parse(st);if(parsed&&parsed.enabled===true){root.dataset.desktopSidebarTranslucent="true";root.dataset.desktopSidebarTranslucency=String(parsed.level===10||parsed.level===30?parsed.level:20);if(d.platform==="win32"){root.dataset.desktopSidebarMaterial=parsed.material==="acrylic"?"acrylic":"mica";}}}else if(d.platform==="darwin"){root.dataset.desktopSidebarTranslucent="true";root.dataset.desktopSidebarTranslucency="20";}}catch(e){}}else{var wco=navigator.windowControlsOverlay;if(wco&&wco.visible&&typeof wco.getTitlebarAreaRect==="function"){var r=wco.getTitlebarAreaRect();var vw=window.innerWidth||0;if(r&&r.width>0&&r.height>0&&vw>0){var left=Math.max(0,Math.round(r.x));var right=Math.max(0,Math.round(vw-(r.x+r.width)));var height=Math.max(0,Math.round(r.height));root.dataset.pwaWco="true";if(left>=16)root.dataset.pwaWcoLeft="true";if(right>=16)root.dataset.pwaWcoRight="true";root.style.setProperty("--wco-left",left+"px");root.style.setProperty("--wco-right",right+"px");root.style.setProperty("--wco-height",height+"px");}}}}catch(e){}})();`

const IS_MOBILE_EMBED = process.env.NEXT_PUBLIC_AA_MOBILE_EMBED === "1"

export const metadata: Metadata = IS_MOBILE_EMBED
  ? {
      title: APP_CONFIG.brandName,
      applicationName: APP_CONFIG.brandName,
      icons: { icon: "data:," },
    }
  : {
      title: {
        default: APP_CONFIG.brandName,
        template: `%s · ${APP_CONFIG.brandName}`,
      },
      applicationName: APP_CONFIG.brandName,
      description: APP_CONFIG.description,
      manifest: "/site.webmanifest",
      appleWebApp: {
        capable: true,
        title: APP_CONFIG.brandName,
        statusBarStyle: "black-translucent",
      },
      icons: {
        icon: [
          {
            url: "/favicon.svg",
            type: "image/svg+xml",
            sizes: "any",
          },
          {
            url: "/favicon-dark-mode.png",
            type: "image/png",
            sizes: "64x64",
            media: "(prefers-color-scheme: dark)",
          },
          {
            url: "/favicon-light-mode.png",
            type: "image/png",
            sizes: "64x64",
            media: "(prefers-color-scheme: light)",
          },
        ],
        apple: [
          {
            url: "/apple-touch-icon.png",
            sizes: "180x180",
            type: "image/png",
          },
        ],
      },
    }

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  ...(IS_MOBILE_EMBED ? { maximumScale: 1, userScalable: false } : {}),
  viewportFit: "cover",
  interactiveWidget: "resizes-content",
  colorScheme: "dark light",
  themeColor: [
    { media: "(prefers-color-scheme: dark)", color: "#000000" },
    { media: "(prefers-color-scheme: light)", color: "#ffffff" },
  ],
}

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html
      lang={APP_CONFIG.defaultLocale}
      suppressHydrationWarning
      data-mobile-embed={IS_MOBILE_EMBED ? "true" : undefined}
      className="antialiased"
    >
      <head>
        {!IS_MOBILE_EMBED && <script dangerouslySetInnerHTML={{ __html: LANG_INIT_SCRIPT }} />}
      </head>
      <body className="font-sans">
        <Providers>{children}</Providers>
      </body>
    </html>
  )
}
