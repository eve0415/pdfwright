import type { NativeCompatibility } from '../native/nativeCompatibility.ts';
import type { RasterSamples } from './illustratorDocument.ts';
import type { ImagePlane, PreparedImage } from '@pdfwright/core';
import type { DeflateOptions, FlateRun } from '@pdfwright/core/codec';

import { contiguousStreamBytes, createImagePlaneEncoder, isImagePlane, prepareImagePlanes, uniformImagePlane } from '@pdfwright/core';
import { allocateBytes, createFlateRunEncoder, inflateChunks, joinFlateRuns, md5, isUint8Array } from '@pdfwright/core/codec';

import { IllustratorValidationError } from '../error/illustratorValidationError.ts';

import { invertedSamples } from './invertedSamples.ts';

/** The pixel size and components of the plane some samples fill. */
export interface PlaneLayout {
  readonly width: number;
  readonly height: number;
  readonly components: 1 | 4;
}

const zlibBytes = (plane: ImagePlane): Uint8Array => contiguousStreamBytes(joinFlateRuns([plane.run]));

// The size of the chunks inflateChunks yields.
const PIECE_BYTES = 65_536;

/** The samples in order in pieces of at most 64 KiB: views of an array, or arrays a plane is decompressed into as they are read, so that no array holds the whole plane. */
export const samplePieces = function* (samples: RasterSamples): Generator<Uint8Array> {
  if (!isUint8Array(samples)) {
    yield* inflateChunks(zlibBytes(samples), { maxOutputBytes: samples.run.byteLength, copyInput: false });
    return;
  }
  for (let offset = 0; offset < samples.length; offset += PIECE_BYTES) {
    yield samples.subarray(offset, offset + PIECE_BYTES);
  }
};

/** 255 less each of the samples, in pieces as `samplePieces` gives them, each a new array. */
export const invertedPieces = function* (samples: RasterSamples): Generator<Uint8Array> {
  for (const piece of samplePieces(samples)) {
    yield invertedSamples(piece);
  }
};

/** The MD5 digest a raster's identifiers are made from, and whether it is the digest of a checksum rather than of the samples. */
export interface SampleIdentity {
  readonly digest: Uint8Array;
  readonly checksum: boolean;
}

/**
 * The identity of a run's samples: its MD5 digest, or, for a run made without one, the MD5 digest of its Adler-32 checksum as 4 bytes and its byte length as 8 bytes, each most significant byte first (RFC 1950, 2.2 and 8.2), so that the samples are not inflated again to digest them.
 * One changed sample always changes the checksum, but compensating changes can keep it, such as +1 and −1 at two samples 65,521 bytes apart.
 */
export const runIdentity = (run: FlateRun): SampleIdentity => {
  if (run.digest === 'md5') {
    return { digest: run.md5(), checksum: false };
  }
  const bytes = new Uint8Array(12);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, run.adler32);
  view.setBigUint64(4, BigInt(run.byteLength));
  return { digest: md5(bytes), checksum: true };
};

/** The identity of the samples, the same whichever way they are held when a plane has its digest. */
export const sampleIdentity = (samples: RasterSamples): SampleIdentity =>
  isUint8Array(samples) ? { digest: md5(samples), checksum: false } : runIdentity(samples.run);

/** Whether samples of 255 less each ink amount put ink anywhere: whether a sample is below 255. A plane all of whose samples are 0 is solid without being read; any other is inflated in full once to check the stream, since `inflateChunks` checks the whole stream before it yields, and then again up to its first sample below 255. */
export const complementHasInk = (samples: RasterSamples): boolean => {
  if (isUint8Array(samples)) {
    return samples.some(sample => sample < 255);
  }
  if (samples.nonzero[0] === false) {
    return true;
  }
  for (const piece of samplePieces(samples)) {
    if (piece.some(sample => sample < 255)) {
      return true;
    }
  }
  return false;
};

