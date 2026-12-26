import type {
  CreatedSaveOptions,
  DocumentLimits,
  EncodedStream,
  ImageRows,
  ImageRowsJpegLayout,
  ImageRowsLayout,
  ImageRowsOptions,
  ObjectStreamMode,
  PdfDirectObject,
  PdfName,
  PdfObject,
  PdfOptionalContentGroup,
  PdfString,
  RandomAccessSource,
  ReadonlyPdfDictionary,
  ReadonlyPdfDirectObject,
  ReadonlyPdfObject,
  SaveOptions,
  SegmentedStreamBytes,
  StreamBytes,
} from '@pdfwright/core';
import type { DecodedPng, PngIccProfile } from '@pdfwright/core/codec';
import type {
  FontInventory,
  FontProvider as MainFontProvider,
  MissingFont as MainMissingFont,
  MissingFontReason as MainMissingFontReason,
} from '@pdfwright/core/inspect';
import type { ColorantName, FontProvider, MissingFont, MissingFontReason, RenderPageOptions } from '@pdfwright/core/render';
import type { PathGeometry, SpotColor } from '@pdfwright/illustrator';

import {
  InvalidArgumentError,
  MissingGlyphError,
  PdfwrightError,
  ParseError,
  PdfDictionaryEntries,
  ValidationError,
  cmyk,
  contiguousStreamBytes,
  createBudget,
  createDocument,
  deterministicAtanDegrees,
  embedFont,
  glyphClustersFromShaping,
  imagePlaneFromFlate,
  isImagePlane,
  lineBreaks,
  listFontFaces,
  loadDocument,
  mustPropagate,
  ownedCopy,
  parseOpenTypeFont,
  pdfDate,
  pdfInteger,
  pdfName,
  pdfLiteralString,
  pdfReference,
  pt,
  readContentOperations,
  readMetadata,
  readTextString,
  splitByFont,
  rect,
  ResourceLimitError,
  UnsupportedFeatureError,
  wrapText,
  writeContentOperations,
} from '@pdfwright/core';
import { allocateBytes, isUint8Array, createMd5, decodePng, deflateZlib, inflateZlib, joinFlateRuns, md5, pngToRgba8 } from '@pdfwright/core/codec';
import {
  createGlyphOutlineReader,
  extractText,
  listColorants,
  listFonts,
  listOptionalContent,
  readColorantName,
  walkGeometry,
  walkPaints,
} from '@pdfwright/core/inspect';
import { preparePdfX4Pages } from '@pdfwright/core/print';
import { encodePng, renderPage, resampleRows, subsampleRows } from '@pdfwright/core/render';
import { BuildPdfError, buildPdf, latin1Bytes, latin1Text, streamBody } from '@pdfwright/core/testing';
import { attachIllustratorData, convertPageToItems, outlineText, readIllustratorPdf, writeIllustratorPdf } from '@pdfwright/illustrator';
import { decompress } from 'fzstd';
import { describe, expect, expectTypeOf, it } from 'vitest';

import { syntheticTrueType } from '../packages/core/src/testing/syntheticTrueType.ts';
import { readManifest } from '../scripts/packageManifest.ts';

// Each entry is imported by its specifier, so its exports map is resolved as a dependent workspace package resolves it.
const entries = {
  '@pdfwright/core': await import('@pdfwright/core'),
  '@pdfwright/core/codec': await import('@pdfwright/core/codec'),
  '@pdfwright/core/inspect': await import('@pdfwright/core/inspect'),
  '@pdfwright/core/print': await import('@pdfwright/core/print'),
  '@pdfwright/core/render': await import('@pdfwright/core/render'),
  '@pdfwright/core/testing': await import('@pdfwright/core/testing'),
  '@pdfwright/illustrator': await import('@pdfwright/illustrator'),
};

// fzstd takes an output buffer second, where the reader gives the most bytes it accepts.
const zstandard = (frame: Uint8Array): Uint8Array => decompress(frame);

// Reading a manifest throws when its exports and publishConfig.exports name different subpaths.
const manifests = Object.entries(import.meta.glob('../packages/*/package.json', { eager: true })).map(([file, module]) =>
  readManifest(file, 'default' in module ? module.default : undefined),
);

describe('public API', () => {
  it('imports every entry of every workspace package by its specifier', () => {
    expect(manifests.flatMap(({ entries: list }) => list.map(({ specifier }) => specifier)).toSorted()).toStrictEqual(Object.keys(entries));
  });

  it('exposes the omission count only on the font inventory summary', () => {
    type Entry = FontInventory['unreadable'][number];
    expectTypeOf<Extract<Entry, { readonly omitted: number }>>().toEqualTypeOf<{
      readonly page: -1;
      readonly reason: string;
      readonly omitted: number;
    }>();
    expectTypeOf<Exclude<Entry, { readonly omitted: number }>['omitted']>().toEqualTypeOf<undefined>();
    const bytes = buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Contents 4 0 R>>' },
          { number: 4, body: streamBody('', 'm '.repeat(1025)) },
        ],
      },
    ]).bytes;
    const inventory: FontInventory = listFonts(loadDocument(bytes));
    expect(inventory.unreadable).toStrictEqual([
      ...Array.from({ length: 1024 }, (_, index) => ({ page: 0, reason: `m at offset ${String(index * 2)} of content stream 0` })),
      { page: -1, reason: '1 further unreadable entries were not kept past the first 1024', omitted: 1 },
    ]);
  });

  it('exports exactly these values from each package entry', () => {
    // A rename or removal here breaks dependents, so the list changes only on purpose.
    expect(Object.fromEntries(Object.entries(entries).map(([name, entry]) => [name, Object.keys(entry).toSorted()]))).toStrictEqual({
      '@pdfwright/core': [
        'CHARGE_REVISION',
        'DEFAULT_FRACTION_DIGITS',
        'EncryptedDocumentError',
        'InvalidArgumentError',
        'InvalidProfileError',
        'MissingGlyphError',
        'OUTPUT_REVISION',
        'ParseError',
        'PdfDictionaryEntries',
        'PdfwrightError',
        'ResourceLimitError',
        'UnsupportedFeatureError',
        'ValidationError',
        'VerticalTextError',
        'add',
        'cmyk',
        'compare',
        'contiguousStreamBytes',
        'createBudget',
        'createColorTransform',
        'createDocument',
        'createImagePlaneEncoder',
        'createPdfFunction',
        'createPdfFunctionReader',
        'deterministicAtanDegrees',
        'embedFont',
        'equals',
        'formatInteger',
        'formatLength',
        'formatNumber',
        'glyphClustersFromShaping',
        'gray',
        'imagePlaneFromFlate',
        'inch',
        'isImagePlane',
        'lineBreaks',
        'listFontFaces',
        'loadDocument',
        'mm',
        'multiply',
        'mustPropagate',
        'negate',
        'ownedCopy',
        'parseIccProfile',
        'parseOpenTypeFont',
        'parsePdfDate',
        'pdfArray',
        'pdfDate',
        'pdfDateFromDate',
        'pdfDateString',
        'pdfDictionary',
        'pdfInteger',
        'pdfLiteralString',
        'pdfName',
        'pdfNameFromBytes',
        'pdfReal',
        'pdfReference',
        'pdfString',
        'placePage',
        'prepareFlateImage',
        'prepareImage',
        'prepareImagePlanes',
        'prepareJpegImage',
        'pt',
        'readContentOperations',
        'readMetadata',
        'readTextString',
        'readXmp',
        'rect',
        'rgb',
        'serializeObject',
        'setMetadata',
        'splitByFont',
        'srgbColorSource',
        'srgbProfileBytes',
        'subtract',
        'uniformImagePlane',
        'wrapText',
        'writeContentOperations',
      ],
      '@pdfwright/core/codec': [
        'AllocationLengthError',
        'adler32',
        'allocateBytes',
        'createDeflateStream',
        'createFlateRunEncoder',
        'createMd5',
        'decodeJpeg',
        'decodePng',
        'deflateRaw',
        'deflateZlib',
        'inflateChunks',
        'inflateRaw',
        'inflateZlib',
        'isUint8Array',
        'joinFlateRuns',
        'md5',
        'pngToRgba8',
        'sampleAt',
      ],
      '@pdfwright/core/inspect': [
        'CORE_BOX_TOLERANCE',
        'compareDocuments',
        'createGlyphOutlineReader',
        'extractText',
        'groupGlyphs',
        'listColorants',
        'listFonts',
        'listOptionalContent',
        'matchText',
        'orderGlyphs',
        'readColorantName',
        'walkGeometry',
        'walkPaints',
      ],
      '@pdfwright/core/print': [
        'checkPdfX4',
        'convertToCmyk',
        'pdfX4Rules',
        'preparePdfX4Pages',
        'registeredPrintingConditions',
        'writeGtsPdfxOutputIntent',
        'writePdfX4Metadata',
      ],
      '@pdfwright/core/render': ['RENDER_REVISION', 'encodePng', 'renderPage', 'resampleRows', 'subsampleRows'],
      '@pdfwright/core/testing': ['BuildPdfError', 'buildPdf', 'latin1Bytes', 'latin1Text', 'streamBody'],
      '@pdfwright/illustrator': [
        'IllustratorContainerError',
        'IllustratorParseError',
        'IllustratorResourceLimitError',
        'IllustratorUnsupportedFeatureError',
        'IllustratorValidationError',
        'OUTPUT_REVISION',
        'attachIllustratorData',
        'convertPageToItems',
        'coordinateNumber',
        'outlineText',
        'readIllustratorPdf',
        'saveIllustratorPdf',
        'writeIllustratorPdf',
      ],
    });
  });
});

