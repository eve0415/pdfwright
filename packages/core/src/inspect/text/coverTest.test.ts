import type { CoverEvent } from '../../content/contentEvents.ts';
import type { PlateGroup } from '../../content/graphicsState.ts';
import type { TextPlates } from '../../content/plates.ts';

import { describe, expect, it } from 'vitest';

import { Clip, rectanglePath } from '../../content/clip.ts';
import { ALL_PLATES, PROCESS_PLATES } from '../../content/plates.ts';
import { IDENTITY } from '../../number/matrix.ts';
import { inOperationOf } from '../../testing/inOperation.ts';

import { CoverIndex } from './coverIndex.ts';
import { coverTest, FillsBelow } from './coverTest.ts';

const [C, M, K] = [0b0001, 0b0010, 0b1000];
const SPOT = 0b10_0000;
const BOUNDS = { left: 0, bottom: 0, right: 100, top: 100 };

type Fill = Pick<CoverEvent, 'inks' | 'replaces'> & Partial<Pick<CoverEvent, 'rectangle' | 'clip' | 'group'>>;

const event = ({ inks, replaces, rectangle = [0, 0, 100, 100], clip = Clip.NONE, group }: Fill, sequence: number): CoverEvent => ({
  rectangle,
  clip,
  inks,
  replaces,
  group,
  sequence,
  context: { sources: [{ kind: 'page' }], colour: 'used' },
});

const group = (begin: number, entries: Partial<PlateGroup> = {}): PlateGroup => ({
  parent: undefined,
  begin,
  isolated: false,
  knockout: false,
  blendMode: 'Normal',
  additive: false,
  converted: false,
  ...entries,
});

// Black text that overprints, and that does not.
const OVERPRINTED: TextPlates = { inks: K, replaces: K, changes: K, mixes: false };
const KNOCKED_OUT: TextPlates = { inks: K, replaces: ALL_PLATES, changes: ALL_PLATES, mixes: false };

// Fills that overprint, each on its one plate.
const cyan = { inks: C, replaces: C };
const magenta = { inks: M, replaces: M };
const black = { inks: K, replaces: K };

const TEXT_SEQUENCE = 50;

// Whether the text at sequence 50, in a group or none, is hidden at a point by the fills after it, given with those before it by their sequence.
const hidden = (
  plates: TextPlates,
  fills: Readonly<Record<number, Fill | undefined>>,
  around?: PlateGroup,
  [x, y]: readonly [number, number] = [50, 50],
): boolean => {
  const events = Object.entries(fills).flatMap(([sequence, fill]) => (fill === undefined ? [] : [event(fill, Number(sequence))]));
  const index = new CoverIndex(BOUNDS, 1);
  for (const cover of events.filter(({ sequence }) => sequence > TEXT_SEQUENCE).toReversed()) {
    index.add(cover);
  }
  index.enter(TEXT_SEQUENCE);
  const count = events.filter(({ sequence }) => sequence < TEXT_SEQUENCE).length;
  return coverTest({ plates, group: around }, index, { below: new FillsBelow(events), count, bounds: () => BOUNDS })(x, y);
};

// Whether text on a cyan panel under a tint of black is hidden in a group composited in a blend mode, where it knocks out and where it overprints.
const inGroupOf = (blendMode: string, entries: Partial<PlateGroup> = {}): ReadonlyArray<boolean> =>
  [KNOCKED_OUT, OVERPRINTED].map(plates => hidden(plates, { 40: cyan, 60: black }, group(45, { blendMode, ...entries })));

