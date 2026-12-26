import type { TestObject } from '../testing/pdfBuilder.ts';
import type { TestPage } from '../testing/textPdf.ts';
import type { DrawEvent } from './contentEvents.ts';
import type { InterpretOptions } from './interpretOptions.ts';

import { describe, expect, it } from 'vitest';

import { inOperation } from '../testing/inOperation.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdf } from '../testing/textPdf.ts';

import { ownPaintAlpha, paintAlpha } from './contentEvents.ts';
import { interpretPage } from './interpreter.ts';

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
    expect(events.map(event => event.kind)).toStrictEqual(['clip', 'begin-soft-mask', 'clip', 'paint', 'end-soft-mask', 'paint', 'drop-soft-mask']);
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
    expect(events.map(event => event.kind)).toStrictEqual(['clip', 'begin-soft-mask', 'end-soft-mask', 'drop-soft-mask']);
    const [pageClip, begin] = events;
    expect(pageClip?.kind === 'clip' && begin?.kind === 'begin-soft-mask' && [begin.clip === pageClip.clip, begin.state.ctm]).toStrictEqual([
      true,
      [2, 0, 0, 2, 0, 0],
    ]);
  });
});

// Each event as its sequence, its kind and, for a soft mask's begin, the object number of its group; an end or a drop names the begin it closes.
const eventText = (event: DrawEvent): string => {
  switch (event.kind) {
    case 'paint':
    case 'clip':
    case 'begin-group':
    case 'begin-tiling': {
      return `${String(event.sequence)} ${event.kind}`;
    }
    case 'begin-soft-mask': {
      return `${String(event.sequence)} begin-soft-mask ${String(event.mask.group?.objectNumber)}`;
    }
    default: {
      return `${String(event.sequence)} ${event.kind} ${String(event.begin)}`;
    }
  }
};

// Mask groups 110, 111 and 112 without a BBox, so that each draws one paint and no clip.
const MASKS: ReadonlyArray<TestObject> = [
  form(110, '/Group<</S/Transparency>>', '0 0 1 1 re f'),
  form(111, '/Group<</S/Transparency>>', '0 0 2 2 re f'),
  form(112, '/Group<</S/Transparency>>', '0 0 3 3 re f'),
  // A soft mask dictionary written as a stream.
  { number: 113, body: streamBody('/S/Luminosity/G 111 0 R', '') },
  { number: 114, body: streamBody('/Type/XObject/Subtype/Form/Group<</S/Transparency>>/Filter/FlateDecode', 'not deflated') },
];

const GRAPHICS_STATES =
  '/A<</SMask<</S/Luminosity/G 110 0 R>>>>/B<</SMask<</S/Alpha/G 111 0 R>>>>/C<</SMask<</S/Luminosity/G 112 0 R>>>>/N<</SMask/None>>/H<</ca 0.5>>/S<</SMask 113 0 R>>/U<</SMask<</S/Luminosity/G 114 0 R>>>>/X<</SMask<</S/Luminosity/G 7>>>>';

const maskEvents = (
  content: string,
  objects: ReadonlyArray<TestObject> = [],
  resources = '',
  page: Partial<TestPage> = {},
  options: InterpretOptions = {},
): Array<string> =>
  drawRun({ content, resources: `/ExtGState<<${GRAPHICS_STATES}>>${resources}`, ...page }, [...MASKS, ...objects], options).map(event => eventText(event));

// The begin, paint and end of mask group 110, 111 or 112 drawn from `sequence`.
const built = (sequence: number, group: number): Array<string> => [
  `${String(sequence)} begin-soft-mask ${String(group)}`,
  `${String(sequence + 1)} paint`,
  `${String(sequence + 2)} end-soft-mask ${String(sequence)}`,
];

