/**
 * Native OS window surface material (`transparent` macOS sidebar vibrancy, Windows 11 `mica`,
 * or opaque fallback on Linux / older Windows). Mirrors AA v2's proven desktop material rules.
 */
import { release } from "node:os";
import type { BrowserWindowConstructorOptions } from "electron";

import type { DesktopWindowMaterial } from "../shared/bridge.js";

export function windowMaterial(
  platform: NodeJS.Platform = process.platform,
  osRelease: string = release(),
): DesktopWindowMaterial {
  if (platform === "darwin") return "transparent";
  const build = /^(?:\d+\.){2}(\d+)(?:\.|$)/.exec(osRelease)?.[1];
  return platform === "win32" && build !== undefined && Number(build) >= 22621 ? "mica" : "opaque";
}

export function windowMaterialOptions(
  fallbackBg: string,
  platform: NodeJS.Platform = process.platform,
  osRelease: string = release(),
): BrowserWindowConstructorOptions {
  const material = windowMaterial(platform, osRelease);
  if (material === "transparent") {
    return {
      transparent: true,
      backgroundColor: "#00000000",
      vibrancy: "sidebar",
      visualEffectState: "followWindow",
    };
  }
  if (material === "mica") {
    return {
      backgroundColor: "#00000000",
      backgroundMaterial: "mica",
    };
  }
  return { backgroundColor: fallbackBg };
}