describe('cover test', () => {
  it('needs the plates the text puts ink on, and those it changes where the last fill below shows ink', () => {
    expect([
      hidden(OVERPRINTED, {}),
      hidden(OVERPRINTED, { 60: cyan }),
      hidden(OVERPRINTED, { 40: cyan, 60: black }),
      hidden(KNOCKED_OUT, { 60: black }),
      hidden(KNOCKED_OUT, { 40: cyan, 60: black }),
      hidden(KNOCKED_OUT, { 40: cyan, 60: black, 70: cyan }),
      // White over the cyan, and then magenta over the white.
      hidden(KNOCKED_OUT, { 30: cyan, 40: { inks: 0, replaces: ALL_PLATES }, 60: black }),
      hidden(KNOCKED_OUT, { 30: cyan, 40: { inks: 0, replaces: ALL_PLATES }, 45: magenta, 60: black }),
      hidden(KNOCKED_OUT, { 40: cyan, 60: { inks: 0, replaces: ALL_PLATES } }),
    ]).toStrictEqual([false, false, true, true, false, true, true, false, true]);
  });

  it(
    'reads the fills below at the point asked about, inside their clips',
    inOperationOf(() => {
      const clip = Clip.NONE.intersect(rectanglePath([0, 0, 50, 100], IDENTITY), 'nonzero');
      const below = { 40: { inks: C, replaces: C, rectangle: [0, 0, 100, 40], clip } as const, 60: black };
      expect([
        hidden(KNOCKED_OUT, below, undefined, [25, 20]),
        hidden(KNOCKED_OUT, below, undefined, [25, 60]),
        hidden(KNOCKED_OUT, below, undefined, [75, 20]),
      ]).toStrictEqual([false, true, true]);
    }),
  );

  // Where a mode gives ink on a plate that neither the text nor the page has any on, the magenta and yellow of black in Difference over cyan.
  it('needs every plate the text changes over any ink where its blend mode mixes them', () => {
    const mixed = { ...KNOCKED_OUT, mixes: true };
    const cyanAndBlack = { inks: C | K, replaces: C | K };
    expect([
      hidden(KNOCKED_OUT, { 40: cyan, 60: cyanAndBlack }),
      hidden(mixed, { 40: cyan, 60: cyanAndBlack }),
      hidden(mixed, { 40: cyan, 60: { inks: PROCESS_PLATES, replaces: ALL_PLATES } }),
      hidden(mixed, { 60: cyanAndBlack }),
    ]).toStrictEqual([true, false, true, true]);
  });

  // ISO 32000-1:2008, 11.4.5 and 11.6.6.
  describe('of text in a group', () => {
    const isolated = group(45, { isolated: true });

    it('has text in an isolated group erase every plate below the group, but not those in it', () => {
      expect([
        hidden(OVERPRINTED, { 40: cyan, 60: black }, group(45)),
        hidden(OVERPRINTED, { 40: cyan, 60: black }, isolated),
        hidden(OVERPRINTED, { 60: black }, isolated),
        hidden(OVERPRINTED, { 40: cyan, 60: { inks: 0, replaces: PROCESS_PLATES } }, isolated),
        hidden(OVERPRINTED, { 47: { ...cyan, group: isolated }, 60: black }, isolated),
      ]).toStrictEqual([true, false, true, true, true]);
    });

    it('has no gap below an isolated group that another fill of the group makes opaque over or under the text', () => {
      const inside = { ...black, group: isolated };
      expect([
        hidden(OVERPRINTED, { 40: cyan, 60: inside }, isolated),
        hidden(OVERPRINTED, { 40: cyan, 47: { ...magenta, group: isolated }, 60: black }, isolated),
        // The fill in the group is beside the text, or in the group around it alone.
        hidden(OVERPRINTED, { 40: cyan, 55: { ...inside, rectangle: [0, 0, 10, 10] }, 60: black }, isolated),
        hidden(OVERPRINTED, { 40: cyan, 60: { ...black, group: isolated } }, group(48, { isolated: true, parent: isolated })),
        hidden(OVERPRINTED, { 46: { ...cyan, group: isolated }, 60: { ...black, group: isolated } }, group(48, { isolated: true, parent: isolated })),
      ]).toStrictEqual([true, true, false, true, false]);
    });

    it('has a knockout group erase the plates below it unless a fill of the group covers the text', () => {
      const knockout = group(45, { knockout: true });
      expect([
        hidden(OVERPRINTED, { 40: cyan, 60: black }, knockout),
        hidden(OVERPRINTED, { 40: cyan, 60: { ...black, group: knockout } }, knockout),
        hidden(KNOCKED_OUT, { 40: cyan, 60: { ...black, group: knockout } }, knockout),
      ]).toStrictEqual([false, true, false]);
    });

    it('has the blend mode a group is composited in keep the ink below the group, or change it, as that of text does', () => {
      expect(['Multiply', 'Darken', 'Lighten', 'Screen'].map(mode => [inGroupOf(mode), inGroupOf(mode, { isolated: true })])).toStrictEqual([
        [
          [true, false],
          [true, true],
        ],
        [
          [true, true],
          [true, true],
        ],
        [
          [false, true],
          [false, false],
        ],
        [
          [false, false],
          [false, false],
        ],
      ]);
    });

    it('has what fills in a group leave of text in it end on any process plate where the group is converted', () => {
      const converted = group(45, { isolated: true, additive: true, converted: true });
      const cyanAndBlack: TextPlates = { ...OVERPRINTED, inks: C | K };
      const inside = { ...black, group: converted };
      const gray = { inks: K, replaces: PROCESS_PLATES };
      expect([
        hidden(OVERPRINTED, { 60: black }, converted),
        hidden(OVERPRINTED, { 60: inside }, converted),
        hidden(cyanAndBlack, { 55: inside, 60: cyan }, converted),
        hidden(OVERPRINTED, { 60: gray }, converted),
        hidden(OVERPRINTED, { 60: black }, group(48, { isolated: true, parent: converted })),
      ]).toStrictEqual([false, true, false, true, false]);
    });

    it('has the ink of a fill below in a group that is converted on any process plate, unless the text is in that group', () => {
      const converted = group(35, { isolated: true, converted: true });
      const [below, after] = [
        { ...cyan, group: converted },
        { inks: C | K, replaces: C | K },
      ];
      expect([
        hidden(KNOCKED_OUT, { 40: below, 60: after }),
        hidden(KNOCKED_OUT, { 40: below, 60: { ...after, group: converted } }, converted),
        hidden(KNOCKED_OUT, { 40: cyan, 60: after }),
      ]).toStrictEqual([false, true, true]);
    });
  });

  it('has a fill in an isolated group replace every plate of the text and of the ink before the group', () => {
    const [before, after] = [group(35, { isolated: true }), group(55, { isolated: true })];
    const spot = { inks: SPOT, replaces: SPOT };
    expect([
      hidden(OVERPRINTED, { 60: { ...cyan, group: after } }),
      hidden(OVERPRINTED, { 60: { ...cyan, group: group(55) } }),
      hidden(KNOCKED_OUT, { 40: spot, 60: { ...cyan, group: after } }),
      // Magenta in a group over a cyan panel, below the text.
      hidden(KNOCKED_OUT, { 30: cyan, 40: { ...magenta, group: before }, 60: { inks: M | K, replaces: M | K } }),
      hidden(KNOCKED_OUT, { 30: cyan, 40: { ...magenta, group: group(35) }, 60: { inks: M | K, replaces: M | K } }),
      hidden(KNOCKED_OUT, { 30: cyan, 40: { ...magenta, rectangle: [0, 0, 10, 10], group: before }, 60: black }),
    ]).toStrictEqual([true, false, true, true, false, false]);
  });

  it('takes ink to show everywhere once the fills below glyphs have been compared 4,000,000 times', () => {
    const below = new FillsBelow(Array.from({ length: 2000 }, (_, sequence) => event({ inks: C, replaces: C, rectangle: [0, 0, 10, 10] }, sequence)));
    const away = { left: 20, bottom: 20, right: 30, top: 30 };
    const later = new CoverIndex(BOUNDS, 1);
    const gap = (): boolean => below.gapsIn({ plates: KNOCKED_OUT, group: undefined }, later, { count: 2000, bounds: away })(25, 25, C);
    const asked = Array.from({ length: 2001 }, gap);
    expect([asked.indexOf(true), asked.at(-1)]).toStrictEqual([2000, true]);
  });
});
