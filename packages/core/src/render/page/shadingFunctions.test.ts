import type { ColorSpaceUse } from '../../content/graphicsState.ts';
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
import { currentMeter } from '../../operation/operation.ts';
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
// The outputs of a shading of one component at its 257 samples, 8 bytes each, which are counted with its build.
const OUTPUTS = 2056;
// 26,000 values, and the stream length that brings the count to `bytes` with `values` values, VALUES by default.
const VALUES = 26_000;
const lengthFor = (bytes: number, values = VALUES): number => bytes - counted(values, 0);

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

// A sampled function whose data, 1,395,352 zero bytes, is written in ASCIIHex with `spaces` spaces before its end of data and FlateDecode-compressed, so that the FlateDecode output holds 2 × 1,395,352 + `spaces` + 1 bytes and the ASCIIHexDecode output 1,395,352.
// Building it counts the stream's dictionary, 352, its 7 keys at 64 and a byte for each of their 52 bytes, and 160 for each value, each number in an array and each name in the Filter array, with a byte for each of their 25 bytes: 3,117; the output of each filter; and 3,072 for the function object built.
const HEX_DATA = 1_395_352;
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
  it('draws a shading whose functions and outputs count 4 MiB, and skips one whose functions count one byte more, with shading-function-bytes', () => {
    expect([render(sampled(VALUES, lengthFor(CAP - OUTPUTS))), render(sampled(VALUES, lengthFor(CAP - OUTPUTS) + 1))].map(outcome)).toStrictEqual([
      DRAWN_BLACK,
      REFUSED,
    ]);
  });

  it("counts the output of every filter in a stream's chain, not only the last, and refuses the shading once that and its outputs pass 4 MiB", () => {
    expect([chainedCount(2), chainedCount(3)]).toStrictEqual([CAP - OUTPUTS, CAP - OUTPUTS + 1]);
    expect([render(chained(2)), render(chained(3))].map(outcome)).toStrictEqual([DRAWN_BLACK, REFUSED]);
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

// What the kept colours of shadings are counted as holding after the shadings numbered `painted` are drawn in turn from a document of `objects` in `use`, each by its reference, or by its parsed dictionary where it is listed in `direct`; and an edit of object 999, which no shading reads, before each shading listed in `edits`; the shading colours kept under renderPage's keptStateScaleBytes `kept`, the colour resolver's at the default.
const keptBytes = (
  objects: ReadonlyArray<TestObject>,
  painted: ReadonlyArray<number>,
  {
    direct = [],
    edits = [],
    use = GRAY,
    kept,
  }: { direct?: ReadonlyArray<number>; edits?: ReadonlyArray<number>; use?: ColorSpaceUse; kept?: number | undefined } = {},
): number =>
  inOperation(() => {
    const document = loadDocument(textPdfBytes({ pages: [{ content: '' }], objects }));
    const internals = internalsOf(document);
    if (internals === undefined) {
      throw new Error('the document has no internals');
    }
    const paints = new PaintColours(new RenderColours(internals), internals, () => undefined, kept);
    for (const number of painted) {
      if (edits.includes(number)) {
        document.set(pdfReference(999, 0), { kind: 'integer', value: 1 });
      }
      const shading = direct.includes(number) ? internals.objects.deref(pdfReference(number, 0)) : pdfReference(number, 0);
      try {
        paints.shadingPaint(shading, use, undefined, undefined);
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
// One output at each of 257 samples and one function, and the sRGB of each sample: 768 + 8 × 258 + 3 × 257.
const ONE_OUTPUT = 3603;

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
const directKept = (values: number, characters: number, body?: string, kept?: number): number =>
  keptBytes(directShading(values, characters, body), [100], { direct: [100], kept });

// Two shadings of one exponential function each, and shading 110 of `sampled` with `values` values, VALUES by default, whose build counts `bytes`.
const roomFor = (bytes: number, values = VALUES): Array<TestObject> => [
  ...exponential(120),
  ...exponential(130),
  ...sampled(values, lengthFor(bytes, values), 110),
];

describe('what the kept colours of shadings are counted as holding', () => {
  it('counts the outputs and the functions of each shading, and a failed one at 256 bytes', () => {
    expect([
      keptBytes(exponential(100), [100]),
      // Three outputs of one function at each of 257 samples: 768 + 8 × (771 + 1) + 3 × 257; three functions of one output each: 768 + 8 × (771 + 3) + 3 × 257.
      keptBytes([rgb('<</FunctionType 2/Domain[0 1]/C0[0 0 0]/C1[1 1 1]/N 1>>')], [120], { use: RGB }),
      keptBytes([rgb('[<</FunctionType 2/Domain[0 1]/N 1>> <</FunctionType 2/Domain[0 1]/N 1>> <</FunctionType 2/Domain[0 1]/N 1>>]')], [120], { use: RGB }),
      keptBytes(CYCLIC, [130]),
      keptBytes([...exponential(100), ...CYCLIC], [100, 130]),
    ]).toStrictEqual([ONE_OUTPUT, 7715, 7731, 256, ONE_OUTPUT + 256]);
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

  it('drops the kept colours a build and its outputs need room for, least recently used first, before they pass 4 MiB', () => {
    // Two shadings kept, and a third whose build and outputs count 4 MiB less what they count, or one byte more, which drops the first painted.
    const room = CAP - 2 * ONE_OUTPUT - OUTPUTS;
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
  // Each function's reading charges one byte, and one for each of its 6 values, each time it is built, each build evaluates it at 257 samples, 288 bytes each, and converting them charges 32 bytes each, where a paint of a kept shading charges one evaluation. S64 drops the least recently used shading: S01, since painting S00 again made it the most recently used. Painting S01 again then builds it again, and painting S00 does not.
  it('drops the least recently painted of 65 shadings, not the first built', () => {
    expect(ending('S01') - ending('S00')).toBe(1 + 6 + 256 * 288 + 257 * 32);
  });

  it('charges a failed evaluation at the first paint whose evaluation fails, and at each paint after it', () => {
    // A calculator program that pushes 100 values onto the stack its input is on, one more than it holds. Its first paint charges the parsing of the larger file, 2,014; the 9 values of its function object; the reading of its stream of 202 bytes; the costing of its function object, one byte; one evaluation, 192, 3 for each byte of the program and 16 for each input and output, 830; and the failed evaluation, 512.
    const stack: Array<TestObject> = [
      { number: 100, body: '<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 4 0]/Function 101 0 R>>' },
      { number: 101, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', `{${' 1'.repeat(100)}}`) },
    ];
    const first = spent(stack) - spent(NONE);
    const second = spent(stack, `${PAINT} /S1 sh`) - spent(NONE, `${PAINT} /S1 sh`);
    expect([first, second - first]).toStrictEqual([2014 + 9 + 202 + 1 + 830 + 512, 512]);
  });
});

// The reason of the ResourceLimitError that drawing shading 100 of `objects` throws with the shading colours kept under renderPage's keptStateScaleBytes `kept`, the colour resolver's at the default, or `none` when it draws, and the processed bytes the drawing charged.
const refusalAt = (objects: ReadonlyArray<TestObject>, kept: number): { readonly reason: string; readonly bytes: number } =>
  inOperation(() => {
    const internals = internalsOf(loadDocument(textPdfBytes({ pages: [{ content: '' }], objects })));
    if (internals === undefined) {
      throw new Error('the document has no internals');
    }
    const paints = new PaintColours(new RenderColours(internals), internals, () => undefined, kept);
    const before = currentMeter().used;
    try {
      paints.shadingPaint(pdfReference(100, 0), GRAY, undefined, undefined);
    } catch (error: unknown) {
      if (error instanceof ResourceLimitError) {
        return { reason: error.reason, bytes: currentMeter().used - before };
      }
      throw error;
    }
    return { reason: 'none', bytes: currentMeter().used - before };
  });

// `count` shadings of one exponential function each, objects 100, 102 and on, and their numbers.
const shadings = (count: number): Array<TestObject> => Array.from({ length: count }, (_, index) => exponential(100 + 2 * index)).flat();
const numbers = (count: number): Array<number> => Array.from({ length: count }, (_, index) => 100 + 2 * index);

describe('the bounds keptStateScaleBytes scales', () => {
  // At keptStateScaleBytes 4,194,304, 2^25 / 8, a build may count 524,288 bytes (4 MiB / 8), and the kept colours count 524,288 bytes in at most 8 shadings (64 / 8).
  const kept = 4_194_304;
  const bound = 524_288;

  it('builds the functions of a shading that count the scaled bound with its outputs, and refuses one that counts a byte more with shading-function-bytes', () => {
    // A sampled function with no Pad values counts 6,161 bytes besides its data, so its data takes the rest of the bound beside its outputs.
    expect(counted(0, lengthFor(bound - OUTPUTS, 0)) + OUTPUTS).toBe(524_288);
    expect([
      refusalAt(sampled(0, lengthFor(bound - OUTPUTS, 0)), kept).reason,
      refusalAt(sampled(0, lengthFor(bound - OUTPUTS, 0) + 1), kept).reason,
    ]).toStrictEqual(['none', 'shading-function-bytes']);
  });

  it('decodes a function stream no further than what a build at the scaled bound has left', () => {
    // RunLengthDecode streams of one length that decode to 1 MiB and 2 MiB: each decode stops past the 524,288 bytes the build has left, so both are refused for the same charge.
    const one = refusalAt(decoded(runs(8192, 32_769)), kept);
    const two = refusalAt(decoded(runs(16_384, 32_769)), kept);
    expect([one.reason, two.reason, two.bytes - one.bytes]).toStrictEqual(['shading-function-bytes', 'shading-function-bytes', 0]);
  });

  it('keeps the scaled count of shadings, dropping the oldest to keep one more', () => {
    // Each entry counts ONE_OUTPUT, 3,603 bytes, far below the scaled bound on bytes, so the count binds: 9 shadings keep 8.
    expect([keptBytes(shadings(8), numbers(8), { kept }), keptBytes(shadings(9), numbers(9), { kept })]).toStrictEqual([8 * 3603, 8 * 3603]);
  });

  it('drops the kept colours a build needs room for once the kept colours, the build and its outputs would pass the scaled bound', () => {
    // Two shadings kept, 7,206 bytes, and a third whose build and outputs count the bound less those, or one byte more, which drops the first painted.
    const room = bound - 2 * ONE_OUTPUT - OUTPUTS;
    expect([keptBytes(roomFor(room, 0), [120, 130, 110], { kept }), keptBytes(roomFor(room + 1, 0), [120, 130, 110], { kept })]).toStrictEqual([
      3 * 3603,
      2 * 3603,
    ]);
  });

  it('keeps no shading whose entry alone counts more than the scaled bound', () => {
    // A shading whose P array holds one number counts 2,639 bytes for its dictionary, 3,603 for its outputs and their sRGB and a byte for each character of its string.
    const characters = bound - ONE_OUTPUT - directCount(1, 0);
    expect([directKept(1, characters, undefined, kept), directKept(1, characters + 1, undefined, kept)]).toStrictEqual([524_288, 0]);
  });
});