/** Whether a value is samples that fill the layout: an array of as many samples, or a plane `createImagePlaneEncoder`, `uniformImagePlane` or `imagePlaneFromFlate` made with its width, height and components. */
export const fillsLayout = (samples: unknown, { width, height, components }: PlaneLayout): boolean => {
  if (isUint8Array(samples)) {
    return samples.length === width * height * components;
  }
  // A copy of a plane is no ImagePlane, so a plane's size is the size of the samples its run holds.
  return isImagePlane(samples) && samples.width === width && samples.height === height && samples.components === components;
};

/** Throws IllustratorValidationError with reason `illustrator-model` unless the samples fill the layout, as `fillsLayout` judges it. The plane or array is framed by the layout, so another size would make a declared byte count disagree with the bytes written. */
export const checkPlaneLayout = (samples: RasterSamples, layout: PlaneLayout): void => {
  if (!fillsLayout(samples, layout)) {
    throw new IllustratorValidationError('raster samples do not match the raster dimensions', 'illustrator-model');
  }
};

// The digest of an inverted run is never read, and it would be all the work that grows with the size of a plane of one repeated pixel.
const invertedRun = (plane: ImagePlane, options: DeflateOptions): FlateRun => {
  if (plane.pixel !== undefined) {
    const complement = plane.pixel.map(sample => 255 - sample);
    return uniformImagePlane(plane, complement, { ...options, md5: false }).run;
  }
  const encoder = createFlateRunEncoder(options);
  for (const piece of invertedPieces(plane)) {
    encoder.push(piece);
  }
  return encoder.finish();
};

/**
 * The compressed planes of one write, so that samples several rasters share, such as a soft edge that is also the ink of a white plate and a gloss plate, are compressed once and written as one image.
 * Samples are told apart by identity: equal samples in two arrays are compressed twice.
 */
export interface RasterPlaneStore {
  /** The full-tint samples of a one-component plane, made once for each size: an array in the default form, whose page and native copy take the bytes, and in the form of compatibility 17, which writes both copies from compressed planes, a plane that repeats one short compressed stretch. */
  readonly fullTint: (width: number, height: number, compatibility: NativeCompatibility) => RasterSamples;
  /** The samples as a compressed plane. Samples that do not fill the layout, as `checkPlaneLayout` judges them, throw IllustratorValidationError with reason `illustrator-model`. */
  readonly plane: (samples: RasterSamples, layout: PlaneLayout) => ImagePlane;
  /** A run of 255 less each sample of a plane, made for a plane of one repeated pixel without reading its samples. */
  readonly inverted: (plane: ImagePlane) => FlateRun;
  /** The image the page draws for a colour plane and an alpha plane, the colour samples decoded as `prepareImagePlanes` decodes them. */
  readonly image: (color: ImagePlane, softMask: ImagePlane | undefined, colorDecode: 'default' | 'inverted') => PreparedImage;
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
  const unmasked = { default: new WeakMap<ImagePlane, PreparedImage>(), inverted: new WeakMap<ImagePlane, PreparedImage>() };
  const fullTintArrays = new Map<string, Uint8Array>();
  const fullTints = new Map<string, ImagePlane>();
  return {
    fullTint: (width, height, compatibility): RasterSamples => {
      const key = `${String(width)} ${String(height)}`;
      if (compatibility === 'pdf') {
        const tint = fullTintArrays.get(key) ?? allocateBytes(width * height, 'full-tint spot raster samples').fill(255);
        fullTintArrays.set(key, tint);
        return tint;
      }
      const plane = fullTints.get(key) ?? uniformImagePlane({ width, height, components: 1 }, [255], options);
      fullTints.set(key, plane);
      return plane;
    },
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
      // ISO 32000-1:2008, 8.9.5.2, Table 89, SMask is optional.
      if (softMask === undefined) {
        const image = unmasked[colorDecode].get(color) ?? prepareImagePlanes({ color, colorDecode });
        unmasked[colorDecode].set(color, image);
        return image;
      }
      const decoded = images[colorDecode];
      const masked = decoded.get(color) ?? new WeakMap<ImagePlane, PreparedImage>();
      decoded.set(color, masked);
      const image = masked.get(softMask) ?? prepareImagePlanes({ color, softMask, colorDecode });
      masked.set(softMask, image);
      return image;
    },
  };
};
