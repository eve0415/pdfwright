import type { ColorSpaceUse } from '../../content/interpreter.ts';
import type { LoadOptions } from '../../document/loadDocument.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { RenderedPage } from '../renderPage.ts';

import { describe, expect, it } from 'vitest';

import { createBudget } from '../../document/budget.ts';
import { internalsOf } from '../../document/documentInternals.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { deflateZlib } from '../../flate/deflate.ts';
import { pdfName, pdfReference } from '../../object/pdfObject.ts';
import { inOperation } from '../../testing/inOperation.ts';
import { latin1Text, streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { RenderColours } from '../colour/renderColour.ts';
import { renderPage } from '../renderPage.ts';

import { PaintColours } from './paintColour.ts';

// A 4 by 3 pixel page at 72 pixels per inch, on which sh paints the clip 1 1 2 1: the pixels 5 and 6.
const SMALL = '/CropBox[0 0 4 3]';
const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;
const CAP = 4_194_304;
const GRAY = { space: pdfName('DeviceGray'), resourceName: undefined, components: [], pattern: undefined } as const satisfies ColorSpaceUse;
const RGB = { space: pdfName('DeviceRGB'), resourceName: undefined, components: [], pattern: undefined } as const satisfies ColorSpaceUse;
const PAINT = '1 1 2 1 re W n /S1 sh';
const NONE: ReadonlyArray<TestObject> = [{ number: 100, body: '<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 4 0]>>' }];

const pdf = (objects: ReadonlyArray<TestObject>, content = PAINT, resources = '/Shading<</S1 100 0 R>>'): Uint8Array =>
  textPdfBytes({ pages: [{ content, resources, entries: SMALL }], objects });

const render = (objects: ReadonlyArray<TestObject>, options: LoadOptions = {}): RenderedPage =>
  renderPage(loadDocument(pdf(objects), options), 0, { size: PPI_72 });

// Each pixel of a page that is not white, as its index and its RGBA, and the kind and reason of each warning other than the shading's own.
interface Outcome {
  readonly drawn: ReadonlyArray<ReadonlyArray<number>>;
  readonly warnings: ReadonlyArray<{ readonly kind: string; readonly reason: string | undefined }>;
}
const outcome = (page: RenderedPage): Outcome => ({
  drawn: Array.from({ length: page.width * page.height }, (_, pixel) => [pixel, ...page.rgba.subarray(pixel * 4, pixel * 4 + 4)]).filter(
    ([, red, green, blue]) => red !== 255 || green !== 255 || blue !== 255,
  ),
  warnings: page.warnings.filter(({ kind }) => kind !== 'shading-approximated').map(({ kind, reason }) => ({ kind, reason })),
});
const DRAWN_BLACK: Outcome = {
  drawn: [
    [5, 0, 0, 0, 255],
    [6, 0, 0, 0, 255],
  ],
  warnings: [],
};
const REFUSED: Outcome = { drawn: [], warnings: [{ kind: 'paint-not-drawn', reason: 'shading-function-bytes' }] };

// The processed bytes renderPage charges for a page of `objects` and `content`.
const spent = (objects: ReadonlyArray<TestObject>, content?: string, resources?: string): number => {
  const document = loadDocument(pdf(objects, content, resources));
  const budget = createBudget([document]);
  budget.run(() => renderPage(document, 0, { size: PPI_72 }));
  return budget.processedBytes.spent;
};

// The processed bytes each paint of a shading charges after the first.
const perPaint = (objects: ReadonlyArray<TestObject>): number => (spent(objects, `${PAINT} /S1 sh /S1 sh`) - spent(objects)) / 2;

// Shading `shading` in DeviceGray, whose Function is the array 104 of one sampled function, 101: a stream of `length` zero bytes, with an array of `values` numbers in its dictionary.
// Building it counts the array read through a reference, 160 for it and 160 for its entry; the stream's dictionary, 352, its 7 keys at 64 and a byte for each of their 49 bytes, and 160 for each value, the Pad array and each number in an array included: 2,769 + 160 × values; the stream's data, unfiltered, at its own length; and 3,072 for the function object built.
const sampled = (values: number, length: number, shading = 100): Array<TestObject> => [
  { number: shading, body: '<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 4 0]/Function 104 0 R>>' },
  { number: 104, body: '[101 0 R]' },
  { number: 101, body: streamBody(`/FunctionType 0/Domain[0 1]/Range[0 1]/Size[2]/BitsPerSample 8/Pad[${'0 '.repeat(values)}]`, '\u0000'.repeat(length)) },
];
const counted = (values: number, length: number): number => 320 + 2769 + 160 * values + length + 3072;
// 26,000 values, and the stream length that brings the count to `bytes`.
const VALUES = 26_000;
const lengthFor = (bytes: number): number => bytes - counted(VALUES, 0);

// A sampled function whose two bytes of data the Filter entry `filter` decodes, beside a string of 4 MiB that makes the file longer than the bound.
const filed = (filter: string): Array<TestObject> => [
  { number: 100, body: '<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 4 0]/Function 101 0 R>>' },
  { number: 101, body: streamBody(`/FunctionType 0/Domain[0 1]/Range[0 1]/Size[2]/BitsPerSample 8${filter}`, '\u0000\u0000') },
  { number: 102, body: `(${'x'.repeat(CAP)})` },
];

// RunLengthDecode data of `count` runs of 128 zero bytes, its end of data and filler to `total` bytes: a length byte of 129 repeats the next byte 128 times, and 128 ends the data (ISO 32000-1:2008, 7.4.5).
const runs = (count: number, total: number): string => `${'\u0081\u0000'.repeat(count)}\u0080`.padEnd(total, 'x');
const decoded = (data: string): Array<TestObject> => [
  { number: 100, body: '<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 4 0]/Function 101 0 R>>' },
  { number: 101, body: streamBody('/FunctionType 0/Domain[0 1]/Range[0 1]/Size[2]/BitsPerSample 8/Filter/RunLengthDecode', data) },
];

// A sampled function whose data, 1,396,000 zero bytes, is written in ASCIIHex with `spaces` spaces before its end of data and FlateDecode-compressed, so that the FlateDecode output holds 2 × 1,396,000 + `spaces` + 1 bytes and the ASCIIHexDecode output 1,396,000.
// Building it counts the stream's dictionary, 352, its 7 keys at 64 and a byte for each of their 52 bytes, and 160 for each value, each number in an array and each name in the Filter array, with a byte for each of their 25 bytes: 3,117; the output of each filter; and 3,072 for the function object built.
const HEX_DATA = 1_396_000;
const chained = (spaces: number): Array<TestObject> => [
  { number: 100, body: '<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 4 0]/Function 101 0 R>>' },
  {
    number: 101,
    body: streamBody(
      '/FunctionType 0/Domain[0 1]/Range[0 1]/Size[2]/BitsPerSample 8/Filter[/FlateDecode/ASCIIHexDecode]',
      latin1Text(deflateZlib(new TextEncoder().encode(`${'00'.repeat(HEX_DATA)}${' '.repeat(spaces)}>`))),
    ),
  },
];
const chainedCount = (spaces: number): number => 3117 + 2 * HEX_DATA + spaces + 1 + HEX_DATA + 3072;

describe('the bytes building the functions of one shading may count', () => {
  it('draws a shading whose functions count 4 MiB as they are built, and skips one that counts one byte more, with shading-function-bytes', () => {
    expect([render(sampled(VALUES, lengthFor(CAP))), render(sampled(VALUES, lengthFor(CAP) + 1))].map(outcome)).toStrictEqual([DRAWN_BLACK, REFUSED]);
  });

  it("counts the output of every filter in a stream's chain, not only the last, and refuses the build as soon as that passes 4 MiB", () => {
    expect([chainedCount(114), chainedCount(115)]).toStrictEqual([CAP, CAP + 1]);
    expect([render(chained(114)), render(chained(115))].map(outcome)).toStrictEqual([DRAWN_BLACK, REFUSED]);
  });

  it('counts a stream whose Filter leaves its data a view of the whole file at the length of the file', () => {
    // An empty Filter array decodes to the stream's own bytes, a view of the buffer that holds the whole file; the same stream unfiltered counts its own length.
    expect([outcome(render(filed(''))), outcome(render(filed('/Filter[]')))]).toStrictEqual([DRAWN_BLACK, REFUSED]);
  });

  it('decodes a stream no further than what the build has left', () => {
    // Streams of one length that decode to 5 MiB and 8 MiB, under the document's limit of 16 MiB: each decode stops past the 4 MiB the build has left, so both charge the same.
    const five = decoded(runs(40_960, 131_073));
    const eight = decoded(runs(65_536, 131_073));
    expect([outcome(render(five)), outcome(render(eight)), spent(eight) - spent(five)]).toStrictEqual([REFUSED, REFUSED, 0]);
  });

  it("ends the call at the document's decode limit where it is less than what the build has left", () => {
    expect(() => render(decoded(runs(16, 64)), { maxDecodedBytes: 1000 })).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
    expect(() => render(decoded(runs(16, 64)), { maxDecodedBytes: 1000 })).toThrow(ResourceLimitError);
    expect(outcome(render(decoded(runs(7, 64)), { maxDecodedBytes: 1000 }))).toStrictEqual(DRAWN_BLACK);
  });

  it('keeps a shading refused so as failed, so that each paint after the first charges a failed evaluation and builds nothing', () => {
    expect(perPaint(sampled(VALUES, lengthFor(CAP) + 1)) - perPaint(NONE)).toBe(512);
  });
});

// What the kept colours of shadings are counted as holding after the shadings numbered `painted` are drawn flat in turn from a document of `objects` in `use`, each by its reference, or by its parsed dictionary where it is listed in `direct`; and an edit of object 999, which no shading reads, before each shading listed in `edits`.
const keptBytes = (
  objects: ReadonlyArray<TestObject>,
  painted: ReadonlyArray<number>,
  { direct = [], edits = [], use = GRAY }: { direct?: ReadonlyArray<number>; edits?: ReadonlyArray<number>; use?: ColorSpaceUse } = {},
): number =>
  inOperation(() => {
    const document = loadDocument(textPdfBytes({ pages: [{ content: '' }], objects }));
    const internals = internalsOf(document);
    if (internals === undefined) {
      throw new Error('the document has no internals');
    }
    const paints = new PaintColours(new RenderColours(internals), internals, () => undefined);
    for (const number of painted) {
      if (edits.includes(number)) {
        document.set(pdfReference(999, 0), { kind: 'integer', value: 1 });
      }
      const shading = direct.includes(number) ? internals.objects.deref(pdfReference(number, 0)) : pdfReference(number, 0);
      try {
        paints.shadingColour(shading, use, undefined, false);
      } catch {
        // A shading that fails is kept as failed.
      }
    }
    return paints.keptBytes;
  });

// Shading `number` in DeviceGray whose Function is the exponential function `number + 1`, with `entries` in its dictionary.
const exponential = (number: number, entries = ''): Array<TestObject> => [
  { number, body: `<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 1 0]/Function ${String(number + 1)} 0 R${entries}>>` },
  { number: number + 1, body: '<</FunctionType 2/Domain[0 1]/N 1>>' },
];
// One output and one function: 256 + 8 × 2.
const ONE_OUTPUT = 272;

// Shading 120 in DeviceRGB whose Function entry is `functionEntry`.
const rgb = (functionEntry: string): TestObject => ({ number: 120, body: `<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 1 0]/Function ${functionEntry}>>` });

// Shading 130, whose Function names itself.
const CYCLIC: ReadonlyArray<TestObject> = [
  { number: 130, body: '<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 1 0]/Function 131 0 R>>' },
  { number: 131, body: '<</FunctionType 3/Domain[0 1]/Functions[131 0 R]/Bounds[]/Encode[0 1]>>' },
];

// Shading 100 with `values` numbers in an array and a string of `characters` bytes in its dictionary, and its function, 101, given as `body` or else an exponential function.
// The shading's dictionary counts 352, its 6 keys at 64 and a byte for each of their 37 bytes, 160 for each value and each number in an array, 10 for the bytes of DeviceGray, and 256 for the string S and a byte for each of its bytes: 2,479 + 160 × values + characters.
const directShading = (values: number, characters: number, body?: string): Array<TestObject> =>
  exponential(100, `/P[${'0 '.repeat(values)}]/S(${'x'.repeat(characters)})`).map(object =>
    object.number === 101 && body !== undefined ? { number: 101, body } : object,
  );
const directCount = (values: number, characters: number): number => 2479 + 160 * values + characters;
const directKept = (values: number, characters: number, body?: string): number => keptBytes(directShading(values, characters, body), [100], { direct: [100] });

// Two shadings of one exponential function each, and shading 110 of `sampled` whose build counts `bytes`.
const roomFor = (bytes: number): Array<TestObject> => [...exponential(120), ...exponential(130), ...sampled(VALUES, lengthFor(bytes), 110)];

describe('what the kept colours of shadings are counted as holding', () => {
  it('counts the outputs and the functions of each shading, and a failed one at 256 bytes', () => {
    expect([
      keptBytes(exponential(100), [100]),
      // Three outputs of one function: 256 + 8 × 4; three functions of one output each: 256 + 8 × 6.
      keptBytes([rgb('<</FunctionType 2/Domain[0 1]/C0[0 0 0]/C1[1 1 1]/N 1>>')], [120], { use: RGB }),
      keptBytes([rgb('[<</FunctionType 2/Domain[0 1]/N 1>> <</FunctionType 2/Domain[0 1]/N 1>> <</FunctionType 2/Domain[0 1]/N 1>>]')], [120], { use: RGB }),
      keptBytes(CYCLIC, [130]),
      keptBytes([...exponential(100), ...CYCLIC], [100, 130]),
    ]).toStrictEqual([ONE_OUTPUT, 288, 304, 256, ONE_OUTPUT + 256]);
  });

  it('counts a shading that is not an indirect object with its dictionary, and keeps none that alone counts more than 4 MiB', () => {
    const characters = CAP - ONE_OUTPUT - directCount(VALUES, 0);
    expect([directKept(1, 5), directKept(VALUES, characters), directKept(VALUES, characters + 1)]).toStrictEqual([ONE_OUTPUT + directCount(1, 5), CAP, 0]);
  });

  it('counts a failed shading that is not an indirect object with its dictionary', () => {
    // The function replaced by one that names itself, which fails to build, and by a calculator program that pushes one value more than a stack holds, which fails to evaluate.
    expect([
      directKept(1, 5, '<</FunctionType 3/Domain[0 1]/Functions[101 0 R]/Bounds[]/Encode[0 1]>>'),
      directKept(1, 5, streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', `{${' 1'.repeat(100)}}`)),
    ]).toStrictEqual([256 + directCount(1, 5), 256 + directCount(1, 5)]);
  });

  it('drops the kept colours a build needs room for, least recently used first, before the build passes 4 MiB', () => {
    // Two shadings kept, and a third whose build counts 4 MiB less what they count, or one byte more, which drops the first painted.
    const room = CAP - 2 * ONE_OUTPUT;
    expect([keptBytes(roomFor(room), [120, 130, 110]), keptBytes(roomFor(room + 1), [120, 130, 110])]).toStrictEqual([3 * ONE_OUTPUT, 2 * ONE_OUTPUT]);
  });

  it('drops every kept colour when the document is edited', () => {
    const objects = [...exponential(100), ...exponential(110), { number: 999, body: '0' }];
    expect([keptBytes(objects, [100, 110]), keptBytes(objects, [100, 110], { edits: [110] })]).toStrictEqual([2 * ONE_OUTPUT, ONE_OUTPUT]);
  });
});

// 65 shadings, S00 to S64, each of one exponential function.
const NAMES = Array.from({ length: 65 }, (_, index) => `S${String(index).padStart(2, '0')}`);
const MANY = NAMES.flatMap((_, index) => exponential(100 + 2 * index));
const MANY_RESOURCES = `/Shading<<${NAMES.map((name, index) => `/${name} ${String(100 + 2 * index)} 0 R`).join('')}>>`;
// S00 to S63 painted, then S00 again, S64 and `last`.
const ending = (last: string): number =>
  spent(
    MANY,
    `1 1 2 1 re W n ${NAMES.slice(0, 64)
      .map(name => `/${name} sh`)
      .join(' ')} /S00 sh /S64 sh /${last} sh`,
    MANY_RESOURCES,
  );

describe('what painting a kept shading again charges', () => {
  // Each function's reading charges one byte each time it is built. S64 drops the least recently used shading: S01, since painting S00 again made it the most recently used. Painting S01 again then builds it again, and painting S00 does not.
  it('drops the least recently painted of 65 shadings, not the first built', () => {
    expect(ending('S01') - ending('S00')).toBe(1);
  });

  it('charges a failed evaluation at the first paint whose evaluation fails, and at each paint after it', () => {
    // A calculator program that pushes 100 values onto the stack its input is on, one more than it holds. Its first paint charges the parsing of the larger file, 2,014; the reading of its stream of 202 bytes; the costing of its function object, one byte; one evaluation, 192, 3 for each byte of the program and 16 for each input and output, 830; and the failed evaluation, 512.
    const stack: Array<TestObject> = [
      { number: 100, body: '<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 4 0]/Function 101 0 R>>' },
      { number: 101, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', `{${' 1'.repeat(100)}}`) },
    ];
    const first = spent(stack) - spent(NONE);
    const second = spent(stack, `${PAINT} /S1 sh`) - spent(NONE, `${PAINT} /S1 sh`);
    expect([first, second - first]).toStrictEqual([2014 + 202 + 1 + 830 + 512, 512]);
  });
});
