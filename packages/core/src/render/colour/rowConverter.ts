import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';

/**
 * Converts the 8-bit samples of `pixels` pixels, each as many bytes as the space has components, to sRGB: the red, green and blue of pixel p go to bytes 4p to 4p + 2 of `output`, and byte 4p + 3 is left as it is.
 * Its own loop allocates nothing per pixel; a colour it has not converted yet goes through the space's conversion, which may, and `beforeConversion`, when given, is called before each such conversion, so that a caller can charge it first: never for one component, whose 2^n colours are converted when the converter is built, on each miss of the cache for two to four components, and for every pixel past four.
 * It converts with the objects the space was resolved from at the document's revision then, so after an edit to the document a caller resolves the space again rather than keep it.
 */
export type SampleRowConverter = (samples: Uint8Array, output: Uint8Array | Uint8ClampedArray, pixels: number, beforeConversion?: () => void) => void;

// A colour space's conversion before memoising: components in their ranges to packed 8-bit sRGB.
export interface Converter {
  readonly components: number;
  readonly ranges: ReadonlyArray<number>;
  readonly convert: (components: ArrayLike<number>) => number;
  // An image's Decode where it gives none, for `bitsPerComponent` bits, when it is not `ranges`.
  readonly defaultDecode?: (bitsPerComponent: number) => ReadonlyArray<number>;
}

// The most slots of the direct-mapped cache of a row converter for two to four components: 65,536 keys and 65,536 colours, 512 KiB.
const ROW_CACHE_SLOTS = 65_536;
// The fewest slots of such a cache.
const MIN_ROW_CACHE_SLOTS = 64;

/** The slots of the direct-mapped cache a row converter of two to four components keeps for a caller converting about `pixels` pixels: the power of two at least twice `pixels`, from 64 to 65,536, or 65,536 when `pixels` is undefined; each slot holds eight bytes. */
export const rowCacheSlots = (pixels: number | undefined): number => {
  if (pixels === undefined || !(pixels * 2 < ROW_CACHE_SLOTS)) {
    return ROW_CACHE_SLOTS;
  }
  let slots = MIN_ROW_CACHE_SLOTS;
  while (slots < pixels * 2) {
    slots *= 2;
  }
  return slots;
};

const writePixel = (output: Uint8Array | Uint8ClampedArray, offset: number, value: number): void => {
  output[offset] = (value >> 16) & 0xff;
  output[offset + 1] = (value >> 8) & 0xff;
  output[offset + 2] = value & 0xff;
};

export const rowConverter = (
  converter: Converter,
  given: ReadonlyArray<number> | undefined,
  bitsPerComponent: number,
  pixels: number | undefined,
): SampleRowConverter => {
  const { components } = converter;
  const valid = [1, 2, 4, 8].includes(bitsPerComponent);
  const decode = given ?? (valid ? converter.defaultDecode?.(bitsPerComponent) : undefined) ?? converter.ranges;
  if (!valid || decode.length !== components * 2 || decode.some(value => !Number.isFinite(value))) {
    throw new InvalidArgumentError('sample rows need 1, 2, 4 or 8 bits per component and a finite minimum and maximum for each component');
  }
  // ISO 32000-1:2008, 8.9.5.2: a sample s of n bits is Dmin + s × (Dmax − Dmin) / (2^n − 1).
  const maxCode = (1 << bitsPerComponent) - 1;
  const codes = maxCode + 1;
  const values = new Float64Array(components * codes);
  for (let component = 0; component < components; component++) {
    const minimum = decode[component * 2] ?? 0;
    const maximum = decode[component * 2 + 1] ?? 0;
    for (let code = 0; code < codes; code++) {
      values[component * codes + code] = minimum + (code * (maximum - minimum)) / maxCode;
    }
  }
  const check = (samples: Uint8Array, output: Uint8Array | Uint8ClampedArray, pixels: number): void => {
    if (!Number.isSafeInteger(pixels) || pixels < 0 || pixels * components > samples.length || pixels * 4 > output.length) {
      throw new InvalidArgumentError('sample row buffers do not hold the requested pixels');
    }
  };
  const scratch = new Float64Array(components);
  if (components === 1) {
    // One component: every code converted once, into a table of 2^n colours.
    const table = new Int32Array(codes);
    for (let code = 0; code < codes; code++) {
      scratch[0] = values[code] ?? 0;
      table[code] = converter.convert(scratch);
    }
    return (samples, output, pixels) => {
      check(samples, output, pixels);
      for (let pixel = 0; pixel < pixels; pixel++) {
        writePixel(output, pixel * 4, table[Math.min(samples[pixel] ?? 0, maxCode)] ?? 0);
      }
    };
  }
  const convertPixel = (samples: Uint8Array, start: number): number => {
    for (let component = 0; component < components; component++) {
      scratch[component] = values[component * codes + Math.min(samples[start + component] ?? 0, maxCode)] ?? 0;
    }
    return converter.convert(scratch);
  };
  if (components > 4) {
    return (samples, output, pixels, beforeConversion) => {
      check(samples, output, pixels);
      for (let pixel = 0; pixel < pixels; pixel++) {
        beforeConversion?.();
        writePixel(output, pixel * 4, convertPixel(samples, pixel * components));
      }
    };
  }
  // Two to four components: a direct-mapped cache of rowCacheSlots(pixels) colours by their samples, kept with the converter and dropped with it; a colour in it is the one converting again gives.
  const slots = rowCacheSlots(pixels);
  const shift = 32 - Math.clz32(slots - 1);
  const keys = new Uint32Array(slots);
  const colours = new Int32Array(slots).fill(-1);
  return (samples, output, pixels, beforeConversion) => {
    check(samples, output, pixels);
    for (let pixel = 0; pixel < pixels; pixel++) {
      const start = pixel * components;
      let key = 0;
      for (let component = 0; component < components; component++) {
        key = key * 256 + (samples[start + component] ?? 0);
      }
      const slot = Math.imul(key, 0x9e_37_79_b1) >>> (32 - shift);
      let value = colours[slot] ?? -1;
      if (value < 0 || keys[slot] !== key) {
        beforeConversion?.();
        value = convertPixel(samples, start);
        keys[slot] = key;
        colours[slot] = value;
      }
      writePixel(output, pixel * 4, value);
    }
  };
};
