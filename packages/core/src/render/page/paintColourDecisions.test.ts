import type { ColorSpaceUse } from '../../content/interpreter.ts';
import type { LoadedDocument } from '../../document/loadDocument.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { RenderedPage } from '../renderPage.ts';
import type { DecodedStream } from './paintColour.ts';

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { internalsOf } from '../../document/documentInternals.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { ParseError } from '../../error/parseError.ts';
import { UnsupportedFeatureError } from '../../error/unsupportedFeatureError.ts';
import { pdfName, pdfReference } from '../../object/pdfObject.ts';
import { inOperation } from '../../testing/inOperation.ts';
import { latin1Text, streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { loadMisplaced } from '../../testing/unreadableContent.ts';
import { RenderColours } from '../colour/renderColour.ts';
import { renderPage } from '../renderPage.ts';

import { meteredFunctionStream, PaintColours } from './paintColour.ts';

const GRAY = { space: pdfName('DeviceGray'), resourceName: undefined, components: [], pattern: undefined } as const satisfies ColorSpaceUse;

const keptBytes = (objects: ReadonlyArray<TestObject>, painted: ReadonlyArray<number>): number =>
  inOperation(() => {
    const internals = internalsOf(loadDocument(textPdfBytes({ pages: [{ content: '' }], objects })));
    if (internals === undefined) {
      throw new Error('the document has no internals');
    }
    const paints = new PaintColours(new RenderColours(internals), internals, () => undefined);
    for (const number of painted) {
      try {
        paints.shadingPaint(pdfReference(number, 0), GRAY, undefined, undefined);
      } catch {
        // kept as failed
      }
    }
    return paints.keptBytes;
  });

// An axial shading, object 100, whose Function entry is `entry`.
const axial = (entry: string): TestObject => ({ number: 100, body: `<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 1 0]/Function ${entry}>>` });

// A 4 by 3 pixel page at 72 pixels per inch, on which sh paints the clip 1 1 2 1: the pixels 5 and 6.
const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;
const CAP = 4_194_304;

// A document of `objects` whose page paints shading 100.
const pdf = (objects: ReadonlyArray<TestObject>): Uint8Array =>
  textPdfBytes({ pages: [{ content: '1 1 2 1 re W n /S1 sh', resources: '/Shading<</S1 100 0 R>>', entries: '/CropBox[0 0 4 3]' }], objects });

// Each pixel of the page that is not white, as its index and its RGBA, and the kind and reason of each warning other than the shading's own.
const outcome = (objects: ReadonlyArray<TestObject>) => {
  const page = renderPage(loadDocument(pdf(objects)), 0, { size: PPI_72 });
  return {
    drawn: Array.from({ length: page.width * page.height }, (_, pixel) => [pixel, ...page.rgba.subarray(pixel * 4, pixel * 4 + 4)]).filter(
      ([, red, green, blue]) => red !== 255 || green !== 255 || blue !== 255,
    ),
    warnings: page.warnings.filter(({ kind }) => kind !== 'shading-approximated').map(({ kind, reason }) => ({ kind, reason })),
  };
};
const DRAWN_BLACK = {
  drawn: [
    [5, 0, 0, 0, 255],
    [6, 0, 0, 0, 255],
  ],
  warnings: [],
};
const REFUSED = { drawn: [], warnings: [{ kind: 'paint-not-drawn', reason: 'shading-function-bytes' }] };

// A sampled function, object 101, whose stream Filter is an empty array, so that its data is a view of the buffer that holds the whole file, with a string of `pad` bytes as object 102, which only makes the file longer.
const viewed = (pad: number): Array<TestObject> => [
  { number: 100, body: '<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 4 0]/Function 101 0 R>>' },
  { number: 101, body: streamBody('/FunctionType 0/Domain[0 1]/Range[0 1]/Size[2]/BitsPerSample 8/Filter[]', '\u0000\u0000') },
  { number: 102, body: `(${'x'.repeat(pad)})` },
];
// Building it counts the stream's dictionary, 2,772 (352, its 7 keys at 64 and a byte for each of their 52 bytes, and 160 for each of its 12 values, each number in an array and the Filter array included), and 3,072 for the function object built, beside the length of the file; its outputs at 257 samples, 8 bytes each, count 2,056 with it.
const BEYOND_FILE = 2772 + 3072 + 2056;

describe("the bytes a shading's sampled function is counted as holding", () => {
  it('counts a stream whose Filter leaves its data a view of the whole file at the length of the file, drawing the shading at 4 MiB with its outputs and skipping it one byte more', () => {
    // A file of this size writes its offsets in as many digits as the one that counts 4 MiB does, so the padding that brings the count to 4 MiB is the difference from this one.
    const near = CAP - 10_000;
    const pad = near + CAP - BEYOND_FILE - pdf(viewed(near)).length;
    expect([pdf(viewed(pad)).length + BEYOND_FILE, pdf(viewed(pad + 1)).length + BEYOND_FILE]).toStrictEqual([CAP, CAP + 1]);
    expect([outcome(viewed(pad)), outcome(viewed(pad + 1))]).toStrictEqual([DRAWN_BLACK, REFUSED]);
  });
});

describe('the bytes a failed function is counted as holding', () => {
  // A shading whose Function is not a function the renderer reads, and one whose calculator program pushes 101 values, one more than a calculator stack holds.
  const unsupported = (shading: number): Array<TestObject> => [
    { ...axial(`${String(shading + 1)} 0 R`), number: shading },
    { number: shading + 1, body: '<</FunctionType 9>>' },
  ];
  const overflowing: Array<TestObject> = [
    axial('101 0 R'),
    { number: 101, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', `{ ${'1 '.repeat(101)} }`) },
  ];

  it('keeps a function that cannot be built as its error, counted at 256 bytes', () => {
    expect([keptBytes(unsupported(100), [100]), keptBytes([...unsupported(100), ...unsupported(102)], [100, 102])]).toStrictEqual([256, 512]);
  });

  it('keeps a function whose evaluation fails as its error, counted at 256 bytes in place of the function it replaces', () => {
    expect(keptBytes(overflowing, [100])).toBe(256);
  });
});

// Data that does not inflate: its first two bytes are no zlib header (RFC 1950, 2.2).
const NOT_DEFLATE = 'not deflate data at all';

// A 10 by 10 page whose content paints shading 10, with `objects` beside it, loaded under headerValidation on-read with the cross-reference entries of `misplaced` one byte past their objects.
const shadingPage = (objects: ReadonlyArray<TestObject>, misplaced: ReadonlyArray<number> = []) =>
  loadMisplaced(
    [
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Resources<</Shading<</Sh0 10 0 R>>>>/Contents 5 0 R>>' },
          { number: 5, body: streamBody('', '/Sh0 sh') },
          ...objects,
        ],
        trailer: '/Root 1 0 R',
      },
    ],
    misplaced,
  );

