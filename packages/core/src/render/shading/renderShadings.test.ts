import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { RenderedPage } from '../renderPage.ts';

import { describe, expect, it } from 'vitest';

import { createBudget } from '../../document/budget.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { DEFAULT_KEPT_STATE_SCALE_BYTES } from '../keptStateScale.ts';
import { renderPage } from '../renderPage.ts';

const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;
type Rgba = readonly [number, number, number, number];
const WHITE: Rgba = [255, 255, 255, 255];

// A page of `width` by `height` points drawn at 72 pixels per inch, so that each point is a pixel and page y runs up from the last row.
const drawn = (width: number, height: number, resources: string, content: string, objects: ReadonlyArray<TestObject>): RenderedPage =>
  renderPage(loadDocument(textPdfBytes({ pages: [{ mediaBox: `0 0 ${String(width)} ${String(height)}`, resources, content }], objects })), 0, {
    size: PPI_72,
  });

// Each pixel of a page as its RGBA, rows top to bottom.
const pixels = (page: RenderedPage): Array<Rgba> =>
  Array.from({ length: page.width * page.height }, (_, pixel) => {
    const [red = 0, green = 0, blue = 0, alpha = 0] = page.rgba.subarray(pixel * 4, pixel * 4 + 4);
    return [red, green, blue, alpha] as const;
  });

// The expected pixels of a page of `width` by `height` pixels, each from its centre in page space.
const expectedPixels = (width: number, height: number, at: (x: number, y: number) => Rgba): Array<Rgba> =>
  Array.from({ length: width * height }, (_, pixel) => at((pixel % width) + 0.5, height - Math.floor(pixel / width) - 0.5));

const byte = (value: number): number => Math.round(value * 255);

// The sample of 257 taken across a parametric range nearest to the fraction `s` of it.
const lineSample = (s: number): number => Math.floor(s * 256 + 0.5) / 256;

// A Type 2 function from C0 to C1 with N 1.
const linear = (c0: string, c1: string): string => `<</FunctionType 2/Domain[0 1]/C0[${c0}]/C1[${c1}]/N 1>>`;

// A mesh stream of 8-bit values: each record a list of bytes.
const mesh = (dictionary: string, records: ReadonlyArray<ReadonlyArray<number>>): string => streamBody(dictionary, String.fromCodePoint(...records.flat()));

// The axial shading from (4, 0) red to (12, 0) blue at page x, or undefined off its axis.
const axis = (x: number): Rgba | undefined => {
  const s = (x - 4) / 8;
  return s < 0 || s > 1 ? undefined : [byte(1 - lineSample(s)), 0, byte(lineSample(s)), 255];
};

// The grey sample of the Function {pop} at the column `index` of 33.
const gridSample = (index: number): number => byte(index / 32);

