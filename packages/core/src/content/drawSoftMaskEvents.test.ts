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

describe('the state and clip of begin-soft-mask', () => {
  // 11.6.5.2: the group is drawn with its Matrix under the CTM in force at gs, in a context of its own, so its BBox clip has no parent; the clip in force at gs bounds what the mask applies to.
  it('gives the state the mask group starts in, whose clip is the group BBox node with no parent, and the clip in force at gs', () => {
    const events = drawRun(
      { content: 'q 2 0 0 2 5 5 cm 0 0 50 50 re W n /M gs 0 0 1 1 re f Q', resources: '/ExtGState<</M<</SMask<</S/Luminosity/G 110 0 R>>>>>>' },
      [form(110, '/BBox[0 0 10 10]/Matrix[1 0 0 1 3 4]/Group<</S/Transparency/CS/DeviceGray>>', '0.6 g 0 0 10 10 re f')],
    );
    expect(events.map(event => event.kind)).toStrictEqual(['clip', 'begin-soft-mask', 'clip', 'paint', 'end-soft-mask', 'paint']);
    const [pageClip, begin, boxClip, groupPaint, , pagePaint] = events;
    if (
      pageClip?.kind !== 'clip' ||
      begin?.kind !== 'begin-soft-mask' ||
      boxClip?.kind !== 'clip' ||
      groupPaint?.kind !== 'paint' ||
      pagePaint?.kind !== 'paint'
    ) {
      throw new Error('the events are not those expected');
    }
    expect([
      begin.clip === pageClip.clip,
      begin.state.drawClip === boxClip.clip,
      boxClip.clip.parent,
      groupPaint.event.state.drawClip === boxClip.clip,
    ]).toStrictEqual([true, true, undefined, true]);
    // The group's matrix [1 0 0 1 3 4] under the CTM [2 0 0 2 5 5]; Table 52 resets the soft mask and alpha the group starts with.
    expect([begin.state.ctm, begin.state.softMask, begin.state.fillAlpha]).toStrictEqual([[2, 0, 0, 2, 11, 13], undefined, 1]);
    expect(pagePaint.event.state.softMask === begin.mask && pagePaint.event.state.drawClip === pageClip.clip).toBe(true);
  });

  it('gives no clip when none is in force at gs', () => {
    const events = drawRun({ content: '/M gs', resources: '/ExtGState<</M<</SMask<</S/Alpha/G 110 0 R>>>>>>' }, [
      form(110, '/BBox[0 0 10 10]/Group<</S/Transparency>>', '0 0 10 10 re f'),
    ]);
    const begin = events.find(event => event.kind === 'begin-soft-mask');
    expect(begin?.kind === 'begin-soft-mask' && [begin.clip, begin.state.drawClip?.parent]).toStrictEqual([undefined, undefined]);
  });

  it('gives the begin and end of a mask group that cannot be decoded with nothing between them, and its state', () => {
    const events = drawRun({ content: 'q 0 0 50 50 re W n /M gs Q', resources: '/ExtGState<</M<</SMask<</S/Luminosity/G 110 0 R>>>>>>' }, [
      {
        number: 110,
        body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Matrix[2 0 0 2 0 0]/Group<</S/Transparency>>/Filter/FlateDecode', 'not deflated'),
      },
    ]);
    expect(events.map(event => event.kind)).toStrictEqual(['clip', 'begin-soft-mask', 'end-soft-mask']);
    const [pageClip, begin] = events;
    expect(pageClip?.kind === 'clip' && begin?.kind === 'begin-soft-mask' && [begin.clip === pageClip.clip, begin.state.ctm]).toStrictEqual([
      true,
      [2, 0, 0, 2, 0, 0],
    ]);
  });
});
