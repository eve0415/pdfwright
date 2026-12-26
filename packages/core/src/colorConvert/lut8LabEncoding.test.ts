import type { Lut8LabEncoding } from '../color/pcs.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { RewriteColorOptions } from './rewriteContent.ts';

import { describe, expect, it } from 'vitest';

import { iccProfile, lut8 } from '../color/testing/iccProfiles.ts';
import { internalsOf } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { decodedData } from '../filter/readStream.ts';
import { numbersOf } from '../object/objectValues.ts';
import { pdfName } from '../object/pdfObject.ts';
import { inOperation } from '../testing/inOperation.ts';
import { buildPdf, streamBody } from '../testing/pdfBuilder.ts';

import { convertMeshShadings } from './convertMeshes.ts';
import { convertShadings } from './convertShadings.ts';
import { convertSpotSpaces } from './convertSpots.ts';

// The B2A table inks 1 - L*/100 of cyan and ignores a* and b*, so both encodings convert a gray alike; the A2B table varies a* and b* with cyan, so they measure the error of the conversion differently.
const options = {
  sourceRgbProfile: iccProfile(),
  outputProfile: iccProfile({
    header: { profileClass: 'output', colorSpace: 'CMYK', pcs: 'Lab' },
    deviceToPcs: { 1: lut8(4, 3, ([cyan = 0]) => [200, 128 + 100 * cyan, 128 - 100 * cyan]) },
    pcsToDevice: { 1: lut8(3, 4, ([lightness = 0]) => [255 - 255 * lightness, 0, 0, 0]) },
  }),
  blackPointCompensation: false,
} as const satisfies RewriteColorOptions;

const documentWith = (resources: string, content: string, shading = 'null'): LoadedDocument =>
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
          { number: 5, body: shading },
        ],
      },
    ]).bytes,
  );

const withShading = (shading: string): LoadedDocument => documentWith('/Shading<</Sh 5 0 R>>', '/Sh sh', shading);

const internalsFor = (document: LoadedDocument) => {
  const internals = internalsOf(document);
  if (internals === undefined) {
    throw new TypeError('document internals are missing');
  }
  return internals;
};

// The Size of every sampled function that the page's shading and colour space reach, in order.
const grids = (document: LoadedDocument): ReadonlyArray<number> => {
  const internals = internalsFor(document);
  const within = (value: PdfDirectObject | undefined): ReadonlyArray<number> => {
    const object = internals.objects.deref(value);
    if (object?.kind === 'array') {
      return object.items.flatMap(within);
    }
    if (object?.kind !== 'dictionary' && object?.kind !== 'stream') {
      return [];
    }
    const entries = object.kind === 'stream' ? object.dictionary : object.entries;
    const size = numbersOf(internals, entries.get(pdfName('Size').bytes)) ?? [];
    return [...size, ...['Shading', 'Sh', 'ColorSpace', 'CS', 'Function', 'Functions'].flatMap(key => within(entries.get(pdfName(key).bytes)))];
  };
  return within({ kind: 'dictionary', entries: document.page(0).resources() });
};

// A gray that rises from black as the input to the power `exponent`, alone and as the one child of a stitching function.
const gray = (exponent: number): string => `<</FunctionType 2/Domain[0 1]/C0[0 0 0]/C1[1 1 1]/N ${String(exponent)}>>`;
const stitched = (child: string): string => `<</FunctionType 3/Domain[0 1]/Functions[${child}]/Bounds[]/Encode[0 1]>>`;

const axial = (fn: string): LoadedDocument => withShading(`<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 1 0]/Function${fn}>>`);
const separation = (fn: string): LoadedDocument => documentWith(`/ColorSpace<</CS[/Separation/A/DeviceRGB${fn}]>>`, '/CS cs 1 scn 0 0 1 1 re f');

const MESH = '/ShadingType 4/ColorSpace/DeviceRGB/BitsPerCoordinate 8/BitsPerComponent 8/BitsPerFlag 8';

// Each vertex is a flag, x, y and the function's input.
const functionMesh = (fn: string): LoadedDocument =>
  withShading(streamBody(`${MESH}/Decode[0 1 0 1 0 1]/Function${fn}`, String.fromCodePoint(0, 0, 0, 0, 0, 255, 0, 128, 0, 0, 255, 255)));

describe('the lut8 encoding that measures a conversion', () => {
  // At N 1.1886 a 16-point grid has a midpoint error of 0.49956 as `icc` reads the destination and 0.50046 as `adobe` does, on either side of a shading's limit of 0.5.
  // At N 0.8416 a 256-point grid has 0.09989 and 0.10006, on either side of the limit of 0.1 for tints and meshes.
  it.each([
    { name: 'an axial shading', convert: convertShadings, document: () => axial(gray(1.1886)), icc: 16, adobe: 32 },
    { name: 'a stitched axial shading', convert: convertShadings, document: () => axial(stitched(gray(1.1886))), icc: 16, adobe: 32 },
    { name: 'a Separation tint', convert: convertSpotSpaces, document: () => separation(gray(0.8416)), icc: 256, adobe: 512 },
    { name: 'a mesh function', convert: convertMeshShadings, document: () => functionMesh(gray(0.8416)), icc: 256, adobe: 512 },
    { name: 'a stitched mesh function', convert: convertMeshShadings, document: () => functionMesh(stitched(gray(0.8416))), icc: 256, adobe: 512 },
  ])('chooses the grid of $name', ({ convert, document, icc, adobe }) => {
    const gridWith = (lut8LabEncoding?: Lut8LabEncoding): ReadonlyArray<number> => {
      const target = document();
      return inOperation(() => {
        convert(target, lut8LabEncoding === undefined ? options : { ...options, lut8LabEncoding });
        return grids(target);
      });
    };
    expect([gridWith(), gridWith('icc'), gridWith('adobe')]).toStrictEqual([[icc], [icc], [adobe]]);
  });

  it.each([
    { lut8LabEncoding: 'icc', triangles: 7 },
    { lut8LabEncoding: 'adobe', triangles: 16 },
  ] as const)('chooses the subdivision of a mesh with $lut8LabEncoding', ({ lut8LabEncoding, triangles }) => {
    // Each vertex is a flag, x, y and three equal components.
    const vertices = String.fromCodePoint(0, 0, 0, 24, 24, 24, 0, 255, 0, 178, 178, 178, 0, 0, 255, 178, 178, 178);
    const document = withShading(streamBody(`${MESH}/Decode[0 1 0 1 0 1 0 1 0 1]`, vertices));
    const data = inOperation(() => {
      convertMeshShadings(document, { ...options, lut8LabEncoding });
      const shading = document.get({ kind: 'reference', objectNumber: 5, generation: 0 });
      return shading.kind === 'stream' ? decodedData(internalsFor(document), shading) : undefined;
    });
    // A written vertex takes 9 bytes: a flag of 8 bits, two coordinates of 16 and four components of 8.
    expect(data).toHaveLength(triangles * 3 * 9);
  });
});
