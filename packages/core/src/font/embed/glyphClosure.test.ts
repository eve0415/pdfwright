import type { SyntheticGlyph } from '../../testing/syntheticTrueType.ts';

import { describe, expect, it } from 'vitest';

import { ParseError } from '../../error/parseError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { openTypeInternalsOf } from '../fontFile/openTypeInternals.ts';
import { parseOpenTypeFont } from '../fontFile/parseOpenTypeFont.ts';

import { glyphClosure, MAX_SUBSET_COMPONENT_DEPTH } from './glyphClosure.ts';

const box = (advance: number): SyntheticGlyph => ({ advance, box: [10, 0, advance - 10, 700] });

const read = (glyphs: ReadonlyArray<SyntheticGlyph>) => {
  const font = parseOpenTypeFont(syntheticTrueType({ name: 'ClosureTest', glyphs, characters: [[0x41, 1]] }));
  const internals = openTypeInternalsOf(font);
  if (internals?.outlines !== 'truetype') {
    throw new Error('the font has no TrueType internals');
  }
  const loca = internals.tables.get('loca') ?? new Uint8Array();
  const offsets = Array.from({ length: font.glyphCount + 1 }, (_, index) => new DataView(loca.buffer, loca.byteOffset).getUint32(4 * index));
  return { font, internals, glyphCount: font.glyphCount, offsets };
};

// A ParseError with reason font-invalid at an offset in glyf.
const expectInvalid = (run: () => Array<number>, offset: number | undefined): void => {
  expect(run).toThrow(ParseError);
  expect(run).toThrow(expect.objectContaining({ reason: 'font-invalid', offset }));
};

const closure = (glyphs: ReadonlyArray<SyntheticGlyph>, roots: ReadonlyArray<number>): ReadonlyArray<number> => {
  const { internals, glyphCount } = read(glyphs);
  return glyphClosure(internals, glyphCount, roots);
};

// A chain in which glyph k places glyph k − 1, so glyph k nests k − 1 levels of composites above the simple glyph 1.
const chain = (top: number): Array<SyntheticGlyph> => [
  box(500),
  box(500),
  ...Array.from({ length: top - 1 }, (_, index): SyntheticGlyph => ({ advance: 500, components: [{ glyph: index + 1 }] })),
];

// `done` when the call returns, or the reason of the ResourceLimitError it throws; any other error fails the test.
const outcome = (run: () => object | undefined, done: string): string => {
  try {
    run();
    return done;
  } catch (error: unknown) {
    if (error instanceof ResourceLimitError) {
      return error.reason;
    }
    throw error;
  }
};

