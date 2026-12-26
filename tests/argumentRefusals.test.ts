import {
  InvalidArgumentError,
  createBudget,
  createDocument,
  embedFont,
  listFontFaces,
  loadDocument,
  parseIccProfile,
  parseOpenTypeFont,
  pdfDate,
  pdfNameFromBytes,
  pdfReference,
  pdfString,
  placePage,
  prepareFlateImage,
  prepareJpegImage,
  pt,
  readContentOperations,
  readMetadata,
  readTextString,
  readXmp,
  rect,
  setMetadata,
  srgbProfileBytes,
} from '@pdfwright/core';
import {
  adler32,
  createDeflateStream,
  createFlateRunEncoder,
  createMd5,
  decodeJpeg,
  decodePng,
  deflateRaw,
  deflateZlib,
  inflateChunks,
  inflateRaw,
  inflateZlib,
  md5,
} from '@pdfwright/core/codec';
import {
  compareDocuments,
  createGlyphOutlineReader,
  extractText,
  listColorants,
  listFonts,
  listOptionalContent,
  readColorantName,
  walkGeometry,
  walkPaints,
} from '@pdfwright/core/inspect';
import { checkPdfX4, convertToCmyk, preparePdfX4Pages, writeGtsPdfxOutputIntent, writePdfX4Metadata } from '@pdfwright/core/print';
import { encodePng, renderPage, resampleRows, subsampleRows } from '@pdfwright/core/render';
import { buildPdf, streamBody } from '@pdfwright/core/testing';
import { attachIllustratorData, convertPageToItems, outlineText, readIllustratorPdf } from '@pdfwright/illustrator';
import { describe, expect, it } from 'vitest';

import { syntheticTrueType } from '../packages/core/src/testing/syntheticTrueType.ts';