describe('axial and radial shadings', () => {
  it('draws an axial shading sh paints from t0 to t1 along its axis, extended before its start and not after its end', () => {
    // ISO 32000-1:2008, 8.7.4.5.3: x′ = ((x1 − x0)(x − x0) + (y1 − y0)(y − y0)) / ((x1 − x0)² + (y1 − y0)²), extended below 0 by Extend's first entry only.
    const page = drawn(16, 2, '/Shading<</Sh 10 0 R>>', '/Sh sh', [
      { number: 10, body: `<</ShadingType 2/ColorSpace/DeviceRGB/Coords[2 0 12 0]/Extend[true false]/Function ${linear('1 0 0', '0 0 1')}>>` },
    ]);
    expect(pixels(page)).toStrictEqual(
      expectedPixels(16, 2, x => {
        const s = (x - 2) / 10;
        if (s > 1) {
          return WHITE;
        }
        const t = lineSample(Math.max(0, s));
        return [byte(1 - t), 0, byte(t), 255];
      }),
    );
    expect(page.warnings).toStrictEqual([]);
  });

  it('draws a radial shading pattern through its matrix and the parent stream, taking the larger s where two circles pass through a point', () => {
    // Circles from centre (2, 2) radius 1 to centre (5, 2) radius 4, Extend [false true], under the pattern matrix [2 0 0 1 1 0]: shading x is page (x − 1) / 2. The CTM the fill is made under does not move the pattern (8.7.2).
    const page = drawn(16, 4, '/Pattern<</P 10 0 R>>', '/Pattern cs /P scn 0.5 0 0 1 0 0 cm 0 0 32 4 re f', [
      {
        number: 10,
        body: `<</PatternType 2/Matrix[2 0 0 1 1 0]/Shading<</ShadingType 3/ColorSpace/DeviceGray/Coords[2 2 1 5 2 4]/Extend[false true]/Function ${linear('0', '1')}>>>>`,
      },
    ]);
    expect(pixels(page)).toStrictEqual(
      expectedPixels(16, 4, (pageX, y) => {
        const x = (pageX - 1) / 2;
        // |p − c(s)| = r(s) with c(s) = (2 + 3 s, 2) and r(s) = 1 + 3 s: (x − 2 − 3 s)² + (y − 2)² = (1 + 3 s)², linear in s since the circles' growth equals their centres' travel.
        const s = ((x - 2) ** 2 + (y - 2) ** 2 - 1) / (6 * (x - 2) + 6);
        const drawnAt = Number.isFinite(s) && 1 + 3 * s >= 0 && s >= 0;
        if (!drawnAt) {
          return WHITE;
        }
        const t = lineSample(Math.min(1, s));
        return [byte(t), byte(t), byte(t), 255];
      }),
    );
    expect(page.warnings).toStrictEqual([]);
  });

  it.each([
    { circles: 'grow to the right', coords: '30.3 30 5.1 45.4 30 20.2', x0: 303, r0: 51, dx: 151, dr: 151 },
    { circles: 'shrink to the left', coords: '45.4 30 20.2 30.3 30 5.1', x0: 454, r0: 202, dx: -151, dr: -151 },
    { circles: 'grow to the left', coords: '45.6 30 .3 40.2 30 5.7', x0: 456, r0: 3, dx: -54, dr: 54 },
  ])('draws touching circles that $circles, whose Coords no binary fraction holds exactly, by the one root they leave', ({ coords, x0, r0, dx, dr }) => {
    const page = drawn(100, 60, '/Shading<</Sh 10 0 R>>', '/Sh sh', [
      { number: 10, body: `<</ShadingType 3/ColorSpace/DeviceRGB/Coords[${coords}]/Extend[true true]/Function ${linear('1 0 0', '0 0 1')}>>` },
    ]);
    expect(pixels(page)).toStrictEqual(
      expectedPixels(100, 60, (x, y) => {
        // In tenths of a point, whole numbers: (px − dx s)² + py² = (r0 + dr s)² with dx² = dr², linear in s.
        const px = 10 * x - x0;
        const py = 10 * y - 300;
        const s = (px * px + py * py - r0 * r0) / (2 * (px * dx + r0 * dr));
        if (!Number.isFinite(s) || r0 + dr * s < 0) {
          return WHITE;
        }
        const t = lineSample(Math.min(1, Math.max(0, s)));
        return [byte(1 - t), 0, byte(t), 255];
      }),
    );
    expect(page.warnings).toStrictEqual([]);
  });

  it.each([
    { through: 'the default matrix', coords: '3.8 30 1.3 9.8 30 7.3', matrix: '', touch: 30 },
    { through: 'the default matrix, touching at a pixel centre', coords: '3.8 30.5 1.3 9.8 30.5 7.3', matrix: '', touch: 30.5 },
    // 0.1 × 10 and 0.1 × 25 round, and shading space starts at the point where the circles touch, so the point's own size does not bound its rounding.
    { through: 'matrices that round', coords: '1.3 0 1.3 7.3 0 7.3', matrix: '.1 0 0 .1 0 0 cm 10 0 0 10 25 305 cm ', touch: 30.5 },
  ])('leaves the line touching circles all touch unpainted but where they touch it, through $through', ({ coords, matrix, touch }) => {
    // Circles from radius 1.3 to 7.3 whose leftmost points are all (2.5, touch), so that the pixel centres of column 2 lie on the line they touch.
    const page = drawn(32, 60, '/Shading<</Sh 10 0 R>>', `${matrix}/Sh sh`, [
      { number: 10, body: `<</ShadingType 3/ColorSpace/DeviceRGB/Coords[${coords}]/Extend[true true]/Function ${linear('1 0 0', '0 0 1')}>>` },
    ]);
    expect(pixels(page)).toStrictEqual(
      expectedPixels(32, 60, (x, y) => {
        // In halves of a point, whole numbers: a circle of radius r passes through (px, py) from the point where they touch when px² + py² = 2 r px, r = 1.3 + 6 s.
        const px = 2 * x - 5;
        const py = 2 * y - 2 * touch;
        if (px < 0 || (px === 0 && py !== 0)) {
          return WHITE;
        }
        // Every circle passes through the point where they touch, which takes the larger s (ISO 32000-1:2008, 8.7.4.5.4).
        const s = px === 0 ? 1 : ((px * px + py * py) / (4 * px) - 1.3) / 6;
        const t = lineSample(Math.min(1, Math.max(0, s)));
        return [byte(1 - t), 0, byte(t), 255];
      }),
    );
    expect(page.warnings).toStrictEqual([]);
  });

  it('takes the larger root whose circle is drawn, the smaller where the larger circle has a negative radius', () => {
    // From centre (8, 2) radius 4 to centre (4, 2) radius 1, both ends extended: r(s) = 4 − 3 s is negative past s = 4 / 3, so a point whose larger root lies there takes its smaller one.
    const page = drawn(16, 4, '/Shading<</Sh 10 0 R>>', '/Sh sh', [
      { number: 10, body: `<</ShadingType 3/ColorSpace/DeviceGray/Coords[8 2 4 4 2 1]/Extend[true true]/Function ${linear('0', '1')}>>` },
    ]);
    expect(pixels(page)).toStrictEqual(
      expectedPixels(16, 4, (x, y) => {
        // (x − 8 + 4 s)² + (y − 2)² = (4 − 3 s)²: 7 s² + (8 (x − 8) + 24) s + (x − 8)² + (y − 2)² − 16 = 0.
        const a = 7;
        const b = 8 * (x - 8) + 24;
        const c = (x - 8) ** 2 + (y - 2) ** 2 - 16;
        const root = Math.sqrt(b * b - 4 * a * c);
        const s = [(-b + root) / (2 * a), (-b - root) / (2 * a)].filter(value => 4 - 3 * value >= 0).toSorted((left, right) => right - left)[0];
        if (s === undefined || Number.isNaN(s)) {
          return WHITE;
        }
        const t = lineSample(Math.min(1, Math.max(0, s)));
        return [byte(t), byte(t), byte(t), 255];
      }),
    );
  });

  it("draws a shading pattern's Background where the shading paints nothing, and nothing outside its BBox, where sh draws no Background", () => {
    const shading = `<</ShadingType 2/ColorSpace/DeviceRGB/Coords[4 0 12 0]/Background[0 1 0]/BBox[0 0 14 2]/Function ${linear('1 0 0', '0 0 1')}>>`;
    const pattern = drawn(16, 2, '/Pattern<</P 10 0 R>>', '/Pattern cs /P scn 0 0 16 2 re f', [{ number: 10, body: `<</PatternType 2/Shading ${shading}>>` }]);
    expect(pixels(pattern)).toStrictEqual(expectedPixels(16, 2, x => (x > 14 ? WHITE : (axis(x) ?? [0, 255, 0, 255]))));
    const painted = drawn(16, 2, '/Shading<</Sh 10 0 R>>', '/Sh sh', [{ number: 10, body: shading }]);
    expect(pixels(painted)).toStrictEqual(expectedPixels(16, 2, x => (x > 14 ? WHITE : (axis(x) ?? WHITE))));
  });
});