// 8.4.4 and Table 58: q saves the soft mask with the rest of the state, Q restores it, and gs replaces it.
describe('drop-soft-mask', () => {
  it('keeps a mask that a saved state holds, and drops the one set after q at Q and the page mask at the end of the page', () => {
    expect(maskEvents('/A gs q /B gs Q 0 0 9 9 re f')).toStrictEqual([
      ...built(0, 110),
      ...built(3, 111),
      '6 drop-soft-mask 3',
      '7 paint',
      '8 drop-soft-mask 0',
    ]);
  });

  it('gives no drop at a Q that restores a state holding the same mask', () => {
    expect(maskEvents('/A gs q 0 0 1 1 re f Q 0 0 9 9 re f')).toStrictEqual([...built(0, 110), '3 paint', '4 paint', '5 drop-soft-mask 0']);
  });

  it('drops the inner mask at the inner Q and the outer one at the outer Q of nested q and Q', () => {
    expect(maskEvents('q /A gs q /B gs Q 0 0 9 9 re f Q 0 0 9 9 re f')).toStrictEqual([
      ...built(0, 110),
      ...built(3, 111),
      '6 drop-soft-mask 3',
      '7 paint',
      '8 drop-soft-mask 0',
      '9 paint',
    ]);
  });

  it('drops the masks of the current state and of the states q saved and Q never restored when the page ends, innermost first', () => {
    // Three masks, so that the order of the drops tells the current state's mask, then the innermost saved one, then the outermost: begins 6, 3 and 0.
    expect(maskEvents('/A gs q /B gs q /C gs')).toStrictEqual([
      ...built(0, 110),
      ...built(3, 111),
      ...built(6, 112),
      '9 drop-soft-mask 6',
      '10 drop-soft-mask 3',
      '11 drop-soft-mask 0',
    ]);
  });

  it('drops a mask once when the page ends, though the current state and two states q saved and Q never restored all hold it', () => {
    expect(maskEvents('/A gs q q')).toStrictEqual([...built(0, 110), '3 drop-soft-mask 0']);
  });

  it('drops a mask set inside q at the Q that restores the state without it', () => {
    expect(maskEvents('q /A gs Q 0 0 9 9 re f')).toStrictEqual([...built(0, 110), '3 drop-soft-mask 0', '4 paint']);
  });

  it('drops a mask gs replaces at the same level before the begin of its successor', () => {
    expect(maskEvents('/A gs /B gs')).toStrictEqual([...built(0, 110), '3 drop-soft-mask 0', ...built(4, 111), '7 drop-soft-mask 4']);
  });

  it('drops a mask gs replaces inside q, and keeps the one q saved until the page ends', () => {
    expect(maskEvents('/A gs q /B gs /C gs Q')).toStrictEqual([
      ...built(0, 110),
      ...built(3, 111),
      '6 drop-soft-mask 3',
      ...built(7, 112),
      '10 drop-soft-mask 7',
      '11 drop-soft-mask 0',
    ]);
  });

  it('drops a mask replaced by a soft mask dictionary written as a stream', () => {
    expect(maskEvents('/A gs /S gs')).toStrictEqual([...built(0, 110), '3 drop-soft-mask 0', ...built(4, 111), '7 drop-soft-mask 4']);
  });

  it('drops a mask SMask /None removes, and nothing for a gs that leaves the mask as it is', () => {
    expect(maskEvents('/A gs /H gs 0 0 9 9 re f /N gs 0 0 9 9 re f /N gs')).toStrictEqual([...built(0, 110), '3 paint', '4 drop-soft-mask 0', '5 paint']);
  });

  it('gives no drop at a Q with no saved state', () => {
    expect(maskEvents('/A gs Q 0 0 9 9 re f')).toStrictEqual([...built(0, 110), '3 paint', '4 drop-soft-mask 0']);
  });

  it('drops a mask whose group cannot be decoded, which has a begin and an end with nothing between them', () => {
    expect(maskEvents('/U gs /A gs')).toStrictEqual([
      '0 begin-soft-mask 114',
      '1 end-soft-mask 0',
      '2 drop-soft-mask 0',
      ...built(3, 110),
      '6 drop-soft-mask 3',
    ]);
  });

  it('gives neither a begin nor a drop for a mask whose group is not a stream, and drops the mask it replaces', () => {
    expect(maskEvents('/A gs /X gs 0 0 9 9 re f /B gs')).toStrictEqual([
      ...built(0, 110),
      '3 drop-soft-mask 0',
      '4 paint',
      ...built(5, 111),
      '8 drop-soft-mask 5',
    ]);
  });

  it('drops a mask a form sets at the end of the form, and keeps the mask the form inherits and replaces', () => {
    expect(
      maskEvents(
        '/A gs /F Do 0 0 9 9 re f',
        [form(120, '/Resources<</ExtGState<</B<</SMask<</S/Alpha/G 111 0 R>>>>>>>>', '/B gs 0 0 8 8 re f')],
        '/XObject<</F 120 0 R>>',
      ),
    ).toStrictEqual([...built(0, 110), ...built(3, 111), '6 paint', '7 drop-soft-mask 3', '8 paint', '9 drop-soft-mask 0']);
  });

  it('gives no drop at the end of a form or glyph procedure for the mask it inherits', () => {
    expect(
      maskEvents(
        '/A gs /F Do BT /T3 10 Tf (a) Tj ET 0 0 9 9 re f',
        [
          form(120, '', '0 0 8 8 re f'),
          {
            number: 121,
            body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 122 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]>>',
          },
          { number: 122, body: streamBody('', '1000 0 d0 0 0 500 700 re f') },
        ],
        '/XObject<</F 120 0 R>>/Font<</T3 121 0 R>>',
      ),
    ).toStrictEqual([...built(0, 110), '3 paint', '4 paint', '5 paint', '6 drop-soft-mask 0']);
  });

  it('drops the masks a form leaves in its state and the states it saved when it ends, and keeps the one it inherits', () => {
    expect(
      maskEvents(
        '/A gs /F Do 0 0 9 9 re f',
        [form(120, '/Resources<</ExtGState<</B<</SMask<</S/Alpha/G 111 0 R>>>>/C<</SMask<</S/Alpha/G 112 0 R>>>>>>>>', 'q /B gs q /C gs 0 0 8 8 re f')],
        '/XObject<</F 120 0 R>>',
      ),
    ).toStrictEqual([
      ...built(0, 110),
      ...built(3, 111),
      ...built(6, 112),
      '9 paint',
      '10 drop-soft-mask 6',
      '11 drop-soft-mask 3',
      '12 paint',
      '13 drop-soft-mask 0',
    ]);
  });

  it('drops a mask a transparency group sets before the group ends', () => {
    expect(
      maskEvents(
        '/A gs /G Do',
        [form(120, '/Group<</S/Transparency>>/Resources<</ExtGState<</B<</SMask<</S/Alpha/G 111 0 R>>>>>>>>', '/B gs 0 0 8 8 re f')],
        '/XObject<</G 120 0 R>>',
      ),
    ).toStrictEqual([...built(0, 110), '3 begin-group', ...built(4, 111), '7 paint', '8 drop-soft-mask 4', '9 end-group 3', '10 drop-soft-mask 0']);
  });

  it('drops a mask a glyph procedure sets when the procedure ends, for each glyph', () => {
    expect(
      maskEvents(
        'BT /T3 10 Tf (aa) Tj ET',
        [
          {
            number: 120,
            body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 121 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]/Resources<</ExtGState<</B<</SMask<</S/Alpha/G 111 0 R>>>>>>>>>>',
          },
          { number: 121, body: streamBody('', '1000 0 d0 /B gs 0 0 500 700 re f') },
        ],
        '/Font<</T3 120 0 R>>',
      ),
    ).toStrictEqual([...built(0, 111), '3 paint', '4 drop-soft-mask 0', ...built(5, 111), '8 paint', '9 drop-soft-mask 5']);
  });

  it('drops a mask a tiling cell sets before the cell ends', () => {
    expect(
      maskEvents(
        '/Pattern cs /P scn 0 0 30 30 re f',
        [
          {
            number: 120,
            body: streamBody(
              '/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<</ExtGState<</B<</SMask<</S/Alpha/G 111 0 R>>>>>>>>',
              '/B gs 0 0 5 5 re f',
            ),
          },
        ],
        '/Pattern<</P 120 0 R>>',
      ),
    ).toStrictEqual(['0 paint', '1 begin-tiling', '2 clip', ...built(3, 111), '6 paint', '7 drop-soft-mask 3', '8 end-tiling 1']);
  });

  it('drops the page mask before the annotations, and a mask an appearance sets before the appearance group ends', () => {
    expect(
      maskEvents(
        '/A gs',
        [
          { number: 120, body: '<</Type/Annot/Subtype/Square/Rect[0 0 20 10]/F 4/AP<</N 121 0 R>>>>' },
          form(121, '/Group<</S/Transparency>>/Resources<</ExtGState<</B<</SMask<</S/Alpha/G 111 0 R>>>>>>>>', '/B gs 0 0 20 10 re f'),
        ],
        '',
        { entries: '/Annots[120 0 R]' },
        { annotations: 'printable' },
      ),
    ).toStrictEqual([...built(0, 110), '3 drop-soft-mask 0', '4 begin-group', ...built(5, 111), '8 paint', '9 drop-soft-mask 5', '10 end-group 4']);
  });

  it('drops a mask set inside a mask group before that group ends, and the outer mask when the page ends', () => {
    expect(
      maskEvents(
        '/M gs',
        [form(120, '/Group<</S/Transparency>>/Resources<</ExtGState<</A<</SMask<</S/Luminosity/G 110 0 R>>>>>>>>', '/A gs 0 0 8 8 re f')],
        '',
        {
          resources: `/ExtGState<<${GRAPHICS_STATES}/M<</SMask<</S/Alpha/G 120 0 R>>>>>>`,
        },
      ),
    ).toStrictEqual(['0 begin-soft-mask 120', ...built(1, 110), '4 paint', '5 drop-soft-mask 1', '6 end-soft-mask 0', '7 drop-soft-mask 0']);
  });
});
