import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';

/**
 * One cross-reference entry: a free object, an object at a file offset, or an object inside an object stream.
 * For `file`, `location` is the byte offset; for `compressed`, it is the object stream's number and `generation` is the index within that stream.
 */
export interface XrefEntry {
  readonly objectNumber: number;
  readonly type: 'free' | 'file' | 'compressed';
  readonly location: number;
  readonly generation: number;
}

export interface XrefSection {
  readonly kind: 'classic' | 'stream';
  /** Offset of the keyword xref, or of the cross-reference stream's object header. */
  readonly offset: number;
  readonly entries: ReadonlyArray<XrefEntry>;
  readonly trailer: PdfDictionaryEntries;
  /** Byte span of the trailer dictionary, or of the cross-reference stream's dictionary. */
  readonly trailerStart: number;
  readonly trailerEnd: number;
}

/** The highest object number pdfwright reads: the largest reference number its object model accepts. */
export const MAX_OBJECT_NUMBER = 2_147_483_647;

/** The highest generation, or index within an object stream, that an index slot holds. */
export const MAX_GENERATION = 4_294_967_295;
