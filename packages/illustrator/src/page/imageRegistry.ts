import { allocateBytes } from '@pdfwright/core/codec';

export interface ImageRegistry {
  fullTint: (width: number, height: number) => Uint8Array;
}

/** Reuses full-tint samples for spot rasters with equal pixel dimensions. */
export const createImageRegistry = (): ImageRegistry => {
  const samples = new Map<string, Uint8Array>();
  return {
    fullTint: (width, height) => {
      const key = `${String(width)}:${String(height)}`;
      let tint = samples.get(key);
      if (tint === undefined) {
        tint = allocateBytes(width * height, 'full-tint spot raster samples').fill(255);
        samples.set(key, tint);
      }
      return tint;
    },
  };
};
