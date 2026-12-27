import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { ConversionReport, ConvertToCmykOptions } from './convertToCmyk.ts';

import { describe, expect, it } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB2014.icc?icc-bytes';
import syntheticCmykBytes from '../../../../tests/fixtures/icc/synthetic-cmyk.icc?icc-bytes';
import { pdfDate } from '../date/pdfDate.ts';
import { createBudget } from '../document/budget.ts';
import { internalsOf, withDocumentOperation } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { InvalidProfileError } from '../error/invalidProfileError.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { ValidationError } from '../error/validationError.ts';
import { decodedData as decodedDataRaw } from '../filter/readStream.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { createPdfFunction } from '../function/pdfFunction.ts';
import { parseIccProfile } from '../icc/iccProfile.ts';
import { listColorants } from '../inspect/colorants/listColorants.ts';
import { listFonts } from '../inspect/fonts/listFonts.ts';
import { pt } from '../length/length.ts';
import { PdfDictionaryEntries, pdfArray, pdfDictionary, pdfInteger, pdfLiteralString, pdfName, pdfReal, pdfReference } from '../object/pdfObject.ts';
import { writeGtsPdfxOutputIntent } from '../pdfx/writeOutputIntent.ts';
import { renderPage } from '../render/renderPage.ts';
import { serializeObject } from '../serialize/serializeObject.ts';
import { comparison } from '../testing/byteComparison.ts';
import { gammaCurveTag, iccProfileBytes, parametricCurveTag, rgbProfileWithCurve, withMalformedCopyright } from '../testing/iccProfileBytes.ts';
import { inOperationOf } from '../testing/inOperation.ts';
import { buildPdf, latin1Text, streamBody } from '../testing/pdfBuilder.ts';

import { convertTransparencyGroups as convertTransparencyGroupsRaw } from './convertGroups.ts';
import { convertToCmyk } from './convertToCmyk.ts';
import { MeshBitReader } from './meshBits.ts';
import { MeshBitWriter } from './meshBitWriter.ts';
import { carrierScanBudget, scanPaint as scanPaintRaw } from './paintScan.ts';

const decodedData = inOperationOf(decodedDataRaw);
const convertTransparencyGroups = inOperationOf(convertTransparencyGroupsRaw);
const scanPaint = inOperationOf(scanPaintRaw);

const pageWithResources = (resources: string, content: string, objects: ReadonlyArray<TestObject>): LoadedDocument =>
  loadDocument(
    buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<<${resources}>>/Contents 4 0 R>>` },
          { number: 4, body: streamBody('', content) },
          ...objects,
        ],
      },
    ]).bytes,
  );

const converted = (resources: string, content: string, objects: ReadonlyArray<TestObject>) => {
  const document = pageWithResources(resources, content, objects);
  const report = convertToCmyk(document, {
    sourceRgbProfile: srgbBytes,
    outputProfile: fograBytes,
    outputIntent: { outputConditionIdentifier: 'FOGRA28' },
  });
  return { report, document };
};

const convert = (resources: string, content: string, objects: ReadonlyArray<TestObject>) => {
  const { report } = converted(resources, content, objects);
  return { shadings: report.shadings.shadings, meshes: report.meshes.meshes, separations: report.spots.separations };
};

const convertRgbImage = (data: Uint8Array, entries: string) =>
  converted('/XObject<</Im 5 0 R>>', '/Im Do', [
    { number: 5, body: streamBody(`/Type/XObject/Subtype/Image/Width 2/Height 1/BitsPerComponent 8/ColorSpace/DeviceRGB${entries}`, latin1Text(data)) },
  ]).report.images;

describe('RGB image sample length', () => {
  it.each([
    { filter: 'unfiltered', encode: (bytes: Uint8Array) => bytes, entries: '', prefix: [] },
    { filter: 'Flate', encode: deflateZlib, entries: '/Filter/FlateDecode', prefix: [] },
    {
      filter: 'Flate with PNG prediction',
      encode: deflateZlib,
      entries: '/Filter/FlateDecode/DecodeParms<</Predictor 15/Colors 3/Columns 2>>',
      prefix: [0],
    },
  ])('accepts exactly one $filter row and refuses one excess sample byte', ({ encode, entries, prefix }) => {
    const row = [...prefix, 0, 30, 90, 255, 128, 64];
    expect(convertRgbImage(encode(Uint8Array.from(row)), entries)).toStrictEqual({ converted: 1, keptRgbImages: [] });
    const convertOverlong = () => convertRgbImage(encode(Uint8Array.of(...row, ...prefix, 0)), entries);
    expect(convertOverlong).toThrow(ValidationError);
    expect(convertOverlong).toThrow(expect.objectContaining({ reason: 'color-space' }));
  });

  it('stops inflating at the first excess sample byte', () => {
    // The stored block declares eight bytes but has only seven, so reading one more byte would report a truncated block.
    const data = Uint8Array.of(0x78, 0x01, 0x01, 8, 0, 247, 255, 0, 30, 90, 255, 128, 64, 0);
    const run = () => convertRgbImage(data, '/Filter/FlateDecode');
    expect(run).toThrow(ValidationError);
    expect(run).toThrow(expect.objectContaining({ reason: 'color-space' }));
  });
});

const axial = (functionObjects: ReadonlyArray<TestObject>) =>
  convert('/Shading<</Sh 5 0 R>>', '/Sh sh', [
    { number: 5, body: '<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 100 0]/Function 6 0 R>>' },
    ...functionObjects,
  ]);

// Each vertex is an 8-bit flag, x, y and t.
const triangle = String.fromCodePoint(0, 0, 0, 0, 0, 100, 0, 128, 0, 0, 100, 255);

// A one-input exponential function from C0 to C1.
const exponential = (c0: string, c1: string): string => `<</FunctionType 2/Domain[0 1]/C0[${c0}]/C1[${c1}]/N 1>>`;

describe('resources in a shading pattern graphics state', () => {
  const rgbTint = exponential('1 1 1', '1 0 0');
  const shading = `/Shading<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 1 0]/Function${exponential('0', '1')}>>`;
  const type3 =
    '/Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/CharProcs<</A 9 0 R>>/Encoding<</Differences[65/A]>>/FirstChar 65/LastChar 65/Widths[1]';
  const colorSpaces = `/ColorSpace<</Tint[/Separation/Ink/DeviceRGB${rgbTint}]/Palette[/Indexed/DeviceRGB 0<ff8040>]>>`;
  const objects = (type: string): ReadonlyArray<TestObject> => [
    { number: 5, body: `<</PatternType ${type}${shading}/ExtGState<</Font[6 0 R 1]/SMask<</S/Luminosity/G 7 0 R>>>>>>` },
    { number: 6, body: `<<${type3}/Resources<<${colorSpaces}>>>>` },
    {
      number: 7,
      body: streamBody(
        `/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Group<</S/Transparency/CS/DeviceGray>>/Resources<</ColorSpace<</MaskTint[/Separation/MaskInk/DeviceRGB${rgbTint}]>>/XObject<</Indexed 10 0 R/Spot 11 0 R>>>>`,
        '0.3 g 0 0 10 10 re f',
      ),
    },
    { number: 8, body: '2' },
    { number: 9, body: streamBody('', '1 0 d0 1 0 0 rg 0 0 1 1 re f') },
    { number: 10, body: streamBody('/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace[/Indexed/DeviceRGB 0<ff8040>]', '\0') },
    { number: 11, body: streamBody(`/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace[/Separation/MaskInk/DeviceRGB${rgbTint}]`, '\0') },
  ];
  const resources = '/Pattern<</P 5 0 R>>';

  it('lists a font and colorants reachable only through the pattern as resources', () => {
    const document = pageWithResources(resources, '', objects('2'));
    expect(listFonts(document).fonts.map(font => ({ reference: font.reference, pages: font.pages, shownOn: font.shownOn }))).toStrictEqual([
      { reference: pdfReference(6, 0), pages: [0], shownOn: [] },
    ]);
    expect(
      listColorants(document).flatMap(page => page.colorants.map(({ name, declared, painted, selected }) => ({ name, declared, painted, selected }))),
    ).toStrictEqual(['Ink', 'MaskInk'].map(name => ({ name: pdfName(name).bytes, declared: ['resources'], painted: [], selected: [] })));
  });

  it.each(['2', '8 0 R'])('converts the glyph, its font resources and the images in the mask of shading pattern type %s', type => {
    const { report } = converted(resources, '/Pattern cs /P scn 0 0 5 5 re f', objects(type));
    expect({ glyphs: report.otherCarriers.glyphs, indexed: report.indexed.indexed, separations: report.spots.separations }).toStrictEqual({
      glyphs: 1,
      indexed: 2,
      separations: 2,
    });
  });

  it('does not follow a state entry on another pattern type', () => {
    const { report } = converted(resources, '', objects('1'));
    expect({ glyphs: report.otherCarriers.glyphs, indexed: report.indexed.indexed, separations: report.spots.separations }).toStrictEqual({
      glyphs: 0,
      indexed: 0,
      separations: 0,
    });
  });

  it('plans the glyph once when many pattern names share one graphics state', () => {
    const options = { sourceRgbProfile: parseIccProfile(srgbBytes), outputProfile: parseIccProfile(fograBytes) };
    const scan = (aliases: number, limit: number) => {
      const names = Array.from({ length: aliases }, (_, index) => `/P${String(index)} ${String(20 + index)} 0 R`).join('');
      const patterns = Array.from({ length: aliases }, (_, index) => ({ number: 20 + index, body: `<</PatternType 2${shading}/ExtGState 12 0 R>>` }));
      const document = pageWithResources(`/Pattern<<${names}>>`, '', [...objects('2'), { number: 12, body: '<</Font[6 0 R 1]>>' }, ...patterns]);
      return scanPaint(document, options, carrierScanBudget(limit));
    };
    const { budget } = scan(1, Number.MAX_SAFE_INTEGER);
    const plan = scan(32, budget.used);
    expect(plan.carriers.map(carrier => carrier.reference)).toStrictEqual([pdfReference(9, 0)]);
    expect(plan.budget.used).toBe(budget.used);
    const pastLimit = () => scan(32, budget.used - 1);
    expect(pastLimit).toThrow(ResourceLimitError);
    expect(pastLimit).toThrow(expect.objectContaining({ reason: 'max-carrier-scan-steps' }));
    expect(pastLimit).toThrow(expect.objectContaining({ code: 'resource-limit' }));
  });
});

describe('function dictionaries with indirect entries', () => {
  it('converts an axial shading whose exponential function has indirect entries', () => {
    expect(
      axial([
        { number: 6, body: '<</FunctionType 7 0 R/Domain 8 0 R/C0 9 0 R/C1[1 10 0 R 1]/N 7 0 R>>' },
        { number: 7, body: '2' },
        { number: 8, body: '[0 1]' },
        { number: 9, body: '[0 0 0]' },
        { number: 10, body: '0.5' },
      ]),
    ).toStrictEqual({ shadings: 1, meshes: 0, separations: 0 });
  });

  it('converts an axial stitching function with an indirect Functions array', () => {
    expect(
      axial([
        { number: 6, body: '<</FunctionType 3/Domain[0 1]/Functions 7 0 R/Bounds 10 0 R/Encode[0 1 0 1]>>' },
        { number: 7, body: '[8 0 R 9 0 R]' },
        { number: 8, body: '<</FunctionType 2/Domain[0 1]/C0[1 0 0]/C1[0 1 0]/N 1>>' },
        { number: 9, body: '<</FunctionType 2/Domain[0 1]/C0[0 1 0]/C1[0 0 1]/N 1>>' },
        { number: 10, body: '[0.5]' },
      ]),
    ).toStrictEqual({ shadings: 1, meshes: 0, separations: 0 });
  });

  it('converts a parametric mesh whose stitched subfunction has an indirect Domain', () => {
    expect(
      convert('/Shading<</Sh 5 0 R>>', '/Sh sh', [
        {
          number: 5,
          body: streamBody(
            '/ShadingType 4/ColorSpace/DeviceRGB/BitsPerCoordinate 8/BitsPerComponent 8/BitsPerFlag 8/Decode[0 100 0 100 0 1]/Function 6 0 R',
            triangle,
          ),
        },
        { number: 6, body: '<</FunctionType 3/Domain[0 1]/Functions[7 0 R 8 0 R]/Bounds[0.5]/Encode[0 1 0 1]>>' },
        { number: 7, body: '<</FunctionType 2/Domain 9 0 R/C0[1 0 0]/C1[0 1 0]/N 1>>' },
        { number: 8, body: '<</FunctionType 2/Domain[0 1]/C0[0 1 0]/C1[0 0 1]/N 1>>' },
        { number: 9, body: '[0 1]' },
      ]),
    ).toStrictEqual({ shadings: 0, meshes: 1, separations: 0 });
  });

  it('converts a Separation whose tint transform has an indirect Domain', () => {
    expect(
      convert('/ColorSpace<</CS0[/Separation/Spot/DeviceRGB 6 0 R]>>', '/CS0 cs 1 scn 0 0 10 10 re f', [
        { number: 6, body: '<</FunctionType 2/Domain 7 0 R/C0[1 1 1]/C1[1 0 0]/N 1>>' },
        { number: 7, body: '[0 1]' },
      ]),
    ).toStrictEqual({ shadings: 0, meshes: 0, separations: 1 });
  });
});

describe('nested stitching functions', () => {
  it('converts an axial stitching function whose subfunctions stitch indirect functions', () => {
    expect(
      axial([
        { number: 6, body: '<</FunctionType 3/Domain[0 1]/Functions[7 0 R 8 0 R]/Bounds[0.5]/Encode[0 1 0 1]>>' },
        { number: 7, body: '<</FunctionType 3/Domain[0 1]/Functions[9 0 R 10 0 R]/Bounds[0.5]/Encode[0 1 0 1]>>' },
        { number: 8, body: '<</FunctionType 3/Domain 11 0 R/Functions[10 0 R 9 0 R]/Bounds[0.5]/Encode[0 1 0 1]>>' },
        { number: 9, body: '<</FunctionType 2/Domain[0 1]/C0[1 0 0]/C1[0 1 0]/N 1>>' },
        { number: 10, body: '<</FunctionType 2/Domain[0 1]/C0[0 1 0]/C1[0 0 1]/N 12 0 R>>' },
        { number: 11, body: '[0 1]' },
        { number: 12, body: '1' },
      ]),
    ).toStrictEqual({ shadings: 1, meshes: 0, separations: 0 });
  });
});

// Objects 7 to levels + 6 are stitching functions that each refer four times to the object below, and object 6 is a Type 2 function.
const sharedChain = (levels: number, outputs: number): Array<TestObject> => [
  { number: 6, body: `<</FunctionType 2/Domain[0 1]/C0[${' 0'.repeat(outputs)}]/C1[${' 1'.repeat(outputs)}]/N 1>>` },
  ...Array.from({ length: levels }, (_, index) => {
    const below = `${String(index + 6)} 0 R`;
    return {
      number: index + 7,
      body: `<</FunctionType 3/Domain[0 1]/Functions[${below} ${below} ${below} ${below}]/Bounds[0.25 0.5 0.75]/Encode[0 1 0 1 0 1 0 1]>>`,
    };
  }),
];

describe('shared function subtrees', () => {
  it('converts an axial shading whose Function array shares one deep stitching graph', () => {
    const shading = { number: 5, body: '<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 100 0]/Function[22 0 R 22 0 R 22 0 R]>>' };
    expect(convert('/Shading<</Sh 5 0 R>>', '/Sh sh', [shading, ...sharedChain(16, 1)])).toStrictEqual({ shadings: 1, meshes: 0, separations: 0 });
  });

  it('converts an axial stitching function whose subfunctions share one deep stitching graph', () => {
    const shading = { number: 5, body: '<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 100 0]/Function 22 0 R>>' };
    expect(convert('/Shading<</Sh 5 0 R>>', '/Sh sh', [shading, ...sharedChain(16, 3)])).toStrictEqual({ shadings: 1, meshes: 0, separations: 0 });
  });
});

// The converted content of a page that fills with `color` in an ICCBased RGB space of `profile`.
const convertedIccContent = (profile: Uint8Array, color: string): string => {
  const { document } = converted('/ColorSpace<</CS0[/ICCBased 5 0 R]>>', `/CS0 cs ${color} sc 0 0 10 10 re f`, [
    { number: 5, body: streamBody('/N 3', latin1Text(profile)) },
  ]);
  const internals = internalsOf(document);
  const page = document.get(pdfReference(3, 0));
  const content = page.kind === 'dictionary' ? internals?.objects.deref(page.entries.get(pdfName('Contents').bytes)) : undefined;
  if (internals === undefined || content?.kind !== 'stream') {
    throw new Error('the page has no content stream');
  }
  const decoded = decodedData(internals, content);
  if (typeof decoded === 'string') {
    throw new TypeError(decoded);
  }
  return latin1Text(decoded);
};

describe('colours in an ICCBased space', () => {
  it('converts through a profile with a malformed copyright tag as through the sound profile', () => {
    const content = convertedIccContent(withMalformedCopyright(srgbBytes), '1 0.5 0.25');
    expect(content).toMatch(/^\/DeviceCMYK cs (?:[\d.]+ ){4}sc 0 0 10 10 re f/u);
    expect(content).toBe(convertedIccContent(srgbBytes, '1 0.5 0.25'));
  });

  // ICC.1:2022, 10.18, Table 68: type 3 with g = 2, a = 1, b = -0.25 and d = 0.125 gives (x - 0.25)², 0 where x - 0.25 is negative, so these components are 0.0625, 0.25 and 0 in linear light.
  it('converts through a parametric curve whose power takes a negative base', () => {
    const curve = parametricCurveTag(3, [2, 1, -0.25, 0.5, 0.125]);
    expect(convertedIccContent(rgbProfileWithCurve(curve), '0.5 0.75 0.1875')).toBe(
      convertedIccContent(rgbProfileWithCurve(gammaCurveTag(1)), '0.0625 0.25 0'),
    );
  });
});

// Object numbers 6 to 12 that are still in use after converting, saving and loading again.
const remainingFunctionObjects = (resources: string, content: string, objects: ReadonlyArray<TestObject>): Array<number> => {
  const saved = converted(resources, content, objects).document.save().toBytes();
  const reloaded = loadDocument(saved);
  return [6, 7, 8, 9, 10, 11, 12].filter(number => reloaded.get(pdfReference(number, 0)).kind !== 'null');
};

// A stitching function whose Functions entry is an indirect array, with a nested stitching child, a shared grandchild and an indirect exponent.
const stitchedGraph = (outputs: string): Array<TestObject> => [
  { number: 6, body: '<</FunctionType 3/Domain[0 1]/Functions 7 0 R/Bounds[0.5]/Encode[0 1 0 1]>>' },
  { number: 7, body: '[8 0 R 9 0 R]' },
  { number: 8, body: '<</FunctionType 3/Domain[0 1]/Functions 10 0 R/Bounds[0.5]/Encode[0 1 0 1]>>' },
  { number: 9, body: `<</FunctionType 2/Domain[0 1]/C0[${outputs}]/C1[${outputs}]/N 11 0 R>>` },
  { number: 10, body: '[9 0 R 12 0 R]' },
  { number: 11, body: '1' },
  { number: 12, body: `<</FunctionType 2/Domain[0 1]/C0[${outputs}]/C1[${outputs}]/N 1>>` },
];

// The number of subfunctions the function of the converted shading that `shadings` holds has, or undefined when it is not a stitching function.
const subfunctions = (document: LoadedDocument, shadings: PdfObject | undefined): number | undefined => {
  const shading = shadings?.kind === 'dictionary' ? resolved(document, shadings.entries.get(pdfName('Sh').bytes)) : undefined;
  const dictionary = shading?.kind === 'stream' ? shading.dictionary : shading?.kind === 'dictionary' ? shading.entries : undefined;
  const written = resolved(document, dictionary?.get(pdfName('Function').bytes));
  const functions = written?.kind === 'dictionary' ? resolved(document, written.entries.get(pdfName('Functions').bytes)) : undefined;
  return functions?.kind === 'array' ? functions.items.length : undefined;
};

// ISO 32000-1:2008, 7.10.4: a stitching function selects its subfunctions at its Bounds, so one kept as it is keeps a step there exact.
describe('a stitching function with an indirect FunctionType', () => {
  const step: ReadonlyArray<TestObject> = [
    { number: 6, body: '<</FunctionType 7 0 R/Domain[0 1]/Functions[8 0 R 9 0 R]/Bounds[0.5]/Encode[0 1 0 1]>>' },
    { number: 7, body: '3' },
    { number: 8, body: '<</FunctionType 2/Domain[0 1]/C0[1 0 0]/C1[1 0 0]/N 1>>' },
    { number: 9, body: '<</FunctionType 2/Domain[0 1]/C0[0 0 1]/C1[0 0 1]/N 1>>' },
  ];
  const axialStep = { number: 5, body: '<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 10 0]/Function 6 0 R>>' };
  const meshStep = {
    number: 5,
    body: streamBody(
      '/ShadingType 4/ColorSpace/DeviceRGB/BitsPerCoordinate 8/BitsPerComponent 8/BitsPerFlag 8/Decode[0 100 0 100 0 1]/Function 6 0 R',
      triangle,
    ),
  };
  const group = streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Group<</S/Transparency/CS/DeviceRGB>>/Resources<</Shading<</Sh 5 0 R>>>>', '/Sh sh');
  const mask = { resources: '/ExtGState<</GS<</SMask<</S/Luminosity/G 10 0 R>>>>>>', content: '/GS gs 1 0 0 rg 0 0 10 10 re f' };

  it.each([
    ['an axial shading', axialStep],
    ['a mesh', meshStep],
  ])('stays a stitching function in %s', (_, shading) => {
    const { document } = converted('/Shading<</Sh 5 0 R>>', '/Sh sh', [shading, ...step]);
    expect(subfunctions(document, resolved(document, document.page(0).resources().get(pdfName('Shading').bytes)))).toBe(2);
  });

  it('stays a stitching function in a shading of a luminosity mask', () => {
    const { document } = converted(mask.resources, mask.content, [axialStep, ...step, { number: 10, body: group }]);
    const form = document.get(pdfReference(10, 0));
    const resources = form.kind === 'stream' ? resolved(document, form.dictionary.get(pdfName('Resources').bytes)) : undefined;
    expect(subfunctions(document, resources?.kind === 'dictionary' ? resolved(document, resources.entries.get(pdfName('Shading').bytes)) : undefined)).toBe(2);
  });
});

describe('replaced function objects', () => {
  it('deletes every object of an axial shading function graph', () => {
    const shading = { number: 5, body: '<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 100 0]/Function 6 0 R>>' };
    expect(remainingFunctionObjects('/Shading<</Sh 5 0 R>>', '/Sh sh', [shading, ...stitchedGraph('1 0 0')])).toStrictEqual([]);
  });

  it('deletes every object of a parametric mesh function graph', () => {
    const shading = {
      number: 5,
      body: streamBody(
        '/ShadingType 4/ColorSpace/DeviceRGB/BitsPerCoordinate 8/BitsPerComponent 8/BitsPerFlag 8/Decode[0 100 0 100 0 1]/Function 6 0 R',
        triangle,
      ),
    };
    expect(remainingFunctionObjects('/Shading<</Sh 5 0 R>>', '/Sh sh', [shading, ...stitchedGraph('0 1 0')])).toStrictEqual([]);
  });

  it('deletes every object of a Separation tint transform graph', () => {
    expect(
      remainingFunctionObjects('/ColorSpace<</CS0[/Separation/Spot/DeviceRGB 6 0 R]>>', '/CS0 cs 1 scn 0 0 10 10 re f', stitchedGraph('0 0 1')),
    ).toStrictEqual([]);
  });
});

interface TestPage {
  readonly resources: string;
  readonly content: string;
}

// Page i is object 100 + 2i with its content stream in 101 + 2i, so fixtures number their own objects below 100.
const documentBytes = (pages: ReadonlyArray<TestPage>, objects: ReadonlyArray<TestObject>, catalog = ''): Uint8Array =>
  buildPdf([
    {
      xref: 'classic',
      trailer: `/Root 1 0 R/ID[<${'01'.repeat(16)}><${'02'.repeat(16)}>]`,
      objects: [
        { number: 1, body: `<</Type/Catalog/Pages 2 0 R${catalog}>>` },
        { number: 2, body: `<</Type/Pages/Kids[${pages.map((_, index) => `${String(100 + index * 2)} 0 R`).join(' ')}]/Count ${String(pages.length)}>>` },
        ...pages.flatMap(({ resources, content }, index) => [
          {
            number: 100 + index * 2,
            body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<<${resources}>>/Contents ${String(101 + index * 2)} 0 R>>`,
          },
          { number: 101 + index * 2, body: streamBody('', content) },
        ]),
        ...objects,
      ],
    },
  ]).bytes;

const cmykOptions = { sourceRgbProfile: srgbBytes, outputProfile: fograBytes, outputIntent: { outputConditionIdentifier: 'FOGRA28' } } as const;

interface Refusal {
  readonly error: unknown;
  readonly before: Uint8Array;
  readonly after: Uint8Array;
}

// The error a conversion throws, with the saved bytes from before the call and after its rollback.
const refusal = (document: LoadedDocument, options: ConvertToCmykOptions): Refusal => {
  const before = document.save().toBytes();
  try {
    convertToCmyk(document, options);
  } catch (error: unknown) {
    return { error, before, after: document.save().toBytes() };
  }
  throw new Error('the conversion was not refused');
};

const shadingPage = { resources: '/Shading<</Sh 5 0 R>>', content: '/Sh sh' };
const unpainted = { resources: '', content: '0 0 10 10 re f' };

const grayProfile = iccProfileBytes({ profileClass: 'mntr', colorSpace: 'GRAY', pcs: 'XYZ ', tags: [['kTRC', gammaCurveTag(2.2)]] });

// The report and the saved file of a DeviceRGB fill converted from `sourceRgbProfile`.
const convertedBy = (sourceRgbProfile: Uint8Array) => {
  const document = loadDocument(documentBytes([{ resources: '', content: '1 0.5 0.25 rg 0 0 10 10 re f' }], []));
  const { page } = convertToCmyk(document, { ...cmykOptions, sourceRgbProfile });
  return { page, saved: document.save().toBytes() };
};

