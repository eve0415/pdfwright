import type { InspectWarning } from '../../content/inspectWarning.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { TestPage } from '../../testing/textPdf.ts';
import type { ColorantUse, ListColorantsOptions, PageColorants } from './listColorants.ts';

import * as fc from 'fast-check';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { createBudget } from '../../document/budget.ts';
import { internalsOf } from '../../document/documentInternals.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { ObjectStore } from '../../document/objectStore.ts';
import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { PdfDictionaryEntries } from '../../object/pdfDictionaryEntries.ts';
import { pdfReference } from '../../object/pdfObject.ts';
import { inOperation } from '../../testing/inOperation.ts';
import { latin1Bytes, latin1Text, streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import {
  UNREADABLE_CONTENT_WARNINGS,
  UNREADABLE_RESOURCES_WARNINGS,
  unreadableContentDocument,
  unreadableResourcesDocument,
} from '../../testing/unreadableContent.ts';

import { listColorants } from './listColorants.ts';

const TINT = '<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 1 0 0]/N 1>>';
const separation = (name: string, alternate = '/DeviceCMYK'): string => `[/Separation/${name}${alternate} ${TINT}]`;
const FONT = '/Font<</F1<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>';
const SPACES = `/ColorSpace<</CS1 ${separation('Gold')}/CS2 ${separation('Silver')}>>`;

const pagesOf = (pages: ReadonlyArray<TestPage>, objects: ReadonlyArray<TestObject> = [], options: ListColorantsOptions = {}): ReadonlyArray<PageColorants> =>
  listColorants(loadDocument(textPdfBytes({ pages, objects })), options);

const describeUse = ({ name, kind, painted, selected, declared }: ColorantUse): string =>
  `${latin1Text(name)} ${kind} p=${painted.join(',')} s=${selected.join(',')} d=${declared.join(',')}`;

interface Fixture {
  /** Further Resources entries. */
  readonly resources?: string;
  /** Extra ColorSpace resources beside CS1 (Gold) and CS2 (Silver). */
  readonly spaces?: string;
  readonly objects?: ReadonlyArray<TestObject>;
  /** Further page dictionary entries. */
  readonly entries?: string;
}

// The first page, whose resources hold CS1 (Gold), CS2 (Silver) and F1 (Helvetica) beside what the fixture adds.
const firstPage = (content: string, { resources = '', spaces = '', objects = [], entries = '' }: Fixture = {}): PageColorants | undefined => {
  const [page] = pagesOf(
    [{ content, resources: `/ColorSpace<</CS1 ${separation('Gold')}/CS2 ${separation('Silver')}${spaces}>>${FONT}${resources}`, entries }],
    objects,
  );
  return page;
};

// Each colorant of the first page, as `name kind p=painted s=selected d=declared`.
const colorants = (content: string, fixture: Fixture = {}): Array<string> => firstPage(content, fixture)?.colorants.map(use => describeUse(use)) ?? [];

const SILVER_UNUSED = 'Silver spot p= s= d=resources';

const type3Font = (procedures: string): string =>
  `<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 111 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]/Resources<<${procedures}>>>>`;

const imageObject = (space: string): string => streamBody(`/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace ${space}/BitsPerComponent 8`, 'a');

const appearance = (number: number, space: string): TestObject => ({
  number,
  body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<<${SPACES}>>`, `/${space} cs 1 scn 0 0 10 10 re f`),
});

describe('painted colorants', () => {
  it('counts a DeviceN DefaultCMYK colorant painted with the k operator', () => {
    const [page] = pagesOf(
      [{ content: '0 0 0 1 k 0 0 10 10 re f', resources: '/ColorSpace<</DefaultCMYK[/DeviceN[/Cyan/Magenta/Yellow/Spot]/DeviceCMYK 120 0 R]>>' }],
      [{ number: 120, body: streamBody('/FunctionType 4/Domain[0 1 0 1 0 1 0 1]/Range[0 1 0 1 0 1 0 1]', '') }],
    );
    const spot = page?.colorants.find(use => latin1Text(use.name) === 'Spot');
    expect(spot).toMatchObject({ painted: ['fill'], declared: [] });
  });

  it('reports fills, strokes and text by the operation that paints them', () => {
    expect([
      colorants('/CS1 cs 1 scn 0 0 10 10 re f'),
      colorants('/CS1 CS 1 SCN 0 0 m 10 10 l S'),
      colorants('/CS1 cs /CS2 CS 0 0 10 10 re B'),
      colorants('BT /F1 12 Tf /CS1 cs 1 scn (a) Tj ET'),
      colorants('BT /F1 12 Tf 1 Tr /CS1 CS 1 SCN (a) Tj ET'),
    ]).toStrictEqual([
      ['Gold spot p=fill s= d=', 'Silver spot p= s= d=resources'],
      ['Gold spot p=stroke s= d=', 'Silver spot p= s= d=resources'],
      ['Gold spot p=fill s= d=', 'Silver spot p=stroke s= d='],
      ['Gold spot p=text s= d=', 'Silver spot p= s= d=resources'],
      ['Gold spot p=text s= d=', 'Silver spot p= s= d=resources'],
    ]);
  });

  it('reports images, image masks, inline images and shadings', () => {
    const objects: Array<TestObject> = [
      { number: 120, body: imageObject(separation('Image')) },
      { number: 121, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ImageMask true', 'a') },
      { number: 122, body: `<</ShadingType 2/ColorSpace ${separation('Shade')}/Coords[0 0 1 0]/Function ${TINT}>>` },
    ];
    const fixture: Fixture = { resources: '/XObject<</Im1 120 0 R/Im2 121 0 R>>/Shading<</Sh1 122 0 R>>', objects };
    expect([
      colorants('/Im1 Do', fixture),
      colorants('/CS1 cs 1 scn /Im2 Do', fixture),
      colorants('BI /W 1 /H 1 /CS /CS2 /BPC 8 ID a EI', fixture),
      colorants('/CS2 cs 1 scn BI /W 1 /H 1 /IM true ID \u0000 EI', fixture),
      colorants('/Sh1 sh', fixture),
    ]).toStrictEqual([
      ['Gold spot p= s= d=resources', 'Image spot p=image s= d=', 'Shade spot p= s= d=resources', 'Silver spot p= s= d=resources'],
      ['Gold spot p=image-mask s= d=', 'Image spot p= s= d=resources', 'Shade spot p= s= d=resources', 'Silver spot p= s= d=resources'],
      ['Gold spot p= s= d=resources', 'Image spot p= s= d=resources', 'Shade spot p= s= d=resources', 'Silver spot p=inline-image s= d='],
      ['Gold spot p= s= d=resources', 'Image spot p= s= d=resources', 'Shade spot p= s= d=resources', 'Silver spot p=image-mask s= d='],
      ['Gold spot p= s= d=resources', 'Image spot p= s= d=resources', 'Shade spot p=shading s= d=', 'Silver spot p= s= d=resources'],
    ]);
  });

  it('reports the spaces patterns paint in: a shading pattern, an uncoloured pattern base and a coloured pattern cell', () => {
    const objects: Array<TestObject> = [
      { number: 130, body: `<</PatternType 2/Shading<</ShadingType 2/ColorSpace ${separation('Shade')}/Coords[0 0 1 0]/Function ${TINT}>>>>` },
      { number: 131, body: streamBody(`/PatternType 1/PaintType 2/TilingType 1/BBox[0 0 1 1]/XStep 1/YStep 1/Resources<<${SPACES}>>`, '/CS2 cs 0 0 1 1 re f') },
      {
        number: 132,
        body: streamBody(`/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 1 1]/XStep 1/YStep 1/Resources<<${SPACES}>>`, '/CS2 cs 1 scn 0 0 1 1 re f'),
      },
    ];
    const fixture: Fixture = { resources: '/Pattern<</P1 130 0 R/P2 131 0 R/P3 132 0 R>>', spaces: `/PG [/Pattern ${separation('Base')}]`, objects };
    expect([
      colorants('/Pattern cs /P1 scn 0 0 10 10 re f', fixture),
      colorants('/PG cs 1 /P2 scn 0 0 10 10 re f', fixture),
      colorants('/Pattern cs /P3 scn 0 0 10 10 re f', fixture),
    ]).toStrictEqual([
      ['Base spot p= s= d=resources', 'Gold spot p= s= d=resources', 'Shade spot p=fill,pattern s= d=', 'Silver spot p= s= d=resources'],
      ['Base spot p=fill,pattern s= d=', 'Gold spot p= s= d=resources', 'Shade spot p= s= d=resources', 'Silver spot p= s= d=resources,uncoloured-pattern'],
      ['Base spot p= s= d=resources', 'Gold spot p= s= d=resources', 'Shade spot p= s= d=resources', 'Silver spot p=fill,pattern s= d='],
    ]);
  });

  it('counts colours a d0 glyph sets, and the current colour a d1 glyph paints with, while colours set in a d1 glyph are declared', () => {
    const d0: Array<TestObject> = [
      { number: 110, body: type3Font(SPACES) },
      { number: 111, body: streamBody('', '1000 0 d0 /CS2 cs 1 scn 0 0 750 750 re f') },
    ];
    const d1: Array<TestObject> = [
      { number: 110, body: type3Font(SPACES) },
      { number: 111, body: streamBody('', '1000 0 0 0 750 750 d1 /CS2 cs 1 scn 0 0 750 750 re f') },
    ];
    const resources = '/Font<</T3 110 0 R>>';
    expect([
      colorants('BT /T3 12 Tf (a) Tj ET', { resources, objects: d0 }),
      colorants('BT /T3 12 Tf /CS1 cs 1 scn (a) Tj ET', { resources, objects: d1 }),
    ]).toStrictEqual([
      ['Gold spot p= s= d=resources', 'Silver spot p=fill,type3-glyph s= d='],
      ['Gold spot p=text,type3-glyph s= d=', 'Silver spot p= s= d=resources,d1-glyph'],
    ]);
  });

  // Table 113: a d1 glyph procedure's image mask is painted in the colour of the text, as its paths are.
  it.each([
    ['an image mask XObject', '/M Do'],
    ['an inline image mask', 'BI /W 1 /H 1 /IM true ID \u0000 EI'],
  ])('counts only the colour of the text for %s in a d1 glyph', (_name, mask) => {
    const objects: Array<TestObject> = [
      { number: 110, body: type3Font(`${SPACES}/XObject<</M 121 0 R>>`) },
      { number: 111, body: streamBody('', `1000 0 0 0 750 750 d1 /CS2 cs 1 scn ${mask}`) },
      { number: 121, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ImageMask true', 'a') },
    ];
    expect(colorants('BT /T3 12 Tf /CS1 cs 1 scn (a) Tj ET', { resources: '/Font<</T3 110 0 R>>', objects })).toStrictEqual([
      'Gold spot p=text,type3-glyph s= d=',
      'Silver spot p= s= d=resources,d1-glyph',
    ]);
  });

  it('counts the fill colour of Type 3 text in every render mode but 3, and never its stroke colour', () => {
    const objects: Array<TestObject> = [
      { number: 110, body: type3Font(SPACES) },
      { number: 111, body: streamBody('', '1000 0 0 0 750 750 d1 0 0 750 750 re f') },
    ];
    const resources = '/Font<</T3 110 0 R>>/ExtGState<</NoStroke<</CA 0>>>>';
    // 9.3.6: "Only a value of 3 for text rendering mode shall have any effect on text displayed in a Type 3 font", so each mode but 3 paints the glyph as mode 0 does, with the fill colour and fill alpha.
    const painted = ['Gold spot p=text,type3-glyph s= d=', 'Silver spot p= s=colour-space-only d=resources'];
    expect(
      [0, 1, 2, 3, 4, 5, 6, 7].map(mode =>
        colorants(`/NoStroke gs BT /T3 12 Tf ${String(mode)} Tr /CS1 cs 1 scn /CS2 CS 1 SCN (a) Tj ET`, { resources, objects }),
      ),
    ).toStrictEqual([
      painted,
      painted,
      painted,
      ['Gold spot p= s=invisible-text d=resources', 'Silver spot p= s=colour-space-only d=resources'],
      painted,
      painted,
      painted,
      painted,
    ]);
  });

  const GOLD_ONLY_SELECTED = 'Gold spot p= s=colour-space-only d=resources';
  const SILVER_ONLY_SELECTED = 'Silver spot p= s=colour-space-only d=resources';

  // Table 113: a d1 glyph's description "is executed solely to determine the glyph's shape", which is painted in the colour of the text, its fill colour in every render mode but 3 (9.3.6), at the fill alpha, though Ghostscript 10.05.1 and MuPDF 1.25.1 paint it at the stroke alpha in mode 1; a d0 glyph's own operators paint it. Each row gives the colorants under ca 0 CA 1 in modes 0 and 1, then under ca 1 CA 0 in either mode.
  it.each([
    [
      'a d1 glyph that fills',
      '1000 0 0 0 750 750 d1 0 0 750 750 re f',
      ['Gold spot p= s=invisible-text d=resources', SILVER_ONLY_SELECTED],
      ['Gold spot p=text,type3-glyph s= d=', SILVER_ONLY_SELECTED],
      ['Gold spot p=text,type3-glyph s= d=', SILVER_ONLY_SELECTED],
    ],
    [
      'a d1 glyph that strokes',
      '1000 0 0 0 750 750 d1 100 w 100 100 500 500 re S',
      ['Gold spot p= s=invisible-text d=resources', SILVER_ONLY_SELECTED],
      ['Gold spot p=text,type3-glyph s= d=', SILVER_ONLY_SELECTED],
      ['Gold spot p=text,type3-glyph s= d=', SILVER_ONLY_SELECTED],
    ],
    [
      'a d0 glyph that fills',
      '1000 0 d0 0 0 750 750 re f',
      ['Gold spot p= s=invisible-text d=resources', SILVER_ONLY_SELECTED],
      ['Gold spot p= s=invisible-text d=resources', SILVER_ONLY_SELECTED],
      ['Gold spot p=fill,type3-glyph s= d=', SILVER_ONLY_SELECTED],
    ],
    [
      'a d0 glyph that strokes',
      '1000 0 d0 100 w 100 100 500 500 re S',
      [GOLD_ONLY_SELECTED, 'Silver spot p=stroke,type3-glyph s= d='],
      [GOLD_ONLY_SELECTED, 'Silver spot p=stroke,type3-glyph s= d='],
      [GOLD_ONLY_SELECTED, 'Silver spot p= s=invisible-text d=resources'],
    ],
    [
      'a glyph whose procedure declares neither d0 nor d1 and strokes',
      '100 w 100 100 500 500 re S',
      [GOLD_ONLY_SELECTED, 'Silver spot p=stroke,type3-glyph s= d='],
      [GOLD_ONLY_SELECTED, 'Silver spot p=stroke,type3-glyph s= d='],
      [GOLD_ONLY_SELECTED, 'Silver spot p= s=invisible-text d=resources'],
    ],
  ])('counts what %s paints at the alpha renderers paint it at, in render modes 0 and 1', (_, procedure, noFill, noFillStroked, noStroke) => {
    const objects: Array<TestObject> = [
      { number: 110, body: type3Font(SPACES) },
      { number: 111, body: streamBody('', procedure) },
    ];
    const resources = '/Font<</T3 110 0 R>>/ExtGState<</NoFill<</ca 0/CA 1>>/NoStroke<</ca 1/CA 0>>>>';
    const lines = (state: string, mode: number): Array<string> =>
      colorants(`/${state} gs BT /T3 12 Tf ${String(mode)} Tr /CS1 cs 1 scn /CS2 CS 1 SCN (a) Tj ET`, { resources, objects });
    expect([lines('NoFill', 0), lines('NoFill', 1), lines('NoStroke', 0), lines('NoStroke', 1)]).toStrictEqual([noFill, noFillStroked, noStroke, noStroke]);
  });

  it('counts a shading a d1 glyph paints in its own colour space', () => {
    const objects: Array<TestObject> = [
      { number: 110, body: type3Font(`${SPACES}/Shading<</Sh 152 0 R>>`) },
      { number: 111, body: streamBody('', '1000 0 0 0 750 750 d1 /Sh sh') },
      { number: 152, body: `<</ShadingType 2/ColorSpace ${separation('Shade')}/Coords[0 0 1 0]/Function ${TINT}>>` },
    ];
    expect(colorants('BT /T3 12 Tf /CS1 cs 1 scn (a) Tj ET', { resources: '/Font<</T3 110 0 R>>', objects })).toStrictEqual([
      'Gold spot p=text,type3-glyph s= d=',
      'Shade spot p=shading,type3-glyph s= d=',
      SILVER_UNUSED,
    ]);
  });

  it('counts a d0 glyph that sets its own alpha as painted under text at alpha 0', () => {
    const objects: Array<TestObject> = [
      { number: 110, body: type3Font(`${SPACES}/ExtGState<</Opaque<</ca 1/CA 1>>>>`) },
      { number: 111, body: streamBody('', '1000 0 d0 /Opaque gs 0 0 750 750 re f') },
    ];
    const resources = '/Font<</T3 110 0 R>>/ExtGState<</Clear<</ca 0/CA 0>>>>';
    expect(colorants('/Clear gs BT /T3 12 Tf /CS1 cs 1 scn (a) Tj ET', { resources, objects })).toStrictEqual([
      'Gold spot p=fill,type3-glyph s= d=',
      SILVER_UNUSED,
    ]);
  });

  it('reports printable annotation appearances as painted and others as declared', () => {
    const annotations =
      '/Annots[<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/F 4/AP<</N 140 0 R>>>> <</Type/Annot/Subtype/Square/Rect[0 0 10 10]/F 6/AP<</N 141 0 R>>>>]';
    expect(colorants('', { objects: [appearance(140, 'CS1'), appearance(141, 'CS2')], entries: annotations })).toStrictEqual([
      'Gold spot p=fill,annotation s= d=',
      'Silver spot p= s= d=resources,annotation-not-printed',
    ]);
  });

  // ISO 32000-1:2008, 8.6.5.6: a device colour operator paints in the Default space of its family when the current resources define one.
  it.each([
    ['g with DefaultGray', '0.5 g 0 0 10 10 re f', `/DefaultGray ${separation('G')}`, ['G spot p=fill s= d=', 'Gold spot p= s= d=resources', SILVER_UNUSED]],
    [
      'rg with DefaultRGB',
      '1 0 0 rg 0 0 10 10 re f',
      `/DefaultRGB[/DeviceN[/R/Gx/B]/DeviceRGB ${TINT}]`,
      ['B spot p=fill s= d=', 'Gold spot p= s= d=resources', 'Gx spot p=fill s= d=', 'R spot p=fill s= d=', SILVER_UNUSED],
    ],
    [
      'rg with only DefaultGray',
      '1 0 0 rg 0 0 10 10 re f',
      `/DefaultGray ${separation('G')}`,
      ['G spot p= s= d=resources', 'Gold spot p= s= d=resources', SILVER_UNUSED],
    ],
    // 8.6.5.6 also replaces "The base colour space of an Indexed colour space", but not a Separation's alternate, which a paint does not select.
    [
      'an Indexed space with a DeviceGray base',
      '/CSi cs 1 sc 0 0 10 10 re f',
      `/DefaultGray ${separation('G')}/CSi[/Indexed/DeviceGray 1<00FF>]`,
      ['G spot p=fill s= d=', 'Gold spot p= s= d=resources', SILVER_UNUSED],
    ],
    [
      'an Indexed space with a DeviceRGB base under only DefaultGray',
      '/CSi cs 1 sc 0 0 10 10 re f',
      `/DefaultGray ${separation('G')}/CSi[/Indexed/DeviceRGB 1<000000FFFFFF>]`,
      ['G spot p= s= d=resources', 'Gold spot p= s= d=resources', SILVER_UNUSED],
    ],
    // The stroke space is DeviceRGB, so that only the fill space can reach DefaultGray.
    [
      'a clipping path built in a Pattern space over DeviceGray',
      '0 0 0 RG /CSp cs 0 0 10 10 re W n',
      `/DefaultGray ${separation('G')}/CSp[/Pattern/DeviceGray]`,
      ['G spot p= s=clip-only d=resources', 'Gold spot p= s= d=resources', SILVER_UNUSED],
    ],
    [
      'a Separation whose alternate is DeviceGray',
      '/CSs cs 1 scn 0 0 10 10 re f',
      `/DefaultGray ${separation('G')}/CSs ${separation('S', '/DeviceGray')}`,
      ['G spot p= s= d=resources', 'Gold spot p= s= d=resources', 'S spot p=fill s= d=', SILVER_UNUSED],
    ],
  ])('paints %s in the Default space', (_, content, spaces, expected) => {
    expect(colorants(content, { spaces })).toStrictEqual(expected);
  });
});

// A coloured tiling cell showing text in the spot given.
const textCell = (spot: string): string =>
  streamBody(
    `/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 10 10]/XStep 10/YStep 10/Resources<<${FONT}/ColorSpace<</CSs ${separation(spot)}>>>>`,
    'BT /F1 8 Tf /CSs cs 1 scn (a) Tj ET',
  );

// A form that paints the pattern P, with an ExtGState Opaque setting ca 1, and the Group entry given.
const patternForm = (group: string, content: string): string =>
  streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 10 10]${group}/Resources<</Pattern<</P 120 0 R>>/ExtGState<</Opaque<</ca 1>>>>>>`, content);

