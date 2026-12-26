import type { TestObject } from '../testing/pdfBuilder.ts';
import type { RenderWarning } from './page/renderWarnings.ts';
import type { ColorantName } from './renderPage.ts';

import { describe, expect, it } from 'vitest';

import { srgbProfileBytes } from '../color/srgbSource.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../testing/syntheticTrueType.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { renderPage } from './renderPage.ts';

// Drawn at 72 pixels per inch, the 10 by 6 point CropBox is 10 by 6 pixels, and device row r covers the page's y from 5 − r to 6 − r.
const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;

interface Spec {
  readonly content: string;
  readonly resources?: string;
  readonly entries?: string;
  readonly objects?: ReadonlyArray<TestObject>;
}

interface Outcome {
  readonly rgba: Array<number>;
  readonly warnings: ReadonlyArray<RenderWarning>;
}

// The colorant Spot paints red at tint 1 and Other blue, each through DeviceRGB, so that a paint left out and a paint drawn differ on the green ground.
const SPOT = '[/Separation/Spot/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 0 0]/N 1>>]';
const OTHER = '[/Separation/Other/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[0 0 1]/N 1>>]';
const SPACES: ReadonlyArray<TestObject> = [
  { number: 100, body: SPOT },
  { number: 101, body: OTHER },
];
const COLOUR_SPACES = '/S 100 0 R/O 101 0 R';
const GROUND = '0 1 0 rg 0 0 10 6 re f';

// The page `spec` describes, 10 by 6 points, with Spot and Other as the resources S and O beside the colour spaces `spec.resources` names in its own ColorSpace entry.
const outcome = ({ content, resources = '', entries = '', objects = [] }: Spec, omitColorants?: ReadonlyArray<ColorantName>): Outcome => {
  const bytes = textPdfBytes({
    pages: [
      {
        content,
        resources: resources.includes('/ColorSpace') ? resources : `/ColorSpace<<${COLOUR_SPACES}>>${resources}`,
        entries: `/CropBox[0 0 10 6]${entries}`,
      },
    ],
    objects: [...SPACES, ...objects],
  });
  const page = renderPage(loadDocument(bytes), 0, omitColorants === undefined ? { size: PPI_72 } : { size: PPI_72, omitColorants });
  return { rgba: [...page.rgba], warnings: page.warnings };
};

// The page drawn with `names` left out, then drawn whole.
const drawnBoth = (spec: Spec, names: ReadonlyArray<ColorantName>): Array<Outcome> => [outcome(spec, names), outcome(spec)];

// What `drawnBoth` must give: the twin page, which does not paint the colorants named, pixel for pixel and warning for warning, and then anything but the twin, so that the fixture tells a paint left out from one drawn.
const asTwin = (twin: Spec): Array<unknown> => {
  const absent = outcome(twin);
  const differs: unknown = expect.not.objectContaining(absent);
  return [absent, differs];
};

const symbols = new Map([
  ['g', [0, 255, 0, 255]],
  ['R', [255, 0, 0, 255]],
  ['B', [0, 0, 255, 255]],
  ['Y', [255, 255, 0, 255]],
  ['p', [128, 128, 128, 255]],
  ['k', [0, 0, 0, 255]],
]);

// One letter for each pixel, rows top to bottom: `g` the green ground, `R` red, `B` blue, `Y` yellow, `p` the flat grey of a coloured tiling pattern and `k` black, each opaque.
const grid = (...rows: ReadonlyArray<string>): Array<number> =>
  rows.flatMap(row =>
    Array.from(row).flatMap(symbol => {
      const pixel = symbols.get(symbol);
      if (pixel === undefined) {
        throw new RangeError(`no pixel for ${symbol}`);
      }
      return pixel;
    }),
  );

const hex = (bytes: Uint8Array): string => `${[...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('')}>`;

// A TrueType font, object 140 with descriptor 141 and program 142, whose glyph for A is a square of 500 units with an advance of 500, so that at 8 points it covers 4 by 4 points from the text origin.
const SQUARE_FONT: ReadonlyArray<TestObject> = [
  { number: 140, body: '<</Type/Font/Subtype/TrueType/BaseFont/Square/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]/FontDescriptor 141 0 R>>' },
  { number: 141, body: '<</Type/FontDescriptor/FontName/Square/Flags 32/Ascent 800/Descent -200/FontFile2 142 0 R>>' },
  {
    number: 142,
    body: streamBody(
      '/Filter/ASCIIHexDecode',
      hex(syntheticTrueType({ name: 'Square', glyphs: [{ advance: 500 }, { advance: 500, box: [0, 0, 500, 500] }], characters: [[0x41, 1]] })),
    ),
  },
];

