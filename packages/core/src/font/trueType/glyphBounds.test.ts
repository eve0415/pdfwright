import type { Rectangle } from '../fontModel.ts';
import type { GlyphBoundsReading } from './glyphBounds.ts';

import { describe, expect, it } from 'vitest';

import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';

import { readTrueTypeGlyphBounds } from './glyphBounds.ts';

// Big-endian bytes of unsigned 16-bit and 32-bit integers.
const u16 = (...values: ReadonlyArray<number>): Array<number> => values.flatMap(value => [Math.floor(value / 256) % 256, value % 256]);
const u32 = (...values: ReadonlyArray<number>): Array<number> => values.flatMap(value => u16(Math.floor(value / 65_536), value % 65_536));

// A font program holding only a table directory and the given tables, each at a 4-byte aligned offset.
const program = (tables: ReadonlyArray<readonly [string, ReadonlyArray<number>]>): Uint8Array => {
  const header = [...u32(0x00_01_00_00), ...u16(tables.length, 0, 0, 0)];
  let offset = header.length + 16 * tables.length;
  const directory: Array<number> = [];
  const bodies: Array<number> = [];
  for (const [tag, body] of tables) {
    directory.push(...Array.from(tag, character => character.codePointAt(0) ?? 0), ...u32(0, offset, body.length));
    const padded = [...body, ...Array.from({ length: (4 - (body.length % 4)) % 4 }, () => 0)];
    bodies.push(...padded);
    offset += padded.length;
  }
  return Uint8Array.from([...header, ...directory, ...bodies]);
};

const zeros = (length: number): Array<number> => Array.from({ length }, () => 0);

// head with unitsPerEm at byte 18 and indexToLocFormat at byte 50; maxp with numGlyphs at byte 4.
const head = (unitsPerEm: number, format: number): Array<number> => [...zeros(18), ...u16(unitsPerEm), ...zeros(30), ...u16(format, 0)];
const maxp = (glyphs: number): Array<number> => [...u32(0x00_00_50_00), ...u16(glyphs)];

// A glyf header: numberOfContours, xMin, yMin, xMax, yMax, as 16-bit two's complement.
const glyph = (...box: ReadonlyArray<number>): Array<number> => u16(1, ...box.map(value => (value < 0 ? value + 65_536 : value)));

// The boxes the program gives the glyphs, or the kind of reading when it gives none.
const boundsOf = (font: Uint8Array, glyphs: ReadonlyArray<number>): ReadonlyArray<Rectangle | 'empty' | undefined> | GlyphBoundsReading['kind'] => {
  const reading = readTrueTypeGlyphBounds(font);
  return reading.kind === 'bounds' ? glyphs.map(index => reading.bounds.bounds(index)) : reading.kind;
};

