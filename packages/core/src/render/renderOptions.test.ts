import type { RenderedPage, RenderPageOptions } from './renderPage.ts';

import { describe, expect, it } from 'vitest';

import { loadDocument } from '../document/loadDocument.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { gammaCurveTag, iccProfileBytes, xyzTag } from '../testing/iccProfileBytes.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { defaultCmykProfile } from './colour/defaultCmykProfile.ts';
import { renderPage } from './renderPage.ts';

const document = loadDocument(textPdfBytes({ pages: [{ content: '1 0 0 rg 0 0 2 2 re f', entries: '/CropBox[0 0 4 3]' }] }));
const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;
const W = [255, 255, 255, 255];
const R = [255, 0, 0, 255];
const T = [0, 0, 0, 0];
const MAX = Number.MAX_SAFE_INTEGER;

// The red square covers the bottom left 2 by 2 pixels of the 4 by 3 page: its rows from the top are the ground, then red red ground ground twice.
const redSquareOn = (ground: ReadonlyArray<number>): Array<number> => [
  ...ground,
  ...ground,
  ...ground,
  ...ground,
  ...R,
  ...R,
  ...ground,
  ...ground,
  ...R,
  ...R,
  ...ground,
  ...ground,
];
const RED_SQUARE = redSquareOn(W);

// A caller without type checking can pass any value, so the tests do.
const drawAt = (target: unknown, index: unknown, options: unknown): RenderedPage => {
  // @ts-expect-error -- a caller without type checking can pass any value.
  return renderPage(target, index, options);
};

const draw = (options: unknown, target: unknown = document): RenderedPage => drawAt(target, 0, options);

const renders =
  (options: unknown, target: unknown = document): (() => void) =>
  () => {
    draw(options, target);
  };

// What the call throws for each value: the error when it is an InvalidArgumentError, else what happened instead.
const refusals = (values: ReadonlyArray<unknown>, call: (value: unknown) => RenderedPage): Array<InvalidArgumentError | string> =>
  values.map((value): InvalidArgumentError | string => {
    try {
      call(value);
      return 'returned';
    } catch (error: unknown) {
      return error instanceof InvalidArgumentError ? error : `threw ${String(error)}`;
    }
  });

// `count` InvalidArgumentErrors of `reason` that name `argument`, as refusals gives them.
const refusedWith = (count: number, reason: string, argument: string | undefined): Array<unknown> => {
  const expected: unknown = expect.objectContaining({ reason, argument });
  return Array.from({ length: count }, () => expected);
};

const option = (key: string) => (value: unknown) => draw({ size: PPI_72, [key]: value });

const pixelsOf = (options: unknown): Array<number> => {
  // @ts-expect-error -- a caller without type checking can pass any value.
  return [...renderPage(document, 0, options).rgba];
};

const pixels = (options: RenderPageOptions): Array<number> => [...renderPage(document, 0, { size: PPI_72, ...options }).rgba];

// The page drawn at 72 pixels per inch under `keptStateScaleBytes`.
const keptAt = (keptStateScaleBytes: number): RenderedPage => renderPage(document, 0, { size: PPI_72, keptStateScaleBytes });

// Paper with one pixel of another colour, at a column and a row counted from the top left.
const withSquare = (column: number, row: number, colour: ReadonlyArray<number>): Array<number> => {
  const expected = Array.from({ length: 48 }, () => 255);
  expected.splice((row * 4 + column) * 4, 4, ...colour);
  return expected;
};

