import type { PdfFont } from '../../document/fontRecord.ts';
import type { PdfGroup } from '../../document/group.ts';
import type { LoadedDocument } from '../../document/loadDocument.ts';
import type { PdfDocument } from '../../document/pdfDocument.ts';
import type { TextBuilder } from '../../document/textObject.ts';
import type { PdfObject, PdfReference } from '../../object/pdfObject.ts';
import type { SyntheticCffOptions } from '../../testing/syntheticCff.ts';
import type { SyntheticFontOptions } from '../../testing/syntheticTrueType.ts';
import type { OpenTypeFont } from '../fontFile/parseOpenTypeFont.ts';

import * as fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';

import { internalsOf } from '../../document/documentInternals.ts';
import { fontHostOf } from '../../document/fontRecord.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { createDocument } from '../../document/pdfDocument.ts';
import { rect } from '../../document/rect.ts';
import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { ParseError } from '../../error/parseError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../../error/unsupportedFeatureError.ts';
import { ValidationError } from '../../error/validationError.ts';
import { inflateZlib } from '../../flate/inflate.ts';
import { listFonts } from '../../inspect/fonts/listFonts.ts';
import { extractText } from '../../inspect/text/extractText.ts';
import { pt } from '../../length/length.ts';
import { pdfName, pdfReference } from '../../object/pdfObject.ts';
import { heldContiguousBytes } from '../../object/streamBytes.ts';
import { serializeObject } from '../../serialize/serializeObject.ts';
import { buildPdf } from '../../testing/pdfBuilder.ts';
import { dictNumber, syntheticCff, syntheticCffTable } from '../../testing/syntheticCff.ts';
import { syntheticCollection } from '../../testing/syntheticCollection.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { hasUnitsPerEmScale } from '../cff/cffFontMatrix.ts';
import { wholePlan } from '../cff/cffSubroutines.ts';
import { cffSubset } from '../cff/cffSubset.ts';
import { checkCffTable, objectAt } from '../cff/cffTable.ts';
import { walkGlyph } from '../cff/charstring.ts';
import { openTypeInternalsOf } from '../fontFile/openTypeInternals.ts';
import { parseOpenTypeFont } from '../fontFile/parseOpenTypeFont.ts';
import { findTable } from '../trueType/sfnt.ts';

import { embedFont } from './embedFont.ts';
import { nextTag } from './fontNames.ts';

// 2048 units to the em, so widths in glyph space are fractions. Glyph 3 is a composite of glyphs 1 and 2; U+0020 and U+00A0 share glyph 4; U+845B has a variant (glyph 6) with VS17; U+20BB7 is astral.
const OPTIONS: SyntheticFontOptions = {
  name: 'EmbedTest-Regular',
  unitsPerEm: 2048,
  glyphs: [
    { advance: 1024, box: [100, 0, 900, 1400] },
    { advance: 1229, box: [20, 0, 1200, 1434] },
    { advance: 1024, box: [100, 0, 950, 1434] },
    { advance: 1229, box: [20, 0, 1200, 1700], components: [{ glyph: 1 }, { glyph: 2, offset: [10, 20] }] },
    { advance: 512 },
    { advance: 2048, box: [50, -200, 2000, 1800] },
    { advance: 2048, box: [60, -200, 1990, 1790] },
    { advance: 1300, box: [90, 0, 1200, 1400] },
    { advance: 2000, box: [40, -100, 1950, 1700] },
    { advance: 777, box: [10, 0, 700, 500] },
  ],
  characters: [
    [0x41, 1],
    [0x42, 2],
    [0xc4, 3],
    [0x20, 4],
    [0xa0, 4],
    [0x84_5b, 5],
    [0x48, 7],
    [0x2_0b_b7, 8],
  ],
  variations: [{ selector: 0xe_01_00, defaults: [], glyphs: [[0x84_5b, 6]] }],
  ascender: 1802,
  descender: -446,
  os2: { capHeight: 1434, weightClass: 700 },
  extraTables: [
    ['cvt ', [0, 1, 0, 2]],
    ['fpgm', [0xb0, 0x00]],
    ['prep', [0xb0, 0x01]],
  ],
};

const fontOf = (options: Partial<SyntheticFontOptions> = {}): OpenTypeFont => parseOpenTypeFont(syntheticTrueType({ ...OPTIONS, ...options }));

const FONT = fontOf();

const ascii = (bytes: Uint8Array): string => new TextDecoder('latin1').decode(bytes);

const written = (object: PdfObject): string =>
  ascii(serializeObject(object.kind === 'stream' ? { ...object, data: new Uint8Array() } : object, { fractionDigits: 5 }));

const streamData = (object: PdfObject): Uint8Array => {
  if (object.kind !== 'stream') {
    throw new Error('the object is not a stream');
  }
  return inflateZlib(heldContiguousBytes(object.data)).data;
};

const entry = (object: PdfObject, key: string): PdfObject | undefined => (object.kind === 'dictionary' ? object.entries.get(pdfName(key).bytes) : undefined);

const referenceIn = (object: PdfObject, key: string): PdfReference => {
  const value = entry(object, key);
  if (value?.kind !== 'reference') {
    throw new Error(`${key} is not a reference`);
  }
  return value;
};

// The font the resources of the only page, object 3, give a name.
const fontReference = (document: LoadedDocument, name = 'F1'): PdfReference => {
  const pageObject = document.get(pdfReference(3, 0));
  const resources = entry(pageObject, 'Resources');
  const fonts = resources === undefined ? undefined : entry(resources, 'Font');
  const font = fonts === undefined ? undefined : entry(fonts, name);
  if (font?.kind !== 'reference') {
    throw new Error(`the page names no font ${name}`);
  }
  return font;
};

const drawn = (text: string, font: OpenTypeFont = FONT): LoadedDocument => {
  const document = createDocument();
  const handle = embedFont(document, font);
  document.addPage({ mediaBox: rect(pt(0), pt(0), pt(400), pt(300)) }).draw(content => {
    content.text(writer => {
      writer.font(handle, 12);
      writer.matrix(1, 0, 0, 1, 72, 200);
      writer.show(text);
    });
  });
  return loadDocument(document.save().toBytes());
};

// The saved bytes of a created page that shows AB in the font.
const savedWith = (font: OpenTypeFont): Uint8Array => {
  const document = createDocument();
  const handle = embedFont(document, font);
  document.addPage({ mediaBox: rect(pt(0), pt(0), pt(400), pt(300)) }).draw(content => {
    content.text(writer => {
      writer.font(handle, 12);
      writer.show('AB');
    });
  });
  return document.save().toBytes();
};

const objectsOf = (document: LoadedDocument): Array<PdfObject> => {
  const type0 = document.get(fontReference(document));
  const descendants = entry(type0, 'DescendantFonts');
  const cidFontReference = descendants?.kind === 'array' ? descendants.items[0] : undefined;
  if (cidFontReference?.kind !== 'reference') {
    throw new Error('the font has no descendant');
  }
  const cidFont = document.get(cidFontReference);
  const descriptor = document.get(referenceIn(cidFont, 'FontDescriptor'));
  return [
    type0,
    cidFont,
    descriptor,
    document.get(referenceIn(descriptor, 'FontFile2')),
    document.get(referenceIn(type0, 'ToUnicode')),
    document.get(referenceIn(cidFont, 'CIDToGIDMap')),
  ];
};

const baseFont = (document: LoadedDocument): string => {
  const name = entry(document.get(fontReference(document)), 'BaseFont');
  return name?.kind === 'name' ? ascii(name.bytes) : '';
};

const u16s = (bytes: Uint8Array): Array<number> =>
  Array.from({ length: bytes.length / 2 }, (_, index) => (bytes[2 * index] ?? 0) * 256 + (bytes[2 * index + 1] ?? 0));

// The descriptor of a font showing A, as written, and its Flags and ItalicAngle.
const descriptorOf = (options: Partial<SyntheticFontOptions>): string => written(objectsOf(drawn('A', fontOf(options)))[2] ?? { kind: 'null' });

const flagsOf = (options: Partial<SyntheticFontOptions>): string =>
  written(objectsOf(drawn('A', fontOf(options)))[2] ?? { kind: 'null' }).replace(/^.*\/Flags (\d+).*\/ItalicAngle (\S+?)\/.*$/su, '$1 $2');

// A one-page file whose page already names a font F1.
const sourcePdf = (header = '%PDF-1.7'): Uint8Array =>
  buildPdf(
    [
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Resources<</Font<</F1 4 0 R>>>>>>' },
          { number: 4, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
        ],
        trailer: '/Root 1 0 R',
      },
    ],
    { header },
  ).bytes;

// The save warnings and catalog Version after showing text with an embedded font in a file with this header.
const savedVersion = (header: string) => {
  const document = loadDocument(sourcePdf(header));
  const handle = embedFont(document, FONT);
  document.page(0).appendContent(content => {
    content.text(writer => {
      writer.font(handle, 10);
      writer.matrix(1, 0, 0, 1, 10, 10);
      writer.show('A');
    });
  });
  const result = document.save();
  const version = loadDocument(result.toBytes()).catalog().get(pdfName('Version').bytes);
  return { warnings: result.warnings.map(warning => warning.code), version: version?.kind === 'name' ? ascii(version.bytes) : undefined };
};

// Two pages; page 0's Contents is neither a stream nor an array, which appending finds after the content has placed its resources.
const twoPages = (): Uint8Array =>
  buildPdf([
    {
      xref: 'classic',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2>>' },
        // Page 0's Contents is neither a stream nor an array, which appending finds after the content has placed its resources.
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Resources<<>>/Contents 7>>' },
        { number: 4, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Resources<<>>>>' },
      ],
      trailer: '/Root 1 0 R',
    },
  ]).bytes;

const appendText = (document: LoadedDocument, font: PdfFont, text: string): void => {
  document.page(0).appendContent(content => {
    content.text(writer => {
      writer.font(font, 10);
      writer.matrix(1, 0, 0, 1, 10, 10);
      writer.show(text);
    });
  });
};

// The Type 0 font object of the font the only page names F2, as the document holds it, read without starting an operation, so that reading it builds nothing.
const storedType0 = (document: LoadedDocument): PdfObject => {
  const parts = internalsOf(document);
  const page = parts?.objects.changes.get(3);
  const resources = page === undefined || 'deleted' in page ? undefined : entry(page.value, 'Resources');
  const fonts = resources === undefined ? undefined : entry(resources, 'Font');
  const font = fonts === undefined ? undefined : entry(fonts, 'F2');
  const stored = font?.kind === 'reference' ? parts?.objects.changes.get(font.objectNumber) : undefined;
  if (stored === undefined || 'deleted' in stored) {
    throw new Error('the page names no font F2');
  }
  return stored.value;
};

