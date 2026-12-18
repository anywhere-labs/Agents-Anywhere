import { AppTheme } from "../theme/AppTheme";
import { GlassKind, STORAGE_KEY_CUSTOM_LIQUID_GLASS } from "../uikit/GlassMaterial";
import { LiquidGlassBackdropHub } from "../uikit/LiquidGlassBackdrop";
import { LiquidGlassCircleFrame, LiquidGlassContainer } from "../uikit/LiquidGlassSurface";
import { AppSymbol } from "../components/AppSymbol";

/**
 * Interactive Liquid Glass optical calibration & verification harness (`--ps debugGlassLab 1`):
 * Mirrors `android-liquid-glass-guide/source/liquid-glass.md` §§6 & 8:
 * 1. `300 × 48 vp` standard capsule over high-contrast `"整理项目说明和使用指南"` text (`fig/night-50.png` & `fig/list-50.png`)
 * 2. `300 × 48 vp` standard capsule over vivid rainbow gradient + curved high-contrast bars (`fig/refraction.png`)
 * 3. `300 × 120 vp` larger panel demonstrating panel-calibrated sigma/lens/tone distinct from small buttons
 * 4. Scrollable background so every control's interior moves & refracts live with the page!
 */
@Component
export struct GlassLabPage {
  @StorageLink("aa_top_inset_vp") topInsetVp: number = 44;
  @StorageLink("aa_bottom_inset_vp") bottomInsetVp: number = 28;
  @StorageLink("aa_glass_lab_dark") isDark: boolean = true;
  @StorageLink("aa_glass_lab_frost") frost: number = 0.50;

  @State private backendText: string = "";
  private readonly scroller: Scroller = new Scroller();

  aboutToAppear(): void {
    AppStorage.setOrCreate<boolean>(STORAGE_KEY_CUSTOM_LIQUID_GLASS, true);
    const hub: LiquidGlassBackdropHub = LiquidGlassBackdropHub.getInstance();
    hub.setGlobalEnabled(true);
    this.backendText = hub.getBackendInfo();
    hub.registerHost("glasslab", "aa_glasslab_backdrop", this.getUIContext(), this.isDark);
    hub.scheduleSettleCaptures("glasslab");
    setTimeout(() => {
      this.backendText = hub.getBackendInfo();
    }, 220);
  }

  aboutToDisappear(): void {
    LiquidGlassBackdropHub.getInstance().unregisterHost("glasslab", "aa_glasslab_backdrop");
  }

  private refreshBackdrop(): void {
    const hub: LiquidGlassBackdropHub = LiquidGlassBackdropHub.getInstance();
    hub.updateHostTheme("glasslab", this.isDark);
    hub.scheduleSettleCaptures("glasslab");
  }

  @Builder
  private buildTextSpecimenBlock() {
    Column({ space: 6 }) {
      Text("整理项目说明和使用指南 — 细节层 1/2 保留笔画")
        .fontSize(22)
        .fontWeight(FontWeight.Medium)
        .fontColor(this.isDark ? "#FFFFFF" : "#000000")
        .maxLines(1)
        .width("100%")
      Text("整理项目说明和使用指南 — 50% 档保留 5% 对比")
        .fontSize(22)
        .fontWeight(FontWeight.Medium)
        .fontColor(this.isDark ? "#FFFFFF" : "#000000")
        .maxLines(1)
        .width("100%")
      Text("理项 · 整理项目说明和使用指南 · Liquid Glass")
        .fontSize(22)
        .fontWeight(FontWeight.Medium)
        .fontColor(this.isDark ? "#FFFFFF" : "#000000")
        .maxLines(1)
        .width("100%")
      Text("AaBbCc 0123456789 细笔画与内向折射验证 12vp/24vp")
        .fontSize(17)
        .fontColor(this.isDark ? "#E5E5EA" : "#1C1C1E")
        .maxLines(1)
        .width("100%")
    }
    .width("100%")
    .padding({ left: 18, right: 18, top: 14, bottom: 14 })
    .backgroundColor(this.isDark ? "#000000" : "#FFFFFF")
  }