const integers = (...values: ReadonlyArray<number>) => values.map(value => ({ kind: 'integer', value }));

// The PdfwrightError `run` throws; anything else it throws is thrown on.
const thrown = (run: () => void): PdfwrightError | undefined => {
  try {
    run();
  } catch (error: unknown) {
    if (error instanceof PdfwrightError) {
      return error;
    }
    throw error;
  }
  return undefined;
};

const expectExhausted = (operation: () => void): void => {
  expect(operation).toThrow(ResourceLimitError);
  expect(operation).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
};

const syntheticFont = (fsType: number) =>
  parseOpenTypeFont(syntheticTrueType({ name: 'PublicApi', glyphs: [{ advance: 500 }, { advance: 600 }], characters: [[0x41, 1]], os2: { fsType } }));

describe('borrowed loaded objects', () => {
  const file = buildPdf([
    {
      xref: 'stream',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Resources<<>>>>' },
        { number: 4, body: streamBody('/Filter/DCTDecode', 'J'.repeat(1024 * 1024)) },
        { number: 5, body: streamBody('/Filter 7', 'filter bytes') },
        { number: 6, body: streamBody('/F(x.dat)', 'external bytes') },
        { number: 7, body: '<</Values[2 5]>>' },
        { number: 8, body: '<< /Length 10 0 R /Filter /FlateDecode /DecodeParms 10 1 R >>\nstream\nabc\nendstream' },
      ],
      objectStreams: [
        {
          number: 9,
          members: [
            { number: 10, body: '3' },
            { number: 11, body: '[13 29]' },
          ],
          encoding: 'flate',
        },
      ],
      free: [{ number: 12, generation: 1 }],
    },
  ]);
  const stream = pdfReference(4, 0);
  const dictionary = pdfReference(7, 0);
  const values = pdfName('Values').bytes;

  it('returns the cached object while get returns a fresh copy', () => {
    const document = loadDocument(file.bytes);
    const borrowed = document.read(dictionary);
    const copy = document.get(dictionary);
    expect(document.read(dictionary)).toBe(borrowed);
    expect(copy).toStrictEqual(borrowed);
    expect(copy).not.toBe(borrowed);
    if (copy.kind !== 'dictionary' || borrowed.kind !== 'dictionary') {
      throw new Error('expected dictionaries');
    }
    expect(copy.entries.get(values)).not.toBe(borrowed.entries.get(values));
  });

  it('edits owned copies of borrowed values, sharing only stream data', () => {
    const document = loadDocument(file.bytes);
    const borrowed = document.read(dictionary);
    const borrowedStream = document.read(stream);
    const copy = ownedCopy(borrowed);
    const streamCopy = ownedCopy(borrowedStream);
    if (copy.kind !== 'dictionary' || streamCopy.kind !== 'stream' || borrowedStream.kind !== 'stream') {
      throw new Error('expected a dictionary and a stream');
    }
    const added = document.object(streamCopy);
    copy.entries.set(pdfName('Stream').bytes, added);
    document.set(dictionary, copy);
    expect(streamCopy.data).toBe(borrowedStream.data);
    expect(streamCopy.dictionary).not.toBe(borrowedStream.dictionary);
    const valuesEntry: readonly [Uint8Array, PdfDirectObject] = [values, { kind: 'array', items: [pdfInteger(2), pdfInteger(5)] }];
    expect(borrowed).toStrictEqual({ kind: 'dictionary', entries: new PdfDictionaryEntries([valuesEntry]) });
    const saved = loadDocument(document.save({ mode: 'full' }).toBytes());
    expect(saved.get(dictionary)).toStrictEqual({
      kind: 'dictionary',
      entries: new PdfDictionaryEntries([valuesEntry, [pdfName('Stream').bytes, added]]),
    });
    expect(saved.encodedStream(added).data).toStrictEqual(latin1Bytes('J'.repeat(1024 * 1024)));
  });

  it('parses a distinct value after eviction and keeps the earlier value readable', () => {
    const document = loadDocument(file.bytes, { parsedObjectCacheBytes: 0 });
    const first = document.read(dictionary);
    document.read(pdfReference(5, 0));
    document.read(pdfReference(6, 0));
    const next = document.read(dictionary);
    expect(next).not.toBe(first);
    if (first.kind !== 'dictionary' || next.kind !== 'dictionary') {
      throw new Error('expected dictionaries');
    }
    expect([...first.entries.entries()]).toStrictEqual([[values, { kind: 'array', items: integers(2, 5) }]]);
    expect([...next.entries.entries()]).toStrictEqual([...first.entries.entries()]);
  });

  it('borrows stored stream data from the input', () => {
    const input = new Uint8Array(file.bytes.length + 19).subarray(19);
    input.set(file.bytes);
    const document = loadDocument(input);
    const borrowed = document.read(stream);
    const copy = document.get(stream);
    if (borrowed.kind !== 'stream' || copy.kind !== 'stream') {
      throw new Error('expected contiguous stream data');
    }
    const data = contiguousStreamBytes(borrowed.data);
    const copiedData = contiguousStreamBytes(copy.data);
    const start = file.text.indexOf('\nstream\n') + '\nstream\n'.length;
    expect(data).toBe(borrowed.data);
    expect(data).toStrictEqual(latin1Bytes('J'.repeat(1024 * 1024)));
    expect(data.buffer).toBe(input.buffer);
    expect(data.byteOffset).toBe(input.byteOffset + start);
    expect(document.read(stream)).toBe(borrowed);
    expect(copiedData).toStrictEqual(data);
    expect(copiedData.buffer).not.toBe(input.buffer);
  });

  it('charges for parsing a stream and for copying its payload only on get', () => {
    const parseBytes = 698;
    const copyBytes = parseBytes + 1024 * 1024;
    expectExhausted(() => {
      const document = loadDocument(file.bytes);
      return createBudget([document], { maxProcessedBytes: parseBytes - 1 }).run(() => document.read(stream));
    });
    const document = loadDocument(file.bytes);
    const borrowed = createBudget([document], { maxProcessedBytes: parseBytes }).run(() => document.read(stream));
    expect(borrowed.kind).toBe('stream');
    expect(createBudget([document], { maxProcessedBytes: 0 }).run(() => document.read(stream))).toBe(borrowed);

    expectExhausted(() => {
      const fresh = loadDocument(file.bytes);
      return createBudget([fresh], { maxProcessedBytes: copyBytes - 1 }).run(() => fresh.get(stream));
    });
    const fresh = loadDocument(file.bytes);
    expect(createBudget([fresh], { maxProcessedBytes: copyBytes }).run(() => fresh.get(stream))).toStrictEqual(borrowed);
  });

  it.each([
    { number: 5, name: 'Filter', value: { kind: 'integer', value: 7 }, data: 'filter bytes', error: ParseError, reason: 'stream-filter' },
    { number: 6, name: 'F', value: pdfLiteralString('x.dat'), data: 'external bytes', error: UnsupportedFeatureError, reason: 'external-stream' },
  ])('reads the stored bytes and /$name entry when encodedStream refuses the stream', ({ number, name, value, data, error, reason }) => {
    const document = loadDocument(file.bytes);
    const reference = pdfReference(number, 0);
    const borrowed = document.read(reference);
    if (borrowed.kind !== 'stream') {
      throw new Error('expected a stream');
    }
    expect([...borrowed.dictionary.entries()]).toStrictEqual([
      [pdfName(name).bytes, value],
      [pdfName('Length').bytes, { kind: 'integer', value: data.length }],
    ]);
    expect(borrowed.data).toStrictEqual(latin1Bytes(data));
    expect(() => document.encodedStream(reference)).toThrow(error);
    expect(() => document.encodedStream(reference)).toThrow(expect.objectContaining({ reason }));
  });

  it('resolves a compressed Length without following DecodeParms', () => {
    const document = loadDocument(file.bytes);
    const reference = pdfReference(8, 0);
    const borrowed = document.read(reference);
    if (borrowed.kind !== 'stream') {
      throw new Error('expected a stream');
    }
    expect([...borrowed.dictionary.entries()]).toStrictEqual([
      [pdfName('Length').bytes, pdfReference(10, 0)],
      [pdfName('Filter').bytes, pdfName('FlateDecode')],
      [pdfName('DecodeParms').bytes, pdfReference(10, 1)],
    ]);
    expect(borrowed.data).toStrictEqual(latin1Bytes('abc'));
    expect(document.warnings).toStrictEqual([]);
    expect(() => document.encodedStream(reference)).toThrow(ParseError);
    expect(() => document.encodedStream(reference)).toThrow(expect.objectContaining({ name: 'ParseError', reason: 'generation-mismatch', offset: 0 }));
  });

  it('reads absent, free and deleted references as null and borrows edits', () => {
    const document = loadDocument(file.bytes);
    for (const reference of [pdfReference(99, 0), pdfReference(12, 1)]) {
      expect(document.read(reference)).toStrictEqual({ kind: 'null' });
      expect(document.read(reference)).toStrictEqual(document.get(reference));
    }
    const edit: PdfObject = { kind: 'array', items: [pdfName('Updated'), { kind: 'integer', value: 5 }] };
    document.set(dictionary, edit);
    const borrowed = document.read(dictionary);
    expect(borrowed).toStrictEqual(edit);
    expect(borrowed).not.toBe(edit);
    expect(document.read(dictionary)).toBe(borrowed);
    document.delete(dictionary);
    expect(document.read(dictionary)).toStrictEqual({ kind: 'null' });
    expect(borrowed).toStrictEqual(edit);
  });

  it('reads a compressed object and applies the generation mismatch policy', () => {
    const document = loadDocument(file.bytes);
    const reference = pdfReference(11, 0);
    const borrowed = document.read(reference);
    expect(borrowed).toStrictEqual({ kind: 'array', items: integers(13, 29) });
    expect(document.read(reference)).toBe(borrowed);
    const wrong = pdfReference(11, 1);
    expect(() => document.read(wrong)).toThrow(ParseError);
    expect(() => document.read(wrong)).toThrow(expect.objectContaining({ name: 'ParseError', reason: 'generation-mismatch', offset: 0 }));
    expect(loadDocument(file.bytes, { generationMismatch: 'null' }).read(wrong)).toStrictEqual({ kind: 'null' });
  });

  it('exposes read-only objects, dictionary entries, array items and scalar fields', () => {
    const document = loadDocument(file.bytes);
    const borrowed = document.read(dictionary);
    expectTypeOf(borrowed).toEqualTypeOf<ReadonlyPdfObject>();
    expectTypeOf<PdfObject>().toExtend<ReadonlyPdfObject>();
    expectTypeOf<ReadonlyPdfObject>().not.toExtend<PdfObject>();
    if (borrowed.kind !== 'dictionary') {
      throw new Error('expected a dictionary');
    }
    expectTypeOf(borrowed.entries).toEqualTypeOf<ReadonlyPdfDictionary>();
    expectTypeOf(borrowed.entries.get(values)).toEqualTypeOf<ReadonlyPdfDirectObject | undefined>();
    expectTypeOf<'set'>().not.toExtend<keyof ReadonlyPdfDictionary>();
    const array = borrowed.entries.get(values);
    expect(array).toStrictEqual({ kind: 'array', items: integers(2, 5) });
    const borrowedStream = document.read(stream);
    if (borrowedStream.kind !== 'stream' || array?.kind !== 'array') {
      throw new Error('expected a stream and an array');
    }
    const [integer] = array.items;
    if (integer?.kind !== 'integer') {
      throw new Error('expected an integer');
    }
    // @ts-expect-error Borrowed stream dictionaries do not expose set.
    expectTypeOf<typeof borrowedStream.dictionary.set>().toExtend<unknown>();
    // @ts-expect-error Borrowed arrays do not expose push.
    expectTypeOf<typeof array.items.push>().toExtend<unknown>();
    expectTypeOf(borrowed).toExtend<Parameters<typeof document.set>[1]>();
    expectTypeOf(borrowed).toExtend<Parameters<typeof document.object>[0]>();
    expectTypeOf(() => {
      // @ts-expect-error Borrowed integer fields are read-only.
      integer.value = 1;
    }).toEqualTypeOf<() => void>();
  });
});

