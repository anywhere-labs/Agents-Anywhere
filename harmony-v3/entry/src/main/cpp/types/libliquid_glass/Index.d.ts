import { image } from "@kit.ImageKit";

export declare function renderFrameAsync(
  slotId: string,
  sharpPixelMap: image.PixelMap | null,
  defaultSigmaDp: number,
  density: number,
  interiorTargets: Array<image.PixelMap>,
  interiorParams: Float32Array,
  softEdgeTargets: Array<image.PixelMap>,
  softEdgeParams: Float32Array,
): Promise<boolean>;

export declare function releaseBackdrop(slotId: string): void;

export declare function getBackendInfo(): string;

export declare function getLastPerfStats(): string;
