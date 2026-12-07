import type { TestObject } from '../testing/pdfBuilder.ts';
import type { TestPage } from '../testing/textPdf.ts';
import type { DrawEvent, InterpretOptions } from './interpreter.ts';

import { describe, expect, it } from 'vitest';

import { inOperation } from '../testing/inOperation.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdf } from '../testing/textPdf.ts';

import { interpretPage, ownPaintAlpha, paintAlpha } from './interpreter.ts';

const form = (number: number, dictionary: string, content: string): TestObject => ({
  number,
  body: streamBody(`/Type/XObject/Subtype/Form${dictionary}`, content),
});

const drawRun = (page: TestPage, objects: ReadonlyArray<TestObject> = [], options: InterpretOptions = {}): Array<DrawEvent> => {
  const document = textPdf({ pages: [page], objects });
  const events: Array<DrawEvent> = [];
  inOperation(() =>
    interpretPage(document, 0, {
      ...options,
      draw: event => {
        events.push(event);
      },
    }),
  );
  return events;
};

const paints = (events: ReadonlyArray<DrawEvent>): Array<Extract<DrawEvent, { readonly kind: 'paint' }>> =>
  events.flatMap(event => (event.kind === 'paint' ? [event] : []));

describe('ownPaintAlpha', () => {
  // ISO 32000-1:2008, 11.6.4.4: CA applies to strokes and ca to everything else; a group's own alpha is applied when its result is composited, not to its paints.
  it('gives the alpha constant of each space of a paint before the alpha of the groups enclosing it', () => {
    const events = drawRun({ content: '/H gs /G Do', resources: '/XObject<</G 110 0 R>>/ExtGState<</H<</ca 0.5/CA 0.9>>>>' }, [
      { number: 101, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/FirstChar 65/LastChar 65/Widths[667]>>' },
      form(
        110,
        '/BBox[0 0 100 100]/Group<</S/Transparency>>/Resources<</Font<</F1 101 0 R>>/ExtGState<</A<</ca 0.25/CA 0.75>>>>>>',
        '/A gs 0 0 10 10 re B 0 0 10 10 re f 0 0 10 10 re S BT /F1 12 Tf 2 Tr (A) Tj 1 Tr (A) Tj ET',
      ),
    ]);
    expect(
      paints(events).map(({ event }) => [event.kind, ownPaintAlpha(event, 0), ownPaintAlpha(event, 1), paintAlpha(event, 0), paintAlpha(event, 1)]),
    ).toStrictEqual([
      ['fill-stroke', 0.25, 0.75, 0.125, 0.375],
      ['fill', 0.25, 0.25, 0.125, 0.125],
      ['stroke', 0.75, 0.75, 0.375, 0.375],
      ['text', 0.25, 0.75, 0.125, 0.375],
      ['text', 0.75, 0.75, 0.375, 0.375],
    ]);
  });
});