describe('function-based shadings', () => {
  it('draws a function-based shading through its Matrix, inside its Domain only, between samples of its Function', () => {
    // ISO 32000-1:2008, 8.7.4.5.2: the Function {pop} gives the grey x over the Domain [0 1 0 1], which the Matrix maps to the rectangle from (3, 0) to (13, 2).
    const page = drawn(16, 2, '/Shading<</Sh 10 0 R>>', '/Sh sh', [
      { number: 10, body: '<</ShadingType 1/ColorSpace/DeviceGray/Matrix[10 0 0 2 3 0]/Function 11 0 R>>' },
      { number: 11, body: streamBody('/FunctionType 4/Domain[0 1 0 1]/Range[0 1]', '{pop}') },
    ]);
    // The Function is sampled at 33 by 33 points of the Domain, each to a byte, and a pixel takes the bilinear interpolation of the samples around it.
    expect(pixels(page)).toStrictEqual(
      expectedPixels(16, 2, x => {
        const u = ((x - 3) / 10) * 32;
        if (u < 0 || u > 32) {
          return WHITE;
        }
        const column = Math.min(31, Math.floor(u));
        const grey = Math.floor(gridSample(column) * (1 - (u - column)) + gridSample(column + 1) * (u - column) + 0.5);
        return [grey, grey, grey, 255];
      }),
    );
  });
});

// A triangle from (0, 0) red to (16, 0) green to (0, 4) blue, and another from (16, 0) green to (0, 4) blue to (16, 4) white, each pixel's colour the vertex colours weighted by its centre's barycentric coordinates.
const level = (value: number): number => Math.floor(value + 0.5);
const twoTriangles = (x: number, y: number): Rgba => {
  const upper = x / 16 + y / 4 > 1;
  // Weights of the first vertex (0, 0) or (16, 4), of (16, 0) and of (0, 4).
  const [corner, right, top] = upper ? [x / 16 + y / 4 - 1, 1 - y / 4, 1 - x / 16] : [1 - x / 16 - y / 4, x / 16, y / 4];
  return upper
    ? [level(255 * corner), level(255 * (corner + right)), level(255 * (corner + top)), 255]
    : [level(255 * corner), level(255 * right), level(255 * top), 255];
};

// A patch whose 12 boundary points lie at (4 i, 4 j / 3) for pij, i along u and j along v, so that it is the rectangle from (0, 0) to (12, 4) with u along x and v along y, and whose corner colours make red u and blue v.
const boundary = [
  [0, 0],
  [0, 1],
  [0, 2],
  [0, 3],
  [1, 3],
  [2, 3],
  [3, 3],
  [3, 2],
  [3, 1],
  [3, 0],
  [2, 0],
  [1, 0],
] as const;
const point = ([i, j]: readonly [number, number]): Array<number> => [4 * i, 4 * j];
const corners = [
  [0, 0, 0],
  [0, 0, 255],
  [255, 0, 255],
  [255, 0, 0],
];
const patchDictionary = (type: 6 | 7): string =>
  `/ShadingType ${String(type)}/ColorSpace/DeviceRGB/BitsPerCoordinate 8/BitsPerComponent 8/BitsPerFlag 8/Decode[0 255 0 85 0 1 0 1 0 1]`;
const rectangle = (x: number, y: number): Rgba => [Math.floor((255 * x) / 12 + 0.5), 0, Math.floor((255 * y) / 4 + 0.5), 255];

// A tensor-product patch mesh of the boundary points with `inside` as p11, p12, p22 and p21.
const tensor = (inside: ReadonlyArray<readonly [number, number]>): RenderedPage =>
  drawn(12, 4, '/Shading<</Sh 10 0 R>>', '/Sh sh', [
    { number: 10, body: mesh(patchDictionary(7), [[0, ...boundary.flatMap(point), ...inside.flatMap(point), ...corners.flat()]]) },
  ]);