describe('@pdfwright/core/print', () => {
  it('adds the TrimBox PDF/X-4 needs from the CropBox of a page, which the saved file keeps', () => {
    const document = loadDocument(
      buildPdf([
        {
          xref: 'classic',
          trailer: '/Root 1 0 R',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
            { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 150]/CropBox[5 10 90 130]>>' },
          ],
        },
      ]).bytes,
    );
    expect(preparePdfX4Pages(document)).toStrictEqual({ addedTrimBoxes: [0], removedArtBoxes: [], addedPageGroups: [] });
    const saved = loadDocument(document.save().toBytes());
    expect(saved.page(0).boxes().TrimBox).toStrictEqual({ rect: [5, 10, 90, 130], explicit: true });
    expect(preparePdfX4Pages(saved)).toStrictEqual({ addedTrimBoxes: [], removedArtBoxes: [], addedPageGroups: [] });
  });
});

describe('@pdfwright/core', () => {
  it('reads a document from a RandomAccessSource in pages as from the same bytes in memory, and saves it incrementally as those bytes save', () => {
    const { bytes } = buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Contents 4 0 R>>' },
          { number: 4, body: streamBody('', `0 0 1 rg 0 0 5 5 re f %${'p'.repeat(5000)}`) },
        ],
      },
    ]);
    const source: RandomAccessSource = {
      byteLength: bytes.length,
      read: (offset, target) => {
        target.set(bytes.subarray(offset, offset + target.length));
        return target.length;
      },
    };
    const paged = loadDocument(source, { sourcePageBytes: 4096 });
    const contents = pdfReference(4, 0);
    expect(paged.decodeStream(contents)).toStrictEqual(loadDocument(bytes).decodeStream(contents));
    // The data crosses the first page boundary, so it is read as the two spans the same file split into pages of 4,096 bytes gives.
    const start = latin1Text(bytes).indexOf('stream\n') + 'stream\n'.length;
    expect(paged.encodedStream(contents).data).toStrictEqual({ byteLength: 5023, spans: [bytes.slice(start, 4096), bytes.slice(4096, start + 5023)] });
    const saved = paged.save();
    expect([saved.kind, saved.mode, saved.toBytes()]).toStrictEqual(['streamed', 'incremental', loadDocument(bytes).save().toBytes()]);
  });

  it('reports the limits a document was loaded with, which a caller can use to only tighten a per-call limit', () => {
    const { bytes } = buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
          { number: 3, body: streamBody('', 'abcd') },
        ],
      },
    ]);
    const stream = pdfReference(3, 0);
    const tightened = (maxDecodedBytes: number) => {
      const document = loadDocument(bytes, { maxDecodedBytes });
      const limits: DocumentLimits = document.limits;
      return () => document.decodeStream(stream, { maxDecodedBytes: Math.min(1024, limits.maxDecodedBytes) });
    };
    expect(tightened(4)().data).toStrictEqual(latin1Bytes('abcd'));
    expect(tightened(3)).toThrow(ResourceLimitError);
    expect(tightened(3)).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
  });

  it('tells the errors a tolerant reader lets through from a refusal it may tolerate', () => {
    const { bytes } = buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
          { number: 3, body: streamBody('', 'abcd') },
        ],
      },
    ]);
    const stream = pdfReference(3, 0);
    const document = loadDocument(bytes);
    const decodeLimit = thrown(() => document.decodeStream(stream, { maxDecodedBytes: 3 }));
    const budgetLimit = thrown(() => createBudget([document], { maxProcessedBytes: 3 }).run(() => document.decodeStream(stream)));
    const shortRead = thrown(() => loadDocument({ byteLength: bytes.length, read: (_offset, target) => target.length - 1 }));
    expect([decodeLimit, budgetLimit, shortRead]).toStrictEqual([
      expect.objectContaining({ reason: 'max-decoded-bytes' }),
      expect.objectContaining({ reason: 'max-processed-bytes' }),
      expect.objectContaining({ reason: 'source-read-result' }),
    ]);
    expect([decodeLimit, budgetLimit, shortRead].map(mustPropagate)).toStrictEqual([false, true, true]);
  });

  it('reads the encoded and decoded bytes of a loaded stream', () => {
    const created = createDocument();
    created.addPage({ mediaBox: rect(pt(0), pt(0), pt(10), pt(10)) });
    const document = loadDocument(created.save().toBytes());
    const spans: SegmentedStreamBytes = { byteLength: 3, spans: [Uint8Array.of(3), Uint8Array.of(11, 29)] };
    const streamData: StreamBytes = spans;
    const reference = document.object({ kind: 'stream', dictionary: new PdfDictionaryEntries(), data: streamData });
    expect(document.encodedStream(reference).data).toStrictEqual(spans);
    const data = Uint8Array.of(3, 11, 29);
    document.replaceStreamData(reference, data, { filter: 'FlateDecode' });
    const encoded: EncodedStream = document.encodedStream(reference);
    expect(encoded.filters).toStrictEqual([{ name: 'FlateDecode', parameters: undefined }]);
    expect(inflateZlib(contiguousStreamBytes(encoded.data)).data).toStrictEqual(data);
    expect(document.decodeStream(reference)).toStrictEqual({ data, filterOutputBytes: data.length, remainingFilters: [], warnings: [] });
    expect(['encodedStream' in created, 'decodeStream' in created]).toStrictEqual([false, false]);
  });

  it("reads a loaded image's rows with the predictor undone", () => {
    const created = createDocument();
    created.addPage({ mediaBox: rect(pt(0), pt(0), pt(10), pt(10)) });
    const document = loadDocument(created.save().toBytes());
    const parameters = new PdfDictionaryEntries([
      [pdfName('Predictor').bytes, pdfInteger(12)],
      [pdfName('Columns').bytes, pdfInteger(3)],
    ]);
    const dictionary = new PdfDictionaryEntries([
      [pdfName('Width').bytes, pdfInteger(3)],
      [pdfName('Height').bytes, pdfInteger(2)],
      [pdfName('ColorSpace').bytes, pdfName('DeviceGray')],
      [pdfName('BitsPerComponent').bytes, pdfInteger(8)],
      [pdfName('Filter').bytes, pdfName('FlateDecode')],
      [pdfName('DecodeParms').bytes, { kind: 'dictionary', entries: parameters }],
    ]);
    // Two rows filtered with PNG Sub and Up.
    const reference = document.object({ kind: 'stream', dictionary, data: deflateZlib(Uint8Array.of(1, 10, 5, 5, 2, 1, 1, 1)) });
    const options: ImageRowsOptions = { maxRowBytes: 3 };
    const rows: ImageRows = document.imageRows(reference, options);
    const { width, height, components, bitsPerComponent, rowBytes, colorSpaceFamily }: ImageRowsLayout = rows;
    const jpeg: ImageRowsJpegLayout | undefined = rows.jpeg;
    expect({ width, height, components, bitsPerComponent, rowBytes, colorSpaceFamily, jpeg }).toStrictEqual({
      width: 3,
      height: 2,
      components: 1,
      bitsPerComponent: 8,
      rowBytes: 3,
      colorSpaceFamily: 'DeviceGray',
      jpeg: undefined,
    });
    expect([...rows]).toStrictEqual([Uint8Array.of(10, 15, 20), Uint8Array.of(11, 16, 21)]);
    expect('imageRows' in created).toBe(false);
  });

  it('makes an image plane from zlib data, whose run joins into a stream of its samples', () => {
    const samples = Uint8Array.of(0, 64, 128, 255, 32, 16);
    const plane = imagePlaneFromFlate({ width: 3, height: 2, components: 1 }, deflateZlib(samples));
    expect([isImagePlane(plane), plane.nonzero, plane.run.byteLength]).toStrictEqual([true, [true], 6]);
    expect(inflateZlib(contiguousStreamBytes(joinFlateRuns([plane.run])))).toStrictEqual({ data: samples, warnings: [] });
  });

  it('saves a created page with an object stream through the main entry', () => {
    const mode: ObjectStreamMode = 'generate';
    const options: CreatedSaveOptions = { objectStreams: mode };
    const document = createDocument();
    document.addPage({ mediaBox: rect(pt(0), pt(0), pt(70), pt(90)) });
    const loaded = loadDocument(document.save(options).chunks);
    expect([loaded.structure.lastSectionKind, loaded.page(0).boxes().MediaBox]).toStrictEqual(['stream', { explicit: true, rect: [0, 0, 70, 90] }]);
  });

  it('packs a loaded page through the main entry', () => {
    const created = createDocument();
    created.addPage({ mediaBox: rect(pt(0), pt(0), pt(70), pt(90)) });
    const source = loadDocument(created.save().chunks);
    const options: SaveOptions = { objectStreams: 'generate' };
    const saved = source.save(options);
    const loaded = loadDocument(saved.chunks);
    expect([saved.mode, loaded.structure.lastSectionKind, loaded.page(0).boxes().MediaBox]).toStrictEqual([
      'full',
      'stream',
      { explicit: true, rect: [0, 0, 70, 90] },
    ]);
  });

  it('loads back the boxes and spot colorants of a page it saved', () => {
    const document = createDocument();
    const white = document.separation({ name: 'White', alternate: cmyk(0, 0, 0, 0.1) });
    const cut = document.separation({ name: 'Cut', alternate: cmyk(0, 1, 0, 0) });
    const page = document.addPage({ mediaBox: rect(pt(0), pt(0), pt(200), pt(100)), trimBox: rect(pt(10), pt(20), pt(190), pt(90)) });
    page.draw(content => {
      content.fillColor(white, 1);
      content.path(path => path.rect(10, 20, 30, 40));
      content.fill('nonzero');
      content.strokeColor(cut, 1);
      content.path(path => path.rect(10, 20, 180, 70));
      content.stroke();
    });

    const loaded = loadDocument(document.save().toBytes());
    const { MediaBox, TrimBox, BleedBox } = loaded.page(0).boxes();
    expect({ pageCount: loaded.pageCount, MediaBox, TrimBox, BleedBox }).toStrictEqual({
      pageCount: 1,
      MediaBox: { explicit: true, rect: [0, 0, 200, 100] },
      TrimBox: { explicit: true, rect: [10, 20, 190, 90] },
      BleedBox: { explicit: false, rect: [0, 0, 200, 100] },
    });
    expect(loaded.page(0).geometry('TrimBox')).toStrictEqual({
      bbox: [10, 20, 190, 90],
      rotate: 0,
      userUnit: 1,
      width: 180,
      height: 70,
      matrix: [1, 0, 0, 1, -10, -20],
    });
    const colorants = listColorants(loaded).flatMap(({ colorants: list }) =>
      list.map(({ name, kind, painted }) => ({ name: new TextDecoder().decode(name), kind, painted })),
    );
    expect(colorants.toSorted((a, b) => a.name.localeCompare(b.name))).toStrictEqual([
      { name: 'Cut', kind: 'spot', painted: ['stroke'] },
      { name: 'White', kind: 'spot', painted: ['fill'] },
    ]);
  });

  it('reads the Shift_JIS name of a colorant it saved', () => {
    const document = createDocument();
    const spot = document.separation({ name: Uint8Array.of(0x93, 0xc1, 0x90, 0x46), alternate: cmyk(0, 1, 0, 0) });
    document.addPage({ mediaBox: rect(pt(0), pt(0), pt(100), pt(100)) }).draw(content => {
      content.fillColor(spot, 1);
      content.path(path => path.rect(10, 10, 20, 20));
      content.fill('nonzero');
    });
    const names = listColorants(loadDocument(document.save().toBytes())).flatMap(({ colorants }) => colorants.map(({ name }) => readColorantName(name)));
    expect(names).toStrictEqual([{ text: '特色', encoding: 'shift_jis' }]);
  });

  it('walks the paints of a page it saved, in their colours', () => {
    const document = createDocument();
    const cut = document.separation({ name: 'Cut', alternate: cmyk(0, 1, 0, 0) });
    document.addPage({ mediaBox: rect(pt(0), pt(0), pt(100), pt(100)) }).draw(content => {
      content.fillColor(cmyk(0, 0, 0, 0));
      content.path(path => path.rect(10, 10, 20, 20));
      content.fill('nonzero');
      content.strokeColor(cut, 0.375);
      content.path(path => path.rect(10, 10, 80, 80));
      content.stroke();
    });
    const paints: Array<string> = [];
    const walk = walkPaints(loadDocument(document.save().toBytes()), 0, paint => {
      if (paint.mark === 'colour') {
        const { space, components, alternate } = paint.colour;
        paints.push(`${paint.operation} ${space.family} ${components.join(' ')} ${alternate?.components.join(' ') ?? ''}`.trim());
      }
      return undefined;
    });
    expect([paints, walk.complete, walk.paints]).toStrictEqual([['fill DeviceCMYK 0 0 0 0', 'stroke Separation 0.375 0 0.375 0 0'], true, 2]);
  });

  it('walks the path and line style of a stroke it saved, in page space', () => {
    const document = createDocument();
    document.addPage({ mediaBox: rect(pt(0), pt(0), pt(100), pt(100)) }).draw(content => {
      content.lineWidth(0.25);
      content.dash([3, 1], 0);
      content.path(path => path.rect(10, 20, 30, 40));
      content.stroke();
    });
    const paints: Array<unknown> = [];
    const walk = walkGeometry(loadDocument(document.save().toBytes()), 0, item => {
      paints.push(
        item.operation === 'clip' ? { operation: item.operation, kind: item.clip.kind } : { operation: item.operation, path: item.path, line: item.line },
      );
      return undefined;
    });
    expect([paints, walk.complete]).toStrictEqual([
      [
        {
          operation: 'stroke',
          path: { segments: 'mlllh', points: [10, 20, 40, 20, 40, 60, 10, 60], rule: 'nonzero' },
          line: { width: 0.25, cap: 'butt', join: 'miter', miterLimit: 10, dash: [3, 1], dashPhase: 0 },
        },
      ],
      true,
    ]);
  });

  it('reads the outline of a code of a font it saved, as the walk of the page that shows the code gives it', () => {
    const document = createDocument();
    const handle = embedFont(document, syntheticFont(0));
    document.addPage({ mediaBox: rect(pt(0), pt(0), pt(100), pt(100)) }).draw(content => {
      content.text(text => {
        text.font(handle, 10);
        text.show('A');
      });
    });
    const loaded = loadDocument(document.save().toBytes());
    const walked: Array<readonly [string, number, unknown]> = [];
    walkGeometry(
      loaded,
      0,
      item => {
        for (const { font, code, outline } of item.operation === 'clip' ? [] : (item.glyphs ?? [])) {
          walked.push([font, code, outline]);
        }
        return undefined;
      },
      { glyphOutlines: 'read' },
    );
    const [first] = walked;
    const [objectNumber, generation] = (first?.[0] ?? '').split('.').map(Number);
    const read = createGlyphOutlineReader(loaded)(pdfReference(objectNumber ?? 0, generation ?? 0), [first?.[1] ?? 0]);
    expect([walked.length, [...read]]).toStrictEqual([1, [[first?.[1], first?.[2]]]]);
  });

  it('embeds a font once per document and refuses one whose fsType restricts embedding', () => {
    const document = createDocument();
    const installable = syntheticFont(0);
    expect(embedFont(document, installable)).toBe(embedFont(document, installable));
    expect(embedFont(document, installable)).not.toBe(embedFont(createDocument(), installable));
    expect(() => embedFont(document, syntheticFont(2))).toThrow(ValidationError);
    expect(embedFont(document, syntheticFont(2), { embeddingRights: 'granted' })).toStrictEqual({ kind: 'PdfFont' });
  });

  it('finds the line break opportunities of a text under each strictness level', () => {
    expect(lineBreaks('漢ぁ漢 a\n')).toStrictEqual([
      { offset: 2, kind: 'allowed' },
      { offset: 4, kind: 'allowed' },
      { offset: 6, kind: 'mandatory' },
    ]);
    expect(lineBreaks('漢ぁ漢', { strictness: 'loose' }).map(({ offset }) => offset)).toStrictEqual([1, 2, 3]);
    expect(() => {
      // @ts-expect-error -- a caller without type checking can pass any strictness.
      lineBreaks('a', { strictness: 'anywhere' });
    }).toThrow(expect.objectContaining({ name: 'InvalidArgumentError', reason: 'line-break-input' }));
  });

  it('wraps a text into lines at its break opportunities with a measure', () => {
    // A is 600 units and the unmapped space takes the 500 of .notdef, so `AA AA` is 2900 units at size 1000.
    const font = syntheticFont(0);
    expect(wrapText('AA AA A', segment => font.textWidth(segment, 1000), 2900)).toStrictEqual([
      { text: 'AA AA ', start: 0, end: 6, width: 2900 },
      { text: 'A', start: 6, end: 7, width: 600 },
    ]);
    // AAAAA is 3000 units, so anywhere splits it after its fourth A.
    expect(wrapText('AAAAA', segment => font.textWidth(segment, 1000), 2900, { overflowWrap: 'anywhere' })).toStrictEqual([
      { text: 'AAAA', start: 0, end: 4, width: 2400 },
      { text: 'A', start: 4, end: 5, width: 600 },
    ]);
    expect(() => wrapText('A', () => Number.NaN, 2900)).toThrow(expect.objectContaining({ name: 'InvalidArgumentError', reason: 'wrap-text-width' }));
  });

  it('lists the faces of a font file and reads the one it names', () => {
    const bytes = syntheticTrueType({ name: 'PublicApi', glyphs: [{ advance: 500 }, { advance: 600 }], characters: [[0x41, 1]] });
    expect(listFontFaces(bytes)).toStrictEqual([{ index: 0, postScriptName: 'PublicApi', familyName: 'PublicApi', outlines: 'truetype' }]);
    expect(parseOpenTypeFont(bytes, { face: 'PublicApi' }).advanceWidth(1)).toBe(600);
    expect(() => parseOpenTypeFont(bytes, { face: 1 })).toThrow(expect.objectContaining({ name: 'InvalidArgumentError', reason: 'font-face' }));
  });

  it('draws text split by font, reads it back, and refuses a character no font maps', () => {
    const document = createDocument();
    const font = syntheticFont(0);
    const handle = embedFont(document, font);
    const runs = splitByFont('AAZ', [font, syntheticFont(0)]);
    expect(runs).toStrictEqual([
      { font: 0, text: 'AA' },
      { font: undefined, text: 'Z' },
    ]);
    document.addPage({ mediaBox: rect(pt(0), pt(0), pt(100), pt(100)) }).draw(content => {
      content.text(text => {
        text.font(handle, 10);
        text.matrix(1, 0, 0, 1, 10, 50);
        text.show(runs[0]?.text ?? '');
        expect(() => {
          text.show('Z');
        }).toThrow(MissingGlyphError);
      });
    });
    expect(extractText(loadDocument(document.save().toBytes()), 0).glyphs.map(glyph => [glyph.text, glyph.origin])).toStrictEqual([
      ['A', [10, 50]],
      ['A', [16, 50]],
    ]);
  });

  it('draws positioned glyphs with their original source text', () => {
    const document = createDocument();
    const face = syntheticFont(0);
    const font = embedFont(document, face);
    const clusters = glyphClustersFromShaping('AA', [{ glyphId: 1, cluster: 0, xAdvance: 600, yAdvance: 0, xOffset: 100, yOffset: 0 }], face, 'ltr');
    document.addPage({ mediaBox: rect(pt(0), pt(0), pt(100), pt(100)) }).draw(content => {
      content.text(text => {
        text.drawGlyphs(font, clusters, { size: 10, matrix: [1, 0, 0, 1, 10, 50] });
      });
    });
    expect(extractText(loadDocument(document.save().toBytes()), 0).glyphs.map(glyph => [glyph.text, glyph.origin])).toStrictEqual([['AA', [11, 50]]]);
  });

  it('reads back the content operations of a page it drew', () => {
    const document = createDocument();
    document.addPage({ mediaBox: rect(pt(0), pt(0), pt(100), pt(100)) }).draw(content => {
      content.fillColor(cmyk(0, 0, 0, 1));
      content.path(path => path.rect(10, 20, 30, 40));
      content.fill('nonzero');
    });
    const loaded = loadDocument(document.save().toBytes());
    const follow = (value: PdfObject | undefined): PdfObject | undefined => (value?.kind === 'reference' ? loaded.get(value) : value);
    const pages = follow(loaded.catalog().get(pdfName('Pages').bytes));
    const kids = pages?.kind === 'dictionary' ? follow(pages.entries.get(pdfName('Kids').bytes)) : undefined;
    const page = kids?.kind === 'array' ? follow(kids.items[0]) : undefined;
    const contents = page?.kind === 'dictionary' ? follow(page.entries.get(pdfName('Contents').bytes)) : undefined;
    if (contents?.kind !== 'stream') {
      throw new Error('the saved page has no content stream');
    }
    const data = contents.dictionary.has(pdfName('Filter').bytes)
      ? inflateZlib(contiguousStreamBytes(contents.data)).data
      : contiguousStreamBytes(contents.data);
    const text = new TextDecoder('latin1').decode(data);
    // Where the operator is, as the first token that is written as it.
    const at = (operator: string): number => [...text.matchAll(/\S+/gu)].find(([token]) => token === operator)?.index ?? -1;
    expect([...readContentOperations(data)]).toStrictEqual([
      { operator: 'q', operands: [], stream: 0, offset: at('q') },
      { operator: 'k', operands: integers(0, 0, 0, 1), stream: 0, offset: at('k') },
      { operator: 're', operands: integers(10, 20, 30, 40), stream: 0, offset: at('re') },
      { operator: 'f', operands: [], stream: 0, offset: at('f') },
      { operator: 'Q', operands: [], stream: 0, offset: at('Q') },
    ]);
  });

  it('writes content operations that read back as the operations', () => {
    const operations = [...readContentOperations(latin1Bytes('q 1 0 0 1 10 20 cm BI /W 2 /H 1 /BPC 8 /CS /G ID ab EI Q'))];
    const written = writeContentOperations(operations);
    expect(latin1Text(written)).toBe('q\n1 0 0 1 10 20 cm\nBI /W 2 /H 1 /BPC 8 /CS /G ID ab\nEI\nQ\n');
    const placeless = ({ operator, operands, inlineImage }: (typeof operations)[number]): object => ({ operator, operands, inlineImage });
    expect([...readContentOperations(written)].map(placeless)).toEqual(operations.map(placeless));
  });

  it('writes a named optional content group through the main entry', () => {
    const document = createDocument();
    const group = document.optionalContentGroup('Finishing');
    document.addPage({ mediaBox: rect(pt(0), pt(0), pt(20), pt(20)) }).draw(content => {
      content.optionalContent(group, drawing => {
        drawing.path(path => path.rect(1, 2, 3, 4));
        drawing.fill('nonzero');
      });
    });
    const loaded = loadDocument(document.save().toBytes());
    const properties = loaded.page(0).resources().get(pdfName('Properties').bytes);
    const reference = properties?.kind === 'dictionary' ? properties.entries.get(pdfName('MC0').bytes) : undefined;
    const entry = reference?.kind === 'reference' ? loaded.get(reference) : undefined;
    const name = entry?.kind === 'dictionary' ? entry.entries.get(pdfName('Name').bytes) : undefined;
    expect(name?.kind === 'string' ? new TextDecoder().decode(name.bytes) : name).toBe('Finishing');
  });

  it('decodes the bytes of a text string it wrote as its metadata reader reports them', () => {
    const modificationDate = pdfDate({ year: 2026, month: 12, day: 18, hour: 9, minute: 0, second: 0, offset: 'Z' });
    const loaded = loadDocument(
      createDocument({ info: { title: '山A', modificationDate } })
        .save()
        .toBytes(),
    );
    const { info } = readMetadata(loaded, { scope: 'catalog' });
    const dictionary = info?.reference === undefined ? undefined : loaded.get(info.reference);
    const title = dictionary?.kind === 'dictionary' ? dictionary.entries.get(pdfName('Title').bytes) : undefined;
    const expected = { text: '山A', encoding: 'utf-16be', languages: [], replaced: 0 };
    expect([title?.kind === 'string' ? readTextString(loaded, title.bytes) : title, info?.values.get('Title')]).toStrictEqual([
      expected,
      { kind: 'text', ...expected },
    ]);
  });

  it('lists the optional content groups a created document writes, in creation order', () => {
    const created = createDocument();
    created.optionalContentGroup('Zinc');
    created.optionalContentGroup('白版');
    const { groups, order } = listOptionalContent(loadDocument(created.save().toBytes()));
    expect(groups.map(({ name, defaultState, locked }) => [name?.text, defaultState, locked])).toStrictEqual([
      ['Zinc', 'on', false],
      ['白版', 'on', false],
    ]);
    expect(order).toStrictEqual(groups.map(({ reference }) => ({ kind: 'group', reference, children: [] })));
  });

  it('refuses bytes that are not a PDF with the exported error classes', () => {
    const notPdf = new TextEncoder().encode('not a pdf');
    expect(() => loadDocument(notPdf)).toThrow(ParseError);
    expect(() => loadDocument(notPdf)).toThrow(PdfwrightError);
  });

  it('reads a stream inside a budget, and refuses a second read in a later entry that the budget cannot also afford', () => {
    const data = latin1Bytes('0 0 m 10 10 l S\n'.repeat(100));
    const bytes = buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Resources<<>>>>' },
          { number: 4, body: streamBody('/Filter/FlateDecode', latin1Text(deflateZlib(data))) },
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes;
    const document = loadDocument(bytes, { parsedObjectCacheBytes: 0 });
    const reference = pdfReference(4, 0);
    // One read of the stream fits in 3,000 processed bytes and two do not.
    const budget = createBudget([document], { maxProcessedBytes: 3000 });
    expect(budget.run(() => document.decodeStream(reference).data)).toStrictEqual(data);
    expect(budget.processedBytes.spent + budget.processedBytes.remaining).toBe(3000);
    const again = (): void => {
      budget.run(() => document.decodeStream(reference));
    };
    expect(again).toThrow(ResourceLimitError);
    expect(again).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });

  it('hashes input fed in pieces as md5 hashes the pieces joined', () => {
    // RFC 1321, A.5: the last test string, 80 bytes, fed as 60 and 20 so the second piece completes the first 64-byte block.
    const input = new TextEncoder().encode('1234567890'.repeat(8));
    const digest = createMd5().update(input.subarray(0, 60)).update(input.subarray(60)).digest();
    expect(Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('')).toBe('57edf4a22be3c955ac49da2e2107b67a');
    expect(digest).toStrictEqual(md5(input));
  });

  it('gives the angle of a direction with a negative x counterclockwise from the positive x axis, in [0, 360)', () => {
    // Math.atan2 gives these two directions as 135 and −135 degrees; the export takes the second into [0, 360).
    expect(deterministicAtanDegrees(1, -1)).toBe(135);
    expect(deterministicAtanDegrees(-1, -1)).toBe(225);
  });
});

