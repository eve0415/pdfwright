import type { TestObject } from '../testing/pdfBuilder.ts';
import type { TestPage } from '../testing/textPdf.ts';
import type { InspectWarning } from './inspectWarning.ts';
import type { DrawClip, InterpretOptions, PaintEvent } from './interpreter.ts';

import { describe, expect, it } from 'vitest';

import { internalsOf } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { pdfInteger, pdfReference } from '../object/pdfObject.ts';
import { currentMeter, withOperation } from '../operation/operation.ts';
import { checkRecordedSegments } from '../render/page/drawPath.ts';
import { MAX_PATH_SEGMENTS } from '../render/path.ts';
import { inOperation } from '../testing/inOperation.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdf, textPdfBytes } from '../testing/textPdf.ts';

import { interpretPage } from './interpreter.ts';
import { OptionalContent } from './optionalContent.ts';

const SIMPLE_FONT: TestObject = { number: 101, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/FirstChar 65/LastChar 65/Widths[667]>>' };

const form = (number: number, dictionary: string, content: string): TestObject => ({
  number,
  body: streamBody(`/Type/XObject/Subtype/Form${dictionary}`, content),
});

// A clipping path of one point: one verb byte and 16 bytes of point, 17 bytes.
const POINT_CLIP = '0 0 m W n ';
// A clipping rectangle: a move, three lines and a close, 5 verb bytes, and four points, 64 bytes; 69 bytes, as a BBox node holds.
const RECT_CLIP = '0 0 2 3 re W n ';

// The clip events of the page, interpreted with a draw handler.
const clipsOf = (page: TestPage, objects: ReadonlyArray<TestObject>, options: InterpretOptions): Array<DrawClip> => {
  const document = textPdf({ pages: [page], objects: [SIMPLE_FONT, ...objects] });
  const clips: Array<DrawClip> = [];
  inOperation(() =>
    interpretPage(document, 0, {
      ...options,
      draw: event => {
        if (event.kind === 'clip') {
          clips.push(event.clip);
        }
      },
    }),
  );
  return clips;
};

// The clip events the page makes with maxClipPathBytes at `bytes`, and the reason of the ResourceLimitError it throws at one byte less, or what else that throws or returns.
const peakBytes = (page: TestPage, objects: ReadonlyArray<TestObject>, bytes: number, options: InterpretOptions = {}) => {
  const made = clipsOf(page, objects, { ...options, maxClipPathBytes: bytes }).length;
  let refused: unknown;
  try {
    refused = clipsOf(page, objects, { ...options, maxClipPathBytes: bytes - 1 }).length;
  } catch (error: unknown) {
    refused = error instanceof ResourceLimitError ? error.reason : error;
  }
  return { made, refused };
};

// The bytes a glyph of a text clip is counted.
const GLYPH = 164;
// The bytes font 101 counts once for each text object that adds its glyphs to a clip: 768, 5 for its key 101.0, 9 for Helvetica, and 384 and 5 for its Subtype Type1.
const F1 = 1171;
const FONT_RESOURCES = '/Font<</F1 101 0 R>>';
const TYPE3_FONT: TestObject = {
  number: 131,
  body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 132 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]/Resources<</Font<</F1 101 0 R>>>>>>',
};

// The paint events the page makes with maxClipPathBytes at `bytes`, and the reason of the ResourceLimitError that ends it, if any.
const paintsBefore = (page: TestPage, objects: ReadonlyArray<TestObject>, bytes: number) => {
  const document = textPdf({ pages: [page], objects: [SIMPLE_FONT, ...objects] });
  let paints = 0;
  let reason: string | undefined;
  try {
    inOperation(() =>
      interpretPage(document, 0, {
        maxClipPathBytes: bytes,
        draw: event => {
          if (event.kind === 'paint') {
            paints++;
          }
        },
      }),
    );
  } catch (error: unknown) {
    if (!(error instanceof ResourceLimitError)) {
      throw error;
    }
    ({ reason } = error);
  }
  return { paints, reason };
};

