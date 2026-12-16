import { describe, expect, it } from 'vitest';

import { interpretPage } from '../../content/interpreter.ts';
import { internalsOf } from '../../document/documentInternals.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { pdfReference } from '../../object/pdfObject.ts';
import { inOperation } from '../../testing/inOperation.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';

import { RenderColours } from './renderColour.ts';

// A stitching function of 85 Type 2 functions, whose 86 function objects count 264,192 bytes.
const STITCHING = `<</FunctionType 3/Domain[0 1]/Functions[${'<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>'.repeat(85)}]/Bounds[${Array.from({ length: 84 }, (_, bound) => String((bound + 1) / 85)).join(' ')}]/Encode[${'0 1 '.repeat(85)}]>>`;
// Object 20, a Separation space that is drawn, and object 21, a Separation space whose tint transform, object 60, counts past what the kept spaces may count, so that it is refused.
const SPACES = textPdfBytes({
  pages: [{ content: '0 0 1 1 re f' }],
  objects: [
    { number: 20, body: '[/Separation/Spot/DeviceGray<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>]' },
    { number: 21, body: '[/Separation/Big/DeviceGray 60 0 R]' },
    { number: 60, body: STITCHING },
  ],
});

describe('the kept spaces, through held', () => {
  it('gives back every kept space as the spaces are dropped to make room for a space whose build is then refused, keeping nothing', () => {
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
      // At a keptStateScaleBytes of 262,144 the kept spaces and a space being built count at most 131,072 bytes together, so the drawn space is dropped to make room for the refused one, whose tint transform alone counts past that bound.
      const colours = new RenderColours(internals, { keptStateScaleBytes: 262_144, held });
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
    // The drawn space counts 5,207 bytes, all given back at the drop, and the refused space counts nothing.
    expect([kinds, totals]).toStrictEqual([
      [
        ['colour', 5207],
        ['unreadable', 0],
      ],
      [5207, 0],
    ]);
  });
});