describe('text in tiling pattern cells', () => {
  const objects: Array<TestObject> = [
    { number: 120, body: textCell('Red') },
    { number: 121, body: textCell('Blue') },
    { number: 130, body: patternForm('', '/Opaque gs /Pattern cs /P scn 0 0 10 10 re f') },
    { number: 131, body: patternForm('/Group<</S/Transparency>>', '/Pattern cs /P scn 0 0 10 10 re f') },
  ];
  const fixture: Fixture = {
    resources: '/Pattern<</P 120 0 R/Q 121 0 R>>/XObject<</Fm 130 0 R/G 131 0 R>>/ExtGState<</Clear<</ca 0>>/NoStroke<</ca 1/CA 0>>>>',
    objects,
  };

  // ISO 32000-1:2008, 11.6.7: the cell starts at the default alpha constants and is composited at those of the paint.
  it.each([
    ['a form that starts at fill alpha 0 and fills at 1', '/Clear gs /Fm Do', ['Blue spot p= s= d=resources', 'Red spot p=text,pattern s= d=']],
    ['a transparency group drawn at fill alpha 0', '/Clear gs /G Do', ['Blue spot p= s= d=resources', 'Red spot p= s=invisible-text d=resources']],
    [
      'a fill at fill alpha 1 and a stroke at stroke alpha 0',
      '/NoStroke gs /Pattern cs /P scn /Pattern CS /Q SCN 0 0 10 10 re B',
      ['Blue spot p= s=invisible-text d=resources', 'Red spot p=text,pattern s= d='],
    ],
  ])('reports text in the cell of %s as the paint composites it', (_, content, expected) => {
    expect(colorants(content, fixture).filter(line => line.startsWith('Red') || line.startsWith('Blue'))).toStrictEqual(expected);
  });
});

describe('colorants in patterns', () => {
  const SHADINGS: Array<TestObject> = [
    { number: 160, body: `<</PatternType 2/Shading<</ShadingType 2/ColorSpace ${separation('Red')}/Coords[0 0 1 0]/Function ${TINT}>>>>` },
    { number: 161, body: `<</PatternType 2/Shading<</ShadingType 2/ColorSpace ${separation('Green')}/Coords[0 0 1 0]/Function ${TINT}>>>>` },
    { number: 162, body: streamBody('/PatternType 1/PaintType 2/TilingType 1/BBox[0 0 1 1]/XStep 1/YStep 1/Resources<<>>', '0 0 1 1 re f') },
  ];
  const resources = '/Pattern<</R 160 0 R/G 161 0 R/U 162 0 R>>/ExtGState<</Clear<</ca 0>>>>';

  it('tells the fill pattern from the stroke pattern of one operation', () => {
    expect(colorants('/Pattern cs /R scn /Pattern CS /G SCN 0 0 10 10 re B', { resources, objects: SHADINGS }).slice(1, 3)).toStrictEqual([
      'Green spot p=stroke,pattern s= d=',
      'Red spot p=fill,pattern s= d=',
    ]);
  });

  // ISO 32000-1:2008, 7.3.10: an indirect object may be used wherever an object of its type may. Pattern C is coloured, so that the base Blue is only selected, and U is not.
  it.each(['/Pattern', '190 0 R'])('reports a coloured pattern in a Pattern space whose family is written %s by the paints of its cell', family => {
    const objects = [
      ...SHADINGS,
      { number: 190, body: '/Pattern' },
      { number: 163, body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 1 1]/XStep 1/YStep 1/Resources<<>>', '0 0 1 1 re f') },
    ];
    const fixture = { resources: '/Pattern<</C 163 0 R/U 162 0 R>>', spaces: `/PU[${family} ${separation('Blue')}]`, objects };
    expect([colorants('/PU cs /C scn 0 0 10 10 re f', fixture)[0], colorants('/PU cs 1 /U scn 0 0 10 10 re f', fixture)[0]]).toStrictEqual([
      'Blue spot p= s=colour-space-only d=resources',
      'Blue spot p=fill,pattern s= d=',
    ]);
  });

  it('reports the base of an uncoloured pattern that only clips as clip-only', () => {
    expect(colorants('/PU cs 1 /U scn 0 0 10 10 re W n', { resources, spaces: `/PU[/Pattern ${separation('Blue')}]`, objects: SHADINGS })[0]).toBe(
      'Blue spot p= s=clip-only d=resources',
    );
  });

  it('reports text at alpha 0 as invisible, in a pattern colour and in the procedures of Type 3 glyphs', () => {
    const glyphs: Array<TestObject> = [
      { number: 110, body: type3Font(SPACES) },
      { number: 111, body: streamBody('', '1000 0 d0 /CS2 cs 1 scn 0 0 750 750 re f') },
    ];
    const inGlyphs = colorants('/Clear gs BT /T3 12 Tf /CS1 cs 1 scn (a) Tj ET', {
      resources: `${resources}/Font<</T3 110 0 R>>`,
      objects: [...SHADINGS, ...glyphs],
    });
    const inPattern = colorants('/Clear gs BT /F1 12 Tf /Pattern cs /R scn (a) Tj ET', { resources, objects: SHADINGS });
    // Table 113: the d0 glyph's procedure sets its own colour, so the text's colour Gold paints nothing.
    expect([inGlyphs, inPattern.find(line => line.startsWith('Red'))]).toStrictEqual([
      [
        'Gold spot p= s=colour-space-only d=resources',
        'Green spot p= s= d=resources',
        'Red spot p= s= d=resources',
        'Silver spot p= s=invisible-text d=resources',
      ],
      'Red spot p= s=invisible-text d=resources',
    ]);
  });
});