describe('renderPage options', () => {
  it.each([
    { name: 'null', value: null },
    { name: 'a function', value: () => undefined },
    { name: 'an object without cmap', value: {} },
    { name: 'an object whose cmap is not a function', value: { cmap: 'Adobe-Japan1' } },
  ])('refuses a cmapProvider that is $name, naming it', ({ value }) => {
    const render = (): void => {
      // @ts-expect-error -- a caller without type checking can pass any value.
      renderPage(document, 0, { size: PPI_72, cmapProvider: value });
    };
    expect(render).toThrow(InvalidArgumentError);
    expect(render).toThrow(expect.objectContaining({ reason: 'render-options', argument: 'options.cmapProvider' }));
  });

  it('accepts a cmapProvider with a cmap function', () => {
    const page = renderPage(document, 0, { size: PPI_72, cmapProvider: { cmap: () => undefined } });
    expect([page.width, page.height, page.warnings]).toStrictEqual([4, 3, []]);
  });
});

describe('renderPage option domains', () => {
  it('refuses a size that is not an object, with a name for the size itself', () => {
    const sizes = ['fit', null, 72, true, {}, { pixelsPerInch: 72 }, { width: 4, height: 3 }];
    expect(refusals(sizes, value => draw({ size: value }))).toStrictEqual(refusedWith(sizes.length, 'render-options', 'options.size'));
  });

  it('refuses a size of an unknown kind, naming its kind', () => {
    const sizes = [
      { kind: 'zoom', pixelsPerInch: 72 },
      { kind: 'Fit', width: 4, height: 3 },
      { kind: 'RESOLUTION', pixelsPerInch: 72 },
      { kind: null },
      { kind: 1 },
    ];
    expect(refusals(sizes, option('size'))).toStrictEqual(refusedWith(sizes.length, 'render-options', 'options.size.kind'));
  });

  it('refuses a resolution whose pixelsPerInch is not a positive finite number', () => {
    const sizes = [undefined, 0, -0, -72, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '72', null, [72]].map(pixelsPerInch => ({
      kind: 'resolution',
      pixelsPerInch,
    }));
    expect(refusals(sizes, option('size'))).toStrictEqual(refusedWith(sizes.length, 'render-options', 'options.size.pixelsPerInch'));
  });

  it('accepts a fractional pixelsPerInch and the smallest positive one, which gives a one pixel page', () => {
    // 4 by 3 points at 36 pixels per inch are 2 by 1.5 pixels, which round half up to 2 by 2.
    const half = renderPage(document, 0, { size: { kind: 'resolution', pixelsPerInch: 36 } });
    expect([half.width, half.height]).toStrictEqual([2, 2]);
    const tiny = renderPage(document, 0, { size: { kind: 'resolution', pixelsPerInch: Number.MIN_VALUE } });
    expect([tiny.width, tiny.height, tiny.rgba.length]).toStrictEqual([1, 1, 4]);
  });

  it.each(['width', 'height'] as const)('refuses a fit %s that is not a positive safe integer, naming it', dimension => {
    const other = dimension === 'width' ? { height: 3 } : { width: 4 };
    const sizes = [undefined, 0, -0, -1, 0.5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, Number.MAX_VALUE, '4', null].map(value => ({
      kind: 'fit',
      ...other,
      [dimension]: value,
    }));
    expect(refusals(sizes, option('size'))).toStrictEqual(refusedWith(sizes.length, 'render-options', `options.size.${dimension}`));
  });

  it('accepts a fit of one pixel and of the largest safe integer', () => {
    // The page is 4 by 3 points; a fit of 1 by 1 scales by min(1 / 4, 1 / 3) = 0.25, so 1 by 0.75 rounds half up to 1 by 1.
    const one = renderPage(document, 0, { size: { kind: 'fit', width: 1, height: 1 } });
    expect([one.width, one.height]).toStrictEqual([1, 1]);
    // A width of 2^53 - 1 does not bind: the scale is min((2^53 - 1) / 4, 3 / 3) = 1.
    const wide = renderPage(document, 0, { size: { kind: 'fit', width: MAX, height: 3 } });
    expect([wide.width, wide.height, [...wide.rgba]]).toStrictEqual([4, 3, RED_SQUARE]);
  });

  it.each([
    { name: 'optionalContent', cases: ['Default', 'all', 'honour', 'Print', 'printed', '', 1, null, false] },
    { name: 'annotations', cases: ['View', 'print', 'every', '', 1, null, true] },
    { name: 'outputIntent', cases: ['Honour', 'honor', 'default', '', 1, null, true] },
    { name: 'background', cases: ['white', 'Paper', 'opaque', '', 1, null, false] },
    { name: 'predictorRows', cases: ['Any', 'all', 'none', 'within', '', 1, null, true] },
  ])('refuses a $name outside its set, naming it', ({ name, cases }) => {
    expect(refusals(cases, option(name))).toStrictEqual(refusedWith(cases.length, 'render-options', `options.${name}`));
  });

  it('refuses a box that is not a page boundary, naming it', () => {
    const boxes = ['cropbox', 'Trim', 'ArtBox ', '', 5, null, true, ['CropBox']];
    expect(refusals(boxes, option('box'))).toStrictEqual(refusedWith(boxes.length, 'page-box-name', 'options.box'));
  });

  it('refuses a fontProvider that is not a function, naming it', () => {
    const providers = [null, 'Helvetica', {}, Uint8Array.of(1), 1, true];
    expect(refusals(providers, option('fontProvider'))).toStrictEqual(refusedWith(providers.length, 'render-options', 'options.fontProvider'));
  });

  it.each(['maxPixels', 'maxRenderBytes', 'maxHeldBytes', 'maxProcessedBytes', 'maxOperations', 'maxContentBytes', 'maxGlyphs', 'keptStateScaleBytes'])(
    'refuses a %s that is not a non-negative safe integer, naming it',
    name => {
      const values = [-1, -MAX, 0.5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 2 ** 53, Number.MAX_VALUE, '10', [10], true, 10n];
      expect(refusals(values, option(name))).toStrictEqual(refusedWith(values.length, 'invalid-limit', `options.${name}`));
    },
  );

  it('refuses a maxCoefficientBytes that is not a positive safe integer, 0 among them, naming it', () => {
    const values = [0, -0, -1, -MAX, 0.5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 2 ** 53, Number.MAX_VALUE, '10', [10], true];
    expect(refusals(values, option('maxCoefficientBytes'))).toStrictEqual(refusedWith(values.length, 'invalid-limit', 'options.maxCoefficientBytes'));
    expect([pixels({ maxCoefficientBytes: 1 }), pixels({ maxCoefficientBytes: MAX })]).toStrictEqual([RED_SQUARE, RED_SQUARE]);
  });

  it.each([
    'maxPixels',
    'maxRenderBytes',
    'maxHeldBytes',
    'maxProcessedBytes',
    'maxFontBytes',
    'maxOperations',
    'maxContentBytes',
    'maxGlyphs',
    'maxCoefficientBytes',
    'keptStateScaleBytes',
  ])('refuses a %s of null, which is not an absent limit, naming it', name => {
    expect(refusals([null], option(name))).toStrictEqual(refusedWith(1, 'invalid-limit', `options.${name}`));
  });

  it('draws a device colour at a keptStateScaleBytes of 0, which keeps nothing, and of the largest safe integer', () => {
    expect([keptAt(0), keptAt(MAX)].map(page => [[...page.rgba], page.warnings])).toStrictEqual([
      [RED_SQUARE, []],
      [RED_SQUARE, []],
    ]);
  });

  it('refuses options that are not an object, an array among them, naming them', () => {
    const given = [null, 5, 'size', true, () => undefined, Symbol('options'), [], [PPI_72]];
    expect(refusals(given, value => draw(value))).toStrictEqual(refusedWith(given.length, 'render-options', 'options'));
  });

  it('refuses options that are not an object before the document is read', () => {
    expect(refusals([[], null], value => draw(value, {}))).toStrictEqual(refusedWith(2, 'render-options', 'options'));
  });

  it('refuses a document this library did not load, naming it', () => {
    const lookalikes = [{}, null, undefined, 'document', Object.create(document), { ...document }];
    expect(refusals(lookalikes, value => drawAt(value, 0, { size: PPI_72 }))).toStrictEqual(refusedWith(lookalikes.length, 'document-handle', 'document'));
  });

  it('renders the last page and refuses an index past it, naming pageIndex', () => {
    const pages = ['0 1 0 rg 0 0 1 1 re f', '0 0 1 rg 1 1 1 1 re f', '1 0 1 rg 2 2 1 1 re f'].map(content => ({ content, entries: '/CropBox[0 0 4 3]' }));
    const three = loadDocument(textPdfBytes({ pages }));
    // Each page paints one unit square of the 4 by 3 page, at a different place; y runs upward, so the square at y of 0 is in the buffer's last row.
    const rows = (index: number): Array<number> => [...renderPage(three, index, { size: PPI_72 }).rgba];
    expect(rows(0)).toStrictEqual(withSquare(0, 2, [0, 255, 0, 255]));
    expect(rows(1)).toStrictEqual(withSquare(1, 1, [0, 0, 255, 255]));
    expect(rows(2)).toStrictEqual(withSquare(2, 0, [255, 0, 255, 255]));
    const indices = [-1, 3, 4, 0.5, 2.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_VALUE, '0', '2', null, undefined, [0], true];
    expect(refusals(indices, value => drawAt(three, value, { size: PPI_72 }))).toStrictEqual(refusedWith(indices.length, 'page-index', 'pageIndex'));
  });
});