describe('mesh shadings', () => {
  it('draws a free-form mesh, a vertex with flag 1 forming a triangle with the last two vertices of the one before', () => {
    const page = drawn(16, 4, '/Shading<</Sh 10 0 R>>', '/Sh sh', [
      {
        number: 10,
        body: mesh('/ShadingType 4/ColorSpace/DeviceRGB/BitsPerCoordinate 8/BitsPerComponent 8/BitsPerFlag 8/Decode[0 255 0 255 0 1 0 1 0 1]', [
          [0, 0, 0, 255, 0, 0],
          [0, 16, 0, 0, 255, 0],
          [0, 0, 4, 0, 0, 255],
          [1, 16, 4, 255, 255, 255],
        ]),
      },
    ]);
    expect(pixels(page)).toStrictEqual(expectedPixels(16, 4, twoTriangles));
  });

  it.each([1, 2])('starts a free-form mesh with a vertex whose flag %i has no triangle before it to continue', flag => {
    const page = drawn(16, 4, '/Shading<</Sh 10 0 R>>', '/Sh sh', [
      {
        number: 10,
        body: mesh('/ShadingType 4/ColorSpace/DeviceRGB/BitsPerCoordinate 8/BitsPerComponent 8/BitsPerFlag 8/Decode[0 255 0 255 0 1 0 1 0 1]', [
          [flag, 0, 0, 255, 0, 0],
          [0, 16, 0, 0, 255, 0],
          [0, 0, 4, 0, 0, 255],
          [1, 16, 4, 255, 255, 255],
        ]),
      },
    ]);
    expect([pixels(page), page.warnings]).toStrictEqual([expectedPixels(16, 4, twoTriangles), []]);
  });

  it.each([1, 2, 3])('starts a patch mesh with a flag %i that has no patch before it to continue, reading the patch whole', flag => {
    const page = drawn(12, 4, '/Shading<</Sh 10 0 R>>', '/Sh sh', [
      { number: 10, body: mesh(patchDictionary(6), [[flag, ...boundary.flatMap(point), ...corners.flat()]]) },
    ]);
    expect([pixels(page), page.warnings]).toStrictEqual([expectedPixels(12, 4, rectangle), []]);
  });

  it("paints a mesh shading pattern and its Background inside the shading's BBox only", () => {
    // ISO 32000-1:2008, 8.7.4.5.1, Table 78: nothing outside BBox is painted, and Background is painted where a pattern's shading is not. One triangle from (0, 0) red to (16, 0) green to (0, 4) blue under a BBox from (2, 1) to (12, 3), so that the box cuts the mesh on every side and holds points beyond its long edge.
    const shading = mesh(
      '/ShadingType 4/ColorSpace/DeviceRGB/BitsPerCoordinate 8/BitsPerComponent 8/BitsPerFlag 8/Decode[0 255 0 255 0 1 0 1 0 1]/BBox[2 1 12 3]/Background[1 1 0]',
      [
        [0, 0, 0, 255, 0, 0],
        [0, 16, 0, 0, 255, 0],
        [0, 0, 4, 0, 0, 255],
      ],
    );
    const page = drawn(16, 4, '/Pattern<</P 10 0 R>>', '/Pattern cs /P scn 0 0 16 4 re f', [
      { number: 10, body: '<</PatternType 2/Shading 11 0 R>>' },
      { number: 11, body: shading },
    ]);
    expect([pixels(page), page.warnings]).toStrictEqual([
      expectedPixels(16, 4, (x, y) => {
        if (x < 2 || x > 12 || y < 1 || y > 3) {
          return WHITE;
        }
        return x / 16 + y / 4 > 1 ? [255, 255, 0, 255] : [level(255 * (1 - x / 16 - y / 4)), level((255 * x) / 16), level((255 * y) / 4), 255];
      }),
      [],
    ]);
  });

  it('draws a lattice-form mesh as two triangles for each cell of two rows', () => {
    const page = drawn(16, 4, '/Shading<</Sh 10 0 R>>', '/Sh sh', [
      {
        number: 10,
        body: mesh('/ShadingType 5/ColorSpace/DeviceRGB/BitsPerCoordinate 8/BitsPerComponent 8/VerticesPerRow 2/Decode[0 255 0 255 0 1 0 1 0 1]', [
          [0, 0, 255, 0, 0],
          [16, 0, 0, 255, 0],
          [0, 4, 0, 0, 255],
          [16, 4, 255, 255, 255],
        ]),
      },
    ]);
    expect(pixels(page)).toStrictEqual(expectedPixels(16, 4, twoTriangles));
  });

  it('draws a Coons patch mesh over its surface with its corner colours interpolated across it', () => {
    const page = drawn(12, 4, '/Shading<</Sh 10 0 R>>', '/Sh sh', [
      { number: 10, body: mesh(patchDictionary(6), [[0, ...boundary.flatMap(point), ...corners.flat()]]) },
    ]);
    expect(pixels(page)).toStrictEqual(expectedPixels(12, 4, rectangle));
  });

  it('draws a tensor-product patch mesh through the interior points it gives', () => {
    // p11, p12, p22 and p21 where the Coons patch puts them draw the same rectangle; moving them moves the surface.
    const regular = tensor([
      [1, 1],
      [1, 2],
      [2, 2],
      [2, 1],
    ]);
    expect(pixels(regular)).toStrictEqual(expectedPixels(12, 4, rectangle));
    const moved = tensor([
      [2, 1],
      [2, 2],
      [2, 2],
      [2, 1],
    ]);
    expect(pixels(moved)).not.toStrictEqual(pixels(regular));
  });
});

