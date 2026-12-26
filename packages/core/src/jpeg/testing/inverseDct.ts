import { createInverseDctScratch, inverseDctInto } from '../jpegInverseDct.ts';

/** Inverse-DCTs one dequantized data unit of 64 coefficients in natural order into 64 samples in raster order. */
export const inverseDct = (coefficients: Int32Array): Uint8Array => {
  const output = new Uint8Array(64);
  inverseDctInto(coefficients, createInverseDctScratch(), output, 0, 8);
  return output;
};