describe('renderPage options that are accepted', () => {
  it('draws the same page whether an option is absent, undefined or given its default', () => {
    expect(pixels({})).toStrictEqual(RED_SQUARE);
    const given: Array<unknown> = [
      { box: undefined, optionalContent: undefined, annotations: undefined, outputIntent: undefined, background: undefined },
      { box: 'CropBox', optionalContent: 'default', annotations: 'view', outputIntent: 'honour', background: 'paper' },
      { optionalContent: 'ignore', annotations: 'printable', outputIntent: 'ignore' },
      { optionalContent: 'print' },
      { annotations: 'none' },
      { predictorRows: undefined },
      { predictorRows: 'within-image-row' },
      { predictorRows: 'any' },
    ];
    expect(given.map(options => pixelsOf({ size: PPI_72, ...Object(options) }))).toStrictEqual(given.map(() => RED_SQUARE));
  });

  it('draws on transparent black where the background is transparent', () => {
    expect(pixels({ background: 'transparent' })).toStrictEqual(redSquareOn(T));
  });

  it.each([
    { box: 'CropBox', size: [4, 3] },
    { box: 'BleedBox', size: [8, 6] },
    { box: 'TrimBox', size: [5, 2] },
    { box: 'ArtBox', size: [7, 4] },
    { box: 'MediaBox', size: [600, 800] },
  ] as const)('draws the $box when asked, as its own size', ({ box, size }) => {
    const boxes = loadDocument(textPdfBytes({ pages: [{ content: '', entries: '/CropBox[0 0 4 3]/BleedBox[0 0 8 6]/TrimBox[0 0 5 2]/ArtBox[0 0 7 4]' }] }));
    const page = renderPage(boxes, 0, { size: PPI_72, box });
    expect([page.width, page.height, page.rgba.length]).toStrictEqual([size[0], size[1], size[0] * size[1] * 4]);
  });
});

