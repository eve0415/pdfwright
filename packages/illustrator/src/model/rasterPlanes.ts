import type { RasterSamples } from './illustratorDocument.ts';
import type { DeflateOptions, FlateRun, ImagePlane, PreparedImage } from '@pdfwright/core';

import {
  contiguousStreamBytes,
  createFlateRunEncoder,
  createImagePlaneEncoder,
  inflateChunks,
  inflateZlib,
  isImagePlane,
  joinFlateRuns,
  md5,
  prepareImagePlanes,
  ValidationError,
} from '@pdfwright/core';

import { isUint8Array } from '../isUint8Array.ts';
import { createImageRegistry } from '../page/imageRegistry.ts';

import { invertedSamples } from './invertedSamples.ts';

/** The pixel size and components of the plane some samples fill. */
export interface PlaneLayout {
  readonly width: number;
  readonly height: number;
  readonly components: 1 | 4;
}

const zlibBytes = (plane: ImagePlane): Uint8Array => contiguousStreamBytes(joinFlateRuns([plane.run]));

/** The samples in one array, decompressed when they are a plane. */
export const sampleBytes = (samples: RasterSamples): Uint8Array =>
  isUint8Array(samples) ? samples : inflateZlib(zlibBytes(samples), { maxOutputBytes: samples.run.byteLength }).data;

/** The MD5 digest of the samples, the same whichever way they are held. */
export const sampleDigest = (samples: RasterSamples): Uint8Array => (isUint8Array(samples) ? md5(samples) : samples.run.md5());

/** Whether samples of 255 less each ink amount put ink anywhere: whether a sample is below 255. A plane all of whose samples are 0 is solid without being read; any other is inflated until its first sample below 255. */
export const complementHasInk = (samples: RasterSamples): boolean => {
  if (isUint8Array(samples)) {
    return samples.some(sample => sample < 255);
  }
  if (samples.nonzero[0] === false) {
    return true;
  }
  for (const chunk of inflateChunks(zlibBytes(samples), { maxOutputBytes: samples.run.byteLength, copyInput: false })) {
    if (chunk.some(sample => sample < 255)) {
      return true;
    }
  }
  return false;
};

/** Throws ValidationError with reason `illustrator-model` unless the samples fill the layout: an array of as many samples, or a plane `createImagePlaneEncoder` or `imagePlaneFromFlate` made with its width, height and components. The plane or array is framed by the layout, so another size would make a declared byte count disagree with the bytes written. */
export const checkPlaneLayout = (samples: RasterSamples, { width, height, components }: PlaneLayout): void => {
  const fits = isUint8Array(samples)
    ? samples.length === width * height * components
    : isImagePlane(samples) && samples.width === width && samples.height === height && samples.components === components;
  if (!fits) {
    throw new ValidationError('raster samples do not match the raster dimensions', 'illustrator-model');
  }
};

const invertedRun = (plane: ImagePlane, options: DeflateOptions): FlateRun => {
  const encoder = createFlateRunEncoder(options);
  for (const chunk of inflateChunks(zlibBytes(plane), { maxOutputBytes: plane.run.byteLength, copyInput: false })) {
    encoder.push(invertedSamples(chunk));
  }
  return encoder.finish();
};

/**
 * The compressed planes of one write, so that samples several rasters share, such as a soft edge that is also the ink of a white plate and its primer, are compressed once and written as one image.
 * Samples are told apart by identity: equal samples in two arrays are compressed twice.
 */
export interface RasterPlaneStore {
  /** Full-tint samples of a one-component plane, one array for each size. */
  readonly fullTint: (width: number, height: number) => Uint8Array;
  /** The samples as a compressed plane. Samples that do not fill the layout, as `checkPlaneLayout` judges them, throw ValidationError with reason `illustrator-model`. */
  readonly plane: (samples: RasterSamples, layout: PlaneLayout) => ImagePlane;
  /** A run of 255 less each sample of a plane. */
  readonly inverted: (plane: ImagePlane) => FlateRun;
  /** The image the page draws for a colour plane and an alpha plane, the colour samples decoded as `prepareImagePlanes` decodes them. */
  readonly image: (color: ImagePlane, softMask: ImagePlane, colorDecode: 'default' | 'inverted') => PreparedImage;
}

/** Makes a store whose planes and inverted runs are compressed at the level the options give, 6 by default; a plane given as an `ImagePlane` keeps its own run. */
export const createRasterPlaneStore = (options: DeflateOptions = {}): RasterPlaneStore => {
  const planes = new WeakMap<Uint8Array, ImagePlane>();
  const inversions = new WeakMap<ImagePlane, FlateRun>();
  // One plane can be the complement colour of one raster and the alpha or ink colour of another, whose images differ in their decode.
  const images = {
    default: new WeakMap<ImagePlane, WeakMap<ImagePlane, PreparedImage>>(),
    inverted: new WeakMap<ImagePlane, WeakMap<ImagePlane, PreparedImage>>(),
  };
  const { fullTint } = createImageRegistry();
  return {
    fullTint,
    plane: (samples, layout): ImagePlane => {
      checkPlaneLayout(samples, layout);
      if (!isUint8Array(samples)) {
        return samples;
      }
      const earlier = planes.get(samples);
      // One array can hold planes of other dimensions with as many samples, whose images differ.
      if (earlier?.width === layout.width && earlier.height === layout.height && earlier.components === layout.components) {
        return earlier;
      }
      const encoder = createImagePlaneEncoder(layout, options);
      encoder.push(samples);
      const plane = encoder.finish();
      planes.set(samples, plane);
      return plane;
    },
    inverted: (plane): FlateRun => {
      const run = inversions.get(plane) ?? invertedRun(plane, options);
      inversions.set(plane, run);
      return run;
    },
    image: (color, softMask, colorDecode): PreparedImage => {
      const decoded = images[colorDecode];
      const masked = decoded.get(color) ?? new WeakMap<ImagePlane, PreparedImage>();
      decoded.set(color, masked);
      const image = masked.get(softMask) ?? prepareImagePlanes({ color, softMask, colorDecode });
      masked.set(softMask, image);
      return image;
    },
  };
};