// No runtime makes an array of 2^53 − 1 bytes.
const largestAllocation = () => allocateBytes(Number.MAX_SAFE_INTEGER, 'the bytes');

describe('@pdfwright/core/codec', () => {
  it('inflates what it deflates, and refuses a length no array can have as core refuses it', () => {
    const bytes = Uint8Array.of(3, 1, 4, 1, 5, 9, 2, 6);
    expect(inflateZlib(deflateZlib(bytes)).data).toStrictEqual(bytes);
    expect([isUint8Array(bytes), isUint8Array([...bytes])]).toStrictEqual([true, false]);
    // The error class is the main entry's, so that a caller tests for one class whichever entry threw.
    expect(largestAllocation).toThrow(ResourceLimitError);
    expect(largestAllocation).toThrow(expect.objectContaining({ reason: 'allocation-failed', length: Number.MAX_SAFE_INTEGER }));
  });
});

describe('@pdfwright/core/render', () => {
  it('renders a page at 72 pixels per inch and encodes it as a PNG that decodes to the same samples', () => {
    // A 3 by 2 point page: an orange rectangle over the left two points of the top half, a blue one over the right point of the bottom half.
    const bytes = buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 3 2]/Contents 4 0 R/Resources<<>>>>' },
          { number: 4, body: streamBody('', '1 0.2 0 rg 0 1 2 1 re f 0 0 1 rg 2 0 1 1 re f') },
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes;
    const page = renderPage(loadDocument(bytes), 0, { size: { kind: 'resolution', pixelsPerInch: 72 } });
    // DeviceRGB is drawn as sRGB, 0.2 × 255 = 51, on opaque white paper; device rows run top to bottom, so user y from 1 to 2 is the first row.
    const orange = [255, 51, 0];
    const white = [255, 255, 255];
    const blue = [0, 0, 255];
    const rows = [
      [orange, orange, white],
      [white, white, blue],
    ];
    const rgb = rows.flatMap(row => row.flat());
    const rgba = rows.flatMap(row => row.flatMap(pixel => [...pixel, 255]));
    expect({ ...page, rgba: [...page.rgba] }).toStrictEqual({ width: 3, height: 2, pageWidth: 3, pageHeight: 2, rgba, warnings: [] });

    const png = decodePng(encodePng(page));
    expect([png.width, png.height, png.colorType, png.bitDepth, [...png.samples]]).toStrictEqual([3, 2, 'rgb', 8, rgb]);
    expect([...pngToRgba8(png)]).toStrictEqual(rgba);
  });

  it('reduces the rows of an image read with imageRows, its layout fields copied into the options', () => {
    // An unfiltered DeviceGray image of 4 by 2 samples, reduced onto 2 by 1: each target sample is the mean of a block of 2 by 2.
    const bytes = buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
          {
            number: 3,
            body: streamBody(
              '/Type/XObject/Subtype/Image/Width 4/Height 2/ColorSpace/DeviceGray/BitsPerComponent 8',
              latin1Text(Uint8Array.of(0, 10, 200, 100, 20, 30, 250, 251)),
            ),
          },
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes;
    const image = loadDocument(bytes).imageRows({ kind: 'reference', objectNumber: 3, generation: 0 });
    const { width, height, components, bitsPerComponent } = image;
    expect(Array.from(resampleRows(image, { width, height, components, bitsPerComponent, targetWidth: 2, targetHeight: 1 }), row => [...row])).toStrictEqual([
      [15, 200],
    ]);
  });

  it('selects the raw indices of an Indexed image read with imageRows', () => {
    // A 4-bit Indexed image of 5 by 2 samples, reduced onto 2 by 1: samples 1 and 3 of row 1, the indices themselves rather than 8-bit codes.
    const bytes = buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
          {
            number: 3,
            body: streamBody(
              '/Type/XObject/Subtype/Image/Width 5/Height 2/ColorSpace[/Indexed/DeviceGray 15 <000102030405060708090a0b0c0d0e0f>]/BitsPerComponent 4',
              latin1Text(Uint8Array.of(0x01, 0x23, 0x40, 0x56, 0x78, 0x90)),
            ),
          },
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes;
    const image = loadDocument(bytes).imageRows({ kind: 'reference', objectNumber: 3, generation: 0 });
    const { width, height, components, bitsPerComponent } = image;
    expect(
      Array.from(subsampleRows(image, { width, height, channels: components, bitsPerComponent, targetWidth: 2, targetHeight: 1 }), row => [...row]),
    ).toStrictEqual([[0x68]]);
  });
});

