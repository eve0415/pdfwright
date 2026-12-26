import type { ClipGroup, IllustratorDocument, Item, PathItem, Subpath } from '../model/illustratorDocument.ts';
import type { ShapedPdfInput } from '../testing/illustratorShapedPdf.ts';
import type { IllustratorPdfContents, ReadIllustratorPdfOptions } from './readIllustratorPdf.ts';
import type { PdfReference } from '@pdfwright/core';

import {
  InvalidArgumentError,
  ParseError,
  PdfDictionaryEntries,
  ResourceLimitError,
  UnsupportedFeatureError,
  ValidationError,
  createDocument,
  loadDocument,
  mm,
  pdfDate,
  pdfDateString,
  pdfArray,
  pdfDictionary,
  pdfInteger,
  pdfName,
  pt,
  rect,
} from '@pdfwright/core';
import { deflateZlib } from '@pdfwright/core/codec';
import { assert, describe, expect, it } from 'vitest';

import { writeNative } from '../native/writeNative.ts';
import { decodeZstandard } from '../testing/decodeZstandard.ts';
import { illustratorShapedPdf, privateDataBlocks, privateDataTextHeader, splitBlocks, zlibWrapped, zstandardWrapped } from '../testing/illustratorShapedPdf.ts';
import { numberDeviation } from '../testing/modelNumbers.ts';
import { artboardEntry, savedNative, savedPath, withArtboards } from '../testing/nativeBuilder.ts';
import { normalizeModel } from '../testing/normalizeModel.ts';
import { rawZstandardFrame } from '../testing/rawZstandardFrame.ts';
import { writeIllustratorPdf } from '../writeIllustratorPdf.ts';

import { readIllustratorPdf } from './readIllustratorPdf.ts';

const date = pdfDate({ year: 2026, month: 9, day: 28, hour: 12, minute: 34, second: 56, offset: { sign: '+', hours: 9, minutes: 0 } });
const outline: Subpath = {
  start: [mm(5), mm(5)],
  segments: [
    { kind: 'line', to: [mm(35), mm(5)] },
    { kind: 'line', to: [mm(35), mm(25)] },
    { kind: 'line', to: [mm(5), mm(25)] },
  ],
};
const hole: Subpath = {
  start: [mm(15), mm(10)],
  segments: [
    { kind: 'quadratic', control: [mm(20), mm(20)], to: [mm(25), mm(10)], anchor: 'smooth' },
    { kind: 'line', to: [mm(15), mm(10)] },
  ],
};
const die: PathItem = {
  kind: 'path',
  geometry: { subpaths: [outline] },
  stroke: { paint: { kind: 'spot', spot: { name: 'Cut', alternate: { space: 'cmyk', components: [0, 1, 0, 0] } } }, width: 0 },
};
const model: IllustratorDocument = {
  artboards: [{ width: mm(100), height: mm(70), name: 'Sheet' }],
  bleed: mm(3),
  layers: [
    { name: 'Hidden', visible: false, locked: true, items: [die] },
    {
      name: 'Artwork',
      opacity: 0.5,
      items: [
        { kind: 'path', geometry: { subpaths: [outline, hole], fillRule: 'evenodd' }, fill: { paint: { kind: 'process', cmyk: [0, 0.5, 1, 0] } } },
        {
          kind: 'clipGroup',
          clip: { subpaths: [outline, hole] },
          items: [
            {
              kind: 'raster',
              width: 2,
              height: 1,
              bounds: { x: mm(10), y: mm(12), width: mm(20), height: mm(10) },
              color: { space: 'cmyk', samples: Uint8Array.of(0, 0, 0, 255, 13, 10, 0, 0) },
              alpha: Uint8Array.of(255, 128),
            },
          ],
        },
        { kind: 'group', opacity: 0.3, isolated: true, items: [{ ...die, locked: true }] },
      ],
    },
  ],
  lastModified: date,
  title: 'Sheet (front)',
};
const pathOnly: IllustratorDocument = { ...model, layers: [{ name: 'Die', items: [die] }] };
const options: ReadIllustratorPdfOptions = { zstandard: decodeZstandard };
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const thrown = (action: () => void): Error | undefined => {
  try {
    action();
  } catch (error: unknown) {
    if (error instanceof Error) {
      return error;
    }
    throw error;
  }
  return undefined;
};

// Throwing into an unstarted generator propagates the supplied value unchanged.
function* decoderResult(): Generator<Uint8Array, Uint8Array, Uint8Array> {
  return yield new Uint8Array();
}

// Builds the page-piece container around a wrapped native payload, as attachPrivateData does for the Zstandard wrapper.
const wrappedPdf = (wrapper: string, payload: Uint8Array): Uint8Array => {
  const document = createDocument();
  const page = document.addPage({ mediaBox: rect(pt(0), pt(0), pt(100), pt(70)) });
  const header = encoder.encode(wrapper);
  const block = new Uint8Array(header.length + payload.length);
  block.set(header);
  block.set(payload, header.length);
  const entries = new PdfDictionaryEntries();
  entries.set(pdfName('AIPDFPrivateData1').bytes, document.object({ kind: 'stream', dictionary: new PdfDictionaryEntries(), data: block }));
  page.pieceInfo({ lastModified: date, data: { Illustrator: { private: document.object(pdfDictionary(entries)) } } });
  return document.save().toBytes();
};

