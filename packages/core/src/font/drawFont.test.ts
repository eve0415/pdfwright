import { describe, expect, it } from 'vitest';

import { pdfReference } from '../object/pdfObject.ts';
import { fontKey } from '../resourceGraph/fontKey.ts';
import { inOperation } from '../testing/inOperation.ts';
import { latin1Bytes } from '../testing/pdfBuilder.ts';

import { drawFont } from './drawFont.ts';
import { FontCache } from './fontCache.ts';
import { fontDocument } from './testing/fontDocument.ts';

const WIDTHS = '/FirstChar 65/LastChar 65/Widths[667]';

// The bytes the DrawFont of font 10, written as `body`, counts, read under key 10.0.
const counted = (body: string): number => {
  const document = fontDocument([{ number: 10, body }]);
  const model = inOperation(() => new FontCache(document, undefined, 'whole-call').font(pdfReference(10, 0), '10.0'));
  return drawFont(model).counted;
};

// A simple font with no program whose BaseFont is Helvetica, 9 bytes, and whose Subtype is Type1, 5 bytes, with `entries` besides.
const simple = (entries = ''): string => `<</Type/Font/Subtype/Type1/BaseFont/Helvetica${entries}${WIDTHS}>>`;

// A Type 0 font with no program whose descendant has `systemInfo` among its entries.
const type0 = (systemInfo: string): string =>
  `<</Type/Font/Subtype/Type0/BaseFont/Cid/Encoding/Identity-H/DescendantFonts[<</Type/Font/Subtype/CIDFontType0/BaseFont/Cid${systemInfo}/DW 1000>>]>>`;

describe('the bytes a DrawFont counts', () => {
  // 768 for the DrawFont, 4 for the key 10.0, 9 for Helvetica, and 384 and 5 for the Subtype name.
  it('counts 768 bytes, a byte for each character of its key and each byte of its BaseFont, and 384 bytes and its bytes for a Subtype name', () => {
    expect([
      counted(simple()),
      counted(`<</Type/Font/Subtype/Type1/BaseFont/HelveticaX${WIDTHS}>>`),
      counted(`<</Type/Font/Subtype/TrueType/BaseFont/Helvetica${WIDTHS}>>`),
      counted(`<</Type/Font/Subtype 11 0 R/BaseFont/Helvetica${WIDTHS}>>`),
    ]).toStrictEqual([1170, 1171, 1173, 1165]);
  });

  // ISO 32000-1:2008, Table 111 and 9.6.6.1, Table 114: an Encoding entry is a name or a dictionary of BaseEncoding and Differences.
  it('counts 384 bytes for the codes a Differences array names without a predefined BaseEncoding, and nothing else of an Encoding entry', () => {
    expect([
      counted(simple('/Encoding/WinAnsiEncoding')),
      counted(simple('/Encoding<</BaseEncoding/WinAnsiEncoding/Differences[65/A]>>')),
      counted(simple('/Encoding<</Differences[65/A]>>')),
      counted(simple('/Encoding<</Differences[65/A/B/C/D 97/a/b]>>')),
      // Codes outside 0 to 255 name no code.
      counted(simple('/Encoding<</Differences[300/A]>>')),
      counted(simple('/Encoding<</Differences[]>>')),
      counted(simple('/Encoding 11 0 R')),
    ]).toStrictEqual([1170, 1170, 1170 + 384, 1170 + 384, 1170, 1170, 1170]);
  });

  // 9.8.1, Table 122: of a direct descriptor the DrawFont keeps Flags, MissingWidth, FontFile, FontFile2 and FontFile3, and no other entry.
  it('counts 384 bytes for a direct descriptor and for each entry it keeps, and the bytes of a string', () => {
    expect([
      counted(simple('/FontDescriptor<</Type/FontDescriptor/FontName/X/Flags 32/MissingWidth 5>>')),
      counted(simple('/FontDescriptor<</Type/FontDescriptor/FontName/X/Flags(abc)/FontFile 12 0 R>>')),
      counted(simple('/FontDescriptor 12 0 R')),
    ]).toStrictEqual([1170 + 3 * 384, 1170 + 3 * 384 + 3, 1170 + 384]);
  });

  // 9.7.3, Table 116: the descendant's CIDSystemInfo, of which only Ordering is kept. 768, 4 for the key, 3 for Cid, and 384 and 5 for Type0, 1,164.
  it('counts 384 bytes for a direct CIDSystemInfo and for its Ordering, and the bytes of the Ordering string', () => {
    expect([
      counted(type0('')),
      counted(type0('/CIDSystemInfo<</Registry(Adobe)/Ordering(Japan1)/Supplement 0>>')),
      counted(type0('/CIDSystemInfo 12 0 R')),
    ]).toStrictEqual([1164, 1164 + 2 * 384 + 6, 1164 + 384]);
  });

  it("counts a byte for each character of a direct font's key", () => {
    const document = fontDocument([{ number: 10, body: simple() }]);
    const value = inOperation(() => document.objects.get(pdfReference(10, 0)));
    if (value.kind === 'stream') {
      throw new Error('object 10 is a stream');
    }
    // direct:3.0: and two hexadecimal digits for each of 500 bytes.
    const key = fontKey(value, '3.0', latin1Bytes('F'.repeat(500)));
    const model = inOperation(() => new FontCache(document, undefined, 'whole-call').font(value, key));
    expect([key.length, drawFont(model).counted]).toStrictEqual([1011, 1166 + 1011]);
  });

  it('counts a byte for each character of the key its outlines are kept under, when a later identity of its key gives it another', () => {
    const document = fontDocument([
      { number: 10, body: simple() },
      { number: 11, body: simple() },
    ]);
    const cache = new FontCache(document, undefined, 'least-recently-used');
    const first = inOperation(() => cache.font(pdfReference(10, 0), '10.0'));
    document.objects.set(
      pdfReference(10, 0),
      inOperation(() => document.objects.get(pdfReference(11, 0))),
    );
    const again = inOperation(() => cache.font(pdfReference(10, 0), '10.0'));
    // The outlines of identity serial 1 are kept under 10.0@1.
    expect([first.identitySerial, drawFont(first).counted, again.identitySerial, drawFont(again).counted]).toStrictEqual([0, 1170, 1, 1170 + 6]);
  });
});
