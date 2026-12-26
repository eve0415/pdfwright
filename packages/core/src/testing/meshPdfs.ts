import type { LoadedDocument } from '../document/loadDocument.ts';
import type { TestPdf } from './pdfBuilder.ts';

import { MeshBitReader } from '../colorConvert/meshBits.ts';
import { MeshBitWriter } from '../colorConvert/meshBitWriter.ts';
import { internalsOf } from '../document/documentInternals.ts';
import { decodedData } from '../filter/readStream.ts';
import { pdfName, pdfReference } from '../object/pdfObject.ts';

import { inOperation } from './inOperation.ts';
import { buildPdf, latin1Text, streamBody } from './pdfBuilder.ts';

// The one-page files of a mesh in shading 5 that the mesh conversion tests and their tool checks both convert, and the readers of what conversion writes.

export const triangle = (): Uint8Array => {
  const writer = new MeshBitWriter();
  for (const [x, y, red, green, blue] of [
    [0, 0, 255, 0, 0],
    [100, 0, 0, 255, 0],
    [0, 100, 0, 0, 255],
  ]) {
    writer.write(2, 0);
    for (const value of [x, y, red, green, blue]) {
      writer.write(8, value ?? 0);
    }
    writer.alignByte();
  }
  return writer.finish(1024);
};

export const triangleData: string = latin1Text(triangle());