  @Builder
  private buildRainbowRefractionBlock() {
    Column({ space: 0 }) {
      // Top dark rounded bar cutting right into the top bevel edge (mirrors fig/refraction.png)
      Row() {
        Column()
          .width("86%")
          .height(34)
          .borderRadius({ bottomRight: 20 })
          .backgroundColor("#12264F")
      }
      .width("100%")
      .justifyContent(FlexAlign.Start)

      // Vivid horizontal multi-color spectrum band (mirrors fig/refraction.png)
      Row() {
        Column().layoutWeight(1).height(76).linearGradient({
          angle: 90,
          colors: [
            ["#D91E5B", 0.0],
            ["#9BE23A", 0.16],
            ["#F5C72E", 0.30],
            ["#1890FF", 0.48],
            ["#FF4D1A", 0.66],
            ["#4C1DE0", 0.84],
            ["#00C7BE", 1.0],
          ],
        })
      }
      .width("100%")

      // Bottom bright white rounded bar cutting right into the bottom bevel edge (mirrors fig/refraction.png)
      Row() {
        Column()
          .width("88%")
          .height(34)
          .borderRadius({ topRight: 20 })
          .backgroundColor("#F5F7FF")
      }
      .width("100%")
      .justifyContent(FlexAlign.Start)
    }
    .width("100%")
    .backgroundColor("#1C5BFF")
  }

  @Builder
  private buildLinePatternBlock() {
    Column({ space: 10 }) {
      Text("大面板对比区（300 × 120 vp，面板参数独立拟合）")
        .fontSize(18)
        .fontWeight(FontWeight.Medium)
        .fontColor(this.isDark ? "#FFFFFF" : "#000000")
        .width("100%")
      Row({ space: 8 }) {
        Column().width(2).height(90).backgroundColor("#FF3B30")
        Column().width(4).height(90).backgroundColor("#FF9500")
        Column().width(8).height(90).backgroundColor("#34C759")
        Column().width(14).height(90).backgroundColor("#007AFF")
        Column().width(22).height(90).backgroundColor("#AF52DE")
        Column({ space: 6 }) {
          Text("const k = Math.max(0.10, 0.325 - 0.45 * t);")
            .fontSize(13)
            .fontColor(this.isDark ? "#FFFFFF" : "#000000")
          Text("const base = dark ? min(S, B) : max(S, B);")
            .fontSize(13)
            .fontColor(this.isDark ? "#34C759" : "#007AFF")
          Text("rgb = mix(mix(base, S, k), B, t);")
            .fontSize(13)
            .fontColor(this.isDark ? "#FF9F0A" : "#AF52DE")
        }
        .layoutWeight(1)
        .alignItems(HorizontalAlign.Start)
      }
      .width("100%")
    }
    .width("100%")
    .padding({ left: 18, right: 18, top: 18, bottom: 18 })
    .backgroundColor(this.isDark ? "#000000" : "#FFFFFF")
  }

