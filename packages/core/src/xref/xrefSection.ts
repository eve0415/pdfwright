import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { XrefEntries } from './objectIndex.ts';

export interface XrefSection {
  readonly kind: 'classic' | 'stream';
  /** Offset of the keyword xref, or of the cross-reference stream's object header. */
  readonly offset: number;
  /** The section's entries in the order it lists them. */
  readonly entries: XrefEntries;
  readonly trailer: PdfDictionaryEntries;
  /** Byte span of the trailer dictionary, or of the cross-reference stream's dictionary. */
  readonly trailerStart: number;
  readonly trailerEnd: number;
}

/** The highest object number pdfwright reads: the largest reference number its object model accepts. */
export const MAX_OBJECT_NUMBER = 2_147_483_647;

/** The highest generation or index within an object stream an index slot holds. */
export const MAX_GENERATION = 4_294_967_295;
