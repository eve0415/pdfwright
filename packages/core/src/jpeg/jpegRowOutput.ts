import type { Frame } from './jpegSyntax.ts';

import { allocateBytes } from '../error/allocation.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';

import { mcuGrid } from './jpegCoefficients.ts';
import { clamp } from './jpegInverseDct.ts';
import { invalid } from './jpegSyntax.ts';

export type Conversion = 'none' | 'ycbcr' | 'ycck';

export type BlockSize = 1 | 8;

export const outputDimensions = (frame: Frame, blockSize: BlockSize): { readonly width: number; readonly height: number } => ({
  width: Math.ceil((frame.width * blockSize) / 8),
  height: Math.ceil((frame.height * blockSize) / 8),
});

export interface Plane {
  readonly width: number;
  readonly samples: Uint8Array;
}

// The working storage `rows` holds for one MCU row: every component's data units across the frame, then one output row of interleaved samples.
export const rowBytes = (frame: Frame, blockSize: BlockSize): number => {
  const { columns } = mcuGrid(frame);
  const units = frame.components.reduce((sum, component) => sum + component.horizontal * component.vertical, 0);
  return columns * blockSize * blockSize * units + outputDimensions(frame, blockSize).width * frame.components.length;
};

export const checkRowBytes = (frame: Frame, blockSize: BlockSize, maxRowBytes: number): void => {
  if (rowBytes(frame, blockSize) > maxRowBytes) {
    throw new ResourceLimitError('max-row-bytes', 'JPEG MCU row exceeds maxRowBytes');
  }
};

export const rowPlanes = (frame: Frame, mcuColumns: number, blockSize: BlockSize): Array<Plane> =>
  frame.components.map(component => {
    const width = mcuColumns * component.horizontal * blockSize;
    return { width, samples: allocateBytes(width * component.vertical * blockSize, "an MCU row of a JPEG component's samples") };
  });

// Upsampling replicates: output pixel (x, y) of an MCU row takes component sample (⌊x × Hi / Hmax⌋, ⌊y × Vi / Vmax⌋), the nearest-neighbour rule libjpeg applies with fancy upsampling off.
const upsample = (frame: Frame, planes: ReadonlyArray<Plane>, localY: number, output: Uint8Array): void => {
  const count = frame.components.length;
  const width = output.length / count;
  const { maxHorizontal, maxVertical } = frame;
  for (const [index, component] of frame.components.entries()) {
    const plane = planes[index] ?? invalid(0, 'component plane is missing');
    const { samples } = plane;
    const start = Math.floor((localY * component.vertical) / maxVertical) * plane.width;
    if (component.horizontal === maxHorizontal) {
      for (let x = 0, target = index; x < width; x++, target += count) {
        output[target] = samples[start + x] ?? 0;
      }
    } else {
      const { horizontal } = component;
      for (let x = 0, target = index; x < width; x++, target += count) {
        output[target] = samples[start + Math.floor((x * horizontal) / maxHorizontal)] ?? 0;
      }
    }
  }
};

// ITU-T T.871 (2011), 7: R = Y + 1.402 (Cr − 128), G = Y − 0.344136 (Cb − 128) − 0.714136 (Cr − 128), B = Y + 1.772 (Cb − 128).
const convertYcbcr = (output: Uint8Array, stride: number): void => {
  for (let offset = 0; offset < output.length; offset += stride) {
    const y = output[offset] ?? 0;
    const cb = (output[offset + 1] ?? 128) - 128;
    const cr = (output[offset + 2] ?? 128) - 128;
    output[offset] = clamp(y + 1.402 * cr);
    output[offset + 1] = clamp(y - 0.344136 * cb - 0.714136 * cr);
    output[offset + 2] = clamp(y + 1.772 * cb);
  }
};

// Adobe Technical Note #5116 and ISO 32000-1:2008, 7.4.8, Table 13: YCCK holds the YCbCr form of the complements of C, M and Y, so each is 255 minus the converted value; K is stored untransformed.
const convertYcck = (output: Uint8Array): void => {
  convertYcbcr(output, 4);
  for (let offset = 0; offset < output.length; offset += 4) {
    output[offset] = 255 - (output[offset] ?? 0);
    output[offset + 1] = 255 - (output[offset + 1] ?? 0);
    output[offset + 2] = 255 - (output[offset + 2] ?? 0);
  }
};

export const renderRow = (
  scan: { readonly frame: Frame; readonly conversion: Conversion },
  planes: ReadonlyArray<Plane>,
  localY: number,
  width: number,
): Uint8Array<ArrayBuffer> => {
  const { frame } = scan;
  const output = allocateBytes(width * frame.components.length, 'a row of JPEG samples');
  upsample(frame, planes, localY, output);
  if (scan.conversion === 'ycbcr') {
    convertYcbcr(output, 3);
  } else if (scan.conversion === 'ycck') {
    convertYcck(output);
  }
  return output;
};