describe('selected colorants', () => {
  it('reports a selection without a painting operator, invisible text and a path that only clips', () => {
    const alpha = '/ExtGState<</Clear<</ca 0>>/Negative<</ca -1>>>>';
    expect([
      colorants('/CS1 cs'),
      colorants('BT /F1 12 Tf 3 Tr /CS1 cs 1 scn (a) Tj ET'),
      colorants('/Clear gs BT /F1 12 Tf /CS1 cs 1 scn (a) Tj ET', { resources: alpha }),
      colorants('/Negative gs BT /F1 12 Tf /CS1 cs 1 scn (a) Tj ET', { resources: alpha }),
      colorants('/CS1 cs 0 0 10 10 re W n'),
    ]).toStrictEqual([
      ['Gold spot p= s=colour-space-only d=resources', 'Silver spot p= s= d=resources'],
      ['Gold spot p= s=invisible-text d=resources', 'Silver spot p= s= d=resources'],
      ['Gold spot p= s=invisible-text d=resources', 'Silver spot p= s= d=resources'],
      ['Gold spot p= s=invisible-text d=resources', 'Silver spot p= s= d=resources'],
      ['Gold spot p= s=clip-only d=resources', 'Silver spot p= s= d=resources'],
    ]);
  });

  const group = streamBody(
    `/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Group<</S/Transparency>>/Resources<<${SPACES}${FONT}>>`,
    'BT /F1 12 Tf /CS1 cs 1 scn (a) Tj ET',
  );
  const fixture: Fixture = {
    resources: '/ExtGState<</Clear<</ca 0>>/NoStroke<</CA 0/ca 1>>>>/XObject<</G1 170 0 R>>',
    objects: [{ number: 170, body: group }],
  };

  // ISO 32000-1:2008, 9.3.6, Table 106: modes 0, 2, 4 and 6 fill glyphs and modes 1, 2, 5 and 6 stroke them; 11.6.4.4: a group's results are painted at the fill alpha in force where it is drawn.
  it.each([
    ['a path filled at fill alpha 0', '/Clear gs /CS1 cs 1 scn 0 0 10 10 re f', ['Gold spot p=fill s= d=', SILVER_UNUSED]],
    ['text stroked at stroke alpha 0', '/NoStroke gs BT /F1 12 Tf 1 Tr /CS1 CS 1 SCN (a) Tj ET', ['Gold spot p= s=invisible-text d=resources', SILVER_UNUSED]],
    ['text filled at stroke alpha 0', '/NoStroke gs BT /F1 12 Tf /CS1 cs 1 scn (a) Tj ET', ['Gold spot p=text s= d=', SILVER_UNUSED]],
    [
      'text filled and stroked at stroke alpha 0',
      '/NoStroke gs BT /F1 12 Tf 2 Tr /CS1 cs 1 scn /CS2 CS 1 SCN (a) Tj ET',
      ['Gold spot p=text s= d=', 'Silver spot p= s=invisible-text d=resources'],
    ],
    ['text in a transparency group drawn at fill alpha 0', '/Clear gs /G1 Do', ['Gold spot p= s=invisible-text d=resources', SILVER_UNUSED]],
    ['text in a transparency group drawn at fill alpha 1', '/G1 Do', ['Gold spot p=text s= d=', SILVER_UNUSED]],
    ['text in render mode 7', 'BT /F1 12 Tf 7 Tr /CS1 cs 1 scn (a) Tj ET', ['Gold spot p= s=clip-only d=resources', SILVER_UNUSED]],
    ['an empty string in render mode 3', 'BT /F1 12 Tf 3 Tr /CS1 cs 1 scn () Tj ET', ['Gold spot p= s=colour-space-only d=resources', SILVER_UNUSED]],
  ])('tells painted from selected for %s', (_, content, expected) => {
    expect(colorants(content, fixture)).toStrictEqual(expected);
  });
});

describe('declared colorants', () => {
  it('reports colorants painted only inside a soft mask', () => {
    const objects: Array<TestObject> = [
      {
        number: 150,
        body: streamBody(
          `/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Group<</S/Transparency/CS/DeviceGray>>/Resources<<${SPACES}>>`,
          '/CS2 cs 1 scn 0 0 10 10 re f',
        ),
      },
    ];
    expect(
      colorants('/Mask gs /CS1 cs 1 scn 0 0 10 10 re f', { resources: '/ExtGState<</Mask<</SMask<</S/Luminosity/G 150 0 R>>>>>>', objects }),
    ).toStrictEqual(['Gold spot p=fill s= d=', 'Silver spot p= s= d=resources,soft-mask']);
  });

  it('reports colorants an NChannel space lists without using them, and those a SeparationInfo names', () => {
    const nchannel = `[/DeviceN[/Gold]/DeviceCMYK ${TINT}<</Subtype/NChannel/Colorants<</Gold ${separation('Gold')}/Extra ${separation('Extra')}>>>>]`;
    // The device colorant and the colour space name different colorants, so that each entry is seen to be read.
    const info = `/SeparationInfo<</Pages[3 0 R]/DeviceColorant(Device)/ColorSpace ${separation('Space')}>>`;
    expect(colorants('/N1 cs 1 scn 0 0 10 10 re f', { spaces: `/N1 ${nchannel}`, entries: info })).toStrictEqual([
      'Device spot p= s= d=separation-info',
      'Extra spot p= s= d=nchannel-colorants',
      'Gold spot p=fill s= d=',
      'Silver spot p= s= d=resources',
      'Space spot p= s= d=separation-info',
    ]);
  });

  it('reports colorants the Colorants dictionary of a DeviceN space without the NChannel Subtype lists without using them', () => {
    const deviceN = `[/DeviceN[/Gold]/DeviceCMYK ${TINT}<</Colorants<</Gold ${separation('Gold', '/DeviceGray')}/Extra ${separation('Extra')}>>>>]`;
    const [page] = pagesOf([{ content: '/D cs 1 scn 0 0 10 10 re f', resources: `/ColorSpace<</D ${deviceN}>>` }]);
    expect(page?.colorants.map(use => [describeUse(use), use.alternates.map(alternate => alternate.family)])).toStrictEqual([
      ['Extra spot p= s= d=nchannel-colorants', ['DeviceCMYK']],
      ['Gold spot p=fill s= d=', ['DeviceGray']],
    ]);
  });

  it('keeps every declared reason of a painted colorant', () => {
    const d1: Array<TestObject> = [
      { number: 110, body: type3Font(SPACES) },
      { number: 111, body: streamBody('', '1000 0 0 0 750 750 d1 /CS1 cs 0 0 750 750 re f') },
    ];
    expect(colorants('BT /T3 12 Tf /CS1 cs 1 scn (a) Tj ET', { resources: '/Font<</T3 110 0 R>>', objects: d1 })).toStrictEqual([
      'Gold spot p=text,type3-glyph s= d=d1-glyph',
      'Silver spot p= s= d=resources',
    ]);
  });

  // ISO 32000-1:2008, 8.7.4.1: a shading pattern paints in its shading's colour space.
  it('declares the space of a shading pattern chosen in a d1 glyph', () => {
    const glyph: Array<TestObject> = [
      { number: 110, body: type3Font(`${SPACES}/Pattern<</P 151 0 R>>`) },
      { number: 111, body: streamBody('', '1000 0 0 0 750 750 d1 /Pattern cs /P scn 0 0 750 750 re f') },
      { number: 151, body: `<</PatternType 2/Shading<</ShadingType 2/ColorSpace ${separation('Shade')}/Coords[0 0 1 0]/Function ${TINT}>>>>` },
    ];
    expect(colorants('BT /T3 12 Tf /CS1 cs 1 scn (a) Tj ET', { resources: '/Font<</T3 110 0 R>>', objects: glyph })).toStrictEqual([
      'Gold spot p=text,type3-glyph s= d=',
      'Shade spot p= s= d=resources,d1-glyph',
      SILVER_UNUSED,
    ]);
  });

  // ISO 32000-1:2008, 8.6.6.4 reserves All and None, and the process names are those of 8.6.6.5.
  it.each([
    ['Cyan', 'process'],
    ['Black', 'process'],
    ['All', 'all'],
    ['None', 'none'],
    ['Spot', 'spot'],
  ])('gives the SeparationInfo device colorant %s the kind %s', (name, kind) => {
    const lines = colorants('', { entries: `/SeparationInfo<</Pages[3 0 R]/DeviceColorant/${name}>>` });
    expect(lines.filter(line => line.startsWith(`${name} `))).toStrictEqual([`${name} ${kind} p= s= d=separation-info`]);
  });
});

// An NChannel space whose Process dictionary names its first component R, beside a spot Gold.
const NCHANNEL = `[/DeviceN[/R/Gold]/DeviceRGB ${TINT}<</Subtype/NChannel/Process<</ColorSpace/DeviceRGB/Components[/R/G/B]>>/Colorants<</Gold ${separation('Gold')}>>>>]`;

// What the first page lists for the name R, as `name kind p=painted s=selected d=declared` and the families of its alternates.
const usesOfR = (content: string, spaces: string, entries = ''): Array<[string, Array<string>]> | undefined =>
  pagesOf([{ content, resources: `/ColorSpace<<${spaces}>>`, entries }])[0]
    ?.colorants.filter(use => latin1Text(use.name) === 'R')
    .map(use => [describeUse(use), use.alternates.map(alternate => alternate.family)]);

describe('colorant names and kinds', () => {
  it('reports All, None and process separations with their kinds, and keeps escaped names as bytes', () => {
    const resources = `/ColorSpace<</A ${separation('All')}/N ${separation('None')}/C ${separation('Cyan')}/J ${separation('#E7#89#B9')}>>`;
    const [page] = pagesOf([{ content: '/A cs 1 scn 0 0 1 1 re f /N cs 1 scn 0 0 1 1 re f /C cs 1 scn 0 0 1 1 re f /J cs 1 scn 0 0 1 1 re f', resources }]);
    expect(page?.colorants.map(use => [[...use.name], use.kind])).toStrictEqual([
      [[...new TextEncoder().encode('All')], 'all'],
      [[...new TextEncoder().encode('Cyan')], 'process'],
      [[...new TextEncoder().encode('None')], 'none'],
      [[0xe7, 0x89, 0xb9], 'spot'],
    ]);
  });

  it('returns names a caller can change without changing the document', () => {
    const deviceN = `[/DeviceN[/Comp]/DeviceCMYK ${TINT}<</Subtype/NChannel/Colorants<</Comp ${separation('Comp')}/Extra ${separation('Extra')}>>>>]`;
    const info = `/SeparationInfo<</Pages[3 0 R]/DeviceColorant(Device)/ColorSpace ${separation('Space')}>>`;
    const document = loadDocument(
      textPdfBytes({
        pages: [
          {
            content: '/CS1 cs 1 scn 0 0 1 1 re f /D cs 1 scn 0 0 1 1 re f',
            resources: `/ColorSpace<</CS1 ${separation('Gold')}/CS2 ${separation('Silver')}/D ${deviceN}>>`,
            entries: info,
          },
        ],
      }),
    );
    for (const use of listColorants(document)[0]?.colorants ?? []) {
      use.name.fill(0x58);
    }
    expect(listColorants(document)[0]?.colorants.map(use => latin1Text(use.name))).toStrictEqual(['Comp', 'Device', 'Extra', 'Gold', 'Silver', 'Space']);
  });

  it('lists each distinct definition of a colorant', () => {
    const resources = `/ColorSpace<</A ${separation('Gold')}/B ${separation('Gold', '/DeviceRGB')}/C ${separation('Gold')}>>`;
    const [page] = pagesOf([{ content: '/A cs /B cs /C cs', resources }]);
    expect(page?.colorants.map(use => use.alternates.map(alternate => alternate.family))).toStrictEqual([['DeviceCMYK', 'DeviceRGB']]);
  });

  it('sorts names by their bytes, a name before the longer names it begins', () => {
    const resources = `/ColorSpace<</A ${separation('GoldX')}/B ${separation('#E7')}/C ${separation('Gold')}>>`;
    const [page] = pagesOf([{ content: '/A cs /B cs /C cs', resources }]);
    expect(page?.colorants.map(use => [...use.name])).toStrictEqual([[...latin1Bytes('Gold')], [...latin1Bytes('GoldX')], [0xe7]]);
  });

  it.each([
    ['the Separation selected first', '/S cs /N cs', `/S ${separation('R')}/N ${NCHANNEL}`, 'R spot p= s=colour-space-only d=resources'],
    ['the NChannel space selected first', '/N cs /S cs', `/S ${separation('R')}/N ${NCHANNEL}`, 'R spot p= s=colour-space-only d=resources'],
    ['neither selected, the Separation named first in the resources', '', `/S ${separation('R')}/N ${NCHANNEL}`, 'R spot p= s= d=resources'],
    ['neither selected, the NChannel space named first in the resources', '', `/N ${NCHANNEL}/S ${separation('R')}`, 'R spot p= s= d=resources'],
    [
      'the NChannel space painted and the Separation only in the resources',
      '/N cs 1 1 scn 0 0 1 1 re f',
      `/N ${NCHANNEL}/S ${separation('R')}`,
      'R spot p=fill s= d=',
    ],
  ])('gives a name used as a spot and as a process component the kind spot, keeping its uses as a component: %s', (_, content, spaces, expected) => {
    expect(usesOfR(content, spaces)).toStrictEqual([[expected, ['DeviceCMYK']]]);
  });

  it.each([
    ['the NChannel space painted', '/N cs 1 1 scn 0 0 1 1 re f', `/N ${NCHANNEL}`, '', ['R process p=fill s= d=separation-info', []]],
    ['the NChannel space only in the resources', '', `/N ${NCHANNEL}`, '', ['R process p= s= d=resources,separation-info', []]],
    ['the NChannel space the ColorSpace of SeparationInfo', '', '', `/ColorSpace ${NCHANNEL}`, ['R process p= s= d=separation-info', []]],
    [
      'the NChannel space painted beside a Separation space for R',
      '/N cs 1 1 scn 0 0 1 1 re f',
      `/N ${NCHANNEL}/S ${separation('R')}`,
      '',
      ['R spot p=fill s= d=separation-info', ['DeviceCMYK']],
    ],
    ['no colour space naming R', '', '', '', ['R spot p= s= d=separation-info', []]],
  ])(
    'takes the kind of a SeparationInfo device colorant from the colour spaces that name it, and from its name where none does: %s',
    (_, content, spaces, info, expected) => {
      expect(usesOfR(content, spaces, `/SeparationInfo<</Pages[3 0 R]/DeviceColorant/R${info}>>`)).toStrictEqual([expected]);
    },
  );

  it('gives a process component the kind process when no space uses its name as a spot', () => {
    expect(usesOfR('/N cs 1 1 scn 0 0 1 1 re f', `/N ${NCHANNEL}`)).toStrictEqual([['R process p=fill s= d=', []]]);
  });

  // The second space's Colorants entry for R refers to the null object or to no object, so it does not exist (ISO 32000-1:2008, 7.3.7 and 7.3.10) and gives R no spot use.
  it.each([
    ['the null object', '101 0 R'],
    ['no object', '999 0 R'],
  ])('keeps a painted process component process beside a Colorants entry for its name that refers to %s', (_, value) => {
    const spaces = `/N ${NCHANNEL}/B[/DeviceN[/Gold]/DeviceCMYK ${TINT}<</Colorants<</R ${value}>>>>]`;
    const [page] = pagesOf([{ content: '/N cs 1 1 scn 0 0 1 1 re f', resources: `/ColorSpace<<${spaces}>>` }], [{ number: 101, body: 'null' }]);
    expect(page?.colorants.map(use => describeUse(use))).toStrictEqual(['Gold spot p=fill s= d=', 'R process p=fill s= d=']);
  });

  // A painted space with the process component G, and a space only in the resources whose Colorants dictionary also defines G, which its Process dictionary lists.
  const PAINTED_G = `/A[/DeviceN[/G]/DeviceRGB ${TINT}<</Subtype/NChannel/Process<</ColorSpace/DeviceRGB/Components[/R/G/B]>>/Colorants<<>>>>]`;
  const DEFINES_G = `/B[/DeviceN[/R]/DeviceRGB ${TINT}<</Subtype/NChannel/Process<</ColorSpace/DeviceRGB/Components[/R/G/B]>>/Colorants<</G ${separation('G')}>>>>]`;

  it.each([
    ['the painted space named first', `${PAINTED_G}${DEFINES_G}`],
    ['the painted space named last', `${DEFINES_G}${PAINTED_G}`],
  ])('ignores the Colorants entry of a colorant the Process dictionary of its NChannel space lists: %s', (_, spaces) => {
    const [page] = pagesOf([{ content: '/A cs 1 scn 0 0 1 1 re f', resources: `/ColorSpace<<${spaces}>>` }]);
    expect(page?.colorants.filter(use => latin1Text(use.name) === 'G').map(use => describeUse(use))).toStrictEqual(['G process p=fill s= d=']);
  });
});