describe('reading package output', () => {
  it('reads the artwork and header of a bottom-left native copy', () => {
    const read = readIllustratorPdf(writeIllustratorPdf(model), options);
    expect(read.document).toStrictEqual(normalizeModel(model));
    expect(read.skipped).toStrictEqual([]);
    expect(read.nativeOrigin).toBe('artboard-bottom-left');
    expect(read.header.get('%AI3_Cropmarks')).toBe('0 0 283.4645669291 198.4251968504');
    expect(read.native).toStrictEqual(writeNative(model).bytes);
  });

  it('reports the container facts of package output', () => {
    const read = readIllustratorPdf(writeIllustratorPdf(model), options);
    const dateBytes = encoder.encode(pdfDateString(date));
    expect(read.lastModified).toStrictEqual({ page: dateBytes, application: dateBytes });
    expect(read.privateDataKeys).toStrictEqual([
      'AIMetaData',
      'AIPDFPrivateData1',
      'ContainerVersion',
      'CreatorVersion',
      'RoundtripStreamType',
      'RoundtripVersion',
    ]);
    expect(read.blockLengths).toHaveLength(1);
    expect(read.compression).toStrictEqual({ kind: 'zstandard', frameHeaderDescriptor: 0, windowDescriptor: 0x58 });
  });

  it('reads a top-left native copy back into model coordinates', () => {
    const read = readIllustratorPdf(writeIllustratorPdf(model, { nativeOrigin: 'artboard-top-left' }), options);
    expect(read.nativeOrigin).toBe('artboard-top-left');
    expect(read.header.get('%AI3_Cropmarks')).toBe('0 -198.4251968504 283.4645669291 0');
    expect(read.native).toStrictEqual(writeNative(model, { nativeOrigin: 'artboard-top-left' }).bytes);
    expect(numberDeviation(read.document, normalizeModel(model))).toBeLessThan(1.5e-10);
    expect(writeNative(read.document, { nativeOrigin: 'artboard-top-left' }).bytes).toStrictEqual(read.native);
  });

  it('passes the caller decoder the Zstandard frame after the wrapper', () => {
    const frames: Array<Uint8Array> = [];
    const recording: ReadIllustratorPdfOptions = {
      zstandard: frame => {
        frames.push(frame);
        return decodeZstandard(frame);
      },
    };
    readIllustratorPdf(writeIllustratorPdf(pathOnly), recording);
    expect(frames).toHaveLength(1);
    expect(frames[0]?.subarray(0, 4)).toStrictEqual(Uint8Array.of(0x28, 0xb5, 0x2f, 0xfd));
  });

  it('inflates a zlib-wrapped payload without the Zstandard decoder', () => {
    const native = writeNative(model).bytes;
    const refusing: ReadIllustratorPdfOptions = {
      zstandard: () => {
        throw new Error('the zlib payload must not reach the Zstandard decoder');
      },
    };
    const read = readIllustratorPdf(wrappedPdf('%AI12_CompressedData', deflateZlib(native)), refusing);
    expect(read.compression).toStrictEqual({ kind: 'zlib' });
    expect(read.native).toStrictEqual(native);
    expect(read.privateDataKeys).toStrictEqual(['AIPDFPrivateData1']);
    expect(read.document).toStrictEqual(normalizeModel(model));
  });

  // As observed in files saved by Illustrator 28 to 31 with ContainerVersion 11: block 1 is a text header and the zlib wrapper starts block 2.
  it('reads AIPrivateData blocks behind a text header and returns the header', () => {
    const native = writeNative(model).bytes;
    const header = privateDataTextHeader();
    const pdf = illustratorShapedPdf({
      streams: privateDataBlocks('AIPrivateData', [header, ...splitBlocks(zlibWrapped(native), [500])]),
      privateEntries: '/ContainerVersion 11 /NumBlock 3',
      pageDate: pdfDateString(date),
    });
    const read = readIllustratorPdf(pdf, options);
    expect([read.document, read.native, read.privateDataHeader, read.compression]).toStrictEqual([normalizeModel(model), native, header, { kind: 'zlib' }]);
  });

  it('reads native data of exactly maxNativeBytes', () => {
    const native = writeNative(pathOnly).bytes;
    const read = readIllustratorPdf(writeIllustratorPdf(pathOnly), { ...options, maxNativeBytes: native.length });
    expect([read.native, read.privateDataHeader]).toStrictEqual([native, undefined]);
  });
});

const subpath = (points: ReadonlyArray<readonly [number, number]>, closed: boolean): Subpath => {
  const [start = [0, 0], ...rest] = points;
  return { start, segments: rest.map(to => ({ kind: 'line', to, anchor: 'corner' })), closed };
};

describe('layer grammar of files saved by Illustrator', () => {
  // A path without an anchor count whose paint a group sets for the sibling after it, as those saves write layers.
  const native = savedNative(
    [
      [
        '0 O',
        '0 0 0 1 k',
        '0 1 0 0 0 Xy',
        '0 XR',
        '0 Ae',
        'u',
        '0 1 0 0 k',
        ...savedPath(
          [
            [1, 1],
            [9, 1],
            [9, 9],
          ],
          ['f'],
        ),
        'U',
        ...savedPath(
          [
            [2, 2],
            [8, 2],
            [8, 8],
          ],
          ['F'],
        ),
      ],
    ],
    date,
  );
  const magenta = { paint: { kind: 'process', cmyk: [0, 1, 0, 0] }, overprint: false } as const;
  const items = [
    {
      kind: 'group',
      locked: false,
      opacity: 1,
      isolated: false,
      blendMode: 'Normal',
      items: [
        {
          kind: 'path',
          locked: false,
          geometry: {
            subpaths: [
              subpath(
                [
                  [1, 1],
                  [9, 1],
                  [9, 9],
                ],
                true,
              ),
            ],
            fillRule: 'nonzero',
          },
          fill: magenta,
        },
      ],
    },
    {
      kind: 'path',
      locked: false,
      geometry: {
        subpaths: [
          // F fills the subpath without closing it.
          subpath(
            [
              [2, 2],
              [8, 2],
              [8, 8],
            ],
            false,
          ),
        ],
        fillRule: 'nonzero',
      },
      fill: magenta,
    },
  ];

  it.each([
    {
      container: 'ContainerVersion 11, a text header and zlib data',
      streams: privateDataBlocks('AIPrivateData', [privateDataTextHeader(), zlibWrapped(native)]),
      privateEntries: '/ContainerVersion 11 /NumBlock 2',
    },
    {
      container: 'ContainerVersion 12 and a Zstandard frame',
      streams: privateDataBlocks('AIPrivateData', [zstandardWrapped(rawZstandardFrame(native, 0xa0))]),
      privateEntries: '/ContainerVersion 12 /NumBlock 1',
    },
  ])('reads the layer items through $container', ({ streams, privateEntries }) => {
    const read = readIllustratorPdf(illustratorShapedPdf({ streams, privateEntries, pageDate: pdfDateString(date) }), options);
    expect(read.document.layers.map(layer => layer.items)).toStrictEqual([items]);
  });
});

