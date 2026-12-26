import type { TestObject } from '../testing/pdfBuilder.ts';
import type { TestPage } from '../testing/textPdf.ts';
import type { DrawEvent } from './contentEvents.ts';
import type { InterpretOptions } from './interpretOptions.ts';

import { describe, expect, it } from 'vitest';

import { ParseError } from '../error/parseError.ts';
import { inOperation } from '../testing/inOperation.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdf } from '../testing/textPdf.ts';

import { interpretPage } from './interpreter.ts';

const form = (number: number, dictionary: string, content: string): TestObject => ({
  number,
  body: streamBody(`/Type/XObject/Subtype/Form${dictionary}`, content),
});

// Each draw event as its sequence and kind, with the begin event an end event closes and the corner of a path or clip, which tells the paths of these fixtures apart.
const eventText = (event: DrawEvent): string => {
  switch (event.kind) {
    case 'paint': {
      return `${String(event.sequence)} paint${event.shape.kind === 'path' ? ` ${String(event.shape.path.points[2])}` : ''}`;
    }
    case 'clip': {
      return `${String(event.sequence)} clip${event.clip.kind === 'path' ? ` ${String(event.clip.path.points[2])}` : ''}`;
    }
    case 'end-group':
    case 'end-soft-mask':
    case 'end-tiling': {
      return `${String(event.sequence)} ${event.kind} ${String(event.begin)}`;
    }
    default: {
      return `${String(event.sequence)} ${event.kind}`;
    }
  }
};

// Draws the page with a handler that throws ParseError at the first clip event, as a renderer's handler does when it cannot read what the clip holds.
const drawFailingAtClip = (page: TestPage, objects: ReadonlyArray<TestObject>, options: InterpretOptions = {}) => {
  const document = textPdf({ pages: [page], objects });
  const events: Array<string> = [];
  let failed = false;
  const result = inOperation(() =>
    interpretPage(document, 0, {
      ...options,
      draw: event => {
        events.push(eventText(event));
        if (event.kind === 'clip' && !failed) {
          failed = true;
          throw new ParseError('the clip cannot be drawn', 0);
        }
      },
    }),
  );
  return { events, complete: result.complete, warnings: result.warnings.map(warning => warning.code) };
};