// The names prefix0 to prefix(length - 1).
const names = (prefix: string, length: number): Array<string> => Array.from({ length }, (_, index) => `${prefix}${String(index)}`);

describe('Colorants dictionaries several DeviceN spaces share', () => {
  // Gold is a component of A and Silver of B, and each is an extra colorant of the other space.
  const objects: ReadonlyArray<TestObject> = [
    { number: 300, body: `<</Colorants<</Gold ${separation('Gold')}/Silver ${separation('Silver', '/DeviceGray')}>>>>` },
  ];
  const spaces = `/ColorSpace<</A[/DeviceN[/Gold]/DeviceCMYK ${TINT} 300 0 R]/B[/DeviceN[/Silver]/DeviceCMYK ${TINT} 300 0 R]>>`;

  it.each([
    ['A painted', '/A cs 1 scn 0 0 1 1 re f', ['Gold spot p=fill s= d=nchannel-colorants', 'Silver spot p= s= d=resources,nchannel-colorants']],
    ['B painted', '/B cs 1 scn 0 0 1 1 re f', ['Gold spot p= s= d=resources,nchannel-colorants', 'Silver spot p=fill s= d=nchannel-colorants']],
  ])('declares an entry that is a component of one space as an extra colorant of another: %s', (_, content, expected) => {
    const [page] = pagesOf([{ content, resources: spaces }], objects);
    expect(page?.colorants.map(use => [describeUse(use), use.alternates.map(alternate => alternate.family)])).toStrictEqual([
      [expected[0], ['DeviceCMYK']],
      [expected[1], ['DeviceGray']],
    ]);
  });

  // The declarations of the extra entries are counted as the times `nchannel-colorants` is added to a colorant's reasons.
  it.each([
    ['no Subtype', ''],
    ['the Subtype NChannel', '/Subtype/NChannel'],
  ])('declares the extra Colorants entries of a space with %s as often for eight fills in it as for one', (_, subtype) => {
    const extras = Array.from({ length: 10 }, (__, index) => `/X${String(index)} ${separation(`X${String(index)}`)}`).join('');
    const space = `[/DeviceN[/Gold]/DeviceCMYK ${TINT}<<${subtype}/Colorants<<${extras}>>>>]`;
    const declarations = (fills: number): number => {
      const add = vi.spyOn(Set.prototype, 'add');
      try {
        const [page] = pagesOf([{ content: `/D cs 1 scn ${'0 0 1 1 re f '.repeat(fills)}`, resources: `/ColorSpace<</D ${space}>>` }]);
        expect(page?.colorants).toHaveLength(11);
        return add.mock.calls.filter(call => call[0] === 'nchannel-colorants').length;
      } finally {
        add.mockRestore();
      }
    };
    // Each of the ten extra entries is declared at least once, so the counter sees the declarations.
    const once = declarations(1);
    expect([once >= 10, declarations(8)]).toStrictEqual([true, once]);
  });

  // 257 spaces share one Colorants dictionary of 256 entries, so reading the entries again for each space would read 65,792 of them.
  it.each([
    ['extra colorants', '', 'extras'],
    ['extra colorants', '/Subtype/NChannel', 'extras'],
    ['components', '', 'components'],
    ['components', '/Subtype/NChannel', 'components'],
  ] as const)('reads a Colorants dictionary 257 spaces share once, whose entries are %s of each space: attributes <<%s>>', (_, subtype, shape) => {
    const entries = names('C', 256);
    const components = (index: number): Array<string> => (shape === 'extras' ? [`X${String(index)}`] : entries);
    const spaces = Array.from(
      { length: 257 },
      (__, index) =>
        `/D${String(index)}[/DeviceN[${components(index)
          .map(name => `/${name}`)
          .join('')}]/DeviceCMYK ${TINT} 300 0 R]`,
    );
    const objects: ReadonlyArray<TestObject> = [
      { number: 300, body: `<<${subtype}/Colorants 301 0 R>>` },
      { number: 301, body: `<<${entries.map(name => `/${name} ${separation(name)}`).join('')}>>` },
    ];
    const [page] = pagesOf([{ content: '', resources: `/ColorSpace<<${spaces.join('')}>>` }], objects);
    // Each expected colorant as its name, its declared reasons and the families of its alternates; the page lists them in byte order, which is code unit order for these names.
    const expected: Array<[string, string, Array<string>]> =
      shape === 'extras'
        ? [
            ...entries.map((name): [string, string, Array<string>] => [name, 'nchannel-colorants', ['DeviceCMYK']]),
            ...names('X', 257).map((name): [string, string, Array<string>] => [name, 'resources', []]),
          ]
        : entries.map(name => [name, 'resources', ['DeviceCMYK']]);
    expect(page?.colorants.map(use => [describeUse(use), use.alternates.map(alternate => alternate.family)])).toStrictEqual(
      expected.toSorted(([left], [right]) => (left < right ? -1 : 1)).map(([name, reason, families]) => [`${name} spot p= s= d=${reason}`, families]),
    );
  });

  it('reads a ColorSpace category that forms share as often for forty forms as for two', () => {
    expect([sharedSpaceReads(2), sharedSpaceReads(40)]).toStrictEqual([1, 1]);
  });

  // The shared dictionary is object 301, whose entry Marker is an extra colorant of every space; its 64 other entries are null, or name process components of each space's NChannel Process dictionary.
  it.each([
    ['null', '', (name: string) => `/${name} null`],
    [
      'process components',
      `/Subtype/NChannel/Process<</ColorSpace/DeviceRGB/Components[${names('P', 64)
        .map(name => `/${name}`)
        .join('')}]>>`,
      (name: string) => `/${name} ${separation(name)}`,
    ],
  ])('walks a Colorants dictionary several spaces share as often for eight spaces as for two, when its other entries are %s', (_, attributes, entry) => {
    const walks = (count: number): number => {
      const spaces = Array.from({ length: count }, (__, index) => `/D${String(index)}[/DeviceN[/X${String(index)}]/DeviceCMYK ${TINT} 300 0 R]`).join('');
      const objects: ReadonlyArray<TestObject> = [
        { number: 300, body: `<<${attributes}/Colorants 301 0 R>>` },
        {
          number: 301,
          body: `<</Marker ${separation('Marker')}${names(attributes === '' ? 'C' : 'P', 64)
            .map(entry)
            .join('')}>>`,
        },
      ];
      const document = loadDocument(textPdfBytes({ pages: [{ content: '', resources: `/ColorSpace<<${spaces}>>` }], objects }));
      // The parsed-object cache gives the listing this same dictionary.
      const shared = inOperation(() => internalsOf(document)?.objects.deref(pdfReference(301, 0)));
      const walk = vi.spyOn(PdfDictionaryEntries.prototype, 'entries');
      try {
        expect(listColorants(document)[0]?.colorants).toHaveLength(count + 1);
        return walk.mock.contexts.filter(dictionary => shared?.kind === 'dictionary' && dictionary === shared.entries).length;
      } finally {
        walk.mockRestore();
      }
    };
    // The dictionary is walked at least once, so the counter sees the walks.
    const two = walks(2);
    expect([two >= 1, walks(8)]).toStrictEqual([true, two]);
  });
});

// How often listing the colorants of a page naming `count` forms, which share one ColorSpace category, reads the space it holds.
const sharedSpaceReads = (count: number): number => {
  const form = '/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Resources<</ColorSpace 300 0 R>>';
  const forms = Array.from({ length: count }, (_, index) => ({ number: 400 + index, body: streamBody(form, '') }));
  const named = forms.map(({ number }) => `/X${String(number)} ${String(number)} 0 R`).join('');
  const objects = [...forms, { number: 300, body: '<</D 301 0 R>>' }, { number: 301, body: separation('Marker') }];
  const document = loadDocument(textPdfBytes({ pages: [{ content: '', resources: `/XObject<<${named}>>` }], objects }));
  const parts = internalsOf(document);
  if (parts === undefined) {
    throw new Error('document internals are unavailable');
  }
  using deref = vi.spyOn(parts.objects, 'deref');
  expect(listColorants(document)[0]?.colorants.map(describeUse)).toStrictEqual(['Marker spot p= s= d=resources']);
  return deref.mock.calls.filter(([value]) => value?.kind === 'reference' && value.objectNumber === 301).length;
};

// Whether listing the colorants failed with ResourceLimitError, and how often the object the Colorants entries refer to was resolved.
interface EntryResolutions {
  readonly limited: boolean;
  readonly resolutions: number;
}

// The DeviceN space is object 100, which each `cs` operation that selects it reads again because a parsed-object cache of 1 byte keeps nothing. Either its Colorants dictionary has 1,024 entries, or it has one entry for its one component, which is named once or 1,024 times; each entry refers to the null object 200, which is resolved once for each time an entry is read and, being small, costs little to parse again.
const entryResolutions = (selections: number, shape: 'entries' | 'component' | 'components'): EntryResolutions => {
  const count = Array.from({ length: 1024 }, (_, index) => index);
  const names = shape === 'components' ? count.map(() => '/C0').join('') : '/C0';
  const entries = shape === 'entries' ? count.map(index => `/C${String(index)} 200 0 R`).join('') : '/C0 200 0 R';
  const objects: Array<TestObject> = [
    { number: 100, body: `[/DeviceN[${names}]/DeviceCMYK ${TINT}<</Colorants<<${entries}>>>>]` },
    { number: 200, body: 'null' },
  ];
  const content = '/D cs 1 scn 0 0 1 1 re f '.repeat(selections);
  const document = loadDocument(textPdfBytes({ pages: [{ content, resources: '/ColorSpace<</D 100 0 R>>' }], objects }), { parsedObjectCacheBytes: 1 });
  const parts = internalsOf(document);
  if (parts === undefined) {
    throw new Error('document internals are unavailable');
  }
  const resolve = vi.spyOn(parts.objects, 'resolve');
  const resolutions = (): number => resolve.mock.calls.filter(([objectNumber]) => objectNumber === 200).length;
  try {
    expect(listColorants(document)[0]?.colorants).toHaveLength(1);
    return { limited: false, resolutions: resolutions() };
  } catch (error: unknown) {
    if (!(error instanceof ResourceLimitError)) {
      throw error;
    }
    expect(error).toMatchObject({ reason: 'colorants-entries' });
    return { limited: true, resolutions: resolutions() };
  }
};