describe('clipping group transparency', () => {
  const artwork = [
    [11, 12],
    [24, 12],
    [24, 27],
    [11, 12],
  ] as const;
  const mask = [
    [8, 10],
    [20, 10],
    [20, 22],
    [8, 10],
  ] as const;
  const sibling = [
    [32, 14],
    [48, 14],
    [48, 25],
    [32, 14],
  ] as const;
  const fill = { paint: { kind: 'process', cmyk: [0.2, 0.4, 0, 0.1] } } as const;
  const path = (points: ReadonlyArray<readonly [number, number]>): PathItem => ({ kind: 'path', geometry: { subpaths: [subpath(points, true)] }, fill });
  const clip: ClipGroup = { kind: 'clipGroup', clip: { subpaths: [subpath(mask, true)] }, items: [path(artwork)] };
  const clipLines = (state: ReadonlyArray<string>): Array<string> => [
    '0 Ae',
    'q',
    ...state,
    ...savedPath(artwork, ['f']),
    ...savedPath(mask, ['h', 'W', 'n']),
    'Q',
  ];
  const paintLines = ['0 O', '0.2 0.4 0 0.1 k', '0 XR'];

  it.each([
    {
      name: 'applies a final clipping group opacity to that group alone',
      lines: [...paintLines, '0 1 0 0 0 Xy', ...savedPath(sibling, ['f']), ...clipLines([]), '0 0.64 0 2 0 Xy', '0 0 Xd', '6 () XW'],
      items: [path(sibling), { kind: 'group', opacity: 0.64, isolated: false, items: [clip] }] satisfies ReadonlyArray<Item>,
    },
    {
      name: 'keeps the first neutral transparency for the object after a clipping group',
      lines: [...paintLines, ...clipLines(['0 1 0 0 0 Xy']), '9 () XW', ...savedPath(sibling, ['f'])],
      items: [clip, path(sibling)],
    },
  ])('$name through a PDF and a write–read round trip', ({ lines, items }) => {
    const bytes = savedNative([lines], date);
    const pdf = illustratorShapedPdf({ streams: privateDataBlocks('AIPDFPrivateData', [zlibWrapped(bytes)]), pageDate: pdfDateString(date) });
    const expected = normalizeModel({ artboards: [{ width: 100, height: 70 }], layers: [{ name: 'Layer 1', items }], lastModified: date });
    const read = readIllustratorPdf(pdf, { ...options, unsupportedContent: 'refuse', maxNativeBytes: bytes.length });
    expect(read.document).toStrictEqual(expected);
    expect(read.skipped).toStrictEqual([]);
    const roundTrip = readIllustratorPdf(writeIllustratorPdf(read.document), options);
    expect(roundTrip.document).toStrictEqual(expected);
    expect(roundTrip.skipped).toStrictEqual([]);
    const pastLimit = thrown(() => readIllustratorPdf(pdf, { ...options, maxNativeBytes: bytes.length - 1 }));
    expect(pastLimit).toBeInstanceOf(ResourceLimitError);
    expect(pastLimit).toMatchObject({ illustratorReason: 'max-native-bytes' });
  });

  it('reads a file whose metadata stream cannot be decoded and whose version entries are not integers', () => {
    const native = savedNative([[...paintLines, '0 1 0 0 0 Xy', ...savedPath(sibling, ['f'])]], date);
    const blocks = privateDataBlocks('AIPDFPrivateData', [zlibWrapped(native)]);
    const metaData = { key: 'AIMetaData', stored: Uint8Array.of(1, 2, 3), filter: 'JBIG2Decode' };
    const pdf = (rest: Pick<ShapedPdfInput, 'streams' | 'privateEntries'>) => illustratorShapedPdf({ ...rest, pageDate: pdfDateString(date) });
    const read = readIllustratorPdf(
      pdf({
        streams: [...blocks, metaData],
        privateEntries: '/ContainerVersion (9) /CreatorVersion /Thirty /RoundtripStreamType null /RoundtripVersion 17.0',
      }),
      options,
    );
    expect(read.document).toStrictEqual(readIllustratorPdf(pdf({ streams: blocks }), options).document);
    expect(read.document.layers[0]?.items).toMatchObject([path(sibling)]);
  });

  it('leaves out a final clipping group under a blend mode as object transparency through a PDF', () => {
    const bytes = savedNative([[...paintLines, '0 1 0 0 0 Xy', ...savedPath(sibling, ['f']), ...clipLines([]), '3 0.6 0 2 0 Xy', '0 0 Xd', '6 () XW']], date);
    const pdf = illustratorShapedPdf({ streams: privateDataBlocks('AIPDFPrivateData', [zlibWrapped(bytes)]), pageDate: pdfDateString(date) });
    const read = readIllustratorPdf(pdf, { ...options, unsupportedContent: 'skip' });
    expect(read.document).toStrictEqual(
      normalizeModel({ artboards: [{ width: 100, height: 70 }], layers: [{ name: 'Layer 1', items: [path(sibling)] }], lastModified: date }),
    );
    expect(read.skipped).toStrictEqual([{ kind: 'object-transparency', count: 1, firstOffset: decoder.decode(bytes).indexOf('0 Ae\rq\r') }]);
    expect(() => readIllustratorPdf(pdf, { ...options, unsupportedContent: 'refuse' })).toThrow(UnsupportedFeatureError);
    expect(() => readIllustratorPdf(pdf, { ...options, unsupportedContent: 'refuse' })).toThrow(
      expect.objectContaining({ illustratorReason: 'native-object-transparency' }),
    );
  });
});

