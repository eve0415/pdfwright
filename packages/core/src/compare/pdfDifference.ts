import type { BoxName } from '../document/loadedPage.ts';

/** Where in a value a difference lies: dictionary keys as latin1 names, array indices as numbers. In a `PdfDifference` it is a getter that spells the path as a new array at each read, so that many differences far along one chain, such as the items of a long outline, do not each hold a long path. */
export type ValuePath = ReadonlyArray<string | number>;

/** A short description of one side of a difference. Text longer than 120 characters is cut to its first 117, followed by `...`, so two values that differ further on have the same text. */
export interface ValueSummary {
  readonly kind: string;
  readonly text: string;
}

/** One side of a compared page box under ISO 32000-1:2008, 7.7.3.3, Table 30. */
export interface BoxValue {
  readonly value: ReadonlyArray<number>;
  /** Whether the page, or an ancestor the box is inherited from, sets it rather than a default applying. */
  readonly explicit: boolean;
}

/** The page, catalog, or form that owns compared page-piece data under ISO 32000-1:2008, 14.5. */
export type PieceOwner =
  | { readonly kind: 'page'; readonly page: number }
  | { readonly kind: 'catalog' }
  | { readonly kind: 'form'; readonly page: number; readonly path: ValuePath };

/** Identity of a font: its subtype, base font, encoding and a digest of its embedded program. The encoding is a name, or a digest of the BaseEncoding and Differences of an encoding dictionary, other entries of which do not count, or of the decoded bytes of an embedded CMap. */
export interface FontIdentity {
  readonly subtype: string;
  readonly baseFont: string;
  readonly encoding: string;
  readonly program: string;
}

/** A typed difference in page count, boxes, content, resources, fonts, page-piece data, attributes, or readability; `compareDocuments` reports these rather than throwing for each mismatch under ISO 32000-1:2008, 7.7 and 14.5. */
export type PdfDifference =
  | { readonly kind: 'page-count'; readonly a: number; readonly b: number }
  | { readonly kind: 'page-box'; readonly page: number; readonly box: BoxName; readonly a: BoxValue; readonly b: BoxValue }
  /** A page's Rotate or UserUnit that differs, as the value each page is shown with, whether it sets one or a default applies. */
  | { readonly kind: 'page-setting'; readonly page: number; readonly entry: 'Rotate' | 'UserUnit'; readonly a: number; readonly b: number }
  | {
      readonly kind: 'page-content';
      readonly page: number;
      readonly operationsA: number;
      readonly operationsB: number;
      readonly commonPrefix: number;
      readonly commonSuffix: number;
    }
  | { readonly kind: 'page-resources'; readonly page: number; readonly path: ValuePath; readonly a: ValueSummary; readonly b: ValueSummary }
  | {
      readonly kind: 'font-set';
      readonly page: number | 'document';
      readonly added: ReadonlyArray<FontIdentity>;
      readonly removed: ReadonlyArray<FontIdentity>;
    }
  /** Page-piece data that differs: `value` by the values it leads to, `stream-bytes` by the stored bytes of a stream in it, and `source-bytes` by the bytes a PieceInfo written directly in its owner is spelled with, which hold the object numbers it refers to. */
  | {
      readonly kind: 'piece-info';
      readonly owner: PieceOwner;
      readonly path: ValuePath;
      readonly aspect: 'value' | 'stream-bytes' | 'source-bytes';
      readonly a: ValueSummary;
      readonly b: ValueSummary;
    }
  | {
      readonly kind: 'last-modified';
      readonly owner: PieceOwner;
      readonly path: ValuePath;
      readonly a: Uint8Array | undefined;
      readonly b: Uint8Array | undefined;
    }
  | { readonly kind: 'page-attribute'; readonly page: number; readonly path: ValuePath; readonly a: ValueSummary; readonly b: ValueSummary }
  | { readonly kind: 'document-attribute'; readonly path: ValuePath; readonly a: ValueSummary; readonly b: ValueSummary }
  | { readonly kind: 'ambiguous-duplicate-key'; readonly where: ValuePath; readonly key: Uint8Array; readonly document: 'a' | 'b' }
  | { readonly kind: 'undecodable'; readonly where: ValuePath; readonly document: 'a' | 'b'; readonly reason: string };

/** One area selected for `compareDocuments`: pages, boxes, content, resources, fonts, page-piece data, dates, or attributes. */
export type DifferenceArea = 'pages' | 'boxes' | 'content' | 'resources' | 'fonts' | 'pieceInfo' | 'lastModified' | 'pageAttributes' | 'documentAttributes';

/** Selects comparison areas with `include`; all areas are compared by default and object numbers are ignored under ISO 32000-1:2008, 7.3.10, except in the source bytes of a direct PieceInfo. */
export interface CompareOptions {
  /** The areas to compare; all by default, and none for an empty array. A value that is not an array of area names throws InvalidArgumentError with reason `compare-options`. A page's Resources that cannot be parsed is reported as `undecodable` only when `resources`, `fonts`, `pieceInfo` or `lastModified`, the areas that use it, is included, and the resources of that page are then not compared, while its fonts are compared as if it had none. */
  readonly include?: ReadonlyArray<DifferenceArea>;
  /** The most differences to collect, 65,536 by default, past which the comparison throws ResourceLimitError with reason `max-differences`. A value other than a positive safe integer throws InvalidArgumentError with reason `compare-options`. */
  readonly maxDifferences?: number;
}

/** Whether two documents compare equal, alongside typed differences; the result reports differences without making comparison itself an exception. */
export interface DocumentComparison {
  readonly equal: boolean;
  readonly differences: ReadonlyArray<PdfDifference>;
}