// Shading 10 is axial in DeviceRGB, its Function the sampled function 9 whose stream has the further entries `entries` and the data `data`.
const sampledShading = (entries: string, data: string): Array<TestObject> => [
  { number: 10, body: '<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 10 0]/Function 9 0 R>>' },
  { number: 9, body: streamBody(`/FunctionType 0/Domain[0 1]/Range[0 1 0 1 0 1]/Size[2]/BitsPerSample 8${entries}`, data) },
];
// Shading 10 is a free-form triangle mesh in DeviceGray (ISO 32000-1:2008, 8.7.4.5.5) whose stream has the further entries `entries` and the data `data`.
const meshShading = (entries: string, data: string): Array<TestObject> => [
  {
    number: 10,
    body: streamBody(`/ShadingType 4/ColorSpace/DeviceGray/BitsPerCoordinate 8/BitsPerComponent 8/BitsPerFlag 8/Decode[0 10 0 10 0 1]${entries}`, data),
  },
];
// Object 11, a DecodeParms dictionary that a stream names by reference.
const DECODE_PARMS: TestObject = { number: 11, body: '<</Predictor 1>>' };

const warningsOf = (document: LoadedDocument): RenderedPage['warnings'] =>
  renderPage(document, 0, { size: { kind: 'resolution', pixelsPerInch: 72 } }).warnings;

