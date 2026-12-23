import type { SyntheticFontOptions, SyntheticGlyph } from '../../testing/syntheticTrueType.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { checkGlyphLocations, readAdvances, readGlyphCount, readHead, readHhea } from '../fontFile/fontMetrics.ts';
import { openTypeInternalsOf } from '../fontFile/openTypeInternals.ts';
import { parseOpenTypeFont } from '../fontFile/parseOpenTypeFont.ts';
import { findTable } from '../trueType/sfnt.ts';

import { glyphClosure } from './glyphClosure.ts';
import { subsetProgram, wholeProgram } from './subsetProgram.ts';

const box = (advance: number, left = 10): SyntheticGlyph => ({ advance, box: [left, 0, advance - 10, 700] });

const HINTING: SyntheticFontOptions['extraTables'] = [
  ['cvt ', [0, 10, 0, 20]],
  ['fpgm', [0xb0, 0x01, 0x2c]],
  ['prep', [0xb8, 0x01, 0xff, 0x85]],
  ['gasp', [0, 1, 0, 1, 0xff, 0xff, 0, 15]],
  ['GSUB', [0, 1, 0, 0, 0, 10, 0, 10, 0, 10, 0, 0]],
];

const embedded = (options: SyntheticFontOptions) => {
  const source = syntheticTrueType(options);
  const font = parseOpenTypeFont(source);
  const internals = openTypeInternalsOf(font);
  if (internals?.outlines !== 'truetype') {
    throw new Error('the font has no TrueType internals');
  }
  return { internals, glyphCount: font.glyphCount, source };
};

const subsetOf = (options: SyntheticFontOptions, roots: ReadonlyArray<number>) => {
  const { internals, glyphCount, source } = embedded(options);
  return { program: subsetProgram(internals, glyphCount, glyphClosure(internals, glyphCount, roots)), source };
};

const tableOf = (program: Uint8Array, tag: string): Uint8Array => {
  const table = findTable(program, tag);
  if (table === undefined) {
    throw new Error(`the program has no ${tag} table`);
  }
  return table;
};

const tags = (program: Uint8Array): Array<string> => {
  const view = new DataView(program.buffer, program.byteOffset);
  return Array.from({ length: view.getUint16(4) }, (_, index) => String.fromCodePoint(...program.subarray(12 + 16 * index, 16 + 16 * index)));
};

const u16 = (bytes: Uint8Array, offset: number): number => new DataView(bytes.buffer, bytes.byteOffset).getUint16(offset);

// The library's own table readers, as parseOpenTypeFont applies them; parseOpenTypeFont itself needs a cmap table, which a subset never has.
const metrics = (program: Uint8Array) => {
  const head = readHead(tableOf(program, 'head'));
  const glyphCount = readGlyphCount(tableOf(program, 'maxp'), 'truetype');
  const hhea = readHhea(tableOf(program, 'hhea'), glyphCount);
  const advances = readAdvances(tableOf(program, 'hmtx'), hhea, glyphCount);
  checkGlyphLocations(tableOf(program, 'loca'), tableOf(program, 'glyf'), head, glyphCount);
  return {
    advances: (glyph: number): number => (glyph < hhea.longMetrics ? (advances[glyph] ?? -1) : (advances[hhea.longMetrics - 1] ?? -1)),
    glyphCount,
    longOffsets: head.longOffsets,
    longMetrics: hhea.longMetrics,
  };
};

// A simple glyph of no contours, as long as asked.
const raw = (length: number): SyntheticGlyph => ({ advance: 600, data: Array.from({ length }, () => 0) });

const GLYPHS: ReadonlyArray<SyntheticGlyph> = [box(500, 30), box(510, 40), box(520, 50), box(530, 60)];

