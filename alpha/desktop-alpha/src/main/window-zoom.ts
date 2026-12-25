/**
 * Enforces a permanent 100% zoom lock (factor `1.0`, level `0`, visual zoom limits `1..1`) on
 * Desktop `WebContents` so native workbench geometry and pixel alignment never drift.
 *
 * Invariants:
 * - Re-applies zoom reset on creation, `dom-ready`, `did-finish-load`, and `zoom-changed` to
 *   override any persisted Chromium zoom preference.
 * - `isZoomShortcutInput` blocks Cmd/Ctrl `+`/`=`/`-`/`_`/`0` while explicitly ignoring
 *   Alt-modified chords so European AltGr keyboard layouts continue typing symbols normally.
 *
 * Gotchas:
 * - `reset()` wraps calls in `try/catch` because late lifecycle events can fire on a destroying
 *   `WebContents`.
 */
import type { Input, WebContents } from "electron";

const ZOOM_KEYS = new Set(["+", "=", "-", "_", "0"]);
const ZOOM_CODES = new Set(["Equal", "Minus", "NumpadAdd", "NumpadSubtract", "Digit0", "Numpad0"]);

/**
 * Matches Cmd/Ctrl + '+', '=', '-', '_', '0' (including numpad +/-/0) zoom accelerators.
 * Ignores Alt-modified chords (AltGr layouts on European keyboards) and non-keyDown events.
 */
export function isZoomShortcutInput(
  input: Pick<Input, "type" | "key" | "code" | "control" | "meta" | "alt">,
): boolean {
  if (input.type !== "keyDown") return false;
  if (!(input.control || input.meta) || input.alt) return false;
  return ZOOM_KEYS.has(input.key) || ZOOM_CODES.has(input.code);
}

type ZoomLockWebContents = Pick<
  WebContents,
  "setZoomFactor" | "setZoomLevel" | "setVisualZoomLevelLimits"
> & {
  on(event: "dom-ready" | "did-finish-load", listener: () => void): unknown;
  on(event: "before-input-event", listener: (event: { preventDefault: () => void }, input: Input) => void): unknown;
  on(event: "zoom-changed", listener: (event: { preventDefault: () => void }, zoomDirection: string) => void): unknown;
};

/**
 * Keeps the Desktop workbench locked at 100% zoom (factor 1.0, level 0):
 * - Resets any previously persisted Chromium zoom preference on creation and page load
 * - Disables pinch / visual zoom via `setVisualZoomLevelLimits(1, 1)`
 * - Blocks Ctrl/Cmd + / - / 0 keyboard zoom shortcuts and Ctrl+wheel `zoom-changed` events
 */
export function lockWindowZoom(webContents: ZoomLockWebContents): void {
  const reset = (): void => {
    try {
      webContents.setZoomFactor(1);
      webContents.setZoomLevel(0);
      void Promise.resolve(webContents.setVisualZoomLevelLimits(1, 1)).catch(() => {});
    } catch {
      // Ignore if webContents is already destroyed during shutdown.
    }
  };

  reset();
  webContents.on("dom-ready", reset);
  webContents.on("did-finish-load", reset);
  webContents.on("before-input-event", (event, input) => {
    if (isZoomShortcutInput(input)) {
      event.preventDefault();
    }
  });
  webContents.on("zoom-changed", (event) => {
    event.preventDefault();
    reset();
  });
}