describe('the Colorants entries a page reads', () => {
  it('reads at most 65,536 Colorants entries for a page, and fails past that with ResourceLimitError', () => {
    const few = entryResolutions(16, 'entries');
    const many = entryResolutions(128, 'entries');
    expect([few.limited, few.resolutions > 16_384, many.limited, many.resolutions <= 65_536]).toStrictEqual([false, true, true, true]);
  });

  it('reads the Colorants entry of a component named 1,024 times as often as that of a component named once', () => {
    const once = entryResolutions(128, 'component');
    // The entry is read at least once for each of the 128 selections, so the counter sees the reads.
    expect([once.limited, once.resolutions >= 128, entryResolutions(128, 'components')]).toStrictEqual([false, true, once]);
  });
});

// The numbers from 0 to `count` - 1.
const upTo = (count: number): ReadonlyArray<number> => [...Array.from({ length: count }).keys()];

// 40 references to the object after `number`.
const fortyToNext = (number: number): string => `${String(number + 1)} 0 R `.repeat(40);

// A page of as many Separation spaces as asked, S0, S1 and so on, whose tint transforms are written as `tint` gives them.
const spotPage = (count: number, tint: (index: number) => string): TestPage => ({
  resources: `/ColorSpace<<${upTo(count)
    .map(index => `/S${String(index)}[/Separation/S${String(index)}/DeviceCMYK ${tint(index)}]`)
    .join('')}>>`,
});

// A ColorSpace dictionary of 50 colour spaces written alike.
const fiftySpaces = (space: string): string =>
  `<<${upTo(50)
    .map(index => `/S${String(index)}${space}`)
    .join('')}>>`;

// How many colorants each page lists, or that the call was refused at `maxProcessedBytes`.
const countsWithin = (maxProcessedBytes: number, pages: ReadonlyArray<TestPage>, objects: ReadonlyArray<TestObject>): Array<number> | 'refused' => {
  try {
    return pagesOf(pages, objects, { maxProcessedBytes }).map(page => page.colorants.length);
  } catch (error: unknown) {
    if (error instanceof ResourceLimitError && error.reason === 'max-processed-bytes') {
      return 'refused';
    }
    throw error;
  }
};

// CWE-770: comparing definitions reads what a tint transform refers to, which any number of spaces and references can share.
describe('the work of reading shared colour spaces', () => {
  it('reads an object once in a call, however many spaces, references and pages share it', () => {
    // A stitching function whose Functions refer 40 times to an array that refers 40 times to the next, five deep: 40^5 paths through 6 objects.
    const fanned: ReadonlyArray<TestObject> = [
      { number: 200, body: `<</FunctionType 3/Functions[${fortyToNext(200)}]>>` },
      ...[201, 202, 203, 204].map(number => ({ number, body: `[${fortyToNext(number)}]` })),
      { number: 205, body: '[1 2 3]' },
    ];
    // 100,000 bytes of samples that 100 spaces of each of 3 pages share.
    const sampled: ReadonlyArray<TestObject> = [{ number: 200, body: streamBody('/FunctionType 0/Domain[0 1]', 'a'.repeat(100_000)) }];
    const [one, hundred] = [1, 100].map(count => upTo(3).map(() => spotPage(count, () => '200 0 R')));
    expect(countsWithin(100_000, one ?? [], fanned)).toStrictEqual([1, 1, 1]);
    expect(countsWithin(1_000_000, hundred ?? [], sampled)).toStrictEqual([100, 100, 100]);
  });

  it('charges the bytes of a string for each value that refers to it', () => {
    // Each space's tint transform is a dictionary of its own that refers to one string of 100,000 bytes.
    const string: ReadonlyArray<TestObject> = [{ number: 200, body: `(${'a'.repeat(100_000)})` }];
    const pages = [spotPage(30, index => `<</N ${String(index)}/C0 200 0 R>>`)];
    expect([countsWithin(4_000_000, pages, string), countsWithin(3_000_000, pages, string)]).toStrictEqual([[30], 'refused']);
  });

  // 30 pages or spaces share 1,000 names or entries, each read at 128 bytes: 3,840,000 bytes.
  it.each([
    ['a ColorSpace dictionary, for each page that lists it', '200 0 R', 1000],
    ['the names of a DeviceN space', `<</N[/DeviceN 201 0 R/DeviceCMYK ${TINT}]>>`, 1000],
    ['the process components of an NChannel space', `<</N[/DeviceN[/Gold]/DeviceCMYK ${TINT}<</Subtype/NChannel/Process<</Components 201 0 R>>>>]>>`, 1],
    ['a Colorants dictionary', `<</N[/DeviceN[/Gold]/DeviceCMYK ${TINT}<</Colorants 200 0 R>>]>>`, 1001],
  ])('charges %s', (_, spaces, listed) => {
    const names = upTo(1000).map(index => `/C${String(index)}`);
    const objects = [
      { number: 200, body: `<<${names.map(name => `${name}[/Separation${name}/DeviceCMYK ${TINT}]`).join('')}>>` },
      { number: 201, body: `[${names.join('')}]` },
    ];
    const pages = upTo(30).map(() => ({ resources: `/ColorSpace ${spaces}` }));
    expect([countsWithin(100_000_000, pages, objects), countsWithin(3_800_000, pages, objects)]).toStrictEqual([pages.map(() => listed), 'refused']);
  });

  // One name of 40,000 bytes that 50 items, spaces or pages share: 2,000,000 bytes, where everything else a case charges is under 500,000.
  it.each([
    ['the names of a DeviceN space', { spaces: `<</N[/DeviceN 201 0 R/DeviceCMYK ${TINT}]>>`, pages: 1, listed: 1 }],
    [
      'the process components of an NChannel space',
      { spaces: `<</N[/DeviceN[/Gold]/DeviceCMYK ${TINT}<</Subtype/NChannel/Process<</Components 201 0 R>>>>]>>`, pages: 1, listed: 1 },
    ],
    ['the colorants of Separation spaces', { spaces: fiftySpaces(`[/Separation 200 0 R/DeviceCMYK ${TINT}]`), pages: 1, listed: 1 }],
    ['the family names of their alternate spaces', { spaces: fiftySpaces(`[/Separation/Gold 202 0 R ${TINT}]`), pages: 1, listed: 1 }],
    [
      'the keys of a Colorants dictionary each page reads',
      { spaces: `<</N[/DeviceN[/Gold]/DeviceCMYK ${TINT}<</Colorants 203 0 R>>]>>`, pages: 50, listed: 2 },
    ],
    ['the SeparationInfo of each page', { spaces: '<<>>', pages: 50, listed: 1 }],
  ])('charges the bytes of a shared name for %s', (_, { spaces, pages: count, listed }) => {
    const name = `/${'n'.repeat(40_000)}`;
    const objects = [
      { number: 200, body: name },
      { number: 201, body: `[${'200 0 R '.repeat(50)}]` },
      { number: 202, body: '[200 0 R]' },
      { number: 203, body: `<<${name}[/Separation/Foil/DeviceCMYK ${TINT}]>>` },
    ];
    const entries = spaces === '<<>>' ? '/SeparationInfo<</DeviceColorant 200 0 R>>' : '';
    const pages = upTo(count).map(() => ({ resources: `/ColorSpace ${spaces}`, entries }));
    expect([countsWithin(100_000_000, pages, objects), countsWithin(2_000_000, pages, objects)]).toStrictEqual([pages.map(() => listed), 'refused']);
  });
});

// What listing the colorants of a page with this content charges, padded to 6,000 bytes so that contents differ only in what they do. Its space N is a DeviceN space of 1,000 components.
const thousandCost = (content: string): number => {
  const names = upTo(1000).map(index => `/C${String(index)}`);
  const resources = `/ColorSpace<</N[/DeviceN[${names.join('')}]/DeviceCMYK ${TINT}]>>`;
  const document = loadDocument(textPdfBytes({ pages: [{ content: content.padEnd(6000), resources }] }));
  const budget = createBudget([document], { maxProcessedBytes: 100_000_000 });
  budget.run(() => listColorants(document));
  return budget.processedBytes.spent;
};

describe('the marks of a page that paints in one space again and again', () => {
  it('charges the components once for each way the page uses the space, not for each paint', () => {
    const [none, one, many, both] = ['', '0 0 1 1 re f', '0 0 1 1 re f '.repeat(400), '/N CS 0 0 1 1 re f 0 0 1 1 re S 0 0 1 1 re f 0 0 1 1 re S'].map(paints =>
      thousandCost(`/N cs ${paints}`),
    );
    // The first fill also charges the one name it reads to tell that the space paints something, and CS the 8 bytes of each initial tint.
    expect([one, many, both].map(cost => (cost ?? 0) - (none ?? 0))).toStrictEqual([128_128, 128_128, 256_128 + 8000]);
  });
});

describe('damaged colour spaces', () => {
  const DAMAGED: TestObject = { number: 150, body: '<</A [ 1 2' };

  it('keeps colorants whose tint transform, listed colorants or neighbouring resources cannot be read', () => {
    const nchannel = `[/DeviceN[/Gold]/DeviceCMYK ${TINT}<</Subtype/NChannel/Colorants<</Gold ${separation('Gold')}/Extra 150 0 R>>>>]`;
    expect([
      colorants('/T cs 1 scn 0 0 1 1 re f', { spaces: '/T[/Separation/Tinted/DeviceCMYK 150 0 R]', objects: [DAMAGED] })[2],
      colorants('/N cs 1 scn 0 0 1 1 re f', { spaces: `/N ${nchannel}`, objects: [DAMAGED] })[1],
      colorants('', { spaces: '/Bad 150 0 R', objects: [DAMAGED] })[0],
    ]).toStrictEqual(['Tinted spot p=fill s= d=', 'Gold spot p=fill s= d=', 'Gold spot p= s= d=resources']);
  });

  it('goes on interpreting after a pattern that cannot be read is chosen where colours are ignored', () => {
    const glyph: Array<TestObject> = [
      { number: 110, body: type3Font(`${SPACES}/Pattern<</P 151 0 R>>`) },
      { number: 111, body: streamBody('', '1000 0 0 0 750 750 d1 /Pattern cs /P scn 0 0 750 750 re f') },
      { number: 151, body: '<</PatternType 150 0 R/Shading<<>>>>' },
      DAMAGED,
    ];
    expect(colorants('BT /T3 12 Tf /CS1 cs 1 scn (a) Tj ET', { resources: '/Font<</T3 110 0 R>>', objects: glyph })[0]).toBe(
      'Gold spot p=text,type3-glyph s= d=',
    );
  });

  it.each([
    [
      'a tint transform that cannot be read',
      '/T cs 1 scn 0 0 1 1 re f',
      { spaces: '/T[/Separation/Tinted/DeviceCMYK 150 0 R]', objects: [DAMAGED] },
      false,
      ['colorspace-unreadable'],
    ],
    ['a DeviceN space that names All', '/D cs 1 1 scn 0 0 1 1 re f', { spaces: `/D[/DeviceN[/All/Gold]/DeviceCMYK ${TINT}]` }, true, ['devicen-all']],
    ['a SeparationInfo that cannot be read', '', { entries: '/SeparationInfo 150 0 R', objects: [DAMAGED] }, false, ['content-unreadable']],
    [
      'a graphics state resource that cannot be read and is never used',
      '',
      { resources: '/ExtGState<</G9 150 0 R>>', objects: [DAMAGED] },
      false,
      ['content-unreadable'],
    ],
  ])('reports %s, and whether the page was read completely', (_, content, fixture: Fixture, complete, codes) => {
    const page = firstPage(content, fixture);
    expect([page?.complete, page?.warnings.map(warning => warning.code)]).toStrictEqual([complete, codes]);
  });

  it.each([
    ['cannot be read', DAMAGED, 'content-unreadable'],
    ['is not a dictionary', { number: 150, body: '[1 2]' }, 'resource-missing'],
  ])('reports page Resources that %s once, and that the page was not read completely', (_, object: TestObject, code) => {
    const [page] = pagesOf([{ content: '0 0 1 1 re f', entries: '/Resources 150 0 R' }], [object]);
    expect([page?.complete, page?.colorants, page?.warnings.map(warning => warning.code)]).toStrictEqual([false, [], [code]]);
  });

  // Alternate pages name object 150 and object 151 as their own Resources, neither of which can be read.
  it.each([4, 6])('parses each Resources that cannot be read once when %i pages name it as their own, and reports it on every page', pages => {
    const document = loadDocument(
      textPdfBytes({
        pages: Array.from({ length: pages }, (_, index) => ({ entries: `/Resources ${index % 2 === 0 ? '150' : '151'} 0 R`, content: '0 0 1 1 re f' })),
        objects: [DAMAGED, { number: 151, body: '<</B [ 3 4' }],
      }),
    );
    const parse = vi.spyOn(ObjectStore.prototype, 'parse');
    onTestFinished(() => {
      parse.mockRestore();
    });
    const result = listColorants(document);
    expect([
      result.map(page => page.warnings.map(warning => warning.code)),
      [150, 151].map(number => parse.mock.calls.filter(([objectNumber]) => objectNumber === number).length),
    ]).toStrictEqual([Array.from({ length: pages }, () => ['content-unreadable']), [1, 1]]);
  });

  it('reports a SeparationInfo that cannot be read beside page Resources that cannot be read', () => {
    const [page] = pagesOf([{ entries: '/Resources 150 0 R/SeparationInfo 151 0 R' }], [DAMAGED, { number: 151, body: '<</B [ 3 4' }]);
    expect(page?.warnings.map(warning => [warning.code, /Resources/u.test(warning.detail)])).toStrictEqual([
      ['content-unreadable', true],
      ['content-unreadable', false],
    ]);
  });

  it('reports one damaged object that two colour spaces refer to once', () => {
    const page = firstPage('/T1 cs 1 scn 0 0 1 1 re f /T2 cs 1 scn 0 0 1 1 re f', {
      spaces: '/T1[/Separation/One/DeviceCMYK 150 0 R]/T2[/Separation/Two/DeviceCMYK 150 0 R]',
      objects: [DAMAGED],
    });
    expect(page?.warnings.map(warning => warning.code)).toStrictEqual(['colorspace-unreadable']);
  });
});

