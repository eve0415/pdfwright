import type { FontModel } from '../../font/fontModel.ts';
import type { ReadSet } from '../../font/readSet.ts';

import { describe, expect, it } from 'vitest';

import { FontCache } from '../../font/fontCache.ts';
import { fontDocument } from '../../font/testing/fontDocument.ts';
import { pdfInteger, pdfReference } from '../../object/pdfObject.ts';
import { inOperation } from '../../testing/inOperation.ts';

import { ShownFonts } from './shownFonts.ts';

// Font 10 is a simple TrueType font; fonts 20 to 22 make a cache drop every other font; objects 30 to 32 are read by no font.
const LOADED_OBJECTS = [
  { number: 10, body: '<</Type/Font/Subtype/TrueType/BaseFont/Boxes/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 66/Widths[500 500]>>' },
  ...[20, 21, 22].map(number => ({ number, body: `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Pad[${'0 '.repeat(90_000)}]>>` })),
  ...[30, 31, 32].map(number => ({ number, body: '1' })),
];

type Load = 'a' | 'b' | 'c' | 'd';

// What `run` is given: a show of a load of font 10, and the objects a load read.
interface Shows {
  readonly show: (load: Load) => void;
  readonly reads: (load: Load) => ReadSet;
}

// Four loads of font 10, a to d, with an edit of object 30, 31 and 32 between one and the next: the intervals the shows `run` makes asked the edit history about, as the loads at their ends, and whether the font is still listed as a simple TrueType font.
const compared = (run: (shows: Shows) => void) =>
  inOperation(() => {
    const document = fontDocument(LOADED_OBJECTS);
    const { objects } = document;
    const cache = new FontCache(document, undefined, 'least-recently-used');
    const load = (): FontModel => cache.font(pdfReference(10, 0), '10.0');
    return objects.withEditHistory(changedBetween => {
      const loadAfterEdit = (edited: number): FontModel => {
        objects.set(pdfReference(edited, 0), pdfInteger(2));
        for (const number of [20, 21, 22]) {
          cache.font(pdfReference(number, 0), `${String(number)}.0`);
        }
        return load();
      };
      const loads = { a: load(), b: loadAfterEdit(30), c: loadAfterEdit(31), d: loadAfterEdit(32) };
      const labels = new Map(Object.entries(loads).map(([name, { loadRevision }]) => [loadRevision, name]));
      const asked: Array<string> = [];
      const fonts = new ShownFonts((earlier, later, read) => {
        asked.push(`${labels.get(earlier) ?? '?'}-${labels.get(later) ?? '?'}`);
        return changedBetween(earlier, later, read);
      });
      run({
        show: name => {
          fonts.compareShow(fonts.show(loads[name], true), loads[name], true);
        },
        reads: name => {
          const { reads } = loads[name];
          if (reads === undefined) {
            throw new Error('the cache records no reads');
          }
          return reads;
        },
      });
      return { asked, simpleTrueType: fonts.fonts().map(font => font.simpleTrueType) };
    });
  });

describe('the edits asked about for loads of a font shown again', () => {
  it('asks once for each load, however often shows of loads that read different objects alternate', () => {
    expect(
      compared(({ show, reads }) => {
        reads('b').add(40);
        reads('c').add(50);
        for (const load of ['a', 'b', 'c', 'b', 'c', 'a', 'b', 'c'] as const) {
          show(load);
        }
      }),
    ).toStrictEqual({ asked: ['a-b', 'a-c'], simpleTrueType: [true] });
  });

  it.each<{ order: ReadonlyArray<Load>; asked: ReadonlyArray<string> }>([
    { order: ['a', 'b', 'c', 'd'], asked: ['a-b', 'b-c', 'c-d'] },
    { order: ['a', 'c', 'b', 'd'], asked: ['a-c', 'c-d'] },
    { order: ['d', 'c', 'b', 'a'], asked: ['c-d', 'b-c', 'a-b'] },
    { order: ['b', 'd', 'a', 'c'], asked: ['b-d', 'a-b'] },
  ])('asks only about the part of the interval no earlier load that read the same objects covered, for loads shown as $order', ({ order, asked }) => {
    expect(
      compared(({ show }) => {
        for (const load of order) {
          show(load);
        }
      }),
    ).toStrictEqual({ asked, simpleTrueType: [true] });
  });

  it.each<Load>(['a', 'b'])('asks again about a load compared before once load %s has read another object, here one edited between the two', grown => {
    expect(
      compared(({ show, reads }) => {
        show('a');
        show('b');
        reads(grown).add(30);
        show('b');
      }),
    ).toStrictEqual({ asked: ['a-b', 'a-b'], simpleTrueType: [false] });
  });

  it.each<Load>(['a', 'c'])(
    'asks about the whole interval when load %s has read an object that the loads compared before had not, here one edited in the part they covered',
    grown => {
      expect(
        compared(({ show, reads }) => {
          show('a');
          show('b');
          reads(grown).add(30);
          show('c');
        }),
      ).toStrictEqual({ asked: ['a-b', 'a-c'], simpleTrueType: [false] });
    },
  );

  it('asks nothing more once the evidence is withheld', () => {
    expect(
      compared(({ show, reads }) => {
        reads('b').add(30);
        for (const load of ['a', 'b', 'c', 'd'] as const) {
          show(load);
        }
      }),
    ).toStrictEqual({ asked: ['a-b'], simpleTrueType: [false] });
  });
});
