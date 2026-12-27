import type { FlateRun, FlateRunOptions } from '../flate/flateRun.ts';
import type { PreparedImage } from './image.ts';

import { borrowBytes } from '../bytes/fixedBytes.ts';
import { isUint8Array, isUint8ClampedArray } from '../bytes/isUint8Array.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { unreadable } from '../error/unreadable.ts';
import { ValidationError } from '../error/validationError.ts';
import { adoptZlibRun, createFlateRunEncoder, joinFlateRuns, repeatedFlateRun } from '../flate/flateRun.ts';

import { createPreparedImage } from './image.ts';

/** The pixel size of an image plane and its 8-bit components for each pixel: 1 for gray, a Separation or a soft mask, 3 for RGB, 4 for CMYK. */
export interface ImagePlaneLayout {
  readonly width: number;
  readonly height: number;
  readonly components: 1 | 3 | 4;
}

/** The samples of one image or soft mask, compressed once. Holds the compressed bytes and at most one pixel of the samples, and belongs to no document. */
export interface ImagePlane extends ImagePlaneLayout {
  readonly kind: 'ImagePlane';
  /** The samples as a run, which `joinFlateRuns` can put in other streams that hold the same samples. */
  readonly run: FlateRun;
  /** For each component, whether any of its samples is above 0: for CMYK samples, the process colorants the plane puts ink on. */
  readonly nonzero: ReadonlyArray<boolean>;
  /** The pixel every pixel equals, one sample for each component, of a plane `uniformImagePlane` made. Any other plane leaves it out, even one whose samples are all equal. */
  readonly pixel?: ReadonlyArray<number>;
}

/** Compresses an image plane whose samples are pushed in pieces. */
export interface ImagePlaneEncoder {
  /** Compresses the next samples, from the top row down and interleaved by pixel, in pieces of any length: how they are divided does not change the plane. Samples past the last row throw ValidationError without a reason, a value that is not a Uint8Array or Uint8ClampedArray InvalidArgumentError with reason `invalid-stream-data`, and a call after `finish` InvalidArgumentError without a reason. */
  readonly push: (samples: Uint8Array | Uint8ClampedArray) => void;
  /** Ends the plane. Missing samples throw ValidationError without a reason. */
  readonly finish: () => ImagePlane;
}

const planes = new WeakSet<object>();

/** Whether a value is an image plane that `createImagePlaneEncoder`, `uniformImagePlane` or `imagePlaneFromFlate` made. A copy of one is not, since its fields could disagree with the samples its run holds. */
export const isImagePlane = (value: unknown): value is ImagePlane => typeof value === 'object' && value !== null && planes.has(value);

interface CheckedLayout extends ImagePlaneLayout {
  readonly count: number;
}

// The layout's fields, each read once, and its number of samples.
const checkedLayout = (layout: ImagePlaneLayout): CheckedLayout => {
  const { width, height, components } = layout;
  const count = width * height * components;
  if (!Number.isSafeInteger(width) || width <= 0 || !Number.isSafeInteger(height) || height <= 0 || !Number.isSafeInteger(count)) {
    throw new ValidationError('image dimensions must be positive integers');
  }
  const given: unknown = components;
  if (given !== 1 && given !== 3 && given !== 4) {
    throw new ValidationError('an image plane has 1, 3 or 4 components');
  }
  return { width, height, components, count };
};

interface NonzeroSamples {
  readonly nonzero: Array<boolean>;
  /** Notes the next samples, read until every component has a sample above 0. */
  readonly note: (bytes: Uint8Array) => void;
}

// Component `index % components` of the plane, counted across every call.
const nonzeroSamples = (components: number): NonzeroSamples => {
  const nonzero = Array.from({ length: components }, () => false);
  let noted = 0;
  return {
    nonzero,
    note: (bytes): void => {
      // Each component still without a sample above 0 is searched on its own, so that one that is 0 throughout, such as an unused ink, reads only its own samples.
      for (const [component, seen] of nonzero.entries()) {
        if (seen) {
          continue;
        }
        let index = (component + components - (noted % components)) % components;
        while (index < bytes.length && bytes[index] === 0) {
          index += components;
        }
        nonzero[component] = index < bytes.length;
      }
      noted += bytes.length;
    },
  };
};