describe('@pdfwright/core/testing', () => {
  it('builds a file whose update stores its page in a compressed object stream, which loadDocument reads back', () => {
    const content = latin1Text(deflateZlib(latin1Bytes('BT /F1 12 Tf 10 20 Td (Hi) Tj ET')));
    const pdf = buildPdf([
      {
        xref: 'stream',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
        ],
        trailer: '/Root 1 0 R',
      },
      {
        xref: 'stream',
        objects: [
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 4, body: streamBody('/Filter/FlateDecode', content) },
        ],
        objectStreams: [
          {
            number: 5,
            members: [
              { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 120 80]/Contents 4 0 R/Resources<</Font<</F1 6 0 R>>>>>>' },
              { number: 6, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
            ],
            encoding: 'flate',
          },
        ],
        xrefStreamEncoding: 'flate-up',
        trailer: '/Root 1 0 R',
      },
    ]);

    const loaded = loadDocument(pdf.bytes);
    expect([loaded.structure.status, loaded.warnings, loaded.pageCount, loaded.page(0).boxes().MediaBox.rect]).toStrictEqual([
      'intact',
      [],
      1,
      [0, 0, 120, 80],
    ]);
    expect(extractText(loaded, 0).glyphs.map(glyph => [glyph.text, glyph.origin])).toStrictEqual([
      ['H', [10, 20]],
      ['i', [18.664, 20]],
    ]);
    expect(loaded.get(pdfReference(6, 0)).kind).toBe('dictionary');
  });

  it('refuses a section it cannot write with its own subclass of InvalidArgumentError from the main entry', () => {
    const section = { xref: 'classic', objects: [], objectStreams: [{ number: 1, members: [] }] } as const;
    expect(() => buildPdf([section])).toThrow(BuildPdfError);
    expect(() => buildPdf([section])).toThrow(InvalidArgumentError);
    expect(() => buildPdf([section])).toThrow(expect.objectContaining({ reason: undefined, buildReason: 'classic-object-streams' }));
  });
});

