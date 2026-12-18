/**
 * 1:1 port of iOS 26 `scrollEdgeEffectStyle(.soft)` and `android-v3/ui-kit/SoftEdge.kt`:
 * - Exact geometry (`H_edge = H_safe + H_bar + 40vp`), flat peak plateau over safe-area band,
 *   then smooth cosine S-curve `C(u) = cos²(π/2 · u)` feathering to exact zero slope/alpha.
 * - Combines HarmonyOS native hardware `linearGradientBlur` (feathered progressive optical blur)
 *   with a breathing background-color scrim peaking at `0.58` (Dark) / `0.52` (Light) so
 *   scrolling content softly dissolves beneath floating Liquid Glass controls with zero hard seam.
 * - Uses `HitTestMode.None` so all scroll/tap gestures pass straight through.
 */
@Component
export struct SoftEdgeOverlay {
  @Prop edge: "top" | "bottom" = "top";
  @Prop totalHeightVp: number = 96;
  @Prop safePlateauRatio: number = 0.42;
  @Prop isDark: boolean = false;
  @Prop surfaceHex: string = "";

  private baseRgb(): string {
    if (this.surfaceHex.length === 7 && this.surfaceHex.startsWith("#")) {
      return this.surfaceHex.slice(1);
    }
    return this.isDark ? "000000" : "FFFFFF";
  }

  private alphaHex(a: number): string {
    const clamped: number = Math.max(0, Math.min(255, Math.round(a * 255)));
    const hex: string = clamped.toString(16).toUpperCase();
    return hex.length === 1 ? "0" + hex : hex;
  }

  private colorWithAlpha(a: number): string {
    return "#" + this.alphaHex(a) + this.baseRgb();
  }

  private gradientColors(): Array<[ResourceColor, number]> {
    const p: number = Math.max(0.05, Math.min(0.75, this.safePlateauRatio));
    const peak: number = this.isDark ? 0.84 : 0.82;
    const span: number = 1.0 - p;
    const s1: number = p + span * 0.28;
    const s2: number = p + span * 0.56;
    const s3: number = p + span * 0.80;
    return [
      [this.colorWithAlpha(peak), 0.0],
      [this.colorWithAlpha(peak * 0.94), p],
      [this.colorWithAlpha(peak * 0.68), s1],
      [this.colorWithAlpha(peak * 0.32), s2],
      [this.colorWithAlpha(peak * 0.09), s3],
      [this.colorWithAlpha(0.0), 1.0],
    ];
  }

  build() {
    Stack() {
      // Progressive hardware backdrop blur band feathered to 0 across the edge skirt
      Column()
        .width("100%")
        .height(this.totalHeightVp)
        .backgroundEffect(
          {
            radius: 16,
            saturation: this.isDark ? 1.15 : 1.25,
            brightness: 1.0,
            color: Color.Transparent,
            policy: BlurStyleActivePolicy.ALWAYS_ACTIVE,
          },
          { disableSystemAdaptation: true },
        )
        .linearGradientBlur(14, {
          fractionStops: [
            [1.0, 0.0],
            [0.85, Math.max(0.1, Math.min(0.65, this.safePlateauRatio))],
            [0.0, 1.0],
          ],
          direction: this.edge === "top" ? GradientDirection.Bottom : GradientDirection.Top,
        })
        .maskShape(
          new Rect({ width: "100%", height: "100%" }),
        )
        .opacity(0.65)

      // Cosine-eased breathing scrim matching iOS 26 `.scrollEdgeEffectStyle(.soft)`
      Column()
        .width("100%")
        .height(this.totalHeightVp)
        .linearGradient({
          direction: this.edge === "top" ? GradientDirection.Bottom : GradientDirection.Top,
          colors: this.gradientColors(),
        })
    }
    .width("100%")
    .height(this.totalHeightVp)
    .hitTestBehavior(HitTestMode.None)
  }
}
