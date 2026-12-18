import { hilog } from "@kit.PerformanceAnalysisKit";
import liquidGlassNative from "libliquid_glass.so";
import { LiquidGlassBackdropHub } from "./LiquidGlassBackdrop";

const LOG_DOMAIN: number = 0xAA03;
const LOG_TAG: string = "AAGlassSurface";

function areaLenNum(v: Length | undefined): number {
  return typeof v === "number" ? v : 0;
}

let globalSurfaceGenSeq: number = 1;

/**
 * Transparent `XComponent(XComponentType.TEXTURE)` controller that attaches directly to
 * `libliquid_glass.so`'s persistent GL worker thread via `EGLWindowSurface`:
 * - Zero `glReadPixels`, zero dynamic output `PixelMap`s, zero `DrawModifier.invalidate()`.
 * - Same-frame RenderService texture composition synchronized with ArkUI animations, clipping,
 *   and SidebarDrawer corner radius transforms.
 */
export class GlassSurfaceController extends XComponentController {
  private readonly slotId: string;
  private readonly layerId: string;
  private generation: number = 0;
  private currentSurfaceId: string = "";

  public constructor(slotId: string, layerId: string) {
    super();
    this.slotId = slotId;
    this.layerId = layerId;
  }

  public override onSurfaceCreated(surfaceId: string): void {
    this.generation = ++globalSurfaceGenSeq;
    this.currentSurfaceId = surfaceId;
    try {
      this.setXComponentSurfaceConfig({ isOpaque: false });
    } catch (err) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, "setXComponentSurfaceConfig failed: %{public}s", String(err));
    }
    try {
      liquidGlassNative.attachSurface(this.layerId, surfaceId, this.generation);
    } catch (err) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, "attachSurface failed: %{public}s", String(err));
    }
    LiquidGlassBackdropHub.getInstance().registerSurfaceLayer(
      this.slotId,
      this.layerId,
      surfaceId,
      this.generation,
    );
  }

  public override onSurfaceChanged(surfaceId: string, rect: SurfaceRect): void {
    const wPx: number = Math.max(2, Math.round(rect.surfaceWidth));
    const hPx: number = Math.max(2, Math.round(rect.surfaceHeight));
    this.currentSurfaceId = surfaceId;
    try {
      liquidGlassNative.resizeSurface(this.layerId, surfaceId, wPx, hPx, this.generation);
    } catch (err) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, "resizeSurface failed: %{public}s", String(err));
    }
    LiquidGlassBackdropHub.getInstance().requestFastRedraw(this.slotId);
  }

  public override onSurfaceDestroyed(surfaceId: string): void {
    const idToDetach: string = surfaceId.length > 0 ? surfaceId : this.currentSurfaceId;
    this.currentSurfaceId = "";
    LiquidGlassBackdropHub.getInstance().unregisterSurfaceLayer(
      this.slotId,
      this.layerId,
      this.generation,
    );
    try {
      liquidGlassNative.detachSurface(this.layerId, idToDetach, this.generation);
    } catch (err) {
      hilog.warn(LOG_DOMAIN, LOG_TAG, "detachSurface failed: %{public}s", String(err));
    }
  }
}

/**
 * Shared transparent GPU surface (`XComponentType.TEXTURE`, `HitTestMode.None`) placed directly
 * underneath `FloatingTopBar` (`detail_top`) or `ChatComposer` (`detail_bottom`) to render
 * `IOSSoftEdge` + all glass controls (`Shadow + Interior.agsl + PressGlow + Rim.agsl`) in ONE
 * zero-readback GPU pass.
 */
@Component
export struct GlassTextureLayer {
  @Prop slotId: string = "detail";
  @Prop layerId: string = "detail_top";
  @Prop layerHeightVp: number = 140;
  @Prop fillParent: boolean = false;
  @Prop unified: boolean = false;

  private density: number = 3.0;
  private controller: GlassSurfaceController | null = null;

  aboutToAppear(): void {
    try {
      this.density = Math.max(1.0, this.getUIContext().vp2px(1));
    } catch (_e) {
      this.density = 3.0;
    }
    this.controller = new GlassSurfaceController(this.slotId, this.layerId);
    if (this.unified) {
      LiquidGlassBackdropHub.getInstance().setUnifiedLayerId(this.slotId, this.layerId);
    }
  }

  aboutToDisappear(): void {
    if (this.unified) {
      LiquidGlassBackdropHub.getInstance().clearUnifiedLayerId(this.slotId, this.layerId);
    }
  }

  private ensureController(): GlassSurfaceController {
    if (this.controller === null) {
      this.controller = new GlassSurfaceController(this.slotId, this.layerId);
    }
    return this.controller;
  }

  build() {
    XComponent({
      type: XComponentType.TEXTURE,
      controller: this.ensureController(),
    })
      .width("100%")
      .height(this.fillParent ? "100%" : this.layerHeightVp)
      .backgroundColor(Color.Transparent)
      .hitTestBehavior(HitTestMode.None)
      .onAreaChange((_oldArea: Area, newArea: Area) => {
        const ox: number = areaLenNum(newArea.globalPosition.x) * this.density;
        const oy: number = areaLenNum(newArea.globalPosition.y) * this.density;
        const w: number = areaLenNum(newArea.width) * this.density;
        const h: number = areaLenNum(newArea.height) * this.density;
        LiquidGlassBackdropHub.getInstance().updateSurfaceLayerGeometry(
          this.slotId,
          this.layerId,
          ox,
          oy,
          w,
          h,
        );
      })
  }
}
