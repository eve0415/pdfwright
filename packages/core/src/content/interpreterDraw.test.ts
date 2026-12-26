import type { TestObject } from '../testing/pdfBuilder.ts';
import type { TestPage } from '../testing/textPdf.ts';
import type { DrawEvent, DrawShape, PaintEvent, TextShowEvent } from './contentEvents.ts';
import type { DrawClip } from './graphicsState.ts';
import type { InterpretOptions } from './interpretOptions.ts';
import type { RawPath } from './rawPath.ts';

import { describe, expect, it, vi } from 'vitest';

import { internalsOf } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfDictionary, pdfInteger, pdfName, pdfReference } from '../object/pdfObject.ts';
import { currentMeter, withOperation } from '../operation/operation.ts';
import { renderPage } from '../render/renderPage.ts';
import { inOperation } from '../testing/inOperation.ts';
import { latin1Text, streamBody } from '../testing/pdfBuilder.ts';
import { textPdf, textPdfBytes } from '../testing/textPdf.ts';

import { paintAlpha } from './contentEvents.ts';
import { interpretPage } from './interpreter.ts';
import { CLIP_GLYPH_BYTES, MAX_CLIP_GLYPHS } from './interpreterLimits.ts';
import { OptionalContent } from './optionalContent.ts';
import { PATH_CLOSE, PATH_CURVE, PATH_LINE, PATH_MOVE } from './rawPath.ts';
import { drawGlyphAt } from './shownGlyphs.ts';

// Code 32 is 278 thousandths wide and code 65 (A) 667, as in Helvetica.
const SIMPLE_FONT: TestObject = {
  number: 101,
  body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/FirstChar 32/LastChar 65/Widths[278 278 355 556 556 889 667 191 333 333 389 584 278 333 278 278 556 556 556 556 556 556 556 556 556 556 278 278 584 584 584 556 1015 667]>>',
};

// A coloured tiling pattern whose cell fills its BBox.
const filledCell = (number: number): TestObject => ({
  number,
  body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<<>>', '0 0 5 5 re f'),
});
const form = (number: number, dictionary: string, content: string): TestObject => ({
  number,
  body: streamBody(`/Type/XObject/Subtype/Form${dictionary}`, content),
});

// A page with a path of each kind, stroke parameters, a clip, a transparency group holding a form that clips, a soft mask, an image, an inline image, a tiling pattern, a shading, text that clips, text in a simple and a Type 3 font, and a printable annotation.
const RICH_OBJECTS: ReadonlyArray<TestObject> = [
  SIMPLE_FONT,
  form(
    110,
    '/BBox[0 0 100 100]/Group<</S/Transparency/I true>>/Resources<</ExtGState<</Q<</ca 0.25>>>>/XObject<</Inner 111 0 R>>>>',
    '/Q gs 1 0 0 rg 0 0 10 10 re f /Inner Do',
  ),
  form(111, '/BBox[0 0 50 40]/Matrix[2 0 0 1 5 0]', '0 0 20 20 re W n 0 1 0 rg 0 0 30 30 re f'),
  form(112, '/BBox[0 0 10 10]/Group<</S/Transparency/CS/DeviceGray>>', '0.5 g 0 0 10 10 re f'),
  { number: 113, body: streamBody('/Type/XObject/Subtype/Image/Width 2/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', 'ab') },
  {
    number: 114,
    body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 115 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]/Resources<<>>>>',
  },
  { number: 115, body: streamBody('', '1000 0 d0 0 0 500 700 re f') },
  { number: 116, body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<<>>', '0 0 1 rg 0 0 5 5 re f') },
  { number: 117, body: '<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 1 0]/Function<</FunctionType 2/Domain[0 1]/C0[1 0 0]/C1[0 0 1]/N 1>>>>' },
  { number: 118, body: '<</Type/Annot/Subtype/Square/Rect[400 400 420 410]/F 4/AP<</N 119 0 R>>>>' },
  form(119, '/BBox[0 0 20 10]', '0 0 1 RG 0 0 20 10 re S'),
];

const RICH_PAGE: TestPage = {
  content: [
    'q 2 0 0 3 10 20 cm 0 0 m 10 0 l 10 10 5 15 0 10 c h 0.2 0.4 0.6 rg f* 4 w 1 J 2 j 5 M [3 1] 2 d 0 0 m 30 0 l S Q',
    'q 0 0 100 100 re W n /Half gs /G Do Q',
    '/Masked gs 50 50 10 10 re f /Unmasked gs',
    'q 20 0 0 10 200 200 cm /Im Do Q',
    'q 30 0 0 10 200 250 cm BI /W 2 /H 1 /CS /G /BPC 8 ID ab EI Q',
    '/Pattern cs /P scn 300 300 50 50 re f',
    'q 300 400 50 50 re W n /Sh sh Q',
    '0 g BT /F1 12 Tf 7 Tr 100 500 Td (AA) Tj ET',
    'BT /F1 12 Tf 0 Tr 100 600 Td (A A) Tj /T3 10 Tf (a) Tj ET',
  ],
  resources:
    '/Font<</F1 101 0 R/T3 114 0 R>>/XObject<</G 110 0 R/Im 113 0 R>>/ExtGState<</Half<</ca 0.5/CA 0.75>>/Masked<</SMask<</S/Luminosity/G 112 0 R>>>>/Unmasked<</SMask/None>>>>/Pattern<</P 116 0 R>>/Shading<</Sh 117 0 R>>',
  entries: '/Annots[118 0 R]',
};

const round = (value: number): number => Math.round(value * 1e6) / 1e6;

const spaceName = (use: PaintEvent['colorSpaces'][number]): string => {
  const family = use.space?.kind === 'array' ? use.space.items[0] : use.space;
  return family?.kind === 'name' ? latin1Text(family.bytes) : (family?.kind ?? 'unknown');
};

// What inspection reads of a paint event.
const paintSummary = (paint: PaintEvent): string =>
  [
    paint.kind,
    paint.sequence,
    paint.hidden,
    paint.context.sources.map(source => source.kind).join('/'),
    paint.colorSpaces.map(use => `${spaceName(use)}[${use.components.join(' ')}]`).join(','),
    paint.colorSpaces.map((_, index) => round(paintAlpha(paint, index))).join(','),
    paint.state.ctm.map(value => round(value)).join(' '),
    paint.state.blendMode,
    paint.state.softMask?.subtype ?? '-',
  ].join(' ');

const textSummary = (text: TextShowEvent): string =>
  [
    text.sequence,
    latin1Text(text.string),
    text.shown.glyphs
      .map(
        (glyph, index) =>
          `${String(glyph.code)}@${String(round(text.shown.textMatrices[6 * index + 4] ?? Number.NaN))},${String(round(text.shown.textMatrices[6 * index + 5] ?? Number.NaN))}`,
      )
      .join(' '),
  ].join(' ');

