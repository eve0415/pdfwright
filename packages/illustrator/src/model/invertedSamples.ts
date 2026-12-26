import { allocateBytes } from '@pdfwright/core/codec';

/** A new array of 255 less each sample: ink amounts as a one-component native raster of kind 2 stores them, or the reverse. */
export const invertedSamples = (samples: Uint8Array): Uint8Array<ArrayBuffer> => {
  const inverted = allocateBytes(samples.length, 'the inverted raster samples');
  for (let index = 0; index < samples.length; index++) {
    inverted[index] = 255 - (samples[index] ?? 0);
  }
  return inverted;
};
