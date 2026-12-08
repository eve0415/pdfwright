import type { TestObject } from '../testing/pdfBuilder.ts';
import type { RenderWarning } from './page/renderWarnings.ts';
import type { ColorantName } from './renderPage.ts';

import { describe, expect, it } from 'vitest';

import { createBudget } from '../document/budget.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { renderPage } from './renderPage.ts';

// ISO 32000-1:2008, 11.7.3: spot colours "shall not be available in a transparency group XObject that is used to define a soft mask; the alternate colour space shall always be substituted", so a named colorant painted while a soft mask's group is drawn is drawn, and the same colorant painted anywhere else is left out.

// Drawn at 72 pixels per inch, the 10 by 6 point CropBox is 10 by 6 pixels, and device row r covers the page's y from 5 − r to 6 − r.
const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;

interface Outcome {
  readonly rgba: Array<number>;
  readonly warnings: ReadonlyArray<RenderWarning>;
  readonly processed: number;
}

// Spot paints red at tint 1 and Other blue, each through DeviceRGB. Broken names Spot with a tint transform of a FunctionType no function has, so that drawing it raises colour-space-unreadable. N is a DeviceN space of Spot and Other through a function of two inputs (a, b) giving (1 − a, 1 − b, 1 − b): at tints 0.6 and 0.4 it is (0.4, 0.6, 0.6) drawn whole and (1, 0.6, 0.6) with Spot's tint taken as 0. I is an Indexed space over N whose one entry, <9966>, is those tints. C is a Separation of Spot through DeviceCMYK, cyan at tint 1, whose colour the device-luminosity mode and the page's mode convert differently.
const OBJECTS: ReadonlyArray<TestObject> = [
  { number: 100, body: '[/Separation/Spot/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 0 0]/N 1>>]' },
  { number: 101, body: '[/Separation/Other/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[0 0 1]/N 1>>]' },
  { number: 102, body: streamBody('/FunctionType 4/Domain[0 1 0 1]/Range[0 1 0 1 0 1]', '{ 1 exch sub exch 1 exch sub exch dup }') },
  { number: 103, body: '[/DeviceN[/Spot/Other]/DeviceRGB 102 0 R]' },
  { number: 104, body: '[/Separation/Spot/DeviceRGB<</FunctionType 99>>]' },
  { number: 105, body: '[/Indexed 103 0 R 0<9966>]' },
  { number: 106, body: '[/Separation/Spot/DeviceCMYK<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[1 0 0 0]/N 1>>]' },
];
const COLOUR_SPACES = '/ColorSpace<</S 100 0 R/O 101 0 R/N 103 0 R/X 104 0 R/I 105 0 R/C 106 0 R>>';
// Lum and Alp set a luminosity and an alpha soft mask whose group is object 120, Bad one whose S is neither, which fails, its group object 126 filling the page in Spot, Inner a luminosity soft mask whose group is object 123, and Half the alpha 0.5.
const STATES =
  '/ExtGState<</Lum<</SMask<</S/Luminosity/G 120 0 R>>>>/Alp<</SMask<</S/Alpha/G 120 0 R>>>>/Bad<</SMask<</S/Other/G 126 0 R>>>>/Inner<</SMask<</S/Luminosity/G 123 0 R>>>>/Half<</ca 0.5>>>>';
const GROUND = '0 1 0 rg 0 0 10 6 re f';

