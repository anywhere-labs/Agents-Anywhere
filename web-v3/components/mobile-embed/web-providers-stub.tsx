"use client"

// Compile-time alias target for `@/components/web-providers` under `AA_MOBILE_EMBED=1`.
// Prevents Turbopack/Webpack from tracing desktop `WorkbenchProvider`, `AssistantProvider`
// (Orches / QuickJS-WASM / Pi-Agent-Core), `Toaster`, or `WebContextMenuHost` into the mobile bundle.
export { MobileEmbedProviders as WebProviders } from "@/components/mobile-embed/mobile-embed-providers"
