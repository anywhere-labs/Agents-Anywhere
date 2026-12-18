import { image } from "@kit.ImageKit";

export declare function updateBackdrop(
  slotId: string,
  sharpPixelMap: image.PixelMap,
  defaultSigmaDp: number,
  density: number,
): boolean;

export declare function renderInterior(
  slotId: string,
  outPixelMap: image.PixelMap,
  params: Float32Array,
): boolean;

export declare function renderSoftEdge(
  slotId: string,
  outPixelMap: image.PixelMap,
  params: Float32Array,
): boolean;

export declare function releaseBackdrop(slotId: string): void;

export declare function getBackendInfo(): string;
