import { describe, expect, it } from 'vitest';

import { interpretPage } from '../../content/interpreter.ts';
import { internalsOf } from '../../document/documentInternals.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { pdfReference } from '../../object/pdfObject.ts';
import { inOperation } from '../../testing/inOperation.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';

import { RenderColours } from './renderColour.ts';

// Object 20, a Separation space that is drawn, and object 21, a Separation space whose tint transform, object 99, does not exist, so that it is refused.
const SPACES = textPdfBytes({
  pages: [{ content: '0 0 1 1 re f' }],
  objects: [
    { number: 20, body: '[/Separation/Spot/DeviceGray<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>]' },
    { number: 21, body: '[/Separation/Other/DeviceGray 99 0 R]' },
  ],
});

describe('the kept spaces, through held', () => {
  it('gives back every kept space as the spaces are dropped to make room, before the space that dropped them is taken', () => {
    const totals: Array<number> = [];
    let current = 0;
    const held = {
      reserve: (bytes: number): void => {
        current += bytes;
        totals.push(current);
      },
      release: (bytes: number): void => {
        current -= bytes;
        totals.push(current);
      },
    };
    const kinds = inOperation(() => {
      const internals = internalsOf(loadDocument(SPACES));
      if (internals === undefined) {
        throw new Error('the document has no internals');
      }
      // At a keptStateScaleBytes of 131,072 one space is kept, so keeping the refused space drops the drawn one.
      const colours = new RenderColours(internals, { keptStateScaleBytes: 131_072, held });
      const seen: Array<[string, number]> = [];
      interpretPage(internals, 0, {
        paint: event => {
          for (const number of [20, 21]) {
            const { kind } = colours.resolve(pdfReference(number, 0), event.resources, { name: () => String(number) });
            seen.push([kind, colours.keptBytes]);
          }
        },
      });
      return seen;
    });
    // The drawn space counts 5,207 bytes and the refused one 825; what is taken falls to 0 at the drop, before the refused space is taken.
    expect([kinds, totals]).toStrictEqual([
      [
        ['colour', 5207],
        ['unreadable', 825],
      ],
      [5207, 0, 825],
    ]);
  });
});
