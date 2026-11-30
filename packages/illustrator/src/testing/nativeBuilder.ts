import type { PdfDate } from '@pdfwright/core';

import { writeNative } from '../native/writeNative.ts';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const EMPTY_BODY = '0 Xw\rLB\r';

/**
 * Native data for a 100 × 70 pt artboard whose layers, named `Layer 1` onward, each hold the given lines between the layer's `0 Xw` and `LB`, joined with CR.
 * The document around the layers is this package's output, so a test can write a layer body as files saved by Illustrator 28 to 31 write it, with placeholder values.
 */
export const savedNative = (bodies: ReadonlyArray<ReadonlyArray<string>>, lastModified: PdfDate): Uint8Array => {
  const layers = bodies.map((_, index) => ({ name: `Layer ${String(index + 1)}`, items: [] }));
  const parts = decoder.decode(writeNative({ artboard: { width: 100, height: 70 }, layers, lastModified }).bytes).split(EMPTY_BODY);
  if (parts.length !== bodies.length + 1) {
    throw new Error('the written layers do not each end with 0 Xw and LB');
  }
  return encoder.encode(parts.reduce((text, part, index) => `${text}0 Xw\r${(bodies[index - 1] ?? []).map(line => `${line}\r`).join('')}LB\r${part}`));
};

/** A path object as those saves write it: no anchor count, the first point with `m`, a line to each further point, then the ending lines. */
export const savedPath = (points: ReadonlyArray<readonly [number, number]>, ending: ReadonlyArray<string>): Array<string> =>
  points.map(([x, y], index) => `${String(x)} ${String(y)} ${index === 0 ? 'm' : 'L'}`).concat(ending);

/** An art dictionary holding one placeholder entry, as those saves write after many objects. */
export const artDictionary: ReadonlyArray<string> = ['%_/ArtDictionary :', '%_(placeholder) /String (Name) ,', '%_;', '%_'];
