import type { FontFace, FontNumbers } from '../../document/fontRecord.ts';
import type { PdfObject } from '../../object/pdfObject.ts';
import type { GlyphCluster, PositionedGlyph } from './glyphRun.ts';

import { assert, describe, expect, it } from 'vitest';

import { fontHostOf } from '../../document/fontRecord.ts';
import { createDocument } from '../../document/pdfDocument.ts';
import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { ParseError } from '../../error/parseError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { inflateZlib } from '../../flate/inflate.ts';
import { pdfArray, pdfName, pdfReference } from '../../object/pdfObject.ts';
import { contiguousStreamBytes } from '../../object/streamBytes.ts';
import { serializeObject } from '../../serialize/serializeObject.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { parseOpenTypeFont } from '../fontFile/parseOpenTypeFont.ts';
import { findTable } from '../trueType/sfnt.ts';

import { embedFont } from './embedFont.ts';

const glyph = (glyphId = 2): PositionedGlyph => ({ glyphId, xAdvance: 650, yAdvance: 0, xOffset: 0, yOffset: 0 });
const cluster = (text = 'fi', glyphId = 2): GlyphCluster => ({ text, glyphs: [glyph(glyphId)] });
const record = (broken = false, fsType = 0): FontFace => {
  const document = createDocument();
  const font = parseOpenTypeFont(
    syntheticTrueType({
      name: 'GlyphRun-Regular',
      unitsPerEm: 1000,
      os2: { fsType },
      glyphs: [
        { advance: 500 },
        { advance: 480, box: [20, 0, 400, 700] },
        { advance: 650, box: [20, 0, 600, 700], components: [{ glyph: broken ? 9 : 1 }] },
        { advance: 260, box: [10, 0, 200, 600] },
      ],
      characters: [
        [0x66, 1],
        [0x69, 3],
        [0xfb_01, 2],
      ],
    }),
  );
  const handle = embedFont(document, font);
  const result = fontHostOf(document)?.records.get(handle);
  if (result === undefined) {
    throw new Error('missing font');
  }
  return result;
};
const encode = (font: FontFace, clusters: ReadonlyArray<GlyphCluster>): Array<number> => {
  const run = font.prepareGlyphs(clusters);
  run.commit();
  return run.clusters.flatMap(item => [...item.codes]);
};
const stream = (object: PdfObject | undefined): Uint8Array => {
  if (object?.kind !== 'stream') {
    throw new Error('expected stream');
  }
  return inflateZlib(contiguousStreamBytes(object.data)).data;
};
const at = (first: number): FontNumbers => ({ first, horizontal: first, vertical: undefined });
const objects = (font: FontFace): ReadonlyArray<PdfObject> => font.font.build(at(1), new Set(), 5).objects;
const cmapBody = (object: PdfObject | undefined): Array<string> => {
  const lines = new TextDecoder().decode(stream(object)).split('\n');
  return lines.slice(lines.indexOf('endcodespacerange') + 1, lines.indexOf('endcmap'));
};