// Interprets the rich page with paint and text handlers and whatever `options` add, and reports what inspection sees and the processed bytes the interpretation charged.
const inspectRich = (options: InterpretOptions = {}) => {
  const document = textPdf({ pages: [RICH_PAGE], objects: RICH_OBJECTS });
  return withOperation([], { maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => {
    const paints: Array<string> = [];
    const texts: Array<string> = [];
    const result = interpretPage(document, 0, {
      annotations: 'printable',
      ...options,
      paint: event => {
        paints.push(paintSummary(event));
      },
      text: event => {
        texts.push(textSummary(event));
      },
    });
    return { paints, texts, result, charged: currentMeter().used };
  });
};

// What inspection saw of the rich page before draw events existed, recorded from that code.
const RICH_INSPECTION = {
  paints: [
    'fill 0 false page DeviceRGB[0.2 0.4 0.6] 1 2 0 0 3 10 20 Normal -',
    'stroke 1 false page DeviceGray[0] 1 2 0 0 3 10 20 Normal -',
    'clip 2 false page DeviceGray[0],DeviceGray[0] 1,1 1 0 0 1 0 0 Normal -',
    'fill 3 false page/form DeviceRGB[1 0 0] 0.125 1 0 0 1 0 0 Normal -',
    'clip 4 false page/form/form DeviceRGB[1 0 0],DeviceGray[0] 0.125,0.125 2 0 0 1 5 0 Normal -',
    'fill 5 false page/form/form DeviceRGB[0 1 0] 0.125 2 0 0 1 5 0 Normal -',
    'fill 6 false page/soft-mask DeviceGray[0.5] 1 1 0 0 1 0 0 Normal -',
    'fill 7 false page DeviceGray[0] 1 1 0 0 1 0 0 Normal Luminosity',
    'image 8 false page DeviceGray[] 1 20 0 0 10 200 200 Normal -',
    'inline-image 9 false page DeviceGray[] 1 30 0 0 10 200 250 Normal -',
    'fill 10 false page Pattern[] 1 1 0 0 1 0 0 Normal -',
    'fill 11 false page/tiling-pattern DeviceRGB[0 0 1] 1 1 0 0 1 0 0 Normal -',
    'clip 12 false page Pattern[],DeviceGray[0] 1,1 1 0 0 1 0 0 Normal -',
    'shading 13 false page DeviceRGB[] 1 1 0 0 1 0 0 Normal -',
    'text 15 false page DeviceGray[0] 1 1 0 0 1 0 0 Normal -',
    'text 18 false page   1 0 0 1 0 0 Normal -',
    'fill 19 false page/type3-glyph DeviceGray[0] 1 0.01 0 0 0.01 119.344 600 Normal -',
    'stroke 20 false annotation DeviceRGB[0 0 1] 1 1 0 0 1 400 400 Normal -',
  ],
  texts: ['14 AA 65@100,500 65@108.004,500', '16 A A 65@100,600 32@108.004,600 65@111.34,600', '17 a 97@119.344,600'],
  result: { complete: true, warnings: [], operations: 84, stopped: false },
  charged: 39_422,
};

describe('inspection', () => {
  it('sees the paints, text and result it saw before draw events existed, and is charged the same', () => {
    expect(inspectRich()).toStrictEqual(RICH_INSPECTION);
  });
});

const OPERATORS = new Map([
  [PATH_MOVE, 'm'],
  [PATH_LINE, 'l'],
  [PATH_CURVE, 'c'],
  [PATH_CLOSE, 'h'],
]);

// A path as operators with their points, and the matrix it is under.
const pathText = ({ verbs, points, matrix }: RawPath): string => {
  let at = 0;
  const segments = [...verbs].map(verb => {
    const count = verb === PATH_CURVE ? 3 : verb === PATH_CLOSE ? 0 : 1;
    const operands = [...points.subarray(at * 2, (at + count) * 2)].map(value => round(value));
    at += count;
    return [...operands, OPERATORS.get(verb)].join(' ');
  });
  return `${segments.join(' ')} @ ${matrix.map(value => round(value)).join(' ')}`;
};

const matrixText = (matrix: ReadonlyArray<number>): string => matrix.map(value => round(value)).join(' ');

const clipText = (clip: DrawClip): string =>
  clip.kind === 'path'
    ? `${clip.rule} ${pathText(clip.path)}`
    : `glyphs ${clip.glyphs.map(({ glyph, matrix }) => `${String(glyph.code)}@${matrixText(matrix)}`).join(' ')}`;

// The clipping paths in force, innermost first.
const clipChain = (clip: DrawClip | undefined): Array<string> => (clip === undefined ? [] : [clipText(clip), ...clipChain(clip.parent)]);

const shapeText = (shape: DrawShape): string => {
  switch (shape.kind) {
    case 'path': {
      return `${shape.rule} ${pathText(shape.path)}`;
    }
    case 'glyphs': {
      return `glyphs ${shape.glyphs.shown.glyphs
        .map((_, index) => {
          const drawn = drawGlyphAt(shape.glyphs, index);
          return drawn === undefined ? 'missing' : `${String(drawn.glyph.code)}@${matrixText(drawn.matrix)}`;
        })
        .join(' ')}`;
    }
    case 'image': {
      return `image ${String(shape.reference?.objectNumber)}`;
    }
    case 'inline-image': {
      return `inline ${[...shape.parameters.entries()].map(([key, value]) => `${latin1Text(key)}=${value.kind === 'name' ? latin1Text(value.bytes) : value.kind === 'integer' ? String(value.value) : value.kind}`).join(' ')} ${String(shape.image.data.byteLength)} bytes`;
    }
    case 'shading': {
      return `shading ${String(shape.reference?.objectNumber)}`;
    }
  }
};

// Each draw event as text: its sequence, its kind and what a renderer reads of it.
const eventText = (event: DrawEvent): string => {
  switch (event.kind) {
    case 'paint': {
      return `${String(event.sequence)} paint ${event.event.kind} ${shapeText(event.shape)}`;
    }
    case 'clip': {
      return `${String(event.sequence)} clip ${clipText(event.clip)}`;
    }
    case 'begin-group': {
      return `${String(event.sequence)} begin-group ${String(event.reference?.objectNumber)} alpha ${String(event.alpha)} ${event.blendMode} isolated ${String(event.isolated)} knockout ${String(event.knockout)} @ ${matrixText(event.state.ctm)}`;
    }
    case 'begin-soft-mask': {
      return `${String(event.sequence)} begin-soft-mask ${String(event.mask.subtype)} ${String(event.mask.group?.objectNumber)}`;
    }
    case 'begin-tiling': {
      return `${String(event.sequence)} begin-tiling ${String(event.reference?.objectNumber)} for ${String(event.paint)} space ${String(event.space)} alpha ${String(event.alpha)} @ ${matrixText(event.state.ctm)}`;
    }
    default: {
      return `${String(event.sequence)} ${event.kind} ${String(event.begin)}`;
    }
  }
};

// Draws the page, with the document's optional content read when the catalog has some.
const drawRun = (page: TestPage, objects: ReadonlyArray<TestObject> = [], options: InterpretOptions = {}, catalog = '') => {
  const document = textPdf({ pages: [page], objects: [SIMPLE_FONT, ...objects], catalog });
  const events: Array<DrawEvent> = [];
  const result = inOperation(() =>
    interpretPage(document, 0, {
      optionalContent: catalog.includes('/OCProperties') ? new OptionalContent(document) : 'ignore',
      ...options,
      draw: event => {
        events.push(event);
      },
    }),
  );
  return { events, result };
};

const paints = (events: ReadonlyArray<DrawEvent>): Array<Extract<DrawEvent, { readonly kind: 'paint' }>> =>
  events.flatMap(event => (event.kind === 'paint' ? [event] : []));

// A Type 3 font, object 114, whose glyph a (code 97) runs `procedure`, with SIMPLE_FONT as its F1.
const type3Font = (procedure: string): ReadonlyArray<TestObject> => [
  {
    number: 114,
    body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 115 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]/Resources<</Font<</F1 101 0 R>>>>>>',
  },
  { number: 115, body: streamBody('', procedure) },
];

describe('paths', () => {
  // ISO 32000-1:2008, 8.5.2.1, Table 59 and 8.5.3.1, Table 60.
  it('draws each painted path with its curves, closes, fill rule and the CTM it was built under', () => {
    const { events } = drawRun({
      content:
        '2 0.5 0 3 10 20 cm 1 2 m 4 2 l 4 6 5 7 8 9 c 3 3 6 6 v 7 7 9 9 y h f* 0 0 m 5 0 l 5 5 l s 0 0 m 5 0 l 5 5 l S 1 1 2 3 re B* 9 9 m 8 8 l b* 6 6 m 7 6 l b f',
    });
    const matrix = '2 0.5 0 3 10 20';
    expect(events.map(event => eventText(event))).toStrictEqual([
      `0 paint fill even-odd 1 2 m 4 2 l 4 6 5 7 8 9 c 8 9 3 3 6 6 c 7 7 9 9 9 9 c h @ ${matrix}`,
      `1 paint stroke nonzero 0 0 m 5 0 l 5 5 l h @ ${matrix}`,
      `2 paint stroke nonzero 0 0 m 5 0 l 5 5 l @ ${matrix}`,
      `3 paint fill-stroke even-odd 1 1 m 3 1 l 3 4 l 1 4 l h @ ${matrix}`,
      `4 paint fill-stroke even-odd 9 9 m 8 8 l h @ ${matrix}`,
      `5 paint fill-stroke nonzero 6 6 m 7 6 l h @ ${matrix}`,
    ]);
  });

  it('draws a path built under one CTM and painted after a cm that the path does not take', () => {
    const { events } = drawRun({ content: '1 0 0 1 5 0 cm 0 0 m 1 1 l 2 0 0 2 0 0 cm S 0 0 m 1 1 l S' });
    expect(events.map(event => eventText(event))).toStrictEqual([
      '0 paint stroke nonzero 0 0 m 1 1 l @ 1 0 0 1 5 0',
      '1 paint stroke nonzero 0 0 m 1 1 l @ 2 0 0 2 5 0',
    ]);
  });
});

const strokeAt = (y: number): string => `0 ${String(y)} m 19 ${String(y)} l S`;

// The line parameters of a stroke after `setting` follows parameters that are not the initial ones.
const linesAfter = (setting: string, resources: string): ReadonlyArray<unknown> =>
  paints(drawRun({ content: `2 w 1 J 1 j 3 M [5] 1 d ${setting} 0 0 m 1 0 l S`, resources }).events).map(({ event }) => event.state.line);