describe('renderPage limit options', () => {
  it('draws exactly as many pixels as maxPixels and refuses one pixel more, so 0 refuses every page', () => {
    expect(pixels({ maxPixels: 12 })).toStrictEqual(RED_SQUARE);
    for (const maxPixels of [11, 0]) {
      const render = renders({ size: PPI_72, maxPixels });
      expect(render).toThrow(ResourceLimitError);
      expect(render).toThrow(expect.objectContaining({ reason: 'max-render-pixels' }));
    }
    expect(pixels({ maxPixels: MAX })).toStrictEqual(RED_SQUARE);
  });

  it('skips a paint that needs working bytes when maxRenderBytes is 0, and draws it at the largest safe integer', () => {
    const page = renderPage(document, 0, { size: PPI_72, maxRenderBytes: 0 });
    expect([page.width, page.height, [...page.rgba]]).toStrictEqual([4, 3, Array.from({ length: 48 }, () => 255)]);
    expect(page.warnings.map(warning => [warning.kind, warning.reason])).toStrictEqual([['paint-not-drawn', 'max-render-bytes']]);
    expect(pixels({ maxRenderBytes: MAX })).toStrictEqual(RED_SQUARE);
  });

  it('refuses a call that processes any byte when maxProcessedBytes is 0, and draws it at the largest safe integer', () => {
    const render = renders({ size: PPI_72, maxProcessedBytes: 0 });
    expect(render).toThrow(ResourceLimitError);
    expect(render).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
    expect(pixels({ maxProcessedBytes: MAX })).toStrictEqual(RED_SQUARE);
  });
});