// A lattice of two rows of `perRow` vertices each across a page of 16 by 4, drawn with a render memory of `maxRenderBytes`.
const lattice = (perRow: number, maxRenderBytes: number): RenderedPage =>
  renderPage(
    loadDocument(
      textPdfBytes({
        pages: [{ mediaBox: '0 0 16 4', resources: '/Shading<</Sh 10 0 R>>', content: '/Sh sh' }],
        objects: [
          {
            number: 10,
            body: mesh(
              `/ShadingType 5/ColorSpace/DeviceGray/BitsPerCoordinate 8/BitsPerComponent 8/VerticesPerRow ${String(perRow)}/Decode[0 255 0 255 0 1]`,
              Array.from({ length: 2 * perRow }, (_, index) => [Math.floor(((index % perRow) * 16) / (perRow - 1)), index < perRow ? 0 : 4, 0]),
            ),
          },
        ],
      }),
    ),
    0,
    { size: PPI_72, maxRenderBytes },
  );

// A page of 400 by 400 points that `sh` paints whole in the shading `body`, with a render memory of `maxRenderBytes`.
const wholePage = (body: string, maxRenderBytes: number): RenderedPage =>
  renderPage(
    loadDocument(
      textPdfBytes({ pages: [{ mediaBox: '0 0 400 400', resources: '/Shading<</Sh 10 0 R>>', content: '/Sh sh' }], objects: [{ number: 10, body }] }),
    ),
    0,
    { size: PPI_72, maxRenderBytes },
  );

// A free-form mesh of three vertices of 4 bytes each, 12 bytes of data, loaded with `maxDecodedBytes`.
const meshed = (maxDecodedBytes: number): RenderedPage =>
  renderPage(
    loadDocument(
      textPdfBytes({
        pages: [{ mediaBox: '0 0 16 4', resources: '/Shading<</Sh 10 0 R>>', content: '/Sh sh' }],
        objects: [
          {
            number: 10,
            body: mesh('/ShadingType 4/ColorSpace/DeviceGray/BitsPerCoordinate 8/BitsPerComponent 8/BitsPerFlag 8/Decode[0 255 0 255 0 1]', [
              [0, 0, 0, 0],
              [0, 16, 0, 0],
              [0, 0, 4, 0],
            ]),
          },
        ],
      }),
      { maxDecodedBytes },
    ),
    0,
    { size: PPI_72 },
  );

// The processed bytes renderPage charges for a Coons patch whose control points lie along the line y = 2 from x 0 to `width`: it covers no pixel, so what it charges beside the same for every width is MESH_TRIANGLE_BYTES, 16, for each point of its grid and each of its triangles.
const flatPatch = (width: number): number => {
  const document = loadDocument(
    textPdfBytes({
      pages: [{ mediaBox: '0 0 130 4', resources: '/Shading<</Sh 10 0 R>>', content: '/Sh sh' }],
      objects: [
        {
          number: 10,
          body: mesh('/ShadingType 6/ColorSpace/DeviceGray/BitsPerCoordinate 8/BitsPerComponent 8/BitsPerFlag 8/Decode[0 255 0 255 0 1]', [
            [0, ...boundary.flatMap(([i]) => [Math.round((i * width) / 3), 2]), 0, 0, 0, 0],
          ]),
        },
      ],
    }),
  );
  const budget = createBudget([document]);
  budget.run(() => renderPage(document, 0, { size: PPI_72 }));
  return budget.processedBytes.spent;
};
// What a grid of `steps` cells a side charges: 16 bytes for each of its (steps + 1)² points and 2 steps² triangles.
const gridBytes = (steps: number): number => 16 * ((steps + 1) ** 2 + 2 * steps ** 2);