const bytes = buildPdf([
  {
    xref: 'classic',
    trailer: '/Root 1 0 R',
    objects: [
      { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
      { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
      { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 150]/Resources<<>>/Contents 4 0 R>>' },
      { number: 4, body: streamBody('', '0 0 10 10 re f') },
    ],
  },
]).bytes;
const document = loadDocument(bytes);
const page = document.page(0);
const contents = pdfReference(4, 0);
const visit = (): undefined => undefined;
const EMPTY = new Uint8Array(0);
const font = parseOpenTypeFont(
  syntheticTrueType({ name: 'Refusals', glyphs: [{ advance: 500 }, { advance: 600, box: [0, 0, 500, 700] }], characters: [[0x41, 1]] }),
);
const DATE = pdfDate({ year: 2026, month: 12, day: 27, hour: 9, minute: 0, second: 0, offset: 'Z' });
const raster = { width: 1, height: 1, rgba: new Uint8ClampedArray(4) };
const fractions = { width: 1, height: 1, components: 1, bitsPerComponent: 8 } as const;

// What a public function gives, which these tests never read.
type Returned = object | number | string | undefined;

// How a call refuses its arguments: the function the message names, the reason and the argument, or why it did not refuse them that way.
const refusal = (run: () => Returned): string => {
  try {
    run();
  } catch (error: unknown) {
    return error instanceof InvalidArgumentError
      ? `${error.message.split(':')[0] ?? ''} ${String(error.reason)} ${String(error.argument)}`
      : `threw ${String(error)}`;
  }
  return 'accepted';
};

// The options object with one option set to a value its type may not allow, as a caller without type checking can pass.
const withOption = (name: string, value: unknown): { readonly [k: string]: never } => {
  const options: { readonly [k: string]: never } = {};
  Reflect.set(options, name, value);
  return options;
};

const CONTENT = ['maxOperations', 'maxContentBytes', 'maxGlyphs'];
const INSPECTION = [...CONTENT, 'maxProcessedBytes', 'maxHeldBytes'];
const JPEG = ['maxRowBytes', 'maxCoefficientBytes', 'maxScans', 'maxDecodeSteps'];
const FONT_FILE = ['maxFontBytes', 'maxFontTables', 'maxFontFaces', 'maxFontNameRecords'];

// Every public function that takes limits, with those that may be 0 and those that must be 1 or more.
const LIMITED: ReadonlyArray<{
  readonly call: string;
  readonly run: (options: { readonly [k: string]: never }) => Returned;
  readonly fromZero?: ReadonlyArray<string>;
  readonly fromOne?: ReadonlyArray<string>;
}> = [
  {
    call: 'loadDocument',
    run: options => loadDocument(bytes, options),
    fromZero: [
      'maxDecodedBytes',
      'maxNesting',
      'maxPageTreeDepth',
      'maxObjectValues',
      'maxTokenBytes',
      'maxObjectBytes',
      'maxObjectStreamMembers',
      'maxProcessedBytes',
      'maxLoadProcessedBytes',
      'maxImageBytes',
      'parsedObjectCacheBytes',
      'maxPinnedObjectStreamBytes',
      'maxSourceReadBytes',
      'maxHeldBytes',
      'maxLoadHeldBytes',
      'maxRecoveredObjects',
    ],
  },
  { call: 'save', run: options => document.save(options), fromZero: ['maxTableGapEntries', 'maxGeneratedXrefEntries'] },
  { call: 'decodeStream', run: options => document.decodeStream(contents, options), fromZero: ['maxDecodedBytes', 'maxFilterOutputBytes', 'maxHeldBytes'] },
  { call: 'contentStreams', run: options => page.contentStreams(options), fromZero: ['maxDecodedBytes', 'maxHeldBytes'] },
  {
    call: 'imageRows',
    run: options => document.imageRows(contents, options),
    fromZero: ['maxRowBytes', 'maxProcessedBytes', 'maxFilterOutputBytes', 'maxHeldBytes'],
    fromOne: ['maxCoefficientBytes', 'maxScans'],
  },
  { call: 'createBudget', run: options => createBudget([document], options), fromZero: ['maxProcessedBytes', 'maxImageBytes', 'maxSourceReadBytes'] },
  { call: 'readContentOperations', run: options => readContentOperations(EMPTY, options), fromZero: ['maxNesting', 'maxOperations'] },
  { call: 'readMetadata', run: options => readMetadata(document, options), fromOne: ['maxXmpTokens'] },
  { call: 'setMetadata', run: options => setMetadata(document, { modificationDate: DATE }, options), fromOne: ['maxXmpTokens'] },
  { call: 'readXmp', run: options => readXmp(EMPTY, options), fromOne: ['maxXmpTokens', 'maxXmpBytes'] },
  {
    call: 'placePage',
    run: options => placePage(createDocument(), document, 0, options),
    fromZero: ['maxOperations', 'maxContentBytes'],
    fromOne: ['maxCopiedObjects', 'maxCopiedBytes', 'maxStructureBytes'],
  },
  {
    call: 'parseOpenTypeFont',
    run: options => parseOpenTypeFont(EMPTY, options),
    fromOne: [...FONT_FILE, 'maxVerticalLookups', 'maxCoverageRecords', 'maxVerticalSubstitutions'],
  },
  { call: 'listFontFaces', run: options => listFontFaces(EMPTY, options), fromOne: FONT_FILE },
  {
    call: 'prepareFlateImage',
    run: options => prepareFlateImage({ ...fractions, data: deflateZlib(Uint8Array.of(7)) }, options),
    fromZero: ['maxDecodedBytes', 'maxProcessedBytes'],
    fromOne: JPEG,
  },
  {
    call: 'prepareJpegImage',
    run: options => prepareJpegImage({ ...fractions, data: EMPTY }, options),
    fromZero: ['maxDecodedBytes', 'maxProcessedBytes'],
    fromOne: JPEG,
  },
  { call: 'inflateRaw', run: options => inflateRaw(deflateRaw(EMPTY), options), fromZero: ['maxOutputBytes'] },
  { call: 'inflateZlib', run: options => inflateZlib(deflateZlib(EMPTY), options), fromZero: ['maxOutputBytes'] },
  { call: 'inflateChunks', run: options => inflateChunks(deflateZlib(EMPTY), options), fromZero: ['maxOutputBytes'] },
  { call: 'decodePng', run: options => decodePng(EMPTY, options), fromOne: ['maxDecodedBytes'] },
  { call: 'decodeJpeg', run: options => decodeJpeg(Uint8Array.of(0xff, 0xd8), options), fromOne: [...JPEG, 'maxDecodedBytes'] },
  { call: 'extractText', run: options => extractText(document, 0, options), fromZero: INSPECTION },
  { call: 'walkPaints', run: options => walkPaints(document, 0, visit, options), fromZero: INSPECTION },
  { call: 'walkGeometry', run: options => walkGeometry(document, 0, visit, options), fromZero: [...INSPECTION, 'maxPathPoints', 'maxFontBytes'] },
  { call: 'listColorants', run: options => listColorants(document, options), fromZero: INSPECTION },
  { call: 'listFonts', run: options => listFonts(document, options), fromZero: INSPECTION },
  { call: 'listOptionalContent', run: options => listOptionalContent(document, options), fromZero: INSPECTION },
  {
    call: 'createGlyphOutlineReader',
    run: options => createGlyphOutlineReader(document, options),
    fromZero: ['maxFontBytes', 'maxProcessedBytes', 'maxPathPoints', 'maxHeldBytes'],
  },
  { call: 'compareDocuments', run: options => compareDocuments(document, document, options), fromOne: ['maxDifferences'] },
  {
    call: 'convertToCmyk',
    run: options =>
      convertToCmyk(document, {
        sourceRgbProfile: srgbProfileBytes(),
        outputProfile: srgbProfileBytes(),
        outputIntent: { outputConditionIdentifier: 'CGATS TR 001', info: 'SWOP' },
        ...options,
      }),
    fromZero: ['maxCarrierScanSteps'],
  },
  {
    call: 'renderPage',
    run: options => renderPage(document, 0, options),
    fromZero: [...INSPECTION, 'maxPixels', 'maxRenderBytes', 'maxFontBytes', 'keptStateScaleBytes'],
    fromOne: ['maxCoefficientBytes'],
  },
  { call: 'encodePng', run: options => encodePng(raster, options), fromZero: ['maxPixels', 'maxRenderBytes'] },
  {
    call: 'convertPageToItems',
    run: options => convertPageToItems(document, 0, { placements: [], ...options }),
    fromZero: [...INSPECTION, 'maxPathPoints', 'maxFontBytes', 'maxRowBytes', 'maxFilterOutputBytes'],
    fromOne: ['maxCoefficientBytes', 'maxScans', 'maxItemPoints', 'maxRasterBytes', 'maxTintEvaluationBytes'],
  },
  { call: 'readIllustratorPdf', run: options => readIllustratorPdf(bytes, options), fromZero: ['maxNativeBytes', 'maxProcessedBytes', 'maxHeldBytes'] },
];

const LIMITS = [
  ...LIMITED.flatMap(({ call, run, fromZero = [], fromOne = [] }) => [
    ...fromZero.map(name => ({ call, run, name, least: 0 })),
    ...fromOne.map(name => ({ call, run, name, least: 1 })),
  ]),
  // A profile has at least its 128-byte header and its 4-byte tag count (ICC.1:2022, 7.2 and 7.3).
  {
    call: 'parseIccProfile',
    run: (options: { readonly [k: string]: never }) => parseIccProfile(srgbProfileBytes(), options),
    name: 'maxIccProfileBytes',
    least: 132,
  },
];

describe('limits', () => {
  it.each(LIMITS)('$call refuses a $name of null, of a fraction and under $least, naming itself and the option', ({ call, run, name, least }) => {
    expect([null, least + 0.5, least - 1, '8'].map(value => refusal(() => run(withOption(name, value))))).toStrictEqual(
      Array.from({ length: 4 }, () => `${call} invalid-limit options.${name}`),
    );
  });

  it.each(LIMITS)('$call reads an undefined $name as absent and takes $least', ({ run, name, least }) => {
    for (const value of [undefined, least]) {
      expect(refusal(() => run(withOption(name, value)))).not.toMatch(/ invalid-limit /u);
    }
  });
});

const PROFILE = { outputProfile: srgbProfileBytes(), outputConditionIdentifier: 'CGATS TR 001', info: 'SWOP' };

// Every public function that takes a loaded document, called with a value in its place.
const READS_DOCUMENT: ReadonlyArray<readonly [string, string, (value: never) => Returned]> = [
  ['readMetadata', 'document', value => readMetadata(value)],
  ['setMetadata', 'document', value => setMetadata(value, { modificationDate: DATE })],
  ['readTextString', 'document', value => readTextString(value, EMPTY)],
  ['createBudget', 'documents', value => createBudget([value])],
  ['placePage', 'source', value => placePage(createDocument(), value, 0)],
  ['compareDocuments', 'a', value => compareDocuments(value, document)],
  ['compareDocuments', 'b', value => compareDocuments(document, value)],
  ['extractText', 'document', value => extractText(value, 0)],
  ['walkPaints', 'document', value => walkPaints(value, 0, visit)],
  ['walkGeometry', 'document', value => walkGeometry(value, 0, visit)],
  ['createGlyphOutlineReader', 'document', value => createGlyphOutlineReader(value)],
  ['listColorants', 'document', value => listColorants(value)],
  ['listFonts', 'document', value => listFonts(value)],
  ['listOptionalContent', 'document', value => listOptionalContent(value)],
  ['checkPdfX4', 'document', value => checkPdfX4(value)],
  ['preparePdfX4Pages', 'document', value => preparePdfX4Pages(value)],
  ['writeGtsPdfxOutputIntent', 'document', value => writeGtsPdfxOutputIntent(value, PROFILE)],
  ['writePdfX4Metadata', 'document', value => writePdfX4Metadata(value, { metadataDate: DATE, trapped: 'False' })],
  ['convertToCmyk', 'document', value => convertToCmyk(value, { sourceRgbProfile: EMPTY, outputProfile: EMPTY, outputIntent: PROFILE })],
  ['renderPage', 'document', value => renderPage(value, 0)],
  ['convertPageToItems', 'document', value => convertPageToItems(value, 0, { placements: [] })],
  ['attachIllustratorData', 'document', value => attachIllustratorData(value, { artboards: [{ width: 10, height: 10 }], layers: [], lastModified: DATE })],
];

describe('document handles', () => {
  it.each(READS_DOCUMENT)('%s refuses a document loadDocument did not return as its %s', (call, argument, run) => {
    for (const value of [{}, createDocument(), undefined]) {
      // @ts-expect-error -- a caller without type checking can pass any value.
      expect(refusal(() => run(value))).toBe(`${call} document-handle ${argument}`);
    }
  });

  it.each<readonly [string, string, (value: never) => Returned]>([
    ['placePage', 'target', value => placePage(value, document, 0)],
    ['embedFont', 'document', value => embedFont(value, font)],
  ])('%s refuses a document neither createDocument nor loadDocument returned as its %s', (call, argument, run) => {
    // @ts-expect-error -- a caller without type checking can pass any value.
    expect(refusal(() => run({}))).toBe(`${call} document-handle ${argument}`);
  });
});

describe('page indexes', () => {
  it.each<readonly [string, string, (index: never) => Returned]>([
    ['page', 'index', index => document.page(index)],
    ['placePage', 'pageIndex', index => placePage(createDocument(), document, index)],
    ['extractText', 'pageIndex', index => extractText(document, index)],
    ['walkPaints', 'pageIndex', index => walkPaints(document, index, visit)],
    ['walkGeometry', 'pageIndex', index => walkGeometry(document, index, visit)],
    ['renderPage', 'pageIndex', index => renderPage(document, index)],
    ['listColorants', 'options.pages', index => listColorants(document, { pages: [0, index] })],
    ['listOptionalContent', 'options.pages', index => listOptionalContent(document, { pages: [0, index] })],
    ['convertPageToItems', 'pageIndex', index => convertPageToItems(document, index, { placements: [] })],
  ])('%s refuses an index that is not a page as its %s', (call, argument, run) => {
    // The document has one page, 0.
    for (const index of [1, -1, 0.5, '0', null]) {
      // @ts-expect-error -- a caller without type checking can pass any value.
      expect(refusal(() => run(index))).toBe(`${call} page-index ${argument}`);
    }
  });
});

describe('page boxes', () => {
  it.each<readonly [string, string, (box: never) => Returned]>([
    ['box', 'name', box => page.box(box)],
    ['geometry', 'box', box => page.geometry(box)],
    [
      'setBox',
      'box',
      box => {
        loadDocument(bytes)
          .page(0)
          .setBox(box, rect(pt(0), pt(0), pt(50), pt(60)));
      },
    ],
    ['placePage', 'options.box', box => placePage(createDocument(), document, 0, { box })],
    ['renderPage', 'options.box', box => renderPage(document, 0, { box })],
    ['convertPageToItems', 'options.box', box => convertPageToItems(document, 0, { placements: [], box })],
  ])('%s refuses a name that is not a page boundary as its %s', (call, argument, run) => {
    for (const box of ['trimBox', 'Rotate', null]) {
      // @ts-expect-error -- a caller without type checking can pass any value.
      expect(refusal(() => run(box))).toBe(`${call} page-box-name ${argument}`);
    }
    // @ts-expect-error -- a caller without type checking can pass any value.
    expect(refusal(() => run('MediaBox'))).toBe('accepted');
  });
});

describe('policies', () => {
  it.each(['generationMismatch', 'recovery', 'pageCountMismatch', 'headerValidation'])(
    'loadDocument refuses a misspelt %s rather than reading it as the lenient one',
    name => {
      expect(['throw', 'refuse', null].map(value => refusal(() => loadDocument(bytes, withOption(name, value))))).toStrictEqual(
        Array.from({ length: 3 }, () => `loadDocument load-options options.${name}`),
      );
    },
  );

  it.each<readonly [string, (options: { readonly [k: string]: never }) => Returned]>([
    ['extractText', options => extractText(document, 0, options)],
    ['walkPaints', options => walkPaints(document, 0, visit, options)],
    ['walkGeometry', options => walkGeometry(document, 0, visit, options)],
    ['listOptionalContent', options => listOptionalContent(document, options)],
  ])('%s refuses options that are not an object and annotations outside the type, and takes every selection', (call, run) => {
    // @ts-expect-error -- a caller without type checking can pass any value.
    const nulled = refusal(() => run(null));
    expect([nulled, refusal(() => run(withOption('annotations', 'print')))]).toStrictEqual([
      `${call} inspect-options options`,
      `${call} inspect-options options.annotations`,
    ]);
    expect(['none', 'view', 'printable', 'all'].map(value => refusal(() => run(withOption('annotations', value))))).toStrictEqual([
      'accepted',
      'accepted',
      'accepted',
      'accepted',
    ]);
  });
});

describe('byte inputs', () => {
  const buffer = new Uint8Array(200).buffer;

  it.each<readonly [string, (data: never) => Returned]>([
    ['loadDocument', data => loadDocument(data)],
    ['readContentOperations', data => readContentOperations(data)],
    ['readTextString', data => readTextString(document, data)],
    ['readXmp', data => readXmp(data)],
    ['parseIccProfile', data => parseIccProfile(data)],
    ['parseOpenTypeFont', data => parseOpenTypeFont(data)],
    ['listFontFaces', data => listFontFaces(data)],
    ['prepareFlateImage', data => prepareFlateImage({ ...fractions, data })],
    ['prepareJpegImage', data => prepareJpegImage({ ...fractions, data })],
    ['adler32', data => adler32(data)],
    ['md5', data => md5(data)],
    ['createMd5', data => createMd5().update(data)],
    ['deflateRaw', data => deflateRaw(data)],
    ['deflateZlib', data => deflateZlib(data)],
    ['createDeflateStream', data => createDeflateStream().push(data)],
    [
      'createFlateRunEncoder',
      data => {
        createFlateRunEncoder().push(data);
      },
    ],
    ['inflateRaw', data => inflateRaw(data)],
    ['inflateZlib', data => inflateZlib(data)],
    ['inflateChunks', data => [...inflateChunks(data)]],
    ['decodePng', data => decodePng(data)],
    ['decodeJpeg', data => decodeJpeg(data)],
    ['pdfNameFromBytes', data => pdfNameFromBytes(data)],
    ['pdfString', data => pdfString(data)],
    ['readColorantName', data => readColorantName(data)],
    ['resampleRows', data => resampleRows(data, { width: 1, height: 1, components: 1, bitsPerComponent: 8, targetWidth: 1, targetHeight: 1 })],
    ['subsampleRows', data => [...subsampleRows(data, { width: 1, height: 1, channels: 1, bitsPerComponent: 8, targetWidth: 1, targetHeight: 1 })]],
    ['readIllustratorPdf', data => readIllustratorPdf(data, {})],
  ])('%s refuses an ArrayBuffer and a string rather than reading them as empty or damaged data', (_call, run) => {
    for (const data of [buffer, 'data']) {
      // @ts-expect-error -- a caller without type checking can pass any value.
      expect(() => run(data)).toThrow(InvalidArgumentError);
    }
  });
});

describe('outlineText', () => {
  it('refuses a maxItemPoints of 0, naming it', () => {
    const options = { fontSize: 10, matrix: [1, 0, 0, 1, 0, 0], fill: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] } }, maxItemPoints: 0 } as const;
    expect(refusal(() => outlineText(font, 'A', options))).toBe('outlineText invalid-limit options.maxItemPoints');
  });
});