const imagePlane = ({ width, height, components }: CheckedLayout, run: FlateRun, nonzero: Array<boolean>, pixel?: Array<number>): ImagePlane => {
  const plane: ImagePlane = Object.freeze({
    kind: 'ImagePlane',
    width,
    height,
    components,
    run,
    nonzero: Object.freeze(nonzero),
    ...(pixel === undefined ? null : { pixel: Object.freeze(pixel) }),
  });
  planes.add(plane);
  return plane;
};

/**
 * Starts an image plane of `width` × `height` × `components` samples, so that an image can be compressed without all of its samples in one array. Invalid dimensions or components throw ValidationError without a reason, before the options are read.
 * The options make the plane's run as `createFlateRunEncoder` makes one, at level 6 and with its digest unless they say otherwise, and an invalid level or an `md5` that is not a boolean throws InvalidArgumentError without a reason. The Illustrator writer accepts a plane made with `md5: false`, whose run's `md5()` throws InvalidArgumentError, and identifies it by the MD5 digest of its Adler-32 checksum and byte length (RFC 1950, 2.2) rather than of its samples.
 */
export const createImagePlaneEncoder = (layout: ImagePlaneLayout, options?: FlateRunOptions): ImagePlaneEncoder => {
  const checked = checkedLayout(layout);
  const expected = checked.count;
  const encoder = createFlateRunEncoder(options);
  const noted = nonzeroSamples(checked.components);
  let pushed = 0;
  let finished = false;
  const refuseFinished = (): void => {
    if (finished) {
      throw new InvalidArgumentError('the image plane is finished');
    }
  };
  return {
    push: (samples): void => {
      refuseFinished();
      if (!isUint8Array(samples) && !isUint8ClampedArray(samples)) {
        throw new InvalidArgumentError('image samples must be a Uint8Array or Uint8ClampedArray', 'invalid-stream-data');
      }
      const bytes = borrowBytes(samples);
      if (pushed + bytes.length > expected) {
        throw new ValidationError('image samples run past the last row');
      }
      encoder.push(bytes);
      noted.note(bytes);
      pushed += bytes.length;
    },
    finish: (): ImagePlane => {
      refuseFinished();
      if (pushed !== expected) {
        throw new ValidationError('image samples end before the last row');
      }
      finished = true;
      return imagePlane(checked, encoder.finish(), noted.nonzero);
    },
  };
};

// The most bytes of one pixel repeated that are compressed at once.
const UNIFORM_BYTES = 256 * 1024;

/**
 * An image plane of `width` × `height` × `components` samples whose every pixel is `pixel`, one sample from 0 to 255 for each component, such as the ink of a flat color under a soft mask. A stretch of at most 256 KiB is compressed once and its bytes are shared by every repeat, so without a digest a repeat costs no compression. Invalid dimensions or components throw ValidationError without a reason, then a pixel of another length or with a sample that is not an integer from 0 to 255 does.
 * The options make the run as `createImagePlaneEncoder` takes them; its bytes can differ from those of an encoder given the same samples, and the digest, which reads every sample, does not.
 */
export const uniformImagePlane = (layout: ImagePlaneLayout, pixel: ReadonlyArray<number>, options?: FlateRunOptions): ImagePlane => {
  const checked = checkedLayout(layout);
  const { components, count } = checked;
  // The run holds -0 as 0, and so does the plane's pixel.
  const samples = Array.from(pixel, sample => (sample === 0 ? 0 : sample));
  if (samples.length !== components || !samples.every(sample => Number.isInteger(sample) && sample >= 0 && sample <= 255)) {
    throw new ValidationError('a uniform image plane needs one integer from 0 to 255 for each component');
  }
  const unit = Uint8Array.from({ length: Math.min(count, UNIFORM_BYTES - (UNIFORM_BYTES % components)) }, (_, index) => samples[index % components] ?? 0);
  return imagePlane(
    checked,
    repeatedFlateRun(unit, count, options),
    samples.map(sample => sample > 0),
    samples,
  );
};

const lengthMismatch = (): InvalidArgumentError =>
  new InvalidArgumentError('the zlib data does not hold the samples of the image plane layout', 'image-data-length');

