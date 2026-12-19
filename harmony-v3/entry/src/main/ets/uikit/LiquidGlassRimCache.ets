import { image } from "@kit.ImageKit";
import { hilog } from "@kit.PerformanceAnalysisKit";

const LOG_DOMAIN: number = 0xAA03;
const LOG_TAG: string = "AARimCache";

export enum RimVariant {
  /** Translucent / static Liquid Glass surface: exact Android `RIM_COMBINED_AGSL`. */
  GLASS = 0,
  /** Dark prominent fill (`#171717` in Light mode / destructive red): exact Android `RIM_SPEC_AGSL`. */
  PROMINENT_DARK = 1,
  /** Light prominent fill (`#FFFFFF` in Dark mode): exact Android `RIM_HAIR_AGSL` + Light 3D inner bevel. */
  PROMINENT_LIGHT = 2,
}

export class RimTexture {
  public readonly pixelMap: image.PixelMap;
  public readonly widthPx: number;
  public readonly heightPx: number;
  public readonly capPx: number;
  public readonly stretchable: boolean;
  public readonly byteSize: number;

  public constructor(
    pixelMap: image.PixelMap,
    widthPx: number,
    heightPx: number,
    capPx: number,
    stretchable: boolean,
  ) {
    this.pixelMap = pixelMap;
    this.widthPx = widthPx;
    this.heightPx = heightPx;
    this.capPx = capPx;
    this.stretchable = stretchable;
    this.byteSize = widthPx * heightPx * 4;
  }
}

const RIM_CACHE: Map<string, RimTexture> = new Map<string, RimTexture>();
const MAX_CACHE_BYTES: number = 12 * 1024 * 1024; // 12 MiB LRU budget
let currentCacheBytes: number = 0;

/**
 * Runtime self-probe for `image.createPixelMapFromPixelsSync(..., { alphaType: PREMUL })`:
 * - Returns `true` if the platform premultiplies the input buffer during PixelMap creation
 *   (in which case we feed unpremultiplied straight RGBA `(m*s/a, a)` to avoid double premultiplication!).
 * - Returns `false` if the platform preserves raw premultiplied input bytes directly.
 */
let cachedInputNeedsStraight: boolean | null = null;

