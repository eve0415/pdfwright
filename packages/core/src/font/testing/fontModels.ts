import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { CMapProvider } from '../cmap/cmapProvider.ts';
import type { FontGlyph, FontModel, FontString, FontWarning } from '../fontModel.ts';

import { pdfReference } from '../../object/pdfObject.ts';
import { inOperation } from '../../testing/inOperation.ts';
import { latin1Bytes, streamBody } from '../../testing/pdfBuilder.ts';
import { FontCache as FontCacheOutsideOperation } from '../fontCache.ts';

import { fontDocument } from './fontDocument.ts';

/** A FontCache whose reads run inside an operation, as they do when a page's fonts are loaded. */
export class FontCache extends FontCacheOutsideOperation {
  override font(...args: Parameters<FontCacheOutsideOperation['font']>): ReturnType<FontCacheOutsideOperation['font']> {
    return inOperation(() => super.font(...args));
  }
}

/** Object 10 is the font; the other objects are what it refers to. */
export const fontOf = (font: string, objects: ReadonlyArray<TestObject> = [], provider?: CMapProvider): FontModel =>
  new FontCache(fontDocument([{ number: 10, body: font }, ...objects]), provider, 'least-recently-used').font(pdfReference(10, 0), '10.0');

/** A string shown with no glyph limit and a codespace check count of its own. */
export const shownBy = (font: FontModel, string: Uint8Array): FontString => inOperation(() => font.glyphs(string, Number.POSITIVE_INFINITY, { checks: 0 }));

/** A model's warnings, read in an operation, which charges each CMap problem the read walks. */
export const warningsOf = (font: FontModel): ReadonlyArray<FontWarning> => inOperation(() => font.warnings);

export const glyphsOf = (font: FontModel, string: Uint8Array | string): ReadonlyArray<FontGlyph> => {
  const result = shownBy(font, typeof string === 'string' ? latin1Bytes(string) : string);
  if (result.kind !== 'glyphs') {
    throw new Error(`the string does not split: ${result.kind}`);
  }
  return result.glyphs;
};

export const pick = <K extends keyof FontGlyph>(glyphs: ReadonlyArray<FontGlyph>, field: K): Array<FontGlyph[K]> => glyphs.map(glyph => glyph[field]);

export const providerOf = (files: Readonly<Record<string, string>>): CMapProvider => ({
  cmap: name => (name in files ? latin1Bytes(files[name] ?? '') : undefined),
});

export const HELVETICA_WIDTHS: string =
  '/FirstChar 32/LastChar 65/Widths[278 278 355 556 556 889 667 191 333 333 389 584 278 333 278 278 556 556 556 556 556 556 556 556 556 556 278 278 584 584 584 556 1015 667]';
export const descriptorObject = (flags: number, extra = ''): TestObject => ({
  number: 11,
  body: `<</Type/FontDescriptor/FontName/Test/Flags ${String(flags)}/MissingWidth 250${extra}>>`,
});

export const type0Font = (encoding: string, cidFont: string): string =>
  `<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding ${encoding}/DescendantFonts[<<${cidFont}>>]>>`;
export const CID_FONT_TYPE2: string =
  '/Type/Font/Subtype/CIDFontType2/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 900/W[65[500 600]100 200 700]';

export const type3Font = (extra: string): string =>
  `<</Type/Font/Subtype/Type3/FontBBox[0 0 750 750]/FontMatrix[0.002 0 0 -0.002 0 0]/CharProcs<</a 12 0 R/g0 12 0 R/blank 13 0 R>>/Encoding<</Differences[97/a/b/blank]>>/FirstChar 97/LastChar 99/Widths[500 250 100]${extra}>>`;
export const PROCEDURES: ReadonlyArray<TestObject> = [
  { number: 12, body: streamBody('', '500 0 0 750 750 0 d1 0 0 750 750 re f') },
  { number: 13, body: streamBody('', '100 0 d0 0 0 m') },
];

export const warningCodes = (font: FontModel): Array<string> => warningsOf(font).map(warning => warning.code);

export const SIMPLE_WIDTHS: string = `${HELVETICA_WIDTHS}/FontDescriptor 11 0 R`;
export const JAPAN1: string = '/Type/Font/Subtype/CIDFontType0/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Japan1)/Supplement 6>>';
export const CODESPACE_2: string = '1 begincodespacerange <0000> <FFFF> endcodespacerange';

/** A FontFile2 stream holding `program`, written as ASCIIHexDecode data. */
export const fontFile2 = (program: Uint8Array): TestObject => ({
  number: 13,
  body: streamBody('/Filter/ASCIIHexDecode', `${[...program].map(byte => byte.toString(16).padStart(2, '0')).join('')}>`),
});