  build() {
    Stack({ alignContent: Alignment.Top }) {
      // 1. Scrollable Backdrop Layer (snapshotted at 1/2 excluding all sibling glass controls!)
      Scroll(this.scroller) {
        Column({ space: 20 }) {
          Column().height(this.topInsetVp + 54)
          this.buildTextSpecimenBlock()
          this.buildRainbowRefractionBlock()
          this.buildTextSpecimenBlock()
          this.buildLinePatternBlock()
          this.buildRainbowRefractionBlock()
          this.buildTextSpecimenBlock()
          Column().height(220)
        }
        .width("100%")
      }
      .id("aa_glasslab_backdrop")
      .width("100%")
      .height("100%")
      .scrollBar(BarState.Off)
      .backgroundColor(this.isDark ? "#000000" : "#FFFFFF")
      .onAreaChange((_oldArea: Area, newArea: Area) => {
        const d: number = Math.max(1.0, this.getUIContext().vp2px(1));
        const ox: number = typeof newArea.globalPosition.x === "number" ? newArea.globalPosition.x : 0;
        const oy: number = typeof newArea.globalPosition.y === "number" ? newArea.globalPosition.y : 0;
        const w: number = typeof newArea.width === "number" ? newArea.width : 0;
        const h: number = typeof newArea.height === "number" ? newArea.height : 0;
        LiquidGlassBackdropHub.getInstance().updateHostGeometry("glasslab", ox, oy, w, h, d);
      })
      .onDidScroll((_x: number, _y: number) => {
        try {
          const sy: number = this.scroller.currentOffset().yOffset;
          LiquidGlassBackdropHub.getInstance().notifyScrollPosition("glasslab", sy);
        } catch (_e) {
          LiquidGlassBackdropHub.getInstance().notifyMotion("glasslab", 200);
        }
      })

      // 2. Floating Glass Specimens (Sibling overlay — never captured into backdrop!)
      Column({ space: 0 }) {
        // Header status strip
        Row({ space: 8 }) {
          Text("Glass Lab · " + Math.round(this.frost * 100) + "% · " + (this.isDark ? "Dark" : "Light"))
            .fontSize(12)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.isDark ? "#FFFFFF" : "#000000")
          Blank()
          Text(this.backendText.length > 26 ? this.backendText.slice(0, 26) : this.backendText)
            .fontSize(11)
            .fontColor(this.isDark ? "#9A9AA2" : "#6E6E73")
        }
        .width("100%")
        .padding({ left: 16, right: 16, top: this.topInsetVp + 8, bottom: 8 })
        .backgroundColor(this.isDark ? "#CC000000" : "#CCFFFFFF")

        // Specimen 1: Standard 300 × 48 vp capsule over `"整理项目说明和使用指南"` text (`fig/night-50` / `fig/list-50`)
        Column() {
          LiquidGlassContainer({
            kind: GlassKind.REGULAR,
            cornerRadiusVp: 24,
            isDark: this.isDark,
            fillWidth: true,
            staticBackdrop: false,
            backdropSlot: "glasslab",
            frost: this.frost,
          }) {
            Row() {
              // Keep center clear like `fig/night-50.png` so underlying text stroke fidelity is directly visible!
              AppSymbol({
                name: "sparkles",
                iconSize: 18,
                iconColor: AppTheme.primaryText(this.isDark),
              })
              Blank()
              Text("300×48 · " + Math.round(this.frost * 100) + "%")
                .fontSize(12)
                .fontWeight(FontWeight.Medium)
                .fontColor(this.isDark ? "#CCFFFFFF" : "#CC000000")
            }
            .width("100%")
            .height(48)
            .padding({ left: 16, right: 16 })
            .alignItems(VerticalAlign.Center)
          }
        }
        .width(300)
        .margin({ top: 38 })

        // Specimen 2: Standard 300 × 48 vp capsule over Rainbow + Curved Bars (`fig/refraction.png`)
        Column() {
          LiquidGlassContainer({
            kind: GlassKind.REGULAR,
            cornerRadiusVp: 24,
            isDark: this.isDark,
            fillWidth: true,
            staticBackdrop: false,
            backdropSlot: "glasslab",
            frost: this.frost,
          }) {
            Row() {
              Blank()
            }
            .width("100%")
            .height(48)
          }
        }
        .width(300)
        .margin({ top: 96 })

        // Specimen 3: 48vp circle + compact pill over text
        Row({ space: 12 }) {
          LiquidGlassCircleFrame({
            diameter: 48,
            isDark: this.isDark,
            backdropSlot: "glasslab",
            frost: this.frost,
          }) {
            AppSymbol({
              name: "plus",
              iconSize: 21,
              iconColor: AppTheme.primaryText(this.isDark),
            })
          }

          Column() {
            LiquidGlassContainer({
              kind: GlassKind.COMPOSER,
              cornerRadiusVp: 24,
              isDark: this.isDark,
              fillWidth: true,
              staticBackdrop: false,
              backdropSlot: "glasslab",
              frost: this.frost,
            }) {
              Row() {
                Text("询问 Claude Code…")
                  .fontSize(15)
                  .fontColor(this.isDark ? "#9A9AA2" : "#6E6E73")
                Blank()
                AppSymbol({
                  name: "arrow.up",
                  iconSize: 16,
                  iconColor: AppTheme.primaryText(this.isDark),
                })
              }
              .width("100%")
              .height(48)
              .padding({ left: 16, right: 16 })
              .alignItems(VerticalAlign.Center)
            }
          }
          .layoutWeight(1)
        }
        .width(300)
        .margin({ top: 72 })

        // Specimen 4: 300 × 120 vp Big Panel (independently calibrated!)
        Column() {
          LiquidGlassContainer({
            kind: GlassKind.REGULAR,
            cornerRadiusVp: 28,
            isDark: this.isDark,
            fillWidth: true,
            staticBackdrop: false,
            backdropSlot: "glasslab",
            frost: this.frost,
          }) {
            Column({ space: 4 }) {
              Text("300 × 120 vp 大面板")
                .fontSize(15)
                .fontWeight(FontWeight.Medium)
                .fontColor(AppTheme.primaryText(this.isDark))
              Text("σ=15.55 · 面板独立折射与色调曲线")
                .fontSize(12)
                .fontColor(AppTheme.secondaryText(this.isDark))
            }
            .width("100%")
            .height(120)
            .padding(16)
            .justifyContent(FlexAlign.End)
            .alignItems(HorizontalAlign.Start)
          }
        }
        .width(300)
        .margin({ top: 36 })

        Blank()

        // Interactive frost & theme controls at bottom
        Row({ space: 6 }) {
          ForEach([0, 0.25, 0.5, 0.75, 1.0], (level: number) => {
            Text(Math.round(level * 100) + "%")
              .fontSize(12)
              .fontWeight(Math.abs(this.frost - level) < 0.02 ? FontWeight.Bold : FontWeight.Regular)
              .fontColor(
                Math.abs(this.frost - level) < 0.02
                  ? (this.isDark ? "#000000" : "#FFFFFF")
                  : (this.isDark ? "#FFFFFF" : "#000000"),
              )
              .padding({ left: 10, right: 10, top: 6, bottom: 6 })
              .borderRadius(14)
              .backgroundColor(
                Math.abs(this.frost - level) < 0.02
                  ? (this.isDark ? "#FFFFFF" : "#000000")
                  : (this.isDark ? "#26FFFFFF" : "#18000000"),
              )
              .onClick(() => {
                this.frost = level;
                this.refreshBackdrop();
              })
          })
          Blank()
          Text(this.isDark ? "切浅色" : "切深色")
            .fontSize(12)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.isDark ? "#FFFFFF" : "#000000")
            .padding({ left: 10, right: 10, top: 6, bottom: 6 })
            .borderRadius(14)
            .backgroundColor(this.isDark ? "#33FFFFFF" : "#1F000000")
            .onClick(() => {
              this.isDark = !this.isDark;
              this.refreshBackdrop();
            })
        }
        .width("100%")
        .padding({ left: 14, right: 14, top: 10, bottom: Math.max(14, this.bottomInsetVp) })
        .backgroundColor(this.isDark ? "#CC000000" : "#CCFFFFFF")
      }
      .width("100%")
      .height("100%")
      .alignItems(HorizontalAlign.Center)
      .hitTestBehavior(HitTestMode.Transparent)
    }
    .width("100%")
    .height("100%")
    .backgroundColor(this.isDark ? "#000000" : "#FFFFFF")
  }
}