describe('refusals', () => {
  it('refuses native data one byte longer than maxNativeBytes', () => {
    const native = writeNative(pathOnly).bytes;
    const pdf = writeIllustratorPdf(pathOnly);
    expect(() => readIllustratorPdf(pdf, { ...options, maxNativeBytes: native.length - 1 })).toThrow(ResourceLimitError);
    expect(() => readIllustratorPdf(pdf, { ...options, maxNativeBytes: native.length - 1 })).toThrow(
      expect.objectContaining({ illustratorReason: 'max-native-bytes' }),
    );
  });

  it('refuses a maxNativeBytes that is not a non-negative integer', () => {
    expect(() => readIllustratorPdf(writeIllustratorPdf(pathOnly), { ...options, maxNativeBytes: -1 })).toThrow(InvalidArgumentError);
  });

  it('refuses a Zstandard decoder that is not a function', () => {
    const wrong: ReadIllustratorPdfOptions = { zstandard: decodeZstandard };
    Object.defineProperty(wrong, 'zstandard', { value: 'fzstd' });
    const pdf = writeIllustratorPdf(pathOnly);
    expect(() => readIllustratorPdf(pdf, wrong)).toThrow(InvalidArgumentError);
  });

  it('needs a Zstandard decoder for a Zstandard payload alone', () => {
    const zlib = writeIllustratorPdf(pathOnly, { compatibility: 'illustrator-17' });
    expect(readIllustratorPdf(zlib, {}).document).toStrictEqual(readIllustratorPdf(zlib, options).document);
    const read = () => readIllustratorPdf(writeIllustratorPdf(pathOnly), {});
    expect(read).toThrow(UnsupportedFeatureError);
    expect(read).toThrow(expect.objectContaining({ illustratorReason: 'zstandard-decoder' }));
  });

  it.each([null, undefined])('refuses options of %s', value => {
    const pdf = writeIllustratorPdf(pathOnly);
    // @ts-expect-error The reader's own check of untyped options is the subject, so the call passes a value the signature rejects.
    expect(() => readIllustratorPdf(pdf, value)).toThrow(InvalidArgumentError);
  });

  it('refuses a page LastModified that is not a PDF date', () => {
    const native = writeNative(pathOnly).bytes;
    const valid = illustratorShapedPdf({ streams: [{ key: 'AIPDFPrivateData1', stored: zlibWrapped(native) }], pageDate: pdfDateString(date) });
    expect(readIllustratorPdf(valid, options).document).toStrictEqual(normalizeModel(pathOnly));
    const pdf = illustratorShapedPdf({ streams: [{ key: 'AIPDFPrivateData1', stored: zlibWrapped(native) }], pageDate: 'Sept 27 2026' });
    expect(() => readIllustratorPdf(pdf, options)).toThrow(ParseError);
  });

  it('refuses a decoder that returns something other than bytes', () => {
    const wrong: ReadIllustratorPdfOptions = { zstandard: decodeZstandard };
    Object.defineProperty(wrong, 'zstandard', { value: () => [1, 2, 3] });
    const pdf = writeIllustratorPdf(pathOnly);
    expect(() => readIllustratorPdf(pdf, wrong)).toThrow(InvalidArgumentError);
    expect(() => readIllustratorPdf(pdf, wrong)).toThrow(expect.objectContaining({ code: 'invalid-argument' }));
  });

  it.each([
    { kind: 'an Error', cause: new Error('invalid zstd data') },
    { kind: 'a non-Error value', cause: 'invalid zstd data' },
  ])('reports a decoder throwing $kind as a native payload parse error', ({ cause }) => {
    const pdf = writeIllustratorPdf(pathOnly);
    let failure: unknown;
    try {
      readIllustratorPdf(pdf, { zstandard: () => decoderResult().throw(cause).value });
    } catch (error: unknown) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(ParseError);
    expect(failure).toMatchObject({ illustratorReason: 'native-zstandard', offset: 20 });
    expect(failure instanceof ParseError && failure.cause).toBe(cause);
  });

  it.each([0x40, 0xa0, 0xe0])('refuses a decoder result of the wrong length for descriptor %i', descriptor => {
    const native = writeNative(pathOnly).bytes;
    const framed = Uint8Array.of(...native, 13);
    const pdf = wrappedPdf('%AI24_ZStandard_Data', rawZstandardFrame(framed, descriptor));
    expect(readIllustratorPdf(pdf, options).native).toStrictEqual(framed);
    const read = () => readIllustratorPdf(pdf, { zstandard: () => native });
    expect(read).toThrow(ParseError);
    expect(read).toThrow(expect.objectContaining({ illustratorReason: 'native-zstandard', offset: 20 }));
  });

  it('reports a truncated Zstandard content size at the end of the frame', () => {
    const native = writeNative(pathOnly).bytes;
    const frame = rawZstandardFrame(native, 0xa0).subarray(0, 8);
    const pdf = wrappedPdf('%AI24_ZStandard_Data', frame);
    const read = () => readIllustratorPdf(pdf, { zstandard: () => native });
    expect(read).toThrow(ParseError);
    expect(read).toThrow(expect.objectContaining({ offset: 20 + frame.length }));
  });

  it('refuses a PDF without Illustrator page-piece data', () => {
    const document = createDocument();
    document.addPage({ mediaBox: rect(pt(0), pt(0), pt(10), pt(10)) });
    const pdf = document.save().toBytes();
    expect(() => readIllustratorPdf(pdf, options)).toThrow(ValidationError);
  });

  it('refuses an unknown compression wrapper', () => {
    const pdf = wrappedPdf('%AI99_UnknownPayload', Uint8Array.of(1, 2, 3));
    expect(() => readIllustratorPdf(pdf, options)).toThrow(UnsupportedFeatureError);
  });

  it('skips native content the model cannot hold by default and refuses it on request', () => {
    const native = decoder.decode(writeNative(pathOnly).bytes).replace('0 Xw\r', '0 Xw\r/AI11Text :\r;\r\r');
    const zstandard = (): Uint8Array => encoder.encode(native);
    const pdf = writeIllustratorPdf(pathOnly);
    const offset = native.indexOf('/AI11Text :');
    for (const skipping of [{ zstandard }, { zstandard, unsupportedContent: 'skip' } as const]) {
      const read = readIllustratorPdf(pdf, skipping);
      expect(read.document).toStrictEqual(normalizeModel(pathOnly));
      expect(read.skipped).toStrictEqual([{ kind: 'text', count: 1, firstOffset: offset }]);
    }
    const error = thrown(() => {
      readIllustratorPdf(pdf, { zstandard, unsupportedContent: 'refuse' });
    });
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toMatchObject({ illustratorReason: 'native-text' });
    expect(error?.message).toMatch(new RegExp(String.raw`native byte ${String(offset)}\b`, 'u'));
  });

  it('refuses an unsupportedContent other than skip and refuse', () => {
    const wrong: ReadIllustratorPdfOptions = { ...options };
    Object.defineProperty(wrong, 'unsupportedContent', { value: 'drop', enumerable: true });
    expect(() => readIllustratorPdf(writeIllustratorPdf(pathOnly), wrong)).toThrow(InvalidArgumentError);
  });

  it('refuses native grammar the reader does not support', () => {
    const native = decoder.decode(writeNative(pathOnly).bytes).replace('0 Xw\r', '0 Xw\r1 Xz\r');
    const pdf = writeIllustratorPdf(pathOnly);
    const error = thrown(() => {
      readIllustratorPdf(pdf, { zstandard: () => encoder.encode(native) });
    });
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error?.message).toMatch(/1 Xz/u);
    expect(error?.message).toMatch(new RegExp(String.raw`native byte ${String(native.indexOf('1 Xz\r'))}\b`, 'u'));
  });

  it('reports malformed native bytes with their offset', () => {
    const native = writeNative(pathOnly).bytes;
    const truncated = native.subarray(0, -1);
    const pdf = writeIllustratorPdf(pathOnly);
    const error = thrown(() => {
      readIllustratorPdf(pdf, { zstandard: () => truncated });
    });
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({ offset: truncated.lastIndexOf(13) + 1 });
  });
});