/**
 * An image plane of `width` × `height` × `components` samples from zlib data that already holds them (RFC 1950 and 1951), from the top row down and interleaved by pixel, without compressing them again. Invalid dimensions or components throw ValidationError without a reason, before `data` is read.
 * The plane shares `data`, which must stay unchanged, as `joinFlateRuns` shares its spans: changing its bytes after the call changes what every stream joined from the plane inflates to, the Illustrator native copy included, whose header still declares the layout's sample count. A view of a resizable or shared buffer is copied instead. The run drops the zlib header and trailer, clears the final-block bit and the unused bits of the bytes it copies, and ends with an empty stored block when the last block ends inside a byte (RFC 1951, 3.2.3 and 3.2.4).
 * The stream is inflated once, in 64 KiB pieces, to check it and to note `nonzero`, and its run has its MD5 digest unless `md5` is false, as `createFlateRunEncoder` takes it; an `md5` that is not a boolean throws InvalidArgumentError without a reason. It is held to the Huffman trees zlib's inflate accepts, since one stream only tolerant readers accept would make every stream joined from it unreadable. A value that is not a Uint8Array throws InvalidArgumentError with reason `invalid-stream-data`; a malformed or truncated stream, a preset dictionary, a wrong checksum or bytes after the stream InvalidArgumentError with reason `invalid-image-data`; and a stream of fewer or more samples than the layout InvalidArgumentError with reason `image-data-length`.
 */
export const imagePlaneFromFlate = (layout: ImagePlaneLayout, data: Uint8Array, options?: Pick<FlateRunOptions, 'md5'>): ImagePlane => {
  const checked = checkedLayout(layout);
  if (!isUint8Array(data)) {
    throw new InvalidArgumentError('image plane zlib data must be a Uint8Array', 'invalid-stream-data');
  }
  const samples = nonzeroSamples(checked.components);
  let run: FlateRun;
  try {
    run = adoptZlibRun(data, { byteLength: checked.count, onBytes: samples.note, options });
  } catch (error: unknown) {
    if (error instanceof ResourceLimitError && error.reason === 'max-output-bytes') {
      throw lengthMismatch();
    }
    if (unreadable(error)) {
      throw new InvalidArgumentError('image plane zlib data is malformed or uses an unsupported encoding', 'invalid-image-data');
    }
    throw error;
  }
  if (run.byteLength !== checked.count) {
    throw lengthMismatch();
  }
  return imagePlane(checked, run, samples.nonzero);
};

/**
 * An image of compressed planes, to attach with `document.image({ source, colorSpace })`, with no sample compressed again.
 * The soft mask is a plane of one component with its own dimensions (ISO 32000-1:2008, 11.6.5.3, Table 145). A soft mask with other components, or a value that is not an ImagePlane, throws ValidationError without a reason, and a `colorDecode` other than `'default'` or `'inverted'` InvalidArgumentError with reason `invalid-image-options`.
 */
export const prepareImagePlanes = ({
  color,
  softMask,
  colorDecode,
}: {
  readonly color: ImagePlane;
  readonly softMask?: ImagePlane | undefined;
  /** `'default'`, the default, maps the samples 0 to 255 onto 0 to 1 (ISO 32000-1:2008, 8.9.5.2, Table 90); `'inverted'` writes Decode [1 0] for each component, so that 0 means 1, such as samples that give 255 less each ink amount of a Separation. */
  readonly colorDecode?: 'default' | 'inverted' | undefined;
}): PreparedImage => {
  if (!isImagePlane(color) || (softMask !== undefined && !isImagePlane(softMask))) {
    throw new ValidationError('an image plane was not made by createImagePlaneEncoder, uniformImagePlane or imagePlaneFromFlate');
  }
  if (softMask !== undefined && softMask.components !== 1) {
    throw new ValidationError('a soft mask has one component');
  }
  const decode: unknown = colorDecode;
  if (decode !== undefined && decode !== 'default' && decode !== 'inverted') {
    throw new InvalidArgumentError("an image plane's colour decode is 'default' or 'inverted'", 'invalid-image-options');
  }
  return createPreparedImage({
    ...(decode === 'inverted' ? { inverted: true } : null),
    width: color.width,
    height: color.height,
    components: color.components,
    bitsPerComponent: 8,
    data: joinFlateRuns([color.run]),
    filter: 'FlateDecode',
    softMask:
      softMask === undefined ? undefined : { width: softMask.width, height: softMask.height, data: joinFlateRuns([softMask.run]), filter: 'FlateDecode' },
  });
};
