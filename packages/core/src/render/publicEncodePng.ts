import type { RenderedPage } from './renderPage.ts';

import { isUint8ClampedArray } from '../bytes/isUint8Array.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { shownValue } from '../error/shownValue.ts';

import { encodePng as encodeSamples } from './encodePng.ts';
import { RenderMemory } from './renderMemory.ts';

/** Options for encodePng. */
export interface EncodePngOptions {
  /** The zlib compression level, an integer from 0 (stored blocks) to 9, by default 1. */
  readonly level?: number;
  /** The most pixels the image may hold, by default 2,097,152; past it ResourceLimitError `max-render-pixels` is thrown. */
  readonly maxPixels?: number;
  /** The most working bytes the encoder may hold, by default 33,554,432 (32 MiB); past it ResourceLimitError `max-render-bytes` is thrown. */
  readonly maxRenderBytes?: number;
}

const LEVELS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] as const;

const refused = (name: string, value: unknown, expected: string): InvalidArgumentError =>
  new InvalidArgumentError(`encodePng: ${name} ${shownValue(value)} is not ${expected}`);

const count = (name: string, value: unknown): number | undefined => {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw refused(name, value, 'a non-negative safe integer');
  }
  return value;
};

/**
 * Encodes a rendered page as a PNG image (PNG Third Edition) of 8-bit sRGB samples, with an sRGB chunk: truecolour (colour type 2) when every alpha sample is 255, else truecolour with alpha (colour type 6), filtered row by row and compressed at `level`.
 * Its working buffers are reserved against `maxRenderBytes` before they are allocated and the image's area checked against `maxPixels`.
 * Throws InvalidArgumentError for a page whose width or height is not a positive integer or whose `rgba` is not width × height × 4 bytes, and for an option outside its domain, naming it; ResourceLimitError `max-render-pixels` or `max-render-bytes` past a limit. The same page and options give the same bytes in every runtime.
 */
export const encodePng = (page: Pick<RenderedPage, 'width' | 'height' | 'rgba'>, options: EncodePngOptions = {}): Uint8Array<ArrayBuffer> => {
  const given: unknown = page;
  if (typeof given !== 'object' || given === null) {
    throw refused('page', given, 'an object');
  }
  const { width, height, rgba } = page;
  if (typeof width !== 'number' || !Number.isSafeInteger(width) || width <= 0) {
    throw refused('width', width, 'a positive integer');
  }
  if (typeof height !== 'number' || !Number.isSafeInteger(height) || height <= 0) {
    throw refused('height', height, 'a positive integer');
  }
  const samples: unknown = rgba;
  if (!isUint8ClampedArray(samples) || samples.length !== width * height * 4) {
    throw refused('rgba', samples, `a Uint8ClampedArray of ${String(width * height * 4)} bytes`);
  }
  const optionsGiven: unknown = options;
  if (typeof optionsGiven !== 'object' || optionsGiven === null) {
    throw refused('options', optionsGiven, 'an object');
  }
  const level = LEVELS.find(candidate => candidate === (options.level === undefined ? 1 : options.level));
  if (level === undefined) {
    throw refused('level', options.level, 'an integer from 0 to 9');
  }
  const maxPixels = count('maxPixels', options.maxPixels);
  const maxRenderBytes = count('maxRenderBytes', options.maxRenderBytes);
  const memory = new RenderMemory({ maxPixels, maxRenderBytes });
  return encodeSamples(width, height, samples, { opaque: true, level, memory });
};