describe('pages of several artboards', () => {
  // Artboard 1 is 100 × 70 and artboard 2 is 60 × 40, so pages in the wrong order differ in size.
  const native = withArtboards(
    savedNative([[]], date),
    [artboardEntry({ left: 0, bottom: 0, right: 100, top: 70 }), artboardEntry({ left: 150, bottom: 30, right: 210, top: 70, name: 'Back' })],
    [0, 0, 100, 70],
  );
  const read = (pageBoxes: ReadonlyArray<string>): (() => IllustratorDocument['artboards']) => {
    const pdf = illustratorShapedPdf({ streams: [{ key: 'AIPDFPrivateData1', stored: zlibWrapped(native) }], pageBoxes });
    return () => readIllustratorPdf(pdf, { zstandard: decodeZstandard }).document.artboards;
  };

  // The limit is inclusive: a page exactly 0.005 point wider than its artboard matches, also far from the origin, where subtracting the two edges in binary floating point would lose the difference.
  it.each([
    { case: 'with the trim boxes of their artboards', pages: ['/MediaBox[0 0 100 70]', '/MediaBox[0 0 66 46]/TrimBox[3 3 63 43]'] },
    { case: 'a page 0.005 point wider than its artboard', pages: ['/MediaBox[0 0 100 70]', '/MediaBox[0 0 60.005 40]'] },
    { case: 'a page 0.005 point narrower than its artboard', pages: ['/MediaBox[0 0 100 70]', '/MediaBox[0 0 59.995 40]'] },
    { case: 'a page 0.005 point wider far from the origin', pages: ['/MediaBox[0 0 100 70]', '/MediaBox[1000000000000 0 1000000000060.005 40]'] },
    { case: 'a page 0.005 point wider at user unit 2', pages: ['/MediaBox[0 0 100 70]', '/MediaBox[0 0 30.0025 20]/UserUnit 2'] },
    { case: 'a page with a malformed ArtBox', pages: ['/MediaBox[0 0 100 70]/ArtBox[0 0 x]', '/MediaBox[0 0 60 40]/BleedBox 5'] },
  ])('reads one page for each artboard $case', ({ pages }) => {
    expect(read(pages)()).toStrictEqual([
      { x: 0, y: 0, width: 100, height: 70 },
      { x: 150, y: 30, width: 60, height: 40, name: 'Back' },
    ]);
  });

  it.each([
    { case: 'one page for two artboards', pages: ['/MediaBox[0 0 100 70]'], illustratorReason: 'illustrator-page-count' },
    {
      case: 'three pages for two artboards',
      pages: ['/MediaBox[0 0 100 70]', '/MediaBox[0 0 60 40]', '/MediaBox[0 0 60 40]'],
      illustratorReason: 'illustrator-page-count',
    },
    { case: 'pages in the other order', pages: ['/MediaBox[0 0 60 40]', '/MediaBox[0 0 100 70]'], illustratorReason: 'illustrator-page-size' },
    {
      case: 'a page 0.0050000005 point wider than its artboard',
      pages: ['/MediaBox[0 0 100 70]', '/MediaBox[0 0 60.0050000005 40]'],
      illustratorReason: 'illustrator-page-size',
    },
    {
      case: 'a page 0.006 point wider far from the origin',
      pages: ['/MediaBox[0 0 100 70]', '/MediaBox[1000000000000 0 1000000000060.006 40]'],
      illustratorReason: 'illustrator-page-size',
    },
    {
      case: 'a page whose media box is its artboard and whose trim box is smaller',
      pages: ['/MediaBox[0 0 100 70]', '/MediaBox[0 0 60 40]/TrimBox[1 1 59 39]'],
      illustratorReason: 'illustrator-page-size',
    },
  ])('refuses $case with ValidationError', ({ pages, illustratorReason }) => {
    expect(read(pages)).toThrow(ValidationError);
    expect(read(pages)).toThrow(expect.objectContaining({ illustratorReason }));
  });

  // Far from the origin the artboard's own width is exact too: 60.73981378 and 60.065291121 wide.
  it.each([
    { right: 868_491.237654185, left: 868_430.497840405, page: 60.73481378, reads: true },
    { right: 664_471.462824703, left: 664_411.397533582, page: 60.0602911209, reads: false },
  ])('compares a page of width $page with an artboard from $left to $right exactly', ({ left, right, page, reads }) => {
    const far = withArtboards(
      savedNative([[]], date),
      [artboardEntry({ left: 0, bottom: 0, right: 100, top: 70 }), artboardEntry({ left, bottom: 30, right, top: 70 })],
      [0, 0, 100, 70],
    );
    const pdf = illustratorShapedPdf({
      streams: [{ key: 'AIPDFPrivateData1', stored: zlibWrapped(far) }],
      pageBoxes: ['/MediaBox[0 0 100 70]', `/MediaBox[0 0 ${String(page)} 40]`],
    });
    const outcome = thrown(() => readIllustratorPdf(pdf, { zstandard: decodeZstandard }));
    expect(outcome === undefined).toBe(reads);
  });

  it.each([
    { case: 'pages of other sizes', pages: ['/MediaBox[0 0 10 10]', '/MediaBox[0 0 20 20]'] },
    { case: 'a page with a malformed TrimBox', pages: ['/MediaBox[0 0 100 70]', '/MediaBox[0 0 100 70]/TrimBox[0 0 x]'] },
    { case: 'a page with no MediaBox', pages: [''] },
    { case: 'a page with a malformed UserUnit', pages: ['/MediaBox[0 0 100 70]/UserUnit(x)'] },
  ])('reads one artboard whatever the pages are, with $case', ({ pages }) => {
    const single = illustratorShapedPdf({ streams: [{ key: 'AIPDFPrivateData1', stored: zlibWrapped(savedNative([[]], date)) }], pageBoxes: pages });
    expect(readIllustratorPdf(single, { zstandard: decodeZstandard }).document.artboards).toStrictEqual([{ x: 0, y: 0, width: 100, height: 70 }]);
  });

  // ISO 32000-1:2008, 14.11.2: a TrimBox beyond the MediaBox is reduced to their intersection, here 50 × 30.
  it('refuses a page whose TrimBox is its artboard but reaches beyond its MediaBox', () => {
    expect(read(['/MediaBox[0 0 100 70]', '/MediaBox[0 0 50 30]/TrimBox[0 0 60 40]'])).toThrow(
      expect.objectContaining({ illustratorReason: 'illustrator-page-size' }),
    );
  });
});