describe('bytes of the clip paths kept on a page', () => {
  it("counts each path's verbs and points, so a closing verb counts though it takes no point", () => {
    expect(peakBytes({ content: `${POINT_CLIP}${POINT_CLIP}${RECT_CLIP}` }, [], 17 + 17 + 69)).toStrictEqual({ made: 3, refused: 'clip-paths' });
    // A move and a curve to a close: 3 verb bytes and four points.
    expect(peakBytes({ content: `${POINT_CLIP}0 0 m 1 1 2 2 3 3 c h W n` }, [], 17 + 3 + 64)).toStrictEqual({ made: 2, refused: 'clip-paths' });
  });

  it('throws ResourceLimitError clip-paths before the node that passes the bound is given to the draw handler', () => {
    expect(() => clipsOf({ content: RECT_CLIP }, [], { maxClipPathBytes: 68 })).toThrow(ResourceLimitError);
    expect(() => clipsOf({ content: RECT_CLIP }, [], { maxClipPathBytes: 68 })).toThrow(expect.objectContaining({ reason: 'clip-paths' }));
    let clips = 0;
    const document = textPdf({ pages: [{ content: `${POINT_CLIP}${RECT_CLIP}` }] });
    expect(() =>
      inOperation(() =>
        interpretPage(document, 0, {
          maxClipPathBytes: 17 + 68,
          draw: event => {
            clips += event.kind === 'clip' ? 1 : 0;
          },
        }),
      ),
    ).toThrow(expect.objectContaining({ reason: 'clip-paths' }));
    expect(clips).toBe(1);
  });

  // 8.4.4: Q restores the clip saved by q, which drops the bytes of every node made since.
  it('drops the bytes of the nodes made since q at Q, and of none at a Q with no saved state', () => {
    expect(peakBytes({ content: `${POINT_CLIP}q ${RECT_CLIP}${RECT_CLIP}Q `.repeat(5) }, [], 5 * 17 + 2 * 69)).toStrictEqual({
      made: 15,
      refused: 'clip-paths',
    });
    expect(peakBytes({ content: `${RECT_CLIP}Q ${RECT_CLIP}` }, [], 2 * 69)).toStrictEqual({ made: 2, refused: 'clip-paths' });
  });

  it('counts 164 bytes for each glyph of a text clip, beside its font', () => {
    const page = { content: `BT /F1 10 Tf 7 Tr (AAA) Tj ET ${POINT_CLIP}`, resources: FONT_RESOURCES };
    expect(peakBytes(page, [], 3 * GLYPH + F1 + 17)).toStrictEqual({ made: 2, refused: 'clip-paths' });
  });

  it('counts the glyphs a text object adds to the clip from the show operator that adds them, before ET', () => {
    // Render mode 4 fills each string and adds it to the clip, so the paints made before the throw show which string passed the bound.
    const page = { content: 'BT /F1 10 Tf 4 Tr (AAA) Tj (AA) Tj ET', resources: FONT_RESOURCES };
    expect(paintsBefore(page, [], 5 * GLYPH + F1)).toStrictEqual({ paints: 2, reason: undefined });
    expect(paintsBefore(page, [], 5 * GLYPH + F1 - 1)).toStrictEqual({ paints: 1, reason: 'clip-paths' });
  });

  it('counts the glyphs a text object has added beside the nodes the page keeps', () => {
    const page = { content: `${POINT_CLIP}BT /F1 10 Tf 4 Tr (AAA) Tj ET`, resources: FONT_RESOURCES };
    expect(paintsBefore(page, [], 17 + 3 * GLYPH + F1)).toStrictEqual({ paints: 1, reason: undefined });
    expect(paintsBefore(page, [], 17 + 3 * GLYPH + F1 - 1)).toStrictEqual({ paints: 0, reason: 'clip-paths' });
  });

  // 9.3.6: a Type 3 glyph is drawn by its procedure in every render mode but 3, so a procedure runs while the text object drawing it holds the glyphs it has added to the clip.
  it('counts the glyphs of the text object a Type 3 glyph procedure runs in beside those of the procedure', () => {
    const page = { content: 'BT /F1 10 Tf 7 Tr (AAA) Tj /T3 10 Tf (a) Tj ET', resources: '/Font<</F1 101 0 R/T3 131 0 R>>' };
    const objects = [TYPE3_FONT, { number: 132, body: streamBody('', '1000 0 d0 BT /F1 10 Tf 7 Tr (AA) Tj ET') }];
    // The procedure's text object counts its font again.
    expect(peakBytes(page, objects, 5 * GLYPH + 2 * F1)).toStrictEqual({ made: 2, refused: 'clip-paths' });
    const clipped = [TYPE3_FONT, { number: 132, body: streamBody('', `1000 0 d0 ${POINT_CLIP}`) }];
    expect(peakBytes(page, clipped, 3 * GLYPH + F1 + 17)).toStrictEqual({ made: 2, refused: 'clip-paths' });
  });

  it('drops the glyphs of a text object that BT or the end of its stream ends without ET', () => {
    const restarted = { content: 'BT /F1 10 Tf 7 Tr (AAA) Tj BT (AA) Tj ET', resources: FONT_RESOURCES };
    expect(peakBytes(restarted, [], 3 * GLYPH + F1)).toStrictEqual({ made: 1, refused: 'clip-paths' });
    const page = { content: 'BT /T3 10 Tf 7 Tr (a) Tj /F1 10 Tf (AAA) Tj ET', resources: '/Font<</F1 101 0 R/T3 131 0 R>>' };
    const objects = [TYPE3_FONT, { number: 132, body: streamBody('', '1000 0 d0 BT /F1 10 Tf 7 Tr (AA) Tj') }];
    expect(peakBytes(page, objects, 3 * GLYPH + F1)).toStrictEqual({ made: 1, refused: 'clip-paths' });
  });

  // 8.10.1: Do clips by the form's BBox; each form's BBox and clips are kept while the forms it draws run.
  it('counts the BBox and clips of nested forms together, and drops them when each form ends', () => {
    // Four forms, each inside the one before, each with its BBox and two clips of three rectangles: 15 verb bytes and twelve points each.
    const clip = `${'0 0 1 1 re '.repeat(3)}W n `;
    const level = 69 + 2 * (15 + 12 * 16);
    const objects = [110, 111, 112, 113].map(number =>
      form(number, `/BBox[0 0 10 10]/Resources<</XObject<</G ${String(number + 1)} 0 R>>>>`, number === 113 ? `${clip}${clip}` : `${clip}${clip}/G Do`),
    );
    const resources = '/XObject<</F 110 0 R>>';
    expect(peakBytes({ content: '/F Do', resources }, objects, 4 * level)).toStrictEqual({ made: 12, refused: 'clip-paths' });
    // Drawn one after another, the forms keep one level of the chain more than the page each time.
    expect(peakBytes({ content: '/F Do '.repeat(3), resources }, objects, 4 * level)).toStrictEqual({ made: 36, refused: 'clip-paths' });
  });

  // A tiling cell, a soft mask group and an annotation appearance start a chain of their own while the page's is still kept.
  it('counts the BBox and clips of a tiling cell with the clips of the page', () => {
    const objects = [{ number: 111, body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<<>>', RECT_CLIP) }];
    const page = { content: `${POINT_CLIP}${POINT_CLIP}/Pattern cs /P scn 0 0 9 9 re f`, resources: '/Pattern<</P 111 0 R>>' };
    expect(peakBytes(page, objects, 2 * 17 + 2 * 69)).toStrictEqual({ made: 4, refused: 'clip-paths' });
  });

  it('counts the BBox and clips of a soft mask group with the clips of the page', () => {
    const objects = [form(112, '/BBox[0 0 50 50]/Group<</S/Transparency/CS/DeviceGray>>', RECT_CLIP)];
    const page = { content: `${POINT_CLIP}${POINT_CLIP}/M gs`, resources: '/ExtGState<</M<</SMask<</S/Luminosity/G 112 0 R>>>>>>' };
    expect(peakBytes(page, objects, 2 * 17 + 2 * 69)).toStrictEqual({ made: 4, refused: 'clip-paths' });
  });

  // 12.5.5: an appearance is drawn as a form of its own, after the page content whose clips have ended with it.
  it('counts the BBox and clips of each annotation appearance alone, whatever clips the page content leaves', () => {
    const objects = [
      { number: 120, body: '<</Type/Annot/Subtype/Square/Rect[0 0 50 50]/F 4/AP<</N 130 0 R>>>>' },
      { number: 121, body: '<</Type/Annot/Subtype/Square/Rect[0 0 20 20]/F 4/AP<</N 130 0 R>>>>' },
      form(130, '/BBox[0 0 50 50]', RECT_CLIP),
    ];
    const page = { content: `${POINT_CLIP}${POINT_CLIP}`, entries: '/Annots[120 0 R 121 0 R]' };
    expect(peakBytes(page, objects, 2 * 69, { annotations: 'printable' })).toStrictEqual({ made: 6, refused: 'clip-paths' });
  });

  it('counts none of the glyphs of a text object the page content leaves open with the clips of an annotation appearance', () => {
    const objects = [{ number: 120, body: '<</Type/Annot/Subtype/Square/Rect[0 0 50 50]/F 4/AP<</N 130 0 R>>>>' }, form(130, '/BBox[0 0 50 50]', '')];
    const page = { content: 'BT /F1 10 Tf 7 Tr (A) Tj', resources: FONT_RESOURCES, entries: '/Annots[120 0 R]' };
    // The glyph and its font count more than the BBox, so at one byte less the page content is refused.
    expect(peakBytes(page, objects, GLYPH + F1, { annotations: 'printable' })).toStrictEqual({ made: 1, refused: 'clip-paths' });
  });

  it('bounds nothing without a draw handler, and refuses a value that is not a non-negative safe integer', () => {
    const document = textPdf({ pages: [{ content: RECT_CLIP.repeat(3) }] });
    expect(inOperation(() => interpretPage(document, 0, { maxClipPathBytes: 0 })).complete).toBe(true);
    expect(() => clipsOf({ content: '' }, [], { maxClipPathBytes: -1 })).toThrow(InvalidArgumentError);
    expect(() => clipsOf({ content: '' }, [], { maxClipPathBytes: 4.5 })).toThrow(InvalidArgumentError);
  });

  // The renderer draws a clipping path of at most MAX_PATH_SEGMENTS lines, curves and closing lines; a curve in a subpath of its own holds the most bytes a segment can, two verbs and four points.
  it('counts 4,325,393 bytes for MAX_PATH_SEGMENTS curves each in a subpath of its own and a last move', () => {
    const curves = Array.from({ length: MAX_PATH_SEGMENTS }, (_, index) => `${String(index)} 0 m 1 1 2 2 3 3 c`).join(' ');
    expect(peakBytes({ content: `${curves} 0 0 m W n` }, [], 4_325_393, { maxDrawnClipSegments: MAX_PATH_SEGMENTS })).toStrictEqual({
      made: 1,
      refused: 'clip-paths',
    });
  });
});

// The reason and message of the ResourceLimitError checkRecordedSegments throws for a path clip, or the clip's kind when it throws none.
const refusal = (clip: DrawClip | undefined): ReadonlyArray<string> | string | undefined => {
  try {
    if (clip?.kind === 'path') {
      checkRecordedSegments(clip.path);
    }
    return clip?.kind;
  } catch (error: unknown) {
    if (error instanceof ResourceLimitError) {
      return [error.reason, error.message];
    }
    throw error;
  }
};

// Simple fonts without a program, each giving A a width: two whose direct Differences arrays hold 512 and 513 references to objects the document does not hold, which the fonts' glyphs keep one item each, and two whose BaseFont names are 127 and 128 bytes. Each counts 768, 5 for its key, 389 for its Subtype Type1 and a byte for each byte of its BaseFont, and for an Encoding dictionary holding a Differences array 768 and 64 for each item the array reduces to.
const references = (count: number): string => Array.from({ length: count }, (_, index) => `${String(1000 + index)} 0 R`).join(' ');
const countedFont = (number: number, baseFont: string, encoding = ''): TestObject => ({
  number,
  body: `<</Type/Font/Subtype/Type1/BaseFont/${baseFont}${encoding}/FirstChar 65/LastChar 65/Widths[667]>>`,
});
const ITEMS_512 = countedFont(141, 'Items', `/Encoding<</Differences[${references(512)}]>>`);
const ITEMS_513 = countedFont(141, 'Items', `/Encoding<</Differences[${references(513)}]>>`);
const NAME_127 = countedFont(141, 'N'.repeat(127));
const NAME_128 = countedFont(141, 'N'.repeat(128));
const BOTH = countedFont(141, 'N'.repeat(130), `/Encoding<</Differences[${references(515)}]>>`);
// What ITEMS_513 counts: 1,162, 5 for Items, 768 and 513 × 64.
const ITEMS_513_BYTES = 34_767;
const COUNTED_RESOURCES = '/Font<</F1 101 0 R/B 141 0 R/T3 131 0 R>>';
// A Type 3 font whose glyph a runs procedure 132 with font B among its resources.
const COUNTED_TYPE3: TestObject = {
  number: 131,
  body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 132 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]/Resources<</Font<</B 141 0 R>>>>>>',
};

describe('bytes of the fonts of text clips', () => {
  const clip = { content: 'BT /B 10 Tf 7 Tr (A) Tj ET', resources: COUNTED_RESOURCES };

  it("counts 64 bytes for each item of a font's reduced Differences array and a byte for each byte of its BaseFont, beside the glyph", () => {
    const counted = [
      peakBytes(clip, [ITEMS_512], GLYPH + 34_703),
      // 257 times 65 /A reduces to 65 and one name, since each later 65 names a code already given.
      peakBytes(clip, [countedFont(141, 'Reduced', `/Encoding<</Differences[${'65 /A '.repeat(257)}]>>`)], GLYPH + 2065),
      peakBytes(clip, [ITEMS_513], GLYPH + ITEMS_513_BYTES),
      peakBytes(clip, [NAME_127], GLYPH + 1289),
      peakBytes(clip, [NAME_128], GLYPH + 1290),
      peakBytes(clip, [BOTH], GLYPH + 35_020),
    ];
    expect(counted).toStrictEqual(Array.from({ length: 6 }, () => ({ made: 1, refused: 'clip-paths' })));
  });

  it('counts a font once for each text object that adds its glyphs to a clip', () => {
    const once = { content: 'BT /B 10 Tf 7 Tr (A) Tj (A) Tj ET', resources: COUNTED_RESOURCES };
    const twice = { content: 'BT /B 10 Tf 7 Tr (A) Tj ET BT /B 10 Tf 7 Tr (A) Tj ET', resources: COUNTED_RESOURCES };
    expect([peakBytes(once, [ITEMS_513], 2 * GLYPH + ITEMS_513_BYTES), peakBytes(twice, [ITEMS_513], 2 * GLYPH + 2 * ITEMS_513_BYTES)]).toStrictEqual([
      { made: 1, refused: 'clip-paths' },
      { made: 2, refused: 'clip-paths' },
    ]);
  });

  it('counts each font whose glyphs a single text object adds to a clip', () => {
    const page = { content: 'BT /B 10 Tf 7 Tr (A) Tj /C 10 Tf (A) Tj ET', resources: '/Font<</B 141 0 R/C 142 0 R>>' };
    expect(peakBytes(page, [ITEMS_513, countedFont(142, 'N'.repeat(128))], 2 * GLYPH + ITEMS_513_BYTES + 1290)).toStrictEqual({
      made: 1,
      refused: 'clip-paths',
    });
  });

  it("counts a font's bytes from the show operator that adds its first glyph, before ET", () => {
    // Render mode 4 fills each string and adds it to the clip, so the paints made before the throw show which string passed the bound.
    const last = { content: 'BT /F1 10 Tf 4 Tr (A) Tj /B 10 Tf (A) Tj ET', resources: COUNTED_RESOURCES };
    const first = { content: 'BT /B 10 Tf 4 Tr (A) Tj /F1 10 Tf (A) Tj ET', resources: COUNTED_RESOURCES };
    expect(
      [last, first].flatMap(page => [
        paintsBefore(page, [ITEMS_513], 2 * GLYPH + F1 + ITEMS_513_BYTES),
        paintsBefore(page, [ITEMS_513], 2 * GLYPH + F1 + ITEMS_513_BYTES - 1),
      ]),
    ).toStrictEqual([
      { paints: 2, reason: undefined },
      { paints: 1, reason: 'clip-paths' },
      { paints: 2, reason: undefined },
      { paints: 1, reason: 'clip-paths' },
    ]);
  });

  it('drops the bytes of the fonts of a text object that BT or the end of its stream ends without ET', () => {
    // The second text object shows font B again, and a third keeps three glyphs in F1 beside it.
    const restarted = { content: 'BT /B 10 Tf 7 Tr (A) Tj BT /B 10 Tf 7 Tr (A) Tj ET BT /F1 10 Tf 7 Tr (AAA) Tj ET', resources: COUNTED_RESOURCES };
    // The procedure's text object, left open, adds A in font B; the page then keeps a clip of three glyphs in font B.
    const unended = { content: 'BT /T3 10 Tf 7 Tr (a) Tj ET BT /B 10 Tf 7 Tr (AAA) Tj ET', resources: COUNTED_RESOURCES };
    const procedure = { number: 132, body: streamBody('', '1000 0 d0 BT /B 10 Tf 7 Tr (A) Tj') };
    expect([
      peakBytes(restarted, [ITEMS_513], 4 * GLYPH + ITEMS_513_BYTES + F1),
      peakBytes(unended, [ITEMS_513, COUNTED_TYPE3, procedure], 3 * GLYPH + ITEMS_513_BYTES),
    ]).toStrictEqual([
      { made: 2, refused: 'clip-paths' },
      { made: 1, refused: 'clip-paths' },
    ]);
  });

  // 9.3.6: a Type 3 glyph is drawn by its procedure in every render mode but 3, while the text object drawing it holds the glyphs it has added to the clip.
  it('counts a font again for a text object of a Type 3 glyph procedure, beside the text object the procedure runs in', () => {
    const page = { content: 'BT /B 10 Tf 7 Tr (A) Tj /T3 10 Tf (a) Tj ET', resources: COUNTED_RESOURCES };
    const procedure = { number: 132, body: streamBody('', '1000 0 d0 BT /B 10 Tf 7 Tr (A) Tj ET') };
    // After Q drops the clip of the text object the procedure ran in, the page keeps a clip of three glyphs in font B, which fits beside nothing else under the bound the first part needs.
    const after = { content: `q ${page.content} Q BT /B 10 Tf 7 Tr (AAA) Tj ET`, resources: COUNTED_RESOURCES };
    // A clipping path the procedure makes is counted beside the glyph and font the text object it runs in has added.
    const clipped = { number: 132, body: streamBody('', `1000 0 d0 ${POINT_CLIP}`) };
    expect([
      peakBytes(page, [ITEMS_513, COUNTED_TYPE3, procedure], 2 * GLYPH + 2 * ITEMS_513_BYTES),
      peakBytes(after, [ITEMS_513, COUNTED_TYPE3, procedure], 2 * GLYPH + 2 * ITEMS_513_BYTES),
      peakBytes(page, [ITEMS_513, COUNTED_TYPE3, clipped], GLYPH + ITEMS_513_BYTES + 17),
    ]).toStrictEqual([
      { made: 2, refused: 'clip-paths' },
      { made: 3, refused: 'clip-paths' },
      { made: 2, refused: 'clip-paths' },
    ]);
  });
});

describe('clipping paths given without their points', () => {
  it('keeps the points of a clipping path of maxDrawnClipSegments segments, and only the verbs of one of more', () => {
    // The rectangle's three lines and its close are four segments.
    const kept = clipsOf({ content: RECT_CLIP }, [], { maxDrawnClipSegments: 4 });
    const marked = clipsOf({ content: RECT_CLIP }, [], { maxDrawnClipSegments: 3 });
    const shapes = [...kept, ...marked].map(clip => (clip.kind === 'path' ? [[...clip.path.verbs], [...clip.path.points]] : clip.kind));
    expect(shapes).toStrictEqual([
      [
        [0, 1, 1, 1, 3],
        [0, 0, 2, 0, 2, 3, 0, 3],
      ],
      [[0, 1, 1, 1, 3], []],
    ]);
  });

  it('counts the curves of a clipping path as one segment each, not their three points', () => {
    const content = '0 0 m 1 1 2 2 3 3 c 4 4 5 5 6 6 c W n ';
    const shapes = [2, 1].map(most =>
      clipsOf({ content }, [], { maxDrawnClipSegments: most }).map(clip => (clip.kind === 'path' ? clip.path.points.length : -1)),
    );
    expect(shapes).toStrictEqual([[14], [0]]);
  });

  it('counts the verbs alone of a clipping path given without its points against maxClipPathBytes', () => {
    expect(peakBytes({ content: RECT_CLIP }, [], 5, { maxDrawnClipSegments: 3 })).toStrictEqual({ made: 1, refused: 'clip-paths' });
  });

  it('paints the path whose clip loses its points with every point', () => {
    const document = textPdf({ pages: [{ content: '0 0 2 3 re W f' }] });
    const points: Array<number> = [];
    inOperation(() =>
      interpretPage(document, 0, {
        maxDrawnClipSegments: 3,
        draw: event => {
          if (event.kind === 'paint' && event.shape.kind === 'path') {
            points.push(event.shape.path.points.length);
          } else if (event.kind === 'clip' && event.clip.kind === 'path') {
            points.push(event.clip.path.points.length);
          }
        },
      }),
    );
    expect(points).toStrictEqual([8, 0]);
  });

  it('gives a clipping path past MAX_PATH_SEGMENTS that checkRecordedSegments refuses as it refuses the path with its points', () => {
    const content = `0 0 m ${'1 0 l '.repeat(MAX_PATH_SEGMENTS)}h W n `;
    const [full] = clipsOf({ content }, [], {});
    const [marked] = clipsOf({ content }, [], { maxDrawnClipSegments: MAX_PATH_SEGMENTS });
    expect([marked?.kind === 'path' ? marked.path.points.length : -1, refusal(marked)]).toStrictEqual([0, refusal(full)]);
    expect(refusal(full)).toStrictEqual(['render-path-segments', expect.any(String)]);
  });

  it('refuses a maxDrawnClipSegments that is not a non-negative safe integer', () => {
    expect(() => clipsOf({ content: '' }, [], { maxDrawnClipSegments: -1 })).toThrow(InvalidArgumentError);
  });
});

describe('warnings given to a warning handler', () => {
  // Group 10 is not listed by OCProperties, which the reader reports once whichever content names it; x is no operator; Nope is no resource; the BMC is not closed.
  const document = textPdf({
    pages: [{ content: '/OC /G BDC 0 0 1 1 re f EMC 1 x /Nope Do /OC /G BDC EMC 2 x /T BMC', resources: '/Properties<</G 10 0 R>>' }],
    objects: [
      { number: 10, body: '<</Type/OCG/Name(G)>>' },
      { number: 11, body: '<</Type/OCG/Name(H)>>' },
    ],
    catalog: '/OCProperties<</OCGs[11 0 R]/D<<>>>>',
  });
  const options = (): InterpretOptions => ({ optionalContent: new OptionalContent(document), draw: () => undefined });

  it('gives the handler each warning in the order the result lists it without one, and keeps none of them', () => {
    const plain = inOperation(() => interpretPage(document, 0, options()));
    const given: Array<InspectWarning> = [];
    const handled = inOperation(() =>
      interpretPage(document, 0, {
        ...options(),
        warning: warning => {
          given.push(warning);
        },
      }),
    );
    expect(plain.warnings.map(warning => warning.code)).toStrictEqual([
      'optional-content',
      'unknown-operator',
      'resource-missing',
      'unknown-operator',
      'marked-content-unbalanced',
    ]);
    expect([given, handled.warnings, handled.complete]).toStrictEqual([plain.warnings, [], plain.complete]);
    expect(plain.complete).toBe(false);
  });

  it('keeps no warning of a page of many unknown operators', () => {
    const many = textPdf({ pages: [{ content: 'x '.repeat(10_000) }] });
    let given = 0;
    const result = inOperation(() =>
      interpretPage(many, 0, {
        draw: () => undefined,
        warning: () => {
          given++;
        },
      }),
    );
    expect([given, result.warnings.length]).toStrictEqual([10_000, 0]);
  });
});

const hex = (text: string): string => Array.from(new TextEncoder().encode(text), byte => byte.toString(16).padStart(2, '0')).join('');

// The decoded content of each form below, 1,024 bytes, a fill padded with spaces, so that a bound that keeps it also holds the 512 bytes of records each stream tracked counts.
const FORM_CONTENT = '0 g 0 0 1 1 re f'.padEnd(1024, ' ');

// The bytes charged to interpret a page that draws a form of FORM_CONTENT 50 times, in a new document each time, since a document charges the objects it parses only the first time.
const chargedForDraws = (options: InterpretOptions): number => {
  const document = textPdf({
    pages: [{ content: '/Fm1 Do\n'.repeat(50), resources: '/XObject<</Fm1 110 0 R>>' }],
    objects: [{ number: 110, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 50 50]/Filter/ASCIIHexDecode', `${hex(FORM_CONTENT)}>`) }],
  });
  return withOperation([], { maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => {
    interpretPage(document, 0, options);
    return currentMeter().used;
  });
};

// The bytes charged to interpret a page that draws form 110 `draws` times, or forms 110 and 112 in turn, after `prefix`, where the document keeps no parsed object but the one read last, so that a draw that decodes a form again parses its filter object, 111 or 113, and then the form again. With `edit`, a paint of the page itself edits object 114, which no stream reads.
const used = (draws: number, options: InterpretOptions, draw = '/Fm1 Do\n', { prefix = '', edit = false } = {}): number => {
  const bytes = textPdfBytes({
    pages: [{ content: `${prefix}${draw.repeat(draws)}`.padEnd(16_000, ' '), resources: '/XObject<</Fm1 110 0 R/Fm2 112 0 R>>' }],
    objects: [
      { number: 110, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 50 50]/Filter 111 0 R', `${hex(FORM_CONTENT)}>`) },
      { number: 111, body: '/ASCIIHexDecode' },
      { number: 112, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 50 50]/Filter 113 0 R', `${hex(FORM_CONTENT)}>`) },
      { number: 113, body: '/ASCIIHexDecode' },
      { number: 114, body: '<<>>' },
    ],
  });
  const document = internalsOf(loadDocument(bytes, { parsedObjectCacheBytes: 0 }));
  if (document === undefined) {
    throw new Error('the document has no internals');
  }
  const editing: InterpretOptions = {
    paint: event => {
      if (event.context.sources.length === 1) {
        document.objects.set(pdfReference(114, 0), pdfInteger(1));
      }
    },
  };
  return withOperation([], { maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => {
    interpretPage(document, 0, edit ? { ...options, ...editing } : options);
    return currentMeter().used;
  });
};

// What 97 more draws of form 112 charge after the page draws form 110 twice, keeping its content, and paints, with or without an edit at that paint.
const drawnAfterPrefix = (bound: number | undefined, edit: boolean): number => {
  const options = bound === undefined ? {} : { maxKeptContentBytes: bound };
  const around = { prefix: '/Fm1 Do /Fm1 Do 0 0 1 1 re f\n', edit };
  return used(100, options, '/Fm2 Do\n', around) - used(3, options, '/Fm2 Do\n', around);
};

// What 97 more draws of empty form /C charge after `before`, where each of the empty forms /A, /B and /C names its filter through an object of its own and the document keeps no parsed object but the one read last, so that a draw that decodes a form again parses its filter object again.
const emptyFormDraws = (bound: number | undefined, before = ''): number => {
  const charged = (draws: number): number => {
    const bytes = textPdfBytes({
      pages: [{ content: `${before}${'/C Do\n'.repeat(draws)}`.padEnd(16_000, ' '), resources: '/XObject<</A 120 0 R/B 122 0 R/C 124 0 R>>' }],
      objects: [120, 122, 124].flatMap(number => [
        { number, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 50 50]/Filter ${String(number + 1)} 0 R`, '>') },
        { number: number + 1, body: '/ASCIIHexDecode' },
      ]),
    });
    const document = internalsOf(loadDocument(bytes, { parsedObjectCacheBytes: 0 }));
    if (document === undefined) {
      throw new Error('the document has no internals');
    }
    return withOperation([], { maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => {
      interpretPage(document, 0, bound === undefined ? {} : { maxKeptContentBytes: bound });
      return currentMeter().used;
    });
  };
  return charged(100) - charged(3);
};

// What 97 more draws of empty form /C, which names its filter through object 21, charge after `forms` other empty forms drawn once each, with no maxKeptContentBytes, where the document keeps no parsed object but the one read last.
const drawsAfterForms = (forms: number): number => {
  const charged = (draws: number): number => {
    const names = Array.from({ length: forms }, (_, index) => index);
    const bytes = textPdfBytes({
      pages: [
        {
          content: `${names.map(index => `/F${String(index)} Do\n`).join('')}${'/C Do\n'.repeat(draws)}`,
          resources: `/XObject<</C 20 0 R ${names.map(index => `/F${String(index)} ${String(100 + index)} 0 R`).join(' ')}>>`,
        },
      ],
      objects: [
        { number: 20, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 50 50]/Filter 21 0 R', '>') },
        { number: 21, body: '/ASCIIHexDecode' },
        ...names.map(index => ({ number: 100 + index, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 50 50]', '') })),
      ],
    });
    const document = internalsOf(loadDocument(bytes, { parsedObjectCacheBytes: 0 }));
    if (document === undefined) {
      throw new Error('the document has no internals');
    }
    return withOperation([], { maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => {
      interpretPage(document, 0, {});
      return currentMeter().used;
    });
  };
  return charged(100) - charged(3);
};

describe('form content kept for later draws', () => {
  it('keeps content up to maxKeptContentBytes, and decodes it at each draw past it, which charges the objects its filter names again', () => {
    const unbounded = used(100, {}) - used(3, {});
    const atBound = used(100, { maxKeptContentBytes: 1024 }) - used(3, { maxKeptContentBytes: 1024 });
    const pastBound = used(100, { maxKeptContentBytes: 1023 }) - used(3, { maxKeptContentBytes: 1023 });
    const decodedEachTime = used(4, { maxKeptContentBytes: 1023 }) - used(3, { maxKeptContentBytes: 1023 });
    expect(atBound).toBe(unbounded);
    expect(pastBound).toBe(97 * decodedEachTime);
    expect(pastBound).toBeGreaterThan(unbounded);
  });

  it('counts the content of every stream it keeps against maxKeptContentBytes', () => {
    const both = '/Fm1 Do /Fm2 Do\n';
    const drawn = (bound: number | undefined): number => {
      const options = bound === undefined ? {} : { maxKeptContentBytes: bound };
      return used(100, options, both) - used(3, options, both);
    };
    const unbounded = drawn(undefined);
    expect(drawn(2048)).toBe(unbounded);
    expect(drawn(2047)).toBeGreaterThan(unbounded);
    expect(drawn(2047)).toBeLessThan(drawn(1023));
  });

  // An edit drops the content kept before it, and with it the bytes counted.
  it('counts no content kept before an edit of the document against maxKeptContentBytes', () => {
    expect(drawnAfterPrefix(1024, true)).toBe(drawnAfterPrefix(undefined, true));
    expect(drawnAfterPrefix(1024, false)).toBeGreaterThan(drawnAfterPrefix(undefined, false));
  });

  it('tracks a stream from 512 bytes of maxKeptContentBytes, so that below them an empty form is decoded again at each draw, as at 0', () => {
    const unbounded = emptyFormDraws(undefined);
    expect(emptyFormDraws(512)).toBe(unbounded);
    expect(emptyFormDraws(511)).toBeGreaterThan(unbounded);
    expect(emptyFormDraws(0)).toBe(emptyFormDraws(511));
  });

  it('tracks as many streams as maxKeptContentBytes holds records of 512 bytes, and decodes a stream first decoded past them again at each draw', () => {
    // /A and /B, drawn once, take two records; /C takes the third that 1,536 bytes hold, so its content is kept, while 1,535 bytes hold two, so it is decoded at each draw.
    const before = '/A Do /B Do\n';
    const unbounded = emptyFormDraws(undefined, before);
    expect(emptyFormDraws(1536, before)).toBe(unbounded);
    expect(emptyFormDraws(1535, before)).toBeGreaterThan(unbounded);
    expect(emptyFormDraws(1535, before)).toBe(emptyFormDraws(0, before));
  });

  it('keeps the fourth tracked form and decodes the fifth at every draw with a count of four', () => {
    const filterObjects = [124, 125];
    const bytes = textPdfBytes({
      pages: [
        {
          content: '/A Do /B Do /C Do /D Do /E Do /D Do /E Do /D Do /E Do',
          resources: '/XObject<</A 110 0 R/B 111 0 R/C 112 0 R/D 120 0 R/E 121 0 R>>',
        },
      ],
      objects: [
        ...[110, 111, 112].map(number => form(number, '/BBox[0 0 50 50]', '')),
        ...filterObjects.flatMap((number, index) => [
          form(120 + index, `/BBox[0 0 50 50]/Filter ${String(number)} 0 R`, `${hex(`0 0 ${String(1 + index)} 1 re f`)}>`),
          { number, body: '/ASCIIHexDecode' },
        ]),
      ],
    });
    const interpreted = (options: InterpretOptions) => {
      const filterReads = new Map<number, number>();
      const document = internalsOf(
        loadDocument(bytes, {
          parsedObjectCacheBytes: 0,
          beforeRead: read => {
            if (read.kind === 'object' && filterObjects.includes(read.objectNumber)) {
              filterReads.set(read.objectNumber, (filterReads.get(read.objectNumber) ?? 0) + 1);
            }
          },
        }),
      );
      if (document === undefined) {
        throw new Error('the document has no internals');
      }
      const paints: Array<PaintEvent> = [];
      const result = inOperation(() =>
        interpretPage(document, 0, {
          ...options,
          paint: event => {
            paints.push(event);
          },
        }),
      );
      return { output: { result, paints }, filterReads: filterObjects.map(number => filterReads.get(number)) };
    };
    const unbounded = interpreted({});
    const bounded = interpreted({ maxKeptContentRecords: 4 });
    expect(bounded.output).toStrictEqual(unbounded.output);
    expect([unbounded.filterReads, bounded.filterReads]).toStrictEqual([
      [2, 2],
      [2, 3],
    ]);
  });

  it('tracks every stream for keeping without maxKeptContentBytes, past the 8,192 its default in renderPage holds', () => {
    expect(drawsAfterForms(8192)).toBe(drawsAfterForms(8191));
  }, 120_000);

  it('charges the draws of content it does not keep what kept content charges, when the document keeps the objects its filter names', () => {
    expect(chargedForDraws({ maxKeptContentBytes: 0 })).toBe(chargedForDraws({}));
  });

  it('refuses a maxKeptContentBytes that is not a non-negative safe integer', () => {
    const document = textPdf({ pages: [{ content: '' }] });
    expect(() => inOperation(() => interpretPage(document, 0, { maxKeptContentBytes: Number.NaN }))).toThrow(InvalidArgumentError);
  });
});