// Each warning as its code, then, for a note on an optional content group or membership dictionary, the object and whether printing could change its state or OCGs does not list it.
const groupNotes = (warnings: ReadonlyArray<InspectWarning>): Array<string> =>
  warnings.map(({ code, detail }) => {
    const note = /^the (?:optional content group|membership dictionary) (\d+ \d+ R) .*(printing could change|does not list)/u.exec(detail);
    return note === null ? `${code} ${detail}` : `${code} ${note[1] ?? ''} ${note[2] ?? ''}`;
  });

// A fill in the Separation space named, set before marked content that the property list named makes optional.
const markedFill = (name: string, space: string): string => `/${space} cs 1 scn /OC /${name} BDC 0 0 10 10 re f EMC`;

describe('optional content', () => {
  // Group On (object 150) is on and Off (151) off; the page's Properties name both, and Gold is the spot every case uses.
  const CATALOG = '/OCProperties<</OCGs[150 0 R 151 0 R]/D<</OFF[151 0 R]>>>>';
  const GROUPS: ReadonlyArray<TestObject> = [
    { number: 150, body: '<</Type/OCG/Name(On)>>' },
    { number: 151, body: '<</Type/OCG/Name(Off)>>' },
  ];
  const PROPERTIES = '/Properties<</On 150 0 R/Off 151 0 R>>';

  // The Gold colorant of the first page, as `name kind p=painted s=selected d=declared`.
  const gold = (content: string, { resources = '', objects = [], entries = '' }: Fixture = {}, options: ListColorantsOptions = {}): string | undefined => {
    const [page] = listColorants(
      loadDocument(
        textPdfBytes({
          pages: [{ content, resources: `/ColorSpace<</CS1 ${separation('Gold')}>>${PROPERTIES}${resources}`, entries }],
          objects: [...GROUPS, ...objects],
          catalog: CATALOG,
        }),
      ),
      options,
    );
    const use = page?.colorants.find(colorant => latin1Text(colorant.name) === 'Gold');
    return use === undefined ? undefined : describeUse(use);
  };

  const goldForm = (entry: string): TestObject => ({
    number: 160,
    body: streamBody(
      `/Type/XObject/Subtype/Form/BBox[0 0 10 10]${entry}/Resources<</ColorSpace<</CSf ${separation('Gold')}>>>>`,
      '/CSf cs 1 scn 0 0 10 10 re f',
    ),
  });
  const goldImage = (entry: string): TestObject => ({
    number: 161,
    body: streamBody(`/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace ${separation('Gold')}/BitsPerComponent 8${entry}`, 'a'),
  });
  const goldShading: TestObject = {
    number: 162,
    body: `<</ShadingType 2/ColorSpace ${separation('Gold')}/Coords[0 0 10 0]/Function<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>>>`,
  };
  const goldCell: TestObject = {
    number: 163,
    body: streamBody(
      `/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 10 10]/XStep 10/YStep 10/Resources<</ColorSpace<</CSc ${separation('Gold')}>>>>`,
      '/CSc cs 1 scn 0 0 10 10 re f',
    ),
  };
  const goldGlyph: ReadonlyArray<TestObject> = [
    { number: 164, body: type3Font(`/ColorSpace<</CSg ${separation('Gold')}>>`).replace('111 0 R', '165 0 R') },
    { number: 165, body: streamBody('', '1000 0 d0 /CSg cs 1 scn 0 0 1000 1000 re f') },
  ];
  const XOBJECTS = '/XObject<</Fm 160 0 R/Im 161 0 R>>/Shading<</Sh 162 0 R>>/Pattern<</P 163 0 R>>/Font<</T3 164 0 R>>';

  // ISO 32000-1:2008, 8.11.3.1: hidden content "shall not be drawn", but its graphics state operations "shall still be applied", so a colour space it selects is selected; "Objects such as form XObjects and annotations that have been made optional may be skipped entirely", and what they select need not be.
  it.each([
    ['a fill in hidden marked content', '/OC /Off BDC /CS1 cs 1 scn 0 0 10 10 re f EMC', 'p= s=colour-space-only d=resources,hidden-optional-content'],
    [
      'a fill in hidden marked content after a visible selection',
      '/CS1 cs 1 scn /OC /Off BDC 0 0 10 10 re f EMC',
      'p= s=colour-space-only d=resources,hidden-optional-content',
    ],
    ['a form drawn in hidden marked content', '/OC /Off BDC /Fm Do EMC', 'p= s=colour-space-only d=resources,hidden-optional-content'],
    ['a form its own OC entry hides', '/Fm Do', 'p= s= d=resources,hidden-optional-content', '/OC 151 0 R'],
    ['an image its own OC entry hides', '/Im Do', 'p= s= d=resources,hidden-optional-content', '/OC 151 0 R'],
    ['an image drawn in hidden marked content', '/OC /Off BDC /Im Do EMC', 'p= s= d=resources,hidden-optional-content'],
    ['a shading in hidden marked content', '/OC /Off BDC /Sh sh EMC', 'p= s= d=resources,hidden-optional-content'],
    [
      'a path that only clips in hidden marked content',
      '/OC /Off BDC /CS1 cs 1 scn 0 0 10 10 re W n EMC',
      'p= s=colour-space-only d=resources,hidden-optional-content',
    ],
    ['the cell of a pattern a hidden fill paints', '/Pattern cs /P scn /OC /Off BDC 0 0 10 10 re f EMC', 'p= s= d=resources,hidden-optional-content'],
    ['the procedure of hidden Type 3 text', '/OC /Off BDC BT /T3 10 Tf (a) Tj ET EMC', 'p= s= d=resources,hidden-optional-content'],
    ['a fill in visible marked content', '/OC /On BDC /CS1 cs 1 scn 0 0 10 10 re f EMC', 'p=fill s= d='],
    [
      'a fill hidden in one place and painted in another',
      '/CS1 cs 1 scn /OC /Off BDC 0 0 10 10 re f EMC 0 0 10 10 re f',
      'p=fill s= d=hidden-optional-content',
    ],
  ])('reports Gold from %s', (_name, content, expected, entry = '') => {
    expect(gold(content, { resources: XOBJECTS, objects: [goldForm(entry), goldImage(entry), goldShading, goldCell, ...goldGlyph] })).toBe(
      `Gold spot ${expected}`,
    );
  });

  it('reports text in render mode 3 that optional content hides as hidden, not as invisible text', () => {
    expect([
      gold('/OC /Off BDC /CS1 cs 1 scn BT /F1 10 Tf 3 Tr (A) Tj ET EMC', { resources: FONT }),
      gold('/CS1 cs 1 scn BT /F1 10 Tf 3 Tr (A) Tj ET', { resources: FONT }),
    ]).toStrictEqual(['Gold spot p= s=colour-space-only d=resources,hidden-optional-content', 'Gold spot p= s=invisible-text d=resources']);
  });

  // 8.7.3.3: an uncoloured pattern paints its cell's shape in the base colour, and Table 113 a d1 glyph's shape in the colour of the text; where the cell or procedure paints only hidden content, neither colour reaches the page, and one that makes no paints hides nothing.
  it.each([
    [
      'an uncoloured tiling pattern whose cell paints only in hidden content',
      'Tile',
      '/CSp cs 1 /P2 scn 0 0 10 10 re f',
      '/OC /Off BDC 0 0 10 10 re f EMC',
      'p= s=colour-space-only d=resources,hidden-optional-content',
    ],
    [
      'an uncoloured tiling pattern whose cell paints',
      'Tile',
      '/CSp cs 1 /P2 scn 0 0 10 10 re f',
      '/OC /Off BDC 0 0 5 5 re f EMC 0 0 10 10 re f',
      'p=fill,pattern s= d=hidden-optional-content',
    ],
    [
      'a d1 glyph whose procedure paints only in hidden content',
      'Gold',
      '/CS1 cs 1 scn BT /D1 10 Tf (a) Tj ET',
      '/OC /Off BDC 0 0 1000 1000 re f EMC',
      'p= s=colour-space-only d=resources,hidden-optional-content',
    ],
    [
      'a d1 glyph whose procedure paints',
      'Gold',
      '/CS1 cs 1 scn BT /D1 10 Tf (a) Tj ET',
      '/OC /Off BDC 0 0 500 500 re f EMC 0 0 1000 1000 re f',
      'p=text,type3-glyph s= d=',
    ],
    ['an uncoloured tiling pattern whose cell makes no paints', 'Tile', '/CSp cs 1 /P2 scn 0 0 10 10 re f', '0 0 10 10 re n', 'p=fill,pattern s= d='],
    ['a d1 glyph whose procedure makes no paints', 'Gold', '/CS1 cs 1 scn BT /D1 10 Tf (a) Tj ET', '0 0 1000 1000 re n', 'p=text,type3-glyph s= d='],
  ])('reports the colour of %s', (_name, colorant, content, procedure, expected) => {
    const objects: ReadonlyArray<TestObject> = [
      ...GROUPS,
      {
        number: 170,
        body: streamBody(`/PatternType 1/PaintType 2/TilingType 1/BBox[0 0 10 10]/XStep 10/YStep 10/Resources<<${PROPERTIES}>>`, procedure),
      },
      { number: 171, body: type3Font(PROPERTIES).replace('111 0 R', '172 0 R') },
      { number: 172, body: streamBody('', `1000 0 0 0 1000 1000 d1 ${procedure}`) },
    ];
    const [page] = listColorants(
      loadDocument(
        textPdfBytes({
          pages: [
            {
              content,
              resources: `/ColorSpace<</CS1 ${separation('Gold')}/CSp[/Pattern ${separation('Tile')}]>>${PROPERTIES}/Pattern<</P2 170 0 R>>/Font<</D1 171 0 R>>`,
            },
          ],
          objects,
          catalog: CATALOG,
        }),
      ),
    );
    const use = page?.colorants.find(found => latin1Text(found.name) === colorant);
    expect(use === undefined ? undefined : describeUse(use)).toBe(`${colorant} spot ${expected}`);
  });

  it('reports a colorant only in a soft mask of an annotation that does not print as main does, whatever the mode', () => {
    // Inside a soft mask's group, the reason soft-mask is given alone, as it was before optional content was read.
    const mask = streamBody(
      `/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Group<</S/Transparency/CS/DeviceGray>>/Resources<</ColorSpace<</CSm ${separation('Gold')}>>>>`,
      '/CSm cs 1 scn 0 0 10 10 re f',
    );
    const appearance = streamBody(
      '/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<</ExtGState<</M<</SMask<</S/Luminosity/G 174 0 R>>>>>>>>',
      '/M gs 0 0 10 10 re f',
    );
    const bytes = textPdfBytes({
      pages: [{ content: '', resources: PROPERTIES, entries: '/Annots[<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/F 6/AP<</N 173 0 R>>>>]' }],
      objects: [...GROUPS, { number: 173, body: appearance }, { number: 174, body: mask }],
      catalog: CATALOG,
    });
    const goldOf = (options: ListColorantsOptions): Array<string> =>
      (listColorants(loadDocument(bytes), options)[0]?.colorants ?? []).filter(use => latin1Text(use.name) === 'Gold').map(use => describeUse(use));
    expect([goldOf({}), goldOf({ optionalContent: 'ignore' })]).toStrictEqual([
      ['Gold spot p= s= d=resources,soft-mask'],
      ['Gold spot p= s= d=resources,soft-mask'],
    ]);
  });

  it('reports text at alpha 0 in a form its own OC entry hides as hidden, not as invisible text', () => {
    // Selected in the skipped form, the space is not selected at all, and its alpha-0 text claims no plate either.
    const form: TestObject = {
      number: 160,
      body: streamBody(
        `/Type/XObject/Subtype/Form/BBox[0 0 10 10]/OC 151 0 R/Resources<</ColorSpace<</CSf ${separation('Gold')}>>/ExtGState<</A0<</ca 0>>>>${FONT}>>`,
        '/CSf cs 1 scn /A0 gs BT /F1 10 Tf (A) Tj ET',
      ),
    };
    expect(gold('/Fm Do', { resources: '/XObject<</Fm 160 0 R>>', objects: [form] })).toBe('Gold spot p= s= d=resources,hidden-optional-content');
  });

  it('reports an annotation its OC entry hides, whether or not it prints, as skippable', () => {
    const annotations =
      '/Annots[<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/F 4/OC 151 0 R/AP<</N 160 0 R>>>> <</Type/Annot/Subtype/Square/Rect[0 0 10 10]/F 6/OC 151 0 R/AP<</N 166 0 R>>>>]';
    const silver = { number: 166, body: goldForm('').body.replaceAll('Gold', 'Silver') };
    const [page] = listColorants(
      loadDocument(
        textPdfBytes({ pages: [{ content: '', resources: PROPERTIES, entries: annotations }], objects: [...GROUPS, goldForm(''), silver], catalog: CATALOG }),
      ),
    );
    expect(page?.colorants.map(use => describeUse(use))).toStrictEqual([
      'Gold spot p= s= d=resources,hidden-optional-content',
      'Silver spot p= s= d=resources,annotation-not-printed,hidden-optional-content',
    ]);
  });

  it('reports content as a reader without optional content support draws it when optional content is ignored', () => {
    const fixture = { resources: XOBJECTS, objects: [goldForm('/OC 151 0 R'), goldImage(''), goldShading, goldCell, ...goldGlyph] };
    expect([
      gold('/OC /Off BDC /CS1 cs 1 scn 0 0 10 10 re f EMC', fixture, { optionalContent: 'ignore' }),
      gold('/Fm Do', fixture, { optionalContent: 'ignore' }),
    ]).toStrictEqual(['Gold spot p=fill s= d=', 'Gold spot p=fill s= d=']);
  });

  it('refuses an optionalContent mode outside its type', () => {
    for (const mode of ['on', 'Print']) {
      const options: ListColorantsOptions = {};
      Reflect.set(options, 'optionalContent', mode);
      expect(() => gold('', {}, options)).toThrow(InvalidArgumentError);
    }
  });

  it('applies the own PrintState of each listed group over the default configuration in print mode', () => {
    // ISO 32000-1:2008, Table 102: group 130 is on by D and prints OFF, 131 is off by D and prints ON, 132 has no usage; 133 prints OFF but OCGs does not list it, so it has no effect (Table 100).
    const objects: ReadonlyArray<TestObject> = [
      { number: 130, body: '<</Type/OCG/Name(PrintOff)/Usage<</Print<</PrintState/OFF>>>>>>' },
      { number: 131, body: '<</Type/OCG/Name(PrintOn)/Usage<</Print<</PrintState/ON>>>>>>' },
      { number: 132, body: '<</Type/OCG/Name(Plain)>>' },
      { number: 133, body: '<</Type/OCG/Name(Unlisted)/Usage<</Print<</PrintState/OFF>>>>>>' },
    ];
    const spaces = `/ColorSpace<</CSa ${separation('Gold')}/CSb ${separation('Silver')}/CSc ${separation('Copper')}/CSd ${separation('Bronze')}>>`;
    const bytes = textPdfBytes({
      pages: [
        {
          content: [markedFill('A', 'CSa'), markedFill('B', 'CSb'), markedFill('C', 'CSc'), markedFill('D', 'CSd')].join(' '),
          resources: `${spaces}/Properties<</A 130 0 R/B 131 0 R/C 132 0 R/D 133 0 R>>`,
        },
      ],
      objects,
      catalog: '/OCProperties<</OCGs[130 0 R 131 0 R 132 0 R]/D<</OFF[131 0 R]>>>>',
    });
    const page = (optionalContent: 'default' | 'print'): PageColorants | undefined => listColorants(loadDocument(bytes), { optionalContent })[0];
    const [defaults, printed] = [page('default'), page('print')];
    expect([defaults?.colorants.map(use => describeUse(use)), printed?.colorants.map(use => describeUse(use))]).toStrictEqual([
      [
        'Bronze spot p=fill s= d=',
        'Copper spot p=fill s= d=',
        'Gold spot p=fill s= d=',
        'Silver spot p= s=colour-space-only d=resources,hidden-optional-content',
      ],
      [
        'Bronze spot p=fill s= d=',
        'Copper spot p=fill s= d=',
        'Gold spot p= s=colour-space-only d=resources,hidden-optional-content',
        'Silver spot p=fill s= d=',
      ],
    ]);
    // The default mode notes the two groups whose state printing could change; the print mode applies that state, and notes the group it turns on, which renderers that apply only a PrintState of OFF leave off.
    expect([groupNotes(defaults?.warnings ?? []), groupNotes(printed?.warnings ?? [])]).toStrictEqual([
      ['optional-content 130 0 R printing could change', 'optional-content 131 0 R printing could change', 'optional-content 133 0 R does not list'],
      ['optional-content 131 0 R printing could change', 'optional-content 133 0 R does not list'],
    ]);
  });

  it('notes what print mode reads through a PrintState of ON over an OFF of the default configuration or a usage application dictionary', () => {
    // Group 130 is off by D and prints ON, which Ghostscript 10.05.1 with -dPrinted and pdf.js leave off; 131 is on by D and prints ON, 132 on by D and prints OFF, 133 on by D with a View usage OFF that a usage application dictionary with Event Print names (ISO 32000-1:2008, 8.11.4.5); the second such dictionary names 131 and 132 for Print, which agrees with their PrintState.
    const objects: ReadonlyArray<TestObject> = [
      { number: 130, body: '<</Type/OCG/Name(PrintOn)/Usage<</Print<</PrintState/ON>>>>>>' },
      { number: 131, body: '<</Type/OCG/Name(AlreadyOn)/Usage<</Print<</PrintState/ON>>>>>>' },
      { number: 132, body: '<</Type/OCG/Name(PrintOff)/Usage<</Print<</PrintState/OFF>>>>>>' },
      { number: 133, body: '<</Type/OCG/Name(ViewOff)/Usage<</View<</ViewState/OFF>>>>>>' },
      { number: 140, body: '<</Type/OCMD/OCGs[130 0 R]/P/AllOff>>' },
      { number: 141, body: '<</Type/OCMD/OCGs[131 0 R]/P/AllOff>>' },
      { number: 142, body: '<</Type/OCMD/OCGs[132 0 R]>>' },
    ];
    const spaces = `/ColorSpace<</CSa ${separation('Gold')}/CSb ${separation('Silver')}/CSc ${separation('Copper')}/CSg ${separation('Bronze')}/CSv ${separation('Tin')}>>`;
    const bytes = textPdfBytes({
      pages: [
        {
          content: [markedFill('A', 'CSa'), markedFill('B', 'CSb'), markedFill('C', 'CSc'), markedFill('G', 'CSg'), markedFill('V', 'CSv')].join(' '),
          resources: `${spaces}/Properties<</A 140 0 R/B 141 0 R/C 142 0 R/G 130 0 R/V 133 0 R>>`,
        },
      ],
      objects,
      catalog:
        '/OCProperties<</OCGs[130 0 R 131 0 R 132 0 R 133 0 R]/D<</OFF[130 0 R]/AS[<</Event/Print/Category[/View]/OCGs[133 0 R]>><</Event/Print/Category[/Print]/OCGs[131 0 R 132 0 R]>>]>>>>',
    });
    const page = (optionalContent: 'default' | 'print'): PageColorants | undefined => listColorants(loadDocument(bytes), { optionalContent })[0];
    const [defaults, printed] = [page('default'), page('print')];
    expect([defaults?.colorants.map(use => describeUse(use)), printed?.colorants.map(use => describeUse(use))]).toStrictEqual([
      [
        'Bronze spot p= s=colour-space-only d=resources,hidden-optional-content',
        'Copper spot p=fill s= d=',
        'Gold spot p=fill s= d=',
        'Silver spot p= s=colour-space-only d=resources,hidden-optional-content',
        'Tin spot p=fill s= d=',
      ],
      [
        'Bronze spot p=fill s= d=',
        'Copper spot p= s=colour-space-only d=resources,hidden-optional-content',
        'Gold spot p= s=colour-space-only d=resources,hidden-optional-content',
        'Silver spot p= s=colour-space-only d=resources,hidden-optional-content',
        'Tin spot p=fill s= d=',
      ],
    ]);
    // Print mode notes the group a renderer printing could leave off and the group the usage application dictionary turns off, but not the groups whose state every reading that applies PrintState shares.
    expect([groupNotes(defaults?.warnings ?? []), groupNotes(printed?.warnings ?? [])]).toStrictEqual([
      [
        'optional-content 140 0 R printing could change',
        'optional-content 142 0 R printing could change',
        'optional-content 130 0 R printing could change',
        'optional-content 133 0 R printing could change',
      ],
      ['optional-content 140 0 R printing could change', 'optional-content 130 0 R printing could change', 'optional-content 133 0 R printing could change'],
    ]);
  });
});

