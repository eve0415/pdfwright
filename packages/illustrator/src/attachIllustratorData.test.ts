import type {
  GradientStopColor,
  IllustratorDocument,
  Item,
  PathGeometry,
  ProcessSwatch,
  RasterItem,
  RasterSamples,
  SpotColor,
} from './model/illustratorDocument.ts';
import type { ImagePlane, LoadedDocument, PdfObject, PdfReference } from '@pdfwright/core';
import type { TestObject, TestObjectStream } from '@pdfwright/core/testing';

import {
  InvalidArgumentError,
  ParseError,
  PdfDictionaryEntries,
  UnsupportedFeatureError,
  ValidationError,
  cmyk,
  contiguousStreamBytes,
  createDocument,
  createImagePlaneEncoder,
  imagePlaneFromFlate,
  loadDocument,
  pdfDate,
  pdfDateString,
  pdfDictionary,
  pdfInteger,
  pdfName,
  pt,
  rect,
} from '@pdfwright/core';
import { joinFlateRuns } from '@pdfwright/core/codec';
import { renderPage } from '@pdfwright/core/render';
import { buildPdf, streamBody } from '@pdfwright/core/testing';
import * as fc from 'fast-check';
import { assert, describe, expect, it } from 'vitest';

import { attachIllustratorData } from './attachIllustratorData.ts';
import { normalizeModel } from './testing/normalizeModel.ts';
import { readIllustratorPdf } from './testing/readIllustratorPdf.ts';
import { storedBlockData } from './testing/storedDeflate.ts';
import { writeIllustratorPdf } from './writeIllustratorPdf.ts';

const encoder = new TextEncoder();
const key = (name: string): Uint8Array => pdfName(name).bytes;
const date = pdfDate({ year: 2026, month: 12, day: 20, hour: 9, minute: 30, second: 15, offset: 'Z' });
const dateBytes = encoder.encode(pdfDateString(date));

const box = (left: number, bottom: number, right: number, top: number): PathGeometry => ({
  subpaths: [
    {
      start: [left, bottom],
      segments: [
        { kind: 'line', to: [right, bottom] },
        { kind: 'line', to: [right, top] },
        { kind: 'line', to: [left, top] },
      ],
    },
  ],
});

// ＣＵＴ in Shift_JIS, which is not its name in UTF-8, so the reader takes these bytes from a page colorant that spells them.
const cut: SpotColor = { name: 'ＣＵＴ', nameBytes: Uint8Array.of(0x82, 0x62, 0x82, 0x74, 0x82, 0x73), alternate: { space: 'cmyk', components: [0, 1, 0, 0] } };
const black: ProcessSwatch = { name: 'C=0 M=0 Y=0 K=100', cmyk: [0, 0, 0, 1] };
const designSamples = Uint8Array.of(200, 10, 0, 0, 0, 180, 20, 0, 30, 0, 220, 5, 0, 0, 0, 255);
const designAlpha = Uint8Array.of(255, 128, 64, 255);
const plateSamples = Uint8Array.of(0, 90, 255);

const design = (samples: RasterSamples = designSamples): RasterItem => ({
  kind: 'raster',
  width: 2,
  height: 2,
  bounds: { x: 120, y: 30, width: 40, height: 40 },
  color: { space: 'cmyk', samples },
  alpha: designAlpha,
});

// A process fill, a CMYK raster, a plate that tints the black process swatch and a spot stroke whose page colorant is Shift_JIS.
const artwork = (layerName = 'Design', raster: RasterItem = design(), fillLeft = 20, spot: SpotColor = cut): IllustratorDocument => ({
  artboards: [{ width: 200, height: 100 }],
  lastModified: date,
  layers: [
    {
      name: layerName,
      items: [{ kind: 'path', geometry: box(fillLeft, 20, 80, 50), fill: { paint: { kind: 'process', cmyk: [0.1, 0.6, 0, 0.05] } } }, raster],
    },
    {
      name: 'Plate',
      items: [
        {
          kind: 'raster',
          width: 3,
          height: 1,
          bounds: { x: 30, y: 60, width: 60, height: 20 },
          color: { space: 'process', swatch: black, samples: plateSamples },
          alpha: plateSamples,
        },
      ],
    },
    { name: 'Cut', items: [{ kind: 'path', geometry: box(10, 10, 190, 90), stroke: { paint: { kind: 'spot', spot }, width: 0.5 } }] },
  ],
});