describe('conversion options', () => {
  it.each([
    ['a CMYK', fograBytes],
    ['a Gray', grayProfile],
  ])('refuses %s source RGB profile and leaves the document unchanged', (_, sourceRgbProfile) => {
    const { error, before, after } = refusal(loadDocument(documentBytes([unpainted], [])), { ...cmykOptions, sourceRgbProfile });
    expect([error, after]).toStrictEqual([expect.any(ValidationError), before]);
    expect(error).toMatchObject({ reason: 'color-space' });
  });

  it('takes a source RGB profile whose copyright tag is malformed as the sound one', () => {
    const malformed = convertedBy(withMalformedCopyright(srgbBytes));
    expect(malformed).toStrictEqual(convertedBy(srgbBytes));
  });

  it('refuses an output profile whose copyright tag is malformed and leaves the document unchanged', () => {
    const { error, before, after } = refusal(loadDocument(documentBytes([unpainted], [])), {
      ...cmykOptions,
      outputProfile: withMalformedCopyright(fograBytes),
    });
    expect([error, after]).toStrictEqual([expect.any(InvalidProfileError), before]);
    expect(error).toMatchObject({ reason: 'bad-tag-data', tag: 'cprt' });
  });

  it('refuses an incremental save as a colour conversion, although the output intent is written first', () => {
    const { document } = converted('', '1 0 0 rg 0 0 10 10 re f', []);
    const save = () => document.save({ mode: 'incremental' });
    expect(save).toThrow(InvalidArgumentError);
    expect(save).toThrow(expect.objectContaining({ reason: 'color-conversion' }));
  });

  it('refuses a document with PieceInfo and leaves it unchanged', () => {
    const document = loadDocument(documentBytes([{ resources: '', content: '1 0 0 rg 0 0 10 10 re f' }], [], '/PieceInfo<</App<<>>>>'));
    const { error, before, after } = refusal(document, cmykOptions);
    expect([error, after]).toStrictEqual([expect.any(ValidationError), before]);
    expect(error).toMatchObject({ reason: 'application-data' });
  });

  // Object 20 is reachable but no page uses it, so only a walk of the whole document reads it.
  it.each([
    ['nothing', '0 0 10 10 re f', 1],
    ['a page', '1 0 0 rg 0 0 10 10 re f', 2],
    ['a page and a form', '1 0 0 rg 0 0 10 10 re f /Fm Do', 2],
  ])('reads the whole document once to check it and once to delete what it replaced when it converts %s', (_, content, expected) => {
    const read: Array<number> = [];
    const bytes = documentBytes(
      [{ resources: '/XObject<</Fm 5 0 R>>', content }],
      [
        { number: 5, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]', '0 1 0 rg 0 0 5 5 re f') },
        { number: 20, body: '<</Note(unused)>>' },
      ],
      '/Extra 20 0 R',
    );
    const document = loadDocument(bytes, {
      parsedObjectCacheBytes: 0,
      beforeRead: ({ objectNumber }) => {
        read.push(objectNumber);
      },
    });
    convertToCmyk(document, cmykOptions);
    expect(read.filter(number => number === 20)).toHaveLength(expected);
  });

  it('refuses to replace an existing output intent for another printing condition by default', () => {
    const document = loadDocument(documentBytes([unpainted], []));
    writeGtsPdfxOutputIntent(document, { outputProfile: syntheticCmykBytes, outputConditionIdentifier: 'Synthetic', info: 'Synthetic CMYK' });
    const { error, before, after } = refusal(loadDocument(document.save().toBytes()), cmykOptions);
    expect([error, comparison(after, before)]).toStrictEqual([expect.any(ValidationError), [before.byteLength, -1]]);
    expect(error).toMatchObject({ reason: 'output-intent-conflict' });
  });

  it('replaces an existing output intent for another printing condition when asked to', () => {
    const existing = loadDocument(documentBytes([unpainted], []));
    writeGtsPdfxOutputIntent(existing, { outputProfile: syntheticCmykBytes, outputConditionIdentifier: 'Synthetic', info: 'Synthetic CMYK' });
    const document = loadDocument(existing.save().toBytes());
    const report = convertToCmyk(document, { ...cmykOptions, outputIntent: { outputConditionIdentifier: 'FOGRA28', existing: 'replace' } });
    const reloaded = loadDocument(document.save().toBytes());
    const intents = reloaded.catalog().get(pdfName('OutputIntents').bytes);
    const intent = intents?.kind === 'array' && intents.items.length === 1 ? intents.items[0] : undefined;
    const entries = intent?.kind === 'reference' ? reloaded.get(intent) : intent;
    if (entries?.kind !== 'dictionary') {
      throw new Error('the reloaded catalog does not hold exactly one output intent');
    }
    expect([report.outputIntent.action, report.outputIntent.removedSubtypes]).toStrictEqual(['replaced', ['GTS_PDFX']]);
    expect(entries.entries.get(pdfName('OutputConditionIdentifier').bytes)).toStrictEqual(pdfLiteralString('FOGRA28'));
  });

  // ISO 15930-7:2010, 6.1 sets the PDF version a PDF/X-4 file declares, so only a conversion with pdfx options lowers the version, and only then are TrimBoxes added.
  it.each([
    ['omitted', undefined, [undefined, undefined, '%PDF-1.7', false]],
    ['false', false, [undefined, undefined, '%PDF-1.7', false]],
    [
      'options',
      { trapped: 'False', metadataDate: pdfDate({ year: 2026, month: 1, day: 1, hour: 0, minute: 0, second: 0, offset: 'Z' }) },
      [{ addedTrimBoxes: [0], removedArtBoxes: [], addedPageGroups: [] }, 'uuid', '%PDF-1.6', true],
    ],
  ] as const)('runs the PDF/X-4 page and metadata steps only when pdfx is given %s', (_, pdfx, expected) => {
    const document = loadDocument(documentBytes([unpainted], [], '/Version/1.7'));
    const report = convertToCmyk(document, pdfx === undefined ? cmykOptions : { ...cmykOptions, pdfx });
    const saved = document.save().toBytes();
    const reloaded = loadDocument(saved);
    const page = reloaded.get(reloaded.page(0).reference);
    expect([
      report.pageBoxes,
      report.metadata?.documentId.slice(0, 4),
      new TextDecoder('latin1').decode(saved.subarray(0, 8)),
      page.kind === 'dictionary' && page.entries.has(pdfName('TrimBox').bytes),
    ]).toStrictEqual(expected);
  });
});

// Object 9 holds FOGRA28L's bytes and is read both as the output profile and as a 1-bit DeviceRGB image, which the image pass rewrites after the first check has read the profile.
const sharedProfileImage = (resources: string, catalog: string): Uint8Array =>
  documentBytes(
    [{ resources: `/XObject<</Im 9 0 R>>${resources}`, content: 'q 10 0 0 10 20 20 cm /Im Do Q' }],
    [
      { number: 8, body: '<</Type/OutputIntent/S/GTS_PDFX/OutputConditionIdentifier(FOGRA28)/DestOutputProfile 9 0 R>>' },
      {
        number: 9,
        body: streamBody(
          `/Type/XObject/Subtype/Image/Width 1/Height ${String(fograBytes.length)}/ColorSpace/DeviceRGB/BitsPerComponent 1`,
          latin1Text(fograBytes),
        ),
      },
    ],
    catalog,
  );

describe('output profiles read before each pass', () => {
  it.each([
    ['an output intent', 'keep-icc-tagged', '', '/OutputIntents[8 0 R]'],
    ['an output intent', 'transcode', '', '/OutputIntents[8 0 R]'],
    ['a DefaultCMYK space', 'keep-icc-tagged', '/ColorSpace<</DefaultCMYK[/ICCBased 9 0 R]>>', ''],
    ['a DefaultCMYK space', 'transcode', '/ColorSpace<</DefaultCMYK[/ICCBased 9 0 R]>>', ''],
  ] as const)('refuses the profile of %s once a pass has rewritten its stream, in %s mode', (_, compressedRgbImages, resources, catalog) => {
    const { error, before, after } = refusal(loadDocument(sharedProfileImage(resources, catalog)), { ...cmykOptions, compressedRgbImages });
    expect([error, after]).toStrictEqual([expect.any(ValidationError), before]);
    expect(error).toMatchObject({ reason: 'unreadable-resource' });
    expect(error instanceof ValidationError ? error.message : undefined).toMatch(/^ICC profile stream cannot be read/u);
  });

  // The second conversion follows the first with no save between them, which would parse the stream again. The reference sits at the top level, inside an array, inside a dictionary, two levels down, as an array item that holds a dictionary, and after an entry that is not a reference.
  const deflatedOnce = deflateZlib(fograBytes);
  const deflatedTwice = deflateZlib(deflatedOnce);
  it.each([
    ['filter', '/Filter 10 0 R', deflatedOnce, '/FlateDecode', pdfName('ASCIIHexDecode')],
    [
      'decode parameters',
      '/Filter/FlateDecode/DecodeParms 10 0 R',
      deflatedOnce,
      '<<>>',
      pdfDictionary(new PdfDictionaryEntries([[pdfName('Predictor').bytes, pdfInteger(12)]])),
    ],
    ['only filter in an array', '/Filter[10 0 R]', deflatedOnce, '/FlateDecode', pdfName('ASCIIHexDecode')],
    ['second filter in an array', '/Filter[/FlateDecode 10 0 R]', deflatedTwice, '/FlateDecode', pdfName('ASCIIHexDecode')],
    ['predictor in a decode parameter dictionary', '/Filter/FlateDecode/DecodeParms<</Predictor 10 0 R>>', deflatedOnce, '1', pdfInteger(12)],
    ['predictor after a direct entry', '/Filter/FlateDecode/DecodeParms<</Columns 1/Predictor 10 0 R>>', deflatedOnce, '1', pdfInteger(12)],
    ['predictor in a decode parameter array', '/Filter[/FlateDecode]/DecodeParms[<</Predictor 10 0 R>>]', deflatedOnce, '1', pdfInteger(12)],
    [
      'decode parameter dictionary in an array',
      '/Filter[/FlateDecode]/DecodeParms[10 0 R]',
      deflatedOnce,
      '<<>>',
      pdfDictionary(new PdfDictionaryEntries([[pdfName('Predictor').bytes, pdfInteger(12)]])),
    ],
  ] as const)('reads a DefaultCMYK profile again when an edit replaces the %s object its stream names', (_, entry, data, first, replacement) => {
    const document = loadDocument(
      documentBytes(
        [{ resources: '/ColorSpace<</DefaultCMYK[/ICCBased 9 0 R]>>', content: '0 0 10 10 re f' }],
        [
          { number: 9, body: streamBody(`/N 4${entry}`, latin1Text(data)) },
          { number: 10, body: first },
        ],
      ),
    );
    convertToCmyk(document, cmykOptions);
    document.set(pdfReference(10, 0), replacement);
    let refused: unknown;
    try {
      convertToCmyk(document, cmykOptions);
    } catch (error: unknown) {
      refused = error;
    }
    expect(refused).toStrictEqual(expect.any(ValidationError));
    expect(refused).toMatchObject({ reason: 'unreadable-resource' });
  });

  // The report of converting a DefaultCMYK profile whose DecodeParms dictionary holds `value` under a key no decode reads.
  const converted = (value: PdfDirectObject): ConversionReport => {
    const document = loadDocument(
      documentBytes(
        [{ resources: '/ColorSpace<</DefaultCMYK[/ICCBased 9 0 R]>>', content: '1 0 0 rg 0 0 10 10 re f' }],
        [{ number: 9, body: streamBody('/N 4/Filter/FlateDecode', latin1Text(deflatedOnce)) }],
      ),
    );
    const stream = document.get(pdfReference(9, 0));
    if (stream.kind !== 'stream') {
      throw new Error('object 9 is not a stream');
    }
    stream.dictionary.set(pdfName('DecodeParms').bytes, pdfDictionary(new PdfDictionaryEntries([[pdfName('Foo').bytes, value]])));
    document.set(pdfReference(9, 0), stream);
    return convertToCmyk(document, cmykOptions);
  };

  // A decode follows no reference below the values of a parameter dictionary, so a value nested there more deeply than a recursive walk can reach converts as an empty one does.
  it('converts with a DefaultCMYK profile whose decode parameters hold an array nested 100000 levels deep as with an empty array', () => {
    let nested: PdfDirectObject = pdfArray([]);
    for (let depth = 1; depth < 100_000; depth++) {
      nested = pdfArray([nested]);
    }
    expect(converted(nested)).toStrictEqual(converted(pdfArray([])));
  });

  // Only a profile that decodes is kept, so a second conversion of the same document decodes it again.
  it('refuses an unreadable DefaultCMYK profile again in a second conversion of the same document', () => {
    const document = loadDocument(
      documentBytes(
        [{ resources: '/ColorSpace<</DefaultCMYK[/ICCBased 9 0 R]>>', content: '0 0 10 10 re f' }],
        [{ number: 9, body: streamBody('/N 4/Filter/FlateDecode', '\u0001\u0002\u0003\u0004') }],
      ),
    );
    const refusals = [1, 2].map(() => {
      try {
        convertToCmyk(document, cmykOptions);
      } catch (error: unknown) {
        return error;
      }
      return undefined;
    });
    expect(refusals).toStrictEqual([expect.any(ValidationError), expect.any(ValidationError)]);
    expect(refusals).toMatchObject([{ reason: 'unreadable-resource' }, { reason: 'unreadable-resource' }]);
  });
});