describe('pages', () => {
  it('reports the pages asked for, and says when a page could not be read completely', () => {
    const pages = pagesOf([
      { content: '/CS1 cs', resources: SPACES },
      { content: '/Missing cs 0 0 1 1 re f', resources: SPACES },
    ]);
    const [second] = listColorants(
      loadDocument(
        textPdfBytes({
          pages: [
            { content: '/CS1 cs', resources: SPACES },
            { content: '/Missing cs', resources: SPACES },
          ],
        }),
      ),
      {
        pages: [1],
      },
    );
    expect([pages.map(page => [page.page, page.complete]), second?.page, second?.warnings.map(warning => warning.code)]).toStrictEqual([
      [
        [0, true],
        [1, false],
      ],
      1,
      ['resource-missing'],
    ]);
  });

  it('refuses a page index that is not a page', () => {
    expect(() => listColorants(loadDocument(textPdfBytes({ pages: [{}] })), { pages: [1] })).toThrow(InvalidArgumentError);
  });

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY])('refuses the page index %d', index => {
    expect(() => listColorants(loadDocument(textPdfBytes({ pages: [{}] })), { pages: [index] })).toThrow(InvalidArgumentError);
  });

  it('inspects no page for an empty list of pages', () => {
    expect(listColorants(loadDocument(textPdfBytes({ pages: [{ content: '/CS1 cs', resources: SPACES }] })), { pages: [] })).toStrictEqual([]);
  });

  it('refuses a value that is not a loaded document', () => {
    const source = loadDocument(textPdfBytes({ pages: [{}] }));
    expect(() => listColorants({ ...source })).toThrow(InvalidArgumentError);
  });

  it('refuses pages that is not an array of page indexes', () => {
    const document = loadDocument(textPdfBytes({ pages: [{}] }));
    for (const value of [5, '0', null, [0.5], ['0']]) {
      const options: ListColorantsOptions = {};
      Reflect.set(options, 'pages', value);
      expect(() => listColorants(document, options)).toThrow(InvalidArgumentError);
    }
  });

  describe('interpreter limits', () => {
    const FORM: TestObject = { number: 121, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 600 800]', '0 g 0 0 1 1 re f') };
    const LONG_FORM: TestObject = { number: 122, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 600 800]', `%${'x'.repeat(1000)}\n0 g`) };

    it('stops a page at maxOperations, counting the operations of a form each time it is drawn', () => {
      // Two Do operators and two executions of the form's three operators make 8, where counting the form once would make 5.
      const page = { content: '/Fm Do /Fm Do', resources: '/XObject<</Fm 121 0 R>>' };
      expect(pagesOf([page], [FORM], { maxOperations: 8 })).toStrictEqual(pagesOf([page], [FORM]));
      // The limit is that of each page: two such pages pass it together.
      expect(pagesOf([page, page], [FORM], { maxOperations: 8 })).toStrictEqual(pagesOf([page, page], [FORM]));
      // A page after the first is bounded too.
      expect(() => pagesOf([{ content: '' }, page], [FORM], { maxOperations: 7 })).toThrow(expect.objectContaining({ reason: 'max-operations' }));
      expect(() => pagesOf([page], [FORM], { maxOperations: 7 })).toThrow(ResourceLimitError);
      expect(() => pagesOf([page], [FORM], { maxOperations: 7 })).toThrow(expect.objectContaining({ reason: 'max-operations' }));
    });

    it('stops a page at maxContentBytes, counting the bytes of a form each time it is drawn', () => {
      // The page's 14 bytes and two executions of the form's 1,005 make 2,024, where counting the form once would make 1,019.
      const page = { content: '/Fm Do\n/Fm Do\n', resources: '/XObject<</Fm 122 0 R>>' };
      expect(pagesOf([page], [LONG_FORM], { maxContentBytes: 2024 })).toStrictEqual(pagesOf([page], [LONG_FORM]));
      expect(pagesOf([page, page], [LONG_FORM], { maxContentBytes: 2024 })).toStrictEqual(pagesOf([page, page], [LONG_FORM]));
      expect(() => pagesOf([{ content: '' }, page], [LONG_FORM], { maxContentBytes: 2023 })).toThrow(expect.objectContaining({ reason: 'max-content-bytes' }));
      expect(() => pagesOf([page], [LONG_FORM], { maxContentBytes: 2023 })).toThrow(ResourceLimitError);
      expect(() => pagesOf([page], [LONG_FORM], { maxContentBytes: 2023 })).toThrow(expect.objectContaining({ reason: 'max-content-bytes' }));
    });

    const APPEARANCE: TestObject = { number: 130, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]', 'q Q') };
    const ANNOTATION: TestObject = { number: 131, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/F 4/AP<</N 130 0 R>>>>' };
    const ANNOTATED = { content: 'q Q', entries: '/Annots[131 0 R]' };

    it('counts the operations and bytes of an annotation appearance', () => {
      // The page's 2 operations and 3 bytes and the appearance's 2 and 3 make 4 and 6.
      expect(pagesOf([ANNOTATED], [APPEARANCE, ANNOTATION], { maxOperations: 4, maxContentBytes: 6 })).toStrictEqual(
        pagesOf([ANNOTATED], [APPEARANCE, ANNOTATION]),
      );
      expect(() => pagesOf([ANNOTATED], [APPEARANCE, ANNOTATION], { maxOperations: 3 })).toThrow(expect.objectContaining({ reason: 'max-operations' }));
      expect(() => pagesOf([ANNOTATED], [APPEARANCE, ANNOTATION], { maxContentBytes: 5 })).toThrow(expect.objectContaining({ reason: 'max-content-bytes' }));
    });

    it('stops a page with content at a limit of 0, and interprets no page it was not asked for', () => {
      const page = { content: 'q Q' };
      expect(() => pagesOf([page], [], { maxOperations: 0 })).toThrow(expect.objectContaining({ reason: 'max-operations' }));
      expect(() => pagesOf([page], [], { maxContentBytes: 0 })).toThrow(expect.objectContaining({ reason: 'max-content-bytes' }));
      expect(pagesOf([{ content: '' }, page], [], { pages: [0], maxOperations: 0, maxContentBytes: 0 }).map(result => result.complete)).toStrictEqual([true]);
    });

    it('refuses a limit that is not a non-negative safe integer, also for no pages, and accepts 0 for a page with no content', () => {
      const document = loadDocument(textPdfBytes({ pages: [{ content: '' }] }));
      for (const key of ['maxOperations', 'maxContentBytes']) {
        for (const value of [-1, 1.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '10']) {
          const options: ListColorantsOptions = { pages: [] };
          Reflect.set(options, key, value);
          expect(() => listColorants(document, options)).toThrow(InvalidArgumentError);
        }
      }
      expect(listColorants(document, { maxOperations: 0, maxContentBytes: 0 }).map(page => page.complete)).toStrictEqual([true]);
    });
  });
});