export const trianglePdf: TestPdf = buildPdf([
  {
    xref: 'classic',
    objects: [
      { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
      { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
      { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Contents 4 0 R/Resources<</Shading<</Sh1 5 0 R>>>>>>' },
      { number: 4, body: streamBody('', '/Sh1 sh') },
      {
        number: 5,
        body: streamBody(
          '/ShadingType 4/ColorSpace/DeviceRGB/BitsPerCoordinate 8/BitsPerComponent 8/BitsPerFlag 2/Decode[0 100 0 100 0 1 0 1 0 1]',
          triangleData,
        ),
      },
    ],
    trailer: '/Root 1 0 R',
  },
]);

export const lattice = (): Uint8Array => {
  const writer = new MeshBitWriter();
  for (const vertex of [
    [0, 0, 255, 0, 0],
    [100, 0, 0, 255, 0],
    [0, 100, 0, 0, 255],
    [100, 100, 255, 255, 255],
  ]) {
    for (const value of vertex) {
      writer.write(8, value);
    }
  }
  return writer.finish(1024);
};

const writePatch = (writer: MeshBitWriter, type: 6 | 7, flag: 0 | 1): void => {
  writer.write(2, flag);
  let points = type === 6 ? 8 : 12;
  if (flag === 0) {
    points = type === 6 ? 12 : 16;
  }
  for (let point = 0; point < points; point++) {
    writer.write(8, point * 5);
    writer.write(8, point * 3);
  }
  const colors =
    flag === 0
      ? [
          [255, 0, 0],
          [0, 255, 0],
          [0, 0, 255],
          [255, 255, 255],
        ]
      : [
          [0, 0, 255],
          [255, 255, 255],
        ];
  for (const color of colors) {
    for (const value of color) {
      writer.write(8, value);
    }
  }
  writer.alignByte();
};

export const patch = (type: 6 | 7, joined = false): Uint8Array => {
  const writer = new MeshBitWriter();
  writePatch(writer, type, 0);
  if (joined) {
    writePatch(writer, type, 1);
  }
  return writer.finish(1024);
};

export const meshPdf = (type: 5 | 6 | 7, data: Uint8Array): Uint8Array => {
  const flag = type === 5 ? '/VerticesPerRow 2' : '/BitsPerFlag 2';
  return buildPdf([
    {
      xref: 'classic',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Contents 4 0 R/Resources<</Shading<</Sh1 5 0 R>>>>>>' },
        { number: 4, body: streamBody('', '/Sh1 sh') },
        {
          number: 5,
          body: streamBody(
            `/ShadingType ${String(type)}/ColorSpace/DeviceRGB/BitsPerCoordinate 8/BitsPerComponent 8${flag}/Decode[0 100 0 100 0 1 0 1 0 1]`,
            latin1Text(data),
          ),
        },
      ],
      trailer: '/Root 1 0 R',
    },
  ]).bytes;
};

export const functionTriangle = (): Uint8Array => {
  const writer = new MeshBitWriter();
  for (const vertex of [
    [0, 0, 0],
    [100, 0, 128],
    [0, 100, 255],
  ]) {
    writer.write(2, 0);
    for (const value of vertex) {
      writer.write(8, value);
    }
    writer.alignByte();
  }
  return writer.finish(1024);
};

const functionTriangleData = latin1Text(functionTriangle());

export const functionMeshPdf: TestPdf = buildPdf([
  {
    xref: 'classic',
    objects: [
      { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
      { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
      { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Contents 4 0 R/Resources<</Shading<</Sh1 5 0 R>>>>>>' },
      { number: 4, body: streamBody('', '/Sh1 sh') },
      {
        number: 5,
        body: streamBody(
          '/ShadingType 4/ColorSpace/DeviceRGB/BitsPerCoordinate 8/BitsPerComponent 8/BitsPerFlag 2/Decode[0 100 0 100 0 1]/Function 6 0 R',
          functionTriangleData,
        ),
      },
      { number: 6, body: '<</FunctionType 2/Domain[0 1]/C0[1 0 0]/C1[0 0 1]/N 1>>' },
    ],
    trailer: '/Root 1 0 R',
  },
]);

export const stitchedMeshPdf: TestPdf = buildPdf([
  {
    xref: 'classic',
    objects: [
      { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
      { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
      { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Contents 4 0 R/Resources<</Shading<</Sh1 5 0 R>>>>>>' },
      { number: 4, body: streamBody('', '/Sh1 sh') },
      {
        number: 5,
        body: streamBody(
          '/ShadingType 4/ColorSpace/DeviceRGB/BitsPerCoordinate 8/BitsPerComponent 8/BitsPerFlag 2/Decode[0 100 0 100 0 1]/Function 6 0 R',
          functionTriangleData,
        ),
      },
      { number: 6, body: '<</FunctionType 3/Domain[0 1]/Functions[7 0 R 8 0 R]/Bounds[0.5]/Encode[0 1 0 1]>>' },
      { number: 7, body: '<</FunctionType 2/Domain[0 1]/C0[1 0 0]/C1[1 0 0]/N 1>>' },
      { number: 8, body: '<</FunctionType 2/Domain[0 1]/C0[0 0 1]/C1[0 0 1]/N 1>>' },
    ],
    trailer: '/Root 1 0 R',
  },
]);

export interface MeshInfo {
  readonly data: Uint8Array;
  readonly colorSpace: string;
  readonly decodeLength: number;
  readonly componentBits: number;
  readonly shadingType: number;
}

export const convertedMesh = (document: LoadedDocument): MeshInfo => {
  const shading = document.get(pdfReference(5, 0));
  const internals = internalsOf(document);
  if (shading.kind !== 'stream' || internals === undefined) {
    throw new Error('mesh shading is missing');
  }
  const data = inOperation(() => decodedData(internals, shading));
  const color = shading.dictionary.get(pdfName('ColorSpace').bytes);
  const decode = shading.dictionary.get(pdfName('Decode').bytes);
  const componentBits = shading.dictionary.get(pdfName('BitsPerComponent').bytes);
  const shadingType = shading.dictionary.get(pdfName('ShadingType').bytes);
  if (typeof data === 'string' || color?.kind !== 'name' || decode?.kind !== 'array' || componentBits?.kind !== 'integer' || shadingType?.kind !== 'integer') {
    throw new Error('converted mesh is invalid');
  }
  return {
    data,
    colorSpace: new TextDecoder('latin1').decode(color.bytes),
    decodeLength: decode.items.length,
    componentBits: componentBits.value,
    shadingType: shadingType.value,
  };
};

export const triangleVertices = (data: Uint8Array): ReadonlyArray<{ readonly x: number; readonly y: number; readonly color: ReadonlyArray<number> }> => {
  const reader = new MeshBitReader(data);
  const vertices: Array<{ x: number; y: number; color: Array<number> }> = [];
  while (reader.remainingBits > 0) {
    const flag = reader.read(8);
    const x = reader.read(16);
    const y = reader.read(16);
    const color = Array.from({ length: 4 }, () => reader.read(8));
    if (flag !== 0) {
      throw new Error('emitted triangle has an unexpected edge flag');
    }
    vertices.push({ x, y, color });
  }
  return vertices;
};

export const sourceCorner = (data: Uint8Array): ReadonlyArray<number> => {
  const corner = triangleVertices(data).find(vertex => vertex.x === 0 && vertex.y === 0);
  if (corner === undefined) {
    throw new Error('source corner is missing');
  }
  return corner.color;
};
