/**
 * `HostEnvironmentService` (`"hostEnv"`): Cordis v4 service advertising the active client host
 * (`web` | `desktop` | `mobile-embed`) and typed Electron bridge access without scattered
 * `window.aaDesktop` lookups across React components.
 */

import { Context, Service } from "cordis"

import { getDesktopBridge, type DesktopBridge } from "@/lib/platform/desktop"

export type WebHostMode = "web" | "desktop" | "mobile-embed"

export interface HostEnvironmentServiceConfig {
  readonly mode: WebHostMode
  readonly desktopBridge?: DesktopBridge | null
}

export class HostEnvironmentService extends Service {
  static override readonly name = "hostEnv"

  readonly mode: WebHostMode
  readonly desktopBridge: DesktopBridge | null

  constructor(ctx: Context, config: HostEnvironmentServiceConfig) {
    super(ctx, "hostEnv")
    this.mode = config.mode
    this.desktopBridge =
      config.desktopBridge !== undefined
        ? config.desktopBridge
        : config.mode === "desktop"
          ? getDesktopBridge()
          : null
  }

  get isDesktop(): boolean {
    return this.mode === "desktop" && this.desktopBridge !== null
  }

  get isMobileEmbed(): boolean {
    return this.mode === "mobile-embed"
  }
}

declare module "cordis" {
  interface Context {
    hostEnv: HostEnvironmentService
  }
}