// The values of an order that a list holds, in that order and once each.
const inOrder = (values: ReadonlyArray<string>, order: ReadonlyArray<string>): Array<string> => order.filter(value => values.includes(value));

describe('properties', () => {
  // Operations over spot spaces, device spaces, an NChannel space with a listed colorant, alpha, text render modes, clipping, an image and a SeparationInfo.
  const OPERATIONS = [
    '/CS1 cs 1 scn',
    '/CS2 CS 1 SCN',
    '/D cs 1 1 scn',
    '/N cs 1 scn',
    '0 g',
    '0 0 10 10 re f',
    '0 0 m 10 10 l S',
    '0 0 10 10 re B',
    '0 0 10 10 re W n',
    'BT /F1 12 Tf (a) Tj ET',
    'BT /F1 12 Tf 2 Tr (a) Tj ET',
    'BT /F1 12 Tf 3 Tr (a) Tj ET',
    'BT /F1 12 Tf 7 Tr (a) Tj ET',
    '/Clear gs',
    '/Opaque gs',
    '/Im1 Do',
    'q /CS2 cs 1 scn 0 0 1 1 re f Q',
  ];
  const RESOURCES = [
    `/ColorSpace<</CS1 ${separation('Gold')}/CS2 ${separation('Silver')}/D[/DeviceN[/Bronze/Cyan]/DeviceCMYK ${TINT}]`,
    `/N[/DeviceN[/Gold]/DeviceCMYK ${TINT}<</Subtype/NChannel/Colorants<</Gold ${separation('Gold')}/Extra ${separation('Extra')}>>>>]`,
    `/DefaultGray ${separation('Ink')}/Unused ${separation('Unused')}>>`,
    `/ExtGState<</Clear<</ca 0/CA 0>>/Opaque<</ca 1/CA 1>>>>/XObject<</Im1 120 0 R>>${FONT}`,
  ].join('');
  const OBJECTS: ReadonlyArray<TestObject> = [{ number: 120, body: imageObject(separation('Image')) }];
  const page = fc.record({
    content: fc.array(fc.constantFrom(...OPERATIONS), { maxLength: 12 }).map(operations => operations.join(' ')),
    info: fc.constantFrom('', `/SeparationInfo<</Pages[3 0 R]/DeviceColorant/Gold/ColorSpace ${separation('Plate')}>>`),
  });
  const PAINTED = ['fill', 'stroke', 'text', 'image', 'image-mask', 'inline-image', 'shading', 'pattern', 'type3-glyph', 'annotation'];
  const SELECTED = ['colour-space-only', 'invisible-text', 'clip-only'];
  const DECLARED = ['resources', 'soft-mask', 'd1-glyph', 'uncoloured-pattern', 'annotation-not-printed', 'nchannel-colorants', 'separation-info'];

  it('lists each colorant once in byte order, with consistent painted, selected and declared lists', async () => {
    await fc.assert(
      fc.property(page, ({ content, info }) => {
        const [result] = pagesOf([{ content, resources: RESOURCES, entries: info }], OBJECTS);
        const uses = result?.colorants ?? [];
        const names = uses.map(use => latin1Text(use.name));
        // Latin-1 text compares by code unit, which is byte order.
        expect([...new Set(names)].toSorted((left, right) => (left < right ? -1 : 1))).toStrictEqual(names);
        for (const { painted, selected, declared } of uses) {
          expect([painted, selected, declared]).toStrictEqual([inOrder(painted, PAINTED), inOrder(selected, SELECTED), inOrder(declared, DECLARED)]);
          expect(painted.length > 0 && declared.includes('resources')).toBe(false);
          expect(selected.includes('colour-space-only') && (painted.length > 0 || selected.length > 1)).toBe(false);
        }
      }),
    );
  });

  it('reports the pages asked for in the order asked, each as the whole document reports it', async () => {
    const pages: ReadonlyArray<TestPage> = [
      { content: '/CS1 cs 1 scn 0 0 10 10 re f', resources: RESOURCES },
      { content: 'BT /F1 12 Tf 3 Tr /CS2 cs 1 scn (a) Tj ET', resources: RESOURCES },
      { content: '/Missing cs /Im1 Do', resources: RESOURCES },
    ];
    const document = loadDocument(textPdfBytes({ pages, objects: OBJECTS }));
    const whole = listColorants(document);
    await fc.assert(
      fc.property(fc.uniqueArray(fc.integer({ min: 0, max: 2 }), { maxLength: 3 }), indexes => {
        expect(listColorants(document, { pages: indexes })).toStrictEqual(indexes.map(index => whole[index]));
      }),
    );
  });
});

// Two pages, each showing text in a Helvetica font and then in six fonts whose dictionaries hold 90,000 values each, which together count more than the content interpreter's font cache keeps for one page.
const PAD_FONTS = [11, 12, 13, 14, 15, 16];
const MANY_VALUES_PAGE: TestPage = {
  resources: `/Font<</A 10 0 R${PAD_FONTS.map(number => `/P${String(number)} ${String(number)} 0 R`).join('')}>>`,
  content: `BT /A 10 Tf 10 10 Td (a) Tj ${PAD_FONTS.map(number => `/P${String(number)} 10 Tf (a) Tj`).join(' ')} ET`,
};
const MANY_VALUES_OBJECTS: ReadonlyArray<TestObject> = [
  { number: 10, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
  ...PAD_FONTS.map(number => ({ number, body: `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Pad[${'0 '.repeat(90_000)}]>>` })),
];

// The processed bytes listColorants charges on a document of `pages` such pages.
const manyValuesCharge = (pages: number): number => {
  const document = loadDocument(textPdfBytes({ pages: Array.from({ length: pages }, () => MANY_VALUES_PAGE), objects: MANY_VALUES_OBJECTS }));
  const budget = createBudget([document]);
  budget.run(() => {
    listColorants(document);
    return undefined;
  });
  return budget.processedBytes.spent;
};

// Thirty pages, each showing one glyph in each of the same twelve Type 0 fonts, whose descendants each carry a W array of 7,000 widths, so that the fonts together count more than the content interpreter's font cache keeps for a page.
const wideWidthsCharge = (): number => {
  const fonts = Array.from({ length: 12 }, (_, index) => 1000 + 2 * index);
  const widths = Array.from({ length: 7000 }, (_, index) => String(500 + (index % 400))).join(' ');
  const objects = fonts.flatMap(number => [
    { number, body: `<</Type/Font/Subtype/Type0/BaseFont/X${String(number)}/Encoding/Identity-H/DescendantFonts[${String(number + 1)} 0 R]>>` },
    {
      number: number + 1,
      body: `<</Type/Font/Subtype/CIDFontType0/BaseFont/X${String(number)}/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 1000/W[0[${widths}]]>>`,
    },
  ]);
  const page: TestPage = {
    resources: `/Font<<${fonts.map(number => `/F${String(number)} ${String(number)} 0 R`).join('')}>>`,
    content: `BT ${fonts.map(number => `/F${String(number)} 12 Tf <0001> Tj`).join(' ')} ET`,
  };
  const document = loadDocument(textPdfBytes({ pages: Array.from({ length: 30 }, () => page), objects }));
  const budget = createBudget([document]);
  budget.run(() => {
    listColorants(document);
    return undefined;
  });
  return budget.processedBytes.spent;
};

describe('the fonts a document selects', () => {
  it('reads text in a predefined CMap the cmapProvider supplies, without the warnings that it is not available', () => {
    const objects: ReadonlyArray<TestObject> = [
      { number: 200, body: '<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/90ms-RKSJ-H/DescendantFonts[201 0 R]>>' },
      { number: 201, body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Japan1)/Supplement 0>>/DW 1000>>' },
    ];
    const page = {
      content: 'BT /T 10 Tf /S cs 1 scn <8E52> Tj ET',
      resources: `/Font<</T 200 0 R>>/ColorSpace<</S ${separation('Gold')}>>`,
    };
    const cmaps = new Map([
      ['90ms-RKSJ-H', 'begincmap 1 begincodespacerange <8140> <9FFC> endcodespacerange 1 begincidchar <8E52> 2115 endcidchar endcmap'],
      ['Adobe-Japan1-UCS2', 'begincmap 1 begincodespacerange <0000> <FFFF> endcodespacerange 1 beginbfchar <0843> <5C71> endbfchar endcmap'],
    ]);
    const cmapProvider = {
      cmap: (name: string): Uint8Array | undefined => {
        const text = cmaps.get(name);
        return text === undefined ? undefined : latin1Bytes(text);
      },
    };
    const [without, supplied] = [{}, { cmapProvider }].map(options =>
      pagesOf([page], objects, options).map(({ colorants: uses, warnings }) => [uses.map(use => describeUse(use)), warnings.map(warning => warning.code)]),
    );
    const listed = ['Gold spot p=text s= d='];
    expect([without, supplied]).toStrictEqual([[[listed, ['cmap-unavailable', 'cmap-unavailable']]], [[listed, []]]]);
  });

  it('keeps every font it reads for the whole call, however much the fonts count, so that a font a later page selects again is not loaded again', () => {
    expect([manyValuesCharge(1), manyValuesCharge(2)]).toStrictEqual([128_721_078, 245_746_142]);
  });

  it('reads the twelve fonts that thirty pages select once each, though they count more than the cache keeps for a page', () => {
    expect(wideWidthsCharge()).toBe(23_488_624);
  });
});

describe('reasons of warnings', () => {
  it('returns the warnings of the content interpreter and of the resource scan with the reason of the error behind each', () => {
    expect(listColorants(unreadableContentDocument()).map(page => page.warnings)).toStrictEqual([
      [
        ...UNREADABLE_CONTENT_WARNINGS,
        {
          code: 'colorspace-unreadable',
          detail: 'an object of a colour space cannot be read: object 16 is not at its cross-reference offset',
          reason: 'xref-entry-offset',
        },
        {
          code: 'colorspace-unreadable',
          detail: 'the alternate space or tint transform of a colorant cannot be read: object 16 is not at its cross-reference offset',
          reason: 'xref-entry-offset',
        },
        { code: 'content-unreadable', detail: 'unexpected keyword endobj' },
        { code: 'content-unreadable', detail: 'object 8 is not at its cross-reference offset', reason: 'xref-entry-offset' },
      ],
    ]);
  });

  it('returns the warnings of the page scan with the reason of the error behind each', () => {
    const [resources = [], matrix = []] = UNREADABLE_RESOURCES_WARNINGS;
    // The scan reports the unreadable Resources of page 0 in the interpreter's words, and the page keeps the interpreter's report.
    expect(listColorants(unreadableResourcesDocument()).map(page => page.warnings)).toStrictEqual([
      resources,
      [
        ...matrix,
        { code: 'content-unreadable', detail: 'the page cannot be read: object 14 is not at its cross-reference offset', reason: 'xref-entry-offset' },
        { code: 'content-unreadable', detail: 'an object cannot be read: object 12 is not at its cross-reference offset', reason: 'xref-entry-offset' },
        { code: 'content-unreadable', detail: 'object 12 is not at its cross-reference offset', reason: 'xref-entry-offset' },
      ],
    ]);
  });
});