describe('stroke state', () => {
  it('reads each direct dash pattern once and shares it across saved states and resource aliases', () => {
    using entries = vi.spyOn(PdfDictionaryEntries.prototype, 'get');
    const stroke = '0 0 m 16 0 l S';
    const { events } = drawRun(
      {
        content: `q /A gs ${stroke} q /A gs ${stroke} /B gs ${stroke} /Alias gs ${stroke} Q ${stroke} /C gs ${stroke} /C gs ${stroke} Q`,
        resources: '/ExtGState<</A<</D[[2 5]1]>>/B 110 0 R/Alias 110 0 R/C<</D[[4 111 0 R]3]>>>>',
      },
      [
        { number: 110, body: '<</D[[3 7]2]>>' },
        { number: 111, body: '9' },
      ],
    );
    const lines = paints(events).map(({ event }) => event.state.line);
    const [first, second, third, fourth, , sixth, seventh] = lines;
    expect(lines.map(({ dash, dashPhase }) => [dash, dashPhase])).toStrictEqual([
      [[2, 5], 1],
      [[2, 5], 1],
      [[3, 7], 2],
      [[3, 7], 2],
      [[2, 5], 1],
      [[4, 9], 3],
      [[4, 9], 3],
    ]);
    expect([first?.dash === second?.dash, third?.dash === fourth?.dash, Object.isFrozen(first?.dash), Object.isFrozen(third?.dash)]).toStrictEqual([
      true,
      true,
      true,
      true,
    ]);
    expect(sixth?.dash).toBe(seventh?.dash);
    expect(entries.mock.calls.filter(([name]) => latin1Text(name) === 'D')).toHaveLength(4);
  });

  it('applies a d dash pattern unless all of its lengths are 0', () => {
    // ISO 32000-1:2008, 8.4.3.6: the lengths are not negative and not all 0, so a pattern whose first or last length is 0 is valid.
    const stroke = '0 0 m 16 0 l S';
    const { events } = drawRun({ content: `[2 2 0] 1 d ${stroke} [0 0] 0 d ${stroke} [0 2] 3 d ${stroke} [] 0 d ${stroke}` });
    expect(paints(events).map(({ event }) => [event.state.line.dash, event.state.line.dashPhase])).toStrictEqual([
      [[2, 2, 0], 1],
      [[2, 2, 0], 1],
      [[0, 2], 3],
      [[], 0],
    ]);
  });

  it('shares the dash array when an indirect ExtGState is parsed again', () => {
    const bytes = textPdfBytes({
      pages: [{ content: '/A Do /B Do /A Do', resources: '/XObject<</A 110 0 R/B 111 0 R>>' }],
      objects: [
        form(110, '/BBox[0 0 30 20]/Resources<</ExtGState<</D 112 0 R>>>>', '/D gs 0 5 m 15 5 l S'),
        form(111, '/BBox[0 0 30 20]/Resources<</ExtGState<</D 113 0 R>>>>', '/D gs 0 10 m 15 10 l S'),
        { number: 112, body: '<</D[[2 5]1]>>' },
        { number: 113, body: '<</D[[3 7]2]>>' },
      ],
    });
    const reads: Array<number> = [];
    const document = loadDocument(bytes, {
      parsedObjectCacheBytes: 0,
      beforeRead: read => {
        if (read.kind === 'object' && (read.objectNumber === 112 || read.objectNumber === 113)) {
          reads.push(read.objectNumber);
        }
      },
    });
    const parts = internalsOf(document);
    if (parts === undefined) {
      throw new Error('the document has no internals');
    }
    const events: Array<DrawEvent> = [];
    withOperation([document], parts, () =>
      interpretPage(parts, 0, {
        draw: event => {
          events.push(event);
        },
      }),
    );
    const lines = paints(events).map(({ event }) => event.state.line);
    const [first, , last] = lines;
    expect({ reads, lines: lines.map(({ dash, dashPhase }) => [dash, dashPhase]), shared: first?.dash === last?.dash }).toStrictEqual({
      reads: [112, 113, 112],
      lines: [
        [[2, 5], 1],
        [[3, 7], 2],
        [[2, 5], 1],
      ],
      shared: true,
    });
  });

  it('keeps the previous dash for malformed arrays and phases, and applies a later valid selection', () => {
    const stroke = '0 0 m 16 0 l S';
    const { events, result } = drawRun(
      {
        content: `/Good gs ${stroke} /Scalar gs ${stroke} /Lengths gs ${stroke} /Nonnumeric gs ${stroke} /Negative gs ${stroke} /Phase gs ${stroke} /Large gs ${stroke} /Extra gs ${stroke} /Both gs ${stroke} /Zero gs ${stroke} /Solid gs ${stroke} /Good gs ${stroke}`,
        resources:
          '/ExtGState<</Good<</D[[2 5]1]>>/Scalar<</D 1>>/Lengths<</D[[-2 110 1 R]1]>>/Nonnumeric<</D[[3 /N]0]>>/Negative<</D[[3 -1]0]>>/Phase<</D[[2 5]/N]>>/Large<</D[[2 5]2147483648]>>/Extra<</D[[2 5]1 110 1 R]>>/Both<</D[300 1 R 301 1 R]>>/Zero<</D[[0 0]1]>>/Solid<</D[[]3]>>>>',
      },
      [
        { number: 110, body: '4' },
        { number: 300, body: '[3 4]' },
        { number: 301, body: '2' },
      ],
    );
    const lines = paints(events).map(({ event }) => event.state.line);
    const dashed = { width: 1, cap: 0, join: 0, miterLimit: 10, dash: [2, 5], dashPhase: 1 };
    expect({ lines, result }).toStrictEqual({
      lines: [
        dashed,
        dashed,
        dashed,
        dashed,
        dashed,
        dashed,
        { ...dashed, dashPhase: 2_147_483_648 },
        { ...dashed, dashPhase: 2_147_483_648 },
        { ...dashed, dashPhase: 2_147_483_648 },
        { ...dashed, dashPhase: 2_147_483_648 },
        { ...dashed, dash: [], dashPhase: 3 },
        dashed,
      ],
      result: {
        complete: false,
        warnings: [110, 110, 300, 301].map(number => ({
          code: 'content-unreadable',
          detail: `an object cannot be read: reference ${String(number)} 1 R names generation 1, but the in-use entry has generation 0`,
          reason: 'generation-mismatch',
        })),
        operations: 48,
        stopped: false,
      },
    });
    expect(lines.at(-1)?.dash).toBe(lines[0]?.dash);
  });

  it.each([
    { part: 'length', number: 111, replacement: pdfInteger(7), pattern: '[5 7] 1' },
    { part: 'array', number: 112, replacement: pdfArray([pdfInteger(5)]), pattern: '[5] 1' },
    { part: 'phase', number: 113, replacement: pdfInteger(3), pattern: '[5 2] 3' },
    { part: 'entry', number: 114, replacement: pdfArray([pdfArray([pdfInteger(1), pdfInteger(4)]), pdfInteger(0)]), pattern: '[1 4] 0' },
  ])('draws new dash values after editing the $part during rendering and sees a replaced ExtGState on the next render', ({ number, replacement, pattern }) => {
    const font = 'BT /F 1 Tf 0 16 Td (A) Tj ET';
    const resources = '/ExtGState<</Dash 110 0 R>>/Font<</F 101 0 R>>';
    const content = `/Dash gs ${strokeAt(3)} ${font} /Dash gs ${strokeAt(9)} /Dash gs ${strokeAt(13)}`;
    const bytes = textPdfBytes({
      pages: [{ content, resources, mediaBox: '0 0 20 20' }],
      objects: [
        SIMPLE_FONT,
        { number: 110, body: '<</D 114 0 R>>' },
        { number: 111, body: '2' },
        { number: 112, body: '[5 111 0 R]' },
        { number: 113, body: '1' },
        { number: 114, body: '[112 0 R 113 0 R]' },
      ],
    });
    const document = loadDocument(bytes);
    const size = { kind: 'fit', width: 20, height: 20 } as const;
    const expected = (first: string, second: string, withProvider = false) =>
      renderPage(
        loadDocument(
          textPdfBytes({
            pages: [{ content: `${first} d ${strokeAt(3)} ${font} ${second} d ${strokeAt(9)} ${strokeAt(13)}`, resources, mediaBox: '0 0 20 20' }],
            objects: [SIMPLE_FONT],
          }),
        ),
        0,
        withProvider ? { size, fontProvider: () => undefined } : { size },
      );
    const before = renderPage(document, 0, { size });
    using entries = vi.spyOn(PdfDictionaryEntries.prototype, 'get');
    const edited = renderPage(document, 0, {
      size,
      fontProvider: () => {
        document.set(pdfReference(number, 0), replacement);
        return undefined;
      },
    });
    const next = pdfDictionary(new PdfDictionaryEntries([[pdfName('D').bytes, pdfArray([pdfArray([pdfInteger(3), pdfInteger(8)]), pdfInteger(0)])]]));
    document.set(pdfReference(110, 0), next);
    const after = renderPage(document, 0, { size });
    expect([before, edited, after]).toStrictEqual([expected('[5 2] 1', '[5 2] 1'), expected('[5 2] 1', pattern, true), expected('[3 8] 0', '[3 8] 0')]);
    expect(entries.mock.calls.filter(([name]) => latin1Text(name) === 'D')).toHaveLength(4);
  });

  // 8.4.3 and Table 52; Table 58 for LW, LC, LJ, ML and D.
  it('carries w, J, j, M and d into each paint, ignores values outside their range, and restores them with Q', () => {
    const { events } = drawRun({ content: '0 0 m 1 0 l S 3 w 1 J 2 j 4.5 M [3 1] 0.5 d 0 0 m 1 0 l S q -1 w 5 J 3 j 0 M 0 0 m 1 0 l S Q 0 0 m 1 0 l S' });
    expect(paints(events).map(({ event }) => event.state.line)).toStrictEqual([
      { width: 1, cap: 0, join: 0, miterLimit: 10, dash: [], dashPhase: 0 },
      { width: 3, cap: 1, join: 2, miterLimit: 4.5, dash: [3, 1], dashPhase: 0.5 },
      { width: 3, cap: 1, join: 2, miterLimit: 4.5, dash: [3, 1], dashPhase: 0.5 },
      { width: 3, cap: 1, join: 2, miterLimit: 4.5, dash: [3, 1], dashPhase: 0.5 },
    ]);
    expect(events).toHaveLength(4);
  });

  it('carries the LW, LC, LJ, ML and D entries of gs into each paint, ignores values outside their range, and restores them with Q', () => {
    const { events } = drawRun({
      content: 'q /L gs 0 0 m 1 0 l S /Bad gs 0 0 m 1 0 l S Q 0 0 m 1 0 l S',
      resources: '/ExtGState<</L<</LW 0.25/LC 2/LJ 1/ML 2.5/D[[2 4 6]1.5]>>/Bad<</LW -2/LC 3/LJ 3/ML 0/D[[0 0]0]>>>>',
    });
    expect(paints(events).map(({ event }) => event.state.line)).toStrictEqual([
      { width: 0.25, cap: 2, join: 1, miterLimit: 2.5, dash: [2, 4, 6], dashPhase: 1.5 },
      { width: 0.25, cap: 2, join: 1, miterLimit: 2.5, dash: [2, 4, 6], dashPhase: 1.5 },
      { width: 1, cap: 0, join: 0, miterLimit: 10, dash: [], dashPhase: 0 },
    ]);
  });

  it('takes in LW, LC, LJ, ML and D exactly the values w, J, j, M and d take', () => {
    // Each row of values is given to the operators and to the entries of a graphics state parameter dictionary.
    const cases = [
      [4_000_000_000, 2, 2, 3_000_000_000, '[4000000000 1]', 2_147_483_648],
      [0, 0, 0, 0.5, '[0 1]', -1],
      [-1, 3, 3, 0, '[0 0]', 0],
      ['/N', '1.0', -1, -1, '[1 -1]', 0],
    ] as const;
    const read = cases.map(([width, cap, join, miter, dash, phase]) => [
      linesAfter(`${String(width)} w ${String(cap)} J ${String(join)} j ${String(miter)} M ${dash} ${String(phase)} d`, ''),
      linesAfter('/L gs', `/ExtGState<</L<</LW ${String(width)}/LC ${String(cap)}/LJ ${String(join)}/ML ${String(miter)}/D[${dash}${String(phase)}]>>>>`),
    ]);
    const kept = { width: 2, cap: 1, join: 1, miterLimit: 3, dash: [5], dashPhase: 1 };
    expect(read).toStrictEqual(
      [
        { width: 4_000_000_000, cap: 2, join: 2, miterLimit: 3_000_000_000, dash: [4_000_000_000, 1], dashPhase: 2_147_483_648 },
        { width: 0, cap: 0, join: 0, miterLimit: 0.5, dash: [0, 1], dashPhase: -1 },
        kept,
        kept,
      ].map(line => [[line], [line]]),
    );
  });

  it('keeps the initial line parameters for inspection, which reads none of them', () => {
    const document = textPdf({
      pages: [{ content: '3 w [3 1] 0.5 d /L gs 0 0 m 1 0 l S', resources: '/ExtGState<</L<</LW 0.25/LC 2/LJ 1/ML 2.5/D[[2 4 6]1.5]>>>>' }],
    });
    const lines: Array<unknown> = [];
    inOperation(() =>
      interpretPage(document, 0, {
        paint: event => {
          lines.push(event.state.line);
        },
      }),
    );
    expect(lines).toStrictEqual([{ width: 1, cap: 0, join: 0, miterLimit: 10, dash: [], dashPhase: 0 }]);
  });
});

