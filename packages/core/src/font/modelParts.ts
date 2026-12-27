import type { Matrix } from '../number/matrix.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfReference } from '../object/pdfObject.ts';
import type { CMap } from './cmap/cmap.ts';
import type { FontModel, FontSubtype } from './fontModel.ts';

/** ISO 32000-1:2008, 9.2.4: glyph space units are 1/1000 of text space for every font type but Type 3, whose FontMatrix maps glyph space to text space. */
export const THOUSANDTH: Matrix = [0.001, 0, 0, 0.001, 0, 0];

/** What a load reads of a font before the parts its subtype decides. */
export interface Loaded {
  readonly key: string;
  readonly reference: PdfReference | undefined;
  readonly dictionary: PdfDictionaryEntries;
  readonly subtype: FontSubtype;
  readonly baseFont: Uint8Array | undefined;
  readonly toUnicode: CMap | undefined;
  readonly toUnicodeState: FontModel['toUnicode'];
}

/** The parts of a model its subtype decides, and the font descriptor its embedded tables keep. */
export interface ModelParts {
  readonly parts: Omit<
    FontModel,
    keyof Loaded | 'toUnicode' | 'toUnicodeText' | 'warnings' | 'identity' | 'identitySerial' | 'reads' | 'loadRevision' | 'written'
  >;
  readonly descriptor: PdfDictionaryEntries | undefined;
  /** The lengths of the codes the font's strings split into, as CMap `codeLengths` gives them, 0 when its Encoding CMap is not available. */
  readonly codeLengths: number;
}