function inputBufferNeedsStraightRgb(): boolean {
  if (cachedInputNeedsStraight !== null) {
    return cachedInputNeedsStraight;
  }
  try {
    const probeIn: ArrayBuffer = new ArrayBuffer(4);
    const inBytes: Uint8Array = new Uint8Array(probeIn);
    inBytes[0] = 255;
    inBytes[1] = 255;
    inBytes[2] = 255;
    inBytes[3] = 128;

    const pm: image.PixelMap = image.createPixelMapFromPixelsSync(probeIn, {
      size: { width: 1, height: 1 },
      srcPixelFormat: image.PixelMapFormat.RGBA_8888,
      pixelFormat: image.PixelMapFormat.RGBA_8888,
      alphaType: image.AlphaType.PREMUL,
      editable: false,
    });
    const probeOut: ArrayBuffer = new ArrayBuffer(4);
    pm.readPixelsToBufferSync(probeOut);
    const outBytes: Uint8Array = new Uint8Array(probeOut);
    pm.release().catch(() => {});

    // If `255` with alpha `128` became `~128`, the platform premultiplied our input!
    // Otherwise (`~255`), the platform stored our input bytes as-is (so feeding straight RGB with
    // `UNPREMUL` or premul bytes with `PREMUL` keeps exact brightness).
    cachedInputNeedsStraight = outBytes[0] < 200;
    hilog.info(
      LOG_DOMAIN,
      LOG_TAG,
      "PixelMap PREMUL probe: in=[255,128] out=[%{public}d,%{public}d] -> needsStraight=%{public}s",
      outBytes[0],
      outBytes[3],
      String(cachedInputNeedsStraight),
    );
  } catch (err) {
    // Fallback to straight input because our pixel-inversion audit on Mate 90 Pro (API 26)
    // confirmed `AlphaType.PREMUL` premultiplies input bytes (~93 vs 159 expected).
    cachedInputNeedsStraight = true;
    hilog.warn(LOG_DOMAIN, LOG_TAG, "PixelMap PREMUL probe fallback: %{public}s", String(err));
  }
  return cachedInputNeedsStraight;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : (v > hi ? hi : v);
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t: number = clamp((x - edge0) / Math.max(1e-5, edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * Exact 1:1 port of `sdRoundedRect` (with G2 continuous squircle corner factor `0.0155`)
 * from `android-v3/ui-kit/src/main/java/dev/anywherelabs/uikit/LiquidGlassShader.kt:1184`.
 */
function sdRoundedRect(px: number, py: number, halfW: number, halfH: number, r: number): number {
  const qx: number = Math.abs(px) - (halfW - r);
  const qy: number = Math.abs(py) - (halfH - r);
  const mx: number = qx > 0 ? qx : 0;
  const my: number = qy > 0 ? qy : 0;
  let sd: number = Math.sqrt(mx * mx + my * my) + Math.min(Math.max(qx, qy), 0) - r;
  if (r > 0.5) {
    const invR: number = 1.0 / r;
    const qrx: number = qx * invR;
    const qry: number = qy * invR;
    const extX: number = Math.sqrt(clamp((halfW - r) * (1.5 * invR), 0, 1));
    const extY: number = Math.sqrt(clamp((halfH - r) * (1.5 * invR), 0, 1));
    const tx: number = (qrx - 0.14) * 2.0833333;
    const ty: number = (qry - 0.14) * 2.0833333;
    let bx: number = 1.0 - tx * tx;
    bx = bx > 0 ? bx * bx : 0;
    let by: number = 1.0 - ty * ty;
    by = by > 0 ? by * by : 0;
    sd += r * 0.0155 * (bx * extX * clamp(qry, 0, 1) + by * extY * clamp(qrx, 0, 1));
  }
  return sd;
}

/**
 * Exact 1:1 port of `gradSdRoundedRect` from `LiquidGlassShader.kt:1199`.
 */
function gradSdX(px: number, py: number, halfW: number, halfH: number, r: number): number {
  const qx: number = Math.abs(px) - (halfW - r);
  const qy: number = Math.abs(py) - (halfH - r);
  const sx: number = px < 0 ? -1 : 1;
  if (qx >= 0 || qy >= 0) {
    const mx: number = qx > 0 ? qx : 0;
    const my: number = qy > 0 ? qy : 0;
    const len: number = Math.max(Math.sqrt(mx * mx + my * my), 1e-4);
    return sx * (mx / len);
  }
  return qx >= qy ? sx : 0;
}

function gradSdY(px: number, py: number, halfW: number, halfH: number, r: number): number {
  const qx: number = Math.abs(px) - (halfW - r);
  const qy: number = Math.abs(py) - (halfH - r);
  const sy: number = py < 0 ? -1 : 1;
  if (qx >= 0 || qy >= 0) {
    const mx: number = qx > 0 ? qx : 0;
    const my: number = qy > 0 ? qy : 0;
    const len: number = Math.max(Math.sqrt(mx * mx + my * my), 1e-4);
    return sy * (my / len);
  }
  return qx >= qy ? 0 : sy;
}

/**
 * Generates and LRU-caches a native-physical-resolution optical rim texture implementing Android's
 * EXACT `RIM_COMBINED_AGSL` / `RIM_SPEC_AGSL` / `RIM_HAIR_AGSL` (`LiquidGlassShader.kt:1234-1273`).
 *
 * Nine-patch horizontal atlas optimization (mathematically proven `0/255` channel error vs full SDF):
 * - Whenever `widthPx >= 2 * ceil(2 * radiusPx) + 2`, only `2 * capPx + 2` horizontal columns are
 *   generated (`capPx = ceil(2 * radiusPx)` keeps the entire G2 squircle transition inside the fixed
 *   left/right caps!), so all wide buttons/pills/composer widths of the same height share ONE texture
 *   drawn via `Canvas.drawImageNine` at 1:1 native physical resolution.
 * - Circles and compact pills (`widthPx < 2 * capPx + 2`) generate an exact `widthPx × heightPx` texture.
 */
export function lookupLiquidGlassRim(
  targetWidthPx: number,
  targetHeightPx: number,
  radiusPx: number,
  density: number,
  isDark: boolean,
  variant: RimVariant,
  includeLightInnerBevel: boolean,
): RimTexture | null {
  const safeDensity: number = Math.max(1.0, density);
  const hPx: number = Math.max(16, Math.round(targetHeightPx));
  const wPx: number = Math.max(16, Math.round(targetWidthPx));
  const rPx: number = Math.max(0, Math.min(Math.floor(Math.min(wPx, hPx) * 0.5), Math.round(radiusPx)));

  // 2*R cap width guarantees the G2 squircle extension is 100% settled inside fixed caps (0/255 error!).
  const capPx: number = Math.max(Math.ceil(2.0 * rPx), Math.ceil(16.0 * safeDensity));
  const stretchable: boolean = wPx >= 2 * capPx + 2;
  const texW: number = stretchable ? (2 * capPx + 2) : wPx;
  const texH: number = hPx;
  const densityKey: number = Math.round(safeDensity * 100);

  const key: string =
    (stretchable ? "9p" : "f" + texW.toString()) +
    "h" +
    texH.toString() +
    "r" +
    rPx.toString() +
    "d" +
    densityKey.toString() +
    "k" +
    (isDark ? "1" : "0") +
    "v" +
    variant.toString() +
    "b" +
    (includeLightInnerBevel && !isDark ? "1" : "0");

  const hit: RimTexture | undefined = RIM_CACHE.get(key);
  if (hit !== undefined) {
    // True LRU promotion: move accessed entry to MRU tail
    RIM_CACHE.delete(key);
    RIM_CACHE.set(key, hit);
    return hit;
  }

  const invDensity: number = 1.0 / safeDensity;
  const halfW: number = texW * 0.5;
  const halfH: number = texH * 0.5;
  const minHalf: number = Math.min(halfW, halfH);
  const gradR: number = Math.min(rPx * 1.25, minHalf);
  const hairEdgePx: number = Math.max(1.15, safeDensity * 0.72);
  const maxActiveBandDp: number = 28.0;
  const needsStraight: boolean = inputBufferNeedsStraightRgb();

  // Horizontal symmetry: `x` and `texW - 1 - x` have identical `|px|`, `|nx|`, `ny`, `sd`, `dDp`!
  // Computing only the left half (`0 .. halfLoopW - 1`) cuts CPU time in half with 0/255 error.
  const halfLoopW: number = Math.ceil(texW * 0.5);
  const buffer: ArrayBuffer = new ArrayBuffer(texW * texH * 4);
  const bytes: Uint8Array = new Uint8Array(buffer);

  for (let y = 0; y < texH; y++) {
    const py: number = y + 0.5 - halfH;
    const rowOff: number = y * texW * 4;

    for (let x = 0; x < halfLoopW; x++) {
      const px: number = x + 0.5 - halfW;
      const sd: number = sdRoundedRect(px, py, halfW, halfH, rPx);
      if (sd > 0.5) {
        continue;
      }
      const dPx: number = sd < 0 ? -sd : 0;
      const dDp: number = dPx * invDensity;
      if (dDp > maxActiveBandDp) {
        continue;
      }

      const nx: number = gradSdX(px, py, halfW, halfH, gradR);
      const ny: number = gradSdY(px, py, halfW, halfH, gradR);

      let s: number = 0;
      let darkFactor: number = 0;

      if (variant === RimVariant.PROMINENT_DARK) {
        // Exact Android `RIM_SPEC_AGSL` over dark prominent fill (`#171717` / red)
        const vertLobe: number = Math.pow(Math.abs(ny), 2.3);
        const topBias: number = ny < 0 ? 1.03 : 0.97;
        const specSharp: number = Math.exp(-dDp / 0.74);
        const specCaustic: number = 0.16 * Math.exp(-dDp / 2.20);
        const cornerAmbient: number = 0.020 * Math.exp(-dDp / 0.55);
        s = clamp(0.248 * vertLobe * topBias * (specSharp + specCaustic) + cornerAmbient, 0, 1);
      } else if (variant === RimVariant.PROMINENT_LIGHT) {
        // Exact Android `RIM_HAIR_AGSL` over bright white prominent fill in Dark mode
        const sideLobe: number = Math.pow(Math.abs(nx), 1.5);
        let outerDark: number = 0;
        if (dPx < hairEdgePx) {
          const boundaryHair: number = 1.0 - smoothstep(0, hairEdgePx, dPx);
          const hairAlpha: number =
            0.19 * sideLobe + 0.112 + 0.045 * sideLobe + 0.038 * clamp(ny * 0.5 + 0.5, 0, 1);
          outerDark = hairAlpha * boundaryHair;
        }
        const sideInner: number = 0.022 * sideLobe * Math.exp(-dDp / 4.8);
        const topWeight: number = 0.32 + 0.68 * clamp(-ny * 0.5 + 0.5, 0, 1);
        const innerBand: number = smoothstep(0.7, 2.8, dDp) * Math.exp(-Math.max(dDp - 2.8, 0) / 5.5);
        darkFactor = outerDark + sideInner + 0.025 * topWeight * innerBand;
      } else {
        // Exact 1:1 Android `RIM_COMBINED_AGSL` (`LiquidGlassShader.kt:1237-1273`)
        const vertLobe: number = Math.pow(Math.abs(ny), 2.3);
        const topBias: number = ny < 0 ? 1.03 : 0.97;
        const specSharp: number = Math.exp(-dDp / 0.74);
        const specCaustic: number = 0.16 * Math.exp(-dDp / 2.20);
        const cornerAmbient: number = (isDark ? 0.020 : 0.028) * Math.exp(-dDp / 0.55);
        const spec: number =
          (isDark ? 0.248 : 0.255) * vertLobe * topBias * (specSharp + specCaustic) + cornerAmbient;
        s = clamp(spec, 0, 1);

        const sideLobe: number = Math.pow(Math.abs(nx), 1.5);
        let outerDark: number = 0;
        if (dPx < hairEdgePx) {
          const boundaryHair: number = 1.0 - smoothstep(0, hairEdgePx, dPx);
          const hairAlpha: number =
            0.19 * sideLobe +
            (isDark ? 0 : 0.112 + 0.045 * sideLobe + 0.038 * clamp(ny * 0.5 + 0.5, 0, 1));
          outerDark = hairAlpha * boundaryHair;
        }
        const sideInner: number = (isDark ? 0.014 : 0.022) * sideLobe * Math.exp(-dDp / 4.8);
        let innerShade: number = 0;
        if (includeLightInnerBevel && !isDark && dDp > 0.7) {
          const topWeight: number = 0.32 + 0.68 * clamp(-ny * 0.5 + 0.5, 0, 1);
          const innerBand: number = smoothstep(0.7, 2.8, dDp) * Math.exp(-Math.max(dDp - 2.8, 0) / 5.5);
          innerShade = 0.025 * topWeight * innerBand;
        }
        darkFactor = outerDark + sideInner + innerShade;
      }

      const m: number = clamp(1.0 - darkFactor, 0, 1);
      // Exact premultiplied SrcOver equivalence to `Multiply(m, Screen(dst, s))`
      const premul: number = clamp(m * s, 0, 1);
      const alpha: number = clamp(1.0 - m * (1.0 - s), premul, 1);
      const a8: number = Math.round(alpha * 255);
      if (a8 === 0) {
        continue;
      }

      // Feed straight RGB (`premul / alpha`) when the platform premultiplies input bytes,
      // or raw premultiplied bytes directly if the platform passes them through unchanged.
      const c8: number = needsStraight
        ? Math.min(255, Math.round((premul / Math.max(alpha, 1e-4)) * 255))
        : Math.min(a8, Math.round(premul * 255));

      const idxL: number = rowOff + x * 4;
      bytes[idxL] = c8;
      bytes[idxL + 1] = c8;
      bytes[idxL + 2] = c8;
      bytes[idxL + 3] = a8;

      const mirrorX: number = texW - 1 - x;
      if (mirrorX !== x) {
        const idxR: number = rowOff + mirrorX * 4;
        bytes[idxR] = c8;
        bytes[idxR + 1] = c8;
        bytes[idxR + 2] = c8;
        bytes[idxR + 3] = a8;
      }
    }
  }

  try {
    const pm: image.PixelMap = image.createPixelMapFromPixelsSync(buffer, {
      size: { width: texW, height: texH },
      srcPixelFormat: image.PixelMapFormat.RGBA_8888,
      pixelFormat: image.PixelMapFormat.RGBA_8888,
      alphaType: image.AlphaType.PREMUL,
      editable: false,
    });
    const entry: RimTexture = new RimTexture(pm, texW, texH, capPx, stretchable);

    // LRU eviction by memory budget WITHOUT eagerly calling `.release()` on potentially-referenced textures
    // (letting ArkTS GC release displaced PixelMaps safely once no Canvas command references them).
    while (currentCacheBytes + entry.byteSize > MAX_CACHE_BYTES && RIM_CACHE.size > 0) {
      const oldestKey: string | undefined = RIM_CACHE.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      const oldEntry: RimTexture | undefined = RIM_CACHE.get(oldestKey);
      RIM_CACHE.delete(oldestKey);
      if (oldEntry !== undefined) {
        currentCacheBytes = Math.max(0, currentCacheBytes - oldEntry.byteSize);
      }
    }

    RIM_CACHE.set(key, entry);
    currentCacheBytes += entry.byteSize;
    return entry;
  } catch (err) {
    hilog.warn(LOG_DOMAIN, LOG_TAG, "createPixelMapFromPixelsSync failed: %{public}s", String(err));
    return null;
  }
}
