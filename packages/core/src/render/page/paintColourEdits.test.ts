import type { PaintEvent } from '../../content/contentEvents.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';

import { describe, expect, it } from 'vitest';

import { interpretPage } from '../../content/interpreter.ts';
import { internalsOf } from '../../document/documentInternals.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { pdfReference } from '../../object/pdfObject.ts';
import { inOperation } from '../../testing/inOperation.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { RenderColours } from '../colour/renderColour.ts';

import { PaintColours } from './paintColour.ts';

// At a keptStateScaleBytes of 524,288 one space may count 262,144 bytes.
const SCALE_BYTES = 524_288;
// A stitching function of 85 Type 2 functions, whose 86 function objects count 264,192 bytes, past that bound.
const STITCHING = `<</FunctionType 3/Domain[0 1]/Functions[${'<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>'.repeat(85)}]/Bounds[${Array.from({ length: 84 }, (_, bound) => String((bound + 1) / 85)).join(' ')}]/Encode[${'0 1 '.repeat(85)}]>>`;
// Object 20, a Separation space refused for its tint transform, object 60; object 21, a Separation space that is drawn.
const SPOTS: ReadonlyArray<TestObject> = [
  { number: 20, body: '[/Separation/Big/DeviceGray 60 0 R]' },
  { number: 60, body: STITCHING },
  { number: 21, body: '[/Separation/Small/DeviceGray<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>]' },
];

describe('a colour space refused for what it counts, remembered by its reference', () => {
  it('is not given the reference of a paint read before an edit that pointed it at another space', () => {
    const kinds = inOperation(() => {
      const internals = internalsOf(
        loadDocument(textPdfBytes({ pages: [{ resources: '/ColorSpace<</R 20 0 R>>', content: '/R cs 0.5 scn 0 0 1 1 re f' }], objects: SPOTS })),
      );
      if (internals === undefined) {
        throw new Error('the document has no internals');
      }
      const paints = new PaintColours(new RenderColours(internals, { keptStateScaleBytes: SCALE_BYTES }), internals, () => undefined);
      const events: Array<PaintEvent> = [];
      interpretPage(internals, 0, {
        paint: event => {
          events.push(event);
        },
      });
      const replacement = internals.objects.deref(pdfReference(21, 0));
      if (replacement !== undefined) {
        internals.objects.set(pdfReference(20, 0), replacement);
      }
      // The paint read before the edit gives the space it read, refused, but not its reference, which now names the space drawn.
      const found = events.map(event => paints.spaceOf(event, 0)?.kind ?? 'none');
      interpretPage(internals, 0, {
        paint: event => {
          found.push(paints.spaceOf(event, 0)?.kind ?? 'none');
        },
      });
      return found;
    });
    expect(kinds).toStrictEqual(['unreadable', 'colour']);
  });
});