// The sources of each clip event and its path node's origin, or `glyphs`.
const origins = (events: ReadonlyArray<DrawEvent>): Array<string> =>
  events.flatMap(event =>
    event.kind === 'clip'
      ? [`${event.context.sources.map(source => source.kind).join('/')} ${event.clip.kind === 'path' ? event.clip.origin : event.clip.kind}`]
      : [],
  );

describe('clips', () => {
  // 8.5.4: the clip changes after the paint, and Q restores it.
  it('adds W and W* paths to the clip after the paint, and Q restores the clip', () => {
    const { events } = drawRun({ content: 'q 1 0 0 1 5 5 cm 0 0 10 10 re W n 0 0 4 4 re W* f Q 1 1 m 2 2 l S' });
    expect(events.map(event => eventText(event))).toStrictEqual([
      '0 clip nonzero 0 0 m 10 0 l 10 10 l 0 10 l h @ 1 0 0 1 5 5',
      '1 paint fill nonzero 0 0 m 4 0 l 4 4 l 0 4 l h @ 1 0 0 1 5 5',
      '2 clip even-odd 0 0 m 4 0 l 4 4 l 0 4 l h @ 1 0 0 1 5 5',
      '3 paint stroke nonzero 1 1 m 2 2 l @ 1 0 0 1 0 0',
    ]);
    const [first, , second, after] = events;
    expect(paints(events).map(({ event }) => clipChain(event.state.drawClip))).toStrictEqual([['nonzero 0 0 m 10 0 l 10 10 l 0 10 l h @ 1 0 0 1 5 5'], []]);
    expect(first?.kind === 'clip' && second?.kind === 'clip' && second.clip.parent === first.clip).toBe(true);
    expect(after?.kind === 'paint' && after.event.state.drawClip).toBeUndefined();
  });

  // 9.3.6: glyphs shown in render modes 4 to 7 are combined into one clipping path at ET.
  it('adds the glyphs of clipping render modes to the clip at ET, after the text they fill, inside the clip before them', () => {
    const { events } = drawRun({
      content: '0 0 500 500 re W n BT /F1 10 Tf 7 Tr 100 200 Td (A) Tj 4 Tr (AA) Tj ET 0 0 1 1 re f',
      resources: '/Font<</F1 101 0 R>>',
    });
    expect(events.map(event => eventText(event))).toStrictEqual([
      '0 clip nonzero 0 0 m 500 0 l 500 500 l 0 500 l h @ 1 0 0 1 0 0',
      '1 paint text glyphs 65@10 0 0 10 106.67 200 65@10 0 0 10 113.34 200',
      '2 clip glyphs 65@10 0 0 10 100 200 65@10 0 0 10 106.67 200 65@10 0 0 10 113.34 200',
      '3 paint fill nonzero 0 0 m 1 0 l 1 1 l 0 1 l h @ 1 0 0 1 0 0',
    ]);
    const [box, , glyphs] = events;
    expect(box?.kind === 'clip' && glyphs?.kind === 'clip' && glyphs.clip.parent === box.clip).toBe(true);
    expect(paints(events).map(({ event }) => clipChain(event.state.drawClip).length)).toStrictEqual([1, 2]);
  });

  // 9.4.1: text objects cannot nest, and BT begins a new one as it does for inspection, whose clip mode it resets.
  it('adds to the clip only the glyphs shown after a BT that an open text object meets', () => {
    const { events } = drawRun({ content: 'BT /F1 10 Tf 7 Tr (A) Tj BT /F1 10 Tf 7 Tr (AA) Tj ET', resources: '/Font<</F1 101 0 R>>' });
    expect(events.map(event => eventText(event))).toStrictEqual(['0 clip glyphs 65@10 0 0 10 0 0 65@10 0 0 10 6.67 0']);
  });

  it('adds no glyph of a text object a glyph procedure leaves open to the clip of the text object that showed the glyph', () => {
    const { events } = drawRun({ content: 'BT /T3 10 Tf 7 Tr (a) Tj ET 0 0 1 1 re f', resources: '/Font<</T3 114 0 R>>' }, [
      {
        number: 114,
        body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 115 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]/Resources<</Font<</F1 101 0 R>>>>>>',
      },
      { number: 115, body: streamBody('', '1000 0 d0 BT /F1 500 Tf 7 Tr (A) Tj') },
    ]);
    expect(events.map(event => eventText(event))).toStrictEqual(['0 paint fill nonzero 0 0 m 1 0 l 1 1 l 0 1 l h @ 1 0 0 1 0 0']);
  });

  it('adds no clip for a text object whose clipping text added no glyph', () => {
    const { events } = drawRun({ content: 'BT /F1 10 Tf 7 Tr () Tj ET BT 7 Tr /T3 10 Tf (a) Tj ET', resources: '/Font<</F1 101 0 R/T3 114 0 R>>' }, [
      RICH_OBJECTS[5] ?? SIMPLE_FONT,
      RICH_OBJECTS[6] ?? SIMPLE_FONT,
    ]);
    // The Type 3 glyph is drawn by its procedure, which "Only a value of 3 for text rendering mode" stops.
    expect(events.map(event => eventText(event))).toStrictEqual(['0 paint fill nonzero 0 0 m 500 0 l 500 700 l 0 700 l h @ 0.01 0 0 0.01 0 0']);
  });

  // 8.10.1 and Table 95: a form's BBox clips it, a transparency group (11.6.6) and a soft mask's group (11.6.5.2) among forms, and an annotation's appearance stream is a form (12.5.5); 8.7.3.1, Table 75: a tiling cell is clipped by its BBox.
  it('tells the BBox of a form, group, soft mask group, tiling cell and annotation appearance from a clip the content makes', () => {
    expect(
      origins(
        drawRun(
          RICH_PAGE,
          RICH_OBJECTS.filter(object => object !== SIMPLE_FONT),
          { annotations: 'printable' },
        ).events,
      ),
    ).toStrictEqual([
      'page content',
      'page/form bbox',
      'page/form/form bbox',
      'page/form/form content',
      'page/soft-mask bbox',
      'page/tiling-pattern bbox',
      'page content',
      'page glyphs',
      'annotation bbox',
    ]);
    // 8.5.4: a W ended by a paint adds a clip the content makes, as one ended by n does.
    expect(origins(drawRun({ content: '0 0 5 5 re W f 0 0 5 5 re W* S' }).events)).toStrictEqual(['page content', 'page content']);
  });
});

