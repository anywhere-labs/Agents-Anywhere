/**
 * Window bounds persistence & multi-display clamping helpers for Desktop v3.
 *
 * Pure functions (no Electron runtime imports) so macOS / Windows / multi-monitor edge cases
 * can be exhaustively verified in Node unit tests:
 * - Preserves normal (restored) geometry when maximized instead of saving maximized dimensions.
 * - Ignores Windows minimized sentinel coordinates (`-32000, -32000`) and full-screen transitions
 *   so minimizing or entering full screen never clobbers the user's remembered window bounds.
 * - Clamps restored bounds onto an active display work area when an external monitor is unplugged
 *   or display scaling changes.
 */

import type { DesktopWindowBounds } from "../shared/bridge.js";

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DisplayWorkArea {
  workArea: Rect;
}

export interface ClampedWindowBounds {
  x?: number;
  y?: number;
  width: number;
  height: number;
  maximized: boolean;
}

export interface WindowBoundsReadable {
  isDestroyed(): boolean;
  isMinimized(): boolean;
  isMaximized(): boolean;
  isFullScreen?(): boolean;
  getBounds(): Rect;
  getNormalBounds(): Rect;
}

export const DEFAULT_WINDOW_WIDTH = 1320;
export const DEFAULT_WINDOW_HEIGHT = 860;
export const MIN_WINDOW_WIDTH = 900;
export const MIN_WINDOW_HEIGHT = 600;

/**
 * Windows moves minimized top-level windows to `(-32000, -32000)`. Any coordinate at or below
 * this threshold that does not intersect a real display work area is treated as invalid.
 */
const MINIMIZED_SENTINEL_COORD = -16000;

function isFiniteRect(rect: Partial<Rect> | null | undefined): rect is Rect {
  return Boolean(
    rect &&
      typeof rect.x === "number" &&
      Number.isFinite(rect.x) &&
      typeof rect.y === "number" &&
      Number.isFinite(rect.y) &&
      typeof rect.width === "number" &&
      Number.isFinite(rect.width) &&
      typeof rect.height === "number" &&
      Number.isFinite(rect.height),
  );
}

function intersectionArea(a: Rect, b: Rect): number {
  const xOverlap = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const yOverlap = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  return xOverlap * yOverlap;
}

function isSentinelOffscreen(x: number, y: number, displays: readonly DisplayWorkArea[]): boolean {
  if (x > MINIMIZED_SENTINEL_COORD && y > MINIMIZED_SENTINEL_COORD) return false;
  // Only treat as sentinel if no connected display actually spans that negative coordinate.
  return !displays.some(
    ({ workArea }) =>
      x >= workArea.x &&
      x < workArea.x + workArea.width &&
      y >= workArea.y &&
      y < workArea.y + workArea.height,
  );
}

/**
 * Resolves safe initial `BrowserWindow` bounds from persisted settings and currently attached
 * displays. Guarantees the window fits inside a live display work area and never spawns off-screen.
 */
