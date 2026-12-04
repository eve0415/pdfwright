import type { FontOutlines } from './fontTables.ts';

import { faceNames, fontFileLimits, readFontFaces } from './fontTables.ts';

/** Limits for `listFontFaces`, as `parseTrueTypeFont` applies them. */
export interface ListFontFacesOptions {
  /** Largest size accepted for the file after unwrapping, in bytes; 64 MiB by default. */
  readonly maxFontBytes?: number;
  /** Largest number of entries accepted in each table directory; 256 by default. */
  readonly maxFontTables?: number;
  /** Largest number of fonts accepted in a collection header, checked before its offset array is read; 256 by default. */
  readonly maxFontFaces?: number;
  /** Largest number of `name` records read across the faces' `name` tables, a table that several faces list at one offset and length counted once; 1,048,576 by default. */
  readonly maxFontNameRecords?: number;
}

/** One face of a font file: its index from 0, its `name` IDs 6 and 1 (undefined when the face has no readable one), and the outline format its sfnt version and tables declare. */
export interface FontFileFace {
  readonly index: number;
  readonly postScriptName: string | undefined;
  readonly familyName: string | undefined;
  readonly outlines: FontOutlines;
}

/**
 * Lists the faces of a font file: each font of a collection (`ttcf`) in header order, or the one font of an sfnt or WOFF 1.0 file as face 0.
 * Its work is bounded by the limits: at most maxFontFaces × maxFontTables directory records and maxFontNameRecords name records. It reads each face's table directory and `name` table, and a `name` table that several faces list at the same offset and length once; a WOFF 1.0 file has every table inflated, as `parseTrueTypeFont` inflates it. Faces with CFF or CFF2 outlines are listed, although `parseTrueTypeFont` refuses them.
 * A malformed container or `name` table throws ParseError with a `font-*` reason, two faces' `name` tables that overlap without coinciding throw it with reason `font-name-overlap`, a WOFF2 file throws UnsupportedFeatureError, and a file past `maxFontBytes`, `maxFontTables`, `maxFontFaces` or `maxFontNameRecords` throws ResourceLimitError.
 */
export const listFontFaces = (data: Uint8Array, options: ListFontFacesOptions = {}): ReadonlyArray<FontFileFace> => {
  const limits = fontFileLimits({ ...options, copyInput: false });
  const faces = readFontFaces(data, limits);
  const fontNames = faceNames(data, faces, limits);
  const names = fontNames;
  return Object.freeze(
    faces.map((face, index) =>
      Object.freeze({ index, postScriptName: names[index]?.postScriptName, familyName: names[index]?.familyName, outlines: face.outlines }),
    ),
  );
};