// The shape each paint handler call is given, and each draw paint event's, by the paint's sequence.
const shapesOf = (
  draw: boolean,
): {
  readonly given: ReadonlyMap<number, DrawShape | undefined>;
  readonly kinds: ReadonlyMap<number, string>;
  readonly drawn: ReadonlyMap<number, DrawShape>;
} => {
  const document = textPdf({ pages: [RICH_PAGE], objects: RICH_OBJECTS });
  const given = new Map<number, DrawShape | undefined>();
  const kinds = new Map<number, string>();
  const drawn = new Map<number, DrawShape>();
  inOperation(() =>
    interpretPage(document, 0, {
      annotations: 'printable',
      paint: (event, _font, shape) => {
        given.set(event.sequence, shape);
        kinds.set(event.sequence, event.kind);
      },
      ...(draw
        ? {
            draw: (event: DrawEvent) => {
              if (event.kind === 'paint') {
                drawn.set(event.event.sequence, event.shape);
              }
            },
          }
        : null),
    }),
  );
  return { given, kinds, drawn };
};

describe('paint shapes', () => {
  it('gives the paint handler the shape of the draw event made with the same paint event, and none to a paint without one', () => {
    const { given, drawn, kinds } = shapesOf(true);
    // The clips that n ends and the Type 3 text, whose glyph procedure paints for it, draw nothing.
    expect([...given].flatMap(([sequence, shape]) => (shape === undefined ? [`${String(sequence)} ${kinds.get(sequence) ?? ''}`] : []))).toStrictEqual([
      '2 clip',
      '4 clip',
      '12 clip',
      '15 text',
    ]);
    expect([...given].flatMap(([sequence, shape]) => (shape === undefined ? [] : [sequence]))).toStrictEqual([...drawn.keys()]);
    expect([...drawn].every(([sequence, shape]) => given.get(sequence) === shape)).toBe(true);
  });

  it('gives the paint handler no shape without a draw handler', () => {
    // Each paint site builds its shape only when there is a draw handler, and the paint handler receives that shape as built.
    const { given } = shapesOf(false);
    expect([given.size, [...given.values()].every(shape => shape === undefined)]).toStrictEqual([18, true]);
  });
});

// Group 10 is on and group 11 off; form 140 paints inside its BBox.
const OC_OBJECTS: ReadonlyArray<TestObject> = [
  { number: 10, body: '<</Type/OCG/Name(On)>>' },
  { number: 11, body: '<</Type/OCG/Name(Off)>>' },
  form(140, '/BBox[0 0 10 10]', '0 0 1 1 re f'),
];
const OC_CATALOG = '/OCProperties<</OCGs[10 0 R 11 0 R]/D<</OFF[11 0 R]>>>>';
const layer = (name: string): string => `/OC /${name} BDC /Fm Do BT /F1 12 Tf 7 Tr (A) Tj ET 0 0 5 5 re W n EMC`;

describe('clip event context', () => {
  // 8.11.3.1: content optional content hides "shall not be drawn", while a clip it makes still applies; the clip events say which, with the sequences open around them.
  it('gives each clip event the open marked-content sequences and whether optional content hides the content around it', () => {
    const { events } = drawRun(
      { content: `/Tx BMC ${layer('Off')} ${layer('On')} EMC`, resources: '/Properties<</On 10 0 R/Off 11 0 R>>/XObject<</Fm 140 0 R>>/Font<</F1 101 0 R>>' },
      OC_OBJECTS,
      {},
      OC_CATALOG,
    );
    expect(
      events.flatMap(event =>
        event.kind === 'clip'
          ? [
              `${event.clip.kind === 'path' ? event.clip.origin : event.clip.kind} hidden ${String(event.hidden)} in ${event.markedContent.map(marked => `${latin1Text(marked.tag)}:${String(marked.optionalContent)}`).join(',')}`,
            ]
          : [],
      ),
    ).toStrictEqual([
      'bbox hidden true in Tx:undefined,OC:hidden',
      'glyphs hidden true in Tx:undefined,OC:hidden',
      'content hidden true in Tx:undefined,OC:hidden',
      'bbox hidden false in Tx:undefined,OC:visible',
      'glyphs hidden false in Tx:undefined,OC:visible',
      'content hidden false in Tx:undefined,OC:visible',
    ]);
  });

  it('gives a clip event that follows the paint event of its n the same marked content and hiding as that paint event', () => {
    const seen: Array<string> = [];
    const document = textPdf({
      pages: [{ content: `${layer('Off')} ${layer('On')}`, resources: '/Properties<</On 10 0 R/Off 11 0 R>>/XObject<</Fm 140 0 R>>/Font<</F1 101 0 R>>' }],
      objects: [SIMPLE_FONT, ...OC_OBJECTS],
      catalog: OC_CATALOG,
    });
    inOperation(() =>
      interpretPage(document, 0, {
        optionalContent: new OptionalContent(document),
        paint: event => {
          if (event.kind === 'clip') {
            seen.push(`paint ${String(event.hidden)} ${String(event.markedContent.length)}`);
          }
        },
        draw: event => {
          if (event.kind === 'clip' && event.clip.kind === 'path' && event.clip.origin === 'content') {
            seen.push(`clip ${String(event.hidden)} ${String(event.markedContent.length)}`);
          }
        },
      }),
    );
    expect(seen).toStrictEqual(['paint true 1', 'clip true 1', 'paint false 1', 'clip false 1']);
  });
});