describe('glyph bounds of TrueType programs', () => {
  it('reads each glyph box from its glyf header in ems, and marks glyphs without outlines empty', () => {
    const font = syntheticTrueType({
      name: 'Test',
      glyphs: [{ advance: 1000 }, { advance: 1000, box: [500, -120, 900, 700] }],
      characters: [],
      unitsPerEm: 2000,
    });
    expect(boundsOf(font, [1, 0, 2, -1])).toStrictEqual([[0.25, -0.06, 0.45, 0.35], 'empty', undefined, undefined]);
  });

  it('reads long loca offsets', () => {
    const glyf = glyph(-100, -200, 300, 400);
    const font = program([
      ['head', head(1000, 1)],
      ['maxp', maxp(1)],
      ['loca', u32(0, glyf.length)],
      ['glyf', glyf],
    ]);
    expect(boundsOf(font, [0])).toStrictEqual([[-0.1, -0.2, 0.3, 0.4]]);
  });

  it('takes the end of glyf for the glyph whose end a short loca table does not hold, and gives no box to one without a start', () => {
    const font = program([
      ['head', head(1000, 1)],
      ['maxp', maxp(3)],
      ['loca', u32(0, 10)],
      ['glyf', [...glyph(0, 0, 100, 200), ...glyph(0, 0, 300, 400)]],
    ]);
    expect(boundsOf(font, [0, 1, 2])).toStrictEqual([[0, 0, 0.1, 0.2], [0, 0, 0.3, 0.4], undefined]);
  });

  it('does not classify equal loca offsets beyond glyf as an empty glyph', () => {
    const font = program([
      ['head', head(1000, 1)],
      ['maxp', maxp(1)],
      ['loca', u32(0xff_ff_ff_ff, 0xff_ff_ff_ff)],
      ['glyf', []],
    ]);
    expect(boundsOf(font, [0])).toStrictEqual([undefined]);
  });

  it('gives no box for entries the tables do not hold, boxes reversed on either axis and boxes larger than 16 ems', () => {
    const boxes = [
      [0, 0, 100, 100],
      [100, 0, 0, 100],
      [0, 100, 100, 0],
      [0, 0, 17_000, 100],
      [0, 0, 100, 17_000],
      [0, 0, 16_000, 100],
      [0, 0, 100, 16_000],
    ];
    const glyf = boxes.flatMap(box => glyph(...box));
    // Short offsets are halved, so each 10-byte glyf header takes 5; glyph 7 runs past the end of glyf, and glyph 8 starts past it.
    const offsets = [...boxes.map((_, index) => 5 * index), 5 * boxes.length, 100, 50];
    const font = program([
      ['head', head(1000, 0)],
      ['maxp', maxp(offsets.length - 1)],
      ['loca', u16(...offsets)],
      ['glyf', glyf],
    ]);
    expect(boundsOf(font, [0, 1, 2, 3, 4, 5, 6, 7, 8])).toStrictEqual([
      [0, 0, 0.1, 0.1],
      undefined,
      undefined,
      undefined,
      undefined,
      [0, 0, 16, 0.1],
      [0, 0, 0.1, 16],
      undefined,
      undefined,
    ]);
  });

  it('reports a program without glyf outlines as absent and damaged tables as unreadable', () => {
    const outlines = [
      ['loca', u16(0)],
      ['glyf', []],
    ] as const;
    const noUnits = program([['head', head(0, 0)], ['maxp', maxp(0)], ...outlines]);
    const shortHead = program([['head', [0, 1]], ['maxp', maxp(0)], ...outlines]);
    const headOnly = program([['head', head(1000, 0)]]);
    expect([boundsOf(headOnly, [0]), boundsOf(noUnits, [0]), boundsOf(shortHead, [0]), boundsOf(Uint8Array.of(1, 2, 3), [0])]).toStrictEqual([
      'absent',
      'unreadable',
      'unreadable',
      'unreadable',
    ]);
  });

  it.each([
    { label: 'an indexToLocFormat of 2', head: head(1000, 2), kind: 'unreadable' },
    { label: 'a unitsPerEm of 15', head: head(15, 0), kind: 'unreadable' },
    { label: 'a unitsPerEm of 16', head: head(16, 0), kind: 'bounds' },
    { label: 'a unitsPerEm of 16384', head: head(16_384, 0), kind: 'bounds' },
    { label: 'a unitsPerEm of 16385', head: head(16_385, 0), kind: 'unreadable' },
  ])('reads a program with $label as $kind', ({ head: headTable, kind }) => {
    // The OpenType specification's head chapter: unitsPerEm is "Set to a value from 16 to 16384", and indexToLocFormat is "0 for short offsets (Offset16), 1 for long (Offset32)".
    const font = program([
      ['head', headTable],
      ['maxp', maxp(0)],
      ['loca', u16(0)],
      ['glyf', []],
    ]);
    expect(readTrueTypeGlyphBounds(font).kind).toBe(kind);
  });

  it('reports glyf outlines without a maxp table as unreadable', () => {
    const font = program([
      ['head', head(1000, 0)],
      ['loca', u16(0)],
      ['glyf', []],
    ]);
    expect(readTrueTypeGlyphBounds(font).kind).toBe('unreadable');
  });

  it('gives no box for an entry shorter than a glyph header and reads one exactly as long', () => {
    const header = glyph(0, 0, 100, 100);
    const font = program([
      ['head', head(1000, 1)],
      ['maxp', maxp(2)],
      // Glyph 0 holds 8 bytes, two short of the 10-byte header; glyph 1 holds the whole header.
      ['loca', u32(0, 8, 18)],
      ['glyf', [...header.slice(0, 8), ...header]],
    ]);
    expect(boundsOf(font, [0, 1])).toStrictEqual([undefined, [0, 0, 0.1, 0.1]]);
  });
});
