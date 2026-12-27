import type { CMapProvider } from './cmap/cmapProvider.ts';
import type { FontModel } from './fontModel.ts';

import { describe, expect, it } from 'vitest';

import { pdfReference } from '../object/pdfObject.ts';
import { inOperation } from '../testing/inOperation.ts';
import { latin1Bytes, streamBody } from '../testing/pdfBuilder.ts';

import { fontDocument } from './testing/fontDocument.ts';
import { FontCache, glyphsOf, shownBy } from './testing/fontModels.ts';

describe('font values that are not dictionaries', () => {
  it('reads a font value that is not a dictionary as an unreadable font', () => {
    const font = new FontCache(fontDocument([]), undefined, 'least-recently-used').font({ kind: 'integer', value: 3 }, 'direct:1.0:4631');
    expect([font.subtype, shownBy(font, latin1Bytes('A')).kind, ...font.warnings.map(warning => warning.code)]).toStrictEqual([
      'other',
      'undecodable',
      'font-unreadable',
    ]);
  });
});

// A Type 0 font under a predefined CMap of the Adobe-Japan1 collection with a ToUnicode CMap, object 11, that maps its code <5C71> to A; the provider supplies both the Encoding CMap and the collection's UCS2 map and records each name it is asked for.
const loadedForOutlines = (diagnostics: 'all' | 'glyph-outlines'): { readonly asked: ReadonlyArray<string>; readonly font: FontModel } => {
  const asked: Array<string> = [];
  const files: Readonly<Record<string, string>> = {
    'UniJIS-UTF16-H':
      '/CIDSystemInfo 3 dict dup begin /Registry (Adobe) def /Ordering (Japan1) def /Supplement 6 def end def 1 begincodespacerange <0000> <FFFF> endcodespacerange 1 begincidchar <5c71> 2030 endcidchar',
    'Adobe-Japan1-UCS2': '1 begincodespacerange <0000> <FFFF> endcodespacerange 1 beginbfchar <07ee> <5c71> endbfchar',
  };
  const provider: CMapProvider = {
    cmap: name => {
      asked.push(name);
      return name in files ? latin1Bytes(files[name] ?? '') : undefined;
    },
  };
  const toUnicode = '1 begincodespacerange <0000> <FFFF> endcodespacerange 1 beginbfchar <5c71> <0041> endbfchar';
  const font = `<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/UniJIS-UTF16-H/ToUnicode 11 0 R/DescendantFonts[<</Type/Font/Subtype/CIDFontType0/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Japan1)/Supplement 6>>>>]>>`;
  const model = new FontCache(
    fontDocument([
      { number: 10, body: font },
      { number: 11, body: streamBody('', toUnicode) },
    ]),
    provider,
    'whole-call',
    diagnostics,
  ).font(pdfReference(10, 0), '10.0');
  return { asked, font: model };
};

describe('fonts loaded for glyph outlines alone', () => {
  it('reads neither the ToUnicode CMap nor the UCS2 map of the collection, and splits codes as a load that reads them', () => {
    const read = loadedForOutlines('all');
    const skipped = loadedForOutlines('glyph-outlines');
    const [readGlyph] = glyphsOf(read.font, Uint8Array.of(0x5c, 0x71));
    const [skippedGlyph] = glyphsOf(skipped.font, Uint8Array.of(0x5c, 0x71));
    expect([
      read.asked,
      read.font.toUnicode,
      readGlyph === undefined ? undefined : inOperation(() => read.font.toUnicodeText(readGlyph)),
      readGlyph?.cid,
    ]).toStrictEqual([['UniJIS-UTF16-H', 'Adobe-Japan1-UCS2'], 'present', 'A', 2030]);
    expect([
      skipped.asked,
      skipped.font.toUnicode,
      skippedGlyph === undefined ? undefined : inOperation(() => skipped.font.toUnicodeText(skippedGlyph)),
      skippedGlyph?.cid,
    ]).toStrictEqual([['UniJIS-UTF16-H'], 'absent', undefined, 2030]);
  });
});