describe('groups', () => {
  // 11.6.6 and 11.6.4.4: each group is composited with its own alpha constant, which inspection folds into the paints inside it.
  it('encloses nested groups in begin and end events with their own alpha, and a clip in a form in them ends with the form', () => {
    const { events } = drawRun({ content: '/A gs /G1 Do 0 0 1 1 re f', resources: '/XObject<</G1 110 0 R>>/ExtGState<</A<</ca 0.5/BM/Multiply>>>>' }, [
      form(
        110,
        '/BBox[0 0 100 100]/Matrix[1 0 0 1 10 0]/Group<</S/Transparency/I true>>/Resources<</XObject<</G2 111 0 R>>/ExtGState<</B<</ca 0.25>>>>>>',
        '/B gs /G2 Do',
      ),
      form(111, '/BBox[0 0 50 50]/Group<</S/Transparency/K true>>/Resources<</XObject<</F 112 0 R>>>>', '/F Do 0 0 3 3 re f'),
      form(112, '/BBox[0 0 20 20]/Matrix[2 0 0 1 0 0]', '0 0 5 5 re W n 0 0 9 9 re f'),
    ]);
    const g1 = 'nonzero 0 0 m 100 0 l 100 100 l 0 100 l h @ 1 0 0 1 10 0';
    const g2 = 'nonzero 0 0 m 50 0 l 50 50 l 0 50 l h @ 1 0 0 1 10 0';
    const box = 'nonzero 0 0 m 20 0 l 20 20 l 0 20 l h @ 2 0 0 1 10 0';
    const clip = 'nonzero 0 0 m 5 0 l 5 5 l 0 5 l h @ 2 0 0 1 10 0';
    expect(events.map(event => eventText(event))).toStrictEqual([
      '0 begin-group 110 alpha 0.5 Multiply isolated true knockout false @ 1 0 0 1 10 0',
      `1 clip ${g1}`,
      '2 begin-group 111 alpha 0.25 Normal isolated false knockout true @ 1 0 0 1 10 0',
      `3 clip ${g2}`,
      `4 clip ${box}`,
      `5 clip ${clip}`,
      '6 paint fill nonzero 0 0 m 9 0 l 9 9 l 0 9 l h @ 2 0 0 1 10 0',
      '7 paint fill nonzero 0 0 m 3 0 l 3 3 l 0 3 l h @ 1 0 0 1 10 0',
      '8 end-group 2',
      '9 end-group 0',
      '10 paint fill nonzero 0 0 m 1 0 l 1 1 l 0 1 l h @ 1 0 0 1 0 0',
    ]);
    expect(
      paints(events).map(({ event }) => [clipChain(event.state.drawClip), event.state.fillAlpha, paintAlpha(event, 0), event.state.blendMode]),
    ).toStrictEqual([
      [[clip, box, g2, g1], 1, 0.125, 'Normal'],
      [[g2, g1], 1, 0.125, 'Normal'],
      [[], 0.5, 0.5, 'Multiply'],
    ]);
  });

  // 8.10.2, Table 95: the group's BBox clips it, intersected with the clip in force at Do, which begin-group gives.
  it('gives begin-group the clip in force where the group is drawn, which its BBox clip takes as its parent', () => {
    const { events } = drawRun({ content: '0 0 50 50 re W n /G Do', resources: '/XObject<</G 110 0 R>>' }, [
      form(110, '/BBox[0 0 10 10]/Group<</S/Transparency>>', '0 0 1 1 re f'),
    ]);
    expect(events.map(event => event.kind)).toStrictEqual(['clip', 'begin-group', 'clip', 'paint', 'end-group']);
    const [pageClip, begin, boxClip] = events;
    if (pageClip?.kind !== 'clip' || begin?.kind !== 'begin-group' || boxClip?.kind !== 'clip') {
      throw new Error('the events are not those expected');
    }
    expect([begin.clip === pageClip.clip, boxClip.clip.parent === pageClip.clip, begin.clip === boxClip.clip]).toStrictEqual([true, true, false]);
  });

  it('gives begin-group no clip when none is in force where the group is drawn', () => {
    const { events } = drawRun({ content: '/G Do', resources: '/XObject<</G 110 0 R>>' }, [
      form(110, '/BBox[0 0 10 10]/Group<</S/Transparency>>', '0 0 1 1 re f'),
    ]);
    expect(events.map(event => event.kind)).toStrictEqual(['begin-group', 'clip', 'paint', 'end-group']);
    const [begin, boxClip] = events;
    expect([begin?.kind === 'begin-group' && begin.clip, boxClip?.kind === 'clip' && boxClip.clip.parent]).toStrictEqual([undefined, undefined]);
  });

  // 11.6.5.2: the soft mask's group is drawn where gs sets it, and the paints after it carry the mask.
  it('encloses the drawing of a soft mask group in soft-mask events, gives later paints the mask and drops it where SMask None removes it', () => {
    const { events } = drawRun(
      { content: '/M gs 0 0 10 10 re f /N gs 0 0 1 1 re f', resources: '/ExtGState<</M<</SMask<</S/Luminosity/G 112 0 R/BC[0.2]>>>>/N<</SMask/None>>>>' },
      [form(112, '/BBox[0 0 10 10]/Group<</S/Transparency/CS/DeviceGray>>', '0.5 g 0 0 10 10 re f')],
    );
    expect(events.map(event => eventText(event))).toStrictEqual([
      '0 begin-soft-mask Luminosity 112',
      '1 clip nonzero 0 0 m 10 0 l 10 10 l 0 10 l h @ 1 0 0 1 0 0',
      '2 paint fill nonzero 0 0 m 10 0 l 10 10 l 0 10 l h @ 1 0 0 1 0 0',
      '3 end-soft-mask 0',
      '4 paint fill nonzero 0 0 m 10 0 l 10 10 l 0 10 l h @ 1 0 0 1 0 0',
      '5 drop-soft-mask 0',
      '6 paint fill nonzero 0 0 m 1 0 l 1 1 l 0 1 l h @ 1 0 0 1 0 0',
    ]);
    const [begin] = events;
    const masked = paints(events).map(({ event }) => event.state.softMask);
    expect(begin?.kind === 'begin-soft-mask' && masked[1] === begin.mask && masked[2] === undefined).toBe(true);
    expect(begin?.kind === 'begin-soft-mask' && begin.mask.dictionary.get(Uint8Array.from([0x42, 0x43]))).toStrictEqual({
      kind: 'array',
      items: [{ kind: 'real', value: 0.2 }],
    });
    expect(paints(events).map(({ event }) => event.context.sources.map(source => source.kind).join('/'))).toStrictEqual(['page/soft-mask', 'page', 'page']);
  });

  // 11.6.7: the cell is composited with the alpha of the paint that draws it.
  it('draws a tiling cell after its paint with the paint own alpha, inside a group whose alpha inspection folds into it', () => {
    const { events } = drawRun({ content: '/Q gs /G Do', resources: '/XObject<</G 110 0 R>>/ExtGState<</Q<</ca 0.25>>>>' }, [
      form(
        110,
        '/BBox[0 0 100 100]/Group<</S/Transparency>>/Resources<</ExtGState<</H<</ca 0.5>>>>/Pattern<</P 111 0 R>>>>',
        '/H gs /Pattern cs /P scn 0 0 10 10 re f',
      ),
      {
        number: 111,
        body: streamBody(
          '/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 5 5]/XStep 10/YStep 10/Matrix[1 0 0 1 3 4]/Resources<<>>',
          '0 0 1 rg 0 0 50 50 re f',
        ),
      },
    ]);
    const cellBox = 'nonzero 0 0 m 5 0 l 5 5 l 0 5 l h @ 1 0 0 1 3 4';
    expect(events.map(event => eventText(event))).toStrictEqual([
      '0 begin-group 110 alpha 0.25 Normal isolated false knockout false @ 1 0 0 1 0 0',
      '1 clip nonzero 0 0 m 100 0 l 100 100 l 0 100 l h @ 1 0 0 1 0 0',
      '2 paint fill nonzero 0 0 m 10 0 l 10 10 l 0 10 l h @ 1 0 0 1 0 0',
      '3 begin-tiling 111 for 2 space 0 alpha 0.5 @ 1 0 0 1 3 4',
      `4 clip ${cellBox}`,
      '5 paint fill nonzero 0 0 m 50 0 l 50 50 l 0 50 l h @ 1 0 0 1 3 4',
      '6 end-tiling 3',
      '7 end-group 0',
    ]);
    // Table 75: the BBox clips the cell, whose content reaches past it; the group's BBox lies in the page space the cell is repeated across and clips the paint, not the cell.
    expect(paints(events).map(({ event }) => [clipChain(event.state.drawClip), paintAlpha(event, 0)])).toStrictEqual([
      [['nonzero 0 0 m 100 0 l 100 100 l 0 100 l h @ 1 0 0 1 0 0'], 0.125],
      [[cellBox], 0.125],
    ]);
    // The cell's clip is made in the cell, as its paints are.
    expect(events.flatMap(event => (event.kind === 'clip' ? [event.context.sources.map(source => source.kind).join('/')] : []))).toStrictEqual([
      'page/form',
      'page/form/tiling-pattern',
    ]);
  });

  it("gives each cell the index of the paint's own space whose pattern it is, the fill's before the stroke's", () => {
    const { events } = drawRun({ content: '/Pattern cs /P scn /Pattern CS /Q SCN 0 0 10 10 re B', resources: '/Pattern<</P 111 0 R/Q 112 0 R>>' }, [
      filledCell(111),
      filledCell(112),
    ]);
    expect(
      events.flatMap(event =>
        event.kind === 'begin-tiling' ? [`${String(event.reference?.objectNumber)} for ${String(event.paint)} space ${String(event.space)}`] : [],
      ),
    ).toStrictEqual(['111 for 0 space 0', '112 for 0 space 1']);
  });

  it('reports whether a group or a cell is hidden, the soft mask a group is drawn with, and whether a cell is coloured', () => {
    const { events } = drawRun(
      {
        content: '/M gs /OC /Off BDC /G Do /Pattern cs 0.5 /P scn 0 0 1 1 re f EMC',
        resources:
          '/XObject<</G 110 0 R>>/ExtGState<</M<</SMask<</S/Alpha/G 112 0 R>>>>>>/Properties<</Off 11 0 R>>/Pattern<</P 111 0 R>>/ColorSpace<</CS0[/Pattern/DeviceGray]>>',
      },
      [
        { number: 11, body: '<</Type/OCG/Name(Off)>>' },
        form(110, '/BBox[0 0 10 10]/Group<</S/Transparency>>', '0 0 1 1 re f'),
        { number: 111, body: streamBody('/PatternType 1/PaintType 2/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<<>>', '0 0 5 5 re f') },
        form(112, '/BBox[0 0 10 10]/Group<</S/Transparency>>', '0 0 10 10 re f'),
      ],
      {},
      '/OCProperties<</OCGs[11 0 R]/D<</OFF[11 0 R]>>>>',
    );
    const mask = events.find(event => event.kind === 'begin-soft-mask');
    const group = events.find(event => event.kind === 'begin-group');
    const cell = events.find(event => event.kind === 'begin-tiling');
    expect([group?.kind === 'begin-group' && group.hidden, cell?.kind === 'begin-tiling' && [cell.hidden, cell.coloured]]).toStrictEqual([true, [true, false]]);
    expect(mask?.kind === 'begin-soft-mask' && group?.kind === 'begin-group' && group.softMask === mask.mask).toBe(true);
  });

  it('gives the group events of a group drawn at alpha 0.25 inside one at 0.5 apart from the inspection alpha', () => {
    const { events } = drawRun({ content: '/A gs /G Do', resources: '/XObject<</G 110 0 R>>/ExtGState<</A<</ca 0.5>>>>' }, [
      form(110, '/BBox[0 0 100 100]/Group<</S/Transparency>>/Resources<</XObject<</H 111 0 R>>/ExtGState<</B<</ca 0.25>>>>>>', '/B gs /H Do'),
      form(111, '/BBox[0 0 100 100]/Group<</S/Transparency>>', '0 0 1 1 re f'),
    ]);
    const alphas = events.flatMap(event => (event.kind === 'begin-group' ? [event.alpha] : []));
    expect(alphas).toStrictEqual([0.5, 0.25]);
    expect(paints(events).map(({ event }) => [event.state.fillAlpha, paintAlpha(event, 0)])).toStrictEqual([[1, 0.125]]);
  });
});