// The outline `re` draws, from the lower-left corner anticlockwise (ISO 32000-1:2008, 8.5.2.1, Table 59), as the reader gives it back, with the line the writer closes it with.
const rectangle = (left: number, bottom: number, right: number, top: number): PathGeometry => ({
  subpaths: [
    {
      start: [left, bottom],
      segments: [
        { kind: 'line', to: [right, bottom], anchor: 'corner' },
        { kind: 'line', to: [right, top], anchor: 'corner' },
        { kind: 'line', to: [left, top], anchor: 'corner' },
        { kind: 'line', to: [left, bottom], anchor: 'corner' },
      ],
      closed: true,
    },
  ],
  fillRule: 'nonzero',
});

// A corner a path read back with readIllustratorPdf turns at.
const outlineCorner = (x: number, y: number) => ({ kind: 'line', to: [x, y], anchor: 'corner' });

describe('@pdfwright/illustrator', () => {
  it('attaches a native copy to a page another writer drew, which reads back after a save', () => {
    const lastModified = pdfDate({ year: 2026, month: 12, day: 20, hour: 9, minute: 0, second: 0, offset: 'Z' });
    const page = createDocument();
    page.addPage({ mediaBox: rect(pt(0), pt(0), pt(100), pt(70)) });
    const document = loadDocument(page.save().toBytes());
    const fill = { paint: { kind: 'process', cmyk: [0, 0.5, 1, 0] } } as const;
    const geometry = {
      subpaths: [
        {
          start: [8, 6],
          segments: [
            { kind: 'line', to: [24, 6] },
            { kind: 'line', to: [16, 22] },
          ],
        },
      ],
    } as const satisfies PathGeometry;
    const { digest } = attachIllustratorData(document, {
      artboards: [{ width: 100, height: 70 }],
      layers: [{ name: 'Attached', items: [{ kind: 'path', geometry, fill }] }],
      lastModified,
    });
    expect(digest).toHaveLength(16);
    const read = readIllustratorPdf(document.save({ fileIdentifier: [digest, digest] }).toBytes(), { zstandard });
    expect(read.document.layers.map(({ name, items }) => ({ name, fills: items.map(item => (item.kind === 'path' ? item.fill : item)) }))).toStrictEqual([
      { name: 'Attached', fills: [{ ...fill, overprint: false }] },
    ]);
    expect(read.privateDataKeys).toStrictEqual([
      'AIMetaData',
      'AIPrivateData1',
      'AIPrivateData2',
      'ContainerVersion',
      'CreatorVersion',
      'NumBlock',
      'RoundtripStreamType',
      'RoundtripVersion',
    ]);
  });

  it('reads back the layers, artboard and RGB spot paint it wrote', () => {
    const lastModified = pdfDate({ year: 2026, month: 9, day: 28, hour: 12, minute: 34, second: 56, offset: 'Z' });
    const spot: SpotColor = {
      name: 'Mulberry 38',
      alternate: { space: 'rgb', components: [0.72, 0.36, 0.64], nativeCmyk: [0.12, 0.43, 0.07, 0.28] },
    };
    const paint = { kind: 'spot', spot, tint: 0.4375 } as const;
    const bytes = writeIllustratorPdf({
      artboards: [{ width: 100, height: 70 }],
      layers: [
        {
          name: 'Artwork',
          items: [
            {
              kind: 'path',
              geometry: {
                subpaths: [
                  {
                    start: [8, 6],
                    segments: [
                      { kind: 'line', to: [24, 6] },
                      { kind: 'line', to: [16, 22] },
                    ],
                  },
                ],
              },
              fill: { paint },
            },
          ],
        },
        { name: 'Cut', visible: false, items: [] },
      ],
      lastModified,
    });

    const read = readIllustratorPdf(bytes, { zstandard });
    expect(read.skipped).toStrictEqual([]);
    expect(
      read.document.layers.map(({ name, visible, items }) => ({ name, visible, fills: items.map(item => (item.kind === 'path' ? item.fill : item)) })),
    ).toStrictEqual([
      { name: 'Artwork', visible: true, fills: [{ paint, overprint: false }] },
      { name: 'Cut', visible: false, fills: [] },
    ]);
    expect([read.document.artboards, read.document.lastModified]).toStrictEqual([[{ x: 0, y: 0, width: 100, height: 70 }], lastModified]);
    expect(loadDocument(bytes).page(0).boxes().MediaBox.rect).toStrictEqual([0, 0, 100, 70]);
  });

  it('converts a PDF page to items that it writes and reads back at the placement', () => {
    const page = buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 40 30]/Contents 4 0 R>>' },
          { number: 4, body: streamBody('', '0.5 0 0.25 0 k 0 0 10 10 re f 0 0 0 1 k 20 5 10 20 re f') },
        ],
      },
    ]).bytes;
    const converted = convertPageToItems(loadDocument(page), 0, { placements: [{ matrix: [1, 0, 0, 1, 50, 60], clip: rectangle(50, 60, 90, 90) }] });
    expect(converted.placements.map(({ refused, approximated }) => ({ refused, approximated }))).toStrictEqual([{ refused: [], approximated: [] }]);
    const item = converted.placements[0]?.item;
    const bytes = writeIllustratorPdf({
      artboards: [{ width: 100, height: 100 }],
      layers: [{ name: 'Placed', items: item === undefined ? [] : [item] }],
      lastModified: pdfDate({ year: 2026, month: 12, day: 20, hour: 12, minute: 0, second: 0, offset: 'Z' }),
    });

    const read = readIllustratorPdf(bytes, { zstandard });
    expect([read.skipped, read.document.layers.map(({ items }) => items)]).toStrictEqual([
      [],
      [
        [
          {
            kind: 'clipGroup',
            locked: false,
            clip: rectangle(50, 60, 90, 90),
            items: [
              {
                kind: 'path',
                locked: false,
                geometry: rectangle(50, 60, 60, 70),
                fill: { paint: { kind: 'process', cmyk: [0.5, 0, 0.25, 0] }, overprint: false },
              },
              { kind: 'path', locked: false, geometry: rectangle(70, 65, 80, 85), fill: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] }, overprint: false } },
            ],
          },
        ],
      ],
    ]);
  });

  it('outlines a text label that it writes and reads back as a group of paths', () => {
    const font = parseOpenTypeFont(
      syntheticTrueType({ name: 'PublicApi', glyphs: [{ advance: 500 }, { advance: 600, box: [0, 0, 500, 700] }], characters: [[0x41, 1]] }),
    );
    const fill = { paint: { kind: 'process', cmyk: [0, 0, 0, 1] } } as const;
    // At 10 points and 1,000 units to the em, A's box from 0 0 to 500 700 is 5 by 7 points, drawn from the run's origin at 20 30.
    const label = outlineText(font, 'A', { fontSize: 10, matrix: [1, 0, 0, 1, 20, 30], fill });
    const bytes = writeIllustratorPdf({
      artboards: [{ width: 100, height: 100 }],
      layers: [{ name: 'Label', items: label === undefined ? [] : [label] }],
      lastModified: pdfDate({ year: 2026, month: 12, day: 20, hour: 12, minute: 0, second: 0, offset: 'Z' }),
    });

    const read = readIllustratorPdf(bytes, { zstandard });
    expect([read.skipped, read.document.layers.map(({ items }) => items)]).toStrictEqual([
      [],
      [
        [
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
                    { start: [20, 30], segments: [outlineCorner(20, 37), outlineCorner(25, 37), outlineCorner(25, 30), outlineCorner(20, 30)], closed: true },
                  ],
                  fillRule: 'nonzero',
                },
                fill: { ...fill, overprint: false },
              },
            ],
          },
        ],
      ],
    ]);
  });
});

