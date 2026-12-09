import type { Metadata, Viewport } from "next"

import "@fontsource/caveat/500.css"
import "./harmonyos-sans-sc.css"
import "./globals.css"
import { Providers } from "@/components/providers"
import { APP_CONFIG } from "@/lib/config"
import { LANGUAGE_STORAGE_KEY } from "@/lib/i18n"

const LANG_INIT_SCRIPT = `(function(){try{var l=localStorage.getItem(${JSON.stringify(LANGUAGE_STORAGE_KEY)});if(l==="zh-CN"||l==="en"){document.documentElement.lang=l;}var d=window.aaDesktop;if(d&&d.platform){document.documentElement.dataset.desktopPlatform=d.platform;}}catch(e){}})();`

export const metadata: Metadata = {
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
    <html lang={APP_CONFIG.defaultLocale} suppressHydrationWarning className="antialiased">
      <head>
        <script dangerouslySetInnerHTML={{ __html: LANG_INIT_SCRIPT }} />
      </head>
      <body className="font-sans">
        <Providers>{children}</Providers>
      </body>
    </html>
  )
}
