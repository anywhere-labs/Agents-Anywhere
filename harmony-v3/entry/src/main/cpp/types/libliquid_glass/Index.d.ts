import { image } from "@kit.ImageKit";

export interface NativeFrameBatchResult {
  ok: boolean;
  bgOk: boolean;
  frameGen: number;
  interiorOkMask: number;
  softEdgeOkMask: number;
  surfaceOkMask: number;
  opticalAligned: boolean;
  opticalShiftPx: number;
  opticalConfidence: number;
  workerMs: number;
  swapMs: number;
}

export declare function warmup(): void;

export declare function renderFrameAsync(
  slotId: string,
  sharpPixelMap: image.PixelMap | null,
  bgFullWidth: number,
  bgFullHeight: number,
  defaultSigmaDp: number,
  density: number,
  computeOpticalShift: boolean,
  predictedShiftFullPx: number,
  interiorTargets: Array<image.PixelMap>,
  interiorParams: Float32Array,
  softEdgeTargets: Array<image.PixelMap>,
  softEdgeParams: Float32Array,
  surfaceLayerIds: Array<string>,
  surfaceLayerCounts: Int32Array,
  surfaceSoftEdgeParams: Float32Array,
  surfaceGlassParams: Float32Array,
  sourceSurfaceId?: string,
): Promise<NativeFrameBatchResult>;

export declare function attachSurface(layerId: string, surfaceId: string, generation: number): void;

export declare function resizeSurface(
  layerId: string,
  surfaceId: string,
  widthPx: number,
  heightPx: number,
  generation: number,
): void;

export declare function detachSurface(layerId: string, surfaceId: string, generation: number): void;

export declare function setUnifiedLayout(
  slotId: string,
  layerId: string,
  sourceSurfaceId: string,
  drawSourceBackdrop: boolean,
  bgFullWidth: number,
  bgFullHeight: number,
  defaultSigmaDp: number,
  density: number,
  softEdgeParams: Float32Array,
  glassParams: Float32Array,
): void;

export declare function clearUnifiedLayout(slotId: string): void;

export declare function triggerUnifiedFrame(slotId: string): void;

export declare function probeSurfaceBufferAsync(surfaceId: string): Promise<string>;

export declare function releaseBackdrop(slotId: string): void;

export declare function getBackendInfo(): string;

export declare function getLastPerfStats(): string;