describe('mesh shadings in detail', () => {
  it('draws a mesh with a Function by interpolating t across each triangle and sampling the Function at it', () => {
    // ISO 32000-1:2008, 8.7.4.5.5: each vertex carries t, which Decode maps from 0 to 255 onto 0 to 1, from 0 at (0, 0) to 1 at (16, 0) and 0.5 at (0, 4).
    const page = drawn(16, 4, '/Shading<</Sh 10 0 R>>', '/Sh sh', [
      {
        number: 10,
        body: mesh(
          `/ShadingType 4/ColorSpace/DeviceGray/BitsPerCoordinate 8/BitsPerComponent 8/BitsPerFlag 8/Decode[0 255 0 255 0 1]/Function ${linear('0', '1')}`,
          [
            [0, 0, 0, 0],
            [0, 16, 0, 255],
            [0, 0, 4, 128],
          ],
        ),
      },
    ]);
    expect(pixels(page)).toStrictEqual(
      expectedPixels(16, 4, (x, y) => {
        if (x / 16 + y / 4 > 1) {
          return WHITE;
        }
        const grey = byte(lineSample(x / 16 + (y / 4) * (128 / 255)));
        return [grey, grey, grey, 255];
      }),
    );
  });

  it.each([2, 6])(
    'continues a patch from the edge of the one before that its flag %i names by its two least significant bits, taking two of its corner colours',
    flag => {
      // A patch from x 0 to 4, then one with flag 2 that takes the first's edge p33 p32 p31 p30 at x 4 and its colours c3 and c4, and reads the rest to x 12, so that both draw the rectangle whose red is x / 12 and whose blue is y / 4. Decode maps the 8-bit coordinates onto 0 to 85, a third of their value. ISO 32000-1:2008, Table 84: only the least significant 2 bits of a flag are used, so 6 is read as 2.
      const first = [0, ...boundary.flatMap(([i, j]) => [4 * i, 4 * j]), 0, 0, 0, 0, 0, 255, 85, 0, 255, 85, 0, 0];
      const second = [flag, 20, 0, 28, 0, 36, 0, 36, 4, 36, 8, 36, 12, 28, 12, 20, 12, 255, 0, 0, 255, 0, 255];
      const page = drawn(12, 4, '/Shading<</Sh 10 0 R>>', '/Sh sh', [
        {
          number: 10,
          body: mesh('/ShadingType 6/ColorSpace/DeviceRGB/BitsPerCoordinate 8/BitsPerComponent 8/BitsPerFlag 8/Decode[0 85 0 85 0 1 0 1 0 1]', [first, second]),
        },
      ]);
      expect([pixels(page), page.warnings]).toStrictEqual([expectedPixels(12, 4, rectangle), []]);
    },
  );

  it('leaves no pixel uncovered along a curved edge two patches of different sizes share', () => {
    // A black Coons patch from x 0 to 130 whose right edge bows left to about x 115, its inner controls at x 110, then one with flag 2 that takes that edge and reaches x 152: the first divides into more cells than the second, and both together cover the page.
    const first = [0, 0, 0, 0, 10, 0, 20, 0, 30, 43, 30, 87, 30, 130, 30, 110, 20, 110, 10, 130, 0, 87, 0, 43, 0, 0, 0, 0, 0];
    const second = [2, 137, 0, 145, 0, 152, 0, 152, 10, 152, 20, 152, 30, 145, 30, 137, 30, 0, 0];
    const page = drawn(152, 30, '/Shading<</Sh 10 0 R>>', '/Sh sh', [
      {
        number: 10,
        body: mesh('/ShadingType 6/ColorSpace/DeviceGray/BitsPerCoordinate 8/BitsPerComponent 8/BitsPerFlag 8/Decode[0 255 0 255 0 1]', [first, second]),
      },
    ]);
    expect(pixels(page)).toStrictEqual(Array.from({ length: 152 * 30 }, () => [0, 0, 0, 255]));
  });

  it('reads a free-form vertex flag by its two least significant bits, 5 as 1', () => {
    // ISO 32000-1:2008, Table 82: only the least significant 2 bits of a flag are used.
    const page = drawn(16, 4, '/Shading<</Sh 10 0 R>>', '/Sh sh', [
      {
        number: 10,
        body: mesh('/ShadingType 4/ColorSpace/DeviceRGB/BitsPerCoordinate 8/BitsPerComponent 8/BitsPerFlag 8/Decode[0 255 0 255 0 1 0 1 0 1]', [
          [0, 0, 0, 255, 0, 0],
          [0, 16, 0, 0, 255, 0],
          [0, 0, 4, 0, 0, 255],
          [5, 16, 4, 255, 255, 255],
        ]),
      },
    ]);
    expect([pixels(page), page.warnings]).toStrictEqual([expectedPixels(16, 4, twoTriangles), []]);
  });

  it('draws the triangles of a free-form mesh whose data ends inside a vertex, with no warning', () => {
    const page = drawn(16, 4, '/Shading<</Sh 10 0 R>>', '/Sh sh', [
      {
        number: 10,
        body: mesh('/ShadingType 4/ColorSpace/DeviceRGB/BitsPerCoordinate 8/BitsPerComponent 8/BitsPerFlag 8/Decode[0 255 0 255 0 1 0 1 0 1]', [
          [0, 0, 0, 255, 0, 0],
          [0, 16, 0, 0, 255, 0],
          [0, 0, 4, 0, 0, 255],
          [1, 16, 4, 255, 255, 255],
          [0, 8, 2],
        ]),
      },
    ]);
    expect([pixels(page), page.warnings]).toStrictEqual([expectedPixels(16, 4, twoTriangles), []]);
  });

  it.each([
    [
      'a free-form vertex whose edge flag is 3',
      '/ShadingType 4/BitsPerFlag 8',
      [
        [0, 0, 0, 0],
        [0, 16, 0, 0],
        [0, 0, 4, 0],
        [3, 16, 4, 0],
      ],
    ],
    [
      'a free-form vertex whose edge flag is 7, 3 in its two least significant bits',
      '/ShadingType 4/BitsPerFlag 8',
      [
        [0, 0, 0, 0],
        [0, 16, 0, 0],
        [0, 0, 4, 0],
        [7, 16, 4, 0],
      ],
    ],
    [
      'a lattice whose VerticesPerRow is 1',
      '/ShadingType 5/VerticesPerRow 1',
      [
        [0, 0, 0],
        [16, 0, 0],
        [0, 4, 0],
        [16, 4, 0],
      ],
    ],
    ['a coordinate of 33 bits', '/ShadingType 5/VerticesPerRow 2/BitsPerCoordinate 33', [[0, 0, 0]]],
    [
      'a Decode array with no range for the colour',
      '/ShadingType 5/VerticesPerRow 2/Decode[0 255 0 255]',
      [
        [0, 0, 0],
        [16, 0, 0],
        [0, 4, 0],
        [16, 4, 0],
      ],
    ],
  ] as const)('skips a mesh with %s', (_name, entries, records) => {
    const page = drawn(16, 4, '/Shading<</Sh 10 0 R>>', '/Sh sh', [
      { number: 10, body: mesh(`/ColorSpace/DeviceGray/BitsPerCoordinate 8/BitsPerComponent 8/Decode[0 255 0 255 0 1]${entries}`, records) },
    ]);
    expect([pixels(page).every(pixel => pixel.every(value => value === 255)), page.warnings.map(({ kind }) => kind)]).toStrictEqual([
      true,
      ['paint-not-drawn'],
    ]);
  });

  it("ends the page when a mesh's stream decodes past the document's maxDecodedBytes", () => {
    expect(meshed(12).warnings).toStrictEqual([]);
    expect(() => meshed(11)).toThrow(ResourceLimitError);
    expect(() => meshed(11)).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
  });

  it('skips a lattice whose two rows the render memory cannot hold', () => {
    // Two rows of 1,000 vertices, 40 bytes each, hold 80,000 bytes beside the 6,000 bytes of their data, the band's 64 pixels of coverage at a byte each and their colours at four: 86,320 bytes in all.
    expect([lattice(1000, 86_320).warnings, lattice(1000, 86_319).warnings.map(({ kind, reason }) => ({ kind, reason }))]).toStrictEqual([
      [],
      [{ kind: 'paint-not-drawn', reason: 'max-render-bytes' }],
    ]);
  });

  it('divides a patch into the least power of two of cells a side that leaves each at most 4 pixels across, at most 32', () => {
    // 8 pixels across is 2 cells of 4, and 9 is 4, the least power of two of at least 3; 128 is 32 cells, and 129 is still 32, where 33 would be 64.
    expect([flatPatch(9) - flatPatch(8), flatPatch(129) - flatPatch(8), flatPatch(128) - flatPatch(8)]).toStrictEqual([
      gridBytes(4) - gridBytes(2),
      gridBytes(32) - gridBytes(2),
      gridBytes(32) - gridBytes(2),
    ]);
  });

  it('reserves the colours of the whole band a mesh shades, four bytes a pixel, before shading it', () => {
    // The page's coverage holds 160,000 bytes, its colours 640,000 and the mesh's data 12.
    const body = mesh('/ShadingType 4/ColorSpace/DeviceGray/BitsPerCoordinate 8/BitsPerComponent 8/BitsPerFlag 8/Decode[0 255 0 255 0 1]', [
      [0, 0, 0, 0],
      [0, 255, 0, 0],
      [0, 0, 255, 0],
    ]);
    expect([wholePage(body, 800_012).warnings, wholePage(body, 800_011).warnings.map(({ kind, reason }) => ({ kind, reason }))]).toStrictEqual([
      [],
      [{ kind: 'paint-not-drawn', reason: 'max-render-bytes' }],
    ]);
  });

  it('reserves the colours of a shading of type 1 to 3 for a strip of the band at a time, and draws each strip in its place', () => {
    // The page's coverage holds 160,000 bytes, and the colours of the 40 rows of 400 pixels that 16,384 pixels hold 64,000; the 400 rows are 10 such strips, each shaded along page y.
    const body = `<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 0 400]/Function ${linear('0', '1')}>>`;
    const page = wholePage(body, 224_000);
    expect(page.warnings).toStrictEqual([]);
    expect(pixels(page)).toStrictEqual(
      expectedPixels(400, 400, (_x, y) => {
        const grey = byte(lineSample(y / 400));
        return [grey, grey, grey, 255];
      }),
    );
    expect(wholePage(body, 223_999).warnings.map(({ kind, reason }) => ({ kind, reason }))).toStrictEqual([
      { kind: 'paint-not-drawn', reason: 'max-render-bytes' },
    ]);
  });

  it('draws nothing of a shading sh paints under a singular matrix', () => {
    const page = drawn(16, 2, '/Shading<</Sh 10 0 R>>', '0 0 0 1 0 0 cm /Sh sh', [
      { number: 10, body: `<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 16 0]/Extend[true true]/Function ${linear('1 0 0', '0 0 1')}>>` },
    ]);
    expect([pixels(page).every(pixel => pixel.every(value => value === 255)), page.warnings]).toStrictEqual([true, []]);
  });
});

