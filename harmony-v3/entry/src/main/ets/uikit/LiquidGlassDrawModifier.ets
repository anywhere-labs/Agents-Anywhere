import { common2D, drawing } from "@kit.ArkGraphics2D";
import { image } from "@kit.ImageKit";
import { lookupLiquidGlassRim, RimTexture, RimVariant } from "./LiquidGlassRimCache";

/**
 * Native ArkUI `DrawModifier` (`drawBehind`) renderer for Liquid Glass optics:
 * 1. Live full-resolution refracted & dual-layer blurred interior (`interiorPixelMap` from
 *    `libliquid_glass.so` GLSL ES 3.00 / C++ port of `liquid-glass.md` + `Interior.agsl`).
 * 2. Local finger-position radial press highlight (`drawing.ShaderEffect.createRadialGradient`).
 * 3. Cached native-resolution 9-patch `RIM_COMBINED_AGSL` / `RIM_SPEC` / `RIM_HAIR` contour
 *    via `Canvas.drawImageNine` (`2R` fixed caps -> 0/255 error) or `Canvas.drawImageRect`.
 *
 * Foreground icons and text are drawn LAST by ArkUI on top of `drawBehind`.
 * Note: Per ArkUI SDK `common.d.ts:5761`, each `DrawModifier` instance binds to a single component.
 */
export class LiquidGlassDrawModifier extends DrawModifier {
  public density: number = 3.0;
  public cornerRadiusVp: number = 24;
  public isDark: boolean = false;
  public variant: RimVariant = RimVariant.GLASS;
  public includeLightInnerBevel: boolean = true;
  public pressProgress: number = 0;
  public touchXvp: number = -1;
  public touchYvp: number = -1;
  public interiorPixelMap: image.PixelMap | null = null;

  private readonly glowBrush: drawing.Brush = new drawing.Brush();

  public sync(
    density: number,
    cornerRadiusVp: number,
    isDark: boolean,
    variant: RimVariant,
    includeLightInnerBevel: boolean,
  ): void {
    const changed: boolean =
      Math.abs(this.density - density) > 0.01 ||
      Math.abs(this.cornerRadiusVp - cornerRadiusVp) > 0.1 ||
      this.isDark !== isDark ||
      this.variant !== variant ||
      this.includeLightInnerBevel !== includeLightInnerBevel;
    this.density = Math.max(1.0, density);
    this.cornerRadiusVp = cornerRadiusVp;
    this.isDark = isDark;
    this.variant = variant;
    this.includeLightInnerBevel = includeLightInnerBevel;
    if (changed) {
      this.invalidate();
    }
  }

  public setInteriorPixelMap(pm: image.PixelMap | null): void {
    this.interiorPixelMap = pm;
    this.invalidate();
  }

  public setPress(progress: number, touchXvp: number, touchYvp: number): void {
    const clamped: number = progress < 0 ? 0 : (progress > 1 ? 1 : progress);
    const changed: boolean =
      Math.abs(this.pressProgress - clamped) > 0.005 ||
      Math.abs(this.touchXvp - touchXvp) > 0.5 ||
      Math.abs(this.touchYvp - touchYvp) > 0.5;
    this.pressProgress = clamped;
    this.touchXvp = touchXvp;
    this.touchYvp = touchYvp;
    if (changed) {
      this.invalidate();
    }
  }

  public override drawBehind(ctx: DrawContext): void {
    const w: number = ctx.sizeInPixel.width;
    const h: number = ctx.sizeInPixel.height;
    if (w < 2 || h < 2) {
      return;
    }

    const rPx: number = Math.min(this.cornerRadiusVp * this.density, w * 0.5, h * 0.5);
    const dst: common2D.Rect = {
      left: 0,
      top: 0,
      right: w,
      bottom: h,
    };
    const canvas: drawing.Canvas = ctx.canvas;

    canvas.save();
    canvas.clipRoundRect(new drawing.RoundRect(dst, rPx, rPx), drawing.ClipOp.INTERSECT, true);

    // 1. Live full-resolution refracted `sharp` + unrefracted `wide` + 3-line channel mix + tone curve
    if (this.interiorPixelMap !== null) {
      canvas.drawImageRect(this.interiorPixelMap, dst);
    }

    // 2. Local radial finger-position press highlight
    if (this.pressProgress > 0.005) {
      this.drawLocalPressGlow(canvas, w, h);
    }

    // 3. Native-resolution 9-patch / exact `Rim.agsl` specular highlight & hairline contour
    const rim: RimTexture | null = lookupLiquidGlassRim(
      w,
      h,
      rPx,
      this.density,
      this.isDark,
      this.variant,
      this.includeLightInnerBevel,
    );
    if (rim !== null) {
      if (rim.stretchable) {
        const center: common2D.Rect = {
          left: rim.capPx,
          top: 1,
          right: rim.capPx + 2,
          bottom: Math.max(2, rim.heightPx - 1),
        };
        canvas.drawImageNine(rim.pixelMap, center, dst, drawing.FilterMode.FILTER_MODE_LINEAR);
      } else {
        canvas.drawImageRect(rim.pixelMap, dst);
      }
    }

    canvas.restore();
  }

  private drawLocalPressGlow(canvas: drawing.Canvas, w: number, h: number): void {
    const p: number = this.pressProgress;
    const cx: number = this.touchXvp >= 0 ? Math.max(0, Math.min(w, this.touchXvp * this.density)) : w * 0.5;
    const cy: number = this.touchYvp >= 0 ? Math.max(0, Math.min(h, this.touchYvp * this.density)) : h * 0.5;
    const radius: number = Math.max(h * 1.15, w * 0.58);

    const isWhiteProminent: boolean = this.variant === RimVariant.PROMINENT_LIGHT;
    const peak: number = (isWhiteProminent ? 0.16 : (this.isDark ? 0.24 : 0.34)) * p;
    const rgbHex: number = isWhiteProminent ? 0x000000 : 0xFFFFFF;
    const a0: number = Math.min(255, Math.round(255 * peak));
    const a1: number = Math.min(255, Math.round(255 * peak * 0.36));

    const shader: drawing.ShaderEffect = drawing.ShaderEffect.createRadialGradient(
      { x: cx, y: cy },
      radius,
      [a0 * 0x1000000 + rgbHex, a1 * 0x1000000 + rgbHex, rgbHex],
      drawing.TileMode.CLAMP,
      [0.0, 0.55, 1.0],
    );
    this.glowBrush.setShaderEffect(shader);
    canvas.attachBrush(this.glowBrush);
    canvas.drawRect(0, 0, w, h);
    canvas.detachBrush();
  }
}
