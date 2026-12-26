import type { ColorSource, ColorTransform } from '../color/createColorTransform.ts';
import type { RenderingIntent } from '../icc/iccStructure.ts';
import type { PdfReference } from '../object/pdfObject.ts';
import type { RewriteColorOptions } from './rewriteContent.ts';

import { createColorTransform } from '../color/createColorTransform.ts';

/** The most transforms one conversion keeps at a time, dropping the least recently used: an RGB-to-CMYK transform that has converted a row holds a 512 KiB row cache, so a document naming many distinct sources cannot make the cache hold more than 16 MiB of them. */
const MAX_CONVERSION_TRANSFORMS = 32;

/** What the passes of one conversion share. */
interface Conversion {
  readonly transforms: Map<string, ColorTransform>;
  readonly ambiguousJpegs: Array<PdfReference>;
}

/** Each conversion in progress, by the options object that conversion created; a call outside one builds its own transform. */
const conversions = new WeakMap<RewriteColorOptions, Conversion>();

const hex = (bytes: Uint8Array): string => [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');

// Object.is tells -0 from 0, which String and JSON print alike.
const numbers = (values: ReadonlyArray<number>): string => values.map(value => (Object.is(value, -0) ? '-0' : String(value))).join(',');

const sourceKey = (source: ColorSource): string => {
  switch (source.kind) {
    case 'icc': {
      return `icc:${hex(source.profile.identity)}`;
    }
    case 'calRGB': {
      const { whitePoint, gamma, matrix } = source;
      return `calRGB:${numbers([whitePoint.x, whitePoint.y, whitePoint.z, ...gamma, ...matrix])}`;
    }
    case 'calGray': {
      const { whitePoint, gamma } = source;
      return `calGray:${numbers([whitePoint.x, whitePoint.y, whitePoint.z, gamma])}`;
    }
  }
};

/**
 * Runs one conversion with `options` as its scope: every `conversionTransform` call with the same options object during `run` shares one transform per source and intent, as the output profile, black-point compensation and lut8 encoding are those of the options.
 * A transform's scratch is used only inside one synchronous `convert` or `convertRow8`/`convertRow16` call, and its row cache is a memo of `convert`, so sharing it changes no output.
 */
export const withConversionTransforms = <Result>(options: RewriteColorOptions, run: () => Result): Result => {
  conversions.set(options, { transforms: new Map(), ambiguousJpegs: [] });
  try {
    return run();
  } finally {
    conversions.delete(options);
  }
};

/** Records that image XObject `reference` was converted from a JPEG whose colour transform was assumed, in the conversion that `withConversionTransforms` scopes, if any. */
export const noteAmbiguousJpeg = (options: RewriteColorOptions, reference: PdfReference): void => {
  conversions.get(options)?.ambiguousJpegs.push(reference);
};

/** The image XObjects `noteAmbiguousJpeg` recorded so far in the conversion that `withConversionTransforms` scopes. */
export const ambiguousJpegs = (options: RewriteColorOptions): ReadonlyArray<PdfReference> => [...(conversions.get(options)?.ambiguousJpegs ?? [])];

/** The transform from `source` to the options' output profile under `intent` and the options' black-point compensation and lut8 encoding, shared within a conversion that `withConversionTransforms` scopes. */
export const conversionTransform = (options: RewriteColorOptions, source: ColorSource, intent: RenderingIntent): ColorTransform => {
  const build = (): ColorTransform =>
    createColorTransform(source, options.outputProfile, {
      intent,
      blackPointCompensation: options.blackPointCompensation !== false,
      lut8LabEncoding: options.lut8LabEncoding ?? 'icc',
    });
  const transforms = conversions.get(options)?.transforms;
  if (transforms === undefined) {
    return build();
  }
  const key = `${intent}:${sourceKey(source)}`;
  // Map keeps insertion order, so moving each used transform to the end leaves the least recently used one first.
  const transform = transforms.get(key) ?? build();
  transforms.delete(key);
  if (transforms.size >= MAX_CONVERSION_TRANSFORMS) {
    const [leastRecent] = transforms.keys();
    if (leastRecent !== undefined) {
      transforms.delete(leastRecent);
    }
  }
  transforms.set(key, transform);
  return transform;
};
