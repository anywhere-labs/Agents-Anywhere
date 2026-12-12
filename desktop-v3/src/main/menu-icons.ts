/**
 * Retina (`@1x` + `@2x`) Lucide icon resolver for Electron OS-native context menus.
 *
 * - On macOS (`darwin`): marks every multi-resolution `NativeImage` as a template image
 *   (`setTemplateImage(true)`), so AppKit automatically tints icons for Light Mode, Dark Mode,
 *   hover highlight (white on accent selection), and disabled grey.
 * - On Windows / Linux: tints the monochrome alpha bitmap to match `nativeTheme.shouldUseDarkColors`
 *   (and red for destructive actions), cached per theme + state.
 */

import { nativeImage, nativeTheme, type NativeImage } from "electron";

import { MENU_ICON_PNGS, type NativeContextMenuIcon } from "./menu-icons-data.js";

const macCache = new Map<NativeContextMenuIcon, NativeImage>();
const tintedCache = new Map<string, NativeImage>();

function tintPngToBitmap(
  pngBase64: string,
  rgb: readonly [number, number, number],
): { buffer: Buffer; width: number; height: number } {
  const src = nativeImage.createFromBuffer(Buffer.from(pngBase64, "base64"));
  const { width, height } = src.getSize();
  // Electron's `toBitmap()` returns premultiplied BGRA bytes.
  const bitmap = Buffer.from(src.toBitmap());
  const [r, g, b] = rgb;
  for (let i = 0; i < bitmap.length; i += 4) {
    const alpha = bitmap[i + 3]!;
    if (alpha === 0) continue;
    const factor = alpha / 255;
    bitmap[i] = Math.round(b * factor);
    bitmap[i + 1] = Math.round(g * factor);
    bitmap[i + 2] = Math.round(r * factor);
  }
  return { buffer: bitmap, width, height };
}

export function resolveNativeMenuIcon(
  name: NativeContextMenuIcon | undefined,
  opts?: { destructive?: boolean; enabled?: boolean; systemTheme?: boolean },
): NativeImage | undefined {
  if (!name) return undefined;
  const pair = MENU_ICON_PNGS[name];
  if (!pair) return undefined;

  if (process.platform === "darwin") {
    const cached = macCache.get(name);
    if (cached) return cached;
    const img = nativeImage.createEmpty();
    img.addRepresentation({
      scaleFactor: 1,
      width: 14,
      height: 14,
      buffer: Buffer.from(pair.x1, "base64"),
    });
    img.addRepresentation({
      scaleFactor: 2,
      width: 14,
      height: 14,
      buffer: Buffer.from(pair.x2, "base64"),
    });
    img.setTemplateImage(true);
    macCache.set(name, img);
    return img;
  }

  const dark = opts?.systemTheme
    ? (nativeTheme.shouldUseDarkColorsForSystemIntegratedUI ?? nativeTheme.shouldUseDarkColors)
    : nativeTheme.shouldUseDarkColors;
  const disabled = opts?.enabled === false;
  const destructive = Boolean(opts?.destructive);
  const key = `${name}:${dark ? "d" : "l"}:${destructive ? "r" : "n"}:${disabled ? "x" : "e"}`;
  const cached = tintedCache.get(key);
  if (cached) return cached;

  const rgb: readonly [number, number, number] = disabled
    ? dark
      ? [113, 113, 122]
      : [161, 161, 170]
    : destructive
      ? dark
        ? [248, 113, 113]
        : [220, 38, 38]
      : dark
        ? [244, 244, 245]
        : [24, 24, 27];

  const x1 = tintPngToBitmap(pair.x1, rgb);
  const x2 = tintPngToBitmap(pair.x2, rgb);
  const img = nativeImage.createEmpty();
  img.addRepresentation({
    scaleFactor: 1,
    width: x1.width,
    height: x1.height,
    buffer: nativeImage.createFromBitmap(x1.buffer, { width: x1.width, height: x1.height }).toPNG(),
  });
  img.addRepresentation({
    scaleFactor: 2,
    width: x1.width,
    height: x1.height,
    buffer: nativeImage.createFromBitmap(x2.buffer, { width: x2.width, height: x2.height }).toPNG(),
  });
  tintedCache.set(key, img);
  return img;
}