describe('text', () => {
  // 9.4.4: Trm = [Tfs × Th, 0, 0, Tfs, 0, Trise] × Tm × CTM, with the glyph displacements of 9.4.4 between glyphs.
  it('draws each glyph with its text rendering matrix', () => {
    const { events } = drawRun({ content: '2 0 0 3 5 7 cm BT /F1 10 Tf 150 Tz 2 Ts 1 Tc 20 30 Td (A A) Tj ET', resources: '/Font<</F1 101 0 R>>' });
    // Glyph A advances (6.67 + 1) × 1.5 = 11.505 and the space (2.78 + 1) × 1.5 = 5.67 in text space, doubled by the CTM.
    expect(events.map(event => eventText(event))).toStrictEqual(['0 paint text glyphs 65@30 0 0 30 45 103 32@30 0 0 30 68.01 103 65@30 0 0 30 79.35 103']);
  });

  it('draws text shown inside a Type 3 glyph procedure, and not the Type 3 text itself', () => {
    const { events } = drawRun({ content: 'BT /T3 10 Tf (a) Tj ET', resources: '/Font<</T3 114 0 R>>' }, [
      {
        number: 114,
        body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 115 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]/Resources<</Font<</F1 101 0 R>>>>>>',
      },
      { number: 115, body: streamBody('', '1000 0 d0 BT /F1 500 Tf (A) Tj ET') },
    ]);
    expect(events.map(event => eventText(event))).toStrictEqual(['0 paint text glyphs 65@5 0 0 5 0 0']);
    expect(paints(events).map(({ event }) => event.context.sources.map(source => source.kind).join('/'))).toStrictEqual(['page/type3-glyph']);
  });

  // 9.2.4: in vertical writing the text position is origin 1, at the position vector from origin 0.
  it('moves a vertical glyph origin 0 to the text position by the negative of its position vector', () => {
    const { events } = drawRun({ content: 'BT /V 10 Tf 100 200 Td <0020> Tj ET', resources: '/Font<</V 102 0 R>>' }, [
      { number: 102, body: '<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/Identity-V/DescendantFonts[103 0 R]>>' },
      {
        number: 103,
        body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 1000/W[32[500]]/DW2[880 -1000]>>',
      },
    ]);
    // The default position vector is (w0 / 2, 0.88): (0.25, 0.88) in text space, (2.5, 8.8) at size 10.
    expect(events.map(event => eventText(event))).toStrictEqual(['0 paint text glyphs 32@10 0 0 10 97.5 191.2']);
  });

  it('keeps origin 0 at the text position in horizontal writing, with a font that gives vertical metrics', () => {
    const { events } = drawRun({ content: 'BT /H 10 Tf 100 200 Td <0020> Tj ET', resources: '/Font<</H 102 0 R>>' }, [
      { number: 102, body: '<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/Identity-H/DescendantFonts[103 0 R]>>' },
      {
        number: 103,
        body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 1000/W[32[500]]/DW2[880 -1000]>>',
      },
    ]);
    expect(events.map(event => eventText(event))).toStrictEqual(['0 paint text glyphs 32@10 0 0 10 100 200']);
  });
});

describe('images and shadings', () => {
  it('draws image XObjects, image masks, inline images and shadings with their dictionaries', () => {
    const { events } = drawRun(
      {
        content: 'q 20 0 0 10 200 200 cm /Im Do 1 0 0 rg /Mask Do Q BI /W 2 /H 1 /CS /G /BPC 8 ID ab EI /Sh sh',
        resources: '/XObject<</Im 113 0 R/Mask 120 0 R>>/Shading<</Sh 117 0 R>>',
      },
      [
        RICH_OBJECTS[4] ?? SIMPLE_FONT,
        RICH_OBJECTS[8] ?? SIMPLE_FONT,
        { number: 120, body: streamBody('/Type/XObject/Subtype/Image/Width 8/Height 1/ImageMask true', 'a') },
      ],
    );
    expect(events.map(event => eventText(event))).toStrictEqual([
      '0 paint image image 113',
      '1 paint image-mask image 120',
      '2 paint inline-image inline Width=2 Height=1 ColorSpace=G BitsPerComponent=8 2 bytes',
      '3 paint shading shading 117',
    ]);
    expect(paints(events).map(({ event }) => matrixText(event.state.ctm))).toStrictEqual([
      '20 0 0 10 200 200',
      '20 0 0 10 200 200',
      '1 0 0 1 0 0',
      '1 0 0 1 0 0',
    ]);
    expect(paints(events)[1]?.event.colorSpaces[0]?.components).toStrictEqual([1, 0, 0]);
  });

  // 8.9.7, Table 93: only the keys the table abbreviates are given under their full names; any other key keeps its own bytes, even one that is not a name a writer may make (7.3.5 and Annex C, Table C.1: at most 127 bytes).
  // A key of 128 bytes, and a key holding byte 0x80, which pdfName refuses.
  const KEYS = [
    ['a'.repeat(128), 'a'.repeat(128)],
    ['K#80ey', 'K\u0080ey'],
  ] as const;

  it.each(KEYS)('gives an inline image key the table does not abbreviate under its own bytes: %s', (written, key) => {
    const { events } = drawRun({ content: `BI /W 1 /H 1 /CS /RGB /BPC 8 /${written} 2 ID abc EI` });
    expect(events.map(event => eventText(event))).toStrictEqual([
      `0 paint inline-image inline Width=1 Height=1 ColorSpace=RGB BitsPerComponent=8 ${key}=2 3 bytes`,
    ]);
  });

  it.each(KEYS)('draws an inline image with a key the table does not abbreviate: %s', written => {
    const document = loadDocument(textPdfBytes({ pages: [{ content: `BI /W 1 /H 1 /CS /RGB /BPC 8 /${written} 2 ID abc EI`, mediaBox: '0 0 1 1' }] }));
    const result = renderPage(document, 0, { size: { kind: 'resolution', pixelsPerInch: 72 } });
    expect([[...result.rgba], result.warnings]).toStrictEqual([[0x61, 0x62, 0x63, 255], []]);
  });
});

describe('optional content', () => {
  // 8.11.3.1: hidden content "shall not be drawn", while the state it changes is changed.
  it('marks hidden paints and still applies a clip made in hidden content', () => {
    const document = textPdf({
      pages: [{ content: '/OC /Off BDC 0 0 5 5 re W n 0 0 2 2 re f EMC 0 0 1 1 re f', resources: '/Properties<</Off 11 0 R>>' }],
      objects: [{ number: 11, body: '<</Type/OCG/Name(Off)>>' }],
      catalog: '/OCProperties<</OCGs[11 0 R]/D<</OFF[11 0 R]>>>>',
    });
    const seen: Array<DrawEvent> = [];
    inOperation(() =>
      interpretPage(document, 0, {
        optionalContent: new OptionalContent(document),
        draw: event => {
          seen.push(event);
        },
      }),
    );
    expect(
      seen.map(event =>
        event.kind === 'paint'
          ? `${eventText(event)} hidden ${String(event.event.hidden)} clips ${String(clipChain(event.event.state.drawClip).length)}`
          : eventText(event),
      ),
    ).toStrictEqual([
      '0 clip nonzero 0 0 m 5 0 l 5 5 l 0 5 l h @ 1 0 0 1 0 0',
      '1 paint fill nonzero 0 0 m 2 0 l 2 2 l 0 2 l h @ 1 0 0 1 0 0 hidden true clips 1',
      '2 paint fill nonzero 0 0 m 1 0 l 1 1 l 0 1 l h @ 1 0 0 1 0 0 hidden false clips 1',
    ]);
  });
});