describe('a draw handler that throws ParseError on a clip event', () => {
  // The clip of a group's BBox is made in the group, so the throw ends the group's content and not the page's.
  it('ends the group of a form whose BBox clip it refuses, and the page goes on', () => {
    expect(
      drawFailingAtClip({ content: '/G Do 0 0 7 7 re f', resources: '/XObject<</G 110 0 R>>' }, [
        form(110, '/BBox[0 0 50 50]/Group<</S/Transparency>>', '0 0 3 3 re f'),
      ]),
    ).toStrictEqual({ events: ['0 begin-group', '1 clip 50', '2 end-group 0', '3 paint 7'], complete: false, warnings: ['content-unreadable'] });
  });

  it('ends the tiling cell whose BBox clip it refuses, and the page goes on', () => {
    expect(
      drawFailingAtClip({ content: '/Pattern cs /P scn 0 0 9 9 re f 0 g 0 0 7 7 re f', resources: '/Pattern<</P 111 0 R>>' }, [
        { number: 111, body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<<>>', '0 0 3 3 re f') },
      ]),
    ).toStrictEqual({
      events: ['0 paint 9', '1 begin-tiling', '2 clip 5', '3 end-tiling 1', '4 paint 7'],
      complete: false,
      warnings: ['content-unreadable'],
    });
  });

  it('ends the soft mask whose group BBox clip it refuses, and the page goes on', () => {
    expect(
      drawFailingAtClip({ content: '/M gs 0 0 7 7 re f', resources: '/ExtGState<</M<</SMask<</S/Luminosity/G 112 0 R>>>>>>' }, [
        form(112, '/BBox[0 0 50 50]/Group<</S/Transparency/CS/DeviceGray>>', '0 0 3 3 re f'),
      ]),
    ).toStrictEqual({
      events: ['0 begin-soft-mask', '1 clip 50', '2 end-soft-mask 0', '3 paint 7', '4 drop-soft-mask'],
      complete: false,
      warnings: ['content-unreadable'],
    });
  });

  // An annotation's appearance is drawn after the page's content, outside its streams.
  it('ends the group of an annotation appearance whose BBox clip it refuses, returns, and draws the next annotation', () => {
    expect(
      drawFailingAtClip(
        { content: '', entries: '/Annots[120 0 R 121 0 R]' },
        [
          { number: 120, body: '<</Type/Annot/Subtype/Square/Rect[0 0 50 50]/F 4/AP<</N 130 0 R>>>>' },
          { number: 121, body: '<</Type/Annot/Subtype/Square/Rect[0 0 20 20]/F 4/AP<</N 131 0 R>>>>' },
          form(130, '/BBox[0 0 50 50]/Group<</S/Transparency>>', '0 0 3 3 re f'),
          form(131, '/BBox[0 0 20 20]', '0 0 7 7 re f'),
        ],
        { annotations: 'printable' },
      ),
    ).toStrictEqual({
      events: ['0 begin-group', '1 clip 50', '2 end-group 0', '3 clip 20', '4 paint 7'],
      complete: false,
      warnings: ['content-unreadable'],
    });
  });

  it('draws the next annotation after one whose appearance group it refuses at its begin event', () => {
    const document = textPdf({
      pages: [{ content: '', entries: '/Annots[120 0 R 121 0 R]' }],
      objects: [
        { number: 120, body: '<</Type/Annot/Subtype/Square/Rect[0 0 50 50]/F 4/AP<</N 130 0 R>>>>' },
        { number: 121, body: '<</Type/Annot/Subtype/Square/Rect[0 0 20 20]/F 4/AP<</N 131 0 R>>>>' },
        form(130, '/BBox[0 0 50 50]/Group<</S/Transparency>>', '0 0 3 3 re f'),
        form(131, '/BBox[0 0 20 20]', '0 0 7 7 re f'),
      ],
    });
    const events: Array<string> = [];
    const result = inOperation(() =>
      interpretPage(document, 0, {
        annotations: 'printable',
        draw: event => {
          events.push(eventText(event));
          if (event.kind === 'begin-group') {
            throw new ParseError('the group cannot be drawn', 0);
          }
        },
      }),
    );
    expect({ events, complete: result.complete, warnings: result.warnings.map(warning => warning.code) }).toStrictEqual({
      events: ['0 begin-group', '1 clip 20', '2 paint 7'],
      complete: false,
      warnings: ['content-unreadable'],
    });
  });
});

// A renderer's draw handler throws ParseError with a reason when it cannot decode what an event draws.
describe('the reason of a ParseError a draw handler throws', () => {
  it('is the reason of the warning that ends the page content', () => {
    const document = textPdf({ pages: [{ content: '0 0 7 7 re f 0 0 3 3 re f' }] });
    const result = inOperation(() =>
      interpretPage(document, 0, {
        draw: () => {
          throw new ParseError('the paint cannot be drawn', 0, 'stream-data');
        },
      }),
    );
    expect(result.warnings).toStrictEqual([
      { code: 'content-unreadable', detail: 'the content cannot be read further: the paint cannot be drawn', reason: 'stream-data' },
    ]);
  });

  it('is the reason of the warning that ends an annotation appearance', () => {
    const document = textPdf({
      pages: [{ content: '', entries: '/Annots[120 0 R]' }],
      objects: [
        { number: 120, body: '<</Type/Annot/Subtype/Square/Rect[0 0 50 50]/F 4/AP<</N 130 0 R>>>>' },
        form(130, '/BBox[0 0 50 50]/Group<</S/Transparency>>', '0 0 3 3 re f'),
      ],
    });
    const result = inOperation(() =>
      interpretPage(document, 0, {
        annotations: 'printable',
        draw: event => {
          if (event.kind === 'begin-group') {
            throw new ParseError('the group cannot be drawn', 0, 'image-invalid');
          }
        },
      }),
    );
    expect(result.warnings).toStrictEqual([
      { code: 'content-unreadable', detail: 'the appearance of annotation 0 cannot be drawn further: the group cannot be drawn', reason: 'image-invalid' },
    ]);
  });
});
