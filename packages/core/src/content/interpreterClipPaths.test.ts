import type { TestObject } from '../testing/pdfBuilder.ts';
import type { TestPage } from '../testing/textPdf.ts';
import type { InterpretOptions } from './interpretOptions.ts';

import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { currentMeter, withOperation } from '../operation/operation.ts';
import { inOperation } from '../testing/inOperation.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdf } from '../testing/textPdf.ts';

import { interpretPage } from './interpreter.ts';
import { CLIP_PATH_BYTES, MAX_CLIP_PATHS } from './interpreterLimits.ts';
import { PATH_POINT_BYTES } from './rawPath.ts';

const SIMPLE_FONT: TestObject = { number: 101, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/FirstChar 65/LastChar 65/Widths[667]>>' };

const form = (number: number, dictionary: string, content: string): TestObject => ({
  number,
  body: streamBody(`/Type/XObject/Subtype/Form${dictionary}`, content),
});

// A clipping path of one point, which keeps a node in the clip until Q or the end of its stream.
const CLIP = '0 0 m W n ';

// Interprets the page with a draw handler and returns the number of clip events, one for each clip node made.
const clipEvents = (page: TestPage, objects: ReadonlyArray<TestObject>, options: InterpretOptions): number => {
  const document = textPdf({ pages: [page], objects: [SIMPLE_FONT, ...objects] });
  let clips = 0;
  inOperation(() =>
    interpretPage(document, 0, {
      ...options,
      draw: event => {
        clips += event.kind === 'clip' ? 1 : 0;
      },
    }),
  );
  return clips;
};

// What the page does with maxClipPaths at `alive` and at one less: the clip events it makes, one for each node, and the reason of the ResourceLimitError it throws, or what else it throws or returns.
const peak = (page: TestPage, objects: ReadonlyArray<TestObject>, alive: number, options: InterpretOptions = {}) => {
  const made = clipEvents(page, objects, { ...options, maxClipPaths: alive });
  let refused: unknown;
  try {
    refused = clipEvents(page, objects, { ...options, maxClipPaths: alive - 1 });
  } catch (error: unknown) {
    refused = error instanceof ResourceLimitError ? error.reason : error;
  }
  return { made, refused };
};

describe('clip nodes kept on a page', () => {
  it('counts each clipping path the page keeps', () => {
    expect(peak({ content: CLIP.repeat(3) }, [], 3)).toStrictEqual({ made: 3, refused: 'clip-paths' });
  });

  // 9.3.6: the glyphs of a text object in a clipping render mode become one clipping path at ET.
  it('counts a text clip as one node, whatever its glyphs', () => {
    expect(peak({ content: `BT /F1 10 Tf 7 Tr (AAA) Tj ET ${CLIP}`, resources: '/Font<</F1 101 0 R>>' }, [], 2)).toStrictEqual({
      made: 2,
      refused: 'clip-paths',
    });
  });

  // 8.4.4: Q restores the clip saved by q, which drops every node made since.
  it('drops the nodes made since q at Q, so a page that clips inside q and Q again and again completes', () => {
    expect(peak({ content: `q ${CLIP}${CLIP}Q `.repeat(5) }, [], 2)).toStrictEqual({ made: 10, refused: 'clip-paths' });
    expect(peak({ content: `${CLIP}q ${CLIP}q ${CLIP}Q ${CLIP}Q ${CLIP}` }, [], 3)).toStrictEqual({ made: 5, refused: 'clip-paths' });
  });

  it('drops nothing at a Q with no saved state', () => {
    expect(peak({ content: `${CLIP}Q ${CLIP}` }, [], 2)).toStrictEqual({ made: 2, refused: 'clip-paths' });
  });

  // 8.10.1: Do clips by the form's BBox and restores the state when the form ends, its unbalanced q included.
  it('counts a form BBox and the clips in the form, and drops them when the form ends', () => {
    const objects = [form(110, '/BBox[0 0 10 10]', `q ${CLIP}${CLIP}`)];
    expect(peak({ content: `${CLIP}/F Do `, resources: '/XObject<</F 110 0 R>>' }, objects, 4)).toStrictEqual({ made: 4, refused: 'clip-paths' });
    expect(peak({ content: `${CLIP}${'/F Do '.repeat(4)}`, resources: '/XObject<</F 110 0 R>>' }, objects, 4)).toStrictEqual({
      made: 13,
      refused: 'clip-paths',
    });
  });

  // A form's Q restores only states the form saved, and the page's Q those the page saved, whatever the form left.
  it('keeps the states q saves in a form apart from those of the stream drawing it', () => {
    const objects = [form(110, '/BBox[0 0 10 10]', `Q ${CLIP}`), form(111, '/BBox[0 0 10 10]', CLIP)];
    const resources = '/XObject<</F 110 0 R/G 111 0 R>>';
    expect(peak({ content: `${CLIP}q ${CLIP}/F Do ${CLIP}`, resources }, objects, 4)).toStrictEqual({ made: 5, refused: 'clip-paths' });
    expect(peak({ content: `q ${CLIP}/G Do Q `.repeat(3), resources }, objects, 3)).toStrictEqual({ made: 9, refused: 'clip-paths' });
  });

  it('drops the BBox node of a form whose content cannot be decoded', () => {
    const objects = [{ number: 110, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Filter/FlateDecode', 'not flate') }];
    const page = { content: `${CLIP}${'/F Do '.repeat(4)}${CLIP}`, resources: '/XObject<</F 110 0 R>>' };
    expect(clipEvents(page, objects, { maxClipPaths: 2 })).toBe(2);
  });

  it('counts the nodes of nested forms together', () => {
    const objects = [form(110, '/BBox[0 0 10 10]/Resources<</XObject<</G 111 0 R>>>>', `${CLIP}/G Do`), form(111, '/BBox[0 0 5 5]', CLIP)];
    expect(peak({ content: `${CLIP}/F Do ${CLIP}`, resources: '/XObject<</F 110 0 R>>' }, objects, 5)).toStrictEqual({ made: 6, refused: 'clip-paths' });
  });

  // A glyph procedure starts in the state of the text that shows the glyph (9.6.5).
  it('counts the clips of a Type 3 glyph procedure with those of the page that holds them', () => {
    const objects = [
      {
        number: 114,
        body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 115 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]/Resources<<>>>>',
      },
      { number: 115, body: streamBody('', `1000 0 d0 ${CLIP}${CLIP}`) },
    ];
    expect(peak({ content: `${CLIP}BT /T3 10 Tf (aa) Tj ET`, resources: '/Font<</T3 114 0 R>>' }, objects, 3)).toStrictEqual({
      made: 5,
      refused: 'clip-paths',
    });
  });

  // The streams below start a chain of their own while the page's is still held, so the chain they build is shorter than what is kept.
  it('counts the BBox and clips of a tiling cell with the clips of the page, though the cell clip has no parent', () => {
    const objects = [{ number: 111, body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<<>>', CLIP) }];
    expect(peak({ content: `${CLIP}${CLIP}/Pattern cs /P scn 0 0 9 9 re f`, resources: '/Pattern<</P 111 0 R>>' }, objects, 4)).toStrictEqual({
      made: 4,
      refused: 'clip-paths',
    });
  });

  it('counts the BBox and clips of a soft mask group with the clips of the page', () => {
    const objects = [form(112, '/BBox[0 0 50 50]/Group<</S/Transparency/CS/DeviceGray>>', CLIP)];
    expect(peak({ content: `${CLIP}${CLIP}/M gs`, resources: '/ExtGState<</M<</SMask<</S/Luminosity/G 112 0 R>>>>>>' }, objects, 4)).toStrictEqual({
      made: 4,
      refused: 'clip-paths',
    });
  });

  // 12.5.5: an appearance is drawn as a form of its own, after the page content whose clips have ended with it.
  it('counts the BBox and clips of each annotation appearance alone, whatever clips the page content leaves', () => {
    const objects = [
      { number: 120, body: '<</Type/Annot/Subtype/Square/Rect[0 0 50 50]/F 4/AP<</N 130 0 R>>>>' },
      { number: 121, body: '<</Type/Annot/Subtype/Square/Rect[0 0 20 20]/F 4/AP<</N 130 0 R>>>>' },
      form(130, '/BBox[0 0 50 50]', `${CLIP}${CLIP}`),
    ];
    expect(peak({ content: `q ${CLIP}${CLIP}`, entries: '/Annots[120 0 R 121 0 R]' }, objects, 3, { annotations: 'printable' })).toStrictEqual({
      made: 8,
      refused: 'clip-paths',
    });
  });

  it('keeps MAX_CLIP_PATHS nodes by default and throws ResourceLimitError clip-paths at one more', () => {
    expect(clipEvents({ content: CLIP.repeat(65_536) }, [], {})).toBe(65_536);
    expect(() => clipEvents({ content: CLIP.repeat(65_537) }, [], {})).toThrow(expect.objectContaining({ reason: 'clip-paths' }));
    expect(MAX_CLIP_PATHS).toBe(65_536);
  });

  it('applies maxClipPaths only for a draw handler, and refuses a value that is not a non-negative safe integer', () => {
    const document = textPdf({ pages: [{ content: CLIP.repeat(3) }] });
    expect(inOperation(() => interpretPage(document, 0, { maxClipPaths: 0 })).complete).toBe(true);
    expect(() => clipEvents({ content: '' }, [], { maxClipPaths: -1 })).toThrow(InvalidArgumentError);
    expect(() => clipEvents({ content: '' }, [], { maxClipPaths: 4.5 })).toThrow(InvalidArgumentError);
  });
});

// The processed bytes the page charges, with or without a draw handler.
const charged = (content: string, draw: boolean, options: InterpretOptions = {}): number => {
  const document = textPdf({ pages: [{ content, resources: '/Font<</F1 101 0 R>>' }], objects: [SIMPLE_FONT] });
  return withOperation([], { maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => {
    interpretPage(document, 0, draw ? { ...options, draw: () => undefined } : options);
    return currentMeter().used;
  });
};

describe('clip node charges', () => {
  it('charges CLIP_PATH_BYTES for each node beside the points of its path, only for a draw handler', () => {
    // Three nodes of one point and one of four, and a painted path of two points that keeps no node.
    const content = `${CLIP.repeat(3)}0 0 2 3 re W n 0 0 m 1 1 l S`;
    expect(charged(content, true) - charged(content, false)).toBe(4 * CLIP_PATH_BYTES + 9 * PATH_POINT_BYTES);
    expect(CLIP_PATH_BYTES).toBe(544);
  });

  it('charges a text clip CLIP_PATH_BYTES as a node, beside its glyphs', () => {
    expect(charged('BT /F1 10 Tf 7 Tr (AA) Tj ET', true) - charged('BT /F1 10 Tf 3 Tr (AA) Tj ET', true)).toBe(CLIP_PATH_BYTES + 2 * 48);
  });

  // 9.3.6: a string shown with no font set has outlines that are not known, so the clip has a shape that is not known either.
  it('makes a node with no glyphs for a text clip that cannot be read only where lostTextClips keeps it, charged as any node', () => {
    const lost = 'BT 7 Tr (AA) Tj ET';
    const hidden = 'BT 3 Tr (AA) Tj ET';
    expect([clipEvents({ content: lost }, [], {}), clipEvents({ content: lost }, [], { lostTextClips: 'keep' })]).toStrictEqual([0, 1]);
    expect([charged(lost, true) - charged(hidden, true), charged(lost, true, { lostTextClips: 'keep' }) - charged(hidden, true)]).toStrictEqual([
      0,
      CLIP_PATH_BYTES,
    ]);
  });
});