const artwork = (item: PathItem): IllustratorDocument => ({
  artboards: [{ width: 200, height: 200 }],
  layers: [{ name: 'Art', items: [item] }],
  lastModified: date,
});

// Two pages, the first holding the Illustrator page-piece data, with the Shift_JIS colorant painted on one of them only.
const twoPages = (nativeData: Uint8Array, colorantPage: 1 | 2, secondBox: string): Uint8Array => {
  const separation =
    '/Resources<</ColorSpace<</CS0[/Separation/#82a#82#8C#82#95#82#85/DeviceCMYK<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0.9 0.7 0 0]/N 1>>]>>>>/Contents 40 0 R';
  const pageObject = (box: string, colorant: boolean, pieceInfo: string): string =>
    `<</Type/Page/Parent 2 0 R${box}${colorant ? separation : '/Resources<<>>/Contents 41 0 R'}${pieceInfo}/LastModified(${pdfDateString(date)})>>`;
  const painted = '/CS0 cs 1 scn 10 10 20 20 re f';
  return illustratorShapedPdf({
    streams: [{ key: 'AIPDFPrivateData1', stored: zlibWrapped(nativeData) }],
    pageDate: pdfDateString(date),
    pageBoxes: ['/MediaBox[0 0 200 200]', secondBox],
    update: [
      { number: 3, body: pageObject('/MediaBox[0 0 200 200]', colorantPage === 1, '/PieceInfo<< /Illustrator 5 0 R >>') },
      { number: 1000, body: pageObject(secondBox, colorantPage === 2, '') },
      { number: 40, body: `<</Length ${String(painted.length)}>>\nstream\n${painted}\nendstream` },
      { number: 41, body: '<</Length 0>>\nstream\n\nendstream' },
    ],
  });
};

