import type { FlateRun, FlateRunOptions } from '../flate/flateRun.ts';
import type { PreparedImage } from './image.ts';

import { borrowBytes } from '../bytes/fixedBytes.ts';
import { isUint8Array, isUint8ClampedArray } from '../bytes/isUint8Array.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ValidationError } from '../error/validationError.ts';
import { createFlateRunEncoder, joinFlateRuns } from '../flate/flateRun.ts';

import { createPreparedImage } from './image.ts';

/** The pixel size of an image plane and its 8-bit components for each pixel: 1 for gray, a Separation or a soft mask, 3 for RGB, 4 for CMYK. */
export interface ImagePlaneLayout {
  readonly width: number;
  readonly height: number;
  readonly components: 1 | 3 | 4;
}

/** The samples of one image or soft mask, compressed once. Holds compressed bytes only, and belongs to no document. */
export interface ImagePlane extends ImagePlaneLayout {
  readonly kind: 'ImagePlane';
  /** The samples as a run, which `joinFlateRuns` can put in other streams that hold the same samples. */
  readonly run: FlateRun;
  /** For each component, whether any of its samples is above 0: for CMYK samples, the process colorants the plane puts ink on. */
  readonly nonzero: ReadonlyArray<boolean>;
}

/** Compresses an image plane whose samples are pushed in pieces. */
export interface ImagePlaneEncoder {
  /** Compresses the next samples, from the top row down and interleaved by pixel, in pieces of any length: how they are divided does not change the plane. Samples past the last row throw ValidationError without a reason, a value that is not a Uint8Array or Uint8ClampedArray InvalidArgumentError with reason `invalid-stream-data`, and a call after `finish` InvalidArgumentError without a reason. */
  readonly push: (samples: Uint8Array | Uint8ClampedArray) => void;
  /** Ends the plane. Missing samples throw ValidationError without a reason. */
  readonly finish: () => ImagePlane;
}

const planes = new WeakSet<object>();

/** Whether a value is an image plane that `createImagePlaneEncoder` made. A copy of one is not, since its fields could disagree with the samples its run holds. */
export const isImagePlane = (value: unknown): value is ImagePlane => typeof value === 'object' && value !== null && planes.has(value);

/**
 * Starts an image plane of `width` × `height` × `components` samples, so that an image can be compressed without all of its samples in one array. Invalid dimensions or components throw ValidationError without a reason, before the options are read.
 * The options make the plane's run as `createFlateRunEncoder` makes one, at level 6 and with its digest unless they say otherwise, and an invalid level or an `md5` that is not a boolean throws InvalidArgumentError without a reason. A caller that reads the run's `md5()`, such as the Illustrator writer, needs the digest.
 */
export const createImagePlaneEncoder = (layout: ImagePlaneLayout, options?: FlateRunOptions): ImagePlaneEncoder => {
  const { width, height, components } = layout;
  const expected = width * height * components;
  if (!Number.isSafeInteger(width) || width <= 0 || !Number.isSafeInteger(height) || height <= 0 || !Number.isSafeInteger(expected)) {
    throw new ValidationError('image dimensions must be positive integers');
  }
  const count: unknown = components;
  if (count !== 1 && count !== 3 && count !== 4) {
    throw new ValidationError('an image plane has 1, 3 or 4 components');
  }
  const encoder = createFlateRunEncoder(options);
  const nonzero = Array.from({ length: components }, () => false);
  let pushed = 0;
  let finished = false;
  const refuseFinished = (): void => {
    if (finished) {
      throw new InvalidArgumentError('the image plane is finished');
    }
  };
  // Component `index % components` of the plane, read until every component has a sample above 0.
  const note = (bytes: Uint8Array): void => {
    let unseen = nonzero.filter(seen => !seen).length;
    for (let index = 0; unseen > 0 && index < bytes.length; index++) {
      const component = (pushed + index) % components;
      if ((bytes[index] ?? 0) > 0 && nonzero[component] === false) {
        nonzero[component] = true;
        unseen--;
      }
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
      note(bytes);
      pushed += bytes.length;
    },
    finish: (): ImagePlane => {
      refuseFinished();
      if (pushed !== expected) {
        throw new ValidationError('image samples end before the last row');
      }
      finished = true;
      const plane: ImagePlane = Object.freeze({ kind: 'ImagePlane', width, height, components, run: encoder.finish(), nonzero: Object.freeze(nonzero) });
      planes.add(plane);
      return plane;
    },
  };
};

/**
 * An image of compressed planes, to attach with `document.image({ source, colorSpace })`, with no sample compressed again.
 * The soft mask is a plane of one component with its own dimensions (ISO 32000-1:2008, 11.6.5.3, Table 145). A soft mask with other components, or a value that is not an ImagePlane, throws ValidationError without a reason.
 */
export const prepareImagePlanes = ({ color, softMask }: { readonly color: ImagePlane; readonly softMask?: ImagePlane | undefined }): PreparedImage => {
  if (!isImagePlane(color) || (softMask !== undefined && !isImagePlane(softMask))) {
    throw new ValidationError('an image plane was not created by createImagePlaneEncoder');
  }
  if (softMask !== undefined && softMask.components !== 1) {
    throw new ValidationError('a soft mask has one component');
  }
  return createPreparedImage({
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
