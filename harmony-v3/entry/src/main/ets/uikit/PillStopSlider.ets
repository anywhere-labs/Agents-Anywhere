import { vibrator } from "@kit.SensorServiceKit";
import { AppTheme } from "../theme/AppTheme";

/**
 * 1:1 port of `ios-v3/AgentsAnywhere/Components/PillStopSlider.swift` (and Web v3 `EffortSlider`):
 * - 24vp capsule track, solid foreground active fill from the left edge
 * - 4vp stop dots along the track
 * - Concentric 28×20 capsule thumb with crisp shadow & haptic tick on each stop crossing
 */
@Component
export struct PillStopSlider {
  @Prop stopCount: number = 4;
  @Prop selectedIndex: number = 0;
  @Prop disabledSlider: boolean = false;
  @Prop leadingLabel: string = "";
  @Prop trailingLabel: string = "";
  @Prop isDark: boolean = false;
  onScrubIndex: (index: number) => void = () => {};
  onCommitIndex: (index: number) => void = () => {};

  @State private trackWidthVp: number = 260;
  @State private dragIndex: number = -1;

  private readonly trackHeight: number = 24;
  private readonly thumbWidth: number = 28;
  private readonly thumbHeight: number = 20;
  private readonly inset: number = 2; // (24 - 20) / 2
  private readonly edge: number = 16; // 28 / 2 + 2

  private lastIndex(): number {
    return Math.max(0, this.stopCount - 1);
  }

  private committedIndex(): number {
    return Math.max(0, Math.min(this.lastIndex(), this.selectedIndex));
  }

  private activeIndex(): number {
    if (this.dragIndex >= 0) {
      return Math.max(0, Math.min(this.lastIndex(), this.dragIndex));
    }
    return this.committedIndex();
  }

  private isInteractive(): boolean {
    return !this.disabledSlider && this.stopCount >= 2;
  }

  private activeRatio(): number {
    const last: number = this.lastIndex();
    if (last === 0) {
      return 1;
    }
    return this.activeIndex() / last;
  }

  private fillWidthVp(): number {
    const w: number = Math.max(this.edge * 2 + 1, this.trackWidthVp);
    return this.edge * 2 + this.activeRatio() * (w - this.edge * 2);
  }

  private thumbLeftVp(): number {
    const w: number = Math.max(this.edge * 2 + 1, this.trackWidthVp);
    const centerX: number = this.edge + this.activeRatio() * (w - this.edge * 2);
    return centerX - this.thumbWidth / 2;
  }

  private stopCenterX(idx: number): number {
    const w: number = Math.max(this.edge * 2 + 1, this.trackWidthVp);
    const last: number = this.lastIndex();
    const ratio: number = last === 0 ? 0 : idx / last;
    return this.edge + ratio * (w - this.edge * 2);
  }

  private nearestIndex(localX: number): number {
    const last: number = this.lastIndex();
    if (last === 0) {
      return 0;
    }
    const span: number = Math.max(1, this.trackWidthVp - this.edge * 2);
    const clamped: number = Math.max(0, Math.min(1, (localX - this.edge) / span));
    return Math.max(0, Math.min(last, Math.round(clamped * last)));
  }

  private triggerTick(): void {
    try {
      vibrator.startVibration(
        { type: "preset", effectId: "haptic.effect.soft", count: 1 },
        { id: 0, usage: "touch" },
      ).catch(() => {});
    } catch (_e) {
      // Ignore haptics on unsupported devices/emulators
    }
  }

  private stopIndices(): Array<number> {
    const out: Array<number> = [];
    for (let i = 0; i < this.stopCount; i++) {
      out.push(i);
    }
    return out;
  }

  build() {
    Column({ space: 6 }) {
      Stack({ alignContent: Alignment.Start }) {
        // Base capsule track
        Row()
          .width("100%")
          .height(this.trackHeight)
          .borderRadius(this.trackHeight / 2)
          .backgroundColor(AppTheme.secondaryFill(this.isDark))

        // Active foreground fill from left edge
        Row()
          .width(this.fillWidthVp())
          .height(this.trackHeight)
          .borderRadius(this.trackHeight / 2)
          .backgroundColor(AppTheme.primaryText(this.isDark))
          .animation({ duration: 140, curve: Curve.FastOutSlowIn })

        // Discrete 4vp stop dots
        if (this.stopCount >= 2) {
          ForEach(
            this.stopIndices(),
            (idx: number) => {
              Row()
                .width(4)
                .height(4)
                .borderRadius(2)
                .backgroundColor(
                  idx <= this.activeIndex()
                    ? (this.isDark ? "#73000000" : "#73FFFFFF")
                    : (this.isDark ? "#40FFFFFF" : "#400A0A0A"),
                )
                .position({ x: this.stopCenterX(idx) - 2, y: (this.trackHeight - 4) / 2 })
            },
            (idx: number) => idx.toString(),
          )
        }

        // Concentric 28×20 capsule thumb
        Row()
          .width(this.thumbWidth)
          .height(this.thumbHeight)
          .borderRadius(this.thumbHeight / 2)
          .backgroundColor(this.isDark ? "#2C2C2E" : "#FFFFFF")
          .shadow({
            radius: 4,
            color: this.isDark ? "#66000000" : "#26000000",
            offsetX: 0,
            offsetY: 1,
          })
          .position({ x: this.thumbLeftVp(), y: this.inset })
          .animation({ duration: 140, curve: Curve.FastOutSlowIn })
      }
      .width("100%")
      .height(this.trackHeight)
      .opacity(this.isInteractive() ? 1.0 : 0.45)
      .onAreaChange((_oldVal: Area, newVal: Area) => {
        const w: number = Number(newVal.width);
        if (!Number.isNaN(w) && w > 0) {
          this.trackWidthVp = w;
        }
      })
      .onTouch((event: TouchEvent) => {
        if (!this.isInteractive() || event.touches.length === 0) {
          return;
        }
        const localX: number = event.touches[0].x;
        const next: number = this.nearestIndex(localX);
        if (event.type === TouchType.Down || event.type === TouchType.Move) {
          if (next !== this.activeIndex()) {
            this.triggerTick();
            this.onScrubIndex(next);
          }
          this.dragIndex = next;
        } else if (event.type === TouchType.Up || event.type === TouchType.Cancel) {
          this.dragIndex = -1;
          if (next !== this.committedIndex()) {
            this.triggerTick();
          }
          this.onCommitIndex(next);
        }
      })

      if (this.leadingLabel.length > 0 || this.trailingLabel.length > 0) {
        Row() {
          Text(this.leadingLabel)
            .fontSize(12)
            .fontColor(AppTheme.secondaryText(this.isDark))
          Blank()
          Text(this.trailingLabel)
            .fontSize(12)
            .fontColor(AppTheme.secondaryText(this.isDark))
        }
        .width("100%")
      }
    }
    .width("100%")
  }
}