describe('embedFont', () => {
  it('writes the Type 0 font, CIDFont, descriptor, program, ToUnicode CMap and CIDToGIDMap as objects 5 to 10 after the page and its content', () => {
    const document = drawn('ABA');
    const tag = baseFont(document).slice(0, 6);
    expect(baseFont(document)).toMatch(/^[A-Z]{6}\+EmbedTest-Regular$/u);
    expect(fontReference(document)).toStrictEqual(pdfReference(5, 0));
    const [type0, cidFont, descriptor, program, toUnicode, map] = objectsOf(document).map(object => object);
    expect(type0 && written(type0)).toBe(
      `<</Type/Font/Subtype/Type0/BaseFont/${tag}+EmbedTest-Regular/Encoding/Identity-H/DescendantFonts[6 0 R]/ToUnicode 9 0 R>>`,
    );
    // A is 1229 / 2048 em, 600.09766 in glyph space; B is 500. Each width occurs once, so DW takes the smaller.
    expect(cidFont && written(cidFont)).toBe(
      `<</Type/Font/Subtype/CIDFontType2/BaseFont/${tag}+EmbedTest-Regular/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/FontDescriptor 7 0 R/DW 500/W[1 [600.09766]]/CIDToGIDMap 10 0 R>>`,
    );
    // The bounding box spans every glyph: xMin 10, yMin −200, xMax 2000, yMax 1800. CapHeight is OS/2 sCapHeight (1434), and StemV is round(50 + (700 / 65)²).
    expect(descriptor && written(descriptor)).toBe(
      `<</Type/FontDescriptor/FontName/${tag}+EmbedTest-Regular/Flags 4/FontBBox[4.88281 -97.65625 976.5625 878.90625]/ItalicAngle 0/Ascent 879.88281/Descent -217.77344/CapHeight 700.19531/StemV 166/FontFile2 8 0 R>>`,
    );
    const programData = streamData(program ?? { kind: 'null' });
    expect(program && written(program)).toBe(`<</Length1 ${String(programData.length)}/Filter/FlateDecode/Length 0>>\nstream\n\nendstream`);
    expect(findTable(programData, 'cmap')).toBeUndefined();
    expect(ascii(streamData(toUnicode ?? { kind: 'null' }))).toContain('1 beginbfrange\n<0001> <0002> <0041>\nendbfrange');
    expect(u16s(streamData(map ?? { kind: 'null' }))).toStrictEqual([0, 1, 2]);
  });

  it('gives each distinct character its own CID, also where characters share a glyph or a variation selector picks one', () => {
    const document = drawn('\u{845B}\u{E0100} \u{A0}\u{845B}A \u{20BB7}');
    const [, , , , toUnicode, map] = objectsOf(document);
    // CIDs in first-use order: 葛+VS17, space, no-break space, 葛, A, U+20BB7.
    expect(u16s(streamData(map ?? { kind: 'null' }))).toStrictEqual([0, 6, 4, 4, 5, 1, 8]);
    const cmap = ascii(streamData(toUnicode ?? { kind: 'null' }));
    expect(cmap.slice(cmap.indexOf('endcodespacerange') + 18, cmap.indexOf('endcmap'))).toBe(
      ['6 beginbfchar', '<0001> <845BDB40DD00>', '<0002> <0020>', '<0003> <00A0>', '<0004> <845B>', '<0005> <0041>', '<0006> <D842DFB7>', 'endbfchar', ''].join(
        '\n',
      ),
    );
    expect(extractText(document, 0).glyphs.map(glyph => [glyph.cid, glyph.gid, glyph.text])).toStrictEqual([
      [1, 6, '\u{845B}\u{E0100}'],
      [2, 4, ' '],
      [3, 4, '\u{A0}'],
      [4, 5, '\u{845B}'],
      [5, 1, 'A'],
      [2, 4, ' '],
      [6, 8, '\u{20BB7}'],
    ]);
  });

  it('subsets the program to the glyphs shown and the components they place, keeping glyph IDs and the hinting tables', () => {
    const [, , , program] = objectsOf(drawn('\u{C4}'));
    const data = streamData(program ?? { kind: 'null' });
    const loca = findTable(data, 'loca') ?? new Uint8Array();
    // Short offsets, halved: glyphs 0 to 3 hold data, glyphs 4 to 9 are empty.
    const offsets = u16s(loca).map(offset => 2 * offset);
    const lengths = offsets.slice(1).map((offset, index) => offset - (offsets[index] ?? 0));
    expect(lengths.map(length => length > 0)).toStrictEqual([true, true, true, true, false, false, false, false, false, false]);
    expect(['cvt ', 'fpgm', 'prep', 'post', 'name'].map(tag => findTable(data, tag)?.length)).toStrictEqual([4, 2, 2, undefined, undefined]);
  });

  it('sets the FixedPitch and Italic flags and the italic angle from post, and Symbolic always', () => {
    expect(flagsOf({})).toBe('4 0');
    expect(flagsOf({ post: { fixedPitch: true } })).toBe('5 0');
    expect(flagsOf({ post: { italicAngle: -12.5 } })).toBe('68 -12.5');
    expect(flagsOf({ omit: ['post'] })).toBe('4 0');
  });

  it('takes CapHeight from OS/2, else the top of the glyph of H, else the ascent, and StemV 80 without OS/2', () => {
    // Version 1 has no sCapHeight: H is glyph 7, whose yMax is 1400.
    expect(descriptorOf({ os2: { version: 1, weightClass: 400 } })).toContain('/CapHeight 683.59375/StemV 88/');
    expect(descriptorOf({ os2: { version: 1 }, characters: OPTIONS.characters.filter(([codePoint]) => codePoint !== 0x48) })).toContain(
      '/Ascent 879.88281/Descent -217.77344/CapHeight 879.88281/',
    );
    expect(descriptorOf({ omit: ['OS/2'] })).toContain('/CapHeight 683.59375/StemV 80/');
    // An H whose entry is one byte short of a header gives no top, and the font is still embedded while nothing shows it.
    const shortH = OPTIONS.glyphs.map((glyph, index) => (index === 7 ? { advance: 1300, data: [0, 1, 0, 0, 0, 0, 0, 0, 0] } : glyph));
    expect(descriptorOf({ os2: { version: 1 }, glyphs: shortH })).toContain('/CapHeight 879.88281/');
  });

  it('cuts the BaseFont to printable ASCII, and falls back to the family name', () => {
    expect(baseFont(drawn('A', fontOf({ name: 'Pdfwright Test(1)', familyName: 'Family' })))).toMatch(/^[A-Z]{6}\+PdfwrightTest1$/u);
    expect(baseFont(drawn('A', fontOf({ name: '()[]', familyName: 'Fallback Family' })))).toMatch(/^[A-Z]{6}\+FallbackFamily$/u);
  });

  it('writes a face of a collection as it writes the same font read alone', () => {
    // A and B swap glyphs, so the alternate face shows other glyphs for the same text.
    const swapped = new Map([
      [0x41, 2],
      [0x42, 1],
    ]);
    const alternate = syntheticTrueType({
      ...OPTIONS,
      name: 'EmbedTest-Alternate',
      characters: OPTIONS.characters.map(([codePoint, glyph]) => [codePoint, swapped.get(codePoint) ?? glyph] as const),
    });
    const collection = syntheticCollection([syntheticTrueType(OPTIONS), alternate]);
    const [first, second] = [0, 'EmbedTest-Alternate'].map(face => savedWith(parseOpenTypeFont(collection, { face })));
    expect([first, second]).toStrictEqual([savedWith(FONT), savedWith(parseOpenTypeFont(alternate))]);
    expect(first).not.toStrictEqual(second);
  });

  describe('embedding rights', () => {
    // OS/2 fsType: 0x2 Restricted License, 0x4 Preview & Print, 0x8 Editable, 0x100 No subsetting, 0x200 Bitmap embedding only (version 2 and later).
    it.each([0x0, 0x4, 0x8, 0x2 | 0x8])('embeds a font with fsType %i by default', fsType => {
      expect(embedFont(createDocument(), fontOf({ os2: { fsType } }))).toStrictEqual({ kind: 'PdfFont' });
    });

    it.each([0x2, 0x2_00, 0x4 | 0x2_00])('refuses a font with fsType %i by default and embeds it when the rights are granted', fsType => {
      const font = fontOf({ os2: { fsType } });
      expect(() => embedFont(createDocument(), font)).toThrow(ValidationError);
      expect(() => embedFont(createDocument(), font)).toThrow(expect.objectContaining({ reason: 'font-embedding-restricted' }));
      expect(embedFont(createDocument(), font, { embeddingRights: 'granted' })).toStrictEqual({ kind: 'PdfFont' });
    });

    it('reads bit 9 only from a version 2 or later OS/2 table, and embeds a font without OS/2', () => {
      expect(embedFont(createDocument(), fontOf({ os2: { version: 1, fsType: 0x2_00 } }))).toStrictEqual({ kind: 'PdfFont' });
      expect(embedFont(createDocument(), fontOf({ omit: ['OS/2'] }))).toStrictEqual({ kind: 'PdfFont' });
    });

    it('embeds a font whose fsType forbids subsetting whole, without cmap and without a subset tag', () => {
      const document = drawn('A', fontOf({ os2: { fsType: 0x1_00 } }));
      expect(baseFont(document)).toBe('EmbedTest-Regular');
      const data = streamData(objectsOf(document)[3] ?? { kind: 'null' });
      expect(['cmap', 'post', 'name', 'vmtx'].map(tag => findTable(data, tag) !== undefined)).toStrictEqual([false, true, true, true]);
      expect(listFonts(document).fonts[0]?.subset).toStrictEqual({ state: 'not-subset' });
    });

    it('refuses embeddingRights other than the two values', () => {
      // @ts-expect-error A caller without type checking can pass any value.
      expect(() => embedFont(createDocument(), FONT, { embeddingRights: 'yes' })).toThrow(InvalidArgumentError);
    });
  });

  describe('handles', () => {
    it('returns the same handle for the same font in one document, and another in another document', () => {
      const document = createDocument();
      expect(embedFont(document, FONT)).toBe(embedFont(document, FONT));
      expect(embedFont(document, FONT)).not.toBe(embedFont(createDocument(), FONT));
      expect(embedFont(document, FONT)).not.toBe(embedFont(document, fontOf()));
    });

    it('refuses a document or a font this library did not make', () => {
      expect(() => embedFont({ ...createDocument() }, FONT)).toThrow(InvalidArgumentError);
      expect(() => embedFont(createDocument(), { ...FONT })).toThrow(InvalidArgumentError);
    });

    it('refuses to show text with a font embedded in another document', () => {
      const other = embedFont(createDocument(), FONT);
      const page = createDocument().addPage({ mediaBox: rect(pt(0), pt(0), pt(100), pt(100)) });
      expect(() => {
        page.draw(content => {
          content.text(writer => {
            writer.font(other, 12);
            writer.matrix(1, 0, 0, 1, 0, 0);
            writer.show('A');
          });
        });
      }).toThrow(ValidationError);
    });
  });

  describe('characters', () => {
    it('encodes distinct characters with one retained CID map and one staging map per call', () => {
      const document = createDocument();
      let maps = 0;
      class CountedMap<K, V> extends Map<K, V> {
        constructor(entries?: Iterable<readonly [K, V]> | null) {
          super(entries);
          maps++;
        }
      }
      vi.stubGlobal('Map', CountedMap);
      const encoded = (() => {
        try {
          const handle = embedFont(document, FONT);
          const record = fontHostOf(document)?.records.get(handle);
          return ['ABÄ H葛', 'B葛\u{E0100}葛A\u{A0}'].map(text => {
            const prepared = record?.prepareText(text, true, 'throw');
            prepared?.commit();
            return prepared?.codes;
          });
        } finally {
          vi.unstubAllGlobals();
        }
      })();
      expect(encoded).toStrictEqual([Uint8Array.of(0, 1, 0, 2, 0, 3, 0, 4, 0, 5, 0, 6), Uint8Array.of(0, 2, 0, 7, 0, 6, 0, 1, 0, 8)]);
      expect(maps).toBe(3);
    });

    it('refuses a character the font does not map before recording any of the string', () => {
      const document = createDocument();
      const handle = embedFont(document, FONT);
      const page = document.addPage({ mediaBox: rect(pt(0), pt(0), pt(100), pt(100)) });
      expect(() => {
        page.draw(content => {
          content.text(writer => {
            writer.font(handle, 12);
            writer.matrix(1, 0, 0, 1, 0, 0);
            writer.show('BZ');
          });
        });
      }).toThrow(ValidationError);
      expect(() => {
        page.draw(content => {
          content.text(writer => {
            writer.font(handle, 12);
            writer.matrix(1, 0, 0, 1, 0, 0);
            writer.show('\u{D800}');
          });
        });
      }).toThrow(ValidationError);
      page.draw(content => {
        content.text(writer => {
          writer.font(handle, 12);
          writer.matrix(1, 0, 0, 1, 0, 0);
          writer.show('A');
        });
      });
      const [, , , , , map] = objectsOf(loadDocument(document.save().toBytes()));
      expect(u16s(streamData(map ?? { kind: 'null' }))).toStrictEqual([0, 1]);
    });

    it('holds 65,535 distinct characters and refuses a string that would add the 65,536th, recording nothing of it', () => {
      // 255 base characters, each alone and with each of 256 variation selectors, are 65,535 distinct characters.
      const bases = Array.from({ length: 256 }, (_, index) => 0x4e_00 + index);
      const selectors = [...Array.from({ length: 16 }, (_, index) => 0xfe_00 + index), ...Array.from({ length: 240 }, (_, index) => 0xe_01_00 + index)];
      const font = parseOpenTypeFont(
        syntheticTrueType({
          name: 'Many',
          glyphs: [{ advance: 500 }, { advance: 1000, box: [0, 0, 900, 900] }],
          characters: bases.map(base => [base, 1] as const),
        }),
      );
      const unitsOf = (base: number): string => String.fromCodePoint(base) + selectors.map(selector => String.fromCodePoint(base, selector)).join('');
      const document = createDocument();
      const handle = embedFont(document, font);
      const page = document.addPage({ mediaBox: rect(pt(0), pt(0), pt(100), pt(100)) });
      page.draw(content => {
        content.text(writer => {
          writer.font(handle, 1);
          writer.matrix(1, 0, 0, 1, 0, 0);
          writer.show(
            bases
              .slice(0, 255)
              .map(base => unitsOf(base))
              .join(''),
          );
        });
      });
      const last = String.fromCodePoint(bases[255] ?? 0);
      expect(() => {
        page.draw(content => {
          content.text(writer => {
            writer.font(handle, 1);
            writer.matrix(1, 0, 0, 1, 0, 0);
            writer.show(`\u{4E00}${last}`);
          });
        });
      }).toThrow(ResourceLimitError);
      expect(() => {
        page.draw(content => {
          content.text(writer => {
            writer.font(handle, 1);
            writer.matrix(1, 0, 0, 1, 0, 0);
            writer.show(last);
          });
        });
      }).toThrow(expect.objectContaining({ reason: 'font-character-codes' }));
      const [, , , , , map] = objectsOf(loadDocument(document.save().toBytes()));
      expect(streamData(map ?? { kind: 'null' })).toHaveLength(2 * 65_536);
    });
  });

  describe('text access', () => {
    // ISO 32000-1:2008, Annex C, Table C.1: a string holds at most 32,767 bytes, 16,383 two-byte codes.
    it.each([
      [16_383, [16_383]],
      [16_384, [16_383, 1]],
      [32_767, [16_383, 16_383, 1]],
    ])('shows %i codes in strings of at most 16,383 codes', (count, strings) => {
      const document = drawn('A'.repeat(count));
      const content = ascii(streamData(document.get(pdfReference(4, 0))));
      expect([...content.matchAll(/<([0-9A-F]*)> Tj/gu)].map(match => (match[1] ?? '').length / 4)).toStrictEqual(strings);
      expect(content.startsWith('q\nBT\n/F1 12 Tf\n1 0 0 1 72 200 Tm\n<0001')).toBe(true);
    });
  });

  describe('created documents', () => {
    it('numbers fonts after groups in the order they were embedded, leaving out fonts no content draws', () => {
      const document = createDocument();
      const first = embedFont(document, FONT);
      embedFont(document, fontOf({ name: 'Unused' }));
      const third = embedFont(document, fontOf({ name: 'Third' }));
      const group = document.group({ bbox: rect(pt(0), pt(0), pt(100), pt(100)) }, content => {
        content.text(writer => {
          writer.font(third, 10);
          writer.matrix(1, 0, 0, 1, 0, 0);
          writer.show('B');
        });
      });
      document.addPage({ mediaBox: rect(pt(0), pt(0), pt(200), pt(200)) }).draw(content => {
        content.text(writer => {
          writer.font(third, 10);
          writer.matrix(1, 0, 0, 1, 0, 0);
          writer.show('A');
        });
        content.group(group, [1, 0, 0, 1, 0, 0]);
        content.text(writer => {
          writer.font(first, 10);
          writer.matrix(1, 0, 0, 1, 0, 0);
          writer.show('A');
        });
      });
      const loaded = loadDocument(document.save().toBytes());
      // Catalog, pages, page, content, group (5); the first font embedded is written first.
      expect([fontReference(loaded, 'F2'), fontReference(loaded, 'F1')]).toStrictEqual([pdfReference(6, 0), pdfReference(12, 0)]);
      expect(listFonts(loaded).fonts.map(font => ascii(font.name ?? new Uint8Array()).slice(7))).toStrictEqual(['EmbedTest-Regular', 'Third']);
      const [, , , , , map] = objectsOf(loaded);
      expect(u16s(streamData(map ?? { kind: 'null' }))).toStrictEqual([0, 2, 1]);
    });

    it('gives a font whose tag another font holds the next tag', () => {
      const document = createDocument();
      const fonts = [embedFont(document, FONT), embedFont(document, fontOf())];
      document.addPage({ mediaBox: rect(pt(0), pt(0), pt(200), pt(200)) }).draw(content => {
        for (const font of fonts) {
          content.text(writer => {
            writer.font(font, 10);
            writer.matrix(1, 0, 0, 1, 0, 0);
            writer.show('A');
          });
        }
      });
      const loaded = loadDocument(document.save().toBytes());
      const tags = listFonts(loaded).fonts.map(font => (font.subset.state === 'subset' ? font.subset.tag : ''));
      expect(tags).toStrictEqual([tags[0], nextTag(tags[0] ?? '')]);
      expect(listFonts(loaded).fonts.flatMap(font => font.problems)).toStrictEqual([]);
    });

    it('writes the same bytes on every save', () => {
      const document = createDocument();
      const handle = embedFont(document, FONT);
      document.addPage({ mediaBox: rect(pt(0), pt(0), pt(200), pt(200)) }).draw(content => {
        content.text(writer => {
          writer.font(handle, 10);
          writer.matrix(1, 0, 0, 1, 0, 0);
          writer.show('AB\u{845B}');
        });
      });
      expect(document.save().toBytes()).toStrictEqual(document.save().toBytes());
    });
  });

  describe('loaded documents', () => {
    it('writes finished objects on the append that first shows the font, under a name the page does not use', () => {
      const document = loadDocument(sourcePdf());
      const handle = embedFont(document, FONT);
      document.page(0).appendContent(content => {
        content.text(writer => {
          writer.font(handle, 10);
          writer.matrix(1, 0, 0, 1, 10, 10);
          writer.show('AB');
        });
      });
      const reference = fontReference(document, 'F2');
      expect(written(document.get(reference))).toMatch(/^<<\/Type\/Font\/Subtype\/Type0\/BaseFont\/[A-Z]{6}\+EmbedTest-Regular\/Encoding\/Identity-H/u);
      expect(extractText(document, 0).glyphs.map(glyph => glyph.text)).toStrictEqual(['A', 'B']);
    });

    it('builds the objects again when a later append or a group shows new characters, keeping earlier codes valid', () => {
      const document = loadDocument(sourcePdf());
      const handle = embedFont(document, FONT);
      document.page(0).appendContent(content => {
        content.text(writer => {
          writer.font(handle, 10);
          writer.matrix(1, 0, 0, 1, 10, 10);
          writer.show('B');
        });
      });
      const group = document.group({ bbox: rect(pt(0), pt(0), pt(100), pt(100)) }, content => {
        content.text(writer => {
          writer.font(handle, 10);
          writer.matrix(1, 0, 0, 1, 10, 50);
          writer.show('\u{845B}');
        });
      });
      document.page(0).appendContent(content => {
        content.text(writer => {
          writer.font(handle, 10);
          writer.matrix(1, 0, 0, 1, 10, 30);
          writer.show('AB');
        });
        content.group(group, [1, 0, 0, 1, 0, 0]);
      });
      const expected = ['B', 'A', 'B', '\u{845B}'];
      expect(extractText(document, 0).glyphs.map(glyph => glyph.text)).toStrictEqual(expected);
      expect(
        listFonts(document)
          .fonts.filter(font => font.subtype === 'Type0')
          .map(font => font.problems),
      ).toStrictEqual([[]]);
      for (const mode of ['incremental', 'full'] as const) {
        const saved = loadDocument(document.save({ mode }).toBytes());
        expect([mode, extractText(saved, 0).glyphs.map(glyph => glyph.text)]).toStrictEqual([mode, expected]);
      }
    });

    it('undoes the objects an append that fails reserved for the font, so a later append writes them again', () => {
      const bytes = twoPages();
      const document = loadDocument(bytes);
      const handle = embedFont(document, FONT);
      expect(() => {
        document.page(0).appendContent(content => {
          content.text(writer => {
            writer.font(handle, 10);
            writer.matrix(1, 0, 0, 1, 10, 10);
            writer.show('A');
          });
        });
      }).toThrow(ParseError);
      document.page(1).appendContent(content => {
        content.text(writer => {
          writer.font(handle, 10);
          writer.matrix(1, 0, 0, 1, 10, 10);
          writer.show('B');
        });
      });
      // The failed append recorded A, and that is undone with it: B takes CID 1.
      expect(extractText(document, 1).glyphs.map(glyph => [glyph.text, glyph.cid, glyph.gid])).toStrictEqual([['B', 1, 2]]);
      expect(extractText(loadDocument(document.save().toBytes()), 1).glyphs.map(glyph => [glyph.text, glyph.cid, glyph.gid])).toStrictEqual([['B', 1, 2]]);
    });

    it('keeps the characters of a group made during an append that fails, since the group outlives it', () => {
      const document = loadDocument(twoPages());
      const handle = embedFont(document, FONT);
      let group: PdfGroup | undefined;
      expect(() => {
        document.page(0).appendContent(content => {
          group = document.group({ bbox: rect(pt(0), pt(0), pt(100), pt(100)) }, inner => {
            inner.text(writer => {
              writer.font(handle, 10);
              writer.matrix(1, 0, 0, 1, 10, 10);
              writer.show('A');
            });
          });
          content.group(group, [1, 0, 0, 1, 0, 0]);
        });
      }).toThrow(ParseError);
      document.page(1).appendContent(content => {
        content.text(writer => {
          writer.font(handle, 10);
          writer.matrix(1, 0, 0, 1, 10, 10);
          writer.show('B');
        });
        if (group !== undefined) {
          content.group(group, [1, 0, 0, 1, 0, 20]);
        }
      });
      expect(extractText(loadDocument(document.save().toBytes()), 1).glyphs.map(glyph => [glyph.text, glyph.cid])).toStrictEqual([
        ['B', 2],
        ['A', 1],
      ]);
    });

    // The glyphs from 2 on, where B maps to glyph 2.
    it.each<{ readonly malformed: string; readonly reason: string; readonly glyphs: SyntheticFontOptions['glyphs'] }>([
      { malformed: 'a composite that places itself', reason: 'font-invalid', glyphs: [{ advance: 700, components: [{ glyph: 2 }] }] },
      { malformed: 'a glyph shorter than its header', reason: 'font-truncated', glyphs: [{ advance: 700, data: [0, 1, 0, 0, 0, 0, 0, 0, 0] }] },
      {
        malformed: 'a component shorter than its header',
        reason: 'font-truncated',
        glyphs: [
          { advance: 700, components: [{ glyph: 3 }] },
          { advance: 700, data: [0, 1, 0, 0, 0, 0, 0, 0, 0] },
        ],
      },
    ])('refuses an append that shows $malformed with $reason and keeps the handle usable', ({ reason, glyphs }) => {
      const font = fontOf({
        glyphs: [{ advance: 500 }, { advance: 600, box: [0, 0, 500, 700] }, ...glyphs],
        characters: [
          [0x41, 1],
          [0x42, 2],
        ],
        variations: [],
      });
      const document = loadDocument(sourcePdf());
      const handle = embedFont(document, font);
      const append = (): void => {
        document.page(0).appendContent(content => {
          content.text(writer => {
            writer.font(handle, 10);
            writer.matrix(1, 0, 0, 1, 10, 10);
            writer.show('AB');
          });
        });
      };
      expect(append).toThrow(ParseError);
      expect(append).toThrow(expect.objectContaining({ reason }));
      document.page(0).appendContent(content => {
        content.text(writer => {
          writer.font(handle, 10);
          writer.matrix(1, 0, 0, 1, 10, 10);
          writer.show('A');
        });
      });
      const saved = loadDocument(document.save().toBytes());
      expect(extractText(saved, 0).glyphs.map(glyph => [glyph.text, glyph.cid, glyph.gid])).toStrictEqual([['A', 1, 1]]);
    });

    it('gives a font a tag apart from a font of the same name and glyph IDs that the file already holds with other outlines', () => {
      const created = createDocument();
      const first = embedFont(created, FONT);
      created.addPage({ mediaBox: rect(pt(0), pt(0), pt(200), pt(200)) }).draw(content => {
        content.text(writer => {
          writer.font(first, 10);
          writer.matrix(1, 0, 0, 1, 10, 10);
          writer.show('AB');
        });
      });
      const document = loadDocument(created.save().toBytes());
      // Another release of the font: the same PostScript name and glyph IDs, with another advance for A.
      const release = fontOf({ glyphs: OPTIONS.glyphs.map((glyph, index) => (index === 1 ? { ...glyph, advance: 1300 } : glyph)) });
      const second = embedFont(document, release);
      document.page(0).appendContent(content => {
        content.text(writer => {
          writer.font(second, 10);
          writer.matrix(1, 0, 0, 1, 10, 50);
          writer.show('AB');
        });
      });
      const fonts = listFonts(loadDocument(document.save().toBytes())).fonts;
      expect(fonts.map(font => font.problems)).toStrictEqual([[], []]);
      expect(new Set(fonts.map(font => (font.subset.state === 'subset' ? font.subset.tag : ''))).size).toBe(2);
    });

    it('steps over a tag one of many fonts of the file holds, under a document cap on held bytes that listing those fonts would pass', () => {
      const tag = baseFont(drawn('A')).slice(0, 6);
      const fonts = Array.from({ length: 400 }, (_, at) => 10 + at);
      const bytes = buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
            {
              number: 3,
              body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Resources<</Font<<${fonts.map(number => `/T${String(number)} ${String(number)} 0 R`).join('')}>>>>>>`,
            },
            ...fonts.map((number, at) => ({ number, body: `<</Type/Font/Subtype/Type1/BaseFont/${at === 399 ? tag : 'OTHERS'}+Test>>` })),
          ],
          trailer: '/Root 1 0 R',
        },
      ]).bytes;
      const document = loadDocument(bytes, { maxHeldBytes: 200_000, maxLoadHeldBytes: Number.POSITIVE_INFINITY });
      expect(() => listFonts(document, { shownOn: false })).toThrow(expect.objectContaining({ reason: 'max-held-bytes' }));
      const handle = embedFont(document, FONT);
      document.page(0).appendContent(content => {
        content.text(writer => {
          writer.font(handle, 10);
          writer.show('A');
        });
      });
      expect(baseFont(loadDocument(document.save().toBytes()))).toBe(`${nextTag(tag)}+EmbedTest-Regular`);
    });

    it('reuses the name an earlier append gave the font on the same page', () => {
      const document = loadDocument(sourcePdf());
      const handle = embedFont(document, FONT);
      for (const text of ['A', 'B']) {
        document.page(0).appendContent(content => {
          content.text(writer => {
            writer.font(handle, 10);
            writer.matrix(1, 0, 0, 1, 10, 10);
            writer.show(text);
          });
        });
      }
      const resources = entry(document.get(pdfReference(3, 0)), 'Resources');
      const fonts = resources === undefined ? undefined : entry(resources, 'Font');
      expect(fonts && written(fonts)).toMatch(/^<<\/F1 4 0 R\/F2 \d+ 0 R>>$/u);
    });

    it('gives a font a tag other than the tags the fonts already in the file hold', () => {
      // The tag this font takes for A and B in a file with no other fonts.
      const tag = baseFont(drawn('AB')).slice(0, 6);
      const source = buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
            { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Resources<</Font<</F1 4 0 R>>>>>>' },
            { number: 4, body: `<</Type/Font/Subtype/TrueType/BaseFont/${tag}+Other/FirstChar 65/LastChar 65/Widths[500]>>` },
          ],
          trailer: '/Root 1 0 R',
        },
      ]).bytes;
      const document = loadDocument(source);
      appendText(document, embedFont(document, FONT), 'AB');
      const tags = listFonts(document).fonts.map(font => (font.subset.state === 'subset' ? font.subset.tag : ''));
      expect(tags).toStrictEqual([tag, nextTag(tag)]);
    });

    it('builds the objects once, at the next read, however many appends show new characters before it', () => {
      const document = loadDocument(sourcePdf());
      const handle = embedFont(document, FONT);
      for (const character of ['A', 'B', '\u{C4}', 'H', '\u{845B}']) {
        appendText(document, handle, character);
      }
      // No append built the font: its Type 0 object is still the placeholder appending reserved.
      expect(storedType0(document).kind).toBe('null');
      expect(extractText(document, 0).glyphs.map(glyph => glyph.text)).toStrictEqual(['A', 'B', '\u{C4}', 'H', '\u{845B}']);
      const built = storedType0(document);
      expect(built.kind).toBe('dictionary');
      // Reads with no append between them, and an append that shows no new character, build nothing.
      listFonts(document);
      appendText(document, handle, 'BA');
      document.save();
      expect(storedType0(document)).toBe(built);
    });

    it('builds the objects once for each read that follows an append showing new characters', () => {
      const document = loadDocument(sourcePdf());
      const handle = embedFont(document, FONT);
      const builds = new Set<PdfObject>();
      for (const character of ['A', 'B', '\u{C4}', 'H', '\u{845B}']) {
        appendText(document, handle, character);
        document.get(pdfReference(1, 0));
        builds.add(storedType0(document));
      }
      expect([...builds].map(object => object.kind)).toStrictEqual(['dictionary', 'dictionary', 'dictionary', 'dictionary', 'dictionary']);
    });

    it('raises a version below 1.3 with a catalog Version of 1.4, the first that reads one, and leaves 1.3 as it is', () => {
      expect(savedVersion('%PDF-1.2')).toStrictEqual({ warnings: ['version-raised'], version: '1.4' });
      expect(savedVersion('%PDF-1.3')).toStrictEqual({ warnings: [], version: undefined });
    });
  });

  describe('properties', () => {
    it('shows any string of mapped characters so that extractText returns its text, glyph IDs and widths', async () => {
      const characters = ['A', 'B', '\u{C4}', ' ', '\u{A0}', '\u{845B}', '\u{845B}\u{E0100}', 'H', '\u{20BB7}'];
      await fc.assert(
        fc.property(fc.array(fc.constantFrom(...characters), { minLength: 1, maxLength: 40 }), units => {
          const text = units.join('');
          const glyphs = extractText(drawn(text), 0).glyphs;
          expect(glyphs.map(glyph => glyph.text).join('')).toBe(text);
          const expectedGlyphs = units.map(unit => (unit === '\u{845B}\u{E0100}' ? 6 : FONT.glyphId(unit.codePointAt(0) ?? 0)));
          expect(glyphs.map(glyph => glyph.gid)).toStrictEqual(expectedGlyphs);
          for (const [index, glyph] of glyphs.entries()) {
            expect(glyph.width).toBeCloseTo(FONT.advanceWidth(expectedGlyphs[index] ?? 0) / FONT.unitsPerEm, 5);
          }
        }),
      );
    });
  });
});

// A CID-keyed CFF font of 2,048 units to the em: .notdef and B in FD 1, which has an identity FontMatrix, applied after the Top DICT's 1 / 2,048, and two local subroutines, A, the space and 葛 in FD 0, with one; U+0020 and U+00A0 share glyph 3. Each Private DICT adds StdVW 88.
const CFF_OPTIONS: SyntheticCffOptions = {
  name: 'EmbedCff-Regular',
  unitsPerEm: 2048,
  glyphs: [
    { advance: 1024, box: [100, 0, 900, 1400], fd: 1 },
    { advance: 1229, box: [20, 0, 1200, 1434], cid: 40 },
    { advance: 1024, box: [100, 0, 950, 1434], cid: 41, fd: 1 },
    { advance: 512, cid: 3 },
    { advance: 2048, box: [50, -200, 2000, 1800], cid: 9000 },
  ],
  characters: [
    [0x41, 1],
    [0x42, 2],
    [0x20, 3],
    [0xa0, 3],
    [0x84_5b, 4],
  ],
  subroutineDepth: 2,
  keying: {
    kind: 'cid',
    fontDicts: [
      { localSubrs: [[5, 11]] },
      {
        fontMatrix: [1, 0, 0, 1, 0, 0],
        localSubrs: [
          [139, 139, 5, 11],
          [140, 139, 5, 11],
        ],
      },
    ],
  },
  extraDict: { private: [227, 11] },
  ascender: 1802,
  descender: -446,
  os2: { capHeight: 1434, weightClass: 700 },
};

const cffFontOf = (options: Partial<SyntheticCffOptions> = {}): OpenTypeFont => parseOpenTypeFont(syntheticCff({ ...CFF_OPTIONS, ...options }));

const CFF_FONT = cffFontOf();

// The Type 0 font, CIDFont, descriptor, FontFile3 and ToUnicode CMap of the font the page names F1.
const cffObjectsOf = (document: LoadedDocument, name = 'F1'): Array<PdfObject> => {
  const type0 = document.get(fontReference(document, name));
  const descendants = entry(type0, 'DescendantFonts');
  const cidFontReference = descendants?.kind === 'array' ? descendants.items[0] : undefined;
  if (cidFontReference?.kind !== 'reference') {
    throw new Error('the font has no descendant');
  }
  const cidFont = document.get(cidFontReference);
  const descriptor = document.get(referenceIn(cidFont, 'FontDescriptor'));
  return [type0, cidFont, descriptor, document.get(referenceIn(descriptor, 'FontFile3')), document.get(referenceIn(type0, 'ToUnicode'))];
};

// The charstring bytes of each glyph of a CFF program, in glyph order.
const charstringsOf = (program: Uint8Array, glyphCount: number): Array<Array<number>> => {
  const layout = checkCffTable(program, glyphCount);
  return Array.from({ length: glyphCount }, (_, glyph) => [...program.subarray(...objectAt(program, layout.charStrings, glyph))]);
};

const SOURCE_CFF = syntheticCffTable(CFF_OPTIONS).bytes;
const SOURCE_CHARSTRINGS = charstringsOf(SOURCE_CFF, CFF_OPTIONS.glyphs.length);

// The characters U+4E00 + from onward.
const kanji = (count: number, from = 0): string => String.fromCodePoint(...Array.from({ length: count }, (_, index) => 0x4e_00 + from + index));

// A charstring of `length` bytes, at least 10: a moveto, lines of three bytes, of which up to two take a fourth for a coordinate of 108, and endchar.
const charstringOf = (length: number): Array<number> => {
  const lines = Math.floor((length - 4) / 3);
  const longer = (length - 4) % 3;
  return [139, 139, 21, ...Array.from({ length: lines }, (_, line) => (line < longer ? [247, 0, 139, 5] : [139, 139, 5])).flat(), 14];
};

// A font whose .notdef and glyph 1 take 1,000 bytes each, with a last glyph no character maps of `padding` bytes and 200 kanji on glyph 1.
const budgetOptions = (padding: number): SyntheticCffOptions => ({
  ...CFF_OPTIONS,
  glyphs: [
    { advance: 500, data: charstringOf(1000) },
    { advance: 1000, data: charstringOf(1000) },
    { advance: 1000, data: [...Array.from({ length: padding }, () => 139), 14] },
  ],
  characters: Array.from({ length: 200 }, (_, index) => [0x4e_00 + index, 1] as const),
  subroutineDepth: 0,
  keying: { kind: 'cid', fontDicts: [{}] },
});

// That font padded to a CFF table T bytes long, a multiple of 1,000; the charstrings of .notdef and of T / 1,000 − 1 codes then take exactly T.
const budgetFont = () => {
  const length = syntheticCffTable(budgetOptions(70_000)).bytes.length;
  const padding = 70_000 + ((1000 - (length % 1000)) % 1000);
  const table = syntheticCffTable(budgetOptions(padding)).bytes;
  expect(table.length % 1000).toBe(0);
  return { font: parseOpenTypeFont(syntheticCff(budgetOptions(padding))), codes: table.length / 1000 - 1 };
};

const drawCff = (document: PdfDocument, handle: PdfFont, draw: (writer: TextBuilder) => void): void => {
  document.addPage({ mediaBox: rect(pt(0), pt(0), pt(400), pt(300)) }).draw(content => {
    content.text(writer => {
      writer.font(handle, 12);
      writer.matrix(1, 0, 0, 1, 72, 200);
      draw(writer);
    });
  });
};

// A FontMatrix's operands as a CFF DICT writes them, followed by the operator 12 7, and that of a plain scale.
const matrixBytes = (matrix: ReadonlyArray<number>): Array<number> => [...matrix.flatMap(dictNumber), 12, 7];
const fontMatrix = (scale: number): Array<number> => matrixBytes([scale, 0, 0, scale, 0, 0]);

// A font whose every Private DICT holds this StdVW in place of 88, at 2,048 units to the em and usWeightClass 700, whose estimate is StemV 166.
const withStdVW = (stdVW: number): OpenTypeFont => cffFontOf({ extraDict: { private: [...dictNumber(stdVW), 11] } });

const stemVOf = (font: OpenTypeFont): string => written(cffObjectsOf(drawn('A', font))[2] ?? { kind: 'null' }).replace(/^.*\/StemV (\S+?)\/.*$/su, '$1');

// The path each glyph of a CFF program draws, as walkGlyph reports it.
const paths = (program: Uint8Array, glyphCount: number): Array<Array<string>> => {
  const layout = checkCffTable(program, glyphCount);
  return Array.from({ length: glyphCount }, (_, glyph) => {
    const path: Array<string> = [];
    walkGlyph(program, layout, glyph, {
      moveTo: (x, y) => path.push(`M ${String(x)} ${String(y)}`),
      lineTo: (x, y) => path.push(`L ${String(x)} ${String(y)}`),
    });
    return path;
  });
};

// Shows B, then A with the CFF font, and draws A again with drawGlyphs.
const shapePage = (font: OpenTypeFont): LoadedDocument => {
  const document = createDocument();
  const handle = embedFont(document, font);
  document.addPage({ mediaBox: rect(pt(0), pt(0), pt(400), pt(300)) }).draw(content => {
    content.text(writer => {
      writer.font(handle, 72);
      writer.matrix(1, 0, 0, 1, 50, 100);
      writer.show('BA');
      writer.drawGlyphs(handle, [{ text: 'A', glyphs: [{ glyphId: 1, xAdvance: 600, yAdvance: 0, xOffset: 0, yOffset: 0 }] }], {
        size: 72,
        matrix: [1, 0, 0, 1, 50, 20],
      });
    });
  });
  return loadDocument(document.save().toBytes());
};
// Embeds the font on a page, tries `draw` with it, and saves; the error `draw` threw, or undefined, and the saved bytes.
const tried = (font: OpenTypeFont, draws: ReadonlyArray<(writer: TextBuilder, handle: PdfFont) => void>) => {
  const document = createDocument();
  const handle = embedFont(document, font);
  const page = document.addPage({ mediaBox: rect(pt(0), pt(0), pt(400), pt(300)) });
  const errors = draws.map(draw => {
    try {
      page.draw(content => {
        content.text(writer => {
          writer.font(handle, 72);
          draw(writer, handle);
        });
      });
    } catch (error) {
      return error;
    }
    return undefined;
  });
  return { errors, bytes: document.save().toBytes() };
};
const showBA = (writer: TextBuilder): void => {
  writer.show('BA');
};
const showB = (writer: TextBuilder): void => {
  writer.show('B');
};
const drawA = (writer: TextBuilder, handle: PdfFont): void => {
  writer.drawGlyphs(handle, [{ text: 'A', glyphs: [{ glyphId: 1, xAdvance: 600, yAdvance: 0, xOffset: 0, yOffset: 0 }] }], { size: 72 });
};

// The program cffSubset writes for B and A with every subroutine kept whole under its own number.
const wholeShapeProgram = (font: OpenTypeFont): Uint8Array => {
  const table = font.table('CFF ') ?? new Uint8Array();
  const layout = checkCffTable(table, 3);
  return cffSubset(table, layout, 'Shape-Regular', Uint16Array.of(2, 1), wholePlan(table, layout, [2, 1])).bytes;
};
describe('embedFont with CFF outlines', () => {
  it('writes the Type 0 font, a CIDFontType0 without CIDToGIDMap, the descriptor, the CFF program as FontFile3 and the ToUnicode CMap as objects 5 to 9', () => {
    const document = drawn('ABA', CFF_FONT);
    const tag = baseFont(document).slice(0, 6);
    expect(baseFont(document)).toMatch(/^[A-Z]{6}\+EmbedCff-Regular-Identity-H$/u);
    const [type0, cidFont, descriptor, program, toUnicode] = cffObjectsOf(document);
    expect(type0 && written(type0)).toBe(
      `<</Type/Font/Subtype/Type0/BaseFont/${tag}+EmbedCff-Regular-Identity-H/Encoding/Identity-H/DescendantFonts[6 0 R]/ToUnicode 9 0 R>>`,
    );
    expect(cidFont && written(cidFont)).toBe(
      `<</Type/Font/Subtype/CIDFontType0/BaseFont/${tag}+EmbedCff-Regular/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/FontDescriptor 7 0 R/DW 500/W[1 [600.09766]]>>`,
    );
    // The bounding box spans every glyph: xMin 20, yMin −200, xMax 2000, yMax 1800. CapHeight is OS/2 sCapHeight (1434), and StemV is StdVW 88 in glyph space, round(88 × 1000 / 2048).
    expect(descriptor && written(descriptor)).toBe(
      `<</Type/FontDescriptor/FontName/${tag}+EmbedCff-Regular/Flags 4/FontBBox[9.76562 -97.65625 976.5625 878.90625]/ItalicAngle 0/Ascent 879.88281/Descent -217.77344/CapHeight 700.19531/StemV 43/FontFile3 8 0 R>>`,
    );
    expect(program && written(program)).toBe('<</Subtype/CIDFontType0C/Filter/FlateDecode/Length 0>>\nstream\n\nendstream');
    const source = CFF_FONT.table('CFF ') ?? new Uint8Array();
    expect(streamData(program ?? { kind: 'null' })).toStrictEqual(cffSubset(source, checkCffTable(source, 5), 'EmbedCff-Regular', Uint16Array.of(1, 2)).bytes);
    expect(ascii(streamData(toUnicode ?? { kind: 'null' }))).toContain('1 beginbfrange\n<0001> <0002> <0041>\nendbfrange');
    expect(document.get(pdfReference(10, 0))).toStrictEqual({ kind: 'null' });
    const [font] = listFonts(document).fonts;
    expect([font?.descendant?.subtype, font?.embedding, font?.subset, font?.toUnicode, font?.problems]).toStrictEqual([
      'CIDFontType0',
      { state: 'embedded', file: 'FontFile3', fileSubtype: pdfName('CIDFontType0C').bytes, matchesFontType: true },
      { state: 'subset', tag },
      'present',
      [],
    ]);
  });

  it('gives glyph c of the program the outline of the glyph CID c shows, once for each CID that shows it, from show and drawGlyphs alike', () => {
    const document = createDocument();
    const handle = embedFont(document, CFF_FONT);
    drawCff(document, handle, writer => {
      writer.show(' \u{A0}\u{845B}');
      // B, then glyph 1 for the text Z and for A, which show gave no code yet: three new CIDs, two of them on one glyph.
      writer.drawGlyphs(
        handle,
        ['B', 'Z', 'A'].map((text, index) => ({ text, glyphs: [{ glyphId: [2, 1, 1][index] ?? 0, xAdvance: 1000, yAdvance: 0, xOffset: 0, yOffset: 0 }] })),
        { size: 12 },
      );
    });
    const loaded = loadDocument(document.save().toBytes());
    const program = streamData(cffObjectsOf(loaded)[3] ?? { kind: 'null' });
    expect(charstringsOf(program, 7)).toStrictEqual([0, 3, 3, 4, 2, 1, 1].map(glyph => SOURCE_CHARSTRINGS[glyph]));
    expect(extractText(loaded, 0).glyphs.map(glyph => [glyph.cid, glyph.gid, glyph.text])).toStrictEqual([
      [1, undefined, ' '],
      [2, undefined, '\u{A0}'],
      [3, undefined, '\u{845B}'],
      [4, undefined, 'B'],
      [5, undefined, 'Z'],
      [6, undefined, 'A'],
    ]);
  });

  it('appends text with the font to a loaded document, raising PDF 1.2 to a catalog Version of 1.4', () => {
    const document = loadDocument(sourcePdf('%PDF-1.2'));
    appendText(document, embedFont(document, CFF_FONT), 'AB');
    const result = document.save();
    const saved = loadDocument(result.toBytes());
    const version = saved.catalog().get(pdfName('Version').bytes);
    expect([result.warnings.map(warning => warning.code), version?.kind === 'name' ? ascii(version.bytes) : undefined]).toStrictEqual([
      ['version-raised'],
      '1.4',
    ]);
    expect(cffObjectsOf(saved, 'F2').map(object => object.kind)).toStrictEqual(['dictionary', 'dictionary', 'dictionary', 'stream', 'stream']);
    expect(extractText(saved, 0).glyphs.map(glyph => glyph.text)).toStrictEqual(['A', 'B']);
  });

  it('numbers the five objects of each of two CFF fonts in one document apart', () => {
    const document = createDocument();
    const first = embedFont(document, CFF_FONT);
    const second = embedFont(document, cffFontOf({ name: 'EmbedCffOther-Bold' }));
    drawCff(document, first, writer => {
      writer.show('AB');
      writer.font(second, 12);
      writer.show('BA');
    });
    const saved = loadDocument(document.save().toBytes());
    const fonts = listFonts(saved).fonts;
    expect(fonts.map(font => [ascii(font.name ?? new Uint8Array()).slice(7), font.embedding.state, font.problems])).toStrictEqual([
      ['EmbedCff-Regular-Identity-H', 'embedded', []],
      ['EmbedCffOther-Bold-Identity-H', 'embedded', []],
    ]);
    expect(extractText(saved, 0).glyphs.map(glyph => glyph.text)).toStrictEqual(['A', 'B', 'B', 'A']);
  });

  it.each([
    // .notdef and B are in FD 1, A in FD 0: showing B writes FD 1 alone, and showing A writes FD 0 before FD 1.
    ['B', 88, 100, '49'],
    ['A', 88, 100, '43'],
    // FD 0's StdVW gives no StemV from 0 to 1,000, so FD 1's is taken.
    ['A', 1e30, 100, '49'],
  ] as const)('takes StemV for %s from the first Font DICT written whose StdVW FD 0 %d and FD 1 %d give one', (text, first, second, stemV) => {
    const font = cffFontOf({
      extraDict: {},
      keying: {
        kind: 'cid',
        fontDicts: [
          { localSubrs: [[5, 11]], privateBytes: [...dictNumber(first), 11] },
          { fontMatrix: [1, 0, 0, 1, 0, 0], localSubrs: [[139, 139, 5, 11]], privateBytes: [...dictNumber(second), 11] },
        ],
      },
    });
    expect(written(cffObjectsOf(drawn(text, font))[2] ?? { kind: 'null' }).replace(/^.*\/StemV (\S+?)\/.*$/su, '$1')).toBe(stemV);
  });

  describe('charstrings', () => {
    it('embeds a name-keyed font as a CID-keyed program whose one Font DICT holds its Private DICT and whose Top DICT keeps its FontMatrix', () => {
      // The generator reads no CID or FD of a name-keyed font's glyphs, and writes its FontMatrix of 1 / 2,048 in the Top DICT.
      const font = cffFontOf({ keying: { kind: 'name' } });
      const source = font.table('CFF ') ?? new Uint8Array();
      const sourceLayout = checkCffTable(source, 5);
      expect(sourceLayout.keying).toBe('name');
      const [, , , programObject] = cffObjectsOf(drawn('BA', font));
      const program = streamData(programObject ?? { kind: 'null' });
      const layout = checkCffTable(program, 3);
      expect(layout.keying).toBe('cid');
      expect([...layout.topDict.keys()].toSorted((left, right) => left - right)).toStrictEqual([5, 15, 17, 1207, 1230, 1234, 1236, 1237]);
      expect(layout.topDict.get(1207)?.operands).toStrictEqual(sourceLayout.topDict.get(1207)?.operands);
      expect(layout.fontDicts.map(dict => [...dict.operators.keys()])).toStrictEqual([[18]]);
      expect([hasUnitsPerEmScale(layout, 2048), hasUnitsPerEmScale(sourceLayout, 2048)]).toStrictEqual([true, true]);
      expect([...(layout.fontDicts[0]?.privateDict.operators.keys() ?? [])]).toStrictEqual([20, 21, 11, 19]);
      expect(paths(program, 3)).toStrictEqual([0, 2, 1].map(glyph => paths(source, 5)[glyph]));
      expect(charstringsOf(program, 3)).toStrictEqual([0, 2, 1].map(glyph => SOURCE_CHARSTRINGS[glyph]));
    });

    it('refuses content that shows a glyph with the seac form of endchar, recording nothing, and shows the font afterwards', () => {
      // Glyph 1, A, ends with four arguments before endchar.
      const font = cffFontOf({
        keying: { kind: 'name' },
        glyphs: [CFF_OPTIONS.glyphs[0] ?? { advance: 0 }, { advance: 1229, data: [139, 139, 139, 139, 14] }, ...CFF_OPTIONS.glyphs.slice(2)],
      });
      const document = createDocument();
      const handle = embedFont(document, font);
      const page = document.addPage({ mediaBox: rect(pt(0), pt(0), pt(400), pt(300)) });
      const show = (text: string): void => {
        page.draw(content => {
          content.text(writer => {
            writer.font(handle, 12);
            writer.show(text);
          });
        });
      };
      expect(() => {
        show('BA');
      }).toThrow(UnsupportedFeatureError);
      expect(() => {
        show('BA');
      }).toThrow(expect.objectContaining({ reason: 'font-cff-seac' }));
      expect(fontHostOf(document)?.fonts[0]?.unitCount()).toBe(0);
      show('B');
      expect(charstringsOf(streamData(cffObjectsOf(loadDocument(document.save().toBytes()))[3] ?? { kind: 'null' }), 2)).toStrictEqual(
        [0, 2].map(glyph => SOURCE_CHARSTRINGS[glyph]),
      );
    });
  });

  describe('a charstring the walk stops in', () => {
    // 500, −500, the square they draw from the current point, and a moveto to the origin.
    const P = [248, 136];
    const N = [252, 136];
    const SQUARE = [...P, ...P, ...N, 6];
    const MOVE = [139, 139, 21];
    // Three global subroutines and two local ones that each draw a line; B calls global 2 and local 1, so that a pruned program would leave the others out and renumber its calls.
    const GLOBALS = [
      [...P, 6, 11],
      [...P, 7, 11],
      [...N, 6, 11],
    ];
    const LOCALS = [
      [...P, 6, 11],
      [...N, 6, 11],
    ];
    // A chain of `depth` global subroutines after the three above, each calling the next and the last drawing a line; A calls its first, global 3.
    const chain = (depth: number): Array<Array<number>> =>
      Array.from({ length: depth }, (_, index) => (index === depth - 1 ? [...P, 6, 11] : [36 + index, 29, 11]));
    // A at the end of a chain: the seac form of endchar, composing StandardEncoding 65 (A) over 194 (acute).
    const SEAC = [139, 139, 204, 247, 86, 14];
    const INVALID = { error: ParseError, reason: 'font-invalid' } as const;
    const SEAC_REFUSAL = { error: UnsupportedFeatureError, reason: 'font-cff-seac' } as const;
    const SHAPES: ReadonlyArray<
      readonly [
        string,
        {
          readonly a: ReadonlyArray<number>;
          readonly notdef?: ReadonlyArray<number>;
          readonly globals?: ReadonlyArray<ReadonlyArray<number>>;
          readonly refused: { readonly error: typeof ParseError | typeof ResourceLimitError | typeof UnsupportedFeatureError; readonly reason: string };
        },
      ]
    > = [
      ['calls nested 11 deep', { a: [...MOVE, 35, 29, ...SQUARE, 14], globals: [...GLOBALS, ...chain(11)], refused: INVALID }],
      ['calls nested 16 deep', { a: [...MOVE, 35, 29, ...SQUARE, 14], globals: [...GLOBALS, ...chain(16)], refused: INVALID }],
      ['a subroutine with no return', { a: [...MOVE, 35, 29, ...P, 7, 14], globals: [...GLOBALS, [...P, 6]], refused: INVALID }],
      ['a glyph with no endchar', { a: [...MOVE, ...SQUARE], refused: INVALID }],
      ['reserved operator 2', { a: [...MOVE, 2, ...SQUARE, 14], refused: INVALID }],
      ['reserved operator 12 8', { a: [...MOVE, 12, 8, ...SQUARE, 14], refused: INVALID }],
      ['hstem after the first moveto, before any segment', { a: [...MOVE, 149, 159, 1, ...SQUARE, 14], refused: INVALID }],
      ['vstem after the first hintmask', { a: [149, 159, 18, 19, 0x80, 149, 159, 3, ...MOVE, ...SQUARE, 14], refused: INVALID }],
      ['a line before the first moveto', { a: [...SQUARE, 14], refused: INVALID }],
      ['a .notdef with no endchar', { a: [...MOVE, ...SQUARE, 14], notdef: [...MOVE, ...SQUARE], refused: INVALID }],
      ['a .notdef with a reserved operator', { a: [...MOVE, ...SQUARE, 14], notdef: [...MOVE, 2, ...SQUARE, 14], refused: INVALID }],
      ['endchar with nine arguments', { a: [...MOVE, ...SQUARE, 140, 141, 142, 143, 144, 145, 146, 147, 148, 14], refused: INVALID }],
      ['endchar with two arguments', { a: [...MOVE, ...SQUARE, 140, 141, 14], refused: INVALID }],
      ['rlineto with three arguments', { a: [...MOVE, 140, 141, 142, 5, ...SQUARE, 14], refused: INVALID }],
      // 6 bytes, so 4,480 steps, calling a global subroutine of 1,500 lines of three steps each.
      [
        'a walk past its step budget',
        {
          a: [...MOVE, 35, 29, 14],
          globals: [...GLOBALS, [...Array.from({ length: 1500 }, () => [140, 140, 5]).flat(), 11]],
          refused: { error: ResourceLimitError, reason: 'font-charstring-steps' },
        },
      ],
      ['reserved operator 2 before the seac form of endchar', { a: [2, ...SEAC], refused: INVALID }],
      [
        'calls nested 11 deep before the seac form of endchar',
        { a: [35, 29], globals: [...GLOBALS, ...Array.from({ length: 10 }, (_, index) => [36 + index, 29, 11]), SEAC], refused: INVALID },
      ],
      // −108 + 1 names global 0.
      ['a subroutine number it computes', { a: [...MOVE, 251, 0, 140, 12, 10, 29, ...SQUARE, 14], refused: SEAC_REFUSAL }],
      // random × 0 − 107 names global 0.
      ['a subroutine number it computes from random', { a: [...MOVE, 12, 23, 139, 12, 24, 32, 12, 10, 29, ...SQUARE, 14], refused: SEAC_REFUSAL }],
    ];
    const shapeFont = (shape: Omit<(typeof SHAPES)[number][1], 'refused'>, keying: 'cid' | 'name', a = shape.a): OpenTypeFont =>
      parseOpenTypeFont(
        syntheticCff({
          name: 'Shape-Regular',
          unitsPerEm: 1000,
          glyphs: [
            { advance: 500, data: shape.notdef ?? [...MOVE, ...SQUARE, 14] },
            { advance: 600, box: [0, 0, 500, 500], data: a },
            // A name-keyed font has no local subroutines here, so B calls only global 2.
            { advance: 700, box: [-500, 0, 0, 500], data: keying === 'cid' ? [...MOVE, 34, 29, ...P, 7, 33, 10, 14] : [...MOVE, 34, 29, ...P, 7, 14] },
          ],
          characters: [
            [0x41, 1],
            [0x42, 2],
          ],
          globalSubrs: shape.globals ?? GLOBALS,
          keying: keying === 'cid' ? { kind: 'cid', fontDicts: [{ localSubrs: LOCALS }] } : { kind: 'name' },
        }),
      );
    // The content the same page had when a CFF font's charstrings were copied unread.
    const CONTENT =
      'q\nBT\n/F1 72 Tf\n1 0 0 1 50 100 Tm\n<00010002> Tj\n/F1 72 Tf\n0 Tc\n100 Tz\n0 Ts\n0 Tr\n1 0 0 1 50 20 Tm\n<0002> Tj\n1 0 0 1 93.2 20 Tm\nET\nQ\n';

    it.each(SHAPES)('embeds a CID-keyed font whose glyph has %s, with every subroutine whole and the content it was drawn with before', (_, shape) => {
      const font = shapeFont(shape, 'cid');
      const document = shapePage(font);
      expect([streamData(cffObjectsOf(document)[3] ?? { kind: 'null' }), ascii(streamData(document.get(pdfReference(4, 0))))]).toStrictEqual([
        wholeShapeProgram(font),
        CONTENT,
      ]);
    });

    it.each(SHAPES)('refuses content that shows or draws a glyph of a name-keyed font with %s, and saves as if it had not been tried', (_, shape) => {
      const font = shapeFont(shape, 'name');
      const refused = tried(font, [showBA, drawA]);
      expect(refused.errors).toStrictEqual([expect.any(shape.refused.error), expect.any(shape.refused.error)]);
      expect(refused.errors).toStrictEqual([
        expect.objectContaining({ reason: shape.refused.reason }),
        expect.objectContaining({ reason: shape.refused.reason }),
      ]);
      expect(refused.bytes).toStrictEqual(tried(font, []).bytes);
    });

    it.each(SHAPES.filter(([, shape]) => shape.notdef === undefined))(
      'shows the other glyphs of a name-keyed font with %s after a refusal, as if it had not been tried',
      (_, shape) => {
        const font = shapeFont(shape, 'name');
        const after = tried(font, [showBA, showB]);
        expect([after.errors[1], after.bytes]).toStrictEqual([undefined, tried(font, [showB]).bytes]);
      },
    );

    it('refuses a name-keyed glyph at the offset where its walk stops, at a reserved operator or at the call 11 deep, before the seac form of endchar', () => {
      for (const [name, at] of [
        ['reserved operator 2 before the seac form of endchar', (table: Uint8Array) => objectAt(table, checkCffTable(table, 3).charStrings, 1)[0]],
        ['calls nested 11 deep before the seac form of endchar', (table: Uint8Array) => objectAt(table, checkCffTable(table, 3).globalSubrs, 12)[0] + 1],
      ] as const) {
        const shape = SHAPES.find(([shapeName]) => shapeName === name)?.[1];
        const font = shapeFont(shape ?? { a: [] }, 'name');
        expect(tried(font, [showBA]).errors).toStrictEqual([
          expect.objectContaining({ reason: 'font-invalid', offset: at(font.table('CFF ') ?? new Uint8Array()) }),
        ]);
      }
    });

    // A takes 6 steps and 6 bytes, under a limit of 4,096 + 64 × 6 = 4,480; the subroutine takes 2 steps for each "0 drop", 1 for each dotsection and 1 for return.
    const budgeted = (dotsections: number): OpenTypeFont =>
      shapeFont(
        {
          a: [...MOVE, 35, 29, 14],
          globals: [
            ...GLOBALS,
            [...Array.from({ length: 2236 }, () => [139, 12, 18]).flat(), ...Array.from({ length: dotsections }, () => [12, 0]).flat(), 11],
          ],
        },
        'name',
      );

    it('embeds a name-keyed glyph whose walk takes its whole step budget, and refuses one that takes a step more', () => {
      const atLimit = budgeted(1);
      const table = atLimit.table('CFF ') ?? new Uint8Array();
      expect(walkGlyph(table, checkCffTable(table, 3), 1).steps).toBe(4480);
      expect(tried(atLimit, [showBA]).errors).toStrictEqual([undefined]);
      const past = tried(budgeted(2), [showBA]).errors;
      expect(past).toStrictEqual([expect.any(ResourceLimitError)]);
      expect(past).toStrictEqual([expect.objectContaining({ reason: 'font-charstring-steps' })]);
    });

    it('refuses a name-keyed font whose .notdef ends with the seac form of endchar at its first show', () => {
      const font = shapeFont({ a: [...MOVE, ...SQUARE, 14], notdef: SEAC }, 'name');
      const errors = tried(font, [showB]).errors;
      expect(errors).toStrictEqual([expect.any(UnsupportedFeatureError)]);
      expect(errors).toStrictEqual([expect.objectContaining({ reason: 'font-cff-seac' })]);
    });

    it('embeds a name-keyed glyph that uses random without computing a subroutine number from it, with its subroutines pruned', () => {
      // random drop.
      const font = shapeFont({ a: [...MOVE, 12, 23, 12, 18, ...SQUARE, 14] }, 'name');
      const program = streamData(cffObjectsOf(shapePage(font))[3] ?? { kind: 'null' });
      expect(checkCffTable(program, 3).globalSubrs.count).toBe(1);
    });

    it('embeds a CID-keyed font whose glyph ends with the seac form of endchar, as the font has it', () => {
      const font = shapeFont({ a: [...MOVE, ...SQUARE, 139, 139, 172, 204, 14] }, 'cid');
      const document = shapePage(font);
      expect([streamData(cffObjectsOf(document)[3] ?? { kind: 'null' }), ascii(streamData(document.get(pdfReference(4, 0))))]).toStrictEqual([
        wholeShapeProgram(font),
        CONTENT,
      ]);
    });

    it('prunes the subroutines of the same font when its glyphs walk to their ends', () => {
      const font = shapeFont({ a: [...MOVE, ...SQUARE, 14] }, 'cid');
      const program = streamData(cffObjectsOf(shapePage(font))[3] ?? { kind: 'null' });
      const layout = checkCffTable(program, 3);
      expect([layout.globalSubrs.count, program.length < wholeShapeProgram(font).length]).toStrictEqual([1, true]);
    });
  });

  describe('the step budget of a subset', () => {
    it('walks no more glyphs on each read after an append than the budget of the subset built allows', () => {
      // 400 glyphs of `0 0 rmoveto −107 callgsubr endchar`, 6 bytes each, call global 0 of 4,473 dotsections, so each walk takes its whole 4,480 steps; global 1 is a return. A subset of n glyphs reaches 1 + 6n + 8,947 + 1 bytes, a budget of 4,096 + 64 × (6n + 8,949) steps, of which .notdef's walk takes 1: 100 glyphs fit it, and of 200, 300 and 400 the walks of 145, 154 and 163 glyphs do before the next stops.
      const font = parseOpenTypeFont(
        syntheticCff({
          name: 'Budget-Regular',
          unitsPerEm: 1000,
          glyphs: [{ advance: 500, data: [14] }, ...Array.from({ length: 400 }, () => ({ advance: 1000, data: [139, 139, 21, 32, 29, 14] }))],
          characters: Array.from({ length: 400 }, (_, index) => [0x4e_00 + index, index + 1] as const),
          globalSubrs: [[...Array.from({ length: 4473 }, () => [12, 0]).flat(), 11], [11]],
          keying: { kind: 'cid', fontDicts: [{}] },
        }),
      );
      const internals = openTypeInternalsOf(font);
      const operators = internals?.outlines === 'cff' ? internals.cff.fontDicts[0]?.privateDict.operators : undefined;
      expect(operators).toBeDefined();
      const reads = operators === undefined ? undefined : vi.spyOn(operators, 'get');
      const document = loadDocument(sourcePdf());
      const handle = embedFont(document, font);
      // Each walk reads defaultWidthX (20) from the Private DICT once.
      const walksPerRead = [0, 1, 2, 3].map(round => {
        reads?.mockClear();
        appendText(document, handle, String.fromCodePoint(...Array.from({ length: 100 }, (_, index) => 0x4e_00 + 100 * round + index)));
        document.save();
        return reads?.mock.calls.filter(([key]) => key === 20).length;
      });
      expect(walksPerRead).toStrictEqual([101, 147, 156, 165]);
    });
  });

  describe('refusals', () => {
    it.each([['an fsType that forbids subsetting', cffFontOf({ os2: { fsType: 0x1_00 } }), 'font-no-subsetting']] as const)(
      'refuses a font with %s by kind, whatever embeddingRights says, and records nothing',
      (_, font, reason) => {
        const document = createDocument();
        for (const options of [{}, { embeddingRights: 'granted' } as const]) {
          expect(() => embedFont(document, font, options)).toThrow(UnsupportedFeatureError);
          expect(() => embedFont(document, font, options)).toThrow(expect.objectContaining({ reason }));
        }
        expect([fontHostOf(document)?.fonts.length, document.save().toBytes()]).toStrictEqual([0, createDocument().save().toBytes()]);
      },
    );

    it.each([
      ['a Top DICT FontMatrix of 1 / 2,048 at 2,048 units to the em', {}],
      ['a Top DICT FontMatrix written to nine decimals', { extraDict: { top: fontMatrix(0.000488281) } }],
      // The scale may stray from 1 / unitsPerEm by a thousandth of itself: 0.000488 is 5.8 ten-thousandths under 1 / 2,048, and 1.0009 / 2,048 just inside the bound.
      ['a Top DICT FontMatrix written to three significant digits', { extraDict: { top: fontMatrix(0.000488) } }],
      ['a Top DICT FontMatrix nine ten-thousandths larger than 1 / 2,048', { extraDict: { top: fontMatrix(1.0009 / 2048) } }],
      ['no FontMatrix at 1,000 units to the em', { unitsPerEm: 1000, keying: { kind: 'cid', fontDicts: [{}, {}] } }],
      // At 1,000 units to the em the shear tolerance is 10^−6, which this matrix meets exactly.
      ['a Top DICT FontMatrix sheared by 10^−6 at 1,000 units to the em', { unitsPerEm: 1000, extraDict: { top: matrixBytes([0.001, 1e-6, 0, 0.001, 0, 0]) } }],
      // Unifont's shape: 64 units to the em, no Top DICT FontMatrix, and 1 / 64 in each Font DICT.
      [
        'no Top DICT FontMatrix and 1 / 64 in each Font DICT at 64 units to the em',
        {
          unitsPerEm: 64,
          topFontMatrix: false,
          keying: { kind: 'cid', fontDicts: [{ fontMatrix: [1 / 64, 0, 0, 1 / 64, 0, 0] }, { fontMatrix: [1 / 64, 0, 0, 1 / 64, 0, 0] }] },
        },
      ],
    ] as const)('embeds a font with %s', (_, options) => {
      expect(baseFont(drawn('A', cffFontOf(options)))).toMatch(/^[A-Z]{6}\+EmbedCff-Regular-Identity-H$/u);
    });

    it.each([
      ['a Top DICT FontMatrix of 2 / 2,048 at 2,048 units to the em', { extraDict: { top: fontMatrix(2 / 2048) } }],
      ['a Top DICT FontMatrix eleven ten-thousandths larger than 1 / 2,048', { extraDict: { top: fontMatrix(1.0011 / 2048) } }],
      ['a Top DICT FontMatrix twice as tall as it is wide', { extraDict: { top: matrixBytes([1 / 2048, 0, 0, 2 / 2048, 0, 0]) } }],
      ['a Top DICT FontMatrix sheared in its second entry', { extraDict: { top: matrixBytes([1 / 2048, 0.1 / 2048, 0, 1 / 2048, 0, 0]) } }],
      [
        'a Top DICT FontMatrix sheared by the next double past 10^−6 at 1,000 units to the em',
        { unitsPerEm: 1000, extraDict: { top: matrixBytes([0.001, 1.0000000000000002e-6, 0, 0.001, 0, 0]) } },
      ],
      [
        'a Font DICT FontMatrix of 0.0005 at 1,000 units to the em',
        { unitsPerEm: 1000, keying: { kind: 'cid', fontDicts: [{}, { fontMatrix: [0.0005, 0, 0, 0.0005, 0, 0] }] } },
      ],
      [
        'a Font DICT FontMatrix of 0.5 under a Top DICT FontMatrix of 1 / 2,048',
        { keying: { kind: 'cid', fontDicts: [{}, { fontMatrix: [0.5, 0, 0, 0.5, 0, 0] }] } },
      ],
      ['a skewed Top DICT FontMatrix', { extraDict: { top: [...[1 / 2048, 0, 0.0002, 1 / 2048, 0, 0].flatMap(dictNumber), 12, 7] } }],
      // Readers combine translations in different orders, so any translation is refused, even a pair that cancels in PostScript's order.
      ['a Top DICT FontMatrix translated by half an em', { extraDict: { top: matrixBytes([1 / 2048, 0, 0, 1 / 2048, 0.5, 0]) } }],
      [
        'Top DICT and Font DICT FontMatrix translations that cancel',
        {
          extraDict: { top: matrixBytes([2 / 2048, 0, 0, 2 / 2048, 1, 0]) },
          keying: { kind: 'cid', fontDicts: [{ fontMatrix: [0.5, 0, 0, 0.5, -1024, 0] }, { fontMatrix: [0.5, 0, 0, 0.5, -1024, 0] }] },
        },
      ],
      ['a Font DICT FontMatrix translated vertically', { keying: { kind: 'cid', fontDicts: [{}, { fontMatrix: [1, 0, 0, 1, 0, 3] }] } }],
    ] as const)('refuses a font with %s, whose outlines would not scale as its widths, and records nothing', (_, options) => {
      const font = cffFontOf(options);
      const document = createDocument();
      expect(() => embedFont(document, font)).toThrow(UnsupportedFeatureError);
      expect(() => embedFont(document, font)).toThrow(expect.objectContaining({ reason: 'font-cff-font-matrix' }));
      expect([fontHostOf(document)?.fonts.length, document.save().toBytes()]).toStrictEqual([0, createDocument().save().toBytes()]);
    });

    it('refuses a CFF font whose fsType forbids subsetting before it checks embeddingRights or the other fsType bits', () => {
      const unsubsettable = cffFontOf({ os2: { fsType: 0x1_00 } });
      // @ts-expect-error A caller without type checking can pass any value.
      expect(() => embedFont(createDocument(), unsubsettable, { embeddingRights: 'yes' })).toThrow(expect.objectContaining({ reason: 'font-no-subsetting' }));
      // Bit 1, Restricted License embedding, with bit 8.
      expect(() => embedFont(createDocument(), cffFontOf({ os2: { fsType: 0x1_02 } }))).toThrow(expect.objectContaining({ reason: 'font-no-subsetting' }));
    });

    it('embeds a CFF font whose fsType forbids subsetting only from version 2 of OS/2, where bit 8 is defined', () => {
      expect(baseFont(drawn('A', cffFontOf({ os2: { fsType: 0x1_00, version: 1 } })))).toMatch(/^[A-Z]{6}\+EmbedCff-Regular-Identity-H$/u);
    });
  });

  describe('values taken from the CFF table', () => {
    it.each([
      // StemV runs from 0 to 1,000 glyph-space units: 0 and 2,048 / 2,048 em are the bounds, and −3 and 2,050 round to one past them.
      [0, '0'],
      [-3, '166'],
      [2048, '1000'],
      [2050, '166'],
      [1e30, '166'],
      [2_147_483_647, '166'],
    ] as const)('writes StemV from StdVW %d only within 0 to 1,000 units, else the weight estimate', (stdVW, stemV) => {
      expect(stemVOf(withStdVW(stdVW))).toBe(stemV);
    });

    describe('properties', () => {
      // Operand values from the edges of each DICT number form and of a double: an operator taking such a value is copied as bytes or checked when the font is embedded.
      const extreme = fc.constantFrom(0, -1, 107, 108, 1131, 1132, 32_767, -32_768, 2_147_483_647, -2_147_483_648, 0.5, 1e-30, 1e30, -1e30, 1e300, -1e300);
      const operator = (key: ReadonlyArray<number>, count: number) =>
        fc.array(extreme, { minLength: count, maxLength: count }).map(values => [...values.flatMap(dictNumber), ...key]);
      // Top DICT: ItalicAngle, UnderlinePosition, StrokeWidth, FontBBox, and either no FontMatrix after the generator's 1 / 2,048 or one of extreme values; Font DICT: PaintType; Private DICT: StdVW, StdHW, BlueValues, BlueScale, defaultWidthX and nominalWidthX.
      const dicts = fc.record({
        top: fc
          .tuple(operator([12, 2], 1), operator([12, 3], 1), operator([12, 8], 1), operator([5], 4), fc.oneof(fc.constant([]), operator([12, 7], 6)))
          .map(parts => parts.flat()),
        font: operator([12, 5], 1),
        private: fc
          .tuple(operator([11], 1), operator([10], 1), operator([6], 2), operator([12, 9], 1), operator([20], 1), operator([21], 1))
          .map(parts => parts.flat()),
      });

      it('refuses such a font only for its FontMatrix, and saves every document in which embedding it and showing text with it succeeded', async () => {
        await fc.assert(
          fc.property(dicts, extraDict => {
            const font = cffFontOf({ extraDict });
            const document = createDocument();
            try {
              const handle = embedFont(document, font);
              drawCff(document, handle, writer => {
                writer.show('AB');
              });
            } catch (error) {
              // The one refusal these operands can cause; any other error fails the property.
              if (error instanceof UnsupportedFeatureError && error.reason === 'font-cff-font-matrix') {
                return;
              }
              throw error;
            }
            const saved = loadDocument(document.save().toBytes());
            expect(extractText(saved, 0).glyphs.map(glyph => glyph.text)).toStrictEqual(['A', 'B']);
          }),
        );
      });
    });
  });

  describe('limits', () => {
    it('holds 65,534 distinct characters and refuses a string that would add the 65,535th, recording nothing of it', () => {
      // 255 base characters, each alone and with each of 256 variation selectors, less the last selector on the last base, are 65,534 distinct characters on one one-byte charstring; a glyph of 70,000 bytes no character maps keeps the program's charstrings under the table's length.
      const bases = Array.from({ length: 256 }, (_, index) => 0x4e_00 + index);
      const selectors = [...Array.from({ length: 16 }, (_, index) => 0xfe_00 + index), ...Array.from({ length: 240 }, (_, index) => 0xe_01_00 + index)];
      const font = cffFontOf({
        glyphs: [
          { advance: 500, data: [14] },
          { advance: 1000, data: [14] },
          { advance: 1000, data: Array.from({ length: 70_000 }, () => 14) },
        ],
        characters: bases.map(base => [base, 1] as const),
        subroutineDepth: 0,
        keying: { kind: 'cid', fontDicts: [{}] },
      });
      const unitsOf = (base: number, count = 256): string =>
        String.fromCodePoint(base) +
        selectors
          .slice(0, count)
          .map(selector => String.fromCodePoint(base, selector))
          .join('');
      const document = createDocument();
      const handle = embedFont(document, font);
      drawCff(document, handle, writer => {
        writer.show(
          bases
            .slice(0, 255)
            .map((base, index) => unitsOf(base, index === 254 ? 255 : 256))
            .join(''),
        );
      });
      const page = document.addPage({ mediaBox: rect(pt(0), pt(0), pt(100), pt(100)) });
      const showing = (text: string) => () => {
        page.draw(content => {
          content.text(writer => {
            writer.font(handle, 1);
            writer.matrix(1, 0, 0, 1, 0, 0);
            writer.show(text);
          });
        });
      };
      const last = String.fromCodePoint(bases[255] ?? 0);
      expect(showing(`\u{4E00}${last}`)).toThrow(ResourceLimitError);
      expect(showing(last)).toThrow(expect.objectContaining({ reason: 'font-character-codes' }));
      expect(fontHostOf(document)?.fonts[0]?.unitCount()).toBe(65_534);
      const program = streamData(cffObjectsOf(loadDocument(document.save().toBytes()))[3] ?? { kind: 'null' });
      expect(checkCffTable(program, 65_535).charStrings.count).toBe(65_535);
    });

    it('holds charstrings up to the length of the source CFF table, .notdef included, and refuses a code past it, recording nothing of it', () => {
      const { font, codes } = budgetFont();
      const document = createDocument();
      const handle = embedFont(document, font);
      drawCff(document, handle, writer => {
        writer.show(kanji(codes));
      });
      const page = document.addPage({ mediaBox: rect(pt(0), pt(0), pt(100), pt(100)) });
      const showing = (shown: string) => () => {
        page.draw(content => {
          content.text(writer => {
            writer.font(handle, 1);
            writer.matrix(1, 0, 0, 1, 0, 0);
            writer.show(shown);
          });
        });
      };
      expect(showing(kanji(1, codes))).toThrow(ResourceLimitError);
      expect(showing(`${kanji(1)}${kanji(1, codes)}`)).toThrow(expect.objectContaining({ reason: 'font-program-bytes' }));
      // Characters already recorded still show.
      showing(kanji(codes))();
      expect(fontHostOf(document)?.fonts[0]?.unitCount()).toBe(codes);
      const program = streamData(cffObjectsOf(loadDocument(document.save().toBytes()))[3] ?? { kind: 'null' });
      expect(charstringsOf(program, codes + 1).reduce((sum, bytes) => sum + bytes.length, 0)).toBe(1000 * (codes + 1));
    });

    it("holds charstrings that take the source CFF table's length to the byte, and refuses one byte more", () => {
      // .notdef and glyph 1 take 1 byte, glyph 2 1,000: A shows glyph 2, and the kanji glyph 1.
      const options: SyntheticCffOptions = {
        ...CFF_OPTIONS,
        glyphs: [
          { advance: 500, data: [14] },
          { advance: 1000, data: [14] },
          { advance: 1000, data: charstringOf(1000) },
        ],
        characters: [[0x41, 2], ...Array.from({ length: 400 }, (_, index) => [0x4e_00 + index, 1] as const)],
        subroutineDepth: 0,
        keying: { kind: 'cid', fontDicts: [{}] },
      };
      const codes = syntheticCffTable(options).bytes.length - 1 - 1000;
      expect(codes).toBeGreaterThan(0);
      expect(codes).toBeLessThan(400);
      const document = createDocument();
      const handle = embedFont(document, parseOpenTypeFont(syntheticCff(options)));
      drawCff(document, handle, writer => {
        writer.show(`A${kanji(codes)}`);
      });
      expect(() => {
        drawCff(document, handle, writer => {
          writer.show(kanji(1, codes));
        });
      }).toThrow(expect.objectContaining({ reason: 'font-program-bytes' }));
      expect(fontHostOf(document)?.fonts[0]?.unitCount()).toBe(codes + 1);
    });

    it('charges the horizontal and vertical handles of a font against one program budget', () => {
      // As above, with vertical metrics: the horizontal handle fills the budget, and the vertical one cannot add a code past it.
      const options: SyntheticCffOptions = {
        ...CFF_OPTIONS,
        glyphs: [
          { advance: 500, data: [14] },
          { advance: 1000, data: [14] },
          { advance: 1000, data: charstringOf(1000) },
        ],
        characters: [[0x41, 2], ...Array.from({ length: 400 }, (_, index) => [0x4e_00 + index, 1] as const)],
        subroutineDepth: 0,
        keying: { kind: 'cid', fontDicts: [{}] },
        vertical: true,
      };
      const codes = syntheticCffTable(options).bytes.length - 1 - 1000;
      const document = createDocument();
      const font = parseOpenTypeFont(syntheticCff(options));
      const horizontal = embedFont(document, font);
      const vertical = embedFont(document, font, { writingMode: 'vertical' });
      drawCff(document, horizontal, writer => {
        writer.show(`A${kanji(codes)}`);
      });
      expect(() => {
        drawCff(document, vertical, writer => {
          writer.show(kanji(1, codes));
        });
      }).toThrow(expect.objectContaining({ reason: 'font-program-bytes' }));
      // The codes the horizontal handle recorded show through the vertical one too.
      drawCff(document, vertical, writer => {
        writer.show(kanji(codes));
      });
      expect(fontHostOf(document)?.fonts).toHaveLength(1);
      expect(fontHostOf(document)?.fonts[0]?.unitCount()).toBe(codes + 1);
    });

    it('gives back the budget of codes content that failed recorded, so another code fits', () => {
      const { font, codes } = budgetFont();
      const document = createDocument();
      const handle = embedFont(document, font);
      const page = document.addPage({ mediaBox: rect(pt(0), pt(0), pt(100), pt(100)) });
      expect(() => {
        page.draw(content => {
          content.text(writer => {
            writer.font(handle, 1);
            writer.matrix(1, 0, 0, 1, 0, 0);
            writer.show(kanji(codes - 1));
          });
          throw new RangeError('the draw failed');
        });
      }).toThrow(RangeError);
      page.draw(content => {
        content.text(writer => {
          writer.font(handle, 1);
          writer.matrix(1, 0, 0, 1, 0, 0);
          writer.show(kanji(codes, 1));
        });
      });
      expect(fontHostOf(document)?.fonts[0]?.unitCount()).toBe(codes);
    });
  });
});
