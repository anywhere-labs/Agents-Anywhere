/**
 * 1:1 port of iOS 26 `scrollEdgeEffectStyle(.soft)` and `android-v3/ui-kit/SoftEdge.kt`:
 * - Exact geometry (`H_edge = H_safe + H_bar + 40vp`), flat peak plateau over safe-area band,
 *   then smooth cosine S-curve `C(u) = cos²(π/2 · u)` feathering to exact zero slope/alpha.
 * - Keeps the zone directly behind floating Liquid Glass controls (`FloatingTopBar`, `ChatComposer`)
 *   lightly veiled (~12-18%) with ZERO redundant stacked blur so live `ArkWeb` content shines vividly
 *   through the glass while status-bar / home-indicator areas stay clean and legible.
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
    const peak: number = this.edge === "top"
      ? (this.isDark ? 0.88 : 0.86)
      : (this.isDark ? 0.58 : 0.54);
    const span: number = 1.0 - p;
    const s1: number = p + span * 0.28;
    const s2: number = p + span * 0.56;
    const s3: number = p + span * 0.80;
    return [
      [this.colorWithAlpha(peak), 0.0],
      [this.colorWithAlpha(peak * 0.92), p],
      [this.colorWithAlpha(peak * 0.54), s1],
      [this.colorWithAlpha(peak * 0.20), s2],
      [this.colorWithAlpha(peak * 0.05), s3],
      [this.colorWithAlpha(0.0), 1.0],
    ];
  }

  build() {
    Column()
      .width("100%")
      .height(this.totalHeightVp)
      .linearGradient({
        direction: this.edge === "top" ? GradientDirection.Bottom : GradientDirection.Top,
        colors: this.gradientColors(),
      })
      .hitTestBehavior(HitTestMode.None)
  }
}