describe('what stays flat', () => {
  const pattern = `<</PatternType 2/Shading<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 16 0]/Function ${linear('1 0 0', '0 0 1')}>>>>`;
  // The Function at the middle of the Domain, 0.5: red and blue both 128.
  const middle: Rgba = [128, 0, 128, 255];

  it('draws a path filled and stroked in a shading pattern as one object in the flat colour, warning of the pattern', () => {
    const page = drawn(16, 4, '/Pattern<</P 10 0 R>>', '/Pattern cs /P scn /Pattern CS /P SCN 4 w 0 0 16 4 re B', [{ number: 10, body: pattern }]);
    expect(pixels(page)).toStrictEqual(Array.from({ length: 64 }, () => middle));
    expect(page.warnings).toStrictEqual([
      {
        kind: 'shading-approximated',
        detail: 'the shading pattern /P (10 0 R) is drawn in one flat colour where a path is filled and stroked with it as one object',
      },
    ]);
  });

  it("draws a Type 3 glyph's paths united under a soft mask in the flat colour of the shading pattern the text fills with, warning of the pattern", () => {
    // ISO 32000-1:2008, 9.6.5: a d1 glyph's paths are painted in the text's fill colour, and under a soft mask they are united and composited through it once, in one colour; the white luminosity mask leaves them whole.
    const page = drawn(
      8,
      8,
      '/Font<</T3 11 0 R>>/ExtGState<</M<</SMask<</S/Luminosity/G 13 0 R>>>>>>/Pattern<</P 10 0 R>>',
      '/M gs /Pattern cs /P scn BT /T3 8 Tf (a) Tj ET',
      [
        { number: 10, body: pattern },
        {
          number: 11,
          body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 12 0 R>>/Encoding<</Type/Encoding/Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]>>',
        },
        { number: 12, body: streamBody('', '1000 0 0 0 1000 1000 d1 0 0 1000 1000 re f') },
        { number: 13, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 8 8]/Group<</S/Transparency/CS/DeviceGray>>', '1 g 0 0 8 8 re f') },
      ],
    );
    expect(pixels(page)).toStrictEqual(Array.from({ length: 64 }, () => middle));
    expect(page.warnings).toStrictEqual([
      {
        kind: 'shading-approximated',
        detail: "the shading pattern /P (10 0 R) is drawn in one flat colour where it paints a Type 3 glyph's paths united under a soft mask",
      },
    ]);
  });

  it('draws a stencil mask painted in a shading pattern in the flat colour, warning of the pattern', () => {
    const page = drawn(16, 4, '/Pattern<</P 10 0 R>>', '/Pattern cs /P scn q 16 0 0 4 0 0 cm BI /W 1 /H 1 /IM true /BPC 1 ID \u0000 EI Q', [
      { number: 10, body: pattern },
    ]);
    expect(pixels(page)).toStrictEqual(Array.from({ length: 64 }, () => middle));
    expect(page.warnings).toStrictEqual([
      { kind: 'shading-approximated', detail: 'the shading pattern /P (10 0 R) is drawn in one flat colour where it fills a stencil mask' },
    ]);
  });
});