const joinSpans = (data: SegmentedStreamBytes) => contiguousStreamBytes(data);

it('declares newly allocated bytes with ArrayBuffer backing', () => {
  type Core = (typeof entries)['@pdfwright/core'];
  type Codec = (typeof entries)['@pdfwright/core/codec'];
  type Render = (typeof entries)['@pdfwright/core/render'];
  type Testing = (typeof entries)['@pdfwright/core/testing'];
  type Illustrator = (typeof entries)['@pdfwright/illustrator'];
  type Bytes = Uint8Array<ArrayBuffer>;
  type Deflater = ReturnType<Codec['createDeflateStream']>;
  type Jpeg = ReturnType<Codec['decodeJpeg']>;
  type Png = ReturnType<Codec['decodePng']>;
  type Profile = ReturnType<Core['parseIccProfile']>;
  type Loaded = ReturnType<Core['loadDocument']>;
  type Page = ReturnType<Loaded['page']>;
  type Form = ReturnType<Core['placePage']>;
  type Colorant = ReturnType<(typeof entries)['@pdfwright/core/inspect']['listColorants']>[number]['colorants'][number];
  type IllustratorContents = ReturnType<Illustrator['readIllustratorPdf']>;

  expectTypeOf<ReturnType<Codec['md5']>>().toEqualTypeOf<Bytes>();
  expectTypeOf<ReturnType<ReturnType<Codec['createMd5']>['digest']>>().toEqualTypeOf<Bytes>();
  expectTypeOf<ReturnType<Codec['deflateRaw']>>().toEqualTypeOf<Bytes>();
  expectTypeOf<ReturnType<Codec['deflateZlib']>>().toEqualTypeOf<Bytes>();
  expectTypeOf<ReturnType<Deflater['push']>>().toEqualTypeOf<Array<Bytes>>();
  expectTypeOf<ReturnType<Deflater['finish']>>().toEqualTypeOf<Bytes>();
  expectTypeOf<ReturnType<Codec['inflateRaw']>>().toEqualTypeOf<Bytes>();
  expectTypeOf<ReturnType<Codec['inflateZlib']>['data']>().toEqualTypeOf<Bytes>();
  expectTypeOf<ReturnType<Codec['inflateChunks']>>().toEqualTypeOf<Generator<Bytes>>();
  expectTypeOf<Jpeg['iccProfile']>().toEqualTypeOf<Bytes | undefined>();
  expectTypeOf<ReturnType<Jpeg['rows']>>().toEqualTypeOf<Generator<Bytes>>();
  expectTypeOf<Png['samples']>().toEqualTypeOf<Bytes | Uint16Array<ArrayBuffer>>();
  expectTypeOf<Png['palette']>().toEqualTypeOf<Bytes | undefined>();
  expectTypeOf<Png['paletteAlpha']>().toEqualTypeOf<Bytes | undefined>();
  expectTypeOf<NonNullable<Png['iccProfile']>['profile']>().toEqualTypeOf<Bytes>();
  expectTypeOf<ReturnType<Codec['pngToRgba8']>>().toEqualTypeOf<Bytes>();
  expectTypeOf<ReturnType<ReturnType<Core['parseOpenTypeFont']>['table']>>().toEqualTypeOf<Bytes | undefined>();
  expectTypeOf<Profile['bytes']>().toEqualTypeOf<Bytes>();
  expectTypeOf<Profile['identity']>().toEqualTypeOf<Bytes>();
  type Table = Extract<NonNullable<Profile['deviceToPcs'][0]>, { kind: 'lut8' | 'lut16' }>;
  expectTypeOf<Table['clut']['values']>().toEqualTypeOf<Bytes | Uint16Array<ArrayBuffer>>();
  expectTypeOf<Extract<Table['input'][number], { kind: 'table' }>['values']>().toEqualTypeOf<Bytes | Uint16Array<ArrayBuffer>>();
  expectTypeOf<Profile['header']['profileId']>().toEqualTypeOf<Bytes>();
  expectTypeOf<DecodedPng['palette']>().toEqualTypeOf<Uint8Array | undefined>();
  expectTypeOf<PngIccProfile['profile']>().toEqualTypeOf<Uint8Array>();
  type Destination = Parameters<Core['createColorTransform']>[1];
  expectTypeOf<Destination['identity']>().toEqualTypeOf<Uint8Array>();
  expectTypeOf<Destination['header']['profileId']>().toEqualTypeOf<Uint8Array>();
  expectTypeOf<ReturnType<Parameters<Core['embedFont']>[1]['table']>>().toEqualTypeOf<Uint8Array | undefined>();
  expectTypeOf<ReturnType<Core['srgbProfileBytes']>>().toEqualTypeOf<Bytes>();
  expectTypeOf<ReturnType<Core['srgbColorSource']>['profile']['bytes']>().toEqualTypeOf<Bytes>();
  expectTypeOf<ReturnType<Core['pdfName']>['bytes']>().toEqualTypeOf<Bytes>();
  expectTypeOf<ReturnType<Core['pdfNameFromBytes']>['bytes']>().toEqualTypeOf<Bytes>();
  expectTypeOf<ReturnType<Core['pdfString']>['bytes']>().toEqualTypeOf<Bytes>();
  expectTypeOf<ReturnType<Core['pdfLiteralString']>['bytes']>().toEqualTypeOf<Bytes>();
  expectTypeOf<ReturnType<Core['pdfName']>>().toEqualTypeOf<PdfName<ArrayBuffer>>();
  expectTypeOf<ReturnType<Core['pdfString']>>().toEqualTypeOf<PdfString<ArrayBuffer>>();
  expectTypeOf<ReturnType<Core['serializeObject']>>().toEqualTypeOf<Bytes>();
  expectTypeOf<ReturnType<Core['PdfDictionaryEntries']['prototype']['entries']>>().toEqualTypeOf<
    IterableIterator<[Bytes, Exclude<PdfObject, { kind: 'stream' }>]>
  >();
  expectTypeOf<ReturnType<Loaded['decodeStream']>['data']>().toEqualTypeOf<Bytes>();
  expectTypeOf<ReturnType<Loaded['imageRows']>>().toEqualTypeOf<ImageRows>();
  expectTypeOf<ImageRows>().toExtend<Generator<Bytes>>();
  expectTypeOf<ReturnType<typeof joinSpans>>().toEqualTypeOf<Bytes>();
  expectTypeOf<ReturnType<Page['addResource']>>().toEqualTypeOf<Bytes>();
  expectTypeOf<Form['placement']['colorants']>().toEqualTypeOf<ReadonlyArray<Bytes>>();
  expectTypeOf<ReturnType<ReturnType<Core['createDocument']>['optionalContentGroup']>>().toEqualTypeOf<PdfOptionalContentGroup>();
  expectTypeOf<Colorant['name']>().toEqualTypeOf<Bytes>();
  expectTypeOf<ReturnType<Render['renderPage']>['rgba']>().toEqualTypeOf<Uint8ClampedArray<ArrayBuffer>>();
  expectTypeOf<ReturnType<Render['encodePng']>>().toEqualTypeOf<Bytes>();
  expectTypeOf<ReturnType<Render['resampleRows']>>().toEqualTypeOf<Generator<Bytes>>();
  expectTypeOf<ReturnType<Render['subsampleRows']>>().toEqualTypeOf<Generator<Bytes>>();
  expectTypeOf<NonNullable<RenderPageOptions['fontProvider']>>().toEqualTypeOf<FontProvider>();
  expectTypeOf<NonNullable<RenderPageOptions['omitColorants']>>().toEqualTypeOf<ReadonlyArray<ColorantName>>();
  expectTypeOf<ColorantName>().toEqualTypeOf<string | Uint8Array>();
  expectTypeOf<Parameters<FontProvider>[0]>().toEqualTypeOf<MissingFont>();
  expectTypeOf<MissingFont['reason']>().toEqualTypeOf<MissingFontReason>();
  expectTypeOf<MissingFontReason>().toEqualTypeOf<'not-embedded' | 'type1' | 'cff2' | 'unsupported-program' | 'damaged'>();
  expectTypeOf<MainFontProvider>().toEqualTypeOf<FontProvider>();
  expectTypeOf<MainMissingFont>().toEqualTypeOf<MissingFont>();
  expectTypeOf<MainMissingFontReason>().toEqualTypeOf<MissingFontReason>();
  expectTypeOf<ReturnType<Testing['latin1Bytes']>>().toEqualTypeOf<Bytes>();
  expectTypeOf<ReturnType<Testing['buildPdf']>['bytes']>().toEqualTypeOf<Bytes>();
  expectTypeOf<ReturnType<Illustrator['writeIllustratorPdf']>>().toEqualTypeOf<Bytes>();
  expectTypeOf<IllustratorContents['privateDataHeader']>().toEqualTypeOf<Bytes | undefined>();

  expect(joinSpans({ byteLength: 3, spans: [Uint8Array.of(1), Uint8Array.of(2, 3)] })).toStrictEqual(Uint8Array.of(1, 2, 3));
});