// A page core draws with the same artwork, painting the spot under its Shift_JIS bytes; it holds neither layers nor page-piece data.
const drawnPage = (pages = 1): Uint8Array => {
  const document = createDocument();
  const separation = document.separation({ name: cut.nameBytes ?? new Uint8Array(), alternate: cmyk(0, 1, 0, 0) });
  const image = document.image({
    width: 2,
    height: 2,
    colorSpace: 'DeviceCMYK',
    bitsPerComponent: 8,
    samples: designSamples,
    softMask: { width: 2, height: 2, samples: designAlpha },
  });
  for (let index = 0; index < pages; index++) {
    document.addPage({ mediaBox: rect(pt(0), pt(0), pt(200), pt(100)) }).draw(content => {
      content.fillColor(cmyk(0.1, 0.6, 0, 0.05));
      content.path(path => path.rect(20, 20, 60, 30));
      content.fill('nonzero');
      content.image(image, [40, 0, 0, 40, 120, 30]);
      content.strokeColor(separation, 1);
      content.lineWidth(0.5);
      content.path(path => path.rect(10, 10, 180, 80));
      content.stroke();
    });
  }
  return document.save().toBytes();
};

const source = drawnPage();

// The artwork with an ASCII spot name, which a page that paints no spot still reads back.
const asciiArtwork = artwork('Design', design(), 20, { name: 'Cut', alternate: { space: 'cmyk', components: [0, 1, 0, 0] } });

// A one-page PDF of a 200 × 100 pt page whose catalog is object 1, page tree 2, page 3 and content 4, with further page entries and objects.
interface BuiltPage {
  /** Further page dictionary entries. */
  readonly entries?: string;
  readonly objects?: ReadonlyArray<TestObject>;
  readonly objectStreams?: ReadonlyArray<TestObjectStream>;
  /** 0 0 200 100 by default. */
  readonly mediaBox?: string;
}