describe('subsetProgram', () => {
  it('writes glyf, loca and hmtx for the kept glyphs, with empty entries for the others, and patches head and hhea', () => {
    const { program, source } = subsetOf({ name: 'SubsetTest', glyphs: GLYPHS, characters: [[0x41, 2]] }, [2]);
    const sourceGlyf = tableOf(source, 'glyf');
    // Each rectangle glyph is 36 bytes; the source's loca is long, the subset's short.
    expect([...tableOf(program, 'glyf')]).toStrictEqual([...sourceGlyf.subarray(0, 36), ...sourceGlyf.subarray(72, 108)]);
    expect([...tableOf(program, 'loca')]).toStrictEqual([0, 0, 0, 18, 0, 18, 0, 36, 0, 36]);
    // numberOfHMetrics drops to the highest kept glyph plus one: glyph 0 (500, 30), glyph 1 emptied, glyph 2 (520, 50), then glyph 3's side bearing, emptied.
    expect([...tableOf(program, 'hmtx')]).toStrictEqual([1, 244, 0, 30, 0, 0, 0, 0, 2, 8, 0, 50, 0, 0]);
    expect(u16(tableOf(program, 'hhea'), 34)).toBe(3);
    expect(u16(tableOf(program, 'head'), 50)).toBe(0);
    const sourceHead = tableOf(source, 'head');
    const head = tableOf(program, 'head');
    expect([...head.subarray(0, 8), ...head.subarray(12, 50), ...head.subarray(52)]).toStrictEqual([
      ...sourceHead.subarray(0, 8),
      ...sourceHead.subarray(12, 50),
      ...sourceHead.subarray(52),
    ]);
    expect([...tableOf(program, 'maxp')]).toStrictEqual([...tableOf(source, 'maxp')]);
    expect([...tableOf(program, 'OS/2')]).toStrictEqual([...tableOf(source, 'OS/2')]);
    const hhea = tableOf(program, 'hhea');
    expect([...hhea.subarray(0, 34)]).toStrictEqual([...tableOf(source, 'hhea').subarray(0, 34)]);
  });

  it('keeps the hinting tables and OS/2, and drops cmap, post, name, gasp, layout and vertical tables', () => {
    const { program, source } = subsetOf({ name: 'SubsetTest', glyphs: GLYPHS, characters: [[0x41, 1]], extraTables: HINTING }, [1]);
    expect(tags(program)).toStrictEqual(['OS/2', 'cvt ', 'fpgm', 'glyf', 'head', 'hhea', 'hmtx', 'loca', 'maxp', 'prep']);
    for (const tag of ['cvt ', 'fpgm', 'prep']) {
      expect([tag, ...tableOf(program, tag)]).toStrictEqual([tag, ...tableOf(source, tag)]);
    }
  });

  it("keeps the last long metric's advance for kept glyphs past numberOfHMetrics when its own glyph is not kept", () => {
    // numberOfHMetrics 4: glyphs 4 and 5 take glyph 3's advance of 530, and glyph 3 is not kept.
    const options: SyntheticFontOptions = {
      name: 'SubsetTest',
      glyphs: [...GLYPHS, box(530, 70), box(530, 80)],
      characters: [[0x41, 5]],
      longMetrics: 4,
    };
    const { program } = subsetOf(options, [5]);
    const read = metrics(program);
    expect([read.longMetrics, read.advances(0), read.advances(5)]).toStrictEqual([4, 500, 530]);
    // Glyph 5's side bearing sits after the four long metrics and glyph 4's side bearing.
    expect([...tableOf(program, 'hmtx')]).toStrictEqual([1, 244, 0, 30, 0, 0, 0, 0, 0, 0, 0, 0, 2, 18, 0, 0, 0, 0, 0, 80]);
  });

  it('keeps the advances and side bearings of composite components', () => {
    const glyphs: Array<SyntheticGlyph> = [...GLYPHS, { advance: 700, components: [{ glyph: 2 }, { glyph: 3 }] }];
    const { program } = subsetOf({ name: 'SubsetTest', glyphs, characters: [[0x41, 4]] }, [4]);
    const read = metrics(program);
    expect([0, 1, 2, 3, 4].map(glyph => read.advances(glyph))).toStrictEqual([500, 0, 520, 530, 700]);
    expect([...tableOf(program, 'hmtx')].slice(8, 16)).toStrictEqual([2, 8, 0, 50, 2, 18, 0, 60]);
  });

  it('writes short loca up to 131,068 bytes of glyph data and long loca from 131,072', () => {
    const at = (second: number): ReturnType<typeof metrics> =>
      metrics(subsetOf({ name: 'SubsetTest', glyphs: [{ advance: 500 }, raw(65_532), raw(second)], characters: [[0x41, 1]] }, [1, 2]).program);
    expect(at(65_536).longOffsets).toBe(false);
    expect(at(65_540).longOffsets).toBe(true);
    const long = subsetOf({ name: 'SubsetTest', glyphs: [{ advance: 500 }, raw(65_532), raw(65_540)], characters: [[0x41, 1]] }, [1, 2]).program;
    expect([...tableOf(long, 'loca')]).toStrictEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 255, 252, 0, 2, 0, 0]);
  });

  it('pads each kept glyph to a 4-byte boundary', () => {
    const glyphs: Array<SyntheticGlyph> = [box(500), { advance: 600, data: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, box(520)];
    const { program } = subsetOf({ name: 'SubsetTest', glyphs, characters: [[0x41, 1]] }, [1, 2]);
    expect([...tableOf(program, 'loca')]).toStrictEqual([0, 0, 0, 18, 0, 26, 0, 44]);
  });

  it('writes the whole font without its cmap table', () => {
    const { internals, source } = embedded({ name: 'SubsetTest', glyphs: GLYPHS, characters: [[0x41, 1]], extraTables: HINTING });
    const program = wholeProgram(internals);
    expect(tags(program)).toStrictEqual([
      'GSUB',
      'OS/2',
      'cvt ',
      'fpgm',
      'gasp',
      'glyf',
      'head',
      'hhea',
      'hmtx',
      'loca',
      'maxp',
      'name',
      'post',
      'prep',
      'vhea',
      'vmtx',
    ]);
    for (const tag of tags(program).filter(name => name !== 'head')) {
      expect([tag, ...tableOf(program, tag)]).toStrictEqual([tag, ...tableOf(source, tag)]);
    }
  });

  describe('properties', () => {
    it('keeps the advance of every kept glyph and empties every other glyph', async () => {
      const glyph = fc.record({ advance: fc.integer({ min: 20, max: 2000 }), left: fc.integer({ min: 0, max: 10 }) });
      await fc.assert(
        fc.property(
          fc.array(glyph, { minLength: 2, maxLength: 12 }),
          fc.integer({ min: 1, max: 12 }),
          fc.array(fc.nat(), { maxLength: 6 }),
          (specs, longMetrics, picks) => {
            const glyphs = specs.map(({ advance, left }) => box(advance, left));
            const count = Math.min(longMetrics, glyphs.length);
            // Glyphs past numberOfHMetrics share the advance of the last long metric.
            const shared = glyphs.map((item, index) => (index < count ? item : { ...item, advance: glyphs[count - 1]?.advance ?? 0 }));
            const roots = picks.map(pick => pick % glyphs.length);
            const { internals, glyphCount } = embedded({ name: 'SubsetTest', glyphs: shared, characters: [[0x41, 1]], longMetrics: count });
            const font = parseOpenTypeFont(syntheticTrueType({ name: 'SubsetTest', glyphs: shared, characters: [[0x41, 1]], longMetrics: count }));
            const kept = glyphClosure(internals, glyphCount, roots);
            const read = metrics(subsetProgram(internals, glyphCount, kept));
            expect(kept.map(item => read.advances(item))).toStrictEqual(kept.map(item => font.advanceWidth(item)));
            expect(read.glyphCount).toBe(glyphCount);
          },
        ),
      );
    });
  });
});