describe('the reason a shading whose stream cannot be decoded is not drawn with', () => {
  // ISO 32000-1:2008, 7.3.8.2 and Table 5: a stream's Filter and DecodeParms say how its data is decoded, and 7.4 defines the filters; the warning carries the reason of the error decoding fails with.
  it.each([
    [
      'a function stream that does not inflate',
      sampledShading('/Filter/FlateDecode', NOT_DEFLATE),
      [],
      'a function stream cannot be decoded: invalid zlib header',
      'stream-data',
    ],
    [
      'a function stream whose DecodeParms is not at its cross-reference offset',
      [...sampledShading('/Filter/FlateDecode/DecodeParms 11 0 R', NOT_DEFLATE), DECODE_PARMS],
      [11],
      'a function stream cannot be decoded: object 11 is not at its cross-reference offset',
      'xref-entry-offset',
    ],
    [
      'a function stream through JBIG2Decode, which is not decoded',
      sampledShading('/Filter/JBIG2Decode', 'xxxxxx'),
      [],
      'a function stream cannot be decoded: the JBIG2Decode filter is not supported for decoding',
      'stream-filter',
    ],
    // ISO 32000-1:2008, 8.7.4.5.5: a mesh shading's vertices are the data of its stream.
    [
      "a mesh shading's stream that does not inflate",
      meshShading('/Filter/FlateDecode', NOT_DEFLATE),
      [],
      "a mesh shading's stream cannot be decoded: invalid zlib header",
      'stream-data',
    ],
    [
      "a mesh shading's stream whose DecodeParms is not at its cross-reference offset",
      [...meshShading('/Filter/FlateDecode/DecodeParms 11 0 R', NOT_DEFLATE), DECODE_PARMS],
      [11],
      "a mesh shading's stream cannot be decoded: object 11 is not at its cross-reference offset",
      'xref-entry-offset',
    ],
  ] as const)('warns of %s with the reason of its decoding error', (_name, objects, misplaced, cause, reason) => {
    expect(warningsOf(shadingPage(objects, misplaced))).toStrictEqual([{ kind: 'paint-not-drawn', detail: `paint 0 is not drawn: ${cause}`, reason }]);
  });

  it.each([
    // ISO 32000-1:2008, 7.4.2: z is no hexadecimal digit, and the first is the fifth byte of the data.
    [
      'ASCIIHexDecode',
      'abcdzz',
      ParseError,
      {
        offset: 4,
        reason: 'stream-data',
        message: 'a function stream cannot be decoded: ASCIIHexDecode data holds a character that is not a hexadecimal digit',
      },
    ],
    [
      'JBIG2Decode',
      'xxxxxx',
      UnsupportedFeatureError,
      { reason: 'stream-filter', message: 'a function stream cannot be decoded: the JBIG2Decode filter is not supported for decoding' },
    ],
  ] as const)(
    'throws, for a function stream through %s that cannot be decoded, an error of the class decoding threw, with its reason and offset',
    (filter, data, errorClass, fields) => {
      const internals = internalsOf(shadingPage(sampledShading(`/Filter/${filter}`, data)));
      if (internals === undefined) {
        throw new Error('the document has no internals');
      }
      const decode = (): DecodedStream =>
        inOperation(() => {
          const stream = internals.objects.deref(pdfReference(9, 0));
          if (stream?.kind !== 'stream') {
            throw new Error('object 9 is not a stream');
          }
          return meteredFunctionStream(internals, stream, CAP, CAP);
        });
      expect(decode).toThrow(errorClass);
      expect(decode).toThrow(expect.objectContaining(fields));
    },
  );

  describe('properties', () => {
    // The filters of 7.4, two this library does not decode, and a name that is no filter.
    const FILTERS = ['FlateDecode', 'LZWDecode', 'ASCIIHexDecode', 'ASCII85Decode', 'RunLengthDecode', 'DCTDecode', 'JBIG2Decode', 'JPXDecode', 'Foo'] as const;
    const PREFIXES = { function: 'a function stream cannot be decoded: ', mesh: "a mesh shading's stream cannot be decoded: " } as const;

    it('warns of a shading whose stream cannot be decoded with the reason and message decodeStream throws for that stream', () => {
      fc.assert(
        fc.property(
          fc.constantFrom('function', 'mesh'),
          fc.constantFrom(...FILTERS),
          fc.uint8Array({ maxLength: 24 }),
          fc.boolean(),
          (target, filter, data, misplaced) => {
            const entries = `/Filter/${filter}${misplaced ? '/DecodeParms 11 0 R' : ''}`;
            const shading = target === 'function' ? sampledShading(entries, latin1Text(data)) : meshShading(entries, latin1Text(data));
            const document = shadingPage([...shading, DECODE_PARMS], misplaced ? [11] : []);
            let thrown: unknown;
            try {
              document.decodeStream(pdfReference(target === 'function' ? 9 : 10, 0));
            } catch (error: unknown) {
              thrown = error;
            }
            fc.pre(thrown instanceof ParseError || thrown instanceof UnsupportedFeatureError);
            const { message, reason } = thrown;
            const detail = `paint 0 is not drawn: ${PREFIXES[target]}${message}`;
            expect(warningsOf(document)).toStrictEqual([
              reason === undefined ? { kind: 'paint-not-drawn', detail } : { kind: 'paint-not-drawn', detail, reason },
            ]);
          },
        ),
      );
    });
  });
});