describe('page colorant names', () => {
  // As Illustrator saves it on a Japanese system: the native copy names the swatch Ｂｌｕｅ in UTF-8, and the page names its colorant in Shift_JIS.
  const blue = { name: 'Ｂｌｕｅ', alternate: { space: 'cmyk', components: [0.9, 0.7, 0, 0] } } as const;
  const blueShiftJis = Uint8Array.of(0x82, 0x61, 0x82, 0x8c, 0x82, 0x95, 0x82, 0x85);
  const square: PathItem = { kind: 'path', geometry: { subpaths: [outline] }, fill: { paint: { kind: 'spot', spot: blue } } };
  const native = writeNative(artwork(square)).bytes;
  const pdfWith = (content: string): Uint8Array =>
    illustratorShapedPdf({
      streams: [{ key: 'AIPDFPrivateData1', stored: zlibWrapped(native) }],
      pageDate: pdfDateString(date),
      update: [
        {
          number: 3,
          body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Resources<</ColorSpace<</CS0[/Separation/#82a#82#8C#82#95#82#85/DeviceCMYK<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0.9 0.7 0 0]/N 1>>]>>>>/Contents 40 0 R/PieceInfo<< /Illustrator 5 0 R >>/LastModified(${pdfDateString(date)})>>`,
        },
        { number: 40, body: `<</Length ${String(content.length)}>>\nstream\n${content}\nendstream` },
      ],
    });

  it('reads the Shift_JIS page colorant of a native name as its nameBytes', () => {
    const read = readIllustratorPdf(pdfWith('/CS0 cs 1 scn 10 10 20 20 re f'), options);
    expect(read.document).toStrictEqual(normalizeModel(artwork({ ...square, fill: { paint: { kind: 'spot', spot: { ...blue, nameBytes: blueShiftJis } } } })));
  });

  it('pairs no page colorant when a page could not be read completely', () => {
    const read = readIllustratorPdf(pdfWith('/CS0 cs 1 scn 10 10 20 20 re f /Missing Do'), options);
    expect(read.document).toStrictEqual(normalizeModel(artwork(square)));
  });

  const paired = { ...square, fill: { paint: { kind: 'spot', spot: { ...blue, nameBytes: blueShiftJis } } } } as const;

  // One artboard is page 1, so a colorant on another page names no swatch, while the same colorant on page 1 does.
  it('reads the colorants of the one artboard page only', () => {
    expect(readIllustratorPdf(twoPages(native, 1, '/MediaBox[0 0 200 200]'), options).document).toStrictEqual(normalizeModel(artwork(paired)));
    expect(readIllustratorPdf(twoPages(native, 2, '/MediaBox[0 0 200 200]'), options).document).toStrictEqual(normalizeModel(artwork(square)));
  });

  // Artboard 2 is page 2, so its colorants are read as well as those of page 1.
  it('reads the colorants of every artboard page', () => {
    const artboards = withArtboards(
      native,
      [artboardEntry({ left: 0, bottom: 0, right: 200, top: 200 }), artboardEntry({ left: 300, bottom: 0, right: 400, top: 100, name: 'Back' })],
      [0, 0, 200, 200],
    );
    const read = readIllustratorPdf(twoPages(artboards, 2, '/MediaBox[0 0 100 100]'), options);
    expect(read.document).toStrictEqual(
      normalizeModel({
        ...artwork(paired),
        artboards: [
          { width: 200, height: 200 },
          { x: 300, y: 0, width: 100, height: 100, name: 'Back' },
        ],
      }),
    );
  });
});

// A package-written file whose page also draws a tree of forms four levels deep, each form drawing the one below it eight times, so 4,096 strokes in all, which only the read of the page colorants interprets.
const nestedForms = (name: string): Uint8Array => {
  const spot = { name, alternate: { space: 'cmyk', components: [0.9, 0.7, 0, 0] } } as const;
  const document = loadDocument(writeIllustratorPdf(artwork({ kind: 'path', geometry: { subpaths: [outline] }, fill: { paint: { kind: 'spot', spot } } })));
  const form = (content: string, child: PdfReference | undefined): PdfReference => {
    const dictionary = new PdfDictionaryEntries();
    dictionary.set(pdfName('Subtype').bytes, pdfName('Form'));
    dictionary.set(pdfName('BBox').bytes, pdfArray([pdfInteger(0), pdfInteger(0), pdfInteger(10), pdfInteger(10)]));
    if (child !== undefined) {
      const forms = new PdfDictionaryEntries();
      forms.set(pdfName('F').bytes, child);
      const resources = new PdfDictionaryEntries();
      resources.set(pdfName('XObject').bytes, pdfDictionary(forms));
      dictionary.set(pdfName('Resources').bytes, pdfDictionary(resources));
    }
    return document.object({ kind: 'stream', dictionary, data: encoder.encode(content.repeat(8)) });
  };
  let tree = form('0 0 m 1 1 l S\n', undefined);
  for (let level = 1; level < 4; level++) {
    tree = form('/F Do\n', tree);
  }
  const page = document.page(0);
  const resource = decoder.decode(page.addResource('XObject', tree));
  // A dash array of 2,000 lengths is more for the read of the page colorants to hold than the native data is for its own read.
  const drawn = document.object({
    kind: 'stream',
    dictionary: new PdfDictionaryEntries(),
    data: encoder.encode(`[${'1 '.repeat(2000)}] 0 d /${resource} Do\n`),
  });
  const pageObject = document.get(page.reference);
  assert(pageObject.kind === 'dictionary');
  const contents = pageObject.entries.get(pdfName('Contents').bytes);
  assert(contents?.kind === 'reference');
  pageObject.entries.set(pdfName('Contents').bytes, pdfArray([contents, drawn]));
  document.set(page.reference, pageObject);
  return document.save().toBytes();
};
const limited = (pdf: Uint8Array, limits: ReadIllustratorPdfOptions) => (): IllustratorPdfContents => readIllustratorPdf(pdf, { ...options, ...limits });

describe('read limits', () => {
  const fullWidth = nestedForms('Ｂｌｕｅ');
  const ascii = nestedForms('Blue');

  // Recorded from the implementation: the smallest caps under which the file with a full-width spot name reads, which move when core's charges or held figures or the Illustrator writer's bytes for this file change.
  const processedLimit = 75_209;
  const heldLimit = 193_368;
  // The same for the file with an ASCII spot name, which reads no page colorant: the load processes the most, and the read of the native data holds the most.
  const asciiProcessedLimit = 21_254;
  const asciiHeldLimit = 17_707;

  it('reads under the smallest maxProcessedBytes the read of the page colorants needs and refuses one byte less', () => {
    expect(limited(fullWidth, { maxProcessedBytes: processedLimit })()).toStrictEqual(readIllustratorPdf(fullWidth, options));
    expect(limited(fullWidth, { maxProcessedBytes: processedLimit - 1 })).toThrow(ResourceLimitError);
    expect(limited(fullWidth, { maxProcessedBytes: processedLimit - 1 })).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });

  it('reads a spot name of printable ASCII, which needs no page colorant, under a maxProcessedBytes the colorant read exceeds', () => {
    expect(limited(ascii, { maxProcessedBytes: processedLimit - 1 })()).toStrictEqual(readIllustratorPdf(ascii, options));
  });

  it('bounds the load by maxProcessedBytes and the read of the native data by maxHeldBytes', () => {
    expect(limited(ascii, { maxProcessedBytes: asciiProcessedLimit })()).toStrictEqual(readIllustratorPdf(ascii, options));
    expect(limited(ascii, { maxProcessedBytes: asciiProcessedLimit - 1 })).toThrow(ResourceLimitError);
    expect(limited(ascii, { maxProcessedBytes: asciiProcessedLimit - 1 })).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
    expect(limited(ascii, { maxHeldBytes: asciiHeldLimit })()).toStrictEqual(readIllustratorPdf(ascii, options));
    expect(limited(ascii, { maxHeldBytes: asciiHeldLimit - 1 })).toThrow(ResourceLimitError);
    expect(limited(ascii, { maxHeldBytes: asciiHeldLimit - 1 })).toThrow(expect.objectContaining({ reason: 'max-held-bytes' }));
  });

  it('reads under the smallest maxHeldBytes the read of the page colorants needs and refuses one byte less', () => {
    expect(limited(fullWidth, { maxHeldBytes: heldLimit })()).toStrictEqual(readIllustratorPdf(fullWidth, options));
    expect(limited(fullWidth, { maxHeldBytes: heldLimit - 1 })).toThrow(ResourceLimitError);
    expect(limited(fullWidth, { maxHeldBytes: heldLimit - 1 })).toThrow(expect.objectContaining({ reason: 'max-held-bytes' }));
    expect(limited(ascii, { maxHeldBytes: heldLimit - 1 })()).toStrictEqual(readIllustratorPdf(ascii, options));
  });

  it('stops when shouldStop returns true, also once only the read of the page colorants is left', () => {
    expect(limited(fullWidth, { shouldStop: () => true })).toThrow(ResourceLimitError);
    expect(limited(fullWidth, { shouldStop: () => true })).toThrow(expect.objectContaining({ reason: 'stopped' }));
    let asked = 0;
    expect(limited(ascii, { shouldStop: () => (asked++, false) })()).toStrictEqual(readIllustratorPdf(ascii, options));
    const asksWithoutColorants = asked;
    asked = 0;
    expect(limited(fullWidth, { shouldStop: () => ++asked > asksWithoutColorants })).toThrow(expect.objectContaining({ reason: 'stopped' }));
  });

  // The page and the private data of each file are small, so only the read of its native data can pass the limits.
  const paints = ['0 O', '0 0 0 1 k', '0 1 0 0 0 Xy', '0 XR'];
  const compressed = (native: Uint8Array): Uint8Array =>
    illustratorShapedPdf({ streams: privateDataBlocks('AIPDFPrivateData', [zlibWrapped(native)]), pageDate: pdfDateString(date) });
  const segments = compressed(savedNative([[...paints, '0 0 m', ...Array.from({ length: 20_000 }, () => '1 1 L'), 'f']], date));

  it.each([
    { name: 'inflating the native data by maxProcessedBytes', pdf: compressed(new Uint8Array(1_000_000)), limits: { maxProcessedBytes: 900_000 } },
    { name: 'inflating the native data by maxHeldBytes', pdf: compressed(new Uint8Array(1_000_000)), limits: { maxHeldBytes: 900_000 } },
    // A native line of no bytes is one CR, so a count of bytes alone would let these through.
    { name: 'the lines of the native data by maxProcessedBytes', pdf: compressed(new Uint8Array(300_000).fill(13)), limits: { maxProcessedBytes: 5_000_000 } },
    { name: 'the artwork read by maxProcessedBytes', pdf: segments, limits: { maxProcessedBytes: 2_500_000 } },
    { name: 'the artwork held by maxHeldBytes', pdf: segments, limits: { maxHeldBytes: 2_500_000 } },
  ])('bounds $name', ({ pdf, limits }) => {
    expect(limited(pdf, limits)).toThrow(ResourceLimitError);
    expect(limited(pdf, limits)).toThrow(expect.objectContaining({ reason: 'maxHeldBytes' in limits ? 'max-held-bytes' : 'max-processed-bytes' }));
  });

  it('counts what a Zstandard frame declares before calling the decoder', () => {
    const frame = rawZstandardFrame(new Uint8Array(100_000), 0xa0);
    const pdf = illustratorShapedPdf({ streams: privateDataBlocks('AIPDFPrivateData', [zstandardWrapped(frame)]), pageDate: pdfDateString(date) });
    let calls = 0;
    const zstandard = (bytes: Uint8Array): Uint8Array => {
      calls++;
      return decodeZstandard(bytes);
    };
    // The joined blocks and the decoded data are held together.
    expect(limited(pdf, { zstandard, maxHeldBytes: 150_000 })).toThrow(expect.objectContaining({ reason: 'max-held-bytes' }));
    expect(calls).toBe(0);
  });

  it('asks shouldStop as the native data is read', () => {
    let asked = 0;
    const count = (pdf: Uint8Array): number => {
      asked = 0;
      limited(pdf, { shouldStop: () => (asked++, false) })();
      return asked;
    };
    const outside = count(compressed(savedNative([[...paints, '0 0 m', '1 1 L', 'f']], date)));
    // The 20,000 lines of six bytes are charged 6 to inflate, 22 to find and 134 to parse, 3,240,000 in all, or 49 times 65,536.
    const during = count(segments);
    expect(during - outside).toBeGreaterThanOrEqual(49);
    asked = 0;
    expect(limited(segments, { shouldStop: () => ++asked === during })).toThrow(expect.objectContaining({ reason: 'stopped' }));
  });

  it('forwards no other load option', () => {
    const untyped = { ...options, maxLoadProcessedBytes: 0, maxDecodedBytes: 0 };
    expect(readIllustratorPdf(fullWidth, untyped)).toStrictEqual(readIllustratorPdf(fullWidth, options));
  });

  it.each([-1, 1.5, Number.NaN])('refuses a maxProcessedBytes or maxHeldBytes of %s', value => {
    expect(limited(fullWidth, { maxProcessedBytes: value })).toThrow(InvalidArgumentError);
    expect(limited(fullWidth, { maxProcessedBytes: value })).toThrow(/maxProcessedBytes/u);
    expect(limited(fullWidth, { maxHeldBytes: value })).toThrow(InvalidArgumentError);
    expect(limited(fullWidth, { maxHeldBytes: value })).toThrow(/maxHeldBytes/u);
  });

  it('refuses a shouldStop that is not a function', () => {
    const notFunction: ReadIllustratorPdfOptions = { ...options };
    Object.defineProperty(notFunction, 'shouldStop', { value: true, enumerable: true });
    expect(() => readIllustratorPdf(fullWidth, notFunction)).toThrow(InvalidArgumentError);
    expect(() => readIllustratorPdf(fullWidth, notFunction)).toThrow(expect.objectContaining({ argument: 'options.shouldStop' }));
  });
});