export function clampBoundsToWorkAreas(
  bounds: DesktopWindowBounds | undefined,
  displays: readonly DisplayWorkArea[],
  matchingDisplay?: DisplayWorkArea | null,
): ClampedWindowBounds {
  const primaryArea = displays[0]?.workArea ?? matchingDisplay?.workArea ?? null;

  if (
    !bounds ||
    typeof bounds.width !== "number" ||
    !Number.isFinite(bounds.width) ||
    typeof bounds.height !== "number" ||
    !Number.isFinite(bounds.height) ||
    bounds.width <= 0 ||
    bounds.height <= 0
  ) {
    const width = primaryArea ? Math.min(DEFAULT_WINDOW_WIDTH, primaryArea.width) : DEFAULT_WINDOW_WIDTH;
    const height = primaryArea ? Math.min(DEFAULT_WINDOW_HEIGHT, primaryArea.height) : DEFAULT_WINDOW_HEIGHT;
    return { width, height, maximized: false };
  }

  const width = Math.max(MIN_WINDOW_WIDTH, Math.round(bounds.width));
  const height = Math.max(MIN_WINDOW_HEIGHT, Math.round(bounds.height));
  const maximized = Boolean(bounds.maximized);

  if (
    typeof bounds.x === "number" &&
    Number.isFinite(bounds.x) &&
    typeof bounds.y === "number" &&
    Number.isFinite(bounds.y) &&
    !isSentinelOffscreen(bounds.x, bounds.y, displays)
  ) {
    const candidate: Rect = { x: Math.round(bounds.x), y: Math.round(bounds.y), width, height };

    // Prefer the display with the largest visible intersection; fall back to Electron's
    // `getDisplayMatching` or the primary display when an external monitor was unplugged.
    let bestDisplay: DisplayWorkArea | null = null;
    let bestOverlap = 0;
    for (const display of displays) {
      const overlap = intersectionArea(candidate, display.workArea);
      if (overlap > bestOverlap) {
        bestOverlap = overlap;
        bestDisplay = display;
      }
    }
    const targetArea = bestDisplay?.workArea ?? matchingDisplay?.workArea ?? primaryArea;
    if (targetArea) {
      const clampedW = Math.min(width, targetArea.width);
      const clampedH = Math.min(height, targetArea.height);
      // If the saved rect had zero overlap with any live display (e.g. disconnected monitor),
      // center it cleanly on the fallback display instead of pinning it awkwardly against an edge.
      if (bestOverlap === 0 && displays.length > 0) {
        const centeredX = targetArea.x + Math.round((targetArea.width - clampedW) / 2);
        const centeredY = targetArea.y + Math.round((targetArea.height - clampedH) / 2);
        return {
          x: centeredX,
          y: centeredY,
          width: clampedW,
          height: clampedH,
          maximized,
        };
      }
      const clampedX = Math.max(targetArea.x, Math.min(candidate.x, targetArea.x + targetArea.width - clampedW));
      const clampedY = Math.max(targetArea.y, Math.min(candidate.y, targetArea.y + targetArea.height - clampedH));
      return {
        x: clampedX,
        y: clampedY,
        width: clampedW,
        height: clampedH,
        maximized,
      };
    }
  }

  const fallbackW = primaryArea ? Math.min(width, primaryArea.width) : width;
  const fallbackH = primaryArea ? Math.min(height, primaryArea.height) : height;
  return { width: fallbackW, height: fallbackH, maximized };
}

/**
 * Captures persistable window bounds from a live `BrowserWindow`.
 * Returns `null` when the window is destroyed, minimized (protecting against Windows `-32000`),
 * in OS full-screen mode, or reports invalid geometry.
 */
export function captureWindowBounds(
  win: WindowBoundsReadable | null | undefined,
  previous?: DesktopWindowBounds,
): DesktopWindowBounds | null {
  if (!win || win.isDestroyed()) return null;
  if (win.isMinimized()) return null;
  if (win.isFullScreen?.()) return null;

  const maximized = win.isMaximized();
  const raw = maximized ? win.getNormalBounds() : win.getBounds();
  const rawValid =
    isFiniteRect(raw) &&
    raw.width >= 200 &&
    raw.height >= 200 &&
    !(raw.x <= MINIMIZED_SENTINEL_COORD && raw.y <= MINIMIZED_SENTINEL_COORD);

  if (rawValid) {
    return {
      x: Math.round(raw.x),
      y: Math.round(raw.y),
      width: Math.round(raw.width),
      height: Math.round(raw.height),
      maximized,
    };
  }

  // If maximized normal bounds are transiently unavailable, keep the last known normal geometry
  // and still persist the updated `maximized` flag.
  if (maximized && previous && previous.width >= 200 && previous.height >= 200) {
    return {
      ...previous,
      maximized: true,
    };
  }

  return null;
}