describe('renderPage defaultCmykProfile', () => {
  const builtIn = defaultCmykProfile().bytes;
  // The font is not embedded, so drawing its text calls the font provider, once for the font.
  const text = loadDocument(
    textPdfBytes({
      pages: [{ content: 'BT /F1 10 Tf 0 Tr 2 4 Td (AB) Tj ET', resources: '/Font<</F1 100 0 R>>', entries: '/CropBox[0 0 16 14]' }],
      objects: [{ number: 100, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' }],
    }),
  );
  const calls: Array<unknown> = [];
  const fontProvider = (font: unknown): undefined => {
    calls.push(font);
    return undefined;
  };
  const rgb = iccProfileBytes({
    profileClass: 'mntr',
    colorSpace: 'RGB ',
    pcs: 'XYZ ',
    tags: [
      ['rXYZ', xyzTag([0.436, 0.2225, 0.0139])],
      ['gXYZ', xyzTag([0.3851, 0.7169, 0.0971])],
      ['bXYZ', xyzTag([0.1431, 0.0606, 0.7141])],
      ['rTRC', gammaCurveTag(2.2)],
      ['gTRC', gammaCurveTag(2.2)],
      ['bTRC', gammaCurveTag(2.2)],
    ],
  });
  const grey = iccProfileBytes({ profileClass: 'mntr', colorSpace: 'GRAY', pcs: 'XYZ ', tags: [['kTRC', gammaCurveTag(1.8)]] });
  const noTables = iccProfileBytes({ profileClass: 'prtr', colorSpace: 'CMYK', pcs: 'Lab ', tags: [] });

  it('accepts a CMYK profile, converting DeviceCMYK through it', () => {
    // CMYK 0.3 0.6 0.1 0.05 through the built-in profile, relative colorimetric with black point compensation, is sRGB 171 116 159 under LittleCMS 2.16.
    const cmyk = loadDocument(textPdfBytes({ pages: [{ content: '0.3 0.6 0.1 0.05 k 0 0 2 2 re f', entries: '/CropBox[0 0 2 2]' }] }));
    const page = renderPage(cmyk, 0, { size: PPI_72, defaultCmykProfile: builtIn });
    const converted = [171, 116, 159, 255];
    expect([...page.rgba]).toStrictEqual([...converted, ...converted, ...converted, ...converted]);
  });

  it('draws a page of unembedded text and calls the font provider once when the profile is valid', () => {
    calls.length = 0;
    renderPage(text, 0, { size: PPI_72, defaultCmykProfile: builtIn, fontProvider });
    expect(calls).toHaveLength(1);
  });

  it.each([
    { name: 'a string', value: 'profile.icc' },
    { name: 'null', value: null },
    { name: 'an array of numbers', value: [...builtIn.subarray(0, 132)] },
    { name: 'an ArrayBuffer', value: builtIn.buffer.slice(0) },
    { name: 'a Uint8ClampedArray', value: Uint8ClampedArray.from(builtIn) },
    { name: 'a DataView', value: new DataView(builtIn.buffer.slice(0)) },
    { name: 'an object with a length', value: { length: builtIn.length } },
  ])('refuses a defaultCmykProfile that is $name, naming it, before anything is drawn', ({ value }) => {
    calls.length = 0;
    const render = renders({ size: PPI_72, fontProvider, defaultCmykProfile: value }, text);
    expect(render).toThrow(InvalidArgumentError);
    expect(render).toThrow(expect.objectContaining({ reason: 'render-options', argument: 'options.defaultCmykProfile' }));
    expect(calls).toStrictEqual([]);
  });

  it.each([
    { name: 'no bytes', bytes: new Uint8Array() },
    { name: 'zeros the length of a profile', bytes: new Uint8Array(builtIn.length) },
    { name: 'text', bytes: new TextEncoder().encode('not an ICC profile, only some text'.repeat(8)) },
    { name: 'a profile cut inside its header', bytes: builtIn.slice(0, 131) },
    { name: 'a profile cut inside its tag data', bytes: builtIn.slice(0, builtIn.length - 1) },
    { name: 'a CMYK profile with no conversion tables', bytes: noTables },
  ])('refuses a defaultCmykProfile of $name, naming it, before anything is drawn', ({ bytes }) => {
    calls.length = 0;
    const render = renders({ size: PPI_72, fontProvider, defaultCmykProfile: bytes }, text);
    expect(render).toThrow(InvalidArgumentError);
    expect(render).toThrow(expect.objectContaining({ reason: 'render-options', argument: 'options.defaultCmykProfile' }));
    expect(calls).toStrictEqual([]);
  });

  it.each([
    { name: 'an RGB', bytes: rgb },
    { name: 'a grey', bytes: grey },
  ])('refuses $name profile as not CMYK, naming the option, before anything is drawn', ({ bytes }) => {
    calls.length = 0;
    const render = renders({ size: PPI_72, fontProvider, defaultCmykProfile: bytes }, text);
    expect(render).toThrow(InvalidArgumentError);
    expect(render).toThrow(expect.objectContaining({ reason: 'render-options', argument: 'options.defaultCmykProfile' }));
    expect(calls).toStrictEqual([]);
  });

  it('checks the profile before the page buffer, so a page past maxPixels is refused for the profile', () => {
    // Without the bad profile the same call is a resource limit error, which shows the buffer check would have thrown.
    calls.length = 0;
    const limited = { size: PPI_72, maxPixels: 0, fontProvider } as const;
    const past = renders(limited, text);
    expect(past).toThrow(ResourceLimitError);
    expect(past).toThrow(expect.objectContaining({ reason: 'max-render-pixels' }));
    const both = renders({ ...limited, defaultCmykProfile: rgb }, text);
    expect(both).toThrow(InvalidArgumentError);
    expect(both).toThrow(expect.objectContaining({ reason: 'render-options', argument: 'options.defaultCmykProfile' }));
    expect(calls).toStrictEqual([]);
  });

  it('passes on a profile past the size limit as a resource limit error, and refuses one at the limit as invalid', () => {
    const limit = 24 * 1024 * 1024;
    const atLimit = renders({ size: PPI_72, defaultCmykProfile: new Uint8Array(limit) });
    expect(atLimit).toThrow(InvalidArgumentError);
    expect(atLimit).toThrow(expect.objectContaining({ reason: 'render-options', argument: 'options.defaultCmykProfile' }));
    const past = renders({ size: PPI_72, defaultCmykProfile: new Uint8Array(limit + 1) });
    expect(past).toThrow(ResourceLimitError);
    expect(past).toThrow(expect.objectContaining({ reason: 'max-icc-profile-bytes' }));
  });
});