// An axial shading sh paints across a page of 16 by 2, in `space`, whose Function goes from C0 to C1.
const axial = (space: string, c0: string, c1: string, keptStateScaleBytes = DEFAULT_KEPT_STATE_SCALE_BYTES): RenderedPage =>
  renderPage(
    loadDocument(
      textPdfBytes({
        pages: [{ mediaBox: '0 0 16 2', resources: '/Shading<</Sh 10 0 R>>', content: '/Sh sh' }],
        objects: [{ number: 10, body: `<</ShadingType 2/ColorSpace/${space}/Coords[0 0 16 0]/Function ${linear(c0, c1)}>>` }],
      }),
    ),
    0,
    { size: PPI_72, keptStateScaleBytes },
  );
// Whether a page draws anything, and the kind and reason of each warning.
const outcome = (page: RenderedPage) => ({
  drawn: !pixels(page).every(pixel => pixel.every(value => value === 255)),
  warnings: page.warnings.map(({ kind, reason }) => ({ kind, reason })),
});

describe('shading Functions', () => {
  it('skips a shading whose Function gives other than one output for each colour component', () => {
    // ISO 32000-1:2008, 8.7.4.5.3, Table 80: the Function of an axial shading gives one output for each colour component of its ColorSpace.
    expect([outcome(axial('DeviceGray', '0', '1')), outcome(axial('DeviceGray', '0 0', '1 1')), outcome(axial('DeviceRGB', '0', '1'))]).toStrictEqual([
      { drawn: true, warnings: [] },
      { drawn: false, warnings: [{ kind: 'paint-not-drawn', reason: undefined }] },
      { drawn: false, warnings: [{ kind: 'paint-not-drawn', reason: undefined }] },
    ]);
  });

  it('refuses the outputs of a shading that would count more than the build bound together with its functions, before they are made', () => {
    // Building the Function counts 5,847 bytes: 3,072 for the function object, and 2,775 for its dictionary, 352, its 5 keys at 64 and a byte for each of their 23 bytes, and 160 for each of its 13 values. Its 257 samples of 3 outputs, 8 bytes each, add 6,168: 12,015 in all, the bound, an eighth of keptStateScaleBytes, at 96,120, and one past it at 96,119.
    expect([outcome(axial('DeviceRGB', '1 0 0', '0 0 1', 96_120)), outcome(axial('DeviceRGB', '1 0 0', '0 0 1', 96_119))]).toStrictEqual([
      { drawn: true, warnings: [] },
      { drawn: false, warnings: [{ kind: 'paint-not-drawn', reason: 'shading-function-bytes' }] },
    ]);
  });
});