const form = (number: number, dictionary: string, content: string): TestObject => ({
  number,
  body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 10 6]/Resources<</ColorSpace<<${COLOUR_SPACES}>>>>${dictionary}`, content),
});

// The square glyph at (1, 1) in the colours and render mode `colour` sets, stroked 1 wide.
const modeTwoText = (colour: string): string => `${GROUND} BT /F1 8 Tf 1 w ${colour} 1 1 Td (A) Tj ET`;

// Blue text at x 6, then the square glyph at (1, 1) in Spot in render mode `mode`, and after ET a yellow fill of columns 0 to 2 under the clip that mode leaves.
const clippedText = (mode: number): string =>
  `${GROUND} BT /F1 8 Tf /O cs 1 scn 6 1 Td (A) Tj ET q BT /F1 8 Tf ${String(mode)} Tr /S cs 1 scn 1 1 Td (A) Tj ET 1 1 0 rg 0 0 3 6 re f Q`;

// Helvetica's A at (1, 1) under the alpha of /A, in the colours and render mode `mode` sets.
const boxText = (mode: string): string => `${GROUND} /A gs BT /F2 4 Tf ${mode} 1 1 Td (A) Tj ET`;

// A Type 3 font, object `number`, whose glyph a is `procedure`, object `number` + 1, with the resources `resources`; under FontMatrix 0.01 at size 1 it covers 4 by 4 points from the origin. Object `number` + 2 is an image that is not a mask, which the resources may name.
const type3 = (number: number, procedure: string, resources: string): ReadonlyArray<TestObject> => [
  {
    number,
    body: `<</Type/Font/Subtype/Type3/FontBBox[0 0 400 400]/FontMatrix[0.01 0 0 0.01 0 0]/CharProcs<</a ${String(number + 1)} 0 R>>/Encoding<</Type/Encoding/Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[400]/Resources<<${resources}>>>>`,
  },
  { number: number + 1, body: streamBody('', procedure) },
  { number: number + 2, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', '\u0000') },
];
// Glyph a of the Type 3 font `font` at (x, 1) in the colour `colour` sets.
const shownType3 = (font: string, colour: string, x: number): string => `BT /${font} 1 Tf ${colour} ${String(x)} 1 Td (a) Tj ET`;

// A warning's kind and the object reference its detail names.
const kindAndObject = (warning: RenderWarning): string => `${warning.kind} ${/\(\d+ 0 R\)/u.exec(warning.detail)?.[0] ?? ''}`;

// The image `name` over columns x to x + 2 of rows 1 to 4.
const placed = (name: string, x: number): string => `q 3 0 0 4 ${String(x)} 1 cm /${name} Do Q`;

// An image of one sample, 255, in the colour space `space`.
const image = (number: number, space: string): TestObject => ({
  number,
  body: streamBody(`/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace ${space}/BitsPerComponent 8`, 'ÿ'),
});

// An axial shading in `space` from tint 0.4 to 1 across the page.
const shading = (number: number, space: string): TestObject => ({
  number,
  body: `<</ShadingType 2/ColorSpace ${space}/Coords[0 0 10 0]/Function<</FunctionType 2/Domain[0 1]/C0[0.4]/C1[1]/N 1>>/Extend[true true]>>`,
});

// An uncoloured tiling pattern whose cell paints one square of four.
const tiling = (number: number): TestObject => ({
  number,
  body: streamBody('/PatternType 1/PaintType 2/TilingType 1/BBox[0 0 2 2]/XStep 2/YStep 2/Resources<<>>', '0 0 1 1 re f'),
});

// A coloured tiling pattern whose cell paints one square of four.
const colouredTiling = (number: number): TestObject => ({
  number,
  body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 2 2]/XStep 2/YStep 2/Resources<<>>', '0 0 1 1 re f'),
});

// An opaque pixel of the red `red` whose green and blue are `rest`.
const pixel = (red: number, rest: number): Array<number> => [red, rest, rest, 255];

describe('paths', () => {
  it('leaves out a fill and a stroke in a named Separation and draws those in another', () => {
    // The stroke 1 wide along y 0.5 covers row 5 and the one along y 5.5 row 0; the fills cover columns 1 to 3 and 6 to 8 of rows 1 to 4.
    const content = `${GROUND} /S cs 1 scn 1 1 3 4 re f /O cs 1 scn 6 1 3 4 re f 1 w /S CS 1 SCN 0 0.5 m 10 0.5 l S /O CS 1 SCN 0 5.5 m 10 5.5 l S`;
    expect(outcome({ content }, ['Spot'])).toStrictEqual({
      rgba: grid('BBBBBBBBBB', 'ggggggBBBg', 'ggggggBBBg', 'ggggggBBBg', 'ggggggBBBg', 'gggggggggg'),
      warnings: [],
    });
    expect(outcome({ content })).toStrictEqual({
      rgba: grid('BBBBBBBBBB', 'gRRRggBBBg', 'gRRRggBBBg', 'gRRRggBBBg', 'gRRRggBBBg', 'RRRRRRRRRR'),
      warnings: [],
    });
  });

  it.each([
    ['B', 'Spot', '/O CS 1 SCN 2 w 1 1 8 4 re S'],
    ['B', 'Other', '/S cs 1 scn 1 1 8 4 re f'],
    ['b', 'Spot', '/O CS 1 SCN 2 w 1 1 8 4 re s'],
    ['b', 'Other', '/S cs 1 scn 1 1 8 4 re h f'],
  ] as const)('draws only the other part of %s whose part in %s is left out', (operator, name, twin) => {
    // The fill is in Spot and the stroke, 2 wide, in Other, so leaving out one colorant leaves the path stroked or filled alone; the stroke leaves the fill visible in columns 2 to 7 of rows 2 and 3.
    expect(drawnBoth({ content: `${GROUND} /S cs 1 scn /O CS 1 SCN 2 w 1 1 8 4 re ${operator}` }, [name])).toStrictEqual(
      asTwin({ content: `${GROUND} ${twin}` }),
    );
  });
});

describe('text', () => {
  const resources = '/Font<</F1 140 0 R>>';

  it.each([
    [0, '/S cs 1 scn', '/O cs 1 scn'],
    [1, '/S CS 1 SCN', '/O CS 1 SCN'],
    [2, '/S cs 1 scn /S CS 1 SCN', '/O cs 1 scn /O CS 1 SCN'],
  ] as const)('leaves out text in render mode %i in a named Separation and draws text in another', (mode, spot, other) => {
    const shown = (colour: string, x: number): string => `BT /F1 8 Tf ${String(mode)} Tr 1 w ${colour} ${String(x)} 1 Td (A) Tj ET`;
    expect(drawnBoth({ content: `${GROUND} ${shown(spot, 1)} ${shown(other, 6)}`, resources, objects: SQUARE_FONT }, ['Spot'])).toStrictEqual(
      asTwin({ content: `${GROUND} ${shown(other, 6)}`, resources, objects: SQUARE_FONT }),
    );
  });

  it.each([
    ['Spot', '1 Tr /O CS 1 SCN'],
    ['Other', '0 Tr /S cs 1 scn'],
  ] as const)('draws text in render mode 2 whose part in %s is left out as the other part alone', (name, twin) => {
    expect(drawnBoth({ content: modeTwoText('2 Tr /S cs 1 scn /O CS 1 SCN'), resources, objects: SQUARE_FONT }, [name])).toStrictEqual(
      asTwin({ content: modeTwoText(twin), resources, objects: SQUARE_FONT }),
    );
  });

  it('still clips the paints after text in render mode 4 whose fill is left out', () => {
    // The glyph covers columns 1 to 4 of rows 1 to 4; the yellow fill of columns 0 to 2 after ET is clipped to it, and the blue text at x 6 comes before the clip.
    expect(outcome({ content: clippedText(4), resources, objects: SQUARE_FONT }, ['Spot'])).toStrictEqual({
      rgba: grid('gggggggggg', 'gYYgggBBBB', 'gYYgggBBBB', 'gYYgggBBBB', 'gYYgggBBBB', 'gggggggggg'),
      warnings: [],
    });
    expect(drawnBoth({ content: clippedText(4), resources, objects: SQUARE_FONT }, ['Spot'])).toStrictEqual(
      asTwin({ content: clippedText(7), resources, objects: SQUARE_FONT }),
    );
  });

  describe('in a font drawn as boxes', () => {
    // Helvetica and Times-Roman have no program, so their glyphs are drawn as grey boxes, each font with a font-not-drawn warning of its own.
    const fonts = '/Font<</F2 150 0 R/F3 151 0 R>>';
    const objects: ReadonlyArray<TestObject> = [
      { number: 150, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
      { number: 151, body: '<</Type/Font/Subtype/Type1/BaseFont/Times-Roman>>' },
    ];

    it.each([
      [0, '/S cs 1 scn', '/O cs 1 scn'],
      [1, '/S CS 1 SCN', '/O CS 1 SCN'],
      [2, '/S cs 1 scn /S CS 1 SCN', '/O cs 1 scn /O CS 1 SCN'],
    ] as const)('raises no font-not-drawn warning for text in mode %i left out, and one for the text drawn', (mode, spot, other) => {
      const shown = (font: string, colour: string, x: number): string => `BT /${font} 4 Tf ${String(mode)} Tr ${colour} ${String(x)} 1 Td (A) Tj ET`;
      const twin = outcome({ content: `${GROUND} ${shown('F3', other, 6)}`, resources: fonts, objects });
      expect(twin.warnings.map(warning => warning.kind)).toStrictEqual(['font-not-drawn']);
      expect(drawnBoth({ content: `${GROUND} ${shown('F2', spot, 1)} ${shown('F3', other, 6)}`, resources: fonts, objects }, ['Spot'])).toStrictEqual(
        asTwin({ content: `${GROUND} ${shown('F3', other, 6)}`, resources: fonts, objects }),
      );
    });

    it('draws a box whose fill is left out at the alpha of its stroke alone', () => {
      expect(
        drawnBoth({ content: boxText('2 Tr /S cs 1 scn /O CS 1 SCN'), resources: `${fonts}/ExtGState<</A<</ca 0.8/CA 0.3>>>>`, objects }, ['Spot']),
      ).toStrictEqual(asTwin({ content: boxText('1 Tr /O CS 1 SCN'), resources: `${fonts}/ExtGState<</A<</ca 0.8/CA 0.3>>>>`, objects }));
    });
  });

  describe('in a Type 3 font', () => {
    it('draws and warns of nothing in a d1 glyph shown in a named colour, the image it may not paint and a shading it paints in another colour included', () => {
      // A d1 glyph is painted in the text's fill colour (ISO 32000-1:2008, 9.6.5), and an image that is not a mask is not drawn in one, with an image-damaged warning; each text has its own font and image, so that each warns of its own image. The shading Sh, object 112, is in Other.
      const glyph = '400 0 0 0 400 400 d1 0 0 400 400 re f /Im Do q 0 0 100 100 re W n /Sh sh Q';
      const objects = [
        ...type3(160, glyph, '/XObject<</Im 162 0 R>>/Shading<</Sh 112 0 R>>'),
        ...type3(170, glyph, '/XObject<</Im 172 0 R>>/Shading<</Sh 112 0 R>>'),
        shading(112, '101 0 R'),
      ];
      const resources = '/Font<</T0 160 0 R/T1 170 0 R>>';
      const spec = { content: `${GROUND} ${shownType3('T0', '/S cs 1 scn', 1)} ${shownType3('T1', '/O cs 1 scn', 6)}`, resources, objects };
      const twin = { content: `${GROUND} ${shownType3('T1', '/O cs 1 scn', 6)}`, resources, objects };
      expect(outcome(spec).warnings.map(kindAndObject)).toStrictEqual(['image-damaged (162 0 R)', 'image-damaged (172 0 R)']);
      expect(outcome(twin).warnings.map(kindAndObject)).toStrictEqual(['image-damaged (172 0 R)']);
      expect(drawnBoth(spec, ['Spot'])).toStrictEqual(asTwin(twin));
    });

    it("decides each paint of a d0 glyph by its own colour, not the text's", () => {
      // The text's fill colour is Spot, which a d0 glyph does not paint in; its left half is in Spot and its right half in Other.
      const colours = `/ColorSpace<<${COLOUR_SPACES}>>`;
      expect(
        drawnBoth(
          {
            content: `${GROUND} ${shownType3('T3', '/S cs 1 scn', 1)}`,
            resources: '/Font<</T3 160 0 R>>',
            objects: type3(160, '400 0 d0 /S cs 1 scn 0 0 200 400 re f /O cs 1 scn 200 0 200 400 re f', colours),
          },
          ['Spot'],
        ),
      ).toStrictEqual(
        asTwin({
          content: `${GROUND} ${shownType3('T3', '/S cs 1 scn', 1)}`,
          resources: '/Font<</T3 160 0 R>>',
          objects: type3(160, '400 0 d0 /O cs 1 scn 200 0 200 400 re f', colours),
        }),
      );
    });
  });
});

describe('images', () => {
  it('leaves out a stencil mask in a named fill colour and draws one in another', () => {
    const objects: ReadonlyArray<TestObject> = [{ number: 110, body: streamBody('/Type/XObject/Subtype/Image/ImageMask true/Width 1/Height 1', '\u0000') }];
    const resources = '/XObject<</M 110 0 R>>';
    expect(drawnBoth({ content: `${GROUND} /S cs 1 scn ${placed('M', 1)} /O cs 1 scn ${placed('M', 6)}`, resources, objects }, ['Spot'])).toStrictEqual(
      asTwin({ content: `${GROUND} /O cs 1 scn ${placed('M', 6)}`, resources, objects }),
    );
  });

  it('leaves out an image in a named Separation and draws one in another', () => {
    const objects = [image(110, '100 0 R'), image(111, '101 0 R')];
    const resources = '/XObject<</I0 110 0 R/I1 111 0 R>>';
    expect(drawnBoth({ content: `${GROUND} ${placed('I0', 1)} ${placed('I1', 6)}`, resources, objects }, ['Spot'])).toStrictEqual(
      asTwin({ content: `${GROUND} ${placed('I1', 6)}`, resources, objects }),
    );
  });

  it('leaves out an Indexed space over a named Separation and draws one over another', () => {
    const resources = `/ColorSpace<<${COLOUR_SPACES}/X[/Indexed 100 0 R 1<00ff>]/Y[/Indexed 101 0 R 1<00ff>]>>`;
    expect(drawnBoth({ content: `${GROUND} /X cs 1 sc 1 1 3 4 re f /Y cs 1 sc 6 1 3 4 re f`, resources }, ['Spot'])).toStrictEqual(
      asTwin({ content: `${GROUND} /Y cs 1 sc 6 1 3 4 re f`, resources }),
    );
  });
});

describe('shadings and patterns', () => {
  const shadings = [shading(110, '100 0 R'), shading(111, '101 0 R')];

  it('leaves out a shading sh paints in a named Separation and draws one in another', () => {
    const resources = '/Shading<</Sh0 110 0 R/Sh1 111 0 R>>';
    expect(drawnBoth({ content: `${GROUND} q 1 1 3 4 re W n /Sh0 sh Q q 6 1 3 4 re W n /Sh1 sh Q`, resources, objects: shadings }, ['Spot'])).toStrictEqual(
      asTwin({ content: `${GROUND} q 6 1 3 4 re W n /Sh1 sh Q`, resources, objects: shadings }),
    );
  });

  it('leaves out a shading pattern whose shading is in a named Separation and draws one in another', () => {
    const resources = '/Pattern<</P0<</PatternType 2/Shading 110 0 R>>/P1<</PatternType 2/Shading 111 0 R>>>>';
    expect(drawnBoth({ content: `${GROUND} /Pattern cs /P0 scn 1 1 3 4 re f /P1 scn 6 1 3 4 re f`, resources, objects: shadings }, ['Spot'])).toStrictEqual(
      asTwin({ content: `${GROUND} /Pattern cs /P1 scn 6 1 3 4 re f`, resources, objects: shadings }),
    );
  });

  it('leaves out an uncoloured tiling pattern painted in a named Separation and draws one painted in another', () => {
    // Each pattern is its own object, whose cell paints in the colour scn gave in the Pattern space's underlying space.
    const resources = `/ColorSpace<<${COLOUR_SPACES}/U0[/Pattern 100 0 R]/U1[/Pattern 101 0 R]>>/Pattern<</T0 110 0 R/T1 111 0 R>>`;
    const objects = [tiling(110), tiling(111)];
    expect(drawnBoth({ content: `${GROUND} /U0 cs 1 /T0 scn 1 1 3 4 re f /U1 cs 1 /T1 scn 6 1 3 4 re f`, resources, objects }, ['Spot'])).toStrictEqual(
      asTwin({ content: `${GROUND} /U1 cs 1 /T1 scn 6 1 3 4 re f`, resources, objects }),
    );
  });
});

describe('the parts of a paint in a pattern', () => {
  // A shading pattern whose shading is in Spot, which drawn raises a shading-approximated warning.
  const resources = `/ColorSpace<<${COLOUR_SPACES}>>/Pattern<</P<</PatternType 2/Shading 110 0 R>>>>/Font<</F1 140 0 R>>`;
  const objects = [shading(110, '100 0 R'), ...SQUARE_FONT];

  it.each([
    ['the fill of B', '1 w /Pattern cs /P scn /O CS 1 SCN 1 1 3 4 re B', '1 w /O CS 1 SCN 1 1 3 4 re S'],
    ['the stroke of B', '1 w /Pattern CS /P SCN /O cs 1 scn 1 1 3 4 re B', '1 w /O cs 1 scn 1 1 3 4 re f'],
    [
      'the fill of text in render mode 2',
      'BT /F1 8 Tf 1 w 2 Tr /Pattern cs /P scn /O CS 1 SCN 1 1 Td (A) Tj ET',
      'BT /F1 8 Tf 1 w 1 Tr /O CS 1 SCN 1 1 Td (A) Tj ET',
    ],
    [
      'the stroke of text in render mode 2',
      'BT /F1 8 Tf 1 w 2 Tr /Pattern CS /P SCN /O cs 1 scn 1 1 Td (A) Tj ET',
      'BT /F1 8 Tf 1 w 0 Tr /O cs 1 scn 1 1 Td (A) Tj ET',
    ],
  ] as const)('leaves out %s in a shading pattern whose shading is in a named Separation, and draws the other part alone', (_part, content, twin) => {
    expect(drawnBoth({ content: `${GROUND} ${content}`, resources, objects }, ['Spot'])).toStrictEqual(
      asTwin({ content: `${GROUND} ${twin}`, resources, objects }),
    );
  });
});

describe('paints in a d1 glyph shown in a pattern', () => {
  // The glyph fills its square and paints an image that is not a mask, which a d1 procedure may not paint, so that drawing it raises an image-damaged warning; U is a Pattern space over Spot.
  const glyph = '400 0 0 0 400 400 d1 0 0 400 400 re f /Im Do';
  const resources = `/ColorSpace<<${COLOUR_SPACES}/U[/Pattern 100 0 R]>>/Font<</T0 160 0 R>>/Pattern<</T 110 0 R>>`;

  it.each([
    ['an uncoloured tiling pattern painted in a named Separation', '/U cs 1 /T scn', tiling(110)],
    ['a shading pattern whose shading is in a named Separation', '/Pattern cs /T scn', { number: 110, body: '<</PatternType 2/Shading 111 0 R>>' }],
  ] as const)('leaves out every paint of a d1 glyph shown in %s', (_name, colour, pattern) => {
    const objects = [...type3(160, '400 0 0 0 400 400 d1 0 0 400 400 re f 0 0 200 200 re S', ''), pattern, shading(111, '100 0 R')];
    expect(drawnBoth({ content: `${GROUND} ${shownType3('T0', colour, 1)}`, resources, objects }, ['Spot'])).toStrictEqual(
      asTwin({ content: GROUND, resources, objects }),
    );
  });

  it.each([
    ['a coloured tiling pattern, which paints in no colorant', colouredTiling(110)],
    [
      'a pattern whose PatternType cannot be read',
      { number: 110, body: streamBody('/PatternType 111 0 R/PaintType 2/TilingType 1/BBox[0 0 2 2]/XStep 2/YStep 2/Resources<<>>', '0 0 1 1 re f') },
    ],
  ] as const)('draws a d1 glyph shown in %s as without the option', (_name, pattern) => {
    const objects = [...type3(160, glyph, '/XObject<</Im 162 0 R>>'), pattern, { number: 111, body: '<< garbage' }];
    const spec = { content: `${GROUND} ${shownType3('T0', '/U cs 1 /T scn', 1)}`, resources, objects };
    const unset = outcome(spec);
    expect(unset.warnings.map(kindAndObject)).toContain('image-damaged (162 0 R)');
    expect(outcome(spec, ['Spot'])).toStrictEqual(unset);
  });
});

describe('the warnings of a paint left out', () => {
  // K is a soft mask with no group, which cannot be applied; drawn, a paint under it raises a transparency-approximated warning.
  const states = '/ExtGState<</K<</SMask<</S/Luminosity>>>>>>';
  const resources = `/ColorSpace<<${COLOUR_SPACES}>>${states}/Font<</F1 140 0 R>>/XObject<</I 110 0 R/K 111 0 R>>/Shading<</Sh 112 0 R>>`;
  const objects = [
    image(110, '100 0 R'),
    { number: 111, body: streamBody('/Type/XObject/Subtype/Image/ImageMask true/Width 1/Height 1', '\u0000') },
    shading(112, '100 0 R'),
    ...SQUARE_FONT,
  ];

  it.each([
    ['a fill', '/S cs 1 scn 1 1 3 4 re f'],
    ['text', 'BT /F1 8 Tf /S cs 1 scn 1 1 Td (A) Tj ET'],
    ['a stencil mask', `/S cs 1 scn ${placed('K', 1)}`],
    ['an image', placed('I', 1)],
    ['a shading', '/Sh sh'],
  ] as const)('raises none for %s under a soft mask that cannot be applied', (_paint, paint) => {
    expect(drawnBoth({ content: `${GROUND} /K gs ${paint}`, resources, objects }, ['Spot'])).toStrictEqual(
      asTwin({ content: `${GROUND} /K gs`, resources, objects }),
    );
  });
});

describe('paints decided from their pattern, their own space or the text they are shown in', () => {
  // M sets a soft mask with no group, which cannot be applied and which a paint drawn, or decided only as its space is resolved, warns of with transparency-approximated; a paint whose every part is left out before it is drawn warns of nothing. U is a Pattern space over Spot written in it.
  const resources = `/ColorSpace<<${COLOUR_SPACES}/U[/Pattern ${SPOT}]>>/ExtGState<</M<</SMask<</S/Luminosity>>>>>>/Font<</T0 160 0 R>>/Pattern<</T 110 0 R/H 111 0 R>>`;
  const objects = [
    ...type3(160, '400 0 0 0 400 400 d1 0 0 400 400 re f', ''),
    tiling(110),
    {
      number: 111,
      body: `<</PatternType 2/Shading<</ShadingType 2/ColorSpace ${SPOT}/Coords[0 0 10 0]/Function<</FunctionType 2/Domain[0 1]/C0[0.4]/C1[1]/N 1>>/Extend[true true]>>>>`,
    },
  ];
  const NOTHING = { rgba: grid('gggggggggg', 'gggggggggg', 'gggggggggg', 'gggggggggg', 'gggggggggg', 'gggggggggg'), warnings: [] };

  it.each([
    ['a stroke in a named Separation', '/S CS 1 SCN 1 w 1 1 3 4 re S'],
    ['a fill in an uncoloured tiling pattern painted in a named Separation', '/U cs 1 /T scn 1 1 3 4 re f'],
    ["a d1 glyph shown in a shading pattern whose shading's ColorSpace is a named Separation", shownType3('T0', '/Pattern cs /H scn', 1)],
  ] as const)('leaves out %s before it is drawn, warning of nothing under a soft mask that cannot be applied', (_paint, paint) => {
    expect(outcome({ content: `${GROUND} /M gs ${paint}`, resources, objects }, ['Spot'])).toStrictEqual(NOTHING);
    expect(outcome({ content: `${GROUND} /M gs ${paint}`, resources, objects }).warnings.map(warning => warning.kind)).toContain('transparency-approximated');
  });

  it('draws a d1 glyph shown in a coloured tiling pattern in a Pattern space over a named Separation with its cell, as without the option', () => {
    // A coloured tiling pattern paints in no colorant of its own, whatever the Pattern space's underlying space, and its cell's black square, in DeviceGray, is not left out; the glyph covers columns 1 to 4 of rows 1 to 4, where the cell paints the first of every 2 columns and rows from the page's origin.
    const spec = {
      content: `${GROUND} ${shownType3('T0', '/U cs 1 /T scn', 1)}`,
      resources,
      objects: [...type3(160, '400 0 0 0 400 400 d1 0 0 400 400 re f', ''), colouredTiling(110)],
    };
    const expected = { rgba: grid('gggggggggg', 'ggkgkggggg', 'gggggggggg', 'ggkgkggggg', 'gggggggggg', 'gggggggggg'), kinds: [] };
    for (const names of [['Spot'], undefined]) {
      const { rgba, warnings } = outcome(spec, names);
      expect({ rgba, kinds: warnings.map(warning => warning.kind) }).toStrictEqual(expected);
    }
  });

  it.each([
    ['0, fill', 0],
    ['1, stroke', 1],
    ['2, fill and stroke', 2],
  ])(
    'leaves out text in render mode %s inside a d1 glyph shown in a colour whose colorant name is an indirect object, without reading its font',
    (_mode, mode) => {
      // X, object 102, is a Separation space whose colorant name is object 125, Spot, so the glyph is decided as its procedure's paints resolve the text's fill colour; drawn, the Helvetica text inside it, which embeds no program, raises font-not-drawn.
      const spec = {
        content: `${GROUND} ${shownType3('T0', '/X cs 1 scn', 1)}`,
        resources: '/ColorSpace<</X 102 0 R>>/Font<</T0 160 0 R>>',
        objects: [
          ...type3(
            160,
            `400 0 0 0 400 400 d1 BT /F2 400 Tf ${String(mode)} Tr 0 0 Td (A) Tj ET`,
            '/Font<</F2<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>',
          ),
          { number: 102, body: '[/Separation 125 0 R/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 0 0]/N 1>>]' },
          { number: 125, body: '/Spot' },
        ],
      };
      expect(outcome(spec, ['Spot'])).toStrictEqual({
        rgba: grid('gggggggggg', 'gggggggggg', 'gggggggggg', 'gggggggggg', 'gggggggggg', 'gggggggggg'),
        warnings: [],
      });
      expect(outcome(spec).warnings.map(warning => warning.kind)).toStrictEqual(['font-not-drawn']);
    },
  );
});

describe('coloured tiling patterns in a Pattern space over a named space', () => {
  // A coloured tiling pattern is drawn with its cell, whatever the Pattern space's underlying space; the underlying space is resolved all the same, and the tint transforms of FunctionType 99 cannot be built, which drawn whole raises colour-space-unreadable.
  const twin = { content: `${GROUND} /Pattern cs /C scn 1 1 3 4 re f`, resources: '/ColorSpace<<>>/Pattern<</C 110 0 R>>', objects: [colouredTiling(110)] };

  it.each([
    ['a named Separation whose tint transform cannot be built', '[/Separation/Spot/DeviceRGB<</FunctionType 99>>]', 'Spot'],
    ['an Indexed space over a named Separation', '[/Indexed 100 0 R 1<00ff>]', 'Spot'],
    ['a DeviceN space of a named colorant whose tint transform cannot be built', '[/DeviceN[/Spot]/DeviceRGB<</FunctionType 99>>]', 'Spot'],
  ] as const)('resolves %s as left out, raising no colour warning', (_name, space, name) => {
    const spec = {
      content: `${GROUND} /V cs /C scn 1 1 3 4 re f`,
      resources: `/ColorSpace<</V[/Pattern ${space}]>>/Pattern<</C 110 0 R>>`,
      objects: [colouredTiling(110)],
    };
    const drawnTwin = outcome(twin);
    expect(drawnTwin.warnings).toStrictEqual([]);
    expect(outcome(spec, [name])).toStrictEqual(drawnTwin);
  });
});

describe('Pattern spaces over a space whose alternate is a named Separation', () => {
  it.each([
    ['a named Separation', '[/Separation/Outer 100 0 R<</FunctionType 99>>]', 'Spot'],
    [
      'Separation All, with All named',
      '[/Separation/Outer[/Separation/All/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 0 0]/N 1>>]<</FunctionType 99>>]',
      'All',
    ],
  ] as const)('resolves an underlying space whose alternate is %s as without the option, its tint transform warned of', (_name, space, name) => {
    // An alternate is never left out, so the underlying space is resolved, and its tint transform of FunctionType 99, which cannot be built, raises colour-space-unreadable as without the option.
    const spec = {
      content: `${GROUND} /V cs /C scn 1 1 3 4 re f`,
      resources: `/ColorSpace<</V[/Pattern ${space}]>>/Pattern<</C 110 0 R>>`,
      objects: [colouredTiling(110)],
    };
    const unset = outcome(spec);
    expect(unset.warnings.map(warning => warning.kind)).toStrictEqual(['colour-space-unreadable', 'colour-space-unreadable']);
    expect(outcome(spec, [name])).toStrictEqual(unset);
  });
});

describe('paints inside forms, groups and appearances', () => {
  // Spot fills columns 1 to 6 and Other columns 4 to 8 above it, so that they overlap in columns 4 to 6.
  const BOTH = '/S cs 1 scn 1 1 6 4 re f /O cs 1 scn 4 1 5 4 re f';
  const OTHER_ALONE = '/O cs 1 scn 4 1 5 4 re f';

  it('leaves out a paint inside a form', () => {
    expect(drawnBoth({ content: `${GROUND} /Fm Do`, resources: '/XObject<</Fm 120 0 R>>', objects: [form(120, '', BOTH)] }, ['Spot'])).toStrictEqual(
      asTwin({ content: `${GROUND} /Fm Do`, resources: '/XObject<</Fm 120 0 R>>', objects: [form(120, '', OTHER_ALONE)] }),
    );
  });

  it('composites a transparency group at alpha 0.5 as if it did not paint the paint left out', () => {
    const resources = '/XObject<</Fm 120 0 R>>/ExtGState<</Half<</ca 0.5>>>>';
    const group = '/Group<</S/Transparency>>';
    expect(drawnBoth({ content: `${GROUND} /Half gs /Fm Do`, resources, objects: [form(120, group, BOTH)] }, ['Spot'])).toStrictEqual(
      asTwin({ content: `${GROUND} /Half gs /Fm Do`, resources, objects: [form(120, group, OTHER_ALONE)] }),
    );
  });

  it("leaves out a paint inside an annotation's appearance", () => {
    const annotation: TestObject = { number: 130, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 6]/F 4/AP<</N 120 0 R>>>>' };
    expect(drawnBoth({ content: GROUND, entries: '/Annots[130 0 R]', objects: [annotation, form(120, '', BOTH)] }, ['Spot'])).toStrictEqual(
      asTwin({ content: GROUND, entries: '/Annots[130 0 R]', objects: [annotation, form(120, '', OTHER_ALONE)] }),
    );
  });
});

describe('spaces that are never left out', () => {
  it('draws DeviceGray, DeviceRGB, DeviceCMYK and ICCBased paints whatever the process colorant names, and leaves out a Separation named Cyan', () => {
    const objects: ReadonlyArray<TestObject> = [{ number: 110, body: streamBody('/N 3/Filter/ASCIIHexDecode', hex(srgbProfileBytes())) }];
    const resources = `/ColorSpace<<${COLOUR_SPACES}/I[/ICCBased 110 0 R]/C[/Separation/Cyan/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[0 1 1]/N 1>>]>>`;
    const process = '0.5 g 0 0 2 6 re f 1 0 0 rg 2 0 2 6 re f 1 0 0 0 k 4 0 2 6 re f /I cs 0 0 1 sc 6 0 2 6 re f';
    expect(
      drawnBoth({ content: `${GROUND} ${process} /C cs 1 scn 8 0 2 6 re f`, resources, objects }, [
        'Cyan',
        'Magenta',
        'Yellow',
        'Black',
        'Gray',
        'Red',
        'Green',
        'Blue',
      ]),
    ).toStrictEqual(asTwin({ content: `${GROUND} ${process}`, resources, objects }));
  });

  it('leaves out a Separation space whose colorant is All only when All is named', () => {
    // Separation All paints every colorant at the tint, which on sRGB is the grey 1 − tint (ISO 32000-1:2008, 8.6.6.4).
    const resources = `/ColorSpace<<${COLOUR_SPACES}/A[/Separation/All/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[0 1 1]/N 1>>]>>`;
    const all = '/A cs 0.6 scn 1 1 3 4 re f';
    const spot = '/S cs 1 scn 6 1 3 4 re f';
    expect(drawnBoth({ content: `${GROUND} ${all} ${spot}`, resources }, ['Spot'])).toStrictEqual(asTwin({ content: `${GROUND} ${all}`, resources }));
    expect(drawnBoth({ content: `${GROUND} ${all} ${spot}`, resources }, ['All'])).toStrictEqual(asTwin({ content: `${GROUND} ${spot}`, resources }));
  });

  it.each([
    ['before', '1 g 1 1 3 4 re f /S cs 1 scn 6 1 3 4 re f', '1 g 1 1 3 4 re f'],
    ['after', '/S cs 1 scn 6 1 3 4 re f 1 g 1 1 3 4 re f', '1 g 1 1 3 4 re f'],
  ] as const)('draws a DeviceGray paint whose DefaultGray is a named Separation, %s a paint of that Separation that is left out', (_order, content, twin) => {
    // DefaultGray is the Separation space Spot itself, object 100, so that DeviceGray 1 is drawn as Spot's tint 1, red (ISO 32000-1:2008, 8.6.5.6).
    const resources = `/ColorSpace<<${COLOUR_SPACES}/DefaultGray 100 0 R>>`;
    expect(drawnBoth({ content: `${GROUND} ${content}`, resources }, ['Spot'])).toStrictEqual(asTwin({ content: `${GROUND} ${twin}`, resources }));
  });
});

describe('spaces nested in others', () => {
  it.each([
    ['before', '/V cs 1 scn 1 1 3 4 re f /S cs 1 scn 6 1 3 4 re f', '/V cs 1 scn 1 1 3 4 re f'],
    ['after', '/S cs 1 scn 6 1 3 4 re f /V cs 1 scn 1 1 3 4 re f', '/V cs 1 scn 1 1 3 4 re f'],
  ] as const)('draws a Separation space whose alternate is a named Separation, %s a paint in that Separation, which is left out', (_order, content, twin) => {
    // ISO 32000-1:2008, 8.6.6.4 does not allow a Separation alternate; an alternate is a conversion rather than a paint, so it is never left out, and Outer's tint 1 is Spot's tint 1, red, whether or not the same space object, painted in alone, is left out.
    const resources = `/ColorSpace<<${COLOUR_SPACES}/V[/Separation/Outer 100 0 R<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>]>>`;
    expect(drawnBoth({ content: `${GROUND} ${content}`, resources }, ['Spot'])).toStrictEqual(asTwin({ content: `${GROUND} ${twin}`, resources }));
    expect(outcome({ content: `${GROUND} ${twin}`, resources }).rgba).toStrictEqual(
      grid('gggggggggg', 'gRRRgggggg', 'gRRRgggggg', 'gRRRgggggg', 'gRRRgggggg', 'gggggggggg'),
    );
  });
});

describe('a white plate', () => {
  it('draws the artwork under a white Separation plate set to overprint when White is named, and the plate over it when not', () => {
    // The plate's alternate is light grey, so that drawn without overprint simulation it hides the red artwork.
    const resources =
      '/ColorSpace<</W[/Separation/White/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[0.8 0.8 0.8]/N 1>>]>>/ExtGState<</OP<</OP true/op true/OPM 1>>>>';
    const content = '1 0 0 rg 2 1 4 3 re f /OP gs /W cs 1 scn 0 0 10 6 re f';
    const artwork = Array.from({ length: 60 }, (_, index) => {
      const [column, row] = [index % 10, Math.floor(index / 10)];
      return column >= 2 && column <= 5 && row >= 2 && row <= 4 ? pixel(255, 0) : pixel(255, 255);
    }).flat();
    const page = (names?: ReadonlyArray<ColorantName>): Outcome => {
      const bytes = textPdfBytes({ pages: [{ content, resources, entries: '/CropBox[0 0 10 6]' }] });
      const drawn = renderPage(loadDocument(bytes), 0, names === undefined ? { size: PPI_72 } : { size: PPI_72, omitColorants: names });
      return { rgba: [...drawn.rgba], warnings: drawn.warnings };
    };
    expect(page(['White'])).toStrictEqual({ rgba: artwork, warnings: [] });
    expect(page()).toStrictEqual({ rgba: Array.from({ length: 60 }, () => pixel(204, 204)).flat(), warnings: [] });
  });
});

describe('paints decided as their colour space is resolved', () => {
  // X, object 102, is a Separation space whose colorant name is object 125, Spot, so that only resolving the space reads the name; P is a Pattern space over it, and Q one whose family, object 103, is an indirect object.
  const indirect: ReadonlyArray<TestObject> = [
    { number: 102, body: '[/Separation 125 0 R/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 0 0]/N 1>>]' },
    { number: 125, body: '/Spot' },
    { number: 103, body: '/Pattern' },
    { number: 110, body: streamBody('/Type/XObject/Subtype/Image/ImageMask true/Width 1/Height 1', '\u0000') },
    // An image in X whose data is damaged, which drawing it reads and warns of.
    { number: 111, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace 102 0 R/BitsPerComponent 8/Filter/FlateDecode', 'xx') },
    shading(112, '102 0 R'),
    tiling(113),
    { number: 114, body: '<</PatternType 2/Shading 112 0 R>>' },
    { number: 150, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
  ];
  const resources = `/ColorSpace<<${COLOUR_SPACES}/X 102 0 R/P[/Pattern 102 0 R]/Q[103 0 R 100 0 R]>>/XObject<</M 110 0 R/I 111 0 R>>/Shading<</Sh 112 0 R>>/Pattern<</T 113 0 R/H 114 0 R>>/Font<</F 150 0 R>>/ExtGState<</Sm<</SMask<</S/Luminosity>>>>>>`;

  it.each([
    ['a fill', '/X cs 1 scn 1 1 3 4 re f', []],
    ['a stroke', '/X CS 1 SCN 1 w 1 1 3 4 re S', []],
    ['text, which is not shaped, so its font is not read', 'BT /F 4 Tf /X cs 1 scn 1 1 Td (A) Tj ET', ['font-not-drawn ']],
    ['a stencil mask', `/X cs 1 scn ${placed('M', 1)}`, []],
    ['an image, whose data is not read', placed('I', 1), ['image-damaged (111 0 R)']],
    ['a shading', '/Sh sh', []],
    ['an uncoloured tiling pattern', '/P cs 1 /T scn 1 1 3 4 re f', []],
    ['an uncoloured tiling pattern in a Pattern space whose family is an indirect object', '/Q cs 1 /T scn 1 1 3 4 re f', []],
    ['a shading pattern', '/Pattern cs /H scn 1 1 3 4 re f', []],
  ] as const)('leaves out %s, raising none of its own warnings', (_paint, paint, warned) => {
    const unset = outcome({ content: `${GROUND} ${paint}`, resources, objects: indirect });
    expect(unset.warnings.map(kindAndObject)).toStrictEqual(warned);
    expect(unset.rgba).not.toStrictEqual(outcome({ content: GROUND, resources, objects: indirect }).rgba);
    expect(outcome({ content: `${GROUND} ${paint}`, resources, objects: indirect }, ['Spot'])).toStrictEqual(
      outcome({ content: GROUND, resources, objects: indirect }),
    );
  });

  // ISO 32000-1:2008, 7.3.10: an indirect object may be used wherever an object of its type may.
  it('draws the cell of a tiling pattern in a Pattern space whose family is an indirect object', () => {
    const [direct, named] = [`${COLOUR_SPACES}/Q[/Pattern 100 0 R]`, `${COLOUR_SPACES}/Q[103 0 R 100 0 R]`].map(spaces =>
      outcome({ content: `${GROUND} /Q cs 1 /T scn 1 1 3 4 re f`, resources: `/ColorSpace<<${spaces}>>/Pattern<</T 113 0 R>>`, objects: indirect }),
    );
    expect(named).toStrictEqual(direct);
  });

  // The kinds of the warnings `paint`, under a soft mask with no group, which cannot be applied, raises with Spot named.
  const kinds = (paint: string): Array<string> =>
    outcome({ content: `${GROUND} /Sm gs ${paint}`, resources, objects: indirect }, ['Spot']).warnings.map(warning => warning.kind);

  it('raises the warning of a soft mask that cannot be applied for a paint decided as its space is resolved, and none for one decided before it is drawn', () => {
    // A soft mask that cannot be applied is warned of before the paint's colour space is resolved; S, object 100, names Spot in the space itself, so its fill is decided before anything of it is looked up.
    expect(kinds('/X cs 1 scn 1 1 3 4 re f')).toStrictEqual(['transparency-approximated']);
    expect(kinds('/S cs 1 scn 1 1 3 4 re f')).toStrictEqual([]);
  });

  it('draws a JPXDecode image whose colorant name is an indirect object as its placeholder, as without the option, since the placeholder is drawn before its space is resolved', () => {
    const jpx: TestObject = {
      number: 115,
      body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace 102 0 R/BitsPerComponent 8/Filter/JPXDecode', 'x'),
    };
    const spec = { content: `${GROUND} ${placed('J', 1)}`, resources: `${resources}/XObject<</J 115 0 R>>`, objects: [...indirect, jpx] };
    const unset = outcome(spec);
    expect(unset.warnings.map(warning => warning.kind)).toStrictEqual(['image-not-drawn']);
    expect(outcome(spec, ['Spot'])).toStrictEqual(unset);
  });

  it("decides a shading that sh paints in a d1 glyph shown in a colour not left out by the shading's own space, in which it is drawn", () => {
    // The text is shown in Other, so the glyph's fill is drawn; the shading inside it is in X, whose colorant name Spot is an indirect object, and is left out as its space is resolved.
    const glyph = '400 0 0 0 400 400 d1 0 0 200 400 re f /Sh sh';
    const glyphResources = '/Shading<</Sh 112 0 R>>';
    const objects = [...indirect, ...type3(160, glyph, glyphResources)];
    const twinObjects = [...indirect, ...type3(160, '400 0 0 0 400 400 d1 0 0 200 400 re f', glyphResources)];
    const fonts = `${resources}/Font<</T0 160 0 R>>`;
    expect(drawnBoth({ content: `${GROUND} ${shownType3('T0', '/O cs 1 scn', 1)}`, resources: fonts, objects }, ['Spot'])).toStrictEqual(
      asTwin({ content: `${GROUND} ${shownType3('T0', '/O cs 1 scn', 1)}`, resources: fonts, objects: twinObjects }),
    );
  });

  it('draws an image after a soft mask whose group first resolved a DeviceN space of None components alone in that space, as without the option', () => {
    // N0, object 104, is a DeviceN space of None components alone whose alternate is Spot. The soft mask's group fills in N0, which the resolver resolves with nothing left out; the image after it, behind JPXDecode, paints in N0 too, which paints nothing and is never left out, so its placeholder is drawn and warned of.
    const objects: ReadonlyArray<TestObject> = [
      { number: 104, body: '[/DeviceN[/None/None]100 0 R<</FunctionType 2/Domain[0 1 0 1]/C0[0]/C1[1]/N 1>>]' },
      { number: 120, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 6]/Group<</S/Transparency/CS/DeviceRGB>>', '/N0 cs 1 1 scn 0 0 10 6 re f') },
      { number: 116, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace 104 0 R/BitsPerComponent 8/Filter/JPXDecode', 'x') },
    ];
    const spec = {
      content: `${GROUND} q /Lum gs 1 1 0 rg 0 0 1 1 re f Q ${placed('J', 6)}`,
      resources: '/ColorSpace<</N0 104 0 R>>/ExtGState<</Lum<</SMask<</S/Luminosity/G 120 0 R>>>>>>/XObject<</J 116 0 R>>',
      objects,
    };
    const unset = outcome(spec);
    expect(unset.warnings.map(warning => warning.kind)).toContain('image-not-drawn');
    expect(outcome(spec, ['Spot'])).toStrictEqual(unset);
  });
});
