import type { InlineImage } from '../content/contentOperations.ts';
import type { MemoryStreamBytes, StreamBytes } from '../object/streamBytes.ts';
import type { InlineEntries } from './inlineImageEntries.ts';

import { ByteWriter } from '../bytes/byteWriter.ts';
import { allocateBytes } from '../error/allocation.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { ValidationError } from '../error/validationError.ts';
import { decodeStreamBytes } from '../filter/decodeStream.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { nameEquals } from '../object/objectValues.ts';
import { chargeImage, currentMeter } from '../operation/operation.ts';

import { grayImageRow, imageByteRows } from './imageRows.ts';
import { INLINE_FLATE_FILTER, encodeAscii85 } from './inlineAscii85.ts';
import { inlineEntries, interpolateText } from './inlineImageEntries.ts';
import { bareSpace } from './sourceSpace.ts';

const isRgb = (entries: InlineEntries): boolean => {
  const color = bareSpace(entries.value('ColorSpace'), item => item);
  if (color?.kind !== 'name') {
    throw new ValidationError('luminosity inline image ColorSpace is missing', 'color-space');
  }
  if (nameEquals(color, 'G') || nameEquals(color, 'DeviceGray')) {
    return false;
  }
  if (nameEquals(color, 'RGB') || nameEquals(color, 'DeviceRGB')) {
    return true;
  }
  throw new UnsupportedFeatureError('luminosity inline image colour space is unsupported');
};

const graySamples = (config: {
  data: StreamBytes;
  width: number;
  height: number;
  bits: number;
  decode: ReadonlyArray<number> | undefined;
  gray: (values: ReadonlyArray<number>) => number;
}): Uint8Array => {
  const { data, width, height, bits } = config;
  const outputRowBytes = width * (bits === 16 ? 2 : 1);
  const output = allocateBytes(outputRowBytes * height, 'the gray samples of an inline luminosity image');
  let offset = 0;
  for (const input of imageByteRows(data, Math.ceil((width * 3 * bits) / 8))) {
    grayImageRow(input, config, output.subarray(offset, offset + outputRowBytes));
    offset += outputRowBytes;
  }
  return output;
};

/** The gray inline image that replaces an RGB one, or null for one that stays as it is: a gray image, or an image mask, which has no colour space (8.9.6.2). ISO 32000-1:2008, 8.9.7 Table 93 gives inline image entries the same meanings as image dictionary entries. */
export const grayInlineImage = (
  image: InlineImage<MemoryStreamBytes>,
  gray: (values: ReadonlyArray<number>) => number,
  maxDecodedBytes: number,
): Uint8Array | null => {
  const entries = inlineEntries(image, 'luminosity inline image');
  const mask = entries.value('ImageMask');
  if ((mask?.kind === 'boolean' && mask.value) || !isRgb(entries)) {
    return null;
  }
  const width = entries.size('Width');
  const height = entries.size('Height');
  const bits = entries.size('BitsPerComponent');
  if (![1, 2, 4, 8, 16].includes(bits)) {
    throw new UnsupportedFeatureError('luminosity inline image bit depth is unsupported');
  }
  const outputBits = bits === 16 ? 16 : 8;
  const inputRowBytes = Math.ceil((width * 3 * bits) / 8);
  const outputRowBytes = width * (outputBits / 8);
  if (!Number.isSafeInteger((inputRowBytes + outputRowBytes) * height) || (inputRowBytes + outputRowBytes) * height > maxDecodedBytes) {
    throw new ResourceLimitError('max-decoded-bytes', 'luminosity inline image exceeds maxDecodedBytes');
  }
  // Counted before it is decoded, as convertInlineImage counts it.
  chargeImage({}, inputRowBytes * height);
  const data = decodeStreamBytes(
    { kind: 'stream', dictionary: entries.filterDictionary(), data: image.data },
    {
      maxDecodedBytes,
      meter: currentMeter(),
      warn: () => {
        throw new ValidationError('luminosity inline image has a decoder warning', 'color-space');
      },
    },
  );
  if (data.byteLength !== inputRowBytes * height) {
    throw new ValidationError('luminosity inline image sample count is invalid', 'color-space');
  }
  const output = graySamples({ data, width, height, bits, decode: entries.decode(3), gray });
  const writer = new ByteWriter();
  writer.writeAscii(`BI /W ${String(width)} /H ${String(height)} /BPC ${String(outputBits)} /CS /G${interpolateText(entries)} ${INLINE_FLATE_FILTER} ID\n`);
  writer.writeBytes(encodeAscii85(deflateZlib(output)));
  writer.writeAscii('\nEI');
  return writer.toUint8Array();
};
