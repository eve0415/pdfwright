import type { CoverEvent } from '../../content/contentEvents.ts';
import type { TextPlates } from '../../content/plates.ts';

import { describe, expect, it } from 'vitest';

import { Clip, rectanglePath } from '../../content/clip.ts';
import { ALL_PLATES, PROCESS_PLATES } from '../../content/plates.ts';
import { IDENTITY } from '../../number/matrix.ts';
import { inOperationOf } from '../../testing/inOperation.ts';

import { CoverIndex } from './coverIndex.ts';
import { coverTest, FillsBelow } from './coverTest.ts';

const [C, M, K] = [0b0001, 0b0010, 0b1000];
const BOUNDS = { left: 0, bottom: 0, right: 100, top: 100 };

type Fill = Pick<CoverEvent, 'inks' | 'replaces'> & Partial<Pick<CoverEvent, 'rectangle' | 'clip'>>;

const event = ({ inks, replaces, rectangle = [0, 0, 100, 100], clip = Clip.NONE }: Fill, sequence: number): CoverEvent => ({
  rectangle,
  clip,
  inks,
  replaces,
  sequence,
  context: { sources: [{ kind: 'page' }], colour: 'used' },
});

// Black text that overprints, and that does not.
const OVERPRINTED: TextPlates = { inks: K, replaces: K, changes: K, mixes: false };
const KNOCKED_OUT: TextPlates = { inks: K, replaces: ALL_PLATES, changes: ALL_PLATES, mixes: false };

// Fills that overprint, each on its one plate.
const cyan = { inks: C, replaces: C };
const magenta = { inks: M, replaces: M };
const black = { inks: K, replaces: K };

const TEXT_SEQUENCE = 50;

// Whether the text at sequence 50 is hidden at a point by the fills after it, given with those before it by their sequence.
const hidden = (plates: TextPlates, fills: Readonly<Record<number, Fill | undefined>>, [x, y]: readonly [number, number] = [50, 50]): boolean => {
  const events = Object.entries(fills).flatMap(([sequence, fill]) => (fill === undefined ? [] : [event(fill, Number(sequence))]));
  const index = new CoverIndex(BOUNDS, 1);
  for (const cover of events.filter(({ sequence }) => sequence > TEXT_SEQUENCE).toReversed()) {
    index.add(cover);
  }
  const count = events.filter(({ sequence }) => sequence < TEXT_SEQUENCE).length;
  return coverTest(plates, index, { below: new FillsBelow(events), count, bounds: () => BOUNDS })(x, y);
};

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
      expect([hidden(KNOCKED_OUT, below, [25, 20]), hidden(KNOCKED_OUT, below, [25, 60]), hidden(KNOCKED_OUT, below, [75, 20])]).toStrictEqual([
        false,
        true,
        true,
      ]);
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

  it('takes ink to show everywhere once the fills below glyphs have been compared 4,000,000 times', () => {
    const below = new FillsBelow(Array.from({ length: 2000 }, (_, sequence) => event({ inks: C, replaces: C, rectangle: [0, 0, 10, 10] }, sequence)));
    const away = { left: 20, bottom: 20, right: 30, top: 30 };
    const gap = (): boolean => below.gapsIn(KNOCKED_OUT, { count: 2000, bounds: away })(25, 25, C);
    const asked = Array.from({ length: 2001 }, gap);
    expect([asked.indexOf(true), asked.at(-1)]).toStrictEqual([2000, true]);
  });
});
