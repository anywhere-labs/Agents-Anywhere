export interface WindowChromeColors {
  isDark: boolean
  /** Opaque canvas background color passed to `BrowserWindow({ backgroundColor })` and `win.setBackgroundColor`. */
  bg: string
  /** High-contrast caption glyph color (`— □ ×`) for Windows `titleBarOverlay`. */
  symbolColor: string
  /**
   * Windows `titleBarOverlay` config: fully transparent RGBA matching the active theme's RGB
   * so scrolling thread content and the progressive-blur header remain visible behind `— □ ×`
   * instead of being blocked by a solid rectangle.
   */
  titleBarOverlay: {
    color: string
    symbolColor: string
    height: number
  }
}

export const WINDOWS_TITLEBAR_OVERLAY_HEIGHT = 56

export function resolveWindowChromeColors(isDark: boolean): WindowChromeColors {
  const bg = isDark ? "#000000" : "#ffffff"
  const symbolColor = isDark ? "#fafafa" : "#09090b"
  const overlayColor = isDark ? "#00000000" : "#ffffff00"
  return {
    isDark,
    bg,
    symbolColor,
    titleBarOverlay: {
      color: overlayColor,
      symbolColor,
      height: WINDOWS_TITLEBAR_OVERLAY_HEIGHT,
    },
  }
}