const formHolding = (resources: string): TestObject => ({
  number: 6,
  body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<<${resources}>>`, ''),
});
const imageIn = (space: string): TestObject => ({
  number: 5,
  body: streamBody(`/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace${space}`, '\0'),
});

// The passes over colour spaces and shadings run only for a document whose resources hold any, wherever that is.
describe('resources that only an image or a nested carrier holds', () => {
  const tint = exponential('1 1 1', '1 0 0');
  it.each([
    ['an Indexed image', '/XObject<</Im 5 0 R>>', [imageIn('[/Indexed/DeviceRGB 0<ff8040>]')], { indexed: 1, separations: 0, shadings: 0 }],
    ['a Separation image', '/XObject<</Im 5 0 R>>', [imageIn(`[/Separation/Ink/DeviceRGB${tint}]`)], { indexed: 0, separations: 1, shadings: 0 }],
    [
      'a Separation space of a form',
      '/XObject<</Fm 6 0 R>>',
      [formHolding(`/ColorSpace<</S[/Separation/Ink/DeviceRGB${tint}]>>`)],
      { indexed: 0, separations: 1, shadings: 0 },
    ],
    [
      'a shading of a form',
      '/XObject<</Fm 6 0 R>>',
      [formHolding(`/Shading<</Sh<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 1 0]/Function${tint}>>>>`)],
      { indexed: 0, separations: 0, shadings: 1 },
    ],
  ])('converts %s', (_, resources, objects, expected) => {
    const { indexed, spots, shadings } = convertToCmyk(loadDocument(documentBytes([{ resources, content: '' }], objects)), cmykOptions);
    expect({ indexed: indexed.indexed, separations: spots.separations, shadings: shadings.shadings }).toStrictEqual(expected);
  });
});

describe('refused shading functions', () => {
  it('refuses a shading function nested one level past 16 and leaves the document unchanged', () => {
    const shading = { number: 5, body: '<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 100 0]/Function[23 0 R 23 0 R 23 0 R]>>' };
    const { error, before, after } = refusal(loadDocument(documentBytes([shadingPage], [shading, ...sharedChain(17, 1)])), cmykOptions);
    expect([error, after]).toStrictEqual([expect.any(ResourceLimitError), before]);
    expect(error).toMatchObject({ code: 'resource-limit', reason: 'function-depth' });
  });

  // ISO 32000-1:2008, 8.7.4.5.3 Table 80: a Function array holds one single-output function per colour component, and Domain holds two numbers for an axial shading.
  it.each([
    ['a Function array of two for three components', '/Function[6 0 R 6 0 R]'],
    ['a Function array of four for three components', '/Function[6 0 R 6 0 R 6 0 R 6 0 R]'],
    ['a Domain of four numbers', '/Domain[0 1 0 1]/Function[6 0 R 6 0 R 6 0 R]'],
    ['a stitching function with no subfunctions', '/Function 7 0 R'],
    ['a stitching function whose subfunction is missing', '/Function 8 0 R'],
  ])('refuses an axial shading with %s and leaves the document unchanged', (_, entries) => {
    const objects = [
      { number: 5, body: `<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 100 0]${entries}>>` },
      { number: 6, body: '<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>' },
      { number: 7, body: '<</FunctionType 3/Domain[0 1]/Functions[]/Bounds[]/Encode[0 1]>>' },
      { number: 8, body: '<</FunctionType 3/Domain[0 1]/Functions[99 0 R]/Bounds[]/Encode[0 1]>>' },
    ];
    const { error, before, after } = refusal(loadDocument(documentBytes([shadingPage], objects)), cmykOptions);
    expect([error, after]).toStrictEqual([expect.any(ValidationError), before]);
    expect(error).toMatchObject({ reason: 'color-space' });
  });

  it.each([
    ['a Function array of three for three components', '/Function[6 0 R 6 0 R 6 0 R]'],
    ['a Domain of two numbers', '/Domain[0.2 0.8]/Function[6 0 R 6 0 R 6 0 R]'],
  ])('converts an axial shading with %s', (_, entries) => {
    const objects = [
      { number: 5, body: `<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 100 0]${entries}>>` },
      { number: 6, body: '<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>' },
    ];
    expect(convertToCmyk(loadDocument(documentBytes([shadingPage], objects)), cmykOptions).shadings.shadings).toBe(1);
  });
});

const resolved = (document: LoadedDocument, value: PdfObject | undefined): PdfObject | undefined => (value?.kind === 'reference' ? document.get(value) : value);

// What the dictionary or stream `holder` holds under the first of `keys`, or what that holds under the next, and so on.
const entryAt = (document: LoadedDocument, holder: PdfDirectObject | undefined, keys: ReadonlyArray<string>): PdfDirectObject | undefined => {
  let value = holder;
  for (const key of keys) {
    const found = resolved(document, value);
    const entries = found?.kind === 'stream' ? found.dictionary : found?.kind === 'dictionary' ? found.entries : undefined;
    value = entries?.get(pdfName(key).bytes);
  }
  return value;
};

// The decoded content of a stream object, as text.
const streamText = (document: LoadedDocument, number: number): string => {
  const stream = document.get(pdfReference(number, 0));
  const internals = internalsOf(document);
  if (stream.kind !== 'stream' || internals === undefined) {
    throw new Error(`object ${String(number)} is not a stream`);
  }
  const data = decodedData(internals, stream);
  if (typeof data === 'string') {
    throw new TypeError(data);
  }
  return latin1Text(data);
};

// The four operands a page writes for an RGB colour set with the given operator, which a form must write for the same colour under an inherited RGB space.
const pageCmyk = (operator: 'rg' | 'RG', rgb: string): string => {
  const document = loadDocument(documentBytes([{ resources: '', content: `${rgb} ${operator} 0 0 10 10 re f` }], []));
  convertToCmyk(document, cmykOptions);
  const page = document.get(document.page(0).reference);
  const contents = page.kind === 'dictionary' ? page.entries.get(pdfName('Contents').bytes) : undefined;
  if (contents?.kind !== 'reference') {
    throw new Error('the converted page has no content stream');
  }
  const cmyk = /^((?:[\d.]+ ){4})[kK] /u.exec(streamText(document, contents.objectNumber))?.[1];
  if (cmyk === undefined) {
    throw new Error('the converted page sets no CMYK colour');
  }
  return cmyk;
};

// The names a converted page draws, with the content each one resolves to and the page's XObject dictionary.
const drawnForms = (document: LoadedDocument) => {
  const page = document.get(document.page(0).reference);
  const contents = page.kind === 'dictionary' ? page.entries.get(pdfName('Contents').bytes) : undefined;
  const xobjects = resolved(document, document.page(0).resources().get(pdfName('XObject').bytes));
  const pageText = contents?.kind === 'reference' ? streamText(document, contents.objectNumber) : 'no content stream';
  const names = [...pageText.matchAll(/\/(\w+) Do/gu)].map(match => match[1] ?? '');
  const text = (name: string): string => {
    const form = xobjects?.kind === 'dictionary' ? xobjects.entries.get(pdfName(name).bytes) : undefined;
    return form?.kind === 'reference' ? streamText(document, form.objectNumber) : `no form ${name}`;
  };
  return { names, text, xobjects: xobjects?.kind === 'dictionary' ? xobjects.entries : undefined };
};

describe('forms drawn from converted pages', () => {
  // ISO 32000-1:2008, 8.10.1: a form inherits the graphics state in effect at Do; 8.6.8: sc and SC take one operand per component of the current space.
  it.each([
    { name: 'fill', page: '0.2 0.4 0.6 rg', form: '0.9 0.5 0.1 sc', operator: 'rg', paint: 'sc' },
    { name: 'stroke', page: '0.2 0.4 0.6 RG', form: '0.9 0.5 0.1 SC', operator: 'RG', paint: 'SC' },
  ] as const)('converts the $name colour a form sets in the RGB space it inherits from the page', ({ page, form, operator, paint }) => {
    const document = loadDocument(
      documentBytes(
        [{ resources: '/XObject<</Fm 5 0 R>>', content: `${page} /Fm Do` }],
        [{ number: 5, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<<>>', `${form} 0 0 10 10 re f`) }],
      ),
    );
    const report = convertToCmyk(document, cmykOptions);
    expect(report.forms).toStrictEqual({ forms: 1, clones: 0 });
    expect(streamText(document, 5)).toBe(`${pageCmyk(operator, '0.9 0.5 0.1')}${paint} 0 0 10 10 re f`);
  });

  it('converts the page and both copies of a form it draws under two RGB spaces', () => {
    const document = loadDocument(
      documentBytes(
        [
          {
            resources: '/ColorSpace<</CR[/CalRGB<</WhitePoint[0.9505 1 1.089]>>]>>/XObject<</Fm 5 0 R>>',
            content: '/CR cs 0.1 0.2 0.3 sc /Fm Do 0.2 0.4 0.6 rg /Fm Do',
          },
        ],
        [{ number: 5, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<<>>', '0.9 0.5 0.1 sc 0 0 10 10 re f') }],
      ),
    );
    const report = convertToCmyk(document, cmykOptions);
    const page = document.get(document.page(0).reference);
    const contents = page.kind === 'dictionary' ? page.entries.get(pdfName('Contents').bytes) : undefined;
    const xobjects = resolved(document, document.page(0).resources().get(pdfName('XObject').bytes));
    const pageText = contents?.kind === 'reference' ? streamText(document, contents.objectNumber) : 'no content stream';
    const names = [...pageText.matchAll(/\/(\w+) Do/gu)].map(match => match[1] ?? '');
    const forms = names.map(name => {
      const form = xobjects?.kind === 'dictionary' ? xobjects.entries.get(pdfName(name).bytes) : undefined;
      return form?.kind === 'reference' ? streamText(document, form.objectNumber) : `no form ${name}`;
    });
    expect(report.forms).toStrictEqual({ forms: 2, clones: 1 });
    expect(pageText).toMatch(/^\/DeviceCMYK cs (?:[\d.]+ ){4}sc \/\w+ Do (?:[\d.]+ ){4}k \/\w+ Do$/u);
    expect(new Set(names).size).toBe(2);
    expect(forms).toStrictEqual([expect.stringMatching(/^(?:[\d.]+ ){4}sc 0 0 10 10 re f$/u), `${pageCmyk('rg', '0.9 0.5 0.1')}sc 0 0 10 10 re f`]);
    expect(forms[0]).not.toBe(forms[1]);
  });

  // ISO 32000-1:2008, 7.8.3: a form without Resources looks M up on each page, and only an image mask paints with the colour that overprint mode 1 applies to (8.6.7 and 8.9.6.2).
  it.each([
    ['an ExtGState the form selects', '', '/GS gs 1 0 0 rg /M Do'],
    ['the state the form starts in', '/GS gs ', '1 0 0 rg /M Do'],
  ])('converts a form without Resources apart for a page whose M is an image mask and one whose M is an image, under %s', (_, before, content) => {
    const pages = ['6', '7'].map(image => ({
      resources: `/ExtGState<</GS 8 0 R>>/XObject<</Fm 5 0 R/M ${image} 0 R>>`,
      content: `${before}/Fm Do`,
    }));
    const document = loadDocument(
      documentBytes(pages, [
        { number: 5, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]', content) },
        { number: 6, body: streamBody('/Type/XObject/Subtype/Image/Width 8/Height 1/BitsPerComponent 1/ImageMask true', 'A') },
        { number: 7, body: streamBody('/Type/XObject/Subtype/Image/Width 8/Height 1/BitsPerComponent 1/ColorSpace/DeviceGray', 'A') },
        { number: 8, body: '<</OP true/op true/OPM 1>>' },
      ]),
    );
    expect(convertToCmyk(document, cmykOptions).forms).toStrictEqual({ forms: 2, clones: 1 });
    const forms = [0, 1].map(page => {
      const xobjects = resolved(document, document.page(page).resources().get(pdfName('XObject').bytes));
      const form = xobjects?.kind === 'dictionary' ? xobjects.entries.get(pdfName('Fm').bytes) : undefined;
      return form?.kind === 'reference' ? streamText(document, form.objectNumber) : undefined;
    });
    const painted = content.replace('1 0 0 rg', `${pageCmyk('rg', '1 0 0')}k`);
    expect(forms).toStrictEqual([painted.replace('/M Do', '/PWOPM0 gs\n/M Do\n/PWOPM1 gs'), painted]);
  });

  // ISO 32000-1:2008, 8.6.7: only overprint mode 1 leaves the plates of the zeros in the stroke colour the form starts with, and the converted fill needs mode 0.
  it.each([
    { name: 'the state the form starts in', before: '/GS gs', form: '1 0 0 rg 0 0 10 10 re B', drawn: '5' },
    { name: 'a state the form selects', before: '', form: '/GS gs 1 0 0 rg 0 0 10 10 re B', drawn: '5' },
    { name: 'a state that a form drawn in another selects', before: '', form: '/GS gs 1 0 0 rg 0 0 10 10 re B', drawn: '6' },
  ])(
    'refuses a form that strokes in the DeviceCMYK colour of the page and overprints red in $name, but not one whose stroke has no zero',
    ({ before, form, drawn }) => {
      const states = '/ExtGState<</GS<</OP true/op true/OPM 1>>>>';
      const painting = (content: string): LoadedDocument =>
        loadDocument(
          documentBytes(
            [{ resources: `${states}/XObject<</Fm ${drawn} 0 R>>`, content: `${before} ${content}` }],
            [
              { number: 5, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<<${states}>>`, form) },
              { number: 6, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<</XObject<</Fm 5 0 R>>>>', '/Fm Do') },
            ],
          ),
        );
      const { error } = refusal(painting('.1 .1 .1 1 K /Fm Do 0 0 0 1 K /Fm Do'), cmykOptions);
      expect(error).toMatchObject({ name: 'ValidationError', reason: 'overprint-mode-change' });
      const allowed = painting('.1 .1 .1 1 K /Fm Do');
      convertToCmyk(allowed, cmykOptions);
      expect(streamText(allowed, 5)).toMatch(/\/PWOPM0 gs\n0 0 10 10 re B\n\/PWOPM1 gs$/u);
    },
  );

  // ISO 32000-1:2008, 8.6.5.8 and 8.10.1: the colour that a form starts with is painted under the intent that the form selects.
  describe('that select a rendering intent', () => {
    const FORM = '/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources';
    const paint = '0 0 10 10 re B';
    // The fill and stroke operators that the colours of `colors` become under `intent`.
    const under = (intent: string, colors: string): string => {
      const document = loadDocument(documentBytes([{ resources: '', content: `/${intent} ri ${colors} ${paint}` }], []));
      convertToCmyk(document, cmykOptions);
      const contents = entryAt(document, document.page(0).reference, ['Contents']);
      const text = contents?.kind === 'reference' ? streamText(document, contents.objectNumber) : '';
      return text.replace(`/${intent} ri `, '').replace(` ${paint}`, '');
    };
    const colors = '0.9 0.9 1 rg 0.2 0.9 0.4 RG';
    const again = (intent: string, of: string): string => under(intent, of).replace(' k ', ' k\n');

    it('give the colours that they start with again under it, and restore them with Q', () => {
      const form = { number: 5, body: streamBody(`${FORM}<<>>`, `q /RelativeColorimetric ri ${paint} Q ${paint} /Perceptual ri 0 g ${paint}`) };
      const document = loadDocument(documentBytes([{ resources: '/XObject<</Fm 5 0 R>>', content: `/AbsoluteColorimetric ri ${colors} /Fm Do` }], [form]));
      convertToCmyk(document, cmykOptions);
      expect(under('RelativeColorimetric', colors)).not.toBe(under('AbsoluteColorimetric', colors));
      const { names, text } = drawnForms(document);
      expect([names, text('Fm')]).toStrictEqual([
        ['Fm'],
        `q /RelativeColorimetric ri\n${again('RelativeColorimetric', colors)} ${paint} Q ${paint} /Perceptual ri\n${again('Perceptual', colors)} 0 g ${paint}`,
      ]);
    });

    it('do so through a form that draws them, as a copy for each colour, while a form that selects none is one', () => {
      const objects = [
        { number: 5, body: streamBody(`${FORM}<</XObject<</Inner 6 0 R>>/ExtGState<</Rel<</RI/RelativeColorimetric>>>>>>`, '/Inner Do') },
        { number: 6, body: streamBody(`${FORM}<</ExtGState<</Rel<</RI/RelativeColorimetric>>>>>>`, `/Rel gs ${paint}`) },
        { number: 7, body: streamBody(`${FORM}<<>>`, paint) },
      ];
      const others = colors.replace('0.9 0.9 1', '0.5 0.7 1');
      const document = loadDocument(
        documentBytes(
          [{ resources: '/XObject<</Fm 5 0 R/Plain 7 0 R>>', content: `/AbsoluteColorimetric ri ${colors} /Fm Do /Plain Do ${others} /Fm Do /Plain Do` }],
          objects,
        ),
      );
      expect(convertToCmyk(document, cmykOptions).forms.clones).toBe(2);
      const page = document.page(0).reference;
      const text = entryAt(document, page, ['Contents']);
      const [first = '', , second = ''] = [...(text?.kind === 'reference' ? streamText(document, text.objectNumber) : '').matchAll(/\/(\w+) Do/gu)].map(
        ([, name = '']) => name,
      );
      const inner = [first, second].map(name => {
        const drawn = entryAt(document, page, ['Resources', 'XObject', name, 'Resources', 'XObject', 'Inner']);
        return drawn?.kind === 'reference' ? streamText(document, drawn.objectNumber) : undefined;
      });
      expect(inner).toStrictEqual([colors, others].map(of => `/Rel gs\n${again('RelativeColorimetric', of)} ${paint}`));
    });

    it.each([
      { name: 'an inline image mask', content: 'BI /W 8 /H 1 /IM true /BPC 1 ID \u000F EI' },
      { name: 'an image mask', content: '/Mask Do' },
      { name: 'text', content: '(A) Tj' },
      { name: 'a form', content: '/Plain Do' },
    ])('give the colours again under it to $name', ({ content }) => {
      const drawing = `/RelativeColorimetric ri ${content}`;
      const objects = [
        { number: 5, body: streamBody(`${FORM}<</XObject<</Mask 6 0 R/Plain 7 0 R>>>>`, drawing) },
        { number: 6, body: streamBody('/Type/XObject/Subtype/Image/Width 8/Height 1/BitsPerComponent 1/ImageMask true', 'A') },
        { number: 7, body: streamBody(`${FORM}<<>>`, paint) },
      ];
      const document = loadDocument(documentBytes([{ resources: '/XObject<</Fm 5 0 R>>', content: `/AbsoluteColorimetric ri ${colors} /Fm Do` }], objects));
      convertToCmyk(document, cmykOptions);
      const [fill = ''] = again('RelativeColorimetric', colors).split('\n');
      expect(streamText(document, 5)).toContain(`/RelativeColorimetric ri\n${fill}`);
    });

    // Reading a form again costs its length twice, which is past the steps allowed here.
    it.each([
      { name: 'select the intent they start with', content: `/AbsoluteColorimetric ri ${paint}` },
      { name: 'select it by a graphics state', content: `/Abs gs ${paint}` },
      { name: 'return to it before they paint', content: `q /Perceptual ri Q /Perceptual ri /Abs gs ${paint}` },
      { name: 'give colours of their own under another', content: `${paint} /Perceptual ri 0 g ${paint.replace('B', 'f')} 0 G ${paint}` },
      { name: 'draw a form that does under another', content: `${paint} /Perceptual ri /Own Do` },
      { name: 'draw an image under another', content: `${paint} /Perceptual ri /Im Do` },
    ])('are read once for every colour that they start with where they $name', ({ content }) => {
      const padded = `${content} %${'x'.repeat(400)}`;
      const document = loadDocument(
        documentBytes(
          [
            {
              resources: '/XObject<</Fm 5 0 R>>',
              content: `/AbsoluteColorimetric ri ${['.1', '.2', '.3', '.4'].map(red => `${red} .5 .7 rg .3 .6 ${red} RG /Fm Do`).join(' ')}`,
            },
          ],
          [
            { number: 5, body: streamBody(`${FORM}<</ExtGState<</Abs<</RI/AbsoluteColorimetric>>>>/XObject<</Own 6 0 R/Im 7 0 R>>>>`, padded) },
            { number: 6, body: streamBody(`${FORM}<<>>`, `0 g 0 G ${paint}`) },
            { number: 7, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceGray', 'a') },
          ],
        ),
      );
      const { forms } = convertToCmyk(document, { ...cmykOptions, maxCarrierScanSteps: 400 });
      expect([forms.clones, streamText(document, 5)]).toStrictEqual([0, padded]);
    });

    describe('and show text under it', () => {
      const names = '/XObject<</Fm 5 0 R/Mask 6 0 R/Line 7 0 R/Shows 8 0 R>>/Font<</H 9 0 R/T 10 0 R>>/ExtGState<</Font<</Font[10 0 R 1]>>>>';
      // Whether places that differ in the fill, and in the stroke, colour alone take copies of the form, which convert it again.
      const convertedAgain = (show: string, { glyph = '', before = '', entries = '' } = {}): string => {
        const copied = (operator: string): boolean => {
          const uses = ['.1', '.2'].map(red => `${red} .5 .7 ${operator} /Fm Do`).join(' ');
          const document = loadDocument(
            documentBytes(
              [{ resources: names, content: `/AbsoluteColorimetric ri ${before} .3 .4 .5 rg .3 .4 .5 RG ${uses}` }],
              [
                { number: 5, body: streamBody(`${FORM}<<${names}>>`, `/Perceptual ri ${show}`) },
                { number: 6, body: streamBody('/Type/XObject/Subtype/Image/Width 8/Height 1/BitsPerComponent 1/ImageMask true', 'A') },
                { number: 7, body: streamBody(`${FORM}<<>>`, '0 0 10 10 re S') },
                { number: 8, body: streamBody(`${FORM}<<>>`, '(A) Tj') },
                { number: 9, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
                {
                  number: 10,
                  body: `<</Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/CharProcs<</A 11 0 R>>/Encoding<</Differences[65/A]>>/FirstChar 65/LastChar 65/Widths[1]${entries}>>`,
                },
                { number: 11, body: streamBody('', glyph) },
              ],
            ),
          );
          return convertToCmyk(document, cmykOptions).forms.clones === 1;
        };
        return [copied('rg') ? 'fill' : '', copied('RG') ? 'stroke' : ''].join(' ').trim();
      };
      const modes = [0, 1, 2, 3, 4, 5, 6, 7];

      // ISO 32000-1:2008, 9.3.6, Table 106: modes 4 to 7 paint as 0 to 3 do and add the text to the clipping path.
      it.each([
        { where: 'they select', shown: (mode: number) => convertedAgain(`${String(mode)} Tr /H 8 Tf (A) Tj`) },
        { where: 'they start in', shown: (mode: number) => convertedAgain('/H 8 Tf (A) Tj', { before: `${String(mode)} Tr` }) },
        { where: 'they start in through a form', shown: (mode: number) => convertedAgain('/H 8 Tf /Shows Do', { before: `${String(mode)} Tr` }) },
        { where: 'Q restores', shown: (mode: number) => convertedAgain(`${String(mode)} Tr /H 8 Tf q 2 Tr /T 8 Tf Q (A) Tj`) },
      ])('take again the colours that the text rendering mode $where paints with', ({ shown }) => {
        expect(modes.map(mode => shown(mode))).toStrictEqual(['fill', 'stroke', 'fill stroke', '', 'fill', 'stroke', 'fill stroke', '']);
      });

      // 9.3.6: no mode but 3 has any effect on text in a Type 3 font, whose glyphs paint as their operators do (9.6.5).
      it.each([
        { name: 'a shape that fills', glyph: '1 0 0 0 1 1 d1 0 0 1 1 re f', paints: 'fill' },
        { name: 'a shape that strokes', glyph: '1 0 0 0 1 1 d1 0 0 1 1 re S', paints: 'stroke' },
        { name: 'a shape that draws an image mask', glyph: '1 0 0 0 1 1 d1 /Mask Do', paints: 'fill' },
        { name: 'a glyph that fills under another intent', glyph: '1 0 d0 /Saturation ri 0 0 1 1 re f', paints: 'fill' },
        { name: 'a glyph that draws a form that strokes', glyph: '1 0 d0 /Line Do', paints: 'stroke' },
        { name: 'a glyph that shows stroked text', glyph: '1 0 d0 1 Tr /H 1 Tf (A) Tj', paints: 'stroke' },
        { name: 'a glyph with colours of its own', glyph: '1 0 d0 0 g 0 G 0 0 1 1 re B', paints: '' },
      ])('take again those that $name paints with, in every mode but 3', ({ glyph, paints }) => {
        const shown = ['/T 1 Tf (A) Tj', '1 Tr /Font gs (A) Tj', '3 Tr /T 1 Tf (A) Tj'].map(show =>
          convertedAgain(show, { glyph, entries: `/Resources<<${names}>>` }),
        );
        // A font without Resources takes the names of the page, and a form shows text in the font it starts with.
        const started = convertedAgain('(A) Tj', { glyph, before: '/T 1 Tf' });
        expect([...shown, started]).toStrictEqual([paints, paints, '', paints]);
      });
    });

    it('take no colour of one of the places that share them where a Do operator in them is renamed', () => {
      const drawing = `/Red Do /Saturation ri /Red Do /AbsoluteColorimetric ri ${paint}`;
      const document = loadDocument(
        documentBytes(
          [{ resources: '/XObject<</Fm 5 0 R>>', content: `/AbsoluteColorimetric ri ${colors} /Fm Do 0.5 0.7 1 rg /Fm Do` }],
          [
            { number: 5, body: streamBody(`${FORM}<</XObject<</Red 6 0 R>>>>`, drawing) },
            { number: 6, body: streamBody(`${FORM}<<>>`, '0.9 0.2 0.1 rg 0 0 10 10 re f') },
          ],
        ),
      );
      convertToCmyk(document, cmykOptions);
      const { names, text } = drawnForms(document);
      expect([names, text('Fm')]).toStrictEqual([['Fm', 'Fm'], drawing.replace('ri /Red', 'ri /PWFORM0')]);
    });

    // 7.8.3: Inner, without Resources, looks R up on the page, while Fm, which draws it, has Resources of its own that both pages share.
    it('do so on the page alone whose resources select it for a form that pages draw, in whichever order', () => {
      const states = ['<</LW 1>>', '<</RI/RelativeColorimetric>>'];
      const expected = [`/R gs ${paint}`, `/R gs\n${again('RelativeColorimetric', colors)} ${paint}`];
      for (const order of [
        [0, 1, 0],
        [1, 0, 1],
      ]) {
        const document = loadDocument(
          documentBytes(
            order.map(index => ({
              resources: `/ExtGState<</R ${states[index] ?? ''}>>/XObject<</Fm 5 0 R>>`,
              content: `/AbsoluteColorimetric ri ${colors} /Fm Do`,
            })),
            [
              { number: 5, body: streamBody(`${FORM}<</XObject<</Inner 6 0 R>>>>`, '/Inner Do') },
              { number: 6, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]', `/R gs ${paint}`) },
            ],
          ),
        );
        convertToCmyk(document, cmykOptions);
        const inner = order.map((_, page) => {
          const drawn = entryAt(document, document.page(page).reference, ['Resources', 'XObject', 'Fm', 'Resources', 'XObject', 'Inner']);
          return drawn?.kind === 'reference' ? streamText(document, drawn.objectNumber) : undefined;
        });
        expect(inner).toStrictEqual(order.map(index => expected[index]));
      }
    });
  });

  // ISO 32000-1:2008, 8.9.6.2: an image mask has no colour space.
  it('converts a page and a form that each paint an inline image mask, which stays as it is', () => {
    const mask = 'BI /W 8 /H 1 /IM true /BPC 1 ID \u000F EI';
    const document = loadDocument(
      documentBytes(
        [{ resources: '/XObject<</Fm 5 0 R>>', content: `0.2 0.4 0.6 rg ${mask} /Fm Do` }],
        [{ number: 5, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<<>>', `0.9 0.5 0.1 rg ${mask}`) }],
      ),
    );
    convertToCmyk(document, cmykOptions);
    const page = document.get(document.page(0).reference);
    const contents = page.kind === 'dictionary' ? page.entries.get(pdfName('Contents').bytes) : undefined;
    expect([contents?.kind === 'reference' ? streamText(document, contents.objectNumber) : undefined, streamText(document, 5)]).toStrictEqual([
      `${pageCmyk('rg', '0.2 0.4 0.6')}k ${mask} /Fm Do`,
      `${pageCmyk('rg', '0.9 0.5 0.1')}k ${mask}`,
    ]);
  });

  // ISO 32000-1:2008, 8.9.7, Table 93: these entries mean what they mean in an image dictionary, however the image is written.
  it('gives an image XObject that a page or form moves an inline image to the entries its samples are read and drawn by', () => {
    const kept = 'BI /W 1 /H 1 /BPC 8 /CS /RGB /F /DCT /DP <</ColorTransform 0>> /D [1 0 0 0.5 1 0] /I true /Intent /Saturation ID x EI';
    const moved = `BI /W 40 /H 40 /BPC 8 /CS /RGB /D [1 0 0 0.5 1 0] /I true /Intent /Saturation /F /AHx ID ${'ff0000'.repeat(1600)}> EI`;
    const document = loadDocument(
      documentBytes(
        [{ resources: '/XObject<</Fm 5 0 R>>', content: `${kept} ${moved} /Fm Do` }],
        [{ number: 5, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<<>>', `${moved} ${kept}`) }],
      ),
    );
    convertToCmyk(document, cmykOptions);
    const entries = (holder: PdfDirectObject, name: string): Array<string> =>
      ['Filter', 'DecodeParms', 'Decode', 'Interpolate', 'Intent'].map(key => {
        const value = entryAt(document, holder, ['Resources', 'XObject', name, key]);
        return value === undefined ? '-' : latin1Text(serializeObject(value, { fractionDigits: 1 }));
      });
    const keptEntries = ['/DCTDecode', '<</ColorTransform 0>>', '[1 0 0 0.5 1 0]', 'true', '/Saturation'];
    const movedEntries = ['/FlateDecode', '-', '-', 'true', '-'];
    const page = document.page(0).reference;
    expect([entries(page, 'PWIM0'), entries(page, 'PWIM1')]).toStrictEqual([keptEntries, movedEntries]);
    expect([entries(pdfReference(5, 0), 'PWIM0'), entries(pdfReference(5, 0), 'PWIM1')]).toStrictEqual([movedEntries, keptEntries]);
  });

  it('leaves no RGB in inline images that name DeviceRGB, CalRGB and Indexed resources in a page and a form', () => {
    const spaces = '/ColorSpace<</C1/DeviceRGB/C2[/CalRGB<</WhitePoint[0.9505 1 1.089]>>]/C3[/Indexed/DeviceRGB 0<804020>]>>';
    const images = ['/C1', '/C2', '/C3'].map(name => `BI /W 1 /H 1 /BPC 8 /CS ${name} ID \u0000@\u0080 EI`).join(' ');
    const document = loadDocument(
      documentBytes(
        [{ resources: `${spaces}/XObject<</Fm 5 0 R>>`, content: `${images} /Fm Do` }],
        [{ number: 5, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<<${spaces}>>`, images) }],
      ),
    );
    const report = convertToCmyk(document, cmykOptions);
    expect([report.page.inlineImages, report.indexed.indexed]).toStrictEqual([2, 2]);
    const page = document.get(document.page(0).reference);
    const contents = page.kind === 'dictionary' ? page.entries.get(pdfName('Contents').bytes) : undefined;
    const spacesOf = (number: number): Array<string | undefined> => [...streamText(document, number).matchAll(/\/CS (\/\w+)/gu)].map(match => match[1]);
    expect([spacesOf(contents?.kind === 'reference' ? contents.objectNumber : 0), spacesOf(5)]).toStrictEqual([
      ['/CMYK', '/CMYK', '/C3'],
      ['/CMYK', '/CMYK', '/C3'],
    ]);
  });

  it('converts an inline image in a space the resources name whose last sample is a line feed right before EI, in a page and a form', () => {
    const [named, device] = ['/C1', '/RGB'].map(space => {
      const image = `BI /W 1 /H 1 /BPC 8 /CS ${space} ID \u00FD@\nEI 1 0 0 rg`;
      const spaces = '/ColorSpace<</C1/DeviceRGB>>';
      const document = loadDocument(
        documentBytes(
          [{ resources: `${spaces}/XObject<</Fm 5 0 R>>`, content: `${image} /Fm Do` }],
          [{ number: 5, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<<${spaces}>>`, image) }],
        ),
      );
      convertToCmyk(document, cmykOptions);
      const page = document.get(document.page(0).reference);
      const contents = page.kind === 'dictionary' ? page.entries.get(pdfName('Contents').bytes) : undefined;
      return [contents?.kind === 'reference' ? streamText(document, contents.objectNumber) : undefined, streamText(document, 5)];
    });
    expect(named).toStrictEqual(device);
  });

  // ISO 32000-1:2008, 7.8.3 and 8.9.7: a form without Resources names spaces in those of the page, and the size of one decides where an inline image's data ends, and so what follows it.
  it('converts a form for each page that gives a space its inline image names another size, or what follows the image other colours', () => {
    // Of one component a sample, the image ends at the first EI, and a string runs from there to the end.
    const form = 'q 40 0 0 40 10 50 cm BI /W 4 /H 1 /BPC 8 /CS /Z ID abcd EI(xxxx\nEI Q /C cs 0.6 0.3 0.1 sc 0 0 50 40 re f %)';
    const converted = (resources: ReadonlyArray<string>): Array<Uint8ClampedArray> => {
      const document = loadDocument(
        documentBytes(
          resources.map(each => ({ resources: `${each}/XObject<</Fm 5 0 R>>`, content: '/Fm Do' })),
          [{ number: 5, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 100 100]', form) }],
        ),
      );
      convertToCmyk(document, cmykOptions);
      return resources.map((_, page) => renderPage(document, page, { size: { kind: 'resolution', pixelsPerInch: 72 } }).rgba);
    };
    const pages = (['DeviceGray 1', 'DeviceRGB 1', 'DeviceRGB 2.2'] as const).map(each => {
      const [device, gamma] = each.split(' ');
      return `/ColorSpace<</Z/${String(device)}/C[/CalRGB<</WhitePoint[0.9505 1 1.089]/Gamma[${String(gamma)} ${String(gamma)} ${String(gamma)}]>>]>>`;
    });
    const alone = pages.flatMap(page => converted([page]));
    expect(new Set(alone.map(rgba => rgba.join())).size).toBe(3);
    expect([converted(pages), converted(pages.toReversed()).toReversed()]).toStrictEqual([alone, alone]);
  });

  // Reading each form with the resources of every page would take more than the default maxProcessedBytes.
  it('converts thousands of pages that each paint a form of their own without Resources', () => {
    const count = 3000;
    const document = loadDocument(
      documentBytes(
        Array.from({ length: count }, (_, page) => ({
          resources: `/ColorSpace<</Z/DeviceRGB>>/XObject<</Fm ${String(10_000 + page)} 0 R>>`,
          content: '/Fm Do',
        })),
        Array.from({ length: count }, (_, page) => ({
          number: 10_000 + page,
          body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 100 100]', 'BI /W 4 /H 1 /BPC 8 /CS /Z ID abcdefghijkl EI'),
        })),
      ),
    );
    expect(convertToCmyk(document, cmykOptions).forms.forms).toBe(count);
  });

  // ISO 32000-1:2008, 7.8.3, 8.9.7 and 11.6.5.2, Table 144: the group of a soft mask that has no Resources names spaces in those of the content that selects the mask.
  describe('with an alpha mask whose group has no Resources', () => {
    // Twenty pixels, whose samples of one component end at the first EI, before a path that the samples of three components spell.
    const hiding = `BI /W 20 /H 1 /BPC 8 /CS /Z ID ${`${'A'.repeat(20)} EI 0 0 1 rg 0 20 60 40 re f `.padEnd(60)} EI`;
    // Samples of one component leave a hexadecimal string that cannot be read.
    const unreadable = 'BI /W 4 /H 1 /BPC 8 /CS /Z ID abcd EI<ggg>\nEI 0 20 60 40 re f';
    const plain = 'BI /W 1 /H 1 /BPC 8 /CS /Z ID abc EI 0 20 60 40 re f';
    const [one, three] = ['DeviceGray', 'DeviceRGB'];
    const paint = '/G1 gs 1 0 0 rg 0 0 100 100 re f';

    interface MaskedPages {
      readonly group: string;
      /** The space /Z of each page, and its content; /Fm is a form without Resources that paints under the mask. */
      readonly pages: ReadonlyArray<readonly [space: string, content: string]>;
      /** Whether one dictionary of graphics states serves every page. */
      readonly sharedState?: boolean;
    }
    const masked = ({ group, pages, sharedState = false }: MaskedPages): LoadedDocument => {
      const states = '<</G1<</SMask<</S/Alpha/G 5 0 R>>>>>>';
      return loadDocument(
        documentBytes(
          pages.map(([space, content]) => ({
            resources: `/ColorSpace<</Z/${space}>>/XObject<</Fm 6 0 R>>/ExtGState ${sharedState ? '7 0 R' : states}`,
            content,
          })),
          [
            { number: 5, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 100 100]/Group<</S/Transparency/CS/DeviceRGB>>', group) },
            { number: 6, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 100 100]', paint) },
            { number: 7, body: states },
          ],
        ),
      );
    };
    const converted = (input: MaskedPages) => {
      const document = masked(input);
      const { groups } = convertToCmyk(document, cmykOptions).groups;
      return { groups, pages: input.pages.map((_, page) => renderPage(document, page, { size: { kind: 'resolution', pixelsPerInch: 72 } }).rgba) };
    };

    it.each([
      ['the page', paint],
      ['a form without Resources', '/Fm Do'],
    ])('converts the group for each page that gives a space its inline image names another size, selected by %s', (_, content) => {
      const pages = [one, three].map(space => [space, content] as const);
      const [masking, blank] = pages.map(page => converted({ group: hiding, pages: [page] }).pages[0]);
      expect(masking).not.toStrictEqual(blank);
      expect([converted({ group: hiding, pages }), converted({ group: hiding, pages: pages.toReversed() })]).toStrictEqual([
        { groups: 2, pages: [masking, blank] },
        { groups: 2, pages: [blank, masking] },
      ]);
    });

    it('refuses pages that select one mask dictionary only where they draw what needs two groups', () => {
      const pages = [
        [one, '/Fm Do'],
        [three, '/Fm Do'],
      ] as const;
      expect(refusal(masked({ group: hiding, pages, sharedState: true }), cmykOptions).error).toStrictEqual(
        expect.objectContaining({ name: 'UnsupportedFeatureError', reason: 'shared-carrier' }),
      );
      for (const drawing of [0, 1]) {
        const drawn = pages.map(([space, content], page) => [space, page === drawing ? content : ''] as const);
        const alone = converted({ group: hiding, pages: pages.slice(drawing, drawing + 1) });
        expect(converted({ group: hiding, pages: drawn, sharedState: true }).pages[drawing]).toStrictEqual(alone.pages[0]);
      }
      // The mask takes none of the group's colours, so the group of the page whose samples fill the image serves another that ends it alike.
      const { groups, pages: rendered } = converted({ group: plain, pages, sharedState: true });
      expect([groups, rendered]).toStrictEqual([1, pages.map(page => converted({ group: plain, pages: [page] }).pages[0])]);
    });

    // The other page asks for more samples than there are, so readers disagree on where the image ends, and no RGB image can be converted.
    it.each([
      ['DeviceCMYK', hiding],
      ['DeviceRGB', 'BI /W 1 /H 1 /BPC 8 /CS /Z ID a EI 0 20 60 40 re f'],
    ])('converts the group as the page that draws it reads it, not one that names it and has too few samples in %s', (short, group) => {
      const exact = [one, '/Fm Do'] as const;
      const alone = converted({ group, pages: [exact] }).pages[0];
      const pages = [[short, ''], exact] as const;
      expect([converted({ group, pages }).pages[1], converted({ group, pages: pages.toReversed() }).pages[0]]).toStrictEqual([alone, alone]);
    });

    it('refuses one mask dictionary for a page with too few samples and another only where both draw it', () => {
      const pages = (['DeviceCMYK', one] as const).map(space => [space, '/Fm Do'] as const);
      const drawing = refusal(masked({ group: hiding, pages, sharedState: true }), cmykOptions).error;
      expect(drawing).toStrictEqual(expect.objectContaining({ name: 'UnsupportedFeatureError', reason: 'shared-carrier' }));
      const undrawn = pages.map(([space]) => [space, ''] as const);
      expect(converted({ group: hiding, pages: undrawn, sharedState: true }).groups).toBe(1);
    });

    it('leaves a group that a page names and cannot read to the pages that can, and refuses one that none can', () => {
      const pages = [
        [one, ''],
        [three, '/Fm Do'],
      ] as const;
      const alone = converted({ group: unreadable, pages: pages.slice(1) }).pages[0];
      expect(converted({ group: unreadable, pages }).pages[1]).toStrictEqual(alone);
      expect(converted({ group: unreadable, pages: pages.toReversed() }).pages[0]).toStrictEqual(alone);
      expect(refusal(masked({ group: unreadable, pages: [[one, '/Fm Do']] }), cmykOptions).error).toBeInstanceOf(ParseError);
    });
  });

  it('converts a form, a pattern and d0 and d1 glyphs whose inline image holds an EI that a smaller space ends it at', () => {
    // Read from the first EI, what follows is a hexadecimal string with digits it cannot have.
    const image = 'BI /W 4 /H 1 /BPC 8 /CS /Z ID abcd EI<ggg>\nEI';
    const spaces = '/Resources<</ColorSpace<</Z/DeviceRGB>>>>';
    const type3 =
      '<</Type/Font/Subtype/Type3/FontBBox[0 0 10 10]/FontMatrix[1 0 0 1 0 0]/CharProcs<</a 8 0 R/b 9 0 R>>/Encoding<</Differences[97/a/b]>>/FirstChar 97/LastChar 98/Widths[10 10]';
    const document = loadDocument(
      documentBytes(
        [{ resources: '/XObject<</Fm 5 0 R>>/Pattern<</P 6 0 R>>/Font<</T 7 0 R>>', content: '/Fm Do /Pattern cs /P scn 0 0 9 9 re f BT /T 1 Tf (ab) Tj ET' }],
        [
          { number: 5, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 10 10]${spaces}`, `${image} 1 0 0 rg`) },
          { number: 6, body: streamBody(`/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 9 9]/XStep 9/YStep 9${spaces}`, `${image} 1 0 0 rg`) },
          { number: 7, body: `${type3}${spaces}>>` },
          { number: 8, body: streamBody('', `10 0 d0 ${image} 1 0 0 rg`) },
          { number: 9, body: streamBody('', `10 0 0 0 10 10 d1 ${image}`) },
        ],
      ),
    );
    convertToCmyk(document, cmykOptions);
    expect([5, 6, 8].map(number => streamText(document, number).trimEnd().endsWith(' k'))).toStrictEqual([true, true, true]);
    expect(streamText(document, 9)).toBe(`10 0 0 0 10 10 d1 ${image}`);
  });

  it('gives forms without Resources that paint one copy of a form one Resources object that names it', () => {
    const form = '/Type/XObject/Subtype/Form/BBox[0 0 10 10]';
    const document = loadDocument(
      documentBytes(
        [
          {
            resources: '/ColorSpace<</CR[/CalRGB<</WhitePoint[0.9505 1 1.089]>>]>>/XObject<</Fm 5 0 R/A 6 0 R/B 7 0 R>>',
            content: '0.2 0.4 0.6 rg /Fm Do /CR cs 0.1 0.2 0.3 sc /A Do /B Do',
          },
        ],
        [
          { number: 5, body: streamBody(`${form}/Resources<<>>`, '0.9 0.5 0.1 sc 0 0 10 10 re f') },
          { number: 6, body: streamBody(form, '/Fm Do') },
          { number: 7, body: streamBody(form, 'q /Fm Do Q') },
        ],
      ),
    );
    convertToCmyk(document, cmykOptions);
    const [first, second] = [6, 7].map(number => {
      const stream = document.get(pdfReference(number, 0));
      return stream.kind === 'stream' ? stream.dictionary.get(pdfName('Resources').bytes) : undefined;
    });
    expect(first?.kind).toBe('reference');
    expect(second).toStrictEqual(first);
    const name = /^\/(\w+) Do$/u.exec(streamText(document, 6))?.[1] ?? '';
    expect(streamText(document, 7)).toBe(`q /${name} Do Q`);
    const resources = resolved(document, first);
    const forms = resources?.kind === 'dictionary' ? resolved(document, resources.entries.get(pdfName('XObject').bytes)) : undefined;
    const copy = forms?.kind === 'dictionary' ? forms.entries.get(pdfName(name).bytes) : undefined;
    const original = streamText(document, 5);
    const drawn = copy?.kind === 'reference' ? streamText(document, copy.objectNumber) : 'no form';
    expect(original).toBe(`${pageCmyk('rg', '0.9 0.5 0.1')}sc 0 0 10 10 re f`);
    expect(drawn).toMatch(/^(?:[\d.]+ ){4}sc 0 0 10 10 re f$/u);
    expect(drawn).not.toBe(original);
  });

  // Operands left on the stack before BI are discarded with the inline image.
  it.each([
    { name: 'an inline image', before: '' },
    { name: 'an inline image with stray operands before BI', before: '1 2 ' },
  ] as const)('renames the Do of a form copy that follows $name', ({ before }) => {
    const document = loadDocument(
      documentBytes(
        [
          {
            resources: '/ColorSpace<</CR[/CalRGB<</WhitePoint[0.9505 1 1.089]>>]>>/XObject<</Fm 5 0 R>>',
            content: `${before}BI /W 1 /H 1 /BPC 8 /CS /RGB ID ${String.fromCodePoint(255, 0, 0)} EI /CR cs 0.1 0.2 0.3 sc /Fm Do 0.2 0.4 0.6 rg /Fm Do`,
          },
        ],
        [{ number: 5, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<<>>', '0.9 0.5 0.1 sc 0 0 10 10 re f') }],
      ),
    );
    convertToCmyk(document, cmykOptions);
    const page = document.get(document.page(0).reference);
    const contents = page.kind === 'dictionary' ? page.entries.get(pdfName('Contents').bytes) : undefined;
    const xobjects = resolved(document, document.page(0).resources().get(pdfName('XObject').bytes));
    const pageText = contents?.kind === 'reference' ? streamText(document, contents.objectNumber) : 'no content stream';
    const forms = [...pageText.matchAll(/\/(\w+) Do/gu)].map(match => {
      const form = xobjects?.kind === 'dictionary' ? xobjects.entries.get(pdfName(match[1] ?? '').bytes) : undefined;
      return form?.kind === 'reference' ? streamText(document, form.objectNumber) : `no form ${match[1] ?? ''}`;
    });
    expect(pageText).toMatch(/^BI \/W 1 \/H 1 \/BPC 8 \/CS \/CMYK [^]*EI \/DeviceCMYK cs (?:[\d.]+ ){4}sc \/\w+ Do (?:[\d.]+ ){4}k \/\w+ Do$/u);
    expect(forms).toStrictEqual([expect.stringMatching(/^(?:[\d.]+ ){4}sc 0 0 10 10 re f$/u), `${pageCmyk('rg', '0.9 0.5 0.1')}sc 0 0 10 10 re f`]);
    expect(forms[0]).not.toBe(forms[1]);
  });

  it('keeps the colour space set before an inline image with a stray operand for the forms drawn after it', () => {
    const document = loadDocument(
      documentBytes(
        [
          {
            resources: '/ColorSpace<</CR[/CalRGB<</WhitePoint[0.9505 1 1.089]>>]>>/XObject<</Fm 5 0 R>>',
            content: `/CR cs 0.5 BI /W 1 /H 1 /BPC 8 /CS /RGB ID ${String.fromCodePoint(255, 0, 0)} EI 0.1 0.2 0.3 sc /Fm Do 0.2 0.4 0.6 rg /Fm Do`,
          },
        ],
        [{ number: 5, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<<>>', '0.9 0.5 0.1 sc 0 0 10 10 re f') }],
      ),
    );
    const report = convertToCmyk(document, cmykOptions);
    const page = document.get(document.page(0).reference);
    const contents = page.kind === 'dictionary' ? page.entries.get(pdfName('Contents').bytes) : undefined;
    const xobjects = resolved(document, document.page(0).resources().get(pdfName('XObject').bytes));
    const pageText = contents?.kind === 'reference' ? streamText(document, contents.objectNumber) : 'no content stream';
    const forms = [...pageText.matchAll(/\/(\w+) Do/gu)].map(match => {
      const form = xobjects?.kind === 'dictionary' ? xobjects.entries.get(pdfName(match[1] ?? '').bytes) : undefined;
      return form?.kind === 'reference' ? streamText(document, form.objectNumber) : `no form ${match[1] ?? ''}`;
    });
    expect(report.forms).toStrictEqual({ forms: 2, clones: 1 });
    expect(pageText).toMatch(/^\/DeviceCMYK cs BI \/W 1 \/H 1 \/BPC 8 \/CS \/CMYK [^]*EI (?:[\d.]+ ){4}sc \/\w+ Do (?:[\d.]+ ){4}k \/\w+ Do$/u);
    expect(forms).toStrictEqual([expect.stringMatching(/^(?:[\d.]+ ){4}sc 0 0 10 10 re f$/u), `${pageCmyk('rg', '0.9 0.5 0.1')}sc 0 0 10 10 re f`]);
    expect(forms[0]).not.toBe(forms[1]);
  });

  // ISO 32000-1:2008, 7.3.8.2, Table 5: DL counts the decoded bytes of the data its dictionary describes, which conversion replaces.
  it('writes converted page content to a stream that keeps no entry of the old one', () => {
    const { bytes } = buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<<>>/Contents 4 0 R>>' },
          { number: 4, body: streamBody('/DL 28', '1 0 0 rg 0 0 10 10 re f') },
        ],
      },
    ]);
    const document = loadDocument(bytes);
    expect(convertToCmyk(document, cmykOptions).page.operators).toBe(1);
    const page = document.get(pdfReference(3, 0));
    const contents = page.kind === 'dictionary' ? page.entries.get(pdfName('Contents').bytes) : undefined;
    const stream = contents?.kind === 'reference' ? document.get(contents) : undefined;
    expect(stream?.kind === 'stream' ? [...stream.dictionary.entries()].map(([key]) => latin1Text(key)) : []).toStrictEqual(['Filter']);
  });

  // ISO 32000-1:2008, 7.7.3.3, Table 30: Contents is a stream or an array of streams, here an indirect array, which the converted page replaces with one stream.
  it('deletes the streams of an indirect Contents array when the page renames a form copy, keeping one another page uses', () => {
    const { bytes } = buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2>>' },
          {
            number: 3,
            body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<</ColorSpace<</CR[/CalRGB<</WhitePoint[0.9505 1 1.089]>>]>>/XObject<</Fm 5 0 R>>>>/Contents 7 0 R>>',
          },
          { number: 4, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<<>>/Contents 9 0 R>>' },
          { number: 5, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<<>>', '0.9 0.5 0.1 sc 0 0 10 10 re f') },
          { number: 7, body: '[8 0 R 9 0 R]' },
          { number: 8, body: streamBody('', '/CR cs 0.1 0.2 0.3 sc /Fm Do 0.2 0.4 0.6 rg /Fm Do') },
          { number: 9, body: streamBody('', '0 0 10 10 re n') },
        ],
      },
    ]);
    const document = loadDocument(bytes);
    expect(convertToCmyk(document, cmykOptions).forms).toStrictEqual({ forms: 2, clones: 1 });
    const reloaded = loadDocument(document.save().toBytes());
    expect([7, 8, 9].map(number => reloaded.get(pdfReference(number, 0)).kind)).toStrictEqual(['null', 'null', 'stream']);
  });

  it('names the second copy of a form apart from an image in an indirect XObject dictionary', () => {
    const document = loadDocument(
      documentBytes(
        [
          {
            resources: '/ColorSpace<</CR[/CalRGB<</WhitePoint[0.9505 1 1.089]>>]>>/XObject 9 0 R',
            content: '/CR cs 0.1 0.2 0.3 sc /Fm Do 0.2 0.4 0.6 rg /Fm Do /PWFORM0 Do',
          },
        ],
        [
          { number: 5, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<<>>', '0.9 0.5 0.1 sc 0 0 10 10 re f') },
          { number: 7, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceGray', String.fromCodePoint(10)) },
          { number: 9, body: '<</Fm 5 0 R/PWFORM0 7 0 R>>' },
        ],
      ),
    );
    convertToCmyk(document, cmykOptions);
    const page = document.get(document.page(0).reference);
    const contents = page.kind === 'dictionary' ? page.entries.get(pdfName('Contents').bytes) : undefined;
    const xobjects = resolved(document, document.page(0).resources().get(pdfName('XObject').bytes));
    const pageText = contents?.kind === 'reference' ? streamText(document, contents.objectNumber) : 'no content stream';
    const drawn = [...pageText.matchAll(/\/(\w+) Do/gu)].map(match => {
      const value = xobjects?.kind === 'dictionary' ? resolved(document, xobjects.entries.get(pdfName(match[1] ?? '').bytes)) : undefined;
      return value?.kind === 'stream' ? value.dictionary.get(pdfName('Subtype').bytes) : undefined;
    });
    expect(drawn).toStrictEqual([pdfName('Form'), pdfName('Form'), pdfName('Image')]);
  });

  const formSpaces = '/ColorSpace<</CR[/CalRGB<</WhitePoint[0.9505 1 1.089]>>]/CR2[/CalRGB<</WhitePoint[0.9642 1 0.8249]>>]>>';
  const formStream = { number: 5, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<<>>', '0.9 0.5 0.1 sc 0 0 10 10 re f') };
  const grayImage = {
    number: 7,
    body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceGray', String.fromCodePoint(10)),
  };

  it.each([
    { name: 'gray and RGB', states: ['0.5 g', '0.2 0.4 0.6 rg'], xobjects: '/XObject<</Fm 5 0 R>>', objects: [formStream], others: [] },
    {
      name: 'two RGB spaces',
      states: ['/CR cs 0.1 0.2 0.3 sc', '0.2 0.4 0.6 rg'],
      xobjects: '/XObject<</Fm 5 0 R>>',
      objects: [formStream],
      others: [],
    },
    {
      name: 'three RGB spaces',
      states: ['/CR cs 0.1 0.2 0.3 sc', '0.2 0.4 0.6 rg', '/CR2 cs 0.1 0.2 0.3 sc'],
      xobjects: '/XObject<</Fm 5 0 R>>',
      objects: [formStream],
      others: [],
    },
    {
      name: 'three RGB spaces beside an image named like a form copy',
      states: ['/CR cs 0.1 0.2 0.3 sc', '0.2 0.4 0.6 rg', '/CR2 cs 0.1 0.2 0.3 sc'],
      xobjects: '/XObject<</Fm 5 0 R/PWFORM1 7 0 R>>',
      objects: [formStream, grayImage],
      others: [{ name: 'PWFORM1', value: pdfReference(7, 0) }],
    },
  ])('names one copy of a form for each state when the page draws it under $name many times', ({ states, xobjects, objects, others }) => {
    // Each state alone shows the content its copy of the form must have.
    const expected = states.map(state => {
      const single = loadDocument(documentBytes([{ resources: `${formSpaces}${xobjects}`, content: `${state} /Fm Do` }], objects));
      convertToCmyk(single, cmykOptions);
      const { names, text } = drawnForms(single);
      return text(names[0] ?? '');
    });
    const draws = Array.from({ length: 24 }, (_, index) => `${states[index % states.length] ?? ''} /Fm Do`);
    const document = loadDocument(documentBytes([{ resources: `${formSpaces}${xobjects}`, content: draws.join(' ') }], objects));
    const report = convertToCmyk(document, cmykOptions);
    const { names, text, xobjects: dictionary } = drawnForms(document);
    const copies = names.slice(0, states.length);
    expect(report.forms).toStrictEqual({ forms: states.length, clones: states.length - 1 });
    expect(new Set(copies).size).toBe(states.length);
    expect(names).toStrictEqual(draws.map((_, index) => copies[index % states.length]));
    expect(copies.map(name => text(name))).toStrictEqual(expected);
    expect(dictionary?.size).toBe(states.length + others.length);
    expect(others.map(({ name }) => dictionary?.get(pdfName(name).bytes))).toStrictEqual(others.map(({ value }) => value));
  });
});

// The page paints through a luminosity soft mask whose DeviceRGB group is object 6.
const maskPage = { resources: '/ExtGState<</GS<</SMask<</S/Luminosity/G 6 0 R>>>>>>', content: '/GS gs 1 0 0 rg 0 0 10 10 re f' };

const maskGroup = (resources: string, content: string): TestObject => ({
  number: 6,
  body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Group<</S/Transparency/CS/DeviceRGB>>/Resources<<${resources}>>`, content),
});

interface MaskResource {
  readonly entries: PdfDictionaryEntries;
  readonly data: Uint8Array | undefined;
}

// The stream, or the dictionary with its stream data decoded, that the mask group's resources name in the given category.
const maskResource = (document: LoadedDocument, category: string, name: string): MaskResource => {
  const group = document.get(pdfReference(6, 0));
  const internals = internalsOf(document);
  const resources = group.kind === 'stream' ? resolved(document, group.dictionary.get(pdfName('Resources').bytes)) : undefined;
  const named = resources?.kind === 'dictionary' ? resolved(document, resources.entries.get(pdfName(category).bytes)) : undefined;
  const object = named?.kind === 'dictionary' ? resolved(document, named.entries.get(pdfName(name).bytes)) : undefined;
  if (object?.kind === 'dictionary') {
    return { entries: object.entries, data: undefined };
  }
  if (object?.kind !== 'stream' || internals === undefined) {
    throw new Error(`the mask group names no ${category} ${name}`);
  }
  const data = decodedData(internals, object);
  if (typeof data === 'string') {
    throw new TypeError(data);
  }
  return { entries: object.dictionary, data };
};

const maskGroupSpace = (document: LoadedDocument): PdfObject | undefined => {
  const group = document.get(pdfReference(6, 0));
  const attributes = group.kind === 'stream' ? resolved(document, group.dictionary.get(pdfName('Group').bytes)) : undefined;
  return attributes?.kind === 'dictionary' ? attributes.entries.get(pdfName('CS').bytes) : undefined;
};

// Three vertices of a free-form triangle mesh, each a 2-bit flag, 8-bit x and y, and 8-bit red, green and blue.
const rgbTriangle = (): string => {
  const writer = new MeshBitWriter();
  for (const vertex of [
    [0, 0, 255, 0, 0],
    [10, 0, 0, 255, 0],
    [0, 10, 0, 0, 255],
  ]) {
    writer.write(2, 0);
    for (const value of vertex) {
      writer.write(8, value);
    }
    writer.alignByte();
  }
  return latin1Text(writer.finish());
};

const calGray = '[/CalGray<</WhitePoint[0.9505 1 1.089]/Gamma 2.2>>]';
const grayImage = (space: string): TestObject => ({
  number: 9,
  body: streamBody(`/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace${space}`, String.fromCodePoint(128)),
});
const grayProfileObject: TestObject = { number: 10, body: streamBody('/N 1', latin1Text(grayProfile)) };
const grayPaint = [
  { name: 'a CalGray image', resources: '/XObject<</Im 9 0 R>>', content: '/Im Do', objects: [grayImage(calGray)], category: 'XObject', key: 'Im' },
  {
    name: 'an ICC gray image',
    resources: '/XObject<</Im 9 0 R>>',
    content: '/Im Do',
    objects: [grayImage('[/ICCBased 10 0 R]'), grayProfileObject],
    category: 'XObject',
    key: 'Im',
  },
  {
    name: 'a CalGray axial shading',
    resources: '/Shading<</Sh1 9 0 R>>',
    content: '/Sh1 sh',
    objects: [{ number: 9, body: `<</ShadingType 2/ColorSpace${calGray}/Coords[0 0 10 0]/Function<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>>>` }],
    category: 'Shading',
    key: 'Sh1',
  },
] as const;

// ISO 32000-1:2008, 11.6.5.3, Table 146: Matte holds one value per component of the image's colour space, so it cannot stay on the gray image as three RGB values.
const softMasked = (matte: string, mask = '/Width 1/Height 1/BitsPerComponent 8', maskData = String.fromCodePoint(128)): ReadonlyArray<TestObject> => [
  maskGroup('/XObject<</Im 9 0 R>>', '/Im Do'),
  {
    number: 9,
    body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceRGB/SMask 10 0 R', String.fromCodePoint(200, 100, 50)),
  },
  {
    number: 10,
    body: streamBody(`/Type/XObject/Subtype/Image${mask}/ColorSpace/DeviceGray${matte}`, maskData),
  },
];

// A 1 by 1 DeviceRGB image with the given extra entries and samples, whose soft mask is a valid preblended image.
const preblendedImage = (entries: string, data: string): ReadonlyArray<TestObject> => [
  { number: 9, body: streamBody(`/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceRGB${entries}/SMask 10 0 R`, data) },
  {
    number: 10,
    body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceGray/Matte[1 0 0]', String.fromCodePoint(128)),
  },
];

const middlePixel = (document: LoadedDocument): Array<number> => {
  const { width, height, rgba } = renderPage(document, 0);
  const offset = (Math.floor(height / 2) * width + Math.floor(width / 2)) * 4;
  return [...rgba.subarray(offset, offset + 4)];
};

// The colour of an inline image of one pixel as the page is written and as conversion leaves it.
const inlineColors = (parameters: string): { source: Array<number>; converted: Array<number> } => {
  const content = `0 0 1 rg 100 0 0 100 0 0 cm BI /W 1 /H 1 /F /AHx ${parameters} ID FF0000> EI`;
  const document = loadDocument(documentBytes([{ resources: '', content }], []));
  const source = middlePixel(document);
  convertToCmyk(document, cmykOptions);
  return { source, converted: middlePixel(document) };
};

// ISO 32000-1:2008, 7.3.7 leaves the value of a repeated key undefined, and 8.9.7, Table 93 gives each key of an inline image two spellings.
describe('inline images that write a key more than once', () => {
  const inverted = '[1 0 1 0 1 0]';

  it.each([
    { twice: `/BPC 8 /CS /RGB /D [0 1 0 1 0 1] /D ${inverted}`, drawn: `/BPC 8 /CS /RGB /D ${inverted}`, other: '/BPC 8 /CS /RGB' },
    { twice: `/BPC 8 /CS /RGB /D [0 1 0 1 0 1] /Decode ${inverted}`, drawn: `/BPC 8 /CS /RGB /D ${inverted}`, other: '/BPC 8 /CS /RGB' },
    { twice: `/BPC 8 /CS /RGB /Decode [0 1 0 1 0 1] /D ${inverted}`, drawn: `/BPC 8 /CS /RGB /D ${inverted}`, other: '/BPC 8 /CS /RGB' },
    { twice: '/BPC 8 /CS /RGB /CS /G', drawn: '/BPC 8 /CS /G', other: '/BPC 8 /CS /RGB' },
    { twice: '/BPC 8 /ColorSpace /G /CS /RGB', drawn: '/BPC 8 /CS /RGB', other: '/BPC 8 /CS /G' },
    { twice: '/BPC 1 /D [1 0] /IM false /IM true', drawn: '/BPC 1 /D [1 0] /IM true', other: '/BPC 1 /CS /G /D [1 0]' },
    { twice: '/BPC 1 /CS /G /D [1 0] /IM true /ImageMask false', drawn: '/BPC 1 /CS /G /D [1 0]', other: '/BPC 1 /D [1 0] /IM true' },
  ])('converts the value that renderPage draws of $twice', ({ twice, drawn, other }) => {
    const alone = inlineColors(drawn);
    expect(inlineColors(twice)).toStrictEqual(alone);
    expect(inlineColors(other).source).not.toStrictEqual(alone.source);
  });
});

// What converting an image of 64 pixels that take `colors` in turn is charged, in a luminosity mask whose group is in an ICCBased RGB space and becomes gray.
const chargedMaskImage = (colors: ReadonlyArray<string>): number => {
  const row = Array.from({ length: 64 }, (_, pixel) => colors[pixel % colors.length] ?? '').join('');
  const objects = [
    { number: 6, body: maskGroup('/XObject<</Im 9 0 R>>', '/Im Do').body.replace('/CS/DeviceRGB', '/CS[/ICCBased 5 0 R]') },
    { number: 5, body: streamBody('/N 3', latin1Text(srgbBytes)) },
    { number: 9, body: streamBody('/Type/XObject/Subtype/Image/Width 64/Height 1/BitsPerComponent 8/ColorSpace[/ICCBased 5 0 R]', row) },
  ];
  const document = loadDocument(documentBytes([maskPage], objects));
  const budget = createBudget([document]);
  budget.run(() => convertToCmyk(document, { ...cmykOptions, luminosityGroups: 'gray' }));
  return budget.processedBytes.spent;
};

describe('luminosity soft masks', () => {
  // ISO 32000-1:2008, 11.6.5.2, Table 144: a Luminosity soft mask derives its values from its group, which becomes DeviceGray, so red, green and blue paint becomes 0.3, 0.59 and 0.11 gray.
  it('converts an RGB image the mask draws into a gray image', () => {
    const document = loadDocument(
      documentBytes(
        [maskPage],
        [
          maskGroup('/XObject<</Im 9 0 R>>', '/Im Do'),
          {
            number: 9,
            body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceRGB', String.fromCodePoint(255, 0, 0)),
          },
        ],
      ),
    );
    convertToCmyk(document, cmykOptions);
    const image = maskResource(document, 'XObject', 'Im');
    expect([maskGroupSpace(document), image.entries.get(pdfName('ColorSpace').bytes), image.data]).toStrictEqual([
      pdfName('DeviceGray'),
      pdfName('DeviceGray'),
      Uint8Array.of(77),
    ]);
  });

  // ISO 32000-1:2008, 8.6.8, Table 74: cs and CS look any name but those of the device spaces and Pattern up in the ColorSpace resources. A name that no resource defines is read as the device space it abbreviates in an inline image (8.9.7, Table 94).
  it.each([
    { name: 'RGB and G where no resource has the name', spaces: '/Other[/ICCBased 9 0 R]', rgb: 'RGB', gray: 'G' },
    { name: 'RGB and G as resources that are the device spaces', spaces: '/RGB/DeviceRGB/G[/DeviceGray]', rgb: 'RGB', gray: 'G' },
    { name: 'resources of other names that are the device spaces', spaces: '/C1 9 0 R/C2/DeviceGray', rgb: 'C1', gray: 'C2' },
    { name: 'resources whose names say the other device space', spaces: '/G/DeviceRGB/RGB/DeviceGray', rgb: 'G', gray: 'RGB' },
    { name: 'the device spaces by name, whatever resource has it', spaces: '/DeviceRGB/DeviceGray/DeviceGray/DeviceRGB', rgb: 'DeviceRGB', gray: 'DeviceGray' },
  ])('reads $name as the device spaces that the content of a mask selects', ({ spaces, rgb, gray }) => {
    const content = `/${rgb} cs 1 0 0 sc /${gray} CS 0.4 SC 0 0 5 5 re B /${rgb} CS 0 1 0 SC /${gray} cs 0.2 sc 0 0 5 5 re B`;
    const written = `/DeviceGray cs 0.3 g /${gray} CS 0.4 SC 0 0 5 5 re B /DeviceGray CS 0.59 G /${gray} cs 0.2 sc 0 0 5 5 re B`;
    for (const luminosityGroups of ['keep', 'gray'] as const) {
      const document = loadDocument(documentBytes([maskPage], [maskGroup(`/ColorSpace<<${spaces}>>`, content), { number: 9, body: '[/DeviceRGB]' }]));
      convertToCmyk(document, { ...cmykOptions, luminosityGroups });
      expect([maskGroupSpace(document), streamText(document, 6)]).toStrictEqual([pdfName('DeviceGray'), written]);
    }
  });

  it.each([
    { name: 'RGB', operands: '1 0 0' },
    { name: 'G', operands: '0.4' },
    { name: 'DeviceCMYK', operands: '0 0 0 1' },
  ])('refuses content of a mask that selects /$name where it is no device space of RGB or gray, and leaves the document unchanged', ({ name, operands }) => {
    const spaces = `/ColorSpace<</RGB[/CalRGB<</WhitePoint[0.9505 1 1.089]>>]/G${calGray}/DeviceCMYK/DeviceRGB>>`;
    const bytes = documentBytes([maskPage], [maskGroup(spaces, `/${name} cs ${operands} sc 0 0 5 5 re f`)]);
    const { error, before, after } = refusal(loadDocument(bytes), cmykOptions);
    expect([error, after]).toStrictEqual([expect.any(UnsupportedFeatureError), before]);
  });

  // A Decode array can map a sample outside the 0 to 1 range of an RGB component, and the component is clipped to that range before the mask takes its luminosity.
  it.each([
    { name: 'above 1', decode: '[0 2 0 1 0 1]', samples: [255, 0, 0], gray: 77 },
    { name: 'below 0', decode: '[-1 1 0 1 0 1]', samples: [0, 255, 0], gray: 150 },
  ])('clips an RGB image component the Decode array maps $name before converting it to gray', ({ decode, samples, gray }) => {
    const document = loadDocument(
      documentBytes(
        [maskPage],
        [
          maskGroup('/XObject<</Im 9 0 R>>', '/Im Do'),
          {
            number: 9,
            body: streamBody(
              `/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceRGB/Decode${decode}`,
              String.fromCodePoint(...samples),
            ),
          },
        ],
      ),
    );
    convertToCmyk(document, cmykOptions);
    expect(maskResource(document, 'XObject', 'Im').data).toStrictEqual(Uint8Array.of(gray));
  });

  it.each(['/DeviceRGB', '[/CalRGB<</WhitePoint[0.9505 1 1.089]/Gamma[2.2 2.2 2.2]>>]'])(
    'gives a backdrop component outside the range of %s the value nearest to it',
    space => {
      const backdrop = (components: string): PdfObject | undefined => {
        const page = { ...maskPage, resources: maskPage.resources.replace('/G 6 0 R', `/G 6 0 R/BC[${components}]`) };
        const group = maskGroup('', '');
        const body = typeof group.body === 'string' ? group.body.replace('/DeviceRGB', space) : group.body;
        const document = loadDocument(documentBytes([page], [{ ...group, body }]));
        convertToCmyk(document, { ...cmykOptions, luminosityGroups: 'gray' });
        return entryAt(document, pdfReference(100, 0), ['Resources', 'ExtGState', 'GS', 'SMask', 'BC']);
      };
      expect(backdrop('2 -1 0.5')).toStrictEqual(backdrop('1 0 0.5'));
      expect(backdrop('1 0 0.5')).not.toStrictEqual(backdrop('0.9 0 0.5'));
    },
  );

  const maskImage = {
    number: 9,
    body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceRGB', String.fromCodePoint(255, 0, 0)),
  };
  it.each([
    { name: 'an RGB image only the mask draws', page: maskPage, group: maskGroup('/XObject<</Im 9 0 R>>', '/Im Do'), objects: [maskImage], remaining: [] },
    {
      name: 'an RGB image the page also draws',
      page: { resources: `${maskPage.resources}/XObject<</Im 9 0 R>>`, content: `${maskPage.content} /Im Do` },
      group: maskGroup('/XObject<</Im 9 0 R>>', '/Im Do'),
      objects: [maskImage],
      remaining: [9],
    },
    {
      name: 'an RGB form only the mask draws',
      page: maskPage,
      group: maskGroup('/XObject<</Fm 9 0 R>>', '/Fm Do'),
      objects: [{ number: 9, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<<>>', '0 1 0 rg 0 0 10 10 re f') }],
      remaining: [],
    },
    {
      name: 'an RGB form, its indirect resources and the image it draws, which only the mask draws',
      page: maskPage,
      group: maskGroup('/XObject<</Fm 9 0 R>>', '/Fm Do'),
      objects: [
        { number: 9, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources 10 0 R', '/Im Do') },
        { number: 10, body: '<</XObject<</Im 11 0 R>>>>' },
        { ...maskImage, number: 11 },
      ],
      remaining: [],
    },
    {
      name: 'an RGB image the mask draws through an indirect XObject dictionary',
      page: maskPage,
      group: maskGroup('/XObject 10 0 R', '/Im Do'),
      objects: [
        { number: 10, body: '<</Im 11 0 R>>' },
        { ...maskImage, number: 11 },
      ],
      remaining: [],
    },
    {
      name: 'an RGB axial shading the mask paints through an indirect Shading dictionary',
      page: maskPage,
      group: maskGroup('/Shading 10 0 R', '/Sh1 sh'),
      objects: [
        { number: 10, body: '<</Sh1 11 0 R>>' },
        { number: 11, body: '<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 10 0]/Function<</FunctionType 2/Domain[0 1]/C0[1 0 0]/C1[0 0 1]/N 1>>>>' },
      ],
      remaining: [],
    },
    {
      name: 'an RGB axial shading and its function only the mask paints',
      page: maskPage,
      group: maskGroup('/Shading<</Sh1 9 0 R>>', '/Sh1 sh'),
      objects: [
        { number: 9, body: '<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 10 0]/Function 10 0 R>>' },
        { number: 10, body: '<</FunctionType 2/Domain[0 1]/C0[1 0 0]/C1[0 0 1]/N 1>>' },
      ],
      remaining: [],
    },
  ])('removes $name when its gray replacement leaves it unused', ({ page, group, objects, remaining }) => {
    const document = loadDocument(documentBytes([page], [group, ...objects]));
    convertToCmyk(document, cmykOptions);
    const reloaded = loadDocument(document.save().toBytes());
    expect([9, 10, 11].filter(number => reloaded.get(pdfReference(number, 0)).kind !== 'null')).toStrictEqual(remaining);
  });

  // ISO 32000-1:2008, 8.9.6.4: a colour-key mask tests the raw RGB samples, so the gray image gets a stencil that keys the same pixels.
  it('keys the same pixels of a colour-keyed RGB image the mask draws as gray', () => {
    const document = loadDocument(
      documentBytes(
        [maskPage],
        [
          maskGroup('/XObject<</Im 9 0 R>>', '/Im Do'),
          {
            number: 9,
            // Red is keyed and green is not, and both become gray 77.
            body: streamBody(
              '/Type/XObject/Subtype/Image/Width 2/Height 1/BitsPerComponent 8/ColorSpace/DeviceRGB/Mask[200 255 0 10 0 10]',
              String.fromCodePoint(255, 0, 0, 0, 130, 0),
            ),
          },
        ],
      ),
    );
    convertToCmyk(document, cmykOptions);
    const image = maskResource(document, 'XObject', 'Im');
    const key = resolved(document, image.entries.get(pdfName('Mask').bytes));
    const internals = internalsOf(document);
    const stencil = key?.kind === 'stream' && internals !== undefined ? decodedData(internals, key) : 'no stencil mask';
    const entry = (name: string): PdfObject | undefined => (key?.kind === 'stream' ? key.dictionary.get(pdfName(name).bytes) : undefined);
    expect([image.entries.get(pdfName('ColorSpace').bytes), image.data]).toStrictEqual([pdfName('DeviceGray'), Uint8Array.of(77, 77)]);
    expect([entry('ImageMask'), entry('Width'), entry('Height'), entry('BitsPerComponent'), stencil]).toStrictEqual([
      { kind: 'boolean', value: true },
      { kind: 'integer', value: 2 },
      { kind: 'integer', value: 1 },
      { kind: 'integer', value: 1 },
      Uint8Array.of(0b1000_0000),
    ]);
  });

  // A 16 by 4 RGB image of 8 bits per component holds 192 input bytes and 64 gray bytes, and a colour key adds a 1-bit stencil of 8 bytes.
  const stencilBudget = (key: string, maxDecodedBytes: number) => {
    const samples = String.fromCodePoint(...Array.from({ length: 192 }, (_, index) => (index % 3 === 0 ? 255 : 0)));
    const image = { number: 9, body: streamBody(`/Type/XObject/Subtype/Image/Width 16/Height 4/BitsPerComponent 8/ColorSpace/DeviceRGB${key}`, samples) };
    const page = { ...maskPage, content: '/GS gs 0 0 10 10 re n' };
    const document = loadDocument(documentBytes([page], [maskGroup('/XObject<</Im 9 0 R>>', '/Im Do'), image]), { maxDecodedBytes });
    return () => convertTransparencyGroups(document, { sourceRgbProfile: parseIccProfile(srgbBytes), outputProfile: parseIccProfile(fograBytes) });
  };

  it.each([
    { name: 'a colour-keyed image whose stencil reaches the limit', key: '/Mask[200 255 0 10 0 10]', limit: 264 },
    { name: 'an image without a colour key one byte under the keyed limit', key: '', limit: 263 },
  ])('converts $name of maxDecodedBytes', ({ key, limit }) => {
    expect(stencilBudget(key, limit)()).toMatchObject({ groups: 1 });
  });

  it('refuses a colour-keyed image whose stencil exceeds maxDecodedBytes by one byte', () => {
    const convert = stencilBudget('/Mask[200 255 0 10 0 10]', 263);
    expect(convert).toThrow(ResourceLimitError);
    expect(convert).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
  });

  it('converts an RGB axial shading the mask paints into a gray shading', () => {
    const document = loadDocument(
      documentBytes(
        [maskPage],
        [
          maskGroup('/Shading<</Sh1 9 0 R>>', '/Sh1 sh'),
          { number: 9, body: '<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 10 0]/Function 10 0 R>>' },
          { number: 10, body: '<</FunctionType 2/Domain[0 1]/C0[1 0 0]/C1[0 0 1]/N 1>>' },
        ],
      ),
    );
    convertToCmyk(document, cmykOptions);
    const shading = maskResource(document, 'Shading', 'Sh1');
    const functionValue = resolved(document, shading.entries.get(pdfName('Function').bytes));
    const internals = internalsOf(document);
    const data = functionValue?.kind === 'stream' && internals !== undefined ? decodedData(internals, functionValue) : 'no sampled function';
    if (functionValue?.kind !== 'stream' || typeof data === 'string') {
      throw new Error('the gray shading has no sampled function');
    }
    const gray = createPdfFunction({ kind: 'stream', dictionary: functionValue.dictionary, data });
    expect([maskGroupSpace(document), shading.entries.get(pdfName('ColorSpace').bytes)]).toStrictEqual([pdfName('DeviceGray'), pdfName('DeviceGray')]);
    expect(gray([0])[0]).toBeCloseTo(0.3, 3);
    expect(gray([1])[0]).toBeCloseTo(0.11, 3);
  });

  it('converts an RGB mesh shading the mask paints into gray vertices', () => {
    const document = loadDocument(
      documentBytes(
        [maskPage],
        [
          maskGroup('/Shading<</Sh1 9 0 R>>', '/Sh1 sh'),
          {
            number: 9,
            body: streamBody(
              '/ShadingType 4/ColorSpace/DeviceRGB/BitsPerCoordinate 8/BitsPerComponent 8/BitsPerFlag 2/Decode[0 10 0 10 0 1 0 1 0 1]',
              rgbTriangle(),
            ),
          },
        ],
      ),
    );
    convertToCmyk(document, cmykOptions);
    const shading = maskResource(document, 'Shading', 'Sh1');
    const reader = new MeshBitReader(shading.data ?? new Uint8Array());
    const records: Array<ReadonlyArray<number>> = [];
    while (reader.remainingBits > 0) {
      records.push([reader.read(2), reader.read(8), reader.read(8), reader.read(8)]);
      reader.alignByte();
    }
    expect([maskGroupSpace(document), shading.entries.get(pdfName('ColorSpace').bytes)]).toStrictEqual([pdfName('DeviceGray'), pdfName('DeviceGray')]);
    expect(records).toStrictEqual([
      [0, 0, 0, 77],
      [0, 10, 0, 150],
      [0, 0, 10, 28],
    ]);
  });

  // A group listed under XObject but never drawn with Do only supplies mask values, so it is converted in place, while one that a drawn form draws keeps its page colour and the mask gets a copy.
  it.each([
    { name: 'listed in the page resources but never drawn', resources: '/XObject<</Fx 6 0 R>>', content: '', objects: [], copied: false },
    {
      name: 'listed by a form the page lists but never draws',
      resources: '/XObject<</Fm 9 0 R>>',
      content: '',
      objects: [{ number: 9, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<</XObject<</Fx 6 0 R>>>>', '/Fx Do') }],
      copied: false,
    },
    {
      name: 'drawn by a form the page draws',
      resources: '/XObject<</Fm 9 0 R>>',
      content: ' /Fm Do',
      objects: [{ number: 9, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<</XObject<</Fx 6 0 R>>>>', '/Fx Do') }],
      copied: true,
    },
  ])('converts a luminosity group $name', ({ resources, content, objects, copied }) => {
    const document = loadDocument(
      documentBytes(
        [{ resources: `${maskPage.resources}${resources}`, content: `${maskPage.content}${content}` }],
        [maskGroup('', '0 1 0 rg 0 0 10 10 re f'), ...objects],
      ),
    );
    convertToCmyk(document, cmykOptions);
    const states = resolved(document, document.page(0).resources().get(pdfName('ExtGState').bytes));
    const state = states?.kind === 'dictionary' ? resolved(document, states.entries.get(pdfName('GS').bytes)) : undefined;
    const softMask = state?.kind === 'dictionary' ? resolved(document, state.entries.get(pdfName('SMask').bytes)) : undefined;
    const group = softMask?.kind === 'dictionary' ? softMask.entries.get(pdfName('G').bytes) : undefined;
    if (group?.kind !== 'reference') {
      throw new Error('the soft mask has no group reference');
    }
    expect([group.objectNumber !== 6, streamText(document, group.objectNumber)]).toStrictEqual([copied, '0.59 g 0 0 10 10 re f']);
    expect([streamText(document, 6), maskGroupSpace(document)]).toStrictEqual(
      copied ? [`${pageCmyk('rg', '0 1 0')}k 0 0 10 10 re f`, pdfName('DeviceCMYK')] : ['0.59 g 0 0 10 10 re f', pdfName('DeviceGray')],
    );
  });

  it('converts a form the page and the mask both draw into CMYK for the page and gray for the mask', () => {
    const document = loadDocument(
      documentBytes(
        [{ resources: `${maskPage.resources}/XObject<</Fm 9 0 R>>`, content: `${maskPage.content} /Fm Do` }],
        [
          maskGroup('/XObject<</Fm 9 0 R>>', '/Fm Do'),
          { number: 9, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<<>>', '0 1 0 rg 0 0 10 10 re f') },
        ],
      ),
    );
    convertToCmyk(document, cmykOptions);
    const masked = maskResource(document, 'XObject', 'Fm');
    expect([latin1Text(masked.data ?? new Uint8Array()), streamText(document, 9)]).toStrictEqual([
      '0.59 g 0 0 10 10 re f',
      expect.stringMatching(/^(?:[\d.]+ ){4}k 0 0 10 10 re f$/u),
    ]);
  });

  // ISO 32000-1:2008, 11.6.5.2: the mask takes its values from the group's own paint, so calibrated gray paint that the other passes would turn into CMYK inside the gray group is refused.
  it.each(grayPaint)('refuses $name in an RGB luminosity mask and leaves the document unchanged', ({ resources, content, objects }) => {
    const { error, before, after } = refusal(loadDocument(documentBytes([maskPage], [maskGroup(resources, content), ...objects])), cmykOptions);
    expect(after).toStrictEqual(before);
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error instanceof Error ? error.message : error).toMatch(/calibrated gray/u);
  });

  it.each(grayPaint)('keeps $name in an RGB luminosity mask when calibrated gray is kept', ({ resources, content, objects, category, key }) => {
    const bytes = documentBytes([maskPage], [maskGroup(resources, content), ...objects]);
    const document = loadDocument(bytes);
    convertToCmyk(document, { ...cmykOptions, iccGray: 'keep' });
    const source = maskResource(loadDocument(bytes), category, key);
    const paint = maskResource(document, category, key);
    const space = pdfName('ColorSpace').bytes;
    expect([maskGroupSpace(document), paint.entries.get(space), paint.data]).toStrictEqual([pdfName('DeviceGray'), source.entries.get(space), source.data]);
  });

  it('refuses an RGB image with a preblended soft mask in an RGB luminosity mask and leaves the document unchanged', () => {
    const { error, before, after } = refusal(loadDocument(documentBytes([maskPage], softMasked('/Matte[1 0 0]'))), cmykOptions);
    expect(after).toStrictEqual(before);
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error instanceof Error ? error.message : error).toMatch(/Matte/u);
  });

  // ISO 32000-1:2008, 11.6.5.3, Table 146: a Matte with other than one value per image component, a preblended soft mask of another size, or a soft mask that is not a valid image (8.9.5) is malformed rather than unsupported.
  it.each([
    { name: 'one Matte value for an RGB image', matte: '/Matte[1]', mask: undefined, maskData: undefined },
    { name: 'a non-numeric Matte value', matte: '/Matte[/A 0 0]', mask: undefined, maskData: undefined },
    { name: 'a preblended soft mask wider than the image', matte: '/Matte[1 0 0]', mask: '/Width 2/Height 1/BitsPerComponent 8', maskData: 'A' },
    { name: 'a preblended soft mask taller than the image', matte: '/Matte[1 0 0]', mask: '/Width 1/Height 2/BitsPerComponent 8', maskData: 'A' },
    { name: 'a preblended soft mask of 3 bits per component', matte: '/Matte[1 0 0]', mask: '/Width 1/Height 1/BitsPerComponent 3', maskData: 'A' },
    { name: 'a preblended soft mask with a one-value Decode', matte: '/Matte[1 0 0]', mask: '/Width 1/Height 1/BitsPerComponent 8/Decode[0]', maskData: 'A' },
    {
      name: 'a preblended soft mask with a non-numeric Decode',
      matte: '/Matte[1 0 0]',
      mask: '/Width 1/Height 1/BitsPerComponent 8/Decode[/A /B]',
      maskData: 'A',
    },
    { name: 'a preblended soft mask with no samples', matte: '/Matte[1 0 0]', mask: undefined, maskData: '' },
  ])('rejects $name in an RGB luminosity mask as invalid and leaves the document unchanged', ({ matte, mask, maskData }) => {
    const { error, before, after } = refusal(loadDocument(documentBytes([maskPage], softMasked(matte, mask, maskData))), cmykOptions);
    expect(after).toStrictEqual(before);
    expect(error).toBeInstanceOf(ValidationError);
    expect(error).toMatchObject({ reason: 'color-space' });
  });

  // ISO 32000-1:2008, 8.9.5, Table 89: an image needs a Width, a Height, 1, 2, 4, 8 or 16 bits per component and the samples they imply, so paint the mask cannot convert is still rejected as malformed when it is.
  it.each([
    {
      name: 'an RGB image with too few samples and a preblended soft mask',
      resources: '/XObject<</Im 9 0 R>>',
      content: '/Im Do',
      objects: preblendedImage('', 'AB'),
    },
    {
      name: 'an RGB image with a one-value Decode and a preblended soft mask',
      resources: '/XObject<</Im 9 0 R>>',
      content: '/Im Do',
      objects: preblendedImage('/Decode[0]', 'ABC'),
    },
    {
      name: 'an RGB image with a one-range colour key and a preblended soft mask',
      resources: '/XObject<</Im 9 0 R>>',
      content: '/Im Do',
      objects: preblendedImage('/Mask[0 1]', 'ABC'),
    },
    {
      name: 'an RGB image of 3 bits per component',
      resources: '/XObject<</Im 9 0 R>>',
      content: '/Im Do',
      objects: [{ number: 9, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 3/ColorSpace/DeviceRGB', 'AB') }],
    },
    {
      name: 'a CalGray image with too few samples',
      resources: '/XObject<</Im 9 0 R>>',
      content: '/Im Do',
      objects: [{ number: 9, body: streamBody(`/Type/XObject/Subtype/Image/Width 2/Height 2/BitsPerComponent 8/ColorSpace${calGray}`, 'A') }],
    },
    {
      name: 'a CalGray image of 3 bits per component',
      resources: '/XObject<</Im 9 0 R>>',
      content: '/Im Do',
      objects: [{ number: 9, body: streamBody(`/Type/XObject/Subtype/Image/Width 2/Height 2/BitsPerComponent 3/ColorSpace${calGray}`, 'AB') }],
    },
    {
      name: 'a CalGray image without a Width',
      resources: '/XObject<</Im 9 0 R>>',
      content: '/Im Do',
      objects: [{ number: 9, body: streamBody(`/Type/XObject/Subtype/Image/Height 2/BitsPerComponent 8/ColorSpace${calGray}`, 'ABCD') }],
    },
    {
      name: 'a CalGray axial shading without a Function',
      resources: '/Shading<</Sh1 9 0 R>>',
      content: '/Sh1 sh',
      objects: [{ number: 9, body: `<</ShadingType 2/ColorSpace${calGray}/Coords[0 0 10 0]>>` }],
    },
    {
      name: 'an RGB axial shading without a Function after a preblended RGB image',
      resources: '/XObject<</Im 9 0 R>>/Shading<</Sh1 11 0 R>>',
      content: '/Im Do /Sh1 sh',
      objects: [...preblendedImage('', 'ABC'), { number: 11, body: '<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 10 0]>>' }],
    },
  ])('rejects $name in an RGB luminosity mask as invalid and leaves the document unchanged', ({ resources, content, objects }) => {
    const { error, before, after } = refusal(loadDocument(documentBytes([maskPage], [maskGroup(resources, content), ...objects])), cmykOptions);
    expect(after).toStrictEqual(before);
    expect(error).toBeInstanceOf(ValidationError);
    expect(error).toMatchObject({ reason: 'color-space' });
  });

  // A shading function of an RGB space returns one value per RGB component.
  it.each([
    {
      name: 'an RGB axial shading whose function returns one value',
      body: `<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 10 0]/Function${exponential('0', '1')}>>`,
    },
    {
      name: 'an RGB axial shading whose function returns four values',
      body: `<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 10 0]/Function${exponential('0 0 0 0', '1 1 1 1')}>>`,
    },
    {
      name: 'a CalRGB radial shading whose function returns one value',
      body: `<</ShadingType 3/ColorSpace[/CalRGB<</WhitePoint[0.9505 1 1.089]>>]/Coords[0 0 0 0 0 10]/Function${exponential('0', '1')}>>`,
    },
    {
      name: 'an RGB axial shading whose stitched functions return one value',
      body: `<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 10 0]/Function<</FunctionType 3/Domain[0 1]/Functions[${exponential('0', '1')} ${exponential('1', '0')}]/Bounds[0.5]/Encode[0 1 0 1]>>>>`,
    },
    {
      name: 'an RGB triangle mesh whose function returns one value',
      body: streamBody(
        `/ShadingType 4/ColorSpace/DeviceRGB/BitsPerCoordinate 8/BitsPerComponent 8/BitsPerFlag 8/Decode[0 100 0 100 0 1]/Function${exponential('0', '1')}`,
        triangle,
      ),
    },
  ])('rejects $name in an RGB luminosity mask as a page does and leaves the document unchanged', ({ body }) => {
    const shading = { number: 9, body };
    const onPage = refusal(loadDocument(documentBytes([{ resources: '/Shading<</Sh1 9 0 R>>', content: '/Sh1 sh' }], [shading])), cmykOptions);
    const { error, before, after } = refusal(loadDocument(documentBytes([maskPage], [maskGroup('/Shading<</Sh1 9 0 R>>', '/Sh1 sh'), shading])), cmykOptions);
    expect(after).toStrictEqual(before);
    expect(onPage.error).toBeInstanceOf(InvalidArgumentError);
    expect(error).toBeInstanceOf(InvalidArgumentError);
    expect(error).toMatchObject({ code: 'invalid-argument', reason: undefined });
  });

  // Each image counts its rows times its row bytes against maxImageBytes: 3 bytes for a pixel of an RGB image, and 1 for one of a gray soft mask.
  it.each([
    { name: 'an RGB image', objects: [maskGroup('/XObject<</Im 9 0 R>>', '/Im Do'), maskImage], declared: 3, reached: 'converted' },
    {
      name: 'an inline RGB image',
      objects: [maskGroup('', `BI/W 1/H 2/BPC 8/CS/RGB ID ${String.fromCodePoint(255, 0, 0, 0, 255, 0)} EI`)],
      declared: 6,
      reached: 'converted',
    },
    { name: 'an RGB image and its preblended soft mask', objects: softMasked('/Matte[1 0 0]'), declared: 4, reached: 'UnsupportedFeatureError undefined' },
  ])('counts $name that an RGB luminosity mask draws against maxImageBytes', ({ objects, declared, reached }) => {
    const profiles = { sourceRgbProfile: parseIccProfile(srgbBytes), outputProfile: parseIccProfile(fograBytes) };
    const outcome = (maxImageBytes: number): string => {
      try {
        const document = loadDocument(documentBytes([maskPage], objects), { maxImageBytes });
        withDocumentOperation(document, () => convertTransparencyGroupsRaw(document, profiles));
        return 'converted';
      } catch (error: unknown) {
        return error instanceof ResourceLimitError || error instanceof UnsupportedFeatureError ? `${error.name} ${String(error.reason)}` : String(error);
      }
    };
    expect([outcome(declared), outcome(declared - 1)]).toStrictEqual([reached, 'ResourceLimitError max-image-bytes']);
  });

  const FORM = '/Type/XObject/Subtype/Form/BBox[0 0 10 10]';

  // Each of 30 forms draws the next under two names, so 2 to the 30 paths lead to the last.
  it('converts each form that a mask draws once however many paths lead to it', () => {
    const levels = 30;
    const forms = Array.from({ length: levels }, (_, index) => {
      const next = `${String(11 + index)} 0 R`;
      const last = index === levels - 1;
      return { number: 10 + index, body: streamBody(`${FORM}/Resources<</XObject<</A ${next}/B ${next}>>>>`, last ? '1 0 0 rg 0 0 1 1 re f' : '/A Do /B Do') };
    });
    const document = loadDocument(documentBytes([maskPage], [maskGroup('/XObject<</A 10 0 R/B 10 0 R>>', '/A Do /B Do'), ...forms]));
    convertToCmyk(document, cmykOptions);
    const contents: Array<string> = [];
    const same: Array<boolean> = [];
    let holder = 6;
    for (let level = 0; level < levels; level++) {
      const [first, second] = ['A', 'B'].map(name => entryAt(document, pdfReference(holder, 0), ['Resources', 'XObject', name]));
      if (first?.kind !== 'reference' || second?.kind !== 'reference') {
        throw new Error(`level ${String(level)} names no forms`);
      }
      same.push(first.objectNumber === second.objectNumber);
      holder = first.objectNumber;
      contents.push(streamText(document, holder));
    }
    expect([contents, same]).toStrictEqual([
      [...Array.from({ length: levels - 1 }, () => '/A Do /B Do'), '0.3 g 0 0 1 1 re f'],
      Array.from({ length: levels }, () => true),
    ]);
  });

  // Form 10 starts a chain of `depth` forms, which form 9 draws one level deeper after the group has drawn it.
  it.each([
    ['converts', 6, 'converted'],
    ['refuses', 7, 'ResourceLimitError max-nesting'],
  ])('%s a chain of %i forms drawn again one level deeper under a nesting limit of 8', (_, depth, expected) => {
    const chain = Array.from({ length: depth }, (_item, index) => ({
      number: 10 + index,
      body: streamBody(`${FORM}/Resources<</XObject<</Fm ${String(11 + index)} 0 R>>>>`, index === depth - 1 ? '1 0 0 rg' : '/Fm Do'),
    }));
    const objects = [
      maskGroup('/XObject<</A 10 0 R/B 9 0 R>>', '/A Do /B Do'),
      { number: 9, body: streamBody(`${FORM}/Resources<</XObject<</Fm 10 0 R>>>>`, '/Fm Do') },
      ...chain,
    ];
    let outcome = 'converted';
    try {
      convertToCmyk(loadDocument(documentBytes([maskPage], objects), { maxNesting: 8 }), cmykOptions);
    } catch (error: unknown) {
      outcome = error instanceof ResourceLimitError ? `${error.name} ${error.reason}` : String(error);
    }
    expect(outcome).toBe(expected);
  });

  it('gives the forms of a mask that share one Resources one gray copy of it, in which each image they draw is converted once', () => {
    const document = loadDocument(
      documentBytes(
        [maskPage],
        [
          maskGroup('/XObject<</A 10 0 R/B 11 0 R>>', '/A Do /B Do'),
          { number: 10, body: streamBody(`${FORM}/Resources 12 0 R`, '/Im Do') },
          { number: 11, body: streamBody(`${FORM}/Resources 12 0 R`, '/Im Do /Same Do') },
          { number: 12, body: '<</XObject<</Im 9 0 R/Same 9 0 R/Other 13 0 R>>>>' },
          maskImage,
          { ...maskImage, number: 13 },
        ],
      ),
    );
    convertToCmyk(document, cmykOptions);
    const [first, second] = ['A', 'B'].map(name => maskResource(document, 'XObject', name).entries.get(pdfName('Resources').bytes));
    const names = ['Im', 'Same', 'Other'].map(name => entryAt(document, first, ['XObject', name]));
    expect(first?.kind).toBe('reference');
    expect(second).toStrictEqual(first);
    expect(names[1]).toStrictEqual(names[0]);
    expect([names[0]?.kind === 'reference' && names[0].objectNumber > 100, names[2]]).toStrictEqual([true, pdfReference(13, 0)]);
  });

  // GT is a state without a mask, so selecting it instead costs what reading the content does.
  it.each([
    ['converts', '/DeviceRGB'],
    ['keeps', '[/CalRGB<</WhitePoint[0.9505 1 1.089]>>]'],
  ])('reads the group of a mask whose space it %s once however often content selects the mask', (_, space) => {
    const spent = (state: string): number => {
      const page = {
        resources: `/ExtGState<</GS<</SMask<</S/Luminosity/G 6 0 R>>>>/GT<</LW 1>>>>`,
        content: `/GS gs ${`/${state} gs `.repeat(20)}0 0 10 10 re f`,
      };
      const group = { number: 6, body: maskGroup('', '0 1 0 rg 0 0 10 10 re f '.repeat(100)).body.replace('/CS/DeviceRGB', `/CS${space}`) };
      const document = loadDocument(documentBytes([page], [group]));
      const budget = createBudget([document]);
      budget.run(() => convertToCmyk(document, cmykOptions));
      return budget.processedBytes.spent;
    };
    expect(spent('GS')).toBe(spent('GT'));
  });

  // ISO 32000-1:2008, 9.6.5, Table 112: a glyph looks its names up in the Resources of its font, not in its own stream.
  it.each([
    ['the Resources of its font', '/Resources<<STATES>>', '', ['Resources', 'ExtGState', 'GS']],
    ['an indirect Resources of its font', '/Resources 12 0 R', '', ['Resources', 'ExtGState', 'GS']],
    ['the resources of the page', '', '/ExtGState<</GS 7 0 R>>', undefined],
  ])('converts a soft mask that a Type 3 glyph selects from %s where the glyph finds it', (_, fontResources, pageResources, path) => {
    const states = '/ExtGState<</GS 7 0 R>>';
    const document = loadDocument(
      documentBytes(
        [{ resources: `${pageResources}/Font<</F 8 0 R>>/XObject<</Fx 6 0 R>>`, content: 'BT /F 1 Tf (A) Tj ET /Fx Do' }],
        [
          maskGroup('', '0 1 0 rg 0 0 10 10 re f'),
          { number: 7, body: '<</SMask<</S/Luminosity/G 6 0 R/BC[0 1 0]>>>>' },
          {
            number: 8,
            body: `<</Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/CharProcs<</A 9 0 R>>/Encoding<</Differences[65/A]>>/FirstChar 65/LastChar 65/Widths[1]${fontResources.replace('STATES', states)}>>`,
          },
          { number: 9, body: streamBody('', '1 0 d0 /GS gs 0 g 0 0 1 1 re f') },
          { number: 12, body: `<<${states}>>` },
        ],
      ),
    );
    convertToCmyk(document, cmykOptions);
    const state =
      path === undefined ? entryAt(document, pdfDictionary(document.page(0).resources()), ['ExtGState', 'GS']) : entryAt(document, pdfReference(8, 0), path);
    const group = entryAt(document, state, ['SMask', 'G']);
    if (group?.kind !== 'reference') {
      throw new Error('the soft mask has no group reference');
    }
    // The page draws the group too, so the mask reads a gray copy of it, and its backdrop is one gray value.
    expect([group.objectNumber > 100, streamText(document, group.objectNumber), entryAt(document, state, ['SMask', 'BC'])]).toStrictEqual([
      true,
      '0.59 g 0 0 10 10 re f',
      pdfArray([pdfReal(0.59)]),
    ]);
    const glyph = document.get(pdfReference(9, 0));
    expect(glyph.kind === 'stream' && glyph.dictionary.has(pdfName('Resources').bytes)).toBe(false);
  });

  // A group that becomes DeviceGray takes the masks of every state that names it along, selected or not, as its colour space is that of their backdrops (11.6.5.2, Table 144).
  it('converts the backdrop of a mask that no content selects when another mask converts its group', () => {
    const page = { ...maskPage, resources: '/ExtGState<</GS<</SMask<</S/Luminosity/G 6 0 R>>>>/Unused<</SMask 7 0 R>>>>' };
    const document = loadDocument(
      documentBytes([page], [maskGroup('', '0 1 0 rg 0 0 10 10 re f'), { number: 7, body: '<</S/Luminosity/G 6 0 R/BC[0 1 0]>>' }]),
    );
    convertToCmyk(document, cmykOptions);
    const mask = document.get(pdfReference(7, 0));
    expect(mask.kind === 'dictionary' ? mask.entries.get(pdfName('BC').bytes) : undefined).toStrictEqual(pdfArray([pdfReal(0.59)]));
  });

  it('gives an alpha mask a DeviceCMYK copy of a group that a luminosity mask reads in gray', () => {
    const page = {
      resources: '/ExtGState<</A<</SMask 7 0 R>>/L<</SMask 8 0 R>>>>',
      content: 'q /A gs 0 0 10 10 re f Q /L gs 0 0 10 10 re f',
    };
    const objects = [
      maskGroup('/XObject<</Im 9 0 R>>', '0 1 0 rg 0 0 10 10 re f /Im Do'),
      { number: 7, body: '<</S/Alpha/G 6 0 R>>' },
      { number: 8, body: '<</S/Luminosity/G 6 0 R>>' },
      maskImage,
    ];
    const document = loadDocument(documentBytes([page], objects));
    convertToCmyk(document, cmykOptions);
    const [alpha, luminosity] = [7, 8].map(number => {
      const group = entryAt(document, pdfReference(number, 0), ['G']);
      const space = entryAt(document, group, ['Resources', 'XObject', 'Im', 'ColorSpace']);
      return group?.kind === 'reference' ? [streamText(document, group.objectNumber), space] : group;
    });
    expect([alpha, luminosity]).toStrictEqual([
      [`${pageCmyk('rg', '0 1 0')}k 0 0 10 10 re f /Im Do`, pdfName('DeviceCMYK')],
      ['0.59 g 0 0 10 10 re f /Im Do', pdfName('DeviceGray')],
    ]);
  });

  it('leaves the group object that forms share with a kept mask to the mask', () => {
    const page = {
      resources: '/ExtGState<</GS<</SMask<</S/Luminosity/G 6 0 R/BC[0 0 0]>>>>>>/XObject<</A 7 0 R/B 8 0 R>>',
      content: '/A Do /B Do /GS gs 0 0 10 10 re f',
    };
    const forms = [6, 7, 8].map(number => ({
      number,
      body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Group 9 0 R/Resources<<>>', '1 0 0 rg 0 0 10 10 re f'),
    }));
    const group = { number: 9, body: '<</S/Transparency/CS[/CalRGB<</WhitePoint[0.9505 1 1.089]>>]/I true>>' };
    const document = loadDocument(documentBytes([page], [...forms, group]));
    const { groups } = convertToCmyk(document, cmykOptions);
    expect([groups.groups, groups.keptLuminosityGroups]).toStrictEqual([2, 1]);
    const spaces = [6, 7, 8].map(number => expanded(document, entryAt(document, pdfReference(number, 0), ['Group', 'CS'])));
    expect(spaces).toStrictEqual([[pdfName('CalRGB'), expect.anything()], pdfName('DeviceCMYK'), pdfName('DeviceCMYK')]);
    expect(entryAt(document, pdfReference(7, 0), ['Group', 'I'])).toStrictEqual({ kind: 'boolean', value: true });
  });

  // Every form names the resource dictionary that names them all, so going through them must neither nest once for each nor go through that dictionary again for each.
  it.each([
    ['without Resources', ''],
    ['whose Resources name them all again', '/Resources 6 0 R'],
  ])('converts a page of 10,000 forms %s', (_, own) => {
    const forms = Array.from({ length: 10_000 }, (_item, index) => ({
      number: 1000 + index,
      body: streamBody(`${FORM}${own}${index === 9999 ? '/Group<</S/Transparency/CS/DeviceRGB>>' : ''}`, '0 0 9 9 re f'),
    }));
    const named = forms.map(({ number }, index) => `/F${String(index)} ${String(number)} 0 R`).join('');
    const names = [
      { number: 5, body: `<<${named}>>` },
      { number: 6, body: '<</XObject 5 0 R>>' },
    ];
    const document = loadDocument(documentBytes([{ resources: '/XObject 5 0 R', content: '/F0 Do' }], [...names, ...forms]));
    expect(convertTransparencyGroups(document, { sourceRgbProfile: parseIccProfile(srgbBytes), outputProfile: parseIccProfile(fograBytes) }).groups).toBe(1);
  });

  // A JP2 file (ISO/IEC 15444-1, Annex I) of its signature and a colr box that names sRGB, which the first filter decodes (ISO 32000-1:2008, 7.4.1).
  it('refuses an RGB JPX image without a ColorSpace that an RGB luminosity mask draws behind an ASCII filter', () => {
    const jp2 = '0000000c6a5020200d0a870a000000176a7032680000000f636f6c7201000000000010>';
    const image = { number: 9, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/Filter[/ASCIIHexDecode/JPXDecode]', jp2) };
    const document = loadDocument(documentBytes([maskPage], [maskGroup('/XObject<</Im 9 0 R>>', '/Im Do'), image]));
    expect(refusal(document, cmykOptions).error).toMatchObject({ name: 'UnsupportedFeatureError', reason: 'luminosity-compressed-rgb-image' });
  });

  // ISO 32000-1:2008, 8.10.1: a form starts in the graphics state at the Do that draws it, colour spaces included.
  it('converts the colours that a form of an RGB luminosity mask gives in the space it starts in', () => {
    const form = {
      number: 9,
      body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<<>>', '0 1 0 sc 1 0 0 SC 0 0 9 9 re B .25 g .5 sc 1 G .75 SC'),
    };
    const document = loadDocument(
      documentBytes(
        [maskPage],
        [maskGroup('/ColorSpace<</Source/DeviceRGB>>/XObject<</F 9 0 R>>', '/Source cs /DeviceRGB CS /F Do /DeviceGray cs .5 sc 0 0 9 9 re f'), form],
      ),
    );
    convertToCmyk(document, cmykOptions);
    expect([streamText(document, 6), latin1Text(maskResource(document, 'XObject', 'F').data ?? new Uint8Array())]).toStrictEqual([
      '/DeviceGray cs /DeviceGray CS /F Do /DeviceGray cs .5 sc 0 0 9 9 re f',
      '0.59 g 0.3 G 0 0 9 9 re B .25 g .5 sc 1 G .75 SC',
    ]);
  });

  it('charges an image that an ICCBased RGB luminosity mask draws 32 bytes for each pixel of another colour than the one before', () => {
    // Both images are 192 bytes in the file and one row of 64 in the gray one.
    expect(chargedMaskImage(['abc', 'def']) - chargedMaskImage(['abc'])).toBe(63 * 32);
  });

  const alphaPage = { resources: '/ExtGState<</GS<</SMask<</S/Alpha/G 6 0 R>>>>>>', content: '/GS gs 0 0 10 10 re f' };

  // ISO 32000-1:2008, 8.8: the name of a Do operator can name an image as well as a form.
  it('converts an RGB image that an alpha mask draws in an RGB blending space', () => {
    const document = loadDocument(documentBytes([alphaPage], [maskGroup('/XObject<</Im 9 0 R>>', '1 0 0 rg 0 0 5 5 re f /Im Do'), maskImage]));
    expect(convertToCmyk(document, cmykOptions).images.converted).toBe(1);
    const image = maskResource(document, 'XObject', 'Im');
    expect([maskGroupSpace(document), streamText(document, 6), image.entries.get(pdfName('ColorSpace').bytes)]).toStrictEqual([
      pdfName('DeviceCMYK'),
      `${pageCmyk('rg', '1 0 0')}k 0 0 5 5 re f /Im Do`,
      pdfName('DeviceCMYK'),
    ]);
  });

  it('refuses a form that an alpha mask draws in an RGB blending space after an image, and leaves the document unchanged', () => {
    const form = { number: 10, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]', '0 1 0 rg 0 0 10 10 re f') };
    const bytes = documentBytes([alphaPage], [maskGroup('/XObject<</Im 9 0 R/Fm 10 0 R>>', '/Im Do /Fm Do'), maskImage, form]);
    const { error, before, after } = refusal(loadDocument(bytes), cmykOptions);
    expect([error, after]).toStrictEqual([expect.any(UnsupportedFeatureError), before]);
    expect(error).toMatchObject({ reason: 'alpha-mask-form' });
  });

  // DeviceGray paint already is what the gray group needs, and an image mask paints with the current colour (ISO 32000-1:2008, 8.9.6.2), which the content conversion makes gray.
  it.each([
    {
      name: 'a DeviceGray image',
      resources: '/XObject<</Im 9 0 R>>',
      content: '/Im Do',
      body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceGray', 'A'),
      written: '/Im Do',
    },
    {
      name: 'an image mask',
      resources: '/XObject<</Im 9 0 R>>',
      content: '0 1 0 rg /Im Do',
      body: streamBody('/Type/XObject/Subtype/Image/Width 8/Height 1/BitsPerComponent 1/ImageMask true', 'A'),
      written: '0.59 g /Im Do',
    },
    {
      name: 'a DeviceGray shading',
      resources: '/Shading<</Sh1 9 0 R>>',
      content: '/Sh1 sh',
      body: `<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 10 0]/Function${exponential('0', '1')}>>`,
      written: '/Sh1 sh',
    },
    {
      name: 'an inline image mask',
      resources: '',
      content: '0 1 0 rg BI/W 8/H 1/IM true ID A EI',
      body: 'null',
      written: '0.59 g BI/W 8/H 1/IM true ID A EI',
    },
  ])('keeps $name that an RGB luminosity mask paints as it is', ({ resources, content, body, written }) => {
    const bytes = documentBytes([maskPage], [maskGroup(resources, content), { number: 9, body }]);
    const document = loadDocument(bytes);
    convertToCmyk(document, cmykOptions);
    expect([maskGroupSpace(document), streamText(document, 6)]).toStrictEqual([pdfName('DeviceGray'), written]);
    expect(document.get(pdfReference(9, 0))).toStrictEqual(loadDocument(bytes).get(pdfReference(9, 0)));
  });

  it('keeps the soft mask of an RGB image the mask draws as gray when the image is not preblended', () => {
    const document = loadDocument(documentBytes([maskPage], softMasked('')));
    convertToCmyk(document, cmykOptions);
    const image = maskResource(document, 'XObject', 'Im');
    expect([image.entries.get(pdfName('ColorSpace').bytes), image.entries.get(pdfName('SMask').bytes)]).toStrictEqual([
      pdfName('DeviceGray'),
      pdfReference(10, 0),
    ]);
  });

  // ISO 32000-1:2008, 8.10.1 and 11.6.5.2: a form drawn with Do paints with the state at Do, while the same stream as a soft-mask group only supplies mask values.
  it.each([
    { name: 'a luminosity mask', subtype: 'Luminosity', before: '', color: '1 0 0', mask: '0.3 g 0 0 10 10 re f', maskSpace: 'DeviceGray' },
    {
      name: 'a luminosity mask under an RGB fill',
      subtype: 'Luminosity',
      before: '0.2 0.4 0.6 rg ',
      color: '1 0 0',
      mask: '0.3 g 0 0 10 10 re f',
      maskSpace: 'DeviceGray',
    },
    {
      name: 'an alpha mask under the Saturation intent',
      subtype: 'Alpha',
      before: '/Saturation ri ',
      color: '0.2 0.8 0.3',
      mask: undefined,
      maskSpace: 'DeviceCMYK',
    },
  ] as const)('keeps the page colour of a form that is also the group of $name', ({ subtype, before, color, mask, maskSpace }) => {
    const form = maskGroup('', `${color} rg 0 0 10 10 re f`);
    const pageContent = `${before}/Fx Do`;
    const document = loadDocument(
      documentBytes(
        [
          {
            resources: `/ExtGState<</GS<</SMask<</S/${subtype}/G 6 0 R>>>>>>/XObject<</Fx 6 0 R>>`,
            content: `q /GS gs 0 0 1 rg 0 0 10 10 re f Q ${pageContent}`,
          },
        ],
        [form],
      ),
    );
    // The same page without the mask shows what the form must paint when the page draws it.
    const unmasked = loadDocument(documentBytes([{ resources: '/XObject<</Fx 6 0 R>>', content: pageContent }], [form]));
    convertToCmyk(document, cmykOptions);
    convertToCmyk(unmasked, cmykOptions);
    const states = resolved(document, document.page(0).resources().get(pdfName('ExtGState').bytes));
    const state = states?.kind === 'dictionary' ? resolved(document, states.entries.get(pdfName('GS').bytes)) : undefined;
    const softMask = state?.kind === 'dictionary' ? resolved(document, state.entries.get(pdfName('SMask').bytes)) : undefined;
    const group = softMask?.kind === 'dictionary' ? softMask.entries.get(pdfName('G').bytes) : undefined;
    if (group?.kind !== 'reference') {
      throw new Error('the soft mask has no group reference');
    }
    const groupSpace = (number: number): PdfObject | undefined => {
      const stream = document.get(pdfReference(number, 0));
      const attributes = stream.kind === 'stream' ? resolved(document, stream.dictionary.get(pdfName('Group').bytes)) : undefined;
      return attributes?.kind === 'dictionary' ? attributes.entries.get(pdfName('CS').bytes) : undefined;
    };
    expect(group.objectNumber).not.toBe(6);
    expect([streamText(document, 6), groupSpace(6)]).toStrictEqual([streamText(unmasked, 6), pdfName('DeviceCMYK')]);
    expect([streamText(document, group.objectNumber), groupSpace(group.objectNumber)]).toStrictEqual([
      mask ?? `${pageCmyk('rg', color)}k 0 0 10 10 re f`,
      pdfName(maskSpace),
    ]);
  });
});

interface ExpandedEntries {
  readonly entries: Readonly<Record<string, Expanded>>;
  readonly data: Uint8Array | string | undefined;
}

type Expanded = PdfObject | undefined | ReadonlyArray<Expanded> | ExpandedEntries;

// `value` with every reference in it replaced by what it names, the data of streams decoded.
const expanded = (document: LoadedDocument, value: PdfDirectObject | undefined): Expanded => {
  const found = resolved(document, value);
  if (found?.kind === 'array') {
    return found.items.map(item => expanded(document, item));
  }
  const internals = internalsOf(document);
  const entries = found?.kind === 'stream' ? found.dictionary : found?.kind === 'dictionary' ? found.entries : undefined;
  if (entries === undefined || internals === undefined) {
    return found;
  }
  const pairs = [...entries.entries()].map(([key, item]) => [latin1Text(key), expanded(document, item)] as const);
  return { entries: Object.fromEntries(pairs), data: found?.kind === 'stream' ? decodedData(internals, found) : undefined };
};

// `text` with what each pair of braces holds written in place, or as an object of its own numbered from 30.
const bracesWritten = (text: string, indirect: boolean): { readonly body: string; readonly objects: ReadonlyArray<TestObject> } => {
  const objects: Array<TestObject> = [];
  let body = text;
  for (let found = /\{([^{}]*)\}/u.exec(body); found !== null; found = /\{([^{}]*)\}/u.exec(body)) {
    const [braces, held = ''] = found;
    const number = 30 + objects.length;
    objects.push({ number, body: held });
    body = body.replace(braces, () => (indirect ? `${String(number)} 0 R` : held));
  }
  return { body, objects: indirect ? objects : [] };
};

// The resources of `page` after conversion, with what each pair of braces in the objects holds written as `bracesWritten` writes it.
const convertedResources = (page: TestPage, texts: ReadonlyArray<TestObject>, indirect: boolean): Expanded => {
  const text = bracesWritten(texts.map(({ body }) => body).join('\u0001'), indirect);
  const bodies = text.body.split('\u0001');
  const objects = texts.map(({ number }, index) => ({ number, body: bodies[index] ?? '' }));
  const document = loadDocument(documentBytes([page], [...objects, ...text.objects]));
  convertToCmyk(document, cmykOptions);
  return expanded(document, pdfDictionary(document.page(0).resources()));
};

// The C entry that an annotation whose C is `color` has after conversion, where object 6 is an array whose first item is indirect.
const convertedAnnotationColor = (color: string): PdfObject | undefined => {
  const document = loadDocument(
    documentBytes(
      [{ resources: '>>/Annots[5 0 R]/Extra<<', content: '' }],
      [
        { number: 5, body: `<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/C ${color}>>` },
        { number: 6, body: '[7 0 R 0 0]' },
        { number: 7, body: '1' },
      ],
    ),
  );
  convertToCmyk(document, cmykOptions);
  const annotation = document.get(pdfReference(5, 0));
  return annotation.kind === 'dictionary' ? annotation.entries.get(pdfName('C').bytes) : undefined;
};

// ISO 32000-1:2008, 7.3.10: "Any object in a PDF file may be labelled as an indirect object", so an array, one of its items or a number can be one.
// The numbers of the streams of a document whose dictionary has `key`, and of those whose dictionary has not.
const streamsBy = (document: LoadedDocument, key: string): { having: Array<number>; without: Array<number> } => {
  const having: Array<number> = [];
  const without: Array<number> = [];
  for (let number = 1; number < 200; number++) {
    const object = document.get(pdfReference(number, 0));
    if (object.kind === 'stream') {
      (object.dictionary.has(pdfName(key).bytes) ? having : without).push(number);
    }
  }
  return { having, without };
};

// What conversion makes of an operator that needs overprint mode 0.
const bracketed = (paint: string): string => `/PWOPM0 gs\n${paint}\n/PWOPM1 gs`;

// A Type 3 font with the glyph procedure `glyph` for A and the further entries `entries`.
const oneGlyphFont = (glyph: number, entries = ''): string =>
  `<</Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/CharProcs<</A ${String(glyph)} 0 R>>/Encoding<</Differences[65/A]>>/FirstChar 65/LastChar 65/Widths[1]${entries}>>`;

// What form Fm of each page becomes.
const pageForms = (document: LoadedDocument): ReadonlyArray<string | undefined> =>
  Array.from({ length: document.pageCount }, (_, index) => {
    const form = entryAt(document, document.page(index).reference, ['Resources', 'XObject', 'Fm']);
    return form?.kind === 'reference' ? streamText(document, form.objectNumber) : undefined;
  });

const oneRowImage = (entries: string): string => streamBody(`/Type/XObject/Subtype/Image/Width 8/Height 1/BitsPerComponent 1${entries}`, 'A');

// The XObject entry Im of page `index`, one of the equal masks 20 to 23, and the one that names an image that is no mask.
const maskOf = (index: number): string => `/Im ${String(20 + index)} 0 R`;
const PLAIN_IMAGE = '/Im 24 0 R';

// ISO 32000-1:2008, 9.3.6: no text rendering mode but 3 has any effect on text in a Type 3 font, whose glyphs paint as their own operators do (9.6.5); 8.6.7: overprint mode 1 leaves the ink below a component written as 0, which a converted colour must not.
describe('text in a Type 3 font under overprint mode 1', () => {
  const OVERPRINT = '/ExtGState<</On<</OP true/op true/OPM 1>>>>';
  // What the page content and the glyphs A and B become where the content shows text with the fill `0 0 0 rg`, whose conversion has zeros, and the stroke `1 0 0 0 K`, whose zeros the document gives.
  const shown = (content: string, glyphs: { readonly A: string; readonly B?: string }, procedures = '/A 6 0 R/B 7 0 R') => {
    const font = `<</Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/CharProcs<<${procedures}>>/Encoding<</Differences[65/A/B]>>/FirstChar 65/LastChar 66/Widths[1 1]/Resources<<>>>>`;
    const document = loadDocument(
      documentBytes(
        [{ resources: `${OVERPRINT}/Font<</F 5 0 R>>`, content: `/On gs 0 0 0 rg 1 0 0 0 K /F 1 Tf ${content}` }],
        [
          { number: 5, body: font },
          { number: 6, body: streamBody('', glyphs.A) },
          { number: 7, body: streamBody('', glyphs.B ?? '1 0 d0') },
        ],
      ),
    );
    convertToCmyk(document, cmykOptions);
    const contents = entryAt(document, document.page(0).reference, ['Contents']);
    const text = contents?.kind === 'reference' ? streamText(document, contents.objectNumber) : '';
    return { text: text.replace('/On gs 0 0 0 1 k 1 0 0 0 K /F 1 Tf ', ''), glyph: streamText(document, 6) };
  };
  const square = '0 0 1 1 re';

  it.each([
    { paints: 'a DeviceCMYK colour of its own', glyph: `1 0 d0 .2 0 0 0 k ${square} f`, bracket: false },
    { paints: 'nothing', glyph: '1 0 d0', bracket: false },
    { paints: 'the fill it starts with', glyph: `1 0 d0 ${square} f`, bracket: true },
    { paints: 'the stroke it starts with', glyph: `1 0 d0 ${square} S`, bracket: false },
    { paints: 'a shape filled', glyph: `1 0 0 0 1 1 d1 .2 0 0 0 k ${square} f`, bracket: true },
    { paints: 'a shape stroked', glyph: `1 0 0 0 1 1 d1 ${square} S`, bracket: false },
  ])('is bracketed where a glyph that paints $paints needs it: $bracket', ({ glyph, bracket }) => {
    for (const mode of [0, 1, 2]) {
      const { text, glyph: written } = shown(`${String(mode)} Tr (A) Tj`, { A: glyph });
      expect([text, written]).toStrictEqual([`${String(mode)} Tr ${bracket ? bracketed('(A) Tj') : '(A) Tj'}`, glyph]);
    }
  });

  it('is bracketed for a colour that a glyph sets and conversion gives a zero, for the strings that show the glyph alone', () => {
    const glyph = `1 0 d0 0 0 0 rg ${square} f`;
    const { text, glyph: written } = shown('(B) Tj (AB) Tj 3 Tr (A) Tj', { A: glyph });
    expect([text, written]).toStrictEqual([`(B) Tj ${bracketed('(AB) Tj')} 3 Tr (A) Tj`, glyph.replace('0 0 0 rg', '0 0 0 1 k')]);
  });

  it.each([
    { paints: 'both with its fill and in DeviceCMYK', content: '(A) Tj', glyphs: { A: `1 0 d0 ${square} f .2 0 0 0 k ${square} f` } },
    { paints: 'with its fill beside one in DeviceCMYK', content: '(AB) Tj', glyphs: { A: `1 0 d0 ${square} f`, B: `1 0 d0 .2 0 0 0 k ${square} f` } },
  ])('is refused where one operator shows a glyph that paints $paints', ({ content, glyphs }) => {
    expect(() => shown(content, glyphs)).toThrow(expect.objectContaining({ name: 'ValidationError', reason: 'overprint-mode-change' }));
  });

  it.each([
    { sharing: 'nothing', shared: '' },
    { sharing: 'their ColorSpace category', shared: '/ColorSpace 8 0 R' },
  ])('is bracketed in a form without Resources on the page whose font of that name needs it alone, where the pages share $sharing', ({ shared }) => {
    const pages = [6, 7].map(glyph => ({
      resources: `${OVERPRINT}/Font<</F${oneGlyphFont(glyph, '/Resources<<>>')}>>${shared}/XObject<</Fm 5 0 R>>`,
      content: '/On gs 0 0 0 rg /Fm Do',
    }));
    const document = loadDocument(
      documentBytes(pages, [
        { number: 5, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 9 9]', '/F 1 Tf (A) Tj') },
        { number: 6, body: streamBody('', `1 0 d0 .2 0 0 0 k ${square} f`) },
        { number: 7, body: streamBody('', `1 0 d0 ${square} f`) },
        { number: 8, body: '<<>>' },
      ]),
    );
    convertToCmyk(document, cmykOptions);
    expect(pageForms(document)).toStrictEqual(['/F 1 Tf (A) Tj', `/F 1 Tf ${bracketed('(A) Tj')}`]);
  });

  // ISO 32000-1:2008, 8.6.7, 8.10.1 and 9.6.5: what a glyph draws starts in the overprint mode of the text operator that shows it, which is the document's or the 0 that the glyph needs.
  describe('whose glyphs draw', () => {
    const page = { resources: `${OVERPRINT}/Font<</F 5 0 R>>`, content: '/On gs 0 0 0 rg 1 0 0 0 K /F 1 Tf (A) Tj' };
    const cyan = `1 0 0 0 k ${square} f`;
    const FORM = '/Type/XObject/Subtype/Form/BBox[0 0 9 9]/Resources';
    // What the text of the page and the stream 10 become where `glyph` draws, by name, things that each paint `paint`, or shows them by G.
    const drawing = (glyph: string, paint: string, content = page.content): { readonly text: string; readonly drawn: string } => {
      const document = loadDocument(
        documentBytes(
          [{ ...page, content }],
          [
            { number: 5, body: oneGlyphFont(6, `/Resources<<${OVERPRINT}/XObject<</Keep 10 0 R/Through 11 0 R>>/Font<</G 12 0 R>>/Pattern<</P 14 0 R>>>>`) },
            { number: 6, body: streamBody('', glyph) },
            { number: 10, body: streamBody(`${FORM}<<${OVERPRINT}>>`, paint) },
            { number: 11, body: streamBody(`${FORM}<</XObject<</Keep 10 0 R>>>>`, '/Keep Do') },
            { number: 12, body: oneGlyphFont(13, `/Resources<<${OVERPRINT}>>`) },
            { number: 13, body: streamBody('', `1 0 d0 ${paint}`) },
            { number: 14, body: streamBody(`/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 9 9]/XStep 9/YStep 9/Resources<<${OVERPRINT}>>`, paint) },
          ],
        ),
      );
      convertToCmyk(document, cmykOptions);
      const contents = entryAt(document, document.page(0).reference, ['Contents']);
      const text = contents?.kind === 'reference' ? streamText(document, contents.objectNumber) : '';
      return { text: text.slice(text.indexOf(' Tf ') + 4), drawn: streamText(document, 10) };
    };
    const REFUSED = { name: 'ValidationError', reason: 'overprint-mode-change' };

    it.each([
      { name: 'a form', draw: '/Keep Do' },
      { name: 'a form through another', draw: '/Through Do' },
      { name: 'a glyph of another font', draw: '/G 1 Tf (A) Tj' },
      { name: 'a pattern', draw: `/Pattern cs /P scn ${square} f` },
    ])('$name are refused where that paints in DeviceCMYK beside their fill, unless it selects the mode itself', ({ draw }) => {
      const glyph = `1 0 d0 ${square} f ${draw}`;
      expect(() => drawing(glyph, cyan)).toThrow(expect.objectContaining(REFUSED));
      expect(drawing(glyph, `/On gs ${cyan}`)).toStrictEqual({ text: bracketed('(A) Tj'), drawn: `/On gs ${cyan}` });
      expect(drawing(glyph, `.1 .2 .3 .4 k ${square} f`).text).toBe(bracketed('(A) Tj'));
    });

    it('a form are refused where they are shapes whose stroke needs mode 0 and the form fills in the DeviceCMYK colour of the text', () => {
      const shape = `1 0 0 0 1 1 d1 ${square} S`;
      const content = '/On gs 1 0 0 0 k 0 0 0 RG /F 1 Tf (A) Tj';
      for (const draw of ['/Keep Do', '/Through Do']) {
        expect(() => drawing(`${shape} ${draw}`, `${square} f`, content)).toThrow(expect.objectContaining(REFUSED));
      }
      expect(drawing(`${shape} /Through Do`, `${square} S`, content).text).toBe(bracketed('(A) Tj'));
    });

    it('a glyph of another font keep the mode where that paints in DeviceCMYK alone', () => {
      expect(drawing('1 0 d0 /G 1 Tf (A) Tj', cyan).text).toBe('(A) Tj');
    });

    it('with an uncoloured pattern in black, or overprint by a state of their own, set mode 0 for the text', () => {
      const document = loadDocument(
        documentBytes(
          [{ resources: '/ExtGState<</On<</OPM 1>>>>/Font<</F 5 0 R>>', content: '/On gs 0 0 0 rg /F 1 Tf (A) Tj' }],
          [
            { number: 5, body: oneGlyphFont(6, '/Resources<</ExtGState<</Op<</op true>>>>/ColorSpace<</U[/Pattern/DeviceRGB]>>/Pattern<</P 7 0 R>>>>') },
            { number: 6, body: streamBody('', `1 0 d0 /Op gs /U cs 0 0 0 /P scn ${square} f`) },
            { number: 7, body: streamBody('/PatternType 1/PaintType 2/TilingType 1/BBox[0 0 9 9]/XStep 9/YStep 9/Resources<<>>', `${square} f`) },
          ],
        ),
      );
      convertToCmyk(document, cmykOptions);
      const contents = entryAt(document, document.page(0).reference, ['Contents']);
      expect([contents?.kind === 'reference' ? streamText(document, contents.objectNumber) : '', streamText(document, 6)]).toStrictEqual([
        `/On gs 0 0 0 1 k /F 1 Tf ${bracketed('(A) Tj')}`,
        `1 0 d0 /Op gs /PWPATTERN0 cs 0 0 0 1 /P scn ${square} f`,
      ]);
    });

    // Table 112: a font without Resources takes those of the page.
    it('an image mask that the page names set mode 0 for the text in a form that pages draw, on those alone where it is a mask', () => {
      const plain = '/F 1 Tf (A) Tj';
      const forms = { 7: `/F 1 Tf ${bracketed('(A) Tj')}`, 8: plain };
      for (const order of [[7, 8, 7] as const, [8, 7, 8] as const]) {
        for (const form of [`${FORM}<</Font<</F 5 0 R>>>>`, '/Type/XObject/Subtype/Form/BBox[0 0 9 9]']) {
          const document = loadDocument(
            documentBytes(
              order.map(number => ({
                resources: `${OVERPRINT}/Font<</F 5 0 R>>/XObject<</Fm 9 0 R/Im ${String(number)} 0 R>>`,
                content: '/On gs 0 0 0 rg /Fm Do',
              })),
              [
                { number: 5, body: oneGlyphFont(6) },
                { number: 6, body: streamBody('', '1 0 d0 /Im Do') },
                { number: 7, body: oneRowImage('/ImageMask true') },
                { number: 8, body: oneRowImage('/ColorSpace/DeviceGray') },
                { number: 9, body: streamBody(form, plain) },
              ],
            ),
          );
          convertToCmyk(document, cmykOptions);
          expect(pageForms(document)).toStrictEqual(order.map(number => forms[number]));
        }
      }
    });

    it.each([
      { name: 'DefaultRGB is missing', glyph: `1 0 d0 1 0 0 rg ${square} f`, alike: (index: number) => ({ rest: `/Font<</Unused${String(index)} 5 0 R>>` }) },
      {
        name: 'the black of the glyph is K in every DefaultRGB',
        glyph: `1 0 d0 0 0 0 rg ${square} f`,
        alike: (index: number) => ({
          rest: `/ColorSpace<</DefaultRGB[/CalRGB<</WhitePoint[.9505 1 1.089]/Gamma[${String(1 + index)} 1 1]>>]>>`,
        }),
      },
      {
        name: 'a font has glyphs that need the same',
        glyph: '1 0 d0 /G 1 Tf (A) Tj',
        alike: (index: number) => ({ objects: maskOf(index), rest: `/Font<</G ${String(40 + index)} 0 R>>` }),
        other: { objects: PLAIN_IMAGE, rest: '/Font<</G 40 0 R>>' },
      },
      {
        name: 'a colour space is equal',
        glyph: `1 0 d0 /S cs 1 scn ${square} f`,
        alike: (index: number) => ({ rest: `/ColorSpace<</S[/CalGray<</WhitePoint[.9505 1 1.089]>>]/Unused${String(index)}/DeviceGray>>` }),
      },
      {
        name: 'a graphics state sets the same overprint',
        glyph: `1 0 d0 /State gs ${square} f`,
        alike: (index: number) => ({ rest: `/ExtGState<</State<</LW ${String(index)}>>>>` }),
        other: { rest: '/ExtGState<</State<</op false>>>>' },
      },
      { name: 'an image is a mask', glyph: '1 0 d0 /Im Do', alike: (index: number) => ({ objects: maskOf(index) }), other: { objects: PLAIN_IMAGE } },
      {
        name: 'an image that a glyph of another font draws is a mask',
        glyph: '1 0 d0 /G 1 Tf (A) Tj',
        alike: (index: number) => ({ objects: maskOf(index), rest: '/Font<</G 7 0 R>>' }),
        other: { objects: PLAIN_IMAGE, rest: '/Font<</G 7 0 R>>' },
      },
      {
        // Of three components, the 96 bytes after ID are all samples.
        name: 'an inline image takes as many bytes, and so leaves the glyph as much to paint',
        glyph: `1 0 d0 BI /W 32 /H 1 /BPC 8 /CS /Z ID ${'a'.repeat(32)} EI ${square} f${' '.repeat(58 - square.length)}\nEI`,
        alike: (index: number) => ({ rest: `/ColorSpace<</Z/DeviceGray/Unused${String(index)}/DeviceGray>>` }),
        other: { rest: '/ColorSpace<</Z[/Lab<</WhitePoint[.9505 1 1.089]>>]>>' },
      },
      {
        name: 'an image that a shape draws is a mask',
        glyph: '1 0 0 0 1 1 d1 /Im Do',
        alike: (index: number) => ({ objects: maskOf(index) }),
        other: { objects: PLAIN_IMAGE },
      },
      {
        name: 'a form that a shape draws, and what that draws, are equal',
        glyph: '1 0 0 0 1 1 d1 /Drawn Do',
        alike: (index: number) => ({ objects: `${maskOf(index)}/Drawn ${String(30 + index)} 0 R` }),
        other: { objects: `${PLAIN_IMAGE}/Drawn 30 0 R` },
      },
    ])('from the names of pages with Resources of their own have a form that shows them read once for all on which $name', ({ glyph, alike, other }) => {
      const padding = `%${'x'.repeat(2000)}`;
      const converted = (names: ReadonlyArray<{ readonly objects?: string; readonly rest?: string }>, maxCarrierScanSteps: number) => {
        const document = loadDocument(
          documentBytes(
            names.map(({ objects = '', rest = '' }) => ({ resources: `/XObject<</Fm 9 0 R${objects}>>${rest}`, content: '/Fm Do' })),
            [
              { number: 5, body: oneGlyphFont(6) },
              { number: 6, body: streamBody('', glyph) },
              ...[7, 40, 41, 42, 43].map(number => ({ number, body: oneGlyphFont(8) })),
              { number: 8, body: streamBody('', '1 0 d0 /Im Do') },
              { number: 9, body: streamBody(`${FORM}<<${OVERPRINT}/Font<</F 5 0 R>>>>`, `/On gs 0 0 0 rg /F 1 Tf (A) Tj ${padding}`) },
              ...[20, 21, 22, 23].map(number => ({ number, body: oneRowImage('/ImageMask true') })),
              { number: 24, body: oneRowImage('/ColorSpace/DeviceGray') },
              ...[30, 31, 32, 33].map(number => ({ number, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 9 9]', '/Im Do') })),
            ],
          ),
        );
        convertToCmyk(document, { ...cmykOptions, maxCarrierScanSteps });
        return pageForms(document).map(text => text?.replace(`/On gs 0 0 0 1 k /F 1 Tf `, '').replace(` ${padding}`, ''));
      };
      const pages = [0, 1, 2, 3].map(index => alike(index));
      const text = bracketed('(A) Tj');
      // Reading the form again takes more than 4000 steps.
      expect(converted(pages, 2000)).toStrictEqual(pages.map(() => text));
      expect(converted([...pages, ...(other === undefined ? [] : [other])], 20_000)).toStrictEqual([
        ...pages.map(() => text),
        ...(other === undefined ? [] : ['(A) Tj']),
      ]);
    });
  });
});

interface Everywhere {
  readonly groups: ConversionReport['groups'];
  readonly content: string | undefined;
  readonly resources: Expanded;
}

// The converted content of a page that takes DeviceRGB, written as `space`, in each place that names a colour space, and what its resources hold besides ColorSpace, which keeps the spaces.
const deviceEverywhere = (space: string, defaults: string): Everywhere => {
  const uncoloured = streamBody('/PatternType 1/PaintType 2/TilingType 1/BBox[0 0 10 10]/XStep 10/YStep 10/Resources<<>>', '0 0 5 5 re f');
  const image = streamBody(`/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace ${space}`, 'Az0');
  const shading = `<</ShadingType 2/ColorSpace ${space}/Coords[0 0 10 0]/Function${exponential('1 0 0', '0 1 0.5')}>>`;
  const group = `/Group<</S/Transparency/CS ${space}>>`;
  const document = loadDocument(
    documentBytes(
      [
        {
          resources: `/ColorSpace<</S ${space}/U[/Pattern ${space}]${defaults}>>/Pattern<</P 5 0 R>>/XObject<</Im 6 0 R/Fm 7 0 R>>/Shading<</Sh ${shading}>>/ExtGState<</M<</SMask<</S/Luminosity/G 8 0 R/BC[1 0 0]>>>>>>`,
          content: `/S cs .2 .4 .7 sc 0 0 9 9 re f /U cs .7 .4 .2 /P scn 0 0 9 9 re f BI/W 1/H 1/BPC 8/CS/S ID abc EI /Im Do /Fm Do /Sh sh /M gs 0 0 9 9 re f`,
        },
      ],
      [
        { number: 5, body: uncoloured },
        { number: 6, body: image },
        { number: 7, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 9 9]${group}/Resources<<>>`, '1 0 0 rg 0 0 5 5 re f') },
        {
          number: 8,
          body: streamBody(
            `/Type/XObject/Subtype/Form/BBox[0 0 9 9]${group}/Resources<</XObject<</Im 6 0 R>>/Shading<</Sh ${shading}>>>>`,
            `0 1 0 rg 0 0 5 5 re f /Im Do /Sh sh BI/W 1/H 1/BPC 8/CS ${space.replace('Device', '')} ID abc EI`,
          ),
        },
      ],
    ),
  );
  const { groups } = convertToCmyk(document, cmykOptions);
  const page = document.page(0);
  const contents = entryAt(document, page.reference, ['Contents']);
  const resources = expanded(
    document,
    pdfDictionary(new PdfDictionaryEntries([...page.resources().entries()].filter(([key]) => latin1Text(key) !== 'ColorSpace'))),
  );
  return { groups, content: contents?.kind === 'reference' ? streamText(document, contents.objectNumber) : undefined, resources };
};

// ISO 32000-1:2008, 8.6.3: a colour space without parameters "may be specified simply by its name" or by the array that holds it.
describe('a device space written as an array of its name alone', () => {
  it.each([
    { name: 'the source profile', defaults: '' },
    { name: 'a DefaultRGB', defaults: '/DefaultRGB[/CalRGB<</WhitePoint[0.9505 1 1.089]/Gamma[2.2 1 1.8]>>]' },
  ])('converts as the name alone does through $name', ({ defaults }) => {
    // The spaces keep the lengths of the source streams alike.
    expect(deviceEverywhere('[/DeviceRGB]', defaults)).toStrictEqual(deviceEverywhere('/DeviceRGB  ', defaults));
  });
});

// ISO 32000-1:2008, 7.3.8.2, Table 5: DL counts the decoded bytes of the data its dictionary describes.
describe('streams that give the length of their decoded data', () => {
  it('keeps no DL on a form, an image, a mesh, a pattern or a part of a soft mask that it converts', () => {
    const red = '1 0 0 rg 0 0 10 10 re f';
    const form = '/DL 23/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources';
    const image = streamBody('/DL 3/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceRGB', String.fromCodePoint(255, 0, 0));
    const mesh = streamBody(
      '/DL 18/ShadingType 4/ColorSpace/DeviceRGB/BitsPerCoordinate 8/BitsPerComponent 8/BitsPerFlag 2/Decode[0 100 0 100 0 1 0 1 0 1]',
      rgbTriangle(),
    );
    const document = loadDocument(
      documentBytes(
        [
          {
            resources: '/XObject<</Fm 5 0 R/Im 6 0 R>>/Shading<</Sh 7 0 R>>/Pattern<</P 8 0 R>>/ExtGState<</Masked<</SMask<</S/Luminosity/G 9 0 R>>>>>>',
            content: '1 0 0 rg /Fm Do /Im Do /Sh sh /Pattern cs /P scn 0 0 10 10 re f /Masked gs 0 0 10 10 re f',
          },
        ],
        [
          { number: 5, body: streamBody(`${form}<<>>`, red) },
          { number: 6, body: image },
          { number: 7, body: mesh },
          { number: 8, body: streamBody('/DL 23/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 10 10]/XStep 10/YStep 10/Resources<<>>', red) },
          {
            number: 9,
            body: streamBody(
              `${form}<</XObject<</Fm 12 0 R/Im 10 0 R>>/Shading<</Sh 11 0 R>>>>/Group<</S/Transparency/CS/DeviceRGB>>`,
              '/Fm Do /Im Do /Sh sh   ',
            ),
          },
          { number: 10, body: image },
          { number: 11, body: mesh },
          { number: 12, body: streamBody(`${form}<<>>`, red) },
        ],
      ),
    );
    expect(streamsBy(document, 'DL').having).toStrictEqual([5, 6, 7, 8, 9, 10, 11, 12]);
    convertToCmyk(document, cmykOptions);
    // Conversion encodes what it writes, and nothing in the file was encoded, so no stream was left as it was.
    expect(streamsBy(document, 'Filter').without).toStrictEqual([]);
    expect(streamsBy(document, 'DL').having).toStrictEqual([]);
  });
});

describe('indirect numbers and arrays', () => {
  const vertices = String.fromCodePoint(...[0, 0, 0, 100, 100, 0, 100, 100].flatMap((value, index) => (index % 2 === 0 ? [value] : [value, 255, 0, 0])));
  const paint = [
    {
      name: 'an axial shading',
      body: `<</ShadingType {2}/ColorSpace/DeviceRGB/Coords[0 0 100 0]/Domain {[{0} 0.5]}/Background {[1 {0} 0]}/Function {[${`${exponential('0', '1')} `.repeat(3)}]}>>`,
    },
    {
      name: 'a triangle mesh with a function for each component',
      body: streamBody(
        `/ShadingType {4}/ColorSpace/DeviceRGB/BitsPerCoordinate {8}/BitsPerComponent {8}/BitsPerFlag {8}/Decode {[0 100 {0} 100 0 1]}/Function {[${`${exponential('0', '1')} `.repeat(3)}]}`,
        triangle,
      ),
    },
    {
      name: 'a lattice mesh',
      body: streamBody(
        '/ShadingType {5}/ColorSpace/DeviceRGB/BitsPerCoordinate {8}/BitsPerComponent {8}/VerticesPerRow {2}/Decode {[0 100 {0} 100 0 1 0 1 0 1]}/Background {[0 0 {1}]}',
        vertices,
      ),
    },
  ];

  it.each(paint)('converts $name on a page as it does when they are direct', ({ body }) => {
    const page = { resources: '/Shading<</Sh 5 0 R>>', content: '/Sh sh' };
    expect(convertedResources(page, [{ number: 5, body }], true)).toStrictEqual(convertedResources(page, [{ number: 5, body }], false));
  });

  it.each(paint)('converts $name in a shading pattern as it does when they are direct', ({ body }) => {
    const page = { resources: '/Pattern<</P 6 0 R>>', content: '/Pattern cs /P scn 0 0 10 10 re f' };
    const objects = [
      { number: 5, body },
      { number: 6, body: '<</PatternType {2}/Shading 5 0 R>>' },
    ];
    expect(convertedResources(page, objects, true)).toStrictEqual(convertedResources(page, objects, false));
  });

  it.each(paint)('converts $name in an RGB luminosity mask, and its backdrop, as it does when they are direct', ({ body }) => {
    const page = { ...maskPage, resources: '/ExtGState<</GS 7 0 R>>' };
    const objects = [
      { number: 5, body },
      { number: 7, body: '<</SMask<</S/Luminosity/G 6 0 R/BC {[1 {0} 0]}>>>>' },
      maskGroup('/Shading<</Sh 5 0 R>>', '/Sh sh'),
    ];
    expect(convertedResources(page, objects, true)).toStrictEqual(convertedResources(page, objects, false));
  });

  it('converts the soft mask of a tiling pattern with an indirect PatternType as it does when it is direct', () => {
    const page = { resources: '/Pattern<</P 5 0 R>>', content: '/Pattern cs /P scn 0 0 10 10 re f' };
    const objects = [
      {
        number: 5,
        body: streamBody(`/PatternType {1}/PaintType 1/TilingType 1/BBox[0 0 10 10]/XStep 10/YStep 10/Resources<<${maskPage.resources}>>`, maskPage.content),
      },
      maskGroup('', '0 1 0 rg 0 0 10 10 re f'),
    ];
    expect(convertedResources(page, objects, true)).toStrictEqual(convertedResources(page, objects, false));
  });

  it('converts the colour of an annotation whose C array and first component are indirect', () => {
    const color = convertedAnnotationColor('6 0 R');
    expect(color).toStrictEqual(convertedAnnotationColor('[1 0 0]'));
    expect(color).toMatchObject({ kind: 'array', items: { length: 4 } });
  });
});

// The space that ColorSpace resource `name` of `resources` holds.
const spaceOf = (document: LoadedDocument, resources: PdfDirectObject | undefined, name = 'P'): Expanded =>
  expanded(document, entryAt(document, resources, ['ColorSpace', name]));

const resourcesOf = (document: LoadedDocument, number: number): PdfDirectObject | undefined => {
  const holder = document.get(pdfReference(number, 0));
  const entries = holder.kind === 'stream' ? holder.dictionary : holder.kind === 'dictionary' ? holder.entries : undefined;
  return entries?.get(pdfName('Resources').bytes);
};

const pageText = (document: LoadedDocument): string => {
  const page = document.get(document.page(0).reference);
  const contents = page.kind === 'dictionary' ? page.entries.get(pdfName('Contents').bytes) : undefined;
  return contents?.kind === 'reference' ? streamText(document, contents.objectNumber) : 'no content stream';
};

const TILE = { number: 5, body: streamBody('/PatternType 1/PaintType 2/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<<>>', '0 0 3 3 re f') };

const paintTile = (operands: string, space = 'P'): string => `/${space} cs ${operands} /T scn 0 0 10 10 re f`;

// The name that conversion gives the Pattern space over DeviceCMYK that it adds.
const ADDED = 'PWPATTERN0';

// The four operands that conversion gives the fill colour `operands` of the colour space `space`.
const cmykIn = (space: string, operands: string): string => {
  const document = loadDocument(documentBytes([{ resources: `/ColorSpace<</C ${space}>>`, content: `/C cs ${operands} sc` }], []));
  convertToCmyk(document, cmykOptions);
  return pageText(document).replace('/DeviceCMYK cs ', '').replace(' sc', '');
};

// The content of a page that paints with the first index or a full tint in space P, and that space, after conversion.
const convertedTile = (space: string): { readonly content: string; readonly space: Expanded } => {
  const document = loadDocument(documentBytes([{ resources: `/ColorSpace<</P ${space}>>/Pattern<</T 5 0 R>>`, content: paintTile('1') }], [TILE]));
  convertToCmyk(document, cmykOptions);
  return { content: pageText(document), space: spaceOf(document, pdfDictionary(document.page(0).resources())) };
};

// ISO 32000-1:2008, 8.7.3.3: an uncoloured tiling pattern takes its colour from the operands that scn or SCN gives before its name, in the underlying colour space of the Pattern space.
describe('the colours of uncoloured tiling patterns', () => {
  const calRgb = '[/CalRGB<</WhitePoint[0.9505 1 1.089]/Gamma[1.8 1.8 1.8]>>]';
  const DEVICE_CMYK = [pdfName('Pattern'), pdfName('DeviceCMYK')];
  const DEVICE_RGB = [pdfName('Pattern'), pdfName('DeviceRGB')];

  it.each([
    ['DeviceRGB', '[/Pattern/DeviceRGB]', '/DeviceRGB', '1 0 0'],
    ['DeviceRGB black', '[/Pattern/DeviceRGB]', '/DeviceRGB', '0 0 0'],
    ['CalRGB', `[/Pattern${calRgb}]`, calRgb, '0.9 0.5 0.1'],
    ['CalGray', `[/Pattern${calGray}]`, calGray, '0.4'],
  ])('converts one given in an underlying %s space, in a space that the resources are given', (_, space, underlying, operands) => {
    const document = loadDocument(documentBytes([{ resources: `/ColorSpace<</P ${space}>>/Pattern<</T 5 0 R>>`, content: paintTile(operands) }], [TILE]));
    convertToCmyk(document, cmykOptions);
    expect([pageText(document), spaceOf(document, pdfDictionary(document.page(0).resources()), ADDED), streamText(document, 5)]).toStrictEqual([
      paintTile(cmykIn(underlying, operands), ADDED),
      DEVICE_CMYK,
      '0 0 3 3 re f',
    ]);
  });

  it.each([
    ['DeviceCMYK', '/DeviceCMYK', '0 0.5 1 0'],
    ['DeviceGray', '/DeviceGray', '0.5'],
  ])('leaves one given in an underlying %s space', (_, underlying, operands) => {
    const page = { resources: `/ColorSpace<</P[/Pattern${underlying}]>>/Pattern<</T 5 0 R>>`, content: paintTile(operands) };
    const document = loadDocument(documentBytes([page], [TILE]));
    convertToCmyk(document, cmykOptions);
    const resources = pdfDictionary(document.page(0).resources());
    expect([pageText(document), spaceOf(document, resources), spaceOf(document, resources, ADDED)]).toStrictEqual([
      paintTile(operands),
      [pdfName('Pattern'), pdfName(underlying.slice(1))],
      undefined,
    ]);
  });

  it('writes one given in an underlying DeviceGray space as K when DeviceGray is promoted', () => {
    const page = { resources: '/ColorSpace<</P[/Pattern/DeviceGray]>>/Pattern<</T 5 0 R>>', content: paintTile('0.25') };
    const document = loadDocument(documentBytes([page], [TILE]));
    convertToCmyk(document, { ...cmykOptions, deviceGray: 'promote-to-cmyk' });
    expect([pageText(document), spaceOf(document, pdfDictionary(document.page(0).resources()), ADDED)]).toStrictEqual([
      paintTile('0 0 0 0.75', ADDED),
      DEVICE_CMYK,
    ]);
  });

  it.each([
    ['Separation', `[/Separation/Ink/DeviceRGB${exponential('1 1 1', '1 0 0')}]`, [pdfName('Separation'), pdfName('Ink'), pdfName('DeviceCMYK')]],
    ['DeviceN', `[/DeviceN[/Ink]/DeviceRGB${exponential('1 1 1', '1 0 0')}]`, [pdfName('DeviceN'), [pdfName('Ink')], pdfName('DeviceCMYK')]],
    ['Indexed', '[/Indexed/DeviceRGB 1<0000FFFF0000>]', [pdfName('Indexed'), pdfName('DeviceCMYK'), pdfInteger(1)]],
  ])('keeps the operands given in an underlying %s space and converts the space as it does outside a Pattern space', (_, space, start) => {
    const underlying = convertedTile(space).space;
    expect(convertedTile(`[/Pattern${space}]`)).toStrictEqual({ content: paintTile('1'), space: [pdfName('Pattern'), underlying] });
    expect(underlying).toStrictEqual([...start, expect.anything()]);
  });

  it('converts one that a form, a tiling pattern, a glyph and an appearance each give in their own resources', () => {
    const own = '/Resources<</ColorSpace<</P 9 0 R>>/Pattern<</T 5 0 R>>>>';
    const content = paintTile('1 0 0');
    const document = loadDocument(
      documentBytes(
        [
          {
            resources: '/XObject<</Fm 6 0 R/Unused 12 0 R/Stamp 11 0 R>>/Pattern<</C 7 0 R>>/Font<</F 8 0 R>>>>/Annots[10 0 R]/Extra<<',
            content: '/Fm Do /Pattern cs /C scn 0 0 10 10 re f BT /F 1 Tf (A) Tj ET',
          },
        ],
        [
          TILE,
          { number: 6, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 10 10]${own}`, content) },
          { number: 7, body: streamBody(`/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 10 10]/XStep 10/YStep 10${own}`, content) },
          {
            number: 8,
            body: `<</Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/CharProcs<</A 13 0 R>>/Encoding<</Differences[65/A]>>/FirstChar 65/LastChar 65/Widths[1]${own}>>`,
          },
          { number: 9, body: '[/Pattern/DeviceRGB]' },
          { number: 10, body: '<</Type/Annot/Subtype/Stamp/Rect[0 0 10 10]/F 4/AP<</N 11 0 R>>>>' },
          { number: 11, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 10 10]${own}`, content) },
          { number: 12, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 10 10]${own}`, content) },
          { number: 13, body: streamBody('', `1 0 d0 ${content}`) },
        ],
      ),
    );
    convertToCmyk(document, cmykOptions);
    const converted = paintTile(pageCmyk('rg', '1 0 0').trimEnd(), ADDED);
    expect([6, 7, 11, 13].map(number => streamText(document, number))).toStrictEqual([converted, converted, converted, `1 0 d0 ${converted}`]);
    expect([6, 7, 8, 11].map(number => spaceOf(document, resourcesOf(document, number), ADDED))).toStrictEqual(Array.from({ length: 4 }, () => DEVICE_CMYK));
    // Nothing draws form 12, so its content keeps its colour, which is in the space its resources keep.
    expect([streamText(document, 12), spaceOf(document, resourcesOf(document, 12))]).toStrictEqual([content, DEVICE_RGB]);
  });

  it('converts one in the group of an alpha mask and in the resources of the group', () => {
    const page = { resources: '/ExtGState<</GS<</SMask<</S/Alpha/G 6 0 R>>>>>>', content: '/GS gs 0 0 10 10 re f' };
    const group = maskGroup('/ColorSpace<</P[/Pattern/DeviceRGB]>>/Pattern<</T 5 0 R>>', paintTile('1 0 0'));
    const document = loadDocument(documentBytes([page], [TILE, group]));
    convertToCmyk(document, cmykOptions);
    expect([streamText(document, 6), spaceOf(document, resourcesOf(document, 6), ADDED)]).toStrictEqual([
      paintTile(pageCmyk('rg', '1 0 0').trimEnd(), ADDED),
      DEVICE_CMYK,
    ]);
  });

  // ISO 32000-1:2008, 7.8.3: a mask group and a form without Resources look their names up in those of the content that uses them.
  it('leaves one in a mask group that keeps its colours, and the space that the group shares with the converted content of the page', () => {
    const page = {
      resources: '/ExtGState<</GS<</SMask<</S/Luminosity/G 6 0 R>>>>>>/ColorSpace<</P[/Pattern/DeviceRGB]>>/Pattern<</T 5 0 R>>/XObject<</Fm 7 0 R>>',
      content: `/GS gs ${paintTile('0 0 1')} /Fm Do`,
    };
    const group = {
      number: 6,
      body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Group<</S/Transparency/CS${calRgb}>>`, `${paintTile('0 1 0')} /Fm Do`),
    };
    const form = { number: 7, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]', paintTile('1 0 0')) };
    const document = loadDocument(documentBytes([page], [TILE, group, form]));
    expect(convertToCmyk(document, cmykOptions).groups.keptLuminosityGroups).toBe(1);
    const resources = pdfDictionary(document.page(0).resources());
    expect([pageText(document), streamText(document, 6), streamText(document, 7)]).toStrictEqual([
      `/GS gs ${paintTile(pageCmyk('rg', '0 0 1').trimEnd(), ADDED)} /Fm Do`,
      `${paintTile('0 1 0')} /Fm Do`,
      paintTile(pageCmyk('rg', '1 0 0').trimEnd(), ADDED),
    ]);
    expect([resourcesOf(document, 6), spaceOf(document, resources), spaceOf(document, resources, ADDED)]).toStrictEqual([undefined, DEVICE_RGB, DEVICE_CMYK]);
  });

  it('gives the added space one name that is free in every resource dictionary that is given it, and shares one that is already there', () => {
    const page = (added: string): TestPage => ({ resources: `/ColorSpace<</P[/Pattern/DeviceRGB]${added}>>/Pattern<</T 5 0 R>>`, content: paintTile('1 0 0') });
    const pages = [page('/PWPATTERN0/DeviceGray'), page('/PWPATTERN1[/Pattern/DeviceCMYK]'), page('')];
    const document = loadDocument(documentBytes(pages, [TILE]));
    convertToCmyk(document, cmykOptions);
    const names = [0, 1, 2].map(index => {
      const colors = resolved(document, document.page(index).resources().get(pdfName('ColorSpace').bytes));
      return colors?.kind === 'dictionary' ? [...colors.entries.entries()].map(([name]) => latin1Text(name)) : [];
    });
    expect([pageText(document), ...names]).toStrictEqual([
      paintTile(pageCmyk('rg', '1 0 0').trimEnd(), 'PWPATTERN1'),
      ['P', 'PWPATTERN0', 'PWPATTERN1'],
      ['P', 'PWPATTERN1'],
      ['P', 'PWPATTERN1'],
    ]);
  });

  // The resources of every page of a catalogue can declare a Pattern space that no page selects.
  it('adds no space where no content selects one whose colours it converts', () => {
    const spaces = '/ColorSpace<</P[/Pattern/DeviceRGB]/Q[/Pattern/DeviceCMYK]>>/Pattern<</T 5 0 R>>';
    const form = (number: number, content: string): TestObject => ({
      number,
      body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<<${spaces}>>`, content),
    });
    const document = loadDocument(
      documentBytes(
        [
          {
            resources: `${spaces}/XObject<</F 7 0 R/G 8 0 R>>/ExtGState<</GS<</SMask<</S/Alpha/G 6 0 R>>>>>>`,
            content: `/GS gs /F Do /G Do 1 0 0 rg 0 0 10 10 re f`,
          },
          { resources: spaces, content: paintTile('0 0 0 1', 'Q') },
          { resources: spaces, content: paintTile('1 0 0') },
        ],
        [TILE, maskGroup(spaces, '1 0 0 rg 0 0 10 10 re f'), form(7, '1 0 0 rg 0 0 10 10 re f'), form(8, paintTile('1 0 0'))],
      ),
    );
    convertToCmyk(document, cmykOptions);
    const pages = [0, 1, 2].map(index => pdfDictionary(document.page(index).resources()));
    expect(
      [...pages, resourcesOf(document, 6), resourcesOf(document, 7), resourcesOf(document, 8)].map(resources => spaceOf(document, resources, ADDED)),
    ).toStrictEqual([undefined, undefined, DEVICE_CMYK, undefined, undefined, DEVICE_CMYK]);
  });

  // ISO 32000-1:2008, 7.8.3 and 9.6.5, Table 112: a form without Resources finds its names in those of each page that draws it, and a glyph in those of each font that names it.
  it('adds the space to every dictionary in which a form without Resources, or a glyph that two fonts name, selects one', () => {
    const spaces = '/ColorSpace<</P[/Pattern/DeviceRGB]>>/Pattern<</T 5 0 R>>';
    const font = (number: number): TestObject => ({
      number,
      body: `<</Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/CharProcs<</A 10 0 R>>/Encoding<</Differences[65/A]>>/FirstChar 65/LastChar 65/Widths[1]/Resources<<${spaces}>>>>`,
    });
    const drawing = { resources: `${spaces}/XObject<</F 7 0 R>>`, content: '/F Do' };
    const document = loadDocument(
      documentBytes(
        [drawing, drawing, { resources: '/Font<</F 8 0 R/G 9 0 R>>', content: 'BT /F 1 Tf (A) Tj /G 1 Tf (A) Tj ET' }],
        [
          TILE,
          { number: 7, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]', paintTile('1 0 0')) },
          font(8),
          font(9),
          { number: 10, body: streamBody('', `1 0 d0 ${paintTile('1 0 0')}`) },
        ],
      ),
    );
    convertToCmyk(document, cmykOptions);
    const converted = paintTile(pageCmyk('rg', '1 0 0').trimEnd(), ADDED);
    expect([7, 10].map(number => streamText(document, number))).toStrictEqual([converted, `1 0 d0 ${converted}`]);
    const pages = [0, 1].map(index => pdfDictionary(document.page(index).resources()));
    expect([...pages, resourcesOf(document, 8), resourcesOf(document, 9)].map(resources => spaceOf(document, resources, ADDED))).toStrictEqual(
      Array.from({ length: 4 }, () => DEVICE_CMYK),
    );
  });

  it('ignores a Pattern space of a mask group that cannot be read when nothing selects it', () => {
    const page = { resources: '/ExtGState<</GS<</SMask<</S/Luminosity/G 6 0 R>>>>>>', content: '/GS gs 0 0 10 10 re f' };
    const document = loadDocument(documentBytes([page], [maskGroup('/ColorSpace<</Bad[/Pattern/Unknown]>>', '0 g 0 0 10 10 re f')]));
    expect(convertToCmyk(document, cmykOptions).groups.groups).toBe(1);
  });

  // 8.6.7: overprint mode 1 leaves the ink below a zero DeviceCMYK component, which the converted colour has and the RGB colour had not.
  it('brackets paint in a converted colour with a zero component out of overprint mode 1, but not paint in a coloured pattern selected after it', () => {
    const coloured = { number: 6, body: TILE.body.replace('PaintType 2', 'PaintType 1') };
    const page = {
      resources: '/ExtGState<</GS<</op true/OPM 1>>>>/ColorSpace<</P[/Pattern/DeviceRGB]>>/Pattern<</T 5 0 R/C 6 0 R>>',
      content: `/GS gs ${paintTile('1 0 0')} /C scn 0 0 10 10 re f`,
    };
    const document = loadDocument(documentBytes([page], [TILE, coloured]));
    convertToCmyk(document, cmykOptions);
    expect(pageText(document)).toBe(`/GS gs /PWPATTERN0 cs ${pageCmyk('rg', '1 0 0')}/T scn /PWOPM0 gs\n0 0 10 10 re f\n/PWOPM1 gs /C scn 0 0 10 10 re f`);
  });
});

const pageShading = (document: LoadedDocument, page: number): PdfObject | undefined => {
  const shadings = resolved(document, document.page(page).resources().get(pdfName('Shading').bytes));
  return shadings?.kind === 'dictionary' ? resolved(document, shadings.entries.get(pdfName('Sh').bytes)) : undefined;
};

describe('replaced function objects still in use', () => {
  it('keeps an indirect Bounds array that the converted stitching function still refers to', () => {
    const document = loadDocument(
      documentBytes(
        [shadingPage],
        [
          { number: 5, body: '<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 100 0]/Function 6 0 R>>' },
          { number: 6, body: '<</FunctionType 3/Domain[0 1]/Functions 7 0 R/Bounds 10 0 R/Encode[0 1 0 1]>>' },
          { number: 7, body: '[8 0 R 9 0 R]' },
          { number: 8, body: '<</FunctionType 2/Domain[0 1]/C0[1 0 0]/C1[0 1 0]/N 1>>' },
          { number: 9, body: '<</FunctionType 2/Domain[0 1]/C0[0 1 0]/C1[0 0 1]/N 1>>' },
          { number: 10, body: '[0.5]' },
        ],
      ),
    );
    convertToCmyk(document, cmykOptions);
    const reloaded = loadDocument(document.save().toBytes());
    const shading = pageShading(reloaded, 0);
    const wrapper = shading?.kind === 'dictionary' ? resolved(reloaded, shading.entries.get(pdfName('Function').bytes)) : undefined;
    const bounds = wrapper?.kind === 'dictionary' ? resolved(reloaded, wrapper.entries.get(pdfName('Bounds').bytes)) : undefined;
    expect(bounds).toStrictEqual(pdfArray([pdfReal(0.5)]));
  });

  it('keeps a function that a shading on an unconverted page still uses', () => {
    const objects = [
      { number: 5, body: '<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 100 0]/Function[8 0 R 8 0 R 8 0 R]>>' },
      { number: 6, body: '<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 0 100]/Function[8 0 R 8 0 R 8 0 R]>>' },
      { number: 7, body: '<</ShadingType 2/ColorSpace/DeviceCMYK/Coords[0 0 100 100]/Function[8 0 R 8 0 R 8 0 R 8 0 R]>>' },
      { number: 8, body: '<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>' },
    ];
    const pages = ['5', '6', '7'].map(number => ({ resources: `/Shading<</Sh ${number} 0 R>>`, content: '/Sh sh' }));
    const document = loadDocument(documentBytes(pages, objects));
    expect(convertToCmyk(document, cmykOptions).shadings.shadings).toBe(2);
    const reloaded = loadDocument(document.save().toBytes());
    const kept = pageShading(reloaded, 2);
    const functions = kept?.kind === 'dictionary' ? kept.entries.get(pdfName('Function').bytes) : undefined;
    expect(functions?.kind === 'array' ? functions.items.map(item => resolved(reloaded, item)?.kind) : functions).toStrictEqual([
      'dictionary',
      'dictionary',
      'dictionary',
      'dictionary',
    ]);
  });
});

const onePixelImage = (entries: string, data: ReadonlyArray<number>): string =>
  streamBody(`/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8${entries}`, String.fromCodePoint(...data));

describe('reals that an edit gives as exact lengths', () => {
  const exact = (value: PdfDirectObject): PdfDirectObject => {
    if (value.kind === 'array') {
      return pdfArray(value.items.map(exact));
    }
    if (value.kind === 'dictionary') {
      return pdfDictionary(new PdfDictionaryEntries([...value.entries.entries()].map(([name, item]) => [name, exact(item)])));
    }
    return value.kind === 'real' && typeof value.value === 'number' ? pdfReal(pt(value.value)) : value;
  };

  // A transparent page and its soft mask, with reals in the places colour conversion reads one: calibrated spaces, Decode, Matte, Domain, Background, BC, alpha and annotation colours.
  const { bytes } = buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        {
          number: 3,
          body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Contents 4 0 R/Annots[5 0 R]/Group<</S/Transparency/CS/DeviceRGB>>/Resources<</ExtGState<</Alpha<</ca 0.5>>/Mask<</SMask<</S/Luminosity/G 6 0 R/BC[0.25 0.5 0.75]>>>>>>/ColorSpace<</Cal[/CalRGB<</WhitePoint[0.9505 1.0 1.089]/Gamma[1.8 2.2 2.4]>>]>>/XObject<</Im 7 0 R>>>>>>',
        },
        { number: 4, body: streamBody('', '/Alpha gs /Im Do /Mask gs /Cal cs 0.2 0.4 0.6 sc 0 0 10 10 re f') },
        { number: 5, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/F 4/C[0.9 0.5 0.1]>>' },
        {
          number: 6,
          body: streamBody(
            '/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Group<</S/Transparency/CS/DeviceRGB>>/Resources<</XObject<</Im 9 0 R>>/Shading<</Sh 10 0 R>>>>',
            '/Im Do /Sh sh',
          ),
        },
        { number: 7, body: onePixelImage('/ColorSpace/DeviceRGB/SMask 8 0 R/Decode[0.5 1.0 0.0 1.0 0.0 1.0]', [200, 100, 50]) },
        { number: 8, body: onePixelImage('/ColorSpace/DeviceGray/Matte[0.5 0.25 0.125]', [128]) },
        { number: 9, body: onePixelImage('/ColorSpace/DeviceRGB/Decode[0.5 1.0 0.0 1.0 0.0 1.0]', [200, 100, 50]) },
        {
          number: 10,
          body: '<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 10 0]/Domain[0.0 1.0]/Background[0.75 0.5 0.25]/Function<</FunctionType 2/Domain[0 1]/C0[1 0 0]/C1[0 0 1]/N 1>>>>',
        },
      ],
    },
  ]);

  const convertedWith = (rewrite: (value: PdfDirectObject) => PdfDirectObject) => {
    const document = loadDocument(bytes);
    for (const number of [3, 5, 7, 8, 9, 10]) {
      const reference = pdfReference(number, 0);
      const object = document.get(reference);
      if (object.kind === 'stream') {
        const dictionary = rewrite(pdfDictionary(object.dictionary));
        document.set(reference, dictionary.kind === 'dictionary' ? { ...object, dictionary: dictionary.entries } : object);
      } else {
        document.set(reference, rewrite(object));
      }
    }
    return { report: convertToCmyk(document, cmykOptions), saved: document.save().toBytes() };
  };

  it('converts them as the numbers they equal', () => {
    // ISO 32000-1:2008, 7.3.3: a real is a number however the edit that wrote it holds it, so the two documents hold the same values.
    const plain = convertedWith(value => value);
    const lengths = convertedWith(exact);
    expect(lengths.report).toStrictEqual(plain.report);
    expect(plain.report.groups.blendingSpaceChanges.alpha).toBe(1);
    expect(comparison(lengths.saved, plain.saved)).toStrictEqual([plain.saved.length, -1]);
  });
});