describe('annotations', () => {
  // 12.5.3, Table 165: 0 shows on screen only, 36 prints but NoView keeps it off screen, 6 is Hidden.
  const ANNOTATED: TestPage = { content: '', entries: '/Annots[120 0 R 121 0 R 122 0 R]' };
  const ANNOTATIONS: ReadonlyArray<TestObject> = [0, 36, 6].flatMap((flags, index) => [
    { number: 120 + index, body: `<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/F ${String(flags)}/AP<</N ${String(130 + index)} 0 R>>>>` },
    form(130 + index, '/BBox[0 0 10 10]', `0 0 ${String(index + 1)} 1 re f`),
  ]);
  const drawnAnnotations = (annotations: NonNullable<InterpretOptions['annotations']>): Array<number> =>
    paints(drawRun(ANNOTATED, ANNOTATIONS, { annotations }).events).map(({ event }) => {
      const [source] = event.context.sources;
      return source?.kind === 'annotation' ? source.index : -1;
    });

  it('draws in view mode the annotations neither Hidden nor NoView, unlike printable mode', () => {
    expect([drawnAnnotations('view'), drawnAnnotations('printable'), drawnAnnotations('all')]).toStrictEqual([[0], [1], [0, 1, 2]]);
  });

  it('reports in view mode flags that are not an integer, which a renderer reads as flags', () => {
    const details: Array<string> = [];
    drawRun(
      { content: '', entries: '/Annots[120 0 R]' },
      [{ number: 120, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/F 4.0/AP<</N 130 0 R>>>>' }, form(130, '/BBox[0 0 10 10]', '0 0 1 1 re f')],
      {
        annotations: 'view',
        ambiguous: detail => {
          details.push(detail);
        },
      },
    );
    expect(details).toStrictEqual(['annotation 0: its flags are not an integer']);
  });

  it('draws the same annotations in view mode without a draw handler', () => {
    const document = textPdf({ pages: [ANNOTATED], objects: ANNOTATIONS });
    const drawn: Array<number> = [];
    inOperation(() =>
      interpretPage(document, 0, {
        annotations: 'view',
        paint: event => {
          const [source] = event.context.sources;
          drawn.push(source?.kind === 'annotation' ? source.index : -1);
        },
      }),
    );
    expect(drawn).toStrictEqual([0]);
  });
});

// A page whose one string of `glyphs` glyphs adds them to the clip.
const clipString = (glyphs: number): TestPage => ({ content: `BT /F1 1 Tf 7 Tr (${'A'.repeat(glyphs)}) Tj ET`, resources: '/Font<</F1 101 0 R>>' });

// The processed bytes a page that shows three glyphs in a render mode charges, with or without a draw handler.
const charged = (mode: number, draw: boolean): number => {
  const document = textPdf({
    pages: [{ content: `BT /F1 10 Tf ${String(mode)} Tr (AAA) Tj ET`, resources: '/Font<</F1 101 0 R>>' }],
    objects: [SIMPLE_FONT],
  });
  return withOperation([], { maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => {
    interpretPage(document, 0, draw ? { draw: () => undefined } : {});
    return currentMeter().used;
  });
};

describe('limits and charges', () => {
  it('numbers the events of the other handlers as it does without a draw handler', () => {
    const document = textPdf({
      pages: [{ content: '0 0 1 1 re f BT /F1 10 Tf (A) Tj ET 0 0 1 1 re f', resources: '/Font<</F1 101 0 R>>' }],
      objects: [SIMPLE_FONT],
    });
    const sequences = (options: InterpretOptions): Array<number> => {
      const seen: Array<number> = [];
      inOperation(() =>
        interpretPage(document, 0, {
          ...options,
          text: event => {
            seen.push(event.sequence);
          },
        }),
      );
      return seen;
    };
    expect([sequences({}), sequences({ draw: () => undefined })]).toStrictEqual([[0], [0]]);
  });

  it('refuses forms once-per-state with a draw handler, whose events a skipped draw would lose', () => {
    expect(() => drawRun({ content: '' }, [], { forms: 'once-per-state' })).toThrow(InvalidArgumentError);
    expect(() => drawRun({ content: '' }, [], { forms: 'once-per-state' })).toThrow(/draw handler/u);
  });

  it('keeps maxPathPoints points of a path and throws ResourceLimitError path-points at one more, only for a draw handler', () => {
    const page = { content: '0 0 m 1 0 l 1 1 l 0 1 l 0 0 l f' };
    expect(drawRun(page, [], { maxPathPoints: 5 }).events).toHaveLength(1);
    expect(() => drawRun(page, [], { maxPathPoints: 4 })).toThrow(ResourceLimitError);
    expect(() => drawRun(page, [], { maxPathPoints: 4 })).toThrow(expect.objectContaining({ reason: 'path-points' }));
    const document = textPdf({ pages: [page] });
    expect(inOperation(() => interpretPage(document, 0, { maxPathPoints: 4 })).complete).toBe(true);
    expect(() => drawRun(page, [], { maxPathPoints: -1 })).toThrow(InvalidArgumentError);
    expect(() => drawRun(page, [], { maxPathPoints: 4.5 })).toThrow(InvalidArgumentError);
  });

  // The glyphs a page adds to clips, across text objects and in glyph procedures.
  it('keeps maxClipGlyphs glyphs in clips over a page and throws ResourceLimitError clip-glyphs at one more, only for a draw handler', () => {
    const page = { content: 'BT /F1 10 Tf 7 Tr (AA) Tj ET BT /F1 10 Tf 7 Tr (AAA) Tj ET', resources: '/Font<</F1 101 0 R>>' };
    expect(drawRun(page, [], { maxClipGlyphs: 5 }).events.filter(event => event.kind === 'clip')).toHaveLength(2);
    expect(() => drawRun(page, [], { maxClipGlyphs: 4 })).toThrow(ResourceLimitError);
    expect(() => drawRun(page, [], { maxClipGlyphs: 4 })).toThrow(expect.objectContaining({ reason: 'clip-glyphs' }));
    expect(inOperation(() => interpretPage(textPdf({ pages: [page], objects: [SIMPLE_FONT] }), 0, { maxClipGlyphs: 0 })).complete).toBe(true);
    expect(() => drawRun(page, [], { maxClipGlyphs: -1 })).toThrow(InvalidArgumentError);
    expect(() => drawRun(page, [], { maxClipGlyphs: 4.5 })).toThrow(InvalidArgumentError);
    expect(MAX_CLIP_GLYPHS).toBe(262_144);
  });

  it('counts the clip glyphs of every text object in a glyph procedure against maxClipGlyphs', () => {
    const procedure = `1000 0 d0 ${'BT /F1 10 Tf 7 Tr (AA) Tj ET '.repeat(5)}`;
    const objects: ReadonlyArray<TestObject> = [
      {
        number: 114,
        body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 115 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]/Resources<</Font<</F1 101 0 R>>>>>>',
      },
      { number: 115, body: streamBody('', procedure) },
    ];
    const page = { content: 'BT /T3 10 Tf (a) Tj ET', resources: '/Font<</T3 114 0 R>>' };
    // The page shows a and its procedure 10 glyphs, so 11 is the least maxGlyphs that lets the procedure run whole.
    expect(drawRun(page, objects, { maxClipGlyphs: 10, maxGlyphs: 11 }).events.filter(event => event.kind === 'clip')).toHaveLength(5);
    expect(() => drawRun(page, objects, { maxClipGlyphs: 9, maxGlyphs: 11 })).toThrow(expect.objectContaining({ reason: 'clip-glyphs' }));
  });

  // The count runs over the page and nested streams alike: a glyph procedure neither starts it afresh nor restores it when it ends.
  it('counts the clip glyphs of the page and of the glyph procedures it draws against one maxClipGlyphs', () => {
    const objects = type3Font('1000 0 d0 BT /F1 10 Tf 7 Tr (AAA) Tj ET');
    for (const content of ['BT /F1 10 Tf 7 Tr (AAA) Tj ET BT /T3 10 Tf (a) Tj ET', 'BT /T3 10 Tf (aa) Tj ET']) {
      const page = { content, resources: '/Font<</F1 101 0 R/T3 114 0 R>>' };
      expect(drawRun(page, objects, { maxClipGlyphs: 6 }).events.filter(event => event.kind === 'clip')).toHaveLength(2);
      expect(() => drawRun(page, objects, { maxClipGlyphs: 5 })).toThrow(expect.objectContaining({ reason: 'clip-glyphs' }));
    }
  });

  it('adds the glyphs of a text object a glyph procedure interrupts to the clip at the ET of that text object, not at an ET in the procedure', () => {
    const { events } = drawRun(
      { content: 'BT /F1 10 Tf 7 Tr (A) Tj /T3 10 Tf (a) Tj ET', resources: '/Font<</F1 101 0 R/T3 114 0 R>>' },
      type3Font('1000 0 d0 ET 0 0 1 1 re f'),
    );
    expect(events.map(event => eventText(event))).toStrictEqual([
      '0 paint fill nonzero 0 0 m 1 0 l 1 1 l 0 1 l h @ 0.01 0 0 0.01 6.67 0',
      '1 clip glyphs 65@10 0 0 10 0 0',
    ]);
  });

  it('keeps MAX_CLIP_GLYPHS glyphs of one string in a clip by default and throws ResourceLimitError clip-glyphs at one more', () => {
    const [clip] = drawRun(clipString(262_144)).events;
    expect(clip?.kind === 'clip' && clip.clip.kind === 'glyphs' && clip.clip.glyphs.length).toBe(262_144);
    expect(() => drawRun(clipString(262_145))).toThrow(expect.objectContaining({ reason: 'clip-glyphs' }));
  });

  it('charges 48 processed bytes for each glyph a draw handler is given in a clip, beside the clip node they make', () => {
    // Mode 7 adds the glyphs to the clip, and mode 3 shows them invisibly and adds none.
    expect([charged(7, true) - charged(3, true), charged(7, false) - charged(3, false)]).toStrictEqual([3 * 48 + 544, 0]);
    expect(CLIP_GLYPH_BYTES).toBe(48);
  });

  it('charges 16 processed bytes for each point, 48 for each clip glyph and 544 for each clip node a draw handler is given, and inspection sees what it saw', () => {
    // The page's paths and BBox rectangles keep 71 points: 5 and 2 in the first two paths, 4 in each of 4 rectangles on the page, 4 in each of 7 rectangles in forms, the cell and the glyph procedure, and 4 in each of 4 form BBox clips and the cell's; the text clip keeps 2 glyphs.
    // The clip keeps 9 nodes: 2 W n paths on the page and 1 in a form, the BBox of each of 4 forms and of the cell, and the text clip.
    expect(inspectRich({ draw: () => undefined })).toStrictEqual({ ...RICH_INSPECTION, charged: RICH_INSPECTION.charged + 71 * 16 + 2 * 48 + 9 * 544 });
  });
});