describe('glyph run encoding', () => {
  it.each([
    { fsType: 0, subset: true },
    { fsType: 0x1_00, subset: false },
  ])('reports and builds its ordered objects with subsetting $subset', ({ fsType, subset }) => {
    const font = record(false, fsType);
    encode(font, [cluster()]);
    expect(font.font.objectCount).toBe(6);
    const { objects: built, tag } = font.font.build(at(29), new Set(), 5);
    expect(tag !== undefined).toBe(subset);
    expect(built.map(object => object.kind)).toStrictEqual(['dictionary', 'dictionary', 'dictionary', 'stream', 'stream', 'stream']);
    const [type0, descendant, descriptor] = built;
    if (type0.kind !== 'dictionary' || descendant?.kind !== 'dictionary' || descriptor?.kind !== 'dictionary') {
      throw new Error('expected font dictionaries');
    }
    expect(type0.entries.get(pdfName('Subtype').bytes)).toStrictEqual(pdfName('Type0'));
    expect(type0.entries.get(pdfName('DescendantFonts').bytes)).toStrictEqual(pdfArray([pdfReference(30, 0)]));
    expect(type0.entries.get(pdfName('ToUnicode').bytes)).toStrictEqual(pdfReference(33, 0));
    expect(descendant.entries.get(pdfName('FontDescriptor').bytes)).toStrictEqual(pdfReference(31, 0));
    expect(descendant.entries.get(pdfName('CIDToGIDMap').bytes)).toStrictEqual(pdfReference(34, 0));
    expect(descriptor.entries.get(pdfName('FontFile2').bytes)).toStrictEqual(pdfReference(32, 0));
  });

  it('assigns CIDs to glyph and source pairs and writes every mapping and nominal width', () => {
    const font = record();
    expect(encode(font, [cluster('fi'), cluster('\ufb01'), cluster('fi', 3), cluster('fi')])).toStrictEqual([0, 1, 0, 2, 0, 3, 0, 1]);
    const [, widths, , , unicode, map] = objects(font);
    expect([...stream(map)]).toStrictEqual([0, 0, 0, 2, 0, 2, 0, 3]);
    expect(cmapBody(unicode)).toStrictEqual(['3 beginbfchar', '<0001> <00660069>', '<0002> <FB01>', '<0003> <00660069>', 'endbfchar']);
    assert(widths !== undefined);
    expect(new TextDecoder().decode(serializeObject(widths, { fractionDigits: 5 }))).toBe(
      '<</Type/Font/Subtype/CIDFontType2/BaseFont/' +
        (font.font.build(at(1), new Set(), 5).tag ?? '') +
        '+GlyphRun-Regular/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/FontDescriptor 3 0 R/DW 650/W[3 [260]]/CIDToGIDMap 6 0 R>>',
    );
  });

  it('leaves multi-glyph clusters unmapped instead of duplicating replacement text', () => {
    const font = record();
    expect(encode(font, [{ text: 'fi', glyphs: [glyph(3), glyph(1)] }, cluster('fi', 3)])).toStrictEqual([0, 1, 0, 2, 0, 3]);
    const [, , , , unicode, map] = objects(font);
    expect([...stream(map)]).toStrictEqual([0, 0, 0, 3, 0, 1, 0, 3]);
    expect(cmapBody(unicode)).toStrictEqual(['1 beginbfchar', '<0003> <00660069>', 'endbfchar']);
  });

  it('keeps composite dependencies and removes unused outlines', () => {
    const font = record();
    encode(font, [cluster()]);
    const program = stream(objects(font)[3]);
    const loca = findTable(program, 'loca');
    const glyf = findTable(program, 'glyf');
    if (loca === undefined || glyf === undefined) {
      throw new Error('missing outlines');
    }
    const view = new DataView(loca.buffer, loca.byteOffset, loca.byteLength);
    const spans = Array.from({ length: 4 }, (_, index) => 2 * (view.getUint16(2 * index + 2) - view.getUint16(2 * index)));
    expect(spans).toStrictEqual([0, 36, 16, 0]);
  });

  it('stages CIDs until commit and restores exact pairs after rollback', () => {
    const font = record();
    encode(font, [cluster('f', 1)]);
    const pending = font.prepareGlyphs([cluster('fi'), cluster('f', 3)]);
    expect(font.font.unitCount()).toBe(1);
    pending.commit();
    expect(font.font.unitCount()).toBe(3);
    font.font.restore(1);
    expect(encode(font, [cluster('f', 3), cluster('fi')])).toStrictEqual([0, 2, 0, 3]);
    expect([...stream(objects(font)[5])]).toStrictEqual([0, 0, 0, 1, 0, 3, 0, 2]);
  });

  it('checks selected composite closure before changing earlier CIDs', () => {
    const font = record(true);
    encode(font, [cluster('i', 3)]);
    const run = () => encode(font, [cluster('f', 1), cluster()]);
    expect(run).toThrow(ParseError);
    expect(run).toThrow(expect.objectContaining({ reason: 'font-invalid' }));
    expect(encode(font, [cluster('f', 1)])).toStrictEqual([0, 2]);
  });

  it.each([-1, 4, 1.5, Number.NaN, Infinity])('rejects invalid glyph ID %s before recording', id => {
    const font = record();
    const run = () => encode(font, [cluster('f', 1), cluster('fi', id)]);
    expect(run).toThrow(InvalidArgumentError);
    expect(run).toThrow(expect.objectContaining({ reason: 'glyph-id' }));
    expect(font.font.unitCount()).toBe(0);
  });

  it.each(['xAdvance', 'yAdvance', 'xOffset', 'yOffset'] as const)('validates both numeric bounds and non-finite %s', field => {
    const font = record();
    for (const value of [-2_147_483_647, 2_147_483_647]) {
      expect(encode(font, [{ text: 'fi', glyphs: [{ ...glyph(), [field]: value }] }])).toStrictEqual([0, 1]);
    }
    for (const value of [-2_147_483_648, 2_147_483_648, Number.NaN, Infinity, -Infinity]) {
      const run = () => encode(font, [{ text: 'fi', glyphs: [{ ...glyph(), [field]: value }] }]);
      expect(run).toThrow(InvalidArgumentError);
      expect(run).toThrow(expect.objectContaining({ reason: 'glyph-position' }));
    }
  });

  it.each([
    { text: '', glyphs: [glyph()] },
    { text: 'fi', glyphs: [] },
  ])('rejects an empty cluster %j', item => {
    const run = () => encode(record(), [item]);
    expect(run).toThrow(InvalidArgumentError);
    expect(run).toThrow(expect.objectContaining({ reason: 'glyph-cluster' }));
  });

  it.each(['\ud800', 'i\udc00'])('rejects malformed UTF-16 %j', text => {
    const run = () => encode(record(), [cluster(text)]);
    expect(run).toThrow(InvalidArgumentError);
    expect(run).toThrow(expect.objectContaining({ reason: 'glyph-source-text' }));
  });

  it('accepts 256 source code units and rejects 257', () => {
    const font = record();
    expect(encode(font, [cluster('f'.repeat(256))])).toStrictEqual([0, 1]);
    const run = () => encode(font, [cluster('f'.repeat(257))]);
    expect(run).toThrow(ResourceLimitError);
    expect(run).toThrow(expect.objectContaining({ reason: 'glyph-cluster-text' }));
  });

  it('accepts 65,535 glyphs and rejects one more, within or across clusters', () => {
    const font = record();
    const items = Array.from({ length: 65_535 }, () => glyph());
    expect(encode(font, [{ text: 'fi', glyphs: items }])).toStrictEqual(Array.from({ length: 65_535 }, () => [0, 1]).flat());
    for (const clusters of [[{ text: 'fi', glyphs: [...items, glyph()] }], Array.from({ length: 65_536 }, () => cluster())]) {
      const run = () => encode(font, clusters);
      expect(run).toThrow(ResourceLimitError);
      expect(run).toThrow(expect.objectContaining({ reason: 'glyph-run-glyphs' }));
    }
  });

  it('bounds source bytes per call at 1 MiB including repeated clusters', () => {
    const font = record();
    const items = Array.from({ length: 2048 }, () => cluster('f'.repeat(256)));
    expect(encode(font, items)).toStrictEqual(Array.from({ length: 2048 }, () => [0, 1]).flat());
    const run = () => encode(font, [...items, cluster('i')]);
    expect(run).toThrow(ResourceLimitError);
    expect(run).toThrow(expect.objectContaining({ reason: 'glyph-run-text' }));
  });

  it('bounds retained Unicode bytes at 1 MiB and restores the byte budget', () => {
    const font = record();
    const items = Array.from({ length: 2048 }, (_, i) => cluster(String(i).padEnd(256, 'f')));
    encode(font, items);
    expect(font.font.unitCount()).toBe(2048);
    const run = () => encode(font, [cluster('i')]);
    expect(run).toThrow(ResourceLimitError);
    expect(run).toThrow(expect.objectContaining({ reason: 'font-unicode-bytes' }));
    font.font.restore(2047);
    expect(encode(font, [cluster('i')])).toStrictEqual([8, 0]);
  });

  it('accepts the last CID and rejects the next distinct pair', () => {
    const font = record();
    encode(
      font,
      Array.from({ length: 65_535 }, (_, i) => cluster(String(i))),
    );
    expect(encode(font, [cluster('65534')])).toStrictEqual([255, 255]);
    const run = () => encode(font, [cluster('65535')]);
    expect(run).toThrow(ResourceLimitError);
    expect(run).toThrow(expect.objectContaining({ reason: 'font-character-codes' }));
  });
});