describe('glyphClosure', () => {
  it('keeps the root glyphs and glyph 0, sorted, and leaves out glyphs nothing reaches', () => {
    expect(closure([box(500), box(600), box(700), box(800)], [3, 1])).toStrictEqual([0, 1, 3]);
  });

  it('reads each component record by its flags, so a record of every size leads to the glyph it names', () => {
    // A record read with the wrong size would take the next record's glyph index from the wrong bytes.
    const glyphs: Array<SyntheticGlyph> = [
      box(500),
      box(510),
      box(520),
      box(530),
      box(540),
      box(550),
      {
        advance: 600,
        components: [
          { glyph: 1, words: true, offset: [300, -300], transform: 'two-by-two' },
          { glyph: 2, transform: 'scale' },
          { glyph: 3, words: true, offset: [1, 2], transform: 'xy-scale' },
          { glyph: 4, offset: [-5, 7] },
        ],
        instructions: [0xb0, 0x00],
      },
      box(560),
    ];
    expect(closure(glyphs, [6])).toStrictEqual([0, 1, 2, 3, 4, 6]);
  });

  it('expands a component shared by several composites once and follows nested composites', () => {
    const glyphs: Array<SyntheticGlyph> = [
      box(500),
      box(510),
      { advance: 600, components: [{ glyph: 1 }] },
      { advance: 600, components: [{ glyph: 1 }, { glyph: 2 }] },
      { advance: 600, components: [{ glyph: 3 }] },
      box(520),
    ];
    expect(closure(glyphs, [4, 2])).toStrictEqual([0, 1, 2, 3, 4]);
  });

  it('refuses a composite that places itself through another glyph, naming the record that closes the cycle', () => {
    const glyphs: Array<SyntheticGlyph> = [box(500), { advance: 600, components: [{ glyph: 2 }] }, { advance: 600, components: [{ glyph: 1 }] }];
    const { internals, glyphCount, offsets } = read(glyphs);
    expect(() => glyphClosure(internals, glyphCount, [1])).toThrow(ParseError);
    expect(() => glyphClosure(internals, glyphCount, [1])).toThrow(expect.objectContaining({ reason: 'font-invalid', offset: (offsets[2] ?? 0) + 10 }));
  });

  it('refuses a composite that places itself', () => {
    const { internals, glyphCount, offsets } = read([box(500), { advance: 600, components: [{ glyph: 1 }] }]);
    expect(() => glyphClosure(internals, glyphCount, [1])).toThrow(ParseError);
    expect(() => glyphClosure(internals, glyphCount, [1])).toThrow(expect.objectContaining({ reason: 'font-invalid', offset: (offsets[1] ?? 0) + 10 }));
  });

  it('refuses a component glyph ID at numGlyphs and accepts the one below it', () => {
    expect(closure([box(500), box(510), { advance: 600, components: [{ glyph: 3 }] }, box(520)], [2])).toStrictEqual([0, 2, 3]);
    const { internals, glyphCount, offsets } = read([box(500), box(510), { advance: 600, components: [{ glyph: 4 }] }, box(520)]);
    expectInvalid(() => glyphClosure(internals, glyphCount, [2]), (offsets[2] ?? 0) + 10);
  });

  it(`accepts composites nested ${String(MAX_SUBSET_COMPONENT_DEPTH)} deep and refuses one more level`, () => {
    expect(MAX_SUBSET_COMPONENT_DEPTH).toBe(32);
    expect(closure(chain(33), [33])).toHaveLength(34);
    const { internals, glyphCount } = read(chain(34));
    expect(() => glyphClosure(internals, glyphCount, [34])).toThrow(ResourceLimitError);
    expect(() => glyphClosure(internals, glyphCount, [34])).toThrow(expect.objectContaining({ reason: 'glyph-component-depth' }));
  });

  it.for([
    { levels: 17, subset: 'embedded', outline: 'read' },
    { levels: 18, subset: 'embedded', outline: 'glyph-outline-depth' },
    { levels: 32, subset: 'embedded', outline: 'glyph-outline-depth' },
    { levels: 33, subset: 'glyph-component-depth', outline: 'glyph-outline-depth' },
  ])('gives $subset for the subset and $outline for the outline of a glyph of $levels levels of composites, itself included', ({ levels, subset, outline }) => {
    const { font, internals, glyphCount } = read(chain(levels + 1));
    expect({
      subset: outcome(() => glyphClosure(internals, glyphCount, [levels + 1]), 'embedded'),
      outline: outcome(() => font.glyphOutline(levels + 1), 'read'),
    }).toStrictEqual({ subset, outline });
  });

  it('counts the depth of a component reached first by a shorter path', () => {
    // Glyph 32 nests 31 levels; glyph 33 places it (32 levels), and glyph 34 places glyph 32 directly before placing glyph 33, so it nests 33.
    const glyphs = [...chain(32), { advance: 600, components: [{ glyph: 32 }] }, { advance: 600, components: [{ glyph: 32 }, { glyph: 33 }] }];
    expect(closure(glyphs, [33])).toHaveLength(34);
    const { internals, glyphCount } = read(glyphs);
    expect(() => glyphClosure(internals, glyphCount, [34])).toThrow(ResourceLimitError);
    expect(() => glyphClosure(internals, glyphCount, [34])).toThrow(expect.objectContaining({ reason: 'glyph-component-depth' }));
  });

  it("reads records within the glyph's own loca range, not up to the end of glyf", () => {
    // A composite header and a record of ARG_1_AND_2_ARE_WORDS (8 bytes), cut to 7, then a glyph after it whose bytes a reader bounded by glyf would take.
    const header = [0xff, 0xff, 0, 0, 0, 0, 0, 0, 0, 0];
    const record = [0x00, 0x03, 0x00, 0x01, 0x00, 0x05, 0x00, 0x06];
    const whole: SyntheticGlyph = { advance: 600, data: [...header, ...record] };
    expect(closure([box(500), box(510), whole, box(520)], [2])).toStrictEqual([0, 1, 2]);
    const cut: SyntheticGlyph = { advance: 600, data: [...header, ...record.slice(0, 7)] };
    const { internals, glyphCount, offsets } = read([box(500), box(510), cut, box(520)]);
    expectInvalid(() => glyphClosure(internals, glyphCount, [2]), (offsets[2] ?? 0) + 10);
  });

  it('refuses a composite whose WE_HAVE_INSTRUCTIONS record is not followed by the instruction length and instructions within the glyph', () => {
    // A header, then one record of WE_HAVE_INSTRUCTIONS and ARGS_ARE_XY_VALUES placing glyph 1 with byte offsets, then what follows it.
    const record = [0xff, 0xff, 0, 0, 0, 0, 0, 0, 0, 0, 0x01, 0x02, 0x00, 0x01, 0x00, 0x00];
    const glyphs = (tail: ReadonlyArray<number>): Array<SyntheticGlyph> => [box(500), box(510), { advance: 600, data: [...record, ...tail] }, box(520)];
    expect(closure(glyphs([0, 2, 0xb0, 0x00]), [2])).toStrictEqual([0, 1, 2]);
    expect(closure(glyphs([0, 0]), [2])).toStrictEqual([0, 1, 2]);
    const cut = read(glyphs([0, 2, 0xb0]));
    expectInvalid(() => glyphClosure(cut.internals, cut.glyphCount, [2]), (cut.offsets[2] ?? 0) + 16);
    const missing = read(glyphs([0]));
    expectInvalid(() => glyphClosure(missing.internals, missing.glyphCount, [2]), (missing.offsets[2] ?? 0) + 16);
  });

  it('refuses a glyph shorter than its 10-byte header and accepts an empty one', () => {
    expect(closure([box(500), { advance: 0 }], [1])).toStrictEqual([0, 1]);
    const { internals, glyphCount, offsets } = read([box(500), { advance: 600, data: [0, 1, 0, 0, 0, 0, 0, 0, 0] }]);
    const short = (): Array<number> => glyphClosure(internals, glyphCount, [1]);
    expect(short).toThrow(ParseError);
    expect(short).toThrow(expect.objectContaining({ reason: 'font-truncated', offset: offsets[1] }));
    // Glyph 0 is checked whichever glyphs are the roots.
    expect(() => closure([{ advance: 600, data: [0, 1, 0, 0, 0, 0, 0, 0, 0] }, box(500)], [1])).toThrow(
      expect.objectContaining({ reason: 'font-truncated', offset: 0 }),
    );
  });
});