// A form of the page's size, object `number`, with the entries `dictionary`; with no Resources, a soft mask's group is drawn against the page's (ISO 32000-1:2008, 7.8.3).
const form = (number: number, dictionary: string, content: string): TestObject => ({
  number,
  body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 10 6]${dictionary}`, content),
});
// The group of the soft masks Lum, Alp and Bad, object 120, whose content is `content`, drawn against the page's resources.
const maskGroup = (content: string): TestObject => form(120, '/Group<</S/Transparency/CS/DeviceRGB>>', content);
// The same group in CalRGB, whose content is drawn in the colour mode of the page (RenderColours.luminosityGroup), so that its paints and the page's are kept as the spaces of one mode.
const calMaskGroup = (content: string): TestObject => form(120, '/Group<</S/Transparency/CS[/CalRGB<</WhitePoint[0.9505 1 1.089]>>]>>', content);
const BAD_GROUP = form(126, '/Group<</S/Transparency/CS/DeviceRGB>>', '/S cs 1 scn 0 0 10 6 re f');

// What renderPage draws, warns of and charges for page content `content` over the green ground, with the objects above and `objects`, loaded afresh.
const outcome = (content: string, objects: ReadonlyArray<TestObject>, omitColorants?: ReadonlyArray<ColorantName>): Outcome => {
  const bytes = textPdfBytes({
    pages: [
      {
        content: `${GROUND} ${content}`,
        resources: `${COLOUR_SPACES}${STATES}/XObject<</Fm 121 0 R/Gr 122 0 R/Im 124 0 R>>/Font<</T3 130 0 R>>/Shading<</Sh 125 0 R>>`,
        entries: '/CropBox[0 0 10 6]',
      },
    ],
    objects: [...OBJECTS, ...objects],
  });
  const document = loadDocument(bytes);
  const budget = createBudget([document]);
  const page = budget.run(() => renderPage(document, 0, omitColorants === undefined ? { size: PPI_72 } : { size: PPI_72, omitColorants }));
  return { rgba: [...page.rgba], warnings: page.warnings, processed: budget.processedBytes.spent };
};

// The pixels and warnings of a page.
const drawn = (content: string, objects: ReadonlyArray<TestObject>, omitColorants?: ReadonlyArray<ColorantName>): Omit<Outcome, 'processed'> => {
  const { rgba, warnings } = outcome(content, objects, omitColorants);
  return { rgba, warnings };
};

// Spot outside the mask: before the gs that sets it, under the mask after its group has ended, and after the mask, in rows 5, 1 to 2 and 0.
const OUTSIDE_BEFORE = '/S cs 1 scn 0 0 10 1 re f';
const UNDER_MASK = '/S cs 1 scn 0 3 2 2 re f';
const OUTSIDE_AFTER = '/S cs 1 scn 0 5 10 1 re f';
// The page `mask` sets with gs, and a yellow fill of rows 1 to 4 under it, with Spot painted outside its group, and the same without those paints of Spot.
const masked = (mask: string): string => `${OUTSIDE_BEFORE} q /${mask} gs 1 1 0 rg 0 1 10 4 re f ${UNDER_MASK} Q ${OUTSIDE_AFTER}`;
const maskedWithoutSpot = (mask: string): string => `q /${mask} gs 1 1 0 rg 0 1 10 4 re f Q`;

interface Group {
  readonly group: string;
  readonly objects?: ReadonlyArray<TestObject>;
}

interface Drawing {
  readonly content: string;
  readonly objects: ReadonlyArray<TestObject>;
}

interface MaskCase {
  readonly actual: Array<unknown>;
  readonly expected: Array<unknown>;
}

// The page with Spot named, and the twin it must equal: the page without Spot's paints outside the mask's group drawn without the option, and so the mask as `drawnGroup` draws it without the option. So that the fixture tells the rule from its nearest wrong versions, the page drawn without the option, whose paints outside the group show, and the twin with the group drawn as `bare`, without Spot's paints, which changes the mask, must each differ from the twin.
const maskCase = (mask: string, drawnGroup: Group, bare: Group): MaskCase => {
  const objects = [maskGroup(drawnGroup.group), BAD_GROUP, ...(drawnGroup.objects ?? [])];
  const twin = drawn(maskedWithoutSpot(mask), objects);
  const differs: unknown = expect.not.objectContaining(twin);
  return {
    actual: [
      drawn(masked(mask), objects, ['Spot']),
      drawn(masked(mask), objects),
      drawn(maskedWithoutSpot(mask), [maskGroup(bare.group), BAD_GROUP, ...(bare.objects ?? [])]),
    ],
    expected: [twin, differs, differs],
  };
};

// Fm, a form that is not a group, and Gr, a transparency group, with the contents `fm` and `gr`.
const forms = (fm: string, gr: string): ReadonlyArray<TestObject> => [
  form(121, `/Resources<<${COLOUR_SPACES}>>`, fm),
  form(122, `/Group<</S/Transparency>>/Resources<<${COLOUR_SPACES}>>`, gr),
];

// The group of the soft mask Inner, object 123, with the content `content`, drawn against the page's resources.
const inner = (content: string): TestObject => form(123, '/Group<</S/Transparency/CS/DeviceRGB>>', content);

describe("a named colorant inside a soft mask's group", () => {
  // Spot fills columns 0 to 5 of the group and Other columns 6 to 9, and a fill in Broken, which names Spot, raises colour-space-unreadable when drawn.
  const GROUP = '/S cs 1 scn 0 0 6 6 re f /O cs 1 scn 6 0 4 6 re f /X cs 1 scn 0 0 1 1 re f';

  it.each(['Lum', 'Alp'])('is drawn in the group of the soft mask %s, while outside the group it is left out', mask => {
    const { actual, expected } = maskCase(mask, { group: GROUP }, { group: '/O cs 1 scn 6 0 4 6 re f' });
    expect(actual).toStrictEqual(expected);
    expect(drawn(maskedWithoutSpot(mask), [maskGroup(GROUP)]).warnings.map(warning => warning.kind)).toStrictEqual(['colour-space-unreadable']);
  });

  it('is drawn inside a form and a transparency group the mask group draws, and after the transparency group ends', () => {
    // Fm, a form that is not a group, fills columns 0 to 2 in Spot; Gr, a group drawn at alpha 0.5 and so composited through a buffer, fills columns 3 to 5; and after it the mask group fills columns 6 to 7.
    const group = '/Fm Do q /Half gs /Gr Do Q';
    const { actual, expected } = maskCase(
      'Lum',
      { group: `${group} /S cs 1 scn 6 0 2 6 re f`, objects: forms('/S cs 1 scn 0 0 3 6 re f', '/S cs 1 scn 3 0 3 6 re f') },
      { group, objects: forms('', '') },
    );
    expect(actual).toStrictEqual(expected);
  });

  it('is drawn inside a transparency group drawn directly into the mask group, and after the group ends', () => {
    // Gr, a group at alpha 1 with no soft mask and so drawn without a buffer of its own, fills columns 0 to 2 in Spot, and after it the mask group fills columns 3 to 5.
    const { actual, expected } = maskCase(
      'Lum',
      { group: '/Gr Do /S cs 1 scn 3 0 3 6 re f', objects: forms('', '/S cs 1 scn 0 0 3 6 re f') },
      { group: '/Gr Do', objects: forms('', '') },
    );
    expect(actual).toStrictEqual(expected);
  });

  it('is drawn as the underlying colour of an uncoloured tiling pattern the mask group paints', () => {
    // Fm fills the page with pattern 127, whose cell paints one square of four, in a Pattern space whose underlying space is Spot.
    const cell = { number: 127, body: streamBody('/PatternType 1/PaintType 2/TilingType 1/BBox[0 0 2 2]/XStep 2/YStep 2/Resources<<>>', '0 0 1 1 re f') };
    const patterned = form(121, '/Resources<</ColorSpace<</P[/Pattern 100 0 R]>>/Pattern<</T 127 0 R>>>>', '/P cs 1 /T scn 0 0 10 6 re f');
    const { actual, expected } = maskCase('Lum', { group: '/Fm Do', objects: [patterned, cell] }, { group: '', objects: [] });
    expect(actual).toStrictEqual(expected);
  });

  it('is drawn in an image, a shading and a d1 glyph the mask group paints', () => {
    const objects: ReadonlyArray<TestObject> = [
      { number: 124, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace 100 0 R/BitsPerComponent 8', 'ÿ') },
      {
        number: 125,
        body: '<</ShadingType 2/ColorSpace 100 0 R/Coords[0 0 10 0]/Function<</FunctionType 2/Domain[0 1]/C0[0.4]/C1[1]/N 1>>/Extend[true true]>>',
      },
      {
        number: 130,
        body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 400 400]/FontMatrix[0.01 0 0 0.01 0 0]/CharProcs<</a 131 0 R>>/Encoding<</Type/Encoding/Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[400]/Resources<<>>>>',
      },
      { number: 131, body: streamBody('', '400 0 0 0 400 400 d1 0 0 400 400 re f') },
    ];
    // The image covers columns 0 to 2, the d1 glyph, shown in Spot, columns 3 to 6 of rows 1 to 4, and the shading under a clip columns 7 to 9.
    for (const paint of ['q 3 0 0 6 0 0 cm /Im Do Q', 'BT /T3 1 Tf /S cs 1 scn 3 1 Td (a) Tj ET', 'q 7 0 3 6 re W n /Sh sh Q']) {
      const { actual, expected } = maskCase('Lum', { group: paint, objects }, { group: '', objects });
      expect(actual).toStrictEqual(expected);
    }
  });

  it("is drawn under a soft mask set inside the mask group, in that mask's own group and after a mask set there that fails, and left out under a mask set on the page that fails", () => {
    // Inner's group, object 123, fills columns 0 to 4 in Spot; inside the mask group Spot fills columns 0 to 6 under Inner, whose mask is 0 in columns 5 and 6, then columns 5 and 6 under Bad, which fails and is not applied, and after both columns 7 to 9.
    const group = 'q /Inner gs /S cs 1 scn 0 0 7 6 re f Q q /Bad gs /S cs 1 scn 5 0 2 6 re f Q /S cs 1 scn 7 0 3 6 re f';
    const nested = maskCase(
      'Lum',
      { group, objects: [inner('/S cs 1 scn 0 0 5 6 re f')] },
      { group: 'q /Inner gs Q q /Bad gs Q', objects: [inner('/S cs 1 scn 0 0 5 6 re f')] },
    );
    expect(nested.actual).toStrictEqual(nested.expected);
    const red = 'q /Inner gs 1 0 0 rg 0 0 7 6 re f Q';
    const innerGroup = maskCase('Lum', { group: red, objects: [inner('/S cs 1 scn 0 0 5 6 re f')] }, { group: red, objects: [inner('')] });
    expect(innerGroup.actual).toStrictEqual(innerGroup.expected);
    // Bad's S is neither Alpha nor Luminosity, so its group, which fills the page in Spot, is not drawn and the paints under it are drawn unmasked.
    const content = `${OUTSIDE_BEFORE} q /Bad gs ${UNDER_MASK} 0 0 1 rg 6 0 4 6 re f Q ${OUTSIDE_AFTER}`;
    const twin = drawn('q /Bad gs 0 0 1 rg 6 0 4 6 re f Q', [maskGroup(''), BAD_GROUP]);
    expect(drawn(content, [maskGroup(''), BAD_GROUP], ['Spot'])).toStrictEqual(twin);
    expect(drawn(content, [maskGroup(''), BAD_GROUP])).not.toStrictEqual(twin);
  });
});

// The page content that fills row 5 in the colour `outside` sets, then sets Lum, whose group fills its columns 0 to 5 in the colour `group` sets, and after it fills row 0 in `outside` again, with the objects it needs.
const deviceNPage = (group: string, outside: string): Drawing => ({
  content: `${outside} 0 0 10 1 re f q /Lum gs 1 1 0 rg 0 1 10 4 re f Q ${outside} 0 5 10 1 re f`,
  objects: [maskGroup(`${group} 0 0 6 6 re f`)],
});

describe("a DeviceN space only some of whose colorants are named, inside a soft mask's group", () => {
  // N fills the mask group's columns 0 to 5 at tints 0.6 and 0.4, and the page outside the group over row 5 before the gs and row 0 after it, the same space object under the same resources each time.
  const N_FILL = '/N cs 0.6 0.4 scn';
  it('is drawn with every colorant in the group, and with the named one at 0 outside it, before and after', () => {
    const named = deviceNPage(N_FILL, N_FILL);
    // The twin draws the colour N gives with Spot at 0, (1, 0.6, 0.6), outside the group in DeviceRGB.
    const twin = deviceNPage(N_FILL, '1 0.6 0.6 rg');
    expect(drawn(named.content, named.objects, ['Spot'])).toStrictEqual(drawn(twin.content, twin.objects));
    const outsideRow = drawn(twin.content, twin.objects).rgba.slice(0, 40);
    expect(outsideRow).toStrictEqual(Array.from({ length: 10 }, () => [255, 153, 153, 255]).flat());
    expect(drawn(named.content, named.objects)).not.toStrictEqual(drawn(twin.content, twin.objects));
    const zeroed = deviceNPage('1 0.6 0.6 rg', '1 0.6 0.6 rg');
    expect(drawn(zeroed.content, zeroed.objects)).not.toStrictEqual(drawn(twin.content, twin.objects));
  });
});

// Row `row` filled half in N at tints 0.6 and 0.4 and half in I at its one entry, and the same row in (1, 0.6, 0.6), the colour both give with Spot at 0.
const inNAndI = (row: number): string => `/N cs 0.6 0.4 scn 0 ${String(row)} 5 1 re f /I cs 0 scn 5 ${String(row)} 5 1 re f`;
const inZeroed = (row: number): string => `1 0.6 0.6 rg 0 ${String(row)} 10 1 re f`;
// The page content that fills row 5 as `outside` fills a row, sets Lum over a yellow fill, and then fills row 0 as `outside` fills it.
const aroundLum = (outside: (row: number) => string): string => `${outside(5)} q /Lum gs 1 1 0 rg 0 1 10 4 re f Q ${outside(0)}`;

describe("spaces only some of whose colorants are named, painted before, inside and after a soft mask's group in the page's colour mode", () => {
  // N and I, the Indexed space over N, fill a row each half before the gs and after it, and the halves of the mask group, the same space objects under the same resources each time, so that each is met kept as the page's paints and the group's resolve it.
  const GROUP_FILL = '/N cs 0.6 0.4 scn 0 0 5 6 re f /I cs 0 scn 5 0 5 6 re f';

  it('draws them with every colorant in the group, and with the named one at 0 outside it, before and after', () => {
    // The twin draws the colour N and I give with Spot at 0, (1, 0.6, 0.6), outside the group in DeviceRGB, and the group as without the option.
    const twin = drawn(aroundLum(inZeroed), [calMaskGroup(GROUP_FILL)]);
    const named = drawn(aroundLum(inNAndI), [calMaskGroup(GROUP_FILL)], ['Spot']);
    expect(named).toStrictEqual(twin);
    const row = Array.from({ length: 10 }, () => [255, 153, 153, 255]).flat();
    expect([named.rgba.slice(0, 40), named.rgba.slice(200, 240)]).toStrictEqual([row, row]);
    expect(drawn(aroundLum(inNAndI), [calMaskGroup(GROUP_FILL)])).not.toStrictEqual(twin);
    expect(drawn(aroundLum(inZeroed), [calMaskGroup('1 0.6 0.6 rg 0 0 10 6 re f')])).not.toStrictEqual(twin);
  });
});

describe("a named colorant in soft masks' groups of both colour modes", () => {
  it.each([
    ['the device-luminosity group first', 'q /Lum gs 1 1 0 rg 0 0 5 6 re f Q q /Inner gs 1 1 0 rg 5 0 5 6 re f Q'],
    ["the page's mode group first", 'q /Inner gs 1 1 0 rg 5 0 5 6 re f Q q /Lum gs 1 1 0 rg 0 0 5 6 re f Q'],
  ] as const)('is drawn in each group in its own mode, %s, as without the option', (_order, content) => {
    // Lum's group, in DeviceRGB, is drawn in the device-luminosity mode and Inner's, in CalRGB, in the page's mode; each fills the page in C, so that each mask comes from cyan converted in its group's mode, and the yellow fill under Lum differs from the one under Inner.
    const objects = [
      maskGroup('/C cs 1 scn 0 0 10 6 re f'),
      form(123, '/Group<</S/Transparency/CS[/CalRGB<</WhitePoint[0.9505 1 1.089]>>]>>', '/C cs 1 scn 0 0 10 6 re f'),
    ];
    const unset = drawn(content, objects);
    expect(unset.rgba.slice(0, 4)).not.toStrictEqual(unset.rgba.slice(36, 40));
    expect(drawn(content, objects, ['Spot'])).toStrictEqual(unset);
  });
});

describe("names the page does not use, with a soft mask's group", () => {
  it('draws, warns of and charges the page as without the option', () => {
    const group = '/S cs 1 scn 0 0 6 6 re f /N cs 0.6 0.4 scn 6 0 4 6 re f /X cs 1 scn 0 0 1 1 re f';
    const unset = outcome(masked('Lum'), [maskGroup(group)]);
    expect(unset.warnings.map(warning => warning.kind)).toStrictEqual(['colour-space-unreadable']);
    expect(outcome(masked('Lum'), [maskGroup(group)], ['Third'])).toStrictEqual(unset);
  });
});