const builtPage = ({ entries = '', objects = [], objectStreams = [], mediaBox = '0 0 200 100' }: BuiltPage = {}): Uint8Array =>
  buildPdf([
    {
      xref: objectStreams.length > 0 ? 'stream' : 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[${mediaBox}]/Contents 4 0 R${entries}>>` },
        { number: 4, body: streamBody('', '0 0 1 rg 20 20 60 30 re f') },
        ...objects,
      ],
      objectStreams,
    },
  ]).bytes;

const saves = (document: LoadedDocument): { readonly full: Uint8Array; readonly incremental: Uint8Array } => ({
  full: document.save({ mode: 'full' }).toBytes(),
  incremental: document.save({ mode: 'incremental' }).toBytes(),
});

const resolved = (document: LoadedDocument, value: PdfObject | undefined): PdfObject | undefined => (value?.kind === 'reference' ? document.get(value) : value);

const dictionaryEntries = (document: LoadedDocument, value: PdfObject | undefined): PdfDictionaryEntries => {
  const object = resolved(document, value);
  assert(object?.kind === 'dictionary');
  return object.entries;
};

const names = (entries: PdfDictionaryEntries): Array<string> => [...entries.entries()].map(([name]) => new TextDecoder().decode(name));

const pageEntries = (document: LoadedDocument): PdfDictionaryEntries => dictionaryEntries(document, document.page(0).reference);

// The Illustrator entry's Private dictionary.
const privateEntries = (document: LoadedDocument): PdfDictionaryEntries => {
  const pieces = dictionaryEntries(document, pageEntries(document).get(key('PieceInfo')));
  return dictionaryEntries(document, dictionaryEntries(document, pieces.get(key('Illustrator'))).get(key('Private')));
};

// The references the Illustrator entry's Private dictionary names, in file order.
const privateStreams = (document: LoadedDocument): Array<PdfReference> =>
  [...privateEntries(document).entries()].flatMap(([, value]) => (value.kind === 'reference' ? [value] : []));

// The zlib data behind %AI12_CompressedData, from the blocks after the header block.
const payload = (pdf: Uint8Array): Uint8Array => {
  const document = loadDocument(pdf);
  const [, , ...blocks] = privateStreams(document);
  const joined = blocks.flatMap(reference => [...contiguousStreamBytes(document.encodedStream(reference).data)]);
  return Uint8Array.from(joined.slice('%AI12_CompressedData'.length));
};

const contains = (haystack: Uint8Array, needle: Uint8Array): boolean => haystack.toHex().includes(needle.toHex());

const attached = (model: IllustratorDocument, options?: Parameters<typeof attachIllustratorData>[2], pdf: Uint8Array = source) => {
  const document = loadDocument(pdf);
  const { digest } = attachIllustratorData(document, model, options);
  return { document, digest, ...saves(document) };
};

const plane = (samples: Uint8Array, width: number, height: number, components: 1 | 4): ImagePlane => {
  const encoderOfPlane = createImagePlaneEncoder({ width, height, components });
  encoderOfPlane.push(samples);
  return encoderOfPlane.finish();
};

const mitered = (miterLimit: number): IllustratorDocument => ({
  ...artwork(),
  layers: [
    {
      name: 'Strokes',
      items: [{ kind: 'path', geometry: box(10, 10, 50, 50), stroke: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] }, width: 2, miterLimit } }],
    },
  ],
});

const digestOf = (model: IllustratorDocument, options?: Parameters<typeof attachIllustratorData>[2]): string =>
  attachIllustratorData(loadDocument(source), model, options).digest.toHex();

// Multiples of 1/1024 have at most ten decimals, so the native copy stores them exactly.
const real = (min: number, max: number): fc.Arbitrary<number> => fc.integer({ min: min * 1024, max: max * 1024 }).map(value => value / 1024);

// The artwork with its spot stroke replaced by a gradient whose stops end in that spot, which the page paints under its Shift_JIS bytes, so the reader gives the stop those bytes.
const shadedArtwork = (end: GradientStopColor = { kind: 'spot', spot: cut, tint: 0.5 }): IllustratorDocument => {
  const [design, plate] = artwork().layers;
  assert(design !== undefined && plate !== undefined);
  const gradient = {
    shape: { kind: 'linear', start: [10, 50], end: [190, 50] },
    stops: [
      { offset: 0, midpoint: 0.3, color: { kind: 'process', cmyk: [1, 0, 0, 0] } },
      { offset: 1, color: end },
    ],
  } as const;
  return {
    ...artwork(),
    layers: [design, plate, { name: 'Shade', items: [{ kind: 'path', geometry: box(10, 10, 190, 90), fill: { paint: { kind: 'gradient', gradient } } }] }],
  };
};

describe('attachIllustratorData', () => {
  it('reads repeated layers with gray, spot, process and CMYK planes without alpha', () => {
    const base = { kind: 'raster', width: 3, height: 1, bounds: { x: 3, y: 5, width: 9, height: 2 } } as const;
    const spot: SpotColor = { name: 'Sky', alternate: { space: 'rgb', components: [0.4, 0.7, 1], nativeCmyk: [0.6, 0.3, 0, 0] } };
    const gray = plane(plateSamples, 3, 1, 1);
    const compressed = contiguousStreamBytes(joinFlateRuns([gray.run]));
    const digestless = imagePlaneFromFlate({ width: 3, height: 1, components: 1 }, compressed, { md5: false });
    const items: ReadonlyArray<Item> = [
      { ...base, color: { space: 'gray', samples: digestless } },
      { ...base, color: { space: 'gray', samples: gray }, alpha: Uint8Array.of(0, 71, 250) },
      { ...base, color: { space: 'spot', spot, samples: digestless, samplesAre: 'complement' } },
      { ...base, color: { space: 'process', swatch: black, samples: plateSamples } },
      { ...base, color: { space: 'cmyk', samples: designSamples.subarray(0, 12) } },
    ];
    const model = {
      ...artwork(),
      layers: [
        { name: 'Art', items },
        { name: 'Art', items: [...items].reverse() },
      ],
    };
    const read = readIllustratorPdf(attached(model).full);
    expect(read.document).toStrictEqual(normalizeModel(model));
    expect(read.skipped).toStrictEqual([]);
  });

  it('writes the native copy of compatibility 17 that reads back as the model after a full and an incremental save', () => {
    const model = artwork();
    const { full, incremental } = attached(model);
    const written = readIllustratorPdf(writeIllustratorPdf(model, { compatibility: 'illustrator-17' }));
    for (const pdf of [full, incremental]) {
      const read = readIllustratorPdf(pdf);
      expect(read.document).toStrictEqual(normalizeModel(model));
      expect(read.skipped).toStrictEqual([]);
      expect([read.pageDate, read.applicationDate]).toStrictEqual([dateBytes, dateBytes]);
      expect(read.privateKeys).toStrictEqual(written.privateKeys);
      expect(read.native).toStrictEqual(written.native);
    }
  });

  it('leaves the page’s content, resources and boxes as they were, and changes only its PieceInfo and LastModified', () => {
    const before = loadDocument(source);
    const beforeEntries = pageEntries(before);
    const contents = beforeEntries.get(key('Contents'));
    assert(contents?.kind === 'reference');
    const { full, incremental } = attached(artwork());
    for (const pdf of [full, incremental]) {
      const after = loadDocument(pdf);
      const afterEntries = pageEntries(after);
      expect(names(afterEntries)).toStrictEqual([...names(beforeEntries), 'PieceInfo', 'LastModified']);
      expect([...afterEntries.entries()].filter(([name]) => !['PieceInfo', 'LastModified'].includes(new TextDecoder().decode(name)))).toStrictEqual([
        ...beforeEntries.entries(),
      ]);
      expect(contiguousStreamBytes(after.encodedStream(contents).data)).toStrictEqual(contiguousStreamBytes(before.encodedStream(contents).data));
      expect(after.page(0).resourcesEntry().value).toStrictEqual(before.page(0).resourcesEntry().value);
      expect(after.page(0).boxes()).toStrictEqual(before.page(0).boxes());
    }
  });

  it('writes a shown layer that does not print, which reads back so after a full and an incremental save, leaving the page content as it was', () => {
    const [design, ...rest] = asciiArtwork.layers;
    assert(design !== undefined);
    const model: IllustratorDocument = { ...asciiArtwork, layers: [{ ...design, printable: false }, ...rest] };
    const contents = pageEntries(loadDocument(source)).get(key('Contents'));
    assert(contents?.kind === 'reference');
    const before = contiguousStreamBytes(loadDocument(source).encodedStream(contents).data);
    const { full, incremental } = attached(model);
    const expected = normalizeModel(model);
    for (const pdf of [full, incremental]) {
      const read = readIllustratorPdf(pdf);
      expect(read.document.layers.map(layer => layer.printable)).toStrictEqual([false, true, true]);
      expect(read.document).toStrictEqual(expected);
      expect(read.skipped).toStrictEqual([]);
      expect(contiguousStreamBytes(loadDocument(pdf).encodedStream(contents).data)).toStrictEqual(before);
    }
  });

  it('writes gradient fills that read back as the model after a full and an incremental save, leaving the page content as it was', () => {
    const model = shadedArtwork();
    const contents = pageEntries(loadDocument(source)).get(key('Contents'));
    assert(contents?.kind === 'reference');
    const before = contiguousStreamBytes(loadDocument(source).encodedStream(contents).data);
    const { full, incremental } = attached(model);
    const expected = normalizeModel(model);
    for (const pdf of [full, incremental]) {
      const read = readIllustratorPdf(pdf);
      expect(read.document).toStrictEqual(expected);
      expect(read.skipped).toStrictEqual([]);
      expect(contiguousStreamBytes(loadDocument(pdf).encodedStream(contents).data)).toStrictEqual(before);
    }
  });

  it('renders the page the same before and after both saves', () => {
    const before = renderPage(loadDocument(source), 0).rgba;
    const { full, incremental } = attached(artwork());
    expect(renderPage(loadDocument(full), 0).rgba).toStrictEqual(before);
    expect(renderPage(loadDocument(incremental), 0).rgba).toStrictEqual(before);
  });

  describe('refusals, before anything changes', () => {
    const twoPages = drawnPage(2);
    const zeroPages = buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
        ],
      },
    ]).bytes;
    const offTrim = builtPage({ entries: '/TrimBox[0 0 200.00501 100]', mediaBox: '0 0 300 200' });
    const integerPieceInfo = builtPage({ entries: '/PieceInfo 5' });
    const selfPieceInfo = builtPage({ entries: '/PieceInfo 3 0 R' });
    const resourcesPieceInfo = builtPage({ entries: '/Resources 5 0 R/PieceInfo 5 0 R', objects: [{ number: 5, body: '<</ProcSet[/PDF]>>' }] });
    const inheritedResourcesPieceInfo = buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1/Resources 5 0 R>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 100]/PieceInfo 5 0 R>>' },
          { number: 5, body: '<</ProcSet[/PDF]>>' },
        ],
      },
    ]).bytes;
    const twoArtboards: IllustratorDocument = {
      ...artwork(),
      artboards: [
        { width: 200, height: 100 },
        { x: 300, width: 200, height: 100 },
      ],
    };
    const invalidLayers: IllustratorDocument = { ...artwork(), layers: [{ name: '', items: [] }] };
    const cases = [
      { case: 'an invalid model', pdf: source, model: invalidLayers, error: ValidationError, field: { illustratorReason: 'illustrator-model' } },
      { case: 'two pages', pdf: twoPages, model: artwork(), error: ValidationError, field: { illustratorReason: 'illustrator-page-count' } },
      { case: 'no page', pdf: zeroPages, model: artwork(), error: ValidationError, field: { illustratorReason: 'illustrator-page-count' } },
      {
        case: 'a TrimBox past the limit',
        pdf: offTrim,
        model: artwork(),
        options: undefined,
        error: ValidationError,
        field: { illustratorReason: 'illustrator-page-size' },
      },
      {
        case: 'two artboards',
        pdf: source,
        model: twoArtboards,
        options: undefined,
        error: UnsupportedFeatureError,
        field: { illustratorReason: 'illustrator-artboards' },
      },
      { case: 'a PieceInfo that is an integer', pdf: integerPieceInfo, model: artwork(), error: ParseError, field: { offset: 0 } },
      { case: 'a PieceInfo that is the page itself', pdf: selfPieceInfo, model: asciiArtwork, error: ParseError, field: { offset: 0 } },
      { case: 'a PieceInfo that is the page’s resource dictionary', pdf: resourcesPieceInfo, model: asciiArtwork, error: ParseError, field: { offset: 0 } },
      {
        case: 'a PieceInfo that is the resource dictionary the page inherits',
        pdf: inheritedResourcesPieceInfo,
        model: asciiArtwork,
        error: ParseError,
        field: { offset: 0 },
      },
    ] as const;

    it.each(cases)('refuses $case and leaves both saves as an untouched load’s', ({ pdf, model, error, field }) => {
      const untouched = saves(loadDocument(pdf));
      const document = loadDocument(pdf);
      const call = (): void => {
        attachIllustratorData(document, model);
      };
      expect(call).toThrow(error);
      expect(call).toThrow(expect.objectContaining(field));
      expect(saves(document)).toStrictEqual(untouched);
    });

    const optionCases = [
      {
        case: 'a creator that is not ASCII',
        options: { creator: 'Illustrator ®' },
        field: { argument: 'options.creator' },
      },
      {
        case: 'level 10',
        options: { level: 10 },
        field: { argument: 'options.level' },
      },
      {
        case: 'level 1.5',
        options: { level: 1.5 },
        field: { argument: 'options.level' },
      },
      {
        case: 'options that are not an object',
        options: 'fast',
        field: { argument: 'options' },
      },
    ] as const;

    it.each(optionCases)('refuses $case and leaves both saves as an untouched load’s', ({ options, field }) => {
      const untouched = saves(loadDocument(source));
      const document = loadDocument(source);
      const supplied: unknown = options;
      const call = (): void => {
        // @ts-expect-error -- an untyped caller can pass any options value, which the types refuse.
        attachIllustratorData(document, artwork(), supplied);
      };
      expect(call).toThrow(InvalidArgumentError);
      expect(call).toThrow(expect.objectContaining(field));
      expect(saves(document)).toStrictEqual(untouched);
    });

    it('checks the options, then the model, then the artboards, then the pages', () => {
      const artboards = (): void => {
        attachIllustratorData(loadDocument(twoPages), twoArtboards);
      };
      expect(artboards).toThrow(UnsupportedFeatureError);
      expect(artboards).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-artboards' }));
      const invalidTwoArtboards = { ...twoArtboards, layers: invalidLayers.layers };
      const invalid = (): void => {
        attachIllustratorData(loadDocument(twoPages), invalidTwoArtboards);
      };
      expect(invalid).toThrow(ValidationError);
      expect(invalid).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-model' }));
      for (const [options, argument] of [
        [{ creator: 'Illustrator ®' }, 'options.creator'],
        [{ level: 10 }, 'options.level'],
      ] as const) {
        const refused = (): void => {
          // @ts-expect-error -- level 10 is outside the type, as an untyped caller can pass it.
          attachIllustratorData(loadDocument(twoPages), invalidTwoArtboards, options);
        };
        expect(refused).toThrow(InvalidArgumentError);
        expect(refused).toThrow(expect.objectContaining({ argument }));
      }
    });
  });

  describe('the page size', () => {
    const model: IllustratorDocument = {
      artboards: [{ width: 200, height: 100 }],
      lastModified: date,
      layers: [{ name: 'Fill', items: [{ kind: 'path', geometry: box(20, 20, 80, 50), fill: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] } } }] }],
    };
    it.each([
      { case: 'a TrimBox 0.005 pt wider', entries: '/TrimBox[0 0 200.005 100]', mediaBox: '0 0 300 200' },
      { case: 'a TrimBox 0.005 pt narrower', entries: '/TrimBox[0 0 199.995 100]', mediaBox: '0 0 300 200' },
      { case: 'a TrimBox at UserUnit 2 within the limit', entries: '/UserUnit 2/TrimBox[0 0 100.0025 50]', mediaBox: '0 0 300 200' },
      { case: 'no TrimBox, which is the MediaBox', entries: '', mediaBox: '0 0 200 100' },
      // Unclipped, this TrimBox would be 215 pt wide and 110 pt tall.
      { case: 'a TrimBox past the MediaBox, measured within it', entries: '/TrimBox[-5 -5 210 105]', mediaBox: '0 0 200 100' },
    ])('accepts $case', ({ entries, mediaBox }) => {
      expect(attachIllustratorData(loadDocument(builtPage({ entries, mediaBox })), model).digest).toHaveLength(16);
    });

    it.each([
      { case: 'a TrimBox 0.00501 pt wider', entries: '/TrimBox[0 0 200.00501 100]' },
      { case: 'a TrimBox 0.00501 pt narrower', entries: '/TrimBox[0 0 199.99499 100]' },
      { case: 'a TrimBox 0.00501 pt taller', entries: '/TrimBox[0 0 200 100.00501]' },
      { case: 'a TrimBox at UserUnit 2 past the limit', entries: '/UserUnit 2/TrimBox[0 0 100.002505 50]' },
    ])('refuses $case', ({ entries }) => {
      const attach = (): void => {
        attachIllustratorData(loadDocument(builtPage({ entries, mediaBox: '0 0 300 200' })), model);
      };
      expect(attach).toThrow(ValidationError);
      expect(attach).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-page-size' }));
    });
  });

  it('judges a miter limit at ten fractional digits, since no page is drawn', () => {
    // 1.4142135624 and 1.41421356237, each the double nearest the decimal, as a quotient of exact integers is rounded once.
    const tenDigits = 14_142_135_624 / 1e10;
    const elevenDigits = 141_421_356_237 / 1e11;
    expect(attachIllustratorData(loadDocument(source), mitered(tenDigits)).digest).toHaveLength(16);
    const written = (): void => {
      writeIllustratorPdf(mitered(tenDigits));
    };
    expect(written).toThrow(ValidationError);
    expect(written).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-model' }));
    const refused = (): void => {
      attachIllustratorData(loadDocument(source), mitered(elevenDigits));
    };
    expect(refused).toThrow(ValidationError);
    expect(refused).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-model' }));
  });

  describe('a later call', () => {
    it('replaces the entry of an earlier call on the same document and deletes the streams that call added', () => {
      const document = loadDocument(source);
      attachIllustratorData(document, artwork('First'));
      const first = privateStreams(document);
      attachIllustratorData(document, artwork('Second'));
      const { full, incremental } = saves(document);
      expect(readIllustratorPdf(full).document).toStrictEqual(normalizeModel(artwork('Second')));
      expect(readIllustratorPdf(incremental).document).toStrictEqual(normalizeModel(artwork('Second')));
      const reloaded = loadDocument(full);
      expect(first.map(reference => reloaded.get(reference).kind)).toStrictEqual(first.map(() => 'null'));
    });

    it('leaves alone a stream of the earlier call that the caller deleted in between', () => {
      const document = loadDocument(source);
      attachIllustratorData(document, artwork('First'));
      const first = privateStreams(document);
      const [, deleted] = first;
      assert(deleted !== undefined);
      document.delete(deleted);
      attachIllustratorData(document, artwork('Second'));
      const { full } = saves(document);
      expect(readIllustratorPdf(full).document).toStrictEqual(normalizeModel(artwork('Second')));
      const reloaded = loadDocument(full);
      expect(first.map(reference => reloaded.get(reference).kind)).toStrictEqual(first.map(() => 'null'));
    });

    it('leaves alone an object of the earlier call that the caller set to a dictionary in between', () => {
      const document = loadDocument(source);
      attachIllustratorData(document, artwork('First'));
      const metaData = privateEntries(document).get(key('AIMetaData'));
      assert(metaData?.kind === 'reference');
      const mine = pdfDictionary(new PdfDictionaryEntries([[key('Mine'), pdfInteger(1)]]));
      document.set(metaData, mine);
      attachIllustratorData(document, artwork('Second'));
      expect(document.get(metaData)).toStrictEqual(mine);
      const { full } = saves(document);
      expect(readIllustratorPdf(full).document).toStrictEqual(normalizeModel(artwork('Second')));
      expect(loadDocument(full).get(metaData)).toStrictEqual(mine);
    });

    it('replaces the Illustrator entry of a document saved and loaded again, keeping the earlier copy’s objects', () => {
      const once = attached(artwork('First')).full;
      const earlier = privateStreams(loadDocument(once));
      const { full } = attached(artwork('Second'), undefined, once);
      expect(readIllustratorPdf(full).document).toStrictEqual(normalizeModel(artwork('Second')));
      const reloaded = loadDocument(full);
      expect(earlier.map(reference => reloaded.get(reference).kind)).toStrictEqual(earlier.map(() => 'stream'));
    });
  });

  describe('an earlier Illustrator entry in the source file', () => {
    const image = streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', '\u0080');
    const sources = [
      {
        case: 'whose Private names the page’s image XObject',
        pdf: builtPage({
          entries:
            '/Resources<</XObject<</Im1 5 0 R>>>>/PieceInfo<</Illustrator<</LastModified(D:20250101000000Z)/Private 6 0 R>>>>/LastModified(D:20250101000000Z)',
          objects: [
            { number: 5, body: image },
            { number: 6, body: '<</AIMetaData 5 0 R/AIPrivateData1 5 0 R>>' },
          ],
        }),
        named: [5],
      },
      {
        case: 'whose Private names an object stream that holds the page’s resources',
        pdf: builtPage({
          entries: '/Resources 8 0 R/PieceInfo<</Illustrator<</LastModified(D:20250101000000Z)/Private 6 0 R>>>>/LastModified(D:20250101000000Z)',
          objects: [
            { number: 5, body: image },
            { number: 6, body: '<</AIPrivateData1 7 0 R>>' },
          ],
          objectStreams: [{ number: 7, members: [{ number: 8, body: '<</XObject<</Im1 5 0 R>>>>' }] }],
        }),
        named: [7, 8],
      },
      {
        case: 'whose Private names a missing object',
        pdf: builtPage({ entries: '/PieceInfo<</Illustrator<</Private<</AIPrivateData1 99 0 R>>>>>>', objects: [] }),
        named: [],
      },
      {
        case: 'whose Private names one stream under two keys',
        pdf: builtPage({
          entries: '/PieceInfo<</Illustrator<</Private<</AIPrivateData1 5 0 R/AIPrivateData2 5 0 R>>>>>>',
          objects: [{ number: 5, body: image }],
        }),
        named: [5],
      },
    ];

    it.each(sources)('replaces one $case, deleting nothing the file holds', ({ pdf, named }) => {
      const before = loadDocument(pdf);
      const { full, incremental } = attached(asciiArtwork, undefined, pdf);
      for (const saved of [full, incremental]) {
        expect(readIllustratorPdf(saved).document).toStrictEqual(normalizeModel(asciiArtwork));
        const after = loadDocument(saved);
        expect(after.page(0).resourcesEntry().value).toStrictEqual(before.page(0).resourcesEntry().value);
        expect(after.page(0).resources()).toStrictEqual(before.page(0).resources());
        expect(
          after
            .page(0)
            .contentStreams()
            .streams.map(stream => stream.data),
        ).toStrictEqual(
          before
            .page(0)
            .contentStreams()
            .streams.map(stream => stream.data),
        );
        expect(named.map(objectNumber => after.get({ kind: 'reference', objectNumber, generation: 0 }))).toStrictEqual(
          named.map(objectNumber => before.get({ kind: 'reference', objectNumber, generation: 0 })),
        );
      }
    });
  });

  // ISO 32000-1:2008, 7.3.10: a reference to an object that does not exist is null, so either PieceInfo is absent.
  it.each([
    { case: 'a null PieceInfo', entries: '/PieceInfo null' },
    { case: 'a PieceInfo that names a missing object', entries: '/PieceInfo 99 0 R' },
  ])('writes a direct PieceInfo in place of $case', ({ entries }) => {
    const { full, incremental } = attached(asciiArtwork, undefined, builtPage({ entries }));
    for (const saved of [full, incremental]) {
      expect(readIllustratorPdf(saved).document).toStrictEqual(normalizeModel(asciiArtwork));
      const pieceInfo = pageEntries(loadDocument(saved)).get(key('PieceInfo'));
      assert(pieceInfo?.kind === 'dictionary');
      expect(names(pieceInfo.entries)).toStrictEqual(['Illustrator']);
    }
  });

  describe('other applications’ entries', () => {
    const other = '/OtherApp<</LastModified(D:20250101000000Z)/Private 7 0 R>>';
    const privateObject = { number: 7, body: '<</Data 1>>' };
    it('keeps them in a direct PieceInfo', () => {
      const pdf = builtPage({ entries: `/PieceInfo<<${other}>>/LastModified(D:20250101000000Z)`, objects: [privateObject] });
      const before = loadDocument(pdf);
      const expected = dictionaryEntries(before, pageEntries(before).get(key('PieceInfo'))).get(key('OtherApp'));
      for (const saved of [attached(asciiArtwork, undefined, pdf).full, attached(asciiArtwork, undefined, pdf).incremental]) {
        const after = loadDocument(saved);
        const pieces = dictionaryEntries(after, pageEntries(after).get(key('PieceInfo')));
        expect(names(pieces)).toStrictEqual(['OtherApp', 'Illustrator']);
        expect(pieces.get(key('OtherApp'))).toStrictEqual(expected);
      }
    });

    it('keeps them in an indirect PieceInfo, which keeps its object number', () => {
      const pdf = builtPage({ entries: '/PieceInfo 6 0 R/LastModified(D:20250101000000Z)', objects: [{ number: 6, body: `<<${other}>>` }, privateObject] });
      const before = loadDocument(pdf);
      const expected = dictionaryEntries(before, pageEntries(before).get(key('PieceInfo'))).get(key('OtherApp'));
      for (const saved of [attached(asciiArtwork, undefined, pdf).full, attached(asciiArtwork, undefined, pdf).incremental]) {
        const after = loadDocument(saved);
        const written = pageEntries(after).get(key('PieceInfo'));
        expect(written).toStrictEqual({ kind: 'reference', objectNumber: 6, generation: 0 });
        const pieces = dictionaryEntries(after, written);
        expect(names(pieces)).toStrictEqual(['OtherApp', 'Illustrator']);
        expect(pieces.get(key('OtherApp'))).toStrictEqual(expected);
        expect(readIllustratorPdf(saved).document).toStrictEqual(normalizeModel(asciiArtwork));
      }
    });
  });

  describe('the digest', () => {
    it('is 16 bytes that a fixed model gives', () => {
      const { digest } = attachIllustratorData(loadDocument(source), artwork());
      expect(digest).toHaveLength(16);
      expect(digest.toHex()).toBe('2a6a278eca45c84510ae520dc2f532b5');
    });

    it('is the same at every level and for samples given as arrays or as image planes', () => {
      const planes = design(plane(designSamples, 2, 2, 4));
      expect([digestOf(artwork(), { level: 0 }), digestOf(artwork(), { level: 9 }), digestOf(artwork('Design', planes))]).toStrictEqual([
        digestOf(artwork()),
        digestOf(artwork()),
        digestOf(artwork()),
      ]);
    });

    it('changes with the colour of one gradient stop, which only the setup section holds', () => {
      expect(digestOf(shadedArtwork({ kind: 'spot', spot: cut, tint: 0.6 }))).not.toBe(digestOf(shadedArtwork()));
      expect(digestOf(shadedArtwork({ kind: 'spot', spot: cut, tint: 0.5 }))).toBe(digestOf(shadedArtwork()));
    });

    it('changes with whether a shown layer prints', () => {
      const [design, ...rest] = artwork().layers;
      assert(design !== undefined);
      expect(digestOf({ ...artwork(), layers: [{ ...design, printable: false }, ...rest] })).not.toBe(digestOf(artwork()));
      expect(digestOf({ ...artwork(), layers: [{ ...design, printable: true }, ...rest] })).toBe(digestOf(artwork()));
    });

    it('changes with one raster sample, one coordinate or the creator', () => {
      const changed = Uint8Array.from(designSamples);
      changed[5] = 181;
      const digests = [
        digestOf(artwork()),
        digestOf(artwork('Design', design(changed))),
        digestOf(artwork('Design', design(), 21)),
        digestOf(artwork(), { creator: 'Adobe Illustrator(R) 24.0' }),
      ];
      expect(new Set(digests).size).toBe(4);
    });
  });

  describe('the level', () => {
    it('stores every deflate block at level 0 and compresses them by default, reading back the same at 1 and 9', () => {
      const stored = storedBlockData(payload(attached(artwork(), { level: 0 }).full));
      expect(stored).toBeDefined();
      expect(storedBlockData(payload(attached(artwork()).full))).toBeUndefined();
      for (const level of [1, 9] as const) {
        const read = readIllustratorPdf(attached(artwork(), { level }).full);
        expect(read.document).toStrictEqual(normalizeModel(artwork()));
        expect(read.native).toStrictEqual(readIllustratorPdf(attached(artwork()).full).native);
      }
    });

    it('keeps the run of a plane the caller gives, at level 0 too', () => {
      const given = plane(designSamples, 2, 2, 4);
      const run = contiguousStreamBytes(joinFlateRuns([given.run]));
      // RFC 1950, 2.2 and 8: two header bytes before the run's deflate blocks, and the empty final block and Adler-32 that joinFlateRuns writes after them.
      const blocks = run.subarray(2, run.length - 6);
      const zlib = payload(attached(artwork('Design', design(given)), { level: 0 }).full);
      expect(storedBlockData(run)).toBeUndefined();
      expect(contains(zlib, blocks)).toBe(true);
      expect(readIllustratorPdf(attached(artwork('Design', design(given)), { level: 0 }).full).document).toStrictEqual(normalizeModel(artwork()));
    });
  });

  it('ignores option keys it does not know', () => {
    const options = { level: 6, compression: 'zstandard', fractionDigits: 2 } as const;
    expect(attachIllustratorData(loadDocument(source), artwork(), options).digest).toStrictEqual(attachIllustratorData(loadDocument(source), artwork()).digest);
  });

  describe('properties', () => {
    it('reads back every generated one-artboard model after a full save', async () => {
      const point = fc.tuple(real(0, 100), real(0, 100));
      const spot: SpotColor = { name: 'Cut', alternate: { space: 'cmyk', components: [0, 1, 0, 0] } };
      const path = fc
        .tuple(point, fc.array(point, { minLength: 1, maxLength: 3 }), fc.tuple(real(0, 1), real(0, 1), real(0, 1), real(0, 1)), fc.boolean())
        .map(([start, points, components, spotted]): Item => ({
          kind: 'path',
          geometry: { subpaths: [{ start, segments: points.map(to => ({ kind: 'line', to })) }] },
          ...(spotted ? { stroke: { paint: { kind: 'spot', spot }, width: 1 } } : { fill: { paint: { kind: 'process', cmyk: components } } }),
        }));
      const raster = fc.tuple(fc.integer({ min: 1, max: 3 }), fc.integer({ min: 1, max: 3 })).chain(([width, height]) =>
        fc
          .tuple(
            fc.uint8Array({ minLength: width * height * 4, maxLength: width * height * 4 }),
            fc.uint8Array({ minLength: width * height, maxLength: width * height }),
          )
          .map(([samples, alpha]): Item => ({
            kind: 'raster',
            width,
            height,
            bounds: { x: 10, y: 10, width: width * 4, height: height * 4 },
            color: { space: 'cmyk', samples },
            alpha,
          })),
      );
      const model = fc
        .tuple(real(100, 400), real(100, 400), fc.array(fc.array(fc.oneof(path, raster), { maxLength: 3 }), { minLength: 1, maxLength: 3 }))
        .map(([width, height, layers]): IllustratorDocument => ({
          artboards: [{ width, height }],
          lastModified: date,
          layers: layers.map((items, index) => ({ name: `Layer ${String(index)}`, items })),
        }));
      await fc.assert(
        fc.property(model, generated => {
          const [artboard] = generated.artboards;
          assert(artboard !== undefined && typeof artboard.width === 'number' && typeof artboard.height === 'number');
          const document = createDocument();
          document.addPage({ mediaBox: rect(pt(0), pt(0), pt(artboard.width), pt(artboard.height)) });
          const loaded = loadDocument(document.save().toBytes());
          attachIllustratorData(loaded, generated);
          expect(readIllustratorPdf(loaded.save({ mode: 'full' }).toBytes()).document).toStrictEqual(normalizeModel(generated));
        }),
      );
    });
  });
});
